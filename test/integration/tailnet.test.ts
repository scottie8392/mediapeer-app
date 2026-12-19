import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { decodeCode, issueCode } from '../../src/pairing.ts';
import { proxyFetch } from '../../src/peerClient.ts';
import { freePort } from '../fakes/mediaPeer.ts';
import { LIBS, rawMovie, startFakeMediaServer } from '../fakes/mediaServer.ts';
import type { FakeMediaServer } from '../fakes/mediaServer.ts';

// Build step 5 (docs/container.md) on a real tailnet: each MediaPeer is a `mediapeer serve` process that runs its own
// tailscaled, joined to a local Headscale that up.sh starts beside a throwaway Emby. Only one test media server runs
// at a time, so the friend's side is a fake Jellyfin in this process (test/fakes/mediaServer.ts).

const run = promisify(execFile);
const SERVERS = new URL('../servers/', import.meta.url).pathname;
const CLI = new URL('../../src/cli.ts', import.meta.url).pathname;
const HARNESS = existsSync(`${SERVERS}up.sh`) && existsSync(`${SERVERS}tailnet.sh`);
const SCRATCH = process.env.MEDIAPEER_CONTAINER_SCRATCH ?? '/mnt/cachessd/projects/.mediapeer-container-scratch';
const CACHE = process.env.MEDIAPEER_TEST_CACHE ?? '/mnt/cachessd/projects/.mediapeer-test-cache';

type Stack = { url: string; adminUser: string; adminPassword: string; libraries: { name: string; id: string }[]; tailnet: { controlUrl: string; bin: string; dir: string } };
type Answer = { status: number; body: any };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until<T>(what: string, probe: () => Promise<T | undefined>, ms = 90_000): Promise<T> {
  let last: unknown;
  for (const end = Date.now() + ms; ; await sleep(500)) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch (err) {
      last = err;
    }
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}${last ? ` (${(last as Error).message})` : ''}`);
  }
}

// One `mediapeer serve` with its own Tailscale node, called as the mediapeer command calls it.
async function startServe(stack: Stack, scratch: string, name: string, env: Record<string, string> = {}) {
  const dir = join(scratch, name);
  mkdirSync(dir, { recursive: true });
  const [port, adminPort, proxyPort] = [await freePort(), await freePort(), await freePort()];
  const proc: ChildProcess = spawn(process.execPath, [CLI, 'serve'], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: {
      ...process.env,
      MEDIAPEER_DATA: dir,
      MEDIAPEER_NAME: name,
      MEDIAPEER_PORT: String(port),
      MEDIAPEER_ADMIN_PORT: String(adminPort),
      MEDIAPEER_SYNC_MINUTES: '60',
      MEDIAPEER_QUICK_SECONDS: '0',
      MEDIAPEER_TAILSCALE: 'on',
      MEDIAPEER_TAILSCALE_BIN_DIR: stack.tailnet.bin,
      MEDIAPEER_TAILSCALE_LOGIN_SERVER: stack.tailnet.controlUrl,
      MEDIAPEER_TAILSCALE_PROXY_PORT: String(proxyPort),
      // The test tailnet's relay is Headscale's own, on plain HTTP (tailnet.sh).
      TS_DEBUG_USE_DERP_HTTP: '1',
      ...env,
    },
  });
  let log = '';
  proc.stderr!.on('data', (d) => (log = (log + d).slice(-4000)));
  const adminUrl = await until(`${name}'s admin-url`, async () => (existsSync(join(dir, 'admin-url')) ? readFileSync(join(dir, 'admin-url'), 'utf8').trim() : undefined), 20_000);
  const call = async (method: string, path: string, body?: unknown): Promise<Answer> => {
    const token = readFileSync(join(dir, 'admin-token'), 'utf8');
    const res = await fetch(adminUrl + path, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, body: text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : text };
  };
  await until(`${name}'s admin page`, async () => ((await call('GET', '/api/auth')).status === 200 ? true : undefined), 20_000);
  const tailscale = async () => (await call('GET', '/api/tailscale')).body;
  return {
    name,
    dir,
    port,
    adminPort,
    proxyPort,
    adminUrl,
    call,
    tailscale,
    log: () => log,
    socket: join(dir, 'tailscaled.sock'),
    running: () => until(`${name} signed in to Tailscale`, async () => ((await tailscale()).state === 'running' ? ((await tailscale()) as { address: string; name: string }) : undefined)),
    stop: async () => {
      if (proc.exitCode !== null) return;
      const exited = new Promise((resolve) => proc.once('exit', resolve));
      proc.kill('SIGTERM');
      await Promise.race([exited, sleep(15_000).then(() => proc.kill('SIGKILL'))]);
    },
  };
}

type Serve = Awaited<ReturnType<typeof startServe>>;

// The pid of the tailscaled this MediaPeer started, found by its socket.
const tailscaledOf = (peer: Serve) => Number(execFileSync('pgrep', ['-f', `tailscaled .*--socket=${peer.socket}`], { encoding: 'utf8' }).trim().split('\n')[0]);

describe('MediaPeer with its own Tailscale node, on a local Headscale', { skip: HARNESS ? false : 'test/servers/up.sh or tailnet.sh is missing' }, () => {
  let stack: Stack;
  let scratch: string;
  const peers: Serve[] = [];
  const fakes: FakeMediaServer[] = [];
  const serve = async (name: string, env?: Record<string, string>) => {
    const peer = await startServe(stack, scratch, name, env);
    peers.push(peer);
    return peer;
  };
  const key = () => execFileSync('bash', [`${SERVERS}tailnet.sh`, 'key', stack.tailnet.dir], { encoding: 'utf8' }).trim();

  before(async () => {
    const { stdout } = await run('bash', [`${SERVERS}up.sh`, 'emby', 'tailnet'], { timeout: 600_000, maxBuffer: 16 * 1024 * 1024 });
    stack = JSON.parse(stdout.trim().split('\n').at(-1)!);
    mkdirSync(SCRATCH, { recursive: true });
    scratch = mkdtempSync(join(SCRATCH, 'tailnet-'));
  });

  after(async () => {
    await Promise.all(peers.map((p) => p.stop()));
    await Promise.all(fakes.map((f) => f.close()));
    await run('bash', [`${SERVERS}down.sh`, 'emby'], { timeout: 120_000 });
    rmSync(scratch, { recursive: true, force: true });
  });

  test('it signs in by the link the page shows, comes back by itself when tailscaled dies, and signs out', async () => {
    const alex = await serve('Alex');
    assert.equal(alex.adminUrl, `http://127.0.0.2:${alex.adminPort}`, 'the mediapeer command is pointed past the fence');
    assert.equal((await until('needs-login', async () => ((await alex.tailscale()).state === 'needs-login' ? true : undefined), 30_000)), true);
    const early = await alex.call('POST', '/api/pair/code');
    assert.deepEqual([early.status, early.body.error], [409, 'Sign in with Tailscale first.'], 'no pairing code before the sign-in');

    const login = await alex.call('POST', '/api/tailscale/login');
    assert.equal(login.body.state, 'needs-login');
    assert.ok(login.body.loginUrl.startsWith(`${stack.tailnet.controlUrl}/register/`), JSON.stringify(login.body));
    execFileSync('bash', [`${SERVERS}tailnet.sh`, 'register', stack.tailnet.dir, login.body.loginUrl]);
    const signedIn = await alex.running();
    assert.match(signedIn.address, /^100\.\d+\.\d+\.\d+$/);
    assert.equal(signedIn.name, 'mediapeer-alex');

    const cli = await run(process.execPath, [CLI, 'pair-code'], { env: { ...process.env, MEDIAPEER_DATA: alex.dir } });
    assert.equal(decodeCode(JSON.parse(cli.stdout).code).url, `http://${signedIn.address}:${alex.port}`, 'the code carries the node address; the command found the admin page by admin-url');

    const before = tailscaledOf(alex);
    process.kill(before, 'SIGKILL');
    await sleep(200);
    assert.deepEqual(await alex.running(), signedIn, 'back, still signed in, same address');
    assert.notEqual(tailscaledOf(alex), before);

    assert.equal((await alex.call('POST', '/api/tailscale/logout')).body.state, 'needs-login');
    await alex.stop();
    assert.throws(() => tailscaledOf(alex), 'tailscaled stops with MediaPeer');
  });

  test('without tailscaled it says so, and keeps trying', async () => {
    const empty = join(scratch, 'no-binaries');
    mkdirSync(empty, { recursive: true });
    const lone = await serve('Lone', { MEDIAPEER_TAILSCALE_BIN_DIR: empty });
    const now = await until('the error', async () => {
      const s = await lone.tailscale();
      return s.state === 'error' ? s : undefined;
    }, 10_000);
    assert.match(now.error, /tailscaled not found.*starts it again in \d+ s/);
    assert.equal((await lone.call('POST', '/api/pair/code')).status, 409);
    await lone.stop();
  });

  test('two MediaPeers pair by code over the tailnet, sync, and stream both ways; the friend reaches neither the admin page nor the proxy', async (t) => {
    const clip = readFileSync(join(CACHE, 'seed', 'clip.mkv'));
    const film = Uint8Array.from({ length: 3 * 1024 * 1024 }, (_, i) => (i * 7) % 251);
    const samJellyfin = await startFakeMediaServer({ kind: 'jellyfin', libraries: [LIBS.movies, LIBS.shows], items: [{ ...rawMovie(LIBS.movies, 'Only Sam', 2002, { Tmdb: '21' }), bytes: film }] });
    fakes.push(samJellyfin);
    const authKey = key();
    const [alex, sam] = await Promise.all([serve('Alex2', { MEDIAPEER_TAILSCALE_AUTHKEY: authKey }), serve('Sam', { MEDIAPEER_TAILSCALE_AUTHKEY: authKey })]);
    const [alexNode] = await Promise.all([alex.running(), sam.running()]);

    const lib = (name: string) => stack.libraries.find((l) => l.name === name)!.id;
    const linked = await alex.call('POST', '/api/setup/server', { kind: 'emby', url: stack.url, adminUser: stack.adminUser, adminPassword: stack.adminPassword, sharedLibraryIds: [lib('Movies'), lib('Shows')] });
    assert.equal(linked.status, 200, JSON.stringify(linked.body));
    const samLinked = await sam.call('POST', '/api/setup/server', { kind: 'jellyfin', url: samJellyfin.url, adminUser: samJellyfin.admin.name, adminPassword: samJellyfin.admin.password, sharedLibraryIds: [LIBS.movies.itemId] });
    assert.equal(samLinked.status, 200, JSON.stringify(samLinked.body));

    // A code for an address no machine in Sam's Tailscale has, as when Alex's MediaPeer is not shared with Sam: refused
    // at once, with the reason, read from Sam's own tailscaled.
    const nowhere = issueCode(`http://100.64.0.250:${alex.port}`, new Date()).code;
    const refusedAt = Date.now();
    const refused = await sam.call('POST', '/api/pair/redeem', { code: nowhere });
    t.diagnostic(`a code for a machine not shared was refused in ${Date.now() - refusedAt} ms`);
    assert.ok(Date.now() - refusedAt < 5000, `${Date.now() - refusedAt} ms`);
    assert.deepEqual([refused.status, refused.body.reason, refused.body.link], [502, 'unreachable', { state: 'not-shared', acceptedYours: false }]);
    assert.match(refused.body.error, /^Your friend hasn't shared their MediaPeer with you yet\./);

    const code = (await alex.call('POST', '/api/pair/code')).body.code;
    assert.equal(decodeCode(code).url, `http://${alexNode.address}:${alex.port}`);
    // With no relay to start through, the first connection waits for a direct path (docs/container.md): 10 to 36 s
    // alone, more than 90 s once in a full integration run.
    const asked = Date.now();
    const paired = await until('Sam to reach Alex and pair', async () => {
      const res = await sam.call('POST', '/api/pair/redeem', { code });
      if (res.status !== 200) throw new Error(`${res.status} ${JSON.stringify(res.body)}; Sam's log: ${sam.log().split('\n').slice(-3).join(' | ')}`);
      return res.body;
    }, 240_000);
    t.diagnostic(`paired ${Math.round((Date.now() - asked) / 1000)} s after both were signed in`);
    const [asSam] = (await sam.call('GET', '/api/friends')).body.friends;
    assert.deepEqual(paired, { state: 'paired', friend: 'Alex2', id: asSam.id });
    const checkedAt = Date.now();
    assert.deepEqual((await sam.call('POST', '/api/link/check', {})).body, { state: 'ok', machine: 'mediapeer-alex2' }, 'the light check, on the paired friend');
    t.diagnostic(`the light check took ${Date.now() - checkedAt} ms`);

    const synced = async (peer: Serve) => until(`${peer.name} to sync with the friend`, async () => {
      const res = await peer.call('POST', '/api/sync');
      if (res.body.friend?.ok !== true) throw new Error(JSON.stringify(res.body.friend ?? res.body));
      return res.body;
    });
    await Promise.all([synced(alex), synced(sam)]);
    const alexRun = (await alex.call('GET', '/api/dry-run')).body;
    assert.deepEqual(alexRun.pointers.map((p: { itemKey: string }) => p.itemKey), ['movie:tmdb:21'], "Alex lacks Sam's one film");
    const samRun = (await sam.call('GET', '/api/dry-run')).body;
    const samKeys = samRun.pointers.map((p: { itemKey: string }) => p.itemKey);
    assert.ok(samKeys.includes('movie:tmdb:603') && samKeys.includes('movie:tmdb:949'), JSON.stringify(samKeys));
    assert.ok(!JSON.stringify(samRun).includes('Frozen'), "Alex's Family library stays his");

    // Each media server opens its own MediaPeer's play link; the title streams from the friend over the tailnet.
    const fromSam = await fetch(`http://127.0.0.1:${alex.port}/play/movie/tmdb/21`, { headers: { Range: 'bytes=1000-' } });
    assert.equal(fromSam.status, 206);
    assert.ok(Buffer.from(await fromSam.arrayBuffer()).equals(Buffer.from(film.subarray(1000))), "Sam's file, from byte 1000, through both MediaPeers");
    const fromAlex = await fetch(`http://127.0.0.1:${sam.port}/play/movie/tmdb/603`);
    assert.equal(fromAlex.status, 200);
    assert.ok(Buffer.from(await fromAlex.arrayBuffer()).equals(clip), "The Matrix from Alex's real Emby");

    // What Sam's node reaches on Alex's: the peer listener, and nothing else MediaPeer runs.
    const fromSamNode = (port: number, path = '/') => proxyFetch({ host: '127.0.0.2', port: sam.proxyPort }, new URL(`http://${alexNode.address}:${port}${path}`)).then(async (r) => ({ status: r.status, text: await r.text() }));
    assert.equal((await fromSamNode(alex.port, '/api/peer/catalog')).status, 401, 'the peer listener answers (and wants the pairing token)');
    const admin = await fromSamNode(alex.adminPort, '/api/auth');
    assert.equal(admin.status, 502, `the admin page does not answer the tailnet: ${admin.text}`);
    const proxy = await fromSamNode(alex.proxyPort);
    assert.equal(proxy.status, 502, `the proxy on 127.0.0.2 does not answer the tailnet: ${proxy.text}`);
  });
});
