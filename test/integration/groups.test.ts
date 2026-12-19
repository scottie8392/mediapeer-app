import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { connect } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { proxyFetch } from '../../src/peerClient.ts';
import { freePort } from '../fakes/mediaPeer.ts';
import { LIBS, rawMovie, startFakeMediaServer } from '../fakes/mediaServer.ts';
import type { FakeMediaServer } from '../fakes/mediaServer.ts';
import { startFakeTailscaleApi } from '../fakes/tailscaleApi.ts';
import type { ApiBackend } from '../fakes/tailscaleApi.ts';

// Groups (docs/groups.md) on a real network: three `mediapeer serve` processes, each with its own tailscaled, on a
// local Headscale (test/servers/tailnet.sh). Alex and Sam start as a beta 8 pair, each signed in with an untagged key
// (standing in for their own tailnets); Riley has never signed in to anything. Headscale 0.29.8 has no /api/v2, so the
// Tailscale API is the strict stand-in (test/fakes/tailscaleApi.ts) over Headscale's own commands: its keys are
// Headscale's tagged one-use keys, a deleted device leaves Headscale, and the group's rules are set in Headscale.
// Two things the stand-in changes in those rules, both because this is one Headscale on one box: autogroup:admin in
// tagOwners becomes the test user (Headscale refuses autogroup:admin there), and the three MediaPeers listen on three
// ports, so the grant opens each; a grant for the untagged test user stands for each person's own tailnet.

const run = promisify(execFile);
const SERVERS = new URL('../servers/', import.meta.url).pathname;
const CLI = new URL('../../src/cli.ts', import.meta.url).pathname;
const HARNESS = existsSync(`${SERVERS}tailnet.sh`);
const SCRATCH = process.env.MEDIAPEER_CONTAINER_SCRATCH ?? '/mnt/cachessd/projects/.mediapeer-container-scratch';
const CONTROL_PORT = 18300;

type Answer = { status: number; body: any };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until<T>(what: string, probe: () => Promise<T | undefined>, ms = 120_000): Promise<T> {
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

const portBusy = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = connect(port, '127.0.0.1', () => (socket.destroy(), resolve(true)));
    socket.on('error', () => resolve(false));
  });

describe('a group on a local Headscale: start, invite, join, sync, admins, move, remove, leave', { skip: HARNESS ? false : 'test/servers/tailnet.sh is missing' }, () => {
  let scratch: string;
  let hsDir: string;
  let tailnet: { headscale: string; bin: string; controlUrl: string };
  let headscale: ChildProcess;
  let api: Awaited<ReturnType<typeof startFakeTailscaleApi>>;
  const procs: ChildProcess[] = [];
  const fakes: FakeMediaServer[] = [];
  const ports: number[] = [];
  const hs = (...args: string[]) => run(tailnet.headscale, ['-c', join(hsDir, 'config.yaml'), ...args], { timeout: 30_000 }).then((r) => r.stdout);
  const userId = async () => {
    const users = (JSON.parse((await hs('users', 'list', '-o', 'json')) || 'null') ?? []) as { id: number; name: string }[];
    return String(users.find((u) => u.name === 'test')?.id ?? JSON.parse(await hs('users', 'create', 'test', '-o', 'json')).id);
  };

  const backend: ApiBackend = {
    async setPolicy(policy: any) {
      const grants = policy.grants.map((g: any) => ({ ...g, ip: ports.map((p) => `tcp:${p}`) }));
      const local = { tagOwners: { 'tag:mediapeer': ['test@'] }, grants: [...grants, { src: ['test@'], dst: ['test@'], ip: ['*'] }] };
      const file = join(hsDir, 'group-policy.json');
      writeFileSync(file, JSON.stringify(local));
      await hs('policy', 'set', '-f', file);
    },
    async makeKey(tags, expirySeconds) {
      return JSON.parse(await hs('preauthkeys', 'create', '--tags', tags.join(','), '-e', `${expirySeconds}s`, '-o', 'json')).key;
    },
    // The group's network is its tagged machines: Alex's and Sam's own (untagged) machines stand for their own tailnets.
    async listDevices() {
      const nodes = (JSON.parse((await hs('nodes', 'list', '-o', 'json')) || 'null') ?? []) as { id: number; given_name: string; tags?: string[] }[];
      return nodes.filter((n) => n.tags?.includes('tag:mediapeer')).map((n) => ({ id: String(n.id), name: n.given_name, tags: n.tags }));
    },
    async deleteDevice(id) {
      try {
        await hs('nodes', 'delete', '-i', id, '--force');
        return true;
      } catch {
        return false;
      }
    },
  };

  async function startServe(name: string, env: Record<string, string> = {}) {
    const dir = join(scratch, name);
    mkdirSync(dir, { recursive: true });
    const [adminPort, proxyPort] = [await freePort(), await freePort()];
    const port = ports[procs.length]!;
    const proc = spawn(process.execPath, [CLI, 'serve'], {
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
        MEDIAPEER_TAILSCALE_BIN_DIR: tailnet.bin,
        MEDIAPEER_TAILSCALE_LOGIN_SERVER: tailnet.controlUrl,
        MEDIAPEER_TAILSCALE_PROXY_PORT: String(proxyPort),
        // The test tailnet's relay is Headscale's own, on plain HTTP (tailnet.sh).
        TS_DEBUG_USE_DERP_HTTP: '1',
        MEDIAPEER_TAILSCALE_API: api.url,
        ...env,
      },
    });
    procs.push(proc);
    let log = '';
    // When this MediaPeer said it was in the group's network: a join's time splits there into moving and reaching.
    let inNetworkAt = 0;
    proc.stderr!.on('data', (d) => {
      log = (log + d).slice(-6000);
      if (String(d).includes("is in the group's network")) inNetworkAt = Date.now();
    });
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
      port,
      proxyPort,
      call,
      tailscale,
      log: () => log,
      inNetworkAt: () => inNetworkAt,
      // How often its tailscaled dropped every direct path by rebinding its socket (magicsock_rebind_calls).
      rebinds: async () => Number(/^magicsock_rebind_calls (\d+)$/m.exec((await run(join(tailnet.bin, 'tailscale'), [`--socket=${join(dir, 'tailscaled.sock')}`, 'debug', 'metrics'], { timeout: 10_000 })).stdout)?.[1] ?? 0),
      view: async () => (await call('GET', '/api/view')).body,
      running: () => until(`${name} in Tailscale`, async () => ((await tailscale()).state === 'running' ? await tailscale() : undefined)),
      syncOk: (want: number) =>
        until(`${name} to sync with ${want} friends`, async () => {
          const res = await call('POST', '/api/sync');
          const answers = Object.values(res.body.friends ?? {}) as { ok: boolean; error?: string }[];
          if (answers.length !== want || !answers.every((a) => a.ok)) throw new Error(JSON.stringify(res.body.friends));
          return res.body;
        }, 240_000),
    };
  }
  type Serve = Awaited<ReturnType<typeof startServe>>;

  before(async () => {
    tailnet = JSON.parse((await run('bash', [`${SERVERS}tailnet.sh`, 'install'], { timeout: 600_000 })).stdout.trim().split('\n').at(-1)!);
    if (await portBusy(CONTROL_PORT)) throw new Error(`port ${CONTROL_PORT} is taken: another Headscale (test/servers/up.sh ... tailnet) is running. Stop it with down.sh first.`);
    mkdirSync(SCRATCH, { recursive: true });
    scratch = mkdtempSync(join(SCRATCH, 'groups-'));
    hsDir = join(scratch, 'headscale');
    headscale = spawn('bash', [`${SERVERS}tailnet.sh`, 'serve', hsDir], { stdio: 'ignore' });
    await until('Headscale', async () => ((await portBusy(CONTROL_PORT)) ? true : undefined), 20_000);
    await until('Headscale to answer its commands', async () => ((await userId()) ? true : undefined), 20_000);
    api = await startFakeTailscaleApi(backend);
    ports.push(await freePort(), await freePort(), await freePort());
  });

  after(async () => {
    for (const p of procs) p.kill('SIGTERM');
    await Promise.all(procs.map((p) => (p.exitCode === null ? new Promise((resolve) => p.once('exit', resolve)) : undefined)));
    await Promise.all(fakes.map((f) => f.close()));
    await api?.close();
    headscale?.kill('SIGTERM');
    await sleep(500);
    rmSync(scratch, { recursive: true, force: true });
  });

  test('the whole flow, measured', async (t) => {
    const timing: Record<string, number> = {};
    const timed = async <T>(label: string, work: () => Promise<T>): Promise<T> => {
      const at = Date.now();
      try {
        return await work();
      } finally {
        timing[label] = Date.now() - at;
        t.diagnostic(`${label}: ${Math.round(timing[label]! / 100) / 10} s`);
      }
    };
    const server = async (title: string, tmdb: string) => {
      const fake = await startFakeMediaServer({ kind: 'jellyfin', libraries: [LIBS.movies], items: [rawMovie(LIBS.movies, title, 2001, { Tmdb: tmdb }, { bytes: Buffer.alloc(256 * 1024, Number(tmdb)) })] });
      fakes.push(fake);
      return fake;
    };
    const link = async (peer: Serve, fake: FakeMediaServer) => {
      const res = await peer.call('POST', '/api/setup/server', { kind: 'jellyfin', url: fake.url, adminUser: fake.admin.name, adminPassword: fake.admin.password, sharedLibraryIds: [LIBS.movies.itemId] });
      assert.equal(res.status, 200, JSON.stringify(res.body));
    };
    const personal = (await hs('preauthkeys', 'create', '--user', await userId(), '--reusable', '-e', '1h', '-o', 'json').then(JSON.parse)).key as string;

    // Beta 8: Alex and Sam, each in "their own tailnet", connected by one code.
    const [alex, sam, riley] = [await startServe('Alex', { MEDIAPEER_TAILSCALE_AUTHKEY: personal }), await startServe('Sam', { MEDIAPEER_TAILSCALE_AUTHKEY: personal }), await startServe('Riley')];
    await Promise.all([alex.running(), sam.running()]);
    await link(alex, await server('Only Alex', '11'));
    await link(sam, await server('Only Sam', '21'));
    await link(riley, await server('Only Riley', '31'));
    const code = (await alex.call('POST', '/api/pair/code')).body.code;
    await timed('beta 8 pairing', () => until('Sam to pair', async () => ((await sam.call('POST', '/api/pair/redeem', { code })).status === 200 ? true : undefined), 240_000));
    await Promise.all([alex.syncOk(1), sam.syncOk(1)]);
    const samPlan = (await sam.call('GET', '/api/dry-run')).body.pointers.map((p: any) => [p.relPath, p.sources.map((s: any) => s.friend)]);
    const samFriendId = (await sam.view()).friends[0].id;

    // Alex starts the group with one access token; Sam is offered an invite over the old link.
    const started = await timed('start', () => alex.call('POST', '/api/group/start', { token: api.apiToken, email: 'alexs.mediapeer.group@example.com', password: 'only-on-admin-boxes' }));
    assert.deepEqual(started.body, { offered: ['Sam'], notReached: [] }, alex.log());
    const alexNode = await alex.running();
    assert.equal(alexNode.deviceId !== undefined, true);
    const nodes = JSON.parse(await hs('nodes', 'list', '-o', 'json')) as { id: number; tags?: string[] }[];
    assert.deepEqual(nodes.find((n) => String(n.id) === alexNode.deviceId)?.tags, ['tag:mediapeer'], "Alex's machine is a tagged machine, nobody's");

    const offer = (await sam.view()).groupOffers[0];
    assert.equal(offer.name, 'Alex');
    const split = (who: Serve, label: string) => {
      const reach = Date.now() - who.inNetworkAt();
      t.diagnostic(`${label}: in the group's network after ${Math.round((timing[label]! - reach) / 100) / 10} s, reached the inviter ${Math.round(reach / 100) / 10} s later`);
    };
    const samJoin = await timed('Sam joins from the offer', () => sam.call('POST', '/api/group/join', { from: offer.from, consent: true }));
    split(sam, 'Sam joins from the offer');
    assert.equal(samJoin.status, 200, `${JSON.stringify(samJoin.body)} | ${sam.log()}`);
    await timed('Alex and Sam sync in the group', () => Promise.all([alex.syncOk(1), sam.syncOk(1)]));
    assert.equal((await sam.view()).friends[0].id, samFriendId, "Sam's friend Alex keeps its id");
    const samPlanAfter = (await sam.call('GET', '/api/dry-run')).body.pointers.map((p: any) => [p.relPath, p.sources.map((s: any) => s.friend)]);
    assert.deepEqual(samPlanAfter, samPlan, 'no pointer changes: same paths, same friend');

    // Riley never used Tailscale: one invite, one Join.
    assert.equal((await riley.tailscale()).state, 'needs-login');
    const invite = (await alex.call('POST', '/api/group/invite')).body;
    const preview = (await riley.call('POST', '/api/group/preview', { code: invite.code })).body;
    assert.deepEqual([preview.group, preview.members], ["Alex's group", ['Alex', 'Sam']]);
    const rileyJoin = await timed('Riley joins by invite', () => riley.call('POST', '/api/group/join', { code: invite.code, consent: true }));
    split(riley, 'Riley joins by invite');
    assert.equal(rileyJoin.status, 200, `${JSON.stringify(rileyJoin.body)} | ${riley.log()}`);
    await timed('all three sync', async () => {
      await sam.syncOk(2);
      await Promise.all([alex.syncOk(2), riley.syncOk(2)]);
    });
    // A tailscaled that rebinds at every endpoint update drops its direct paths each time, so a join waits for luck
    // (tailnet.sh: the relay's STUN port). Each node rebinds once or twice as it starts and signs in.
    for (const who of [alex, sam, riley]) assert.ok((await who.rebinds()) < 5, `${who.name}'s tailscaled rebound ${await who.rebinds()} times`);
    const rileyPlan = (await riley.call('GET', '/api/dry-run')).body.pointers.map((p: any) => p.itemKey).sort();
    assert.deepEqual(rileyPlan, ['movie:tmdb:11', 'movie:tmdb:21']);
    const rileyPort = riley.port;
    const played = await fetch(`http://127.0.0.1:${rileyPort}/play/movie/tmdb/21`);
    assert.equal(played.status, 200);
    assert.equal((await played.arrayBuffer()).byteLength, 256 * 1024, "Sam's film plays at Riley's over the group network");

    // Sam's node, as a machine in the group network, reaches nothing but the peer listeners.
    const rileyAddr = (await riley.running()).address;
    const viaSam = (port: number, path: string) => proxyFetch({ host: '127.0.0.2', port: sam.proxyPort }, new URL(`http://${rileyAddr}:${port}${path}`)).then((r) => r.status);
    assert.equal(await viaSam(rileyPort, '/api/peer/catalog'), 401, 'the peer listener answers, and wants a member token');

    // Group admins: Alex hands the login to Sam.
    const samId = (await sam.view()).group.me;
    assert.equal((await alex.call('POST', '/api/group/admins', { member: samId })).status, 200);
    assert.deepEqual((await sam.call('POST', '/api/group/account/reveal')).body, { email: 'alexs.mediapeer.group@example.com', password: 'only-on-admin-boxes' });
    assert.equal((await riley.call('POST', '/api/group/account/reveal')).status, 409, 'a plain member keeps no login');

    // The group moves to a new network (here, new keys from the same Headscale): Sam and Riley follow by themselves.
    const moved = await timed('move to a new network', () => alex.call('POST', '/api/group/move', { token: api.newTailnet() }));
    assert.deepEqual(moved.body, { moved: ['Sam', 'Riley'], notReached: [] }, alex.log());
    await timed('everyone back in sync after the move', async () => {
      await until('Sam and Riley to follow', async () => {
        const v = await alex.call('POST', '/api/sync');
        return Object.values(v.body.friends).every((o: any) => o.ok) && Object.keys(v.body.friends).length === 2 ? true : undefined;
      }, 300_000);
      await Promise.all([sam.syncOk(2), riley.syncOk(2)]);
    });

    // Sam removes Riley: Riley's machine leaves the network and nobody answers Riley.
    const rileyMember = (await sam.view()).group.members.find((m: any) => m.name === 'Riley');
    const removed = await timed('remove Riley', () => sam.call('POST', '/api/group/remove', { member: rileyMember.id }));
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    await until("Riley's machine to leave Headscale", async () => ((JSON.parse(await hs('nodes', 'list', '-o', 'json')) as { given_name: string }[]).every((n) => n.given_name !== 'mediapeer-riley') ? true : undefined), 30_000);
    await alex.syncOk(1);
    assert.deepEqual((await alex.view()).group.members.map((m: any) => m.name), ['Alex', 'Sam']);
    assert.equal((await alex.view()).group.lines[0].by, 'Sam');
    await until('Riley to be out of the network', async () => ((await riley.tailscale()).state === 'needs-login' ? true : undefined), 60_000);

    // Alex leaves; Sam, still a group admin, keeps the group.
    const left = await timed('Alex leaves', () => alex.call('POST', '/api/group/leave', {}));
    assert.equal(left.status, 200, JSON.stringify(left.body));
    assert.equal((await alex.view()).group, null);
    await until('Sam to hear Alex leave', async () => ((await sam.view()).group.members.length === 1 ? true : undefined), 30_000);
    t.diagnostic(`timings ms: ${JSON.stringify(timing)}`);
  });
});
