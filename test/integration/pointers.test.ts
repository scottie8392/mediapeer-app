import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type { Catalog, Episode, Movie, ServerKind } from '../../src/domain.ts';
import { authenticate } from '../../src/mediaserver.ts';
import { readSharedCatalog, sharedIndex } from '../../src/resolver.ts';
import { startMediaPeer } from '../fakes/mediaPeer.ts';
import { asFriend } from '../fakes/friend.ts';

const run = promisify(execFile);
const SERVERS = new URL('../servers/', import.meta.url).pathname;
const HARNESS = existsSync(`${SERVERS}up.sh`);
const SCRATCH = process.env.MEDIAPEER_STEP2_SCRATCH ?? '/mnt/cachessd/projects/.mediapeer-step2-scratch';
const CACHE = process.env.MEDIAPEER_TEST_CACHE ?? '/mnt/cachessd/projects/.mediapeer-test-cache';
const FRIEND_TOKEN = 'f'.repeat(43);

type Harness = { kind: ServerKind; url: string; adminUser: string; adminPassword: string; libraries: { name: string; id: string }[] };
type RawItem = { Id: string; Name: string; Type: string; Path?: string; DateCreated: string; ProviderIds: Record<string, string>; SeriesId?: string; SeasonId?: string; MediaSources?: { Path: string }[] };

const movie = (title: string, year: number, tmdb: string, dateAdded: string): Movie => ({ kind: 'movie', itemId: `f-${tmdb}`, title, year, ids: { tmdb }, dateAdded, isDisc: false });
const episode = (title: string, year: number, ids: Episode['series']['ids'], season: number, ep: number, dateAdded: string): Episode => ({
  kind: 'episode',
  itemId: `f-${ids.tvdb}-${season}-${ep}`,
  series: { title, year, ids },
  season,
  episode: ep,
  dateAdded,
  isDisc: false,
});

const FRIEND: Catalog = {
  server: { kind: 'jellyfin', name: 'friend', version: '12.4.0' },
  takenAt: '2026-12-11T00:00:00.000Z',
  movies: [
    movie('Inception', 2010, '27205', '2015-03-04T05:06:07.000Z'),
    movie('Up', 2009, '14160', '2016-01-01T00:00:00.000Z'),
    movie('The Matrix', 1999, '603', '2014-01-01T00:00:00.000Z'),
  ],
  episodes: [
    episode('Monk', 2002, { tvdb: '78490', tmdb: '1695' }, 2, 1, '2017-02-02T02:02:02.000Z'),
    episode('Lost', 2004, { tvdb: '73739', tmdb: '4607' }, 1, 1, '2018-03-03T03:03:03.000Z'),
  ],
};

async function startFriend(catalog: () => Catalog) {
  const server = createServer((req, res) => {
    if (req.url !== '/api/peer/catalog' || req.headers.authorization !== `Bearer ${FRIEND_TOKEN}`) return void res.writeHead(401).end();
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(catalog()));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

// Stands between MediaPeer and the test server, passes every call through, and writes each one down.
async function startRecorder(target: string) {
  const calls: string[] = [];
  const server = createServer((req, res) => {
    calls.push(`${req.method} ${new URL(req.url!, target).pathname}`);
    const upstream = request(new URL(req.url!, target), { method: req.method, headers: { ...req.headers, host: new URL(target).host } }, (answer) => {
      res.writeHead(answer.statusCode!, answer.headers);
      answer.pipe(res);
    });
    upstream.on('error', (err) => res.destroy(err));
    req.pipe(upstream);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    calls,
    close: () => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))),
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const TINY_JPEG = '/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYxLjE5LjEwMQD/2wBDAAg+Pkk+SVVVVVVVVWRdZGhoaGRkZGRoaGhwcHCDg4NwcHBoaHBwfHyDg4+Tj4eHg4eTk5ubm7q6srLZ2eD/////xABMAAEBAAAAAAAAAAAAAAAAAAAABgEBAQAAAAAAAAAAAAAAAAAABgcQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAAQABADASIAAhEAAxEA/9oADAMBAAIRAxEAPwCLAFF/f//Z';
const filesUnder = (dir: string) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name).slice(dir.length + 1)).sort();

for (const kind of ['emby', 'jellyfin'] as ServerKind[]) {
  describe(`${kind} test server: pointers in a library, and playback through two MediaPeers`, { skip: HARNESS ? false : 'test/servers/up.sh is missing' }, () => {
    let server: Harness;
    let admin: { token: string; userId: string };
    let scratch: string;
    const lib = (name: string) => server.libraries.find((l) => l.name === name)!;
    const auth = (token: string) => ({ 'X-Emby-Token': token, Authorization: `MediaBrowser Client="test", Device="test", DeviceId="test", Version="1", Token="${token}"` });
    const get = async (path: string, token = admin.token): Promise<any> => {
      const res = await fetch(server.url + path, { headers: auth(token) });
      assert.equal(res.status, 200, `GET ${path}`);
      return res.json();
    };
    const post = async (path: string, body?: string, type = 'application/json') => {
      const res = await fetch(server.url + path, { method: 'POST', headers: { ...auth(admin.token), 'Content-Type': type }, body });
      assert.ok(res.ok, `POST ${path}: ${res.status}`);
    };
    const playLink = async (id: string): Promise<string | undefined> => {
      const res = await fetch(`${server.url}/Items/${id}/PlaybackInfo?UserId=${admin.userId}`, { method: 'POST', headers: { ...auth(admin.token), 'Content-Type': 'application/json' }, body: '{}' });
      assert.equal(res.status, 200, `PlaybackInfo ${id}`);
      return ((await res.json()) as { MediaSources?: { Path?: string }[] }).MediaSources?.[0]?.Path;
    };
    const items = async (): Promise<RawItem[]> =>
      (await get(`/Items?Recursive=true&IncludeItemTypes=Movie,Episode&Fields=Path,DateCreated,ProviderIds,MediaSources&UserId=${admin.userId}`)).Items;
    // A title planted in Family, a library MediaPeer never touches: a scan of the whole server finds it, a scan of one library does not.
    const plantInFamily = (title: string) => {
      const folder = join(CACHE, 'run', kind, 'media', 'Family', `${title} (2001)`);
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, `${title} (2001).strm`), 'http://127.0.0.1:9/family\n');
      return async () => (await items()).some((i) => i.Path?.includes(`/${title} (2001)/`));
    };
    const scanIdle = async () => ((await get('/ScheduledTasks')) as { Key: string; State: string }[]).find((t) => t.Key === 'RefreshLibrary')?.State === 'Idle';
    const waitFor = async <T>(what: string, probe: () => Promise<T | undefined>, ms = 180_000): Promise<T> => {
      await sleep(1000);
      for (const end = Date.now() + ms; ; await sleep(1000)) {
        const value = (await scanIdle()) ? await probe() : undefined;
        if (value !== undefined) return value;
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      }
    };

    before(async () => {
      const { stdout } = await run('bash', [`${SERVERS}up.sh`, kind], { timeout: 600_000, maxBuffer: 16 * 1024 * 1024 });
      server = JSON.parse(stdout.trim().split('\n').at(-1)!);
      admin = await authenticate(server, server.adminUser, server.adminPassword);
      mkdirSync(SCRATCH, { recursive: true });
      scratch = mkdtempSync(join(SCRATCH, `${kind}-`));
    });

    after(async () => {
      await run('bash', [`${SERVERS}down.sh`, kind], { timeout: 120_000 });
      rmSync(scratch, { recursive: true, force: true });
    });

    test('write mode puts matched pointers in Movies and Shows with the friend dates, keeps them through a rewrite, and unhook leaves the library as it was', async (t) => {
      const root = join(scratch, 'pointers');
      const inRoot = (i: RawItem) => (i.Path ?? '').startsWith(`${root}/`);
      const planted = (i: RawItem) => (i.Path ?? '').includes('/Family/Planted');
      const own = (await items()).filter((i) => !inRoot(i)).map((i) => [i.Id, i.Name, i.DateCreated, JSON.stringify(i.ProviderIds)]).sort();
      const locationsBefore = JSON.stringify(((await get('/Library/VirtualFolders')) as { Name: string; Locations: string[] }[]).map((l) => [l.Name, [...l.Locations].sort()]).sort());
      for (const folder of (await get('/Library/VirtualFolders')) as { Name: string; ItemId: string; LibraryOptions: Record<string, unknown> }[]) {
        if (folder.Name !== 'Movies' && folder.Name !== 'Shows') continue;
        const options = { ...folder.LibraryOptions, SaveLocalMetadata: true, MetadataSavers: ['Nfo'] };
        await post('/Library/VirtualFolders/LibraryOptions', JSON.stringify({ Id: folder.ItemId, LibraryOptions: options }));
      }

      let catalog = FRIEND;
      const friend = await startFriend(() => catalog);
      const recorder = await startRecorder(server.url);
      const dataDir = join(scratch, 'data');
      const pointers = { root, rootOnServer: root };
      let ours = await startMediaPeer('Ours', { pointers, dir: dataDir, playBase: 'http://nas:8788' });
      try {
        await post('/Auth/Keys?App=AdminTest');
        const adminKey = ((await get('/Auth/Keys')).Items as { AppName: string; AccessToken: string }[]).find((k) => k.AppName === 'AdminTest')!.AccessToken;
        const setup = { kind, url: recorder.url, adminKey, sharedLibraryIds: [lib('Movies').id, lib('Shows').id] };
        assert.equal((await ours.call('POST', '/api/setup/server', setup)).status, 200);
        assert.equal((await ours.call('POST', '/api/setup/server', setup)).status, 200);
        const keys = ((await get('/Auth/Keys')).Items as { AppName: string; AccessToken: string }[]).filter((k) => k.AppName === 'MediaPeer');
        assert.equal(keys.length, 1, 'setup twice keeps one MediaPeer key');
        const stored = ours.store.get('setup');
        assert.ok(stored.state === 'linked' && stored.apiKey === keys[0]!.AccessToken);
        await get('/Library/VirtualFolders', keys[0]!.AccessToken);
        ours.store.put({ friends: [asFriend({ name: 'Friend', url: friend.url, outboundToken: FRIEND_TOKEN, inboundTokenHash: '00' })] });

        const familyAtHook = plantInFamily('Planted A');
        const hooked = await ours.call('POST', '/api/write-mode', { movieLibraryId: lib('Movies').id, tvLibraryId: lib('Shows').id });
        assert.equal(hooked.status, 200, JSON.stringify(hooked.body));
        assert.deepEqual(hooked.body.sync.pointers, { ok: true, written: 4, rewritten: 0, removed: 0, refused: [], scanned: true });

        const pointerItems = await waitFor('4 pointer items', async () => {
          const found = (await items()).filter(inRoot);
          return found.length === 4 ? found : undefined;
        });
        await sleep(3000);
        assert.equal(await familyAtHook(), kind === 'jellyfin', 'Emby scans only Movies and Shows; Jellyfin scans everything once, for the newly added folders');
        const byName = (name: string) => pointerItems.find((i) => i.Path!.includes(name))!;
        assert.equal(byName('Inception').Type, 'Movie');
        assert.equal(byName('Inception').ProviderIds.Tmdb, '27205');
        assert.equal(byName('Up (2009)').ProviderIds.Tmdb, '14160');
        assert.equal(Date.parse(byName('Inception').DateCreated), Date.parse('2015-03-04T05:06:07.000Z'), 'old file date, out of Recently added');
        assert.equal(Date.parse(byName('Monk (2002)').DateCreated), Date.parse('2017-02-02T02:02:02.000Z'));
        assert.equal(await playLink(byName('Inception').Id), 'http://nas:8788/play/movie/tmdb/27205');
        const series = async (item: RawItem) => (await get(`/Items?Ids=${item.SeriesId}&Fields=ProviderIds,Path&UserId=${admin.userId}`)).Items[0] as RawItem;
        const monk = await series(byName('Monk (2002)'));
        assert.equal(monk.ProviderIds.Tvdb, '78490');
        const ownMonk = (await get(`/Items?Recursive=true&IncludeItemTypes=Series&Fields=ProviderIds&UserId=${admin.userId}`)).Items.filter((s: RawItem) => s.ProviderIds.Tvdb === '78490');
        assert.equal(ownMonk.length, 1, 'the pointer episode merged into the one Monk series');
        assert.equal((await series(byName('Lost (2004)'))).ProviderIds.Tvdb, '73739');

        const lostEpisode = byName('Lost (2004)');
        const upFolder = dirname(byName('Up (2009)').Path!);
        const titleFolders = [dirname(byName('Inception').Path!), upFolder, dirname(byName('Monk (2002)').Path!), dirname(lostEpisode.Path!), dirname(dirname(lostEpisode.Path!))];
        const uploads: [string, string][] = [[byName('Inception').Id, 'Primary'], [byName('Inception').Id, 'Backdrop'], [byName('Up (2009)').Id, 'Primary'], [byName('Monk (2002)').Id, 'Primary'], [lostEpisode.Id, 'Primary'], [lostEpisode.SeasonId!, 'Primary'], [lostEpisode.SeriesId!, 'Primary'], [lostEpisode.SeriesId!, 'Backdrop']];
        for (const [id, type] of uploads) await post(`/Items/${id}/Images/${type}`, TINY_JPEG, 'image/jpeg');
        for (const end = Date.now() + 60_000; !titleFolders.every((dir) => readdirSync(dir).some((f) => /\.(jpe?g|png)$/.test(f))); await sleep(500)) {
          if (Date.now() > end) throw new Error(`${kind} saved no artwork in some pointer folders: ${JSON.stringify(titleFolders.map((dir) => readdirSync(dir)))}`);
        }
        await sleep(2000);
        const serverWrote = filesUnder(root).filter((f) => !f.endsWith('.strm') && f !== '.mediapeer-root' && !f.endsWith('/.mediapeer-folder'));
        t.diagnostic(`${kind} saved next to the pointers: ${serverWrote.join(', ')}`);
        const testWrote = ['Inception (2010)-320-10.bif', 'Inception (2010).trickplay/320 - 10x10/0.jpg'].map((f) => join(titleFolders[0]!, f));
        testWrote.push(join(dirname(dirname(lostEpisode.Path!)), 'extrafanart', 'fanart1.jpg'), join(dirname(lostEpisode.Path!), 'metadata', 'Lost (2004) - S01E01.jpg'));
        for (const file of testWrote) (mkdirSync(dirname(file), { recursive: true }), writeFileSync(file, 'saved by the media server'));
        writeFileSync(join(upFolder, 'Up (2009).en.srt'), 'a subtitle the person added');

        const again = await ours.call('POST', '/api/sync');
        assert.deepEqual(again.body.pointers, { ok: true, written: 0, rewritten: 0, removed: 0, refused: [], scanned: false }, 'scanned-in pointers do not count as owned');
        assert.ok(!ours.store.get('ownCatalog')!.movies.some((m) => m.title === 'Inception'));
        const clip = readFileSync(join(CACHE, 'run', kind, 'media', 'Movies', 'The Matrix (1999) [tmdbid-603]', 'The Matrix (1999).mkv'));
        assert.equal(ours.store.get('ownCatalog')!.movies.find((m) => m.ids.tmdb === '603')?.sizeBytes, clip.length, "your own file's size, as the server knows it");

        await ours.close();
        ours = await startMediaPeer('Ours', { pointers, dir: dataDir, playBase: 'http://tower2:8788' });
        const rewrite = await ours.call('POST', '/api/sync');
        assert.deepEqual(rewrite.body.pointers, { ok: true, written: 0, rewritten: 4, removed: 0, refused: [], scanned: true });
        const rewritten = await waitFor('the new play links', async () => {
          const found = (await items()).filter(inRoot);
          for (const item of found) if (!(await playLink(item.Id))?.startsWith('http://tower2:8788/play/')) return undefined;
          return found;
        });
        for (const before of pointerItems) {
          const now = rewritten.find((i) => i.Path === before.Path)!;
          assert.equal(now.Id, before.Id, `${before.Name} kept its item`);
          assert.equal(now.DateCreated, before.DateCreated, `${before.Name} kept its date after the rewrite`);
        }

        catalog = { ...FRIEND, movies: FRIEND.movies.filter((m) => m.title !== 'Up') };
        const familyAtLoss = plantInFamily('Planted B');
        const lost = await ours.call('POST', '/api/sync');
        assert.deepEqual(lost.body.pointers, { ok: true, written: 0, rewritten: 0, removed: 1, refused: [], scanned: true });
        await waitFor('Up to leave', async () => ((await items()).some((i) => i.Path?.includes('Up (2009)')) ? undefined : true));
        await sleep(3000);
        assert.equal(await familyAtLoss(), false, 'a lost movie scans Movies only');
        assert.deepEqual(readdirSync(upFolder), ['Up (2009).en.srt'], 'Up takes its NFO and artwork; the subtitle the person added stays, and so does its folder');

        const moviesIn = async (name: string) =>
          ((await get(`/Items?ParentId=${lib(name).id}&Recursive=true&IncludeItemTypes=Movie&Fields=Path&UserId=${admin.userId}`)).Items as RawItem[]).filter(inRoot);
        const pointerMovies = await moviesIn('Movies');
        assert.deepEqual(pointerMovies.map((i) => dirname(i.Path!).split('/').at(-1)), ['Inception (2010) [tmdbid-27205]'], 'Up is gone and The Matrix is our own');
        for (const to of ['Family', 'Movies']) {
          const ids = { movieLibraryId: lib(to).id, tvLibraryId: lib('Shows').id };
          const away = to === 'Family' ? 'Movies' : 'Family';
          recorder.calls.length = 0;
          const asked = Date.now();
          const moved = await ours.call('POST', '/api/titles/move', ids);
          assert.deepEqual([moved.status, moved.body], [200, ids]);
          // Jellyfin 12.4 finds a newly added folder only in a scan of the whole server.
          const scans = kind === 'emby' ? [`POST /Items/${lib(away).id}/Refresh`, `POST /Items/${lib(to).id}/Refresh`] : ['POST /Library/Refresh'];
          assert.deepEqual(recorder.calls.filter((c) => /\/Refresh$/.test(c)).sort(), scans.sort(), 'Move asks the server to scan before it answers, with no sync and no wait for the next scheduled scan');
          const found = await waitFor(`the movies to move into ${to}`, async () => {
            const [here, there] = [await moviesIn(to), await moviesIn(away)];
            return here.length === 1 && there.length === 0 ? here : undefined;
          });
          t.diagnostic(`${kind}: the movies showed in ${to} ${Math.round((Date.now() - asked) / 1000)} s after Move, and kept their item ids: ${found.every((i) => pointerMovies.some((p) => p.Id === i.Id))}`);
        }
        assert.equal((await items()).filter(inRoot).length, 3, 'nothing lost on the way: the movie and the two episodes');

        const peopleBefore = kind === 'jellyfin' ? ((await get('/ScheduledTasks')) as { Key: string; LastExecutionResult?: { EndTimeUtc: string } }[]).find((t) => t.Key === 'RefreshPeople')?.LastExecutionResult?.EndTimeUtc : undefined;
        const familyAtUnhook = plantInFamily('Planted C');
        const unhooked = await ours.call('POST', '/api/unhook');
        assert.deepEqual(unhooked.body, { foldersRemoved: 2, filesRemoved: 3, refused: [] });
        await waitFor('0 pointer items', async () => ((await items()).some(inRoot) ? undefined : true));
        await sleep(3000);
        assert.equal(await familyAtUnhook(), false, 'unhook scans Movies and Shows only');
        const ownAfter = (await items()).filter((i) => !planted(i)).map((i) => [i.Id, i.Name, i.DateCreated, JSON.stringify(i.ProviderIds)]).sort();
        assert.deepEqual(ownAfter, own, 'own movies and episodes unchanged: ids, dates, provider ids');
        const locationsAfter = JSON.stringify(((await get('/Library/VirtualFolders')) as { Name: string; Locations: string[] }[]).map((l) => [l.Name, [...l.Locations].sort()]).sort());
        assert.equal(locationsAfter, locationsBefore);
        assert.deepEqual(filesUnder(root), ['.mediapeer-root', join('Movies', '.mediapeer-folder'), join('Movies', 'Up (2009) [tmdbid-14160]', 'Up (2009).en.srt'), join('TV', '.mediapeer-folder')], 'only the markers and the subtitle the person added are left');
        assert.deepEqual(readdirSync(join(root, 'Movies')).sort(), ['.mediapeer-folder', 'Up (2009) [tmdbid-14160]'], 'no empty folders left');
        assert.deepEqual(readdirSync(join(root, 'TV')), ['.mediapeer-folder'], 'no empty folders left');
        if (kind === 'jellyfin') {
          await waitFor('Refresh People to run', async () => {
            const task = ((await get('/ScheduledTasks')) as { Key: string; LastExecutionResult?: { EndTimeUtc: string } }[]).find((t) => t.Key === 'RefreshPeople');
            return task?.LastExecutionResult?.EndTimeUtc && task.LastExecutionResult.EndTimeUtc !== peopleBefore ? true : undefined;
          });
        }
      } finally {
        await ours.close();
        await friend.close();
        await recorder.close();
      }
    });

    test("a play link on our MediaPeer streams the friend server's file through the friend's MediaPeer, Range included", async () => {
      const friendPeer = await startMediaPeer('Friend', { dir: join(scratch, 'friend-data') });
      const ours = await startMediaPeer('Ours2', { dir: join(scratch, 'ours2-data') });
      try {
        const setup = { kind, url: server.url, adminUser: server.adminUser, adminPassword: server.adminPassword, sharedLibraryIds: [lib('Movies').id, lib('Shows').id] };
        assert.equal((await friendPeer.link(setup)).body.state, 'linked');
        const { code } = (await friendPeer.call('POST', '/api/pair/code')).body;
        assert.equal((await ours.call('POST', '/api/pair/redeem', { code })).status, 200);

        const file = readFileSync(join(CACHE, 'run', kind, 'media', 'Movies', 'The Matrix (1999) [tmdbid-603]', 'The Matrix (1999).mkv'));
        const part = await fetch(`${ours.url}/play/movie/tmdb/603`, { headers: { Range: 'bytes=100-199' } });
        assert.equal(part.status, 206);
        assert.equal(part.headers.get('content-range'), `bytes 100-199/${file.length}`);
        assert.deepEqual(Buffer.from(await part.arrayBuffer()), file.subarray(100, 200));
        const whole = await fetch(`${ours.url}/play/movie/imdb/tt0133093`);
        assert.equal(whole.status, 200);
        assert.deepEqual(Buffer.from(await whole.arrayBuffer()), file);

        assert.equal((await fetch(`${ours.url}/play/movie/tmdb/109445`)).status, 404, 'Frozen is in Family, which is not shared');
        const disc = await fetch(`${ours.url}/play/movie/tmdb/3049`);
        assert.equal(disc.status, 404);
        assert.match(((await disc.json()) as { error: string }).error, /disc image/);

        const index = sharedIndex(readSharedCatalog(friendPeer.store, () => undefined));
        const e3 = await index.find('episode:tvdb:78490:1:3');
        const e4 = await index.find('episode:tmdb:1695:1:4');
        assert.ok(e3 && e4 && e3.itemId === e4.itemId, 'Monk S01E03-E04 resolves from either number');
        assert.equal(await index.find('episode:tvdb:78490:1:5'), undefined);
      } finally {
        await ours.close();
        await friendPeer.close();
      }
    });
  });
}
