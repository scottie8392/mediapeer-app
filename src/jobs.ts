// Long work the page starts and follows (docs/reference.md, "Long work and its progress"): adding the friend's titles,
// moving them to other libraries, taking them out, a sync asked for, and removing a friend. One of each kind runs at a time: asking again
// while one runs joins it, so pressing a button twice never runs the work twice. A job started with a press (`as`)
// joins only the same press: a different one is a job of its own, which its work runs after the other (the TRaSH
// lane, trashRun.ts), and the view follows it. GET /api/view carries the latest job
// of each kind, so a page reloaded mid-way shows where the work is.

export type JobKind = 'add' | 'move' | 'unhook' | 'sync' | 'remove' | 'group' | 'pair' | 'trash';

// waiting: behind other work. folders: adding MediaPeer's folders to libraries, or taking them out. reading: the two
// catalogs. writing, removing: pointers, done of total. scanning: asking the media server to look at its libraries.
// checking: reading what people hearted and are watching.
// For a group (groupRun.ts): rules, setting up the group's network; offering, asking the friends connected by code;
// network, moving into the group's network; reaching, finding the other members there. For a pairing (pair):
// reaching, the friend's MediaPeer, done tries so far. For the TRaSH minimum (trash): checking, reading the profiles;
// reading, counting the files a block would replace; formats, making TRaSH's formats; blocking, profiles changed;
// undoing, profiles put back; searching, asking each app to search for better copies.
export type JobStep = 'waiting' | 'folders' | 'reading' | 'writing' | 'removing' | 'scanning' | 'checking' | 'rules' | 'offering' | 'network' | 'reaching' | 'formats' | 'blocking' | 'undoing' | 'searching';
// which: the app a step of the TRaSH work is at.
export type Progress = { step: JobStep; done?: number; total?: number; which?: 'radarr' | 'sonarr' };
export type Report = (progress: Progress) => void;

// elapsedMs: how long it has run, as of the read, so the page counts the seconds on without trusting its own clock.
// link: a pairing that failed on the way to the friend, the step that failed (link.ts), for the page's fix.
// press: which press started it (as). writes: the apps a TRaSH job changes settings in (Fix it, Undo); none for a
// check, which only reads.
export type Job = { id: number; kind: JobKind; state: 'running' | 'done' | 'failed'; startedAt: string; endedAt?: string; elapsedMs?: number; progress: Progress; error?: string; link?: unknown; press?: string; writes?: ('radarr' | 'sonarr')[] };

export type Jobs = {
  // The job of this kind under way, joined, or a new one running work. result settles when the job ends. as: which
  // press this is; a job under way for another press is not joined.
  start<T>(kind: JobKind, work: (report: Report) => Promise<T>, as?: string, writes?: Job['writes']): { job: Job; result: Promise<T> };
  // Per kind, the job working now (the first running, when presses wait their turn), else the last one.
  latest(): Partial<Record<JobKind, Job>>;
  // The jobs that ended lately, every kind, oldest first: a press that ran behind another hides neither's failure.
  ended(): Job[];
};

// How many ended jobs of each kind are kept for ended().
const KEEP_ENDED = 5;

export function startJobs(now = () => new Date()): Jobs {
  type Entry = { job: Job; result: Promise<unknown>; as?: string };
  const jobs = new Map<JobKind, Entry[]>();
  let ids = 0;
  const view = (job: Job, at: number): Job => ({ ...job, elapsedMs: (job.endedAt ? Date.parse(job.endedAt) : at) - Date.parse(job.startedAt), progress: { ...job.progress } });
  return {
    start<T>(kind: JobKind, work: (report: Report) => Promise<T>, as?: string, writes?: Job['writes']) {
      const all = jobs.get(kind) ?? [];
      const running = all.find((e) => e.job.state === 'running' && e.as === as);
      if (running) return running as { job: Job; result: Promise<T> };
      const job: Job = { id: ++ids, kind, state: 'running', startedAt: now().toISOString(), progress: { step: 'waiting' }, ...(as && { press: as }), ...(writes && { writes }) };
      const report: Report = (progress) => {
        if (job.state === 'running') job.progress = progress;
      };
      const result = Promise.resolve()
        .then(() => work(report))
        .then(
          (value) => {
            Object.assign(job, { state: 'done', endedAt: now().toISOString() });
            return value;
          },
          (err: unknown) => {
            const link = (err as { link?: unknown }).link;
            Object.assign(job, { state: 'failed', endedAt: now().toISOString(), error: (err as Error).message, ...(link !== undefined && { link }) });
            throw err;
          },
        );
      // A job the caller did not wait for still ends: its error is in the job.
      result.catch(() => undefined);
      const ended = all.filter((e) => e.job.state !== 'running').slice(-KEEP_ENDED);
      jobs.set(kind, [...all.filter((e) => e.job.state === 'running' || ended.includes(e)), { job, result, as }]);
      return { job, result };
    },
    latest: () => {
      const at = now().getTime();
      return Object.fromEntries([...jobs].map(([kind, all]) => [kind, view((all.find((e) => e.job.state === 'running') ?? all.at(-1)!).job, at)]));
    },
    ended: () => {
      const at = now().getTime();
      return [...jobs.values()].flatMap((all) => all.filter((e) => e.job.state !== 'running').map((e) => view(e.job, at))).sort((a, b) => a.id - b.id);
    },
  };
}
