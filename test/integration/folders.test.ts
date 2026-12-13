import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type { ServerKind } from '../../src/domain.ts';
import { authenticate } from '../../src/mediaserver.ts';
import { startMediaPeer } from '../fakes/mediaPeer.ts';

const run = promisify(execFile);
const SERVERS = new URL('../servers/', import.meta.url).pathname;
const HARNESS = existsSync(`${SERVERS}up.sh`);
const SCRATCH = process.env.MEDIAPEER_CONTAINER_SCRATCH ?? '/mnt/cachessd/projects/.mediapeer-container-scratch';

type Harness = { kind: ServerKind; url: string; adminUser: string; adminPassword: string; libraries: { name: string; id: string }[] };

for (const kind of ['emby', 'jellyfin'] as const) {
  describe(`${kind} test server: MediaPeer finds where the server sees its media share`, { skip: HARNESS ? false : 'test/servers/up.sh is missing' }, () => {
    let server: Harness;
    let scratch: string;
    // The folder the server's libraries are in, as the server sees it.
    let media: string;
    const lib = (name: string) => server.libraries.find((l) => l.name === name)!;
    const locations = async (): Promise<Map<string, string[]>> => {
      const admin = await authenticate(server, server.adminUser, server.adminPassword);
      const auth = `MediaBrowser Client="test", Device="test", DeviceId="test", Version="1", Token="${admin.token}"`;
      const res = await fetch(`${server.url}/Library/VirtualFolders`, { headers: { 'X-Emby-Token': admin.token, Authorization: auth } });
      assert.equal(res.status, 200, 'GET /Library/VirtualFolders');
      const libs = (await res.json()) as { ItemId: string; Locations: string[] }[];
      return new Map(libs.map((l) => [l.ItemId, l.Locations]));
    };

    before(async () => {
      const { stdout } = await run('bash', [`${SERVERS}up.sh`, kind], { timeout: 600_000, maxBuffer: 16 * 1024 * 1024 });
      server = JSON.parse(stdout.trim().split('\n').at(-1)!);
      media = dirname((await locations()).get(lib('Movies').id)![0]!);
      mkdirSync(SCRATCH, { recursive: true });
      scratch = mkdtempSync(join(SCRATCH, `folders-${kind}-`));
    });

    after(async () => {
      if (media) rmSync(join(media, 'mediapeer'), { recursive: true, force: true });
      await run('bash', [`${SERVERS}down.sh`, kind], { timeout: 120_000 });
      rmSync(scratch, { recursive: true, force: true });
    });

    test('a share the server does not see is not seen; once it is the same folder, the check finds it and the titles go in at the server’s path', async () => {
      const data = join(scratch, 'data');
      const login = { kind, url: server.url, adminUser: server.adminUser, adminPassword: server.adminPassword, sharedLibraryIds: [lib('Movies').id] };
      const hook = { movieLibraryId: lib('Movies').id, tvLibraryId: lib('Shows').id };

      // Media share set to a folder the server never sees.
      const elsewhere = join(scratch, 'elsewhere');
      let sam = await startMediaPeer('Sam', { mediaRoot: elsewhere, dir: data });
      try {
        assert.equal((await sam.call('POST', '/api/setup/server', login)).status, 200);
        const seen = (await sam.call('GET', '/api/view')).body.folders;
        assert.equal(seen.state, 'not-seen', JSON.stringify(seen));
        assert.deepEqual(seen.libraryPaths, [...(await locations()).values()].flat().sort());
        assert.equal(seen.tried[0], media);
        assert.equal(seen.tried.at(-1), '/');
        assert.deepEqual(readdirSync(join(elsewhere, 'mediapeer')), [], 'the check file is gone');
        assert.equal((await sam.call('POST', '/api/write-mode', hook)).status, 409);
      } finally {
        await sam.close();
      }

      // The fix: Media share set to the folder the server has, which MediaPeer sees at a path of its own (a link stands
      // in for the container's mount). Saving the Docker form restarts MediaPeer; Check again finds it.
      const share = join(scratch, 'share');
      symlinkSync(media, share);
      sam = await startMediaPeer('Sam', { mediaRoot: share, dir: data });
      try {
        assert.deepEqual((await sam.call('POST', '/api/folders/check')).body, { state: 'found' });
        assert.deepEqual(readdirSync(join(media, 'mediapeer')), [], 'the check file is gone');
        const hooked = await sam.call('POST', '/api/write-mode', hook);
        assert.equal(hooked.status, 200, JSON.stringify(hooked.body));
        const now = await locations();
        assert.ok(now.get(lib('Movies').id)!.includes(`${media}/mediapeer/titles/Movies`), JSON.stringify(now.get(lib('Movies').id)));
        assert.ok(now.get(lib('Movies').id)!.includes(`${media}/mediapeer/saved/Movies`));
        assert.ok(now.get(lib('Shows').id)!.includes(`${media}/mediapeer/titles/TV`));
        assert.ok(existsSync(join(media, 'mediapeer/titles/.mediapeer-root')), 'the pointer folder is set up where the server looks');

        // Unhook takes the pointer folders out; saved copies and their folders stay (docs/reference.md).
        assert.equal((await sam.call('POST', '/api/unhook')).status, 200);
        assert.ok(!(await locations()).get(lib('Movies').id)!.some((l) => l.includes('/mediapeer/titles/')), 'unhook takes the pointer folders out again');
      } finally {
        await sam.close();
      }
    });
  });
}
