// MediaPeer's own Tailscale machine: the sign-in, and the steps in Tailscale that let two friends reach each other.
// view.tailscale is 'off' when MediaPeer runs without one; then none of this shows.
import { why } from './kept.js';
import { busyBtn, cap, check, esc, friendName, pill } from './ui.js';

export const MACHINES = 'https://console.tailscale.com/admin/machines';
export const ACCESS_CONTROLS = 'https://console.tailscale.com/admin/acls';
export const RULES_ITEM = "Changed Tailscale's access rules?";

export const ownTailscale = (view) => view.tailscale.state !== 'off';
export const signedIn = (view) => view.tailscale.state === 'off' || view.tailscale.state === 'running';
// The page reads the view every few seconds while the person signs in, so it moves on by itself.
export const signingIn = (view) => view.tailscale.state === 'starting' || (view.tailscale.state === 'needs-login' && Boolean(view.tailscale.loginUrl));

const machines = `<a href="${MACHINES}" target="_blank" rel="noopener">Machines in Tailscale ↗</a>`;

export function signIn(s) {
  const t = s.view.tailscale;
  if (t.state === 'starting') return check('wait', 'Starting Tailscale…');
  if (t.state === 'error') return `<div class="badbox" role="alert"><span>${esc(t.error)}</span><div class="btns">${busyBtn(s, 'ts-login', 'Try again', 'Trying…', 'data-a="ts-login"', 'btn')}</div></div>`;
  if (t.loginUrl) return `<div class="btns"><a class="btn pri" href="${esc(t.loginUrl)}" target="_blank" rel="noopener">Open Tailscale sign-in ↗</a></div>${check('wait', 'Sign in there. This page moves on by itself.')}`;
  return `<div class="btns">${busyBtn(s, 'ts-login', 'Sign in with Tailscale', 'Getting a sign-in link…', 'data-a="ts-login"')}</div>`;
}

// The setup step before the pairing code.
export function signInStep(s) {
  const w = why(s, 'tsabout', 'Tailscale', "Tailscale is a private link between your server and your friend's, with nothing opened to the internet. Use your Tailscale account, or make a free one. MediaPeer joins it as its own machine.");
  return `<h1>Sign in with Tailscale</h1><p class="sub">Your friend's MediaPeer reaches yours through Tailscale. Sign in once.${w.button}</p>${w.text}
  <div class="card">${signIn(s)}</div>`;
}

const share = (t, f) => `In ${machines}, on <b>${esc(t.name)}</b> pick ⋯ → <b>Share</b> → <b>Copy invite link</b>. Text it to ${f}.`;
const accept = (f) => `Open the invite link ${f} texts you, and accept it.`;

// Before the code, for both of you: each shares their MediaPeer machine with the other and accepts the other's invite,
// because a machine shared in Tailscale answers but never calls out. Shown in the pair step and on the waiting Home.
export function twoWayShare(s) {
  const t = s.view.tailscale;
  if (t.state !== 'running') return '';
  const f = esc(friendName(s.view));
  return `<div class="card"><b>First, in Tailscale</b><ol class="tsteps"><li>${share(t, f)}</li><li>Accept ${f}'s invite link when it comes.</li></ol>
  <p class="mut">Both of you do both. Until each of you has accepted the other's, MediaPeer can't connect.</p>${rulesFold(s)}</div>`;
}

// A shared machine follows the access rules of the tailnet it is shared from (tailscale.com/kb/1084/sharing). This
// grant lets the people it is shared with reach MediaPeer's port on it, and nothing else.
export const accessRule = (t) => `{"src": ["autogroup:shared"], "dst": [${JSON.stringify(t.address)}], "ip": ["tcp:${t.port}"]}`;

// Folded, since most people never change Tailscale's access rules. Like the share steps, it shows only once the
// machine is signed in and has its address.
function rulesFold(s) {
  const t = s.view.tailscale;
  const open = s.open.has('ts-rules');
  const toggle = `<button type="button" class="foldbtn" data-a="fold" data-key="ts-rules" aria-expanded="${open}"><span class="fold">${esc(RULES_ITEM)} <i aria-hidden="true">›</i></span></button>`;
  if (!open) return toggle;
  const rule = accessRule(t);
  return `${toggle}<div class="rules">
  <p class="mut">A share lets ${esc(friendName(s.view))} in only if your access rules allow it. This rule lets the people you share this MediaPeer with reach it, and nothing else:</p>
  <pre class="rule">${esc(rule)}</pre>
  <div class="btns"><button type="button" class="btn slim" data-a="copy" data-text="${esc(rule)}">Copy rule</button><a class="btn slim" href="${ACCESS_CONTROLS}" target="_blank" rel="noopener">Access controls in Tailscale ↗</a></div>
  <p class="mut">There, paste it at the start of the "grants" list, put a comma after it, and press Save.</p></div>`;
}

// Under a friend that did not answer, while this machine is signed in: the share, or the friend's access rules.
export function unreachableHelp(s) {
  const v = s.view;
  if (v.tailscale.state !== 'running' || v.friend.online !== false) return '';
  const f = esc(friendName(v));
  return `<span>Has ${f} shared their MediaPeer with you in Tailscale, and did you accept? If ${f} changed Tailscale's access rules, they add the rule their MediaPeer page shows under "${esc(RULES_ITEM)}". Each of you checks your own.</span>`;
}

// Health on Home: whether the friend can reach this MediaPeer at all.
export function tailscaleRow(view) {
  if (!ownTailscale(view)) return null;
  return ['Tailscale', view.tailscale.state === 'running' ? pill('ok', 'Signed in') : `<a href="#sharing">Sign in on Sharing</a>${pill('bad', 'Signed out')}`];
}

const STATE_PILL = { starting: ['warn', 'Starting'], 'needs-login': ['bad', 'Signed out'], error: ['bad', 'Not running'], running: ['ok', 'Signed in'] };

export function tailscaleCard(s) {
  const v = s.view;
  const t = v.tailscale;
  if (!ownTailscale(v)) return '';
  const f = esc(friendName(v));
  const head = `<div class="head"><h2>Tailscale</h2>${pill(...STATE_PILL[t.state])}</div>`;
  if (t.state !== 'running') return `<div class="card">${head}<p class="mut">${esc(cap(friendName(v)))} can't reach you until MediaPeer is signed in.</p>${signIn(s)}</div>`;
  const both = why(s, 'tsboth', 'sharing in Tailscale', `A machine shared in Tailscale answers but never calls out, so each of you shares with the other. ${esc(cap(friendName(v)))} reaches this MediaPeer only, nothing else of yours.`);
  const expiry = why(s, 'tsexpiry', 'key expiry', `Otherwise Tailscale signs MediaPeer out${t.keyExpiry ? ` on ${new Date(t.keyExpiry).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}` : ''}, and ${f} can't reach you until you sign in again here.`);
  const keep = t.keyExpiry ? `<li>On <b>${esc(t.name)}</b> pick ⋯ → <b>Disable key expiry</b>.${expiry.button}${expiry.text}</li>` : '';
  const signOut = s.open.has('ts-signout')
    ? `<div class="badbox"><b>Sign MediaPeer out of Tailscale?</b><span>${f} can't reach you until you sign in again.</span>
    <div class="btns"><button type="button" class="btn" data-a="fold" data-key="ts-signout">Cancel</button>${busyBtn(s, 'ts-logout', 'Sign out', 'Signing out…', 'data-a="ts-logout"', 'btn danger')}</div></div>`
    : '<div class="btns"><button type="button" class="btn slim" data-a="fold" data-key="ts-signout">Sign out of Tailscale</button></div>';
  return `<div class="card">${head}
  <div class="row"><span class="grow">This MediaPeer</span><b>${esc(t.name)}</b><span class="mut">${esc(t.address)}</span></div>
  <span><b>So you and ${f} reach each other</b>${both.button}</span>${both.text}
  <ol class="tsteps"><li>${share(t, f)}</li><li>${accept(f)}</li>${keep}</ol>
  ${rulesFold(s)}
  ${signOut}</div>`;
}
