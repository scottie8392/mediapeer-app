// The Quality tab (docs/reference.md, "Quality bar" and "The TRaSH minimum"): the Quality check, the one press that
// makes Radarr and Sonarr choose higher-quality copies first (fixStep); the titles of yours the quality bar hides from your
// friends, each with Share anyway; and Undo. Only you see it. Its words are for any adult: "reduced-quality copies",
// not re-encodes, profiles or scores, which wait under See exact changes. Every sentence names who does it.
import { progressBlock, running } from './jobs.js';
import { andList, busyBtn, cap, check, esc, fmt, plural } from './ui.js';

const LIST = 8;
const APP = { radarr: 'Radarr', sonarr: 'Sonarr' };

const trashOf = (s) => s.view.quality?.trash ?? null;
const heldBack = (s) => (s.view.quality?.hidden ?? []).filter((h) => !h.sharedAnyway);
const done = (t) => t?.check && t.check.gaps.length === 0 && t.changed.length > 0;
const needed = (t) => (t?.check?.gaps.length ?? 0) > 0;
// The apps that answered the check; an app that did not is not checked, never met. met: answered, nothing to change.
const answered = (t) => t.arrs.filter((w) => !t.check?.apps.some((a) => a.which === w && a.error));
const metApps = (t) => answered(t).filter((w) => !t.check.gaps.some((g) => g.which === w));
const chooses = (apps) => `${names_(apps)} choose${apps.length > 1 ? '' : 's'} higher-quality copies first`;

// What the Fix it press carries: exactly the changes the screen shows (src/trashMatch.ts, shownOf).
export const shownOf = (check) => ({
  changes: check.gaps.map((g) => ({ key: g.key, was: g.was, score: g.score })),
  missing: Object.fromEntries(check.apps.filter((a) => !a.error && a.missing?.length).map((a) => [a.which, a.missing])),
});

// Whether the Quality check stands between this member and a group: Radarr or Sonarr connected and short of the TRaSH
// minimum, or its fix under way or just done (screen 2, until Continue). Joining and starting wait for it.
export const fixUp = (s) => Boolean(fixPending(s) || (trashOf(s)?.arrs.length && s.trashFixed && trashOf(s).fixed));
// The same without screen 2: the fix is needed or under way. Walk through setup again moves on from screen 2 with its
// own Next, so there a fix that is done counts as done.
export const fixPending = (s) => {
  const t = trashOf(s);
  return Boolean(t?.arrs.length && (running(s.view, 'trash') || needed(t)));
};

// Where the group's screens send a member the check stands in front of.
export const fixFirst = () => '<div class="card"><p>Finish the Quality check first, then join.</p><div class="btns"><a class="btn pri" href="#quality">Open the Quality check</a></div></div>';

// The Quality tab.
export function qualityPage(s) {
  const t = trashOf(s);
  const fix = t?.arrs.length ? `<div class="card"><h2>Quality check</h2>${checkBody(s)}</div>` : '';
  return `<div class="scr"><h1>Quality</h1><p class="sub">MediaPeer checks the quality of what you share. Only you see this page.</p>
  <div class="cols"><div>${fix}<div class="card"><h2>Hidden from your friends</h2>${proof(s)}${t?.arrs.length ? '' : noArrs(s)}</div></div><div>${undoCard(s)}</div></div></div>`;
}

// What a running trash job is doing, in one line for Home: settings changed only by a write (Fix it, Undo), naming only
// the apps it writes; a check only reads.
function jobLine(t, job) {
  if (job.writes?.length) return `Quality check: MediaPeer is changing your ${names_(job.writes)} settings now`;
  if (job.press?.startsWith('search:')) return `Quality check: asking ${APP[job.press.slice(7)]} to search for better copies…`;
  return `Quality check: checking your ${arrsOf(t)}…`;
}

// Home's one line, only while the check is needed or under way.
export function qualityLine(s) {
  const t = trashOf(s);
  if (!t?.arrs.length) return '';
  const job = running(s.view, 'trash');
  const says = job ? jobLine(t, job) : needed(t) ? (s.view.group ? 'Quality check: Fix it has changes to make' : 'Quality check needed before you join a group') : '';
  return says ? `<div class="card line"><div class="row"><span class="grow">${says}</span><a class="btn slim" href="#quality">Open</a></div></div>` : '';
}

// Sharing's one line about it.
export function qualityNote(s) {
  if (!s.view.quality) return '';
  const hidden = heldBack(s).length;
  // In a group the member stays in whatever the check says; only joining waits for it.
  const short = needed(trashOf(s));
  // Before the first sync has looked at the titles, nothing is known about them: nothing is said.
  if (!short && s.view.quality.hidden === null) return '';
  const says = short
    ? s.view.group
      ? 'The Quality check has changes Fix it can make. You stay in your group either way.'
      : 'The Quality check is needed before you start or join a group.'
    : hidden
      ? `${plural(hidden, 'title')} of yours ${hidden === 1 ? 'is' : 'are'} hidden from your friends: they are reduced-quality copies.`
      : 'MediaPeer found no reduced-quality copies to hide.';
  return `<div class="card"><b>Quality</b><p class="mut">${says}</p><div class="btns"><a class="btn slim" href="#quality">Open Quality</a></div></div>`;
}

// Setup's last step: the titles held back, then the check.
export function qualityBody(s) {
  return `${proof(s)}${trashOf(s)?.arrs.length ? checkBody(s) : noArrs(s)}`;
}

const noArrs = (s) => (heldBack(s).length ? '<p class="mut">Connect Radarr or Sonarr in Settings, and MediaPeer can keep copies like these out.</p>' : '');

// The check: the fix while it is needed, else that it is met, with each app's search and the exact settings.
// cont: screen 2 ends with Continue; Walk through setup again has its own Next instead.
export function checkBody(s, { cont = true } = {}) {
  const t = trashOf(s);
  if (fixUp(s) || !t.check) return fixStep(s, { cont });
  const met = metApps(t);
  return `${met.length ? check('ok', `${chooses(met)}.`) : ''}${noteLines(t)}${searchLines(s, t)}${exactFold(s, t)}${trouble(s, t)}`;
}

function proof(s) {
  const q = s.view.quality;
  if (!q || q.hidden === null) return '<p class="mut">MediaPeer checks your titles at the next sync.</p>';
  if (!q.hidden.length) return '<p>None. MediaPeer found no reduced-quality copies among your titles.</p>';
  const hidden = heldBack(s);
  const anyway = q.hidden.filter((h) => h.sharedAnyway);
  const all = s.open.has('below-bar');
  const shown = all ? q.hidden : q.hidden.slice(0, LIST);
  const waiting = done(trashOf(s));
  const row = (h) => {
    const key = `share:${h.key}`;
    const button = h.sharedAnyway
      ? busyBtn(s, key, 'Hide again', 'Hiding…', `data-a="share-anyway" data-key="${esc(h.key)}" data-anyway="false"`, 'btn slim')
      : busyBtn(s, key, 'Share anyway', 'Sharing…', `data-a="share-anyway" data-key="${esc(h.key)}" data-anyway="true"`, 'btn slim');
    const why = h.sharedAnyway ? 'Shared anyway by you' : `${esc(h.why)}${waiting && !/Waiting for it\.$|isn't monitoring it/.test(h.why) ? waitNote(trashOf(s), h) : ''}`;
    return `<div class="row"><span class="grow"><b>${esc(h.title)}</b><span class="mut">${why}</span></span>${button}</div>`;
  };
  const more = q.hidden.length > LIST && !all ? `<div class="btns"><button class="btn slim" data-a="fold" data-key="below-bar" aria-expanded="false">Show all ${q.hidden.length}</button></div>` : '';
  const summary = hidden.length ? `<p><b>${plural(hidden.length, 'title')} of yours ${hidden.length === 1 ? 'is' : 'are'} hidden from your friends: they are reduced-quality copies.</b></p>` : '<p>None of your titles is hidden now.</p>';
  const shared = anyway.length ? `<p class="mut">You chose to share ${fmt(anyway.length)} reduced-quality ${anyway.length === 1 ? 'copy' : 'copies'} anyway.</p>` : '';
  return `${summary}${shared}<p class="mut">Your friends see only how many. When a friend has a better copy, MediaPeer gives everyone theirs.</p><div class="list">${shown.map(row).join('')}</div>${more}`;
}

// After Fix it, what a held-back title waits for, only where a search can bring a better copy: a TRaSH format Radarr
// or Sonarr now holds back, its search under way or done, no profile there keeping that format, upgrades on. Where one
// of those fails, the reason says so; for a copy below the bit-rate floor, which no format names, nothing.
function waitNote(t, h) {
  const which = h.key.startsWith('movie:') ? 'radarr' : 'sonarr';
  const app = APP[which];
  if (!(h.rule in PLAIN)) return '';
  if (t.check.own.some((o) => o.which === which && o.format === h.rule && !o.block)) return ` · ${app} keeps ${PLAIN[h.rule].toLowerCase()} in a profile where you chose Keep, so it may not replace this`;
  if ((t.check.notes ?? []).some((n) => n.which === which && n.kind === 'upgrades-off')) return ` · Upgrades are off in a ${app} profile, so ${app} may not replace this`;
  const search = t.searches?.[which];
  if (!search || (search.endedAt && search.status !== 'completed')) return ` · ${app}'s search for better copies didn't finish`;
  if (!search.titles) return ` · ${app} hasn't searched for a better copy of this yet`;
  return ' · Waiting for a better copy';
}

// The fix, in two screens, the same wherever it shows (setup, the Quality tab). 1: what it is and what Fix it does,
// in plain words, with the exact changes folded under See exact changes, and one button; pressing it is the consent.
// 2: its progress, then a green check and each app's own search, until Continue (cont: false leaves Continue out for a
// screen with its own way forward).
export function fixStep(s, { cont: withCont = true } = {}) {
  const t = trashOf(s);
  const job = running(s.view, 'trash');
  if (job) return progressBlock(s, 'trash', job.progress, job);
  if (s.trashFixed && !needed(t) && t.fixed) {
    const cont = withCont ? `<div class="btns"><button type="button" class="btn pri" data-a="trash-fixed-ok">Continue</button></div>` : '';
    // Done tells only the press that just ran (fixed): the apps where every change succeeded, each as what it did
    // there (scores changed, or only formats added); each failure as it was.
    const { ok, did = {}, failed } = t.fixed;
    const chose = ok.filter((w) => !did[w] || did[w].changed > 0);
    const added = ok.filter((w) => did[w] && !did[w].changed && did[w].made);
    const head = chose.length ? check('ok', `<b>Done. ${names_(chose)} now choose${chose.length > 1 ? '' : 's'} higher-quality copies first.</b>`) : '';
    const adds = added.map((w) => check('ok', `<b>${chose.length ? '' : 'Done. '}Added ${plural(did[w].made, 'TRaSH format')} to ${APP[w]}.</b>`)).join('');
    const bad = failed.length ? `<div class="badbox" role="alert">${failed.map((f) => `<span>${esc(f.words)}</span>`).join('')}</div>` : '';
    return `${head}${adds}${bad}${searchLines(s, t)}${trouble(s, t)}${cont}`;
  }
  if (!t.check) return check('wait', `Reading your ${arrsOf(t)} settings…`);
  const fixing = t.arrs.filter((w) => t.check.gaps.some((g) => g.which === w));
  // Each app Fix it changes a score in is told; each with titles to search for is asked to (docs/quality-plan.md).
  const names = names_(fixing);
  const search = searchStep(t, fixing);
  // Only an app with upgrades on in some profile replaces a file; one with them off everywhere is said not to.
  const off = new Set((t.check.notes ?? []).filter((n) => n.kind === 'upgrades-off').map((n) => `${n.which}:${n.profileId}`));
  const swaps = (search?.apps ?? fixing).filter((w) => t.check.apps.find((a) => a.which === w)?.profiles.some((p) => !off.has(`${w}:${p.id}`)));
  const one = search ? 'one' : 'a better copy';
  const finds = !swaps.length ? '' : swaps.length > 1 ? `When they find ${one}, ${names_(swaps)} replace the old file, as they always do. ` : `When it finds ${one}, ${names_(swaps)} replaces the old file, as it always does. `;
  const back = t.check.back?.length ? `<p>Some scores MediaPeer set in ${names_(t.check.back)} were changed since. Notifiarr or Recyclarr can do this, if they manage these formats. Press Fix it again.</p>` : '';
  const tells = `Tells ${names} to choose higher-quality copies first${lastResort(t) ? ', and reduced-quality ones only when nothing better exists' : ''}.`;
  const does = search
    ? `<p>Fix it does two things:</p>
  <ol class="tsteps"><li>${tells}</li><li>${search.words}</li></ol>`
    : `<p>Fix it ${tells.charAt(0).toLowerCase()}${tells.slice(1)}</p>`;
  return `${back}<p>${reduced(t, fixing)}</p>
  ${does}
  ${alsoLines(t)}${noteLines(t)}<p class="mut">${finds}MediaPeer itself deletes nothing. Everything else in your ${names} stays the same. You can undo it any time in Settings.</p>
  <div class="btns">${busyBtn(s, 'trash-apply', 'Fix it', 'Starting…', 'data-a="trash-apply"')}</div>${exactFold(s, t)}${trouble(s, t)}`;
}

// Step 2: the titles counted below the bar that each app Fix it changes monitors, which Fix it asks it to search for
// better copies of (src/trashRun.ts, sendSearch); an app with none is not asked, and not named. Before the count is
// ready, Fix it counts first. undefined: nothing to search for.
function searchStep(t, fixing) {
  const files = t.check.files;
  if (!files) {
    return { apps: fixing, words: `Counts your reduced-quality copies, then asks ${names_(fixing)} to search for better copies of the ones ${fixing.length > 1 ? 'they monitor' : 'it monitors'}.` };
  }
  const per = [
    { which: 'radarr', n: files.radarr?.movies ?? 0, m: files.radarr?.monitored ?? 0, noun: 'movie' },
    { which: 'sonarr', n: files.sonarr?.episodes ?? 0, m: files.sonarr?.monitored ?? 0, noun: 'episode' },
  ].filter((x) => fixing.includes(x.which) && x.m > 0);
  if (!per.length) return undefined;
  const apps = per.map((x) => x.which);
  const what = per.every((x) => x.m === x.n)
    ? per.length === 1 && per[0].m === 1
      ? `that ${per[0].noun}`
      : `${per.some((x) => x.m === 1) ? 'the' : 'those'} ${andList(per.map((x) => plural(x.m, x.noun)))}`
    : `${andList(per.map((x) => `${fmt(x.m)} of those ${x.noun}s`))}, the ones ${apps.length > 1 ? 'they monitor' : 'it monitors'}`;
  return { apps, words: `Asks ${names_(apps)} to search for better copies of ${what}.` };
}

// Whether Fix it lets re-encodes in anywhere as a last resort; where a profile refuses them entirely, a line says so.
const lastResort = (t) => t.check.gaps.some((g) => g.format === 'x265 (HD)' && g.score > -10000);
const names_ = (apps) => apps.map((w) => APP[w]).join(' and ');
// A profile in plain words: "Sonarr's WEB-1080p".
const whose = (g) => `${APP[g.which]}'s ${esc(g.profile)}`;
const profilesOf = (gaps) => andList([...new Set(gaps.map(whose))]);

// The cases docs/quality-plan.md names, one plain line each, only when they apply, so the sentences above stay true:
// where Fix it refuses re-encodes entirely, and the formats it adds. None for a member close to TRaSH (a minimum of
// -1500, upgrades on), whose only change is the score of re-encodes.
export function alsoLines(t) {
  const lines = [];
  const strict = t.check.gaps.filter((g) => g.format === 'x265 (HD)' && g.score <= -10000);
  if (strict.length) {
    const one = new Set(strict.map(whose)).size === 1;
    lines.push(`In ${profilesOf(strict)}, reduced-quality copies will be refused entirely, because ${one ? 'that profile already refuses' : 'those profiles already refuse'} anything scored below zero.`);
  }
  for (const a of t.check.apps) if (a.missing?.length) lines.push(`Adds ${plural(a.missing.length, 'custom format')} from the TRaSH Guides to ${APP[a.which]}, which doesn't have them yet.`);
  return lines.map((l) => `<p>${l}</p>`).join('');
}

// What MediaPeer leaves alone in a profile and says, before and after Fix it: upgrades off, and a profile that accepts
// anything. MediaPeer writes nothing for either.
export function noteLines(t) {
  const notes = t.check?.notes ?? [];
  const lines = [];
  for (const which of ['radarr', 'sonarr']) {
    const off = notes.filter((n) => n.kind === 'upgrades-off' && n.which === which);
    if (off.length) lines.push(`Upgrades are off in ${profilesOf(off)}, so ${APP[which]} won't replace copies you already have there. You can turn them on in ${APP[which]}.`);
  }
  for (const n of notes.filter((x) => x.kind === 'accepts-all')) lines.push(`${whose(n)} accepts anything, so reduced-quality copies still come in there.`);
  return lines.map((l) => `<p class="mut">${l}</p>`).join('');
}

// "Some of your movies and shows are reduced-quality copies: 51 movies and 891 episodes."
// Movies and shows are named only for what was counted.
function reduced(t, apps) {
  const files = t.check.files;
  const movies = files?.radarr?.movies ?? 0;
  const episodes = files?.sonarr?.episodes ?? 0;
  if (!movies && !episodes) return `${names_(apps)} can still download reduced-quality copies.`;
  const what = andList([movies && 'movies', episodes && 'shows'].filter(Boolean));
  const parts = [movies && plural(movies, 'movie'), episodes && plural(episodes, 'episode')].filter(Boolean);
  return `Some of your ${what} are reduced-quality copies: <b>${parts.join(' and ')}</b>.`;
}

const PLAIN = { LQ: 'Copies from poor-quality groups', 'LQ (Release Title)': 'Copies with poor-quality release names', 'BR-DISK': 'Raw disc copies', '3D': '3D copies', 'x265 (HD)': 'Reduced-quality copies (x265 re-encodes)' };

// See exact changes: profile by profile, each score from what it is to what it becomes; then each format you scored
// yourself, kept as you set it, with Block on each profile.
function exactFold(s, t) {
  const { gaps, own } = t.check;
  if (!gaps.length && !own.length) return '';
  const open = s.open.has('trash-exact');
  const fold = `<button type="button" class="link" data-a="fold" data-key="trash-exact" aria-expanded="${open}">${open ? 'Hide exact changes' : 'See exact changes'}</button>`;
  return `<div class="quiet">${fold}${open ? `${exact(t)}${ownRows(s, own)}` : ''}</div>`;
}

// Every score Fix it changes, from what it is to what it becomes, profile by profile; then the formats it adds.
function exact(t) {
  const gaps = t.check.gaps;
  if (!gaps.length) return '';
  const by = new Map();
  for (const g of gaps) {
    const key = `${g.profile} (${APP[g.which]})`;
    by.set(key, [...(by.get(key) ?? []), `${g.format} ${g.was} → ${g.score}`]);
  }
  const made = t.check.apps.filter((a) => a.missing?.length).map((a) => [`${APP[a.which]}: new custom formats`, a.missing]);
  const rows = [...by, ...made].map(([p, lines]) => `<div class="row"><span class="grow"><b>${esc(p)}</b><span class="mut">${esc(lines.join('; '))}</span></span></div>`).join('');
  const unset = gaps.some((g) => !g.was) ? 'A score of 0 counts as not set: MediaPeer only sets a score that was 0, or one you chose Block for. ' : '';
  // A profile whose x265 gap closes and that holds anime: anime is often x265, which the bar lets through. With the
  // last resort, x265 anime stays allowed; in a profile that refuses anything below zero, it is refused.
  const anime = gaps
    .filter((g) => g.format === 'x265 (HD)' && (t.anime ?? []).includes(`${g.which}:${g.profileId}`))
    .map((g) =>
      g.score > -10000
        ? `<p class="mut">${esc(g.profile)} (${APP[g.which]}) also holds anime; anime is often x265 and stays allowed, but ${APP[g.which]} will prefer other copies when they exist.</p>`
        : `<p class="mut">${esc(g.profile)} (${APP[g.which]}) also holds anime; x265 anime copies will be refused there, because that profile already refuses anything scored below zero.</p>`,
    )
    .join('');
  return `<div class="list">${rows}</div>${anime}<p class="mut">${unset}MediaPeer changes no other score or setting: your own scores, upgrades, minimum and cutoff, the qualities each profile allows and its size limits stay. If Recyclarr or Notifiarr manages these formats, its next sync can undo this.</p>`;
}

// A TRaSH format you scored yourself: kept as you set it, unless you choose Block in that profile. One line a format.
function ownRows(s, own) {
  return [...new Set(own.map((o) => o.format))]
    .map((format) => {
      const rows = own
        .filter((o) => o.format === format)
        .map((o) => {
          const key = `trash-own:${o.key}`;
          const pick = (block, label) => (o.block === block ? `<span class="pill ${block ? 'warn' : 'ok'}">${label}</span>` : busyBtn(s, `${key}:${block}`, label, '…', `data-a="trash-own" data-key="${esc(o.key)}" data-block="${block}"`, 'btn slim'));
          return `<div class="row"><span class="grow">${esc(o.profile)} (${APP[o.which]}) <span class="mut">${o.score ? `scored ${o.score}` : 'not scored'}</span></span>${pick(false, 'Keep')}${pick(true, 'Block')}</div>`;
        })
        .join('');
      return `<p><b>${esc(PLAIN[format] ?? format)}: kept as they are, unless you choose Block</b></p><div class="list">${rows}</div>`;
    })
    .join('');
}

const trouble = (s, t) => {
  const failed = (t.check?.apps ?? []).filter((a) => a.error).map((a) => `<span>MediaPeer couldn't check ${APP[a.which]}: ${esc(a.error)}.</span>`);
  return failed.length ? `<div class="badbox">${failed.join('')}${busyBtn(s, 'trash-check', 'Check again', 'Checking…', 'data-a="trash-check"', 'btn')}</div>` : '';
};

// Each app's own search for better copies, as the app last told it: under way, or when and how it ended; one that ended
// without completing has Search again, as has one from an earlier MediaPeer, which named no titles (no titles count):
// Radarr's and Sonarr's cutoff-unmet search, which skips a copy whose quality meets the cutoff, whatever its format
// score. Lower quality is promised only for the titles a completed search named.
function searchLines(s, t) {
  const job = running(s.view, 'trash');
  const noun = (which) => (which === 'radarr' ? 'movie' : 'episode');
  const lines = Object.entries(t.searches ?? {}).map(([which, x]) => {
    const name = APP[which];
    const of = x.titles ? ` of ${plural(x.titles, noun(which))}` : '';
    if (!x.endedAt) return `<p class="mut">${name} is looking for better copies${of} now.</p>`;
    const when = clockAgo(s.now - Date.parse(x.endedAt));
    const again = job ? '' : `<div class="btns">${busyBtn(s, `trash-search:${which}`, 'Search again', 'Starting…', `data-a="trash-search" data-which="${which}"`, 'btn slim')}</div>`;
    if (x.status === 'completed' && !x.titles) return `<p class="mut">An earlier version of MediaPeer asked ${name} to search only for copies below your quality cutoff, which leaves out most reduced-quality copies.</p>${again}`;
    if (x.status === 'completed') return `<p class="mut">${name} finished looking for better copies${of}, ${when}.</p>`;
    const said =
      x.status === 'not started'
        ? `${name}'s search for better copies${of} didn't start, ${when}.`
        : x.status === 'unknown'
          ? `MediaPeer can't tell whether ${name} finished looking for better copies${of}: ${name} no longer knows the search (it may have restarted).`
          : `${name} stopped looking for better copies${of} (${esc(x.status)}), ${when}.`;
    return `<p class="mut">${said}</p>${again}`;
  });
  // Only an app whose search completed has looked, and only for the titles it named.
  const completed = Object.entries(t.searches ?? {}).filter(([, x]) => x.status === 'completed' && x.titles).map(([w]) => w);
  const one = completed.length === 1;
  const lower = completed.length ? `<p class="mut">When ${names_(completed)} find${one ? 's' : ''} nothing better for one of them, MediaPeer still shares it, marked Lower quality.</p>` : '';
  return `${lines.join('')}${lower}`;
}

const clockAgo = (ms) => (ms < 60_000 ? 'just now' : ms < 3_600_000 ? `${Math.round(ms / 60_000)} min ago` : ms < 86_400_000 ? `${Math.round(ms / 3_600_000)} h ago` : `${Math.round(ms / 86_400_000)} days ago`);

const arrsOf = (t) => t.arrs.map((w) => APP[w]).join(' and ');

// Undo, on the Quality tab and Settings: the profiles MediaPeer changed, each with Undo, and Undo everything.
export function undoCard(s) {
  const t = trashOf(s);
  if (!t?.arrs.length && !t?.changed.length && !t?.made?.length) return '';
  const job = running(s.view, 'trash');
  const name = (key) => {
    const [which, id] = key.split(':');
    const p = t.check?.apps.find((a) => a.which === which)?.profiles.find((x) => String(x.id) === id);
    return `${p ? p.name : `Profile ${id}`} (${APP[which]})`;
  };
  // Formats MediaPeer made in an app where no profile of its own is left: still there, for Undo everything.
  const leftover = (t.made ?? []).filter((w) => !t.changed.some((k) => k.startsWith(`${w}:`)));
  const rows = t.changed
    .map((key) => {
      const [which, id] = key.split(':');
      return `<div class="row"><span class="grow"><b>${esc(name(key))}</b><span class="mut">Changed by MediaPeer</span></span>${job ? '' : busyBtn(s, `trash-undo:${key}`, 'Undo', 'Undoing…', `data-a="trash-undo" data-which="${which}" data-id="${id}"`, 'btn slim')}</div>`;
    })
    .join('');
  const buttons = job
    ? ''
    : `<div class="btns">${busyBtn(s, 'trash-check', 'Check again', 'Checking…', 'data-a="trash-check"', 'btn')}${t.changed.length || leftover.length ? busyBtn(s, 'trash-remove-all', 'Undo everything', 'Undoing…', 'data-a="trash-remove-all"', 'btn') : ''}</div>`;
  const made = leftover.length ? `<p class="mut">Formats MediaPeer added to ${names_(leftover)} are still there. Undo everything takes them away.</p>` : '';
  const says = rows
    ? `<div class="list">${rows}</div>${made}<p class="mut">Undo takes back only what MediaPeer changed there. A setting you changed since stays yours. Leaving the group or taking MediaPeer out undoes all of it.</p>`
    : made || `<p class="mut">MediaPeer has changed nothing in ${arrsOf(t) || 'Radarr or Sonarr'}.</p>`;
  const note = t.note ? `<p>${esc(t.note)}</p>` : '';
  // An app connected at another address than the one MediaPeer changed: Undo won't touch it until the member says it
  // is the same one, and MediaPeer finds every profile and format it changed there.
  const moved = (t.elsewhere ?? [])
    .map(({ which, was }) => {
      const app = APP[which];
      const line = was ? `MediaPeer changed the ${app} at ${esc(was)}. ${app} is connected at another address now, so MediaPeer won't undo anything there.` : `MediaPeer can't tell whether the ${app} connected now is the one it changed before, so it won't undo anything there.`;
      return `<p>${line}</p>${job ? '' : `<div class="btns">${busyBtn(s, `trash-move:${which}`, `This is the same ${app} at a new address`, 'Checking…', `data-a="trash-move" data-which="${which}"`, 'btn slim')}</div>`}`;
    })
    .join('');
  return `<div class="card"><h2>Undo</h2>${note}${moved}${says}${buttons}</div>`;
}

// On the Library page, one quiet line per friend whose MediaPeer left titles out for their quality: it opens to the
// titles, each with its reason, or with whose copy you get instead. Nothing to press.
export function notSharedLines(s) {
  const from = s.view.quality?.fromFriends ?? [];
  return from
    .map((f) => {
      const key = `not-shared-${f.friend}`;
      const open = s.open.has(key);
      const line = `${plural(f.titles.length, 'title')} from ${esc(cap(f.name))} ${f.titles.length === 1 ? "isn't" : "aren't"} shared: they are reduced-quality copies`;
      const list = open
        ? `<div class="list">${f.titles.map((t) => `<div class="row"><span class="grow">${esc(t.title)}</span><span class="mut">${t.instead ? `Showing ${esc(cap(t.instead))}'s copy instead` : esc(t.why)}</span></div>`).join('')}</div>`
        : '';
      return `<div class="quiet"><button class="link" data-a="fold" data-key="${esc(key)}" aria-expanded="${open}">${line}</button>${list}</div>`;
    })
    .join('');
}
