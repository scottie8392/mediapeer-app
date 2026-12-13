// Long work the page starts and follows (docs/reference.md, "Long work and its progress"): adding the friend's titles,
// moving them to other libraries, taking them out, and a sync asked for. One of each kind runs at a time: asking again
// while one runs joins it, so pressing a button twice never runs the work twice. GET /api/view carries the latest job
// of each kind, so a page reloaded mid-way shows where the work is.

export type JobKind = 'add' | 'move' | 'unhook' | 'sync';

// waiting: behind other work. folders: adding MediaPeer's folders to libraries, or taking them out. reading: the two
// catalogs. writing, removing: pointers, done of total. scanning: asking the media server to look at its libraries.
// checking: reading what people hearted and are watching.
export type JobStep = 'waiting' | 'folders' | 'reading' | 'writing' | 'removing' | 'scanning' | 'checking';
export type Progress = { step: JobStep; done?: number; total?: number };
export type Report = (progress: Progress) => void;

export type Job = { id: number; kind: JobKind; state: 'running' | 'done' | 'failed'; startedAt: string; endedAt?: string; progress: Progress; error?: string };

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
            Object.assign(job, { state: 'failed', endedAt: now().toISOString(), error: (err as Error).message });
            throw err;
          },
        );
      // A job the caller did not wait for still ends: its error is in the job.
      result.catch(() => undefined);
      jobs.set(kind, { job, result });
      return { job, result };
    },
    latest: () => Object.fromEntries([...jobs].map(([kind, { job }]) => [kind, { ...job, progress: { ...job.progress } }])),
  };
}
