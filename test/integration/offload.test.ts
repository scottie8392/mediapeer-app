import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type { SaveRecord, ServerKind } from '../../src/domain.ts';
import { authenticate } from '../../src/mediaserver.ts';
import type { View } from '../../src/view.ts';
import { startMediaPeer } from '../fakes/mediaPeer.ts';
import { friendEpisode, friendMovie, FRIEND_TOKEN, keyOf, startFakeFriend } from '../fakes/friend.ts';

// A copy going back to streaming on real Emby and Jellyfin (docs/step4-screens.md, round 3): a hearted
// movie whose heart goes, and a part-watched episode that is then played to the end.

const run = promisify(execFile);
const SERVERS = new URL('../servers/', import.meta.url).pathname;
const HARNESS = existsSync(`${SERVERS}up.sh`);
const SCRATCH = process.env.MEDIAPEER_STEP3_SCRATCH ?? '/mnt/cachessd/projects/.mediapeer-step3-scratch';
const CACHE = process.env.MEDIAPEER_TEST_CACHE ?? '/mnt/cachessd/projects/.mediapeer-test-cache';

type Harness = { kind: ServerKind; url: string; adminUser: string; adminPassword: string; libraries: { name: string; id: string }[] };
type UserData = { IsFavorite?: boolean; PlaybackPositionTicks?: number; Played?: boolean };
type RawItem = { Id: string; Name: string; Type: string; Path?: string; UserData?: UserData };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

for (const kind of ['emby', 'jellyfin'] as ServerKind[]) {
  describe(`${kind} test server: a copy kept while hearted or until watched goes back to streaming`, { skip: HARNESS ? false : 'test/servers/up.sh is missing' }, () => {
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
    // Every item, read with no user: in a user's view Emby folds a pointer and the saved copy of one title into one.
    const items = async (): Promise<RawItem[]> => (await get('/Items?Recursive=true&IncludeItemTypes=Movie,Episode&Fields=Path')).Items;
    const userData = async (id: string): Promise<UserData> => ((await get(`/Items?Ids=${id}&UserId=${admin.userId}`)).Items as RawItem[])[0]?.UserData ?? {};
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
      scratch = mkdtempSync(join(SCRATCH, `${kind}-offload-`));
    });

    after(async () => {
      await run('bash', [`${SERVERS}down.sh`, kind], { timeout: 120_000 });
      rmSync(scratch, { recursive: true, force: true });
    });

    test('un-hearted, the movie copy goes and its pointer is back; played to the end, the episode copy goes, its pointer is back and shows it played; neither is copied again', async (t) => {
      const clip = new Uint8Array(readFileSync(join(CACHE, 'seed', 'clip.mkv')));
      const inception = friendMovie('Inception', 2010, '27205', { container: 'mkv' });
      const lost = friendEpisode('Lost', 2004, '73739', 1, 1, { container: 'mkv' });
      const friend = await startFakeFriend([{ item: inception, file: { bytes: clip } }, { item: lost, file: { bytes: clip } }]);
      const root = join(scratch, 'pointers');
      const saveRoot = join(scratch, 'saved');
      const alex = await startMediaPeer('Alex', { pointers: { root, rootOnServer: root }, saves: { root: saveRoot, rootOnServer: saveRoot }, dir: join(scratch, 'data') });
      const under = (dir: string) => (i: RawItem) => (i.Path ?? '').startsWith(`${dir}/`);
      const named = (list: RawItem[], name: string) => list.find((i) => i.Path!.includes(name));
      const files = {
        inception: join(saveRoot, 'Movies', 'Inception (2010) [tmdbid-27205]', 'Inception (2010).mkv'),
        lost: join(saveRoot, 'TV', 'Lost (2004) [tvdbid-73739]', 'Season 01', 'Lost (2004) - S01E01.mkv'),
      };
      const pointerFiles = {
        inception: join(root, 'Movies', 'Inception (2010) [tmdbid-27205]', 'Inception (2010).strm'),
        lost: join(root, 'TV', 'Lost (2004) [tvdbid-73739]', 'Season 01', 'Lost (2004) - S01E01.strm'),
      };
      const sync = async () => (await alex.call('POST', '/api/sync')).body;
      const records = async (): Promise<SaveRecord[]> => (await alex.call('GET', '/api/saves')).body.saves;
      const kept = async () => ((await alex.call('GET', '/api/view')).body as View).kept.map((r) => [r.itemKey, r.kind, r.goesWhen]);
      const hasPointer = (key: string) => alex.store.pointers().some((p) => p.itemKey === key);
      // On a timeout, what MediaPeer knew then.
      const explain = async (err: Error): Promise<never> => {
        const state = { lastSync: alex.store.get('lastSync'), saves: await records(), pointers: alex.store.pointers().map((p) => p.itemKey), carries: alex.store.carries.all(), files: Object.fromEntries(Object.entries(files).map(([k, f]) => [k, existsSync(f)])) };
        throw new Error(`${err.message}: ${JSON.stringify(state)}`);
      };
      try {
        await post('/Auth/Keys?App=AdminTest');
        const adminKey = ((await get('/Auth/Keys')).Items as { AppName: string; AccessToken: string }[]).find((k) => k.AppName === 'AdminTest')!.AccessToken;
        assert.equal((await alex.link({ kind, url: server.url, adminKey, sharedLibraryIds: [lib('Movies').id, lib('Shows').id] })).status, 200);
        alex.store.put({ pairing: { state: 'paired', peer: { name: 'sam', url: friend.url, outboundToken: FRIEND_TOKEN, inboundTokenHash: '00' } } });
        const hooked = await alex.call('POST', '/api/write-mode', { movieLibraryId: lib('Movies').id, tvLibraryId: lib('Shows').id });
        assert.equal(hooked.body.sync.pointers.written, 2, JSON.stringify(hooked.body));
        const pointerItems = await waitFor('2 pointer items', async () => {
          const found = (await items()).filter(under(root));
          return found.length === 2 ? found : undefined;
        });
        const inceptionPointerId = named(pointerItems, 'Inception')!.Id;
        await post(`/Users/${admin.userId}/FavoriteItems/${inceptionPointerId}`);
        await post(`/Users/${admin.userId}/Items/${named(pointerItems, 'Lost')!.Id}/UserData`, { PlaybackPositionTicks: 5_000_000 });

        // Copied because they are hearted and being watched; once the server has the copies, their pointers go.
        assert.equal((await alex.call('POST', '/api/settings', { save: { enabled: true } })).status, 200);
        await sync();
        await waitFor('both copies saved', async () => ((await records()).filter((r) => r.status.state === 'saved').length === 2 ? true : undefined), 60_000);
        assert.deepEqual((await kept()).sort(), [
          [keyOf(inception), 'hearted', 'Removed when you un-heart it'],
          [keyOf(lost), 'watching', 'Removed after you finish it, or after 30 days without playing'],
        ].sort());
        await waitFor('the server to index both copies', async () => ((await items()).filter(under(saveRoot)).length === 2 ? true : undefined));
        await sync();
        assert.deepEqual(alex.store.pointers(), [], 'the copies replaced their pointers');
        const copies = await waitFor('the pointers to leave the server', async () => {
          const all = await items();
          return all.some(under(root)) ? undefined : all.filter(under(saveRoot));
        });
        const inceptionCopy = named(copies, 'Inception')!;
        const lostCopy = named(copies, 'Lost')!;
        assert.deepEqual([(await userData(inceptionCopy.Id)).IsFavorite, (await userData(lostCopy.Id)).PlaybackPositionTicks], [true, 5_000_000], 'the heart and position are on the copies');
        for (let i = 0; i < 2; i++) assert.equal((await sync()).keep, undefined, 'still hearted and being watched: both stay');

        // The heart goes (Emby sets and clears a heart only with the FavoriteItems call).
        if (kind === 'emby') await send('DELETE', `/Users/${admin.userId}/FavoriteItems/${inceptionCopy.Id}`);
        else await post(`/Users/${admin.userId}/Items/${inceptionCopy.Id}/UserData`, { IsFavorite: false });
        assert.equal((await userData(inceptionCopy.Id)).IsFavorite, false);
        const unhearted = Date.now();
        const decided = await sync();
        assert.deepEqual(decided.keep, { removing: 1, forever: 0 }, JSON.stringify(decided));
        assert.ok(existsSync(files.inception), 'the sync that decides deletes nothing');
        await waitFor('the movie copy to go and its pointer to come back', async () => (!existsSync(files.inception) && hasPointer(keyOf(inception)) ? true : undefined), 60_000).catch(explain);
        t.diagnostic(`${kind}: un-hearted copy removed ${Date.now() - unhearted} ms after the heart went`);
        assert.ok(existsSync(pointerFiles.inception), 'the pointer file is back');
        assert.equal(existsSync(dirname(files.inception)), false, "the copy's folder went with it");
        assert.deepEqual((await records()).map((r) => r.itemKey), [keyOf(lost)]);
        // Jellyfin may give the pointer back its old item, heart and all: the next sync writes the copy's state over it.
        const back = await waitFor('the server to list the pointer, not the copy, with no heart', async () => {
          await sync();
          const all = await items();
          const pointer = named(all.filter(under(root)), 'Inception');
          if (!pointer || named(all.filter(under(saveRoot)), 'Inception')) return undefined;
          return (await userData(pointer.Id)).IsFavorite === true ? undefined : pointer;
        }).catch(explain);
        t.diagnostic(`${kind}: the pointer came back as ${back.Id === inceptionPointerId ? 'the same item it was before the copy' : 'a new item'}`);
        assert.deepEqual((await records()).map((r) => r.itemKey), [keyOf(lost)], 'not copied again');
        assert.ok(existsSync(files.lost), 'the episode is still being watched');

        // The episode is played to the end.
        await post(`/Users/${admin.userId}/Items/${lostCopy.Id}/UserData`, { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: new Date().toISOString() });
        assert.equal((await userData(lostCopy.Id)).Played, true);
        const finished = await sync();
        assert.deepEqual(finished.keep, { removing: 1, forever: 0 }, JSON.stringify(finished));
        await waitFor('the episode copy to go and its pointer to come back', async () => (!existsSync(files.lost) && hasPointer(keyOf(lost)) ? true : undefined), 60_000).catch(explain);
        assert.ok(existsSync(pointerFiles.lost));
        assert.deepEqual(await records(), []);
        const lostBack = await waitFor('the server to list the episode pointer, played', async () => {
          await sync();
          const all = await items();
          const pointer = named(all.filter(under(root)), 'Lost');
          if (!pointer || named(all.filter(under(saveRoot)), 'Lost')) return undefined;
          return (await userData(pointer.Id)).Played === true ? pointer : undefined;
        }).catch(explain);
        t.diagnostic(`${kind}: the episode pointer ${lostBack.Id} shows it played`);

        const streams = friend.streams.length;
        for (let i = 0; i < 2; i++) await sync();
        assert.deepEqual([await records(), friend.streams.length, await kept()], [[], streams, []], 'nothing is copied again');
      } finally {
        await alex.close();
        await friend.close();
      }
    });
  });
}
