// folders-probe.ts <emby|jellyfin>: can MediaPeer learn where the media server sees its folder by asking the server to
// list it? MediaPeer writes a file through a path of its own (a link to the seed media folder stands in for a container
// mount), then asks the server, with an API key as MediaPeer holds one, to list <prefix>/mediapeer for every ancestor of
// every library location. Prints each request and what came back.
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { authenticate } from '../../src/mediaserver.ts';

const kind = process.argv[2];
if (kind !== 'emby' && kind !== 'jellyfin') throw new Error('usage: folders-probe.ts <emby|jellyfin>');
const HERE = new URL('.', import.meta.url).pathname;
const SCRATCH = process.env.MEDIAPEER_CONTAINER_SCRATCH ?? '/mnt/cachessd/projects/.mediapeer-container-scratch';

const server = JSON.parse(execFileSync('bash', [`${HERE}up.sh`, kind], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim().split('\n').at(-1)!);
const admin = await authenticate(server, server.adminUser, server.adminPassword);
const as = (token: string) => ({ 'X-Emby-Token': token, Authorization: `MediaBrowser Client="probe", Device="probe", DeviceId="probe", Version="1", Token="${token}"` });
const call = async (token: string, method: string, path: string): Promise<{ status: number; body: string }> => {
  const res = await fetch(server.url + path, { method, headers: as(token) });
  return { status: res.status, body: await res.text() };
};
const list = (key: string, path: string) => call(key, 'GET', `/Environment/DirectoryContents?Path=${encodeURIComponent(path)}&IncludeFiles=true&IncludeDirectories=true`);

const share = `${SCRATCH}/probe-share-${kind}`;
try {
  await call(admin.token, 'POST', '/Auth/Keys?App=MediaPeer');
  const key = JSON.parse((await call(admin.token, 'GET', '/Auth/Keys')).body).Items.find((k: { AppName: string }) => k.AppName === 'MediaPeer').AccessToken as string;
  const version = JSON.parse((await call(key, 'GET', '/System/Info/Public')).body).Version;
  const locations = (JSON.parse((await call(key, 'GET', '/Library/VirtualFolders')).body) as { Locations: string[] }[]).flatMap((l) => l.Locations);
  const media = locations[0]!.replace(/\/[^/]+$/, '');
  // MediaPeer's view of the share: a link, so its path differs from the server's, as a container mount would.
  mkdirSync(SCRATCH, { recursive: true });
  rmSync(share, { force: true });
  symlinkSync(media, share);
  mkdirSync(`${share}/mediapeer`, { recursive: true });
  const name = `probe-${randomBytes(6).toString('hex')}.txt`;
  writeFileSync(`${share}/mediapeer/${name}`, 'MediaPeer folder probe\n');
  writeFileSync(`${share}/mediapeer/.${name}`, 'hidden twin\n');

  const ancestors = (p: string) => p.split('/').slice(1, -1).map((_, i, parts) => `/${parts.slice(0, i + 1).join('/')}`);
  const candidates = [...new Set(locations.flatMap(ancestors))].sort((a, b) => b.length - a.length);
  console.log(`${kind} ${version}. Library locations: ${locations.join(', ')}. MediaPeer wrote ${share}/mediapeer/${name} (and a hidden .${name}); ${share} links to ${media}.`);
  console.log('| Request (API key) | Status | Body (first 300 chars) |\n|---|---|---|');
  const row = (req: string, r: { status: number; body: string }) => console.log(`| ${req} | ${r.status} | \`${r.body.slice(0, 300).replace(/\|/g, '\\|')}\` |`);
  for (const c of candidates) row(`GET DirectoryContents Path=${c}/mediapeer`, await list(key, `${c}/mediapeer`));
  row(`GET DirectoryContents Path=${media}/no-such-folder`, await list(key, `${media}/no-such-folder`));
  row(`GET DirectoryContents path=${media}/mediapeer (lower-case names)`, await call(key, 'GET', `/Environment/DirectoryContents?path=${encodeURIComponent(`${media}/mediapeer`)}&includeFiles=true&includeDirectories=true`));
  row(`GET DirectoryContents Path=${media}/mediapeer, no IncludeFiles`, await call(key, 'GET', `/Environment/DirectoryContents?Path=${encodeURIComponent(`${media}/mediapeer`)}`));
  rmSync(`${share}/mediapeer/${name}`);
  row(`GET DirectoryContents Path=${media}/mediapeer, after the probe is deleted`, await list(key, `${media}/mediapeer`));
  const user = await authenticate(server, server.adminUser, server.adminPassword);
  row(`(admin user token) GET DirectoryContents Path=${media}/mediapeer`, await list(user.token, `${media}/mediapeer`));
} finally {
  rmSync(`${share}/mediapeer`, { recursive: true, force: true });
  rmSync(share, { force: true });
  execFileSync('bash', [`${HERE}down.sh`, kind], { stdio: 'inherit' });
}
