import { isId, SKIP_REASONS } from './domain.ts';
import { compareCopies, isAnime, verdict } from './quality.ts';
import type { Catalog, DryRun, Episode, FriendId, Item, Movie, PointerPlan, PointerRecord, SeriesIds, Skip, SkipReason, Source } from './domain.ts';

// One pointer per title, whichever friends have it (docs/several-friends.md, "Which friend a title comes from").
// friends: each friend's catalog, in the order they were connected. The first friend that has a title gives its
// pointer's path; each later one is a source. Best copy wins (quality.ts, compareCopies): the sources are put best
// copy first, the order plays and saves ask them in, and the pointer's item is the best copy; between copies as good,
// the earlier friend's comes first. recorded: the pointers written now. A title that has one keeps its path and
// item key, whichever friend has it now, so the server keeps its item, hearts and watch position. last: the plan
// they were written from, which knows each one by every key its friends know the title by.
export function dryRun(own: Catalog, friends: { id: FriendId; catalog: Catalog }[], opts: { playBase: string; recorded?: PointerRecord[]; last?: DryRun }): DryRun {
  const owned = new Set([...own.movies.flatMap(movieKeys), ...own.episodes.flatMap(episodeKeys)]);
  const recorded = opts.recorded ?? [];
  const written = new Map(recorded.map((r) => [r.itemKey, r]));
  const byPath = new Map(recorded.map((r) => [r.relPath, r]));
  for (const p of opts.last?.pointers ?? []) {
    const record = byPath.get(p.relPath);
    if (record) for (const key of [...itemKeys(p.item), ...p.sources.map((s) => s.key)]) if (!written.has(key)) written.set(key, record);
  }
  const base = opts.playBase.replace(/\/+$/, '');
  const pointers: PointerPlan[] = [];
  // Each source's copy, to rank the sources once every friend's is in.
  const copies = new Map<Source, Item>();
  const planned = new Map<string, PointerPlan>();
  const paths = new Set<string>();
  const skipped: Skip[] = [];
  // Every key of the earlier friends' titles: a title one of them was skipped for is not listed again.
  const earlier = new Set<string>();

  for (const { id, catalog } of friends) {
    const seen = new Set<string>();
    const animeShows = new Set((catalog.shows ?? []).filter((s) => isAnime(s.genres)).flatMap(showKeys));
    const anime = (item: Item) => (item.kind === 'movie' ? isAnime(item.genres) : showKeys(item.series).some((k) => animeShows.has(k)));
    const items = [...sortMovies(catalog.movies), ...sortEpisodes(catalog.episodes)];
    for (const item of items) {
      const keys = itemKeys(item);
      const reason = skipReason(item, keys, owned, seen) ?? (belowBar(item, anime(item)) ? 'below-bar' : undefined);
      if (reason) {
        if (!keys.some((k) => earlier.has(k))) skipped.push({ item, reason });
        continue;
      }
      for (const key of keys) seen.add(key);
      const source: Source = { friend: id, key: primaryKey(item) };
      copies.set(source, item);
      const had = keys.map((k) => planned.get(k)).find((p) => p !== undefined);
      if (had) {
        had.sources.push(source);
        for (const key of keys) if (!planned.has(key)) planned.set(key, had);
        continue;
      }
      const record = keys.map((k) => written.get(k)).find((r) => r !== undefined);
      const relPath = record?.relPath ?? (item.kind === 'movie' ? moviePath(item) : episodePath(item));
      if (paths.has(relPath)) {
        skipped.push({ item, reason: 'duplicate' });
        continue;
      }
      const itemKey = record?.itemKey ?? source.key;
      const plan = { relPath, itemKey, playUrl: base + playPathOf(itemKey), mtime: item.dateAdded, item, sources: [source] };
      pointers.push(plan);
      paths.add(relPath);
      for (const key of keys) planned.set(key, plan);
    }
    for (const item of items) for (const key of itemKeys(item)) earlier.add(key);
  }

  for (const p of pointers) {
    if (p.sources.length < 2) continue;
    p.sources.sort((a, b) => compareCopies(copies.get(a)!, copies.get(b)!));
    p.item = copies.get(p.sources[0]!)!;
  }
  pointers.sort((a, b) => compare(a.relPath, b.relPath));
  const skippedCounts = Object.fromEntries(SKIP_REASONS.map((r) => [r, 0])) as Record<SkipReason, number>;
  for (const s of skipped) skippedCounts[s.reason]++;
  return {
    pointers,
    skipped,
    counts: {
      movies: pointers.filter((p) => p.item.kind === 'movie').length,
      episodes: pointers.filter((p) => p.item.kind === 'episode').length,
      skipped: skippedCounts,
    },
  };
}

// A copy below the quality bar that its owner did not share anyway (quality.ts). A friend's MediaPeer hides those
// itself; this holds for one on an older version, or with an older copy of TRaSH's formats.
const belowBar = (item: Item, anime: boolean) => item.quality !== undefined && !item.sharedAnyway && !item.lowerQuality && !verdict(item, { anime }).pass;

function skipReason(item: Item, keys: string[], owned: Set<string>, seen: Set<string>): SkipReason | undefined {
  if (keys.length === 0) return 'no-provider-id';
  if (keys.some((k) => owned.has(k))) return 'owned';
  if (item.kind === 'episode' && item.season === 0) return 'special-season';
  if (item.isDisc) return 'disc-image';
  if (keys.some((k) => seen.has(k))) return 'duplicate';
  return undefined;
}

export function itemKeys(item: Item): string[] {
  return item.kind === 'movie' ? movieKeys(item) : episodeKeys(item);
}

function movieKeys(m: Movie): string[] {
  const keys: string[] = [];
  if (m.ids.tmdb) keys.push(`movie:tmdb:${m.ids.tmdb}`);
  if (m.ids.imdb) keys.push(`movie:imdb:${m.ids.imdb}`);
  return keys;
}

function episodeKeys(e: Episode): string[] {
  const keys: string[] = [];
  const ids = Object.entries(e.series.ids).filter(([, id]) => id);
  for (let n = e.episode; n <= (e.episodeEnd ?? e.episode); n++) {
    for (const [type, id] of ids) keys.push(`episode:${type}:${id}:${e.season}:${n}`);
  }
  return keys;
}

// A show's keys, one per id it has, and the key of an episode's show: "episode:tvdb:78490:1:3" is "show:tvdb:78490".
export const showKeys = (show: { ids: SeriesIds }): string[] => Object.entries(show.ids).flatMap(([type, id]) => (id ? [`show:${type}:${id}`] : []));

export function showKeyOf(episodeKey: string): string {
  const [, type, id] = episodeKey.split(':');
  return `show:${type}:${id}`;
}

const UNSAFE = /[<>:"/\\|?*\u0000-\u001f]/g;

export function safeName(name: string): string {
  const cleaned = name.replace(UNSAFE, '').replace(/\s+/g, ' ').trim().replace(/^[. ]+|[. ]+$/g, '');
  return cleaned || 'Untitled';
}

function label(title: string, year: number | undefined): string {
  return year ? `${safeName(title)} (${year})` : safeName(title);
}

const pad = (n: number) => String(n).padStart(2, '0');

function moviePath(m: Movie): string {
  const name = label(m.title, m.year);
  const tag = m.ids.tmdb ? `[tmdbid-${m.ids.tmdb}]` : `[imdbid-${m.ids.imdb}]`;
  return `Movies/${name} ${tag}/${name}.strm`;
}

function episodePath(e: Episode): string {
  const show = label(e.series.title, e.series.year);
  const { tvdb, tmdb, imdb } = e.series.ids;
  const tags = [tvdb && `[tvdbid-${tvdb}]`, tmdb && `[tmdbid-${tmdb}]`].filter(Boolean);
  if (tags.length === 0) tags.push(`[imdbid-${imdb}]`);
  const end = e.episodeEnd && e.episodeEnd > e.episode ? `-E${pad(e.episodeEnd)}` : '';
  return `TV/${show} ${tags.join(' ')}/Season ${pad(e.season)}/${show} - S${pad(e.season)}E${pad(e.episode)}${end}.strm`;
}

function primaryKey(item: Item): string {
  if (item.kind === 'movie') return item.ids.tmdb ? `movie:tmdb:${item.ids.tmdb}` : `movie:imdb:${item.ids.imdb}`;
  const { tvdb, tmdb, imdb } = item.series.ids;
  const [type, id] = tvdb ? ['tvdb', tvdb] : tmdb ? ['tmdb', tmdb] : ['imdb', imdb];
  return `episode:${type}:${id}:${item.season}:${item.episode}`;
}

export function playPathOf(itemKey: string): string {
  const [kind, type, id, season, episode] = itemKey.split(':');
  return kind === 'movie' ? `/play/movie/${type}/${id}` : `/play/episode/${type}/${id}/s${pad(Number(season))}e${pad(Number(episode))}`;
}

const PLAY_MOVIE = /^\/play\/movie\/(tmdb|imdb)\/([^/]+)$/;
const PLAY_EPISODE = /^\/play\/episode\/(tvdb|tmdb|imdb)\/([^/]+)\/s(\d{1,4})e(\d{1,4})$/;

export function keyOfPlayPath(path: string): string | undefined {
  const movie = PLAY_MOVIE.exec(path);
  if (movie && isId(movie[1] as 'tmdb' | 'imdb', movie[2]!)) return `movie:${movie[1]}:${movie[2]}`;
  const ep = PLAY_EPISODE.exec(path);
  if (ep && isId(ep[1] as 'tvdb' | 'tmdb' | 'imdb', ep[2]!)) return `episode:${ep[1]}:${ep[2]}:${Number(ep[3])}:${Number(ep[4])}`;
  return undefined;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortMovies(movies: Movie[]): Movie[] {
  return [...movies].sort(
    (a, b) =>
      compare(a.title.toLowerCase(), b.title.toLowerCase()) || (a.year ?? 0) - (b.year ?? 0) || compare(a.itemId, b.itemId),
  );
}

function sortEpisodes(episodes: Episode[]): Episode[] {
  return [...episodes].sort(
    (a, b) =>
      compare(a.series.title.toLowerCase(), b.series.title.toLowerCase()) ||
      (a.series.year ?? 0) - (b.series.year ?? 0) ||
      a.season - b.season ||
      a.episode - b.episode ||
      compare(a.itemId, b.itemId),
  );
}
