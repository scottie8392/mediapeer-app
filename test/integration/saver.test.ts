import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ServerKind } from '../../src/domain.ts';
import { authenticate } from '../../src/mediaserver.ts';
import { startMediaPeer } from '../fakes/mediaPeer.ts';
import { friendEpisode, friendMovie, FRIEND_TOKEN, keyOf, startFakeFriend } from '../fakes/friend.ts';

const run = promisify(execFile);
const SERVERS = new URL('../servers/', import.meta.url).pathname;
const HARNESS = existsSync(`${SERVERS}up.sh`);
const SCRATCH = process.env.MEDIAPEER_STEP3_SCRATCH ?? '/mnt/cachessd/projects/.mediapeer-step3-scratch';
const CACHE = process.env.MEDIAPEER_TEST_CACHE ?? '/mnt/cachessd/projects/.mediapeer-test-cache';

type Harness = { kind: ServerKind; url: string; adminUser: string; adminPassword: string; libraries: { name: string; id: string }[] };
type UserData = { IsFavorite?: boolean; PlaybackPositionTicks?: number; Played?: boolean };
type RawItem = { Id: string; Name: string; Type: string; Path?: string; UserData?: UserData };

// Once the pointer is gone and the saved copy is in, the copy has the pointer's heart and watch position on both
// servers. Emby 4.10.2.0 keeps them itself (it treats the pointer and the copy as two versions of one item);
// Jellyfin 12.4.0 drops them with the pointer, so MediaPeer writes them onto the copy first (measured 2026-12-11).
const CARRIED = { heart: true, position: 5_000_000 };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

for (const kind of ['emby', 'jellyfin'] as ServerKind[]) {
  describe(`${kind} test server: a hearted and a part-watched pointer are saved, scanned in, and replace their pointers`, { skip: HARNESS ? false : 'test/servers/up.sh is missing' }, () => {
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
    // Every item, read with no user: in a user's view Emby folds a pointer and the saved copy of one title into one.
    const items = async (): Promise<RawItem[]> => (await get('/Items?Recursive=true&IncludeItemTypes=Movie,Episode&Fields=Path')).Items;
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
      const { stdout } = await run('bash', [`${SERVERS}up.sh`, kind], { timeout: 600_000, maxBuffer: 16 * 1024 * 1024 });
      server = JSON.parse(stdout.trim().split('\n').at(-1)!);
      admin = await authenticate(server, server.adminUser, server.adminPassword);
      mkdirSync(SCRATCH, { recursive: true });
      scratch = mkdtempSync(join(SCRATCH, `${kind}-`));
    });

    after(async () => {
      await run('bash', [`${SERVERS}down.sh`, kind], { timeout: 120_000 });
      rmSync(scratch, { recursive: true, force: true });
    });

    test('Copy right away saves the friend file under the save folder, the server indexes it, the next sync drops the pointer, and unhook keeps it', async (t) => {
      const clip = new Uint8Array(readFileSync(join(CACHE, 'seed', 'clip.mkv')));
      const inception = friendMovie('Inception', 2010, '27205', { container: 'mkv' });
      const lost = friendEpisode('Lost', 2004, '73739', 1, 1, { container: 'mkv' });
      const up = friendMovie('Up', 2009, '14160', { container: 'mkv' });
      const friend = await startFakeFriend([{ item: inception, file: { bytes: clip } }, { item: lost, file: { bytes: clip } }, { item: up, file: { bytes: clip } }]);
      const root = join(scratch, 'pointers');
      const saveRoot = join(scratch, 'saved');
      const ours = await startMediaPeer('Ours', { pointers: { root, rootOnServer: root }, saves: { root: saveRoot, rootOnServer: saveRoot }, dir: join(scratch, 'data') });
      const under = (dir: string) => (i: RawItem) => (i.Path ?? '').startsWith(`${dir}/`);
      const savedFiles = { inception: join(saveRoot, 'Movies', 'Inception (2010) [tmdbid-27205]', 'Inception (2010).mkv'), lost: join(saveRoot, 'TV', 'Lost (2004) [tvdbid-73739]', 'Season 01', 'Lost (2004) - S01E01.mkv') };
      try {
        await post('/Auth/Keys?App=AdminTest');
        const adminKey = ((await get('/Auth/Keys')).Items as { AppName: string; AccessToken: string }[]).find((k) => k.AppName === 'AdminTest')!.AccessToken;
        assert.equal((await ours.link({ kind, url: server.url, adminKey, sharedLibraryIds: [lib('Movies').id, lib('Shows').id] })).status, 200);
        ours.store.put({ pairing: { state: 'paired', peer: { name: 'Friend', url: friend.url, outboundToken: FRIEND_TOKEN, inboundTokenHash: '00' } } });
        const hooked = await ours.call('POST', '/api/write-mode', { movieLibraryId: lib('Movies').id, tvLibraryId: lib('Shows').id });
        assert.equal(hooked.body.sync.pointers.written, 3, JSON.stringify(hooked.body));
        const locations = Object.fromEntries(((await get('/Library/VirtualFolders')) as { Name: string; Locations: string[] }[]).map((l) => [l.Name, l.Locations]));
        assert.ok(locations.Movies!.includes(`${saveRoot}/Movies`) && locations.Shows!.includes(`${saveRoot}/TV`), JSON.stringify(locations));

        const pointerItems = await waitFor('3 pointer items', async () => {
          const found = (await items()).filter(under(root));
          return found.length === 3 ? found : undefined;
        });
        const byName = (list: RawItem[], name: string) => list.find((i) => i.Path!.includes(name))!;
        await post(`/Users/${admin.userId}/FavoriteItems/${byName(pointerItems, 'Inception').Id}`);
        await post(`/Users/${admin.userId}/Items/${byName(pointerItems, 'Lost').Id}/UserData`, { PlaybackPositionTicks: 5_000_000 });

        assert.equal((await ours.call('POST', '/api/settings', { save: { enabled: true } })).status, 200);
        const sync = await ours.call('POST', '/api/sync');
        assert.equal(sync.body.protect.ok, true, JSON.stringify(sync.body.protect));
        assert.equal(sync.body.protect.protected, 2);
        const saved = await waitFor('both copies saved', async () => {
          const { saves } = (await ours.call('GET', '/api/saves')).body as { saves: { itemKey: string; reasons: string[]; status: { state: string } }[] };
          return saves.length === 2 && saves.every((s) => s.status.state === 'saved') ? saves : undefined;
        }, 60_000);
        assert.deepEqual(saved.map((s) => [s.itemKey, s.reasons]), [[keyOf(lost), ['watching']], [keyOf(inception), ['hearted']]]);
        assert.deepEqual(friend.streams.map((s) => s.key).sort(), [keyOf(lost), keyOf(inception)].sort(), 'Up, not hearted or watched, was not copied');
        for (const file of Object.values(savedFiles)) assert.equal(statSync(file).size, clip.length, file);
        assert.deepEqual(new Uint8Array(readFileSync(savedFiles.inception)), clip);

        const copies = await waitFor('the server to index both saved copies', async () => {
          const found = (await items()).filter(under(saveRoot));
          return found.length === 2 ? found : undefined;
        });
        assert.deepEqual(copies.map((i) => i.Type).sort(), ['Episode', 'Movie']);

        await ours.call('POST', '/api/sync');
        assert.deepEqual(ours.store.pointers().map((p) => p.itemKey), [keyOf(up)], 'the saved copies count as owned, so their pointers go');
        const left = await waitFor('the two pointers to leave', async () => {
          const found = (await items()).filter(under(root));
          return found.length === 1 ? found : undefined;
        });
        assert.match(left[0]!.Path!, /Up \(2009\)/);

        const after = (await get(`/Items?Ids=${copies.map((i) => i.Id).join(',')}&Fields=Path&UserId=${admin.userId}`)).Items as RawItem[];
        const movie = after.find((i) => i.Type === 'Movie')!;
        const episode = after.find((i) => i.Type === 'Episode')!;
        const carried = { heart: movie.UserData?.IsFavorite === true, position: episode.UserData?.PlaybackPositionTicks ?? 0 };
        t.diagnostic(`${kind}: on the saved copies, heart carried over: ${carried.heart}; watch position: ${carried.position} ticks (was 5000000)`);
        assert.deepEqual(carried, CARRIED);

        const unhooked = await ours.call('POST', '/api/unhook');
        assert.equal(unhooked.body.foldersRemoved, 2);
        await waitFor('the last pointer to leave', async () => ((await items()).some(under(root)) ? undefined : true));
        const kept = Object.fromEntries(((await get('/Library/VirtualFolders')) as { Name: string; Locations: string[] }[]).map((l) => [l.Name, l.Locations]));
        assert.ok(kept.Movies!.includes(`${saveRoot}/Movies`) && !kept.Movies!.includes(`${root}/Movies`), JSON.stringify(kept));
        assert.ok(kept.Shows!.includes(`${saveRoot}/TV`) && !kept.Shows!.includes(`${root}/TV`), JSON.stringify(kept));
        assert.equal((await items()).filter(under(saveRoot)).length, 2, 'the saved copies stay in the library');
        for (const file of Object.values(savedFiles)) assert.equal(statSync(file).size, clip.length);
      } finally {
        await ours.close();
        await friend.close();
      }
    });
  });
}
