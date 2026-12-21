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

// owner, 2026-12-21: nothing is hidden. The tab says what friends see of a reduced-quality copy, and who replaces it.
test('the Quality tab says what your friends see, with nothing hidden and no Share anyway, and has Undo', () => {
  const t = text(screen('trash-done', 'quality'));
  assert.match(t, /Radarr and Sonarr choose higher-quality copies first\./);
  assert.match(t, /Radarr finished looking for better copies of 81 movies, 1 min ago\. Sonarr is looking for better copies of 884 episodes now\./);
  assert.match(t, /What your friends see Every title you share\. A reduced-quality copy shows to them as Lower quality, upgrade on the way\. Your Radarr and Sonarr replace it with a better copy when one comes out, and the tag goes\./);
  assert.doesNotMatch(t, /Hidden|Share anyway|hidden from your friends/);
  assert.match(text(screen('quality-none', 'quality')), /Connect Radarr or Sonarr in Settings, and they replace it with a better copy when one comes out\./);
  const html = screen('trash-done', 'quality');
  assert.doesNotMatch(html, /share-anyway/);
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

test("a friend's reduced-quality copy shows in Library tagged Lower quality, upgrade on the way, and no title is said to be left out", () => {
  const html = screen('friends-asks', 'library', (s) => (s.library.movies[0].lowerQuality = true));
  assert.match(text(html), /Lower quality, upgrade on the way/);
  assert.equal(text(screen('friends-asks', 'library')).includes('Lower quality'), false);
  assert.doesNotMatch(text(html), /aren't shared|isn't shared/);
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

test('5: a search that ended without completing has Search again', () => {
  const ended = (status: string) => (s: any) => (s.view.quality.trash.searches = { radarr: { id: 77, startedAt: '2026-12-11T17:58:00Z', status, endedAt: '2026-12-11T17:59:00Z', titles: 81 } });
  const failed = screen('trash-done', 'quality', ended('failed'));
  assert.match(text(failed), /Radarr stopped looking for better copies of 81 movies \(failed\), 1 min ago\. Search again/);
  assert.match(failed, /data-a="trash-search" data-which="radarr"/);
  assert.match(text(screen('trash-done', 'quality', ended('unknown'))), /MediaPeer can't tell whether Radarr finished looking for better copies/);
  assert.match(text(screen('trash-done', 'quality', ended('not started'))), /Radarr's search for better copies of 81 movies didn't start, 1 min ago\. Search again/);
  assert.doesNotMatch(screen('trash-done', 'quality', ended('completed')), /data-a="trash-search"/);
});

test("5: a completed search from an earlier MediaPeer, which named no titles, promises nothing and has Search again", () => {
  const legacy = screen('trash-done', 'quality', (s) => (s.view.quality.trash.searches = { radarr: { id: 77, startedAt: '2026-12-11T17:58:00Z', status: 'completed', endedAt: '2026-12-11T17:59:00Z' } }));
  const t = text(legacy);
  assert.match(t, /An earlier version of MediaPeer asked Radarr to search only for copies below your quality cutoff, which leaves out most reduced-quality copies\. Search again/);
  assert.match(legacy, /data-a="trash-search" data-which="radarr"/);
  assert.doesNotMatch(t, /finished looking/);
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

test('S2: Sharing says nothing of the Quality check once it is met', () => {
  assert.doesNotMatch(text(screen('trash-done', 'sharing')), /Open Quality|reduced-quality/);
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

test('Home: Better copy now, one line a title, a show\'s episodes on one line, whose copy it is, and a saved copy said to be the earlier one', () => {
  const t = text(screen('better', 'home'));
  assert.match(t, /Better copy now These titles now stream in better quality\. Digger \(2026\) from Alex Paper Engine \(2019\) 3 episodes · from Riley Velvet Road \(2021\) from Alex · your saved copy is the earlier one/);
  assert.doesNotMatch(text(screen('friends', 'home')), /Better copy now/);
});

// Long lists (owner, 2026-12-21; web/ui.js, longList): the first 50, a search box, and Show 50 more, on every tab.
test('a long list shows 50, a search box and Show 50 more; it never draws thousands of rows; a short one draws whole', () => {
  const many = (n: number) => (s: any) => {
    s.view.kept = Array.from({ length: n }, (_, i) => ({ ...s.view.kept[0], itemKey: `movie:tmdb:${9000 + i}`, title: `Film ${i} (2001)` }));
  };
  const rows = (html: string) => html.match(/class="row kept"/g)?.length ?? 0;
  const big = screen('copying', 'kept', many(19_000));
  assert.equal(rows(big), 50);
  assert.match(big, /data-list="kept"[^>]*placeholder="Search 19,000…"/);
  assert.match(text(big), /Show 50 more 50 of 19,000/);
  assert.equal(rows(screen('copying', 'kept', (s) => (many(19_000)(s), (s.lists.kept = { q: '', shown: 100 })))), 100, 'Show 50 more');
  const found = screen('copying', 'kept', (s) => (many(19_000)(s), (s.lists.kept = { q: 'film 12345 (', shown: 50 })));
  assert.equal(rows(found), 1, 'the search');
  assert.doesNotMatch(found, /Show 50 more/);
  assert.match(text(screen('copying', 'kept', (s) => (many(60)(s), (s.lists.kept = { q: 'nothing like it', shown: 50 })))), /Nothing here matches “nothing like it”/);
  const small = screen('copying', 'kept', many(50));
  assert.equal(rows(small), 50);
  assert.doesNotMatch(small, /data-list=|Show 50 more/);
});

test('the Library shows 50 tiles at a time, with Show 50 more', () => {
  const html = screen('friends-asks', 'library', (s) => (s.library = makeLibrary(120, 40)));
  assert.equal(html.match(/class="post"/g)?.length, 50);
  assert.match(text(html), /Show 50 more 50 of 120/);
});

test("a show's long season shows 50 episodes, with its own search and Show 50 more", () => {
  const river = 'show:tvdb:300001';
  const html = screen('episodes', 'kept', (s) => {
    s.open.add(river);
    s.view.otherEpisodes[river] = Array.from({ length: 300 }, (_, i) => ({ itemKey: `episode:tvdb:300001:4:${i + 1}`, season: 4, episode: i + 1, state: 'missing' }));
  });
  assert.equal(html.match(/data-list="eps:show:tvdb:300001:4"/g)?.length, 1);
  assert.match(text(html), /Show 50 more 50 of 300/);
});

// Whether each member's Radarr and Sonarr keep upgrading (src/upgrading.ts; owner, 2026-12-21).
test('Sharing shows each member Upgrading: on, or what is off in plain words', () => {
  const t = text(screen('upgrading', 'sharing'));
  assert.match(t, /Upgrading A copy tagged Lower quality is replaced when its owner's Radarr or Sonarr upgrades it\. MediaPeer only reads these settings, once a day\./);
  assert.match(t, /You Upgrading: on/);
  assert.match(t, /Alex Upgrades are off in Radarr's HD-1080p\. Radarr's RSS sync is off\. Upgrading: off/);
  assert.match(t, /Riley Their MediaPeer doesn't say yet\. Not known/);
  assert.equal(screen('full', 'sharing').includes('Upgrading'), false, 'not before it is known');
});

test("the Quality tab says whether your Radarr and Sonarr keep upgrading, or what is off", () => {
  assert.match(text(screen('upgrading', 'quality')), /Your Radarr and Sonarr keep upgrading\. They replace the copy when a better one comes out, and the tag goes\./);
  const off = text(screen('trash-upgrading-off', 'quality'));
  assert.match(off, /Your Radarr and Sonarr won't replace every one\. Radarr monitors only 610 of 1,240 movies\. Radarr has no indexer with RSS on\./);
  assert.match(off, /MediaPeer only reads these settings\. You change them in Radarr and Sonarr\./);
  const none = text(screen('upgrading', 'sharing', (s) => (s.view.quality.upgrading.you = { at: '2026-12-21T08:00:00.000Z', apps: [] })));
  assert.match(none, /You No Radarr or Sonarr, so nothing replaces a lower-quality copy\. Upgrading: off/);
});

// 4K (owner, 2026-12-21; src/ask1080.ts).
test('Kept safe: a title only a friend has in 4K says 1080p on the way when Radarr was asked, else Streams only (4K)', () => {
  const t = text(screen('kept-4k', 'kept'));
  assert.match(t, /Dune Sea \(2024\) Until watched [^·]*· 1080p on the way\. Radarr is getting it\. Waiting/);
  assert.match(t, /High Noon Atlas \(2023\) While hearted [^·]*· Streams only \(4K\) Un-heart/);
  const failed = text(screen('kept-4k', 'kept', (s) => (s.view.kept[0].uhd = { state: 'failed', error: 'Radarr is not set up.' })));
  assert.match(failed, /Streams only \(4K\)\. MediaPeer couldn't ask for 1080p: Radarr is not set up\./);
});

test('Settings: Save 4K copies to my box, off unless turned on, says what off does', () => {
  const html = screen('full', 'settings');
  assert.match(html, /<input[^>]*data-set="save\.save4k"(?![^>]*checked)[^>]*>/);
  assert.match(text(html), /Save 4K copies to my box/);
  assert.match(screen('full', 'settings', (s) => (s.view.saving.settings.save4k = true)), /<input[^>]*data-set="save\.save4k"[^>]*checked/);
});
