import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sha256 } from '../../src/pairing.ts';
import { asFriend } from '../fakes/friend.ts';
import { startMediaPeer } from '../fakes/mediaPeer.ts';
import { LIBS, rawMovie, startFakeMediaServer } from '../fakes/mediaServer.ts';

// The quality bar end to end on one MediaPeer (src/quality.ts, src/resolver.ts): a copy below TRaSH quality is not in
// the catalog friends read, does not stream to them, and is not one their quick check hears of; its owner sees it on
// the page with its reason, and can share it anyway, or hide it again.

const TOKEN = 't'.repeat(43);
const HEVC = [{ Type: 'Video', Codec: 'hevc', VideoRange: 'SDR', BitRate: 3_400_000 }];
const H264 = [{ Type: 'Video', Codec: 'h264', VideoRange: 'SDR', BitRate: 9_000_000 }];

for (const kind of ['emby', 'jellyfin'] as const) {
  test(`${kind}: a copy below the bar is hidden from friends, listed for its owner, and shared only when the owner says so`, async () => {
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
    const own = await startFakeMediaServer({ kind, libraries: [LIBS.movies], items: [digger, renamed, heat] });
    const alex = await startMediaPeer('Alex');
    try {
      const login = { kind, url: own.url, adminUser: own.admin.name, adminPassword: own.admin.password, sharedLibraryIds: [LIBS.movies.itemId] };
      assert.equal((await alex.call('POST', '/api/setup/server', login)).status, 200);
      await alex.call('POST', '/api/sync');
      const setupWrites = own.writes().length;
      alex.store.put({ friends: [asFriend({ name: 'Sam', url: 'http://127.0.0.1:9', outboundToken: 'x', inboundTokenHash: sha256(TOKEN) })] });
      const auth = { authorization: `Bearer ${TOKEN}` };
      const titles = async () => ((await alex.peer('GET', '/api/peer/catalog', undefined, auth)).body.movies as { title: string; sharedAnyway?: true; quality?: unknown }[]);
      const hidden = async () => (await alex.call('GET', '/api/view')).body.quality.hidden;

      const first = await titles();
      assert.deepEqual(first.map((m) => m.title), ['Heat']);
      assert.deepEqual(first[0]!.quality, { release: 'Heat.1995.1080p.BluRay.x264-GROUP', width: 1920, height: 800, codec: 'h264', hdr: false, videoKbps: 9_000 }, 'what the file is travels with it');
      assert.deepEqual(await hidden(), [
        { key: 'movie:tmdb:7001', title: 'Digger (2026)', rule: 'x265 (HD)', why: 'A better copy should exist. Waiting for it.' },
        { key: 'movie:tmdb:7002', title: 'Quiet (2025)', rule: 'x265 (HD)', why: 'A better copy should exist. Waiting for it.' },
      ]);
      assert.equal((await alex.peer('GET', '/api/peer/stream/movie/tmdb/7001', undefined, auth)).status, 404, 'it does not stream to a friend');
      assert.deepEqual((await alex.peer('GET', '/api/peer/catalog', undefined, auth)).body.belowBar, [
        { key: 'movie:tmdb:7001', title: 'Digger (2026)', why: 'A better copy should exist. Waiting for it.' },
        { key: 'movie:tmdb:7002', title: 'Quiet (2025)', why: 'A better copy should exist. Waiting for it.' },
      ], 'friends are told what was left out, and why');
      assert.deepEqual((await alex.peer('POST', '/api/peer/has', { keys: ['movie:tmdb:7001', 'movie:tmdb:949'] }, auth)).body, { has: ['movie:tmdb:949'] });

      for (const body of [{ key: 'movie:tmdb:7001' }, { key: 'nope', anyway: true }, { anyway: true }]) {
        assert.equal((await alex.call('POST', '/api/quality/share', body)).status, 400, JSON.stringify(body));
      }
      assert.equal((await alex.call('POST', '/api/quality/share', { key: 'movie:tmdb:7001', anyway: true })).status, 200);
      assert.equal((await hidden())[0].sharedAnyway, true, 'the page says so at once');
      const anyway = await titles();
      assert.deepEqual(anyway.map((m) => [m.title, m.sharedAnyway]), [['Digger', true], ['Heat', undefined]]);

      assert.equal((await alex.call('POST', '/api/quality/share', { key: 'movie:tmdb:7001', anyway: false })).status, 200);
      assert.deepEqual((await titles()).map((m) => m.title), ['Heat']);
      assert.equal((await hidden())[0].sharedAnyway, undefined);
      assert.deepEqual(own.writes().slice(setupWrites), [], 'nothing on the server changes');
    } finally {
      await alex.close();
      await own.close();
    }
  });
}
