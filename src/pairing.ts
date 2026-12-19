import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FriendLink } from './link.ts';
import type { Friend, FriendId, Invite } from './domain.ts';
import { friendFetch } from './peerClient.ts';

export const CODE_TTL_MS = 24 * 60 * 60 * 1000;
const CODE_VERSION = 1;
const SECRET_BYTES = 10;
const CHECK_CHARS = 4;
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export type PairingFailure = 'bad-code' | 'no-code' | 'expired' | 'wrong-secret' | 'own-code' | 'bad-request' | 'unreachable';

// link: for unreachable, the link check that failed (link.ts), so the page shows the step and its fix.
export class PairingError extends Error {
  readonly reason: PairingFailure;
  readonly link?: FriendLink;
  constructor(reason: PairingFailure, message: string = reason, link?: FriendLink) {
    super(message);
    this.reason = reason;
    if (link) this.link = link;
  }
}

export type PairRequest = { secret: string; name: string; url: string; token: string };
export type PairReply = { name: string; token: string };
export type Self = { name: string; url: string };

const newFriendId = (): FriendId => randomBytes(4).toString('hex') as FriendId;

// A new code for one more friend. Codes made before stay valid until used or expired.
export function issueCode(url: string, now: Date): { code: string; invite: Invite } {
  const secret = randomBytes(SECRET_BYTES);
  const payload = Buffer.concat([Buffer.from([CODE_VERSION]), secret, Buffer.from(url, 'utf8')]);
  const code = group(toBase32(payload) + checkChars(payload));
  const expiresAt = new Date(now.getTime() + CODE_TTL_MS).toISOString();
  return { code, invite: { secretHash: sha256(secret), expiresAt } };
}

export function decodeCode(code: string): { url: string; secret: string } {
  const chars = code.toUpperCase().replace(/[\s-]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0');
  if (chars.length <= CHECK_CHARS + 2) throw new PairingError('bad-code', 'That code is too short.');
  const body = chars.slice(0, -CHECK_CHARS);
  const payload = fromBase32(body);
  if (!payload || checkChars(payload) !== chars.slice(-CHECK_CHARS)) {
    throw new PairingError('bad-code', 'That code has a typo. Check it and try again.');
  }
  if (payload[0] !== CODE_VERSION) throw new PairingError('bad-code', 'That code is from a different MediaPeer version.');
  const url = payload.subarray(1 + SECRET_BYTES).toString('utf8');
  if (!isHttpUrl(url)) throw new PairingError('bad-code', 'That code does not hold a valid address.');
  return { url, secret: payload.subarray(1, 1 + SECRET_BYTES).toString('base64url') };
}

// The codes not used yet that still work.
export const liveInvites = (invites: Invite[], now: Date): Invite[] => invites.filter((i) => Date.parse(i.expiresAt) >= now.getTime());

// Whether a code is one this MediaPeer made, by its secret.
export const isOwnCode = (invites: Invite[], secret: string): boolean => invites.some((i) => sameHash(sha256(Buffer.from(secret, 'base64url')), i.secretHash));

// The friends with one more: a friend at the address of one already there (it reinstalled, or connects again) takes
// that one's place and id, so their titles stay; any other comes last.
export function withFriend(friends: Friend[], friend: Friend): Friend[] {
  const had = friends.find((f) => f.url === friend.url);
  return had ? friends.map((f) => (f === had ? { ...friend, id: had.id } : f)) : [...friends, friend];
}

// The friend whose MediaPeer redeemed one of the codes made here. Its code works once.
export function acceptPairing(invites: Invite[], request: PairRequest, now: Date): { friend: Friend; invites: Invite[]; tokenForPeer: string } {
  if (invites.length === 0) throw new PairingError('no-code');
  const secretHash = sha256(Buffer.from(request.secret, 'base64url'));
  const invite = invites.find((i) => sameHash(secretHash, i.secretHash));
  if (!invite) throw new PairingError('wrong-secret');
  if (now.getTime() > Date.parse(invite.expiresAt)) throw new PairingError('expired');
  const tokenForPeer = newToken();
  const friend = { id: newFriendId(), name: request.name, url: request.url, outboundToken: request.token, inboundTokenHash: sha256(tokenForPeer), pairedAt: now.toISOString() };
  return { friend, invites: invites.filter((i) => i !== invite), tokenForPeer };
}

export async function redeemCode(code: string, self: Self, now = new Date()): Promise<Friend> {
  const { url, secret } = decodeCode(code);
  const token = newToken();
  const request: PairRequest = { secret, name: self.name, url: self.url, token };
  const unreachable = (why: string) => new PairingError('unreachable', `Could not reach your friend's MediaPeer at ${url} (${why}).`);
  let res: Response;
  try {
    res = await friendFetch(new URL('/api/peer/pair', url), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
      // The link was checked just before (link.ts): a MediaPeer that answered then answers this within seconds.
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    throw unreachable((err as Error).message);
  }
  const body: unknown = await res.json().catch(() => undefined);
  // A MediaPeer always answers JSON; anything else came from the way there, such as a proxy that found no route.
  if (body === undefined) throw unreachable(`HTTP ${res.status}`);
  if (!res.ok) {
    const reason = isRecord(body) && typeof body.reason === 'string' ? body.reason : `HTTP ${res.status}`;
    throw new PairingError('bad-request', `Your friend's MediaPeer refused the code: ${reason}`);
  }
  const reply = parsePairReply(body);
  return { id: newFriendId(), name: reply.name, url, outboundToken: reply.token, inboundTokenHash: sha256(token), pairedAt: now.toISOString() };
}

// The friend whose MediaPeer is calling, found by the token it shows; undefined when no friend's matches.
export function callingFriend(friends: Friend[], authorization: string | undefined): Friend | undefined {
  if (!authorization?.startsWith('Bearer ')) return undefined;
  const hash = sha256(authorization.slice('Bearer '.length));
  return friends.find((f) => sameHash(hash, f.inboundTokenHash));
}

export function parsePairRequest(body: unknown): PairRequest {
  if (
    isRecord(body) &&
    typeof body.secret === 'string' &&
    typeof body.name === 'string' &&
    body.name.trim() !== '' &&
    typeof body.url === 'string' &&
    isHttpUrl(body.url) &&
    typeof body.token === 'string' &&
    body.token.length >= 32
  ) {
    return { secret: body.secret, name: body.name.trim().slice(0, 80), url: body.url, token: body.token };
  }
  throw new PairingError('bad-request', 'The pairing request is missing a field.');
}

function parsePairReply(body: unknown): PairReply {
  if (isRecord(body) && typeof body.name === 'string' && typeof body.token === 'string' && body.token.length >= 32) {
    return { name: body.name.trim().slice(0, 80), token: body.token };
  }
  throw new PairingError('bad-request', "Your friend's MediaPeer gave an answer this version does not understand.");
}

export function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && timingSafeEqual(x, y);
}

const newToken = () => randomBytes(32).toString('base64url');

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

function isHttpUrl(s: string): boolean {
  return URL.canParse(s) && ['http:', 'https:'].includes(new URL(s).protocol);
}

function checkChars(payload: Buffer): string {
  return toBase32(createHash('sha256').update(payload).digest()).slice(0, CHECK_CHARS);
}

function group(s: string): string {
  return s.match(/.{1,5}/g)!.join('-');
}

function toBase32(bytes: Uint8Array): string {
  let out = '';
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = ((value << 8) | byte) & 0xfff;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function fromBase32(chars: string): Buffer | undefined {
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of chars) {
    const digit = ALPHABET.indexOf(ch);
    if (digit < 0) return undefined;
    value = ((value << 5) | digit) & 0xfff;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  if ((value & ((1 << bits) - 1)) !== 0) return undefined;
  return Buffer.from(out);
}
