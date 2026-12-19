import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { authenticate } from '../../src/mediaserver.ts';
import { LIBS, rawMovie, startFakeMediaServer } from '../fakes/mediaServer.ts';
import { eventually, freePort, startMediaPeer } from '../fakes/mediaPeer.ts';
import type { ServerKind } from '../../src/domain.ts';
import { openStore } from '../../src/store.ts';

const run = promisify(execFile);
const CLI = new URL('../../src/cli.ts', import.meta.url).pathname;

test('dry-run reads what each token sees, with GETs only, and writes the list as JSON and HTML', async () => {
  const own = await startFakeMediaServer({ kind: 'emby', libraries: [LIBS.movies], items: [rawMovie(LIBS.movies, 'Mine', 2000, { Tmdb: '1' })] });
  const friend = await startFakeMediaServer({
    kind: 'jellyfin',
    libraries: [LIBS.movies, LIBS.family],
    items: [
      rawMovie(LIBS.movies, 'Mine', 2000, { Tmdb: '1' }),
      rawMovie(LIBS.movies, 'Theirs <b>', 2010, { Tmdb: '2' }),
      rawMovie(LIBS.family, 'Their Family', 2020, { Tmdb: '3' }),
    ],
  });
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-cli-'));
  try {
    friend.users.push({ Id: 'b'.repeat(32), Name: 'friend-share', password: 'pw', Policy: { EnableAllFolders: false, EnabledFolders: [LIBS.movies.itemId] } });
    const shared = await authenticate(friend, 'friend-share', 'pw');
    writeFileSync(join(dir, 'emby-key'), own.apiKey + '\n');
    writeFileSync(join(dir, 'token.json'), JSON.stringify({ token: shared.token, user_id: shared.userId }));
    const writesBefore = [own.writes().length, friend.writes().length];

    const { stdout } = await run(process.execPath, [
      CLI,
      'dry-run',
      '--own-kind', 'emby', '--own-url', own.url, '--own-key-file', join(dir, 'emby-key'),
      '--friend-kind', 'jellyfin', '--friend-url', friend.url, '--friend-token-file', join(dir, 'token.json'),
      '--play-base', 'http://nas:8788',
      '--out', join(dir, 'out.json'), '--html', join(dir, 'out.html'),
    ]);

    assert.match(stdout, /Would write 1 movie and 0 episode pointers/);
    const out = JSON.parse(readFileSync(join(dir, 'out.json'), 'utf8'));
    assert.deepEqual(out.pointers.map((p: { relPath: string }) => p.relPath), ['Movies/Theirs b (2010) [tmdbid-2]/Theirs b (2010).strm']);
    assert.equal(out.counts.skipped.owned, 1);
    assert.ok(!JSON.stringify(out).includes('Their Family'));
    const html = readFileSync(join(dir, 'out.html'), 'utf8');
    assert.match(html, /Theirs &#60;b&#62; \(2010\)/);
    assert.doesNotMatch(html, /<b>/);
    assert.deepEqual([own.writes().length, friend.writes().length], writesBefore, 'the dry-run sends no writes');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await own.close();
    await friend.close();
  }
});

test('dry-run with a missing flag explains the usage and exits 2', async () => {
  await assert.rejects(run(process.execPath, [CLI, 'dry-run', '--own-kind', 'emby']), (err: { code: number; stderr: string }) => {
    assert.equal(err.code, 2);
    assert.match(err.stderr, /Usage:/);
    return true;
  });
});

test('serve refuses a MEDIAPEER_QUICK_SECONDS that is not a number of seconds, and exits 2', async () => {
  for (const value of ['soon', '-5']) {
    await assert.rejects(run(process.execPath, [CLI, 'serve'], { env: { ...process.env, MEDIAPEER_QUICK_SECONDS: value } }), (err: { code: number; stderr: string }) => {
      assert.equal(err.code, 2);
      assert.match(err.stderr, /MEDIAPEER_QUICK_SECONDS must be a number of seconds, or 0/);
      return true;
    });
  }
});

test('serve refuses a MEDIAPEER_SYNC_MINUTES under 1 or not a number, and exits 2', async () => {
  for (const value of ['0', 'often', '-1', '0.5']) {
    await assert.rejects(run(process.execPath, [CLI, 'serve'], { env: { ...process.env, MEDIAPEER_SYNC_MINUTES: value } }), (err: { code: number; stderr: string }) => {
      assert.equal(err.code, 2);
      assert.match(err.stderr, /MEDIAPEER_SYNC_MINUTES must be a number of minutes, 1 or more/);
      return true;
    });
  }
});

test('setup with an admin key file, write-mode, unhook and link-existing drive the running MediaPeer', async () => {
  const own = await startFakeMediaServer({ kind: 'emby', libraries: [LIBS.movies, LIBS.shows], items: [] });
  const friend = await startFakeMediaServer({ kind: 'jellyfin', libraries: [LIBS.movies], items: [] });
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-cli-'));
  const peer = await startMediaPeer('Cli', { pointers: { root: join(dir, 'pointers'), rootOnServer: '/data/mediapeer' } });
  const cli = (...args: string[]) => run(process.execPath, [CLI, ...args], { env: { ...process.env, MEDIAPEER_ADMIN_URL: peer.adminUrl, MEDIAPEER_DATA: peer.dir } });
  try {
    writeFileSync(join(dir, 'emby-key'), own.apiKey + '\n');
    const setup = await cli('setup', '--kind', 'emby', '--url', own.url, '--admin-key-file', join(dir, 'emby-key'), '--share', `${LIBS.movies.itemId},${LIBS.shows.itemId}`);
    assert.equal(JSON.parse(setup.stdout).state, 'linked');
    const linked = peer.store.get('setup');
    assert.ok(linked.state === 'linked' && linked.apiKey && linked.apiKey !== own.apiKey, 'MediaPeer keeps its own key, not the one it was given');
    assert.deepEqual(own.apiKeys.map((k) => k.AppName), ['MediaPeer']);

    writeFileSync(join(dir, 'keys'), ' movie:tmdb:603\n\nepisode:tvdb:78490:1:3 \n');
    await cli('write-mode', '--movies', LIBS.movies.itemId, '--tv', LIBS.shows.itemId, '--only-keys-file', join(dir, 'keys'));
    assert.deepEqual(own.locations.get(LIBS.movies.itemId), ['/media/Movies', '/data/mediapeer/Movies']);
    const writeMode = peer.store.get('writeMode');
    assert.deepEqual(writeMode.state === 'writing' && writeMode.onlyKeys, ['movie:tmdb:603', 'episode:tvdb:78490:1:3']);
    writeFileSync(join(dir, 'no-keys'), '\n \n');
    await assert.rejects(cli('write-mode', '--movies', LIBS.movies.itemId, '--tv', LIBS.shows.itemId, '--only-keys-file', join(dir, 'no-keys')), (err: { code: number; stderr: string }) => {
      assert.equal(err.code, 2, 'an empty list never falls back to writing every pointer');
      assert.match(err.stderr, /has no item keys/);
      return true;
    });
    const off = JSON.parse((await cli('unhook')).stdout);
    assert.equal(off.foldersRemoved, 2);
    assert.deepEqual(own.locations.get(LIBS.movies.itemId), ['/media/Movies']);

    friend.users.push({ Id: 'd'.repeat(32), Name: 'mediapeer', password: 'pw', Policy: { EnableAllFolders: true } });
    const token = await authenticate(friend, 'mediapeer', 'pw');
    writeFileSync(join(dir, 'token.json'), JSON.stringify({ token: token.token, user_id: token.userId }));
    const existing = JSON.parse((await cli('link-existing', '--kind', 'jellyfin', '--url', friend.url, '--token-file', join(dir, 'token.json'))).stdout);
    assert.deepEqual([existing.state, existing.user], ['linked', 'mediapeer']);

    await assert.rejects(cli('write-mode', '--movies', LIBS.movies.itemId, '--tv', LIBS.shows.itemId), (err: { code: number; stdout: string }) => {
      assert.equal(err.code, 1);
      assert.match(err.stdout, /API key/);
      return true;
    });
  } finally {
    await peer.close();
    rmSync(dir, { recursive: true, force: true });
    await own.close();
    await friend.close();
  }
});

test('an admin command with no MediaPeer running says so, and one without the admin token says where it looked', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-cli-'));
  try {
    await assert.rejects(run(process.execPath, [CLI, 'sync'], { env: { ...process.env, MEDIAPEER_ADMIN_URL: 'http://127.0.0.1:9', MEDIAPEER_DATA: dir } }), (err: { code: number; stderr: string }) => {
      assert.equal(err.code, 1);
      assert.match(err.stderr, new RegExp(`Could not read ${join(dir, 'admin-token')}.*same MEDIAPEER_DATA`));
      return true;
    });
    writeFileSync(join(dir, 'admin-token'), 'a'.repeat(64));
    await assert.rejects(run(process.execPath, [CLI, 'sync'], { env: { ...process.env, MEDIAPEER_ADMIN_URL: 'http://127.0.0.1:9', MEDIAPEER_DATA: dir } }), (err: { code: number; stderr: string }) => {
      assert.equal(err.code, 1);
      assert.match(err.stderr, /No MediaPeer answered/);
      return true;
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const kind of ['emby', 'jellyfin'] as ServerKind[]) {
  test(`${kind}: MEDIAPEER_SERVICE_USER names the user setup makes, and a hand-made mediapeer user is left alone`, async () => {
    const own = await startFakeMediaServer({ kind, libraries: [LIBS.movies], items: [] });
    const dir = mkdtempSync(join(tmpdir(), 'mediapeer-cli-'));
    const adminPort = await freePort();
    const adminUrl = `http://127.0.0.1:${adminPort}`;
    const server = spawn(process.execPath, [CLI, 'serve'], {
      env: {
        ...process.env,
        MEDIAPEER_DATA: join(dir, 'data'),
        MEDIAPEER_BIND: '127.0.0.1',
        MEDIAPEER_PORT: String(await freePort()),
        MEDIAPEER_ADMIN_BIND: '127.0.0.1',
        MEDIAPEER_ADMIN_PORT: String(adminPort),
        MEDIAPEER_SERVICE_USER: 'mediapeer-test',
      },
      stdio: 'ignore',
    });
    const exited = new Promise((resolve) => server.once('exit', resolve));
    try {
      const sam = { Id: 'e'.repeat(32), Name: 'mediapeer', password: 'sam-pw', Policy: { IsHidden: true, EnableAllFolders: true } };
      own.users.push(sam);
      const before = structuredClone(sam);
      writeFileSync(join(dir, 'key'), own.apiKey);
      await eventually(() => fetch(adminUrl).then(() => true, () => undefined));

      const { stdout } = await run(process.execPath, [CLI, 'setup', '--kind', kind, '--url', own.url, '--admin-key-file', join(dir, 'key'), '--share', LIBS.movies.itemId], {
        env: { ...process.env, MEDIAPEER_ADMIN_URL: adminUrl, MEDIAPEER_DATA: join(dir, 'data') },
      });

      assert.equal(JSON.parse(stdout).serviceUser, 'mediapeer-test');
      const made = own.users.filter((u) => u.Name === 'mediapeer-test');
      assert.equal(made.length, 1);
      assert.equal(made[0]!.Policy.IsHidden, true);
      assert.equal(made[0]!.Policy.EnableAllFolders, false);
      assert.deepEqual(own.users.find((u) => u.Id === sam.Id), before, "the hand-made user's password and policy are untouched");
      assert.deepEqual(own.writes().filter((w) => JSON.stringify(w).includes(sam.Id)), [], 'no write names the hand-made user');
      assert.ok(await authenticate(own, 'mediapeer', 'sam-pw'), 'Sam still signs in');
    } finally {
      server.kill('SIGTERM');
      await exited;
      rmSync(dir, { recursive: true, force: true });
      await own.close();
    }
  });
}

test('a save folder inside the pointer folder is refused; one set after write mode joins the same libraries when serve starts', async () => {
  const overlap = { MEDIAPEER_POINTER_ROOT: '/srv/mp', MEDIAPEER_POINTER_ROOT_ON_SERVER: '/data/mp', MEDIAPEER_SAVE_ROOT: '/srv/mp/saved', MEDIAPEER_SAVE_ROOT_ON_SERVER: '/data/saved' };
  await assert.rejects(run(process.execPath, [CLI, 'serve'], { env: { ...process.env, ...overlap } }), (err: { code: number; stderr: string }) => {
    assert.equal(err.code, 2);
    assert.match(err.stderr, /separate folders/);
    return true;
  });

  const own = await startFakeMediaServer({ kind: 'emby', libraries: [LIBS.movies, LIBS.shows], items: [] });
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-cli-'));
  const data = join(dir, 'data');
  const pointers = { root: join(dir, 'pointers'), rootOnServer: '/data/mediapeer' };
  const first = await startMediaPeer('Cli', { pointers, dir: data });
  const login = { kind: own.kind, url: own.url, adminUser: own.admin.name, adminPassword: own.admin.password, sharedLibraryIds: [LIBS.movies.itemId] };
  assert.equal((await first.call('POST', '/api/setup/server', login)).status, 200);
  assert.equal((await first.call('POST', '/api/write-mode', { movieLibraryId: LIBS.movies.itemId, tvLibraryId: LIBS.shows.itemId })).status, 200);
  await first.close();

  const adminPort = await freePort();
  const adminUrl = `http://127.0.0.1:${adminPort}`;
  const server = spawn(process.execPath, [CLI, 'serve'], {
    env: {
      ...process.env,
      MEDIAPEER_DATA: data,
      MEDIAPEER_BIND: '127.0.0.1',
      MEDIAPEER_PORT: String(await freePort()),
      MEDIAPEER_ADMIN_BIND: '127.0.0.1',
      MEDIAPEER_ADMIN_PORT: String(adminPort),
      MEDIAPEER_POINTER_ROOT: pointers.root,
      MEDIAPEER_POINTER_ROOT_ON_SERVER: pointers.rootOnServer,
      MEDIAPEER_SAVE_ROOT: join(dir, 'saved'),
      MEDIAPEER_SAVE_ROOT_ON_SERVER: '/data/saved',
    },
    stdio: 'ignore',
  });
  const exited = new Promise((resolve) => server.once('exit', resolve));
  const cli = (...args: string[]) => run(process.execPath, [CLI, ...args], { env: { ...process.env, MEDIAPEER_ADMIN_URL: adminUrl, MEDIAPEER_DATA: data } });
  try {
    await eventually(async () => (own.locations.get(LIBS.shows.itemId)!.includes('/data/saved/TV') ? true : undefined));
    assert.deepEqual(own.locations.get(LIBS.movies.itemId), ['/media/Movies', '/data/mediapeer/Movies', '/data/saved/Movies']);
    const set = JSON.parse((await cli('settings-set', '--json', '{"save": {"enabled": true, "limitBytes": null}}')).stdout);
    assert.deepEqual(set.save, { enabled: true, mode: 'save', limitBytes: null, freeFloor: 0.15, handoff: true, fillGaps: false });
    assert.deepEqual(JSON.parse((await cli('settings')).stdout), set);
    assert.deepEqual(JSON.parse((await cli('saves')).stdout), { protected: [], saves: [] });
    await assert.rejects(cli('save', '--key', 'movie:tmdb:1'), (err: { code: number; stdout: string }) => {
      assert.equal(err.code, 1);
      assert.match(err.stdout, /No pointer has that item key/);
      return true;
    });
  } finally {
    server.kill('SIGTERM');
    await exited;
    rmSync(dir, { recursive: true, force: true });
    await own.close();
  }
});

test('a media share that is not a full path is refused; at each start MediaPeer looks again, before the first sync, and finds a fixed or moved share', async () => {
  await assert.rejects(run(process.execPath, [CLI, 'serve'], { env: { ...process.env, MEDIAPEER_MEDIA_ROOT: 'media' } }), (err: { code: number; stderr: string }) => {
    assert.equal(err.code, 2);
    assert.match(err.stderr, /MEDIAPEER_MEDIA_ROOT is a full path/);
    return true;
  });

  const own = await startFakeMediaServer({ kind: 'emby', libraries: [LIBS.movies, LIBS.shows], items: [] });
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-cli-'));
  const data = join(dir, 'data');
  const share = join(dir, 'share');
  const first = await startMediaPeer('Cli', { mediaRoot: share, dir: data });
  const login = { kind: own.kind, url: own.url, adminUser: own.admin.name, adminPassword: own.admin.password, sharedLibraryIds: [LIBS.movies.itemId] };
  assert.equal((await first.call('POST', '/api/setup/server', login)).status, 200);
  assert.equal((await first.call('GET', '/api/view')).body.folders.state, 'not-seen');
  await first.close();

  // The fix in the Docker form: the share MediaPeer has is now one the server sees, and saving the form restarts it.
  own.mounts.set('/media', share);
  const adminPort = await freePort();
  const env = {
    ...process.env,
    MEDIAPEER_DATA: data,
    MEDIAPEER_BIND: '127.0.0.1',
    MEDIAPEER_PORT: String(await freePort()),
    MEDIAPEER_ADMIN_BIND: '127.0.0.1',
    MEDIAPEER_ADMIN_PORT: String(adminPort),
    MEDIAPEER_MEDIA_ROOT: share,
  };
  const server = spawn(process.execPath, [CLI, 'serve'], { env, stdio: 'ignore' });
  const exited = new Promise((resolve) => server.once('exit', resolve));
  const adminUrl = `http://127.0.0.1:${adminPort}`;
  const cli = (...args: string[]) => run(process.execPath, [CLI, ...args], { env: { ...process.env, MEDIAPEER_ADMIN_URL: adminUrl, MEDIAPEER_DATA: data } });
  try {
    await eventually(async () => (await fetch(adminUrl).then(() => true).catch(() => undefined)));
    const hooked = JSON.parse((await cli('write-mode', '--movies', LIBS.movies.itemId, '--tv', LIBS.shows.itemId)).stdout);
    assert.equal(hooked.writeMode.state, 'writing');
    assert.deepEqual(own.locations.get(LIBS.movies.itemId), ['/media/Movies', '/media/mediapeer/titles/Movies', '/media/mediapeer/saved/Movies']);
    assert.deepEqual(JSON.parse((await cli('folders-check')).stdout), { state: 'found' });
  } finally {
    server.kill('SIGTERM');
    await exited;
  }

  // Another share in the Docker form, which the server sees at another path: the next start finds the new path.
  own.locations.set(LIBS.movies.itemId, ['/data/Movies']);
  own.locations.set(LIBS.shows.itemId, ['/data/Shows']);
  own.mounts.clear();
  own.mounts.set('/data', share);
  const again = spawn(process.execPath, [CLI, 'serve'], { env: { ...env, MEDIAPEER_ADMIN_PORT: String(await freePort()), MEDIAPEER_PORT: String(await freePort()) }, stdio: 'ignore' });
  const stopped = new Promise((resolve) => again.once('exit', resolve));
  try {
    await eventually(async () => (own.locations.get(LIBS.movies.itemId)!.includes('/data/mediapeer/titles/Movies') ? true : undefined));
  } finally {
    again.kill('SIGTERM');
    await stopped;
    const store = openStore(data);
    assert.deepEqual(store.get('folders'), { state: 'found', rootOnServer: '/data' });
    store.close();
    rmSync(dir, { recursive: true, force: true });
    await own.close();
  }
});
