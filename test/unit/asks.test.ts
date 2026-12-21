import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Ask } from '../../src/domain.ts';
import { startMediaPeer } from '../fakes/mediaPeer.ts';
import { asFriend, FRIEND_TOKEN, friendEpisode, friendMovie, keyOf, startFakeFriend } from '../fakes/friend.ts';
import type { FriendTitle } from '../fakes/friend.ts';
import { LIBS, rawEpisode, rawMovie, rawSeries, startFakeMediaServer } from '../fakes/mediaServer.ts';

const ON_SERVER = '/data/mediapeer';
const UP = friendMovie('Up', 2009, '14160', { container: 'mkv', sizeBytes: 2_500_000_000 });
const HEAT = friendMovie('Heat', 1995, '949', { container: 'mkv' });
const LOST = friendEpisode('Lost', 2004, '73739', 1, 1, { container: 'mkv' });
const DAY = 86_400_000;

async function scenario(titles: FriendTitle[]) {
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-asks-'));
  const friend = await startFakeFriend(titles);
  const own = await startFakeMediaServer({ kind: 'jellyfin', libraries: [LIBS.movies, LIBS.shows], items: [] });
  const saves = { root: join(dir, 'saves'), rootOnServer: '/data/saved' };
  const alex = await startMediaPeer('Alex', { pointers: { root: join(dir, 'pointers'), rootOnServer: ON_SERVER }, saves, dir: join(dir, 'data') });
  const login = { kind: own.kind, url: own.url, adminUser: own.admin.name, adminPassword: own.admin.password, sharedLibraryIds: [LIBS.movies.itemId] };
  assert.equal((await alex.call('POST', '/api/setup/server', login)).status, 200);
  alex.store.put({ friends: [asFriend({ name: 'Sam', url: friend.url, outboundToken: FRIEND_TOKEN, inboundTokenHash: '00' })] });
  assert.equal((await alex.call('POST', '/api/write-mode', { movieLibraryId: LIBS.movies.itemId, tvLibraryId: LIBS.shows.itemId })).status, 200);
  const pathOf = (key: string) => `${ON_SERVER}/${alex.store.pointers().find((p) => p.itemKey === key)!.relPath}`;
  const show = rawSeries(LIBS.shows, 'Lost', 2004, { Tvdb: '73739' });
  own.items.push(show);
  return {
    friend,
    own,
    alex,
    // The server has scanned the pointer in, and the owner has hearted it or is part-way through it.
    hearted(item: typeof UP) {
      const raw = rawMovie(LIBS.movies, item.title, item.year!, { Tmdb: item.ids.tmdb! }, { Path: pathOf(keyOf(item)) });
      own.items.push(raw);
      own.setUserData(own.owner.Id, raw.Id, { IsFavorite: true });
    },
    watching(item: typeof LOST) {
      const raw = rawEpisode(show, item.season, item.episode, { Path: pathOf(keyOf(item)) });
      own.items.push(raw);
      own.setUserData(own.owner.Id, raw.Id, { PlaybackPositionTicks: 1000, LastPlayedDate: new Date().toISOString() });
    },
    sync: async () => (await alex.call('POST', '/api/sync')).body,
    asks: async (): Promise<Ask[]> => (await alex.call('GET', '/api/asks')).body.asks,
    answer: (itemKey: string, answer: unknown) => alex.call('POST', '/api/asks', { itemKey, answer }),
    gone: (item: typeof UP | typeof LOST) => friend.titles.delete(keyOf(item)),
    close: async () => {
      await alex.close();
      await friend.close();
      await own.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('Ask mode copies nothing ahead; when the friend removes a hearted or watched title you have no copy of, "Get it back?" opens', async () => {
  const t = await scenario([{ item: UP, file: { bytes: new Uint8Array(10) } }, { item: HEAT }, { item: LOST }]);
  try {
    assert.equal((await t.alex.call('POST', '/api/settings', { save: { enabled: true, mode: 'ask' } })).status, 200);
    t.hearted(UP);
    t.watching(LOST);
    const first = await t.sync();
    assert.deepEqual(first.protect, { ok: true, protected: 2, queued: 0, dropped: 0 }, 'protected, but nothing queued in Ask mode');
    assert.deepEqual(t.friend.streams, []);

    t.gone(UP);
    t.gone(LOST);
    t.gone(HEAT);
    const second = await t.sync();
    assert.equal(second.asked, 2);
    assert.deepEqual(t.alex.store.pointers(), [], 'the pointers go as before');
    const asks = await t.asks();
    assert.deepEqual(
      asks.map(({ itemKey, title, reasons, sizeBytes, state }) => ({ itemKey, title, reasons, sizeBytes, state })),
      [
        { itemKey: keyOf(LOST), title: 'Lost (2004) - S01E01', reasons: ['watching'], sizeBytes: undefined, state: 'open' },
        { itemKey: keyOf(UP), title: 'Up (2009)', reasons: ['hearted'], sizeBytes: 2_500_000_000, state: 'open' },
      ].sort((a, b) => a.itemKey.localeCompare(b.itemKey)),
      'Heat was not protected, so no question',
    );

    const view = (await t.alex.call('GET', '/api/view')).body;
    const byKey = (a: Ask, b: Ask) => a.itemKey.localeCompare(b.itemKey);
    assert.deepEqual([...view.asks].sort(byKey), [...asks].sort(byKey), 'the page shows both questions');
    assert.deepEqual(view.arr, { radarr: { state: 'not-set-up' }, sonarr: { state: 'not-set-up' } }, 'and that a yes cannot download them');

    assert.equal((await t.sync()).asked, 2, 'a later sync opens no second question');
  } finally {
    await t.close();
  }
});

test('Save mode with a saved copy asks nothing; a friend who is offline is not a removal', async () => {
  const t = await scenario([{ item: UP, file: { bytes: new Uint8Array(10) } }, { item: LOST }]);
  try {
    t.hearted(UP);
    t.watching(LOST);
    await t.sync();
    t.alex.store.saves.put({ itemKey: keyOf(UP), relPath: 'Movies/Up (2009) [tmdbid-14160]/Up (2009).mkv', reasons: ['hearted'], by: 'protected', createdAt: new Date().toISOString(), status: { state: 'saved', bytes: 10, savedAt: new Date().toISOString() } });

    await t.friend.goOffline();
    const offline = await t.sync();
    assert.equal(offline.friend.ok, false);
    assert.deepEqual(await t.asks(), []);

    await t.friend.comeBack();
    t.gone(UP);
    t.gone(LOST);
    await t.sync();
    assert.deepEqual((await t.asks()).map((a) => a.itemKey), [keyOf(LOST)], 'Up has a saved copy');
  } finally {
    await t.close();
  }
});

test('"Get it back?" opens only when no friend has the title: a friend who is offline counts with what they last had', async () => {
  const t = await scenario([{ item: UP, file: { bytes: new Uint8Array(10) } }]);
  const riley = await startFakeFriend([{ item: UP }]);
  try {
    assert.equal((await t.alex.call('POST', '/api/settings', { save: { enabled: true, mode: 'ask' } })).status, 200);
    t.hearted(UP);
    const [sam] = t.alex.store.get('friends');
    t.alex.store.put({ friends: [sam!, asFriend({ id: '5a000002', name: 'Riley', url: riley.url, outboundToken: FRIEND_TOKEN, inboundTokenHash: '01' })] });
    await t.sync();

    t.gone(UP);
    assert.equal((await t.sync()).asked, 0, 'Riley has it');
    assert.deepEqual(t.alex.store.pointers().map((p) => p.itemKey), [keyOf(UP)], 'its pointer stays');
    await riley.goOffline();
    assert.equal((await t.sync()).asked, 0, 'Riley had it at the last look');
    await riley.comeBack();
    riley.titles.clear();
    assert.equal((await t.sync()).asked, 1);
    assert.deepEqual((await t.asks()).map((a) => a.itemKey), [keyOf(UP)]);
  } finally {
    await riley.close();
    await t.close();
  }
});

test('a question closes when the friend has the title again or you add it yourself, and is let go after 7 days', async () => {
  const t = await scenario([{ item: UP }, { item: LOST }]);
  try {
    t.hearted(UP);
    t.watching(LOST);
    await t.sync();
    t.gone(UP);
    t.gone(LOST);
    await t.sync();
    assert.equal((await t.asks()).length, 2);

    t.friend.titles.set(keyOf(UP), { item: UP });
    t.own.items.push(rawEpisode(t.own.items.find((i) => i.Type === 'Series')!, 1, 1, { Path: '/media/tv/Lost/Season 1/Lost S1E1.mkv' }));
    await t.sync();
    assert.deepEqual(await t.asks(), [], 'Up is back at the friend, Lost is yours now');

    t.gone(UP);
    await t.sync();
    const [ask] = await t.asks();
    assert.equal(ask!.state, 'open');
    t.alex.store.asks.put({ ...ask!, askedAt: new Date(Date.now() - 7 * DAY - 1000).toISOString() });
    await t.sync();
    const [expired] = await t.asks();
    assert.equal(expired!.state, 'expired');
    assert.equal((await t.answer(keyOf(UP), 'yes')).status, 409, 'too late to answer');
    assert.deepEqual((await t.alex.call('GET', '/api/view')).body.asks, [], 'an expired question leaves the page');
  } finally {
    await t.close();
  }
});

test('answers: no is final; yes with no Radarr says so and can be tried again; bad answers are refused', async () => {
  const t = await scenario([{ item: UP }, { item: LOST }]);
  try {
    t.hearted(UP);
    t.watching(LOST);
    await t.sync();
    t.gone(UP);
    t.gone(LOST);
    await t.sync();

    for (const body of [{ itemKey: keyOf(UP) }, { itemKey: keyOf(UP), answer: 'maybe' }, { itemKey: 5, answer: 'yes' }, { itemKey: keyOf(UP), answer: 'yes', extra: 1 }]) {
      assert.equal((await t.alex.call('POST', '/api/asks', body)).status, 400, JSON.stringify(body));
    }
    assert.equal((await t.answer('movie:tmdb:1', 'yes')).status, 404);

    const no = await t.answer(keyOf(LOST), 'no');
    assert.equal(no.status, 200);
    assert.equal(no.body.state, 'no');
    assert.equal((await t.answer(keyOf(LOST), 'yes')).status, 409, 'no is final');

    const yes = await t.answer(keyOf(UP), 'yes');
    assert.equal(yes.status, 200);
    assert.deepEqual([yes.body.state, yes.body.error], ['failed', 'Radarr is not set up, so MediaPeer cannot download it for you.']);
    const failed = (await t.alex.call('GET', '/api/view')).body.asks;
    assert.deepEqual(failed.map((a: Ask) => [a.itemKey, a.state, a.state === 'failed' && a.error]), [[keyOf(UP), 'failed', yes.body.error]], 'a failed yes stays on the page to try again; a no leaves it');
    assert.equal((await t.answer(keyOf(UP), 'yes')).body.state, 'failed', 'a failed yes can be tried again');
    t.friend.titles.set(keyOf(UP), { item: UP });
    await t.sync();
    assert.deepEqual(await t.asks(), [{ ...no.body }], 'a failed yes closes when the friend has the title again');

    t.gone(UP);
    await t.sync();
    assert.equal((await t.answer(keyOf(UP), 'yes')).body.state, 'failed');
    assert.equal((await t.answer(keyOf(UP), 'no')).body.state, 'no', 'or is let go with a no');
    assert.deepEqual((await t.alex.call('GET', '/api/view')).body.asks, [], 'a no leaves the page');
  } finally {
    await t.close();
  }
});

test('settings take Save or Ask mode and refuse anything else; a stored setting from before Ask mode reads as Save', async () => {
  const t = await scenario([]);
  try {
    assert.equal((await t.alex.call('GET', '/api/settings')).body.save.mode, 'save');
    assert.equal((await t.alex.call('POST', '/api/settings', { save: { mode: 'later' } })).status, 400);
    assert.equal((await t.alex.call('POST', '/api/settings', { save: { mode: 'ask' } })).body.save.mode, 'ask');
    t.alex.store.put({ saveSettings: { enabled: true, limitBytes: 20e9, freeFloor: 0.15 } as never });
    assert.deepEqual((await t.alex.call('GET', '/api/settings')).body.save, { enabled: true, mode: 'save', limitBytes: 20e9, freeFloor: 0.15, handoff: true, fillGaps: false, save4k: false });
  } finally {
    await t.close();
  }
});
