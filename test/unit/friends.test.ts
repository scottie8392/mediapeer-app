import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { FriendView } from '../../src/view.ts';
import { LIBS, rawMovie, startFakeMediaServer } from '../fakes/mediaServer.ts';
import type { FakeMediaServer } from '../fakes/mediaServer.ts';
import { eventually, startMediaPeer } from '../fakes/mediaPeer.ts';

// A second friend (docs/several-friends.md, "Connecting another friend" and "Removing a friend"), through the admin
// API of three MediaPeers.

const setupBody = (fake: FakeMediaServer) => ({ kind: fake.kind, url: fake.url, adminUser: fake.admin.name, adminPassword: fake.admin.password, sharedLibraryIds: [LIBS.movies.itemId] });

async function three() {
  const servers = [
    await startFakeMediaServer({ kind: 'emby', libraries: [LIBS.movies], items: [] }),
    await startFakeMediaServer({ kind: 'jellyfin', libraries: [LIBS.movies], items: [rawMovie(LIBS.movies, 'Only Sam', 2002, { Tmdb: '21' }), rawMovie(LIBS.movies, 'Both Have', 1999, { Tmdb: '10' })] }),
    await startFakeMediaServer({ kind: 'emby', libraries: [LIBS.movies], items: [rawMovie(LIBS.movies, 'Only Riley', 2004, { Tmdb: '31' }), rawMovie(LIBS.movies, 'Both Have', 1999, { Tmdb: '10' })] }),
  ];
  const [alex, sam, riley] = [await startMediaPeer('Alex'), await startMediaPeer('Sam'), await startMediaPeer('Riley')];
  for (const [peer, server] of [[alex, servers[0]!], [sam, servers[1]!], [riley, servers[2]!]] as const) assert.equal((await peer.call('POST', '/api/setup/server', setupBody(server))).status, 200);
  return {
    alex,
    sam,
    riley,
    friends: async (): Promise<FriendView[]> => (await alex.call('GET', '/api/friends')).body.friends,
    close: async () => {
      for (const peer of [alex, sam, riley]) await peer.close();
      for (const server of servers) await server.close();
    },
  };
}

test('two codes out at once connect two friends; your own code is refused; connecting again keeps the friend and its id', async () => {
  const t = await three();
  try {
    const [forSam, forRiley] = [(await t.alex.call('POST', '/api/pair/code')).body.code, (await t.alex.call('POST', '/api/pair/code')).body.code];
    assert.equal(t.alex.store.get('invites').length, 2, 'making a code no longer cancels the last one');
    assert.equal((await t.riley.call('POST', '/api/pair/redeem', { code: forRiley })).status, 200);
    assert.equal((await t.sam.call('POST', '/api/pair/redeem', { code: forSam })).status, 200);
    assert.deepEqual((await t.friends()).map((f) => f.name), ['Riley', 'Sam'], 'in the order they connected');
    assert.equal(t.alex.store.get('invites').length, 0);

    const own = await t.sam.call('POST', '/api/pair/code');
    const refused = await t.sam.call('POST', '/api/pair/redeem', { code: own.body.code });
    assert.deepEqual([refused.status, refused.body.reason, refused.body.error], [400, 'own-code', 'That code is your own. Send it to your friend.']);

    const [riley] = await t.friends();
    const again = await t.riley.call('POST', '/api/pair/redeem', { code: (await t.alex.call('POST', '/api/pair/code')).body.code });
    assert.equal(again.status, 200);
    assert.deepEqual((await t.friends()).map((f) => [f.id, f.name]), [[riley!.id, 'Riley'], [(await t.friends())[1]!.id, 'Sam']], 'Riley is updated in place');
    assert.equal(t.riley.store.get('friends').length, 1);

    const check = await t.alex.call('POST', '/api/link/check', { friend: riley!.id });
    assert.deepEqual([check.status, check.body.state], [200, 'ok']);
    assert.equal((await t.alex.call('POST', '/api/link/check', { friend: 'ffffffff' })).status, 404);
  } finally {
    await t.close();
  }
});

test("removing a friend: the confirm's counts, then a job in the sync's lane; their MediaPeer then says yours no longer knows it", async () => {
  const t = await three();
  try {
    for (const peer of [t.sam, t.riley]) assert.equal((await peer.call('POST', '/api/pair/redeem', { code: (await t.alex.call('POST', '/api/pair/code')).body.code })).status, 200);
    await t.alex.call('POST', '/api/sync');
    const [sam, riley] = await t.friends();
    const oneMovie = { movies: 1, shows: 0, episodes: 0 };
    assert.deepEqual([sam!.titles, riley!.titles], [oneMovie, oneMovie], 'Both Have counts for neither: each gives it, so it is not only theirs');

    const removal = await t.alex.call('GET', `/api/friends/${riley!.id}/removal`);
    assert.deepEqual(removal.body, { id: riley!.id, name: 'Riley', leaving: 1, staying: 1, copies: 0, asking: 0 });
    assert.equal((await t.alex.call('GET', '/api/friends/ffffffff/removal')).status, 404);

    const started = await t.alex.call('POST', '/api/friends/remove', { friend: riley!.id }, { prefer: 'respond-async' });
    assert.deepEqual([started.status, started.body.job.kind], [202, 'remove']);
    await eventually(async () => ((await t.alex.call('GET', '/api/view')).body.jobs.remove?.state === 'done' ? true : undefined));
    assert.deepEqual((await t.friends()).map((f) => f.name), ['Sam']);
    assert.equal(t.alex.store.friendCatalog(riley!.id), undefined);
    assert.deepEqual(t.alex.store.get('dryRun')!.pointers.map((p) => [p.item.title, p.sources.map((s) => s.friend)]).sort(), [['Both Have', [sam!.id]], ['Only Sam', [sam!.id]]]);

    const fromRiley = (await t.riley.call('POST', '/api/sync')).body;
    assert.equal(fromRiley.friend.ok, false);
    assert.equal(fromRiley.friend.error, "Alex's MediaPeer no longer knows yours: Alex removed you or reinstalled. Remove Alex, then connect again with a new code.");
  } finally {
    await t.close();
  }
});

test('removing the last friend takes every title out', async () => {
  const t = await three();
  try {
    await t.alex.call('POST', '/api/sync');
    assert.equal((await t.alex.call('GET', '/api/dry-run')).status, 404, 'no plan before the first friend');
    assert.equal((await t.sam.call('POST', '/api/pair/redeem', { code: (await t.alex.call('POST', '/api/pair/code')).body.code })).status, 200);
    await t.alex.call('POST', '/api/sync');
    assert.equal(t.alex.store.get('dryRun')!.pointers.length, 2);
    const [sam] = await t.friends();
    const removed = await t.alex.call('POST', '/api/friends/remove', { friend: sam!.id });
    assert.deepEqual([removed.status, removed.body.removed], [200, sam!.id]);
    assert.deepEqual([t.alex.store.get('friends'), t.alex.store.get('dryRun')!.pointers], [[], []]);
    assert.deepEqual((await t.alex.call('GET', '/api/view')).body.friends, []);
  } finally {
    await t.close();
  }
});
