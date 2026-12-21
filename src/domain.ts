import type { Upgrading } from './upgrading.ts';

export type ServerKind = 'emby' | 'jellyfin';
export const KIND_NAME: Record<ServerKind, string> = { emby: 'Emby', jellyfin: 'Jellyfin' };

export type MovieIds = { tmdb?: string; imdb?: string };
export type SeriesIds = { tvdb?: string; tmdb?: string; imdb?: string };

const ID_SHAPE = { tmdb: /^\d{1,12}$/, tvdb: /^\d{1,12}$/, imdb: /^tt\d{1,12}$/ };

export const isId = (type: keyof typeof ID_SHAPE, value: string): boolean => ID_SHAPE[type].test(value);

export function pickIds<K extends keyof typeof ID_SHAPE>(raw: Partial<Record<string, unknown>>, types: K[]): { [P in K]?: string } {
  const ids: { [P in K]?: string } = {};
  for (const type of types) {
    const value = raw[type];
    if (typeof value === 'string' && ID_SHAPE[type].test(value)) ids[type] = value;
  }
  return ids;
}

const CONTAINER = /^[a-z0-9]{2,5}$/;

// A media file's extension, lowercase: what a saved copy of it is named with. A .strm is a link, not media.
export function containerOf(path: string | undefined): string | undefined {
  const ext = /\.([^./\\]+)$/.exec(path ?? '')?.[1]?.toLowerCase();
  return ext !== undefined && CONTAINER.test(ext) && ext !== 'strm' ? ext : undefined;
}

export const isContainer = (v: unknown): v is string => typeof v === 'string' && v === containerOf(`.${v}`);

// A JSON object: not null, not an array.
export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// What the friend's library screen filters and sorts by: rating is the community rating (0 to 10), officialRating
// the age rating, such as "PG-13" or "TV-MA".
export type Details = { genres?: string[]; rating?: number; officialRating?: string };

// What a copy's file is, for its Lower quality tag (quality.ts). release: the file's name without its extension, which
// often still is the release name, such as "Heat.1995.1080p.BluRay.x264-GROUP". width and height: the picture's, in
// pixels. codec: the video's, as the server names it, such as hevc, h264 or av1. hdr: HDR or Dolby Vision.
// videoKbps: the video's bit rate. minutes: the running time. released: the day the title came out (a movie's
// release, an episode's air date), YYYY-MM-DD. Each is absent when the server did not say.
export type Quality = { release?: string; width?: number; height?: number; codec?: string; hdr?: boolean; videoKbps?: number; minutes?: number; released?: string };

// quality: what the file is (above). lowerQuality: a copy of reduced quality, tagged "Lower quality, upgrade on the
// way" (quality.ts).
export type CopyFacts = { sizeBytes?: number; container?: string; quality?: Quality; lowerQuality?: true };

export type Movie = Details & CopyFacts & {
  kind: 'movie';
  itemId: string;
  title: string;
  year?: number;
  ids: MovieIds;
  dateAdded: string;
  isDisc: boolean;
};

export type Series = { title: string; year?: number; ids: SeriesIds };

// A show's details, once per catalog rather than on each of its episodes. itemId is the series item, for its poster.
export type Show = Series & Details & { itemId: string };

export type Episode = CopyFacts & {
  kind: 'episode';
  itemId: string;
  series: Series;
  season: number;
  episode: number;
  episodeEnd?: number;
  title?: string;
  dateAdded: string;
  isDisc: boolean;
};

export type Item = Movie | Episode;

export type ServerInfo = { kind: ServerKind; name: string; version: string };

// shows: the series of the episodes. Absent from a catalog read before step 4. upgrading: whether the owner's Radarr
// and Sonarr keep upgrading (upgrading.ts), absent before 0.5.0-beta.18 and before the first read.
export type Catalog = {
  server: ServerInfo;
  takenAt: string;
  movies: Movie[];
  episodes: Episode[];
  shows?: Show[];
  upgrading?: Upgrading;
};

// A friend that has a pointer's title, with the item key that friend's server knows it by: two servers can know one
// movie by different ids, such as one by TMDb and one by IMDb only. uhd: that friend's copy is 4K (2160p,
// quality.ts isUhd), which streams but is saved only with save4k on.
export type Source = { friend: FriendId; key: string; uhd?: true };

// sources: every friend that has the title, in the order they were connected. item is the first one's.
export type PointerPlan = { relPath: string; itemKey: string; playUrl: string; mtime: string; item: Item; sources: Source[] };

export type PointerRecord = { relPath: string; itemKey: string; playUrl: string; mtime: string; writtenAt: string };

// Libraries waiting for a scan, by id. 'folder-added' outranks 'files-changed': Jellyfin needs a whole-server scan for it.
export type ScanDue = Record<string, 'folder-added' | 'files-changed'>;

export type WriteMode = { state: 'dry-run' } | { state: 'writing'; movieLibraryId: string; tvLibraryId: string; onlyKeys?: string[] };

// Where the media server sees MediaPeer's media share (folders.ts): not checked yet, with why the last check failed;
// found, as the folder the server reaches the share at; or not seen, with the folders the server's libraries use and
// the folders it was asked to look in, longest first.
export type FolderCheck = { state: 'unchecked'; error?: string } | { state: 'found'; rootOnServer: string } | { state: 'not-seen'; libraryPaths: string[]; tried: string[] };

export const SKIP_REASONS = ['owned', 'duplicate', 'disc-image', 'no-provider-id', 'special-season'] as const;
export type SkipReason = (typeof SKIP_REASONS)[number];
export type Skip = { item: Item; reason: SkipReason };

export type DryRun = {
  pointers: PointerPlan[];
  skipped: Skip[];
  counts: { movies: number; episodes: number; skipped: Record<SkipReason, number> };
};

export type Library = { id: string; name: string; collectionType?: string; accessId: string };

export type UserPolicy = {
  hidden: boolean;
  admin: boolean;
  disabled: boolean;
  deletion: boolean;
  allFolders: boolean;
  folderAccessIds: string[];
  playback: boolean;
  liveTv: boolean;
  downloading: boolean;
  preferenceEditing: boolean;
  remoteAccess: boolean;
};

// lastUsed: when the user last signed in or did anything; none if never.
export type ServerUser = { id: string; name: string; policy: UserPolicy; lastUsed?: string };

export type ServiceUser = { id: string; name: string; password?: string; token: string };

export type Setup =
  | { state: 'needs-server' }
  | { state: 'linked'; kind: ServerKind; url: string; serviceUser: ServiceUser; sharedLibraryIds: string[]; apiKey?: string };

// A friend this MediaPeer is connected with (docs/several-friends.md). id: 8 lowercase hex characters, made at pairing.
// outboundToken: what this MediaPeer shows the friend's; inboundTokenHash: the hash of the token the friend shows.
// member: the friend's member id when they are in this MediaPeer's group (group.ts): the group then keeps the friend's
// name and address, and takes the friend away when they leave or are removed.
export type FriendId = string & { readonly brand: 'FriendId' };
export type MemberId = string & { readonly brand: 'MemberId' };
// invited: this MediaPeer's invite to a friend connected by code, to join its group, while they are not in it yet
// (groupRun.ts).
export type Friend = { id: FriendId; name: string; url: string; outboundToken: string; inboundTokenHash: string; pairedAt: string; member?: MemberId; invited?: GroupInvited };

// An invite to a friend connected by code: an offer their MediaPeer took over the link you had, or a code made for them
// to text, each working until expiresAt; or an offer their MediaPeer did not take (off, or too old to know groups).
export type GroupInvited = { sent: 'offer' | 'code'; expiresAt: string } | { sent: 'failed'; at: string };

const FRIEND_ID = /^[0-9a-f]{8}$/;
export const parseFriendId = (v: unknown): FriendId | undefined => (typeof v === 'string' && FRIEND_ID.test(v) ? (v as FriendId) : undefined);

// A code made and not used yet: the hash of its secret, and when it stops working.
export type Invite = { secretHash: string; expiresAt: string };

export type Outcome = { ok: true } | { ok: false; error: string };

export type PointerOutcome =
  | { ok: true; written: number; rewritten: number; removed: number; refused: { relPath: string; reason: string }[]; scanned: boolean }
  | { ok: false; error: string };

export type Reason = 'hearted' | 'watching';

// Whose hearts and watching count: userIds undefined means the server's administrators, minus MediaPeer's service user.
export type ProtectSettings = { hearted: boolean; watching: boolean; userIds?: string[] };

// When something you care about is leaving: 'save' copies it ahead, while enabled ("Copy right away") is on; 'ask'
// copies nothing ahead. Either way a protected title that leaves with no copy of yours gets an Ask.
// limitBytes null is Unlimited; the free-space floor (a share of the disk) holds either way.
// handoff: a saved copy goes to Radarr or Sonarr, when that one is set up. fillGaps: MediaPeer asks Sonarr by itself
// for an episode no server has, of a show someone hearts or is watching (docs/screens.md). save4k: "Save 4K copies to
// my box" (owner, 2026-12-21), off unless turned on: off, MediaPeer never saves a 2160p file; 4K streams either way.
export type SaveSettings = { enabled: boolean; mode: 'save' | 'ask'; limitBytes: number | null; freeFloor: number; handoff: boolean; fillGaps: boolean; save4k: boolean };

// mtimeMs: the file's modified time when MediaPeer wrote it, to tell later that it is still that file. Absent on a
// copy saved before 2026-12-12 until a sync finds its file at the recorded size.
export type SaveStatus =
  | { state: 'queued' }
  | { state: 'copying'; bytes: number; total?: number }
  | { state: 'waiting-space'; need: number; why: string }
  | { state: 'failed'; error: string; attempts: number; retryAt: string }
  | { state: 'saved'; bytes: number; savedAt: string; mtimeMs?: number; handoff?: HandoffNote }
  // Going back to streaming from the friend: the pointer is put back, the users' data kept, then the file deleted.
  // It lasts until the next sync, or longer only when a step could not run yet. why: what let it go, for Recently
  // removed; absent on one an earlier version marked.
  | { state: 'removing'; bytes: number; savedAt: string; mtimeMs: number; why?: RemovedWhy }
  // Radarr or Sonarr took the file into the user's own folder; path is where it is now, as they see it.
  | { state: 'handed-over'; bytes: number; savedAt: string; handedAt: string; arr: 'Radarr' | 'Sonarr'; path: string };

// Why a saved copy is still in MediaPeer's folder: Radarr or Sonarr already had a file for it (for good), or the
// hand-over failed and is tried again at retryAt.
export type HandoffNote = { state: 'kept'; why: string } | { state: 'failed'; error: string; attempts: number; retryAt: string };

// What a saved copy is for (docs/screens.md): kept for good, kept while hearted, or kept until watched.
export type CopyKind = 'forever' | 'hearted' | 'watching';

// Why a copy MediaPeer would have removed is kept for good instead: the friend no longer had the title, or the file
// was not the one MediaPeer wrote (changed, replaced, or a link).
export type KeptBecause = 'friend-lost' | 'file-changed';

// relPath is under the save root, with the friend file's real extension. by 'manual': you saved it, so it is kept
// for good, as is one with keptBecause. reasons: what keeps a protected copy now. copyKind(record) is its kind.
// partFrom: the friend a part file of the copy came from. It resumes only from them: another friend's file differs.
export type SaveRecord = { itemKey: string; relPath: string; reasons: Reason[]; by: 'protected' | 'manual'; keptBecause?: KeptBecause; createdAt: string; status: SaveStatus; partFrom?: FriendId };

// A pointer someone in the house cares about. relPath is the pointer's.
export type ProtectedTitle = { itemKey: string; relPath: string; reasons: Reason[] };

// Why a copy went back to streaming (docs/screens.md): it was played (watched), nobody played it for
// WATCHING_DAYS (unplayed), it was let go with Stream instead, or its heart was taken away (unhearted).
export type RemovedWhy = 'watched' | 'unplayed' | 'stream-instead' | 'unhearted';

// A copy that went back to streaming, for Kept safe's Recently removed: kept REMOVED_DAYS, the latest one of each title.
export type Removed = { itemKey: string; relPath: string; why: RemovedWhy; removedAt: string };
export const REMOVED_DAYS = 30;

// An episode no server has, of a show on Kept safe, that MediaPeer asked Sonarr to find (docs/screens.md, round
// 7): by Fill with Sonarr, or by itself with fillGaps on. asked: Sonarr took it, in its words; failed: why it could not.
// One per episode; it goes once the episode is no longer missing, or after FILL_DAYS, when it may be asked again.
export type FillAnswer = { askedAt: string } & ({ state: 'asked'; note: string } | { state: 'failed'; error: string });
export type Fill = { itemKey: string } & FillAnswer;
export const FILL_DAYS = 7;

// A title someone is watching that only friends' 4K copies have, with save4k off (owner, 2026-12-21): MediaPeer asked
// the member's own Radarr or Sonarr for it in 1080p (arr.ts, ask1080p), and Kept safe says "1080p on the way". Same
// answer as a fill; it goes once the title is no longer such a title, or after FILL_DAYS, when it may be asked again.
export type Asked1080 = { itemKey: string } & FillAnswer;

// A copy let go with Stream instead (docs/screens.md): its title is not copied again for watching until someone
// hearts it or plays it past position, the furthest any counted user had got (ticks), as it was then.
export type Release = { itemKey: string; releasedAt: string; position: number };

// "Get it back?" for a title someone here cared about that the friend no longer has, with no copy of yours.
// Unanswered for ASK_DAYS, it expires and nothing happens. A yes asks Radarr or Sonarr to download it.
export type AskState =
  | { state: 'open' }
  | { state: 'no'; answeredAt: string }
  | { state: 'yes'; answeredAt: string }
  | { state: 'done'; answeredAt: string; doneAt: string; note: string }
  | { state: 'failed'; answeredAt: string; error: string }
  | { state: 'expired'; expiredAt: string };

// title is the pointer's name, such as "Up (2009)" or "Lost (2004) - S01E01"; sizeBytes is the friend's file, when known.
export type Ask = { itemKey: string; title: string; reasons: Reason[]; askedAt: string; sizeBytes?: number } & AskState;

export type ProtectOutcome = { ok: true; protected: number; queued: number; dropped: number } | { ok: false; error: string };

// One user's heart, played state and position on one item, as Emby and Jellyfin keep them.
export type UserData = { favorite: boolean; played: boolean; playCount: number; positionTicks: number; lastPlayed?: string };

// What the users had on an item MediaPeer is about to make go (a pointer, a saved copy handed to Radarr or Sonarr,
// or one going back to streaming), kept until it is written onto the item that holds the same title now. exact: taken
// from a copy going back to streaming, for every user. Its pointer may come back as the very item it was before,
// with that item's old heart and position (Jellyfin 12.4 makes an item's id from its path), so the heart is written
// as it is on the copy, on or off, and a resume position the copy does not have is cleared.
export type Carry = { itemKey: string; fromItemId: string; users: { userId: string; data: UserData }[]; takenAt: string; exact?: true };

export type CarryOutcome = { ok: true; taken: number; carried: number; waiting: number } | { ok: false; error: string };

export type HandoffOutcome = { handed: number; kept: number; failed: number };

// Copies going back to streaming: removed this sync, and still waiting for a sync that can (the friend answering,
// the pointer written, the users' data read).
export type OffloadOutcome = { removed: number; waiting: number };

// Missing episodes a full sync asked Sonarr for by itself (fills.ts): how many it took, and how many it could not.
export type FillOutcome = { asked: number; failed: number };

// What a sync decided about copies already made: due to go (marked removing), and kept for good from now on.
export type KeepOutcome = { removing: number; forever: number };

// tookMs: how long the sync took. friends: each friend's answer, by id; friend: the first friend's, or why there is
// none (0.5.0-beta.8 reads only friend, so going back to it still shows the first friend's).
export type SyncResult = {
  at: string;
  tookMs?: number;
  own: Outcome;
  friends: Record<FriendId, Outcome>;
  friend: Outcome;
  asked?: number;
  carry?: CarryOutcome;
  handoff?: HandoffOutcome;
  pointers?: PointerOutcome;
  offload?: OffloadOutcome;
  protect?: ProtectOutcome;
  keep?: KeepOutcome;
  fill?: FillOutcome;
};
