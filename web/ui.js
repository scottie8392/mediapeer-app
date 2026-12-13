// The pieces more than one screen uses: escaping and numbers, pills, posters, names, the disk picture, form parts.
import { posterUrl } from './posters.js';

export const MARK = '<svg class="mark" viewBox="0 0 34 22" aria-hidden="true"><circle cx="11" cy="11" r="10" fill="#ff7a59"/><circle cx="23" cy="11" r="10" fill="#ffc69a" style="mix-blend-mode:multiply"/><circle cx="23" cy="11" r="10" fill="none" stroke="#ff7a59" stroke-width="2"/></svg>';

export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
export const fmt = (n) => Number(n).toLocaleString('en-US');

export function bytes(n) {
  if (n === 0) return '0 GB';
  const [div, unit] = n >= 1e12 ? [1e12, 'TB'] : n >= 1e9 ? [1e9, 'GB'] : n >= 1e6 ? [1e6, 'MB'] : [1e3, 'KB'];
  return `${Number((n / div).toFixed(1))} ${unit}`;
}

export const plural = (n, word) => `${fmt(n)} ${word}${n === 1 ? '' : 's'}`;
export const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
export const pill = (tone, text, dot = false) => `<span class="pill ${tone}">${dot ? '<span class="dot"></span>' : ''}${esc(text)}</span>`;
export const kindName = (kind) => (kind === 'jellyfin' ? 'Jellyfin' : 'Emby');
export const day = (iso) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

// A tile's poster (posters.js): the <img> once it loaded, else a mark the page watches to load it when on screen.
export const poster = (s, key) => {
  const state = s.posters.status(key);
  if (state === 'none') return '';
  return state === 'ok' ? posterImg(key) : posterMark(key);
};
export const posterMark = (key) => `<span class="pw" data-poster="${esc(key)}"></span>`;
export const posterImg = (key) => `<img src="${esc(posterUrl(key))}" data-poster="${esc(key)}" alt="" decoding="async">`;

export function serverLabel(s) {
  const server = s.view?.server;
  if (server?.state === 'linked') return kindName(server.kind);
  const w = s.wiz;
  const found = w.found?.[w.pick];
  return kindName(w.manual || !found ? w.kind : found.kind);
}

// A name is shown capitalized, whatever case the friend's MediaPeer reports it in.
export const friendName = (view) => (view?.friend.state === 'paired' ? cap(view.friend.name) : 'your friend');

export function until(iso, now) {
  const min = Math.ceil((Date.parse(iso) - now) / 60_000);
  if (min <= 0) return null;
  return min < 60 ? `in ${plural(min, 'minute')}` : `in ${plural(Math.round(min / 60), 'hour')}`;
}

// roomBytes comes with the disk measurement; without both there is no room to show.
export const measured = (saving) => saving.disk !== undefined && saving.roomBytes !== undefined;

// How much more MediaPeer may save, in one line, the same on Settings, the library card and the season dialog.
// Settings shows the limit in the row right under it, so there a room that is the whole limit is said without its number.
export function canSave(v, limitShown = false) {
  if (!measured(v.saving)) return '<b>Drive not measured yet</b>';
  const { settings, roomBytes, stoppedBy } = v.saving;
  const full = stoppedBy === 'limit' ? 'limit reached' : 'drive nearly full';
  if (roomBytes <= 0) return `<b>Can't save more</b> · ${full}`;
  if (limitShown && stoppedBy === 'limit' && bytes(roomBytes) === bytes(settings.limitBytes)) return '<b>Can still save up to your limit</b>';
  return `<b>Can still save ${bytes(roomBytes)}</b>${stoppedBy === 'floor' ? ` · ${full}` : ''}`;
}

export const ARR_NAMES = { radarr: 'Radarr', sonarr: 'Sonarr' };
export const arrOn = (v, id) => v.arr[id].state === 'set-up';

export function friendPill(view, short = false) {
  const f = view.friend;
  if (f.state === 'waiting') return pill('warn', 'Waiting for your friend', true);
  if (f.state !== 'paired') return '';
  if (f.online === true) return pill('ok', short ? `${cap(f.name)} online` : `${cap(f.name)} is online`, true);
  if (f.online === false) return pill('bad', short ? `${cap(f.name)} offline` : `${cap(f.name)} is offline`, true);
  return pill('warn', `Checking ${cap(f.name)}…`, true);
}

export const busyBtn = (s, key, label, busyLabel, attrs = '', cls = 'btn pri') =>
  `<button class="${cls}" ${attrs}${s.busy ? ' disabled' : ''}>${esc(s.busy === key ? busyLabel : label)}</button>`;

export const check = (tone, text, icon = { ok: '✓', bad: '!', wait: '…' }[tone]) => `<div class="check"><span class="ic ${tone}">${icon}</span><span class="grow">${text}</span></div>`;

// Seconds left of a wrong-password wait.
export const waitLeft = (s) => Math.max(0, Math.ceil((s.cred.waitUntil - s.now) / 1000));
export const tooMany = (s) => `Too many tries. Wait ${plural(waitLeft(s), 'second')}.`;
export const formError = (message) => (message ? `<div class="badbox" role="alert"><span>${esc(message)}</span></div>` : '');

// One field of the login forms: its value lives in s.cred, so a redraw keeps what was typed.
export const credField = (s, id, field, label, type, autocomplete, hint = '') =>
  `<label class="lab" for="${id}">${label}</label><input class="inp" id="${id}" data-c="${field}" type="${type}" value="${esc(s.cred[field])}" autocomplete="${autocomplete}" required>${hint ? `<span class="mut">${hint}</span>` : ''}`;

export const LIB_TYPE = { movies: 'Movies', tvshows: 'Shows', mixed: 'Mixed' };

// The whole drive as one bar: Used (everything else), Copies, then Empty, ending in the striped part MediaPeer keeps
// empty. One legend line names the three parts once; one line under the bar says how much more can be saved.
// Settings and the library's card both show it.
export function diskPicture(v, limitShown = false, legendWhy = null) {
  const { disk, usedBytes, settings } = v.saving;
  const used = disk.size - disk.free;
  const saved = Math.min(usedBytes, used);
  const kept = Math.min(settings.freeFloor * disk.size, disk.free);
  const bar = [
    ['used', used - saved],
    ['saved', saved],
    ['empty', disk.free - kept],
    ['kept', kept],
  ]
    .filter(([, size]) => size > 0)
    .map(([id, size]) => `<i class="${id}" style="flex-grow:${((size / disk.size) * 100).toFixed(3)}"${id === 'kept' ? ' title="Always kept empty"' : ''}></i>`)
    .join('');
  const key = (id, label, size) => `<span class="key"><i class="${id}"></i>${label} <b>${bytes(size)}</b></span>`;
  return `<div class="disk">
  <span class="legend">${key('used', 'Used', used - saved)}${key('saved', 'Copies', saved)}${legendWhy ? `<span class="tail">${key('empty', 'Empty', disk.free)}${legendWhy.button}</span>` : key('empty', 'Empty', disk.free)}</span>${legendWhy ? legendWhy.text : ''}
  <span class="dbar" role="img" aria-label="Drive ${bytes(disk.size)}: used ${bytes(used - saved)}, copies ${bytes(saved)}, empty ${bytes(disk.free)}, of it always kept empty ${bytes(kept)}">${bar}</span>
  <p class="can">${canSave(v, limitShown)}</p></div>`;
}
