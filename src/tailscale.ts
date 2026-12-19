import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { isRecord } from './domain.ts';

// MediaPeer's own Tailscale node (docs/container.md): tailscaled in userspace mode as a child process, started again
// when it stops, and asked through the tailscale command. The friend reaches the peer listener through it; MediaPeer
// reaches the friend through its outbound HTTP proxy on 127.0.0.2, which the friend cannot reach.

export type TailscaleState =
  | { state: 'off' }
  | { state: 'starting' }
  | { state: 'needs-login'; loginUrl?: string }
  | { state: 'running'; address: string; name: string; keyExpiry?: string; deviceId?: string }
  | { state: 'error'; error: string };

// binDir: where tailscale and tailscaled are, else PATH. loginServer: a control server other than Tailscale's own, as
// tests use. proxyPort: the outbound proxy's port on 127.0.0.2.
export type TailscaleSettings = { dataDir: string; hostname: string; binDir?: string; authKey?: string; loginServer?: string; proxyPort: number };

// The machine at one Tailscale address, as this node sees it. 'sharee': there only because its owner accepted a
// share of this machine, so it can call this one but this one cannot call it (ShareeNode in ipnstate.PeerStatus).
// name: the machine's name in Tailscale, the first part of its DNS name, else its host name.
export type PeerSeen = { seen: 'no' } | { seen: 'sharee' } | { seen: 'yes'; name: string; online: boolean; expired: boolean; lastSeen?: string };

export type Tailscale = {
  proxy: { host: string; port: number };
  state(): Promise<TailscaleState>;
  peer(ip: string): Promise<PeerSeen>;
  // A disco ping, one try: whether the machine at ip answers at the Tailscale layer, through a relay or directly.
  ping(ip: string): Promise<boolean>;
  // Starts a sign-in and answers once the link to open is there, or the node is already signed in.
  login(): Promise<TailscaleState>;
  // Moves the node into the network of a one-use auth key, as a group invite does (docs/groups.md), and answers once it
  // runs there. `tailscale login` adds an account beside the one signed in, which stays as it is.
  join(authKey: string): Promise<TailscaleState>;
  // The IPv4 addresses of the other machines this node sees, online ones first.
  peerIps(): Promise<string[]>;
  logout(): Promise<TailscaleState>;
  stop(): Promise<void>;
};

const PROXY_HOST = '127.0.0.2';
const MAX_WAIT_MS = 60_000;
// A tailscaled that ran this long before it stopped starts again after 1 s, not after the last wait doubled.
const STEADY_MS = 60_000;
const STARTUP_MS = 30_000;
const run = promisify(execFile);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// What `tailscale status --json` says, as one of the states the page shows.
export function stateOf(status: unknown): TailscaleState {
  if (!isRecord(status)) return { state: 'error', error: 'Tailscale gave an answer MediaPeer does not understand.' };
  const self = isRecord(status.Self) ? status.Self : {};
  switch (status.BackendState) {
    case 'Running': {
      const address = Array.isArray(self.TailscaleIPs) ? self.TailscaleIPs.find((ip): ip is string => typeof ip === 'string' && /^\d+\.\d+\.\d+\.\d+$/.test(ip)) : undefined;
      if (!address) return { state: 'starting' };
      const name = typeof self.HostName === 'string' ? self.HostName : '';
      const keyExpiry = typeof self.KeyExpiry === 'string' ? self.KeyExpiry : undefined;
      const deviceId = typeof self.ID === 'string' && self.ID !== '' ? self.ID : undefined;
      return { state: 'running', address, name, ...(keyExpiry && { keyExpiry }), ...(deviceId && { deviceId }) };
    }
    case 'NeedsLogin':
    case 'Stopped': {
      const url = status.AuthURL;
      return { state: 'needs-login', ...(typeof url === 'string' && /^https?:\/\//.test(url) && { loginUrl: url }) };
    }
    case 'NeedsMachineAuth':
      return { state: 'error', error: 'Approve this machine in the Tailscale admin console, under Machines.' };
    default:
      return { state: 'starting' };
  }
}

// The peer of `tailscale status --json` that has this address (Peer[*].TailscaleIPs).
export function peerAt(status: unknown, ip: string): PeerSeen {
  const peers = isRecord(status) && isRecord(status.Peer) ? Object.values(status.Peer) : [];
  const peer = peers.find((p) => isRecord(p) && Array.isArray(p.TailscaleIPs) && p.TailscaleIPs.includes(ip));
  if (!isRecord(peer)) return { seen: 'no' };
  if (peer.ShareeNode === true) return { seen: 'sharee' };
  const dns = typeof peer.DNSName === 'string' ? peer.DNSName.split('.')[0] : '';
  const name = dns || (typeof peer.HostName === 'string' && peer.HostName) || ip;
  // LastSeen is Go's zero time while the machine is online.
  const lastSeen = typeof peer.LastSeen === 'string' && Date.parse(peer.LastSeen) > 0 ? peer.LastSeen : undefined;
  return { seen: 'yes', name, online: peer.Online === true, expired: peer.Expired === true, ...(lastSeen && { lastSeen }) };
}

// The other machines' IPv4 addresses in `tailscale status --json`, online ones first.
export function peerAddresses(status: unknown): string[] {
  const peers = isRecord(status) && isRecord(status.Peer) ? Object.values(status.Peer).filter(isRecord) : [];
  const v4 = (p: Record<string, unknown>) => (Array.isArray(p.TailscaleIPs) ? p.TailscaleIPs.find((ip): ip is string => typeof ip === 'string' && /^\d+\.\d+\.\d+\.\d+$/.test(ip)) : undefined);
  return [...peers].sort((a, b) => Number(b.Online === true) - Number(a.Online === true)).flatMap((p) => v4(p) ?? []);
}

// Through a relay the first pong comes within a second or so; a machine that is off never answers.
const PING_TIMEOUT = '5s';

type Daemon = { phase: 'up'; child: ChildProcess; since: number } | { phase: 'waiting'; error: string; timer: NodeJS.Timeout } | { phase: 'stopped' };

export function startTailscale(settings: TailscaleSettings): Tailscale {
  const socket = join(settings.dataDir, 'tailscaled.sock');
  const bin = (name: string) => (settings.binDir ? join(settings.binDir, name) : name);
  const proxy = { host: PROXY_HOST, port: settings.proxyPort };
  const upFlags = (authKey?: string) => [
    'up',
    '--reset',
    `--hostname=${settings.hostname}`,
    '--accept-dns=false',
    ...(settings.loginServer ? [`--login-server=${settings.loginServer}`] : []),
    ...(authKey ? [`--auth-key=${authKey}`] : []),
  ];
  const cli = (args: string[], timeout = 15_000) => run(bin('tailscale'), [`--socket=${socket}`, ...args], { timeout, encoding: 'utf8' });
  let daemon: Daemon = { phase: 'stopped' };
  let failures = 0;
  let signingIn: ChildProcess | undefined;

  function launch() {
    const child = spawn(bin('tailscaled'), ['--tun=userspace-networking', `--statedir=${join(settings.dataDir, 'tailscale')}`, `--socket=${socket}`, '--port=0', '--no-logs-no-support', `--outbound-http-proxy-listen=${proxy.host}:${proxy.port}`], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let lastLine = '';
    child.stderr!.on('data', (data: Buffer) => (lastLine = data.toString('utf8').trim().split('\n').at(-1) ?? lastLine));
    const since = Date.now();
    daemon = { phase: 'up', child, since };
    let ended = false;
    const end = (why: string) => {
      if (ended || daemon.phase !== 'up' || daemon.child !== child) return;
      ended = true;
      failures = Date.now() - since > STEADY_MS ? 1 : failures + 1;
      const wait = Math.min(MAX_WAIT_MS, 1000 * 2 ** (failures - 1));
      console.error(`Tailscale stopped (${why}). Starting it again in ${wait / 1000} s.`);
      daemon = { phase: 'waiting', error: `Tailscale stopped (${why}). MediaPeer starts it again in ${wait / 1000} s.`, timer: setTimeout(launch, wait) };
    };
    child.on('error', (err) => end((err as NodeJS.ErrnoException).code === 'ENOENT' ? `${bin('tailscaled')} not found` : err.message));
    // Killed, its last log line says nothing about why; exiting on its own, the last line is usually the reason.
    child.on('exit', (code, signal) => end(signal ? `ended by ${signal}` : lastLine.slice(0, 300) || `exit code ${code}`));
    if (settings.authKey) void signInWithKey(settings.authKey);
  }

  async function state(): Promise<TailscaleState> {
    if (daemon.phase === 'stopped') return { state: 'off' };
    if (daemon.phase === 'waiting') return { state: 'error', error: daemon.error };
    const since = daemon.since;
    try {
      return stateOf(JSON.parse((await cli(['status', '--json'])).stdout));
    } catch (err) {
      if (Date.now() - since < STARTUP_MS) return { state: 'starting' };
      return { state: 'error', error: `Tailscale did not answer: ${(err as Error).message.split('\n')[0]}` };
    }
  }

  // Waits up to ms for a state the check accepts, and answers the last one seen.
  async function settle(ok: (s: TailscaleState) => boolean, ms: number): Promise<TailscaleState> {
    let now = await state();
    for (const end = Date.now() + ms; !ok(now) && Date.now() < end; now = await state()) await sleep(250);
    return now;
  }

  // MEDIAPEER_TAILSCALE_AUTHKEY: signs in on its own whenever tailscaled starts signed out.
  async function signInWithKey(authKey: string) {
    const now = await settle((s) => s.state !== 'starting', STARTUP_MS);
    if (now.state !== 'needs-login') return;
    try {
      await cli(upFlags(authKey), 60_000);
    } catch (err) {
      console.error(`Tailscale did not sign in with MEDIAPEER_TAILSCALE_AUTHKEY: ${(err as Error).message.split('\n')[0]}`);
    }
  }

  // A MediaPeer that ends without stop() still takes its tailscaled with it.
  process.once('exit', () => {
    if (daemon.phase === 'up') daemon.child.kill();
    signingIn?.kill();
  });
  launch();
  return {
    proxy,
    state,
    peer: async (ip) => peerAt(JSON.parse((await cli(['status', '--json'])).stdout), ip),
    // --until-direct=false: a pong through a relay is an answer too (by default one try that is not direct fails).
    ping: (ip) => cli(['ping', '--c=1', '--until-direct=false', `--timeout=${PING_TIMEOUT}`, ip], 10_000).then(() => true, () => false),
    async login() {
      const now = await state();
      if (now.state !== 'needs-login') return now;
      signingIn?.kill();
      // tailscale up waits until the sign-in is done; the link shows in the status before that.
      signingIn = spawn(bin('tailscale'), [`--socket=${socket}`, ...upFlags()], { stdio: 'ignore' });
      signingIn.on('error', () => undefined);
      return settle((s) => s.state !== 'needs-login' || s.loginUrl !== undefined, 15_000);
    },
    async join(authKey) {
      signingIn?.kill();
      const flags = upFlags(authKey).filter((f) => f !== 'up' && f !== '--reset');
      try {
        await cli(['login', ...flags], 120_000);
      } catch (err) {
        const why = ((err as { stderr?: string }).stderr || (err as Error).message).trim().split('\n').at(-1);
        throw new Error(`MediaPeer could not join the group's network: ${why}`);
      }
      const now = await settle((s) => s.state === 'running', 60_000);
      if (now.state !== 'running') throw new Error("MediaPeer joined the group's network, but Tailscale did not start there. Try again.");
      return now;
    },
    peerIps: async () => peerAddresses(JSON.parse((await cli(['status', '--json'])).stdout)),
    async logout() {
      signingIn?.kill();
      await cli(['logout'], 30_000);
      return state();
    },
    async stop() {
      const was = daemon;
      daemon = { phase: 'stopped' };
      signingIn?.kill();
      if (was.phase === 'waiting') clearTimeout(was.timer);
      if (was.phase !== 'up' || was.child.exitCode !== null) return;
      const exited = new Promise((resolve) => was.child.once('exit', resolve));
      was.child.kill('SIGTERM');
      if (!(await Promise.race([exited.then(() => true), sleep(10_000).then(() => false)]))) was.child.kill('SIGKILL');
    },
  };
}

// The node's name in Tailscale: mediapeer-<name>, in the letters a machine name allows.
export function machineName(name: string): string {
  const safe = name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  return `mediapeer${safe ? `-${safe}` : ''}`.slice(0, 63).replace(/-+$/, '');
}
