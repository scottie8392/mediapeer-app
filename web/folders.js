// Whether the media server sees MediaPeer's folder (GET /api/view's folders), and how to fix it when it does not:
// a setup step before pairing, and a row with the same help in Health.
import { FEEDBACK_LINK } from './feedback.js';
import { busyBtn, check, esc, pill, serverLabel, whoseHtml } from './ui.js';

export const foldersFound = (view) => view.folders.state === 'found';

// Still looking: the page reads the view again soon.
export const foldersChecking = (view) => view.server.state === 'linked' && view.folders.state === 'unchecked' && !view.folders.error;

const checkAgain = (s, cls = 'btn pri') => busyBtn(s, 'folders-check', 'Check again', 'Checking…', 'data-a="folders-check"', cls);
const code = (path) => `<code>${esc(path)}</code>`;
const inside = (folder) => `${folder === '/' ? '' : folder}/mediapeer`;
// The fix in Unraid's words, said in the words of docker-compose.yml.
const COMPOSE = `<p class="mut">Using docker compose? In a line under <code>volumes:</code>, the part before the colon is the <b>Host Path</b> and the part after it is the <b>Container Path</b>. MediaPeer's <b>Media share</b> is the part before <code>:/media</code> in its <code>docker-compose.yml</code>. After a change, run <code>docker compose up -d</code>.</p>`;

export function foldersStep(s) {
  const sv = serverLabel(s);
  const { folders } = s.view;
  if (folders.state === 'unchecked' && !folders.error) {
    return `<h1>Checking your ${sv} can see MediaPeer's folder</h1><div class="card">${check('wait', `Asking your ${sv}…`)}</div>`;
  }
  const help = foldersHelp(s);
  return `<h1>${folders.state === 'not-seen' ? `Your ${sv} can't see MediaPeer's folder` : folders.state === 'no-share' ? 'MediaPeer needs your media share' : `MediaPeer couldn't check its folder`}</h1>
  ${folders.state === 'unchecked' ? `<div class="badbox">${help}</div>` : help}<div class="btns">${checkAgain(s)}</div>`;
}

// What is wrong and how to fix it, for any state but found. A failed check's words go in a red box, which Health
// already is.
export function foldersHelp(s) {
  const sv = serverLabel(s);
  const { folders } = s.view;
  if (folders.state === 'unchecked') {
    return `<span>${esc(folders.error ?? `Your ${sv} has not been asked yet.`)}</span><span class="mut">If your ${sv} did not answer, check that it is running. Then check again.</span>`;
  }
  if (folders.state === 'no-share') {
    return `<p class="sub">Your friend's titles go in a folder MediaPeer makes in your media share, so your ${sv} can play them.</p>
    <ol class="tsteps"><li>In Unraid's <b>Docker</b> tab, click MediaPeer's icon, then <b>Edit</b>.</li>
    <li>Set <b>Media share</b> to the folder that holds your movies and TV: the same one you gave ${sv}, such as ${code('/mnt/user/media')}. Click <b>Apply</b>.</li></ol>
    ${COMPOSE}`;
  }
  const libs = folders.libraryPaths;
  if (libs.length === 0) return `<p class="sub">Your ${sv} has no libraries yet. Make your Movies and TV libraries in ${sv}, then check again.</p>`;
  const extra = folders.tried[0];
  const meanwhile = s.view.titles.writing ? `Until it can, ${whoseHtml(s.view)} titles don't update and nothing new is saved.` : `Nothing has been added to your ${sv}.`;
  return `<p class="sub">Your friend's titles go in a folder called ${code('mediapeer')} in MediaPeer's media share. Your ${sv} has to see that folder to play them. ${meanwhile}</p>
  <div class="card"><b>Your ${sv}'s libraries use</b>${libs.map((l) => `<span class="mut">${code(l)}</span>`).join('')}</div>
  <b>To fix it on Unraid</b>
  <ol class="tsteps"><li>In the <b>Docker</b> tab, click ${sv}'s icon, then <b>Edit</b>. Find the path whose <b>Container Path</b> starts the folders above, and note its <b>Host Path</b>, such as ${code('/mnt/user/media')}.</li>
  <li>Click MediaPeer's icon, then <b>Edit</b>. Set <b>Media share</b> to that Host Path and click <b>Apply</b>. MediaPeer restarts and checks again.</li></ol>
  ${extra ? `<p class="mut">Gave ${sv} your movies and TV as separate folders? In ${sv}'s <b>Edit</b>, click <b>Add another Path</b>: Container Path ${code(inside(extra))}, Host Path your media share followed by ${code('/mediapeer')}. Click <b>Apply</b>, then check again.</p>` : ''}
  ${COMPOSE}
  <p class="mut">Still stuck? ${FEEDBACK_LINK}</p>`;
}

// Health's row, and the help under it when the folder is not found.
export function foldersRow(s) {
  const sv = serverLabel(s);
  const { folders } = s.view;
  const value =
    folders.state === 'found'
      ? pill('ok', `${sv} sees it`)
      : folders.state === 'not-seen'
        ? pill('bad', `${sv} can't see it`)
        : folders.state === 'no-share'
          ? pill('bad', 'No media share')
          : pill('warn', folders.error ? "Couldn't check" : 'Checking…');
  return ["MediaPeer's folder", value];
}

export const foldersTrouble = (s) => (foldersFound(s.view) || foldersChecking(s.view) ? '' : `<div class="badbox">${foldersHelp(s)}<div>${checkAgain(s, 'btn')}</div></div>`);
