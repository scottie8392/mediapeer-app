import type { TrashView } from './trashRun.ts';
import type { Job, JobKind, Progress } from './jobs.ts';
import type { ArrServer, ArrSettings } from './arr.ts';
import { titleOf } from './asks.ts';
import type { Access } from './auth.ts';
import type { Ask, Catalog, CopyKind, DryRun, Fill, Friend, FriendId, GroupInvited, KeptBecause, Movie, PointerPlan, ProtectSettings, Reason, Removed, RemovedWhy, SaveRecord, SaveSettings, SaveStatus, ServerKind, Show, SyncResult, WriteMode } from './domain.ts';
import { episodeOf, episodeSources, otherEpisodes, streamsFrom } from './episodes.ts';
import type { OtherEpisode } from './episodes.ts';
import type { FolderStatus } from './folders.ts';
import { copyKind } from './keeper.ts';
import { showKeyOf, showKeys } from './plan.ts';
import { uhdOnly } from './sources.ts';
import type { CopyProgress, Disk, SaverReport } from './saver.ts';
import type { State } from './store.ts';
import type { BetterCopy } from './quality.ts';
import type { Upgrading } from './upgrading.ts';
import type { TailscaleState } from './tailscale.ts';
import { NOT_LINKED } from './sync.ts';

// What the admin page shows, as GET /api/view and GET /api/library answer it (docs/screens.md).

import type { GroupView, OfferView } from './groupRun.ts';

export type View = {
  // The group this MediaPeer is in, and invites from friends connected by code (groupRun.ts): added by GET /api/view.
  group?: GroupView | null;
  groupOffers?: OfferView[];
  // The Quality check (trashRun.ts), and whether your Radarr and Sonarr, and each friend's, keep upgrading
  // (upgrading.ts; null: not known, a friend's MediaPeer from before 0.5.0-beta.18 or not read yet). Added by GET
  // /api/view.
  quality?: { trash?: TrashView; upgrading?: { you: Upgrading | null; friends: { id: FriendId; upgrading: Upgrading | null }[] } };
  // MediaPeer is a beta (feedback.ts IN_BETA): the page offers testers ways to start fresh. Added by GET /api/view.
  beta?: boolean;
  me: { name: string };
  server: { state: 'needs-server' } | { state: 'linked'; kind: ServerKind; url: string; sharedLibraryIds: string[] };
  // In the order they were connected. online is null until a sync has asked that friend; titles counts the titles
  // only that friend gives.
  friends: FriendView[];
  // The newest code made and not used yet.
  invite: { expiresAt: string } | null;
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
  // Titles in kept whose copy got better lately (quality.ts, betterCopies).
  better: (BetterCopy & { saved?: true })[];
  // The episodes of each show in kept that no copy is kept of, by show key, with what each is on your server
  // (episodes.ts): with kept, every episode of the show.
  otherEpisodes: Record<string, OtherEpisode[]>;
  // Copies that went back to streaming lately, newest first (Recently removed).
  removed: RemovedRow[];
  // Copies under way, all together and per show (by show key); null while nothing is copying.
  copyRun: { all: CopyRun; shows: Record<string, CopyRun> } | null;
  asks: Ask[];
  // The latest job of each kind the page or the command started (jobs.ts), and where the full sync under way is.
  jobs: Partial<Record<JobKind, Job>>;
  // The jobs that ended lately, so a failure is seen even when another press's job took its place in jobs.
  endedJobs: Job[];
  syncing: Progress | null;
};

// member: the friend is in this MediaPeer's group; the group card on Sharing shows them, not the Friends card.
// invited: in a group, a friend connected by code who hasn't joined it yet, and the invite they were sent (domain.ts).
export type FriendView = { id: FriendId; name: string; online: boolean | null; titles: TitleCounts; member?: boolean; invited?: GroupInvited };
export type TitleCounts = { movies: number; shows: number; episodes: number };

// Signed in, the node also says the port the friend calls it on, for the access rule the page offers.
export type TailscaleView = Exclude<TailscaleState, { state: 'running' }> | (Extract<TailscaleState, { state: 'running' }> & { port: number });

// Never the API key.
export type ArrState = { state: 'set-up' | 'not-set-up'; url?: string; version?: string; savesAt?: string };

export type Typical = { movieBytes?: number; episodeBytes?: number };
// 'limit': the most space copies may use; 'floor': the space always kept empty; 'unlimited-floor': that space, with no
// limit for copies set.
export type StoppedBy = 'limit' | 'floor' | 'unlimited-floor';

// Copies under way as one run (docs/screens.md): the copies that landed since the saver's queue was last
// empty, the one copying and the ones waiting their turn. bytes of total: total counts a typical size for each copy
// waiting (estimated), and is absent while a size can't be told. bytesPerSec: the copy under way's, when it is one of
// the run's.
export type CopyRun = { copies: number; landed: number; bytes: number; total?: number; estimated: boolean; bytesPerSec?: number };

// reasons is empty for a title you saved yourself. kind: what the copy is for, and goesWhen when MediaPeer removes it,
// in plain words. An episode also has its show's key (for the poster), its show ("Lost (2004)"), season and episode,
// to fold by show; a movie has none of them. A copy on its way back to streaming has no row. release: what Stream
// instead can do (docs/screens.md): 'managed' when Radarr or Sonarr has the copy, 'hearted' while a heart keeps
// it, else 'yes' (a copy only: copy.state 'none' has nothing to remove).
// uhd: a title with no copy that only friends' 4K copies have, with Save 4K copies off (ask1080.ts): 'asked' when
// your Radarr or Sonarr took the 1080p ask (note: its words), 'failed' when it could not (error), else 'streams'.
type Kept = { itemKey: string; title: string; reasons: Reason[]; kind: CopyKind; goesWhen: string; copy: KeptCopy; release: 'yes' | 'hearted' | 'managed'; uhd?: KeptUhd };
export type KeptUhd = { state: 'asked'; note: string } | { state: 'failed'; error: string } | { state: 'streams' };
// A copy under way has its bytes from the saver's memory while it runs, and a recent speed (CopyProgress).
export type KeptCopy = Exclude<SaveStatus, { state: 'removing' | 'copying' }> | (Extract<SaveStatus, { state: 'copying' }> & { bytesPerSec?: number }) | { state: 'none' };
type KeptEpisode = { showKey: string; show: string; season: number; episode: number };
export type KeptRow = Kept & (KeptEpisode | { [K in keyof KeptEpisode]?: never });

// A copy that went back to streaming in the last REMOVED_DAYS (docs/screens.md): what let it go, when,
// and the friends it streams from now (none until the next sync puts its pointer back). A title kept again has no row.
// An episode also has its show, season and episode, as a kept one does.
export type RemovedRow = { itemKey: string; title: string; why: RemovedWhy; removedAt: string; from: FriendId[] } & (KeptEpisode | { [K in keyof KeptEpisode]?: never });

// Every friend's titles you lack, in one list as your media server shows them. from: the friends that have a title, in
// the order they were connected; a show is from each friend that has any of its episodes.
export type FriendLibrary = { friends: { id: FriendId; name: string }[]; movies: LibMovie[]; shows: LibShow[] };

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
  from: FriendId[];
  // A copy of reduced quality, the best the group has (quality.ts): tagged "Lower quality, upgrade on the way".
  lowerQuality?: true;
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
  from: FriendId[];
  // Some of its episodes are copies of reduced quality: tagged the same.
  lowerQuality?: true;
};

type Stored = Pick<State, 'setup' | 'friends' | 'invites' | 'lastSync' | 'writeMode' | 'dryRun' | 'saveSettings' | 'protectSettings' | 'protectedTitles' | 'betterCopies' | 'asked1080'>;
// own: your server's catalog at the last sync. copies: what the saver is doing, from its memory. removed: the copies
// gone back to streaming lately (store.removed). fills: what Sonarr was asked about missing episodes (store.fills).
// waiting: friends whose failure to answer is no problem, as a friend connected by code is while this MediaPeer is in a
// group they haven't joined.
export type ViewSource = Stored & { name: string; waiting?: FriendId[]; own?: Catalog; removed?: Removed[]; fills?: Fill[]; played?: string[]; saves: SaveRecord[]; asks: Ask[]; folders: FolderStatus; folderSet: boolean; disk?: Disk; arr: ArrSettings; access: Access; tailscale: TailscaleView; jobs?: View['jobs']; endedJobs?: Job[]; syncing?: Progress | null; copies?: SaverReport };

export function buildView(src: ViewSource): View {
  const { setup, lastSync, writeMode, dryRun } = src;
  const shown = shownPointers(dryRun, writeMode);
  const usedBytes = src.saves.reduce((sum, r) => sum + (r.status.state === 'saved' || r.status.state === 'removing' ? r.status.bytes : 0), 0);
  const typical = typicalSizes(shown, src.saves);
  const copies = src.copies ?? { landed: [] };
  const kept = only4k(keptRows(src.protectedTitles, src.saves, src.friends.map((f) => f.name), copies), src);
  const episodes = episodeSources(dryRun, writeMode, src.own);
  const removed = removedRows(src.removed ?? [], kept, streamsFrom(episodes));
  const friends = friendViews(src.friends, lastSync, shown);
  const invite = src.invites.reduce<{ expiresAt: string } | null>((newest, i) => (!newest || i.expiresAt > newest.expiresAt ? { expiresAt: i.expiresAt } : newest), null);
  return {
    me: { name: src.name },
    server: setup.state === 'linked' ? { state: 'linked', kind: setup.kind, url: setup.url, sharedLibraryIds: setup.sharedLibraryIds } : { state: 'needs-server' },
    friends,
    invite,
    lastSync: lastSync ? { at: lastSync.at, ok: problems(lastSync, src.waiting).length === 0, problems: problems(lastSync, src.waiting) } : null,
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
    otherEpisodes: otherEpisodes(episodesOf(kept), episodes, episodesOf(removed), src.fills, new Set(src.played)),
    removed,
    better: betterRows(src.betterCopies ?? [], kept),
    copyRun: copyRun(kept, copies.landed, typical),
    asks: src.asks.filter((a) => a.state === 'open' || a.state === 'failed').sort((a, b) => b.askedAt.localeCompare(a.askedAt)),
    jobs: src.jobs ?? {},
    endedJobs: src.endedJobs ?? [],
    syncing: src.syncing ?? null,
  };
}

export const arrState = (server: ArrServer | undefined): ArrState =>
  server ? { state: 'set-up', url: server.url, ...(server.version && { version: server.version }), ...(server.savesAt && { savesAt: server.savesAt }) } : { state: 'not-set-up' };

// null until a sync has asked the friend: one from before they were connected did not.
export const friendOnline = (r: SyncResult | undefined, id: FriendId): boolean | null => r?.friends[id]?.ok ?? null;

// Each friend as the page and GET /api/friends show them, with the titles only they give of those shown.
export function friendViews(friends: Friend[], lastSync: SyncResult | undefined, shown: PointerPlan[]): FriendView[] {
  const only = (id: FriendId) => titleCounts(shown.filter((p) => p.sources.length === 1 && p.sources[0]!.friend === id));
  return friends.map((f) => ({ id: f.id, name: f.name, online: friendOnline(lastSync, f.id), titles: only(f.id), member: f.member !== undefined, ...(!f.member && f.invited && { invited: f.invited }) }));
}

// Plain sentences for what went wrong. Not linked and not paired are states the page shows elsewhere, not problems;
// nor is a friend in waiting not answering.
export function problems(r: SyncResult, waiting: FriendId[] = []): string[] {
  const out: string[] = [];
  if (!r.own.ok && r.own.error !== NOT_LINKED) out.push(r.own.error);
  for (const [id, answer] of Object.entries(r.friends)) if (!answer.ok && !waiting.includes(id as FriendId)) out.push(answer.error);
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

// Protected titles and saved copies, newest copy first; protected titles with no copy last, by title. friends: the
// friends' names, for a copy kept because none of them has the title any more. copies: the copy under way's bytes and
// speed, from the saver's memory: the record has them only as of its last checkpoint.
export function keptRows(protectedTitles: Stored['protectedTitles'], saves: SaveRecord[], friends: string[], copies: SaverReport = { landed: [] }): KeptRow[] {
  const lost = lostBy(friends);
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
      const copy = copyOf(record?.status, copies.copying?.itemKey === itemKey ? copies.copying : undefined);
      const release = copy.state === 'handed-over' ? 'managed' : reasons.includes('hearted') || kind === 'hearted' ? 'hearted' : 'yes';
      const row = { itemKey, title, reasons, kind, goesWhen: goesWhen(kind, reasons, record?.keptBecause, lost), copy, release } as const;
      return itemKey.startsWith('episode:') ? { ...row, ...episodeOf(itemKey, title) } : row;
    });
}

// The kept titles with no copy that only friends' 4K copies have, with Save 4K copies off: what was asked of your
// Radarr or Sonarr for them (ask1080.ts), else that they stream only.
function only4k(rows: KeptRow[], src: Stored): KeptRow[] {
  if (src.saveSettings.save4k) return rows;
  const asked = new Map((src.asked1080 ?? []).map((a) => [a.itemKey, a]));
  return rows.map((r) => {
    if (r.copy.state !== 'none' || !uhdOnly(src.dryRun, r.itemKey)) return r;
    const a = asked.get(r.itemKey);
    const uhd: KeptUhd = !a ? { state: 'streams' } : a.state === 'asked' ? { state: 'asked', note: a.note } : { state: 'failed', error: a.error };
    return { ...r, uhd };
  });
}

export const episodesOf = <T extends { showKey?: string }>(rows: T[]) => rows.filter((r): r is T & { showKey: string } => r.showKey !== undefined);

// Home's Better copy now: the titles that got a better copy lately that you have hearted, are watching or saved (in
// Kept safe), newest first. saved: your own copy is the earlier one.
export function betterRows(better: readonly BetterCopy[], kept: KeptRow[]): View['better'] {
  const rows = new Map(kept.map((r) => [r.itemKey, r]));
  return better
    .filter((b) => rows.has(b.itemKey))
    .map((b) => ({ ...b, ...(['saved', 'handed-over'].includes(rows.get(b.itemKey)!.copy.state) && { saved: true as const }) }))
    .sort((a, b) => b.at.localeCompare(a.at));
}

// The copies gone back to streaming lately, newest first, but those kept again. from: the friends each streams from now.
export function removedRows(removed: Removed[], kept: KeptRow[], from: (itemKey: string) => FriendId[]): RemovedRow[] {
  const keptKeys = new Set(kept.map((r) => r.itemKey));
  return removed
    .filter((r) => !keptKeys.has(r.itemKey))
    .sort((a, b) => b.removedAt.localeCompare(a.removedAt) || a.itemKey.localeCompare(b.itemKey))
    .map(({ itemKey, relPath, why, removedAt }): RemovedRow => {
      const title = titleOf(relPath);
      const row = { itemKey, title, why, removedAt, from: from(itemKey) };
      return itemKey.startsWith('episode:') ? { ...row, ...episodeOf(itemKey, title) } : row;
    });
}

// A copy as Kept safe shows it: one on its way out is none; one under way has the saver's bytes and speed (now).
function copyOf(status: SaveStatus | undefined, now: CopyProgress | undefined): KeptCopy {
  if (!status || status.state === 'removing') return { state: 'none' };
  if (status.state !== 'copying' || !now) return status;
  const total = now.total ?? status.total;
  return { state: 'copying', bytes: now.bytes, ...(total !== undefined && { total }), ...(now.bytesPerSec !== undefined && { bytesPerSec: now.bytesPerSec }) };
}

// Copies under way as one run, all together and per show: what landed since the saver's queue was last empty, the copy
// copying, and the copies queued. A copy waiting counts the typical size of its kind, or else the size of the copy
// under way when it is of that kind. null while nothing copies and nothing landed this run.
export function copyRun(kept: KeptRow[], landed: SaverReport['landed'], typical: Typical): View['copyRun'] {
  const copying = kept.find((r) => r.copy.state === 'copying');
  const now = copying?.copy.state === 'copying' ? copying.copy : undefined;
  if (!now && landed.length === 0) return null;
  const queued = kept.filter((r) => r.copy.state === 'queued');
  const movie = (key: string) => key.startsWith('movie:');
  const estimate = (key: string) => (movie(key) ? typical.movieBytes : typical.episodeBytes) ?? (copying && movie(copying.itemKey) === movie(key) ? now?.total : undefined);
  const runOf = (show?: string): CopyRun | undefined => {
    const ours = (key: string) => show === undefined || (!movie(key) && showKeyOf(key) === show);
    const done = landed.filter((l) => ours(l.itemKey));
    const current = copying && ours(copying.itemKey) ? now : undefined;
    if (!current && done.length === 0) return undefined;
    const waiting = queued.filter((r) => ours(r.itemKey)).map((r) => estimate(r.itemKey));
    const doneBytes = done.reduce((sum, l) => sum + l.bytes, 0);
    const sized = (current === undefined || current.total !== undefined) && waiting.every((b) => b !== undefined);
    const total = sized ? doneBytes + (current?.total ?? 0) + waiting.reduce<number>((sum, b) => sum + b!, 0) : undefined;
    return {
      copies: done.length + (current ? 1 : 0) + waiting.length,
      landed: done.length,
      bytes: doneBytes + (current?.bytes ?? 0),
      ...(total !== undefined && { total }),
      estimated: waiting.length > 0,
      ...(current?.bytesPerSec !== undefined && { bytesPerSec: current.bytesPerSec }),
    };
  };
  const shows = new Set([...landed.map((l) => l.itemKey), ...(copying ? [copying.itemKey] : [])].filter((key) => !movie(key)).map(showKeyOf));
  return { all: runOf()!, shows: Object.fromEntries([...shows].map((show) => [show, runOf(show)!])) };
}

// A copy is kept for good once no friend has its title: the one friend by name, or all of them.
function lostBy(friends: string[]): string {
  const [one, ...more] = friends;
  if (!one) return 'your friend no longer has it';
  return more.length ? 'your friends no longer have it' : `${one.charAt(0).toUpperCase()}${one.slice(1)} no longer has it`;
}

// When MediaPeer removes a copy, in the page's words. lost: who no longer has the title, for a copy kept because of it.
export function goesWhen(kind: CopyKind, reasons: Reason[], keptBecause: KeptBecause | undefined, lost: string): string {
  if (kind === 'watching') return 'Removed after you finish it, or after 30 days without playing';
  if (kind === 'hearted') return reasons.includes('watching') ? 'Removed when you un-heart it and finish it' : 'Removed when you un-heart it';
  if (keptBecause === 'friend-lost') return `Yours to keep: ${lost}`;
  if (keptBecause === 'file-changed') return 'Yours to keep: its file was changed outside MediaPeer';
  return 'Yours to keep';
}

// The page asks for its view every few seconds, and a friend's library can be 20,000 pointers: counted in one pass.
function titleCounts(shown: PointerPlan[]): TitleCounts {
  const shows = new Set<string>();
  let movies = 0;
  for (const p of shown) {
    if (p.item.kind === 'movie') movies++;
    else shows.add(showKeyOf(p.itemKey));
  }
  return { movies, shows: shows.size, episodes: shown.length - movies };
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

// friends and catalogs: each friend and their latest catalog, in the friends' order; a show's details are the first
// friend's that has it.
export function buildLibrary(friends: Pick<Friend, 'id' | 'name'>[], pointers: PointerPlan[], catalogs: Catalog[], saves: SaveRecord[]): FriendLibrary {
  // A copy on its way back to streaming shows as none: the title streams from the friend again.
  const copies = new Map(saves.flatMap((r) => (r.status.state === 'removing' ? [] : [[r.itemKey, r.status.state] as const])));
  const details = new Map<string, Show>();
  for (const show of catalogs.flatMap((c) => c.shows ?? [])) for (const key of showKeys(show)) if (!details.has(key)) details.set(key, show);
  const movies: LibMovie[] = [];
  const shows = new Map<string, { title: string; year?: number; added: string; seasons: Map<number, number>; saved: number; from: Set<FriendId>; lower?: true }>();
  // A pointer's sources are in the friends' order already; a show gathers its episodes' and is put in that order.
  const order = new Map(friends.map((f, i) => [f.id, i]));
  const inOrder = (ids: Iterable<FriendId>) => [...ids].sort((a, b) => (order.get(a) ?? Infinity) - (order.get(b) ?? Infinity));
  for (const { itemKey, item, sources } of pointers) {
    if (item.kind === 'movie') {
      movies.push({ key: itemKey, title: item.title, ...(item.year !== undefined && { year: item.year }), added: item.dateAdded, ...movieDetails(item), copy: copies.get(itemKey) ?? 'none', from: sources.map((s) => s.friend), ...(item.lowerQuality && { lowerQuality: true as const }) });
      continue;
    }
    const key = showKeyOf(itemKey);
    const show = shows.get(key) ?? { title: item.series.title, year: item.series.year, added: item.dateAdded, seasons: new Map<number, number>(), saved: 0, from: new Set<FriendId>(), lower: undefined as true | undefined };
    show.added = item.dateAdded > show.added ? item.dateAdded : show.added;
    show.seasons.set(item.season, (show.seasons.get(item.season) ?? 0) + 1);
    if (copies.has(itemKey)) show.saved++;
    if (item.lowerQuality) show.lower = true;
    for (const s of sources) show.from.add(s.friend);
    shows.set(key, show);
  }
  return {
    friends: friends.map(({ id, name }) => ({ id, name })),
    movies,
    shows: [...shows].map(([key, s]) => ({
      key,
      title: s.title,
      ...(s.year !== undefined && { year: s.year }),
      added: s.added,
      seasons: [...s.seasons].sort(([a], [b]) => a - b).map(([season, episodes]) => ({ season, episodes })),
      ...showDetails(details.get(key)),
      savedEpisodes: s.saved,
      from: inOrder(s.from),
      ...(s.lower && { lowerQuality: true as const }),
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
