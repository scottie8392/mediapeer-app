import { readFileSync } from 'node:fs';
import type { Catalog, DryRun, FriendId, Item, NotShared, Quality } from './domain.ts';
import { itemKeys, showKeys } from './plan.ts';

// The quality bar (docs/reference.md, "Quality bar"): a copy fails when it is one of the TRaSH Guides' unwanted
// formats, or so compressed that it cannot be a good file. Old and SD copies pass: only the formats in BAR fail them.
// The formats are TRaSH's own JSON, copied into src/trash by scripts/trash-refresh.ts.

export type App = 'radarr' | 'sonarr';

// One condition of a TRaSH custom format, as Radarr and Sonarr read it.
type Spec = { name: string; implementation: string; negate: boolean; required: boolean; fields: { value: unknown } };
export type TrashFormat = { trash_id: string; name: string; trash_scores?: Record<string, number>; specifications: Spec[] };

// The formats the bar holds a copy to, each with its plain reason: TRaSH's unwanted formats that are about the
// picture. Formats about trust or naming (No-RlsGroup, Obfuscated, Retags, Scene, Bad Dual Groups) are left out, so an
// old SD copy with no group in its name passes. Upscaled is left out too: an SD show broadcast in HD, such as classic
// Doctor Who as HDTV-720p, matches it and must stay. The x265 one is TRaSH's "Golden Rule" for HD: an x265 copy at
// 720p or 1080p fails; the bar lets an HDR or Dolby Vision one, and anime, through.
const BAR: { file: string; apps: App[]; why: string }[] = [
  { file: 'x265-hd', apps: ['radarr', 'sonarr'], why: 'Re-encoded in x265 at HD' },
  { file: 'lq', apps: ['radarr', 'sonarr'], why: 'From a low-quality release group' },
  { file: 'lq-release-title', apps: ['radarr', 'sonarr'], why: 'A poor-quality release name' },
  { file: 'br-disk', apps: ['radarr', 'sonarr'], why: 'A raw disc copy that does not play' },
  { file: '3d', apps: ['radarr'], why: 'A 3D copy' },
];

export function trashFormat(app: App, file: string): TrashFormat {
  return JSON.parse(readFileSync(new URL(`trash/${app}/${file}.json`, import.meta.url), 'utf8'));
}

// A condition made ready to test: the regex compiled once, as Radarr does, without case.
type Test = { implementation: string; negate: boolean; required: boolean; regex?: RegExp; value?: number };
type Rule = { name: string; why: string; tests: Test[] };

function compile(format: TrashFormat): Test[] {
  return format.specifications.map((s) => {
    const value = s.fields.value;
    return {
      implementation: s.implementation,
      negate: s.negate,
      required: s.required,
      ...(typeof value === 'string' ? { regex: new RegExp(value, 'i') } : { value: Number(value) }),
    };
  });
}

const RULES: Record<App, Rule[]> = { radarr: [], sonarr: [] };
for (const { file, apps, why } of BAR) for (const app of apps) {
  const format = trashFormat(app, file);
  RULES[app].push({ name: format.name, why, tests: compile(format) });
}

// What Radarr and Sonarr read in a release name, and the facts the server measured.
type Parsed = { title: string; group?: string; resolution?: number };

// A release group: the end after the last "-", or the last [ ] tag, when it is not part of a quality such as WEB-DL.
const NOT_GROUPS = /^(dl|rip|dlrip|hd|ray|\d{3,4}[pi]|x26[45]|h26[45])$/i;
export function releaseGroup(release: string): string | undefined {
  const dash = /-([a-z0-9]+(?:[._][a-z0-9]+)*)(?:\[[^\]]*\])?$/i.exec(release)?.[1];
  if (dash && !NOT_GROUPS.test(dash)) return dash;
  const tag = /\[([a-z0-9]+(?:\.[a-z0-9]+)?)\]$/i.exec(release)?.[1];
  return tag && !NOT_GROUPS.test(tag) ? tag : undefined;
}

// The picture's lines in the name ("1080p", "4K"), else from the measured size: a wide film at 1920x800 is 1080p.
export function resolutionOf(q: Quality): number | undefined {
  const named = /\b(2160|1080|720|576|480)[pi]\b/i.exec(q.release ?? '')?.[1] ?? (/\b(4k|uhd)\b/i.test(q.release ?? '') ? '2160' : undefined);
  if (named) return Number(named);
  const { width = 0, height = 0 } = q;
  if (width === 0 && height === 0) return undefined;
  if (height >= 1600 || width >= 3200) return 2160;
  if (height >= 900 || width >= 1800) return 1080;
  if (height >= 650 || width >= 1200) return 720;
  if (height >= 540 || width >= 1000) return 576;
  return 480;
}

// One condition, as Radarr tests it: the regex on the title or group, or the resolution; then negate.
function holds(test: Test, p: Parsed): boolean {
  const hit = (() => {
    switch (test.implementation) {
      case 'ReleaseTitleSpecification':
        return test.regex!.test(p.title);
      case 'ReleaseGroupSpecification':
        return p.group !== undefined && test.regex!.test(p.group);
      case 'ResolutionSpecification':
        return p.resolution === test.value;
    }
    return false;
  })();
  return test.negate ? !hit : hit;
}

// Radarr's rule: the conditions of each kind form a group; a group matches when none of its required ones fails and
// at least one holds; the format matches when every group does.
function matches(tests: Test[], p: Parsed): boolean {
  const kinds = new Map<string, boolean[][]>();
  for (const t of tests) {
    const group = kinds.get(t.implementation) ?? [];
    group.push([t.required, holds(t, p)]);
    kinds.set(t.implementation, group);
  }
  return [...kinds.values()].every((g) => !g.some(([required, ok]) => required && !ok) && g.some(([, ok]) => ok));
}

// The lowest video bit rate, in kbit/s, a copy at this resolution may have; below it the picture is starved. Set low
// on purpose: a cartoon or a TV episode from a streaming service is still well above it. SD has no floor.
const FLOOR_KBPS: Record<number, { hevc: number; other: number }> = {
  2160: { hevc: 4_000, other: 6_000 },
  1080: { hevc: 1_000, other: 1_500 },
  720: { hevc: 500, other: 800 },
};

// Codecs as Emby and Jellyfin name them that are x265.
const isHevc = (codec: string | undefined) => codec === 'hevc' || codec === 'h265';

// HDR or Dolby Vision as a release name says it.
const HDR_NAME = /\b(hdr(10)?(\+|plus)?|dv|dovi|dolby[ ._-]?vision|hlg)\b/i;

const X265 = 'x265 (HD)';
// The bar's TRaSH format for a copy: the first of LQ, LQ (Release Title), BR-DISK and 3D its name matches, else x265
// (HD) when it is an x265 re-encode at HD without HDR or Dolby Vision (by its name, or measured when the name does
// not say), and not anime; else none. The one rule for the bar (verdict) and for the Quality check's count of files
// (trashRun.ts), so the count says only what the bar holds back.
export function barFormat(app: App, q: Quality, { anime = false }: { anime?: boolean } = {}): string | undefined {
  const resolution = resolutionOf(q);
  let x265 = false;
  if (q.release) {
    const parsed = { title: q.release, group: releaseGroup(q.release), resolution };
    // HDR the server measured counts as HDR the name did not say.
    const hdr = q.hdr === true || HDR_NAME.test(q.release);
    // TRaSH's x265 (HD) takes any x265 below 2160p; the bar holds only HD to it (720p and 1080p), so an SD x265 copy
    // whose resolution is known passes, as an old SD copy does.
    const sd = resolution !== undefined && resolution < 720;
    for (const rule of RULES[app]) {
      if ((hdr || anime || sd) && rule.name === X265) continue;
      if (!matches(rule.tests, parsed)) continue;
      if (rule.name === X265) x265 = true;
      else return rule.name;
    }
  }
  if (!anime && isHevc(q.codec) && q.hdr === false && resolution !== undefined && resolution < 2160 && resolution >= 720) x265 = true;
  return x265 ? X265 : undefined;
}

// lower: an x265 re-encode at HD of a title released before RECENT_FROM, or the best available: shared, tagged
// "Lower quality".
export type Verdict = { pass: true; lower?: true } | { pass: false; rule: string; why: string };

// From which year a better copy than an x265 re-encode can be counted on: 2016, when 4K Blu-ray arrived (decided
// 2026-12-19). From it, the re-encode waits for one; before it, the re-encode is often the only copy there is, and is
// shared, tagged.
export const RECENT_FROM = 2016;
export const WAITING = 'A better copy should exist. Waiting for it.';
// The reason for a recent x265 copy of a title its Radarr or Sonarr doesn't monitor: their search passes it over.
export const unwatched = (app: App) => `${app === 'radarr' ? 'Radarr' : 'Sonarr'} isn't monitoring it, so it won't look for a better copy.`;

// The year a copy's title came out: from the date the server knows (a movie's release, an episode's air date), else
// a movie's year, or for an episode its show's; undefined when nothing says.
function releasedIn(item: { kind: Item['kind']; quality?: Quality; year?: number; series?: { year?: number } }): number | undefined {
  const date = item.quality?.released ? Number(item.quality.released.slice(0, 4)) : NaN;
  if (Number.isFinite(date)) return date;
  return (item.kind === 'movie' ? item.year : item.series?.year) || undefined;
}

// Whether a copy passes the bar. A movie is held to Radarr's formats, an episode to Sonarr's. The release name is read
// when the file still has it; the measured codec, HDR and size stand in for a name that does not say. anime: the
// title is anime or animation, where TRaSH takes x265 as good (its anime profiles do not block it). LQ, LQ (Release
// Title), BR-DISK and 3D always fail. An x265 re-encode at HD fails only for a title released in RECENT_FROM or later,
// and only until the owner's Radarr or Sonarr has searched for a better copy of it and found none: searchedAt, when
// their last search that named this title completed (trashRun.ts). A file added before then is still the same file
// after it, so it is the best available, and shared tagged Lower quality. unmonitored: Radarr or Sonarr says it doesn't monitor
// the title, so their search never looked for it: never the best available; held back with that reason.
export function verdict(
  item: Pick<Item, 'kind' | 'sizeBytes'> & { quality?: Quality; year?: number; series?: { year?: number }; dateAdded?: string },
  { anime = false, searchedAt, unmonitored = false }: { anime?: boolean; searchedAt?: number; unmonitored?: boolean } = {},
): Verdict {
  const q = item.quality ?? {};
  const resolution = resolutionOf(q);
  const app: App = item.kind === 'movie' ? 'radarr' : 'sonarr';
  const format = barFormat(app, q, { anime });
  if (format && format !== X265) return { pass: false, rule: format, why: RULES[app].find((r) => r.name === format)!.why };
  const x265 = format === X265;
  const kbps = videoKbps(item);
  const floor = resolution === undefined ? undefined : FLOOR_KBPS[resolution];
  if (kbps !== undefined && floor && kbps < (isHevc(q.codec) ? floor.hevc : floor.other)) {
    return { pass: false, rule: 'Bit rate floor', why: `Too compressed: ${(kbps / 1000).toFixed(1)} Mbps at ${resolution}p` };
  }
  if (!x265) return { pass: true };
  const released = releasedIn(item);
  const recent = released !== undefined && released >= RECENT_FROM;
  const added = item.dateAdded ? Date.parse(item.dateAdded) : NaN;
  if (recent && unmonitored) return { pass: false, rule: 'x265 (HD)', why: unwatched(app) };
  const bestAvailable = searchedAt !== undefined && Number.isFinite(added) && added <= searchedAt;
  return recent && !bestAvailable ? { pass: false, rule: 'x265 (HD)', why: WAITING } : { pass: true, lower: true };
}

// The video's bit rate: as the server measured it, else the whole file's (size over running time), which is never
// less than the video's, so a floor on it never fails a good file.
export function videoKbps(item: { sizeBytes?: number; quality?: Quality }): number | undefined {
  const q = item.quality;
  if (q?.videoKbps) return q.videoKbps;
  if (!item.sizeBytes || !q?.minutes) return undefined;
  return Math.round((item.sizeBytes * 8) / (q.minutes * 60) / 1000);
}

// Where a copy came from, best first (docs/reference.md, "Best copy wins"): a disc or a straight download from a
// streaming service, then a capture or re-encode of one, then DVD and TV. A name that does not say sits with the middle.
export function sourceTier(release: string | undefined): number {
  const r = release ?? '';
  if (/\b(remux|blu-?ray|bdrip|brrip|web[ ._-]?dl|webdl)\b/i.test(r) || /\bweb\b(?![ ._-]?rip)/i.test(r)) return 3;
  if (/\b(dvd(rip)?|sdtv|pdtv|dsr|vhs)\b/i.test(r)) return 1;
  return 2;
}

// Which of two copies of one title is better: a copy over one shared anyway, then one not tagged Lower quality, then the source, the resolution and
// the bit rate. Negative when a is better; 0 when they are as good, so the earlier friend keeps it.
export function compareCopies(a: Item, b: Item): number {
  const score = (c: Item) => [c.sharedAnyway ? 0 : 1, c.lowerQuality ? 0 : 1, sourceTier(c.quality?.release), resolutionOf(c.quality ?? {}) ?? 0, videoKbps(c) ?? 0];
  const [x, y] = [score(a), score(b)];
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return y[i]! - x[i]!;
  return 0;
}

// A copy of yours below the bar, for the private note on your page. key: the title's key, which Share anyway names.
// title: "Heat (1995)", or "Monk (2002) S01E02". sharedAnyway: you shared it all the same.
export type BelowBar = { key: string; title: string; rule: string; why: string; sharedAnyway?: true };

// The catalog your friends see: every copy that passes the bar, and those you share anyway, marked so. hidden: the
// copies below the bar, the ones shared anyway among them. searched: looked, each title's key your Radarr or Sonarr
// last completed a search for, and when; unmonitored, the keys of the titles they don't monitor (trashRun.ts).
export function applyBar(catalog: Catalog, sharedAnyway: ReadonlySet<string>, searched: { looked?: Readonly<Record<string, number>>; unmonitored?: readonly string[] } = {}): { shared: Catalog; hidden: BelowBar[] } {
  const hidden: BelowBar[] = [];
  const animeShows = new Set((catalog.shows ?? []).filter((s) => isAnime(s.genres)).flatMap(showKeys));
  const unwatchedKeys = new Set(searched.unmonitored ?? []);
  const keep = <T extends Item>(item: T): T[] => {
    const anime = item.kind === 'movie' ? isAnime(item.genres) : showKeys(item.series).some((k) => animeShows.has(k));
    const unmonitored = [...itemKeys(item), ...(item.kind === 'episode' ? showKeys(item.series) : [])].some((k) => unwatchedKeys.has(k));
    const searchedAt = itemKeys(item).map((k) => searched.looked?.[k]).find((at) => at !== undefined);
    const v = verdict(item, { anime, searchedAt, unmonitored });
    if (v.pass) return [v.lower ? { ...item, lowerQuality: true as const } : item];
    const keys = itemKeys(item);
    const anyway = keys.some((k) => sharedAnyway.has(k));
    hidden.push({ key: keys[0] ?? item.itemId, title: nameOf(item), rule: v.rule, why: v.why, ...(anyway && { sharedAnyway: true as const }) });
    return anyway ? [{ ...item, sharedAnyway: true }] : [];
  };
  const movies = catalog.movies.flatMap(keep);
  const episodes = catalog.episodes.flatMap(keep);
  hidden.sort((a, b) => a.title.localeCompare(b.title));
  const belowBar = hidden.filter((h) => !h.sharedAnyway).map(({ key, title, why }) => ({ key, title, why }));
  return { shared: { ...catalog, movies, episodes, belowBar }, hidden };
}

const pad = (n: number) => String(n).padStart(2, '0');
function nameOf(item: Item): string {
  const { title, year } = item.kind === 'movie' ? item : item.series;
  const name = year ? `${title} (${year})` : title;
  return item.kind === 'movie' ? name : `${name} S${pad(item.season)}E${pad(item.episode)}`;
}

export const isAnime = (genres: string[] | undefined) => genres?.some((g) => /^(anime|animation)$/i.test(g)) === true;

// What a friend's MediaPeer did not share for its quality, for the line on your Library page. instead: the friend whose
// copy of the title you get, when another one has it.
export type FriendBelowBar = { friend: FriendId; name: string; titles: (NotShared & { instead?: string })[] };

export function notShared(friends: { id: FriendId; name: string; catalog?: Catalog }[], plan: DryRun | undefined): FriendBelowBar[] {
  const from = new Map<string, FriendId>();
  for (const p of plan?.pointers ?? []) for (const key of [p.itemKey, ...itemKeys(p.item), ...p.sources.map((s) => s.key)]) if (!from.has(key)) from.set(key, p.sources[0]!.friend);
  const nameOf = new Map(friends.map((f) => [f.id, f.name]));
  return friends.flatMap(({ id, name, catalog }) => {
    const titles = (catalog?.belowBar ?? []).map((t) => {
      const other = from.get(t.key);
      return { ...t, ...(other && other !== id && nameOf.has(other) && { instead: nameOf.get(other)! }) };
    });
    return titles.length ? [{ friend: id, name, titles }] : [];
  });
}
