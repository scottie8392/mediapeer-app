import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Outcome, ServerKind, SyncResult } from '../../src/domain.ts';
import { authenticate } from '../../src/mediaserver.ts';
import { playPathOf } from '../../src/plan.ts';
import { startMediaPeer } from '../fakes/mediaPeer.ts';
import { LIBS, rawEpisode, rawMovie, rawSeason, rawSeries, startFakeMediaServer } from '../fakes/mediaServer.ts';
import type { FakeItem, FakeMediaServer } from '../fakes/mediaServer.ts';

// Build step 7 of docs/several-friends.md: Alex, Sam and Riley, each connected with the other two by a code (POST
// /api/pair/code on one, POST /api/pair/redeem on the other). The three MediaPeers are the real admin and peer
// listeners, in this process, calling each other over loopback. Alex's own titles and the pointers are on a throwaway
// Emby or Jellyfin (test/servers/up.sh). Only one test server runs at a time, so Sam's and Riley's media servers are
// fakes (test/fakes/mediaServer.ts); each of their files has its own bytes, so a play shows which friend it came from.

const run = promisify(execFile);
const SERVERS = new URL('../servers/', import.meta.url).pathname;
const HARNESS = existsSync(`${SERVERS}up.sh`);
const SCRATCH = process.env.MEDIAPEER_STEP3_SCRATCH ?? '/mnt/cachessd/projects/.mediapeer-step3-scratch';
const CACHE = process.env.MEDIAPEER_TEST_CACHE ?? '/mnt/cachessd/projects/.mediapeer-test-cache';

type Harness = { kind: ServerKind; url: string; adminUser: string; adminPassword: string; libraries: { name: string; id: string }[] };
type RawItem = { Id: string; Name: string; Type: string; Path?: string; ProviderIds?: Record<string, string> };
type Peer = Awaited<ReturnType<typeof startMediaPeer>>;
type PlanPointer = { itemKey: string; relPath: string; sources: { friend: string; key: string }[] };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const film = (seed: number) => Uint8Array.from({ length: 64 * 1024 }, (_, i) => (i * seed + seed) % 251);
const filesUnder = (dir: string) => (existsSync(dir) ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name).slice(dir.length + 1)).sort() : []);
const SHARED_A = 'movie:tmdb:10';
const SHARED_B = 'movie:tmdb:11';
const ONLY_SAM = 'movie:tmdb:21';
const SAM_DROPS = 'movie:tmdb:22';
const ONLY_RILEY = 'movie:tmdb:31';
const LOST = 'episode:tvdb:73739:1:1';
const MATRIX = 'movie:tmdb:603';

// A friend's server: its movies, and Lost S01E01, each file with its own bytes.
function library(movies: [string, number, string][], seed: number): { items: FakeItem[]; bytes: Map<string, Uint8Array> } {
  const bytes = new Map<string, Uint8Array>();
  const items = movies.map(([name, year, tmdb], i) => {
    bytes.set(`movie:tmdb:${tmdb}`, film(seed + i));
    return rawMovie(LIBS.movies, name, year, { Tmdb: tmdb }, { bytes: bytes.get(`movie:tmdb:${tmdb}`) });
  });
  const lost = rawSeries(LIBS.shows, 'Lost', 2004, { Tvdb: '73739' });
  bytes.set(LOST, film(seed + 50));
  items.push(lost, rawSeason(lost, 1), rawEpisode(lost, 1, 1, { bytes: bytes.get(LOST) }));
  return { items, bytes };
}

for (const kind of ['emby', 'jellyfin'] as ServerKind[]) {
  describe(`${kind} test server: Alex, Sam and Riley, each connected with the other two`, { skip: HARNESS ? false : 'test/servers/up.sh is missing' }, () => {
    let server: Harness;
    let admin: { token: string; userId: string };
    let scratch: string;
    let root: string;
    let alex: Peer;
    let sam: Peer;
    let riley: Peer;
    const fakes: FakeMediaServer[] = [];
    const samLib = library([['The Matrix', 1999, '603'], ['Only Sam', 2002, '21'], ['Sam Drops', 2003, '22'], ['Shared A', 2005, '10'], ['Shared B', 2006, '11']], 2);
    const rileyLib = library([['Only Riley', 2004, '31'], ['Shared A', 2005, '10'], ['Shared B', 2006, '11']], 20);
    const lib = (name: string) => server.libraries.find((l) => l.name === name)!;
    const auth = (token: string) => ({ 'X-Emby-Token': token, Authorization: `MediaBrowser Client="test", Device="test", DeviceId="test", Version="1", Token="${token}"` });
    const send = async (method: string, path: string, body?: unknown): Promise<any> => {
      const res = await fetch(server.url + path, { method, headers: { ...auth(admin.token), 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
      assert.ok(res.ok, `${method} ${path}: ${res.status}`);
      return res.headers.get('content-type')?.includes('json') ? res.json() : undefined;
    };
    const get = (path: string) => send('GET', path);
    const items = async (): Promise<RawItem[]> => (await get(`/Items?Recursive=true&IncludeItemTypes=Movie,Episode&Fields=Path,ProviderIds&UserId=${admin.userId}`)).Items;
    const inRoot = (i: RawItem) => (i.Path ?? '').startsWith(`${root}/`);
    const scanIdle = async () => ((await get('/ScheduledTasks')) as { Key: string; State: string }[]).find((t) => t.Key === 'RefreshLibrary')?.State === 'Idle';
    // Polls every 500 ms, only while no library scan runs.
    const waitFor = async <T>(what: string, probe: () => Promise<T | undefined>, ms = 180_000): Promise<T> => {
      for (const end = Date.now() + ms; ; await sleep(500)) {
        const value = (await scanIdle()) ? await probe() : undefined;
        if (value !== undefined) return value;
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      }
    };
    const pointerItems = (count: number) =>
      waitFor(`${count} pointer items on the server`, async () => {
        const found = (await items()).filter(inRoot);
        return found.length === count ? found : undefined;
      });
    const sync = async (peer: Peer): Promise<SyncResult> => {
      const res = await peer.call('POST', '/api/sync');
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return res.body;
    };
    const friendIds = async (peer: Peer): Promise<Record<string, string>> => Object.fromEntries(((await peer.call('GET', '/api/friends')).body.friends as { id: string; name: string }[]).map((f) => [f.name, f.id]));
    const names = async (peer: Peer) => Object.keys(await friendIds(peer));
    const plan = async (peer: Peer): Promise<PlanPointer[]> => (await peer.call('GET', '/api/dry-run')).body.pointers;
    // Each pointer's friends, by name, in the order the plan asks them.
    const sourcesOn = async (peer: Peer, only?: string[]) => {
      const byId = Object.fromEntries(Object.entries(await friendIds(peer)).map(([name, id]) => [id, name]));
      return Object.fromEntries((await plan(peer)).filter((p) => !only || only.includes(p.itemKey)).map((p) => [p.itemKey, p.sources.map((s) => byId[s.friend])]));
    };
    const play = async (url: string, range?: string) => {
      const res = await fetch(url, { headers: range ? { Range: range } : {} });
      return { status: res.status, bytes: Buffer.from(await res.arrayBuffer()) };
    };
    // The link the media server opens for a pointer item, as it reports it.
    const playLink = async (id: string): Promise<string | undefined> => {
      const res = await send('POST', `/Items/${id}/PlaybackInfo?UserId=${admin.userId}`, {});
      return (res as { MediaSources?: { Path?: string }[] }).MediaSources?.[0]?.Path;
    };
    const okAnswers = (result: SyncResult) => Object.values(result.friends).map((o: Outcome) => o.ok);

    before(async () => {
      const { stdout } = await run('bash', [`${SERVERS}up.sh`, kind], { timeout: 600_000, maxBuffer: 16 * 1024 * 1024 });
      server = JSON.parse(stdout.trim().split('\n').at(-1)!);
      admin = await authenticate(server, server.adminUser, server.adminPassword);
      mkdirSync(SCRATCH, { recursive: true });
      scratch = mkdtempSync(join(SCRATCH, `${kind}-three-`));
      root = join(scratch, 'pointers');
      fakes.push(await startFakeMediaServer({ kind: 'jellyfin', libraries: [LIBS.movies, LIBS.shows], items: samLib.items }));
      fakes.push(await startFakeMediaServer({ kind: 'emby', libraries: [LIBS.movies, LIBS.shows], items: rileyLib.items }));
      alex = await startMediaPeer('Alex', { pointers: { root, rootOnServer: root }, dir: join(scratch, 'alex') });
      sam = await startMediaPeer('Sam', { dir: join(scratch, 'sam') });
      riley = await startMediaPeer('Riley', { dir: join(scratch, 'riley') });
    });

    after(async () => {
      for (const peer of [alex, sam, riley]) await peer?.close();
      for (const fake of fakes) await fake.close();
      await run('bash', [`${SERVERS}down.sh`, kind], { timeout: 120_000 });
      rmSync(scratch, { recursive: true, force: true });
    });

    test('each connects with the other two by a code, and each sees both friends', async () => {
      // With an API key: Jellyfin ends the test's own login when the same device logs in again.
      await send('POST', '/Auth/Keys?App=ThreeFriends');
      const adminKey = ((await get('/Auth/Keys')).Items as { AppName: string; AccessToken: string }[]).find((k) => k.AppName === 'ThreeFriends')!.AccessToken;
      const linked = await alex.link({ kind, url: server.url, adminKey, sharedLibraryIds: [lib('Movies').id, lib('Shows').id] });
      assert.equal(linked.status, 200, JSON.stringify(linked.body));
      for (const [peer, fake] of [[sam, fakes[0]!], [riley, fakes[1]!]] as const) {
        const res = await peer.link({ kind: fake.kind, url: fake.url, adminUser: fake.admin.name, adminPassword: fake.admin.password, sharedLibraryIds: [LIBS.movies.itemId, LIBS.shows.itemId] });
        assert.equal(res.status, 200, JSON.stringify(res.body));
      }
      const connect = async (from: Peer, fromName: string, to: Peer) => {
        const { code } = (await from.call('POST', '/api/pair/code')).body;
        const res = await to.call('POST', '/api/pair/redeem', { code });
        assert.deepEqual([res.status, res.body.state, res.body.friend], [200, 'paired', fromName], JSON.stringify(res.body));
      };
      await connect(alex, 'Alex', sam);
      await connect(alex, 'Alex', riley);
      await connect(sam, 'Sam', riley);
      assert.deepEqual([await names(alex), await names(sam), await names(riley)], [['Sam', 'Riley'], ['Alex', 'Riley'], ['Alex', 'Sam']], 'in the order each connected');

      for (const peer of [alex, sam, riley]) assert.deepEqual(okAnswers(await sync(peer)), [true, true]);
      // Riley gets Alex's titles (from a real server) and Sam's; The Matrix, which both have, once.
      assert.deepEqual(await sourcesOn(riley, [MATRIX, 'movie:tmdb:949', ONLY_SAM]), { [MATRIX]: ['Alex', 'Sam'], 'movie:tmdb:949': ['Alex'], [ONLY_SAM]: ['Sam'] });
      assert.deepEqual(await sourcesOn(sam, ['movie:tmdb:949', ONLY_RILEY]), { 'movie:tmdb:949': ['Alex'], [ONLY_RILEY]: ['Riley'] });
      assert.ok(!(await plan(sam)).some((p) => [MATRIX, SHARED_A, LOST].includes(p.itemKey)), 'Sam has these already');
    });

    test("Alex's library: each friend's title once, and a title both friends have is one pointer with both as sources", async () => {
      const hooked = await alex.call('POST', '/api/write-mode', { movieLibraryId: lib('Movies').id, tvLibraryId: lib('Shows').id });
      assert.equal(hooked.status, 200, JSON.stringify(hooked.body));
      assert.deepEqual(okAnswers(hooked.body.sync), [true, true]);
      assert.deepEqual(await sourcesOn(alex), {
        [SHARED_A]: ['Sam', 'Riley'],
        [SHARED_B]: ['Sam', 'Riley'],
        [ONLY_SAM]: ['Sam'],
        [SAM_DROPS]: ['Sam'],
        [ONLY_RILEY]: ['Riley'],
        [LOST]: ['Sam', 'Riley'],
      }, 'The Matrix is Alex\'s own: no pointer');
      assert.deepEqual(filesUnder(root).filter((f) => f.endsWith('.strm')), (await plan(alex)).map((p) => p.relPath).sort(), 'one pointer file per title');

      const found = await pointerItems(6);
      const tmdb = found.filter((i) => i.Type === 'Movie').map((i) => i.ProviderIds?.Tmdb).sort();
      assert.deepEqual(tmdb, ['10', '11', '21', '22', '31'], 'each movie once in the media server');
      assert.deepEqual(found.filter((i) => i.Type === 'Episode').length, 1, 'Lost S01E01 once');
      assert.equal((await items()).filter((i) => i.ProviderIds?.Tmdb === '603').length, 1, 'The Matrix once: Alex\'s own file');
      const series = (await get(`/Items?Recursive=true&IncludeItemTypes=Series&Fields=ProviderIds&UserId=${admin.userId}`)).Items as RawItem[];
      assert.equal(series.filter((s) => s.ProviderIds?.Tvdb === '73739').length, 1, 'one Lost series');
    });

    test('a play falls back to the other friend when the first one is stopped', async (t) => {
      const sharedA = (await pointerItems(6)).find((i) => i.ProviderIds?.Tmdb === '10')!;
      const link = await playLink(sharedA.Id);
      assert.equal(link, `${alex.url}${playPathOf(SHARED_A)}`, 'the link the media server opens');
      const fromSam = await play(link!, 'bytes=100-');
      assert.deepEqual([fromSam.status, fromSam.bytes.equals(samLib.bytes.get(SHARED_A)!.subarray(100))], [206, true], "Sam's file: Sam is first");

      await sam.goOffline();
      try {
        const asked = Date.now();
        const fromRiley = await play(link!, 'bytes=100-');
        t.diagnostic(`${kind}: with Sam stopped, Riley's file came in ${Date.now() - asked} ms`);
        assert.deepEqual([fromRiley.status, fromRiley.bytes.equals(rileyLib.bytes.get(SHARED_A)!.subarray(100))], [206, true], "Riley's file");
        const episode = await play(`${alex.url}${playPathOf(LOST)}`);
        assert.deepEqual([episode.status, episode.bytes.equals(rileyLib.bytes.get(LOST)!)], [200, true], 'an episode falls back too');
        assert.equal((await play(`${alex.url}${playPathOf(ONLY_SAM)}`)).status, 503, 'a title only Sam has waits for Sam');
      } finally {
        await sam.comeBack();
      }

      // On Riley, The Matrix is Alex's file from the real server, and Sam's while Alex is stopped.
      const matrix = readFileSync(join(CACHE, 'run', kind, 'media', 'Movies', 'The Matrix (1999) [tmdbid-603]', 'The Matrix (1999).mkv'));
      const fromAlex = await play(`${riley.url}${playPathOf(MATRIX)}`);
      assert.deepEqual([fromAlex.status, fromAlex.bytes.equals(matrix)], [200, true], "Alex's file, from Alex's media server");
      await alex.goOffline();
      try {
        const fromSamToo = await play(`${riley.url}${playPathOf(MATRIX)}`);
        assert.deepEqual([fromSamToo.status, fromSamToo.bytes.equals(samLib.bytes.get(MATRIX)!)], [200, true], "Sam's file while Alex is stopped");
      } finally {
        await alex.comeBack();
      }
    });

    test('keep safe: a hearted title Sam deletes but Riley still has keeps its pointer, its item and its heart, and plays from Riley; one nobody has any more is asked about', async () => {
      const before = await pointerItems(6);
      const item = (tmdb: string) => before.find((i) => i.ProviderIds?.Tmdb === tmdb)!;
      const sharedA = item('10');
      for (const hearted of [sharedA, item('22')]) await send('POST', `/Users/${admin.userId}/FavoriteItems/${hearted.Id}`);
      await sync(alex);
      assert.deepEqual(((await alex.call('GET', '/api/saves')).body.protected as { itemKey: string }[]).map((p) => p.itemKey).sort(), [SHARED_A, SAM_DROPS]);

      for (const name of ['Shared A', 'Sam Drops']) fakes[0]!.items.splice(fakes[0]!.items.findIndex((i) => i.Name === name), 1);
      const after = await sync(alex);
      assert.deepEqual(okAnswers(after), [true, true]);
      assert.ok(after.pointers?.ok);
      assert.deepEqual([after.pointers.written, after.pointers.rewritten, after.pointers.removed], [0, 0, 1], 'only Sam Drops leaves; Shared A is not written again');
      assert.deepEqual(await sourcesOn(alex, [SHARED_A, SAM_DROPS]), { [SHARED_A]: ['Riley'] });
      const shared = (await plan(alex)).find((p) => p.itemKey === SHARED_A)!;
      assert.ok(existsSync(join(root, shared.relPath)));
      assert.deepEqual(((await alex.call('GET', '/api/asks')).body.asks as { itemKey: string; state: string }[]).map((a) => [a.itemKey, a.state]), [[SAM_DROPS, 'open']], 'Get it back? only for the title no friend has');
      assert.deepEqual((await alex.call('GET', '/api/saves')).body.saves, [], 'nothing copied');

      const now = await pointerItems(5);
      assert.equal(now.find((i) => i.ProviderIds?.Tmdb === '10')?.Id, sharedA.Id, 'the same item');
      assert.equal((await get(`/Users/${admin.userId}/Items/${sharedA.Id}`)).UserData.IsFavorite, true, 'still hearted');
      const fromRiley = await play((await playLink(sharedA.Id))!, 'bytes=100-');
      assert.deepEqual([fromRiley.status, fromRiley.bytes.equals(rileyLib.bytes.get(SHARED_A)!.subarray(100))], [206, true], 'plays from Riley');
    });

    test('removing Riley takes out only the titles nobody else gives', async () => {
      const ids = await friendIds(alex);
      const before = await pointerItems(5);
      const removal = await alex.call('GET', `/api/friends/${ids.Riley}/removal`);
      assert.deepEqual(removal.body, { id: ids.Riley, name: 'Riley', leaving: 2, staying: 2, copies: 0, asking: 1 }, 'Only Riley and Shared A leave; Shared B and Lost stay; Shared A is hearted');

      const removed = await alex.call('POST', '/api/friends/remove', { friend: ids.Riley });
      assert.deepEqual([removed.status, removed.body.removed], [200, ids.Riley]);
      assert.deepEqual(await names(alex), ['Sam']);
      assert.deepEqual(await sourcesOn(alex), { [SHARED_B]: ['Sam'], [ONLY_SAM]: ['Sam'], [LOST]: ['Sam'] });
      assert.deepEqual(filesUnder(root).filter((f) => f.endsWith('.strm')), (await plan(alex)).map((p) => p.relPath).sort());
      assert.deepEqual(((await alex.call('GET', '/api/asks')).body.asks as { itemKey: string }[]).map((a) => a.itemKey).sort(), [SHARED_A, SAM_DROPS], 'Get it back? now asks about hearted Shared A');

      const left = await pointerItems(3);
      const idOf = (list: RawItem[], match: (i: RawItem) => boolean) => list.find(match)?.Id;
      for (const match of [(i: RawItem) => i.ProviderIds?.Tmdb === '11', (i: RawItem) => i.ProviderIds?.Tmdb === '21', (i: RawItem) => i.Type === 'Episode']) {
        assert.equal(idOf(left, match), idOf(before, match), 'the titles that stay keep their items');
      }

      const fromRiley = await sync(riley);
      const rileyIds = await friendIds(riley);
      assert.equal((fromRiley.friends[rileyIds.Alex as keyof SyncResult['friends']] as Outcome & { error?: string }).error, "Alex's MediaPeer no longer knows yours: Alex removed you or reinstalled. Remove Alex, then connect again with a new code.");
      assert.equal(fromRiley.friends[rileyIds.Sam as keyof SyncResult['friends']]?.ok, true, 'Riley and Sam are still connected');
      assert.deepEqual(okAnswers(await sync(sam)), [true, true], 'Sam still has both');
    });
  });
}
