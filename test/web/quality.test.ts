import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { View } from '../../src/view.ts';
import { initialState, navFor, renderMain, routeOf } from '../../web/render.js';
import { LIBRARIES, makeLibrary, STATES } from './fixture.ts';
import { shownOf as pageShown } from '../../web/quality.js';
import { shownOf } from '../../src/trashMatch.ts';

// A screen of the fixture view, as the page draws it.
function screen(state: string, route: string, change: (s: any) => void = () => {}) {
  const s = initialState() as any;
  Object.assign(s, { auth: { state: 'in', user: 'Sam' }, view: STATES[state]!() as View, now: Date.parse('2026-12-11T18:00:00Z'), libraries: LIBRARIES, users: [{ id: 'a1', name: 'Sam', admin: true }], library: makeLibrary(20, 5) });
  s.route = routeOf(s.view, route);
  change(s);
  return renderMain(s);
}
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ').replace(/ \./g, '.');

// The words of the Quality check, as the owner asked for them (2026-12-20): plain, adult, every sentence naming who does it,
// and every sentence true. For a member in the shape of the owner's settings, nothing between the two steps and the rest.
const SCREEN_1 = [
  'Quality check',
  'Some of your movies and shows are reduced-quality copies: 81 movies and 884 episodes.',
  'Fix it does two things:',
  'Tells Radarr and Sonarr to choose higher-quality copies first, and reduced-quality ones only when nothing better exists.',
  'Asks Radarr and Sonarr to search for better copies of those 81 movies and 884 episodes.',
  'When they find one, Radarr and Sonarr replace the old file, as they always do. MediaPeer itself deletes nothing. Everything else in your Radarr and Sonarr stays the same. You can undo it any time in Settings.',
  'Fix it See exact changes',
].join(' ');

test('the Quality tab, screen 1: plain words, one button, and the exact changes behind See exact changes', () => {
  assert.deepEqual(navFor(STATES['trash-gaps']!()).map(([id]: string[]) => id), ['home', 'library', 'kept', 'sharing', 'quality', 'settings']);
  const html = screen('trash-gaps', 'quality');
  const t = text(html);
  assert.ok(t.includes(SCREEN_1), t);
  assert.doesNotMatch(t.slice(0, t.indexOf('See exact changes')), /re-encode|cutoff|profile|score|squish|blocky/i, 'no jargon on the main screen');
  assert.doesNotMatch(html, /class="ic bad"|data-a="trash-own"/, 'no warning marks, no Keep or Block until See exact changes');
  assert.match(html, /data-a="trash-apply"[^>]*>Fix it</);
  const open = screen('trash-gaps', 'quality', (s) => s.open.add('trash-exact'));
  const o = text(open);
  assert.match(o, /Remux \+ WEB 1080p \(Radarr\) x265 \(HD\) 0 → -1000 Remux \+ WEB 2160p \(Radarr\) x265 \(HD\) 0 → -1000 WEB-1080p \(Sonarr\) x265 \(HD\) 0 → -1000 WEB-1080p \+ Remux \(classic\/rare\) \(Sonarr\) x265 \(HD\) 0 → -1000 A score of 0 counts as not set: MediaPeer only sets a score that was 0, or one you chose Block for\./);
  assert.match(o, /Raw disc copies: kept as they are, unless you choose Block Remux \+ WEB 1080p \(Radarr\) scored -500 Keep Block WEB-1080p \+ Remux \(classic\/rare\) \(Sonarr\) scored -500 Keep Block/);
  assert.equal(open.match(/data-a="trash-own"/g)?.length, 2, 'Block, one per profile; Keep is already chosen');
});

test('the Quality tab also lists what is hidden from your friends, with Share anyway, and Undo', () => {
  const t = text(screen('trash-done', 'quality'));
  assert.match(t, /Radarr and Sonarr choose higher-quality copies first\./);
  assert.match(t, /Radarr finished looking for better copies of 81 movies, 1 min ago\. Sonarr is looking for better copies of 884 episodes now\. When Radarr finds nothing better for one of them, MediaPeer still shares it, marked Lower quality\./);
  assert.match(t, /Hidden from your friends 3 titles of yours are hidden from your friends: they are reduced-quality copies\./);
  assert.match(t, /Digger \(2026\) A better copy should exist\. Waiting for it\. Share anyway/);
  assert.match(t, /Quiet Harbor \(2024\) From a low-quality release group · Waiting for a better copy/);
  const html = screen('trash-done', 'quality');
  assert.equal(html.match(/data-a="trash-undo"/g)?.length, 4);
  assert.match(html, /data-a="trash-remove-all"[^>]*>Undo everything/);
  assert.match(t, /Undo takes back only what MediaPeer changed there\. A setting you changed since stays yours\./);
  assert.equal(screen('trash-done', 'settings').match(/data-a="trash-undo"/g)?.length, 4, 'Undo stays in Settings too, as the check says');
});

test('Home: one short line while the check is needed, nothing once it is met', () => {
  const home = screen('trash-gaps', 'home');
  assert.match(text(home), /Quality check needed before you join a group Open/);
  assert.match(home, /href="#quality">Open</);
  assert.doesNotMatch(home, /data-a="trash-apply"|Fix it does/);
  assert.doesNotMatch(text(screen('trash-done', 'home')), /Quality check/);
  assert.match(text(screen('trash-fixing', 'quality')), /Changing format scores in your Radarr profiles: 1 of 2/);
});

test("first-run setup's group step: the Quality check comes first, in place, then screen 2, then the choice", () => {
  const t = text(screen('trash-join', 'home'));
  assert.match(t, /Quality check Everyone in a group shares higher-quality copies\. MediaPeer needs one fix first\./);
  assert.match(t, /Fix it/);
  assert.doesNotMatch(t, /Join a group|Start a new group/);
  assert.match(text(screen('trash-fixing', 'home')), /Changing format scores in your Radarr profiles: 1 of 2/);
  const fixed = screen('trash-fixed', 'home', (s) => (s.trashFixed = true));
  assert.match(text(fixed), /Done\. Radarr and Sonarr now choose higher-quality copies first\. Radarr finished looking for better copies/);
  assert.match(fixed, /data-a="trash-fixed-ok"[^>]*>Continue/);
  assert.match(text(screen('trash-fixed', 'home')), /Join a group/, 'after Continue: the choice');
  assert.match(text(screen('group-setup', 'home')), /Join a group/, 'no Radarr or Sonarr: no step');
});

test('the group screens after setup point to the Quality tab while the check is needed', () => {
  const sharing = screen('trash-gaps', 'sharing', (s) => (s.group.chose = true));
  assert.match(text(sharing), /Finish the Quality check first, then join\. Open the Quality check/);
  assert.match(sharing, /href="#quality"/);
  assert.doesNotMatch(sharing, /data-a="trash-apply"/);
});

test("a friend's older x265 copy shows in Library with a Lower quality tag", () => {
  const html = screen('quality-from-friend', 'library', (s) => (s.library.movies[0].lowerQuality = true));
  assert.match(text(html), /Lower quality/);
  assert.equal(text(screen('quality-from-friend', 'library')).includes('Lower quality'), false);
});

test('changed back: a Notifiarr or Recyclarr sync undid the fix, and the check says so', () => {
  assert.match(text(screen('trash-back', 'quality')), /Some scores MediaPeer set in Radarr were changed since\. Notifiarr or Recyclarr can do this, if they manage these formats\. Press Fix it again\./);
});

test("setup's last step: the Quality check is needed, with no Set up later, and Continue waits for it", () => {
  const html = screen('trash-setup', 'home', (s) => (s.wiz.keeping = true));
  assert.match(text(html), /Quality check Needed to join a group/);
  assert.match(html, /data-a="trash-apply"/);
  assert.doesNotMatch(html, /data-part="quality"/);
  assert.match(html, /data-a="keep-done" disabled/);
});

// A strict member with upgrades off and no TRaSH formats in Sonarr: the strict profiles and the formats added each
// have a line, upgrades off is said and left alone, and sentence 1 promises no last resort that no profile gets.
const STRICT = [
  'Fix it does two things:',
  'Tells Radarr and Sonarr to choose higher-quality copies first.',
  'Asks Radarr and Sonarr to search for better copies of those 81 movies and 884 episodes.',
  "In Radarr's HD-1080p and Sonarr's WEB-1080p, reduced-quality copies will be refused entirely, because those profiles already refuse anything scored below zero.",
  "Adds 4 custom formats from the TRaSH Guides to Sonarr, which doesn't have them yet.",
  "Upgrades are off in Radarr's HD-1080p, so Radarr won't replace copies you already have there. You can turn them on in Radarr.",
  "Upgrades are off in Sonarr's WEB-1080p, so Sonarr won't replace copies you already have there. You can turn them on in Sonarr.",
  'MediaPeer itself deletes nothing. Everything else in your Radarr and Sonarr stays the same.',
].join(' ');

test('A: a strict member is told where re-encodes are refused entirely; upgrades off is said, never changed', () => {
  const t = text(screen('trash-strict', 'quality'));
  assert.ok(t.includes(STRICT), t);
  const o = text(screen('trash-strict', 'quality', (s) => s.open.add('trash-exact')));
  assert.match(o, /HD-1080p \(Radarr\) x265 \(HD\) 0 → -10000; LQ 0 → -10000; LQ \(Release Title\) 0 → -10000; 3D 0 → -10000 /);
  assert.match(o, /Sonarr: new custom formats x265 \(HD\); LQ; LQ \(Release Title\); BR-DISK/);
  assert.match(o, /Raw disc copies: kept as they are, unless you choose Block HD-1080p \(Radarr\) not scored Keep Block/);
  assert.doesNotMatch(o, /upgrades off → on|cutoff score -|lowest allowed score/, 'MediaPeer writes scores alone');
});

test('a profile that accepts anything is said, before and after Fix it', () => {
  const add = (s: any) => s.view.quality.trash.check.notes = [{ which: 'radarr', profileId: 11, profile: 'Any', kind: 'accepts-all' }];
  assert.match(text(screen('trash-gaps', 'quality', add)), /Radarr's Any accepts anything, so reduced-quality copies still come in there\. When they find one/);
  assert.match(text(screen('trash-done', 'quality', add)), /choose higher-quality copies first\. Radarr's Any accepts anything, so reduced-quality copies still come in there\./);
});

test('E: what the last Undo found shows once on the Undo card', () => {
  const t = text(screen('trash-done', 'quality', (s) => (s.view.quality.trash.note = 'HD-1080p is gone from Sonarr, so MediaPeer had nothing to undo there.')));
  assert.match(t, /Undo HD-1080p is gone from Sonarr, so MediaPeer had nothing to undo there\./);
});

test('1: the Fix it press carries exactly what the screen shows, the same as the server reads it', () => {
  for (const state of ['trash-gaps', 'trash-strict']) {
    const check = (STATES[state]!() as View).quality!.trash!.check!;
    assert.deepEqual(pageShown(check), shownOf(check));
  }
});

test('2: an app that did not answer is not checked, never said to choose higher-quality copies', () => {
  const sonarrDown = (s: any) => {
    const t = s.view.quality.trash;
    t.check.apps = t.check.apps.map((a: any) => (a.which === 'sonarr' ? { which: 'sonarr', error: "Sonarr refused MediaPeer's key (401)", profiles: [] } : a));
  };
  const t = text(screen('trash-done', 'quality', sonarrDown));
  assert.match(t, /Quality check ✓ Radarr chooses higher-quality copies first\./);
  assert.match(t, /MediaPeer couldn't check Sonarr: Sonarr refused MediaPeer's key \(401\)\. Check again/);
  assert.doesNotMatch(t, /Sonarr chooses|Radarr and Sonarr choose/);
});

test("2: the Done screen names only apps where every change succeeded, and says each failure plainly", () => {
  const failed = (s: any) => {
    s.trashFixed = true;
    s.view.quality.trash.fixed = { at: '2026-12-11T17:59:00Z', ok: ['radarr'], failed: [{ which: 'sonarr', words: "Sonarr: MediaPeer changed 2 of 2 profiles, but Sonarr's search for better copies didn't start: Sonarr didn't answer." }] };
  };
  const t = text(screen('trash-fixed', 'home', failed));
  assert.match(t, /Done\. Radarr now chooses higher-quality copies first\. Sonarr: MediaPeer changed 2 of 2 profiles, but Sonarr's search for better copies didn't start: Sonarr didn't answer\./);
  assert.doesNotMatch(t, /Radarr and Sonarr now choose/);
});

test('4: formats MediaPeer made with no profile changed keep Undo everything, and the card never says it changed nothing', () => {
  const t = text(screen('trash-gaps', 'quality', (s) => (s.view.quality.trash.made = ['sonarr'])));
  assert.match(t, /Formats MediaPeer added to Sonarr are still there\. Undo everything takes them away\./);
  assert.doesNotMatch(t, /MediaPeer has changed nothing/);
  assert.match(screen('trash-gaps', 'quality', (s) => (s.view.quality.trash.made = ['sonarr'])), /data-a="trash-remove-all"/);
});

test('6: an app at a new address: Undo says why it waits, with "This is the same Radarr at a new address"', () => {
  const html = screen('trash-done', 'quality', (s) => (s.view.quality.trash.elsewhere = [{ which: 'radarr', was: 'http://radarr-old:7878' }]));
  assert.match(text(html), /MediaPeer changed the Radarr at http:\/\/radarr-old:7878\. Radarr is connected at another address now, so MediaPeer won't undo anything there\. This is the same Radarr at a new address/);
  assert.match(html, /data-a="trash-move" data-which="radarr"/);
});

test('5: a search that ended without completing has Search again, and Lower quality is promised only after one completed', () => {
  const ended = (status: string) => (s: any) => (s.view.quality.trash.searches = { radarr: { id: 77, startedAt: '2026-12-11T17:58:00Z', status, endedAt: '2026-12-11T17:59:00Z', titles: 81 } });
  const failed = screen('trash-done', 'quality', ended('failed'));
  assert.match(text(failed), /Radarr stopped looking for better copies of 81 movies \(failed\), 1 min ago\. Search again/);
  assert.match(failed, /data-a="trash-search" data-which="radarr"/);
  assert.doesNotMatch(text(failed), /marked Lower quality/);
  assert.match(text(screen('trash-done', 'quality', ended('unknown'))), /MediaPeer can't tell whether Radarr finished looking for better copies/);
  assert.match(text(screen('trash-done', 'quality', ended('not started'))), /Radarr's search for better copies of 81 movies didn't start, 1 min ago\. Search again/);
  assert.doesNotMatch(screen('trash-done', 'quality', ended('completed')), /data-a="trash-search"/);
});

test("5: a completed search from an earlier MediaPeer, which named no titles, promises nothing and has Search again", () => {
  const legacy = screen('trash-done', 'quality', (s) => (s.view.quality.trash.searches = { radarr: { id: 77, startedAt: '2026-12-11T17:58:00Z', status: 'completed', endedAt: '2026-12-11T17:59:00Z' } }));
  const t = text(legacy);
  assert.match(t, /An earlier version of MediaPeer asked Radarr to search only for copies below your quality cutoff, which leaves out most reduced-quality copies\. Search again/);
  assert.match(legacy, /data-a="trash-search" data-which="radarr"/);
  assert.doesNotMatch(t, /marked Lower quality|finished looking/);
  assert.match(t, /Quiet Harbor \(2024\) From a low-quality release group · Radarr hasn't searched for a better copy of this yet/);
});

test('step 2 names the titles each app is asked to search, and only apps with some; before the count, it counts first', () => {
  const files = (radarr: unknown, sonarr: unknown) => (s: any) => (s.view.quality.trash.check.files = { at: '2026-12-11T18:00:00Z', gaps: '', radarr, sonarr });
  const partial = text(screen('trash-gaps', 'quality', files({ movies: 81, monitored: 79 }, { episodes: 884, shows: 55, monitored: 884 })));
  assert.match(partial, /Asks Radarr and Sonarr to search for better copies of 79 of those movies and 884 of those episodes, the ones they monitor\./);
  const radarrOnly = text(screen('trash-gaps', 'quality', files({ movies: 81, monitored: 81 }, { episodes: 0, shows: 0, monitored: 0 })));
  assert.match(radarrOnly, /Asks Radarr to search for better copies of those 81 movies\. When it finds one, Radarr replaces the old file, as it always does\./);
  const unwatched = text(screen('trash-gaps', 'quality', files({ movies: 81, monitored: 0 }, { episodes: 884, shows: 55, monitored: 0 })));
  assert.match(unwatched, /Fix it tells Radarr and Sonarr to choose higher-quality copies first, and reduced-quality ones only when nothing better exists\. When they find a better copy, Radarr and Sonarr replace the old file/);
  assert.doesNotMatch(unwatched, /two things|Asks /);
  const counting = text(screen('trash-gaps', 'quality', (s) => delete s.view.quality.trash.check.files));
  assert.match(counting, /Radarr and Sonarr can still download reduced-quality copies\. Fix it does two things: .* Counts your reduced-quality copies, then asks Radarr and Sonarr to search for better copies of the ones they monitor\./);
});

test('9: movies and shows are named only for what was counted', () => {
  const t = text(screen('trash-gaps', 'quality', (s) => (s.view.quality.trash.check.files = { at: '2026-12-11T18:00:00Z', radarr: { movies: 81 }, sonarr: { episodes: 0, shows: 0 } })));
  assert.match(t, /Some of your movies are reduced-quality copies: 81 movies\./);
});

test('10: Home says MediaPeer is changing settings only during a write, naming only the apps written; a check only checks', () => {
  const job = (extra: Record<string, unknown>) => (s: any) => (s.view.jobs = { trash: { id: 9, kind: 'trash', state: 'running', startedAt: '2026-12-11T18:00:00Z', elapsedMs: 1000, progress: { step: 'checking' }, ...extra } });
  assert.match(text(screen('trash-gaps', 'home', job({ press: 'apply', writes: ['radarr'] }))), /Quality check: MediaPeer is changing your Radarr settings now Open/);
  const checking = text(screen('trash-gaps', 'home', job({ press: 'check' })));
  assert.match(checking, /Quality check: checking your Radarr and Sonarr… Open/);
  assert.doesNotMatch(checking, /changing/);
  assert.match(text(screen('trash-gaps', 'quality', job({ press: 'check', progress: { step: 'checking', which: 'sonarr' } }))), /Checking your Sonarr…/);
});

test('11: a member in a group is not told the check is needed to share; they stay in', () => {
  const t = text(screen('trash-gaps', 'sharing', (s) => (s.view.group = (STATES.group!() as View).group)));
  assert.match(t, /The Quality check has changes Fix it can make\. You stay in your group either way\./);
  assert.doesNotMatch(t, /needed before you/);
  assert.match(text(screen('trash-gaps', 'sharing', (s) => (s.group.chose = true))), /The Quality check is needed before you start or join a group\./);
});

test('14: "Waiting for a better copy" only where a search can bring one; a true reason elsewhere', () => {
  const t = text(screen('trash-done', 'quality'));
  assert.match(t, /Quiet Harbor \(2024\) From a low-quality release group · Waiting for a better copy/);
  assert.match(t, /Velvet Road \(2021\) A raw disc copy that does not play · Radarr keeps raw disc copies in a profile where you chose Keep, so it may not replace this/);
  const off = text(screen('trash-done', 'quality', (s) => (s.view.quality.trash.check.notes = [{ which: 'radarr', profileId: 9, profile: 'Remux + WEB 1080p', kind: 'upgrades-off' }])));
  assert.match(off, /Quiet Harbor \(2024\) From a low-quality release group · Upgrades are off in a Radarr profile, so Radarr may not replace this/);
  const failed = text(screen('trash-done', 'quality', (s) => (s.view.quality.trash.searches.radarr = { id: 77, startedAt: '2026-12-11T17:58:00Z', status: 'failed', endedAt: '2026-12-11T17:59:00Z' })));
  assert.match(failed, /Quiet Harbor \(2024\) From a low-quality release group · Radarr's search for better copies didn't finish/);
  assert.doesNotMatch(failed, /Waiting for a better copy/);
});

test('S1: See exact changes says when a profile getting the x265 last resort holds anime', () => {
  const o = text(screen('trash-gaps', 'quality', (s) => (s.open.add('trash-exact'), (s.view.quality.trash.anime = ['sonarr:14']))));
  assert.match(o, /WEB-1080p \(Sonarr\) also holds anime; anime is often x265 and stays allowed, but Sonarr will prefer other copies when they exist\./);
  assert.equal(o.match(/also holds anime/g)?.length, 1);
  assert.doesNotMatch(text(screen('trash-gaps', 'quality', (s) => s.open.add('trash-exact'))), /holds anime/);
});

test('S1: in a profile that refuses anything below zero, See exact changes says x265 anime copies will be refused there', () => {
  const o = text(screen('trash-strict', 'quality', (s) => (s.open.add('trash-exact'), (s.view.quality.trash.anime = ['sonarr:1']))));
  assert.match(o, /WEB-1080p \(Sonarr\) also holds anime; x265 anime copies will be refused there, because that profile already refuses anything scored below zero\./);
  assert.doesNotMatch(o, /stays allowed/);
  assert.equal(o.match(/also holds anime/g)?.length, 1);
});

test('S2: before the titles were looked at, Sharing says nothing about them', () => {
  const t = text(screen('trash-done', 'sharing', (s) => (s.view.quality.hidden = null)));
  assert.doesNotMatch(t, /found no reduced-quality copies/);
  assert.match(text(screen('trash-done', 'sharing', (s) => (s.view.quality.hidden = []))), /MediaPeer found no reduced-quality copies to hide\./);
});

test('S5: Done shows only for the press that just ran: none without its result, never from the check alone', () => {
  const t = text(screen('trash-fixed', 'home', (s) => ((s.trashFixed = true), (s.view.quality.trash.fixed = null))));
  assert.doesNotMatch(t, /Done\.|now choose|Tells {2}to/);
  assert.match(t, /Join a group/, 'nothing to show for a press that made no result: the member moves on');
});

test('S6: an app Fix it only added formats to is named in the Adds line, and Done says only that it added them', () => {
  const sonarrAdds = (s: any) => {
    const c = s.view.quality.trash.check;
    c.gaps = c.gaps.filter((g: any) => g.which === 'radarr');
    c.apps = c.apps.map((a: any) => (a.which === 'sonarr' ? { ...a, missing: ['x265 (HD)'] } : a));
  };
  const t = text(screen('trash-gaps', 'quality', sonarrAdds));
  assert.match(t, /Tells Radarr to choose higher-quality copies first/);
  assert.match(t, /Adds 1 custom format from the TRaSH Guides to Sonarr, which doesn't have them yet\./);
  const done = text(screen('trash-fixed', 'home', (s) => ((s.trashFixed = true), (s.view.quality.trash.fixed = { at: '2026-12-11T17:59:00Z', ok: ['radarr', 'sonarr'], did: { radarr: { made: 0, changed: 2 }, sonarr: { made: 4, changed: 0 } }, failed: [] }))));
  assert.match(done, /Done\. Radarr now chooses higher-quality copies first\. ✓ Added 4 TRaSH formats to Sonarr\./);
  assert.doesNotMatch(done, /Sonarr now chooses|Radarr and Sonarr now choose/);
  const only = text(screen('trash-fixed', 'home', (s) => ((s.trashFixed = true), (s.view.quality.trash.fixed = { at: '2026-12-11T17:59:00Z', ok: ['sonarr'], did: { sonarr: { made: 4, changed: 0 } }, failed: [] }))));
  assert.match(only, /Done\. Added 4 TRaSH formats to Sonarr\./);
  assert.doesNotMatch(only, /now choose/);
});

test("S8: Lower quality is promised only for the apps whose search completed, and a title they don't monitor gets its own reason", () => {
  const both = text(screen('trash-done', 'quality', (s) => (s.view.quality.trash.searches.sonarr = { id: 78, startedAt: '2026-12-11T17:58:00Z', status: 'completed', endedAt: '2026-12-11T17:59:00Z', titles: 884 })));
  assert.match(both, /When Radarr and Sonarr find nothing better for one of them, MediaPeer still shares it, marked Lower quality\./);
  const unwatched = (s: any) => (s.view.quality.hidden[0] = { ...s.view.quality.hidden[0], why: "Radarr isn't monitoring it, so it won't look for a better copy." });
  const t = text(screen('trash-done', 'quality', unwatched));
  assert.match(t, /Digger \(2026\) Radarr isn't monitoring it, so it won't look for a better copy\. Share anyway/);
  assert.doesNotMatch(t, /better copy\. · /);
});
