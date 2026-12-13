// Long work the page follows (src/jobs.ts): Add, Move, Take titles out and Sync now each answer at once, and the view
// says where the work is. Each screen shows the job of its button in place of the button, so it is never pressed twice.
import { esc, fmt, friendName, serverLabel } from './ui.js';

export const running = (view, kind) => (view?.jobs?.[kind]?.state === 'running' ? view.jobs[kind] : null);
export const anyRunning = (view) => Object.values(view?.jobs ?? {}).some((job) => job.state === 'running');

// What the work is doing now, in the words of the screen that started it.
export function jobText(s, kind, progress) {
  const f = esc(friendName(s.view));
  const sv = serverLabel(s);
  const { step, done, total } = progress;
  const counted = (words) => `${words}: ${fmt(done ?? 0)} of ${fmt(total ?? 0)}`;
  const words = {
    add: {
      waiting: 'Waiting for MediaPeer to finish what it is doing…',
      folders: `Adding MediaPeer's folders to your ${sv} libraries…`,
      reading: `Reading ${f}'s library…`,
      writing: counted(`Adding ${f}'s titles`),
      scanning: `Asking ${sv} to look at the new folder…`,
      checking: 'Checking what you hearted and are watching…',
    },
    move: {
      waiting: 'Waiting for MediaPeer to finish what it is doing…',
      folders: `Moving ${f}'s titles to the new libraries…`,
      scanning: `Asking ${sv} to look at the new libraries…`,
    },
    unhook: {
      waiting: 'Waiting for MediaPeer to finish what it is doing…',
      folders: `Taking MediaPeer's folders out of your ${sv} libraries…`,
      scanning: `Asking ${sv} to forget ${f}'s titles…`,
      removing: counted(`Taking ${f}'s titles out`),
    },
    sync: {
      waiting: 'Waiting for the sync under way…',
      reading: `Reading your library and ${f}'s…`,
      writing: counted(`Updating ${f}'s titles`),
      scanning: `Asking ${sv} to look at the changes…`,
      checking: 'Checking what you hearted and are watching…',
    },
  };
  return words[kind][step] ?? words.sync[step] ?? 'Working…';
}

// The work's line, with a bar: filled to the count while pointers are written or removed, moving while it waits on
// something it can't count.
export function progressBlock(s, kind, progress) {
  const share = progress.total ? Math.min(1, (progress.done ?? 0) / progress.total) : null;
  const bar = share === null ? '<span class="bar busy"><i></i></span>' : `<span class="bar"><i style="width:${(share * 100).toFixed(1)}%"></i></span>`;
  return `<div class="job" role="status" aria-live="polite"><span>${jobText(s, kind, progress)}</span>${bar}</div>`;
}

