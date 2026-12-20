// Long work the page follows (src/jobs.ts): Add, Move, Take titles out, Sync now and Remove a friend each answer at
// once, and the view says where the work is. Each screen shows the job of its button in place of the button, so it is
// never pressed twice.
import { ARR_NAMES, clockText, esc, fmt, nameOf, serverLabel, whoseHtml } from './ui.js';

export const running = (view, kind) => (view?.jobs?.[kind]?.state === 'running' ? view.jobs[kind] : null);
export const anyRunning = (view) => Object.values(view?.jobs ?? {}).some((job) => job.state === 'running');

// What the work is doing now, in the words of the screen that started it.
export function jobText(s, kind, progress) {
  const fs = whoseHtml(s.view);
  // The friend being removed is no longer in the view: this page knows them when it pressed Remove.
  const gone = s.removing ? `${esc(nameOf(s.removing))}'s` : "the friend's";
  const sv = serverLabel(s);
  const { step, done, total } = progress;
  const app = progress.which && ARR_NAMES[progress.which];
  const counted = (words) => `${words}: ${fmt(done ?? 0)} of ${fmt(total ?? 0)}`;
  // Joining: the inviter the invite names, reached try after try; else the members, told of a change.
  const inviter = s.view?.group?.arriving?.kind === 'join' ? `${esc(s.view.group.arriving.by)}'s MediaPeer` : null;
  const words = {
    add: {
      waiting: 'Waiting for MediaPeer to finish what it is doing…',
      folders: `Adding MediaPeer's folders to your ${sv} libraries…`,
      reading: `Reading ${fs} library…`,
      writing: counted(`Adding ${fs} titles`),
      scanning: `Asking ${sv} to look at the new folder…`,
      checking: 'Checking what you hearted and are watching…',
    },
    move: {
      waiting: 'Waiting for MediaPeer to finish what it is doing…',
      folders: `Moving ${fs} titles to the new libraries…`,
      scanning: `Asking ${sv} to look at the new libraries…`,
    },
    unhook: {
      waiting: 'Waiting for MediaPeer to finish what it is doing…',
      folders: `Taking MediaPeer's folders out of your ${sv} libraries…`,
      scanning: `Asking ${sv} to forget ${fs} titles…`,
      removing: counted(`Taking ${fs} titles out`),
    },
    sync: {
      waiting: 'Waiting for the sync under way…',
      reaching: total ? counted("Passing the group's news to its members") : "Passing the group's news to its members…",
      reading: `Reading your library and ${fs}…`,
      writing: counted(`Updating ${fs} titles`),
      scanning: `Asking ${sv} to look at the changes…`,
      checking: 'Checking what you hearted and are watching…',
    },
    group: {
      waiting: 'Waiting for MediaPeer to finish what it is doing…',
      rules: "Setting up the group's network in Tailscale…",
      offering: total ? counted('Inviting your friends') : 'Inviting your friends…',
      network: "Moving your MediaPeer into the group's network…",
      reaching: inviter ? `Reaching ${inviter} to be let in${done ? ` · try ${fmt(done + 1)}` : ''}…` : total ? counted("Telling the group's members") : "Telling the group's members…",
      removing: counted('Taking titles out'),
      reading: 'Reading the members\' libraries…',
    },
    pair: {
      waiting: 'Waiting for MediaPeer to finish what it is doing…',
      reaching: `Reaching your friend's MediaPeer through Tailscale${done ? ` · try ${fmt(done + 1)}` : ''}…`,
    },
    // The app each step is at, named; the step's own words say what it does there.
    trash: {
      waiting: 'Waiting for MediaPeer to finish what it is doing…',
      checking: `Checking your ${app ?? 'Radarr and Sonarr'}…`,
      reading: total ? counted('Counting the reduced-quality copies in your shows') : 'Counting the reduced-quality copies in your movies…',
      formats: counted(`Adding TRaSH formats to ${app ?? 'Radarr and Sonarr'}`),
      blocking: counted(`Changing format scores in your ${app ?? 'Radarr and Sonarr'} profiles`),
      undoing: total ? counted(`Undoing MediaPeer's changes in your ${app ?? 'Radarr and Sonarr'} profiles`) : `Undoing MediaPeer's changes in your ${app ?? 'Radarr and Sonarr'}…`,
      searching: `Asking ${app ?? 'Radarr and Sonarr'} to search for better copies…`,
    },
    remove: {
      waiting: 'Waiting for the sync under way…',
      removing: counted(`Taking ${gone} titles out`),
    },
  };
  return words[kind][step] ?? words.sync[step] ?? 'Working…';
}

// How long the work has run: the view's count plus the time since the page read it, so it moves every second the
// page draws and a wait never looks stuck.
const ranMs = (s, job) => (job?.elapsedMs === undefined ? 0 : job.elapsedMs + Math.max(0, s.now - (s.viewAt ?? s.now)));

// The work's line, with a bar: filled to the count while pointers are written or removed, moving while it waits on
// something it can't count; and, from its first second, how long it has run.
export function progressBlock(s, kind, progress, job) {
  const share = progress.total ? Math.min(1, (progress.done ?? 0) / progress.total) : null;
  const bar = share === null ? '<span class="bar busy"><i></i></span>' : `<span class="bar"><i style="width:${(share * 100).toFixed(1)}%"></i></span>`;
  const ms = ranMs(s, job);
  const clock = ms >= 1000 ? `<span class="mut">${clockText(ms)}</span>` : '';
  return `<div class="job" role="status" aria-live="polite"><span>${jobText(s, kind, progress)}</span>${bar}${clock}</div>`;
}
