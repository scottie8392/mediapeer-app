// Walk through setup again (#setup, from Settings or typed in): the first-run steps that are real choices, in order,
// for anyone already set up. A finished step shows what was chosen, with a green check; one not done shows the real
// step, whose own buttons (Fix it, Join the group, Start the group, Make an invite) do the real work. Back, Next and
// Leave move between steps and change nothing: they are page state only (replayMove). After the last step, Show me
// around starts the tour (tour.js), which shows the rest where it lives, on the real tabs.
import { groupCard, groupChoice, inviteBox, outsideRow } from './group.js';
import { checkBody, fixPending } from './quality.js';
import { running } from './jobs.js';
import { andList, busyBtn, check, esc, formError, kindName, outsideGroup } from './ui.js';

const libNames = (s, ids) => (s.libraries ? andList(s.libraries.filter((l) => ids.includes(l.id)).map((l) => `<b>${esc(l.name)}</b>`)) : null);
const APP = { radarr: 'Radarr', sonarr: 'Sonarr' };

// Each step: its title, whether it is done, and what it shows.
export const STEPS = [
  {
    id: 'welcome',
    title: 'Walk through setup again',
    done: () => true,
    body: (s) =>
      `${testing(s)}<p class="sub">MediaPeer shows each setup step in order. A step you finished has a green check and shows what you chose. MediaPeer changes nothing unless you press a step's own button, such as Fix it or Start the group. After the last step, it shows you around the tabs.</p>`,
  },
  {
    id: 'server',
    title: 'Your media server',
    done: (v) => v.server.state === 'linked',
    body: (s) => {
      const sv = s.view.server;
      return sv.state === 'linked'
        ? `${check('ok', `MediaPeer is linked to your ${kindName(sv.kind)} at <code>${esc(sv.url)}</code>.`)}<p class="mut">MediaPeer signs in to it as its own hidden user, which can't change or delete anything.</p>`
        : '<p>MediaPeer is not linked to a media server.</p>';
    },
  },
  {
    id: 'share',
    title: 'What your friends can see',
    done: (v) => v.server.state === 'linked' && v.server.sharedLibraryIds.length > 0,
    body: (s) => {
      const ids = s.view.server.state === 'linked' ? s.view.server.sharedLibraryIds : [];
      const names = libNames(s, ids);
      const says = names === null ? check('wait', 'Reading your libraries…') : ids.length ? check('ok', `Your friends can see ${names}.`) : '<p>You share no library yet.</p>';
      return `${says}<p class="mut">You can change this on <a href="#sharing">Sharing</a>.</p>`;
    },
  },
  {
    id: 'quality',
    title: 'Quality check',
    // The fix done counts as done: its Done screen has no Continue here, since Next is the one way on.
    done: (v, s) => !fixPending(s),
    body: (s) => (s.view.quality?.trash?.arrs.length ? checkBody(s, { cont: false }) : check('ok', "Radarr and Sonarr aren't connected, so MediaPeer has nothing to check.")),
  },
  {
    id: 'group',
    // In a group, the heading says which; the step's own words don't say it again.
    title: (s) => {
      const grp = s.view.group;
      if (!grp) return 'Join your friends';
      if (grp.arriving) return `${grp.arriving.kind === 'join' ? 'Joining' : 'Starting'} ${esc(grp.name)}`;
      return `You're in ${esc(grp.name)}`;
    },
    done: (v) => Boolean(v.group && !v.group.arriving),
    body: (s) => {
      const grp = s.view.group;
      if (grp?.arriving) return groupCard(s);
      if (grp) return inGroup(s, grp);
      if (fixPending(s)) return '<p>Finish the Quality check first, then join.</p><div class="btns"><button type="button" class="btn pri" data-a="replay-go" data-step="quality">Back to the Quality check</button></div>';
      return groupChoice(s).replace(/^<h1>[^<]*<\/h1>/, '');
    },
  },
];

// In a group: who else is in it, each friend connected by code who isn't yet (with the invite MediaPeer sent them, if
// it did), and an invite code for someone new, made here with its own button. Leaving is on Sharing, after a question,
// never one press away in a walkthrough.
function inGroup(s, grp) {
  const v = s.view;
  const others = grp.members.filter((m) => !m.you).map((m) => `<b>${esc(m.name)}</b>`);
  const members = others.length ? check('ok', `With ${andList(others)}.`) : '<p class="mut">Nobody else has joined yet.</p>';
  const outside = v.friends.filter((f) => outsideGroup(v, f)).map((f) => outsideRow(s, f)).join('');
  const g = s.group;
  const invite =
    g.invite && !g.invite.for
      ? inviteBox(s, g.invite)
      : grp.canInvite
        ? `<b>Invite someone new</b><p class="mut">MediaPeer makes an invite code for you to text them. It works once, within a day.</p>${formError(g.inviteFor ? null : g.error)}<div class="btns">${busyBtn(s, 'group-invite', 'Make an invite code', 'Making an invite…', 'data-a="group-invite"', 'btn')}</div>`
        : "<p class=\"mut\">You can invite a friend once your MediaPeer has the group's key. It gets it at the next sync with another member.</p>";
  return `${members}${outside}${invite}<p class="mut">To leave the group, open <a href="#sharing">Sharing</a>.</p>`;
}

// Testing, while MediaPeer is in beta (view.beta, set in one place: src/feedback.ts IN_BETA): start fresh on what a
// tester walks again. Each button says what it clears and asks once; neither touches friends, pairing, saved copies
// or Tailscale. The group login typed on the start page is on this page only until Start the group, so clearing it
// asks MediaPeer nothing; once a group exists the login is the group's, and it is not offered.
const CLEARS = {
  login: {
    label: 'Clear the saved group login',
    shown: (s) => !s.view.group && Boolean(s.group.email || s.group.password),
    ask: "Clear the group's Gmail address and password from the Start a group step? Nothing else changes.",
    yes: (s) => busyBtn(s, 'group-clear', 'Clear them', 'Clearing…', 'data-a="group-clear"', 'btn danger'),
  },
  quality: {
    label: 'Undo the Quality fix',
    // While any change or any format MediaPeer added is left.
    shown: (s) => (s.view.quality?.trash?.changed.length ?? 0) > 0 || (s.view.quality?.trash?.made?.length ?? 0) > 0,
    ask: (s) => {
      const t = s.view.quality.trash;
      const changed = ['radarr', 'sonarr'].filter((w) => t.changed.some((k) => k.startsWith(`${w}:`)));
      const made = (t.made ?? []).map((w) => APP[w]);
      const undo = changed.length ? `Undo every change MediaPeer made to your ${changed.map((w) => APP[w]).join(' and ')} profiles` : '';
      const remove = made.length ? `${undo ? ', and remove' : 'Remove'} the custom formats MediaPeer added to ${made.join(' and ')}` : '';
      const theirs = changed.length ? ' A setting you changed since stays yours.' : '';
      return `${undo}${remove}?${theirs} Your friends, your group, your saved copies and Tailscale stay as they are.`;
    },
    yes: (s) => busyBtn(s, 'trash-remove-all', 'Undo the Quality fix', 'Undoing…', 'data-a="trash-remove-all"', 'btn danger'),
  },
};

function testing(s) {
  if (!s.view.beta) return '';
  const shown = Object.entries(CLEARS).filter(([, c]) => c.shown(s));
  if (!shown.length) return '';
  const rows = shown
    .map(([id, c]) =>
      s.replayAsk === id
        ? `<div class="badbox"><b>${c.label}?</b><span>${typeof c.ask === 'function' ? c.ask(s) : c.ask}</span><div class="btns"><button type="button" class="btn" data-a="replay-ask" data-what="">Cancel</button>${c.yes(s)}</div></div>`
        : `<div class="btns"><button type="button" class="btn slim" data-a="replay-ask" data-what="${id}">${c.label}…</button></div>`,
    )
    .join('');
  return `<div class="warnbox"><b>Testing: start fresh (only while MediaPeer is in beta)</b>${rows}</div>`;
}

// Back, Next and Back to the Quality check: only the step on screen changes. Moving on from the Quality check's Done
// screen is its Continue: the screen is seen.
export function replayMove(s, to) {
  const i = typeof to === 'number' ? to : STEPS.findIndex((x) => x.id === to);
  s.replay = Math.min(STEPS.length - 1, Math.max(0, i));
  if (!running(s.view, 'trash')) s.trashFixed = false;
}

export function replay(s) {
  const i = Math.min(s.replay, STEPS.length - 1);
  const step = STEPS[i];
  const done = step.done(s.view, s);
  const bars = `<div class="steps" aria-label="Step ${i + 1} of ${STEPS.length}">${STEPS.map((_, n) => `<span class="${n <= i ? 'on' : ''}"></span>`).join('')}</div>`;
  const title = typeof step.title === 'function' ? step.title(s) : step.title;
  const head = `<div class="hello">${done && i > 0 ? '<span class="ic ok" aria-label="Done">✓</span>' : ''}<h1>${title}</h1></div>`;
  const back = i > 0 ? '<button type="button" class="btn" data-a="replay-back">Back</button>' : '';
  // After the last step, the tour (tour.js) shows the rest on the real tabs.
  const last = i === STEPS.length - 1;
  const next = last ? `<button type="button" class="btn${done ? ' pri' : ''}" data-a="tour-start">Show me around</button>` : `<button type="button" class="btn${done ? ' pri' : ''}" data-a="replay-next">Next</button>`;
  const leave = `<p class="mut">Step ${i + 1} of ${STEPS.length} · ${last ? '<a href="#home">Skip the tour and finish</a>' : '<a href="#home">Leave setup</a>'}</p>`;
  return `<div class="scr"><div class="wiz card">${bars}${head}${step.body(s)}<div class="btns">${back}${next}</div>${leave}</div></div>`;
}
