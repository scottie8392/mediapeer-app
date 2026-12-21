import type { Report } from './jobs.ts';
import { existsSync, rmdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { arrConfig, getBackFrom, handOver, savesOnArr, serverFor } from './arr.ts';
import type { ArrConfig } from './arr.ts';
import { reviewAsks, settleYes } from './asks.ts';
import type { GetBack } from './asks.ts';
import { applyCarries, takeCarries } from './carry.ts';
import { fillStep } from './fills.ts';
import { REMOVED_DAYS } from './domain.ts';
import type { Carry, Catalog, CarryOutcome, Friend, FriendId, HandoffOutcome, KeepOutcome, OffloadOutcome, Outcome, PointerOutcome, PointerPlan, ProtectOutcome, SaveRecord, SyncResult } from './domain.ts';
import type { Roots } from './folders.ts';
import { markChanged, rescan, writePointers } from './hookup.ts';
import type { PointerConfig } from './hookup.ts';
import { copyKind, deleteCopy, fileOf, keepReasons, NO_ANSWER, planKeep, sameFile, saveFolder } from './keeper.ts';
import type { FriendSays } from './keeper.ts';
import { careClient, readOnlyClient, factsIn, userDataClient } from './mediaserver.ts';
import type { Placed } from './mediaserver.ts';
import { fetchFriendCatalog, ForgotYou } from './peerClient.ts';
import { dryRun, itemKeys } from './plan.ts';
import { applyReleases, careOf, countedUsers, fingerprint, protect, readCare, readLastPlayed, readPlayed, readSignals, WATCHING_DAYS } from './protector.ts';
import type { Care, CareRead, Held } from './protector.ts';
import type { CareClient } from './mediaserver.ts';
import { insideRoot, removeLeftovers } from './pointers.ts';
import { trashTick } from './trashRun.ts';
import { upgradingTick } from './upgrading.ts';
import { ask1080Step } from './ask1080.ts';
import { betterCopies } from './quality.ts';
import { playingNow } from './playing.ts';
import type { Playing } from './playing.ts';
import { pointerPathOf, queueSaves, retryDelay } from './saver.ts';
import type { SaveConfig } from './saver.ts';
import { anyFriendSays, askingFriends, keyFor } from './sources.ts';
import type { Store } from './store.ts';

// The files a sync may look up for their size and quality (mediaserver.ts, Facts), in 40 calls: a big library's
// facts fill over its first syncs rather than hold the first one for minutes.
const FACT_LOOKUPS = 2_000;

// A sync's outcome before setup and pairing: a state, not a failure.
export const NOT_LINKED = 'Your media server is not linked yet.';
export const NOT_PAIRED = 'Not paired with a friend yet.';
const forgotYou = (name: string) => `${name}'s MediaPeer no longer knows yours: ${name} removed you or reinstalled. Remove ${name}, then connect again with a new code.`;

// A full sync reads every friend's whole catalog and judges every title by them. A quick run (the quick check of
// docs/screens.md) plans with the last catalogs and asks the friends' MediaPeers about only the titles
// whose copies may go, at the moment it needs the answer. Only a full sync is the last sync the page shows.
export type Run = 'full' | 'quick';

// The friends' word on these titles (sources.anyFriendSays): from the catalogs read this sync, or asked now.
type AskFriend = (keys: string[]) => Promise<FriendSays>;

// A friend's catalog as this sync plans with it: read now (fresh), or the last one read, while the friend does not
// answer or in a quick run. undefined while the friend's catalog has never been read.
type Reading = { friend: Friend; catalog: Catalog | undefined; fresh: boolean };

// roots: MediaPeer's folders as they are when the sync starts. Radarr and Sonarr, for saved copies and a yes to an Ask,
// are read from the store each sync, so one set up on the page counts from the next sync.
// report: where the sync is, for the page (jobs.ts).
export async function syncOnce(store: Store, playBase: string, { pointers, saves }: Roots = {}, run: Run = 'full', report?: Report): Promise<SyncResult> {
  const started = Date.now();
  report?.({ step: 'reading' });
  const at = new Date(started).toISOString();
  const arr = arrConfig(store.get('arr'), saves?.root);
  const setup = store.get('setup');
  const friends = store.get('friends');
  const [first] = friends;
  let ownCatalog = store.get('ownCatalog');
  // Before this sync reads them: the size of a title a friend no longer has is in their last catalog.
  const lastCatalogs = friends.flatMap((f) => store.friendCatalog(f.id) ?? []);
  // Each friend's answer this run: a friend that fails at any point of it is not asked again.
  const answers = new Map<FriendId, Outcome>(friends.map((f) => [f.id, { ok: true }]));
  const fail = (f: Friend, err: unknown) => answers.set(f.id, { ok: false, error: err instanceof ForgotYou ? forgotYou(f.name) : `${f.name}'s MediaPeer: ${(err as Error).message}` });
  const answered = (f: Friend) => answers.get(f.id)!.ok;
  const last = (f: Friend): Reading => ({ friend: f, catalog: store.friendCatalog(f.id), fresh: false });

  // Your catalog and every friend's are read at once: each is mostly waiting on a server.
  const friendReads = Promise.all(
    friends.map(async (f): Promise<Reading> => {
      if (run === 'quick') return last(f);
      try {
        return { friend: f, catalog: await fetchFriendCatalog(f), fresh: true };
      } catch (err) {
        fail(f, err);
        return last(f);
      }
    }),
  );
  const ownRead = (async (): Promise<{ own: Outcome; catalog?: Catalog; placed?: Placed }> => {
    if (setup.state !== 'linked') return { own: { ok: false, error: NOT_LINKED } };
    const { kind, url, serviceUser } = setup;
    try {
      const client = readOnlyClient({ kind, url, token: serviceUser.token, userId: serviceUser.id, serverKey: setup.apiKey });
      const roots = [pointers?.rootOnServer, saves?.rootOnServer].filter((r): r is string => r !== undefined);
      const read = await client.ownCatalog(pointers?.rootOnServer, roots, { known: factsIn(store.get('ownCatalog')), lookUpAtMost: FACT_LOOKUPS, lookUpIn: setup.sharedLibraryIds });
      return { own: { ok: true }, ...read };
    } catch (err) {
      return { own: { ok: false, error: (err as Error).message } };
    }
  })();

  const readings = await friendReads;
  // In a full run, each friend's titles by every key their server knows them by: as last read (latest), and of those
  // the ones read this sync (fresh).
  const latest = new Map(run === 'full' ? readings.flatMap((r) => (r.catalog ? [[r.friend.id, keysOf(r.catalog)] as const] : [])) : []);
  const fresh = new Map([...latest].filter(([id]) => readings.some((r) => r.fresh && r.friend.id === id)));
  const has = (keys: Map<FriendId, Set<string>>, f: Friend, key: string) => keys.get(f.id)?.has(keyFor(store.get('dryRun'), f.id, key));
  let ask: AskFriend = async () => NO_ANSWER;
  if (run === 'quick') ask = askingFriends(store, friends, answered, fail);
  else {
    const says: FriendSays = (key) => anyFriendSays(friends, (f) => has(fresh, f, key));
    ask = async () => says;
  }
  const read = await ownRead;
  const own = read.own;
  const placed = read.placed;
  if (read.catalog) ownCatalog = read.catalog;
  // The TRaSH minimum read again now and then, and a few titles searched for a better copy (trashRun.ts); whether
  // Radarr and Sonarr keep upgrading, once a day (upgrading.ts). A Radarr or Sonarr that does not answer never holds up
  // the sync.
  if (run === 'full') await trashTick(store).catch(() => undefined);
  if (run === 'full') await upgradingTick(store).catch(() => undefined);

  await breathe();
  // The copies already on their way out go only on the friend's yes this sync, and only when nothing keeps them now:
  // a title marked played then unmarked before the removal stays.
  const removing = store.saves.all().filter((r) => r.status.state === 'removing');
  const said = await ask(removing.map((r) => r.itemKey));
  const kept = removing.length > 0 && pointers && saves && placed ? await keptNow(store, pointers, saves, placed, removing) : undefined;
  // Never under a player (playing.ts): a title being played keeps its items as they are until the player stops.
  const busy = placed ? await playingNow(store, { pointers, saves }) : () => false;
  const going = (key: string) => said(key) === true && kept?.has(key) === false && !busy(key);
  const yours = ownCatalog && placed && saves ? ownForPlan(store, ownCatalog, placed, saves, going) : ownCatalog;
  await breathe();
  // A friend whose catalog was never read gives nothing yet, and takes nothing away: until every friend's catalog has
  // been read once, no pointer goes.
  const known = readings.flatMap((r) => (r.catalog ? [{ id: r.friend.id, catalog: r.catalog }] : []));
  // With no friend left, the plan is empty: every pointer goes. A MediaPeer never connected to anyone has no plan yet.
  const noneLeft = friends.length === 0 && store.get('dryRun') !== undefined;
  const plan = yours && (known.length > 0 || noneLeft) ? dryRun(yours, known, { playBase, recorded: store.pointers(), last: store.get('dryRun') }) : undefined;
  const unread = known.length < readings.length ? store.pointers().map((p) => p.relPath) : [];
  if (plan) store.put({ betterCopies: betterCopies(store.get('dryRun'), plan, store.get('betterCopies') ?? [], new Date()) });
  // One at a time: a catalog that changed takes a few hundred milliseconds to write to an Unraid share.
  for (const values of [{ ownCatalog }, { dryRun: plan }]) {
    await breathe();
    store.put(values);
  }
  // Only for the friends still connected: one removed while this sync read its catalog keeps none.
  const present = new Set(store.get('friends').map((f) => f.id));
  for (const r of readings) {
    if (!r.fresh || !present.has(r.friend.id)) continue;
    await breathe();
    store.putFriendCatalog(r.friend.id, r.catalog);
  }
  const result: SyncResult = { at, own, friends: {}, friend: { ok: false, error: NOT_PAIRED } };
  // Asks about titles no friend has need whole catalogs: a full sync's, with at least one friend read now, or none
  // left. A friend that did not answer counts with their last catalog, so nothing is asked while they may still
  // have it.
  if (run === 'full') {
    const friendHas = fresh.size > 0 || friends.length === 0 ? (key: string) => friends.some((f) => has(latest, f, key)) : undefined;
    result.asked = await askStep(store, friendHas, yours, lastCatalogs, getBackFrom(arr));
    pruneRemoved(store);
  }
  const carried = placed && yours ? await carryStep(store, pointers, plan?.pointers, yours, placed, busy) : undefined;
  if (carried?.outcome) result.carry = carried.outcome;
  const handoff = placed ? await handOverStep(store, saves, arr, placed, busy) : undefined;
  if (handoff) result.handoff = handoff;
  const playedPointers = store.pointers().filter((p) => busy(p.itemKey)).map((p) => p.relPath);
  const keep = new Set([...(carried?.keep ?? []), ...unread, ...playedPointers]);
  const written = await pointerStep(store, pointers, plan?.pointers, keep, report);
  if (written) result.pointers = written;
  const offload = placed && yours ? await offloadStep(store, pointers, saves, placed, going, yours) : undefined;
  if (offload) result.offload = offload;
  report?.({ step: 'checking' });
  const cared = await careStep(store, pointers, saves, placed, ask);
  if (cared.protect) result.protect = cared.protect;
  if (cared.keep) result.keep = cared.keep;
  // A title being watched that only friends' 4K copies have, with Save 4K copies off: asked of your Radarr or Sonarr in
  // 1080p (ask1080.ts), each sync, so a watch is acted on within a minute.
  await ask1080Step(store, arr).catch((err) => void console.error(`MediaPeer: 1080p ask: ${(err as Error).message}`));
  // After the protected titles are worked out again: the shows on Kept safe are the ones this sync found.
  if (run === 'full') {
    const fill = await fillStep(store, arr).catch((err) => void console.error(`MediaPeer: Fill with Sonarr: ${(err as Error).message}`));
    if (fill) result.fill = fill;
  }
  result.friends = Object.fromEntries(answers);
  if (first) result.friend = answers.get(first.id)!;
  result.tookMs = Date.now() - started;
  if (run === 'full') store.put({ lastSync: result });
  return result;
}

// Each long step of a sync over a big library (reading a catalog, planning, recording) holds the event loop for up to
// a few hundred milliseconds; between them, the page, the peer listener and /play get their turn.
const breathe = () => new Promise<void>((resolve) => setImmediate(resolve));

const under = (root: string, relPath: string) => `${root.replace(/\/+$/, '')}/${relPath}`;
const keysOf = (catalog: Catalog) => new Set([...catalog.movies, ...catalog.episodes].flatMap(itemKeys));

// The own catalog as this sync plans with it. A copy going back to streaming is not yours once its removal can go
// ahead (the friend said yes to the title this sync, nothing keeps it now, and its file is still the one MediaPeer wrote), so its pointer is
// written before the file goes; nor is an item the server still lists for a file in the save folder that is gone
// with no record left (removed, not yet scanned).
function ownForPlan(store: Store, own: Catalog, placed: Placed, saves: SaveConfig, going: (itemKey: string) => boolean): Catalog {
  const records = new Map(store.saves.all().map((r) => [r.relPath, r]));
  const folder = saveFolder(saves.root);
  const goes = (r: SaveRecord) => r.status.state === 'removing' && going(r.itemKey) && folder !== undefined && sameFile(fileOf(folder, r.relPath), r.status.bytes, r.status.mtimeMs);
  const base = under(saves.rootOnServer, '');
  const gone = new Set<string>();
  for (const [path, itemId] of placed) {
    if (!path.startsWith(base)) continue;
    const relPath = path.slice(base.length);
    const record = records.get(relPath);
    if (record ? goes(record) : !existsSync(join(saves.root, relPath))) gone.add(itemId);
  }
  if (gone.size === 0) return own;
  return { ...own, movies: own.movies.filter((m) => !gone.has(m.itemId)), episodes: own.episodes.filter((e) => !gone.has(e.itemId)) };
}

// Before the protected titles are worked out again: which of the last ones no friend has any more, with no copy of
// yours. Returns how many asks are open. A yes left half done by a stop is finished here.
async function askStep(store: Store, friendHas: ((key: string) => boolean) | undefined, own: Catalog | undefined, lastCatalogs: Catalog[], getBack: GetBack): Promise<number> {
  const sizes = new Map([...lastCatalogs].reverse().flatMap((c) => c.movies).flatMap((m) => (m.sizeBytes === undefined ? [] : itemKeys(m).map((k) => [k, m.sizeBytes!] as const))));
  const lastProtected = store.get('writeMode').state === 'writing' ? store.get('protectedTitles') : [];
  const changes = reviewAsks(store.asks.all(), lastProtected, friendHas, own, store.saves.all(), (key) => sizes.get(key), new Date());
  for (const key of changes.drop) store.asks.drop(key);
  for (const ask of changes.put) store.asks.put(ask);
  for (const ask of store.asks.all()) if (ask.state === 'yes') await settleYes(store, ask.itemKey, getBack);
  return store.asks.all().filter((a) => a.state === 'open').length;
}

// Copies kept for good go to Radarr or Sonarr, which move them into the user's own folders with their naming. Copies
// kept while hearted or until watched stay in MediaPeer's folder, so removing one never touches a file of theirs. A
// copy goes once the server has scanned it in, so the heart and position from its pointer are on it by then (carryStep
// runs first); just before the file moves they are kept again, for the item it becomes. A failed hand-over is tried
// again later, with the saver's back-off; one whose title already has a file there is left where it is. One a player is
// playing waits until it stops.
async function handOverStep(store: Store, saves: SaveConfig | undefined, arr: ArrConfig | undefined, placed: Placed, busy: Playing): Promise<HandoffOutcome | undefined> {
  const setup = store.get('setup');
  if (!saves || !arr || !store.get('saveSettings').handoff || setup.state !== 'linked' || !setup.apiKey) return undefined;
  const conn = { kind: setup.kind, url: setup.url, token: setup.apiKey };
  const now = Date.now();
  const folder = (path: string) => path.replace(/\/+$/, '');
  const itemOf = (r: SaveRecord) => placed.get(`${folder(saves.rootOnServer)}/${r.relPath}`);
  const due = store.saves.all().filter((r): r is SaveRecord & { status: { state: 'saved' } } => {
    const s = r.status;
    if (s.state !== 'saved' || copyKind(r) !== 'forever' || !serverFor(arr, r.itemKey) || s.handoff?.state === 'kept' || !itemOf(r) || busy(r.itemKey)) return false;
    return !(s.handoff?.state === 'failed' && Date.parse(s.handoff.retryAt) > now) && existsSync(join(saves.root, r.relPath));
  });
  if (due.length === 0) return undefined;
  const outcome: HandoffOutcome = { handed: 0, kept: 0, failed: 0 };
  for (const record of due) {
    const status = record.status;
    const keep = async () => {
      for (const carry of await takeCarries(userDataClient(conn, []), [{ itemKey: record.itemKey, itemId: itemOf(record)! }], new Date())) store.carries.put(carry);
    };
    try {
      const result = await handOver(arr, record.itemKey, `${folder(savesOnArr(arr, record.itemKey))}/${record.relPath}`, keep);
      if (result.state === 'kept') {
        store.saves.put({ ...record, status: { ...status, handoff: { state: 'kept', why: result.why } } });
        outcome.kept++;
      } else {
        const { bytes, savedAt } = status;
        store.saves.put({ ...record, status: { state: 'handed-over', bytes, savedAt, handedAt: new Date().toISOString(), arr: result.arr, path: result.path } });
        markChanged(store, record.relPath);
        removeEmptyFolders(saves.root, dirname(record.relPath));
        outcome.handed++;
      }
    } catch (err) {
      const attempts = (status.handoff?.state === 'failed' ? status.handoff.attempts : 0) + 1;
      const handoff = { state: 'failed' as const, error: (err as Error).message, attempts, retryAt: new Date(Date.now() + retryDelay(attempts)).toISOString() };
      store.saves.put({ ...record, status: { ...status, handoff } });
      outcome.failed++;
    }
  }
  return outcome;
}

// The title's folders a moved copy leaves empty, up to (not including) Movies or TV. A folder with anything in it stays.
function removeEmptyFolders(root: string, relDir: string): void {
  for (let dir = relDir; dir.includes('/'); dir = dirname(dir)) {
    try {
      rmdirSync(join(root, dir));
    } catch {
      return;
    }
  }
}

// Copies due to go back to streaming (planKeep marked them removing). One goes only when the friend said yes to the
// title this sync and nothing keeps it now (goes), the title stays in the library without it (its pointer is written, or you have another copy),
// and every user's data on it is kept for the item that holds the title next. Then a last look finds the very file
// MediaPeer wrote, and it is deleted, and its library scanned. A copy that cannot go yet waits for a sync that can.
async function offloadStep(store: Store, pointers: PointerConfig | undefined, saves: SaveConfig | undefined, placed: Placed, goes: (itemKey: string) => boolean, own: Catalog): Promise<OffloadOutcome | undefined> {
  const going = store.saves.all().filter((r) => r.status.state === 'removing');
  if (!saves || going.length === 0) return undefined;
  const outcome: OffloadOutcome = { removed: 0, waiting: going.length };
  const setup = store.get('setup');
  const base = saveFolder(saves.root);
  if (!pointers || !base || setup.state !== 'linked' || !setup.apiKey) return outcome;
  const users = userDataClient({ kind: setup.kind, url: setup.url, token: setup.apiKey }, []);
  const pointed = new Set(store.pointers().map((p) => p.itemKey));
  // The title is still in the library once the copy goes: its pointer is written, or you have another file of it.
  const shown = (key: string, copyId: string) => pointed.has(key) || [...own.movies, ...own.episodes].some((t) => t.itemId !== copyId && itemKeys(t).includes(key));
  for (const record of going) {
    const copyId = placed.get(under(saves.rootOnServer, record.relPath));
    if (!copyId || !goes(record.itemKey) || !shown(record.itemKey, copyId)) continue;
    try {
      for (const carry of await takeCarries(users, [{ itemKey: record.itemKey, itemId: copyId }], new Date(), true)) store.carries.put(carry);
      // From the last look to the delete nothing is awaited, so a Save on the page in between always wins.
      const latest = store.saves.get(record.itemKey);
      if (latest?.status.state !== 'removing' || copyKind(latest) === 'forever') continue;
      const { bytes, savedAt, mtimeMs } = latest.status;
      const deleted = deleteCopy(base, latest.relPath, bytes, mtimeMs);
      outcome.waiting--;
      if (deleted === 'not-ours') {
        store.saves.put({ ...latest, keptBecause: 'file-changed', status: { state: 'saved', bytes, savedAt, mtimeMs } });
        continue;
      }
      recordRemoved(store, latest);
      store.saves.drop(latest.itemKey);
      markChanged(store, latest.relPath);
      outcome.removed++;
      const holds = (folder: string) => store.saves.all().some((r) => r.relPath.startsWith(`${folder}/`));
      await removeLeftovers(base, insideRoot(base, latest.relPath), holds);
    } catch (err) {
      // The users' data could not be read, or the file not deleted: it waits, and the next sync tries again.
      console.error(`MediaPeer: ${record.relPath} stays for now: ${(err as Error).message}`);
    }
  }
  if (outcome.removed > 0) await rescan(store, pointers).catch(() => undefined);
  return outcome;
}

// A copy gone back to streaming, with what let it go, for Kept safe's Recently removed (docs/screens.md).
// One an earlier version marked removing has no reason recorded, and no row.
function recordRemoved(store: Store, record: SaveRecord): void {
  if (record.status.state !== 'removing' || !record.status.why) return;
  store.removed.put({ itemKey: record.itemKey, relPath: record.relPath, why: record.status.why, removedAt: new Date().toISOString() });
}

// Recently removed holds REMOVED_DAYS: each full sync lets older rows go.
function pruneRemoved(store: Store, now = Date.now()): void {
  for (const r of store.removed.all()) if (now - Date.parse(r.removedAt) > REMOVED_DAYS * 86_400_000) store.removed.drop(r.itemKey);
}

// After the pointers: what the counted users do with each title MediaPeer has (pointers and copies), read once. Which
// pointers to copy, as Settings counts it, and what each copy made is still kept for. A title whose users' data is
// still on its way from one item to another (a pending carry) is not judged. The read it acted on is kept for the
// quick check to compare with.
async function careStep(store: Store, pointers: PointerConfig | undefined, saves: SaveConfig | undefined, placed: Placed | undefined, ask: AskFriend): Promise<{ protect?: ProtectOutcome; keep?: KeepOutcome }> {
  if (store.get('writeMode').state !== 'writing' || !pointers) return {};
  const setup = store.get('setup');
  if (setup.state !== 'linked' || !setup.apiKey) {
    return { protect: { ok: false, error: 'Link your media server with an admin login first. MediaPeer reads hearts and watching with its own API key.' } };
  }
  try {
    const settings = store.get('protectSettings');
    const recorded = store.pointers();
    const copies = saves ? store.saves.all().filter((r) => r.status.state === 'saved' || r.status.state === 'removing') : [];
    // A copy's pointer counts as its item too while the server still lists it: Emby folds the two into one in a
    // user's view, so a heart on the copy can show up on the pointer's path.
    const held: Held[] = [...recorded.map((p) => ({ itemKey: p.itemKey, path: under(pointers.rootOnServer, p.relPath) })), ...copies.flatMap((r) => heldOf(pointers, saves!, r))];
    const client = careClient({ kind: setup.kind, url: setup.url, token: setup.apiKey });
    const read = await readCare(client, await countedUsers(client, settings, setup.serviceUser.id));
    const judged = judgedSince(copies.filter((r) => copyKind(r) !== 'forever'));
    const released = applyReleases(held.length > 0 ? await judge(client, read, held, placed, judged) : new Map(), store.releases.all());
    for (const key of released.lapsed) store.releases.drop(key);
    const care = released.care;
    const settling = store.carries.all();
    const titles = protect(recorded, new Map([...care].filter(([key]) => !settling.some((c) => c.itemKey === key))), settings);
    store.put({ protectedTitles: titles, playedEpisodes: [...care].flatMap(([key, c]) => (c.played && key.startsWith('episode:') ? [key] : [])) });
    const keep = saves && placed ? await keepStep(store, saves, care, settling, placed, ask) : undefined;
    // A removal finished just before MediaPeer stopped is forgotten here: the server scans its folder now.
    await rescan(store, pointers).catch(() => undefined);
    // The read the quick check compares with is the part acted on. A title whose users' data is on its way was not
    // judged: its items are left out, so the next quick check runs again while someone hearts, watches or plays them.
    const unjudged = new Set(held.filter((h) => settling.some((c) => c.itemKey === h.itemKey)).map((h) => h.path));
    store.put({ careSeen: fingerprint(read, unjudged) });
    return { protect: { ok: true, protected: titles.length, ...queueSaves(store, saves, titles) }, ...(keep && { keep }) };
  } catch (err) {
    return { protect: { ok: false, error: (err as Error).message } };
  }
}

// What the counted users do now with each title held (careOf). Played, and when last played, are read only for the
// items in question: the copies judged (whose watching may have ended) and the episodes only a show's watching would
// copy. A judged title nobody played for WATCHING_DAYS is stale; one no counted user ever played counts from when
// its copy was saved (judged: item key to that time).
async function judge(client: CareClient, read: CareRead, held: Held[], placed: Placed | undefined, judged: Map<string, string>): Promise<Map<string, Care>> {
  const now = new Date();
  const users = read.map((u) => u.userId);
  const signals = await readSignals(client, read, now);
  const first = careOf(held, signals);
  const asked = held.flatMap((h) => {
    const c = first.get(h.itemKey)!;
    const itemId = placed?.get(h.path);
    return itemId && (judged.has(h.itemKey) || (c.seriesWatched && !c.inProgress)) ? [{ itemKey: h.itemKey, itemId }] : [];
  });
  const playedIds = await readPlayed(client, users, asked.map((a) => a.itemId));
  const care = careOf(held, signals, new Set(asked.filter((a) => playedIds.has(a.itemId)).map((a) => a.itemKey)));
  const judgedItems = asked.filter((a) => judged.has(a.itemKey));
  const last = await readLastPlayed(client, users, judgedItems.map((a) => a.itemId));
  const since = now.getTime() - WATCHING_DAYS * 86_400_000;
  const recent = new Set(judgedItems.filter((a) => Date.parse(last.get(a.itemId) ?? judged.get(a.itemKey)!) >= since).map((a) => a.itemKey));
  for (const key of new Set(judgedItems.map((a) => a.itemKey))) if (!recent.has(key)) care.set(key, { ...care.get(key)!, stale: true });
  return care;
}

// Of the copies on their way out, the ones something keeps now (keepReasons), read just before the removal: a
// title marked played and then unmarked, or hearted again, stays. undefined when it cannot be read: nothing goes.
async function keptNow(store: Store, pointers: PointerConfig, saves: SaveConfig, placed: Placed, removing: SaveRecord[]): Promise<Set<string> | undefined> {
  const setup = store.get('setup');
  if (setup.state !== 'linked' || !setup.apiKey) return undefined;
  try {
    const client = careClient({ kind: setup.kind, url: setup.url, token: setup.apiKey });
    const read = await readCare(client, await countedUsers(client, store.get('protectSettings'), setup.serviceUser.id));
    const held = removing.flatMap((r) => heldOf(pointers, saves, r));
    const { care } = applyReleases(await judge(client, read, held, placed, judgedSince(removing)), store.releases.all());
    return new Set(removing.filter((r) => keepReasons(care.get(r.itemKey)!, r.reasons).length > 0).map((r) => r.itemKey));
  } catch (err) {
    console.error(`MediaPeer: copies on their way out stay for now: ${(err as Error).message}`);
    return undefined;
  }
}

const judgedSince = (records: SaveRecord[]) => new Map(records.map((r) => [r.itemKey, 'savedAt' in r.status ? r.status.savedAt : new Date().toISOString()]));

// A copy's items on the server: the copy, and its pointer's path (Emby folds the two into one in a user's view, so
// a heart on the copy can show up there).
export const heldOf = (pointers: PointerConfig, saves: SaveConfig, r: SaveRecord): Held[] => [
  { itemKey: r.itemKey, path: under(saves.rootOnServer, r.relPath) },
  { itemKey: r.itemKey, path: under(pointers.rootOnServer, pointerPathOf(r.relPath)) },
];

// What each copy made is kept for now (planKeep). A copy is judged only once the server lists it and no user's data
// is on its way onto it from another item (its pointer, just gone). The friend is asked only about the copies nothing
// keeps any more. Reports only when a copy is due to go or is now kept for good.
async function keepStep(store: Store, saves: SaveConfig, care: Map<string, Care>, settling: Carry[], placed: Placed, ask: AskFriend): Promise<KeepOutcome | undefined> {
  const base = saveFolder(saves.root);
  if (!base) return undefined;
  const input = {
    records: store.saves.all(),
    care: (r: SaveRecord) => {
      const copyId = placed.get(under(saves.rootOnServer, r.relPath));
      return copyId && !settling.some((c) => c.itemKey === r.itemKey && c.fromItemId !== copyId) ? care.get(r.itemKey) : undefined;
    },
    file: (r: SaveRecord) => fileOf(base, r.relPath),
  };
  const asked: string[] = [];
  planKeep({ ...input, friend: (key) => void asked.push(key) });
  const plan = planKeep({ ...input, friend: asked.length > 0 ? await ask(asked) : NO_ANSWER });
  for (const record of [...plan.update, ...plan.forever, ...plan.remove]) store.saves.put(record);
  for (const record of plan.forget) {
    recordRemoved(store, record);
    store.saves.drop(record.itemKey);
    markChanged(store, record.relPath);
  }
  return plan.remove.length + plan.forever.length > 0 ? { removing: plan.remove.length, forever: plan.forever.length } : undefined;
}

function wantedPlans(store: Store, plans: PointerPlan[]): PointerPlan[] {
  const writeMode = store.get('writeMode');
  const only = writeMode.state === 'writing' && writeMode.onlyKeys && new Set(writeMode.onlyKeys);
  return only ? plans.filter((p) => only.has(p.itemKey)) : plans;
}

async function pointerStep(store: Store, pointers: PointerConfig | undefined, plans: PointerPlan[] | undefined, keep?: Set<string>, report?: Report): Promise<PointerOutcome | undefined> {
  const writeMode = store.get('writeMode');
  if (writeMode.state !== 'writing') return undefined;
  if (!pointers) return { ok: false, error: "Writing is on, but MediaPeer has no folder your media server can see, so your friend's titles are not updated." };
  if (!plans) return undefined;
  return writePointers(store, pointers, writeMode, wantedPlans(store, plans), keep, report);
}

// Before a pointer goes because you have the title now, each user's heart and position on it are kept and written onto
// the item you have (Jellyfin 12.4 drops them with the pointer). Kept carries wait for an item that is not scanned in
// yet. A pointer whose data could not be read stays until the next sync, and so does one a player is playing: its data is
// taken once the player stops, with what the player recorded at the end.
async function carryStep(store: Store, pointers: PointerConfig | undefined, plans: PointerPlan[] | undefined, own: Catalog, placed: Placed, busy: Playing): Promise<{ outcome?: CarryOutcome; keep?: Set<string> }> {
  const setup = store.get('setup');
  if (store.get('writeMode').state !== 'writing' || !pointers || !plans || setup.state !== 'linked' || !setup.apiKey) return {};
  const conn = { kind: setup.kind, url: setup.url, token: setup.apiKey };
  const now = new Date();
  const owned = new Set([...own.movies, ...own.episodes].flatMap(itemKeys));
  const wanted = new Set(wantedPlans(store, plans).map((p) => p.relPath));
  const base = pointers.rootOnServer.replace(/\/+$/, '');
  const going = store.pointers().flatMap((p) => {
    const itemId = !wanted.has(p.relPath) && owned.has(p.itemKey) ? placed.get(`${base}/${p.relPath}`) : undefined;
    return itemId && !busy(p.itemKey) ? [{ itemKey: p.itemKey, itemId, relPath: p.relPath }] : [];
  });
  let taken = 0;
  try {
    for (const carry of await takeCarries(userDataClient(conn, []), going, now)) {
      store.carries.put(carry);
      taken++;
    }
  } catch (err) {
    return { outcome: { ok: false, error: `Hearts and watch positions not read: ${(err as Error).message}` }, keep: new Set(going.map((g) => g.relPath)) };
  }
  const pointerItems = store.pointers().flatMap((p) => {
    const itemId = placed.get(`${base}/${p.relPath}`);
    return itemId ? [{ itemKey: p.itemKey, itemId }] : [];
  });
  try {
    return { outcome: { ok: true, taken, ...(await applyCarries(store, (targets) => userDataClient(conn, targets), own, now, pointerItems)) } };
  } catch (err) {
    return { outcome: { ok: false, error: `Hearts and watch positions not written yet: ${(err as Error).message}` } };
  }
}
