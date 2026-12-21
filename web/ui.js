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

// The friends, in the order they were connected (GET /api/view). A name is shown capitalized, whatever case the friend's
// MediaPeer reports it in.
export const friendsOf = (view) => view?.friends ?? [];
// A friend connected by code while this MediaPeer is in a group they haven't joined: the link you shared went with the
// move to the group's network, so they are waiting to join, not offline (group.js outsideRow).
export const outsideGroup = (view, f) => Boolean(view?.group && !view.group.arriving && !f.member);
export const several = (view) => friendsOf(view).length > 1;
export const nameOf = (friend) => cap(friend.name);
// The friends as one sentence names them: the one friend, "your friends" for several, "your friend" before the first.
export function friendName(view) {
  const [one, ...more] = friendsOf(view);
  return !one ? 'your friend' : more.length ? 'your friends' : nameOf(one);
}
// The same as an owner: "Alex's", "your friends'", "your friend's"; and as HTML, the name escaped and the ' as typed.
export const whose = (view) => `${friendName(view)}'${several(view) ? '' : 's'}`;
export const whoseHtml = (view) => `${esc(friendName(view))}'${several(view) ? '' : 's'}`;
// "If Alex deletes one", "If your friends delete one".
export const friendDeletes = (view) => `${friendName(view)} ${several(view) ? 'delete' : 'deletes'}`;
// "Alex", "Alex and Sam", "Alex, Sam and Riley".
export const andList = (names) => (names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

// How long a copy has left at its speed.
export function timeLeft(seconds) {
  const min = Math.ceil(seconds / 60);
  if (min <= 1) return 'under a minute left';
  if (min < 60) return `${min} min left`;
  return `${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ''} left`;
}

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

// One friend by name; several as how many the last sync reached, such as "2 of 3 friends online".
// Friends not in your group yet are counted apart: they are not offline.
export function friendPill(view, short = false) {
  const all = friendsOf(view);
  const friends = all.filter((f) => !outsideGroup(view, f));
  const outside = all.length - friends.length;
  if (!friends.length && outside) {
    const [f] = all;
    return pill('warn', outside === 1 ? (short ? `${nameOf(f)} not in yet` : `${nameOf(f)} hasn't joined your group yet`) : `${fmt(outside)} friends not in your group yet`, true);
  }
  if (!friends.length) return view.invite ? pill('warn', 'Waiting for your friend', true) : '';
  if (friends.length === 1) {
    const [f] = friends;
    if (f.online === true) return pill('ok', short ? `${nameOf(f)} online` : `${nameOf(f)} is online`, true);
    if (f.online === false) return pill('bad', short ? `${nameOf(f)} offline` : `${nameOf(f)} is offline`, true);
    return pill('warn', `Checking ${nameOf(f)}…`, true);
  }
  const online = friends.filter((f) => f.online === true).length;
  if (friends.every((f) => f.online === null)) return pill('warn', 'Checking friends…', true);
  if (online === friends.length) return pill('ok', `${fmt(online)} friends online`, true);
  return pill(online ? 'warn' : 'bad', `${fmt(online)} of ${fmt(friends.length)} friends online`, true);
}

// Seconds as a wait shows them: 12 s, 1 min 05 s.
export function clockText(ms) {
  const sec = Math.floor(ms / 1000);
  return sec < 60 ? `${sec} s` : `${Math.floor(sec / 60)} min ${String(sec % 60).padStart(2, '0')} s`;
}

// A button that says what it is doing while its press runs, and from the first second how long (app.js redraws each
// second while a press runs).
export const busyBtn = (s, key, label, busyLabel, attrs = '', cls = 'btn pri') => {
  const ms = s.busy === key && s.busySince ? s.now - s.busySince : 0;
  return `<button class="${cls}" ${attrs}${s.busy ? ' disabled' : ''}>${esc(s.busy === key ? busyLabel : label)}${ms >= 1000 ? ` <span class="clock">${clockText(ms)}</span>` : ''}</button>`;
};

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

// A long list on any tab (owner, 2026-12-21): the first 50, a search box, and Show 50 more, so no tab ever draws
// thousands of rows at once. key: the list's own, which keeps what was typed and how far it shows while the page
// redraws (s.lists). text: what the search matches in an item. A list of 50 or fewer draws whole, with no box.
export const LIST_PAGE = 50;
export function longList(s, key, items, text, row) {
  if (items.length <= LIST_PAGE) return items.map(row).join('');
  const l = s.lists[key] ?? { q: '', shown: LIST_PAGE };
  const q = l.q.trim().toLowerCase();
  const found = q ? items.filter((i) => text(i).toLowerCase().includes(q)) : items;
  const shown = found.slice(0, l.shown);
  const box = `<input class="inp list-q" id="list-q-${esc(key)}" type="search" data-list="${esc(key)}" value="${esc(l.q)}" placeholder="Search ${fmt(items.length)}…" aria-label="Search this list" autocomplete="off">`;
  const none = q && !found.length ? `<p class="mut">Nothing here matches “${esc(l.q.trim())}”.</p>` : '';
  const more = found.length > shown.length ? `<div class="btns list-more"><button class="btn slim" data-a="list-more" data-key="${esc(key)}">Show 50 more</button><span class="mut">${fmt(shown.length)} of ${fmt(found.length)}</span></div>` : '';
  return `${box}${shown.map(row).join('')}${none}${more}`;
}
