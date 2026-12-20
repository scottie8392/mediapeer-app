import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { DuplicatesReport } from '../../src/duplicates.ts';
import type { View } from '../../src/view.ts';
import { initialState, renderMain, routeOf } from '../../web/render.js';
import { ALEX, heldTwice, LIBRARIES, RILEY, STATES } from './fixture.ts';

// Settings, Drive space: Held twice, from GET /api/duplicates (src/duplicates.ts).

const NOW = Date.parse('2026-12-11T18:00:00Z');

function settings(view: View, duplicates: DuplicatesReport | null, open: string[] = []): string {
  const s = initialState() as ReturnType<typeof initialState> & { duplicates: DuplicatesReport | null; [key: string]: unknown };
  Object.assign(s, { auth: { state: 'in', user: 'Sam' }, view, now: NOW, route: routeOf(view, 'settings'), libraries: LIBRARIES, users: [{ id: 'a1', name: 'Sam', admin: true }], duplicates, open: new Set(open) });
  return renderMain(s);
}

// What shows: the words of the page, without an explanation whose ? is closed.
const words = (html: string) =>
  html
    .replace(/<p [^>]*\bhidden>[\s\S]*?<\/p>/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ');
// Held twice alone: from its name to the next card's heading.
function group(html: string): string {
  const start = html.indexOf('<div class="group"><span><b>Held twice</b>');
  return start < 0 ? '' : html.slice(start, html.indexOf('<h2>', start));
}
const twice = (view: View, report: DuplicatesReport | null, open: string[] = []) => words(group(settings(view, report, open))).trim();

const BOTH = [ALEX, RILEY];
const several = () => STATES.friends!();

describe('Settings, Drive space: the titles your group holds twice', () => {
  test('the count, the extra copies and your share, in bold, with a line that nothing is deleted', () => {
    const html = group(settings(several(), heldTwice(BOTH, 37)));
    assert.match(html, /Your group holds <b>37 titles<\/b> twice or more \(<b>225 GB<\/b> of extra copies\)\. If one copy of each were kept, you'd free about <b>78\.2 GB<\/b> of yours\./);
    assert.ok(words(html).includes('MediaPeer only counts them. It deletes nothing.'));
    assert.doesNotMatch(words(html), /at least|unknown/);
  });

  test('some sizes unknown: "at least", and a line that says why', () => {
    const w = twice(several(), heldTwice(BOTH, 14, { unknown: 4, partly: true }));
    assert.ok(w.includes("Your group holds 14 titles twice or more (at least 137.3 GB of extra copies). If one copy of each were kept, you'd free at least 49.7 GB of yours."), w);
    assert.ok(w.includes("Sizes unknown for 4 of them, so the space is at least this. A friend's MediaPeer sends sizes once it runs this version."), w);
  });

  test('no size known at all: only the count', () => {
    const w = twice(several(), heldTwice(BOTH, 9, { unknown: 9 }));
    assert.ok(w.includes('Your group holds 9 titles twice or more. Their sizes are not known yet.'), w);
    assert.doesNotMatch(w, /GB|of yours/);
  });

  test('titles only your friends hold twice: none of that space is yours', () => {
    const report = heldTwice(BOTH, 3);
    const friendsOnly = { ...report, yoursBytes: 0, biggest: report.biggest.map((t) => ({ ...t, holders: [ALEX.id, RILEY.id], yoursBytes: 0 })) };
    assert.ok(twice(several(), friendsOnly).includes('Only your friends hold them, so none of that space is on your drive.'));
  });

  test('nothing held twice, or no friend read yet, says so', () => {
    assert.ok(twice(several(), heldTwice(BOTH, 0)).includes('No title is held twice in your group.'));
    assert.ok(twice(several(), heldTwice([], 0)).includes("MediaPeer compares once it has read your friends' libraries."));
  });

  test('no friend, or the answer not in yet: no Held twice at all', () => {
    assert.equal(group(settings(STATES.unpaired!(), heldTwice([], 0))), '');
    assert.equal(group(settings(several(), null)), '');
    assert.ok(words(settings(STATES.full!(), heldTwice([ALEX], 23))).includes('Your group holds 23 titles twice or more'), 'with one friend too');
  });

  test('its ? says how titles count and how the space is split', () => {
    const report = heldTwice(BOTH, 37);
    assert.doesNotMatch(twice(several(), report), /split evenly/);
    assert.ok(twice(several(), report, ['why:twice']).includes('A title counts when two or more of you have it, matched the way MediaPeer matches titles. The space is split evenly: of two copies, half is yours to free.'));
  });

  test('Show the biggest unfolds up to 20 titles: the name, a show\'s episodes, who holds it, and its extra space or "size unknown"', () => {
    const report = heldTwice(BOTH, 37);
    const closed = settings(several(), report);
    assert.match(closed, /data-key="twice" aria-expanded="false"><span class="fold">Show the biggest/);
    assert.doesNotMatch(closed, /class="list twice"/);
    const open = settings(several(), report, ['twice']);
    assert.match(open, /aria-expanded="true"><span class="fold">Hide the biggest/);
    const rows = [...group(open).matchAll(/<div class="row">([\s\S]*?)<\/div>/g)].map((m) => words(m[1]!).trim());
    assert.equal(rows.length, 20);
    assert.deepEqual(rows.slice(0, 2), ["Monk (1992) · 9 episodes You, Alex · best copy: Alex's 34.3 GB", 'Lost (1985) You, Alex, Riley 22 GB']);
    assert.ok(rows.some((r) => / Alex, Riley /.test(r) && !r.includes('You')), 'a title only friends hold names them alone');
    const unsized = settings(several(), heldTwice(BOTH, 14, { unknown: 4, partly: true }), ['twice']);
    assert.ok(words(unsized).includes('size unknown') && /at least \d/.test(words(group(unsized))), 'a copy of unknown size, with part of its space known or none');
  });

  test('a title with HTML in it shows as text', () => {
    const report = heldTwice(BOTH, 1);
    report.biggest[0]!.title = '<img src=x onerror=alert(1)> (2001)';
    const html = settings(several(), report, ['twice']);
    assert.ok(!html.includes('<img src=x'));
    assert.ok(html.includes('&#60;img src=x onerror=alert(1)&#62; (2001)'));
  });
});
