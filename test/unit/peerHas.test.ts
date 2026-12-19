import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sha256 } from '../../src/pairing.ts';
import { startMediaPeer } from '../fakes/mediaPeer.ts';
import { LIBS, rawEpisode, rawMovie, rawSeries, startFakeMediaServer } from '../fakes/mediaServer.ts';
import type { FakeLibrary } from '../fakes/mediaServer.ts';
import { asFriend } from '../fakes/friend.ts';

// POST /api/peer/has (docs/screens.md): the friend's quick check asks which of its titles this MediaPeer still
// shares, before it removes a copy. A yes there lets a copy go, so it must be a title shared and on the server now.

const TOKEN = 't'.repeat(43);
const HOME: FakeLibrary = { name: 'Home', itemId: '2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c', guid: '5d0f5a7e-6b8a-4c6e-9b0e-0e6b4c1d2a05' };
const MATRIX = 'movie:tmdb:603';
const HEAT = 'movie:tmdb:949';
const FROZEN = 'movie:tmdb:109445';
const MONK = 'episode:tvdb:78490:1:1';

for (const kind of ['emby', 'jellyfin'] as const) {
  test(`${kind}: the friend learns which of its titles are still shared and on the server: deleted or unshared ones are not, a moved one is`, async () => {
    const show = rawSeries(LIBS.shows, 'Monk', 2002, { Tvdb: '78490' });
    const matrix = rawMovie(LIBS.movies, 'The Matrix', 1999, { Tmdb: '603' });
    const heat = rawMovie(LIBS.movies, 'Heat', 1995, { Tmdb: '949' });
    const own = await startFakeMediaServer({ kind, libraries: [LIBS.movies, LIBS.shows, HOME], items: [matrix, heat, show, rawEpisode(show, 1, 1), rawMovie(HOME, 'Frozen', 2013, { Tmdb: '109445' })] });
    const peer = await startMediaPeer('Alex');
    try {
      const login = { kind, url: own.url, adminUser: own.admin.name, adminPassword: own.admin.password, sharedLibraryIds: [LIBS.movies.itemId, LIBS.shows.itemId] };
      assert.equal((await peer.call('POST', '/api/setup/server', login)).status, 200);
      peer.store.put({ friends: [asFriend({ name: 'Sam', url: 'http://127.0.0.1:9', outboundToken: 'x', inboundTokenHash: sha256(TOKEN) })] });
      const has = async (keys: unknown, token = TOKEN) => peer.peer('POST', '/api/peer/has', { keys }, { authorization: `Bearer ${token}` });
      const asked = [MATRIX, HEAT, FROZEN, MONK, 'movie:tmdb:1'];
      const writes = own.writes().length;

      assert.equal((await has(asked, 'x'.repeat(43))).status, 401);
      for (const bad of [undefined, 'movie:tmdb:603', ['show:tvdb:78490'], [1]]) assert.equal((await has(bad)).status, 400, JSON.stringify(bad));
      assert.deepEqual((await has(asked)).body, { has: [MATRIX, HEAT, MONK] }, 'Frozen is in a library not shared');

      own.items.splice(own.items.indexOf(heat), 1);
      own.items.splice(own.items.indexOf(matrix), 1);
      own.items.push(rawMovie(LIBS.movies, 'The Matrix', 1999, { Tmdb: '603' }));
      assert.deepEqual((await has(asked)).body, { has: [MONK, MATRIX] }, 'Heat is gone; The Matrix is found under its new id');
      assert.equal(own.writes().length, writes, 'it only reads');
    } finally {
      await peer.close();
      await own.close();
    }
  });
}
