import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sha256 } from '../../src/pairing.ts';
import { asFriend } from '../fakes/friend.ts';
import { startMediaPeer } from '../fakes/mediaPeer.ts';
import { LIBS, rawMovie, startFakeMediaServer } from '../fakes/mediaServer.ts';

// Lower quality end to end on one MediaPeer (src/quality.ts, src/resolver.ts; owner, 2026-12-21): every copy is in the
// catalog friends read and streams to them; a reduced one carries lowerQuality, which their page shows as "Lower
// quality, upgrade on the way". Nothing is hidden, so there is nothing to share anyway.

const TOKEN = 't'.repeat(43);
const HEVC = [{ Type: 'Video', Codec: 'hevc', VideoRange: 'SDR', BitRate: 3_400_000 }];
const H264 = [{ Type: 'Video', Codec: 'h264', VideoRange: 'SDR', BitRate: 9_000_000 }];

for (const kind of ['emby', 'jellyfin'] as const) {
  test(`${kind}: every copy is shared and streams to friends; a reduced one is tagged; nothing is hidden or left to share anyway`, async () => {
    const digger = rawMovie(LIBS.movies, 'Digger', 2026, { Tmdb: '7001' }, {
      Path: '/media/movies/Digger (2026)/Digger.2026.REPACK.1080p.WEBRip.HEVC.10bit.AAC5.1-LuCYs.mkv',
      Width: 1920,
      Height: 1080,
      Size: 3_300_000_000,
      Streams: HEVC,
    });
    // Renamed by Radarr: the name no longer says x265, the server's measure does.
    const renamed = rawMovie(LIBS.movies, 'Quiet', 2025, { Tmdb: '7002' }, { Width: 1920, Height: 800, Size: 2_000_000_000, Streams: HEVC });
    const heat = rawMovie(LIBS.movies, 'Heat', 1995, { Tmdb: '949' }, { Path: '/media/movies/Heat (1995)/Heat.1995.1080p.BluRay.x264-GROUP.mkv', Width: 1920, Height: 800, Size: 9_000_000_000, Streams: H264 });
    digger.bytes = Buffer.alloc(1000, 1);
    const own = await startFakeMediaServer({ kind, libraries: [LIBS.movies], items: [digger, renamed, heat] });
    const alex = await startMediaPeer('Alex');
    try {
      const login = { kind, url: own.url, adminUser: own.admin.name, adminPassword: own.admin.password, sharedLibraryIds: [LIBS.movies.itemId] };
      assert.equal((await alex.call('POST', '/api/setup/server', login)).status, 200);
      // As 0.5.0-beta.17 left the store: a title shared anyway, and the list the bar hid.
      alex.store.put({ sharedAnyway: ['movie:tmdb:7001'], belowBar: [{ key: 'movie:tmdb:7002', title: 'Quiet (2025)', rule: 'x265 (HD)', why: 'x' }] } as never);
      await alex.call('POST', '/api/sync');
      const setupWrites = own.writes().length;
      alex.store.put({ friends: [asFriend({ name: 'Sam', url: 'http://127.0.0.1:9', outboundToken: 'x', inboundTokenHash: sha256(TOKEN) })] });
      const auth = { authorization: `Bearer ${TOKEN}` };
      const catalog = (await alex.peer('GET', '/api/peer/catalog', undefined, auth)).body;
      assert.deepEqual(catalog.movies.map((m: { title: string; lowerQuality?: true; sharedAnyway?: true }) => [m.title, m.lowerQuality, m.sharedAnyway]), [['Digger', true, undefined], ['Quiet', true, undefined], ['Heat', undefined, undefined]]);
      assert.deepEqual(catalog.movies[2].quality, { release: 'Heat.1995.1080p.BluRay.x264-GROUP', width: 1920, height: 800, codec: 'h264', hdr: false, videoKbps: 9_000 }, 'what the file is travels with it');
      assert.equal('belowBar' in catalog, false, 'no list of titles left out');
      assert.equal((await alex.peer('GET', '/api/peer/stream/movie/tmdb/7001', undefined, auth)).status, 200, 'a reduced copy streams to a friend');
      assert.deepEqual((await alex.peer('POST', '/api/peer/has', { keys: ['movie:tmdb:7001', 'movie:tmdb:949'] }, auth)).body, { has: ['movie:tmdb:7001', 'movie:tmdb:949'] });

      const view = (await alex.call('GET', '/api/view')).body;
      assert.deepEqual(Object.keys(view.quality), ['trash', 'upgrading'], 'the page has no hidden list');
      assert.equal((await alex.call('POST', '/api/quality/share', { key: 'movie:tmdb:7001', anyway: true })).status, 404, 'Share anyway is gone');
      assert.deepEqual([alex.store.get('sharedAnyway' as never), (alex.store.get('belowBar' as never) as unknown[]).length], [['movie:tmdb:7001'], 1], "the old rows are left for a downgrade, and never read");
      assert.deepEqual(own.writes().slice(setupWrites), [], 'nothing on the server changes');
    } finally {
      await alex.close();
      await own.close();
    }
  });
}
