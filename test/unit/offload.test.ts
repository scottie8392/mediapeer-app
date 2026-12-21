import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ServerKind, SyncResult } from '../../src/domain.ts';
import type { View } from '../../src/view.ts';
import { eventually, startMediaPeer } from '../fakes/mediaPeer.ts';
import { asFriend, FRIEND_TOKEN, friendEpisode, friendMovie, keyOf, startFakeFriend } from '../fakes/friend.ts';
import { LIBS, rawEpisode, rawMovie, rawSeries, startFakeMediaServer } from '../fakes/mediaServer.ts';
import type { FakeItem, FakeUserData } from '../fakes/mediaServer.ts';

// A copy going back to streaming (docs/screens.md), through the real sync loop against a
// fake friend and a fake Emby or Jellyfin. Each test names the safety rule it holds.

const ON_SERVER = '/data/mediapeer';
const SAVED_ON_SERVER = '/data/saved';
const bytes = (n: number, seed: number) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + seed) % 256);
const UP = friendMovie('Up', 2009, '14160', { container: 'mkv' });
const UP_PATH = 'Movies/Up (2009) [tmdbid-14160]/Up (2009).mkv';
const UP_POINTER = 'Movies/Up (2009) [tmdbid-14160]/Up (2009).strm';
const LOST = friendEpisode('Lost', 2004, '73739', 1, 1, { container: 'mkv' });
const LOST_PATH = 'TV/Lost (2004) [tvdbid-73739]/Season 01/Lost (2004) - S01E01.mkv';
const HEART: FakeUserData = { IsFavorite: true };

async function scenario(kind: ServerKind = 'jellyfin') {
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-offload-'));
  const friend = await startFakeFriend([{ item: UP, file: { bytes: bytes(5000, 1) } }, { item: LOST, file: { bytes: bytes(3000, 2) } }]);
  const own = await startFakeMediaServer({ kind, libraries: [LIBS.movies, LIBS.shows], items: [] });
  const pointers = { root: join(dir, 'pointers'), rootOnServer: ON_SERVER };
  const saves = { root: join(dir, 'saves'), rootOnServer: SAVED_ON_SERVER };
  const start = () => startMediaPeer('Alex', { pointers, saves, dir: join(dir, 'data') });
  let alex = await start();
  const login = { kind, url: own.url, adminUser: own.admin.name, adminPassword: own.admin.password, sharedLibraryIds: [LIBS.movies.itemId, LIBS.shows.itemId] };
  assert.equal((await alex.call('POST', '/api/setup/server', login)).status, 200);
  alex.store.put({ friends: [asFriend({ name: 'sam', url: friend.url, outboundToken: FRIEND_TOKEN, inboundTokenHash: '00' })] });
  assert.equal((await alex.call('POST', '/api/write-mode', { movieLibraryId: LIBS.movies.itemId, tvLibraryId: LIBS.shows.itemId })).status, 200);
  const show = rawSeries(LIBS.shows, 'Lost', 2004, { Tvdb: '73739' });
  own.items.push(show);
  const owner = own.owner.Id;

  // An item on the own server for a title at a path, as after a scan; and one taken away, as after a scan.
  const item = (key: string, path: string): FakeItem => {
    const raw = key === keyOf(UP) ? rawMovie(LIBS.movies, 'Up', 2009, { Tmdb: '14160' }, { Path: path }) : rawEpisode(show, 1, 1, { Path: path });
    own.items.push(raw);
    return raw;
  };
  const scanOut = (raw: FakeItem) => void own.items.splice(own.items.indexOf(raw), 1);
  const pointerPath = (key: string) => `${ON_SERVER}/${alex.store.pointers().find((p) => p.itemKey === key)!.relPath}`;
  const sync = async (): Promise<SyncResult> => (await alex.call('POST', '/api/sync')).body;
  const pointerItems = new Map<string, FakeItem>();
  const t = {
    friend,
    own,
    owner,
    item,
    scanOut,
    pointerPath,
    sync,
    // The pointer item each copy replaced, by item key.
    pointerItems,
    get alex() {
      return alex;
    },
    record: (key: string) => alex.store.saves.get(key),
    hasPointer: (key: string) => alex.store.pointers().some((p) => p.itemKey === key),
    copyFile: (relPath: string) => join(saves.root, relPath),
    pointerFile: (relPath: string) => join(pointers.root, relPath),
    outside: join(dir, 'outside'),
    view: async (): Promise<View> => (await alex.call('GET', '/api/view')).body,
    scans: () => own.requests.filter((r) => r.method === 'POST' && r.path === `/Items/${LIBS.movies.itemId}/Refresh`).length,
    // The sync after this one, which MediaPeer starts by itself.
    async nextSync(after: string): Promise<SyncResult> {
      return eventually(async () => {
        const last = alex.store.get('lastSync');
        return last && last.at > after ? last : undefined;
      });
    },
    // A copy made because someone hearted or is watching the title: the data is on its pointer, the copy lands, the
    // server scans it in, the next sync takes the pointer away and moves the data onto the copy, and the server scans
    // the pointer out.
    async copied(key: string, data: FakeUserData, relPath: string): Promise<FakeItem> {
      const pointer = item(key, pointerPath(key));
      pointerItems.set(key, pointer);
      own.setUserData(owner, pointer.Id, data);
      assert.equal((await alex.call('POST', '/api/settings', { save: { enabled: true } })).status, 200);
      await eventually(async () => (alex.store.saves.get(key)?.status.state === 'saved' ? true : undefined));
      const copy = item(key, `${SAVED_ON_SERVER}/${relPath}`);
      await sync();
      assert.equal(alex.store.pointers().some((p) => p.itemKey === key), false, 'the copy replaced its pointer');
      scanOut(pointer);
      return copy;
    },
    // Stops MediaPeer, changes what a stop at that moment would have left, and starts it again.
    async whileStopped(change: () => void) {
      await alex.close();
      change();
      alex = await start();
    },
    close: async () => {
      await alex.close();
      await friend.close();
      await own.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  return t;
}

for (const kind of ['emby', 'jellyfin'] as ServerKind[]) test(`${kind}: an un-hearted copy goes back to streaming: one sync decides, the next puts the pointer back, then deletes the copy and its folder, and scans`, async () => {
  const t = await scenario(kind);
  try {
    const copy = await t.copied(keyOf(UP), HEART, UP_PATH);
    assert.equal(t.own.userDataOf(t.owner, copy.Id).IsFavorite, true, 'the heart is on the copy');
    assert.deepEqual((await t.view()).kept.map((r) => [r.title, r.kind, r.goesWhen]), [['Up (2009)', 'hearted', 'Removed when you un-heart it']]);
    assert.deepEqual((await t.sync()).keep, undefined, 'still hearted: nothing changes');

    t.own.setUserData(t.owner, copy.Id, { IsFavorite: false });
    const scans = t.scans();
    const decided = await t.sync();
    assert.deepEqual([decided.keep, decided.offload], [{ removing: 1, forever: 0 }, undefined], 'the sync that decides deletes nothing');
    assert.ok(existsSync(t.copyFile(UP_PATH)));
    assert.deepEqual((await t.view()).kept, [], 'on its way out, it leaves Kept safe');

    const done = await t.nextSync(decided.at);
    assert.deepEqual(done.offload, { removed: 1, waiting: 0 });
    assert.ok(done.pointers?.ok && done.pointers.written === 1, JSON.stringify(done.pointers));
    assert.ok(t.hasPointer(keyOf(UP)) && existsSync(t.pointerFile(UP_POINTER)), 'the pointer is back');
    assert.equal(t.record(keyOf(UP)), undefined);
    assert.deepEqual([existsSync(t.copyFile(UP_PATH)), existsSync(dirname(t.copyFile(UP_PATH))), existsSync(t.copyFile('Movies'))], [false, false, true], 'the copy and its folder go; Movies stays');
    assert.ok(t.scans() > scans, 'the movies library is scanned');
    assert.equal((await t.alex.call('GET', '/api/library')).body.movies.find((m: { key: string }) => m.key === keyOf(UP))?.copy, 'none');
    const sam = t.alex.store.get('friends')[0]!.id;
    assert.deepEqual(
      (await t.view()).removed.map((r) => [r.itemKey, r.title, r.why, r.from, Date.now() - Date.parse(r.removedAt) < 60_000]),
      [[keyOf(UP), 'Up (2009)', 'unhearted', [sam], true]],
      'Recently removed says it was un-hearted, and streams from Sam again',
    );

    t.scanOut(copy);
    t.item(keyOf(UP), t.pointerPath(keyOf(UP)));
    for (let i = 0; i < 2; i++) assert.deepEqual([(await t.sync()).keep, t.alex.store.get('lastSync')?.offload], [undefined, undefined], 'nothing more to do');
    assert.ok(t.hasPointer(keyOf(UP)) && t.record(keyOf(UP)) === undefined);

    // Recently removed holds 30 days: a full sync lets older rows go.
    const old = (key: string, days: number) => t.alex.store.removed.put({ itemKey: key, relPath: 'Movies/Old/Old.mkv', why: 'watched', removedAt: new Date(Date.now() - days * 86_400_000).toISOString() });
    old('movie:tmdb:1', 31);
    old('movie:tmdb:2', 29);
    await t.sync();
    assert.deepEqual(t.alex.store.removed.all().map((r) => r.itemKey), [keyOf(UP), 'movie:tmdb:2'], '31 days old: gone; 29: kept');
  } finally {
    await t.close();
  }
});

for (const kind of ['emby', 'jellyfin'] as ServerKind[]) test(`${kind}: until watched: a part-watched episode's copy stays until it is played; then it goes, its played state lands on the pointer, and watching the show does not copy it again`, async () => {
  const t = await scenario(kind);
  try {
    const yesterday = new Date(Date.now() - 86_400_000).toISOString();
    const copy = await t.copied(keyOf(LOST), { PlaybackPositionTicks: 9_000_000, PlayCount: 1, LastPlayedDate: yesterday }, LOST_PATH);
    assert.deepEqual(t.record(keyOf(LOST))?.reasons, ['watching']);
    assert.deepEqual((await t.view()).kept.map((r) => [r.kind, r.goesWhen]), [['watching', 'Removed after you finish it, or after 30 days without playing']]);
    t.own.setUserData(t.owner, copy.Id, { PlaybackPositionTicks: 0 });
    assert.equal((await t.sync()).keep, undefined, 'stopped part way and never played: it stays');

    const finished = new Date().toISOString();
    t.own.setUserData(t.owner, copy.Id, { Played: true, PlaybackPositionTicks: 0, PlayCount: 2, LastPlayedDate: finished });
    const decided = await t.sync();
    assert.deepEqual(decided.keep, { removing: 1, forever: 0 });
    assert.deepEqual((await t.nextSync(decided.at)).offload, { removed: 1, waiting: 0 });
    assert.equal(existsSync(t.copyFile(LOST_PATH)), false);
    const carry = t.alex.store.carries.get(keyOf(LOST));
    const owner = carry?.users.find((u) => u.userId === t.owner)?.data;
    assert.deepEqual([carry?.fromItemId, owner?.played, owner?.lastPlayed], [copy.Id, true, finished], "the users' data was kept before the copy went");
    assert.deepEqual((await t.view()).removed.map((r) => [r.title, r.why, r.showKey, r.season, r.episode]), [['Lost (2004) - S01E01', 'watched', 'show:tvdb:73739', 1, 1]]);

    t.scanOut(copy);
    const back = t.item(keyOf(LOST), t.pointerPath(keyOf(LOST)));
    const streams = t.friend.streams.length;
    await t.sync();
    assert.deepEqual([t.own.userDataOf(t.owner, back.Id).Played, t.own.userDataOf(t.owner, back.Id).LastPlayedDate], [true, finished], 'played, on the pointer now');
    assert.equal(t.alex.store.carries.get(keyOf(LOST)), undefined);
    for (let i = 0; i < 2; i++) await t.sync();
    assert.deepEqual([t.record(keyOf(LOST)), t.alex.store.get('protectedTitles'), t.friend.streams.length], [undefined, [], streams], 'the show is being watched, but a played episode is not copied again');
  } finally {
    await t.close();
  }
});

test("jellyfin: the pointer comes back as the same item, with the heart it had before the copy; the copy's state is written over it, and the title is not copied again", async () => {
  const t = await scenario('jellyfin');
  try {
    const copy = await t.copied(keyOf(UP), HEART, UP_PATH);
    t.own.setUserData(t.owner, copy.Id, { IsFavorite: false });
    const decided = await t.sync();
    assert.deepEqual((await t.nextSync(decided.at)).offload, { removed: 1, waiting: 0 });
    const carry = t.alex.store.carries.get(keyOf(UP));
    assert.deepEqual([carry?.exact, carry?.users.find((u) => u.userId === t.owner)?.data.favorite], [true, false], 'kept even with nothing on it');

    // Jellyfin makes an item's id from its path: the pointer back where it was is the item it was, heart and all.
    const pointer = t.pointerItems.get(keyOf(UP))!;
    t.scanOut(copy);
    t.own.items.push(pointer);
    assert.equal(t.own.userDataOf(t.owner, pointer.Id).IsFavorite, true);
    const streams = t.friend.streams.length;
    for (let i = 0; i < 3; i++) await t.sync();
    assert.equal(t.own.userDataOf(t.owner, pointer.Id).IsFavorite, false, "the copy's state, not the old one");
    assert.deepEqual([t.record(keyOf(UP)), t.alex.store.get('protectedTitles'), t.friend.streams.length], [undefined, [], streams], 'not copied again');
  } finally {
    await t.close();
  }
});

test('rule 1: with the friend offline nothing goes; a removal decided just before the friend went away is called off, with no pointer written beside the copy', async () => {
  const t = await scenario();
  try {
    const copy = await t.copied(keyOf(UP), HEART, UP_PATH);
    t.own.setUserData(t.owner, copy.Id, { IsFavorite: false });
    await t.friend.goOffline();
    const offline = await t.sync();
    assert.deepEqual([offline.friend.ok, offline.keep, t.record(keyOf(UP))?.status.state], [false, undefined, 'saved']);

    await t.friend.comeBack();
    const decided = await t.sync();
    assert.deepEqual(decided.keep, { removing: 1, forever: 0 });
    await t.friend.goOffline();
    const after = await t.nextSync(decided.at);
    assert.deepEqual([after.offload, t.record(keyOf(UP))?.status.state, t.hasPointer(keyOf(UP))], [{ removed: 0, waiting: 1 }, 'saved', false]);
    assert.ok(existsSync(t.copyFile(UP_PATH)));

    await t.friend.comeBack();
    const again = await t.sync();
    assert.deepEqual((await t.nextSync(again.at)).offload, { removed: 1, waiting: 0 }, 'back online: it goes');
  } finally {
    await t.close();
  }
});

test('rule 1: when the friend no longer has the title, the copy is kept for good and says why, and stays when the friend has it again', async () => {
  const t = await scenario();
  try {
    const copy = await t.copied(keyOf(UP), HEART, UP_PATH);
    const file = readFileSync(t.copyFile(UP_PATH));
    const had = t.friend.titles.get(keyOf(UP))!;
    t.friend.titles.delete(keyOf(UP));
    t.own.setUserData(t.owner, copy.Id, { IsFavorite: false });
    assert.deepEqual((await t.sync()).keep, { removing: 0, forever: 1 });
    assert.deepEqual([t.record(keyOf(UP))?.keptBecause, t.record(keyOf(UP))?.status.state], ['friend-lost', 'saved']);
    assert.deepEqual((await t.view()).kept.map((r) => [r.kind, r.goesWhen]), [['forever', 'Yours to keep: Sam no longer has it']]);

    t.friend.titles.set(keyOf(UP), had);
    for (let i = 0; i < 2; i++) await t.sync();
    assert.deepEqual([readFileSync(t.copyFile(UP_PATH)), t.hasPointer(keyOf(UP))], [file, false]);
  } finally {
    await t.close();
  }
});

test('rule 1 with two friends: while one may still have the title, the copy is not kept for good; when one has it, it goes back to streaming', async () => {
  const t = await scenario();
  const riley = await startFakeFriend([]);
  try {
    const copy = await t.copied(keyOf(UP), HEART, UP_PATH);
    const [sam] = t.alex.store.get('friends');
    t.alex.store.put({ friends: [sam!, asFriend({ id: '5a000002', name: 'Riley', url: riley.url, outboundToken: FRIEND_TOKEN, inboundTokenHash: '01' })] });
    const had = t.friend.titles.get(keyOf(UP))!;
    t.friend.titles.delete(keyOf(UP));
    t.own.setUserData(t.owner, copy.Id, { IsFavorite: false });
    await riley.goOffline();
    assert.deepEqual((await t.sync()).keep, undefined, 'Sam lost it, and Riley did not answer');
    assert.deepEqual([t.record(keyOf(UP))?.keptBecause, t.record(keyOf(UP))?.status.state], [undefined, 'saved']);

    await riley.comeBack();
    riley.titles.set(keyOf(UP), had);
    const decided = await t.sync();
    assert.deepEqual(decided.keep, { removing: 1, forever: 0 }, 'Riley has it');
    assert.deepEqual((await t.nextSync(decided.at)).offload, { removed: 1, waiting: 0 });
    assert.ok(t.hasPointer(keyOf(UP)), 'its pointer is back, and plays from Riley');
  } finally {
    await riley.close();
    await t.close();
  }
});

test('rule 1: when the friend drops the title between the decision and the removal, the copy is not deleted, even with another file of it in your library: it is kept for good', async () => {
  const t = await scenario();
  try {
    const copy = await t.copied(keyOf(UP), HEART, UP_PATH);
    const file = readFileSync(t.copyFile(UP_PATH));
    t.own.setUserData(t.owner, copy.Id, { IsFavorite: false });
    const decided = await t.sync();
    assert.deepEqual(decided.keep, { removing: 1, forever: 0 });
    t.friend.titles.delete(keyOf(UP));
    t.item(keyOf(UP), '/data/movies/Up (2009)/Up (2009).mkv');
    const next = await t.nextSync(decided.at);
    assert.deepEqual([next.offload, next.keep], [{ removed: 0, waiting: 1 }, { removing: 0, forever: 1 }]);
    assert.deepEqual([t.record(keyOf(UP))?.keptBecause, readFileSync(t.copyFile(UP_PATH)), t.hasPointer(keyOf(UP))], ['friend-lost', file, false]);
  } finally {
    await t.close();
  }
});

test('rule 2: a copy whose file is not the one MediaPeer wrote (grown, touched, a link, or under a linked folder) is kept for good, and the other file is never touched', async () => {
  const changes: [string, (file: string, outside: string) => void][] = [
    ['grown', (file) => appendFileSync(file, 'more')],
    ['touched', (file) => utimesSync(file, new Date(), new Date(Date.now() + 120_000))],
    ['a link to a file elsewhere', (file, outside) => {
      mkdirSync(outside, { recursive: true });
      renameSync(file, join(outside, 'theirs.mkv'));
      symlinkSync(join(outside, 'theirs.mkv'), file);
    }],
    ['under a linked folder', (file, outside) => {
      const folder = dirname(file);
      mkdirSync(dirname(outside), { recursive: true });
      renameSync(folder, outside);
      symlinkSync(outside, folder);
    }],
  ];
  for (const [what, change] of changes) {
    const t = await scenario();
    try {
      const copy = await t.copied(keyOf(UP), HEART, UP_PATH);
      change(t.copyFile(UP_PATH), t.outside);
      const before = readFileSync(t.copyFile(UP_PATH));
      t.own.setUserData(t.owner, copy.Id, { IsFavorite: false });
      assert.deepEqual((await t.sync()).keep, { removing: 0, forever: 1 }, what);
      assert.equal(t.record(keyOf(UP))?.keptBecause, 'file-changed', what);
      for (let i = 0; i < 2; i++) await t.sync();
      assert.deepEqual([readFileSync(t.copyFile(UP_PATH)), t.hasPointer(keyOf(UP))], [before, false], what);
    } finally {
      await t.close();
    }
  }
});

test('rule 2: a file changed after the decision is kept for good, with no pointer written beside it (the delete\'s own last look is in keeper.test.ts)', async () => {
  const t = await scenario();
  try {
    const copy = await t.copied(keyOf(UP), HEART, UP_PATH);
    t.own.setUserData(t.owner, copy.Id, { IsFavorite: false });
    assert.deepEqual((await t.sync()).keep, { removing: 1, forever: 0 });
    await t.whileStopped(() => appendFileSync(t.copyFile(UP_PATH), 'more'));
    const next = await t.sync();
    assert.deepEqual([next.offload, next.keep, t.record(keyOf(UP))?.keptBecause, t.hasPointer(keyOf(UP))], [{ removed: 0, waiting: 1 }, { removing: 0, forever: 1 }, 'file-changed', false]);
    assert.equal(statSync(t.copyFile(UP_PATH)).size, 5004);
  } finally {
    await t.close();
  }
});

test('rule 4: the copy waits while its pointer cannot be put back, and goes once it can', async () => {
  const t = await scenario();
  try {
    const copy = await t.copied(keyOf(UP), HEART, UP_PATH);
    mkdirSync(dirname(t.pointerFile(UP_POINTER)), { recursive: true });
    writeFileSync(t.pointerFile(UP_POINTER), 'a file MediaPeer did not write');
    t.own.setUserData(t.owner, copy.Id, { IsFavorite: false });
    const decided = await t.sync();
    const blocked = await t.nextSync(decided.at);
    assert.ok(blocked.pointers?.ok && blocked.pointers.refused.some((r) => r.relPath === UP_POINTER), JSON.stringify(blocked.pointers));
    assert.deepEqual([blocked.offload, t.record(keyOf(UP))?.status.state, existsSync(t.copyFile(UP_PATH))], [{ removed: 0, waiting: 1 }, 'removing', true]);
    assert.equal(readFileSync(t.pointerFile(UP_POINTER), 'utf8'), 'a file MediaPeer did not write');

    rmSync(t.pointerFile(UP_POINTER));
    assert.deepEqual((await t.sync()).offload, { removed: 1, waiting: 0 });
    assert.ok(t.hasPointer(keyOf(UP)) && !existsSync(t.copyFile(UP_PATH)));
  } finally {
    await t.close();
  }
});

test("rule 4: the copy waits while its users' data cannot be read, and a Save on the page meanwhile keeps it for good", async () => {
  const t = await scenario();
  try {
    const copy = await t.copied(keyOf(UP), HEART, UP_PATH);
    t.own.setUserData(t.owner, copy.Id, { IsFavorite: false });
    t.own.failing = new RegExp(`^/Users/[0-9a-f]+/Items/${copy.Id}$`);
    const decided = await t.sync();
    const blocked = await t.nextSync(decided.at);
    assert.deepEqual([blocked.offload, t.record(keyOf(UP))?.status.state, existsSync(t.copyFile(UP_PATH))], [{ removed: 0, waiting: 1 }, 'removing', true]);
    assert.ok(t.hasPointer(keyOf(UP)), 'the pointer is back already');

    const saved = await t.alex.call('POST', '/api/saves', { itemKey: keyOf(UP) });
    assert.deepEqual([saved.status, saved.body.by, saved.body.status.state], [200, 'manual', 'saved']);
    t.own.failing = undefined;
    for (let i = 0; i < 2; i++) await t.sync();
    assert.deepEqual([existsSync(t.copyFile(UP_PATH)), t.hasPointer(keyOf(UP))], [true, false], 'the copy stays, and is yours again');
    assert.deepEqual((await t.view()).kept.map((r) => [r.kind, r.goesWhen]), [['forever', 'Yours to keep']]);
  } finally {
    await t.close();
  }
});

test('a Save on the page while the removal reads the users\' data wins: the copy is kept for good and not deleted', async () => {
  const t = await scenario();
  const realFetch = globalThis.fetch;
  try {
    const copy = await t.copied(keyOf(UP), HEART, UP_PATH);
    t.own.setUserData(t.owner, copy.Id, { IsFavorite: false });
    assert.deepEqual((await t.sync()).keep, { removing: 1, forever: 0 });
    // The next sync's read of the copy's users' data is held until a Save on the page has gone through.
    let saved: { status: number; body: any } | undefined;
    globalThis.fetch = async (input, init) => {
      if (!saved && new RegExp(`/Users/[0-9a-f]+/Items/${copy.Id}$`).test(String(input))) saved = await t.alex.call('POST', '/api/saves', { itemKey: keyOf(UP) });
      return realFetch(input, init);
    };
    const next = await t.sync();
    assert.deepEqual([saved?.status, saved?.body.by], [200, 'manual'], 'the Save went through mid-removal');
    assert.deepEqual([next.offload?.removed, t.record(keyOf(UP))?.status.state, t.record(keyOf(UP))?.by, existsSync(t.copyFile(UP_PATH))], [0, 'saved', 'manual', true]);
  } finally {
    globalThis.fetch = realFetch;
    await t.close();
  }
});

test('rule 4: stopped after the decision, the next run finishes the removal; stopped after the delete, the next run forgets the record and scans', async () => {
  const t = await scenario();
  try {
    const up = await t.copied(keyOf(UP), HEART, UP_PATH);
    t.own.setUserData(t.owner, up.Id, { IsFavorite: false });
    assert.deepEqual((await t.sync()).keep, { removing: 1, forever: 0 });
    await t.whileStopped(() => undefined);
    assert.deepEqual((await t.sync()).offload, { removed: 1, waiting: 0 });
    assert.ok(t.hasPointer(keyOf(UP)) && !existsSync(t.copyFile(UP_PATH)) && t.record(keyOf(UP)) === undefined);

    const lost = await t.copied(keyOf(LOST), HEART, LOST_PATH);
    t.own.setUserData(t.owner, lost.Id, { IsFavorite: false });
    assert.deepEqual((await t.sync()).keep, { removing: 1, forever: 0 });
    await t.whileStopped(() => rmSync(t.copyFile(LOST_PATH)));
    const scans = t.own.requests.filter((r) => r.path === `/Items/${LIBS.shows.itemId}/Refresh`).length;
    await t.sync();
    assert.equal(t.record(keyOf(LOST)), undefined, 'the record goes with its file');
    assert.deepEqual(t.alex.store.removed.all().map((r) => [r.itemKey, r.why]), [[keyOf(LOST), 'unhearted'], [keyOf(UP), 'unhearted']], 'both recorded, one by the removal and one by the run after the stop');
    assert.ok(t.own.requests.filter((r) => r.path === `/Items/${LIBS.shows.itemId}/Refresh`).length > scans, 'and the TV library is scanned');
    t.scanOut(lost);
    await t.sync();
    assert.ok(t.hasPointer(keyOf(LOST)), 'the pointer comes back once the server no longer lists the copy');
  } finally {
    await t.close();
  }
});

test("emby: a fresh copy is never removed while the server still lists its pointer, which Emby shows in the copy's place", async () => {
  const t = await scenario('emby');
  try {
    const pointer = t.item(keyOf(UP), t.pointerPath(keyOf(UP)));
    t.own.setUserData(t.owner, pointer.Id, HEART);
    await t.alex.call('POST', '/api/settings', { save: { enabled: true } });
    await eventually(async () => (t.record(keyOf(UP))?.status.state === 'saved' ? true : undefined));
    t.item(keyOf(UP), `${SAVED_ON_SERVER}/${UP_PATH}`);
    for (let i = 0; i < 3; i++) assert.equal((await t.sync()).keep, undefined);
    assert.deepEqual([t.record(keyOf(UP))?.status.state, existsSync(t.copyFile(UP_PATH))], ['saved', true]);
  } finally {
    await t.close();
  }
});

test("a fresh copy is never judged while the heart is still on its way onto it from the pointer", async () => {
  const t = await scenario('jellyfin');
  try {
    const pointer = t.item(keyOf(UP), t.pointerPath(keyOf(UP)));
    t.own.setUserData(t.owner, pointer.Id, HEART);
    await t.alex.call('POST', '/api/settings', { save: { enabled: true } });
    await eventually(async () => (t.record(keyOf(UP))?.status.state === 'saved' ? true : undefined));
    const copy = t.item(keyOf(UP), `${SAVED_ON_SERVER}/${UP_PATH}`);
    t.own.failing = new RegExp(`^/Users/[0-9a-f]+/Items/${copy.Id}/UserData$`);
    const moved = await t.sync();
    assert.equal(moved.carry?.ok, false, 'the heart could not be written onto the copy');
    t.scanOut(pointer);
    for (let i = 0; i < 2; i++) assert.equal((await t.sync()).keep, undefined);
    assert.equal(t.record(keyOf(UP))?.status.state, 'saved');

    t.own.failing = undefined;
    await t.sync();
    assert.equal(t.own.userDataOf(t.owner, copy.Id).IsFavorite, true);
    await t.sync();
    assert.deepEqual([t.record(keyOf(UP))?.status.state, existsSync(t.copyFile(UP_PATH))], ['saved', true]);
  } finally {
    await t.close();
  }
});

test('turning hearts off in Settings stops new copies, and removes none already made', async () => {
  const t = await scenario();
  try {
    await t.copied(keyOf(UP), HEART, UP_PATH);
    assert.equal((await t.alex.call('POST', '/api/settings', { protect: { hearted: false } })).status, 200);
    for (let i = 0; i < 2; i++) assert.equal((await t.sync()).keep, undefined);
    assert.deepEqual([t.record(keyOf(UP))?.status.state, existsSync(t.copyFile(UP_PATH))], ['saved', true]);
  } finally {
    await t.close();
  }
});

// "What About Bob?" (owner, 2026-12-20): nothing about a title changes while a player plays it (playing.ts).
for (const kind of ['emby', 'jellyfin'] as ServerKind[]) {
  test(`${kind}: while the friend's stream plays, the copy saved meanwhile waits whole beside its place and the pointer stays; once the player stops, it lands and takes the pointer's place with what the player recorded`, async () => {
    const t = await scenario(kind);
    try {
      const pointer = t.item(keyOf(LOST), t.pointerPath(keyOf(LOST)));
      const pointerRel = t.pointerPath(keyOf(LOST)).slice(ON_SERVER.length + 1);
      t.own.setUserData(t.owner, pointer.Id, { PlaybackPositionTicks: 9_000_000_000, LastPlayedDate: '2026-12-20T20:15:00.0000000Z' });
      t.own.playing.push({ itemId: pointer.Id });
      assert.equal((await t.alex.call('POST', '/api/settings', { save: { enabled: true } })).status, 200);
      await eventually(async () => {
        const s = t.record(keyOf(LOST))?.status;
        return s?.state === 'copying' && s.bytes === 3000 && s.total === 3000 ? true : undefined;
      });
      for (let i = 0; i < 2; i++) {
        const sync = await t.sync();
        assert.equal(t.record(keyOf(LOST))?.status.state, 'copying', 'whole, and not in place while it plays');
        assert.equal(existsSync(t.copyFile(LOST_PATH)), false);
        assert.ok(t.hasPointer(keyOf(LOST)) && existsSync(t.pointerFile(pointerRel)), 'the pointer being played stays');
        assert.equal(sync.carry?.ok && sync.carry.taken, 0, 'nothing is carried while it plays');
      }
      const asked = t.friend.streams.length;

      // Paused at 1 h 15 and closed: the player stops. The copy lands with nothing asked of the friend again.
      t.own.playing.length = 0;
      t.own.setUserData(t.owner, pointer.Id, { PlaybackPositionTicks: 45_000_000_000, LastPlayedDate: '2026-12-20T21:30:00.0000000Z' });
      await t.sync();
      await eventually(async () => (t.record(keyOf(LOST))?.status.state === 'saved' ? true : undefined));
      assert.equal(t.friend.streams.length, asked, 'the whole copy is not fetched again');
      const copy = t.item(keyOf(LOST), `${SAVED_ON_SERVER}/${LOST_PATH}`);
      await t.sync();
      assert.equal(t.hasPointer(keyOf(LOST)), false);
      assert.equal(t.own.userDataOf(t.owner, copy.Id).PlaybackPositionTicks, 45_000_000_000, 'the copy resumes where the player stopped');
    } finally {
      await t.close();
    }
  });
}

test('a copy going back to streaming is not deleted while a player plays it, as the copy or as the version Emby folds it into; it goes once the player stops', async () => {
  const t = await scenario('emby');
  try {
    const copy = await t.copied(keyOf(UP), HEART, UP_PATH);
    t.own.setUserData(t.owner, copy.Id, { IsFavorite: false });
    const decided = await t.sync();
    assert.deepEqual(decided.keep, { removing: 1, forever: 0 });
    t.own.playing.push({ itemId: 'f'.repeat(32), sourceId: copy.Id });
    for (let i = 0; i < 2; i++) {
      await t.sync();
      assert.ok(existsSync(t.copyFile(UP_PATH)), 'the copy being played stays');
    }
    t.own.playing.length = 0;
    await t.sync();
    await eventually(async () => (existsSync(t.copyFile(UP_PATH)) ? undefined : true));
    assert.equal(t.record(keyOf(UP)), undefined);
  } finally {
    await t.close();
  }
});

test('when the server cannot say what is playing, nothing is swapped that sync, and the next one that can swaps', async () => {
  const t = await scenario('jellyfin');
  try {
    const pointer = t.item(keyOf(LOST), t.pointerPath(keyOf(LOST)));
    t.own.setUserData(t.owner, pointer.Id, { PlaybackPositionTicks: 9_000_000_000 });
    assert.equal((await t.alex.call('POST', '/api/settings', { save: { enabled: true } })).status, 200);
    await eventually(async () => (t.record(keyOf(LOST))?.status.state === 'saved' ? true : undefined));
    t.item(keyOf(LOST), `${SAVED_ON_SERVER}/${LOST_PATH}`);
    t.own.failing = /^\/Sessions$/;
    await t.sync();
    assert.equal(t.hasPointer(keyOf(LOST)), true);
    t.own.failing = undefined;
    await t.sync();
    assert.equal(t.hasPointer(keyOf(LOST)), false);
  } finally {
    await t.close();
  }
});
