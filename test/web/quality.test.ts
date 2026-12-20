import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { View } from '../../src/view.ts';
import { initialState, renderMain, routeOf } from '../../web/render.js';
import { LIBRARIES, makeLibrary, STATES } from './fixture.ts';

// A screen of the fixture view, as the page draws it.
function screen(state: string, route: string, change: (s: any) => void = () => {}) {
  const s = initialState() as any;
  Object.assign(s, { auth: { state: 'in', user: 'Sam' }, view: STATES[state]!() as View, now: Date.parse('2026-12-11T18:00:00Z'), libraries: LIBRARIES, users: [{ id: 'a1', name: 'Sam', admin: true }], library: makeLibrary(20, 5) });
  s.route = routeOf(s.view, route);
  change(s);
  return renderMain(s);
}
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ');

test('the Quality check, screen 1: what it found in plain words, Keep or Block on a score you set, the exact changes folded away, one button', () => {
  const html = screen('trash-gaps', 'sharing');
  const t = text(html);
  assert.match(t, /3 titles of yours won't be shared: below TRaSH quality/);
  assert.match(t, /Your Radarr ranks re-encodes the same as good copies\. Re-encodes stay allowed but come last\. ! Your Sonarr takes re-encodes\. Your strict profiles will turn them away\. ! They also take copies from poor-quality groups and 3D copies\. They will be turned away\. ! Radarr and Sonarr only upgrade new releases, never your existing ones\. We'll ask them to look once\./);
  assert.match(t, /81 movies and 884 episodes are below the group's quality\./);
  assert.match(t, /Your WEB-1080p \+ Remux \(classic\/rare\) profile allows raw disc copies on purpose \(scored -500\)\. Keep Block/);
  assert.match(t, /What stays the same: everything else\. MediaPeer deletes nothing\. Undo any time in Settings\./);
  assert.doesNotMatch(t, /0 → -1000/, 'the exact changes are folded away');
  assert.match(html, /data-a="trash-apply"[^>]*>Fix it</);
  assert.doesNotMatch(html, /trash-later|Not now|Use the TRaSH minimum|Only stop new ones|Replace now/);
  const open = text(screen('trash-gaps', 'sharing', (s) => s.open.add('trash-exact')));
  assert.match(open, /HD-1080p \(Radarr\) x265 \(HD\) 0 → -1000; LQ 0 → -10000 WEB-1080p \+ Remux \(classic\/rare\) \(Radarr\) 3D 0 → -10000; upgrades on WEB-1080p \(Sonarr\) x265 \(HD\) 0 → -10000/);
});

test('joining or starting a group with Radarr or Sonarr connected: the Quality check comes first, then screen 2, then the choice', () => {
  const t = text(screen('trash-join', 'home'));
  assert.match(t, /Quality check Everyone in a group shares good copies\. One fix first\./);
  assert.match(t, /Fix it/);
  assert.doesNotMatch(t, /Join a group|Start a new group/);
  assert.match(text(screen('trash-fixing', 'home')), /Blocking below-TRaSH copies in your profiles/);
  const fixed = screen('trash-fixed', 'home', (s) => (s.trashFixed = true));
  assert.match(text(fixed), /Radarr and Sonarr are looking for better copies\. Radarr searched for better copies: completed/);
  assert.match(fixed, /data-a="trash-fixed-ok"[^>]*>Continue/);
  assert.match(text(screen('trash-fixed', 'home')), /Join a group/, 'after Continue: the choice');
  assert.match(text(screen('group-setup', 'home')), /Join a group/, 'no Radarr or Sonarr: no step');
});

test('Home: a required card while short of the minimum, with no Not now; none once met', () => {
  const home = screen('trash-gaps', 'home');
  assert.match(text(home), /Quality check .*Fix it/);
  assert.doesNotMatch(home, /Not now|trash-later/);
  assert.doesNotMatch(text(screen('trash-done', 'home')), /Quality check/);
});

test("a friend's older x265 copy shows in Library with a Lower quality tag", () => {
  const html = screen('quality-from-friend', 'library', (s) => (s.library.movies[0].lowerQuality = true));
  assert.match(text(html), /Lower quality/);
  assert.equal(text(screen('quality-from-friend', 'library')).includes('Lower quality'), false);
});

test('changed back: a Notifiarr or Recyclarr sync undid the block, and the card says so', () => {
  assert.match(text(screen('trash-back', 'sharing')), /Something changed your settings back \(Notifiarr or Recyclarr can do this\)\./);
});

test('after the press: Meets the TRaSH minimum, and each held-back title waits for a better copy; Settings lists each profile with Undo and Remove everything', () => {
  const t = text(screen('trash-done', 'sharing'));
  assert.match(t, /Meets the TRaSH minimum\./);
  assert.match(t, /Digger \(2026\) A better copy should exist\. Waiting for it\. Share anyway/);
  assert.match(t, /Quiet Harbor \(2024\) From a low-quality release group · Waiting for a better copy/);
  assert.match(t, /Radarr searched for better copies: completed, 1 min ago\. A new title it found nothing better for is shared, tagged Lower quality\. Sonarr is searching for better copies \(started\)\./);
  const settings = screen('trash-done', 'settings');
  assert.equal(settings.match(/data-a="trash-undo"/g)?.length, 3);
  assert.match(settings, /data-a="trash-remove-all"[^>]*>Remove everything MediaPeer added/);
});

test("setup's last step: the Quality check is needed, with no Set up later, and Continue waits for it", () => {
  const html = screen('trash-setup', 'home', (s) => (s.wiz.keeping = true));
  assert.match(text(html), /Quality check Needed to share/);
  assert.match(html, /data-a="trash-apply"/);
  assert.doesNotMatch(html, /data-part="quality"/);
  assert.match(html, /data-a="keep-done" disabled/);
});
