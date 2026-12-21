import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DryRun, Movie, PointerPlan } from '../../src/domain.ts';
import { betterCopies } from '../../src/quality.ts';
import type { View } from '../../src/view.ts';
import { startMediaPeer } from '../fakes/mediaPeer.ts';
import { asFriend, FRIEND_TOKEN, friendMovie, keyOf, startFakeFriend } from '../fakes/friend.ts';
import { LIBS, rawMovie, startFakeMediaServer } from '../fakes/mediaServer.ts';

// Better copy now (owner, 2026-12-21; src/quality.ts, betterCopies; Home's card, web/home.js): when a friend's copy
// that was tagged Lower quality is replaced by a better one, the titles you heart, watch or saved say so on Home.

const X265 = { release: 'Digger.2026.1080p.WEBRip.x265-LuCYs', codec: 'hevc', hdr: false, height: 1080 };
const WEBDL = { release: 'Digger.2026.1080p.WEB-DL.H.264-GROUP', codec: 'h264', hdr: false, height: 1080, videoKbps: 8_000 };

for (const kind of ['emby', 'jellyfin'] as const) {
  test(`${kind}: the friend's Radarr replaces a reduced copy; a title you hearted shows Better copy now, one you didn't stays off Home`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mediapeer-better-'));
    const digger = { item: friendMovie('Digger', 2026, '7001', { quality: { ...X265 } }) };
    const quiet = { item: friendMovie('Quiet', 2025, '7002', { quality: { ...X265, release: 'Quiet.2025.1080p.WEBRip.x265-LuCYs' } }) };
    const friend = await startFakeFriend([digger, quiet]);
    const own = await startFakeMediaServer({ kind, libraries: [LIBS.movies, LIBS.shows], items: [] });
    const alex = await startMediaPeer('Alex', { pointers: { root: join(dir, 'pointers'), rootOnServer: '/data/mediapeer' }, dir: join(dir, 'data') });
    try {
      const login = { kind, url: own.url, adminUser: own.admin.name, adminPassword: own.admin.password, sharedLibraryIds: [LIBS.movies.itemId, LIBS.shows.itemId] };
      assert.equal((await alex.call('POST', '/api/setup/server', login)).status, 200);
      const sam = asFriend({ name: 'sam', url: friend.url, outboundToken: FRIEND_TOKEN, inboundTokenHash: '00' });
      alex.store.put({ friends: [sam] });
      assert.equal((await alex.call('POST', '/api/write-mode', { movieLibraryId: LIBS.movies.itemId, tvLibraryId: LIBS.shows.itemId })).status, 200);
      const view = async (): Promise<View> => (await alex.call('GET', '/api/view')).body;
      assert.deepEqual(alex.store.get('dryRun')!.pointers.map((p) => p.item.lowerQuality), [true, true]);

      // Digger's pointer, scanned in and hearted.
      const pointer = alex.store.pointers().find((p) => p.itemKey === keyOf(digger.item))!;
      const item = rawMovie(LIBS.movies, 'Digger', 2026, { Tmdb: '7001' }, { Path: `/data/mediapeer/${pointer.relPath}` });
      own.items.push(item);
      own.setUserData(own.owner.Id, item.Id, { IsFavorite: true });
      await alex.call('POST', '/api/sync');
      assert.deepEqual((await view()).better, []);

      // Sam's Radarr finds a WEB-DL of both.
      digger.item.quality = { ...WEBDL };
      quiet.item.quality = { ...WEBDL, release: 'Quiet.2025.1080p.WEB-DL.H.264-GROUP' };
      await alex.call('POST', '/api/sync');
      assert.deepEqual(alex.store.get('betterCopies')!.map((b) => b.itemKey).sort(), [keyOf(digger.item), keyOf(quiet.item)]);
      const better = (await view()).better;
      assert.deepEqual(better.map((b) => [b.title, b.from, b.saved]), [['Digger (2026)', sam.id, undefined]], 'only the title you hearted');
      await alex.call('POST', '/api/sync');
      assert.equal((await view()).better.length, 1, 'it stays after the next sync');

      // The better copy went again: tagged again, the line goes.
      digger.item.quality = { ...X265 };
      await alex.call('POST', '/api/sync');
      assert.deepEqual((await view()).better, []);
    } finally {
      await alex.close();
      await own.close();
      await friend.close();
    }
  });
}

const plan = (lower: boolean[]): DryRun => ({
  pointers: lower.map((l, i): PointerPlan => {
    const item: Movie = { ...friendMovie(`Film ${i}`, 2020, String(i)), ...(l && { lowerQuality: true as const }) };
    return { relPath: `Movies/Film ${i}`, itemKey: keyOf(item), playUrl: '', mtime: '', item, sources: [{ friend: '5a000001' as never, key: keyOf(item) }] };
  }),
  skipped: [],
  counts: { movies: lower.length, episodes: 0, skipped: { owned: 0, duplicate: 0, 'disc-image': 0, 'no-provider-id': 0, 'special-season': 0 } },
});

test('a better copy is one whose tag went: not a title new to the plan, not one still tagged; kept 14 days, or until tagged again or gone', () => {
  const now = new Date('2026-12-21T12:00:00Z');
  assert.deepEqual(betterCopies(undefined, plan([false]), [], now), [], 'no plan before: nothing to compare');
  assert.deepEqual(betterCopies(plan([false, true]), plan([false, true]), [], now), [], 'nothing changed');
  const found = betterCopies(plan([true, true]), plan([false, true]), [], now);
  assert.deepEqual(found, [{ itemKey: 'movie:tmdb:0', title: 'Film 0 (2020)', from: '5a000001', at: now.toISOString() }]);
  const later = (days: number) => new Date(now.getTime() + days * 86_400_000);
  assert.equal(betterCopies(plan([false, true]), plan([false, true]), found, later(13)).length, 1);
  assert.equal(betterCopies(plan([false, true]), plan([false, true]), found, later(15)).length, 0, 'after 14 days');
  assert.equal(betterCopies(plan([false, true]), plan([true, true]), found, later(1)).length, 0, 'tagged again');
  assert.equal(betterCopies(plan([false, true]), { ...plan([]), pointers: plan([false, true]).pointers.slice(1) }, found, later(1)).length, 0, 'its pointer gone');
});
