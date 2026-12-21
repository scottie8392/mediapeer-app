// Sharing's Friends card (docs/several-friends.md, "The page"): each friend with their link, Check now and Remove…;
// removing one asks first and says what goes; and Connect another friend, which makes or takes a code as setup does.
import { outsideRow } from './group.js';
import { codeOut } from './home.js';
import { progressBlock, running } from './jobs.js';
import { linkRow } from './link.js';
import { joinForm, roleChoice } from './setup.js';
import { twoWayShare } from './tailscale.js';
import { busyBtn, esc, fmt, nameOf, outsideGroup, plural, serverLabel, several, until } from './ui.js';

// What a friend gives: with several, the titles only they give, which are the ones that would leave with them.
function gives(view, friend) {
  const t = friend.titles;
  const only = several(view);
  if (!t.movies && !t.shows) return friend.online === null ? 'Not read yet' : only ? `No title only ${esc(nameOf(friend))} has` : 'No titles shared';
  return `${plural(t.movies, 'movie')} · ${plural(t.shows, 'show')}${only ? ` only ${esc(nameOf(friend))} has` : ''}`;
}

export function friendsCard(s) {
  const v = s.view;
  const removing = running(v, 'remove');
  // In a group, its members are on the group card; here are only friends connected by a code.
  const rows = v.friends.filter((f) => !v.group || !f.member).map((friend) => {
    const asked = s.removal?.id === friend.id;
    const remove = asked ? '' : `<button class="btn slim" data-a="remove-ask" data-friend="${esc(friend.id)}"${removing || s.busy ? ' disabled' : ''}>Remove…</button>`;
    const label = `<b>${esc(nameOf(friend))}</b><span class="mut">${gives(v, friend)}</span>`;
    return (outsideGroup(v, friend) ? outsideRow(s, friend, remove) : linkRow(s, friend, { label, more: remove })) + (asked ? removalConfirm(s, friend) : '');
  });
  const left = v.invite && until(v.invite.expiresAt, s.now);
  const out = left && !s.open.has('connect') ? `<p class="mut">A code for a new friend is out. It works once and expires ${left}.</p>` : '';
  const connect = s.open.has('connect') || removing ? '' : `<div class="btns"><button class="btn" data-a="connect-open">Connect another friend</button></div>`;
  return `<div class="card"><h2>Friends</h2>${rows.join('')}${removing ? progressBlock(s, 'remove', removing.progress, removing) : ''}${out}${connect}</div>`;
}

// Removing a friend is a deletion, so it says what goes and what stays, with the counts from GET /api/friends/<id>/removal.
function removalConfirm(s, friend) {
  const v = s.view;
  const n = esc(nameOf(friend));
  const sv = serverLabel(s);
  const c = s.removal.counts;
  const buttons = `<div class="btns"><button class="btn" data-a="remove-cancel" autofocus>Cancel</button>${busyBtn(s, 'remove', `Remove ${n}`, 'Removing…', `data-a="remove"${c ? '' : ' disabled'}`, 'btn danger')}</div>`;
  if (!c) return `<div class="badbox"><b>Remove ${n}?</b><span>Counting what goes…</span>${buttons}</div>`;
  const t = friend.titles;
  const leaves = !v.titles.writing
    ? `<b>Your ${sv}</b> has none of ${n}'s titles yet, so nothing leaves it.`
    : c.leaving
      ? `<b>Leaves your ${sv}:</b> ${plural(t.movies, 'movie')} and ${plural(t.shows, 'show')} (${plural(t.episodes, 'episode')}) only ${n} has, with their hearts and watch progress.`
      : `<b>Nothing leaves your ${sv}:</b> another friend has every title ${n} has.`;
  const others = v.friends.filter((f) => f.id !== friend.id);
  const other = others.length === 1 ? esc(nameOf(others[0])) : 'another friend';
  const stays = [
    ...(c.staying && v.titles.writing ? [`${fmt(c.staying)} movies and episodes ${other} also ${others.length === 1 ? 'has' : 'have'}, which then play from ${others.length === 1 ? other : 'them'}`] : []),
    ...(c.copies ? [`the ${fmt(c.copies)} ${c.copies === 1 ? 'copy' : 'copies'} saved for you`] : []),
    'your own files',
  ];
  const staysLine = `<b>Stays:</b> ${stays.length > 1 ? `${stays.slice(0, -1).join('; ')}; and ${stays.at(-1)}` : stays[0]}.`;
  const ask = c.asking ? `<span><b>Get it back?</b> ${plural(c.asking, 'title')} you hearted or are watching ${c.asking === 1 ? 'leaves' : 'leave'} with no copy. Home asks about each one, as when a friend deletes a title.</span>` : '';
  const last = others.length ? '' : `<span>${n} is your only friend, so the page goes back to <b>Connect with a friend</b>.</span>`;
  return `<div class="badbox"><b>Remove ${n}?</b><span>${leaves}</span><span>${staysLine}</span>${ask}
  <span>${n} can no longer reach your titles. ${n}'s MediaPeer will say yours no longer knows theirs.</span>${last}${buttons}</div>`;
}

// Connect another friend: the same choice as setup's pair step, the Tailscale shares for the new friend, then the code.
export function connectAnother(s) {
  if (!s.open.has('connect')) return '';
  const v = s.view;
  const role = s.wiz.role;
  const intro = 'Text this code to your new friend. When they type it in, their titles join your libraries at the next sync, with no duplicates.';
  const first =
    role !== 'first'
      ? ''
      : `<div class="card">${v.invite ? codeOut(s, intro) : `<p class="mut">Make a code and text it to your new friend. It works once and lasts 24 hours.</p><div class="btns">${busyBtn(s, 'make-code', 'Make my code', 'Making a code…', 'data-a="make-code"')}</div>`}</div>`;
  const join = role === 'join' ? `<div class="card">${joinForm(s)}</div>` : '';
  return `<div class="card"><h2>Connect another friend</h2><p class="mut">One of you makes a code, the other types it in. Their titles join your libraries at the next sync, with no duplicates.</p>
  <div class="btns"><button class="btn" data-a="connect-close">Cancel</button></div></div>
  ${twoWayShare(s, 'your new friend')}
  ${roleChoice(s, 'join', 'My friend sent me a code', 'Type it in and connect now.')}
  ${roleChoice(s, 'first', 'Make a code for my friend', 'Text it to them. It works once and lasts 24 hours.')}
  ${join}${first}`;
}
