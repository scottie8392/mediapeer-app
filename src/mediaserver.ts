import { readFileSync } from 'node:fs';
import { containerOf, isRecord, pickIds } from './domain.ts';
import type { Catalog, CopyFacts, Details, Episode, Library, Movie, Quality, ScanDue, Series, SeriesIds, ServerInfo, ServerKind, ServerUser, Show, UserData, UserPolicy } from './domain.ts';

export type Mode = 'readOnly' | 'setup' | 'library' | 'userData';
export type Server = { kind: ServerKind; url: string };
// serverKey: an admin API key for item lists. In any user's view Emby 4.10 folds two items of one title in one
// library (a pointer and the real copy beside it) into the older one, the pointer; with no user it lists both.
export type Connection = Server & { token: string; userId?: string; serverKey?: string };
export type LibraryScope = { pointerPaths: string[]; taskIds?: string[]; libraryIds?: string[]; wholeServer?: true };

export class WriteRefused extends Error {}
export class UnknownLibrary extends Error {}

export class MediaServerError extends Error {
  readonly status: number | undefined;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

export const API_KEY_APP = 'MediaPeer';

const SETUP_WRITES = [
  /^\/Users\/AuthenticateByName$/,
  /^\/Users\/New$/,
  /^\/Users\/[0-9a-f-]+\/Policy$/i,
  /^\/Users\/[0-9a-f-]+\/Password$/i,
  /^\/Users\/Password$/,
];

type Query = Record<string, string | number | boolean | undefined>;
// targets: the items a userData client may write a user's heart, played state and position onto.
type Args = { query?: Query; body?: unknown; scope?: LibraryScope; targets?: string[] };

export function checkRequest(mode: Mode, method: string, path: string, args: Args = {}): void {
  if (method === 'GET') return;
  if (mode === 'setup' && method === 'POST' && SETUP_WRITES.some((re) => re.test(path))) return;
  if (mode === 'library' && args.scope && isLibraryWrite(method, path, args, args.scope)) return;
  if (mode === 'userData' && args.targets && isUserDataWrite(method, path, args, args.targets)) return;
  throw new WriteRefused(`MediaPeer's ${mode} client refused ${method} ${path}`);
}

const USER_DATA_FIELDS = ['IsFavorite', 'Played', 'PlayCount', 'PlaybackPositionTicks', 'LastPlayedDate'];

// Measured 2026-12-11 (test/servers/userdata-probe.ts): on Jellyfin 12.4 the UserData call sets all five fields;
// on Emby 4.10 it sets all but the heart, which only the FavoriteItems call sets.
function isUserDataWrite(method: string, path: string, { query = {}, body }: Args, targets: string[]): boolean {
  if (method !== 'POST' || Object.values(query).some((v) => v !== undefined)) return false;
  const data = /^\/Users\/[0-9a-f-]+\/Items\/([^/]+)\/UserData$/i.exec(path);
  if (data) return targets.includes(data[1]!) && isRecord(body) && Object.keys(body).every((k) => USER_DATA_FIELDS.includes(k));
  const heart = /^\/Users\/[0-9a-f-]+\/FavoriteItems\/([^/]+)$/i.exec(path);
  return heart !== null && targets.includes(heart[1]!) && body === undefined;
}

// The same scan as a library's own "Scan library files": new, changed and removed files only, no metadata or images replaced.
const LIBRARY_SCAN: Query = { Recursive: true, MetadataRefreshMode: 'Default', ImageRefreshMode: 'Default', ReplaceAllMetadata: false, ReplaceAllImages: false };

function isLibraryWrite(method: string, path: string, { query = {}, body }: Args, scope: LibraryScope): boolean {
  const ours = (p: unknown) => typeof p === 'string' && scope.pointerPaths.includes(p);
  switch (`${method} ${path}`) {
    case 'POST /Auth/Keys':
      return query.App === API_KEY_APP;
    case 'POST /Library/Refresh':
      return scope.wholeServer === true;
    case 'POST /Library/VirtualFolders/Paths':
      return isRecord(body) && body.Path === undefined && isRecord(body.PathInfo) && ours(body.PathInfo.Path);
    case 'DELETE /Library/VirtualFolders/Paths':
      return ours(query.Path);
  }
  const scan = /^\/Items\/([^/]+)\/Refresh$/.exec(path);
  if (method === 'POST' && scan) return (scope.libraryIds ?? []).includes(scan[1]!) && body === undefined && sameQuery(query, LIBRARY_SCAN);
  const task = /^\/ScheduledTasks\/Running\/([0-9a-f]+)$/.exec(path);
  return method === 'POST' && task !== null && (scope.taskIds ?? []).includes(task[1]!);
}

function sameQuery(query: Query, expected: Query): boolean {
  const keys = Object.keys(query).filter((k) => query[k] !== undefined);
  return keys.length === Object.keys(expected).length && keys.every((k) => k in expected && String(query[k]) === String(expected[k]));
}

const PAGE_SIZE = 10_000;
// A file's size, measured 2026-12-19 on the test servers: Emby 4.10 sends it as Size when asked, about 10 bytes an
// item, for a movie or episode with a real file (a .strm has none). Jellyfin 12.4 ignores Size and sends it only
// inside MediaSources, which costs 0.9 to 1.7 KB an item on the test clip and 1 to 10 KB on real files. So a
// Jellyfin read keeps the sizes of the last one by item id, and looks up only the missing ones (Facts).
// The picture's Width and Height, and RunTimeTicks, come with the items on both (measured 2026-12-19: Emby sends the
// two only when asked for, about 20 bytes an item). The codec, HDR and bit rate come only inside MediaSources, so
// they are looked up the same way as Jellyfin's sizes.
const ITEM_FIELDS: Record<ServerKind, string> = {
  emby: 'ProviderIds,DateCreated,Path,ProductionYear,Size,Width,Height,PremiereDate',
  jellyfin: 'ProviderIds,DateCreated,Path,Width,Height,PremiereDate',
};
// Movies and series also bring what the library screen shows. Measured 2026-12-11: Emby 4.10 sends the two ratings
// only when asked for; Jellyfin 12.4 always sends them and ignores the names.
const DETAIL_FIELDS = ',Genres,CommunityRating,OfficialRating';
const DISC_TYPES = new Set(['Iso', 'BluRay', 'Dvd']);
// The version the media server sees in its devices list: package.json's, so it follows each release.
const VERSION = String(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version).replace(/[^0-9A-Za-z.+-]/g, '');
const CLIENT_FIELDS = `Client="MediaPeer", Device="MediaPeer", DeviceId="mediapeer", Version="${VERSION}"`;

type Call = (method: 'GET' | 'POST' | 'DELETE', path: string, query?: Query, body?: unknown) => Promise<unknown>;

function authHeaders(token: string | undefined): Record<string, string> {
  const auth = `MediaBrowser ${CLIENT_FIELDS}${token ? `, Token="${token}"` : ''}`;
  return { Authorization: auth, 'X-Emby-Authorization': auth, ...(token ? { 'X-Emby-Token': token } : {}) };
}

function transport(server: Server, mode: Mode, token?: string, scope?: LibraryScope, targets?: string[]): Call {
  return async (method, path, query = {}, body) => {
    checkRequest(mode, method, path, { query, body, scope, targets });
    const url = new URL(server.url.replace(/\/+$/, '') + path);
    for (const [key, value] of Object.entries(query)) if (value !== undefined) url.searchParams.set(key, String(value));
    const headers: Record<string, string> = { Accept: 'application/json', ...authHeaders(token) };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let res: Response;
    try {
      res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(120_000) });
    } catch (err) {
      throw new MediaServerError(`Could not reach the ${server.kind} server at ${server.url}: ${(err as Error).message}`);
    }
    const text = await res.text();
    if (!res.ok) throw new MediaServerError(`${server.kind} answered ${res.status} to ${method} ${path}: ${text.slice(0, 200)}`, res.status);
    if (!text) return undefined;
    try {
      return JSON.parse(text);
    } catch {
      throw new MediaServerError(`${server.kind} sent something that is not JSON for ${method} ${path}`, res.status);
    }
  };
}

export function streamItem(conn: Connection, itemId: string, range: string | undefined, signal: AbortSignal): Promise<Response> {
  const url = new URL(`${conn.url.replace(/\/+$/, '')}/Videos/${encodeURIComponent(itemId)}/stream`);
  url.searchParams.set('static', 'true');
  return fetch(url, { headers: { ...authHeaders(conn.token), ...(range ? { Range: range } : {}) }, signal });
}

// Where Emby or Jellyfin usually answers, from inside the container or beside it. 8920 is their HTTPS port.
const NEAR = ['host.docker.internal', '172.17.0.1', '127.0.0.1'];
export const SERVER_URLS = [...NEAR.map((host) => `http://${host}:8096`), ...NEAR.map((host) => `https://${host}:8920`)];

export type Found = { kind: ServerKind; url: string; name: string; version: string };

// Each server answering its public info at one of the urls, once, in the order given. Jellyfin names itself in
// ProductName; Emby 4.10 sends none (measured 2026-12-11).
export async function findServers(urls: string[], timeoutMs = 2_000): Promise<Found[]> {
  const answers = await Promise.all(
    urls.map(async (url) => {
      try {
        const res = await fetch(`${url.replace(/\/+$/, '')}/System/Info/Public`, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
        const info: unknown = res.ok ? await res.json() : undefined;
        if (!isRecord(info) || !str(info.Id) || !str(info.Version)) return undefined;
        const kind: ServerKind = /jellyfin/i.test(str(info.ProductName) ?? '') ? 'jellyfin' : 'emby';
        return { id: info.Id as string, found: { kind, url: url.replace(/\/+$/, ''), name: str(info.ServerName) ?? kind, version: info.Version as string } };
      } catch {
        return undefined;
      }
    }),
  );
  const found = new Map<string, Found>();
  for (const a of answers) if (a && !found.has(a.id)) found.set(a.id, a.found);
  return [...found.values()];
}

export function primaryImage(conn: Connection, itemId: string, signal: AbortSignal): Promise<Response> {
  const url = new URL(`${conn.url.replace(/\/+$/, '')}/Items/${encodeURIComponent(itemId)}/Images/Primary`);
  url.searchParams.set('maxWidth', '300');
  url.searchParams.set('quality', '90');
  return fetch(url, { headers: authHeaders(conn.token), signal });
}

// Items under MediaPeer's own folders (its pointers and saved copies), by their path on the server.
export type Placed = Map<string, string>;

// What a read does not get with its items (ITEM_FIELDS): a file's size on Jellyfin, and on both its codec, HDR and
// bit rate. known: what an earlier read of the same server found, by item id; it counts while the file has the same
// name. lookUpAtMost: how many of the rest it may look up now. Later reads look up the others.
export type Known = Pick<CopyFacts, 'sizeBytes' | 'quality'>;
// lookUpIn: the libraries whose items may be looked up, the ones shared on Sharing; absent, any. A library nobody
// shares is never scanned: an owner's unshared YouTube library of 19,000 items took the lookups (2026-12-21).
export type Facts = { known: ReadonlyMap<string, Known>; lookUpAtMost: number; lookUpIn?: readonly string[] };
const NO_FACTS: Facts = { known: new Map(), lookUpAtMost: 0 };

// The facts a catalog holds, by item id: what the next read of the same server starts from.
export function factsIn(catalog: Catalog | undefined): Map<string, Known> {
  const known = new Map<string, Known>();
  for (const items of [catalog?.movies ?? [], catalog?.episodes ?? []]) for (const { itemId, sizeBytes, quality } of items) known.set(itemId, { sizeBytes, quality });
  return known;
}

export type ReadClient = {
  info(): Promise<ServerInfo>;
  libraries(): Promise<Library[]>;
  catalog(onlyLibraryIds?: string[], skipUnder?: string, facts?: Facts): Promise<Catalog>;
  // The own server's catalog without the pointers, and the ids of the items under MediaPeer's folders.
  ownCatalog(skipUnder: string | undefined, placedUnder: string[], facts?: Facts): Promise<{ catalog: Catalog; placed: Placed }>;
  user(): Promise<{ id: string; name: string }>;
  viewIds(): Promise<string[]>;
  // Of these item ids, the ones the server still lists as a file, asked the same way the catalog is read.
  listed(ids: string[]): Promise<Set<string>>;
};

export function readOnlyClient(conn: Connection): ReadClient {
  return reader(conn, transport(conn, 'readOnly', conn.token));
}

export type SetupClient = ReadClient & {
  holdsMoviesOrEpisodes(libraryId: string): Promise<boolean>;
  findServiceUser(): Promise<ServerUser | undefined>;
  createServiceUser(): Promise<ServerUser>;
  setServicePolicy(userId: string, policy: UserPolicy): Promise<void>;
  setServicePassword(userId: string, password: string): Promise<void>;
  signInServiceUser(password: string): Promise<{ token: string; userId: string }>;
};

export function setupClient(conn: Connection, serviceUserName: string): SetupClient {
  const call = transport(conn, 'setup', conn.token);
  const sameName = (name: string) => name.toLowerCase() === serviceUserName.toLowerCase();

  async function serviceUserRaw(userId: string): Promise<Record<string, unknown>> {
    const raw = await call('GET', `/Users/${userId}`);
    const user = parseUser(raw);
    if (!user || !sameName(user.name)) throw new WriteRefused(`User ${userId} is not the ${serviceUserName} user.`);
    if (user.policy.admin) throw new WriteRefused(`The ${serviceUserName} user is an administrator; MediaPeer will not change it.`);
    return raw as Record<string, unknown>;
  }

  return {
    ...reader(conn, call),
    async holdsMoviesOrEpisodes(libraryId) {
      const page = await call('GET', '/Items', { ParentId: libraryId, Recursive: true, IncludeItemTypes: 'Movie,Episode', Limit: 0 });
      return isRecord(page) && typeof page.TotalRecordCount === 'number' && page.TotalRecordCount > 0;
    },
    async findServiceUser() {
      const users = await call('GET', '/Users');
      return list(users).flatMap((u) => parseUser(u) ?? []).find((u) => sameName(u.name));
    },
    async createServiceUser() {
      const user = parseUser(await call('POST', '/Users/New', {}, { Name: serviceUserName }));
      if (!user) throw new MediaServerError(`${conn.kind} did not return the new user`);
      return user;
    },
    async setServicePolicy(userId, policy) {
      const raw = await serviceUserRaw(userId);
      const current = isRecord(raw.Policy) ? raw.Policy : {};
      await call('POST', `/Users/${userId}/Policy`, {}, { ...current, ...policyFields(policy) });
    },
    async setServicePassword(userId, password) {
      await serviceUserRaw(userId);
      const [path, query] = conn.kind === 'emby' ? [`/Users/${userId}/Password`, {}] : ['/Users/Password', { userId }];
      await call('POST', path, query, { Id: userId, ResetPassword: true });
      await call('POST', path, query, { Id: userId, CurrentPw: '', NewPw: password });
    },
    signInServiceUser: (password) => authenticate(conn, serviceUserName, password),
  };
}

export async function authenticate(server: Server, username: string, password: string): Promise<{ token: string; userId: string }> {
  const raw = await transport(server, 'setup')('POST', '/Users/AuthenticateByName', {}, { Username: username, Pw: password });
  if (isRecord(raw) && typeof raw.AccessToken === 'string' && isRecord(raw.User) && typeof raw.User.Id === 'string') {
    return { token: raw.AccessToken, userId: raw.User.Id };
  }
  throw new MediaServerError(`${server.kind} sign-in answered without a token`);
}

export async function mediapeerApiKey(conn: Connection): Promise<string> {
  const call = transport(conn, 'library', conn.token, { pointerPaths: [] });
  const find = async () => {
    const raw = await call('GET', '/Auth/Keys');
    const key = (isRecord(raw) ? list(raw.Items) : []).find((k) => isRecord(k) && k.AppName === API_KEY_APP && typeof k.AccessToken === 'string');
    return isRecord(key) ? (key.AccessToken as string) : undefined;
  };
  const existing = await find();
  if (existing) return existing;
  await call('POST', '/Auth/Keys', { App: API_KEY_APP });
  const made = await find();
  if (!made) throw new MediaServerError(`${conn.kind} made no API key for MediaPeer`);
  return made;
}

// What one user cares about, read with MediaPeer's API key. GET only; the same query shapes work on Emby 4.10 and Jellyfin 12.4.
// position: the user's resume position in ticks, when part-watched.
export type CareItem = { id: string; type: string; path?: string; seriesId?: string; season?: number; ids: SeriesIds; lastPlayed?: string; position?: number };

export type CareClient = {
  users(): Promise<ServerUser[]>;
  favorites(userId: string): Promise<CareItem[]>;
  resumable(userId: string): Promise<CareItem[]>;
  playedEpisodes(userId: string): Promise<CareItem[]>;
  items(ids: string[], userId: string): Promise<CareItem[]>;
  // Of these items, the ids marked played for the user.
  played(userId: string, ids: string[]): Promise<string[]>;
  // Of these items, when the user last played each one (the ones never played are left out).
  lastPlayed(userId: string, ids: string[]): Promise<Map<string, string>>;
  // The files every player on the server is playing now, for any user: each item's, and the version of it played (Emby
  // folds two items of one title into one). Measured 2026-12-21 on both servers (test/servers/playing-probe.ts).
  playing(): Promise<Set<string>>;
};

const RECENT_PLAYS = 500;
// Item ids per request: 50 Jellyfin ids are about 1.6 KB of query string.
const IDS_PER_CALL = 50;

export function careClient(conn: Connection): CareClient {
  const call = transport(conn, 'readOnly', conn.token);
  const query = async (userId: string, q: Query) => {
    const page = await call('GET', '/Items', { UserId: userId, Recursive: true, EnableImages: false, ...q });
    return (isRecord(page) ? list(page.Items) : []).flatMap((raw) => parseCareItem(raw) ?? []);
  };
  return {
    users: async () => list(await call('GET', '/Users')).flatMap((u) => parseUser(u) ?? []),
    favorites: (userId) => query(userId, { Filters: 'IsFavorite', IncludeItemTypes: 'Movie,Series,Season,Episode', Fields: 'Path,ProviderIds' }),
    resumable: (userId) => query(userId, { Filters: 'IsResumable', IncludeItemTypes: 'Movie,Episode', Fields: 'Path,UserDataLastPlayedDate' }),
    playedEpisodes: (userId) =>
      query(userId, {
        Filters: 'IsPlayed',
        IncludeItemTypes: 'Episode',
        SortBy: 'DatePlayed',
        SortOrder: 'Descending',
        Limit: RECENT_PLAYS,
        Fields: 'Path,UserDataLastPlayedDate',
      }),
    items: async (ids, userId) => (ids.length === 0 ? [] : query(userId, { Ids: ids.join(','), Fields: 'Path,ProviderIds' })),
    async played(userId, ids) {
      const found: string[] = [];
      for (let i = 0; i < ids.length; i += IDS_PER_CALL) {
        for (const item of await query(userId, { Ids: ids.slice(i, i + IDS_PER_CALL).join(','), Filters: 'IsPlayed' })) found.push(item.id);
      }
      return found;
    },
    async lastPlayed(userId, ids) {
      const found = new Map<string, string>();
      for (let i = 0; i < ids.length; i += IDS_PER_CALL) {
        for (const item of await query(userId, { Ids: ids.slice(i, i + IDS_PER_CALL).join(','), Fields: 'UserDataLastPlayedDate' })) if (item.lastPlayed) found.set(item.id, item.lastPlayed);
      }
      return found;
    },
    async playing() {
      const ids = new Set<string>();
      for (const session of list(await call('GET', '/Sessions')).filter(isRecord)) {
        const item = isRecord(session.NowPlayingItem) ? str(session.NowPlayingItem.Id) : undefined;
        if (!item) continue;
        ids.add(item);
        const source = isRecord(session.PlayState) ? str(session.PlayState.MediaSourceId) : undefined;
        if (source) ids.add(source);
      }
      const paths = new Set<string>();
      const all = [...ids];
      for (let i = 0; i < all.length; i += IDS_PER_CALL) {
        const page = await call('GET', '/Items', { Ids: all.slice(i, i + IDS_PER_CALL).join(','), Recursive: true, Fields: 'Path', EnableImages: false, EnableUserData: false });
        for (const raw of isRecord(page) ? list(page.Items).filter(isRecord) : []) if (typeof raw.Path === 'string') paths.add(raw.Path);
      }
      return paths;
    },
  };
}

function parseCareItem(raw: unknown): CareItem | undefined {
  if (!isRecord(raw) || typeof raw.Id !== 'string' || typeof raw.Type !== 'string') return undefined;
  const userData = isRecord(raw.UserData) ? raw.UserData : {};
  return {
    id: raw.Id,
    type: raw.Type,
    path: str(raw.Path),
    seriesId: str(raw.SeriesId),
    season: int(raw.Type === 'Season' ? raw.IndexNumber : raw.ParentIndexNumber),
    ids: pickIds(providerIds(raw), ['tvdb', 'tmdb', 'imdb']),
    lastPlayed: str(userData.LastPlayedDate),
    ...(typeof userData.PlaybackPositionTicks === 'number' && userData.PlaybackPositionTicks > 0 && { position: userData.PlaybackPositionTicks }),
  };
}

// Each user's heart, played state and position, read with MediaPeer's API key and written only onto the target items.
export type UserDataClient = {
  userIds(): Promise<string[]>;
  // undefined when the server no longer has the item.
  userData(userId: string, itemId: string): Promise<UserData | undefined>;
  setUserData(userId: string, itemId: string, next: UserData, current: UserData): Promise<void>;
};

export function userDataClient(conn: Connection, targets: string[]): UserDataClient {
  const call = transport(conn, 'userData', conn.token, undefined, targets);
  return {
    userIds: async () => list(await call('GET', '/Users')).flatMap((u) => (isRecord(u) && typeof u.Id === 'string' ? [u.Id] : [])),
    async userData(userId, itemId) {
      let raw: unknown;
      try {
        raw = await call('GET', `/Users/${userId}/Items/${itemId}`);
      } catch (err) {
        if (err instanceof MediaServerError && (err.status === 404 || err.status === 400)) return undefined;
        throw err;
      }
      return isRecord(raw) && raw.Id === itemId ? parseUserData(raw.UserData) : undefined;
    },
    async setUserData(userId, itemId, next, current) {
      const { favorite, played, playCount, positionTicks, lastPlayed } = next;
      if (played !== current.played || playCount !== current.playCount || positionTicks !== current.positionTicks || lastPlayed !== current.lastPlayed || (conn.kind === 'jellyfin' && favorite !== current.favorite)) {
        const body = { IsFavorite: favorite, Played: played, PlayCount: playCount, PlaybackPositionTicks: positionTicks, ...(lastPlayed && { LastPlayedDate: lastPlayed }) };
        await call('POST', `/Users/${userId}/Items/${itemId}/UserData`, {}, body);
      }
      if (conn.kind === 'emby' && favorite && !current.favorite) await call('POST', `/Users/${userId}/FavoriteItems/${itemId}`);
    },
  };
}

function parseUserData(raw: unknown): UserData {
  const d = isRecord(raw) ? raw : {};
  const lastPlayed = str(d.LastPlayedDate);
  return {
    favorite: d.IsFavorite === true,
    played: d.Played === true,
    playCount: int(d.PlayCount) ?? 0,
    positionTicks: num(d.PlaybackPositionTicks) ?? 0,
    ...(lastPlayed && !Number.isNaN(Date.parse(lastPlayed)) && { lastPlayed }),
  };
}

// The folders a server's libraries use, and the names in one folder (undefined when it is not there), read with
// MediaPeer's API key. Emby 4.10 and Jellyfin 12.4 answer 404 for a missing folder (test/servers/folders-probe.ts).
export type FolderLister = { locations(): Promise<string[]>; list(path: string): Promise<string[] | undefined> };

export function folderLister(conn: Connection): FolderLister {
  const call = transport(conn, 'readOnly', conn.token);
  return {
    locations: async () => list(await call('GET', '/Library/VirtualFolders')).flatMap((lib) => (isRecord(lib) ? list(lib.Locations).filter((l): l is string => typeof l === 'string') : [])),
    async list(path) {
      try {
        const entries = await call('GET', '/Environment/DirectoryContents', { Path: path, IncludeFiles: true, IncludeDirectories: true });
        return list(entries).flatMap((e) => (isRecord(e) && typeof e.Name === 'string' ? [e.Name] : []));
      } catch (err) {
        if (err instanceof MediaServerError && err.status === 404) return undefined;
        throw err;
      }
    },
  };
}

export type LibraryClient = {
  addPath(libraryId: string, path: string): Promise<boolean>;
  // Takes the path out of every library that holds it except keep, and answers those libraries' ids.
  removePath(path: string, keep?: string): Promise<string[]>;
  scan(due: ScanDue): Promise<void>;
  refreshPeople(): Promise<void>;
};

export function libraryClient(conn: Connection, pointerPaths: string[]): LibraryClient {
  const call = transport(conn, 'library', conn.token, { pointerPaths });
  const folders = async () => list(await call('GET', '/Library/VirtualFolders')).filter(isRecord);
  const which = (lib: Record<string, unknown>) => (conn.kind === 'emby' ? { Id: lib.ItemId as string } : { Name: lib.Name as string });

  return {
    async addPath(libraryId, path) {
      const lib = (await folders()).find((f) => f.ItemId === libraryId);
      if (!lib) throw new UnknownLibrary(`No library with id ${libraryId} on this ${conn.kind} server.`);
      if (list(lib.Locations).includes(path)) return false;
      await call('POST', '/Library/VirtualFolders/Paths', { refreshLibrary: false }, { ...which(lib), PathInfo: { Path: path } });
      return true;
    },
    async removePath(path, keep) {
      const holding = (await folders()).filter((f) => f.ItemId !== keep && list(f.Locations).includes(path));
      for (const lib of holding) await call('DELETE', '/Library/VirtualFolders/Paths', { ...which(lib), Path: path, refreshLibrary: false });
      return holding.map((lib) => lib.ItemId as string);
    },
    async scan(due) {
      const libraries = new Set((await folders()).map((f) => f.ItemId));
      const ids = Object.keys(due).filter((id) => libraries.has(id));
      // Jellyfin 12.4 finds a newly added folder only in a scan of the whole server (test/servers/refresh-probe.ts).
      if (conn.kind === 'jellyfin' && ids.some((id) => due[id] === 'folder-added')) {
        await transport(conn, 'library', conn.token, { pointerPaths, wholeServer: true })('POST', '/Library/Refresh');
        return;
      }
      const scanOne = transport(conn, 'library', conn.token, { pointerPaths, libraryIds: ids });
      for (const id of ids) await scanOne('POST', `/Items/${id}/Refresh`, LIBRARY_SCAN);
    },
    async refreshPeople() {
      const task = list(await call('GET', '/ScheduledTasks')).find((t) => isRecord(t) && t.Key === 'RefreshPeople' && typeof t.Id === 'string');
      if (!isRecord(task)) return;
      const id = task.Id as string;
      await transport(conn, 'library', conn.token, { pointerPaths, taskIds: [id] })('POST', `/ScheduledTasks/Running/${id}`);
    },
  };
}

function reader(conn: Connection, call: Call): ReadClient {
  async function info(): Promise<ServerInfo> {
    const raw = await call('GET', '/System/Info/Public');
    if (!isRecord(raw)) throw new MediaServerError(`${conn.kind} sent no server info`);
    return { kind: conn.kind, name: str(raw.ServerName) ?? conn.kind, version: str(raw.Version) ?? 'unknown' };
  }

  const listCall = conn.serverKey ? transport(conn, 'readOnly', conn.serverKey) : call;

  // from: each item's library, by its id, when read by library.
  async function items(type: 'Movie' | 'Series' | 'Episode', parentIds: (string | undefined)[], from?: Map<string, string | undefined>, fields?: string): Promise<Record<string, unknown>[]> {
    const byId = new Map<string, Record<string, unknown>>();
    for (const parentId of parentIds) {
      for (let start = 0; ; start += PAGE_SIZE) {
        const page = await listCall('GET', '/Items', {
          ParentId: parentId,
          Recursive: true,
          IncludeItemTypes: type,
          Fields: fields ?? ITEM_FIELDS[conn.kind] + (type === 'Episode' ? '' : DETAIL_FIELDS),
          SortBy: 'SortName',
          SortOrder: 'Ascending',
          EnableImages: false,
          EnableUserData: false,
          EnableTotalRecordCount: false,
          StartIndex: start,
          Limit: PAGE_SIZE,
          UserId: conn.serverKey ? undefined : conn.userId,
        });
        const batch = isRecord(page) ? list(page.Items).filter(isRecord) : [];
        for (const item of batch) if (typeof item.Id === 'string') byId.set(item.Id, item), from?.set(item.Id, parentId);
        if (batch.length < PAGE_SIZE) break;
      }
    }
    return [...byId.values()].filter((item) => item.Type === type && item.LocationType !== 'Virtual');
  }

  async function viewIds(): Promise<string[]> {
    const raw = conn.kind === 'emby' ? await call('GET', `/Users/${conn.userId}/Views`) : await call('GET', '/UserViews', { userId: conn.userId });
    return (isRecord(raw) ? list(raw.Items) : []).flatMap((v) => (isRecord(v) && typeof v.Id === 'string' ? [v.Id] : []));
  }

  // Jellyfin 12.4 lists one series per show even when its episodes sit in two folders (a pointer folder and a saved
  // copy's); the other series answers only when asked for by id. Without it those episodes would have no show ids.
  async function hiddenSeries(episodes: Record<string, unknown>[], series: Map<string, Show>): Promise<void> {
    const missing = new Set(episodes.flatMap((e) => (typeof e.SeriesId === 'string' && !series.has(e.SeriesId) ? [e.SeriesId] : [])));
    for (const id of missing) {
      const raw = await call('GET', conn.userId ? `/Users/${conn.userId}/Items/${id}` : `/Items/${id}`).catch(() => undefined);
      if (isRecord(raw) && raw.Type === 'Series') series.set(id, parseShow(raw));
    }
  }

  async function amongViews(libraryIds: string[]): Promise<string[]> {
    const views = new Set(await viewIds());
    return libraryIds.filter((id) => views.has(id));
  }

  // The items with these ids, asked for IDS_PER_CALL at a time the way the catalog is read, each passed to visit.
  async function eachById(ids: string[], query: Query, visit: (id: string, item: Record<string, unknown>) => void): Promise<void> {
    for (let i = 0; i < ids.length; i += IDS_PER_CALL) {
      const page = await listCall('GET', '/Items', { Ids: ids.slice(i, i + IDS_PER_CALL).join(','), Recursive: true, EnableImages: false, EnableUserData: false, UserId: conn.serverKey ? undefined : conn.userId, ...query });
      for (const item of isRecord(page) ? list(page.Items).filter(isRecord) : []) if (typeof item.Id === 'string' && item.LocationType !== 'Virtual') visit(item.Id, item);
    }
  }

  // What the items did not bring: the known facts of a file by the same name, then up to lookUpAtMost of the rest
  // looked up. A .strm, or a file with no extension, is never looked up: it has nothing to find, and would take the
  // place of one that has.
  async function fillFacts(items: (Movie | Episode)[], { known, lookUpAtMost }: Facts, lookable: (itemId: string) => boolean): Promise<void> {
    const missing = new Map<string, Movie | Episode>();
    const lacks = (item: Movie | Episode) => (conn.kind === 'jellyfin' && item.sizeBytes === undefined) || item.quality?.codec === undefined;
    for (const item of items) {
      const was = known.get(item.itemId);
      if (was && was.quality?.release === item.quality?.release) {
        item.sizeBytes ??= was.sizeBytes;
        if (was.quality?.codec !== undefined) item.quality = { ...item.quality, ...streamFacts(was.quality) };
      }
      if (lacks(item) && item.container && missing.size < lookUpAtMost && lookable(item.itemId)) missing.set(item.itemId, item);
    }
    await eachById([...missing.keys()], { Fields: 'MediaSources' }, (id, raw) => {
      const item = missing.get(id);
      if (!item) return;
      item.sizeBytes ??= sizeOf(raw);
      item.quality = { ...item.quality, ...streamsOf(raw) };
    });
  }

  // Whether an item is in one of these libraries: by the library it was read from, or, for a read not made by library
  // (a user's token), by its id listed in them.
  async function inLibraries(libraryIds: readonly string[], parents: (string | undefined)[], from: Map<string, string | undefined>): Promise<(itemId: string) => boolean> {
    const wanted = new Set(libraryIds);
    if (parents.every((p) => p !== undefined)) return (id) => wanted.has(from.get(id) ?? '');
    const ids = new Set((await items('Movie', [...wanted], undefined, 'Path')).map((i) => i.Id as string));
    for (const e of await items('Episode', [...wanted], undefined, 'Path')) ids.add(e.Id as string);
    return (id) => ids.has(id);
  }

  async function read(onlyLibraryIds: string[] | undefined, skipUnder: string | undefined, placedUnder: string[], facts: Facts): Promise<{ catalog: Catalog; placed: Placed }> {
    const takenAt = new Date().toISOString();
    const server = await info();
    // With no user to scope it, the server key reads only the libraries the user sees.
    const parents = onlyLibraryIds ? await amongViews(onlyLibraryIds) : conn.serverKey ? await viewIds() : [undefined];
    const folder = (path: string) => path.replace(/\/*$/, '/');
    const skip = skipUnder ? folder(skipUnder) : undefined;
    const placedFolders = placedUnder.map(folder);
    const placed: Placed = new Map();
    const kept = (raw: Record<string, unknown>[]) =>
      raw.filter((item) => {
        const path = str(item.Path);
        if (path && placedFolders.some((f) => path.startsWith(f))) placed.set(path, item.Id as string);
        return !(skip && path?.startsWith(skip));
      });
    const from = new Map<string, string | undefined>();
    const movies = kept(await items('Movie', parents, from)).map(parseMovie);
    const series = new Map((await items('Series', parents)).map((s) => [s.Id as string, parseShow(s)]));
    const rawEpisodes = kept(await items('Episode', parents, from));
    await hiddenSeries(rawEpisodes, series);
    const episodes = rawEpisodes.flatMap((e) => parseEpisode(e, series) ?? []);
    await fillFacts([...movies, ...episodes], facts, facts.lookUpIn && facts.lookUpAtMost > 0 ? await inLibraries(facts.lookUpIn, parents, from) : () => true);
    // Only the shows of the episodes listed: a series of pointers alone stays out.
    const shows = [...new Set(rawEpisodes.map((e) => str(e.SeriesId)))].flatMap((id) => (id && series.get(id)) || []);
    return { catalog: { server, takenAt, movies, episodes, shows }, placed };
  }

  return {
    info,
    async libraries() {
      const raw = await call('GET', '/Library/VirtualFolders');
      return list(raw).flatMap((lib) => parseLibrary(conn.kind, lib) ?? []);
    },
    catalog: async (onlyLibraryIds, skipUnder, facts = NO_FACTS) => (await read(onlyLibraryIds, skipUnder, [], facts)).catalog,
    ownCatalog: (skipUnder, placedUnder, facts = NO_FACTS) => read(undefined, skipUnder, placedUnder, facts),
    async user() {
      const raw = await call('GET', conn.userId ? `/Users/${conn.userId}` : '/Users/Me');
      if (!isRecord(raw) || typeof raw.Id !== 'string') throw new MediaServerError(`${conn.kind} did not say which user this token belongs to`);
      return { id: raw.Id, name: str(raw.Name) ?? raw.Id };
    },
    viewIds,
    async listed(ids) {
      const found = new Set<string>();
      await eachById(ids, {}, (id) => found.add(id));
      return found;
    },
  };
}

function parseLibrary(kind: ServerKind, raw: unknown): Library | undefined {
  if (!isRecord(raw) || typeof raw.ItemId !== 'string') return undefined;
  const accessId = kind === 'emby' ? str(raw.Guid) : raw.ItemId;
  if (!accessId) throw new MediaServerError(`Emby library "${str(raw.Name)}" has no Guid; this Emby version is not supported`);
  return { id: raw.ItemId, name: str(raw.Name) ?? raw.ItemId, collectionType: str(raw.CollectionType), accessId };
}

function parseUser(raw: unknown): ServerUser | undefined {
  if (!isRecord(raw) || typeof raw.Id !== 'string' || typeof raw.Name !== 'string') return undefined;
  const p = isRecord(raw.Policy) ? raw.Policy : {};
  // Measured 2026-12-12: Emby 4.10 and Jellyfin 12.4 send both dates only once the user has signed in.
  const used = [raw.LastActivityDate, raw.LastLoginDate].flatMap((d) => (typeof d === 'string' && !Number.isNaN(Date.parse(d)) ? [Date.parse(d)] : []));
  return {
    id: raw.Id,
    name: raw.Name,
    ...(used.length > 0 && { lastUsed: new Date(Math.max(...used)).toISOString() }),
    policy: {
      hidden: p.IsHidden === true,
      admin: p.IsAdministrator === true,
      disabled: p.IsDisabled === true,
      deletion: p.EnableContentDeletion === true || list(p.EnableContentDeletionFromFolders).length > 0,
      allFolders: p.EnableAllFolders === true,
      folderAccessIds: list(p.EnabledFolders).filter((f): f is string => typeof f === 'string'),
      playback: p.EnableMediaPlayback === true,
      liveTv: p.EnableLiveTvAccess === true || p.EnableLiveTvManagement === true,
      downloading: p.EnableContentDownloading === true,
      preferenceEditing: p.EnableUserPreferenceAccess === true,
      remoteAccess: p.EnableRemoteAccess === true,
    },
  };
}

function policyFields(p: UserPolicy): Record<string, unknown> {
  return {
    IsHidden: p.hidden,
    IsHiddenRemotely: p.hidden,
    IsHiddenFromUnusedDevices: p.hidden,
    IsAdministrator: p.admin,
    IsDisabled: p.disabled,
    EnableContentDeletion: p.deletion,
    EnableContentDeletionFromFolders: [],
    EnableAllFolders: p.allFolders,
    EnabledFolders: p.folderAccessIds,
    EnableMediaPlayback: p.playback,
    EnableLiveTvAccess: p.liveTv,
    EnableLiveTvManagement: p.liveTv,
    EnableContentDownloading: p.downloading,
    EnableSyncTranscoding: p.downloading,
    EnableMediaConversion: p.downloading,
    EnableUserPreferenceAccess: p.preferenceEditing,
    EnableRemoteAccess: p.remoteAccess,
    EnableAllChannels: false,
    EnabledChannels: [],
    EnableRemoteControlOfOtherUsers: false,
    EnableSharedDeviceControl: false,
    EnablePublicSharing: false,
    EnableCollectionManagement: false,
    EnableSubtitleManagement: false,
  };
}

function parseMovie(raw: Record<string, unknown>): Movie {
  return {
    kind: 'movie',
    itemId: raw.Id as string,
    title: str(raw.Name) ?? '',
    year: int(raw.ProductionYear),
    ids: pickIds(providerIds(raw), ['tmdb', 'imdb']),
    dateAdded: isoDate(raw.DateCreated),
    isDisc: isDisc(raw),
    sizeBytes: sizeOf(raw),
    container: containerOf(str(raw.Path)),
    ...qualityOf(raw),
    ...parseDetails(raw),
  };
}

// What the item brings of its file's quality (domain.ts, Quality): the file's name, the picture's size and the
// running time; the codec, HDR and bit rate too when it came with its MediaSources. Nothing for a .strm.
function qualityOf(raw: Record<string, unknown>): { quality?: Quality } {
  const path = str(raw.Path);
  if (!containerOf(path)) return {};
  const ticks = num(raw.RunTimeTicks);
  const width = int(raw.Width);
  const height = int(raw.Height);
  const quality: Quality = {
    release: path!.replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, ''),
    ...(width && width > 0 && { width }),
    ...(height && height > 0 && { height }),
    ...(ticks && ticks > 0 && { minutes: Math.round(ticks / 6e8) }),
    ...(/^\d{4}-\d{2}-\d{2}/.test(str(raw.PremiereDate) ?? '') && { released: str(raw.PremiereDate)!.slice(0, 10) }),
    ...streamsOf(raw),
  };
  return { quality };
}

// The video stream's codec, HDR and bit rate, from the first media source. Emby says HDR in VideoRange ("HDR 10") or
// ExtendedVideoType; Jellyfin in VideoRange ("HDR") and VideoRangeType ("DOVI", "HDR10").
function streamsOf(raw: Record<string, unknown>): Partial<Quality> {
  const source = list(raw.MediaSources)[0];
  const streams = isRecord(source) ? list(source.MediaStreams) : list(raw.MediaStreams);
  const video = streams.find((s): s is Record<string, unknown> => isRecord(s) && s.Type === 'Video');
  if (!video) return {};
  const codec = str(video.Codec)?.toLowerCase();
  const range = [video.VideoRange, video.VideoRangeType, video.ExtendedVideoType].map((v) => str(v) ?? '');
  const hdr = range.some((r) => /hdr|dovi|dolby|hlg/i.test(r));
  const bps = num(video.BitRate);
  return { ...(codec && { codec }), hdr, ...(bps && bps > 0 && { videoKbps: Math.round(bps / 1000) }), ...dims(video) };
}

const dims = (video: Record<string, unknown>) => {
  const width = int(video.Width);
  const height = int(video.Height);
  return { ...(width && width > 0 && { width }), ...(height && height > 0 && { height }) };
};

// The measured part of known facts, to lay over what a new read of the same file brought.
const streamFacts = ({ codec, hdr, videoKbps }: Quality): Partial<Quality> => ({ ...(codec && { codec }), ...(hdr !== undefined && { hdr }), ...(videoKbps && { videoKbps }) });

// A file's size in bytes: Emby's Size, or the first media source's, as Jellyfin sends it (ITEM_FIELDS).
function sizeOf(raw: Record<string, unknown>): number | undefined {
  const source = list(raw.MediaSources)[0];
  const size = num(raw.Size) ?? (isRecord(source) ? num(source.Size) : undefined);
  return size !== undefined && size > 0 ? size : undefined;
}

function parseShow(raw: Record<string, unknown>): Show {
  return { itemId: raw.Id as string, title: str(raw.Name) ?? '', year: int(raw.ProductionYear), ids: pickIds(providerIds(raw), ['tvdb', 'tmdb', 'imdb']), ...parseDetails(raw) };
}

// Fields with no value are left out, so a catalog of 20,000 titles stays small.
function parseDetails(raw: Record<string, unknown>): Details {
  const genres = list(raw.Genres).filter((g): g is string => typeof g === 'string' && g !== '');
  const rating = num(raw.CommunityRating);
  const officialRating = str(raw.OfficialRating);
  return { ...(genres.length > 0 && { genres }), ...(rating !== undefined && { rating }), ...(officialRating && { officialRating }) };
}

function parseEpisode(raw: Record<string, unknown>, shows: Map<string, Show>): Episode | undefined {
  const season = int(raw.ParentIndexNumber);
  const episode = int(raw.IndexNumber);
  if (season === undefined || episode === undefined) return undefined;
  const end = int(raw.IndexNumberEnd);
  const sizeBytes = sizeOf(raw);
  return {
    kind: 'episode',
    itemId: raw.Id as string,
    series: seriesOf(shows.get(str(raw.SeriesId) ?? '')) ?? { title: str(raw.SeriesName) ?? '', ids: {} },
    season,
    episode,
    episodeEnd: end !== undefined && end > episode ? end : undefined,
    title: str(raw.Name),
    dateAdded: isoDate(raw.DateCreated),
    isDisc: isDisc(raw),
    ...(sizeBytes !== undefined && { sizeBytes }),
    container: containerOf(str(raw.Path)),
    ...qualityOf(raw),
  };
}

const seriesOf = (show: Show | undefined): Series | undefined => show && { title: show.title, year: show.year, ids: show.ids };

function providerIds(raw: Record<string, unknown>): Record<string, unknown> {
  const ids = isRecord(raw.ProviderIds) ? raw.ProviderIds : {};
  return Object.fromEntries(Object.entries(ids).map(([k, v]) => [k.toLowerCase(), v]));
}

function isDisc(raw: Record<string, unknown>): boolean {
  return DISC_TYPES.has(str(raw.VideoType) ?? '') || /\.iso$/i.test(str(raw.Path) ?? '');
}

function isoDate(value: unknown): string {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  return new Date(Number.isNaN(ms) ? 0 : ms).toISOString();
}

const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const int = (v: unknown): number | undefined => (Number.isInteger(v) ? (v as number) : undefined);
