import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServerKind, SyncResult } from '../../src/domain.ts';
import type { Store } from '../../src/store.ts';
import { eventually, startMediaPeer } from '../fakes/mediaPeer.ts';
import { asFriend, FRIEND_TOKEN, friendMovie, keyOf, startFakeFriend } from '../fakes/friend.ts';
import { LIBS, rawMovie, startFakeMediaServer } from '../fakes/mediaServer.ts';
import type { FakeItem } from '../fakes/mediaServer.ts';

// The quick check (docs/screens.md), through the real sync loop
// against a fake friend and a fake Emby or Jellyfin. Each test names the rule it holds.

const ON_SERVER = '/data/mediapeer';
const SAVED_ON_SERVER = '/data/saved';
const UP = friendMovie('Up', 2009, '14160', { container: 'mkv' });
const UP_KEY = keyOf(UP);
const UP_PATH = 'Movies/Up (2009) [tmdbid-14160]/Up (2009).mkv';
const UP_POINTER = 'Movies/Up (2009) [tmdbid-14160]/Up (2009).strm';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Every write MediaPeer makes to its store, counted.
function countWrites(store: Store): () => number {
  let n = 0;
  const wrap = <T extends object>(target: T, names: (keyof T)[]) => {
    for (const name of names) {
      const fn = target[name] as (...args: unknown[]) => unknown;
      (target as Record<keyof T, unknown>)[name] = (...args: unknown[]) => {
        n++;
        return fn.apply(target, args);
      };
    }
  };
  wrap(store, ['put', 'changePointers']);
  for (const records of [store.saves, store.carries, store.asks]) wrap(records, ['put', 'drop']);
  return () => n;
}

// Up is the friend's; its pointer is written and on the own server, saving is on, and a full sync has run.
async function scenario(kind: ServerKind, opts: { quickMs?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-quick-'));
  const friend = await startFakeFriend([{ item: UP, file: { bytes: Uint8Array.from({ length: 5000 }, (_, i) => i % 251) } }]);
  const own = await startFakeMediaServer({ kind, libraries: [LIBS.movies, LIBS.shows], items: [] });
  const pointers = { root: join(dir, 'pointers'), rootOnServer: ON_SERVER };
  const saves = { root: join(dir, 'saves'), rootOnServer: SAVED_ON_SERVER };
  const alex = await startMediaPeer('Alex', { pointers, saves, dir: join(dir, 'data'), quickMs: opts.quickMs });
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
  const pointer = item(`${ON_SERVER}/${UP_POINTER}`);
  assert.equal((await alex.call('POST', '/api/settings', { save: { enabled: true } })).status, 200);
  const sync = async (): Promise<SyncResult> => (await alex.call('POST', '/api/sync')).body;
  await sync();
  return {
    alex,
    friend,
    own,
    sync,
    record: () => alex.store.saves.get(UP_KEY),
    hasPointer: () => alex.store.pointers().some((p) => p.itemKey === UP_KEY),
    copyFile: join(saves.root, UP_PATH),
    heart: (itemId: string, on: boolean) => own.setUserData(owner, itemId, { IsFavorite: on }),
    // A heart on the pointer, a quick check, the copy lands and the server scans it in; a full sync then takes the
    // pointer away and moves the heart onto the copy. Returns the copy's item.
    async hearted(): Promise<FakeItem> {
      own.setUserData(owner, pointer.Id, { IsFavorite: true });
      assert.ok(await alex.loop.quickCheck(), 'the heart is acted on');
      await eventually(async () => (alex.store.saves.get(UP_KEY)?.status.state === 'saved' ? true : undefined));
      const copy = item(`${SAVED_ON_SERVER}/${UP_PATH}`);
      await sync();
      assert.equal(alex.store.pointers().some((p) => p.itemKey === UP_KEY), false, 'the copy replaced its pointer');
      own.items.splice(own.items.indexOf(pointer), 1);
      assert.equal(own.userDataOf(owner, copy.Id).IsFavorite, true, 'the heart is on the copy');
      return copy;
    },
    pointer,
    close: async () => {
      await alex.close();
      await friend.close();
      await own.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

for (const kind of ['emby', 'jellyfin'] as ServerKind[]) {
  test(`${kind}: with nothing changed, a quick check reads only the own server's hearts, watching and plays; it asks the friend nothing and writes nothing`, async () => {
    const t = await scenario(kind);
    try {
      const writes = countWrites(t.alex.store);
      const [requests, reads] = [t.own.requests.length, t.friend.catalogReads()];
      for (let i = 0; i < 3; i++) assert.equal(await t.alex.loop.quickCheck(), undefined);
      const made = t.own.requests.slice(requests);
      assert.ok(made.length > 0, 'it did read');
      assert.deepEqual(made.filter((r) => r.method !== 'GET' || !(r.path === '/Users' || /Filters=/.test(r.query))), [], 'only users, hearts, part-watched and plays');
      assert.deepEqual([writes(), t.friend.catalogReads() - reads, t.friend.asks.length], [0, 0, 0]);
    } finally {
      await t.close();
    }
  });

  test(`${kind}: a heart is acted on at the next quick check: its copy starts, planned with the last friend catalog`, async () => {
    const t = await scenario(kind);
    try {
      const reads = t.friend.catalogReads();
      t.heart(t.pointer.Id, true);
      const acted = await t.alex.loop.quickCheck();
      assert.equal(t.friend.catalogReads(), reads, "the friend's catalog is not read again");
      assert.ok(acted?.protect?.ok && acted.protect.queued === 1, JSON.stringify(acted));
      assert.ok(t.alex.store.get('lastSync')!.at < acted.at, 'the page still shows the last full sync');
      await eventually(async () => (t.friend.streams.length > 0 ? true : undefined));
      assert.equal(await t.alex.loop.quickCheck(), undefined, 'acted on once');
    } finally {
      await t.close();
    }
  });
}

test('the quick check runs on its own timer; at 0 it is off', async () => {
  const on = await scenario('emby', { quickMs: 200 });
  try {
    on.heart(on.pointer.Id, true);
    await eventually(async () => (on.friend.streams.length > 0 ? true : undefined), 3_000);
  } finally {
    await on.close();
  }
  const off = await scenario('emby', { quickMs: 0 });
  try {
    off.heart(off.pointer.Id, true);
    await sleep(1_000);
    assert.deepEqual([off.friend.streams.length, off.record()], [0, undefined]);
  } finally {
    await off.close();
  }
});

for (const kind of ['emby', 'jellyfin'] as ServerKind[]) {
  test(`${kind}: un-hearted, one quick check decides and the next, a second later, puts the pointer back and deletes the copy; each asks the friend about that title, and its catalog is not read`, async () => {
    const t = await scenario(kind);
    try {
      const copy = await t.hearted();
      const reads = t.friend.catalogReads();
      t.heart(copy.Id, false);
      const decided = await t.alex.loop.quickCheck();
      assert.deepEqual([decided?.keep, decided?.offload], [{ removing: 1, forever: 0 }, undefined], 'the run that decides deletes nothing');
      assert.ok(existsSync(t.copyFile));
      assert.deepEqual(t.friend.asks, [[UP_KEY]]);
      await eventually(async () => (!existsSync(t.copyFile) && t.hasPointer() ? true : undefined), 5_000);
      assert.equal(t.record(), undefined);
      assert.deepEqual(t.friend.asks, [[UP_KEY], [UP_KEY]], 'asked again at removal time');
      assert.equal(t.friend.catalogReads(), reads);
    } finally {
      await t.close();
    }
  });

  test(`${kind}: someone starts the pointer as it comes back, before the copy's hearts and positions reach it: the next quick check carries them over and saves the watching copy`, async () => {
    const t = await scenario(kind);
    try {
      const copy = await t.hearted();
      const owner = t.own.owner.Id;
      t.heart(copy.Id, false);
      assert.deepEqual((await t.alex.loop.quickCheck())?.keep, { removing: 1, forever: 0 });
      // The run that removes the copy lists the server's items, then writes the pointer and asks for a scan. The server
      // scans the pointer in (Jellyfin 12.4 with the heart its old item had), and someone starts it before that run
      // reads the hearts and watching: the copy's data, un-hearted, has not reached the pointer yet.
      let started = false;
      t.own.beforeAnswer = (request) => {
        if (request.method !== 'POST' || !request.path.endsWith('/Refresh')) return;
        if (!started) {
          started = true;
          t.own.items.push(t.pointer);
          t.own.setUserData(owner, t.pointer.Id, { IsFavorite: kind === 'jellyfin', PlaybackPositionTicks: 5_000_000, LastPlayedDate: new Date().toISOString() });
        }
        if (!existsSync(t.copyFile) && t.own.items.includes(copy)) t.own.items.splice(t.own.items.indexOf(copy), 1);
      };
      await eventually(async () => (started && !existsSync(t.copyFile) && t.hasPointer() ? true : undefined), 5_000);
      await t.alex.loop.serial(async () => undefined);
      assert.equal(t.alex.store.carries.all().length, 1, "the copy's data waits for the pointer");

      const acted = await t.alex.loop.quickCheck();
      assert.deepEqual(acted?.carry, { ok: true, taken: 0, carried: 1, waiting: 0 }, JSON.stringify(acted));
      assert.ok(acted.protect?.ok && acted.protect.queued === 1, JSON.stringify(acted.protect));
      assert.deepEqual(t.record()?.reasons, ['watching']);
      const data = t.own.userDataOf(owner, t.pointer.Id);
      assert.deepEqual([data.IsFavorite, data.PlaybackPositionTicks], [false, 5_000_000], 'the un-heart came over, the position stayed');
    } finally {
      await t.close();
    }
  });

  test(`${kind}: the friend drops the title between the decision and the removal: the copy is kept for good`, async () => {
    const t = await scenario(kind);
    try {
      const copy = await t.hearted();
      t.heart(copy.Id, false);
      assert.deepEqual((await t.alex.loop.quickCheck())?.keep, { removing: 1, forever: 0 });
      t.friend.titles.delete(UP_KEY);
      await eventually(async () => (t.record()?.keptBecause ? true : undefined), 5_000);
      assert.deepEqual([t.record()?.keptBecause, t.record()?.status.state, existsSync(t.copyFile), t.hasPointer()], ['friend-lost', 'saved', true, false]);
      assert.deepEqual(t.friend.asks, [[UP_KEY], [UP_KEY]], 'the removal asked once, and the answer had no Up');
    } finally {
      await t.close();
    }
  });

  test(`${kind}: no answer at removal time: the copy waits, and is not kept for good; a full sync removes it later`, async () => {
    const t = await scenario(kind);
    try {
      const copy = await t.hearted();
      t.heart(copy.Id, false);
      assert.deepEqual((await t.alex.loop.quickCheck())?.keep, { removing: 1, forever: 0 });
      await t.friend.goOffline();
      await eventually(async () => (t.record()?.status.state === 'saved' ? true : undefined), 5_000);
      assert.deepEqual([t.record()?.keptBecause, existsSync(t.copyFile), t.hasPointer()], [undefined, true, false], 'it waits');
      assert.equal(await t.alex.loop.quickCheck(), undefined, 'nothing changed since: the quick check leaves it to the next sync');

      await t.friend.comeBack();
      assert.deepEqual((await t.sync()).keep, { removing: 1, forever: 0 });
      await eventually(async () => (!existsSync(t.copyFile) && t.hasPointer() ? true : undefined), 5_000);
    } finally {
      await t.close();
    }
  });
}

test('a friend whose MediaPeer has no has-titles call gives no answer: the quick check removes nothing and keeps nothing for good; full syncs still do', async () => {
  const t = await scenario('jellyfin');
  try {
    t.friend.knobs.old = true;
    const copy = await t.hearted();
    t.heart(copy.Id, false);
    const quick = await t.alex.loop.quickCheck();
    assert.ok(quick && !quick.friend.ok && /HTTP 404/.test(quick.friend.error), JSON.stringify(quick?.friend));
    assert.equal(quick.keep, undefined);
    assert.deepEqual([t.record()?.status.state, t.record()?.keptBecause, existsSync(t.copyFile)], ['saved', undefined, true]);

    assert.deepEqual((await t.sync()).keep, { removing: 1, forever: 0 });
    await eventually(async () => (!existsSync(t.copyFile) && t.hasPointer() ? true : undefined), 5_000);
  } finally {
    await t.close();
  }
});

test('a quick check never runs beside a sync: it waits in the same lane, and finds nothing new once the sync acted on the heart', async () => {
  const t = await scenario('emby');
  let release = () => {};
  try {
    t.friend.knobs.holdCatalog = new Promise<void>((resolve) => (release = resolve));
    const reads = t.friend.catalogReads();
    const full = t.sync();
    await eventually(async () => (t.friend.catalogReads() > reads ? true : undefined));
    t.heart(t.pointer.Id, true);
    const mark = t.own.requests.length;
    const careReads = () => t.own.requests.slice(mark).filter((r) => /Filters=IsFavorite/.test(r.query)).length;
    const quick = t.alex.loop.quickCheck();
    await sleep(300);
    assert.equal(careReads(), 0, 'the quick check has not started while the sync waits for the friend');
    release();
    t.friend.knobs.holdCatalog = undefined;
    const synced = await full;
    assert.ok(synced.protect?.ok && synced.protect.queued === 1, JSON.stringify(synced.protect));
    assert.equal(await quick, undefined, 'the sync acted on the heart');
    assert.equal(careReads(), 2, "one read by the sync, then one by the quick check");
    await eventually(async () => (t.friend.streams.length > 0 ? true : undefined));
  } finally {
    release();
    await t.close();
  }
});
