import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { SaveRecord, SaveStatus, ServerKind } from '../../src/domain.ts';
import { retryDelay, speedometer } from '../../src/saver.ts';
import type { Disk } from '../../src/saver.ts';
import type { KeptRow, View } from '../../src/view.ts';
import { openStore } from '../../src/store.ts';
import { eventually, startMediaPeer } from '../fakes/mediaPeer.ts';
import { asFriend, FRIEND_TOKEN, friendEpisode, friendMovie, keyOf, startFakeFriend } from '../fakes/friend.ts';
import type { FriendTitle } from '../fakes/friend.ts';
import { LIBS, rawEpisode, rawMovie, rawSeason, rawSeries, startFakeMediaServer } from '../fakes/mediaServer.ts';
import type { FakeItem } from '../fakes/mediaServer.ts';

const ON_SERVER = '/data/mediapeer';
const SAVED_ON_SERVER = '/data/saved';
const HOOK = { movieLibraryId: LIBS.movies.itemId, tvLibraryId: LIBS.shows.itemId };
const bytes = (n: number, seed: number) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + seed) % 256);

const UP = friendMovie('Up', 2009, '14160', { container: 'mkv' });
const UP_PATH = 'Movies/Up (2009) [tmdbid-14160]/Up (2009).mkv';
const UP_FILE = bytes(5000, 1);

type Options = { statfs?: (path: string) => Disk; noSaveFolder?: boolean; kind?: ServerKind; handoverMs?: number };

async function scenario(titles: FriendTitle[], opts: Options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-saver-'));
  const friend = await startFakeFriend(titles);
  const own = await startFakeMediaServer({ kind: opts.kind ?? 'emby', libraries: [LIBS.movies, LIBS.shows], items: [] });
  const pointers = { root: join(dir, 'pointers'), rootOnServer: ON_SERVER };
  const saves = { root: join(dir, 'saves'), rootOnServer: SAVED_ON_SERVER };
  const data = join(dir, 'data');
  const start = () => startMediaPeer('Alex', { pointers, saves: opts.noSaveFolder ? undefined : saves, statfs: opts.statfs, dir: data, handoverMs: opts.handoverMs });
  let alex = await start();
  const login = { kind: own.kind, url: own.url, adminUser: own.admin.name, adminPassword: own.admin.password, sharedLibraryIds: [LIBS.movies.itemId, LIBS.shows.itemId] };
  assert.equal((await alex.call('POST', '/api/setup/server', login)).status, 200);
  alex.store.put({ friends: [asFriend({ name: 'Sam', url: friend.url, outboundToken: FRIEND_TOKEN, inboundTokenHash: '00' })] });
  const hooked = await alex.call('POST', '/api/write-mode', HOOK);
  assert.equal(hooked.status, 200, JSON.stringify(hooked.body));
  const series = new Map<string, FakeItem>();

  return {
    friend,
    own,
    saves,
    get alex() {
      return alex;
    },
    // The own server after a scan: an item at the pointer's (or saved copy's) path, with the friend's ids.
    // A show gets one series item per folder it is in, as on the real servers.
    scanned(key: string, root = ON_SERVER, relPath = alex.store.pointers().find((p) => p.itemKey === key)!.relPath): FakeItem {
      const item = friend.titles.get(key)!.item;
      let raw: FakeItem;
      if (item.kind === 'movie') raw = rawMovie(LIBS.movies, item.title, item.year!, { Tmdb: item.ids.tmdb! }, { Path: `${root}/${relPath}` });
      else {
        const showKey = `${root}|${item.series.ids.tvdb!}`;
        const show = series.get(showKey) ?? rawSeries(LIBS.shows, item.series.title, item.series.year!, { Tvdb: item.series.ids.tvdb! });
        if (!series.has(showKey)) (series.set(showKey, show), own.items.push(show));
        raw = rawEpisode(show, item.season, item.episode, { Path: `${root}/${relPath}` });
      }
      own.items.push(raw);
      return raw;
    },
    seriesItem: (tvdb: string) => series.get(`${ON_SERVER}|${tvdb}`)!,
    async saves_(): Promise<{ protected: { itemKey: string; reasons: string[] }[]; saves: SaveRecord[] }> {
      return (await alex.call('GET', '/api/saves')).body;
    },
    async status(key: string): Promise<SaveStatus | undefined> {
      return (await this.saves_()).saves.find((r) => r.itemKey === key)?.status;
    },
    async until(key: string, state: SaveStatus['state'], also: (s: SaveStatus) => boolean = () => true): Promise<SaveStatus> {
      return eventually(async () => {
        const s = await this.status(key);
        return s?.state === state && also(s) ? s : undefined;
      });
    },
    settings: (body: unknown) => alex.call('POST', '/api/settings', body),
    savedFile: (relPath: string) => join(saves.root, relPath),
    partFile: (relPath: string) => join(saves.root, dirname(relPath), `.${relPath.split('/').at(-1)}.mediapeer-part`),
    // Stop MediaPeer, change its data as a crash would have left it, and start it again.
    async whileStopped(change: (store: ReturnType<typeof openStore>) => void) {
      await alex.close();
      const store = openStore(data);
      change(store);
      store.close();
      alex = await start();
    },
    restart: async () => {
      await alex.close();
      alex = await start();
    },
    close: async () => {
      await alex.close();
      await friend.close();
      await own.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

for (const kind of ['emby', 'jellyfin'] as ServerKind[]) test(`${kind}: a hearted pointer movie and a part-watched pointer episode are copied, checked, scanned in, and their pointers go at the next sync with the heart and position moved onto the copies; unhook leaves the copies`, async () => {
  const episode = friendEpisode('Lost', 2004, '73739', 1, 1, { container: 'mp4' });
  const t = await scenario([{ item: UP, file: { bytes: UP_FILE } }, { item: episode, file: { bytes: bytes(3000, 2), contentType: 'video/mp4' } }, { item: friendMovie('Heat', 1995, '949') }], { kind });
  const lostPath = 'TV/Lost (2004) [tvdbid-73739]/Season 01/Lost (2004) - S01E01.mp4';
  try {
    assert.deepEqual(t.own.locations.get(LIBS.movies.itemId), ['/media/Movies', `${ON_SERVER}/Movies`, `${SAVED_ON_SERVER}/Movies`], 'saved copies go in the same libraries');
    assert.deepEqual(t.own.locations.get(LIBS.shows.itemId), ['/media/Shows', `${ON_SERVER}/TV`, `${SAVED_ON_SERVER}/TV`]);
    const owner = t.own.owner.Id;
    const watched = '2026-12-01T20:00:00.0000000Z';
    t.own.setUserData(owner, t.scanned(keyOf(UP)).Id, { IsFavorite: true });
    t.own.setUserData(owner, t.scanned(keyOf(episode)).Id, { PlaybackPositionTicks: 12_000_000_000, PlayCount: 1, LastPlayedDate: watched });
    t.scanned('movie:tmdb:949');

    const off = await t.alex.call('POST', '/api/sync');
    assert.deepEqual(off.body.protect, { ok: true, protected: 2, queued: 0, dropped: 0 }, 'Copy right away is off by default');
    const scans = () => t.own.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/Refresh')).map((r) => r.path);
    const scansBefore = scans().length;
    assert.equal((await t.settings({ save: { enabled: true } })).status, 200);
    await t.until(keyOf(UP), 'saved');
    await t.until(keyOf(episode), 'saved');

    const listed = await t.saves_();
    assert.deepEqual(listed.protected.map((p) => [p.itemKey, p.reasons]), [[keyOf(UP), ['hearted']], [keyOf(episode), ['watching']]]);
    assert.deepEqual(listed.saves.map((r) => [r.itemKey, r.relPath, r.by, r.status.state === 'saved' && r.status.bytes]), [
      [keyOf(episode), lostPath, 'protected', 3000],
      [keyOf(UP), UP_PATH, 'protected', 5000],
    ]);
    assert.deepEqual(new Uint8Array(readFileSync(t.savedFile(UP_PATH))), UP_FILE);
    assert.equal(readFileSync(t.savedFile(lostPath)).length, 3000);
    const view = (await t.alex.call('GET', '/api/view')).body;
    assert.deepEqual(view.kept.map((r: KeptRow) => [r.title, r.showKey, r.reasons, r.copy.state === 'saved' && r.copy.bytes]).sort(), [
      ['Lost (2004) - S01E01', 'show:tvdb:73739', ['watching'], 3000],
      ['Up (2009)', undefined, ['hearted'], 5000],
    ]);
    assert.deepEqual([view.saving.folderSet, view.saving.usedBytes], [true, 8000]);
    assert.deepEqual(readdirSync(dirname(t.savedFile(UP_PATH))), ['Up (2009).mkv'], 'no part file left');
    const libraryScans = (id: string) => scans().slice(scansBefore).includes(`/Items/${id}/Refresh`);
    await eventually(async () => (libraryScans(LIBS.movies.itemId) && libraryScans(LIBS.shows.itemId) ? true : undefined));

    const upCopy = t.scanned(keyOf(UP), SAVED_ON_SERVER, UP_PATH);
    const lostCopy = t.scanned(keyOf(episode), SAVED_ON_SERVER, lostPath);
    const next = await t.alex.call('POST', '/api/sync');
    assert.deepEqual(t.alex.store.pointers().map((p) => p.itemKey), ['movie:tmdb:949'], 'the saved copies count as owned, so their pointers go');
    assert.deepEqual(next.body.carry, { ok: true, taken: 2, carried: 2, waiting: 0 });
    assert.equal(t.own.userDataOf(owner, upCopy.Id).IsFavorite, true, 'the heart is on the saved copy');
    assert.deepEqual(t.own.userDataOf(owner, lostCopy.Id), { Played: false, PlayCount: 1, PlaybackPositionTicks: 12_000_000_000, LastPlayedDate: watched, ...(kind === 'jellyfin' && { IsFavorite: false }) });
    assert.deepEqual(next.body.protect, { ok: true, protected: 0, queued: 0, dropped: 0 });
    assert.equal((await t.saves_()).saves.length, 2, 'a finished save is kept');

    const unhooked = await t.alex.call('POST', '/api/unhook');
    assert.equal(unhooked.status, 200);
    assert.deepEqual(t.own.locations.get(LIBS.movies.itemId), ['/media/Movies', `${SAVED_ON_SERVER}/Movies`], 'unhook takes the pointer folder, not the saved one');
    assert.deepEqual(t.own.locations.get(LIBS.shows.itemId), ['/media/Shows', `${SAVED_ON_SERVER}/TV`]);
    assert.deepEqual(new Uint8Array(readFileSync(t.savedFile(UP_PATH))), UP_FILE);
    assert.ok(existsSync(t.savedFile(lostPath)));
  } finally {
    await t.close();
  }
});

test("hearts and watching count only from the server's administrators unless Settings names users; a series or season heart covers its pointer episodes", async () => {
  const eps = [friendEpisode('Lost', 2004, '73739', 1, 1), friendEpisode('Lost', 2004, '73739', 2, 1), friendEpisode('Monk', 2002, '78490', 2, 1), friendEpisode('Bones', 2005, '75682', 1, 1)];
  const t = await scenario(eps.map((item) => ({ item })));
  try {
    for (const e of eps) t.scanned(keyOf(e));
    const owner = t.own.owner.Id;
    const kid = { Id: 'b'.repeat(32), Name: 'kid', password: '', Policy: { IsAdministrator: false, EnableAllFolders: true } };
    t.own.users.push(kid);
    t.own.setUserData(kid.Id, t.seriesItem('75682').Id, { IsFavorite: true });
    const lostSeason2 = rawSeason(t.seriesItem('73739'), 2);
    t.own.items.push(lostSeason2);
    t.own.setUserData(owner, lostSeason2.Id, { IsFavorite: true });
    const ownMonk = rawEpisode(t.seriesItem('78490'), 1, 5);
    const oldBones = rawEpisode(t.seriesItem('75682'), 1, 9);
    t.own.items.push(ownMonk, oldBones);
    t.own.setUserData(owner, ownMonk.Id, { Played: true, LastPlayedDate: new Date(Date.now() - 2 * 86_400_000).toISOString() });
    t.own.setUserData(owner, oldBones.Id, { Played: true, LastPlayedDate: new Date(Date.now() - 40 * 86_400_000).toISOString() });

    await t.alex.call('POST', '/api/sync');
    assert.deepEqual((await t.saves_()).protected.map((p) => [p.itemKey, p.reasons]), [
      ['episode:tvdb:73739:2:1', ['hearted']],
      ['episode:tvdb:78490:2:1', ['watching']],
    ], "Lost season 2 is hearted; Monk was played 2 days ago; Bones 40 days ago is not being watched, and the kid's heart does not count");

    assert.equal((await t.settings({ protect: { userIds: [kid.Id] } })).status, 200);
    await t.alex.call('POST', '/api/sync');
    assert.deepEqual((await t.saves_()).protected.map((p) => p.itemKey), ['episode:tvdb:75682:1:1'], 'only the named user counts now');
    assert.equal((await t.settings({ protect: { userIds: null } })).status, 200);
    assert.deepEqual((await t.alex.call('GET', '/api/settings')).body.protect, { hearted: true, watching: true });
  } finally {
    await t.close();
  }
});

test('with Copy right away off, or hearts off, nothing is queued; turning them on queues it', async () => {
  const t = await scenario([{ item: UP, file: { bytes: UP_FILE } }]);
  try {
    t.own.setUserData(t.own.owner.Id, t.scanned(keyOf(UP)).Id, { IsFavorite: true });
    assert.equal((await t.settings({ protect: { hearted: false } })).status, 200);
    const off = await t.alex.call('POST', '/api/sync');
    assert.deepEqual(off.body.protect, { ok: true, protected: 0, queued: 0, dropped: 0 });
    await t.settings({ protect: { hearted: true } });
    assert.deepEqual((await t.alex.call('POST', '/api/sync')).body.protect, { ok: true, protected: 1, queued: 0, dropped: 0 });
    assert.deepEqual((await t.saves_()).saves, []);
    assert.equal(t.friend.streams.length, 0);
    await t.settings({ save: { enabled: true } });
    await t.until(keyOf(UP), 'saved');
  } finally {
    await t.close();
  }
});

test('a copy stopped half way resumes from its part file with a range request after a restart', async () => {
  const file = bytes(200_000, 3);
  const t = await scenario([{ item: UP, file: { bytes: file, slow: true } }]);
  try {
    assert.equal((await t.alex.call('POST', '/api/saves', { itemKey: keyOf(UP) })).status, 200);
    await eventually(async () => (existsSync(t.partFile(UP_PATH)) && readFileSync(t.partFile(UP_PATH)).length > 20_000 ? true : undefined));
    await t.restart();
    await t.until(keyOf(UP), 'saved');
    assert.deepEqual(new Uint8Array(readFileSync(t.savedFile(UP_PATH))), file);
    assert.equal(t.friend.streams.length, 2);
    assert.equal(t.friend.streams[0]!.range, 'bytes=0-');
    const resumedAt = Number(/^bytes=(\d+)-$/.exec(t.friend.streams[1]!.range!)![1]);
    assert.ok(resumedAt > 20_000 && resumedAt < file.length, `resumed at ${resumedAt}`);
  } finally {
    await t.close();
  }
});

test('after a crash, a copy resumes from its last checkpoint, not from the torn end of the part file', async () => {
  const t = await scenario([{ item: UP, file: { bytes: UP_FILE } }]);
  try {
    await t.whileStopped((store) => {
      store.saves.put({ itemKey: keyOf(UP), relPath: UP_PATH, reasons: [], by: 'manual', createdAt: new Date().toISOString(), status: { state: 'copying', bytes: 1000, total: 5000 } });
      mkdirSync(dirname(t.partFile(UP_PATH)), { recursive: true });
      writeFileSync(t.partFile(UP_PATH), Buffer.concat([UP_FILE.subarray(0, 1000), Buffer.alloc(700)]));
    });
    await t.until(keyOf(UP), 'saved');
    assert.deepEqual(t.friend.streams.map((s) => s.range), ['bytes=1000-']);
    assert.deepEqual(new Uint8Array(readFileSync(t.savedFile(UP_PATH))), UP_FILE);
  } finally {
    await t.close();
  }
});

// A copy of a title two friends have, with a part file from one of them, as a stop left it.
async function partFrom(from: 'Sam' | 'Riley', samOnline: boolean) {
  const RILEY_FILE = bytes(6000, 9);
  const t = await scenario([{ item: UP, file: { bytes: UP_FILE } }]);
  const riley = await startFakeFriend([{ item: UP, file: { bytes: RILEY_FILE } }]);
  const [SAM] = t.alex.store.get('friends');
  const RILEY = asFriend({ id: '5a000002', name: 'Riley', url: riley.url, outboundToken: FRIEND_TOKEN, inboundTokenHash: '01' });
  t.alex.store.put({ friends: [SAM!, RILEY] });
  assert.equal((await t.alex.call('POST', '/api/sync')).status, 200);
  if (!samOnline) await t.friend.goOffline();
  await t.whileStopped((store) => {
    const status = { state: 'copying' as const, bytes: 1000, total: 5000 };
    store.saves.put({ itemKey: keyOf(UP), relPath: UP_PATH, reasons: [], by: 'manual', createdAt: new Date().toISOString(), status, partFrom: (from === 'Sam' ? SAM! : RILEY).id });
    mkdirSync(dirname(t.partFile(UP_PATH)), { recursive: true });
    writeFileSync(t.partFile(UP_PATH), (from === 'Sam' ? UP_FILE : RILEY_FILE).subarray(0, 1000));
  });
  return { t, riley, RILEY_FILE, close: async () => (await riley.close(), await t.close()) };
}

test("a part file from a friend that is offline is not resumed from another friend's file: the copy starts over from them", async () => {
  const { t, riley, RILEY_FILE, close } = await partFrom('Sam', false);
  try {
    await t.until(keyOf(UP), 'saved');
    assert.deepEqual(riley.streams.map((s) => s.range), ['bytes=0-']);
    assert.deepEqual(new Uint8Array(readFileSync(t.savedFile(UP_PATH))), RILEY_FILE);
    assert.equal(t.alex.store.saves.get(keyOf(UP))!.partFrom, undefined);
  } finally {
    await close();
  }
});

test('a part file resumes from the friend it came from, asked before the others', async () => {
  const { t, riley, RILEY_FILE, close } = await partFrom('Riley', true);
  try {
    await t.until(keyOf(UP), 'saved');
    assert.deepEqual(riley.streams.map((s) => s.range), ['bytes=1000-']);
    assert.deepEqual(t.friend.streams, []);
    assert.deepEqual(new Uint8Array(readFileSync(t.savedFile(UP_PATH))), RILEY_FILE);
  } finally {
    await close();
  }
});

test('a friend that answers a range request with the whole file: the copy starts over and comes out whole', async () => {
  const t = await scenario([{ item: UP, file: { bytes: UP_FILE, ignoreRange: true } }]);
  try {
    await t.whileStopped((store) => {
      store.saves.put({ itemKey: keyOf(UP), relPath: UP_PATH, reasons: [], by: 'manual', createdAt: new Date().toISOString(), status: { state: 'copying', bytes: 1000, total: 5000 } });
      mkdirSync(dirname(t.partFile(UP_PATH)), { recursive: true });
      writeFileSync(t.partFile(UP_PATH), UP_FILE.subarray(0, 1000));
    });
    await t.until(keyOf(UP), 'saved');
    assert.deepEqual(new Uint8Array(readFileSync(t.savedFile(UP_PATH))), UP_FILE);
  } finally {
    await t.close();
  }
});

test('a copy whose size does not match the friend file fails and leaves no file behind', async () => {
  const t = await scenario([{ item: UP, file: { bytes: UP_FILE, claimTotal: 5100 } }]);
  try {
    await t.alex.call('POST', '/api/saves', { itemKey: keyOf(UP) });
    const failed = await t.until(keyOf(UP), 'failed');
    assert.match(failed.state === 'failed' ? failed.error : '', /5000 bytes.*5100/);
    assert.equal(existsSync(t.savedFile(UP_PATH)), false);
    assert.equal(existsSync(t.partFile(UP_PATH)), false);
  } finally {
    await t.close();
  }
});

test('over the space limit or under the free-space floor a copy waits, deletes nothing, and goes ahead when there is room', async () => {
  const disk = { size: 100_000, free: 30_000 };
  const heat = friendMovie('Heat', 1995, '949');
  const heatPath = 'Movies/Heat (1995) [tmdbid-949]/Heat (1995).mkv';
  const t = await scenario([{ item: UP, file: { bytes: UP_FILE } }, { item: heat, file: { bytes: bytes(4000, 4) } }], { statfs: () => disk });
  try {
    await t.settings({ save: { limitBytes: 7000 } });
    await t.alex.call('POST', '/api/saves', { itemKey: keyOf(UP) });
    await t.until(keyOf(UP), 'saved');
    await t.alex.call('POST', '/api/saves', { itemKey: keyOf(heat) });
    const over = await t.until(keyOf(heat), 'waiting-space');
    assert.match(over.state === 'waiting-space' ? over.why : '', /limit/);
    assert.equal(over.state === 'waiting-space' && over.need, 4000);
    assert.deepEqual(new Uint8Array(readFileSync(t.savedFile(UP_PATH))), UP_FILE, 'never deletes to make room');

    disk.free = 18_000;
    await t.settings({ save: { limitBytes: null } });
    const low = await t.until(keyOf(heat), 'waiting-space', (s) => s.state === 'waiting-space' && !/limit/.test(s.why));
    assert.match(low.state === 'waiting-space' ? low.why : '', /15% free/, 'Unlimited still keeps 15% of the disk free');
    assert.equal(existsSync(t.savedFile(heatPath)), false);

    disk.free = 19_000;
    await t.settings({});
    await t.until(keyOf(heat), 'saved');
  } finally {
    await t.close();
  }
});

test('with the friend offline a copy fails with a retry time, and goes through once the friend is back', async () => {
  const t = await scenario([{ item: UP, file: { bytes: UP_FILE } }]);
  try {
    await t.friend.goOffline();
    const before = Date.now();
    await t.alex.call('POST', '/api/saves', { itemKey: keyOf(UP) });
    const failed = await t.until(keyOf(UP), 'failed');
    assert.ok(failed.state === 'failed');
    assert.equal(failed.attempts, 1);
    assert.match(failed.error, /Sam's MediaPeer is offline/);
    const wait = Date.parse(failed.retryAt) - before;
    assert.ok(wait >= 5 * 60_000 - 1000 && wait <= 5 * 60_000 + 5000, `retries in ${wait} ms`);
    assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 10].map(retryDelay).map((ms) => ms / 60_000), [5, 10, 20, 40, 80, 160, 320, 360], 'doubling from 5 minutes, at most 6 hours');

    await t.friend.comeBack();
    await t.alex.call('POST', '/api/saves', { itemKey: keyOf(UP) });
    await t.until(keyOf(UP), 'saved');
    assert.deepEqual(new Uint8Array(readFileSync(t.savedFile(UP_PATH))), UP_FILE);
  } finally {
    await t.close();
  }
});

test("the speed is bytes a second over the last 10 s, unknown for the first second, and falls to 0 while nothing arrives", () => {
  let now = 0;
  const speed = speedometer(() => now);
  speed.add(5_000);
  now = 500;
  speed.add(505_000);
  assert.equal(speed.perSec(), undefined, 'half a second in: not measured yet');
  for (; now <= 20_000; now += 100) speed.add(5_000 + now * 1000);
  now -= 100;
  assert.equal(speed.perSec(), 1_000_000);
  for (let at = now; at <= now + 5_000; at += 100) speed.add(5_000 + now * 1000 + (at - now) * 3000);
  now += 5_000;
  const mixed = speed.perSec()!;
  assert.ok(mixed > 1.95e6 && mixed < 2.05e6, `the last 10 s, half at 1 MB/s and half at 3 MB/s, from samples 250 ms apart: ${mixed}`);
  now += 11_000;
  assert.equal(speed.perSec(), 0, 'nothing for 11 s');
});

test("the page sees a copy's bytes and speed as they come, from the saver's memory, with no wait for the next checkpoint", async () => {
  const file = bytes(300_000, 4);
  const t = await scenario([{ item: UP, file: { bytes: file, slow: true } }]);
  try {
    assert.equal((await t.alex.call('POST', '/api/saves', { itemKey: keyOf(UP) })).status, 200);
    const view = async () => (await t.alex.call('GET', '/api/view')).body as View;
    const moving = await eventually(async () => {
      const v = await view();
      const copy = v.kept.find((r) => r.itemKey === keyOf(UP))?.copy;
      return copy?.state === 'copying' && copy.bytes > 0 && copy.bytesPerSec ? { v, copy } : undefined;
    });
    assert.equal(moving.copy.total, file.length);
    assert.ok(moving.copy.bytes < file.length);
    const stored = await t.status(keyOf(UP));
    assert.ok(stored?.state === 'copying' && stored.bytes < moving.copy.bytes, `the record holds ${JSON.stringify(stored)}, as of its last checkpoint`);
    assert.deepEqual(moving.v.copyRun?.all && { ...moving.v.copyRun.all, bytes: 0, bytesPerSec: 0 }, { copies: 1, landed: 0, bytes: 0, total: file.length, estimated: false, bytesPerSec: 0 });
    await t.until(keyOf(UP), 'saved');
    assert.equal((await view()).copyRun, null, 'once the queue is empty the run is over');
  } finally {
    await t.close();
  }
});

test('a manual save works with Copy right away off; an unknown key, a bad body, or no save folder are refused', async () => {
  const t = await scenario([{ item: UP, file: { bytes: UP_FILE } }]);
  const bare = await scenario([{ item: UP, file: { bytes: UP_FILE } }], { noSaveFolder: true });
  try {
    const saved = await t.alex.call('POST', '/api/saves', { itemKey: keyOf(UP) });
    assert.equal(saved.status, 200);
    assert.deepEqual([saved.body.by, saved.body.relPath, saved.body.status], ['manual', UP_PATH, { state: 'queued' }]);
    await t.until(keyOf(UP), 'saved');
    assert.equal((await t.alex.call('POST', '/api/saves', { itemKey: 'movie:tmdb:999' })).status, 404);
    assert.equal((await t.alex.call('POST', '/api/saves', { key: keyOf(UP) })).status, 400);
    const noFolder = await bare.alex.call('POST', '/api/saves', { itemKey: keyOf(UP) });
    assert.equal(noFolder.status, 409);
    assert.match(noFolder.body.error, /MEDIAPEER_SAVE_ROOT/);
  } finally {
    await t.close();
    await bare.close();
  }
});

test('settings are checked at the door: unknown fields, wrong types and an unsafe free-space floor are refused', async () => {
  const t = await scenario([]);
  try {
    for (const body of [null, [], { save: { limit: 5 } }, { extra: {} }, { save: { enabled: 'yes' } }, { save: { fillGaps: 1 } }, { save: { limitBytes: -1 } }, { save: { limitBytes: 1.5 } }, { save: { freeFloor: 0 } }, { save: { freeFloor: 1 } }, { protect: { userIds: 'me' } }, { protect: { userIds: ['../x'] } }]) {
      assert.equal((await t.settings(body)).status, 400, JSON.stringify(body));
    }
    const access = { tailscaleOnly: false };
    assert.deepEqual((await t.alex.call('GET', '/api/settings')).body, { protect: { hearted: true, watching: true }, save: { enabled: false, mode: 'save', limitBytes: 250e9, freeFloor: 0.15, handoff: true, fillGaps: false, save4k: false }, access }, 'the safe defaults, unchanged');
    const set = await t.settings({ save: { enabled: true, limitBytes: null, freeFloor: 0.2 }, protect: { watching: false } });
    assert.deepEqual(set.body, { protect: { hearted: true, watching: false }, save: { enabled: true, mode: 'save', limitBytes: null, freeFloor: 0.2, handoff: true, fillGaps: false, save4k: false }, access });
  } finally {
    await t.close();
  }
});

test('a file already where the copy would go is never replaced, and nothing is downloaded for it', async () => {
  const t = await scenario([{ item: UP, file: { bytes: UP_FILE } }]);
  try {
    mkdirSync(dirname(t.savedFile(UP_PATH)), { recursive: true });
    writeFileSync(t.savedFile(UP_PATH), 'my own copy');
    await t.alex.call('POST', '/api/saves', { itemKey: keyOf(UP) });
    const failed = await t.until(keyOf(UP), 'failed');
    assert.match(failed.state === 'failed' ? failed.error : '', /did not write/);
    assert.equal(readFileSync(t.savedFile(UP_PATH), 'utf8'), 'my own copy');
    assert.equal(existsSync(t.partFile(UP_PATH)), false);
    assert.equal(t.friend.streams.length, 0);
  } finally {
    await t.close();
  }
});

test('a copy not yet made is dropped with its part file when its pointer goes, or when only a heart put it there and the heart goes', async () => {
  const heat = friendMovie('Heat', 1995, '949');
  const t = await scenario([{ item: UP, file: { bytes: UP_FILE } }, { item: heat, file: { bytes: bytes(4000, 4) } }]);
  try {
    const heatItem = t.scanned(keyOf(heat));
    t.own.setUserData(t.own.owner.Id, heatItem.Id, { IsFavorite: true });
    await t.settings({ save: { enabled: true } });
    await t.friend.goOffline();
    await t.alex.call('POST', '/api/saves', { itemKey: keyOf(UP) });
    await t.alex.call('POST', '/api/sync');
    await t.until(keyOf(UP), 'failed');
    await t.until(keyOf(heat), 'failed');
    mkdirSync(dirname(t.partFile(UP_PATH)), { recursive: true });
    writeFileSync(t.partFile(UP_PATH), UP_FILE.subarray(0, 100));

    await t.friend.comeBack();
    t.friend.titles.delete(keyOf(UP));
    t.own.setUserData(t.own.owner.Id, heatItem.Id, { IsFavorite: false });
    const sync = await t.alex.call('POST', '/api/sync');
    assert.equal(sync.body.pointers.removed, 1);
    assert.deepEqual(sync.body.protect, { ok: true, protected: 0, queued: 0, dropped: 2 });
    assert.deepEqual((await t.saves_()).saves, []);
    assert.equal(existsSync(dirname(t.partFile(UP_PATH))), false, 'the part file and its empty folder are gone');
  } finally {
    await t.close();
  }
});

test('once a copy lands, MediaPeer syncs again soon until the server has scanned it in and its pointer is gone, then stops', async () => {
  const t = await scenario([{ item: UP, file: { bytes: UP_FILE } }], { handoverMs: 100 });
  try {
    t.own.setUserData(t.own.owner.Id, t.scanned(keyOf(UP)).Id, { IsFavorite: true });
    await t.settings({ save: { enabled: true } });
    await t.until(keyOf(UP), 'saved');
    const syncedAt = () => t.alex.store.get('lastSync')?.at;
    const before = syncedAt();
    await eventually(async () => (syncedAt() !== before ? true : undefined), 2_000);
    assert.equal(t.alex.store.pointers().length, 1, 'not scanned in yet, so the pointer stays');

    t.scanned(keyOf(UP), SAVED_ON_SERVER, UP_PATH);
    await eventually(async () => (t.alex.store.pointers().length === 0 ? true : undefined), 2_000);
    await t.alex.call('POST', '/api/sync'); // starts after the sync that removed it, which may still be finishing
    const settled = syncedAt();
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(syncedAt(), settled, 'no more extra syncs once the pointer has gone');
  } finally {
    await t.close();
  }
});

test('a copy already asked for is kept when its heart goes mid-request, so no file lands without a record', async () => {
  let release = () => {};
  const answer = new Promise<void>((resolve) => (release = resolve));
  const heat = friendMovie('Heat', 1995, '949');
  const t = await scenario([{ item: heat, file: { bytes: bytes(4000, 4), gate: () => answer } }]);
  try {
    const heatItem = t.scanned(keyOf(heat));
    t.own.setUserData(t.own.owner.Id, heatItem.Id, { IsFavorite: true });
    await t.settings({ save: { enabled: true } });
    await eventually(async () => (t.friend.streams.length === 1 ? true : undefined));
    t.own.setUserData(t.own.owner.Id, heatItem.Id, { IsFavorite: false });
    const sync = await t.alex.call('POST', '/api/sync');
    assert.deepEqual(sync.body.protect, { ok: true, protected: 0, queued: 0, dropped: 0 }, 'a copy under way is not dropped');
    release();
    const saved = await t.until(keyOf(heat), 'saved');
    assert.equal(saved.state === 'saved' && saved.bytes, 4000);
  } finally {
    release();
    await t.close();
  }
});

test('a copy linked into place just before a crash is finished on restart, not refused as a foreign file', async () => {
  const t = await scenario([{ item: UP, file: { bytes: UP_FILE } }]);
  try {
    await t.whileStopped((store) => {
      store.saves.put({ itemKey: keyOf(UP), relPath: UP_PATH, reasons: [], by: 'manual', createdAt: new Date().toISOString(), status: { state: 'copying', bytes: 5000, total: 5000 } });
      mkdirSync(dirname(t.partFile(UP_PATH)), { recursive: true });
      writeFileSync(t.partFile(UP_PATH), UP_FILE);
      linkSync(t.partFile(UP_PATH), t.savedFile(UP_PATH));
    });
    await t.until(keyOf(UP), 'saved');
    assert.deepEqual(readdirSync(dirname(t.savedFile(UP_PATH))), ['Up (2009).mkv']);
    assert.equal(t.friend.streams.length, 0);
  } finally {
    await t.close();
  }
});

test("a saved copy is named with the friend file's extension, or its stream's type, or mkv", async () => {
  const known = friendMovie('Known', 2001, '1', { container: 'avi' });
  const typed = friendMovie('Typed', 2002, '2');
  const plain = friendMovie('Plain', 2003, '3');
  const t = await scenario([
    { item: known, file: { bytes: bytes(10, 1), contentType: 'video/mp4' } },
    { item: typed, file: { bytes: bytes(10, 2), contentType: 'video/mp4; charset=binary' } },
    { item: plain, file: { bytes: bytes(10, 3), contentType: 'application/octet-stream' } },
  ]);
  try {
    for (const m of [known, typed, plain]) await t.alex.call('POST', '/api/saves', { itemKey: keyOf(m) });
    for (const m of [known, typed, plain]) await t.until(keyOf(m), 'saved');
    assert.deepEqual((await t.saves_()).saves.map((r) => r.relPath), [
      'Movies/Known (2001) [tmdbid-1]/Known (2001).avi',
      'Movies/Typed (2002) [tmdbid-2]/Typed (2002).mp4',
      'Movies/Plain (2003) [tmdbid-3]/Plain (2003).mkv',
    ]);
    for (const p of ['Known (2001) [tmdbid-1]/Known (2001).avi', 'Typed (2002) [tmdbid-2]/Typed (2002).mp4', 'Plain (2003) [tmdbid-3]/Plain (2003).mkv']) {
      assert.deepEqual(readdirSync(dirname(t.savedFile(`Movies/${p}`))), [p.split('/')[1]]);
    }
  } finally {
    await t.close();
  }
});

test("a copy comes through the friend's own MediaPeer from their media server, named after their file", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-saver-'));
  const film = Object.assign(rawMovie(LIBS.movies, 'Only Sam', 2002, { Tmdb: '21' }, { Path: '/media/movies/Only Sam (2002)/Only Sam (2002).MP4' }), { bytes: bytes(70_000, 9) });
  const samFake = await startFakeMediaServer({ kind: 'jellyfin', libraries: [LIBS.movies], items: [film] });
  const alexFake = await startFakeMediaServer({ kind: 'emby', libraries: [LIBS.movies, LIBS.shows], items: [] });
  const saves = { root: join(dir, 'saves'), rootOnServer: SAVED_ON_SERVER };
  const alex = await startMediaPeer('Alex', { pointers: { root: join(dir, 'pointers'), rootOnServer: ON_SERVER }, saves });
  const sam = await startMediaPeer('Sam');
  try {
    for (const [peer, fake] of [[alex, alexFake], [sam, samFake]] as const) {
      const login = { kind: fake.kind, url: fake.url, adminUser: fake.admin.name, adminPassword: fake.admin.password, sharedLibraryIds: [LIBS.movies.itemId] };
      assert.equal((await peer.call('POST', '/api/setup/server', login)).status, 200);
    }
    const { code } = (await sam.call('POST', '/api/pair/code')).body;
    assert.equal((await alex.call('POST', '/api/pair/redeem', { code })).status, 200);
    assert.equal((await alex.call('POST', '/api/write-mode', HOOK)).body.sync.pointers.written, 1);

    assert.equal((await alex.call('POST', '/api/saves', { itemKey: 'movie:tmdb:21' })).status, 200);
    const relPath = 'Movies/Only Sam (2002) [tmdbid-21]/Only Sam (2002).mp4';
    await eventually(async () => ((await alex.call('GET', '/api/saves')).body.saves[0]?.status.state === 'saved' ? true : undefined));
    assert.deepEqual(new Uint8Array(readFileSync(join(saves.root, relPath))), film.bytes);
    assert.deepEqual(samFake.streams.map((s) => s.range), ['bytes=0-'], "one ranged read of Sam's file");
  } finally {
    await alex.close();
    await sam.close();
    await alexFake.close();
    await samFake.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
