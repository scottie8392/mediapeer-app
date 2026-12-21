import { lstatSync, linkSync, realpathSync, renameSync, rmdirSync, statfsSync, truncateSync, unlinkSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { Catalog, ProtectedTitle, SaveRecord, SaveSettings, SaveStatus } from './domain.ts';
import { peerFetch } from './peerClient.ts';
import { itemKeys, playPathOf } from './plan.ts';
import { claimRoot, ensureFoldersSync, insideRoot, TOP_FOLDERS } from './pointers.ts';
import { friendsFor, passOn, uhdOnly } from './sources.ts';
import type { Ask } from './sources.ts';
import { friendCatalogs } from './store.ts';
import type { Store } from './store.ts';

export type SaveConfig = { root: string; rootOnServer: string };
export type Disk = { size: number; free: number };
// saved() is told the relPath of each copy that lands, so the library that holds it gets scanned.
// playing: whether a player is playing the title now (playing.ts); its copy waits, whole, to land until it stops.
export type SaverOptions = { saved(relPath: string): void; statfs?(path: string): Disk; playing?(itemKey: string): Promise<boolean> };
// What the saver is doing, from memory, so the page's view reads no file (docs/screens.md): the copy
// under way, and the copies that landed since the queue was last empty, for the totals.
export type SaverReport = { copying?: CopyProgress; landed: { itemKey: string; bytes: number }[] };
// bytes written of total; total is unknown until the friend's MediaPeer says it, and bytesPerSec (over the last
// SPEED_MS) for the copy's first second.
export type CopyProgress = { itemKey: string; bytes: number; total?: number; bytesPerSec?: number };
export type Saver = { kick(): void; stop(): Promise<void>; report(): SaverReport };

const FIRST_RETRY_MS = 5 * 60_000;
const LAST_RETRY_MS = 6 * 60 * 60_000;
const ANSWER_MS = 60_000;
const IDLE_MS = 120_000;
const CHECKPOINT_MS = 5_000;
const PART = '.mediapeer-part';
const SPEED_MS = 10_000;
const SAMPLE_MS = 250;

// Bytes a second over the last SPEED_MS, from samples taken at most every SAMPLE_MS: unknown until they span a
// second, and falling to 0 while nothing arrives.
export function speedometer(clock: () => number = Date.now): { add(bytes: number): void; perSec(): number | undefined } {
  const samples: { at: number; bytes: number }[] = [];
  let latest: { at: number; bytes: number } | undefined;
  return {
    add(bytes) {
      latest = { at: clock(), bytes };
      if (samples.length === 0 || latest.at - samples.at(-1)!.at >= SAMPLE_MS) samples.push(latest);
      while (samples.length > 1 && latest.at - samples[1]!.at >= SPEED_MS) samples.shift();
    },
    perSec() {
      const now = clock();
      const from = samples.find((x) => now - x.at <= SPEED_MS) ?? latest;
      if (!from || !latest || now - from.at < 1000) return undefined;
      return Math.round(((latest.bytes - from.bytes) * 1000) / (now - from.at));
    },
  };
}

export const retryDelay = (attempts: number): number => Math.min(FIRST_RETRY_MS * 2 ** (attempts - 1), LAST_RETRY_MS);

const CONTENT_TYPES: Record<string, string> = {
  'video/x-matroska': 'mkv',
  'video/mp4': 'mp4',
  'video/x-m4v': 'm4v',
  'video/quicktime': 'mov',
  'video/x-msvideo': 'avi',
  'video/avi': 'avi',
  'video/mp2t': 'ts',
  'video/webm': 'webm',
  'video/mpeg': 'mpg',
  'video/x-ms-wmv': 'wmv',
};

// The friend's catalog knows the real extension; without it, the stream's content type; without that, mkv.
export function extensionFor(container: string | undefined, contentType?: string | null): string {
  return container ?? CONTENT_TYPES[(contentType ?? '').split(';')[0]!.trim().toLowerCase()] ?? 'mkv';
}

export const savePath = (pointerRelPath: string, extension: string): string => pointerRelPath.replace(/\.strm$/, `.${extension}`);
// The pointer a copy was saved from: until the server scans its removal in, Emby shows the two as one item.
export const pointerPathOf = (copyRelPath: string): string => copyRelPath.replace(/\.[^./]+$/, '.strm');

// Saved copies count against the limit, and so does a copy under way; the disk keeps its free-space floor either way.
export function spaceProblem(settings: SaveSettings, disk: Disk, committed: number, total: number, have: number): string | undefined {
  if (settings.limitBytes !== null && committed + total > settings.limitBytes) {
    return `Saved copies would take ${formatBytes(committed + total)}, over the ${formatBytes(settings.limitBytes)} limit.`;
  }
  if (disk.free - (total - have) < settings.freeFloor * disk.size) {
    return `The disk would have less than ${Math.round(settings.freeFloor * 100)}% free.`;
  }
  return undefined;
}

export type QueuePlan = { add: SaveRecord[]; update: SaveRecord[]; drop: SaveRecord[] };

const notStarted = (s: SaveStatus) => s.state === 'queued' || s.state === 'waiting-space' || s.state === 'failed';

// Protected titles are queued only while "Copy right away" is on in Save mode. A record not yet copying goes when its pointer
// goes, or, if only protection put it there, when the title is no longer protected. Copies under way and copies made
// stay (what keeps a copy made is planKeep's).
export function planQueue(records: SaveRecord[], titles: ProtectedTitle[], pointerKeys: Set<string>, enabled: boolean, relPathOf: (title: ProtectedTitle) => string, now: Date): QueuePlan {
  const wanted = new Map(titles.map((t) => [t.itemKey, t]));
  const plan: QueuePlan = { add: [], update: [], drop: [] };
  for (const record of records) {
    if (!notStarted(record.status)) continue;
    const title = wanted.get(record.itemKey);
    if (!pointerKeys.has(record.itemKey) || (record.by === 'protected' && (!title || !enabled))) plan.drop.push(record);
    else if ((title?.reasons ?? []).join() !== record.reasons.join()) plan.update.push({ ...record, reasons: title?.reasons ?? [] });
  }
  const known = new Set(records.map((r) => r.itemKey));
  if (enabled) {
    for (const title of titles.filter((t) => !known.has(t.itemKey))) {
      plan.add.push({ itemKey: title.itemKey, relPath: relPathOf(title), reasons: title.reasons, by: 'protected', createdAt: now.toISOString(), status: { state: 'queued' } });
    }
  }
  return plan;
}

// With save4k off, a title only friends' 4K copies have is left out (sources.ts, uhdOnly): it streams, and one
// waiting to be copied for a heart or a watch goes from the queue.
export function queueSaves(store: Store, config: SaveConfig | undefined, titles: ProtectedTitle[], now = new Date()): { queued: number; dropped: number } {
  const settings = store.get('saveSettings');
  const enabled = config !== undefined && settings.enabled && settings.mode === 'save';
  const pointerKeys = new Set(store.pointers().map((p) => p.itemKey));
  const containerOf = containersOf(store);
  const plan4k = store.get('dryRun');
  const savable = settings.save4k ? titles : titles.filter((t) => !uhdOnly(plan4k, t.itemKey));
  const plan = planQueue(store.saves.all(), savable, pointerKeys, enabled, (t) => savePath(t.relPath, extensionFor(containerOf(t.itemKey))), now);
  for (const record of plan.drop) {
    if (config) removePart(config.root, record.relPath);
    store.saves.drop(record.itemKey);
  }
  for (const record of [...plan.add, ...plan.update]) store.saves.put(record);
  return { queued: plan.add.length, dropped: plan.drop.length };
}

// Saves each title that has a pointer, as one you saved yourself, so kept for good; a failed copy is tried again, and
// one going back to streaming stays. queued: the records this call put in the queue (new, or failed before), not
// ones already waiting, copying or saved. uhd: the titles left out because only friends' 4K copies have them, with
// save4k off.
export function manualSave(store: Store, keys: string[], now = new Date()): { records: SaveRecord[]; queued: number; uhd: string[] } {
  const pointers = new Map(store.pointers().map((p) => [p.itemKey, p]));
  const containerOf = containersOf(store);
  const records: SaveRecord[] = [];
  const uhd: string[] = [];
  const save4k = store.get('saveSettings').save4k;
  const plan = store.get('dryRun');
  let queued = 0;
  for (const itemKey of keys) {
    const pointer = pointers.get(itemKey);
    if (!pointer) continue;
    if (!save4k && uhdOnly(plan, itemKey) && !store.saves.get(itemKey)) {
      uhd.push(itemKey);
      continue;
    }
    const had = store.saves.get(itemKey);
    if (!had || had.status.state === 'failed') queued++;
    const status = (s: SaveStatus): SaveStatus => (s.state === 'failed' ? { state: 'queued' } : s.state === 'removing' ? { state: 'saved', bytes: s.bytes, savedAt: s.savedAt, mtimeMs: s.mtimeMs } : s);
    const record: SaveRecord = had
      ? { ...had, by: 'manual', status: status(had.status) }
      : { itemKey, relPath: savePath(pointer.relPath, extensionFor(containerOf(itemKey))), reasons: [], by: 'manual', createdAt: now.toISOString(), status: { state: 'queued' } };
    store.saves.put(record);
    records.push(record);
  }
  return { records, queued, uhd };
}

const containerIn = (catalog: Catalog | undefined, itemKey: string): string | undefined =>
  catalog && [...catalog.movies, ...catalog.episodes].find((item) => item.container && itemKeys(item).includes(itemKey))?.container;

// Each title's file extension, as the first friend whose catalog names one says; read once, when first asked.
function containersOf(store: Store): (itemKey: string) => string | undefined {
  let map: Map<string, string> | undefined;
  const build = () => {
    const found = new Map<string, string>();
    for (const c of friendCatalogs(store)) for (const item of [...c.movies, ...c.episodes]) if (item.container) for (const k of itemKeys(item)) if (!found.has(k)) found.set(k, item.container);
    return found;
  };
  return (itemKey) => (map ??= build()).get(itemKey);
}

class Stopped extends Error {}

// One copy at a time, outside the sync's lane. A copy writes ".<name>.mediapeer-part" beside where the file goes,
// resumes it with a Range request, checks the size, and only then links it into place, never over another file.
export function startSaver(store: Store, config: SaveConfig, opts: SaverOptions): Saver {
  const statfs = opts.statfs ?? diskOf;
  let draining: Promise<void> | undefined;
  let again = false;
  let stopped = false;
  let current: AbortController | undefined;
  let wake: NodeJS.Timeout | undefined;
  let copying: { itemKey: string; bytes: number; total?: number; speed: ReturnType<typeof speedometer> } | undefined;
  let landed: SaverReport['landed'] = [];
  // Whole copies whose titles are being played: not picked again until the next round.
  const held = new Set<string>();

  const kick = () => {
    if (stopped) return;
    if (draining) return void (again = true);
    draining = drain()
      .catch((err) => console.error(`MediaPeer saver: ${(err as Error).message}`))
      .finally(() => {
        draining = undefined;
        if (again) {
          again = false;
          kick();
        }
      });
  };

  async function drain(): Promise<void> {
    clearTimeout(wake);
    held.clear();
    for (let next = pick(); next && !stopped; next = pick()) await attempt(next);
    landed = [];
    const retries = store.saves.all().flatMap((r) => (r.status.state === 'failed' ? [Date.parse(r.status.retryAt)] : []));
    if (!stopped && retries.length > 0) wake = setTimeout(kick, Math.max(0, Math.min(...retries) - Date.now())).unref();
  }

  function pick(): SaveRecord | undefined {
    const records = store.saves.all();
    const ready = records.filter((r) => {
      const s = r.status;
      if (s.state === 'waiting-space') {
        const why = roomFor(r, s.need, partSize(r), records);
        if (why && why !== s.why) setStatus(r.itemKey, { ...s, why });
        return why === undefined;
      }
      if (s.state === 'failed') return Date.parse(s.retryAt) <= Date.now();
      return (s.state === 'copying' || s.state === 'queued') && !held.has(r.itemKey);
    });
    const rank = (r: SaveRecord) => (r.status.state === 'copying' ? 0 : r.by === 'manual' ? 1 : 2);
    return ready.sort((a, b) => rank(a) - rank(b) || a.createdAt.localeCompare(b.createdAt))[0];
  }

  function partSize(record: SaveRecord): number {
    try {
      return sizeOf(paths(realpathSync(config.root), record.relPath).part);
    } catch {
      return 0;
    }
  }

  function roomFor(record: SaveRecord, total: number, have: number, records: SaveRecord[]): string | undefined {
    const committed = records.reduce((sum, r) => {
      if (r.itemKey === record.itemKey) return sum;
      if (r.status.state === 'saved' || r.status.state === 'removing') return sum + r.status.bytes;
      if (r.status.state === 'copying') return sum + (r.status.total ?? r.status.bytes);
      return sum;
    }, 0);
    try {
      const base = claimRoot(config.root);
      return spaceProblem(store.get('saveSettings'), statfs(base), committed, total, have);
    } catch (err) {
      return `Cannot check the space in ${config.root}: ${(err as Error).message}`;
    }
  }

  const setStatus = (itemKey: string, status: SaveStatus) => {
    const record = store.saves.get(itemKey);
    if (record) store.saves.put({ ...record, status });
  };

  const fail = (record: SaveRecord, error: string) => {
    const attempts = record.status.state === 'failed' ? record.status.attempts + 1 : 1;
    setStatus(record.itemKey, { state: 'failed', error, attempts, retryAt: new Date(Date.now() + retryDelay(attempts)).toISOString() });
  };

  async function attempt(record: SaveRecord): Promise<void> {
    const controller = new AbortController();
    current = controller;
    try {
      await copy(record, controller);
    } catch (err) {
      if (!(err instanceof Stopped)) fail(record, (err as Error).message);
    } finally {
      current = undefined;
      copying = undefined;
    }
  }

  async function copy(record: SaveRecord, controller: AbortController): Promise<void> {
    const pointer = store.pointers().find((p) => p.itemKey === record.itemKey);
    if (!pointer) {
      removePart(config.root, record.relPath);
      return store.saves.drop(record.itemKey);
    }
    // With save4k off, never a 4K copy (owner, 2026-12-21): the best copy below it, else none.
    const all = friendsFor(store, record.itemKey);
    const asks = store.get('saveSettings').save4k ? all : all.filter((a) => !a.uhd);
    if (asks.length === 0 && all.length > 0) return fail(record, 'Only 4K copies of it are left, and Save 4K copies to my box is off in Settings.');
    if (asks.length === 0) return fail(record, store.get('friends').length === 0 ? 'Not paired with a friend.' : 'None of your friends has this title now.');
    const base = claimRoot(config.root);
    let relPath = record.relPath;
    let { dest, part } = paths(base, relPath);
    if (isSameFile(part, dest)) return finish(record.itemKey, relPath, dest, part, sizeOf(dest));
    if (exists(dest)) return fail(record, foreign(relPath));
    let have = resumeFrom(part, record.status);
    if (record.status.state === 'copying' && have === record.status.total) return land(record, relPath, dest, part, have);
    // Claimed before the first wait: a sync never drops or requeues a record that is copying.
    setStatus(record.itemKey, { state: 'copying', bytes: have });
    copying = { itemKey: record.itemKey, bytes: have, speed: speedometer() };

    // The friend the part file came from is asked first, from where it stopped; any other friend, from the start. A
    // part from before several friends came from the one friend there was, now the first.
    const from = have > 0 ? (record.partFrom ?? store.get('friends')[0]?.id) : undefined;
    const ordered = [...asks.filter((a) => a.friend.id === from), ...asks.filter((a) => a.friend.id !== from)];
    const why: string[] = [];
    let found: { ask: Ask; res: Response; offset: number } | undefined;
    for (const ask of ordered) {
      let offset = ask.friend.id === from ? have : 0;
      try {
        let res = await request(ask, offset, controller);
        if (res.status === 416 && offset > 0) {
          await res.body?.cancel();
          unlinkQuietly(part);
          have = offset = 0;
          res = await request(ask, offset, controller);
        }
        if (!passOn(res.status)) {
          found = { ask, res, offset };
          break;
        }
        await res.body?.cancel().catch(() => undefined);
        why.push(readAnswer(res, offset, ask.friend.name) as string);
      } catch (err) {
        if (err instanceof Stopped) throw err;
        why.push((err as Error).message);
      }
    }
    if (!found) return fail(record, why.join(' '));
    const { ask, res } = found;
    try {
      const answer = readAnswer(res, found.offset, ask.friend.name);
      if (typeof answer === 'string') return fail(record, answer);
      const latest = store.saves.get(record.itemKey);
      if (latest && latest.partFrom !== ask.friend.id) store.saves.put({ ...latest, partFrom: ask.friend.id });
      if (answer.start === 0) {
        have = 0;
        const named = savePath(pointer.relPath, extensionFor(containerIn(store.friendCatalog(ask.friend.id), ask.key), res.headers.get('content-type')));
        if (named !== relPath) {
          removePart(config.root, relPath);
          relPath = named;
          ({ dest, part } = paths(base, relPath));
          const latest = store.saves.get(record.itemKey);
          if (latest) store.saves.put({ ...latest, relPath });
          if (exists(dest)) return fail(record, foreign(relPath));
        }
      }
      const problem = roomFor(record, answer.total, have, store.saves.all());
      if (problem) return setStatus(record.itemKey, { state: 'waiting-space', need: answer.total, why: problem });

      ensureFoldersSync(base, dest);
      setStatus(record.itemKey, { state: 'copying', bytes: have, total: answer.total });
      copying = { itemKey: record.itemKey, bytes: have, total: answer.total, speed: speedometer() };
      copying.speed.add(have);
      const bytes = await download(record.itemKey, res, part, have, answer.total, controller);
      if (bytes !== answer.total) {
        unlinkQuietly(part);
        return fail(record, `The copy came out at ${bytes} bytes; ${ask.friend.name}'s file is ${answer.total}. Starting over next time.`);
      }
      await land(record, relPath, dest, part, bytes);
    } finally {
      if (!res.bodyUsed) await res.body?.cancel().catch(() => undefined);
    }
  }

  // A whole copy goes into place, never over another file, and never while its title is being played (playing.ts): it
  // waits, whole, for a round after the player stops.
  async function land(record: SaveRecord, relPath: string, dest: string, part: string, bytes: number): Promise<void> {
    if (exists(dest)) return fail(record, foreign(relPath));
    if (await opts.playing?.(record.itemKey)) {
      held.add(record.itemKey);
      return setStatus(record.itemKey, { state: 'copying', bytes, total: bytes });
    }
    try {
      linkSync(part, dest);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return fail(record, foreign(relPath));
      renameSync(part, dest);
    }
    finish(record.itemKey, relPath, dest, part, bytes);
  }

  // The record says saved before the part file goes, so a stop between the two leaves a pair the next run recognizes.
  // The file's modified time is kept with it: removing a copy later checks that it is still this file.
  function finish(itemKey: string, relPath: string, dest: string, part: string, bytes: number): void {
    const record = store.saves.get(itemKey);
    if (record) store.saves.put({ ...record, partFrom: undefined, status: { state: 'saved', bytes, savedAt: new Date().toISOString(), mtimeMs: lstatSync(dest).mtimeMs } });
    landed.push({ itemKey, bytes });
    if (isSameFile(part, dest)) unlinkQuietly(part);
    opts.saved(relPath);
  }

  // Each friend gets its own time to answer; a stop, or the copy stalling, ends the call too.
  async function request({ friend, key }: Ask, have: number, controller: AbortController): Promise<Response> {
    const answer = new AbortController();
    const timer = setTimeout(() => answer.abort(), ANSWER_MS);
    try {
      return await peerFetch(friend, `/api/peer/stream${playPathOf(key).slice('/play'.length)}`, { headers: { Range: `bytes=${have}-` }, signal: AbortSignal.any([controller.signal, answer.signal]) });
    } catch (err) {
      if (controller.signal.reason === 'stop') throw new Stopped();
      throw new Error(`${friend.name}'s MediaPeer is offline or unreachable (${(err as Error).message}).`);
    } finally {
      clearTimeout(timer);
    }
  }

  async function download(itemKey: string, res: Response, part: string, have: number, total: number, controller: AbortController): Promise<number> {
    const file = await open(part, have > 0 ? 'a' : 'w');
    let bytes = have;
    let checkpoint = Date.now();
    const idle = setTimeout(() => controller.abort('idle'), IDLE_MS);
    try {
      for await (const chunk of (res.body ?? []) as AsyncIterable<Uint8Array>) {
        idle.refresh();
        if (bytes + chunk.length > total) return bytes + chunk.length;
        await file.write(chunk);
        bytes += chunk.length;
        if (copying) {
          copying.bytes = bytes;
          copying.speed.add(bytes);
        }
        if (Date.now() - checkpoint >= CHECKPOINT_MS) {
          await file.sync();
          setStatus(itemKey, { state: 'copying', bytes, total });
          checkpoint = Date.now();
        }
      }
      return bytes;
    } catch (err) {
      const reason = controller.signal.reason;
      if (reason === 'stop') throw new Stopped();
      throw new Error(reason === 'idle' ? `The copy stalled: nothing arrived for ${IDLE_MS / 1000} s.` : `The copy broke off at ${bytes} of ${total} bytes (${(err as Error).message}).`);
    } finally {
      clearTimeout(idle);
      await file.sync();
      await file.close();
      if (controller.signal.reason === 'stop') setStatus(itemKey, { state: 'copying', bytes, total });
    }
  }

  kick();
  return {
    kick,
    report() {
      if (!copying) return { landed: [...landed] };
      const { itemKey, bytes, total } = copying;
      const bytesPerSec = copying.speed.perSec();
      return { copying: { itemKey, bytes, ...(total !== undefined && { total }), ...(bytesPerSec !== undefined && { bytesPerSec }) }, landed: [...landed] };
    },
    async stop() {
      stopped = true;
      clearTimeout(wake);
      current?.abort('stop');
      await draining;
    },
  };
}

type Answer = { start: number; total: number };

function readAnswer(res: Response, have: number, friend: string): Answer | string {
  if (res.status === 206) {
    const range = /^bytes (\d+)-\d+\/(\d+)$/.exec(res.headers.get('content-range') ?? '');
    if (!range) return `${friend}'s MediaPeer sent part of the file without saying which part.`;
    const start = Number(range[1]);
    if (start !== have && start !== 0) return `${friend}'s MediaPeer sent the wrong part of the file.`;
    return { start, total: Number(range[2]) };
  }
  if (res.status === 200) {
    const length = res.headers.get('content-length');
    return length && /^\d+$/.test(length) ? { start: 0, total: Number(length) } : `${friend}'s MediaPeer did not say how big the file is.`;
  }
  if (res.status === 404) return `${friend}'s MediaPeer no longer has this title.`;
  if (res.status === 401) return `${friend}'s MediaPeer no longer accepts this MediaPeer (HTTP 401).`;
  return `${friend}'s MediaPeer answered HTTP ${res.status}.`;
}

function paths(base: string, relPath: string): { dest: string; part: string } {
  const dest = insideRoot(base, relPath);
  return { dest, part: join(dirname(dest), `.${basename(dest)}${PART}`) };
}

// After a crash, a part file may run past what was last made safe on disk; resume from the checkpoint.
function resumeFrom(part: string, status: SaveStatus): number {
  const have = sizeOf(part);
  if (status.state !== 'copying' || status.bytes >= have) return have;
  truncateSync(part, status.bytes);
  return status.bytes;
}

// A part file is MediaPeer's own. Its folders go too when nothing else is left in them.
export function removePart(root: string, relPath: string): void {
  let base: string;
  try {
    base = realpathSync(root);
  } catch {
    return;
  }
  const { part } = paths(base, relPath);
  unlinkQuietly(part);
  for (let dir = dirname(part); !TOP_FOLDERS.some((top) => dir === join(base, top)) && dir.startsWith(base); dir = dirname(dir)) {
    try {
      rmdirSync(dir);
    } catch {
      break;
    }
  }
}

const foreign = (relPath: string) => `A file MediaPeer did not write is already at ${relPath}. MediaPeer never replaces it.`;

function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function sizeOf(path: string): number {
  try {
    return lstatSync(path).size;
  } catch {
    return 0;
  }
}

function isSameFile(a: string, b: string): boolean {
  try {
    const [x, y] = [lstatSync(a), lstatSync(b)];
    return x.isFile() && x.ino === y.ino && x.dev === y.dev;
  } catch {
    return false;
  }
}

function unlinkQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

export function diskOf(path: string): Disk {
  const s = statfsSync(path);
  return { size: s.blocks * s.bsize, free: s.bavail * s.bsize };
}

export function formatBytes(n: number): string {
  if (n >= 1e12) return `${(n / 1e12).toFixed(1)} TB`;
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`;
  return n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.ceil(n / 1e3)} KB`;
}
