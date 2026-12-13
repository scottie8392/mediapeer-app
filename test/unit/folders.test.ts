import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { candidates, rootsOf } from '../../src/folders.ts';
import { checkRequest, WriteRefused } from '../../src/mediaserver.ts';
import { startMediaPeer } from '../fakes/mediaPeer.ts';
import { LIBS, startFakeMediaServer } from '../fakes/mediaServer.ts';
import type { FakeMediaServer } from '../fakes/mediaServer.ts';

const HOOK = { movieLibraryId: LIBS.movies.itemId, tvLibraryId: LIBS.shows.itemId };
const dirs: string[] = [];
const share = () => {
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-share-'));
  dirs.push(dir);
  return dir;
};
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const login = (fake: FakeMediaServer) => ({ kind: fake.kind, url: fake.url, adminUser: fake.admin.name, adminPassword: fake.admin.password, sharedLibraryIds: [LIBS.movies.itemId] });
// What is left in MediaPeer's folder in the share: never a check file.
const leftIn = (dir: string) => (existsSync(join(dir, 'mediapeer')) ? readdirSync(join(dir, 'mediapeer')) : []);
const listings = (fake: FakeMediaServer) => fake.requests.filter((r) => r.path === '/Environment/DirectoryContents');

async function setUp(kind: 'emby' | 'jellyfin', mount: boolean, opts: Parameters<typeof startMediaPeer>[1] = {}) {
  const fake = await startFakeMediaServer({ kind, libraries: [LIBS.movies, LIBS.shows], items: [] });
  const dir = share();
  if (mount) fake.mounts.set('/media', dir);
  const peer = await startMediaPeer('Sam', { mediaRoot: dir, ...opts });
  return {
    fake,
    dir,
    peer,
    folders: async () => (await peer.call('GET', '/api/view')).body.folders,
    close: async () => {
      await peer.close();
      await fake.close();
    },
  };
}

describe('where the media server may see the media share', () => {
  test('every folder above a library folder, longest first, down to "/"', () => {
    assert.deepEqual(candidates(['/data/media/Movies', '/data/media/TV/', '/srv/kids']), ['/data/media', '/data', '/srv', '/']);
    assert.deepEqual(candidates(['/movies', '/tv']), ['/']);
  });

  test("never a library's own folder or one inside it, nor MediaPeer's own folders, and only full paths", () => {
    assert.deepEqual(candidates(['/data', '/data/media/Movies', 'D:\\TV']), ['/']);
    assert.deepEqual(candidates(['/data/media/Movies', '/data/mediapeer/titles/Movies']), ['/data/media', '/data', '/']);
    assert.deepEqual(candidates(['/']), []);
  });
});

describe("MediaPeer's two folders come from the share and where the server sees it", () => {
  const share = { from: 'share', mediaRoot: '/media' } as const;

  test('found: titles and saved copies in its own folder, on both sides', () => {
    assert.deepEqual(rootsOf(share, { state: 'found', rootOnServer: '/data' }), {
      pointers: { root: '/media/mediapeer/titles', rootOnServer: '/data/mediapeer/titles' },
      saves: { root: '/media/mediapeer/saved', rootOnServer: '/data/mediapeer/saved' },
    });
  });

  test('not found yet: no folders', () => {
    assert.deepEqual(rootsOf(share, { state: 'unchecked' }), {});
    assert.deepEqual(rootsOf(share, { state: 'not-seen', libraryPaths: ['/movies'], tried: ['/'] }), {});
  });

  test('folders named outright are used as named, whatever was found', () => {
    const roots = { pointers: { root: '/p', rootOnServer: '/srv/p' } };
    assert.deepEqual(rootsOf({ from: 'env', roots }, { state: 'found', rootOnServer: '/data' }), roots);
  });
});

for (const kind of ['emby', 'jellyfin'] as const) {
  describe(`${kind}: linking finds where the server sees the share`, () => {
    test('seen: the folders appear, and adding the titles puts them in the libraries at the server’s path', async () => {
      const t = await setUp(kind, true);
      try {
        assert.equal((await t.peer.link(login(t.fake))).status, 200);
        assert.deepEqual(await t.folders(), { state: 'found' });
        assert.deepEqual(leftIn(t.dir), []);
        assert.equal((await t.peer.call('POST', '/api/write-mode', HOOK)).status, 200);
        assert.deepEqual(t.fake.locations.get(LIBS.movies.itemId), ['/media/Movies', '/media/mediapeer/titles/Movies', '/media/mediapeer/saved/Movies']);
        assert.deepEqual(t.fake.locations.get(LIBS.shows.itemId), ['/media/Shows', '/media/mediapeer/titles/TV', '/media/mediapeer/saved/TV']);
        assert.ok(existsSync(join(t.dir, 'mediapeer/titles/.mediapeer-root')), 'the pointer folder is set up in the share');
      } finally {
        await t.close();
      }
    });

    test('not seen: the page gets the library folders, nothing can be added, and checking again after the fix finds it', async () => {
      const t = await setUp(kind, false);
      try {
        assert.equal((await t.peer.link(login(t.fake))).status, 200);
        assert.deepEqual(await t.folders(), { state: 'not-seen', libraryPaths: ['/media/Movies', '/media/Shows'], tried: ['/media', '/'] });
        const refused = await t.peer.call('POST', '/api/write-mode', HOOK);
        assert.equal(refused.status, 409);
        assert.match(refused.body.error, /Media share/);
        assert.deepEqual(t.fake.writes().filter((w) => w.path.startsWith('/Library/VirtualFolders')), [], 'no library changed');
        assert.deepEqual(leftIn(t.dir), []);

        t.fake.mounts.set('/media', t.dir);
        assert.deepEqual((await t.peer.call('POST', '/api/folders/check')).body, { state: 'found' });
        assert.deepEqual(await t.folders(), { state: 'found' });
        assert.equal((await t.peer.call('POST', '/api/write-mode', HOOK)).status, 200);
        assert.deepEqual(leftIn(t.dir).sort(), ['saved', 'titles']);
      } finally {
        await t.close();
      }
    });
  });
}

describe('which folder above the libraries is the share', () => {
  test('the first that lists the check file, not merely the longest', async () => {
    const t = await setUp('emby', false);
    try {
      t.fake.locations.set(LIBS.movies.itemId, ['/data/media/Movies']);
      t.fake.locations.set(LIBS.shows.itemId, ['/data/media/TV']);
      t.fake.mounts.set('/data', t.dir);
      await t.peer.link(login(t.fake));
      assert.equal((await t.peer.call('POST', '/api/write-mode', HOOK)).status, 200);
      assert.ok(t.fake.locations.get(LIBS.movies.itemId)!.includes('/data/mediapeer/titles/Movies'));
      assert.deepEqual(listings(t.fake).map((r) => new URLSearchParams(r.query).get('Path')), ['/data/media/mediapeer', '/data/mediapeer']);
    } finally {
      await t.close();
    }
  });

  test('a server with only separate library folders sees the share once it is given MediaPeer\'s folder as /mediapeer', async () => {
    const t = await setUp('emby', false);
    try {
      t.fake.locations.set(LIBS.movies.itemId, ['/movies']);
      t.fake.locations.set(LIBS.shows.itemId, ['/tv']);
      await t.peer.link(login(t.fake));
      assert.deepEqual(await t.folders(), { state: 'not-seen', libraryPaths: ['/movies', '/tv'], tried: ['/'] });
      t.fake.mounts.set('/mediapeer', join(t.dir, 'mediapeer'));
      assert.deepEqual((await t.peer.call('POST', '/api/folders/check')).body, { state: 'found' });
      assert.equal((await t.peer.call('POST', '/api/write-mode', HOOK)).status, 200);
      assert.deepEqual(t.fake.locations.get(LIBS.movies.itemId), ['/movies', '/mediapeer/titles/Movies', '/mediapeer/saved/Movies']);
    } finally {
      await t.close();
    }
  });

  test('checking twice finds the same and leaves nothing behind', async () => {
    const t = await setUp('jellyfin', true);
    try {
      await t.peer.link(login(t.fake));
      assert.deepEqual((await t.peer.call('POST', '/api/folders/check')).body, { state: 'found' });
      assert.deepEqual((await t.peer.call('POST', '/api/folders/check')).body, { state: 'found' });
      assert.deepEqual(leftIn(t.dir), []);
    } finally {
      await t.close();
    }
  });
});

describe('a check that fails', () => {
  test('before anything was found: linking still works, the page learns why, and checking again says it too', async () => {
    const t = await setUp('emby', true);
    try {
      t.fake.failing = /^\/Environment\//;
      assert.equal((await t.peer.link(login(t.fake))).status, 200);
      const { state, error } = await t.folders();
      assert.equal(state, 'unchecked');
      assert.match(error, /answered 500/);
      assert.equal((await t.peer.call('POST', '/api/folders/check')).status, 502);
      assert.equal((await t.folders()).state, 'unchecked');
      assert.deepEqual(leftIn(t.dir), [], 'the check file goes even when the server fails');
    } finally {
      await t.close();
    }
  });

  test('after the share was found: it stays found', async () => {
    const t = await setUp('emby', true);
    try {
      await t.peer.link(login(t.fake));
      t.fake.failing = /^\/Environment\//;
      assert.equal((await t.peer.call('POST', '/api/folders/check')).status, 502);
      assert.deepEqual(await t.folders(), { state: 'found' });
    } finally {
      await t.close();
    }
  });

  test('MediaPeer cannot write in the share: it says so and never asks the server', async () => {
    const t = await setUp('emby', true);
    const file = join(t.dir, 'a-file');
    writeFileSync(file, 'not a folder');
    const blocked = await startMediaPeer('Blocked', { mediaRoot: join(file, 'share') });
    try {
      assert.equal((await blocked.link(login(t.fake))).status, 200);
      const { state, error } = (await blocked.call('GET', '/api/view')).body.folders;
      assert.equal(state, 'unchecked');
      assert.match(error, /can't write in its media share .*ENOTDIR/);
      assert.deepEqual(listings(t.fake), []);
    } finally {
      await blocked.close();
      await t.close();
    }
  });
});

describe('folders named outright win over the media share', () => {
  test('they are used, and the server is never asked to list a folder', async () => {
    const t = await setUp('emby', true, { pointers: { root: join(share(), 'p'), rootOnServer: '/srv/p' } });
    try {
      await t.peer.link(login(t.fake));
      assert.deepEqual(await t.folders(), { state: 'found' });
      assert.equal((await t.peer.call('POST', '/api/write-mode', HOOK)).status, 200);
      assert.deepEqual(t.fake.locations.get(LIBS.movies.itemId), ['/media/Movies', '/srv/p/Movies']);
      assert.deepEqual(listings(t.fake), []);
      assert.deepEqual(leftIn(t.dir), []);
    } finally {
      await t.close();
    }
  });
});

describe('no media share and no folders named', () => {
  test('the page says so, and adding the titles is refused with what to set', async () => {
    const fake = await startFakeMediaServer({ kind: 'emby', libraries: [LIBS.movies, LIBS.shows], items: [] });
    const peer = await startMediaPeer('Bare');
    try {
      await peer.link(login(fake));
      assert.deepEqual((await peer.call('GET', '/api/view')).body.folders, { state: 'no-share' });
      const refused = await peer.call('POST', '/api/write-mode', HOOK);
      assert.equal(refused.status, 409);
      assert.match(refused.body.error, /MEDIAPEER_MEDIA_ROOT/);
    } finally {
      await peer.close();
      await fake.close();
    }
  });
});

test('the check reads only: listing a folder is a GET, and any other method there is refused', async () => {
  checkRequest('readOnly', 'GET', '/Environment/DirectoryContents');
  for (const method of ['POST', 'DELETE']) assert.throws(() => checkRequest('readOnly', method, '/Environment/DirectoryContents'), WriteRefused);
  const t = await setUp('jellyfin', true);
  try {
    await t.peer.link(login(t.fake));
    const sent = listings(t.fake);
    assert.ok(sent.length > 0);
    assert.deepEqual(new Set(sent.map((r) => r.method)), new Set(['GET']));
  } finally {
    await t.close();
  }
});
