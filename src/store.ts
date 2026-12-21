import { NO_TRASH } from './trashMatch.ts';
import type { TrashState } from './trashMatch.ts';
import type { BetterCopy } from './quality.ts';
import type { Upgrading } from './upgrading.ts';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { open, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { ArrSettings } from './arr.ts';
import type { Access, Login, Session } from './auth.ts';
import type { PointerChange } from './pointers.ts';
import type { Group } from './group.ts';
import type { GroupLogin, GroupOffer } from './groupRun.ts';
import type { Ask, Asked1080, Carry, Catalog, DryRun, Fill, FolderCheck, Friend, FriendId, Invite, PointerRecord, ProtectedTitle, ProtectSettings, Release, Removed, SaveRecord, SaveSettings, ScanDue, Setup, SyncResult, WriteMode } from './domain.ts';

export type State = {
  setup: Setup;
  // In the order they were connected: the order of preference. Each one's catalog is a snapshot of its own
  // (friendCatalog).
  friends: Friend[];
  // Codes made and not used yet.
  invites: Invite[];
  ownCatalog?: Catalog;
  dryRun?: DryRun;
  lastSync?: SyncResult;
  // What decided copies at the last read a sync acted on (protector.fingerprint): the quick check compares with it.
  careSeen?: string;
  writeMode: WriteMode;
  folders: FolderCheck;
  scanDue: ScanDue;
  protectSettings: ProtectSettings;
  saveSettings: SaveSettings;
  protectedTitles: ProtectedTitle[];
  // The episodes of shows being watched that a counted user had played at the last care read (sync.ts judge), by item
  // key: watching keeps no copy of them, and Kept safe says why.
  playedEpisodes?: string[];
  login: Login | null;
  sessions: Session[];
  access: Access;
  arr: ArrSettings;
  // The group this MediaPeer is in (group.ts), or null; the codes it made for the group and not used yet; the invites
  // friends connected by code offered it; and, on a group admin's MediaPeer only, the group's account login.
  group: Group | null;
  groupInvites: Invite[];
  groupOffers: GroupOffer[];
  groupLogin: GroupLogin | null;
  // The titles whose copy got better at a sync lately (quality.ts, betterCopies), for Home's Better copy now.
  betterCopies?: BetterCopy[];
  // Whether this member's Radarr and Sonarr keep upgrading, as last read (upgrading.ts); sent to the group with the
  // catalog.
  upgrading?: Upgrading;
  // The titles being watched that only friends' 4K copies have, asked of your Radarr or Sonarr in 1080p (domain.ts).
  asked1080?: Asked1080[];
  // The rows "sharedAnyway" and "belowBar" of 0.5.0-beta.14 to beta.17's quality bar, which hid reduced copies, are
  // left as they are and never read: going back to one of those versions finds the owner's choices there.
  // The TRaSH minimum in Radarr and Sonarr (trashMatch.ts): the last check, and what MediaPeer changed, to put back.
  trash: TrashState;
  // The host the admin page was first opened at by someone logged in (adminApp.ts): the play base's default.
  playHost?: string;
};

const DEFAULTS: Partial<State> = {
  setup: { state: 'needs-server' },
  friends: [],
  invites: [],
  writeMode: { state: 'dry-run' },
  folders: { state: 'unchecked' },
  scanDue: {},
  protectSettings: { hearted: true, watching: true },
  saveSettings: { enabled: false, mode: 'save', limitBytes: 250e9, freeFloor: 0.15, handoff: true, fillGaps: false, save4k: false },
  protectedTitles: [],
  login: null,
  sessions: [],
  access: { tailscaleOnly: false },
  arr: {},
  group: null,
  groupInvites: [],
  groupOffers: [],
  groupLogin: null,
  trash: NO_TRASH,
};

// Records kept one per title, by item key.
export type Records<T extends { itemKey: string }> = {
  all(): T[];
  get(itemKey: string): T | undefined;
  put(record: T): void;
  drop(itemKey: string): void;
};

const SETTINGS: (keyof State)[] = ['protectSettings', 'saveSettings', 'access'];
// The big values: each a file of its own (snapshots), kept parsed in memory. So is each friend's catalog, as
// "friend_<id>".
const BIG: (keyof State)[] = ['ownCatalog', 'dryRun'];
const friendKey = (id: FriendId) => `friend_${id}`;
const isBig = (key: string) => BIG.includes(key as keyof State) || key.startsWith('friend_');

// The one friend of 0.5.0-beta.8 and earlier. Its row is read only by the move-over below, and written as a mirror of
// the first friend each time the friends change, so going back to beta 8 finds that friend (docs/several-friends.md,
// "Going back to beta 8"); with no friend, it is unpaired. Its catalog was the snapshot "friendCatalog".
type Peer = { name: string; url: string; outboundToken: string; inboundTokenHash: string };
type Pairing = { state: 'unpaired' } | { state: 'code-issued'; secretHash: string; expiresAt: string } | { state: 'paired'; peer: Peer };
const PAIRING = 'pairing';
const LEGACY_CATALOG = 'friendCatalog';

function mirrorOf(friends: Friend[]): Pairing {
  const first = friends[0];
  if (!first) return { state: 'unpaired' };
  const { name, url, outboundToken, inboundTokenHash } = first;
  return { state: 'paired', peer: { name, url, outboundToken, inboundTokenHash } };
}

// The id the move-over gives beta 8's friend: made from its address and token, so a move-over cut short by a stop
// and run again makes the same friend, and finds its catalog where the first run put it.
const movedId = (peer: Peer) => createHash('sha256').update(`${peer.url}\n${peer.inboundTokenHash}`).digest('hex').slice(0, 8) as FriendId;

function frozen<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) frozen(inner);
  }
  return value;
}
// The state row that holds the pointer journal; not a key of State, so put never touches it.
const JOURNAL = 'pointerJournal';

export type Store = {
  get<K extends keyof State>(key: K): State[K];
  put(values: Partial<State>): void;
  // A friend's catalog as their MediaPeer sent it at the last sync that reached them; undefined clears it.
  friendCatalog(id: FriendId): Catalog | undefined;
  putFriendCatalog(id: FriendId, catalog: Catalog | undefined): void;
  // The pointer records, and the journal of a batch of changes not recorded yet (pointers.ts, PointerLog).
  pointers(): PointerRecord[];
  pointerJournal(): PointerChange[];
  changePointers(changes: PointerChange[], journal: PointerChange[]): void;
  saves: Records<SaveRecord>;
  carries: Records<Carry>;
  asks: Records<Ask>;
  releases: Records<Release>;
  removed: Records<Removed>;
  fills: Records<Fill>;
  // Every value the store holds, each table's rows with their JSON read: what the feedback details are scrubbed of.
  contents(): unknown[];
  close(): void;
};

// Each friend's latest catalog, in the friends' order; a friend whose catalog was never read has none.
export const friendCatalogs = (store: Pick<Store, 'get' | 'friendCatalog'>): Catalog[] => store.get('friends').flatMap((f) => store.friendCatalog(f.id) ?? []);

function records<T extends { itemKey: string }>(db: DatabaseSync, table: string): Records<T> {
  db.exec(`CREATE TABLE IF NOT EXISTS ${table} (itemKey TEXT PRIMARY KEY, record TEXT NOT NULL) STRICT`);
  const all = db.prepare(`SELECT record FROM ${table} ORDER BY itemKey`);
  const one = db.prepare(`SELECT record FROM ${table} WHERE itemKey = ?`);
  const upsert = db.prepare(`INSERT INTO ${table} (itemKey, record) VALUES (?, ?) ON CONFLICT (itemKey) DO UPDATE SET record = excluded.record`);
  const remove = db.prepare(`DELETE FROM ${table} WHERE itemKey = ?`);
  return {
    all: () => all.all().map((row) => JSON.parse(String(row.record)) as T),
    get: (itemKey) => {
      const row = one.get(itemKey);
      return row ? (JSON.parse(String(row.record)) as T) : undefined;
    },
    put: (record) => void upsert.run(record.itemKey, JSON.stringify(record)),
    drop: (itemKey) => void remove.run(itemKey),
  };
}

// The catalogs and the plan are megabytes each, and only what the two servers said at the last sync. Each is a file of
// its own in <data>/snapshots, not a database row: replacing a 10 MB row on an Unraid share takes about 2 s, and all
// that time MediaPeer could answer nothing. A file is written in the background: to a temporary name, flushed, then
// renamed to "<key>.<n>.json", n counting up, so the newest write wins whatever order two writes land in. On open,
// the highest n that reads is the value, and the rest are deleted.
type Snapshot = { json: string; value: unknown };

function snapshots(dir: string) {
  const folder = join(dir, 'snapshots');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const files = new Map<string, number[]>();
  let next = 1;
  for (const name of readdirSync(folder)) {
    const match = /^(\w+)\.(\d+)\.json$/.exec(name);
    if (!match) {
      if (name.endsWith('.tmp')) rmSync(join(folder, name), { force: true });
      continue;
    }
    const n = Number(match[2]);
    next = Math.max(next, n + 1);
    files.set(match[1]!, [...(files.get(match[1]!) ?? []), n]);
  }
  const fileOf = (key: string, n: number) => join(folder, `${key}.${n}.json`);
  const written = new Map<string, number>();
  const loaded = new Map<string, Snapshot>();
  for (const [key, ns] of files) {
    for (const n of ns.sort((a, b) => b - a)) {
      if (!loaded.has(key)) {
        try {
          const json = readFileSync(fileOf(key, n), 'utf8');
          loaded.set(key, { json, value: frozen(JSON.parse(json)) });
          written.set(key, n);
          continue;
        } catch {
          // Cut short by a crash or a full disk: an older one, or none, is the value.
        }
      }
      rmSync(fileOf(key, n), { force: true });
    }
  }

  // A write that lands after a newer one deletes itself; a newer one deletes the older.
  const settle = (key: string, n: number) => {
    const before = written.get(key) ?? 0;
    if (before > n) return fileOf(key, n);
    written.set(key, n);
    return before > 0 && before !== n ? fileOf(key, before) : undefined;
  };
  const pending = new Map<string, { json: string; n: number }>();
  // The one write under way: close writes it again, as it does what is still waiting.
  let writing: { key: string; json: string; n: number } | undefined;
  let chain = Promise.resolve();
  let closed = false;
  async function writeOne(key: string): Promise<void> {
    const job = pending.get(key);
    if (!job || closed) return;
    pending.delete(key);
    writing = { key, ...job };
    const temp = join(folder, `.${key}.${job.n}.tmp`);
    try {
      const handle = await open(temp, 'w', 0o600);
      try {
        await handle.writeFile(job.json);
        await handle.sync();
      } finally {
        await handle.close();
      }
      if (closed) return void (await rm(temp, { force: true }));
      await rename(temp, fileOf(key, job.n));
      if (closed) return;
      const old = settle(key, job.n);
      if (old) await rm(old, { force: true });
    } catch (err) {
      if (!closed) console.error(`MediaPeer could not save its ${key}: ${(err as Error).message}`);
    } finally {
      if (!closed) writing = undefined;
    }
  }
  // Under its own temporary name: a write under way may still be writing to its own.
  function writeNow(key: string, json: string, n = next++): void {
    const temp = join(folder, `.${key}.${n}.now.tmp`);
    const fd = openSync(temp, 'w', 0o600);
    try {
      writeSync(fd, json);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, fileOf(key, n));
    const old = settle(key, n);
    if (old) rmSync(old, { force: true });
  }
  return {
    loaded,
    has: (key: string) => written.has(key),
    // Written in the background, one file at a time; a value put again before its turn is written once.
    save(key: string, json: string): void {
      pending.set(key, { json, n: next++ });
      chain = chain.then(() => writeOne(key));
    },
    writeNow,
    // At open only: the file of one key becomes another's, as it is.
    rename(from: string, to: string): void {
      const n = written.get(from)!;
      renameSync(fileOf(from, n), fileOf(to, n));
      written.delete(from);
      written.set(to, n);
      loaded.set(to, loaded.get(from)!);
      loaded.delete(from);
    },
    // The file goes now. Its number counts on, so a write of this key already under way deletes its file when it
    // lands (settle).
    drop(key: string): void {
      pending.delete(key);
      const n = written.get(key);
      if (n !== undefined) rmSync(fileOf(key, n), { force: true });
      written.set(key, next++);
      loaded.delete(key);
    },
    // What is still waiting is written before the store closes, so a restart starts from it.
    close(): void {
      if (writing && !pending.has(writing.key)) writeNow(writing.key, writing.json, writing.n);
      for (const [key, job] of pending) writeNow(key, job.json, job.n);
      pending.clear();
      closed = true;
    },
  };
}

export function openStore(dir: string): Store {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, 'mediapeer.db');
  closeSync(openSync(file, 'a', 0o600));
  chmodSync(file, 0o600);
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT');
  const select = db.prepare('SELECT value FROM state WHERE key = ?');
  const upsert = db.prepare('INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value');
  db.exec(
    'CREATE TABLE IF NOT EXISTS pointers (relPath TEXT PRIMARY KEY, itemKey TEXT NOT NULL, playUrl TEXT NOT NULL, mtime TEXT NOT NULL, writtenAt TEXT NOT NULL) STRICT',
  );
  const allPointers = db.prepare('SELECT relPath, itemKey, playUrl, mtime, writtenAt FROM pointers ORDER BY relPath');
  const savePointer = db.prepare(
    'INSERT INTO pointers (relPath, itemKey, playUrl, mtime, writtenAt) VALUES (:relPath, :itemKey, :playUrl, :mtime, :writtenAt) ' +
      'ON CONFLICT (relPath) DO UPDATE SET itemKey = excluded.itemKey, playUrl = excluded.playUrl, mtime = excluded.mtime, writtenAt = excluded.writtenAt',
  );
  const dropPointer = db.prepare('DELETE FROM pointers WHERE relPath = ?');
  const dropState = db.prepare('DELETE FROM state WHERE key = ?');
  const transaction = (work: () => void) => {
    db.exec('BEGIN');
    try {
      work();
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  };

  // From 0.5.0-beta.8 the big values are files. One left in a row by an earlier version is moved to its file at open,
  // before MediaPeer answers anything.
  const big = snapshots(dir);
  const moving = [...BIG, LEGACY_CATALOG].filter((key) => select.get(key) !== undefined);
  for (const key of moving) {
    if (big.has(key)) continue;
    const json = String(select.get(key)!.value);
    big.writeNow(key, json);
    big.loaded.set(key, { json, value: frozen(JSON.parse(json)) });
  }
  if (moving.length > 0) transaction(() => moving.forEach((key) => dropState.run(key)));

  // The move-over from one friend to several (docs/several-friends.md, "Upgrading from 0.5.0-beta.8"), before
  // MediaPeer answers anything: beta 8's friend becomes the first friend, with the same name, address and tokens, and
  // its catalog that friend's, the same file. Its code becomes an invite. It runs again when beta 8, gone back to with
  // no friend left, connected with one.
  const rowOf = (key: string): unknown => {
    const row = select.get(key);
    return row ? JSON.parse(String(row.value)) : undefined;
  };
  const legacy = rowOf(PAIRING) as Pairing | undefined;
  let friends = rowOf('friends') as Friend[] | undefined;
  if (friends === undefined || (friends.length === 0 && legacy?.state === 'paired')) {
    friends = legacy?.state === 'paired' ? [{ id: movedId(legacy.peer), ...legacy.peer, pairedAt: new Date().toISOString() }] : [];
    const invites = [...((rowOf('invites') as Invite[] | undefined) ?? []), ...(legacy?.state === 'code-issued' ? [{ secretHash: legacy.secretHash, expiresAt: legacy.expiresAt }] : [])];
    const first = friends[0];
    if (first && big.loaded.has(LEGACY_CATALOG) && !big.loaded.has(friendKey(first.id))) big.rename(LEGACY_CATALOG, friendKey(first.id));
    const moved = { friends, invites, [PAIRING]: mirrorOf(friends) };
    transaction(() => Object.entries(moved).forEach(([key, value]) => upsert.run(key, JSON.stringify(value))));
  }
  if (big.loaded.has(LEGACY_CATALOG)) big.drop(LEGACY_CATALOG);
  // The catalog of a friend removed just before a stop.
  const ids = new Set(friends.map((f) => friendKey(f.id)));
  for (const key of [...big.loaded.keys()]) if (key.startsWith('friend_') && !ids.has(key)) big.drop(key);

  // Each value is read from the disk once, then served from memory: on an Unraid share each read costs a trip
  // through it, and the page asks for about ten values every few seconds. The big ones are kept parsed and frozen.
  // A value is written only when its JSON changed, so a sync that changed nothing writes nothing.
  // Only this process opens the store (serve.ts), so what is held is what is on disk.
  const held = new Map<string, { json: string | undefined; value?: unknown }>(big.loaded);
  // A last sync and a plan from beta 8 know only its one friend: its answer is the first friend's, and so is each
  // title. They are read so, and stay as they are on disk until the next sync replaces them.
  const first = friends[0];
  const lastSync = rowOf('lastSync') as (Omit<SyncResult, 'friends'> & { friends?: SyncResult['friends'] }) | undefined;
  if (lastSync && !lastSync.friends) held.set('lastSync', { json: JSON.stringify(lastSync), value: { ...lastSync, friends: first ? { [first.id]: lastSync.friend } : {} } });
  const plan = held.get('dryRun');
  const beta8Plan = plan?.value as DryRun | undefined;
  if (plan && beta8Plan?.pointers.some((p) => !p.sources)) {
    const pointers = beta8Plan.pointers.map((p) => ({ ...p, sources: p.sources ?? (first ? [{ friend: first.id, key: p.itemKey }] : []) }));
    held.set('dryRun', { json: plan.json, value: frozen({ ...beta8Plan, pointers }) });
  }
  const putBig = (key: string, value: unknown) => {
    const json = JSON.stringify(value);
    if (held.get(key)?.json === json) return;
    held.set(key, { json, value: frozen(value) });
    big.save(key, json);
  };
  // The pointer records, by path, read once; changePointers keeps them in step with the table.
  let pointerMap: Map<string, PointerRecord> | undefined;
  let pointerList: PointerRecord[] | undefined;
  const recordsByPath = () =>
    (pointerMap ??= new Map(allPointers.all().map((row) => [String(row.relPath), Object.freeze({ ...row }) as PointerRecord])));

  return {
    // A setting added in a later version takes its default until it is set.
    get<K extends keyof State>(key: K): State[K] {
      let entry = held.get(key);
      if (!entry) held.set(key, (entry = { json: isBig(key) ? undefined : (select.get(key)?.value as string | undefined) }));
      if (entry.json === undefined) return DEFAULTS[key] as State[K];
      if (entry.value !== undefined) return entry.value as State[K];
      const value = JSON.parse(entry.json);
      return (SETTINGS.includes(key) ? { ...(DEFAULTS[key] as object), ...value } : value) as State[K];
    },
    // A big value put is kept as it was given, frozen: its caller reads it on, and must not change it. The friends
    // are mirrored into beta 8's pairing row in the same step.
    put(values) {
      const entries: [string, unknown][] = Object.entries(values);
      if (values.friends) entries.push([PAIRING, mirrorOf(values.friends)]);
      const changed = entries.flatMap(([key, value]) => {
        if (value === undefined || isBig(key)) return [];
        const json = JSON.stringify(value);
        return held.get(key)?.json === json ? [] : [{ key, json }];
      });
      transaction(() => {
        for (const { key, json } of changed) upsert.run(key, json);
      });
      for (const { key, json } of changed) held.set(key, { json });
      for (const [key, value] of entries) if (value !== undefined && isBig(key)) putBig(key, value);
    },
    friendCatalog: (id) => held.get(friendKey(id))?.value as Catalog | undefined,
    putFriendCatalog(id, catalog) {
      const key = friendKey(id);
      if (catalog) return putBig(key, catalog);
      if (!held.has(key)) return;
      held.delete(key);
      big.drop(key);
    },
    pointers: () => (pointerList ??= [...recordsByPath().values()].sort((a, b) => (a.relPath < b.relPath ? -1 : 1))).slice(),
    pointerJournal: () => {
      const row = select.get(JOURNAL);
      return row ? (JSON.parse(String(row.value)) as PointerChange[]) : [];
    },
    changePointers(changes, journal) {
      transaction(() => {
        for (const { relPath, record } of changes) {
          if (record) savePointer.run(record);
          else dropPointer.run(relPath);
        }
        if (journal.length > 0) upsert.run(JOURNAL, JSON.stringify(journal));
        else dropState.run(JOURNAL);
      });
      if (!pointerMap || changes.length === 0) return;
      for (const { relPath, record } of changes) {
        if (record) pointerMap.set(relPath, Object.freeze({ ...record }));
        else pointerMap.delete(relPath);
      }
      pointerList = undefined;
    },
    saves: records<SaveRecord>(db, 'saves'),
    carries: records<Carry>(db, 'carries'),
    asks: records<Ask>(db, 'asks'),
    releases: records<Release>(db, 'releases'),
    removed: records<Removed>(db, 'removed'),
    fills: records<Fill>(db, 'fills'),
    contents: () => {
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => String(row.name));
      const read = (v: unknown) => {
        if (typeof v !== 'string' || !/^[[{"]/.test(v)) return v;
        try {
          return JSON.parse(v);
        } catch {
          return v;
        }
      };
      // The state table's keys are field names, such as "access"; its values are what it holds. The big values are
      // files (snapshots).
      const rows = tables.flatMap((table) => db.prepare(`SELECT * FROM "${table}"`).all().map((row) => (table === 'state' ? read(row.value) : Object.values(row).map(read))));
      return [...rows, ...[...held].flatMap(([key, entry]) => (isBig(key) && entry.value !== undefined ? [entry.value] : []))];
    },
    close: () => {
      big.close();
      db.close();
    },
  };
}
