import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { networkInterfaces } from 'node:os';
import { decodeCode, issueCode } from '../../src/pairing.ts';
import { proxyFetch } from '../../src/peerClient.ts';
import { playBaseOf } from '../../src/serve.ts';
import { machineName, peerAt, stateOf } from '../../src/tailscale.ts';
import type { PeerSeen, Tailscale } from '../../src/tailscale.ts';
import { startMediaPeer } from '../fakes/mediaPeer.ts';
import { fakeTailscale } from '../fakes/tailscale.ts';
import type { Reply } from '../fakes/mediaPeer.ts';

// MediaPeer's own Tailscale node (docs/container.md), without tailscaled: what its status means, the proxy every
// friend call goes through, and what the admin page does while the node runs. test/integration/tailnet.test.ts runs
// the real thing.

test('tailscale status --json reads as the state the page shows', () => {
  const self = { HostName: 'mediapeer-alex', DNSName: '', TailscaleIPs: ['100.64.0.7', 'fd7a:115c:a1e0::7'], KeyExpiry: '2027-06-10T00:00:00Z' };
  assert.deepEqual(stateOf({ BackendState: 'Running', Self: self }), { state: 'running', address: '100.64.0.7', name: 'mediapeer-alex', keyExpiry: '2027-06-10T00:00:00Z' });
  assert.deepEqual(stateOf({ BackendState: 'Running', Self: { ...self, KeyExpiry: undefined } }), { state: 'running', address: '100.64.0.7', name: 'mediapeer-alex' }, 'key expiry turned off');
  assert.deepEqual(stateOf({ BackendState: 'NeedsLogin', AuthURL: '', Self: {} }), { state: 'needs-login' });
  assert.deepEqual(stateOf({ BackendState: 'NeedsLogin', AuthURL: 'https://login.tailscale.com/a/abc123' }), { state: 'needs-login', loginUrl: 'https://login.tailscale.com/a/abc123' });
  assert.deepEqual(stateOf({ BackendState: 'NeedsLogin', AuthURL: 'javascript:alert(1)' }), { state: 'needs-login' }, 'only a web link is offered');
  assert.deepEqual(stateOf({ BackendState: 'Stopped' }), { state: 'needs-login' });
  assert.deepEqual(stateOf({ BackendState: 'Starting' }), { state: 'starting' });
  assert.deepEqual(stateOf({ BackendState: 'NoState' }), { state: 'starting' });
  assert.deepEqual(stateOf({ BackendState: 'Running', Self: { TailscaleIPs: [] } }), { state: 'starting' }, 'no address yet');
  assert.equal(stateOf({ BackendState: 'NeedsMachineAuth' }).state, 'error');
  assert.equal(stateOf('not json').state, 'error');
});

const ALEX = '100.64.0.7';
const SAM = '100.64.0.9';
const samSeen = (more: Partial<Extract<PeerSeen, { seen: 'yes' }>> = {}): PeerSeen => ({ seen: 'yes', name: 'mediapeer-sam', online: true, expired: false, ...more });

// One status --json as tailscale 1.106.5 prints it (fields checked on a Headscale node), trimmed to what matters.
const status = (peer: Record<string, unknown>) => ({
  BackendState: 'Running',
  Self: { HostName: 'mediapeer-alex', DNSName: 'mediapeer-alex.example.ts.net.', TailscaleIPs: [ALEX] },
  Peer: {
    'nodekey:aa': { HostName: 'laptop', DNSName: 'laptop.example.ts.net.', TailscaleIPs: ['100.64.0.3', 'fd7a:115c:a1e0::3'], Online: true, LastSeen: '0001-01-01T00:00:00Z' },
    'nodekey:bb': { HostName: 'mediapeer-sam', DNSName: 'mediapeer-sam.example.ts.net.', TailscaleIPs: [SAM, 'fd7a:115c:a1e0::9'], Online: true, LastSeen: '0001-01-01T00:00:00Z', ...peer },
  },
});

test("tailscale status --json reads as what this machine knows of the friend's", () => {
  assert.deepEqual(peerAt(status({}), SAM), { seen: 'yes', name: 'mediapeer-sam', online: true, expired: false });
  assert.deepEqual(peerAt(status({}), 'fd7a:115c:a1e0::9'), peerAt(status({}), SAM), 'by any of its addresses');
  assert.deepEqual(peerAt(status({ DNSName: 'mediapeer-sam-1.example.ts.net.' }), SAM), samSeen({ name: 'mediapeer-sam-1' }), 'the name Tailscale shows, which can differ from the host name');
  assert.deepEqual(peerAt(status({ DNSName: '' }), SAM), samSeen(), 'without a DNS name, the host name');
  assert.deepEqual(peerAt(status({ Online: false, LastSeen: '2026-12-12T03:00:00Z' }), SAM), samSeen({ online: false, lastSeen: '2026-12-12T03:00:00Z' }));
  assert.deepEqual(peerAt(status({ Online: true, Expired: true }), SAM), samSeen({ expired: true }));
  assert.deepEqual(peerAt(status({ ShareeNode: true }), SAM), { seen: 'sharee' }, 'there only because Sam accepted a share of this machine');
  assert.deepEqual(peerAt(status({}), '100.64.0.99'), { seen: 'no' });
  assert.deepEqual(peerAt({ BackendState: 'Running', Self: {} }, SAM), { seen: 'no' }, 'no peers at all');
  assert.deepEqual(peerAt('not json', SAM), { seen: 'no' });
});

test('the machine name is mediapeer-<name>, in letters a machine name allows', () => {
  assert.equal(machineName('Alex'), 'mediapeer-alex');
  assert.equal(machineName("Sam's Server #2"), 'mediapeer-sam-s-server-2');
  assert.equal(machineName('---'), 'mediapeer');
  assert.ok(machineName('x'.repeat(100)).length <= 63);
});

// An HTTP proxy that answers each request itself and says what it received.
async function fakeProxy(answer: (req: IncomingMessage, body: Buffer, res: import('node:http').ServerResponse) => void) {
  const seen: { target: string; host: string | undefined; range: string | undefined; body: string }[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    seen.push({ target: req.url!, host: req.headers.host, range: req.headers.range, body: body.toString('utf8') });
    answer(req, body, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { via: { host: '127.0.0.1', port: (server.address() as AddressInfo).port }, seen, close: () => new Promise((resolve) => server.close(resolve)) };
}

test('a call through the proxy names the full address, keeps its method, headers and body, and comes back as a Response', async () => {
  const big = Buffer.alloc(3 * 1024 * 1024, 9);
  const proxy = await fakeProxy((req, _body, res) => {
    if (req.url!.endsWith('/big')) return void res.writeHead(206, { 'content-type': 'video/x-matroska', 'content-range': `bytes 0-${big.length - 1}/${big.length * 2}` }).end(big);
    if (req.url!.endsWith('/gone')) return void res.writeHead(502, { 'content-type': 'text/plain' }).end('dial failure');
    res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': ['a=1', 'b=2'] }).end('{"ok":true}');
  });
  try {
    const posted = await proxyFetch(proxy.via, new URL('http://100.64.0.2:8788/api/peer/has'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"keys":[]}' });
    assert.equal(posted.status, 200);
    assert.deepEqual(await posted.json(), { ok: true });
    assert.equal(posted.headers.get('set-cookie'), 'a=1, b=2');
    assert.deepEqual(proxy.seen[0], { target: 'http://100.64.0.2:8788/api/peer/has', host: '100.64.0.2:8788', range: undefined, body: '{"keys":[]}' });

    const streamed = await proxyFetch(proxy.via, new URL('http://100.64.0.2:8788/api/peer/stream/movie/tmdb/603/big'), { headers: { Range: 'bytes=0-' } });
    assert.equal(streamed.status, 206);
    assert.equal(streamed.headers.get('content-range'), `bytes 0-${big.length - 1}/${big.length * 2}`);
    assert.ok(Buffer.from(await streamed.arrayBuffer()).equals(big));
    assert.equal(proxy.seen[1]!.range, 'bytes=0-');

    const gone = await proxyFetch(proxy.via, new URL('http://100.64.0.9:8788/gone'));
    assert.equal(gone.status, 502);
    assert.equal(await gone.text(), 'dial failure');

    const aborted = proxyFetch(proxy.via, new URL('http://100.64.0.2:8788/big'), { signal: AbortSignal.abort() });
    await assert.rejects(aborted, { name: 'AbortError' });
    await assert.rejects(proxyFetch({ host: '127.0.0.1', port: 9 }, new URL('http://100.64.0.2:8788/')), { code: 'ECONNREFUSED' });
  } finally {
    await proxy.close();
  }
});

// A request to the admin listener at this address, with the Host header a browser would send for it unless told
// another. Answers the status, the JSON and the session cookie it set.
function adminAt(address: string, port: number, path: string, opts: { method?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Reply & { cookie?: string }> {
  return new Promise((resolve, reject) => {
    const headers = { host: `${address}:${port}`, 'content-type': 'application/json', ...opts.headers };
    request({ host: address, port, path, method: opts.method ?? 'GET', headers }, async (res) => {
      let text = '';
      for await (const chunk of res) text += chunk;
      const cookie = res.headers['set-cookie']?.[0]?.split(';')[0];
      resolve({ status: res.statusCode!, body: text.startsWith('{') ? JSON.parse(text) : text, headers: new Headers(), ...(cookie && { cookie }) });
    })
      .on('error', reject)
      .end(opts.body === undefined ? undefined : JSON.stringify(opts.body));
  });
}

const lanAddress = () => Object.values(networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal)?.address;

test('with its own Tailscale node, the admin page refuses every connection that arrives on 127.0.0.1, where the tailnet comes in', async () => {
  const node = fakeTailscale({ state: 'running', address: '100.64.0.7', name: 'mediapeer-alex' });
  const alex = await startMediaPeer('Alex', { tailscale: node, adminBind: '0.0.0.0' });
  try {
    await assert.rejects(adminAt('127.0.0.1', alex.adminPort, '/api/auth'), { code: 'ECONNRESET' });
    assert.deepEqual((await adminAt('127.0.0.2', alex.adminPort, '/api/auth')).body, { state: 'setup' }, 'the mediapeer command comes in on 127.0.0.2');
    const lan = lanAddress();
    if (lan) assert.equal((await adminAt(lan, alex.adminPort, '/api/auth')).status, 200, 'the home network gets in');
  } finally {
    await alex.close();
  }
  const plain = await startMediaPeer('Sam', { adminBind: '0.0.0.0' });
  try {
    assert.equal((await adminAt('127.0.0.1', plain.adminPort, '/api/auth')).status, 200, 'without its own Tailscale node, 127.0.0.1 gets in as before');
  } finally {
    await plain.close();
  }
});

test('GET /api/tailscale and the view say how the node stands, the view with the port the friend calls; sign-in and sign-out go to it; without a node they say off', async () => {
  const node = fakeTailscale({ state: 'needs-login' });
  const alex = await startMediaPeer('Alex', { tailscale: node, adminBind: '127.0.0.2' });
  try {
    assert.deepEqual((await fetchAdmin(alex, 'GET', '/api/tailscale')).body, { state: 'needs-login' });
    const login = await fetchAdmin(alex, 'POST', '/api/tailscale/login');
    assert.deepEqual([login.status, login.body], [200, { state: 'needs-login', loginUrl: 'https://login.tailscale.com/a/abc123' }]);
    node.set({ state: 'running', address: '100.64.0.7', name: 'mediapeer-alex' });
    const port = Number(new URL(alex.url).port);
    assert.deepEqual((await fetchAdmin(alex, 'GET', '/api/view')).body.tailscale, { state: 'running', address: '100.64.0.7', name: 'mediapeer-alex', port }, 'signed in, the view adds the port the friend calls');
    assert.deepEqual((await fetchAdmin(alex, 'GET', '/api/tailscale')).body, { state: 'running', address: '100.64.0.7', name: 'mediapeer-alex' });
    assert.deepEqual((await fetchAdmin(alex, 'POST', '/api/tailscale/logout')).body, { state: 'needs-login' });
    assert.deepEqual(node.calls, ['login', 'logout']);
  } finally {
    await alex.close();
  }
  const plain = await startMediaPeer('Sam');
  try {
    assert.deepEqual((await plain.call('GET', '/api/tailscale')).body, { state: 'off' });
    assert.deepEqual((await plain.call('GET', '/api/view')).body.tailscale, { state: 'off' });
    assert.equal((await plain.call('POST', '/api/tailscale/login')).status, 409);
  } finally {
    await plain.close();
  }
});

// The admin API as the mediapeer command calls it, on 127.0.0.2 (127.0.0.1 is fenced off).
async function fetchAdmin(peer: Awaited<ReturnType<typeof startMediaPeer>>, method: string, path: string, body?: unknown): Promise<Reply> {
  const res = await fetch(`http://127.0.0.2:${peer.adminPort}${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${peer.cliToken}` }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text.startsWith('{') ? JSON.parse(text) : text, headers: res.headers };
}

test('the pairing code waits for the sign-in, then carries the node address', async () => {
  const node = fakeTailscale({ state: 'needs-login' });
  const alex = await startMediaPeer('Alex', { tailscale: node, adminBind: '127.0.0.2' });
  try {
    const early = await fetchAdmin(alex, 'POST', '/api/pair/code');
    assert.deepEqual([early.status, early.body.error], [409, 'Sign in with Tailscale first.']);
    assert.equal(alex.store.get('pairing').state, 'unpaired');
    node.set({ state: 'running', address: '100.64.0.7', name: 'mediapeer-alex' });
    const issued = await fetchAdmin(alex, 'POST', '/api/pair/code');
    assert.equal(issued.status, 200);
    assert.equal(decodeCode(issued.body.code).url, `http://100.64.0.7:${new URL(alex.url).port}`);
  } finally {
    await alex.close();
  }
});

test('with its own Tailscale node, "Only over Tailscale" cannot be turned on, and one left on from before locks nobody out', async () => {
  const node = fakeTailscale({ state: 'running', address: '100.64.0.7', name: 'mediapeer-alex' });
  const alex = await startMediaPeer('Alex', { tailscale: node, adminBind: '0.0.0.0' });
  try {
    const refused = await fetchAdmin(alex, 'POST', '/api/settings', { access: { tailscaleOnly: true } });
    assert.equal(refused.status, 409);
    assert.deepEqual(alex.store.get('access'), { tailscaleOnly: false });
    alex.store.put({ access: { tailscaleOnly: true } });
    assert.equal((await adminAt(lanAddress()!, alex.adminPort, '/api/auth')).status, 200, 'a visit from the home network still gets in');
  } finally {
    await alex.close();
  }
});

test('the play base learns the address the page was first opened at by someone logged in', async () => {
  const lan = lanAddress();
  assert.ok(lan, 'this box has a LAN address');
  const alex = await startMediaPeer('Alex', { adminBind: '0.0.0.0' });
  const port = alex.adminPort;
  try {
    await adminAt('127.0.0.2', port, '/api/view', { headers: { authorization: `Bearer ${alex.cliToken}`, host: `${lan}:${port}` } });
    assert.equal((await adminAt(lan, port, '/api/view')).status, 401);
    assert.equal(alex.store.get('playHost'), undefined, 'neither the mediapeer command nor a visitor without a login teaches it');
    const setup = await adminAt(lan, port, '/api/auth/setup', { method: 'POST', body: { user: 'alex', password: 'correct horse battery' } });
    assert.equal(setup.status, 200);
    await adminAt(lan, port, '/api/view', { headers: { cookie: setup.cookie! } });
    assert.equal(alex.store.get('playHost'), lan);
    await adminAt('127.0.0.2', port, '/api/view', { headers: { cookie: setup.cookie!, host: `nas.local:${port}` } });
    assert.equal(alex.store.get('playHost'), lan, 'learned once');
  } finally {
    await alex.close();
  }
});

test('pointer links: MEDIAPEER_PLAY_BASE, else the public URL, but never the own Tailscale address the media server cannot reach', () => {
  const node = { state: async () => ({ state: 'off' }) } as unknown as Tailscale;
  let learned: string | undefined;
  const base = (env: NodeJS.ProcessEnv, tailscale?: Tailscale) => playBaseOf(env, 8788, tailscale, () => learned);
  assert.equal(base({ MEDIAPEER_PLAY_BASE: 'http://play:1', MEDIAPEER_PUBLIC_URL: 'http://pub:2' }, node)(), 'http://play:1');
  assert.equal(base({ MEDIAPEER_PUBLIC_URL: 'http://pub:2' })(), 'http://pub:2');
  const own = base({ MEDIAPEER_PUBLIC_URL: 'http://100.64.0.9:8788' }, node);
  assert.match(own(), /^http:\/\/[^/]+:8788$/);
  assert.notEqual(own(), 'http://100.64.0.9:8788');
  learned = '192.168.1.10';
  assert.equal(own(), 'http://192.168.1.10:8788', 'the host the page was opened at, read at each call');
});
