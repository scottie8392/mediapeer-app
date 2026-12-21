// Whether each member's Radarr and Sonarr keep upgrading (src/upgrading.ts; owner, 2026-12-21): read only, once a day,
// and sent to the group with the catalog, so Sharing shows each member "Upgrading: on" or what is off.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { sha256 } from '../../src/pairing.ts';
import { parseCatalog } from '../../src/peerClient.ts';
import { openStore } from '../../src/store.ts';
import { checkTrashRequest, TrashRefused } from '../../src/trashMatch.ts';
import { parseUpgrading, readUpgrading, RECHECK_UPGRADING_MS, upgradingOn, upgradingTick } from '../../src/upgrading.ts';
import { profile, startFakeArr } from '../fakes/arr.ts';
import { asFriend } from '../fakes/friend.ts';
import { startMediaPeer } from '../fakes/mediaPeer.ts';
import { LIBS, rawMovie, startFakeMediaServer } from '../fakes/mediaServer.ts';

const movie = (id: number, qualityProfileId: number, extra: Record<string, unknown> = {}) => ({ id, tmdbId: 9000 + id, title: `Film ${id}`, year: 2001, qualityProfileId, hasFile: true, monitored: true, ...extra });

test('Radarr: upgrades off and no cutoff named by the profiles in use only; the share monitored; RSS off; nothing written', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-upgrading-'));
  const radarr = await startFakeArr('radarr', join(dir, 'r'), {}, {}, {
    // Any: upgrades off. Ultra-HD: upgrades off, but no movie with a file is in it. No cutoff: its cutoff (99) is no
    // quality it allows.
    profiles: [profile(1, 'Any', { upgradeAllowed: false }), profile(4, 'HD-1080p'), profile(5, 'No cutoff', { cutoff: 99 }), profile(6, 'Ultra-HD', { upgradeAllowed: false })],
    movies: [movie(10, 1), movie(11, 4, { monitored: false }), movie(12, 5), movie(13, 6, { hasFile: false })],
    indexers: [{ id: 1, name: 'Off', enableRss: false }],
    rssSyncInterval: 0,
  });
  t.after(async () => {
    await radarr.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const read = await readUpgrading('radarr', { url: radarr.url, key: radarr.key });
  assert.deepEqual(read, { which: 'radarr', upgradesOff: ['Any'], noCutoff: ['No cutoff'], monitored: { titles: 2, of: 3 }, rssIndexers: 0, rssMinutes: 0 });
  assert.equal(upgradingOn(read), false);
  assert.deepEqual(radarr.writes(), [], 'MediaPeer writes none of these settings');
  assert.deepEqual(radarr.requests.map((r) => r.path).sort(), ['/api/v3/config/indexer', '/api/v3/indexer', '/api/v3/movie', '/api/v3/qualityprofile']);
});

test('Sonarr with upgrades on, a cutoff, every show monitored and RSS on: upgrading', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-upgrading-'));
  const show = (id: number, files: number, monitored = true) => ({ id, tvdbId: 300 + id, title: `Show ${id}`, year: 2010, qualityProfileId: 4, monitored, statistics: { episodeFileCount: files } });
  // Show 22 has no file and is not monitored: a show with nothing in it does not count.
  const sonarr = await startFakeArr('sonarr', join(dir, 's'), {}, {}, { series: [show(20, 8), show(21, 3), show(22, 0, false)], rssSyncInterval: 15 });
  t.after(async () => {
    await sonarr.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const read = await readUpgrading('sonarr', { url: sonarr.url, key: sonarr.key });
  assert.deepEqual(read, { which: 'sonarr', upgradesOff: [], noCutoff: [], monitored: { titles: 2, of: 2 }, rssIndexers: 1, rssMinutes: 15 });
  assert.equal(upgradingOn(read), true);
  assert.deepEqual(sonarr.writes(), []);
});

test("the upgrade check's client refuses every write: it is the TRaSH client given nothing it may change", () => {
  const fence = { which: 'radarr' as const, url: 'http://radarr:7878', profiles: new Set<number>(), made: [] };
  const writes: [string, string, unknown][] = [
    ['PUT', '/api/v3/qualityprofile/4', { ...profile(4, 'HD-1080p'), upgradeAllowed: true }],
    ['PUT', '/api/v3/config/indexer', { id: 1, rssSyncInterval: 60 }],
    ['PUT', '/api/v3/indexer/1', { id: 1, enableRss: true }],
    ['PUT', '/api/v3/movie/editor', { movieIds: [10], monitored: true }],
    ['POST', '/api/v3/command', { name: 'MoviesSearch', movieIds: [10] }],
    ['POST', '/api/v3/customformat', { name: 'x' }],
    ['DELETE', '/api/v3/customformat/1', undefined],
  ];
  for (const [method, path, body] of writes) assert.throws(() => checkTrashRequest(method, path, body, fence, fence.url), TrashRefused, `${method} ${path}`);
});

test('read once a day, and again at once when a Radarr or Sonarr is connected or removed; an app that fails says so', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-upgrading-'));
  const radarr = await startFakeArr('radarr', join(dir, 'r'), {}, {});
  const sonarr = await startFakeArr('sonarr', join(dir, 's'), {}, {});
  const store = openStore(join(dir, 'data'));
  t.after(async () => {
    store.close();
    await radarr.close();
    await sonarr.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const reads = () => radarr.requests.filter((r) => r.path === '/api/v3/indexer').length;
  const start = Date.parse('2026-12-21T08:00:00Z');
  await upgradingTick(store, start);
  assert.deepEqual(store.get('upgrading'), { at: '2026-12-21T08:00:00.000Z', apps: [] }, 'no Radarr or Sonarr: the group is told so');
  store.put({ arr: { radarr: { url: radarr.url, key: radarr.key } } });
  await upgradingTick(store, start);
  assert.deepEqual([reads(), store.get('upgrading')?.at, store.get('upgrading')?.apps.map((a) => a.which)], [1, '2026-12-21T08:00:00.000Z', ['radarr']]);
  await upgradingTick(store, start + RECHECK_UPGRADING_MS - 1);
  assert.equal(reads(), 1, 'not again within the day');
  store.put({ arr: { radarr: { url: radarr.url, key: radarr.key }, sonarr: { url: sonarr.url, key: sonarr.key } } });
  await upgradingTick(store, start + 60_000);
  assert.deepEqual([reads(), store.get('upgrading')?.apps.map((a) => a.which)], [2, ['radarr', 'sonarr']], 'Sonarr connected: read at once');
  await upgradingTick(store, start + 60_000 + RECHECK_UPGRADING_MS);
  assert.equal(reads(), 3, 'a day later: read again');
  radarr.intercept = () => 500;
  await upgradingTick(store, start + 60_000 + 2 * RECHECK_UPGRADING_MS);
  const failed = store.get('upgrading')!.apps.find((a) => a.which === 'radarr')!;
  assert.match(failed.error ?? '', /Radarr answered 500/);
  assert.equal(upgradingOn(failed), false);
});

test("each member's upgrading travels with their catalog to the group, and the page shows yours and each friend's", async (t) => {
  const TOKEN = 't'.repeat(43);
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-upgrading-'));
  const radarr = await startFakeArr('radarr', join(dir, 'r'), {}, {}, { movies: [movie(10, 4)], indexers: [] });
  const own = await startFakeMediaServer({ kind: 'jellyfin', libraries: [LIBS.movies], items: [rawMovie(LIBS.movies, 'Heat', 1995, { Tmdb: '949' })] });
  const alex = await startMediaPeer('Alex', { arr: { radarr: { url: radarr.url, key: radarr.key } } });
  t.after(async () => {
    await alex.close();
    await own.close();
    await radarr.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const login = { kind: 'jellyfin', url: own.url, adminUser: own.admin.name, adminPassword: own.admin.password, sharedLibraryIds: [LIBS.movies.itemId] };
  assert.equal((await alex.call('POST', '/api/setup/server', login)).status, 200);
  const sam = asFriend({ name: 'Sam', url: 'http://127.0.0.1:9', outboundToken: 'x', inboundTokenHash: sha256(TOKEN) });
  alex.store.put({ friends: [sam] });
  await alex.call('POST', '/api/sync');
  const mine = { which: 'radarr', upgradesOff: [], noCutoff: [], monitored: { titles: 1, of: 1 }, rssIndexers: 0, rssMinutes: 60 };
  assert.deepEqual(alex.store.get('upgrading')?.apps, [mine], 'the sync read it');

  const catalog = (await alex.peer('GET', '/api/peer/catalog', undefined, { authorization: `Bearer ${TOKEN}` })).body;
  assert.deepEqual(catalog.upgrading.apps, [mine], 'sent with the catalog');
  // Read back as a friend's MediaPeer reads it (peerClient.ts), and kept as Sam's: the page names both.
  alex.store.putFriendCatalog(sam.id, parseCatalog(catalog));
  const view = (await alex.call('GET', '/api/view')).body;
  assert.deepEqual(view.quality.upgrading.you.apps, [mine]);
  assert.deepEqual(view.quality.upgrading.friends, [{ id: sam.id, upgrading: catalog.upgrading }]);
  assert.deepEqual(radarr.writes(), []);
});

test("a member's upgrading as sent: the right shape kept, anything else left out, and none from an older MediaPeer", () => {
  assert.equal(parseUpgrading(undefined), undefined);
  assert.equal(parseUpgrading({ at: 5, apps: [] }), undefined);
  const parsed = parseUpgrading({
    at: '2026-12-21T08:00:00.000Z',
    apps: [
      { which: 'radarr', upgradesOff: ['Any', 7, 'x'.repeat(500)], noCutoff: 'Any', monitored: { titles: -3, of: 2.7 }, rssIndexers: Infinity, rssMinutes: 15, extra: '<script>' },
      { which: 'lidarr', upgradesOff: [] },
      { which: 'sonarr', error: 'Sonarr did not answer' },
    ],
  });
  assert.deepEqual(parsed, {
    at: '2026-12-21T08:00:00.000Z',
    apps: [
      { which: 'radarr', upgradesOff: ['Any', 'x'.repeat(80)], noCutoff: [], monitored: { titles: 0, of: 2 }, rssIndexers: 0, rssMinutes: 15 },
      { which: 'sonarr', error: 'Sonarr did not answer', upgradesOff: [], noCutoff: [], monitored: { titles: 0, of: 0 }, rssIndexers: 0, rssMinutes: 0 },
    ],
  });
});
