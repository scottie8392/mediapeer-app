import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkArrRequest } from '../../src/arr.ts';
import type { ArrConfig, ArrScope } from '../../src/arr.ts';
import type { Ask, SaveStatus, ServerKind } from '../../src/domain.ts';
import { startFakeArr } from '../fakes/arr.ts';
import type { FakeArr } from '../fakes/arr.ts';
import { eventually, startMediaPeer } from '../fakes/mediaPeer.ts';
import { asFriend, FRIEND_TOKEN, friendEpisode, friendMovie, keyOf, startFakeFriend } from '../fakes/friend.ts';
import type { FriendTitle } from '../fakes/friend.ts';
import { LIBS, rawEpisode, rawMovie, rawSeries, startFakeMediaServer } from '../fakes/mediaServer.ts';
import type { FakeItem } from '../fakes/mediaServer.ts';
import type { KeptRow, View } from '../../src/view.ts';

const run = promisify(execFile);
const CLI = new URL('../../src/cli.ts', import.meta.url).pathname;
const ON_SERVER = '/data/mediapeer';
const SAVED_ON_SERVER = '/data/saved';
const bytes = (n: number, seed: number) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + seed) % 256);
const UP = friendMovie('Up', 2009, '14160', { container: 'mkv', sizeBytes: 5000 });
const UP_PATH = 'Movies/Up (2009) [tmdbid-14160]/Up (2009).mkv';
const UP_FILE = bytes(5000, 1);
const LOST = friendEpisode('Lost', 2004, '73739', 1, 1, { container: 'mkv' });
const LOST_PATH = 'TV/Lost (2004) [tvdbid-73739]/Season 01/Lost (2004) - S01E01.mkv';
const KNOWN = { movies: [{ tmdbId: 14160, title: 'Up', year: 2009 }], series: [{ tvdbId: 73739, title: 'Lost', year: 2004, episodes: [[1, 1], [1, 2]] as [number, number][] }] };

// fromPage: Radarr and Sonarr run but are not set up yet; the test sets them up from the page.
type Options = { kind?: ServerKind; radarr?: boolean; sonarr?: boolean; fromPage?: boolean };

async function scenario(titles: FriendTitle[], opts: Options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-arr-'));
  const friend = await startFakeFriend(titles);
  const own = await startFakeMediaServer({ kind: opts.kind ?? 'emby', libraries: [LIBS.movies, LIBS.shows], items: [] });
  const saves = { root: join(dir, 'saves'), rootOnServer: SAVED_ON_SERVER };
  const radarr = opts.radarr === false ? undefined : await startFakeArr('radarr', join(dir, 'movies'), KNOWN);
  const sonarr = opts.sonarr === false ? undefined : await startFakeArr('sonarr', join(dir, 'shows'), KNOWN);
  const arr: ArrConfig = { ...(radarr && { radarr: { url: radarr.url, key: radarr.key } }), ...(sonarr && { sonarr: { url: sonarr.url, key: sonarr.key } }), saveRootOnArr: saves.root };
  const alex = await startMediaPeer('Alex', { pointers: { root: join(dir, 'pointers'), rootOnServer: ON_SERVER }, saves, arr: opts.fromPage ? undefined : arr, dir: join(dir, 'data') });
  const login = { kind: own.kind, url: own.url, adminUser: own.admin.name, adminPassword: own.admin.password, sharedLibraryIds: [LIBS.movies.itemId, LIBS.shows.itemId] };
  assert.equal((await alex.call('POST', '/api/setup/server', login)).status, 200);
  alex.store.put({ friends: [asFriend({ name: 'Sam', url: friend.url, outboundToken: FRIEND_TOKEN, inboundTokenHash: '00' })] });
  assert.equal((await alex.call('POST', '/api/write-mode', { movieLibraryId: LIBS.movies.itemId, tvLibraryId: LIBS.shows.itemId })).status, 200);
  const show = rawSeries(LIBS.shows, 'Lost', 2004, { Tvdb: '73739' });
  own.items.push(show);
  // An item on the own server for a title, at a path under one of its folders, as after a scan.
  const item = (key: string, path: string): FakeItem => {
    const raw = key === keyOf(UP) ? rawMovie(LIBS.movies, 'Up', 2009, { Tmdb: '14160' }, { Path: path }) : rawEpisode(show, 1, 1, { Path: path });
    own.items.push(raw);
    return raw;
  };
  const pointerPath = (key: string) => `${ON_SERVER}/${alex.store.pointers().find((p) => p.itemKey === key)!.relPath}`;
  return {
    friend,
    own,
    alex,
    radarr,
    sonarr,
    saves,
    item,
    pointerPath,
    sync: async () => (await alex.call('POST', '/api/sync')).body,
    status: async (key: string): Promise<SaveStatus | undefined> => (await alex.call('GET', '/api/saves')).body.saves.find((r: { itemKey: string }) => r.itemKey === key)?.status,
    asks: async (): Promise<Ask[]> => (await alex.call('GET', '/api/asks')).body.asks,
    view: async (): Promise<View> => (await alex.call('GET', '/api/view')).body,
    kept: async (key: string): Promise<KeptRow | undefined> => ((await alex.call('GET', '/api/view')).body as View).kept.find((r) => r.itemKey === key),
    close: async () => {
      await alex.close();
      await friend.close();
      await own.close();
      await radarr?.close();
      await sonarr?.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// A hearted movie and a part-watched episode, saved from the friend's library (so kept for good), copied and
// scanned in from MediaPeer's save folder.
async function savedAndScanned(t: Awaited<ReturnType<typeof scenario>>) {
  const owner = t.own.owner.Id;
  t.own.setUserData(owner, t.item(keyOf(UP), t.pointerPath(keyOf(UP))).Id, { IsFavorite: true });
  t.own.setUserData(owner, t.item(keyOf(LOST), t.pointerPath(keyOf(LOST))).Id, { PlaybackPositionTicks: 9_000_000, PlayCount: 1, LastPlayedDate: '2026-12-01T20:00:00.0000000Z' });
  await t.sync();
  for (const key of [keyOf(UP), keyOf(LOST)]) assert.equal((await t.alex.call('POST', '/api/saves', { itemKey: key })).status, 200);
  await eventually(async () => ((await t.status(keyOf(UP)))?.state === 'saved' && (await t.status(keyOf(LOST)))?.state === 'saved') || undefined);
  await t.sync(); // after the syncs each landed copy starts
  return { up: t.item(keyOf(UP), `${SAVED_ON_SERVER}/${UP_PATH}`), lost: t.item(keyOf(LOST), `${SAVED_ON_SERVER}/${LOST_PATH}`) };
}

for (const kind of ['emby', 'jellyfin'] as ServerKind[]) test(`${kind}: a saved copy is handed to Radarr or Sonarr, which move it into their folder; the heart and position follow it to the item it becomes`, async () => {
  const t = await scenario([{ item: UP, file: { bytes: UP_FILE } }, { item: LOST, file: { bytes: bytes(3000, 2) } }], { kind });
  try {
    t.radarr!.titles.push({ id: 50, tmdbId: 1, title: 'Old', year: 1990, qualityProfileId: 4, path: join(t.radarr!.root, 'Old (1990)'), hasFile: true });
    const saved = await savedAndScanned(t);
    const synced = await t.sync();
    assert.deepEqual(synced.handoff, { handed: 2, kept: 0, failed: 0 });
    assert.deepEqual(t.alex.store.pointers(), [], 'the pointers went once the copies were scanned in');

    const movie = t.radarr!.titles.find((m) => m.tmdbId === 14160)!;
    assert.deepEqual([movie.monitored, movie.qualityProfileId, movie.rootFolderPath, movie.addOptions], [true, 4, t.radarr!.root, { searchForMovie: false }], 'added wanted, with the profile most titles use, and no search');
    const moved = join(t.radarr!.root, 'Up (2009)', 'Up (2009).mkv');
    assert.deepEqual(new Uint8Array(readFileSync(moved)), UP_FILE, "the copy is in Radarr's folder now");
    assert.equal(existsSync(join(t.saves.root, UP_PATH)), false, "and no longer in MediaPeer's");
    assert.deepEqual([existsSync(join(t.saves.root, 'Movies', 'Up (2009) [tmdbid-14160]')), existsSync(join(t.saves.root, 'TV', 'Lost (2004) [tvdbid-73739]')), existsSync(join(t.saves.root, 'Movies'))], [false, false, true], 'the emptied title folders go; Movies stays');
    const up = await t.status(keyOf(UP));
    assert.deepEqual(up?.state === 'handed-over' && [up.bytes, up.arr, up.path], [5000, 'Radarr', moved]);

    const series = t.sonarr!.titles[0];
    assert.deepEqual([series.addOptions.monitor, series.monitorNewItems, series.monitored], ['none', 'none', true], 'a new show is wanted, but none of its episodes, old or new, of its own');
    const episodes = t.sonarr!.episodes.map((e) => [e.episodeNumber, e.monitored, e.hasFile]);
    assert.deepEqual(episodes, [[1, true, true], [2, false, false]], 'only the episode handed over is wanted, and it has its file');
    assert.ok(existsSync(join(t.sonarr!.root, 'Lost (2004)', 'Season 01', 'Lost - S01E01.mkv')));
    const writes = [...t.radarr!.writes(), ...t.sonarr!.writes()].map((w) => `${w.method} ${w.path} ${w.body.name ?? ''}`.trim());
    assert.deepEqual(writes, ['POST /api/v3/movie', 'POST /api/v3/command ManualImport', 'POST /api/v3/series', 'PUT /api/v3/series/editor', 'POST /api/v3/command ManualImport', 'PUT /api/v3/episode/monitor']);
    assert.deepEqual([...t.radarr!.commands, ...t.sonarr!.commands].map((c) => [c.name, c.importMode]), [['ManualImport', 'move'], ['ManualImport', 'move']], 'nothing searched');
    const row = await t.kept(keyOf(UP));
    assert.deepEqual([row?.title, row?.kind, row?.copy], ['Up (2009)', 'forever', up], 'the page shows where Radarr put it');

    // The server scans: the saved items go, the imported ones come in.
    t.own.items.splice(t.own.items.indexOf(saved.up), 1);
    t.own.items.splice(t.own.items.indexOf(saved.lost), 1);
    const upNow = t.item(keyOf(UP), '/media/Movies/Up (2009)/Up (2009).mkv');
    const lostNow = t.item(keyOf(LOST), '/media/Shows/Lost (2004)/Season 01/Lost - S01E01.mkv');
    const after = await t.sync();
    assert.deepEqual(after.carry, { ok: true, taken: 0, carried: 2, waiting: 0 });
    const owner = t.own.owner.Id;
    assert.equal(t.own.userDataOf(owner, upNow.Id).IsFavorite, true, 'the heart is on the movie Radarr has now');
    assert.equal(t.own.userDataOf(owner, lostNow.Id).PlaybackPositionTicks, 9_000_000, 'the position is on the episode Sonarr has now');
    assert.deepEqual(t.alex.store.pointers(), [], 'no pointer comes back');
    assert.equal(after.handoff, undefined, 'nothing more to hand over');
  } finally {
    await t.close();
  }
});

test('a saved copy a player is playing is handed over only once the player stops', async () => {
  const t = await scenario([{ item: UP, file: { bytes: UP_FILE } }, { item: LOST, file: { bytes: bytes(3000, 2) } }]);
  try {
    const saved = await savedAndScanned(t);
    t.own.playing.push({ itemId: saved.up.Id });
    assert.deepEqual((await t.sync()).handoff, { handed: 1, kept: 0, failed: 0 }, 'the episode goes; the movie being played waits');
    assert.ok(existsSync(join(t.saves.root, UP_PATH)));
    t.own.playing.length = 0;
    assert.deepEqual((await t.sync()).handoff, { handed: 1, kept: 0, failed: 0 });
    assert.equal(existsSync(join(t.saves.root, UP_PATH)), false);
  } finally {
    await t.close();
  }
});

test('Radarr and Sonarr set up from the page take part from the next sync, with no restart', async () => {
  const t = await scenario([{ item: UP, file: { bytes: UP_FILE } }, { item: LOST, file: { bytes: bytes(3000, 2) } }], { fromPage: true });
  try {
    await savedAndScanned(t);
    assert.equal((await t.sync()).handoff, undefined, 'neither is set up: nothing to hand over to');
    for (const fake of [t.radarr!, t.sonarr!]) {
      const res = await t.alex.call('POST', '/api/arr/connect', { which: fake.kind, url: fake.url, key: fake.key });
      assert.equal(res.status, 200, JSON.stringify(res.body));
    }
    assert.deepEqual((await t.sync()).handoff, { handed: 2, kept: 0, failed: 0 });
    assert.equal(t.radarr!.titles[0]?.tmdbId, 14160);
  } finally {
    await t.close();
  }
});

test('a title Radarr already has a file for keeps its file and the saved copy stays; a failed hand-over is tried again; turned off, nothing is handed over', async () => {
  const t = await scenario([{ item: UP, file: { bytes: UP_FILE } }, { item: LOST, file: { bytes: bytes(3000, 2) } }], { sonarr: false });
  try {
    const theirs = join(t.radarr!.root, 'Up (2009)', 'Up.2009.1080p.mkv');
    mkdirSync(join(theirs, '..'), { recursive: true });
    writeFileSync(theirs, 'theirs');
    t.radarr!.titles.push({ id: 7, tmdbId: 14160, title: 'Up', year: 2009, qualityProfileId: 1, path: join(t.radarr!.root, 'Up (2009)'), hasFile: true, movieFile: { path: theirs } });
    assert.equal((await t.alex.call('POST', '/api/settings', { save: { handoff: false } })).status, 200);
    await savedAndScanned(t);
    assert.equal((await t.sync()).handoff, undefined, 'turned off');
    // Only the TRaSH minimum's check reads Radarr: its settings, and once its movies to count those of reduced quality
    // (trashRun.ts); and whether it keeps upgrading, its indexers too (upgrading.ts).
    assert.deepEqual(t.radarr!.requests.filter((r) => !/^\/api\/v3\/(qualityprofile|customformat|notification|movie|indexer|config\/indexer)$/.test(r.path) || r.method !== 'GET'), []);
    assert.equal((await t.alex.call('POST', '/api/settings', { save: { handoff: true } })).status, 200);
    await t.sync(); // turning it on starts a sync of its own; this one follows it
    assert.deepEqual(t.alex.store.get('lastSync')?.handoff, undefined, 'nothing left to hand over');
    assert.equal(readFileSync(theirs, 'utf8'), 'theirs', "Radarr's file is untouched");
    assert.ok(existsSync(join(t.saves.root, UP_PATH)), 'the saved copy stays');
    assert.deepEqual(t.radarr!.writes(), []);
    const up = await t.status(keyOf(UP));
    assert.deepEqual(up?.state === 'saved' && up.handoff, { state: 'kept', why: "Radarr already has a file for Up, so the saved copy stays in MediaPeer's folder." });
    assert.equal((await t.status(keyOf(LOST)))?.state, 'saved');
    assert.deepEqual((await t.kept(keyOf(UP)))?.copy, up, 'the page shows why the copy stays');
    const lookups = () => t.radarr!.requests.filter((r) => r.path.startsWith('/api/v3/movie/lookup')).length;
    assert.equal(lookups(), 1, 'asked once');
    await t.sync();
    assert.equal(lookups(), 1, 'and not again');

    // Radarr loses the file and stops answering: the hand-over fails, and is tried again when due.
    t.radarr!.titles.length = 0;
    t.alex.store.saves.put({ ...t.alex.store.saves.get(keyOf(UP))!, status: { state: 'saved', bytes: 5000, savedAt: new Date().toISOString() } });
    await t.radarr!.close();
    assert.deepEqual((await t.sync()).handoff, { handed: 0, kept: 0, failed: 1 });
    const failed = await t.status(keyOf(UP));
    assert.ok(failed?.state === 'saved' && failed.handoff?.state === 'failed' && failed.handoff.attempts === 1 && /Radarr at .* did not answer/.test(failed.handoff.error));
    assert.equal((await t.sync()).handoff, undefined, 'not again before it is due');
    assert.deepEqual((await t.kept(keyOf(UP)))?.copy, failed, 'the page shows the failed hand-over and when it is tried again');

    // When the retry comes due, a sync runs by itself, well before the hour-long sync interval.
    const soon = { ...failed.handoff, retryAt: new Date(Date.now() + 300).toISOString() };
    t.alex.store.saves.put({ ...t.alex.store.saves.get(keyOf(UP))!, status: { ...failed, handoff: soon } });
    await t.sync();
    await eventually(async () => {
      const s = await t.status(keyOf(UP));
      return s?.state === 'saved' && s.handoff?.state === 'failed' && s.handoff.attempts === 2 ? s : undefined;
    });
  } finally {
    await t.close();
  }
});

test('only a copy kept for good is handed over: a hearted or watched copy stays in MediaPeer\'s folder until you save it yourself', async () => {
  const t = await scenario([{ item: UP, file: { bytes: UP_FILE } }, { item: LOST, file: { bytes: bytes(3000, 2) } }]);
  try {
    const owner = t.own.owner.Id;
    t.own.setUserData(owner, t.item(keyOf(UP), t.pointerPath(keyOf(UP))).Id, { IsFavorite: true });
    t.own.setUserData(owner, t.item(keyOf(LOST), t.pointerPath(keyOf(LOST))).Id, { PlaybackPositionTicks: 9_000_000 });
    await t.sync();
    assert.equal((await t.alex.call('POST', '/api/settings', { save: { enabled: true } })).status, 200);
    await eventually(async () => ((await t.status(keyOf(UP)))?.state === 'saved' && (await t.status(keyOf(LOST)))?.state === 'saved') || undefined);
    t.item(keyOf(UP), `${SAVED_ON_SERVER}/${UP_PATH}`);
    t.item(keyOf(LOST), `${SAVED_ON_SERVER}/${LOST_PATH}`);
    for (let i = 0; i < 3; i++) assert.equal((await t.sync()).handoff, undefined);
    assert.deepEqual([...t.radarr!.writes(), ...t.sonarr!.writes()], [], 'Radarr and Sonarr are not asked to take them');
    assert.deepEqual([(await t.kept(keyOf(UP)))?.kind, (await t.kept(keyOf(LOST)))?.kind], ['hearted', 'watching']);
    assert.ok(existsSync(join(t.saves.root, UP_PATH)) && existsSync(join(t.saves.root, LOST_PATH)));

    // The friend deletes Up and the heart goes: the copy is kept for good now, and the next sync hands it over.
    t.friend.titles.delete(keyOf(UP));
    for (const item of t.own.items.filter((i) => i.Type === 'Movie')) t.own.setUserData(owner, item.Id, { IsFavorite: false });
    assert.deepEqual((await t.sync()).keep, { removing: 0, forever: 1 });
    assert.deepEqual((await t.kept(keyOf(UP)))?.kind, 'forever');
    assert.deepEqual((await t.sync()).handoff, { handed: 1, kept: 0, failed: 0 }, 'kept for good now, so Radarr takes it');
    assert.equal((await t.status(keyOf(LOST)))?.state, 'saved');
  } finally {
    await t.close();
  }
});

test('a yes to "Get it back?" adds the title to Radarr or Sonarr and searches; with none set up, the ask says so', async () => {
  for (const arr of [true, false]) {
    const t = await scenario([{ item: UP }, { item: LOST }], { radarr: arr, sonarr: arr });
    try {
      const owner = t.own.owner.Id;
      t.own.setUserData(owner, t.item(keyOf(UP), t.pointerPath(keyOf(UP))).Id, { IsFavorite: true });
      t.own.setUserData(owner, t.item(keyOf(LOST), t.pointerPath(keyOf(LOST))).Id, { PlaybackPositionTicks: 1000, LastPlayedDate: new Date().toISOString() });
      await t.sync();
      t.friend.titles.clear();
      assert.equal((await t.sync()).asked, 2);
      const view = await t.view();
      const states = arr ? [{ state: 'set-up', url: t.radarr!.url }, { state: 'set-up', url: t.sonarr!.url }] : [{ state: 'not-set-up' }, { state: 'not-set-up' }];
      assert.deepEqual(view.arr, { radarr: states[0], sonarr: states[1] }, 'the page says what a yes does from these');
      assert.deepEqual(view.asks.map((a) => [a.itemKey, a.title, a.reasons, a.sizeBytes, a.state]).sort(), [
        [keyOf(LOST), 'Lost (2004) - S01E01', ['watching'], undefined, 'open'],
        [keyOf(UP), 'Up (2009)', ['hearted'], 5000, 'open'],
      ]);
      if (!arr) {
        const no = await t.alex.call('POST', '/api/asks', { itemKey: keyOf(UP), answer: 'yes' });
        assert.deepEqual([no.status, no.body.state, no.body.error], [200, 'failed', 'Radarr is not set up, so MediaPeer cannot download it for you.']);
        continue;
      }

      const up = await t.alex.call('POST', '/api/asks', { itemKey: keyOf(UP), answer: 'yes' });
      assert.deepEqual([up.body.state, up.body.note], ['done', "Added to Radarr, which is searching for it. Its size may differ from your friend's copy."]);
      const movie = t.radarr!.titles[0];
      assert.deepEqual([movie.tmdbId, movie.monitored, movie.addOptions], [14160, true, { searchForMovie: true }]);
      const lost = await t.alex.call('POST', '/api/asks', { itemKey: keyOf(LOST), answer: 'yes' });
      assert.equal(lost.body.state, 'done', JSON.stringify(lost.body));
      assert.deepEqual(t.sonarr!.episodes.map((e) => [e.episodeNumber, e.monitored]), [[1, true], [2, false]], 'only the asked-for episode is wanted');
      assert.deepEqual(t.sonarr!.commands.map((c) => [c.name, c.episodeIds]), [['EpisodeSearch', [t.sonarr!.episodes[0].id]]]);

      // A movie Radarr has, without a file: it is wanted again and searched for.
      t.radarr!.titles[0] = { ...movie, monitored: false };
      t.radarr!.commands.length = 0;
      t.alex.store.asks.put({ itemKey: keyOf(UP), title: 'Up (2009)', reasons: ['hearted'], askedAt: new Date().toISOString(), state: 'open' });
      const again = await t.alex.call('POST', '/api/asks', { itemKey: keyOf(UP), answer: 'yes' });
      assert.equal(again.body.state, 'done');
      assert.deepEqual([t.radarr!.titles[0].monitored, t.radarr!.commands.map((c) => [c.name, c.movieIds])], [true, [['MoviesSearch', [movie.id]]]]);
      assert.equal(t.radarr!.titles.length, 1, 'not added twice');
    } finally {
      await t.close();
    }
  }
});

test("MediaPeer's Radarr/Sonarr client sends only the writes for the one title it works on", () => {
  const scope: ArrScope = { tmdbId: 14160, tvdbId: 73739, movieIds: [7], seriesIds: [3], episodeIds: [11, 12], importUnder: '/saves' };
  const ok = (method: string, path: string, body?: unknown) => assert.doesNotThrow(() => checkArrRequest(method, path, body, scope), `${method} ${path} ${JSON.stringify(body)}`);
  const refused = (method: string, path: string, body?: unknown) => assert.throws(() => checkArrRequest(method, path, body, scope), /refused/, `${method} ${path} ${JSON.stringify(body)}`);
  ok('GET', '/api/v3/movie');
  ok('POST', '/api/v3/movie', { tmdbId: 14160, addOptions: { searchForMovie: false } });
  ok('POST', '/api/v3/series', { tvdbId: 73739, addOptions: { monitor: 'none' } });
  ok('PUT', '/api/v3/movie/editor', { movieIds: [7], monitored: true });
  ok('PUT', '/api/v3/series/editor', { seriesIds: [3], monitored: true });
  ok('PUT', '/api/v3/episode/monitor', { episodeIds: [11], monitored: true });
  ok('POST', '/api/v3/command', { name: 'MoviesSearch', movieIds: [7] });
  ok('POST', '/api/v3/command', { name: 'EpisodeSearch', episodeIds: [11, 12] });
  ok('POST', '/api/v3/command', { name: 'ManualImport', importMode: 'move', files: [{ path: '/saves/Movies/Up/Up.mkv', movieId: 7 }] });
  ok('POST', '/api/v3/command', { name: 'ManualImport', importMode: 'move', files: [{ path: '/saves/TV/Lost/Lost.mkv', seriesId: 3, episodeIds: [11] }] });

  refused('DELETE', '/api/v3/movie/7');
  refused('DELETE', '/api/v3/moviefile/7');
  refused('PUT', '/api/v3/movie/7', { monitored: true });
  refused('POST', '/api/v3/movie', { tmdbId: 1, addOptions: {} });
  refused('POST', '/api/v3/series', { tvdbId: 1, addOptions: {} });
  refused('PUT', '/api/v3/movie/editor', { movieIds: [8], monitored: true });
  refused('PUT', '/api/v3/movie/editor', { movieIds: [7], monitored: false });
  refused('PUT', '/api/v3/movie/editor', { movieIds: [7], monitored: true, deleteFiles: true });
  refused('PUT', '/api/v3/episode/monitor', { episodeIds: [99], monitored: true });
  refused('PUT', '/api/v3/series/editor', { seriesIds: [3], monitored: true, deleteFiles: true });
  refused('PUT', '/api/v3/series/editor', { seriesIds: [4], monitored: true });
  refused('POST', '/api/v3/command', { name: 'MoviesSearch', movieIds: [] });
  refused('POST', '/api/v3/command', { name: 'MoviesSearch', movieIds: [8] });
  refused('POST', '/api/v3/command', { name: 'RescanMovie', movieId: 7 });
  refused('POST', '/api/v3/command', { name: 'DeleteMovie', movieIds: [7] });
  refused('POST', '/api/v3/command', { name: 'ManualImport', importMode: 'copy', files: [{ path: '/saves/Movies/Up/Up.mkv', movieId: 7 }] });
  refused('POST', '/api/v3/command', { name: 'ManualImport', importMode: 'move', files: [{ path: '/media/Movies/Up.mkv', movieId: 7 }] });
  refused('POST', '/api/v3/command', { name: 'ManualImport', importMode: 'move', files: [{ path: '/saves/../media/Up.mkv', movieId: 7 }] });
  refused('POST', '/api/v3/command', { name: 'ManualImport', importMode: 'move', files: [{ path: '/saves/Movies/Up/Up.mkv', movieId: 8 }] });
  refused('POST', '/api/v3/command', { name: 'ManualImport', importMode: 'move', files: [{ path: '/saves/TV/Lost.mkv', seriesId: 3, episodeIds: [99] }] });
  refused('POST', '/api/v3/command', { name: 'ManualImport', importMode: 'move', files: [] });
  refused('POST', '/api/v3/rootfolder', { path: '/x' });
  refused('PUT', '/api/v3/config/host', {});
  assert.throws(() => checkArrRequest('POST', '/api/v3/command', { name: 'ManualImport', importMode: 'move', files: [{ path: '/media/Up.mkv', movieId: 7 }] }, { ...scope, importUnder: '' }), /refused/, 'no save folder, no import');
});

test('serve refuses a Radarr or Sonarr set up halfway', async () => {
  for (const env of [{ MEDIAPEER_RADARR_URL: 'http://127.0.0.1:7878' }, { MEDIAPEER_SONARR_KEY: 'abc' }, { MEDIAPEER_RADARR_URL: 'radarr', MEDIAPEER_RADARR_KEY: 'abc' }]) {
    await assert.rejects(run(process.execPath, [CLI, 'serve'], { env: { ...process.env, ...env } }), (err: { code: number; stderr: string }) => {
      assert.equal(err.code, 2);
      assert.match(err.stderr, /Set both MEDIAPEER_(RADARR|SONARR)_URL \(a full address\) and MEDIAPEER_(RADARR|SONARR)_KEY, or neither\./);
      return true;
    });
  }
});
