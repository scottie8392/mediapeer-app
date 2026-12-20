// A store left by 0.5.0-beta.15, made by that version's own Fix it (test/fixtures/beta15-trash.json,
// scripts/beta15-fixture.ts): Undo after the upgrade puts back every score and setting beta 15 wrote, BR-DISK
// included, and takes away the formats it made.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { openStore } from '../../src/store.ts';
import { applyTrash, checkTrash, moveTrash, pinTrash, removeAllTrash, undoTrash } from '../../src/trashRun.ts';
import { shownOf } from '../../src/trashMatch.ts';
import { startFakeArr } from '../fakes/arr.ts';
import type { FakeArr } from '../fakes/arr.ts';

const B15 = JSON.parse(readFileSync(new URL('../fixtures/beta15-trash.json', import.meta.url), 'utf8'));
const dirs: string[] = [];
const fakes: FakeArr[] = [];
after(async () => {
  await Promise.all(fakes.map((f) => f.close()));
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

// Radarr and Sonarr as beta 15's Fix it left them, and the store it left, with the apps connected at url (undefined:
// connected where they are).
async function upgraded(connect: { radarr?: string; sonarr?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-b15-'));
  dirs.push(dir);
  const radarr = await startFakeArr('radarr', join(dir, 'r'), {}, {}, B15.after.radarr);
  const sonarr = await startFakeArr('sonarr', join(dir, 's'), {}, {}, B15.after.sonarr);
  fakes.push(radarr, sonarr);
  const store = openStore(join(dir, 'data'));
  store.put({ trash: structuredClone(B15.trash) });
  store.put({ arr: { radarr: { url: connect.radarr ?? radarr.url, key: radarr.key }, sonarr: { url: connect.sonarr ?? sonarr.url, key: sonarr.key } } });
  return { store, radarr, sonarr, dir };
}

test('3: Undo everything after the upgrade puts back all beta 15 wrote, BR-DISK 0 → -10000 included, and its formats go', async () => {
  const { store, radarr, sonarr } = await upgraded();
  await removeAllTrash(store);
  assert.deepEqual({ profiles: radarr.profiles, formats: radarr.formats }, B15.before.radarr, 'Radarr as it was before beta 15, byte for byte');
  assert.deepEqual({ profiles: sonarr.profiles, formats: sonarr.formats }, B15.before.sonarr, "Sonarr as it was, beta 15's formats taken away");
  assert.deepEqual(store.get('trash').changes, {});
  assert.deepEqual(store.get('trash').made, {});
});

test("3: a value the member changed after beta 15 stays theirs; the rest of beta 15's changes go", async () => {
  const { store, radarr } = await upgraded();
  const hd = radarr.profiles.find((p: any) => p.name === 'HD-1080p');
  hd.formatItems.find((i: any) => i.name === 'BR-DISK').score = -500;
  const classic = radarr.profiles.find((p: any) => p.name === 'Classic Films');
  classic.upgradeAllowed = false;
  await undoTrash(store, 'radarr', hd.id, () => undefined);
  await undoTrash(store, 'radarr', classic.id, () => undefined);
  const was = (name: string) => B15.before.radarr.profiles.find((p: any) => p.name === name);
  const now = (name: string) => radarr.profiles.find((p: any) => p.name === name);
  assert.deepEqual(now('HD-1080p'), { ...was('HD-1080p'), formatItems: was('HD-1080p').formatItems.map((i: any) => (i.name === 'BR-DISK' ? { ...i, score: -500 } : i)) });
  assert.deepEqual(now('Classic Films'), was('Classic Films'), 'upgrades were off before: off now as the member set it, the cutoff score and LQ put back');
});

test("14/R2: records from an upgrade with Radarr not connected are never taken for a Radarr connected later on their own: the member's press moves them, only when it matches every snapshot", async () => {
  const { store, radarr, sonarr, dir } = await upgraded();
  const arr = store.get('arr');
  // The upgrade happened with nothing connected: the records' server is not known.
  store.put({ arr: {} });
  await removeAllTrash(store).catch(() => undefined);
  assert.deepEqual([...new Set(Object.values(store.get('trash').changes).map((c) => c.url))], ['']);
  // Another Radarr connected: its profiles are not the ones MediaPeer changed. Nothing is undone or written there.
  const other = await startFakeArr('radarr', join(dir, 'other'), {}, {}, { profiles: B15.before.radarr.profiles.map((p: any) => ({ ...p, name: `Other ${p.name}` })), formats: B15.before.radarr.formats });
  fakes.push(other);
  store.put({ arr: { radarr: { url: other.url, key: other.key } } });
  await assert.rejects(removeAllTrash(store), /MediaPeer can't tell whether the Radarr at .* is the one it changed before version 0\.5\.0-beta\.16, so it won't undo or delete anything there\./);
  assert.deepEqual(other.writes(), []);
  await assert.rejects(moveTrash(store, 'radarr', () => undefined), /^Error: MediaPeer can't tell that this is the same Radarr: the profile HD-1080p MediaPeer changed isn't on this Radarr \(profile 4 is Other HD-1080p here\)\. MediaPeer changed nothing\.$/);
  assert.deepEqual(other.writes(), []);
  // The Radarr and Sonarr MediaPeer changed, connected again: matching is not enough on its own; the records wait
  // for the member's press.
  store.put({ arr });
  await checkTrash(store);
  assert.deepEqual([...new Set(Object.values(store.get('trash').changes).map((c) => c.url))], ['']);
  await assert.rejects(removeAllTrash(store), /MediaPeer can't tell whether the Radarr/);
  assert.deepEqual([...radarr.writes(), ...sonarr.writes()], []);
  // A custom format there that the snapshots don't list: not provably the same.
  radarr.formats.push({ id: 900, name: 'Mine', specifications: [] });
  await assert.rejects(moveTrash(store, 'radarr', () => undefined), /this Radarr has a custom format \(Mine\) the Radarr MediaPeer changed didn't have/);
  radarr.formats.pop();
  await moveTrash(store, 'radarr', () => undefined);
  await moveTrash(store, 'sonarr', () => undefined);
  assert.deepEqual([...radarr.writes(), ...sonarr.writes()], [], 'moving the records writes nothing');
  await removeAllTrash(store);
  assert.deepEqual({ profiles: radarr.profiles, formats: radarr.formats }, B15.before.radarr);
  assert.deepEqual({ profiles: sonarr.profiles, formats: sonarr.formats }, B15.before.sonarr);
});

test('R2: a store from before 0.5.0-beta.16 is pinned to the servers connected at the upgrade; an address changed later is not followed', async () => {
  const { store, radarr } = await upgraded();
  pinTrash(store);
  store.put({ arr: { ...store.get('arr'), radarr: { url: 'http://127.0.0.1:9/', key: radarr.key } } });
  const urls = Object.entries(store.get('trash').changes).filter(([k]) => k.startsWith('radarr:')).map(([, c]) => c.url);
  assert.deepEqual([...new Set(urls)], [radarr.url]);
});

test('6: the same Radarr at a new address: records move only when its profiles and formats are the ones MediaPeer last read there', async () => {
  const { store, radarr } = await upgraded();
  await checkTrash(store);
  // The same Radarr, moved: its data as it is now, at another address.
  const moved = await startFakeArr('radarr', join(dirs.at(-1)!, 'moved'), {}, {}, { profiles: radarr.profiles, formats: radarr.formats });
  fakes.push(moved);
  const arr = store.get('arr');
  store.put({ arr: { ...arr, radarr: { url: moved.url, key: moved.key } } });
  await assert.rejects(removeAllTrash(store), /Radarr is now connected at .*, but MediaPeer changed the one at/);
  assert.deepEqual(moved.writes(), []);
  // A profile renamed there since: not provably the same; nothing moves.
  const renamed = moved.profiles[0].name;
  moved.profiles[0].name = 'Renamed';
  await assert.rejects(moveTrash(store, 'radarr', () => undefined), /^Error: MediaPeer can't tell that this is the same Radarr: its profiles differ \(HD-1080p, id 4, is on one Radarr only\)\. MediaPeer changed nothing\.$/);
  assert.ok(Object.values(store.get('trash').changes).filter((c) => c.name !== 'WEB-1080p' && c.name !== 'Anime').every((c) => c.url === radarr.url));
  moved.profiles[0].name = renamed;
  await moveTrash(store, 'radarr', () => undefined);
  assert.deepEqual(moved.writes(), [], 'moving the records writes nothing');
  await removeAllTrash(store);
  assert.deepEqual({ profiles: moved.profiles, formats: moved.formats }, B15.before.radarr);
});

test("R1: a score the member set before beta 15 (BR-DISK at -500) is never taken as beta 15's, nor a cutoff beta 15 didn't need to raise; Undo leaves both", async () => {
  const { store, radarr } = await upgraded();
  const classic = radarr.profiles.find((p: any) => p.name === 'Classic Films');
  // The member scored BR-DISK -500 before beta 15 (in the snapshot), and -10000 after it.
  classic.formatItems.find((i: any) => i.name === 'BR-DISK').score = -10000;
  const hd = radarr.profiles.find((p: any) => p.name === 'HD-1080p');
  // HD-1080p's cutoff (1950) was above x265's -1000: beta 15 left it. The member set it to -999 since.
  hd.cutoffFormatScore = -999;
  await checkTrash(store);
  const changes = store.get('trash').changes;
  assert.ok(!changes[`radarr:${classic.id}`]!.scores.some((x) => x.name === 'BR-DISK'), 'BR-DISK -500 → -10000 is the member’s, not beta 15’s');
  assert.equal(changes[`radarr:${hd.id}`]!.cutoffFormatScore, undefined);
  await removeAllTrash(store);
  assert.equal(classic.formatItems.find((i: any) => i.name === 'BR-DISK').score, -10000, 'the member’s score stays');
  assert.equal(radarr.profiles.find((p: any) => p.name === 'HD-1080p').cutoffFormatScore, -999, 'the member’s cutoff stays');
});

test('S10: a beta 15 record with nothing of beta 15 left in it is dropped: no empty "Changed by MediaPeer" row', async () => {
  const { store, radarr } = await upgraded();
  const any = radarr.profiles.find((p: any) => p.name === 'Takes Anything');
  // Beta 15 set 3D 0 → -10000 and the minimum -10000 → -9999 there; the member changed both since.
  any.formatItems.find((i: any) => i.name === '3D').score = -5000;
  any.minFormatScore = -10000;
  await checkTrash(store);
  assert.equal(store.get('trash').changes[`radarr:${any.id}`], undefined);
  assert.ok(Object.keys(store.get('trash').changes).length > 0, 'the other records stay');
});

test("R2: Fix it on a Radarr whose beta 15 records' server isn't known writes nothing there, and says to press \"This is the same Radarr\" first", async () => {
  const { store, radarr } = await upgraded();
  const arr = store.get('arr');
  store.put({ arr: {} });
  await removeAllTrash(store).catch(() => undefined);
  store.put({ arr });
  radarr.profiles.find((p: any) => p.name === 'HD-1080p').formatItems.find((i: any) => i.name === 'LQ').score = 0;
  const check = await checkTrash(store);
  assert.ok(check.gaps.some((g) => g.which === 'radarr'));
  await assert.rejects(applyTrash(store, shownOf(check), () => undefined), /Radarr: MediaPeer changed nothing there: MediaPeer can't tell whether this Radarr is the one it changed before version 0\.5\.0-beta\.16, so it changed nothing there\. If it is, press "This is the same Radarr at a new address" on the Quality tab first\./);
  assert.deepEqual(radarr.writes(), []);
});
