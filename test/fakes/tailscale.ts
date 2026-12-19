import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { PeerSeen, Tailscale, TailscaleState } from '../../src/tailscale.ts';

// A Tailscale node without tailscaled: its state, its peers by address and which of them answer a ping are whatever
// the test sets. calls: each login, logout, peer and ping asked of it, in order.
// join: what joining a network with a key does, by default running at a new address; peerList: what peers() answers.
export function fakeTailscale(initial: TailscaleState, opts: { peers?: Record<string, PeerSeen>; pings?: Set<string>; join?: (key: string) => TailscaleState; peerList?: string[] } = {}) {
  let now = initial;
  const calls: string[] = [];
  const peers = opts.peers ?? {};
  const pings = opts.pings ?? new Set<string>();
  const node: Tailscale & { set(s: TailscaleState): void; calls: string[]; peers: Record<string, PeerSeen>; pings: Set<string> } = {
    proxy: { host: '127.0.0.2', port: 9 },
    calls,
    peers,
    pings,
    set: (s) => void (now = s),
    state: async () => now,
    peer: async (ip) => (calls.push(`peer ${ip}`), peers[ip] ?? { seen: 'no' }),
    ping: async (ip) => (calls.push(`ping ${ip}`), pings.has(ip)),
    login: async () => {
      calls.push('login');
      if (now.state === 'needs-login') now = { state: 'needs-login', loginUrl: 'https://login.tailscale.com/a/abc123' };
      return now;
    },
    join: async (key) => {
      calls.push(`join ${key}`);
      return (now = opts.join ? opts.join(key) : { state: 'running', address: '100.70.0.1', name: 'mediapeer', deviceId: 'n1' });
    },
    peerIps: async () => opts.peerList ?? [],
    logout: async () => {
      calls.push('logout');
      return (now = { state: 'needs-login' });
    },
    stop: async () => undefined,
  };
  return node;
}

// Tailscale's outbound proxy, as far as MediaPeer sees it: a call to a tailnet address in routes goes to that port on
// this box; any other address waits, as a dial to a machine that never answers does. seen: each address called.
export async function fakeTailnetProxy(routes: Record<string, number>) {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    const target = new URL(req.url!);
    seen.push(target.host);
    const port = routes[target.host];
    if (port === undefined) return;
    const out = request({ host: '127.0.0.1', port, method: req.method, path: target.pathname + target.search, headers: req.headers }, (answer) => {
      res.writeHead(answer.statusCode!, answer.headers);
      answer.pipe(res);
    });
    out.on('error', () => res.writeHead(502, { 'content-type': 'text/plain' }).end('dial failure'));
    req.pipe(out);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    via: { host: '127.0.0.1', port: (server.address() as AddressInfo).port },
    seen,
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}
