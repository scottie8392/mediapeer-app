// Setup's last step, "Keep Sam's titles safe", shown as soon as Add is pressed, with Add's progress on top: what
// MediaPeer keeps and copies, with the parts Settings has (keepChoice, whoList, limitRow, the Radarr and Sonarr form).
// Each part saves as it changes, as on Settings, and each can wait ("Set up later in Settings"). Continue finishes
// setup; "If Sam deletes one" is then Copy ahead unless Ask me after was picked or the part was put off.
import { fixUp, qualityBody } from './quality.js';
import { progressBlock, running } from './jobs.js';
import { canDelete, keepChoice } from './kept.js';
import { arrForm, limitRow, seesSaves, whoList } from './settings.js';
import { ARR_NAMES, arrOn, busyBtn, bytes, cap, check, esc, friendDeletes, serverLabel, whoseHtml } from './ui.js';

// The step is up from Add until Continue (wiz.keeping); the page looks for Radarr and Sonarr once (wiz.arrFound).
export function keepStep(s) {
  const v = s.view;
  const fs = whoseHtml(v);
  const sv = serverLabel(s);
  const adding = running(v, 'add');
  const top = adding ? progressBlock(s, 'add', adding.progress, adding) : check('ok', `${cap(whoseHtml(v))} titles are in your ${sv}.`);
  const folder = v.saving.folderSet;
  const disk = v.saving.disk;
  const parts = [
    part(s, 'keep', `If ${esc(friendDeletes(v))} one`, folder ? keepChoice(s, 'save', false) : noFolder),
    part(s, 'who', 'Whose hearts and watching count', `<p class="mut">MediaPeer keeps what the ticked people heart or are watching. To start, the people who run your ${sv} are ticked.</p>${whoList(s)}`),
    part(
      s,
      'room',
      'Drive space for copies',
      folder ? `${limitRow(s, { help: false })}<p class="mut">${disk ? `Your drive has ${bytes(disk.free)} empty. ` : ''}When copies reach the limit, MediaPeer stops copying and tells you. It never deletes anything to make room.</p>` : noFolder,
    ),
    ...(v.quality?.hidden?.length || v.quality?.trash?.arrs.length ? [part(s, 'quality', 'Quality check', qualityBody(s), { required: fixUp(s) })] : []),
    part(s, 'arrs', 'Radarr and Sonarr', `<p class="mut">If you use them, MediaPeer hands them the copies it keeps for good, so they are filed and named like your own.</p>${Object.keys(ARR_NAMES).map((id) => arrLine(s, id)).join('')}`),
  ];
  return `<h1>Keep ${fs} titles safe</h1>${top}
  <p class="sub">${canDelete(v)} Choose what MediaPeer keeps for you${adding ? ' while the titles are added' : ''}. You can change any of it later in Settings.</p>
  ${parts.join('')}
  <div class="btns">${busyBtn(s, 'keep-done', 'Continue', 'Saving…', `data-a="keep-done"${fixUp(s) ? ' disabled' : ''}`)}</div>`;
}

const noFolder = '<p class="mut">No folder for saved copies is set, so nothing is copied yet. Set one in MediaPeer\'s container settings.</p>';

// One part: its name and "Set up later in Settings"; once put off, one line that brings it back. required: no
// putting off (the Quality check while Radarr or Sonarr is short of the TRaSH minimum).
function part(s, id, title, body, { required = false } = {}) {
  if (required) return `<section class="card part" aria-label="${title}"><div class="row"><b class="grow">${title}</b><span class="mut">Needed to join a group</span></div>${body}</section>`;
  const later = s.wiz.later.has(id);
  const button = `<button type="button" class="btn slim" data-a="later" data-part="${id}">${later ? 'Set up now' : 'Set up later in Settings'}</button>`;
  return `<section class="card part${later ? ' later' : ''}" aria-label="${title}"><div class="row"><b class="grow">${title}</b>${later ? '<span class="mut">Later, in Settings</span>' : ''}${button}</div>${later ? '' : body}</section>`;
}

// Radarr or Sonarr: set up (and where it sees the saves folder), its form, skipped, or what the look found.
function arrLine(s, id) {
  const name = ARR_NAMES[id];
  if (s.arrForm?.which === id) return arrForm(s);
  if (arrOn(s.view, id)) return `${check('ok', `${name} is set up.`)}${seesSaves(name, s.view.arr[id].savesAt)}`;
  const skip = `<button type="button" class="btn slim" data-a="later" data-part="arr:${id}">Skip</button>`;
  if (s.wiz.later.has(`arr:${id}`)) return `<div class="row"><span class="grow mut">${name}: skipped.</span><button type="button" class="btn slim" data-a="later" data-part="arr:${id}">Set up now</button></div>`;
  const found = s.wiz.arrFound[id];
  if (found === undefined) return check('wait', `Looking for ${name}…`);
  if (!found.length) {
    return `<div class="row"><span class="grow">${name}: not found on this server.</span><button type="button" class="btn slim" data-a="arr-open" data-which="${id}">Type its address</button>${skip}</div>`;
  }
  return `<div class="row"><span class="grow">${name} found at <code>${esc(found[0])}</code></span><button type="button" class="btn pri slim" data-a="arr-use" data-which="${id}" data-url="${esc(found[0])}">Use this one</button>${skip}</div>`;
}
