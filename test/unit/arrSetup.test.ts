import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { format, promisify } from 'node:util';
import { seedArr } from '../../src/arr.ts';
import { arrCandidates } from '../../src/arrSetup.ts';
import { openStore } from '../../src/store.ts';
import { startFakeArr } from '../fakes/arr.ts';
import type { FakeArr } from '../fakes/arr.ts';
import { eventually, freePort, startMediaPeer } from '../fakes/mediaPeer.ts';
import type { Reply } from '../fakes/mediaPeer.ts';

// docs/reference.md, "Radarr and Sonarr": Radarr and Sonarr set up from the page.

const run = promisify(execFile);
const CLI = new URL('../../src/cli.ts', import.meta.url).pathname;

async function scenario(work: (t: { alex: Awaited<ReturnType<typeof startMediaPeer>>; radarr: FakeArr; sonarr: FakeArr; saves: string; dir: string }) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-arrsetup-'));
  const saves = join(dir, 'saves');
  mkdirSync(saves);
  const radarr = await startFakeArr('radarr', join(dir, 'movies'), {});
  const sonarr = await startFakeArr('sonarr', join(dir, 'shows'), {});
  const dead = `http://127.0.0.1:${await freePort()}`;
  const alex = await startMediaPeer('Alex', { saves: { root: saves, rootOnServer: '/data/saved' }, dir: join(dir, 'data'), arrFindUrls: { radarr: [dead, radarr.url], sonarr: [sonarr.url, dead] } });
  try {
    await work({ alex, radarr, sonarr, saves, dir });
  } finally {
    await alex.close();
    await radarr.close();
    await sonarr.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('find lists the addresses that answer /ping, among the usual ones and the media server host', async () => {
  await scenario(async ({ alex, radarr, sonarr }) => {
    assert.deepEqual((await alex.call('POST', '/api/arr/find', { which: 'radarr' })).body, { found: [radarr.url] });
    assert.deepEqual((await alex.call('POST', '/api/arr/find', { which: 'sonarr' })).body, { found: [sonarr.url] });
    assert.equal((await alex.call('POST', '/api/arr/find', { which: 'lidarr' })).status, 400);
  });
  assert.deepEqual(arrCandidates('radarr', 'http://nas.local:8096'), ['http://radarr:7878', 'http://localhost:7878', 'http://host.docker.internal:7878', 'http://nas.local:7878']);
  assert.deepEqual(arrCandidates('sonarr', undefined), ['http://sonarr:8989', 'http://localhost:8989', 'http://host.docker.internal:8989']);
});

test('connect with the right key saves the server, and the view shows it set up with its version; remove forgets it', async () => {
  await scenario(async ({ alex, radarr }) => {
    assert.deepEqual((await alex.call('GET', '/api/view')).body.arr, { radarr: { state: 'not-set-up' }, sonarr: { state: 'not-set-up' } });
    const res = await alex.call('POST', '/api/arr/connect', { which: 'radarr', url: `${radarr.url}/`, key: radarr.key });
    assert.deepEqual([res.status, res.body], [200, { ok: true, arr: { state: 'set-up', url: radarr.url, version: '7.0.3.10918' } }]);
    assert.deepEqual(alex.store.get('arr'), { radarr: { url: radarr.url, key: radarr.key, version: '7.0.3.10918' } });
    assert.deepEqual((await alex.call('GET', '/api/view')).body.arr, { radarr: { state: 'set-up', url: radarr.url, version: '7.0.3.10918' }, sonarr: { state: 'not-set-up' } });
    assert.deepEqual(radarr.writes(), [], 'connecting only reads');

    assert.deepEqual((await alex.call('POST', '/api/arr/remove', { which: 'radarr' })).body, { ok: true, arr: { state: 'not-set-up' } });
    assert.deepEqual(alex.store.get('arr'), {});
    assert.deepEqual((await alex.call('GET', '/api/view')).body.arr.radarr, { state: 'not-set-up' });
  });
});

test('a wrong key, the other app, an address where nothing answers and a saves folder it cannot see each say so plainly and save nothing', async () => {
  await scenario(async ({ alex, radarr, sonarr, saves, dir }) => {
    const connect = (body: object) => alex.call('POST', '/api/arr/connect', { which: 'radarr', ...body });
    const cases: [object, object][] = [
      [{ url: radarr.url, key: 'not-the-key' }, { ok: false, error: 'Radarr said the API key is wrong.' }],
      [{ url: sonarr.url, key: sonarr.key }, { ok: false, error: 'That address is Sonarr, not Radarr.' }],
      [{ url: `http://127.0.0.1:${await freePort()}`, key: radarr.key }, { ok: false, error: 'Nothing answered at that address.' }],
      [{ url: radarr.url, key: radarr.key, saveRootOnArr: '/no/such/saved' }, { ok: false, error: "Radarr can't see MediaPeer's saves folder at /no/such/saved.", needs: 'saveRootOnArr', path: '/no/such/saved' }],
    ];
    for (const [body, answer] of cases) {
      const res = await connect(body);
      assert.deepEqual([res.status, res.body], [400, answer], JSON.stringify(body));
    }
    rmSync(saves, { recursive: true });
    const own = (await connect({ url: radarr.url, key: radarr.key })).body;
    assert.deepEqual([own.needs, own.path], ['saveRootOnArr', saves], "MediaPeer's own saves path is checked when none is given, and given back for the form");
    assert.deepEqual(alex.store.get('arr'), {}, 'nothing saved');
    assert.equal((await connect({ url: 'radarr:7878', key: radarr.key })).status, 400, 'an address without http://');

    mkdirSync(join(dir, 'seen-by-radarr'));
    const fixed = await connect({ url: radarr.url, key: radarr.key, saveRootOnArr: join(dir, 'seen-by-radarr') });
    assert.equal(fixed.status, 200, 'the folder as Radarr sees it');
    assert.equal(alex.store.get('arr').saveRootOnArr, join(dir, 'seen-by-radarr'));
  });
});

test('API keys never reach the view, an answer, a header or the log', async () => {
  const lines: string[] = [];
  const saved = [console.log, console.error, console.warn];
  for (const name of ['log', 'error', 'warn'] as const) console[name] = (...args: unknown[]) => void lines.push(format(...args));
  try {
    await scenario(async ({ alex, radarr, sonarr }) => {
      const answers: string[] = [];
      const keep = (res: Reply) => void answers.push(JSON.stringify(res.body), JSON.stringify([...res.headers]));
      keep(await alex.call('POST', '/api/arr/connect', { which: 'radarr', url: radarr.url, key: radarr.key }));
      keep(await alex.call('POST', '/api/arr/connect', { which: 'sonarr', url: radarr.url, key: radarr.key }));
      keep(await alex.call('POST', '/api/arr/connect', { which: 'sonarr', url: sonarr.url, key: sonarr.key, saveRootOnArr: '/no/such' }));
      keep(await alex.call('POST', '/api/arr/connect', { which: 'sonarr', url: sonarr.url, key: sonarr.key }));
      for (const path of ['/api/view', '/api/settings', '/api/library', '/api/saves', '/api/asks', '/api/auth']) keep(await alex.call('GET', path));
      keep(await alex.call('POST', '/api/sync'));
      assert.equal(alex.store.get('arr').sonarr?.key, sonarr.key, 'both were saved');
      const all = [...answers, ...lines].join('\n');
      for (const key of [radarr.key, sonarr.key]) assert.ok(!all.includes(key), 'an API key got out');
    });
  } finally {
    [console.log, console.error, console.warn] = saved;
  }
});

test('start-up settings fill in only a server the store lacks', async () => {
  const page = { url: 'http://sonarr:8989', key: 'from-the-page' };
  const env = { url: 'http://radarr:7878', key: 'from-env' };
  assert.deepEqual(seedArr({}, { radarr: env, saveRootOnArr: '/saved' }), { radarr: env, saveRootOnArr: '/saved' });
  assert.deepEqual(seedArr({ sonarr: page, saveRootOnArr: '/mine' }, { radarr: env, sonarr: { url: 'http://x', key: 'y' }, saveRootOnArr: '/saved' }), { radarr: env, sonarr: page, saveRootOnArr: '/mine' });

  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-arrseed-'));
  const store = openStore(dir);
  store.put({ arr: { sonarr: page } });
  store.close();
  const adminPort = await freePort();
  const server = spawn(process.execPath, [CLI, 'serve'], {
    env: {
      ...process.env,
      MEDIAPEER_DATA: dir,
      MEDIAPEER_BIND: '127.0.0.1',
      MEDIAPEER_PORT: String(await freePort()),
      MEDIAPEER_ADMIN_BIND: '127.0.0.1',
      MEDIAPEER_ADMIN_PORT: String(adminPort),
      MEDIAPEER_RADARR_URL: env.url,
      MEDIAPEER_RADARR_KEY: env.key,
      MEDIAPEER_SONARR_URL: 'http://other:8989',
      MEDIAPEER_SONARR_KEY: 'from-env-too',
    },
    stdio: 'ignore',
  });
  const exited = new Promise((resolve) => server.once('exit', resolve));
  try {
    const base = `http://127.0.0.1:${adminPort}`;
    await eventually(() => fetch(base).then(() => true, () => undefined), 10_000);
    const token = readFileSync(join(dir, 'admin-token'), 'utf8');
    const view = await (await fetch(`${base}/api/view`, { headers: { authorization: `Bearer ${token}` } })).json();
    assert.deepEqual(view.arr, { radarr: { state: 'set-up', url: env.url }, sonarr: { state: 'set-up', url: page.url } });
  } finally {
    server.kill('SIGTERM');
    await exited;
    rmSync(dir, { recursive: true, force: true });
  }
});
