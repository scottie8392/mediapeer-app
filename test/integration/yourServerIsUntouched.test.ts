import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { SaveRecord } from '../../src/domain.ts';
import { authenticate } from '../../src/mediaserver.ts';
import { startMediaPeer } from '../fakes/mediaPeer.ts';
import { asFriend, FRIEND_TOKEN, friendMovie, keyOf, startFakeFriend } from '../fakes/friend.ts';

// The promise (README, "Will this touch my media server?"): joining, installing or leaving never deletes, renames or
// reorganizes your media server. One whole life of MediaPeer on a throwaway Emby with Radarr and Sonarr: setup, hook,
// sync with a friend, a copy saved by hand and handed to Radarr, a copy kept while hearted that goes back to
// streaming, a carry onto a file you add yourself, the friend leaving, and unhook. Then every file you had is
// byte-identical at the same path, your libraries still have their folders, and no heart or progress went down.
// It must pass before every release (CONTRIBUTING.md).

const run = promisify(execFile);
const SERVERS = new URL('../servers/', import.meta.url).pathname;
const HARNESS = existsSync(`${SERVERS}up.sh`);
const SCRATCH = process.env.MEDIAPEER_STEP3_SCRATCH ?? '/mnt/cachessd/projects/.mediapeer-step3-scratch';
const CACHE = process.env.MEDIAPEER_TEST_CACHE ?? '/mnt/cachessd/projects/.mediapeer-test-cache';
const KIND = 'emby' as const;
const MEDIA = join(CACHE, 'run', KIND, 'media');

type UserData = { IsFavorite?: boolean; PlaybackPositionTicks?: number; Played?: boolean; PlayCount?: number };
type RawItem = { Id: string; Name: string; Type: string; Path?: string; UserData?: UserData };
type Arr = { url: string; apiKey: string; rootFolder: string };
type Harness = { url: string; adminUser: string; adminPassword: string; libraries: { name: string; id: string }[]; radarr: Arr; sonarr: Arr };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Every file under a folder, by path, with its bytes' hash.
function snapshot(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.set(p, createHash('sha256').update(readFileSync(p)).digest('hex'));
    }
  };
  walk(root);
  return out;
}

describe(`${KIND} with Radarr and Sonarr: your server is untouched by a whole life of MediaPeer`, { skip: HARNESS ? false : 'test/servers/up.sh is missing' }, () => {
  let server: Harness;
  let admin: { token: string; userId: string };
  let scratch: string;
  const lib = (name: string) => server.libraries.find((l) => l.name === name)!;
  const headers = (token: string) => ({ 'X-Emby-Token': token, 'Content-Type': 'application/json' });
  const send = async (method: string, path: string, body?: unknown): Promise<any> => {
    const res = await fetch(server.url + path, { method, headers: headers(admin.token), body: body === undefined ? undefined : JSON.stringify(body) });
    assert.ok(res.ok, `${method} ${path}: ${res.status}`);
    return method === 'GET' ? res.json() : undefined;
  };
  const get = (path: string) => send('GET', path);
  const post = (path: string, body?: unknown) => send('POST', path, body);
  const arrGet = async (arr: Arr, path: string): Promise<any> => (await fetch(arr.url + path, { headers: { 'X-Api-Key': arr.apiKey } })).json();
  // Every item, read with no user: in a user's view Emby folds a pointer, a saved copy and your file of one title into one.
  const items = async (): Promise<RawItem[]> => (await get('/Items?Recursive=true&IncludeItemTypes=Movie,Episode&Fields=Path')).Items;
  const userData = async (ids: string[]): Promise<Map<string, UserData>> =>
    new Map(((await get(`/Items?Ids=${ids.join(',')}&UserId=${admin.userId}`)).Items as RawItem[]).map((i) => [i.Id, i.UserData ?? {}]));
  const locations = async (): Promise<Map<string, string[]>> => new Map(((await get('/Library/VirtualFolders')) as { ItemId: string; Locations: string[] }[]).map((f) => [f.ItemId, f.Locations]));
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
    const { stdout } = await run('bash', [`${SERVERS}up.sh`, KIND, 'arr'], { timeout: 900_000, maxBuffer: 16 * 1024 * 1024 });
    server = JSON.parse(stdout.trim().split('\n').at(-1)!);
    admin = await authenticate({ kind: KIND, url: server.url }, server.adminUser, server.adminPassword);
    mkdirSync(SCRATCH, { recursive: true });
    scratch = mkdtempSync(join(SCRATCH, `${KIND}-untouched-`));
  });

  after(async () => {
    await run('bash', [`${SERVERS}down.sh`, KIND], { timeout: 120_000 });
    rmSync(scratch, { recursive: true, force: true });
  });

  test('every file you had is byte-identical at its path, every library keeps its folders, no heart or progress went down', async (t) => {
    // Yours, before MediaPeer: files, library folders, hearts and progress, Radarr's and Sonarr's titles and folders.
    const filesBefore = snapshot(MEDIA);
    assert.ok(filesBefore.size >= 8, `seeded files under ${MEDIA}`);
    const locationsBefore = await locations();
    const own = await items();
    const byName = (list: RawItem[], name: string) => list.find((i) => i.Name === name)!;
    await post(`/Users/${admin.userId}/FavoriteItems/${byName(own, 'Heat').Id}`);
    await post(`/Users/${admin.userId}/Items/${byName(own, 'The Matrix').Id}/UserData`, { PlaybackPositionTicks: 7_000_000 });
    await post(`/Users/${admin.userId}/PlayedItems/${own.find((i) => i.Type === 'Episode')!.Id}`);
    const dataBefore = await userData(own.map((i) => i.Id));
    const arrBefore = {
      radarr: { movies: (await arrGet(server.radarr, '/api/v3/movie')).map((m: { id: number }) => m.id), roots: (await arrGet(server.radarr, '/api/v3/rootfolder')).map((r: { path: string }) => r.path) },
      sonarr: { series: (await arrGet(server.sonarr, '/api/v3/series')).map((s: { id: number }) => s.id), roots: (await arrGet(server.sonarr, '/api/v3/rootfolder')).map((r: { path: string }) => r.path) },
    };

    const clip = new Uint8Array(readFileSync(join(CACHE, 'seed', 'clip.mkv')));
    const up = friendMovie('Up', 2009, '14160', { container: 'mkv', sizeBytes: clip.length });
    const inception = friendMovie('Inception', 2010, '27205', { container: 'mkv', sizeBytes: clip.length });
    const shared = friendMovie('Heat', 1995, '949', { container: 'mkv' });
    const friend = await startFakeFriend([up, inception, shared].map((item) => ({ item, file: { bytes: clip } })));
    const root = join(scratch, 'pointers');
    const saveRoot = join(scratch, 'saved');
    const arr = { radarr: { url: server.radarr.url, key: server.radarr.apiKey }, sonarr: { url: server.sonarr.url, key: server.sonarr.apiKey }, saveRootOnArr: saveRoot };
    const ours = await startMediaPeer('Ours', { pointers: { root, rootOnServer: root }, saves: { root: saveRoot, rootOnServer: saveRoot }, arr, dir: join(scratch, 'data') });
    const records = async (): Promise<SaveRecord[]> => (await ours.call('GET', '/api/saves')).body.saves;
    const sync = async () => (await ours.call('POST', '/api/sync')).body;
    const pointerOf = async (name: string) => (await items()).find((i) => i.Path?.startsWith(`${root}/`) && i.Path.includes(name));
    const ownInception = join(MEDIA, 'Movies', 'Inception (2010) [tmdbid-27205]', 'Inception (2010).mkv');
    try {
      // Setup and hook.
      await post('/Auth/Keys?App=AdminTest');
      const adminKey = ((await get('/Auth/Keys')).Items as { AppName: string; AccessToken: string }[]).find((k) => k.AppName === 'AdminTest')!.AccessToken;
      assert.equal((await ours.link({ kind: KIND, url: server.url, adminKey, sharedLibraryIds: [lib('Movies').id, lib('Shows').id] })).status, 200);
      ours.store.put({ friends: [asFriend({ name: 'Friend', url: friend.url, outboundToken: FRIEND_TOKEN, inboundTokenHash: '00' })] });
      const hooked = await ours.call('POST', '/api/write-mode', { movieLibraryId: lib('Movies').id, tvLibraryId: lib('Shows').id });
      assert.equal(hooked.body.sync.pointers.written, 2, `Heat is yours, so only Up and Inception: ${JSON.stringify(hooked.body)}`);
      const inceptionPointer = await waitFor('the pointers to be indexed', async () => ((await pointerOf('Up (2009)')) ? await pointerOf('Inception') : undefined));

      // A copy saved by hand, kept for good, handed over to Radarr; a copy kept while hearted that goes back.
      assert.equal((await ours.call('POST', '/api/settings', { save: { enabled: true } })).status, 200);
      await post(`/Users/${admin.userId}/FavoriteItems/${inceptionPointer.Id}`);
      await sync();
      assert.equal((await ours.call('POST', '/api/saves', { itemKey: keyOf(up) })).status, 200);
      await waitFor('both copies saved', async () => ((await records()).filter((r) => r.status.state === 'saved' || r.status.state === 'handed-over').length === 2 ? true : undefined), 120_000);
      await waitFor('Up handed over to Radarr', async () => {
        await sync();
        return (await records()).find((r) => r.itemKey === keyOf(up))?.status.state === 'handed-over' ? true : undefined;
      }, 300_000);
      const inceptionCopy = await waitFor('the Inception copy indexed', async () => (await items()).find((i) => i.Path?.startsWith(`${saveRoot}/`) && i.Path.includes('Inception')));
      await send('DELETE', `/Users/${admin.userId}/FavoriteItems/${inceptionCopy.Id}`);
      await waitFor('the Inception copy to go back to streaming', async () => {
        await sync();
        return (await records()).some((r) => r.itemKey === keyOf(inception)) ? undefined : true;
      }, 300_000);

      // You add your own file of Inception: the pointer goes, and what you had on it is carried onto your file.
      assert.equal((await ours.call('POST', '/api/settings', { save: { mode: 'ask' } })).status, 200);
      const pointerAgain = await waitFor('the Inception pointer back', () => pointerOf('Inception'));
      await post(`/Users/${admin.userId}/Items/${pointerAgain.Id}/UserData`, { PlaybackPositionTicks: 3_000_000 });
      mkdirSync(join(MEDIA, 'Movies', 'Inception (2010) [tmdbid-27205]'), { recursive: true });
      writeFileSync(join(MEDIA, 'Movies', 'Inception (2010) [tmdbid-27205]', 'Inception (2010).nfo'), '<?xml version="1.0" encoding="utf-8" standalone="yes"?>\n<movie>\n  <title>Inception</title>\n  <year>2010</year>\n  <uniqueid type="tmdb" default="true">27205</uniqueid>\n  <tmdbid>27205</tmdbid>\n</movie>\n');
      copyFileSync(join(CACHE, 'seed', 'clip.mkv'), ownInception);
      const added = snapshot(join(MEDIA, 'Movies', 'Inception (2010) [tmdbid-27205]'));
      await post('/Library/Refresh');
      const yours = await waitFor('your Inception indexed', async () => (await items()).find((i) => i.Path === ownInception));
      await waitFor('the carry onto your file', async () => {
        await sync();
        const data = (await userData([yours.Id])).get(yours.Id);
        return (data?.PlaybackPositionTicks ?? 0) >= 3_000_000 ? true : undefined;
      });

      // The friend leaves (as when a member leaves the group or is removed), then MediaPeer is unhooked.
      const removed = await ours.call('POST', '/api/friends/remove', { friend: ours.store.get('friends')[0]!.id });
      assert.equal(removed.status, 200, JSON.stringify(removed.body));
      const unhooked = await ours.call('POST', '/api/unhook');
      assert.equal(unhooked.status, 200, JSON.stringify(unhooked.body));
      assert.deepEqual(unhooked.body.refused, []);
      await waitFor('the scans to settle', async () => true);

      // Every file you had, and the one you added, is byte-identical at its path.
      const filesAfter = snapshot(MEDIA);
      for (const [path, hash] of [...filesBefore, ...added]) assert.equal(filesAfter.get(path), hash, `${path} is unchanged`);
      // Every library still has every folder it had.
      const locationsAfter = await locations();
      for (const [id, paths] of locationsBefore) for (const p of paths) assert.ok(locationsAfter.get(id)?.includes(p), `library ${id} still has ${p}`);
      // No heart or progress went down.
      const dataAfter = await userData([...dataBefore.keys()]);
      for (const [id, was] of dataBefore) {
        const now = dataAfter.get(id);
        assert.ok(now, `item ${id} is still there`);
        if (was.IsFavorite) assert.equal(now.IsFavorite, true, `${id} keeps its heart`);
        if (was.Played) assert.equal(now.Played, true, `${id} stays played`);
        assert.ok((now.PlaybackPositionTicks ?? 0) >= (was.PlaybackPositionTicks ?? 0) || now.Played, `${id} keeps its place`);
      }
      // Radarr and Sonarr lost nothing.
      const radarrNow = (await arrGet(server.radarr, '/api/v3/movie')).map((m: { id: number }) => m.id);
      const sonarrNow = (await arrGet(server.sonarr, '/api/v3/series')).map((s: { id: number }) => s.id);
      for (const id of arrBefore.radarr.movies) assert.ok(radarrNow.includes(id), `Radarr keeps movie ${id}`);
      for (const id of arrBefore.sonarr.series) assert.ok(sonarrNow.includes(id), `Sonarr keeps series ${id}`);
      assert.deepEqual((await arrGet(server.radarr, '/api/v3/rootfolder')).map((r: { path: string }) => r.path), arrBefore.radarr.roots);
      assert.deepEqual((await arrGet(server.sonarr, '/api/v3/rootfolder')).map((r: { path: string }) => r.path), arrBefore.sonarr.roots);
      t.diagnostic(`${filesBefore.size + added.size} files checked, ${locationsBefore.size} libraries, ${dataBefore.size} items' user data`);
    } finally {
      await ours.close();
      await friend.close();
      rmSync(join(MEDIA, 'Movies', 'Inception (2010) [tmdbid-27205]'), { recursive: true, force: true });
    }
  });
});
