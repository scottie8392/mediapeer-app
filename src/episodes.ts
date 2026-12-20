import type { Catalog, DryRun, Episode, Fill, FillAnswer, FriendId, PointerPlan, RemovedWhy, WriteMode } from './domain.ts';
import { showKeyOf, showKeys } from './plan.ts';

// The episodes of each show on Kept safe that no copy is kept of, with what each is on your server (docs/screens.md,
// round 7), so a season never reads as broken when it works as intended. With the kept rows (view.kept), they are every
// episode of the show.
//
// removed: a copy went back to streaming in the last REMOVED_DAYS, and why (Recently removed), with the friends it
// streams from now (none until the next sync puts its pointer back). yours: in your own library, not one of MediaPeer's
// copies. streams: a pointer, from the friends that have it, in the order they were connected. missing: nobody has
// it: a number between the season's first episode and the last one anyone has, that none of your servers has. An
// episode after the last one anyone has can't be told from a season that ended, so it is never called missing.
export type NotKept =
  | { state: 'removed'; why: RemovedWhy; removedAt: string; from: FriendId[] }
  | { state: 'yours' }
  // played: a counted user played it, so a show being watched keeps no copy of it (docs/screens.md).
  | { state: 'streams'; from: FriendId[]; played?: true }
  // itemKey: the key the episode would have, to ask Sonarr for it; fill: what Sonarr said when it was asked lately.
  | { state: 'missing'; itemKey: string; fill?: FillAnswer };
// episodeEnd: the last episode a two-part file holds ("S01E01-E02").
export type OtherEpisode = NotKept & { season: number; episode: number; episodeEnd?: number };

// A kept episode, as Kept safe lists it: its show, season and episode, and its title ("Lost (2004) - S01E01-E02").
type KeptEpisode = { title: string; showKey: string; season: number; episode: number };
// An episode whose copy went back to streaming (view.removed).
type RemovedEpisode = KeptEpisode & { why: RemovedWhy; removedAt: string; from: FriendId[] };

// "episode:tvdb:73739:1:2" titled "Lost (2004) - S01E02" is episode 2 of season 1 of "Lost (2004)".
export function episodeOf(itemKey: string, title: string) {
  const [, , , season, episode] = itemKey.split(':');
  return { showKey: showKeyOf(itemKey), show: title.replace(/ - S\d+E\d+(-E\d+)?$/, ''), season: Number(season), episode: Number(episode) };
}

// The key of a show's episode: "show:tvdb:73739", season 1, episode 2 is "episode:tvdb:73739:1:2".
export const episodeKey = (showKey: string, season: number, episode: number) => `episode:${showKey.slice('show:'.length)}:${season}:${episode}`;

// Where to look. pointers: the plan's pointers, all of them, absent before the first sync made a plan, when nothing
// can be called missing; only: the keys a test limit on writing lets show.
export type EpisodeSources = { pointers?: readonly PointerPlan[]; only?: ReadonlySet<string>; own?: Catalog };

// The last sync's plan, the keys a test limit on writing lets show, and your catalog.
export function episodeSources(dryRun: DryRun | undefined, writeMode: WriteMode, own: Catalog | undefined): EpisodeSources {
  return { ...(dryRun && { pointers: dryRun.pointers }), ...(writeMode.state === 'writing' && writeMode.onlyKeys && { only: new Set(writeMode.onlyKeys) }), ...(own && { own }) };
}

// The page reads its view every few seconds, and a library can hold 20,000 episodes. The plan and the catalogs only
// change at a sync, as new objects, so each is sorted by show once and kept until it is replaced.
const pointersByShow = new WeakMap<object, Map<string, PointerPlan[]>>();
const pointersByKey = new WeakMap<object, Map<string, PointerPlan[]>>();
const ownByShow = new WeakMap<object, Map<string, Episode[]>>();

function byShow<T>(items: readonly T[], keysOf: (item: T) => string[]): Map<string, T[]> {
  const index = new Map<string, T[]>();
  for (const item of items) {
    for (const key of keysOf(item)) {
      const list = index.get(key);
      if (list) list.push(item);
      else index.set(key, [item]);
    }
  }
  return index;
}

function cached<T>(cache: WeakMap<object, Map<string, T[]>>, of: object, build: () => Map<string, T[]>): Map<string, T[]> {
  const index = cache.get(of) ?? build();
  cache.set(of, index);
  return index;
}

// The friends a title streams from now, by its item key: its pointer's, or none.
export function streamsFrom(src: EpisodeSources): (itemKey: string) => FriendId[] {
  const planned = src.pointers;
  if (!planned) return () => [];
  const byKey = cached(pointersByKey, planned, () => byShow(planned, (p) => [p.itemKey]));
  return (itemKey) => (src.only && !src.only.has(itemKey) ? [] : [...new Set((byKey.get(itemKey)?.[0]?.sources ?? []).map((s) => s.friend))]);
}

// Each show with a kept episode, by show key: its other episodes, by season and episode. Specials (season 0) are left
// out, as MediaPeer never points at them. removed: the copies gone back to streaming lately, of any show. fills: what
// Sonarr was asked lately about episodes missing, by item key.
export function otherEpisodes(kept: readonly KeptEpisode[], src: EpisodeSources, removed: readonly RemovedEpisode[] = [], fills: readonly Fill[] = [], played: ReadonlySet<string> = new Set()): Record<string, OtherEpisode[]> {
  const shows = byShow(kept, (row) => [row.showKey]);
  if (shows.size === 0) return {};
  const planned = src.pointers;
  const asked = new Map(fills.map((f) => [f.itemKey, f]));
  const pointers = planned ? cached(pointersByShow, planned, () => byShow(planned, (p) => (p.item.kind === 'episode' ? [showKeyOf(p.itemKey)] : []))) : new Map<string, PointerPlan[]>();
  const mine = src.own;
  const own = mine ? cached(ownByShow, mine, () => byShow(mine.episodes, (e) => showKeys(e.series))) : new Map<string, Episode[]>();
  return Object.fromEntries(
    [...shows].map(([showKey, rows]) => [
      showKey,
      othersOf(showKey, rows, (pointers.get(showKey) ?? []).filter((p) => !src.only || src.only.has(p.itemKey)), own.get(showKey) ?? [], removed.filter((r) => r.showKey === showKey), planned ? asked : undefined, played),
    ]),
  );
}

// fills: what Sonarr was asked, by item key; undefined before the first plan says what streams, when nothing is missing.
function othersOf(showKey: string, kept: KeptEpisode[], pointers: PointerPlan[], own: Episode[], removed: RemovedEpisode[], fills: Map<string, Fill> | undefined, played: ReadonlySet<string>): OtherEpisode[] {
  const at = (season: number, episode: number) => `${season}:${episode}`;
  const found = new Map<string, OtherEpisode>();
  const span = (e: Pick<Episode, 'season' | 'episode' | 'episodeEnd'>) => ({ season: e.season, episode: e.episode, ...(e.episodeEnd !== undefined && e.episodeEnd > e.episode && { episodeEnd: e.episodeEnd }) });
  // Weakest first, so your own file takes the place of a pointer, and a copy just removed the place of both: the
  // catalog your server sent before the removal still lists the copy as yours until the next sync.
  for (const p of pointers) if (p.item.kind === 'episode' && p.item.season > 0) found.set(at(p.item.season, p.item.episode), { state: 'streams', from: [...new Set(p.sources.map((s) => s.friend))], ...(played.has(p.itemKey) && { played: true as const }), ...span(p.item) });
  for (const e of own) if (e.season > 0) found.set(at(e.season, e.episode), { state: 'yours', ...span(e) });
  for (const r of removed) {
    if (r.season === 0) continue;
    const there = found.get(at(r.season, r.episode));
    found.set(at(r.season, r.episode), { state: 'removed', why: r.why, removedAt: r.removedAt, from: r.from, season: r.season, episode: r.episode, ...(there?.episodeEnd !== undefined && { episodeEnd: there.episodeEnd }) });
  }
  const keptAt = new Set(kept.map((row) => at(row.season, row.episode)));
  const others = [...found].filter(([place]) => !keptAt.has(place)).map(([, e]) => e);

  // What each season holds, two-part files and kept copies included, to find the numbers nobody has.
  const covered = new Map<number, Set<number>>();
  const cover = (season: number, from: number, to = from) => {
    const numbers = covered.get(season) ?? new Set<number>();
    for (let n = from; n <= Math.max(from, to); n++) numbers.add(n);
    covered.set(season, numbers);
  };
  for (const e of found.values()) cover(e.season, e.episode, e.episodeEnd);
  for (const row of kept) if (row.season > 0) cover(row.season, row.episode, Number(/E\d+-E(\d+)$/.exec(row.title)?.[1] ?? row.episode));
  const missingAt = (season: number, episode: number): OtherEpisode => {
    const itemKey = episodeKey(showKey, season, episode);
    const asked = fills?.get(itemKey);
    const fill: FillAnswer | undefined = asked && (asked.state === 'asked' ? { state: 'asked', askedAt: asked.askedAt, note: asked.note } : { state: 'failed', askedAt: asked.askedAt, error: asked.error });
    return { state: 'missing', itemKey, ...(fill && { fill }), season, episode };
  };
  const missing = !fills ? [] : [...covered].flatMap(([season, numbers]) => Array.from({ length: Math.max(...numbers) }, (_, i) => i + 1).flatMap((episode) => (numbers.has(episode) ? [] : [missingAt(season, episode)])));
  return [...others, ...missing].sort((a, b) => a.season - b.season || a.episode - b.episode);
}
