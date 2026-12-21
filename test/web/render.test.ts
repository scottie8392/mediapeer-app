import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { describe, test } from 'node:test';
import type { GroupView } from '../../src/groupRun.ts';
import type { Progress } from '../../src/jobs.ts';
import type { FriendLibrary, KeptRow, View } from '../../src/view.ts';
import { blankFeedback, FEEDBACK_KINDS, feedbackDialog, feedbackIssue, URL_LIMIT } from '../../web/feedback.js';
import { releaseDialog, releaseTarget } from '../../web/kept.js';
import { filterTitles, libraryResults, seasonDialog } from '../../web/library.js';
import { initialState, navFor, needsPoll, PAGE, pollEvery, renderError, renderMain, renderSide, renderTabs, routeOf } from '../../web/render.js';
import { placePicks } from '../../web/settings.js';
import { phaseOf } from '../../web/setup.js';
import { startKey } from '../../web/group.js';
import { ALEX, alex, arriving as arrivingGroup, RILEY, detailsFor, episodes, FRIEND, keptMovie, LIBRARIES, makeLibrary, NOT_SET_UP, RADARR, STATES, streams, TS_LINK, TS_RUNNING, withRoom } from './fixture.ts';
import { ACCESS_CONTROLS, MACHINES } from '../../web/tailscale.js';
import { linkProblem } from '../../src/link.ts';
import type { FriendLink } from '../../src/link.ts';

const NOW = Date.parse('2026-12-11T18:00:00Z');

type Loaded = 'view' | 'libraries' | 'users' | 'library' | 'picker' | 'code' | 'links' | 'place' | 'open' | 'auth' | 'cred' | 'arrForm' | 'accessError' | 'busy' | 'error' | 'releasing' | 'releaseError' | 'feedback' | 'removal' | 'removing';
type Feedback = Omit<ReturnType<typeof blankFeedback>, 'kind' | 'repo' | 'details' | 'detailsError'> & { kind: 'bug' | 'idea'; repo: string | null; details: string | null; detailsError: string | null };
type ArrForm = { which: 'radarr' | 'sonarr'; phase: 'finding' | 'editing' | 'saved'; found: string[] | null; url: string; key: string; folder: string | null; missing?: { roots: string[]; tried: string[]; inShare: boolean } | null; savesAt?: string | null; error: string | null };
type PageState = Omit<ReturnType<typeof initialState>, Loaded> & {
  auth: { state: 'setup' | 'login' | 'in'; user?: string } | null;
  cred: { user: string; password: string; again: string; current: string; error: string | null; waitUntil: number };
  arrForm: ArrForm | null;
  accessError: string | null;
  busy: string | null;
  error: string | null;
  view: View;
  libraries: typeof LIBRARIES;
  users: { id: string; name: string; admin: boolean }[];
  library: FriendLibrary;
  picker: string | null;
  code: { code: string; expiresAt: string } | null;
  links: Record<string, { checking: boolean; result: FriendLink | null; at?: number }>;
  place: { movieLibraryId?: string; tvLibraryId?: string } | null;
  open: Set<string>;
  releasing: string | null;
  releaseError: string | null;
  feedback: Feedback | null;
  removal: { id: string; name: string; counts: { id: string; name: string; leaving: number; staying: number; copies: number; asking: number } | null } | null;
  removing: { id: string; name: string } | null;
};

function page(view: View, route = 'home', change: (s: PageState) => void = () => {}) {
  const s = initialState() as unknown as PageState;
  s.auth = { state: 'in', user: 'Sam' };
  s.view = view;
  s.now = NOW;
  s.route = routeOf(view, route);
  s.libraries = LIBRARIES;
  s.users = [
    { id: 'a1', name: 'Sam', admin: true },
    { id: 'b2', name: 'Riley', admin: false },
  ];
  s.library = makeLibrary(120, 40);
  change(s);
  return { s, html: renderSide(s) + renderTabs(s) + renderMain(s) };
}

// What shows: the words of the page, without an explanation whose ? is closed.
const text = (html: string) =>
  html
    .replace(/<p [^>]*\bhidden>[\s\S]*?<\/p>/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ');
const SCREENS = ['home', 'library', 'kept', 'sharing', 'settings'];
// The delete rule as it reads on Settings and on Kept safe: two choices, each with its line.
const CHOICE = "If Alex deletes one Copy ahead Recommended Copies a title to your server once it's hearted or started. If Alex deletes it, you still have it. Ask me after Copies nothing. If Alex deletes one, Home asks whether to download it again with Radarr or Sonarr.";

describe('which screen shows comes from GET /api/view', () => {
  const heading = (view: View) => /<h1[^>]*>([^<]*)/.exec(renderMain(page(view).s))![1];

  test('no media server: the wizard welcome, then the media server step', () => {
    const view = STATES['needs-server']!();
    assert.equal(phaseOf(view), 'server');
    assert.equal(heading(view), 'Welcome to MediaPeer');
  });

  test('linked but unpaired: connect with a friend', () => {
    assert.equal(heading(STATES.unpaired!()), 'Connect with a friend');
  });

  test('a code is out: the app, with Home waiting for the friend', () => {
    const { html } = page(STATES.waiting!());
    assert.match(text(html), /Waiting for your friend/);
    assert.deepEqual(navFor(STATES.waiting!()).map(([id]) => id), ['home', 'sharing', 'settings']);
  });

  test('paired, not writing: the connection checks', () => {
    assert.equal(heading(STATES.paired!()), 'Checking the connection');
  });

  test('paired and writing: the app with all five screens', () => {
    const view = STATES.full!();
    assert.equal(phaseOf(view), 'app');
    assert.deepEqual(navFor(view).map(([id]) => id), SCREENS);
    assert.equal(heading(view), 'Home');
  });

  test('a hash for a screen the state lacks falls back to Home', () => {
    assert.equal(routeOf(STATES.waiting!(), '#library'), 'home');
    assert.equal(routeOf(STATES.full!(), '#kept'), 'kept');
  });
});

describe('names come from the API', () => {
  const renamed = (view: View, name: string, kind: 'emby' | 'jellyfin'): View => ({
    ...view,
    friends: view.friends.map((f) => ({ ...f, name })),
    server: view.server.state === 'linked' ? { ...view.server, kind } : view.server,
  });

  for (const route of SCREENS) {
    test(`${route}: the friend's name and the server's name, nothing else`, () => {
      const one = text(page(renamed(STATES.full!(), 'Robin', 'jellyfin'), route).html);
      assert.match(one, /Robin/);
      assert.doesNotMatch(one, new RegExp(FRIEND));
      if (route !== 'kept' && route !== 'settings') assert.match(one, /Jellyfin/);
      assert.doesNotMatch(one, /Emby/);
      const two = text(page(renamed(STATES.full!(), 'Kim', 'emby'), route).html);
      assert.doesNotMatch(two, /Robin|Jellyfin/);
    });
  }

  test('before pairing, the words say "your friend"', () => {
    const html = text(page(STATES.waiting!(), 'sharing').html);
    assert.match(html, /What your friend can see/);
  });

  test('titles and names are escaped', () => {
    const view = STATES.asks!();
    view.friends = [{ ...alex(true), name: '<img src=x onerror=alert(1)>' }];
    view.asks[0] = { ...view.asks[0]!, title: '<script>alert(1)</script>' };
    for (const route of SCREENS) {
      const { html } = page(view, route, (s) => (s.library!.movies[0]!.title = '<b onclick=x>'));
      assert.doesNotMatch(html, /<script>|<img src=x|<b onclick/);
    }
  });
});

describe('parts that wait are left out', () => {
  test('no unpair, night copies, disc images, guide or extra friends on any screen, and Tailscale only in Login and access', () => {
    for (const route of SCREENS) {
      const html = text(page(STATES.copying!(), route).html);
      assert.doesNotMatch(html, /Unpair|\bnight\b|Save to watch|disc image|Guide|Add a friend/i);
      assert.doesNotMatch(html.replace(/Login and access.*/, ''), /Tailscale/, route);
    }
  });

  test('genre, rating and age filters only when the catalog has them', () => {
    const bare = page(STATES.full!(), 'library', (s) => {
      for (const m of s.library!.movies) {
        delete m.genres;
        delete m.rating;
        delete m.officialRating;
      }
    }).html;
    assert.doesNotMatch(bare, /id="f-genre"|id="f-kid"|Highest rated/);
    const rich = page(STATES.full!(), 'library').html;
    assert.match(rich, /id="f-genre"/);
    assert.match(rich, /id="f-kid"/);
    assert.match(rich, /Highest rated/);
  });

  test('without file sizes a movie says Save and there is no Smallest file sort', () => {
    const unsized = page(STATES.full!(), 'library', (s) => {
      for (const m of s.library!.movies) delete m.sizeBytes;
    }).html;
    assert.doesNotMatch(unsized, /Smallest file|Save · /);
    assert.match(unsized, />Save</);
    assert.match(page(STATES.full!(), 'library').html, /Smallest file/);
    assert.match(page(STATES.full!(), 'library', (s) => (s.filters.kind = 'shows')).html, /Fewest episodes/);
  });

  test('without a save folder there is no Save button', () => {
    const view = STATES.full!();
    view.saving = { ...view.saving, folderSet: false };
    const html = page(view, 'library').html;
    assert.doesNotMatch(html, /data-a="save"/);
    assert.match(text(html), /No folder for saved copies is set/);
  });

  test("the Radarr and Sonarr hand-over always shows, with each one's state; with neither set up its switch is off and greyed", () => {
    const handover = (arr: View['arr']) => {
      const view = STATES.full!();
      view.arr = arr;
      return page(view, 'settings').html;
    };
    const words = 'Hand kept copies to Radarr/Sonarr ?';
    assert.ok(text(handover({ radarr: RADARR, sonarr: NOT_SET_UP })).includes(`${words} Radarr: set up › Sonarr: not set up ›`));
    assert.ok(text(handover({ radarr: NOT_SET_UP, sonarr: RADARR })).includes(`${words} Radarr: not set up › Sonarr: set up ›`));
    assert.ok(text(handover({ radarr: RADARR, sonarr: RADARR })).includes(`${words} Radarr: set up › Sonarr: set up ›`));
    assert.match(/<input[^>]*id="set-handoff"[^>]*>/.exec(handover({ radarr: RADARR, sonarr: NOT_SET_UP }))![0], /checked/);
    const neither = handover({ radarr: NOT_SET_UP, sonarr: NOT_SET_UP });
    assert.ok(text(neither).includes(`${words} Radarr: not set up › Sonarr: not set up ›`));
    const box = /<input[^>]*id="set-handoff"[^>]*>/.exec(neither)![0];
    assert.match(box, /disabled/);
    assert.doesNotMatch(box, /checked/, 'off, even though the saved setting is on');
  });
});

describe("the friend's library", () => {
  const lib = makeLibrary();
  const f = (change = {}) => ({ ...initialState().filters, ...change });

  test('a thousand titles render one page at a time', () => {
    const { s } = page(STATES.full!(), 'library', (x) => (x.library = lib));
    const html = libraryResults(s);
    assert.equal(html.match(/class="post"/g)!.length, PAGE);
    assert.equal(PAGE, 50);
    assert.match(html, new RegExp(`Show 50 more</button><span class="mut">50 of ${lib.movies.length.toLocaleString('en-US')}`));
    s.shown = lib.movies.length;
    assert.doesNotMatch(libraryResults(s), /Show 50 more/);
  });

  test('search ignores case and accents', () => {
    assert.deepEqual(filterTitles(lib, f({ q: 'AMELIE' })).list.map((m: { title: string }) => m.title), ['Amélie Returns']);
    assert.deepEqual(filterTitles(lib, f({ q: 'zoe' })).list.map((m: { title: string }) => m.title), ['Zoë and the Kraken']);
  });

  test('genre, decade and family-friendly narrow the list', () => {
    const { list } = filterTitles(lib, f({ genre: 'Horror', decade: '1990s', kid: true }));
    assert.ok(list.length > 0);
    for (const m of list) {
      assert.ok(m.genres.includes('Horror'));
      assert.ok(m.year >= 1990 && m.year < 2000);
      assert.ok(['G', 'PG', 'TV-Y', 'TV-PG'].includes(m.officialRating));
    }
  });

  test('sorts: newest added, highest rated, smallest file, fewest episodes', () => {
    const order = (sort: string, kind = 'movies') => filterTitles(lib, f({ sort, kind })).list;
    const newest = order('new');
    assert.ok(newest.every((m: { added: string }, i: number) => i === 0 || newest[i - 1].added >= m.added));
    const rated = order('rate');
    assert.ok(rated.every((m: { rating: number }, i: number) => i === 0 || rated[i - 1].rating >= m.rating));
    const small = order('small');
    assert.ok(small.every((m: { sizeBytes: number }, i: number) => i === 0 || small[i - 1].sizeBytes <= m.sizeBytes));
    const eps = (sh: { seasons: { episodes: number }[] }) => sh.seasons.reduce((n, x) => n + x.episodes, 0);
    const shows = order('small', 'shows');
    assert.ok(shows.every((sh: { seasons: { episodes: number }[] }, i: number) => i === 0 || eps(shows[i - 1]) <= eps(sh)));
  });

  test('a movie shows its size on Save, and its copy state once saved', () => {
    const { s } = page(STATES.full!(), 'library', (x) => {
      x.library = { friends: [ALEX], movies: [{ key: 'movie:tmdb:1', title: 'One', added: '2026-01-01', sizeBytes: 3.3e9, copy: 'none', from: [ALEX.id] }, { key: 'movie:tmdb:2', title: 'Two', added: '2025-01-01', copy: 'saved', from: [ALEX.id] }], shows: [] };
    });
    const html = libraryResults(s);
    assert.match(html, /data-a="save" data-key="movie:tmdb:1">Save · 3.3 GB</);
    assert.match(html, /✓ Saved/);
    assert.match(html, /<span class="pw" data-poster="movie:tmdb:1"><\/span>/, 'the poster loads once the tile is on screen (posters.js)');
  });

  test('a show saves whole or by season', () => {
    const { s } = page(STATES.full!(), 'library', (x) => {
      x.library = { friends: [ALEX], movies: [], shows: [{ key: 'show:tvdb:9', title: 'Nine', added: '2026-01-01', seasons: [{ season: 1, episodes: 10 }, { season: 2, episodes: 8 }], savedEpisodes: 0, from: [ALEX.id] }] };
      x.picker = 'show:tvdb:9';
    });
    const html = seasonDialog(s);
    assert.match(text(html), /Whole show 18 episodes/);
    assert.match(html, /data-season="">Save all</);
    assert.match(html, /data-season="1"/);
    assert.match(html, /data-season="2"/);
  });
});

describe('Home, Kept safe, Settings', () => {
  test('open asks offer Get it back only where Radarr or Sonarr can fetch it', () => {
    const html = page(STATES.asks!()).html;
    assert.match(text(html), /Get it back\?/);
    assert.match(html, /data-key="movie:tmdb:200001" data-answer="yes"/);
    assert.doesNotMatch(html, /data-key="episode:tvdb:400001:2:5" data-answer="yes"/);
    assert.match(text(html), /Sonarr is not set up/);
  });

  test("sync problems show on Home in the API's words", () => {
    assert.match(text(page(STATES.asks!()).html), /did not answer: connect ETIMEDOUT/);
  });

  test('Kept safe offers the Save or Ask choice until one is picked', () => {
    const off = STATES.asks!();
    const html = text(page(off, 'kept').html);
    assert.ok(html.includes(`${CHOICE} Not chosen yet: nothing is copied until you pick one.`), html);
    off.saving.settings = { ...off.saving.settings, mode: 'ask' };
    assert.doesNotMatch(text(page(off, 'kept').html), /Copy ahead/);
    assert.doesNotMatch(text(page(STATES.full!(), 'kept').html), /Copy ahead/);
  });

  test('a copy in progress shows its share, bytes of total, speed and time left, with a bar', () => {
    const html = page(STATES['copying-movie']!(), 'kept').html;
    assert.ok(text(html).includes('The Iron Harbor (1987) Until watched Removed after you finish it, or after 30 days without playing · Copying: 43%, 2.1 GB of 4.8 GB · 11.4 MB/s · 4 min left'), text(html));
    assert.match(html, /<span class="bar" role="img" aria-label="43% copied"><i style="width:43\.8%"><\/i><\/span>/);
    const view = STATES['copying-movie']!();
    const iron = view.kept.find((r) => r.copy.state === 'copying')!;
    iron.copy = { state: 'copying', bytes: 0 };
    assert.match(page(view, 'kept').html, /· Copying<\/span><span class="bar busy" role="img" aria-label="Copying">/, 'before the friend says the size: a moving bar, no numbers');
    iron.copy = { state: 'copying', bytes: 1e9, total: 4e9, bytesPerSec: 0 };
    assert.match(text(page(view, 'kept').html), /Copying: 25%, 1 GB of 4 GB · nothing arriving right now/);
    iron.copy = { state: 'copying', bytes: 1e9, total: 4e9 };
    assert.match(text(page(view, 'kept').html), /Copying: 25%, 1 GB of 4 GB(?! ·)/, 'no speed measured yet: no time left either');
  });

  test("a show's card and Home add up the copies under way: how many are done, bytes of the whole, speed and time left", () => {
    const run = (html: string) => text(/<span class="run">([\s\S]*?)<\/span><span class="bar"/.exec(html)![1]!).trim();
    const kept = page(STATES.copying!(), 'kept').html;
    const river = /data-key="show:tvdb:300001"[\s\S]*?<\/button>/.exec(kept)![0];
    assert.equal(run(river), 'Copying 10 episodes: 2 done · 2.6 GB of about 11 GB · 11.2 MB/s · about 13 min left');
    assert.doesNotMatch(/data-key="show:tvdb:300004"[\s\S]*?<\/button>/.exec(kept)![0], /class="run"/, 'a show with nothing copying has no bar');
    assert.equal(run(page(STATES.copying!()).html), 'Copying 11 titles: 2 done · 2.6 GB of about 17.2 GB · 11.2 MB/s · about 22 min left');
    assert.doesNotMatch(page(STATES.full!()).html, /class="run"/, 'nothing copying: no bar on Home');
  });

  test('Settings shows the current limit, floor and who counts', () => {
    const view = STATES.full!();
    view.saving.settings = { ...view.saving.settings, limitBytes: 3e12, freeFloor: 0.3 };
    const html = page(view, 'settings').html;
    assert.match(html, /<option value="3000000000000" selected>3 TB</);
    assert.match(html, /<option value="0.3" selected>30% \(47.4 TB\)</);
    assert.match(html, /data-who="a1" checked/);
    assert.doesNotMatch(html, /data-who="b2" checked/);
  });

  test('taking titles out asks first', () => {
    const view = STATES.full!();
    assert.doesNotMatch(page(view, 'settings').html, /data-a="unhook"/);
    assert.match(page(view, 'settings', (s) => (s.confirmUnhook = true)).html, /data-a="unhook"/);
  });

  test('the waiting Home shows a fresh code, or offers a new one', () => {
    assert.match(text(page(STATES.waiting!()).html), /Make a new code/);
    const fresh = page(STATES.waiting!(), 'home', (s) => (s.code = { code: 'MPA4-7KQ2', expiresAt: '2026-12-12T17:00:00Z' })).html;
    assert.match(text(fresh), /MPA4-7KQ2 Works once · expires in 23 hours/);
  });
});

describe('polling', () => {
  test('polls while waiting, while the first sync is pending, and while a copy runs', () => {
    assert.equal(needsPoll(STATES.waiting!()), true);
    assert.equal(needsPoll(STATES.checking!()), true);
    assert.equal(needsPoll(STATES.copying!()), true);
    assert.equal(needsPoll(STATES.full!()), false);
    assert.equal(needsPoll(STATES.unpaired!()), false);
  });
});

test('the page calls no outside host', async () => {
  const dir = new URL('../../web/', import.meta.url);
  for (const name of await readdir(dir)) {
    if (!/\.(html|css|js)$/.test(name)) continue;
    const source = await readFile(new URL(name, dir), 'utf8');
    assert.doesNotMatch(source, /(src|href)="(https?:)?\/\/|url\((https?:)?\/\/|fetch\(['"`](https?:)?\/\/|@import/, name);
  }
});

test("the friend's name shows capitalized, whatever case it comes in", () => {
  const view = STATES.full!();
  view.friends[0]!.name = 'robin';
  const { html } = page(view);
  assert.match(text(html), /Robin's titles are in your/);
  assert.doesNotMatch(text(html), /\brobin\b/);
});

test('Saved for you counts every saved copy, but its size matches the drive picture: copies given to Radarr are named apart', () => {
  const view = STATES.full!();
  view.saving.usedBytes = 1e9;
  view.saving.settings = { ...view.saving.settings, limitBytes: 500e9 };
  view.kept = [
    keptMovie('movie:tmdb:1', 'One (2001)', [], { state: 'handed-over', bytes: 3e9, savedAt: 'x', handedAt: 'x', arr: 'Radarr', path: '/m/One.mkv' }),
    keptMovie('movie:tmdb:2', 'Two (2002)', [], { state: 'saved', bytes: 1e9, savedAt: 'x' }),
  ];
  assert.match(text(page(view).html), /Saved for you 2 1(\.0)? GB of 500 GB · 1 managed by Radarr/);
  view.kept = view.kept.slice(1);
  assert.doesNotMatch(text(page(view).html), /managed by/);
});

test('the disk is OK while there is room for the copies still allowed, whatever share of a big array is free', () => {
  const view = STATES.full!();
  const health = (free: number, size: number, limitBytes: number | null, usedBytes = 0) => {
    view.saving = withRoom({ ...view.saving, disk: { free, size }, settings: { ...view.saving.settings, limitBytes, freeFloor: 0.15 }, usedBytes });
    const [, tone, words] = /Drive space[\s\S]*?class="pill (\w+)">([^<]*)/.exec(page(view).html)!;
    return `${tone}: ${words}`;
  };
  assert.equal(health(31e12, 158e12, 20e9), 'ok: Can still save 20 GB', '19.6% free of 158 TB: 7 TB above the floor');
  assert.equal(health(16e12, 100e12, 2e12), 'warn: Can still save 1 TB', '1 TB above the floor, 2 TB still allowed');
  assert.equal(health(14e12, 100e12, null), 'bad: Can still save 0 GB', 'below the floor');
  assert.equal(health(31e12, 158e12, 250e9, 250e9), 'warn: Can still save 0 GB', 'at the limit: saving has stopped');
});

test("a friend's name or title with HTML in it shows as text on every screen", () => {
  const evil = '<img src=x onerror=alert(1)>';
  const view = STATES.full!();
  view.friends[0]!.name = evil;
  const row: KeptRow = { ...keptMovie('movie:tmdb:1', evil, [], { state: 'none' }), goesWhen: evil };
  view.kept = [row];
  for (const route of SCREENS) {
    const { html } = page(view, route, (s) => {
      s.library = { friends: [{ ...ALEX, name: evil }], movies: [{ key: 'movie:tmdb:1', title: evil, added: '2026-01-01T00:00:00Z', genres: [evil], copy: 'none', from: [ALEX.id] }], shows: [] };
    });
    assert.doesNotMatch(html, /<img src=x/, route);
  }
});

describe('round 2: one set of words, the disk picture, Move, shows folded by season', () => {
  const OLD = /Disk limit|Always keep free|Counting toward the limit|Keep my own copy|Ask me first|Copy right away|take the titles out|add them again/i;
  const RIVER = 'show:tvdb:300001';
  const ROAD = 'show:tvdb:300004';

  function variants(): View[] {
    const askMode = STATES.full!();
    askMode.saving = { ...askMode.saving, settings: { ...askMode.saving.settings, mode: 'ask' } };
    const unlimited = STATES.copying!();
    unlimited.saving = withRoom({ ...unlimited.saving, settings: { ...unlimited.saving.settings, limitBytes: null } });
    const unmeasured = STATES.full!();
    unmeasured.saving = { folderSet: true, settings: unmeasured.saving.settings, usedBytes: 0 };
    return [STATES.full!(), STATES.copying!(), STATES.asks!(), STATES.waiting!(), askMode, unlimited, unmeasured];
  }

  test('the old words are gone from every screen, in every state, and from the page source', async () => {
    for (const view of variants()) {
      for (const route of SCREENS) {
        const { s, html } = page(view, route, (x) => {
          x.open = new Set([RIVER, ROAD]);
          x.confirmUnhook = true;
        });
        assert.doesNotMatch(text(html), OLD, route);
        s.picker = s.library.shows[0]!.key;
        assert.doesNotMatch(text(seasonDialog(s)), OLD, 'season dialog');
      }
    }
    const dir = new URL('../../web/', import.meta.url);
    for (const name of await readdir(dir)) {
      if (/\.(html|css|js)$/.test(name)) assert.doesNotMatch(await readFile(new URL(name, dir), 'utf8'), OLD, name);
    }
  });

  test('If Alex deletes one: one choice, Save checked when copying is on, Ask when asking, neither before a pick', () => {
    const checked = (view: View) => {
      const html = page(view, 'settings').html;
      const on = ['save', 'ask'].filter((id) => new RegExp(`<input[^>]*id="keep-${id}"[^>]*checked`).test(html));
      return `${on.join(',') || 'none'}${text(html).includes('Not chosen yet: nothing is copied until you pick one.') ? ' + not chosen' : ''}`;
    };
    const view = STATES.full!();
    assert.equal(checked(view), 'save');
    view.saving.settings = { ...view.saving.settings, mode: 'ask', enabled: false };
    assert.equal(checked(view), 'ask');
    view.saving.settings = { ...view.saving.settings, mode: 'save', enabled: false };
    assert.equal(checked(view), 'none + not chosen');
  });

  test('before the drive is measured, the page says so and there is no picture', () => {
    const view = STATES.full!();
    view.saving = { folderSet: true, settings: view.saving.settings, usedBytes: 0 };
    assert.match(text(page(view).html), /Drive space Not measured yet/);
    assert.match(text(page(view, 'library').html), /Drive not measured yet Change in Settings/);
    assert.match(text(page(view, 'settings').html), /Drive space Drive not measured yet Limit for copies/);
    assert.doesNotMatch(page(view, 'settings').html + page(view, 'library').html, /class="disk"/);
  });

  test('Where titles show: Move is on only when a pick differs from where the titles are', () => {
    const move = (place: PageState['place']) => /<button[^>]*data-a="move"[^>]*>/.exec(page(STATES.full!(), 'settings', (s) => (s.place = place)).html)![0];
    assert.match(move(null), /disabled/);
    assert.match(move({ movieLibraryId: 'lib-movies', tvLibraryId: 'lib-shows' }), /disabled/);
    assert.doesNotMatch(move({ movieLibraryId: 'lib-kids', tvLibraryId: 'lib-shows' }), /disabled/);
    assert.doesNotMatch(move({ movieLibraryId: 'lib-movies', tvLibraryId: 'lib-docs' }), /disabled/);

    const { s, html } = page(STATES.full!(), 'settings', (x) => (x.place = { movieLibraryId: 'lib-kids', tvLibraryId: 'lib-shows' }));
    const options = (id: string) => text(new RegExp(`<select class="pick" id="${id}"[^>]*>([\\s\\S]*?)</select>`).exec(html)![1]!).trim();
    assert.equal(options('set-movies'), 'Movies Kids Movies');
    assert.equal(options('set-tv'), 'Shows Documentaries');
    assert.match(html, /<option value="lib-kids" selected>/);
    assert.deepEqual(placePicks(s), { movieLibraryId: 'lib-kids', tvLibraryId: 'lib-shows' });
    s.place = null;
    assert.deepEqual(placePicks(s), { movieLibraryId: 'lib-movies', tvLibraryId: 'lib-shows' });
    assert.doesNotMatch(text(page(STATES.waiting!(), 'settings').html), /Where titles show/);
  });

  test('Kept safe: one row per show with a chip per season saying what its episodes are, so a season that works never reads as broken', () => {
    const chips = (html: string, key: string) => {
      const row = new RegExp(`data-key="${key}"[\\s\\S]*?</button>`).exec(html)![0];
      return [...row.matchAll(/class="pill (\w+)">((?:Season \d+|Specials) · [^<]*)</g)].map((m) => `${m[2]} ${m[1]}`);
    };
    const done = page(STATES.full!(), 'kept').html;
    assert.deepEqual(chips(done, RIVER), ['Season 1 · 6 episodes · all saved ok', 'Season 2 · 8 episodes · all saved ok', 'Season 3 · 10 episodes · all saved ok']);
    assert.deepEqual(chips(done, ROAD), ['Season 1 · 10 episodes · all streaming off', 'Season 2 · 12 episodes · all saved ok', 'Season 3 · 9 episodes · all streaming off']);
    assert.match(text(done), /Burning River \(2006\) Until watched All 24 episodes saved/);

    const copying = page(STATES.copying!(), 'kept').html;
    assert.deepEqual(chips(copying, RIVER), ['Season 1 · 6 episodes · all saved ok', 'Season 2 · 8 episodes · all saved ok', 'Season 3 · 10 episodes · 2 saved · 1 copying · 7 waiting to copy acc']);
    assert.match(text(/data-key="show:tvdb:300001"[\s\S]*?<\/button>/.exec(copying)![0]), /16 of 24 episodes saved .* Copying/);

    const every = page(STATES.episodes!(), 'kept').html;
    assert.deepEqual(chips(every, RIVER), [
      'Season 1 · 14 episodes · 13 saved · 1 watched ok',
      'Season 2 · 10 episodes · 3 saved · 1 copying · 4 waiting to copy · 1 removed after 30 days · 1 missing acc',
      'Season 3 · 8 episodes · all streaming off',
    ]);
    assert.deepEqual(chips(every, ROAD), ['Season 1 · 10 episodes · all in your library off', 'Season 2 · 12 episodes · all saved ok', 'Season 3 · 9 episodes · all streaming off']);
    assert.doesNotMatch(every, /\d+\/\d+</, 'no "13/14" left to read as something wrong');

    const gone = STATES.full!();
    gone.kept = [...episodes(RIVER, 'Burning River (2006)', 0, 1, [], () => ({ state: 'saved', bytes: 1e9, savedAt: '2026-12-01T00:00:00Z' })), ...episodes(ROAD, 'Burning Road (2013)', 4, 3, ['hearted'], () => ({ state: 'none' }))];
    gone.otherEpisodes = { [RIVER]: streams(1, [1, 2, 3, 4, 5, 6]) };
    const html = page(gone, 'kept').html;
    assert.deepEqual(chips(html, RIVER), ['Specials · 1 episode · 1 saved ok', 'Season 1 · 6 episodes · all streaming off']);
    assert.deepEqual(chips(html, ROAD), ['Season 4 · 3 episodes · none copied yet off'], 'nothing else known of the show: only the kept ones');
  });

  test('Kept safe: an open show lists each season, then every episode with what it is; a season that only streams is one line', () => {
    const open = text(page(STATES.episodes!(), 'kept', (s) => s.open.add(RIVER)).html);
    const river = open.slice(open.indexOf('Hide episodes'), open.indexOf('Golden Orchard'));
    assert.ok(river.includes('Season 1 14 episodes · 13 saved · 1 watched S01E01 Watched, streams from Alex · Dec 9 S01E02 Removed after you finish it'), river);
    assert.ok(river.includes('S02E04 Removed after you finish it, or after 30 days without playing · Copying: 63%, 700 MB of 1.1 GB · 9.8 MB/s · under a minute left'), river);
    assert.ok(river.includes('S02E05 Missing: not on your server or Alex\'s Set up Sonarr in Settings to fill it. S02E06'), river);
    assert.ok(river.includes('S02E09 Removed after 30 days without playing, streams from Alex · Dec 6 S02E10'), river);
    assert.ok(river.endsWith('Season 3 8 episodes · all streaming '), river);
    const road = text(page(STATES.episodes!(), 'kept', (s) => s.open.add(ROAD)).html);
    assert.match(road, /Season 1 10 episodes · all in your library Season 2 12 episodes · all saved S02E01/);

    const two = STATES.episodes!();
    two.friends = [alex(true), { ...RILEY, online: true, titles: { movies: 1, shows: 1, episodes: 1 } }];
    two.otherEpisodes[RIVER] = [...streams(1, [1], [ALEX.id, RILEY.id]), { state: 'missing', itemKey: 'episode:tvdb:300001:2:5', season: 2, episode: 5 }, { state: 'streams', season: 2, episode: 9, episodeEnd: 10, from: [RILEY.id] }];
    two.kept = two.kept.filter((r) => !(r.season === 2 && r.episode === 10));
    const both = text(page(two, 'kept', (s) => s.open.add(RIVER)).html);
    assert.ok(both.includes('S01E01 Streams from Alex or Riley'), both);
    assert.ok(both.includes("S02E05 Missing: not on your server or your friends'"), both);
    assert.ok(both.includes('S02E09-E10 Streams from Riley'), both);
  });

  test('Kept safe: shows start folded and unfold to their episodes; movies stay one row each, in order', () => {
    const folded = page(STATES.full!(), 'kept').html;
    assert.match(folded, new RegExp(`data-a="fold" data-key="${RIVER}" aria-expanded="false"`));
    assert.doesNotMatch(text(folded), /S0\dE\d\d/);
    assert.deepEqual(
      [...text(folded).matchAll(/Burning River \(2006\)|Golden Orchard|Paper Lantern|Burning Road \(2013\)|Velvet Engine/g)].map((m) => m[0]),
      ['Burning River (2006)', 'Golden Orchard', 'Paper Lantern', 'Burning Road (2013)', 'Velvet Engine'],
    );
    assert.match(text(folded), /Burning River \(2006\) Until watched All 24 episodes saved .* See episodes ›/);
    const open = page(STATES.full!(), 'kept', (s) => s.open.add(RIVER)).html;
    assert.match(open, new RegExp(`data-a="fold" data-key="${RIVER}" aria-expanded="true"`));
    assert.match(text(open), /Burning River \(2006\) Until watched All 24 episodes saved .* Hide episodes › Stream instead Season 1 6 episodes · all saved S01E01 Removed after you finish it, or after 30 days without playing · Saved, 1.1 GB, on Dec 11 ✓ Saved S01E02/);
    assert.equal(text(open).match(/S\d\dE\d\d/g)!.length, 24, "only River's 24 episodes, not Road's 12");
    assert.equal(text(open).match(/Burning River/g)!.length, 1, 'the show name once, on its row');
  });

  test('Recently removed: each copy that went back to streaming in the last 30 days says why, newest first; a show still kept lists its own', () => {
    const html = page(STATES.removed!(), 'kept').html;
    const card = text(html.slice(html.indexOf('<h2>Recently removed</h2>'))).trim();
    assert.ok(
      card.startsWith(
        'Recently removed Copies that went back to streaming in the last 30 days, and why. ' +
          'The Quiet Coast (2015) Let go with Stream instead, streams from Alex · Dec 11 ' +
          'Silver Hollow (2019) 4 episodes · 3 watched · 1 removed after 30 days See episodes › ' +
          'Northern Clock (1994) Un-hearted, streams from Alex · Dec 5',
      ),
      card,
    );
    assert.doesNotMatch(card, /Burning River/, "Burning River's are on its own card");
    const open = text(page(STATES.removed!(), 'kept', (s) => s.open.add('removed:show:tvdb:300006')).html);
    assert.ok(open.includes('Hide episodes › S01E01 Watched, streams from Alex · Dec 8 S01E02 Watched, streams from Alex · Dec 7 S01E03 Watched, streams from Alex · Dec 6 S01E04 Removed after 30 days without playing, streams from Alex · Dec 1'), open);

    const back = STATES.removed!();
    back.removed = back.removed.map((r) => (r.itemKey === 'movie:tmdb:100013' ? { ...r, from: [] } : r));
    assert.ok(text(page(back, 'kept').html).includes('Northern Clock (1994) Un-hearted · Dec 5'), 'before the next sync puts its pointer back: no friend named');
    assert.doesNotMatch(page(STATES.full!(), 'kept').html, /Recently removed/, 'nothing removed lately: no card');
  });

  test('a missing episode offers Fill with Sonarr; once asked it says Sonarr is looking; a no says why, with Try again; without Sonarr, where to set it up', () => {
    const open = (s: PageState) => s.open.add(RIVER);
    const html = page(STATES.fill!(), 'kept', open).html;
    const words = text(html);
    assert.ok(words.includes("S02E05 Missing: not on your server or Alex's Fill with Sonarr S02E06"), words);
    assert.match(words, /S03E03 Streams from Alex S03E04 Missing: Sonarr is looking for it · asked \w{3} \d+ S03E05 Missing: Sonarr could not look for it\. Sonarr answered 503: Service Unavailable\. Try again S03E06 Streams from Alex/);
    assert.match(html, /<button class="btn slim" type="button" data-a="fill" data-key="episode:tvdb:300001:2:5">Fill with Sonarr<\/button>/);
    assert.match(html, /data-a="fill" data-key="episode:tvdb:300001:3:5">Try again</);
    assert.doesNotMatch(html, /data-key="episode:tvdb:300001:3:4"/, 'nothing to press while Sonarr looks');
    assert.ok(text(page(STATES.fill!(), 'kept', (s) => (open(s), (s.busy = 'fill:episode:tvdb:300001:2:5'))).html).includes('S02E05 Missing: not on your server or Alex\'s Asking Sonarr…'));

    const none = page(STATES['fill-no-sonarr']!(), 'kept', open).html;
    assert.equal(text(none).match(/Missing: not on your server or Alex's Set up Sonarr in Settings to fill it\./g)?.length, 3, text(none));
    assert.doesNotMatch(none, /data-a="fill"/);
    assert.match(none, /<a href="#settings">Set up Sonarr<\/a>/);
  });

  test('Settings: Fill gaps with Sonarr is a switch, off until turned on, and greyed until Sonarr is set up', () => {
    const fill = (v: View) => /<input [^>]*id="set-fill"[^>]*>/.exec(page(v, 'settings').html)![0];
    assert.match(fill(STATES.full!()), /data-set="save.fillGaps" disabled/, 'no Sonarr');
    assert.doesNotMatch(fill(STATES.fill!()), /checked|disabled/, 'off by default');
    const on = STATES.fill!();
    on.saving.settings.fillGaps = true;
    assert.match(fill(on), /role="switch" class="switch" id="set-fill" data-set="save.fillGaps" checked>/);
  });

  test("copies Radarr or Sonarr manage are explained once, behind the hand-over's ?, not on the card", () => {
    for (const route of ['settings', 'library']) assert.doesNotMatch(text(page(STATES.full!(), route).html), /count as your own files/, route);
    assert.match(text(page(STATES.full!(), 'settings', (s) => s.open.add('why:handoff')).html), /From then on they count as your own files, not as copies\./);
  });

  test("Home's Saved for you folds a show's episodes into one row too", () => {
    const home = text(page(STATES.full!()).html);
    assert.match(home, /Saved for you Burning River \(2006\) Until watched All 24 episodes saved ✓ Saved Golden Orchard/);
    assert.doesNotMatch(home, /S\d\dE\d\d|Season \d/);
  });

  test('HTML in show, library and people names shows as text', () => {
    const evil = '<img src=x onerror=alert(1)>';
    const view = STATES.full!();
    view.kept = episodes(RIVER, evil, 1, 2, ['watching'], () => ({ state: 'none' }));
    view.otherEpisodes = {};
    for (const route of ['kept', 'settings']) {
      const { html } = page(view, route, (s) => {
        s.open.add(RIVER);
        s.libraries = [{ id: 'x" onmouseover="alert(2)', name: evil, collectionType: 'movies' }, ...LIBRARIES];
        s.users = [{ id: 'y" onmouseover="alert(3)', name: evil, admin: true }];
      });
      assert.doesNotMatch(html, /<img src=x|onmouseover="/, route);
    }
  });
});

describe('round 3: a drive picture anyone reads, and what kind each copy is', () => {
  const RIVER = 'show:tvdb:300001';
  const WHY = ['hearted', 'watching', 'saved', 'who', 'legend', 'limit', 'floor', 'handoff', 'fill', 'tailscale'];
  const GONE = /room left|past the storage limit|storage limit|other files|disk for saved copies|give saved copies/i;

  // A 1 TB drive with 10% kept empty, 5 GB movies and 1 GB episodes. roomBytes and stoppedBy are what the backend sends.
  function drive(limitBytes: number | null, stoppedBy: View['saving']['stoppedBy'], roomBytes: number, { free = 400e9, usedBytes = 50e9 } = {}): View {
    const view = STATES.full!();
    const saving: View['saving'] = { folderSet: true, settings: { ...view.saving.settings, limitBytes, freeFloor: 0.1 }, usedBytes, disk: { size: 1e12, free }, roomBytes, stoppedBy, typical: { movieBytes: 5e9, episodeBytes: 1e9 } };
    view.saving = saving;
    return view;
  }
  const picture = (html: string) => /<div class="disk">[\s\S]*?<\/div>/.exec(html)![0];
  const size = (words: string) => Number(words.split(' ')[0]) * { GB: 1e9, TB: 1e12 }[words.split(' ')[1] as 'GB' | 'TB'];

  test('the confusing words are gone from the page source, and from every screen in every state with everything open', async () => {
    const dir = new URL('../../web/', import.meta.url);
    for (const name of await readdir(dir)) {
      if (/\.(html|css|js)$/.test(name)) assert.doesNotMatch(await readFile(new URL(name, dir), 'utf8'), /Room left for copies|Free, past the storage limit/i, name);
    }
    const unlimited = STATES.copying!();
    unlimited.saving = withRoom({ ...unlimited.saving, settings: { ...unlimited.saving.settings, limitBytes: null } });
    const unmeasured = STATES.full!();
    unmeasured.saving = { folderSet: true, settings: unmeasured.saving.settings, usedBytes: 0 };
    for (const view of [STATES.full!(), STATES.copying!(), STATES.asks!(), STATES.waiting!(), unlimited, unmeasured]) {
      for (const route of SCREENS) {
        const { s, html } = page(view, route, (x) => (x.open = new Set([RIVER, ...WHY.map((id) => `why:${id}`)])));
        assert.doesNotMatch(text(html), GONE, route);
        assert.equal(text(html).match(/Minimum free space/g)?.length ?? 0, route === 'settings' ? 1 : 0, `${route}: only in "Unraid calls this Minimum free space"`);
        s.picker = s.library.shows[0]!.key;
        assert.doesNotMatch(text(seasonDialog(s)), GONE, 'season dialog');
      }
    }
  });

  test('the drive picture: Used, Copies and Empty add up to the drive, and the striped end of Empty is what is always kept empty', () => {
    for (const view of [STATES.full!(), drive(250e9, 'limit', 200e9), drive(250e9, 'floor', 0, { free: 50e9 })]) {
      const words = text(picture(page(view, 'settings').html));
      const [, used, saved, empty] = /^ ?Used ([\d.]+ [GT]B) Copies ([\d.]+ [GT]B) Empty ([\d.]+ [GT]B) /.exec(words)!;
      assert.ok(Math.abs(size(used!) + size(saved!) + size(empty!) - view.saving.disk!.size) < 0.1e12, words);
    }
    const html = page(drive(250e9, 'limit', 200e9), 'settings').html;
    assert.equal(text(picture(html)).trim(), 'Used 550 GB Copies 50 GB Empty 400 GB ? Can still save 200 GB');
    const widths = Object.fromEntries([...picture(html).matchAll(/<i class="(\w+)" style="flex-grow:([\d.]+)"/g)].map((m) => [m[1], Number(m[2])]));
    assert.deepEqual(widths, { used: 55, saved: 5, empty: 30, kept: 10 }, 'the bar is drawn to the same numbers');
    assert.match(picture(html), /<i class="kept" style="[^"]*" title="Always kept empty">/);
    const below = picture(page(drive(250e9, 'floor', 0, { free: 50e9 }), 'settings').html);
    assert.deepEqual([...below.matchAll(/<i class="(\w+)" style/g)].map((m) => m[1]), ['used', 'saved', 'kept'], 'below the line: all of Empty is kept empty');
    const noWhy = (html: string) => html.replace(/<span class="tail">(<span class="key">[\s\S]*?<\/span>)<button [^>]*class="qm"[^>]*>\?<\/button><\/span>/, '$1').replace(/<p class="why[^>]*>[^<]*<\/p>/, '');
    assert.equal(noWhy(picture(page(STATES.full!(), 'settings').html)), picture(page(STATES.full!(), 'library').html), 'Settings and the library card show the same picture, Settings with its ?');
  });

  test('Can still save: one line, the same on Settings, the library card and the season dialog, and the Home pill agrees', () => {
    const cases: [View, string, string, string][] = [
      [drive(250e9, 'limit', 200e9), 'Can still save 200 GB', 'Can still save 200 GB', '200 GB'],
      [drive(1e12, 'floor', 300e9), 'Can still save 300 GB · drive nearly full', 'Can still save 300 GB · drive nearly full', '300 GB'],
      [drive(null, 'unlimited-floor', 300e9), 'Can still save 300 GB', 'Can still save 300 GB', '300 GB'],
      [drive(250e9, 'limit', 0, { usedBytes: 250e9 }), "Can't save more · limit reached", "Can't save more · limit reached", '0 GB'],
      [drive(1e12, 'floor', 0, { free: 90e9 }), "Can't save more · drive nearly full", "Can't save more · drive nearly full", '0 GB'],
      // Nothing saved yet: the room is the whole limit, which Settings shows in the row right under it.
      [drive(250e9, 'limit', 250e9, { usedBytes: 0 }), 'Can still save up to your limit', 'Can still save 250 GB', '250 GB'],
    ];
    for (const [view, settings, elsewhere, pillText] of cases) {
      assert.ok(text(page(view, 'settings').html).includes(` ${settings} Limit for copies `), `settings: ${settings}`);
      assert.ok(text(page(view, 'library').html).includes(` ${elsewhere} Change in Settings`), `library: ${elsewhere}`);
      const { s } = page(view, 'library', (x) => (x.picker = x.library.shows[0]!.key));
      assert.ok(text(seasonDialog(s)).replace(/ \./g, '.').includes(`go to your server. ${elsewhere}.`), `season dialog: ${elsewhere}`);
      assert.match(text(page(view).html), new RegExp(`Drive space Can still save ${pillText}`));
    }
  });

  test('Kept safe: every row has a pill for its kind and says when it goes', () => {
    const done = text(page(STATES.full!(), 'kept').html);
    for (const row of [
      'Golden Orchard (2004) Kept for good Yours to keep · Saved, 3.3 GB, on Dec 11',
      'Paper Lantern (1999) Kept for good Yours to keep · Saved and handed to Radarr on Dec 9',
      'Velvet Engine (2011) While hearted Removed when you un-heart it · Not copied',
      'Burning River (2006) Until watched All 24 episodes saved',
      'Burning Road (2013) While hearted All 12 episodes saved',
    ]) {
      assert.ok(done.includes(row), row);
    }
    assert.ok(text(page(STATES['copying-movie']!(), 'kept').html).includes('The Iron Harbor (1987) Until watched Removed after you finish it, or after 30 days without playing · Copying: 43%, 2.1 GB of 4.8 GB'));

    const single = text(page(STATES.full!(), 'kept', (s) => s.open.add(RIVER)).html);
    assert.ok(single.includes('S01E01 Removed after you finish it, or after 30 days without playing · Saved, 1.1 GB, on Dec 11'), 'one kind: the show row has the pill, each episode says when it goes');
    assert.equal(single.match(/Until watched(?!,)/g)!.length, 1);

    const mixed = STATES.full!();
    const forever: KeptRow[] = episodes(RIVER, 'Burning River (2006)', 2, 1, [], () => ({ state: 'saved', bytes: 1e9, savedAt: '2026-12-01T12:00:00Z' }));
    mixed.kept = [...episodes(RIVER, 'Burning River (2006)', 1, 1, ['watching'], () => ({ state: 'queued' })), ...forever];
    assert.match(text(page(mixed, 'kept').html), /Burning River \(2006\) Kept for good Until watched 1 of 2 episodes saved/);
    const open = text(page(mixed, 'kept', (s) => s.open.add(RIVER)).html);
    assert.ok(open.includes('S01E01 Until watched Removed after you finish it, or after 30 days without playing · Waiting to copy'), open);
    assert.ok(open.includes('S02E01 Kept for good Yours to keep · Saved, 1 GB, on Dec 1'), open);
  });

  test('HTML in when-it-goes words shows as text, on a movie row and inside an open show', () => {
    const evil = '<img src=x onerror=alert(1)>';
    const view = STATES.full!();
    const rows: KeptRow[] = [keptMovie('movie:tmdb:1', 'One', [], { state: 'none' }), ...episodes(RIVER, 'River', 1, 1, ['watching'], () => ({ state: 'queued' }))];
    view.kept = rows.map((r): KeptRow => ({ ...r, goesWhen: evil }));
    for (const route of ['home', 'kept']) assert.doesNotMatch(page(view, route, (s) => s.open.add(RIVER)).html, /<img src=x/, route);
  });
});

describe('round 4: a login, Login and access, and Radarr/Sonarr set up from Settings', () => {
  const loggedOut = (state: 'setup' | 'login', change: (s: PageState) => void = () => {}) => {
    const s = initialState() as unknown as PageState;
    s.now = NOW;
    s.auth = { state };
    change(s);
    return { s, html: renderSide(s) + renderTabs(s) + renderMain(s) };
  };
  const labels = (html: string) => [...html.matchAll(/<label class="lab"[^>]*>([^<]*)</g)].map((m) => m[1]);
  const button = (html: string, label: string) => new RegExp(`<button[^>]*>${label}</button>`).exec(html)?.[0];

  test('first visit: choose a login, with the password twice and why it matters', () => {
    const { html } = loggedOut('setup');
    assert.match(html, /<h1>Choose a login for this page<\/h1>/);
    assert.ok(text(html).includes('Anyone who can reach this page can change MediaPeer, so pick a password only you know.'));
    assert.deepEqual(labels(html), ['Username', 'Password', 'Password again']);
    assert.ok(text(html).includes('At least 10 characters.'));
    assert.match(html, /data-form="setup"/);
    assert.ok(button(html, 'Save and log in'));
    assert.doesNotMatch(html, /class="nav|class="tab/, 'no screens to go to before the login');
  });

  test('every visit after: Username, Password, Log in, and nothing of the page behind it', () => {
    const { html } = loggedOut('login', (s) => (s.view = STATES.full!()));
    assert.match(html, /<h1>Log in to MediaPeer<\/h1>/);
    assert.deepEqual(labels(html), ['Username', 'Password']);
    assert.match(html, /data-form="login"/);
    assert.match(button(html, 'Log in')!, /type="submit"/);
    assert.doesNotMatch(text(html), /Alex|Home|Settings|Kept safe/);
  });

  test('a wrong password says so in the form; after too many, the wait counts down and Log in waits too', () => {
    const wrong = loggedOut('login', (s) => (s.cred.error = 'Wrong username or password.')).html;
    assert.ok(text(wrong).includes('Wrong username or password.'));
    const waiting = loggedOut('login', (s) => (s.cred.waitUntil = NOW + 30_000)).html;
    assert.ok(text(waiting).includes('Too many tries. Wait 30 seconds.'));
    assert.match(button(waiting, 'Log in')!, /disabled/);
    assert.ok(text(loggedOut('login', (s) => (s.cred.waitUntil = NOW + 1000)).html).includes('Too many tries. Wait 1 second.'));
    const over = loggedOut('login', (s) => (s.cred.waitUntil = NOW - 1)).html;
    assert.doesNotMatch(text(over), /Too many tries/);
    assert.doesNotMatch(button(over, 'Log in')!, /disabled/);
  });

  test('what was typed stays through a redraw, escaped', () => {
    const { html } = loggedOut('setup', (s) => Object.assign(s.cred, { user: '"><img src=x>', password: 'a long secret', again: 'a long secret' }));
    assert.doesNotMatch(html, /<img src=x/);
    assert.match(html, /id="a-pass" data-c="password" type="password" value="a long secret"/);
  });

  test('on the login screen the error bar stays empty: the form says what is wrong', () => {
    const { s } = loggedOut('login', (x) => (x.error = 'Log in first.'));
    assert.equal(renderError(s), '');
  });

  test('Settings: Login and access says who is logged in, offers Change password and Log out, and the Tailscale switch is off by default', () => {
    const html = page(STATES.full!(), 'settings').html;
    assert.deepEqual([...html.matchAll(/<h2>([^<]*)<\/h2>/g)].map((m) => m[1]), ['Keep safe', 'Setup', 'Drive space', 'Where titles show', 'Login and access']);
    const card = text(html.slice(html.indexOf('<h2>Login and access'))).trim();
    assert.equal(card, 'Login and access Logged in as Sam Change password Log out Only over Tailscale ? Send feedback', 'the phone-only Send feedback ends every screen');
    assert.doesNotMatch(/<input[^>]*id="set-tailscale"[^>]*>/.exec(html)![0], /checked/);
    const more = text(page(STATES.full!(), 'settings', (s) => s.open.add('why:tailscale')).html);
    assert.ok(more.includes("Only over Tailscale ? Off: anyone on your home network can reach the login. On: the page opens only from a Tailscale address. This box itself can always open it, so you can't lock yourself out."));
    const on = STATES.full!();
    on.access = { tailscaleOnly: true };
    const onHtml = page(on, 'settings').html;
    assert.match(/<input[^>]*id="set-tailscale"[^>]*>/.exec(onHtml)![0], /checked/);
    assert.doesNotMatch(text(onHtml), /Anyone on your home network/);
  });

  test("turning Tailscale-only on from the home network: the refusal shows in the card, in MediaPeer's words", () => {
    const html = text(page(STATES.full!(), 'settings', (s) => (s.accessError = 'Open this page over Tailscale first, then turn this on.')).html).trim();
    assert.match(html, /Only over Tailscale \? Open this page over Tailscale first, then turn this on\. Send feedback$/);
  });

  test('Change password opens a form: current, new twice, and its error in plain words', () => {
    assert.doesNotMatch(page(STATES.full!(), 'settings').html, /data-form="password"/);
    const html = page(STATES.full!(), 'settings', (s) => {
      s.open.add('password');
      s.cred.error = 'Your current password is wrong.';
    }).html;
    assert.equal(html.match(/>Change password</g)!.length, 1, 'only the form\'s own button while it is open');
    const form = /<form[^>]*data-form="password"[\s\S]*?<\/form>/.exec(html)![0];
    assert.deepEqual(labels(form), ['Current password', 'New password', 'New password again']);
    assert.ok(text(form).includes('Your current password is wrong.'));
    assert.ok(button(form, 'Change password'));
    assert.ok(button(form, 'Cancel'));
  });

  describe('the Radarr and Sonarr chips open a form for each', () => {
    const form = (arrForm: Partial<ArrForm> | null, change: (s: PageState, v: View) => void = () => {}) => {
      const view = STATES.full!();
      const { html } = page(view, 'settings', (s) => {
        s.arrForm = arrForm && { which: 'sonarr', phase: 'editing', found: null, url: '', key: '', folder: null, error: null, ...arrForm };
        change(s, view);
      });
      const shown = /<(form|div) class="arrform[\s\S]*?(<\/form>|Done<\/button><\/div><\/div>)/.exec(html)?.[0];
      return { html, form: shown, words: shown ? text(shown).trim() : '' };
    };

    test('the chips are buttons: not set up opens setup, set up opens the same form, and the open one says so', () => {
      const { html } = form(null);
      assert.match(html, /<button type="button" class="pill ok chip-btn" data-a="arr-open" data-which="radarr" aria-expanded="false">Radarr: set up/);
      assert.match(html, /<button type="button" class="pill off chip-btn" data-a="arr-open" data-which="sonarr" aria-expanded="false">Sonarr: not set up/);
      assert.equal(form(null).form, undefined, 'no form until a chip is clicked');
      assert.match(form({ phase: 'finding' }).html, /data-which="sonarr" aria-expanded="true"/);
    });

    test('finding: MediaPeer looks for the address while the key can already be typed', () => {
      const { words } = form({ phase: 'finding' });
      assert.equal(words, 'Set up Sonarr Address Looking for Sonarr… API key In Sonarr: Settings → General → API Key Test and save Cancel');
    });

    test('found: the address is filled in; not found: an example address to type', () => {
      const found = form({ which: 'radarr', found: ['http://radarr:7878'], url: 'http://radarr:7878' }, (_, v) => (v.arr.radarr = NOT_SET_UP));
      assert.match(found.form!, /id="r-url" data-r="url" value="http:\/\/radarr:7878"/);
      assert.ok(found.words.includes('Address Found Radarr at this address. API key In Radarr: Settings → General → API Key'), found.words);
      const none = form({ found: [] });
      assert.ok(none.words.includes("MediaPeer didn't find Sonarr. Type its address, like http://192.168.1.10:8989."), none.words);
    });

    test('testing: Test and save says Testing and nothing can be pressed twice', () => {
      const { form: shown } = form({ found: [], url: 'http://nas:8989', key: 'abc' }, (s) => (s.busy = 'arr-connect'));
      assert.match(shown!, /aria-busy="true"/);
      assert.match(button(shown!, 'Testing…')!, /disabled/);
    });

    test("error: MediaPeer's plain words, and the typed address and key stay", () => {
      for (const error of ['Nothing answered at that address.', 'Sonarr said the API key is wrong.', 'That address is Radarr, not Sonarr.']) {
        const { form: shown, words } = form({ found: [], url: 'http://nas:7878', key: 'abc', error });
        assert.ok(words.includes(`API key In Sonarr: Settings → General → API Key ${error} Test and save`), words);
        assert.match(shown!, /value="http:\/\/nas:7878"/);
        assert.match(shown!, /data-r="key" value="abc"/);
      }
    });

    test('needs folder: asks where Sonarr sees the saves folder, filled in, under the reason', () => {
      const { form: shown, words } = form({ found: [], url: 'http://sonarr:8989', key: 'abc', folder: '/mnt/user/mediapeer/saves', error: "Sonarr can't see MediaPeer's saves folder at /mnt/user/mediapeer/saves." });
      assert.ok(words.includes("Sonarr can't see MediaPeer's saves folder at /mnt/user/mediapeer/saves. Where does Sonarr see MediaPeer's saves folder?"), words);
      assert.match(shown!, /id="r-folder" data-r="folder" value="\/mnt\/user\/mediapeer\/saves"[^>]*required/);
      assert.equal(form({ found: [] }).form!.includes('r-folder'), false, 'not asked before it is needed');
    });

    test('saved: says so, with where it sees the saves folder, and Done', () => {
      const { words } = form({ phase: 'saved', savesAt: '/data/mediapeer/saved' }, (_, v) => (v.arr.sonarr = { state: 'set-up', url: 'http://sonarr:8989', version: '4.0.10', savesAt: '/data/mediapeer/saved' }));
      assert.equal(words, "Sonarr is set up. ✓ Sonarr sees MediaPeer's saves folder at /data/mediapeer/saved MediaPeer uses it from the next sync. Done");
      assert.equal(form({ phase: 'saved' }).words, 'Sonarr is set up. MediaPeer uses it from the next sync. Done', 'no saves folder to find');
    });

    test("not seen where MediaPeer looked: its root folders, the Docker path to add, and a box to type it instead, not required", () => {
      const missing = { roots: ['/tv'], tried: ['/mediapeer', '/media/mediapeer'], inShare: true };
      const { form: shown, words: said } = form({ found: [], url: 'http://sonarr:8989', key: 'abc', folder: '', missing, error: "Sonarr can't see MediaPeer's saves folder." });
      const words = said.replace(/ ([,.:])/g, '$1');
      assert.ok(
        words.includes(
          "API key In Sonarr: Settings → General → API Key Sonarr can't see MediaPeer's saves folder Sonarr only sees the folders its Docker settings give it. MediaPeer looked next to its root folders. Sonarr's root folders /tv To fix it on Unraid In the Docker tab, click Sonarr's icon, then Edit. Click Add another Path: Container Path /mediapeer, Host Path your media share followed by /mediapeer, such as /mnt/user/media/mediapeer. Click Apply. Press Test and save again. MediaPeer finds it. Or type where Sonarr sees MediaPeer's saves folder Leave it empty to let MediaPeer find it. Test and save",
        ),
        words,
      );
      assert.match(shown!, /id="r-folder" data-r="folder" value="" autocomplete="off" spellcheck="false" placeholder="\/mediapeer\/saved">/);
      assert.ok(form({ found: [], folder: '', missing: { ...missing, inShare: false } }).words.replace(/ ([,.:])/g, '$1').includes('Host Path the folder MediaPeer saves copies in.'));
    });

    test('a set-up one: its address and version, Test and save to change it, and Remove', () => {
      const { form: shown, words } = form({ which: 'radarr', url: 'http://radarr:7878' });
      assert.equal(words, 'Radarr Address Set up: Radarr 5.14.0. API key In Radarr: Settings → General → API Key Test and save Remove Cancel');
      const found = form({ which: 'radarr', url: 'http://radarr:7878' }, (_, v) => (v.arr.radarr = { ...v.arr.radarr, savesAt: '/data/mediapeer/saved' })).words;
      assert.ok(found.includes("API Key ✓ Radarr sees MediaPeer's saves folder at /data/mediapeer/saved Test and save"), found);
      assert.match(shown!, /value="http:\/\/radarr:7878"/);
      assert.match(button(shown!, 'Remove')!, /data-a="arr-remove"/);
      assert.doesNotMatch(form({ found: [] }).words, /Remove/, 'nothing to remove before it is set up');
    });

    test('HTML in an address, a version or an error shows as text', () => {
      const evil = '"><img src=x onerror=alert(1)>';
      const { html } = form({ which: 'radarr', url: evil, key: evil, folder: evil, error: evil }, (s, v) => {
        v.arr.radarr = { state: 'set-up', url: evil, version: evil };
        s.auth = { state: 'in', user: evil };
        s.accessError = evil;
      });
      assert.doesNotMatch(html, /<img src=x/);
    });
  });

  test('Get it back follows the set-up state of Radarr and Sonarr', () => {
    const view = STATES.asks!();
    view.arr = { radarr: NOT_SET_UP, sonarr: { state: 'set-up', url: 'http://sonarr:8989' } };
    const html = page(view).html;
    assert.doesNotMatch(html, /data-key="movie:tmdb:200001" data-answer="yes"/);
    assert.match(html, /data-key="episode:tvdb:400001:2:5" data-answer="yes"/);
    assert.match(text(html), /Radarr is not set up/);
  });

  test('every state is a fresh copy: changing one leaks nothing into the next', () => {
    const one = STATES.asks!();
    one.asks[0]!.title = 'changed';
    one.kept[0]!.title = 'changed';
    one.arr.radarr.state = 'not-set-up';
    const two = STATES.asks!();
    assert.equal(two.asks[0]!.title, 'Distant Tide (2008)');
    assert.equal(two.kept[0]!.title, 'Velvet Engine (2011)');
    assert.equal(two.arr.radarr.state, 'set-up');
  });
});

describe('round 5: Settings down to what matters, each fact said once', () => {
  // What a person sees: the text of the page, with a closed list showing only its picked option.
  const visible = (html: string) => text(html.replace(/<option(?![^>]*\bselected\b)[^>]*>[^<]*<\/option>/g, '')).trim();
  // Every size, share and count in some words: 500 GB, 10%, 1,168 episodes.
  const numbers = (words: string) => words.match(/\d[\d,.]*(?:\s?(?:[KMGT]B\b|%)|\s(?:movies?|episodes?|shows?|seasons?|titles?)\b)/g) ?? [];
  const twice = (words: string) => [...new Set(numbers(words).filter((n, i, all) => all.indexOf(n) !== i))];
  const WHY = ['hearted', 'watching', 'saved', 'who', 'legend', 'limit', 'floor', 'handoff', 'fill', 'tailscale'];

  // The owner's drive on 2026-12-12: 158 TB with 31.3 TB empty, copies limited to 500 GB, 10% kept empty, nothing saved yet.
  function his(limitBytes: number | null = 500e9): View {
    const view = STATES.full!();
    view.saving = withRoom({ ...view.saving, settings: { ...view.saving.settings, limitBytes, freeFloor: 0.1 }, usedBytes: 0, disk: { size: 158e12, free: 31.3e12 } });
    return view;
  }

  test('no size or count shows twice on Settings: the full state and a 158 TB drive like the owner’s, with every ? closed, each one open, or all open', () => {
    for (const [name, view] of [['full', STATES.full!()], ['158 TB, 500 GB limit', his()], ['158 TB, Unlimited', his(null)]] as const) {
      for (const open of [[], ...WHY.map((id) => [id]), WHY]) {
        const words = visible(page(view, 'settings', (s) => (s.open = new Set(open.map((id) => `why:${id}`)))).html);
        assert.ok(numbers(words).length >= 5, `${name}: the numbers are found at all: ${numbers(words).join(' | ')}`);
        assert.deepEqual(twice(words), [], `${name}, open: ${open.join(',') || 'none'}: ${words}`);
      }
    }
    const room = (view: View) => visible(/<div class="card room">[\s\S]*?Change in Settings/.exec(page(view, 'library').html)![0]);
    for (const view of [STATES.full!(), his(), his(null)]) assert.deepEqual(twice(room(view)), [], room(view));
  });

  test("the owner's drive reads in one line each: the parts, how much more, the limit, the space kept empty", () => {
    const words = visible(page(his(), 'settings').html);
    assert.ok(words.includes('Drive space Used 126.7 TB Copies 0 GB Empty 31.3 TB ? Can still save up to your limit Limit for copies ? 500 GB Keep empty ? 10% (15.8 TB) Hand kept copies to Radarr/Sonarr ?'), words);
    assert.ok(visible(page(his(null), 'settings').html).includes('Can still save 15.5 TB Limit for copies ? Unlimited Keep empty ? 10% (15.8 TB)'));
    assert.ok(visible(page(his(), 'library').html).includes('Used 126.7 TB Copies 0 GB Empty 31.3 TB Can still save 500 GB Change in Settings'), 'the library card has no limit row, so it says the number');
  });

  test('Settings: one line per setting, no page intro; who counts is a list, one person a line, and the delete rule two choices with a line each', () => {
    const words = visible(page(STATES.full!(), 'settings').html);
    assert.equal(
      words,
      [
        'Send feedback Alex online Home Alex\'s Kept Sharing Settings Settings',
        `Keep safe Hearted · until un-hearted ? Watching · until watched ? ✓ Saved by you · for good ? Whose count ? Sam Admin Riley ${CHOICE}`,
        "Setup MediaPeer walks you through the first-run steps again, then shows you around the tabs. Steps you finished show what you chose. MediaPeer changes nothing unless you press a step's own button. Walk through setup again Show me around",
        'Drive space Used 126.6 TB Copies 42.9 GB Empty 31.4 TB ? Can still save 207.1 GB Limit for copies ? 250 GB Keep empty ? 15% (23.7 TB) Hand kept copies to Radarr/Sonarr ? Radarr: set up › Sonarr: not set up › Fill gaps with Sonarr ? Save 4K copies to my box ?',
        "Where titles show Alex's movies in Movies Alex's shows in Shows Move Take titles out…",
        'Login and access Logged in as Sam Change password Log out Only over Tailscale ? Send feedback',
      ].join(' ').replace(/^/, 'MediaPeer Home Alex\'s library Kept safe Sharing Settings '),
    );
    assert.doesNotMatch(words, /Every default is the safe one/);
  });

  test('Whose count: one line per person, each with its own tick, administrators marked, one list box', () => {
    const html = page(STATES.full!(), 'settings', (s) => (s.users = [...s.users, { id: 'c3', name: 'Jordan', admin: true }])).html;
    const list = /<div class="list">([\s\S]*?)<\/div>/.exec(html)![1]!;
    const rows = [...list.matchAll(/<label class="row"><input type="checkbox" data-who="([^"]+)"( checked)?><span class="grow">([^<]+)<\/span>(<span class="mut">Admin<\/span>)?<\/label>/g)];
    assert.deepEqual(
      rows.map(([, id, on, name, admin]) => [id, name, Boolean(on), Boolean(admin)]),
      [
        ['a1', 'Sam', true, true],
        ['b2', 'Riley', false, false],
        ['c3', 'Jordan', true, true],
      ],
    );
    assert.equal(list.replace(/<label class="row">[\s\S]*?<\/label>/g, ''), '', 'nothing but the lines');
    assert.match(page(STATES.full!(), 'settings', (s) => (s.users = null as never)).html, /Whose count[\s\S]*?<p class="mut">Reading your people…<\/p>/);
  });

  test('If Alex deletes one: two large choices, each a radio with its line of words; the picked one stands out', () => {
    const options = (view: View) => [...page(view, 'settings').html.matchAll(/<label class="pickopt( on)?"><input type="radio" name="keep-mode" id="keep-(save|ask)"[^>]*><span class="grow"><b>[^<]*(?:<span class="pill acc">Recommended<\/span>)?<\/b><span class="mut">[^<]+<\/span><\/span><\/label>/g)].map(([, on, id]) => `${id}${on ? ' on' : ''}`);
    const view = STATES.full!();
    assert.deepEqual(options(view), ['save on', 'ask']);
    view.saving.settings = { ...view.saving.settings, mode: 'ask', enabled: false };
    assert.deepEqual(options(view), ['save', 'ask on']);
    view.saving.settings = { ...view.saving.settings, mode: 'save', enabled: false };
    assert.deepEqual(options(view), ['save', 'ask']);
  });

  test('the switches and the checkboxes still say and change the same settings', () => {
    const html = page(STATES.full!(), 'settings').html;
    const input = (id: string) => new RegExp(`<input[^>]*id="${id}"[^>]*>`).exec(html)![0];
    assert.match(input('set-hearted'), /type="checkbox".*data-set="protect.hearted" checked/);
    assert.match(input('set-watching'), /data-set="protect.watching" checked/);
    assert.match(input('set-handoff'), /role="switch".*data-set="save.handoff" checked/);
    assert.match(input('set-tailscale'), /role="switch".*data-set="access.tailscaleOnly"/);
    assert.match(html, /<label for="set-handoff"><b>Hand kept copies to Radarr\/Sonarr<\/b><\/label>/);
  });

  test('Home and Kept safe read the view every 15 s even when nothing is copying; sooner while something is under way', () => {
    const full = STATES.full!();
    assert.deepEqual(['home', 'kept', 'library', 'sharing', 'settings'].map((r) => pollEvery(full, r)), [15_000, 15_000, 0, 0, 0]);
    assert.equal(pollEvery(STATES.copying!(), 'settings'), 10_000);
    assert.deepEqual(['home', 'kept'].map((r) => pollEvery(STATES.copying!(), r)), [3_000, 3_000], "a copy's bar moves every 3 s");
    assert.equal(pollEvery(STATES.waiting!(), 'home'), 10_000);
    assert.equal(pollEvery(STATES.unpaired!(), 'home'), 0, 'the setup wizard has no Home to refresh');
    assert.equal(pollEvery(null, 'home'), 0);
  });
});

describe('round 6: a ? per setting, and Stream instead on Kept safe', () => {
  const RIVER = 'show:tvdb:300001';
  const ROAD = 'show:tvdb:300004';
  // Each ? and the words it opens: the round 5 More texts, split by setting.
  const WHY: Record<string, [string, RegExp]> = {
    hearted: ['Hearted', /^Kept until you un-heart it\. Then the copy goes, and the title streams from Alex again\.$/],
    watching: ['Watching', /^Kept until you finish it, or until it goes 30 days without playing\..*Stream instead on Kept safe\.$/],
    saved: ['Saved by you', /^Titles you save in Alex's library stay on your server for good/],
    who: ['Whose count', /^Only what the people ticked heart or watch is kept/],
    legend: ['Used, Copies and Empty', /^Used is everything else on your drive\..*the striped end of it is always kept empty\.$/],
    limit: ['Limit for copies', /^When copies reach it, MediaPeer stops copying/],
    floor: ['Keep empty', /Unraid calls this Minimum free space\.$/],
    handoff: ['Hand kept copies to Radarr/Sonarr', /^Copies kept for good go to Radarr or Sonarr.*count as your own files, not as copies\./],
    fill: ['Fill gaps with Sonarr', /^When a show someone hearts or is watching is missing an episode that no server has.*MediaPeer asks Sonarr to find it\. Off: Kept safe offers Fill with Sonarr on each missing episode\.$/],
    uhd: ['Save 4K copies to my box', /^4K always streams\. Off: MediaPeer saves a friend's 1080p copy instead, and when nobody has one, asks your Radarr or Sonarr for 1080p of a title you're watching\. On: it saves 4K copies too/],
    tailscale: ['Only over Tailscale', /^Off: anyone on your home network can reach the login\. On: the page opens only from a Tailscale address/],
  };
  const buttons = (html: string) => [...html.matchAll(/<button [^>]*class="qm"[^>]*>/g)].map((m) => m[0]);
  const attr = (tag: string, name: string) => new RegExp(`${name}="([^"]*)"`).exec(tag)?.[1];
  const shown = (html: string, id: string) => {
    const p = new RegExp(`<p class="why mut" id="why-${id}-text"( hidden)?>([^<]*)</p>`).exec(html)!;
    return p[1] ? null : text(p[2]!).trim();
  };

  test('Settings: each listed setting has its own ?, a real button that says what it is about, and no card has a More', () => {
    const html = page(STATES.full!(), 'settings').html;
    const found = buttons(html);
    assert.deepEqual(
      found.map((b) => attr(b, 'aria-label')?.replace(/&#39;/g, "'")),
      Object.values(WHY).map(([name]) => `About ${name}`),
    );
    for (const b of found) {
      assert.match(b, /^<button type="button" /);
      assert.equal(attr(b, 'aria-expanded'), 'false');
      const panel = attr(b, 'aria-controls')!;
      assert.match(html, new RegExp(`<p [^>]*id="${panel}" hidden>`), `${panel} is in the page, hidden`);
    }
    assert.doesNotMatch(html, /more-btn|more:|>More<|>Less</);
    assert.doesNotMatch(text(html), /\bMore\b/);
  });

  test('a ? opens only its own words, inline under its own row, and a second tap closes them', () => {
    for (const [id, [, words]] of Object.entries(WHY)) {
      const html = page(STATES.full!(), 'settings', (s) => s.open.add(`why:${id}`)).html;
      assert.equal(attr(buttons(html).find((b) => b.includes(`id="why-${id}"`))!, 'aria-expanded'), 'true', id);
      assert.match(shown(html, id) ?? '', words, `${id} opens`);
      for (const other of Object.keys(WHY).filter((x) => x !== id)) assert.equal(shown(html, other), null, `${other} stays closed when ${id} opens`);
      const between = html.slice(html.indexOf(`id="why-${id}"`), html.indexOf(`id="why-${id}-text"`));
      assert.doesNotMatch(between, /class="row|<h2>/, `${id}: its words come before the next row`);
      assert.match(html.slice(html.indexOf(`id="why-${id}"`)), /^[^>]*data-a="fold" data-key="why:[a-z]+"/, `${id}: a tap toggles it`);
    }
  });

  test("Kept safe's choice says what each option does on the option itself, with no ?", () => {
    const html = page(STATES.asks!(), 'kept').html;
    assert.deepEqual(buttons(html), []);
    assert.ok(text(html).includes(CHOICE), text(html));
  });

  test('Kept safe: Stream instead on copies MediaPeer may remove; a line instead on hearted and on handed-over ones', () => {
    const html = page(STATES.full!(), 'kept').html;
    const words = text(html);
    assert.ok(words.includes('Golden Orchard (2004) Kept for good Yours to keep · Saved, 3.3 GB, on Dec 11 ✓ Saved Stream instead'), words);
    assert.ok(words.includes('Paper Lantern (1999) Kept for good Yours to keep · Saved and handed to Radarr on Dec 9 ✓ Saved Radarr manages this one.'), words);
    assert.ok(words.includes('Velvet Engine (2011) While hearted Removed when you un-heart it · Not copied Un-heart it to let it go.'), words);
    assert.match(words, /Burning River \(2006\) Until watched All 24 episodes saved .* See episodes › Stream instead/);
    assert.match(words, /Burning Road \(2013\) While hearted All 12 episodes saved .* See episodes › Un-heart it to let it go\./);
    assert.deepEqual(
      [...html.matchAll(/<button[^>]*data-a="release" data-key="([^"]+)"[^>]*>/g)].map((m) => m[1]),
      [RIVER, 'movie:tmdb:100003'],
      'one button for the show, one for the movie',
    );
    const fold = new RegExp(`<button type="button" class="row kept" data-a="fold" data-key="${RIVER}"[\\s\\S]*?</button>`).exec(html)![0];
    assert.doesNotMatch(fold.slice(1), /<button/, 'the show button sits beside the fold button, not inside it');
    assert.match(html.slice(html.indexOf(fold) + fold.length), new RegExp(`^<button[^>]*data-a="release" data-key="${RIVER}"`));
    assert.doesNotMatch(text(page(STATES.full!()).html), /Stream instead|let it go|manages this one/, 'Home has none of it');
  });

  test('no button where there is no copy to remove, or the server says no', () => {
    const view = STATES.full!();
    view.kept = [
      { ...keptMovie('movie:tmdb:1', 'Not Copied (2001)', ['watching'], { state: 'none' }), release: 'yes' },
      { ...keptMovie('movie:tmdb:3', 'Still Copying (2003)', ['watching'], { state: 'copying', bytes: 1e9, total: 4e9 }), release: 'yes' },
      { ...keptMovie('movie:tmdb:2', 'Sonarr Show (2002)', [], { state: 'saved', bytes: 1e9, savedAt: '2026-12-01T00:00:00Z' }), release: 'managed', itemKey: 'episode:tvdb:9:1:1' },
    ];
    const html = page(view, 'kept').html;
    assert.doesNotMatch(html, /data-a="release"/);
    assert.equal(releaseTarget(view, 'movie:tmdb:1'), null);
    assert.equal(releaseTarget(view, 'movie:tmdb:3'), null);
    assert.match(text(page(STATES['copying-movie']!(), 'kept').html), /The Iron Harbor \(1987\) Until watched .* Copying: 43%, 2\.1 GB of 4\.8 GB · 11\.4 MB\/s · 4 min left Copying (?!Stream instead)/);
    const { s } = page(STATES.copying!(), 'kept', (x) => (x.releasing = RIVER));
    assert.match(text(releaseDialog(s)), / 16 episodes of Burning River \(2006\) stream from Alex again\./, 'a show still copying: only its finished episodes go');
  });

  test('a busy page greys Stream instead', () => {
    assert.match(/<button[^>]*data-a="release" data-key="movie:tmdb:100003"[^>]*>/.exec(page(STATES.full!(), 'kept', (s) => (s.busy = 'set:x')).html)![0], /disabled/);
  });

  test('the question: a movie asks about its copy, a show about the episodes that can go, and a refusal shows in plain words', () => {
    const ask = (key: string, change: (s: PageState) => void = () => {}) => {
      const { s } = page(STATES.full!(), 'kept', (x) => {
        x.releasing = key;
        change(x);
      });
      return text(releaseDialog(s)).trim();
    };
    assert.equal(ask('movie:tmdb:100003'), 'Remove the copy on your server? ✕ Golden Orchard (2004) streams from Alex again. Remove copy Cancel');
    assert.equal(ask(RIVER), 'Remove the copies on your server? ✕ 24 episodes of Burning River (2006) stream from Alex again. Remove copies Cancel');
    assert.equal(ask('movie:tmdb:100003', (s) => (s.releaseError = 'Alex no longer has it, so the copy stays.')), 'Remove the copy on your server? ✕ Golden Orchard (2004) streams from Alex again. Alex no longer has it, so the copy stays. Remove copy Cancel');
    assert.match(ask('movie:tmdb:100003', (s) => (s.busy = 'release:movie:tmdb:100003')), /Removing…/);
    assert.equal(ask(ROAD), '', 'hearted: nothing to ask');
    assert.equal(ask('movie:tmdb:100011'), '', 'handed over: nothing to ask');

    const view = STATES.full!();
    view.kept = view.kept.map((r) => (r.showKey === RIVER && r.season === 3 ? { ...r, release: 'hearted' as const } : r));
    assert.deepEqual(releaseTarget(view, RIVER)!.keys, [...Array.from({ length: 6 }, (_, i) => `episode:tvdb:300001:1:${i + 1}`), ...Array.from({ length: 8 }, (_, i) => `episode:tvdb:300001:2:${i + 1}`)], 'only the episodes that can go, by their own keys');
  });

  test('HTML in a title or the error shows as text in the question', () => {
    const evil = '<img src=x onerror=alert(1)>';
    const view = STATES.full!();
    view.kept = [{ ...keptMovie('movie:tmdb:1', evil, [], { state: 'saved', bytes: 1e9, savedAt: '2026-12-01T00:00:00Z' }), release: 'yes' }];
    const { s, html } = page(view, 'kept', (x) => {
      x.releasing = 'movie:tmdb:1';
      x.releaseError = evil;
    });
    assert.doesNotMatch(html + releaseDialog(s), /<img src=x/);
  });
});

describe('Send feedback (docs/feedback.md)', () => {
  const REPO = 'scottie8392/mediapeer-app';
  const DETAILS = detailsFor(STATES.asks!());
  const draft = (change: Partial<Feedback> = {}): Feedback => ({ ...blankFeedback(), repo: REPO, details: DETAILS, ...change }) as Feedback;
  const dialog = (fb: Feedback) => feedbackDialog(page(STATES.full!(), 'home', (s) => (s.feedback = fb)).s);
  const query = (url: string) => new URL(url).searchParams;
  const href = (html: string) => {
    const a = /<a [^>]*id="fb-open"[^>]*>/.exec(html)?.[0];
    return a ? /href="([^"]*)"/.exec(a)![1]!.replace(/&#(\d+);/g, (_, c) => String.fromCharCode(Number(c))) : null;
  };

  test('the link sits in the sidebar above the friend pill on every screen, at the end of each screen on a phone, and in the setup wizard', () => {
    for (const route of SCREENS) {
      const { s, html } = page(STATES.full!(), route);
      const side = renderSide(s);
      assert.ok(side.indexOf('data-a="feedback"') < side.indexOf('Alex online'), `${route}: above the pill`);
      assert.match(renderMain(s), /<p class="fb-phone"><button type="button" class="fbl" data-a="feedback">Send feedback<\/button><\/p>$/, route);
      assert.equal(html.match(/data-a="feedback"/g)!.length, 2, route);
    }
    for (const state of ['needs-server', 'unpaired', 'paired']) {
      const { s } = page(STATES[state]!());
      assert.match(renderSide(s), /data-a="feedback"/, `${state}: sidebar`);
      assert.match(text(renderMain(s)), /Stuck, or something not working\? Send feedback/, `${state}: under the wizard`);
    }
    const out = page(STATES.full!(), 'home', (s) => (s.auth = { state: 'login' }));
    assert.doesNotMatch(out.html, /data-a="feedback"/, 'not on the login screen: the details need a login');
  });

  test("the dialog: Something's wrong by default, details checked and shown exactly as they will be sent", () => {
    const html = dialog(draft());
    assert.match(html, /<input type="radio" name="fb-kind" id="fb-kind-bug" data-fb-kind="bug" checked>Something&#39;s wrong/);
    assert.match(html, /id="fb-kind-idea" data-fb-kind="idea">An idea/);
    assert.match(html, /<label class="lab" for="fb-text">What happened\?<\/label>/);
    assert.match(html, /id="fb-include" data-fb-include checked>Include details to help fix it/);
    const box = /<pre class="fb-details"[^>]*>([\s\S]*?)<\/pre>/.exec(html)![1]!.replace(/&#(\d+);/g, (_, c) => String.fromCharCode(Number(c)));
    assert.equal(box, DETAILS);
    assert.match(text(html), /Opens GitHub in a new tab with this filled in\. You check it and press Submit there\. You'll need a free GitHub account\. Copy instead/);
    assert.match(html, /id="fb-cancel" value="cancel">Cancel/);
  });

  test('An idea has no details to include; unchecked, the box goes; before the answer it says so; a failed read says why', () => {
    const idea = dialog(draft({ kind: 'idea', include: true }));
    assert.doesNotMatch(idea, /fb-include|fb-details/);
    assert.match(idea, /What would you like\?/);
    assert.doesNotMatch(dialog(draft({ include: false })), /fb-details/);
    assert.match(dialog(draft({ details: null, repo: null })), /<pre[^>]*>Reading the details…<\/pre>/);
    assert.match(dialog(draft({ details: null, detailsError: "Can't reach MediaPeer." })), /Couldn&#39;t read the details: Can&#39;t reach MediaPeer\./);
  });

  test('Open on GitHub waits for 10 characters, then links to a new issue in a new tab that sends no referrer', () => {
    const short = dialog(draft({ text: '  123456789  ' }));
    assert.match(short, /<button type="button" class="btn pri" id="fb-open" disabled>Open on GitHub/);
    assert.match(short, /Write at least 10 characters\./);
    assert.match(short, /id="fb-copy" data-a="fb-copy" disabled>Copy instead/);
    const ready = dialog(draft({ text: '1234567890' }));
    const a = /<a [^>]*id="fb-open"[^>]*>/.exec(ready)![0];
    for (const attr of ['target="_blank"', 'rel="noopener noreferrer"', 'referrerpolicy="no-referrer"']) assert.ok(a.includes(attr), attr);
    assert.ok(href(ready)!.startsWith(`https://github.com/${REPO}/issues/new?`));
    assert.doesNotMatch(ready, /Write at least/);
  });

  test("the URL: the repository's bug or idea form, the kind and the first 60 characters as the title, the words and the details in the form's fields", () => {
    const words = 'When I press Save on a show nothing happens.\nThe button greys out for a second, then comes back. Tried twice.';
    const fields = (url: string) => Object.fromEntries(query(url));
    assert.deepEqual(fields(feedbackIssue(draft({ text: words })).url!), {
      template: 'bug_report.yml',
      title: 'Bug: When I press Save on a show nothing happens. The button…',
      'what-happened': words,
      details: DETAILS,
    });
    assert.deepEqual(fields(feedbackIssue(draft({ text: words, include: false })).url!), { template: 'bug_report.yml', title: 'Bug: When I press Save on a show nothing happens. The button…', 'what-happened': words }, 'unchecked: the words only');
    assert.deepEqual(fields(feedbackIssue(draft({ kind: 'idea', text: 'Show the size of a season' })).url!), { template: 'feature_request.yml', title: 'Idea: Show the size of a season', idea: 'Show the size of a season' }, 'an idea never carries the details');
    assert.equal(feedbackIssue(draft({ text: words, repo: null })).url, null, 'no link before the repo is known');
  });

  test("the forms the link fills have those fields, put the details in a code block, and label the issue: GitHub refuses labels= from people who can't label", async () => {
    const form = (name: string) => readFile(new URL(`../../.github/ISSUE_TEMPLATE/${name}`, import.meta.url), 'utf8');
    const ids = (yml: string) => [...yml.matchAll(/^\s+id: (\S+)$/gm)].map((m) => m[1]);
    const bug = await form(FEEDBACK_KINDS.bug.form);
    assert.ok(ids(bug).includes(FEEDBACK_KINDS.bug.field) && ids(bug).includes('details'), String(ids(bug)));
    assert.match(bug, /^\s+id: details\n(?:\s+.*\n)*?\s+render: text$/m, 'the form fences the details, so the link sends them bare');
    assert.match(bug, /^labels: \[bug\]$/m);
    const idea = await form(FEEDBACK_KINDS.idea.form);
    assert.ok(ids(idea).includes(FEEDBACK_KINDS.idea.field), String(ids(idea)));
    assert.match(idea, /^labels: \[enhancement\]$/m);
  });

  test('too long for one link: the details are cut first, then the words; the page says so, and Copy instead keeps everything', () => {
    const many = `${DETAILS}\n${Array.from({ length: 300 }, (_, i) => `- problem ${i}: something went wrong again`).join('\n')}`;
    const cut = feedbackIssue(draft({ text: 'Copies stop at the second episode.', details: many }));
    assert.equal(cut.cut, 'details');
    assert.ok(cut.url!.length <= URL_LIMIT, String(cut.url!.length));
    assert.equal(query(cut.url!).get('what-happened'), 'Copies stop at the second episode.');
    const details = query(cut.url!).get('details')!;
    assert.ok(details.startsWith(`${DETAILS.split('\n')[0]}\n`));
    assert.match(details, /\n\(the rest was cut to fit the link\)$/);
    assert.ok(cut.body.endsWith('something went wrong again\n```'), 'Copy instead has all of it');
    assert.match(text(dialog(draft({ text: 'Copies stop at the second episode.', details: many }))), /Too long for one link, so some details were left out\. Copy instead keeps all of it\./);

    const long = 'é'.repeat(5000);
    const words = feedbackIssue(draft({ text: long }));
    assert.equal(words.cut, 'text');
    assert.ok(words.url!.length <= URL_LIMIT && words.url!.length > URL_LIMIT - 20, String(words.url!.length));
    assert.match(query(words.url!).get('what-happened')!, /^é+…$/, 'the words end in …');
    assert.equal(query(words.url!).get('details'), null, 'the details are gone');
    assert.equal(words.body, `${long}\n\n**Details from MediaPeer**\n\n\`\`\`\n${DETAILS}\n\`\`\``);
    assert.match(text(dialog(draft({ text: long }))), /so the details were left out and your words were cut short/);
    assert.equal(feedbackIssue(draft({ text: 'short enough to fit' })).cut, null);
  });

  test('HTML in the words, the details or an error shows as text, and the link stays one attribute', () => {
    const html = dialog(draft({ text: '<img src=x onerror=alert(1)> "quoted" & more', details: '<script>alert(1)</script>' }));
    assert.doesNotMatch(html, /<img|<script/);
    assert.match(html, /&#60;img src=x onerror=alert\(1\)&#62; &#34;quoted&#34; &#38; more<\/textarea>/);
    assert.match(html, /&#60;script&#62;alert\(1\)&#60;\/script&#62;<\/pre>/);
    assert.equal(query(href(html)!).get('what-happened'), '<img src=x onerror=alert(1)> "quoted" & more');
    assert.doesNotMatch(dialog(draft({ details: null, detailsError: '<b>x</b>' })), /<b>x/);
  });
});

describe('setup: a user already named mediapeer is used only with a yes', () => {
  const USER = { id: 'abc123', name: 'mediapeer', hidden: false, disabled: false, lastUsed: '2026-12-10T12:00:00.000Z' };
  const confirm = (user: object | null, change: (s: PageState) => void = () => {}) =>
    page(STATES['needs-server']!(), 'home', (s) => {
      Object.assign(s.wiz, { step: 2, setupLibraries: LIBRARIES, share: [LIBRARIES[0]!.id], adopt: user });
      change(s);
    }).html;
  const words = (html: string) => text(html).replace(/ ([,.?])/g, '$1').trim();

  test('the step says who is there, what using it does, and offers Use this user or Back, in place of the library list', () => {
    const html = confirm(USER);
    assert.ok(
      words(html).includes(
        'Use the mediapeer user you already have? Your Emby already has a user called mediapeer. MediaPeer can use it instead of making another one. ' +
          'mediapeer on your Emby Sign-in screen Shown Last used Dec 10 ' +
          'If you use it, MediaPeer takes it over It hides the user, gives it the libraries MediaPeer needs, and sets a new password. Anyone or anything that signs in with the old password stops working. ' +
          'To keep that user as it is, rename it in Emby, then go back and press Continue. Use this user Back',
      ),
      words(html),
    );
    assert.match(html, /<button class="btn pri" data-a="adopt">Use this user<\/button><button type="button" class="btn" data-a="adopt-back">Back<\/button>/);
    assert.doesNotMatch(html, /data-wshare|data-a="link"/, 'the library list waits behind Back');
    assert.match(confirm(null), /data-wshare=.*data-a="link"/s, 'without a user to confirm, the library list');
  });

  test('a hidden, turned-off user never used says so; one last used in another year shows the year', () => {
    assert.match(words(confirm({ ...USER, hidden: true, disabled: true, lastUsed: undefined })), /Sign-in screen Hidden Last used Never Turned off Yes, in Emby If you use it/);
    assert.match(words(confirm({ ...USER, lastUsed: '2025-03-03T12:00:00.000Z' })), /Last used Mar 3, 2025 If you use it/);
    assert.doesNotMatch(words(confirm(USER)), /Turned off/);
  });

  test('busy: the buttons grey and the yes says it is working; a name with HTML in it shows as text', () => {
    const busy = confirm(USER, (s) => (s.busy = 'adopt'));
    assert.match(busy, /<button class="btn pri" data-a="adopt" disabled>Setting up…<\/button>/);
    const odd = confirm({ ...USER, name: '<img src=x onerror=alert(1)>' });
    assert.doesNotMatch(odd, /<img src=x/);
    assert.match(odd, /&#60;img src=x onerror=alert\(1\)&#62;/);
  });
});

describe('MediaPeer with its own Tailscale machine', () => {
  const ts = (state: View['tailscale'], view = STATES['ts-sign-in']!()) => ({ ...view, tailscale: state });
  const join = (s: PageState) => Object.assign(s.wiz, { role: 'join' });
  // The words as read: a link or a bold word does not put a space before the comma or full stop after it.
  const words = (view: View, route = 'home', change?: (s: PageState) => void) => text(page(view, route, change).html).replace(/ ([,.])/g, '$1');

  test("setup with MediaPeer's own Tailscale: the group's first choice, and no Tailscale sign-in (an invite carries the key)", () => {
    for (const state of ['ts-sign-in', 'ts-unpaired']) {
      const shown = words(STATES[state]!());
      assert.match(shown, /Setup Join your friends .* Join a group I have an invite code from a friend\. ○ Start a new group/, state);
      assert.doesNotMatch(shown, /Sign in with Tailscale|make-code/, state);
    }
  });

  // Both ways, before the code: a machine shared in Tailscale answers but never calls out.
  const BOTH = /First, in Tailscale In Machines in Tailscale ↗, on mediapeer-home pick ⋯ → Share → Copy invite link\. Text it to your friend\. Accept your friend's invite link when it comes\. Both of you do both\. Until each of you has accepted the other's, MediaPeer can't connect\. Changed Tailscale's access rules\? ›/;

  // Outside a group, Connect another friend on Sharing is the code connecting of beta 8.
  const connect = (role: (s: PageState) => void) => (s: PageState) => {
    s.open.add('connect');
    role(s);
  };

  test('connecting by code: share both ways first, whichever of you makes the code, then paste it', () => {
    const first = (s: PageState) => Object.assign(s.wiz, { role: 'first' });
    for (const role of [join, first, () => {}]) assert.match(words(STATES['ts-full']!(), 'sharing', connect(role)), new RegExp(`${BOTH.source.replace(/your friend/g, 'your new friend')} (● |○ )My friend sent me a code`));
    assert.ok(page(STATES['ts-full']!(), 'sharing', connect(join)).html.includes(`<a href="${MACHINES}" target="_blank" rel="noopener">`));
    assert.doesNotMatch(page(STATES.unpaired!(), 'home', join).html, /tsteps|Tailscale/, 'no Tailscale words without its own machine');
  });

  test('Connect shows the link check step by step, and the step that failed stays with what to do', () => {
    const connecting = (result: FriendLink | null) => (s: PageState) => {
      connect(join)(s);
      s.links = { code: { checking: result === null, result } };
      if (result === null) s.busy = 'redeem';
    };
    assert.match(words(STATES['ts-full']!(), 'sharing', connecting(null)), /Your friend's code … Finding your friend's machine in Tailscale… … Reaching it… … Asking your friend's MediaPeer… Connecting…/);
    const notShared = words(STATES['ts-full']!(), 'sharing', connecting({ state: 'not-shared', acceptedYours: true }));
    assert.match(notShared, /Your friend's code ! Your friend hasn't shared their MediaPeer with you yet Your friend shares it in Machines in Tailscale ↗ ?: on their MediaPeer machine, ⋯ → Share → Copy invite link, and texts you the link\. Open it and accept it\. Your friend did accept yours\. Try again/);
    assert.match(words(STATES['ts-full']!(), 'sharing', connecting({ state: 'offline', machine: 'mediapeer-alex', expired: false })), /✓ mediapeer-alex is shared with you ! mediapeer-alex is offline in Tailscale Your friend checks that their server and MediaPeer are on\. Try again/);
  });

  test('Connect answers at once: while the pair job reaches the friend, the steps, the try and its seconds, and no button', () => {
    const reaching = (s: PageState) => {
      connect(join)(s);
      s.view.jobs = { pair: { id: 9, kind: 'pair', state: 'running', startedAt: new Date(NOW - 3_000).toISOString(), elapsedMs: 3_000, progress: { step: 'reaching', done: 1 } } } as View['jobs'];
    };
    const w = words(STATES['ts-full']!(), 'sharing', reaching);
    assert.match(w, /Your friend's code … Finding your friend's machine in Tailscale… … Reaching it… … Asking your friend's MediaPeer… Reaching your friend's MediaPeer through Tailscale · try 2… 3 s/);
    assert.doesNotMatch(w, /Connect Connecting|Try again/);
  });

  test('a code is out: Home says to share both ways in Tailscale, and Health says signed in', () => {
    const home = words(STATES['ts-waiting']!());
    assert.match(home, BOTH);
    assert.match(home, /Your friend Hasn't joined yet Tailscale Signed in/);
    assert.doesNotMatch(words(STATES.waiting!()), /Tailscale/);
  });

  test('Sharing: the machine, the two shares, key expiry while it is on, and sign out asks first', () => {
    const card = (view: View, change?: (s: PageState) => void) => /Tailscale (Signed in|Signed out|Starting|Not running).*?(?=On your)/.exec(words(view, 'sharing', change))?.[0].trim();
    assert.equal(
      card(STATES['ts-full']!()),
      "Tailscale Signed in This MediaPeer mediapeer-home 100.64.0.7 So you and Alex reach each other ? In Machines in Tailscale ↗, on mediapeer-home pick ⋯ → Share → Copy invite link. Text it to Alex. Open the invite link Alex texts you, and accept it. On mediapeer-home pick ⋯ → Disable key expiry. ? Changed Tailscale's access rules? › Sign out of Tailscale",
    );
    assert.match(words(STATES['ts-full']!(), 'sharing', (s) => s.open.add('why:tsexpiry')), /Otherwise Tailscale signs MediaPeer out on Jun 10, 2027, and Alex can't reach you until you sign in again here\./);
    assert.match(words(STATES['ts-full']!(), 'sharing', (s) => s.open.add('why:tsboth')), /A machine shared in Tailscale answers but never calls out, so each of you shares with the other\. Alex reaches this MediaPeer only, nothing else of yours\./);
    assert.doesNotMatch(card(ts({ ...TS_RUNNING, keyExpiry: undefined }, STATES['ts-full']!()))!, /key expiry/, 'nothing to do once key expiry is off');
    assert.match(card(STATES['ts-full']!(), (s) => s.open.add('ts-signout'))!, /Sign MediaPeer out of Tailscale\? Alex can't reach you until you sign in again\. Cancel Sign out$/);
    assert.equal(card(ts({ state: 'needs-login' }, STATES['ts-full']!())), "Tailscale Signed out Alex can't reach you until MediaPeer is signed in. Sign in with Tailscale");
    assert.equal(card(STATES.full!()), undefined, 'no card without its own machine');
  });

  // The grant as the page shows it and as Copy rule copies it: the page's escaping undone.
  const unesc = (html: string) => html.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
  const shown = (html: string) => unesc(/<pre class="rule">([^<]*)<\/pre>/.exec(html)?.[1] ?? '');
  const copied = (html: string) => unesc(/<button [^>]*data-a="copy" data-text="([^"]*)"[^>]*>Copy rule<\/button>/.exec(html)?.[1] ?? '');
  const rules = (s: PageState) => s.open.add('ts-rules');

  test("Changed Tailscale's access rules? is folded wherever the share steps are; open, it gives the grant for this machine to copy, and where to paste it", () => {
    const where: [string, View, string, (s: PageState) => void][] = [
      ['connecting by code', STATES['ts-full']!(), 'sharing', connect(join)],
      ['a code is out', STATES['ts-waiting']!(), 'home', () => {}],
      ['Sharing', STATES['ts-full']!(), 'sharing', () => {}],
    ];
    for (const [name, view, route, change] of where) {
      const folded = page(view, route, change).html;
      assert.match(folded, /<button type="button" class="foldbtn" data-a="fold" data-key="ts-rules" aria-expanded="false">/, name);
      assert.match(text(folded), /Changed Tailscale's access rules\?/, name);
      assert.doesNotMatch(folded, /autogroup|grants/, `${name}: folded at first`);

      const html = page(view, route, (s) => (change(s), rules(s))).html;
      assert.match(html, /data-key="ts-rules" aria-expanded="true"/, name);
      assert.deepEqual(JSON.parse(shown(html)), { src: ['autogroup:shared'], dst: ['100.64.0.7'], ip: ['tcp:8788'] }, `${name}: valid JSON, only this machine and port`);
      assert.equal(copied(html), shown(html), `${name}: Copy rule copies what shows`);
      assert.ok(html.includes(`<a class="btn slim" href="${ACCESS_CONTROLS}" target="_blank" rel="noopener">Access controls in Tailscale ↗</a>`), name);
      const friend = view.friends.length ? 'Alex' : 'your friend';
      assert.match(
        unesc(words(view, route, (s) => (change(s), rules(s)))),
        new RegExp(`Changed Tailscale's access rules\\? › A share lets ${friend} in only if your access rules allow it\\. This rule lets the people you share this MediaPeer with reach it, and nothing else: \\{"src": \\["autogroup:shared"\\], "dst": \\["100\\.64\\.0\\.7"\\], "ip": \\["tcp:8788"\\]\\} Copy rule Access controls in Tailscale ↗ There, paste it at the start of the "grants" list, put a comma after it, and press Save\\.`),
        name,
      );
    }
  });

  test("the grant is built from this machine's own address and MediaPeer's port", () => {
    const html = page(ts({ ...TS_RUNNING, address: '100.101.102.103', port: 9000 }, STATES['ts-full']!()), 'sharing', rules).html;
    assert.deepEqual(JSON.parse(shown(html)), { src: ['autogroup:shared'], dst: ['100.101.102.103'], ip: ['tcp:9000'] });
    assert.equal(copied(html), shown(html));
  });

  test('no access rules item until the machine has its address, nor without its own machine', () => {
    for (const state of [{ state: 'starting' }, { state: 'needs-login' }, { state: 'needs-login', loginUrl: TS_LINK }, { state: 'error', error: 'x' }] as View['tailscale'][]) {
      for (const [view, route] of [[ts(state, STATES['ts-full']!()), 'sharing'], [ts(state, STATES['ts-waiting']!()), 'home'], [ts(state, STATES['ts-unpaired']!()), 'home']] as const) {
        const html = page(view, route, (s) => (join(s), rules(s))).html;
        assert.doesNotMatch(html, /access rules|autogroup/, `${state.state} on ${route}`);
      }
    }
    for (const [view, route] of [[STATES.full!(), 'sharing'], [STATES.waiting!(), 'home'], [STATES.unpaired!(), 'home']] as const) {
      assert.doesNotMatch(page(view, route, (s) => (join(s), rules(s))).html, /access rules|autogroup/);
    }
  });

  test("a friend who did not answer through Tailscale: Home says what to check, the friend's access rules too", () => {
    const help = "Has Alex shared their MediaPeer with you in Tailscale, and did you accept? If Alex changed Tailscale's access rules, they add the rule their MediaPeer page shows under \"Changed Tailscale's access rules?\". Each of you checks your own.";
    assert.ok(words(STATES['ts-offline']!()).includes(`Alex's MediaPeer: answered HTTP 502 ${help} Sync now`), 'Home: under the problem, in Health');
    const ownTrouble = { ...STATES['ts-full']!(), lastSync: { at: '2026-12-11T17:58:00Z', ok: false, problems: ['Emby did not answer.'] } };
    assert.doesNotMatch(words(ownTrouble), /access rules/, 'not while the friend answers, whatever else went wrong');
    assert.doesNotMatch(words(STATES.asks!()), /access rules/, 'not without its own machine');
    assert.doesNotMatch(words(ts({ state: 'needs-login' }, STATES['ts-offline']!())), /access rules/, 'not while this machine is signed out: Health says so');
  });

  test('a code nobody answers through Tailscale: the message names the item the friend opens on their page', () => {
    const item = /<span class="fold">([^<]*) <i/.exec(page(STATES['ts-full']!(), 'sharing').html)![1]!.replace(/&#39;/g, "'");
    assert.equal(item, "Changed Tailscale's access rules?");
    assert.ok(linkProblem({ state: 'not-answering', machine: 'mediapeer-sam' }).endsWith(`If your friend changed Tailscale's access rules, they add the rule their MediaPeer page shows under "${item}".`));
  });

  test('Home after setup: a Tailscale row in Health, pointing to Sharing once signed out', () => {
    assert.match(words(STATES['ts-full']!()), /Drive space Can still save [^ ]+ [A-Z]B Tailscale Signed in/);
    const out = page(ts({ state: 'needs-login' }, STATES['ts-full']!())).html;
    assert.match(text(out), /Tailscale Sign in on Sharing Signed out/);
    assert.match(out, /<a href="#sharing">Sign in on Sharing<\/a>/);
    assert.doesNotMatch(words(STATES.full!()), /Tailscale/);
  });

  test('Settings: no Only over Tailscale switch, since MediaPeer\'s own machine never opens this page', () => {
    const html = page(STATES['ts-full']!(), 'settings').html;
    assert.doesNotMatch(html, /set-tailscale|Only over Tailscale/);
    assert.match(page(STATES.full!(), 'settings').html, /id="set-tailscale"/);
  });

  test('a machine name, address or error with HTML in it shows as text', () => {
    const bad = '<img src=x onerror=alert(1)>';
    for (const [view, route] of [
      [ts({ ...TS_RUNNING, name: bad, address: bad }, STATES['ts-full']!()), 'sharing'],
      [ts({ state: 'error', error: bad }), 'home'],
      [ts({ state: 'needs-login', loginUrl: `https://x/"${bad}` }), 'home'],
    ] as const) {
      assert.doesNotMatch(page(view, route, (s) => (join(s), rules(s))).html, /<img src=x/);
    }
  });
});

describe('setup: the connection check is a light check of the link, in seconds; the first sync reads the library meanwhile', () => {
  const words = (view: View, change?: (s: PageState) => void) => text(page(view, 'home', change).html).replace(/ ([,.:])/g, '$1');
  const checked = (result: FriendLink | null, checking = false) => (s: PageState) => void (s.links = { [ALEX.id]: { checking, result } });
  const between = (view: View, change?: (s: PageState) => void) => /Between you and Alex (.*?) Continue/.exec(words(view, change))?.[1];
  const buttons = (view: View, change?: (s: PageState) => void) => /<div class="btns">(<button class="btn pri" data-a="next"[^]*?)<\/div>$/.exec(page(view, 'home', change).html.trim().replace(/<\/div><p class="mut fb-wiz">.*$/, ''))?.[1];
  const up = { state: 'ok', machine: 'mediapeer-alex' } as const;

  test('while it checks: each step it is on, Continue waits, and Check again shows it is checking', () => {
    assert.equal(between(STATES['ts-checking']!(), checked(null, true)), "… Finding Alex's machine in Tailscale… … Reaching it… … Asking Alex's MediaPeer…");
    assert.equal(between(STATES.checking!(), checked(null, true)), "… Asking Alex's MediaPeer…", 'without its own Tailscale, only MediaPeer is asked');
    assert.equal(between(STATES['ts-checking']!()), "… Finding Alex's machine in Tailscale… … Reaching it… … Asking Alex's MediaPeer…", 'before the first check too');
    assert.equal(buttons(STATES['ts-checking']!(), checked(null, true)), '<button class="btn pri" data-a="next" disabled>Continue</button><button class="btn" data-a="link-check" data-friend="a1e0a1e0" disabled>Checking…</button>');
  });

  test('the link is up: Continue at once, while the library is still being read', () => {
    assert.equal(between(STATES['ts-checking']!(), checked(up)), "✓ mediapeer-alex is shared with you ✓ Reached mediapeer-alex in Tailscale ✓ Alex's MediaPeer answered … Reading Alex's library… You can go on meanwhile.");
    assert.equal(between(STATES.checking!(), checked({ state: 'ok' })), "✓ Alex's MediaPeer answered … Reading Alex's library… You can go on meanwhile.");
    assert.equal(buttons(STATES['ts-checking']!(), checked(up)), '<button class="btn pri" data-a="next">Continue</button><button class="btn" data-a="link-check" data-friend="a1e0a1e0">Check again</button>');
    assert.equal(needsPoll(STATES['ts-checking']!()), true, 'the page reads the view until the counts are in');
    assert.equal(needsPoll(STATES['ts-unreached']!()), true, 'also after a sync that did not reach the friend');
  });

  test('once the first sync has read the library, the counts show, and Continue needs no check', () => {
    assert.equal(between(STATES.paired!()), "✓ Alex's MediaPeer answered ✓ Alex shares 1,008 movies and 273 shows you don't have (20,995 episodes)");
    assert.match(buttons(STATES.paired!())!, /^<button class="btn pri" data-a="next">Continue<\/button>/);
  });

  test('the link is down: the step it stopped at, why, and what to do; Continue waits and Check again is there', () => {
    const cases: [FriendLink, string][] = [
      [{ state: 'not-shared', acceptedYours: false }, "! Alex hasn't shared their MediaPeer with you yet Alex shares it in Machines in Tailscale ↗: on their MediaPeer machine, ⋯ → Share → Copy invite link, and texts you the link. Open it and accept it."],
      [{ state: 'not-shared', acceptedYours: true }, "! Alex hasn't shared their MediaPeer with you yet Alex shares it in Machines in Tailscale ↗: on their MediaPeer machine, ⋯ → Share → Copy invite link, and texts you the link. Open it and accept it. Alex did accept yours."],
      [{ state: 'offline', machine: 'mediapeer-alex', expired: false, lastSeen: '2026-12-10T21:00:00Z' }, '✓ mediapeer-alex is shared with you ! mediapeer-alex is offline in Tailscale Last online Dec 10. Alex checks that their server and MediaPeer are on.'],
      [{ state: 'offline', machine: 'mediapeer-alex', expired: true }, '✓ mediapeer-alex is shared with you ! mediapeer-alex is signed out of Tailscale Its key expired. Alex signs in again on their MediaPeer page.'],
      [{ state: 'no-path', machine: 'mediapeer-alex' }, '✓ mediapeer-alex is shared with you ! mediapeer-alex does not answer in Tailscale yet If it is on, check again in a minute.'],
      [{ state: 'not-answering', machine: 'mediapeer-alex' }, `✓ mediapeer-alex is shared with you ✓ Reached mediapeer-alex in Tailscale ! MediaPeer on mediapeer-alex does not answer Alex checks that MediaPeer is running. If Alex changed Tailscale's access rules, they add the rule their MediaPeer page shows under "Changed Tailscale's access rules?".`],
      [{ state: 'not-answering' }, "! Alex's MediaPeer did not answer Check that it is running and that this box can reach its address."],
      [{ state: 'not-signed-in' }, '! MediaPeer is signed out of Tailscale Sign in with Tailscale'],
    ];
    for (const [link, said] of cases) {
      const view = link.state === 'not-answering' && !link.machine ? STATES.checking!() : STATES['ts-unreached']!();
      assert.equal(between(view, checked(link)), said, link.state);
      assert.equal(buttons(view, checked(link)), '<button class="btn pri" data-a="next" disabled>Continue</button><button class="btn" data-a="link-check" data-friend="a1e0a1e0">Check again</button>', link.state);
    }
    assert.ok(page(STATES['ts-unreached']!(), 'home', checked(cases[0]![0])).html.includes(`<a href="${MACHINES}" target="_blank" rel="noopener">Machines in Tailscale ↗</a>`));
    assert.doesNotMatch(words(STATES['ts-unreached']!(), checked(cases[0]![0])), /HTTP 502/, "the sync's error is not repeated: the check says why");
  });

  test('a machine name with HTML in it shows as text', () => {
    assert.doesNotMatch(page(STATES['ts-unreached']!(), 'home', checked({ state: 'no-path', machine: '<img src=x onerror=alert(1)>' })).html, /<img src=x/);
  });

  test("where the titles go and Ready say the library is still being read; Add waits for the counts", () => {
    const at = (step: number) => (s: PageState) => void (s.wiz.step = step);
    assert.match(words(STATES['ts-checking']!(), at(5)), /Alex's movies Reading Alex's library… Into my Movies .* Alex's shows Reading Alex's library… Into my Shows/);
    const ready = page(STATES['ts-checking']!(), 'home', at(6)).html;
    assert.match(text(ready), /Movies you don't have … Shows you don't have … … Reading Alex's library… Adding is ready once it is read\./);
    assert.match(ready, /<button class="btn pri" data-a="add" disabled>Add to my Jellyfin<\/button>/);
    const counted = page(STATES.paired!(), 'home', at(6)).html;
    assert.match(text(counted), /Movies you don't have 1,008 Shows you don't have 273 20,995 episodes/);
    assert.match(counted, /<button class="btn pri" data-a="add">Add to my Jellyfin<\/button>/);
  });
});

describe('the link to the friend on Home and on Sharing, with Check now', () => {
  const words = (view: View, route = 'home', change?: (s: PageState) => void) => text(page(view, route, change).html).replace(/ ([,.])/g, '$1');
  const offline = (): View => ({ ...STATES['ts-full']!(), friends: [alex(false)], lastSync: { at: '2026-12-12T17:00:00Z', ok: false, problems: ["Alex's MediaPeer: answered HTTP 502"] } });
  const checked = (result: FriendLink | null) => (s: PageState) => void (s.links = { [ALEX.id]: { checking: result === null, result } });

  test('Health and Sharing say whether the last sync reached the friend, with Check now beside it', () => {
    assert.match(words(STATES['ts-full']!()), /Health Link to Alex Online Check now Last sync/);
    assert.match(words(offline()), /Health Link to Alex Offline Check now Last sync/);
    assert.match(words(STATES['ts-full']!(), 'sharing'), /What Alex can see from your server\. Group Move your friends into a group.* I have an invite Friends Alex 1,008 movies · 273 shows Online Check now Remove… Connect another friend Your libraries Alex sees/);
    assert.match(page(offline(), 'sharing').html, /<button class="btn slim" data-a="link-check" data-friend="a1e0a1e0">Check now<\/button>/);
  });

  test('while it checks, each step waits; when a step fails, the plain reason and what to do, in place of the guess', () => {
    const checking = page(offline(), 'home', checked(null)).html;
    assert.match(text(checking), /Link to Alex Checking… Check now … Finding Alex's machine in Tailscale… … Reaching it… … Asking Alex's MediaPeer…/);
    assert.match(checking, /data-a="link-check" data-friend="a1e0a1e0" disabled>Check now/);
    const notShared = words(offline(), 'home', checked({ state: 'not-shared', acceptedYours: false }));
    assert.match(notShared, /Link to Alex Not reached Check now ! Alex hasn't shared their MediaPeer with you yet Alex shares it in Machines in Tailscale ↗ ?: on their MediaPeer machine/);
    assert.match(notShared, /Alex's MediaPeer: answered HTTP 502 Sync now/, 'the general guess under the sync error gives way to the check');
    assert.doesNotMatch(notShared, /Has Alex shared their MediaPeer with you/);
    assert.match(words(offline()), /Has Alex shared their MediaPeer with you in Tailscale, and did you accept\?/, 'before a check, the guess stays');
    assert.match(words(offline(), 'sharing', checked({ state: 'not-shared', acceptedYours: false })), /Alex 1,008 movies · 273 shows Not reached Check now Remove… ! Alex hasn't shared their MediaPeer with you yet/);
  });

  test('a check that found the link up says Online, with no steps', () => {
    assert.match(words(offline(), 'home', checked({ state: 'ok', machine: 'mediapeer-alex' })), /Link to Alex Online Check now Last sync/);
  });
});

describe("setup waits until the media server sees MediaPeer's folder", () => {
  const heading = (view: View, step = 0) => /<h1[^>]*>([^<]*)/.exec(renderMain(page(view, 'home', (s) => (s.wiz.step = step)).s))![1]!.replace(/&#39;/g, "'");
  const words = (view: View, route = 'home') => text(page(view, route).html).replace(/ ([,.])/g, '$1');
  const notSeen = STATES['folders-not-seen']!;

  test('linked but not seen: the fix comes before pairing, with the libraries\' folders and one more way for separate folders', () => {
    assert.equal(heading(notSeen()), "Your Emby can't see MediaPeer's folder");
    const html = page(notSeen()).html;
    assert.doesNotMatch(html, /data-a="role"|Make my code/, 'no pairing yet');
    assert.match(html, /data-a="folders-check"/);
    const w = words(notSeen());
    assert.ok(w.includes("Your Emby's libraries use /data/movies /data/tvshows"), w);
    assert.ok(w.includes('Set Media share to that Host Path and click Apply.'));
    assert.ok(w.includes('Container Path /data/mediapeer, Host Path your media share followed by /mediapeer.'));
    assert.ok(w.includes('Nothing has been added to your Emby.'));
  });

  test("with docker compose: the same fix in docker-compose.yml's words, after Unraid's", () => {
    const compose =
      "Using docker compose? In a line under volumes:, the part before the colon is the Host Path and the part after it is the Container Path. MediaPeer's Media share is the part before :/media in its docker-compose.yml. After a change, run docker compose up -d.";
    for (const view of [notSeen(), STATES['folders-no-share']!(), STATES['folders-lost']!()]) {
      const w = words(view);
      assert.ok(w.includes(compose), w);
      assert.ok(w.indexOf('Media share') < w.indexOf('Using docker compose?'), 'Unraid first');
    }
  });

  test('no step after it opens while the folder is not found, so titles are never added', () => {
    for (const view of [{ ...STATES.paired!(), folders: notSeen().folders }, { ...STATES.checking!(), folders: { state: 'no-share' as const } }]) {
      for (const step of [3, 4, 5, 6]) {
        const html = renderMain(page(view, 'home', (s) => (s.wiz.step = step)).s);
        assert.doesNotMatch(html, /data-a="add"|Add to my|data-a="make-code"/, `step ${step}`);
        assert.match(html, /data-a="folders-check"/);
      }
    }
    assert.equal(heading(STATES['folders-not-seen']!(), 1), "Your Emby can't see MediaPeer's folder", 'Back cannot reach the server step either: linking is done');
  });

  test('still asking: a short wait, and the page asks again soon', () => {
    assert.equal(heading(STATES['folders-checking']!()), 'Checking your Emby can see MediaPeer\'s folder');
    assert.equal(needsPoll(STATES['folders-checking']!()), true);
    assert.equal(needsPoll(notSeen()), false);
    assert.equal(needsPoll(STATES['folders-error']!()), false, 'a failed check waits for Check again');
  });

  test('a check that failed says why; no media share says where to set it', () => {
    assert.equal(heading(STATES['folders-error']!()), "MediaPeer couldn't check its folder");
    assert.ok(words(STATES['folders-error']!()).includes('Emby did not answer: connect ECONNREFUSED 172.17.0.1:8096 If your Emby did not answer, check that it is running. Then check again.'));
    const lost = page({ ...STATES['folders-lost']!(), folders: STATES['folders-error']!().folders }).html;
    assert.doesNotMatch(lost, /class="badbox">[^]*class="badbox"/, 'on Home, no red box inside the red box');
    assert.match(lost, /ECONNREFUSED/);
    assert.equal(heading(STATES['folders-no-share']!()), 'MediaPeer needs your media share');
    assert.ok(words(STATES['folders-no-share']!()).includes('Set Media share to the folder that holds your movies and TV: the same one you gave Jellyfin'));
  });

  test('a server with no libraries yet: make them first', () => {
    const empty = { ...notSeen(), folders: { state: 'not-seen' as const, libraryPaths: [], tried: [] } };
    assert.ok(words(empty).includes('Your Emby has no libraries yet. Make your Movies and TV libraries in Emby, then check again.'));
  });

  test('seen: pairing opens, and the connection check says so', () => {
    assert.equal(heading(STATES.unpaired!()), 'Connect with a friend');
    assert.ok(words(STATES.checking!()).includes("Your side ✓ Your Jellyfin is linked ✓ Your Jellyfin sees MediaPeer's folder"));
  });

  test("Home's Health: a row for the folder, and the fix under it when the server can't see it", () => {
    assert.ok(words(STATES.full!()).includes("Your Emby Linked MediaPeer's folder Emby sees it Drive space"));
    assert.doesNotMatch(page(STATES.full!()).html, /folders-check/);
    const lost = page(STATES['folders-lost']!()).html;
    assert.ok(text(lost).includes("MediaPeer's folder Emby can't see it"));
    assert.ok(words(STATES['folders-lost']!()).includes("Home Alex is online Something needs a look: see Health below."));
    assert.ok(words(STATES['folders-lost']!()).includes("Until it can, Alex's titles don't update and nothing new is saved."));
    assert.doesNotMatch(lost, /Nothing has been added/);
    assert.match(lost, /<div class="badbox">.*Your Emby's libraries use.*data-a="folders-check"/s);
    const waiting = words({ ...STATES.waiting!(), folders: { state: 'no-share' } });
    assert.ok(waiting.includes("Your Emby Linked MediaPeer's folder No media share Your friend Hasn't joined yet"));
    assert.ok(waiting.includes('Set Media share'));
  });

  test('folder paths with HTML in them show as text', () => {
    const bad = '<img src=x onerror=alert(1)>';
    const view = { ...notSeen(), folders: { state: 'not-seen' as const, libraryPaths: [bad], tried: [bad] } };
    assert.doesNotMatch(page(view).html, /<img src=x/);
    assert.doesNotMatch(page({ ...STATES['folders-error']!(), folders: { state: 'unchecked' as const, error: bad } }).html, /<img src=x/);
  });
});

describe('long work shows how far it is, in place of its button (src/jobs.ts)', () => {
  test('Add: setup stays on its last step with the count and a bar, then says it asks the server to look', () => {
    const view = STATES.adding!();
    assert.equal(phaseOf(view), 'add');
    const { html } = page(view);
    assert.match(text(html), /Adding Alex's titles/);
    assert.match(text(html), /Adding Alex's titles: 4,210 of 22,003/);
    assert.match(html, /class="bar"><i style="width:19\.1%"/);
    assert.doesNotMatch(html, /data-a="add"|data-a="back"/, 'no Add or Back while it runs');
    assert.equal(pollEvery(view, 'home'), 1_000, 'read every second while it runs');

    const scan = STATES['adding-scan']!();
    assert.equal(phaseOf(scan), 'add', 'writing is on, but setup shows the job until it ends');
    assert.match(text(page(scan).html), /Asking Jellyfin to look at the new folder…/);
    assert.match(page(scan).html, /class="bar busy"/);
  });

  test('a reload mid-way shows the progress, not the Ready screen, whatever step the page was on', () => {
    const { html } = page(STATES.adding!(), 'home', (s) => (s.wiz.step = 4));
    assert.match(text(html), /Adding Alex's titles: 4,210/);
    assert.doesNotMatch(text(html), /Ready to add|Checking the connection/);
  });

  test('Move: the pickers are greyed and the card says it asks the server to look at the new libraries', () => {
    const { html } = page(STATES.moving!(), 'settings');
    assert.match(text(html), /Asking Emby to look at the new libraries…/);
    assert.match(html, /<select class="pick" id="set-movies" data-place="movieLibraryId" disabled>/);
    assert.doesNotMatch(html, /data-a="move"|data-a="unhook-ask"/);
  });

  test('Take titles out: Settings stays up and counts the titles taken out', () => {
    const view = STATES.unhooking!();
    assert.equal(phaseOf(view), 'app');
    const { html } = page(view, 'settings');
    assert.match(text(html), /Taking Alex's titles out: 12,480 of 22,003/);
    assert.doesNotMatch(html, /data-a="unhook"/);
  });

  test("Sync now: Home's Health card shows the sync step in place of the button; a sync MediaPeer started shows its count while it writes", () => {
    const asked = page(STATES['sync-asked']!()).html;
    assert.match(text(asked), /Last sync Syncing now/);
    assert.match(text(asked), /Reading your library and Alex's…/);
    assert.doesNotMatch(asked, /data-a="recheck"/);

    const own = STATES['sync-writing']!();
    assert.match(text(page(own).html), /Updating Alex's titles: 120 of 310/);
    assert.equal(pollEvery(own, 'home'), 3_000);
    assert.doesNotMatch(text(page({ ...own, syncing: { step: 'reading' } }).html), /Updating|Reading your library/, 'a routine sync shows only "Syncing now"');
  });
});

describe("setup's last step: Keep Alex's titles safe (web/keep.js)", () => {
  // From Add until Continue the page keeps the step up (wiz.keeping), also once the titles are in.
  const keeping = (view: View, change: (s: PageState) => void = () => {}) =>
    page(view, 'home', (s) => {
      s.wiz.keeping = true;
      change(s);
    });
  const added = (): View => ({ ...STATES.paired!(), titles: { ...STATES.paired!().titles, writing: true, movieLibraryId: 'lib-movies', tvLibraryId: 'lib-shows' } });

  test("while Add runs: its progress on top, then each part as Settings has it, Copy ahead picked, people who run the server ticked", () => {
    const { s, html } = keeping(STATES.adding!());
    const words = text(html);
    assert.match(html, /<h1>Keep Alex's titles safe<\/h1>/);
    assert.match(html, /aria-label="Step 8 of 8"/);
    assert.match(words, /Adding Alex's titles: 4,210 of 22,003/);
    assert.match(words, /Choose what MediaPeer keeps for you while the titles are added\. You can change any of it later in Settings\./);
    assert.match(words, /If Alex deletes one Set up later in Settings Copy ahead Recommended/);
    assert.match(html, /id="keep-save" data-mode="save" checked/, 'Copy ahead is picked; Continue saves it');
    assert.doesNotMatch(words, /Not chosen yet/);
    assert.match(html, /data-who="a1" checked/);
    assert.match(html, /data-who="b2">/, 'not an administrator: not ticked');
    assert.match(words, /To start, the people who run your Jellyfin are ticked\./);
    assert.match(html, /<option value="250000000000" selected>250 GB<\/option>/);
    assert.match(words, /Your drive has 31\.4 TB empty\./);
    assert.match(words, /Looking for Radarr… .*Looking for Sonarr…/);
    assert.match(html, /data-a="keep-done"/);
    assert.equal(renderTabs(s), '', 'no tabs until setup is done');
    assert.match(renderSide(s), /<span>Setup<\/span>/);
  });

  test('once the titles are in, the step stays until Continue and says so', () => {
    const view = added();
    assert.equal(phaseOf(view), 'app');
    const { s, html } = keeping(view);
    assert.match(text(html), /✓ Alex's titles are in your Jellyfin\./);
    assert.doesNotMatch(text(html), /Adding Alex's titles|while the titles are added/);
    assert.equal(renderTabs(s), '');
    assert.match(text(page(view).html), /Home Alex is online/, 'without the step, the app');
  });

  test('Radarr and Sonarr: what the look found, with Use this one and Skip; the form in place; set up, with where it sees the saves folder', () => {
    const found = text(keeping(added(), (s) => (s.wiz.arrFound = { radarr: ['http://radarr:7878'], sonarr: [] })).html);
    assert.match(found, /Radarr found at http:\/\/radarr:7878 Use this one Skip/);
    assert.match(found, /Sonarr: not found on this server\. Type its address Skip/);

    const form = keeping(added(), (s) => {
      s.wiz.arrFound = { radarr: ['http://radarr:7878'], sonarr: [] };
      s.arrForm = { which: 'radarr', phase: 'editing', found: ['http://radarr:7878'], url: 'http://radarr:7878', key: '', folder: null, missing: null, savesAt: null, error: null };
    }).html;
    assert.match(form, /<form class="arrform/);
    assert.match(form, /id="r-key"/);
    assert.doesNotMatch(text(form), /Radarr found at/);

    const on = { ...added(), arr: { radarr: { ...RADARR, savesAt: '/data/mediapeer/saved' }, sonarr: NOT_SET_UP } };
    assert.match(text(keeping(on, (s) => (s.wiz.arrFound = { sonarr: [] })).html), /✓ Radarr is set up\. ✓ Radarr sees MediaPeer's saves folder at \/data\/mediapeer\/saved/);
  });

  test('each part can wait for Settings, and comes back with Set up now; a skipped app says so', () => {
    const { html } = keeping(STATES.adding!(), (s) => {
      s.wiz.later = new Set(['keep', 'room', 'arr:sonarr']);
      s.wiz.arrFound = { radarr: ['http://radarr:7878'], sonarr: [] };
    });
    const words = text(html);
    assert.match(words, /If Alex deletes one Later, in Settings Set up now/);
    assert.match(words, /Drive space for copies Later, in Settings Set up now/);
    assert.doesNotMatch(html, /data-mode=|id="set-limit"/);
    assert.match(html, /data-who="a1"/, 'the parts not put off stay');
    assert.match(words, /Sonarr: skipped\. Set up now/);
    assert.match(words, /Radarr found at/);
  });

  test('a choice already made shows as made; no folder for copies says so in place of the choice and the limit', () => {
    const asked = { ...STATES.adding!() };
    asked.saving = { ...asked.saving, settings: { ...asked.saving.settings, mode: 'ask' as const } };
    const html = keeping(asked).html;
    assert.match(html, /id="keep-ask" data-mode="ask" checked/);
    assert.doesNotMatch(html, /id="keep-save" data-mode="save" checked/);

    const none = { ...STATES.adding!() };
    none.saving = { ...none.saving, folderSet: false };
    const words = text(keeping(none).html);
    assert.equal(words.match(/No folder for saved copies is set/g)?.length, 2);
    assert.doesNotMatch(keeping(none).html, /data-mode=|id="set-limit"/);
  });
});

describe('the library pickers', () => {
  test('setup and Settings use one picker, so each pair has one width and lines up (style.css: .row select.pick)', () => {
    const where = page(STATES.paired!(), 'home', (s) => (s.wiz.step = 5)).html;
    const settings = page(STATES.full!(), 'settings').html;
    for (const [html, ids] of [[where, ['w-movies', 'w-tv']], [settings, ['set-movies', 'set-tv']]] as const) {
      for (const id of ids) assert.match(html, new RegExp(`<select class="pick" id="${id}"`), id);
    }
  });
});

describe('several friends (docs/several-friends.md, "The page")', () => {
  const words = (view: View, route = 'home', change?: (s: PageState) => void) => text(page(view, route, change).html).replace(/ ([,.:;])/g, '$1');
  const pillText = (view: View) => /<span class="pill (\w+)"><span class="dot"><\/span>([^<]*)<\/span>/.exec(renderSide(page(view).s))!.slice(1);

  test('the friend pill counts who the last sync reached; one friend is named as before', () => {
    assert.deepEqual(pillText(STATES.friends!()), ['ok', '2 friends online']);
    assert.deepEqual(pillText(STATES['friends-offline']!()), ['warn', '1 of 2 friends online']);
    const away = STATES.friends!();
    for (const f of away.friends) f.online = false;
    assert.deepEqual(pillText(away), ['bad', '0 of 2 friends online']);
    for (const f of away.friends) f.online = null;
    assert.deepEqual(pillText(away), ['warn', 'Checking friends…']);
    assert.deepEqual(pillText(STATES.full!()), ['ok', 'Alex online']);
  });

  test("Home's Health has a Link row for each friend, each with its own Check now", () => {
    const { html } = page(STATES['friends-offline']!());
    assert.match(words(STATES['friends-offline']!()), /Health Link to Alex Online Check now Link to Riley Offline Check now/);
    assert.match(html, new RegExp(`data-a="link-check" data-friend="${ALEX.id}">Check now`));
    assert.match(html, new RegExp(`data-a="link-check" data-friend="${STATES.friends!().friends[1]!.id}">Check now`));
    const checking = words(STATES['friends-offline']!(), 'home', (s) => void (s.links = { [STATES.friends!().friends[1]!.id]: { checking: true, result: null } }));
    assert.match(checking, /Link to Alex Online Check now Link to Riley Checking… Check now … Finding Riley's machine in Tailscale…/, "only Riley's row is checking");
  });

  test('Home: the friends together in the words, and the help names only the friend who did not answer', () => {
    assert.match(words(STATES.friends!()), /Your friends' titles are in your Emby\. Nothing to do\. In your Emby from your friends 1,008 movies/);
    const offline = words(STATES['friends-offline']!());
    assert.match(offline, /Has Riley shared their MediaPeer with you in Tailscale, and did you accept\? If Riley changed/);
    const both = STATES['friends-offline']!();
    both.friends[0]!.online = false;
    assert.match(words(both), /Have Alex and Riley shared their MediaPeers with you in Tailscale, and did you accept\? If one of them changed/);
  });

  test('Get it back? asks only once no friend has the title, and says so', () => {
    const w = words(STATES['friends-asks']!());
    assert.match(w, /2 titles you cared about left your friends' libraries\. Answer below\./);
    assert.match(w, /Get it back\? None of your friends has these any more, and you have no copy\./);
    assert.match(w, /Yes asks Radarr to download it \(4\.2 GB at a friend's; a new download may differ\)/);
    assert.doesNotMatch(w, /Alex no longer has|Alex removed/);
  });

  test("the library is the friends' library, and Kept safe and Settings word the choice for all of them", () => {
    const view = STATES.friends!();
    assert.deepEqual(navFor(view).find(([id]) => id === 'library'), ['library', "Friends' library", 'Library']);
    assert.match(words(view, 'library'), /Your friends' library What your friends have and you don't\./);
    assert.match(words(view, 'kept'), /Your friends can delete anything on their own servers\./);
    const settings = words(view, 'settings', (s) => s.open.add('why:saved'));
    assert.match(settings, /If your friends delete one Copy ahead Recommended Copies a title to your server once it's hearted or started\. If your friends delete it, you still have it\. Ask me after Copies nothing\. If your friends delete one, Home asks/);
    assert.match(settings, /Your friends' movies in .* Your friends' shows in/);
    assert.match(settings, /Titles you save in your friends' library stay on your server for good, even if they delete them or go offline\./);
    assert.doesNotMatch(settings + words(view, 'kept') + words(view), /Alex's|Alex deletes|your friends's/);
  });

  test('a code out for one more friend keeps the page reading the view, so the friend shows when they type it in', () => {
    const view = { ...STATES.friends!(), invite: { expiresAt: '2026-12-12T17:00:00Z' } };
    assert.equal(needsPoll(view), true);
    assert.equal(needsPoll(STATES.friends!()), false);
  });
});

describe('Sharing: the Friends card, Remove… and Connect another friend', () => {
  const words = (view: View, change?: (s: PageState) => void) => text(page(view, 'sharing', change).html).replace(/ ([,.:;])/g, '$1');
  const riley = () => STATES.friends!().friends[1]!;
  const counts = { leaving: 13_542, staying: 4_219, copies: 38, asking: 2 };
  const asking = (id: string, c: typeof counts | null) => (s: PageState) => void (s.removal = { id, name: id === ALEX.id ? 'Alex' : 'Riley', counts: c ? { id, name: '', ...c } : null });

  test('each friend: their name, the titles only they give, their link with Check now, and Remove…', () => {
    const w = words(STATES['friends-offline']!());
    assert.match(w, /Friends Alex 702 movies · 161 shows only Alex has Online Check now Remove… Riley 205 movies · 64 shows only Riley has Offline Check now Remove… Connect another friend/);
    assert.match(page(STATES.friends!(), 'sharing').html, new RegExp(`data-a="remove-ask" data-friend="${riley().id}">Remove…`));
    assert.match(words(STATES.full!()), /Friends Alex 1,008 movies · 273 shows Online Check now Remove… Connect another friend/, 'one friend: what they give, no "only"');
    assert.match(words(STATES['friends-new']!()), /Riley Not read yet Not checked yet/);
  });

  test('Remove… asks first, with what leaves, what stays, Get it back? and what the friend sees', () => {
    const view = STATES['friends-asks']!();
    const counting = words(view, asking(ALEX.id, null));
    assert.match(counting, /Remove Alex\? Counting what goes… Cancel Remove Alex/);
    assert.match(page(view, 'sharing', asking(ALEX.id, null)).html, /data-a="remove" disabled/);
    const w = words(view, asking(ALEX.id, counts));
    assert.match(w, /Remove Alex\? Leaves your Emby: 702 movies and 161 shows \(12,840 episodes\) only Alex has, with their hearts and watch progress\./);
    assert.match(w, /Stays: 4,219 movies and episodes Riley also has, which then play from Riley; the 38 copies saved for you; and your own files\./);
    assert.match(w, /Get it back\? 2 titles you hearted or are watching leave with no copy\. Home asks about each one, as when a friend deletes a title\./);
    assert.match(w, /Alex can no longer reach your titles\. Alex's MediaPeer will say yours no longer knows theirs\. Cancel Remove Alex/);
    assert.doesNotMatch(w, /only friend/);
    assert.equal(w.match(/Remove…/g)?.length, 1, "Alex's Remove… gives way to the confirm; Riley's stays");
  });

  test('removing the only friend says the page goes back to Connect with a friend; nothing in the server yet says so', () => {
    const one = words(STATES.full!(), asking(ALEX.id, { ...counts, staying: 0, asking: 0, copies: 1 }));
    assert.match(one, /Stays: the 1 copy saved for you; and your own files\. Alex can no longer reach/);
    assert.match(one, /Alex is your only friend, so the page goes back to Connect with a friend\./);
    assert.doesNotMatch(one, /Get it back/);
    const notAdded = words(STATES.unhooking!(), asking(ALEX.id, { ...counts, staying: 0 }));
    assert.match(notAdded, /Your Emby has none of Alex's titles yet, so nothing leaves it\./);
  });

  test('while a friend is being removed: its progress, and no Remove… or Connect another friend to press', () => {
    const view = STATES['friends-removing']!();
    const { html } = page(view, 'sharing', (s) => void (s.removing = { id: ALEX.id, name: 'Alex' }));
    assert.match(text(html), /Taking Alex's titles out: 5,210 of 13,542/);
    assert.equal(html.match(/data-a="remove-ask"[^>]*disabled/g)?.length, 2);
    assert.doesNotMatch(html, /data-a="connect-open"/);
  });

  test('Connect another friend: the same two choices as setup, the Tailscale shares for the new friend, then the code', () => {
    const open = (role: string | null, more?: (s: PageState) => void) => (s: PageState) => {
      s.open.add('connect');
      (s.wiz as { role: string | null }).role = role;
      more?.(s);
    };
    const closed = page(STATES.friends!(), 'sharing').html;
    assert.match(closed, /<button class="btn" data-a="connect-open">Connect another friend<\/button>/);
    const w = words(STATES.friends!(), open(null));
    assert.match(w, /Connect another friend One of you makes a code, the other types it in\. Their titles join your libraries at the next sync, with no duplicates\. Cancel First, in Tailscale In Machines in Tailscale ↗, on mediapeer-home pick ⋯ → Share → Copy invite link\. Text it to your new friend\. Accept your new friend's invite link when it comes\./);
    assert.match(w, /My friend sent me a code Type it in and connect now\. ○ Make a code for my friend Text it to them\./);
    assert.match(page(STATES.friends!(), 'sharing', open('join')).html, /<form class="stack" data-form="redeem">/);
    assert.match(words(STATES.friends!(), open('first')), /Make a code and text it to your new friend\. It works once and lasts 24 hours\. Make my code/);
    const code = words(STATES['friends-code']!(), open('first', (s) => (s.code = { code: 'MPA4-7KQ2', expiresAt: '2026-12-13T17:00:00Z' })));
    assert.match(code, /Text this code to your new friend\. When they type it in, their titles join your libraries at the next sync, with no duplicates\. MPA4-7KQ2 Works once · expires in 23 hours Copy code Make a new code/);
    assert.match(words(STATES['friends-code']!()), /A code for a new friend is out\. It works once and expires in 23 hours\. Connect another friend/);
  });

  test('one list of libraries for every friend', () => {
    assert.match(words(STATES.friends!(), (s) => (s.libraries = LIBRARIES)), /What your friends can see Every friend sees the libraries ticked here\./);
    assert.match(words(STATES.full!(), (s) => (s.libraries = LIBRARIES)), /Your libraries Alex sees/);
  });
});

describe("the friends' library: From, and each title's friends", () => {
  const two = makeLibrary(60, 30, [ALEX, RILEY]);
  const filters = { kind: 'movies', q: '', genre: '', decade: '', kid: false, sort: 'az', from: '' };

  test('From picks the titles a friend has, the ones both have included; a removed friend picks none', () => {
    const all = filterTitles(two, filters).list.length;
    const alex = filterTitles(two, { ...filters, from: ALEX.id }).list;
    const riley = filterTitles(two, { ...filters, from: RILEY.id }).list;
    assert.equal(all, 60);
    assert.ok(alex.every((m: { from: string[] }) => m.from.includes(ALEX.id)) && riley.every((m: { from: string[] }) => m.from.includes(RILEY.id)));
    assert.equal(alex.length + riley.length - two.movies.filter((m) => m.from.length === 2).length, all, 'each title once, the shared ones under both');
    assert.equal(filterTitles(two, { ...filters, from: 'gone0000' }).list.length, all);
  });

  test('with several friends: a From list, "From Alex and Riley" on a tile, and a From pick counts as a filter', () => {
    const view = STATES.friends!();
    const lib = (change?: (s: PageState) => void) =>
      page(view, 'library', (s) => {
        s.library = two;
        change?.(s);
      }).html;
    assert.match(lib(), /<span class="lab">From<\/span><select id="f-from" data-f="from"><option value="" selected>All<\/option><option value="a1e0a1e0">Alex<\/option><option value="b2f0b2f0">Riley<\/option><\/select>/);
    const shared = two.movies.find((m) => m.from.length === 2)!;
    assert.match(text(lib()), new RegExp(`${shared.title.replace(/[()]/g, '.')} .*?From Alex and Riley`));
    const picked = lib((s) => (s.filters = { ...s.filters, from: RILEY.id }));
    assert.match(picked, /<option value="b2f0b2f0" selected>Riley<\/option>/);
    assert.match(text(picked), /\d+ movies match, of 60 Clear filters/);
    assert.doesNotMatch(text(picked), /From Alex(?! and)/, "Riley's titles only");
    const one = page(STATES.full!(), 'library').html;
    assert.doesNotMatch(one, /f-from|From Alex/, 'one friend: no From and no names on tiles');
  });

  test("a show's copies come from the friends that have it", () => {
    const shared = two.shows.find((x) => x.from.length === 2)!;
    const dialog = (key: string) => text(seasonDialog({ ...page(STATES.friends!(), 'library').s, library: two, picker: key } as never));
    assert.match(dialog(shared.key), /Copies come from Alex or Riley one at a time and go to your server\./);
    assert.match(dialog(two.shows.find((x) => x.from.length === 1 && x.from[0] === RILEY.id)!.key), /Copies come from Riley one at a time/);
    assert.match(text(seasonDialog({ ...page(STATES.full!(), 'library').s, picker: makeLibrary(120, 40).shows[0]!.key } as never)), /Copies come from Alex one at a time/);
  });
});

describe('after the last friend is removed', () => {
  test("the next friend's titles go into the libraries picked before, and the page says so instead of promising an Add", () => {
    const gone = (): View => ({ ...STATES.full!(), friends: [] });
    const pick = (role: string) => (s: PageState) => void ((s.wiz as { role: string | null }).role = role);
    assert.equal(phaseOf(gone()), 'pair');
    const pair = text(page(gone(), 'home', pick('first')).html);
    assert.match(pair, /It works once and lasts 24 hours\. When they type it in, their titles go into the Emby libraries you picked before, at the next sync\./);
    assert.doesNotMatch(pair, /until they type it in and you say so/);
    const waiting = text(page({ ...gone(), invite: { expiresAt: '2026-12-12T17:00:00Z' } }, 'home', (s) => (s.code = { code: 'MPA4-7KQ2', expiresAt: '2026-12-12T17:00:00Z' })).html);
    assert.match(waiting, /Text your friend this code\. When they type it in, their titles go into the Emby libraries you picked before, at the next sync\./);
    assert.match(text(page(STATES.unpaired!(), 'home', pick('first')).html), /until they type it in and you say so/, 'a new setup promises nothing until Add');
  });
});

describe('a group (docs/groups.md)', () => {
  const g = (s: PageState) => (s as unknown as { group: Record<string, unknown> }).group;

  test('connected friends and no group: Sharing offers to move them into a group, then the choice', () => {
    const shown = text(page(STATES['friends']!(), 'sharing').html);
    assert.match(shown, /Group Move your friends into a group: start one, and each friend you're connected with gets an invite on their Home\. Nothing in your libraries changes\. Start a group I have an invite/);
    const start = text(page(STATES['friends']!(), 'sharing', (s) => Object.assign(g(s), { mode: 'start', chose: true })).html);
    assert.match(start, /Only start a group if nobody you know has one\./);
  });

  test('setup asks join first, and Start warns to ask a friend for an invite instead', () => {
    const join = text(page(STATES['group-setup']!(), 'home').html);
    assert.match(join, /Join a group I have an invite code from a friend\. ○ Start a new group/);
    assert.match(join, /Your invite code/);
    assert.doesNotMatch(join, /access token/);
    const start = text(page(STATES['group-setup']!(), 'home', (s) => (g(s).mode = 'start')).html);
    assert.match(start, /Only start a group if nobody you know has one\. If a friend already uses MediaPeer, ask them for an invite instead\./);
    assert.match(start, /Open Google sign-up .* Open Tailscale sign-up .* Open Tailscale keys/);
  });

  // Each step holds what the person types, and its check means MediaPeer confirmed it (web/group.js, startChecks).
  test("the start page: what to type sits in its step, and a step's check means MediaPeer confirmed it", () => {
    const TOKEN = 'tskey-api-kAbc-123';
    const EMAIL = 'sam.mediapeer.group@gmail.com';
    const start = (g2: Record<string, unknown>) => page(STATES['group-setup']!(), 'home', (s) => Object.assign(g(s), { mode: 'start', ...g2 })).html;
    const done = (html: string) => [...html.matchAll(/<div class="gstep( done)?">/g)].map((m) => Boolean(m[1]));
    const startOn = (html: string) => !/<button[^>]*type="submit" disabled[^>]*>Start the group/.test(html);
    const key = (email: string) => `${TOKEN}\n${email}`;

    const empty = start({});
    const words = text(empty);
    assert.match(words, /type the group's name, not yours: First name MediaPeer Copy Last name Group Copy When Google asks for an address, choose Create your own Gmail address and type: Address (\S+)\.mediapeer\.group@gmail\.com Copy If it is taken, Google offers another\. Type the address Google gave you here\. The group's Gmail address Its password/);
    assert.match(empty, /data-a="copy" data-text="\S+\.mediapeer\.group@gmail\.com">Copy/, 'Copy gives the whole address, as Google takes it');
    // Step 2: after Sign up with Google, Tailscale asks to add a device; the group's account has none.
    assert.match(words, /Choose Sign up with Google and pick the account you just made\. Tailscale then asks you to Add your first device ?\. Don't add one: this account is only for the group\. Go straight to step 3 and press Open Tailscale keys ?\./);
    // Step 3: Tailscale's own button and the two things its form asks, and why there is nothing to renew.
    assert.match(words, /Press Generate API access token… ?, and Tailscale asks for two things\. Type these: Description MediaPeer Copy Expiration 1 day Press Generate ?, then Copy ?, and paste the token here\. MediaPeer uses it once, to make the group's own key, which doesn't expire\. So there is nothing to renew\./);
    assert.match(empty, /data-a="copy" data-text="MediaPeer">Copy/);
    assert.ok(empty.indexOf('id="g-email"') < empty.indexOf('Sign up to Tailscale with it'), "the group's email is in step 1");
    assert.ok(empty.indexOf('id="g-pass"') < empty.indexOf('Sign up to Tailscale with it'), 'its password too');
    assert.ok(empty.indexOf('id="g-token"') > empty.indexOf('Make an access token') && empty.indexOf('id="g-token"') < empty.indexOf('Start the group'), 'the token is in step 3');
    assert.equal((empty.match(/data-form="group-start"/g) ?? []).length, 1, 'one form, one Start');
    assert.deepEqual([done(empty), startOn(empty)], [[false, false, false], false]);

    assert.match(text(start({ email: 'sam@' })), /Type the whole address, such as \S+\.mediapeer\.group@gmail\.com\./);
    const google = start({ email: EMAIL, password: 'pw' });
    assert.deepEqual([done(google), startOn(google)], [[true, false, false], false], 'step 1 needs a whole address and a password');
    assert.match(text(google), /sam\.mediapeer\.group@gmail\.com and its password are in\. MediaPeer can't sign in to Google, so step 3 checks this address against Tailscale\./);
    // What Google gave them, however it is typed: another address it offered, or the Gmail name alone.
    assert.match(text(start({ email: '  Sam.MediaPeer.Group2@gmail.com ', password: 'pw' })), /Sam\.MediaPeer\.Group2@gmail\.com and its password are in\./);
    const bare = start({ email: 'sam.mediapeer.group7', password: 'pw' });
    assert.deepEqual(done(bare), [true, false, false], 'a Gmail name alone is that name at gmail.com');
    assert.match(text(bare), /sam\.mediapeer\.group7@gmail\.com and its password are in\./);
    assert.equal(startKey({ token: TOKEN, email: 'sam.mediapeer.group7' } as never), key('sam.mediapeer.group7@gmail.com'), 'the token is checked against that whole address');
    assert.deepEqual(done(start({ email: EMAIL })), [false, false, false], 'no password, no check');

    const checking = start({ email: EMAIL, password: 'pw', token: TOKEN, check: { for: key(EMAIL), state: 'checking' } });
    assert.match(text(checking), /Checking the token with Tailscale…/);
    assert.deepEqual([done(checking), startOn(checking)], [[true, false, false], false]);

    const good = start({ email: EMAIL, password: 'pw', token: TOKEN, check: { for: key(EMAIL), state: 'ok', login: EMAIL } });
    assert.deepEqual([done(good), startOn(good)], [[true, true, true], true]);
    assert.match(text(good), new RegExp(`Confirmed: the token from this account works\\..*Tailscale took the token\\. The account has no devices of its own, and it is ${EMAIL.replaceAll('.', '\\.')} ?, the group's Google account\\.`));
    assert.match(text(start({ email: EMAIL, password: 'pw', token: TOKEN, check: { for: key(EMAIL), state: 'ok', login: null } })), /Tailscale did not show which Google account made it: be sure it was sam\.mediapeer\.group@gmail\.com ?\./);
    const stale = start({ email: 'other.mediapeer.group@gmail.com', password: 'pw', token: TOKEN, check: { for: key(EMAIL), state: 'ok', login: EMAIL } });
    assert.deepEqual([done(stale), startOn(stale)], [[true, false, false], false], 'a check of another email counts for nothing');
    assert.deepEqual(done(start({ email: EMAIL, password: '', token: TOKEN, check: { for: key(EMAIL), state: 'ok', login: EMAIL } })), [false, true, true]);

    const bad = start({ email: EMAIL, password: 'pw', token: TOKEN, check: { for: key(EMAIL), state: 'bad', error: 'This Tailscale account already has your own devices. Use a new account made for the group. MediaPeer changed nothing in it.' } });
    assert.deepEqual([done(bad), startOn(bad)], [[true, false, false], false]);
    assert.match(text(bad), /This Tailscale account already has your own devices\. Use a new account made for the group\. MediaPeer changed nothing in it\. Check again/);
  });

  test('the join screen says what joining shares, with whom, and that leaving is open', () => {
    const preview = { group: "Alex's group", by: 'Alex', members: ['Alex', 'Riley'], rejoin: false, outside: [] };
    const words = text(page(STATES['group-setup']!(), 'home', (s) => (g(s).preview = preview)).html);
    assert.match(words, /Join Alex's group\? Everyone in it sees the titles in the libraries you ticked, and you see theirs\. The members are Alex and Riley\. You can leave at any time\. Cancel Join the group/);
  });

  test('an invite offered by a friend connected by code shows on Home', () => {
    assert.match(text(page(STATES['group-offer']!(), 'home').html), /Alex invited you to a group .* Join Alex's group\? .* Not now Join the group/);
  });

  test('an offered invite that ran out says whom to ask, with nothing to join', () => {
    const late = () => ({ ...STATES['group-offer']!(), groupOffers: [{ ...STATES['group-offer']!().groupOffers![0]!, expired: true }] });
    for (const route of ['home', 'sharing']) {
      const html = page(late(), route).html;
      assert.match(text(html), /Alex's invite has expired Ask Alex for a new one, and paste it in MediaPeer when it comes\. Got it/, route);
      assert.doesNotMatch(html, /group-offer-join/, route);
      assert.match(html, /data-a="group-offer-decline" data-from="[^"]+">Got it/);
    }
  });

  test('the members, who invited whom, and what happened, for everyone', () => {
    const words = text(page(STATES.group!(), 'sharing').html);
    assert.match(words, /Alex group admin · started the group/);
    assert.match(words, /Riley invited by Sam/);
    assert.match(words, /Riley joined, invited by Sam/);
    assert.doesNotMatch(words, /Make group admin/, 'only a group admin hands the login on');
    assert.match(text(page(STATES['group-admin']!(), 'sharing').html), /Alex made Sam a group admin/);
  });

  test('removing a member names them and says it is for everyone', () => {
    const words = text(page(STATES.group!(), 'sharing', (s) => (g(s).removal = { id: 'm-riley', counts: { leaving: 4314 } })).html);
    assert.match(words, /Remove Riley from the group\? For everyone in the group: Riley can no longer reach anyone's titles/);
    assert.match(words, /4,314 movies and episodes only Riley has/);
    assert.match(words, /Cancel Remove Riley/);
  });

  test('the last group admin picks who takes over before leaving, or is warned', () => {
    const view = STATES['group-admin']!();
    view.group = { ...view.group!, members: view.group!.members.map((m) => ({ ...m, admin: m.you })) };
    const words = text(page(view, 'sharing', (s) => (g(s).leaving = true)).html);
    assert.match(words, /You are the only group admin\. Who takes over\?/);
    assert.match(words, /With no group admin, the group can't be set up again if its network is lost\./);
    assert.match(words, /Make a second group admin/);
  });

  test('Settings: every member sees the email and the admins; only a group admin can show the login, after a confirm', () => {
    const member = text(page(STATES.group!(), 'settings').html);
    assert.match(member, /Group account Email alexs\.mediapeer\.group@example\.com Group admins Alex/);
    assert.doesNotMatch(member, /Show the login|Change…|Password/);
    const admin = text(page(STATES['group-admin']!(), 'settings').html);
    assert.match(admin, /Don't change this unless you know what you're doing\./);
    assert.match(admin, /Show the login…/);
    assert.match(text(page(STATES['group-admin']!(), 'settings', (s) => (g(s).revealAsk = true)).html), /Show the group's password\? .* Cancel Show it/);
  });

  // Joining or starting answers at once (docs/groups.md, "Every press answers at once"): the group shows while the work
  // runs behind it, with what MediaPeer is doing and how long it has been at it.
  const arriving = (kind: 'join' | 'start', progress: Progress): View => ({ ...STATES['group-setup']!(), ...arrivingGroup(kind, progress) });

  test('joining: Home shows the group at once, its members coming online, and the try under way with its seconds', () => {
    const view = arriving('join', { step: 'reaching', done: 2 });
    assert.equal(phaseOf(view), 'app', 'setup is done: the person can carry on');
    const words = text(page(view, 'home').html);
    assert.match(words, /Your friends' titles show here as their MediaPeers come online\./);
    assert.match(words, /Alex's group You're joining\. Alex's MediaPeer lets yours in, then the members come online here one by one and their titles arrive as they sync\. You can carry on meanwhile\./);
    assert.match(words, /Alex Coming online Riley Coming online Sam you · invited by Alex/);
    assert.match(words, /Reaching Alex's MediaPeer to be let in · try 3… 12 s/);
    assert.doesNotMatch(words, /Invite someone|Leave the group|Remove…/);
  });

  test('starting: the group shows while MediaPeer invites the friends, counted', () => {
    const words = text(page(arriving('start', { step: 'offering', done: 1, total: 2 }), 'home').html);
    assert.match(words, /Your group is almost ready\./);
    assert.match(words, /Your group is being set up: MediaPeer is inviting your friends and moving into the group's network\./);
    assert.match(words, /Inviting your friends: 1 of 2 12 s/);
  });

  test("the seconds count on between two reads of the view, so the wait is seen moving", () => {
    const view = arriving('join', { step: 'network' });
    const later = text(page(view, 'home', (s) => (Object.assign(s, { viewAt: NOW - 3_000 }))).html);
    assert.match(later, /Moving your MediaPeer into the group's network… 15 s/);
    view.jobs.group!.elapsedMs = 75_000;
    assert.match(text(page(view, 'home').html), /1 min 15 s/);
  });

  test('a press under way names what it does, then counts its seconds', () => {
    const preview = { group: "Alex's group", by: 'Alex', members: ['Alex'], rejoin: false, outside: [] };
    const at = (ms: number) => text(page(STATES['group-setup']!(), 'home', (s) => Object.assign(s, { busy: 'group-join', busySince: NOW - ms }, { group: { ...g(s), preview } })).html);
    assert.match(at(400), /Cancel Joining… /);
    assert.doesNotMatch(at(400), /Joining… 0 s/, 'no count for a press that answers within a second');
    assert.match(at(3_200), /Cancel Joining… 3 s/);
  });

  test('in a group, Sharing shows no code connecting and no Tailscale card of its own', () => {
    const words = text(page(STATES.group!(), 'sharing').html);
    assert.doesNotMatch(words, /Connect another friend|Sign in to Tailscale/);
  });
});
