// userdata-probe.ts <emby|jellyfin>: which requests set a user's heart, played state, play count, position and
// last-played date on one item, when sent with an API key (as MediaPeer sends them)? Each candidate route writes
// a full set of values to its own seeded item for a second, non-admin user; the probe reads them back.
import { execFileSync } from 'node:child_process';
import { authenticate } from '../../src/mediaserver.ts';

const kind = process.argv[2];
if (kind !== 'emby' && kind !== 'jellyfin') throw new Error('usage: userdata-probe.ts <emby|jellyfin>');
const HERE = new URL('.', import.meta.url).pathname;

const server = JSON.parse(execFileSync('bash', [`${HERE}up.sh`, kind], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim().split('\n').at(-1)!);
const admin = await authenticate(server, server.adminUser, server.adminPassword);
const as = (token: string) => ({ 'X-Emby-Token': token, Authorization: `MediaBrowser Client="probe", Device="probe", DeviceId="probe", Version="1", Token="${token}"`, 'Content-Type': 'application/json' });
const call = async (token: string, method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> => {
  const res = await fetch(server.url + path, { method, headers: as(token), body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = text;
  }
  return { status: res.status, json };
};

const WANT = { IsFavorite: true, Played: true, PlayCount: 3, PlaybackPositionTicks: 5_000_000, LastPlayedDate: '2026-01-02T03:04:05.0000000Z' };
const FIELDS = Object.keys(WANT) as (keyof typeof WANT)[];

try {
  await call(admin.token, 'POST', '/Auth/Keys?App=Probe');
  const key = (await call(admin.token, 'GET', '/Auth/Keys')).json.Items.find((k: { AppName: string }) => k.AppName === 'Probe').AccessToken as string;
  const made = await call(admin.token, 'POST', '/Users/New', { Name: 'probeuser' });
  const userId = (made.json?.Id ?? (await call(key, 'GET', '/Users')).json.find((u: { Name: string }) => u.Name === 'probeuser').Id) as string;
  const items = (await call(key, 'GET', `/Items?Recursive=true&IncludeItemTypes=Movie,Episode&Fields=Path&UserId=${userId}`)).json.Items as { Id: string; Name: string; Type: string; Path: string }[];
  const free = items.filter((i) => !/\.iso$/.test(i.Path)).sort((a, b) => a.Path.localeCompare(b.Path));

  const read = async (id: string) => {
    const one = await call(key, 'GET', `/Users/${userId}/Items/${id}`);
    const list = await call(key, 'GET', `/Items?Ids=${id}&UserId=${userId}&Fields=UserDataLastPlayedDate`);
    return { one: one.status === 200 ? one.json.UserData : `HTTP ${one.status}`, list: list.json?.Items?.[0]?.UserData };
  };

  const candidates: [string, (id: string) => Promise<number[]>][] = [
    ['POST /Users/{u}/Items/{id}/UserData {all}', async (id) => [(await call(key, 'POST', `/Users/${userId}/Items/${id}/UserData`, WANT)).status]],
    ['POST /UserItems/{id}/UserData?userId= {all}', async (id) => [(await call(key, 'POST', `/UserItems/${id}/UserData?userId=${userId}`, WANT)).status]],
    [
      'POST /Users/{u}/FavoriteItems/{id} + /Users/{u}/PlayedItems/{id}?DatePlayed=',
      async (id) => [(await call(key, 'POST', `/Users/${userId}/FavoriteItems/${id}`)).status, (await call(key, 'POST', `/Users/${userId}/PlayedItems/${id}?DatePlayed=20260102030405`)).status],
    ],
    [
      'POST /UserFavoriteItems/{id}?userId= + /UserPlayedItems/{id}?userId=&datePlayed=',
      async (id) => [
        (await call(key, 'POST', `/UserFavoriteItems/${id}?userId=${userId}`)).status,
        (await call(key, 'POST', `/UserPlayedItems/${id}?userId=${userId}&datePlayed=2026-01-02T03:04:05Z`)).status,
      ],
    ],
  ];

  const version = (await call(key, 'GET', '/System/Info/Public')).json.Version;
  console.log(`${kind} ${version}, written with an API key for a non-admin user, read back one item at a time (and in an /Items list)`);
  console.log(`| Route | Status | ${FIELDS.join(' | ')} |\n|---|---|${FIELDS.map(() => '---|').join('')}`);
  for (const [i, [route, write]] of candidates.entries()) {
    const item = free[i]!;
    const statuses = await write(item.Id);
    const { one, list } = await read(item.Id);
    const cell = (f: keyof typeof WANT) => {
      const got = typeof one === 'object' ? one?.[f] : undefined;
      const inList = list?.[f];
      return `${JSON.stringify(got ?? null)}${JSON.stringify(inList ?? null) === JSON.stringify(got ?? null) ? '' : ` (list: ${JSON.stringify(inList ?? null)})`}`;
    };
    console.log(`| ${route} (${item.Type} ${item.Name}) | ${statuses.join(', ')} | ${FIELDS.map(cell).join(' | ')} |`);
  }
} finally {
  execFileSync('bash', [`${HERE}down.sh`, kind], { stdio: 'inherit' });
}
