import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DryRun, Friend, FriendId, SyncResult } from '../../src/domain.ts';
import { askingFriends, friendsFor } from '../../src/sources.ts';
import type { Store } from '../../src/store.ts';
import { asFriend, FRIEND_TOKEN, friendEpisode, friendMovie, keyOf, startFakeFriend } from '../fakes/friend.ts';
import type { FakeFriend, FriendTitle } from '../fakes/friend.ts';
import { startMediaPeer } from '../fakes/mediaPeer.ts';
import { LIBS, startFakeMediaServer } from '../fakes/mediaServer.ts';

// Several friends with one title: play, posters and copies go to the next friend (docs/several-friends.md).

const bytes = (n: number, seed: number) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + seed) % 256);
const UP = friendMovie('Up', 2009, '14160', { ids: { tmdb: '14160', imdb: 'tt1049413' } });
// Riley's server knows Up by its IMDb id only.
const RILEY_UP = friendMovie('Up', 2009, '14160', { itemId: 'riley-up', ids: { imdb: 'tt1049413' } });
const HEAT = friendMovie('Heat', 1995, '949');
const SAM_FILE = bytes(3000, 1);
const RILEY_FILE = bytes(4000, 2);

async function alexWith(sam: FriendTitle[], riley: FriendTitle[], opts: { writing?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-sources-'));
  const [samServer, rileyServer] = [await startFakeFriend(sam), await startFakeFriend(riley)];
  const own = await startFakeMediaServer({ kind: 'emby', libraries: [LIBS.movies, LIBS.shows], items: [] });
  const alex = await startMediaPeer('Alex', opts.writing ? { pointers: { root: join(dir, 'pointers'), rootOnServer: '/data/mediapeer' }, dir: join(dir, 'data') } : { dir: join(dir, 'data') });
  const login = { kind: own.kind, url: own.url, adminUser: own.admin.name, adminPassword: own.admin.password, sharedLibraryIds: [LIBS.movies.itemId, LIBS.shows.itemId] };
  assert.equal((await alex.call('POST', '/api/setup/server', login)).status, 200);
  const friend = (id: string, name: string, server: FakeFriend) => asFriend({ id, name, url: server.url, outboundToken: FRIEND_TOKEN, inboundTokenHash: id.repeat(8) });
  const SAM = friend('5a000001', 'Sam', samServer);
  const RILEY = friend('5a000002', 'Riley', rileyServer);
  if (opts.writing) assert.equal((await alex.call('POST', '/api/write-mode', { movieLibraryId: LIBS.movies.itemId, tvLibraryId: LIBS.shows.itemId })).status, 200);
  return {
    alex,
    sam: samServer,
    riley: rileyServer,
    SAM,
    RILEY,
    sync: async () => (await alex.call('POST', '/api/sync')).body as SyncResult,
    play: async (path: string) => {
      const res = await fetch(alex.url + path);
      return { status: res.status, bytes: new Uint8Array(await res.arrayBuffer()) };
    },
    close: async () => {
      await alex.close();
      await samServer.close();
      await rileyServer.close();
      await own.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('a pointer plays from the first of its friends that answers with it, each asked by the key their server knows', async () => {
  const t = await alexWith([{ item: UP, file: { bytes: SAM_FILE } }], [{ item: RILEY_UP, file: { bytes: RILEY_FILE } }]);
  try {
    t.alex.store.put({ friends: [t.SAM, t.RILEY] });
    await t.sync();
    assert.deepEqual(await t.play('/play/movie/tmdb/14160'), { status: 200, bytes: SAM_FILE });

    t.sam.titles.delete(keyOf(UP));
    assert.deepEqual(await t.play('/play/movie/tmdb/14160'), { status: 200, bytes: RILEY_FILE }, 'Sam no longer has it');
    assert.deepEqual(t.riley.streams.map((s) => s.key), ['movie:imdb:tt1049413']);

    await t.sam.goOffline();
    assert.deepEqual(await t.play('/play/movie/tmdb/14160'), { status: 200, bytes: RILEY_FILE }, 'Sam is offline');

    t.riley.titles.clear();
    assert.equal((await t.play('/play/movie/tmdb/14160')).status, 503, 'Riley does not have it, and Sam, offline, may');
    await t.sam.comeBack();
    assert.equal((await t.play('/play/movie/tmdb/14160')).status, 404, 'each friend said it does not have it');
    await t.sam.goOffline();
    await t.riley.goOffline();
    assert.equal((await t.play('/play/movie/tmdb/14160')).status, 503, 'nobody answers');
  } finally {
    await t.close();
  }
});

test('a friend that did not answer the last sync is asked last', async () => {
  const t = await alexWith([{ item: UP, file: { bytes: SAM_FILE } }], [{ item: RILEY_UP, file: { bytes: RILEY_FILE } }]);
  try {
    t.alex.store.put({ friends: [t.SAM, t.RILEY] });
    await t.sync();
    await t.sam.goOffline();
    const away = await t.sync();
    assert.equal(away.friends[t.SAM.id]!.ok, false);
    await t.sam.comeBack();
    assert.deepEqual(await t.play('/play/movie/tmdb/14160'), { status: 200, bytes: RILEY_FILE });
    assert.equal(t.sam.streams.length, 0);
  } finally {
    await t.close();
  }
});

test('a friend that does not answer keeps its time while the next one is asked beside it: a friend gone since the last sync costs a play seconds, and a slow one still plays', async () => {
  let answer!: () => void;
  const held = new Promise<void>((resolve) => (answer = resolve));
  const t = await alexWith([{ item: UP, file: { bytes: SAM_FILE, gate: () => held } }], [{ item: RILEY_UP, file: { bytes: RILEY_FILE } }]);
  try {
    t.alex.store.put({ friends: [t.SAM, t.RILEY] });
    await t.sync();
    const asked = Date.now();
    assert.deepEqual(await t.play('/play/movie/tmdb/14160'), { status: 200, bytes: RILEY_FILE }, 'Sam does not answer');
    const waited = Date.now() - asked;
    assert.ok(waited < 30_000, `${waited} ms: not Sam's whole minute`);
    const [sam, riley] = [t.sam.streams[0]!, t.riley.streams[0]!];
    assert.ok(riley.at - sam.at >= 4_900, `Riley was asked ${riley.at - sam.at} ms after Sam`);

    t.riley.titles.clear();
    setTimeout(answer, 7_000);
    assert.deepEqual(await t.play('/play/movie/tmdb/14160'), { status: 200, bytes: SAM_FILE }, 'Sam answers after Riley was asked, and Riley does not have it');
  } finally {
    answer();
    await t.close();
  }
});

test("no pointer goes until every friend's catalog has been read once: a friend connected while offline takes nothing away", async () => {
  const t = await alexWith([{ item: UP }, { item: HEAT }], [], { writing: true });
  try {
    t.alex.store.put({ friends: [t.SAM] });
    await t.sync();
    const pointed = () => t.alex.store.pointers().map((p) => p.itemKey).sort();
    assert.deepEqual(pointed(), ['movie:tmdb:14160', 'movie:tmdb:949']);

    await t.riley.goOffline();
    t.alex.store.put({ friends: [t.SAM, t.RILEY] });
    t.sam.titles.delete(keyOf(HEAT));
    await t.sync();
    assert.deepEqual(pointed(), ['movie:tmdb:14160', 'movie:tmdb:949'], "Riley's catalog was never read: Heat may be Riley's too");

    await t.riley.comeBack();
    await t.sync();
    assert.deepEqual(pointed(), ['movie:tmdb:14160']);
  } finally {
    await t.close();
  }
});

test("a show's poster is asked of each friend that has an episode, by the key their server knows the show by", () => {
  const friends = [asFriend({ name: 'Sam', url: 'http://s', outboundToken: 's', inboundTokenHash: 's' }), asFriend({ id: '5a000002', name: 'Riley', url: 'http://r', outboundToken: 'r', inboundTokenHash: 'r' })];
  const [SAM, RILEY] = friends.map((f) => f.id) as [FriendId, FriendId];
  const episode = friendEpisode('Lost', 2004, '73739', 1, 1);
  const pointer = (itemKey: string, sources: { friend: FriendId; key: string }[]) => ({ relPath: itemKey, itemKey, playUrl: '', mtime: '', item: episode, sources });
  const plan: DryRun = {
    pointers: [pointer('episode:tvdb:73739:1:1', [{ friend: SAM, key: 'episode:tvdb:73739:1:1' }]), pointer('episode:tvdb:73739:1:2', [{ friend: RILEY, key: 'episode:tmdb:4607:1:2' }])],
    skipped: [],
    counts: { movies: 0, episodes: 2, skipped: { owned: 0, duplicate: 0, 'disc-image': 0, 'no-provider-id': 0, 'special-season': 0, 'below-bar': 0 } },
  };
  const store = (lastSync?: Partial<SyncResult>) => ({ get: (key: string) => ({ friends, dryRun: plan, lastSync })[key] }) as unknown as Pick<Store, 'get'>;
  const asked = (s: Pick<Store, 'get'>, key: string) => friendsFor(s, key).map((a): [string, string] => [(a.friend as Friend).name, a.key]);
  assert.deepEqual(asked(store(), 'show:tvdb:73739'), [['Sam', 'show:tvdb:73739'], ['Riley', 'show:tmdb:4607']]);
  assert.deepEqual(asked(store({ friends: { [SAM]: { ok: false, error: 'offline' } } }), 'show:tvdb:73739'), [['Riley', 'show:tmdb:4607'], ['Sam', 'show:tvdb:73739']]);
  assert.deepEqual(asked(store(), 'movie:tmdb:1'), [['Sam', 'movie:tmdb:1'], ['Riley', 'movie:tmdb:1']], 'a title the plan does not know is asked of every friend');
});

test('asking friends now goes to each in turn, only about the titles no friend has yet, and stops at a friend that failed', async () => {
  const LOST = friendEpisode('Lost', 2004, '73739', 1, 1);
  const [sam, riley] = [await startFakeFriend([{ item: UP }]), await startFakeFriend([{ item: RILEY_UP }, { item: HEAT }])];
  const friends = [asFriend({ name: 'Sam', url: sam.url, outboundToken: FRIEND_TOKEN, inboundTokenHash: '00' }), asFriend({ id: '5a000002', name: 'Riley', url: riley.url, outboundToken: FRIEND_TOKEN, inboundTokenHash: '01' })];
  const store = { get: (key: string) => ({ friends })[key] } as unknown as Pick<Store, 'get'>;
  const failed: Friend[] = [];
  try {
    const ask = askingFriends(store, friends, (f) => !failed.includes(f), (f) => void failed.push(f));
    const says = await ask([keyOf(UP), keyOf(HEAT), keyOf(LOST)]);
    assert.deepEqual([says(keyOf(UP)), says(keyOf(HEAT)), says(keyOf(LOST))], [true, true, false], 'false only when every friend said no');
    assert.deepEqual([sam.asks, riley.asks], [[[keyOf(UP), keyOf(HEAT), keyOf(LOST)]], [[keyOf(HEAT), keyOf(LOST)]]]);

    await riley.goOffline();
    const later = await ask([keyOf(LOST), 'movie:tmdb:1']);
    assert.deepEqual([later(keyOf(LOST)), later('movie:tmdb:1')], [false, undefined], 'each title is asked of each friend once; Riley did not answer about the new one');
    assert.deepEqual(failed.map((f) => f.name), ['Riley']);
    await ask(['movie:tmdb:2']);
    assert.deepEqual(failed.map((f) => f.name), ['Riley'], 'a friend that failed is not asked again');
  } finally {
    await sam.close();
    await riley.close();
  }
});
