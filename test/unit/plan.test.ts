import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dryRun, itemKeys, keyOfPlayPath } from '../../src/plan.ts';
import type { Catalog, Episode, Movie, SeriesIds } from '../../src/domain.ts';

const PLAY = 'http://nas:8788';

function movie(itemId: string, title: string, year: number | undefined, ids: Movie['ids'], extra: Partial<Movie> = {}): Movie {
  return { kind: 'movie', itemId, title, year, ids, dateAdded: '2021-03-04T05:06:07.000Z', isDisc: false, ...extra };
}

function episode(itemId: string, show: string, ids: SeriesIds, season: number, ep: number, extra: Partial<Episode> = {}): Episode {
  return {
    kind: 'episode',
    itemId,
    series: { title: show, year: 2005, ids },
    season,
    episode: ep,
    dateAdded: '2022-01-02T03:04:05.000Z',
    isDisc: false,
    ...extra,
  };
}

function catalog(movies: Movie[], episodes: Episode[] = []): Catalog {
  return { server: { kind: 'emby', name: 'x', version: '4.10.2.0' }, takenAt: '2026-12-11T00:00:00.000Z', movies, episodes };
}

const run = (own: Catalog, friend: Catalog) => dryRun(own, friend, { playBase: PLAY + '/' });
const paths = (r: ReturnType<typeof run>) => r.pointers.map((p) => p.relPath);
const reasons = (r: ReturnType<typeof run>) => r.skipped.map((s) => [s.item.itemId, s.reason]);

test('a friend movie you lack becomes one pointer named by title, year and tmdb id', () => {
  const r = run(catalog([]), catalog([movie('f1', 'The Matrix', 1999, { tmdb: '603', imdb: 'tt0133093' })]));
  assert.deepEqual(r.pointers, [
    {
      relPath: 'Movies/The Matrix (1999) [tmdbid-603]/The Matrix (1999).strm',
      itemKey: 'movie:tmdb:603',
      playUrl: 'http://nas:8788/play/movie/tmdb/603',
      mtime: '2021-03-04T05:06:07.000Z',
      item: r.pointers[0]!.item,
    },
  ]);
  assert.equal(r.pointers[0]!.item.itemId, 'f1');
});

test('a movie with only an imdb id uses the imdb id in its name and play link', () => {
  const r = run(catalog([]), catalog([movie('f1', 'Obscure', 1971, { imdb: 'tt0000042' })]));
  assert.deepEqual(paths(r), ['Movies/Obscure (1971) [imdbid-tt0000042]/Obscure (1971).strm']);
  assert.equal(r.pointers[0]!.playUrl, 'http://nas:8788/play/movie/imdb/tt0000042');
});

test('a movie you own is skipped whether your copy matches by tmdb or by imdb', () => {
  const own = catalog([movie('o1', 'Alien', 1979, { tmdb: '348' }), movie('o2', 'Heat', 1995, { imdb: 'tt0113277' })]);
  const friend = catalog([
    movie('f1', 'Alien', 1979, { tmdb: '348', imdb: 'tt0078748' }),
    movie('f2', 'Heat (Director)', 1995, { tmdb: '949', imdb: 'tt0113277' }),
    movie('f3', 'Big', 1988, { tmdb: '2280' }),
  ]);
  const r = run(own, friend);
  assert.deepEqual(paths(r), ['Movies/Big (1988) [tmdbid-2280]/Big (1988).strm']);
  assert.deepEqual(reasons(r), [
    ['f1', 'owned'],
    ['f2', 'owned'],
  ]);
});

test('ownership ignores titles and folder names: same title with a different id is not owned', () => {
  const own = catalog([movie('o1', 'Dune', 2021, { tmdb: '438631' })]);
  const r = run(own, catalog([movie('f1', 'Dune', 1984, { tmdb: '841' })]));
  assert.deepEqual(paths(r), ['Movies/Dune (1984) [tmdbid-841]/Dune (1984).strm']);
});

test('an episode you own is skipped, including when your file is a double episode', () => {
  const show = { tvdb: '75897', tmdb: '1622' };
  const own = catalog([], [episode('o1', 'Show', { tvdb: '75897' }, 1, 1, { episodeEnd: 2 }), episode('o2', 'Show', { tmdb: '1622' }, 2, 2)]);
  const friend = catalog(
    [],
    [
      episode('f1', 'Show', show, 1, 1),
      episode('f2', 'Show', show, 1, 2),
      episode('f3', 'Show', show, 1, 3),
      episode('f4', 'Show', show, 2, 1, { episodeEnd: 2 }),
    ],
  );
  const r = run(own, friend);
  assert.deepEqual(paths(r), ['TV/Show (2005) [tvdbid-75897] [tmdbid-1622]/Season 01/Show (2005) - S01E03.strm']);
  assert.equal(r.pointers[0]!.playUrl, 'http://nas:8788/play/episode/tvdb/75897/s01e03');
  assert.deepEqual(reasons(r), [
    ['f1', 'owned'],
    ['f2', 'owned'],
    ['f4', 'owned'],
  ]);
});

test('a friend double episode you lack is one pointer named with its episode range', () => {
  const r = run(catalog([]), catalog([], [episode('f1', 'Show', { tmdb: '1622' }, 3, 9, { episodeEnd: 10 })]));
  assert.deepEqual(paths(r), ['TV/Show (2005) [tmdbid-1622]/Season 03/Show (2005) - S03E09-E10.strm']);
  assert.equal(r.pointers[0]!.playUrl, 'http://nas:8788/play/episode/tmdb/1622/s03e09');
});

test('specials, disc images and items with no usable id are skipped with their reason', () => {
  const friend = catalog(
    [movie('m-disc', 'Disc Film', 2001, { tmdb: '1' }, { isDisc: true }), movie('m-noid', 'Home Video', 2020, {})],
    [episode('e-special', 'Show', { tvdb: '9' }, 0, 1), episode('e-noid', 'Mystery Show', {}, 1, 1)],
  );
  const r = run(catalog([]), friend);
  assert.deepEqual(r.pointers, []);
  assert.deepEqual(reasons(r), [
    ['m-disc', 'disc-image'],
    ['m-noid', 'no-provider-id'],
    ['e-noid', 'no-provider-id'],
    ['e-special', 'special-season'],
  ]);
  assert.deepEqual(r.counts, {
    movies: 0,
    episodes: 0,
    skipped: { owned: 0, duplicate: 0, 'disc-image': 1, 'no-provider-id': 2, 'special-season': 1 },
  });
});

test('names are filesystem safe: forbidden characters removed, no leading or trailing dots', () => {
  const r = run(
    catalog([]),
    catalog(
      [
        movie('f1', 'Mission: Impossible / Fallout?', 2018, { tmdb: '353081' }),
        movie('f2', '...And Justice for All', 1979, { tmdb: '17' }),
        movie('f3', 'What If... ', undefined, { tmdb: '5' }),
        movie('f4', '<>:"/\\|?*', 2000, { tmdb: '6' }),
      ],
      [episode('e1', 'Who Wants: To *Know*?', { tvdb: '7' }, 1, 1)],
    ),
  );
  assert.deepEqual(paths(r), [
    'Movies/And Justice for All (1979) [tmdbid-17]/And Justice for All (1979).strm',
    'Movies/Mission Impossible Fallout (2018) [tmdbid-353081]/Mission Impossible Fallout (2018).strm',
    'Movies/Untitled (2000) [tmdbid-6]/Untitled (2000).strm',
    'Movies/What If [tmdbid-5]/What If.strm',
    'TV/Who Wants To Know (2005) [tvdbid-7]/Season 01/Who Wants To Know (2005) - S01E01.strm',
  ]);
});

test('the friend having one title twice gives one pointer and a duplicate skip', () => {
  const friend = catalog(
    [
      movie('f1', 'Heat', 1995, { tmdb: '949', imdb: 'tt0113277' }),
      movie('f2', 'Heat', 1995, { tmdb: '949' }),
      movie('f3', 'Heat 4K', 1995, { imdb: 'tt0113277' }),
    ],
    [episode('e1', 'Show', { tvdb: '1' }, 1, 1), episode('e2', 'Show', { tvdb: '1' }, 1, 1), episode('e3', 'Show', { tvdb: '1', tmdb: '2' }, 1, 1)],
  );
  const r = run(catalog([]), friend);
  assert.equal(r.pointers.length, 2);
  assert.deepEqual(r.counts.skipped.duplicate, 4);
});

test('no two pointers share a path, even when titles differ only in case or punctuation', () => {
  const friend = catalog(
    [movie('f1', 'Heat', 1995, { tmdb: '949' }), movie('f2', 'HEAT', 1995, { tmdb: '949' }), movie('f3', 'Heat?', 1995, { tmdb: '949' })],
    Array.from({ length: 300 }, (_, i) => episode(`e${i}`, i % 2 ? 'Show' : 'show', { tvdb: '1' }, 1 + (i % 3), i % 50)),
  );
  const r = run(catalog([]), friend);
  const lower = paths(r).map((p) => p.toLowerCase());
  assert.equal(new Set(lower).size, lower.length);
  assert.ok(r.pointers.length > 1);
});

test('the result does not depend on the order the friend server returned items in', () => {
  const movies = Array.from({ length: 40 }, (_, i) => movie(`m${i}`, `Film ${i % 7}`, 1990 + (i % 3), { tmdb: String(100 + (i % 25)) }));
  const episodes = Array.from({ length: 60 }, (_, i) => episode(`e${i}`, `Show ${i % 4}`, { tvdb: String(i % 4) }, i % 3, i % 9));
  const own = catalog([movie('o', 'Film 1', 1991, { tmdb: '101' })]);
  const a = run(own, catalog(movies, episodes));
  const b = run(own, catalog([...movies].reverse(), [...episodes].reverse()));
  assert.deepEqual(b, a);
});

test("each pointer's play link reads back as its item key, and a double episode answers to either number", () => {
  const friend = catalog(
    [movie('m1', 'Matrix', 1999, { tmdb: '603', imdb: 'tt0133093' }), movie('m2', 'Obscure', 1971, { imdb: 'tt0000042' })],
    [episode('e1', 'Monk', { tvdb: '78490', tmdb: '1695' }, 1, 3, { episodeEnd: 4 }), episode('e2', 'Other', { imdb: 'tt0312172' }, 12, 101)],
  );
  const r = run(catalog([]), friend);
  for (const p of r.pointers) {
    assert.equal(keyOfPlayPath(new URL(p.playUrl).pathname), p.itemKey, p.playUrl);
    assert.ok(itemKeys(p.item).includes(p.itemKey));
  }
  assert.deepEqual(
    r.pointers.map((p) => p.itemKey),
    ['movie:tmdb:603', 'movie:imdb:tt0000042', 'episode:tvdb:78490:1:3', 'episode:imdb:tt0312172:12:101'],
  );
  const monk = r.pointers.find((p) => p.item.itemId === 'e1')!.item;
  assert.ok(itemKeys(monk).includes(keyOfPlayPath('/play/episode/tvdb/78490/s01e04')!));
  assert.ok(itemKeys(monk).includes(keyOfPlayPath('/play/episode/tmdb/1695/s01e03')!));
});

test('anything that is not a well-formed play link has no item key', () => {
  for (const path of [
    '/play/movie/tmdb/abc',
    '/play/movie/imdb/0133093',
    '/play/movie/tvdb/603',
    '/play/movie/tmdb/603/extra',
    '/play/movie/tmdb/..%2F..%2Fetc',
    '/play/episode/tvdb/78490/s01',
    '/play/episode/tvdb/78490/S01E02',
    '/play/episode/tvdb/x/s01e02',
    '/play/show/tvdb/78490',
    '/api/peer/catalog',
  ]) {
    assert.equal(keyOfPlayPath(path), undefined, path);
  }
});
