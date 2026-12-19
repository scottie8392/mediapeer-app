import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServerKind } from '../../src/domain.ts';
import { authenticate } from '../../src/mediaserver.ts';
import { LIBS, rawEpisode, rawMovie, rawSeries, startFakeMediaServer } from '../fakes/mediaServer.ts';
import type { FakeLibrary, FakeMediaServer } from '../fakes/mediaServer.ts';
import { startMediaPeer } from '../fakes/mediaPeer.ts';
import { friendCatalogs } from '../../src/store.ts';

const ON_SERVER = '/data/mediapeer';
const OURS = [`${ON_SERVER}/Movies`, `${ON_SERVER}/TV`];
const HOOK = { movieLibraryId: LIBS.movies.itemId, tvLibraryId: LIBS.shows.itemId };

const login = (fake: FakeMediaServer) => ({ kind: fake.kind, url: fake.url, adminUser: fake.admin.name, adminPassword: fake.admin.password });
const files = (root: string) => readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((p) => p.endsWith('.strm')).sort();
const scans = (fake: FakeMediaServer) => fake.requests.filter((r) => r.method === 'POST' && /^\/(Library|Items\/[^/]+)\/Refresh$/.test(r.path)).map((r) => r.path);
const MOVIES_SCAN = `/Items/${LIBS.movies.itemId}/Refresh`;
const SHOWS_SCAN = `/Items/${LIBS.shows.itemId}/Refresh`;

// libraries: more of Alex's libraries. saves: Alex has a saved-copies folder, at /data/saved on the server.
async function scenario(ownKind: ServerKind, opts: { libraries?: FakeLibrary[]; saves?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-writing-'));
  const root = join(dir, 'pointers');
  const show = rawSeries(LIBS.shows, 'Shared Show', 2005, { Tvdb: '100', Tmdb: '200' });
  const samFake = await startFakeMediaServer({
    kind: 'jellyfin',
    libraries: [LIBS.movies, LIBS.shows],
    items: [
      rawMovie(LIBS.movies, 'Both Have', 1999, { Tmdb: '10' }),
      rawMovie(LIBS.movies, 'Only Sam', 2002, { Tmdb: '21' }, { DateCreated: '2019-07-08T09:10:11.0000000Z' }),
      rawMovie(LIBS.movies, 'Gone Soon', 2003, { Tmdb: '25' }),
      show,
      rawEpisode(show, 1, 1),
      rawEpisode(show, 1, 2),
    ],
  });
  const alexFake = await startFakeMediaServer({
    kind: ownKind,
    libraries: [LIBS.movies, LIBS.shows, ...(opts.libraries ?? [])],
    items: [rawMovie(LIBS.movies, 'Both Have', 1999, { Tmdb: '10' })],
  });
  const saves = opts.saves ? { root: join(dir, 'saved'), rootOnServer: '/data/saved' } : undefined;
  const alex = await startMediaPeer('Alex', { pointers: { root, rootOnServer: ON_SERVER }, saves });
  const sam = await startMediaPeer('Sam');
  for (const [peer, fake] of [
    [alex, alexFake],
    [sam, samFake],
  ] as const) {
    assert.equal((await peer.call('POST', '/api/setup/server', { ...login(fake), sharedLibraryIds: [LIBS.movies.itemId, LIBS.shows.itemId] })).status, 200);
  }
  const { code } = (await alex.call('POST', '/api/pair/code')).body;
  assert.equal((await sam.call('POST', '/api/pair/redeem', { code })).status, 200);
  return {
    root,
    alexFake,
    samFake,
    alex,
    sam,
    close: async () => {
      await alex.close();
      await sam.close();
      await alexFake.close();
      await samFake.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

for (const ownKind of ['emby', 'jellyfin'] as ServerKind[]) {
  test(`${ownKind}: write mode hooks MediaPeer's folders into the libraries, keeps the pointers in step with the friend, and unhook undoes it all`, async () => {
    const t = await scenario(ownKind);
    try {
      assert.deepEqual((await t.alex.call('POST', '/api/sync')).body.pointers, undefined, 'dry-run is the default: nothing written');
      assert.equal(existsSync(t.root), false);
      const setupWrites = t.alexFake.writes().length;

      const hooked = await t.alex.call('POST', '/api/write-mode', HOOK);
      assert.equal(hooked.status, 200, JSON.stringify(hooked.body));
      assert.deepEqual(hooked.body.writeMode, { state: 'writing', ...HOOK });
      assert.deepEqual(hooked.body.sync.pointers, { ok: true, written: 4, rewritten: 0, removed: 0, refused: [], scanned: true });
      assert.deepEqual(t.alexFake.locations.get(LIBS.movies.itemId), ['/media/Movies', OURS[0]]);
      assert.deepEqual(t.alexFake.locations.get(LIBS.shows.itemId), ['/media/Shows', OURS[1]]);
      assert.deepEqual(files(t.root), [
        join('Movies', 'Gone Soon (2003) [tmdbid-25]', 'Gone Soon (2003).strm'),
        join('Movies', 'Only Sam (2002) [tmdbid-21]', 'Only Sam (2002).strm'),
        join('TV', 'Shared Show (2005) [tvdbid-100] [tmdbid-200]', 'Season 01', 'Shared Show (2005) - S01E01.strm'),
        join('TV', 'Shared Show (2005) [tvdbid-100] [tmdbid-200]', 'Season 01', 'Shared Show (2005) - S01E02.strm'),
      ]);
      const onlySam = join(t.root, 'Movies', 'Only Sam (2002) [tmdbid-21]', 'Only Sam (2002).strm');
      assert.equal(readFileSync(onlySam, 'utf8'), `${t.alex.url}/play/movie/tmdb/21\n`);
      assert.equal(statSync(onlySam).mtime.toISOString(), '2019-07-08T09:10:11.000Z');
      const firstScan = ownKind === 'emby' ? [MOVIES_SCAN, SHOWS_SCAN] : ['/Library/Refresh'];
      assert.deepEqual(scans(t.alexFake), firstScan, 'Jellyfin finds a newly added folder only in a whole-server scan');

      const quiet = await t.alex.call('POST', '/api/sync');
      assert.deepEqual(quiet.body.pointers, { ok: true, written: 0, rewritten: 0, removed: 0, refused: [], scanned: false });
      assert.deepEqual(scans(t.alexFake), firstScan, 'no change, no scan');

      t.alexFake.items.push(rawMovie(LIBS.movies, 'Only Sam', 2002, { Tmdb: '21' }, { Path: `${OURS[0]}/Only Sam (2002) [tmdbid-21]/Only Sam (2002).strm` }));
      const afterScan = await t.alex.call('POST', '/api/sync');
      assert.equal(afterScan.body.pointers.removed, 0, 'a pointer the server has scanned in does not count as owned');
      await t.sam.call('POST', '/api/sync');
      assert.ok(!friendCatalogs(t.sam.store)[0]!.movies.some((m) => m.title === 'Only Sam'), "Alex's pointers are never served back to Sam");

      t.samFake.items.splice(t.samFake.items.findIndex((i) => i.Name === 'Gone Soon'), 1);
      const lost = await t.alex.call('POST', '/api/sync');
      assert.deepEqual(lost.body.pointers, { ok: true, written: 0, rewritten: 0, removed: 1, refused: [], scanned: true });
      assert.equal(existsSync(join(t.root, 'Movies', 'Gone Soon (2003) [tmdbid-25]')), false);
      assert.equal(t.alex.store.pointers().length, 3);
      assert.deepEqual(scans(t.alexFake), [...firstScan, MOVIES_SCAN], 'a lost movie scans Movies only');

      const unhooked = await t.alex.call('POST', '/api/unhook');
      assert.deepEqual(unhooked.body, { foldersRemoved: 2, filesRemoved: 3, refused: [] });
      assert.deepEqual([...t.alexFake.locations.values()], [['/media/Movies'], ['/media/Shows']]);
      assert.deepEqual(files(t.root), []);
      assert.deepEqual(readdirSync(t.root).sort(), ['.mediapeer-root', 'Movies', 'TV']);
      assert.deepEqual(t.alex.store.get('writeMode'), { state: 'dry-run' });
      assert.deepEqual(t.alex.store.pointers(), []);

      assert.deepEqual(scans(t.alexFake), [...firstScan, MOVIES_SCAN, MOVIES_SCAN, SHOWS_SCAN], 'unhook scans the two libraries it took folders from');

      const writes = t.alexFake.writes().slice(setupWrites);
      for (const w of writes) {
        const path = w.method === 'POST' ? (w.body?.PathInfo as { Path?: string } | undefined)?.Path : new URLSearchParams(w.query).get('Path');
        if (w.path === '/Library/VirtualFolders/Paths') assert.ok(OURS.includes(path!), `${w.method} ${path}`);
        else assert.match(`${w.method} ${w.path}`, /^POST \/(Library\/Refresh|Items\/[0-9a-f]+\/Refresh|ScheduledTasks\/Running\/[0-9a-f]+)$/);
      }
      const people = writes.filter((w) => w.path.startsWith('/ScheduledTasks/Running/')).length;
      assert.equal(people, ownKind === 'jellyfin' ? 1 : 0, 'Refresh People runs on Jellyfin only');
    } finally {
      await t.close();
    }
  });
}

test('a write-mode key list writes only those pointers, a dropped key loses its pointer, and no list writes them all again', async () => {
  const t = await scenario('emby');
  const onlySam = join('Movies', 'Only Sam (2002) [tmdbid-21]', 'Only Sam (2002).strm');
  const episode2 = join('TV', 'Shared Show (2005) [tvdbid-100] [tmdbid-200]', 'Season 01', 'Shared Show (2005) - S01E02.strm');
  try {
    const two = await t.alex.call('POST', '/api/write-mode', { ...HOOK, onlyKeys: ['movie:tmdb:21', 'episode:tvdb:100:1:2'] });
    assert.equal(two.status, 200, JSON.stringify(two.body));
    assert.deepEqual(two.body.writeMode, { state: 'writing', ...HOOK, onlyKeys: ['movie:tmdb:21', 'episode:tvdb:100:1:2'] });
    assert.deepEqual(two.body.sync.pointers, { ok: true, written: 2, rewritten: 0, removed: 0, refused: [], scanned: true });
    assert.deepEqual(files(t.root), [onlySam, episode2]);

    const quiet = await t.alex.call('POST', '/api/sync');
    assert.deepEqual(quiet.body.pointers, { ok: true, written: 0, rewritten: 0, removed: 0, refused: [], scanned: false }, 'the list holds across syncs');

    const one = await t.alex.call('POST', '/api/write-mode', { ...HOOK, onlyKeys: ['movie:tmdb:21'] });
    assert.deepEqual(one.body.sync.pointers, { ok: true, written: 0, rewritten: 0, removed: 1, refused: [], scanned: true });
    assert.deepEqual(files(t.root), [onlySam]);

    const all = await t.alex.call('POST', '/api/write-mode', HOOK);
    assert.deepEqual(all.body.writeMode, { state: 'writing', ...HOOK });
    assert.equal(all.body.sync.pointers.written, 3);
    assert.equal(files(t.root).length, 4);

    for (const onlyKeys of [[], 'movie:tmdb:21', [21]]) {
      assert.equal((await t.alex.call('POST', '/api/write-mode', { ...HOOK, onlyKeys })).status, 400, JSON.stringify(onlyKeys));
    }
    assert.deepEqual(t.alex.store.get('writeMode'), { state: 'writing', ...HOOK }, 'a refused list changes nothing');
  } finally {
    await t.close();
  }
});

const KIDS_SHOWS: FakeLibrary = { name: 'Kids Shows', itemId: '5e1f0c2a9b8d4e7f6a3b2c1d0e9f8a7b', guid: '4d0f5a7e-6b8a-4c6e-9b0e-0e6b4c1d2a04', collectionType: 'tvshows' };
const SAVED = ['/data/saved/Movies', '/data/saved/TV'];
const TO = { movieLibraryId: LIBS.family.itemId, tvLibraryId: KIDS_SHOWS.itemId };
const MOVED = {
  [LIBS.movies.itemId]: ['/media/Movies'],
  [LIBS.shows.itemId]: ['/media/Shows'],
  [LIBS.family.itemId]: ['/media/Family', OURS[0], SAVED[0]],
  [KIDS_SHOWS.itemId]: ['/media/Kids Shows', OURS[1], SAVED[1]],
};
const ALL_FOUR = [LIBS.movies, LIBS.shows, LIBS.family, KIDS_SHOWS].map((lib) => `/Items/${lib.itemId}/Refresh`).sort();

for (const ownKind of ['emby', 'jellyfin'] as ServerKind[]) {
  test(`${ownKind}: Move puts the friend's titles and saved copies in other libraries, keeps the test limit, scans, and the same libraries again change nothing`, async () => {
    const t = await scenario(ownKind, { libraries: [LIBS.family, KIDS_SHOWS], saves: true });
    try {
      const setupWrites = t.alexFake.writes().length;
      const notYet = await t.alex.call('POST', '/api/titles/move', TO);
      assert.equal(notYet.status, 409, 'nothing to move before the titles are added');
      assert.equal(t.alexFake.writes().length, setupWrites, 'no library changed');

      const onlyKeys = ['movie:tmdb:21', 'episode:tvdb:100:1:2'];
      assert.equal((await t.alex.call('POST', '/api/write-mode', { ...HOOK, onlyKeys })).status, 200);
      const scansBefore = scans(t.alexFake).length;
      const moved = await t.alex.call('POST', '/api/titles/move', TO);
      assert.equal(moved.status, 200, JSON.stringify(moved.body));
      assert.deepEqual(moved.body, TO);
      assert.deepEqual(Object.fromEntries(t.alexFake.locations), MOVED);
      assert.deepEqual(t.alex.store.get('writeMode'), { state: 'writing', ...TO, onlyKeys });
      const { titles } = (await t.alex.call('GET', '/api/view')).body;
      assert.deepEqual(titles, { writing: true, ...TO, movies: 1, shows: 1, episodes: 1 });
      assert.deepEqual(scans(t.alexFake).slice(scansBefore).sort(), ownKind === 'emby' ? ALL_FOUR : ['/Library/Refresh'], 'old libraries drop the titles, new ones find them');

      const writes = t.alexFake.writes().length;
      const again = await t.alex.call('POST', '/api/titles/move', TO);
      assert.deepEqual([again.status, again.body], [200, TO]);
      assert.equal(t.alexFake.writes().length, writes, 'no library changed and nothing scanned');
      assert.deepEqual((await t.alex.call('POST', '/api/sync')).body.pointers, { ok: true, written: 0, rewritten: 0, removed: 0, refused: [], scanned: false });
      assert.deepEqual(files(t.root), [join('Movies', 'Only Sam (2002) [tmdbid-21]', 'Only Sam (2002).strm'), join('TV', 'Shared Show (2005) [tvdbid-100] [tmdbid-200]', 'Season 01', 'Shared Show (2005) - S01E02.strm')]);
    } finally {
      await t.close();
    }
  });

  test(`${ownKind}: a Move that stopped halfway finishes when asked again, and the new libraries are still scanned for the folders`, async () => {
    const t = await scenario(ownKind, { libraries: [LIBS.family, KIDS_SHOWS], saves: true });
    try {
      assert.equal((await t.alex.call('POST', '/api/write-mode', HOOK)).status, 200);
      const halfway = { ...MOVED, [LIBS.shows.itemId]: ['/media/Shows', OURS[1], SAVED[1]] };
      for (const [id, paths] of Object.entries(halfway)) t.alexFake.locations.set(id, [...paths]);
      const scansBefore = scans(t.alexFake).length;
      assert.equal((await t.alex.call('POST', '/api/titles/move', TO)).status, 200);
      assert.deepEqual(Object.fromEntries(t.alexFake.locations), MOVED);
      assert.deepEqual(scans(t.alexFake).slice(scansBefore).sort(), ownKind === 'emby' ? ALL_FOUR : ['/Library/Refresh']);
    } finally {
      await t.close();
    }
  });
}

test('Move answers 400 for a library that is not a movies or TV library on the server, or any other shape, and changes nothing', async () => {
  const t = await scenario('emby', { libraries: [LIBS.family, KIDS_SHOWS] });
  try {
    assert.equal((await t.alex.call('POST', '/api/write-mode', HOOK)).status, 200);
    const before = structuredClone(Object.fromEntries(t.alexFake.locations));
    const writes = t.alexFake.writes().length;
    for (const body of [
      { movieLibraryId: KIDS_SHOWS.itemId, tvLibraryId: LIBS.shows.itemId },
      { movieLibraryId: LIBS.movies.itemId, tvLibraryId: LIBS.family.itemId },
      { movieLibraryId: '0123456789abcdef0123456789abcdef', tvLibraryId: LIBS.shows.itemId },
      { movieLibraryId: LIBS.family.itemId },
      { ...TO, onlyKeys: ['movie:tmdb:21'] },
      { movieLibraryId: 7, tvLibraryId: KIDS_SHOWS.itemId },
      [TO.movieLibraryId, TO.tvLibraryId],
    ]) {
      assert.equal((await t.alex.call('POST', '/api/titles/move', body)).status, 400, JSON.stringify(body));
    }
    assert.deepEqual(Object.fromEntries(t.alexFake.locations), before);
    assert.equal(t.alexFake.writes().length, writes);
    assert.deepEqual(t.alex.store.get('writeMode'), { state: 'writing', ...HOOK });
  } finally {
    await t.close();
  }
});

test('write mode is refused without a pointer folder setting, without an admin-made key, into a folder with foreign files, or for an unknown library', async () => {
  const t = await scenario('emby');
  const noFolder = await startMediaPeer('NoFolder');
  try {
    assert.equal((await noFolder.call('POST', '/api/setup/server', { ...login(t.alexFake), sharedLibraryIds: [] })).status, 200);
    const missing = await noFolder.call('POST', '/api/write-mode', HOOK);
    assert.equal(missing.status, 409);
    assert.match(missing.body.error, /MEDIAPEER_POINTER_ROOT/);

    mkdirSync(t.root, { recursive: true });
    writeFileSync(join(t.root, 'my-movie.mkv'), 'not MediaPeer');
    const foreign = await t.alex.call('POST', '/api/write-mode', HOOK);
    assert.equal(foreign.status, 409);
    assert.match(foreign.body.error, /no \.mediapeer-root marker/);
    rmSync(join(t.root, 'my-movie.mkv'));

    assert.equal((await t.alex.call('POST', '/api/write-mode', { movieLibraryId: '0123456789abcdef0123456789abcdef', tvLibraryId: LIBS.shows.itemId })).status, 400);
    assert.equal((await t.alex.call('POST', '/api/write-mode', { movies: 'x' })).status, 400);

    const user = await authenticate(t.alexFake, t.alexFake.admin.name, t.alexFake.admin.password);
    assert.equal((await t.alex.call('POST', '/api/setup/link-existing', { kind: 'emby', url: t.alexFake.url, token: user.token, userId: user.userId })).status, 200);
    const noKey = await t.alex.call('POST', '/api/write-mode', HOOK);
    assert.equal(noKey.status, 409);
    assert.match(noKey.body.error, /API key/);

    assert.deepEqual([...t.alexFake.locations.values()], [['/media/Movies'], ['/media/Shows']], 'no library changed');
    assert.deepEqual(t.alex.store.get('writeMode'), { state: 'dry-run' });
  } finally {
    await noFolder.close();
    await t.close();
  }
});

test("linking with an existing token reads only that user's libraries and needs no new user", async () => {
  for (const kind of ['jellyfin', 'emby'] as ServerKind[]) {
    const fake = await startFakeMediaServer({
      kind,
      libraries: [LIBS.movies, LIBS.family],
      items: [rawMovie(LIBS.movies, 'Shared Film', 2001, { Tmdb: '1' }), rawMovie(LIBS.family, 'Family Film', 2020, { Tmdb: '2' })],
    });
    const limitedFolder = kind === 'emby' ? LIBS.movies.guid : LIBS.movies.itemId;
    fake.users.push({ Id: 'c'.repeat(32), Name: 'mediapeer', password: 'pw', Policy: { EnableAllFolders: false, EnabledFolders: [limitedFolder] } });
    const sam = await startMediaPeer('Sam');
    const alex = await startMediaPeer('Alex');
    try {
      const { token, userId } = await authenticate(fake, 'mediapeer', 'pw');
      const raw = await sam.call('POST', '/api/setup/link-existing', { kind, url: fake.url, token });
      if (kind === 'emby') {
        assert.equal(raw.status, 502, 'Emby 4.10 cannot say whose a bare token is');
        assert.equal((await sam.call('POST', '/api/setup/link-existing', { kind, url: fake.url, token, userId })).status, 200);
      } else {
        assert.equal(raw.status, 200);
      }
      const setup = sam.store.get('setup');
      assert.equal(setup.state, 'linked');
      assert.deepEqual(setup.state === 'linked' && [setup.serviceUser.id, setup.sharedLibraryIds, setup.apiKey], [userId, [LIBS.movies.itemId], undefined]);
      assert.equal(fake.users.length, 2, 'no user was made');
      assert.deepEqual(fake.writes().map((w) => w.path), ['/Users/AuthenticateByName']);

      const { code } = (await sam.call('POST', '/api/pair/code')).body;
      assert.equal((await alex.call('POST', '/api/pair/redeem', { code })).status, 200);
      await alex.call('POST', '/api/sync');
      assert.deepEqual(friendCatalogs(alex.store)[0]!.movies.map((m) => m.title), ['Shared Film']);
    } finally {
      await alex.close();
      await sam.close();
      await fake.close();
    }
  }
});
