import { test } from 'node:test';
import assert from 'node:assert/strict';
import { acceptPairing, callingFriend, CODE_TTL_MS, decodeCode, isOwnCode, issueCode, liveInvites, PairingError, withFriend } from '../../src/pairing.ts';
import type { Invite } from '../../src/domain.ts';

const KNOWN_CODE = '06ZQ4-N37X0-RKRC2-PB5M7-8X3GE-CX2YB-VDCNJ-6JRBG-CNJQ4-BB1DH-JQGBK-MC5MP-RC9J6-CT2WX-3K5SQ-6AX05-H6N';
const KNOWN_URL = 'https://mediapeer-alex.tail1234.ts.net';
const NOW = new Date('2026-12-11T12:00:00.000Z');
const OTHER_SIDE = { name: 'Sam', url: 'http://100.64.0.2:8788', token: 'b'.repeat(43) };

function failsWith(reason: string) {
  return (err: unknown) => err instanceof PairingError && err.reason === reason;
}

function pairedWith(code: string, invites: Invite[], side = OTHER_SIDE) {
  const { secret } = decodeCode(code);
  return acceptPairing(invites, { ...side, secret }, NOW);
}

test('a code carries the address and secret, and accepting it pairs both ways', () => {
  const { code, invite } = issueCode(KNOWN_URL, NOW);
  assert.match(code, /^[0-9A-HJKMNP-TV-Z]{1,5}(-[0-9A-HJKMNP-TV-Z]{1,5})+$/);
  assert.equal(decodeCode(code).url, KNOWN_URL);

  const accepted = pairedWith(code, [invite]);
  assert.match(accepted.friend.id, /^[0-9a-f]{8}$/);
  assert.deepEqual([accepted.friend.name, accepted.friend.url, accepted.friend.outboundToken], ['Sam', OTHER_SIDE.url, OTHER_SIDE.token]);
  assert.equal(callingFriend([accepted.friend], `Bearer ${accepted.tokenForPeer}`), accepted.friend);
  assert.ok(!JSON.stringify(accepted.friend).includes(accepted.tokenForPeer), 'inbound token is stored hashed');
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
  const { code, invite } = issueCode(KNOWN_URL, new Date(NOW.getTime() - CODE_TTL_MS - 1));
  assert.throws(() => pairedWith(code, [invite]), failsWith('expired'));
});

test('a code works once: the second use is refused', () => {
  const { code, invite } = issueCode(KNOWN_URL, NOW);
  const first = pairedWith(code, [invite]);
  assert.deepEqual(first.invites, []);
  assert.throws(() => pairedWith(code, first.invites), failsWith('no-code'));
});

test('a wrong secret, or no code at all, is refused', () => {
  const other = issueCode(KNOWN_URL, NOW);
  const fresh = issueCode(KNOWN_URL, NOW);
  assert.throws(() => pairedWith(other.code, [fresh.invite]), failsWith('wrong-secret'));
  assert.throws(() => pairedWith(fresh.code, []), failsWith('no-code'));
});

test('only the token handed to the friend opens the catalog', () => {
  const { code, invite } = issueCode(KNOWN_URL, NOW);
  const { friend, tokenForPeer } = pairedWith(code, [invite]);
  assert.equal(callingFriend([friend], `Bearer ${OTHER_SIDE.token}`), undefined);
  assert.equal(callingFriend([friend], `Bearer ${tokenForPeer}x`), undefined);
  assert.equal(callingFriend([friend], tokenForPeer), undefined);
  assert.equal(callingFriend([friend], undefined), undefined);
  assert.equal(callingFriend([], `Bearer ${tokenForPeer}`), undefined);
});

test('several codes work at once, each once; an expired one is dropped when the next is made', () => {
  const sam = issueCode(KNOWN_URL, NOW);
  const riley = issueCode(KNOWN_URL, NOW);
  const old = issueCode(KNOWN_URL, new Date(NOW.getTime() - CODE_TTL_MS - 1));
  const invites = liveInvites([old.invite, sam.invite, riley.invite], NOW);
  assert.deepEqual(invites, [sam.invite, riley.invite]);
  const first = pairedWith(sam.code, invites);
  assert.deepEqual(first.invites, [riley.invite], "Sam's code is used up; Riley's still works");
  const second = pairedWith(riley.code, first.invites, { name: 'Riley', url: 'http://100.64.0.3:8788', token: 'r'.repeat(43) });
  assert.deepEqual([second.friend.name, second.invites], ['Riley', []]);
  assert.ok(isOwnCode([riley.invite], decodeCode(riley.code).secret), 'a code made here is known by its secret');
  assert.equal(isOwnCode([sam.invite], decodeCode(riley.code).secret), false);
});

test("connecting again from a friend's address updates that friend in its place, with the same id; another address is added last", () => {
  const { code, invite } = issueCode(KNOWN_URL, NOW);
  const sam = pairedWith(code, [invite]).friend;
  const riley = { ...sam, id: '5a000002' as typeof sam.id, name: 'Riley', url: 'http://100.64.0.3:8788' };
  const friends = withFriend([sam], riley);
  assert.deepEqual(friends.map((f) => f.name), ['Sam', 'Riley']);
  const again = issueCode(KNOWN_URL, NOW);
  const reinstalled = pairedWith(again.code, [again.invite], { ...OTHER_SIDE, token: 'c'.repeat(43) }).friend;
  assert.deepEqual(withFriend(friends, reinstalled).map((f) => [f.id, f.name, f.outboundToken]), [[sam.id, 'Sam', 'c'.repeat(43)], [riley.id, 'Riley', riley.outboundToken]]);
});
