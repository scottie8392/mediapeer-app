import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { authenticate, setupClient } from '../../src/mediaserver.ts';
import { linkServiceUser, SERVICE_USER_NAME } from '../../src/serviceUser.ts';
import { friendCatalogs, openStore } from '../../src/store.ts';
import type { Store } from '../../src/store.ts';
import { parseCatalog } from '../../src/peerClient.ts';
import { startSyncLoop } from '../../src/loop.ts';
import { syncOnce } from '../../src/sync.ts';
import { LIBS, rawMovie, startFakeMediaServer } from '../fakes/mediaServer.ts';
import { eventually } from '../fakes/mediaPeer.ts';
import type { FakeMediaServer } from '../fakes/mediaServer.ts';
import { asFriend } from '../fakes/friend.ts';

const FRIEND_TOKEN = 'f'.repeat(43);
const PLAY = 'http://nas:8788';

function friendCatalog(movies: unknown[]) {
  return { server: { kind: 'jellyfin', name: 'sam', version: '12.4.0' }, takenAt: new Date().toISOString(), movies, episodes: [] };
}

const friendMovie = (itemId: string, title: string, tmdb: string) => ({
  kind: 'movie',
  itemId,
  title,
  year: 2010,
  ids: { tmdb },
  dateAdded: '2020-01-01T00:00:00.000Z',
  isDisc: false,
});

// gate: the catalog is read when asked for, then sent once gate resolves.
async function startFriend(catalog: () => unknown, gate: () => Promise<void> = async () => undefined) {
  let hits = 0;
  const server = createServer(async (req, res) => {
    hits++;
    if (req.url !== '/api/peer/catalog' || req.headers.authorization !== `Bearer ${FRIEND_TOKEN}`) return void res.writeHead(401).end();
    const body = JSON.stringify(catalog());
    await gate();
    res.writeHead(200, { 'content-type': 'application/json' }).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    hits: () => hits,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function linkedStore(fake: FakeMediaServer, friendUrl: string): Promise<{ store: Store; dir: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-sync-'));
  const store = openStore(dir);
  const { token } = await authenticate(fake, fake.admin.name, fake.admin.password);
  const linked = await linkServiceUser(setupClient({ kind: fake.kind, url: fake.url, token }, SERVICE_USER_NAME), [LIBS.movies.itemId]);
  assert.ok(linked.state === 'linked');
  const { serviceUser } = linked;
  store.put({
    setup: { state: 'linked', kind: fake.kind, url: fake.url, serviceUser, sharedLibraryIds: [LIBS.movies.itemId] },
    friends: [asFriend({ name: 'Sam', url: friendUrl, outboundToken: FRIEND_TOKEN, inboundTokenHash: '00' })],
  });
  return { store, dir };
}

async function ownServer() {
  return startFakeMediaServer({ kind: 'emby', libraries: [LIBS.movies], items: [rawMovie(LIBS.movies, 'Own Film', 2001, { Tmdb: '1' })] });
}

test('when the friend goes offline, the last friend catalog and its dry-run are kept and the error is recorded', async () => {
  const fake = await ownServer();
  const friend = await startFriend(() => friendCatalog([friendMovie('j1', 'Own Film', '1'), friendMovie('j2', 'Friend Film', '2')]));
  const { store, dir } = await linkedStore(fake, friend.url);
  const setupWrites = fake.writes().length;
  try {
    const first = await syncOnce(store, PLAY);
    assert.deepEqual(first.own, { ok: true });
    assert.deepEqual(first.friend, { ok: true });
    assert.deepEqual(store.get('dryRun')!.pointers.map((p) => p.relPath), ['Movies/Friend Film (2010) [tmdbid-2]/Friend Film (2010).strm']);
    const kept = friendCatalogs(store)[0]!;

    await friend.close();
    const second = await syncOnce(store, PLAY);
    assert.deepEqual(second.own, { ok: true });
    assert.equal(second.friend.ok, false);
    assert.match(second.friend.ok ? '' : second.friend.error, /Sam.*offline/);
    assert.deepEqual(friendCatalogs(store)[0], kept);
    assert.deepEqual(store.get('dryRun')!.pointers.map((p) => p.relPath), ['Movies/Friend Film (2010) [tmdbid-2]/Friend Film (2010).strm']);
    assert.deepEqual(store.get('lastSync'), second);
    assert.equal(fake.writes().length, setupWrites, 'syncing sends no writes to the media server');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
    await fake.close();
  }
});

test("every friend's catalog is read at once, each friend has its own answer, and an offline friend keeps its last catalog", async () => {
  const fake = await ownServer();
  let release = () => {};
  const bothAsked = new Promise<void>((resolve) => (release = resolve));
  // Sam's catalog is sent only once Riley's has been asked for: read one after the other, the sync would never end.
  const sam = await startFriend(() => friendCatalog([friendMovie('s1', 'Sam Film', '2')]), () => bothAsked);
  const riley = await startFriend(() => {
    release();
    return { ...friendCatalog([friendMovie('r1', 'Riley Film', '3')]), server: { kind: 'emby', name: 'riley', version: '4.9' } };
  });
  const { store, dir } = await linkedStore(fake, sam.url);
  const [SAM] = store.get('friends');
  const RILEY = asFriend({ id: '5a000002', name: 'Riley', url: riley.url, outboundToken: FRIEND_TOKEN, inboundTokenHash: '01' });
  store.put({ friends: [SAM!, RILEY] });
  try {
    const first = await syncOnce(store, PLAY);
    assert.deepEqual(first.friends, { [SAM!.id]: { ok: true }, [RILEY.id]: { ok: true } });
    assert.deepEqual(first.friend, { ok: true }, "the first friend's answer, for beta 8");
    assert.deepEqual([store.friendCatalog(SAM!.id)?.server.name, store.friendCatalog(RILEY.id)?.server.name], ['sam', 'riley']);

    await riley.close();
    const second = await syncOnce(store, PLAY);
    assert.deepEqual(second.friends[SAM!.id], { ok: true });
    assert.match(second.friends[RILEY.id]!.ok ? '' : (second.friends[RILEY.id] as { error: string }).error, /^Riley's MediaPeer: offline/);
    assert.deepEqual(second.friend, { ok: true });
    assert.equal(store.friendCatalog(RILEY.id)?.movies[0]?.title, 'Riley Film', 'kept while Riley is away');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
    await sam.close();
    await riley.close().catch(() => undefined);
    await fake.close();
  }
});

test('a friend removed while a sync reads their catalog keeps no catalog', async () => {
  const fake = await ownServer();
  let removed = () => {};
  const gone = new Promise<void>((resolve) => (removed = resolve));
  const sam = await startFriend(() => friendCatalog([friendMovie('s1', 'Sam Film', '2')]), () => gone);
  const { store, dir } = await linkedStore(fake, sam.url);
  const [SAM] = store.get('friends');
  try {
    const sync = syncOnce(store, PLAY);
    await eventually(async () => (sam.hits() === 1 ? true : undefined));
    store.put({ friends: [] });
    removed();
    await sync;
    assert.equal(store.friendCatalog(SAM!.id), undefined);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
    await sam.close();
    await fake.close();
  }
});

test('a friend catalog with hostile ids, extensions or broken entries never yields a path outside the pointer folder', async () => {
  const fake = await ownServer();
  const friend = await startFriend(() =>
    friendCatalog([
      friendMovie('j1', 'Escape', '../../../etc'),
      { kind: 'movie', itemId: 'j2' },
      'junk',
      { ...friendMovie('j3', '../Up', '3'), container: 'mp4' },
      { ...friendMovie('j4', 'Sneaky', '4'), container: 'mkv/../../x' },
      { ...friendMovie('j5', 'Linky', '5'), container: 'strm' },
    ]),
  );
  const { store, dir } = await linkedStore(fake, friend.url);
  try {
    await syncOnce(store, PLAY);
    const run = store.get('dryRun')!;
    assert.deepEqual(run.pointers.map((p) => p.relPath), ['Movies/Linky (2010) [tmdbid-5]/Linky (2010).strm', 'Movies/Sneaky (2010) [tmdbid-4]/Sneaky (2010).strm', 'Movies/Up (2010) [tmdbid-3]/Up (2010).strm']);
    assert.deepEqual(run.skipped.map((s) => [s.item.itemId, s.reason]), [['j1', 'no-provider-id']]);
    assert.deepEqual(friendCatalogs(store)[0]!.movies.map((m) => [m.itemId, m.container]), [['j1', undefined], ['j3', 'mp4'], ['j4', undefined], ['j5', undefined]]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
    await friend.close();
    await fake.close();
  }
});

test('before setup and pairing, a sync records why it could not run and writes no dry-run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-sync-'));
  const store = openStore(dir);
  try {
    const result = await syncOnce(store, PLAY);
    assert.equal(result.own.ok, false);
    assert.equal(result.friend.ok, false);
    assert.equal(store.get('dryRun'), undefined);
    assert.equal(statSync(join(dir, 'mediapeer.db')).mode & 0o777, 0o600);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a sync still waiting in the lane is joined: it has not read anything yet', async () => {
  const fake = await ownServer();
  const friend = await startFriend(() => friendCatalog([]));
  const { store, dir } = await linkedStore(fake, friend.url);
  const loop = startSyncLoop(store, { playBase: () => PLAY, intervalMs: 60_000 });
  try {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const held = loop.serial(() => gate);
    const [first, second] = [loop.syncNow(), loop.syncNow()];
    release();
    await held;
    assert.equal(await first, await second);
    assert.equal(friend.hits(), 1);
  } finally {
    await loop.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
    await friend.close();
    await fake.close();
  }
});

test('a sync asked for while one runs starts after it, so it sees what changed; asks made meanwhile share one', async () => {
  const fake = await ownServer();
  let movies: unknown[] = [];
  let release = () => {};
  let hold: Promise<void> | undefined = new Promise<void>((resolve) => (release = resolve));
  const friend = await startFriend(() => friendCatalog(movies), async () => hold);
  const { store, dir } = await linkedStore(fake, friend.url);
  const loop = startSyncLoop(store, { playBase: () => PLAY, intervalMs: 60_000 });
  try {
    const first = loop.syncNow();
    await eventually(async () => (friend.hits() === 1 ? true : undefined));
    movies = [friendMovie('m1', 'Paired Late', '77')];
    hold = undefined;
    const [second, third] = [loop.syncNow(), loop.syncNow()];
    release();
    await first;
    assert.equal(store.get('dryRun')!.pointers.length, 0, 'the first sync read the friend before the change');
    assert.equal(await second, await third, 'the two asks made while it ran share one sync');
    assert.equal(friend.hits(), 2);
    assert.deepEqual(store.get('dryRun')!.pointers.map((p) => p.itemKey), ['movie:tmdb:77']);
  } finally {
    await loop.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
    await friend.close();
    await fake.close();
  }
});

test("a friend's genres, ratings and shows are kept when well formed and dropped when not; an older friend sends no shows", () => {
  const server = { kind: 'jellyfin', name: 'friend', version: '12.4.0' };
  const movie = (extra: object) => ({ kind: 'movie', itemId: 'm1', title: 'Up', ids: { tmdb: '14160' }, dateAdded: '2020-01-01T00:00:00.000Z', isDisc: false, ...extra });
  const catalog = parseCatalog({
    server,
    takenAt: '2026-12-11T00:00:00.000Z',
    movies: [
      movie({ genres: ['Animation', 7, '', 'x'.repeat(61)], rating: 8.3, officialRating: 'PG' }),
      movie({ itemId: 'm2', genres: 'Drama', rating: 11, officialRating: 'R'.repeat(21) }),
    ],
    episodes: [],
    shows: [
      { itemId: 's1', title: 'Monk', year: 2002, ids: { tvdb: '78490', tmdb: '../x' }, genres: ['Comedy'], rating: 7.9, officialRating: 'TV-PG' },
      { itemId: 's2' },
      'junk',
    ],
  });
  assert.deepEqual(catalog.movies.map(({ itemId, genres, rating, officialRating }) => ({ itemId, genres, rating, officialRating })), [
    { itemId: 'm1', genres: ['Animation'], rating: 8.3, officialRating: 'PG' },
    { itemId: 'm2', genres: undefined, rating: undefined, officialRating: undefined },
  ]);
  assert.deepEqual(catalog.shows, [{ itemId: 's1', title: 'Monk', year: 2002, ids: { tvdb: '78490' }, genres: ['Comedy'], rating: 7.9, officialRating: 'TV-PG' }]);
  assert.deepEqual(parseCatalog({ server, takenAt: '2026-12-11T00:00:00.000Z', movies: [], episodes: [] }).shows, []);
});
