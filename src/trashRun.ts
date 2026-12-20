// The TRaSH minimum's work against the member's Radarr and Sonarr (trashMatch.ts): the check, the one press that
// closes every gap, Undo of one profile, Remove everything MediaPeer added, and the slow search for better copies.
import type { ArrServer, Which } from './arr.ts';
import type { Report } from './jobs.ts';
import type { Store } from './store.ts';
import { asArrFormat, blockFor, closeGaps, CUTOFF_SEARCH, gapsOf, NO_TRASH, restore, trashClient } from './trashMatch.ts';
import type { AppCheck, Files, Format, Gap, Own, Profile, Search, TrashCheck, TrashState } from './trashMatch.ts';
import { resolutionOf, trashFormatOf } from './quality.ts';

const APPS: Which[] = ['radarr', 'sonarr'];
// How often the sync reads the profiles again, so a gap made in Radarr or Sonarr shows.
export const RECHECK_MS = 15 * 60_000;
const ENDED = ['completed', 'failed', 'aborted', 'cancelled', 'orphaned'];

const trashOf = (store: Store): TrashState => store.get('trash') ?? NO_TRASH;
const put = (store: Store, change: Partial<TrashState>) => store.put({ trash: { ...trashOf(store), ...change } });
const servers = (store: Store) => APPS.flatMap((which) => (store.get('arr')[which] ? [[which, store.get('arr')[which]!] as [Which, ArrServer]] : []));

function client(store: Store, which: Which, server: ArrServer, profiles: number[] = []) {
  return trashClient(which, server, { which, profiles: new Set(profiles), created: trashOf(store).created[which] ?? [] });
}
async function readApp(store: Store, which: Which, server: ArrServer) {
  const call = client(store, which, server);
  const [profiles, formats] = await Promise.all([call('GET', '/api/v3/qualityprofile'), call('GET', '/api/v3/customformat')]);
  return { profiles: profiles as Profile[], formats: formats as Format[] };
}

// A file's name as Radarr and Sonarr read it: the release it came from, else its own name; and its picture's lines.
type ArrFile = { relativePath?: string; sceneName?: string; mediaInfo?: { resolution?: string } };
function fileFacts(f: ArrFile): { release: string; resolution: number | undefined } {
  const release = f.sceneName || (f.relativePath ?? '').split('/').pop()!.replace(/\.[a-z0-9]{2,4}$/i, '');
  const [width, height] = (f.mediaInfo?.resolution ?? '').split('x').map(Number);
  return { release, resolution: resolutionOf({ width: width || 0, height: height || 0 }) };
}
// Whether a file's format is one its profile does not hold back yet: the minimum would have it swapped.
const unblocked = (gaps: Gap[], which: Which, profileId: number | undefined, f: ArrFile) => {
  const { release, resolution } = fileFacts(f);
  const format = release ? trashFormatOf(which, release, resolution) : undefined;
  return format !== undefined && gaps.some((g) => g.which === which && g.profileId === profileId && g.kind === 'format' && g.format === format);
};

// The files on disk the minimum would have swapped, by the gaps of their title's profile: movies in Radarr, episodes
// and their shows in Sonarr.
async function countFiles(store: Store, gaps: Gap[], report: Report): Promise<Files> {
  const files: Files = { at: new Date().toISOString() };
  for (const [which, server] of servers(store)) {
    const call = client(store, which, server);
    if (which === 'radarr') {
      report({ step: 'reading' });
      const movies = (await call('GET', '/api/v3/movie')) as { id: number; qualityProfileId?: number; movieFile?: ArrFile }[];
      const ids = movies.filter((m) => m.movieFile && unblocked(gaps, which, m.qualityProfileId, m.movieFile)).map((m) => m.id);
      files.radarr = { movies: ids.length };
    } else {
      const series = ((await call('GET', '/api/v3/series')) as { id: number; qualityProfileId?: number; statistics?: { episodeFileCount?: number } }[]).filter((x) => (x.statistics?.episodeFileCount ?? 1) > 0);
      const ids: number[] = [];
      let shows = 0;
      for (let i = 0; i < series.length; i += 8) {
        report({ step: 'reading', done: i, total: series.length });
        await Promise.all(
          series.slice(i, i + 8).map(async (x) => {
            const bad = new Set(((await call('GET', '/api/v3/episodefile', undefined, { seriesId: x.id })) as (ArrFile & { id: number })[]).filter((f) => unblocked(gaps, which, x.qualityProfileId, f)).map((f) => f.id));
            if (!bad.size) return;
            const episodes = ((await call('GET', '/api/v3/episode', undefined, { seriesId: x.id })) as { id: number; episodeFileId?: number }[]).filter((e) => bad.has(e.episodeFileId ?? 0));
            ids.push(...episodes.map((e) => e.id));
            shows += 1;
          }),
        );
      }
      files.sonarr = { episodes: ids.length, shows };
    }
  }
  return files;
}

// One file count at a time: a press while the early count (trashTick, a new Radarr or Sonarr) still runs follows
// that count and its progress instead of starting a second one.
let counting: { done: Promise<Files>; hear: Set<Report> } | undefined;
function countOnce(store: Store, gaps: Gap[], report: Report): Promise<Files> {
  if (counting) {
    counting.hear.add(report);
    return counting.done;
  }
  const hear = new Set<Report>([report]);
  const done = countFiles(store, gaps, (p) => hear.forEach((r) => r(p))).finally(() => (counting = undefined));
  counting = { done, hear };
  return done;
}

// Reads each app's profiles and stores what keeps them from the minimum. files: count the files the block would
// replace too (a press, or a new Radarr or Sonarr); the timer's check keeps the last count.
export async function checkTrash(store: Store, report: Report = () => undefined, { files = false }: { files?: boolean } = {}): Promise<TrashCheck> {
  report({ step: 'checking' });
  const t = trashOf(store);
  const apps: AppCheck[] = [];
  const gaps: Gap[] = [];
  const own: Own[] = [];
  for (const [which, server] of servers(store)) {
    try {
      const read = await readApp(store, which, server);
      const found = gapsOf(which, read.profiles, read.formats, { block: t.block });
      gaps.push(...found.gaps);
      own.push(...found.own);
      apps.push({ which, profiles: read.profiles.map((p) => ({ id: p.id, name: p.name, changed: `${which}:${p.id}` in t.snapshots })) });
    } catch (err) {
      apps.push({ which, error: (err as Error).message, profiles: [] });
    }
  }
  const back = gaps.some((g) => g.kind === 'format' && `${g.which}:${g.profileId}` in t.snapshots);
  const counted = files && !apps.some((a) => a.error) ? await countOnce(store, gaps, report) : t.check?.files;
  const check: TrashCheck = { at: new Date().toISOString(), apps, gaps, own, back, ...(counted && { files: counted }) };
  put(store, { check });
  return check;
}

// The one press: every gap closed in every profile. The formats missing are made first; each profile is kept as it
// was before its first change. Then each app runs its own "search all cutoff unmet", once (trashTick follows it).
export async function applyTrash(store: Store, report: Report): Promise<TrashCheck> {
  // The profiles only: the files were counted before (early, in the background) and Fix it must not wait for them.
  await checkTrash(store, report);
  for (const [which, server] of servers(store)) {
    const first = await readApp(store, which, server);
    const missing = blockFor(which).filter((b) => !first.formats.some((f) => f.name === b.format.name));
    for (const [i, b] of missing.entries()) {
      report({ step: 'formats', done: i, total: missing.length });
      const made = await client(store, which, server)('POST', '/api/v3/customformat', asArrFormat(b.format));
      put(store, { created: { ...trashOf(store).created, [which]: [...(trashOf(store).created[which] ?? []), made.id] } });
    }
    // Radarr and Sonarr add a new format to every profile at 0: read the profiles again.
    const read = missing.length ? await readApp(store, which, server) : first;
    const { gaps } = gapsOf(which, read.profiles, read.formats, { block: trashOf(store).block });
    const changing = read.profiles.filter((p) => gaps.some((g) => g.profileId === p.id));
    const call = client(store, which, server, changing.map((p) => p.id));
    for (const [i, p] of changing.entries()) {
      report({ step: 'blocking', done: i, total: changing.length });
      const key = `${which}:${p.id}`;
      if (!(key in trashOf(store).snapshots)) put(store, { snapshots: { ...trashOf(store).snapshots, [key]: p } });
      await call('PUT', `/api/v3/qualityprofile/${p.id}`, closeGaps(p, gaps, read.formats));
    }
    report({ step: 'searching' });
    const sent = (await client(store, which, server)('POST', '/api/v3/command', CUTOFF_SEARCH[which])) as { id: number; status?: string };
    put(store, { searches: { ...trashOf(store).searches, [which]: { id: sent.id, startedAt: new Date().toISOString(), status: sent.status ?? 'queued' } } });
  }
  return checkTrash(store, report);
}

// Formats MediaPeer made, taken away once no profile it changed is left in that app.
async function dropCreated(store: Store, which: Which, server: ArrServer): Promise<void> {
  const left = Object.keys(trashOf(store).snapshots).some((k) => k.startsWith(`${which}:`));
  const created = trashOf(store).created[which] ?? [];
  if (left || created.length === 0) return;
  const call = client(store, which, server);
  const there = new Set(((await call('GET', '/api/v3/customformat')) as Format[]).map((f) => f.id));
  for (const id of created) if (there.has(id)) await call('DELETE', `/api/v3/customformat/${id}`);
  const { [which]: _gone, ...rest } = trashOf(store).created;
  put(store, { created: rest });
}

// One profile put back as it was before MediaPeer changed it.
export async function undoTrash(store: Store, which: Which, id: number, report: Report): Promise<TrashCheck> {
  report({ step: 'undoing' });
  const server = store.get('arr')[which];
  const key = `${which}:${id}`;
  const snapshot = trashOf(store).snapshots[key];
  if (server && snapshot) {
    const call = client(store, which, server, [id]);
    const current = (await call('GET', `/api/v3/qualityprofile/${id}`)) as Profile;
    await call('PUT', `/api/v3/qualityprofile/${id}`, restore(snapshot, current, trashOf(store).created[which] ?? []));
    const { [key]: _gone, ...rest } = trashOf(store).snapshots;
    put(store, { snapshots: rest, block: trashOf(store).block.filter((b) => !b.startsWith(`${key}:`)) });
    await dropCreated(store, which, server);
  }
  return checkTrash(store, report);
}

// Remove everything MediaPeer added: the formats it made, then every profile as it was. Runs too when the member
// leaves the group or takes MediaPeer out. An app MediaPeer can't reach keeps its record, for the next try.
export async function removeAllTrash(store: Store, report: Report = () => undefined): Promise<void> {
  report({ step: 'undoing' });
  for (const which of APPS) {
    const server = store.get('arr')[which];
    const keys = Object.keys(trashOf(store).snapshots).filter((k) => k.startsWith(`${which}:`));
    if (!server || (keys.length === 0 && !trashOf(store).created[which]?.length)) continue;
    const ids = keys.map((k) => Number(k.split(':')[1]));
    const call = client(store, which, server, ids);
    const there = new Set(((await call('GET', '/api/v3/customformat')) as Format[]).map((f) => f.id));
    for (const id of trashOf(store).created[which] ?? []) if (there.has(id)) await call('DELETE', `/api/v3/customformat/${id}`);
    const profiles = (await call('GET', '/api/v3/qualityprofile')) as Profile[];
    for (const [i, key] of keys.entries()) {
      report({ step: 'undoing', done: i, total: keys.length });
      const current = profiles.find((p) => `${which}:${p.id}` === key);
      if (current) await call('PUT', `/api/v3/qualityprofile/${current.id}`, restore(trashOf(store).snapshots[key]!, current, []));
    }
    const snapshots = Object.fromEntries(Object.entries(trashOf(store).snapshots).filter(([k]) => !k.startsWith(`${which}:`)));
    const { [which]: _gone, ...created } = trashOf(store).created;
    put(store, { snapshots, created, block: trashOf(store).block.filter((b) => !b.startsWith(`${which}:`)) });
  }
  if (servers(store).length) await checkTrash(store);
}

// Each sync: the profiles read again when the check is old; and each app's cutoff search followed until it ends, by
// its own command status.
export async function trashTick(store: Store, now = Date.now()): Promise<void> {
  if (servers(store).length === 0) return;
  const at = trashOf(store).check?.at;
  // The first tick after start-up (or after an upgrade to this version) counts the files too, so the Quality check
  // has its numbers before anyone opens it.
  // It runs on its own: the sync does not wait for it.
  if (!at || now - Date.parse(at) >= RECHECK_MS) await checkTrash(store);
  if (!trashOf(store).check?.files) void checkTrash(store, undefined, { files: true }).catch(() => undefined);
  for (const [which, server] of servers(store)) {
    const search = trashOf(store).searches?.[which];
    if (!search || search.endedAt) continue;
    const command = (await client(store, which, server)('GET', `/api/v3/command/${search.id}`).catch(() => undefined)) as { status?: string; ended?: string } | undefined;
    // A command the app no longer knows (it restarted) ended without saying how: nothing is "best available" from it.
    const status = command?.status ?? 'unknown';
    const ended = ENDED.includes(status) || !command ? (command?.ended ?? new Date(now).toISOString()) : undefined;
    put(store, { searches: { ...trashOf(store).searches, [which]: { ...search, status, ...(ended && { endedAt: ended }) } } });
  }
}

// When each kind's cutoff search last completed, for the bar: a recent x265 copy whose file was there before it is
// the best available (quality.ts). None for an app that does not meet the minimum (never put in place, or undone
// since): its member is held to the age rule alone.
export function searchedAt(store: Store): { movie?: number; episode?: number } {
  const t = trashOf(store);
  const short = new Set((t.check?.gaps ?? []).map((g) => g.which));
  const done = (s: Search | undefined, which: Which) => (s?.status === 'completed' && s.endedAt && !short.has(which) ? Date.parse(s.endedAt) : undefined);
  const s = t.searches ?? {};
  const movie = done(s.radarr, 'radarr');
  const episode = done(s.sonarr, 'sonarr');
  return { ...(movie && { movie }), ...(episode && { episode }) };
}

// What the page shows of the TRaSH minimum (GET /api/view, quality.trash). arrs: the apps connected. changed: the
// profiles MediaPeer changed, which:id, for Undo. searches: each app's cutoff
// search, as the app last told it.
export type TrashView = { arrs: Which[]; check: TrashCheck | null; changed: string[]; searches: Partial<Record<Which, Search>> };
export function trashView(store: Store): TrashView {
  const t = trashOf(store);
  return { arrs: servers(store).map(([w]) => w), check: t.check ?? null, changed: Object.keys(t.snapshots), searches: t.searches ?? {} };
}

// Whether this member may start or join a group: with Radarr or Sonarr connected, only at the TRaSH minimum (decided
// 2026-12-19). An app that did not answer does not hold anyone back; a member who undoes it later stays in.
export async function trashBlocksJoining(store: Store): Promise<boolean> {
  if (servers(store).length === 0) return false;
  const check = trashOf(store).check ?? (await checkTrash(store).catch(() => undefined));
  return (check?.gaps.length ?? 0) > 0;
}
