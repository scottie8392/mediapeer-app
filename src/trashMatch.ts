// The TRaSH minimum in Radarr and Sonarr (docs/reference.md, "The TRaSH minimum"): TRaSH's picture-quality Unwanted
// formats in every quality profile: LQ, LQ (Release Title), BR-DISK and 3D at TRaSH's score, -10000, so such a copy is
// never grabbed; x265 (HD) at a last-resort score, so Radarr and Sonarr take a re-encode only when nothing better
// exists and swap it when a better copy appears (an x265 copy is often the only one of a rare title). The check reads
// the profiles themselves; files are only counted, for the preview. MediaPeer only adds those formats and their score,
// and only the settings the block needs to work; it never touches another format, a score the member set, or a file.
// What it changed it records, setting by setting, with the server it changed; Undo puts back only those, and only
// where they still hold what MediaPeer set.
import type { ArrServer, Which } from './arr.ts';
import { ARR_NAME } from './arr.ts';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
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

// What keeps a profile from the minimum: a TRaSH format missing or scored 0 (0 counts as not set), or one the member
// chose Block for. key: which:profileId:format:name, stable across checks. score: the score it gets; was: what it has now.
export type Gap = { key: string; which: Which; profileId: number; profile: string; kind: 'format'; format: string; score: number; was: number; words: string };
// What a profile does that MediaPeer leaves alone and says (docs/quality-plan.md): upgrades off, so copies already
// there are not replaced; a minimum of -10000 or lower, so it accepts anything.
export type Note = { which: Which; profileId: number; profile: string; kind: 'upgrades-off' | 'accepts-all' };
// A TRaSH format the member scored themselves (not 0, not -10000), or BR-DISK at any score that lets it in: kept
// unless they choose Block.
export type Own = { key: string; which: Which; profileId: number; profile: string; format: string; score: number; words: string; block: boolean };
// One app as last read, or the error it answered with. missing: the block's formats it lacks, which Fix it makes.
export type AppCheck = { which: Which; error?: string; profiles: { id: number; name: string; changed: boolean }[]; missing?: string[] };
// back: the apps where a score MediaPeer set was changed since, and is a gap again (Notifiarr or Recyclarr can do
// this). A gap the member made by choosing Block is not one. files: the files on disk the block would replace, when
// they were counted (trashRun.ts, countFiles).
export type TrashCheck = { at: string; apps: AppCheck[]; gaps: Gap[]; own: Own[]; notes?: Note[]; back: Which[]; files?: Files };

// What the screen showed, which the Fix it press carries: each change See exact changes lists (by key, from and to),
// and the formats it said it adds, per app. Fix it writes exactly these, or nothing.
export type Shown = { changes: { key: string; was: number; score: number }[]; missing: Partial<Record<Which, string[]>> };
export const shownOf = (check: Pick<TrashCheck, 'gaps' | 'apps'>): Shown => ({
  changes: check.gaps.map((g) => ({ key: g.key, was: g.was, score: g.score })),
  missing: Object.fromEntries(check.apps.filter((a) => !a.error && a.missing?.length).map((a) => [a.which, a.missing])),
});
// A press's Shown, from the page; undefined when it is not one.
export function parseShown(raw: unknown): Shown | undefined {
  if (!isRecord(raw) || !Array.isArray(raw.changes) || !isRecord(raw.missing)) return undefined;
  const changes = raw.changes.filter((c): c is Shown['changes'][number] => isRecord(c) && typeof c.key === 'string' && Number.isSafeInteger(c.was) && Number.isSafeInteger(c.score));
  if (changes.length !== raw.changes.length) return undefined;
  const missing: Shown['missing'] = {};
  for (const [k, v] of Object.entries(raw.missing)) {
    if ((k !== 'radarr' && k !== 'sonarr') || !Array.isArray(v) || !v.every((n) => typeof n === 'string')) return undefined;
    missing[k] = v;
  }
  return { changes, missing };
}
// Whether what an app shows now is what the screen showed for it.
export function sameAsShown(which: Which, now: Shown, shown: Shown): boolean {
  const mine = (x: Shown) => JSON.stringify([x.changes.filter((c) => c.key.startsWith(`${which}:`)).map((c) => [c.key, c.was, c.score]).sort(), [...(x.missing[which] ?? [])].sort()]);
  return mine(now) === mine(shown);
}
// How the last Fix it ended, for its Done screen: the apps where every change it made succeeded, with how many formats
// it added and profiles it changed there (did), and each app where something failed, in plain words.
export type Fixed = { at: string; ok: Which[]; did?: Partial<Record<Which, { made: number; changed: number }>>; failed: { which: Which; words: string }[] };
// Per app: the files of titles whose profile does not block their format yet; for Sonarr the episodes and their shows.
// monitored: of those, the movies or episodes Radarr or Sonarr monitors, which Fix it asks them to search (Wanted).
// gaps: the gaps they were counted against (gapsKey); a count belongs only to a check with the same gaps.
export type Files = { at: string; gaps: string; radarr?: { movies: number; monitored: number }; sonarr?: { episodes: number; shows: number; monitored: number } };
export const gapsKey = (gaps: readonly Pick<Gap, 'key' | 'was' | 'score'>[]) => JSON.stringify(gaps.map((g) => [g.key, g.was, g.score]).sort());
// The titles a count found below the bar that Radarr or Sonarr monitors, which Fix it asks them to search: their ids
// there (movies in Radarr, episodes in Sonarr), and their keys in the catalog (plan.ts), so the bar knows which titles
// a search looked for.
export type Wanted = { ids: number[]; keys: string[] };
// What Radarr and Sonarr say of the titles, as last counted: unmonitored, the keys (plan.ts, itemKeys and showKeys) of
// titles they don't monitor, which their own cutoff search passes over; anime, per app, the profiles that hold an
// anime title (Sonarr's anime series type, or the anime and animation genres).
export type Titles = { at: string; unmonitored: string[]; anime: Partial<Record<Which, number[]>> };

// A value MediaPeer changed: what it was, and what MediaPeer set. Undo puts back was only while the value still
// holds set; a value changed since is the member's.
export type Was<T> = { was: T; set: T };
// What MediaPeer changed in one profile, on the server at url: the scores it set. MediaPeer writes nothing else. The
// three settings are only in a record from before 0.5.0-beta.16, whose Fix it changed them too (legacyChanges).
// legacy: the profile whole as it was before 0.5.0-beta.16's first change, until the app answers and what that Fix it
// changed is worked out from it (trashRun.ts, settle). url '': not known (the app was not connected at the upgrade),
// until the app answers and its records match (sameRecords). unsure: the formats of scores MediaPeer sent whose answer
// was lost with no read again after it, so it can't tell whether the app took them; the next read of the app keeps
// those it holds and drops the rest (trashRun.ts, settle). Undo meanwhile puts back only one that holds what was set.
export type Changed = {
  url: string;
  name: string;
  scores: ({ format: number; name: string } & Was<number>)[];
  unsure?: number[];
  upgradeAllowed?: Was<boolean>;
  minFormatScore?: Was<number>;
  cutoffFormatScore?: Was<number>;
  legacy?: Profile;
};
// The formats MediaPeer made in one app, on the server at url, by id and the TRaSH name it made them with.
export type Made = { url: string; formats: Format[] };

// Kept in the store. block: Own keys the member chose Block for. changes: what MediaPeer changed, by which:profileId.
// made: the formats MediaPeer made. note: what the last Undo found, said once (a profile deleted in Radarr since).
export type TrashState = {
  check?: TrashCheck;
  block: string[];
  changes: Record<string, Changed>;
  made: Partial<Record<Which, Made>>;
  // wanted: the titles the last count found, per app, against the gaps it counted (gapsKey), for Fix it's search.
  wanted?: { gaps: string } & Partial<Record<Which, Wanted>>;
  // searches: each app's search for better copies of the titles counted, sent when Fix it changed a score there: its
  // command id, its status as the app last said, and when it ended.
  searches?: Partial<Record<Which, Search>>;
  // looked: per app, each title a completed search looked for (its key) and when that search ended. A recent x265 copy
  // whose file was there before then is "best available" (quality.ts).
  looked?: Partial<Record<Which, Record<string, string>>>;
  // prints: each app as MediaPeer last read it at the server its records are for (printOf), so "This is the same
  // Radarr at a new address" can be held to it.
  prints?: Partial<Record<Which, Print>>;
  titles?: Titles;
  note?: string;
  fixed?: Fixed;
};
// ids and keys: the titles it searches (Wanted). A search without them is one from before 0.5.0-beta.16, the app's
// "search all cutoff unmet", which passes over a copy whose quality already meets the profile's cutoff, however low its
// format score: it looked for no title the bar knows of.
export type Search = { id: number; startedAt: string; status: string; endedAt?: string; ids?: number[]; keys?: string[] };
// Radarr's and Sonarr's own search for the titles named, as their Search buttons send it: movies or episodes by id.
// Theirs too, the decision whether a copy found is better (UpgradableSpecification): with the quality cutoff met, a
// copy of the same quality with a higher format score, while the file's score is below the cutoff score.
export const SEARCH: Record<Which, { name: string; ids: string }> = { radarr: { name: 'MoviesSearch', ids: 'movieIds' }, sonarr: { name: 'EpisodeSearch', ids: 'episodeIds' } };
export const searchBody = (which: Which, ids: readonly number[]) => ({ name: SEARCH[which].name, [SEARCH[which].ids]: [...ids] });
// Whether a command is that search, of titles among those allowed (the ones counted), each once.
export function isSearch(which: Which, body: unknown, allowed: ReadonlySet<number>): boolean {
  if (!isRecord(body)) return false;
  const { name, ids } = SEARCH[which];
  const list = body[ids];
  return (
    Object.keys(body).sort().join() === [ids, 'name'].sort().join() &&
    body.name === name &&
    Array.isArray(list) &&
    list.length > 0 &&
    new Set(list).size === list.length &&
    list.every((id) => Number.isSafeInteger(id) && allowed.has(id))
  );
}
export const NO_TRASH: TrashState = { block: [], changes: {}, made: {} };

const where = (which: Which, p: { name: string }) => `${p.name} (${ARR_NAME[which]})`;
const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

// Whether two addresses are the same Radarr or Sonarr, as MediaPeer can tell: the same URL, give or take a final slash.
export function sameServer(a: string, b: string): boolean {
  const norm = (u: string) => (URL.canParse(u) ? new URL(u).href : u).replace(/\/+$/, '');
  return a !== '' && norm(a) === norm(b);
}

// The score x265 (HD) gets in a profile: just above its minimum, so an x265 copy comes in only when nothing better
// does, and is upgraded when a better one appears (with -1500, -1000). Always a negative whole score at or above the
// minimum, never 0, so the gap closes (with -1, -1). A profile whose minimum is 0 or more (TRaSH's) chose strict:
// there it is refused at -10000, since lowering the member's minimum would let in other things they scored down on
// purpose.
export function lastResort(p: Pick<Profile, 'minFormatScore'>): number {
  const min = Math.max(p.minFormatScore, BLOCK_SCORE + 1);
  return min < 0 ? Math.min(-1, Math.max(min, Math.ceil((min * 2) / 3))) : BLOCK_SCORE;
}

// The gaps of one app's profiles, the TRaSH formats the member scored themselves, and what MediaPeer leaves alone but
// says. LQ, LQ (Release Title) and 3D get -10000 where unset; x265 (HD) its last-resort score where unset; BR-DISK
// only when the member chose Block (docs/quality-plan.md). A format is in place at -10000 or below the profile's
// minimum; x265 (HD) at any negative score.
export function gapsOf(which: Which, profiles: Profile[], formats: Format[], { block = [] }: { block?: readonly string[] } = {}): { gaps: Gap[]; own: Own[]; notes: Note[] } {
  const gaps: Gap[] = [];
  const own: Own[] = [];
  const notes: Note[] = [];
  for (const p of profiles) {
    const at = where(which, p);
    const base = `${which}:${p.id}`;
    const resort = lastResort(p);
    for (const b of blockFor(which)) {
      const name = b.format.name;
      const x265 = b.file === 'x265-hd';
      const brdisk = b.file === 'br-disk';
      if (x265 && ANIME.test(p.name)) continue;
      const id = formats.find((f) => f.name === name)?.id;
      const score = p.formatItems.find((i) => i.format === id)?.score ?? 0;
      const key = `${base}:format:${name}`;
      const target = x265 ? resort : BLOCK_SCORE;
      const missing = x265 && resort > BLOCK_SCORE ? `${b.plain} aren't held back for a better copy in ${at}` : `${b.plain} aren't blocked in ${at}`;
      const gap = (was: number, words: string): Gap => ({ key, which, profileId: p.id, profile: p.name, kind: 'format', format: name, score: target, was, words });
      const lets = x265 ? score >= 0 : score > BLOCK_SCORE && score >= p.minFormatScore;
      if (score === 0 && !brdisk) gaps.push(gap(0, missing));
      else if (lets) {
        const chosen = block.includes(key);
        const words = score === 0 ? `Your ${p.name} profile allows ${lower(b.plain)} (not scored)` : `Your ${p.name} profile allows ${lower(b.plain)} on purpose (scored ${score})`;
        own.push({ key, which, profileId: p.id, profile: p.name, format: name, score, words, block: chosen });
        if (chosen) gaps.push(gap(score, `${missing}: you chose Block`));
      }
    }
    if (!p.upgradeAllowed) notes.push({ which, profileId: p.id, profile: p.name, kind: 'upgrades-off' });
    if (p.minFormatScore <= BLOCK_SCORE) notes.push({ which, profileId: p.id, profile: p.name, kind: 'accepts-all' });
  }
  return { gaps, own, notes };
}

// The profile with its gaps closed, and nothing else: each format's score set as its gap says.
export function closeGaps(p: Profile, gaps: Gap[], formats: Format[]): Profile {
  const next: Profile = structuredClone(p);
  for (const g of gaps.filter((x) => x.profileId === p.id)) {
    const f = formats.find((x) => x.name === g.format)!;
    const item = next.formatItems.find((i) => i.format === f.id);
    if (item) item.score = g.score;
    else next.formatItems.push({ format: f.id, name: f.name, score: g.score });
  }
  return next;
}

export const SETTINGS = ['upgradeAllowed', 'minFormatScore', 'cutoffFormatScore'] as const;

// What MediaPeer changed from before to after, added to what it changed in the profile before (prev). A value changed
// again takes its value just before as was: a value the member set since is theirs. Fix it changes scores alone; a
// record from before 0.5.0-beta.16 (parseTrash) can hold a setting too.
export function changedFrom(prev: Changed | undefined, url: string, before: Profile, after: Profile): Changed {
  const next: Changed = prev ? structuredClone(prev) : { url, name: before.name, scores: [] };
  next.name = after.name;
  for (const item of after.formatItems) {
    const was = before.formatItems.find((i) => i.format === item.format)?.score ?? 0;
    if (was === item.score) continue;
    next.scores = [...next.scores.filter((s) => s.format !== item.format), { format: item.format, name: item.name, was, set: item.score }];
  }
  for (const k of SETTINGS) if (before[k] !== after[k]) (next as Record<string, unknown>)[k] = { was: before[k], set: after[k] };
  return next;
}

// A profile with MediaPeer's changes taken back: each score MediaPeer set (and, in a record from before 0.5.0-beta.16,
// each setting) goes back to what it was, only while it still holds what MediaPeer set. Everything else stays as it is
// now, the member's later edits included.
export function revert(changed: Changed, current: Profile): Profile {
  const next: Profile = structuredClone(current);
  for (const s of changed.scores) {
    const item = next.formatItems.find((i) => i.format === s.format);
    if (item && item.score === s.set) item.score = s.was;
  }
  for (const k of SETTINGS) {
    const c = changed[k];
    if (c && next[k] === c.set) (next as Record<string, unknown>)[k] = c.was;
  }
  return next;
}

// The store's TRaSH state, from any version. Before 0.5.0-beta.16 MediaPeer kept each profile whole as it was
// (snapshots) and the formats it made by id alone (created), and its Fix it changed three settings and BR-DISK at 0 too.
// A snapshot is kept in its record (legacy) until the app answers, when legacyChanges works out what that Fix it
// changed. A made format takes its name from a snapshot, else from the app when it answers. Both are taken as on the
// server connected now (urlOf), else on an unknown one ('') until the app answers and its records match.
export function parseTrash(raw: unknown, urlOf: (which: Which) => string | undefined): TrashState {
  if (!isRecord(raw)) return NO_TRASH;
  if (isRecord(raw.changes)) {
    const t = raw as TrashState;
    return t.check && !Array.isArray(t.check.back) ? { ...t, check: { ...t.check, back: [] } } : t;
  }
  const t = raw as { snapshots?: Record<string, Profile>; created?: Partial<Record<Which, number[]>>; block?: string[] } & Partial<TrashState>;
  const changes: Record<string, Changed> = {};
  for (const [key, snap] of Object.entries(t.snapshots ?? {})) changes[key] = { url: urlOf(key.split(':')[0] as Which) ?? '', name: snap.name, scores: [], legacy: snap };
  const made: Partial<Record<Which, Made>> = {};
  for (const [which, ids] of Object.entries(t.created ?? {}) as [Which, number[]][]) {
    if (!ids?.length) continue;
    const named = Object.values(t.snapshots ?? {}).flatMap((p) => p.formatItems);
    made[which] = { url: urlOf(which) ?? '', formats: ids.map((id) => ({ id, name: named.find((i) => i.format === id)?.name ?? '' })) };
  }
  const { snapshots: _s, created: _c, check: _k, ...rest } = t;
  return { ...rest, block: t.block ?? [], changes, made };
}

// What 0.5.0-beta.15's Fix it changed in a profile, from the profile as it was before (snap) and as it is now, by that
// version's own rules: a score it wrote only where the snapshot had it at 0, or the member chose Block (block); LQ, LQ
// (Release Title), BR-DISK and 3D to -10000; x265 (HD) to 2/3 of the minimum, the minimum first raised to -9999 when
// it was -10000 or lower; upgrades on where they were off; and the upgrade cutoff score just above x265's where it was
// at or below it. Each only where it still holds the value that version set. A score the member set before (LQ at
// -500) is never taken as one it wrote, and a value changed since stays theirs. Nothing found: undefined.
export function legacyChanges(which: Which, url: string, snap: Profile, now: Profile, formats: Format[], block: readonly string[] = []): Changed | undefined {
  const raised = snap.minFormatScore <= BLOCK_SCORE ? BLOCK_SCORE + 1 : snap.minFormatScore;
  const resort = raised < 0 ? Math.ceil((raised * 2) / 3) : BLOCK_SCORE;
  const changed: Changed = { url, name: now.name, scores: [] };
  for (const b of blockFor(which)) {
    if (b.file === 'x265-hd' && ANIME.test(snap.name)) continue;
    const id = formats.find((f) => f.name === b.format.name)?.id;
    const item = now.formatItems.find((i) => i.format === id);
    if (!item) continue;
    const was = snap.formatItems.find((i) => i.format === id)?.score ?? 0;
    const set = b.file === 'x265-hd' ? resort : BLOCK_SCORE;
    const wrote = was === 0 || block.includes(`${which}:${snap.id}:format:${b.format.name}`);
    if (wrote && item.score === set && was !== set) changed.scores.push({ format: item.format, name: item.name, was, set });
  }
  if (!snap.upgradeAllowed && now.upgradeAllowed) changed.upgradeAllowed = { was: false, set: true };
  if (raised !== snap.minFormatScore && now.minFormatScore === raised) changed.minFormatScore = { was: snap.minFormatScore, set: raised };
  if (snap.cutoffFormatScore <= resort && now.cutoffFormatScore === resort + 1) changed.cutoffFormatScore = { was: snap.cutoffFormatScore, set: resort + 1 };
  return changed.scores.length || SETTINGS.some((k) => changed[k]) ? changed : undefined;
}

// An app as MediaPeer can recognise it again: every profile by id and name, and every custom format by id, name and
// a hash of its conditions. Two fresh installs look alike; once either is set up, they differ.
export type Print = { profiles: [number, string][]; formats: [number, string, string][] };
type RawFormat = Format & { specifications?: { name?: string; implementation?: string; negate?: boolean; required?: boolean; fields?: unknown }[] };
const specsOf = (f: RawFormat) => {
  const fields = (x: unknown) => (Array.isArray(x) ? x.map((y) => [y?.name, y?.value]) : Object.entries(isRecord(x) ? x : {}));
  const specs = (f.specifications ?? []).map((c) => [c.name, c.implementation, Boolean(c.negate), Boolean(c.required), fields(c.fields)]);
  return createHash('sha256').update(JSON.stringify(specs)).digest('hex').slice(0, 16);
};
export function printOf(profiles: Profile[], formats: Format[]): Print {
  return {
    profiles: profiles.map((p): [number, string] => [p.id, p.name]).sort((a, b) => a[0] - b[0]),
    formats: (formats as RawFormat[]).map((f): [number, string, string] => [f.id, f.name, specsOf(f)]).sort((a, b) => a[0] - b[0]),
  };
}

// Whether the app read now is the one MediaPeer's records in it are for, for "This is the same Radarr at a new
// address". A record from before 0.5.0-beta.16 holds each profile whole as it was: every one of them must be there
// under the same id and name, and the app's custom formats must be exactly the ones those profiles listed, by id and
// name, with the formats MediaPeer made then. Every other record is held to the app as MediaPeer last read it at the
// recorded server (Print): the same profiles and the same formats, conditions included. Undefined when it is the
// same; else what does not match, in plain words.
export function notSameApp(which: Which, changes: [string, Changed][], made: Made | undefined, print: Print | undefined, profiles: Profile[], formats: Format[]): string | undefined {
  const app = ARR_NAME[which];
  if (!changes.length && !made) return `MediaPeer has no changes in ${app} to move`;
  const legacy = changes.filter(([, c]) => c.legacy);
  for (const [key, c] of legacy) {
    const id = Number(key.split(':')[1]);
    const p = profiles.find((x) => x.id === id);
    if (!p || p.name !== c.name) return `the profile ${c.name} MediaPeer changed isn't on this ${app}${p ? ` (profile ${id} is ${p.name} here)` : ''}`;
  }
  if (legacy.length) {
    const was = new Map<number, string>();
    for (const [, c] of legacy) for (const i of c.legacy!.formatItems) was.set(i.format, i.name);
    for (const m of made?.formats ?? []) was.set(m.id, m.name);
    for (const f of formats) {
      if (!was.has(f.id)) return `this ${app} has a custom format (${f.name}) the ${app} MediaPeer changed didn't have`;
      const name = was.get(f.id)!;
      if (name ? name !== f.name : !blockNames(which).includes(f.name)) return `custom format ${f.id} is ${f.name} here, not ${name || "one of the TRaSH formats MediaPeer added"}`;
    }
    const gone = [...was].find(([id]) => !formats.some((f) => f.id === id));
    if (gone) return `the custom format ${gone[1] || gone[0]} isn't on this ${app}`;
  }
  if (changes.length === legacy.length && !(made && !legacy.length)) return undefined;
  if (!print) return `MediaPeer kept no picture of the ${app} it changed to compare this one with`;
  const now = printOf(profiles, formats);
  const differ = <T extends unknown[]>(a: T[], b: T[], words: (x: T) => string) => {
    const one = a.find((x) => !b.some((y) => isDeepStrictEqual(x, y))) ?? b.find((y) => !a.some((x) => isDeepStrictEqual(x, y)));
    return one && words(one);
  };
  return (
    differ(print.profiles, now.profiles, ([id, name]) => `its profiles differ (${name}, id ${id}, is on one ${app} only)`) ??
    differ(print.formats, now.formats, ([id, name]) => `its custom formats differ (${name}, id ${id}, is not the same on both)`)
  );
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
// An answer from Radarr or Sonarr that was not a success; status: none when it did not answer at all.
export class ArrFailed extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

// What this client may write, checked before a request is sent. Everything else is refused. url: the server
// MediaPeer's record is for; at: the server the request would go to. A write to another server is refused. A profile
// is written only as it was just read (read), with the scores of the block's formats changed and nothing else; scores:
// the formats an Undo puts back too (those its record holds); settings: the settings an Undo of a record from before
// 0.5.0-beta.16 may put back. A format is made only as the TRaSH Guides' own, field for field. search: the titles a
// search may name, those counted below the bar (Wanted); none, no search.
export type Setting = (typeof SETTINGS)[number];
export type Fence = { which: Which; url: string; profiles: ReadonlySet<number>; made: readonly number[]; settings?: readonly Setting[]; scores?: readonly number[]; search?: ReadonlySet<number> };
export function scoresOnly(which: Which, read: Profile, next: unknown, { settings = [], scores = [] }: { settings?: readonly Setting[]; scores?: readonly number[] } = {}): boolean {
  if (!isRecord(next) || !Array.isArray(next.formatItems)) return false;
  const names = blockNames(which);
  const may = (i: Record<string, unknown>) => names.includes(i.name as string) || scores.includes(i.format as number);
  const strip = (p: Record<string, unknown>) => {
    const rest: Record<string, unknown> = { ...p, formatItems: (p.formatItems as Record<string, unknown>[]).map((i) => (isRecord(i) && may(i) ? { ...i, score: 0 } : i)) };
    for (const k of settings) delete rest[k];
    return rest;
  };
  return isDeepStrictEqual(strip(read), strip(next));
}
// Whether a format to be made is exactly one of the block's, as asArrFormat makes it from the TRaSH Guides' JSON.
export const isBlockFormat = (which: Which, body: unknown) => blockFor(which).some((b) => isDeepStrictEqual(body, asArrFormat(b.format)));
export function checkTrashRequest(method: string, path: string, body: unknown, fence: Fence, at: string, read?: Profile): void {
  if (method === 'GET') return;
  if (!sameServer(fence.url, at)) throw new TrashRefused(`MediaPeer's TRaSH client refused ${method} ${path}: ${at} is not the server MediaPeer changed (${fence.url})`);
  const b = isRecord(body) ? body : {};
  const id = Number(/\/(\d+)$/.exec(path)?.[1]);
  const ok = (() => {
    if (method === 'POST' && path === '/api/v3/customformat') return isBlockFormat(fence.which, body);
    if (method === 'PUT' && /^\/api\/v3\/qualityprofile\/\d+$/.test(path)) return fence.profiles.has(id) && b.id === id && read?.id === id && scoresOnly(fence.which, read, body, fence);
    if (method === 'DELETE' && /^\/api\/v3\/customformat\/\d+$/.test(path)) return fence.made.includes(id);
    if (method === 'POST' && path === '/api/v3/command') return isSearch(fence.which, body, fence.search ?? new Set());
    return false;
  })();
  if (!ok) throw new TrashRefused(`MediaPeer's TRaSH client refused ${method} ${path}`);
}

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';
// A client that keeps each profile as it last read it, so a write can be held to it (scoresOnly).
export function trashClient(which: Which, server: ArrServer, fence: Fence) {
  const read = new Map<number, Profile>();
  return async (method: Method, path: string, body?: unknown, query: Record<string, string | number> = {}): Promise<any> => {
    checkTrashRequest(method, path, body, fence, server.url, read.get(Number(/\/qualityprofile\/(\d+)$/.exec(path)?.[1])));
    const url = new URL(server.url.replace(/\/+$/, '') + path);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, String(v));
    let res: Response;
    try {
      res = await fetch(url, { method, headers: { 'X-Api-Key': server.key, Accept: 'application/json', ...(body !== undefined && { 'Content-Type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
    } catch (err) {
      throw new ArrFailed(`${ARR_NAME[which]} did not answer (${(err as Error).message}).`);
    }
    const text = await res.text();
    if (!res.ok) throw new ArrFailed(`${ARR_NAME[which]} answered ${res.status} to ${method} ${path}: ${text.slice(0, 300)}`, res.status);
    const answer = text ? JSON.parse(text) : undefined;
    if (method === 'GET' && /^\/api\/v3\/qualityprofile(\/\d+)?$/.test(path)) for (const p of [answer].flat()) if (isRecord(p) && typeof p.id === 'number') read.set(p.id, structuredClone(p) as Profile);
    return answer;
  };
}
