import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, readdirSync, renameSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';

// A Radarr or Sonarr v3 API with the calls MediaPeer makes. It knows the titles in `known` (its stand-in for the online
// lookup), keeps what is added, and imports a file by moving it into the title's folder, as Move mode does.
export type KnownMovie = { tmdbId: number; imdbId?: string; title: string; year: number };
export type KnownSeries = { tvdbId: number; title: string; year: number; episodes: [number, number][] };
export type FakeArr = {
  kind: 'radarr' | 'sonarr';
  url: string;
  key: string;
  root: string;
  titles: any[];
  episodes: any[];
  commands: any[];
  requests: { method: string; path: string; body?: any }[];
  // Quality profiles and custom formats, as Radarr 7 and Sonarr 4 keep them.
  profiles: any[];
  formats: any[];
  writes(): { method: string; path: string; body?: any }[];
  // Runs before each request is answered: may wait (a slow answer), change what the app holds (an edit made in Radarr
  // meanwhile), or return a status to answer with instead (an app failing part-way).
  intercept?: (req: { method: string; path: string }) => void | number | Promise<void | number>;
  // Runs after a request is done: true drops the answer, so the change is made but its caller never hears (a lost
  // answer, or one that timed out).
  drop?: (req: { method: string; path: string }) => boolean;
  close(): Promise<void>;
};

const VIDEO = /\.(mkv|mp4|avi|m4v|ts|mov)$/i;
const pad = (n: number) => String(n).padStart(2, '0');

// mounts: as an app in its own container sees the box, its paths (keys) for folders here (values), such as
// { '/data': '/mnt/user/media' }; then it sees nothing else, and its root folder is rootOnArr. Without mounts it sees
// the box as it is.
export type Sight = { mounts?: Record<string, string>; rootOnArr?: string };

// What the app has to start with, for the TRaSH minimum: profiles as Radarr sends them, formats { id, name, ... }, and
// titles with files: movies { id, qualityProfileId, movieFile }, series { id, qualityProfileId, statistics }, their
// episodes { id, seriesId, episodeFileId } and episodeFiles { id, seriesId, relativePath, sceneName, mediaInfo }.
// indexers ({ id, name, enableRss }) and rssSyncInterval (minutes, 0: off), for whether it keeps upgrading
// (src/upgrading.ts): one indexer with RSS on, every 60 minutes, unless said.
export type Settings = { profiles?: any[]; formats?: any[]; movies?: any[]; series?: any[]; episodes?: any[]; episodeFiles?: any[]; indexers?: any[]; rssSyncInterval?: number };
export const profile = (id: number, name: string, extra: Record<string, unknown> = {}) => ({
  id, name, upgradeAllowed: true, cutoff: 7, items: [{ quality: { id: 7, name: 'Bluray-1080p' }, items: [], allowed: true }], minFormatScore: 0, cutoffFormatScore: 10000, minUpgradeFormatScore: 1, formatItems: [], language: { id: 1, name: 'English' }, ...extra,
});

export async function startFakeArr(kind: 'radarr' | 'sonarr', root: string, known: { movies?: KnownMovie[]; series?: KnownSeries[] }, sight: Sight = {}, settings: Settings = {}): Promise<FakeArr> {
  const profiles: any[] = structuredClone(settings.profiles ?? [profile(1, 'Any'), profile(4, 'HD-1080p')]);
  const formats: any[] = structuredClone(settings.formats ?? []);

  const key = `${kind}-key-0123456789abcdef`;
  const titles: any[] = structuredClone([...(settings.movies ?? []), ...(settings.series ?? [])]);
  const episodes: any[] = structuredClone(settings.episodes ?? []);
  const files: { id: number; path: string }[] = [];
  const commands: any[] = [];
  const requests: FakeArr['requests'] = [];
  let next = 1 + Math.max(0, ...formats.map((f) => f.id), ...profiles.map((p) => p.id), ...titles.map((t) => t.id), ...episodes.map((e) => e.id), ...(settings.episodeFiles ?? []).map((f) => f.id));
  mkdirSync(root, { recursive: true });
  // A folder as this app sees it, here; undefined when it can't.
  const local = (seen: string): string | undefined => {
    if (!sight.mounts) return seen;
    const [at, to] = Object.entries(sight.mounts).find(([at]) => seen === `${at}/` || seen.startsWith(`${at}/`)) ?? [];
    return at === undefined ? undefined : `${to}${seen.slice(at.length)}`;
  };

  const server = createServer((req, res) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://arr');
      const body = data ? JSON.parse(data) : undefined;
      const send = (status: number, payload?: unknown) => (fake.drop?.({ method: req.method ?? '', path: url.pathname }) ? res.destroy() : res.writeHead(status, { 'content-type': 'application/json' }).end(payload === undefined ? '' : JSON.stringify(payload)));
      void Promise.resolve(fake.intercept?.({ method: req.method ?? '', path: url.pathname })).then((status) => {
        if (status) return send(status, { message: 'failed on purpose' });
        requests.push({ method: req.method ?? '', path: url.pathname, body });
        answer(url, body, send);
      });
    });
    const answer = (url: URL, body: any, send: (status: number, payload?: unknown) => unknown) => {
      if (`${req.method} ${url.pathname}` === 'GET /ping') return send(200, { status: 'OK' });
      if (req.headers['x-api-key'] !== key) return send(401);
      const q = (name: string) => url.searchParams.get(name);
      const route = `${req.method} ${url.pathname}`;
      const id = Number(/\/(\d+)$/.exec(url.pathname)?.[1]);

      if (route === 'GET /api/v3/system/status') return send(200, { appName: kind === 'radarr' ? 'Radarr' : 'Sonarr', version: kind === 'radarr' ? '7.0.3.10918' : '4.0.20.3014' });
      // As Radarr 7.0.3 answers (measured 2026-12-12): a path without a trailing slash lists its parent's folders; with
      // includeFiles=true the files too.
      if (route === 'GET /api/v3/filesystem') {
        const path = q('path') ?? '';
        const folder = path.endsWith('/') ? path : `${dirname(path)}/`;
        const here = local(folder);
        try {
          if (here === undefined) throw new Error('not seen');
          const all = readdirSync(here, { withFileTypes: true }).filter((d) => !d.name.startsWith('.'));
          const directories = all.filter((d) => d.isDirectory()).map((d) => ({ type: 'folder', name: d.name, path: `${folder}${d.name}/` }));
          const files = q('includeFiles') === 'true' ? all.filter((d) => d.isFile()).map((d) => ({ type: 'file', name: d.name, path: `${folder}${d.name}`, extension: extname(d.name), size: 1 })) : [];
          return send(200, { parent: `${dirname(folder)}/`, directories, files });
        } catch {
          return send(200, { parent: `${dirname(folder)}/`, directories: [], files: [] });
        }
      }
      if (route === 'GET /api/v3/rootfolder') return send(200, [{ id: 1, path: sight.rootOnArr ?? root }]);
      if (route === 'GET /api/v3/qualityprofile') return send(200, profiles);
      if (route === 'GET /api/v3/indexer') return send(200, settings.indexers ?? [{ id: 1, name: 'Indexer', enableRss: true, enableAutomaticSearch: true, enableInteractiveSearch: true }]);
      if (route === 'GET /api/v3/config/indexer') return send(200, { id: 1, minimumAge: 0, retention: 0, maximumSize: 0, rssSyncInterval: settings.rssSyncInterval ?? 60 });
      if (route === `GET /api/v3/qualityprofile/${id}`) return send(200, profiles.find((p) => p.id === id));
      // As Radarr does: a profile names every custom format, no more and no fewer.
      if (route === `PUT /api/v3/qualityprofile/${id}`) {
        const at = profiles.findIndex((p) => p.id === id);
        const named = new Set(body.formatItems.map((i: any) => i.format));
        if (at < 0 || named.size !== formats.length || formats.some((f) => !named.has(f.id))) return send(400, [{ errorMessage: 'All Custom Formats and no extra ones need to be present' }]);
        profiles[at] = body;
        return send(202, body);
      }
      if (route === 'GET /api/v3/customformat') return send(200, formats);
      // A new format is added to every profile at 0; one taken away leaves them all.
      if (route === 'POST /api/v3/customformat') {
        if (formats.some((f) => f.name === body.name)) return send(400, [{ errorMessage: 'Must be unique' }]);
        const format = { ...body, id: next++ };
        formats.push(format);
        for (const p of profiles) p.formatItems.push({ format: format.id, name: format.name, score: 0 });
        return send(201, format);
      }
      if (route === `DELETE /api/v3/customformat/${id}`) {
        formats.splice(formats.findIndex((f) => f.id === id), 1);
        for (const p of profiles) p.formatItems = p.formatItems.filter((i: any) => i.format !== id);
        return send(200, {});
      }
      if (route === 'GET /api/v3/episodefile' && kind === 'sonarr') return send(200, (settings.episodeFiles ?? []).filter((f) => f.seriesId === Number(q('seriesId'))));
      if (route === 'GET /api/v3/languageprofile') return send(404);
      if (route === 'GET /api/v3/command/' + id) return send(200, commands.find((c) => c.id === id));
      if (route === 'GET /api/v3/command') return send(200, commands);

      if (kind === 'radarr') {
        if (route === 'GET /api/v3/movie/lookup/tmdb') {
          const m = known.movies?.find((k) => k.tmdbId === Number(q('tmdbId')));
          return m ? send(200, { ...m, minimumAvailability: 'released', images: [] }) : send(404);
        }
        if (route === 'GET /api/v3/movie/lookup/imdb') {
          const m = known.movies?.find((k) => k.imdbId === q('imdbId'));
          return m ? send(200, { ...m, images: [] }) : send(404);
        }
        if (route === 'GET /api/v3/movie') return send(200, titles.filter((t) => !q('tmdbId') || t.tmdbId === Number(q('tmdbId'))));
        if (route === `GET /api/v3/movie/${id}`) return send(200, titles.find((t) => t.id === id));
        if (route === 'POST /api/v3/movie') {
          const movie = { ...body, id: next++, hasFile: false, path: join(body.rootFolderPath, `${body.title} (${body.year})`) };
          titles.push(movie);
          if (body.addOptions.searchForMovie) commands.push({ id: next++, name: 'MoviesSearch', movieIds: [movie.id], status: 'completed' });
          return send(201, movie);
        }
        if (route === 'PUT /api/v3/movie/editor') {
          for (const t of titles) if (body.movieIds.includes(t.id)) t.monitored = body.monitored;
          return send(202, {});
        }
      } else {
        if (route === 'GET /api/v3/series/lookup') {
          const s = known.series?.find((k) => `tvdb:${k.tvdbId}` === q('term'));
          return send(200, s ? [{ tvdbId: s.tvdbId, title: s.title, year: s.year, images: [] }] : []);
        }
        if (route === 'GET /api/v3/series') return send(200, titles.filter((t) => !q('tvdbId') || t.tvdbId === Number(q('tvdbId'))));
        if (route === `GET /api/v3/series/${id}`) return send(200, titles.find((t) => t.id === id));
        if (route === 'POST /api/v3/series') {
          // Sonarr 4.0 adds a series with monitor "none" as unmonitored.
          const series = { ...body, id: next++, monitored: body.addOptions.monitor === 'none' ? false : body.monitored, path: join(body.rootFolderPath, `${body.title} (${body.year})`) };
          titles.push(series);
          for (const [season, episode] of known.series!.find((k) => k.tvdbId === body.tvdbId)!.episodes) {
            episodes.push({ id: next++, seriesId: series.id, seasonNumber: season, episodeNumber: episode, hasFile: false, monitored: body.addOptions.monitor !== 'none', episodeFileId: 0 });
          }
          return send(201, series);
        }
        if (route === 'PUT /api/v3/series/editor') {
          for (const t of titles) if (body.seriesIds.includes(t.id)) t.monitored = body.monitored;
          return send(202, {});
        }
        if (route === 'GET /api/v3/episode') return send(200, episodes.filter((e) => e.seriesId === Number(q('seriesId'))));
        if (route === 'PUT /api/v3/episode/monitor') {
          for (const e of episodes) if (body.episodeIds.includes(e.id)) e.monitored = body.monitored;
          return send(202, {});
        }
        if (route === `GET /api/v3/episodefile/${id}`) return send(200, files.find((f) => f.id === id));
      }

      if (route === 'GET /api/v3/manualimport') {
        const folder = q('folder')!;
        let names: string[] = [];
        try {
          names = readdirSync(folder).filter((n) => VIDEO.test(n) && !n.startsWith('.'));
        } catch {}
        return send(200, names.map((name) => {
          const se = /S(\d+)E(\d+)/i.exec(name);
          return { path: join(folder, name), name, quality: { quality: { id: 0, name: 'Unknown' } }, languages: [{ id: 1, name: 'English' }], releaseGroup: '', ...(se && { episodes: [{ seasonNumber: Number(se[1]), episodeNumber: Number(se[2]) }] }) };
        }));
      }
      if (route === 'POST /api/v3/command') {
        const command = { ...body, id: next++, status: 'completed', queued: new Date().toISOString() };
        commands.push(command);
        if (body.name === 'ManualImport') {
          for (const f of body.files) {
            if (kind === 'radarr') {
              const movie = titles.find((t) => t.id === f.movieId);
              const dest = join(movie.path, `${movie.title} (${movie.year})${extname(f.path)}`);
              mkdirSync(movie.path, { recursive: true });
              renameSync(f.path, dest);
              Object.assign(movie, { hasFile: true, movieFile: { path: dest } });
            } else {
              const series = titles.find((t) => t.id === f.seriesId);
              const first = episodes.find((e) => e.id === f.episodeIds[0]);
              const dest = join(series.path, `Season ${pad(first.seasonNumber)}`, `${series.title} - S${pad(first.seasonNumber)}E${pad(first.episodeNumber)}${extname(f.path)}`);
              mkdirSync(join(dest, '..'), { recursive: true });
              renameSync(f.path, dest);
              const file = { id: next++, path: dest };
              files.push(file);
              for (const e of episodes) if (f.episodeIds.includes(e.id)) Object.assign(e, { hasFile: true, episodeFileId: file.id });
            }
          }
        }
        return send(201, { ...command, status: 'queued' });
      }
      return send(404);
    };
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const fake: FakeArr = {
    kind,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    key,
    root,
    titles,
    episodes,
    commands,
    requests,
    profiles,
    formats,
    writes: () => requests.filter((r) => r.method !== 'GET'),
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
  return fake;
}
