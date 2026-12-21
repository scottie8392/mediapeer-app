import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { View } from '../../src/view.ts';
import { initialState, renderMain, renderSide, routeOf } from '../../web/render.js';
import { tourButton, tourCaption, tourRoute, tourStops, tourTarget } from '../../web/tour.js';
import { LIBRARIES, STATES } from './fixture.ts';

// A founder's friend connected by code who hasn't joined the group yet (docs/groups.md, "Moving the pair connected
// today"), on Home and Sharing; and the tour after Walk through setup again (web/tour.js).

function page(state: string, route = 'home', change: (s: any) => void = () => {}) {
  const s = initialState() as any;
  Object.assign(s, { auth: { state: 'in', user: 'Sam' }, view: STATES[state]!() as View, now: Date.parse('2026-12-11T18:00:00Z'), libraries: LIBRARIES });
  s.route = routeOf(s.view, `#${route}`);
  change(s);
  return s;
}
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ').replace(/ ([.,])/g, '$1');

test("a friend invited to your group hasn't joined it, online or not: Home says who sent the invite, with nothing to press", () => {
  for (const online of [false, true, null]) {
    const s = page('group-founded', 'home', (x) => (x.view.friends[0].online = online));
    const html = renderSide(s) + renderMain(s);
    const words = text(html);
    assert.match(words, /Alex is invited to your group MediaPeer sent Alex an invite when you started the group\. They'll see it on their MediaPeer's Home\. It expires in 23 hours\./);
    assert.match(words, /Invited, hasn't joined yet/);
    assert.equal(/Until they join, Alex's titles still come over the connection you had before the group\./.test(words), online === true, 'reached over the old link: said, and still not joined');
    assert.doesNotMatch(words, /Alex is online|Alex is offline|hasn't shared their MediaPeer|Something needs a look|Not reached/);
    assert.doesNotMatch(html, /data-a="(link-check|recheck|group-invite-for)"/, 'no Check now, Sync now or new invite while one is out');
    assert.match(words, /Alex hasn't joined your group yet/, 'the pill says it plainly');
  }
  const code = renderMain(page('group-founded-code'));
  assert.match(text(code), /Alex is invited to your group You made an invite for Alex\. Text it to them if you haven't yet\. It expires in 5 hours\. Invited, hasn't joined yet Make a new one/);
  assert.match(code, /class="linkbtn" data-a="group-invite-for"/, 'a quiet way to make another, in case that one never went out');
});

test('an invite that expired, or never reached them, says so and offers a new one for that friend', () => {
  const cases = {
    'group-founded-expired': /Alex hasn't joined your group yet Alex's invite expired: invites last a day\. Make a new one and text it to Alex\. Hasn't joined yet Make an invite for Alex/,
    'group-founded-missed': /Alex hasn't joined your group yet MediaPeer couldn't send Alex an invite when you started the group: their MediaPeer may have been off, or need an update\. Make one and text it to Alex\. Hasn't joined yet Make an invite for Alex/,
    'group-founded-unknown': /Alex hasn't joined your group yet Make an invite and text it to Alex\. Hasn't joined yet Make an invite for Alex/,
  };
  for (const [state, says] of Object.entries(cases)) {
    for (const route of ['home', 'sharing']) {
      const html = renderMain(page(state, route));
      assert.match(text(html), says, `${state} on ${route}`);
      assert.match(html, /data-a="group-invite-for" data-friend="a1e0a1e0"/);
    }
  }
  // Pressed: the message to text shows under the row, and the row says the invite is out.
  const made = (s: any) => {
    s.group.invite = { code: 'MPG1-xyz', expiresAt: '2026-12-12T17:00:00Z', for: s.view.friends[0].id };
    s.view.friends[0].invited = { sent: 'code', expiresAt: '2026-12-12T17:00:00Z' };
  };
  const after = text(renderMain(page('group-founded-expired', 'sharing', made)));
  assert.match(after, /Alex is invited to your group You made an invite for Alex\. Text it to them if you haven't yet\. It expires in 23 hours\. Invited, hasn't joined yet Remove… Text this to Alex https:\/\/scottie8392\.github\.io\/mediapeer-app\/join\.html#from=home&#38;until=\d+&#38;code=xyz Join my MediaPeer group/);
  assert.match(after, /text it only to Alex\. Copy message Copy code only Done/);
  // Left open past its expiry, the box says so and makes a new one for the same friend.
  const stale = renderMain(page('group-founded-expired', 'sharing', (s) => (made(s), (s.now = Date.parse('2026-12-12T17:00:00Z')))));
  assert.match(text(stale), /This invite has expired Invites last a day\. If Alex didn't use it, make a new one to text\. Make a new invite Done/);
  assert.match(stale, /data-a="group-invite-for" data-friend="a1e0a1e0"[^>]*>Make a new invite/);
  assert.doesNotMatch(stale, /Copy message/);
  // A press that failed says why under that friend's row.
  const failed = text(renderMain(page('group-founded-expired', 'home', (s) => Object.assign(s.group, { inviteFor: s.view.friends[0].id, error: 'Tailscale did not answer in time.' }))));
  assert.match(failed, /Make an invite for Alex Tailscale did not answer in time\./);
});

test('the tour: each stop on its real tab, its card lit by data-tour, with Back, Next, Skip and Done', () => {
  const s = page('full', 'settings');
  const stops = tourStops(s).map((x: any) => `${x.route}:${x.id}`);
  assert.deepEqual(stops, ['sharing:group', 'settings:place', 'settings:keep', 'settings:room', 'settings:setup']);
  for (let i = 0; i < stops.length; i++) {
    s.tour = stops[i]!.split(':')[1];
    s.route = tourRoute(s);
    const html = renderMain(s);
    assert.match(html, new RegExp(`<div class="card" data-tour="${tourTarget(s)}"`), `${stops[i]}: its card is on its tab`);
    const caption = tourCaption(s);
    assert.match(caption, /^<h2 id="tour-title">/, 'the heading names the caption');
    assert.match(caption, new RegExp(`${i + 1} of ${stops.length}`));
    assert.equal(/data-a="tour-back"/.test(caption), i > 0);
    assert.equal(/data-a="tour-skip"/.test(caption), i < stops.length - 1);
    assert.match(caption, i < stops.length - 1 ? /id="tour-go" data-a="tour-next">Next</ : /id="tour-go" data-a="tour-done">Done</);
  }
  s.tour = 'place';
  assert.match(text(tourCaption(s)), /Where your friends' titles go Their movies go into your Movies library and their shows into Shows, mixed in with your own\. To use other libraries, pick them here and press Move\./);
  s.tour = 'keep';
  assert.match(text(tourCaption(s)), /What MediaPeer keeps safe When a friend deletes a title you hearted or are watching, MediaPeer keeps it for you\. Hearted: on\. Watching: on\./);
  s.tour = 'room';
  assert.match(text(tourCaption(s)), /Room for copies Copies use at most 250 GB of your drive, and MediaPeer always leaves 15% of it empty\. You change both here\./);
  // Before a friend's titles are in, there is no Where titles show card, so no stop for it.
  assert.deepEqual(tourStops(page('group-alone', 'settings')).map((x: any) => x.id), ['group', 'keep', 'room', 'setup']);
  // A stop that is no longer this MediaPeer's has no caption and no tab: app.js stops the tour there.
  const gone = page('group-alone', 'settings', (x) => (x.tour = 'place'));
  assert.deepEqual([tourCaption(gone), tourRoute(gone), tourTarget(gone)], ['', null, null]);
});

test("Settings' Setup card starts the tour, or resumes one skipped part way", () => {
  const fresh = renderMain(page('full', 'settings'));
  assert.match(text(fresh), /Setup MediaPeer walks you through the first-run steps again, then shows you around the tabs\..* Walk through setup again Show me around/);
  assert.match(fresh, /data-a="tour-start">Show me around</);
  const skipped = page('full', 'settings', (s) => (s.tourLeft = 'keep'));
  assert.match(tourButton(skipped), /data-a="tour-start" data-stop="keep">Resume the tour</);
  assert.match(tourButton(page('full', 'settings', (s) => (s.tourLeft = 'group'))), />Show me around</, 'skipped at the first stop: start again');
  assert.match(tourButton(page('group-alone', 'settings', (s) => (s.tourLeft = 'place'))), />Show me around</, 'a stop this MediaPeer no longer has: start again');
});
