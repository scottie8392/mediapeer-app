import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type { Ask, Carry, Catalog, DryRun, Episode, Movie, PointerPlan, ProtectedTitle, Release, Removed, SaveRecord, SyncResult } from '../../src/domain.ts';
import { feedbackDetails, scrub } from '../../src/feedback.ts';
import { openStore } from '../../src/store.ts';
import type { State, Store } from '../../src/store.ts';
import { startMediaPeer } from '../fakes/mediaPeer.ts';
import { asFriend } from '../fakes/friend.ts';

// docs/feedback.md: the details block of Send feedback holds no name, address, path, key, token or title.

const GONE = '[removed]';

describe('the scrub', () => {
  // Each sentence, and what must not survive it. No store strings here: only the patterns work.
  const CASES: Record<string, [string, string[]][]> = {
    URL: [
      ['Emby did not answer at http://192.168.40.17:8096/emby/System/Info.', ['192.168.40.17', '8096', '/emby', 'http']],
      ['fetch failed: https://nas-brannock.tail9a8b.ts.net:8788/api/peer/catalog?x=1', ['nas-brannock', 'tail9a8b', 'ts.net', '/api/peer']],
      ['Radarr answered 401 at http://radarr:7878', ['radarr:7878']],
    ],
    'IPv4': [
      ['connect ETIMEDOUT 100.71.3.9:8788', ['100.71.3.9', '8788']],
      ['connect ECONNREFUSED 10.0.0.12', ['10.0.0.12']],
    ],
    'host name': [
      ['connect ECONNREFUSED radarr:7878', ['7878']],
      ['getaddrinfo ENOTFOUND nas-brannock.local', ['nas-brannock', '.local']],
    ],
    'IPv6': [
      ['connect ECONNREFUSED fd7a:115c:a1e0::4', ['fd7a', '115c', 'a1e0']],
      ['connect EHOSTUNREACH [2001:db8:85a3::8a2e:370:7334]:8788', ['2001', 'db8', '8a2e', '7334']],
      ['listen on ::ffff:100.71.3.9 refused', ['ffff', '100.71.3.9']],
      ['link-local fe80::1c2a:3bff:fe4d:5e6f%eth0 failed', ['fe80', '1c2a', 'eth0']],
    ],
    path: [
      ["Can't write /mnt/user/brannock/pointers/Movies: EACCES", ['/mnt/user', 'brannock', 'pointers']],
      ['MediaPeer left 1 pointer file alone, such as Movies/Marrowfield Glass (2011)/Marrowfield.strm: not ours.', ['Movies/Marrowfield', 'Marrowfield.strm']],
      ['Cannot open C:\\Users\\brannock\\media\\film.mkv', ['Users', 'brannock', 'film.mkv']],
      ['Saved to ~/saves/clip.mkv and ./tmp/part', ['saves', 'clip', 'tmp/part']],
    ],
    'API key and token': [
      ['Emby refused api_key=9c1e77d0 for this call', ['9c1e77d0']],
      ['Jellyfin said token: 7b2f in the header', ['7b2f']],
      ['sent X-Emby-Token=f00dfeed1234 and was refused', ['f00dfeed1234']],
      ['Authorization failed for Bearer zq8X_n2', ['zq8X_n2']],
      ['password = "correct horse battery" was refused', ['correct horse', 'battery']],
      ['the key a3f9c2d17be04f6a8c1d2e3f4a5b6c7d is not valid', ['a3f9c2d17be04f6a8c1d2e3f4a5b6c7d']],
      ['short key 9c1e77d04b2a6f31 refused', ['9c1e77d04b2a6f31']],
      ['outbound Zk3mQ9vT1xLp7RwY2cB8nH4dJ6sF0gA5eK3uI9oP1qW is stale', ['Zk3mQ9vT1xLp7RwY2cB8nH4dJ6sF0gA5eK3uI9oP1qW']],
      ['guid 3f2a9c4e-1b7d-4e8a-9c2f-6d5e4b3a2c1f has no library', ['3f2a9c4e', '6d5e4b3a2c1f']],
    ],
    'name and title in quotes, item keys, emails': [
      ['Emby library "Gilded Attic Films" has no Guid', ['Gilded', 'Attic']],
      ['No pointer for movie:tmdb:91827364 or episode:tvdb:55501234:1:2', ['91827364', '55501234']],
      ['IMDb tt0133093 is not known', ['tt0133093']],
      ['mail sam.brannock@example.com bounced', ['sam.brannock', 'example.com']],
      ['mail sam@example.com bounced', ['sam@', 'example']],
    ],
  };

  for (const [kind, cases] of Object.entries(CASES)) {
    test(`a ${kind} does not survive`, () => {
      for (const [sentence, secrets] of cases) {
        const out = scrub(sentence, []);
        for (const secret of secrets) assert.ok(!out.toLowerCase().includes(secret.toLowerCase()), `${JSON.stringify(secret)} survived: ${out}`);
        assert.match(out, /\[removed\]/, sentence);
      }
    });
  }

  test('names and titles the store holds go, in any case, and so does every part of a path', () => {
    const known = ['alex', 'marrowfield glass (2011)', 'brannock media hall', 'copperline saints'];
    assert.equal(scrub("ALEX's MediaPeer: Brannock Media Hall answered 500 for Marrowfield Glass (2011).", known), `${GONE}'s MediaPeer: ${GONE} answered 500 for ${GONE}.`);
    assert.equal(scrub('Copperline Saints is unknown', known), `${GONE} is unknown`);
    assert.equal(scrub('alexandra is a different word', known), 'alexandra is a different word', 'only whole words');
  });

  test('plain sentences stay readable: state words, setting names and counts are kept', () => {
    for (const sentence of [
      '2 saved copies not handed to Radarr or Sonarr yet; MediaPeer tries again.',
      'Set MEDIAPEER_POINTER_ROOT and MEDIAPEER_POINTER_ROOT_ON_SERVER first.',
      'Emby refused the sign-in. Check the name and password.',
      'The token was refused.',
    ]) {
      assert.equal(scrub(sentence, []), sentence);
    }
  });

  test('one line, at most 300 characters, no backtick, no control characters', () => {
    const out = scrub(`line one\nLinked: no\r\n\u2028\u0007bell\u001b[0m${'word '.repeat(200)}\`tick`, []);
    assert.doesNotMatch(out, /[\u0000-\u001f\u2028`]/);
    assert.ok(out.length <= 300, String(out.length));
  });
});

// ---------- a full store, every field planted with something private

const FRIEND = 'Alex';
const ME = 'nas-Brannock';
const OWN_URL = 'http://192.168.40.17:8096';
const FRIEND_URL = 'http://100.71.3.9:8788';
const MOVIE_KEY = 'movie:tmdb:91827364';
const EP_KEY = 'episode:tvdb:55501234:1:2';
const LIB = { movies: 'f0c1d2e3b4a5968778695a4b3c2d1e0f', shows: '0e1d2c3b4a5968778695a4b3c2d1f0c1' };
const USER_ID = '5e8a1c2d3b4f40aa9e1d2c3b4a596877';
const movieRel = 'Movies/Marrowfield Glass (2011)/Marrowfield Glass (2011).strm';
const epRel = 'TV/Copperline Saints (2015)/Season 01/Copperline Saints (2015) - S01E02.strm';

const movie: Movie = { kind: 'movie', itemId: 'a1b2c3d4e5f60718293a4b5c6d7e8f90', title: 'Marrowfield Glass', year: 2011, ids: { tmdb: '91827364', imdb: 'tt4455667' }, dateAdded: '2026-11-02T10:00:00.000Z', isDisc: false, sizeBytes: 4e9, container: 'mkv', genres: ['Slowburn Noirwave'], officialRating: 'PG-13', rating: 7.1 };
const episode: Episode = { kind: 'episode', itemId: 'b2c3d4e5f60718293a4b5c6d7e8f90a1', series: { title: 'Copperline Saints', year: 2015, ids: { tvdb: '55501234' } }, season: 1, episode: 2, title: 'The Ninth Lantern', dateAdded: '2026-11-03T10:00:00.000Z', isDisc: false, container: 'mkv' };
const catalog = (name: string, kind: 'emby' | 'jellyfin', version: string): Catalog => ({
  server: { kind, name, version },
  takenAt: '2026-12-11T17:55:00.000Z',
  movies: [movie],
  episodes: [episode],
  shows: [{ ...episode.series, itemId: 'c3d4e5f60718293a4b5c6d7e8f90a1b2', genres: ['Harbourpunk'] }],
});
const pointers: PointerPlan[] = [
  { relPath: movieRel, itemKey: MOVIE_KEY, playUrl: `${FRIEND_URL}/play/${movie.itemId}`, mtime: '2026-11-02T10:00:00.000Z', item: movie, sources: [] },
  { relPath: epRel, itemKey: EP_KEY, playUrl: `${FRIEND_URL}/play/${episode.itemId}`, mtime: '2026-11-03T10:00:00.000Z', item: episode, sources: [] },
];
const dryRun: DryRun = { pointers, skipped: [{ item: { ...movie, title: 'Owned Duskwater Reel' }, reason: 'owned' }], counts: { movies: 1, episodes: 1, skipped: { owned: 1, duplicate: 0, 'disc-image': 0, 'no-provider-id': 0, 'special-season': 0, 'below-bar': 0 } } };
const SAM = asFriend({ name: FRIEND, url: FRIEND_URL, outboundToken: 'Zk3mQ9vT1xLp7RwY2cB8nH4dJ6sF0gA5eK3uI9oP1qW', inboundTokenHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' });
// A second friend, whose name and server name are as private as the first's.
const RILEY = asFriend({ id: '5a000002', name: 'Riley Quenby', url: 'http://100.71.3.44:8788', outboundToken: 'Qp8rT2vX5zB7nD1fH4jK6mL9sW3yA0cE5gI8uO2eR4t', inboundTokenHash: 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9' });
const RILEY_SERVER = 'Quenby Garage Rack';

const lastSync: SyncResult = {
  at: '2026-12-11T17:56:04.000Z',
  tookMs: 3240,
  own: { ok: false, error: `Emby library "Gilded Attic Films" has no Guid at ${OWN_URL}/emby/Library/VirtualFolders (api_key=9c1e77d0)` },
  friends: { [SAM.id]: { ok: false, error: `${FRIEND}'s MediaPeer: connect ETIMEDOUT 100.71.3.9:8788` }, [RILEY.id]: { ok: false, error: `${RILEY.name}'s MediaPeer: sent a catalog from ${RILEY_SERVER} this version does not understand` } },
  friend: { ok: false, error: `${FRIEND}'s MediaPeer: connect ETIMEDOUT 100.71.3.9:8788` },
  carry: { ok: false, error: 'Could not carry hearts for Marrowfield Glass from Brannock Media Hall: Sam has no access' },
  handoff: { handed: 0, kept: 0, failed: 2 },
  pointers: { ok: true, written: 0, rewritten: 0, removed: 0, refused: [{ relPath: epRel, reason: 'not written by MediaPeer' }], scanned: false },
  protect: { ok: false, error: `Alex Basement Box refused token=Zk3mQ9vT1xLp7RwY2cB8nH4dJ6sF0gA5eK3uI9oP1qW for ${USER_ID} at [fd7a:115c:a1e0::4]:8096` },
};
const saves: SaveRecord[] = [
  { itemKey: MOVIE_KEY, relPath: 'Movies/Marrowfield Glass (2011)/Marrowfield Glass (2011).mkv', reasons: ['hearted'], by: 'protected', createdAt: '2026-12-01T00:00:00.000Z', status: { state: 'saved', bytes: 4e9, savedAt: '2026-12-01T01:00:00.000Z', mtimeMs: 1764550800000 } },
  { itemKey: EP_KEY, relPath: 'TV/Copperline Saints (2015)/Season 01/Copperline Saints (2015) - S01E02.mkv', reasons: ['watching'], by: 'protected', createdAt: '2026-12-02T00:00:00.000Z', status: { state: 'copying', bytes: 1e8, total: 1e9 } },
  { itemKey: 'movie:tmdb:66554433', relPath: 'Movies/Lindenhall Overture (1994)/Lindenhall Overture (1994).mkv', reasons: [], by: 'manual', createdAt: '2026-12-03T00:00:00.000Z', status: { state: 'handed-over', bytes: 2e9, savedAt: '2026-12-03T01:00:00.000Z', handedAt: '2026-12-03T02:00:00.000Z', arr: 'Radarr', path: '/movies/Lindenhall Overture (1994)/Lindenhall Overture (1994).mkv' } },
  { itemKey: 'movie:tmdb:22113344', relPath: 'Movies/Saltmarsh Cadence (2003)/Saltmarsh Cadence (2003).mkv', reasons: ['watching'], by: 'protected', createdAt: '2026-12-04T00:00:00.000Z', status: { state: 'failed', error: `copy from ${FRIEND_URL} failed: ECONNRESET`, attempts: 2, retryAt: '2026-12-11T19:00:00.000Z' } },
];
const protectedTitles: ProtectedTitle[] = [{ itemKey: MOVIE_KEY, relPath: movieRel, reasons: ['hearted'] }];
const asks: Ask[] = [
  { itemKey: 'movie:tmdb:77665544', title: 'Velvet Orchard Requiem (1998)', reasons: ['hearted'], askedAt: '2026-12-10T00:00:00.000Z', sizeBytes: 3e9, state: 'open' },
  { itemKey: 'movie:tmdb:77665545', title: 'Quarry Bell Sonata (2001)', reasons: ['watching'], askedAt: '2026-12-09T00:00:00.000Z', state: 'failed', answeredAt: '2026-12-09T01:00:00.000Z', error: 'Radarr at http://radarr.brannock.lan:7878 said no' },
];
const carry: Carry = { itemKey: EP_KEY, fromItemId: 'd4e5f60718293a4b5c6d7e8f90a1b2c3', users: [{ userId: USER_ID, data: { favorite: true, played: false, playCount: 0, positionTicks: 1200, lastPlayed: '2026-12-10T20:00:00.000Z' } }], takenAt: '2026-12-11T00:00:00.000Z' };
const release: Release = { itemKey: 'episode:tvdb:55501234:1:3', releasedAt: '2026-12-11T00:00:00.000Z', position: 900 };
const removed: Removed = { itemKey: 'movie:tmdb:77665546', relPath: 'Movies/Lantern Moth Cantata (2003) [tmdbid-77665546]/Lantern Moth Cantata (2003).mkv', why: 'watched', removedAt: '2026-12-10T00:00:00.000Z' };

const STATE: Partial<State> = {
  setup: { state: 'linked', kind: 'emby', url: OWN_URL, serviceUser: { id: '6f7e8d9c0b1a2938475665748392a1b0', name: 'mediapeer-svc-Wexford', password: 'Hunter-Plover-2291', token: 'b7e1c2d3f4a5968778695a4b3c2d1e0f' }, sharedLibraryIds: [LIB.movies, LIB.shows], apiKey: 'c8d9e0f1a2b3c4d5e6f708192a3b4c5d' },
  friends: [SAM, RILEY],
  ownCatalog: catalog('Brannock Media Hall', 'emby', '4.10.2.0'),
  dryRun,
  lastSync,
  careSeen: 'fp:Marrowfield|hearted|5e8a1c2d',
  writeMode: { state: 'writing', movieLibraryId: LIB.movies, tvLibraryId: LIB.shows, onlyKeys: [MOVIE_KEY, EP_KEY] },
  scanDue: { [LIB.movies]: 'files-changed' },
  protectSettings: { hearted: true, watching: true, userIds: [USER_ID] },
  saveSettings: { enabled: true, mode: 'save', limitBytes: 5e11, freeFloor: 0.1, handoff: true, fillGaps: false },
  protectedTitles,
  login: { user: 'Sam', salt: '0a1b2c3d4e5f60718293a4b5c6d7e8f9', hash: 'ffeeddccbbaa99887766554433221100ffeeddccbbaa99887766554433221100' },
  sessions: [{ id: '1122334455667788990011223344556677889900112233445566778899001122', expiresAt: '2027-01-10T00:00:00.000Z' }],
  access: { tailscaleOnly: true },
  arr: { radarr: { url: 'http://[fd7a:115c:a1e0::4]:7878', key: 'd1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6', version: '5.14.0' }, sonarr: { url: 'http://sonarr.brannock.lan:8989', key: 'e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7', version: '4.0.10' }, saveRootOnArr: '/data/brannock-saves' },
};

// This MediaPeer's own name, addresses and folders: not in the store, private all the same.
const CONFIG = ['nas-Brannock', 'http://nas-brannock.tail9a8b.ts.net:8788', '/mnt/user/brannock/pointers', '/srv/brannock/pointers', '/mnt/user/brannock/saves', '/srv/brannock/saves', 'mediapeer-svc-Wexford'];

function plant(store: Store) {
  store.put(STATE);
  store.putFriendCatalog(SAM.id, catalog('Alex Basement Box', 'jellyfin', '10.11.5'));
  store.putFriendCatalog(RILEY.id, catalog(RILEY_SERVER, 'emby', '4.10.2.0'));
  store.changePointers(pointers.map((p) => ({ relPath: p.relPath, record: { relPath: p.relPath, itemKey: p.itemKey, playUrl: p.playUrl, mtime: p.mtime, writtenAt: '2026-12-11T00:00:00.000Z' } })), []);
  for (const r of saves) store.saves.put(r);
  for (const a of asks) store.asks.put(a);
  store.carries.put(carry);
  store.releases.put(release);
  store.removed.put(removed);
}

// Strings the details may hold although the store holds them too: the state words and the version numbers.
// The rest are the block's own words: "1 movies", "Radarr: set up", "2 saved copies".
const ALLOWED = new Set(['emby', 'jellyfin', '4.10.2.0', '10.11.5', 'linked', 'paired', 'writing', 'saved', 'save', 'hearted', 'watching', 'watched', 'kept', 'open', 'movie', 'movies', 'episode', 'radarr', 'sonarr']);

// Every string in the planted values, object keys that are not field names included, and every part of a path.
function strings(v: unknown, out = new Set<string>()): Set<string> {
  if (typeof v === 'string') {
    out.add(v);
    for (const part of v.split(/[\\/]+/)) if (part) out.add(part);
  } else if (Array.isArray(v)) v.forEach((x) => strings(x, out));
  else if (typeof v === 'object' && v !== null) {
    for (const [key, value] of Object.entries(v)) {
      if (!/^[A-Za-z]+$/.test(key)) out.add(key);
      strings(value, out);
    }
  }
  return out;
}

// The last sync's sentences are what gets scrubbed, so their plain words may stay; what is private in them is listed
// here, and the paths of the pointer files they name are in the store as pointers.
const FROM_SENTENCES = ['Riley Quenby', RILEY_SERVER, '/emby/Library/VirtualFolders', 'Gilded Attic Films', '9c1e77d0', '100.71.3.9', 'fd7a:115c:a1e0::4', 'Sam', 'Alex Basement Box', 'Zk3mQ9vT1xLp7RwY2cB8nH4dJ6sF0gA5eK3uI9oP1qW', 'Copperline Saints (2015) - S01E02.strm', 'Season 01'];

function leaks(details: string): string[] {
  const { lastSync: _sentences, ...stored } = STATE;
  const all = [...strings([stored, catalog('Alex Basement Box', 'jellyfin', '10.11.5'), catalog(RILEY_SERVER, 'emby', '4.10.2.0'), pointers, saves, asks, carry, release, removed, CONFIG]), ...FROM_SENTENCES];
  const lower = details.toLowerCase();
  const leaked = all.filter((s) => s.length >= 3 && !ALLOWED.has(s.toLowerCase()) && lower.includes(s.toLowerCase()));
  // A name shorter than 3 letters, such as Sam's, is checked as a word.
  return [...leaked, ...all.filter((s) => s.length < 3 && /^\p{L}+$/u.test(s) && new RegExp(`\\b${s}\\b`, 'i').test(details))];
}

function withStore(work: (store: Store) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-feedback-'));
  const store = openStore(dir);
  try {
    work(store);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('the details block from a full store', () => {
  test('holds the allowed facts', () => {
    withStore((store) => {
      plant(store);
      const details = feedbackDetails(store, { quickSeconds: 60, extra: CONFIG });
      const lines = details.split('\n');
      assert.match(lines[0]!, /^MediaPeer \d[\w.+-]* · Node \d+\.\d+\.\d+ · \w+$/);
      assert.deepEqual(lines.slice(1), [
        "Your server: Emby 4.10.2.0 · Friends' servers: Jellyfin 10.11.5, Emby 4.10.2.0",
        'Linked: yes · Friends: 2 (2 offline) · Write mode: on',
        'Radarr: set up · Sonarr: set up',
        'Quick check: every 60 s · Login: on · Tailscale only: on',
        'Last sync: 2026-12-11 17:56 UTC · took 3.2 s · 7 problems',
        `- Emby library ${GONE} has no Guid at ${GONE} (api_key=${GONE}`,
        `- ${GONE}'s MediaPeer: connect ETIMEDOUT ${GONE}`,
        `- ${GONE}'s MediaPeer: sent a catalog from ${GONE} this version does not understand`,
        `- Could not carry hearts for ${GONE} from ${GONE} has no access`,
        '- 2 saved copies not handed to Radarr or Sonarr yet; MediaPeer tries again.',
        `- MediaPeer left 1 pointer file alone, such as ${GONE}: not written by MediaPeer.`,
        `- ${GONE} refused token=${GONE} for ${GONE} at ${GONE}`,
        'Titles shown: 1 movies · 1 shows · 1 episodes',
        'Copies: 1 kept for good · 1 while hearted · 2 until watched',
        'Asks open: 1',
      ]);
    });
  });

  test('no store string outside the allow-list appears in it', () => {
    withStore((store) => {
      plant(store);
      assert.deepEqual(leaks(feedbackDetails(store, { quickSeconds: 60, extra: CONFIG })), []);
    });
  });

  test('an empty store: every fact says not yet or off', () => {
    withStore((store) => {
      const lines = feedbackDetails(store, { quickSeconds: 0, extra: [] }).split('\n').slice(1);
      assert.deepEqual(lines, [
        "Your server: not linked · Friends' servers: none",
        'Linked: no · Friends: none · Write mode: off',
        'Radarr: not set up · Sonarr: not set up',
        'Quick check: off · Login: off · Tailscale only: off',
        'Last sync: not yet',
        'Titles shown: 0 movies · 0 shows · 0 episodes',
        'Copies: 0 kept for good · 0 while hearted · 0 until watched',
        'Asks open: 0',
      ]);
    });
  });

  test('a version that is not a version number is not shown', () => {
    withStore((store) => {
      plant(store);
      store.putFriendCatalog(SAM.id, catalog('Alex Basement Box', 'jellyfin', 'Alex build http://100.71.3.9'));
      assert.match(feedbackDetails(store, { quickSeconds: 60, extra: [] }), /Friends' servers: Jellyfin unknown, Emby 4\.10\.2\.0/);
    });
  });
});

describe('GET /api/feedback/details', () => {
  test('answers the repo and the block, with nothing private in it, to a logged-in caller only', async () => {
    const peer = await startMediaPeer('nas-Brannock');
    try {
      plant(peer.store);
      assert.deepEqual((await peer.anon('GET', '/api/feedback/details')).body, { error: 'Log in first.', login: true });
      const res = await peer.call('GET', '/api/feedback/details');
      assert.equal(res.status, 200);
      assert.deepEqual(Object.keys(res.body).sort(), ['details', 'repo']);
      assert.equal(res.body.repo, 'scottie8392/mediapeer-app', 'the public repository, where anyone can file');
      assert.match(res.body.details, /^Your server: Emby 4\.10\.2\.0/m);
      assert.deepEqual(leaks(res.body.details), []);
      assert.ok(!res.body.details.includes('127.0.0.1'), 'nor this MediaPeer\'s own address');
    } finally {
      await peer.close();
    }
  });
});
