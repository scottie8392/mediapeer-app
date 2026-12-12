// refresh-probe.ts <emby|jellyfin>: what does a per-library refresh pick up on the test server?
// Each step changes MediaPeer-like files, plants a control title in the same library's own folder and a
// sentinel title in Family, refreshes one library with POST /Items/{id}/Refresh, waits for the control,
// and reports whether the change was picked up and whether Family was scanned too.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { authenticate } from '../../src/mediaserver.ts';

const kind = process.argv[2];
if (kind !== 'emby' && kind !== 'jellyfin') throw new Error('usage: refresh-probe.ts <emby|jellyfin>');
const HERE = new URL('.', import.meta.url).pathname;
const CACHE = process.env.MEDIAPEER_TEST_CACHE ?? '/mnt/cachessd/projects/.mediapeer-test-cache';
const SCRATCH = process.env.MEDIAPEER_STEP2_SCRATCH ?? '/mnt/cachessd/projects/.mediapeer-step2-scratch';
const WAIT_MS = 90_000;

const server = JSON.parse(execFileSync('bash', [`${HERE}up.sh`, kind], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim().split('\n').at(-1)!);
const admin = await authenticate(server, server.adminUser, server.adminPassword);
const headers = { 'X-Emby-Token': admin.token, Authorization: `MediaBrowser Client="probe", Device="probe", DeviceId="probe", Version="1", Token="${admin.token}"`, 'Content-Type': 'application/json' };
const call = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(server.url + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
  const text = await res.text();
  return text ? JSON.parse(text) : undefined;
};
const libId = (name: string): string => server.libraries.find((l: { name: string }) => l.name === name).id;
const media = join(CACHE, 'run', kind, 'media');
const root = mkdtempSync(join((mkdirSync(SCRATCH, { recursive: true }), SCRATCH), `probe-${kind}-`));

const paths = async (): Promise<string[]> =>
  (await call('GET', `/Items?Recursive=true&IncludeItemTypes=Movie,Episode&Fields=Path&UserId=${admin.userId}`)).Items.map((i: { Path?: string }) => i.Path ?? '');
const has = async (part: string) => (await paths()).some((p) => p.includes(part));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(probe: () => Promise<boolean>, ms = WAIT_MS): Promise<number | undefined> {
  const start = Date.now();
  for (; Date.now() - start < ms; await sleep(500)) if (await probe()) return Date.now() - start;
  return undefined;
}

const strm = (file: string) => {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, 'http://127.0.0.1:9/probe\n');
};
const movieFile = (dir: string, title: string, tmdb: number) => join(dir, `${title} (2001) [tmdbid-${tmdb}]`, `${title} (2001).strm`);
const which = (lib: string): Record<string, string> => (kind === 'emby' ? { Id: libId(lib) } : { Name: lib });
const addPath = (lib: string, path: string) => call('POST', '/Library/VirtualFolders/Paths?refreshLibrary=false', { ...which(lib), PathInfo: { Path: path } });
const removePath = (lib: string, path: string) =>
  call('DELETE', `/Library/VirtualFolders/Paths?${new URLSearchParams({ ...which(lib), Path: path, refreshLibrary: 'false' })}`);
const refreshLibrary = (lib: string) =>
  call('POST', `/Items/${libId(lib)}/Refresh?Recursive=true&MetadataRefreshMode=Default&ImageRefreshMode=Default&ReplaceAllMetadata=false&ReplaceAllImages=false`);
const refreshAll = () => call('POST', '/Library/Refresh');

type Row = { step: string; refresh: string; picked: boolean; seconds: string; familyScanned: boolean };
const rows: Row[] = [];
let n = 0;

async function step(step: string, lib: 'Movies' | 'Shows', change: () => Promise<void>, picked: () => Promise<boolean>, refresh: 'library' | 'all' = 'library') {
  n++;
  await change();
  const control = lib === 'Movies' ? `Control ${n}` : `Control Show ${n}`;
  if (lib === 'Movies') strm(movieFile(join(media, 'Movies'), control, 90000 + n));
  else strm(join(media, 'Shows', `${control} (2001) [tvdbid-${90000 + n}]`, 'Season 01', `${control} (2001) - S01E01.strm`));
  strm(movieFile(join(media, 'Family'), `Sentinel ${n}`, 91000 + n));
  await (refresh === 'library' ? refreshLibrary(lib) : refreshAll());
  const controlAt = await waitUntil(() => has(control));
  if (controlAt === undefined) throw new Error(`${step}: the control title never appeared; the refresh did not run`);
  const at = await waitUntil(picked, 15_000);
  rows.push({ step, refresh: refresh === 'library' ? `POST /Items/${lib}/Refresh` : 'POST /Library/Refresh', picked: at !== undefined, seconds: ((controlAt + (at ?? 0)) / 1000).toFixed(1), familyScanned: await has(`Sentinel ${n}`) });
  console.error(JSON.stringify(rows.at(-1)));
}

try {
  const movies = join(root, 'Movies');
  const tv = join(root, 'TV');
  const inception = movieFile(movies, 'Inception', 27205);
  const up = movieFile(movies, 'Up', 14160);
  const lost = (ep: string) => join(tv, 'Lost (2004) [tvdbid-73739]', 'Season 01', `Lost (2004) - ${ep}.strm`);

  await step('movie in a newly added path', 'Movies', async () => (strm(inception), addPath('Movies', movies)), () => has('Inception (2001)'));
  if (!(await has('Inception (2001)'))) await step('same path, after a global refresh', 'Movies', async () => {}, () => has('Inception (2001)'), 'all');
  await step('new movie folder in a known path', 'Movies', async () => strm(up), () => has('Up (2001)'));
  await step('movie folder deleted from a known path', 'Movies', async () => rmSync(join(inception, '..'), { recursive: true }), async () => !(await has('Inception (2001)')));
  await step('path removed from the library', 'Movies', () => removePath('Movies', movies), async () => !(await has('Up (2001)')));
  if (await has('Up (2001)')) await step('removed path, after a global refresh', 'Movies', async () => {}, async () => !(await has('Up (2001)')), 'all');

  await step('series in a newly added path', 'Shows', async () => (strm(lost('S01E01')), addPath('Shows', tv)), () => has('Lost (2004) - S01E01'));
  if (!(await has('Lost (2004) - S01E01'))) await step('same path, after a global refresh', 'Shows', async () => {}, () => has('Lost (2004) - S01E01'), 'all');
  await step('new episode in a known series', 'Shows', async () => strm(lost('S01E02')), () => has('Lost (2004) - S01E02'));
  await step('episode deleted', 'Shows', async () => rmSync(lost('S01E01')), async () => !(await has('Lost (2004) - S01E01')));
  await step('path removed from the library', 'Shows', () => removePath('Shows', tv), async () => !(await has('Lost (2004) - S01E02')));
  if (await has('Lost (2004) - S01E02')) await step('removed path, after a global refresh', 'Shows', async () => {}, async () => !(await has('Lost (2004) - S01E02')), 'all');
  await step('nothing changed, global refresh for comparison', 'Movies', async () => {}, async () => true, 'all');

  const version = (await call('GET', '/System/Info/Public')).Version;
  console.log(`${kind} ${version}`);
  console.log('| Step | Refresh | Picked up | Seconds | Family scanned too |\n|---|---|---|---|---|');
  for (const r of rows) console.log(`| ${r.step} | ${r.refresh} | ${r.picked ? 'yes' : 'no'} | ${r.seconds} | ${r.familyScanned ? 'yes' : 'no'} |`);
} finally {
  execFileSync('bash', [`${HERE}down.sh`, kind], { stdio: 'inherit' });
  rmSync(root, { recursive: true, force: true });
}
