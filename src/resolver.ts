import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { isId } from './domain.ts';
import type { Catalog } from './domain.ts';
import { primaryImage, readOnlyClient, streamItem } from './mediaserver.ts';
import { isInboundAllowed } from './pairing.ts';
import { peerFetch } from './peerClient.ts';
import { itemKeys, keyOfPlayPath, showKeys } from './plan.ts';
import type { Store } from './store.ts';

type Entry = { itemId: string; isDisc: boolean };
type Open = (signal: AbortSignal) => Promise<Response>;

const PASSED_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges'];
const FRIEND_ANSWER_MS = 60_000;
const SERVER_ANSWER_MS = 30_000;
const POSTER_CACHE = { 'cache-control': 'max-age=86400' };

// Movies and episodes by their item keys, and shows by theirs ("show:tvdb:78490"), for posters.
export function buildIndex(catalog: Catalog): Map<string, Entry> {
  const index = new Map<string, Entry>();
  for (const item of [...catalog.movies, ...catalog.episodes]) {
    for (const key of itemKeys(item)) {
      const had = index.get(key);
      if (!had || (had.isDisc && !item.isDisc)) index.set(key, { itemId: item.itemId, isDisc: item.isDisc });
    }
  }
  for (const show of catalog.shows ?? []) for (const key of showKeys(show)) if (!index.has(key)) index.set(key, { itemId: show.itemId, isDisc: false });
  return index;
}

// A key a poster is asked for by: a movie's or a show's, never an episode's.
export function posterKey(raw: string): string | undefined {
  let key: string;
  try {
    key = decodeURIComponent(raw);
  } catch {
    return undefined;
  }
  const m = /^(movie|show):(tvdb|tmdb|imdb):([^:/]+)$/.exec(key);
  return m && !(m[1] === 'movie' && m[2] === 'tvdb') && isId(m[2] as 'tvdb' | 'tmdb' | 'imdb', m[3]!) ? key : undefined;
}

// find reads the catalog again when the key is missing (a title may have moved), unless told not to.
export type SharedIndex = { remember(catalog: Catalog): void; find(key: string, readAgain?: boolean): Promise<Entry | undefined>; reload(): Promise<Map<string, Entry>> };

// shared: which libraries the catalog covers. When they change, the index is built again before it answers, so a
// library no longer shared stops answering at once.
export function sharedIndex(readShared: () => Promise<Catalog>, shared: () => string = () => ''): SharedIndex {
  let current: { shared: string; index: Map<string, Entry> } | undefined;
  let loading: Promise<Map<string, Entry>> | undefined;
  const reload = () =>
    (loading ??= (async () => {
      const scope = shared();
      const index = buildIndex(await readShared());
      current = { shared: scope, index };
      return index;
    })().finally(() => (loading = undefined)));
  return {
    remember: (catalog) => void (current = { shared: shared(), index: buildIndex(catalog) }),
    async find(key, readAgain = true) {
      if (current?.shared === shared()) {
        const hit = current.index.get(key);
        if (hit || !readAgain) return hit;
      }
      return (await reload()).get(key);
    },
    reload,
  };
}

// Of these movie and episode keys, the ones the shared libraries hold now: found in the index and still listed by
// the server. A key not found, or whose item the server no longer lists (deleted, or moved and given a new id by a
// rescan), is looked up once more in a fresh read of the catalog. Only a title found now is in the answer.
export async function stillHas(index: SharedIndex, listed: (ids: string[]) => Promise<Set<string>>, keys: string[]): Promise<string[]> {
  const check = async (entries: Map<string, Entry | undefined>) => {
    const ids = await listed([...new Set([...entries.values()].flatMap((e) => (e ? [e.itemId] : [])))]);
    return [...entries].flatMap(([key, e]) => (e && ids.has(e.itemId) ? [key] : []));
  };
  const first = new Map<string, Entry | undefined>();
  for (const key of keys) first.set(key, await index.find(key, false));
  const has = await check(first);
  const missed = keys.filter((k) => !has.includes(k));
  if (missed.length === 0) return has;
  const fresh = await index.reload();
  return [...has, ...(await check(new Map(missed.map((k) => [k, fresh.get(k)]))))];
}

export async function playFromFriend(req: IncomingMessage, res: ServerResponse, path: string, store: Store): Promise<void> {
  if (!keyOfPlayPath(path)) return json(res, 404, { error: 'Not a MediaPeer play link.' });
  const pairing = store.get('pairing');
  if (pairing.state !== 'paired') return json(res, 503, { error: 'Not paired with a friend.' });
  const { peer } = pairing;
  await relay(req, res, `${peer.name}'s MediaPeer did not answer.`, FRIEND_ANSWER_MS, (signal) =>
    peerFetch(peer, `/api/peer/stream${path.slice('/play'.length)}`, { headers: range(req), signal }),
  );
}

export async function streamToFriend(req: IncomingMessage, res: ServerResponse, path: string, store: Store, index: SharedIndex): Promise<void> {
  if (!isInboundAllowed(store.get('pairing'), req.headers.authorization)) return json(res, 401, { error: 'Not paired with you.' });
  const key = keyOfPlayPath(`/play${path.slice('/api/peer/stream'.length)}`);
  if (!key) return json(res, 404, { error: 'Not a MediaPeer play link.' });
  const setup = store.get('setup');
  if (setup.state !== 'linked') return json(res, 503, { error: 'This MediaPeer has no media server linked yet.' });
  const entry = await index.find(key);
  if (!entry) return json(res, 404, { error: 'That title is not in the libraries shared with you.' });
  if (entry.isDisc) return json(res, 404, { error: 'That title is a disc image. Disc images do not play through a pointer.' });

  const conn = { kind: setup.kind, url: setup.url, token: setup.serviceUser.token };
  await relay(req, res, 'The media server did not answer.', SERVER_ANSWER_MS, async (signal) => {
    const first = await streamItem(conn, entry.itemId, req.headers.range, signal);
    if (first.ok) return first;
    const moved = (await index.reload()).get(key);
    if (!moved || moved.itemId === entry.itemId || moved.isDisc) return first;
    await first.body?.cancel();
    return streamItem(conn, moved.itemId, req.headers.range, signal);
  });
}

// The admin page's poster for one of the friend's titles, through the friend's MediaPeer. 404: no poster to show.
export async function posterFromFriend(req: IncomingMessage, res: ServerResponse, path: string, store: Store): Promise<void> {
  const key = posterKey(path.slice('/api/poster/'.length));
  const pairing = store.get('pairing');
  if (!key || pairing.state !== 'paired') return json(res, 404, { error: 'No poster.' });
  const { peer } = pairing;
  await relay(req, res, `${peer.name}'s MediaPeer did not answer.`, FRIEND_ANSWER_MS, (signal) => peerFetch(peer, `/api/peer/image/${encodeURIComponent(key)}`, { signal }), POSTER_CACHE);
}

// A poster for the friend, about 300 px wide, of a title in the libraries shared with them only.
export async function imageToFriend(req: IncomingMessage, res: ServerResponse, path: string, store: Store, index: SharedIndex): Promise<void> {
  if (!isInboundAllowed(store.get('pairing'), req.headers.authorization)) return json(res, 401, { error: 'Not paired with you.' });
  const key = posterKey(path.slice('/api/peer/image/'.length));
  if (!key) return json(res, 404, { error: 'No poster.' });
  const setup = store.get('setup');
  if (setup.state !== 'linked') return json(res, 503, { error: 'This MediaPeer has no media server linked yet.' });
  // A missing poster key does not read the whole catalog again: a page asks for many.
  const entry = await index.find(key, false);
  if (!entry) return json(res, 404, { error: 'That title is not in the libraries shared with you.' });
  const conn = { kind: setup.kind, url: setup.url, token: setup.serviceUser.token };
  // Emby 4.10 answers 500 for a title with no poster, Jellyfin 12.4 404 (measured 2026-12-11).
  await relay(req, res, 'The media server did not answer.', SERVER_ANSWER_MS, async (signal) => {
    const image = await primaryImage(conn, entry.itemId, signal);
    if (image.ok) return image;
    await image.body?.cancel();
    return Response.json({ error: 'No poster.' }, { status: 404 });
  }, POSTER_CACHE);
}

// skipUnder: the pointer folder as the server sees it, when there is one now; its titles are the friend's, not yours.
export function readSharedCatalog(store: Store, skipUnder: () => string | undefined): () => Promise<Catalog> {
  return async () => {
    const setup = store.get('setup');
    if (setup.state !== 'linked') throw new Error('This MediaPeer has no media server linked yet.');
    const { kind, url, serviceUser, sharedLibraryIds, apiKey } = setup;
    return readOnlyClient({ kind, url, token: serviceUser.token, userId: serviceUser.id, serverKey: apiKey }).catalog(sharedLibraryIds, skipUnder());
  };
}

// okHeaders go on a 2xx answer only.
async function relay(req: IncomingMessage, res: ServerResponse, offline: string, answerMs: number, open: Open, okHeaders: Record<string, string> = {}): Promise<void> {
  const controller = new AbortController();
  res.on('close', () => controller.abort());
  const timer = setTimeout(() => controller.abort(), answerMs);
  let upstream: Response;
  try {
    upstream = await open(controller.signal);
  } catch {
    if (!res.destroyed) json(res, 503, { error: offline });
    return;
  } finally {
    clearTimeout(timer);
  }
  const headers = Object.fromEntries(PASSED_HEADERS.flatMap((h) => (upstream.headers.has(h) ? [[h, upstream.headers.get(h)!]] : [])));
  res.writeHead(upstream.status, { ...headers, ...(upstream.ok && okHeaders) });
  if (req.method === 'HEAD') controller.abort();
  if (req.method === 'HEAD' || !upstream.body) return void res.end();
  await pipeline(Readable.fromWeb(upstream.body as import('node:stream/web').ReadableStream), res).catch(() => undefined);
}

const range = (req: IncomingMessage): Record<string, string> => (req.headers.range ? { Range: req.headers.range } : {});

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}
