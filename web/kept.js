// Kept safe, its rows (Home shows some), the Keep safe choice (Settings shows it too) and Stream instead.
import { busyBtn, bytes, day, esc, fmt, friendName, pill, plural, poster, serverLabel, until } from './ui.js';

const KIND = { forever: 'Kept for good', hearted: 'While hearted', watching: 'Until watched' };

const kindPill = (kind) => `<span class="pill kind">${KIND[kind]}</span>`;

export const isSaved = (copy) => copy.state === 'saved' || copy.state === 'handed-over';

function copyLine(copy, now) {
  switch (copy.state) {
    case 'none':
      return ['', 'Not copied', ''];
    case 'queued':
      return ['acc', 'Waiting to copy', ''];
    case 'copying': {
      const share = copy.total ? copy.bytes / copy.total : 0;
      return ['acc', copy.total ? `Copying: ${Math.floor(share * 100)}% of ${bytes(copy.total)}` : 'Copying', copy.total ? `<span class="bar" role="img" aria-label="${Math.floor(share * 100)}% copied"><i style="width:${(share * 100).toFixed(1)}%"></i></span>` : ''];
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
  const [tone, line, bar] = copyLine(r.copy, s.now);
  const badge = tone ? pill(tone, r.copy.state === 'queued' ? 'Waiting' : PILL[tone]) : '';
  return `<div class="row kept"><span class="th">${poster(s, r.showKey ?? r.itemKey)}</span><span class="grow"><span class="name"><b>${esc(r.title)}</b>${kindPill(r.kind)}</span><span class="mut">${esc(r.goesWhen)} · ${esc(line)}</span>${bar}</span>${badge}${action}</div>`;
}

// Under its show, an episode drops what the show row already says: the show's name, and its kind when the show has one kind.
function episodeRow(s, r, mixed) {
  const [tone, line, bar] = copyLine(r.copy, s.now);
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

// One chip per season the friend has, plus any season you kept that they no longer have: saved over the friend's episodes.
function seasonChips(episodes, friendSeasons = []) {
  const theirs = new Map(friendSeasons.map((x) => [x.season, x.episodes]));
  const numbers = [...new Set([...theirs.keys(), ...episodes.map((r) => r.season)])].sort((a, b) => a - b);
  return numbers
    .map((n) => {
      const kept = episodes.filter((r) => r.season === n);
      const saved = kept.filter((r) => isSaved(r.copy)).length;
      const total = Math.max(theirs.get(n) ?? 0, kept.length);
      const tone = kept.length === 0 ? 'off' : saved === kept.length ? 'ok' : 'acc';
      const name = n === 0 ? 'Specials' : `Season ${n}`;
      return `<span class="pill ${tone}" title="${name}: ${saved} of ${plural(total, 'episode')} saved, ${kept.length} kept">${name} · ${saved}/${total}</span>`;
    })
    .join('');
}

// A show in one line: the kinds of its copies, how many of its kept episodes are saved, and the most urgent copy state.
function showFacts(s, show) {
  const episodes = [...show.episodes].sort((a, b) => a.season - b.season || a.episode - b.episode);
  const saved = episodes.filter((r) => isSaved(r.copy)).length;
  const tones = new Set(episodes.map((r) => copyLine(r.copy, s.now)[0]));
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
  return `<div class="show"><div class="show-top"><button type="button" class="row kept" data-a="fold" data-key="${esc(show.showKey)}" aria-expanded="${open}">
  ${thumb}<span class="grow">${name}<span class="seasons">${seasonChips(episodes, s.view.keptSeasons[show.showKey])}</span></span>${badge}<span class="fold">${open ? 'Hide' : 'See'} episodes <i aria-hidden="true">›</i></span></button>${letGo(s, show.showKey, episodes)}</div>
  ${open ? `<div class="eps">${episodes.map((r) => episodeRow(s, r, mixed)).join('')}</div>` : ''}</div>`;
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
  const f = esc(friendName(v));
  const save = v.saving.settings;
  const picked = save.mode === 'ask' ? 'ask' : save.enabled ? 'save' : preselect;
  const option = (id, title, text) =>
    `<label class="pickopt${picked === id ? ' on' : ''}"><input type="radio" name="keep-mode" id="keep-${id}" data-mode="${id}"${picked === id ? ' checked' : ''}${s.busy ? ' disabled' : ''}><span class="grow"><b>${title}</b><span class="mut">${text}</span></span></label>`;
  const name = named ? `<b id="keep-mode-name">If ${f} deletes one</b>` : '';
  return `<div class="group" role="radiogroup" ${named ? 'aria-labelledby="keep-mode-name"' : `aria-label="If ${f} deletes one"`}>${name}
  ${option('save', `Copy ahead ${pill('acc', 'Recommended')}`, `Copies a title to your server once it's hearted or started. If ${f} deletes it, you still have it.`)}
  ${option('ask', 'Ask me after', `Copies nothing. If ${f} deletes one, Home asks whether to download it again with Radarr or Sonarr.`)}
  ${picked ? '' : '<p class="mut">Not chosen yet: nothing is copied until you pick one.</p>'}</div>`;
}

export function kept(s) {
  const v = s.view;
  const f = esc(friendName(v));
  const sv = serverLabel(s);
  const save = v.saving.settings;
  const chosen = save.mode === 'ask' || save.enabled;
  const listed = `${f} can delete anything on their own server. Here are the titles you saved, hearted or started watching, and how long each is kept.`;
  const sub =
    save.mode === 'ask'
      ? `${listed} If ${f} deletes one, Home asks whether to download it again.`
      : save.enabled
        ? `${listed} MediaPeer keeps a copy of each on your server.`
        : listed;
  const choose = !v.saving.folderSet
    ? `<div class="card"><p class="mut">No folder for saved copies is set, so nothing is copied yet. Set one in MediaPeer's container settings.</p></div>`
    : chosen
      ? ''
      : `<div class="okbox">${keepChoice(s)}</div>`;
  const list = v.kept.length
    ? keptGroups(v.kept)
        .map((g) => (g.episodes ? showRow(s, g) : keptRow(s, g, letGo(s, g.itemKey, [g]))))
        .join('')
    : `<p class="mut">Nothing kept yet. Heart one of ${f}'s titles in ${sv}, or start watching one, and it shows up here.</p>`;
  return `<div class="scr"><h1>Kept safe</h1><p class="sub">${sub}</p>${choose}<div class="card">${list}</div></div>`;
}
