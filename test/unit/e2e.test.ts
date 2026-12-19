import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DryRun } from '../../src/domain.ts';
import { LIBS, rawEpisode, rawMovie, rawSeries, startFakeMediaServer } from '../fakes/mediaServer.ts';
import type { FakeMediaServer } from '../fakes/mediaServer.ts';
import { eventually, startMediaPeer } from '../fakes/mediaPeer.ts';
import { friendCatalogs } from '../../src/store.ts';

const SETUP_WRITE = /^POST \/(Users\/(AuthenticateByName|New|[0-9a-f]+\/Policy|[0-9a-f]+\/Password|Password)|Auth\/Keys)$/;

function setupBody(fake: FakeMediaServer) {
  return {
    kind: fake.kind,
    url: fake.url,
    adminUser: fake.admin.name,
    adminPassword: fake.admin.password,
    sharedLibraryIds: [LIBS.movies.itemId, LIBS.shows.itemId],
  };
}

const titles = (run: DryRun) => run.pointers.map((p) => p.relPath);
const skippedTitles = (run: DryRun) => run.skipped.map((s) => (s.item.kind === 'movie' ? s.item.title : `${s.item.series.title} ${s.item.season}x${s.item.episode}`));

test('two MediaPeers set up, pair with one code, sync each other without a button press, and list only what each lacks', async () => {
  const showA = rawSeries(LIBS.shows, 'Shared Show', 2005, { Tvdb: '100' });
  const showB = rawSeries(LIBS.shows, 'Shared Show', 2005, { Tvdb: '100', Tmdb: '200' });
  const alexEmby = await startFakeMediaServer({
    kind: 'emby',
    libraries: [LIBS.movies, LIBS.shows, LIBS.family],
    items: [
      rawMovie(LIBS.movies, 'Both Have', 1999, { Tmdb: '10' }),
      rawMovie(LIBS.movies, 'Only Alex', 2001, { Tmdb: '11' }),
      rawMovie(LIBS.family, 'Alex Family Video', 2020, { Tmdb: '12' }),
      rawMovie(LIBS.family, 'Frozen', 2013, { Tmdb: '109445' }),
      showA,
      rawEpisode(showA, 1, 1),
    ],
  });
  const samJellyfin = await startFakeMediaServer({
    kind: 'jellyfin',
    libraries: [LIBS.movies, LIBS.shows, LIBS.family],
    items: [
      rawMovie(LIBS.movies, 'Both Have', 1999, { Tmdb: '10', Imdb: 'tt0000010' }),
      rawMovie(LIBS.movies, 'Only Sam', 2002, { Tmdb: '21' }, { DateCreated: '2019-07-08T09:10:11.0000000Z' }),
      rawMovie(LIBS.movies, 'Sam Disc', 2003, { Tmdb: '22' }, { VideoType: 'Iso' }),
      rawMovie(LIBS.movies, 'Frozen', 2013, { Tmdb: '109445', Imdb: 'tt2294629' }),
      rawMovie(LIBS.family, 'Sam Family Video', 2021, { Tmdb: '23' }),
      showB,
      rawEpisode(showB, 1, 1),
      rawEpisode(showB, 1, 2),
    ],
  });
  const alex = await startMediaPeer('Alex');
  const sam = await startMediaPeer('Sam');

  try {
    assert.equal((await alex.call('POST', '/api/setup/server', setupBody(alexEmby))).status, 200);
    assert.equal((await sam.call('POST', '/api/setup/server', setupBody(samJellyfin))).status, 200);
    const writesAfterSetup = [alexEmby.writes().length, samJellyfin.writes().length];

    assert.equal((await alex.peer('GET', '/api/peer/catalog')).status, 401);
    assert.equal((await alex.call('GET', '/api/peer/catalog')).status, 404, 'the admin listener serves no peer routes');
    assert.equal((await alex.peer('POST', '/api/pair/code')).status, 404, 'the peer listener serves no admin routes');
    assert.equal((await alex.peer('GET', '/')).status, 404);

    const issued = await alex.call('POST', '/api/pair/code');
    assert.equal(issued.status, 200);
    const code: string = issued.body.code;

    const typo = code.slice(0, 3) + (code[3] === 'X' ? 'Y' : 'X') + code.slice(4);
    assert.equal((await sam.call('POST', '/api/pair/redeem', { code: typo })).status, 400);

    const redeemed = await sam.call('POST', '/api/pair/redeem', { code });
    assert.deepEqual(redeemed.body, { state: 'paired', friend: 'Alex', id: sam.store.get('friends')[0]!.id });
    const reused = await sam.call('POST', '/api/pair/redeem', { code });
    assert.deepEqual([reused.status, reused.body.error], [400, "Your friend's MediaPeer refused the code: no-code"], 'a code works once');
    assert.equal(sam.store.get('friends').length, 1);
    assert.equal((await alex.call('POST', '/api/pair/code')).status, 200, 'a code for another friend');

    const dryRunOf = (peer: typeof alex) => eventually(async () => {
      const r = await peer.call('GET', '/api/dry-run');
      return r.status === 200 ? (r.body as DryRun) : undefined;
    });
    await Promise.all([dryRunOf(alex), dryRunOf(sam)]);

    const alexSync = await alex.call('POST', '/api/sync');
    const samSync = await sam.call('POST', '/api/sync');
    assert.deepEqual([alexSync.body.own, alexSync.body.friend], [{ ok: true }, { ok: true }]);
    assert.deepEqual([samSync.body.own, samSync.body.friend], [{ ok: true }, { ok: true }]);

    const alexRun: DryRun = (await alex.call('GET', '/api/dry-run')).body;
    assert.deepEqual(titles(alexRun), [
      'Movies/Only Sam (2002) [tmdbid-21]/Only Sam (2002).strm',
      'TV/Shared Show (2005) [tvdbid-100] [tmdbid-200]/Season 01/Shared Show (2005) - S01E02.strm',
    ]);
    assert.equal(alexRun.pointers[0]!.playUrl, `${alex.url}/play/movie/tmdb/21`);
    assert.equal(alexRun.pointers[0]!.mtime, '2019-07-08T09:10:11.000Z');
    assert.deepEqual(skippedTitles(alexRun).sort(), ['Both Have', 'Frozen', 'Sam Disc', 'Shared Show 1x1']);
    const frozen = alexRun.skipped.find((s) => s.item.kind === 'movie' && s.item.title === 'Frozen');
    assert.equal(frozen?.reason, 'owned', "Frozen in Alex's unshared Family library still counts as his");
    assert.ok(!JSON.stringify(alexRun).includes('Sam Family Video'), "Sam's unshared library never reaches Alex");

    const samRun: DryRun = (await sam.call('GET', '/api/dry-run')).body;
    assert.deepEqual(titles(samRun), ['Movies/Only Alex (2001) [tmdbid-11]/Only Alex (2001).strm']);
    assert.ok(!JSON.stringify(samRun).includes('Alex Family Video'), "Alex's unshared library never reaches Sam");
    const fromAlex = friendCatalogs(sam.store)[0]!;
    assert.deepEqual(fromAlex.movies.map((m) => m.title).sort(), ['Both Have', 'Only Alex'], 'the peer catalog Alex served holds only his shared libraries');

    const view = (await alex.call('GET', '/api/view')).body;
    assert.deepEqual(view.friends.map((f: { name: string; online: boolean }) => [f.name, f.online]), [[(await sam.call('GET', '/api/view')).body.me.name, true]]);
    assert.deepEqual([view.titles.movies, view.titles.shows, view.titles.episodes], [1, 1, 1]);
    const library = (await alex.call('GET', '/api/library')).body;
    assert.deepEqual(library.movies.map((m: { key: string; added: string; from: string[] }) => [m.key, m.added, m.from]), [['movie:tmdb:21', '2019-07-08T09:10:11.000Z', [view.friends[0].id]]], 'the disc image waits');
    assert.deepEqual(library.shows.map((s: { key: string; seasons: unknown }) => [s.key, s.seasons]), [['show:tvdb:100', [{ season: 1, episodes: 1 }]]]);
    assert.equal((await alex.peer('GET', '/api/view')).status, 404, 'the peer listener serves no admin routes');

    assert.deepEqual([alexEmby.writes().length, samJellyfin.writes().length], writesAfterSetup, 'pairing and syncing write nothing');
    for (const fake of [alexEmby, samJellyfin]) {
      for (const w of fake.writes()) assert.match(`${w.method} ${w.path}`, SETUP_WRITE);
    }
  } finally {
    await alex.close();
    await sam.close();
    await alexEmby.close();
    await samJellyfin.close();
  }
});

test('setup with a wrong admin password or a bad body is refused without creating anything', async () => {
  const fake = await startFakeMediaServer({ kind: 'jellyfin', libraries: [LIBS.movies], items: [] });
  const peer = await startMediaPeer('Solo');
  try {
    const wrong = await peer.call('POST', '/api/setup/server', { ...setupBody(fake), adminPassword: 'nope' });
    assert.equal(wrong.status, 403);
    assert.equal((await peer.call('POST', '/api/setup/server', { kind: 'plex' })).status, 400);
    assert.equal(fake.users.length, 1);

    const libs = await peer.call('POST', '/api/setup/libraries', setupBody(fake));
    assert.deepEqual(libs.body, [{ id: LIBS.movies.itemId, name: 'Movies', collectionType: 'movies' }]);
    assert.equal((await peer.call('GET', '/api/dry-run')).status, 404);
  } finally {
    await peer.close();
    await fake.close();
  }
});
