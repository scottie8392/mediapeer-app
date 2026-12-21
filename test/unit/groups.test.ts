import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DryRun } from '../../src/domain.ts';
import { decodeGroupCode, encodeGroupCode, memberOf, newIdentity, rosterOf, signText } from '../../src/group.ts';
import type { Identity } from '../../src/group.ts';
import type { TailscaleState } from '../../src/tailscale.ts';
import { eventually, startMediaPeer } from '../fakes/mediaPeer.ts';
import { LIBS, rawMovie, startFakeMediaServer } from '../fakes/mediaServer.ts';
import type { FakeMediaServer } from '../fakes/mediaServer.ts';
import { fakeTailscale } from '../fakes/tailscale.ts';
import { memoryBackend, startFakeTailscaleApi } from '../fakes/tailscaleApi.ts';

// The group flow of docs/groups.md with three MediaPeers in this process: Alex and Sam connected by a code as in beta
// 8, Alex starts a group, Sam joins from the offer over the old link, Riley (new, never used Tailscale) joins by
// invite; then group admins, a move to a new network, a removal and a departure. Each node is a fake Tailscale on
// loopback; the Tailscale API is the strict stand-in (test/fakes/tailscaleApi.ts). The real network is in
// test/integration/groups.test.ts.

const setupBody = (fake: FakeMediaServer) => ({ kind: fake.kind, url: fake.url, adminUser: fake.admin.name, adminPassword: fake.admin.password, sharedLibraryIds: [LIBS.movies.itemId] });
const plan = (run: DryRun) => run.pointers.map((p) => `${p.relPath} <- ${p.sources.map((s) => s.friend).join(',')}`).sort();

test('a pair moves into a group with no pointer changed; a new member joins; admins, a move, a removal and a departure reach everyone', async (t) => {
  const mem = memoryBackend();
  const api = await startFakeTailscaleApi(mem.backend);
  let n = 0;
  // Each machine: signed in to someone's own tailnet at first (Alex, Sam) or never (Riley); a key moves it.
  const node = (initial: TailscaleState) =>
    fakeTailscale(initial, {
      peerList: ['127.0.0.1'],
      join: () => {
        const deviceId = `n${++n}`;
        mem.devices.add(deviceId);
        return { state: 'running', address: '127.0.0.1', name: 'mediapeer', deviceId };
      },
    });
  const servers = await Promise.all(
    [['Only Alex', '11'], ['Only Sam', '21'], ['Only Riley', '31']].map(([title, tmdb]) => startFakeMediaServer({ kind: 'jellyfin', libraries: [LIBS.movies], items: [rawMovie(LIBS.movies, title!, 2001, { Tmdb: tmdb! })] })),
  );
  const own = { state: 'running', address: '127.0.0.1', name: 'mediapeer-own', deviceId: 'personal' } as const;
  const [alexTs, samTs, rileyTs] = [node(own), node(own), node({ state: 'needs-login' })];
  const alex = await startMediaPeer('Alex', { tailscale: alexTs, tailscaleApi: api.url, adminBind: '127.0.0.2' });
  const sam = await startMediaPeer('Sam', { tailscale: samTs, tailscaleApi: api.url, adminBind: '127.0.0.2' });
  const riley = await startMediaPeer('Riley', { tailscale: rileyTs, tailscaleApi: api.url, adminBind: '127.0.0.2' });
  t.after(async () => {
    await Promise.all([alex, sam, riley].map((p) => p.close()));
    await Promise.all(servers.map((s) => s.close()));
    await api.close();
  });
  for (const [peer, server] of [[alex, servers[0]!], [sam, servers[1]!], [riley, servers[2]!]] as const) assert.equal((await peer.call('POST', '/api/setup/server', setupBody(server))).status, 200);
  const synced = async (peer: typeof alex) => (await peer.call('POST', '/api/sync')).body;
  const names = (peer: typeof alex) => peer.store.get('friends').map((f) => f.name);
  const view = async (peer: typeof alex) => (await peer.call('GET', '/api/view')).body;

  // Beta 8: Alex and Sam, one code.
  const { code } = (await alex.call('POST', '/api/pair/code')).body;
  assert.equal((await sam.call('POST', '/api/pair/redeem', { code })).status, 200);
  await Promise.all([synced(alex), synced(sam)]);
  const samBefore = sam.store.get('friends')[0]!;
  const alexBefore = alex.store.get('friends')[0]!;
  const samPlan = plan(sam.store.get('dryRun')!);
  assert.deepEqual(samPlan.length, 1);

  // Riley cannot start a second group while invited; Alex starts one with one access token.
  const refused = await alex.call('POST', '/api/group/start', { token: 'tskey-api-wrong-000' });
  assert.equal(refused.status, 502);
  assert.equal(alex.store.get('group'), null, 'a refused token starts nothing');
  // The start page's check of the pasted token: read-only, and the account's login must be the group's email.
  const email = 'alexs.mediapeer.group@example.com';
  const reads = api.calls.length;
  assert.deepEqual((await alex.call('POST', '/api/group/check', { token: api.apiToken, email })).body, { login: null }, 'Tailscale did not show the login');
  api.owner = 'alex@example.com';
  const other = await alex.call('POST', '/api/group/check', { token: api.apiToken, email });
  assert.deepEqual([other.status, other.body.error.split('.')[0]], [502, 'This Tailscale account is alex@example']);
  assert.equal((await alex.call('POST', '/api/group/start', { token: api.apiToken, email, password: 'kept-here' })).status, 502, 'Start checks the same');
  api.owner = email;
  assert.deepEqual((await alex.call('POST', '/api/group/check', { token: api.apiToken, email })).body, { login: email });
  assert.deepEqual([...new Set(api.calls.slice(reads).map((c) => c.method))], ['GET'], 'checks only read');
  assert.equal(alex.store.get('group'), null);
  const started = await alex.call('POST', '/api/group/start', { token: api.apiToken, email, password: 'kept-here' });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.deepEqual(started.body, { offered: ['Sam'], notReached: [] });
  assert.equal(alexTs.calls.filter((c) => c.startsWith('join ')).length, 1);
  const offers = (await view(sam)).groupOffers;
  assert.deepEqual(offers.map((o: any) => [o.name, o.group, o.members]), [['Alex', "Alex's group", ['Alex']]]);
  assert.equal((await sam.call('POST', '/api/group/start', { token: api.apiToken })).body.error, 'A friend has invited you to a group. Join it instead of starting a second one.');

  // An offer says when its invite has run out, by the expiry the code carries, or for a code from before 0.5.0-beta.18,
  // which has none, a day after it arrived; and its paste step says so at once, not at Join.
  assert.deepEqual(offers.map((o: any) => o.expired), [false]);
  const offered = sam.store.get('groupOffers');
  const inCode = decodeGroupCode(offered[0]!.code);
  const { expiresAt: _, ...older } = inCode;
  const expiredWith = async (o: object) => (sam.store.put({ groupOffers: [{ ...offered[0]!, ...o }] }), (await view(sam)).groupOffers.map((x: any) => x.expired));
  assert.deepEqual(await expiredWith({ code: encodeGroupCode(older), at: new Date(Date.now() - 23 * 3_600_000).toISOString() }), [false]);
  assert.deepEqual(await expiredWith({ code: encodeGroupCode(older), at: new Date(Date.now() - 25 * 3_600_000).toISOString() }), [true]);
  assert.deepEqual(await expiredWith({ code: encodeGroupCode({ ...inCode, expiresAt: new Date(Date.now() - 1000).toISOString() }) }), [true]);
  const late = await sam.call('POST', '/api/group/preview', { from: offers[0].from });
  assert.deepEqual([late.status, late.body.error], [400, 'This invite has expired. Ask Alex for a new one.']);
  assert.equal((await sam.call('POST', '/api/group/join', { from: offers[0].from, consent: true })).body.error, 'This invite has expired. Ask Alex for a new one.', 'Join says the same, before anything moves');
  sam.store.put({ groupOffers: offered });

  // Sam joins from the offer: no consent, no join.
  const from = offers[0].from;
  assert.equal((await sam.call('POST', '/api/group/join', { from })).status, 400);
  assert.deepEqual((await sam.call('POST', '/api/group/preview', { from })).body, { group: "Alex's group", by: 'Alex', members: ['Alex'], rejoin: false, outside: [] });
  const joined = await sam.call('POST', '/api/group/join', { from, consent: true });
  assert.deepEqual(joined.body, { group: "Alex's group", members: ['Alex', 'Sam'] });
  const alexId = alex.store.get('group')!.me.id;
  const samId = sam.store.get('group')!.me.id;
  assert.deepEqual(sam.store.get('friends').map((f) => [f.id, f.outboundToken, f.member]), [[samBefore.id, samBefore.outboundToken, alexId]], "Sam's friend Alex keeps id and tokens");
  assert.deepEqual(alex.store.get('friends').map((f) => [f.id, f.outboundToken, f.member]), [[alexBefore.id, alexBefore.outboundToken, samId]]);
  await synced(sam);
  assert.deepEqual(plan(sam.store.get('dryRun')!), samPlan, 'no pointer changes, so no item id, heart or watch position changes');

  // Riley, who never used Tailscale, joins by an invite from Alex.
  const invite = (await alex.call('POST', '/api/group/invite')).body;
  assert.match(invite.code, /^MPG1-/);
  assert.equal(decodeGroupCode(invite.code).expiresAt, invite.expiresAt, 'the code carries its expiry');
  assert.deepEqual((await riley.call('POST', '/api/group/preview', { code: invite.code })).body.members, ['Alex', 'Sam']);
  assert.equal((await riley.call('POST', '/api/group/join', { code: invite.code, consent: true })).status, 200);
  // An invite works once: a stranger with the used code is turned away. A member asking again (its first answer lost on
  // the way) gets the same answer, so a retry is safe.
  const used = decodeGroupCode(invite.code);
  const askJoin = (who: Identity, name: string) =>
    fetch(new URL('/api/peer/group/join', alex.url), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret: used.secret, member: memberOf(who, name, 'http://100.64.0.9:8080', '9'), proof: signText(who, `join ${used.secret} ${who.id}`) }),
    });
  assert.equal((await askJoin(newIdentity(), 'Mallory')).status, 403, 'an invite works once');
  assert.equal((await askJoin(riley.store.get('group')!.me, 'Riley')).status, 200, 'asked again by the member it let in');
  assert.deepEqual(names(riley), ['Alex', 'Sam'], 'Riley reaches every member with no code of their own');
  await synced(sam);
  assert.deepEqual(names(sam), ['Alex', 'Riley'], "Sam heard of Riley at the next sync");
  const rileySync = await synced(riley);
  assert.ok(Object.values(rileySync.friends).every((o: any) => o.ok), JSON.stringify(rileySync.friends));
  await synced(sam);
  assert.equal(sam.store.get('dryRun')!.pointers.length, 2, "Riley's title reaches Sam over the tokens both derived");
  const lines = (await view(sam)).group.lines.map((l: any) => `${l.member} ${l.kind} by ${l.by}`);
  assert.deepEqual(lines, ['Riley joined by Alex', 'Sam joined by Alex', 'Alex started by Alex']);

  // Group admins: Alex hands the login to Sam, sealed; Riley only sees who the admins are and the email.
  assert.equal((await riley.call('POST', '/api/group/admins', { member: samId })).status, 409);
  assert.equal((await alex.call('POST', '/api/group/admins', { member: samId })).status, 200);
  assert.deepEqual(sam.store.get('groupLogin'), { email: 'alexs.mediapeer.group@example.com', password: 'kept-here' });
  await synced(riley);
  const rileyGroup = (await view(riley)).group;
  assert.deepEqual([rileyGroup.account, rileyGroup.admin, rileyGroup.loginKept, rileyGroup.members.filter((m: any) => m.admin).map((m: any) => m.name)], ['alexs.mediapeer.group@example.com', false, false, ['Alex', 'Sam']]);
  assert.equal((await riley.call('POST', '/api/group/account/reveal')).status, 409);

  // The network is lost: Alex, a group admin, moves the group to a new one; Sam and Riley follow by themselves.
  const ids = (peer: typeof alex) => peer.store.get('friends').map((f) => f.id).sort();
  const friendIds = [ids(alex), ids(sam), ids(riley)];
  const oldDevices = new Set(rosterOf(alex.store.get('group')!.events)!.members.map((m) => m.deviceId));
  const moved = await alex.call('POST', '/api/group/move', { token: api.newTailnet() });
  assert.deepEqual(moved.body, { moved: ['Sam', 'Riley'], notReached: [] });
  for (const peer of [sam, riley]) {
    await eventually(async () => (rosterOf(peer.store.get('group')!.events)!.members.every((m) => !oldDevices.has(m.deviceId)) ? true : undefined), 10_000);
  }
  await Promise.all([synced(alex), synced(sam), synced(riley)]);
  assert.deepEqual([ids(alex), ids(sam), ids(riley)], friendIds, 'after the move every friend has the same id');
  assert.deepEqual(rosterOf(alex.store.get('group')!.events)!.secret, rosterOf(riley.store.get('group')!.events)!.secret, "the new network's key reached every member");

  // Sam removes Riley: everyone sees who did it, Riley's machine leaves the network, and Riley is answered no more.
  const rileyMember = rosterOf(riley.store.get('group')!.events)!.members.find((m) => m.name === 'Riley')!;
  const counts = (await sam.call('GET', `/api/group/members/${rileyMember.id}/removal`)).body;
  assert.equal(counts.name, 'Riley');
  assert.equal((await sam.call('POST', '/api/group/remove', { member: rileyMember.id })).status, 200);
  assert.deepEqual(names(alex), ['Sam']);
  assert.equal(mem.devices.has(rileyMember.deviceId), false);
  assert.equal((await view(alex)).group.lines[0].member + ' removed by ' + (await view(alex)).group.lines[0].by, 'Riley removed by Sam');
  const rileyCalls = await synced(riley);
  assert.ok(Object.values(rileyCalls.friends).every((o: any) => !o.ok), 'nobody answers a removed member');

  // Alex leaves. Sam is still a group admin, so Alex may go without picking one.
  assert.equal((await alex.call('POST', '/api/group/leave', {})).status, 200);
  assert.equal(alex.store.get('group'), null);
  assert.equal(alex.store.get('groupLogin'), null);
  assert.deepEqual(names(sam), [], 'Sam heard Alex leave');
  assert.ok(alexTs.calls.includes('logout'));

  // Sam is now the last member and admin: leaving needs no new admin, since nobody is left.
  assert.equal((await sam.call('POST', '/api/group/leave', {})).status, 200);
});
