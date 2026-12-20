// Walk through setup again (#setup, from Settings or typed in): the first-run steps in order, for anyone already set
// up. A finished step shows what was chosen, with a green check; one not done shows the real step, whose own buttons
// (Fix it, Join the group, Start the group) do the real work. Back, Next and Leave move between steps and change
// nothing: they are page state only (replayMove).
import { groupCard, groupChoice } from './group.js';
import { checkBody, fixUp } from './quality.js';
import { andList, busyBtn, bytes, check, esc, kindName } from './ui.js';

const libNames = (s, ids) => (s.libraries ? andList(s.libraries.filter((l) => ids.includes(l.id)).map((l) => `<b>${esc(l.name)}</b>`)) : null);
const onOff = (on) => (on ? 'on' : 'off');
const APP = { radarr: 'Radarr', sonarr: 'Sonarr' };

// Each step: its title, whether it is done, and what it shows.
export const STEPS = [
  {
    id: 'welcome',
    title: 'Walk through setup again',
    done: () => true,
    body: (s) =>
      `${testing(s)}<p class="sub">MediaPeer shows each setup step in order. A step you finished has a green check and shows what you chose. MediaPeer changes nothing unless you press a step's own button, such as Fix it or Start the group.</p>`,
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
    done: (v, s) => !fixUp(s),
    body: (s) => (s.view.quality?.trash?.arrs.length ? checkBody(s) : check('ok', "Radarr and Sonarr aren't connected, so MediaPeer has nothing to check.")),
  },
  {
    id: 'group',
    title: 'Your group',
    done: (v) => Boolean(v.group && !v.group.arriving),
    body: (s) => {
      const grp = s.view.group;
      if (grp?.arriving) return groupCard(s);
      if (grp) {
        const others = grp.members.filter((m) => !m.you).map((m) => esc(m.name));
        return `${check('ok', `You're in <b>${esc(grp.name)}</b>${others.length ? `, with ${andList(others)}` : ''}.`)}<p class="mut">You can invite someone or leave on <a href="#sharing">Sharing</a>.</p>`;
      }
      if (fixUp(s)) return '<p>Finish the Quality check first, then join.</p><div class="btns"><button type="button" class="btn pri" data-a="replay-go" data-step="quality">Back to the Quality check</button></div>';
      return groupChoice(s).replace(/^<h1>[^<]*<\/h1>/, '');
    },
  },
  {
    id: 'titles',
    title: "Where your friends' titles go",
    done: (v) => v.titles.writing,
    body: (s) => {
      const t = s.view.titles;
      if (!t.writing) return "<p>MediaPeer asks this once a friend's titles are read, after someone joins your group.</p>";
      const names = libNames(s, [t.movieLibraryId, t.tvLibraryId].filter(Boolean));
      return `${names === null ? check('wait', 'Reading your libraries…') : check('ok', `MediaPeer puts your friends' titles in your ${names}.`)}<p class="mut">You can move them in <a href="#settings">Settings</a>, under Where titles show.</p>`;
    },
  },
  {
    id: 'keep',
    title: 'What MediaPeer keeps safe',
    done: () => true,
    body: (s) => {
      const p = s.view.protect;
      const limit = s.view.saving.settings.limitBytes;
      return `${check('ok', `Hearted titles: ${onOff(p.hearted)}. Titles being watched: ${onOff(p.watching)}.`)}${check('ok', `MediaPeer uses at most ${limit === null ? 'any free space above the minimum' : bytes(limit)} for copies.`)}<p class="mut">You can change these in <a href="#settings">Settings</a>.</p>`;
    },
  },
];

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

// Back, Next and Back to the Quality check: only the step on screen changes.
export function replayMove(s, to) {
  const i = typeof to === 'number' ? to : STEPS.findIndex((x) => x.id === to);
  s.replay = Math.min(STEPS.length - 1, Math.max(0, i));
}

export function replay(s) {
  const i = Math.min(s.replay, STEPS.length - 1);
  const step = STEPS[i];
  const done = step.done(s.view, s);
  const bars = `<div class="steps" aria-label="Step ${i + 1} of ${STEPS.length}">${STEPS.map((_, n) => `<span class="${n <= i ? 'on' : ''}"></span>`).join('')}</div>`;
  const head = `<div class="hello">${done && i > 0 ? '<span class="ic ok" aria-label="Done">✓</span>' : ''}<h1>${step.title}</h1></div>`;
  const back = i > 0 ? '<button type="button" class="btn" data-a="replay-back">Back</button>' : '';
  const next = i < STEPS.length - 1 ? `<button type="button" class="btn${done ? ' pri' : ''}" data-a="replay-next">Next</button>` : '<a class="btn pri" href="#home">Finish</a>';
  const leave = `<p class="mut">Step ${i + 1} of ${STEPS.length} · <a href="#home">Leave setup</a></p>`;
  return `<div class="scr"><div class="wiz card">${bars}${head}${step.body(s)}<div class="btns">${back}${next}</div>${leave}</div></div>`;
}
