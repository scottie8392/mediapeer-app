import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { openStore } from '../../src/store.ts';
import { applyTrash, checkTrash, removeAllTrash, searchedAt, trashBlocksJoining, trashTick, undoTrash } from '../../src/trashRun.ts';
import { asArrFormat, BLOCK_SCORE, blockFor, checkTrashRequest, TrashRefused } from '../../src/trashMatch.ts';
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
  episodes: [{ id: 31, seriesId: 21, episodeFileId: 41 }, { id: 32, seriesId: 21, episodeFileId: 42 }, { id: 33, seriesId: 22, episodeFileId: 43 }, { id: 34, seriesId: 22, episodeFileId: 44 }],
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
const searches = (...arrs: FakeArr[]) => arrs.flatMap((a) => a.commands).filter((c) => /Search$/.test(c.name)).map((c) => c.name);

test('the check reads settings, not files: 2 files below the bar, 5 gaps across 3 profiles, all 5 listed; files only counted', async () => {
  const { store, radarr, sonarr } = await setup(MEMBER);
  const check = await checkTrash(store, () => undefined, { files: true });
  assert.deepEqual(check.gaps.filter((g) => g.which === 'radarr').map((g) => g.words), [
    "x265 re-encodes at HD aren't held back for a better copy in HD-1080p (Radarr)",
    "Copies from poor-quality groups aren't blocked in HD-1080p (Radarr)",
    "Copies with poor-quality release names aren't blocked in WEB-1080p + Remux (classic/rare) (Radarr)",
    "3D copies aren't blocked in WEB-1080p + Remux (classic/rare) (Radarr)",
    'Blocked copies can still download in Any (Radarr): its minimum score is too low',
  ]);
  assert.deepEqual(check.own.map((o) => o.words), PROFILES.map((p) => `Your ${p.name} profile allows raw disc copies on purpose (scored -500)`));
  assert.ok(check.own.every((o) => !o.block), 'Keep is the default');
  assert.equal(check.back, false);
  // Of the files: Digger (x265 in a profile that lets it in); not the YTS copy, which its profile already blocks; not
  // classic Doctor Who; the x265 show's 2 episodes.
  assert.deepEqual(check.files && { radarr: check.files.radarr, sonarr: check.files.sonarr }, { radarr: { movies: 1 }, sonarr: { episodes: 2, shows: 1 } });
  assert.ok(!check.gaps.some((g) => g.profile === 'Anime' && g.format === 'x265 (HD)'), 'an anime profile keeps x265');
  assert.deepEqual([...radarr.writes(), ...sonarr.writes()], [], 'a check writes nothing');
});

test('Fix it: x265 at -1000 with a minimum of -1500, the rest blocked, nothing else; own formats, scores, qualities and minimum byte for byte; Undo and Remove everything put each profile back', async () => {
  const { store, radarr, sonarr } = await setup(MEMBER);
  const steps: string[] = [];
  const after = await applyTrash(store, (p) => steps.push(p.step));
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
  assert.equal(classic.upgradeAllowed, true);
  assert.equal(any.minFormatScore, BLOCK_SCORE + 1, 'only a minimum that lets -10000 through is raised');
  assert.equal(score(any, 'x265 (HD)'), BLOCK_SCORE, 'a member who already blocks x265 keeps it blocked');
  const strip = (p: any) => ({ ...p, minFormatScore: null, formatItems: p.formatItems.map((i: any) => ({ ...i, score: null })) });
  assert.deepEqual(radarr.profiles.map(strip), PROFILES.map(strip), 'everything else in each profile is as it was');
  assert.equal(radarr.writes().filter((w) => w.method === 'PUT').length, 3);
  assert.deepEqual(sonarr.formats.map((f) => f.name), blockFor('sonarr').map((b) => b.format.name), "Sonarr had none of TRaSH's formats: they are made");
  assert.equal(sonarr.profiles[0].formatItems.find((i: any) => i.name === 'x265 (HD)').score, BLOCK_SCORE, 'a minimum of 0 chose strict: x265 blocked');
  assert.equal(sonarr.profiles[1].formatItems.find((i: any) => i.name === 'x265 (HD)').score, 0, 'the Anime profile keeps x265');

  assert.deepEqual(searches(radarr, sonarr), ['CutoffUnmetMoviesSearch', 'CutoffUnmetEpisodeSearch'], "each app's own search for better copies, once");

  await undoTrash(store, 'radarr', 4, () => undefined);
  assert.deepEqual(radarr.profiles[0], PROFILES[0], 'Undo puts the profile back byte for byte');
  await removeAllTrash(store);
  assert.deepEqual(radarr.profiles, PROFILES, 'Remove everything puts every profile back');
  assert.deepEqual(radarr.formats, [...TRASH, NOT_ENGLISH]);
  assert.deepEqual(sonarr.formats, [], 'only the formats MediaPeer made are taken away');
  assert.deepEqual(sonarr.profiles, SONARR.profiles);
  assert.deepEqual(store.get('trash').snapshots, {});
});

test("upgrades turned on where off; each app's own cutoff search sent once and followed by its command status, no search of MediaPeer's own", async () => {
  const off = { ...MEMBER, profiles: PROFILES.map((p, i) => (i === 1 ? { ...p, upgradeAllowed: false } : p)) };
  const { store, radarr, sonarr } = await setup(off);
  assert.equal(await trashBlocksJoining(store), true, 'short of the minimum: no group yet');
  assert.ok((await checkTrash(store)).gaps.some((g) => g.kind === 'upgrades' && g.profileId === 5));
  const steps: string[] = [];
  await applyTrash(store, (p) => steps.push(p.step));
  assert.ok(steps.includes('searching'));
  assert.equal(radarr.profiles[1].upgradeAllowed, true, 'a copy needs upgrades on to be swapped');
  assert.deepEqual(radarr.writes().filter((w) => w.path === '/api/v3/command').map((w) => w.body), [{ name: 'CutoffUnmetMoviesSearch', filterKey: 'monitored', filterValue: 'true' }]);
  assert.deepEqual(sonarr.writes().filter((w) => w.path === '/api/v3/command').map((w) => w.body), [{ name: 'CutoffUnmetEpisodeSearch', monitored: true }]);
  assert.deepEqual(searchedAt(store), {}, 'not ended yet as far as MediaPeer knows');
  await trashTick(store);
  await trashTick(store);
  assert.equal(searches(radarr, sonarr).length, 2, 'no search is sent again');
  const done = searchedAt(store);
  assert.ok(done.movie && done.episode, 'each search ended, by its own command status');
  assert.equal(store.get('trash').searches?.radarr?.status, 'completed');
  assert.equal(await trashBlocksJoining(store), false, 'at the minimum: free to start or join a group');
  await undoTrash(store, 'radarr', 5, () => undefined);
  assert.equal(await trashBlocksJoining(store), true, 'undone: the Quality check comes back (nobody is put out of a group)');
  assert.deepEqual(Object.keys(searchedAt(store)), ['episode'], "undone in Radarr: its movies are held to the age rule alone");
  await removeAllTrash(store);
  assert.deepEqual(radarr.profiles, off.profiles);
});

test('a gap that comes back later (a sync from Notifiarr or Recyclarr, a hand edit) shows as changed back; Block on a score set on purpose', async () => {
  const { store, radarr } = await setup(MEMBER);
  await applyTrash(store, () => undefined);
  radarr.profiles[0].formatItems.find((i: any) => i.name === 'x265 (HD)').score = 0;
  store.put({ trash: { ...store.get('trash'), check: { ...store.get('trash').check!, at: '2026-01-01T00:00:00.000Z' } } });
  await trashTick(store);
  const check = store.get('trash').check!;
  assert.equal(check.back, true);
  assert.deepEqual(check.gaps.map((g) => g.key), ['radarr:4:format:x265 (HD)']);

  const brdisk = check.own.find((o) => o.profileId === 5)!;
  store.put({ trash: { ...store.get('trash'), block: [brdisk.key] } });
  await applyTrash(store, () => undefined);
  assert.equal(radarr.profiles[1].formatItems.find((i: any) => i.name === 'BR-DISK').score, BLOCK_SCORE, 'Block chosen');
  assert.equal(radarr.profiles[0].formatItems.find((i: any) => i.name === 'BR-DISK').score, -500, 'Keep elsewhere');
  await removeAllTrash(store);
  assert.deepEqual(radarr.profiles, PROFILES);
});

test("the TRaSH client's fence: only the block's formats, known profiles, formats it made, and the app's own cutoff search", () => {
  const fence = { which: 'radarr' as const, profiles: new Set([4]), created: [9] };
  const refused = (m: string, p: string, b?: unknown) => assert.throws(() => checkTrashRequest(m, p, b, fence), TrashRefused);
  checkTrashRequest('POST', '/api/v3/customformat', { name: 'LQ' }, fence);
  refused('POST', '/api/v3/customformat', { name: 'Language: Not English' });
  refused('POST', '/api/v3/customformat', { name: 'Upscaled' });
  checkTrashRequest('PUT', '/api/v3/qualityprofile/4', { id: 4 }, fence);
  refused('PUT', '/api/v3/qualityprofile/5', { id: 5 });
  refused('PUT', '/api/v3/customformat/600', { id: 600 });
  checkTrashRequest('DELETE', '/api/v3/customformat/9', undefined, fence);
  refused('DELETE', '/api/v3/customformat/600');
  refused('DELETE', '/api/v3/moviefile/1');
  refused('DELETE', '/api/v3/movie/1');
  checkTrashRequest('POST', '/api/v3/command', { name: 'CutoffUnmetMoviesSearch', filterKey: 'monitored', filterValue: 'true' }, fence);
  refused('POST', '/api/v3/command', { name: 'CutoffUnmetEpisodeSearch', monitored: true });
  refused('POST', '/api/v3/command', { name: 'MoviesSearch', movieIds: [12] });
  refused('POST', '/api/v3/command', { name: 'RenameFiles', files: [1] });
});

test('the files are counted early, in the background, by the first tick; Fix it does not count them again', async () => {
  const { store, radarr } = await setup(MEMBER);
  await trashTick(store);
  for (let i = 0; i < 100 && !store.get('trash')?.check?.files; i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(store.get('trash')!.check!.files, 'counted before anyone opens the Quality check');
  const before = radarr.requests.filter((r) => r.path === '/api/v3/movie').length;
  await applyTrash(store, () => undefined);
  assert.equal(radarr.requests.filter((r) => r.path === '/api/v3/movie').length, before, 'Fix it reads no files');
  assert.ok(store.get('trash')!.check!.files, 'the count is kept');
});

test('a press while the early count runs follows it instead of starting a second count', async () => {
  const { store, radarr } = await setup(MEMBER);
  const steps: string[] = [];
  await Promise.all([checkTrash(store, undefined, { files: true }), checkTrash(store, (p) => steps.push(p.step), { files: true })]);
  assert.equal(radarr.requests.filter((r) => r.path === '/api/v3/movie').length, 1, 'one count');
  assert.ok(steps.includes('reading'), 'the press shows the running count');
});
