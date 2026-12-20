// The TRaSH minimum against a real Radarr 7 and Sonarr 4 (test/servers/up.sh): the check, Fix it,
// Undo and Remove everything, with a format and scores the member set beforehand left as they were, and each app
// byte for byte as it was at the end.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { openStore } from '../../src/store.ts';
import { asArrFormat, BLOCK_SCORE, blockFor } from '../../src/trashMatch.ts';
import { applyTrash, checkTrash, removeAllTrash, searchedAt, trashTick, undoTrash } from '../../src/trashRun.ts';

const run = promisify(execFile);
const SERVERS = new URL('../servers/', import.meta.url).pathname;
const HARNESS = existsSync(`${SERVERS}up.sh`);
const SCRATCH = new URL('../../data/test-scratch/', import.meta.url).pathname;
type Arr = { url: string; apiKey: string };

describe('the TRaSH minimum with a real Radarr and Sonarr', { skip: HARNESS ? false : 'test/servers/up.sh is missing' }, () => {
  let stack: { radarr: Arr; sonarr: Arr };
  let dir: string;
  const arr = async (a: Arr, method: string, path: string, body?: unknown): Promise<any> => {
    const res = await fetch(a.url + path, { method, headers: { 'X-Api-Key': a.apiKey, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    assert.ok(res.ok, `${method} ${path}: ${res.status} ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : undefined;
  };
  const state = async (a: Arr) => ({ profiles: await arr(a, 'GET', '/api/v3/qualityprofile'), formats: await arr(a, 'GET', '/api/v3/customformat') });

  before(async () => {
    const { stdout } = await run('bash', [`${SERVERS}up.sh`, 'emby', 'arr'], { timeout: 900_000, maxBuffer: 16 * 1024 * 1024 });
    stack = JSON.parse(stdout.trim().split('\n').at(-1)!);
    mkdirSync(SCRATCH, { recursive: true });
    dir = mkdtempSync(join(SCRATCH, 'trash-'));
  });
  after(async () => {
    await run('bash', [`${SERVERS}down.sh`, 'emby'], { timeout: 120_000 }).catch(() => undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test('check, apply, Undo, Remove everything: own format and own scores untouched, each app as it was', async () => {
    // The member's own setup: a format of their own at +50 in the first profile, and TRaSH's x265 (HD), made by
    // Recyclarr say, allowed on purpose at +100 in Radarr's first profile.
    const r = stack.radarr;
    const mine = await arr(r, 'POST', '/api/v3/customformat', { name: 'My Group', includeCustomFormatWhenRenaming: false, specifications: [{ name: 'Mine', implementation: 'ReleaseGroupSpecification', negate: false, required: true, fields: [{ name: 'value', value: '^MINE$' }] }] });
    const x265 = await arr(r, 'POST', '/api/v3/customformat', asArrFormat(blockFor('radarr')[0]!.format));
    const [first] = await arr(r, 'GET', '/api/v3/qualityprofile');
    first.formatItems = first.formatItems.map((i: any) => (i.format === mine.id ? { ...i, score: 50 } : i.format === x265.id ? { ...i, score: 100 } : i));
    await arr(r, 'PUT', `/api/v3/qualityprofile/${first.id}`, first);
    const before = { radarr: await state(r), sonarr: await state(stack.sonarr) };

    const store = openStore(join(dir, 'data'));
    store.put({ arr: { radarr: { url: r.url, key: r.apiKey }, sonarr: { url: stack.sonarr.url, key: stack.sonarr.apiKey } } });
    const check = await checkTrash(store, () => undefined, { files: true });
    assert.deepEqual({ radarr: check.files?.radarr, sonarr: check.files?.sonarr }, { radarr: { movies: 0 }, sonarr: { episodes: 0, shows: 0 } });
    assert.deepEqual(check.apps.map((a) => [a.which, a.error]), [['radarr', undefined], ['sonarr', undefined]]);
    assert.ok(check.gaps.length > 0);
    assert.deepEqual(check.own.map((o) => [o.profileId, o.format, o.score]), [[first.id, 'x265 (HD)', 100]]);

    const steps: string[] = [];
    const after = await applyTrash(store, (p) => steps.push(p.step));
    assert.deepEqual(after.gaps, [], JSON.stringify(after.gaps));
    const now = await state(r);
    const p1 = now.profiles.find((p: any) => p.id === first.id);
    const score = (p: any, name: string) => p.formatItems.find((i: any) => i.name === name)?.score;
    assert.equal(score(p1, 'My Group'), 50);
    assert.equal(score(p1, 'x265 (HD)'), 100, 'Keep is the default for a score the member set');
    assert.equal(score(p1, 'LQ'), BLOCK_SCORE);
    for (const p of now.profiles) for (const b of blockFor('radarr')) if (!(p.id === first.id && b.format.name === 'x265 (HD)')) assert.equal(score(p, b.format.name), BLOCK_SCORE, `${p.name} ${b.format.name}`);
    assert.deepEqual(now.formats.find((f: any) => f.id === mine.id), before.radarr.formats.find((f: any) => f.id === mine.id), 'their own format is as it was');
    assert.equal(store.get('trash').created.radarr?.length, blockFor('radarr').length - 1, 'x265 (HD) was there: it is not made again');

    // Each app's own search for better copies, sent once, followed by its command status until it ends.
    assert.deepEqual(Object.keys(store.get('trash').searches ?? {}).sort(), ['radarr', 'sonarr']);
    for (let i = 0; i < 60 && !(store.get('trash').searches?.radarr?.endedAt && store.get('trash').searches?.sonarr?.endedAt); i++) {
      await trashTick(store);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    assert.equal(store.get('trash').searches?.radarr?.status, 'completed', JSON.stringify(store.get('trash').searches));
    assert.equal(store.get('trash').searches?.sonarr?.status, 'completed');
    assert.ok(searchedAt(store).movie && searchedAt(store).episode);

    await undoTrash(store, 'radarr', first.id, () => undefined);
    const undone = (await state(r)).profiles.find((p: any) => p.id === first.id);
    assert.deepEqual({ ...undone, formatItems: undone.formatItems.filter((i: any) => before.radarr.profiles[0].formatItems.some((b: any) => b.format === i.format)) }, before.radarr.profiles.find((p: any) => p.id === first.id), 'Undo: the profile as it was, with the formats MediaPeer made at 0 until they go');

    await removeAllTrash(store);
    assert.deepEqual({ radarr: await state(r), sonarr: await state(stack.sonarr) }, before, 'Radarr and Sonarr as they were, byte for byte');
    store.close();
  });
});
