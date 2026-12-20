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
    assert.match(renderMain(s), /href="#home">Finish</, 'the last step leaves to Home');
    for (let i = STEPS.length; i > 0; i--) replayMove(s, s.replay - 1);
    replayMove(s, 'quality');
    assert.equal(stored(s), before, `${state}: no stored state changed`);
    assert.deepEqual(seen, ['Walk through setup again', 'Your media server', 'What your friends can see', 'Quality check', 'Your group', "Where your friends' titles go", 'What MediaPeer keeps safe']);
  }
});

test('a step already done shows what was chosen, with a green check', () => {
  const at = (state: string, id: string, change: (s: any) => void = () => {}) => page(state, (s) => (replayMove(s, id), change(s)));
  const server = renderMain(at('replay-met', 'server'));
  assert.match(server, /<span class="ic ok" aria-label="Done">✓<\/span><h1>Your media server/);
  assert.match(text(server), /MediaPeer is linked to your Emby at/);
  assert.match(text(renderMain(at('replay-met', 'share'))), /Your friends can see/);
  assert.match(text(renderMain(at('replay-met', 'quality'))), /Radarr and Sonarr choose higher-quality copies first\./);
  assert.match(text(renderMain(at('replay-met', 'titles'))), /MediaPeer puts your friends' titles in your Movies and Shows\./);
  const group = renderMain(at('group-admin', 'group'));
  assert.match(text(group), /You're in Alex's group, with Alex and Riley\./);
  assert.doesNotMatch(group, /data-form="group-start"|group-clear/, 'in a group: no start page, and the login belongs to the group');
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
