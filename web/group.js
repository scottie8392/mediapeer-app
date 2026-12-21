// A group (docs/groups.md): the first choice of setup (join one, or start one), the start page, the join screen with
// its consent, an invite a friend offered, the members on Sharing, and the Group account card on Settings.
import { fixFirst, fixStep, fixUp } from './quality.js';
import { progressBlock, running } from './jobs.js';
import { andList, busyBtn, check, day, esc, fmt, formError, nameOf, pill, until } from './ui.js';

export const GOOGLE_SIGNUP = 'https://accounts.google.com/signup';
export const TAILSCALE_SIGNUP = 'https://login.tailscale.com/start';
export const TAILSCALE_KEYS = 'https://login.tailscale.com/admin/settings/keys';

export const blankGroup = () => ({ mode: 'join', code: '', preview: null, token: '', email: '', password: '', check: null, invite: null, inviteFor: null, removal: null, leaving: false, handTo: '', makeAdmin: null, revealAsk: false, login: null, editing: false, moving: false, chose: false, error: null });

const job = (s) => running(s.view, 'group');
const groupOf = (v) => v.group ?? null;
const offersOf = (v) => v.groupOffers ?? [];
// A suggested Gmail address for the group's Google account, from this MediaPeer's name. Whole, as Google's Create your
// own Gmail address box takes it.
export const suggestedEmail = (v) => `${String(v.me.name).toLowerCase().replace(/[^a-z0-9]+/g, '') || 'our'}.mediapeer.group@gmail.com`;
// The names to type in Google's First name and Last name boxes: the group's, never an address.
export const GOOGLE_NAMES = { first: 'MediaPeer', last: 'Group' };

// One line of what happened in the group, as everyone sees it.
export function lineText(l) {
  const m = esc(l.member);
  const by = esc(l.by);
  if (l.kind === 'started') return `${m} started the group`;
  if (l.kind === 'joined') return `${m} joined, invited by ${by}`;
  if (l.kind === 'left') return `${m} left`;
  if (l.kind === 'admin') return `${by} made ${m} a group admin`;
  return `${by} removed ${m}`;
}

// --- Setup's first choice ---

// Join first and by default: most people are invited. Start is for the one person whose friends have no group yet.
// With Radarr or Sonarr connected, the TRaSH minimum comes first (quality.js): in first-run setup, which has no tabs,
// right here (inline); elsewhere, a pointer to the Quality tab.
export function groupChoice(s, { inline = false } = {}) {
  if (fixUp(s)) return inline ? `<h1>Quality check</h1>${fixIntro(s)}${fixStep(s)}` : `<h1>Join your friends</h1>${fixFirst()}`;
  const g = s.group;
  const v = s.view;
  const offer = offersOf(v)[0];
  if (offer) return `<h1>${offerHead(offer)}</h1>${offerBox(s, offer)}`;
  const choice = (id, title, text) =>
    `<button type="button" class="card choice${g.mode === id ? ' on' : ''}" data-a="group-mode" data-mode="${id}" aria-pressed="${g.mode === id}"><b>${g.mode === id ? '● ' : '○ '}${title}</b><span class="mut">${text}</span></button>`;
  return `<h1>Join your friends</h1><p class="sub">MediaPeer friends share as a group. Everyone in it sees each other's movies and shows in their own library.</p>
  ${choice('join', 'Join a group', 'I have an invite code from a friend.')}
  ${choice('start', 'Start a new group', 'Nobody I know has one yet.')}
  ${g.mode === 'start' ? startPage(s) : joinForm(s)}`;
}

// Above screen 1 only: why the Quality check stands before the group.
const fixIntro = (s) => (s.trashFixed || running(s.view, 'trash') ? '' : '<p class="sub">Everyone in a group shares higher-quality copies. MediaPeer needs one fix first.</p>');

// --- Joining ---

export function joinForm(s) {
  const g = s.group;
  const working = job(s);
  if (working) return `<div class="card">${progressBlock(s, 'group', working.progress, working)}</div>`;
  if (g.preview) return consentBox(s, g.preview, 'data-a="group-join"');
  return `<form class="stack" data-form="group-preview"><label class="lab" for="g-code">Your invite code</label>
  <textarea class="inp" id="g-code" data-g="code" rows="3" autocomplete="off" spellcheck="false" placeholder="Paste what your friend texted you: the whole message, or the code that starts with MPG1-" required>${esc(g.code)}</textarea>
  ${formError(g.error)}<div class="btns">${busyBtn(s, 'group-preview', 'Next', 'Reading the code…', 'type="submit"')}</div></form>`;
}

// The consent (docs/groups.md, "Joining, in plain words"): what joining shares, with whom, and that leaving is open.
function consentBox(s, p, join) {
  const members = andList(p.members.map(esc));
  const outside = p.outside?.length ? `<span class="mut">${esc(andList(p.outside))} ${p.outside.length === 1 ? 'is' : 'are'} not in this group. Until they join it, they can't reach your titles, and you can't reach theirs.</span>` : '';
  const what = p.rejoin
    ? `<span>Your MediaPeer moves to the group's new network. Everything you have stays as it is.</span>`
    : `<span>Everyone in it sees the titles in the libraries you ticked, and you see theirs. The members are ${members}. You can leave at any time.</span>`;
  const label = p.rejoin ? 'Move with the group' : 'Join the group';
  return `<div class="card"><b>${p.rejoin ? `Move to ${esc(p.group)}'s new network?` : `Join ${esc(p.group)}?`}</b>${what}${outside}
  ${formError(s.group.error)}<div class="btns"><button class="btn" data-a="group-cancel">Cancel</button>${busyBtn(s, 'group-join', label, 'Joining…', join)}</div></div>`;
}

// An invite a friend connected before the group offered over the link you have today. One whose key ran out can't be
// joined: it says whom to ask, and Got it puts it away, which brings back Join a group for the new one.
const offerHead = (o) => (o.expired ? `${esc(o.by)}'s invite has expired` : `${esc(o.by)} invited you to a group`);
function offerBox(s, o) {
  if (o.expired) return `<p class="sub">Ask ${esc(o.by)} for a new one, and paste it in MediaPeer when it comes.</p><div class="btns"><button type="button" class="btn pri" data-a="group-offer-decline" data-from="${esc(o.from)}">Got it</button></div>`;
  const working = job(s);
  if (working) return `<div class="card">${progressBlock(s, 'group', working.progress, working)}</div>`;
  const p = { group: o.group, members: o.members, outside: [] };
  return `<p class="sub">${esc(o.name)} started a group for MediaPeer friends. Joining moves your connection with ${esc(o.name)} into it: nothing in your libraries changes.</p>
  ${consentBox(s, p, `data-a="group-offer-join" data-from="${esc(o.from)}"`).replace('data-a="group-cancel">Cancel', `data-a="group-offer-decline" data-from="${esc(o.from)}">Not now`)}`;
}

export function offersCard(s) {
  const o = offersOf(s.view)[0];
  if (!o || groupOf(s.view)) return '';
  return `<div class="card"><h2>${offerHead(o)}</h2>${fixUp(s) && !o.expired ? fixFirst() : offerBox(s, o)}</div>`;
}

// --- Starting ---

// The start page's checks (docs/groups.md, "Starting the group"). The group's email counts once it is a whole address,
// or a Gmail name alone (letters, numbers and dots, as Google allows), which is that name at gmail.com; the token's
// check (POST /api/group/check, run by web/app.js as it is pasted) is the answer for this token and this email, kept in
// g.check as { for: startKey(g), state: 'checking' | 'ok' | 'bad', login?, error? }.
export const groupEmail = (g) => {
  const typed = g.email.trim();
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(typed)) return typed;
  return /^[a-z0-9][a-z0-9.]{4,28}[a-z0-9]$/i.test(typed) ? `${typed}@gmail.com` : '';
};
export const startKey = (g) => `${g.token.trim()}\n${groupEmail(g).toLowerCase()}`;
export function startChecks(g) {
  const check = g.token.trim() && g.check?.for === startKey(g) ? g.check : null;
  const google = Boolean(groupEmail(g) && g.password);
  const token = check?.state === 'ok';
  // A token Tailscale took is the proof the group's Tailscale account exists.
  return { google, tailscale: token, token, check, ready: google && token };
}

const copyBtn = (text) => `<button type="button" class="btn slim" data-a="copy" data-text="${esc(text)}">Copy</button>`;

// The guided start: each step has what the person types right where they make it, and a check only once MediaPeer has
// confirmed it. Start the group is the one button, at the end, pressable when every step has its check.
export function startPage(s) {
  const g = s.group;
  const v = s.view;
  const working = job(s);
  if (working) return `<div class="card">${progressBlock(s, 'group', working.progress, working)}</div>`;
  if (offersOf(v).length || groupOf(v)) return '';
  const c = startChecks(g);
  const step = (n, done, title, body, link, label) =>
    `<div class="gstep${done ? ' done' : ''}"><span class="ic ${done ? 'ok' : 'wait'}" aria-label="${done ? 'Confirmed' : `Step ${n}`}">${done ? '✓' : n}</span><div class="grow"><b>${title}</b>
    <div class="btns"><a class="btn${done ? '' : ' pri'}" href="${link}" target="_blank" rel="noopener">${label} ↗</a></div>${body}</div></div>`;
  const address = suggestedEmail(v);
  const email = groupEmail(g);
  const name = (label, value) => `<div class="row"><span class="grow">${label}</span><code>${esc(value)}</code>${copyBtn(value)}</div>`;
  const googleSays = c.google
    ? check('ok', `<b>${esc(email)}</b> and its password are in. MediaPeer can't sign in to Google, so step 3 checks this address against Tailscale.`)
    : g.email.trim() && !email
      ? `<span class="bad">Type the whole address, such as ${esc(address)}.</span>`
      : '';
  const google = `<span class="mut">In Google's sign-up, type the group's name, not yours:</span>${name('First name', GOOGLE_NAMES.first)}${name('Last name', GOOGLE_NAMES.last)}
    <span class="mut">When Google asks for an address, choose <b>Create your own Gmail address</b> and type:</span>${name('Address', address)}
    <span class="mut">If it is taken, Google offers another. Type the address Google gave you here.</span>
    <label class="lab" for="g-email">The group's Gmail address</label><input class="inp" id="g-email" type="text" inputmode="email" data-g="email" value="${esc(g.email)}" autocomplete="off" spellcheck="false" placeholder="${esc(address)}">
    <label class="lab" for="g-pass">Its password (kept on this server only)</label><input class="inp" id="g-pass" type="password" data-g="password" value="${esc(g.password)}" autocomplete="new-password">${googleSays}`;
  const tailscale = `<span class="mut">Choose <b>Sign up with Google</b> and pick ${email ? `<b>${esc(email)}</b>` : 'the account you just made'}.</span>
    <span class="mut">Tailscale then asks you to <b>Add your first device</b>. Don't add one: this account is only for the group. Go straight to step 3 and press <b>Open Tailscale keys</b>.</span>${c.tailscale ? check('ok', 'Confirmed: the token from this account works.') : '<span class="mut">This ticks when the token in step 3 checks out.</span>'}`;
  const tokenSays = !g.token.trim()
    ? '<span class="mut">MediaPeer checks it with Tailscale as soon as you paste it, and changes nothing there until you press Start the group.</span>'
    : !c.check
      ? `<div class="btns"><button type="button" class="btn" data-a="group-check">Check the token</button></div>`
      : c.check.state === 'checking'
        ? `<div class="run" role="status"><span>Checking the token with Tailscale…</span><span class="bar busy" role="img" aria-label="Checking"><i></i></span></div>`
        : c.check.state === 'ok'
          ? check('ok', `Tailscale took the token. The account has no devices of its own${c.check.login ? `, and it is <b>${esc(c.check.login)}</b>, the group's Google account.` : `. Tailscale did not show which Google account made it: be sure it was ${email ? `<b>${esc(email)}</b>` : "the group's"}.`}`)
          : `<div class="badbox" role="alert"><span>${esc(c.check.error)}</span><div class="btns"><button type="button" class="btn" data-a="group-check">Check again</button></div></div>`;
  const token = `<span class="mut">Press <b>Generate API access token…</b>, and Tailscale asks for two things. Type these:</span>${name('Description', 'MediaPeer')}
    <div class="row"><span class="grow">Expiration</span><code>1</code><span class="mut">day</span></div>
    <span class="mut">Press <b>Generate</b>, then <b>Copy</b>, and paste the token here. MediaPeer uses it once, to make the group's own key, which doesn't expire. So there is nothing to renew.</span>
    <label class="lab" for="g-token">The access token</label><input class="inp" id="g-token" data-g="token" value="${esc(g.token)}" autocomplete="off" spellcheck="false" placeholder="tskey-api-…">${tokenSays}`;
  return `<div class="card"><p class="mut"><b>Only start a group if nobody you know has one.</b> If a friend already uses MediaPeer, ask them for an invite instead.</p>
  <p class="mut">A group needs its own Google and Tailscale accounts, made once, that belong to the group and not to you. Then nobody's leaving breaks it. Tailscale is free for up to 50 servers.</p>
  <form class="stack" data-form="group-start">
  ${step(1, c.google, 'Make a Google account for the group', google, GOOGLE_SIGNUP, 'Open Google sign-up')}
  ${step(2, c.tailscale, 'Sign up to Tailscale with it', tailscale, TAILSCALE_SIGNUP, 'Open Tailscale sign-up')}
  ${step(3, c.token, 'Make an access token', token, TAILSCALE_KEYS, 'Open Tailscale keys')}
  <span class="mut">${c.ready ? 'Every step is checked.' : 'Start the group works once every step has its check.'} MediaPeer sets up the group's network with the token, then forgets it.</span>
  ${formError(g.error)}<div class="btns">${busyBtn(s, 'group-start', 'Start the group', 'Starting…', `type="submit"${c.ready ? '' : ' disabled'}`)}</div></form></div>`;
}

// --- Inviting ---

// The invite page (docs/join.html), served by the public repository's GitHub Pages: the steps to join, for a friend
// with MediaPeer or without it.
export const INVITE_PAGE = 'https://scottie8392.github.io/mediapeer-app/join.html';

// The page's link for one invite. Everything is after #, which a browser never sends to the page's host. until is the
// expiry in Unix seconds. code is the code without its MPG1-: MediaPeer before 0.5.0-beta.17 reads a pasted message
// from its first MPG1- on, so the message's one MPG1- is the code at its end.
export const inviteLink = ({ code, from, expiresAt }) => {
  const secs = Math.floor(Date.parse(expiresAt) / 1000);
  return `${INVITE_PAGE}#${new URLSearchParams({ from, ...(secs > 0 && { until: String(secs) }), code: code.replace(/^MPG1-/i, '') })}`;
};

// The message to text with an invite: the page's link first, then where to paste it in MediaPeer, and the code last,
// since the join reads a pasted message from its last MPG1- on (src/group.ts, decodeGroupCode).
export const inviteMessage = (invite) =>
  `${inviteLink(invite)}\n\nJoin my MediaPeer group, so we see each other's movies and shows. Open the link above for the steps. Already have MediaPeer? Open Sharing, press I have an invite (or Join a group), and paste this whole message. No such button? Update MediaPeer first. It works once, within a day.\n\n${invite.code}`;

// An invite made to text (POST /api/group/invite): the ready message, Copy message, and the code alone for anyone who
// wants it. inv.for: the friend connected by code it was made for.
export function inviteBox(s, inv) {
  const f = inv.for && s.view.friends.find((x) => x.id === inv.for);
  if (Date.parse(inv.expiresAt) <= s.now) {
    const again = inv.for ? `data-a="group-invite-for" data-friend="${esc(inv.for)}"` : 'data-a="group-invite"';
    return `<div class="card invite"><b>This invite has expired</b><span class="mut">Invites last a day. If ${f ? esc(nameOf(f)) : 'your friend'} didn't use it, make a new one to text.</span>
  <div class="btns">${busyBtn(s, inv.for ? `group-invite:${inv.for}` : 'group-invite', 'Make a new invite', 'Making an invite…', again)}<button type="button" class="btn" data-a="group-invite-close">Done</button></div></div>`;
  }
  const message = inviteMessage({ code: inv.code, from: s.view.me.name, expiresAt: inv.expiresAt });
  const left = until(inv.expiresAt, s.now);
  return `<div class="card invite"><b>Text this to ${f ? esc(nameOf(f)) : 'your friend'}</b><textarea class="inp" rows="9" readonly aria-label="The message to text">${esc(message)}</textarea>
  <span class="mut">The invite works once${left ? ` and expires ${left}` : ''}. Anyone who has it can join, so text it only to ${f ? esc(nameOf(f)) : 'the friend you mean'}.</span>
  <div class="btns"><button type="button" class="btn pri" data-a="copy" data-text="${esc(message)}">Copy message</button><button type="button" class="btn" data-a="copy" data-text="${esc(inv.code)}">Copy code only</button><button type="button" class="btn" data-a="group-invite-close">Done</button></div></div>`;
}

// A friend connected by code while you are in a group they haven't joined (ui.js outsideGroup). They may still be
// reached over the connection you had before the group, so being online says nothing about the group: the row says,
// whatever the link, that they haven't joined, and where their invite is (src/domain.ts, GroupInvited). It offers a new
// invite when none is out; for one you made, a quiet Make a new one, in case it never went out. more: buttons after it.
export function outsideRow(s, f, more = '') {
  const grp = groupOf(s.view);
  const name = nameOf(f);
  const n = esc(name);
  const i = f.invited;
  const left = i && i.sent !== 'failed' ? until(i.expiresAt, s.now) : null;
  const [head, text] = left
    ? i.sent === 'offer'
      ? [`${n} is invited to your group`, `MediaPeer sent ${n} an invite when you started the group. They'll see it on their MediaPeer's Home. It expires ${left}.`]
      : [`${n} is invited to your group`, `You made an invite for ${n}. Text it to them if you haven't yet. It expires ${left}.`]
    : i?.sent === 'failed'
      ? [`${n} hasn't joined your group yet`, `MediaPeer couldn't send ${n} an invite when you started the group: their MediaPeer may have been off, or need an update. Make one and text it to ${n}.`]
      : i
        ? [`${n} hasn't joined your group yet`, `${n}'s invite expired: invites last a day. Make a new one and text it to ${n}.`]
        : [`${n} hasn't joined your group yet`, `Make an invite and text it to ${n}.`];
  const reached = f.online === true ? ` Until they join, ${n}'s titles still come over the connection you had before the group.` : '';
  const g = s.group;
  const shown = g.invite?.for === f.id;
  const can = grp?.canInvite && !shown;
  const attrs = `data-a="group-invite-for" data-friend="${esc(f.id)}"`;
  const make = !can || (left && i.sent === 'offer') ? '' : left ? `<button type="button" class="linkbtn" ${attrs}${s.busy ? ' disabled' : ''}>Make a new one</button>` : busyBtn(s, `group-invite:${f.id}`, `Make an invite for ${name}`, 'Making an invite…', attrs, 'btn slim');
  const under = shown ? inviteBox(s, g.invite) : g.inviteFor === f.id ? formError(g.error) : '';
  return `<div class="row"><span class="grow"><b>${head}</b><span class="mut">${text}${reached}</span></span>${pill('warn', left ? "Invited, hasn't joined yet" : "Hasn't joined yet")}${make}${more}</div>${under}`;
}

// --- Sharing: the group ---

export function groupCard(s) {
  const v = s.view;
  const grp = groupOf(v);
  if (!grp) {
    if (!v.friends.length || s.group.chose) return offersCard(s) || `<div class="card"><h2>Group</h2>${groupChoice(s)}</div>`;
    return offersCard(s) || `<div class="card"><h2>Group</h2><p class="mut">Move your friends into a group: start one, and each friend you're connected with gets an invite on their Home. Nothing in your libraries changes.</p>
    <div class="btns"><button type="button" class="btn pri" data-a="group-mode" data-mode="start">Start a group</button><button type="button" class="btn" data-a="group-mode" data-mode="join">I have an invite</button></div></div>`;
  }
  if (grp.arriving) return arrivingCard(s, grp);
  const g = s.group;
  const working = job(s);
  const admins = grp.members.filter((m) => m.admin);
  const rows = grp.members.map((m) => {
    const tags = [m.you ? 'you' : '', m.admin ? 'group admin' : '', m.invitedBy ? `invited by ${esc(m.invitedBy)}` : 'started the group'].filter(Boolean).join(' · ');
    const state = m.you ? '' : m.online === true ? '<span class="pill ok">Online</span>' : m.online === false ? '<span class="pill bad">Offline</span>' : '<span class="pill warn">Coming online</span>';
    const more = m.you || working
      ? ''
      : `${grp.admin && !m.admin && admins.length < 3 ? `<button class="btn slim" data-a="group-admin-ask" data-member="${esc(m.id)}">Make group admin…</button>` : ''}<button class="btn slim" data-a="group-remove-ask" data-member="${esc(m.id)}">Remove…</button>`;
    const confirm = g.removal?.id === m.id ? removeConfirm(s, m) : g.makeAdmin === m.id ? adminConfirm(s, m) : '';
    return `<div class="row"><span class="grow"><b>${esc(m.name)}</b><span class="mut">${tags}</span></span>${state}${more}</div>${confirm}`;
  });
  const nudge = grp.members.length > 1 && admins.length < 2 && grp.admin ? `<p class="mut">Make a second group admin. If the group's network is ever lost, a group admin is who can set it up again.</p>` : '';
  const lost = grp.network === 'out' ? `<div class="badbox"><b>Your MediaPeer is not in the group's network now.</b><span>Someone may have removed it, or the network was lost. ${grp.admin ? 'As a group admin you can set up a new network below.' : 'Ask a group admin for a new invite, then paste it under Join a group.'}</span></div>` : '';
  const invite = g.invite && !g.invite.for ? inviteBox(s, g.invite) : grp.canInvite && !working ? `<div class="btns">${busyBtn(s, 'group-invite', 'Invite someone', 'Making an invite…', 'data-a="group-invite"')}</div>` : '';
  const lines = grp.lines.slice(0, 6).map((l) => `<div class="row"><span class="grow">${lineText(l)}</span><span class="mut">${day(l.at)}</span></div>`).join('');
  const leave = working || g.leaving ? '' : `<div class="btns"><button class="btn slim" data-a="group-leave-ask">Leave the group…</button></div>`;
  return `<div class="card"><h2>${esc(grp.name)}</h2><p class="mut">Everyone here sees the titles in each other's ticked libraries. Any member can invite or remove a member; everyone sees who did.</p>
  ${lost}${rows.join('')}${nudge}${working ? progressBlock(s, 'group', working.progress, working) : ''}${invite}
  ${lines ? `<b>What happened</b>${lines}` : ''}${g.leaving ? leaveConfirm(s, grp) : leave}${grp.admin && grp.network === 'out' ? moveForm(s) : ''}${formError(g.error)}</div>`;
}

// Joining or starting, while the work runs behind it: the group as the invite names it, its members coming online one
// by one, and what MediaPeer is doing now. Nothing here waits on a press: the person can carry on.
function arrivingCard(s, grp) {
  const join = grp.arriving.kind === 'join';
  const working = job(s);
  const rows = grp.members.map((m) => {
    const tags = m.you ? (join ? `you · invited by ${esc(m.invitedBy)}` : 'you · started the group') : '';
    return `<div class="row"><span class="grow"><b>${esc(m.name)}</b>${tags ? `<span class="mut">${tags}</span>` : ''}</span>${m.you ? '' : '<span class="pill warn">Coming online</span>'}</div>`;
  });
  const says = join
    ? `You're joining. ${esc(grp.arriving.by)}'s MediaPeer lets yours in, then the members come online here one by one and their titles arrive as they sync. You can carry on meanwhile.`
    : "Your group is being set up: MediaPeer is inviting your friends and moving into the group's network. You can carry on meanwhile; Invite someone shows here when it is ready.";
  return `<div class="card"><h2>${esc(grp.name)}</h2><p class="mut">${says}</p>${rows.join('')}${working ? progressBlock(s, 'group', working.progress, working) : ''}</div>`;
}

function removeConfirm(s, m) {
  const c = s.group.removal.counts;
  const n = esc(m.name);
  const buttons = `<div class="btns"><button class="btn" data-a="group-remove-cancel" autofocus>Cancel</button>${busyBtn(s, 'group-remove', `Remove ${n}`, 'Removing…', `data-a="group-remove" data-member="${esc(m.id)}"${c ? '' : ' disabled'}`, 'btn danger')}</div>`;
  if (!c) return `<div class="badbox"><b>Remove ${n} from the group?</b><span>Counting what goes…</span>${buttons}</div>`;
  const admin = m.admin ? `<span>${n} is a group admin. Their MediaPeer keeps its copy of the group's login.</span>` : '';
  return `<div class="badbox"><b>Remove ${n} from the group?</b><span>For everyone in the group: ${n} can no longer reach anyone's titles, and their server leaves the group's network. Everyone sees that you did it.</span>
  <span><b>Leaves your libraries:</b> ${fmt(c.leaving)} ${c.leaving === 1 ? 'movie or episode' : 'movies and episodes'} only ${n} has, with their hearts and watch progress. Your saved copies and your own files stay.</span>${admin}
  <span>${n} can join again only with a new invite.</span>${buttons}</div>`;
}

function adminConfirm(s, m) {
  const n = esc(m.name);
  return `<div class="badbox"><b>Make ${n} a group admin?</b><span>Your MediaPeer sends the group's login to ${n}'s MediaPeer, sealed so only it can read it. Everyone sees that ${n} is a group admin. It gives ${n} nothing else.</span>
  <div class="btns"><button class="btn" data-a="group-admin-cancel">Cancel</button>${busyBtn(s, 'group-admin', `Make ${n} a group admin`, 'Sending…', `data-a="group-admin" data-member="${esc(m.id)}"`)}</div></div>`;
}

// Leaving asks the last group admin to pick a new one first: without one, nobody can set the group up again.
function leaveConfirm(s, grp) {
  const others = grp.members.filter((m) => !m.you);
  const lastAdmin = grp.admin && grp.members.filter((m) => m.admin).length === 1 && others.length > 0;
  const pick = lastAdmin
    ? `<label class="lab" for="g-hand">You are the only group admin. Who takes over?</label><select class="pick" id="g-hand" data-g="handTo"><option value="">Nobody</option>${others.map((m) => `<option value="${esc(m.id)}"${s.group.handTo === m.id ? ' selected' : ''}>${esc(m.name)}</option>`).join('')}</select>
  ${s.group.handTo ? '' : `<span class="bad">With no group admin, the group can't be set up again if its network is lost.</span>`}`
    : '';
  return `<div class="badbox"><b>Leave ${esc(grp.name)}?</b><span>You stop seeing the members' titles, and they stop seeing yours. Titles only they have leave your libraries; your saved copies and your own files stay.</span>${pick}
  <div class="btns"><button class="btn" data-a="group-leave-cancel">Cancel</button>${busyBtn(s, 'group-leave', 'Leave the group', 'Leaving…', 'data-a="group-leave"', 'btn danger')}</div></div>`;
}

function moveForm(s) {
  const g = s.group;
  return `<form class="stack" data-form="group-move"><b>Set up a new network for the group</b><span class="mut">Sign in to Tailscale with the group's account (Settings → Group account), or make a new one. In <a href="${TAILSCALE_KEYS}" target="_blank" rel="noopener">Tailscale keys ↗</a>, press <b>Generate API access token…</b> and paste the token here. Members who are online move with you; the others get a new invite from you.</span>
  <input class="inp" id="g-move" data-g="token" value="${esc(g.token)}" autocomplete="off" placeholder="tskey-api-…">
  <div class="btns">${busyBtn(s, 'group-move', 'Move the group', 'Moving…', 'type="submit"')}</div></form>`;
}

// --- Settings: the group's account ---

// Every member sees the group's email and its group admins; only a group admin's MediaPeer keeps the login, shown
// after a confirm.
export function accountCard(s) {
  const grp = groupOf(s.view);
  if (!grp) return '';
  const g = s.group;
  const admins = andList(grp.members.filter((m) => m.admin).map((m) => esc(m.name)));
  const email = grp.account ? `<code>${esc(grp.account)}</code>` : 'not set';
  const base = `<div class="row"><span class="grow">Email</span><span>${email}</span></div><div class="row"><span class="grow">Group admins</span><span>${admins || 'none'}</span></div>`;
  if (!grp.admin) return `<div class="card"><h2>Group account</h2>${base}<p class="mut">The group's own Google and Tailscale login. Only group admins keep it.</p></div>`;
  const warn = `<p class="bad"><b>Don't change this unless you know what you're doing.</b></p>`;
  let body;
  if (g.login) {
    body = `<div class="row"><span class="grow">Password</span><code>${esc(g.login.password)}</code></div><div class="btns"><button class="btn" data-a="group-hide">Hide</button><button class="btn slim" data-a="group-edit">Change…</button></div>`;
  } else if (g.revealAsk) {
    body = `<div class="badbox"><b>Show the group's password?</b><span>Anyone who can see this screen can then use it.</span><div class="btns"><button class="btn" data-a="group-reveal-cancel">Cancel</button>${busyBtn(s, 'group-reveal', 'Show it', 'Showing…', 'data-a="group-reveal"')}</div></div>`;
  } else {
    body = `<div class="btns"><button class="btn slim" data-a="group-reveal-ask"${grp.loginKept ? '' : ' disabled'}>Show the login…</button><button class="btn slim" data-a="group-edit">Change…</button></div>${grp.loginKept ? '' : '<p class="mut">This server does not keep the login yet.</p>'}`;
  }
  const edit = g.editing
    ? `<form class="stack" data-form="group-account">${warn}<label class="lab" for="g-aemail">Email</label><input class="inp" id="g-aemail" data-g="email" value="${esc(g.email || grp.account || '')}" autocomplete="off">
  <label class="lab" for="g-apass">Password</label><input class="inp" id="g-apass" type="password" data-g="password" value="${esc(g.password)}" autocomplete="new-password">
  <div class="btns"><button type="button" class="btn" data-a="group-edit-cancel">Cancel</button>${busyBtn(s, 'group-account', 'Save', 'Saving…', 'type="submit"')}</div></form>`
    : '';
  return `<div class="card"><h2>Group account</h2>${base}<p class="mut">You are a group admin: this server keeps the group's login, behind this page's own login. Other members never get the password.</p>${warn}${edit || body}${formError(g.error)}</div>`;
}

// --- Home ---

export function groupNews(s) {
  const grp = groupOf(s.view);
  if (grp?.arriving) return groupCard(s);
  const recent = grp ? grp.lines.filter((l) => l.kind !== 'started' && s.now - Date.parse(l.at) < 7 * 86_400_000).slice(0, 3) : [];
  return offersCard(s) + (recent.length ? `<div class="card"><b>${esc(grp.name)}</b>${recent.map((l) => check('ok', lineText(l))).join('')}</div>` : '');
}
