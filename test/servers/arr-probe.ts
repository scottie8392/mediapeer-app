// arr-probe.ts [emby|jellyfin]: can MediaPeer hand a file to Radarr and Sonarr on the test stack?
// Adds a movie and a series without searching, then has each import a 1-second clip from a folder outside its
// root folder with a ManualImport command (move). Automatic import would reject the clip as a sample.
// Prints the request bodies that worked, the command statuses seen, the time taken and where the files ended up,
// then scans one library on the media server to show the imported file arrives there.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

const kind = process.argv[2] ?? 'emby';
if (kind !== 'emby' && kind !== 'jellyfin') throw new Error('usage: arr-probe.ts [emby|jellyfin]');
const HERE = new URL('.', import.meta.url).pathname;
const CACHE = process.env.MEDIAPEER_TEST_CACHE ?? '/mnt/cachessd/projects/.mediapeer-test-cache';
const SCRATCH = process.env.MEDIAPEER_STEP3B_SCRATCH ?? '/mnt/cachessd/projects/.mediapeer-step3b-scratch';
const CLIP = join(CACHE, 'seed', 'clip.mkv');

type App = { url: string; apiKey: string; rootFolder: string };
const stack = JSON.parse(execFileSync('bash', [`${HERE}up.sh`, kind, 'arr'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim().split('\n').at(-1)!);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function arr(app: App, method: string, path: string, body?: unknown) {
  const res = await fetch(app.url + path, { method, headers: { 'X-Api-Key': app.apiKey, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text.slice(0, 500)}`);
  return text ? JSON.parse(text) : undefined;
}

// Runs a command and polls it every 250 ms; returns every status change with the time since the POST.
async function command(app: App, body: Record<string, unknown>) {
  const start = Date.now();
  const { id } = await arr(app, 'POST', '/api/v3/command', body);
  const seen: string[] = [];
  for (;;) {
    const c = await arr(app, 'GET', `/api/v3/command/${id}`);
    const line = `${c.status}${c.result ? ` (result ${c.result})` : ''}${c.message ? `: ${c.message}` : ''}`;
    if (seen.at(-1)?.split(' after ')[0] !== line) seen.push(`${line} after ${Date.now() - start} ms`);
    if (['completed', 'failed', 'aborted', 'cancelled', 'orphaned'].includes(c.status)) {
      return { status: c.status, seen, ms: Date.now() - start, duration: c.duration };
    }
    if (Date.now() - start > 120_000) throw new Error(`command ${body.name} still ${c.status} after 2 minutes`);
    await sleep(250);
  }
}

const auth = (token?: string) => `MediaBrowser Client="probe", Device="probe", DeviceId="probe", Version="1"${token ? `, Token="${token}"` : ''}`;
async function media(method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(stack.url + path, { method, headers: { [kind === 'emby' ? 'X-Emby-Authorization' : 'Authorization']: auth(token), 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
  const text = await res.text();
  return text ? JSON.parse(text) : undefined;
}

// Scans one library, then reports when the file at this path is first listed and when it has its ids
// (a Tmdb id for a movie, a Tvdb id on the series for an episode).
async function scannedIn(lib: string, type: string, path: string) {
  const login = await media('POST', '/Users/AuthenticateByName', undefined, { Username: stack.adminUser, Pw: stack.adminPassword });
  const get = async (q: Record<string, string>) => (await media('GET', `/Items?${new URLSearchParams({ userId: login.User.Id, Fields: 'Path,ProviderIds', ...q })}`, login.AccessToken)).Items;
  const id = stack.libraries.find((l: { name: string }) => l.name === lib).id;
  await media('POST', `/Items/${id}/Refresh?Recursive=true&MetadataRefreshMode=Default&ImageRefreshMode=Default&ReplaceAllMetadata=false&ReplaceAllImages=false`, login.AccessToken);
  const start = Date.now();
  const secs = () => ((Date.now() - start) / 1000).toFixed(1);
  let listed = '';
  let shownAs = '';
  while (Date.now() - start < 90_000) {
    const item = (await get({ ParentId: id, Recursive: 'true', IncludeItemTypes: type })).find((i: { Path?: string }) => i.Path === path);
    if (item) {
      const series = item.SeriesId ? (await get({ Ids: item.SeriesId }))[0] : undefined;
      shownAs = `"${item.Name}" ${JSON.stringify(item.ProviderIds)}${series ? ` in series "${series.Name}" ${JSON.stringify(series.ProviderIds)}` : ''}`;
      listed ||= `listed in ${lib} after ${secs()} s as ${shownAs}`;
      if ((series ?? item).ProviderIds?.[series ? 'Tvdb' : 'Tmdb']) return `${listed}; with ids after ${secs()} s as ${shownAs}`;
    }
    await sleep(500);
  }
  return listed ? `${listed}; still no ids after 90 s: ${shownAs}` : `NOT listed in ${lib} after 90 s`;
}

const incoming = mkdtempSync(join((mkdirSync(SCRATCH, { recursive: true }), SCRATCH), 'arr-probe-'));
const placeClip = (file: string) => (mkdirSync(dirname(file), { recursive: true }), copyFileSync(CLIP, file), file);

try {
  console.log(`# arr-probe on ${kind}, ${new Date().toISOString()}`);

  // Radarr
  const radarr: App = stack.radarr;
  const status = await arr(radarr, 'GET', '/api/v3/system/status');
  const profile = (await arr(radarr, 'GET', '/api/v3/qualityprofile'))[0];
  const addMovie = { title: 'Inception', tmdbId: 27205, qualityProfileId: profile.id, rootFolderPath: radarr.rootFolder, monitored: true, minimumAvailability: 'released', addOptions: { searchForMovie: false } };
  const movie = await arr(radarr, 'POST', '/api/v3/movie', addMovie);
  console.log(`\n## Radarr ${status.version}\nPOST /api/v3/movie ${JSON.stringify(addMovie)}\n-> id ${movie.id}, path ${movie.path}, hasFile ${movie.hasFile} (quality profile ${profile.id} is "${profile.name}")`);

  const movieSrc = placeClip(join(incoming, 'movie', 'Inception.2010', 'Inception (2010).mkv'));
  const movieCandidates = await arr(radarr, 'GET', `/api/v3/manualimport?${new URLSearchParams({ folder: dirname(movieSrc), filterExistingFiles: 'false' })}`);
  const mc = movieCandidates[0];
  console.log(`GET /api/v3/manualimport?folder=<dir>&filterExistingFiles=false -> ${movieCandidates.length} file(s); movie ${mc.movie?.id}, quality ${JSON.stringify(mc.quality)}, languages ${JSON.stringify(mc.languages)}, rejections ${JSON.stringify(mc.rejections)}`);
  const importMovie = { name: 'ManualImport', importMode: 'move', files: [{ path: movieSrc, movieId: movie.id, quality: mc.quality, languages: mc.languages }] };
  const mr = await command(radarr, importMovie);
  const imported = await arr(radarr, 'GET', `/api/v3/movie/${movie.id}`);
  const movieDest = imported.movieFile?.path;
  console.log(`POST /api/v3/command ${JSON.stringify(importMovie)}\n-> ${mr.seen.join(' -> ')}\n-> ${mr.status} in ${mr.ms} ms from the POST (the command's own duration ${mr.duration})`);
  console.log(`final: hasFile ${imported.hasFile}, ${movieDest}; on disk ${movieDest ? existsSync(movieDest) : false}; source still there ${existsSync(movieSrc)}, its folder still there ${existsSync(dirname(movieSrc))}`);
  if (movieDest) console.log(`folder now holds ${JSON.stringify(readdirSync(dirname(movieDest)))}\nmedia server: ${await scannedIn('Movies', 'Movie', movieDest)}`);

  // Sonarr
  const sonarr: App = stack.sonarr;
  const sstatus = await arr(sonarr, 'GET', '/api/v3/system/status');
  const sprofile = (await arr(sonarr, 'GET', '/api/v3/qualityprofile'))[0];
  const addSeries = { title: 'Lost', tvdbId: 73739, qualityProfileId: sprofile.id, rootFolderPath: sonarr.rootFolder, monitored: true, seasonFolder: true, addOptions: { monitor: 'none', searchForMissingEpisodes: false, searchForCutoffUnmetEpisodes: false } };
  const series = await arr(sonarr, 'POST', '/api/v3/series', addSeries);
  console.log(`\n## Sonarr ${sstatus.version}\nPOST /api/v3/series ${JSON.stringify(addSeries)}\n-> id ${series.id}, path ${series.path}, monitored ${series.monitored}`);
  const t = Date.now();
  let episodes: { id: number; seasonNumber: number; episodeNumber: number; monitored: boolean }[] = [];
  while (!episodes.length && Date.now() - t < 60_000) {
    episodes = await arr(sonarr, 'GET', `/api/v3/episode?seriesId=${series.id}`);
    if (!episodes.length) await sleep(250);
  }
  const ep = episodes.find((e) => e.seasonNumber === 1 && e.episodeNumber === 1)!;
  console.log(`GET /api/v3/episode?seriesId=${series.id} -> ${episodes.length} episodes after ${Date.now() - t} ms (the add runs a RefreshSeries), ${episodes.filter((e) => e.monitored).length} monitored; S01E01 is episode ${ep.id}`);

  const epSrc = placeClip(join(incoming, 'tv', 'Lost.S01E01', 'Lost (2004) - S01E01.mkv'));
  const epCandidates = await arr(sonarr, 'GET', `/api/v3/manualimport?${new URLSearchParams({ folder: dirname(epSrc), filterExistingFiles: 'false' })}`);
  const ec = epCandidates[0];
  console.log(`GET /api/v3/manualimport?folder=<dir>&filterExistingFiles=false -> ${epCandidates.length} file(s); series ${ec.series?.id}, episodes ${JSON.stringify(ec.episodes?.map((e: { id: number }) => e.id))}, quality ${JSON.stringify(ec.quality)}, languages ${JSON.stringify(ec.languages)}, rejections ${JSON.stringify(ec.rejections)}`);
  const importEpisode = { name: 'ManualImport', importMode: 'move', files: [{ path: epSrc, seriesId: series.id, episodeIds: [ep.id], quality: ec.quality, languages: ec.languages }] };
  const er = await command(sonarr, importEpisode);
  const files = await arr(sonarr, 'GET', `/api/v3/episodefile?seriesId=${series.id}`);
  const epDest = files[0]?.path;
  console.log(`POST /api/v3/command ${JSON.stringify(importEpisode)}\n-> ${er.seen.join(' -> ')}\n-> ${er.status} in ${er.ms} ms from the POST (the command's own duration ${er.duration})`);
  console.log(`final: ${files.length} episode file(s), ${epDest}; on disk ${epDest ? existsSync(epDest) : false}; source still there ${existsSync(epSrc)}, its folder still there ${existsSync(dirname(epSrc))}`);
  if (epDest) console.log(`folder now holds ${JSON.stringify(readdirSync(dirname(epDest)))}, series folder ${JSON.stringify(readdirSync(dirname(dirname(epDest))))}\nmedia server: ${await scannedIn('Shows', 'Episode', epDest)}`);

  const guard = readFileSync(join(CACHE, 'run', kind, 'pid'), 'utf8').trim();
  const peak = Number(readFileSync(`/sys/fs/cgroup/browser-safe-herdr/browser/runs/run-${guard}/memory.peak`, 'utf8')) / 2 ** 20;
  console.log(`\nmemory group peak of the whole run (${kind}, Radarr, Sonarr): ${peak.toFixed(0)} MB`);
} finally {
  execFileSync('bash', [`${HERE}down.sh`, kind], { stdio: 'inherit' });
  rmSync(incoming, { recursive: true, force: true });
}
