// The Quality check (docs/reference.md, "Quality bar" and "The TRaSH minimum"): the titles of yours the TRaSH quality
// bar holds back from your friends, each with its reason and Share anyway, as the proof; then whether your Radarr and
// Sonarr keep such copies out, with the one press that makes them (fixStep). Only you see it.
import { progressBlock, running } from './jobs.js';
import { andList, busyBtn, cap, check, esc, plural } from './ui.js';

const LIST = 8;
const APP = { radarr: 'Radarr', sonarr: 'Sonarr' };

const trashOf = (s) => s.view.quality?.trash ?? null;
const heldBack = (s) => (s.view.quality?.hidden ?? []).filter((h) => !h.sharedAnyway);
const done = (t) => t?.check && t.check.gaps.length === 0 && t.changed.length > 0;

// Whether the Quality check stands between this member and a group: Radarr or Sonarr connected and short of the TRaSH
// minimum, or its fix under way or just done (screen 2, until Continue). Joining and starting wait for it; Home shows
// it as a card that cannot be put off.
export const fixUp = (s) => {
  const t = trashOf(s);
  return Boolean(t?.arrs.length && (running(s.view, 'trash') || s.trashFixed || (t.check?.gaps.length ?? 0) > 0));
};

// The card: on Sharing always, with the titles held back; on Home only while the fix is needed.
export function qualityCard(s, { home = false } = {}) {
  if (!s.view.quality) return '';
  if (home) return fixUp(s) ? `<div class="card"><h2>Quality check</h2>${fixStep(s)}</div>` : '';
  return `<div class="card"><h2>Quality check</h2>${qualityBody(s)}</div>`;
}

// Sharing's card and setup's part: the proof, then the TRaSH minimum.
export function qualityBody(s) {
  return `${proof(s)}${trashBody(s)}`;
}

function proof(s) {
  const q = s.view.quality;
  if (!q || q.hidden === null) return '<p class="mut">MediaPeer checks your titles against TRaSH quality at the next sync.</p>';
  const t = trashOf(s);
  if (!q.hidden.length) return t?.check && !t.check.gaps.length ? '' : '<p>All your shared titles meet TRaSH quality.</p>';
  const hidden = heldBack(s);
  const anyway = q.hidden.filter((h) => h.sharedAnyway);
  const all = s.open.has('below-bar');
  const shown = all ? q.hidden : q.hidden.slice(0, LIST);
  const waiting = done(t);
  const row = (h) => {
    const key = `share:${h.key}`;
    const button = h.sharedAnyway
      ? busyBtn(s, key, 'Hide again', 'Hiding…', `data-a="share-anyway" data-key="${esc(h.key)}" data-anyway="false"`, 'btn slim')
      : busyBtn(s, key, 'Share anyway', 'Sharing…', `data-a="share-anyway" data-key="${esc(h.key)}" data-anyway="true"`, 'btn slim');
    const why = h.sharedAnyway ? 'Shared anyway by you' : `${esc(h.why)}${waiting && !/Waiting for it\.$/.test(h.why) ? ' · Waiting for a better copy' : ''}`;
    return `<div class="row"><span class="grow"><b>${esc(h.title)}</b><span class="mut">${why}</span></span>${button}</div>`;
  };
  const more = q.hidden.length > LIST && !all ? `<div class="btns"><button class="btn slim" data-a="fold" data-key="below-bar" aria-expanded="false">Show all ${q.hidden.length}</button></div>` : '';
  const summary = hidden.length
    ? `<p><b>${plural(hidden.length, 'title')} of yours won't be shared: below TRaSH quality.</b></p>`
    : '<p>No title of yours is held back.</p>';
  const shared = anyway.length ? `<p class="mut">${plural(anyway.length, 'title')} below TRaSH quality ${anyway.length === 1 ? 'is' : 'are'} shared anyway by you. A better copy from a friend still wins.</p>` : '';
  return `${summary}${shared}<p class="mut">Only you see this list. Your friends see a count. If a friend has a good copy, the group gets theirs.</p><div class="list">${shown.map(row).join('')}</div>${more}`;
}

// The TRaSH minimum on Sharing: the fix while it is needed, else that it is met, with each app's search.
function trashBody(s) {
  const t = trashOf(s);
  if (!t?.arrs.length) return heldBack(s).length ? '<p class="mut">Connect Radarr or Sonarr in Settings, and MediaPeer can keep copies like these out.</p>' : '';
  if (fixUp(s) || !t.check) return fixStep(s);
  return `${check('ok', 'Meets the TRaSH minimum.')}${searchLines(s, t)}${ownRows(s, t.check.own)}${trouble(s, t)}`;
}

// The fix, in two screens, the same wherever it shows (setup, joining, Home, Sharing). 1: what MediaPeer found, in
// plain words, the exact changes folded under "What stays the same", any score set on purpose with Keep or Block,
// and one button; pressing it is the consent. 2: its progress, then a green check and each app's own search.
export function fixStep(s) {
  const t = trashOf(s);
  const job = running(s.view, 'trash');
  if (job) return progressBlock(s, 'trash', job.progress, job);
  if (s.trashFixed && !t.check?.gaps.length) {
    const cont = `<div class="btns"><button type="button" class="btn pri" data-a="trash-fixed-ok">Continue</button></div>`;
    return `${check('ok', `<b>${arrsOf(t)} ${t.arrs.length > 1 ? 'are' : 'is'} looking for better copies.</b>`)}${searchLines(s, t)}${trouble(s, t)}${cont}`;
  }
  if (!t.check) return check('wait', `Reading your ${arrsOf(t)} settings…`);
  const { gaps, own } = t.check;
  const back = t.check.back ? check('bad', 'Something changed your settings back (Notifiarr or Recyclarr can do this).') : '';
  const files = t.check.files ? filesLine(t.check.files) : '';
  const lines = findings(t, gaps);
  const open = s.open.has('trash-exact');
  const fold = `<button type="button" class="link" data-a="fold" data-key="trash-exact" aria-expanded="${open}">What stays the same: everything else. MediaPeer deletes nothing. Undo any time in Settings.</button>`;
  const button = `<div class="btns">${busyBtn(s, 'trash-apply', 'Fix it', 'Starting…', 'data-a="trash-apply"')}</div>`;
  return `${back}${lines}${files}${ownRows(s, own)}<div class="quiet">${fold}${open ? exact(gaps) : ''}</div>${button}${trouble(s, t)}`;
}

const PLAIN = { LQ: 'copies from poor-quality groups', 'LQ (Release Title)': 'copies from poor-quality groups', 'BR-DISK': 'raw disc copies', '3D': '3D copies' };

// What MediaPeer found, in at most four plain lines across both apps: how they rank re-encodes, what else they let
// in, that they upgrade only new releases, and how many files are below the bar. Upgrades turned on and a minimum
// raised are in the exact changes.
function findings(t, gaps) {
  const names = (pick) => andList(t.arrs.filter(pick).map((w) => APP[w]));
  const x265 = (which, last) => gaps.some((g) => g.which === which && g.format === 'x265 (HD)' && (g.score > -10000) === last);
  const lastResort = names((w) => x265(w, true));
  const strict = names((w) => x265(w, false));
  const takes = [...new Set(gaps.filter((g) => g.kind === 'format' && PLAIN[g.format]).map((g) => PLAIN[g.format]))];
  const two = (n) => (n.includes(' and ') ? '' : 's');
  return [
    lastResort && `Your ${lastResort} rank${two(lastResort)} re-encodes the same as good copies. Re-encodes stay allowed but come last.`,
    strict && `Your ${strict} take${two(strict)} re-encodes. Your strict profiles will turn them away.`,
    takes.length && `${lastResort || strict ? 'They also take' : `Your ${arrsOf(t)} take${two(arrsOf(t))}`} ${andList(takes)}. They will be turned away.`,
    `${arrsOf(t)} only upgrade${t.arrs.length > 1 ? '' : 's'} new releases, never your existing ones. We'll ask ${t.arrs.length > 1 ? 'them' : 'it'} to look once.`,
  ]
    .filter(Boolean)
    .map((line) => check('bad', line))
    .join('');
}

// The exact changes, profile by profile: each score from what it is to what it becomes.
function exact(gaps) {
  const by = new Map();
  for (const g of gaps) {
    const key = `${g.profile} (${APP[g.which]})`;
    const line = g.kind === 'format' ? `${g.format} ${g.was ?? 0} → ${g.score}` : g.kind === 'minimum' ? `lowest allowed score ${g.was} → ${g.score}` : 'upgrades on';
    by.set(key, [...(by.get(key) ?? []), line]);
  }
  const rows = [...by].map(([p, lines]) => `<div class="row"><span class="grow"><b>${esc(p)}</b><span class="mut">${esc(lines.join('; '))}</span></span></div>`).join('');
  return `<div class="list">${rows}</div><p class="mut">Your own formats and scores, the qualities each profile allows, its size limits and cutoff stay. If Recyclarr or Notifiarr runs your settings, its next sync undoes this.</p>`;
}

const trouble = (s, t) => {
  const failed = (t.check?.apps ?? []).filter((a) => a.error).map((a) => `<span>${APP[a.which]} did not answer: ${esc(a.error)}</span>`);
  return failed.length ? `<div class="badbox">${failed.join('')}${busyBtn(s, 'trash-check', 'Check again', 'Checking…', 'data-a="trash-check"', 'btn')}</div>` : '';
};

// Each app's own search for better copies, as the app last told it: under way, or when it ended.
function searchLines(s, t) {
  return Object.entries(t.searches ?? {})
    .map(([which, x]) => {
      const name = APP[which];
      if (!x.endedAt) return `<p class="mut">${name} is searching for better copies (${esc(x.status)}).</p>`;
      const when = clockAgo(s.now - Date.parse(x.endedAt));
      return `<p class="mut">${name} searched for better copies: ${esc(x.status)}, ${when}. A new title it found nothing better for is shared, tagged Lower quality.</p>`;
    })
    .join('');
}

const clockAgo = (ms) => (ms < 60_000 ? 'just now' : ms < 3_600_000 ? `${Math.round(ms / 60_000)} min ago` : ms < 86_400_000 ? `${Math.round(ms / 3_600_000)} h ago` : `${Math.round(ms / 86_400_000)} days ago`);

const arrsOf = (t) => t.arrs.map((w) => APP[w]).join(' and ');

// "12 movies and 40 episodes are below the group's quality."
function filesLine(files) {
  const parts = [files.radarr?.movies ? plural(files.radarr.movies, 'movie') : '', files.sonarr?.episodes ? plural(files.sonarr.episodes, 'episode') : ''].filter(Boolean);
  if (!parts.length) return '';
  const one = parts.length === 1 && (files.radarr?.movies ?? files.sonarr?.episodes) === 1;
  return check('bad', `<b>${parts.join(' and ')} ${one ? 'is' : 'are'} below the group's quality.</b>`);
}

// A TRaSH format you scored yourself: kept, unless you choose Block.
function ownRows(s, own) {
  if (!own.length) return '';
  return `<div class="list">${own
    .map((o) => {
      const key = `trash-own:${o.key}`;
      const pick = (block, label) => (o.block === block ? `<span class="pill ${block ? 'warn' : 'ok'}">${label}</span>` : busyBtn(s, `${key}:${block}`, label, '…', `data-a="trash-own" data-key="${esc(o.key)}" data-block="${block}"`, 'btn slim'));
      return `<div class="row"><span class="grow">${esc(o.words)}.</span>${pick(false, 'Keep')}${pick(true, 'Block')}</div>`;
    })
    .join('')}</div>`;
}

// Settings: the profiles MediaPeer changed, each with Undo, and Remove everything MediaPeer added.
export function trashCard(s) {
  const t = trashOf(s);
  if (!t?.arrs.length && !t?.changed.length) return '';
  const job = running(s.view, 'trash');
  const name = (key) => {
    const [which, id] = key.split(':');
    const p = t.check?.apps.find((a) => a.which === which)?.profiles.find((x) => String(x.id) === id);
    return `${p ? p.name : `Profile ${id}`} (${APP[which]})`;
  };
  const state = !t.check ? '' : t.check.gaps.length ? `<p>${plural(t.check.gaps.length, 'setting')} still let${t.check.gaps.length === 1 ? 's' : ''} below-TRaSH copies in. <a href="#sharing">See them on Sharing</a></p>` : '<p><span class="pill ok">Meets the TRaSH minimum</span></p>';
  const rows = t.changed
    .map((key) => {
      const [which, id] = key.split(':');
      return `<div class="row"><span class="grow"><b>${esc(name(key))}</b><span class="mut">TRaSH's Unwanted formats added by MediaPeer</span></span>${job ? '' : busyBtn(s, `trash-undo:${key}`, 'Undo', 'Undoing…', `data-a="trash-undo" data-which="${which}" data-id="${id}"`, 'btn slim')}</div>`;
    })
    .join('');
  const buttons = job
    ? progressBlock(s, 'trash', job.progress, job)
    : `<div class="btns">${busyBtn(s, 'trash-check', 'Check again', 'Checking…', 'data-a="trash-check"', 'btn')}${t.changed.length ? busyBtn(s, 'trash-remove-all', 'Remove everything MediaPeer added', 'Removing…', 'data-a="trash-remove-all"', 'btn') : ''}</div>`;
  return `<div class="card"><h2>TRaSH minimum</h2>${state}${rows ? `<div class="list">${rows}</div><p class="mut">Undo puts a profile back as it was. Leaving the group or taking MediaPeer out removes everything it added.</p>` : ''}${buttons}</div>`;
}

// On the Library page, one quiet line per friend whose MediaPeer left titles out for their quality: it opens to the
// titles, each with its reason, or with whose copy you get instead. Nothing to press.
export function notSharedLines(s) {
  const from = s.view.quality?.fromFriends ?? [];
  return from
    .map((f) => {
      const key = `not-shared-${f.friend}`;
      const open = s.open.has(key);
      const line = `${plural(f.titles.length, 'title')} from ${esc(cap(f.name))} ${f.titles.length === 1 ? "isn't" : "aren't"} shared: below TRaSH quality`;
      const list = open
        ? `<div class="list">${f.titles.map((t) => `<div class="row"><span class="grow">${esc(t.title)}</span><span class="mut">${t.instead ? `Showing ${esc(cap(t.instead))}'s copy instead` : esc(t.why)}</span></div>`).join('')}</div>`
        : '';
      return `<div class="quiet"><button class="link" data-a="fold" data-key="${esc(key)}" aria-expanded="${open}">${line}</button>${list}</div>`;
    })
    .join('');
}
