import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ServerKind } from '../../src/domain.ts';
import { authenticate } from '../../src/mediaserver.ts';
import { sha256 } from '../../src/pairing.ts';
import { careChanged } from '../../src/loop.ts';
import { startMediaPeer } from '../fakes/mediaPeer.ts';
import { friendMovie, FRIEND_TOKEN, keyOf, startFakeFriend } from '../fakes/friend.ts';

// The quick check on real Emby and Jellyfin (docs/step4-screens.md, round 5):
// a heart starts its copy within one quick check; an un-heart puts the pointer back and removes the copy within two;
// the friend dropping the title between the decision and the removal keeps the copy for good. The friend's catalog
// is read only by full syncs. MEDIAPEER_TEST_QUICK_SECONDS sets the quick check's interval (default 10; the product
// default is 60).

const run = promisify(execFile);
const SERVERS = new URL('../servers/', import.meta.url).pathname;
const HARNESS = existsSync(`${SERVERS}up.sh`);
const SCRATCH = process.env.MEDIAPEER_STEP3_SCRATCH ?? '/mnt/cachessd/projects/.mediapeer-step3-scratch';
const CACHE = process.env.MEDIAPEER_TEST_CACHE ?? '/mnt/cachessd/projects/.mediapeer-test-cache';
const QUICK_MS = Number(process.env.MEDIAPEER_TEST_QUICK_SECONDS ?? 10) * 1000;
const PEER_TOKEN = 'p'.repeat(43);

type Harness = { kind: ServerKind; url: string; adminUser: string; adminPassword: string; libraries: { name: string; id: string }[] };
type RawItem = { Id: string; Name: string; Type: string; Path?: string };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

for (const kind of ['emby', 'jellyfin'] as ServerKind[]) {
  describe(`${kind} test server: hearts and un-hearts acted on by the quick check`, { skip: HARNESS ? false : 'test/servers/up.sh is missing' }, () => {
    let server: Harness;
    let admin: { token: string; userId: string };
    let scratch: string;
    const lib = (name: string) => server.libraries.find((l) => l.name === name)!;
    const auth = (token: string) => ({ 'X-Emby-Token': token, Authorization: `MediaBrowser Client="test", Device="test", DeviceId="test", Version="1", Token="${token}"` });
    const send = async (method: string, path: string, body?: unknown): Promise<any> => {
      const res = await fetch(server.url + path, { method, headers: { ...auth(admin.token), 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
      assert.ok(res.ok, `${method} ${path}: ${res.status}`);
      return method === 'GET' ? res.json() : undefined;
    };
    const get = (path: string) => send('GET', path);
    const post = (path: string, body?: unknown) => send('POST', path, body);
    const items = async (): Promise<RawItem[]> => (await get('/Items?Recursive=true&IncludeItemTypes=Movie,Episode&Fields=Path')).Items;
    const scanIdle = async () => ((await get('/ScheduledTasks')) as { Key: string; State: string }[]).find((t) => t.Key === 'RefreshLibrary')?.State === 'Idle';
    // Polls every 250 ms; scanned: only while no library scan runs.
    const waitFor = async <T>(what: string, probe: () => Promise<T | undefined>, ms = 180_000, scanned = false): Promise<T> => {
      for (const end = Date.now() + ms; ; await sleep(250)) {
        const value = !scanned || (await scanIdle()) ? await probe() : undefined;
        if (value !== undefined) return value;
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      }
    };
    const heart = (itemId: string) => post(`/Users/${admin.userId}/FavoriteItems/${itemId}`);
    // Emby sets and clears a heart only with the FavoriteItems call.
    const unheart = (itemId: string) => (kind === 'emby' ? send('DELETE', `/Users/${admin.userId}/FavoriteItems/${itemId}`) : post(`/Users/${admin.userId}/Items/${itemId}/UserData`, { IsFavorite: false }));

    before(async () => {
      const { stdout } = await run('bash', [`${SERVERS}up.sh`, kind], { timeout: 600_000, maxBuffer: 16 * 1024 * 1024 });
      server = JSON.parse(stdout.trim().split('\n').at(-1)!);
      admin = await authenticate(server, server.adminUser, server.adminPassword);
      mkdirSync(SCRATCH, { recursive: true });
      scratch = mkdtempSync(join(SCRATCH, `${kind}-quick-`));
    });

    after(async () => {
      await run('bash', [`${SERVERS}down.sh`, kind], { timeout: 120_000 });
      rmSync(scratch, { recursive: true, force: true });
    });

    test('the peer call answers from the real server: shared titles there now, not one in a library not shared', async () => {
      const alex = await startMediaPeer('Alex', { dir: join(scratch, 'peer-data') });
      try {
        await post('/Auth/Keys?App=PeerTest');
        const adminKey = ((await get('/Auth/Keys')).Items as { AppName: string; AccessToken: string }[]).find((k) => k.AppName === 'PeerTest')!.AccessToken;
        assert.equal((await alex.link({ kind, url: server.url, adminKey, sharedLibraryIds: [lib('Movies').id, lib('Shows').id] })).status, 200);
        alex.store.put({ pairing: { state: 'paired', peer: { name: 'sam', url: 'http://127.0.0.1:9', outboundToken: 'x', inboundTokenHash: sha256(PEER_TOKEN) } } });
        const asked = ['movie:tmdb:603', 'movie:tmdb:949', 'movie:tmdb:109445', 'episode:tvdb:78490:1:1', 'movie:tmdb:1'];
        const answer = await alex.peer('POST', '/api/peer/has', { keys: asked }, { authorization: `Bearer ${PEER_TOKEN}` });
        assert.deepEqual([answer.status, [...answer.body.has].sort()], [200, ['episode:tvdb:78490:1:1', 'movie:tmdb:603', 'movie:tmdb:949']], 'Frozen is in Family, not shared');
      } finally {
        await alex.close();
      }
    });

    test(`heart: the copy starts within one quick check; un-heart: copy gone and pointer back within two; the friend dropping the title between the decision and the removal keeps it for good (quick check every ${QUICK_MS / 1000} s)`, async (t) => {
      const clip = new Uint8Array(readFileSync(join(CACHE, 'seed', 'clip.mkv')));
      const inception = friendMovie('Inception', 2010, '27205', { container: 'mkv' });
      const up = friendMovie('Up', 2009, '14160', { container: 'mkv' });
      const friend = await startFakeFriend([{ item: inception, file: { bytes: clip } }, { item: up, file: { bytes: clip } }]);
      const root = join(scratch, 'pointers');
      const saveRoot = join(scratch, 'saved');
      const alex = await startMediaPeer('Alex', { pointers: { root, rootOnServer: root }, saves: { root: saveRoot, rootOnServer: saveRoot }, dir: join(scratch, 'data'), quickMs: QUICK_MS });
      const under = (dir: string) => (i: RawItem) => (i.Path ?? '').startsWith(`${dir}/`);
      const named = (list: RawItem[], name: string) => list.find((i) => i.Path!.includes(name));
      const files = {
        inception: join(saveRoot, 'Movies', 'Inception (2010) [tmdbid-27205]', 'Inception (2010).mkv'),
        up: join(saveRoot, 'Movies', 'Up (2009) [tmdbid-14160]', 'Up (2009).mkv'),
      };
      const sync = async () => (await alex.call('POST', '/api/sync')).body;
      const hasPointer = (key: string) => alex.store.pointers().some((p) => p.itemKey === key);
      const explain = async (err: Error): Promise<never> => {
        const state = { saves: alex.store.saves.all(), pointers: alex.store.pointers().map((p) => p.itemKey), asks: friend.asks, files: Object.fromEntries(Object.entries(files).map(([k, f]) => [k, existsSync(f)])) };
        throw new Error(`${err.message}: ${JSON.stringify(state)}`);
      };
      try {
        await post('/Auth/Keys?App=AdminTest');
        const adminKey = ((await get('/Auth/Keys')).Items as { AppName: string; AccessToken: string }[]).find((k) => k.AppName === 'AdminTest')!.AccessToken;
        assert.equal((await alex.link({ kind, url: server.url, adminKey, sharedLibraryIds: [lib('Movies').id, lib('Shows').id] })).status, 200);
        alex.store.put({ pairing: { state: 'paired', peer: { name: 'sam', url: friend.url, outboundToken: FRIEND_TOKEN, inboundTokenHash: '00' } } });
        assert.equal((await alex.call('POST', '/api/write-mode', { movieLibraryId: lib('Movies').id, tvLibraryId: lib('Shows').id })).status, 200);
        const pointerItems = await waitFor('2 pointer items', async () => {
          const found = (await items()).filter(under(root));
          return found.length === 2 ? found : undefined;
        }, 180_000, true);
        assert.equal((await alex.call('POST', '/api/settings', { save: { enabled: true } })).status, 200);
        await sync();

        // Nothing changed: the quick check's read of the own server, timed.
        const idle: number[] = [];
        for (let i = 0; i < 5; i++) {
          const started = performance.now();
          assert.equal(await careChanged(alex.store, { root, rootOnServer: root }), false);
          idle.push(Math.round(performance.now() - started));
        }
        t.diagnostic(`${kind}: the quick check's read with nothing changed took ${idle.join(', ')} ms`);

        // Hearts: each copy starts within one quick check, and the friend's catalog is not read for it.
        const reads = friend.catalogReads();
        await heart(named(pointerItems, 'Inception')!.Id);
        await heart(named(pointerItems, 'Up')!.Id);
        const hearted = Date.now();
        await waitFor('both copies to start', async () => (new Set(friend.streams.map((s) => s.key)).size === 2 ? true : undefined), QUICK_MS + 30_000).catch(explain);
        const first = friend.streams[0]!;
        const started = first.at - hearted;
        t.diagnostic(`${kind}: heart to copy start ${started} ms`);
        assert.ok(started <= QUICK_MS + 15_000, `${started} ms`);
        assert.equal(first.catalogReads, reads, "the friend's catalog was not read before the copy started");

        // The copies land and the server scans them in; a sync then takes their pointers away.
        await waitFor('both copies saved', async () => (alex.store.saves.all().filter((r) => r.status.state === 'saved').length === 2 ? true : undefined), 60_000).catch(explain);
        await waitFor('the server to index both copies', async () => ((await items()).filter(under(saveRoot)).length === 2 ? true : undefined), 180_000, true);
        await sync();
        assert.deepEqual(alex.store.pointers(), [], 'the copies replaced their pointers');
        const copies = await waitFor('the pointers to leave the server', async () => {
          const all = await items();
          return all.some(under(root)) ? undefined : all.filter(under(saveRoot));
        }, 180_000, true);
        await sync();
        assert.equal(await alex.loop.quickCheck(), undefined, 'the sync acted on what changed');

        // Un-heart: decided at one quick check, removed at the next.
        const asks = friend.asks.length;
        const reads2 = friend.catalogReads();
        await unheart(named(copies, 'Inception')!.Id);
        const unhearted = Date.now();
        await waitFor('the Inception copy to go and its pointer to come back', async () => (!existsSync(files.inception) && hasPointer(keyOf(inception)) ? true : undefined), 2 * QUICK_MS + 60_000).catch(explain);
        const gone = Date.now() - unhearted;
        t.diagnostic(`${kind}: un-heart to copy gone and pointer back ${gone} ms`);
        assert.ok(gone <= 2 * QUICK_MS + 30_000, `${gone} ms`);
        assert.deepEqual(friend.asks.slice(asks), [[keyOf(inception)], [keyOf(inception)]], 'asked at the decision and again at removal time');
        assert.equal(friend.catalogReads(), reads2, "the friend's catalog was not read");
        assert.ok(existsSync(files.up));

        // Stream instead (docs/step4-screens.md, round 6): Inception part-watched is copied until watched; let go, its copy
        // goes, the pointer is back with the position, and it is not copied back while nobody plays on.
        const back = await waitFor('the Inception pointer on the server', async () => named((await items()).filter(under(root)), 'Inception'), 180_000, true);
        await post(`/Users/${admin.userId}/Items/${back.Id}/UserData`, { PlaybackPositionTicks: 5_000_000, LastPlayedDate: new Date().toISOString() });
        await waitFor('the watching copy saved', async () => (alex.store.saves.get(keyOf(inception))?.status.state === 'saved' ? true : undefined), QUICK_MS + 90_000).catch(explain);
        await waitFor('the server to index it', async () => ((await items()).some((i) => i.Path === files.inception) ? true : undefined), 180_000, true);
        await sync();
        await waitFor('its pointer to leave the server', async () => ((await items()).some((i) => under(root)(i) && i.Path!.includes('Inception')) ? undefined : true), 180_000, true);
        await sync();
        const watched = await alex.call('GET', '/api/view');
        assert.deepEqual(watched.body.kept.filter((r: { itemKey: string }) => r.itemKey === keyOf(inception)).map((r: { kind: string; release: string }) => [r.kind, r.release]), [['watching', 'yes']]);
        const let_ = Date.now();
        const answer = await alex.call('POST', '/api/saves/release', { key: keyOf(inception) });
        assert.deepEqual([answer.status, answer.body], [200, { releasing: [keyOf(inception)] }]);
        await waitFor('the released copy to go and its pointer to come back', async () => (!existsSync(files.inception) && hasPointer(keyOf(inception)) ? true : undefined), QUICK_MS + 60_000).catch(explain);
        t.diagnostic(`${kind}: Stream instead to copy gone and pointer back ${Date.now() - let_} ms`);
        const again = await waitFor('the pointer back on the server', async () => named((await items()).filter(under(root)), 'Inception'), 180_000, true);
        await waitFor('the position on the pointer', async () => ((await get(`/Users/${admin.userId}/Items/${again.Id}`)).UserData?.PlaybackPositionTicks === 5_000_000 ? true : undefined), 3 * QUICK_MS + 60_000);
        const streams = friend.streams.length;
        await sync();
        await sleep(2 * QUICK_MS);
        assert.deepEqual([alex.store.saves.get(keyOf(inception)), friend.streams.length], [undefined, streams], 'not copied back');

        // Un-heart Up; the friend drops it after saying yes to the decision, before the removal asks.
        let upAsks = 0;
        friend.knobs.beforeAsk = (keys) => {
          if (keys.includes(keyOf(up)) && ++upAsks === 2) friend.titles.delete(keyOf(up));
        };
        await unheart(named(copies, 'Up')!.Id);
        await waitFor('Up to be kept for good', async () => (alex.store.saves.get(keyOf(up))?.keptBecause ? true : undefined), 2 * QUICK_MS + 60_000).catch(explain);
        assert.deepEqual([alex.store.saves.get(keyOf(up))?.keptBecause, existsSync(files.up), hasPointer(keyOf(up)), upAsks], ['friend-lost', true, false, 2]);
      } finally {
        await alex.close();
        await friend.close();
      }
    });
  });
}
