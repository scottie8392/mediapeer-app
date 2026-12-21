// Pure renderers: page state in, HTML string out. app.js owns fetching, events and the DOM; Node tests import these files.
// This one holds the page state, the routes and the frame around each screen; each screen has its own file.
import { FEEDBACK_LINK } from './feedback.js';
import { foldersChecking } from './folders.js';
import { home } from './home.js';
import { anyRunning } from './jobs.js';
import { kept } from './kept.js';
import { qualityPage } from './quality.js';
import { replay } from './replay.js';
import { library } from './library.js';
import { settings, sharing } from './settings.js';
import { authScreen, countsIn, inSetup, phaseOf, wizard } from './setup.js';
import { signedIn, signingIn } from './tailscale.js';
import { blankGroup } from './group.js';
import { esc, friendsOf, friendPill, MARK, several, whose } from './ui.js';
import { posterLoader } from './posters.js';

export const PAGE = 50;

export function initialState() {
  return {
    view: null,
    route: 'home',
    now: Date.now(),
    library: null,
    libraries: null,
    users: null,
    code: null,
    // Link checks (POST /api/link/check) by friend id, and 'code' for the MediaPeer of a code being typed in.
    links: {},
    // Remove…: the friend asked about, with what removing them takes away once read; the friend being removed.
    removal: null,
    removing: null,
    wiz: { step: 0, finding: false, found: null, pick: 0, manual: false, kind: 'emby', url: '', user: '', password: '', setupLibraries: null, share: [], adopt: null, role: null, code: '', movieLibraryId: '', tvLibraryId: '', keeping: false, later: new Set(), arrFound: {} },
    filters: { kind: 'movies', q: '', genre: '', decade: '', kid: false, sort: 'new', from: '' },
    shown: PAGE,
    // Each long list's search and how far it shows (ui.js, longList), by its key.
    lists: {},
    picker: null,
    posters: posterLoader(),
    place: null,
    open: new Set(),
    // The Quality check's Fix it was pressed: its second screen shows until Continue (quality.js).
    trashFixed: false,
    // Walk through setup again (#setup, replay.js): the step on screen.
    replay: 0,
    // Its testing box's confirm on screen: 'login' or 'quality' (replay.js), or null.
    replayAsk: null,
    // The tour after it (tour.js): the stop on screen, or null; and the stop a skipped tour resumes at, kept in this
    // browser (app.js), or null.
    tour: null,
    tourLeft: null,
    confirmUnhook: false,
    welcome: false,
    busy: null,
    // When the press under way started, and when the view was read: the seconds a wait shows count from them.
    busySince: null,
    viewAt: null,
    error: null,
    lost: null,
    auth: null,
    cred: blankCred(),
    // Forgot the login: null, 'ask' (before a code is in the log) or 'code' (type it in).
    forgot: null,
    arrForm: null,
    accessError: null,
    releasing: null,
    releaseError: null,
    feedback: null,
    // The group screens' fields and confirms (group.js).
    group: blankGroup(),
    // Jobs whose end the page has acted on (app.js), by id.
    seenJobs: new Set(),
  };
}

// The fields of the login, first-visit and change-password forms (never on screen together), the error shown in the
// form, and until when a wrong-password wait lasts.
export const blankCred = (user = '') => ({ user, password: '', again: '', current: '', code: '', error: null, waitUntil: 0 });

export function navFor(view) {
  const library = several(view) ? ['library', "Friends' library", 'Library'] : ['library', `${whose(view)} library`, whose(view)];
  const quality = view.quality ? [['quality', 'Quality', 'Quality']] : [];
  const all = [['home', 'Home', 'Home'], library, ['kept', 'Kept safe', 'Kept'], ['sharing', 'Sharing', 'Sharing'], ...quality, ['settings', 'Settings', 'Settings']];
  return friendsOf(view).length && view.titles.writing ? all : all.filter(([id]) => ['home', 'sharing', 'quality', 'settings'].includes(id));
}

export function routeOf(view, hash) {
  const id = String(hash ?? '').replace(/^#/, '');
  // #setup: Walk through setup again, from Settings or typed in; not in the nav.
  return id === 'setup' || navFor(view).some(([r]) => r === id) ? id : 'home';
}

export function needsPoll(view) {
  if (!view) return false;
  // A code out: the friend who types it in shows up by itself.
  if (view.invite || !signedIn(view) || foldersChecking(view)) return true;
  const friends = friendsOf(view);
  if (friends.length && (friends.some((f) => f.online === null) || !view.lastSync)) return true;
  // Setup goes on while the first sync with the friend reads their library; the counts show once it is done.
  if (phaseOf(view) === 'add' && !countsIn(view)) return true;
  return view.kept.some((r) => r.copy.state === 'queued' || r.copy.state === 'copying');
}

// How long until the page reads its view again, or 0 for not at all: every second while a job runs, so its count moves;
// every 3 s while Tailscale signs in, Home shows a sync under way, or Home or Kept safe shows a copy's bar moving;
// soon while something else is under way, and every 15 s on Home and Kept safe, so a heart shows there within about a
// minute of MediaPeer acting on it.
export function pollEvery(view, route) {
  if (anyRunning(view)) return 1_000;
  if (view && signingIn(view)) return 3_000;
  if (view?.syncing && phaseOf(view) === 'app' && route === 'home') return 3_000;
  if (view?.copyRun && phaseOf(view) === 'app' && (route === 'home' || route === 'kept')) return 3_000;
  if (needsPoll(view)) return 10_000;
  return view && phaseOf(view) === 'app' && (route === 'home' || route === 'kept') ? 15_000 : 0;
}

// The login or first-visit screen shows until GET /api/auth says logged in, and again after any 401 {login: true}.
const loggedOut = (s) => s.auth !== null && s.auth.state !== 'in';

export function renderSide(s) {
  const brand = `<div class="brand">${MARK}MediaPeer</div>`;
  if (loggedOut(s)) return brand;
  if (!s.view || inSetup(s)) return `${brand}<div class="foot">${FEEDBACK_LINK}<span>Setup</span></div>`;
  const links = navFor(s.view).map(([id, label]) => `<a class="nav${s.route === id ? ' on" aria-current="page' : ''}" href="#${id}">${esc(label)}</a>`).join('');
  return `${brand}${links}<div class="foot">${FEEDBACK_LINK}${friendPill(s.view, true)}</div>`;
}

export function renderTabs(s) {
  if (loggedOut(s) || !s.view || inSetup(s)) return '';
  return navFor(s.view).map(([id, , short]) => `<a class="tab${s.route === id ? ' on" aria-current="page' : ''}" href="#${id}">${esc(short)}</a>`).join('');
}

export function renderError(s) {
  if (loggedOut(s)) return '';
  const message = s.error ?? (s.view ? s.lost : null);
  return message ? `<span class="grow">${esc(message)}</span><button class="q" data-a="dismiss-error" aria-label="Close">✕</button>` : '';
}

export function renderMain(s) {
  if (loggedOut(s)) return authScreen(s);
  if (!s.view && s.lost) return `<div class="scr"><div class="badbox"><b>MediaPeer did not answer</b><span>${esc(s.lost)}</span><div><button class="btn" data-a="reload">Try again</button></div></div></div>`;
  if (!s.view) return `<div class="scr"><p class="mut">Loading MediaPeer…</p></div>`;
  if (inSetup(s)) return wizard(s);
  // The sidebar, with its Send feedback, is hidden on a phone: there it sits at the end of each screen.
  return `${{ home, library, kept, sharing, quality: qualityPage, settings, setup: replay }[s.route](s)}<p class="fb-phone">${FEEDBACK_LINK}</p>`;
}
