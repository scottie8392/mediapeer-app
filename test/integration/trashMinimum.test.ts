// The TRaSH minimum against a real Radarr 7 and Sonarr 4 (test/servers/up.sh): the check, Fix it,
// Undo and Remove everything, with a format and scores the member set beforehand left as they were, and each app
// byte for byte as it was at the end.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ask1080p, handOver, is1080Profile } from '../../src/arr.ts';
import { openStore } from '../../src/store.ts';
import { asArrFormat, BLOCK_SCORE, blockFor, shownOf } from '../../src/trashMatch.ts';
import { applyTrash, checkTrash, removeAllTrash, trashTick, undoTrash } from '../../src/trashRun.ts';
import { readUpgrading } from '../../src/upgrading.ts';

const run = promisify(execFile);
const SERVERS = new URL('../servers/', import.meta.url).pathname;
const HARNESS = existsSync(`${SERVERS}up.sh`);
const SCRATCH = new URL('../../data/test-scratch/', import.meta.url).pathname;
const CACHE = process.env.MEDIAPEER_TEST_CACHE ?? '/mnt/cachessd/projects/.mediapeer-test-cache';
type Arr = { url: string; apiKey: string };

describe('the TRaSH minimum with a real Radarr and Sonarr', { skip: HARNESS ? false : 'test/servers/up.sh is missing' }, () => {
  let stack: { radarr: Arr; sonarr: Arr };
  let dir: string;
  const arr = async (a: Arr, method: string, path: string, body?: unknown): Promise<any> => {
    const res = await fetch(a.url + path, { method, headers: { 'X-Api-Key': a.apiKey, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    assert.ok(res.ok, `${method} ${path}: ${res.status} ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : undefined;
  };
  const state = async (a: Arr) => ({ profiles: await arr(a, 'GET', '/api/v3/qualityprofile'), formats: await arr(a, 'GET', '/api/v3/customformat') });

  before(async () => {
    const { stdout } = await run('bash', [`${SERVERS}up.sh`, 'emby', 'arr'], { timeout: 900_000, maxBuffer: 16 * 1024 * 1024 });
    stack = JSON.parse(stdout.trim().split('\n').at(-1)!);
    mkdirSync(SCRATCH, { recursive: true });
    dir = mkdtempSync(join(SCRATCH, 'trash-'));
  });
  after(async () => {
    await run('bash', [`${SERVERS}down.sh`, 'emby'], { timeout: 120_000 }).catch(() => undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test('check, apply, Undo, Remove everything: own format and own scores untouched, each app as it was', async () => {
    // The member's own setup: a format of their own at +50 in the first profile, and TRaSH's x265 (HD), made by
    // Recyclarr say, allowed on purpose at +100 in Radarr's first profile.
    const r = stack.radarr;
    const mine = await arr(r, 'POST', '/api/v3/customformat', { name: 'My Group', includeCustomFormatWhenRenaming: false, specifications: [{ name: 'Mine', implementation: 'ReleaseGroupSpecification', negate: false, required: true, fields: [{ name: 'value', value: '^MINE$' }] }] });
    const x265 = await arr(r, 'POST', '/api/v3/customformat', asArrFormat(blockFor('radarr')[0]!.format));
    const [first] = await arr(r, 'GET', '/api/v3/qualityprofile');
    first.formatItems = first.formatItems.map((i: any) => (i.format === mine.id ? { ...i, score: 50 } : i.format === x265.id ? { ...i, score: 100 } : i));
    await arr(r, 'PUT', `/api/v3/qualityprofile/${first.id}`, first);
    // A reduced-quality copy in each app, of a title it monitors: an x265 re-encode at 1080p, by made-up release names.
    // The movie sits in a profile that lets x265 in (not the first, where the member allowed it on purpose).
    const saves = join(dir, 'saves');
    const give = async (key: string, name: string) => {
      mkdirSync(join(saves, name), { recursive: true });
      const path = join(saves, name, `${name}.mkv`);
      copyFileSync(join(CACHE, 'seed', 'clip.mkv'), path);
      const done = await handOver({ radarr: { url: r.url, key: r.apiKey }, sonarr: { url: stack.sonarr.url, key: stack.sonarr.apiKey }, saveRootOnArr: saves }, key, path, async () => undefined);
      assert.equal(done.state, 'handed-over', JSON.stringify(done));
    };
    await give('movie:tmdb:27205', 'Inception.2010.1080p.WEBRip.x265-GRP');
    await give('episode:tvdb:73739:1:1', 'Lost.S01E01.1080p.WEBRip.x265-GRP');
    const [movie] = await arr(r, 'GET', '/api/v3/movie');
    const other = (await arr(r, 'GET', '/api/v3/qualityprofile')).find((p: any) => p.id !== first.id);
    await arr(r, 'PUT', `/api/v3/movie/${movie.id}`, { ...movie, qualityProfileId: other.id });
    const [series] = await arr(stack.sonarr, 'GET', '/api/v3/series');
    const episode = (await arr(stack.sonarr, 'GET', `/api/v3/episode?seriesId=${series.id}`)).find((e: any) => e.seasonNumber === 1 && e.episodeNumber === 1);
    const before = { radarr: await state(r), sonarr: await state(stack.sonarr) };

    const store = openStore(join(dir, 'data'));
    store.put({ arr: { radarr: { url: r.url, key: r.apiKey }, sonarr: { url: stack.sonarr.url, key: stack.sonarr.apiKey } } });
    const check = await checkTrash(store, () => undefined, { files: true });
    assert.deepEqual({ radarr: check.files?.radarr, sonarr: check.files?.sonarr }, { radarr: { movies: 1, monitored: 1 }, sonarr: { episodes: 1, shows: 1, monitored: 1 } });
    assert.deepEqual(check.apps.map((a) => [a.which, a.error]), [['radarr', undefined], ['sonarr', undefined]]);
    assert.ok(check.gaps.length > 0);
    assert.deepEqual(check.own.filter((o) => o.format !== 'BR-DISK').map((o) => [o.profileId, o.format, o.score]), [[first.id, 'x265 (HD)', 100]]);
    assert.ok(check.own.filter((o) => o.format === 'BR-DISK').every((o) => o.score === 0 && !o.block), 'BR-DISK not set: offered for Block, Keep by default');

    const steps: string[] = [];
    const after = await applyTrash(store, shownOf(check), (p) => steps.push(p.step));
    assert.deepEqual(after.gaps, [], JSON.stringify(after.gaps));
    const now = await state(r);
    const p1 = now.profiles.find((p: any) => p.id === first.id);
    const score = (p: any, name: string) => p.formatItems.find((i: any) => i.name === name)?.score;
    assert.equal(score(p1, 'My Group'), 50);
    assert.equal(score(p1, 'x265 (HD)'), 100, 'Keep is the default for a score the member set');
    assert.equal(score(p1, 'LQ'), BLOCK_SCORE);
    for (const p of now.profiles) for (const b of blockFor('radarr')) if (!(p.id === first.id && b.format.name === 'x265 (HD)')) assert.equal(score(p, b.format.name), b.file === 'br-disk' ? 0 : BLOCK_SCORE, `${p.name} ${b.format.name}: BR-DISK only on Block`);
    const strip = (p: any) => ({ ...p, formatItems: null });
    assert.deepEqual(now.profiles.map(strip), before.radarr.profiles.map(strip), 'MediaPeer wrote scores alone');
    assert.deepEqual(now.formats.find((f: any) => f.id === mine.id), before.radarr.formats.find((f: any) => f.id === mine.id), 'their own format is as it was');
    assert.equal(store.get('trash').made.radarr?.formats.length, blockFor('radarr').length - 1, 'x265 (HD) was there: it is not made again');

    // Each app's own search for better copies of exactly the titles counted, sent once, followed by its command status
    // until it ends; Radarr and Sonarr take it as they take their own Search button's.
    assert.deepEqual(Object.keys(store.get('trash').searches ?? {}).sort(), ['radarr', 'sonarr']);
    const sent = async (a: Arr, name: string) => (await arr(a, 'GET', '/api/v3/command')).filter((c: any) => c.name === name).map((c: any) => c.body?.movieIds ?? c.body?.episodeIds);
    assert.deepEqual(await sent(r, 'MoviesSearch'), [[movie.id]]);
    assert.deepEqual(await sent(stack.sonarr, 'EpisodeSearch'), [[episode.id]]);
    assert.deepEqual([...(await sent(r, 'CutoffUnmetMoviesSearch')), ...(await sent(stack.sonarr, 'CutoffUnmetEpisodeSearch'))], [], 'no search of everything below the cutoff');
    for (let i = 0; i < 60 && !(store.get('trash').searches?.radarr?.endedAt && store.get('trash').searches?.sonarr?.endedAt); i++) {
      await trashTick(store);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    assert.equal(store.get('trash').searches?.radarr?.status, 'completed', JSON.stringify(store.get('trash').searches));
    assert.equal(store.get('trash').searches?.sonarr?.status, 'completed');
    const named = [...(store.get('trash').searches?.radarr?.keys ?? []), ...(store.get('trash').searches?.sonarr?.keys ?? [])];
    assert.ok(named.includes('movie:tmdb:27205') && named.includes('episode:tvdb:73739:1:1'), JSON.stringify(named));

    await undoTrash(store, 'radarr', first.id, () => undefined);
    const undone = (await state(r)).profiles.find((p: any) => p.id === first.id);
    assert.deepEqual({ ...undone, formatItems: undone.formatItems.filter((i: any) => before.radarr.profiles[0].formatItems.some((b: any) => b.format === i.format)) }, before.radarr.profiles.find((p: any) => p.id === first.id), 'Undo: the profile as it was, with the formats MediaPeer made at 0 until they go');

    // The member edits a profile in Radarr after Fix it: another field, and one of MediaPeer's scores. Undo keeps both
    // and takes back the rest of MediaPeer's changes, byte for byte.
    const second = (await state(r)).profiles.find((p: any) => p.id !== first.id);
    const was = before.radarr.profiles.find((p: any) => p.id === second.id);
    const lq = second.formatItems.find((i: any) => i.name === 'LQ');
    const edited = { ...second, minUpgradeFormatScore: was.minUpgradeFormatScore + 7, formatItems: second.formatItems.map((i: any) => (i === lq ? { ...i, score: -8000 } : i)) };
    await arr(r, 'PUT', `/api/v3/qualityprofile/${second.id}`, edited);
    await undoTrash(store, 'radarr', second.id, () => undefined);
    const kept = (await state(r)).profiles.find((p: any) => p.id === second.id);
    const theirs = (p: any) => ({ ...p, formatItems: p.formatItems.filter((i: any) => was.formatItems.some((b: any) => b.format === i.format)) });
    assert.deepEqual(theirs(kept), { ...was, minUpgradeFormatScore: was.minUpgradeFormatScore + 7 }, "Undo: MediaPeer's other changes gone; the member's minimum upgrade score stays");
    assert.equal(kept.formatItems.find((i: any) => i.format === lq.format).score, -8000, "the member's LQ score stays");
    // Put the member's edits back by hand, so the end can be compared with the start.
    await arr(r, 'PUT', `/api/v3/qualityprofile/${second.id}`, { ...kept, minUpgradeFormatScore: was.minUpgradeFormatScore, formatItems: kept.formatItems.map((i: any) => (i.format === lq.format ? { ...i, score: 0 } : i)) });

    await removeAllTrash(store);
    assert.deepEqual({ radarr: await state(r), sonarr: await state(stack.sonarr) }, before, 'Radarr and Sonarr as they were, byte for byte');
    store.close();
  });

  // Whether Radarr and Sonarr keep upgrading (src/upgrading.ts; owner, 2026-12-21), read from the real apps: each part as
  // the app holds it, and each seen off once turned off there, as a member would. The read itself writes nothing.
  test('upgrading: each part read as Radarr 7 and Sonarr 4 hold it, and seen off when turned off there', async () => {
    const r = stack.radarr;
    // A movie with a file, so its profile counts as in use: the one the test above gave Radarr, or one given here.
    let movie = (await arr(r, 'GET', '/api/v3/movie')).find((m: any) => m.hasFile);
    if (!movie) {
      const name = 'The.Matrix.1999.1080p.BluRay.x264-GRP';
      mkdirSync(join(dir, 'saves', name), { recursive: true });
      copyFileSync(join(CACHE, 'seed', 'clip.mkv'), join(dir, 'saves', name, `${name}.mkv`));
      const done = await handOver({ radarr: { url: r.url, key: r.apiKey }, saveRootOnArr: join(dir, 'saves') }, 'movie:tmdb:603', join(dir, 'saves', name, `${name}.mkv`), async () => undefined);
      assert.equal(done.state, 'handed-over', JSON.stringify(done));
      movie = (await arr(r, 'GET', '/api/v3/movie')).find((m: any) => m.hasFile);
    }
    const settings = async (a: Arr) => ({ profiles: await arr(a, 'GET', '/api/v3/qualityprofile'), indexers: await arr(a, 'GET', '/api/v3/indexer'), config: await arr(a, 'GET', '/api/v3/config/indexer') });
    const start = await settings(r);
    const withFile = (await arr(r, 'GET', '/api/v3/movie')).filter((m: any) => m.hasFile);
    const inUse = start.profiles.find((p: any) => p.id === movie.qualityProfileId);
    const read = await readUpgrading('radarr', { url: r.url, key: r.apiKey });
    assert.equal(read.error, undefined);
    assert.deepEqual(read.monitored, { titles: withFile.filter((m: any) => m.monitored).length, of: withFile.length });
    assert.equal(read.upgradesOff.includes(inUse.name), inUse.upgradeAllowed === false);
    assert.deepEqual(read.noCutoff, [], "each of Radarr's own profiles has a cutoff");
    assert.equal(read.rssIndexers, start.indexers.filter((i: any) => i.enableRss).length);
    assert.ok(start.config.rssSyncInterval > 0, 'Radarr syncs RSS unless told not to');
    assert.equal(read.rssMinutes, start.config.rssSyncInterval);
    assert.deepEqual(await settings(r), start, 'the read wrote nothing');

    await arr(r, 'PUT', `/api/v3/qualityprofile/${inUse.id}`, { ...inUse, upgradeAllowed: !inUse.upgradeAllowed });
    await arr(r, 'PUT', `/api/v3/config/indexer/${start.config.id}`, { ...start.config, rssSyncInterval: 0 });
    await arr(r, 'PUT', '/api/v3/movie/editor', { movieIds: [movie.id], monitored: !movie.monitored });
    const off = await readUpgrading('radarr', { url: r.url, key: r.apiKey });
    assert.equal(off.upgradesOff.includes(inUse.name), inUse.upgradeAllowed !== false, 'upgrades turned the other way in the profile in use');
    assert.equal(off.rssMinutes, 0, 'RSS sync off');
    assert.equal(off.monitored.titles, read.monitored.titles + (movie.monitored ? -1 : 1), 'the movie monitored the other way');
    await arr(r, 'PUT', `/api/v3/qualityprofile/${inUse.id}`, inUse);
    await arr(r, 'PUT', `/api/v3/config/indexer/${start.config.id}`, start.config);
    await arr(r, 'PUT', '/api/v3/movie/editor', { movieIds: [movie.id], monitored: movie.monitored });
    assert.deepEqual(await settings(r), start, 'Radarr as it was');

    const s = stack.sonarr;
    const sonarr = await settings(s);
    const shows = (await arr(s, 'GET', '/api/v3/series')).filter((x: any) => (x.statistics?.episodeFileCount ?? 0) > 0);
    const read2 = await readUpgrading('sonarr', { url: s.url, key: s.apiKey });
    assert.deepEqual([read2.error, read2.rssMinutes, read2.rssIndexers, read2.monitored], [undefined, sonarr.config.rssSyncInterval, sonarr.indexers.filter((i: any) => i.enableRss).length, { titles: shows.filter((x: any) => x.monitored).length, of: shows.length }]);
    assert.ok(sonarr.config.rssSyncInterval > 0);
    assert.deepEqual(await settings(s), sonarr, 'the read wrote nothing');
  });

  // Watching a title only friends' 4K copies have (ask1080.ts; owner, 2026-12-21): the 1080p ask against the real apps.
  test("the 1080p ask: added with the member's 1080p profile and searched for; a title already there only searched for", async () => {
    const r = stack.radarr;
    const s = stack.sonarr;
    const arrConfig = { radarr: { url: r.url, key: r.apiKey }, sonarr: { url: s.url, key: s.apiKey }, saveRootOnArr: join(dir, 'saves') };
    const searched = async (a: Arr, name: string, field: string) => (await arr(a, 'GET', '/api/v3/command')).filter((c: any) => c.name === name).map((c: any) => c.body?.[field]);
    const profiles = { radarr: await arr(r, 'GET', '/api/v3/qualityprofile'), sonarr: await arr(s, 'GET', '/api/v3/qualityprofile') };

    // The Dark Knight, not in Radarr: added with a profile that gets 1080p and not 4K, monitored, and searched for.
    assert.equal((await arr(r, 'GET', '/api/v3/movie')).some((m: any) => m.tmdbId === 155), false);
    assert.deepEqual(await ask1080p(arrConfig, ['movie:tmdb:155']), { ok: true, note: 'Radarr is getting it.' });
    const added = (await arr(r, 'GET', '/api/v3/movie')).find((m: any) => m.tmdbId === 155);
    assert.ok(is1080Profile(profiles.radarr.find((p: any) => p.id === added.qualityProfileId)), `added with ${added.qualityProfileId}`);
    assert.equal(added.monitored, true);
    // Radarr reads the movie in first and searches after (its own MovieScannedHandler), a few seconds later.
    const searchedAdded = async () => (await searched(r, 'MoviesSearch', 'movieIds')).some((ids: number[]) => ids?.includes(added.id));
    for (let i = 0; i < 60 && !(await searchedAdded()); i++) await new Promise((resolve) => setTimeout(resolve, 1000));
    assert.ok(await searchedAdded(), `searched for as it was added: ${JSON.stringify((await arr(r, 'GET', '/api/v3/command')).map((c: any) => [c.name, c.body?.movieIds]))}`);
    // Asked again with it there: only its search.
    const before = (await searched(r, 'MoviesSearch', 'movieIds')).length;
    assert.deepEqual(await ask1080p(arrConfig, ['movie:tmdb:155']), { ok: true, note: 'Radarr is searching for it.' });
    assert.equal((await searched(r, 'MoviesSearch', 'movieIds')).length, before + 1);
    assert.deepEqual((await arr(r, 'GET', `/api/v3/movie/${added.id}`)).qualityProfileId, added.qualityProfileId, 'nothing else of it changed');

    // Breaking Bad, not in Sonarr: two episodes wanted and searched for together, and nothing else of the show.
    assert.deepEqual(await ask1080p(arrConfig, ['episode:tvdb:81189:1:1', 'episode:tvdb:81189:1:2']), { ok: true, note: 'Sonarr is getting it.' });
    const series = (await arr(s, 'GET', '/api/v3/series')).find((x: any) => x.tvdbId === 81189);
    assert.ok(is1080Profile(profiles.sonarr.find((p: any) => p.id === series.qualityProfileId)), `added with ${series.qualityProfileId}`);
    const episodes = await arr(s, 'GET', `/api/v3/episode?seriesId=${series.id}`);
    const wanted = episodes.filter((e: any) => e.monitored).map((e: any) => [e.seasonNumber, e.episodeNumber]);
    assert.deepEqual(wanted, [[1, 1], [1, 2]]);
    const ids = episodes.filter((e: any) => e.monitored).map((e: any) => e.id);
    assert.ok((await searched(s, 'EpisodeSearch', 'episodeIds')).some((x: number[]) => JSON.stringify(x) === JSON.stringify(ids)));
    // Another episode of it, the show now there: only its search; it is not marked wanted.
    assert.deepEqual(await ask1080p(arrConfig, ['episode:tvdb:81189:1:3']), { ok: true, note: 'Sonarr is searching for it.' });
    const third = (await arr(s, 'GET', `/api/v3/episode?seriesId=${series.id}`)).find((e: any) => e.seasonNumber === 1 && e.episodeNumber === 3);
    assert.equal(third.monitored, false);
    assert.ok((await searched(s, 'EpisodeSearch', 'episodeIds')).some((x: number[]) => JSON.stringify(x) === JSON.stringify([third.id])));
  });
});
