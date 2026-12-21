import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { isId } from './domain.ts';
import type { Catalog } from './domain.ts';
import { primaryImage, readOnlyClient, factsIn, streamItem } from './mediaserver.ts';
import { callingFriend } from './pairing.ts';
import { peerFetch } from './peerClient.ts';
import { itemKeys, keyOfPlayPath, playPathOf, showKeys } from './plan.ts';
import { tagQuality } from './quality.ts';
import { friendsFor, passOn } from './sources.ts';
import type { Ask } from './sources.ts';
import type { Store } from './store.ts';

type Entry = { itemId: string; isDisc: boolean };
type Open = (signal: AbortSignal) => Promise<Response>;

const PASSED_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges'];
const FRIEND_ANSWER_MS = 60_000;
// A friend that has not answered by then keeps its time, and the next one is asked beside it: a friend that went
// offline since the last sync, and so is asked first, holds a play up this long, not FRIEND_ANSWER_MS.
const NEXT_FRIEND_MS = 5_000;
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

// A pointer's link: the title from the first of its friends that answers with it (sources.ts).
export async function playFromFriend(req: IncomingMessage, res: ServerResponse, path: string, store: Store): Promise<void> {
  const key = keyOfPlayPath(path);
  if (!key) return json(res, 404, { error: 'Not a MediaPeer play link.' });
  if (store.get('friends').length === 0) return json(res, 503, { error: 'Not paired with a friend.' });
  await fromFriends(req, res, friendsFor(store, key), (ask, signal) =>
    peerFetch(ask.friend, `/api/peer/stream${playPathOf(ask.key).slice('/play'.length)}`, { headers: range(req), signal }),
  );
}

export async function streamToFriend(req: IncomingMessage, res: ServerResponse, path: string, store: Store, index: SharedIndex): Promise<void> {
  if (!callingFriend(store.get('friends'), req.headers.authorization)) return json(res, 401, { error: 'Not paired with you.' });
  const key = keyOfPlayPath(`/play${path.slice('/api/peer/stream'.length)}`);
  if (!key) return json(res, 404, { error: 'Not a MediaPeer play link.' });
  const setup = store.get('setup');
  if (setup.state !== 'linked') return json(res, 503, { error: 'This MediaPeer has no media server linked yet.' });
  const entry = await index.find(key);
  if (!entry) return json(res, 404, { error: 'That title is not in the libraries shared with you.' });
  if (entry.isDisc) return json(res, 404, { error: 'That title is a disc image. Disc images do not play through a pointer.' });

  const conn = { kind: setup.kind, url: setup.url, token: setup.serviceUser.token };
  await relayOne(req, res, 'The media server did not answer.', SERVER_ANSWER_MS, async (signal) => {
    const first = await streamItem(conn, entry.itemId, req.headers.range, signal);
    if (first.ok) return first;
    const moved = (await index.reload()).get(key);
    if (!moved || moved.itemId === entry.itemId || moved.isDisc) return first;
    await first.body?.cancel();
    return streamItem(conn, moved.itemId, req.headers.range, signal);
  });
}

// The admin page's poster for one of the friends' titles, through the first of its friends that has one. 404: no
// poster to show.
export async function posterFromFriend(req: IncomingMessage, res: ServerResponse, path: string, store: Store): Promise<void> {
  const key = posterKey(path.slice('/api/poster/'.length));
  const asks = key ? friendsFor(store, key) : [];
  if (asks.length === 0) return json(res, 404, { error: 'No poster.' });
  await fromFriends(req, res, asks, (ask, signal) => peerFetch(ask.friend, `/api/peer/image/${encodeURIComponent(ask.key)}`, { signal }), POSTER_CACHE);
}

// Asks the friends in turn, each with its own time to answer, and relays the first answer that is not passed on
// (sources.passOn). When each said it does not have the title, the last one's 404 is relayed, with its reason; when
// none answered, 503.
async function fromFriends(req: IncomingMessage, res: ServerResponse, asks: Ask[], call: (ask: Ask, signal: AbortSignal) => Promise<Response>, okHeaders: Record<string, string> = {}): Promise<void> {
  const { taken, notFound, last404 } = await firstAnswer(res, asks.map((ask) => (signal: AbortSignal) => call(ask, signal)), FRIEND_ANSWER_MS, passOn);
  if (taken) return send(req, res, taken, okHeaders);
  if (last404 && notFound === asks.length && !res.destroyed) return send(req, res, last404);
  await last404?.upstream.body?.cancel().catch(() => undefined);
  if (res.destroyed) return;
  if (notFound === asks.length) return json(res, 404, { error: 'None of your friends has this title now.' });
  json(res, 503, { error: asks.length === 1 ? `${asks[0]!.friend.name}'s MediaPeer did not answer.` : `None of your friends' MediaPeers answered: ${asks.map((a) => a.friend.name).join(', ')}.` });
}

// A poster for the friend, about 300 px wide, of a title in the libraries shared with them only.
export async function imageToFriend(req: IncomingMessage, res: ServerResponse, path: string, store: Store, index: SharedIndex): Promise<void> {
  if (!callingFriend(store.get('friends'), req.headers.authorization)) return json(res, 401, { error: 'Not paired with you.' });
  const key = posterKey(path.slice('/api/peer/image/'.length));
  if (!key) return json(res, 404, { error: 'No poster.' });
  const setup = store.get('setup');
  if (setup.state !== 'linked') return json(res, 503, { error: 'This MediaPeer has no media server linked yet.' });
  // A missing poster key does not read the whole catalog again: a page asks for many.
  const entry = await index.find(key, false);
  if (!entry) return json(res, 404, { error: 'That title is not in the libraries shared with you.' });
  const conn = { kind: setup.kind, url: setup.url, token: setup.serviceUser.token };
  // Emby 4.10 answers 500 for a title with no poster, Jellyfin 12.4 404 (measured 2026-12-11).
  await relayOne(req, res, 'The media server did not answer.', SERVER_ANSWER_MS, async (signal) => {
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
    // Sizes and quality come from this MediaPeer's last read of its own server: a friend's call never waits on a lookup.
    const facts = { known: factsIn(store.get('ownCatalog')), lookUpAtMost: 0 };
    const catalog = await readOnlyClient({ kind, url, token: serviceUser.token, userId: serviceUser.id, serverKey: apiKey }).catalog(sharedLibraryIds, skipUnder(), facts);
    // Every copy is shared; a reduced one is tagged Lower quality (quality.ts). With it, whether your Radarr and Sonarr
    // keep upgrading (upgrading.ts), so the group sees it on Sharing.
    const upgrading = store.get('upgrading');
    return { ...tagQuality(catalog), ...(upgrading && { upgrading }) };
  };
}

async function relayOne(req: IncomingMessage, res: ServerResponse, offline: string, answerMs: number, open: Open, okHeaders: Record<string, string> = {}): Promise<void> {
  const { taken } = await firstAnswer(res, [open], answerMs);
  if (taken) return send(req, res, taken, okHeaders);
  if (!res.destroyed) json(res, 503, { error: offline });
}

type Opened = { upstream: Response; controller: AbortController };

// Makes the calls in order, each with answerMs to answer, and gives the first answer that passOn does not turn down;
// the calls still waiting are stopped. A call that fails or is turned down makes the next one at once. One that has
// not answered within NEXT_FRIEND_MS keeps its time, and the next one is made beside it. Each call is stopped when the
// request goes away. notFound counts the 404s turned down; last404 is the last of them, unread, when none was taken.
async function firstAnswer(res: ServerResponse, calls: Open[], answerMs: number, passOn = (_status: number) => false): Promise<{ taken?: Opened; notFound: number; last404?: Opened }> {
  type Waiting = { controller: AbortController; hangUp: () => void; answer: Promise<{ i: number; upstream?: Response }> };
  const waiting = new Map<number, Waiting>();
  let next = 0;
  let notFound = 0;
  let last404: Opened | undefined;
  const make = () => {
    const i = next++;
    const controller = new AbortController();
    const hangUp = () => controller.abort();
    res.on('close', hangUp);
    const timer = setTimeout(hangUp, answerMs);
    const answer = calls[i]!(controller.signal).then((upstream) => ({ i, upstream }), () => ({ i })).finally(() => clearTimeout(timer));
    waiting.set(i, { controller, hangUp, answer });
  };
  if (calls.length > 0) make();
  while (waiting.size > 0) {
    let wake: NodeJS.Timeout | undefined;
    const nextDue = next < calls.length ? [new Promise<undefined>((resolve) => (wake = setTimeout(() => resolve(undefined), NEXT_FRIEND_MS)))] : [];
    const done = await Promise.race([...[...waiting.values()].map((w) => w.answer), ...nextDue]);
    clearTimeout(wake);
    if (!done) {
      if (!res.destroyed) make();
      continue;
    }
    const { controller, hangUp } = waiting.get(done.i)!;
    waiting.delete(done.i);
    const { upstream } = done;
    if (upstream && !passOn(upstream.status)) {
      for (const other of waiting.values()) {
        res.off('close', other.hangUp);
        other.controller.abort();
      }
      await last404?.upstream.body?.cancel().catch(() => undefined);
      return { taken: { upstream, controller }, notFound };
    }
    res.off('close', hangUp);
    if (upstream?.status === 404) {
      notFound++;
      await last404?.upstream.body?.cancel().catch(() => undefined);
      last404 = { upstream, controller };
    } else {
      await upstream?.body?.cancel().catch(() => undefined);
    }
    if (next < calls.length && !res.destroyed) make();
  }
  return { notFound, last404 };
}

// Relays an answer: its status, the headers that pass, okHeaders on a 2xx, and its body.
async function send(req: IncomingMessage, res: ServerResponse, { upstream, controller }: Opened, okHeaders: Record<string, string> = {}): Promise<void> {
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
