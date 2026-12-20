import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Catalog, Episode, FriendId, Movie, MovieIds, SeriesIds } from '../../src/domain.ts';
import { duplicates } from '../../src/duplicates.ts';
import { asFriend } from '../fakes/friend.ts';
import { startMediaPeer } from '../fakes/mediaPeer.ts';

// The duplicates report (Settings, Drive space): what it says for each rule in src/duplicates.ts.

const GB = 1e9;
const SAM = { id: 'a1a1a1a1' as FriendId, name: 'Sam' };
const RILEY = { id: 'b2b2b2b2' as FriendId, name: 'Riley' };
let ids = 0;

const movie = (title: string, year: number, movieIds: MovieIds, sizeBytes?: number): Movie => ({
  kind: 'movie',
  itemId: `item-${++ids}`,
  title,
  year,
  ids: movieIds,
  dateAdded: '2024-01-01T00:00:00.000Z',
  isDisc: false,
  ...(sizeBytes !== undefined && { sizeBytes }),
});
const episode = (show: string, year: number, seriesIds: SeriesIds, season: number, ep: number, sizeBytes?: number, episodeEnd?: number): Episode => ({
  kind: 'episode',
  itemId: `item-${++ids}`,
  series: { title: show, year, ids: seriesIds },
  season,
  episode: ep,
  ...(episodeEnd !== undefined && { episodeEnd }),
  dateAdded: '2024-01-01T00:00:00.000Z',
  isDisc: false,
  ...(sizeBytes !== undefined && { sizeBytes }),
});
const catalog = (movies: Movie[], episodes: Episode[] = []): Catalog => ({ server: { kind: 'emby', name: 'server', version: '4.10' }, takenAt: '2026-12-19T00:00:00.000Z', movies, episodes });
const sam = (c: Catalog) => ({ ...SAM, catalog: c });
const riley = (c: Catalog) => ({ ...RILEY, catalog: c });
const HEAT = { tmdb: '949', imdb: 'tt0113277' };

test('a title two of you have counts once: half of the two copies is extra, and half of yours is yours to free', () => {
  const report = duplicates(catalog([movie('Heat', 1995, HEAT, 4 * GB)]), [sam(catalog([movie('Heat', 1995, HEAT, 6 * GB)]))]);
  assert.deepEqual(report, {
    titles: 1,
    extraBytes: 5 * GB,
    yoursBytes: 2 * GB,
    unsized: 0,
    biggest: [{ key: report.biggest[0]!.key, title: 'Heat (1995)', holders: ['you', SAM.id], extraBytes: 5 * GB, yoursBytes: 2 * GB, sized: true, best: 'you' }],
    friends: [SAM],
  });
});

test("three of you: two copies are extra, and each one's share adds up to the group's", () => {
  const copies = { you: 3 * GB, sam: 4.5 * GB, riley: 6 * GB };
  const mine = catalog([movie('Heat', 1995, HEAT, copies.you)]);
  const sams = catalog([movie('Heat', 1995, HEAT, copies.sam)]);
  const rileys = catalog([movie('Heat', 1995, HEAT, copies.riley)]);
  const you = { id: 'c3c3c3c3' as FriendId, name: 'Alex' };
  const fromYou = duplicates(mine, [sam(sams), riley(rileys)]);
  const fromSam = duplicates(sams, [{ ...you, catalog: mine }, riley(rileys)]);
  const fromRiley = duplicates(rileys, [{ ...you, catalog: mine }, sam(sams)]);
  assert.deepEqual([fromYou, fromSam, fromRiley].map((r) => r.extraBytes), [9 * GB, 9 * GB, 9 * GB], '13.5 GB held, 4.5 GB of it kept');
  assert.deepEqual([fromYou, fromSam, fromRiley].map((r) => r.yoursBytes), [2 * GB, 3 * GB, 4 * GB]);
  assert.deepEqual(fromYou.biggest[0]!.holders, ['you', SAM.id, RILEY.id]);
});

test('copies match the way MediaPeer matches titles: by any id they share, through a third copy that has both', () => {
  const byTmdb = catalog([movie('Heat', 1995, { tmdb: '949' }, 4 * GB)]);
  const byImdb = catalog([movie('Heat', 1995, { imdb: 'tt0113277' }, 4 * GB)]);
  assert.equal(duplicates(byTmdb, [sam(byImdb)]).titles, 0, 'no id in common');
  const both = duplicates(byTmdb, [sam(byImdb), riley(catalog([movie('Heat', 1995, HEAT, 4 * GB)]))]);
  assert.deepEqual([both.titles, both.extraBytes, both.biggest[0]!.holders], [1, 8 * GB, ['you', SAM.id, RILEY.id]]);
  const noIds = duplicates(catalog([movie('Home Video', 2020, {}, GB)]), [sam(catalog([movie('Home Video', 2020, {}, GB)]))]);
  assert.equal(noIds.titles, 0, 'a title with no id is never matched');
});

test('two copies in your own library alone are no duplicate; with a friend holding it too, your copy is both files', () => {
  const mine = catalog([movie('Heat', 1995, HEAT, 20 * GB), movie('Heat', 1995, HEAT, 8 * GB)]);
  assert.equal(duplicates(mine, [sam(catalog([]))]).titles, 0);
  const report = duplicates(mine, [sam(catalog([movie('Heat', 1995, HEAT, 10 * GB)]))]);
  assert.deepEqual([report.titles, report.extraBytes, report.yoursBytes], [1, 19 * GB, 14 * GB]);
});

test("a title only friends hold twice counts in the group's space, not in yours", () => {
  const report = duplicates(catalog([]), [sam(catalog([movie('Up', 2009, { tmdb: '14160' }, 2 * GB)])), riley(catalog([movie('Up', 2009, { tmdb: '14160' }, 2 * GB)]))]);
  assert.deepEqual([report.titles, report.extraBytes, report.yoursBytes, report.biggest[0]!.holders], [1, 2 * GB, 0, [SAM.id, RILEY.id]]);
  assert.equal(duplicates(undefined, [sam(catalog([movie('Up', 2009, { tmdb: '14160' })])), riley(catalog([movie('Up', 2009, { tmdb: '14160' })]))]).titles, 1, 'also before your own server was read');
});

test('episodes fold into their show, which says how many of its episodes are held twice; a two-episode file counts as both', () => {
  const monk = { tvdb: '78490' };
  const mine = catalog([], [episode('Monk', 2002, monk, 1, 1, GB), episode('Monk', 2002, monk, 1, 2, GB), episode('Monk', 2002, monk, 1, 3, GB), episode('Monk', 2002, monk, 1, 4, GB)]);
  const sams = catalog([], [episode('Monk', 2002, { ...monk, tmdb: '1695' }, 1, 1, GB), episode('Monk', 2002, monk, 1, 2, 2 * GB, 3)]);
  const rileys = catalog([], [episode('Breaking Bad', 2008, { tvdb: '81189' }, 1, 1, GB)]);
  const report = duplicates(mine, [sam(sams), riley(rileys)]);
  assert.equal(report.titles, 1);
  assert.deepEqual({ ...report.biggest[0]!, key: undefined }, { key: undefined, title: 'Monk (2002)', episodes: 3, holders: ['you', SAM.id], extraBytes: 3 * GB, yoursBytes: 1.5 * GB, sized: true, best: 'you' });
});

test("a show's episodes known by different ids on each server still fold into one show", () => {
  const report = duplicates(catalog([], [episode('Lost', 2004, { tmdb: '4607' }, 1, 1, GB)]), [
    sam(catalog([], [episode('Lost', 2004, { tvdb: '73739' }, 1, 2, GB)])),
    riley(catalog([], [episode('Lost', 2004, { tvdb: '73739', tmdb: '4607' }, 1, 1, GB), episode('Lost', 2004, { tvdb: '73739', tmdb: '4607' }, 1, 2, GB)])),
  ]);
  assert.deepEqual(report.biggest.map((t) => [t.title, t.episodes, t.holders]), [['Lost (2004)', 2, ['you', SAM.id, RILEY.id]]]);
});

test('a title is named as your server names it; one you lack, as the friend connected first names it', () => {
  const report = duplicates(catalog([movie('Heat', 1995, HEAT, GB)]), [
    sam(catalog([movie("Heat (Director's Cut)", 1995, HEAT, GB), movie('Up', 2009, { tmdb: '14160' }, GB)])),
    riley(catalog([movie('Up!', 2009, { tmdb: '14160' }, GB)])),
  ]);
  assert.deepEqual(report.biggest.map((t) => t.title), ['Heat (1995)', 'Up (2009)']);
});

test('a copy of unknown size: the title counts, is marked, and the space is at least what is known', () => {
  const some = duplicates(catalog([movie('Heat', 1995, HEAT, 4 * GB)]), [sam(catalog([movie('Heat', 1995, HEAT)]))]);
  assert.deepEqual([some.titles, some.unsized, some.extraBytes, some.yoursBytes, some.biggest[0]!.sized], [1, 1, 2 * GB, 2 * GB, false]);
  const none = duplicates(catalog([movie('Heat', 1995, HEAT)]), [sam(catalog([movie('Heat', 1995, HEAT)]))]);
  assert.deepEqual([none.titles, none.unsized, none.extraBytes, none.yoursBytes], [1, 1, 0, 0]);
  const part = duplicates(catalog([], [episode('Monk', 2002, { tvdb: '78490' }, 1, 1, GB), episode('Monk', 2002, { tvdb: '78490' }, 1, 2)]), [
    sam(catalog([], [episode('Monk', 2002, { tvdb: '78490' }, 1, 1, GB), episode('Monk', 2002, { tvdb: '78490' }, 1, 2, GB)])),
  ]);
  assert.deepEqual([part.unsized, part.extraBytes, part.biggest[0]!.sized], [1, 1.5 * GB, false], 'a show with one episode of unknown size');
});

test("before any friend's catalog is read, nothing is held twice", () => {
  assert.deepEqual(duplicates(catalog([movie('Heat', 1995, HEAT, GB)]), []), { titles: 0, extraBytes: 0, yoursBytes: 0, unsized: 0, biggest: [], friends: [] });
});

test('the biggest list: the most extra space first, at most 20 titles, or as many as asked', () => {
  const films = (size: (i: number) => number) => catalog(Array.from({ length: 25 }, (_, i) => movie(`Film ${i}`, 2000, { tmdb: String(100 + i) }, size(i))));
  const report = duplicates(films((i) => (i + 1) * GB), [sam(films((i) => (i + 1) * GB))]);
  assert.equal(report.titles, 25);
  assert.equal(report.biggest.length, 20);
  assert.deepEqual(report.biggest.slice(0, 3).map((t) => t.title), ['Film 24 (2000)', 'Film 23 (2000)', 'Film 22 (2000)']);
  assert.equal(duplicates(films(() => GB), [sam(films(() => GB))], 3).biggest.length, 3);
});

test("GET /api/duplicates reports from your last catalog and each friend's, naming the friends compared", async () => {
  const peer = await startMediaPeer('Alex');
  try {
    const friend = (f: typeof SAM) => asFriend({ id: f.id, name: f.name, url: 'http://127.0.0.1:9', outboundToken: 'x', inboundTokenHash: '00' });
    peer.store.put({ ownCatalog: catalog([movie('Heat', 1995, HEAT, 4 * GB)]), friends: [friend(SAM), friend(RILEY)] });
    peer.store.putFriendCatalog(SAM.id, catalog([movie('Heat', 1995, HEAT, 6 * GB)]));
    const { status, body } = await peer.call('GET', '/api/duplicates');
    assert.equal(status, 200);
    assert.deepEqual([body.titles, body.extraBytes, body.yoursBytes, body.friends], [1, 5 * GB, 2 * GB, [SAM]], "Riley's catalog was never read, so only Sam is compared");
  } finally {
    await peer.close();
  }
});
