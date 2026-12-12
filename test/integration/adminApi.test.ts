import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import type { ServerKind } from '../../src/domain.ts';
import { findServers } from '../../src/mediaserver.ts';
import type { FriendLibrary } from '../../src/view.ts';
import { eventually, startMediaPeer } from '../fakes/mediaPeer.ts';
import { LIBS, startFakeMediaServer } from '../fakes/mediaServer.ts';
import type { FakeMediaServer } from '../fakes/mediaServer.ts';

const run = promisify(execFile);
const SERVERS = new URL('../servers/', import.meta.url).pathname;
const HARNESS = existsSync(`${SERVERS}up.sh`);

type Harness = { kind: ServerKind; url: string; adminUser: string; adminPassword: string; libraries: { name: string; id: string }[] };

for (const kind of ['emby', 'jellyfin'] as ServerKind[]) {
  describe(`${kind} test server: what the admin page asks for`, { skip: HARNESS ? false : 'test/servers/up.sh is missing' }, () => {
    let server: Harness;
    let sam: Awaited<ReturnType<typeof startMediaPeer>>;
    let alex: Awaited<ReturnType<typeof startMediaPeer>>;
    let empty: FakeMediaServer;
    const lib = (name: string) => server.libraries.find((l) => l.name === name)!.id;

    before(async () => {
      const { stdout } = await run('bash', [`${SERVERS}up.sh`, kind], { timeout: 600_000, maxBuffer: 16 * 1024 * 1024 });
      server = JSON.parse(stdout.trim().split('\n').at(-1)!);
      // Sam's MediaPeer shares the test server; Alex's has an empty server of its own, so it lacks everything.
      sam = await startMediaPeer('Sam');
      alex = await startMediaPeer('Alex');
      empty = await startFakeMediaServer({ kind: 'emby', libraries: [LIBS.movies, LIBS.shows], items: [] });
      const login = { kind, url: server.url, adminUser: server.adminUser, adminPassword: server.adminPassword, sharedLibraryIds: [lib('Movies'), lib('Shows')] };
      assert.equal((await sam.link(login)).status, 200);
      const own = { kind: empty.kind, url: empty.url, adminUser: empty.admin.name, adminPassword: empty.admin.password, sharedLibraryIds: [LIBS.movies.itemId] };
      assert.equal((await alex.link(own)).status, 200);
      const { code } = (await sam.call('POST', '/api/pair/code')).body;
      assert.equal((await alex.call('POST', '/api/pair/redeem', { code })).status, 200);
      await eventually(async () => (alex.store.get('dryRun') ? true : undefined), 60_000);
    });

    after(async () => {
      await alex?.close();
      await sam?.close();
      await empty?.close();
      await run('bash', [`${SERVERS}down.sh`, kind], { timeout: 120_000 });
    });

    test('find my server tells Emby from Jellyfin by its public info', async () => {
      assert.deepEqual((await findServers([server.url, 'http://127.0.0.1:9'])).map(({ kind, url }) => ({ kind, url })), [{ kind, url: server.url }]);
    });

    test("the friend's library carries genres and ratings from the server, for movies and shows", async () => {
      const library: FriendLibrary = (await alex.call('GET', '/api/library')).body;
      const matrix = library.movies.find((m) => m.key === 'movie:tmdb:603');
      assert.deepEqual([matrix?.genres, matrix?.rating, matrix?.officialRating], [['Action', 'Science Fiction'], 8.2, 'R']);
      const heat = library.movies.find((m) => m.key === 'movie:tmdb:949');
      assert.deepEqual([heat?.genres, heat?.rating, heat?.officialRating], [undefined, undefined, undefined]);
      const monk = library.shows.find((s) => s.key === 'show:tvdb:78490');
      assert.deepEqual([monk?.genres, monk?.rating, monk?.officialRating, monk?.seasons], [['Comedy', 'Crime'], 7.9, 'TV-PG', [{ season: 1, episodes: 3 }]]);
    });

    test("posters come from the friend's server through both MediaPeers; none for a title without one or outside the shared libraries", async () => {
      for (const key of ['movie:tmdb:603', 'show:tvdb:78490']) {
        const res = await fetch(`${alex.adminUrl}/api/poster/${key}`, { headers: { authorization: `Bearer ${alex.cliToken}` } });
        assert.deepEqual([res.status, res.headers.get('content-type'), res.headers.get('cache-control')], [200, 'image/png', 'max-age=86400'], key);
        assert.deepEqual([...new Uint8Array(await res.arrayBuffer()).subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], `${key}: a PNG`);
      }
      assert.equal((await alex.call('GET', '/api/poster/movie:tmdb:949')).status, 404, 'Heat has no poster');
      assert.equal((await alex.call('GET', '/api/poster/movie:tmdb:109445')).status, 404, 'Frozen is in Family, never shared');
    });

    test("libraries and people come through MediaPeer's own key; sharing fewer libraries stops the show's poster at once", async () => {
      const libraries = (await sam.call('GET', '/api/libraries')).body;
      assert.deepEqual(libraries.map((l: { name: string; collectionType: string }) => [l.name, l.collectionType]).sort(), [['Family', 'movies'], ['Movies', 'movies'], ['Shows', 'tvshows']]);
      const users = (await sam.call('GET', '/api/users')).body;
      assert.deepEqual(users.map((u: { name: string; admin: boolean }) => [u.name, u.admin]), [['admin', true]], 'the hidden mediapeer user is left out');

      const shared = await sam.call('POST', '/api/sharing', { sharedLibraryIds: [lib('Movies')] });
      assert.deepEqual([shared.status, shared.body], [200, { sharedLibraryIds: [lib('Movies')] }]);
      assert.equal((await alex.call('GET', '/api/poster/show:tvdb:78490')).status, 404);
      assert.equal((await alex.call('GET', '/api/poster/movie:tmdb:603')).status, 200);
      const sync = (await alex.call('POST', '/api/sync')).body;
      assert.deepEqual(sync.friend, { ok: true });
      assert.deepEqual((await alex.call('GET', '/api/library')).body.shows, [], "the next sync has no shows from Sam's server");
      const view = (await sam.call('GET', '/api/view')).body;
      assert.deepEqual(view.server.sharedLibraryIds, [lib('Movies')]);
    });
  });
}
