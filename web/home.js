// Home.
import { foldersFound, foldersRow, foldersTrouble } from './folders.js';
import { groupCard, groupNews, outsideRow } from './group.js';
import { progressBlock, running } from './jobs.js';
import { isSaved, keptGroups, keptRow, runLine, showLine } from './kept.js';
import { friendCheck, linkRow } from './link.js';
import { qualityLine } from './quality.js';
import { tailscaleRow, twoWayShare, unreachableHelp } from './tailscale.js';
import { ARR_NAMES, arrOn, busyBtn, bytes, cap, day, esc, fmt, friendName, friendPill, friendsOf, measured, nameOf, outsideGroup, pill, plural, serverLabel, several, until, whoseHtml } from './ui.js';

const ASK_DAYS = 7;
const REASON = { hearted: 'Hearted', watching: 'Being watched' };

function ago(iso, now) {
  const min = Math.floor((now - Date.parse(iso)) / 60_000);
  if (min < 1) return 'just now';
  if (min < 60) return `${plural(min, 'minute')} ago`;
  if (min < 24 * 60) return `${plural(Math.floor(min / 60), 'hour')} ago`;
  return day(iso);
}

export function home(s) {
  const v = s.view;
  if (!v.friends.length) return v.group ? groupHome(s) : waitingHome(s);
  const f = esc(friendName(v));
  const sv = serverLabel(s);
  const t = v.titles;
  const problems = v.lastSync?.problems ?? [];
  const asks = v.asks.filter((a) => a.state === 'open' || a.state === 'failed');
  const saved = v.kept.filter((r) => isSaved(r.copy));
  const copies = keptGroups(v.kept.filter((r) => r.copy.state !== 'none'));
  const sub = problems.length || !foldersFound(v)
    ? 'Something needs a look: see Health below.'
    : asks.length
      ? several(v)
        ? `${asks.length === 1 ? 'A title' : `${asks.length} titles`} you cared about left your friends' libraries. Answer below.`
        : `${f} removed ${asks.length === 1 ? 'a title' : `${asks.length} titles`} you cared about. Answer below.`
      : `${cap(whoseHtml(v))} titles are in your ${sv}. Nothing to do.`;
  return `<div class="scr"><div class="head"><h1>Home</h1>${friendPill(v)}</div><p class="sub">${sub}</p>
  ${groupNews(s)}${asks.length ? asksCard(s, asks) : ''}${qualityLine(s)}${betterCard(s)}
  <div class="grid">
   <div class="card stat"><span class="mut">In your ${sv} from ${f}</span><b>${fmt(t.movies)}</b><span class="mut">movies · ${plural(t.shows, 'show')} · ${plural(t.episodes, 'episode')}</span></div>
   <div class="card stat"><span class="mut">Kept safe</span><b>${fmt(v.kept.length)}</b><span class="mut">hearted, being watched or saved</span></div>
   <div class="card stat"><span class="mut">Saved for you</span><b>${fmt(saved.length)}</b><span class="mut">${savedLine(v, saved)}</span></div>
  </div>
  <div class="cols"><div>${healthCard(s, problems)}</div>
  <div><div class="card"><h2>Saved for you</h2>${v.copyRun ? runLine(v.copyRun.all, 'title') : ''}${
    copies.length
      ? copies.slice(0, 6).map((g) => (g.episodes ? showLine(s, g) : keptRow(s, g))).join('') + (copies.length > 6 ? `<a class="more-link" href="#kept">All ${fmt(copies.length)} in Kept safe</a>` : '')
      : `<p class="mut">Nothing yet. Titles you save, or titles you care about that MediaPeer copies, show up here.</p>`
  }</div></div></div></div>`;
}

// Better copy now (owner, 2026-12-21): titles you have hearted, are watching or saved whose copy was tagged Lower
// quality and is not any more, one line each, a show's episodes on one line. A saved one says your copy is the earlier
// one: it plays from your drive.
const BETTER_ROWS = 5;
const from = (v, id) => {
  const friend = friendsOf(v).find((f) => f.id === id);
  return friend ? `from ${esc(nameOf(friend))}` : '';
};
function betterCard(s) {
  const better = s.view.better ?? [];
  if (!better.length) return '';
  const lines = new Map();
  for (const b of better) {
    const line = lines.get(b.title) ?? { title: b.title, from: b.from, episodes: 0, saved: false };
    if (b.episode) line.episodes += 1;
    line.saved ||= Boolean(b.saved);
    lines.set(b.title, line);
  }
  const all = [...lines.values()];
  const row = (l) => {
    const what = [l.episodes ? plural(l.episodes, 'episode') : '', from(s.view, l.from), l.saved ? 'your saved copy is the earlier one' : ''].filter(Boolean).join(' · ');
    return `<div class="row"><span class="grow"><b>${esc(l.title)}</b><br><span class="mut">${what}</span></span></div>`;
  };
  const more = all.length > BETTER_ROWS ? `<p class="mut">And ${plural(all.length - BETTER_ROWS, 'more title')}.</p>` : '';
  return `<div class="card"><h2>Better copy now</h2><p class="mut">${all.length === 1 ? 'This title now streams' : 'These titles now stream'} in better quality.</p>${all.slice(0, BETTER_ROWS).map(row).join('')}${more}</div>`;
}

function healthCard(s, problems) {
  const v = s.view;
  const sv = serverLabel(s);
  // Sync now shows its sync step by step; a sync MediaPeer started itself shows its count only while it writes.
  const asked = running(v, 'sync');
  const syncing = asked?.progress ?? v.syncing;
  const counting = asked || (syncing && (syncing.step === 'writing' || syncing.step === 'removing'));
  const rows = [
    ['Last sync', syncing ? pill('warn', 'Syncing now') : v.lastSync ? `<span class="mut">${ago(v.lastSync.at, s.now)}</span>${v.lastSync.ok ? '' : pill('bad', 'Problems')}` : '<span class="mut">Not yet</span>'],
    [`Your ${sv}`, pill('ok', 'Linked')],
    foldersRow(s),
    ['Drive space', diskPill(v)],
    tailscaleRow(v),
  ].filter(Boolean);
  const now = counting ? progressBlock(s, 'sync', syncing, asked) : '';
  const trouble = problems.length && !asked ? `<div class="badbox">${problems.map((p) => `<span>${esc(p)}</span>`).join('')}${unreachableHelp(s, v.friends.filter((friend) => friend.online === false && !outsideGroup(v, friend) && !friendCheck(s, friend.id)?.result))}${busyBtn(s, 'recheck', 'Sync now', 'Syncing…', 'data-a="recheck"', 'btn')}</div>` : '';
  return `<div class="card"><h2>Health</h2>${v.friends.map((friend) => (outsideGroup(v, friend) ? outsideRow(s, friend) : linkRow(s, friend))).join('')}${rows.map(([label, value]) => `<div class="row"><span class="grow">${label}</span>${value}</div>`).join('')}${now}${foldersTrouble(s)}${trouble}</div>`;
}

function diskPill(v) {
  const { folderSet, disk, settings, roomBytes } = v.saving;
  if (!folderSet) return pill('warn', 'No folder for saved copies');
  if (!measured(v.saving)) return pill('warn', 'Not measured yet');
  // The disk's room above the minimum free space, against what copies may still take (500 GB when Unlimited).
  // At the storage limit the disk may be roomy, but saving has stopped: that is a warning, not OK.
  const room = disk.free - settings.freeFloor * disk.size;
  const wanted = Math.max(settings.limitBytes === null ? 500e9 : settings.limitBytes - v.saving.usedBytes, 0);
  const tone = room <= 0 ? 'bad' : room < wanted || roomBytes <= 0 ? 'warn' : 'ok';
  return pill(tone, `Can still save ${bytes(Math.max(roomBytes, 0))}`);
}

// The group's first member, before anyone joins: the invite is the one thing to do.
function groupHome(s) {
  const coming = s.view.group.arriving;
  const sub = coming?.kind === 'join' ? "Your friends' titles show here as their MediaPeers come online." : coming ? 'Your group is almost ready.' : 'Your group is ready. Invite a friend: their titles show here once they join.';
  return `<div class="scr"><h1>Home</h1><p class="sub">${sub}</p>${groupCard(s)}</div>`;
}

function waitingHome(s) {
  const v = s.view;
  const sv = serverLabel(s);
  const codeCard = codeOut(s, `Text your friend this code. ${afterCode(s)}`);
  const row = ([label, value]) => `<div class="row"><span class="grow">${label}</span>${value}</div>`;
  const ts = tailscaleRow(v);
  const inTailscale = twoWayShare(s);
  return `<div class="scr"><h1>Home</h1><p class="sub">Setup is done. Waiting for your friend to join.</p>
  <div class="cols"><div><div class="card"><h2>Waiting for your friend</h2>${codeCard}</div>${inTailscale}</div>
  <div><div class="card"><h2>Health</h2>${row([`Your ${sv}`, pill('ok', 'Linked')])}${row(foldersRow(s))}${row(['Your friend', pill('warn', "Hasn't joined yet")])}${ts ? row(ts) : ''}${foldersTrouble(s)}</div></div></div></div>`;
}

function asksCard(s, asks) {
  const v = s.view;
  const f = esc(friendName(v));
  const it = asks.length === 1 ? 'this' : 'these';
  // A friend's size; with several, any friend's.
  const at = several(v) ? "a friend's" : whoseHtml(v);
  const rows = asks
    .map((a) => {
      const id = a.itemKey.startsWith('movie:') ? 'radarr' : 'sonarr';
      const arr = ARR_NAMES[id];
      const canGet = arrOn(v, id);
      const daysLeft = Math.max(1, Math.ceil((Date.parse(a.askedAt) + ASK_DAYS * 86_400_000 - s.now) / 86_400_000));
      const why = a.reasons.map((r) => REASON[r]).join(', ');
      const status =
        a.state === 'failed'
          ? `Could not get it back: ${esc(a.error)}`
          : `${canGet ? `Yes asks ${arr} to download it${a.sizeBytes ? ` (${bytes(a.sizeBytes)} at ${at}; a new download may differ)` : ''}.` : `${arr} is not set up, so MediaPeer can't download it again.`} If you don't answer, it lets go in ${plural(daysLeft, 'day')}.`;
      const key = esc(a.itemKey);
      const yes = canGet ? busyBtn(s, `ask:${a.itemKey}:yes`, a.state === 'failed' ? 'Try again' : 'Get it back', 'Asking…', `data-a="ask" data-key="${key}" data-answer="yes"`) : '';
      const no = busyBtn(s, `ask:${a.itemKey}:no`, canGet ? 'No thanks' : 'OK', 'Saving…', `data-a="ask" data-key="${key}" data-answer="no"`, 'btn');
      return `<div class="row"><span class="grow"><b>${esc(a.title)}</b><br><span class="mut">${esc(why)} · ${status}</span></span><span class="btns">${yes}${no}</span></div>`;
    })
    .join('');
  return `<div class="card ask"><h2>Get it back?</h2><p class="mut">${several(v) ? `None of your friends has ${it} any more` : `${f} no longer has ${it}`}, and you have no copy.</p>${rows}</div>`;
}

// What happens once the friend types in the code. After the last friend was removed, the titles of the next go into
// the libraries picked before, at its first sync, with no Add.
export const afterCode = (s) =>
  s.view.titles.writing
    ? `When they type it in, their titles go into the ${serverLabel(s)} libraries you picked before, at the next sync.`
    : `When they type it in, you'll get the connection checks and choose where the titles go. Nothing is added to your ${serverLabel(s)} before that.`;

// The code out (view.invite): the code itself while this page has it, with what happens when it is typed in (intro), or
// a new one to make. Home while waiting for the first friend, and Connect another friend on Sharing.
export function codeOut(s, intro) {
  const left = until(s.view.invite.expiresAt, s.now);
  const code = s.code?.code;
  return code
    ? `<p class="mut">${intro}</p>
    <div class="big">${esc(code)}</div><span class="mut">Works once · ${left ? `expires ${left}` : 'expired'}</span>
    <div class="btns"><button class="btn" data-a="copy-code">Copy code</button>${busyBtn(s, 'make-code', 'Make a new code', 'Making a code…', 'data-a="make-code"', 'btn')}</div>`
    : `<p class="mut">${left ? `Your code works once and expires ${left}. ` : 'Your code has expired. '}A code is shown only when it is made: if you no longer have it, make a new one.</p>
    <div class="btns">${busyBtn(s, 'make-code', 'Make a new code', 'Making a code…', 'data-a="make-code"')}</div>`;
}

// Home's Saved for you line, in the drive picture's terms: copies in MediaPeer's folder count against the limit;
// copies given to Radarr/Sonarr are the person's own files now, so they are named apart.
function savedLine(v, saved) {
  const limit = v.saving.settings.limitBytes;
  const given = saved.filter((k) => k.copy.state === 'handed-over').length;
  return `${bytes(v.saving.usedBytes)} of ${limit === null ? 'no limit' : bytes(limit)}${given ? ` · ${fmt(given)} managed by ${givenTo(v).join(' and ')}` : ''}`;
}
const givenTo = (v) => [...new Set(v.kept.flatMap((r) => (r.copy.state === 'handed-over' ? [r.copy.arr] : [])))].sort();
