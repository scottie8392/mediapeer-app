// playing-probe.ts <emby|jellyfin>: what the server does when a player is part way through an item and that item goes,
// the way MediaPeer's pointer went once the saved copy was scanned in ("What About Bob?", owner, 2026-12-20), and when
// a second item of the same title appears beside it, as the saved copy did. An admin "plays" the way an app does
// (POST /Sessions/Playing, Progress, Stopped). With MediaPeer's API key it reads GET /Sessions and each item's user data
// at every step.
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { authenticate } from '../../src/mediaserver.ts';

const kind = process.argv[2];
if (kind !== 'emby' && kind !== 'jellyfin') throw new Error('usage: playing-probe.ts <emby|jellyfin>');
const HERE = new URL('.', import.meta.url).pathname;
const MINUTE = 600_000_000;

const server = JSON.parse(execFileSync('bash', [`${HERE}up.sh`, kind], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim().split('\n').at(-1)!);
const admin = await authenticate(server, server.adminUser, server.adminPassword);
const as = (token: string, device = 'probe') => ({ 'X-Emby-Token': token, Authorization: `MediaBrowser Client="probe", Device="${device}", DeviceId="${device}", Version="1", Token="${token}"`, 'Content-Type': 'application/json' });
const call = async (token: string, method: string, path: string, body?: unknown, device?: string): Promise<{ status: number; json: any }> => {
  const res = await fetch(server.url + path, { method, headers: as(token, device), body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = text;
  }
  return { status: res.status, json };
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

try {
  await call(admin.token, 'POST', '/Auth/Keys?App=Probe');
  const key = (await call(admin.token, 'GET', '/Auth/Keys')).json.Items.find((k: { AppName: string }) => k.AppName === 'Probe').AccessToken as string;
  const version = (await call(key, 'GET', '/System/Info/Public')).json.Version;
  const folders = (await call(key, 'GET', '/Library/VirtualFolders')).json as { Name: string; Locations: string[] }[];
  const moviesDir = folders.find((f) => f.Name === 'Movies')!.Locations[0]!;
  const items = async () => (await call(key, 'GET', '/Items?Recursive=true&IncludeItemTypes=Movie&Fields=Path')).json.Items as { Id: string; Name: string; Path: string }[];
  const idle = async () => ((await call(key, 'GET', '/ScheduledTasks')).json as { Key: string; State: string }[]).find((t) => t.Key === 'RefreshLibrary')?.State === 'Idle';
  const scan = async () => {
    await call(key, 'POST', '/Library/Refresh');
    await sleep(1500);
    while (!(await idle())) await sleep(500);
  };
  const userData = async (id: string) => {
    const one = await call(key, 'GET', `/Users/${admin.userId}/Items/${id}`);
    if (one.status !== 200) return `HTTP ${one.status}`;
    const { Played, PlaybackPositionTicks, PlayCount } = one.json.UserData ?? {};
    return JSON.stringify({ Played, minutes: Math.round((PlaybackPositionTicks ?? 0) / MINUTE), PlayCount, RunTimeTicks: one.json.RunTimeTicks ?? null });
  };
  const nowPlaying = async () => {
    const sessions = (await call(key, 'GET', '/Sessions')).json as { UserId?: string; DeviceId?: string; NowPlayingItem?: { Id: string }; PlayState?: { MediaSourceId?: string; PositionTicks?: number } }[];
    return JSON.stringify(sessions.filter((s) => s.NowPlayingItem).map((s) => ({ device: s.DeviceId, item: s.NowPlayingItem!.Id, source: s.PlayState?.MediaSourceId, minutes: Math.round((s.PlayState?.PositionTicks ?? 0) / MINUTE) })));
  };
  const report = (what: 'Playing' | 'Playing/Progress' | 'Playing/Stopped', id: string, minutes: number) =>
    call(admin.token, 'POST', `/Sessions/${what}`, { ItemId: id, MediaSourceId: id, PositionTicks: minutes * MINUTE, PlaySessionId: `probe-${id}`, CanSeek: true, IsPaused: false, PlayMethod: 'DirectStream' });

  // .strm movies, as MediaPeer writes a pointer: one that stays, one paused and played again, one deleted part way, and
  // one that a second item of the same title (TMDB id) joins part way.
  const movie = (name: string) => {
    const dir = join(moviesDir, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${name.replace(/ \[.*/, '')}.strm`), 'http://127.0.0.1:9/play\n');
    return dir;
  };
  const made = ['Stays (1991)', 'Goes (1991)', 'Paused (1991)', 'Bob (1991) [tmdbid-10276]'].map(movie);
  await scan();
  const byName = async (name: string) => (await items()).find((i) => i.Path.includes(name));
  console.log(`${kind} ${version}, an admin playing with a token, read with an API key`);
  console.log('| Step | Item | Status | GET /Sessions now playing | User data on the item |\n|---|---|---|---|---|');
  const row = async (step: string, id: string, status: number | string) => console.log(`| ${step} | ${id} | ${status} | ${await nowPlaying()} | ${await userData(id)} |`);

  const stays = (await byName('Stays'))!.Id;
  await row('Playing at 0 min', stays, (await report('Playing', stays, 0)).status);
  await row('Progress at 15 min', stays, (await report('Playing/Progress', stays, 15)).status);
  await row('Stopped at 99 min', stays, (await report('Playing/Stopped', stays, 99)).status);

  // Paused at 15 minutes (the position written as the server keeps it), then played again and stopped at the end.
  const paused = (await byName('Paused'))!.Id;
  await row('Playing at 0 min', paused, (await report('Playing', paused, 0)).status);
  await row('Position 15 min written', paused, (await call(key, 'POST', `/Users/${admin.userId}/Items/${paused}/UserData`, { PlaybackPositionTicks: 15 * MINUTE })).status);
  await row('Playing at 15 min', paused, (await report('Playing', paused, 15)).status);
  await row('Stopped at 99 min', paused, (await report('Playing/Stopped', paused, 99)).status);

  const goes = (await byName('Goes'))!.Id;
  await row('Playing at 0 min', goes, (await report('Playing', goes, 0)).status);
  await row('Progress at 15 min', goes, (await report('Playing/Progress', goes, 15)).status);
  rmSync(made[1]!, { recursive: true, force: true });
  await scan();
  await row(`File deleted and scanned out (listed: ${Boolean(await byName('Goes'))})`, goes, '');
  await row('Progress at 60 min', goes, (await report('Playing/Progress', goes, 60)).status);
  const stopped = await report('Playing/Stopped', goes, 99);
  await row(`Stopped at 99 min (${JSON.stringify(stopped.json ?? '').slice(0, 80)})`, goes, stopped.status);
  const lookup = await call(admin.token, 'GET', `/Users/${admin.userId}/Items/${goes}`);
  console.log(`\nThe player asks for the item after Stop: GET /Users/{admin}/Items/{goes} -> ${lookup.status} ${JSON.stringify(lookup.json ?? '').slice(0, 120)}`);

  // The same title appears beside the item being played, as a saved copy did.
  const bob = (await byName('Bob (1991)'))!.Id;
  await row('Playing at 0 min', bob, (await report('Playing', bob, 0)).status);
  await row('Position 15 min written', bob, (await call(key, 'POST', `/Users/${admin.userId}/Items/${bob}/UserData`, { PlaybackPositionTicks: 15 * MINUTE })).status);
  made.push(movie('Bob copy (1991) [tmdbid-10276]'));
  await scan();
  const twin = (await byName('Bob copy'))!.Id;
  await row('Same title scanned in beside it', twin, '');
  await row('Playing at 15 min', bob, (await report('Playing', bob, 15)).status);
  await row('Stopped at 99 min', bob, (await report('Playing/Stopped', bob, 99)).status);
  await row('(the other item after Stop)', twin, '');
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
} finally {
  execFileSync('bash', [`${HERE}down.sh`, kind], { stdio: 'inherit' });
}
