import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join, sep } from 'node:path';
import type { Movie, PointerPlan, PointerRecord } from '../../src/domain.ts';
import { applyPointers, claimRoot, KEEP, MARKER, reconcile, RootRefused } from '../../src/pointers.ts';
import type { ApplyOptions } from '../../src/pointers.ts';
import { openStore } from '../../src/store.ts';
import type { Store } from '../../src/store.ts';

const OLD = '2015-01-01T00:00:00.000Z';
const item: Movie = { kind: 'movie', itemId: 'x', title: 'X', ids: { tmdb: '1' }, dateAdded: OLD, isDisc: false };

function plan(relPath: string, playUrl = `http://nas:8788/play/${relPath.length}`, mtime = OLD): PointerPlan {
  return { relPath, itemKey: `movie:tmdb:${relPath.length}`, playUrl, mtime, item, sources: [] };
}

function record(p: PointerPlan): PointerRecord {
  return { relPath: p.relPath, itemKey: p.itemKey, playUrl: p.playUrl, mtime: p.mtime, writtenAt: '2026-12-11T00:00:00.000Z' };
}

function scratch(t: { after(fn: () => void): void }): { root: string; outside: string; store: Store } {
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-pointers-'));
  const store = openStore(join(dir, 'data'));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const outside = join(dir, 'outside');
  mkdirSync(outside);
  return { root: join(dir, 'root'), outside, store };
}

// One run of applyPointers, as a sync makes it; its counts.
async function apply(root: string, desired: PointerPlan[], store: Store, opts?: ApplyOptions) {
  const { changed: _, ...applied } = await applyPointers(root, desired, store, opts);
  return applied;
}

const listAll = (dir: string): string[] => readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort();
const mtimeOf = (file: string) => statSync(file).mtime.toISOString();

test('reconcile writes new pointers, rewrites a changed link or date, removes what is gone, and leaves the rest', () => {
  const same = plan('Movies/Same/Same.strm');
  const newUrl = plan('Movies/Url/Url.strm');
  const newDate = plan('Movies/Date/Date.strm');
  const added = plan('Movies/New/New.strm');
  const gone = record(plan('TV/Gone/Season 01/Gone - S01E01.strm'));
  const recorded = [record(same), { ...record(newUrl), playUrl: 'http://old:8788/play/movie/tmdb/1' }, { ...record(newDate), mtime: '2020-01-01T00:00:00.000Z' }, gone];

  assert.deepEqual(reconcile([same, newUrl, newDate, added], recorded), { write: [added], rewrite: [newUrl, newDate], remove: [gone] });
  assert.deepEqual(reconcile([], []), { write: [], rewrite: [], remove: [] });
  assert.deepEqual(reconcile([same], [record(same)]), { write: [], rewrite: [], remove: [] });
});

test('each pointer holds its play link and carries the planned date after a write and after a rewrite', async (t) => {
  const { root, store } = scratch(t);
  const movie = plan('Movies/Heat (1995) [tmdbid-949]/Heat (1995).strm', 'http://nas:8788/play/movie/tmdb/949');
  const episode = plan('TV/Monk (2002) [tvdbid-78490]/Season 01/Monk (2002) - S01E03-E04.strm', 'http://nas:8788/play/episode/tvdb/78490/s01e03', '2019-07-08T09:10:11.000Z');

  const first = await apply(root, [movie, episode], store);
  assert.deepEqual(first, { written: 2, rewritten: 0, removed: 0, refused: [] });
  assert.equal(readFileSync(join(root, movie.relPath), 'utf8'), 'http://nas:8788/play/movie/tmdb/949\n');
  assert.equal(mtimeOf(join(root, movie.relPath)), OLD);
  assert.equal(mtimeOf(join(root, episode.relPath)), '2019-07-08T09:10:11.000Z');
  assert.deepEqual(store.pointers().map((r) => [r.relPath, r.itemKey, r.playUrl, r.mtime]), [
    [movie.relPath, movie.itemKey, movie.playUrl, movie.mtime],
    [episode.relPath, episode.itemKey, episode.playUrl, episode.mtime],
  ]);

  const moved = { ...movie, playUrl: 'http://tower2:8788/play/movie/tmdb/949' };
  const second = await apply(root, [moved, episode], store);
  assert.deepEqual(second, { written: 0, rewritten: 1, removed: 0, refused: [] });
  assert.equal(readFileSync(join(root, movie.relPath), 'utf8'), 'http://tower2:8788/play/movie/tmdb/949\n');
  assert.equal(mtimeOf(join(root, movie.relPath)), OLD, 'a rewrite keeps the old date, so Jellyfin does not list it as new');
  assert.equal(store.pointers().find((p) => p.relPath === movie.relPath)?.playUrl, moved.playUrl);

  assert.deepEqual(await apply(root, [moved, episode], store), { written: 0, rewritten: 0, removed: 0, refused: [] });
  assert.deepEqual(listAll(root).filter((p) => p.includes('mediapeer-tmp')), [], 'no temp files left behind');
});

test('a folder that already holds files and has no MediaPeer marker is refused before anything is written', async (t) => {
  const { root, store } = scratch(t);
  mkdirSync(join(root, 'Movies'), { recursive: true });
  writeFileSync(join(root, 'Movies', 'mine.mkv'), 'my movie');

  await assert.rejects(apply(root, [plan('Movies/A/A.strm')], store), RootRefused);
  assert.deepEqual(listAll(root), ['Movies', join('Movies', 'mine.mkv')]);
  assert.deepEqual(store.pointers(), []);
});

test('an empty folder is claimed with a marker, and the marker lets later runs in', async (t) => {
  const { root, store } = scratch(t);
  mkdirSync(root);
  await apply(root, [plan('Movies/A/A.strm')], store);
  assert.ok(existsSync(join(root, MARKER)));
  assert.match(readFileSync(join(root, MARKER), 'utf8'), /deletes only the files it wrote, and, beside them, the artwork, \.nfo and thumbnail files/, 'the marker says what cleanup really deletes');
  writeFileSync(join(root, 'Movies', 'note.txt'), 'the person put this here');
  assert.deepEqual((await apply(root, [plan('Movies/B/B.strm')], store)).written, 1);
});

test('removing deletes only recorded pointers, keeps anything else, and clears folders it left empty', async (t) => {
  const { root, store } = scratch(t);
  const a = plan('TV/Show A [tvdbid-1]/Season 01/Show A - S01E01.strm');
  const b = plan('TV/Show B [tvdbid-2]/Season 01/Show B - S01E01.strm');
  const c = plan('Movies/C [tmdbid-3]/C.strm');
  await apply(root, [a, b, c], store);
  writeFileSync(join(root, 'TV/Show B [tvdbid-2]/Season 01/Show B - S01E01.en.srt'), 'subtitle the person added');
  writeFileSync(join(root, 'Movies/unrecorded.strm'), 'http://nas:8788/play/movie/tmdb/9\n');

  const result = await apply(root, [], store);
  assert.deepEqual(result, { written: 0, rewritten: 0, removed: 3, refused: [] });
  assert.deepEqual(listAll(root), [
    MARKER,
    'Movies',
    join('Movies', KEEP),
    join('Movies', 'unrecorded.strm'),
    'TV',
    join('TV', KEEP),
    join('TV', 'Show B [tvdbid-2]'),
    join('TV', 'Show B [tvdbid-2]', 'Season 01'),
    join('TV', 'Show B [tvdbid-2]', 'Season 01', 'Show B - S01E01.en.srt'),
  ]);
  assert.deepEqual(store.pointers(), []);
});

const put = (root: string, ...relPaths: string[]) => {
  for (const relPath of relPaths) {
    mkdirSync(join(root, relPath, '..'), { recursive: true });
    writeFileSync(join(root, relPath), 'written by the media server');
  }
};

test("a movie's pointer takes the NFO and artwork the media server saved with it, and its folder", async (t) => {
  const { root, store } = scratch(t);
  const film = plan('Movies/Inception (2010) [tmdbid-27205]/Inception (2010).strm');
  await apply(root, [film], store);
  const folder = 'Movies/Inception (2010) [tmdbid-27205]';
  const emby = ['Inception (2010).nfo', 'poster.jpg', 'fanart.jpg', 'fanart1.jpg', 'banner.jpg', 'clearart.png', 'clearlogo.png', 'discart.png', 'landscape.jpg'];
  const jellyfin = ['movie.nfo', 'folder.jpg', 'backdrop.jpg', 'backdrop1.jpg', 'disc.png', 'logo.png'];
  const optional = ['Inception (2010)-320-10.bif', 'Inception (2010).trickplay/320 - 10x10/0.jpg', 'extrafanart/fanart1.jpg', 'extrathumbs/thumb1.jpg', 'metadata/Inception (2010).jpg'];
  put(root, ...[...emby, ...jellyfin, ...optional].map((f) => `${folder}/${f}`));

  assert.deepEqual(await apply(root, [], store), { written: 0, rewritten: 0, removed: 1, refused: [] });
  assert.deepEqual(listAll(root), [MARKER, 'Movies', join('Movies', KEEP), 'TV', join('TV', KEEP)], 'each folder keeps its hidden file, so Jellyfin never finds it empty');
});

test('an episode takes only its own files; the season and show files go with the last episode', async (t) => {
  const { root, store } = scratch(t);
  const show = 'TV/Show (2002) [tvdbid-1]';
  const one = plan(`${show}/Season 01/Show (2002) - S01E01.strm`);
  const double = plan(`${show}/Season 01/Show (2002) - S01E01-E02.strm`);
  const other = plan(`${show}/Season 02/Show (2002) - S02E01.strm`);
  await apply(root, [one, double, other], store);
  const oneFiles = ['Season 01/Show (2002) - S01E01.nfo', 'Season 01/Show (2002) - S01E01-thumb.jpg', 'Season 01/Show (2002) - S01E01-320-10.bif', 'Season 01/Show (2002) - S01E01.trickplay/320 - 10x10/0.jpg', 'Season 01/metadata/Show (2002) - S01E01.jpg'];
  const doubleFiles = ['Season 01/Show (2002) - S01E01-E02.nfo', 'Season 01/Show (2002) - S01E01-E02-thumb.jpg', 'Season 01/metadata/Show (2002) - S01E01-E02.jpg'];
  const seasonFiles = ['Season 01/season.nfo', 'Season 01/folder.jpg', 'Season 01/.DS_Store', 'Season 01/Thumbs.db', 'season01-poster.jpg'];
  const showFiles = ['tvshow.nfo', 'poster.jpg', 'fanart.jpg', 'season02-poster.jpg', 'season-specials-poster.jpg', 'extrafanart/fanart1.jpg'];
  put(root, ...[...oneFiles, ...doubleFiles, ...seasonFiles, 'Season 02/season.nfo', ...showFiles].map((f) => `${show}/${f}`));
  const present = (files: string[]) => files.filter((f) => existsSync(join(root, show, f)));

  await apply(root, [double, other], store);
  assert.deepEqual(present(oneFiles), [], "S01E01's own files are gone");
  assert.deepEqual(present([...doubleFiles, ...seasonFiles, ...showFiles]), [...doubleFiles, ...seasonFiles, ...showFiles], 'the rest stays');

  await apply(root, [other], store);
  assert.equal(existsSync(join(root, show, 'Season 01')), false, 'the last episode of a season takes the season folder');
  assert.deepEqual(present(showFiles), showFiles, 'the show still has a season');

  await apply(root, [], store);
  assert.deepEqual(listAll(root), [MARKER, 'Movies', join('Movies', KEEP), 'TV', join('TV', KEEP)], 'each folder keeps its hidden file, so Jellyfin never finds it empty');
});

test('files the media server did not write stay, and so does the folder that holds them', async (t) => {
  const { root, outside, store } = scratch(t);
  const film = plan('Movies/Up (2009) [tmdbid-14160]/Up (2009).strm');
  await apply(root, [film], store);
  const folder = join(root, 'Movies/Up (2009) [tmdbid-14160]');
  put(root, ...['Up (2009).nfo', 'poster.jpg', 'extrafanart/fanart1.jpg'].map((f) => `Movies/Up (2009) [tmdbid-14160]/${f}`));
  const foreign = ['Up (2009).en.srt', 'notes.txt', 'My Cut (2009).nfo', join('extrafanart', 'credits.txt')];
  for (const f of foreign) writeFileSync(join(folder, f), 'the person put this here');
  writeFileSync(join(outside, 'fanart.jpg'), 'outside the pointer folder');
  symlinkSync(join(outside, 'fanart.jpg'), join(folder, 'fanart.jpg'));

  assert.deepEqual(await apply(root, [], store), { written: 0, rewritten: 0, removed: 1, refused: [] });
  assert.deepEqual(listAll(folder), [...foreign, 'extrafanart', 'fanart.jpg'].sort());
  assert.equal(readFileSync(join(outside, 'fanart.jpg'), 'utf8'), 'outside the pointer folder');
});

test('a removal cut short after the pointer was deleted finishes on the next run', async (t) => {
  const { root, store } = scratch(t);
  const film = plan('Movies/A (2001) [tmdbid-1]/A (2001).strm');
  await apply(root, [film], store);
  put(root, 'Movies/A (2001) [tmdbid-1]/A (2001).nfo', 'Movies/A (2001) [tmdbid-1]/poster.jpg');
  rmSync(join(root, film.relPath));

  assert.deepEqual(await apply(root, [], store), { written: 0, rewritten: 0, removed: 1, refused: [] });
  assert.deepEqual(listAll(root), [MARKER, 'Movies', join('Movies', KEEP), 'TV', join('TV', KEEP)], 'each folder keeps its hidden file, so Jellyfin never finds it empty');
  assert.deepEqual(store.pointers(), []);
});

test('a recorded pointer whose file someone replaced is neither rewritten nor removed', async (t) => {
  const { root, store } = scratch(t);
  const a = plan('Movies/A [tmdbid-1]/A.strm');
  await apply(root, [a], store);
  writeFileSync(join(root, a.relPath), 'http://their-own-server/stream\n');
  put(root, 'Movies/A [tmdbid-1]/A.nfo', 'Movies/A [tmdbid-1]/poster.jpg');

  const rewrite = await apply(root, [{ ...a, playUrl: 'http://new:8788/play/movie/tmdb/1' }], store);
  assert.equal(rewrite.rewritten, 0);
  assert.deepEqual(rewrite.refused.map((r) => r.relPath), [a.relPath]);
  const remove = await apply(root, [], store);
  assert.equal(remove.removed, 0);
  assert.deepEqual(remove.refused.map((r) => r.relPath), [a.relPath]);
  assert.equal(readFileSync(join(root, a.relPath), 'utf8'), 'http://their-own-server/stream\n');
  assert.deepEqual(listAll(join(root, 'Movies/A [tmdbid-1]')), ['A.nfo', 'A.strm', 'poster.jpg'], 'its NFO and artwork stay with it');
});

test('a new pointer never overwrites a file it did not write, but takes back one it wrote before a crash', async (t) => {
  const { root, store } = scratch(t);
  mkdirSync(root);
  writeFileSync(join(root, MARKER), '');
  const theirs = plan('Movies/Theirs/Theirs.strm');
  const crashed = plan('Movies/Crashed/Crashed.strm');
  for (const p of [theirs, crashed]) mkdirSync(join(root, p.relPath, '..'), { recursive: true });
  writeFileSync(join(root, theirs.relPath), 'something else\n');
  writeFileSync(join(root, crashed.relPath), `${crashed.playUrl}\n`);

  const result = await apply(root, [theirs, crashed], store);
  assert.equal(result.written, 1);
  assert.deepEqual(result.refused.map((r) => r.relPath), [theirs.relPath]);
  assert.equal(readFileSync(join(root, theirs.relPath), 'utf8'), 'something else\n');
  assert.deepEqual(store.pointers().map((r) => r.relPath), [crashed.relPath]);
});

test('paths that climb out of the folder or out of Movies and TV are refused', async (t) => {
  const { root, outside, store } = scratch(t);
  const bad = ['Movies/../../outside/x.strm', 'Movies/A/../../../outside/y.strm', '../outside/z.strm', 'Other/a.strm', '/etc/passwd', 'Movies/', 'Movies//a.strm', 'Movies'];
  const result = await apply(root, bad.map((p) => plan(p)), store);
  assert.equal(result.written, 0);
  assert.deepEqual(result.refused.map((r) => r.relPath).sort(), [...bad].sort());
  assert.deepEqual(readdirSync(outside), []);

  store.changePointers([{ relPath: 'Movies/../../outside/keep.strm', record: record(plan('Movies/../../outside/keep.strm')) }], []);
  const removal = await apply(root, [], store);
  assert.equal(removal.removed, 0);
  assert.deepEqual(removal.refused.map((r) => r.relPath), ['Movies/../../outside/keep.strm']);
});

test('links are never followed out of the folder, for writes or for removals', async (t) => {
  const { root, outside, store } = scratch(t);
  claimRoot(root);
  symlinkSync(outside, join(root, 'Movies', 'Link'));
  writeFileSync(join(outside, 'keep.strm'), 'http://nas:8788/play/movie/tmdb/1\n');
  symlinkSync(join(outside, 'keep.strm'), join(root, 'Movies', 'file-link.strm'));

  const write = await apply(root, [plan('Movies/Link/x.strm'), plan('Movies/Link/Deeper/y.strm'), plan('Movies/file-link.strm')], store);
  assert.equal(write.written, 0);
  assert.equal(write.refused.length, 3);
  assert.deepEqual(readdirSync(outside), ['keep.strm']);

  const linked = { ...record(plan('Movies/Link/keep.strm')), playUrl: 'http://nas:8788/play/movie/tmdb/1' };
  store.changePointers([{ relPath: linked.relPath, record: linked }], []);
  const removal = await apply(root, [], store);
  assert.equal(removal.removed, 0);
  assert.deepEqual(removal.refused.map((r) => r.relPath), [linked.relPath]);
  assert.equal(readFileSync(join(outside, 'keep.strm'), 'utf8'), 'http://nas:8788/play/movie/tmdb/1\n');
});

// Stops the run at the nth file call, as if MediaPeer were killed there: the call throws, and nothing after it runs.
function crashAt(n: number): { calls: () => number; restore: () => void } {
  let calls = 0;
  const names = ['lstat', 'mkdir', 'readdir', 'readFile', 'rename', 'rm', 'rmdir', 'unlink', 'utimes', 'writeFile'] as const;
  const real = Object.fromEntries(names.map((name) => [name, fsp[name]]));
  for (const name of names) {
    (fsp as Record<string, unknown>)[name] = (...args: unknown[]) => {
      if (++calls === n) throw new Error('MediaPeer stopped here');
      return (real[name] as (...a: unknown[]) => unknown)(...args);
    };
  }
  syncBuiltinESMExports();
  return {
    calls: () => calls,
    restore: () => {
      Object.assign(fsp, real);
      syncBuiltinESMExports();
    },
  };
}

test('a run stopped at any file step is settled by the next: what it wanted is written once and recorded, what it removed stays gone, and nothing is left behind', async (t) => {
  const show = 'TV/Show (2002) [tvdbid-1]';
  const kept = plan('Movies/Kept (2001) [tmdbid-1]/Kept (2001).strm', 'http://nas:8788/play/movie/tmdb/1');
  const relinked = plan('Movies/Moved (2002) [tmdbid-2]/Moved (2002).strm', 'http://nas:8788/play/movie/tmdb/2');
  const gone = plan(`${show}/Season 01/Show (2002) - S01E01.strm`, 'http://nas:8788/play/episode/tvdb/1/s01e01');
  const goneToo = plan(`${show}/Season 01/Show (2002) - S01E02.strm`, 'http://nas:8788/play/episode/tvdb/1/s01e02');
  const added = [1, 2].map((e) => plan(`TV/New (2020) [tvdbid-9]/Season 01/New (2020) - S01E0${e}.strm`, `http://nas:8788/play/episode/tvdb/9/s01e0${e}`, '2020-05-0' + e + 'T00:00:00.000Z'));
  const film = plan('Movies/Film (2019) [tmdbid-3]/Film (2019).strm', 'http://nas:8788/play/movie/tmdb/3', '2019-01-02T00:00:00.000Z');
  const before = [kept, relinked, gone, goneToo];
  const wanted = [kept, { ...relinked, playUrl: 'http://tower2:8788/play/movie/tmdb/2' }, ...added, film];
  // The friend changed their mind before the next run: the removed episode is back, the new film is gone again.
  const changed = [...wanted.filter((p) => p !== film), gone];
  const serverFiles = [`${show}/Season 01/Show (2002) - S01E01.nfo`, `${show}/Season 01/season.nfo`, `${show}/tvshow.nfo`, `${show}/poster.jpg`];

  async function setUp() {
    const { root, store } = scratch(t);
    await apply(root, before, store);
    put(root, ...serverFiles);
    return { root, store };
  }
  // What the folder and the store must hold once a run has finished: the plans' pointers, each once, with its link
  // and date, recorded as written, and none of the removed episodes' files.
  function settled(root: string, store: Store, plans: PointerPlan[], label: string) {
    const strm = listAll(root).filter((p) => p.endsWith('.strm')).map((p) => p.split(sep).join('/'));
    assert.deepEqual(strm, plans.map((p) => p.relPath).sort(), `${label}: the pointer files`);
    for (const p of plans) {
      assert.equal(readFileSync(join(root, p.relPath), 'utf8'), `${p.playUrl}\n`, `${label}: ${p.relPath}`);
      assert.equal(mtimeOf(join(root, p.relPath)), p.mtime, `${label}: the date of ${p.relPath}`);
    }
    assert.deepEqual(store.pointers().map((r) => [r.relPath, r.playUrl]), plans.map((p) => [p.relPath, p.playUrl]).sort(), `${label}: the records`);
    assert.deepEqual(store.pointerJournal(), [], `${label}: no journal left`);
    assert.deepEqual(listAll(root).filter((p) => p.includes('mediapeer-tmp')), [], `${label}: no temp file`);
  }

  // How many file calls a whole run makes, so the stop can fall on each of them.
  const probe = await setUp();
  const counter = crashAt(0);
  await apply(probe.root, wanted, probe.store, { batch: 2 });
  const total = counter.calls();
  counter.restore();
  settled(probe.root, probe.store, wanted, 'a run that is not stopped');
  assert.ok(total > 20, `the run makes ${total} file calls`);

  for (let n = 1; n <= total; n++) {
    for (const [next, label] of [[wanted, 'the same plans'], [changed, 'changed plans']] as const) {
      const { root, store } = await setUp();
      const crash = crashAt(n);
      await assert.rejects(apply(root, wanted, store, { batch: 2 }), /MediaPeer stopped here/);
      crash.restore();
      await apply(root, next, store, { batch: 2 });
      settled(root, store, next, `stopped at call ${n} of ${total}, then ${label}`);
      if (next === wanted) assert.equal(existsSync(join(root, show)), false, `stopped at call ${n}: the removed show leaves no folder or server file`);
    }
  }
});
