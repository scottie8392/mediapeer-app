import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { openStore } from '../../src/store.ts';
import { applyTrash, checkTrash, chooseOwn, moveTrash, removeAllTrash, searchAgain, searchedAt, trashBlocksJoining, trashTick, undoTrash } from '../../src/trashRun.ts';
import { asArrFormat, BLOCK_SCORE, blockFor, checkTrashRequest, gapsOf, lastResort, shownOf, TrashRefused } from '../../src/trashMatch.ts';
import type { Report } from '../../src/jobs.ts';
import type { Store } from '../../src/store.ts';
import { profile, startFakeArr } from '../fakes/arr.ts';
import type { FakeArr, Settings } from '../fakes/arr.ts';

const dirs: string[] = [];
const fakes: FakeArr[] = [];
after(async () => {
  await Promise.all(fakes.map((f) => f.close()));
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

// A member's Radarr set up away from TRaSH on purpose, as real members run it: TRaSH's formats there (synced once),
// SD qualities allowed beside 1080p, a minimum score of -1500, BR-DISK let through at -500, and a format of their own,
// "Language: Not English", at -1000. Ids 501 on.
const TRASH = blockFor('radarr').map((b, i) => ({ id: 501 + i, ...asArrFormat(b.format) }));
const NOT_ENGLISH = { id: 600, name: 'Language: Not English', includeCustomFormatWhenRenaming: false, specifications: [{ name: 'Not English', implementation: 'LanguageSpecification', negate: true, required: false, fields: [{ name: 'value', value: 1 }] }] };
const QUALITIES = ['SDTV', 'DVD', 'Bluray-480p', 'WEBDL-1080p', 'Bluray-1080p'].map((name, id) => ({ quality: { id: id + 1, name }, items: [], allowed: true }));
const items = (scores: Record<string, number>) => [...TRASH.map((f) => ({ format: f.id, name: f.name, score: scores[f.name] ?? (f.name === 'BR-DISK' ? -500 : BLOCK_SCORE) })), { format: NOT_ENGLISH.id, name: NOT_ENGLISH.name, score: -1000 }];
const own = (id: number, name: string, scores: Record<string, number>, extra: Record<string, unknown> = {}) => profile(id, name, { items: QUALITIES, minFormatScore: -1500, formatItems: items(scores), ...extra });
// 5 gaps across 3 profiles: x265 (HD) and LQ in HD-1080p; LQ (Release Title) and 3D in the classic profile; Any's
// minimum, which lets a -10000 copy through. BR-DISK at -500 is let through on purpose in each.
const PROFILES = [
  own(4, 'HD-1080p', { 'x265 (HD)': 0, LQ: 0 }),
  own(5, 'WEB-1080p + Remux (classic/rare)', { 'LQ (Release Title)': 0, '3D': 0 }),
  own(6, 'Any', {}, { minFormatScore: -10000 }),
];
// Two files below the bar: Digger in HD-1080p, whose profile lets x265 in, and a YTS copy in the classic profile,
// which blocks LQ already. An old DVD rip passes.
const movie = (id: number, qualityProfileId: number, sceneName: string, resolution: string) => ({ id, tmdbId: 7000 + id, title: `M${id}`, year: 2000, qualityProfileId, hasFile: true, movieFile: { id, relativePath: `${sceneName}.mkv`, sceneName, mediaInfo: { resolution } } });
const MOVIES = [
  movie(11, 4, 'Digger.2026.REPACK.1080p.WEBRip.HEVC.10bit.AAC5.1-LuCYs', '1920x1080'),
  movie(12, 5, 'Quiet.Harbor.2024.1080p.WEBRip.x264.AAC5.1-[YTS.MX]', '1920x800'),
  movie(13, 5, 'Old.Film.1950.DVDRip.XviD-GROUP', '640x480'),
];
// Sonarr: classic Doctor Who as HDTV-720p (TRaSH would call it upscaled; it passes), and a show re-encoded in x265.
const SONARR: Settings = {
  profiles: [profile(1, 'HD-1080p'), profile(2, 'Anime')],
  series: [{ id: 21, tvdbId: 76107, title: 'Doctor Who', year: 1963, qualityProfileId: 1, statistics: { episodeFileCount: 2 } }, { id: 22, tvdbId: 81189, title: 'Paper Engine', year: 2019, qualityProfileId: 1, statistics: { episodeFileCount: 2 } }],
  episodes: [31, 32, 33, 34].map((id) => ({ id, seriesId: id < 33 ? 21 : 22, seasonNumber: 1, episodeNumber: id % 2 ? 1 : 2, episodeFileId: id + 10 })),
  episodeFiles: [
    { id: 41, seriesId: 21, relativePath: 'Season 01/Doctor.Who.1963.S01E01.720p.HDTV.Upscaled.x264-GROUP.mkv', mediaInfo: { resolution: '960x720' } },
    { id: 42, seriesId: 21, relativePath: 'Season 01/Doctor.Who.1963.S01E02.720p.HDTV.Upscaled.x264-GROUP.mkv', mediaInfo: { resolution: '960x720' } },
    { id: 43, seriesId: 22, sceneName: 'Paper.Engine.S01E01.1080p.WEBRip.x265-MeGusta', mediaInfo: { resolution: '1920x1080' } },
    { id: 44, seriesId: 22, sceneName: 'Paper.Engine.S01E02.1080p.WEBRip.x265-MeGusta', mediaInfo: { resolution: '1920x1080' } },
  ],
};

async function setup(radarrSettings: Settings, sonarrSettings: Settings = SONARR) {
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-trash-'));
  dirs.push(dir);
  const radarr = await startFakeArr('radarr', join(dir, 'r'), {}, {}, radarrSettings);
  const sonarr = await startFakeArr('sonarr', join(dir, 's'), {}, {}, sonarrSettings);
  fakes.push(radarr, sonarr);
  const store = openStore(join(dir, 'data'));
  store.put({ arr: { radarr: { url: radarr.url, key: radarr.key }, sonarr: { url: sonarr.url, key: sonarr.key } } });
  return { store, radarr, sonarr };
}
const MEMBER = { profiles: PROFILES, formats: [...TRASH, NOT_ENGLISH], movies: MOVIES };
// Fix it as the page presses it: on what the check it shows says.
const fix = async (store: Store, report: Report = () => undefined) => applyTrash(store, shownOf(await checkTrash(store)), report);
const searches = (...arrs: FakeArr[]) => arrs.flatMap((a) => a.commands).filter((c) => /Search$/.test(c.name)).map((c) => c.name);

test('the check reads settings, not files: 2 files below the bar, 4 gaps across 2 profiles, all 4 listed; files only counted', async () => {
  const { store, radarr, sonarr } = await setup(MEMBER);
  const check = await checkTrash(store, () => undefined, { files: true });
  assert.deepEqual(check.gaps.filter((g) => g.which === 'radarr').map((g) => g.words), [
    "x265 re-encodes at HD aren't held back for a better copy in HD-1080p (Radarr)",
    "Copies from poor-quality groups aren't blocked in HD-1080p (Radarr)",
    "Copies with poor-quality release names aren't blocked in WEB-1080p + Remux (classic/rare) (Radarr)",
    "3D copies aren't blocked in WEB-1080p + Remux (classic/rare) (Radarr)",
  ]);
  assert.deepEqual(check.notes?.filter((n) => n.which === 'radarr'), [{ which: 'radarr', profileId: 6, profile: 'Any', kind: 'accepts-all' }], 'a minimum of -10000 is said, not changed');
  assert.deepEqual(check.own.filter((o) => o.which === 'radarr').map((o) => o.words), PROFILES.map((p) => `Your ${p.name} profile allows raw disc copies on purpose (scored -500)`));
  assert.deepEqual(check.own.filter((o) => o.which === 'sonarr').map((o) => o.words), ['Your HD-1080p profile allows raw disc copies (not scored)', 'Your Anime profile allows raw disc copies (not scored)'], 'BR-DISK unset: kept, with Block offered');
  assert.ok(check.own.every((o) => !o.block), 'Keep is the default');
  assert.deepEqual(check.back, []);
  // Of the files: Digger (x265 in a profile that lets it in); not the YTS copy, which its profile already blocks; not
  // classic Doctor Who; the x265 show's 2 episodes.
  assert.deepEqual(check.files && { radarr: check.files.radarr, sonarr: check.files.sonarr }, { radarr: { movies: 1, monitored: 1 }, sonarr: { episodes: 2, shows: 1, monitored: 2 } });
  const { wanted } = store.get('trash');
  assert.deepEqual([wanted?.radarr, wanted?.sonarr], [{ ids: [11], keys: ['movie:tmdb:7011'] }, { ids: [33, 34], keys: ['episode:tvdb:81189:1:1', 'episode:tvdb:81189:1:2'] }], 'the titles Fix it would ask each app to search, by their ids there and their keys');
  assert.equal(wanted?.gaps, check.files?.gaps, 'counted against these gaps');
  assert.ok(!check.gaps.some((g) => g.profile === 'Anime' && g.format === 'x265 (HD)'), 'an anime profile keeps x265');
  assert.deepEqual([...radarr.writes(), ...sonarr.writes()], [], 'a check writes nothing');
});

test('Fix it: x265 at -1000 with a minimum of -1500, the rest blocked, nothing else; own formats, scores, qualities and minimum byte for byte; Undo and Remove everything put each profile back', async () => {
  const { store, radarr, sonarr } = await setup(MEMBER);
  const steps: string[] = [];
  const after = await fix(store, (p) => steps.push(p.step));
  assert.ok(steps.includes('blocking'));
  assert.deepEqual(after.gaps, []);
  assert.deepEqual(radarr.formats, [...TRASH, NOT_ENGLISH], 'no Radarr format made, changed or taken: they were all there');
  const [hd, classic, any] = radarr.profiles;
  const score = (p: any, name: string) => p.formatItems.find((i: any) => i.name === name).score;
  assert.equal(score(hd, 'x265 (HD)'), -1000, 'a last resort just above the minimum of -1500');
  assert.deepEqual({ ...hd, formatItems: hd.formatItems.map((i: any) => (i.name === 'x265 (HD)' || i.name === 'LQ' ? { ...i, score: 0 } : i)) }, PROFILES[0], 'HD-1080p: only the two scores changed, byte for byte');
  assert.equal(score(hd, 'LQ'), BLOCK_SCORE);
  assert.equal(score(classic, '3D'), BLOCK_SCORE);
  for (const p of radarr.profiles) {
    assert.equal(score(p, 'BR-DISK'), -500, 'BR-DISK let through on purpose stays');
    assert.equal(score(p, 'Language: Not English'), -1000);
    assert.deepEqual(p.items, QUALITIES, 'the qualities each profile allows stay');
  }
  assert.equal(hd.minFormatScore, -1500, 'with -1500, a -10000 score blocks: the minimum stays');
  assert.deepEqual(any, PROFILES[2], 'MediaPeer writes no minimum: Any, which accepts anything, is untouched');
  const strip = (p: any) => ({ ...p, formatItems: p.formatItems.map((i: any) => ({ ...i, score: null })) });
  assert.deepEqual(radarr.profiles.map(strip), PROFILES.map(strip), 'nothing but scores changed in any profile');
  assert.equal(radarr.writes().filter((w) => w.method === 'PUT').length, 2);
  assert.deepEqual(sonarr.formats.map((f) => f.name), blockFor('sonarr').map((b) => b.format.name), "Sonarr had none of TRaSH's formats: they are made");
  assert.equal(sonarr.profiles[0].formatItems.find((i: any) => i.name === 'x265 (HD)').score, BLOCK_SCORE, 'a minimum of 0 chose strict: x265 blocked');
  assert.equal(sonarr.profiles[1].formatItems.find((i: any) => i.name === 'x265 (HD)').score, 0, 'the Anime profile keeps x265');
  assert.equal(sonarr.profiles[0].formatItems.find((i: any) => i.name === 'BR-DISK').score, 0, 'BR-DISK is set only on Block');

  assert.deepEqual(searches(radarr, sonarr), ['MoviesSearch', 'EpisodeSearch'], "each app's own search for better copies, once");
  assert.deepEqual([...radarr.writes(), ...sonarr.writes()].filter((w) => w.path === '/api/v3/command').map((w) => w.body), [{ name: 'MoviesSearch', movieIds: [11] }, { name: 'EpisodeSearch', episodeIds: [33, 34] }], 'exactly the titles counted below the bar: Digger, and the x265 show\'s 2 episodes; not the YTS copy its profile already blocks');

  await undoTrash(store, 'radarr', 4, () => undefined);
  assert.deepEqual(radarr.profiles[0], PROFILES[0], 'Undo puts the profile back byte for byte');
  await removeAllTrash(store);
  assert.deepEqual(radarr.profiles, PROFILES, 'Remove everything puts every profile back');
  assert.deepEqual(radarr.formats, [...TRASH, NOT_ENGLISH]);
  assert.deepEqual(sonarr.formats, [], 'only the formats MediaPeer made are taken away');
  assert.deepEqual(sonarr.profiles, SONARR.profiles);
  assert.deepEqual(store.get('trash').changes, {});
  assert.deepEqual(store.get('trash').made, {});
});

test("upgrades off stay off, said not changed; each app's search for the titles counted sent once and followed by its command status", async () => {
  const off = { ...MEMBER, profiles: PROFILES.map((p, i) => (i === 1 ? { ...p, upgradeAllowed: false } : p)) };
  const { store, radarr, sonarr } = await setup(off);
  assert.equal(trashBlocksJoining(store), undefined, 'not checked yet: the press starts a check, and answers at once');
  assert.deepEqual((await checkTrash(store)).notes?.filter((n) => n.kind === 'upgrades-off'), [{ which: 'radarr', profileId: 5, profile: 'WEB-1080p + Remux (classic/rare)', kind: 'upgrades-off' }]);
  const steps: string[] = [];
  assert.equal(trashBlocksJoining(store), true, 'short of the minimum: no group yet');
  await fix(store, (p) => steps.push(p.step));
  assert.ok(steps.includes('searching'));
  assert.equal(radarr.profiles[1].upgradeAllowed, false, 'MediaPeer never turns upgrades on');
  assert.deepEqual(radarr.writes().filter((w) => w.path === '/api/v3/command').map((w) => w.body), [{ name: 'MoviesSearch', movieIds: [11] }]);
  assert.deepEqual(sonarr.writes().filter((w) => w.path === '/api/v3/command').map((w) => w.body), [{ name: 'EpisodeSearch', episodeIds: [33, 34] }]);
  assert.deepEqual(searchedAt(store), {}, 'not ended yet as far as MediaPeer knows');
  await trashTick(store);
  await trashTick(store);
  assert.equal(searches(radarr, sonarr).length, 2, 'no search is sent again');
  const done = searchedAt(store);
  assert.deepEqual(Object.keys(done.looked ?? {}).sort(), ['episode:tvdb:81189:1:1', 'episode:tvdb:81189:1:2', 'movie:tmdb:7011'], 'each search ended, by its own command status, for the titles it named');
  assert.equal(store.get('trash').searches?.radarr?.status, 'completed');
  assert.equal(trashBlocksJoining(store), false, 'at the minimum, upgrades off and all: free to start or join a group');
  await undoTrash(store, 'radarr', 5, () => undefined);
  assert.equal(trashBlocksJoining(store), true, 'undone: the Quality check comes back (nobody is put out of a group)');
  assert.deepEqual(Object.keys(searchedAt(store).looked ?? {}).sort(), ['episode:tvdb:81189:1:1', 'episode:tvdb:81189:1:2'], 'undone in Radarr: its movies are held to the age rule alone');
  await removeAllTrash(store);
  assert.deepEqual(radarr.profiles, off.profiles);
});

test('a gap that comes back later (a sync from Notifiarr or Recyclarr, a hand edit) shows as changed back; Block on a score set on purpose', async () => {
  const { store, radarr } = await setup(MEMBER);
  await fix(store);
  radarr.profiles[0].formatItems.find((i: any) => i.name === 'x265 (HD)').score = 0;
  store.put({ trash: { ...store.get('trash'), check: { ...store.get('trash').check!, at: '2026-01-01T00:00:00.000Z' } } });
  await trashTick(store);
  const check = store.get('trash').check!;
  assert.deepEqual(check.back, ['radarr']);
  assert.deepEqual(check.gaps.map((g) => g.key), ['radarr:4:format:x265 (HD)']);

  const brdisk = check.own.find((o) => o.profileId === 5)!;
  store.put({ trash: { ...store.get('trash'), block: [brdisk.key] } });
  await fix(store);
  assert.equal(radarr.profiles[1].formatItems.find((i: any) => i.name === 'BR-DISK').score, BLOCK_SCORE, 'Block chosen');
  assert.equal(radarr.profiles[0].formatItems.find((i: any) => i.name === 'BR-DISK').score, -500, 'Keep elsewhere');
  await removeAllTrash(store);
  assert.deepEqual(radarr.profiles, PROFILES);
});

test("the TRaSH client's fence: only the block's formats as TRaSH makes them, their scores in known profiles, formats it made, and a search of titles counted", () => {
  const at = 'http://radarr:7878';
  const fence = { which: 'radarr' as const, url: at, profiles: new Set([4]), made: [9] };
  const refused = (m: string, p: string, b?: unknown) => assert.throws(() => checkTrashRequest(m, p, b, fence, at), TrashRefused);
  const lq = asArrFormat(blockFor('radarr').find((b) => b.file === 'lq')!.format);
  checkTrashRequest('POST', '/api/v3/customformat', lq, fence, at);
  refused('POST', '/api/v3/customformat', { name: 'LQ' });
  refused('POST', '/api/v3/customformat', { ...lq, specifications: lq.specifications.slice(1) });
  refused('POST', '/api/v3/customformat', { ...lq, includeCustomFormatWhenRenaming: true });
  refused('POST', '/api/v3/customformat', { name: 'Language: Not English' });
  refused('POST', '/api/v3/customformat', { name: 'Upscaled' });
  const read = PROFILES[0]!;
  const rescored = { ...structuredClone(read), formatItems: read.formatItems.map((i: any) => (i.name === NOT_ENGLISH.name ? i : { ...i, score: i.score - 1 })) };
  // A score of a format outside the block (the member's own "Language: Not English") is never changed; an Undo may put
  // back the formats its record holds.
  const theirs = { ...structuredClone(read), formatItems: read.formatItems.map((i: any) => (i.name === NOT_ENGLISH.name ? { ...i, score: 0 } : i)) };
  assert.throws(() => checkTrashRequest('PUT', '/api/v3/qualityprofile/4', theirs, fence, at, read), TrashRefused);
  checkTrashRequest('PUT', '/api/v3/qualityprofile/4', theirs, { ...fence, scores: [NOT_ENGLISH.id] }, at, read);
  checkTrashRequest('PUT', '/api/v3/qualityprofile/4', rescored, fence, at, read);
  checkTrashRequest('PUT', '/api/v3/qualityprofile/4', rescored, fence, `${at}/`, read);
  assert.throws(() => checkTrashRequest('PUT', '/api/v3/qualityprofile/4', rescored, fence, 'http://other-radarr:7878', read), TrashRefused, 'never on a server other than the one MediaPeer changed');
  assert.throws(() => checkTrashRequest('DELETE', '/api/v3/customformat/9', undefined, fence, 'http://other-radarr:7878'), TrashRefused);
  checkTrashRequest('GET', '/api/v3/qualityprofile', undefined, fence, 'http://other-radarr:7878');
  refused('PUT', '/api/v3/qualityprofile/5', { id: 5 });
  // A profile PUT may differ from the profile as just read only in its format scores.
  const putRefused = (body: unknown, why: string) => assert.throws(() => checkTrashRequest('PUT', '/api/v3/qualityprofile/4', body, fence, at, read), TrashRefused, why);
  assert.throws(() => checkTrashRequest('PUT', '/api/v3/qualityprofile/4', rescored, fence, at), TrashRefused, 'not read first');
  putRefused({ ...structuredClone(read), minFormatScore: -10000 }, 'a minimum');
  putRefused({ ...structuredClone(read), upgradeAllowed: false }, 'upgrades');
  putRefused({ ...structuredClone(read), name: 'Renamed' }, 'a name');
  putRefused({ ...structuredClone(read), items: [] }, 'the qualities');
  putRefused({ ...structuredClone(read), formatItems: read.formatItems.slice(1) }, 'a format taken out');
  putRefused({ ...structuredClone(read), formatItems: read.formatItems.map((i: any, n: number) => (n ? i : { ...i, name: 'Other' })) }, "a format's name");
  checkTrashRequest('PUT', '/api/v3/qualityprofile/4', { ...structuredClone(read), minFormatScore: -9999 }, { ...fence, settings: ['minFormatScore'] }, at, read);
  refused('PUT', '/api/v3/customformat/600', { id: 600 });
  checkTrashRequest('DELETE', '/api/v3/customformat/9', undefined, fence, at);
  refused('DELETE', '/api/v3/customformat/600');
  refused('DELETE', '/api/v3/moviefile/1');
  refused('DELETE', '/api/v3/movie/1');
  // A search only of titles counted below the bar (search), each once, in Radarr's own MoviesSearch.
  const counted = { ...fence, search: new Set([11, 12]) };
  checkTrashRequest('POST', '/api/v3/command', { name: 'MoviesSearch', movieIds: [11, 12] }, counted, at);
  checkTrashRequest('POST', '/api/v3/command', { name: 'MoviesSearch', movieIds: [12] }, counted, at);
  const searchRefused = (body: unknown, why: string) => assert.throws(() => checkTrashRequest('POST', '/api/v3/command', body, counted, at), TrashRefused, why);
  searchRefused({ name: 'MoviesSearch', movieIds: [11, 13] }, 'a title not counted');
  searchRefused({ name: 'MoviesSearch', movieIds: [11, 11] }, 'twice');
  searchRefused({ name: 'MoviesSearch', movieIds: [] }, 'none');
  searchRefused({ name: 'MoviesSearch', movieIds: [11], monitored: true }, 'anything else in the body');
  searchRefused({ name: 'MoviesSearch', movieIds: ['11'] }, 'not an id');
  searchRefused({ name: 'EpisodeSearch', episodeIds: [11] }, "Sonarr's command in Radarr");
  searchRefused({ name: 'CutoffUnmetMoviesSearch', filterKey: 'monitored', filterValue: 'true' }, 'a search of everything below the cutoff');
  searchRefused({ name: 'MissingMoviesSearch' }, 'a search for missing titles');
  refused('POST', '/api/v3/command', { name: 'MoviesSearch', movieIds: [12] });
  refused('POST', '/api/v3/command', { name: 'RenameFiles', files: [1] });
});

test('the files are counted early, in the background, by the first tick; Fix it does not count them again', async () => {
  const { store, radarr } = await setup(MEMBER);
  await trashTick(store);
  for (let i = 0; i < 100 && !store.get('trash')?.check?.files; i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(store.get('trash')!.check!.files, 'counted before anyone opens the Quality check');
  const before = radarr.requests.filter((r) => r.path === '/api/v3/movie').length;
  await fix(store);
  assert.equal(radarr.requests.filter((r) => r.path === '/api/v3/movie').length, before, 'Fix it reads no files');
  assert.equal(store.get('trash')!.check!.files, undefined, 'S7: the count of the gaps before Fix it is not kept for the check after');
  await trashTick(store);
  for (let i = 0; i < 100 && !store.get('trash')?.check?.files; i++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(store.get('trash')!.check!.files?.radarr, { movies: 0, monitored: 0 }, 'the next tick counts again, against the gaps now');
});

test('S7: a count whose gaps changed while it ran is thrown away and counted again: never an old count on a newer check', async () => {
  const { store, radarr } = await setup(MEMBER);
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let asked = 0;
  radarr.intercept = ({ path }) => (path === '/api/v3/movie' && ++asked === 1 ? held : undefined);
  const counting = checkTrash(store, undefined, { files: true });
  while (!asked) await new Promise((r) => setTimeout(r, 5));
  // The member holds x265 back in Digger's profile themselves while the count runs.
  radarr.profiles[0].formatItems.find((i: any) => i.name === 'x265 (HD)').score = -1000;
  await checkTrash(store);
  release();
  await counting;
  assert.equal(asked, 2, 'counted again');
  assert.deepEqual(store.get('trash').check!.files?.radarr, { movies: 0, monitored: 0 }, "Digger's profile holds x265 back now: the count of the gaps before (1) is not shown");
  assert.deepEqual(store.get('trash').wanted?.radarr, { ids: [], keys: [] }, 'nor its titles kept for a search');
});

test('a press while the early count runs follows it instead of starting a second count', async () => {
  const { store, radarr } = await setup(MEMBER);
  const steps: string[] = [];
  await Promise.all([checkTrash(store, undefined, { files: true }), checkTrash(store, (p) => steps.push(p.step), { files: true })]);
  assert.equal(radarr.requests.filter((r) => r.path === '/api/v3/movie').length, 1, 'one count');
  assert.ok(steps.includes('reading'), 'the press shows the running count');
});

// A member already close to TRaSH, in the shape of a real member's settings (2026-12-20): a minimum of -1500, upgrades
// on, an upgrade cutoff score of 1950, BR-DISK at -500 on purpose, everything else blocked but x265 (HD), not set.
const CLOSE = [own(9, 'Remux + WEB 1080p', { 'x265 (HD)': 0 }, { cutoffFormatScore: 1950 }), own(10, 'Remux + WEB 2160p', { 'x265 (HD)': 0 }, { cutoffFormatScore: 3450 }), own(11, 'HD Bluray + WEB', { 'x265 (HD)': -1000 }, { cutoffFormatScore: 1800 })];

test('B: a member close to TRaSH gets one change only, x265 (HD) 0 → -1000, and no setting is touched', async () => {
  const { store, radarr } = await setup({ ...MEMBER, profiles: CLOSE }, { profiles: [] });
  const check = await checkTrash(store);
  assert.deepEqual(check.gaps.map((g) => [g.profile, g.kind, g.format, g.was, g.score]), [['Remux + WEB 1080p', 'format', 'x265 (HD)', 0, -1000], ['Remux + WEB 2160p', 'format', 'x265 (HD)', 0, -1000]]);
  await fix(store);
  const only = (p: any) => ({ ...p, formatItems: p.formatItems.map((i: any) => (i.name === 'x265 (HD)' ? { ...i, score: 'x' } : i)) });
  assert.deepEqual(radarr.profiles.map(only), CLOSE.map(only), 'nothing but the x265 (HD) score');
  assert.deepEqual(check.notes, [], 'no line to say');
  assert.deepEqual(store.get('trash').changes['radarr:9'], { url: radarr.url, name: 'Remux + WEB 1080p', scores: [{ format: 501, name: 'x265 (HD)', was: 0, set: -1000 }] }, 'the record holds only what MediaPeer set');
});

test('B: Fix it writes scores alone: upgrades off, a low upgrade cutoff score and a minimum of -10000 stay, and are said', async () => {
  const profiles = [
    own(4, 'Low Cutoff', { 'x265 (HD)': 0 }, { cutoffFormatScore: -2000 }),
    own(5, 'Upgrades Off', { LQ: 0 }, { upgradeAllowed: false }),
    own(6, 'Takes Anything', { '3D': 0 }, { minFormatScore: -10000 }),
  ];
  const { store, radarr } = await setup({ ...MEMBER, profiles }, { profiles: [] });
  const check = await checkTrash(store);
  assert.deepEqual(check.gaps.map((g) => [g.profile, g.format, g.was, g.score]), [['Low Cutoff', 'x265 (HD)', 0, -1000], ['Upgrades Off', 'LQ', 0, BLOCK_SCORE], ['Takes Anything', '3D', 0, BLOCK_SCORE]]);
  assert.deepEqual(check.notes?.map((n) => [n.profile, n.kind]), [['Upgrades Off', 'upgrades-off'], ['Takes Anything', 'accepts-all']]);
  await fix(store);
  const strip = (p: any) => ({ ...p, formatItems: p.formatItems.map((i: any) => ({ ...i, score: null })) });
  assert.deepEqual(radarr.profiles.map(strip), profiles.map(strip), 'no setting written');
  for (const c of Object.values(store.get('trash').changes)) assert.deepEqual(Object.keys(c).sort(), ['name', 'scores', 'url'], 'the record holds scores only');
  assert.equal((await checkTrash(store)).gaps.length, 0, 'met, upgrades off and all');
  await removeAllTrash(store);
  assert.deepEqual(radarr.profiles, profiles);
});

test('C: a second Fix it with nothing to change sends no search; a change back in one app searches that app only', async () => {
  const { store, radarr, sonarr } = await setup(MEMBER);
  await fix(store);
  assert.deepEqual(searches(radarr, sonarr), ['MoviesSearch', 'EpisodeSearch']);
  await fix(store);
  assert.deepEqual(searches(radarr, sonarr), ['MoviesSearch', 'EpisodeSearch'], 'nothing changed: no new search');
  radarr.profiles[0].formatItems.find((i: any) => i.name === 'x265 (HD)').score = 0;
  await fix(store);
  assert.deepEqual([searches(radarr).length, searches(sonarr).length], [2, 1], 'Radarr changed again: Radarr searched again, Sonarr not');
});

test("D: Undo takes back only MediaPeer's changes still in place; the member's edits since stay, byte for byte", async () => {
  const off = { ...MEMBER, profiles: PROFILES.map((p, i) => (i === 0 ? { ...p, upgradeAllowed: false } : p)) };
  const { store, radarr } = await setup(off);
  await fix(store);
  const hd = radarr.profiles[0];
  // The member's edits in Radarr after Fix it: another field, and one of MediaPeer's scores.
  hd.minUpgradeFormatScore = 25;
  hd.formatItems.find((i: any) => i.name === 'LQ').score = -8000;
  const edited = structuredClone(hd);
  await undoTrash(store, 'radarr', 4, () => undefined);
  const want = { ...structuredClone(off.profiles[0]), minUpgradeFormatScore: 25, formatItems: off.profiles[0]!.formatItems.map((i: any) => (i.name === 'LQ' ? { ...i, score: -8000 } : i)) };
  assert.deepEqual(radarr.profiles[0], want, "x265 (HD) back as it was; the member's LQ score and minimum upgrade score stay");
  assert.notDeepEqual(edited, want);
  // Undo everything does the same.
  radarr.profiles[1].cutoff = 3;
  await removeAllTrash(store);
  assert.equal(radarr.profiles[1].cutoff, 3, 'an edit to another field stays through Undo everything');
  assert.deepEqual({ ...radarr.profiles[1], cutoff: 7 }, { ...off.profiles[1], cutoff: 7 });
});

test("E: Undo with Radarr no longer connected says so; a profile deleted in Radarr is dropped, said once, and MediaPeer's formats still go", async () => {
  const { store, radarr, sonarr } = await setup(MEMBER);
  await fix(store);
  const arr = store.get('arr');
  store.put({ arr: { sonarr: arr.sonarr } });
  await assert.rejects(undoTrash(store, 'radarr', 4, () => undefined), /^Error: Radarr isn't connected to MediaPeer any more, so MediaPeer can't undo its changes there\. Connect it again to undo\.$/);
  await assert.rejects(removeAllTrash(store), /Radarr isn't connected to MediaPeer any more/);
  assert.deepEqual(sonarr.formats, [], 'Sonarr was still undone');
  assert.ok(store.get('trash').changes['radarr:4'], "Radarr's record kept for when it is connected again");
  store.put({ arr });
  await fix(store);
  assert.ok(store.get('trash').made.sonarr!.formats.length > 0);
  // Both Sonarr profiles deleted in Sonarr since.
  sonarr.profiles.splice(0, sonarr.profiles.length);
  await undoTrash(store, 'sonarr', 1, () => undefined);
  assert.equal(store.get('trash').note, 'HD-1080p is gone from Sonarr, so MediaPeer had nothing to undo there.');
  await removeAllTrash(store);
  assert.equal(store.get('trash').note, 'Anime is gone from Sonarr, so MediaPeer had nothing to undo there.');
  assert.deepEqual(sonarr.formats, [], "MediaPeer's formats removed, no profile uses them");
  assert.deepEqual(radarr.profiles, PROFILES);
  await checkTrash(store);
  assert.ok(store.get('trash').note, 'the note stays until the next press');
  await fix(store);
  assert.equal(store.get('trash').note, undefined, 'said once');
});

test('F: a different server at the same name is refused, for Undo and for Fix it; a format renamed since is not deleted', async () => {
  const { store, radarr, sonarr } = await setup(MEMBER);
  await fix(store);
  const other = await startFakeArr('radarr', join(dirs[dirs.length - 1]!, 'other'), {}, {}, MEMBER);
  fakes.push(other);
  store.put({ arr: { ...store.get('arr'), radarr: { url: other.url, key: other.key } } });
  await assert.rejects(undoTrash(store, 'radarr', 4, () => undefined), new RegExp(`^Error: Radarr is now connected at ${other.url}, but MediaPeer changed the one at ${radarr.url}\\. MediaPeer won't undo or delete anything on a different server\\. Connect ${radarr.url} again to undo\\. If it is the same Radarr at a new address, press "This is the same Radarr at a new address" on the Quality tab\\.$`));
  await assert.rejects(removeAllTrash(store), /MediaPeer won't undo or delete anything on a different server/);
  await assert.rejects(fix(store), /^Error: Radarr: MediaPeer changed nothing there: MediaPeer's earlier changes are on the Radarr at .*, and Radarr is connected at .* now\. Sonarr: done\.$/);
  assert.deepEqual(other.writes(), [], 'nothing written to the other server');
  // Back on the right one; Sonarr's format renamed by the member since is theirs.
  store.put({ arr: { ...store.get('arr'), radarr: { url: radarr.url, key: radarr.key } } });
  const lq = sonarr.formats.find((f) => f.name === 'LQ');
  lq.name = 'My LQ';
  await removeAllTrash(store);
  assert.deepEqual(sonarr.formats.map((f) => f.name), ['My LQ'], 'only the formats still named as MediaPeer made them are deleted');
  assert.deepEqual(radarr.profiles, PROFILES);
});

test('G: Fix it pressed while the count runs waits for it, showing its progress, changes nothing before it ends, then searches what it counted', async () => {
  const { store, radarr, sonarr } = await setup(MEMBER);
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let asked = 0;
  radarr.intercept = ({ path }) => (path === '/api/v3/movie' && ++asked === 1 ? held : undefined);
  const counting = checkTrash(store, undefined, { files: true });
  while (!asked) await new Promise((r) => setTimeout(r, 5));
  const steps: string[] = [];
  let ended = false;
  const fixing = applyTrash(store, shownOf(store.get('trash').check!), (p) => steps.push(p.step)).finally(() => (ended = true));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(ended, false, 'Fix it waits for the count');
  assert.ok(steps.includes('reading'), "the count's progress shows in Fix it's job");
  assert.deepEqual([...radarr.writes(), ...sonarr.writes()], [], 'nothing written before the count ends');
  release();
  await Promise.all([fixing, counting]);
  assert.equal(asked, 1, 'one count, followed by the press');
  assert.deepEqual(radarr.writes().filter((w) => w.path === '/api/v3/command').map((w) => w.body), [{ name: 'MoviesSearch', movieIds: [11] }]);
  assert.deepEqual(store.get('trash').check!.gaps, [], 'the gaps after Fix it stay');
  assert.equal(store.get('trash').check!.files, undefined, 'the count of the gaps before is not shown on the check after');
});

test('Fix it asks each app to search only the titles counted that it monitors; an app with none is not asked', async () => {
  const movies = MOVIES.map((m) => (m.id === 11 ? { ...m, monitored: false } : m));
  const sonarrSettings = { ...SONARR, episodes: SONARR.episodes!.map((e) => (e.id === 34 ? { ...e, monitored: false } : e)) };
  const { store, radarr, sonarr } = await setup({ ...MEMBER, movies }, sonarrSettings);
  const check = await checkTrash(store, () => undefined, { files: true });
  assert.deepEqual([check.files?.radarr, check.files?.sonarr], [{ movies: 1, monitored: 0 }, { episodes: 2, shows: 1, monitored: 1 }]);
  await applyTrash(store, shownOf(check), () => undefined);
  assert.deepEqual(radarr.writes().filter((w) => w.path === '/api/v3/command'), [], 'Radarr monitors none of them: no search');
  assert.ok(radarr.writes().some((w) => w.method === 'PUT'), 'its scores still change');
  assert.deepEqual(sonarr.writes().filter((w) => w.path === '/api/v3/command').map((w) => w.body), [{ name: 'EpisodeSearch', episodeIds: [33] }]);
  assert.deepEqual(store.get('trash').searches?.sonarr?.keys, ['episode:tvdb:81189:1:1']);
  assert.equal(store.get('trash').searches?.radarr, undefined);
});

test('Fix it after Undo everything counts again: an older count of the same gaps that the screen no longer shows is never searched', async () => {
  const { store, radarr } = await setup(MEMBER);
  await checkTrash(store, () => undefined, { files: true });
  await fix(store);
  await removeAllTrash(store);
  radarr.titles.find((m) => m.id === 11).monitored = false;
  await fix(store);
  assert.deepEqual(radarr.commands.filter((c) => c.name === 'MoviesSearch').map((c) => c.movieIds), [[11]], 'Digger, searched by the first Fix it only: not monitored any more');
});

test('Search again of a search from before this version, which named no titles, counts the titles below the bar in the profiles MediaPeer changed', async () => {
  const { store, radarr } = await setup(MEMBER, { profiles: [] });
  await fix(store);
  radarr.commands.splice(0, radarr.commands.length);
  // As 0.5.0-beta.15 left it: its cutoff-unmet search, completed.
  store.put({ trash: { ...store.get('trash'), searches: { radarr: { id: 5, startedAt: '2026-12-19T00:00:00Z', status: 'completed', endedAt: '2026-12-19T01:00:00Z' } }, looked: {} } });
  assert.equal(searchedAt(store).looked, undefined, 'it named no title: none is best available from it');
  await searchAgain(store, 'radarr', () => undefined);
  assert.deepEqual(radarr.commands.map((c) => [c.name, c.movieIds]), [['MoviesSearch', [11]]]);
  assert.deepEqual(store.get('trash').searches?.radarr?.ids, [11]);
});

test('H: Radarr failing part-way: what changed is recorded, Sonarr still done, the check still runs, and the error says it plainly', async () => {
  const { store, radarr, sonarr } = await setup(MEMBER);
  radarr.intercept = ({ method, path }) => (method === 'PUT' && path === '/api/v3/qualityprofile/5' ? 500 : undefined);
  await assert.rejects(fix(store), /^Error: Radarr: MediaPeer changed 1 of 2 profiles, then stopped: Radarr answered with an error \(500\)\. Sonarr: done\. Press Fix it again to finish\.$/);
  assert.deepEqual(Object.keys(store.get('trash').changes).sort(), ['radarr:4', 'sonarr:1', 'sonarr:2'], 'only the profiles Radarr and Sonarr took');
  const check = store.get('trash').check!;
  assert.deepEqual(check.back, [], 'no "Notifiarr or Recyclarr" for a change MediaPeer could not make');
  assert.ok(check.gaps.some((g) => g.profileId === 5), 'the re-check ran');
  assert.ok(sonarr.writes().some((w) => w.method === 'PUT'));
  radarr.intercept = ({ method, path }) => (method === 'PUT' && path === '/api/v3/qualityprofile/5' ? new Promise(() => void radarr.close()) : undefined);
  await assert.rejects(fix(store), /^Error: Radarr: MediaPeer can't tell whether Radarr took the change to WEB-1080p \+ Remux \(classic\/rare\): Radarr didn't answer\.$/, 'not read again: never "changed nothing"');
});

test("I: presses one at a time in the order made: Undo everything pressed during Fix it runs after it", async () => {
  const { store, radarr, sonarr } = await setup(MEMBER);
  const order: string[] = [];
  const shown = shownOf(await checkTrash(store));
  await Promise.all([applyTrash(store, shown, () => undefined).then(() => order.push('fix')), removeAllTrash(store).then(() => order.push('undo')), checkTrash(store).then(() => order.push('check'))]);
  assert.deepEqual(order, ['fix', 'undo', 'check']);
  assert.deepEqual(radarr.profiles, PROFILES);
  assert.deepEqual(sonarr.formats, []);
  assert.deepEqual(store.get('trash').changes, {});
});

test('J: each profile is read again just before it changes, so an edit made in Radarr meanwhile stays', async () => {
  const { store, radarr } = await setup(MEMBER);
  radarr.intercept = ({ method, path }) => {
    if (method === 'GET' && path === '/api/v3/qualityprofile/4') radarr.profiles[0].minUpgradeFormatScore = 50;
  };
  await fix(store);
  assert.equal(radarr.profiles[0].minUpgradeFormatScore, 50);
  assert.equal(radarr.profiles[0].formatItems.find((i: any) => i.name === 'x265 (HD)').score, -1000);
});

test('a store from before 0.5.0-beta.16, with whole snapshots and bare format ids, is undone the new way', async () => {
  const { store, radarr, sonarr } = await setup(MEMBER);
  await fix(store);
  const t = store.get('trash');
  // As 0.5.0-beta.15 kept it: each profile whole, as it was; the formats by id.
  const snapshots = Object.fromEntries(Object.keys(t.changes).map((k) => [k, k.startsWith('radarr') ? PROFILES.find((p) => `radarr:${p.id}` === k) : (() => { const p = structuredClone(SONARR.profiles!.find((x) => `sonarr:${x.id}` === k)); p.formatItems = sonarr.formats.map((f) => ({ format: f.id, name: f.name, score: 0 })); return p; })()]));
  const { changes: _c, made: _m, ...rest } = t;
  store.put({ trash: { ...rest, snapshots, created: { sonarr: t.made.sonarr!.formats.map((f) => f.id) } } as any });
  radarr.profiles[0].minUpgradeFormatScore = 25;
  await removeAllTrash(store);
  assert.deepEqual(radarr.profiles[0], { ...PROFILES[0], minUpgradeFormatScore: 25 });
  assert.deepEqual(radarr.profiles.slice(1), PROFILES.slice(1));
  assert.deepEqual(sonarr.formats, []);
  assert.deepEqual(sonarr.profiles, SONARR.profiles);
});

test('the last resort is a negative whole score at or above the minimum, never 0, so the gap closes', () => {
  assert.deepEqual([-1, -2, -3, -1500].map((m) => lastResort({ minFormatScore: m })), [-1, -1, -2, -1000]);
  for (const m of [-1, -2, -3, -7, -1500, -9999]) {
    const r = lastResort({ minFormatScore: m });
    assert.ok(Number.isInteger(r) && r < 0 && r >= m && !Object.is(r, -0), `min ${m}: ${r}`);
  }
  // With the minimum at -1, Fix it's score closes the gap: a second check finds nothing to do.
  const p = { id: 1, name: 'Tight', upgradeAllowed: true, minFormatScore: -1, cutoffFormatScore: 0, formatItems: [{ format: 1, name: 'x265 (HD)', score: lastResort({ minFormatScore: -1 }) }] };
  assert.deepEqual(gapsOf('radarr', [p], [{ id: 1, name: 'x265 (HD)' }]).gaps.filter((g) => g.format === 'x265 (HD)'), []);
});

test('1: Fix it writes only to the apps and changes the screen showed: a met Sonarr, or one that did not answer the check, is never touched', async () => {
  const met = { profiles: [profile(1, 'HD-1080p', { formatItems: blockFor('sonarr').map((b, i) => ({ format: 801 + i, name: b.format.name, score: BLOCK_SCORE })) })], formats: blockFor('sonarr').map((b, i) => ({ id: 801 + i, ...asArrFormat(b.format) })) };
  const { store, radarr, sonarr } = await setup(MEMBER, met);
  await fix(store);
  assert.deepEqual(sonarr.writes(), [], 'Sonarr met it: no write, no search');
  assert.ok(radarr.writes().length > 0);

  // Sonarr short of it, but it did not answer the check the screen was built from: the press leaves it alone.
  const second = await setup(MEMBER);
  second.sonarr.intercept = () => 503;
  const check = await checkTrash(second.store);
  assert.match(check.apps.find((a) => a.which === 'sonarr')!.error!, /^Sonarr answered with an error \(503\)$/);
  second.sonarr.intercept = undefined;
  await applyTrash(second.store, shownOf(check), () => undefined);
  assert.deepEqual(second.sonarr.writes(), [], 'not checked, not shown, not touched');
  assert.ok(second.radarr.writes().some((w) => w.method === 'PUT'));
});

test('1: when an app shows something other than the screen did, Fix it writes nothing anywhere, checks again and says so', async () => {
  const { store, radarr, sonarr } = await setup(MEMBER);
  const shown = shownOf(await checkTrash(store));
  // Changed in Radarr after the screen was drawn: another score at 0, a gap the screen never showed.
  radarr.profiles[1].formatItems.find((i: any) => i.name === 'x265 (HD)').score = 0;
  await assert.rejects(applyTrash(store, shown, () => undefined), /^Error: Radarr changed since this page showed it\. MediaPeer changed nothing\. Look at the Quality check again, then press Fix it\.$/);
  assert.deepEqual([...radarr.writes(), ...sonarr.writes()], [], 'nothing written to either app');
  assert.ok(store.get('trash').check!.gaps.some((g) => g.key === 'radarr:5:format:x265 (HD)'), 'the check ran again, with the new gap to show');
  // A press that names a change the app does not have now is refused the same way.
  const made = { ...shown, changes: [...shown.changes, { key: 'radarr:6:format:LQ', was: 0, score: BLOCK_SCORE }] };
  await assert.rejects(applyTrash(store, made, () => undefined), /MediaPeer changed nothing/);
  assert.deepEqual([...radarr.writes(), ...sonarr.writes()], []);
});

test('4: a failure part-way counts the formats made and only the profiles that needed a change; Undo stays while a made format is left', async () => {
  const { store, radarr, sonarr } = await setup(MEMBER);
  sonarr.intercept = ({ method, path }) => (method === 'PUT' && path.startsWith('/api/v3/qualityprofile/') ? 500 : undefined);
  await assert.rejects(fix(store), /^Error: Sonarr: MediaPeer added 4 formats and changed 0 of 2 profiles, then stopped: Sonarr answered with an error \(500\)\. Radarr: done\. Press Fix it again to finish\.$/);
  assert.deepEqual(store.get('trash').fixed && { ok: store.get('trash').fixed!.ok, failed: store.get('trash').fixed!.failed.map((f) => f.which) }, { ok: ['radarr'], failed: ['sonarr'] });
  // Sonarr's formats are there and recorded, with no profile changed: Undo everything still has them to take away.
  assert.equal(store.get('trash').made.sonarr?.formats.length, 4);
  sonarr.intercept = ({ method }) => (method === 'DELETE' ? 500 : undefined);
  await assert.rejects(removeAllTrash(store), /Sonarr: MediaPeer undid no profile, then stopped: Sonarr answered with an error \(500\)\. Press Undo everything again to finish\./);
  assert.ok(store.get('trash').made.sonarr, 'kept for the next Undo everything');
  sonarr.intercept = undefined;
  await removeAllTrash(store);
  assert.deepEqual(sonarr.formats, []);
  assert.deepEqual(radarr.profiles, PROFILES);
});

test('7: Block chosen after Fix it is not "changed back"; a score MediaPeer set and something changed is', async () => {
  const { store, radarr } = await setup(MEMBER);
  await fix(store);
  const brdisk = (await checkTrash(store)).own.find((o) => o.profileId === 4)!;
  store.put({ trash: { ...store.get('trash'), block: [brdisk.key] } });
  const check = await checkTrash(store);
  assert.deepEqual(check.gaps.map((g) => g.key), [brdisk.key]);
  assert.deepEqual(check.back, [], "the member's own Block is no tool putting settings back");
  radarr.profiles[1].formatItems.find((i: any) => i.name === '3D').score = 0;
  assert.deepEqual((await checkTrash(store)).back, ['radarr']);
});

test('S3: a score MediaPeer set, changed since by the member to 50, then Block chosen on it, is not "changed back"', async () => {
  const { store, radarr } = await setup(MEMBER);
  await fix(store);
  radarr.profiles[0].formatItems.find((i: any) => i.name === 'x265 (HD)').score = 50;
  const x265 = (await checkTrash(store)).own.find((o) => o.profileId === 4 && o.format === 'x265 (HD)')!;
  assert.equal(x265.score, 50);
  const check = await chooseOwn(store, x265.key, true, () => undefined);
  assert.deepEqual(check.gaps.map((g) => [g.key, g.was]), [[x265.key, 50]]);
  assert.deepEqual(check.back, [], 'a Block the member chose is theirs, not a tool putting a score back');
});

test('5: a search MediaPeer could not ask about is asked again next tick, never ended; one the app no longer knows ends unknown, with Search again', async () => {
  const { store, radarr, sonarr } = await setup(MEMBER);
  await fix(store);
  radarr.intercept = ({ path }) => (path.startsWith('/api/v3/command/') ? 503 : undefined);
  // Sonarr restarted: it answers that it does not know the command.
  sonarr.intercept = ({ path }) => (path.startsWith('/api/v3/command/') ? 404 : undefined);
  await trashTick(store);
  assert.equal(store.get('trash').searches?.radarr?.endedAt, undefined, 'a failed read of the command is not its end');
  radarr.intercept = undefined;
  await trashTick(store);
  assert.equal(store.get('trash').searches?.radarr?.status, 'completed');
  await assert.rejects(searchAgain(store, 'radarr', () => undefined), /no search for better copies to send again/, 'completed: nothing to send again');

  sonarr.commands.splice(0, sonarr.commands.length);
  assert.equal(store.get('trash').searches?.sonarr?.status, 'unknown');
  assert.ok(store.get('trash').searches?.sonarr?.endedAt);
  assert.ok(!Object.keys(searchedAt(store).looked ?? {}).some((k) => k.startsWith('episode:')), 'nothing is best available from it');
  sonarr.intercept = undefined;
  await searchAgain(store, 'sonarr', () => undefined);
  assert.deepEqual(sonarr.commands.map((c) => [c.name, c.episodeIds]), [['EpisodeSearch', [33, 34]]], 'sent again, once, for the same titles');
});

test("5: a search that did not start is recorded so, Fix it's error says Search again, and Search again sends it", async () => {
  const { store, radarr } = await setup(MEMBER, { profiles: [] });
  radarr.intercept = ({ method, path }) => (method === 'POST' && path === '/api/v3/command' ? 500 : undefined);
  await assert.rejects(fix(store), /^Error: Radarr: MediaPeer changed 2 of 2 profiles, but Radarr's search for better copies didn't start: Radarr answered with an error \(500\)\. Sonarr: done\. Press Search again on the Quality tab\.$/);
  assert.equal(store.get('trash').searches?.radarr?.status, 'not started');
  radarr.intercept = undefined;
  await searchAgain(store, 'radarr', () => undefined);
  assert.deepEqual(radarr.commands.filter((c) => c.name === 'MoviesSearch').map((c) => c.movieIds), [[11]]);
});

test("9: the count of reduced-quality copies uses the bar's own rule: an x265 copy with HDR or Dolby Vision is not one", async () => {
  const hdr = [
    movie(11, 4, 'Digger.2026.REPACK.1080p.WEBRip.HEVC.10bit.AAC5.1-LuCYs', '1920x1080'),
    movie(14, 4, 'Bright.Lake.2024.1080p.WEB-DL.DV.HDR.x265-GRP', '1920x1080'),
    { ...movie(15, 4, '', '1920x1080'), movieFile: { id: 15, relativePath: 'Bright Lake (2024)/Bright Lake (2024) x265.mkv', mediaInfo: { resolution: '1920x1080', videoCodec: 'x265', videoDynamicRangeType: 'HDR10' } } },
    { ...movie(16, 4, '', '1920x1080'), movieFile: { id: 16, relativePath: 'Dim Lake (2024)/Dim Lake (2024).mkv', mediaInfo: { resolution: '1920x1080', videoCodec: 'x265', videoDynamicRangeType: '' } } },
  ];
  const { store } = await setup({ ...MEMBER, movies: hdr }, { profiles: [] });
  const check = await checkTrash(store, () => undefined, { files: true });
  assert.deepEqual(check.files?.radarr, { movies: 2, monitored: 2 }, 'Digger, and the renamed x265 copy measured without HDR; not the two with HDR or Dolby Vision');
});

test('S4: a write Radarr or Sonarr took whose answer was lost is read again and recorded as made: a profile, a format, a search, an Undo', async () => {
  const { store, radarr, sonarr } = await setup(MEMBER);
  // Each kind of write is taken, then its answer lost, once.
  const lose = (arr: FakeArr, ...writes: string[]) => {
    const left = new Set(writes);
    arr.drop = ({ method, path }) => left.delete(`${method} ${path.replace(/\d+$/, 'N')}`);
  };
  lose(radarr, 'PUT /api/v3/qualityprofile/N', 'POST /api/v3/command');
  lose(sonarr, 'POST /api/v3/customformat');
  await fix(store);
  const t = store.get('trash');
  assert.deepEqual(t.fixed?.failed, [], 'nothing failed: each change was made');
  assert.deepEqual(t.fixed?.ok, ['radarr', 'sonarr']);
  assert.deepEqual(t.changes['radarr:4']!.scores.map((x) => [x.name, x.was, x.set]), [['x265 (HD)', 0, -1000], ['LQ', 0, BLOCK_SCORE]], 'the profile whose answer was lost is recorded');
  assert.deepEqual(t.made.sonarr?.formats.map((f) => f.name), blockFor('sonarr').map((b) => b.format.name), 'the format whose answer was lost is recorded as made');
  assert.notEqual(t.searches?.radarr?.status, 'not started', 'the search whose answer was lost is the one Radarr runs');
  assert.ok(t.searches?.radarr?.id);
  lose(radarr, 'PUT /api/v3/qualityprofile/N');
  lose(sonarr, 'DELETE /api/v3/customformat/N');
  await removeAllTrash(store);
  assert.deepEqual(radarr.profiles, PROFILES, 'Undo puts back the profile whose answer was lost');
  assert.deepEqual(sonarr.formats, [], 'and takes away the format whose answer was lost');
  assert.deepEqual(store.get('trash').changes, {});
});

test("S4: a profile change whose answer was lost and that can't be read again: MediaPeer says it can't tell, and keeps it pending for Undo", async () => {
  const { store, radarr } = await setup(MEMBER);
  let lost = false;
  radarr.drop = ({ method, path }) => !lost && method === 'PUT' && path === '/api/v3/qualityprofile/5' && (lost = true);
  radarr.intercept = ({ method, path }) => (lost && method === 'GET' && path.startsWith('/api/v3/qualityprofile') ? 503 : undefined);
  await assert.rejects(fix(store), /^Error: Radarr: MediaPeer changed 1 of 2 profiles\. MediaPeer can't tell whether Radarr took the change to WEB-1080p \+ Remux \(classic\/rare\): Radarr didn't answer\. Sonarr: done\.$/);
  const pending = store.get('trash').changes['radarr:5'];
  assert.deepEqual(pending?.scores.map((x) => [x.name, x.was, x.set]), [['LQ (Release Title)', 0, BLOCK_SCORE], ['3D', 0, BLOCK_SCORE]], 'what MediaPeer sent is kept');
  assert.equal(pending?.unsure?.length, 2, 'as not known to be taken');
  radarr.intercept = undefined;
  await removeAllTrash(store);
  assert.deepEqual(radarr.profiles, PROFILES, 'Radarr had taken it: Undo puts it back');
  assert.deepEqual(store.get('trash').changes, {});
});

test("S4: a profile change Radarr didn't take, its answer lost and not read again: pending until Radarr answers, then dropped, with no blame", async () => {
  const { store, radarr } = await setup(MEMBER);
  let failed = false;
  radarr.intercept = ({ method, path }) => {
    if (method === 'PUT' && path === '/api/v3/qualityprofile/5') return (failed = true), 500;
    return failed && method === 'GET' && path.startsWith('/api/v3/qualityprofile') ? 503 : undefined;
  };
  await assert.rejects(fix(store), /Radarr: MediaPeer changed 1 of 2 profiles\. MediaPeer can't tell whether Radarr took the change to WEB-1080p \+ Remux \(classic\/rare\)/);
  assert.ok(store.get('trash').changes['radarr:5']?.unsure);
  radarr.intercept = undefined;
  const check = await checkTrash(store);
  assert.equal(store.get('trash').changes['radarr:5'], undefined, 'Radarr answers: nothing of it was taken, so nothing is recorded');
  assert.deepEqual(check.back, [], 'no "Notifiarr or Recyclarr" for a change MediaPeer could not make');
  assert.ok(check.gaps.some((g) => g.profileId === 5), 'the gap is still there to fix');
});

test('S4: a write that was not made, its answer lost, is not recorded, and the words say what changed', async () => {
  const { store, radarr } = await setup(MEMBER);
  radarr.intercept = ({ method, path }) => (method === 'PUT' && path === '/api/v3/qualityprofile/5' ? new Promise<number>((r) => setTimeout(() => r(500), 5)) : undefined);
  await assert.rejects(fix(store), /Radarr: MediaPeer changed 1 of 2 profiles, then stopped/);
  assert.deepEqual(Object.keys(store.get('trash').changes).filter((k) => k.startsWith('radarr:')), ['radarr:4']);
});

test('R2: two default Radarrs with a Recyclarr-made LQ at the same id are not the same Radarr when its conditions differ; the same one moved is', async () => {
  const lq = { id: 1, ...asArrFormat(blockFor('radarr').find((b) => b.file === 'lq')!.format) };
  const fresh = (id: number, name: string) => profile(id, name, { formatItems: [{ format: 1, name: 'LQ', score: 0 }] });
  const { store, radarr } = await setup({ profiles: [fresh(1, 'Any'), fresh(4, 'HD-1080p')], formats: [lq] }, { profiles: [] });
  await fix(store);
  const dir = dirs.at(-1)!;
  const arr = store.get('arr');
  // Another Radarr: id for id and name for name the same, but its LQ matches other release names.
  const other = await startFakeArr('radarr', join(dir, 'other'), {}, {}, { profiles: radarr.profiles, formats: radarr.formats.map((f) => (f.id === 1 ? { ...f, specifications: f.specifications.slice(1) } : f)) });
  fakes.push(other);
  store.put({ arr: { ...arr, radarr: { url: other.url, key: other.key } } });
  await assert.rejects(moveTrash(store, 'radarr', () => undefined), /^Error: MediaPeer can't tell that this is the same Radarr: its custom formats differ \(LQ, id 1, is not the same on both\)\. MediaPeer changed nothing\.$/);
  await assert.rejects(removeAllTrash(store), /Radarr is now connected at/);
  assert.deepEqual(other.writes(), []);
  // The very same Radarr at a new address.
  const moved = await startFakeArr('radarr', join(dir, 'moved'), {}, {}, { profiles: radarr.profiles, formats: radarr.formats });
  fakes.push(moved);
  store.put({ arr: { ...arr, radarr: { url: moved.url, key: moved.key } } });
  await moveTrash(store, 'radarr', () => undefined);
  await removeAllTrash(store);
  assert.deepEqual(moved.profiles, [fresh(1, 'Any'), fresh(4, 'HD-1080p')], 'Undo on the moved Radarr puts it back as it was');
  assert.deepEqual(moved.formats.map((f) => f.name), ['LQ'], "the formats MediaPeer made there go; the member's LQ stays");
});

test("S1: an anime title's x265 copy is not counted, as the bar shares it (Sonarr's anime series type, or the genres); the profiles holding anime are kept", async () => {
  // Paper Engine as an anime series whose x265 copies come from a group TRaSH doesn't list as LQ.
  const anime = { ...SONARR, series: SONARR.series!.map((x) => (x.id === 22 ? { ...x, seriesType: 'anime' } : x)), episodeFiles: SONARR.episodeFiles!.map((f) => ({ ...f, sceneName: f.sceneName?.replace('MeGusta', 'PAPERCREW') })) };
  const movies = MOVIES.map((m) => (m.id === 11 ? { ...m, genres: ['Animation', 'Drama'] } : m));
  const { store } = await setup({ ...MEMBER, movies }, anime);
  const check = await checkTrash(store, () => undefined, { files: true });
  assert.deepEqual({ radarr: check.files?.radarr, sonarr: check.files?.sonarr }, { radarr: { movies: 0, monitored: 0 }, sonarr: { episodes: 0, shows: 0, monitored: 0 } });
  assert.deepEqual(store.get('trash').titles?.anime, { radarr: [4], sonarr: [1] });
});

test("S8: the titles Radarr and Sonarr don't monitor are kept, an x265 episode's own monitoring included", async () => {
  const movies = MOVIES.map((m) => (m.id === 11 ? { ...m, monitored: false, imdbId: 'tt0000011' } : { ...m, monitored: true }));
  const sonarr = { ...SONARR, episodeFiles: SONARR.episodeFiles!.map((f) => ({ ...f, sceneName: f.sceneName?.replace('MeGusta', 'PAPERCREW') })), series: SONARR.series!.map((x) => ({ ...x, monitored: x.id !== 21 })), episodes: SONARR.episodes!.map((e, i) => ({ ...e, seasonNumber: 1, episodeNumber: (i % 2) + 1, monitored: e.id !== 34 })) };
  const { store } = await setup({ ...MEMBER, movies }, sonarr);
  await checkTrash(store, () => undefined, { files: true });
  assert.deepEqual(store.get('trash').titles?.unmonitored.sort(), ['episode:tvdb:81189:1:2', 'movie:imdb:tt0000011', 'movie:tmdb:7011', 'show:tvdb:76107']);
});

test('S6: an app where Fix it only adds formats is recorded as that, for Done: formats added, no profile changed, no search', async () => {
  const sonarrFormats = blockFor('sonarr').filter((b) => b.file !== 'x265-hd').map((b, i) => ({ id: 701 + i, ...asArrFormat(b.format) }));
  const anime = profile(2, 'Anime', { minFormatScore: -1500, formatItems: sonarrFormats.map((f) => ({ format: f.id, name: f.name, score: f.name === 'BR-DISK' ? -500 : BLOCK_SCORE })) });
  const { store, sonarr } = await setup(MEMBER, { profiles: [anime], formats: sonarrFormats });
  const check = await checkTrash(store);
  assert.deepEqual(check.gaps.filter((g) => g.which === 'sonarr'), [], 'an anime profile keeps x265: no score to change');
  assert.deepEqual(check.apps.find((a) => a.which === 'sonarr')?.missing, ['x265 (HD)']);
  await applyTrash(store, shownOf(check), () => undefined);
  assert.deepEqual(store.get('trash').fixed?.did, { radarr: { made: 0, changed: 2 }, sonarr: { made: 1, changed: 0 } });
  assert.deepEqual(searches(sonarr), [], 'no score changed in Sonarr: no search there');
});
