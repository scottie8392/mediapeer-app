// The login screen and the setup wizard, and which phase of setup the page is in.
import { FEEDBACK_LINK } from './feedback.js';
import { foldersFound, foldersStep } from './folders.js';
import { running, progressBlock } from './jobs.js';
import { keepStep } from './keep.js';
import { groupChoice } from './group.js';
import { linkLines } from './link.js';
import { twoWayShare } from './tailscale.js';
import { arrOn, busyBtn, bytes, cap, check, credField, esc, fmt, formError, friendName, kindName, LIB_TYPE, MARK, nameOf, pill, plural, serverLabel, several, tooMany, waitLeft, whoseHtml } from './ui.js';

const STEPS = 8;
export const READY = 6;
// Setup's last step, from Add until Continue (wiz.keeping): what MediaPeer keeps (keep.js).
export const KEEP = 7;
const PHASE_STEPS = { server: [0, 2], pair: [3, 3], add: [4, 6], app: [0, 0] };

// While Add runs, setup stays on, and its last step shows how far Add is; while Take titles out runs, the page stays on
// Settings, which shows the same.
// With no friend and no code out, setup asks to connect: also once the last friend is removed.
export function phaseOf(view) {
  if (view.server.state === 'needs-server') return 'server';
  // In a group with nobody else yet, setup is done: Home says how to invite someone.
  if (view.group && view.friends.length === 0) return 'app';
  const paired = view.friends.length > 0;
  if (!paired && !view.invite) return 'pair';
  if (paired && running(view, 'add')) return 'add';
  if (paired && !view.titles.writing && !running(view, 'unhook')) return 'add';
  return 'app';
}

// Setup shows until its last step's Continue, also once the titles are added.
export const inSetup = (s) => phaseOf(s.view) !== 'app' || s.wiz.keeping;

export function stepIn(phase, step) {
  const [lo, hi] = PHASE_STEPS[phase];
  return phase === 'app' ? step : Math.min(hi, Math.max(lo, step));
}

export function authScreen(s) {
  if (s.auth.state === 'login' && s.forgot) return forgotScreen(s);
  const first = s.auth.state === 'setup';
  const waiting = waitLeft(s) > 0;
  const fields = first
    ? credField(s, 'a-user', 'user', 'Username', 'text', 'username') +
      credField(s, 'a-pass', 'password', 'Password', 'password', 'new-password', 'At least 10 characters.') +
      credField(s, 'a-again', 'again', 'Password again', 'password', 'new-password')
    : credField(s, 'a-user', 'user', 'Username', 'text', 'username') + credField(s, 'a-pass', 'password', 'Password', 'password', 'current-password');
  const button = first ? busyBtn(s, 'setup', 'Save and log in', 'Saving…', 'type="submit"') : busyBtn(s, 'login', 'Log in', 'Logging in…', `type="submit"${waiting ? ' disabled' : ''}`);
  return `<div class="scr"><form class="wiz card auth" data-form="${first ? 'setup' : 'login'}">
  <div class="hello">${MARK.replace('class="mark"', 'class="mark big-mark"')}<h1>${first ? 'Choose a login for this page' : 'Log in to MediaPeer'}</h1></div>
  ${first ? '<p class="sub">Anyone who can reach this page can change MediaPeer, so pick a password only you know.</p>' : ''}
  ${fields}${formError(waiting ? tooMany(s) : s.cred.error)}
  <div class="btns">${button}</div>
  ${first ? '' : '<p class="mut"><button type="button" class="linkbtn" data-a="forgot">Forgot your username or password?</button></p>'}</form></div>`;
}

// Forgot the login: MediaPeer writes a one-time code, and the username, to its log on the server. Reading the log
// proves this is whoever runs the server.
function forgotScreen(s) {
  const head = `<div class="hello">${MARK.replace('class="mark"', 'class="mark big-mark"')}<h1>Forgot your username or password?</h1></div>`;
  const back = '<button type="button" class="linkbtn" data-a="forgot-back">Back to log in</button>';
  const waiting = waitLeft(s) > 0;
  if (s.forgot === 'ask') {
    return `<div class="scr"><div class="wiz card auth">${head}
  <p class="sub">MediaPeer will write a one-time code and your username into its log on your server. Only someone who can open your server's Docker page can read it.</p>
  ${formError(s.cred.error)}
  <div class="btns">${busyBtn(s, 'forgot-send', 'Put a code in the log', 'Working…', 'data-a="forgot-send"')}</div>
  <p class="mut">${back}</p></div></div>`;
  }
  return `<div class="scr"><form class="wiz card auth" data-form="recover">${head}
  <ol class="sub"><li>In Unraid, open the <b>Docker</b> tab.</li><li>Click MediaPeer's icon, then <b>Logs</b>.</li><li>Find the newest line with <b>Reset code</b>. Your username is on the same line.</li></ol>
  <label class="lab" for="a-code">Reset code</label><input class="inp" id="a-code" data-c="code" type="text" value="${esc(s.cred.code)}" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" placeholder="ABCD-1234" required>
  <span class="mut">Works once, for 15 minutes.</span>
  ${credField(s, 'a-pass', 'password', 'New password', 'password', 'new-password', 'At least 10 characters.')}
  ${credField(s, 'a-again', 'again', 'New password again', 'password', 'new-password')}
  ${formError(waiting ? tooMany(s) : s.cred.error)}
  <div class="btns">${busyBtn(s, 'recover', 'Save and log in', 'Saving…', `type="submit"${waiting ? ' disabled' : ''}`)}</div>
  <p class="mut"><button type="button" class="linkbtn" data-a="forgot-send">Put a new code in the log</button> · ${back}</p></form></div>`;
}

// Once linked, nothing goes further until the media server sees MediaPeer's folder: pairing would lead to titles
// that could never be added.
export function wizard(s) {
  const step = s.wiz.keeping ? KEEP : running(s.view, 'add') ? READY : stepIn(phaseOf(s.view), s.wiz.step);
  const bars = `<div class="steps" aria-label="Step ${step + 1} of ${STEPS}">${Array.from({ length: STEPS }, (_, i) => `<span class="${i <= step ? 'on' : ''}"></span>`).join('')}</div>`;
  const blocked = step >= PHASE_STEPS.pair[0] && !foldersFound(s.view);
  const body = blocked && step !== KEEP ? foldersStep(s) : [welcomeStep, serverStep, shareStep, pairStep, checksStep, whereStep, readyStep, keepStep][step](s);
  return `<div class="scr"><div class="wiz card${step === 1 ? ' wide' : ''}">${bars}${body}</div><p class="mut fb-wiz">Stuck, or something not working? ${FEEDBACK_LINK}</p></div>`;
}

function backBtn(s) {
  const phase = phaseOf(s.view);
  return stepIn(phase, s.wiz.step) > PHASE_STEPS[phase][0] ? '<button type="button" class="btn" data-a="back">Back</button>' : '';
}

function welcomeStep() {
  return `<div class="hello">${MARK.replace('class="mark"', 'class="mark big-mark"')}<h1>Welcome to MediaPeer</h1></div>
  <p class="sub">Watch what your friend has from your own media server, and never lose something you care about. Setup takes a few minutes. Your friend's titles are added only at the last step, when you say so.</p>
  <div><button class="btn pri" data-a="next">Get started</button></div>`;
}

function serverStep(s) {
  const w = s.wiz;
  const sv = serverLabel(s);
  const found = w.found ?? [];
  let where;
  if (w.finding || !w.found) {
    where = '<p class="sub">Looking for your media server…</p>';
  } else if (found.length > 0 && !w.manual) {
    const rows = found
      .map((f, i) => {
        const on = i === w.pick;
        const pick = found.length > 1 ? `<button type="button" class="btn${on ? ' pri' : ''}" data-a="pick" data-i="${i}" aria-pressed="${on}">${on ? 'Using this one' : 'Use this one'}</button>` : pill('ok', 'Found', true);
        return `<div class="row"><span class="grow"><b>${kindName(f.kind)}</b> ${esc(f.version)}${f.name ? ` · ${esc(f.name)}` : ''}<br><span class="mut">${esc(f.url)}</span></span>${pick}</div>`;
      })
      .join('');
    where = `<p class="sub">Found on this server:</p><div class="card">${rows}<div class="row"><span class="grow mut">Not this one?</span><button type="button" class="btn" data-a="manual">Type its address</button></div></div>`;
  } else {
    const options = ['emby', 'jellyfin'].map((k) => `<option value="${k}"${w.kind === k ? ' selected' : ''}>${kindName(k)}</option>`).join('');
    where = `<p class="sub">${found.length > 0 ? 'Type the address of your media server.' : 'MediaPeer did not find a media server on this machine. Type its address.'}</p>
    <div class="card"><div class="row"><label class="grow" for="w-kind">Server</label><select id="w-kind" data-w="kind">${options}</select></div>
    <label class="lab" for="w-url">Address</label><input class="inp" id="w-url" data-w="url" value="${esc(w.url)}" placeholder="http://192.168.1.10:8096" autocomplete="off" inputmode="url">
    <div class="row"><button type="button" class="btn" data-a="find-again">Look again</button>${found.length > 0 ? '<button type="button" class="btn" data-a="auto">Use the one it found</button>' : ''}</div></div>`;
  }
  const v = s.view;
  const disk = v.saving.disk;
  const ready = [
    w.found && found.length > 0 && !w.manual ? check('ok', `<b>${sv}</b> found <span class="mut">· needed</span>`) : check('wait', `<b>${sv}</b> <span class="mut">· needed</span>`),
    disk ? check('ok', `<b>Disk space:</b> ${bytes(disk.free)} free of ${bytes(disk.size)} <span class="mut">· only used if you save copies</span>`) : '',
    arrCheck('Radarr', arrOn(v, 'radarr'), 'saved movies are filed and named your way'),
    arrCheck('Sonarr', arrOn(v, 'sonarr'), 'saved episodes are filed and named your way'),
  ].join('');
  return `<div class="split"><form class="stack" data-form="signin">
  <h1>Your media server</h1>${where}
  <label class="lab" for="w-user">Your ${sv} admin name</label><input class="inp" id="w-user" data-w="user" value="${esc(w.user)}" autocomplete="username" required>
  <label class="lab" for="w-pass">Password</label><input class="inp" id="w-pass" data-w="password" type="password" value="${esc(w.password)}" autocomplete="current-password">
  <p class="mut">Used once. MediaPeer then sets up one hidden user for itself that can't change or delete anything, and forgets your password.</p>
  <div class="btns">${backBtn(s)}${busyBtn(s, 'signin', 'Continue', 'Signing in…', `type="submit"${w.found ? '' : ' disabled'}`)}</div></form>
  <div class="card"><b>Is this server ready?</b>${ready}<p class="mut">Needed: Emby or Jellyfin. Everything else is optional.</p></div></div>`;
}

const arrCheck = (name, on, does) => check(on ? 'ok' : 'wait', `<b>${name}</b> ${on ? 'set up' : 'not set up'} <span class="mut">· optional: ${does}</span>`, on ? '✓' : '–');

function shareStep(s) {
  const w = s.wiz;
  if (w.adopt) return adoptStep(s, w.adopt);
  const libs = (w.setupLibraries ?? []).filter((l) => l.collectionType === undefined || l.collectionType in LIB_TYPE);
  const rows = libs
    .map((l) => `<label class="row"><input type="checkbox" data-wshare="${esc(l.id)}"${w.share.includes(l.id) ? ' checked' : ''}><span class="grow"><b>${esc(l.name)}</b></span><span class="mut">${LIB_TYPE[l.collectionType] ?? ''}</span></label>`)
    .join('');
  return `<h1>What your friend can see</h1><p class="sub">Nothing is shared until you tick it. Change it any time in Sharing.</p>
  <div class="card">${rows || `<p class="mut">Your ${serverLabel(s)} has no movie or TV libraries yet.</p>`}</div>
  <div class="btns">${backBtn(s)}${busyBtn(s, 'link', 'Continue', 'Setting up…', `data-a="link"${w.share.length ? '' : ' disabled'}`)}</div>`;
}

// The server already has a user by the name MediaPeer gives its own: nothing changes until the person says to use it.
function adoptStep(s, user) {
  const sv = serverLabel(s);
  const name = `<b>${esc(user.name)}</b>`;
  const fact = (label, value) => `<div class="row"><span class="grow">${label}</span><span>${value}</span></div>`;
  return `<h1>Use the ${esc(user.name)} user you already have?</h1>
  <p class="sub">Your ${sv} already has a user called ${name}. MediaPeer can use it instead of making another one.</p>
  <div class="card"><b>${name} on your ${sv}</b>
  ${fact('Sign-in screen', user.hidden ? 'Hidden' : 'Shown')}
  ${fact('Last used', user.lastUsed ? usedOn(user.lastUsed, s.now) : 'Never')}
  ${user.disabled ? fact('Turned off', `Yes, in ${sv}`) : ''}</div>
  <div class="warnbox"><b>If you use it, MediaPeer takes it over</b>
  <span>It hides the user, gives it the libraries MediaPeer needs, and sets a new password. Anyone or anything that signs in with the old password stops working.</span></div>
  <p class="mut">To keep that user as it is, rename it in ${sv}, then go back and press Continue.</p>
  <div class="btns">${busyBtn(s, 'adopt', 'Use this user', 'Setting up…', 'data-a="adopt"')}<button type="button" class="btn" data-a="adopt-back">Back</button></div>`;
}

function usedOn(iso, now) {
  const date = new Date(iso);
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(!sameYear && { year: 'numeric' }) });
}

// Setup's connect step is the group's first choice: join one (the default), or start one (docs/groups.md). A group
// needs MediaPeer's own Tailscale; a MediaPeer without it connects with one friend by a code, as in beta 8, and so can
// any MediaPeer outside a group from Sharing.
function pairStep(s) {
  return s.view.tailscale.state === 'off' ? codeStep(s) : groupChoice(s, { inline: true });
}

// The connect step of beta 8, by a code: with its own Tailscale, MediaPeer signs in first.
export function codeStep(s) {
  const w = s.wiz;
  const role = (id, title, text) => roleChoice(s, id, title, text);
  const join = joinForm(s);
  const first = `<div class="card"><span class="mut">Make a code and text it to your friend. It works once and lasts 24 hours. ${s.view.titles.writing ? `When they type it in, their titles go into the ${serverLabel(s)} libraries you picked before, at the next sync.` : `Nothing is added to your ${serverLabel(s)} until they type it in and you say so.`}</span>
  <div>${busyBtn(s, 'make-code', 'Make my code', 'Making a code…', 'data-a="make-code"')}</div></div>`;
  return `<h1>Connect with a friend</h1><p class="sub">One of you makes a code, the other types it in. Whoever sets up first makes the code.</p>
  ${twoWayShare(s)}
  ${role('join', 'My friend sent me a code', 'Type it in and connect now.')}
  ${role('first', "I'm first: make a code for my friend", 'Send it to them. Setup waits until they join.')}
  ${w.role === 'join' ? join : w.role === 'first' ? first : ''}`;
}

// Who types in a code and who makes one: setup's pair step, and Connect another friend on Sharing.
export const roleChoice = (s, id, title, text) =>
  `<button type="button" class="card choice${s.wiz.role === id ? ' on' : ''}" data-a="role" data-role="${id}" aria-pressed="${s.wiz.role === id}"><b>${s.wiz.role === id ? '● ' : '○ '}${title}</b><span class="mut">${text}</span></button>`;

// The friend's code. While Connect runs (the pair job), the steps of the link check it starts with, and its tries; when
// the link can't work, the step that failed.
export function joinForm(s) {
  const working = running(s.view, 'pair');
  const code = working ? { checking: true, result: null } : s.links.code;
  const link = code ? `<div class="card">${linkLines(s, code, 'your friend')}${working ? progressBlock(s, 'pair', working.progress, working) : ''}</div>` : '';
  const button = working ? '' : `<div class="btns">${busyBtn(s, 'redeem', code && !code.checking ? 'Try again' : 'Connect', 'Connecting…', 'type="submit"')}</div>`;
  return `<form class="stack" data-form="redeem"><label class="lab" for="w-code">Your friend's code</label><input class="inp" id="w-code" data-w="code" value="${esc(s.wiz.code)}" autocomplete="off" spellcheck="false" placeholder="Paste the code here" required${working ? ' readonly' : ''}>
  ${link}${button}</form>`;
}

// The friend's titles are counted by the first full sync with them, which runs in the background after pairing.
export const countsIn = (view) => view.friends.length > 0 && view.friends.every((f) => f.online === true);

// Setup's connection check is for the friend it connected with: the first.
const firstCheck = (s) => (s.view.friends[0] ? (s.links[s.view.friends[0].id] ?? null) : null);

// A light check of the link (POST /api/link/check), in seconds: Continue needs only that. The full sync that counts
// the friend's titles goes on in the background.
export const linkUp = (s) => countsIn(s.view) || (firstCheck(s)?.checking === false && firstCheck(s).result?.state === 'ok');

// The link checked is the first friend's, the one setup connected with; the counts are every friend's.
function checksStep(s) {
  const v = s.view;
  const first = v.friends[0];
  const f = esc(nameOf(first));
  const fs = whoseHtml(v);
  const t = v.titles;
  const link = firstCheck(s);
  const up = linkUp(s);
  const lines = countsIn(v) && !link?.checking ? check('ok', `${f}'s MediaPeer answered`) : linkLines(s, link, f);
  const shares = `${esc(cap(friendName(v)))} ${several(v) ? 'share' : 'shares'}`;
  const library = !up ? '' : countsIn(v) ? check('ok', `${shares} ${plural(t.movies, 'movie')} and ${plural(t.shows, 'show')} you don't have (${plural(t.episodes, 'episode')})`) : check('wait', `Reading ${fs} library… You can go on meanwhile.`);
  return `<h1>Checking the connection</h1><p class="sub">Paired with <b>${f}</b>.</p>
  <div class="card"><b>Your side</b>${check('ok', `Your ${serverLabel(s)} is linked`)}${check('ok', `Your ${serverLabel(s)} sees MediaPeer's folder`)}<b>Between you and ${f}</b>${lines}${library}</div>
  <div class="btns"><button class="btn pri" data-a="next"${up ? '' : ' disabled'}>Continue</button><button class="btn" data-a="link-check" data-friend="${esc(first.id)}"${link?.checking ? ' disabled' : ''}>${link?.checking ? 'Checking…' : 'Check again'}</button></div>`;
}

const LIB_NAMES = { movies: [/^movies$/i, /movie|film/i], tvshows: [/^(tv shows|shows|tv)$/i, /show|tv|series/i] };

function defaultLibrary(libs, type) {
  const pool = libs.filter((l) => l.collectionType === type);
  const [exact, loose] = LIB_NAMES[type];
  return (pool.find((l) => exact.test(l.name)) ?? pool.find((l) => loose.test(l.name)) ?? pool[0])?.id ?? '';
}

export function pickedLibraries(s) {
  const libs = s.libraries ?? [];
  const has = (id, type) => libs.some((l) => l.id === id && l.collectionType === type);
  return {
    movieLibraryId: has(s.wiz.movieLibraryId, 'movies') ? s.wiz.movieLibraryId : defaultLibrary(libs, 'movies'),
    tvLibraryId: has(s.wiz.tvLibraryId, 'tvshows') ? s.wiz.tvLibraryId : defaultLibrary(libs, 'tvshows'),
  };
}

const libName = (s, id) => s.libraries?.find((l) => l.id === id)?.name ?? '';

function whereStep(s) {
  const v = s.view;
  const fs = whoseHtml(v);
  const FS = cap(whoseHtml(v));
  const sv = serverLabel(s);
  const t = v.titles;
  if (!s.libraries) return `<h1>Where should ${fs} titles go?</h1><p class="sub">Reading your ${sv} libraries…</p><div class="btns">${backBtn(s)}</div>`;
  const picked = pickedLibraries(s);
  const counted = countsIn(v);
  const reading = `Reading ${fs} library…`;
  const select = (id, field, type) => {
    const libs = s.libraries.filter((l) => l.collectionType === type);
    return `<select class="pick" id="${id}" data-w="${field}">${libs.map((l) => `<option value="${esc(l.id)}"${l.id === picked[field] ? ' selected' : ''}>Into my ${esc(l.name)}</option>`).join('')}</select>`;
  };
  const missing = [!picked.movieLibraryId && 'Movies', !picked.tvLibraryId && 'TV'].filter(Boolean);
  const gap = missing.length
    ? `<div class="badbox"><span>Your ${sv} has no ${missing.join(' or ')} library. Make one in ${sv}, then come back to this page.</span></div>`
    : '';
  return `<h1>Where should ${fs} titles go?</h1><p class="sub">Mixed into your own libraries, on every TV and phone. They look like your own: nothing marks them.</p>
  <div class="card">
  <div class="row"><label class="grow" for="w-movies"><b>${FS} movies</b><br><span class="mut">${counted ? `${plural(t.movies, 'movie')} you don't have` : reading}</span></label>${picked.movieLibraryId ? select('w-movies', 'movieLibraryId', 'movies') : ''}</div>
  <div class="row"><label class="grow" for="w-tv"><b>${FS} shows</b><br><span class="mut">${counted ? `${plural(t.shows, 'show')} · ${plural(t.episodes, 'episode')} you don't have` : reading}</span></label>${picked.tvLibraryId ? select('w-tv', 'tvLibraryId', 'tvshows') : ''}</div>
  </div>${gap}
  <div class="btns">${backBtn(s)}<button class="btn pri" data-a="next"${missing.length ? ' disabled' : ''}>Continue</button></div>`;
}

function readyStep(s) {
  const v = s.view;
  const f = esc(friendName(v));
  const fs = whoseHtml(v);
  const sv = serverLabel(s);
  const t = v.titles;
  const adding = running(v, 'add');
  if (adding) {
    return `<h1>Adding ${fs} titles</h1><p class="sub">They go into your ${sv} as they are added. You can leave this page: it carries on, and shows where it is when you come back.</p>
  ${progressBlock(s, 'add', adding.progress, adding)}`;
  }
  const picked = pickedLibraries(s);
  const counted = countsIn(v);
  const stat = (label, n, more = '') => `<div class="card stat"><span class="mut">${label}</span><b>${counted ? fmt(n) : '…'}</b>${counted ? more : ''}</div>`;
  const reading = counted ? '' : check('wait', `Reading ${fs} library… Adding is ready once it is read.`);
  return `<h1>Ready to add ${fs} titles</h1><p class="sub">Only what you don't already have, so no duplicates. Nothing is copied to your disk: they stream from ${f}.</p>
  <div class="grid">${stat("Movies you don't have", t.movies)}${stat("Shows you don't have", t.shows, `<span class="mut">${plural(t.episodes, 'episode')}</span>`)}</div>${reading}
  <p class="mut">They go into your <b>${esc(libName(s, picked.movieLibraryId))}</b> and <b>${esc(libName(s, picked.tvLibraryId))}</b>, mixed in like your own. They keep ${fs} dates, so they don't flood "Recently added".</p>
  <div class="btns">${backBtn(s)}${busyBtn(s, 'add', `Add to my ${sv}`, 'Adding…', `data-a="add"${counted ? '' : ' disabled'}`)}</div>`;
}
