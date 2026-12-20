import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { authenticate } from '../../src/mediaserver.ts';
import { freePort } from '../fakes/mediaPeer.ts';
import { LIBS, rawMovie, startFakeMediaServer } from '../fakes/mediaServer.ts';
import type { FakeMediaServer } from '../fakes/mediaServer.ts';
import { startFakeTailscaleApi } from '../fakes/tailscaleApi.ts';
import type { ApiBackend } from '../fakes/tailscaleApi.ts';
import { jobText } from '../../web/jobs.js';
import { shownOf } from '../../src/trashMatch.ts';

// The five-second rule (CONTRIBUTING.md, "Release gates"): every button a person presses on MediaPeer's page, from the
// first login to joining or starting a group, answers within 5 s with the next screen or a clear done state. Work that
// takes longer runs as a job the page follows, and the job tells the page what it is doing at least every few seconds.
//
// One run of the real flows: Alex on a throwaway Jellyfin with Radarr and Sonarr, Sam and Riley on fake media servers,
// each a `mediapeer serve` with its own tailscaled on a local Headscale (test/servers/up.sh jellyfin arr tailnet). Each
// press is the call the page makes, then the read of the view the page makes after it (web/app.js), and, where the
// press leads somewhere (in the group, out of it), the reads until the view shows it: the time a person waits.

const run = promisify(execFile);
const SERVERS = new URL('../servers/', import.meta.url).pathname;
const CLI = new URL('../../src/cli.ts', import.meta.url).pathname;
const HARNESS = existsSync(`${SERVERS}up.sh`) && existsSync(`${SERVERS}tailnet.sh`);
const SCRATCH = process.env.MEDIAPEER_CONTAINER_SCRATCH ?? '/mnt/cachessd/projects/.mediapeer-container-scratch';

// The rule's numbers. A press answers within PRESS_MS. While a job runs, every read of the view names its step in the
// page's words and says how long it has run, a count the page shows moving every second (web/jobs.js); and its step,
// count or try changes at least every STILL_MS, so a wait stuck on one call is caught. A fresh tailscaled stays
// "Starting" until its first netcheck ends, 5 s on this test network (test/servers/tailnet.sh).
const PRESS_MS = 5_000;
const STILL_MS = 10_000;

type Stack = {
  url: string;
  adminUser: string;
  adminPassword: string;
  libraries: { name: string; id: string }[];
  radarr: { url: string; apiKey: string };
  tailnet: { controlUrl: string; bin: string; dir: string };
};
type Answer = { status: number; body: any };
type JobSeen = { state: string; ms: number; stillMs: number; steps: string[]; unnamed: string[]; error?: string };
type Row = { flow: string; press: string; ms: number; status: number; job?: JobSeen; note?: string };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

async function until<T>(what: string, probe: () => Promise<T | undefined>, ms = 120_000, every = 250): Promise<T> {
  let last: unknown;
  for (const end = Date.now() + ms; ; await sleep(every)) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch (err) {
      last = err;
    }
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}${last ? ` (${(last as Error).message})` : ''}`);
  }
}

describe('every press answers within 5 s, and long work shows its progress', { skip: HARNESS ? false : 'test/servers/up.sh or tailnet.sh is missing' }, () => {
  let stack: Stack;
  let scratch: string;
  let media: string;
  let headscale: string;
  let api: Awaited<ReturnType<typeof startFakeTailscaleApi>>;
  const procs: ChildProcess[] = [];
  const fakes: FakeMediaServer[] = [];
  const ports: number[] = [];
  const rows: Row[] = [];
  const hs = (...args: string[]) => run(headscale, ['-c', join(stack.tailnet.dir, 'config.yaml'), ...args], { timeout: 30_000 }).then((r) => r.stdout);

  // The Tailscale API in front of Headscale, as in groups.test.ts.
  const backend: ApiBackend = {
    async setPolicy(policy: any) {
      const grants = policy.grants.map((g: any) => ({ ...g, ip: ports.map((p) => `tcp:${p}`) }));
      const local = { tagOwners: { 'tag:mediapeer': ['test@'] }, grants: [...grants, { src: ['test@'], dst: ['test@'], ip: ['*'] }] };
      const file = join(stack.tailnet.dir, 'group-policy.json');
      writeFileSync(file, JSON.stringify(local));
      await hs('policy', 'set', '-f', file);
    },
    async makeKey(tags, expirySeconds) {
      return JSON.parse(await hs('preauthkeys', 'create', '--tags', tags.join(','), '-e', `${expirySeconds}s`, '-o', 'json')).key;
    },
    async listDevices() {
      const nodes = (JSON.parse((await hs('nodes', 'list', '-o', 'json')) || 'null') ?? []) as { id: number; given_name: string; tags?: string[] }[];
      return nodes.filter((n) => n.tags?.includes('tag:mediapeer')).map((n) => ({ id: String(n.id), name: n.given_name, tags: n.tags }));
    },
    async deleteDevice(id) {
      return hs('nodes', 'delete', '-i', id, '--force').then(() => true, () => false);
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
        MEDIAPEER_TAILSCALE_BIN_DIR: stack.tailnet.bin,
        MEDIAPEER_TAILSCALE_LOGIN_SERVER: stack.tailnet.controlUrl,
        MEDIAPEER_TAILSCALE_PROXY_PORT: String(proxyPort),
        // The test tailnet's relay is Headscale's own, on plain HTTP (tailnet.sh).
        TS_DEBUG_USE_DERP_HTTP: '1',
        MEDIAPEER_TAILSCALE_API: api.url,
        ...env,
      },
    });
    procs.push(proc);
    let log = '';
    proc.stderr!.on('data', (d) => (log = (log + d).slice(-6000)));
    const adminUrl = await until(`${name}'s admin-url`, async () => (existsSync(join(dir, 'admin-url')) ? readFileSync(join(dir, 'admin-url'), 'utf8').trim() : undefined), 20_000);
    const call = async (method: string, path: string, body?: unknown, later = false): Promise<Answer> => {
      const token = readFileSync(join(dir, 'admin-token'), 'utf8');
      const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...(later && { prefer: 'respond-async' }) };
      const res = await fetch(adminUrl + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await res.text();
      return { status: res.status, body: text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : text };
    };
    await until(`${name}'s admin page`, async () => ((await call('GET', '/api/auth')).status === 200 ? true : undefined), 20_000);
    const view = async () => (await call('GET', '/api/view')).body;

    // Follows a job in the view as the page does, every 250 ms (the page reads it every second), until it ends: how
    // long it ran and the longest time its progress stood still.
    async function follow(kind: string, id: number): Promise<JobSeen> {
      const at = Date.now();
      let last = '';
      let changed = at;
      let stillMs = 0;
      let ran = -1;
      const steps: string[] = [];
      const unnamed: string[] = [];
      for (;;) {
        const v = await view();
        const job = v.jobs?.[kind];
        if (!job || job.id !== id) throw new Error(`${name}: job ${kind} ${id} is not in the view`);
        const now = Date.now();
        // What the page says for it, as it would draw it now.
        if (job.state === 'running') {
          const words = jobText({ view: v }, kind, job.progress);
          if (words === 'Working…' || !(job.elapsedMs > ran)) unnamed.push(`${job.progress.step} "${words}" after ${job.elapsedMs} ms`);
          ran = job.elapsedMs;
        }
        const seen = JSON.stringify(job.progress);
        if (seen !== last) {
          stillMs = Math.max(stillMs, now - changed);
          [last, changed] = [seen, now];
          steps.push(`${job.progress.step}${job.progress.total ? ` ${job.progress.done}/${job.progress.total}` : job.progress.done !== undefined ? ` ${job.progress.done}` : ''}`);
        }
        if (job.state !== 'running') return { state: job.state, ms: now - at, stillMs, steps, unnamed, ...(job.error && { error: job.error }) };
        if (now - at > 600_000) throw new Error(`${name}: job ${kind} ran over 10 minutes`);
        if (now - changed > stillMs) stillMs = now - changed;
        await sleep(250);
      }
    }

    // One press: the call, the page's read of the view after it, and the reads until the view shows done (when given).
    // A press that started a job is followed until the job ends, so the next press starts on a quiet MediaPeer.
    async function press(flow: string, label: string, path: string, body: unknown = {}, opts: { later?: string; done?: (v: any) => boolean; note?: string } = {}): Promise<Answer> {
      const at = Date.now();
      const res = await call('POST', path, body, Boolean(opts.later));
      const following = opts.later && res.status === 202 ? follow(opts.later, res.body.job.id) : undefined;
      if (opts.done) await until(`${name}: ${label} to show done`, async () => (opts.done!(await view()) ? true : undefined), 600_000, 100);
      else await view();
      const ms = Date.now() - at;
      const job = await following;
      rows.push({ flow, press: `${name}: ${label}`, ms, status: res.status, ...(job && { job }), ...(opts.note && { note: opts.note }) });
      return res;
    }

    // A press the page answers with reads only (Walk through setup again): the reads it makes, timed together.
    async function look(flow: string, label: string, paths: string[]): Promise<Answer[]> {
      const at = Date.now();
      const answers = await Promise.all(paths.map((path) => call('GET', path)));
      rows.push({ flow, press: `${name}: ${label}`, ms: Date.now() - at, status: Math.max(...answers.map((a) => a.status)) });
      return answers;
    }

    return { name, port, call, view, press, look, log: () => log, tailscale: async () => (await call('GET', '/api/tailscale')).body };
  }

  before(async () => {
    const { stdout } = await run('bash', [`${SERVERS}up.sh`, 'jellyfin', 'arr', 'tailnet'], { timeout: 900_000, maxBuffer: 16 * 1024 * 1024 });
    stack = JSON.parse(stdout.trim().split('\n').at(-1)!);
    headscale = JSON.parse((await run('bash', [`${SERVERS}tailnet.sh`, 'install'], { timeout: 600_000 })).stdout.trim().split('\n').at(-1)!).headscale;
    const admin = await authenticate({ kind: 'jellyfin', url: stack.url }, stack.adminUser, stack.adminPassword);
    const res = await fetch(`${stack.url}/Library/VirtualFolders`, { headers: { 'X-Emby-Token': admin.token, Authorization: `MediaBrowser Client="test", Device="test", DeviceId="test", Version="1", Token="${admin.token}"` } });
    const movies = ((await res.json()) as { ItemId: string; Locations: string[] }[]).find((l) => l.ItemId === stack.libraries.find((x) => x.name === 'Movies')!.id)!;
    media = dirname(movies.Locations[0]!);
    mkdirSync(SCRATCH, { recursive: true });
    scratch = mkdtempSync(join(SCRATCH, 'presses-'));
    api = await startFakeTailscaleApi(backend);
    ports.push(await freePort(), await freePort(), await freePort());
  });

  after(async () => {
    for (const p of procs) p.kill('SIGTERM');
    await Promise.all(procs.map((p) => (p.exitCode === null ? new Promise((resolve) => p.once('exit', resolve)) : undefined)));
    await Promise.all(fakes.map((f) => f.close()));
    await api?.close();
    if (media) rmSync(join(media, 'mediapeer'), { recursive: true, force: true });
    await run('bash', [`${SERVERS}down.sh`, 'jellyfin'], { timeout: 120_000 }).catch(() => undefined);
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  });

  test('the presses, from the first login to leaving a group', async (t) => {
    const fake = async (title: string, tmdb: string) => {
      const server = await startFakeMediaServer({ kind: 'jellyfin', libraries: [LIBS.movies], items: [rawMovie(LIBS.movies, title, 2001, { Tmdb: tmdb }, { bytes: Buffer.alloc(64 * 1024, Number(tmdb)) })] });
      fakes.push(server);
      return server;
    };
    const lib = (name: string) => stack.libraries.find((l) => l.name === name)!.id;
    const personal = (await run('bash', [`${SERVERS}tailnet.sh`, 'key', stack.tailnet.dir], { timeout: 30_000 })).stdout.trim();
    const [alex, sam, riley] = [
      await startServe('Alex', { MEDIAPEER_TAILSCALE_AUTHKEY: personal, MEDIAPEER_MEDIA_ROOT: media }),
      await startServe('Sam', { MEDIAPEER_TAILSCALE_AUTHKEY: personal }),
      await startServe('Riley'),
    ];
    const credentials = { user: 'alex', password: 'a long page password' };

    // Setup, on the real Jellyfin, as the wizard walks it.
    await alex.press('setup', 'Save and log in', '/api/auth/setup', credentials);
    await alex.press('setup', 'Log in', '/api/auth/login', credentials);
    await alex.press('setup', 'Find my server', '/api/setup/find');
    const serverLogin = { kind: 'jellyfin', url: stack.url, adminUser: stack.adminUser, adminPassword: stack.adminPassword };
    await alex.press('setup', 'Sign in to the media server', '/api/setup/libraries', serverLogin);
    const linked = await alex.press('setup', 'Connect (libraries picked)', '/api/setup/server', { ...serverLogin, sharedLibraryIds: [lib('Movies'), lib('Shows')] });
    assert.equal(linked.status, 200, JSON.stringify(linked.body));
    await alex.press('setup', 'Check again (folders)', '/api/folders/check');
    await alex.press('setup', 'Find Radarr', '/api/arr/find', { which: 'radarr' });
    await alex.press('setup', 'Connect Radarr', '/api/arr/connect', { which: 'radarr', url: stack.radarr.url, key: stack.radarr.apiKey });
    for (const [who, title, tmdb] of [[sam, 'Only Sam', '21'], [riley, 'Only Riley', '31']] as const) {
      const server = await fake(title, tmdb);
      await who.call('POST', '/api/auth/setup', credentials);
      const res = await who.call('POST', '/api/setup/server', { kind: 'jellyfin', url: server.url, adminUser: server.admin.name, adminPassword: server.admin.password, sharedLibraryIds: [LIBS.movies.itemId] });
      assert.equal(res.status, 200, JSON.stringify(res.body));
    }

    // Beta 8 pairing: each in their own tailnet, one code.
    await until('Alex and Sam in Tailscale', async () => ((await alex.tailscale()).state === 'running' && (await sam.tailscale()).state === 'running' ? true : undefined));
    const code = (await alex.press('pair', 'Make a code', '/api/pair/code')).body.code;
    // Connect answers at once; reaching Alex is the pair job. A link that failed is pressed again, as a person would.
    let tries = 0;
    await until('Sam to connect', async () => {
      tries++;
      await sam.press('pair', 'Connect (code typed)', '/api/pair/redeem', { code }, { later: 'pair', note: `try ${tries}` });
      return (await sam.view()).friends.length === 1 ? true : undefined;
    }, 120_000, 1000);
    await until('Alex to read Sam', async () => ((await alex.view()).friends[0]?.online === true ? true : (await alex.call('POST', '/api/sync'), undefined)), 120_000, 1000);

    // Setup's last steps: Add, then Continue while it runs; Sync now.
    const add = await alex.press('add', 'Add the titles', '/api/write-mode', { movieLibraryId: lib('Movies'), tvLibraryId: lib('Shows') }, { later: 'add' });
    assert.equal(add.status, 202, JSON.stringify(add.body));
    await alex.press('add', 'Continue (keep settings)', '/api/settings', { save: { mode: 'save', enabled: true } });
    await alex.press('add', 'Sync now', '/api/sync', {}, { later: 'sync' });
    await alex.press('quality', 'Share anyway', '/api/quality/share', { key: 'movie:tmdb:603', anyway: true });
    await alex.press('quality', 'Hide again', '/api/quality/share', { key: 'movie:tmdb:603', anyway: false });

    // The TRaSH minimum against a real Radarr 7: every press, then Radarr as it was, byte for byte.
    const radarrGet = async (path: string) => (await fetch(`${stack.radarr.url}${path}`, { headers: { 'X-Api-Key': stack.radarr.apiKey } })).json();
    const radarrBefore = { profiles: await radarrGet('/api/v3/qualityprofile'), formats: await radarrGet('/api/v3/customformat') };
    const trashOf = async () => (await alex.view()).quality.trash;
    await alex.press('quality', 'TRaSH: Check now', '/api/trash/check', {}, { later: 'trash' });
    assert.ok((await trashOf()).check.gaps.length > 0, 'a fresh Radarr does not meet the TRaSH minimum');
    await alex.press('quality', 'TRaSH: Fix it', '/api/trash/apply', { shown: shownOf((await trashOf()).check) }, { later: 'trash' });
    const applied = await trashOf();
    assert.deepEqual(applied.check.gaps.filter((g: any) => g.which === 'radarr'), [], JSON.stringify(applied.check));
    assert.ok(applied.changed.length > 0);
    const [first] = applied.changed[0].split(':').slice(1).map(Number);
    await alex.press('quality', 'TRaSH: Undo one profile', '/api/trash/undo', { which: 'radarr', id: first }, { later: 'trash' });
    await alex.press('quality', 'TRaSH: Remove everything MediaPeer added', '/api/trash/remove-all', {}, { later: 'trash' });
    assert.deepEqual({ profiles: await radarrGet('/api/v3/qualityprofile'), formats: await radarrGet('/api/v3/customformat') }, radarrBefore, 'Radarr is as it was');

    // A group: with Radarr short of the TRaSH minimum, Alex can't start one until Fix it. Then Alex starts it, Sam
    // takes the offer, Riley joins by invite, then leaves.
    const refused = await alex.call('POST', '/api/group/start', { token: api.apiToken });
    assert.deepEqual([refused.status, refused.body.error], [409, 'Finish the Quality check first: open the Quality tab and press Fix it, then join.']);
    await alex.press('quality', 'TRaSH: Fix it (before the group)', '/api/trash/apply', { shown: shownOf((await trashOf()).check) }, { later: 'trash' });
    const inGroup = (v: any) => v.group !== null;
    // The start page checks the token as it is pasted (no press): a bad one, a Tailscale that does not answer, the good one.
    const email = 'alexs.mediapeer.group@example.com';
    api.owner = email;
    const bad = await alex.press('group', 'Token check (a bad token)', '/api/group/check', { token: 'tskey-api-wrong-000', email });
    assert.match(`${bad.status} ${bad.body.error}`, /^502 Tailscale did not take that access token/);
    api.delayMs = 8_000;
    const stuck = await alex.press('group', 'Token check (Tailscale not answering)', '/api/group/check', { token: api.apiToken, email });
    api.delayMs = 0;
    assert.match(`${stuck.status} ${stuck.body.error}`, /^502 Tailscale did not answer in time/);
    const good = await alex.press('group', 'Token check (the good token)', '/api/group/check', { token: api.apiToken, email });
    assert.deepEqual([good.status, good.body], [200, { login: email }]);
    await alex.press('group', 'Start the group', '/api/group/start', { token: api.apiToken, email, password: 'only-on-admin-boxes' }, { later: 'group', done: inGroup });
    const offer = await until("Sam's offer", async () => (await sam.view()).groupOffers[0]);
    await sam.press('group', 'Join the group (offer)', '/api/group/join', { from: offer.from, consent: true }, { later: 'group', done: inGroup });
    const invite = (await alex.press('group', 'Invite someone', '/api/group/invite')).body.code;
    await riley.press('group', 'Next (invite code)', '/api/group/preview', { code: invite });
    await riley.press('group', 'Join the group (invite)', '/api/group/join', { code: invite, consent: true }, { later: 'group', done: inGroup });
    await riley.press('group', 'Sync now (in the group)', '/api/sync', {}, { later: 'sync' });
    await riley.press('group', 'Leave the group', '/api/group/leave', {}, { later: 'group', done: (v) => v.group === null });

    // Walk through setup again (Settings, or #setup): the page reads the view and the libraries, and changes nothing.
    // Its beta box's Undo the Quality fix is Remove everything MediaPeer added; Clear the saved group login asks
    // MediaPeer nothing (the login is on the page until Start the group).
    const [walked] = await alex.look('setup again', 'Walk through setup again', ['/api/view', '/api/libraries']);
    assert.equal(walked!.body.beta, true, 'a beta version offers the testing box');
    assert.ok(walked!.body.quality.trash.changed.length > 0, 'the Quality fix is there to undo');
    await alex.press('setup again', 'Undo the Quality fix', '/api/trash/remove-all', {}, { later: 'trash' });
    assert.deepEqual((await alex.view()).quality.trash.changed, []);

    // The table, then the rule.
    const table = ['| Flow | Press | Answered | HTTP | Job ran | Job still at most | Job steps |', '|---|---|---|---|---|---|---|'];
    for (const r of rows) {
      table.push(`| ${r.flow} | ${r.press}${r.note ? ` (${r.note})` : ''} | ${secs(r.ms)} | ${r.status} | ${r.job ? `${secs(r.job.ms)} ${r.job.state}` : ''} | ${r.job ? secs(r.job.stillMs) : ''} | ${r.job ? r.job.steps.join(' → ') : ''} |`);
    }
    for (const line of table) t.diagnostic(line);
    const slow = rows.filter((r) => r.ms > PRESS_MS).map((r) => `${r.press} answered in ${secs(r.ms)}`);
    const still = rows.filter((r) => r.job && r.job.stillMs > STILL_MS).map((r) => `${r.press}: its job's progress stood still for ${secs(r.job!.stillMs)}`);
    const unnamed = rows.filter((r) => r.job?.unnamed.length).map((r) => `${r.press}: the page showed no named step, or no time moving: ${r.job!.unnamed.join(', ')}`);
    const failed = rows.filter((r) => r.job && r.job.state !== 'done').map((r) => `${r.press}: its job ${r.job!.state} (${r.job!.error})`);
    assert.deepEqual([...slow, ...still, ...unnamed, ...failed], [], `${[alex, sam, riley].map((w) => `--- ${w.name}\n${w.log()}`).join('\n')}`);
  });
});
