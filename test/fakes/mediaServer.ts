import { readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import type { ServerKind } from '../../src/domain.ts';

export type FakeLibrary = { name: string; itemId: string; guid: string; collectionType?: string };
// poster: the item's primary image, as a PNG.
export type FakeItem = Record<string, unknown> & { Id: string; Type: string; library: string; bytes?: Uint8Array; slow?: boolean; poster?: Uint8Array };
// LastActivityDate: set at each sign-in, and sent only once set, as Emby 4.10 and Jellyfin 12.4 do.
export type FakeUser = { Id: string; Name: string; password: string; Policy: Record<string, unknown>; LastActivityDate?: string };
export type FakeRequest = { method: string; path: string; query: string; body?: Record<string, unknown> };
export type FakeStream = { itemId: string; range: string | undefined; finished: boolean; closed: boolean };
export type FakeUserData = { IsFavorite?: boolean; PlaybackPositionTicks?: number; PlayCount?: number; Played?: boolean; LastPlayedDate?: string };

export type FakeMediaServer = {
  kind: ServerKind;
  url: string;
  apiKey: string;
  admin: { name: string; password: string };
  users: FakeUser[];
  items: FakeItem[];
  requests: FakeRequest[];
  locations: Map<string, string[]>;
  // What the server sees of the disk, as a container's paths: a folder it sees, mapped to the folder on this machine.
  // DirectoryContents lists only what is under one of them.
  mounts: Map<string, string>;
  apiKeys: { AppName: string; AccessToken: string }[];
  streams: FakeStream[];
  // What its players play now, as GET /Sessions lists it: the item, and the version of it played.
  playing: { itemId: string; sourceId?: string }[];
  owner: FakeUser;
  // Requests to a matching path answer 500 while this is set.
  failing?: RegExp;
  // Called with each request before it is answered: what the server does meanwhile, such as a scan finding a file.
  beforeAnswer?: (request: FakeRequest) => void;
  setUserData(userId: string, itemId: string, data: FakeUserData): void;
  userDataOf(userId: string, itemId: string): FakeUserData;
  writes(): FakeRequest[];
  close(): Promise<void>;
};

const hex = () => randomUUID().replace(/-/g, '');

export async function startFakeMediaServer(opts: { kind: ServerKind; libraries: FakeLibrary[]; items: FakeItem[] }): Promise<FakeMediaServer> {
  const { kind, libraries } = opts;
  const admin = { name: 'owner', password: 'owner-pass' };
  const users: FakeUser[] = [{ Id: hex(), Name: admin.name, password: admin.password, Policy: { ...defaultPolicy(), IsAdministrator: true } }];
  const tokens = new Map<string, string | null>();
  const apiKey = hex();
  tokens.set(apiKey, null);
  const requests: FakeRequest[] = [];
  const locations = new Map(libraries.map((lib) => [lib.itemId, [`/media/${lib.name}`]]));
  const mounts = new Map<string, string>();
  const apiKeys: { AppName: string; AccessToken: string }[] = [];
  const streams: FakeStream[] = [];
  const userData = new Map<string, FakeUserData>();
  const dataOf = (userId: string, itemId: string) => userData.get(`${userId}/${itemId}`) ?? {};
  const refreshPeopleId = 'ab12cd34ef56ab12cd34ef56ab12cd34';
  const serverId = hex();

  const accessId = (lib: FakeLibrary) => (kind === 'emby' ? lib.guid : lib.itemId);
  // Two items of one title in one library (a pointer and a real copy, or a series in two folders) fold into the
  // older one. Emby 4.10 folds movies, episodes and series in any user's view (a UserId, or a user's own token)
  // but not for an admin asking with no user; Jellyfin 12.4 folds series only, for everyone. Measured 2026-12-11.
  const titleKey = (it: FakeItem): string | undefined => {
    const ids = (x: FakeItem | undefined) =>
      Object.entries((x?.ProviderIds ?? {}) as Record<string, string>).map(([k, v]) => `${k.toLowerCase()}=${v}`).sort().join(',');
    if (it.Type === 'Movie' || it.Type === 'Series') return ids(it) ? `${it.library}|${it.Type}|${ids(it)}` : undefined;
    const series = ids(opts.items.find((x) => x.Id === it.SeriesId));
    return it.Type === 'Episode' && series ? `${it.library}|Episode|${series}|${it.ParentIndexNumber}|${it.IndexNumber}` : undefined;
  };
  const folded = (userView: boolean): Set<string> => {
    const first = new Set<string>();
    const hidden = new Set<string>();
    for (const it of opts.items) {
      if (!(kind === 'emby' ? userView && ['Movie', 'Episode', 'Series'].includes(it.Type) : it.Type === 'Series')) continue;
      const key = titleKey(it);
      if (key && first.has(key)) hidden.add(it.Id);
      else if (key) first.add(key);
    }
    return hidden;
  };
  const dto = (u: FakeUser) => ({ Id: u.Id, Name: u.Name, HasPassword: u.password !== '', ...(u.LastActivityDate && { LastActivityDate: u.LastActivityDate }), Policy: { ...u.Policy } });

  function handle(req: IncomingMessage, body: Record<string, unknown>, res: ServerResponse): void {
    const url = new URL(req.url ?? '/', 'http://fake');
    const path = url.pathname;
    const q = (name: string) => [...url.searchParams].find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];
    const request = { method: req.method ?? '', path, query: url.search, body };
    requests.push(request);
    fake.beforeAnswer?.(request);
    const send = (status: number, payload?: unknown) => {
      res.writeHead(status, payload === undefined ? {} : { 'content-type': 'application/json' });
      res.end(payload === undefined ? undefined : JSON.stringify(payload));
    };
    const route = `${req.method} ${path}`;
    if (fake.failing?.test(path)) return send(500, 'failing on purpose');

    // The fields each answers with, measured 2026-12-11: only Jellyfin names its product.
    if (route === 'GET /System/Info/Public') {
      return kind === 'emby'
        ? send(200, { LocalAddresses: [], RemoteAddresses: [], ServerName: 'fake-emby', Version: '4.10.2.0', Id: serverId })
        : send(200, { LocalAddress: 'http://127.0.0.1:8096', ServerName: 'fake-jellyfin', Version: '12.4.0', ProductName: 'Jellyfin Server', OperatingSystem: '', Id: serverId, StartupWizardCompleted: true });
    }
    if (route === 'POST /Users/AuthenticateByName') {
      const user = users.find((u) => u.Name.toLowerCase() === String(body.Username).toLowerCase());
      if (!user || user.password !== (body.Pw ?? '') || user.Policy.IsDisabled) return send(401, 'Invalid username or password');
      const token = hex();
      tokens.set(token, user.Id);
      user.LastActivityDate = new Date().toISOString();
      return send(200, { AccessToken: token, User: dto(user), ServerId: 'fake' });
    }

    const token = req.headers['x-emby-token'] ?? /Token="([^"]+)"/.exec(String(req.headers.authorization ?? ''))?.[1];
    if (typeof token !== 'string' || !tokens.has(token)) return send(401);
    const caller = tokens.get(token) ?? null;
    const callerUser = users.find((u) => u.Id === caller);
    const isAdmin = caller === null || callerUser?.Policy.IsAdministrator === true;
    const findUser = (id: string | undefined) => users.find((u) => u.Id === id);

    if (route === 'GET /Users') return isAdmin ? send(200, users.map(dto)) : send(403);
    if (route === 'GET /Users/Me') return kind === 'emby' || !callerUser ? send(500) : send(200, dto(callerUser));
    if (route === 'GET /Sessions') {
      const idle = { Id: hex(), DeviceId: 'phone', UserId: users[0]!.Id, PlayState: { CanSeek: false } };
      return isAdmin ? send(200, [idle, ...fake.playing.map((p) => ({ Id: hex(), DeviceId: 'tv', UserId: users[0]!.Id, NowPlayingItem: { Id: p.itemId, Type: 'Movie' }, PlayState: { MediaSourceId: p.sourceId ?? p.itemId, PositionTicks: 9_000_000_000 } }))]) : send(403);
    }
    if (route === 'GET /Auth/Keys') return isAdmin ? send(200, { Items: apiKeys, TotalRecordCount: apiKeys.length }) : send(403);
    if (route === 'POST /Auth/Keys') {
      if (!isAdmin) return send(403);
      const AccessToken = hex();
      apiKeys.push({ AppName: q('App') ?? '', AccessToken });
      tokens.set(AccessToken, null);
      return send(204);
    }
    if (route === 'POST /Library/Refresh') return isAdmin ? send(204) : send(403);
    const refreshed = req.method === 'POST' && /^\/Items\/([^/]+)\/Refresh$/.exec(path)?.[1];
    if (refreshed) return !isAdmin ? send(403) : libraries.some((l) => l.itemId === refreshed) ? send(204) : send(404);
    if (route === 'GET /ScheduledTasks') {
      if (!isAdmin) return send(403);
      return send(200, kind === 'jellyfin' ? [{ Key: 'RefreshLibrary', Id: 'ffff' }, { Key: 'RefreshPeople', Id: refreshPeopleId }] : [{ Key: 'RefreshLibrary', Id: 'ffff' }]);
    }
    if (route === `POST /ScheduledTasks/Running/${refreshPeopleId}`) return isAdmin ? send(204) : send(403);
    if (path === '/Library/VirtualFolders/Paths' && (req.method === 'POST' || req.method === 'DELETE')) {
      if (!isAdmin) return send(403);
      const byId = req.method === 'POST' ? body.Id : q('Id');
      const byName = req.method === 'POST' ? body.Name : q('Name');
      const lib = kind === 'emby' ? libraries.find((l) => l.itemId === byId) : libraries.find((l) => l.name === byName);
      if (!lib) return kind === 'emby' ? send(500, 'Unrecognized Guid format.') : send(400, 'Name is required');
      const target = req.method === 'POST' ? (body.PathInfo as { Path?: string } | undefined)?.Path : q('Path');
      const list = locations.get(lib.itemId)!;
      if (req.method === 'POST') list.push(String(target));
      else locations.set(lib.itemId, list.filter((l) => l !== target));
      return send(204);
    }
    const streamOf = req.method === 'GET' && url.searchParams.get('static') === 'true' && /^\/Videos\/([^/]+)\/stream$/.exec(path)?.[1];
    if (streamOf) {
      const item = opts.items.find((it) => it.Id === streamOf);
      if (!item?.bytes) return send(404);
      return sendBytes(item, req, res);
    }
    // Measured 2026-12-11: with no poster, Emby 4.10 answers 500 and Jellyfin 12.4 404.
    const imageOf = req.method === 'GET' && /^\/Items\/([^/]+)\/Images\/Primary$/.exec(path)?.[1];
    if (imageOf) {
      const poster = opts.items.find((it) => it.Id === imageOf)?.poster;
      if (!poster) return kind === 'emby' ? send(500, 'Object reference not set') : send(404, 'Not found');
      return void res.writeHead(200, { 'content-type': 'image/png', 'content-length': poster.length }).end(poster);
    }
    let m = /^\/Users\/([0-9a-f]+)$/.exec(path);
    if (req.method === 'GET' && m) {
      const user = findUser(m[1]);
      if (!user) return send(404);
      return isAdmin || user.Id === caller ? send(200, dto(user)) : send(403);
    }
    if (route === 'POST /Users/New') {
      if (!isAdmin) return send(403);
      if (users.some((u) => u.Name.toLowerCase() === String(body.Name).toLowerCase())) return send(400, 'A user with the name already exists.');
      const user: FakeUser = { Id: hex(), Name: String(body.Name), password: '', Policy: defaultPolicy() };
      users.push(user);
      return send(200, dto(user));
    }
    m = /^\/Users\/([0-9a-f]+)\/Policy$/.exec(path);
    if (req.method === 'POST' && m) {
      const user = findUser(m[1]);
      if (!isAdmin) return send(403);
      if (!user) return send(404);
      if (kind === 'jellyfin' && (!body.AuthenticationProviderId || !body.PasswordResetProviderId)) return send(400, 'Policy is missing required fields');
      user.Policy = { ...body };
      return send(204);
    }
    const passwordUser =
      kind === 'emby'
        ? req.method === 'POST' && /^\/Users\/([0-9a-f]+)\/Password$/.exec(path)?.[1]
        : route === 'POST /Users/Password' && q('userId');
    if (passwordUser) {
      const user = findUser(passwordUser);
      if (!user) return send(404);
      if (!isAdmin && user.Id !== caller) return send(403);
      if (body.ResetPassword === true) user.password = '';
      else if (!isAdmin && user.password !== (body.CurrentPw ?? '')) return send(403);
      else user.password = String(body.NewPw ?? '');
      for (const [t, id] of tokens) if (id === user.Id && t !== token) tokens.delete(t);
      return send(204);
    }
    if (route === 'GET /Library/VirtualFolders') {
      if (!isAdmin) return send(403);
      return send(
        200,
        libraries.map((lib) => ({
          Name: lib.name,
          ItemId: lib.itemId,
          CollectionType: lib.collectionType,
          Locations: [...locations.get(lib.itemId)!],
          ...(kind === 'emby' ? { Guid: lib.guid } : {}),
        })),
      );
    }
    // Measured 2026-12-12 (test/servers/folders-probe.ts): both servers answer 404 for a folder that is not there.
    if (route === 'GET /Environment/DirectoryContents') {
      if (!isAdmin) return send(403);
      const path = q('Path') ?? '';
      const mount = [...mounts].find(([seen]) => path === seen || path.startsWith(`${seen}/`));
      let entries;
      try {
        entries = mount ? readdirSync(mount[1] + path.slice(mount[0].length), { withFileTypes: true }) : undefined;
      } catch {
        entries = undefined;
      }
      if (!entries) return send(404, `The directory '${path}' could not be found.`);
      const wanted = (dir: boolean) => q(dir ? 'IncludeDirectories' : 'IncludeFiles') === 'true';
      return send(200, entries.filter((e) => wanted(e.isDirectory())).map((e) => ({ Name: e.name, Path: `${path}/${e.name}`, Type: e.isDirectory() ? 'Directory' : 'File' })));
    }
    // One item by id, folded or not, with the user's data when a user is named.
    const one = req.method === 'GET' ? /^(?:\/Users\/([0-9a-f]+))?\/Items\/([0-9a-f]+)$/.exec(path) : null;
    if (one) {
      const it = opts.items.find((x) => x.Id === one[2]);
      if (!it) return send(404);
      const { library: _library, bytes: _bytes, slow: _slow, poster: _poster, ...item } = it;
      const userId = one[1];
      if (!userId) return send(200, item);
      if (!isAdmin && userId !== caller) return send(403);
      return send(200, { ...item, UserData: { IsFavorite: false, PlaybackPositionTicks: 0, PlayCount: 0, Played: false, ...dataOf(userId, it.Id) } });
    }
    // Measured 2026-12-11: Emby 4.10 sets everything but the heart through UserData, and the heart through FavoriteItems.
    const write = req.method === 'POST' ? /^\/Users\/([0-9a-f]+)\/(?:Items\/([0-9a-f]+)\/UserData|FavoriteItems\/([0-9a-f]+))$/.exec(path) : null;
    if (write) {
      const [, userId, dataItem, heartItem] = write;
      if (!isAdmin && userId !== caller) return send(403);
      if (!findUser(userId) || !opts.items.some((x) => x.Id === (dataItem ?? heartItem))) return send(404);
      if (heartItem) {
        userData.set(`${userId}/${heartItem}`, { ...dataOf(userId!, heartItem), IsFavorite: true });
        return send(200, {});
      }
      const fields = ['Played', 'PlayCount', 'PlaybackPositionTicks', 'LastPlayedDate', ...(kind === 'jellyfin' ? ['IsFavorite'] : [])];
      const set = Object.fromEntries(Object.entries(body).filter(([k]) => fields.includes(k)));
      userData.set(`${userId}/${dataItem}`, { ...dataOf(userId!, dataItem!), ...set });
      return send(kind === 'emby' ? 204 : 200);
    }
    const viewsOf = kind === 'emby' ? req.method === 'GET' && /^\/Users\/([0-9a-f]+)\/Views$/.exec(path)?.[1] : route === 'GET /UserViews' && (q('userId') ?? caller);
    if (route === 'GET /Items' || viewsOf) {
      const viewerId = viewsOf || (q('userId') ?? caller);
      if (!isAdmin && viewerId !== caller) return send(403);
      const viewer = viewerId === null ? undefined : findUser(viewerId);
      if (viewerId !== null && !viewer) return send(404);
      const visibleLibs = libraries.filter(
        (lib) => !viewer || viewer.Policy.EnableAllFolders === true || (viewer.Policy.EnabledFolders as string[] | undefined)?.includes(accessId(lib)),
      );
      if (viewsOf) return send(200, { Items: visibleLibs.map((lib) => ({ Id: lib.itemId, Name: lib.name, CollectionType: lib.collectionType })), TotalRecordCount: visibleLibs.length });
      const visible = new Set(visibleLibs.map((lib) => lib.itemId));
      // Like Emby 4.10: a ParentId that is no library falls back to everything the viewer can see.
      const parent = libraries.some((lib) => lib.itemId === q('ParentId')) ? q('ParentId') : undefined;
      const types = (q('IncludeItemTypes') ?? '').split(',').filter(Boolean);
      const ids = q('Ids')?.split(',');
      const filters = (q('Filters') ?? '').split(',').filter(Boolean);
      const data = (it: FakeItem) => (viewer ? dataOf(viewer.Id, it.Id) : {});
      const FILTERS: Record<string, (d: FakeUserData) => boolean> = {
        IsFavorite: (d) => d.IsFavorite === true,
        IsResumable: (d) => (d.PlaybackPositionTicks ?? 0) > 0,
        IsPlayed: (d) => d.Played === true,
      };
      const hidden = folded(q('UserId') !== undefined || (callerUser !== undefined && callerUser.Policy.IsAdministrator !== true));
      const matching = opts.items.filter(
        (it) =>
          !hidden.has(it.Id) &&
          visible.has(it.library) &&
          (parent === undefined || it.library === parent) &&
          (types.length === 0 || types.includes(it.Type)) &&
          (!ids || ids.includes(it.Id)) &&
          filters.every((f) => FILTERS[f]!(data(it))),
      );
      if (q('SortBy') === 'DatePlayed') {
        const played = (it: FakeItem) => data(it).LastPlayedDate ?? '';
        matching.sort((a, b) => played(a).localeCompare(played(b)) * (q('SortOrder') === 'Descending' ? -1 : 1));
      }
      // Emby 4.10 leaves LastPlayedDate out of UserData unless Fields asks for it; Jellyfin always sends it.
      const fields = (q('Fields') ?? '').split(',');
      const lastPlayed = kind === 'jellyfin' || fields.includes('UserDataLastPlayedDate');
      // An item's Size is its file's size. Measured 2026-12-19: Emby 4.10 sends it when Fields asks for Size; Jellyfin
      // 12.4 ignores that, and both send it inside MediaSources when Fields asks for those.
      // Streams (fake only): the file's video and audio streams, which both send only inside MediaSources.
      const sized = ({ Size, Streams, ...item }: Record<string, unknown> & { Id: string }) => ({
        ...item,
        ...(Size !== undefined && kind === 'emby' && fields.includes('Size') && { Size }),
        ...((Size !== undefined || Streams !== undefined) && fields.includes('MediaSources') && { MediaSources: [{ ...(Size !== undefined && { Size }), ...(Streams !== undefined && { MediaStreams: Streams }) }] }),
      });
      const start = Number(q('StartIndex') ?? 0);
      const limit = Number(q('Limit') ?? matching.length);
      const page = matching.slice(start, start + limit).map(({ library: _library, bytes: _bytes, slow: _slow, poster: _poster, ...raw }) => {
        const item = sized(raw);
        if (!viewer) return item;
        const { LastPlayedDate, ...rest } = dataOf(viewer.Id, item.Id);
        return { ...item, UserData: { IsFavorite: false, PlaybackPositionTicks: 0, Played: false, ...rest, ...(lastPlayed && LastPlayedDate ? { LastPlayedDate } : {}) } };
      });
      return send(200, { Items: page, TotalRecordCount: matching.length, StartIndex: start });
    }
    return send(404);
  }

  function sendBytes(item: FakeItem, req: IncomingMessage, res: ServerResponse): void {
    const bytes = item.bytes!;
    const range = req.headers.range;
    const record: FakeStream = { itemId: item.Id, range, finished: false, closed: false };
    streams.push(record);
    res.on('close', () => (record.closed = !res.writableFinished));
    res.on('finish', () => (record.finished = true));
    const m = range ? /^bytes=(\d+)-(\d*)$/.exec(range) : null;
    const start = m ? Number(m[1]) : 0;
    const end = m && m[2] ? Math.min(Number(m[2]), bytes.length - 1) : bytes.length - 1;
    const headers: Record<string, string | number> = { 'content-type': 'video/x-matroska', 'accept-ranges': 'bytes', 'content-length': end - start + 1 };
    if (m) headers['content-range'] = `bytes ${start}-${end}/${bytes.length}`;
    res.writeHead(m ? 206 : 200, headers);
    const body = bytes.subarray(start, end + 1);
    if (!item.slow) return void res.end(body);
    let at = 0;
    const timer = setInterval(() => {
      if (res.destroyed) return clearInterval(timer);
      res.write(body.subarray(at, at + 1024));
      at += 1024;
      if (at >= body.length) {
        clearInterval(timer);
        res.end();
      }
    }, 10);
  }

  const server = createServer((req, res) => {
    let data = '';
    req.on('data', (chunk) => (data += chunk));
    req.on('end', () => {
      let body: Record<string, unknown> = {};
      try {
        body = data ? JSON.parse(data) : {};
      } catch {
        res.writeHead(400).end();
        return;
      }
      handle(req, body, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const fake: FakeMediaServer = {
    kind,
    url: `http://127.0.0.1:${port}`,
    apiKey,
    admin,
    users,
    items: opts.items,
    requests,
    locations,
    mounts,
    apiKeys,
    streams,
    playing: [],
    owner: users[0]!,
    setUserData: (userId, itemId, data) => void userData.set(`${userId}/${itemId}`, { ...dataOf(userId, itemId), ...data }),
    userDataOf: dataOf,
    writes: () => requests.filter((r) => r.method !== 'GET'),
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
  return fake;
}

function defaultPolicy(): Record<string, unknown> {
  return {
    IsAdministrator: false,
    IsHidden: false,
    IsDisabled: false,
    EnableAllFolders: true,
    EnabledFolders: [],
    EnableContentDeletion: false,
    EnableContentDeletionFromFolders: [],
    EnableMediaPlayback: true,
    EnableLiveTvAccess: true,
    EnableLiveTvManagement: true,
    EnableContentDownloading: true,
    EnableUserPreferenceAccess: true,
    EnableRemoteAccess: true,
    EnableAllChannels: true,
    AuthenticationProviderId: 'Jellyfin.Server.Implementations.Users.DefaultAuthenticationProvider',
    PasswordResetProviderId: 'Jellyfin.Server.Implementations.Users.DefaultPasswordResetProvider',
  };
}

export const LIBS = {
  movies: { name: 'Movies', itemId: 'f137a2dd21bbc1b99aa5c0f6bf02a805', guid: '1d0f5a7e-6b8a-4c6e-9b0e-0e6b4c1d2a01', collectionType: 'movies' },
  shows: { name: 'Shows', itemId: 'a656b907eb3a73532e40e44b968d0225', guid: '2d0f5a7e-6b8a-4c6e-9b0e-0e6b4c1d2a02', collectionType: 'tvshows' },
  family: { name: 'Family', itemId: '9d7ad6afe9afa2dab1a2f6e00ad28fa6', guid: '3d0f5a7e-6b8a-4c6e-9b0e-0e6b4c1d2a03', collectionType: 'movies' },
} satisfies Record<string, FakeLibrary>;

export function rawMovie(library: FakeLibrary, name: string, year: number, ids: Record<string, string>, extra: Record<string, unknown> = {}): FakeItem {
  return {
    Id: hex(),
    Name: name,
    Type: 'Movie',
    ProductionYear: year,
    ProviderIds: ids,
    DateCreated: '2023-05-01T12:00:00.0000000Z',
    Path: `/media/movies/${name} (${year})/${name} (${year}).mkv`,
    VideoType: 'VideoFile',
    LocationType: 'FileSystem',
    IsFolder: false,
    library: library.itemId,
    ...extra,
  };
}

export function rawSeries(library: FakeLibrary, name: string, year: number, ids: Record<string, string>): FakeItem {
  return { Id: hex(), Name: name, Type: 'Series', ProductionYear: year, ProviderIds: ids, IsFolder: true, LocationType: 'FileSystem', library: library.itemId };
}

export function rawSeason(series: FakeItem, season: number): FakeItem {
  return { Id: hex(), Name: `Season ${season}`, Type: 'Season', SeriesId: series.Id, SeriesName: series.Name, IndexNumber: season, IsFolder: true, LocationType: 'FileSystem', library: series.library };
}

export function rawEpisode(series: FakeItem, season: number, episode: number, extra: Record<string, unknown> = {}): FakeItem {
  return {
    Id: hex(),
    Name: `Episode ${episode}`,
    Type: 'Episode',
    SeriesId: series.Id,
    SeriesName: series.Name,
    ParentIndexNumber: season,
    IndexNumber: episode,
    DateCreated: '2024-02-03T04:05:06.1234567Z',
    Path: `/media/tv/${series.Name}/Season ${season}/${series.Name} S${season}E${episode}.mkv`,
    VideoType: 'VideoFile',
    LocationType: 'FileSystem',
    IsFolder: false,
    library: series.library,
    ...extra,
  };
}
