import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Catalog } from '../../src/domain.ts';
import { authenticate, checkRequest, libraryClient, mediapeerApiKey, readOnlyClient, factsIn, streamItem, UnknownLibrary, WriteRefused } from '../../src/mediaserver.ts';
import type { LibraryScope, Mode } from '../../src/mediaserver.ts';
import { sha256 } from '../../src/pairing.ts';
import { fetchFriendCatalog } from '../../src/peerClient.ts';
import { asFriend } from '../fakes/friend.ts';
import { startMediaPeer } from '../fakes/mediaPeer.ts';
import { LIBS, rawEpisode, rawMovie, rawSeries, startFakeMediaServer } from '../fakes/mediaServer.ts';
import type { FakeItem, FakeMediaServer } from '../fakes/mediaServer.ts';

const ID = '5f3c0e1a9b7d4c2e8f6a1b3c5d7e9f01';

const DANGEROUS: [string, string][] = [
  ['POST', '/Library/VirtualFolders/Paths'],
  ['DELETE', '/Library/VirtualFolders/Paths'],
  ['DELETE', '/Library/VirtualFolders'],
  ['POST', '/Library/VirtualFolders'],
  ['POST', '/Library/Refresh'],
  ['POST', `/Items/${ID}`],
  ['DELETE', `/Items/${ID}`],
  ['POST', `/Items/${ID}/Refresh`],
  ['POST', '/Users'],
  ['POST', `/Users/${ID}`],
  ['DELETE', `/Users/${ID}`],
  ['POST', `/Users/${ID}/Configuration`],
  ['POST', `/Users/${ID}/FavoriteItems/${ID}`],
  ['POST', `/Users/${ID}/PlayedItems/${ID}`],
  ['DELETE', `/Users/${ID}/PlayedItems/${ID}`],
  ['PUT', `/Users/${ID}/Policy`],
  ['DELETE', `/Users/${ID}/Policy`],
  ['POST', `/Users/${ID}/Policy/../../../Library/Refresh`],
  ['POST', `/Users/../Library/Refresh/Password`],
  ['POST', '/Sessions/Logout'],
  ['POST', '/System/Restart'],
  ['POST', '/System/Configuration'],
  ['POST', '/Auth/Keys'],
  ['POST', '/ScheduledTasks/Running/abc'],
  ['POST', '/Videos/MergeVersions'],
];

const SETUP_CALLS: [string, string][] = [
  ['POST', '/Users/AuthenticateByName'],
  ['POST', '/Users/New'],
  ['POST', `/Users/${ID}/Policy`],
  ['POST', `/Users/${ID}/Password`],
  ['POST', '/Users/Password'],
];

for (const mode of ['readOnly', 'setup'] as Mode[]) {
  test(`${mode} client refuses every write that is not a service-user setup call`, () => {
    for (const [method, path] of DANGEROUS) {
      assert.throws(() => checkRequest(mode, method, path), WriteRefused, `${mode} ${method} ${path}`);
    }
  });
  test(`${mode} client allows reads`, () => {
    for (const path of ['/Items', '/Users', `/Users/${ID}`, '/Library/VirtualFolders', '/System/Info/Public']) {
      assert.doesNotThrow(() => checkRequest(mode, 'GET', path));
    }
  });
}

test('read-only client refuses even sign-in and the service-user calls', () => {
  for (const [method, path] of SETUP_CALLS) assert.throws(() => checkRequest('readOnly', method, path), WriteRefused);
});

test('setup client allows exactly the service-user calls', () => {
  for (const [method, path] of SETUP_CALLS) assert.doesNotThrow(() => checkRequest('setup', method, path));
});

async function serverWith(kind: 'emby' | 'jellyfin', items: FakeItem[]) {
  return startFakeMediaServer({ kind, libraries: [LIBS.movies, LIBS.shows], items });
}

test('a catalog read pages through every movie and sends no writes', async () => {
  const movies = Array.from({ length: 20_003 }, (_, i) => rawMovie(LIBS.movies, `Film ${i}`, 2000, { Tmdb: String(1000 + i) }));
  const fake = await serverWith('jellyfin', movies);
  try {
    const catalog = await readOnlyClient({ kind: 'jellyfin', url: fake.url, token: fake.apiKey }).catalog();
    assert.equal(catalog.movies.length, 20_003);
    assert.equal(new Set(catalog.movies.map((m) => m.ids.tmdb)).size, 20_003);
    assert.deepEqual(catalog.server, { kind: 'jellyfin', name: 'fake-jellyfin', version: '12.4.0' });
    assert.deepEqual(fake.writes(), []);
  } finally {
    await fake.close();
  }
});

test('movies come out as domain movies: ids, year, date, disc images, and no virtual items', async () => {
  const items = [
    rawMovie(LIBS.movies, 'The Matrix', 1999, { Tmdb: '603', Imdb: 'tt0133093', TmdbCollection: '2344' }),
    rawMovie(LIBS.movies, 'Disc Rip', 2004, { tmdb: '11' }, { VideoType: 'Iso' }),
    rawMovie(LIBS.movies, 'Disc File', 2005, { Tmdb: '12' }, { VideoType: 'VideoFile', Path: '/media/movies/Disc File.ISO' }),
    rawMovie(LIBS.movies, 'Blu', 2006, { Tmdb: '13' }, { VideoType: 'BluRay' }),
    rawMovie(LIBS.movies, 'Ghost', 2007, { Tmdb: '14' }, { LocationType: 'Virtual' }),
    rawMovie(LIBS.movies, 'Hostile', 2008, { Tmdb: '../../etc', Imdb: 'tt1/../x' }),
    rawMovie(LIBS.movies, 'Sized', 2009, { Tmdb: '15' }, { Size: 1799519655 }),
    rawMovie(LIBS.movies, 'Shouty', 2010, { Tmdb: '16' }, { Path: '/media/movies/Shouty (2010)/Shouty.M2TS' }),
    rawMovie(LIBS.movies, 'Linked', 2011, { Tmdb: '17' }, { Path: '/media/movies/Linked (2011)/Linked.strm' }),
    rawMovie(LIBS.movies, 'Bare', 2012, { Tmdb: '18' }, { Path: '/media/movies/Bare (2012)/Bare' }),
  ];
  const fake = await serverWith('emby', items);
  try {
    const { movies } = await readOnlyClient({ kind: 'emby', url: fake.url, token: fake.apiKey }).catalog();
    const byTitle = Object.fromEntries(movies.map((m) => [m.title, m]));
    assert.deepEqual(byTitle['The Matrix'], {
      kind: 'movie',
      itemId: items[0]!.Id,
      title: 'The Matrix',
      year: 1999,
      ids: { tmdb: '603', imdb: 'tt0133093' },
      dateAdded: '2023-05-01T12:00:00.000Z',
      isDisc: false,
      sizeBytes: undefined,
      container: 'mkv',
      quality: { release: 'The Matrix (1999)' },
    });
    assert.deepEqual(
      ['Shouty', 'Linked', 'Bare'].map((t) => byTitle[t]!.container),
      ['m2ts', undefined, undefined],
      'the extension a saved copy gets: lowercase, and never .strm',
    );
    assert.deepEqual(
      movies.filter((m) => m.isDisc).map((m) => m.title).sort(),
      ['Blu', 'Disc File', 'Disc Rip'],
    );
    assert.equal(byTitle['Ghost'], undefined);
    assert.deepEqual(byTitle['Hostile']!.ids, {});
    assert.equal(byTitle['Sized']!.sizeBytes, 1799519655);
    assert.deepEqual(fake.writes(), []);
  } finally {
    await fake.close();
  }
});

test('episodes carry their series ids, numbers and ranges; unnumbered episodes are dropped', async () => {
  const show = rawSeries(LIBS.shows, 'Show', 2005, { Tvdb: '75897', Tmdb: '1622', Imdb: 'tt0397306' });
  const orphanSeries = rawSeries(LIBS.shows, 'Orphan', 2010, {});
  const items = [
    show,
    orphanSeries,
    rawEpisode(show, 1, 1),
    rawEpisode(show, 1, 2, { IndexNumberEnd: 3 }),
    rawEpisode(show, 0, 1),
    rawEpisode(show, 2, 1, { IndexNumber: undefined }),
    rawEpisode(orphanSeries, 1, 1),
  ];
  const fake = await serverWith('jellyfin', items);
  try {
    const { episodes } = await readOnlyClient({ kind: 'jellyfin', url: fake.url, token: fake.apiKey }).catalog();
    const keyOf = (e: (typeof episodes)[number]) => `${e.series.title} ${e.season}x${e.episode}${e.episodeEnd ? '-' + e.episodeEnd : ''}`;
    assert.deepEqual(episodes.map(keyOf).sort(), ['Orphan 1x1', 'Show 0x1', 'Show 1x1', 'Show 1x2-3']);
    const first = episodes.find((e) => keyOf(e) === 'Show 1x1')!;
    assert.deepEqual(first.series, { title: 'Show', year: 2005, ids: { tvdb: '75897', tmdb: '1622', imdb: 'tt0397306' } });
    assert.equal(first.dateAdded, '2024-02-03T04:05:06.123Z');
    assert.equal(first.title, 'Episode 1');
  } finally {
    await fake.close();
  }
});

for (const kind of ['emby', 'jellyfin'] as const) {
  test(`${kind}: movies and shows carry genres and ratings; the catalog lists each show once, only for episodes it lists`, async () => {
    const details = { Genres: ['Comedy', 'Crime'], CommunityRating: 7.9, OfficialRating: 'TV-PG' };
    const monk = { ...rawSeries(LIBS.shows, 'Monk', 2002, { Tvdb: '78490' }), ...details };
    const pointersOnly = rawSeries(LIBS.shows, 'Lost', 2004, { Tvdb: '73739' });
    const items = [
      rawMovie(LIBS.movies, 'The Matrix', 1999, { Tmdb: '603' }, { Genres: ['Action', 'Science Fiction'], CommunityRating: 8.2, OfficialRating: 'R' }),
      rawMovie(LIBS.movies, 'Bare', 2000, { Tmdb: '1' }, { Genres: [], OfficialRating: '' }),
      monk,
      rawEpisode(monk, 1, 1),
      rawEpisode(monk, 1, 2),
      pointersOnly,
      rawEpisode(pointersOnly, 1, 1, { Path: '/data/mediapeer/TV/Lost (2004)/Season 01/Lost (2004) - S01E01.strm' }),
    ];
    const fake = await serverWith(kind, items);
    try {
      const catalog = await readOnlyClient({ kind, url: fake.url, token: fake.apiKey }).catalog(undefined, '/data/mediapeer');
      const movie = (title: string) => catalog.movies.find((m) => m.title === title)!;
      assert.deepEqual([movie('The Matrix').genres, movie('The Matrix').rating, movie('The Matrix').officialRating], [['Action', 'Science Fiction'], 8.2, 'R']);
      assert.ok(!('genres' in movie('Bare') || 'rating' in movie('Bare') || 'officialRating' in movie('Bare')), 'no empty fields');
      assert.deepEqual(catalog.shows, [{ itemId: monk.Id, title: 'Monk', year: 2002, ids: { tvdb: '78490' }, genres: ['Comedy', 'Crime'], rating: 7.9, officialRating: 'TV-PG' }]);
      assert.deepEqual(catalog.episodes.map((e) => e.series), [1, 2].map(() => ({ title: 'Monk', year: 2002, ids: { tvdb: '78490' } })), 'episodes carry no show details');
      const listed = fake.requests.filter((r) => r.path === '/Items').map((r) => new URLSearchParams(r.query));
      assert.ok(listed.filter((q) => q.get('IncludeItemTypes') !== 'Episode').every((q) => q.get('Fields')!.includes('Genres,CommunityRating,OfficialRating')));
      assert.ok(listed.filter((q) => q.get('IncludeItemTypes') === 'Episode').every((q) => !q.get('Fields')!.includes('Genres')), 'episodes are read without them');
    } finally {
      await fake.close();
    }
  });
}

for (const kind of ['emby', 'jellyfin'] as const) {
  test(`${kind}: with the server key, a real copy beside a pointer of the same title is listed, with its show's ids, in the user's libraries only`, async () => {
    const pointerShow = rawSeries(LIBS.shows, 'Lost', 2004, { Tvdb: '73739' });
    const savedShow = rawSeries(LIBS.shows, 'Lost', 2004, { Tvdb: '73739' });
    const items = [
      rawMovie(LIBS.movies, 'Up', 2009, { Tmdb: '14160' }, { Path: '/data/mediapeer/Movies/Up (2009)/Up (2009).strm' }),
      rawMovie(LIBS.movies, 'Up', 2009, { Tmdb: '14160' }, { Path: '/data/saved/Movies/Up (2009)/Up (2009).mkv' }),
      rawMovie(LIBS.family, 'Family Film', 2019, { Tmdb: '2' }),
      pointerShow,
      rawEpisode(pointerShow, 1, 1, { Path: '/data/mediapeer/TV/Lost (2004)/Season 01/Lost (2004) - S01E01.strm' }),
      savedShow,
      rawEpisode(savedShow, 1, 1, { Path: '/data/saved/TV/Lost (2004)/Season 01/Lost (2004) - S01E01.mkv' }),
    ];
    const fake = await startFakeMediaServer({ kind, libraries: [LIBS.movies, LIBS.shows, LIBS.family], items });
    try {
      fake.users.push({ Id: 'c'.repeat(32), Name: 'mediapeer', password: 'pw', Policy: { IsHidden: true, EnableAllFolders: false, EnabledFolders: [LIBS.movies, LIBS.shows].map((l) => (kind === 'emby' ? l.guid : l.itemId)) } });
      const service = await authenticate(fake, 'mediapeer', 'pw');
      const asUser = readOnlyClient({ kind, url: fake.url, token: service.token, userId: service.userId });
      const asServer = readOnlyClient({ kind, url: fake.url, token: service.token, userId: service.userId, serverKey: fake.apiKey });
      const owned = async (c: typeof asUser) => {
        const { movies, episodes } = await c.catalog(undefined, '/data/mediapeer');
        return [...movies.map((m) => m.title), ...episodes.map((e) => `${e.series.title} ${JSON.stringify(e.series.ids)} ${e.season}x${e.episode}`)];
      };
      const expected = ['Up', 'Lost {"tvdb":"73739"} 1x1'];
      assert.deepEqual(await owned(asServer), expected, 'Family is not shared with the service user, so it stays out');
      if (kind === 'emby') assert.deepEqual(await owned(asUser), [], "in the user's view Emby shows only the pointers, which are skipped");
      else assert.deepEqual(await owned(asUser), ['Up', 'Lost {"tvdb":"73739"} 1x1'], 'Jellyfin folds only the series, found again by id');
    } finally {
      await fake.close();
    }
  });
}

test('a catalog read limited to some libraries returns only their titles; an empty list or an id that is no library returns none', async () => {
  const show = rawSeries(LIBS.shows, 'Show', 2005, { Tvdb: '75897' });
  const items = [rawMovie(LIBS.movies, 'Shared Film', 2001, { Tmdb: '1' }), rawMovie(LIBS.family, 'Family Film', 2019, { Tmdb: '2' }), show, rawEpisode(show, 1, 1)];
  const fake = await startFakeMediaServer({ kind: 'emby', libraries: [LIBS.movies, LIBS.shows, LIBS.family], items });
  try {
    const client = readOnlyClient({ kind: 'emby', url: fake.url, token: fake.apiKey, userId: fake.users[0]!.Id });
    const titles = (c: Awaited<ReturnType<typeof client.catalog>>) => [...c.movies.map((m) => m.title), ...c.episodes.map((e) => `${e.series.title} ${e.season}x${e.episode}`)].sort();
    assert.deepEqual(titles(await client.catalog()), ['Family Film', 'Shared Film', 'Show 1x1']);
    assert.deepEqual(titles(await client.catalog([LIBS.movies.itemId, LIBS.shows.itemId])), ['Shared Film', 'Show 1x1']);
    assert.deepEqual((await client.catalog([LIBS.shows.itemId])).episodes[0]!.series.ids, { tvdb: '75897' });
    assert.deepEqual(titles(await client.catalog([])), []);
    const gone = '0123456789abcdef0123456789abcdef';
    assert.deepEqual(titles(await client.catalog([gone])), []);
    assert.deepEqual(titles(await client.catalog([LIBS.movies.itemId, gone, ''])), ['Shared Film']);
  } finally {
    await fake.close();
  }
});

const POINTERS = ['/data/mediapeer/Movies', '/data/mediapeer/TV'];
const SCOPE: LibraryScope = { pointerPaths: POINTERS, taskIds: ['ab12cd34ef56ab12cd34ef56ab12cd34'], libraryIds: ['3'] };
const OWN_FOLDER = '/media/Movies';
const SCAN = { Recursive: true, MetadataRefreshMode: 'Default', ImageRefreshMode: 'Default', ReplaceAllMetadata: false, ReplaceAllImages: false };

test('library client allows only its own key, its own folder paths, a plain scan of a library it names, and the one task it looked up', () => {
  const allowed: [string, string, Parameters<typeof checkRequest>[3]][] = [
    ['POST', '/Auth/Keys', { query: { App: 'MediaPeer' } }],
    ['POST', '/Items/3/Refresh', { query: SCAN }],
    ['POST', '/Library/VirtualFolders/Paths', { query: { refreshLibrary: false }, body: { Id: '3', PathInfo: { Path: POINTERS[0] } } }],
    ['POST', '/Library/VirtualFolders/Paths', { body: { Name: 'Shows', PathInfo: { Path: POINTERS[1] } } }],
    ['DELETE', '/Library/VirtualFolders/Paths', { query: { Id: '3', Path: POINTERS[0] } }],
    ['POST', `/ScheduledTasks/Running/${SCOPE.taskIds![0]}`, {}],
  ];
  for (const [method, path, args] of allowed) assert.doesNotThrow(() => checkRequest('library', method, path, { ...args, scope: SCOPE }), `${method} ${path}`);

  const refused: [string, string, Parameters<typeof checkRequest>[3]][] = [
    ...DANGEROUS.map(([m, p]): [string, string, Parameters<typeof checkRequest>[3]] => [m, p, {}]),
    ...SETUP_CALLS.map(([m, p]): [string, string, Parameters<typeof checkRequest>[3]] => [m, p, {}]),
    ['POST', '/Auth/Keys', { query: { App: 'Other' } }],
    ['DELETE', '/Auth/Keys/abc', {}],
    ['POST', '/Library/Refresh', {}],
    ['POST', '/Items/4/Refresh', { query: SCAN }],
    ['POST', '/Items/3/Refresh', { query: { ...SCAN, ReplaceAllMetadata: true } }],
    ['POST', '/Items/3/Refresh', { query: { ...SCAN, ReplaceAllImages: true } }],
    ['POST', '/Items/3/Refresh', { query: { ...SCAN, MetadataRefreshMode: 'FullRefresh' } }],
    ['POST', '/Items/3/Refresh', { query: { ...SCAN, ImageRefreshMode: 'FullRefresh' } }],
    ['POST', '/Items/3/Refresh', { query: { ...SCAN, RegenerateTrickplay: true } }],
    ['POST', '/Items/3/Refresh', { query: { Recursive: true } }],
    ['POST', '/Items/3/Refresh', { query: SCAN, body: {} }],
    ['DELETE', '/Items/3/Refresh', { query: SCAN }],
    ['POST', '/Items/3', { query: SCAN }],
    ['POST', '/Library/VirtualFolders/Paths', { body: { Id: '3', PathInfo: { Path: OWN_FOLDER } } }],
    ['POST', '/Library/VirtualFolders/Paths', { body: { Id: '3', Path: OWN_FOLDER, PathInfo: { Path: POINTERS[0] } } }],
    ['POST', '/Library/VirtualFolders/Paths', { body: { Id: '3', PathInfo: { Path: `${POINTERS[0]}/..` } } }],
    ['POST', '/Library/VirtualFolders/Paths', { body: { Id: '3', PathInfo: { Path: '/data/mediapeer' } } }],
    ['DELETE', '/Library/VirtualFolders/Paths', { query: { Id: '3', Path: OWN_FOLDER } }],
    ['DELETE', '/Library/VirtualFolders/Paths', { query: { Id: '3' } }],
    ['DELETE', '/Library/VirtualFolders', { query: { Id: '3' } }],
    ['POST', '/Library/VirtualFolders/LibraryOptions', { body: { Id: '3' } }],
    ['POST', '/ScheduledTasks/Running/ffffffffffffffffffffffffffffffff', {}],
    ['DELETE', `/ScheduledTasks/Running/${SCOPE.taskIds![0]}`, {}],
  ];
  for (const [method, path, args] of refused) {
    assert.throws(() => checkRequest('library', method, path, { ...args, scope: SCOPE }), WriteRefused, `${method} ${path} ${JSON.stringify(args)}`);
  }
  assert.doesNotThrow(() => checkRequest('library', 'POST', '/Library/Refresh', { scope: { pointerPaths: POINTERS, wholeServer: true } }), 'a whole-server scan only when the scope says so');
  assert.throws(() => checkRequest('library', 'POST', '/Items/3/Refresh', { query: SCAN }), WriteRefused, 'no scope, no writes');
  for (const mode of ['readOnly', 'setup'] as Mode[]) {
    for (const [method, path, args] of allowed) assert.throws(() => checkRequest(mode, method, path, { ...args, scope: SCOPE }), WriteRefused, `${mode} ${method} ${path}`);
    assert.throws(() => checkRequest(mode, 'POST', '/Library/Refresh', { scope: { pointerPaths: POINTERS, wholeServer: true } }), WriteRefused);
  }
});

for (const kind of ['emby', 'jellyfin'] as const) {
  test(`${kind}: MediaPeer makes one API key, adds and removes only its own folders, scans only the libraries it names, and cleans up people on Jellyfin`, async () => {
    const fake = await startFakeMediaServer({ kind, libraries: [LIBS.movies, LIBS.shows, LIBS.family], items: [] });
    try {
      const { token } = await authenticate(fake, fake.admin.name, fake.admin.password);
      const key = await mediapeerApiKey({ kind, url: fake.url, token });
      assert.equal(await mediapeerApiKey({ kind, url: fake.url, token }), key, 'a second setup reuses the key');
      assert.deepEqual(fake.apiKeys.map((k) => k.AppName), ['MediaPeer']);

      const lib = libraryClient({ kind, url: fake.url, token: key }, POINTERS);
      assert.equal(await lib.addPath(LIBS.movies.itemId, POINTERS[0]!), true);
      assert.equal(await lib.addPath(LIBS.movies.itemId, POINTERS[0]!), false, 'already there');
      assert.equal(await lib.addPath(LIBS.shows.itemId, POINTERS[1]!), true);
      assert.deepEqual(fake.locations.get(LIBS.movies.itemId), ['/media/Movies', POINTERS[0]]);
      assert.deepEqual(fake.locations.get(LIBS.shows.itemId), ['/media/Shows', POINTERS[1]]);
      await assert.rejects(lib.addPath('0123456789abcdef0123456789abcdef', POINTERS[0]!), UnknownLibrary);
      await assert.rejects(lib.addPath(LIBS.family.itemId, '/media/Movies'), WriteRefused);
      const scansFrom = fake.requests.length;
      await lib.scan({ [LIBS.movies.itemId]: 'files-changed', '0123456789abcdef0123456789abcdef': 'files-changed' });
      await lib.scan({ [LIBS.movies.itemId]: 'files-changed', [LIBS.shows.itemId]: 'folder-added' });
      const scans = fake.requests.slice(scansFrom).filter((r) => r.method === 'POST');
      const perLibrary = (id: string) => ({ path: `/Items/${id}/Refresh`, query: { Recursive: 'true', MetadataRefreshMode: 'Default', ImageRefreshMode: 'Default', ReplaceAllMetadata: 'false', ReplaceAllImages: 'false' } });
      assert.deepEqual(
        scans.map((r) => ({ path: r.path, query: Object.fromEntries(new URLSearchParams(r.query)) })),
        kind === 'emby'
          ? [perLibrary(LIBS.movies.itemId), perLibrary(LIBS.movies.itemId), perLibrary(LIBS.shows.itemId)]
          : [perLibrary(LIBS.movies.itemId), { path: '/Library/Refresh', query: {} }],
        'Family is never scanned; Jellyfin scans everything only for a newly added folder',
      );

      assert.deepEqual(await lib.removePath(POINTERS[0]!), [LIBS.movies.itemId]);
      assert.deepEqual(await lib.removePath(POINTERS[1]!), [LIBS.shows.itemId]);
      assert.deepEqual(await lib.removePath(POINTERS[1]!), []);
      await assert.rejects(lib.removePath('/media/Movies'), WriteRefused);
      await lib.refreshPeople();
      assert.deepEqual([...fake.locations.values()], [['/media/Movies'], ['/media/Shows'], ['/media/Family']], 'the person\'s own folders are untouched');

      const writes = fake.writes().filter((w) => w.path !== '/Users/AuthenticateByName').map((w) => `${w.method} ${w.path}`);
      assert.deepEqual(writes, [
        'POST /Auth/Keys',
        'POST /Library/VirtualFolders/Paths',
        'POST /Library/VirtualFolders/Paths',
        ...scans.map((r) => `POST ${r.path}`),
        'DELETE /Library/VirtualFolders/Paths',
        'DELETE /Library/VirtualFolders/Paths',
        ...(kind === 'jellyfin' ? ['POST /ScheduledTasks/Running/ab12cd34ef56ab12cd34ef56ab12cd34'] : []),
      ]);
    } finally {
      await fake.close();
    }
  });
}

test("MediaPeer's own pointer movies and episodes are left out of catalog reads; series stay, so own episodes keep their ids", async () => {
  const show = rawSeries(LIBS.shows, 'Monk', 2002, { Tvdb: '78490' });
  show.Path = '/data/mediapeer/TV/Monk (2002) [tvdbid-78490]';
  const items = [
    rawMovie(LIBS.movies, 'Own Film', 2001, { Tmdb: '1' }),
    rawMovie(LIBS.movies, 'Pointer Film', 2002, { Tmdb: '2' }, { Path: '/data/mediapeer/Movies/Pointer Film (2002) [tmdbid-2]/Pointer Film (2002).strm' }),
    rawMovie(LIBS.movies, 'Lookalike', 2003, { Tmdb: '3' }, { Path: '/data/mediapeer-other/Movies/Lookalike.mkv' }),
    show,
    rawEpisode(show, 1, 1),
    rawEpisode(show, 1, 2, { Path: '/data/mediapeer/TV/Monk (2002) [tvdbid-78490]/Season 01/Monk (2002) - S01E02.strm' }),
  ];
  const fake = await serverWith('emby', items);
  try {
    const client = readOnlyClient({ kind: 'emby', url: fake.url, token: fake.apiKey });
    const catalog = await client.catalog(undefined, '/data/mediapeer');
    assert.deepEqual(catalog.movies.map((m) => m.title).sort(), ['Lookalike', 'Own Film']);
    assert.deepEqual(catalog.episodes.map((e) => [e.series.ids.tvdb, e.season, e.episode]), [['78490', 1, 1]]);
    assert.equal((await client.catalog()).movies.length, 3, 'without a pointer folder nothing is left out');
  } finally {
    await fake.close();
  }
});

test('a stream request passes the byte range to the media server and returns its answer as is', async () => {
  const bytes = Uint8Array.from({ length: 5000 }, (_, i) => i % 251);
  const film = rawMovie(LIBS.movies, 'Film', 2001, { Tmdb: '1' });
  film.bytes = bytes;
  const fake = await serverWith('jellyfin', [film]);
  try {
    const conn = { kind: 'jellyfin' as const, url: fake.url, token: fake.apiKey };
    const part = await streamItem(conn, film.Id, 'bytes=100-199', AbortSignal.timeout(5000));
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-range'), 'bytes 100-199/5000');
    assert.deepEqual(new Uint8Array(await part.arrayBuffer()), bytes.subarray(100, 200));
    const whole = await streamItem(conn, film.Id, undefined, AbortSignal.timeout(5000));
    assert.equal(whole.status, 200);
    assert.deepEqual(new Uint8Array(await whole.arrayBuffer()), bytes);
    assert.deepEqual(fake.writes(), []);
  } finally {
    await fake.close();
  }
});

// File sizes (src/mediaserver.ts, ITEM_FIELDS and Sizes). The fake sends a size the way each real server does.
const H264 = [{ Type: 'Video', Codec: 'h264', VideoRange: 'SDR', BitRate: 8_000_000 }];
const sizedTitles = () => {
  const show = rawSeries(LIBS.shows, 'Monk', 2002, { Tvdb: '78490' });
  return {
    show,
    heat: rawMovie(LIBS.movies, 'Heat', 1995, { Tmdb: '949' }, { Size: 4_200_000_000, Streams: H264 }),
    matrix: rawMovie(LIBS.movies, 'The Matrix', 1999, { Tmdb: '603' }, { Size: 3_100_000_000, Streams: H264 }),
    pilot: rawEpisode(show, 1, 1, { Size: 700_000_000, Streams: H264 }),
    second: rawEpisode(show, 1, 2, { Size: 710_000_000, Streams: H264 }),
    linked: rawEpisode(show, 1, 3, { Path: '/media/tv/Monk/Season 1/Monk S1E3.strm' }),
  };
};
const sizesById = (c: Catalog) => Object.fromEntries([...c.movies, ...c.episodes].map((i) => [i.itemId, i.sizeBytes]));
const lookedUp = (fake: FakeMediaServer, from = 0) =>
  fake.requests.slice(from).filter((r) => /MediaSources/.test(r.query)).flatMap((r) => new URLSearchParams(r.query).get('Ids')!.split(','));

test('emby: movies and episodes carry the size of their file, read with the items, with nothing looked up', async () => {
  const { show, heat, pilot, linked } = sizedTitles();
  const fake = await serverWith('emby', [heat, show, pilot, linked]);
  try {
    const catalog = await readOnlyClient({ kind: 'emby', url: fake.url, token: fake.apiKey }).catalog();
    assert.deepEqual(sizesById(catalog), { [heat.Id]: 4_200_000_000, [pilot.Id]: 700_000_000, [linked.Id]: undefined });
    assert.deepEqual(lookedUp(fake), []);
  } finally {
    await fake.close();
  }
});

test('jellyfin: a read keeps the sizes it already knew by item id, and looks up only missing ones, as many as it may; the rest come at the next read', async () => {
  const { show, heat, matrix, pilot, second, linked } = sizedTitles();
  const fake = await serverWith('jellyfin', [heat, matrix, show, pilot, second, linked]);
  try {
    const client = readOnlyClient({ kind: 'jellyfin', url: fake.url, token: fake.apiKey });
    const none = await client.catalog();
    assert.ok(Object.values(sizesById(none)).every((size) => size === undefined), 'Jellyfin sends no size with the items');
    assert.deepEqual(lookedUp(fake), [], 'a read given no sizes looks none up');

    const heatFacts = { sizeBytes: 4_000_000_000, quality: { release: 'Heat (1995)', codec: 'h264', hdr: false } };
    const first = (await client.ownCatalog(undefined, [], { known: new Map([[heat.Id, heatFacts]]), lookUpAtMost: 2 })).catalog;
    const truth: Record<string, number> = { [matrix.Id]: 3_100_000_000, [pilot.Id]: 700_000_000, [second.Id]: 710_000_000 };
    assert.equal(sizesById(first)[heat.Id], 4_000_000_000, 'a size known from the last read is kept, not asked again');
    assert.equal(lookedUp(fake).length, 2);
    for (const id of lookedUp(fake)) assert.equal(sizesById(first)[id], truth[id], 'a looked-up size is the file\'s');

    const next = (await client.ownCatalog(undefined, [], { known: factsIn(first), lookUpAtMost: 2 })).catalog;
    assert.deepEqual(sizesById(next), { [heat.Id]: 4_000_000_000, ...truth, [linked.Id]: undefined });
    assert.equal(lookedUp(fake).length, 3, 'the next read looked up only the one left');
    assert.ok(!lookedUp(fake).includes(linked.Id), 'a .strm has no size to look up');
  } finally {
    await fake.close();
  }
});

for (const kind of ['emby', 'jellyfin'] as const) {
  test(`${kind}: a sync's read of your server keeps file sizes, and a friend's catalog call carries them without looking any up`, async () => {
    const { show, heat, pilot, second } = sizedTitles();
    const own = await startFakeMediaServer({ kind, libraries: [LIBS.movies, LIBS.shows], items: [heat, show, pilot, second] });
    const peer = await startMediaPeer('Sam');
    try {
      const login = { kind, url: own.url, adminUser: own.admin.name, adminPassword: own.admin.password, sharedLibraryIds: [LIBS.movies.itemId, LIBS.shows.itemId] };
      assert.equal((await peer.call('POST', '/api/setup/server', login)).status, 200);
      await peer.call('POST', '/api/sync');
      const read = peer.store.get('ownCatalog')!;
      assert.deepEqual(sizesById(read), { [heat.Id]: 4_200_000_000, [pilot.Id]: 700_000_000, [second.Id]: 710_000_000 });

      // A size this MediaPeer does not know yet, as for a title added since its last sync.
      peer.store.put({ ownCatalog: { ...read, episodes: read.episodes.map(({ sizeBytes, ...e }) => (e.itemId === second.Id ? e : { ...e, sizeBytes })) } });
      const token = 't'.repeat(43);
      const alex = asFriend({ name: 'Alex', url: 'http://127.0.0.1:9', outboundToken: 'x', inboundTokenHash: sha256(token) });
      peer.store.put({ friends: [alex] });
      peer.store.putFriendCatalog(alex.id, { server: { kind, name: 'Alex', version: '1' }, takenAt: read.takenAt, movies: [], episodes: [] });
      const mark = own.requests.length;
      const theirs = await fetchFriendCatalog(asFriend({ name: 'Sam', url: peer.url, outboundToken: token, inboundTokenHash: 'x' }));
      assert.deepEqual(sizesById(theirs), { [heat.Id]: 4_200_000_000, [pilot.Id]: 700_000_000, [second.Id]: kind === 'emby' ? 710_000_000 : undefined });
      assert.deepEqual(lookedUp(own, mark), [], "the friend's call never waits on a lookup");
    } finally {
      await peer.close();
      await own.close();
    }
  });
}

// Only the libraries shared on Sharing are scanned (Facts.lookUpIn): an owner's unshared YouTube library of 19,000 items
// took the lookups (2026-12-21). Read by library (a server key), or as the user sees it (a user's token).
for (const kind of ['emby', 'jellyfin'] as const) {
  for (const by of ['server key', 'user token'] as const) {
    test(`${kind}, read with a ${by}: only items in the shared libraries are looked up; one nobody shares is never scanned`, async () => {
      const youtube = rawSeries(LIBS.shows, 'A YouTube channel', 2024, { Tvdb: '1' });
      const videos = Array.from({ length: 30 }, (_, i) => rawEpisode(youtube, 1, i + 1, { Path: `/media/youtube/video ${i}.mp4`, Size: 1_000, Streams: H264 }));
      const heat = rawMovie(LIBS.movies, 'Heat', 1995, { Tmdb: '949' }, { Size: 4_200_000_000, Streams: H264 });
      const fake = await serverWith(kind, [youtube, ...videos, heat]);
      try {
        fake.users.push({ Id: 'c'.repeat(32), Name: 'mediapeer', password: 'pw', Policy: { IsHidden: true, EnableAllFolders: false, EnabledFolders: [LIBS.movies, LIBS.shows].map((l) => (kind === 'emby' ? l.guid : l.itemId)) } });
        const service = await authenticate(fake, 'mediapeer', 'pw');
        const client = readOnlyClient({ kind, url: fake.url, token: service.token, userId: service.userId, ...(by === 'server key' && { serverKey: fake.apiKey }) });
        const read = (await client.ownCatalog(undefined, [], { known: new Map(), lookUpAtMost: 10, lookUpIn: [LIBS.movies.itemId] })).catalog;
        assert.equal(read.episodes.length, 30, 'still read: owning a title counts in any library');
        assert.deepEqual(lookedUp(fake), [heat.Id]);
        assert.equal(read.movies[0]!.quality?.codec, 'h264');
        assert.ok(read.episodes.every((e) => e.quality?.codec === undefined));
        assert.deepEqual(fake.writes().filter((w) => w.path !== '/Users/AuthenticateByName'), []);
      } finally {
        await fake.close();
      }
    });
  }
}

for (const kind of ['emby', 'jellyfin'] as const) {
  test(`${kind}: a sync scans only the libraries ticked on Sharing`, async () => {
    const youtube = rawSeries(LIBS.shows, 'A YouTube channel', 2024, { Tvdb: '1' });
    const videos = Array.from({ length: 5 }, (_, i) => rawEpisode(youtube, 1, i + 1, { Path: `/media/youtube/video ${i}.mp4`, Size: 1_000, Streams: H264 }));
    const heat = rawMovie(LIBS.movies, 'Heat', 1995, { Tmdb: '949' }, { Size: 4_200_000_000, Streams: H264 });
    const own = await startFakeMediaServer({ kind, libraries: [LIBS.movies, LIBS.shows], items: [heat, youtube, ...videos] });
    const peer = await startMediaPeer('Sam');
    try {
      const login = { kind, url: own.url, adminUser: own.admin.name, adminPassword: own.admin.password, sharedLibraryIds: [LIBS.movies.itemId] };
      assert.equal((await peer.call('POST', '/api/setup/server', login)).status, 200);
      const mark = own.requests.length;
      await peer.call('POST', '/api/sync');
      assert.deepEqual(lookedUp(own, mark), [heat.Id]);
    } finally {
      await peer.close();
      await own.close();
    }
  });
}

// Quality facts (src/mediaserver.ts, Facts; src/quality.ts): the file's name, picture size and running time come with
// the items; the codec, HDR and video bit rate are looked up in MediaSources, and kept while the file keeps its name.
for (const kind of ['emby', 'jellyfin'] as const) {
  test(`${kind}: a copy carries its quality, looked up once and kept while its file keeps its name`, async () => {
    const digger = rawMovie(LIBS.movies, 'Digger', 2026, { Tmdb: '7001' }, {
      Path: '/media/movies/Digger (2026)/Digger.2026.REPACK.1080p.WEBRip.HEVC.10bit.AAC5.1-LuCYs.mkv',
      Width: 1920,
      Height: 1080,
      RunTimeTicks: 129 * 6e8,
      Size: 3_300_000_000,
      Streams: [{ Type: 'Video', Codec: 'hevc', VideoRange: 'SDR', BitRate: 3_400_000 }, { Type: 'Audio', Codec: 'aac', BitRate: 256_000 }],
    });
    const uhd = rawMovie(LIBS.movies, 'Dune', 2021, { Tmdb: '438631' }, { Width: 3840, Height: 1600, Size: 30_000_000_000, Streams: [{ Type: 'Video', Codec: 'hevc', VideoRange: 'HDR', VideoRangeType: 'DOVI', BitRate: 20_000_000 }] });
    const fake = await serverWith(kind, [digger, uhd]);
    try {
      const client = readOnlyClient({ kind, url: fake.url, token: fake.apiKey });
      const first = (await client.ownCatalog(undefined, [], { known: new Map(), lookUpAtMost: 10 })).catalog;
      const byTitle = Object.fromEntries(first.movies.map((m) => [m.title, m.quality]));
      assert.deepEqual(byTitle['Digger'], { release: 'Digger.2026.REPACK.1080p.WEBRip.HEVC.10bit.AAC5.1-LuCYs', width: 1920, height: 1080, minutes: 129, codec: 'hevc', hdr: false, videoKbps: 3_400 });
      assert.deepEqual(byTitle['Dune'], { release: 'Dune (2021)', width: 3840, height: 1600, codec: 'hevc', hdr: true, videoKbps: 20_000 });
      const asked = lookedUp(fake).length;

      const again = (await client.ownCatalog(undefined, [], { known: factsIn(first), lookUpAtMost: 10 })).catalog;
      assert.deepEqual(again.movies.map((m) => m.quality), first.movies.map((m) => m.quality));
      assert.equal(lookedUp(fake).length, asked, 'known facts are not asked again');

      // Radarr replaced the file: same item, new name. Its old facts no longer count.
      fake.items.find((i) => i.Id === digger.Id)!.Path = '/media/movies/Digger (2026)/Digger.2026.1080p.WEB-DL.H.264-GROUP.mkv';
      fake.items.find((i) => i.Id === digger.Id)!.Streams = H264;
      const replaced = (await client.ownCatalog(undefined, [], { known: factsIn(again), lookUpAtMost: 10 })).catalog;
      assert.equal(replaced.movies.find((m) => m.title === 'Digger')!.quality!.codec, 'h264');
      assert.deepEqual(fake.writes(), []);
    } finally {
      await fake.close();
    }
  });
}
