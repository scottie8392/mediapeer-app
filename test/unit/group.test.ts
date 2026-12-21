import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { callingFriend } from '../../src/pairing.ts';
import type { Friend, FriendId } from '../../src/domain.ts';
import { codeExpired, openFrom, sealFor, decodeGroupCode, encodeGroupCode, pairMark, pairProof, samePairProof, friendIdOf, friendsWithGroup, GroupCodeError, memberOf, memberToken, mergeEvents, newIdentity, parseEvents, rosterOf, signEvent } from '../../src/group.ts';
import type { GroupEvent, Identity } from '../../src/group.ts';

const at = (min: number) => new Date(Date.UTC(2026, 11, 19, 12, min));
const [alex, sam, riley, lauren] = [newIdentity(), newIdentity(), newIdentity(), newIdentity()];
const as = (me: Identity, name: string, n: number) => memberOf(me, name, `http://100.64.0.${n}:8788`, `node${n}`);

const started = signEvent(alex, { kind: 'started', group: { name: "Alex's group" }, member: as(alex, 'Alex', 1) }, at(0));
const samJoined = signEvent(alex, { kind: 'joined', member: as(sam, 'Sam', 2) }, at(1));
const rileyJoined = signEvent(sam, { kind: 'joined', member: as(riley, 'Riley', 3) }, at(2));
const base = [started, samJoined, rileyJoined];
const pub = (i: Identity) => ({ dhKey: i.dhPublic });
const names = (events: GroupEvent[]) => rosterOf(events)!.members.map((m) => m.name);

test('the members are those who joined, each invited by a member, and the log reads the same in any order', () => {
  const roster = rosterOf(base)!;
  assert.equal(roster.id, started.id);
  assert.deepEqual(names(base), ['Alex', 'Sam', 'Riley']);
  assert.equal(roster.members[2]!.invitedBy, sam.id);
  assert.deepEqual(rosterOf([...base].reverse()), roster);
  assert.deepEqual(roster.lines.map((l) => `${l.member}/${l.by}/${l.kind}`), ['Alex/Alex/started', 'Sam/Alex/joined', 'Riley/Sam/joined']);
});

test('merging is a union of what counts: forged, tampered and foreign events add nothing', () => {
  const forged = signEvent(lauren, { kind: 'joined', member: as(lauren, 'Lauren', 4) }, at(3));
  const tampered = { ...samJoined, member: { ...(samJoined as Extract<GroupEvent, { kind: 'joined' }>).member, name: 'Mallory' } };
  const otherGroup = signEvent(lauren, { kind: 'started', group: { name: 'Other' }, member: as(lauren, 'Lauren', 4) }, at(0));
  assert.deepEqual(parseEvents([tampered]), [], 'an event whose content does not match its id is not one');
  const merged = mergeEvents(base, [forged, ...parseEvents([tampered]), otherGroup]);
  assert.deepEqual(names(merged), ['Alex', 'Sam', 'Riley']);
  assert.ok(!merged.some((e) => e.id === forged.id || e.id === otherGroup.id), 'nothing kept that does not count');
  assert.deepEqual(mergeEvents([otherGroup], base), [otherGroup], 'a log of another group is not taken in');
});

test('a removed member is out for good: their later events do not count, and a second join with their key is refused', () => {
  const removed = signEvent(alex, { kind: 'removed', member: riley.id }, at(5));
  const rileyLater = signEvent(riley, { kind: 'removed', member: alex.id }, at(6));
  const rileyInvites = signEvent(riley, { kind: 'joined', member: as(lauren, 'Lauren', 4) }, at(7));
  const samAgain = signEvent(riley, { kind: 'joined', member: { ...as(sam, 'Sam again', 5), id: lauren.id } }, at(4));
  const log = mergeEvents(base, [removed, rileyLater, rileyInvites, samAgain]);
  const roster = rosterOf(log)!;
  assert.deepEqual(names(log), ['Alex', 'Sam']);
  assert.deepEqual(roster.gone.map((g) => [g.name, g.kind, g.by]), [['Riley', 'removed', alex.id]]);
  assert.equal(roster.lines.at(-1)!.member, 'Riley');
  // Re-adding the same joined event changes nothing: the removal is an event every log keeps.
  assert.deepEqual(names(mergeEvents(log, [rileyJoined])), ['Alex', 'Sam']);
});

test('leaving, moving, the secret and the account: the latest of each counts', () => {
  const left = signEvent(sam, { kind: 'left', member: sam.id }, at(3));
  const moved = signEvent(alex, { kind: 'moved', member: alex.id, address: 'http://100.70.0.9:8788', deviceId: 'n9' }, at(4));
  const leftForOther = signEvent(sam, { kind: 'left', member: riley.id }, at(3));
  const s1 = signEvent(alex, { kind: 'secret', secret: { clientId: 'k1', clientSecret: 'one' } }, at(1));
  const s2 = signEvent(riley, { kind: 'secret', secret: { clientId: 'k2', clientSecret: 'two' } }, at(4));
  const account = signEvent(alex, { kind: 'account', email: 'our.mediapeer@example.com' }, at(1));
  const roster = rosterOf([...base, left, moved, leftForOther, s1, s2, account])!;
  assert.deepEqual(roster.members.map((m) => [m.name, m.address, m.deviceId]), [['Alex', 'http://100.70.0.9:8788', 'n9'], ['Riley', 'http://100.64.0.3:8788', 'node3']]);
  assert.deepEqual(roster.secret, { clientId: 'k2', clientSecret: 'two' });
  assert.equal(roster.account, 'our.mediapeer@example.com');
  assert.deepEqual(roster.gone.map((g) => g.kind), ['left'], 'nobody leaves for someone else');
});

test('two members derive the tokens they call each other with, and no one else can', () => {
  const samToRiley = memberToken(sam, pub(riley), sam.id, riley.id);
  assert.equal(samToRiley, memberToken(riley, pub(sam), sam.id, riley.id));
  assert.notEqual(samToRiley, memberToken(riley, pub(sam), riley.id, sam.id), 'each way has its own');
  assert.notEqual(samToRiley, memberToken(lauren, pub(riley), sam.id, riley.id));

  const { friends: rileys } = friendsWithGroup([], { me: riley, events: base });
  const { friends: sams } = friendsWithGroup([], { me: sam, events: base });
  const samAtRiley = rileys.find((f) => f.member === sam.id)!;
  const rileyAtSam = sams.find((f) => f.member === riley.id)!;
  assert.equal(samAtRiley.id, friendIdOf(sam.id));
  assert.equal(callingFriend(rileys, `Bearer ${rileyAtSam.outboundToken}`), samAtRiley, "Riley's MediaPeer knows Sam's call");
  assert.equal(callingFriend(sams, `Bearer ${samAtRiley.outboundToken}`), rileyAtSam);
  assert.deepEqual(rileys.map((f) => f.name), ['Alex', 'Sam']);
});

test('a friend from a code before the group keeps its id and tokens when they join; one who leaves goes; others stay', () => {
  const samFromCode: Friend = { id: 'abcd0123' as FriendId, name: 'Sam', url: 'http://100.101.1.1:8788', outboundToken: 'old-out', inboundTokenHash: 'old-in', pairedAt: '2026-12-12T00:00:00.000Z', member: sam.id };
  const mike: Friend = { id: 'feed0001' as FriendId, name: 'Mike', url: 'http://100.101.1.2:8788', outboundToken: 'm', inboundTokenHash: 'm', pairedAt: '2026-12-13T00:00:00.000Z' };
  const { friends, dropped } = friendsWithGroup([samFromCode, mike], { me: alex, events: base });
  assert.deepEqual(friends.map((f) => [f.id, f.name, f.url, f.outboundToken]), [
    ['abcd0123', 'Sam', 'http://100.64.0.2:8788', 'old-out'],
    ['feed0001', 'Mike', 'http://100.101.1.2:8788', 'm'],
    [friendIdOf(riley.id), 'Riley', 'http://100.64.0.3:8788', memberToken(alex, pub(riley), alex.id, riley.id)],
  ]);
  assert.deepEqual(dropped, []);
  const left = signEvent(sam, { kind: 'left', member: sam.id }, at(9));
  const after = friendsWithGroup(friends, { me: alex, events: [...base, left] });
  assert.deepEqual(after.friends.map((f) => f.name), ['Mike', 'Riley']);
  assert.deepEqual(after.dropped, ['abcd0123']);
  const gone = friendsWithGroup(friends, undefined);
  assert.deepEqual([gone.friends.map((f) => f.name), gone.dropped.length], [['Mike'], 2], 'leaving the group takes every member away');
});

test('an invite code carries what the consent screen and the join need, and a damaged one says so', () => {
  const code = { key: 'tskey-auth-kXYZ-0123456789abcdef', url: 'http://100.64.0.1:8788', port: 8788, inviter: alex.id, inviterKey: alex.signPublic, secret: 'c2VjcmV0', group: "Alex's group", by: 'Alex', members: ['Alex', 'Sam', 'Riley'] };
  const text = encodeGroupCode(code);
  assert.match(text, /^MPG1-[A-Za-z0-9_-]+$/);
  assert.deepEqual(decodeGroupCode(` ${text.slice(0, 40)}\n${text.slice(40)} `), code, 'a code broken over lines still reads');
  assert.throws(() => decodeGroupCode(text.slice(0, -6)), GroupCodeError);
  assert.throws(() => decodeGroupCode('06ZQ4-N37X0'), /not a group invite/);
  assert.equal(createHash('sha256').update(text).digest('hex').length, 64);
  // The page's ready-to-text message ends with the code: pasted whole, it reads as the code.
  assert.deepEqual(decodeGroupCode(`Join my MediaPeer group. In MediaPeer, press Join a group and paste the code below.\n\n${text}`), code);
  assert.deepEqual(decodeGroupCode(`Grüße! ${text}`), code, 'words that change length in capitals before it');
  assert.deepEqual(decodeGroupCode(`https://example.com/join.html#from=Alex&code=${text.slice(5)}`), code, "the invite page's link, whose code has no MPG1-");
  assert.throws(() => decodeGroupCode('https://example.com/join.html#from=Alex'), /not a group invite/);
  const pairs = ['0123456789abcdef0123456789abcdef'];
  assert.deepEqual(decodeGroupCode(encodeGroupCode({ ...code, pairs })).pairs, pairs);
  assert.throws(() => decodeGroupCode(encodeGroupCode({ ...code, pairs: ['not a tag'] })), /different MediaPeer version/);
  // The expiry: none in a code from before 0.5.0-beta.18, which never counts as run out; a date, which does once past.
  assert.equal(codeExpired(decodeGroupCode(text)), false);
  const at = Date.parse('2026-12-21T17:00:00Z');
  const until = decodeGroupCode(encodeGroupCode({ ...code, expiresAt: new Date(at).toISOString() }));
  assert.deepEqual([codeExpired(until, at - 1), codeExpired(until, at)], [false, true]);
  assert.throws(() => decodeGroupCode(encodeGroupCode({ ...code, expiresAt: 'tomorrow' })), /different MediaPeer version/);
});

test("an invite's pair mark holds only for that invite as made, and the joiner's proof only for that invite and member", () => {
  const code = { key: 'tskey-auth-kXYZ-0123456789abcdef', url: 'http://100.64.0.1:8788', port: 8788, inviter: alex.id, inviterKey: alex.signPublic, secret: 'c2VjcmV0', group: "Alex's group", by: 'Alex', members: ['Alex'] };
  const hash = createHash('sha256').update('the token Sam sends Alex').digest('hex');
  const mark = pairMark(hash, code);
  assert.match(mark, /^[0-9a-f]{32}$/);
  assert.equal(pairMark(hash, { ...code, pairs: [mark] }), mark, 'the marks are not part of what they mark');
  const changed = [{ url: 'http://100.64.0.9:8788' }, { url: undefined }, { key: 'tskey-auth-other' }, { inviter: sam.id }, { inviterKey: sam.signPublic }, { secret: 'b3RoZXI' }, { port: 9000 }];
  for (const c of changed) assert.notEqual(pairMark(hash, { ...code, ...c }), mark, `an invite with ${Object.keys(c)[0]} changed names no pair`);
  assert.notEqual(pairMark(createHash('sha256').update('another token').digest('hex'), code), mark, "another pair's hash makes another mark");
  const proof = pairProof(hash, code.secret, sam.id);
  assert.equal(samePairProof(hash, code.secret, sam.id, proof), true);
  assert.equal(samePairProof(hash, 'b3RoZXI', sam.id, proof), false, 'another invite');
  assert.equal(samePairProof(hash, code.secret, riley.id, proof), false, 'another member');
  assert.equal(samePairProof(hash, code.secret, sam.id, 'not hex'), false);
  assert.equal(samePairProof(hash, code.secret, sam.id, undefined), false);
});

test('group admins: the founder, then whom an admin makes one; the login reaches only the new admin', () => {
  const made = signEvent(alex, { kind: 'admin', member: sam.id }, at(3));
  const byMember = signEvent(riley, { kind: 'admin', member: riley.id }, at(4));
  const roster = rosterOf([...base, made, byMember])!;
  assert.deepEqual(roster.admins, [alex.id, sam.id], 'a plain member makes nobody an admin');
  assert.deepEqual(roster.lines.at(-1), { at: at(3).toISOString(), kind: 'admin', member: 'Sam', by: 'Alex' });
  const left = signEvent(alex, { kind: 'left', member: alex.id }, at(5));
  assert.deepEqual(rosterOf([...base, made, left])!.admins, [sam.id]);

  const sealed = sealFor(alex, pub(sam), 'group@example.com / hunter2');
  assert.ok(!sealed.includes('hunter2'));
  assert.equal(openFrom(sam, pub(alex), sealed), 'group@example.com / hunter2');
  assert.equal(openFrom(riley, pub(alex), sealed), undefined, 'another member cannot read it');
});
