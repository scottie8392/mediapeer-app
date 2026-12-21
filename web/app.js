import { blankGroup, groupEmail, startKey } from './group.js';
import { blankFeedback, feedbackDialog, feedbackFoot, feedbackIssue, feedbackReady } from './feedback.js';
import { releaseDialog, releaseTarget } from './kept.js';
import { libraryResults, seasonDialog, sortsFor } from './library.js';
import { blankCred, initialState, needsPoll, PAGE, pollEvery, renderError, renderMain, renderSide, renderTabs, routeOf } from './render.js';
import { placePicks } from './settings.js';
import { running } from './jobs.js';
import { phaseOf, pickedLibraries, READY, stepIn } from './setup.js';
import { posterLoader } from './posters.js';
import { replayMove } from './replay.js';
import { tourCaption, tourIndex, tourRoute, tourStops, tourTarget } from './tour.js';
import { shownOf } from './quality.js';
import { ARR_NAMES, friendName, nameOf, outsideGroup, posterImg, posterMark, serverLabel } from './ui.js';

const $ = (id) => document.getElementById(id);
const s = initialState();
s.posters = posterLoader({ onChange: paintPoster });
const loading = new Set();
const failed = new Set();
let pollTimer;
let toastTimer;

// A failed call throws its plain message, with the status, any Retry-After seconds and the answer itself.
// A 401 {login: true} means no session: the page switches to the login form. later: long work answers at once with
// its job (src/jobs.ts), which the view then follows.
// A TRaSH press: the job starts and answers at once; the page follows it in the view, and the card says when it is done.
function trashJob(key, path, body) {
  return run(key, async () => {
    await api(path, body, true);
    await refresh();
  });
}

async function api(path, body, later = false) {
  let res;
  const headers = { 'content-type': 'application/json', ...(later && { prefer: 'respond-async' }) };
  try {
    res = await fetch(path, body === undefined ? {} : { method: 'POST', headers, body: JSON.stringify(body) });
  } catch {
    throw new Error("Can't reach MediaPeer. Check that it is running, then try again.");
  }
  const json = await res.json().catch(() => ({}));
  if (res.status === 401 && json.login) {
    if (s.auth?.state !== 'login') s.cred = blankCred(s.auth?.user);
    s.auth = { state: 'login' };
    clearTimeout(pollTimer);
  }
  if (!res.ok) {
    throw Object.assign(new Error(json.error || `MediaPeer answered with an error (${res.status}).`), { status: res.status, retryAfter: Number(res.headers.get('retry-after')) || 0, json });
  }
  return json;
}

function toast(message) {
  const el = $('toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 4000);
}

function render() {
  s.now = Date.now();
  const main = $('view');
  const active = document.activeElement;
  const focusId = active && (main.contains(active) || active.closest('dialog')) ? active.id : '';
  const caret = focusId && typeof active.selectionStart === 'number' ? [active.selectionStart, active.selectionEnd] : null;
  const top = main.scrollTop;
  $('side').innerHTML = renderSide(s);
  $('tabs').innerHTML = renderTabs(s);
  main.innerHTML = renderMain(s);
  main.scrollTop = top;
  const bar = renderError(s);
  $('err').innerHTML = bar;
  $('err').hidden = !bar;
  if ($('seasons').open) $('seasons').innerHTML = s.auth?.state === 'in' ? seasonDialog(s) : '';
  // The release question closes itself once nothing under its row can go any more.
  if ($('release').open) {
    const html = s.auth?.state === 'in' ? releaseDialog(s) : '';
    if (html) $('release').innerHTML = html;
    else $('release').close();
  }
  // The feedback dialog draws itself (paintFeedback), so a redraw of the page never touches what is being typed.
  if ($('feedback').open && s.auth?.state !== 'in') $('feedback').close();
  // A button greyed while busy drops the focus; inside the question it comes back to Cancel.
  if ($('release').open && !$('release').contains(document.activeElement) && !(focusId && $(focusId))) $('release-no')?.focus();
  if (focusId && $(focusId)) {
    $(focusId).focus({ preventScroll: true });
    if (caret) $(focusId).setSelectionRange?.(...caret);
  }
  paintTour();
  watchMore();
  watchPosters();
  load();
}

// The tour (tour.js): light up the stop's card on its tab and show its caption, a manual popover outside #view, so a
// redraw of the page leaves the caption, and the focus in it, alone. A new stop scrolls its card to the middle (after
// a tab change has put the page back at its top) and gives Next the focus.
let tourShown = null;
function paintTour() {
  const box = $('tour');
  const route = tourRoute(s);
  // Its tab is opening: the hashchange draws the stop, so the caption stays meanwhile and is said once.
  if (s.tour !== null && route && s.route !== route) return;
  const target = route ? document.querySelector(`[data-tour="${tourTarget(s)}"]`) : null;
  // A stop whose card isn't on the page (no longer this MediaPeer's, or another screen): the tour stops, resumable.
  if (s.tour !== null && !target) tourStop();
  for (const el of document.querySelectorAll('.tour-on')) if (el !== target) el.classList.remove('tour-on');
  if (!target) {
    // Done, Skip or Esc with the focus in the caption: it goes back to the page, not to nowhere.
    if (box.contains(document.activeElement)) $('view').focus({ preventScroll: true });
    if (box.matches(':popover-open')) box.hidePopover();
    tourShown = null;
    delete box.dataset.stop;
    return;
  }
  target.classList.add('tour-on');
  const html = tourCaption(s);
  if (html === tourShown) return;
  const fresh = box.dataset.stop !== s.tour;
  const had = box.contains(document.activeElement);
  box.innerHTML = html;
  tourShown = html;
  box.dataset.stop = s.tour;
  if (!box.matches(':popover-open')) box.showPopover();
  if (fresh || had) $('tour-go')?.focus({ preventScroll: true });
  if (fresh) requestAnimationFrame(() => document.querySelector('.tour-on')?.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }));
}

// Where a skipped tour picks up, kept in this browser so Settings can offer Resume the tour.
const TOUR_KEY = 'mediapeer-tour';
function keepTourLeft(at) {
  s.tourLeft = at;
  try {
    if (at === null) localStorage.removeItem(TOUR_KEY);
    else localStorage.setItem(TOUR_KEY, String(at));
  } catch {
    // A browser that keeps nothing: Resume shows until the page is reloaded.
  }
}
try {
  s.tourLeft = localStorage.getItem(TOUR_KEY);
} catch {
  // As above.
}

// To a stop, by its place in the tour: its tab opens (the hashchange draws it), or the page redraws on the same tab.
function tourTo(i) {
  const stops = tourStops(s);
  s.tour = stops[Math.max(0, Math.min(i, stops.length - 1))].id;
  const route = tourRoute(s);
  if (route && s.route !== route) location.hash = `#${route}`;
}
// Skip the tour, Esc, or leaving the stop's tab: the tour stops, and Settings offers to resume it there.
function tourStop() {
  if (s.tour === null) return;
  keepTourLeft(s.tour);
  s.tour = null;
}

function renderResults() {
  const el = $('lib-results');
  if (el) el.innerHTML = libraryResults(s);
  watchMore();
  watchPosters();
}

// The posters on screen, or near it, are the ones loaded (posters.js); one that loads is drawn in place, with no redraw.
let posterObserver;
function watchPosters() {
  posterObserver?.disconnect();
  posterObserver = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (e.isIntersecting) s.posters.want(e.target.dataset.poster);
        else s.posters.unwant(e.target.dataset.poster);
      }
    },
    { rootMargin: '300px' },
  );
  for (const el of document.querySelectorAll('span[data-poster]')) posterObserver.observe(el);
}

function paintPoster(key) {
  const ok = s.posters.status(key) === 'ok';
  for (const el of document.querySelectorAll('span[data-poster]')) {
    if (el.dataset.poster !== key) continue;
    posterObserver?.unobserve(el);
    if (ok) el.insertAdjacentHTML('afterend', posterImg(key));
    el.remove();
  }
}

let moreObserver;
function watchMore() {
  moreObserver?.disconnect();
  const button = document.querySelector('[data-a="more"]');
  if (!button) return;
  moreObserver = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && showMore(), { rootMargin: '600px' });
  moreObserver.observe(button);
}

function showMore() {
  s.shown += PAGE;
  renderResults();
}

async function once(key, path) {
  if (s[key] || loading.has(key) || failed.has(key)) return;
  loading.add(key);
  try {
    s[key] = await api(path);
  } catch (e) {
    failed.add(key);
    s.error = e.message;
  } finally {
    loading.delete(key);
  }
  render();
}

// A light check of the link to a friend (src/link.ts), in seconds, kept in s.links by their id.
async function checkLink(id) {
  if (s.links[id]?.checking) return;
  const link = (s.links[id] = { checking: true, result: null });
  render();
  try {
    const result = await api('api/link/check', { friend: id });
    if (s.links[id] === link) s.links[id] = { checking: false, result, at: Date.now() };
    if (result.state === 'ok') syncInBackground(id);
  } catch (e) {
    if (s.links[id] === link) s.links[id] = { checking: false, result: null };
    s.error = e.message;
  }
  render();
}

const friendById = (id) => s.view?.friends.find((f) => f.id === id);

// The link is up but the last sync did not reach the friend: a new one reads their library, while the page goes on.
// A sync started at pairing is still under way while the view says null, so none is started then.
let syncing = false;
function syncInBackground(id) {
  if (syncing || friendById(id)?.online !== false) return;
  syncing = true;
  api('api/sync', {})
    .catch(() => undefined)
    .finally(() => {
      syncing = false;
      refresh();
    });
}

function load() {
  if (!s.view || s.auth?.state !== 'in') return;
  const phase = phaseOf(s.view);
  const first = s.view.friends[0];
  if (phase === 'add' && stepIn(phase, s.wiz.step) === 4 && first && !s.links[first.id]) checkLink(first.id);
  // Setup's last step: whose hearts count needs the users; Radarr and Sonarr are looked for once.
  if (s.wiz.keeping) {
    once('users', 'api/users');
    findArrs();
  }
  // Home says why a friend can't be reached, not only that the last sync could not: each checked once a visit.
  if (phase === 'app' && s.route === 'home') for (const f of s.view.friends) if (f.online === false && !outsideGroup(s.view, f) && !s.links[f.id]) checkLink(f.id);
  if (phase === 'server' && s.wiz.step === 1 && !s.wiz.found && !s.wiz.finding) findServer();
  // The Quality check reads Radarr and Sonarr once when nothing has yet.
  const trash = s.view.quality?.trash;
  if (trash?.arrs.length && !trash.check && !running(s.view, 'trash') && !loading.has('trash-check') && !failed.has('trash-check')) {
    loading.add('trash-check');
    api('api/trash/check', {}, true).catch(() => failed.add('trash-check')).finally(() => refresh());
  }
  if ((phase === 'add' && s.wiz.step >= 5) || (phase === 'app' && (s.route === 'sharing' || s.route === 'settings' || s.route === 'setup'))) once('libraries', 'api/libraries');
  if (phase === 'app' && s.route === 'settings') once('users', 'api/users');
  if (phase === 'app' && s.route === 'settings' && s.view.friends.length) once('duplicates', 'api/duplicates');
  if (phase === 'app' && s.route === 'library') once('library', 'api/library');
}

async function findServer() {
  s.wiz.finding = true;
  try {
    const { found } = await api('api/setup/find', {});
    s.wiz.found = found;
    s.wiz.pick = 0;
    s.wiz.manual = found.length === 0;
  } catch (e) {
    s.wiz.found = [];
    s.wiz.manual = true;
    s.error = e.message;
  } finally {
    s.wiz.finding = false;
  }
  render();
}

async function refresh() {
  clearTimeout(pollTimer);
  try {
    const before = s.view?.friends ?? [];
    const offline = new Set(before.filter((f) => f.online === false).map((f) => f.id));
    const first = !s.view;
    s.view = await api('api/view');
    s.viewAt = Date.now();
    // A friend came back: the posters that failed go again now.
    if (s.view.friends.some((f) => f.online === true && offline.has(f.id))) s.posters.retryNow();
    if (!first) friendsJoined(before);
    jobsEnded(first);
    // Setup's last step shows while Add runs, also when the page opens then, and stays until its Continue, also through a
    // reload in this tab.
    if (first && (running(s.view, 'add') || (sessionStorage.getItem(KEEPING) && s.view.titles.writing))) keeping(true);
    s.wiz.step = running(s.view, 'add') ? READY : stepIn(phaseOf(s.view), s.wiz.step);
    s.route = routeOf(s.view, location.hash);
    if (s.route === 'library' && s.library && needsPoll(s.view)) s.library = await api('api/library');
    s.lost = null;
  } catch (e) {
    s.lost = e.message;
  }
  render();
  schedule();
}

// A friend who typed in a code made here: the code is used, so Connect another friend closes. The first friend joining
// moves setup on, as before.
function friendsJoined(before) {
  const known = new Set(before.map((f) => f.id));
  const joined = s.view.friends.filter((f) => !known.has(f.id));
  if (!joined.length) return;
  s.code = null;
  s.wiz.role = null;
  s.open.delete('connect');
  toast(`${joined.map(nameOf).join(' and ')} connected.`);
}

// A job that ended since the last read: its failure is shown, and the page moves on as the work's own call used to.
// Jobs that ended before this page opened are old news.
function jobsEnded(first) {
  // Every job that ended, also one whose place in jobs another press's job took since.
  for (const job of [...(s.view.endedJobs ?? []), ...Object.values(s.view.jobs ?? {})]) {
    if (job.state === 'running' || s.seenJobs.has(job.id)) continue;
    s.seenJobs.add(job.id);
    if (first) continue;
    if (job.kind === 'group') {
      // The group's screens show their own outcome in place: the error in the card, or a toast and fresh fields.
      if (job.state === 'failed') s.group.error = job.error || 'That did not finish. Try again.';
      else {
        toast(s.group.doneText ?? 'Done.');
        s.group = { ...blankGroup(), mode: s.group.mode };
        s.library = null;
      }
      continue;
    }
    if (job.kind === 'pair') {
      // A link that can't work shows the step that failed, with its fix, under the code; the friend joining says the rest.
      if (job.state === 'failed' && job.link) s.links.code = { checking: false, result: job.link };
      else if (job.state === 'failed') s.error = job.error || 'That did not finish. Try again.';
      else {
        delete s.links.code;
        s.wiz.code = '';
        s.open.delete('connect');
      }
      continue;
    }
    if (job.state === 'failed') {
      s.error = job.error || 'That did not finish. Try again.';
      // A failed Add goes back to Ready, with Add to try again.
      if (job.kind === 'add') keeping(false);
      if (job.kind === 'remove') s.removing = null;
    } else if (job.kind === 'add' && s.wiz.keeping) {
      // Setup's last step stays until its Continue; it says the titles are in.
    } else if (job.kind === 'add') {
      s.welcome = true;
      s.library = null;
      history.pushState(null, '', '#library');
    } else if (job.kind === 'move') {
      s.place = null;
      s.library = null;
      toast(`Moved. Your ${serverLabel(s)} is scanning now; they show in the new libraries when it finishes.`);
    } else if (job.kind === 'unhook') {
      s.confirmUnhook = false;
      s.library = null;
      toast(`Taken out of your ${serverLabel(s)}. Saved copies stayed.`);
    } else if (job.kind === 'remove') {
      const name = s.removing ? nameOf(s.removing) : 'Your friend';
      toast(`${name} removed.${s.view.titles.writing ? ` The titles only they had are out of your ${serverLabel(s)}.` : ''}`);
      s.removing = null;
      s.library = null;
    }
  }
}

// The next read of the view, by what is on screen now; going to another screen sets it again.
function schedule() {
  clearTimeout(pollTimer);
  const wait = s.auth?.state === 'in' ? pollEvery(s.view, s.route) : 0;
  if (wait) pollTimer = setTimeout(refresh, wait);
}

// First the login: a first visit chooses one, a visit without a session logs in, and only then the page loads.
async function start() {
  try {
    s.auth = await api('api/auth');
    s.lost = null;
  } catch (e) {
    s.lost = e.message;
    return render();
  }
  if (s.auth.state === 'in') return refresh();
  render();
}

// Logged in: ask again who, then load the page the login was in front of.
async function loggedIn() {
  s.auth = await api('api/auth');
  s.cred = blankCred(s.cred.user);
  s.error = null;
  failed.clear();
  if (s.auth.state === 'in') await refresh();
}

// The new-password checks the page can make before asking MediaPeer.
function newPasswordProblem() {
  if (s.cred.password.length < 10) return 'Use at least 10 characters for the password.';
  if (s.cred.password !== s.cred.again) return "The two passwords don't match.";
  return null;
}

// A login call: its error shows in the form, and a wrong-password wait counts down there.
function credCall(key, path, body, then) {
  return run(key, async () => {
    s.cred.error = null;
    try {
      await api(path, body);
    } catch (e) {
      if (e.status === 429 && e.retryAfter) {
        s.cred.waitUntil = Date.now() + e.retryAfter * 1000;
        countDown();
      } else s.cred.error = e.message;
      if (e.status === 409 && key === 'setup') s.auth = await api('api/auth').catch(() => s.auth);
      return;
    }
    await then();
  });
}

function countDown() {
  render();
  if (s.cred.waitUntil > Date.now()) setTimeout(countDown, 1000);
}

// Setup's last step is up from Add until its Continue.
const KEEPING = 'mediapeer-keeping';
function keeping(on) {
  s.wiz.keeping = on;
  if (on) sessionStorage.setItem(KEEPING, '1');
  else sessionStorage.removeItem(KEEPING);
}

// Setup's last step looks for Radarr and Sonarr by itself (POST /api/arr/find), each once, unless set up.
const arrFinding = new Set();
function findArrs() {
  for (const which of Object.keys(ARR_NAMES)) {
    if (s.view.arr[which].state === 'set-up' || which in s.wiz.arrFound || arrFinding.has(which)) continue;
    arrFinding.add(which);
    api('api/arr/find', { which })
      .then(({ found }) => (s.wiz.arrFound[which] = found))
      .catch(() => (s.wiz.arrFound[which] = []))
      .finally(() => render());
  }
}

async function findArr(which) {
  try {
    const { found } = await api('api/arr/find', { which });
    const f = s.arrForm;
    if (f?.which !== which) return;
    f.found = found;
    if (!f.url) f.url = found[0] ?? '';
  } catch (e) {
    if (s.arrForm?.which === which) s.arrForm.error = e.message;
  } finally {
    if (s.arrForm?.which === which) s.arrForm.phase = 'editing';
    render();
  }
}

// A press: its button says what it is doing, and from the first second counts the seconds, until the work ends.
async function run(key, work) {
  if (s.busy) return;
  s.busy = key;
  s.busySince = Date.now();
  s.error = null;
  failed.clear();
  render();
  const tick = setInterval(render, 1000);
  try {
    await work();
  } catch (e) {
    s.error = e.message;
  } finally {
    clearInterval(tick);
    s.busy = null;
    s.busySince = null;
    render();
  }
}

// A user already there by MediaPeer's name comes back to be confirmed; the second call, with its id, takes it over.
function linkServer(key, adoptUserId) {
  return run(key, async () => {
    const res = await api('api/setup/server', { ...login(), sharedLibraryIds: s.wiz.share, ...(adoptUserId && { adoptUserId }) });
    if (res.state === 'confirm-adopt') return void (s.wiz.adopt = res.user);
    s.wiz.adopt = null;
    s.wiz.password = '';
    await refresh();
  });
}

function login() {
  const w = s.wiz;
  const found = !w.manual && w.found?.[w.pick];
  return { kind: found ? found.kind : w.kind, url: found ? found.url : w.url.trim(), adminUser: w.user.trim(), adminPassword: w.password };
}

const findShow = (key) => s.library?.shows.find((x) => x.key === key);

// The whole feedback dialog, keeping the focus where it was; and only its buttons, while the words are typed.
function paintFeedback() {
  const dialog = $('feedback');
  const focusId = dialog.contains(document.activeElement) ? document.activeElement.id : '';
  dialog.innerHTML = feedbackDialog(s);
  if (focusId && $(focusId)) $(focusId).focus({ preventScroll: true });
}

const paintFeedbackFoot = () => $('fb-foot') && ($('fb-foot').innerHTML = feedbackFoot(s));

// The details are read each time the dialog opens, so they are as of now.
async function loadDetails() {
  const fb = s.feedback;
  try {
    Object.assign(fb, await api('api/feedback/details'), { detailsError: null });
  } catch (e) {
    fb.detailsError = e.message;
    if (s.auth?.state !== 'in') return render();
  }
  if (s.feedback === fb && $('feedback').open) paintFeedback();
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const area = Object.assign(document.createElement('textarea'), { value: text });
    document.body.append(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    if (!ok) return toast('Copy blocked here: select the code and copy it.');
  }
  toast('Copied');
}

// Group work that runs as the group job (src/groupRun.ts): the call answers at once, the view follows the job.
function groupJob(key, path, body, doneText) {
  return run(key, async () => {
    s.group.error = null;
    s.group.doneText = doneText;
    try {
      await api(path, body, true);
    } catch (e) {
      s.group.error = e.message;
    }
    await refresh();
  });
}

// The start page's token check (web/group.js, startChecks): read-only, run CHECK_AFTER_MS after the token or the group's
// email last changed, and kept only while both are still what it checked. It shows Checking at once.
const CHECK_AFTER_MS = 400;
let checkTimer;
function startEdited() {
  clearTimeout(checkTimer);
  const g = s.group;
  const key = startKey(g);
  if (!g.token.trim()) return void (g.check = null);
  if (g.check?.for === key) return;
  g.check = { for: key, state: 'checking' };
  checkTimer = setTimeout(() => checkToken(key), CHECK_AFTER_MS);
}

async function checkToken(key) {
  if (startKey(s.group) !== key) return;
  s.group.check = { for: key, state: 'checking' };
  render();
  let answer;
  try {
    answer = { state: 'ok', login: (await api('api/group/check', { token: s.group.token.trim(), email: groupEmail(s.group) || undefined })).login };
  } catch (e) {
    answer = { state: 'bad', error: e.message };
  }
  if (startKey(s.group) !== key) return;
  s.group.check = { for: key, ...answer };
  render();
}

// A group call whose error shows in the group's card.
function groupCall(key, work) {
  return run(key, async () => {
    s.group.error = null;
    try {
      await work();
    } catch (e) {
      s.group.error = e.message;
    }
    await refresh();
  });
}

const groupActions = {
  'group-mode': (el) => Object.assign(s.group, { mode: el.dataset.mode, chose: true, error: null, preview: null }),
  'group-preview': () => groupCall('group-preview', async () => (s.group.preview = await api('api/group/preview', { code: s.group.code.trim() }))),
  'group-cancel': () => Object.assign(s.group, { preview: null, error: null }),
  'group-join': () => groupJob('group-join', 'api/group/join', { code: s.group.code.trim(), consent: true }, "You're in the group. The members' titles are on their way."),
  'group-offer-join': (el) => groupJob('group-join', 'api/group/join', { from: el.dataset.from, consent: true }, "You're in the group. Nothing in your libraries changed."),
  'group-offer-decline': (el) => groupCall('group-decline', () => api('api/group/offers/decline', { from: el.dataset.from })),
  // The link opens in a new tab by itself; the step ticks when the person comes back to this page.
  'group-check': () => checkToken(startKey(s.group)),
  // Walk through setup again's testing box (replay.js): the start page's Gmail address and password, from empty.
  'group-clear': () => ((s.replayAsk = null), Object.assign(s.group, { email: '', password: '', check: null, error: null })),
  'replay-ask': (el) => (s.replayAsk = el.dataset.what || null),
  'replay-next': () => replayMove(s, s.replay + 1),
  'replay-back': () => replayMove(s, s.replay - 1),
  'replay-go': (el) => replayMove(s, el.dataset.step),
  'group-start': () => groupJob('group-start', 'api/group/start', { token: s.group.token.trim(), email: groupEmail(s.group), password: s.group.password }, 'Your group is ready. MediaPeer is done with the access token, and forgot it.'),
  'group-invite': () => ((s.group.inviteFor = null), groupCall('group-invite', async () => (s.group.invite = await api('api/group/invite', {})))),
  'group-invite-close': () => Object.assign(s.group, { invite: null, inviteFor: null }),
  'tour-start': (el) => tourTo(Math.max(0, tourIndex(s, el.dataset.stop))),
  'tour-next': () => tourTo(tourIndex(s) + 1),
  'tour-back': () => tourTo(tourIndex(s) - 1),
  'tour-skip': () => tourStop(),
  'tour-done': () => ((s.tour = null), keepTourLeft(null)),
  // An invite for a friend connected by code who isn't in the group yet: their row says they are invited.
  'group-invite-for': (el) => {
    const id = el.dataset.friend;
    s.group.inviteFor = id;
    return groupCall(`group-invite:${id}`, async () => (s.group.invite = { ...(await api('api/group/invite', { for: id })), for: id }));
  },
  'group-remove-ask': async (el) => {
    const id = el.dataset.member;
    const asked = (s.group.removal = { id, counts: null });
    render();
    try {
      const counts = await api(`api/group/members/${encodeURIComponent(id)}/removal`);
      if (s.group.removal === asked) s.group.removal = { ...asked, counts };
    } catch (e) {
      s.group.removal = null;
      s.group.error = e.message;
    }
    render();
  },
  'group-remove-cancel': () => (s.group.removal = null),
  'group-remove': (el) => groupJob('group-remove', 'api/group/remove', { member: el.dataset.member }, 'Removed from the group. Everyone sees that you did it.'),
  'group-admin-ask': (el) => (s.group.makeAdmin = el.dataset.member),
  'group-admin-cancel': () => (s.group.makeAdmin = null),
  'group-admin': (el) =>
    groupCall('group-admin', async () => {
      await api('api/group/admins', { member: el.dataset.member });
      s.group.makeAdmin = null;
      toast('Done. They are a group admin now.');
    }),
  'group-leave-ask': () => (s.group.leaving = true),
  'group-leave-cancel': () => Object.assign(s.group, { leaving: false, handTo: '' }),
  'group-leave': () => groupJob('group-leave', 'api/group/leave', s.group.handTo ? { handTo: s.group.handTo } : { withoutAdmin: true }, 'You left the group.'),
  'group-reveal-ask': () => (s.group.revealAsk = true),
  'group-reveal-cancel': () => (s.group.revealAsk = false),
  'group-reveal': () => groupCall('group-reveal', async () => Object.assign(s.group, { login: await api('api/group/account/reveal', {}), revealAsk: false })),
  'group-hide': () => (s.group.login = null),
  'group-edit': () => Object.assign(s.group, { editing: true, login: null, password: '' }),
  'group-edit-cancel': () => Object.assign(s.group, { editing: false, password: '' }),
  'group-account': () =>
    groupCall('group-account', async () => {
      await api('api/group/account', { email: s.group.email.trim() || s.view.group?.account || '', password: s.group.password });
      Object.assign(s.group, { editing: false, password: '' });
      toast('Saved on this server.');
    }),
  'group-move': () => groupJob('group-move', 'api/group/move', { token: s.group.token.trim() }, 'The group moved. Members who were offline need a new invite from you.'),
};

const actions = {
  ...groupActions,
  'share-anyway': (el) =>
    run(`share:${el.dataset.key}`, async () => {
      const anyway = el.dataset.anyway === 'true';
      await api('api/quality/share', { key: el.dataset.key, anyway });
      toast(anyway ? 'Shared anyway. Your friends get it at their next sync.' : 'Hidden again from your friends at their next sync.');
      await refresh();
    }),
  // The TRaSH minimum (quality.js): each press starts the trash job, followed in the view, or saves a choice.
  'trash-check': () => trashJob('trash-check', 'api/trash/check', {}),
  // Fix it: its Done screen shows only for this press; a press MediaPeer refused shows none.
  'trash-apply': () => {
    s.trashFixed = true;
    return run('trash-apply', async () => {
      try {
        await api('api/trash/apply', { shown: shownOf(s.view.quality.trash.check) }, true);
      } catch (e) {
        s.trashFixed = false;
        throw e;
      }
      await refresh();
    });
  },
  'trash-undo': (el) => trashJob(`trash-undo:${el.dataset.which}:${el.dataset.id}`, 'api/trash/undo', { which: el.dataset.which, id: Number(el.dataset.id) }),
  'trash-search': (el) => trashJob(`trash-search:${el.dataset.which}`, 'api/trash/search', { which: el.dataset.which }),
  'trash-move': (el) => trashJob(`trash-move:${el.dataset.which}`, 'api/trash/move', { which: el.dataset.which }),
  'trash-remove-all': () => ((s.replayAsk = null), trashJob('trash-remove-all', 'api/trash/remove-all', {})),
  // Screen 2 of the fix: Continue goes back to where the member was (joining, Home, setup).
  'trash-fixed-ok': () => (s.trashFixed = false),
  'trash-own': (el) => trashJob(`trash-own:${el.dataset.key}:${el.dataset.block}`, 'api/trash/own', { key: el.dataset.key, block: el.dataset.block === 'true' }),
  next: () => (s.wiz.step = stepIn(phaseOf(s.view), s.wiz.step) + 1),
  back: () => (s.wiz.step = stepIn(phaseOf(s.view), s.wiz.step) - 1),
  pick: (el) => {
    s.wiz.pick = Number(el.dataset.i);
    s.wiz.manual = false;
  },
  manual: () => (s.wiz.manual = true),
  auto: () => (s.wiz.manual = false),
  'find-again': () => (s.wiz.found = null),
  role: (el) => (s.wiz.role = el.dataset.role),
  signin: () =>
    run('signin', async () => {
      s.wiz.setupLibraries = await api('api/setup/libraries', login());
      s.wiz.adopt = null;
      s.wiz.step = 2;
    }),
  link: () => linkServer('link'),
  adopt: () => linkServer('adopt', s.wiz.adopt.id),
  'adopt-back': () => (s.wiz.adopt = null),
  // Connect answers at once and reaches the friend as the pair job (POST /api/pair/redeem): the link's steps and the
  // tries show while it runs, and a step that failed stays with its fix. On Sharing, Connect another friend closes when
  // the friend joins; in setup the next step shows.
  redeem: () =>
    run('redeem', async () => {
      delete s.links.code;
      try {
        await api('api/pair/redeem', { code: s.wiz.code.trim() }, true);
      } catch (e) {
        if (!e.json?.link) throw e;
        s.links.code = { checking: false, result: e.json.link };
      }
      await refresh();
    }),
  'make-code': () =>
    run('make-code', async () => {
      s.code = await api('api/pair/code', {});
      toast('Code made. Text it to your friend.');
      await refresh();
    }),
  'copy-code': () => s.code && copyText(s.code.code),
  copy: (el) => copyText(el.dataset.text),
  'ts-login': () =>
    run('ts-login', async () => {
      await api('api/tailscale/login', {});
      await refresh();
    }),
  'ts-logout': () =>
    run('ts-logout', async () => {
      await api('api/tailscale/logout', {});
      s.open.delete('ts-signout');
      await refresh();
    }),
  // A failed check shows in the folder box; only one that leaves the folder found needs the error bar.
  'folders-check': () =>
    run('folders-check', async () => {
      const failed = await api('api/folders/check', {}).then(
        () => null,
        (e) => e,
      );
      await refresh();
      if (failed && s.view?.folders.state === 'found') throw failed;
    }),
  'link-check': (el) => checkLink(el.dataset.friend),
  recheck: () =>
    run('recheck', async () => {
      await api('api/sync', {}, true);
      await refresh();
    }),
  add: () =>
    run('add', async () => {
      await api('api/write-mode', pickedLibraries(s), true);
      keeping(true);
      await refresh();
    }),
  // A part of setup's last step put off until Settings, or back; a Radarr or Sonarr skipped (arr:radarr).
  later: (el) => {
    const id = el.dataset.part;
    if (!s.wiz.later.delete(id)) s.wiz.later.add(id);
    if (id === 'arrs' || id === `arr:${s.arrForm?.which}`) s.arrForm = null;
  },
  // The address Find found, in the Radarr or Sonarr form, for its API key.
  'arr-use': (el) => {
    s.arrForm = { which: el.dataset.which, phase: 'editing', found: [el.dataset.url], url: el.dataset.url, key: '', folder: null, missing: null, savesAt: null, error: null };
    requestAnimationFrame(() => $('r-key')?.focus());
  },
  // Continue: "If Sam deletes one" is Copy ahead unless it was picked or put off; then setup is done.
  'keep-done': () =>
    run('keep-done', async () => {
      const v = s.view;
      const chosen = v.saving.settings.mode === 'ask' || v.saving.settings.enabled;
      if (!s.wiz.later.has('keep') && v.saving.folderSet && !chosen) await api('api/settings', { save: { mode: 'save', enabled: true } });
      keeping(false);
      s.arrForm = null;
      if (!running(v, 'add')) {
        s.welcome = true;
        s.library = null;
        history.pushState(null, '', '#library');
      }
      await refresh();
    }),
  save: (el) =>
    run(`save:${el.dataset.key}`, async () => {
      const movie = s.library.movies.find((m) => m.key === el.dataset.key);
      await api('api/saves', { itemKey: movie.key });
      movie.copy = 'queued';
      toast(`Saving ${movie.title}. It copies in the background.`);
      await refresh();
    }),
  seasons: (el) => {
    s.picker = el.dataset.key;
    s.error = null;
    const dialog = $('seasons');
    dialog.innerHTML = seasonDialog(s);
    dialog.showModal();
  },
  'save-show': (el) =>
    run(`save-show:${el.dataset.key}:${el.dataset.season}`, async () => {
      const show = findShow(el.dataset.key);
      const season = el.dataset.season === '' ? undefined : Number(el.dataset.season);
      const { queued } = await api('api/saves', { showKey: show.key, ...(season !== undefined && { season }) });
      show.savedEpisodes += queued;
      $('seasons').close();
      toast(queued ? `Saving ${queued} episode${queued === 1 ? '' : 's'} of ${show.title}.` : `${show.title}: those episodes are already saved.`);
      await refresh();
    }),
  // The draft stays until it is sent, copied or cancelled.
  feedback: () => {
    s.feedback ??= blankFeedback();
    Object.assign(s.feedback, { details: null, detailsError: null });
    const dialog = $('feedback');
    dialog.returnValue = '';
    paintFeedback();
    dialog.showModal();
    $('fb-text').focus();
    loadDetails();
  },
  // The link opens GitHub itself; the dialog closes after it has.
  'fb-open': () => {
    setTimeout(() => {
      s.feedback = null;
      $('feedback').close();
      toast('GitHub opened in a new tab. Check it there and press Submit.');
    });
  },
  'fb-copy': () => {
    if (!feedbackReady(s.feedback)) return;
    const { title, body } = feedbackIssue(s.feedback);
    copyText(`${title}\n\n${body}`);
  },
  release: (el) => {
    s.releasing = el.dataset.key;
    s.releaseError = null;
    const dialog = $('release');
    dialog.innerHTML = releaseDialog(s);
    dialog.showModal();
  },
  // One call for the row: a movie's key, or a show's for its episodes. The view is read again whatever the answer.
  'release-yes': () => {
    const key = s.releasing;
    const target = releaseTarget(s.view, key);
    if (!target) return $('release').close();
    s.releaseError = null;
    return run(`release:${key}`, async () => {
      try {
        await api('api/saves/release', { key });
      } catch (e) {
        s.releaseError = e.message;
        return;
      } finally {
        await refresh();
      }
      $('release').close();
      toast(`${target.keys.length > 1 ? 'Copies' : 'Copy'} removed. ${target.title} streams from ${friendName(s.view)} again.`);
    });
  },
  ask: (el) =>
    run(`ask:${el.dataset.key}:${el.dataset.answer}`, async () => {
      await api('api/asks', { itemKey: el.dataset.key, answer: el.dataset.answer });
      toast(el.dataset.answer === 'yes' ? 'Asked for it. It downloads in the background.' : 'OK. MediaPeer lets it go.');
      await refresh();
    }),
  // Fill with Sonarr on a missing episode: the row shows what Sonarr said, yes or no.
  fill: (el) =>
    run(`fill:${el.dataset.key}`, async () => {
      const fill = await api('api/fill', { itemKey: el.dataset.key });
      if (fill.state === 'asked') toast('Asked Sonarr. It looks for the episode in the background.');
      await refresh();
    }),
  fold: (el) => (s.open.has(el.dataset.key) ? s.open.delete(el.dataset.key) : s.open.add(el.dataset.key)),
  move: () =>
    run('move', async () => {
      await api('api/titles/move', placePicks(s), true);
      await refresh();
    }),
  // Remove…: the confirm counts what goes (GET /api/friends/<id>/removal) before Remove can be pressed.
  'remove-ask': async (el) => {
    const friend = s.view.friends.find((f) => f.id === el.dataset.friend);
    if (!friend) return;
    const asked = (s.removal = { id: friend.id, name: friend.name, counts: null });
    render();
    try {
      const counts = await api(`api/friends/${encodeURIComponent(friend.id)}/removal`);
      if (s.removal === asked) s.removal = { ...asked, counts };
    } catch (e) {
      if (s.removal === asked) s.removal = null;
      s.error = e.message;
    }
    render();
  },
  'remove-cancel': () => (s.removal = null),
  remove: () =>
    run('remove', async () => {
      if (!s.removal) return;
      const { id, name } = s.removal;
      await api('api/friends/remove', { friend: id }, true);
      s.removing = { id, name };
      s.removal = null;
      await refresh();
    }),
  'connect-open': () => {
    s.open.add('connect');
    s.wiz.role = s.code && s.view.invite ? 'first' : null;
    s.wiz.code = '';
    delete s.links.code;
  },
  'connect-close': () => s.open.delete('connect'),
  'unhook-ask': () => (s.confirmUnhook = true),
  'unhook-cancel': () => (s.confirmUnhook = false),
  unhook: () =>
    run('unhook', async () => {
      await api('api/unhook', {}, true);
      s.confirmUnhook = false;
      await refresh();
    }),
  more: showMore,
  kind: (el) => {
    const kind = el.dataset.kind;
    const sort = sortsFor(s.library, kind).some(([v]) => v === s.filters.sort) ? s.filters.sort : 'new';
    s.filters = { ...s.filters, kind, genre: '', sort };
    s.shown = PAGE;
  },
  'clear-filters': () => {
    s.filters = { ...s.filters, q: '', genre: '', decade: '', kid: false, from: '' };
    s.shown = PAGE;
  },
  'welcome-close': () => (s.welcome = false),
  'dismiss-error': () => (s.error = s.lost = null),
  reload: () => (s.auth?.state === 'in' ? refresh() : start()),
  setup: () => {
    s.cred.error = newPasswordProblem();
    if (s.cred.error) return;
    return credCall('setup', 'api/auth/setup', { user: s.cred.user.trim(), password: s.cred.password }, loggedIn);
  },
  login: () => credCall('login', 'api/auth/login', { user: s.cred.user.trim(), password: s.cred.password }, loggedIn),
  forgot: () => {
    s.forgot = 'ask';
    s.cred = blankCred(s.cred.user);
  },
  'forgot-back': () => {
    s.forgot = null;
    s.cred = blankCred();
  },
  'forgot-send': () =>
    credCall('forgot-send', 'api/auth/forgot', {}, () => {
      s.forgot = 'code';
      toast("A code is in MediaPeer's log.");
    }),
  recover: () => {
    s.cred.error = s.cred.code.trim() ? newPasswordProblem() : 'Type the code from the log.';
    if (s.cred.error) return;
    return credCall('recover', 'api/auth/recover', { code: s.cred.code, password: s.cred.password }, async () => {
      s.forgot = null;
      await loggedIn();
      toast(`Password changed. Your username is ${s.auth.user}. Anywhere else you were logged in is logged out.`);
    });
  },
  password: () => {
    s.cred.error = s.cred.current ? newPasswordProblem() : 'Type your current password.';
    if (s.cred.error) return;
    return credCall('password', 'api/auth/password', { current: s.cred.current, password: s.cred.password }, async () => {
      s.cred = blankCred();
      s.open.delete('password');
      toast('Password changed. Anywhere else you were logged in is logged out.');
    });
  },
  logout: () =>
    run('logout', async () => {
      await api('api/auth/logout', {});
      location.reload();
    }),
  'arr-open': (el) => {
    const which = el.dataset.which;
    if (s.arrForm?.which === which) return (s.arrForm = null);
    const state = s.view.arr[which];
    const on = state.state === 'set-up';
    s.arrForm = { which, phase: on ? 'editing' : 'finding', found: null, url: on ? (state.url ?? '') : '', key: '', folder: null, missing: null, savesAt: null, error: null };
    if (!on) findArr(which);
  },
  'arr-close': () => (s.arrForm = null),
  'arr-connect': () =>
    run('arr-connect', async () => {
      const f = s.arrForm;
      f.error = null;
      // An empty folder lets MediaPeer find it again, as after the Docker fix.
      const body = { which: f.which, url: f.url.trim(), key: f.key.trim(), ...(f.folder?.trim() && { saveRootOnArr: f.folder.trim() }) };
      // A failed check answers 400 {ok: false, error, needs?, path? | roots, tried, inShare}.
      const res = await api('api/arr/connect', body).catch((e) => ({ ...e.json, ok: false, error: e.message }));
      if (res.ok !== false) {
        f.phase = 'saved';
        f.key = '';
        f.savesAt = res.arr?.savesAt ?? null;
        return refresh();
      }
      // Once asked, the folder question stays: filled in with the folder MediaPeer checked, when the answer says.
      f.missing = res.tried ? { roots: res.roots, tried: res.tried, inShare: res.inShare } : null;
      if (res.needs === 'saveRootOnArr') f.folder ??= res.path ?? '';
      f.error = res.error;
    }),
  'arr-remove': () =>
    run('arr-remove', async () => {
      const which = s.arrForm.which;
      await api('api/arr/remove', { which });
      s.arrForm = null;
      toast(`${ARR_NAMES[which]} removed. Copies it already manages stay where they are.`);
      await refresh();
    }),
};

const RERENDERS_ITSELF = new Set(['more', 'seasons', 'release', 'copy-code', 'copy', 'feedback', 'fb-open', 'fb-copy']);

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-a]');
  if (!el || el.disabled) return;
  const a = el.dataset.a;
  const done = actions[a]?.(el);
  if (!(done instanceof Promise) && !RERENDERS_ITSELF.has(a)) render();
});

// Esc skips the tour, unless a dialog is open, whose own Esc closes it.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || s.tour === null || document.querySelector('dialog[open]')) return;
  tourStop();
  render();
});

document.addEventListener('submit', (e) => {
  const form = e.target.closest('[data-form]');
  if (!form) return;
  e.preventDefault();
  if (!(actions[form.dataset.form]() instanceof Promise)) render();
});

// Turning Tailscale-only on is refused unless this page is open over Tailscale: the refusal shows in the card.
function setAccess(tailscaleOnly) {
  s.accessError = null;
  s.view.access = { tailscaleOnly };
  return run('set:access', async () => {
    try {
      await api('api/settings', { access: { tailscaleOnly } });
    } catch (e) {
      if (e.status !== 409) throw e;
      s.accessError = e.message;
      return refresh();
    }
    toast(tailscaleOnly ? 'On. This page now opens only over Tailscale.' : 'Off. Anyone on your home network can reach the login.');
    await refresh();
  });
}

function saveSetting(key, change, message) {
  if (change.protect) s.view.protect = { ...s.view.protect, ...change.protect };
  if (change.save) s.view.saving.settings = { ...s.view.saving.settings, ...change.save };
  return run(key, async () => {
    const next = await api('api/settings', change).catch(async (e) => {
      await refresh();
      throw e;
    });
    s.view.protect = next.protect;
    s.view.saving.settings = next.save;
    if (message) toast(message);
    await refresh();
  });
}

function settingValue(el) {
  const field = el.dataset.set;
  if (el.type === 'checkbox') return el.checked;
  if (field === 'save.limitBytes') return el.value === 'null' ? null : Number(el.value);
  if (field === 'save.freeFloor') return Number(el.value);
  return el.value;
}

document.addEventListener('change', (e) => {
  const el = e.target;
  const d = el.dataset;
  if (d.fbKind) {
    s.feedback.kind = d.fbKind;
    paintFeedback();
  } else if (el.id === 'fb-include') {
    s.feedback.include = el.checked;
    paintFeedback();
  } else if (d.mode) {
    saveSetting('set:mode', { save: d.mode === 'save' ? { mode: 'save', enabled: true } : { mode: 'ask' } }, 'Saved.');
  } else if (d.place) {
    s.place = { ...placePicks(s), [d.place]: el.value };
    render();
  } else if (d.set === 'access.tailscaleOnly') {
    setAccess(el.checked);
  } else if (d.set) {
    const [part, field] = d.set.split('.');
    saveSetting(`set:${d.set}`, { [part]: { [field]: settingValue(el) } }, 'Saved.');
  } else if (d.who !== undefined) {
    const userIds = [...document.querySelectorAll('[data-who]')].filter((x) => x.checked).map((x) => x.dataset.who);
    saveSetting('set:who', { protect: { userIds } }, 'Saved.');
  } else if (d.share !== undefined) {
    const sharedLibraryIds = [...document.querySelectorAll('[data-share]')].filter((x) => x.checked).map((x) => x.dataset.share);
    s.view.server.sharedLibraryIds = sharedLibraryIds;
    run('sharing', async () => {
      await api('api/sharing', { sharedLibraryIds }).catch(async (e) => {
        await refresh();
        throw e;
      });
      toast('Saved. Your friend sees the ticked libraries from the next sync.');
      await refresh();
    });
  } else if (d.wshare !== undefined) {
    s.wiz.share = el.checked ? [...s.wiz.share, d.wshare] : s.wiz.share.filter((id) => id !== d.wshare);
    render();
  } else if (d.g !== undefined) {
    s.group[d.g] = el.value;
    render();
  } else if (d.w) {
    s.wiz[d.w] = el.value;
    if (el.tagName === 'SELECT') render();
  } else if (d.f) {
    s.filters = { ...s.filters, [d.f]: el.type === 'checkbox' ? el.checked : el.value };
    s.shown = PAGE;
    renderResults();
  }
});

document.addEventListener('input', (e) => {
  const el = e.target;
  if (el.id === 'fb-text') {
    s.feedback.text = el.value;
    paintFeedbackFoot();
  } else if (el.id === 'f-q') {
    s.filters = { ...s.filters, q: el.value };
    s.shown = PAGE;
    renderResults();
  } else if (el.dataset.g !== undefined) {
    s.group[el.dataset.g] = el.value;
    // On the start page each field's check shows as it is typed.
    if (el.closest('[data-form="group-start"]')) {
      startEdited();
      render();
    }
  } else if (el.dataset.w && el.tagName === 'INPUT') {
    s.wiz[el.dataset.w] = el.value;
  } else if (el.dataset.c) {
    s.cred[el.dataset.c] = el.value;
  } else if (el.dataset.r && s.arrForm) {
    s.arrForm[el.dataset.r] = el.value;
  }
});

document.addEventListener(
  'error',
  (e) => {
    if (!(e.target instanceof HTMLImageElement) || !e.target.dataset.poster) return;
    // A loaded poster that failed after all: its name shows, and it is tried again later.
    s.posters.failed(e.target.dataset.poster);
    e.target.insertAdjacentHTML('afterend', posterMark(e.target.dataset.poster));
    const mark = e.target.nextElementSibling;
    e.target.remove();
    posterObserver?.observe(mark);
  },
  true,
);

$('seasons').addEventListener('close', () => {
  s.picker = null;
  s.error = null;
  render();
});

// Cancel drops the draft; closing it any other way keeps it for next time.
$('feedback').addEventListener('close', () => {
  if ($('feedback').returnValue === 'cancel') s.feedback = null;
});

$('release').addEventListener('close', () => {
  s.releasing = null;
  s.releaseError = null;
  render();
});

window.addEventListener('hashchange', () => {
  if (!s.view) return;
  s.route = routeOf(s.view, location.hash);
  if (s.tour !== null && s.route !== tourRoute(s)) tourStop();
  // Walk through setup again starts at its first step each time it is opened.
  if (s.route === 'setup') [s.replay, s.replayAsk] = [0, null];
  s.error = null;
  failed.clear();
  s.confirmUnhook = false;
  s.removal = null;
  s.place = null;
  s.arrForm = null;
  s.accessError = null;
  if (s.route !== 'library') s.welcome = false;
  render();
  schedule();
  $('view').scrollTop = 0;
  window.scrollTo(0, 0);
});

start();
