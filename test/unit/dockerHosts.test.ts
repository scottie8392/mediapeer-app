import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mediaFolders } from '../../src/folders.ts';
import type { FolderSource } from '../../src/folders.ts';
import { openStore } from '../../src/store.ts';

const repo = new URL('../../', import.meta.url);
const read = (file: string) => readFileSync(new URL(file, repo), 'utf8');

// Each <Config> of the Unraid template, by its attributes.
const templateConfigs = (xml: string) =>
  [...xml.matchAll(/<Config\s[^>]*>/g)].map((m) => Object.fromEntries([...m[0].matchAll(/(\w+)="([^"]*)"/g)].map(([, k, v]) => [k, v])));

test('docker-compose.yml starts what the Unraid template starts: the same image, network, ports, folders and settings', () => {
  const xml = read('unraid/mediapeer.xml');
  const compose = read('docker-compose.yml');
  const lines = compose.split('\n').map((l) => l.trim());
  assert.ok(lines.includes(`image: ${/<Repository>([^<]+)</.exec(xml)![1]}`), 'image');
  assert.ok(lines.includes(`network_mode: ${/<Network>([^<]+)</.exec(xml)![1]}`), 'network');
  const configs = templateConfigs(xml);
  assert.equal(configs.length, 9);
  for (const c of configs) {
    if (c.Type === 'Port') assert.ok(lines.some((l) => l.startsWith(`- "${c.Default}:${c.Target}"`)), `port ${c.Target}`);
    else if (c.Type === 'Path') assert.ok(lines.some((l) => /^- \S+:/.test(l) && l.endsWith(`:${c.Target}`)), `folder ${c.Target}`);
    else assert.ok(lines.some((l) => l.replace(/^# /, '').startsWith(`${c.Target}:`)), `setting ${c.Target}`);
  }
});

const dirs: string[] = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const refusal = (source: FolderSource) => {
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-hosts-'));
  dirs.push(dir);
  const store = openStore(dir);
  try {
    mediaFolders(store, source).need('pointers');
    return '';
  } catch (err) {
    return (err as Error).message;
  } finally {
    store.close();
  }
};

test("no media share, or one the media server can't see: the fix says where on Unraid and where in docker-compose.yml", () => {
  for (const message of [refusal({ from: 'none' }), refusal({ from: 'share', mediaRoot: '/media' })]) {
    assert.match(message, /on Unraid, Media share in MediaPeer's Docker settings; with docker compose, the part before :\/media in docker-compose\.yml/);
  }
});
