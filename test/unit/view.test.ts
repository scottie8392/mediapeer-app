import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Ask, Catalog, FriendId, SaveRecord, SaveSettings, Setup, SyncResult } from '../../src/domain.ts';
import { dryRun } from '../../src/plan.ts';
import { NOT_LINKED, NOT_PAIRED } from '../../src/sync.ts';
import { buildLibrary, buildView, shownPointers } from '../../src/view.ts';
import type { ViewSource } from '../../src/view.ts';
import { asFriend, friendEpisode, friendMovie } from '../fakes/friend.ts';

const SETTINGS = { enabled: true, mode: 'save', limitBytes: 250e9, freeFloor: 0.15, handoff: true, fillGaps: false, save4k: false } as const;
const SAM = asFriend({ name: 'Sam', url: 'http://sam:8788', outboundToken: 'x', inboundTokenHash: 'y' });
const RILEY = asFriend({ id: '5a000002', name: 'Riley', url: 'http://riley:8788', outboundToken: 'x', inboundTokenHash: 'z' });
const LINKED: Setup = { state: 'linked', kind: 'emby', url: 'http://emby:8096', serviceUser: { id: 'u', name: 'mediapeer', token: 't' }, sharedLibraryIds: ['3'], apiKey: 'k' };

function source(extra: Partial<ViewSource> = {}): ViewSource {
  return {
    name: 'Alex',
    setup: { state: 'needs-server' },
    friends: [],
    invites: [],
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

const NONE = { movies: 0, shows: 0, episodes: 0 };
const sync = (extra: Partial<SyncResult> = {}): SyncResult => ({ at: '2026-12-11T10:00:00.000Z', own: { ok: true }, friends: { [SAM.id]: { ok: true } }, friend: { ok: true }, ...extra });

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
const plan = dryRun(own, [{ id: '5a000001' as FriendId, catalog: friend }], { playBase: 'http://alex:8788' });

const record = (itemKey: string, relPath: string, createdAt: string, status: SaveRecord['status'], reasons: SaveRecord['reasons'] = []): SaveRecord => ({
  itemKey,
  relPath,
  reasons,
  by: reasons.length > 0 ? 'protected' : 'manual',
  createdAt,
  status,
});

test('before setup the view says what is missing and nothing more', () => {
  const view = buildView(source({ lastSync: sync({ own: { ok: false, error: NOT_LINKED }, friends: {}, friend: { ok: false, error: NOT_PAIRED } }) }));
  assert.deepEqual(view.me, { name: 'Alex' });
  assert.deepEqual(view.server, { state: 'needs-server' });
  assert.deepEqual([view.friends, view.invite], [[], null]);
  assert.ok(!('friend' in view), 'the page reads friends and invite');
  assert.deepEqual(view.lastSync, { at: '2026-12-11T10:00:00.000Z', ok: true, problems: [] }, 'not linked and not paired are states, not problems');
  assert.deepEqual(view.titles, { writing: false, movies: 0, shows: 0, episodes: 0 });
  assert.deepEqual([view.kept, view.asks], [[], []]);
  assert.equal(buildView(source()).lastSync, null);
});

test('the server shows without its secrets; the newest code out shows only when it expires', () => {
  const invites = [{ secretHash: 'h', expiresAt: '2026-12-12T00:00:00.000Z' }, { secretHash: 'h2', expiresAt: '2026-12-11T00:00:00.000Z' }];
  const view = buildView(source({ setup: LINKED, invites }));
  assert.deepEqual(view.server, { state: 'linked', kind: 'emby', url: 'http://emby:8096', sharedLibraryIds: ['3'] });
  assert.deepEqual(view.invite, { expiresAt: '2026-12-12T00:00:00.000Z' });
  assert.doesNotMatch(JSON.stringify(view), /"t"|"k"|"h"|token|apiKey|secret/);
  assert.deepEqual(buildView(source({ friends: [SAM], invites })).invite, { expiresAt: '2026-12-12T00:00:00.000Z' }, 'with a friend, a code out is for the next one');
});

test('each friend is online after a sync that reached them, offline after one that did not, unknown before any', () => {
  const view = (lastSync?: SyncResult) => buildView(source({ friends: [SAM, RILEY], lastSync }));
  const offline = { ok: false as const, error: "Riley's MediaPeer: offline or unreachable" };
  assert.deepEqual(view(sync({ friends: { [SAM.id]: { ok: true }, [RILEY.id]: offline } })).friends, [
    { id: SAM.id, name: 'Sam', online: true, titles: NONE, member: false },
    { id: RILEY.id, name: 'Riley', online: false, titles: NONE, member: false },
  ]);
  assert.deepEqual(view(sync()).friends.map((f) => f.online), [true, null], 'Riley was connected after the last sync');
  assert.deepEqual(view(undefined).friends.map((f) => f.online), [null, null]);
});

// Sam has Up, Heat and two episodes of Monk; Riley has Heat, one of those episodes of Monk, and Lost.
const samCatalog: Catalog = { ...friend, movies: friend.movies.slice(0, 2), episodes: friend.episodes.slice(0, 2), shows: [] };
const rileyCatalog: Catalog = { ...friend, movies: [friendMovie('Heat', 1995, '949')], episodes: [friendEpisode('Monk', 2002, '78490', 1, 2), friendEpisode('Lost', 2004, '73739', 1, 1)], shows: friend.shows };
const both = dryRun(own, [{ id: SAM.id, catalog: samCatalog }, { id: RILEY.id, catalog: rileyCatalog }], { playBase: 'http://alex:8788' });

test("each friend counts the titles only they give: what goes when they go", () => {
  const view = buildView(source({ friends: [SAM, RILEY], dryRun: both }));
  assert.deepEqual(view.friends.map((f) => [f.name, f.titles]), [
    ['Sam', { movies: 1, shows: 1, episodes: 1 }],
    ['Riley', { movies: 0, shows: 1, episodes: 1 }],
  ], 'Up and Monk 1x1 are only Sam\'s, Lost only Riley\'s; Heat and Monk 1x2 are both\'s');
  assert.deepEqual(view.titles, { writing: false, movies: 2, shows: 2, episodes: 3 }, 'a title both have is counted once');
});

test('the library is every friend\'s titles in one list, each from the friends that have it, in the order they connected', () => {
  const library = buildLibrary([SAM, RILEY], both.pointers, [samCatalog, rileyCatalog], []);
  assert.deepEqual(library.friends, [{ id: SAM.id, name: 'Sam' }, { id: RILEY.id, name: 'Riley' }], 'names and ids only');
  assert.deepEqual(library.movies.map((m) => [m.title, m.from]).sort(), [['Heat', [SAM.id, RILEY.id]], ['Up', [SAM.id]]]);
  assert.deepEqual(library.shows.map((s) => [s.title, s.from, s.seasons]).sort(), [
    ['Lost', [RILEY.id], [{ season: 1, episodes: 1 }]],
    ['Monk', [SAM.id, RILEY.id], [{ season: 1, episodes: 2 }]],
  ], "a show is from each friend that has any of its episodes, and lists each episode once");
  const rileyFirst = dryRun(own, [{ id: RILEY.id, catalog: rileyCatalog }, { id: SAM.id, catalog: samCatalog }], { playBase: 'http://alex:8788' });
  assert.deepEqual(buildLibrary([RILEY, SAM], rileyFirst.pointers, [rileyCatalog, samCatalog], []).shows.find((s) => s.title === 'Monk')?.from, [RILEY.id, SAM.id], 'in the order they connected, whoever had the first episode');
});

test('a sync that went wrong anywhere lists each problem as a sentence', () => {
  const view = buildView(
    source({
      lastSync: sync({
        own: { ok: false, error: 'Could not reach the emby server at http://emby:8096: fetch failed' },
        friends: { [SAM.id]: { ok: false, error: "Sam's MediaPeer: answered HTTP 500" }, [RILEY.id]: { ok: true } },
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
  const library = buildLibrary([SAM], shownPointers(plan, writeMode), [friend], []);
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
  const rows = buildView(source({ saves, friends: [{ ...SAM, name: 'sam' }] })).kept.map((r) => [r.itemKey, r.kind, r.goesWhen, r.release]);
  const lost = (friends: typeof SAM[]) => buildView(source({ saves, friends })).kept.find((r) => r.itemKey === 'movie:tmdb:1')?.goesWhen;
  assert.equal(lost([SAM, RILEY]), 'Yours to keep: your friends no longer have it', 'kept because no friend has it: with several, none is named');
  assert.equal(lost([]), 'Yours to keep: your friend no longer has it', 'every friend removed since');
  assert.deepEqual(rows, [
    ['movie:tmdb:4', 'watching', 'Removed after you finish it, or after 30 days without playing', 'yes'],
    ['movie:tmdb:3', 'forever', 'Yours to keep', 'managed'],
    ['movie:tmdb:2', 'forever', 'Yours to keep: its file was changed outside MediaPeer', 'yes'],
    ['movie:tmdb:1', 'forever', 'Yours to keep: Sam no longer has it', 'yes'],
  ]);
  const library = buildLibrary([SAM], plan.pointers, [friend], [record('movie:tmdb:14160', 'x', 'x', { state: 'removing', bytes: 5, savedAt: 'x', mtimeMs: 1 })]);
  assert.equal(library.movies.find((m) => m.key === 'movie:tmdb:14160')?.copy, 'none', 'the friend library shows it streaming again');
});

test("a copy under way shows the bytes and speed the saver holds, and the copies under way add up per show and in all", () => {
  const lost = (e: number) => `episode:tvdb:73739:1:${e}`;
  const path = (e: number) => `TV/Lost (2004) [tvdbid-73739]/Season 01/Lost (2004) - S01E0${e}.mkv`;
  const saves = [
    record(lost(1), path(1), '2026-12-10T01:00:00.000Z', { state: 'saved', bytes: 1e9, savedAt: '2026-12-10T02:00:00.000Z' }, ['watching']),
    record(lost(2), path(2), '2026-12-10T01:00:01.000Z', { state: 'copying', bytes: 0, total: 1e9 }, ['watching']),
    record(lost(3), path(3), '2026-12-10T01:00:02.000Z', { state: 'queued' }, ['watching']),
    record('movie:tmdb:949', 'Movies/Heat (1995) [tmdbid-949]/Heat (1995).mkv', '2026-12-10T01:00:03.000Z', { state: 'queued' }, ['hearted']),
  ];
  const copies = { copying: { itemKey: lost(2), bytes: 4e8, total: 1e9, bytesPerSec: 2e7 }, landed: [{ itemKey: lost(1), bytes: 1e9 }] };
  const view = buildView(source({ saves, copies }));
  assert.deepEqual(view.kept.find((r) => r.itemKey === lost(2))!.copy, { state: 'copying', bytes: 4e8, total: 1e9, bytesPerSec: 2e7 }, "the saver's bytes, not the record's last checkpoint");
  assert.deepEqual(view.copyRun, {
    shows: { 'show:tvdb:73739': { copies: 3, landed: 1, bytes: 1.4e9, total: 3e9, estimated: true, bytesPerSec: 2e7 } },
    all: { copies: 4, landed: 1, bytes: 1.4e9, estimated: true, bytesPerSec: 2e7 },
  }, 'the episode waiting counts a typical episode; no movie size is known yet, so the whole has no total');

  const before = buildView(source({ saves }));
  assert.deepEqual(before.kept.find((r) => r.itemKey === lost(2))!.copy, { state: 'copying', bytes: 0, total: 1e9 }, 'with nothing from the saver, the record as it is');
  assert.deepEqual(before.copyRun?.shows, { 'show:tvdb:73739': { copies: 2, landed: 0, bytes: 0, total: 2e9, estimated: true } }, 'a record copying is under way, as of its checkpoint, with no speed');
  assert.equal(buildView(source({ saves: saves.slice(0, 1) })).copyRun, null, 'nothing copying and nothing landed: no run');
  assert.deepEqual(buildView(source({ saves: saves.slice(0, 1), copies: { landed: [{ itemKey: lost(1), bytes: 1e9 }] } })).copyRun?.all, { copies: 1, landed: 1, bytes: 1e9, total: 1e9, estimated: false }, 'between two copies the run still counts what landed');
});

test("a kept show's other episodes say what each is: streaming from which friends, your own, or missing between episodes someone has", () => {
  const monk = (season: number, episode: number, extra = {}) => friendEpisode('Monk', 2002, '78490', season, episode, extra);
  const sam: Catalog = { ...friend, episodes: [monk(0, 1), monk(1, 1), monk(1, 2), monk(1, 4), monk(1, 6), monk(2, 1, { episodeEnd: 2 }), friendEpisode('Lost', 2004, '73739', 1, 1)] };
  const riley: Catalog = { ...friend, episodes: [monk(1, 1), monk(1, 5)] };
  const mine: Catalog = { ...own, episodes: [monk(0, 2), monk(1, 6)] };
  const pointers = dryRun(mine, [{ id: SAM.id, catalog: sam }, { id: RILEY.id, catalog: riley }], { playBase: 'http://alex:8788' });
  const protectedTitles = [{ itemKey: 'episode:tvdb:78490:1:2', relPath: 'TV/Monk (2002) [tvdbid-78490]/Season 01/Monk (2002) - S01E02.strm', reasons: ['watching' as const] }];
  const saves = [record('episode:tvdb:78490:1:7', 'TV/Monk (2002) [tvdbid-78490]/Season 01/Monk (2002) - S01E07.mkv', '2026-12-01T00:00:00.000Z', { state: 'saved', bytes: 1e9, savedAt: '2026-12-01T01:00:00.000Z' })];
  const view = buildView(source({ friends: [SAM, RILEY], dryRun: pointers, own: mine, protectedTitles, saves }));
  assert.deepEqual(view.otherEpisodes, {
    'show:tvdb:78490': [
      { state: 'streams', from: [SAM.id, RILEY.id], season: 1, episode: 1 },
      { state: 'missing', itemKey: 'episode:tvdb:78490:1:3', season: 1, episode: 3 },
      { state: 'streams', from: [SAM.id], season: 1, episode: 4 },
      { state: 'streams', from: [RILEY.id], season: 1, episode: 5 },
      { state: 'yours', season: 1, episode: 6 },
      { state: 'streams', from: [SAM.id], season: 2, episode: 1, episodeEnd: 2 },
    ],
  }, 'the kept E02 and E07 count as there; nothing after E07 is called missing; specials and shows with nothing kept are left out');

  const writing = { state: 'writing' as const, movieLibraryId: 'm', tvLibraryId: 't', onlyKeys: ['episode:tvdb:78490:1:1'] };
  assert.deepEqual(buildView(source({ dryRun: pointers, own: mine, protectedTitles, saves, writeMode: writing })).otherEpisodes['show:tvdb:78490']!.map((e) => `${e.season}:${e.episode} ${e.state}`), ['1:1 streams', '1:3 missing', '1:4 missing', '1:5 missing', '1:6 yours'], 'with a test limit on writing, only the listed pointers stream');
  assert.deepEqual(buildView(source({ protectedTitles })).otherEpisodes, { 'show:tvdb:78490': [] }, 'no plan yet: nothing can be called missing');
  const played = buildView(source({ friends: [SAM, RILEY], dryRun: pointers, own: mine, protectedTitles, saves, played: ['episode:tvdb:78490:1:4'] })).otherEpisodes['show:tvdb:78490']!;
  assert.deepEqual(played.find((e) => e.episode === 4), { state: 'streams', from: [SAM.id], played: true, season: 1, episode: 4 }, 'a played episode of a show being watched streams, and says it was played');
  assert.equal(played.filter((e) => 'played' in e).length, 1);
});

test('Recently removed: newest first, with the friends each streams from now; one kept again has no row, and a kept show lists its own with why', () => {
  const monk = (season: number, episode: number) => friendEpisode('Monk', 2002, '78490', season, episode);
  const sam: Catalog = { ...friend, episodes: [monk(1, 1), monk(1, 2), monk(1, 4)] };
  const mine: Catalog = { ...own, episodes: [monk(1, 3)] };
  const pointers = dryRun(mine, [{ id: SAM.id, catalog: sam }], { playBase: 'http://alex:8788' });
  const path = (e: number) => `TV/Monk (2002) [tvdbid-78490]/Season 01/Monk (2002) - S01E0${e}.mkv`;
  const gone = (itemKey: string, relPath: string, why: 'watched' | 'unplayed' | 'stream-instead' | 'unhearted', removedAt: string) => ({ itemKey, relPath, why, removedAt });
  const removed = [
    gone('episode:tvdb:78490:1:1', path(1), 'watched', '2026-12-10T00:00:00.000Z'),
    gone('episode:tvdb:78490:1:2', path(2), 'unplayed', '2026-12-09T00:00:00.000Z'),
    gone('episode:tvdb:78490:1:3', path(3), 'stream-instead', '2026-12-12T00:00:00.000Z'),
    gone('movie:tmdb:949', 'Movies/Heat (1995) [tmdbid-949]/Heat (1995).mkv', 'unhearted', '2026-12-11T00:00:00.000Z'),
  ];
  const protectedTitles = [{ itemKey: 'episode:tvdb:78490:1:2', relPath: 'TV/Monk (2002) [tvdbid-78490]/Season 01/Monk (2002) - S01E02.strm', reasons: ['watching' as const] }];
  const view = buildView(source({ friends: [SAM], dryRun: pointers, own: mine, protectedTitles, removed }));
  assert.deepEqual(view.removed.map((r) => [r.title, r.why, r.from, r.showKey, r.season, r.episode]), [
    ['Monk (2002) - S01E03', 'stream-instead', [], 'show:tvdb:78490', 1, 3],
    ['Heat (1995)', 'unhearted', [SAM.id], undefined, undefined, undefined],
    ['Monk (2002) - S01E01', 'watched', [SAM.id], 'show:tvdb:78490', 1, 1],
  ], 'S01E02 is kept again: no row');
  assert.deepEqual(view.otherEpisodes['show:tvdb:78490'], [
    { state: 'removed', why: 'watched', removedAt: '2026-12-10T00:00:00.000Z', from: [SAM.id], season: 1, episode: 1 },
    { state: 'removed', why: 'stream-instead', removedAt: '2026-12-12T00:00:00.000Z', from: [], season: 1, episode: 3 },
    { state: 'streams', from: [SAM.id], season: 1, episode: 4 },
  ], 'a copy just removed beats the catalog that still lists it as yours, until the next sync');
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
  const library = buildLibrary([SAM], shownPointers(plan, { state: 'dry-run' }), [friend], saves);
  assert.deepEqual(library.friends, [{ id: SAM.id, name: 'Sam' }]);
  assert.deepEqual(library.movies, [
    { key: 'movie:tmdb:949', title: 'Heat', year: 1995, added: '2020-01-01T00:00:00.000Z', copy: 'none', from: [SAM.id] },
    { key: 'movie:tmdb:14160', title: 'Up', year: 2009, added: '2021-01-01T00:00:00.000Z', sizeBytes: 2_500_000_000, genres: ['Animation'], rating: 8.3, officialRating: 'PG', copy: 'copying', from: [SAM.id] },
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
    from: [SAM.id],
  });
  assert.deepEqual(byKey['show:tvdb:73739'], { key: 'show:tvdb:73739', title: 'Lost', year: 2004, added: '2020-01-01T00:00:00.000Z', seasons: [{ season: 1, episodes: 1 }], savedEpisodes: 0, from: [SAM.id] }, 'no details from an older friend');
  assert.deepEqual(buildLibrary([SAM], shownPointers(undefined, { state: 'dry-run' }), [], []), { friends: [{ id: SAM.id, name: 'Sam' }], movies: [], shows: [] });
});
