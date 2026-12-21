// A stand-in admin listener for the web page: serves web/ and canned GET /api/view answers, one per state, under
// /<state>/ (so the page's relative URLs pick the state), and fakes every POST the page makes. The login is Sam with
// password "correct horse"; /first-visit/ starts with no login and /logged-out/ with no session.
// Run: node test/web/fixture.ts [port]   then open http://127.0.0.1:<port>/<state>/#home
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRecord } from '../../src/domain.ts';
import type { Ask, CopyKind, FriendId, GroupInvited, Reason, SaveSettings } from '../../src/domain.ts';
import type { DuplicatesReport, DuplicateTitle, Holder } from '../../src/duplicates.ts';
import { linkProblem } from '../../src/link.ts';
import type { FriendLink } from '../../src/link.ts';
import { detailsText, FEEDBACK_REPO, scrub } from '../../src/feedback.ts';
import type { Job, JobKind, Progress } from '../../src/jobs.ts';
import { copyRun } from '../../src/view.ts';
import { blockFor, gapsOf } from '../../src/trashMatch.ts';
import type { OtherEpisode } from '../../src/episodes.ts';
import type { GroupView, OfferView } from '../../src/groupRun.ts';
import type { MemberId } from '../../src/domain.ts';
import type { ArrState, FriendLibrary, FriendView, KeptRow, LibMovie, LibShow, RemovedRow, View } from '../../src/view.ts';

const WEB = fileURLToPath(new URL('../../web/', import.meta.url));
const NOW = Date.parse('2026-12-11T18:00:00Z');
const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();
const GB = 1e9;

export const FRIEND = 'Alex';
// The friends in the several-friends states: Alex first, then Riley.
export const ALEX = { id: 'a1e0a1e0' as FriendId, name: FRIEND };
export const RILEY = { id: 'b2f0b2f0' as FriendId, name: 'Riley' };
export const LIBRARIES = [
  { id: 'lib-movies', name: 'Movies', collectionType: 'movies' },
  { id: 'lib-kids', name: 'Kids Movies', collectionType: 'movies' },
  { id: 'lib-shows', name: 'Shows', collectionType: 'tvshows' },
  { id: 'lib-docs', name: 'Documentaries', collectionType: 'tvshows' },
];
const SETUP_LIBRARIES = [...LIBRARIES, { id: 'lib-music', name: 'Music', collectionType: 'music' }];
const USERS = [
  { id: 'a1', name: 'Sam', admin: true },
  { id: 'b2', name: 'Riley', admin: false },
  { id: 'c3', name: 'Jordan', admin: false },
  { id: 'd4', name: 'Kids', admin: false },
];

// ---------- a big made-up library, the same every run

function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ADJ = ['Silent', 'Last', 'Hidden', 'Golden', 'Broken', 'Midnight', 'Northern', 'Lost', 'Electric', 'Quiet', 'Burning', 'Paper', 'Velvet', 'Iron', 'Crimson', 'Distant', 'Wild', 'Little', 'Second', 'Hollow'];
const NOUN = ['Harbor', 'Garden', 'Signal', 'Road', 'Summer', 'Kingdom', 'Letters', 'Orchard', 'River', 'Machine', 'Island', 'Winter', 'Station', 'Promise', 'Echo', 'Lantern', 'Frontier', 'Engine', 'Tide', 'Canyon'];
const GENRES = ['Action', 'Adventure', 'Animation', 'Comedy', 'Crime', 'Documentary', 'Drama', 'Family', 'Fantasy', 'Horror', 'Mystery', 'Romance', 'Science Fiction', 'Thriller', 'War'];
const AGES = ['G', 'PG', 'PG-13', 'R', 'NR', 'TV-Y', 'TV-PG', 'TV-14', 'TV-MA'];

function titles(rnd: () => number, n: number, extra: string[]) {
  const seen = new Set<string>();
  const out: string[] = [...extra];
  while (out.length < n) {
    const t = rnd() < 0.5 ? `The ${ADJ[Math.floor(rnd() * ADJ.length)]} ${NOUN[Math.floor(rnd() * NOUN.length)]}` : `${ADJ[Math.floor(rnd() * ADJ.length)]} ${NOUN[Math.floor(rnd() * NOUN.length)]}`;
    const name = seen.has(t) ? `${t} ${Math.floor(rnd() * 9) + 2}` : t;
    if (!seen.has(name)) out.push(name);
    seen.add(name);
  }
  return out;
}

const details = (rnd: () => number) => ({
  genres: [...new Set([GENRES[Math.floor(rnd() * GENRES.length)]!, GENRES[Math.floor(rnd() * GENRES.length)]!])],
  rating: Math.round((3 + rnd() * 6) * 10) / 10,
  officialRating: AGES[Math.floor(rnd() * AGES.length)]!,
});

// With two friends, every fifth title is both's and every third of the rest only the second's.
export function makeLibrary(movies = 1008, shows = 273, friends = [ALEX]): FriendLibrary {
  const rnd = random(42);
  const from = (i: number) => (friends.length < 2 ? friends.map((f) => f.id) : i % 5 === 0 ? [friends[0]!.id, friends[1]!.id] : i % 3 === 0 ? [friends[1]!.id] : [friends[0]!.id]);
  const movieList: LibMovie[] = titles(rnd, movies, ['Amélie Returns', 'Zoë and the Kraken']).map((title, i) => ({
    key: `movie:tmdb:${100000 + i}`,
    title,
    year: 1950 + Math.floor(rnd() * 77),
    added: at(i * 97 + Math.floor(rnd() * 60)),
    sizeBytes: Math.round((0.6 + rnd() * 12) * GB),
    ...details(rnd),
    copy: i === 3 ? 'saved' : i === 5 ? 'copying' : 'none',
    from: from(i),
  }));
  const showList: LibShow[] = titles(random(7), shows, []).map((title, i) => {
    const seasons = Array.from({ length: 1 + Math.floor(rnd() * 6) }, (_, n) => ({ season: n + 1, episodes: 6 + Math.floor(rnd() * 16) }));
    return { key: `show:tvdb:${300000 + i}`, title, year: 1990 + Math.floor(rnd() * 37), added: at(i * 211), seasons, ...details(rnd), savedEpisodes: i === 2 ? 4 : 0, from: from(i) };
  });
  return { friends, movies: movieList, shows: showList };
}

// ---------- the states

type Saving = View['saving'];
export const RADARR: ArrState = { state: 'set-up', url: 'http://radarr:7878', version: '5.14.0' };
export const NOT_SET_UP: ArrState = { state: 'not-set-up' };
export const SONARR: ArrState = { state: 'set-up', url: 'http://sonarr:8989', version: '4.0.10' };

export const GOES: Record<CopyKind, string> = { forever: 'Yours to keep', hearted: 'Removed when you un-heart it', watching: 'Removed after you finish it, or after 30 days without playing' };
const kindOf = (reasons: Reason[]): CopyKind => (reasons.includes('hearted') ? 'hearted' : reasons.includes('watching') ? 'watching' : 'forever');
const releaseOf = (kind: CopyKind, copy: KeptRow['copy']): KeptRow['release'] => (copy.state === 'handed-over' ? 'managed' : kind === 'hearted' ? 'hearted' : 'yes');
export const keptMovie = (itemKey: string, title: string, reasons: Reason[], copy: KeptRow['copy'], kind = kindOf(reasons)): KeptRow => ({
  itemKey,
  title,
  reasons,
  copy,
  kind,
  goesWhen: GOES[kind],
  release: releaseOf(kind, copy),
});

const SAVE: SaveSettings = { enabled: false, mode: 'save', limitBytes: 250 * GB, freeFloor: 0.15, handoff: true, fillGaps: false, save4k: false };
const DISK = { size: 158e12, free: 31.4e12 };

// As the backend works it out: what copies can still take is the smaller of what the limit for copies and the space kept
// empty leave, and stoppedBy names the one that is smaller.
export function withRoom(saving: Saving): Saving {
  if (!saving.disk) return saving;
  const byDisk = saving.disk.free - saving.settings.freeFloor * saving.disk.size;
  const byLimit = saving.settings.limitBytes === null ? Infinity : saving.settings.limitBytes - saving.usedBytes;
  const stoppedBy = saving.settings.limitBytes === null ? 'unlimited-floor' : byLimit <= byDisk ? 'limit' : 'floor';
  return { ...saving, roomBytes: Math.max(0, Math.min(byDisk, byLimit)), stoppedBy };
}

const usedBy = (kept: KeptRow[]) => kept.reduce((n, r) => n + (r.copy.state === 'saved' ? r.copy.bytes : 0), 0);
function saving(settings: SaveSettings, kept: KeptRow[]): Saving {
  return withRoom({ folderSet: true, settings, usedBytes: usedBy(kept), disk: { ...DISK }, typical: { ...TYPICAL } });
}

function base(): View {
  return {
    me: { name: 'home' },
    server: { state: 'needs-server' },
    friends: [],
    invite: null,
    lastSync: null,
    titles: { writing: false, movies: 0, shows: 0, episodes: 0 },
    folders: { state: 'found' },
    saving: saving({ ...SAVE }, []),
    protect: { hearted: true, watching: true },
    arr: { radarr: RADARR, sonarr: NOT_SET_UP },
    access: { tailscaleOnly: false },
    tailscale: { state: 'off' },
    kept: [],
    otherEpisodes: {},
    removed: [],
    better: [],
    copyRun: null,
    asks: [],
    jobs: {},
    endedJobs: [],
    syncing: null,
  };
}

const linked = (kind: 'emby' | 'jellyfin' = 'emby') => ({ state: 'linked' as const, kind, url: 'http://172.17.0.1:8096', sharedLibraryIds: ['lib-movies', 'lib-shows'] });
const counts = { movies: 1008, shows: 273, episodes: 20995 };
// Alex as GET /api/view lists them: online, offline, or not asked yet. With Riley too, each gives some titles only
// they have (the rest both have), and the view's counts are of every title once.
export const alex = (online: boolean | null): FriendView => ({ ...ALEX, online, titles: { ...counts } });
const both = (alexOnline: boolean | null, rileyOnline: boolean | null): FriendView[] => [
  { ...ALEX, online: alexOnline, titles: { movies: 702, shows: 161, episodes: 12840 } },
  { ...RILEY, online: rileyOnline, titles: { movies: 205, shows: 64, episodes: 4110 } },
];

// Shows whose episodes are kept: the whole show while you watch it, or the one season you hearted.
const pad = (n: number) => String(n).padStart(2, '0');
export function episodes(showKey: string, show: string, season: number, count: number, reasons: Reason[], copy: (episode: number) => KeptRow['copy'], kind = kindOf(reasons)): KeptRow[] {
  return Array.from({ length: count }, (_, i): KeptRow => {
    const c = copy(i + 1);
    return {
      itemKey: `episode:${showKey.slice('show:'.length)}:${season}:${i + 1}`,
      showKey,
      show,
      season,
      episode: i + 1,
      title: `${show} - S${pad(season)}E${pad(i + 1)}`,
      reasons,
      copy: c,
      kind,
      goesWhen: GOES[kind],
      release: releaseOf(kind, c),
    };
  });
}
const savedEp = (): KeptRow['copy'] => ({ state: 'saved', bytes: 1.1 * GB, savedAt: at(400) });
const RIVER = 'show:tvdb:300001';
const ROAD = 'show:tvdb:300004';
// The episodes of a season no copy is kept of: they stream from Alex, or are your own files.
export const streams = (season: number, numbers: number[], from = [ALEX.id]): OtherEpisode[] => numbers.map((episode) => ({ state: 'streams', from, season, episode }));
const yours = (season: number, numbers: number[]): OtherEpisode[] => numbers.map((episode) => ({ state: 'yours', season, episode }));
const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
// Burning Road: Alex's first and third seasons stream, with the hearted second one kept.
const OTHERS = { [ROAD]: [...streams(1, upTo(10)), ...streams(3, upTo(9))] };
const watched = (third: (episode: number) => KeptRow['copy']) => [
  ...episodes(RIVER, 'Burning River (2006)', 1, 6, ['watching'], savedEp),
  ...episodes(RIVER, 'Burning River (2006)', 2, 8, ['watching'], savedEp),
  ...episodes(RIVER, 'Burning River (2006)', 3, 10, ['watching'], third),
];
const hearted = episodes(ROAD, 'Burning Road (2013)', 2, 12, ['hearted'], savedEp);

// One copy at a time, as the saver makes them: Burning River's third season copying (two landed this run, the rest and
// The Iron Harbor waiting), or The Iron Harbor alone.
const IRON = keptMovie('movie:tmdb:100005', 'The Iron Harbor (1987)', ['watching'], { state: 'copying', bytes: 2.1 * GB, total: 4.8 * GB, bytesPerSec: 11.4e6 });
const IRON_WAITING = keptMovie('movie:tmdb:100005', 'The Iron Harbor (1987)', ['watching'], { state: 'queued' });
const TYPICAL = { movieBytes: 6.2 * GB, episodeBytes: 1.1 * GB };
const LANDED = [1, 2].map((e) => ({ itemKey: `episode:tvdb:300001:3:${e}`, bytes: 1.1 * GB }));
const GOLDEN = keptMovie('movie:tmdb:100003', 'Golden Orchard (2004)', [], { state: 'saved', bytes: 3.3 * GB, savedAt: at(600) });
// Handed to Radarr before round 3: kept for good, whatever the reason it was first saved.
const PAPER = keptMovie('movie:tmdb:100011', 'Paper Lantern (1999)', ['hearted'], { state: 'handed-over', bytes: 1.9 * GB, savedAt: at(3000), handedAt: at(2900), arr: 'Radarr', path: '/movies/Paper Lantern (1999)/Paper Lantern (1999).mkv' }, 'forever');
const VELVET = keptMovie('movie:tmdb:100012', 'Velvet Engine (2011)', ['hearted'], { state: 'none' });
const copyingThird = (e: number): KeptRow['copy'] => (e <= 2 ? savedEp() : e === 3 ? { state: 'copying', bytes: 0.4 * GB, total: 1.1 * GB, bytesPerSec: 11.2e6 } : { state: 'queued' });
const KEPT: KeptRow[] = [IRON_WAITING, ...watched(copyingThird), GOLDEN, PAPER, ...hearted, VELVET];
// Titles only a friend has in 4K, with Save 4K copies off (src/ask1080.ts): one being watched, asked of Radarr in
// 1080p; one hearted, which streams only.
const FOUR_K: KeptRow[] = [
  { ...keptMovie('movie:tmdb:100021', 'Dune Sea (2024)', ['watching'], { state: 'none' }), uhd: { state: 'asked', note: 'Radarr is getting it.' } },
  { ...keptMovie('movie:tmdb:100022', 'High Noon Atlas (2023)', ['hearted'], { state: 'none' }), uhd: { state: 'streams' } },
];
// Copies gone back to streaming, minutesAgo, from Alex.
const DAY = 24 * 60;
const removedMovie = (itemKey: string, title: string, why: RemovedRow['why'], minutesAgo: number): RemovedRow => ({ itemKey, title, why, removedAt: at(minutesAgo), from: [ALEX.id] });
const removedEpisode = (showKey: string, show: string, season: number, episode: number, why: RemovedRow['why'], minutesAgo: number): RemovedRow => ({
  ...removedMovie(`episode:${showKey.slice('show:'.length)}:${season}:${episode}`, `${show} - S${pad(season)}E${pad(episode)}`, why, minutesAgo),
  showKey,
  show,
  season,
  episode,
});
// An episode no server has, and what Sonarr said when it was asked lately.
const missing = (showKey: string, season: number, episode: number, fill?: Extract<OtherEpisode, { state: 'missing' }>['fill']): OtherEpisode => ({
  state: 'missing',
  itemKey: `episode:${showKey.slice('show:'.length)}:${season}:${episode}`,
  ...(fill && { fill }),
  season,
  episode,
});
const asOther = (r: RemovedRow): OtherEpisode => ({ state: 'removed', why: r.why, removedAt: r.removedAt, from: r.from, season: r.season!, episode: r.episode! });

// Every episode of Burning River in one state or another: season 1 saved but its first episode, watched and removed;
// season 2 saved, copying, waiting, with one episode nobody has and one removed after 30 days unplayed; season 3 not
// started, streaming. Burning Road's first season is your own.
const RIVER_NAME = 'Burning River (2006)';
const secondSeason = (e: number): KeptRow['copy'] => (e <= 3 ? savedEp() : e === 4 ? { state: 'copying', bytes: 0.7 * GB, total: 1.1 * GB, bytesPerSec: 9.8e6 } : { state: 'queued' });
const RIVER_REMOVED = [removedEpisode(RIVER, RIVER_NAME, 1, 1, 'watched', 2 * DAY), removedEpisode(RIVER, RIVER_NAME, 2, 9, 'unplayed', 5 * DAY)];
// Recently removed beside them: two movies, and a show with nothing kept now.
const QUIET = 'show:tvdb:300006';
const RECENTLY_REMOVED: RemovedRow[] = [
  removedMovie('movie:tmdb:100008', 'The Quiet Coast (2015)', 'stream-instead', 300),
  ...RIVER_REMOVED,
  ...[1, 2, 3].map((e) => removedEpisode(QUIET, 'Silver Hollow (2019)', 1, e, 'watched', (e + 2) * DAY)),
  removedMovie('movie:tmdb:100013', 'Northern Clock (1994)', 'unhearted', 6 * DAY),
  removedEpisode(QUIET, 'Silver Hollow (2019)', 1, 4, 'unplayed', 10 * DAY),
].sort((a, b) => b.removedAt.localeCompare(a.removedAt));
const EVERY_STATE: KeptRow[] = [
  ...episodes(RIVER, RIVER_NAME, 1, 14, ['watching'], savedEp).filter((r) => r.episode !== 1),
  ...episodes(RIVER, RIVER_NAME, 2, 10, ['watching'], secondSeason).filter((r) => r.episode !== 5 && r.episode !== 9),
  GOLDEN,
  ...hearted,
];
const EVERY_OTHER = {
  [RIVER]: [asOther(RIVER_REMOVED[0]!), missing(RIVER, 2, 5), asOther(RIVER_REMOVED[1]!), ...streams(3, upTo(8))],
  [ROAD]: [...yours(1, upTo(10)), ...streams(3, upTo(9))],
};
const KEPT_DONE: KeptRow[] = [...watched(savedEp), GOLDEN, PAPER, ...hearted, VELVET];
// Stream instead on this one is refused: the friend no longer has it.
const LOST = GOLDEN.itemKey;

const ASKS: Ask[] = [
  { itemKey: 'movie:tmdb:200001', title: 'Distant Tide (2008)', reasons: ['hearted'], askedAt: at(60 * 30), sizeBytes: 4.2 * GB, state: 'open' },
  { itemKey: 'episode:tvdb:400001:2:5', title: 'Wild Frontier (2015) - S02E05', reasons: ['watching'], askedAt: at(60 * 50), state: 'open' },
];

export const EXISTING_USER = { id: 'e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5', name: 'mediapeer', hidden: false, disabled: false, lastUsed: at(60 * 46) };

export const TS_RUNNING = { state: 'running' as const, address: '100.64.0.7', name: 'mediapeer-home', keyExpiry: '2027-06-10T18:00:00Z', port: 8788 };
export const TS_LINK = 'https://login.tailscale.com/a/1f2e3d4c5b6a';
// An Emby that sees movies and TV as two folders under /data, and not MediaPeer's share.
const NOT_SEEN = { state: 'not-seen' as const, libraryPaths: ['/data/movies', '/data/tvshows'], tried: ['/data', '/'] };
// What a sync says when Tailscale's proxy finds no way to the friend's machine.
const UNREACHED = `${FRIEND}'s MediaPeer: answered HTTP 502`;

// ---------- Groups (docs/groups.md): Sam's view of a group with Alex and Riley.

const ME = 'm-sam' as MemberId;
const member = (id: string, name: string, extra: Partial<GroupView['members'][number]> = {}): GroupView['members'][number] => ({
  id: id as MemberId,
  name,
  you: id === ME,
  admin: false,
  joinedAt: at(60 * 24 * 3),
  online: true,
  ...extra,
});
const groupOf = (admin: boolean): GroupView => ({
  name: "Alex's group",
  me: ME,
  admin,
  members: [
    member('m-alex', 'Alex', { admin: true, friend: ALEX.id }),
    member(ME, 'Sam', { admin, invitedBy: 'Alex' }),
    member('m-riley', 'Riley', { invitedBy: 'Sam', friend: RILEY.id, online: null }),
  ],
  lines: [
    { kind: 'joined', at: at(60 * 3), member: 'Riley', by: 'Sam' },
    ...(admin ? [{ kind: 'admin' as const, at: at(60 * 20), member: 'Sam', by: 'Alex' }] : []),
    { kind: 'joined', at: at(60 * 24 * 3), member: 'Sam', by: 'Alex' },
    { kind: 'started', at: at(60 * 24 * 3 + 10), member: 'Alex', by: 'Alex' },
  ] as GroupView['lines'],
  account: 'alexs.mediapeer.group@example.com',
  loginKept: admin,
  canInvite: true,
  network: 'in',
  arriving: null,
});
const OFFER: OfferView = { from: ALEX.id, name: 'Alex', group: "Alex's group", by: 'Alex', members: ['Alex'], at: at(5), expired: false };
const asMembers = (friends: FriendView[]) => friends.map((f) => ({ ...f, member: true }));
// A Radarr or Sonarr that keeps upgrading (src/upgrading.ts), with this many titles, all monitored.
const upOn = (which: 'radarr' | 'sonarr', titles: number) => ({ which, upgradesOff: [], noCutoff: [], monitored: { titles, of: titles }, rssIndexers: 2, rssMinutes: 60 });
const UPGRADING = { at: at(120), apps: [upOn('radarr', 1240), upOn('sonarr', 290)] };
// Sam started a group and nobody has joined yet. Alex, connected by code before it, is not in it: the last sync didn't
// reach Alex in the group's network, which is no problem (src/view.ts, waiting). invited: what Alex was sent.
const founded = (invited?: GroupInvited): View => {
  const v = VIEWS['ts-full']!();
  const group = { ...groupOf(true), name: "Sam's group", members: [member(ME, 'Sam', { admin: true })], lines: [{ kind: 'started', at: at(30), member: 'Sam', by: 'Sam' }] as GroupView['lines'] };
  return { ...v, friends: [{ ...alex(false), member: false, ...(invited && { invited }) }], lastSync: { at: at(3), ok: true, problems: [] }, group };
};
const inHours = (h: number) => new Date(NOW + h * 3_600_000).toISOString();

// Joining or starting while the work runs behind it (groupRun.ts, arrivingView): the group as the invite names it,
// and the group job under way, 12 s in. Sam joins Alex's group, with Riley in it; or Sam starts one.
export function arriving(kind: 'join' | 'start', progress: Progress): Pick<View, 'group' | 'jobs'> {
  const others = kind === 'join' ? ['Alex', 'Riley'] : [];
  return {
    group: {
      ...groupOf(kind === 'start'),
      name: kind === 'join' ? "Alex's group" : "Sam's group",
      me: 'arriving-0' as MemberId,
      members: [...others.map((name, i) => member(`arriving-${i + 1}`, name, { online: null, joinedAt: '' })), member('arriving-0', 'Sam', { you: true, online: true, admin: kind === 'start', joinedAt: '', ...(kind === 'join' && { invitedBy: 'Alex' }) })],
      lines: [],
      account: null,
      loginKept: false,
      canInvite: false,
      network: 'unknown',
      arriving: { kind, by: kind === 'join' ? 'Alex' : 'Sam' },
    },
    jobs: { group: { id: 7, kind: 'group', state: 'running', startedAt: at(0), elapsedMs: 12_000, progress } },
  };
}

const VIEWS: Record<string, () => View> = {
  'needs-server': base,
  'none-found': base,
  // The server already has a user named mediapeer: setup asks before taking it over; an administrator is refused.
  'existing-user': base,
  'existing-admin': base,
  unpaired: () => ({ ...base(), server: linked() }),
  waiting: () => ({ ...base(), server: linked(), invite: { expiresAt: new Date(NOW + 23 * 3_600_000).toISOString() } }),
  checking: () => ({ ...base(), server: linked('jellyfin'), friends: [alex(null)] }),
  paired: () => ({
    ...base(),
    server: linked('jellyfin'),
    friends: [alex(true)],
    lastSync: { at: at(2), ok: true, problems: [] },
    titles: { writing: false, ...counts },
    // A new setup: neither is set up yet, so setup's last step looks for both.
    arr: { radarr: NOT_SET_UP, sonarr: NOT_SET_UP },
  }),
  full: () => ({
    ...base(),
    server: linked(),
    friends: [alex(true)],
    lastSync: { at: at(4), ok: true, problems: [] },
    titles: { writing: true, movieLibraryId: 'lib-movies', tvLibraryId: 'lib-shows', ...counts },
    saving: saving({ ...SAVE, enabled: true }, KEPT_DONE),
    kept: KEPT_DONE,
    otherEpisodes: OTHERS,
  }),
  asks: () => ({
    ...VIEWS.full!(),
    friends: [alex(false)],
    lastSync: { at: at(12), ok: false, problems: [`${FRIEND}'s MediaPeer did not answer: connect ETIMEDOUT 100.64.0.7:8788.`] },
    saving: saving({ ...SAVE }, []),
    kept: [VELVET],
    otherEpisodes: {},
    asks: ASKS,
  }),
  // A Kept safe list of 120 movies: the first 50, a search box and Show 50 more (web/ui.js, longList).
  'kept-long': () => {
    const many = Array.from({ length: 120 }, (_, i) => keptMovie(`movie:tmdb:${200_000 + i}`, `Night Train ${i + 1} (2001)`, ['hearted'], { state: 'saved', bytes: 2 * GB, savedAt: at(100 + i) }));
    return { ...VIEWS.full!(), kept: many, saving: saving({ ...SAVE, enabled: true }, many) };
  },
  'kept-4k': () => ({ ...VIEWS.full!(), kept: [...FOUR_K, ...KEPT], saving: saving({ ...SAVE, enabled: true }, KEPT), copyRun: copyRun(KEPT, LANDED, TYPICAL) }),
  copying: () => ({ ...VIEWS.full!(), kept: KEPT, saving: saving({ ...SAVE, enabled: true }, KEPT), copyRun: copyRun(KEPT, LANDED, TYPICAL) }),
  'copying-movie': () => {
    const kept = [IRON, ...KEPT_DONE];
    return { ...VIEWS.full!(), kept, saving: saving({ ...SAVE, enabled: true }, kept), copyRun: copyRun(kept, [], TYPICAL) };
  },
  // A show with an episode in each state (Kept safe, round 7).
  episodes: () => ({ ...VIEWS.full!(), kept: EVERY_STATE, otherEpisodes: EVERY_OTHER, removed: RIVER_REMOVED, saving: saving({ ...SAVE, enabled: true }, EVERY_STATE), copyRun: copyRun(EVERY_STATE, [], TYPICAL) }),
  // Kept safe's Recently removed: Burning River's two in its card, the rest in their own (round 7).
  removed: () => ({ ...VIEWS.episodes!(), removed: RECENTLY_REMOVED }),
  // Burning River's missing episodes with Sonarr set up: one not asked yet, one Sonarr is looking for, one it could not
  // take; and the same without Sonarr.
  fill: () => {
    const v = VIEWS.episodes!();
    v.arr = { ...v.arr, sonarr: SONARR };
    v.otherEpisodes[RIVER] = [
      ...v.otherEpisodes[RIVER]!.filter((e) => e.season < 3),
      ...streams(3, [1, 2, 3]),
      missing(RIVER, 3, 4, { state: 'asked', askedAt: at(90), note: "Sonarr is searching for it. Its size may differ from your friend's copy." }),
      missing(RIVER, 3, 5, { state: 'failed', askedAt: at(40), error: 'Sonarr answered 503: Service Unavailable.' }),
      ...streams(3, [6, 7, 8]),
    ];
    return v;
  },
  'fill-no-sonarr': () => {
    const v = VIEWS.fill!();
    v.arr = { ...v.arr, sonarr: NOT_SET_UP };
    v.otherEpisodes[RIVER] = v.otherEpisodes[RIVER]!.map((e) => (e.state === 'missing' ? missing(RIVER, e.season, e.episode) : e));
    return v;
  },
  // A drive like the owner's on 2026-12-12: 158 TB with 31.3 TB empty, copies limited to 500 GB, 10% kept empty, nothing saved yet.
  'big-drive': () => ({
    ...VIEWS.full!(),
    saving: withRoom({ folderSet: true, settings: { ...SAVE, enabled: true, limitBytes: 500 * GB, freeFloor: 0.1 }, usedBytes: 0, disk: { size: 158e12, free: 31.3e12 }, typical: { movieBytes: 6.2 * GB, episodeBytes: 1.1 * GB } }),
  }),
  // MediaPeer with its own Tailscale machine: before the sign-in, and signed in at each stage of setup.
  'ts-sign-in': () => ({ ...base(), server: linked(), tailscale: { state: 'needs-login' } }),
  'ts-unpaired': () => ({ ...base(), server: linked(), tailscale: TS_RUNNING }),
  'ts-waiting': () => ({ ...VIEWS.waiting!(), tailscale: TS_RUNNING }),
  'ts-full': () => ({ ...VIEWS.full!(), tailscale: TS_RUNNING }),
  // The friend's MediaPeer did not answer through Tailscale: on Home after setup, and at the connection check.
  'ts-offline': () => ({ ...VIEWS['ts-full']!(), friends: [alex(false)], lastSync: { at: at(3), ok: false, problems: [UNREACHED] } }),
  'ts-unreached': () => ({ ...VIEWS.paired!(), friends: [alex(false)], lastSync: { at: at(1), ok: false, problems: [UNREACHED] }, tailscale: TS_RUNNING }),
  // Just paired, through Tailscale: the first sync is still reading the friend's library. The link-* states: the
  // connection check finds the link down at one step (LINKS).
  'ts-checking': () => ({ ...VIEWS.checking!(), tailscale: TS_RUNNING }),
  'link-not-shared': () => VIEWS['ts-unreached']!(),
  'link-offline': () => VIEWS['ts-unreached']!(),
  'link-not-answering': () => VIEWS['ts-unreached']!(),
  // Alex's library while Alex's MediaPeer fails each poster once: the page tries again.
  'posters-flaky': () => VIEWS.full!(),
  // On Home after setup: Check now finds Alex has not shared their MediaPeer.
  'home-not-shared': () => VIEWS['ts-offline']!(),
  'first-visit': () => VIEWS.full!(),
  'logged-out': () => VIEWS.full!(),
  // Whether the media server sees MediaPeer's folder: still asking, not seen (Check again finds it), a check that
  // failed, no media share at all, and a folder lost after setup.
  'folders-checking': () => ({ ...base(), server: linked(), folders: { state: 'unchecked' } }),
  'folders-not-seen': () => ({ ...base(), server: linked(), folders: NOT_SEEN }),
  'folders-error': () => ({ ...base(), server: linked(), folders: { state: 'unchecked', error: 'Emby did not answer: connect ECONNREFUSED 172.17.0.1:8096' } }),
  'folders-no-share': () => ({ ...base(), server: linked('jellyfin'), folders: { state: 'no-share' } }),
  'folders-lost': () => ({ ...VIEWS.full!(), folders: NOT_SEEN }),
  // Long work under way (src/jobs.ts), frozen at one step: Add writing and then asking the server to scan, Move,
  // Take titles out, Sync now, and a sync MediaPeer started itself while it writes. The page's own presses run a job
  // that moves on with time (JOBS).
  adding: () => ({ ...VIEWS.paired!(), jobs: { add: job('add', { step: 'writing', done: 4210, total: TOTAL }) } }),
  'adding-scan': () => ({ ...VIEWS.paired!(), titles: { ...VIEWS.paired!().titles, writing: true, movieLibraryId: 'lib-movies', tvLibraryId: 'lib-shows' }, jobs: { add: job('add', { step: 'scanning' }) } }),
  moving: () => ({ ...VIEWS.full!(), titles: { ...VIEWS.full!().titles, movieLibraryId: 'lib-kids' }, jobs: { move: job('move', { step: 'scanning' }) } }),
  unhooking: () => ({ ...VIEWS.full!(), titles: { ...VIEWS.full!().titles, writing: false }, jobs: { unhook: job('unhook', { step: 'removing', done: 12480, total: TOTAL }) } }),
  'sync-asked': () => ({ ...VIEWS.asks!(), jobs: { sync: job('sync', { step: 'reading' }) }, syncing: { step: 'reading' } }),
  'sync-writing': () => ({ ...VIEWS.full!(), syncing: { step: 'writing', done: 120, total: 310 } }),
  // Several friends: Alex and Riley, each connected with you, both online; Riley offline; asks with both; the first
  // sync after Riley connected has not asked Riley yet.
  friends: () => ({ ...VIEWS['ts-full']!(), friends: both(true, true) }),
  'friends-offline': () => ({ ...VIEWS.friends!(), friends: both(true, false), lastSync: { at: at(3), ok: false, problems: [`Riley's MediaPeer: answered HTTP 502`] } }),
  'friends-asks': () => ({ ...VIEWS.asks!(), friends: both(true, true), lastSync: { at: at(5), ok: true, problems: [] } }),
  'friends-new': () => ({ ...VIEWS.friends!(), friends: [both(true, null)[0]!, { ...RILEY, online: null, titles: { movies: 0, shows: 0, episodes: 0 } }] }),
  'friends-removing': () => ({ ...VIEWS.friends!(), jobs: { remove: job('remove', { step: 'removing', done: 5210, total: 13_542 }) } }),
  'friends-code': () => ({ ...VIEWS.friends!(), invite: { expiresAt: new Date(NOW + 23 * 3_600_000).toISOString() } }),
  // Settings' Held twice with several friends (GET /api/duplicates, HELD_TWICE): some sizes unknown, no size known
  // yet, and nothing held twice. Every other state with friends answers with every size known.
  'twice-unsized': () => VIEWS.friends!(),
  'twice-no-sizes': () => VIEWS.friends!(),
  'twice-none': () => VIEWS.friends!(),
  // Setup's first choice (join, or start a group), then the start page; a friend connected by code offering their group.
  // Home's Better copy now (web/home.js): a movie you hearted, three episodes of a show you watch, and a movie you saved,
  // all from copies that were tagged Lower quality.
  better: () => ({
    ...VIEWS.friends!(),
    better: [
      { itemKey: 'movie:tmdb:7001', title: 'Digger (2026)', from: ALEX.id, at: at(5) },
      ...[1, 2, 3].map((e) => ({ itemKey: `episode:tvdb:81189:1:${e}`, title: 'Paper Engine (2019)', episode: `S01E0${e}`, from: RILEY.id, at: at(10) })),
      { itemKey: 'movie:tmdb:7003', title: 'Velvet Road (2021)', from: ALEX.id, at: at(20), saved: true as const },
    ],
  }),
  // The Quality tab with no Radarr or Sonarr connected.
  'quality-none': () => ({ ...VIEWS.full!(), quality: {} }),
  // The TRaSH minimum, in the shape of a real member's Radarr and Sonarr (2026-12-20): a minimum of -1500, upgrades on,
  // BR-DISK let through at -500 on purpose, and x265 (HD) not set (0) in two profiles of each. Fix it changes only
  // that score; the files a block would replace counted.
  'trash-gaps': () => {
    const v = VIEWS['quality-none']!();
    const x265 = (which: 'radarr' | 'sonarr', profileId: number, profile: string) => ({ key: `${which}:${profileId}:format:x265 (HD)`, which, profileId, profile, kind: 'format' as const, format: 'x265 (HD)', was: 0, score: -1000, words: `x265 re-encodes at HD aren't held back for a better copy in ${profile} (${which === 'radarr' ? 'Radarr' : 'Sonarr'})` });
    const brdisk = (which: 'radarr' | 'sonarr', profileId: number, profile: string) => ({ key: `${which}:${profileId}:format:BR-DISK`, which, profileId, profile, format: 'BR-DISK', score: -500, words: `Your ${profile} profile allows raw disc copies on purpose (scored -500)`, block: false });
    const classic = 'WEB-1080p + Remux (classic/rare)';
    const check = {
      at: at(0),
      apps: [
        { which: 'radarr' as const, profiles: [{ id: 9, name: 'Remux + WEB 1080p', changed: false }, { id: 10, name: 'Remux + WEB 2160p', changed: false }, { id: 11, name: 'HD Bluray + WEB', changed: false }] },
        { which: 'sonarr' as const, profiles: [{ id: 14, name: 'WEB-1080p', changed: false }, { id: 17, name: classic, changed: false }] },
      ],
      gaps: [x265('radarr', 9, 'Remux + WEB 1080p'), x265('radarr', 10, 'Remux + WEB 2160p'), x265('sonarr', 14, 'WEB-1080p'), x265('sonarr', 17, classic)],
      own: [brdisk('radarr', 9, 'Remux + WEB 1080p'), brdisk('sonarr', 17, classic)],
      back: [] as ('radarr' | 'sonarr')[],
      files: { at: at(0), gaps: '', radarr: { movies: 81, monitored: 81 }, sonarr: { episodes: 884, shows: 55, monitored: 884 } },
    };
    return { ...v, quality: { ...v.quality!, trash: { arrs: ['radarr', 'sonarr'] as ('radarr' | 'sonarr')[], check, changed: [], made: [] as ('radarr' | 'sonarr')[], searches: {}, note: null, fixed: null, elsewhere: [] as { which: 'radarr' | 'sonarr'; was: string }[], anime: [] as string[] } } };
  },
  // A member set up strict, with upgrades off: Radarr's HD-1080p refuses anything scored below zero, and Sonarr has none
  // of TRaSH's formats yet. Fix it refuses re-encodes there entirely and says so; upgrades stay off, said once.
  'trash-strict': () => {
    const v = VIEWS['trash-gaps']!();
    const strict = (which: 'radarr' | 'sonarr', id: number, name: string) => ({ id, name, upgradeAllowed: false, minFormatScore: 0, cutoffFormatScore: 0, formatItems: [] });
    const radarr = gapsOf('radarr', [strict('radarr', 4, 'HD-1080p')], blockFor('radarr').map((b, i) => ({ id: 501 + i, name: b.format.name })));
    const sonarr = gapsOf('sonarr', [strict('sonarr', 1, 'WEB-1080p')], []);
    const check = {
      ...v.quality!.trash!.check!,
      apps: [
        { which: 'radarr' as const, profiles: [{ id: 4, name: 'HD-1080p', changed: false }] },
        { which: 'sonarr' as const, profiles: [{ id: 1, name: 'WEB-1080p', changed: false }], missing: blockFor('sonarr').map((b) => b.format.name) },
      ],
      gaps: [...radarr.gaps, ...sonarr.gaps],
      own: [...radarr.own, ...sonarr.own],
      notes: [...radarr.notes, ...sonarr.notes],
    };
    return { ...v, quality: { ...v.quality!, trash: { ...v.quality!.trash!, check } } };
  },
  // After Fix it: every profile meets it; the titles held back wait for a better copy.
  'trash-done': () => {
    const v = VIEWS['trash-gaps']!();
    const check = { ...v.quality!.trash!.check!, gaps: [], apps: v.quality!.trash!.check!.apps.map((a) => ({ ...a, profiles: a.profiles.map((p) => ({ ...p, changed: true })) })) };
    return { ...v, quality: { ...v.quality!, trash: { ...v.quality!.trash!, check, changed: ['radarr:9', 'radarr:10', 'sonarr:14', 'sonarr:17'], searches: { radarr: { id: 77, startedAt: at(2), status: 'completed', endedAt: at(1), titles: 81 }, sonarr: { id: 78, startedAt: at(2), status: 'started', titles: 884 } } } } };
  },
  // Whether each member's Radarr and Sonarr keep upgrading (src/upgrading.ts), in a group: yours do; Alex's Radarr
  // has upgrades off in one profile and RSS sync off; Riley's MediaPeer is older and doesn't say.
  upgrading: () => {
    const v = VIEWS.group!();
    const [alex, riley] = v.friends;
    const off = { at: at(300), apps: [{ ...upOn('radarr', 702), upgradesOff: ['HD-1080p'], rssMinutes: 0 }, upOn('sonarr', 161)] };
    return { ...v, quality: { ...VIEWS['trash-done']!().quality!, upgrading: { you: UPGRADING, friends: [{ id: alex!.id, upgrading: off }, { id: riley!.id, upgrading: null }] } } };
  },
  // The Quality tab when your own Radarr monitors too few movies and has no indexer with RSS on.
  'trash-upgrading-off': () => {
    const v = VIEWS['trash-done']!();
    const you = { at: at(60), apps: [{ ...upOn('radarr', 1240), monitored: { titles: 610, of: 1240 }, rssIndexers: 0 }, upOn('sonarr', 290)] };
    return { ...v, quality: { ...v.quality!, upgrading: { you, friends: [] } } };
  },
  // Something changed a profile back after the block (a Notifiarr or Recyclarr sync).
  'trash-back': () => {
    const v = VIEWS['trash-done']!();
    const t = v.quality!.trash!;
    return { ...v, quality: { ...v.quality!, trash: { ...t, check: { ...t.check!, back: ['radarr'] as ('radarr' | 'sonarr')[], gaps: VIEWS['trash-gaps']!().quality!.trash!.check!.gaps.slice(0, 1) } } } };
  },
  // Setup's last step with its Quality check.
  'trash-setup': () => ({ ...VIEWS.friends!(), quality: VIEWS['trash-gaps']!().quality }),
  // Joining a group with Radarr and Sonarr short of the TRaSH minimum: the Quality check comes first. fixing: the
  // press's progress; fixed: the same once done (the page shows screen 2 until Continue).
  'trash-join': () => ({ ...VIEWS['group-setup']!(), quality: VIEWS['trash-gaps']!().quality }),
  'trash-fixing': () => ({ ...VIEWS['trash-join']!(), jobs: { trash: { id: 8, kind: 'trash', state: 'running', startedAt: at(0), elapsedMs: 4_000, progress: { step: 'blocking', which: 'radarr', done: 1, total: 2 }, press: 'apply', writes: ['radarr', 'sonarr'] } } }),
  'trash-fixed': () => {
    const q = VIEWS['trash-done']!().quality!;
    const fixed = { at: at(1), ok: ['radarr', 'sonarr'] as ('radarr' | 'sonarr')[], did: { radarr: { made: 0, changed: 2 }, sonarr: { made: 0, changed: 2 } }, failed: [] };
    return { ...VIEWS['group-setup']!(), quality: { ...q, trash: { ...q.trash!, fixed } } };
  },
  // Walk through setup again (#setup): connected with Alex by code, not in a group yet, with Tailscale; short of the
  // TRaSH minimum (start), or meeting it (met).
  'replay-start': () => ({ ...VIEWS['trash-gaps']!(), tailscale: TS_RUNNING, beta: true }),
  'replay-met': () => ({ ...VIEWS['trash-done']!(), tailscale: TS_RUNNING, beta: true }),
  // Kept safe: Burning River being watched, its first episode played before MediaPeer could copy it, so it streams
  // (docs/screens.md, a show being watched keeps an episode not yet played, never a played one).
  'kept-watched': () => ({ ...VIEWS.episodes!(), otherEpisodes: { ...EVERY_OTHER, [RIVER]: [{ ...streams(1, [1])[0]!, played: true as const }, missing(RIVER, 2, 5), asOther(RIVER_REMOVED[1]!), ...streams(3, upTo(8))] } }),
  'group-setup': () => ({ ...base(), server: linked(), tailscale: { state: 'needs-login' } }),
  'group-offer': () => ({ ...VIEWS['ts-full']!(), groupOffers: [OFFER] }),
  // In a group: a plain member, and a group admin; one whose machine is out of the group network.
  group: () => ({ ...VIEWS.friends!(), friends: asMembers(both(true, null)), group: groupOf(false) }),
  'group-admin': () => ({ ...VIEWS.friends!(), friends: asMembers(both(true, true)), group: groupOf(true) }),
  'group-lost': () => ({ ...VIEWS.friends!(), friends: asMembers(both(false, false)), group: { ...groupOf(true), network: 'out' } }),
  'group-joining': () => ({ ...base(), server: linked(), tailscale: TS_RUNNING, ...arriving('join', { step: 'reaching', done: 2 }) }),
  'group-starting': () => ({ ...base(), server: linked(), tailscale: TS_RUNNING, ...arriving('start', { step: 'offering', done: 1, total: 2 }) }),
  'group-founded': () => founded({ sent: 'offer', expiresAt: inHours(23) }),
  // The old link still reaches Alex (the founder's own Tailscale routes to them): online, and still not in the group.
  'group-founded-online': () => ({ ...founded({ sent: 'offer', expiresAt: inHours(23) }), friends: [{ ...alex(true), member: false, invited: { sent: 'offer', expiresAt: inHours(23) } }] }),
  'group-founded-code': () => founded({ sent: 'code', expiresAt: inHours(5) }),
  'group-founded-expired': () => founded({ sent: 'offer', expiresAt: at(60) }),
  'group-founded-missed': () => founded({ sent: 'failed', at: at(30) }),
  'group-founded-unknown': () => founded(),
  'group-alone': () => ({ ...base(), server: linked(), tailscale: TS_RUNNING, group: { ...groupOf(true), members: [member(ME, 'Sam', { admin: true })], lines: [{ kind: 'started', at: at(1), member: 'Sam', by: 'Sam' }] as GroupView['lines'] } }),
};

// What POST /api/link/check answers in a state; any other state's link is up.
export const LINKS: Record<string, FriendLink> = {
  'link-not-shared': { state: 'not-shared', acceptedYours: true },
  'home-not-shared': { state: 'not-shared', acceptedYours: false },
  'link-offline': { state: 'offline', machine: 'mediapeer-alex', expired: false, lastSeen: at(60 * 20) },
  'link-not-answering': { state: 'not-answering', machine: 'mediapeer-alex' },
};
// With several friends, only Riley's link is down: Riley's machine is offline in Tailscale.
const RILEY_LINKS: Record<string, FriendLink> = { 'friends-offline': { state: 'offline', machine: 'mediapeer-riley', expired: false, lastSeen: at(60 * 20) } };
const linkOf = (state: string, v: View, friend?: unknown): FriendLink =>
  (friend === RILEY.id ? RILEY_LINKS[state] : undefined) ?? LINKS[state] ?? (v.tailscale.state === 'running' ? { state: 'ok', machine: friend === RILEY.id ? 'mediapeer-riley' : 'mediapeer-alex' } : { state: 'ok' });

// ---------- GET /api/duplicates (src/duplicates.ts): the titles your group holds twice, for Settings' Held twice

// n titles held twice. The holders take turns among the ones the friends allow (Alex and Riley alone too), every
// third title is a show, and each holder's copy is the same size, so your share is the extra space split among the
// holders. The last unknown titles have a copy of unknown size; partly: the first of them has part of its space known.
export function heldTwice(friends: { id: FriendId; name: string }[], n: number, { unknown = 0, partly = false } = {}): DuplicatesReport {
  const [a, r] = friends.map((f) => f.id);
  const turns: Holder[][] = a && r ? [['you', a, r], ['you', a], [a, r], ['you', r]] : a ? [['you', a]] : [];
  const names = titles(random(7), n, ['Lost', 'Monk', 'The Iron Harbor', 'Heat']).slice(0, n);
  const all = names.map((name, i): DuplicateTitle => {
    const holders = turns[i % turns.length]!;
    const show = i % 3 === 1;
    const known = i < n - unknown ? 1 : partly && i === n - unknown ? 0.4 : 0;
    const extraBytes = Math.round(((show ? 48 : 22) * GB * known) / (1 + i * 0.4));
    const yoursBytes = holders.includes('you') ? Math.round(extraBytes / holders.length) : 0;
    return { key: `${show ? 'show' : 'movie'}:tmdb:${700 + i}`, title: `${name} (${1985 + ((i * 7) % 38)})`, ...(show && { episodes: 4 + ((i * 5) % 40) }), holders, extraBytes, yoursBytes, sized: known === 1, best: holders[i % 2]! };
  });
  const sum = (pick: (t: DuplicateTitle) => number) => all.reduce((total, t) => total + pick(t), 0);
  return {
    titles: n,
    extraBytes: sum((t) => t.extraBytes),
    yoursBytes: sum((t) => t.yoursBytes),
    unsized: unknown,
    biggest: [...all].sort((x, y) => y.extraBytes - x.extraBytes).slice(0, 20),
    friends: friends.map(({ id, name }) => ({ id, name })),
  };
}

const HELD_TWICE: Record<string, (friends: FriendView[]) => DuplicatesReport> = {
  'twice-unsized': (friends) => heldTwice(friends, 14, { unknown: 4, partly: true }),
  'twice-no-sizes': (friends) => heldTwice(friends, 9, { unknown: 9 }),
  'twice-none': (friends) => heldTwice(friends, 0),
};
const heldTwiceIn = (state: string, v: View) => HELD_TWICE[state]?.(v.friends) ?? heldTwice(v.friends, v.friends.length > 1 ? 37 : v.friends.length ? 23 : 0);

// Every call makes a fresh view, so a test that changes one leaks nothing into the next.
export const STATES: Record<string, () => View> = Object.fromEntries(Object.entries(VIEWS).map(([name, make]) => [name, () => structuredClone(make())]));

// ---------- the server

// posters: the poster calls, as many at once at most, and the keys asked for (the posters-flaky state fails each once).
type Session = { view: View; library: FriendLibrary; duplicates: DuplicatesReport; posts: { path: string; contentType: string | undefined; body: unknown }[]; auth: 'setup' | 'login' | 'in'; login: { user: string; password: string }; running?: Running; arrFixed?: boolean; posters: { calls: number; now: number; most: number; asked: Set<string> } };

// ---------- jobs

const TOTAL = counts.movies + counts.episodes;
let jobIds = 100;
function job(kind: JobKind, progress: Progress): Job {
  return { id: ++jobIds, kind, state: 'running', startedAt: at(1), progress };
}
// A job the page started, with its steps in time: each step lasts its ms (times MP_FIXTURE_JOB_SCALE), a counted one
// counting up to total; then the job ends and end changes the view as the real work would.
type Running = { job: Job; started: number; steps: [Progress['step'], number][]; total: number; end: () => void };
const SCALE = Number(process.env.MP_FIXTURE_JOB_SCALE ?? 1);
const JOBS: Record<JobKind, [Progress['step'], number][]> = {
  add: [['folders', 600], ['writing', 3000], ['scanning', 800]],
  move: [['folders', 800], ['scanning', 1000]],
  unhook: [['folders', 500], ['scanning', 700], ['removing', 2000]],
  sync: [['reading', 1000], ['checking', 500]],
  remove: [['reading', 1000], ['removing', 1500]],
  group: [['network', 1500], ['reaching', 1500]],
  pair: [['reaching', 2000]],
  trash: [['checking', 600], ['blocking', 1200]],
};
function startJob(session: Session, kind: JobKind, end: () => void): Reply {
  const running = session.running;
  if (running && running.job.kind === kind && running.job.state === 'running') return { status: 202, json: { job: running.job } };
  const started = job(kind, { step: JOBS[kind][0]![0] });
  session.running = { job: started, started: Date.now(), steps: JOBS[kind], total: TOTAL, end };
  session.view.jobs = { ...session.view.jobs, [kind]: started };
  return { status: 202, json: { job: started } };
}
function advance(session: Session) {
  const r = session.running;
  if (!r || r.job.state !== 'running') return;
  let left = Date.now() - r.started;
  for (const [step, ms] of r.steps) {
    const span = ms * SCALE;
    if (left < span) {
      const counted = step === 'writing' || step === 'removing';
      r.job.progress = counted ? { step, done: Math.floor((r.total * left) / span), total: r.total } : { step };
      return;
    }
    left -= span;
  }
  r.end();
  Object.assign(r.job, { state: 'done', endedAt: new Date().toISOString(), progress: r.job.progress });
}
type Reply = { status: number; json: unknown };

const CONTENT_TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.txt': 'text/plain' };
const fail = (status: number, error: string): Reply => ({ status, json: { error } });
const ok = (json: unknown): Reply => ({ status: 200, json });

// Login and Radarr/Sonarr routes, as docs/screens.md has them. Radarr's key is "radarr-key" and Sonarr's
// "sonarr-key"; a saves folder is visible once it is "/data/mediapeer".
const ARR_FOUND: Record<string, string> = { radarr: 'http://radarr:7878', sonarr: '' };
function authPost(session: Session, path: string, b: Record<string, unknown>): Reply | undefined {
  const v = session.view;
  const which = b.which === 'sonarr' ? 'sonarr' : 'radarr';
  const name = which === 'radarr' ? 'Radarr' : 'Sonarr';
  switch (path) {
    case 'auth/setup':
      if (session.auth !== 'setup') return fail(409, 'This page already has a login.');
      session.login = { user: String(b.user), password: String(b.password) };
      session.auth = 'in';
      return ok({ state: 'in', user: session.login.user });
    case 'auth/login':
      if (b.password === 'slow down') return { status: 429, json: { error: 'Too many tries. Wait 8 seconds.' } };
      if (b.user !== session.login.user || b.password !== session.login.password) return { status: 401, json: { error: 'Wrong username or password.', login: true } };
      session.auth = 'in';
      return ok({ state: 'in', user: session.login.user });
    case 'auth/logout':
      session.auth = 'login';
      return ok({});
    case 'auth/password':
      if (b.current !== session.login.password) return fail(403, 'Your current password is wrong.');
      session.login.password = String(b.password);
      return ok({});
    case 'arr/find':
      return ok({ found: ARR_FOUND[which] ? [ARR_FOUND[which]] : [] });
    case 'arr/connect':
      if (!/^https?:\/\/\S+$/.test(String(b.url)) || String(b.url).includes('nowhere')) return ok({ ok: false, error: 'Nothing answered at that address.' });
      if (String(b.url).includes(which === 'radarr' ? 'sonarr' : 'radarr')) return ok({ ok: false, error: `That address is ${which === 'radarr' ? 'Sonarr' : 'Radarr'}, not ${name}.` });
      if (b.key !== `${which}-key`) return ok({ ok: false, error: `${name} said the API key is wrong.` });
      // Not typed: MediaPeer finds the saves folder. Radarr was given the media share as /data; Sonarr only /tv, until
      // the Docker fix the page shows (the next Test and save finds it). Typed: seen when under /data or /mediapeer.
      let savesAt: string;
      if (typeof b.saveRootOnArr === 'string') {
        if (!/^\/(data\/)?mediapeer/.test(b.saveRootOnArr)) return ok({ ok: false, error: `${name} can't see MediaPeer's saves folder at ${b.saveRootOnArr}.`, needs: 'saveRootOnArr', path: b.saveRootOnArr });
        savesAt = b.saveRootOnArr;
      } else if (which === 'radarr') {
        savesAt = '/data/mediapeer/saved';
      } else if (!session.arrFixed) {
        session.arrFixed = true;
        return ok({ ok: false, error: `${name} can't see MediaPeer's saves folder.`, needs: 'saveRootOnArr', roots: ['/tv'], tried: ['/mediapeer', '/media/mediapeer'], inShare: true });
      } else {
        savesAt = '/mediapeer/saved';
      }
      v.arr[which] = { state: 'set-up', url: String(b.url), version: which === 'radarr' ? '5.14.0' : '4.0.10', savesAt };
      return ok({ ok: true, arr: v.arr[which] });
    case 'arr/remove':
      v.arr[which] = NOT_SET_UP;
      return ok({});
  }
  return undefined;
}

// later: the page sent "Prefer: respond-async", so long work answers 202 with a job that moves on with time.
function post(session: Session, state: string, path: string, body: unknown, later = false): Reply {
  const v = session.view;
  const b = isRecord(body) ? body : {};
  if (session.auth !== 'in' && !['auth/setup', 'auth/login', 'auth/logout'].includes(path)) return { status: 401, json: { error: 'Log in first.', login: true } };
  const auth = authPost(session, path, b);
  if (auth) return auth;
  switch (path) {
    case 'setup/find':
      return ok({ found: state === 'none-found' ? [] : [{ kind: 'emby', url: 'http://172.17.0.1:8096', name: 'home', version: '4.10.2.0' }] });
    case 'setup/libraries':
      return b.adminPassword === 'wrong' ? fail(403, 'Emby refused the sign-in. Check the name and password.') : ok(SETUP_LIBRARIES);
    case 'setup/server':
      if (state === 'existing-admin') return fail(409, 'Your Emby already has an administrator called mediapeer. MediaPeer never changes an administrator: rename that user in Emby, then try again.');
      if (state === 'existing-user' && b.adoptUserId !== EXISTING_USER.id) return ok({ state: 'confirm-adopt', user: EXISTING_USER });
      v.server = { state: 'linked', kind: b.kind === 'jellyfin' ? 'jellyfin' : 'emby', url: String(b.url), sharedLibraryIds: b.sharedLibraryIds as string[] };
      return ok({ state: 'linked' });
    case 'folders/check':
      if (v.folders.state !== 'no-share') v.folders = { state: 'found' };
      return ok(v.folders);
    case 'tailscale/login':
      v.tailscale = { state: 'needs-login', loginUrl: TS_LINK };
      return ok(v.tailscale);
    case 'tailscale/logout':
      v.tailscale = { state: 'needs-login' };
      return ok(v.tailscale);
    case 'pair/code':
      v.invite = { expiresAt: new Date(Date.now() + 24 * 3_600_000).toISOString() };
      return ok({ code: 'MPA4-7KQ2-9XDB-3RTN-8QWA-LM2C', expiresAt: v.invite.expiresAt });
    case 'pair/redeem':
      if (String(b.code).toLowerCase().includes('bad')) return fail(400, 'That code has a typo. Check it and try again.');
      if (String(b.code).toLowerCase().includes('nobody')) {
        const link: FriendLink = { state: 'not-shared', acceptedYours: false };
        return { status: 502, json: { error: linkProblem(link), reason: 'unreachable', link } };
      }
      // The first friend is Alex; one more is Riley, whose titles the first sync with them has not read yet. Called as
      // the page calls it, it is the pair job.
      {
        const pair = () => {
          if (v.friends.length) return (v.friends = [...v.friends, { ...RILEY, online: null, titles: { movies: 0, shows: 0, episodes: 0 } }]), { state: 'paired', friend: RILEY.name, id: RILEY.id };
          v.friends = [alex(true)];
          v.lastSync = { at: new Date().toISOString(), ok: true, problems: [] };
          v.titles = { writing: false, ...counts };
          return { state: 'paired', friend: FRIEND, id: ALEX.id };
        };
        return later ? startJob(session, 'pair', () => void pair()) : ok(pair());
      }
    case 'link/check':
      return v.friends.length || typeof b.code === 'string' ? ok(linkOf(state, v, b.friend)) : fail(409, 'Not paired yet.');
    case 'sync':
      if (later) {
        return startJob(session, 'sync', () => {
          v.friends = v.friends.map((f) => ({ ...f, online: true }));
          v.lastSync = { at: new Date().toISOString(), ok: true, problems: [] };
        });
      }
      if (LINKS[state]) return ok({});
      v.friends = v.friends.map((f) => ({ ...f, online: true }));
      v.lastSync = { at: new Date().toISOString(), ok: true, problems: [] };
      return ok({});
    case 'write-mode':
      if (later) return startJob(session, 'add', () => (v.titles = { ...v.titles, writing: true, movieLibraryId: String(b.movieLibraryId), tvLibraryId: String(b.tvLibraryId) }));
      v.titles = { ...v.titles, writing: true, movieLibraryId: String(b.movieLibraryId), tvLibraryId: String(b.tvLibraryId) };
      return ok({ writeMode: { state: 'writing' } });
    // The friend goes when the job ends; titles only they gave go with them, the view's counts with them.
    case 'friends/remove': {
      const gone = v.friends.find((f) => f.id === b.friend);
      if (!gone) return fail(404, 'No friend has that id.');
      return startJob(session, 'remove', () => {
        v.friends = v.friends.filter((f) => f.id !== gone.id);
        const t = v.titles;
        v.titles = { ...t, movies: t.movies - gone.titles.movies, shows: t.shows - gone.titles.shows, episodes: t.episodes - gone.titles.episodes };
      });
    }
    // The start page's token check: a token with "bad" in it is an account with devices of its own, one with "slow" in it
    // waits (see the server below).
    case 'group/check':
      if (String(b.token).includes('bad')) return fail(502, 'This Tailscale account already has your own devices. Use a new account made for the group. MediaPeer changed nothing in it.');
      return ok({ login: typeof b.email === 'string' ? b.email : null });
    case 'group/preview':
      return ok({ group: "Alex's group", by: 'Alex', members: ['Alex', 'Sam'], rejoin: false, outside: [] });
    case 'group/invite':
      return ok({ code: 'MPG1-fVLLbtswEPyVgGdbIJcUJerm2E0aIHGLOuilKAqKWtZE9HBJyk0Q5N-7suK0QZE9zezuDGdfmFtuoXH-WxJu-gzrJVpWX-1BPIKAhYS41zZcf2MbaoOh6thaq1jR-sNFLpSE5LnkjVv1iT0', expiresAt: new Date(NOW + 24 * 3_600_000).toISOString() });
    // Starting and joining show the group at once, as it is arriving (groupRun.ts), until the job ends.
    case 'group/start':
    case 'group/join':
      v.group = {
        ...groupOf(false),
        name: "Alex's group",
        me: 'arriving-0' as MemberId,
        admin: path.endsWith('start'),
        members: (path.endsWith('start') ? [member('arriving-0', 'Sam', { admin: true })] : [member('arriving-1', 'Alex', { online: null }), member('arriving-2', 'Riley', { online: null }), member('arriving-0', 'Sam', { invitedBy: 'Alex' })]) as GroupView['members'],
        lines: [],
        canInvite: false,
        network: 'unknown',
        arriving: { kind: path.endsWith('start') ? 'start' : 'join', by: 'Alex' },
      };
      v.groupOffers = [];
      return startJob(session, 'group', () => {
        v.group = { ...groupOf(true), members: [member(ME, 'Sam', { admin: true })], lines: [{ kind: 'started', at: new Date().toISOString(), member: 'Sam', by: 'Sam' }] as GroupView['lines'] };
        v.groupOffers = [];
      });
    case 'group/move':
      return startJob(session, 'group', () => {
        v.group = { ...groupOf(true), members: [member(ME, 'Sam', { admin: true })], lines: [{ kind: 'started', at: new Date().toISOString(), member: 'Sam', by: 'Sam' }] as GroupView['lines'] };
        v.groupOffers = [];
      });
    case 'group/offers/decline':
      v.groupOffers = [];
      return ok({});
    case 'group/remove':
      return startJob(session, 'group', () => {
        if (v.group) v.group = { ...v.group, members: v.group.members.filter((m) => m.id !== b.member) };
      });
    case 'group/leave':
      return startJob(session, 'group', () => (v.group = null));
    case 'group/admins':
      if (v.group) v.group = { ...v.group, members: v.group.members.map((m) => (m.id === b.member ? { ...m, admin: true } : m)) };
      return ok({});
    case 'group/account/reveal':
      return v.group?.admin ? ok({ email: v.group.account, password: 'purple-otter-41-lamp' }) : fail(409, 'This MediaPeer keeps no group login: only group admins do.');
    case 'group/account':
      if (v.group) v.group = { ...v.group, account: String(b.email) };
      return ok({});
    case 'unhook':
      if (later) {
        const was = v.titles;
        v.titles = { ...was, writing: false };
        return startJob(session, 'unhook', () => (v.titles = { writing: false, movies: was.movies, shows: was.shows, episodes: was.episodes }));
      }
      v.titles = { writing: false, movies: v.titles.movies, shows: v.titles.shows, episodes: v.titles.episodes };
      return ok({ foldersRemoved: 2, filesRemoved: 1281, refused: [] });
    case 'saves': {
      if (typeof b.itemKey === 'string') {
        const movie = session.library.movies.find((m) => m.key === b.itemKey);
        if (!movie) return fail(404, 'No pointer has that item key.');
        movie.copy = 'queued';
        v.kept = [keptMovie(movie.key, `${movie.title} (${movie.year})`, [], { state: 'queued' }), ...v.kept];
        return ok({ itemKey: movie.key, status: { state: 'queued' } });
      }
      const show = session.library.shows.find((s) => s.key === b.showKey);
      if (!show) return fail(404, 'No show has that key.');
      const seasons = show.seasons.filter((s) => b.season === undefined || s.season === b.season);
      const queued = seasons.reduce((n, s) => n + s.episodes, 0);
      show.savedEpisodes += queued;
      return ok({ queued });
    }
    // A movie or an episode by its key, or a show's episodes by the show's key; only finished copies go.
    case 'saves/release': {
      const rows = v.kept.filter((r) => (r.itemKey === b.key || r.showKey === b.key) && r.copy.state === 'saved');
      if (rows.length === 0) return fail(404, "No copy of that title is in MediaPeer's folder.");
      if (rows.some((r) => r.itemKey === LOST)) return fail(409, `${FRIEND} no longer has it, so the copy stays.`);
      const going = rows.filter((r) => r.release === 'yes');
      if (going.length === 0) return fail(409, rows[0]!.release === 'hearted' ? 'Un-heart it to let it go.' : 'Radarr manages this one.');
      v.kept = v.kept.filter((r) => !going.includes(r));
      const gone = going.map((r) => (r.showKey ? removedEpisode(r.showKey, r.show, r.season, r.episode, 'stream-instead', 0) : removedMovie(r.itemKey, r.title, 'stream-instead', 0)));
      v.removed = [...gone, ...v.removed];
      for (const r of gone) if (r.showKey) v.otherEpisodes[r.showKey] = [...(v.otherEpisodes[r.showKey] ?? []).filter((e) => e.season !== r.season || e.episode !== r.episode), asOther(r)].sort((a, b) => a.season - b.season || a.episode - b.episode);
      v.saving = withRoom({ ...v.saving, usedBytes: usedBy(v.kept) });
      return ok({ releasing: going.map((r) => r.itemKey) });
    }
    case 'asks':
      v.asks = v.asks.filter((a) => a.itemKey !== b.itemKey);
      return ok({ state: b.answer });
    case 'fill': {
      if (v.arr.sonarr.state !== 'set-up') return fail(409, 'Set up Sonarr in Settings first.');
      const fill = { state: 'asked' as const, askedAt: new Date(NOW).toISOString(), note: 'Sonarr is searching for it.' };
      for (const list of Object.values(v.otherEpisodes)) for (const [i, e] of list.entries()) if (e.state === 'missing' && e.itemKey === b.itemKey) list[i] = { ...e, fill };
      return ok({ itemKey: b.itemKey, ...fill });
    }
    case 'settings':
      if (isRecord(b.protect)) v.protect = { ...v.protect, ...(b.protect as object) };
      if (isRecord(b.save)) v.saving = withRoom({ ...v.saving, settings: { ...v.saving.settings, ...(b.save as object) } });
      if (isRecord(b.access)) {
        if (b.access.tailscaleOnly === true) return fail(409, 'Open this page over Tailscale first, then turn this on.');
        v.access = { tailscaleOnly: false };
      }
      return ok({ protect: v.protect, save: v.saving.settings, access: v.access });
    case 'titles/move': {
      if (!v.titles.writing) return fail(409, "Add your friend's titles first.");
      const kinds = { movieLibraryId: 'movies', tvLibraryId: 'tvshows' } as const;
      for (const [field, type] of Object.entries(kinds)) {
        if (!LIBRARIES.some((l) => l.id === b[field] && l.collectionType === type)) return fail(400, `${String(b[field])} is not a ${type} library on your server.`);
      }
      if (later) return startJob(session, 'move', () => (v.titles = { ...v.titles, movieLibraryId: String(b.movieLibraryId), tvLibraryId: String(b.tvLibraryId) }));
      v.titles = { ...v.titles, movieLibraryId: String(b.movieLibraryId), tvLibraryId: String(b.tvLibraryId) };
      return ok({ movieLibraryId: v.titles.movieLibraryId, tvLibraryId: v.titles.tvLibraryId });
    }
    case 'sharing':
      if (v.server.state === 'linked') v.server.sharedLibraryIds = b.sharedLibraryIds as string[];
      return ok({ sharedLibraryIds: b.sharedLibraryIds });
  }
  return fail(404, 'Not found.');
}

// The details block of Send feedback for a state, as GET /api/feedback/details builds it from a store like it.
export function detailsFor(v: View): string {
  const copies: Record<CopyKind, number> = { forever: 0, hearted: 0, watching: 0 };
  for (const r of v.kept) if (r.copy.state !== 'none') copies[r.kind]++;
  return detailsText({
    mediapeer: '0.1.0',
    node: '22.18.0',
    os: 'linux',
    server: v.server.state === 'linked' ? { kind: v.server.kind, version: v.server.kind === 'emby' ? '4.10.2.0' : '10.11.5' } : null,
    friends: v.friends.map((f) => ({ server: { kind: 'jellyfin', version: '10.11.5' }, online: f.online })),
    linked: v.server.state === 'linked',
    writing: v.titles.writing,
    radarr: v.arr.radarr.state === 'set-up',
    sonarr: v.arr.sonarr.state === 'set-up',
    quickSeconds: 60,
    login: true,
    tailscaleOnly: v.access.tailscaleOnly,
    lastSync: v.lastSync && { at: v.lastSync.at, tookMs: 3240, problems: v.lastSync.problems.map((p) => scrub(p, [FRIEND.toLowerCase()])) },
    titles: { movies: v.titles.movies, shows: v.titles.shows, episodes: v.titles.episodes },
    copies,
    asksOpen: v.asks.filter((a) => a.state === 'open').length,
  });
}

function get(session: Session, path: string): Reply {
  if (path === 'auth') return ok(session.auth === 'in' ? { state: 'in', user: session.login.user } : { state: session.auth });
  if (session.auth !== 'in') return { status: 401, json: { error: 'Log in first.', login: true } };
  if (path === 'view') {
    advance(session);
    return ok(session.view);
  }
  if (path === 'library') return ok(session.library);
  if (path === 'duplicates') return ok(session.duplicates);
  if (path === 'libraries') return ok(LIBRARIES);
  if (path === 'users') return ok(USERS);
  if (path === 'feedback/details') return ok({ repo: FEEDBACK_REPO, details: detailsFor(session.view) });
  const leaving = /^group\/members\/([^/]+)\/removal$/.exec(path);
  if (leaving) {
    const m = session.view.group?.members.find((x) => x.id === leaving[1]);
    const f = session.view.friends.find((x) => x.id === m?.friend);
    return m ? ok({ id: m.id, name: m.name, leaving: f ? f.titles.movies + f.titles.episodes : 0, staying: 0, copies: 0, asking: 0 }) : fail(404, 'No member has that id.');
  }
  const removal = /^friends\/([^/]+)\/removal$/.exec(path);
  if (removal) return removalOf(session.view, removal[1]!);
  return fail(404, 'Not found.');
}

// GET /api/friends/<id>/removal: the titles only they give leave (movies and episodes), the ones another friend also
// gives stay, and every saved copy stays; two hearted titles with no copy would be asked about.
function removalOf(v: View, id: string): Reply {
  const friend = v.friends.find((f) => f.id === id);
  if (!friend) return fail(404, 'No friend has that id.');
  const leaving = friend.titles.movies + friend.titles.episodes;
  const staying = v.friends.length > 1 ? 4_219 : 0;
  const copies = v.kept.filter((r) => r.copy.state === 'saved').length;
  return ok({ id, name: friend.name, leaving, staying, copies, asking: leaving ? 2 : 0 });
}

function posterSvg(title: string, key: string): string {
  const hue = [...key].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);
  const words = title.replace(/[&<>"']/g, '').split(' ');
  const lines = words.reduce<string[]>((acc, w) => ((acc.at(-1) ?? '').length + w.length < 12 && acc.length ? [...acc.slice(0, -1), `${acc.at(-1)} ${w}`] : [...acc, w]), []);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 300"><defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="hsl(${hue} 55% 38%)"/><stop offset="1" stop-color="hsl(${(hue + 40) % 360} 60% 14%)"/></linearGradient></defs><rect width="200" height="300" fill="url(#g)"/>${lines
    .map((l, i) => `<text x="100" y="${200 + i * 26}" font-family="Georgia,serif" font-size="22" font-weight="700" fill="#fff" text-anchor="middle">${l}</text>`)
    .join('')}</svg>`;
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : undefined;
}

function sendJson(res: ServerResponse, { status, json }: Reply) {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(json));
}

export function startFixture(port = 0, defaultState = process.env.MP_FIXTURE_STATE ?? 'full'): Promise<Server> {
  const sessions = new Map<string, Session>();
  const sessionFor = (state: string): Session => {
    let s = sessions.get(state);
    if (!s) {
      const auth = state === 'first-visit' ? 'setup' : state === 'logged-out' ? 'login' : 'in';
      const view = STATES[state]!();
      sessions.set(state, (s = { view, library: makeLibrary(undefined, undefined, view.friends.length > 1 ? [ALEX, RILEY] : [ALEX]), duplicates: heldTwiceIn(state, view), posts: [], auth, login: { user: 'Sam', password: 'correct horse' }, posters: { calls: 0, now: 0, most: 0, asked: new Set() } }));
    }
    return s;
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://fixture');
    const [first, ...rest] = url.pathname.slice(1).split('/');
    const [state, parts] = first && first in STATES ? [first, rest] : [defaultState, [first ?? '', ...rest]];
    const path = parts.join('/');
    const session = sessionFor(state);
    try {
      if (path === '' || path === 'index.html') {
        res.writeHead(200, { 'content-type': CONTENT_TYPES['.html']! }).end(await readFile(join(WEB, 'index.html')));
      } else if (path.startsWith('web/')) {
        const file = normalize(join(WEB, path.slice(4)));
        if (!file.startsWith(WEB)) return sendJson(res, fail(403, 'No.'));
        res.writeHead(200, { 'content-type': CONTENT_TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' }).end(await readFile(file));
      } else if (path.startsWith('api/poster/')) {
        const key = decodeURIComponent(path.slice('api/poster/'.length));
        const t = [...session.library.movies, ...session.library.shows].find((x) => x.key === key);
        const p = session.posters;
        const first = !p.asked.has(key);
        p.calls++;
        p.asked.add(key);
        p.most = Math.max(p.most, ++p.now);
        // A friend's MediaPeer takes its time (MP_FIXTURE_POSTER_MS); in posters-flaky it fails each poster once.
        await new Promise((r) => setTimeout(r, Number(process.env.MP_FIXTURE_POSTER_MS ?? 0)));
        p.now--;
        if (!t || Number(key.split(':')[2]) % 7 === 3) return sendJson(res, fail(404, 'No poster.'));
        if (state === 'posters-flaky' && first) return sendJson(res, fail(503, "Alex's MediaPeer did not answer."));
        res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'max-age=86400' }).end(posterSvg(t.title, key));
      } else if (path === '__posters') {
        sendJson(res, ok({ calls: session.posters.calls, most: session.posters.most, asked: session.posters.asked.size }));
      } else if (path === '__posts') {
        sendJson(res, ok(session.posts));
      } else if (path.startsWith('api/') && req.method === 'POST') {
        const contentType = req.headers['content-type'];
        const body = await readBody(req);
        session.posts.push({ path: path.slice(4), contentType, body });
        if (!contentType?.startsWith('application/json')) return sendJson(res, fail(415, 'Send JSON.'));
        if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) return sendJson(res, fail(403, 'Wrong origin.'));
        // A check of the link takes seconds, so its steps show while it runs (MP_FIXTURE_LINK_MS).
        const slow = ['pair/redeem', 'link/check'].includes(path.slice(4)) ? Number(process.env.MP_FIXTURE_LINK_MS ?? 150) : path === 'api/group/check' && JSON.stringify(body).includes('slow') ? 60_000 : 150;
        await new Promise((r) => setTimeout(r, slow));
        const reply = post(session, state, path.slice(4), body, /respond-async/.test(String(req.headers.prefer ?? '')));
        if (reply.status === 202) res.setHeader('preference-applied', 'respond-async');
        sendJson(res, reply);
      } else if (path.startsWith('api/')) {
        sendJson(res, get(session, path.slice(4)));
      } else {
        sendJson(res, fail(404, 'Not found.'));
      }
    } catch (err) {
      sendJson(res, fail(500, (err as Error).message));
    }
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const server = await startFixture(Number(process.argv[2] ?? 8790));
  const address = server.address();
  console.log(`fixture on http://127.0.0.1:${typeof address === 'object' && address ? address.port : '?'}/ states: ${Object.keys(STATES).join(', ')}`);
}
