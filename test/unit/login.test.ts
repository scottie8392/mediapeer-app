import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { format, promisify } from 'node:util';
import { checkResetCode, gate, makeResetCode, RESET_MS, startThrottle } from '../../src/auth.ts';
import type { GateRequest } from '../../src/auth.ts';
import { eventually, freePort, startMediaPeer } from '../fakes/mediaPeer.ts';
import type { Reply } from '../fakes/mediaPeer.ts';

// docs/screens.md: the login and where the page opens.

const run = promisify(execFile);
const CLI = new URL('../../src/cli.ts', import.meta.url).pathname;
const PASSWORD = 'correct horse battery';
type Peer = Awaited<ReturnType<typeof startMediaPeer>>;

// A browser: no token, and the session cookie once it has one.
function browser(peer: Peer, base = peer.adminUrl) {
  let cookie: string | undefined;
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(cookie && { cookie }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0]!.endsWith('=') ? undefined : set.split(';')[0];
    const text = await res.text();
    return { status: res.status, body: res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text, headers: res.headers };
  };
  return { call, cookie: () => cookie, setCookie: (c: string | undefined) => void (cookie = c) };
}

async function withPeer(work: (peer: Peer) => Promise<void>, opts: Parameters<typeof startMediaPeer>[1] = {}) {
  const peer = await startMediaPeer('Alex', opts);
  try {
    await work(peer);
  } finally {
    await peer.close();
  }
}

const setUp = async (peer: Peer) => {
  const alex = browser(peer);
  assert.equal((await alex.call('POST', '/api/auth/setup', { user: 'alex', password: PASSWORD })).status, 200);
  return alex;
};

// Every route the admin listener has, except the ones open without a session. An unknown path stands for any route
// added later: the gate refuses by default.
const CLOSED: [string, string][] = [
  ['GET', '/api/view'], ['GET', '/api/library'], ['GET', '/api/settings'], ['GET', '/api/saves'], ['GET', '/api/asks'], ['GET', '/api/dry-run'],
  ['GET', '/api/libraries'], ['GET', '/api/users'], ['GET', '/api/poster/movie:tmdb:603'], ['GET', '/api/feedback/details'], ['GET', '/api/no-such-route'],
  ['POST', '/api/setup/find'], ['POST', '/api/setup/libraries'], ['POST', '/api/setup/server'], ['POST', '/api/setup/link-existing'], ['POST', '/api/sharing'],
  ['POST', '/api/pair/code'], ['POST', '/api/pair/redeem'], ['POST', '/api/sync'], ['POST', '/api/write-mode'], ['POST', '/api/unhook'], ['POST', '/api/titles/move'],
  ['POST', '/api/saves'], ['POST', '/api/asks'], ['POST', '/api/settings'], ['POST', '/api/auth/password'], ['POST', '/api/auth/reset'],
  ['POST', '/api/arr/find'], ['POST', '/api/arr/connect'], ['POST', '/api/arr/remove'],
  ['GET', '/api/tailscale'], ['POST', '/api/tailscale/login'], ['POST', '/api/tailscale/logout'],
];

test('without a session every route but the page, its files and the login calls answers 401 {error, login: true}, and does nothing', async () => {
  await withPeer(async (peer) => {
    for (const state of ['no login yet', 'login set']) {
      if (state === 'login set') await setUp(peer);
      const nobody = browser(peer);
      for (const [method, path] of CLOSED) {
        const res = await nobody.call(method, path, method === 'POST' ? { which: 'radarr', code: 'x' } : undefined);
        assert.deepEqual([res.status, res.body], [401, { error: 'Log in first.', login: true }], `${state}: ${method} ${path}`);
      }
      nobody.setCookie(`mp_session=${'0'.repeat(64)}`);
      assert.equal((await nobody.call('GET', '/api/view')).status, 401, `${state}: a made-up session`);
      assert.deepEqual(peer.store.get('invites'), [], 'no pairing code was made');
      for (const path of ['/api/auth', '/']) assert.notEqual((await nobody.call('GET', path)).status, 401, `${state}: GET ${path} is open`);
    }
  });
});

test('the first visit chooses the login once; after that setup answers 409 and the login stays', async () => {
  await withPeer(async (peer) => {
    const nobody = browser(peer);
    assert.deepEqual((await nobody.call('GET', '/api/auth')).body, { state: 'setup' });
    assert.equal((await nobody.call('POST', '/api/auth/setup', { user: 'alex', password: 'short' })).status, 400, 'at least 10 characters');
    assert.equal(peer.store.get('login'), null);

    const alex = await setUp(peer);
    assert.deepEqual((await alex.call('GET', '/api/auth')).body, { state: 'in', user: 'alex' }, 'setting up logs you in');
    assert.equal((await alex.call('GET', '/api/view')).status, 200);
    const login = peer.store.get('login');

    for (const caller of [browser(peer), alex]) {
      const again = await caller.call('POST', '/api/auth/setup', { user: 'sam', password: 'another long password' });
      assert.equal(again.status, 409);
      assert.equal(again.headers.get('set-cookie'), null);
    }
    assert.deepEqual(peer.store.get('login'), login, 'the login is unchanged');
    assert.deepEqual((await browser(peer).call('GET', '/api/auth')).body, { state: 'login' });
    assert.equal((await browser(peer).call('POST', '/api/auth/login', { user: 'sam', password: 'another long password' })).status, 401);
  });
});

test('the session cookie is HttpOnly, SameSite=Strict, Path=/, not Secure, lasts 30 days, and the store keeps only its hash', async () => {
  await withPeer(async (peer) => {
    await setUp(peer);
    const sam = browser(peer);
    const res = await sam.call('POST', '/api/auth/login', { user: 'alex', password: PASSWORD });
    assert.equal(res.status, 200);
    const parts = res.headers.get('set-cookie')!.split(';').map((p) => p.trim());
    assert.match(parts[0]!, /^mp_session=[0-9a-f]{64}$/);
    assert.deepEqual(parts.slice(1).sort(), ['HttpOnly', 'Max-Age=2592000', 'Path=/', 'SameSite=Strict']);
    const token = parts[0]!.split('=')[1]!;
    assert.ok(!JSON.stringify(peer.store.get('sessions')).includes(token), 'the store holds no usable token');

    const out = await sam.call('POST', '/api/auth/logout');
    assert.deepEqual(out.headers.get('set-cookie')!.split(';').map((p) => p.trim()).sort(), ['HttpOnly', 'Max-Age=0', 'Path=/', 'SameSite=Strict', 'mp_session=']);
    const reused = browser(peer);
    reused.setCookie(`mp_session=${token}`);
    assert.equal((await reused.call('GET', '/api/view')).status, 401, 'logging out ends that session on the server too');
  });
});

test('a session ends after 30 days', async () => {
  await withPeer(async (peer) => {
    const alex = await setUp(peer);
    const [session] = peer.store.get('sessions');
    const left = Date.parse(session!.expiresAt) - Date.now();
    assert.ok(Math.abs(left - 30 * 24 * 3600_000) < 60_000, `expires in 30 days (${left} ms)`);
    peer.store.put({ sessions: [{ ...session!, expiresAt: new Date(Date.now() - 1000).toISOString() }] });
    assert.equal((await alex.call('GET', '/api/view')).status, 401);
    assert.deepEqual((await alex.call('GET', '/api/auth')).body, { state: 'login' });
  });
});

test('after 5 wrong passwords from one address each try waits 1 s, then 2 s: 429 with Retry-After; the right password clears the count', async () => {
  await withPeer(async (peer) => {
    await setUp(peer);
    const sam = browser(peer);
    const wrong = () => sam.call('POST', '/api/auth/login', { user: 'alex', password: 'wrong password!' });
    for (let i = 1; i <= 5; i++) assert.deepEqual([(await wrong()).status, i], [401, i], 'the first 5 are free');
    const held = await sam.call('POST', '/api/auth/login', { user: 'alex', password: PASSWORD });
    assert.deepEqual([held.status, held.headers.get('retry-after'), held.body.error], [429, '1', 'Too many tries. Wait 1 seconds.'], 'even the right password waits');
    assert.equal(held.headers.get('set-cookie'), null);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    assert.equal((await wrong()).status, 401, 'one more try after the wait');
    const doubled = await wrong();
    assert.deepEqual([doubled.status, doubled.headers.get('retry-after')], [429, '2']);
    await new Promise((resolve) => setTimeout(resolve, 2100));
    assert.equal((await sam.call('POST', '/api/auth/login', { user: 'alex', password: PASSWORD })).status, 200);
    for (let i = 1; i <= 5; i++) assert.equal((await wrong()).status, 401, 'counted from zero again');
  });
});

test('the wait doubles to at most 60 s and is kept per address', () => {
  const throttle = startThrottle();
  const waits: number[] = [];
  for (let i = 1; i <= 13; i++) {
    throttle.failed('192.168.1.20', 0);
    waits.push(throttle.waitSeconds('192.168.1.20', 0));
  }
  assert.deepEqual(waits, [0, 0, 0, 0, 1, 2, 4, 8, 16, 32, 60, 60, 60]);
  assert.equal(throttle.waitSeconds('192.168.1.21', 0), 0, 'another address is not held');
  assert.equal(throttle.waitSeconds('192.168.1.20', 60_000), 0, 'the wait ends');
});

test('changing the password needs the current one and ends every other session; log out ends this one', async () => {
  await withPeer(async (peer) => {
    const alex = await setUp(peer);
    const phone = browser(peer);
    assert.equal((await phone.call('POST', '/api/auth/login', { user: 'alex', password: PASSWORD })).status, 200);
    assert.equal((await alex.call('POST', '/api/auth/password', { current: 'not the password', password: 'a new long password' })).status, 403);
    assert.equal((await alex.call('POST', '/api/auth/password', { current: PASSWORD, password: 'short' })).status, 400);
    assert.equal((await alex.call('POST', '/api/auth/password', { current: PASSWORD, password: 'a new long password' })).status, 200);
    assert.equal((await alex.call('GET', '/api/view')).status, 200, 'this session stays');
    assert.equal((await phone.call('GET', '/api/view')).status, 401, 'the other one ended');
    assert.equal((await browser(peer).call('POST', '/api/auth/login', { user: 'alex', password: PASSWORD })).status, 401, 'the old password is gone');
    assert.equal((await browser(peer).call('POST', '/api/auth/login', { user: 'alex', password: 'a new long password' })).status, 200);
    assert.equal((await alex.call('POST', '/api/auth/logout')).status, 200);
    assert.equal((await alex.call('GET', '/api/view')).status, 401);
  });
});

test('the password and its hash never reach an answer, a header or the log', async () => {
  const lines: string[] = [];
  const saved = [console.log, console.error, console.warn];
  for (const name of ['log', 'error', 'warn'] as const) console[name] = (...args: unknown[]) => void lines.push(format(...args));
  try {
    await withPeer(async (peer) => {
      const alex = await setUp(peer);
      const { hash, salt } = peer.store.get('login')!;
      const answers: string[] = [];
      const keep = (res: Reply) => void answers.push(JSON.stringify(res.body), JSON.stringify([...res.headers]));
      for (const path of ['/api/auth', '/api/view', '/api/settings', '/api/library', '/api/saves', '/api/asks', '/api/dry-run']) keep(await alex.call('GET', path));
      keep(await alex.call('POST', '/api/auth/setup', { user: 'alex', password: PASSWORD }));
      keep(await browser(peer).call('POST', '/api/auth/login', { user: 'alex', password: 'wrong password!' }));
      keep(await browser(peer).call('POST', '/api/auth/login', { user: 'alex', password: 7 }));
      keep(await alex.call('POST', '/api/auth/password', { current: 'wrong password!', password: 'a new long password' }));
      keep(await peer.call('GET', '/api/auth'));
      const all = [...answers, ...lines].join('\n');
      for (const secret of [hash, salt, PASSWORD]) assert.ok(!all.includes(secret), 'a secret got out');
    });
  } finally {
    [console.log, console.error, console.warn] = saved;
  }
});

test("the command's token works in place of a session; a wrong one does not; only the command can reset the login", async () => {
  await withPeer(async (peer) => {
    const alex = await setUp(peer);
    assert.equal((await peer.anon('GET', '/api/view', undefined, { authorization: `Bearer ${peer.cliToken}` })).status, 200);
    const wrong = [...peer.cliToken].map((c) => (c === 'a' ? 'b' : 'a')).join('');
    for (const authorization of [`Bearer ${wrong}`, `Bearer ${peer.cliToken.slice(0, 63)}`, 'Bearer ', peer.cliToken, `Basic ${peer.cliToken}`]) {
      assert.equal((await peer.anon('GET', '/api/view', undefined, { authorization })).status, 401, authorization);
    }
    assert.equal(statSync(join(peer.dir, 'admin-token')).mode & 0o777, 0o600, 'only the user running MediaPeer reads the token');

    assert.equal((await alex.call('POST', '/api/auth/reset')).status, 403, 'a session cannot reset the login');
    const env = { ...process.env, MEDIAPEER_ADMIN_URL: peer.adminUrl, MEDIAPEER_DATA: peer.dir };
    assert.deepEqual(JSON.parse((await run(process.execPath, [CLI, 'reset-login'], { env })).stdout), { state: 'setup' });
    assert.equal(peer.store.get('login'), null);
    assert.equal((await alex.call('GET', '/api/view')).status, 401, 'every session ended');
    assert.equal((await browser(peer).call('POST', '/api/auth/setup', { user: 'sam', password: 'a brand new password' })).status, 200, 'the next visit chooses again');
  });
});

test('serve: the page listens on every address by default, MEDIAPEER_ADMIN_USER/PASSWORD set the login at start, and the command keeps working', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-login-'));
  const adminPort = await freePort();
  const env = { ...process.env, MEDIAPEER_DATA: dir, MEDIAPEER_BIND: '127.0.0.1', MEDIAPEER_PORT: String(await freePort()), MEDIAPEER_ADMIN_PORT: String(adminPort) };
  const server = spawn(process.execPath, [CLI, 'serve'], { env: { ...env, MEDIAPEER_ADMIN_USER: 'alex', MEDIAPEER_ADMIN_PASSWORD: PASSWORD }, stdio: ['ignore', 'pipe', 'ignore'] });
  let out = '';
  server.stdout.on('data', (chunk) => (out += chunk));
  const exited = new Promise((resolve) => server.once('exit', resolve));
  try {
    await eventually(async () => (out.includes('admin page') ? true : undefined), 10_000);
    assert.match(out, new RegExp(`admin page on http://0\\.0\\.0\\.0:${adminPort}`));
    const base = `http://127.0.0.1:${adminPort}`;
    assert.deepEqual(await (await fetch(`${base}/api/auth`)).json(), { state: 'login' });
    const res = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ user: 'alex', password: PASSWORD }) });
    assert.equal(res.status, 200);
    const { stdout } = await run(process.execPath, [CLI, 'settings'], { env: { ...env, MEDIAPEER_ADMIN_URL: base } });
    assert.deepEqual(JSON.parse(stdout).access, { tailscaleOnly: false });
  } finally {
    server.kill('SIGTERM');
    await exited;
    rmSync(dir, { recursive: true, force: true });
  }
  await assert.rejects(run(process.execPath, [CLI, 'serve'], { env: { ...env, MEDIAPEER_ADMIN_USER: 'alex', MEDIAPEER_ADMIN_PASSWORD: 'short' } }), (err: { code: number; stderr: string }) => {
    assert.equal(err.code, 2);
    assert.match(err.stderr, /MEDIAPEER_ADMIN_PASSWORD: The password needs at least 10 characters/);
    return true;
  });
});

// The gate alone, for every form a remote address takes.
test('Tailscale-only lets in 100.64.0.0/10, fd7a:115c:a1e0::/48, their IPv4-mapped forms and loopback, and nothing else', () => {
  const at = (remote: string, tailscaleOnly: boolean) => {
    const req: GateRequest = { method: 'GET', path: '/api/auth', remote, cookie: undefined, authorization: undefined };
    return gate(req, { access: { tailscaleOnly }, sessions: [], cliToken: 'x'.repeat(64), now: 0, waitSeconds: () => 0 });
  };
  const open = ['100.64.0.1', '100.90.12.34', '100.127.255.254', '::ffff:100.100.1.1', 'fd7a:115c:a1e0::1', 'fd7a:115c:a1e0:ffff::8601:7e2f', '127.0.0.1', '127.1.2.3', '::1', '::ffff:127.0.0.1'];
  const shut = ['192.168.1.20', '::ffff:192.168.1.20', '10.0.0.5', '172.17.0.1', '100.63.255.255', '100.128.0.1', '::ffff:100.128.0.1', 'fd7a:115c:a1e1::1', 'fe80::1', '2001:db8::1'];
  for (const remote of open) assert.deepEqual(at(remote, true), { via: 'nobody' }, remote);
  for (const remote of shut) {
    assert.deepEqual(at(remote, true), { status: 403, error: 'This page only opens over Tailscale.' }, remote);
    assert.deepEqual(at(remote, false), { via: 'nobody' }, `${remote}, with the switch off`);
  }
});

// This box's own addresses: a request to one comes from it, so the listener sees a LAN, Tailscale or loopback caller.
const own = Object.values(networkInterfaces()).flatMap((list) => list ?? []).filter((a) => !a.internal);
const lan = own.find((a) => a.family === 'IPv4' && !a.address.startsWith('100.'))?.address;
const tailscale4 = own.find((a) => a.family === 'IPv4' && /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a.address))?.address;
const tailscale6 = own.find((a) => a.family === 'IPv6' && a.address.startsWith('fd7a:115c:a1e0:'))?.address;
const url = (host: string, port: number) => `http://${host.includes(':') ? `[${host}]` : host}:${port}`;

test('over the network: Tailscale-only refuses a LAN caller with 403, even the page and the login; Tailscale and loopback callers get in', { skip: lan ? false : 'this box has no LAN address' }, async () => {
  await withPeer(async (peer) => {
    const alex = await setUp(peer);
    const fromLan = browser(peer, url(lan!, peer.adminPort));
    assert.equal((await fromLan.call('POST', '/api/auth/login', { user: 'alex', password: PASSWORD })).status, 200, 'the switch is off: the LAN gets the login');
    assert.equal((await alex.call('POST', '/api/settings', { access: { tailscaleOnly: true } })).status, 200, 'turned on from loopback');

    for (const [method, path] of [['GET', '/'], ['GET', '/api/auth'], ['GET', '/api/view'], ['POST', '/api/auth/login']] as const) {
      const res = await fromLan.call(method, path, method === 'POST' ? { user: 'alex', password: PASSWORD } : undefined);
      assert.deepEqual([res.status, res.body], [403, { error: 'This page only opens over Tailscale.' }], `${method} ${path} from ${lan} (seen as ::ffff:${lan})`);
    }
    assert.equal((await fetch(`${url(lan!, peer.adminPort)}/api/view`, { headers: { authorization: `Bearer ${peer.cliToken}` } })).status, 403, 'the token does not open it from the LAN either');
    assert.equal((await alex.call('GET', '/api/view')).status, 200, 'loopback gets in');
    for (const host of [tailscale4, tailscale6].filter((h) => h !== undefined)) {
      const res = await fetch(`${url(host, peer.adminPort)}/api/view`, { headers: { authorization: `Bearer ${peer.cliToken}` } });
      assert.equal(res.status, 200, `Tailscale address ${host}`);
    }
  }, { adminBind: '::' });
});

test('turning Tailscale-only on from a LAN address is refused with 409 and changes nothing; from Tailscale or loopback it is taken', { skip: lan ? false : 'this box has no LAN address' }, async () => {
  await withPeer(async (peer) => {
    const turnOn = (host: string) =>
      fetch(`${url(host, peer.adminPort)}/api/settings`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${peer.cliToken}` }, body: JSON.stringify({ access: { tailscaleOnly: true } }) });
    const refused = await turnOn(lan!);
    assert.deepEqual([refused.status, await refused.json()], [409, { error: 'Open this page over Tailscale first, then turn this on.' }]);
    assert.deepEqual(peer.store.get('access'), { tailscaleOnly: false });
    assert.deepEqual((await peer.call('GET', '/api/view')).body.access, { tailscaleOnly: false });
    for (const host of [tailscale4 ?? '127.0.0.1', '127.0.0.1']) {
      peer.store.put({ access: { tailscaleOnly: false } });
      assert.equal((await turnOn(host)).status, 200, host);
      assert.deepEqual((await peer.call('GET', '/api/view')).body.access, { tailscaleOnly: true });
    }
    const off = await fetch(`${peer.adminUrl}/api/settings`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${peer.cliToken}` }, body: JSON.stringify({ access: { tailscaleOnly: false } }) });
    assert.equal(off.status, 200);
    assert.equal((await fetch(`${url(lan!, peer.adminPort)}/api/auth`)).status, 200, 'off again: the LAN reaches the login');
  }, { adminBind: '::' });
});

// Forgot the login: the code and the username go to the log only; the code sets a new password once.
async function withLog(work: (lines: string[]) => Promise<void>) {
  const lines: string[] = [];
  const saved = console.log;
  console.log = (...args: unknown[]) => void lines.push(format(...args));
  try {
    await work(lines);
  } finally {
    console.log = saved;
  }
}
const codeIn = (lines: string[]) => /Reset code: ([0-9A-Z]{4}-[0-9A-Z]{4})/.exec(lines.filter((l) => l.includes('Reset code')).at(-1) ?? '')?.[1];

test('forgot: a code and the username go to the log, never to the page; the code sets a new password once, keeps the username, ends every session and logs in', async () => {
  await withLog(async (lines) => {
    await withPeer(async (peer) => {
      const alex = await setUp(peer);
      const stranger = browser(peer);
      const asked = await stranger.call('POST', '/api/auth/forgot', {});
      assert.deepEqual([asked.status, asked.body], [200, { sent: true }]);
      const code = codeIn(lines);
      assert.ok(code, 'the code is in the log');
      assert.ok(lines.some((l) => l.includes('Username: alex')), 'the username is in the log');
      assert.ok(!JSON.stringify(asked.body).includes(code!) && !JSON.stringify([...asked.headers]).includes(code!));

      const short = await stranger.call('POST', '/api/auth/recover', { code, password: 'short' });
      assert.equal(short.status, 400, 'a short password is refused before the code is used');
      assert.equal((await stranger.call('POST', '/api/auth/recover', { code: 'AAAA-AAAA', password: 'a brand new password' })).status, 403);

      const done = await stranger.call('POST', '/api/auth/recover', { code: code!.toLowerCase().replace('-', ' '), password: 'a brand new password' });
      assert.deepEqual([done.status, done.body], [200, { state: 'in', user: 'alex' }]);
      assert.equal((await stranger.call('GET', '/api/view')).status, 200, 'this browser is logged in');
      assert.equal((await alex.call('GET', '/api/view')).status, 401, 'every other session ended');
      assert.equal((await browser(peer).call('POST', '/api/auth/login', { user: 'alex', password: PASSWORD })).status, 401, 'the old password is gone');
      assert.equal((await browser(peer).call('POST', '/api/auth/login', { user: 'alex', password: 'a brand new password' })).status, 200);
      assert.equal((await browser(peer).call('POST', '/api/auth/recover', { code, password: 'another new password' })).status, 403, 'the code works once');
    });
  });
});

test('forgot: a second ask within 30 s keeps the same code; 5 wrong codes end it', async () => {
  await withLog(async (lines) => {
    await withPeer(async (peer) => {
      await setUp(peer);
      await peer.anon('POST', '/api/auth/forgot', {});
      await peer.anon('POST', '/api/auth/forgot', {});
      assert.equal(lines.filter((l) => l.includes('Reset code')).length, 1);
      const code = codeIn(lines)!;
      for (let i = 0; i < 5; i++) assert.equal((await browser(peer).call('POST', '/api/auth/recover', { code: 'ZZZZ-ZZZZ', password: 'a brand new password' })).status, 403);
      await new Promise((done) => setTimeout(done, 1100)); // the 6th try from this address waits 1 s
      const after = await browser(peer).call('POST', '/api/auth/recover', { code, password: 'a brand new password' });
      assert.deepEqual([after.status, after.body], [403, { error: 'That code has expired or was used. Ask for a new one.' }], 'the right code no longer works');
    });
  });
});

test('a reset code reads back without mix-ups and lasts 15 minutes', () => {
  const { code, reset } = makeResetCode(0);
  assert.match(code, /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
  assert.equal(checkResetCode({ ...reset }, code, RESET_MS + 1), 'none', 'expired');
  const sloppy = code.toLowerCase().replace('-', '  ').replace(/0/g, 'o').replace(/1/g, 'l');
  assert.equal(checkResetCode({ ...reset }, sloppy, RESET_MS), 'ok');
});
