// Long work the page starts and follows (docs/reference.md, "Long work and its progress"): adding the friend's titles,
// moving them to other libraries, taking them out, a sync asked for, and removing a friend. One of each kind runs at a time: asking again
// while one runs joins it, so pressing a button twice never runs the work twice. GET /api/view carries the latest job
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
export type Progress = { step: JobStep; done?: number; total?: number };
export type Report = (progress: Progress) => void;

// elapsedMs: how long it has run, as of the read, so the page counts the seconds on without trusting its own clock.
// link: a pairing that failed on the way to the friend, the step that failed (link.ts), for the page's fix.
export type Job = { id: number; kind: JobKind; state: 'running' | 'done' | 'failed'; startedAt: string; endedAt?: string; elapsedMs?: number; progress: Progress; error?: string; link?: unknown };

export type Jobs = {
  // The job of this kind under way, joined, or a new one running work. result settles when the job ends.
  start<T>(kind: JobKind, work: (report: Report) => Promise<T>): { job: Job; result: Promise<T> };
  latest(): Partial<Record<JobKind, Job>>;
};

export function startJobs(now = () => new Date()): Jobs {
  const jobs = new Map<JobKind, { job: Job; result: Promise<unknown> }>();
  let ids = 0;
  return {
    start<T>(kind: JobKind, work: (report: Report) => Promise<T>) {
      const running = jobs.get(kind);
      if (running?.job.state === 'running') return running as { job: Job; result: Promise<T> };
      const job: Job = { id: ++ids, kind, state: 'running', startedAt: now().toISOString(), progress: { step: 'waiting' } };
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
      jobs.set(kind, { job, result });
      return { job, result };
    },
    latest: () => {
      const at = now().getTime();
      return Object.fromEntries([...jobs].map(([kind, { job }]) => [kind, { ...job, elapsedMs: (job.endedAt ? Date.parse(job.endedAt) : at) - Date.parse(job.startedAt), progress: { ...job.progress } }]));
    },
  };
}
