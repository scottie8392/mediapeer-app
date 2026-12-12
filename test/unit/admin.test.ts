import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startMediaPeer } from '../fakes/mediaPeer.ts';

// A request sent exactly as written: fetch would tidy "..", which is what this checks.
function raw(base: string, method: string, path: string, headers: Record<string, string> = {}): Promise<{ status: number; type?: string; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(base + path, { method, headers }, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode!, type: res.headers['content-type'], body }));
    });
    req.on('error', reject);
    req.end();
  });
}

function webFolder() {
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-web-'));
  const web = join(dir, 'web');
  mkdirSync(join(web, 'fonts'), { recursive: true });
  writeFileSync(join(web, 'index.html'), '<!DOCTYPE html><title>MediaPeer</title>');
  writeFileSync(join(web, 'app.js'), 'export {};');
  writeFileSync(join(web, 'style.css'), 'body{}');
  writeFileSync(join(web, 'fonts', 'Sora.woff2'), 'wOF2');
  writeFileSync(join(web, 'logo.svg'), '<svg/>');
  writeFileSync(join(web, 'tile.png'), 'png');
  writeFileSync(join(web, 'notes.txt'), 'not served');
  writeFileSync(join(web, '.hidden.js'), 'not served');
  writeFileSync(join(dir, 'secret.html'), 'outside the web folder');
  return { dir, web };
}

test('the admin listener serves the page and its files with their types, and nothing outside the web folder', async () => {
  const { dir, web } = webFolder();
  const peer = await startMediaPeer('Alex', { webDir: web });
  try {
    const page = await raw(peer.adminUrl, 'GET', '/');
    assert.deepEqual([page.status, page.type, page.body], [200, 'text/html; charset=utf-8', '<!DOCTYPE html><title>MediaPeer</title>']);
    const framed = await fetch(peer.adminUrl + '/');
    assert.deepEqual([framed.headers.get('x-frame-options'), framed.headers.get('x-content-type-options')], ['DENY', 'nosniff'], 'no other site can frame it');
    const types = {
      '/web/index.html': 'text/html; charset=utf-8',
      '/web/app.js': 'text/javascript; charset=utf-8',
      '/web/style.css': 'text/css; charset=utf-8',
      '/web/fonts/Sora.woff2': 'font/woff2',
      '/web/logo.svg': 'image/svg+xml',
      '/web/tile.png': 'image/png',
    };
    for (const [path, type] of Object.entries(types)) {
      const res = await raw(peer.adminUrl, 'GET', path);
      assert.deepEqual([res.status, res.type], [200, type], path);
    }
    for (const path of ['/web/notes.txt', '/web/.hidden.js', '/web/missing.js', '/web/..%2fsecret.html', '/web/%2e%2e/secret.html', '/web/../secret.html', '/web/fonts/..%2f..%2fsecret.html', '/web/..%5csecret.html', '/web/%00.js', '/web/%E0%A4%A.js', '/web/', '/web//app.js']) {
      // With the command's token, so a path that leaves /web/ reaches the router instead of the login gate.
      const res = await raw(peer.adminUrl, 'GET', path, { authorization: `Bearer ${peer.cliToken}` });
      assert.equal(res.status, 404, path);
      assert.doesNotMatch(res.body, /outside the web folder|not served/, path);
    }
    assert.equal((await peer.peer('GET', '/web/app.js')).status, 404, 'the peer listener serves no page');
  } finally {
    await peer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('with no page built yet, GET / answers 404', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-web-'));
  const peer = await startMediaPeer('Alex', { webDir: dir });
  try {
    assert.equal((await peer.call('GET', '/')).status, 404);
  } finally {
    await peer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('another web site cannot drive the admin API: a POST that is not JSON answers 415, a foreign Origin 403, and neither does anything', async () => {
  const peer = await startMediaPeer('Alex');
  try {
    for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x']) {
      const res = await fetch(peer.adminUrl + '/api/pair/code', { method: 'POST', headers: { 'content-type': type }, body: '{}' });
      assert.equal(res.status, 415, type);
    }
    assert.equal((await raw(peer.adminUrl, 'POST', '/api/pair/code')).status, 415, 'no content type at all');
    for (const origin of ['http://evil.example', 'null', `${peer.adminUrl}.evil.example`, 'http://127.0.0.1:1']) {
      assert.equal((await peer.call('POST', '/api/pair/code', undefined, { origin })).status, 403, origin);
      assert.equal((await peer.call('GET', '/api/view', undefined, { origin })).status, 403, origin);
    }
    assert.deepEqual(peer.store.get('pairing'), { state: 'unpaired' }, 'no code was made');

    assert.equal((await peer.call('GET', '/api/view', undefined, { origin: peer.adminUrl })).status, 200, 'the page itself may');
    const made = await peer.call('POST', '/api/pair/code', undefined, { origin: peer.adminUrl, 'content-type': 'application/json; charset=utf-8' });
    assert.equal(made.status, 200);
    assert.equal(peer.store.get('pairing').state, 'code-issued');
    assert.equal((await peer.peer('POST', '/api/peer/pair', {}, { 'content-type': 'text/plain' })).status, 400, 'the peer listener is not guarded this way: pairing checks its own body');
  } finally {
    await peer.close();
  }
});

test('GET /api/view shows the save folder and its disk, and leaves the disk out when it cannot be read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-view-'));
  const saves = { root: join(dir, 'saves'), rootOnServer: '/data/saved' };
  const peer = await startMediaPeer('Alex', { saves, statfs: () => ({ size: 4e12, free: 1.5e12 }) });
  const blind = await startMediaPeer('Alex', {
    saves,
    statfs: () => {
      throw new Error('ENOENT');
    },
  });
  try {
    const view = (await peer.call('GET', '/api/view')).body;
    assert.deepEqual([view.me, view.server, view.friend], [{ name: 'Alex' }, { state: 'needs-server' }, { state: 'unpaired' }]);
    assert.deepEqual(view.saving, { folderSet: true, settings: peer.store.get('saveSettings'), usedBytes: 0, disk: { size: 4e12, free: 1.5e12 }, roomBytes: 250e9, stoppedBy: 'limit' });
    const { disk, roomBytes, stoppedBy } = (await blind.call('GET', '/api/view')).body.saving;
    assert.deepEqual([disk, roomBytes, stoppedBy], [undefined, undefined, undefined]);
    assert.deepEqual((await peer.call('GET', '/api/library')).body, { friend: 'Your friend', movies: [], shows: [] });
  } finally {
    await peer.close();
    await blind.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
