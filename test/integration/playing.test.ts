import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { SaveRecord, ServerKind } from '../../src/domain.ts';
import { authenticate } from '../../src/mediaserver.ts';
import { startMediaPeer } from '../fakes/mediaPeer.ts';
import { asFriend, FRIEND_TOKEN, friendMovie, keyOf, startFakeFriend } from '../fakes/friend.ts';

// "What About Bob?" (owner, 2026-12-20): played from the friend's stream, saved while it played, watched to the end.
// The saved copy is scanned in part way through. The item being played stays until the player stops; then the copy
// takes its place with what the player recorded at the end (test/servers/playing-probe.ts has what each server does
// when the playing item goes instead).

const run = promisify(execFile);
const SERVERS = new URL('../servers/', import.meta.url).pathname;
const HARNESS = existsSync(`${SERVERS}up.sh`);
const SCRATCH = process.env.MEDIAPEER_STEP3_SCRATCH ?? '/mnt/cachessd/projects/.mediapeer-step3-scratch';
const CACHE = process.env.MEDIAPEER_TEST_CACHE ?? '/mnt/cachessd/projects/.mediapeer-test-cache';
const MINUTE = 600_000_000;

type Harness = { kind: ServerKind; url: string; adminUser: string; adminPassword: string; libraries: { name: string; id: string }[] };
type UserData = { IsFavorite?: boolean; PlaybackPositionTicks?: number; Played?: boolean };
type RawItem = { Id: string; Name: string; Type: string; Path?: string; UserData?: UserData };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

for (const kind of ['emby', 'jellyfin'] as ServerKind[]) {
  describe(`${kind} test server: a title being played is never swapped under the player`, { skip: HARNESS ? false : 'test/servers/up.sh is missing' }, () => {
    let server: Harness;
    let admin: { token: string; userId: string };
    let scratch: string;
    const lib = (name: string) => server.libraries.find((l) => l.name === name)!;
    // The player is an app on the admin's account, as the owner's Emby app was.
    const auth = (token: string, device = 'test') => ({ 'X-Emby-Token': token, Authorization: `MediaBrowser Client="test", Device="${device}", DeviceId="${device}", Version="1", Token="${token}"` });
    const send = async (method: string, path: string, body?: unknown, device?: string) =>
      fetch(server.url + path, { method, headers: { ...auth(admin.token, device), 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const get = async (path: string): Promise<any> => {
      const res = await send('GET', path);
      assert.equal(res.status, 200, `GET ${path}`);
      return res.json();
    };
    const post = async (path: string, body?: unknown) => {
      const res = await send('POST', path, body);
      assert.ok(res.ok, `POST ${path}: ${res.status}`);
    };
    const player = (what: 'Playing' | 'Playing/Stopped', itemId: string, minutes: number) =>
      send('POST', `/Sessions/${what}`, { ItemId: itemId, MediaSourceId: itemId, PositionTicks: minutes * MINUTE, PlaySessionId: 'bob', CanSeek: true, IsPaused: false, PlayMethod: 'DirectStream' }, 'player');
    const items = async (): Promise<RawItem[]> => (await get('/Items?Recursive=true&IncludeItemTypes=Movie,Episode&Fields=Path')).Items;
    const userData = async (id: string): Promise<UserData | undefined> => {
      const res = await send('GET', `/Users/${admin.userId}/Items/${id}`);
      return res.status === 200 ? ((await res.json()) as RawItem).UserData : undefined;
    };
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
      scratch = mkdtempSync(join(SCRATCH, `${kind}-playing-`));
    });

    after(async () => {
      await run('bash', [`${SERVERS}down.sh`, kind], { timeout: 120_000 });
      rmSync(scratch, { recursive: true, force: true });
    });

    test('the copy saved while the friend\'s stream plays waits for the player to stop, which the server records; then the title shows played', async (t) => {
      const clip = new Uint8Array(readFileSync(join(CACHE, 'seed', 'clip.mkv')));
      const bob = friendMovie('What About Bob?', 1991, '10276', { container: 'mkv' });
      const friend = await startFakeFriend([{ item: bob, file: { bytes: clip } }]);
      const root = join(scratch, 'pointers');
      const saveRoot = join(scratch, 'saved');
      const ours = await startMediaPeer('Ours', { pointers: { root, rootOnServer: root }, saves: { root: saveRoot, rootOnServer: saveRoot }, dir: join(scratch, 'data') });
      const under = (dir: string) => (i: RawItem) => (i.Path ?? '').startsWith(`${dir}/`);
      const sync = async () => (await ours.call('POST', '/api/sync')).body;
      const records = async (): Promise<SaveRecord[]> => (await ours.call('GET', '/api/saves')).body.saves;
      const hasPointer = () => ours.store.pointers().some((p) => p.itemKey === keyOf(bob));
      try {
        await post('/Auth/Keys?App=AdminTest');
        const adminKey = ((await get('/Auth/Keys')).Items as { AppName: string; AccessToken: string }[]).find((k) => k.AppName === 'AdminTest')!.AccessToken;
        assert.equal((await ours.link({ kind, url: server.url, adminKey, sharedLibraryIds: [lib('Movies').id, lib('Shows').id] })).status, 200);
        ours.store.put({ friends: [asFriend({ name: 'Friend', url: friend.url, outboundToken: FRIEND_TOKEN, inboundTokenHash: '00' })] });
        const hooked = await ours.call('POST', '/api/write-mode', { movieLibraryId: lib('Movies').id, tvLibraryId: lib('Shows').id });
        assert.equal(hooked.body.sync.pointers.written, 1, JSON.stringify(hooked.body));
        const pointer = await waitFor('the pointer item', async () => (await items()).find(under(root)));

        // Playing from the friend's stream, paused at 15 minutes: the server records the position, not played.
        assert.equal((await player('Playing', pointer.Id, 0)).status, 204);
        await post(`/Users/${admin.userId}/Items/${pointer.Id}/UserData`, { PlaybackPositionTicks: 15 * MINUTE });
        assert.equal((await ours.call('POST', '/api/settings', { save: { enabled: true } })).status, 200);
        await sync();
        // Being watched, it is copied; whole, it waits beside its place while the player plays.
        await waitFor('the copy to come in whole', async () => {
          const s = (await records()).find((r) => r.itemKey === keyOf(bob))?.status;
          return s?.state === 'copying' && s.bytes === clip.length && s.total === clip.length ? true : undefined;
        }, 60_000);
        assert.equal((await player('Playing', pointer.Id, 15)).status, 204);
        for (let i = 0; i < 2; i++) {
          await sync();
          assert.ok(hasPointer() && existsSync(join(root, 'Movies', 'What About Bob (1991) [tmdbid-10276]', 'What About Bob (1991).strm')), 'the pointer being played stays');
          assert.equal(existsSync(join(saveRoot, 'Movies', 'What About Bob (1991) [tmdbid-10276]', 'What About Bob (1991).mkv')), false, 'the copy is not in place');
        }
        await sleep(3000);
        assert.deepEqual([(await items()).filter(under(saveRoot)).length, (await userData(pointer.Id))?.Played], [0, false], 'the server has only the item being played');

        // The end: the server records it on the item that is still there.
        const stopped = await player('Playing/Stopped', pointer.Id, 99);
        assert.equal(stopped.status, 204, `the server took the end of play: ${await stopped.text()}`);
        assert.equal((await userData(pointer.Id))?.Played, true);

        // Stopped, the copy lands and takes the pointer's place with what the player recorded: played, so it goes back
        // to streaming, and the title shows played.
        const ended = await waitFor('the title to show played and its copy to be let go', async () => {
          await sync();
          const removed = ours.store.removed.all().find((x) => x.itemKey === keyOf(bob));
          const copy = (await items()).find(under(saveRoot));
          const onCopy = copy && (await userData(copy.Id))?.Played;
          return removed?.why === 'watched' || ((await records()).find((x) => x.itemKey === keyOf(bob))?.status.state === 'removing' && onCopy) ? { removed: removed?.why, copyPlayed: onCopy } : undefined;
        });
        t.diagnostic(`${kind}: after the stop, ${JSON.stringify(ended)}`);
        assert.ok(!(await records()).some((r) => r.itemKey === keyOf(bob) && r.status.state === 'saved'), 'no longer kept "Until watched"');
      } finally {
        await ours.close();
        await friend.close();
      }
    });
  });
}
