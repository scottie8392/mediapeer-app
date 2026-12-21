import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TailscaleState } from '../../src/tailscale.ts';
import { startMediaPeer } from '../fakes/mediaPeer.ts';
import { LIBS, rawMovie, startFakeMediaServer } from '../fakes/mediaServer.ts';
import type { FakeMediaServer } from '../fakes/mediaServer.ts';
import { fakeTailscale } from '../fakes/tailscale.ts';
import { memoryBackend, startFakeTailscaleApi } from '../fakes/tailscaleApi.ts';
import { decodeGroupCode } from '../../src/group.ts';
import { inviteMessage } from '../../web/group.js';

// A founder's friends connected by code, between Start the group and their join (docs/groups.md, "Moving the pair
// connected today"): what each was sent shows on the founder's page, their not answering is no problem meanwhile, and
// one who joins with a code made for them, not the offer, is still the same friend on both sides.

const setupBody = (fake: FakeMediaServer) => ({ kind: fake.kind, url: fake.url, adminUser: fake.admin.name, adminPassword: fake.admin.password, sharedLibraryIds: [LIBS.movies.itemId] });

test("the founder's page says what each friend connected by code was sent, and one joining by a texted code stays the same friend", async (t) => {
  const mem = memoryBackend();
  const api = await startFakeTailscaleApi(mem.backend);
  let n = 0;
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
    [['Only Alex', '11'], ['Only Sam', '21'], ['Only Pat', '41']].map(([title, tmdb]) => startFakeMediaServer({ kind: 'jellyfin', libraries: [LIBS.movies], items: [rawMovie(LIBS.movies, title!, 2001, { Tmdb: tmdb! })] })),
  );
  const own = { state: 'running', address: '127.0.0.1', name: 'mediapeer-own', deviceId: 'personal' } as const;
  const [alex, sam, pat] = await Promise.all(['Alex', 'Sam', 'Pat'].map((name) => startMediaPeer(name, { tailscale: node(own), tailscaleApi: api.url, adminBind: '127.0.0.2' })));
  t.after(async () => {
    await Promise.all([alex!, sam!, pat!].map((p) => p.close()));
    await Promise.all(servers.map((s) => s.close()));
    await api.close();
  });
  for (const [peer, server] of [[alex!, servers[0]!], [sam!, servers[1]!], [pat!, servers[2]!]] as const) assert.equal((await peer.call('POST', '/api/setup/server', setupBody(server))).status, 200);
  const view = async (peer: typeof alex) => (await peer!.call('GET', '/api/view')).body;
  const friend = (peer: typeof alex, name: string) => peer!.store.get('friends').find((f) => f.name === name)!;

  // Alex is connected by code with Sam and with Pat. Pat's MediaPeer is off when Alex starts the group.
  for (const other of [sam!, pat!]) {
    const { code } = (await alex!.call('POST', '/api/pair/code')).body;
    assert.equal((await other.call('POST', '/api/pair/redeem', { code })).status, 200);
  }
  await pat!.goOffline();
  const started = await alex!.call('POST', '/api/group/start', { token: api.apiToken });
  assert.deepEqual(started.body, { offered: ['Sam'], notReached: ['Pat'] });

  const rows = (await view(alex)).friends.map((f: any) => [f.name, f.member, f.invited?.sent]);
  assert.deepEqual(rows, [['Sam', false, 'offer'], ['Pat', false, 'failed']], 'each friend connected by code says what they were sent');
  const offer = (await view(alex)).friends[0].invited;
  assert.ok(Date.parse(offer.expiresAt) > Date.now() + 23 * 3_600_000, 'an offer lasts a day');

  // Neither has joined, so neither answers in the group's network: no problem, and Home says nothing needs a look.
  await alex!.call('POST', '/api/sync');
  const lastSync = (await view(alex)).lastSync;
  assert.equal(alex!.store.get('lastSync')!.friends[friend(alex, 'Pat').id]!.ok, false, 'Pat did not answer');
  assert.deepEqual([lastSync.ok, lastSync.problems], [true, []]);

  // An invite for Pat, to text: Pat's row says so. One for a friend who isn't connected by code is refused.
  assert.equal((await alex!.call('POST', '/api/group/invite', { for: 'zzzz' })).status, 400);
  assert.equal((await alex!.call('POST', '/api/group/invite', { for: 'abcdef12' })).status, 404);
  const forPat = (await alex!.call('POST', '/api/group/invite', { for: friend(alex, 'Pat').id })).body;
  assert.deepEqual((await view(alex)).friends.find((f: any) => f.name === 'Pat').invited, { sent: 'code', expiresAt: forPat.expiresAt });

  // An invite for Pat names Pat alone; one for anyone names every friend connected by code.
  assert.equal(decodeGroupCode(forPat.code).pairs?.length, 1);
  assert.equal(decodeGroupCode((await alex!.call('POST', '/api/group/invite', {})).body.code).pairs?.length, 2);

  // Sam joins with a code Alex texted, pasting the page's whole message, not the offer on Home: Sam is the same friend
  // to Alex, and Alex to Sam, with the same ids and tokens; nobody is there twice. Sam's MediaPeer proves it is Sam to
  // Alex with a proof made from its token (pairProof), not the token.
  const before = { alex: friend(alex, 'Sam'), sam: friend(sam, 'Alex') };
  const { code, expiresAt } = (await alex!.call('POST', '/api/group/invite', { for: before.alex.id })).body;
  const joined = await sam!.call('POST', '/api/group/join', { code: inviteMessage({ code, from: 'Alex', expiresAt }), consent: true });
  assert.deepEqual(joined.body, { group: "Alex's group", members: ['Alex', 'Sam'] });
  const ids = (peer: typeof alex) => peer!.store.get('friends').map((f) => [f.name, f.id, f.outboundToken, Boolean(f.member)]);
  assert.deepEqual(ids(sam), [['Alex', before.sam.id, before.sam.outboundToken, true]], "Sam's friend Alex keeps id and tokens");
  assert.deepEqual(ids(alex), [['Sam', before.alex.id, before.alex.outboundToken, true], ['Pat', friend(alex, 'Pat').id, friend(alex, 'Pat').outboundToken, false]]);
  assert.equal(friend(alex, 'Sam').invited, undefined, 'a friend who joined has no invite out');
  assert.equal((await view(alex)).friends.find((f: any) => f.name === 'Sam').invited, undefined);

  // Leaving the group drops the invites made in it: Pat's row no longer says Pat is invited.
  assert.equal((await alex!.call('POST', '/api/group/leave', { withoutAdmin: true })).status, 200);
  assert.equal(friend(alex, 'Pat').invited, undefined);
});
