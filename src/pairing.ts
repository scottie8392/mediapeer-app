import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Pairing } from './domain.ts';
import { friendFetch } from './peerClient.ts';

export const CODE_TTL_MS = 24 * 60 * 60 * 1000;
const CODE_VERSION = 1;
const SECRET_BYTES = 10;
const CHECK_CHARS = 4;
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export type PairingFailure = 'bad-code' | 'no-code' | 'expired' | 'wrong-secret' | 'already-paired' | 'bad-request' | 'unreachable';

export class PairingError extends Error {
  readonly reason: PairingFailure;
  constructor(reason: PairingFailure, message: string = reason) {
    super(message);
    this.reason = reason;
  }
}

export type PairRequest = { secret: string; name: string; url: string; token: string };
export type PairReply = { name: string; token: string };
export type Self = { name: string; url: string };

export function issueCode(state: Pairing, url: string, now: Date): { code: string; pairing: Pairing } {
  if (state.state === 'paired') throw new PairingError('already-paired');
  const secret = randomBytes(SECRET_BYTES);
  const payload = Buffer.concat([Buffer.from([CODE_VERSION]), secret, Buffer.from(url, 'utf8')]);
  const code = group(toBase32(payload) + checkChars(payload));
  const expiresAt = new Date(now.getTime() + CODE_TTL_MS).toISOString();
  return { code, pairing: { state: 'code-issued', secretHash: sha256(secret), expiresAt } };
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

export function acceptPairing(state: Pairing, request: PairRequest, now: Date): { pairing: Pairing; tokenForPeer: string } {
  if (state.state === 'paired') throw new PairingError('already-paired');
  if (state.state === 'unpaired') throw new PairingError('no-code');
  if (now.getTime() > Date.parse(state.expiresAt)) throw new PairingError('expired');
  if (!sameHash(sha256(Buffer.from(request.secret, 'base64url')), state.secretHash)) throw new PairingError('wrong-secret');
  const tokenForPeer = newToken();
  const peer = { name: request.name, url: request.url, outboundToken: request.token, inboundTokenHash: sha256(tokenForPeer) };
  return { pairing: { state: 'paired', peer }, tokenForPeer };
}

export async function redeemCode(code: string, self: Self): Promise<Pairing> {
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
  return { state: 'paired', peer: { name: reply.name, url, outboundToken: reply.token, inboundTokenHash: sha256(token) } };
}

export function isInboundAllowed(state: Pairing, authorization: string | undefined): boolean {
  if (state.state !== 'paired' || !authorization?.startsWith('Bearer ')) return false;
  return sameHash(sha256(authorization.slice('Bearer '.length)), state.peer.inboundTokenHash);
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
