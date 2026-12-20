import { writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { createAdminApp } from './adminApp.ts';
import { seedArr } from './arr.ts';
import type { ArrServer, ArrSettings } from './arr.ts';
import { checkNewLogin, issueCliToken, LoginRefused, makeLogin } from './auth.ts';
import { FEEDBACK_REPO, isRepo } from './feedback.ts';
import { mediaFolders } from './folders.ts';
import type { FolderSource } from './folders.ts';
import { hook, NotReady } from './hookup.ts';
import type { PointerConfig } from './hookup.ts';
import { startSyncLoop } from './loop.ts';
import { SERVER_URLS } from './mediaserver.ts';
import { passOn } from './groupRun.ts';
import { createPeerApp } from './peerApp.ts';
import { callFriendsThrough } from './peerClient.ts';
import type { SaveConfig } from './saver.ts';
import { openStore } from './store.ts';
import { pinTrash } from './trashRun.ts';
import { machineName, startTailscale } from './tailscale.ts';
import type { Tailscale } from './tailscale.ts';

// mediapeer serve: every start-up setting, read from the environment, then both listeners and the sync loop.

// A start-up setting or a command's argument is wrong: the command prints its usage and exits 2.
export class UsageError extends Error {}

function rootConfig(env: NodeJS.ProcessEnv, name: string): PointerConfig | undefined {
  const root = env[name];
  const rootOnServer = env[`${name}_ON_SERVER`];
  if (!root && !rootOnServer) return undefined;
  if (!root || !rootOnServer) throw new UsageError(`Set both ${name} and ${name}_ON_SERVER, or neither.`);
  return { root, rootOnServer };
}

// Seconds between quick checks of hearts and watching (docs/screens.md): 60 unless set; 0 turns them off.
function quickMs(env: NodeJS.ProcessEnv): number {
  const raw = env.MEDIAPEER_QUICK_SECONDS?.trim() || '60';
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds < 0) throw new UsageError('MEDIAPEER_QUICK_SECONDS must be a number of seconds, or 0 to turn the quick check off.');
  return seconds * 1000;
}

// Minutes between full syncs: 15 unless set. At least 1: a 0 or a typo would run full syncs back to back.
function syncMs(env: NodeJS.ProcessEnv): number {
  const raw = env.MEDIAPEER_SYNC_MINUTES?.trim() || '15';
  const minutes = Number(raw);
  if (!Number.isFinite(minutes) || minutes < 1) throw new UsageError('MEDIAPEER_SYNC_MINUTES must be a number of minutes, 1 or more.');
  return minutes * 60_000;
}

// Where Send feedback files issues: owner/name on GitHub.
function feedbackRepo(env: NodeJS.ProcessEnv): string {
  const repo = env.MEDIAPEER_FEEDBACK_REPO?.trim() || FEEDBACK_REPO;
  if (!isRepo(repo)) throw new UsageError('MEDIAPEER_FEEDBACK_REPO is a GitHub repository as owner/name, such as scottie8392/mediapeer-app.');
  return repo;
}

// Saved copies must not sit inside the pointer folder: the own catalog skips that folder, so they would never count as owned.
function saveConfig(env: NodeJS.ProcessEnv, pointers: PointerConfig | undefined): SaveConfig | undefined {
  const saves = rootConfig(env, 'MEDIAPEER_SAVE_ROOT');
  const within = (a: string, b: string) => `${a.replace(/\/+$/, '')}/`.startsWith(`${b.replace(/\/+$/, '')}/`);
  const overlap = (a: string, b: string) => within(a, b) || within(b, a);
  if (saves && pointers && (overlap(resolve(saves.root), resolve(pointers.root)) || overlap(saves.rootOnServer, pointers.rootOnServer))) {
    throw new UsageError('MEDIAPEER_SAVE_ROOT and MEDIAPEER_POINTER_ROOT must be separate folders, neither inside the other.');
  }
  return saves;
}

// Folders named outright win over the media share, so tests and setups without one keep working.
function folderSource(env: NodeJS.ProcessEnv): FolderSource {
  const pointers = rootConfig(env, 'MEDIAPEER_POINTER_ROOT');
  const saves = saveConfig(env, pointers);
  if (pointers || saves) return { from: 'env', roots: { ...(pointers && { pointers }), ...(saves && { saves }) } };
  const mediaRoot = env.MEDIAPEER_MEDIA_ROOT?.trim();
  if (!mediaRoot) return { from: 'none' };
  if (!mediaRoot.startsWith('/')) throw new UsageError('MEDIAPEER_MEDIA_ROOT is a full path, such as /media.');
  return { from: 'share', mediaRoot };
}

// Radarr and Sonarr from start-up settings, each when both its address and its API key are set. They fill in only
// what the store lacks (seedArr): the page is where they are set up now.
function arrFromEnv(env: NodeJS.ProcessEnv): ArrSettings {
  const server = (name: string): ArrServer | undefined => {
    const [url, key] = [env[`MEDIAPEER_${name}_URL`], env[`MEDIAPEER_${name}_KEY`]];
    if (!url && !key) return undefined;
    if (!url || !key || !URL.canParse(url)) throw new UsageError(`Set both MEDIAPEER_${name}_URL (a full address) and MEDIAPEER_${name}_KEY, or neither.`);
    return { url, key };
  };
  const [radarr, sonarr, saveRootOnArr] = [server('RADARR'), server('SONARR'), env.MEDIAPEER_SAVE_ROOT_ON_ARR || undefined];
  return { ...(radarr && { radarr }), ...(sonarr && { sonarr }), ...(saveRootOnArr && { saveRootOnArr }) };
}

// MEDIAPEER_ADMIN_USER with MEDIAPEER_ADMIN_PASSWORD sets the page's login at start when there is none yet, so nobody
// else on the network can choose it first.
async function loginFromEnv(env: NodeJS.ProcessEnv) {
  const [user, password] = [env.MEDIAPEER_ADMIN_USER?.trim(), env.MEDIAPEER_ADMIN_PASSWORD];
  if (!user && !password) return undefined;
  if (!user || !password) throw new UsageError('Set both MEDIAPEER_ADMIN_USER and MEDIAPEER_ADMIN_PASSWORD, or neither.');
  try {
    checkNewLogin(user, password);
  } catch (err) {
    if (err instanceof LoginRefused) throw new UsageError(`MEDIAPEER_ADMIN_USER / MEDIAPEER_ADMIN_PASSWORD: ${err.message}`);
    throw err;
  }
  return { user, password };
}

// MEDIAPEER_TAILSCALE=on: MediaPeer runs its own Tailscale node (docs/container.md), as the Docker image does.
function tailscaleFromEnv(env: NodeJS.ProcessEnv, dataDir: string, name: string): Tailscale | undefined {
  const on = env.MEDIAPEER_TAILSCALE?.trim().toLowerCase() || 'off';
  if (on !== 'on' && on !== 'off') throw new UsageError('MEDIAPEER_TAILSCALE is on or off.');
  if (on === 'off') return undefined;
  const proxyPort = Number(env.MEDIAPEER_TAILSCALE_PROXY_PORT?.trim() || 8790);
  if (!Number.isInteger(proxyPort) || proxyPort < 1 || proxyPort > 65535) throw new UsageError('MEDIAPEER_TAILSCALE_PROXY_PORT is a port number.');
  const loginServer = env.MEDIAPEER_TAILSCALE_LOGIN_SERVER?.trim() || undefined;
  if (loginServer && !URL.canParse(loginServer)) throw new UsageError('MEDIAPEER_TAILSCALE_LOGIN_SERVER is a full address, such as https://headscale.example.com.');
  return startTailscale({
    dataDir,
    hostname: env.MEDIAPEER_TAILSCALE_HOSTNAME?.trim() || machineName(name),
    binDir: env.MEDIAPEER_TAILSCALE_BIN_DIR?.trim() || undefined,
    authKey: env.MEDIAPEER_TAILSCALE_AUTHKEY?.trim() || undefined,
    loginServer,
    proxyPort,
  });
}

// Where the friend's MediaPeer reaches this one: MEDIAPEER_PUBLIC_URL, else the own Tailscale node's address once it is
// signed in (the pairing code waits for that), else this box's name.
// Where the media server opens pointer links: MEDIAPEER_PLAY_BASE, else MEDIAPEER_PUBLIC_URL, else the host the admin
// page was first opened at (adminApp.ts), since in a container MediaPeer does not know the box's address. The media
// server never reaches MediaPeer's own Tailscale address, so with its own node the public URL is no play base.
export function playBaseOf(env: NodeJS.ProcessEnv, port: number, tailscale: Tailscale | undefined, playHost: () => string | undefined): () => string {
  const fixed = env.MEDIAPEER_PLAY_BASE ?? (tailscale ? undefined : env.MEDIAPEER_PUBLIC_URL);
  return () => fixed ?? `http://${playHost() ?? hostname()}:${port}`;
}

export function publicUrlOf(fixed: string | undefined, port: number, tailscale: Tailscale | undefined): () => Promise<string> {
  return async () => {
    if (fixed || !tailscale) return fixed ?? `http://${hostname()}:${port}`;
    const now = await tailscale.state();
    if (now.state !== 'running') throw new NotReady('Sign in with Tailscale first.');
    return `http://${now.address}:${port}`;
  };
}

export async function serve(): Promise<void> {
  const env = process.env;
  const port = Number(env.MEDIAPEER_PORT ?? 8788);
  const bind = env.MEDIAPEER_BIND ?? '0.0.0.0';
  const adminPort = Number(env.MEDIAPEER_ADMIN_PORT ?? 8789);
  const adminBind = env.MEDIAPEER_ADMIN_BIND ?? '0.0.0.0';
  const name = env.MEDIAPEER_NAME ?? hostname();
  const source = folderSource(env);
  const arr = arrFromEnv(env);
  const quick = quickMs(env);
  const startLogin = await loginFromEnv(env);
  const dataDir = env.MEDIAPEER_DATA ?? './data';
  const store = openStore(dataDir);
  // A store from before 0.5.0-beta.16 keeps its records for the Radarr and Sonarr connected now, before anything (an
  // address from the environment) can change them.
  pinTrash(store);
  const folders = mediaFolders(store, source);
  store.put({ arr: seedArr(store.get('arr'), arr) });
  if (startLogin && !store.get('login')) store.put({ login: await makeLogin(startLogin.user, startLogin.password), sessions: [] });
  const cliToken = issueCliToken(dataDir);
  const tailscale = tailscaleFromEnv(env, dataDir, name);
  if (tailscale) callFriendsThrough(tailscale.proxy);
  const publicUrl = publicUrlOf(env.MEDIAPEER_PUBLIC_URL, port, tailscale);
  const playBase = playBaseOf(env, port, tailscale, () => store.get('playHost'));
  // The mediapeer command's way in: 127.0.0.2 when the own Tailscale node's connections arrive on 127.0.0.1.
  writeFileSync(join(dataDir, 'admin-url'), `http://${tailscale ? '127.0.0.2' : '127.0.0.1'}:${adminPort}\n`);
  const findUrls = [...(env.MEDIAPEER_SERVER_URL ? [env.MEDIAPEER_SERVER_URL] : []), ...SERVER_URLS];
  const tailscaleApi = env.MEDIAPEER_TAILSCALE_API?.trim() || undefined;
  if (tailscaleApi && !URL.canParse(tailscaleApi)) throw new UsageError('MEDIAPEER_TAILSCALE_API is a full address, such as https://api.tailscale.com.');
  const config = { name, publicUrl, peerPort: port, playBase, tailscale, cliToken, folders, serviceUserName: env.MEDIAPEER_SERVICE_USER || undefined, findUrls, quickSeconds: quick / 1000, feedbackRepo: feedbackRepo(env), tailscaleApi };
  // Each full sync first passes the group's log on (groupRun.ts).
  const loop = startSyncLoop(store, { playBase, intervalMs: syncMs(env), quickMs: quick, roots: folders.roots, beforeSync: (report) => passOn({ store, config, loop }, report) });
  // Before the first sync: look again for where the server sees the media share, since a change in the Docker form
  // (a share fixed, or another one) restarts MediaPeer. A check that fails keeps what an earlier one found. Then, if
  // write mode is on from an earlier run, hook again, so a save folder set since then joins the same libraries.
  loop
    .serial(async () => {
      if (store.get('setup').state === 'linked') {
        await folders.check().catch((err) => console.error(`Could not check where your media server sees MediaPeer's folder: ${(err as Error).message}`));
      }
      const writeMode = store.get('writeMode');
      const { pointers, saves } = folders.roots();
      if (writeMode.state !== 'writing' || !pointers || !saves) return;
      const { movieLibraryId, tvLibraryId, onlyKeys } = writeMode;
      await hook(store, pointers, { movieLibraryId, tvLibraryId, ...(onlyKeys && { onlyKeys }) }, saves).catch((err) => console.error(`Could not add the save folder to the libraries: ${(err as Error).message}`));
    })
    .catch(() => undefined);
  const peer = createPeerApp(store, config, loop);
  const admin = createAdminApp(store, config, loop);
  peer.listen(port, bind, () => console.log(`MediaPeer for your friend and your media server on http://${bind}:${port}${tailscale ? ', and over its own Tailscale node' : ''}`));
  admin.listen(adminPort, adminBind, () => console.log(`MediaPeer admin page on http://${adminBind}:${adminPort}`));
  loop.syncNow().catch(() => undefined);
  // A copy under way stops at a checkpoint and resumes from its part file next start.
  const stop = () =>
    void Promise.all([loop.stop(), tailscale?.stop()]).finally(() => {
      peer.closeAllConnections();
      peer.close();
      admin.close(() => {
        store.close();
        process.exit(0);
      });
    });
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
