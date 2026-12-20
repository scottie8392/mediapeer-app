import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Episode, Movie, Quality } from '../../src/domain.ts';
import type { Catalog } from '../../src/domain.ts';
import { applyBar, RECENT_FROM, WAITING, barFormat, compareCopies, releaseGroup, verdict } from '../../src/quality.ts';

// The quality bar (src/quality.ts): which copies fail TRaSH's unwanted formats or the bit rate floor, and which win.

const GB = 1e9;
const movie = (quality: Quality, sizeBytes?: number, extra: Partial<Movie> = {}): Movie => ({
  kind: 'movie',
  itemId: 'm1',
  title: 'Film',
  year: 2026,
  ids: { tmdb: '1' },
  dateAdded: '2026-01-01T00:00:00.000Z',
  isDisc: false,
  quality,
  ...(sizeBytes !== undefined && { sizeBytes }),
  ...extra,
});
const episode = (quality: Quality, sizeBytes?: number): Episode => ({
  kind: 'episode',
  itemId: 'e1',
  series: { title: 'Show', ids: { tvdb: '1' } },
  season: 1,
  episode: 1,
  dateAdded: '2026-01-01T00:00:00.000Z',
  isDisc: false,
  quality,
  ...(sizeBytes !== undefined && { sizeBytes }),
});

// The copy that started it (2026-12-19): 1080p HEVC, no HDR, 3.4 Mbps, 3.3 GB for 129 minutes.
const DIGGER = 'Digger.2026.REPACK.1080p.WEBRip.HEVC.10bit.AAC5.1-LuCYs';

test('the re-encoded x265 copy fails by its name, with the TRaSH rule that catches it', () => {
  assert.deepEqual(verdict(movie({ release: DIGGER, width: 1920, height: 1080, codec: 'hevc', hdr: false, videoKbps: 3_400, minutes: 129 }, 3.3 * GB)), {
    pass: false,
    rule: 'x265 (HD)',
    why: WAITING,
  });
});

test('the same copy renamed fails by what the server measured', () => {
  const v = verdict(movie({ release: 'Digger (2026)', width: 1920, height: 1040, codec: 'hevc', hdr: false, minutes: 129 }, 3.3 * GB));
  assert.deepEqual(v, { pass: false, rule: 'x265 (HD)', why: WAITING });
});

test('x265 in 4K, or in HD with HDR, passes', () => {
  assert.equal(verdict(movie({ release: 'Film.2026.2160p.WEB-DL.DDP5.1.HDR.H.265-GROUP', codec: 'hevc', hdr: true })).pass, true);
  assert.equal(verdict(movie({ release: 'Film.2026.1080p.WEB-DL.HEVC-GROUP', codec: 'hevc', hdr: true, width: 1920, height: 1080 })).pass, true);
  assert.equal(verdict(movie({ release: 'Film (2026)', codec: 'hevc', hdr: false, width: 3840, height: 2160 })).pass, true);
});

test('good copies pass: a Blu-ray encode, a WEB-DL, a copy the server knows nothing about', () => {
  assert.equal(verdict(movie({ release: 'Heat.1995.1080p.BluRay.x264-GROUP', codec: 'h264', width: 1920, height: 800, videoKbps: 9_000 })).pass, true);
  assert.equal(verdict(episode({ release: 'Show.S01E01.1080p.AMZN.WEB-DL.DDP5.1.H.264-GROUP', codec: 'h264', height: 1080, videoKbps: 4_000 })).pass, true);
  assert.equal(verdict(movie({})).pass, true);
});

test('old and SD copies pass, however small: a DVD rip of an old show has no floor', () => {
  assert.equal(verdict(episode({ release: 'Old.Show.S03E04.DVDRip.XviD-GROUP', codec: 'mpeg4', width: 640, height: 480, videoKbps: 700, minutes: 25 })).pass, true);
  assert.equal(verdict(episode({ release: 'Old Show - S03E04', codec: 'mpeg2video', width: 720, height: 576, minutes: 25 }, 0.2 * GB)).pass, true);
});

test('TRaSH LQ groups and 3D fail, with a plain reason; an upscale passes, as classic TV broadcast in HD does', () => {
  assert.deepEqual(verdict(movie({ release: 'Film (2026) [1080p] [WEBRip] [YTS.MX]' })), { pass: false, rule: 'LQ', why: 'From a low-quality release group' });
  assert.equal(verdict(episode({ release: 'Doctor.Who.1963.S01E01.720p.HDTV.Upscaled.x264-GROUP', codec: 'h264', height: 720, videoKbps: 2_000 })).pass, true);
  assert.equal(verdict(movie({ release: 'Film.2026.1080p.HDR.WEB-DL.x265-GROUP' })).pass, true, 'HDR in the name passes the bar');
  assert.equal(barFormat('radarr', { release: 'Film.2026.1080p.HDR.WEB-DL.x265-GROUP' }), undefined, 'and the count of reduced-quality copies leaves it out too');
  assert.equal(barFormat('radarr', { release: 'Film (2026)', codec: 'hevc', hdr: true, height: 1080 }), undefined, 'HDR measured, not named');
  assert.equal(barFormat('radarr', { release: DIGGER }), 'x265 (HD)');
  assert.equal(barFormat('sonarr', { release: 'Old.Show.S03E04.DVDRip.XviD-GROUP', height: 480 }), undefined);
  assert.equal(barFormat('radarr', { release: 'New.Movie.2022.DVDRip.x265-GRP', height: 480 }), undefined, 'an SD x265 copy passes: x265 (HD) is held to 720p and 1080p');
  assert.equal(barFormat('radarr', { release: 'New.Movie.2022.480p.WEBRip.x265-GRP' }), undefined, 'SD by its name');
  assert.equal(verdict(movie({ release: 'New.Movie.2022.DVDRip.x265-GRP', codec: 'hevc', hdr: false, width: 720, height: 480 })).pass, true);
  assert.equal(barFormat('radarr', { release: 'New.Movie.2022.WEBRip.x265-GRP' }), 'x265 (HD)', 'resolution not known: TRaSH\'s rule as it is');
  assert.equal(verdict(movie({ release: 'Film.2026.1080p.3D.HSBS.BluRay.x264-GROUP' })).pass, false);
  assert.equal(verdict(episode({ release: 'Show.S01E01.720p.HDTV.x265-MeGusta' })).pass, false);
});

test('the floor fails a starved HD copy and nothing above it', () => {
  assert.deepEqual(verdict(movie({ release: 'Film (2026)', codec: 'h264', height: 1080, videoKbps: 1_100 })), { pass: false, rule: 'Bit rate floor', why: 'Too compressed: 1.1 Mbps at 1080p' });
  assert.equal(verdict(movie({ release: 'Film (2026)', codec: 'h264', height: 1080, videoKbps: 2_000 })).pass, true);
  // From the size and running time when the server gave no bit rate: 0.6 GB for 120 minutes is 0.7 Mbps.
  assert.equal(verdict(movie({ release: 'Film (2026)', height: 1080, minutes: 120 }, 0.6 * GB)).pass, false);
  assert.equal(verdict(movie({ release: 'Film (2026)', height: 1080, minutes: 120 }, 4 * GB)).pass, true);
});

test('a release group is read the way Radarr reads it', () => {
  assert.equal(releaseGroup(DIGGER), 'LuCYs');
  assert.equal(releaseGroup('Film.2026.1080p.WEB-DL'), undefined);
  assert.equal(releaseGroup('Film (2026) Bluray-1080p'), undefined);
  assert.equal(releaseGroup('Film (2026) [1080p] [YTS.MX]'), 'YTS.MX');
});

test('best copy: a straight download over a re-encode, then resolution, then bit rate; shared anyway goes last', () => {
  const webdl = movie({ release: 'Film.2026.1080p.WEB-DL.H.264-A', height: 1080, videoKbps: 6_000 });
  const webrip = movie({ release: 'Film.2026.1080p.WEBRip.x264-B', height: 1080, videoKbps: 9_000 });
  const uhd = movie({ release: 'Film.2026.2160p.WEB-DL.HDR.H.265-C', height: 2160, videoKbps: 15_000 });
  const thin = movie({ release: 'Film.2026.1080p.WEB-DL.H.264-D', height: 1080, videoKbps: 3_000 });
  const anyway = movie({ release: 'Film.2026.2160p.BluRay.REMUX-E', height: 2160, videoKbps: 50_000 }, undefined, { sharedAnyway: true });
  const best = [webrip, thin, anyway, webdl, uhd].sort(compareCopies);
  assert.deepEqual(best, [uhd, webdl, thin, webrip, anyway]);
  assert.equal(compareCopies(webdl, { ...webdl }), 0);
});

test('anime and animation keep x265: TRaSH takes it as good there', () => {
  const anime = { release: 'Show.S01E01.1080p.BluRay.x265.10bit-GROUP', codec: 'hevc', hdr: false, height: 1080, released: '2026-06-01' };
  assert.equal(verdict(episode(anime), { anime: true }).pass, true);
  assert.equal(verdict(episode(anime)).pass, false);
  const catalog: Catalog = {
    server: { kind: 'jellyfin', name: 's', version: '12' },
    takenAt: '2026-12-19T00:00:00.000Z',
    movies: [movie({ release: DIGGER }, undefined, { genres: ['Animation', 'Family'] }), movie({ release: DIGGER }, undefined, { itemId: 'm2', ids: { tmdb: '2' } })],
    episodes: [episode(anime)],
    shows: [{ itemId: 's1', title: 'Show', ids: { tvdb: '1' }, genres: ['Anime'] }],
  };
  const { shared, hidden } = applyBar(catalog, new Set());
  assert.deepEqual(shared.movies.map((m) => m.itemId), ['m1']);
  assert.equal(shared.episodes.length, 1);
  assert.deepEqual(hidden.map((h) => h.key), ['movie:tmdb:2']);
});

test('the bar hides a copy from friends unless its owner shares it anyway, and lists both for the owner', () => {
  const catalog: Catalog = { server: { kind: 'emby', name: 's', version: '4' }, takenAt: '2026-12-19T00:00:00.000Z', movies: [movie({ release: DIGGER })], episodes: [] };
  const hiddenOnly = applyBar(catalog, new Set());
  assert.deepEqual(hiddenOnly.shared.movies, []);
  assert.deepEqual(hiddenOnly.hidden, [{ key: 'movie:tmdb:1', title: 'Film (2026)', rule: 'x265 (HD)', why: WAITING }]);
  const anyway = applyBar(catalog, new Set(['movie:tmdb:1']));
  assert.equal(anyway.shared.movies[0]!.sharedAnyway, true);
  assert.equal(anyway.hidden[0]!.sharedAnyway, true);
});

test('a friend on an older MediaPeer that sends a copy below the bar: no pointer, unless shared anyway', async () => {
  const { dryRun } = await import('../../src/plan.ts');
  const own: Catalog = { server: { kind: 'emby', name: 'own', version: '4' }, takenAt: '2026-12-19T00:00:00.000Z', movies: [], episodes: [] };
  const theirs = (sharedAnyway: boolean): Catalog => ({ ...own, movies: [movie({ release: DIGGER }, undefined, sharedAnyway ? { sharedAnyway: true } : {})] });
  const plan = (c: Catalog) => dryRun(own, [{ id: 'a1a1a1a1' as never, catalog: c }], { playBase: 'http://x' });
  assert.deepEqual(plan(theirs(false)).skipped.map((s) => s.reason), ['below-bar']);
  assert.equal(plan(theirs(false)).counts.skipped['below-bar'], 1);
  assert.equal(plan(theirs(true)).pointers.length, 1);
});

test("a friend sees which of a member's titles were not shared, and whose copy they get instead", async () => {
  const { parseCatalog } = await import('../../src/peerClient.ts');
  const { dryRun } = await import('../../src/plan.ts');
  const { notShared } = await import('../../src/quality.ts');
  const empty: Catalog = { server: { kind: 'emby', name: 's', version: '4' }, takenAt: '2026-12-19T00:00:00.000Z', movies: [], episodes: [] };
  const fromAlex = parseCatalog({
    ...empty,
    belowBar: [
      { key: 'movie:tmdb:1', title: 'Film (2026)', why: 'Re-encoded in x265 at HD' },
      { key: 'movie:tmdb:9', title: 'Other (2020)', why: 'A raw disc copy that does not play' },
      { key: 'nonsense', title: 'x', why: 'y' },
    ],
  });
  assert.equal(fromAlex.belowBar!.length, 2, 'a malformed entry is dropped');
  const fromSam: Catalog = { ...empty, movies: [movie({ release: 'Film.2026.1080p.WEB-DL.H.264-GROUP' })] };
  const [alex, sam] = [{ id: 'a1a1a1a1' as never, name: 'alex' }, { id: 'b2b2b2b2' as never, name: 'sam' }];
  const plan = dryRun(empty, [{ id: alex.id, catalog: fromAlex }, { id: sam.id, catalog: fromSam }], { playBase: 'http://x' });
  assert.deepEqual(notShared([{ ...alex, catalog: fromAlex }, { ...sam, catalog: fromSam }], plan), [
    {
      friend: alex.id,
      name: 'alex',
      titles: [
        { key: 'movie:tmdb:1', title: 'Film (2026)', why: 'Re-encoded in x265 at HD', instead: 'sam' },
        { key: 'movie:tmdb:9', title: 'Other (2020)', why: 'A raw disc copy that does not play' },
      ],
    },
  ]);
});

test('an old SD show from DVD, with no group in its name, passes', () => {
  assert.equal(verdict(episode({ release: 'Doctor Who (1963) - S01E01 - An Unearthly Child', codec: 'mpeg2video', width: 720, height: 480, videoKbps: 900, minutes: 25 })).pass, true);
});

test('best copy wins: of three friends with one title, plays and saves ask the best copy first, and the report names it', async () => {
  const { dryRun } = await import('../../src/plan.ts');
  const { friendsFor } = await import('../../src/sources.ts');
  const { duplicates } = await import('../../src/duplicates.ts');
  const { asFriend } = await import('../fakes/friend.ts');
  const empty: Catalog = { server: { kind: 'emby', name: 's', version: '4' }, takenAt: '2026-12-19T00:00:00.000Z', movies: [], episodes: [] };
  const copy = (itemId: string, quality: Quality, extra: Partial<Movie> = {}) => ({ ...empty, movies: [movie(quality, undefined, { itemId, ...extra })] });
  const [sam, alex, riley] = ['sam', 'alex', 'riley'].map((name, i) => asFriend({ id: `5a00000${i + 1}`, name, url: `http://127.0.0.1:${i + 1}`, outboundToken: 'x', inboundTokenHash: '00' }));
  const catalogs = [
    { id: sam!.id, catalog: copy('s1', { release: 'Film.2026.1080p.WEBRip.x264-A', height: 1080, videoKbps: 5_000 }) },
    { id: alex!.id, catalog: copy('a1', { release: 'Film.2026.2160p.WEB-DL.DV.H.265-B', height: 2160, codec: 'hevc', hdr: true, videoKbps: 16_000 }) },
    { id: riley!.id, catalog: copy('r1', { release: 'Film.2026.2160p.BluRay.REMUX-C', height: 2160, videoKbps: 60_000 }, { sharedAnyway: true }) },
  ];
  const plan = dryRun(empty, catalogs, { playBase: 'http://x' });
  assert.equal(plan.pointers.length, 1);
  assert.deepEqual(plan.pointers[0]!.sources.map((s) => s.friend), [alex!.id, sam!.id, riley!.id], 'the 4K WEB-DL, then the WEBRip, then the copy shared anyway');
  assert.equal(plan.pointers[0]!.item.itemId, 'a1');
  assert.match(plan.pointers[0]!.relPath, /^Movies\/Film \(2026\)/, 'the path stays where the first friend put it');
  const store = { get: (k: string) => ({ friends: [sam, alex, riley], dryRun: plan, lastSync: undefined })[k as 'friends'] } as never;
  assert.deepEqual(friendsFor(store, plan.pointers[0]!.itemKey).map((a) => a.friend.name), ['alex', 'sam', 'riley']);
  const report = duplicates(undefined, catalogs.map((c, i) => ({ ...c, name: ['sam', 'alex', 'riley'][i]! })));
  assert.equal(report.biggest[0]!.best, alex!.id);
});

test(`an x265 re-encode at HD of a title from ${RECENT_FROM} on waits for a better copy; an older one is shared, tagged Lower quality`, () => {
  const x265 = (release: string, released?: string) => ({ release, codec: 'hevc', hdr: false, height: 1080, ...(released && { released }) });
  assert.deepEqual(verdict(movie(x265(DIGGER))), { pass: false, rule: 'x265 (HD)', why: 'A better copy should exist. Waiting for it.' }, 'Digger (2026) is hidden');
  const hitchcock = episode(x265('Alfred.Hitchcock.Presents.S01E01.1080p.BluRay.x265-GROUP', '1955-10-02'));
  assert.deepEqual(verdict(hitchcock), { pass: true, lower: true }, 'Alfred Hitchcock Presents (1955) is shared, tagged');
  assert.equal(verdict(movie(x265('Film.2016.1080p.WEBRip.x265-GROUP', '2016-01-01'))).pass, false, '2016, when 4K Blu-ray arrived: waits');
  assert.equal(verdict(movie(x265('Film.2015.1080p.WEBRip.x265-GROUP', '2015-12-31'))).pass, true, '2015: shared, tagged');
  assert.equal(verdict(movie({ release: 'Film.1999.1080p.WEBRip.x264-[YTS.MX]' }, undefined, { year: 1999 })).pass, false, 'LQ is hidden whatever its age');
  const catalog: Catalog = { server: { kind: 'emby', name: 's', version: '4' }, takenAt: '2026-12-19T00:00:00.000Z', movies: [], episodes: [hitchcock] };
  assert.equal(applyBar(catalog, new Set()).shared.episodes[0]!.lowerQuality, true, 'the tag travels with the copy');
  const good = movie({ release: 'Film.1999.1080p.WEBRip.x264-GROUP' }, undefined, { year: 1999, itemId: 'g' });
  const lower = movie({ release: 'Film.1999.1080p.WEB-DL.x265-GROUP' }, undefined, { year: 1999, itemId: 'l', lowerQuality: true });
  assert.ok(compareCopies(good, lower) < 0, 'best copy wins: a copy not tagged Lower quality beats one that is');
});

test("the same rule for every member: an obscure old x265 film is shared, tagged; a new one waits until the owner's own search found nothing better", () => {
  const obscure = movie({ release: 'Obscure.Film.1984.1080p.BluRay.x265-GROUP', codec: 'hevc', hdr: false, height: 1080 }, undefined, { year: 1984 });
  assert.deepEqual(verdict(obscure), { pass: true, lower: true }, 'a 1980s x265 film: shown, tagged');
  const digger = movie({ release: DIGGER, codec: 'hevc', hdr: false, height: 1080 }, undefined, { dateAdded: '2026-11-01T00:00:00.000Z' });
  assert.equal(verdict(digger).pass, false, 'no search yet (or no minimum): the age rule alone hides it');
  assert.equal(verdict(digger, { searchedAt: Date.parse('2026-10-01T00:00:00Z') }).pass, false, 'a search before the file came does not count');
  assert.deepEqual(verdict(digger, { searchedAt: Date.parse('2026-12-18T00:00:00Z') }), { pass: true, lower: true }, 'the same file after the search: best available, tagged');
  const catalog: Catalog = { server: { kind: 'emby', name: 's', version: '4' }, takenAt: '2026-12-19T00:00:00.000Z', movies: [digger], episodes: [] };
  assert.equal(applyBar(catalog, new Set(), { looked: { 'movie:tmdb:1': Date.parse('2026-12-19T00:00:00Z') } }).shared.movies[0]!.lowerQuality, true, 'a search that named it');
  assert.equal(applyBar(catalog, new Set(), { looked: { 'movie:tmdb:2': Date.parse('2026-12-19T00:00:00Z') } }).shared.movies.length, 0, 'a search of other titles says nothing about this one');
  assert.equal(applyBar(catalog, new Set(), { looked: { 'episode:tvdb:1:1:1': Date.parse('2026-12-19T00:00:00Z') } }).shared.movies.length, 0, "Sonarr's search says nothing about movies");
});

test("S8: a recent x265 copy of a title Radarr or Sonarr doesn't monitor is never the best available: held back, and the reason says why", () => {
  const digger = movie({ release: DIGGER, codec: 'hevc', hdr: false, height: 1080 }, undefined, { dateAdded: '2026-11-01T00:00:00.000Z' });
  const show = { ...episode({ release: 'Paper.Engine.S01E02.1080p.WEBRip.x265-PAPERCREW', codec: 'hevc', hdr: false, height: 1080, released: '2019-01-01' }), dateAdded: '2026-11-01T00:00:00.000Z' };
  const old = movie({ release: 'Obscure.Film.1984.1080p.BluRay.x265-GROUP', codec: 'hevc', hdr: false, height: 1080 }, undefined, { year: 1984, itemId: 'o', ids: { tmdb: '2' } });
  const catalog: Catalog = { server: { kind: 'emby', name: 's', version: '4' }, takenAt: '2026-12-19T00:00:00.000Z', movies: [digger, old], episodes: [show] };
  const at = Date.parse('2026-12-19T00:00:00Z');
  const searched = { looked: { 'movie:tmdb:1': at, 'episode:tvdb:1:1:1': at } };
  assert.equal(applyBar(catalog, new Set(), searched).shared.movies[0]!.lowerQuality, true, 'monitored: best available after the search');
  const { shared, hidden } = applyBar(catalog, new Set(), { ...searched, unmonitored: ['movie:tmdb:1', 'show:tvdb:1', 'movie:tmdb:2'] });
  assert.deepEqual(hidden.map((h) => [h.title, h.why]), [
    ['Film (2026)', "Radarr isn't monitoring it, so it won't look for a better copy."],
    ['Show S01E01', "Sonarr isn't monitoring it, so it won't look for a better copy."],
  ]);
  assert.deepEqual(shared.movies.map((m) => [m.itemId, m.lowerQuality]), [['o', true]], 'an old title is shared, tagged, monitored or not');
  assert.equal(applyBar(catalog, new Set(), { ...searched, unmonitored: ['episode:tvdb:1:1:1'] }).hidden[0]?.why, "Sonarr isn't monitoring it, so it won't look for a better copy.", 'one episode not monitored');
});
