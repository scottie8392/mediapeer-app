import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LIBS, rawEpisode, rawMovie, rawSeries, startFakeMediaServer } from '../fakes/mediaServer.ts';
import type { FakeItem, FakeMediaServer } from '../fakes/mediaServer.ts';
import { eventually, startMediaPeer } from '../fakes/mediaPeer.ts';

const bytes = (n: number, seed: number) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + seed) % 256);

function withBytes(item: FakeItem, data: Uint8Array, slow = false): FakeItem {
  return Object.assign(item, { bytes: data, slow });
}

async function setUp(fake: FakeMediaServer, peer: Awaited<ReturnType<typeof startMediaPeer>>) {
  const body = { kind: fake.kind, url: fake.url, adminUser: fake.admin.name, adminPassword: fake.admin.password, sharedLibraryIds: [LIBS.movies.itemId, LIBS.shows.itemId] };
  assert.equal((await peer.call('POST', '/api/setup/server', body)).status, 200);
}

async function startPair() {
  const film = withBytes(rawMovie(LIBS.movies, 'Only Sam', 2002, { Tmdb: '21' }), bytes(5000, 1));
  const big = withBytes(rawMovie(LIBS.movies, 'Long Film', 2004, { Tmdb: '24', Imdb: 'tt0000024' }), bytes(200_000, 2), true);
  const disc = withBytes(rawMovie(LIBS.movies, 'Sam Disc', 2003, { Tmdb: '22' }, { VideoType: 'Iso' }), bytes(100, 3));
  const family = withBytes(rawMovie(LIBS.family, 'Sam Family Video', 2021, { Tmdb: '23' }), bytes(100, 4));
  const show = rawSeries(LIBS.shows, 'Shared Show', 2005, { Tvdb: '100', Tmdb: '200' });
  const double = withBytes(rawEpisode(show, 1, 3, { IndexNumberEnd: 4 }), bytes(3000, 5));
  const samJellyfin = await startFakeMediaServer({ kind: 'jellyfin', libraries: [LIBS.movies, LIBS.shows, LIBS.family], items: [film, big, disc, family, show, double] });
  const alexEmby = await startFakeMediaServer({ kind: 'emby', libraries: [LIBS.movies, LIBS.shows], items: [] });
  const alex = await startMediaPeer('Alex');
  const sam = await startMediaPeer('Sam');
  await setUp(alexEmby, alex);
  await setUp(samJellyfin, sam);
  const { code } = (await alex.call('POST', '/api/pair/code')).body;
  assert.equal((await sam.call('POST', '/api/pair/redeem', { code })).status, 200);
  return {
    film,
    big,
    double,
    samJellyfin,
    alex,
    sam,
    close: async () => {
      await alex.close();
      await sam.close();
      await alexEmby.close();
      await samJellyfin.close();
    },
  };
}

test("a pointer's play link streams the friend's file through both MediaPeers, byte ranges included", async () => {
  const t = await startPair();
  try {
    const part = await fetch(`${t.alex.url}/play/movie/tmdb/21`, { headers: { Range: 'bytes=100-199' } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-range'), 'bytes 100-199/5000');
    assert.equal(part.headers.get('content-length'), '100');
    assert.equal(part.headers.get('accept-ranges'), 'bytes');
    assert.equal(part.headers.get('content-type'), 'video/x-matroska');
    assert.deepEqual(new Uint8Array(await part.arrayBuffer()), t.film.bytes!.subarray(100, 200));

    const whole = await fetch(`${t.alex.url}/play/movie/tmdb/21`);
    assert.equal(whole.status, 200);
    assert.equal(whole.headers.get('content-length'), '5000');
    assert.deepEqual(new Uint8Array(await whole.arrayBuffer()), t.film.bytes);

    const head = await fetch(`${t.alex.url}/play/movie/tmdb/21`, { method: 'HEAD' });
    assert.equal(head.status, 200, 'players may ask with HEAD before they play');
    assert.equal(head.headers.get('content-length'), '5000');
    assert.equal(head.headers.get('content-type'), 'video/x-matroska');

    const byImdb = await fetch(`${t.alex.url}/play/movie/imdb/tt0000024`, { headers: { Range: 'bytes=0-9' } });
    assert.deepEqual(new Uint8Array(await byImdb.arrayBuffer()), t.big.bytes!.subarray(0, 10));

    for (const path of ['/play/episode/tvdb/100/s01e03', '/play/episode/tvdb/100/s01e04', '/play/episode/tmdb/200/s01e04']) {
      const ep = await fetch(t.alex.url + path);
      assert.equal(ep.status, 200, path);
      assert.deepEqual(new Uint8Array(await ep.arrayBuffer()), t.double.bytes, `${path}: a double episode plays from either number`);
    }
  } finally {
    await t.close();
  }
});

test('only titles in the shared libraries play: unshared, unknown, disc images and malformed links get 404, strangers get 401', async () => {
  const t = await startPair();
  try {
    const status = async (path: string) => {
      const res = await fetch(t.alex.url + path);
      return [res.status, ((await res.json()) as { error: string }).error];
    };
    assert.deepEqual((await status('/play/movie/tmdb/23'))[0], 404, "Sam's unshared Family library");
    assert.deepEqual((await status('/play/movie/tmdb/999'))[0], 404);
    const [discStatus, discError] = await status('/play/movie/tmdb/22');
    assert.equal(discStatus, 404);
    assert.match(discError as string, /disc image/);
    assert.deepEqual((await status('/play/movie/tmdb/abc'))[0], 404);
    assert.deepEqual((await status('/play/episode/tvdb/100/s01e05'))[0], 404);

    assert.equal((await t.sam.peer('GET', '/api/peer/stream/movie/tmdb/21')).status, 401);
    assert.equal((await t.sam.peer('GET', '/api/peer/stream/movie/tmdb/21', undefined, { Authorization: 'Bearer wrong' })).status, 401);
    const served = t.samJellyfin.streams.map((s) => s.itemId);
    assert.ok(!served.some((id) => id !== t.film.Id && id !== t.double.Id && id !== t.big.Id), 'no other item was ever streamed');
  } finally {
    await t.close();
  }
});

test("a title the friend added since the last sync, or one their server renumbered, still plays", async () => {
  const t = await startPair();
  try {
    assert.equal((await fetch(`${t.alex.url}/play/movie/tmdb/21`, { headers: { Range: 'bytes=0-0' } })).status, 206);
    const added = withBytes(rawMovie(LIBS.movies, 'Brand New', 2026, { Tmdb: '77' }), bytes(64, 9));
    t.samJellyfin.items.push(added);
    const fresh = await fetch(`${t.alex.url}/play/movie/tmdb/77`);
    assert.equal(fresh.status, 200);
    assert.deepEqual(new Uint8Array(await fresh.arrayBuffer()), added.bytes);

    t.film.Id = 'f'.repeat(32);
    const again = await fetch(`${t.alex.url}/play/movie/tmdb/21`, { headers: { Range: 'bytes=0-9' } });
    assert.equal(again.status, 206);
    assert.deepEqual(new Uint8Array(await again.arrayBuffer()), t.film.bytes!.subarray(0, 10));
  } finally {
    await t.close();
  }
});

test('stopping playback stops the stream from the friend, and a friend that is offline answers 503 at once', async () => {
  const t = await startPair();
  try {
    const controller = new AbortController();
    const res = await fetch(`${t.alex.url}/play/movie/tmdb/24`, { signal: controller.signal });
    const reader = res.body!.getReader();
    await reader.read();
    controller.abort();
    const upstream = await eventually(async () => t.samJellyfin.streams.find((s) => s.itemId === t.big.Id && s.closed));
    assert.equal(upstream.finished, false, "the friend's server stopped sending before the end of the file");

    await t.sam.goOffline();
    const started = Date.now();
    const offline = await fetch(`${t.alex.url}/play/movie/tmdb/21`);
    assert.equal(offline.status, 503);
    assert.match(((await offline.json()) as { error: string }).error, /Sam/);
    assert.ok(Date.now() - started < 2000, `answered in ${Date.now() - started} ms`);

    await t.sam.comeBack();
    assert.equal((await fetch(`${t.alex.url}/play/movie/tmdb/21`)).status, 200);
  } finally {
    await t.close();
  }
});
