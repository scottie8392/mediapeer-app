import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ServerKind } from '../../src/domain.ts';
import { LIBS, rawEpisode, rawMovie, rawSeries, startFakeMediaServer } from '../fakes/mediaServer.ts';
import { eventually, startMediaPeer } from '../fakes/mediaPeer.ts';
import { friendCatalogs } from '../../src/store.ts';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);

for (const kind of ['emby', 'jellyfin'] as ServerKind[]) {
  test(`${kind}: the page gets a poster of the friend's movie or show through the friend's MediaPeer, only from the libraries shared`, async () => {
    const show = { ...rawSeries(LIBS.shows, 'Monk', 2002, { Tvdb: '78490', Tmdb: '1695' }), poster: PNG };
    const items = [
      rawMovie(LIBS.movies, 'The Matrix', 1999, { Tmdb: '603' }, { poster: PNG }),
      rawMovie(LIBS.movies, 'Heat', 1995, { Tmdb: '949' }),
      rawMovie(LIBS.family, 'Home Video', 2020, { Tmdb: '5' }, { poster: PNG }),
      show,
      rawEpisode(show, 1, 1),
    ];
    const theirs = await startFakeMediaServer({ kind, libraries: [LIBS.movies, LIBS.shows, LIBS.family], items });
    const mine = await startFakeMediaServer({ kind: 'emby', libraries: [LIBS.movies, LIBS.shows], items: [] });
    const alex = await startMediaPeer('Alex');
    const sam = await startMediaPeer('Sam');
    const login = (fake: typeof mine) => ({ kind: fake.kind, url: fake.url, adminUser: fake.admin.name, adminPassword: fake.admin.password, sharedLibraryIds: [LIBS.movies.itemId, LIBS.shows.itemId] });
    try {
      assert.equal((await alex.call('POST', '/api/setup/server', login(mine))).status, 200);
      assert.equal((await sam.call('POST', '/api/setup/server', login(theirs))).status, 200);
      assert.equal((await alex.call('GET', '/api/poster/movie:tmdb:603')).status, 404, 'not paired: no poster');
      const { code } = (await sam.call('POST', '/api/pair/code')).body;
      assert.equal((await alex.call('POST', '/api/pair/redeem', { code })).status, 200);
      await eventually(async () => (friendCatalogs(alex.store)[0] ? true : undefined));

      const poster = (key: string) => fetch(`${alex.adminUrl}/api/poster/${key}`, { headers: { authorization: `Bearer ${alex.cliToken}` } });
      for (const key of ['movie:tmdb:603', encodeURIComponent('movie:tmdb:603'), 'show:tvdb:78490', 'show:tmdb:1695']) {
        const res = await poster(key);
        assert.deepEqual([res.status, res.headers.get('content-type'), res.headers.get('cache-control')], [200, 'image/png', 'max-age=86400'], key);
        assert.deepEqual(new Uint8Array(await res.arrayBuffer()), PNG, key);
      }
      const asked = theirs.requests.filter((r) => r.path.endsWith('/Images/Primary'));
      assert.deepEqual(new URLSearchParams(asked[0]!.query).get('maxWidth'), '300', 'about 300 px wide');
      assert.deepEqual(new Set(asked.map((r) => r.path)), new Set([`/Items/${items[0]!.Id}/Images/Primary`, `/Items/${show.Id}/Images/Primary`]));

      const missing = await poster('movie:tmdb:949');
      assert.deepEqual([missing.status, missing.headers.get('cache-control')], [404, null], 'a title with no poster: the page shows a plain tile');
      const before = theirs.requests.length;
      for (const key of ['movie:tmdb:5', 'episode:tvdb:78490:1:1', 'movie:tvdb:603', 'movie:tmdb:..%2F..%2Fetc', 'show:tvdb:1', '%E0%A4%A']) {
        assert.equal((await poster(key)).status, 404, key);
      }
      assert.ok(!theirs.requests.slice(before).some((r) => r.path.includes(items[2]!.Id)), 'the unshared Family library is never asked');
      assert.equal((await alex.peer('GET', '/api/peer/image/movie:tmdb:603')).status, 401, 'the peer route takes the pairing token only');
      assert.equal((await alex.call('GET', '/api/peer/image/movie:tmdb:603')).status, 404, 'and is not on the admin listener');

      await sam.goOffline();
      assert.equal((await poster('movie:tmdb:603')).status, 503);
    } finally {
      await alex.close();
      await sam.close();
      await theirs.close();
      await mine.close();
    }
  });
}
