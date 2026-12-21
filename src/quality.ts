import { readFileSync } from 'node:fs';
import type { Catalog, DryRun, FriendId, Item, Quality } from './domain.ts';
import { showKeys } from './plan.ts';

// Lower quality (docs/reference.md, "Lower quality"): a copy is of reduced quality when it is one of the TRaSH Guides'
// unwanted formats, or so compressed that it cannot be a good file. Old and SD copies are not: only the formats in BAR
// are.
// The formats are TRaSH's own JSON, copied into src/trash by scripts/trash-refresh.ts.

export type App = 'radarr' | 'sonarr';

// One condition of a TRaSH custom format, as Radarr and Sonarr read it.
type Spec = { name: string; implementation: string; negate: boolean; required: boolean; fields: { value: unknown } };
export type TrashFormat = { trash_id: string; name: string; trash_scores?: Record<string, number>; specifications: Spec[] };

// The formats that make a copy reduced, each with its plain reason: TRaSH's unwanted formats that are about the
// picture. Formats about trust or naming (No-RlsGroup, Obfuscated, Retags, Scene, Bad Dual Groups) are left out, so an
// old SD copy with no group in its name is not reduced. Upscaled is left out too: an SD show broadcast in HD, such as
// classic Doctor Who as HDTV-720p, matches it. The x265 one is TRaSH's "Golden Rule" for HD: an x265 copy at 720p or
// 1080p is reduced; an HDR or Dolby Vision one, and anime, are not.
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

// A 4K copy (owner, 2026-12-21): 2160p by its name or its measured size. A copy with no quality known (from a
// MediaPeer before 0.5.0-beta.16) is not taken for one.
export const isUhd = (item: Item): boolean => item.quality !== undefined && resolutionOf(item.quality) === 2160;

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
// The TRaSH format that makes a copy reduced: the first of LQ, LQ (Release Title), BR-DISK and 3D its name matches,
// else x265 (HD) when it is an x265 re-encode at HD without HDR or Dolby Vision (by its name, or measured when the name
// does not say), and not anime; else none. The one rule for the tag (reduced) and for the Quality check's count of
// files (trashRun.ts), so the count says only what is tagged.
export function barFormat(app: App, q: Quality, { anime = false }: { anime?: boolean } = {}): string | undefined {
  const resolution = resolutionOf(q);
  let x265 = false;
  if (q.release) {
    const parsed = { title: q.release, group: releaseGroup(q.release), resolution };
    // HDR the server measured counts as HDR the name did not say.
    const hdr = q.hdr === true || HDR_NAME.test(q.release);
    // TRaSH's x265 (HD) takes any x265 below 2160p; MediaPeer holds only HD to it (720p and 1080p), so an SD x265 copy
    // whose resolution is known is not reduced, as an old SD copy is not.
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

// Why a copy is of reduced quality: the TRaSH format it is (rule), or the bit rate floor, with a plain reason.
export type Reduced = { rule: string; why: string };

// Whether a copy is of reduced quality. Every copy is shared (owner, 2026-12-21: the bar of 2026-12-19, which hid such
// copies, is gone); a reduced one is tagged "Lower quality, upgrade on the way" on friends' pages until its owner's
// Radarr or Sonarr replaces the file. A movie is held to Radarr's formats, an episode to Sonarr's. The release name is
// read when the file still has it; the measured codec, HDR and size stand in for a name that does not say. anime: the
// title is anime or animation, where TRaSH takes x265 as good (its anime profiles do not block it).
export function reduced(item: Pick<Item, 'kind' | 'sizeBytes'> & { quality?: Quality }, { anime = false }: { anime?: boolean } = {}): Reduced | undefined {
  const q = item.quality ?? {};
  const resolution = resolutionOf(q);
  const app: App = item.kind === 'movie' ? 'radarr' : 'sonarr';
  const format = barFormat(app, q, { anime });
  if (format) return { rule: format, why: RULES[app].find((r) => r.name === format)!.why };
  const kbps = videoKbps(item);
  const floor = resolution === undefined ? undefined : FLOOR_KBPS[resolution];
  if (kbps !== undefined && floor && kbps < (isHevc(q.codec) ? floor.hevc : floor.other)) {
    return { rule: 'Bit rate floor', why: `Too compressed: ${(kbps / 1000).toFixed(1)} Mbps at ${resolution}p` };
  }
  return undefined;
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

// Which of two copies of one title is better: one not tagged Lower quality, then the source, the resolution and the
// bit rate. Negative when a is better; 0 when they are as good, so the earlier friend keeps it.
export function compareCopies(a: Item, b: Item): number {
  const score = (c: Item) => [c.lowerQuality ? 0 : 1, sourceTier(c.quality?.release), resolutionOf(c.quality ?? {}) ?? 0, videoKbps(c) ?? 0];
  const [x, y] = [score(a), score(b)];
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return y[i]! - x[i]!;
  return 0;
}

// The catalog your friends see: every copy, a reduced one tagged lowerQuality. The friend's MediaPeer tags again what
// it reads (plan.ts), so a copy from an older MediaPeer, or one read with older formats, is tagged the same.
export function tagQuality(catalog: Catalog): Catalog {
  const anime = animeOf(catalog);
  const tag = <T extends Item>(item: T): T => {
    const { lowerQuality: _, ...rest } = item;
    return (reduced(item, { anime: anime(item) }) ? { ...rest, lowerQuality: true as const } : rest) as T;
  };
  return { ...catalog, movies: catalog.movies.map(tag), episodes: catalog.episodes.map(tag) };
}

// Whether an item of the catalog is anime or animation: a movie by its genres, an episode by its show's.
export function animeOf(catalog: Pick<Catalog, 'shows'>): (item: Item) => boolean {
  const shows = new Set((catalog.shows ?? []).filter((s) => isAnime(s.genres)).flatMap(showKeys));
  return (item) => (item.kind === 'movie' ? isAnime(item.genres) : showKeys(item.series).some((k) => shows.has(k)));
}

export const isAnime = (genres: string[] | undefined) => genres?.some((g) => /^(anime|animation)$/i.test(g)) === true;

// A title whose copy got better at a sync ("Better copy now", owner, 2026-12-21): its pointer's copy was tagged Lower
// quality, and is not any more, because the owner's Radarr or Sonarr replaced the file or another member's better copy
// came. title: "Heat (1995)", or for an episode its show's name and "S01E02" (episode). from: whose copy it is now.
// at: the sync that saw it.
export type BetterCopy = { itemKey: string; title: string; episode?: string; from: FriendId; at: string };
const BETTER_DAYS = 14;

// The better copies to show after this sync's plan (next): those it found against the last plan, then those found
// before, for 14 days, unless the title is tagged again or has no pointer any more.
export function betterCopies(last: DryRun | undefined, next: DryRun, before: readonly BetterCopy[], now: Date): BetterCopy[] {
  const was = new Map((last?.pointers ?? []).map((p) => [p.itemKey, p.item.lowerQuality === true]));
  const found = next.pointers.filter((p) => was.get(p.itemKey) === true && !p.item.lowerQuality).map((p) => ({ itemKey: p.itemKey, ...nameOf(p.item), from: p.sources[0]!.friend, at: now.toISOString() }));
  const fresh = new Set(found.map((b) => b.itemKey));
  const untagged = new Set(next.pointers.filter((p) => !p.item.lowerQuality).map((p) => p.itemKey));
  const since = now.getTime() - BETTER_DAYS * 86_400_000;
  return [...found, ...before.filter((b) => !fresh.has(b.itemKey) && untagged.has(b.itemKey) && Date.parse(b.at) >= since)];
}

const pad = (n: number) => String(n).padStart(2, '0');
function nameOf(item: Item): { title: string; episode?: string } {
  const { title, year } = item.kind === 'movie' ? item : item.series;
  const name = year ? `${title} (${year})` : title;
  return item.kind === 'movie' ? { title: name } : { title: name, episode: `S${pad(item.season)}E${pad(item.episode)}` };
}
