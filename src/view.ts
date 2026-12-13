import type { Job, JobKind, Progress } from './jobs.ts';
import type { ArrServer, ArrSettings } from './arr.ts';
import { titleOf } from './asks.ts';
import type { Access } from './auth.ts';
import type { Ask, Catalog, CopyKind, DryRun, KeptBecause, Movie, PointerPlan, ProtectSettings, Reason, SaveRecord, SaveSettings, SaveStatus, ServerKind, Show, SyncResult, WriteMode } from './domain.ts';
import type { FolderStatus } from './folders.ts';
import { copyKind } from './keeper.ts';
import { showKeyOf, showKeys } from './plan.ts';
import type { Disk } from './saver.ts';
import type { State } from './store.ts';
import type { TailscaleState } from './tailscale.ts';
import { NOT_LINKED, NOT_PAIRED } from './sync.ts';

// What the admin page shows, as GET /api/view and GET /api/library answer it (docs/step4-screens.md).

export type View = {
  me: { name: string };
  server: { state: 'needs-server' } | { state: 'linked'; kind: ServerKind; url: string; sharedLibraryIds: string[] };
  // online is null until a sync has asked the friend.
  friend: { state: 'unpaired' } | { state: 'waiting'; expiresAt: string } | { state: 'paired'; name: string; online: boolean | null };
  lastSync: { at: string; ok: boolean; problems: string[] } | null;
  titles: { writing: boolean; movieLibraryId?: string; tvLibraryId?: string; movies: number; shows: number; episodes: number };
  // Whether the media server sees MediaPeer's folder: nothing is added to the server until it does.
  folders: FolderStatus;
  // roomBytes: what copies can still take, and stoppedBy the cap that sets it; both absent while the disk is not
  // measured. typical: median sizes of the friend's files.
  saving: { folderSet: boolean; settings: SaveSettings; usedBytes: number; disk?: Disk; roomBytes?: number; stoppedBy?: StoppedBy; typical?: Typical };
  protect: ProtectSettings;
  arr: { radarr: ArrState; sonarr: ArrState };
  access: Access;
  // MediaPeer's own Tailscale node; off when it runs without one.
  tailscale: TailscaleView;
  kept: KeptRow[];
  keptSeasons: Record<string, Season[]>;
  asks: Ask[];
  // The latest job of each kind the page or the command started (jobs.ts), and where the full sync under way is.
  jobs: Partial<Record<JobKind, Job>>;
  syncing: Progress | null;
};

// Signed in, the node also says the port the friend calls it on, for the access rule the page offers.
export type TailscaleView = Exclude<TailscaleState, { state: 'running' }> | (Extract<TailscaleState, { state: 'running' }> & { port: number });

// Never the API key.
export type ArrState = { state: 'set-up' | 'not-set-up'; url?: string; version?: string; savesAt?: string };

export type Typical = { movieBytes?: number; episodeBytes?: number };
// 'limit': the most space copies may use; 'floor': the space always kept empty; 'unlimited-floor': that space, with no
// limit for copies set.
export type StoppedBy = 'limit' | 'floor' | 'unlimited-floor';
export type Season = { season: number; episodes: number };

// reasons is empty for a title you saved yourself. kind: what the copy is for, and goesWhen when MediaPeer removes it,
// in plain words. An episode also has its show's key (for the poster), its show ("Lost (2004)"), season and episode,
// to fold by show; a movie has none of them. A copy on its way back to streaming has no row. release: what Stream
// instead can do (docs/step4-screens.md, round 6): 'managed' when Radarr or Sonarr has the copy, 'hearted' while a heart keeps
// it, else 'yes' (a copy only: copy.state 'none' has nothing to remove).
type Kept = { itemKey: string; title: string; reasons: Reason[]; kind: CopyKind; goesWhen: string; copy: Exclude<SaveStatus, { state: 'removing' }> | { state: 'none' }; release: 'yes' | 'hearted' | 'managed' };
type KeptEpisode = { showKey: string; show: string; season: number; episode: number };
export type KeptRow = Kept & (KeptEpisode | { [K in keyof KeptEpisode]?: never });

export type FriendLibrary = { friend: string; movies: LibMovie[]; shows: LibShow[] };

type Copy = Exclude<SaveStatus['state'], 'removing'> | 'none';

export type LibMovie = {
  key: string;
  title: string;
  year?: number;
  added: string;
  sizeBytes?: number;
  genres?: string[];
  rating?: number;
  officialRating?: string;
  copy: Copy;
};

// seasons: the episodes you lack, per season. added: the newest episode's date.
export type LibShow = {
  key: string;
  title: string;
  year?: number;
  added: string;
  seasons: { season: number; episodes: number }[];
  genres?: string[];
  rating?: number;
  officialRating?: string;
  savedEpisodes: number;
};

type Stored = Pick<State, 'setup' | 'pairing' | 'lastSync' | 'writeMode' | 'dryRun' | 'friendCatalog' | 'saveSettings' | 'protectSettings' | 'protectedTitles'>;
export type ViewSource = Stored & { name: string; saves: SaveRecord[]; asks: Ask[]; folders: FolderStatus; folderSet: boolean; disk?: Disk; arr: ArrSettings; access: Access; tailscale: TailscaleView; jobs?: View['jobs']; syncing?: Progress | null };

export function buildView(src: ViewSource): View {
  const { setup, pairing, lastSync, writeMode, dryRun } = src;
  const shown = shownPointers(dryRun, writeMode);
  const usedBytes = src.saves.reduce((sum, r) => sum + (r.status.state === 'saved' || r.status.state === 'removing' ? r.status.bytes : 0), 0);
  const typical = typicalSizes(shown, src.saves);
  const kept = keptRows(src.protectedTitles, src.saves, pairing.state === 'paired' ? pairing.peer.name : 'your friend');
  return {
    me: { name: src.name },
    server: setup.state === 'linked' ? { state: 'linked', kind: setup.kind, url: setup.url, sharedLibraryIds: setup.sharedLibraryIds } : { state: 'needs-server' },
    friend:
      pairing.state === 'paired'
        ? { state: 'paired', name: pairing.peer.name, online: friendOnline(lastSync) }
        : pairing.state === 'code-issued'
          ? { state: 'waiting', expiresAt: pairing.expiresAt }
          : { state: 'unpaired' },
    lastSync: lastSync ? { at: lastSync.at, ok: problems(lastSync).length === 0, problems: problems(lastSync) } : null,
    titles: {
      writing: writeMode.state === 'writing',
      ...(writeMode.state === 'writing' && { movieLibraryId: writeMode.movieLibraryId, tvLibraryId: writeMode.tvLibraryId }),
      ...titleCounts(shown),
    },
    folders: src.folders,
    saving: {
      folderSet: src.folderSet,
      settings: src.saveSettings,
      usedBytes,
      ...(src.disk && { disk: src.disk, ...roomLeft(src.saveSettings, usedBytes, src.disk) }),
      ...(Object.keys(typical).length > 0 && { typical }),
    },
    protect: src.protectSettings,
    arr: { radarr: arrState(src.arr.radarr), sonarr: arrState(src.arr.sonarr) },
    access: src.access,
    tailscale: src.tailscale,
    kept,
    keptSeasons: keptSeasons(kept, src.friendCatalog),
    asks: src.asks.filter((a) => a.state === 'open' || a.state === 'failed').sort((a, b) => b.askedAt.localeCompare(a.askedAt)),
    jobs: src.jobs ?? {},
    syncing: src.syncing ?? null,
  };
}

export const arrState = (server: ArrServer | undefined): ArrState =>
  server ? { state: 'set-up', url: server.url, ...(server.version && { version: server.version }), ...(server.savesAt && { savesAt: server.savesAt }) } : { state: 'not-set-up' };

// null until a sync has asked the friend: a sync from before pairing did not.
export const friendOnline = (r: SyncResult | undefined): boolean | null => (!r || (!r.friend.ok && r.friend.error === NOT_PAIRED) ? null : r.friend.ok);

// Plain sentences for what went wrong. Not linked and not paired are states the page shows elsewhere, not problems.
export function problems(r: SyncResult): string[] {
  const out: string[] = [];
  if (!r.own.ok && r.own.error !== NOT_LINKED) out.push(r.own.error);
  if (!r.friend.ok && r.friend.error !== NOT_PAIRED) out.push(r.friend.error);
  if (r.carry && !r.carry.ok) out.push(r.carry.error);
  if (r.handoff?.failed) out.push(`${plural(r.handoff.failed, 'saved copy', 'saved copies')} not handed to Radarr or Sonarr yet; MediaPeer tries again.`);
  if (r.pointers && !r.pointers.ok) out.push(r.pointers.error);
  if (r.pointers?.ok && r.pointers.refused.length > 0) {
    const [first] = r.pointers.refused;
    out.push(`MediaPeer left ${plural(r.pointers.refused.length, 'pointer file', 'pointer files')} alone, such as ${first!.relPath}: ${first!.reason}.`);
  }
  if (r.protect && !r.protect.ok) out.push(r.protect.error);
  return out;
}

// Protected titles and saved copies, newest copy first; protected titles with no copy last, by title. friend: the
// friend's name, for a copy kept because they no longer have the title.
export function keptRows(protectedTitles: Stored['protectedTitles'], saves: SaveRecord[], friend: string): KeptRow[] {
  const staying = saves.filter((r) => r.status.state !== 'removing');
  const records = new Map(staying.map((r) => [r.itemKey, r]));
  const protectedKeys = new Set(protectedTitles.map((t) => t.itemKey));
  const rows = [
    ...protectedTitles.map((t) => ({ itemKey: t.itemKey, relPath: t.relPath, reasons: t.reasons, record: records.get(t.itemKey) })),
    ...staying.filter((r) => !protectedKeys.has(r.itemKey)).map((r) => ({ itemKey: r.itemKey, relPath: r.relPath, reasons: r.reasons, record: r })),
  ];
  const when = (row: (typeof rows)[number]) => row.record?.createdAt ?? '';
  return rows
    .map((row) => ({ ...row, title: titleOf(row.relPath) }))
    .sort((a, b) => when(b).localeCompare(when(a)) || a.title.localeCompare(b.title))
    .map(({ itemKey, title, reasons, record }): KeptRow => {
      const kind = record ? copyKind(record) : reasons.includes('hearted') ? 'hearted' : 'watching';
      const copy = record && record.status.state !== 'removing' ? record.status : { state: 'none' as const };
      const release = copy.state === 'handed-over' ? 'managed' : reasons.includes('hearted') || kind === 'hearted' ? 'hearted' : 'yes';
      const row = { itemKey, title, reasons, kind, goesWhen: goesWhen(kind, reasons, record?.keptBecause, friend), copy, release } as const;
      return itemKey.startsWith('episode:') ? { ...row, ...episodeOf(itemKey, title) } : row;
    });
}

// When MediaPeer removes a copy, in the page's words.
export function goesWhen(kind: CopyKind, reasons: Reason[], keptBecause: KeptBecause | undefined, friend: string): string {
  if (kind === 'watching') return 'Removed after you finish it, or after 30 days without playing';
  if (kind === 'hearted') return reasons.includes('watching') ? 'Removed when you un-heart it and finish it' : 'Removed when you un-heart it';
  if (keptBecause === 'friend-lost') return `Yours to keep: ${friend.charAt(0).toUpperCase()}${friend.slice(1)} no longer has it`;
  if (keptBecause === 'file-changed') return 'Yours to keep: its file was changed outside MediaPeer';
  return 'Yours to keep';
}

// The page asks for its view every few seconds, and a friend's library can be 20,000 pointers: counted in one pass.
function titleCounts(shown: PointerPlan[]): { movies: number; shows: number; episodes: number } {
  const shows = new Set<string>();
  let movies = 0;
  for (const p of shown) {
    if (p.item.kind === 'movie') movies++;
    else shows.add(showKeyOf(p.itemKey));
  }
  return { movies, shows: shows.size, episodes: shown.length - movies };
}

// "episode:tvdb:73739:1:2" titled "Lost (2004) - S01E02" is episode 2 of season 1 of "Lost (2004)".
function episodeOf(itemKey: string, title: string) {
  const [, , , season, episode] = itemKey.split(':');
  return { showKey: showKeyOf(itemKey), show: title.replace(/ - S\d+E\d+(-E\d+)?$/, ''), season: Number(season), episode: Number(episode) };
}

// The friend's seasons of each show in kept, by show key: how many episode files each season has. Specials (season
// 0) are left out, as MediaPeer never points at them. A show the friend no longer has, or no catalog yet, has no key.
function keptSeasons(kept: KeptRow[], friendCatalog: Catalog | undefined): Record<string, Season[]> {
  const wanted = new Set(kept.flatMap((row) => (row.showKey ? [row.showKey] : [])));
  if (wanted.size === 0) return {};
  const shows = new Map<string, Map<number, Set<number>>>();
  for (const e of friendCatalog?.episodes ?? []) {
    if (e.season === 0) continue;
    for (const key of showKeys(e.series).filter((k) => wanted.has(k))) {
      const seasons = shows.get(key) ?? new Map<number, Set<number>>();
      seasons.set(e.season, (seasons.get(e.season) ?? new Set()).add(e.episode));
      shows.set(key, seasons);
    }
  }
  return Object.fromEntries(
    [...shows].map(([key, seasons]) => [key, [...seasons].sort(([a], [b]) => a - b).map(([season, episodes]) => ({ season, episodes: episodes.size }))]),
  );
}

// What copies can still take: what the limit for copies and the space always kept empty both still allow, never
// below 0, and which of the two is the smaller.
function roomLeft(settings: SaveSettings, usedBytes: number, disk: Disk): { roomBytes: number; stoppedBy: StoppedBy } {
  const byDisk = disk.free - settings.freeFloor * disk.size;
  const room = (bytes: number) => Math.max(0, Math.floor(bytes));
  if (settings.limitBytes === null) return { roomBytes: room(byDisk), stoppedBy: 'unlimited-floor' };
  const byLimit = settings.limitBytes - usedBytes;
  return byLimit <= byDisk ? { roomBytes: room(byLimit), stoppedBy: 'limit' } : { roomBytes: room(byDisk), stoppedBy: 'floor' };
}

// Median sizes of the friend's movies and episodes: the sizes their server sent for the titles on the page, and the
// real sizes of the copies saved from them. Both servers send sizes rarely, so the copies are often the only measure.
function typicalSizes(shown: PointerPlan[], saves: SaveRecord[]): Typical {
  const sizes = new Map<string, number>();
  for (const { itemKey, item } of shown) if (item.kind === 'movie' && item.sizeBytes) sizes.set(itemKey, item.sizeBytes);
  for (const { itemKey, status } of saves) {
    const bytes = status.state === 'saved' || status.state === 'handed-over' || status.state === 'removing' ? status.bytes : status.state === 'copying' ? status.total : undefined;
    if (bytes) sizes.set(itemKey, bytes);
  }
  const of = (kind: string) => median([...sizes].flatMap(([key, bytes]) => (key.startsWith(`${kind}:`) ? [bytes] : [])));
  const [movieBytes, episodeBytes] = [of('movie'), of('episode')];
  return { ...(movieBytes !== undefined && { movieBytes }), ...(episodeBytes !== undefined && { episodeBytes }) };
}

function median(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

// The friend's titles the page shows: every planned pointer, or with a test limit on writing, only the listed ones.
export function shownPointers(dryRun: DryRun | undefined, writeMode: WriteMode): PointerPlan[] {
  const only = writeMode.state === 'writing' && writeMode.onlyKeys ? new Set(writeMode.onlyKeys) : undefined;
  return (dryRun?.pointers ?? []).filter((p) => !only || only.has(p.itemKey));
}

export function buildLibrary(friend: string, pointers: PointerPlan[], friendCatalog: Catalog | undefined, saves: SaveRecord[]): FriendLibrary {
  // A copy on its way back to streaming shows as none: the title streams from the friend again.
  const copies = new Map(saves.flatMap((r) => (r.status.state === 'removing' ? [] : [[r.itemKey, r.status.state] as const])));
  const details = new Map((friendCatalog?.shows ?? []).flatMap((show) => showKeys(show).map((key) => [key, show] as const)));
  const movies: LibMovie[] = [];
  const shows = new Map<string, { title: string; year?: number; added: string; seasons: Map<number, number>; saved: number }>();
  for (const { itemKey, item } of pointers) {
    if (item.kind === 'movie') {
      movies.push({ key: itemKey, title: item.title, ...(item.year !== undefined && { year: item.year }), added: item.dateAdded, ...movieDetails(item), copy: copies.get(itemKey) ?? 'none' });
      continue;
    }
    const key = showKeyOf(itemKey);
    const show = shows.get(key) ?? { title: item.series.title, year: item.series.year, added: item.dateAdded, seasons: new Map(), saved: 0 };
    show.added = item.dateAdded > show.added ? item.dateAdded : show.added;
    show.seasons.set(item.season, (show.seasons.get(item.season) ?? 0) + 1);
    if (copies.has(itemKey)) show.saved++;
    shows.set(key, show);
  }
  return {
    friend,
    movies,
    shows: [...shows].map(([key, s]) => ({
      key,
      title: s.title,
      ...(s.year !== undefined && { year: s.year }),
      added: s.added,
      seasons: [...s.seasons].sort(([a], [b]) => a - b).map(([season, episodes]) => ({ season, episodes })),
      ...showDetails(details.get(key)),
      savedEpisodes: s.saved,
    })),
  };
}

const movieDetails = ({ sizeBytes, genres, rating, officialRating }: Movie) => ({
  ...(sizeBytes !== undefined && { sizeBytes }),
  ...(genres && { genres }),
  ...(rating !== undefined && { rating }),
  ...(officialRating && { officialRating }),
});

const showDetails = (show: Show | undefined) => ({
  ...(show?.genres && { genres: show.genres }),
  ...(show?.rating !== undefined && { rating: show.rating }),
  ...(show?.officialRating && { officialRating: show.officialRating }),
});

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
