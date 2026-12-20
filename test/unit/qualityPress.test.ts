// Each Quality press answers at once (docs/quality-plan.md, safety rule 6): Keep or Block while other work holds
// the lane, and Start a group with no check stored yet.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { asArrFormat, blockFor, shownOf } from '../../src/trashMatch.ts';
import { profile, startFakeArr } from '../fakes/arr.ts';
import { eventually, startMediaPeer } from '../fakes/mediaPeer.ts';

const ASYNC = { prefer: 'respond-async' };
const TRASH = blockFor('radarr').map((b, i) => ({ id: 501 + i, ...asArrFormat(b.format) }));
// A Radarr short of the minimum (x265 (HD) not set), BR-DISK at -500 on purpose: a score of the member's own.
const PROFILES = [profile(4, 'HD-1080p', { minFormatScore: -1500, formatItems: TRASH.map((f) => ({ format: f.id, name: f.name, score: f.name === 'x265 (HD)' ? 0 : f.name === 'BR-DISK' ? -500 : -10000 })) })];

test('13: Keep or Block answers at once while Fix it holds the lane; the choice is stored and checked after it', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-press-'));
  const radarr = await startFakeArr('radarr', join(dir, 'r'), {}, {}, { profiles: PROFILES, formats: TRASH });
  const alex = await startMediaPeer('Alex', { arr: { radarr: { url: radarr.url, key: radarr.key } } });
  t.after(async () => {
    await alex.close();
    await radarr.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const view = async () => (await alex.call('GET', '/api/view')).body;
  await alex.call('POST', '/api/trash/check', {});
  const check = (await view()).quality.trash.check;
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let putting = false;
  radarr.intercept = ({ method }) => (method === 'PUT' ? ((putting = true), held) : undefined);
  assert.equal((await alex.call('POST', '/api/trash/apply', { shown: shownOf(check) }, ASYNC)).status, 202);
  await eventually(async () => putting || undefined);
  const key = check.own[0].key;
  const started = Date.now();
  const pressed = await alex.call('POST', '/api/trash/own', { key, block: true }, ASYNC);
  assert.equal(pressed.status, 202);
  assert.ok(Date.now() - started < 5_000, 'answered at once, not after Fix it');
  release();
  await eventually(async () => ((await view()).jobs.trash?.state === 'done' && (await view()).quality.trash.check.own[0].block) || undefined);
  assert.deepEqual((await view()).quality.trash.check.gaps.map((g: any) => g.key), [key], 'checked after Fix it: the Block it chose is the one change left');
});

test('13: Start a group with nothing checked yet answers at once, and the check starts for the Quality tab to follow', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-press-'));
  const radarr = await startFakeArr('radarr', join(dir, 'r'), {}, {}, { profiles: PROFILES, formats: TRASH });
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  radarr.intercept = ({ path }) => (path === '/api/v3/qualityprofile' ? held : undefined);
  const alex = await startMediaPeer('Alex', { arr: { radarr: { url: radarr.url, key: radarr.key } } });
  t.after(async () => {
    release();
    await alex.close();
    await radarr.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const started = Date.now();
  const refused = await alex.call('POST', '/api/group/start', { token: 'tskey-api-unused-000' });
  assert.ok(Date.now() - started < 5_000);
  assert.deepEqual([refused.status, refused.body.error], [409, 'MediaPeer is checking your Radarr and Sonarr for the Quality check first. Open the Quality tab to follow it, then join.']);
  assert.equal((await alex.call('GET', '/api/view')).body.jobs.trash?.state, 'running');
  release();
  await eventually(async () => (await alex.call('GET', '/api/view')).body.quality.trash.check ?? undefined);
  const again = await alex.call('POST', '/api/group/start', { token: 'tskey-api-unused-000' });
  assert.deepEqual([again.status, again.body.error], [409, 'Finish the Quality check first: open the Quality tab and press Fix it, then join.']);
});
