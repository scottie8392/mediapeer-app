import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PointerRecord, ProtectSettings } from '../../src/domain.ts';
import { careOf, protect, wantReasons } from '../../src/protector.ts';
import type { Held, Signal } from '../../src/protector.ts';

const ROOT = '/data/mediapeer';
const pointer = (relPath: string, itemKey: string): PointerRecord => ({ relPath, itemKey, playUrl: 'http://nas:8788/play/x', mtime: '2020-01-01T00:00:00.000Z', writtenAt: '2026-12-11T00:00:00.000Z' });

const INCEPTION = pointer('Movies/Inception (2010) [tmdbid-27205]/Inception (2010).strm', 'movie:tmdb:27205');
const UP = pointer('Movies/Up (2009) [tmdbid-14160]/Up (2009).strm', 'movie:tmdb:14160');
const SHORT = pointer('Movies/Short (2001) [tmdbid-555]/Short (2001).strm', 'movie:tmdb:555');
const LOST_1 = pointer('TV/Lost (2004) [tvdbid-73739] [tmdbid-4607]/Season 01/Lost (2004) - S01E01.strm', 'episode:tvdb:73739:1:1');
const LOST_2 = pointer('TV/Lost (2004) [tvdbid-73739] [tmdbid-4607]/Season 02/Lost (2004) - S02E01.strm', 'episode:tvdb:73739:2:1');
const MONK = pointer('TV/Monk (2002) [tvdbid-78490] [tmdbid-1695]/Season 02/Monk (2002) - S02E01.strm', 'episode:tvdb:78490:2:1');
const TMDB_SHOW = pointer('TV/Rare (2019) [tmdbid-555]/Season 01/Rare (2019) - S01E01.strm', 'episode:tmdb:555:1:1');
const IMDB_SHOW = pointer('TV/Odd (2018) [imdbid-tt0000777]/Season 01/Odd (2018) - S01E01.strm', 'episode:imdb:tt0000777:1:1');
const POINTERS = [INCEPTION, UP, SHORT, LOST_1, LOST_2, MONK, TMDB_SHOW, IMDB_SHOW];

const BOTH: ProtectSettings = { hearted: true, watching: true };
const at = (p: PointerRecord) => `${ROOT}/${p.relPath}`;
const held = (pointers: PointerRecord[], root = ROOT): Held[] => pointers.map((p) => ({ itemKey: p.itemKey, path: `${root}/${p.relPath}` }));
const run = (signals: Signal[], settings = BOTH, played = new Set<string>()) => protect(POINTERS, careOf(held(POINTERS), signals, played), settings).map((t) => [t.itemKey, t.reasons]);

test('a hearted or part-watched movie or episode is protected by its file path, and nothing else is', () => {
  assert.deepEqual(run([{ reason: 'hearted', path: at(INCEPTION) }]), [['movie:tmdb:27205', ['hearted']]]);
  assert.deepEqual(run([{ reason: 'watching', path: at(LOST_1) }]), [['episode:tvdb:73739:1:1', ['watching']]]);
  assert.deepEqual(run([{ reason: 'hearted', path: '/media/Movies/Own Film (2001)/Own Film (2001).mkv' }]), [], 'your own files are never pointers');
  assert.deepEqual(protect([INCEPTION], careOf(held([INCEPTION], '/elsewhere'), [{ reason: 'hearted', path: at(INCEPTION) }]), BOTH).map((t) => t.itemKey), [], 'another root');
});

test('a hearted series protects every pointer episode of it, matched by any of its ids, and never a movie with the same number', () => {
  assert.deepEqual(run([{ reason: 'hearted', series: { tvdb: '73739', tmdb: '4607', imdb: 'tt0411008' } }]), [
    ['episode:tvdb:73739:1:1', ['hearted']],
    ['episode:tvdb:73739:2:1', ['hearted']],
  ]);
  assert.deepEqual(run([{ reason: 'hearted', series: { tvdb: '999', tmdb: '555' } }]), [['episode:tmdb:555:1:1', ['hearted']]], 'tmdb 555 the show, not tmdb 555 the movie');
  assert.deepEqual(run([{ reason: 'hearted', series: { imdb: 'tt0000777' } }]), [['episode:imdb:tt0000777:1:1', ['hearted']]]);
  assert.deepEqual(run([{ reason: 'hearted', series: { tmdb: '4607' } }]), [], 'a pointer keyed by tvdb needs the tvdb id');
  assert.deepEqual(run([{ reason: 'hearted', series: {} }]), []);
});

test('a hearted season protects only the pointer episodes of that season', () => {
  assert.deepEqual(run([{ reason: 'hearted', series: { tvdb: '73739' }, season: 2 }]), [['episode:tvdb:73739:2:1', ['hearted']]]);
  assert.deepEqual(run([{ reason: 'hearted', series: { tvdb: '73739' }, season: 3 }]), []);
});

test('a series being watched protects all its pointer episodes; reasons merge in a fixed order', () => {
  const signals: Signal[] = [
    { reason: 'watching', series: { tvdb: '73739' } },
    { reason: 'hearted', path: at(LOST_2) },
    { reason: 'hearted', series: { tvdb: '73739' }, season: 2 },
    { reason: 'watching', path: at(INCEPTION) },
    { reason: 'hearted', path: at(INCEPTION) },
  ];
  assert.deepEqual(run(signals), [
    ['movie:tmdb:27205', ['hearted', 'watching']],
    ['episode:tvdb:73739:1:1', ['watching']],
    ['episode:tvdb:73739:2:1', ['hearted', 'watching']],
  ]);
});

test('turning hearts or watching off in Settings removes that reason', () => {
  const signals: Signal[] = [
    { reason: 'hearted', path: at(INCEPTION) },
    { reason: 'watching', path: at(UP) },
    { reason: 'hearted', series: { tvdb: '78490' } },
    { reason: 'watching', series: { tvdb: '78490' } },
  ];
  assert.deepEqual(run(signals, { hearted: false, watching: true }), [['movie:tmdb:14160', ['watching']], ['episode:tvdb:78490:2:1', ['watching']]]);
  assert.deepEqual(run(signals, { hearted: true, watching: false }), [['movie:tmdb:27205', ['hearted']], ['episode:tvdb:78490:2:1', ['hearted']]]);
  assert.deepEqual(run(signals, { hearted: false, watching: false }), []);
});

test("watching a show does not copy an episode already played; one part-watched again does, and a heart does", () => {
  const signals: Signal[] = [{ reason: 'watching', series: { tvdb: '73739' } }];
  const played = new Set([LOST_1.itemKey]);
  assert.deepEqual(run(signals, BOTH, played), [['episode:tvdb:73739:2:1', ['watching']]], 'S01E01 was played, so only S02E01 is pulled');
  assert.deepEqual(run([...signals, { reason: 'watching', path: at(LOST_1) }], BOTH, played), [
    ['episode:tvdb:73739:1:1', ['watching']],
    ['episode:tvdb:73739:2:1', ['watching']],
  ], 'a played episode being watched again is part-watched');
  assert.deepEqual(run([...signals, { reason: 'hearted', path: at(LOST_1) }], BOTH, played)[0], ['episode:tvdb:73739:1:1', ['hearted']]);
});

test("a title's care is the sum over its pointer and its copy; Settings decides only what is copied", () => {
  const copy = { itemKey: INCEPTION.itemKey, path: '/data/saved/Movies/Inception (2010) [tmdbid-27205]/Inception (2010).mkv' };
  const care = careOf([...held([INCEPTION]), copy], [{ reason: 'hearted', path: at(INCEPTION) }, { reason: 'watching', path: copy.path }]);
  assert.deepEqual(care.get(INCEPTION.itemKey), { hearted: true, inProgress: true, seriesWatched: false, played: false });
  assert.deepEqual(careOf(held([UP]), []).get(UP.itemKey), { hearted: false, inProgress: false, seriesWatched: false, played: false }, 'every title held has an entry');
  assert.deepEqual(wantReasons(care.get(INCEPTION.itemKey)!, { hearted: false, watching: true }), ['watching']);
  assert.deepEqual(wantReasons(care.get(INCEPTION.itemKey)!), ['hearted', 'watching'], 'with no Settings given, both count');
});

test('a title let go with Stream instead is not wanted for watching until it is hearted or played past where it was; then its release ends', async () => {
  const { applyReleases } = await import('../../src/protector.ts');
  const release = { itemKey: UP.itemKey, releasedAt: '2026-12-12T00:00:00.000Z', position: 9_000 };
  const care = (signals: Signal[]) => applyReleases(careOf(held([UP]), signals), [release]);
  const resumed = (position: number) => care([{ reason: 'watching', path: at(UP), position }]);
  assert.deepEqual([wantReasons(resumed(9_000).care.get(UP.itemKey)!), resumed(9_000).lapsed], [[], []], 'part-watched where it was let go');
  assert.deepEqual([wantReasons(resumed(9_001).care.get(UP.itemKey)!), resumed(9_001).lapsed], [['watching'], [UP.itemKey]], 'played on past it');
  const hearted = care([{ reason: 'hearted', path: at(UP) }]);
  assert.deepEqual([wantReasons(hearted.care.get(UP.itemKey)!), hearted.lapsed], [['hearted'], [UP.itemKey]]);
  assert.deepEqual(care([]).lapsed, [], 'nothing new: it stays let go');
});
