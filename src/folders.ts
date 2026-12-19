import { randomBytes } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { posix } from 'node:path';
import type { FolderCheck } from './domain.ts';
import { NotReady } from './hookup.ts';
import type { PointerConfig } from './hookup.ts';
import { folderLister } from './mediaserver.ts';
import type { FolderLister } from './mediaserver.ts';
import type { SaveConfig } from './saver.ts';
import type { Store } from './store.ts';

// MediaPeer's two folders, each as MediaPeer sees it and as the media server sees it: the pointers to the friend's
// titles, and the saved copies.
export type Roots = { pointers?: PointerConfig; saves?: SaveConfig };

// Where the folders come from, read once at start (serve.ts): named outright (MEDIAPEER_POINTER_ROOT,
// MEDIAPEER_SAVE_ROOT), made by MediaPeer in the media share it is given (MEDIAPEER_MEDIA_ROOT), or not set.
export type FolderSource = { from: 'env'; roots: Roots } | { from: 'share'; mediaRoot: string } | { from: 'none' };

// What the page shows: found (named outright, or seen by the media server), not checked yet (with why the last check
// failed), not seen (with the folders the server's libraries use), or no media share at all.
export type FolderStatus = { state: 'found' } | Exclude<FolderCheck, { state: 'found' }> | { state: 'no-share' };

// The folders as they are at the moment of asking. Everything that uses them asks each time: they appear once setup
// finds where the media server sees the share.
export type Folders = {
  roots(): Roots;
  // MediaPeer's folder in the media share, which holds both, when it has one: where it is, also before it is found.
  share(): string | undefined;
  // One folder, or NotReady saying how to get it.
  need<K extends keyof Roots>(which: K): NonNullable<Roots[K]>;
  status(): FolderStatus;
  // Looks for the media share on the linked server and keeps what it finds. A check that fails keeps what an earlier
  // one found, or records why when none has, and throws.
  check(): Promise<FolderStatus>;
};

// MediaPeer's folder in the media share, which holds its two folders.
export const SHARE_FOLDER = 'mediapeer';

const UNSET: Record<keyof Roots, string> = {
  pointers: 'Set MEDIAPEER_POINTER_ROOT and MEDIAPEER_POINTER_ROOT_ON_SERVER first.',
  saves: 'Set MEDIAPEER_SAVE_ROOT and MEDIAPEER_SAVE_ROOT_ON_SERVER first.',
};
const NO_SHARE =
  "MediaPeer has no media share. Set MEDIAPEER_MEDIA_ROOT (on Unraid, Media share in MediaPeer's Docker settings; with docker compose, the part before :/media in docker-compose.yml), or name both folders with MEDIAPEER_POINTER_ROOT and MEDIAPEER_SAVE_ROOT and their _ON_SERVER settings.";
const NOT_SEEN =
  "Your media server can't see MediaPeer's folder yet. Set MediaPeer's media share to the same folder you gave your media server: on Unraid, Media share in MediaPeer's Docker settings; with docker compose, the part before :/media in docker-compose.yml.";

export function rootsOf(source: FolderSource, check: FolderCheck): Roots {
  if (source.from === 'env') return source.roots;
  if (source.from === 'none' || check.state !== 'found') return {};
  const mine = posix.join(source.mediaRoot, SHARE_FOLDER);
  const theirs = posix.join(check.rootOnServer, SHARE_FOLDER);
  return {
    pointers: { root: posix.join(mine, 'titles'), rootOnServer: posix.join(theirs, 'titles') },
    saves: { root: posix.join(mine, 'saved'), rootOnServer: posix.join(theirs, 'saved') },
  };
}

// The libraries' own folders, without MediaPeer's folders already in them.
const libraryFolders = (locations: string[]) => [...new Set(locations)].filter((l) => !l.split('/').includes(SHARE_FOLDER)).sort();

// Where the media server may see the media share: each folder above a library's folders, longest first, down to "/"
// (a server that sees the libraries only as /movies and /tv can be given /mediapeer). Never a library's folder or one
// inside it, since that library would then list MediaPeer's files as its own.
export function candidates(locations: string[]): string[] {
  const libraries = libraryFolders(locations)
    .filter((l) => l.startsWith('/'))
    .map((l) => posix.normalize(l).replace(/\/+$/, ''))
    .filter((l) => l !== '');
  const inLibrary = (p: string) => libraries.some((l) => p === l || p.startsWith(`${l}/`));
  const found = new Set<string>();
  for (const l of libraries) {
    for (let p = posix.dirname(l); ; p = posix.dirname(p)) {
      if (!inLibrary(p)) found.add(p);
      if (p === '/') break;
    }
  }
  return [...found].sort((a, b) => b.length - a.length || a.localeCompare(b));
}

// Writes a file with a name nobody else uses in MediaPeer's folder in the share, then asks the media server to list
// that folder under each candidate. The first listing that shows the file says where the server sees the share. The
// file is always deleted again. Throws when MediaPeer cannot write in the share or the server does not answer.
export async function findShare(mediaRoot: string, server: FolderLister): Promise<FolderCheck> {
  const dir = posix.join(mediaRoot, SHARE_FOLDER);
  const name = `check-${randomBytes(8).toString('hex')}.txt`;
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(posix.join(dir, name), 'MediaPeer checks that your media server sees this folder, then deletes this file.\n', { flag: 'wx' });
  } catch (err) {
    throw new NotReady(`MediaPeer can't write in its media share (${mediaRoot}): ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}.`);
  }
  try {
    const locations = await server.locations();
    const tried = candidates(locations);
    for (const prefix of tried) {
      if ((await server.list(posix.join(prefix, SHARE_FOLDER)))?.includes(name)) return { state: 'found', rootOnServer: prefix };
    }
    return { state: 'not-seen', libraryPaths: libraryFolders(locations), tried };
  } finally {
    rmSync(posix.join(dir, name), { force: true });
  }
}

export function mediaFolders(store: Store, source: FolderSource): Folders {
  const roots = () => rootsOf(source, store.get('folders'));
  const status = (): FolderStatus => {
    if (source.from === 'env') return { state: 'found' };
    if (source.from === 'none') return { state: 'no-share' };
    const check = store.get('folders');
    return check.state === 'found' ? { state: 'found' } : check;
  };
  return {
    roots,
    status,
    share: () => (source.from === 'share' ? posix.join(source.mediaRoot, SHARE_FOLDER) : undefined),
    need(which) {
      const root = roots()[which];
      if (root) return root;
      throw new NotReady(source.from === 'env' ? UNSET[which] : source.from === 'none' ? NO_SHARE : NOT_SEEN);
    },
    async check() {
      if (source.from !== 'share') return status();
      try {
        const setup = store.get('setup');
        if (setup.state !== 'linked' || !setup.apiKey) throw new NotReady('Link your media server with an admin login first.');
        store.put({ folders: await findShare(source.mediaRoot, folderLister({ kind: setup.kind, url: setup.url, token: setup.apiKey })) });
      } catch (err) {
        if (store.get('folders').state === 'unchecked') store.put({ folders: { state: 'unchecked', error: (err as Error).message } });
        throw err;
      }
      return status();
    },
  };
}
