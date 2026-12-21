import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeGroupCode, encodeGroupCode, newIdentity } from '../../src/group.ts';
import { INVITE_PAGE, inviteLink, inviteMessage } from '../../web/group.js';

const alex = newIdentity();
const code = encodeGroupCode({ key: 'tskey-auth-kXYZ-0123456789abcdef', url: 'http://100.64.0.1:8788', port: 8788, inviter: alex.id, inviterKey: alex.signPublic, secret: 'c2VjcmV0', group: "Alex's group", by: 'Alex', members: ['Alex', 'Sam'] });
const expiresAt = '2026-12-21T17:30:00.000Z';
const fragment = (link: string) => new URLSearchParams(new URL(link).hash.slice(1));

test('the invite message starts with the invite page link and ends with the code; pasted whole, or the link alone, it joins', () => {
  const message = inviteMessage({ code, from: 'Alex', expiresAt });
  const link = message.split('\n')[0]!;
  assert.ok(link.startsWith(`${INVITE_PAGE}#`), link);
  assert.equal(new URL(link).search, '', 'nothing in the query string, which a browser sends to the host');
  assert.deepEqual([...fragment(link)], [['from', 'Alex'], ['until', String(Date.parse(expiresAt) / 1000)], ['code', code.slice('MPG1-'.length)]]);
  assert.ok(message.endsWith(`\n\n${code}`), 'the code last, on its own');
  assert.equal(message.indexOf('MPG1-'), message.length - code.length, "the message's one MPG1- is the code at its end");
  const decoded = decodeGroupCode(code);
  assert.deepEqual(decodeGroupCode(message), decoded, 'the whole message reads as the code');
  // MediaPeer 0.5.0-beta.9 to beta.16 read a pasted message from its first MPG1- to the end.
  assert.deepEqual(decodeGroupCode(message.slice(message.toUpperCase().indexOf('MPG1-'))), decoded, 'and so it does in those versions');
  assert.deepEqual(decodeGroupCode(link), decoded, 'the link alone reads as the code');
  assert.deepEqual(decodeGroupCode(`Sam said:\n${message}\n`), decoded, 'with words around it, as a forwarded text has');
});

test('a name that looks like a code, a link part or HTML stays the name, and the code still reads', () => {
  for (const from of ['MPG1-AAAA', 'Al & Sam#code=MPG1-x&until=1', '<img src=x onerror=alert(1)>', 'Zoë ✨ 100%']) {
    const link = inviteLink({ code, from, expiresAt });
    assert.equal(fragment(link).get('from'), from);
    assert.equal(`MPG1-${fragment(link).get('code')}`, code);
    assert.equal(fragment(link).get('until'), String(Date.parse(expiresAt) / 1000));
    assert.deepEqual(decodeGroupCode(inviteMessage({ code, from, expiresAt })), decodeGroupCode(code), from);
    // The link alone reads its code= only when nothing in it starts with MPG1-: not with a name that does.
    if (!/MPG1-/i.test(from)) assert.deepEqual(decodeGroupCode(link), decodeGroupCode(code), `the link alone, from ${from}`);
  }
});

test('an invite whose expiry is not known has no until in its link', () => {
  assert.deepEqual([...fragment(inviteLink({ code, from: 'Alex', expiresAt: undefined }))].map(([k]) => k), ['from', 'code']);
});
