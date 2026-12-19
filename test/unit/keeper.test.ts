import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Reason, SaveRecord, SaveStatus } from '../../src/domain.ts';
import { copyKind, deleteCopy, fileOf, planKeep } from '../../src/keeper.ts';
import { removeLeftovers } from '../../src/pointers.ts';
import type { FileFacts, KeepInput, KeepPlan } from '../../src/keeper.ts';
import type { Care } from '../../src/protector.ts';

const UP = 'movie:tmdb:14160';
const LOST = 'episode:tvdb:73739:1:1';
const MTIME = Date.parse('2026-12-10T20:00:00.500Z');
const saved = (extra: Partial<Extract<SaveStatus, { state: 'saved' }>> = {}): SaveStatus => ({ state: 'saved', bytes: 5000, savedAt: '2026-12-10T20:00:01.000Z', mtimeMs: MTIME, ...extra });
const removing: SaveStatus = { state: 'removing', bytes: 5000, savedAt: '2026-12-10T20:00:01.000Z', mtimeMs: MTIME };
const copy = (reasons: Reason[], status: SaveStatus = saved(), extra: Partial<SaveRecord> = {}): SaveRecord => ({
  itemKey: UP,
  relPath: 'Movies/Up (2009) [tmdbid-14160]/Up (2009).mkv',
  reasons,
  by: 'protected',
  createdAt: '2026-12-10T19:00:00.000Z',
  status,
  ...extra,
});
const nobody: Care = { hearted: false, inProgress: false, seriesWatched: false, played: false };
const ours: FileFacts = { state: 'file', size: 5000, mtimeMs: MTIME };

// One copy judged; by default nothing keeps it, the friend answered and lists it, and its file is MediaPeer's own.
function judge(record: SaveRecord, over: { care?: Partial<Care> | 'unknown'; friend?: string[] | 'no answer'; file?: FileFacts } = {}): KeepPlan {
  const input: KeepInput = {
    records: [record],
    care: () => (over.care === 'unknown' ? undefined : { ...nobody, ...over.care }),
    friend: over.friend === 'no answer' ? () => undefined : (key) => (over.friend ?? [UP, LOST]).includes(key),
    file: () => over.file ?? ours,
  };
  return planKeep(input);
}
const outcome = (plan: KeepPlan) => Object.fromEntries(Object.entries(plan).filter(([, list]) => list.length > 0).map(([k, list]) => [k, list.map((r: SaveRecord) => [r.reasons, r.keptBecause, r.status.state])]));

test('a hearted copy whose heart is gone goes back to streaming, once the friend answered and still lists it, and its file is the one MediaPeer wrote', () => {
  assert.deepEqual(outcome(judge(copy(['hearted']))), { remove: [[['hearted'], undefined, 'removing']] });
  assert.deepEqual(judge(copy(['hearted'])).remove[0]!.status, { ...removing, why: 'unhearted' }, 'the file it checks before deleting is the one recorded');
  assert.deepEqual(outcome(judge(copy(['hearted']), { care: { hearted: true } })), {}, 'still hearted: nothing changes');
});

test('rule 1: without an answer from the friend this sync nothing goes, and a removal already decided is called off', () => {
  assert.deepEqual(outcome(judge(copy(['hearted']), { friend: 'no answer' })), {});
  assert.deepEqual(outcome(judge(copy([], removing), { friend: 'no answer' })), { update: [[[], undefined, 'saved']] });
});

test('rule 1: when the friend answered without the title, the copy is kept for good instead', () => {
  assert.deepEqual(outcome(judge(copy(['hearted']), { friend: [LOST] })), { forever: [[[], 'friend-lost', 'saved']] });
  assert.deepEqual(outcome(judge(copy([], removing), { friend: [] })), { forever: [[[], 'friend-lost', 'saved']] });
});

test('rule 2: a file that is not the one MediaPeer wrote (another size, another time, a link or folder) is kept for good, never removed', () => {
  for (const file of [{ ...ours, size: 5001 }, { ...ours, mtimeMs: MTIME + 1000 }, { state: 'other' as const }]) {
    assert.deepEqual(outcome(judge(copy(['hearted']), { file })), { forever: [[[], 'file-changed', 'saved']] }, JSON.stringify(file));
  }
  assert.deepEqual(outcome(judge(copy(['hearted']), { file: { ...ours, mtimeMs: MTIME + 400 } })), { remove: [[['hearted'], undefined, 'removing']] }, 'the same second: a move between disks may keep only whole seconds');
});

test('rule 2: a copy saved before modified times were kept takes its file as MediaPeer\'s only at the recorded size', () => {
  const old = copy(['hearted'], saved({ mtimeMs: undefined }));
  assert.deepEqual(judge(old).remove[0]?.status, { ...removing, why: 'unhearted' });
  assert.deepEqual(outcome(judge(old, { file: { ...ours, size: 4000 } })), { forever: [[[], 'file-changed', 'saved']] });
  const kept = judge(old, { care: { hearted: true } });
  assert.deepEqual(kept.update.map((r) => r.status), [saved()], 'still hearted: its time is recorded now');
});

test('a copy that is already gone: a removal finished before a stop is forgotten; a saved one is left as it is', () => {
  assert.deepEqual(outcome(judge(copy([], removing), { file: { state: 'missing' } })), { forget: [[[], undefined, 'removing']] });
  assert.deepEqual(outcome(judge(copy(['hearted']), { file: { state: 'missing' } })), {});
});

test('until watched: kept while part-watched and after, until it is played; played and not watched again, it goes', () => {
  const watching = copy(['watching']);
  assert.deepEqual(outcome(judge(watching, { care: { inProgress: true } })), {});
  assert.deepEqual(outcome(judge(watching)), {}, 'stopped part way, never played: it stays');
  assert.deepEqual(outcome(judge(watching, { care: { played: true } })), { remove: [[['watching'], undefined, 'removing']] });
  assert.deepEqual(outcome(judge(watching, { care: { played: true, inProgress: true } })), {}, 'played, and being watched again');
  assert.deepEqual(outcome(judge(watching, { care: { played: true, seriesWatched: true } })), { remove: [[['watching'], undefined, 'removing']] }, 'watching the show does not keep a played episode');
  assert.deepEqual(outcome(judge(copy(['hearted']), { care: { seriesWatched: true } })), { update: [[['watching'], undefined, 'saved']] }, 'an episode of a show being watched, not played yet, stays: watching would copy it again');
});

test('both reasons: it goes only when neither holds, and its kind follows what still keeps it', () => {
  const both = copy(['hearted', 'watching']);
  assert.equal(copyKind(both), 'hearted');
  const unhearted = judge(both);
  assert.deepEqual(outcome(unhearted), { update: [[['watching'], undefined, 'saved']] }, 'un-hearted before it was played');
  assert.equal(copyKind(unhearted.update[0]!), 'watching');
  assert.deepEqual(outcome(judge(both, { care: { played: true } })), { remove: [[['hearted', 'watching'], undefined, 'removing']] });
  assert.deepEqual(outcome(judge(copy(['watching']), { care: { hearted: true } })), { update: [[['hearted', 'watching'], undefined, 'saved']] });
});

test('a copy whose title cannot be judged this sync stays as it is, and a removal already decided is called off', () => {
  assert.deepEqual(outcome(judge(copy(['hearted']), { care: 'unknown' })), {});
  assert.deepEqual(outcome(judge(copy(['hearted'], removing), { care: 'unknown' })), { update: [[['hearted'], undefined, 'saved']] });
  assert.deepEqual(outcome(judge(copy([], removing), { care: { hearted: true } })), { update: [[['hearted'], undefined, 'saved']] }, 'hearted again before it went');
});

test('rule 5 and kept for good: saved by you, kept because of the friend or the file, or handed to Radarr or Sonarr, a copy is never judged', () => {
  const handed: SaveStatus = { state: 'handed-over', bytes: 5000, savedAt: 'x', handedAt: 'y', arr: 'Radarr', path: '/movies/Up (2009)/Up (2009).mkv' };
  for (const record of [copy([], saved(), { by: 'manual' }), copy([], saved(), { keptBecause: 'friend-lost' }), copy([], saved(), { keptBecause: 'file-changed' }), copy(['hearted'], handed)]) {
    assert.equal(copyKind(record), 'forever');
    assert.deepEqual(outcome(judge(record)), {}, JSON.stringify(record));
  }
  assert.deepEqual(outcome(judge(copy([], removing, { by: 'manual' }))), { update: [[[], undefined, 'saved']] }, 'saved by you while on its way out: it stays');
  for (const state of [{ state: 'queued' }, { state: 'copying', bytes: 1 }, { state: 'failed', error: 'x', attempts: 1, retryAt: 'y' }] as SaveStatus[]) {
    assert.deepEqual(outcome(judge(copy([], state))), {}, 'a copy not made yet is the queue\'s');
  }
});

test("a copy's file is MediaPeer's only as a plain file inside the save folder, with no link on the way", () => {
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-keeper-'));
  try {
    const base = join(dir, 'saves');
    mkdirSync(join(base, 'Movies', 'Up (2009)'), { recursive: true });
    writeFileSync(join(base, 'Movies', 'Up (2009)', 'Up (2009).mkv'), 'x'.repeat(10));
    writeFileSync(join(dir, 'outside.mkv'), 'outside');
    symlinkSync(join(dir, 'outside.mkv'), join(base, 'Movies', 'Up (2009)', 'Linked (2009).mkv'));
    mkdirSync(join(dir, 'elsewhere'));
    writeFileSync(join(dir, 'elsewhere', 'Heat (1995).mkv'), 'x'.repeat(10));
    symlinkSync(join(dir, 'elsewhere'), join(base, 'Movies', 'Heat (1995)'));
    assert.equal(fileOf(base, 'Movies/Up (2009)/Up (2009).mkv').state, 'file');
    assert.equal(fileOf(base, 'Movies/Up (2009)/Linked (2009).mkv').state, 'other', 'a link to a file elsewhere');
    assert.equal(fileOf(base, 'Movies/Heat (1995)/Heat (1995).mkv').state, 'other', 'a linked folder on the way');
    assert.equal(fileOf(base, 'Movies/../../outside.mkv').state, 'other', 'a path that leaves the save folder');
    assert.equal(fileOf(base, 'Movies/Gone (2001)/Gone (2001).mkv').state, 'missing');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the delete looks at the file last: one not MediaPeer\'s stays; MediaPeer\'s goes with the folders it leaves empty, never one holding another copy', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-keeper-'));
  try {
    const base = join(dir, 'saves');
    const up = 'Movies/Up (2009)/Up (2009).mkv';
    const lost = (n: number) => `TV/Lost (2004)/Season 01/Lost (2004) - S01E0${n}.mkv`;
    for (const relPath of [up, lost(1), lost(2)]) {
      mkdirSync(join(base, relPath, '..'), { recursive: true });
      writeFileSync(join(base, relPath), 'x'.repeat(10));
    }
    writeFileSync(join(base, 'Movies/Up (2009)/Up (2009).nfo'), 'the server wrote this');
    const facts = (relPath: string) => lstatSync(join(base, relPath));
    const none = () => false;
    // As the offload does it: the delete, then the server's files and the folders left empty.
    const remove = async (relPath: string, mtimeMs: number, holds: (folder: string) => boolean) => {
      const deleted = deleteCopy(base, relPath, 10, mtimeMs);
      if (deleted !== 'not-ours') await removeLeftovers(base, join(base, relPath), holds);
      return deleted;
    };

    const { mtimeMs } = facts(up);
    appendFileSync(join(base, up), 'more');
    assert.equal(await remove(up, mtimeMs, none), 'not-ours');
    assert.equal(facts(up).size, 14, 'left as it is');

    const lost1 = facts(lost(1)).mtimeMs;
    assert.equal(await remove(lost(1), lost1, (folder) => folder === 'TV/Lost (2004)/Season 01' || folder === 'TV/Lost (2004)'), 'deleted');
    assert.deepEqual([existsSync(join(base, lost(1))), existsSync(join(base, lost(2)))], [false, true], 'the season folder holds another copy');
    assert.equal(await remove(lost(1), lost1, none), 'missing');
    assert.deepEqual([existsSync(join(base, lost(2)))], [true], 'a delete already done takes nothing else');
    assert.equal(await remove(lost(2), facts(lost(2)).mtimeMs, none), 'deleted');
    assert.deepEqual([existsSync(join(base, 'TV/Lost (2004)')), existsSync(join(base, 'TV'))], [false, true], 'its empty folders go; TV stays');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('round 6: a copy kept until watched goes once nobody played it for 30 days, or once let go with Stream instead; marked played and unmarked before the removal, it stays', () => {
  const watching = copy(['watching']);
  const goes = { remove: [[['watching'], undefined, 'removing']] };
  assert.deepEqual(outcome(judge(watching, { care: { stale: true } })), goes, 'stopped part way, not played for 30 days');
  assert.deepEqual(outcome(judge(watching)), {}, 'stopped part way, played within 30 days: it stays');
  assert.deepEqual(outcome(judge(watching, { care: { released: true } })), goes, 'let go');
  assert.deepEqual(outcome(judge(copy(['watching'], removing))), { update: [[['watching'], undefined, 'saved']] }, 'decided while marked played; unmarked before it went: called off');
  assert.deepEqual(outcome(judge(copy(['watching'], removing), { care: { played: true } })), {}, 'still played: it goes on');
});

test('round 7: a copy due to go records what let it go, for Recently removed', () => {
  const why = (record: SaveRecord, care: Partial<Care>) => {
    const status = judge(record, { care }).remove[0]?.status;
    return status?.state === 'removing' ? status.why : status;
  };
  assert.equal(why(copy(['hearted']), {}), 'unhearted');
  assert.equal(why(copy(['watching']), { played: true }), 'watched');
  assert.equal(why(copy(['watching']), { stale: true }), 'unplayed');
  assert.equal(why(copy(['watching']), { released: true, played: true }), 'stream-instead', 'let go with Stream instead, whatever else holds');
  assert.equal(why(copy(['hearted', 'watching']), { played: true }), 'watched', 'un-hearted and played: watching is what ended last');
  assert.equal(why(copy(['hearted']), { played: true }), 'unhearted', 'kept only for its heart: played does not matter');
});
