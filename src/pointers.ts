import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, parse, resolve, sep } from 'node:path';
import type { PointerPlan, PointerRecord } from './domain.ts';
import { mediaFileSidecars, TITLE_SIDECARS } from './sidecars.ts';
import type { Sidecars } from './sidecars.ts';

export const MARKER = '.mediapeer-root';
// Jellyfin 12.4 skips a library folder it finds empty ("inaccessible or empty") and keeps the items it had, so the
// last pointer taken from Movies or TV would stay listed. A hidden file keeps each one from ever being empty; a
// drive that is not mounted still shows the folder empty, as Jellyfin's guard expects.
export const KEEP = '.mediapeer-folder';
export const TOP_FOLDERS = ['Movies', 'TV'] as const;
export type TopFolder = (typeof TOP_FOLDERS)[number];

export type PointerActions = { write: PointerPlan[]; rewrite: PointerPlan[]; remove: PointerRecord[] };
export type Refusal = { relPath: string; reason: string };
export type Applied = { written: number; rewritten: number; removed: number; refused: Refusal[] };
export type PointerLog = {
  pointer(relPath: string): PointerRecord | undefined;
  holdsPointer(folder: string, except: string): boolean;
  recordPointer(record: PointerRecord): void;
  forgetPointer(relPath: string): void;
};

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
    writeFileSync(join(base, MARKER), 'MediaPeer writes files in this folder, and deletes only the ones it wrote.\n', { flag: 'wx' });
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

export function applyPointers(root: string, actions: PointerActions, log: PointerLog, now = new Date()): Applied {
  const base = claimRoot(root);
  const applied: Applied = { written: 0, rewritten: 0, removed: 0, refused: [] };
  const attempt = (relPath: string, step: () => void) => {
    try {
      step();
    } catch (err) {
      if (!(err instanceof Refused) && !isFsError(err)) throw err;
      applied.refused.push({ relPath, reason: (err as Error).message });
    }
  };

  for (const [plans, count] of [
    [actions.write, 'written'],
    [actions.rewrite, 'rewritten'],
  ] as const) {
    for (const plan of plans) {
      attempt(plan.relPath, () => {
        writePointer(base, plan, log);
        log.recordPointer({ relPath: plan.relPath, itemKey: plan.itemKey, playUrl: plan.playUrl, mtime: plan.mtime, writtenAt: now.toISOString() });
        applied[count]++;
      });
    }
  }
  for (const record of actions.remove) {
    attempt(record.relPath, () => {
      removePointer(base, record, log);
      log.forgetPointer(record.relPath);
      applied.removed++;
    });
  }
  return applied;
}

const line = (playUrl: string) => `${playUrl}\n`;

function writePointer(base: string, plan: PointerPlan, log: PointerLog): void {
  const file = insideRoot(base, plan.relPath);
  ensureFolders(base, file);
  const kind = kindOf(file);
  if (kind === 'dir' || kind === 'other' || (kind === 'file' && !isOurs(file, plan.relPath, log, line(plan.playUrl)))) {
    throw new Refused('something MediaPeer did not write is in the way');
  }
  const temp = join(dirname(file), `.${basename(file)}.mediapeer-tmp`);
  rmSync(temp, { force: true });
  writeFileSync(temp, line(plan.playUrl), { flag: 'wx', mode: 0o644 });
  const when = new Date(plan.mtime);
  utimesSync(temp, when, when);
  renameSync(temp, file);
}

// A pointer takes with it the files the media server wrote for it. A folder with no pointer left in it also loses
// the server's files for its movie, show or season. Anything else stays, and so does the folder that holds it.
function removePointer(base: string, record: PointerRecord, log: PointerLog): void {
  const file = insideRoot(base, record.relPath);
  checkFolders(base, file);
  const kind = kindOf(file);
  if (kind === 'file' && isOurs(file, record.relPath, log)) unlinkSync(file);
  else if (kind !== 'missing') throw new Refused('the file there is not the one MediaPeer wrote');
  removeLeftovers(base, file, (folder) => log.holdsPointer(folder, record.relPath));
}

// After MediaPeer took a file away: the files the media server wrote for it, and each folder above it, up to (not
// including) Movies or TV, that holds nothing else of MediaPeer's (holds, by the folder's path under the root) loses
// the server's files for its movie, show or season. Anything else stays, and so does the folder that holds it.
export function removeLeftovers(base: string, file: string, holds: (folder: string) => boolean): void {
  removeSidecars(dirname(file), mediaFileSidecars(parse(file).name));
  for (let dir = dirname(file); dirname(dir) !== base; dir = dirname(dir)) {
    if (holds(dir.slice(base.length + 1).split(sep).join('/'))) break;
    removeSidecars(dir, TITLE_SIDECARS);
    quietly(() => rmdirSync(dir));
  }
}

function removeSidecars(dir: string, sidecars: Sidecars): void {
  for (const name of entries(dir)) {
    quietly(() => {
      const path = join(dir, name);
      const kind = kindOf(path);
      const inside = kind === 'dir' ? sidecars.folder(name) : undefined;
      if (kind === 'file' && sidecars.file(name)) unlinkSync(path);
      else if (inside) removeFilesIn(path, inside);
    });
  }
}

function removeFilesIn(dir: string, wanted: (name: string) => boolean): void {
  for (const name of entries(dir)) {
    quietly(() => {
      const path = join(dir, name);
      const kind = kindOf(path);
      if (kind === 'file' && wanted(name)) unlinkSync(path);
      else if (kind === 'dir') removeFilesIn(path, wanted);
    });
  }
  quietly(() => rmdirSync(dir));
}

// A file MediaPeer may not delete, or a folder that still holds something, stays where it is, like a foreign file.
function quietly(step: () => void): void {
  try {
    step();
  } catch (err) {
    if (!isFsError(err)) throw err;
  }
}

function entries(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch (err) {
    if (isFsError(err)) return [];
    throw err;
  }
}

function isOurs(file: string, relPath: string, log: PointerLog, planned?: string): boolean {
  const content = readFileSync(file, 'utf8');
  const recorded = log.pointer(relPath);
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

export function ensureFolders(base: string, file: string): void {
  for (const dir of folders(base, file)) {
    const kind = kindOf(dir);
    if (kind === 'missing') mkdirSync(dir);
    else if (kind !== 'dir') throw new Refused(`${dir.slice(base.length + 1)} is a link or a file, not a folder`);
  }
}

export function checkFolders(base: string, file: string): void {
  for (const dir of folders(base, file)) {
    const kind = kindOf(dir);
    if (kind !== 'dir' && kind !== 'missing') throw new Refused(`${dir.slice(base.length + 1)} is a link or a file, not a folder`);
  }
}

function folders(base: string, file: string): string[] {
  const parts = file.slice(base.length + 1).split(sep).slice(0, -1);
  return parts.map((_, i) => join(base, ...parts.slice(0, i + 1)));
}

function kindOf(path: string): 'missing' | 'file' | 'dir' | 'other' {
  try {
    const stat = lstatSync(path);
    return stat.isFile() ? 'file' : stat.isDirectory() ? 'dir' : 'other';
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw err;
  }
}

function isFsError(err: unknown): boolean {
  return typeof (err as NodeJS.ErrnoException)?.code === 'string';
}
