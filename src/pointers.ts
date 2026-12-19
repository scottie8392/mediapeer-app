import { lstatSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rename, rm, rmdir, unlink, utimes, writeFile } from 'node:fs/promises';
import { basename, dirname, join, parse, resolve, sep } from 'node:path';
import type { PointerPlan, PointerRecord } from './domain.ts';
import { mediaFileSidecars, TITLE_SIDECARS } from './sidecars.ts';
import type { Sidecars } from './sidecars.ts';

export const MARKER = '.mediapeer-root';
// What the marker says, true to removeLeftovers below: what MediaPeer wrote, plus what was made beside it.
export const MARKER_TEXT =
  'MediaPeer writes files in this folder. It deletes only the files it wrote, and, beside them, the artwork, .nfo and thumbnail files a media server saves for them and the .DS_Store, Thumbs.db and desktop.ini files a computer leaves. Anything else here stays.\n';
// Jellyfin 12.4 skips a library folder it finds empty ("inaccessible or empty") and keeps the items it had, so the
// last pointer taken from Movies or TV would stay listed. A hidden file keeps each one from ever being empty; a
// drive that is not mounted still shows the folder empty, as Jellyfin's guard expects.
export const KEEP = '.mediapeer-folder';
export const TOP_FOLDERS = ['Movies', 'TV'] as const;
export type TopFolder = (typeof TOP_FOLDERS)[number];

export type PointerActions = { write: PointerPlan[]; rewrite: PointerPlan[]; remove: PointerRecord[] };
export type Refusal = { relPath: string; reason: string };
export type Applied = { written: number; rewritten: number; removed: number; refused: Refusal[] };
// A pointer's record after a change: the record kept, or null once its file is gone.
export type PointerChange = { relPath: string; record: PointerRecord | null };
// What applyPointers keeps in the store. Each batch of changes is recorded in one transaction, together with the
// journal: the changes the next batch is about to make to the folder. A run that stops part-way leaves the journal,
// and the next run settles each of its pointers by what is on disk before it reconciles.
export type PointerLog = {
  pointers(): PointerRecord[];
  pointerJournal(): PointerChange[];
  changePointers(changes: PointerChange[], journal: PointerChange[]): void;
};
// keep: pointers to leave in place this time, by relPath, even if no plan wants them. progress: before the first and after each pointer,
// how many of this run's changes are done. batch: changes per transaction.
export type ApplyOptions = { keep?: Set<string>; now?: Date; progress?: (done: number, total: number) => void; batch?: number };

export class RootRefused extends Error {}
export class Refused extends Error {}

export function reconcile(desired: PointerPlan[], recorded: PointerRecord[]): PointerActions {
  const byPath = new Map(recorded.map((r) => [r.relPath, r]));
  const wanted = new Set(desired.map((p) => p.relPath));
  const actions: PointerActions = { write: [], rewrite: [], remove: recorded.filter((r) => !wanted.has(r.relPath)) };
  for (const plan of desired) {
    const had = byPath.get(plan.relPath);
    if (!had) actions.write.push(plan);
    else if (had.playUrl !== plan.playUrl || had.mtime !== plan.mtime) actions.rewrite.push(plan);
  }
  return actions;
}

export function claimRoot(root: string): string {
  mkdirSync(root, { recursive: true });
  const base = realpathSync(root);
  const entries = readdirSync(base);
  if (!entries.includes(MARKER)) {
    if (entries.length > 0) {
      throw new RootRefused(`${root} already holds files and has no ${MARKER} marker. MediaPeer writes only into an empty folder or one it set up.`);
    }
    writeFileSync(join(base, MARKER), MARKER_TEXT, { flag: 'wx' });
  }
  if (!lstatSync(join(base, MARKER)).isFile()) throw new RootRefused(`${join(root, MARKER)} is not a file MediaPeer made.`);
  for (const top of TOP_FOLDERS) {
    mkdirSync(join(base, top), { recursive: true });
    try {
      writeFileSync(join(base, top, KEEP), 'MediaPeer keeps this file so the folder is never empty.\n', { flag: 'wx' });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
  return base;
}

const BATCH = 500;

// Brings the folder in line with the plans: writes and rewrites pointers, then removes the ones no plan wants. Every
// file step is awaited, so MediaPeer keeps answering while thousands are written; the records go to the store a
// batch at a time. A run that stopped part-way is settled first (settleJournal), so nothing it did is lost or left.
export async function applyPointers(root: string, desired: PointerPlan[], log: PointerLog, opts: ApplyOptions = {}): Promise<Applied & { changed: TopFolder[] }> {
  const { keep, now = new Date(), progress, batch = BATCH } = opts;
  const applied: Applied = { written: 0, rewritten: 0, removed: 0, refused: [] };
  const journal = log.pointerJournal();
  let recorded = log.pointers();
  // Nothing written and nothing to write: the folder is not claimed, so a run with no pointers never makes one.
  if (journal.length === 0 && recorded.length === 0 && desired.length === 0) return { ...applied, changed: [] };
  const base = claimRoot(root);
  const index = pointerIndex(recorded);
  const known = new Map<string, boolean>();
  if (journal.length > 0) {
    log.changePointers(await settleJournal(base, journal, index), []);
    recorded = index.all();
  }
  const actions = reconcile(desired, recorded);
  if (keep) actions.remove = actions.remove.filter((r) => !keep.has(r.relPath));
  const record = (plan: PointerPlan): PointerRecord => ({ relPath: plan.relPath, itemKey: plan.itemKey, playUrl: plan.playUrl, mtime: plan.mtime, writtenAt: now.toISOString() });
  const steps = [
    ...actions.write.map((plan) => ({ relPath: plan.relPath, record: record(plan), count: 'written' as const })),
    ...actions.rewrite.map((plan) => ({ relPath: plan.relPath, record: record(plan), count: 'rewritten' as const })),
    ...actions.remove.map((r) => ({ relPath: r.relPath, record: null, count: 'removed' as const })),
  ];
  const changed = new Set<TopFolder>();
  const intents = (from: number) => steps.slice(from, from + batch).map(({ relPath, record }) => ({ relPath, record }));
  if (steps.length > 0) log.changePointers([], intents(0));
  if (steps.length > 0) progress?.(0, steps.length);
  for (let from = 0; from < steps.length; from += batch) {
    const changes: PointerChange[] = [];
    for (const step of steps.slice(from, from + batch)) {
      try {
        if (step.record) await writePointer(base, step.record, index, known);
        else await removePointer(base, step.relPath, index);
        index.set(step.relPath, step.record);
        changes.push({ relPath: step.relPath, record: step.record });
        changed.add(step.relPath.split('/')[0] as TopFolder);
        applied[step.count]++;
      } catch (err) {
        if (!(err instanceof Refused) && !isFsError(err)) throw err;
        applied.refused.push({ relPath: step.relPath, reason: (err as Error).message });
      }
      progress?.(applied.written + applied.rewritten + applied.removed + applied.refused.length, steps.length);
    }
    log.changePointers(changes, intents(from + batch));
  }
  return { ...applied, changed: [...changed] };
}

// The journal a stopped run left: each of its pointers is settled by what is on disk. A file that holds the link the
// change was writing is recorded; a file that is gone is forgotten, with the files the server wrote for it (the removal
// had got that far, or the write had not started). Anything else keeps the record it had, and the run after it
// rewrites, removes or refuses that pointer as usual.
async function settleJournal(base: string, journal: PointerChange[], index: PointerIndex): Promise<PointerChange[]> {
  const settled: PointerChange[] = [];
  for (const { relPath, record } of journal) {
    try {
      const file = insideRoot(base, relPath);
      await checkFolders(base, file);
      await rm(tempOf(file), { force: true });
      const kind = await kindOf(file);
      if (record && kind === 'file' && (await readFile(file, 'utf8')) === line(record.playUrl)) {
        index.set(relPath, record);
        settled.push({ relPath, record });
      } else if (kind === 'missing') {
        await removeLeftovers(base, file, (folder) => index.holds(folder, relPath));
        index.set(relPath, null);
        settled.push({ relPath, record: null });
      }
    } catch (err) {
      if (!(err instanceof Refused) && !isFsError(err)) throw err;
    }
  }
  return settled;
}

type PointerIndex = ReturnType<typeof pointerIndex>;

// The recorded pointers by path, and how many sit under each folder, kept in step with this run's changes: whether a
// folder still holds one of MediaPeer's pointers is answered without the store.
function pointerIndex(recorded: PointerRecord[]) {
  const records = new Map<string, PointerRecord>();
  const under = new Map<string, number>();
  const count = (relPath: string, by: number) => {
    for (let i = relPath.lastIndexOf('/'); i > 0; i = relPath.lastIndexOf('/', i - 1)) {
      const folder = relPath.slice(0, i);
      under.set(folder, (under.get(folder) ?? 0) + by);
    }
  };
  const set = (relPath: string, record: PointerRecord | null) => {
    const had = records.has(relPath);
    if (record) records.set(relPath, record);
    else records.delete(relPath);
    if (had !== (record !== null)) count(relPath, record ? 1 : -1);
  };
  for (const r of recorded) set(r.relPath, r);
  return {
    get: (relPath: string) => records.get(relPath),
    set,
    // Whether the folder (by its path under the root) holds a pointer other than except.
    holds: (folder: string, except: string) => (under.get(folder) ?? 0) - (records.has(except) && except.startsWith(`${folder}/`) ? 1 : 0) > 0,
    all: () => [...records.values()].sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0)),
  };
}

const line = (playUrl: string) => `${playUrl}\n`;
const tempOf = (file: string) => join(dirname(file), `.${basename(file)}.mediapeer-tmp`);

// A pointer in a folder this run made has nothing in its way, so it skips the look at its own path.
async function writePointer(base: string, record: PointerRecord, index: PointerIndex, known: Map<string, boolean>): Promise<void> {
  const file = insideRoot(base, record.relPath);
  const fresh = await ensureFolders(base, file, known);
  const kind = fresh ? 'missing' : await kindOf(file);
  if (kind === 'dir' || kind === 'other' || (kind === 'file' && !(await isOurs(file, index.get(record.relPath), line(record.playUrl))))) {
    throw new Refused('something MediaPeer did not write is in the way');
  }
  const temp = tempOf(file);
  // A temp file is only ever left by a run that stopped between its write and its rename.
  await writeFile(temp, line(record.playUrl), { flag: 'wx', mode: 0o644 }).catch(async (err: NodeJS.ErrnoException) => {
    if (err.code !== 'EEXIST') throw err;
    await rm(temp);
    await writeFile(temp, line(record.playUrl), { flag: 'wx', mode: 0o644 });
  });
  const when = new Date(record.mtime);
  await utimes(temp, when, when);
  await rename(temp, file);
}

// A pointer takes with it the files the media server wrote for it. A folder with no pointer left in it also loses
// the server's files for its movie, show or season. Anything else stays, and so does the folder that holds it.
async function removePointer(base: string, relPath: string, index: PointerIndex): Promise<void> {
  const file = insideRoot(base, relPath);
  await checkFolders(base, file);
  const kind = await kindOf(file);
  if (kind === 'file' && (await isOurs(file, index.get(relPath)))) await unlink(file);
  else if (kind !== 'missing') throw new Refused('the file there is not the one MediaPeer wrote');
  await removeLeftovers(base, file, (folder) => index.holds(folder, relPath));
}

// After MediaPeer took a file away: the files the media server wrote for it, and each folder above it, up to (not
// including) Movies or TV, that holds nothing else of MediaPeer's (holds, by the folder's path under the root) loses
// the server's files for its movie, show or season. Anything else stays, and so does the folder that holds it.
export async function removeLeftovers(base: string, file: string, holds: (folder: string) => boolean): Promise<void> {
  await removeSidecars(dirname(file), mediaFileSidecars(parse(file).name));
  for (let dir = dirname(file); dirname(dir) !== base; dir = dirname(dir)) {
    if (holds(dir.slice(base.length + 1).split(sep).join('/'))) break;
    await removeSidecars(dir, TITLE_SIDECARS);
    await quietly(() => rmdir(dir));
  }
}

// Only a name the server writes is looked at, so a folder of many episodes costs one listing.
async function removeSidecars(dir: string, sidecars: Sidecars): Promise<void> {
  for (const name of await entries(dir)) {
    const inside = sidecars.folder(name);
    if (!inside && !sidecars.file(name)) continue;
    await quietly(async () => {
      const path = join(dir, name);
      const kind = await kindOf(path);
      if (kind === 'file' && sidecars.file(name)) await unlink(path);
      else if (kind === 'dir' && inside) await removeFilesIn(path, inside);
    });
  }
}

async function removeFilesIn(dir: string, wanted: (name: string) => boolean): Promise<void> {
  for (const name of await entries(dir)) {
    await quietly(async () => {
      const path = join(dir, name);
      const kind = await kindOf(path);
      if (kind === 'file' && wanted(name)) await unlink(path);
      else if (kind === 'dir') await removeFilesIn(path, wanted);
    });
  }
  await quietly(() => rmdir(dir));
}

// A file MediaPeer may not delete, or a folder that still holds something, stays where it is, like a foreign file.
async function quietly(step: () => Promise<unknown>): Promise<void> {
  try {
    await step();
  } catch (err) {
    if (!isFsError(err)) throw err;
  }
}

async function entries(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (err) {
    if (isFsError(err)) return [];
    throw err;
  }
}

async function isOurs(file: string, recorded: PointerRecord | undefined, planned?: string): Promise<boolean> {
  const content = await readFile(file, 'utf8');
  return content === planned || (recorded !== undefined && content === line(recorded.playUrl));
}

export function insideRoot(base: string, relPath: string): string {
  const parts = relPath.split('/');
  const top = parts[0] as TopFolder;
  if (!TOP_FOLDERS.includes(top) || parts.length < 2 || parts.some((p) => p === '' || p === '.' || p === '..' || /[\\\0]/.test(p))) {
    throw new Refused('the path leaves the pointer folder');
  }
  const file = resolve(base, ...parts);
  if (!file.startsWith(base + sep)) throw new Refused('the path leaves the pointer folder');
  return file;
}

// The folders on the way to file, made where missing; a link or a file on the way is refused. Answers whether this
// run made the last one, so nothing but this run's own pointers can be in it. known: each folder already checked in
// this run, and whether the run made it.
async function ensureFolders(base: string, file: string, known: Map<string, boolean>): Promise<boolean> {
  const dirs = folders(base, file);
  for (const dir of dirs) {
    if (known.has(dir)) continue;
    const kind = await kindOf(dir);
    if (kind === 'missing') await mkdir(dir);
    else if (kind !== 'dir') throw new Refused(`${dir.slice(base.length + 1)} is a link or a file, not a folder`);
    known.set(dir, kind === 'missing');
  }
  return known.get(dirs.at(-1)!) === true;
}

async function checkFolders(base: string, file: string): Promise<void> {
  for (const dir of folders(base, file)) {
    const kind = await kindOf(dir);
    if (kind !== 'dir' && kind !== 'missing') throw new Refused(`${dir.slice(base.length + 1)} is a link or a file, not a folder`);
  }
}

// The same checks, for the saver and the keeper, which make or look at one file at a time.
export function ensureFoldersSync(base: string, file: string): void {
  for (const dir of folders(base, file)) {
    const kind = kindOfSync(dir);
    if (kind === 'missing') mkdirSync(dir);
    else if (kind !== 'dir') throw new Refused(`${dir.slice(base.length + 1)} is a link or a file, not a folder`);
  }
}

export function checkFoldersSync(base: string, file: string): void {
  for (const dir of folders(base, file)) {
    const kind = kindOfSync(dir);
    if (kind !== 'dir' && kind !== 'missing') throw new Refused(`${dir.slice(base.length + 1)} is a link or a file, not a folder`);
  }
}

function folders(base: string, file: string): string[] {
  const parts = file.slice(base.length + 1).split(sep).slice(0, -1);
  return parts.map((_, i) => join(base, ...parts.slice(0, i + 1)));
}

type Kind = 'missing' | 'file' | 'dir' | 'other';
const kindOfStat = (stat: { isFile(): boolean; isDirectory(): boolean }): Kind => (stat.isFile() ? 'file' : stat.isDirectory() ? 'dir' : 'other');

async function kindOf(path: string): Promise<Kind> {
  try {
    return kindOfStat(await lstat(path));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw err;
  }
}

function kindOfSync(path: string): Kind {
  try {
    return kindOfStat(lstatSync(path));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw err;
  }
}

function isFsError(err: unknown): boolean {
  return typeof (err as NodeJS.ErrnoException)?.code === 'string';
}
