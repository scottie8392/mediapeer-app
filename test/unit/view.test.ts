import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Ask, Catalog, SaveRecord, SaveSettings, Setup, SyncResult } from '../../src/domain.ts';
import { dryRun } from '../../src/plan.ts';
import { NOT_LINKED, NOT_PAIRED } from '../../src/sync.ts';
import { buildLibrary, buildView, shownPointers } from '../../src/view.ts';
import type { ViewSource } from '../../src/view.ts';
import { friendEpisode, friendMovie } from '../fakes/friend.ts';

const SETTINGS = { enabled: true, mode: 'save', limitBytes: 250e9, freeFloor: 0.15, handoff: true } as const;
const PEER = { name: 'Sam', url: 'http://sam:8788', outboundToken: 'x', inboundTokenHash: 'y' };
const LINKED: Setup = { state: 'linked', kind: 'emby', url: 'http://emby:8096', serviceUser: { id: 'u', name: 'mediapeer', token: 't' }, sharedLibraryIds: ['3'], apiKey: 'k' };

function source(extra: Partial<ViewSource> = {}): ViewSource {
  return {
    name: 'Alex',
    setup: { state: 'needs-server' },
    pairing: { state: 'unpaired' },
    writeMode: { state: 'dry-run' },
    saveSettings: SETTINGS,
    protectSettings: { hearted: true, watching: true },
    protectedTitles: [],
    saves: [],
    asks: [],
    folders: { state: 'found' },
    folderSet: false,
    arr: {},
    access: { tailscaleOnly: false },
    tailscale: { state: 'off' },
    ...extra,
  };
}

const sync = (extra: Partial<SyncResult> = {}): SyncResult => ({ at: '2026-12-11T10:00:00.000Z', own: { ok: true }, friend: { ok: true }, ...extra });

const friend: Catalog = {
  server: { kind: 'jellyfin', name: 'sam', version: '12.4.0' },
  takenAt: '2026-12-11T00:00:00.000Z',
  movies: [
    friendMovie('Up', 2009, '14160', { genres: ['Animation'], rating: 8.3, officialRating: 'PG', sizeBytes: 2_500_000_000, dateAdded: '2021-01-01T00:00:00.000Z' }),
    friendMovie('Heat', 1995, '949'),
    friendMovie('Disc', 2001, '5', { isDisc: true }),
  ],
  episodes: [
    friendEpisode('Monk', 2002, '78490', 1, 1, { dateAdded: '2020-05-01T00:00:00.000Z' }),
    friendEpisode('Monk', 2002, '78490', 1, 2),
    friendEpisode('Monk', 2002, '78490', 2, 1, { dateAdded: '2022-03-04T00:00:00.000Z' }),
    friendEpisode('Lost', 2004, '73739', 1, 1),
  ],
  shows: [{ itemId: 'monk', title: 'Monk', year: 2002, ids: { tvdb: '78490', tmdb: '1695' }, genres: ['Comedy', 'Crime'], rating: 7.9, officialRating: 'TV-PG' }],
};
const own: Catalog = { ...friend, movies: [], episodes: [], shows: [] };
const plan = dryRun(own, friend, { playBase: 'http://alex:8788' });

const record = (itemKey: string, relPath: string, createdAt: string, status: SaveRecord['status'], reasons: SaveRecord['reasons'] = []): SaveRecord => ({
  itemKey,
  relPath,
  reasons,
  by: reasons.length > 0 ? 'protected' : 'manual',
  createdAt,
  status,
});

test('before setup the view says what is missing and nothing more', () => {
  const view = buildView(source({ lastSync: sync({ own: { ok: false, error: NOT_LINKED }, friend: { ok: false, error: NOT_PAIRED } }) }));
  assert.deepEqual(view.me, { name: 'Alex' });
  assert.deepEqual(view.server, { state: 'needs-server' });
  assert.deepEqual(view.friend, { state: 'unpaired' });
  assert.deepEqual(view.lastSync, { at: '2026-12-11T10:00:00.000Z', ok: true, problems: [] }, 'not linked and not paired are states, not problems');
  assert.deepEqual(view.titles, { writing: false, movies: 0, shows: 0, episodes: 0 });
  assert.deepEqual([view.kept, view.asks], [[], []]);
  assert.equal(buildView(source()).lastSync, null);
});

test('the server shows without its secrets; a code out shows only when it expires', () => {
  const view = buildView(source({ setup: LINKED, pairing: { state: 'code-issued', secretHash: 'h', expiresAt: '2026-12-12T00:00:00.000Z' } }));
  assert.deepEqual(view.server, { state: 'linked', kind: 'emby', url: 'http://emby:8096', sharedLibraryIds: ['3'] });
  assert.deepEqual(view.friend, { state: 'waiting', expiresAt: '2026-12-12T00:00:00.000Z' });
  assert.doesNotMatch(JSON.stringify(view), /"t"|"k"|"h"|token|apiKey|secret/);
});

test('the friend is online after a sync that reached them, offline after one that did not, unknown before any', () => {
  const paired = { state: 'paired', peer: PEER } as const;
  const online = (lastSync?: SyncResult) => buildView(source({ pairing: paired, lastSync })).friend;
  assert.deepEqual(online(sync()), { state: 'paired', name: 'Sam', online: true });
  assert.deepEqual(online(sync({ friend: { ok: false, error: "Sam's MediaPeer: offline or unreachable" } })), { state: 'paired', name: 'Sam', online: false });
  assert.deepEqual(online(undefined), { state: 'paired', name: 'Sam', online: null });
  assert.deepEqual(online(sync({ friend: { ok: false, error: NOT_PAIRED } })), { state: 'paired', name: 'Sam', online: null }, 'a sync from before pairing never asked');
});

test('a sync that went wrong anywhere lists each problem as a sentence', () => {
  const view = buildView(
    source({
      lastSync: sync({
        own: { ok: false, error: 'Could not reach the emby server at http://emby:8096: fetch failed' },
        friend: { ok: false, error: "Sam's MediaPeer: answered HTTP 500" },
        handoff: { handed: 1, kept: 0, failed: 2 },
        pointers: { ok: true, written: 0, rewritten: 0, removed: 0, refused: [{ relPath: 'Movies/Up (2009)/Up (2009).strm', reason: 'something MediaPeer did not write is in the way' }], scanned: false },
        protect: { ok: false, error: 'Link your media server with an admin login first.' },
      }),
    }),
  );
  assert.deepEqual(view.lastSync, {
    at: '2026-12-11T10:00:00.000Z',
    ok: false,
    problems: [
      'Could not reach the emby server at http://emby:8096: fetch failed',
      "Sam's MediaPeer: answered HTTP 500",
      '2 saved copies not handed to Radarr or Sonarr yet; MediaPeer tries again.',
      'MediaPeer left 1 pointer file alone, such as Movies/Up (2009)/Up (2009).strm: something MediaPeer did not write is in the way.',
      'Link your media server with an admin login first.',
    ],
  });
});

test('titles count what the friend has that you lack: movies, distinct shows and episodes, and where they go when writing', () => {
  const view = buildView(source({ dryRun: plan, writeMode: { state: 'writing', movieLibraryId: 'm', tvLibraryId: 't' } }));
  assert.deepEqual(view.titles, { writing: true, movieLibraryId: 'm', tvLibraryId: 't', movies: 2, shows: 2, episodes: 4 });
});

test('with a test limit on writing, the page counts and lists only the titles written', () => {
  const writeMode = { state: 'writing' as const, movieLibraryId: 'm', tvLibraryId: 't', onlyKeys: ['movie:tmdb:14160', 'episode:tvdb:78490:1:1'] };
  assert.deepEqual(buildView(source({ dryRun: plan, writeMode })).titles, { writing: true, movieLibraryId: 'm', tvLibraryId: 't', movies: 1, shows: 1, episodes: 1 });
  const library = buildLibrary('Sam', shownPointers(plan, writeMode), friend, []);
  assert.deepEqual(library.movies.map((m) => m.key), ['movie:tmdb:14160']);
  assert.deepEqual(library.shows.map((s) => [s.key, s.seasons]), [['show:tvdb:78490', [{ season: 1, episodes: 1 }]]]);
});

test('saving counts only the copies MediaPeer still holds, one on its way out too, and passes the disk through', () => {
  const saves = [
    record('movie:tmdb:1', 'Movies/A (2001)/A (2001).mkv', '2026-12-01T00:00:00.000Z', { state: 'saved', bytes: 1000, savedAt: '2026-12-01T00:00:00.000Z' }),
    record('movie:tmdb:2', 'Movies/B (2002)/B (2002).mkv', '2026-12-02T00:00:00.000Z', { state: 'handed-over', bytes: 5000, savedAt: 'x', handedAt: 'y', arr: 'Radarr', path: '/movies/B' }),
    record('movie:tmdb:3', 'Movies/C (2003)/C (2003).mkv', '2026-12-03T00:00:00.000Z', { state: 'copying', bytes: 700, total: 900 }),
    record('movie:tmdb:4', 'Movies/D (2004)/D (2004).mkv', '2026-12-04T00:00:00.000Z', { state: 'removing', bytes: 3000, savedAt: 'x', mtimeMs: 1 }, ['hearted']),
  ];
  const view = buildView(source({ saves, folderSet: true, disk: { size: 4e12, free: 1e12 } }));
  assert.deepEqual(view.saving, { folderSet: true, settings: SETTINGS, usedBytes: 4000, disk: { size: 4e12, free: 1e12 }, roomBytes: 250e9 - 4000, stoppedBy: 'limit', typical: { movieBytes: 2000 } });
  assert.ok(!('disk' in buildView(source()).saving));
});

test('room left for copies is what both the storage limit and the minimum free space still allow, never below 0, and stoppedBy names the smaller', () => {
  const saved = [record('movie:tmdb:1', 'Movies/A (2001)/A (2001).mkv', '2026-12-01T00:00:00.000Z', { state: 'saved', bytes: 50e9, savedAt: 'x' })];
  const room = (free: number, settings: Partial<SaveSettings> = {}) => {
    const { roomBytes, stoppedBy } = buildView(source({ saves: saved, saveSettings: { ...SETTINGS, ...settings }, folderSet: true, disk: { size: 4e12, free } })).saving;
    return [roomBytes, stoppedBy];
  };
  // The disk keeps 15% of 4 TB, 600 GB, free; the limit is 250 GB, 50 GB of it used.
  assert.deepEqual(room(1e12), [200e9, 'limit'], 'the limit leaves less than the disk');
  assert.deepEqual(room(0.7e12), [100e9, 'floor'], 'the disk leaves less than the limit');
  assert.deepEqual(room(0.8e12), [200e9, 'limit'], 'both leave the same: the limit is named');
  assert.deepEqual(room(0.7e12, { limitBytes: null }), [100e9, 'unlimited-floor'], 'Unlimited: only the minimum free space');
  assert.deepEqual(room(2e12, { limitBytes: null }), [1.4e12, 'unlimited-floor']);
  assert.deepEqual(room(0.5e12), [0, 'floor'], 'the disk is already under its minimum free space');
  assert.deepEqual(room(1e12, { limitBytes: 20e9 }), [0, 'limit'], 'the limit was lowered below what is saved');
  const blind = buildView(source({ saves: saved, folderSet: true })).saving;
  assert.deepEqual([blind.roomBytes, blind.stoppedBy], [undefined, undefined], 'no room without a measured disk');
});

test("typical sizes are the median of the friend's movies and episodes whose size is known, each title once", () => {
  assert.deepEqual(buildView(source({ dryRun: plan })).saving.typical, { movieBytes: 2_500_000_000 }, "Up's size, from the friend's server");
  const onlyMonk = { state: 'writing' as const, movieLibraryId: 'm', tvLibraryId: 't', onlyKeys: ['movie:tmdb:949', 'episode:tvdb:78490:1:1'] };
  assert.equal(buildView(source({ dryRun: plan, writeMode: onlyMonk })).saving.typical, undefined, 'no size known for any title on the page');

  const saves = [
    record('movie:tmdb:14160', 'Movies/Up (2009)/Up (2009).mkv', 'x', { state: 'saved', bytes: 2_400_000_000, savedAt: 'x' }),
    record('movie:tmdb:603', 'Movies/The Matrix (1999)/The Matrix (1999).mkv', 'x', { state: 'handed-over', bytes: 1_600_000_000, savedAt: 'x', handedAt: 'y', arr: 'Radarr', path: '/movies/m' }),
    record('episode:tvdb:78490:1:1', 'x', 'x', { state: 'saved', bytes: 1_200_000_000, savedAt: 'x' }),
    record('episode:tvdb:78490:1:2', 'x', 'x', { state: 'copying', bytes: 10, total: 1_000_000_000 }),
    record('episode:tvdb:78490:2:1', 'x', 'x', { state: 'handed-over', bytes: 800_000_000, savedAt: 'x', handedAt: 'y', arr: 'Sonarr', path: '/tv/m' }),
    record('episode:tvdb:73739:1:1', 'x', 'x', { state: 'copying', bytes: 10 }),
    record('episode:tvdb:73739:1:2', 'x', 'x', { state: 'queued' }),
  ];
  assert.deepEqual(buildView(source({ dryRun: plan, saves })).saving.typical, { movieBytes: 2_000_000_000, episodeBytes: 1_000_000_000 }, "Up counts once, by its saved copy's size");
});

test('kept lists protected titles and saved copies once each, newest copy first, with the show, season and episode of an episode', () => {
  const protectedTitles = [
    { itemKey: 'movie:tmdb:14160', relPath: 'Movies/Up (2009) [tmdbid-14160]/Up (2009).strm', reasons: ['hearted' as const] },
    { itemKey: 'episode:tvdb:73739:1:1', relPath: 'TV/Lost (2004) [tvdbid-73739]/Season 01/Lost (2004) - S01E01.strm', reasons: ['watching' as const] },
    { itemKey: 'movie:tmdb:949', relPath: 'Movies/Heat (1995) [tmdbid-949]/Heat (1995).strm', reasons: ['hearted' as const, 'watching' as const] },
    { itemKey: 'episode:tvdb:73739:2:13', relPath: 'TV/Lost (2004) [tvdbid-73739]/Season 02/Lost (2004) - S02E13-E14.strm', reasons: ['watching' as const] },
  ];
  const saves = [
    record('movie:tmdb:14160', 'Movies/Up (2009) [tmdbid-14160]/Up (2009).mkv', '2026-12-01T00:00:00.000Z', { state: 'queued' }, ['hearted']),
    record('movie:tmdb:603', 'Movies/The Matrix (1999) [tmdbid-603]/The Matrix (1999).mkv', '2026-12-05T00:00:00.000Z', { state: 'saved', bytes: 9, savedAt: '2026-12-05T01:00:00.000Z' }),
  ];
  const forGood = { kind: 'forever', goesWhen: 'Yours to keep', release: 'yes' };
  const untilWatched = { kind: 'watching', goesWhen: 'Removed after you finish it, or after 30 days without playing', release: 'yes' };
  assert.deepEqual(buildView(source({ protectedTitles, saves })).kept, [
    { itemKey: 'movie:tmdb:603', title: 'The Matrix (1999)', reasons: [], ...forGood, copy: { state: 'saved', bytes: 9, savedAt: '2026-12-05T01:00:00.000Z' } },
    { itemKey: 'movie:tmdb:14160', title: 'Up (2009)', reasons: ['hearted'], kind: 'hearted', goesWhen: 'Removed when you un-heart it', copy: { state: 'queued' }, release: 'hearted' },
    { itemKey: 'movie:tmdb:949', title: 'Heat (1995)', reasons: ['hearted', 'watching'], kind: 'hearted', goesWhen: 'Removed when you un-heart it and finish it', copy: { state: 'none' }, release: 'hearted' },
    { itemKey: 'episode:tvdb:73739:1:1', title: 'Lost (2004) - S01E01', showKey: 'show:tvdb:73739', show: 'Lost (2004)', season: 1, episode: 1, reasons: ['watching'], ...untilWatched, copy: { state: 'none' } },
    { itemKey: 'episode:tvdb:73739:2:13', title: 'Lost (2004) - S02E13-E14', showKey: 'show:tvdb:73739', show: 'Lost (2004)', season: 2, episode: 13, reasons: ['watching'], ...untilWatched, copy: { state: 'none' } },
  ]);
});

test('each copy says what it is for and when it goes: saved by you, handed over, or kept because the friend lost it or its file changed is for good; a copy on its way out has no row', () => {
  const saved = (bytes: number) => ({ state: 'saved' as const, bytes, savedAt: 'x', mtimeMs: 1 });
  const saves: SaveRecord[] = [
    { ...record('movie:tmdb:1', 'Movies/A (2001)/A (2001).mkv', '2026-12-01T00:00:00.000Z', saved(1)), keptBecause: 'friend-lost' },
    { ...record('movie:tmdb:2', 'Movies/B (2002)/B (2002).mkv', '2026-12-02T00:00:00.000Z', saved(2)), keptBecause: 'file-changed' },
    record('movie:tmdb:3', 'Movies/C (2003)/C (2003).mkv', '2026-12-03T00:00:00.000Z', { state: 'handed-over', bytes: 3, savedAt: 'x', handedAt: 'y', arr: 'Radarr', path: '/movies/C' }, ['hearted']),
    record('movie:tmdb:4', 'Movies/D (2004)/D (2004).mkv', '2026-12-04T00:00:00.000Z', saved(4), ['watching']),
    record('movie:tmdb:5', 'Movies/E (2005)/E (2005).mkv', '2026-12-05T00:00:00.000Z', { state: 'removing', bytes: 5, savedAt: 'x', mtimeMs: 1 }),
  ];
  const paired = { state: 'paired' as const, peer: { name: 'sam', url: 'http://sam', outboundToken: 't', inboundTokenHash: 'h' } };
  const rows = buildView(source({ saves, pairing: paired })).kept.map((r) => [r.itemKey, r.kind, r.goesWhen, r.release]);
  assert.deepEqual(rows, [
    ['movie:tmdb:4', 'watching', 'Removed after you finish it, or after 30 days without playing', 'yes'],
    ['movie:tmdb:3', 'forever', 'Yours to keep', 'managed'],
    ['movie:tmdb:2', 'forever', 'Yours to keep: its file was changed outside MediaPeer', 'yes'],
    ['movie:tmdb:1', 'forever', 'Yours to keep: Sam no longer has it', 'yes'],
  ]);
  const library = buildLibrary('Sam', plan.pointers, friend, [record('movie:tmdb:14160', 'x', 'x', { state: 'removing', bytes: 5, savedAt: 'x', mtimeMs: 1 })]);
  assert.equal(library.movies.find((m) => m.key === 'movie:tmdb:14160')?.copy, 'none', 'the friend library shows it streaming again');
});

test("kept seasons are the friend's seasons now of each show in kept: episode files per season, specials left out", () => {
  const kept = (itemKey: string, relPath: string) => ({ itemKey, relPath, reasons: ['watching' as const] });
  const protectedTitles = [
    kept('episode:tvdb:78490:2:1', 'TV/Monk (2002) [tvdbid-78490]/Season 02/Monk (2002) - S02E01.strm'),
    kept('episode:tvdb:73739:1:1', 'TV/Lost (2004) [tvdbid-73739]/Season 01/Lost (2004) - S01E01.strm'),
    kept('episode:tvdb:121361:1:1', 'TV/Gone (2011) [tvdbid-121361]/Season 01/Gone (2011) - S01E01.strm'),
    kept('movie:tmdb:14160', 'Movies/Up (2009) [tmdbid-14160]/Up (2009).strm'),
  ];
  const catalog: Catalog = {
    ...friend,
    episodes: [
      ...friend.episodes,
      friendEpisode('Monk', 2002, '78490', 0, 1),
      { ...friendEpisode('Monk', 2002, '78490', 1, 2), itemId: 'second-version' },
      friendEpisode('Monk', 2002, '78490', 3, 1, { episodeEnd: 2 }),
      friendEpisode('Heat', 2010, '5', 1, 1),
    ],
  };
  assert.deepEqual(buildView(source({ protectedTitles, friendCatalog: catalog })).keptSeasons, {
    'show:tvdb:78490': [{ season: 1, episodes: 2 }, { season: 2, episodes: 1 }, { season: 3, episodes: 1 }],
    'show:tvdb:73739': [{ season: 1, episodes: 1 }],
  }, 'a show the friend no longer has has no key');
  assert.deepEqual(buildView(source({ protectedTitles })).keptSeasons, {}, 'no catalog yet');
});

test('asks shows the open and failed questions only, newest first', () => {
  const ask = (itemKey: string, askedAt: string, state: Partial<Ask>): Ask => ({ itemKey, title: itemKey, reasons: ['hearted'], askedAt, state: 'open', ...state }) as Ask;
  const asks = [
    ask('a', '2026-12-01T00:00:00.000Z', {}),
    ask('b', '2026-12-03T00:00:00.000Z', { state: 'failed', answeredAt: 'x', error: 'Radarr is not set up.' } as Partial<Ask>),
    ask('c', '2026-12-04T00:00:00.000Z', { state: 'no', answeredAt: 'x' } as Partial<Ask>),
    ask('d', '2026-12-02T00:00:00.000Z', {}),
  ];
  assert.deepEqual(buildView(source({ asks })).asks.map((a) => a.itemKey), ['b', 'd', 'a']);
});

test("the library lists the friend's titles you lack: movies with their details and copy, shows by season with the show's details", () => {
  const saves = [
    record('movie:tmdb:14160', 'x', 'x', { state: 'copying', bytes: 1 }),
    record('episode:tvdb:78490:2:1', 'x', 'x', { state: 'queued' }),
  ];
  const library = buildLibrary('Sam', shownPointers(plan, { state: 'dry-run' }), friend, saves);
  assert.equal(library.friend, 'Sam');
  assert.deepEqual(library.movies, [
    { key: 'movie:tmdb:949', title: 'Heat', year: 1995, added: '2020-01-01T00:00:00.000Z', copy: 'none' },
    { key: 'movie:tmdb:14160', title: 'Up', year: 2009, added: '2021-01-01T00:00:00.000Z', sizeBytes: 2_500_000_000, genres: ['Animation'], rating: 8.3, officialRating: 'PG', copy: 'copying' },
  ], 'the disc image waits: it has no pointer');
  const byKey = Object.fromEntries(library.shows.map((s) => [s.key, s]));
  assert.deepEqual(byKey['show:tvdb:78490'], {
    key: 'show:tvdb:78490',
    title: 'Monk',
    year: 2002,
    added: '2022-03-04T00:00:00.000Z',
    seasons: [{ season: 1, episodes: 2 }, { season: 2, episodes: 1 }],
    genres: ['Comedy', 'Crime'],
    rating: 7.9,
    officialRating: 'TV-PG',
    savedEpisodes: 1,
  });
  assert.deepEqual(byKey['show:tvdb:73739'], { key: 'show:tvdb:73739', title: 'Lost', year: 2004, added: '2020-01-01T00:00:00.000Z', seasons: [{ season: 1, episodes: 1 }], savedEpisodes: 0 }, 'no details from an older friend');
  assert.deepEqual(buildLibrary('Sam', shownPointers(undefined, { state: 'dry-run' }), undefined, []), { friend: 'Sam', movies: [], shows: [] });
});
