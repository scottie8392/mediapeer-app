// tailnet-probe.ts: the three premises of docs/container.md, on a real tailnet with no MediaPeer in it.
// A local Headscale joins two userspace tailscaled nodes, "me" and "friend". On "me" run stand-ins for MediaPeer's
// listeners: the peer listener and the admin listener on 0.0.0.0, each answering with the addresses its connection
// has, and my outbound proxy on 127.0.0.2. Then:
//   1. friend -> <my IP>:<peer port> lands on the peer listener, local address 127.0.0.1.
//   2. friend -> <my IP>:<proxy port> gets no answer; friend -> <my IP>:<admin port> lands with local address 127.0.0.1,
//      unlike a connection from the LAN or from 127.0.0.2, so the admin listener can refuse it.
//   3. me -> my proxy on 127.0.0.2 -> <friend IP>:<friend's peer port> answers: GET with a Range, a POST body, 4 MB back.
// Runs itself under browser-safe-herdr (memory cap, everything killed at the end). Prints one line per check, then
// a JSON summary; exits 1 when a premise fails.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { request, createServer } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

if (!process.env.BROWSER_SAFE_RUN) {
  const run = spawnSync('browser-safe-herdr', [process.execPath, fileURLToPath(import.meta.url), ...process.argv.slice(2)], { stdio: 'inherit' });
  process.exit(run.status ?? 1);
}

const HERE = new URL('.', import.meta.url).pathname;
const SCRATCH = process.env.MEDIAPEER_CONTAINER_SCRATCH ?? '/mnt/cachessd/projects/.mediapeer-container-scratch';
const DIR = join(SCRATCH, 'tailnet-probe');
const PORTS = { peer: 18310, admin: 18311, friendPeer: 18314, myProxy: 18312, friendProxy: 18313 };
const BIG = Buffer.alloc(4 * 1024 * 1024, 7);
const children: ChildProcess[] = [];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const results: { premise: string; check: string; pass: boolean; seen: string }[] = [];

function record(premise: string, check: string, pass: boolean, seen: unknown) {
  results.push({ premise, check, pass, seen: typeof seen === 'string' ? seen : JSON.stringify(seen) });
  console.log(`${pass ? 'PASS' : 'FAIL'}  P${premise}  ${check}: ${typeof seen === 'string' ? seen : JSON.stringify(seen)}`);
}

// An HTTP listener that answers every request with the addresses its connection has.
function addressServer(name: string, port: number, host: string): Promise<Server> {
  const server = createServer(async (req: IncomingMessage, res) => {
    let size = 0;
    for await (const chunk of req) size += (chunk as Buffer).length;
    const seen = { listener: name, local: req.socket.localAddress, remote: req.socket.remoteAddress, method: req.method, url: req.url, range: req.headers.range, bodyBytes: size };
    if (req.url === '/big') return void res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': BIG.length, 'x-seen': JSON.stringify(seen) }).end(BIG);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(seen));
  });
  return new Promise((resolve) => server.listen(port, host, () => resolve(server)));
}

const sh = (...args: string[]) => execFileSync('bash', [`${HERE}tailnet.sh`, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();

function start(cmd: string, args: string[], log: string, env: NodeJS.ProcessEnv = {}) {
  const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } });
  let out = '';
  child.stdout!.on('data', (d) => (out += d));
  child.stderr!.on('data', (d) => (out += d));
  child.on('exit', (code) => code && console.error(`${log} exited ${code}: ${out.slice(-2000)}`));
  children.push(child);
  return child;
}

async function until<T>(what: string, probe: () => T | undefined | Promise<T | undefined>, ms = 30_000): Promise<T> {
  for (const end = Date.now() + ms; ; await sleep(200)) {
    const value = await Promise.resolve().then(probe).catch(() => undefined);
    if (value !== undefined) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
  }
}

// tailscale nc: a TCP connection that starts inside the friend's tailscaled, as the friend's MediaPeer would make it.
function viaFriend(bin: string, sock: string, ip: string, port: number): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const nc = spawn(`${bin}/tailscale`, [`--socket=${sock}`, 'nc', ip, String(port)], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    nc.stdout.on('data', (d) => (out += d));
    nc.stderr.on('data', (d) => (out += d));
    const timer = setTimeout(() => nc.kill(), 8000);
    nc.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, out: out.trim() });
    });
    // stdin stays open: nc ends the whole connection at end of input. The listener closes it after its answer.
    nc.stdin.write(`GET /from-friend HTTP/1.0\r\nHost: ${ip}:${port}\r\n\r\n`);
  });
}

// One request through an HTTP proxy, with the absolute URL as the request target, as MediaPeer will send it.
function viaProxy(proxy: number, url: string, opts: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; headers: IncomingMessage['headers']; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = request({ host: '127.0.0.2', port: proxy, method: opts.method ?? 'GET', path: target.href, headers: { host: target.host, ...opts.headers } }, async (res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of res) chunks.push(chunk as Buffer);
      resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) });
    });
    req.on('error', reject);
    req.end(opts.body);
  });
}

const json = (body: Buffer) => JSON.parse(body.toString('utf8'));
const lanAddress = () => Object.values(networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal && !a.address.startsWith('100.'))?.address;

try {
  rmSync(DIR, { recursive: true, force: true });
  mkdirSync(DIR, { recursive: true });
  const { bin, controlUrl } = JSON.parse(sh('install'));
  const began = Date.now();
  const timings: string[] = [];
  const lap = (what: string) => timings.push(`${what} ${Date.now() - began} ms`);
  start('bash', [`${HERE}tailnet.sh`, 'serve', join(DIR, 'headscale')], 'headscale');
  await until('Headscale', async () => ((await fetch(`${controlUrl}/health`)).ok ? true : undefined));
  lap('Headscale answers');
  const key = sh('key', join(DIR, 'headscale'));
  const node = async (name: string, proxy: number) => {
    const sock = join(DIR, name, 'tailscaled.sock');
    mkdirSync(join(DIR, name), { recursive: true });
    start(`${bin}/tailscaled`, ['--tun=userspace-networking', `--statedir=${join(DIR, name, 'state')}`, `--socket=${sock}`, '--port=0', `--outbound-http-proxy-listen=127.0.0.2:${proxy}`], name, { TS_NO_LOGS_NO_SUPPORT: 'true' });
    await until(`${name}'s socket`, () => (spawnSync(`${bin}/tailscale`, [`--socket=${sock}`, 'status', '--json']).status === 0 ? true : undefined));
    lap(`${name}'s tailscaled answers`);
    execFileSync(`${bin}/tailscale`, [`--socket=${sock}`, 'up', `--login-server=${controlUrl}`, `--authkey=${key}`, `--hostname=probe-${name}`, '--accept-dns=false', '--timeout=60s'], { stdio: 'inherit' });
    lap(`${name} signed in`);
    const status = JSON.parse(execFileSync(`${bin}/tailscale`, [`--socket=${sock}`, 'status', '--json'], { encoding: 'utf8' }));
    return { sock, ips: status.Self.TailscaleIPs as string[] };
  };
  const me = await node('me', PORTS.myProxy);
  const friend = await node('friend', PORTS.friendProxy);
  const [myIp, myIp6] = [me.ips.find((ip) => ip.includes('.'))!, me.ips.find((ip) => ip.includes(':'))!];
  const friendIp = friend.ips.find((ip) => ip.includes('.'))!;
  console.log(`tailnet up: ${timings.join(', ')}. Me ${me.ips.join(' ')}, friend ${friend.ips.join(' ')}`);
  await addressServer('peer', PORTS.peer, '0.0.0.0');
  await addressServer('admin', PORTS.admin, '0.0.0.0');
  await addressServer('friend-peer', PORTS.friendPeer, '0.0.0.0');
  await until('the friend to reach me', async () => ((await viaFriend(bin, friend.sock, myIp, PORTS.peer)).out.includes('"listener":"peer"') ? true : undefined), 60_000);
  console.log(`first connection friend -> me ${Date.now() - began} ms`);

  const answer = (out: string) => {
    const body = out.slice(out.indexOf('\r\n\r\n') + 4);
    return body.startsWith('{') ? JSON.parse(body) : undefined;
  };

  const peer = await viaFriend(bin, friend.sock, myIp, PORTS.peer);
  const seenPeer = answer(peer.out);
  record('1', `friend -> ${myIp}:${PORTS.peer} (peer listener on 0.0.0.0)`, seenPeer?.listener === 'peer' && seenPeer.local === '127.0.0.1', seenPeer ?? peer.out);
  const peer6 = await viaFriend(bin, friend.sock, myIp6, PORTS.peer);
  record('1', `friend -> [${myIp6}]:${PORTS.peer} (IPv6; the listener is IPv4 only)`, true, answer(peer6.out) ?? `no answer (exit ${peer6.code}) ${peer6.out.slice(0, 200)}`);

  const proxy = await viaFriend(bin, friend.sock, myIp, PORTS.myProxy);
  record('2', `friend -> ${myIp}:${PORTS.myProxy} (my proxy, on 127.0.0.2)`, !proxy.out.includes('HTTP/'), proxy.out ? `exit ${proxy.code}: ${proxy.out.slice(0, 200)}` : `exit ${proxy.code}, nothing came back`);
  const admin = await viaFriend(bin, friend.sock, myIp, PORTS.admin);
  const seenAdmin = answer(admin.out);
  record('2', `friend -> ${myIp}:${PORTS.admin} (admin listener on 0.0.0.0)`, seenAdmin?.local === '127.0.0.1', seenAdmin ?? admin.out);
  const admin6 = await viaFriend(bin, friend.sock, myIp6, PORTS.admin);
  record('2', `friend -> [${myIp6}]:${PORTS.admin} (IPv6)`, !answer(admin6.out) || ['127.0.0.1', '::1'].includes(answer(admin6.out).local), answer(admin6.out) ?? `no answer (exit ${admin6.code})`);
  const lan = lanAddress();
  const fromLan = lan ? json((await new Promise<Buffer>((resolve, reject) => request({ host: lan, port: PORTS.admin, path: '/from-lan' }, async (res) => {
    const chunks: Buffer[] = [];
    for await (const c of res) chunks.push(c as Buffer);
    resolve(Buffer.concat(chunks));
  }).on('error', reject).end()))) : undefined;
  record('2', `LAN (${lan}) -> admin listener`, fromLan !== undefined && fromLan.local !== '127.0.0.1', fromLan ?? 'no LAN address');
  const fromCli = json((await fetch(`http://127.0.0.2:${PORTS.admin}/from-cli`).then(async (r) => Buffer.from(await r.arrayBuffer()))));
  record('2', 'CLI on this box (127.0.0.2) -> admin listener', fromCli.local === '127.0.0.2', fromCli);

  const target = `http://${friendIp}:${PORTS.friendPeer}`;
  const ranged = await viaProxy(PORTS.myProxy, `${target}/api/peer/stream/movie/tmdb/603`, { headers: { range: 'bytes=10-' } });
  const seenRanged = json(ranged.body);
  record('3', `me -> 127.0.0.2:${PORTS.myProxy} -> ${target} GET with Range`, ranged.status === 200 && seenRanged.listener === 'friend-peer' && seenRanged.range === 'bytes=10-', { status: ranged.status, ...seenRanged });
  const posted = await viaProxy(PORTS.myProxy, `${target}/api/peer/has`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ keys: ['movie:tmdb:603'] }) });
  record('3', 'POST with a body', json(posted.body).bodyBytes === 27, { status: posted.status, ...json(posted.body) });
  const t0 = Date.now();
  const big = await viaProxy(PORTS.myProxy, `${target}/big`);
  record('3', '4 MB answer', big.body.equals(BIG), `${big.body.length} bytes in ${Date.now() - t0} ms`);
  const missing = await viaProxy(PORTS.myProxy, `http://${friendIp}:${PORTS.friendPeer + 50}/`).catch((err: Error) => ({ status: 0, body: Buffer.from(err.message), headers: {} }));
  record('3', 'a port nobody listens on, through the proxy', missing.status >= 500, `HTTP ${missing.status} ${missing.body.toString('utf8').slice(0, 120)}`);

  const failed = results.filter((r) => !r.pass);
  console.log(JSON.stringify({ failed: failed.length, results }, null, 2));
  process.exitCode = failed.length ? 1 : 0;
} finally {
  for (const child of children.reverse()) child.kill('SIGTERM');
  await sleep(500);
  process.exit();
}
