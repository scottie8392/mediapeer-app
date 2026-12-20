import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Catalog, DryRun } from '../../src/domain.ts';
import { openStore } from '../../src/store.ts';
import { asFriend } from '../fakes/friend.ts';

// The catalogs and the plan are files of their own, written in the background (store.ts, snapshots); everything
// else stays in the database.

const catalog = (name: string, takenAt = '2026-12-12T00:00:00.000Z'): Catalog => ({ server: { kind: 'emby', name, version: '4.9' }, takenAt, movies: [], episodes: [] });
const plan = (n: number): DryRun => ({ pointers: [], skipped: [], counts: { movies: n, episodes: 0, skipped: { owned: 0, duplicate: 0, 'disc-image': 0, 'no-provider-id': 0, 'special-season': 0, 'below-bar': 0 } } });
const snapshots = (dir: string) => readdirSync(join(dir, 'snapshots')).sort();
const SAM = asFriend({ name: 'Sam', url: 'http://100.64.0.2:8788', outboundToken: 'o'.repeat(43), inboundTokenHash: 'a'.repeat(64) });
const RILEY = asFriend({ id: '5a000002', name: 'Riley', url: 'http://100.64.0.3:8788', outboundToken: 'r'.repeat(43), inboundTokenHash: 'b'.repeat(64) });
const PEER = { name: SAM.name, url: SAM.url, outboundToken: SAM.outboundToken, inboundTokenHash: SAM.inboundTokenHash };

function scratch(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Until each file is written: the writes go one at a time, in the background.
async function settled(dir: string, want: string[]) {
  for (let i = 0; i < 200 && snapshots(dir).join() !== want.join(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(snapshots(dir), want);
}

const rowsOf = (dir: string) => {
  const db = new DatabaseSync(join(dir, 'mediapeer.db'));
  try {
    return Object.fromEntries(db.prepare('SELECT key, value FROM state ORDER BY key').all().map((r) => [String(r.key), JSON.parse(String(r.value))]));
  } finally {
    db.close();
  }
};

// A data folder as 0.5.0-beta.8 left it: its one friend in the pairing row, and that friend's catalog in its snapshot.
function beta8(dir: string, rows: Record<string, unknown>, files: Record<string, unknown> = {}) {
  openStore(dir).close();
  const db = new DatabaseSync(join(dir, 'mediapeer.db'));
  db.exec('DELETE FROM state');
  const put = db.prepare('INSERT INTO state (key, value) VALUES (?, ?)');
  for (const [key, value] of Object.entries(rows)) put.run(key, JSON.stringify(value));
  db.close();
  const folder = join(dir, 'snapshots');
  for (const name of readdirSync(folder)) rmSync(join(folder, name));
  for (const [name, value] of Object.entries(files)) writeFileSync(join(folder, name), JSON.stringify(value));
}

test('the catalogs and the plan are files of their own, kept after a restart, readable only by MediaPeer', async (t) => {
  const dir = scratch(t);
  const store = openStore(dir);
  store.put({ friends: [SAM], ownCatalog: catalog('Alex'), dryRun: plan(1) });
  store.putFriendCatalog(SAM.id, catalog('Sam'));
  assert.equal(store.friendCatalog(SAM.id)?.server.name, 'Sam', 'served at once, before its file is written');
  await settled(dir, ['dryRun.2.json', `friend_${SAM.id}.3.json`, 'ownCatalog.1.json']);
  assert.equal(statSync(join(dir, 'snapshots', 'dryRun.2.json')).mode & 0o777, 0o600);
  assert.equal(statSync(join(dir, 'snapshots')).mode & 0o777, 0o700);
  store.putFriendCatalog(SAM.id, catalog('Sam'));
  store.put({ dryRun: plan(2) });
  await settled(dir, ['dryRun.4.json', `friend_${SAM.id}.3.json`, 'ownCatalog.1.json']);
  store.close();

  const again = openStore(dir);
  t.after(() => again.close());
  assert.equal(again.get('ownCatalog')?.server.name, 'Alex');
  assert.equal(again.friendCatalog(SAM.id)?.server.name, 'Sam');
  assert.equal(again.get('dryRun')?.counts.movies, 2);
  assert.deepEqual(Object.keys(rowsOf(dir)), ['friends', 'invites', 'pairing'], 'no big value is a row');
});

test('a value put just before the store closes is written as it closes', async (t) => {
  const dir = scratch(t);
  const store = openStore(dir);
  for (let n = 1; n <= 5; n++) store.put({ dryRun: plan(n) });
  store.close();
  const again = openStore(dir);
  t.after(() => again.close());
  assert.equal(again.get('dryRun')?.counts.movies, 5);
  assert.deepEqual(snapshots(dir), ['dryRun.5.json'], 'one file, and no temporary file');
});

test('a value whose write is under way when the store closes is the value after a restart', async (t) => {
  const dir = scratch(t);
  const store = openStore(dir);
  store.put({ dryRun: plan(1) });
  await settled(dir, ['dryRun.1.json']);
  store.put({ dryRun: plan(2) });
  // The write of plan 2 has started: it is no longer waiting, and not on disk yet.
  await new Promise((resolve) => setImmediate(resolve));
  store.close();
  const again = openStore(dir);
  t.after(() => again.close());
  assert.equal(again.get('dryRun')?.counts.movies, 2);
});

test('the newest file that reads wins; one cut short, older ones and temporary files are cleared', (t) => {
  const dir = scratch(t);
  openStore(dir).close();
  const folder = join(dir, 'snapshots');
  writeFileSync(join(folder, 'dryRun.3.json'), JSON.stringify(plan(3)));
  writeFileSync(join(folder, 'dryRun.7.json'), JSON.stringify(plan(7)));
  writeFileSync(join(folder, 'dryRun.9.json'), '{"pointers": [');
  writeFileSync(join(folder, `.friend_${SAM.id}.8.tmp`), '{');
  const store = openStore(dir);
  assert.equal(store.get('dryRun')?.counts.movies, 7);
  assert.deepEqual(snapshots(dir), ['dryRun.7.json']);
  store.put({ dryRun: plan(8) });
  store.close();
  assert.deepEqual(snapshots(dir), ['dryRun.10.json'], 'a new file counts on from the highest seen');
});

test('a big value an earlier version kept in the database moves to its file at open', (t) => {
  const dir = scratch(t);
  beta8(dir, { friendCatalog: catalog('Sam'), dryRun: plan(4), pairing: { state: 'paired', peer: PEER } });

  const store = openStore(dir);
  const [friend] = store.get('friends');
  assert.equal(store.friendCatalog(friend!.id)?.server.name, 'Sam');
  assert.equal(store.get('dryRun')?.counts.movies, 4);
  assert.deepEqual(snapshots(dir), ['dryRun.1.json', `friend_${friend!.id}.2.json`]);
  store.close();
  assert.deepEqual(Object.keys(rowsOf(dir)), ['friends', 'invites', 'pairing']);
  const later = openStore(dir);
  assert.equal(later.get('dryRun')?.counts.movies, 4, 'and stays there');
  later.close();
});

test('a value put again unchanged is not written again, and what get returns cannot be changed', async (t) => {
  const dir = scratch(t);
  const store = openStore(dir);
  t.after(() => store.close());
  store.put({ friends: [SAM] });
  store.putFriendCatalog(SAM.id, catalog('Sam'));
  await settled(dir, [`friend_${SAM.id}.1.json`]);
  store.putFriendCatalog(SAM.id, catalog('Sam'));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(snapshots(dir), [`friend_${SAM.id}.1.json`]);
  assert.throws(() => {
    (store.friendCatalog(SAM.id) as Catalog).movies.push({} as never);
  }, TypeError);
  assert.equal(existsSync(join(dir, 'snapshots', `friend_${SAM.id}.2.json`)), false);
});

test("beta 8's friend becomes the first friend at the first open: same name, address and tokens, the same catalog file, the same pairing row", (t) => {
  const dir = scratch(t);
  const lastSync = { at: '2026-12-13T00:00:00.000Z', own: { ok: true }, friend: { ok: false, error: "Sam's MediaPeer: offline" } };
  beta8(dir, { pairing: { state: 'paired', peer: PEER }, lastSync }, { 'friendCatalog.7.json': catalog('Sam-Jellyfin') });
  const before = readFileSync(join(dir, 'snapshots', 'friendCatalog.7.json'));

  const store = openStore(dir);
  const friends = store.get('friends');
  assert.equal(friends.length, 1);
  const [sam] = friends;
  assert.deepEqual({ ...sam, id: undefined, pairedAt: undefined }, { ...PEER, id: undefined, pairedAt: undefined });
  assert.match(sam!.id, /^[0-9a-f]{8}$/);
  assert.equal(store.friendCatalog(sam!.id)?.server.name, 'Sam-Jellyfin');
  assert.deepEqual(snapshots(dir), [`friend_${sam!.id}.7.json`]);
  assert.ok(readFileSync(join(dir, 'snapshots', `friend_${sam!.id}.7.json`)).equals(before), 'byte for byte');
  assert.deepEqual(store.get('lastSync')?.friends, { [sam!.id]: lastSync.friend }, "the last sync's answer is the first friend's");
  assert.deepEqual(store.get('invites'), []);
  store.close();
  assert.deepEqual(rowsOf(dir).pairing, { state: 'paired', peer: PEER }, 'beta 8 still finds its friend');

  const again = openStore(dir);
  t.after(() => again.close());
  assert.deepEqual(again.get('friends'), friends, 'moved once');
});

test('a move-over cut short by a stop and run again makes the same friend, with its catalog', (t) => {
  const dir = scratch(t);
  beta8(dir, { pairing: { state: 'paired', peer: PEER } }, { 'friendCatalog.3.json': catalog('Sam-Jellyfin') });
  const store = openStore(dir);
  const [first] = store.get('friends');
  store.close();
  // As if the stop came after the catalog file moved, before the friends were written.
  const db = new DatabaseSync(join(dir, 'mediapeer.db'));
  db.exec("DELETE FROM state WHERE key IN ('friends', 'invites')");
  db.close();

  const again = openStore(dir);
  t.after(() => again.close());
  assert.equal(again.get('friends')[0]!.id, first!.id);
  assert.equal(again.friendCatalog(first!.id)?.server.name, 'Sam-Jellyfin');
});

test("beta 8's code becomes an invite, and without a friend the pairing row says unpaired", (t) => {
  const dir = scratch(t);
  beta8(dir, { pairing: { state: 'code-issued', secretHash: 'c'.repeat(64), expiresAt: '2026-12-14T00:00:00.000Z' } }, { 'friendCatalog.2.json': catalog('stale') });
  const store = openStore(dir);
  assert.deepEqual([store.get('friends'), store.get('invites')], [[], [{ secretHash: 'c'.repeat(64), expiresAt: '2026-12-14T00:00:00.000Z' }]]);
  store.close();
  assert.deepEqual(snapshots(dir), [], 'a catalog with no friend to go with is cleared');
  assert.deepEqual(rowsOf(dir).pairing, { state: 'unpaired' });
});

test('back on beta 8 with no friend left, a friend connected there is moved over at the next open', (t) => {
  const dir = scratch(t);
  const store = openStore(dir);
  store.put({ friends: [] });
  store.close();
  const db = new DatabaseSync(join(dir, 'mediapeer.db'));
  db.prepare("UPDATE state SET value = ? WHERE key = 'pairing'").run(JSON.stringify({ state: 'paired', peer: PEER }));
  db.close();
  const again = openStore(dir);
  t.after(() => again.close());
  assert.deepEqual(again.get('friends').map((f) => f.name), ['Sam']);
});

test('the pairing row mirrors the first friend each time the friends change, and says unpaired with none', (t) => {
  const dir = scratch(t);
  const store = openStore(dir);
  t.after(() => store.close());
  store.put({ friends: [SAM, RILEY] });
  assert.deepEqual(rowsOf(dir).pairing, { state: 'paired', peer: PEER });
  store.put({ friends: [RILEY] });
  assert.equal(rowsOf(dir).pairing.peer.name, 'Riley');
  store.put({ friends: [] });
  assert.deepEqual(rowsOf(dir).pairing, { state: 'unpaired' }, 'going back never brings back a friend you removed');
});

test("a friend's catalog cleared goes from the disk, also while a write of it is under way, and one with no friend left is cleared at open", async (t) => {
  const dir = scratch(t);
  const store = openStore(dir);
  store.put({ friends: [SAM, RILEY] });
  store.putFriendCatalog(SAM.id, catalog('Sam'));
  store.putFriendCatalog(RILEY.id, catalog('Riley'));
  store.putFriendCatalog(RILEY.id, undefined);
  assert.equal(store.friendCatalog(RILEY.id), undefined);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(snapshots(dir), [`friend_${SAM.id}.1.json`]);
  // As if Sam were removed and MediaPeer stopped before the catalog went.
  store.close();
  const db = new DatabaseSync(join(dir, 'mediapeer.db'));
  db.prepare("UPDATE state SET value = ? WHERE key = 'friends'").run(JSON.stringify([RILEY]));
  db.close();
  const again = openStore(dir);
  t.after(() => again.close());
  assert.deepEqual(snapshots(dir), []);
});
