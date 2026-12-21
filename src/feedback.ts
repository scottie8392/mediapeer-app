import { readFileSync } from 'node:fs';
import { KIND_NAME } from './domain.ts';
import type { CopyKind, ServerKind } from './domain.ts';
import { copyKind } from './keeper.ts';
import { showKeyOf } from './plan.ts';
import { friendCatalogs } from './store.ts';
import type { Store } from './store.ts';
import { friendOnline, problems, shownPointers } from './view.ts';

// Send feedback (docs/feedback.md): the page opens a prefilled GitHub issue in the user's own browser. MediaPeer sends
// nothing itself. The details block is built here, from the facts below and nothing else.

export const FEEDBACK_REPO = 'scottie8392/mediapeer-app';
export const isRepo = (v: string): boolean => /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(v);

const VERSION = (() => {
  try {
    return safeVersion(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  } catch {
    return 'unknown';
  }
})();

// While MediaPeer is in beta (any version before 1.0, such as 0.6.0 or 0.5.0-beta.18), the page offers testers ways
// to start fresh (web/replay.js). At 1.0 this is false, and the page drops them.
export const IN_BETA = /^0\./.test(VERSION) || VERSION.includes('beta');

// Everything the details block can say. Each field is a word, a number or a version number; only the problem
// sentences carry text from outside, and they go through scrub first.
export type Facts = {
  mediapeer: string;
  node: string;
  os: string;
  server: { kind: ServerKind; version: string } | null;
  // Each friend's server, once their catalog has been read, and whether the last sync reached them; no names.
  friends: { server: { kind: ServerKind; version: string } | null; online: boolean | null }[];
  linked: boolean;
  writing: boolean;
  radarr: boolean;
  sonarr: boolean;
  quickSeconds: number;
  login: boolean;
  tailscaleOnly: boolean;
  lastSync: { at: string; tookMs?: number; problems: string[] } | null;
  titles: { movies: number; shows: number; episodes: number };
  copies: Record<CopyKind, number>;
  asksOpen: number;
};

// extra: strings from outside the store that are private too (this MediaPeer's name, its addresses and folders).
export function feedbackDetails(store: Store, opts: { quickSeconds: number; extra: (string | undefined)[] }): string {
  return detailsText(feedbackFacts(store, opts.quickSeconds, privateStrings(store, opts.extra)));
}

export function feedbackFacts(store: Store, quickSeconds: number, known: Known): Facts {
  const [setup, friends, lastSync, writeMode, arr] = [store.get('setup'), store.get('friends'), store.get('lastSync'), store.get('writeMode'), store.get('arr')];
  const own = store.get('ownCatalog')?.server;
  const shown = shownPointers(store.get('dryRun'), writeMode);
  const copies: Record<CopyKind, number> = { forever: 0, hearted: 0, watching: 0 };
  for (const r of store.saves.all()) if (r.status.state !== 'removing') copies[copyKind(r)]++;
  return {
    mediapeer: VERSION,
    node: safeVersion(process.versions.node),
    os: process.platform,
    server: setup.state === 'linked' ? { kind: setup.kind, version: own?.kind === setup.kind ? safeVersion(own.version) : 'unknown' } : null,
    friends: friends.map((f) => {
      const theirs = store.friendCatalog(f.id)?.server;
      return { server: theirs ? { kind: theirs.kind === 'jellyfin' ? 'jellyfin' : 'emby', version: safeVersion(theirs.version) } : null, online: friendOnline(lastSync, f.id) };
    }),
    linked: setup.state === 'linked',
    writing: writeMode.state === 'writing',
    radarr: arr.radarr !== undefined,
    sonarr: arr.sonarr !== undefined,
    quickSeconds,
    login: store.get('login') !== null,
    tailscaleOnly: store.get('access').tailscaleOnly,
    lastSync: lastSync
      ? { at: lastSync.at, ...(lastSync.tookMs !== undefined && { tookMs: lastSync.tookMs }), problems: problems(lastSync).slice(0, MAX_PROBLEMS).map((p) => scrub(p, known)) }
      : null,
    titles: {
      movies: shown.filter((p) => p.item.kind === 'movie').length,
      shows: new Set(shown.flatMap((p) => (p.item.kind === 'episode' ? [showKeyOf(p.itemKey)] : []))).size,
      episodes: shown.filter((p) => p.item.kind === 'episode').length,
    },
    copies,
    asksOpen: store.asks.all().filter((a) => a.state === 'open').length,
  };
}

const MAX_PROBLEMS = 8;
const onOff = (v: boolean) => (v ? 'on' : 'off');
const yesNo = (v: boolean) => (v ? 'yes' : 'no');
const n = (v: number) => v.toLocaleString('en-US');
const COPY_NAME: Record<CopyKind, string> = { forever: 'kept for good', hearted: 'while hearted', watching: 'until watched' };

export function detailsText(f: Facts): string {
  const server = (s: Facts['server'], none: string) => (s ? `${KIND_NAME[s.kind]} ${s.version}` : none);
  const sync = f.lastSync;
  const took = sync?.tookMs === undefined ? '' : ` · took ${sync.tookMs < 10_000 ? (sync.tookMs / 1000).toFixed(1) : n(Math.round(sync.tookMs / 1000))} s`;
  const when = sync ? `${sync.at.slice(0, 10)} ${sync.at.slice(11, 16)} UTC` : '';
  const problems = !sync ? [] : sync.problems.length === 0 ? [] : sync.problems.map((p) => `- ${p}`);
  const theirs = f.friends.length ? f.friends.map((x) => server(x.server, 'not known')).join(', ') : 'none';
  // "2 (1 online, 1 not checked)": how many friends, and how many of them the last sync reached.
  const states = ([[true, 'online'], [false, 'offline'], [null, 'not checked']] as const).flatMap(([online, word]) => {
    const many = f.friends.filter((x) => x.online === online).length;
    return many ? [`${many} ${word}`] : [];
  });
  return [
    `MediaPeer ${f.mediapeer} · Node ${f.node} · ${f.os}`,
    `Your server: ${server(f.server, 'not linked')} · Friends' servers: ${theirs}`,
    `Linked: ${yesNo(f.linked)} · Friends: ${f.friends.length ? `${f.friends.length} (${states.join(', ')})` : 'none'} · Write mode: ${onOff(f.writing)}`,
    `Radarr: ${f.radarr ? 'set up' : 'not set up'} · Sonarr: ${f.sonarr ? 'set up' : 'not set up'}`,
    `Quick check: ${f.quickSeconds > 0 ? `every ${n(f.quickSeconds)} s` : 'off'} · Login: ${onOff(f.login)} · Tailscale only: ${onOff(f.tailscaleOnly)}`,
    sync ? `Last sync: ${when}${took} · ${sync.problems.length === 0 ? 'no problems' : `${sync.problems.length} ${sync.problems.length === 1 ? 'problem' : 'problems'}`}` : 'Last sync: not yet',
    ...problems,
    `Titles shown: ${n(f.titles.movies)} movies · ${n(f.titles.shows)} shows · ${n(f.titles.episodes)} episodes`,
    `Copies: ${(Object.keys(COPY_NAME) as CopyKind[]).map((k) => `${n(f.copies[k])} ${COPY_NAME[k]}`).join(' · ')}`,
    `Asks open: ${n(f.asksOpen)}`,
  ].join('\n');
}

// A version as servers and Node write them, such as 4.10.2.0 or 22.18.0; anything else is not shown.
function safeVersion(v: unknown): string {
  return typeof v === 'string' && /^v?\d[\w.+-]{0,31}$/.test(v) ? v : 'unknown';
}

// ---------- the scrub

// Strings the store holds, lowercased, longest first: names, titles, addresses, keys, ids. Any of them in a problem
// sentence is removed, whatever it is.
export type Known = string[];

// Words the store holds that only name a state or a kind, such as "saved" or "emby": they stay in a sentence.
const STATE_WORDS = new Set(
  [
    'needs-server', 'linked', 'emby', 'jellyfin', 'unpaired', 'code-issued', 'paired', 'dry-run', 'writing', 'movie', 'episode', 'show', 'hearted',
    'watching', 'queued', 'copying', 'waiting-space', 'failed', 'saved', 'removing', 'handed-over', 'kept', 'protected', 'manual', 'forever',
    'friend-lost', 'file-changed', 'save', 'ask', 'open', 'yes', 'done', 'expired', 'folder-added', 'files-changed', 'radarr', 'sonarr', 'owned',
    'duplicate', 'disc-image', 'no-provider-id', 'special-season', 'tmdb', 'tvdb', 'imdb', 'unknown', 'movies', 'tvshows', 'mixed',
    'watched', 'unplayed', 'stream-instead', 'unhearted', 'asked',
  ],
);

// Names count from 2 characters; any other store string from 3, so a title such as "It" does not take every "it" out.
// The last sync's own words are what gets scrubbed, so they are not store strings here; the paths in it are.
export function privateStrings(store: Store, extra: (string | undefined)[]): Known {
  const found = new Set<string>();
  const lastSync = store.get('lastSync');
  const sentences = new Set(lastSync ? stringsIn(lastSync) : []);
  for (const { relPath } of lastSync?.pointers?.ok ? lastSync.pointers.refused : []) sentences.delete(relPath);
  const add = (s: string, min: number) => {
    if (sentences.has(s)) return;
    const t = s.trim().toLowerCase();
    if (t.length >= min && !STATE_WORDS.has(t)) found.add(t);
    if (/[\\/]/.test(t)) for (const part of t.split(/[\\/]+/)) add(part, 3);
  };
  for (const s of stringsIn(store.contents())) add(s, 3);
  const setup = store.get('setup');
  const names = [
    ...store.get('friends').map((f) => f.name),
    setup.state === 'linked' ? setup.serviceUser.name : undefined,
    store.get('ownCatalog')?.server.name,
    ...friendCatalogs(store).map((c) => c.server.name),
    store.get('login')?.user,
    ...extra,
  ];
  for (const name of names) if (name) add(name, 2);
  return [...found].sort((a, b) => b.length - a.length);
}

// Every string in a value, and every object key that is not a field name (a library id as a key, say).
function stringsIn(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const x of v) stringsIn(x, out);
  else if (typeof v === 'object' && v !== null) {
    for (const [key, value] of Object.entries(v)) {
      if (!/^[A-Za-z]+$/.test(key)) out.push(key);
      stringsIn(value, out);
    }
  }
  return out;
}

const GONE = '\u0001';
const around = (s: string) => new RegExp(`(?<![\\p{L}\\p{N}])${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'giu');

// What looks private in any sentence, whatever the store holds, and what takes its place. Order matters: a whole
// URL or path goes before the address inside it.
const PATTERNS: [RegExp, string][] = [
  // api_key=..., token: ..., Bearer ...: the word stays, the value goes
  [/\b(api[_-]?key|access[_-]?token|x-(?:emby|mediabrowser)-token|token|password|passwd|secret)(\s*[=:]\s*)(?:"[^"]*"|\S+)/gi, `$1$2${GONE}`],
  [/\b(bearer|basic)\s+\S+/gi, `$1 ${GONE}`],
  // anything in double quotes or backticks: a library name, a server's own words
  [/"[^"]*"|“[^”]*”|`[^`]*`/g, GONE],
  [/[^\s@]+@[^\s@]+/g, GONE],
  // item keys and IMDb ids, such as movie:tmdb:603 or tt0133093
  [/\b(?:movie|episode|show):[\w.:-]+/gi, GONE],
  [/\btt\d{5,}\b/gi, GONE],
  // paths and URLs: a run of anything with a slash or backslash in it
  [/\S*[\\/]\S*/g, GONE],
  // IPv6, also bracketed, with a zone or a port; then IPv4
  [/(?<![\w:])\[?[0-9a-f]*:[0-9a-f]*:[0-9a-f:.]*(?:%[\w.]+)?\]?(?::\d{1,5})?/gi, GONE],
  [/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?\b/g, GONE],
  // host:port and host names, such as radarr:7878 or nas.local
  [/\b[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?:\d{2,5}\b/gi, GONE],
  [/\b(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]\b/gi, GONE],
  // keys and tokens: long hex, or a long run of letters, digits, - and _ with a digit or both cases in it (not a
  // setting's name, such as MEDIAPEER_POINTER_ROOT_ON_SERVER)
  [/\b[0-9a-f]{16,}\b/gi, GONE],
  [/(?<![\w-])(?=[A-Za-z_-]*\d)[\w-]{24,}/g, GONE],
  [/(?<![\w-])(?=[a-z0-9_-]*[A-Z])(?=[A-Z0-9_-]*[a-z])[\w-]{24,}/g, GONE],
];

// One problem sentence with everything that could be private replaced by [removed]: every store string (names,
// titles, addresses, keys), then anything that looks like a URL, IP address, path, key or token. One line, at most 300
// characters, never a backtick (the details sit in a code block on GitHub).
export function scrub(sentence: string, known: Known): string {
  let out = sentence.slice(0, 2000).replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ');
  const lower = out.toLowerCase();
  for (const s of known) if (lower.includes(s)) out = out.replace(around(s), GONE);
  for (const [pattern, instead] of PATTERNS) out = out.replace(pattern, instead);
  out = out.replace(new RegExp(`${GONE}(?:[\\s,;:'"()\\[\\]]*${GONE})*`, 'g'), '[removed]').replace(/`/g, "'").replace(/\s+/g, ' ').trim();
  return out.length > 300 ? `${out.slice(0, 299)}…` : out;
}
