// The TRaSH minimum against a real Radarr 7 and Sonarr 4 (test/servers/up.sh): the check, Fix it,
// Undo and Remove everything, with a format and scores the member set beforehand left as they were, and each app
// byte for byte as it was at the end.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { handOver } from '../../src/arr.ts';
import { openStore } from '../../src/store.ts';
import { asArrFormat, BLOCK_SCORE, blockFor, shownOf } from '../../src/trashMatch.ts';
import { applyTrash, checkTrash, removeAllTrash, searchedAt, trashTick, undoTrash } from '../../src/trashRun.ts';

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
    const looked = Object.keys(searchedAt(store).looked ?? {});
    assert.ok(looked.includes('movie:tmdb:27205') && looked.includes('episode:tvdb:73739:1:1'), JSON.stringify(looked));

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
});
