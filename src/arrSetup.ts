import { ARR_NAME } from './arr.ts';
import type { ArrServer, Which } from './arr.ts';

// Setting up Radarr and Sonarr from the page (docs/reference.md, "Radarr and Sonarr"): find one, then check an address and key before
// they are kept. These only read: /ping, system status and the file system.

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

// path: the saves folder that was checked, for the form to fill in.
export type Checked = { ok: true; server: ArrServer } | { ok: false; error: string } | { ok: false; error: string; needs: 'saveRootOnArr'; path: string };

// The key works, the address is the app asked for, and the app sees the save folder at savesOnArr (when there is one).
// The key is never part of an answer.
export async function checkArr(which: Which, url: string, key: string, savesOnArr: string | undefined): Promise<Checked> {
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
  if (savesOnArr !== undefined && !(await sees(get, savesOnArr))) return { ok: false, error: `${name} can't see MediaPeer's saves folder at ${savesOnArr}.`, needs: 'saveRootOnArr', path: savesOnArr };
  const version = typeof status.version === 'string' ? status.version.slice(0, 40) : undefined;
  return { ok: true, server: { url: url.replace(/\/+$/, ''), key, ...(version && { version }) } };
}

// Radarr and Sonarr list a path without a trailing slash as its parent's folders (their folder picker), so the folder
// is seen when its parent lists it. An empty folder counts.
async function sees(get: (path: string) => Promise<Response | undefined>, folder: string): Promise<boolean> {
  const want = folder.replace(/\/+$/, '');
  if (want === '') return true;
  const res = await get(`/api/v3/filesystem?path=${encodeURIComponent(want)}`);
  const listing = res?.ok ? await res.json().catch(() => undefined) : undefined;
  return Array.isArray(listing?.directories) && listing.directories.some((d: { path?: unknown }) => typeof d.path === 'string' && d.path.replace(/\/+$/, '') === want);
}
