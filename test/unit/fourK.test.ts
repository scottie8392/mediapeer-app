// 4K (owner, 2026-12-21): "Save 4K copies to my box" is off unless turned on. 4K always streams; off, MediaPeer never
// saves a 2160p file. Watching a title only friends' 4K copies have saves a friend's 1080p copy when one has it, else
// asks the viewer's own Radarr or Sonarr for 1080p (src/ask1080.ts, arr.ts ask1080p), a write fenced to exactly that.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ArrRefused, ask1080p, checkArrRequest, is1080Profile } from '../../src/arr.ts';
import { ask1080Step } from '../../src/ask1080.ts';
import type { ArrScope } from '../../src/arr.ts';
import type { Quality } from '../../src/domain.ts';
import { profile, startFakeArr } from '../fakes/arr.ts';
import type { FakeArr } from '../fakes/arr.ts';
import { asFriend, FRIEND_TOKEN, friendMovie, keyOf, startFakeFriend } from '../fakes/friend.ts';
import type { FriendTitle } from '../fakes/friend.ts';
import { eventually, startMediaPeer } from '../fakes/mediaPeer.ts';
import { LIBS, rawMovie, startFakeMediaServer } from '../fakes/mediaServer.ts';

const ON_SERVER = '/data/mediapeer';
const bytes = (n: number, seed: number) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + seed) % 256);
const UHD: Quality = { release: 'Up.2009.2160p.UHD.BluRay.x265-GRP', width: 3840, height: 2160, codec: 'hevc', hdr: true, videoKbps: 40_000 };
const HD: Quality = { release: 'Up.2009.1080p.BluRay.x264-GRP', width: 1920, height: 1080, codec: 'h264', hdr: false, videoKbps: 9_000 };
const UP_4K = friendMovie('Up', 2009, '14160', { container: 'mkv', quality: UHD });
const UP_HD = friendMovie('Up', 2009, '14160', { container: 'mkv', quality: HD });
const SAM_FILE = bytes(8000, 1);
const RILEY_FILE = bytes(5000, 2);
const KNOWN = { movies: [{ tmdbId: 14160, title: 'Up', year: 2009 }], series: [{ tvdbId: 73739, title: 'Lost', year: 2004, episodes: [[1, 1], [1, 2], [1, 3]] as [number, number][] }] };
const quality = (name: string, resolution: number) => ({ quality: { id: resolution, name, resolution }, items: [], allowed: true });
// As Radarr's own defaults: Any lets in 4K too; HD-1080p is the one profile with 1080p and no 4K; Ultra-HD is 4K only.
const PROFILES = [
  profile(1, 'Any', { items: [quality('Bluray-1080p', 1080), quality('Bluray-2160p', 2160)] }),
  profile(4, 'HD-1080p', { items: [quality('WEBDL-1080p', 1080), quality('Bluray-1080p', 1080)] }),
  profile(5, 'Ultra-HD', { items: [quality('Bluray-2160p', 2160)] }),
];

async function scenario(titles: FriendTitle[], { radarr: withRadarr = true, inRadarr = [] as any[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-4k-'));
  const sam = await startFakeFriend(titles);
  const own = await startFakeMediaServer({ kind: 'emby', libraries: [LIBS.movies, LIBS.shows], items: [] });
  const saves = { root: join(dir, 'saves'), rootOnServer: '/data/saved' };
  const radarr = withRadarr ? await startFakeArr('radarr', join(dir, 'movies'), KNOWN, {}, { profiles: PROFILES, movies: inRadarr }) : undefined;
  const alex = await startMediaPeer('Alex', { pointers: { root: join(dir, 'pointers'), rootOnServer: ON_SERVER }, saves, dir: join(dir, 'data'), ...(radarr && { arr: { radarr: { url: radarr.url, key: radarr.key }, saveRootOnArr: saves.root } }) });
  const login = { kind: own.kind, url: own.url, adminUser: own.admin.name, adminPassword: own.admin.password, sharedLibraryIds: [LIBS.movies.itemId, LIBS.shows.itemId] };
  assert.equal((await alex.call('POST', '/api/setup/server', login)).status, 200);
  alex.store.put({ friends: [asFriend({ name: 'Sam', url: sam.url, outboundToken: FRIEND_TOKEN, inboundTokenHash: '00' })] });
  assert.equal((await alex.call('POST', '/api/write-mode', { movieLibraryId: LIBS.movies.itemId, tvLibraryId: LIBS.shows.itemId })).status, 200);
  assert.equal((await alex.call('POST', '/api/settings', { save: { enabled: true } })).status, 200);
  await alex.call('POST', '/api/sync');
  // The pointer as the server scanned it in, being watched or hearted by the server's owner.
  const mark = (key: string, data: Record<string, unknown>) => {
    const item = rawMovie(LIBS.movies, 'Up', 2009, { Tmdb: key.split(':')[2]! }, { Path: `${ON_SERVER}/${alex.store.pointers().find((p) => p.itemKey === key)!.relPath}` });
    own.items.push(item);
    own.setUserData(own.owner.Id, item.Id, data);
  };
  const kept = async (key: string) => (await alex.call('GET', '/api/view')).body.kept.find((r: { itemKey: string }) => r.itemKey === key);
  return {
    alex,
    sam,
    radarr,
    saves,
    mark,
    kept,
    close: async () => {
      await alex.close();
      await sam.close();
      await own.close();
      await radarr?.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
const WATCHING = { PlaybackPositionTicks: 12_000_000_000, PlayCount: 1, LastPlayedDate: '2026-12-01T20:00:00.0000000Z' };
const writes = (arr: FakeArr | undefined) => arr!.writes().map((w) => `${w.method} ${w.path}`);

test('Save 4K copies to my box is off unless turned on', async () => {
  const alex = await startMediaPeer('Alex');
  try {
    assert.equal((await alex.call('GET', '/api/view')).body.saving.settings.save4k, false);
    assert.equal((await alex.call('POST', '/api/settings', { save: { save4k: true } })).body.save.save4k, true);
    assert.equal((await alex.call('POST', '/api/settings', { save: { save4k: 'yes' } })).status, 400);
  } finally {
    await alex.close();
  }
});

test('watching a title only a friend has in 4K: it streams, nothing is saved, your Radarr is asked for 1080p with your 1080p profile, once; Kept safe says 1080p on the way', async () => {
  const t = await scenario([{ item: UP_4K, file: { bytes: SAM_FILE } }]);
  try {
    const up = keyOf(UP_4K);
    t.mark(up, WATCHING);
    await t.alex.call('POST', '/api/sync');
    assert.deepEqual(t.alex.store.saves.all(), [], 'no 4K copy saved');
    assert.deepEqual(t.sam.streams, []);
    assert.deepEqual(writes(t.radarr), ['POST /api/v3/movie'], 'one write');
    const [added] = t.radarr!.writes();
    assert.deepEqual([added!.body.tmdbId, added!.body.qualityProfileId, added!.body.monitored, added!.body.addOptions], [14160, 4, true, { searchForMovie: true }]);
    assert.deepEqual((await t.kept(up)).uhd, { state: 'asked', note: 'Radarr is getting it.' });
    assert.equal((await t.kept(up)).copy.state, 'none');
    assert.ok(t.alex.store.pointers().some((p) => p.itemKey === up), 'it streams from Sam');
    await t.alex.call('POST', '/api/sync');
    assert.deepEqual(writes(t.radarr), ['POST /api/v3/movie'], 'asked once');

    // Riley has it in 1080p: that copy is saved, and the ask is done with.
    const riley = await startFakeFriend([{ item: UP_HD, file: { bytes: RILEY_FILE } }]);
    try {
      t.alex.store.put({ friends: [...t.alex.store.get('friends'), asFriend({ id: '5a000002', name: 'Riley', url: riley.url, outboundToken: FRIEND_TOKEN, inboundTokenHash: '01' })] });
      await t.alex.call('POST', '/api/sync');
      await eventually(async () => (t.alex.store.saves.get(up)?.status.state === 'saved' ? true : undefined));
      assert.deepEqual(new Uint8Array(readFileSync(join(t.saves.root, t.alex.store.saves.get(up)!.relPath))), RILEY_FILE, "Riley's 1080p copy, not Sam's 4K one");
      assert.deepEqual(t.sam.streams, []);
      assert.deepEqual(t.alex.store.get('dryRun')!.pointers[0]!.sources.map((s) => [s.friend, s.uhd]), [['5a000001', true], ['5a000002', undefined]], "Sam's 4K copy is still the one that streams");
      assert.deepEqual(t.alex.store.get('asked1080'), []);
      assert.equal((await t.kept(up)).uhd, undefined);
    } finally {
      await riley.close();
    }
  } finally {
    await t.close();
  }
});

test('an ask Radarr fails is kept with its error, and asked again a day later', async () => {
  const t = await scenario([{ item: UP_4K, file: { bytes: SAM_FILE } }]);
  try {
    const up = keyOf(UP_4K);
    t.radarr!.intercept = ({ method }) => (method === 'POST' ? 503 : undefined);
    t.mark(up, WATCHING);
    await t.alex.call('POST', '/api/sync');
    assert.match((await t.kept(up)).uhd.error, /Radarr answered 503 to POST \/api\/v3\/movie/);
    await t.alex.call('POST', '/api/sync');
    assert.equal(t.radarr!.requests.filter((r) => r.method === 'POST').length, 0, 'not asked again at once');
    t.radarr!.intercept = undefined;
    const arr = { radarr: { url: t.radarr!.url, key: t.radarr!.key }, saveRootOnArr: t.saves.root };
    assert.deepEqual(await ask1080Step(t.alex.store, arr, Date.now() + 25 * 3_600_000), { asked: 1, failed: 0 });
    assert.deepEqual(writes(t.radarr), ['POST /api/v3/movie']);
  } finally {
    await t.close();
  }
});

test('with Save 4K copies on, the 4K copy is saved and nothing is asked of Radarr', async () => {
  const t = await scenario([{ item: UP_4K, file: { bytes: SAM_FILE } }]);
  try {
    const up = keyOf(UP_4K);
    assert.equal((await t.alex.call('POST', '/api/settings', { save: { save4k: true } })).status, 200);
    t.mark(up, WATCHING);
    await t.alex.call('POST', '/api/sync');
    await eventually(async () => (t.alex.store.saves.get(up)?.status.state === 'saved' ? true : undefined));
    assert.deepEqual(new Uint8Array(readFileSync(join(t.saves.root, t.alex.store.saves.get(up)!.relPath))), SAM_FILE);
    assert.deepEqual(writes(t.radarr), []);
  } finally {
    await t.close();
  }
});

test('Save on a title only a friend has in 4K is refused in plain words; a heart alone asks Radarr for nothing; Kept safe says Streams only (4K)', async () => {
  const t = await scenario([{ item: UP_4K, file: { bytes: SAM_FILE } }]);
  try {
    const up = keyOf(UP_4K);
    const saved = await t.alex.call('POST', '/api/saves', { itemKey: up });
    assert.deepEqual([saved.status, saved.body.error], [409, 'Your friends have it only in 4K, so it streams. Turn on Save 4K copies to my box in Settings to save 4K copies.']);
    t.mark(up, { IsFavorite: true });
    await t.alex.call('POST', '/api/sync');
    assert.deepEqual([t.alex.store.saves.all(), writes(t.radarr)], [[], []]);
    assert.deepEqual((await t.kept(up)).uhd, { state: 'streams' });
  } finally {
    await t.close();
  }
});

test('with no Radarr, a watched title only a friend has in 4K says Streams only (4K)', async () => {
  const t = await scenario([{ item: UP_4K, file: { bytes: SAM_FILE } }], { radarr: false });
  try {
    t.mark(keyOf(UP_4K), WATCHING);
    await t.alex.call('POST', '/api/sync');
    assert.deepEqual((await t.kept(keyOf(UP_4K))).uhd, { state: 'streams' });
    assert.deepEqual(t.alex.store.saves.all(), []);
  } finally {
    await t.close();
  }
});

test('a copy of a title only a friend has in 4K, waiting from before this version, is taken out of the queue; none of the 4K file is fetched', async () => {
  const t = await scenario([{ item: UP_4K, file: { bytes: SAM_FILE } }], { radarr: false });
  try {
    const up = keyOf(UP_4K);
    t.alex.store.saves.put({ itemKey: up, relPath: 'Movies/Up (2009) [tmdbid-14160]/Up (2009).mkv', reasons: ['watching'], by: 'protected', createdAt: new Date().toISOString(), status: { state: 'queued' } });
    t.mark(up, WATCHING);
    await t.alex.call('POST', '/api/sync');
    assert.deepEqual(t.alex.store.saves.all(), []);
    assert.deepEqual(t.sam.streams, []);
  } finally {
    await t.close();
  }
});

test('ask1080p: a movie already in Radarr is only searched for; one with a file is left alone; one on a 4K profile, or Radarr with no 1080p-only profile, is not written to', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-4k-'));
  const there = await startFakeArr('radarr', join(dir, 'a'), KNOWN, {}, { profiles: PROFILES, movies: [{ id: 7, tmdbId: 14160, title: 'Up', year: 2009, qualityProfileId: 4, monitored: false, hasFile: false }] });
  const on4k = await startFakeArr('radarr', join(dir, 'd'), KNOWN, {}, { profiles: PROFILES, movies: [{ id: 7, tmdbId: 14160, title: 'Up', year: 2009, qualityProfileId: 1, monitored: true, hasFile: false }] });
  const has = await startFakeArr('radarr', join(dir, 'b'), KNOWN, {}, { profiles: PROFILES, movies: [{ id: 7, tmdbId: 14160, title: 'Up', year: 2009, qualityProfileId: 4, monitored: true, hasFile: true }] });
  const only4k = await startFakeArr('radarr', join(dir, 'c'), KNOWN, {}, { profiles: [PROFILES[0], PROFILES[2]] });
  try {
    const arr = (a: FakeArr) => ({ radarr: { url: a.url, key: a.key }, saveRootOnArr: dir });
    assert.deepEqual(await ask1080p(arr(there), ['movie:tmdb:14160']), { ok: true, note: 'Radarr is searching for it.' });
    assert.deepEqual(there.writes().map((w) => [w.method, w.path, w.body]), [['POST', '/api/v3/command', { name: 'MoviesSearch', movieIds: [7] }]], 'its search, and nothing else of it changes');
    assert.deepEqual(await ask1080p(arr(has), ['movie:tmdb:14160']), { ok: true, note: 'Radarr already has it.' });
    assert.deepEqual(has.writes(), []);
    assert.deepEqual(await ask1080p(arr(only4k), ['movie:tmdb:14160']), { ok: false, error: 'Radarr has no quality profile that gets 1080p and not 4K.' });
    assert.deepEqual(only4k.writes(), []);
    const answer = await ask1080p(arr(on4k), ['movie:tmdb:14160']);
    assert.equal(answer.ok, false);
    assert.match((answer as { error: string }).error, /^Radarr has .+ on a quality profile that gets 4K\. Change it to a 1080p profile in Radarr\.$/);
    assert.deepEqual(on4k.writes(), [], 'no search that could fetch 4K');
  } finally {
    await Promise.all([there.close(), has.close(), only4k.close(), on4k.close()]);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ask1080p: episodes of a show not in Sonarr: the show added with the 1080p profile, those episodes wanted and searched for together; a show already there: only their search", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-4k-'));
  const sonarr = await startFakeArr('sonarr', join(dir, 's'), KNOWN, {}, { profiles: PROFILES });
  try {
    const arr = { sonarr: { url: sonarr.url, key: sonarr.key }, saveRootOnArr: dir };
    const keys = ['episode:tvdb:73739:1:1', 'episode:tvdb:73739:1:3'];
    assert.deepEqual(await ask1080p(arr, keys), { ok: true, note: 'Sonarr is getting it.' });
    const ids = sonarr.episodes.filter((e) => [1, 3].includes(e.episodeNumber)).map((e) => e.id);
    assert.deepEqual(sonarr.writes().map((w) => `${w.method} ${w.path}`), ['POST /api/v3/series', 'PUT /api/v3/series/editor', 'PUT /api/v3/episode/monitor', 'POST /api/v3/command']);
    const [added, , monitor, search] = sonarr.writes();
    assert.equal(added!.body.qualityProfileId, 4);
    assert.deepEqual([monitor!.body, search!.body], [{ episodeIds: ids, monitored: true }, { name: 'EpisodeSearch', episodeIds: ids }]);
    assert.deepEqual(sonarr.episodes.filter((e) => e.monitored).map((e) => e.episodeNumber), [1, 3], 'only those episodes wanted');

    const before = sonarr.writes().length;
    assert.deepEqual(await ask1080p(arr, ['episode:tvdb:73739:1:2']), { ok: true, note: 'Sonarr is searching for it.' });
    const two = sonarr.episodes.find((e) => e.episodeNumber === 2);
    assert.deepEqual(sonarr.writes().slice(before).map((w) => [w.method, w.path, w.body]), [['POST', '/api/v3/command', { name: 'EpisodeSearch', episodeIds: [two.id] }]]);
  } finally {
    await sonarr.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the 1080p ask's fence: an add only with the 1080p profile and, for a movie, its search; only what it added is marked wanted; nothing imported, edited or deleted", () => {
  const scope = (added: number[] = []): ArrScope => ({ tmdbId: 14160, tvdbId: 73739, movieIds: [7], seriesIds: [9], episodeIds: [31, 32], importUnder: '/saves', ask1080: { profileId: 4, added } });
  const ok = (method: string, path: string, body: unknown, s = scope()) => assert.doesNotThrow(() => checkArrRequest(method, path, body, s), `${method} ${path}`);
  const refused = (method: string, path: string, body: unknown, s = scope()) => assert.throws(() => checkArrRequest(method, path, body, s), ArrRefused, `${method} ${path} ${JSON.stringify(body)}`);
  const movie = { tmdbId: 14160, qualityProfileId: 4, monitored: true, addOptions: { searchForMovie: true } };
  ok('POST', '/api/v3/movie', movie);
  refused('POST', '/api/v3/movie', { ...movie, qualityProfileId: 5 });
  refused('POST', '/api/v3/movie', { ...movie, addOptions: { searchForMovie: false } });
  refused('POST', '/api/v3/movie', { ...movie, tmdbId: 1 });
  ok('POST', '/api/v3/series', { tvdbId: 73739, qualityProfileId: 4, addOptions: { monitor: 'none' } });
  refused('POST', '/api/v3/series', { tvdbId: 73739, qualityProfileId: 1, addOptions: { monitor: 'none' } });
  refused('PUT', '/api/v3/movie/editor', { movieIds: [7], monitored: true });
  refused('PUT', '/api/v3/series/editor', { seriesIds: [9], monitored: true }, scope());
  ok('PUT', '/api/v3/series/editor', { seriesIds: [9], monitored: true }, scope([9]));
  refused('PUT', '/api/v3/episode/monitor', { episodeIds: [31], monitored: true }, scope());
  ok('PUT', '/api/v3/episode/monitor', { episodeIds: [31, 32], monitored: true }, scope([9]));
  refused('PUT', '/api/v3/episode/monitor', { episodeIds: [33], monitored: true }, scope([9]));
  ok('POST', '/api/v3/command', { name: 'MoviesSearch', movieIds: [7] });
  refused('POST', '/api/v3/command', { name: 'MoviesSearch', movieIds: [8] });
  ok('POST', '/api/v3/command', { name: 'EpisodeSearch', episodeIds: [32] });
  refused('POST', '/api/v3/command', { name: 'ManualImport', importMode: 'move', files: [{ path: '/saves/Up/Up.mkv', movieId: 7 }] });
  refused('POST', '/api/v3/command', { name: 'MissingEpisodeSearch' });
  refused('PUT', '/api/v3/qualityprofile/4', { id: 4 });
  refused('PUT', '/api/v3/movie/7', { id: 7, qualityProfileId: 4 });
  refused('DELETE', '/api/v3/movie/7', undefined);
  refused('PUT', '/api/v3/config/indexer/1', { rssSyncInterval: 0 });
});

test('a profile counts as 1080p when it lets in a 1080p quality and no 4K one, by its resolution or its name, in groups too', () => {
  assert.equal(is1080Profile(PROFILES[1]!), true);
  assert.equal(is1080Profile(PROFILES[0]!), false, 'Any lets in 4K');
  assert.equal(is1080Profile(PROFILES[2]!), false, 'no 1080p');
  assert.equal(is1080Profile(profile(6, 'Fake arr')), true, 'Bluray-1080p by its name');
  const group = { name: 'WEB 2160p', id: 1001, allowed: true, items: [{ quality: { name: 'WEBDL-2160p' }, items: [], allowed: true }] };
  assert.equal(is1080Profile({ items: [quality('Bluray-1080p', 1080), group] }), false, 'a 4K group let in');
  assert.equal(is1080Profile({ items: [quality('Bluray-1080p', 1080), { ...group, allowed: false }] }), true, 'a 4K group not let in');
});
