import { request } from 'node:http';
import { Readable } from 'node:stream';
import { isContainer, isRecord, pickIds } from './domain.ts';
import type { Catalog, CopyFacts, Details, Episode, Friend, Movie, NotShared, Quality, Show } from './domain.ts';

// Every call this MediaPeer makes to the friend's MediaPeer, with the token the friend gave at pairing, and the parse of
// what it answers. Pairing itself (pairing.ts) is the one call without a token.

export type FriendInit = { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal };

let proxy: { host: string; port: number } | undefined;

// With MediaPeer's own Tailscale node, every call to the friend goes through its outbound proxy (serve.ts sets it once).
export function callFriendsThrough(via: { host: string; port: number }): void {
  proxy = via;
}

// A call to the friend's MediaPeer at url, as fetch makes it, through the proxy when there is one.
export function friendFetch(url: URL, init: FriendInit = {}): Promise<Response> {
  return proxy ? proxyFetch(proxy, url, init) : fetch(url, init);
}

// An http:// call through an HTTP proxy: the absolute URL as the request target. Node's fetch takes no proxy.
export function proxyFetch(via: { host: string; port: number }, url: URL, init: FriendInit = {}): Promise<Response> {
  const method = init.method ?? 'GET';
  return new Promise((resolve, reject) => {
    const req = request({ host: via.host, port: via.port, method, path: url.href, headers: { host: url.host, ...init.headers }, signal: init.signal }, (res) => {
      const headers = new Headers();
      for (const [name, value] of Object.entries(res.headers)) for (const one of [value ?? []].flat()) headers.append(name, one);
      const empty = method === 'HEAD' || res.statusCode === 204 || res.statusCode === 304;
      resolve(new Response(empty ? null : (Readable.toWeb(res) as ReadableStream), { status: res.statusCode, statusText: res.statusMessage, headers }));
    });
    req.on('error', reject);
    req.end(init.body);
  });
}

// path: on the friend's MediaPeer, such as /api/peer/catalog. init's headers are sent beside the token.
export function peerFetch(peer: Pick<Friend, 'url' | 'outboundToken'>, path: string, init: FriendInit = {}): Promise<Response> {
  return friendFetch(new URL(path, peer.url), { ...init, headers: { Authorization: `Bearer ${peer.outboundToken}`, ...init.headers } });
}

// The friend's MediaPeer answered 401: it no longer knows this one's token, as when it removed this MediaPeer or was
// installed again.
export class ForgotYou extends Error {
  constructor() {
    super('answered HTTP 401');
  }
}

export async function fetchFriendCatalog(peer: Friend): Promise<Catalog> {
  let res: Response;
  try {
    res = await peerFetch(peer, '/api/peer/catalog', { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(300_000) });
  } catch (err) {
    throw new Error(`offline or unreachable at ${peer.url} (${(err as Error).message})`);
  }
  if (res.status === 401) throw new ForgotYou();
  if (!res.ok) throw new Error(`answered HTTP ${res.status}`);
  return parseCatalog(await res.json());
}

const TITLES_PER_ASK = 500;

// Which of these titles the friend's MediaPeer still has, asked now. Throws when there is no answer: it is offline, or
// it is a MediaPeer from before this call (it answers 404).
export async function askFriend(peer: Friend, keys: string[]): Promise<Set<string>> {
  const has = new Set<string>();
  for (let i = 0; i < keys.length; i += TITLES_PER_ASK) {
    const batch = keys.slice(i, i + TITLES_PER_ASK);
    let res: Response;
    try {
      res = await peerFetch(peer, '/api/peer/has', {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ keys: batch }),
        // The friend reads its catalog again when a title is not where it was: as long as a catalog read.
        signal: AbortSignal.timeout(300_000),
      });
    } catch (err) {
      throw new Error(`offline or unreachable at ${peer.url} (${(err as Error).message})`);
    }
    if (res.status === 401) throw new ForgotYou();
    if (!res.ok) throw new Error(`answered HTTP ${res.status}`);
    const raw: unknown = await res.json().catch(() => undefined);
    if (!isRecord(raw) || !Array.isArray(raw.has)) throw new Error('sent an answer this version does not understand');
    for (const key of raw.has) if (typeof key === 'string' && batch.includes(key)) has.add(key);
  }
  return has;
}

export function parseCatalog(raw: unknown): Catalog {
  if (!isRecord(raw) || !isRecord(raw.server) || !Array.isArray(raw.movies) || !Array.isArray(raw.episodes)) {
    throw new Error('sent a catalog this version does not understand');
  }
  const kind = raw.server.kind;
  if (kind !== 'emby' && kind !== 'jellyfin') throw new Error('sent a catalog from an unknown server type');
  return {
    server: { kind, name: text(raw.server.name) ?? kind, version: text(raw.server.version) ?? 'unknown' },
    takenAt: date(raw.takenAt) ?? new Date(0).toISOString(),
    movies: raw.movies.flatMap((m) => parseMovie(m) ?? []),
    episodes: raw.episodes.flatMap((e) => parseEpisode(e) ?? []),
    shows: Array.isArray(raw.shows) ? raw.shows.flatMap((s) => parseShow(s) ?? []) : [],
    ...(Array.isArray(raw.belowBar) && { belowBar: raw.belowBar.slice(0, BELOW_BAR).flatMap((b) => parseNotShared(b) ?? []) }),
  };
}

const BELOW_BAR = 5_000;

function parseNotShared(b: unknown): NotShared | undefined {
  if (!isRecord(b) || typeof b.key !== 'string' || !/^(movie|episode):/.test(b.key) || b.key.length > 200) return undefined;
  if (typeof b.title !== 'string' || b.title.length > 300 || typeof b.why !== 'string' || b.why.length > 200) return undefined;
  return { key: b.key, title: b.title, why: b.why };
}

function parseShow(s: unknown): Show | undefined {
  if (!isRecord(s) || typeof s.itemId !== 'string' || typeof s.title !== 'string') return undefined;
  return { itemId: s.itemId, title: s.title, year: whole(s.year), ids: pickIds(isRecord(s.ids) ? s.ids : {}, ['tvdb', 'tmdb', 'imdb']), ...parseDetails(s) };
}

const GENRES = 20;

function parseDetails(raw: Record<string, unknown>): Details {
  const genres = Array.isArray(raw.genres) ? raw.genres.filter((g): g is string => typeof g === 'string' && g !== '' && g.length <= 60).slice(0, GENRES) : [];
  const rating = typeof raw.rating === 'number' && raw.rating >= 0 && raw.rating <= 10 ? raw.rating : undefined;
  const officialRating = typeof raw.officialRating === 'string' && raw.officialRating !== '' && raw.officialRating.length <= 20 ? raw.officialRating : undefined;
  return { ...(genres.length > 0 && { genres }), ...(rating !== undefined && { rating }), ...(officialRating && { officialRating }) };
}

function parseMovie(m: unknown): Movie | undefined {
  if (!isRecord(m) || m.kind !== 'movie' || typeof m.itemId !== 'string' || typeof m.title !== 'string') return undefined;
  const dateAdded = date(m.dateAdded);
  if (!dateAdded) return undefined;
  return {
    kind: 'movie',
    itemId: m.itemId,
    title: m.title,
    year: whole(m.year),
    ids: pickIds(isRecord(m.ids) ? m.ids : {}, ['tmdb', 'imdb']),
    dateAdded,
    isDisc: m.isDisc === true,
    sizeBytes: typeof m.sizeBytes === 'number' && m.sizeBytes >= 0 ? m.sizeBytes : undefined,
    container: isContainer(m.container) ? m.container : undefined,
    ...parseQuality(m),
    ...parseDetails(m),
  };
}

function parseEpisode(e: unknown): Episode | undefined {
  if (!isRecord(e) || e.kind !== 'episode' || typeof e.itemId !== 'string' || !isRecord(e.series)) return undefined;
  const season = whole(e.season);
  const episode = whole(e.episode);
  const dateAdded = date(e.dateAdded);
  if (season === undefined || episode === undefined || !dateAdded || typeof e.series.title !== 'string') return undefined;
  const end = whole(e.episodeEnd);
  return {
    kind: 'episode',
    itemId: e.itemId,
    series: {
      title: e.series.title,
      year: whole(e.series.year),
      ids: pickIds(isRecord(e.series.ids) ? e.series.ids : {}, ['tvdb', 'tmdb', 'imdb']),
    },
    season,
    episode,
    episodeEnd: end !== undefined && end > episode ? end : undefined,
    title: text(e.title),
    dateAdded,
    isDisc: e.isDisc === true,
    ...(typeof e.sizeBytes === 'number' && e.sizeBytes >= 0 && { sizeBytes: e.sizeBytes }),
    container: isContainer(e.container) ? e.container : undefined,
    ...parseQuality(e),
  };
}

// A copy's quality (domain.ts, Quality), as a friend's MediaPeer from 0.5.0-beta.14 on sends it; each fact that is not
// the right shape is left out.
function parseQuality(raw: Record<string, unknown>): Pick<CopyFacts, 'quality' | 'sharedAnyway' | 'lowerQuality'> {
  const q = isRecord(raw.quality) ? raw.quality : undefined;
  const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 && v < 1e7 ? v : undefined);
  const quality: Quality = {};
  if (q) {
    if (typeof q.release === 'string' && q.release !== '' && q.release.length <= 300) quality.release = q.release;
    if (typeof q.codec === 'string' && /^[a-z0-9_]{1,20}$/.test(q.codec)) quality.codec = q.codec;
    if (typeof q.hdr === 'boolean') quality.hdr = q.hdr;
    if (typeof q.released === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(q.released)) quality.released = q.released;
    for (const key of ['width', 'height', 'videoKbps', 'minutes'] as const) {
      const n = count(q[key]);
      if (n !== undefined) quality[key] = n;
    }
  }
  return { ...(Object.keys(quality).length > 0 && { quality }), ...(raw.sharedAnyway === true && { sharedAnyway: true }), ...(raw.lowerQuality === true && { lowerQuality: true }) };
}

const text = (v: unknown) => (typeof v === 'string' ? v : undefined);
const whole = (v: unknown) => (Number.isInteger(v) && (v as number) >= 0 ? (v as number) : undefined);

function date(v: unknown): string | undefined {
  const ms = typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
}
