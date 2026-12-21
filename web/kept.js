// Kept safe, its rows (Home shows some), the Keep safe choice (Settings shows it too) and Stream instead.
import { arrOn, busyBtn, bytes, cap, day, esc, fmt, friendDeletes, friendName, friendsOf, longList, nameOf, pill, plural, poster, serverLabel, several, timeLeft, until, whose, whoseHtml } from './ui.js';

const KIND = { forever: 'Kept for good', hearted: 'While hearted', watching: 'Until watched' };

const kindPill = (kind) => `<span class="pill kind">${KIND[kind]}</span>`;

export const isSaved = (copy) => copy.state === 'saved' || copy.state === 'handed-over';

const percent = (share) => Math.floor(share * 100);
const bar = (share) => `<span class="bar" role="img" aria-label="${percent(share)}% copied"><i style="width:${(share * 100).toFixed(1)}%"></i></span>`;
// Speed and time left, once the saver has measured a speed. about: the bytes left are partly an estimate.
const pace = (bytesPerSec, left, about = '') =>
  bytesPerSec === undefined ? '' : bytesPerSec === 0 ? ' · nothing arriving right now' : ` · ${bytes(bytesPerSec)}/s · ${about}${timeLeft(left / bytesPerSec)}`;

// Copies under way taken together (view.copyRun): on a show's card, its episodes; on Home, every copy. The bar fills by
// bytes once every size can be told, else by copies done.
export function runLine(run, noun) {
  const about = run.estimated ? 'about ' : '';
  const size = run.total ? ` · ${bytes(run.bytes)} of ${about}${bytes(run.total)}${pace(run.bytesPerSec, run.total - run.bytes, about)}` : '';
  return `<span class="run"><span class="mut">Copying ${plural(run.copies, noun)}: ${fmt(run.landed)} done${size}</span>${bar(run.total ? run.bytes / run.total : run.landed / run.copies)}</span>`;
}

// uhd: a title with no copy that only friends' 4K copies have, with Save 4K copies off (src/ask1080.ts).
function copyLine(copy, now, uhd) {
  switch (copy.state) {
    case 'none':
      if (uhd?.state === 'asked') return ['warn', `1080p on the way. ${uhd.note}`, ''];
      if (uhd?.state === 'failed') return ['', `Streams only (4K). MediaPeer couldn't ask for 1080p: ${uhd.error}`, ''];
      if (uhd) return ['', 'Streams only (4K)', ''];
      return ['', 'Not copied', ''];
    case 'queued':
      return ['acc', 'Waiting to copy', ''];
    case 'copying': {
      if (!copy.total) return ['acc', 'Copying', '<span class="bar busy" role="img" aria-label="Copying"><i></i></span>'];
      const share = copy.bytes / copy.total;
      return ['acc', `Copying: ${percent(share)}%, ${bytes(copy.bytes)} of ${bytes(copy.total)}${pace(copy.bytesPerSec, copy.total - copy.bytes)}`, bar(share)];
    }
    case 'waiting-space':
      return ['warn', `Waiting for space: ${copy.why}`, ''];
    case 'failed':
      return ['bad', `Copy failed: ${copy.error} Trying again ${until(copy.retryAt, now) ?? 'soon'}.`, ''];
    case 'saved': {
      const line = `Saved, ${bytes(copy.bytes)}, on ${day(copy.savedAt)}`;
      if (copy.handoff?.state === 'kept') return ['ok', `${line}. ${copy.handoff.why}`, ''];
      if (copy.handoff?.state === 'failed') return ['ok', `${line}. Not handed over yet: ${copy.handoff.error} Trying again ${until(copy.handoff.retryAt, now) ?? 'soon'}.`, ''];
      return ['ok', line, ''];
    }
    case 'handed-over':
      return ['ok', `Saved and handed to ${copy.arr} on ${day(copy.handedAt)}`, ''];
  }
}

const PILL = { acc: 'Copying', ok: '✓ Saved', warn: 'Waiting', bad: 'Failed' };
const URGENT = ['bad', 'warn', 'acc', 'ok'];
// The kinds among some rows, longest-lived first.
const kindsOf = (rows) => Object.keys(KIND).filter((k) => rows.some((r) => r.kind === k));

export function keptRow(s, r, action = '') {
  const [tone, line, bar] = copyLine(r.copy, s.now, r.uhd);
  const badge = tone ? pill(tone, r.copy.state === 'queued' ? 'Waiting' : PILL[tone]) : '';
  return `<div class="row kept"><span class="th">${poster(s, r.showKey ?? r.itemKey)}</span><span class="grow"><span class="name"><b>${esc(r.title)}</b>${kindPill(r.kind)}</span><span class="mut">${esc(r.goesWhen)} · ${esc(line)}</span>${bar}</span>${badge}${action}</div>`;
}

// Under its show, an episode drops what the show row already says: the show's name, and its kind when the show has one kind.
function episodeRow(s, r, mixed) {
  const [tone, line, bar] = copyLine(r.copy, s.now, r.uhd);
  const badge = tone ? pill(tone, r.copy.state === 'queued' ? 'Waiting' : PILL[tone]) : '';
  const title = r.title.startsWith(`${r.show} - `) ? r.title.slice(r.show.length + 3) : r.title;
  return `<div class="row kept"><span class="grow"><span class="name"><b>${esc(title)}</b>${mixed ? kindPill(r.kind) : ''}</span><span class="mut">${esc(r.goesWhen)} · ${esc(line)}</span>${bar}</span>${badge}</div>`;
}

// Movies one row each; a show's episodes fold into one row, placed where its newest episode would be.
export function keptGroups(kept) {
  const groups = [];
  const shows = new Map();
  for (const r of kept) {
    if (!r.showKey) {
      groups.push(r);
      continue;
    }
    if (!shows.has(r.showKey)) {
      const show = { showKey: r.showKey, title: r.show, episodes: [] };
      shows.set(r.showKey, show);
      groups.push(show);
    }
    shows.get(r.showKey).episodes.push(r);
  }
  return groups;
}

// A show's episodes by season: its kept rows ({ row }), and the episodes the server says no copy is kept of
// (view.otherEpisodes): every episode of the show, each with what it is on your server.
function seasonsOf(s, show) {
  const all = [...show.episodes.map((row) => ({ season: row.season, episode: row.episode, row })), ...(s.view.otherEpisodes[show.showKey] ?? [])];
  const seasons = new Map();
  for (const e of all.sort((a, b) => a.season - b.season || a.episode - b.episode)) seasons.set(e.season, [...(seasons.get(e.season) ?? []), e]);
  return [...seasons].map(([season, episodes]) => ({ season, episodes }));
}

// What each episode is, in a season's few words, in this order: a kept copy by its state, the others by what they are.
const COPY_WORD = { saved: 'saved', 'handed-over': 'saved', copying: 'copying', queued: 'waiting to copy', 'waiting-space': 'waiting for space', failed: 'copy failed', none: 'not copied' };
const WHY_WORD = { watched: 'watched', unplayed: 'removed after 30 days', 'stream-instead': 'streaming instead', unhearted: 'un-hearted' };
const OTHER_WORD = { streams: 'streaming', yours: 'in your library', missing: 'missing' };
const WORDS = [...new Set([...Object.values(COPY_WORD), ...Object.values(WHY_WORD), ...Object.values(OTHER_WORD)])];
const wordOf = (e) => (e.row ? COPY_WORD[e.row.copy.state] : e.state === 'removed' ? WHY_WORD[e.why] : e.played ? 'watched' : OTHER_WORD[e.state]);
const ALL = { 'not copied': 'none copied yet', 'copy failed': 'every copy failed' };
const seasonName = (n) => (n === 0 ? 'Specials' : `Season ${n}`);

// "14 episodes · 13 saved · 1 streaming", or "6 episodes · all saved"; the colour is the most pressing copy's.
function seasonWords(s, episodes) {
  const counts = new Map();
  for (const e of episodes) counts.set(wordOf(e), (counts.get(wordOf(e)) ?? 0) + 1);
  const words = WORDS.filter((w) => counts.has(w));
  const what = words.length === 1 && episodes.length > 1 ? (ALL[words[0]] ?? `all ${words[0]}`) : words.map((w) => `${fmt(counts.get(w))} ${w}`).join(' · ');
  const tones = new Set(episodes.flatMap((e) => (e.row ? [copyLine(e.row.copy, s.now, e.row.uhd)[0]] : [])));
  return { words: `${plural(episodes.length, 'episode')} · ${what}`, tone: URGENT.find((t) => tones.has(t)) ?? 'off' };
}

function seasonChips(s, seasons) {
  return seasons
    .map(({ season, episodes }) => {
      const { words, tone } = seasonWords(s, episodes);
      return `<span class="pill ${tone}">${seasonName(season)} · ${words}</span>`;
    })
    .join('');
}

const pad = (n) => String(n).padStart(2, '0');
const friendsNamed = (view, ids) => {
  const names = friendsOf(view).filter((f) => ids.includes(f.id)).map(nameOf);
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} or ${names.at(-1)}` : (names[0] ?? friendName(view));
};
// What let a copy go back to streaming, and when; then where it streams from, once its pointer is back.
const WHY_LINE = { watched: 'Watched', unplayed: 'Removed after 30 days without playing', 'stream-instead': 'Let go with Stream instead', unhearted: 'Un-hearted' };
const removedLine = (v, r) => `${WHY_LINE[r.why]}${r.from.length ? `, streams from ${friendsNamed(v, r.from)}` : ''} · ${day(r.removedAt)}`;
const OTHER_LINE = {
  removed: removedLine,
  // A played episode of a show being watched is never copied (docs/screens.md): the row says why.
  streams: (v, e) => (e.played ? `Watched · streams from ${friendsNamed(v, e.from)}` : `Streams from ${friendsNamed(v, e.from)}`),
  yours: () => 'In your library',
  missing: (v, e) =>
    e.fill?.state === 'asked'
      ? `Missing: Sonarr is looking for it · asked ${day(e.fill.askedAt)}`
      : e.fill?.state === 'failed'
        ? `Missing: Sonarr could not look for it. ${e.fill.error}`
        : `Missing: not on your server or ${whose(v)}`,
};

// A missing episode: Fill with Sonarr (POST /api/fill), Try again after Sonarr said no, nothing while Sonarr looks,
// or where to set Sonarr up.
function fillAction(s, e) {
  if (e.fill?.state === 'asked') return '';
  if (!arrOn(s.view, 'sonarr')) return '<span class="mut let"><a href="#settings">Set up Sonarr</a> in Settings to fill it.</span>';
  return busyBtn(s, `fill:${e.itemKey}`, e.fill ? 'Try again' : 'Fill with Sonarr', 'Asking Sonarr…', `type="button" data-a="fill" data-key="${esc(e.itemKey)}"`, 'btn slim');
}

const episodeName = (e) => `S${pad(e.season)}E${pad(e.episode)}${e.episodeEnd ? `-E${pad(e.episodeEnd)}` : ''}`;

// An episode no copy is kept of: what it is, and for a missing one, Fill with Sonarr.
function otherRow(s, e) {
  return `<div class="row kept other"><span class="grow"><span class="name"><b>${episodeName(e)}</b></span><span class="mut">${esc(OTHER_LINE[e.state](s.view, e))}</span></span>${e.state === 'missing' ? fillAction(s, e) : ''}</div>`;
}

// An open show, season by season. A season that only streams or is in your library says so in its heading, with no rows.
// A long season shows 50 episodes at a time, with a search (ui.js, longList).
function seasonList(s, showKey, seasons, mixed) {
  return seasons
    .map(({ season, episodes }) => {
      const head = `<div class="season-h"><b>${seasonName(season)}</b><span class="mut">${seasonWords(s, episodes).words}</span></div>`;
      if (episodes.every((e) => !e.row && (e.state === 'streams' || e.state === 'yours'))) return head;
      const text = (e) => `${episodeName(e)} ${e.row?.title ?? ''}`;
      return head + longList(s, `eps:${showKey}:${season}`, episodes, text, (e) => (e.row ? episodeRow(s, e.row, mixed) : otherRow(s, e)));
    })
    .join('');
}

// A show in one line: the kinds of its copies, how many of its kept episodes are saved, and the most urgent copy state.
function showFacts(s, show) {
  const episodes = [...show.episodes].sort((a, b) => a.season - b.season || a.episode - b.episode);
  const saved = episodes.filter((r) => isSaved(r.copy)).length;
  const tones = new Set(episodes.map((r) => copyLine(r.copy, s.now, r.uhd)[0]));
  const tone = URGENT.find((t) => tones.has(t) && (t !== 'ok' || tones.size === 1));
  const label = tone === 'acc' && !episodes.some((r) => r.copy.state === 'copying') ? 'Waiting' : PILL[tone];
  const summary = saved === episodes.length ? `All ${plural(saved, 'episode')} saved` : `${fmt(saved)} of ${plural(episodes.length, 'episode')} saved`;
  const kinds = kindsOf(episodes);
  const name = `<span class="name"><b>${esc(show.title)}</b>${kinds.map(kindPill).join('')}</span><span class="mut">${summary}</span>`;
  return { episodes, mixed: kinds.length > 1, thumb: `<span class="th">${poster(s, show.showKey)}</span>`, name, badge: tone ? pill(tone, label) : '' };
}

export function showLine(s, show) {
  const { thumb, name, badge } = showFacts(s, show);
  return `<div class="row kept">${thumb}<span class="grow">${name}</span>${badge}</div>`;
}

function showRow(s, show) {
  const open = s.open.has(show.showKey);
  const { episodes, mixed, thumb, name, badge } = showFacts(s, show);
  const run = s.view.copyRun?.shows[show.showKey];
  const seasons = seasonsOf(s, show);
  return `<div class="show"><div class="show-top"><button type="button" class="row kept" data-a="fold" data-key="${esc(show.showKey)}" aria-expanded="${open}">
  ${thumb}<span class="grow">${name}${run ? runLine(run, 'episode') : ''}<span class="seasons">${seasonChips(s, seasons)}</span></span>${badge}<span class="fold">${open ? 'Hide' : 'See'} episodes <i aria-hidden="true">›</i></span></button>${letGo(s, show.showKey, episodes)}</div>
  ${open ? `<div class="eps">${seasonList(s, show.showKey, seasons, mixed)}</div>` : ''}</div>`;
}

// Recently removed: the copies that went back to streaming in the last 30 days and why, but those of a show still on
// Kept safe, which its card lists. A show's episodes fold into one row, as on Kept safe.
function recentlyRemoved(s) {
  const v = s.view;
  const keptShows = new Set(v.kept.flatMap((r) => (r.showKey ? [r.showKey] : [])));
  const rows = v.removed.filter((r) => !r.showKey || !keptShows.has(r.showKey));
  if (rows.length === 0) return '';
  const row = (r) =>
    `<div class="row kept"><span class="th">${poster(s, r.itemKey)}</span><span class="grow"><span class="name"><b>${esc(r.title)}</b></span><span class="mut">${esc(removedLine(v, r))}</span></span></div>`;
  const show = (g) => {
    const key = `removed:${g.showKey}`;
    const open = s.open.has(key);
    const counts = new Map();
    for (const r of g.episodes) counts.set(WHY_WORD[r.why], (counts.get(WHY_WORD[r.why]) ?? 0) + 1);
    const words = Object.values(WHY_WORD).flatMap((w) => (counts.has(w) ? [`${fmt(counts.get(w))} ${w}`] : []));
    const episodes = [...g.episodes].sort((a, b) => a.season - b.season || a.episode - b.episode);
    return `<div class="show"><div class="show-top"><button type="button" class="row kept" data-a="fold" data-key="${esc(key)}" aria-expanded="${open}"><span class="th">${poster(s, g.showKey)}</span><span class="grow"><span class="name"><b>${esc(g.title)}</b></span><span class="mut">${plural(g.episodes.length, 'episode')} · ${words.join(' · ')}</span></span><span class="fold">${open ? 'Hide' : 'See'} episodes <i aria-hidden="true">›</i></span></button></div>
  ${open ? `<div class="eps">${longList(s, key, episodes, (r) => episodeName(r), (r) => `<div class="row kept other"><span class="grow"><span class="name"><b>${episodeName(r)}</b></span><span class="mut">${esc(removedLine(v, r))}</span></span></div>`)}</div>` : ''}</div>`;
  };
  return `<div class="card"><h2>Recently removed</h2><p class="mut">Copies that went back to streaming in the last 30 days, and why.</p>${longList(s, 'removed', keptGroups(rows), (g) => g.title, (g) => (g.episodes ? show(g) : row(g)))}</div>`;
}

// A finished copy in MediaPeer's own folder that the server says may go. A title still copying, or not copied, has
// nothing to remove yet.
const canRelease = (r) => r.release === 'yes' && r.copy.state === 'saved';

// What Stream instead on a movie row or a show row removes: the copies under that key that may go. The page sends the
// row's key; for a show the server lets go of those same episodes.
export function releaseTarget(view, key) {
  const rows = view.kept.filter((r) => (r.showKey ?? r.itemKey) === key && canRelease(r));
  return rows.length ? { title: rows[0].show ?? rows[0].title, keys: rows.map((r) => r.itemKey) } : null;
}

// Kept safe's last word on a row: Stream instead where a copy can go, or why it can't.
function letGo(s, key, rows) {
  if (rows.some(canRelease)) return busyBtn(s, `release:${key}`, 'Stream instead', 'Removing…', `type="button" data-a="release" data-key="${esc(key)}"`, 'btn slim');
  if (rows.some((r) => r.release === 'hearted')) return '<span class="mut let">Un-heart it to let it go.</span>';
  const managed = rows.find((r) => r.release === 'managed');
  if (managed) return `<span class="mut let">${managed.copy.arr} manages this one.</span>`;
  return '';
}

// The question before a copy goes. A refusal shows in it, in the server's words, not in the page's error bar.
export function releaseDialog(s) {
  const target = s.releasing && releaseTarget(s.view, s.releasing);
  if (!target) return '';
  const f = esc(friendName(s.view));
  const many = target.keys.length > 1;
  return `<form method="dialog" class="dlg">
  <div class="head"><h1 id="release-title">Remove the ${many ? 'copies' : 'copy'} on your server?</h1><button class="q" value="close" aria-label="Close">✕</button></div>
  <p>${many ? `${plural(target.keys.length, 'episode')} of ${esc(target.title)} stream` : `${esc(target.title)} streams`} from ${f} again.</p>
  ${s.releaseError ? `<div class="badbox" role="alert"><span>${esc(s.releaseError)}</span></div>` : ''}
  <div class="btns">${busyBtn(s, `release:${s.releasing}`, many ? 'Remove copies' : 'Remove copy', 'Removing…', 'type="button" id="release-yes" data-a="release-yes"', 'btn danger')}<button class="btn" id="release-no" value="cancel" autofocus>Cancel</button></div>
  </form>`;
}

// A small ? after a setting's name, and that setting's explanation under its row. Open ones live in s.open with the
// folded shows, so they stay open while the page redraws. A closed one stays in the page, hidden, for aria-controls.
export function why(s, id, name, words) {
  const open = s.open.has(`why:${id}`);
  return {
    button: `<button type="button" class="qm" id="why-${id}" data-a="fold" data-key="why:${id}" aria-expanded="${open}" aria-controls="why-${id}-text" aria-label="About ${name}">?</button>`,
    text: `<p class="why mut" id="why-${id}-text"${open ? '' : ' hidden'}>${words}</p>`,
  };
}

// One choice, worded the same in Settings and on Kept safe. Copy ahead is mode save with copying on; Ask me after is mode ask.
// preselect: shown picked while nothing is chosen yet (setup's last step picks Copy ahead when it ends). Setup's last step
// names the choice in its own heading (named false).
export function keepChoice(s, preselect = null, named = true) {
  const v = s.view;
  const f = esc(friendDeletes(v));
  const save = v.saving.settings;
  const picked = save.mode === 'ask' ? 'ask' : save.enabled ? 'save' : preselect;
  const option = (id, title, text) =>
    `<label class="pickopt${picked === id ? ' on' : ''}"><input type="radio" name="keep-mode" id="keep-${id}" data-mode="${id}"${picked === id ? ' checked' : ''}${s.busy ? ' disabled' : ''}><span class="grow"><b>${title}</b><span class="mut">${text}</span></span></label>`;
  const name = named ? `<b id="keep-mode-name">If ${f} one</b>` : '';
  return `<div class="group" role="radiogroup" ${named ? 'aria-labelledby="keep-mode-name"' : `aria-label="If ${f} one"`}>${name}
  ${option('save', `Copy ahead ${pill('acc', 'Recommended')}`, `Copies a title to your server once it's hearted or started. If ${f} it, you still have it.`)}
  ${option('ask', 'Ask me after', `Copies nothing. If ${f} one, Home asks whether to download it again with Radarr or Sonarr.`)}
  ${picked ? '' : '<p class="mut">Not chosen yet: nothing is copied until you pick one.</p>'}</div>`;
}

// Kept safe and setup's last step start with this.
export const canDelete = (v) => `${esc(cap(friendName(v)))} can delete anything on their own server${several(v) ? 's' : ''}.`;

export function kept(s) {
  const v = s.view;
  const fs = whoseHtml(v);
  const sv = serverLabel(s);
  const save = v.saving.settings;
  const chosen = save.mode === 'ask' || save.enabled;
  const listed = `${canDelete(v)} Here are the titles you saved, hearted or started watching, and how long each is kept.`;
  const sub =
    save.mode === 'ask'
      ? `${listed} If ${esc(friendDeletes(v))} one, Home asks whether to download it again.`
      : save.enabled
        ? `${listed} MediaPeer keeps a copy of each on your server.`
        : listed;
  const choose = !v.saving.folderSet
    ? `<div class="card"><p class="mut">No folder for saved copies is set, so nothing is copied yet. Set one in MediaPeer's container settings.</p></div>`
    : chosen
      ? ''
      : `<div class="okbox">${keepChoice(s)}</div>`;
  const list = v.kept.length
    ? longList(s, 'kept', keptGroups(v.kept), (g) => g.title, (g) => (g.episodes ? showRow(s, g) : keptRow(s, g, letGo(s, g.itemKey, [g]))))
    : `<p class="mut">Nothing kept yet. Heart one of ${fs} titles in ${sv}, or start watching one, and it shows up here.</p>`;
  return `<div class="scr"><h1>Kept safe</h1><p class="sub">${sub}</p>${choose}<div class="card">${list}</div>${recentlyRemoved(s)}</div>`;
}
