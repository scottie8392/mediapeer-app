import { lstatSync, realpathSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { CopyKind, KeptBecause, Reason, RemovedWhy, SaveRecord, SaveStatus } from './domain.ts';
import { checkFoldersSync, insideRoot, MARKER, Refused } from './pointers.ts';
import { wantReasons } from './protector.ts';
import type { Care } from './protector.ts';

// What a copy is for (docs/screens.md). You saved it, the friend lost it, its file is not MediaPeer's, or
// Radarr or Sonarr has it now: kept for good. Otherwise kept while hearted when a heart keeps it, else until watched.
export function copyKind(record: SaveRecord): CopyKind {
  if (record.by === 'manual' || record.keptBecause !== undefined || record.status.state === 'handed-over') return 'forever';
  return record.reasons.includes('hearted') ? 'hearted' : 'watching';
}

// What keeps a protected copy now: whatever would copy it now, with hearts and watching counted whatever Settings
// says; and once it was kept for watching, that holds until it is played, or nobody played it for WATCHING_DAYS, or
// it was let go with Stream instead.
export function keepReasons(care: Care, had: Reason[]): Reason[] {
  const reasons = wantReasons(care);
  if (!reasons.includes('watching') && had.includes('watching') && !care.played && !care.stale && !care.released) reasons.push('watching');
  return reasons;
}

// What let a copy go once nothing keeps it (keepReasons gave none), for Recently removed: Stream instead; else, when it
// was kept for watching, played or nobody played it for WATCHING_DAYS; else its heart was taken away.
export function endedBy(care: Care, had: Reason[]): RemovedWhy {
  if (care.released) return 'stream-instead';
  if (had.includes('watching') && care.played) return 'watched';
  if (had.includes('watching') && care.stale) return 'unplayed';
  return 'unhearted';
}

// What the friend's MediaPeer said this sync about one of its titles: it has it (true), it does not (false), or
// nothing (undefined): it did not answer, or was not asked about that title. Only true lets a copy go.
export type FriendSays = (itemKey: string) => boolean | undefined;

export const NO_ANSWER: FriendSays = () => undefined;

// A copy's file as found: a plain file, nothing there, or something else in its place (a link, a folder, or a link
// among the folders above it).
export type FileFacts = { state: 'file'; size: number; mtimeMs: number } | { state: 'missing' } | { state: 'other' };

// The save folder, when it is MediaPeer's: there, and holding its marker. undefined (not mounted, say): judge nothing.
export function saveFolder(root: string): string | undefined {
  try {
    const base = realpathSync(root);
    return lstatSync(join(base, MARKER)).isFile() ? base : undefined;
  } catch {
    return undefined;
  }
}

export function fileOf(base: string, relPath: string): FileFacts {
  try {
    const file = insideRoot(base, relPath);
    checkFoldersSync(base, file);
    const stat = lstatSync(file);
    return stat.isFile() ? { state: 'file', size: stat.size, mtimeMs: stat.mtimeMs } : { state: 'other' };
  } catch (err) {
    if (err instanceof Refused) return { state: 'other' };
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing' };
    throw err;
  }
}

// The file MediaPeer wrote: a plain file of the recorded size, modified in the recorded second (whole seconds: a move
// between disks, such as Unraid's mover, may keep only those).
export function sameFile(facts: FileFacts, bytes: number, mtimeMs: number | undefined): boolean {
  return facts.state === 'file' && mtimeMs !== undefined && facts.size === bytes && Math.floor(facts.mtimeMs / 1000) === Math.floor(mtimeMs / 1000);
}

export type KeepInput = {
  records: SaveRecord[];
  // What the users do with a copy's title, or undefined when it cannot be judged this sync: the server does not list
  // the copy yet, or their data is still on its way onto it from another item.
  care(record: SaveRecord): Care | undefined;
  friend: FriendSays;
  file(record: SaveRecord): FileFacts;
};

// update: still kept (its reasons changed, its file's time is recorded at last, or a removal is called off).
// forever: kept for good from now on. remove: due to go back to streaming, marked removing. forget: a removal whose
// file is already gone (MediaPeer stopped right after deleting it); the record goes.
export type KeepPlan = { update: SaveRecord[]; forever: SaveRecord[]; remove: SaveRecord[]; forget: SaveRecord[] };

type Saved = Extract<SaveStatus, { state: 'saved' }>;

// Each copy MediaPeer holds in its folder, judged again every sync. A copy goes only when nothing keeps it, the friend
// answered and still lists the title, and its file is the one MediaPeer wrote; when the friend no longer has the title
// or the file is not MediaPeer's, it is kept for good instead. Without the friend's answer, nothing changes.
export function planKeep({ records, care, friend, file }: KeepInput): KeepPlan {
  const plan: KeepPlan = { update: [], forever: [], remove: [], forget: [] };
  for (const record of records) {
    const s = record.status;
    if (s.state !== 'saved' && s.state !== 'removing') continue;
    const facts = file(record);
    if (facts.state === 'missing') {
      if (s.state === 'removing') plan.forget.push(record);
      continue;
    }
    const saved: Saved = s.state === 'saved' ? s : { state: 'saved', bytes: s.bytes, savedAt: s.savedAt, mtimeMs: s.mtimeMs };
    const callOff = () => void (s.state === 'removing' && plan.update.push({ ...record, status: saved }));
    const c = copyKind(record) === 'forever' ? undefined : care(record);
    if (!c) {
      callOff();
      continue;
    }
    // A copy from before 2026-12-12 has no recorded time: its file at the recorded size is taken as MediaPeer's.
    const mtimeMs = saved.mtimeMs ?? (facts.state === 'file' && facts.size === saved.bytes ? facts.mtimeMs : undefined);
    const reasons = keepReasons(c, record.reasons);
    if (reasons.length > 0) {
      if (s.state === 'removing' || reasons.join() !== record.reasons.join() || mtimeMs !== saved.mtimeMs) {
        plan.update.push({ ...record, reasons, status: { ...saved, ...(mtimeMs !== undefined && { mtimeMs }) } });
      }
      continue;
    }
    const has = friend(record.itemKey);
    if (has === undefined) {
      callOff();
      continue;
    }
    const forever = (keptBecause: KeptBecause) => plan.forever.push({ ...record, reasons: [], keptBecause, status: saved });
    if (!has) forever('friend-lost');
    else if (!sameFile(facts, saved.bytes, mtimeMs)) forever('file-changed');
    else if (s.state === 'saved') plan.remove.push({ ...record, status: { state: 'removing', bytes: saved.bytes, savedAt: saved.savedAt, mtimeMs: mtimeMs!, why: endedBy(c, record.reasons) } });
  }
  return plan;
}

export type Deleted = 'deleted' | 'missing' | 'not-ours';

// Deletes a copy going back to streaming. A last look first: it must still be the file MediaPeer wrote. Nothing is
// awaited from the look to the delete. The caller records the delete, then takes the server's files for it and the
// folders it leaves empty (removeLeftovers in pointers.ts).
export function deleteCopy(base: string, relPath: string, bytes: number, mtimeMs: number): Deleted {
  const facts = fileOf(base, relPath);
  if (facts.state === 'missing') return 'missing';
  if (!sameFile(facts, bytes, mtimeMs)) return 'not-ours';
  unlinkSync(insideRoot(base, relPath));
  return 'deleted';
}
