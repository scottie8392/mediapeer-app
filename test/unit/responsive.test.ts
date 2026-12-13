import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { friendEpisode, friendMovie, FRIEND_TOKEN, startFakeFriend } from '../fakes/friend.ts';
import { startMediaPeer } from '../fakes/mediaPeer.ts';
import { LIBS, startFakeMediaServer } from '../fakes/mediaServer.ts';

// MediaPeer keeps answering while it writes thousands of pointers: the page, the admin API, the peer listener and
// /play share one event loop with the writing, so a write that held it would freeze them all.

// A round of calls every 20 ms, about as often as the page and a player call together, timed from the caller's side.
const PROBER = `
const { parentPort, workerData } = require('node:worker_threads');
const slowest = { admin: 0, peer: 0 };
let probes = 0, failed = 0, stop = false;
parentPort.on('message', () => (stop = true));
const timed = async (which, url, headers, status) => {
  const start = performance.now();
  const res = await fetch(url, { headers });
  await res.arrayBuffer();
  if (res.status !== status) failed++;
  slowest[which] = Math.max(slowest[which], performance.now() - start);
};
(async () => {
  parentPort.postMessage('ready');
  while (!stop) {
    await timed('admin', workerData.admin, { authorization: 'Bearer ' + workerData.token }, 200);
    await timed('peer', workerData.peer, {}, 401);
    probes++;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  parentPort.postMessage({ probes, slowest, failed });
})();
`;

const TITLES = 2400;
const LIMIT_MS = 200;

test(`the admin API and the peer listener each answer within ${LIMIT_MS} ms while ${TITLES} pointers are written`, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-responsive-'));
  const movies = Array.from({ length: 400 }, (_, i) => ({ item: friendMovie(`Movie ${i}`, 1990 + (i % 30), String(1000 + i)) }));
  const episodes = Array.from({ length: TITLES - 400 }, (_, i) => ({ item: friendEpisode(`Show ${Math.floor(i / 50)}`, 2000, String(5000 + Math.floor(i / 50)), 1 + Math.floor((i % 50) / 10), 1 + (i % 10)) }));
  const friend = await startFakeFriend([...movies, ...episodes]);
  const own = await startFakeMediaServer({ kind: 'emby', libraries: [LIBS.movies, LIBS.shows], items: [] });
  const root = join(dir, 'pointers');
  const alex = await startMediaPeer('Alex', { pointers: { root, rootOnServer: '/data/mediapeer' }, dir: join(dir, 'data') });
  try {
    assert.equal((await alex.call('POST', '/api/setup/server', { kind: 'emby', url: own.url, adminUser: own.admin.name, adminPassword: own.admin.password, sharedLibraryIds: [LIBS.movies.itemId] })).status, 200);
    alex.store.put({ pairing: { state: 'paired', peer: { name: 'Sam', url: friend.url, outboundToken: FRIEND_TOKEN, inboundTokenHash: '00' } } });
    assert.equal((await alex.call('POST', '/api/sync')).status, 200, "a first sync reads Sam's library");

    // The calls come from another thread, with its own event loop, as the page and a player would from outside.
    const prober = new Worker(PROBER, { eval: true, workerData: { admin: `${alex.adminUrl}/api/view`, token: alex.cliToken, peer: `${alex.url}/api/peer/catalog` } });
    await once(prober, 'message');
    const started = performance.now();
    const added = alex.call('POST', '/api/write-mode', { movieLibraryId: LIBS.movies.itemId, tvLibraryId: LIBS.shows.itemId });
    const answered = await added;
    const tookMs = performance.now() - started;
    prober.postMessage('stop');
    const [{ probes, slowest, failed }] = (await once(prober, 'message')) as [{ probes: number; slowest: { admin: number; peer: number }; failed: number }];
    await prober.terminate();
    assert.equal(answered.status, 200);
    assert.equal(answered.body.sync.pointers.written, TITLES, 'every pointer was written meanwhile');
    assert.equal(failed, 0, 'every call was answered as expected');
    assert.equal(readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((p) => p.endsWith('.strm')).length, TITLES);
    assert.ok(slowest.admin < LIMIT_MS && slowest.peer < LIMIT_MS, `slowest answer: admin ${Math.round(slowest.admin)} ms, peer ${Math.round(slowest.peer)} ms, over ${probes} rounds in ${Math.round(tookMs)} ms`);
    assert.ok(probes >= 5, `the writing took ${Math.round(tookMs)} ms, long enough for ${probes} rounds of calls`);
  } finally {
    await alex.close();
    await own.close();
    await friend.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
