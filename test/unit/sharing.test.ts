import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { sha256 } from '../../src/pairing.ts';
import { LIBS, rawEpisode, rawMovie, rawSeries, startFakeMediaServer } from '../fakes/mediaServer.ts';
import type { FakeLibrary } from '../fakes/mediaServer.ts';
import { startMediaPeer } from '../fakes/mediaPeer.ts';
import { asFriend } from '../fakes/friend.ts';

const MUSIC: FakeLibrary = { name: 'Music', itemId: '1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b', guid: '4d0f5a7e-6b8a-4c6e-9b0e-0e6b4c1d2a04', collectionType: 'music' };
const HOME: FakeLibrary = { name: 'Home', itemId: '2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c', guid: '5d0f5a7e-6b8a-4c6e-9b0e-0e6b4c1d2a05' };
const TOKEN = 't'.repeat(43);

test('find my server: each Emby or Jellyfin that answers, once, with its kind, name and version; nothing else', async () => {
  const emby = await startFakeMediaServer({ kind: 'emby', libraries: [], items: [] });
  const jellyfin = await startFakeMediaServer({ kind: 'jellyfin', libraries: [], items: [] });
  const other = createServer((_req, res) => void res.writeHead(404).end());
  await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
  const otherUrl = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
  const peer = await startMediaPeer('Alex', { findUrls: [`${emby.url}/`, 'http://127.0.0.1:9', otherUrl, jellyfin.url, emby.url] });
  try {
    const res = await peer.call('POST', '/api/setup/find');
    assert.deepEqual(res.body, {
      found: [
        { kind: 'emby', url: emby.url, name: 'fake-emby', version: '4.10.2.0' },
        { kind: 'jellyfin', url: jellyfin.url, name: 'fake-jellyfin', version: '12.4.0' },
      ],
    });
    assert.deepEqual([...emby.requests, ...jellyfin.requests].map((r) => `${r.method} ${r.path}`), Array(3).fill('GET /System/Info/Public'), 'it only asks who is there');
  } finally {
    await peer.close();
    await emby.close();
    await jellyfin.close();
    other.closeAllConnections();
    other.close();
  }
});

for (const kind of ['emby', 'jellyfin'] as const) {
  test(`${kind}: your libraries and people come through MediaPeer's own key once linked; sharing changes what the friend sees at once`, async () => {
    const show = rawSeries(LIBS.shows, 'Monk', 2002, { Tvdb: '78490' });
    const items = [rawMovie(LIBS.movies, 'The Matrix', 1999, { Tmdb: '603' }), show, rawEpisode(show, 1, 1)];
    const own = await startFakeMediaServer({ kind, libraries: [LIBS.movies, LIBS.shows, MUSIC, HOME], items });
    const kid = { Id: 'd'.repeat(32), Name: 'kid', password: 'pw', Policy: { IsAdministrator: false, EnableAllFolders: true } };
    own.users.push(kid);
    const peer = await startMediaPeer('Alex');
    try {
      for (const [method, path, body] of [['GET', '/api/libraries'], ['GET', '/api/users'], ['POST', '/api/sharing', { sharedLibraryIds: [] }]] as const) {
        assert.equal((await peer.call(method, path, body)).status, 409, `${path} before linking`);
      }
      const login = { kind, url: own.url, adminUser: own.admin.name, adminPassword: own.admin.password, sharedLibraryIds: [LIBS.movies.itemId, LIBS.shows.itemId] };
      assert.equal((await peer.call('POST', '/api/setup/server', login)).status, 200);

      assert.deepEqual((await peer.call('GET', '/api/libraries')).body, [
        { id: LIBS.movies.itemId, name: 'Movies', collectionType: 'movies' },
        { id: LIBS.shows.itemId, name: 'Shows', collectionType: 'tvshows' },
        { id: HOME.itemId, name: 'Home' },
      ], 'music never');
      assert.deepEqual((await peer.call('GET', '/api/users')).body, [
        { id: own.owner.Id, name: 'owner', admin: true },
        { id: kid.Id, name: 'kid', admin: false },
      ], 'without the hidden mediapeer user');

      const setup = peer.store.get('setup');
      const serviceUser = own.users.find((u) => u.Name === 'mediapeer')!;
      const access = (lib: FakeLibrary) => (kind === 'emby' ? lib.guid : lib.itemId);
      const seen = () => serviceUser.Policy.EnabledFolders as string[];
      assert.ok(!seen().includes(access(HOME)), 'an empty mixed library is not shared yet');

      for (const body of [{ sharedLibraryIds: LIBS.movies.itemId }, { sharedLibraryIds: [5] }, { sharedLibraryIds: [MUSIC.itemId] }, { sharedLibraryIds: ['0'.repeat(32)] }, { sharedLibraryIds: [], more: 1 }, []]) {
        assert.equal((await peer.call('POST', '/api/sharing', body)).status, 400, JSON.stringify(body));
      }
      assert.deepEqual(peer.store.get('setup'), setup, 'a refused change changes nothing');

      peer.store.put({ friends: [asFriend({ name: 'Sam', url: 'http://127.0.0.1:9', outboundToken: 'x', inboundTokenHash: sha256(TOKEN) })] });
      const auth = { authorization: `Bearer ${TOKEN}` };
      const catalog = async () => (await peer.peer('GET', '/api/peer/catalog', undefined, auth)).body;
      assert.equal((await catalog()).episodes.length, 1);
      assert.equal((await peer.peer('GET', '/api/peer/image/show:tvdb:78490', undefined, auth)).status, 404, 'shared, but no poster yet');
      show.poster = new Uint8Array([1, 2, 3]);
      assert.equal((await peer.peer('GET', '/api/peer/image/show:tvdb:78490', undefined, auth)).status, 200);

      const passwords = () => own.writes().filter((w) => w.path.includes('Password')).length;
      const passwordsBefore = passwords();
      const shared = await peer.call('POST', '/api/sharing', { sharedLibraryIds: [LIBS.movies.itemId, HOME.itemId, HOME.itemId] });
      assert.deepEqual(shared.body, { sharedLibraryIds: [LIBS.movies.itemId, HOME.itemId] });
      assert.deepEqual((await peer.call('GET', '/api/view')).body.server.sharedLibraryIds, [LIBS.movies.itemId, HOME.itemId]);
      assert.ok(seen().includes(access(HOME)), 'the service user sees the newly shared library');
      assert.ok(seen().includes(access(LIBS.shows)), 'and still every library with movies or episodes, to know what you own');
      assert.equal((await peer.peer('GET', '/api/peer/image/show:tvdb:78490', undefined, auth)).status, 404, 'the show is no longer shared: at once, before the friend reads the catalog again');
      assert.deepEqual([(await catalog()).episodes.length, (await catalog()).movies.length], [0, 1]);

      const after = peer.store.get('setup');
      assert.ok(after.state === 'linked' && setup.state === 'linked' && after.serviceUser.token === setup.serviceUser.token, "the service user's sign-in stays");
      assert.equal(passwords(), passwordsBefore, 'and its password');
    } finally {
      await peer.close();
      await own.close();
    }
  });
}
