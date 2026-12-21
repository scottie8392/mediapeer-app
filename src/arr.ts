import { dirname } from 'node:path';
import type { GetBack } from './asks.ts';

// Radarr and Sonarr (v3 API). saveRootOnArr is MediaPeer's save folder as they see it. version: as the server said when
// it was set up from the page; savesAt: the save folder as this one sees it, found or checked then.
export type ArrServer = { url: string; key: string; version?: string; savesAt?: string };
export type ArrConfig = { radarr?: ArrServer; sonarr?: ArrServer; saveRootOnArr: string };
export type ArrName = 'Radarr' | 'Sonarr';
export type Which = 'radarr' | 'sonarr';
export const ARR_NAME: Record<Which, ArrName> = { radarr: 'Radarr', sonarr: 'Sonarr' };
// What the store keeps (key arr). Without saveRootOnArr they see the save folder where MediaPeer does.
export type ArrSettings = { radarr?: ArrServer; sonarr?: ArrServer; saveRootOnArr?: string };

// What a sync and a yes to an Ask work with, read from the store each time. undefined: neither is set up.
export function arrConfig(settings: ArrSettings, savesRoot: string | undefined): ArrConfig | undefined {
  const { radarr, sonarr } = settings;
  if (!radarr && !sonarr) return undefined;
  return { ...(radarr && { radarr }), ...(sonarr && { sonarr }), saveRootOnArr: settings.saveRootOnArr || savesRoot || '' };
}

// Start-up settings fill in only what the store lacks: a server set up or removed on the page stays as the page left it
// until the next start.
export function seedArr(stored: ArrSettings, fromEnv: ArrSettings): ArrSettings {
  const radarr = stored.radarr ?? fromEnv.radarr;
  const sonarr = stored.sonarr ?? fromEnv.sonarr;
  const saveRootOnArr = stored.saveRootOnArr ?? fromEnv.saveRootOnArr;
  return { ...(radarr && { radarr }), ...(sonarr && { sonarr }), ...(saveRootOnArr && { saveRootOnArr }) };
}

export const arrFor = (itemKey: string): ArrName => (itemKey.startsWith('movie:') ? 'Radarr' : 'Sonarr');
export const serverFor = (arr: ArrConfig | undefined, itemKey: string): ArrServer | undefined => (itemKey.startsWith('movie:') ? arr?.radarr : arr?.sonarr);
// The save folder as the title's app sees it: as found when it was set up, else saveRootOnArr.
export const savesOnArr = (arr: ArrConfig, itemKey: string): string => serverFor(arr, itemKey)?.savesAt || arr.saveRootOnArr;

export class ArrRefused extends Error {}

export class ArrError extends Error {
  readonly status: number | undefined;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

// The one title a client works on: its id at TMDB or TVDB, the Radarr/Sonarr ids learned for it from their own
// answers, and the folder it may import from. Writes outside it are refused before they are sent.
// ask1080: a 1080p ask (ask1080p) narrows it further: a title is added only with profileId, the member's own profile
// that allows 1080p and no 4K (-1 until it is read), a movie with its search; only what this client added (added) is
// marked wanted; a title already there is only searched for; nothing is imported.
export type ArrScope = { tmdbId?: number; tvdbId?: number; movieIds: number[]; seriesIds: number[]; episodeIds: number[]; importUnder: string; ask1080?: { profileId: number; added: number[] } };

const under = (path: unknown, folder: string) => {
  const base = folder.replace(/\/+$/, '');
  return base !== '' && typeof path === 'string' && !path.split('/').includes('..') && path.startsWith(`${base}/`);
};
const ids = (v: unknown): number[] | undefined => (Array.isArray(v) && v.length > 0 && v.every((n) => Number.isSafeInteger(n)) ? v : undefined);
const within = (v: unknown, allowed: number[]) => ids(v)?.every((n) => allowed.includes(n)) === true;
const keys = (body: Record<string, unknown>, allowed: string[]) => Object.keys(body).every((k) => allowed.includes(k));

export function checkArrRequest(method: string, path: string, body: unknown, scope: ArrScope): void {
  if (method === 'GET') return;
  const b = isRecord(body) ? body : {};
  const ask = scope.ask1080;
  const allowed = ((): boolean => {
    switch (`${method} ${path}`) {
      case 'POST /api/v3/movie':
        return scope.tmdbId !== undefined && b.tmdbId === scope.tmdbId && isRecord(b.addOptions) && (!ask || (b.qualityProfileId === ask.profileId && b.monitored === true && b.addOptions.searchForMovie === true));
      case 'POST /api/v3/series':
        return scope.tvdbId !== undefined && b.tvdbId === scope.tvdbId && isRecord(b.addOptions) && (!ask || b.qualityProfileId === ask.profileId);
      case 'PUT /api/v3/movie/editor':
        return !ask && keys(b, ['movieIds', 'monitored']) && b.monitored === true && within(b.movieIds, scope.movieIds);
      case 'PUT /api/v3/series/editor':
        return keys(b, ['seriesIds', 'monitored']) && b.monitored === true && within(b.seriesIds, ask ? ask.added : scope.seriesIds);
      case 'PUT /api/v3/episode/monitor':
        return (!ask || ask.added.length > 0) && keys(b, ['episodeIds', 'monitored']) && b.monitored === true && within(b.episodeIds, scope.episodeIds);
      case 'POST /api/v3/command':
        if (b.name === 'MoviesSearch') return keys(b, ['name', 'movieIds']) && within(b.movieIds, scope.movieIds);
        if (b.name === 'EpisodeSearch') return keys(b, ['name', 'episodeIds']) && within(b.episodeIds, scope.episodeIds);
        if (ask || b.name !== 'ManualImport' || b.importMode !== 'move' || !keys(b, ['name', 'importMode', 'files']) || !Array.isArray(b.files) || b.files.length === 0) return false;
        return b.files.every(
          (f) =>
            isRecord(f) &&
            under(f.path, scope.importUnder) &&
            (f.movieId === undefined ? scope.seriesIds.includes(f.seriesId as number) && within(f.episodeIds, scope.episodeIds) : scope.movieIds.includes(f.movieId as number)),
        );
    }
    return false;
  })();
  if (!allowed) throw new ArrRefused(`MediaPeer's Radarr/Sonarr client refused ${method} ${path}`);
}

type Call = (method: 'GET' | 'POST' | 'PUT', path: string, query?: Record<string, string | number | boolean>, body?: unknown) => Promise<any>;

function client(name: ArrName, server: ArrServer, scope: ArrScope): Call {
  return async (method, path, query = {}, body) => {
    checkArrRequest(method, path, body, scope);
    const url = new URL(server.url.replace(/\/+$/, '') + path);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, String(v));
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: { 'X-Api-Key': server.key, Accept: 'application/json', ...(body !== undefined && { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(120_000),
      });
    } catch (err) {
      throw new ArrError(`${name} at ${server.url} did not answer (${(err as Error).message}).`);
    }
    const text = await res.text();
    if (!res.ok) throw new ArrError(`${name} answered ${res.status} to ${method} ${path}: ${text.slice(0, 300)}`, res.status);
    return text ? JSON.parse(text) : undefined;
  };
}

type ProfileItem = { quality?: { name?: string; resolution?: number }; items?: ProfileItem[]; allowed?: boolean };
// The qualities a profile lets in: each allowed one, and each one in an allowed group.
const qualitiesIn = (items: ProfileItem[] = [], group = false): NonNullable<ProfileItem['quality']>[] =>
  items.flatMap((i) => (i.items?.length ? (i.allowed ? qualitiesIn(i.items, true) : []) : i.quality && (i.allowed || (group && i.allowed !== false)) ? [i.quality] : []));
const linesOf = (q: NonNullable<ProfileItem['quality']>, lines: number) => q.resolution === lines || new RegExp(`\\b${lines}p\\b`, 'i').test(q.name ?? '');
// A profile that lets in 1080p and no 4K: what a 1080p ask adds a title with.
export const is1080Profile = (p: { items?: ProfileItem[] }): boolean => {
  const qualities = qualitiesIn(p.items);
  return qualities.some((q) => linesOf(q, 1080)) && !qualities.some((q) => linesOf(q, 2160));
};

// The user's own choices for a new title: the quality profile and root folder most of their titles use, or the first.
// For a 1080p ask, the profile is the one most of their titles use among those that let in 1080p and no 4K.
async function defaults(call: Call, name: ArrName, list: '/api/v3/movie' | '/api/v3/series', ask?: ArrScope['ask1080']): Promise<{ qualityProfileId: number; rootFolderPath: string }> {
  const [roots, all, titles] = [(await call('GET', '/api/v3/rootfolder')) as { path: string }[], (await call('GET', '/api/v3/qualityprofile')) as { id: number; items?: ProfileItem[] }[], (await call('GET', list)) as { qualityProfileId?: number; path?: string }[]];
  const profiles = ask ? all.filter(is1080Profile) : all;
  if (roots.length === 0) throw new ArrError(`${name} has no root folder. Add one in ${name} first.`);
  if (ask && all.length > 0 && profiles.length === 0) throw new ArrError(`${name} has no quality profile that gets 1080p and not 4K.`);
  if (profiles.length === 0) throw new ArrError(`${name} has no quality profile.`);
  const mostUsed = <T>(values: T[], fallback: T) => {
    const counts = new Map<T, number>();
    for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
    return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? fallback;
  };
  const rootOf = (path: string | undefined) => roots.find((r) => path?.startsWith(`${r.path.replace(/\/+$/, '')}/`))?.path;
  const qualityProfileId = mostUsed(titles.flatMap((t) => (profiles.some((p) => p.id === t.qualityProfileId) ? [t.qualityProfileId!] : [])), profiles[0]!.id);
  if (ask) ask.profileId = qualityProfileId;
  return { qualityProfileId, rootFolderPath: mostUsed(titles.flatMap((t) => rootOf(t.path) ?? []), roots[0]!.path) };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForCommand(call: Call, name: ArrName, id: number, ms: number): Promise<{ status: string; message?: string }> {
  for (const end = Date.now() + ms; ; await sleep(500)) {
    const command = await call('GET', `/api/v3/command/${id}`);
    if (['completed', 'failed', 'aborted', 'cancelled', 'orphaned'].includes(command.status)) return command;
    if (Date.now() > end) throw new ArrError(`${name} had not finished the import after ${ms / 1000} s; MediaPeer looks again later.`);
  }
}

type Title = { key: string; season?: number; episode?: number };

function parseKey(itemKey: string): Title & { type: string; id: string } {
  const [kind, type, id, season, episode] = itemKey.split(':');
  return { key: itemKey, type: type!, id: id!, ...(kind === 'episode' && { season: Number(season), episode: Number(episode) }) };
}

// One movie in Radarr, found by its TMDB id (an IMDb key is looked up first), added when missing. ask: a 1080p ask
// (ArrScope, ask1080).
async function radarr(server: ArrServer, saveRootOnArr: string, itemKey: string, ask = false) {
  const scope: ArrScope = { movieIds: [], seriesIds: [], episodeIds: [], importUnder: saveRootOnArr, ...(ask && { ask1080: { profileId: -1, added: [] } }) };
  const call = client('Radarr', server, scope);
  const key = parseKey(itemKey);
  const lookup = key.type === 'tmdb' ? await call('GET', '/api/v3/movie/lookup/tmdb', { tmdbId: key.id }) : await call('GET', '/api/v3/movie/lookup/imdb', { imdbId: key.id });
  if (!isRecord(lookup) || !Number.isSafeInteger(lookup.tmdbId)) throw new ArrError(`Radarr could not find ${itemKey}.`);
  scope.tmdbId = lookup.tmdbId as number;
  const learn = (movie: any) => {
    if (movie && Number.isSafeInteger(movie.id) && movie.tmdbId === scope.tmdbId) scope.movieIds.push(movie.id);
    return movie;
  };
  const find = async () => learn(((await call('GET', '/api/v3/movie', { tmdbId: scope.tmdbId! })) as any[]).find((m) => m.tmdbId === scope.tmdbId));
  return {
    call,
    title: String(lookup.title ?? itemKey),
    find,
    async add(search: boolean) {
      const choice = await defaults(call, 'Radarr', '/api/v3/movie', scope.ask1080);
      const body = { ...lookup, ...choice, monitored: true, minimumAvailability: lookup.minimumAvailability ?? 'released', addOptions: { searchForMovie: search } };
      const movie = learn(await call('POST', '/api/v3/movie', {}, body));
      scope.ask1080?.added.push(movie.id);
      return movie;
    },
  };
}

// One episode's series in Sonarr, found by its TVDB id (a TMDB or IMDb key is looked up first), added when missing
// with no episode wanted and no new ones either, so only the episodes MediaPeer hands over or asks for are wanted.
// Sonarr 4.0 adds a series with monitor "none" as unmonitored, and can set that again while it reads the show in
// (measured 2026-12-11), so the series is marked wanted once its first refresh is done.
async function sonarr(server: ArrServer, saveRootOnArr: string, itemKey: string, ask = false) {
  const scope: ArrScope = { movieIds: [], seriesIds: [], episodeIds: [], importUnder: saveRootOnArr, ...(ask && { ask1080: { profileId: -1, added: [] } }) };
  const call = client('Sonarr', server, scope);
  const key = parseKey(itemKey);
  const [lookup] = (await call('GET', '/api/v3/series/lookup', { term: `${key.type}:${key.id}` })) as any[];
  if (!isRecord(lookup) || !Number.isSafeInteger(lookup.tvdbId)) throw new ArrError(`Sonarr could not find the show of ${itemKey}.`);
  scope.tvdbId = lookup.tvdbId as number;
  const learn = (series: any) => {
    if (series && Number.isSafeInteger(series.id) && series.tvdbId === scope.tvdbId) scope.seriesIds.push(series.id);
    return series;
  };
  return {
    call,
    title: `${lookup.title ?? itemKey} S${String(key.season).padStart(2, '0')}E${String(key.episode).padStart(2, '0')}`,
    find: async () => learn(((await call('GET', '/api/v3/series', { tvdbId: scope.tvdbId! })) as any[]).find((s) => s.tvdbId === scope.tvdbId)),
    async add() {
      const choice = await defaults(call, 'Sonarr', '/api/v3/series', scope.ask1080);
      const languages = await call('GET', '/api/v3/languageprofile').catch(() => []);
      const language = Array.isArray(languages) && languages[0]?.id !== undefined ? { languageProfileId: languages[0].id } : {};
      const addOptions = { monitor: 'none', searchForMissingEpisodes: false, searchForCutoffUnmetEpisodes: false };
      const series = learn(await call('POST', '/api/v3/series', {}, { ...lookup, ...choice, ...language, monitored: true, monitorNewItems: 'none', seasonFolder: true, addOptions }));
      scope.ask1080?.added.push(series.id);
      for (const end = Date.now() + 60_000; Date.now() < end; await sleep(500)) {
        const busy = ((await call('GET', '/api/v3/command')) as { name: string; status: string }[]).some((c) => c.name === 'RefreshSeries' && ['queued', 'started'].includes(c.status));
        if (!busy) break;
      }
      await call('PUT', '/api/v3/series/editor', {}, { seriesIds: [series.id], monitored: true });
      if (!(await call('GET', `/api/v3/series/${series.id}`)).monitored) throw new ArrError(`Sonarr did not keep ${lookup.title ?? itemKey} wanted.`);
      return { ...series, monitored: true };
    },
    // The series' episodes with these numbers, once Sonarr has read them in (a new series takes a few seconds).
    async episodes(seriesId: number, season: number, numbers: number[], ms = 60_000): Promise<any[]> {
      for (const end = Date.now() + ms; ; await sleep(1000)) {
        const all = (await call('GET', '/api/v3/episode', { seriesId })) as any[];
        const found = all.filter((e) => e.seasonNumber === season && numbers.includes(e.episodeNumber));
        if (found.length === numbers.length) {
          scope.episodeIds.push(...found.map((e) => e.id));
          return found;
        }
        if (Date.now() > end) throw new ArrError(`Sonarr does not list season ${season} episode ${numbers.join(', ')} of this show.`);
      }
    },
  };
}

export type HandOver = { state: 'handed-over'; arr: ArrName; path: string } | { state: 'kept'; why: string };

// Gives a saved copy to Radarr or Sonarr: adds the title when missing (monitored, no search), then imports the file in
// Move mode so it lands in the user's own folder with their naming. A title that already has a file there keeps its
// file, and the saved copy stays where it is. beforeMove runs just before the file is moved. Throws when it did not work.
export async function handOver(arr: ArrConfig, itemKey: string, savedPathOnArr: string, beforeMove: () => Promise<void>): Promise<HandOver> {
  const server = serverFor(arr, itemKey);
  const name = arrFor(itemKey);
  if (!server) throw new ArrError(`${name} is not set up.`);
  const kept = (title: string): HandOver => ({ state: 'kept', why: `${name} already has a file for ${title}, so the saved copy stays in MediaPeer's folder.` });
  const folder = dirname(savedPathOnArr);

  if (name === 'Radarr') {
    const movie = await radarr(server, savesOnArr(arr, itemKey), itemKey);
    const found = (await movie.find()) ?? (await movie.add(false));
    if (found.hasFile) return kept(movie.title);
    const [file] = ((await movie.call('GET', '/api/v3/manualimport', { folder, filterExistingFiles: false })) as any[]).filter((f) => f.path === savedPathOnArr);
    if (!file) throw new ArrError(`Radarr does not see the saved copy at ${savedPathOnArr}. Check that Radarr can read MediaPeer's save folder there (MEDIAPEER_SAVE_ROOT_ON_ARR).`);
    await beforeMove();
    const files = [{ path: file.path, movieId: found.id, quality: file.quality, languages: file.languages ?? [], releaseGroup: file.releaseGroup ?? '', indexerFlags: file.indexerFlags ?? 0, downloadId: '' }];
    return finish(movie.call, name, await movie.call('POST', '/api/v3/command', {}, { name: 'ManualImport', importMode: 'move', files }), async () => {
      const after = await movie.call('GET', `/api/v3/movie/${found.id}`);
      return after.hasFile ? after.movieFile?.path : undefined;
    });
  }

  const key = parseKey(itemKey);
  const show = await sonarr(server, savesOnArr(arr, itemKey), itemKey);
  const series = (await show.find()) ?? (await show.add());
  // No seriesId here: Sonarr 4.0 then reads the series' own folder, which a show just added does not have yet (HTTP 500).
  const [file] = ((await show.call('GET', '/api/v3/manualimport', { folder, filterExistingFiles: false })) as any[]).filter((f) => f.path === savedPathOnArr);
  if (!file) throw new ArrError(`Sonarr does not see the saved copy at ${savedPathOnArr}. Check that Sonarr can read MediaPeer's save folder there (MEDIAPEER_SAVE_ROOT_ON_ARR).`);
  const parsed: number[] = (file.episodes ?? []).filter((e: any) => e.seasonNumber === key.season).map((e: any) => e.episodeNumber);
  const episodes = await show.episodes(series.id, key.season!, parsed.includes(key.episode!) ? parsed : [key.episode!]);
  if (episodes.some((e) => e.hasFile)) return kept(show.title);
  const episodeIds = episodes.map((e) => e.id);
  await beforeMove();
  const files = [{ path: file.path, seriesId: series.id, episodeIds, quality: file.quality, languages: file.languages ?? [], releaseGroup: file.releaseGroup ?? '', indexerFlags: file.indexerFlags ?? 0, downloadId: '' }];
  const done = await finish(show.call, name, await show.call('POST', '/api/v3/command', {}, { name: 'ManualImport', importMode: 'move', files }), async () => {
    const [first] = (await show.call('GET', '/api/v3/episode', { seriesId: series.id })).filter((e: any) => e.id === episodeIds[0]);
    return first?.hasFile ? (await show.call('GET', `/api/v3/episodefile/${first.episodeFileId}`)).path : undefined;
  });
  await show.call('PUT', '/api/v3/episode/monitor', {}, { episodeIds, monitored: true });
  return done;
}

async function finish(call: Call, name: ArrName, command: { id: number }, imported: () => Promise<string | undefined>): Promise<HandOver> {
  const result = await waitForCommand(call, name, command.id, 120_000);
  const path = await imported();
  if (!path) throw new ArrError(`${name} could not move the saved copy out of MediaPeer's save folder (${name} said: ${result.status}${result.message ? `, ${result.message}` : ''}). Usually ${name} cannot write there: run MediaPeer as the same user as ${name} (on Unraid, PUID 99 and PGID 100).`);
  return { state: 'handed-over', arr: name, path };
}

// A yes to "Get it back?": the title is added to Radarr or Sonarr (or found there), wanted, and searched for, so it
// downloads the normal way. Its size may differ from the friend's file.
export function getBackFrom(arr: ArrConfig | undefined): GetBack {
  return async (itemKey) => {
    const server = serverFor(arr, itemKey);
    const name = arrFor(itemKey);
    if (!arr || !server) return { ok: false, error: `${name} is not set up, so MediaPeer cannot download it for you.` };
    try {
      if (name === 'Radarr') {
        const movie = await radarr(server, savesOnArr(arr, itemKey), itemKey);
        const found = await movie.find();
        if (!found) {
          await movie.add(true);
          return { ok: true, note: `Added to Radarr, which is searching for it. Its size may differ from your friend's copy.` };
        }
        if (found.hasFile) return { ok: true, note: 'Radarr already has it.' };
        await movie.call('PUT', '/api/v3/movie/editor', {}, { movieIds: [found.id], monitored: true });
        await movie.call('POST', '/api/v3/command', {}, { name: 'MoviesSearch', movieIds: [found.id] });
        return { ok: true, note: 'Radarr is searching for it. Its size may differ from your friend\'s copy.' };
      }
      const key = parseKey(itemKey);
      const show = await sonarr(server, savesOnArr(arr, itemKey), itemKey);
      const series = (await show.find()) ?? (await show.add());
      const [episode] = await show.episodes(series.id, key.season!, [key.episode!]);
      if (episode.hasFile) return { ok: true, note: 'Sonarr already has it.' };
      await show.call('PUT', '/api/v3/episode/monitor', {}, { episodeIds: [episode.id], monitored: true });
      await show.call('POST', '/api/v3/command', {}, { name: 'EpisodeSearch', episodeIds: [episode.id] });
      return { ok: true, note: 'Sonarr is searching for it. Its size may differ from your friend\'s copy.' };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  };
}

// Asks a member's own Radarr or Sonarr for a title in 1080p (owner, 2026-12-21): one being watched that only
// friends' 4K copies have, with Save 4K copies to my box off (ask1080.ts). itemKeys: one movie, or episodes of one show.
// A movie not in Radarr is added with the member's own profile that gets 1080p and not 4K, searched for as it is added:
// one write. A show not in Sonarr is added the same way (the way a hand-over adds one), then the episodes are marked
// wanted and searched for. A title already there is only searched for, as its own Search button does: nothing else of
// it changes; when its own profile lets in 4K, a search could fetch 4K, so nothing is asked and the answer says why.
// The client refuses any other write before it is sent (checkArrRequest, ask1080).
export async function ask1080p(arr: ArrConfig | undefined, itemKeys: string[]): Promise<{ ok: true; note: string } | { ok: false; error: string }> {
  const first = itemKeys[0]!;
  const server = serverFor(arr, first);
  const name = arrFor(first);
  if (!arr || !server) return { ok: false, error: `${name} is not set up.` };
  try {
    if (name === 'Radarr') {
      const movie = await radarr(server, savesOnArr(arr, first), first, true);
      const found = await movie.find();
      if (!found) {
        await movie.add(true);
        return { ok: true, note: 'Radarr is getting it.' };
      }
      if (found.hasFile) return { ok: true, note: 'Radarr already has it.' };
      if (!(await gets1080(movie.call, found.qualityProfileId))) return { ok: false, error: `Radarr has ${movie.title} on a quality profile that gets 4K. Change it to a 1080p profile in Radarr.` };
      await movie.call('POST', '/api/v3/command', {}, { name: 'MoviesSearch', movieIds: [found.id] });
      return { ok: true, note: 'Radarr is searching for it.' };
    }
    const show = await sonarr(server, savesOnArr(arr, first), first, true);
    const found = await show.find();
    if (found && !(await gets1080(show.call, found.qualityProfileId))) return { ok: false, error: `Sonarr has ${found.title ?? 'this show'} on a quality profile that gets 4K. Change it to a 1080p profile in Sonarr.` };
    const series = found ?? (await show.add());
    const seasons = new Map<number, number[]>();
    for (const key of itemKeys) {
      const { season, episode } = parseKey(key);
      seasons.set(season!, [...(seasons.get(season!) ?? []), episode!]);
    }
    const episodes = [];
    for (const [season, numbers] of seasons) episodes.push(...(await show.episodes(series.id, season, numbers)));
    const wanted = episodes.filter((e) => !e.hasFile).map((e) => e.id);
    if (wanted.length === 0) return { ok: true, note: 'Sonarr already has it.' };
    if (!found) await show.call('PUT', '/api/v3/episode/monitor', {}, { episodeIds: wanted, monitored: true });
    await show.call('POST', '/api/v3/command', {}, { name: 'EpisodeSearch', episodeIds: wanted });
    return { ok: true, note: found ? 'Sonarr is searching for it.' : 'Sonarr is getting it.' };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

async function gets1080(call: Call, profileId: unknown): Promise<boolean> {
  const profile = ((await call('GET', '/api/v3/qualityprofile')) as { id: number; items?: ProfileItem[] }[]).find((p) => p.id === profileId);
  return profile !== undefined && is1080Profile(profile);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
