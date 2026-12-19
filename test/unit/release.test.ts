import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServerKind, SyncResult } from '../../src/domain.ts';
import { eventually, startMediaPeer } from '../fakes/mediaPeer.ts';
import { asFriend, FRIEND_TOKEN, friendMovie, keyOf, startFakeFriend } from '../fakes/friend.ts';
import { LIBS, rawMovie, startFakeMediaServer } from '../fakes/mediaServer.ts';
import type { FakeItem, FakeUserData } from '../fakes/mediaServer.ts';

// Closing the loop (docs/screens.md): Stream instead, and half-watched copies that expire. Through the real
// sync loop against a fake friend and a fake Emby or Jellyfin. All round 3 removal rules hold for both.

const ON_SERVER = '/data/mediapeer';
const SAVED_ON_SERVER = '/data/saved';
const UP = friendMovie('Up', 2009, '14160', { container: 'mkv' });
const KEY = keyOf(UP);
const UP_PATH = 'Movies/Up (2009) [tmdbid-14160]/Up (2009).mkv';
const UP_POINTER = 'Movies/Up (2009) [tmdbid-14160]/Up (2009).strm';
const DAY = 86_400_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

// Up is the friend's and its pointer is on the own server. copied(data): that data on the pointer makes a copy; it
// lands, is scanned in, and replaces the pointer, with the data on the copy now.
async function scenario(kind: ServerKind) {
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-release-'));
  const friend = await startFakeFriend([{ item: UP, file: { bytes: Uint8Array.from({ length: 5000 }, (_, i) => i % 251) } }]);
  const own = await startFakeMediaServer({ kind, libraries: [LIBS.movies, LIBS.shows], items: [] });
  const pointers = { root: join(dir, 'pointers'), rootOnServer: ON_SERVER };
  const saves = { root: join(dir, 'saves'), rootOnServer: SAVED_ON_SERVER };
  const alex = await startMediaPeer('Alex', { pointers, saves, dir: join(dir, 'data') });
  const login = { kind, url: own.url, adminUser: own.admin.name, adminPassword: own.admin.password, sharedLibraryIds: [LIBS.movies.itemId] };
  assert.equal((await alex.call('POST', '/api/setup/server', login)).status, 200);
  alex.store.put({ friends: [asFriend({ name: 'sam', url: friend.url, outboundToken: FRIEND_TOKEN, inboundTokenHash: '00' })] });
  assert.equal((await alex.call('POST', '/api/write-mode', { movieLibraryId: LIBS.movies.itemId, tvLibraryId: LIBS.shows.itemId })).status, 200);
  const owner = own.owner.Id;
  const item = (path: string): FakeItem => {
    const raw = rawMovie(LIBS.movies, 'Up', 2009, { Tmdb: '14160' }, { Path: path });
    own.items.push(raw);
    return raw;
  };
  const sync = async (): Promise<SyncResult> => (await alex.call('POST', '/api/sync')).body;
  const t = {
    alex,
    friend,
    own,
    sync,
    copyFile: join(saves.root, UP_PATH),
    record: () => alex.store.saves.get(KEY),
    hasPointer: () => alex.store.pointers().some((p) => p.itemKey === KEY),
    data: (itemId: string, data: FakeUserData) => own.setUserData(owner, itemId, data),
    dataOf: (itemId: string) => own.userDataOf(owner, itemId),
    release: (body: unknown = { key: KEY }) => alex.call('POST', '/api/saves/release', body),
    pointer: item(`${ON_SERVER}/${UP_POINTER}`),
    // The sync after this one, which MediaPeer starts by itself.
    nextSync: (after: string) => eventually(async () => {
      const last = alex.store.get('lastSync');
      return last && last.at > after ? last : undefined;
    }),
    async copied(data: FakeUserData): Promise<FakeItem> {
      own.setUserData(owner, t.pointer.Id, data);
      assert.equal((await alex.call('POST', '/api/settings', { save: { enabled: true } })).status, 200);
      await eventually(async () => (alex.store.saves.get(KEY)?.status.state === 'saved' ? true : undefined));
      const copy = item(`${SAVED_ON_SERVER}/${UP_PATH}`);
      await sync();
      assert.equal(t.hasPointer(), false, 'the copy replaced its pointer');
      own.items.splice(own.items.indexOf(t.pointer), 1);
      return copy;
    },
    // The server scans the copy out and the pointer back in, as a new item.
    scannedBack(copy: FakeItem): FakeItem {
      own.items.splice(own.items.indexOf(copy), 1);
      t.pointer = item(`${ON_SERVER}/${UP_POINTER}`);
      return t.pointer;
    },
    close: async () => {
      await alex.close();
      await friend.close();
      await own.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  await sync();
  return t;
}

const HALF = { PlaybackPositionTicks: 9_000_000, PlayCount: 1, LastPlayedDate: ago(DAY) };

for (const kind of ['emby', 'jellyfin'] as ServerKind[]) {
  test(`${kind}: Stream instead on a half-watched copy: the pointer is back with its position, the copy goes, and it is not copied back; played on past where it was, it is copied again`, async () => {
    const t = await scenario(kind);
    try {
      const copy = await t.copied(HALF);
      assert.deepEqual((await t.alex.call('GET', '/api/view')).body.kept.map((r: { release: string }) => r.release), ['yes']);
      const answer = await t.release();
      assert.deepEqual([answer.status, answer.body], [200, { releasing: [KEY] }]);
      await eventually(async () => (!existsSync(t.copyFile) && t.hasPointer() ? true : undefined));
      assert.deepEqual([t.record(), t.friend.asks.at(-1)], [undefined, [KEY]], 'asked the friend at removal time');
      assert.deepEqual(t.alex.store.removed.all().map((r) => [r.itemKey, r.why]), [[KEY, 'stream-instead']]);

      const back = t.scannedBack(copy);
      const streams = t.friend.streams.length;
      for (let i = 0; i < 3; i++) await t.sync();
      assert.equal(t.dataOf(back.Id).PlaybackPositionTicks, 9_000_000, 'part-watched on the pointer, where it was');
      assert.deepEqual([t.record(), t.alex.store.get('protectedTitles'), t.friend.streams.length], [undefined, [], streams], 'not copied back');
      assert.equal(await t.alex.loop.quickCheck(), undefined);

      t.data(back.Id, { PlaybackPositionTicks: 12_000_000, LastPlayedDate: new Date().toISOString() });
      await t.sync();
      await eventually(async () => (t.record()?.status.state === 'saved' ? true : undefined));
      assert.deepEqual([t.record()?.reasons, t.alex.store.releases.get(KEY)], [['watching'], undefined], 'played past where it was let go: copied again, the release over');
    } finally {
      await t.close();
    }
  });
}

test('Stream instead, then a heart: copied again', async () => {
  const t = await scenario('jellyfin');
  try {
    const copy = await t.copied(HALF);
    assert.equal((await t.release()).status, 200);
    await eventually(async () => (!existsSync(t.copyFile) && t.hasPointer() ? true : undefined));
    const back = t.scannedBack(copy);
    await t.sync();
    assert.equal(t.record(), undefined);
    t.data(back.Id, { IsFavorite: true });
    await t.sync();
    await eventually(async () => (t.record()?.status.state === 'saved' ? true : undefined));
    assert.deepEqual(t.record()?.reasons, ['hearted', 'watching']);
  } finally {
    await t.close();
  }
});

test('Stream instead is refused, and nothing changes, when the friend no longer has the title, it is hearted, Radarr has it, or the friend does not answer', async () => {
  const t = await scenario('emby');
  try {
    const copy = await t.copied(HALF);
    const before = JSON.stringify(t.record());
    const unchanged = () => assert.deepEqual([JSON.stringify(t.record()), existsSync(t.copyFile), t.alex.store.releases.all()], [before, true, []]);

    t.friend.titles.delete(KEY);
    assert.deepEqual([(await t.release()).status, (await t.release()).body], [409, { error: 'Sam no longer has it, so the copy stays.' }]);
    unchanged();
    await t.friend.goOffline();
    assert.deepEqual([(await t.release()).status, (await t.release()).body], [503, { error: "Sam's MediaPeer did not answer, so the copy stays for now." }]);
    unchanged();
    await t.friend.comeBack();

    t.data(copy.Id, { IsFavorite: true });
    assert.deepEqual([(await t.release()).status, (await t.release()).body], [409, { error: 'Un-heart it to let it go.' }]);
    unchanged();
    t.data(copy.Id, { IsFavorite: false });

    assert.equal((await t.release({ key: 'movie:tmdb:1' })).status, 404);
    assert.equal((await t.release({ itemKey: KEY })).status, 400);
    assert.deepEqual([(await t.release({ key: 'show:tvdb:73739' })).status, (await t.release({ key: 'show:tvdb:73739', season: 1 })).status], [404, 404], 'a show with no copies');
    assert.equal((await t.release({ key: 'show:nope' })).status, 400);
    const { status: _s, ...rest } = t.record()!;
    t.alex.store.saves.put({ ...rest, status: { state: 'handed-over', bytes: 5000, savedAt: 'x', handedAt: 'y', arr: 'Radarr', path: '/movies/Up' } });
    assert.deepEqual([(await t.release()).status, (await t.release()).body], [409, { error: 'Radarr manages this one.' }]);
    assert.equal(existsSync(t.copyFile), true);
  } finally {
    await t.close();
  }
});

for (const kind of ['emby', 'jellyfin'] as ServerKind[]) {
  test(`${kind}: a half-watched copy not played for 30 days goes back to streaming; at 29 days it stays`, async () => {
    const t = await scenario(kind);
    try {
      const copy = await t.copied(HALF);
      t.data(copy.Id, { LastPlayedDate: ago(29 * DAY) });
      for (let i = 0; i < 2; i++) assert.equal((await t.sync()).keep, undefined, '29 days: it stays');
      assert.equal(t.record()?.status.state, 'saved');

      t.data(copy.Id, { LastPlayedDate: ago(30 * DAY + 60_000) });
      const decided = await t.sync();
      assert.deepEqual(decided.keep, { removing: 1, forever: 0 });
      assert.deepEqual((await t.nextSync(decided.at)).offload, { removed: 1, waiting: 0 });
      assert.deepEqual([existsSync(t.copyFile), t.hasPointer(), t.record()], [false, true, undefined]);
      assert.deepEqual(t.alex.store.removed.all().map((r) => [r.itemKey, r.why]), [[KEY, 'unplayed']]);
    } finally {
      await t.close();
    }
  });

  test(`${kind}: a copy kept until watched whose position was reset (marked watched, then unmarked) goes 30 days after it was last played; at 29 it stays`, async () => {
    const t = await scenario(kind);
    try {
      const copy = await t.copied(HALF);
      t.data(copy.Id, { PlaybackPositionTicks: 0, Played: false, LastPlayedDate: ago(29 * DAY) });
      for (let i = 0; i < 2; i++) assert.equal((await t.sync()).keep, undefined, '29 days: it stays');
      t.data(copy.Id, { LastPlayedDate: ago(30 * DAY + 60_000) });
      const decided = await t.sync();
      assert.deepEqual(decided.keep, { removing: 1, forever: 0 });
      await t.nextSync(decided.at);
      assert.deepEqual([existsSync(t.copyFile), t.hasPointer(), t.record()], [false, true, undefined]);
    } finally {
      await t.close();
    }
  });

  test(`${kind}: a copy kept until watched that nobody ever played counts its 30 days from when it was saved`, async () => {
    const t = await scenario(kind);
    try {
      const copy = await t.copied({ PlaybackPositionTicks: 9_000_000 });
      t.data(copy.Id, { PlaybackPositionTicks: 0 });
      const saved = t.record()!;
      const savedAt = (days: number) => t.alex.store.saves.put({ ...saved, status: { ...saved.status, savedAt: ago(days * DAY) } as typeof saved.status });
      savedAt(29);
      for (let i = 0; i < 2; i++) assert.equal((await t.sync()).keep, undefined, 'saved 29 days ago: it stays');
      savedAt(30.01);
      assert.deepEqual((await t.sync()).keep, { removing: 1, forever: 0 });
    } finally {
      await t.close();
    }
  });

  test(`${kind}: marked played, then unmarked before the removal: the copy stays`, async () => {
    const t = await scenario(kind);
    try {
      const copy = await t.copied(HALF);
      t.data(copy.Id, { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: new Date().toISOString() });
      const decided = await t.sync();
      assert.deepEqual(decided.keep, { removing: 1, forever: 0 });
      t.data(copy.Id, { Played: false });
      const next = await t.nextSync(decided.at);
      assert.deepEqual([next.offload, existsSync(t.copyFile), t.hasPointer(), t.record()?.status.state], [{ removed: 0, waiting: 1 }, true, false, 'saved']);
      for (let i = 0; i < 2; i++) assert.equal((await t.sync()).keep, undefined, 'it stays until watched');
    } finally {
      await t.close();
    }
  });
}
