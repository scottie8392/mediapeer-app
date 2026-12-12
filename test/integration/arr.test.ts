import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Ask, SaveRecord, ServerKind } from '../../src/domain.ts';
import { authenticate } from '../../src/mediaserver.ts';
import { startMediaPeer } from '../fakes/mediaPeer.ts';
import { friendEpisode, friendMovie, FRIEND_TOKEN, keyOf, startFakeFriend } from '../fakes/friend.ts';

const run = promisify(execFile);
const SERVERS = new URL('../servers/', import.meta.url).pathname;
const HARNESS = existsSync(`${SERVERS}up.sh`);
const SCRATCH = process.env.MEDIAPEER_STEP3_SCRATCH ?? '/mnt/cachessd/projects/.mediapeer-step3-scratch';
const CACHE = process.env.MEDIAPEER_TEST_CACHE ?? '/mnt/cachessd/projects/.mediapeer-test-cache';

type Arr = { url: string; apiKey: string; rootFolder: string };
type Harness = { kind: ServerKind; url: string; adminUser: string; adminPassword: string; libraries: { name: string; id: string }[]; radarr: Arr; sonarr: Arr };
type RawItem = { Id: string; Name: string; Type: string; Path?: string; UserData?: { IsFavorite?: boolean; PlaybackPositionTicks?: number } };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

for (const kind of ['emby', 'jellyfin'] as ServerKind[]) {
  describe(`${kind} test server with Radarr and Sonarr: saved copies are handed over, and a yes to "Get it back?" downloads`, { skip: HARNESS ? false : 'test/servers/up.sh is missing' }, () => {
    let server: Harness;
    let admin: { token: string; userId: string };
    let scratch: string;
    const lib = (name: string) => server.libraries.find((l) => l.name === name)!;
    const auth = (token: string) => ({ 'X-Emby-Token': token, Authorization: `MediaBrowser Client="test", Device="test", DeviceId="test", Version="1", Token="${token}"` });
    const get = async (path: string): Promise<any> => {
      const res = await fetch(server.url + path, { headers: auth(admin.token) });
      assert.equal(res.status, 200, `GET ${path}`);
      return res.json();
    };
    const post = async (path: string, body?: unknown) => {
      const res = await fetch(server.url + path, { method: 'POST', headers: { ...auth(admin.token), 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
      assert.ok(res.ok, `POST ${path}: ${res.status}`);
    };
    const arrGet = async (arr: Arr, path: string): Promise<any> => {
      const res = await fetch(arr.url + path, { headers: { 'X-Api-Key': arr.apiKey } });
      assert.equal(res.status, 200, `GET ${arr.url}${path}`);
      return res.json();
    };
    const items = async (): Promise<RawItem[]> => (await get('/Items?Recursive=true&IncludeItemTypes=Movie,Episode&Fields=Path')).Items;
    const under = (dir: string) => (i: RawItem) => (i.Path ?? '').startsWith(`${dir}/`);
    const scanIdle = async () => ((await get('/ScheduledTasks')) as { Key: string; State: string }[]).find((t) => t.Key === 'RefreshLibrary')?.State === 'Idle';
    const waitFor = async <T>(what: string, probe: () => Promise<T | undefined>, ms = 180_000): Promise<T> => {
      await sleep(1000);
      for (const end = Date.now() + ms; ; await sleep(1000)) {
        const value = (await scanIdle()) ? await probe() : undefined;
        if (value !== undefined) return value;
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      }
    };

    before(async () => {
      const { stdout } = await run('bash', [`${SERVERS}up.sh`, kind, 'arr'], { timeout: 900_000, maxBuffer: 16 * 1024 * 1024 });
      server = JSON.parse(stdout.trim().split('\n').at(-1)!);
      admin = await authenticate(server, server.adminUser, server.adminPassword);
      mkdirSync(SCRATCH, { recursive: true });
      scratch = mkdtempSync(join(SCRATCH, `${kind}-arr-`));
    });

    after(async () => {
      await run('bash', [`${SERVERS}down.sh`, kind], { timeout: 120_000 });
      rmSync(scratch, { recursive: true, force: true });
    });

    test('hand-over: Radarr and Sonarr take the saved copies into their folders with no search, and the heart and position follow them', async (t) => {
      const clip = new Uint8Array(readFileSync(join(CACHE, 'seed', 'clip.mkv')));
      const up = friendMovie('Up', 2009, '14160', { container: 'mkv' });
      const inception = friendMovie('Inception', 2010, '27205', { container: 'mkv', sizeBytes: clip.length });
      const lost1 = friendEpisode('Lost', 2004, '73739', 1, 1, { container: 'mkv' });
      // Another show: watching Lost protects all its episodes, and this one must not be copied.
      const wire = friendEpisode('The Wire', 2002, '79126', 1, 1, { container: 'mkv' });
      const friend = await startFakeFriend([up, inception, lost1, wire].map((item) => ({ item, file: { bytes: clip } })));
      const root = join(scratch, 'pointers');
      const saveRoot = join(scratch, 'saved');
      const arr = { radarr: { url: server.radarr.url, key: server.radarr.apiKey }, sonarr: { url: server.sonarr.url, key: server.sonarr.apiKey }, saveRootOnArr: saveRoot };
      const ours = await startMediaPeer('Ours', { pointers: { root, rootOnServer: root }, saves: { root: saveRoot, rootOnServer: saveRoot }, arr, dir: join(scratch, 'data') });
      const records = async (): Promise<SaveRecord[]> => (await ours.call('GET', '/api/saves')).body.saves;
      try {
        await post('/Auth/Keys?App=AdminTest');
        const adminKey = ((await get('/Auth/Keys')).Items as { AppName: string; AccessToken: string }[]).find((k) => k.AppName === 'AdminTest')!.AccessToken;
        assert.equal((await ours.link({ kind, url: server.url, adminKey, sharedLibraryIds: [lib('Movies').id, lib('Shows').id] })).status, 200);
        ours.store.put({ pairing: { state: 'paired', peer: { name: 'Friend', url: friend.url, outboundToken: FRIEND_TOKEN, inboundTokenHash: '00' } } });
        const hooked = await ours.call('POST', '/api/write-mode', { movieLibraryId: lib('Movies').id, tvLibraryId: lib('Shows').id });
        assert.equal(hooked.body.sync.pointers.written, 4, JSON.stringify(hooked.body));
        const pointerItems = await waitFor('4 pointer items', async () => {
          const found = (await items()).filter(under(root));
          return found.length === 4 ? found : undefined;
        });
        const byPath = (list: RawItem[], part: string) => list.find((i) => i.Path!.includes(part))!;
        await post(`/Users/${admin.userId}/FavoriteItems/${byPath(pointerItems, 'Up (2009)').Id}`);
        await post(`/Users/${admin.userId}/Items/${byPath(pointerItems, 'S01E01').Id}/UserData`, { PlaybackPositionTicks: 5_000_000 });

        // Saved by hand, so kept for good (a copy kept while hearted or until watched is never handed over); once the
        // server has the copies, the next sync hands them over.
        await ours.call('POST', '/api/sync');
        for (const key of [keyOf(up), keyOf(lost1)]) assert.equal((await ours.call('POST', '/api/saves', { itemKey: key })).status, 200);
        await waitFor('both copies saved', async () => ((await records()).filter((r) => r.status.state === 'saved' || r.status.state === 'handed-over').length === 2 ? true : undefined), 60_000).catch(async (err) => {
          throw new Error(`${err.message}: ${JSON.stringify(await records())} ${JSON.stringify(ours.store.get('lastSync'))}`);
        });
        // A copy kept for good is handed over by the first sync after the server lists it, which can come before this
        // looks (Emby scans fast): one Radarr or Sonarr has already counts as indexed.
        await waitFor('the server to index both saved copies', async () => {
          const handed = (await records()).filter((r) => r.status.state === 'handed-over').length;
          return (await items()).filter(under(saveRoot)).length + handed >= 2 ? true : undefined;
        }).catch(async (err) => {
          const state = { saves: await records(), lastSync: ours.store.get('lastSync'), indexed: (await items()).map((i) => i.Path), scanDue: ours.store.get('scanDue') };
          throw new Error(`${err.message}: ${JSON.stringify(state)}`);
        });
        const started = Date.now();
        const handed = await waitFor('both copies handed over', async () => {
          await ours.call('POST', '/api/sync');
          const list = await records();
          return list.every((r) => r.status.state === 'handed-over') ? list : undefined;
        });
        t.diagnostic(`${kind}: handed over in ${Date.now() - started} ms`);
        const pathOf = (key: string) => {
          const s = handed.find((r) => r.itemKey === key)!.status;
          return s.state === 'handed-over' ? s.path : '';
        };
        assert.ok(pathOf(keyOf(up)).startsWith(`${server.radarr.rootFolder}/`), pathOf(keyOf(up)));
        assert.ok(pathOf(keyOf(lost1)).startsWith(`${server.sonarr.rootFolder}/`), pathOf(keyOf(lost1)));
        for (const key of [keyOf(up), keyOf(lost1)]) assert.equal(statSync(pathOf(key)).size, clip.length, `${key} is in its new folder`);
        assert.equal(existsSync(join(saveRoot, 'Movies', 'Up (2009) [tmdbid-14160]', 'Up (2009).mkv')), false, "the copy left MediaPeer's folder");

        const [movie] = await arrGet(server.radarr, '/api/v3/movie?tmdbId=14160');
        assert.deepEqual([movie.monitored, movie.hasFile, movie.rootFolderPath.replace(/\/$/, '')], [true, true, server.radarr.rootFolder]);
        const [series] = await arrGet(server.sonarr, '/api/v3/series?tvdbId=73739');
        const episodes = ((await arrGet(server.sonarr, `/api/v3/episode?seriesId=${series.id}`)) as { seasonNumber: number; episodeNumber: number; monitored: boolean; hasFile: boolean }[]).filter((e) => e.seasonNumber === 1 && e.episodeNumber <= 2);
        assert.deepEqual(episodes.map((e) => [e.episodeNumber, e.monitored, e.hasFile]), [[1, true, true], [2, false, false]], 'only the handed-over episode is wanted');
        const commands = async (arrApp: Arr) => ((await arrGet(arrApp, '/api/v3/command')) as { name: string }[]).map((c) => c.name);
        assert.ok(!(await commands(server.radarr)).includes('MoviesSearch'), 'Radarr searched nothing');
        assert.ok(!(await commands(server.sonarr)).some((n) => n.includes('Search')), 'Sonarr searched nothing');

        // The server scans the move in; the heart and the position land on the items Radarr and Sonarr have now.
        const moved = await waitFor('the server to index the moved files and drop the saved ones', async () => {
          const all = await items();
          const now = [all.find(under(server.radarr.rootFolder)), all.find(under(server.sonarr.rootFolder))];
          return now.every(Boolean) && !all.some(under(saveRoot)) ? (now as RawItem[]) : undefined;
        });
        const landed = await waitFor('the heart and position on the moved items', async () => {
          await ours.call('POST', '/api/sync');
          const got = (await get(`/Items?Ids=${moved.map((i) => i.Id).join(',')}&Fields=Path&UserId=${admin.userId}`)).Items as RawItem[];
          const heart = got.find((i) => i.Type === 'Movie')?.UserData?.IsFavorite === true;
          const position = got.find((i) => i.Type === 'Episode')?.UserData?.PlaybackPositionTicks ?? 0;
          return heart && position === 5_000_000 ? { heart, position } : undefined;
        }, 60_000);
        t.diagnostic(`${kind}: on the items Radarr and Sonarr have now, heart: ${landed.heart}; position: ${landed.position} ticks (was 5000000)`);
        assert.deepEqual(ours.store.pointers().map((p) => p.itemKey).sort(), [keyOf(inception), keyOf(wire)].sort(), 'no pointer comes back for a handed-over title');

        // Get it back?: in Ask mode nothing is copied; the friend drops a hearted movie and a watched episode.
        assert.equal((await ours.call('POST', '/api/settings', { save: { mode: 'ask' } })).status, 200);
        const pointersNow = (await items()).filter(under(root));
        await post(`/Users/${admin.userId}/FavoriteItems/${byPath(pointersNow, 'Inception').Id}`);
        await post(`/Users/${admin.userId}/Items/${byPath(pointersNow, 'The Wire').Id}/UserData`, { PlaybackPositionTicks: 7_000_000, LastPlayedDate: new Date().toISOString() });
        const protectedNow = await ours.call('POST', '/api/sync');
        assert.equal(protectedNow.body.protect.protected, 2, JSON.stringify(protectedNow.body.protect));
        friend.titles.delete(keyOf(inception));
        friend.titles.delete(keyOf(wire));
        assert.equal((await ours.call('POST', '/api/sync')).body.asked, 2);
        const asks: Ask[] = (await ours.call('GET', '/api/asks')).body.asks;
        assert.deepEqual(asks.map((a) => [a.itemKey, a.state]).sort(), [[keyOf(inception), 'open'], [keyOf(wire), 'open']].sort());
        const view = (await ours.call('GET', '/api/view')).body;
        assert.deepEqual([view.arr.radarr.state, view.arr.sonarr.state, view.asks.length], ['set-up', 'set-up', 2], 'the page says a yes asks Radarr or Sonarr');

        const yesMovie = await ours.call('POST', '/api/asks', { itemKey: keyOf(inception), answer: 'yes' });
        assert.deepEqual([yesMovie.body.state, yesMovie.body.note], ['done', "Added to Radarr, which is searching for it. Its size may differ from your friend's copy."], JSON.stringify(yesMovie.body));
        const [added] = await arrGet(server.radarr, '/api/v3/movie?tmdbId=27205');
        assert.deepEqual([added.monitored, added.hasFile], [true, false]);
        await waitFor('Radarr to take the search', async () => ((await commands(server.radarr)).includes('MoviesSearch') ? true : undefined), 60_000);

        const yesEpisode = await ours.call('POST', '/api/asks', { itemKey: keyOf(wire), answer: 'yes' });
        assert.deepEqual([yesEpisode.body.state, yesEpisode.body.note], ['done', "Sonarr is searching for it. Its size may differ from your friend's copy."], JSON.stringify(yesEpisode.body));
        const [show] = await arrGet(server.sonarr, '/api/v3/series?tvdbId=79126');
        const wanted = ((await arrGet(server.sonarr, `/api/v3/episode?seriesId=${show.id}`)) as { seasonNumber: number; episodeNumber: number; monitored: boolean }[]).filter((e) => e.monitored);
        assert.deepEqual([show.monitored, wanted.map((e) => [e.seasonNumber, e.episodeNumber])], [true, [[1, 1]]], 'the show is wanted, and of its episodes only the one asked for');
        await waitFor('Sonarr to take the search', async () => ((await commands(server.sonarr)).includes('EpisodeSearch') ? true : undefined), 60_000);
        assert.equal((await ours.call('GET', '/api/asks')).body.asks.filter((a: Ask) => a.state === 'open').length, 0);
      } finally {
        await ours.close();
        await friend.close();
      }
    });
  });
}
