// The friends' library: search, filters, sort, the poster grid and the season dialog. With several friends, a From
// filter and each title's friends on its tile (GET /api/library: friends, and each title's from).
import { notSharedLines } from './quality.js';
import { andList, busyBtn, bytes, canSave, cap, diskPicture, esc, fmt, friendName, measured, nameOf, pill, plural, poster, serverLabel, several, whoseHtml } from './ui.js';

const FAMILY = new Set(['G', 'PG', 'TV-Y', 'TV-Y7', 'TV-Y7-FV', 'TV-G', 'TV-PG']);
const DECADES = ['2020s', '2010s', '2000s', '1990s', 'Older'];

function roomCard(v) {
  if (!v.saving.folderSet) return `<div class="card room"><span class="grow">No folder for saved copies is set, so titles can't be saved yet. Set one in MediaPeer's container settings.</span></div>`;
  return `<div class="card room">${measured(v.saving) ? diskPicture(v) : `<p class="can">${canSave(v)}</p>`}<a class="more-link" href="#settings">Change in Settings</a></div>`;
}

const fold = (t) => t.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const decadeOf = (y) => (!y ? '' : y >= 2020 ? '2020s' : y >= 2010 ? '2010s' : y >= 2000 ? '2000s' : y >= 1990 ? '1990s' : 'Older');
export const episodesOf = (show) => show.seasons.reduce((n, x) => n + x.episodes, 0);
const sizeOf = (parts) => (parts.every((p) => p.sizeBytes !== undefined) && parts.length ? parts.reduce((n, p) => n + p.sizeBytes, 0) : undefined);

const SORTS = {
  new: (a, b) => b.added.localeCompare(a.added),
  az: (a, b) => a.title.localeCompare(b.title),
  year: (a, b) => (b.year ?? 0) - (a.year ?? 0),
  rate: (a, b) => (b.rating ?? 0) - (a.rating ?? 0),
  small: (a, b) => smallKey(a) - smallKey(b),
};
const smallKey = (t) => (t.seasons ? episodesOf(t) : (t.sizeBytes ?? Infinity));

// The sorts that mean something for these titles: a rating or a file size only when the friend's server sends one.
export function sortsFor(lib, kind) {
  const all = kind === 'shows' ? lib.shows : lib.movies;
  const rated = all.some((t) => t.rating !== undefined);
  const sized = kind === 'shows' || all.some((t) => t.sizeBytes !== undefined);
  return [
    ['new', 'Newest added'],
    ['az', 'Title A–Z'],
    ['year', 'Release year'],
    ...(rated ? [['rate', 'Highest rated']] : []),
    ...(sized ? [['small', kind === 'shows' ? 'Fewest episodes' : 'Smallest file']] : []),
  ];
}

// The From filter picks one friend; a friend no longer in the library (removed since) picks none.
const fromOf = (lib, f) => (f.from && lib.friends.some((x) => x.id === f.from) ? f.from : '');
// "Alex", "Alex and Riley" ("Alex or Riley" for where a copy comes from): the friends a title comes from, named only
// when there are several friends.
const fromNames = (lib, t, or = false) => {
  const names = lib.friends.filter((x) => t.from.includes(x.id)).map((x) => esc(nameOf(x)));
  return or && names.length > 1 ? `${names.slice(0, -1).join(', ')} or ${names.at(-1)}` : andList(names);
};

export function filterTitles(lib, f) {
  const all = f.kind === 'shows' ? lib.shows : lib.movies;
  const q = fold(f.q.trim());
  const from = fromOf(lib, f);
  const list = all.filter(
    (t) =>
      (!q || fold(t.title).includes(q)) &&
      (!f.genre || (t.genres ?? []).includes(f.genre)) &&
      (!f.decade || decadeOf(t.year) === f.decade) &&
      (!f.kid || FAMILY.has(t.officialRating)) &&
      (!from || t.from.includes(from)),
  );
  const by = SORTS[f.sort] ?? SORTS.new;
  return { list: list.sort((a, b) => by(a, b) || a.title.localeCompare(b.title)), total: all.length };
}

export function library(s) {
  const v = s.view;
  const f = esc(friendName(v));
  const fs = whoseHtml(v);
  const sv = serverLabel(s);
  const hi = s.welcome
    ? `<div class="okbox hi"><div class="head"><span class="grow"><h2>You're all set: these are now in your ${sv}</h2><span>${plural(v.titles.movies, 'movie')} and ${plural(v.titles.shows, 'show')} from ${f}, ready to play from your TV, phone or browser. Here's the newest. Have a look around.</span></span><button class="q" data-a="welcome-close" aria-label="Close">✕</button></div></div>`
    : '';
  const head = `${hi}<h1>${cap(whoseHtml(v))} library</h1><p class="sub">What ${f} ${several(v) ? 'have' : 'has'} and you don't. It already plays in your ${sv}. Save one to keep your own copy.</p>${notSharedLines(s)}${roomCard(v)}`;
  if (!s.library) return `<div class="scr">${head}<p class="mut">Loading ${fs} titles…</p></div>`;
  const lib = s.library;
  const fl = s.filters;
  const all = fl.kind === 'shows' ? lib.shows : lib.movies;
  const genres = [...new Set(all.flatMap((t) => t.genres ?? []))].sort();
  const aged = all.some((t) => t.officialRating !== undefined);
  const opt = (value, current, label) => `<option value="${esc(value)}"${current === value ? ' selected' : ''}>${esc(label)}</option>`;
  const sorts = sortsFor(lib, fl.kind);
  const chip = (id, label) => `<button class="chip${fl.kind === id ? ' on' : ''}" data-a="kind" data-kind="${id}" aria-pressed="${fl.kind === id}">${label}</button>`;
  const field = (grow, label, control) => `<label class="field" style="flex:${grow}"><span class="lab">${label}</span>${control}</label>`;
  const bar = `<div class="card filters">
  ${field('2 1 220px', 'Search', `<input class="inp" id="f-q" type="search" value="${esc(fl.q)}" placeholder="Title…" autocomplete="off">`)}
  ${genres.length ? field('1 1 150px', 'Genre', `<select id="f-genre" data-f="genre">${opt('', fl.genre, 'All genres')}${genres.map((g) => opt(g, fl.genre, g)).join('')}</select>`) : ''}
  ${lib.friends.length > 1 ? field('1 1 130px', 'From', `<select id="f-from" data-f="from">${opt('', fromOf(lib, fl), 'All')}${lib.friends.map((x) => opt(x.id, fromOf(lib, fl), nameOf(x))).join('')}</select>`) : ''}
  ${field('1 1 130px', 'Decade', `<select id="f-decade" data-f="decade">${opt('', fl.decade, 'Any year')}${DECADES.map((d) => opt(d, fl.decade, d)).join('')}</select>`)}
  ${field('1 1 170px', 'Sort', `<select id="f-sort" data-f="sort">${sorts.map(([k, l]) => opt(k, fl.sort, l)).join('')}</select>`)}
  ${aged ? `<label class="check kid"><input type="checkbox" id="f-kid" data-f="kid"${fl.kid ? ' checked' : ''}><span>Family-friendly</span></label>` : ''}
  </div>`;
  return `<div class="scr">${head}
  <div class="chips">${chip('movies', `Movies · ${fmt(lib.movies.length)}`)}${chip('shows', `Shows · ${fmt(lib.shows.length)}`)}</div>${bar}
  <div id="lib-results" class="stack">${libraryResults(s)}</div></div>`;
}

export function libraryResults(s) {
  const fl = s.filters;
  const { list, total } = filterTitles(s.library, fl);
  const filtered = fl.q.trim() || fl.genre || fl.decade || fl.kid || fromOf(s.library, fl);
  const noun = fl.kind === 'shows' ? 'show' : 'movie';
  const count = filtered ? `${plural(list.length, noun)} match, of ${fmt(total)}` : plural(total, noun);
  const shown = list.slice(0, s.shown);
  const tile = fl.kind === 'shows' ? showTile : movieTile;
  const more = list.length > shown.length ? `<div class="more"><button class="btn" data-a="more">Show more (${fmt(list.length - shown.length)} left)</button></div>` : '';
  return `<div class="resbar"><span class="mut" role="status">${count}</span>${filtered ? '<button class="btn slim" data-a="clear-filters">Clear filters</button>' : ''}</div>
  ${list.length ? `<div class="posters">${shown.map((t) => tile(s, t)).join('')}</div>${more}` : `<p class="mut">Nothing matches. Try clearing a filter.</p>`}`;
}

const COPY_BADGE = { none: 'Plays now', queued: 'Waiting to copy', copying: 'Copying', 'waiting-space': 'Waiting for space', failed: 'Copy failed', saved: '✓ Saved', 'handed-over': '✓ Saved' };

// The tile's line: year, rating, genre, and Lower quality for an older x265 re-encode (docs/reference.md, "Quality bar").
function meta(t, extra) {
  return [t.year, t.rating !== undefined ? `★ ${t.rating.toFixed(1)}` : '', t.genres?.[0] ? esc(t.genres[0]) : '', extra, t.lowerQuality ? 'Lower quality' : ''].filter(Boolean).join(' · ');
}

function art(s, key, title, badge) {
  return `<div class="art">${poster(s, key)}<span class="ph">${esc(title)}</span><span class="pill">${esc(badge)}</span></div>`;
}

const fromLine = (s, t) => (s.library.friends.length > 1 ? `<span class="mut meta">From ${fromNames(s.library, t)}</span>` : '');

function movieTile(s, m) {
  const action =
    m.copy === 'none'
      ? s.view.saving.folderSet
        ? busyBtn(s, `save:${m.key}`, m.sizeBytes ? `Save · ${bytes(m.sizeBytes)}` : 'Save', 'Saving…', `data-a="save" data-key="${esc(m.key)}"`)
        : ''
      : m.copy === 'saved' || m.copy === 'handed-over'
        ? pill('ok', '✓ Saved')
        : pill(m.copy === 'failed' ? 'bad' : m.copy === 'waiting-space' ? 'warn' : 'acc', COPY_BADGE[m.copy]);
  return `<div class="post">${art(s, m.key, m.title, COPY_BADGE[m.copy])}<b>${esc(m.title)}</b><span class="mut meta">${meta(m)}</span>${fromLine(s, m)}${action}</div>`;
}

function showTile(s, sh) {
  const eps = episodesOf(sh);
  const saved = sh.savedEpisodes;
  const badge = saved >= eps && eps > 0 ? '✓ Saved' : saved > 0 ? `${fmt(saved)} saved` : 'Plays now';
  const action = s.view.saving.folderSet && eps > 0 ? `<button class="btn pri" data-a="seasons" data-key="${esc(sh.key)}"${s.busy ? ' disabled' : ''}>Save episodes…</button>` : '';
  return `<div class="post">${art(s, sh.key, sh.title, badge)}<b>${esc(sh.title)}</b><span class="mut meta">${meta(sh, plural(eps, 'episode'))}</span>${fromLine(s, sh)}${action}</div>`;
}

export function seasonDialog(s) {
  const sh = s.library?.shows.find((x) => x.key === s.picker);
  if (!sh) return '';
  const size = (parts) => {
    const b = sizeOf(parts);
    return b === undefined ? '' : ` · ${bytes(b)}`;
  };
  const row = (label, parts, season, primary) =>
    `<div class="row"><span class="grow"><b>${label}</b><br><span class="mut">${plural(parts.reduce((n, p) => n + p.episodes, 0), 'episode')}${size(parts)}</span></span>${busyBtn(
      s,
      `save-show:${sh.key}:${season}`,
      primary ? 'Save all' : 'Save',
      'Saving…',
      `type="button" data-a="save-show" data-key="${esc(sh.key)}" data-season="${season}"`,
      primary ? 'btn pri' : 'btn',
    )}</div>`;
  const seasons = [...sh.seasons].sort((a, b) => a.season - b.season);
  return `<form method="dialog" class="dlg">
  <div class="head"><h1 id="seasons-title">Save ${esc(sh.title)}</h1><button class="q" value="close" aria-label="Close">✕</button></div>
  <p class="mut">Copies come from ${s.library.friends.length > 1 ? fromNames(s.library, sh, true) : esc(friendName(s.view))} one at a time and go to your server. ${canSave(s.view)}.</p>
  ${s.error ? `<div class="badbox" role="alert"><span>${esc(s.error)}</span></div>` : ''}
  <div>${seasons.length > 1 ? row('Whole show', seasons, '', true) : ''}${seasons.map((x) => row(x.season === 0 ? 'Specials' : `Season ${x.season}`, [x], String(x.season), seasons.length === 1)).join('')}</div>
  </form>`;
}
