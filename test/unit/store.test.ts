import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Catalog, DryRun } from '../../src/domain.ts';
import { openStore } from '../../src/store.ts';

// The catalogs and the plan are files of their own, written in the background (store.ts, snapshots); everything
// else stays in the database.

const catalog = (name: string, takenAt = '2026-12-12T00:00:00.000Z'): Catalog => ({ server: { kind: 'emby', name, version: '4.9' }, takenAt, movies: [], episodes: [] });
const plan = (n: number): DryRun => ({ pointers: [], skipped: [], counts: { movies: n, episodes: 0, skipped: { owned: 0, duplicate: 0, 'disc-image': 0, 'no-provider-id': 0, 'special-season': 0 } } });
const snapshots = (dir: string) => readdirSync(join(dir, 'snapshots')).sort();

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

test('the catalogs and the plan are files of their own, kept after a restart, readable only by MediaPeer', async (t) => {
  const dir = scratch(t);
  const store = openStore(dir);
  store.put({ ownCatalog: catalog('Alex'), friendCatalog: catalog('Sam'), dryRun: plan(1), pairing: { state: 'unpaired' } });
  assert.equal(store.get('friendCatalog')?.server.name, 'Sam', 'served at once, before its file is written');
  await settled(dir, ['dryRun.3.json', 'friendCatalog.2.json', 'ownCatalog.1.json']);
  assert.equal(statSync(join(dir, 'snapshots', 'dryRun.3.json')).mode & 0o777, 0o600);
  assert.equal(statSync(join(dir, 'snapshots')).mode & 0o777, 0o700);
  store.put({ friendCatalog: catalog('Sam') });
  store.put({ dryRun: plan(2) });
  await settled(dir, ['dryRun.4.json', 'friendCatalog.2.json', 'ownCatalog.1.json']);
  store.close();

  const again = openStore(dir);
  t.after(() => again.close());
  assert.equal(again.get('ownCatalog')?.server.name, 'Alex');
  assert.equal(again.get('dryRun')?.counts.movies, 2);
  const rows = new DatabaseSync(join(dir, 'mediapeer.db'));
  assert.deepEqual(rows.prepare('SELECT key FROM state ORDER BY key').all().map((r) => r.key), ['pairing'], 'no big value is a row');
  rows.close();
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

test('the newest file that reads wins; one cut short, older ones and temporary files are cleared', (t) => {
  const dir = scratch(t);
  openStore(dir).close();
  const folder = join(dir, 'snapshots');
  writeFileSync(join(folder, 'dryRun.3.json'), JSON.stringify(plan(3)));
  writeFileSync(join(folder, 'dryRun.7.json'), JSON.stringify(plan(7)));
  writeFileSync(join(folder, 'dryRun.9.json'), '{"pointers": [');
  writeFileSync(join(folder, '.friendCatalog.8.tmp'), '{');
  const store = openStore(dir);
  assert.equal(store.get('dryRun')?.counts.movies, 7);
  assert.equal(store.get('friendCatalog'), undefined);
  assert.deepEqual(snapshots(dir), ['dryRun.7.json']);
  store.put({ dryRun: plan(8) });
  store.close();
  assert.deepEqual(snapshots(dir), ['dryRun.10.json'], 'a new file counts on from the highest seen');
});

test('a big value an earlier version kept in the database moves to its file at open', (t) => {
  const dir = scratch(t);
  openStore(dir).close();
  rmSync(join(dir, 'snapshots'), { recursive: true });
  const db = new DatabaseSync(join(dir, 'mediapeer.db'));
  const put = db.prepare('INSERT INTO state (key, value) VALUES (?, ?)');
  put.run('friendCatalog', JSON.stringify(catalog('Sam')));
  put.run('dryRun', JSON.stringify(plan(4)));
  put.run('pairing', JSON.stringify({ state: 'unpaired' }));
  db.close();

  const store = openStore(dir);
  assert.equal(store.get('friendCatalog')?.server.name, 'Sam');
  assert.equal(store.get('dryRun')?.counts.movies, 4);
  assert.deepEqual(snapshots(dir), ['dryRun.2.json', 'friendCatalog.1.json']);
  store.close();
  const rows = new DatabaseSync(join(dir, 'mediapeer.db'));
  assert.deepEqual(rows.prepare('SELECT key FROM state ORDER BY key').all().map((r) => r.key), ['pairing']);
  rows.close();
  const later = openStore(dir);
  assert.equal(later.get('dryRun')?.counts.movies, 4, 'and stays there');
  later.close();
});

test('a value put again unchanged is not written again, and what get returns cannot be changed', async (t) => {
  const dir = scratch(t);
  const store = openStore(dir);
  t.after(() => store.close());
  store.put({ friendCatalog: catalog('Sam') });
  await settled(dir, ['friendCatalog.1.json']);
  store.put({ friendCatalog: catalog('Sam') });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(snapshots(dir), ['friendCatalog.1.json']);
  assert.throws(() => {
    (store.get('friendCatalog') as Catalog).movies.push({} as never);
  }, TypeError);
  assert.equal(existsSync(join(dir, 'snapshots', 'friendCatalog.2.json')), false);
});
