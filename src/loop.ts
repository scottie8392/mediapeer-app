import type { SyncResult } from './domain.ts';
import type { Roots } from './folders.ts';
import { markChanged } from './hookup.ts';
import type { PointerConfig } from './hookup.ts';
import type { Progress, Report } from './jobs.ts';
import { copyKind } from './keeper.ts';
import { careClient } from './mediaserver.ts';
import { playingNow } from './playing.ts';
import { countedUsers, fingerprint, readCare } from './protector.ts';
import { startSaver } from './saver.ts';
import type { Disk, Saver, SaverReport } from './saver.ts';
import type { Store } from './store.ts';
import { syncOnce } from './sync.ts';

// The sync loop: a full sync every interval and when asked, the quick check between them, and the lane both run in.

// quickMs: time between quick checks (docs/screens.md); 0 or none: no quick check. roots: MediaPeer's
// folders as they are now (folders.ts), read at each sync; none: no folders.
// beforeSync: runs in the lane before each full sync, as passing the group's log on (groupRun.ts) does.
export type LoopOptions = { beforeSync?: (report: Report) => Promise<void>; playBase: () => string; intervalMs: number; quickMs?: number; statfs?: (path: string) => Disk; handoverMs?: number; roots?: () => Roots };

const HANDOVER_MS = 120_000;
const HANDOVER_WINDOW_MS = 30 * 60_000;

// A landed copy's pointer goes at the first sync after the server has scanned the copy in. That scan starts in the
// sync the copy asks for, after its catalog read, so the pointer would stay beside the copy until the next interval.
function awaitingHandover(store: Store, now: number): boolean {
  const pointerKeys = new Set(store.pointers().map((p) => p.itemKey));
  return store.saves.all().some((r) => (r.status.state === 'saved' || r.status.state === 'handed-over') && now - Date.parse(r.status.savedAt) < HANDOVER_WINDOW_MS && pointerKeys.has(r.itemKey));
}

// Users' data taken from an item that went, still waiting for the item that holds the title now to be scanned in.
const carryWaiting = (store: Store, now: number) => store.carries.all().some((c) => now - Date.parse(c.takenAt) < HANDOVER_WINDOW_MS);

const KEEP_MS = 1_000;

// When the next sync should run before the interval: at once when this one marked copies to go or kept them for good
// (the next one puts their pointers back and removes them, or hands them over); two minutes on while a landed copy
// waits for its pointer to go, or users' data waits for its item; or when a failed hand-over is due again (hand-over
// runs only inside a sync). undefined: the interval is enough.
function nextWake(store: Store, now: number, handoverMs: number): number | undefined {
  if (store.get('lastSync')?.keep) return KEEP_MS;
  const retries = store.saves.all().flatMap((r) => (r.status.state === 'saved' && copyKind(r) === 'forever' && r.status.handoff?.state === 'failed' ? [Date.parse(r.status.handoff.retryAt) - now] : []));
  const waits = [...(awaitingHandover(store, now) || carryWaiting(store, now) ? [handoverMs] : []), ...retries.filter((ms) => ms > 0)];
  return waits.length > 0 ? Math.min(...waits) : undefined;
}

// The quick check (docs/screens.md): whether what decides a copy changed on the own server since the read the
// last sync acted on. Reads only the own server's hearts, part-watched items and latest plays; writes nothing.
export async function careChanged(store: Store, pointers: PointerConfig | undefined): Promise<boolean> {
  const setup = store.get('setup');
  if (store.get('writeMode').state !== 'writing' || !pointers || setup.state !== 'linked' || !setup.apiKey || store.get('friends').length === 0) return false;
  const client = careClient({ kind: setup.kind, url: setup.url, token: setup.apiKey });
  const read = await readCare(client, await countedUsers(client, store.get('protectSettings'), setup.serviceUser.id));
  return fingerprint(read) !== store.get('careSeen');
}

// quickCheck: one quick check now, in the lane; undefined when it found nothing changed. force: a quick run whatever
// changed, as after Stream instead. kickSaver: wakes the saver, which starts the first time saved copies have a
// folder and copies outside the lane, so syncs never wait on a copy.
// syncNow's report hears where the sync it waits on is; progress is where the full sync under way is, if one is.
// copies: what the saver is doing, from its memory.
export type SyncLoop = {
  syncNow(report?: Report): Promise<SyncResult>;
  progress(): Progress | undefined;
  copies(): SaverReport;
  quickCheck(force?: boolean): Promise<SyncResult | undefined>;
  serial<T>(work: () => Promise<T>): Promise<T>;
  kickSaver(): void;
  stop(): Promise<void>;
};

export function startSyncLoop(store: Store, opts: LoopOptions): SyncLoop {
  const roots = opts.roots ?? ((): Roots => ({}));
  type Run = { result: Promise<SyncResult>; started: boolean; progress: Progress; listeners: Set<Report> };
  let running: Run | undefined;
  let saver: Saver | undefined;
  let wake: NodeJS.Timeout | undefined;
  let stopped = false;
  let lane: Promise<unknown> = Promise.resolve();
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = lane.then(work);
    lane = next.catch(() => undefined);
    return next;
  };
  const join = (report?: Report): Promise<SyncResult> => {
    if (running) {
      if (report) {
        running.listeners.add(report);
        report(running.progress);
      }
      return running.result;
    }
    if (stopped) return Promise.reject(new Error('MediaPeer is stopping.'));
    const run = { started: false, progress: { step: 'waiting' }, listeners: new Set(report ? [report] : []) } as Run;
    const tell: Report = (progress) => {
      run.progress = progress;
      for (const listener of run.listeners) listener(progress);
    };
    run.result = serial(async () => {
      run.started = true;
      await opts.beforeSync?.(tell).catch((err) => console.error(`MediaPeer: group: ${(err as Error).message}`));
      return syncOnce(store, opts.playBase(), roots(), 'full', tell);
    }).finally(() => {
      if (running === run) running = undefined;
      kickSaver();
      clearTimeout(wake);
      const ms = stopped ? undefined : nextWake(store, Date.now(), opts.handoverMs ?? HANDOVER_MS);
      if (ms !== undefined) wake = setTimeout(() => void join().catch(() => undefined), ms).unref();
    });
    running = run;
    return run.result;
  };
  // A sync that starts after this call, so it sees what just changed (a pairing, a setting, a landed copy): one still
  // waiting in the lane is joined; one under way is let finish and the next one started. Calls made meanwhile share it.
  // Meanwhile the one under way reports its own steps, so a wait behind it shows what it is doing.
  const syncNow = async (report?: Report): Promise<SyncResult> => {
    const under = running?.started ? running : undefined;
    if (under) {
      if (report) {
        under.listeners.add(report);
        report(under.progress);
      }
      await under.result.catch(() => undefined);
      if (report) under.listeners.delete(report);
    }
    return join(report);
  };
  // Quick checks queue in the same lane as syncs, so one never runs beside a sync. One waiting already is joined. A
  // sync waiting in the lane does all a quick run would, so none is queued behind it. force: a quick run marked copies
  // to go, and the next one removes them whether or not anything else changed.
  let quick: Promise<SyncResult | undefined> | undefined;
  let forceNext = false;
  let quickWake: NodeJS.Timeout | undefined;
  const quickCheck = (force = false): Promise<SyncResult | undefined> => {
    if (quick) {
      forceNext ||= force;
      return quick;
    }
    if (stopped || (running && !running.started)) return Promise.resolve(undefined);
    const run = serial(async () => (force || (await careChanged(store, roots().pointers)) ? syncOnce(store, opts.playBase(), roots(), 'quick') : undefined));
    quick = run;
    void run
      .then((result) => {
        if (!result) return;
        kickSaver();
        if (result.keep && !stopped) quickWake = setTimeout(() => void quickCheck(true).catch(() => undefined), KEEP_MS).unref();
      })
      .catch((err) => console.error(`MediaPeer: quick check: ${(err as Error).message}`))
      .finally(() => {
        quick = undefined;
        if (forceNext && !stopped) {
          forceNext = false;
          void quickCheck(true).catch(() => undefined);
        }
      });
    return run;
  };
  // scanDue belongs to the lane: a landed copy is marked between syncs, never during a scan that would then clear it.
  const saved = (relPath: string) => void serial(async () => markChanged(store, relPath)).then(() => syncNow().catch(() => undefined));
  // The save folder as MediaPeer sees it never changes while MediaPeer runs, so the saver keeps the one it started with.
  function kickSaver(): void {
    if (saver) return saver.kick();
    const saves = roots().saves;
    if (saves && !stopped) saver = startSaver(store, saves, { saved, statfs: opts.statfs, playing: async (itemKey) => (await playingNow(store, roots()))(itemKey) });
  }
  kickSaver();
  const timer = setInterval(() => join().catch(() => undefined), opts.intervalMs);
  timer.unref();
  const quickTimer = opts.quickMs ? setInterval(() => void quickCheck().catch(() => undefined), opts.quickMs).unref() : undefined;
  return {
    syncNow,
    progress: () => (running?.started ? { ...running.progress } : undefined),
    copies: () => saver?.report() ?? { landed: [] },
    quickCheck,
    serial,
    kickSaver,
    // Lets the work in the lane finish (a sync under way, a landed copy being marked), so the store can close after.
    async stop() {
      stopped = true;
      clearInterval(timer);
      clearInterval(quickTimer);
      clearTimeout(wake);
      clearTimeout(quickWake);
      await saver?.stop();
      for (let last; last !== lane; ) await (last = lane);
    },
  };
}
