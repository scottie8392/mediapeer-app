import { test } from 'node:test';
import assert from 'node:assert/strict';
import { acceptPairing, CODE_TTL_MS, decodeCode, isInboundAllowed, issueCode, PairingError } from '../../src/pairing.ts';
import type { Pairing } from '../../src/domain.ts';

const KNOWN_CODE = '06ZQ4-N37X0-RKRC2-PB5M7-8X3GE-CX2YB-VDCNJ-6JRBG-CNJQ4-BB1DH-JQGBK-MC5MP-RC9J6-CT2WX-3K5SQ-6AX05-H6N';
const KNOWN_URL = 'https://mediapeer-alex.tail1234.ts.net';
const NOW = new Date('2026-12-11T12:00:00.000Z');
const OTHER_SIDE = { name: 'Sam', url: 'http://100.64.0.2:8788', token: 'b'.repeat(43) };

function failsWith(reason: string) {
  return (err: unknown) => err instanceof PairingError && err.reason === reason;
}

function pairedWith(code: string, pairing: Pairing) {
  const { secret } = decodeCode(code);
  return acceptPairing(pairing, { ...OTHER_SIDE, secret }, NOW);
}

test('a code carries the address and secret, and accepting it pairs both ways', () => {
  const { code, pairing } = issueCode({ state: 'unpaired' }, KNOWN_URL, NOW);
  assert.match(code, /^[0-9A-HJKMNP-TV-Z]{1,5}(-[0-9A-HJKMNP-TV-Z]{1,5})+$/);
  assert.equal(decodeCode(code).url, KNOWN_URL);

  const accepted = pairedWith(code, pairing);
  assert.equal(accepted.pairing.state, 'paired');
  assert.ok(accepted.pairing.state === 'paired');
  assert.equal(accepted.pairing.peer.name, 'Sam');
  assert.equal(accepted.pairing.peer.url, OTHER_SIDE.url);
  assert.equal(accepted.pairing.peer.outboundToken, OTHER_SIDE.token);
  assert.equal(isInboundAllowed(accepted.pairing, `Bearer ${accepted.tokenForPeer}`), true);
  assert.ok(!JSON.stringify(accepted.pairing).includes(accepted.tokenForPeer), 'inbound token is stored hashed');
});

test('a code issued by this version keeps decoding the same way', () => {
  assert.deepEqual(decodeCode(KNOWN_CODE), { url: KNOWN_URL, secret: 'v3JUZ-gxPDBWWQ' });
});

test('a code typed in lower case, without dashes, or with I, L or O mixed up still works', () => {
  const sloppy = KNOWN_CODE.toLowerCase().replace(/-/g, ' ').replace(/1/g, 'l').replace(/0/g, 'o');
  assert.equal(decodeCode(sloppy).url, KNOWN_URL);
});

test('any single wrong character or swapped pair in a code is rejected as a typo', () => {
  const chars = KNOWN_CODE.replace(/-/g, '');
  for (let i = 0; i < chars.length; i++) {
    const wrong = chars[i] === 'X' ? 'Y' : 'X';
    const typo = chars.slice(0, i) + wrong + chars.slice(i + 1);
    assert.throws(() => decodeCode(typo), failsWith('bad-code'), `position ${i}`);
  }
  for (let i = 0; i < chars.length - 1; i++) {
    if (chars[i] === chars[i + 1]) continue;
    const swapped = chars.slice(0, i) + chars[i + 1] + chars[i] + chars.slice(i + 2);
    assert.throws(() => decodeCode(swapped), failsWith('bad-code'), `swap at ${i}`);
  }
  assert.throws(() => decodeCode(chars.slice(0, -1)), failsWith('bad-code'));
  assert.throws(() => decodeCode('U' + chars.slice(1)), failsWith('bad-code'));
  assert.throws(() => decodeCode('ABC'), failsWith('bad-code'));
});

test('an expired code is refused', () => {
  const { code, pairing } = issueCode({ state: 'unpaired' }, KNOWN_URL, new Date(NOW.getTime() - CODE_TTL_MS - 1));
  assert.throws(() => pairedWith(code, pairing), failsWith('expired'));
});

test('a code works once: the second use is refused', () => {
  const { code, pairing } = issueCode({ state: 'unpaired' }, KNOWN_URL, NOW);
  const first = pairedWith(code, pairing);
  assert.throws(() => pairedWith(code, first.pairing), failsWith('already-paired'));
});

test('a wrong secret, an old code after a new one, or no code at all is refused', () => {
  const old = issueCode({ state: 'unpaired' }, KNOWN_URL, NOW);
  const fresh = issueCode(old.pairing, KNOWN_URL, NOW);
  assert.throws(() => pairedWith(old.code, fresh.pairing), failsWith('wrong-secret'));
  assert.throws(() => pairedWith(fresh.code, { state: 'unpaired' }), failsWith('no-code'));
});

test('only the token handed to the friend opens the catalog', () => {
  const { code, pairing } = issueCode({ state: 'unpaired' }, KNOWN_URL, NOW);
  const accepted = pairedWith(code, pairing);
  assert.equal(isInboundAllowed(accepted.pairing, `Bearer ${OTHER_SIDE.token}`), false);
  assert.equal(isInboundAllowed(accepted.pairing, `Bearer ${accepted.tokenForPeer}x`), false);
  assert.equal(isInboundAllowed(accepted.pairing, accepted.tokenForPeer), false);
  assert.equal(isInboundAllowed(accepted.pairing, undefined), false);
  assert.equal(isInboundAllowed(pairing, `Bearer ${accepted.tokenForPeer}`), false);
});
