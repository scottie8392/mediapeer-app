import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Job } from '../../src/jobs.ts';
import { friendEpisode, friendMovie, FRIEND_TOKEN, startFakeFriend } from '../fakes/friend.ts';
import { startMediaPeer } from '../fakes/mediaPeer.ts';
import { LIBS, startFakeMediaServer } from '../fakes/mediaServer.ts';

// Long work as jobs (jobs.ts): with "Prefer: respond-async" the call answers 202 at once, GET /api/view says where
// the work is, and asking again while it runs joins it.

const ASYNC = { prefer: 'respond-async' };
const TITLES = 1200;
const HOOK = { movieLibraryId: LIBS.movies.itemId, tvLibraryId: LIBS.shows.itemId };

async function scenario(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-jobs-'));
  const movies = Array.from({ length: 200 }, (_, i) => ({ item: friendMovie(`Movie ${i}`, 1990 + (i % 30), String(1000 + i)) }));
  const episodes = Array.from({ length: TITLES - 200 }, (_, i) => ({ item: friendEpisode(`Show ${Math.floor(i / 50)}`, 2000, String(5000 + Math.floor(i / 50)), 1 + Math.floor((i % 50) / 10), 1 + (i % 10)) }));
  const friend = await startFakeFriend([...movies, ...episodes]);
  const own = await startFakeMediaServer({ kind: 'emby', libraries: [LIBS.movies, LIBS.shows, { name: 'Kids Movies', itemId: 'kids', guid: 'kids-guid', collectionType: 'movies' }], items: [] });
  const root = join(dir, 'pointers');
  const alex = await startMediaPeer('Alex', { pointers: { root, rootOnServer: '/data/mediapeer' }, dir: join(dir, 'data') });
  t.after(async () => {
    await alex.close();
    await own.close();
    await friend.close();
    rmSync(dir, { recursive: true, force: true });
  });
  assert.equal((await alex.call('POST', '/api/setup/server', { kind: 'emby', url: own.url, adminUser: own.admin.name, adminPassword: own.admin.password, sharedLibraryIds: [LIBS.movies.itemId] })).status, 200);
  alex.store.put({ pairing: { state: 'paired', peer: { name: 'Sam', url: friend.url, outboundToken: FRIEND_TOKEN, inboundTokenHash: '00' } } });
  assert.equal((await alex.call('POST', '/api/sync')).status, 200);
  const pointers = () => readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((p) => p.endsWith('.strm')).length;
  // Each view while the job runs, until it ends.
  const follow = async (kind: Job['kind']) => {
    const seen: Job[] = [];
    for (let i = 0; i < 2000; i++) {
      const { jobs } = (await alex.call('GET', '/api/view')).body;
      if (jobs[kind]) seen.push(jobs[kind]);
      if (jobs[kind]?.state !== 'running') return seen;
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    throw new Error(`the ${kind} job did not end`);
  };
  return { alex, own, pointers, follow };
}

test('Add answers at once, the view counts the pointers written, and a second press joins the same job', async (t) => {
  const { alex, own, pointers, follow } = await scenario(t);
  const first = await alex.call('POST', '/api/write-mode', HOOK, ASYNC);
  assert.equal(first.status, 202);
  assert.equal(first.headers.get('preference-applied'), 'respond-async');
  assert.equal(first.body.job.kind, 'add');
  assert.equal(first.body.job.state, 'running');
  const again = await alex.call('POST', '/api/write-mode', HOOK, ASYNC);
  assert.equal(again.body.job.id, first.body.job.id, 'the same job');

  const seen = await follow('add');
  const last = seen.at(-1)!;
  assert.equal(last.state, 'done');
  assert.ok(last.endedAt);
  const writing = seen.filter((j) => j.progress.step === 'writing');
  assert.ok(writing.length > 0, `the view said it was writing (steps seen: ${[...new Set(seen.map((j) => j.progress.step))].join(', ')})`);
  assert.ok(writing.every((j) => j.progress.total === TITLES && j.progress.done! <= TITLES));
  assert.ok(writing.some((j) => j.progress.done! > 0 && j.progress.done! < TITLES), 'part-way counts');
  assert.equal(pointers(), TITLES, 'written once');
  const added = own.requests.filter((r) => r.method === 'POST' && r.path === '/Library/VirtualFolders/Paths');
  assert.equal(added.length, 2, 'the folders were added once: Movies and TV');
  assert.equal((await alex.call('GET', '/api/view')).body.titles.writing, true);
});

test('without Prefer, Add still answers when the work is done, with the sync', async (t) => {
  const { alex, pointers } = await scenario(t);
  const res = await alex.call('POST', '/api/write-mode', HOOK);
  assert.equal(res.status, 200);
  assert.equal(res.body.sync.pointers.written, TITLES);
  assert.equal(pointers(), TITLES);
  assert.equal((await alex.call('GET', '/api/view')).body.jobs.add.state, 'done');
});

test('Take titles out and Move run as jobs too: removing counts down the pointers, and Move asks for a scan', async (t) => {
  const { alex, own, pointers, follow } = await scenario(t);
  assert.equal((await alex.call('POST', '/api/write-mode', HOOK)).status, 200);

  assert.equal((await alex.call('POST', '/api/titles/move', { movieLibraryId: 'kids', tvLibraryId: LIBS.shows.itemId }, ASYNC)).status, 202);
  const moved = await follow('move');
  assert.equal(moved.at(-1)!.state, 'done');
  assert.equal((await alex.call('GET', '/api/view')).body.titles.movieLibraryId, 'kids');
  assert.ok(own.requests.some((r) => r.method === 'POST' && r.path === '/Items/kids/Refresh'), 'the new library was scanned');

  assert.equal((await alex.call('POST', '/api/unhook', {}, ASYNC)).status, 202);
  const out = await follow('unhook');
  assert.equal(out.at(-1)!.state, 'done');
  const removing = out.filter((j) => j.progress.step === 'removing');
  assert.ok(removing.length > 0 && removing.every((j) => j.progress.total === TITLES));
  assert.equal(pointers(), 0);
});

test('a job that fails says why in the view; Sync now is a job the page can follow', async (t) => {
  const { alex, own, follow } = await scenario(t);
  const before = (await alex.call('GET', '/api/view')).body.lastSync.at;
  assert.equal((await alex.call('POST', '/api/sync', {}, ASYNC)).status, 202);
  const synced = await follow('sync');
  assert.equal(synced.at(-1)!.state, 'done');
  assert.ok((await alex.call('GET', '/api/view')).body.lastSync.at > before, 'a new sync ran');

  await own.close();
  assert.equal((await alex.call('POST', '/api/write-mode', HOOK, ASYNC)).status, 202);
  const failed = (await follow('add')).at(-1)!;
  assert.equal(failed.state, 'failed');
  assert.match(failed.error!, /emby|reach|fetch|connect/i);
});
