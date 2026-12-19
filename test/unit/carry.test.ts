import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServerKind } from '../../src/domain.ts';
import { applyCarries, carried } from '../../src/carry.ts';
import { checkRequest, WriteRefused } from '../../src/mediaserver.ts';
import { startMediaPeer } from '../fakes/mediaPeer.ts';
import { asFriend, FRIEND_TOKEN, friendMovie, keyOf, startFakeFriend } from '../fakes/friend.ts';
import { LIBS, rawMovie, startFakeMediaServer } from '../fakes/mediaServer.ts';
import type { FakeItem } from '../fakes/mediaServer.ts';

const ON_SERVER = '/data/mediapeer';
const UP = friendMovie('Up', 2009, '14160');
const HEAT = friendMovie('Heat', 1995, '949');
const EARLIER = '2026-11-01T20:00:00.0000000Z';
const LATER = '2026-12-01T20:00:00.0000000Z';

// You add a friend title to your own library yourself: the next sync drops its pointer, and what each user had on
// the pointer moves to your copy first.
async function scenario(kind: ServerKind) {
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-carry-'));
  const friend = await startFakeFriend([{ item: UP }, { item: HEAT }]);
  const own = await startFakeMediaServer({ kind, libraries: [LIBS.movies, LIBS.shows], items: [] });
  const alex = await startMediaPeer('Alex', { pointers: { root: join(dir, 'pointers'), rootOnServer: ON_SERVER }, dir: join(dir, 'data') });
  const login = { kind, url: own.url, adminUser: own.admin.name, adminPassword: own.admin.password, sharedLibraryIds: [LIBS.movies.itemId] };
  assert.equal((await alex.call('POST', '/api/setup/server', login)).status, 200);
  alex.store.put({ friends: [asFriend({ name: 'Sam', url: friend.url, outboundToken: FRIEND_TOKEN, inboundTokenHash: '00' })] });
  assert.equal((await alex.call('POST', '/api/write-mode', { movieLibraryId: LIBS.movies.itemId, tvLibraryId: LIBS.shows.itemId })).status, 200);
  const pointerItem = (title: string, year: number, tmdb: string): FakeItem => {
    const relPath = alex.store.pointers().find((p) => p.itemKey === `movie:tmdb:${tmdb}`)!.relPath;
    const item = rawMovie(LIBS.movies, title, year, { Tmdb: tmdb }, { Path: `${ON_SERVER}/${relPath}` });
    own.items.push(item);
    return item;
  };
  const ownCopy = (title: string, year: number, tmdb: string): FakeItem => {
    const item = rawMovie(LIBS.movies, title, year, { Tmdb: tmdb });
    own.items.push(item);
    return item;
  };
  const kid = { Id: 'b'.repeat(32), Name: 'kid', password: '', Policy: { IsAdministrator: false, EnableAllFolders: true } };
  own.users.push(kid);
  return {
    own,
    alex,
    kid: kid.Id,
    owner: own.owner.Id,
    pointerItem,
    ownCopy,
    pointerKeys: () => alex.store.pointers().map((p) => p.itemKey),
    close: async () => {
      await alex.close();
      await friend.close();
      await own.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

for (const kind of ['emby', 'jellyfin'] as ServerKind[]) {
  test(`${kind}: a title you add yourself gets every user's heart, played state and position from its pointer before the pointer goes`, async () => {
    const t = await scenario(kind);
    try {
      const up = t.pointerItem('Up', 2009, '14160');
      t.own.setUserData(t.owner, up.Id, { IsFavorite: true, PlaybackPositionTicks: 9_000_000_000, PlayCount: 2, LastPlayedDate: EARLIER });
      t.own.setUserData(t.kid, up.Id, { Played: true, PlayCount: 1, LastPlayedDate: EARLIER });
      t.pointerItem('Heat', 1995, '949');
      const mine = t.ownCopy('Up', 2009, '14160');

      const sync = (await t.alex.call('POST', '/api/sync')).body;
      assert.deepEqual(t.pointerKeys(), [keyOf(HEAT)]);
      assert.deepEqual(sync.carry, { ok: true, taken: 1, carried: 1, waiting: 0 });
      assert.deepEqual(t.own.userDataOf(t.owner, mine.Id), { IsFavorite: true, Played: false, PlayCount: 2, PlaybackPositionTicks: 9_000_000_000, LastPlayedDate: EARLIER });
      assert.deepEqual(t.own.userDataOf(t.kid, mine.Id), { Played: true, PlayCount: 1, PlaybackPositionTicks: 0, LastPlayedDate: EARLIER, ...(kind === 'jellyfin' && { IsFavorite: false }) });
      assert.equal(t.alex.store.carries.all().length, 0, 'nothing left waiting');

      const writes = t.own.writes().filter((w) => w.path.includes('UserData') || w.path.includes('FavoriteItems'));
      assert.ok(writes.length > 0 && writes.every((w) => w.path.endsWith(`/${mine.Id}/UserData`) || w.path.endsWith(`/FavoriteItems/${mine.Id}`)), 'writes only onto your copy');
      const again = (await t.alex.call('POST', '/api/sync')).body;
      assert.deepEqual(again.carry, { ok: true, taken: 0, carried: 0, waiting: 0 });
    } finally {
      await t.close();
    }
  });
}

test('your copy keeps its own newer play data; a heart-only pointer adds just the heart', async () => {
  const t = await scenario('jellyfin');
  try {
    const up = t.pointerItem('Up', 2009, '14160');
    const heat = t.pointerItem('Heat', 1995, '949');
    t.own.setUserData(t.owner, up.Id, { IsFavorite: true, PlaybackPositionTicks: 9_000_000_000, LastPlayedDate: EARLIER });
    t.own.setUserData(t.owner, heat.Id, { IsFavorite: true });
    const mineUp = t.ownCopy('Up', 2009, '14160');
    const mineHeat = t.ownCopy('Heat', 1995, '949');
    t.own.setUserData(t.owner, mineUp.Id, { PlaybackPositionTicks: 100, LastPlayedDate: LATER });
    t.own.setUserData(t.owner, mineHeat.Id, { Played: true, PlayCount: 1 });

    await t.alex.call('POST', '/api/sync');
    assert.deepEqual(t.pointerKeys(), []);
    assert.deepEqual(t.own.userDataOf(t.owner, mineUp.Id), { PlaybackPositionTicks: 100, LastPlayedDate: LATER }, 'played later on your copy: left as it is');
    assert.deepEqual(t.own.userDataOf(t.owner, mineHeat.Id), { IsFavorite: true, Played: true, PlayCount: 1, PlaybackPositionTicks: 0 }, 'the heart joins what was there');
  } finally {
    await t.close();
  }
});

test('when the users\' data on a pointer cannot be read, the pointer stays until a sync that can', async () => {
  const t = await scenario('jellyfin');
  try {
    const up = t.pointerItem('Up', 2009, '14160');
    t.own.setUserData(t.owner, up.Id, { IsFavorite: true });
    const mine = t.ownCopy('Up', 2009, '14160');
    t.own.failing = new RegExp(`/Items/${up.Id}$`);
    const failed = (await t.alex.call('POST', '/api/sync')).body;
    assert.equal(failed.carry.ok, false);
    assert.deepEqual(t.pointerKeys(), [keyOf(HEAT), keyOf(UP)], 'the pointer is still there');

    t.own.failing = undefined;
    const ok = (await t.alex.call('POST', '/api/sync')).body;
    assert.deepEqual(ok.carry, { ok: true, taken: 1, carried: 1, waiting: 0 });
    assert.deepEqual(t.pointerKeys(), [keyOf(HEAT)]);
    assert.equal(t.own.userDataOf(t.owner, mine.Id).IsFavorite, true);
  } finally {
    await t.close();
  }
});

test('a user-data client writes a heart, played state and position only onto the items it was given', () => {
  const user = 'a'.repeat(32);
  const target = 'c'.repeat(32);
  const other = 'd'.repeat(32);
  const body = { IsFavorite: true, Played: false, PlayCount: 1, PlaybackPositionTicks: 5, LastPlayedDate: LATER };
  const args = (extra = {}) => ({ targets: [target], body, ...extra });
  assert.doesNotThrow(() => checkRequest('userData', 'POST', `/Users/${user}/Items/${target}/UserData`, args()));
  assert.doesNotThrow(() => checkRequest('userData', 'POST', `/Users/${user}/FavoriteItems/${target}`, { targets: [target] }));
  const refused: [string, string, Parameters<typeof checkRequest>[3]][] = [
    ['POST', `/Users/${user}/Items/${other}/UserData`, args()],
    ['POST', `/Users/${user}/FavoriteItems/${other}`, { targets: [target] }],
    ['DELETE', `/Users/${user}/FavoriteItems/${target}`, { targets: [target] }],
    ['POST', `/Users/${user}/PlayedItems/${target}`, { targets: [target] }],
    ['POST', `/Users/${user}/Items/${target}/UserData`, args({ body: { ...body, Rating: 10 } })],
    ['POST', `/Users/${user}/Items/${target}/UserData`, args({ query: { userId: user } })],
    ['POST', `/Users/${user}/Items/${target}/UserData`, { body }],
    ['POST', `/Users/${user}/FavoriteItems/${target}`, { targets: [target], body: {} }],
    ['POST', `/Users/../Items/${target}/UserData`, args()],
    ['POST', `/Items/${target}`, args()],
    ['POST', '/Library/Refresh', args()],
  ];
  for (const [method, path, a] of refused) assert.throws(() => checkRequest('userData', method, path, a), WriteRefused, `${method} ${path} ${JSON.stringify(a)}`);
  for (const mode of ['readOnly', 'setup', 'library'] as const) {
    assert.throws(() => checkRequest(mode, 'POST', `/Users/${user}/Items/${target}/UserData`, args()), WriteRefused, mode);
  }
});

test("an exact carry (a copy going back to streaming) writes the copy's heart as it is, on or off, and clears a resume position the copy does not have", () => {
  const none = { favorite: false, played: false, playCount: 0, positionTicks: 0 };
  const stale = { favorite: true, played: false, playCount: 0, positionTicks: 9_000_000 };
  assert.equal(carried(none, stale), undefined, 'a plain carry never takes a heart away');
  assert.deepEqual(carried(none, stale, true), { ...stale, favorite: false, positionTicks: 0 }, 'un-hearted, never played on the copy: the old heart and position go');
  const played = { favorite: false, played: true, playCount: 1, positionTicks: 0, lastPlayed: LATER };
  assert.deepEqual(carried(played, stale, true), { favorite: false, played: true, playCount: 1, positionTicks: 0, lastPlayed: LATER });
  const newer = { ...none, positionTicks: 100, lastPlayed: LATER };
  assert.deepEqual(carried({ ...stale, lastPlayed: EARLIER }, newer, true), { ...newer, favorite: true }, 'played later where it goes: its play stays, the heart is the copy\'s');
  assert.equal(carried({ ...none, favorite: true }, { ...none, favorite: true }, true), undefined, 'nothing to change');
});

// Your server is untouched: a carry may add a heart or progress to your own file of a title, never take a heart away
// or reset progress you have. Only the pointer MediaPeer wrote gets a copy's data exactly as it was (un-hearted too).
test('an exact carry never takes a heart or progress from your own file; only the pointer gets the copy\'s data as it is', async () => {
  const unhearted = { favorite: false, played: false, playCount: 0, positionTicks: 0 };
  const carry = { itemKey: 'movie:tmdb:949', fromItemId: 'copy', users: [{ userId: 'u1', data: unhearted }], takenAt: new Date().toISOString(), exact: true as const };
  const yours = { favorite: true, played: true, playCount: 2, positionTicks: 4_000, lastPlayed: EARLIER };
  const onPointer = { favorite: true, played: false, playCount: 0, positionTicks: 9_000 };
  const data = new Map<string, typeof yours | typeof onPointer>([['own-file', yours], ['pointer', onPointer]]);
  const writes: [string, unknown][] = [];
  const client = {
    userIds: async () => ['u1'],
    userData: async (_u: string, id: string) => data.get(id),
    setUserData: async (_u: string, id: string, next: unknown) => void writes.push([id, next]),
  };
  const store = { carries: { all: () => [carry], drop: () => undefined } } as never;
  const own = { movies: [{ kind: 'movie', itemId: 'own-file', title: 'Heat', year: 1995, ids: { tmdb: '949' }, dateAdded: EARLIER, isDisc: false }], episodes: [], series: [] } as never;
  await applyCarries(store, () => client, own, new Date(), [{ itemKey: 'movie:tmdb:949', itemId: 'pointer' }]);
  assert.deepEqual(writes, [['pointer', { ...onPointer, favorite: false, positionTicks: 0 }]], 'your own file is left as it is');

  // A plain carry onto your file adds, and never lowers: a later position on the old item, a heart; your played stays.
  const added = carried({ favorite: true, played: false, playCount: 1, positionTicks: 100, lastPlayed: LATER }, { favorite: false, played: true, playCount: 3, positionTicks: 5_000, lastPlayed: EARLIER })!;
  assert.deepEqual(added, { favorite: true, played: true, playCount: 3, positionTicks: 5_000, lastPlayed: LATER });
});
