// The TRaSH minimum's work against the member's Radarr and Sonarr (trashMatch.ts): the check, the one press that
// closes every gap, Undo of one profile, Undo everything, and following each app's search for better copies.
// Every write to Radarr and Sonarr, and every check that stores what it read, runs in one lane per store, one at a time
// in the order asked: a press during another runs after it.
import { ARR_NAME } from './arr.ts';
import type { ArrServer, Which } from './arr.ts';
import type { Progress, Report } from './jobs.ts';
import type { Store } from './store.ts';
import { ArrFailed, asArrFormat, blockFor, blockNames, changedFrom, closeGaps, gapsKey, gapsOf, legacyChanges, notSameApp, parseTrash, printOf, revert, sameAsShown, sameServer, SEARCH, searchBody, SETTINGS, shownOf, trashClient, TrashRefused } from './trashMatch.ts';
import type { AppCheck, Changed, Files, Fixed, Titles, Setting, Shown, Format, Gap, Note, Own, Profile, Search, TrashCheck, TrashState, Wanted } from './trashMatch.ts';
import { barFormat, isAnime } from './quality.ts';
import type { Quality } from './domain.ts';
import { isRecord } from './domain.ts';

const APPS: Which[] = ['radarr', 'sonarr'];
// How often the sync reads the profiles again, so a gap made in Radarr or Sonarr shows.
export const RECHECK_MS = 15 * 60_000;
const ENDED = ['completed', 'failed', 'aborted', 'cancelled', 'orphaned'];

const trashOf = (store: Store): TrashState => parseTrash(store.get('trash'), (w) => store.get('arr')[w]?.url);
// A store from before 0.5.0-beta.16 written in today's shape, so its records stay with the servers connected at the
// upgrade (parseTrash) and never follow an address changed later.
export function pinTrash(store: Store): void {
  const raw: unknown = store.get('trash');
  if (isRecord(raw) && !isRecord(raw.changes)) store.put({ trash: trashOf(store) });
}
const put = (store: Store, change: Partial<TrashState>) => store.put({ trash: { ...trashOf(store), ...change } });
const servers = (store: Store) => APPS.flatMap((which) => (store.get('arr')[which] ? [[which, store.get('arr')[which]!] as [Which, ArrServer]] : []));
const keysOf = (store: Store, which: Which) => Object.keys(trashOf(store).changes).filter((k) => k.startsWith(`${which}:`));
// The server MediaPeer's records in an app are for, if it has any.
const recordedUrl = (store: Store, which: Which): string | undefined => {
  const t = trashOf(store);
  return keysOf(store, which).map((k) => t.changes[k]!.url)[0] ?? t.made[which]?.url;
};

const lanes = new WeakMap<Store, Promise<unknown>>();
function inLane<T>(store: Store, work: () => Promise<T>): Promise<T> {
  const run = (lanes.get(store) ?? Promise.resolve()).then(work);
  lanes.set(store, run.catch(() => undefined));
  return run;
}

// A client fenced to what this work may write: the profiles named, the formats MediaPeer made, on the server url.
function client(store: Store, which: Which, server: ArrServer, { profiles = [], url = recordedUrl(store, which) ?? server.url, settings = [], scores = [], search = [] }: { profiles?: number[]; url?: string; settings?: Setting[]; scores?: number[]; search?: number[] } = {}) {
  return trashClient(which, server, { which, url, profiles: new Set(profiles), made: trashOf(store).made[which]?.formats.map((f) => f.id) ?? [], settings, scores, search: new Set(search) });
}
// An app's profiles and formats, read now; MediaPeer's records in it made sure of on the way (settle), and the app's
// print kept when it is read at the server its records are for (notSameApp).
async function readApp(store: Store, which: Which, server: ArrServer) {
  const call = client(store, which, server);
  const [profiles, formats] = await Promise.all([call('GET', '/api/v3/qualityprofile'), call('GET', '/api/v3/customformat')]);
  const read = { profiles: profiles as Profile[], formats: formats as Format[] };
  settle(store, which, server.url, read);
  keepPrint(store, which, server.url, read);
  return read;
}
function keepPrint(store: Store, which: Which, url: string, read: { profiles: Profile[]; formats: Format[] }): void {
  const t = trashOf(store);
  const at = recordedUrl(store, which);
  if (!at || !sameServer(at, url) || keysOf(store, which).some((k) => t.changes[k]!.legacy)) return;
  const print = printOf(read.profiles, read.formats);
  if (JSON.stringify(print) !== JSON.stringify(t.prints?.[which])) put(store, { prints: { ...t.prints, [which]: print } });
}

// Whether an app has records settle has yet to make sure of.
const unsettled = (store: Store, which: Which) => {
  const t = trashOf(store);
  const made = t.made[which];
  return keysOf(store, which).some((k) => t.changes[k]!.legacy || t.changes[k]!.unsure) || Boolean(made && made.formats.some((f) => !f.name));
};
// MediaPeer's records in an app made sure of, as the app answers at url (read), in the lane: a record from before
// 0.5.0-beta.16 on this server becomes what that version's Fix it changed (legacyChanges); a score MediaPeer can't tell
// was taken (unsure) stays recorded only if the app holds it; a format made then whose name was not kept takes its name
// here, when it is one of the block's. A record whose server is not known, or another one,
// stays as it is: only the member's press moves it (moveTrash). moved: that press, every record matched.
function settle(store: Store, which: Which, url: string, read: { profiles: Profile[]; formats: Format[] }, moved = false): void {
  if (!unsettled(store, which) && !moved) return;
  const t = trashOf(store);
  const mine = Object.entries(t.changes).filter(([k]) => k.startsWith(`${which}:`));
  const made = t.made[which];
  const here = (was: string) => (moved ? url : was);
  const changes = { ...t.changes };
  for (const [key, c] of mine) {
    const at = here(c.url);
    if (!sameServer(at, url)) continue;
    const now = read.profiles.find((p) => p.id === Number(key.split(':')[1]));
    if (c.unsure) {
      const { unsure, ...sure } = c;
      const held = (x: Changed['scores'][number]) => !unsure.includes(x.format) || now?.formatItems.find((i) => i.format === x.format)?.score === x.set;
      const scores = sure.scores.filter(held);
      if (scores.length || SETTINGS.some((k) => sure[k])) changes[key] = { ...sure, url: at, scores };
      else delete changes[key];
    } else if (!c.legacy) changes[key] = { ...c, url: at };
    else {
      // A record from before 0.5.0-beta.16 in which nothing that version wrote is left (or whose profile is gone)
      // has nothing to undo: it goes, so no empty row says "Changed by MediaPeer".
      const found = now && legacyChanges(which, at, c.legacy, now, read.formats, t.block);
      if (found) changes[key] = found;
      else delete changes[key];
    }
  }
  const madeAt = made && here(made.url);
  const named = (m: Format) => (m.name ? m : { ...m, name: blockNames(which).find((n) => read.formats.some((f) => f.id === m.id && f.name === n)) ?? '' });
  put(store, { changes, ...(made && madeAt && sameServer(madeAt, url) && { made: { ...t.made, [which]: { url: madeAt, formats: made.formats.map(named) } } }) });
}

// The member says the app connected now is the same Radarr or Sonarr MediaPeer changed, at a new address. It is taken
// as the same only when it matches what MediaPeer kept of that app (notSameApp); then MediaPeer's records move to it.
// Otherwise it says what does not match and changes nothing.
export function moveTrash(store: Store, which: Which, report: Report): Promise<TrashCheck> {
  return inLane(store, async () => {
    report({ step: 'checking', which });
    const server = store.get('arr')[which];
    if (!server) throw new Error(notConnected(which));
    const t = trashOf(store);
    const mine = Object.entries(t.changes).filter(([k]) => k.startsWith(`${which}:`));
    const read = await readApp(store, which, server);
    const miss = notSameApp(which, mine, t.made[which], t.prints?.[which], read.profiles, read.formats);
    if (miss) throw new Error(`MediaPeer can't tell that this is the same ${ARR_NAME[which]}: ${miss}. MediaPeer changed nothing.`);
    settle(store, which, server.url, read, true);
    keepPrint(store, which, server.url, read);
    return readCheck(store, report);
  });
}

// Why an app stopped, or could not be checked, in plain words.
function why(which: Which, err: unknown): string {
  const app = ARR_NAME[which];
  if (err instanceof ArrFailed) {
    if (err.status === 401 || err.status === 403) return `${app} refused MediaPeer's key (${err.status})`;
    return err.status === undefined ? `${app} didn't answer` : `${app} answered with an error (${err.status})`;
  }
  if (err instanceof TrashRefused) return 'MediaPeer stopped itself before a change it is not allowed to make';
  return (err as Error).message;
}
const notConnected = (which: Which) => `${ARR_NAME[which]} isn't connected to MediaPeer any more, so MediaPeer can't undo its changes there. Connect it again to undo.`;
const otherServer = (which: Which, now: string, was: string) => {
  const app = ARR_NAME[which];
  const same = `If it is the same ${app} at a new address, press "This is the same ${app} at a new address" on the Quality tab.`;
  return was
    ? `${app} is now connected at ${now}, but MediaPeer changed the one at ${was}. MediaPeer won't undo or delete anything on a different server. Connect ${was} again to undo. ${same}`
    : `MediaPeer can't tell whether the ${app} at ${now} is the one it changed before version 0.5.0-beta.16, so it won't undo or delete anything there. ${same}`;
};

// A file as Radarr and Sonarr describe it: the release it came from, else its own name, and what they measured.
type ArrFile = { relativePath?: string; sceneName?: string; mediaInfo?: { resolution?: string; videoCodec?: string; videoDynamicRange?: string; videoDynamicRangeType?: string } };
function fileQuality(f: ArrFile): Quality {
  const release = f.sceneName || (f.relativePath ?? '').split('/').pop()!.replace(/\.[a-z0-9]{2,4}$/i, '');
  const [width, height] = (f.mediaInfo?.resolution ?? '').split('x').map(Number);
  const range = f.mediaInfo?.videoDynamicRangeType ?? f.mediaInfo?.videoDynamicRange;
  const codec = f.mediaInfo?.videoCodec;
  return { release, width: width || 0, height: height || 0, ...(codec && { codec: /x265|h\.?265|hevc/i.test(codec) ? 'hevc' : codec.toLowerCase() }), ...(range !== undefined && { hdr: range !== '' }) };
}
// Whether a file is a reduced-quality copy by the bar's own rule (barFormat, anime included) that its profile is held to
// (targets: which:profileId:format): Fix it would have it swapped.
const below = (targets: ReadonlySet<string>, which: Which, profileId: number | undefined, f: ArrFile, anime: boolean) => {
  const format = barFormat(which, fileQuality(f), { anime });
  return format !== undefined && targets.has(`${which}:${profileId}:${format}`);
};
// What a count holds files to: each bar format a profile lets in that Fix it closes (a gap).
const targetsOf = (gaps: readonly Gap[]) => new Set(gaps.map((g) => `${g.which}:${g.profileId}:${g.format}`));
// A title's keys as the catalog names them (plan.ts): a movie by its TMDB and IMDb ids, a show by its TVDB, TMDB and
// IMDb ids, an episode by its show's ids, season and number.
type Ids = { tmdbId?: number; tvdbId?: number; imdbId?: string };
const idsOf = (x: Ids) => [x.tvdbId && `tvdb:${x.tvdbId}`, x.tmdbId && `tmdb:${x.tmdbId}`, x.imdbId && `imdb:${x.imdbId}`].filter((k): k is string => Boolean(k));
const movieKeys = (m: Ids) => idsOf(m).filter((k) => !k.startsWith('tvdb:')).map((k) => `movie:${k}`);
const episodeKeys = (x: Ids, e: Episode) => idsOf(x).map((k) => `episode:${k}:${e.seasonNumber}:${e.episodeNumber}`);
type Movie = Ids & { id: number; qualityProfileId?: number; monitored?: boolean; genres?: string[]; movieFile?: ArrFile };
type Series = Ids & { id: number; qualityProfileId?: number; monitored?: boolean; genres?: string[]; seriesType?: string; statistics?: { episodeFileCount?: number } };
type Episode = { id: number; seasonNumber?: number; episodeNumber?: number; monitored?: boolean; episodeFileId?: number };

// What one count is for: the files below the bar in the profiles of targets, in apps; key: the gaps it counts against
// (gapsKey), which a check's count must match.
type Count = { key: string; targets: ReadonlySet<string>; apps: Which[] };
type Counted = { files: Files; titles: Titles; wanted: Partial<Record<Which, Wanted>> };
// The files on disk the minimum would have swapped: movies in Radarr, episodes and their shows in Sonarr; an anime
// title by the bar's anime rule. Of those, the titles Radarr or Sonarr monitors (an episode: it and its show), which
// Fix it asks them to search (wanted). On the way, what Radarr and Sonarr say of the titles (Titles): which they don't
// monitor, among them each episode of an x265 copy, and which profiles hold anime. An app that fails stops the count.
async function countFiles(store: Store, { key, targets, apps }: Count, report: Report): Promise<Counted> {
  const files: Files = { at: new Date().toISOString(), gaps: key };
  const titles: Titles = { at: files.at, unmonitored: [], anime: {} };
  const wanted: Partial<Record<Which, Wanted>> = {};
  for (const [which, server] of servers(store).filter(([w]) => apps.includes(w))) {
    const call = client(store, which, server);
    const anime = new Set<number>();
    const want: Wanted = { ids: [], keys: [] };
    try {
      if (which === 'radarr') {
        report({ step: 'reading' });
        const movies = (await call('GET', '/api/v3/movie')) as Movie[];
        let count = 0;
        for (const m of movies) {
          const isAnimeMovie = isAnime(m.genres);
          if (isAnimeMovie && m.qualityProfileId !== undefined) anime.add(m.qualityProfileId);
          if (m.monitored === false) titles.unmonitored.push(...movieKeys(m));
          if (!m.movieFile || !below(targets, which, m.qualityProfileId, m.movieFile, isAnimeMovie)) continue;
          count += 1;
          if (m.monitored !== false) want.ids.push(m.id), want.keys.push(...movieKeys(m));
        }
        files.radarr = { movies: count, monitored: want.ids.length };
      } else {
        const all = (await call('GET', '/api/v3/series')) as Series[];
        const series = all.filter((x) => (x.statistics?.episodeFileCount ?? 1) > 0);
        let episodes = 0;
        let shows = 0;
        for (const x of all) {
          if ((x.seriesType === 'anime' || isAnime(x.genres)) && x.qualityProfileId !== undefined) anime.add(x.qualityProfileId);
          if (x.monitored === false) titles.unmonitored.push(...idsOf(x).map((k) => `show:${k}`));
        }
        for (let i = 0; i < series.length; i += 8) {
          report({ step: 'reading', done: i, total: series.length });
          await Promise.all(
            series.slice(i, i + 8).map(async (x) => {
              const isAnimeShow = x.seriesType === 'anime' || isAnime(x.genres);
              const found = (await call('GET', '/api/v3/episodefile', undefined, { seriesId: x.id })) as (ArrFile & { id: number })[];
              const bad = new Set(found.filter((f) => below(targets, which, x.qualityProfileId, f, isAnimeShow)).map((f) => f.id));
              // An x265 copy the bar holds to a search: whether Sonarr monitors its episode, which the search needs.
              const x265 = new Set(found.filter((f) => barFormat(which, fileQuality(f), { anime: isAnimeShow }) === 'x265 (HD)').map((f) => f.id));
              if (!bad.size && (!x265.size || x.monitored === false)) return;
              const eps = (await call('GET', '/api/v3/episode', undefined, { seriesId: x.id })) as Episode[];
              const counted = eps.filter((e) => bad.has(e.episodeFileId ?? 0));
              episodes += counted.length;
              if (counted.length) shows += 1;
              for (const e of counted) if (e.monitored !== false && x.monitored !== false) want.ids.push(e.id), want.keys.push(...episodeKeys(x, e));
              for (const e of eps) if (e.monitored === false && x265.has(e.episodeFileId ?? 0)) titles.unmonitored.push(...episodeKeys(x, e));
            }),
          );
        }
        files.sonarr = { episodes, shows, monitored: want.ids.length };
      }
    } catch (err) {
      throw new Error(why(which, err));
    }
    titles.anime[which] = [...anime].sort((a, b) => a - b);
    want.ids.sort((a, b) => a - b);
    wanted[which] = want;
  }
  return { files, titles, wanted };
}

// One file count at a time, per count: a press while the same count still runs (the early count: trashTick, a new
// Radarr or Sonarr) follows it and its progress instead of starting a second one; another waits for it to end, then
// counts its own.
type Counting = { key: string; done: Promise<Counted>; hear: Set<Report>; last?: Progress };
let counting: Counting | undefined;
function countOnce(store: Store, count: Count, report: Report): Promise<Counted> {
  const key = `${count.key}|${count.apps.join()}|${[...count.targets].sort().join()}`;
  if (counting && counting.key === key) {
    counting.hear.add(report);
    if (counting.last) report(counting.last);
    return counting.done;
  }
  if (counting) return counting.done.catch(() => undefined).then(() => countOnce(store, count, report));
  const now: Counting = { key, hear: new Set<Report>([report]), done: Promise.resolve({ files: { at: '', gaps: count.key }, titles: { at: '', unmonitored: [], anime: {} }, wanted: {} }) };
  now.done = countFiles(store, count, (p) => {
    now.last = p;
    now.hear.forEach((r) => r(p));
  }).finally(() => (counting = undefined));
  counting = now;
  return now.done;
}

// Reads each app's profiles and stores what keeps them from the minimum, keeping the last count of files. Runs in the
// lane: a check never stores what it read before a change that ended after.
async function readCheck(store: Store, report: Report): Promise<TrashCheck> {
  const t = trashOf(store);
  const apps: AppCheck[] = [];
  const gaps: Gap[] = [];
  const own: Own[] = [];
  const notes: Note[] = [];
  const back: Which[] = [];
  for (const [which, server] of servers(store)) {
    try {
      report({ step: 'checking', which });
      const read = await readApp(store, which, server);
      const found = gapsOf(which, read.profiles, read.formats, { block: t.block });
      gaps.push(...found.gaps);
      own.push(...found.own);
      notes.push(...found.notes);
      const missing = missingOf(which, read.formats);
      // The records as the read just settled them (settle).
      const { changes } = trashOf(store);
      apps.push({ which, profiles: read.profiles.map((p) => ({ id: p.id, name: p.name, changed: `${which}:${p.id}` in changes })), ...(missing.length && { missing }) });
      // A score MediaPeer set that is a gap again: changed since by something else. A gap the member made by choosing
      // Block is theirs, not one.
      if (Object.entries(changes).some(([key, c]) => key.startsWith(`${which}:`) && c.scores.some((x) => found.gaps.some((g) => g.key === `${key}:format:${x.name}` && g.was !== x.set && !t.block.includes(g.key))))) back.push(which);
    } catch (err) {
      apps.push({ which, error: why(which, err), profiles: [] });
    }
  }
  // The last count stays only while the gaps it was counted against are the same.
  const last = trashOf(store).check?.files;
  const files = last?.gaps === gapsKey(gaps) ? last : undefined;
  const check: TrashCheck = { at: new Date().toISOString(), apps, gaps, own, notes, back, ...(files && { files }) };
  put(store, { check });
  return check;
}

// Reads each app's profiles and stores what keeps them from the minimum. files: count the files the block would
// replace too (a press, or a new Radarr or Sonarr); the timer's check keeps the last count. A count adds its numbers
// to whatever check is stored when it ends, never an older one.
export async function checkTrash(store: Store, report: Report = () => undefined, { files = false }: { files?: boolean } = {}): Promise<TrashCheck> {
  const check = await inLane(store, () => readCheck(store, report));
  if (!files || check.apps.some((a) => a.error)) return check;
  // A count whose gaps changed while it ran (Fix it, Block, an edit in Radarr) is thrown away and counted again.
  for (let tries = 0; tries < 3; tries++) {
    const now = trashOf(store).check;
    if (!now || now.apps.some((a) => a.error)) break;
    const counted = await countOnce(store, { key: gapsKey(now.gaps), targets: targetsOf(now.gaps), apps: APPS }, report);
    put(store, { titles: counted.titles });
    const latest = trashOf(store).check;
    if (latest && gapsKey(latest.gaps) === counted.files.gaps) {
      put(store, { check: { ...latest, files: counted.files }, wanted: { gaps: counted.files.gaps, ...counted.wanted } });
      break;
    }
  }
  return trashOf(store).check ?? check;
}

// The one press, Fix it: exactly the changes the screen showed (shown), or nothing. Each app the screen showed a change
// in is read again first; if what it shows now differs in any app, nothing is written anywhere: the check runs again
// for the member to look at and press again. An app the screen showed nothing for (met, or not answering) is never
// touched. Then, per app: the formats missing are made; each profile is read again just before it is changed, and
// recorded once Radarr or Sonarr took the change. Only format scores are written (docs/quality-plan.md). Then the app
// searches for better copies of exactly the titles counted below the bar that it monitors, only when Fix it changed a
// score there; a count not ready at the press is waited for first, with its progress. One app failing does not stop
// the other; the check runs again either way, and the error says exactly what changed and what did not.
export function applyTrash(store: Store, shown: Shown, report: Report): Promise<TrashCheck> {
  return inLane(store, async () => {
    put(store, { note: undefined, fixed: undefined });
    const apps = servers(store).filter(([which]) => shown.changes.some((c) => c.key.startsWith(`${which}:`)) || shown.missing[which]?.length);
    const elsewhere: Which[] = [];
    const fixed: Fixed = { at: new Date().toISOString(), ok: [], did: {}, failed: [] };
    let search = false;
    try {
      const stray = shown.changes.some((c) => !apps.some(([which]) => c.key.startsWith(`${which}:`)));
      const now: Which[] = [];
      const unread: string[] = [];
      const gaps: Gap[] = [];
      for (const [which, server] of apps) {
        const read = await readApp(store, which, server).catch((err: unknown) => err as Error);
        if (read instanceof Error) unread.push(`${why(which, read)}.`);
        else {
          const found = gapsOf(which, read.profiles, read.formats, { block: trashOf(store).block }).gaps;
          gaps.push(...found);
          if (!sameAsShown(which, shownOf({ gaps: found, apps: [{ which, profiles: [], missing: missingOf(which, read.formats) }] }), shown)) now.push(which);
        }
      }
      if (stray || now.length || unread.length) {
        const since = now.length || stray ? [`${now.length ? names(now) : 'Radarr or Sonarr'} changed since this page showed ${now.length > 1 ? 'them' : 'it'}.`] : [];
        throw new Error([...since, ...unread, 'MediaPeer changed nothing. Look at the Quality check again, then press Fix it.'].join(' '));
      }
      const wanted = await wantedFor(store, gaps, report);
      for (const [which, server] of apps) {
        const tally: Tally = { made: 0, total: new Set(shown.changes.filter((c) => c.key.startsWith(`${which}:`)).map((c) => c.key.split(':')[1])).size, changed: 0, stage: 'formats' };
        try {
          await applyApp(store, which, server, shown, report, tally, wanted[which]);
          fixed.ok.push(which);
          fixed.did![which] = { made: tally.made, changed: tally.changed };
        } catch (err) {
          if (err instanceof Elsewhere) elsewhere.push(which);
          if (tally.stage === 'search') search = true;
          fixed.failed.push({ which, words: partWay(which, tally, err) });
        }
      }
    } finally {
      await readCheck(store, report).catch(() => undefined);
    }
    if (!fixed.ok.length && !fixed.failed.length) return trashOf(store).check!;
    put(store, { fixed });
    if (!fixed.failed.length) return trashOf(store).check!;
    const left = trashOf(store).check?.gaps ?? [];
    const again = fixed.failed.some((f) => !elsewhere.includes(f.which) && left.some((g) => g.which === f.which));
    const told = [...fixed.failed.map((f) => f.words), ...fixed.ok.map((w) => `${ARR_NAME[w]}: done.`), ...(again ? ['Press Fix it again to finish.'] : search ? ['Press Search again on the Quality tab.'] : [])];
    throw new Error(told.join(' '));
  });
}
// The titles Fix it asks each app to search: those of the count the screen showed, when it was counted against these
// gaps; else counted now (the press came before the early count ended, or the screen showed no count).
async function wantedFor(store: Store, gaps: Gap[], report: Report): Promise<Partial<Record<Which, Wanted>>> {
  const key = gapsKey(gaps);
  const { wanted, check } = trashOf(store);
  if (wanted?.gaps === key && check?.files?.gaps === key) return wanted;
  const apps = APPS.filter((w) => gaps.some((g) => g.which === w));
  if (!apps.length) return {};
  try {
    return (await countOnce(store, { key, targets: targetsOf(gaps), apps }, report)).wanted;
  } catch (err) {
    throw new Error(`MediaPeer couldn't count your reduced-quality copies: ${(err as Error).message}. MediaPeer changed nothing. Press Fix it again.`);
  }
}

// The TRaSH formats an app lacks, which Fix it makes.
const missingOf = (which: Which, formats: Format[]) => blockNames(which).filter((name) => !formats.some((f) => f.name === name));
const names = (apps: Which[]) => apps.map((w) => ARR_NAME[w]).join(' and ');
// How far Fix it got in one app: formats made, profiles changed of those the screen showed a change in, and the stage
// it was at.
type Tally = { made: number; total: number; changed: number; stage: 'formats' | 'profiles' | 'search' };
// What a failure part-way changed and did not, in plain words, counting what Radarr or Sonarr took.
function partWay(which: Which, tally: Tally, err: unknown): string {
  const app = ARR_NAME[which];
  if (err instanceof Unsure) {
    const did = [tally.made && `added ${tally.made} ${tally.made === 1 ? 'format' : 'formats'}`, tally.changed && `changed ${tally.changed} of ${tally.total} ${tally.total === 1 ? 'profile' : 'profiles'}`].filter(Boolean);
    return `${app}: ${did.length ? `MediaPeer ${did.join(' and ')}. ` : ''}MediaPeer can't tell whether ${app} took the change to ${err.profile}: ${why(which, err.cause)}.`;
  }
  const reason = err instanceof Plain ? err.message : why(which, err);
  if (tally.stage === 'search') return `${app}: MediaPeer changed ${tally.changed} of ${tally.total} ${tally.total === 1 ? 'profile' : 'profiles'}, but ${app}'s search for better copies didn't start: ${reason}.`;
  const did = [tally.made && `added ${tally.made} ${tally.made === 1 ? 'format' : 'formats'}`, (tally.made || tally.changed) && `changed ${tally.changed} of ${tally.total} ${tally.total === 1 ? 'profile' : 'profiles'}`].filter(Boolean);
  return did.length ? `${app}: MediaPeer ${did.join(' and ')}, then stopped: ${reason}.` : `${app}: MediaPeer changed nothing there: ${reason}.`;
}
// A reason told in full, as is; Elsewhere: MediaPeer's records in the app are for a server at another address.
class Plain extends Error {}
class Elsewhere extends Plain {}
// A profile change whose answer was lost and that could not be read again after it.
class Unsure extends Error {
  profile: string;
  constructor(profile: string, cause: unknown) {
    super(`${profile}: not known whether it was taken`, { cause });
    this.profile = profile;
  }
}

async function applyApp(store: Store, which: Which, server: ArrServer, shown: Shown, report: Report, tally: Tally, wanted: Wanted | undefined): Promise<void> {
  const url = recordedUrl(store, which);
  const app = ARR_NAME[which];
  if (url === '') throw new Elsewhere(`MediaPeer can't tell whether this ${app} is the one it changed before version 0.5.0-beta.16, so it changed nothing there. If it is, press "This is the same ${app} at a new address" on the Quality tab first`);
  if (url && !sameServer(url, server.url)) throw new Elsewhere(`MediaPeer's earlier changes are on the ${app} at ${url}, and ${app} is connected at ${server.url} now`);
  const first = await readApp(store, which, server);
  const missing = blockFor(which).filter((b) => (shown.missing[which] ?? []).includes(b.format.name) && !first.formats.some((f) => f.name === b.format.name));
  for (const [i, b] of missing.entries()) {
    report({ step: 'formats', which, done: i, total: missing.length });
    const call = client(store, which, server);
    let made: Format;
    try {
      made = (await call('POST', '/api/v3/customformat', asArrFormat(b.format))) as Format;
    } catch (err) {
      // The answer was lost, not necessarily the format: what the app holds now decides.
      const there = await call('GET', '/api/v3/customformat').then((all: Format[]) => all.find((f) => f.name === b.format.name && !first.formats.some((x) => x.id === f.id))).catch(() => undefined);
      if (!there) throw err;
      made = there;
    }
    const was = trashOf(store).made[which];
    put(store, { made: { ...trashOf(store).made, [which]: { url: server.url, formats: [...(was?.formats ?? []), { id: made.id, name: b.format.name }] } } });
    tally.made += 1;
  }
  tally.stage = 'profiles';
  // Radarr and Sonarr add a new format to every profile at 0: read the formats again.
  const formats = missing.length ? (await readApp(store, which, server)).formats : first.formats;
  const block = trashOf(store).block;
  const ids = [...new Set(shown.changes.filter((c) => c.key.startsWith(`${which}:`)).map((c) => Number(c.key.split(':')[1])))];
  for (const [i, id] of ids.entries()) {
    report({ step: 'blocking', which, done: i, total: ids.length });
    const call = client(store, which, server, { profiles: [id], url: server.url });
    // Read just before the change, so an edit made in Radarr or Sonarr meanwhile stays; changed in a way the screen
    // did not show, it is left alone.
    const fresh = (await call('GET', `/api/v3/qualityprofile/${id}`)) as Profile;
    const { gaps } = gapsOf(which, [fresh], formats, { block });
    const mine = shown.changes.filter((c) => c.key.startsWith(`${which}:${id}:`));
    if (JSON.stringify(gaps.map((g) => [g.key, g.was, g.score]).sort()) !== JSON.stringify(mine.map((c) => [c.key, c.was, c.score]).sort())) throw new Plain(`${fresh.name} changed in ${ARR_NAME[which]} while MediaPeer worked, so MediaPeer left it alone. Look at the Quality check again`);
    const after = closeGaps(fresh, gaps, formats);
    const key = `${which}:${id}`;
    const record = (took: Profile) => {
      put(store, { changes: { ...trashOf(store).changes, [key]: changedFrom(trashOf(store).changes[key], server.url, fresh, took) } });
      tally.changed += 1;
    };
    try {
      await call('PUT', `/api/v3/qualityprofile/${id}`, after);
    } catch (err) {
      // The answer was lost, not necessarily the change: the profile read again decides what is recorded, so Undo
      // and the words count what Radarr or Sonarr took.
      const now = (await call('GET', `/api/v3/qualityprofile/${id}`).catch(() => undefined)) as Profile | undefined;
      if (!now) {
        // Not read again either: MediaPeer can't tell whether the app took the change. What it sent is recorded as
        // unsure, so Undo puts back a score that holds what MediaPeer set, and the next read keeps only what it took.
        const sent = changedFrom(trashOf(store).changes[key], server.url, fresh, after);
        const unsure = sent.scores.filter((x) => !trashOf(store).changes[key]?.scores.some((y) => y.format === x.format && y.set === x.set)).map((x) => x.format);
        put(store, { changes: { ...trashOf(store).changes, [key]: { ...sent, unsure: [...new Set([...(sent.unsure ?? []), ...unsure])] } } });
        throw new Unsure(fresh.name, err);
      }
      const took = tookOf(fresh, now, gaps, formats);
      if (!same(took, fresh)) record(took);
      if (!same(took, after)) throw err;
      continue;
    }
    record(after);
  }
  if (tally.changed && wanted?.ids.length) {
    tally.stage = 'search';
    report({ step: 'searching', which });
    await sendSearch(store, which, server, wanted);
  }
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
// Of the scores MediaPeer meant to set in a profile (gaps), the ones it shows now (now): the profile as read before
// (fresh) with those alone, which is what MediaPeer changed.
function tookOf(fresh: Profile, now: Profile, gaps: Gap[], formats: Format[]): Profile {
  const took = structuredClone(fresh);
  for (const g of gaps) {
    const id = formats.find((f) => f.name === g.format)?.id;
    const item = took.formatItems.find((i) => i.format === id);
    if (item && now.formatItems.find((i) => i.format === id)?.score === g.score) item.score = g.score;
  }
  return took;
}

// The app's own search for better copies of the titles wanted, sent and recorded with them; one that did not start is
// recorded so (NOT_STARTED), for Search again.
export const NOT_STARTED = 'not started';
async function sendSearch(store: Store, which: Which, server: ArrServer, wanted: Wanted): Promise<void> {
  const at = new Date().toISOString();
  const titles = { ids: wanted.ids, keys: wanted.keys };
  const record = (search: Search) => put(store, { searches: { ...trashOf(store).searches, [which]: { ...search, ...titles } } });
  const call = client(store, which, server, { url: server.url, search: wanted.ids });
  const body = searchBody(which, wanted.ids);
  type Command = { id: number; name?: string; status?: string; queued?: string; body?: Record<string, unknown> } & Record<string, unknown>;
  let sent: Command;
  try {
    sent = (await call('POST', '/api/v3/command', body)) as Command;
  } catch (err) {
    // The answer was lost, not necessarily the search: the app's own list of commands decides.
    const since = Date.parse(at) - 60_000;
    const ids = SEARCH[which].ids;
    const ours = (c: Command) => c.name === body.name && Date.parse(c.queued ?? '') >= since && same((c.body ?? c)[ids], wanted.ids);
    const there = await call('GET', '/api/v3/command').then((all: Command[]) => all.filter(ours).at(-1)).catch(() => undefined);
    if (!there) {
      record({ id: 0, startedAt: at, status: NOT_STARTED, endedAt: at });
      throw err;
    }
    sent = there;
  }
  record({ id: sent.id, startedAt: at, status: sent.status ?? 'queued' });
}

// Search again: the app's search for better copies sent once more, when its last one ended without completing
// (failed, unknown, or never started), or was one from before 0.5.0-beta.16 (the app's cutoff-unmet search, which
// passed over most reduced-quality copies), and MediaPeer's changes are there on the server connected now. That one
// named no titles: the titles below the bar in the profiles MediaPeer changed are counted now.
export function searchAgain(store: Store, which: Which, report: Report): Promise<TrashCheck> {
  return inLane(store, async () => {
    const server = store.get('arr')[which];
    const last = trashOf(store).searches?.[which];
    const url = recordedUrl(store, which);
    if (!server || !last?.endedAt || (last.ids && last.status === 'completed') || !keysOf(store, which).length || !url || !sameServer(url, server.url)) {
      throw new Error(`MediaPeer has no search for better copies to send again in ${ARR_NAME[which]}.`);
    }
    let wanted: Wanted | undefined = last.ids && last.keys ? { ids: last.ids, keys: last.keys } : undefined;
    if (!wanted) {
      const changes = Object.entries(trashOf(store).changes).filter(([k]) => k.startsWith(`${which}:`));
      const targets = new Set(changes.flatMap(([k, c]) => c.scores.map((x) => `${k}:${x.name}`)));
      const counted = await countOnce(store, { key: `records:${which}`, targets, apps: [which] }, report).catch((err: unknown) => {
        throw new Error(`MediaPeer couldn't count your reduced-quality copies: ${(err as Error).message}.`);
      });
      wanted = counted.wanted[which];
      if (!wanted?.ids.length) {
        // Nothing below the bar there that the app monitors: nothing to search for.
        const { [which]: _done, ...rest } = trashOf(store).searches ?? {};
        put(store, { searches: rest });
        return trashOf(store).check ?? readCheck(store, report);
      }
    }
    report({ step: 'searching', which });
    await sendSearch(store, which, server, wanted).catch((err: unknown) => {
      throw new Error(`${ARR_NAME[which]}'s search for better copies didn't start: ${why(which, err)}.`);
    });
    return trashOf(store).check ?? readCheck(store, report);
  });
}

// One profile's changes taken back, where they still hold what MediaPeer set; its record dropped. A profile deleted in
// Radarr or Sonarr since has nothing to take back: its record goes, and the note says so.
async function undoProfile(store: Store, which: Which, server: ArrServer, key: string, changed: Changed): Promise<void> {
  const id = Number(key.split(':')[1]);
  const call = client(store, which, server, { profiles: [id], url: changed.url, settings: SETTINGS.filter((k) => changed[k]), scores: changed.scores.map((x) => x.format) });
  const current = ((await call('GET', '/api/v3/qualityprofile')) as Profile[]).find((p) => p.id === id);
  if (current) {
    const back = revert(changed, current);
    if (!same(back, current)) {
      await call('PUT', `/api/v3/qualityprofile/${id}`, back).catch(async (err: unknown) => {
        // The answer was lost, not necessarily the Undo: read again, nothing of MediaPeer's left to put back is done.
        const now = (await call('GET', `/api/v3/qualityprofile/${id}`).catch(() => undefined)) as Profile | undefined;
        if (!now || !same(revert(changed, now), now)) throw err;
      });
    }
  } else {
    const gone = `${changed.name} is gone from ${ARR_NAME[which]}, so MediaPeer had nothing to undo there.`;
    put(store, { note: [trashOf(store).note, gone].filter(Boolean).join(' ') });
  }
  const { [key]: _gone, ...rest } = trashOf(store).changes;
  put(store, { changes: rest, block: trashOf(store).block.filter((b) => !b.startsWith(`${key}:`)) });
}

// The formats MediaPeer made in an app, deleted once none of its changes is left there: each only while it still has
// the id and TRaSH name MediaPeer made it with, and no profile scores it (a score there is the member's).
async function dropMade(store: Store, which: Which, server: ArrServer): Promise<void> {
  const made = trashOf(store).made[which];
  if (!made || keysOf(store, which).length) return;
  const call = client(store, which, server, { url: made.url });
  const [formats, profiles] = [(await call('GET', '/api/v3/customformat')) as Format[], (await call('GET', '/api/v3/qualityprofile')) as Profile[]];
  for (const m of made.formats) {
    const there = formats.find((f) => f.id === m.id);
    if (!there || there.name !== m.name || !blockNames(which).includes(m.name)) continue;
    if (profiles.some((p) => p.formatItems.some((i) => i.format === m.id && i.score !== 0))) continue;
    await call('DELETE', `/api/v3/customformat/${m.id}`).catch(async (err: unknown) => {
      // The answer was lost, not necessarily the delete: read again, a format that is gone is gone.
      const gone = await call('GET', '/api/v3/customformat').then((all: Format[]) => !all.some((f) => f.id === m.id)).catch(() => false);
      if (!gone) throw err;
    });
  }
  const { [which]: _gone, ...rest } = trashOf(store).made;
  put(store, { made: rest });
}

// The member's Undo of one profile, then the formats MediaPeer made, if no change of its own is left in that app.
export function undoTrash(store: Store, which: Which, id: number, report: Report): Promise<TrashCheck> {
  return inLane(store, async () => {
    report({ step: 'undoing' });
    put(store, { note: undefined });
    const key = `${which}:${id}`;
    const server = store.get('arr')[which];
    try {
      if (server && unsettled(store, which)) await readApp(store, which, server);
      const changed = trashOf(store).changes[key];
      if (changed) {
        if (!server) throw new Error(notConnected(which));
        if (!sameServer(changed.url, server.url)) throw new Error(otherServer(which, server.url, changed.url));
        await undoProfile(store, which, server, key, changed);
        await dropMade(store, which, server);
      }
    } finally {
      if (servers(store).length) await readCheck(store, report).catch(() => undefined);
    }
    return trashOf(store).check!;
  });
}

// Undo everything MediaPeer changed: every profile, then the formats it made. Runs too when the member leaves the
// group or takes MediaPeer out. An app MediaPeer can't reach, or now at another address, keeps its record for the next
// try, and the error says so; the other app is still undone.
export function removeAllTrash(store: Store, report: Report = () => undefined): Promise<void> {
  return inLane(store, async () => {
    report({ step: 'undoing' });
    put(store, { note: undefined });
    const problems: string[] = [];
    try {
      for (const which of APPS) {
        const keys = keysOf(store, which);
        const made = trashOf(store).made[which];
        if (!keys.length && !made) continue;
        const server = store.get('arr')[which];
        if (server && unsettled(store, which)) await readApp(store, which, server).catch(() => undefined);
        const url = recordedUrl(store, which)!;
        if (!server) {
          problems.push(notConnected(which));
          continue;
        }
        if (!sameServer(url, server.url) || keys.some((k) => !sameServer(trashOf(store).changes[k]!.url, server.url))) {
          problems.push(otherServer(which, server.url, url));
          continue;
        }
        let done = 0;
        try {
          for (const key of keys) {
            report({ step: 'undoing', which, done, total: keys.length });
            await undoProfile(store, which, server, key, trashOf(store).changes[key]!);
            done += 1;
          }
          await dropMade(store, which, server);
        } catch (err) {
          const left = keysOf(store, which).length > 0 || Boolean(trashOf(store).made[which]);
          const of = keys.length ? `undid ${done} of ${keys.length} ${keys.length === 1 ? 'profile' : 'profiles'}` : 'undid no profile';
          problems.push(`${ARR_NAME[which]}: MediaPeer ${of}, then stopped: ${why(which, err)}.${left ? ' Press Undo everything again to finish.' : ''}`);
        }
      }
    } finally {
      if (servers(store).length) await readCheck(store, report).catch(() => undefined);
    }
    if (problems.length) throw new Error(problems.join(' '));
  });
}

// The apps Undo everything writes to: those with a change or a format of MediaPeer's left (for the job's writes, so
// Home says MediaPeer is changing their settings).
export const trashWrites = (store: Store): Which[] => APPS.filter((w) => keysOf(store, w).length > 0 || Boolean(trashOf(store).made[w]));

// Each sync: the profiles read again when the check is old; and each app's cutoff search followed until it ends, by
// its own command status.
export async function trashTick(store: Store, now = Date.now()): Promise<void> {
  if (servers(store).length === 0) return;
  const at = trashOf(store).check?.at;
  // The first tick after start-up (or after an upgrade to this version) counts the files too, so the Quality check
  // has its numbers before anyone opens it.
  // It runs on its own: the sync does not wait for it.
  if (!at || now - Date.parse(at) >= RECHECK_MS) await checkTrash(store).catch(() => undefined);
  if (!trashOf(store).check?.files) void checkTrash(store, undefined, { files: true }).catch(() => undefined);
  for (const [which, server] of servers(store)) {
    const search = trashOf(store).searches?.[which];
    if (!search || search.endedAt) continue;
    // An app that does not answer is asked again next tick; one that answers it no longer knows the command (it
    // restarted) ended it without saying how: unknown, and nothing is "best available" from it.
    let command: { status?: string; ended?: string } | undefined;
    try {
      command = await client(store, which, server)('GET', `/api/v3/command/${search.id}`);
    } catch (err) {
      if (!(err instanceof ArrFailed && err.status === 404)) continue;
    }
    const status = command?.status ?? 'unknown';
    const ended = ENDED.includes(status) || !command ? (command?.ended ?? new Date(now).toISOString()) : undefined;
    // A completed search looked for each title it named, from now on until another looks again.
    const looked = status === 'completed' && ended && search.keys ? { looked: { ...trashOf(store).looked, [which]: { ...trashOf(store).looked?.[which], ...Object.fromEntries(search.keys.map((k) => [k, ended])) } } } : {};
    put(store, { searches: { ...trashOf(store).searches, [which]: { ...search, status, ...(ended && { endedAt: ended }) } }, ...looked });
  }
}

// For the bar: looked, each title a completed search looked for (its key), and when that search ended; a recent x265
// copy whose file was there before then is the best available (quality.ts). None from an app that does not meet the
// minimum (never put in place, or undone since): its member is held to the age rule alone. unmonitored: the titles
// Radarr and Sonarr don't monitor, which their search passes over.
export function searchedAt(store: Store): { looked?: Record<string, number>; unmonitored?: string[] } {
  const t = trashOf(store);
  const short = new Set((t.check?.gaps ?? []).map((g) => g.which));
  const looked: Record<string, number> = {};
  for (const which of APPS) if (!short.has(which)) for (const [key, at] of Object.entries(t.looked?.[which] ?? {})) looked[key] = Date.parse(at);
  return { ...(Object.keys(looked).length && { looked }), ...(t.titles?.unmonitored.length && { unmonitored: t.titles.unmonitored }) };
}

// What the page shows of the TRaSH minimum (GET /api/view, quality.trash). arrs: the apps connected. changed: the
// profiles MediaPeer changed, which:id, for Undo. searches: each app's search for better copies, as the app last told
// it, with how many titles it names (none: one from before 0.5.0-beta.16, the cutoff-unmet search). note:
// what the last Undo found, said once.
// made: the apps where formats MediaPeer made are still there, for Undo everything. fixed: how the last Fix it ended.
// elsewhere: the apps connected at an address other than the one MediaPeer's records there are for ('' when that is not
// known), for "This is the same Radarr at a new address".
// anime: the profiles, which:id, that hold an anime title, as last counted.
export type SearchView = Omit<Search, 'ids' | 'keys'> & { titles?: number };
export type TrashView = { arrs: Which[]; check: TrashCheck | null; changed: string[]; made: Which[]; searches: Partial<Record<Which, SearchView>>; note: string | null; fixed: Fixed | null; elsewhere: { which: Which; was: string }[]; anime: string[] };
export function trashView(store: Store): TrashView {
  const t = trashOf(store);
  const elsewhere = servers(store).flatMap(([which, server]) => {
    const urls = [...keysOf(store, which).map((k) => t.changes[k]!.url), ...(t.made[which] ? [t.made[which]!.url] : [])];
    const was = urls.find((u) => !sameServer(u, server.url));
    return was === undefined ? [] : [{ which, was }];
  });
  const searches = Object.fromEntries(Object.entries(t.searches ?? {}).map(([w, { ids, keys: _keys, ...x }]) => [w, { ...x, ...(ids && { titles: ids.length }) }]));
  return { arrs: servers(store).map(([w]) => w), check: t.check ?? null, changed: Object.keys(t.changes), made: APPS.filter((w) => t.made[w]?.formats.length), searches, note: t.note ?? null, fixed: t.fixed ?? null, elsewhere, anime: Object.entries(t.titles?.anime ?? {}).flatMap(([which, ids]) => ids.map((id) => `${which}:${id}`)) };
}

// Whether this member may start or join a group: with Radarr or Sonarr connected, only at the TRaSH minimum (decided
// 2026-12-19), by the stored check, so the press answers at once; undefined when nothing was checked yet. An app that
// did not answer does not hold anyone back; a member who undoes it later stays in.
export function trashBlocksJoining(store: Store): boolean | undefined {
  if (servers(store).length === 0) return false;
  const check = trashOf(store).check;
  return check ? check.gaps.length > 0 : undefined;
}

// Keep or Block on a score the member set: the choice stored and the check run again, in the lane, after any work
// before it.
export function chooseOwn(store: Store, key: string, block: boolean, report: Report): Promise<TrashCheck> {
  return inLane(store, async () => {
    put(store, { block: [...trashOf(store).block.filter((k) => k !== key), ...(block ? [key] : [])] });
    return readCheck(store, report);
  });
}
