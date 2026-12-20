// The TRaSH minimum in Radarr and Sonarr (docs/reference.md, "The TRaSH minimum"): TRaSH's picture-quality Unwanted
// formats in every quality profile: LQ, LQ (Release Title), BR-DISK and 3D at TRaSH's score, -10000, so such a copy is
// never grabbed; x265 (HD) at a last-resort score, so Radarr and Sonarr take a re-encode only when nothing better
// exists and swap it when a better copy appears (an x265 copy is often the only one of a rare title). The check reads
// the profiles themselves; files are only counted, for the preview. Then each app's own "search all cutoff unmet"
// runs once. MediaPeer only adds
// those formats and their score, and only the settings the block needs to work; it never touches another format, a
// score the member set, or a file. What it changed it can put back: each profile as it was, and the formats it made.
import type { ArrServer, Which } from './arr.ts';
import { ARR_NAME } from './arr.ts';
import { isRecord } from './domain.ts';
import { trashFormat } from './quality.ts';
import type { TrashFormat } from './quality.ts';

// TRaSH's score for an unwanted format, and the formats of the block, with the words a gap is told in.
export const BLOCK_SCORE = -10000;
export const BLOCK: { file: string; apps: Which[]; plain: string }[] = [
  { file: 'x265-hd', apps: ['radarr', 'sonarr'], plain: 'x265 re-encodes at HD' },
  { file: 'lq', apps: ['radarr', 'sonarr'], plain: 'Copies from poor-quality groups' },
  { file: 'lq-release-title', apps: ['radarr', 'sonarr'], plain: 'Copies with poor-quality release names' },
  { file: 'br-disk', apps: ['radarr', 'sonarr'], plain: 'Raw disc copies' },
  { file: '3d', apps: ['radarr'], plain: '3D copies' },
];
export const blockFor = (which: Which) => BLOCK.filter((b) => b.apps.includes(which)).map((b) => ({ ...b, format: trashFormat(which, b.file) }));
export const blockNames = (which: Which) => blockFor(which).map((b) => b.format.name);

// An anime profile keeps x265: TRaSH's anime profiles do not block it.
const ANIME = /anime/i;

// A quality profile as Radarr and Sonarr send it. Only these fields are read or changed; the rest go back as they came.
export type Profile = { id: number; name: string; upgradeAllowed: boolean; minFormatScore: number; cutoffFormatScore: number; formatItems: { format: number; name: string; score: number }[]; [k: string]: unknown };
export type Format = { id: number; name: string };

// What keeps a profile from the minimum. key: which:profileId:kind[:format], stable across checks.
// format: the TRaSH format is missing or scored 0. upgrades: a bad copy on disk would not be replaced. minimum: the
// profile's minimum score lets a -10000 copy through.
// score: the score a format gap gets, or the minimum a minimum gap gets; was: the score or minimum it has now.
export type Gap = { key: string; which: Which; profileId: number; profile: string; kind: 'format' | 'upgrades' | 'minimum'; format?: string; score?: number; was?: number; words: string };
// A TRaSH format the member scored themselves (not 0, not -10000): kept unless they choose Block.
export type Own = { key: string; which: Which; profileId: number; profile: string; format: string; score: number; words: string; block: boolean };
// One app as last read, or the error it answered with.
export type AppCheck = { which: Which; error?: string; profiles: { id: number; name: string; changed: boolean }[] };
// back: a profile MediaPeer changed has a gap again: something (Notifiarr or Recyclarr can) changed it back.
// files: the files on disk the block would replace, when they were counted (trashRun.ts, countFiles).
export type TrashCheck = { at: string; apps: AppCheck[]; gaps: Gap[]; own: Own[]; back: boolean; files?: Files };
// Per app: the files of titles whose profile does not block their format yet; for Sonarr the episodes and their shows.
export type Files = { at: string; radarr?: { movies: number }; sonarr?: { episodes: number; shows: number } };

// Kept in the store. block: Own keys the
// member chose Block for. snapshots: each profile as it was before MediaPeer first changed it, by which:id. created:
// the formats MediaPeer made, by id. search: the next page of "cutoff unmet" to search, while there is one.
export type TrashState = {
  check?: TrashCheck;
  block: string[];
  snapshots: Record<string, Profile>;
  created: Partial<Record<Which, number[]>>;
  // searches: each app's own "search all cutoff unmet", sent once when the minimum was put in place: its command id,
  // its status as the app last said, and when it ended. A completed one makes a recent x265 copy whose file was
  // there before it ended "best available" (quality.ts).
  searches?: Partial<Record<Which, Search>>;
};
export type Search = { id: number; startedAt: string; status: string; endedAt?: string };
// The apps' own commands: Radarr's Wanted, Cutoff Unmet, Search All, and Sonarr's, as their pages send them.
export const CUTOFF_SEARCH: Record<Which, Record<string, unknown>> = {
  radarr: { name: 'CutoffUnmetMoviesSearch', filterKey: 'monitored', filterValue: 'true' },
  sonarr: { name: 'CutoffUnmetEpisodeSearch', monitored: true },
};
export const NO_TRASH: TrashState = { block: [], snapshots: {}, created: {} };

const where = (which: Which, p: { name: string }) => `${p.name} (${ARR_NAME[which]})`;
const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

// The score x265 (HD) gets in a profile: just above its minimum, so an x265 copy comes in only when nothing better
// does, and is upgraded when a better one appears (with -1500, -1000). A profile whose minimum is 0 or more (TRaSH's)
// chose strict: there it is blocked at -10000. A minimum MediaPeer raises (see minimum) counts as raised.
export function lastResort(p: Pick<Profile, 'minFormatScore'>): number {
  const min = Math.max(p.minFormatScore, BLOCK_SCORE + 1);
  return min < 0 ? Math.ceil((min * 2) / 3) : BLOCK_SCORE;
}

// The gaps of one app's profiles, and the TRaSH formats the member scored themselves. LQ, LQ (Release Title), BR-DISK
// and 3D are blocked when scored at TRaSH's -10000 or below the profile's minimum; x265 (HD) is in place at any
// negative score. Upgrades must be on, and the upgrade cutoff above x265's score, for a copy to be swapped.
export function gapsOf(which: Which, profiles: Profile[], formats: Format[], { block = [] }: { block?: readonly string[] } = {}): { gaps: Gap[]; own: Own[] } {
  const gaps: Gap[] = [];
  const own: Own[] = [];
  for (const p of profiles) {
    const at = where(which, p);
    const base = `${which}:${p.id}`;
    const resort = lastResort(p);
    for (const b of blockFor(which)) {
      const name = b.format.name;
      const x265 = b.file === 'x265-hd';
      if (x265 && ANIME.test(p.name)) continue;
      const id = formats.find((f) => f.name === name)?.id;
      const score = p.formatItems.find((i) => i.format === id)?.score ?? 0;
      const key = `${base}:format:${name}`;
      const target = x265 ? resort : BLOCK_SCORE;
      const missing = x265 && resort > BLOCK_SCORE ? `${b.plain} aren't held back for a better copy in ${at}` : `${b.plain} aren't blocked in ${at}`;
      if (score === 0) gaps.push({ key, which, profileId: p.id, profile: p.name, kind: 'format', format: name, score: target, was: 0, words: missing });
      else if (x265 ? score > 0 : score > BLOCK_SCORE && score >= p.minFormatScore) {
        const chosen = block.includes(key);
        own.push({ key, which, profileId: p.id, profile: p.name, format: name, score, words: `Your ${p.name} profile allows ${lower(b.plain)} on purpose (scored ${score})`, block: chosen });
        if (chosen) gaps.push({ key, which, profileId: p.id, profile: p.name, kind: 'format', format: name, score: target, was: score, words: `${missing}: you chose Block` });
      }
    }
    if (p.minFormatScore <= BLOCK_SCORE) gaps.push({ key: `${base}:minimum`, which, profileId: p.id, profile: p.name, kind: 'minimum', score: BLOCK_SCORE + 1, was: p.minFormatScore, words: `Blocked copies can still download in ${at}: its minimum score is too low` });
    if (!p.upgradeAllowed || p.cutoffFormatScore <= resort) gaps.push({ key: `${base}:upgrades`, which, profileId: p.id, profile: p.name, kind: 'upgrades', words: `Copies in ${at} aren't swapped for a better one: upgrades are off` });
  }
  return { gaps, own };
}

// The profile with its gaps closed, and nothing else: a TRaSH format at 0 (or one the member chose Block for) gets its
// score; upgrades on; the minimum raised just above -10000 only when it lets a blocked copy in; the upgrade cutoff
// raised just above x265's score only when it would stop a swap.
export function closeGaps(p: Profile, gaps: Gap[], formats: Format[]): Profile {
  const mine = gaps.filter((g) => g.profileId === p.id);
  const next: Profile = structuredClone(p);
  if (mine.some((g) => g.kind === 'minimum')) next.minFormatScore = BLOCK_SCORE + 1;
  for (const g of mine) {
    if (g.kind === 'format') {
      const f = formats.find((x) => x.name === g.format)!;
      const score = g.format === 'x265 (HD)' ? lastResort(next) : BLOCK_SCORE;
      const item = next.formatItems.find((i) => i.format === f.id);
      if (item) item.score = score;
      else next.formatItems.push({ format: f.id, name: f.name, score });
    }
    if (g.kind === 'upgrades') {
      next.upgradeAllowed = true;
      if (next.cutoffFormatScore <= lastResort(next)) next.cutoffFormatScore = lastResort(next) + 1;
    }
  }
  return next;
}

// A profile put back as its snapshot: the member's settings and scores as they were. A format taken away since leaves
// it (as one MediaPeer made, once removed); one MediaPeer made stays at 0 until it is taken away; one added since (by
// the member or another tool) keeps its score.
export function restore(snapshot: Profile, current: Profile, created: readonly number[]): Profile {
  const now = new Set(current.formatItems.map((i) => i.format));
  const before = new Set(snapshot.formatItems.map((i) => i.format));
  const kept = structuredClone(snapshot.formatItems.filter((i) => now.has(i.format))).map((i) => (created.includes(i.format) ? { ...i, score: 0 } : i));
  const since = current.formatItems.filter((i) => !before.has(i.format)).map((i) => (created.includes(i.format) ? { ...i, score: 0 } : i));
  return { ...structuredClone(snapshot), formatItems: [...kept, ...since] };
}

// A format as Radarr and Sonarr take it: TRaSH's JSON names each condition's fields in an object, the API in a list.
export function asArrFormat(f: TrashFormat) {
  return {
    name: f.name,
    includeCustomFormatWhenRenaming: false,
    specifications: f.specifications.map((s) => ({ name: s.name, implementation: s.implementation, negate: s.negate, required: s.required, fields: Object.entries(s.fields).map(([name, value]) => ({ name, value })) })),
  };
}

export class TrashRefused extends Error {}

// What this client may write, checked before a request is sent. Everything else is refused.
export type Fence = { which: Which; profiles: ReadonlySet<number>; created: readonly number[] };
export function checkTrashRequest(method: string, path: string, body: unknown, fence: Fence): void {
  if (method === 'GET') return;
  const b = isRecord(body) ? body : {};
  const id = Number(/\/(\d+)$/.exec(path)?.[1]);
  const ok = (() => {
    if (method === 'POST' && path === '/api/v3/customformat') return blockNames(fence.which).includes(b.name as string);
    if (method === 'PUT' && /^\/api\/v3\/qualityprofile\/\d+$/.test(path)) return fence.profiles.has(id) && b.id === id;
    if (method === 'DELETE' && /^\/api\/v3\/customformat\/\d+$/.test(path)) return fence.created.includes(id);
    if (method === 'POST' && path === '/api/v3/command') return JSON.stringify(b) === JSON.stringify(CUTOFF_SEARCH[fence.which]);
    return false;
  })();
  if (!ok) throw new TrashRefused(`MediaPeer's TRaSH client refused ${method} ${path}`);
}

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';
export function trashClient(which: Which, server: ArrServer, fence: Fence) {
  return async (method: Method, path: string, body?: unknown, query: Record<string, string | number> = {}): Promise<any> => {
    checkTrashRequest(method, path, body, fence);
    const url = new URL(server.url.replace(/\/+$/, '') + path);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, String(v));
    let res: Response;
    try {
      res = await fetch(url, { method, headers: { 'X-Api-Key': server.key, Accept: 'application/json', ...(body !== undefined && { 'Content-Type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
    } catch (err) {
      throw new Error(`${ARR_NAME[which]} did not answer (${(err as Error).message}).`);
    }
    const text = await res.text();
    if (!res.ok) throw new Error(`${ARR_NAME[which]} answered ${res.status} to ${method} ${path}: ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : undefined;
  };
}
