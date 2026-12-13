import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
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
    // MediaPeer's saves folder, named outright; Radarr and Sonarr on this box see it where MediaPeer does.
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

  test('a wrong key, Sonarr given as Radarr, and a typed saves folder the app cannot see each give the plain error and save nothing', async () => {
    const cases: [string, object, object][] = [
      ['radarr', { url: radarr.url, key: 'f'.repeat(32) }, { ok: false, error: 'Radarr said the API key is wrong.' }],
      ['sonarr', { url: sonarr.url, key: radarr.apiKey }, { ok: false, error: 'Sonarr said the API key is wrong.' }],
      ['radarr', { url: sonarr.url, key: sonarr.apiKey }, { ok: false, error: 'That address is Sonarr, not Radarr.' }],
      ['sonarr', { url: radarr.url, key: radarr.apiKey }, { ok: false, error: 'That address is Radarr, not Sonarr.' }],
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
    const own = join(scratch, 'not-there');
    const r = await connect('radarr', { url: radarr.url, key: radarr.apiKey, saveRootOnArr: saved });
    assert.deepEqual([r.status, r.body], [200, { ok: true, arr: { state: 'set-up', url: radarr.url, version: '7.0.3.10918', savesAt: saved } }], 'typed: checked as it is');
    const s = await connect('sonarr', { url: `${sonarr.url}/`, key: sonarr.apiKey });
    assert.deepEqual([s.status, s.body], [200, { ok: true, arr: { state: 'set-up', url: sonarr.url, version: '4.0.20.3014', savesAt: own } }], 'not typed: found, here where MediaPeer sees it; the path typed for Radarr is Radarr\'s');
    assert.deepEqual(alex.store.get('arr'), { radarr: { url: radarr.url, key: radarr.apiKey, version: '7.0.3.10918', savesAt: saved }, sonarr: { url: sonarr.url, key: sonarr.apiKey, version: '4.0.20.3014', savesAt: own } });
    const view = await alex.call('GET', '/api/view');
    assert.deepEqual(view.body.arr, { radarr: { state: 'set-up', url: radarr.url, version: '7.0.3.10918', savesAt: saved }, sonarr: { state: 'set-up', url: sonarr.url, version: '4.0.20.3014', savesAt: own } });
    for (const key of [radarr.apiKey, sonarr.apiKey]) assert.ok(!JSON.stringify(view.body).includes(key), 'no API key in the view');

    assert.deepEqual((await alex.call('POST', '/api/arr/remove', { which: 'sonarr' })).body, { ok: true, arr: { state: 'not-set-up' } });
    assert.deepEqual(Object.keys(alex.store.get('arr')).sort(), ['radarr']);
  });

  test("with a media share, MediaPeer finds where each app sees its folder with GET calls only: the root folders, then one listing under the folder above them", async () => {
    // As on Unraid: the apps' root folders are in the media share, so its folder is next to them.
    const media = dirname(radarr.rootFolder);
    assert.equal(dirname(sonarr.rootFolder), media);
    const made = !existsSync(join(media, 'mediapeer'));
    const sam = await startMediaPeer('Sam', { mediaRoot: media });
    try {
      sam.store.put({ folders: { state: 'found', rootOnServer: '/data' } });
      for (const [which, app, version] of [['radarr', radarr, '7.0.3.10918'], ['sonarr', sonarr, '4.0.20.3014']] as const) {
        const res = await sam.call('POST', '/api/arr/connect', { which, url: app.url, key: app.apiKey });
        assert.deepEqual([res.status, res.body], [200, { ok: true, arr: { state: 'set-up', url: app.url, version, savesAt: join(media, 'mediapeer', 'saved') } }], which);
      }
      assert.deepEqual(readdirSync(join(media, 'mediapeer')).filter((f) => f.startsWith('check-')), [], 'the check files are gone');
    } finally {
      await sam.close();
      if (made) rmSync(join(media, 'mediapeer'), { recursive: true, force: true });
    }
  });
});
