import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Episode, Movie, Quality } from '../../src/domain.ts';
import type { Catalog } from '../../src/domain.ts';
import { barFormat, compareCopies, reduced, releaseGroup, tagQuality } from '../../src/quality.ts';

// Lower quality (src/quality.ts): which copies are reduced, by TRaSH's unwanted formats or the bit rate floor, and which win.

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

test('the re-encoded x265 copy is reduced by its name, with the TRaSH rule that catches it', () => {
  assert.deepEqual(reduced(movie({ release: DIGGER, width: 1920, height: 1080, codec: 'hevc', hdr: false, videoKbps: 3_400, minutes: 129 }, 3.3 * GB)), {
    rule: 'x265 (HD)',
    why: 'Re-encoded in x265 at HD',
  });
});

test('the same copy renamed is reduced by what the server measured', () => {
  const v = reduced(movie({ release: 'Digger (2026)', width: 1920, height: 1040, codec: 'hevc', hdr: false, minutes: 129 }, 3.3 * GB));
  assert.deepEqual(v, { rule: 'x265 (HD)', why: 'Re-encoded in x265 at HD' });
});

test('x265 in 4K, or in HD with HDR, is not reduced', () => {
  assert.equal(reduced(movie({ release: 'Film.2026.2160p.WEB-DL.DDP5.1.HDR.H.265-GROUP', codec: 'hevc', hdr: true })), undefined);
  assert.equal(reduced(movie({ release: 'Film.2026.1080p.WEB-DL.HEVC-GROUP', codec: 'hevc', hdr: true, width: 1920, height: 1080 })), undefined);
  assert.equal(reduced(movie({ release: 'Film (2026)', codec: 'hevc', hdr: false, width: 3840, height: 2160 })), undefined);
});

test('good copies are not reduced: a Blu-ray encode, a WEB-DL, a copy the server knows nothing about', () => {
  assert.equal(reduced(movie({ release: 'Heat.1995.1080p.BluRay.x264-GROUP', codec: 'h264', width: 1920, height: 800, videoKbps: 9_000 })), undefined);
  assert.equal(reduced(episode({ release: 'Show.S01E01.1080p.AMZN.WEB-DL.DDP5.1.H.264-GROUP', codec: 'h264', height: 1080, videoKbps: 4_000 })), undefined);
  assert.equal(reduced(movie({})), undefined);
});

test('old and SD copies are not reduced, however small: a DVD rip of an old show has no floor', () => {
  assert.equal(reduced(episode({ release: 'Old.Show.S03E04.DVDRip.XviD-GROUP', codec: 'mpeg4', width: 640, height: 480, videoKbps: 700, minutes: 25 })), undefined);
  assert.equal(reduced(episode({ release: 'Old Show - S03E04', codec: 'mpeg2video', width: 720, height: 576, minutes: 25 }, 0.2 * GB)), undefined);
});

test('TRaSH LQ groups and 3D are reduced, with a plain reason; an upscale is not, as classic TV broadcast in HD is not', () => {
  assert.deepEqual(reduced(movie({ release: 'Film (2026) [1080p] [WEBRip] [YTS.MX]' })), { rule: 'LQ', why: 'From a low-quality release group' });
  assert.equal(reduced(episode({ release: 'Doctor.Who.1963.S01E01.720p.HDTV.Upscaled.x264-GROUP', codec: 'h264', height: 720, videoKbps: 2_000 })), undefined);
  assert.equal(reduced(movie({ release: 'Film.2026.1080p.HDR.WEB-DL.x265-GROUP' })), undefined, 'HDR in the name is not reduced');
  assert.equal(barFormat('radarr', { release: 'Film.2026.1080p.HDR.WEB-DL.x265-GROUP' }), undefined, 'and the count of reduced-quality copies leaves it out too');
  assert.equal(barFormat('radarr', { release: 'Film (2026)', codec: 'hevc', hdr: true, height: 1080 }), undefined, 'HDR measured, not named');
  assert.equal(barFormat('radarr', { release: DIGGER }), 'x265 (HD)');
  assert.equal(barFormat('sonarr', { release: 'Old.Show.S03E04.DVDRip.XviD-GROUP', height: 480 }), undefined);
  assert.equal(barFormat('radarr', { release: 'New.Movie.2022.DVDRip.x265-GRP', height: 480 }), undefined, 'an SD x265 copy is not: x265 (HD) is held to 720p and 1080p');
  assert.equal(barFormat('radarr', { release: 'New.Movie.2022.480p.WEBRip.x265-GRP' }), undefined, 'SD by its name');
  assert.equal(reduced(movie({ release: 'New.Movie.2022.DVDRip.x265-GRP', codec: 'hevc', hdr: false, width: 720, height: 480 })), undefined);
  assert.equal(barFormat('radarr', { release: 'New.Movie.2022.WEBRip.x265-GRP' }), 'x265 (HD)', 'resolution not known: TRaSH\'s rule as it is');
  assert.equal(reduced(movie({ release: 'Film.2026.1080p.3D.HSBS.BluRay.x264-GROUP' })) !== undefined, true);
  assert.equal(reduced(episode({ release: 'Show.S01E01.720p.HDTV.x265-MeGusta' })) !== undefined, true);
});

test('the floor tags a starved HD copy and nothing above it', () => {
  assert.deepEqual(reduced(movie({ release: 'Film (2026)', codec: 'h264', height: 1080, videoKbps: 1_100 })), { rule: 'Bit rate floor', why: 'Too compressed: 1.1 Mbps at 1080p' });
  assert.equal(reduced(movie({ release: 'Film (2026)', codec: 'h264', height: 1080, videoKbps: 2_000 })), undefined);
  // From the size and running time when the server gave no bit rate: 0.6 GB for 120 minutes is 0.7 Mbps.
  assert.equal(reduced(movie({ release: 'Film (2026)', height: 1080, minutes: 120 }, 0.6 * GB)) !== undefined, true);
  assert.equal(reduced(movie({ release: 'Film (2026)', height: 1080, minutes: 120 }, 4 * GB)), undefined);
});

test('a release group is read the way Radarr reads it', () => {
  assert.equal(releaseGroup(DIGGER), 'LuCYs');
  assert.equal(releaseGroup('Film.2026.1080p.WEB-DL'), undefined);
  assert.equal(releaseGroup('Film (2026) Bluray-1080p'), undefined);
  assert.equal(releaseGroup('Film (2026) [1080p] [YTS.MX]'), 'YTS.MX');
});

test('best copy: a straight download over a re-encode, then resolution, then bit rate; a copy tagged Lower quality goes last', () => {
  const webdl = movie({ release: 'Film.2026.1080p.WEB-DL.H.264-A', height: 1080, videoKbps: 6_000 });
  const webrip = movie({ release: 'Film.2026.1080p.WEBRip.x264-B', height: 1080, videoKbps: 9_000 });
  const uhd = movie({ release: 'Film.2026.2160p.WEB-DL.HDR.H.265-C', height: 2160, videoKbps: 15_000 });
  const thin = movie({ release: 'Film.2026.1080p.WEB-DL.H.264-D', height: 1080, videoKbps: 3_000 });
  const anyway = movie({ release: 'Film.2026.2160p.BluRay.REMUX-E', height: 2160, videoKbps: 50_000 }, undefined, { lowerQuality: true });
  const best = [webrip, thin, anyway, webdl, uhd].sort(compareCopies);
  assert.deepEqual(best, [uhd, webdl, thin, webrip, anyway]);
  assert.equal(compareCopies(webdl, { ...webdl }), 0);
});

test('anime and animation keep x265: TRaSH takes it as good there', () => {
  const anime = { release: 'Show.S01E01.1080p.BluRay.x265.10bit-GROUP', codec: 'hevc', hdr: false, height: 1080, released: '2026-06-01' };
  assert.equal(reduced(episode(anime), { anime: true }), undefined);
  assert.equal(reduced(episode(anime)) !== undefined, true);
  const catalog: Catalog = {
    server: { kind: 'jellyfin', name: 's', version: '12' },
    takenAt: '2026-12-19T00:00:00.000Z',
    movies: [movie({ release: DIGGER }, undefined, { genres: ['Animation', 'Family'] }), movie({ release: DIGGER }, undefined, { itemId: 'm2', ids: { tmdb: '2' } })],
    episodes: [episode(anime)],
    shows: [{ itemId: 's1', title: 'Show', ids: { tvdb: '1' }, genres: ['Anime'] }],
  };
  const shared = tagQuality(catalog);
  assert.deepEqual(shared.movies.map((m) => [m.itemId, m.lowerQuality]), [['m1', undefined], ['m2', true]]);
  assert.equal(shared.episodes[0]!.lowerQuality, undefined);
});

// owner, 2026-12-21: every copy is shared; a reduced one is tagged "Lower quality, upgrade on the way".
test('every copy is shared: a reduced one, of any year, LQ or 3D included, is tagged; a good one is not', () => {
  const x265 = (release: string, released?: string) => ({ release, codec: 'hevc', hdr: false, height: 1080, ...(released && { released }) });
  const catalog: Catalog = {
    server: { kind: 'emby', name: 's', version: '4' },
    takenAt: '2026-12-21T00:00:00.000Z',
    movies: [
      movie(x265(DIGGER), undefined, { itemId: 'digger' }),
      movie({ release: 'Film.1999.1080p.WEBRip.x264-[YTS.MX]' }, undefined, { itemId: 'lq', year: 1999 }),
      movie({ release: 'Film.2026.1080p.3D.HSBS.BluRay.x264-GROUP' }, undefined, { itemId: '3d' }),
      movie({ release: 'Heat.1995.1080p.BluRay.x264-GROUP', height: 1080, videoKbps: 9_000 }, undefined, { itemId: 'good', lowerQuality: true }),
    ],
    episodes: [episode(x265('Alfred.Hitchcock.Presents.S01E01.1080p.BluRay.x265-GROUP', '1955-10-02'))],
  };
  const shared = tagQuality(catalog);
  assert.deepEqual(shared.movies.map((m) => [m.itemId, m.lowerQuality]), [['digger', true], ['lq', true], ['3d', true], ['good', undefined]], 'all shared; a stale tag goes');
  assert.equal(shared.episodes[0]!.lowerQuality, true, 'old or new, the same rule');
});

test('a friend on an older MediaPeer: a copy below its bar, or one it shared anyway, gets a pointer, tagged Lower quality', async () => {
  const { dryRun } = await import('../../src/plan.ts');
  const { parseCatalog } = await import('../../src/peerClient.ts');
  const own: Catalog = { server: { kind: 'emby', name: 'own', version: '4' }, takenAt: '2026-12-19T00:00:00.000Z', movies: [], episodes: [] };
  const plan = (c: Catalog) => dryRun(own, [{ id: 'a1a1a1a1' as never, catalog: c }], { playBase: 'http://x' });
  const below = plan({ ...own, movies: [movie({ release: DIGGER })] });
  assert.deepEqual([below.pointers.length, below.pointers[0]!.item.lowerQuality, below.skipped.length], [1, true, 0]);
  const anyway = parseCatalog({ ...own, movies: [{ ...movie({ release: 'Film.2026.1080p.WEB-DL.H.264-GROUP' }), sharedAnyway: true }], belowBar: [{ key: 'movie:tmdb:9', title: 'Other (2020)', why: 'x' }] });
  assert.equal(anyway.movies[0]!.lowerQuality, true, 'shared anyway by its owner: below its bar, so tagged');
  assert.equal('belowBar' in anyway, false, 'its list of titles left out is not read');
});

test('an old SD show from DVD, with no group in its name, is not reduced', () => {
  assert.equal(reduced(episode({ release: 'Doctor Who (1963) - S01E01 - An Unearthly Child', codec: 'mpeg2video', width: 720, height: 480, videoKbps: 900, minutes: 25 })), undefined);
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
    { id: riley!.id, catalog: copy('r1', { release: 'Film.2026.2160p.BluRay.REMUX-C', height: 2160, videoKbps: 60_000 }, { lowerQuality: true }) },
  ];
  const plan = dryRun(empty, catalogs, { playBase: 'http://x' });
  assert.equal(plan.pointers.length, 1);
  assert.deepEqual(plan.pointers[0]!.sources.map((s) => s.friend), [alex!.id, sam!.id, riley!.id], 'the 4K WEB-DL, then the WEBRip, then the copy tagged Lower quality');
  assert.equal(plan.pointers[0]!.item.itemId, 'a1');
  assert.match(plan.pointers[0]!.relPath, /^Movies\/Film \(2026\)/, 'the path stays where the first friend put it');
  const store = { get: (k: string) => ({ friends: [sam, alex, riley], dryRun: plan, lastSync: undefined })[k as 'friends'] } as never;
  assert.deepEqual(friendsFor(store, plan.pointers[0]!.itemKey).map((a) => a.friend.name), ['alex', 'sam', 'riley']);
  const report = duplicates(undefined, catalogs.map((c, i) => ({ ...c, name: ['sam', 'alex', 'riley'][i]! })));
  assert.equal(report.biggest[0]!.best, alex!.id);
});

test('best copy wins: a copy not tagged Lower quality beats one that is', () => {
  const good = movie({ release: 'Film.1999.1080p.WEBRip.x264-GROUP' }, undefined, { year: 1999, itemId: 'g' });
  const lower = movie({ release: 'Film.1999.1080p.WEB-DL.x265-GROUP' }, undefined, { year: 1999, itemId: 'l', lowerQuality: true });
  assert.ok(compareCopies(good, lower) < 0);
});
