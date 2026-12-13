import { randomBytes } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { posix } from 'node:path';
import { ARR_NAME } from './arr.ts';
import type { ArrServer, Which } from './arr.ts';

// Setting up Radarr and Sonarr from the page (docs/reference.md, "Radarr and Sonarr"): find one, then check an address and key before
// they are kept. These only read: /ping, system status, the root folders and the file system.

const PORT: Record<Which, number> = { radarr: 7878, sonarr: 8989 };

// Where Radarr or Sonarr usually answer: their container name, this box, the Docker host, and the media server's host.
export function arrCandidates(which: Which, mediaServerUrl: string | undefined): string[] {
  const hosts = [which, 'localhost', 'host.docker.internal', ...(mediaServerUrl && URL.canParse(mediaServerUrl) ? [new URL(mediaServerUrl).hostname] : [])];
  return [...new Set(hosts.map((host) => `http://${host.includes(':') ? `[${host}]` : host}:${PORT[which]}`))];
}

// The addresses that answer GET /ping, which needs no key, so the user still types the key.
export async function findArr(urls: string[]): Promise<string[]> {
  const answers = await Promise.all(
    urls.map(async (url) => {
      try {
        return (await fetch(`${url}/ping`, { signal: AbortSignal.timeout(1500) })).ok;
      } catch {
        return false;
      }
    }),
  );
  return urls.filter((_, i) => answers[i]);
}

// needs: the app does not see MediaPeer's saves folder. path: the folder that was given and checked, for the form to fill
// in; roots and tried: when MediaPeer looked for it, the app's root folders and the folders it listed.
export type Checked =
  | { ok: true; server: ArrServer }
  | { ok: false; error: string }
  | { ok: false; error: string; needs: 'saveRootOnArr'; path: string }
  | { ok: false; error: string; needs: 'saveRootOnArr'; roots: string[]; tried: string[] };

// The saves folder to check: given as the app sees it (typed on the page, or MEDIAPEER_SAVE_ROOT_ON_ARR), or to be
// found: probe is a folder MediaPeer can write in that holds it (its folder in the media share), under the saves
// folder's path inside probe ('saved'; '' when probe is the saves folder itself).
export type Saves = { given: string } | { probe: string; under: string } | undefined;

// The key works, the address is the app asked for, and the app sees the saves folder (when there is one): the server
// to keep, with savesAt, the saves folder as this app sees it. The key is never part of an answer.
export async function checkArr(which: Which, url: string, key: string, saves: Saves): Promise<Checked> {
  const name = ARR_NAME[which];
  const get = async (path: string): Promise<Response | undefined> => {
    try {
      return await fetch(new URL(url.replace(/\/+$/, '') + path), { headers: { 'X-Api-Key': key, Accept: 'application/json' }, signal: AbortSignal.timeout(5000) });
    } catch {
      return undefined;
    }
  };
  const res = await get('/api/v3/system/status');
  if (!res) return { ok: false, error: 'Nothing answered at that address.' };
  if (res.status === 401) return { ok: false, error: `${name} said the API key is wrong.` };
  const status = res.ok ? await res.json().catch(() => undefined) : undefined;
  const appName = typeof status?.appName === 'string' ? status.appName.slice(0, 40) : undefined;
  if (!appName) return { ok: false, error: `That address answered, but not as ${name}.` };
  if (appName.toLowerCase() !== which) return { ok: false, error: `That address is ${appName}, not ${name}.` };
  let savesAt: string | undefined;
  if (saves && 'given' in saves) {
    if (!(await sees(get, saves.given))) return { ok: false, error: `${name} can't see MediaPeer's saves folder at ${saves.given}.`, needs: 'saveRootOnArr', path: saves.given };
    savesAt = saves.given;
  } else if (saves) {
    const found = await findSaves(get, saves);
    if ('error' in found) return { ok: false, error: found.error };
    if (found.at === undefined) return { ok: false, error: `${name} can't see MediaPeer's saves folder.`, needs: 'saveRootOnArr', roots: found.roots, tried: found.tried };
    savesAt = found.at;
  }
  const version = typeof status.version === 'string' ? status.version.slice(0, 40) : undefined;
  return { ok: true, server: { url: url.replace(/\/+$/, ''), key, ...(version && { version }), ...(savesAt !== undefined && { savesAt }) } };
}

type Get = (path: string) => Promise<Response | undefined>;
const trim = (path: string) => posix.normalize(path).replace(/(.)\/+$/, '$1');

// Where the app may see the probe folder: under each folder above its root folders, longest first, down to "/" (an app
// that sees your movies as /data/movies may see MediaPeer's folder as /data/mediapeer), then where MediaPeer sees it.
// Never under a root folder itself, which the app would take as its titles.
export function arrPlaces(rootFolders: string[], probe: string): string[] {
  const roots = rootFolders.filter((r) => r.startsWith('/')).map(trim).filter((r) => r !== '/');
  const inRoot = (p: string) => roots.some((r) => p === r || p.startsWith(`${r}/`));
  const above = new Set<string>();
  for (const r of roots) {
    for (let p = posix.dirname(r); ; p = posix.dirname(p)) {
      if (!inRoot(p)) above.add(p);
      if (p === '/') break;
    }
  }
  const name = posix.basename(probe);
  const places = [...above].sort((a, b) => b.length - a.length || a.localeCompare(b)).map((p) => posix.join(p, name));
  return [...new Set([...places, trim(probe)])].filter((p) => !inRoot(p));
}

// As folders.ts finds where the media server sees the share: a check file with a name nobody else uses goes in the probe
// folder, and the app lists each place (GET only). The first listing that shows the file says where the app sees it.
// The file is always deleted again.
async function findSaves(get: Get, saves: { probe: string; under: string }): Promise<{ at: string } | { at: undefined; roots: string[]; tried: string[] } | { error: string }> {
  const name = `check-${randomBytes(8).toString('hex')}.txt`;
  try {
    mkdirSync(saves.probe, { recursive: true });
    writeFileSync(posix.join(saves.probe, name), 'MediaPeer checks that Radarr and Sonarr see this folder, then deletes this file.\n', { flag: 'wx' });
  } catch (err) {
    return { error: `MediaPeer can't write in ${saves.probe}: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}.` };
  }
  try {
    const res = await get('/api/v3/rootfolder');
    const listed = res?.ok ? await res.json().catch(() => undefined) : undefined;
    const roots: string[] = Array.isArray(listed) ? listed.flatMap((r: { path?: unknown }) => (typeof r?.path === 'string' ? [trim(r.path)] : [])) : [];
    const tried = arrPlaces(roots, saves.probe);
    for (const place of tried) {
      // With the trailing slash the app lists the folder itself, files too.
      const answer = await get(`/api/v3/filesystem?path=${encodeURIComponent(place === '/' ? '/' : `${place}/`)}&includeFiles=true`);
      const listing = answer?.ok ? await answer.json().catch(() => undefined) : undefined;
      if (Array.isArray(listing?.files) && listing.files.some((f: { path?: unknown }) => typeof f?.path === 'string' && posix.basename(f.path) === name)) {
        return { at: saves.under ? posix.join(place, saves.under) : place };
      }
    }
    return { at: undefined, roots, tried };
  } finally {
    rmSync(posix.join(saves.probe, name), { force: true });
  }
}

// Radarr and Sonarr list a path without a trailing slash as its parent's folders (their folder picker), so the folder
// is seen when its parent lists it. An empty folder counts.
async function sees(get: Get, folder: string): Promise<boolean> {
  const want = folder.replace(/\/+$/, '');
  if (want === '') return true;
  const res = await get(`/api/v3/filesystem?path=${encodeURIComponent(want)}`);
  const listing = res?.ok ? await res.json().catch(() => undefined) : undefined;
  return Array.isArray(listing?.directories) && listing.directories.some((d: { path?: unknown }) => typeof d.path === 'string' && d.path.replace(/\/+$/, '') === want);
}
