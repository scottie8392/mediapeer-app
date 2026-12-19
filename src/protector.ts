import { createHash } from 'node:crypto';
import type { PointerRecord, ProtectedTitle, ProtectSettings, Reason, Release, SeriesIds } from './domain.ts';
import type { CareClient, CareItem } from './mediaserver.ts';

// What the own server says someone cares about. A path is a movie or episode file on the server; a series, or one
// season of it, covers every episode MediaPeer has of it (the episodes you lack, decided 2026-12-06).
// position: how far a part-watched item is, in ticks.
export type Signal = { reason: Reason } & ({ path: string; position?: number } | { series: SeriesIds; season?: number });

// A title MediaPeer has on the own server, by its path there: a pointer, or a saved copy.
export type Held = { itemKey: string; path: string };

// What the counted users do with one title now, over every item MediaPeer has of it (its pointer, its copy).
// inProgress: that item is part-watched. seriesWatched: it is an episode of a show being watched. played: that item
// is marked played for a counted user. position: the furthest a counted user has got in a part-watched item of it.
// stale: no counted user played it in WATCHING_DAYS (known only for the copies MediaPeer judges). released: let go
// with Stream instead, and nobody has done anything new with it since (applyReleases).
export type Care = { hearted: boolean; inProgress: boolean; seriesWatched: boolean; played: boolean; position?: number; stale?: true; released?: true };

const EPISODE_KEY = /^episode:(tvdb|tmdb|imdb):([^:]+):(\d+):\d+$/;

// A series counts as being watched while one of its episodes is part-watched or was played this recently.
// Stands in for Next Up: Emby 4.10's /Shows/NextUp lists nothing without LegacyNextUp, which has no date cutoff.
export const WATCHING_DAYS = 30;

// Every signal counts here, whatever Settings says: Settings decides what is copied (wantReasons), not what a copy
// already made is kept for. played: the item keys marked played for a counted user.
export function careOf(held: Held[], signals: Signal[], played: Set<string> = new Set()): Map<string, Care> {
  const byPath = new Map<string, { reason: Reason; position?: number }[]>();
  const bySeries = new Map<string, { reason: Reason; season?: number }[]>();
  for (const signal of signals) {
    if ('path' in signal) push(byPath, signal.path, { reason: signal.reason, position: signal.position });
    else for (const [type, id] of Object.entries(signal.series)) if (id) push(bySeries, `${type}:${id}`, { reason: signal.reason, season: signal.season });
  }
  const care = new Map<string, Care>();
  for (const { itemKey, path } of held) {
    const c = care.get(itemKey) ?? { hearted: false, inProgress: false, seriesWatched: false, played: played.has(itemKey) };
    for (const { reason, position } of byPath.get(path) ?? []) {
      c[reason === 'hearted' ? 'hearted' : 'inProgress'] = true;
      if (position && position > (c.position ?? 0)) c.position = position;
    }
    const episode = EPISODE_KEY.exec(itemKey);
    for (const match of episode ? (bySeries.get(`${episode[1]}:${episode[2]}`) ?? []) : []) {
      if (match.season === undefined || match.season === Number(episode![3])) c[match.reason === 'hearted' ? 'hearted' : 'seriesWatched'] = true;
    }
    care.set(itemKey, c);
  }
  return care;
}

const ALL = { hearted: true, watching: true };

// Why a title is wanted as a copy: hearted; watching while part-watched, or while its show is being watched and it
// is not played yet (a played episode is watched, so watching the show does not pull it back). A title let go with
// Stream instead is not wanted for watching.
export function wantReasons(care: Care, settings: Pick<ProtectSettings, 'hearted' | 'watching'> = ALL): Reason[] {
  const reasons: Reason[] = [];
  if (settings.hearted && care.hearted) reasons.push('hearted');
  if (settings.watching && !care.released && (care.inProgress || (care.seriesWatched && !care.played))) reasons.push('watching');
  return reasons;
}

// The pointers someone cares about, as Settings counts it. A pointer with no care entry is not judged.
export function protect(pointers: PointerRecord[], care: Map<string, Care>, settings: ProtectSettings): ProtectedTitle[] {
  return pointers.flatMap(({ itemKey, relPath }) => {
    const c = care.get(itemKey);
    const reasons = c ? wantReasons(c, settings) : [];
    return reasons.length > 0 ? [{ itemKey, relPath, reasons }] : [];
  });
}

// The users whose hearts and watching count: the ones named in Settings, or else every administrator.
export async function countedUsers(client: CareClient, settings: ProtectSettings, serviceUserId: string): Promise<string[]> {
  const users = settings.userIds ?? (await client.users()).filter((u) => u.policy.admin && !u.policy.disabled).map((u) => u.id);
  return users.filter((id) => id !== serviceUserId);
}

// One read of what the counted users do on the own server: their hearts, their part-watched items and their latest
// plays. GET only; a few calls per user.
export type CareRead = { userId: string; favorites: CareItem[]; resumable: CareItem[]; played: CareItem[] }[];

export async function readCare(client: CareClient, users: string[]): Promise<CareRead> {
  const read: CareRead = [];
  for (const userId of users) read.push({ userId, favorites: await client.favorites(userId), resumable: await client.resumable(userId), played: await client.playedEpisodes(userId) });
  return read;
}

// What decides a copy, as one string: it changes with a heart, an un-heart, a title started, and a title played.
// A position moving within a title already part-watched does not change it. leaveOut: the paths of items whose care
// was not acted on; any read that has one of them differs from this one.
export function fingerprint(read: CareRead, leaveOut: ReadonlySet<string> = new Set()): string {
  const ids = (items: CareItem[], withPlayed = false) =>
    items.filter((i) => !(i.path && leaveOut.has(i.path))).map((i) => (withPlayed ? `${i.id}@${i.lastPlayed ?? ''}` : i.id)).sort();
  const lines = read.map((u) => JSON.stringify([u.userId, ids(u.favorites), ids(u.resumable), ids(u.played, true)])).sort();
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

// A part-watched item not played for WATCHING_DAYS is no longer being watched (docs/screens.md).
export async function readSignals(client: CareClient, read: CareRead, now: Date): Promise<Signal[]> {
  const since = now.getTime() - WATCHING_DAYS * 86_400_000;
  const signals: Signal[] = [];
  for (const { userId, favorites, played, ...rest } of read) {
    const recent = played.filter((e) => Date.parse(e.lastPlayed ?? '') >= since);
    const resumable = rest.resumable.filter((i) => i.lastPlayed === undefined || Date.parse(i.lastPlayed) >= since);
    const seriesIds = [...favorites.filter((i) => i.type === 'Season'), ...resumable, ...recent].flatMap((i) => (i.seriesId ? [i.seriesId] : []));
    const series = new Map((await client.items([...new Set(seriesIds)], userId)).map((s) => [s.id, s.ids]));
    const seriesOf = (item: CareItem) => (item.seriesId ? series.get(item.seriesId) : undefined);

    for (const item of favorites) {
      if (item.type === 'Series') signals.push({ reason: 'hearted', series: item.ids });
      else if (item.type === 'Season' && seriesOf(item) && item.season !== undefined) signals.push({ reason: 'hearted', series: seriesOf(item)!, season: item.season });
      else if (item.path) signals.push({ reason: 'hearted', path: item.path });
    }
    for (const item of resumable) if (item.path) signals.push({ reason: 'watching', path: item.path, position: item.position });
    for (const item of [...resumable, ...recent]) {
      const ids = seriesOf(item);
      if (ids) signals.push({ reason: 'watching', series: ids });
    }
  }
  return signals;
}

// A title let go with Stream instead stays let go until someone hearts it, or plays it past where it was then: that
// ends its release (lapsed). The others are marked released, so watching does not keep or copy them.
export function applyReleases(care: Map<string, Care>, releases: Release[]): { care: Map<string, Care>; lapsed: string[] } {
  const out = new Map(care);
  const lapsed: string[] = [];
  for (const release of releases) {
    const c = care.get(release.itemKey);
    if (!c) continue;
    if (c.hearted || (c.position ?? 0) > release.position) lapsed.push(release.itemKey);
    else out.set(release.itemKey, { ...c, released: true });
  }
  return { care: out, lapsed };
}

// Of these item ids, when one of the users last played each (latest of them).
export async function readLastPlayed(client: CareClient, users: string[], itemIds: string[]): Promise<Map<string, string>> {
  const last = new Map<string, string>();
  if (itemIds.length === 0) return last;
  for (const userId of users) for (const [id, at] of await client.lastPlayed(userId, itemIds)) if (at > (last.get(id) ?? '')) last.set(id, at);
  return last;
}

// Of these item ids, the ones marked played for one of the users.
export async function readPlayed(client: CareClient, users: string[], itemIds: string[]): Promise<Set<string>> {
  const played = new Set<string>();
  if (itemIds.length === 0) return played;
  for (const userId of users) for (const id of await client.played(userId, itemIds)) played.add(id);
  return played;
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}
