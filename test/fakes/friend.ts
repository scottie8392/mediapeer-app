import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Catalog, Episode, Friend, FriendId, Movie } from '../../src/domain.ts';
import { itemKeys, keyOfPlayPath } from '../../src/plan.ts';

export const FRIEND_TOKEN = 'f'.repeat(43);

// A friend as the store keeps one: the first friend's made-up id unless one is given.
export const asFriend = ({ id = '5a000001', ...f }: Omit<Friend, 'id' | 'pairedAt'> & { id?: string }): Friend => ({ id: id as FriendId, ...f, pairedAt: '2026-12-01T00:00:00.000Z' });

// A friend's file as their MediaPeer serves it. ignoreRange answers 200 with the whole file; claimTotal names a
// different size in Content-Range than the bytes sent; slow sends 1 KB every 10 ms; gate holds the answer until it resolves.
export type FriendFile = { bytes: Uint8Array; contentType?: string; ignoreRange?: boolean; claimTotal?: number; slow?: boolean; gate?: () => Promise<void> };
export type FriendTitle = { item: Movie | Episode; file?: FriendFile };

export type FakeFriend = {
  url: string;
  titles: Map<string, FriendTitle>;
  // Each request for a file: when it came, and how many catalog reads came before it.
  streams: { key: string; range: string | undefined; at: number; catalogReads: number }[];
  // Each ask of POST /api/peer/has, by its keys.
  asks: string[][];
  // old: a MediaPeer from before POST /api/peer/has (it answers 404). beforeAsk: runs as an ask comes in, before it is
  // answered. holdCatalog: the catalog is sent once it resolves.
  knobs: { old: boolean; beforeAsk?: (keys: string[]) => void; holdCatalog?: Promise<void> };
  catalogReads(): number;
  catalog(): Catalog;
  goOffline(): Promise<void>;
  comeBack(): Promise<void>;
  close(): Promise<void>;
};

export const friendMovie = (title: string, year: number, tmdb: string, extra: Partial<Movie> = {}): Movie => ({
  kind: 'movie',
  itemId: `friend-${tmdb}`,
  title,
  year,
  ids: { tmdb },
  dateAdded: '2020-01-01T00:00:00.000Z',
  isDisc: false,
  ...extra,
});

export const friendEpisode = (show: string, year: number, tvdb: string, season: number, episode: number, extra: Partial<Episode> = {}): Episode => ({
  kind: 'episode',
  itemId: `friend-${tvdb}-${season}-${episode}`,
  series: { title: show, year, ids: { tvdb } },
  season,
  episode,
  dateAdded: '2020-01-01T00:00:00.000Z',
  isDisc: false,
  ...extra,
});

export const keyOf = (item: Movie | Episode) =>
  item.kind === 'movie' ? `movie:tmdb:${item.ids.tmdb}` : `episode:tvdb:${item.series.ids.tvdb}:${item.season}:${item.episode}`;

export async function startFakeFriend(list: FriendTitle[]): Promise<FakeFriend> {
  const titles = new Map(list.map((t) => [keyOf(t.item), t]));
  // A title by any key it has, as a real MediaPeer finds one: a movie known by IMDb only, an episode by its TMDb id.
  const find = (key: string) => titles.get(key) ?? [...titles.values()].find((t) => itemKeys(t.item).includes(key));
  const streams: FakeFriend['streams'] = [];
  const asks: string[][] = [];
  const knobs: FakeFriend['knobs'] = { old: false };
  let catalogReads = 0;
  const catalog = (): Catalog => {
    const items = [...titles.values()].map((t) => t.item);
    return {
      server: { kind: 'jellyfin', name: 'friend', version: '12.4.0' },
      takenAt: new Date().toISOString(),
      movies: items.filter((i): i is Movie => i.kind === 'movie'),
      episodes: items.filter((i): i is Episode => i.kind === 'episode'),
    };
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    if (req.headers.authorization !== `Bearer ${FRIEND_TOKEN}`) return void res.writeHead(401).end();
    const path = new URL(req.url ?? '/', 'http://friend').pathname;
    if (path === '/api/peer/catalog') {
      catalogReads++;
      await knobs.holdCatalog;
      return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(catalog()));
    }
    if (path === '/api/peer/has' && req.method === 'POST' && !knobs.old) {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const keys: string[] = JSON.parse(raw).keys;
      asks.push(keys);
      knobs.beforeAsk?.(keys);
      return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ has: keys.filter((k) => find(k)) }));
    }
    const key = path.startsWith('/api/peer/stream/') ? keyOfPlayPath(`/play${path.slice('/api/peer/stream'.length)}`) : undefined;
    const file = key ? find(key)?.file : undefined;
    if (!key || !file) return void res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"not shared"}');
    streams.push({ key, range: req.headers.range, at: Date.now(), catalogReads });
    await file.gate?.();
    const m = !file.ignoreRange && req.headers.range ? /^bytes=(\d+)-$/.exec(req.headers.range) : null;
    const start = m ? Number(m[1]) : 0;
    const total = file.claimTotal ?? file.bytes.length;
    if (start >= file.bytes.length && m) return void res.writeHead(416, { 'content-range': `bytes */${total}` }).end();
    const body = file.bytes.subarray(start);
    const headers: Record<string, string | number> = { 'content-type': file.contentType ?? 'video/x-matroska', 'accept-ranges': 'bytes', 'content-length': body.length };
    if (m) headers['content-range'] = `bytes ${start}-${file.bytes.length - 1}/${total}`;
    res.writeHead(m ? 206 : 200, headers);
    if (!file.slow) return void res.end(body);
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
  };

  let server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const shut = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return {
    url: `http://127.0.0.1:${port}`,
    titles,
    streams,
    asks,
    knobs,
    catalogReads: () => catalogReads,
    catalog,
    goOffline: shut,
    comeBack: async () => {
      server = createServer(handle);
      await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
    },
    close: async () => {
      if (server.listening) await shut();
    },
  };
}
