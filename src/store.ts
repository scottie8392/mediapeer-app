import { DatabaseSync } from 'node:sqlite';
import { chmodSync, closeSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import type { ArrSettings } from './arr.ts';
import type { Access, Login, Session } from './auth.ts';
import type { Ask, Carry, Catalog, DryRun, FolderCheck, Pairing, PointerRecord, ProtectedTitle, ProtectSettings, Release, SaveRecord, SaveSettings, ScanDue, Setup, SyncResult, WriteMode } from './domain.ts';

export type State = {
  setup: Setup;
  pairing: Pairing;
  ownCatalog?: Catalog;
  friendCatalog?: Catalog;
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
  login: Login | null;
  sessions: Session[];
  access: Access;
  arr: ArrSettings;
  // The host the admin page was first opened at by someone logged in (adminApp.ts): the play base's default.
  playHost?: string;
};

const DEFAULTS: Partial<State> = {
  setup: { state: 'needs-server' },
  pairing: { state: 'unpaired' },
  writeMode: { state: 'dry-run' },
  folders: { state: 'unchecked' },
  scanDue: {},
  protectSettings: { hearted: true, watching: true },
  saveSettings: { enabled: false, mode: 'save', limitBytes: 250e9, freeFloor: 0.15, handoff: true },
  protectedTitles: [],
  login: null,
  sessions: [],
  access: { tailscaleOnly: false },
  arr: {},
};

// Records kept one per title, by item key.
export type Records<T extends { itemKey: string }> = {
  all(): T[];
  get(itemKey: string): T | undefined;
  put(record: T): void;
  drop(itemKey: string): void;
};

const SETTINGS: (keyof State)[] = ['protectSettings', 'saveSettings', 'access'];

export type Store = {
  get<K extends keyof State>(key: K): State[K];
  put(values: Partial<State>): void;
  pointers(): PointerRecord[];
  pointer(relPath: string): PointerRecord | undefined;
  holdsPointer(folder: string, except: string): boolean;
  recordPointer(record: PointerRecord): void;
  forgetPointer(relPath: string): void;
  saves: Records<SaveRecord>;
  carries: Records<Carry>;
  asks: Records<Ask>;
  releases: Records<Release>;
  // Every value the store holds, each table's rows with their JSON read: what the feedback details are scrubbed of.
  contents(): unknown[];
  close(): void;
};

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
  const onePointer = db.prepare('SELECT relPath, itemKey, playUrl, mtime, writtenAt FROM pointers WHERE relPath = ?');
  const savePointer = db.prepare(
    'INSERT INTO pointers (relPath, itemKey, playUrl, mtime, writtenAt) VALUES (:relPath, :itemKey, :playUrl, :mtime, :writtenAt) ' +
      'ON CONFLICT (relPath) DO UPDATE SET itemKey = excluded.itemKey, playUrl = excluded.playUrl, mtime = excluded.mtime, writtenAt = excluded.writtenAt',
  );
  const dropPointer = db.prepare('DELETE FROM pointers WHERE relPath = ?');
  const pointerInside = db.prepare('SELECT 1 FROM pointers WHERE relPath > ? AND relPath < ? AND relPath <> ? LIMIT 1');

  return {
    // A setting added in a later version takes its default until it is set.
    get<K extends keyof State>(key: K): State[K] {
      const row = select.get(key);
      if (!row) return DEFAULTS[key] as State[K];
      const value = JSON.parse(String(row.value));
      return (SETTINGS.includes(key) ? { ...(DEFAULTS[key] as object), ...value } : value) as State[K];
    },
    put(values) {
      db.exec('BEGIN');
      try {
        for (const [key, value] of Object.entries(values)) if (value !== undefined) upsert.run(key, JSON.stringify(value));
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
    pointers: () => allPointers.all().map((row) => ({ ...row }) as PointerRecord),
    pointer: (relPath) => {
      const row = onePointer.get(relPath);
      return row ? ({ ...row } as PointerRecord) : undefined;
    },
    holdsPointer: (folder, except) => pointerInside.get(`${folder}/`, `${folder}0`, except) !== undefined,
    recordPointer: (record) => void savePointer.run(record),
    forgetPointer: (relPath) => void dropPointer.run(relPath),
    saves: records<SaveRecord>(db, 'saves'),
    carries: records<Carry>(db, 'carries'),
    asks: records<Ask>(db, 'asks'),
    releases: records<Release>(db, 'releases'),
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
      // The state table's keys are field names, such as "access"; its values are what it holds.
      return tables.flatMap((table) => db.prepare(`SELECT * FROM "${table}"`).all().map((row) => (table === 'state' ? read(row.value) : Object.values(row).map(read))));
    },
    close: () => db.close(),
  };
}
