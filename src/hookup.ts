import type { PointerOutcome, PointerPlan, ScanDue } from './domain.ts';
import { libraryClient } from './mediaserver.ts';
import type { LibraryClient } from './mediaserver.ts';
import { applyPointers, claimRoot, reconcile } from './pointers.ts';
import type { Refusal, TopFolder } from './pointers.ts';
import type { Store } from './store.ts';

export type PointerConfig = { root: string; rootOnServer: string };
export type LibraryIds = { movieLibraryId: string; tvLibraryId: string };
export type Unhooked = { foldersRemoved: number; filesRemoved: number; refused: Refusal[] };

export class NotReady extends Error {}

// The Movies and TV folders of a MediaPeer root (pointers or saved copies), as the media server sees them.
export function serverFolders(config: PointerConfig): [string, string] {
  const base = config.rootOnServer.replace(/\/+$/, '');
  return [`${base}/Movies`, `${base}/TV`];
}

function libraryFor(store: Store, config: PointerConfig, saves?: PointerConfig): LibraryClient {
  const setup = store.get('setup');
  if (setup.state !== 'linked' || !setup.apiKey) {
    throw new NotReady('Link your media server with an admin login first. MediaPeer needs its own API key to change a library.');
  }
  return libraryClient({ kind: setup.kind, url: setup.url, token: setup.apiKey }, [...serverFolders(config), ...(saves ? serverFolders(saves) : [])]);
}

export function withScans(due: ScanDue, ids: string[], reason: ScanDue[string]): ScanDue {
  const merged = { ...due };
  for (const id of ids) if (merged[id] !== 'folder-added') merged[id] = reason;
  return merged;
}

const movedScans = (due: ScanDue, from: string[], to: string[]) => withScans(withScans(due, from, 'files-changed'), to, 'folder-added');

// Saved copies go in the same libraries as the pointers, from their own root.
export async function hook(store: Store, config: PointerConfig, ids: LibraryIds & { onlyKeys?: string[] }, saves?: PointerConfig): Promise<void> {
  const library = libraryFor(store, config, saves);
  const added: string[] = [];
  for (const root of saves ? [config, saves] : [config]) {
    claimRoot(root.root);
    const [movies, tv] = serverFolders(root);
    if (await library.addPath(ids.movieLibraryId, movies)) added.push(ids.movieLibraryId);
    if (await library.addPath(ids.tvLibraryId, tv)) added.push(ids.tvLibraryId);
  }
  store.put({ writeMode: { state: 'writing', ...ids }, scanDue: withScans(store.get('scanDue'), added, 'folder-added') });
}

// Moves MediaPeer's folders into the chosen libraries, each into its new library before out of every other, so a stop
// halfway leaves the titles showing and running it again finishes. The scans are written down before any library
// changes, so the next sync still does them after a stop. The same libraries again change nothing.
export async function move(store: Store, config: PointerConfig, ids: LibraryIds, saves?: PointerConfig): Promise<void> {
  const writeMode = store.get('writeMode');
  if (writeMode.state !== 'writing') throw new NotReady("Add your friend's titles first: there is nothing to move yet.");
  const library = libraryFor(store, config, saves);
  const roots = saves ? [config, saves] : [config];
  for (const root of roots) claimRoot(root.root);
  const moved = (['movieLibraryId', 'tvLibraryId'] as const).filter((k) => writeMode[k] !== ids[k]);
  let due = movedScans(store.get('scanDue'), moved.map((k) => writeMode[k]), moved.map((k) => ids[k]));
  store.put({ scanDue: due });
  for (const root of roots) {
    const [movies, tv] = serverFolders(root);
    for (const [folder, id] of [[movies, ids.movieLibraryId], [tv, ids.tvLibraryId]] as const) {
      const added = await library.addPath(id, folder);
      due = movedScans(due, await library.removePath(folder, id), added ? [id] : []);
    }
  }
  store.put({ writeMode: { ...writeMode, ...ids }, scanDue: due });
  if (Object.keys(due).length === 0) return;
  await library.scan(due);
  store.put({ scanDue: {} });
}

// A file in MediaPeer's save folder came or went (a copy landed, moved to Radarr or Sonarr, or was removed): the
// library that shows it is scanned at the next chance.
export function markChanged(store: Store, relPath: string): void {
  const writeMode = store.get('writeMode');
  if (writeMode.state !== 'writing') return;
  const libraryOf: Record<TopFolder, string> = { Movies: writeMode.movieLibraryId, TV: writeMode.tvLibraryId };
  store.put({ scanDue: withScans(store.get('scanDue'), [libraryOf[relPath.split('/')[0] as TopFolder]], 'files-changed') });
}

// Scans the libraries waiting for one now. Written down first, so a scan that fails is done by the next sync.
export async function rescan(store: Store, config: PointerConfig): Promise<void> {
  const due = store.get('scanDue');
  if (Object.keys(due).length === 0) return;
  await libraryFor(store, config).scan(due);
  store.put({ scanDue: {} });
}

export async function unhook(store: Store, config: PointerConfig): Promise<Unhooked> {
  const library = libraryFor(store, config);
  store.put({ writeMode: { state: 'dry-run' } });
  const held: string[] = [];
  for (const folder of serverFolders(config)) held.push(...(await library.removePath(folder)));
  await library.scan(withScans({}, held, 'files-changed'));
  store.put({ scanDue: {} });
  await library.refreshPeople();
  const recorded = store.pointers();
  const files = recorded.length > 0 ? applyPointers(config.root, reconcile([], recorded), store) : { removed: 0, refused: [] };
  return { foldersRemoved: held.length, filesRemoved: files.removed, refused: files.refused };
}

// keep: pointers to leave in place this time, by relPath, even if no plan wants them.
export async function writePointers(store: Store, config: PointerConfig, ids: LibraryIds, plans: PointerPlan[], keep?: Set<string>): Promise<PointerOutcome> {
  try {
    const library = libraryFor(store, config);
    const actions = reconcile(plans, store.pointers());
    if (keep) actions.remove = actions.remove.filter((r) => !keep.has(r.relPath));
    const applied = applyPointers(config.root, actions, store);
    const refused = new Set(applied.refused.map((r) => r.relPath));
    const changed = new Set([...actions.write, ...actions.rewrite, ...actions.remove].filter((a) => !refused.has(a.relPath)).map((a) => a.relPath.split('/')[0] as TopFolder));
    const libraryOf: Record<TopFolder, string> = { Movies: ids.movieLibraryId, TV: ids.tvLibraryId };
    const due = withScans(store.get('scanDue'), [...changed].map((top) => libraryOf[top]), 'files-changed');
    store.put({ scanDue: due });
    const scanned = Object.keys(due).length > 0;
    if (scanned) {
      await library.scan(due);
      store.put({ scanDue: {} });
    }
    return { ok: true, ...applied, scanned };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}
