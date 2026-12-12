import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { freePort, startMediaPeer } from '../fakes/mediaPeer.ts';

// docs/reference.md, "Radarr and Sonarr", against a real Radarr 7.0.3 and Sonarr 4.0.20 (test/servers/up.sh emby arr).

const run = promisify(execFile);
const SERVERS = new URL('../servers/', import.meta.url).pathname;
const HARNESS = existsSync(`${SERVERS}up.sh`);
const SCRATCH = process.env.MEDIAPEER_STEP3_SCRATCH ?? '/mnt/cachessd/projects/.mediapeer-step3-scratch';

type Arr = { url: string; apiKey: string; rootFolder: string };

describe('Radarr and Sonarr set up from the page, against the real apps', { skip: HARNESS ? false : 'test/servers/up.sh is missing' }, () => {
  let radarr: Arr;
  let sonarr: Arr;
  let scratch: string;
  let alex: Awaited<ReturnType<typeof startMediaPeer>>;

  before(async () => {
    const { stdout } = await run('bash', [`${SERVERS}up.sh`, 'emby', 'arr'], { timeout: 900_000, maxBuffer: 16 * 1024 * 1024 });
    ({ radarr, sonarr } = JSON.parse(stdout.trim().split('\n').at(-1)!));
    mkdirSync(SCRATCH, { recursive: true });
    scratch = mkdtempSync(join(SCRATCH, 'arr-setup-'));
    mkdirSync(join(scratch, 'saved'));
    // MediaPeer's own saves path is one Radarr and Sonarr cannot see, as when they run in other containers.
    const dead = `http://127.0.0.1:${await freePort()}`;
    alex = await startMediaPeer('Alex', { saves: { root: join(scratch, 'not-there'), rootOnServer: '/data/saved' }, arrFindUrls: { radarr: [dead, radarr.url, sonarr.url], sonarr: [sonarr.url, dead] } });
  });

  after(async () => {
    await alex?.close();
    await run('bash', [`${SERVERS}down.sh`, 'emby'], { timeout: 120_000 });
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  });

  const connect = (which: string, body: object) => alex.call('POST', '/api/arr/connect', { which, ...body });

  test('find: /ping answers with no key, so both apps show up at their addresses, and a dead address does not', async () => {
    assert.deepEqual((await alex.call('POST', '/api/arr/find', { which: 'radarr' })).body, { found: [radarr.url, sonarr.url] }, '/ping cannot tell the apps apart; connect does');
    assert.deepEqual((await alex.call('POST', '/api/arr/find', { which: 'sonarr' })).body, { found: [sonarr.url] });
  });

  test('a wrong key, Sonarr given as Radarr, and a saves folder Radarr cannot see each give the plain error and save nothing', async () => {
    const cases: [string, object, object][] = [
      ['radarr', { url: radarr.url, key: 'f'.repeat(32) }, { ok: false, error: 'Radarr said the API key is wrong.' }],
      ['sonarr', { url: sonarr.url, key: radarr.apiKey }, { ok: false, error: 'Sonarr said the API key is wrong.' }],
      ['radarr', { url: sonarr.url, key: sonarr.apiKey }, { ok: false, error: 'That address is Sonarr, not Radarr.' }],
      ['sonarr', { url: radarr.url, key: radarr.apiKey }, { ok: false, error: 'That address is Radarr, not Sonarr.' }],
      ['radarr', { url: radarr.url, key: radarr.apiKey }, { ok: false, error: `Radarr can't see MediaPeer's saves folder at ${join(scratch, 'not-there')}.`, needs: 'saveRootOnArr', path: join(scratch, 'not-there') }],
      ['sonarr', { url: sonarr.url, key: sonarr.apiKey, saveRootOnArr: '/no/such/saved' }, { ok: false, error: "Sonarr can't see MediaPeer's saves folder at /no/such/saved.", needs: 'saveRootOnArr', path: '/no/such/saved' }],
    ];
    for (const [which, body, answer] of cases) {
      const res = await connect(which, body);
      assert.deepEqual([res.status, res.body], [400, answer], `${which} ${JSON.stringify(body)}`);
    }
    assert.deepEqual(alex.store.get('arr'), {}, 'nothing saved');
  });

  test('the right key with the saves folder as each app sees it saves both; the view shows them set up with their versions and no key; remove forgets one', async () => {
    const saved = join(scratch, 'saved');
    const r = await connect('radarr', { url: radarr.url, key: radarr.apiKey, saveRootOnArr: saved });
    assert.deepEqual([r.status, r.body], [200, { ok: true, arr: { state: 'set-up', url: radarr.url, version: '7.0.3.10918' } }]);
    const s = await connect('sonarr', { url: `${sonarr.url}/`, key: sonarr.apiKey });
    assert.deepEqual([s.status, s.body], [200, { ok: true, arr: { state: 'set-up', url: sonarr.url, version: '4.0.20.3014' } }], 'the saves folder Radarr was given is checked for Sonarr too');
    assert.deepEqual(alex.store.get('arr'), { radarr: { url: radarr.url, key: radarr.apiKey, version: '7.0.3.10918' }, sonarr: { url: sonarr.url, key: sonarr.apiKey, version: '4.0.20.3014' }, saveRootOnArr: saved });
    const view = await alex.call('GET', '/api/view');
    assert.deepEqual(view.body.arr, { radarr: { state: 'set-up', url: radarr.url, version: '7.0.3.10918' }, sonarr: { state: 'set-up', url: sonarr.url, version: '4.0.20.3014' } });
    for (const key of [radarr.apiKey, sonarr.apiKey]) assert.ok(!JSON.stringify(view.body).includes(key), 'no API key in the view');

    assert.deepEqual((await alex.call('POST', '/api/arr/remove', { which: 'sonarr' })).body, { ok: true, arr: { state: 'not-set-up' } });
    assert.deepEqual(Object.keys(alex.store.get('arr')).sort(), ['radarr', 'saveRootOnArr']);
  });
});
