// The link to the friend's MediaPeer, as POST /api/link/check answers it (src/link.ts): each step passed is ticked,
// and the first one that failed says why and what to do. A check takes seconds, never a sync's minutes.
import { MACHINES, ownTailscale, RULES_ITEM, signIn } from './tailscale.js';
import { busyBtn, cap, check, day, esc, nameOf, pill } from './ui.js';

const machines = `<a href="${MACHINES}" target="_blank" rel="noopener">Machines in Tailscale ↗</a>`;
const FAILED_AT = { 'not-signed-in': 0, 'not-shared': 0, offline: 1, 'no-path': 1, 'not-answering': 2, ok: 3 };

// link: { checking, result } from the page state, or null before the first check. f: the friend's name, escaped.
export function linkLines(s, link, f) {
  const r = link && !link.checking ? link.result : null;
  // The Tailscale steps show only when they were checked: with MediaPeer's own Tailscale and a friend on the tailnet.
  const viaTailscale = r ? !['ok', 'not-answering'].includes(r.state) || r.machine !== undefined : ownTailscale(s.view);
  if (!r) {
    const waiting = [...(viaTailscale ? [`Finding ${f}'s machine in Tailscale…`, 'Reaching it…'] : []), `Asking ${f}'s MediaPeer…`];
    return waiting.map((line) => check('wait', line)).join('');
  }
  const m = r.machine ? `<b>${esc(r.machine)}</b>` : '';
  const passed = [`${m} is shared with you`, `Reached ${m} in Tailscale`, `${f}'s MediaPeer answered`].slice(viaTailscale ? 0 : 2, FAILED_AT[r.state]);
  const lines = passed.map((line) => check('ok', line));
  if (r.state !== 'ok') {
    const [headline, fix] = problem(s, r, f);
    lines.push(check('bad', `<b>${headline}</b>`), `<div class="fix">${fix}</div>`);
  }
  return lines.join('');
}

// The last Check now of a friend (s.links, by id). Its answer stands until a sync newer than it says otherwise.
export function friendCheck(s, id) {
  const link = s.links[id];
  return link && !(link.at && s.view.lastSync && Date.parse(s.view.lastSync.at) > link.at) ? link : null;
}

// Whether a friend is reached: what Check now found, else whether the last sync reached them.
export function friendOnline(s, friend) {
  const link = friendCheck(s, friend.id);
  const r = link && !link.checking ? link.result : null;
  return r ? r.state === 'ok' : friend.online;
}

// "Link to Sam" on Home's Health card, one row per friend: whether the last sync reached them, or what Check now found,
// with each step of the check and, when one failed, why and what to do. Sharing's Friends card uses the same row, with
// the friend's name and what they give for label, and more buttons after Check now.
export function linkRow(s, friend, { label = `Link to ${esc(nameOf(friend))}`, more = '' } = {}) {
  const link = friendCheck(s, friend.id);
  const r = link && !link.checking ? link.result : null;
  const online = friendOnline(s, friend);
  const state = link?.checking ? pill('warn', 'Checking…') : online === true ? pill('ok', 'Online') : online === false ? pill('bad', r ? 'Not reached' : 'Offline') : pill('warn', 'Not checked yet');
  const button = busyBtn(s, 'link-check', 'Check now', 'Checking…', `data-a="link-check" data-friend="${esc(friend.id)}"${link?.checking ? ' disabled' : ''}`, 'btn slim');
  const lines = link && (link.checking || (r && r.state !== 'ok')) ? `<div class="linklines">${linkLines(s, link, esc(nameOf(friend)))}</div>` : '';
  return `<div class="row"><span class="grow">${label}</span>${state}${button}${more}</div>${lines}`;
}

// f starts a sentence as F: "Your friend hasn't shared…" before pairing.
function problem(s, r, f) {
  const m = esc(r.machine);
  const F = cap(f);
  switch (r.state) {
    case 'not-signed-in':
      return ['MediaPeer is signed out of Tailscale', signIn(s)];
    case 'not-shared':
      return [
        `${F} hasn't shared their MediaPeer with you yet`,
        `${F} shares it in ${machines}: on their MediaPeer machine, ⋯ → <b>Share</b> → <b>Copy invite link</b>, and texts you the link. Open it and accept it.${r.acceptedYours ? ` ${F} did accept yours.` : ''}`,
      ];
    case 'offline':
      return r.expired
        ? [`${m} is signed out of Tailscale`, `Its key expired. ${F} signs in again on their MediaPeer page.`]
        : [`${m} is offline in Tailscale`, `${r.lastSeen ? `Last online ${day(r.lastSeen)}. ` : ''}${F} checks that their server and MediaPeer are on.`];
    case 'no-path':
      return [`${m} does not answer in Tailscale yet`, 'If it is on, check again in a minute.'];
    case 'not-answering':
      return r.machine
        ? [`MediaPeer on ${m} does not answer`, `${F} checks that MediaPeer is running. If ${f} changed Tailscale's access rules, they add the rule their MediaPeer page shows under "${esc(RULES_ITEM)}".`]
        : [`${F}'s MediaPeer did not answer`, 'Check that it is running and that this box can reach its address.'];
  }
}
