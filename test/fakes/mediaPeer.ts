import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { createAdminApp } from '../../src/adminApp.ts';
import { createPeerApp } from '../../src/peerApp.ts';
import type { ArrSettings } from '../../src/arr.ts';
import { issueCliToken } from '../../src/auth.ts';
import { mediaFolders } from '../../src/folders.ts';
import type { PointerConfig } from '../../src/hookup.ts';
import type { Disk, SaveConfig } from '../../src/saver.ts';
import { publicUrlOf } from '../../src/serve.ts';
import { openStore } from '../../src/store.ts';
import type { Tailscale } from '../../src/tailscale.ts';
import { startSyncLoop } from '../../src/loop.ts';
import { passOn } from '../../src/groupRun.ts';

export async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

export type Reply = { status: number; body: any; headers: Headers };

// token: sent as the mediapeer command sends it, so the admin API's login gate lets the call through.
function caller(base: string, token?: string) {
  return async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> => {
    const auth: Record<string, string> = token === undefined ? {} : { authorization: `Bearer ${token}` };
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...auth, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, body: res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text, headers: res.headers };
  };
}

async function listen(server: Server, port: number, host = '127.0.0.1'): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

async function shut(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

// arr: Radarr and Sonarr as set up from the page, put in the store before start. adminBind: where the admin listener
// listens (default 127.0.0.1); adminUrl still reaches it over loopback.
// pointers and saves: folders named outright; mediaRoot: the media share MediaPeer finds them in, when neither is named.
type Options = { pointers?: PointerConfig; saves?: SaveConfig; mediaRoot?: string; arr?: ArrSettings; statfs?: (path: string) => Disk; playBase?: string; dir?: string; handoverMs?: number; quickMs?: number; webDir?: string; findUrls?: string[]; arrFindUrls?: { radarr: string[]; sonarr: string[] }; adminBind?: string; tailscale?: Tailscale; tailscaleApi?: string; peerPort?: number };

// A port freePort found can be taken by another test's connection before it is listened on (its local port): then
// the start is made again on other ports.
export async function startMediaPeer(name: string, opts: Options = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await startOnce(name, opts);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE' || attempt === 5) throw err;
    }
  }
}

async function startOnce(name: string, opts: Options) {
  const dir = opts.dir ?? mkdtempSync(join(tmpdir(), `mediapeer-${name}-`));
  const store = openStore(dir);
  if (opts.arr) store.put({ arr: opts.arr });
  const cliToken = issueCliToken(dir);
  const [port, adminPort] = [opts.peerPort ?? (await freePort()), await freePort()];
  const url = `http://127.0.0.1:${port}`;
  const adminUrl = `http://${opts.adminBind === '127.0.0.2' ? '127.0.0.2' : '127.0.0.1'}:${adminPort}`;
  const playBase = () => opts.playBase ?? url;
  const named = opts.pointers || opts.saves;
  const roots = { ...(opts.pointers && { pointers: opts.pointers }), ...(opts.saves && { saves: opts.saves }) };
  const folders = mediaFolders(store, named ? { from: 'env', roots } : opts.mediaRoot ? { from: 'share', mediaRoot: opts.mediaRoot } : { from: 'none' });
  const publicUrl = opts.tailscale ? publicUrlOf(undefined, port, opts.tailscale) : async () => url;
  const config = { name, publicUrl, peerPort: port, playBase, tailscale: opts.tailscale, cliToken, folders, statfs: opts.statfs, webDir: opts.webDir, findUrls: opts.findUrls ?? [], arrFindUrls: opts.arrFindUrls, quickSeconds: (opts.quickMs ?? 0) / 1000, tailscaleApi: opts.tailscaleApi };
  const loop = startSyncLoop(store, { playBase, intervalMs: 3_600_000, roots: folders.roots, statfs: opts.statfs, handoverMs: opts.handoverMs, quickMs: opts.quickMs, beforeSync: (report) => passOn({ store, config, loop }, report) });
  let peerServer = createPeerApp(store, config, loop);
  const adminServer = createAdminApp(store, config, loop);
  try {
    await listen(peerServer, port);
    await listen(adminServer, adminPort, opts.adminBind);
  } catch (err) {
    await loop.stop();
    if (peerServer.listening) await shut(peerServer);
    store.close();
    if (!opts.dir) rmSync(dir, { recursive: true, force: true });
    throw err;
  }
  const call = caller(adminUrl, cliToken);
  return {
    url,
    adminUrl,
    dir,
    store,
    adminPort,
    cliToken,
    // As the mediapeer command calls the admin API; anon calls it with no session and no token.
    call,
    // Sets up the media server as the page does, saying yes when it asks to take over a user already named mediapeer.
    link: async (body: Record<string, unknown>): Promise<Reply> => {
      const asked = await call('POST', '/api/setup/server', body);
      return asked.body?.state === 'confirm-adopt' ? call('POST', '/api/setup/server', { ...body, adoptUserId: asked.body.user.id }) : asked;
    },
    anon: caller(adminUrl),
    peer: caller(url),
    goOffline: () => shut(peerServer),
    comeBack: async () => {
      peerServer = createPeerApp(store, config, loop);
      await listen(peerServer, port);
    },
    loop,
    close: async () => {
      await loop.stop();
      if (peerServer.listening) await shut(peerServer);
      await shut(adminServer);
      store.close();
      if (!opts.dir) rmSync(dir, { recursive: true, force: true });
    },
  };
}

export async function eventually<T>(probe: () => Promise<T | undefined>, ms = 5_000): Promise<T> {
  for (const end = Date.now() + ms; ; ) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
