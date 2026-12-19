import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { chmodSync, writeFileSync } from 'node:fs';
import { BlockList, isIPv4 } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';

// The one admin login of the page (docs/screens.md). hash: scrypt of the password with salt, both hex.
export type Login = { user: string; salt: string; hash: string };
// A session as the store keeps it: id is the SHA-256 of the cookie's token, so the store never holds a usable token.
export type Session = { id: string; expiresAt: string };
export type Access = { tailscaleOnly: boolean };

export const SESSION_COOKIE = 'mp_session';
export const SESSION_MS = 30 * 24 * 3600_000;
const MAX_SESSIONS = 20;
export const MIN_PASSWORD = 10;
const KEYLEN = 64;
const derive = promisify(scrypt) as (password: string, salt: Buffer, keylen: number) => Promise<Buffer>;
const sha256 = (text: string) => createHash('sha256').update(text).digest();
const same = (a: string, b: string) => timingSafeEqual(sha256(a), sha256(b));

export async function makeLogin(user: string, password: string): Promise<Login> {
  const salt = randomBytes(16);
  return { user, salt: salt.toString('hex'), hash: (await derive(password, salt, KEYLEN)).toString('hex') };
}

// Both the user and the password are always checked, so a wrong user takes as long as a wrong password.
export async function checkLogin(login: Login, user: string, password: string): Promise<boolean> {
  const hash = await derive(password, Buffer.from(login.salt, 'hex'), KEYLEN);
  const userOk = same(user, login.user);
  return timingSafeEqual(hash, Buffer.from(login.hash, 'hex')) && userOk;
}

// A new session, with the token for the cookie, and the sessions to keep: the live ones, newest first, at most 20.
export function openSession(sessions: Session[], now: number): { token: string; session: Session; sessions: Session[] } {
  const token = randomBytes(32).toString('hex');
  const session = { id: sha256(token).toString('hex'), expiresAt: new Date(now + SESSION_MS).toISOString() };
  return { token, session, sessions: [session, ...live(sessions, now)].slice(0, MAX_SESSIONS) };
}

const live = (sessions: Session[], now: number) => sessions.filter((s) => Date.parse(s.expiresAt) > now);

export const sessionCookie = (token: string) => `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}`;
export const clearedCookie = `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;

function sessionOf(cookie: string | undefined, sessions: Session[], now: number): string | undefined {
  const token = cookie?.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${SESSION_COOKIE}=`))?.slice(SESSION_COOKIE.length + 1);
  if (!token || !/^[0-9a-f]{64}$/.test(token)) return undefined;
  const id = sha256(token).toString('hex');
  return live(sessions, now).some((s) => s.id === id) ? id : undefined;
}

// The token the mediapeer command sends, written where only the user running MediaPeer can read it. A new one each start.
export function issueCliToken(dataDir: string): string {
  const token = randomBytes(32).toString('hex');
  const file = join(dataDir, 'admin-token');
  writeFileSync(file, token, { mode: 0o600 });
  chmodSync(file, 0o600);
  return token;
}

const TAILSCALE = new BlockList();
TAILSCALE.addSubnet('100.64.0.0', 10, 'ipv4');
TAILSCALE.addSubnet('fd7a:115c:a1e0::', 48, 'ipv6');
TAILSCALE.addSubnet('127.0.0.0', 8, 'ipv4');
TAILSCALE.addAddress('::1', 'ipv6');

// A Tailscale address or this box itself, IPv4-mapped forms included.
export const viaTailscale = (address: string | undefined): boolean => address !== undefined && TAILSCALE.check(address, isIPv4(address) ? 'ipv4' : 'ipv6');

// Wrong passwords from one address: the first 5 are free, then each try waits 1 s, 2 s, 4 s ... up to 60 s.
export type Throttle = { waitSeconds(address: string, now: number): number; failed(address: string, now: number): void; cleared(address: string): void };

export function startThrottle(): Throttle {
  const tries = new Map<string, { fails: number; until: number }>();
  return {
    waitSeconds: (address, now) => Math.max(0, Math.ceil(((tries.get(address)?.until ?? 0) - now) / 1000)),
    failed(address, now) {
      const fails = (tries.get(address)?.fails ?? 0) + 1;
      tries.set(address, { fails, until: fails < 5 ? 0 : now + Math.min(60, 2 ** (fails - 5)) * 1000 });
      if (tries.size > 1000) for (const [a, t] of tries) if (t.until <= now) tries.delete(a);
    },
    cleared: (address) => void tries.delete(address),
  };
}

// Who is asking: nobody yet, the page with a session, or the mediapeer command with its token.
export type Who = { via: 'nobody' } | { via: 'session'; session: string } | { via: 'cli' };
export type Refusal = { status: 401 | 403 | 429; error: string; login?: true; retryAfter?: number };
export type GateRequest = { method: string; path: string; remote: string | undefined; cookie: string | undefined; authorization: string | undefined };
export type GateState = { access: Access; sessions: Session[]; cliToken: string; now: number; waitSeconds(address: string): number };

const PUBLIC = new Set(['GET /api/auth', 'POST /api/auth/setup', 'POST /api/auth/login', 'POST /api/auth/logout', 'POST /api/auth/forgot', 'POST /api/auth/recover']);
const THROTTLED = new Set(['POST /api/auth/login', 'POST /api/auth/password', 'POST /api/auth/recover']);
export const isPublic = (method: string, path: string) => PUBLIC.has(`${method} ${path}`) || ((method === 'GET' || method === 'HEAD') && (path === '/' || path.startsWith('/web/')));

// Every request to the admin listener passes here first. The path is the one the router uses.
export function gate(req: GateRequest, state: GateState): Who | Refusal {
  if (state.access.tailscaleOnly && !viaTailscale(req.remote)) return { status: 403, error: 'This page only opens over Tailscale.' };
  const bearer = /^Bearer (.+)$/.exec(req.authorization ?? '')?.[1];
  const session = sessionOf(req.cookie, state.sessions, state.now);
  const who: Who = bearer !== undefined && same(bearer, state.cliToken) ? { via: 'cli' } : session ? { via: 'session', session } : { via: 'nobody' };
  if (who.via === 'nobody' && !isPublic(req.method, req.path)) return { status: 401, error: 'Log in first.', login: true };
  const wait = THROTTLED.has(`${req.method} ${req.path}`) ? state.waitSeconds(req.remote ?? '') : 0;
  if (wait > 0) return { status: 429, error: `Too many tries. Wait ${wait} seconds.`, retryAfter: wait };
  return who;
}

export function parseLoginBody(body: unknown): { user: string; password: string } {
  const record = typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const { user, password } = record;
  if (typeof user !== 'string' || typeof password !== 'string') throw new LoginRefused('Send a username and a password.');
  return { user: user.trim(), password };
}

export function checkNewLogin(user: string, password: string): void {
  if (user === '' || user.length > 64) throw new LoginRefused('Choose a username of 1 to 64 characters.');
  checkNewPassword(password);
}

export function checkNewPassword(password: string): void {
  if (password.length < MIN_PASSWORD) throw new LoginRefused(`The password needs at least ${MIN_PASSWORD} characters.`);
  if (password.length > 1000) throw new LoginRefused('The password can have at most 1000 characters.');
}

export class LoginRefused extends Error {}

// Forgot the login: a one-time code printed to MediaPeer's log, which only whoever runs the box can read (the way
// Jellyfin's "Forgot password" proves it). Only the code's hash is kept, in memory; it works once, for 15 minutes,
// and 5 wrong tries end it.
export type ResetCode = { hash: Buffer; issuedAt: number; tries: number };
export const RESET_MS = 15 * 60_000;
export const RESET_AGAIN_MS = 30_000;
const RESET_TRIES = 5;
// Crockford's base32: no I, L, O or U, so the code reads back from a log without mix-ups. 8 characters, 40 bits.
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const normalCode = (code: string) => code.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');

export function makeResetCode(now: number): { code: string; reset: ResetCode } {
  const chars = [...randomBytes(8)].map((b) => CODE_ALPHABET[b % 32]).join('');
  const code = `${chars.slice(0, 4)}-${chars.slice(4)}`;
  return { code, reset: { hash: sha256(normalCode(code)), issuedAt: now, tries: 0 } };
}

// 'ok' uses the code up; 'wrong' counts a try; 'none' means there is no live code (expired, used, or too many tries).
export function checkResetCode(reset: ResetCode | undefined, code: string, now: number): 'ok' | 'wrong' | 'none' {
  if (!reset || now - reset.issuedAt > RESET_MS || reset.tries >= RESET_TRIES) return 'none';
  if (timingSafeEqual(sha256(normalCode(code)), reset.hash)) return 'ok';
  reset.tries += 1;
  return reset.tries >= RESET_TRIES ? 'none' : 'wrong';
}
