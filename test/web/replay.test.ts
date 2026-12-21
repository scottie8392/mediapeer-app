import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { View } from '../../src/view.ts';
import { initialState, navFor, renderMain, routeOf } from '../../web/render.js';
import { replayMove, STEPS } from '../../web/replay.js';
import { LIBRARIES, STATES } from './fixture.ts';

// Walk through setup again (#setup), as the page draws it for a member already set up.
function page(state: string, change: (s: any) => void = () => {}) {
  const s = initialState() as any;
  Object.assign(s, { auth: { state: 'in', user: 'Sam' }, view: STATES[state]!() as View, now: Date.parse('2026-12-11T18:00:00Z'), libraries: LIBRARIES });
  s.route = routeOf(s.view, '#setup');
  change(s);
  return s;
}
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ').replace(/ ([.,])/g, '$1');
// Everything a press could change: the view, setup's and the group's fields, what is open, the Quality check's screen.
const stored = (s: any) => JSON.stringify({ view: s.view, wiz: { ...s.wiz, later: [...s.wiz.later] }, group: s.group, open: [...s.open], trashFixed: s.trashFixed, busy: s.busy, cred: s.cred });

test('#setup opens the walkthrough, which is not a tab', () => {
  const s = page('replay-start');
  assert.equal(s.route, 'setup');
  assert.equal(navFor(s.view).some(([id]: string[]) => id === 'setup'), false);
  assert.match(text(renderMain(s)), /Walk through setup again .*MediaPeer changes nothing unless you press a step's own button/);
});

test('walking every step forward and back changes nothing but the step on screen', () => {
  for (const state of ['replay-start', 'replay-met', 'group-admin']) {
    const s = page(state, (x) => Object.assign(x.group, { email: 'sams.mediapeer.group@gmail.com', password: 'a password' }));
    const before = stored(s);
    const seen: string[] = [];
    for (let i = 0; i < STEPS.length; i++) {
      const html = renderMain(s);
      seen.push(text(html.match(/<h1>([^<]*)<\/h1>/)![1]!));
      assert.equal(/data-a="replay-next"/.test(html), i < STEPS.length - 1, `${state}: Next on every step but the last`);
      replayMove(s, s.replay + 1);
    }
    const last = renderMain(s);
    assert.match(last, /data-a="tour-start">Show me around</, 'the last step starts the tour');
    assert.match(text(last), /Skip the tour and finish/);
    for (let i = STEPS.length; i > 0; i--) replayMove(s, s.replay - 1);
    replayMove(s, 'quality');
    assert.equal(stored(s), before, `${state}: no stored state changed`);
    const group = state === 'group-admin' ? "You're in Alex's group" : 'Join your friends';
    assert.deepEqual(seen, ['Walk through setup again', 'Your media server', 'What your friends can see', 'Quality check', group], 'only real choices are steps; the rest is the tour');
  }
});

test('a step already done shows what was chosen, with a green check', () => {
  const at = (state: string, id: string, change: (s: any) => void = () => {}) => page(state, (s) => (replayMove(s, id), change(s)));
  const server = renderMain(at('replay-met', 'server'));
  assert.match(server, /<span class="ic ok" aria-label="Done">✓<\/span><h1>Your media server/);
  assert.match(text(server), /MediaPeer is linked to your Emby at/);
  assert.match(text(renderMain(at('replay-met', 'share'))), /Your friends can see/);
  assert.match(text(renderMain(at('replay-met', 'quality'))), /Radarr and Sonarr choose higher-quality copies first\./);
  const group = renderMain(at('group-admin', 'group'));
  assert.match(group, /<span class="ic ok" aria-label="Done">✓<\/span><h1>You're in Alex&#39;s group<\/h1>/, 'the heading names the group');
  assert.match(text(group), /With Alex and Riley\. Invite someone new .* Make an invite code To leave the group, open Sharing\./);
  assert.doesNotMatch(text(group), /Your group/, 'the heading says it once');
  assert.doesNotMatch(group, /data-form="group-start"|group-clear/, 'in a group: no start page, and the login belongs to the group');
});

test('the group step: an invite to text, made with its own button, and each friend not in the group yet', () => {
  const at = (state: string, change: (s: any) => void = () => {}) => page(state, (s) => (replayMove(s, 'group'), change(s)));
  const alone = renderMain(at('group-alone'));
  assert.match(text(alone), /You're in Alex's group .*Nobody else has joined yet\. Invite someone new MediaPeer makes an invite code for you to text them\. It works once, within a day\. Make an invite code/);
  assert.match(alone, /data-a="group-invite"/);
  const code = 'MPG1-abc_DEF-123';
  const made = renderMain(at('group-alone', (s) => (s.group.invite = { code, expiresAt: '2026-12-12T17:00:00Z' })));
  const box = text(made);
  assert.match(box, /Text this to your friend https:\/\/scottie8392\.github\.io\/mediapeer-app\/join\.html#from=home&#38;until=\d+&#38;code=abc_DEF-123 Join my MediaPeer group, so we see each other's movies and shows\. Open the link above for the steps\. Already have MediaPeer\? Open Sharing, press I have an invite \(or Join a group\), and paste this whole message\. No such button\? Update MediaPeer first\. It works once, within a day\. MPG1-abc_DEF-123 /);
  assert.match(box, /The invite works once and expires in 23 hours\. Anyone who has it can join, so text it only to the friend you mean\. Copy message Copy code only Done/);
  const message = made.match(/data-a="copy" data-text="([^"]*)">Copy message/)![1]!;
  assert.ok(message.endsWith(code) && message.startsWith('https://scottie8392.github.io/mediapeer-app/join.html#from=home'), 'Copy message copies the message: the invite page link first, the code last');
  assert.match(made, new RegExp(`data-a="copy" data-text="${code}">Copy code only`));
  assert.doesNotMatch(made, /data-a="group-invite"/, 'one invite at a time on screen');
  const keyless = text(renderMain(at('group-alone', (s) => (s.view.group.canInvite = false))));
  assert.match(keyless, /You can invite a friend once your MediaPeer has the group's key\. It gets it at the next sync with another member\./);
  const founded = text(renderMain(at('group-founded')));
  assert.match(founded, /You're in Sam's group .*Nobody else has joined yet\. Alex is invited to your group MediaPeer sent Alex an invite when you started the group\. They'll see it on their MediaPeer's Home\. It expires in 23 hours\. Invited, hasn't joined yet Invite someone new .*Make an invite code/, 'who MediaPeer invited by itself, then a code for someone new');
});

test('a step not done is the real one: Fix it, then the real Join or Start a group, with the Gmail, Tailscale and token steps', () => {
  const quality = renderMain(page('replay-start', (s) => replayMove(s, 'quality')));
  assert.match(quality, /data-a="trash-apply"[^>]*>Fix it</);
  assert.doesNotMatch(quality, /aria-label="Done"/);
  const gated = renderMain(page('replay-start', (s) => replayMove(s, 'group')));
  assert.match(gated, /data-a="replay-go" data-step="quality"/);
  const start = renderMain(page('replay-met', (s) => (replayMove(s, 'group'), (s.group.mode = 'start'))));
  assert.match(text(start), /Join a group .*Start a new group .*Make a Google account for the group .*Sign up to Tailscale with it .*Make an access token .*Start the group/);
  assert.match(start, /data-form="group-start"/);
});

test("the Quality check's Done screen has one way on, the walkthrough's Next, which moves on to the group", () => {
  const fixed = { at: '2026-12-11T17:59:00Z', ok: ['radarr', 'sonarr'], did: { radarr: { made: 0, changed: 2 }, sonarr: { made: 0, changed: 2 } }, failed: [] };
  const s = page('replay-met', (x) => (replayMove(x, 'quality'), (x.view.quality.trash.fixed = fixed), (x.trashFixed = true)));
  const html = renderMain(s);
  assert.match(text(html), /Done\. Radarr and Sonarr now choose higher-quality copies first\./);
  assert.doesNotMatch(html, /data-a="trash-fixed-ok"|>Continue</, 'no Continue of its own');
  assert.deepEqual([...html.matchAll(/data-a="(replay-next|replay-back|trash-fixed-ok)"/g)].map((m) => m[1]), ['replay-back', 'replay-next']);
  assert.match(html, /<span class="ic ok" aria-label="Done">✓<\/span><h1>Quality check/, 'the fix done is the step done');
  assert.match(html, /class="btn pri" data-a="replay-next"/);
  replayMove(s, s.replay + 1);
  assert.equal(s.trashFixed, false, 'Next is the Done screen seen');
  assert.doesNotMatch(text(renderMain(s)), /Finish the Quality check first/);
});

test('while in beta, the first screen offers to start fresh: each clear says what it clears and asks once', () => {
  const login = (s: any) => Object.assign(s.group, { email: 'sams.mediapeer.group@gmail.com', password: 'a password' });
  const box = /Testing: start fresh \(only while MediaPeer is in beta\)/;
  assert.doesNotMatch(text(renderMain(page('replay-start'))), box, 'nothing typed and nothing changed: no box');
  const both = renderMain(page('replay-met', login));
  assert.match(text(both), box);
  assert.match(both, /data-a="replay-ask" data-what="login">Clear the saved group login…/);
  assert.match(both, /data-a="replay-ask" data-what="quality">Undo the Quality fix…/);
  assert.doesNotMatch(both, /data-a="group-clear"|data-a="trash-remove-all"/, 'no clear before its confirm');
  const ask = renderMain(page('replay-met', (s) => (login(s), (s.replayAsk = 'quality'))));
  assert.match(text(ask), /Undo every change MediaPeer made to your Radarr and Sonarr profiles\? A setting you changed since stays yours\. Your friends, your group, your saved copies and Tailscale stay as they are\. Cancel Undo the Quality fix/);
  assert.match(ask, /data-a="trash-remove-all"/);
  assert.match(renderMain(page('replay-met', (s) => (login(s), (s.replayAsk = 'login')))), /Clear the group's Gmail address and password from the Start a group step\? Nothing else changes\.[\s\S]*data-a="group-clear"/);
  assert.doesNotMatch(text(renderMain(page('replay-met', (s) => (login(s), (s.view.beta = false))))), box, 'at 1.0: no box');
  assert.doesNotMatch(renderMain(page('group-admin', (s) => ((s.view.beta = true), login(s)))), /data-what="login"/, 'in a group the login is the group\'s');
});

test('S9: Undo the Quality fix names only the apps with changes, says it removes the formats MediaPeer added, and stays while only those are left', () => {
  const ask = (change: (t: any) => void) => text(renderMain(page('replay-met', (s) => (change(s.view.quality.trash), (s.replayAsk = 'quality')))));
  assert.match(ask((t) => ((t.changed = ['radarr:9']), (t.made = ['sonarr']))), /Undo every change MediaPeer made to your Radarr profiles, and remove the custom formats MediaPeer added to Sonarr\? A setting you changed since stays yours\./);
  const only = ask((t) => ((t.changed = []), (t.made = ['sonarr'])));
  assert.match(only, /Remove the custom formats MediaPeer added to Sonarr\? Your friends, your group, your saved copies and Tailscale stay as they are\./);
  assert.doesNotMatch(only, /Radarr|profiles/);
  assert.match(renderMain(page('replay-met', (s) => ((s.view.quality.trash.changed = []), (s.view.quality.trash.made = ['sonarr'])))), /data-what="quality">Undo the Quality fix…/);
});

test("Kept safe: a played episode of a show being watched says Watched, and its season counts it as watched", () => {
  const s = initialState() as any;
  Object.assign(s, { auth: { state: 'in', user: 'Sam' }, view: STATES['kept-watched']!() as View, now: Date.parse('2026-12-11T18:00:00Z') });
  s.route = routeOf(s.view, '#kept');
  s.open.add('show:tvdb:300001');
  const t = text(renderMain(s));
  assert.match(t, /Season 1 · 14 episodes · 13 saved · 1 watched/);
  assert.match(t, /S01E01 Watched · streams from Alex/);
  assert.doesNotMatch(t, /S01E01 Streams from Alex/);
});
