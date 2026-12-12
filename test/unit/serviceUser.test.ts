import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { authenticate, MediaServerError, readOnlyClient, setupClient, UnknownLibrary, WriteRefused } from '../../src/mediaserver.ts';
import type { SetupClient } from '../../src/mediaserver.ts';
import { linkServiceUser, SERVICE_USER_NAME, servicePolicy } from '../../src/serviceUser.ts';
import { startMediaPeer } from '../fakes/mediaPeer.ts';
import { LIBS, rawEpisode, rawMovie, rawSeries, startFakeMediaServer } from '../fakes/mediaServer.ts';
import type { FakeLibrary, FakeMediaServer } from '../fakes/mediaServer.ts';
import type { ServerKind } from '../../src/domain.ts';

const SETUP_WRITE = /^POST \/Users\/(AuthenticateByName|New|[0-9a-f]+\/Policy|[0-9a-f]+\/Password|Password)$/;

async function withServer(kind: ServerKind, fn: (fake: FakeMediaServer) => Promise<void>) {
  const fake = await startFakeMediaServer({
    kind,
    libraries: [LIBS.movies, LIBS.shows, LIBS.family],
    items: [
      rawMovie(LIBS.movies, 'Shared Film', 2001, { Tmdb: '1' }),
      rawMovie(LIBS.family, 'Family Video', 2019, { Tmdb: '2' }),
    ],
  });
  try {
    await fn(fake);
    for (const w of fake.writes()) assert.match(`${w.method} ${w.path}`, SETUP_WRITE);
  } finally {
    await fake.close();
  }
}

async function adminClient(fake: FakeMediaServer) {
  const { token } = await authenticate({ kind: fake.kind, url: fake.url }, fake.admin.name, fake.admin.password);
  return setupClient({ kind: fake.kind, url: fake.url, token }, SERVICE_USER_NAME);
}

const serviceUsers = (fake: FakeMediaServer) => fake.users.filter((u) => u.Name === SERVICE_USER_NAME);

async function linked(admin: SetupClient, sharedLibraryIds: string[], approved?: string[]) {
  const outcome = await linkServiceUser(admin, sharedLibraryIds, approved);
  assert.ok(outcome.state === 'linked', JSON.stringify(outcome));
  return outcome.serviceUser;
}

const HAND_MADE = 'abcdef0123456789abcdef0123456789';
const handMade = (fake: FakeMediaServer, policy: Record<string, unknown> = {}) =>
  fake.users.push({ Id: HAND_MADE, Name: 'MediaPeer', password: 'typed-by-hand', Policy: { ...fake.users[0]!.Policy, IsAdministrator: false, ...policy } });

for (const kind of ['emby', 'jellyfin'] as ServerKind[]) {
  test(`${kind}: setup makes one hidden, limited mediapeer user that sees every movie and TV library, shared or not`, async () => {
    await withServer(kind, async (fake) => {
      const user = await linked(await adminClient(fake), [LIBS.movies.itemId, LIBS.shows.itemId]);

      const [stored] = serviceUsers(fake);
      assert.ok(stored);
      assert.equal(user.id, stored.Id);
      const p = stored.Policy;
      assert.equal(p.IsHidden, true);
      assert.equal(p.IsAdministrator, false);
      assert.equal(p.IsDisabled, false);
      assert.equal(p.EnableAllFolders, false);
      assert.equal(p.EnableContentDeletion, false);
      assert.equal(p.EnableLiveTvAccess, false);
      assert.equal(p.EnableContentDownloading, false);
      assert.equal(p.EnableUserPreferenceAccess, false);
      assert.equal(p.EnableMediaPlayback, true);
      const all = [LIBS.movies, LIBS.shows, LIBS.family];
      assert.deepEqual(p.EnabledFolders, all.map((lib) => (kind === 'emby' ? lib.guid : lib.itemId)));

      const catalog = await readOnlyClient({ kind, url: fake.url, token: user.token, userId: user.id }).catalog();
      assert.deepEqual(catalog.movies.map((m) => m.title).sort(), ['Family Video', 'Shared Film']);
    });
  });

  test(`${kind}: running setup again with its own user approved reuses it, resets its policy and gives a fresh working token`, async () => {
    await withServer(kind, async (fake) => {
      const admin = await adminClient(fake);
      const first = await linked(admin, [LIBS.movies.itemId]);
      serviceUsers(fake)[0]!.Policy = { ...serviceUsers(fake)[0]!.Policy, EnableAllFolders: true, IsHidden: false };

      const second = await linked(admin, [LIBS.movies.itemId], [first.id]);
      assert.equal(serviceUsers(fake).length, 1);
      assert.equal(second.id, first.id);
      assert.notEqual(second.password, first.password);
      assert.equal(serviceUsers(fake)[0]!.Policy.EnableAllFolders, false);
      assert.equal(serviceUsers(fake)[0]!.Policy.IsHidden, true);
      const catalog = await readOnlyClient({ kind, url: fake.url, token: second.token, userId: second.id }).catalog();
      assert.deepEqual(catalog.movies.map((m) => m.title).sort(), ['Family Video', 'Shared Film']);
    });
  });
}

test('the mediapeer user also gets mixed libraries that hold movies or episodes and any ticked library, but not music or empty ones', async () => {
  const music: FakeLibrary = { name: 'Music', itemId: '4a1b2c3d4e5f60718293a4b5c6d7e8f9', guid: '4d0f5a7e-6b8a-4c6e-9b0e-0e6b4c1d2a04', collectionType: 'music' };
  const mixedShows: FakeLibrary = { name: 'Mixed shows', itemId: '5a1b2c3d4e5f60718293a4b5c6d7e8f9', guid: '5d0f5a7e-6b8a-4c6e-9b0e-0e6b4c1d2a05' };
  const mixedMovies: FakeLibrary = { name: 'Mixed movies', itemId: '6a1b2c3d4e5f60718293a4b5c6d7e8f9', guid: '6d0f5a7e-6b8a-4c6e-9b0e-0e6b4c1d2a06', collectionType: 'mixed' };
  const mixedEmpty: FakeLibrary = { name: 'Mixed empty', itemId: '7a1b2c3d4e5f60718293a4b5c6d7e8f9', guid: '7d0f5a7e-6b8a-4c6e-9b0e-0e6b4c1d2a07', collectionType: 'mixed' };
  const homeVideos: FakeLibrary = { name: 'Home videos', itemId: '8a1b2c3d4e5f60718293a4b5c6d7e8f9', guid: '8d0f5a7e-6b8a-4c6e-9b0e-0e6b4c1d2a08', collectionType: 'homevideos' };
  const show = rawSeries(mixedShows, 'Mixed Show', 2010, { Tvdb: '5' });
  const fake = await startFakeMediaServer({
    kind: 'emby',
    libraries: [LIBS.movies, music, mixedShows, mixedMovies, mixedEmpty, homeVideos],
    items: [
      { Id: 'aa01', Type: 'Audio', Name: 'Song', library: music.itemId },
      show,
      rawEpisode(show, 1, 1),
      rawMovie(mixedMovies, 'Mixed Film', 2011, { Tmdb: '6' }),
      { Id: 'aa02', Type: 'Folder', Name: 'Photos', library: mixedEmpty.itemId },
    ],
  });
  try {
    await linked(await adminClient(fake), [LIBS.movies.itemId, homeVideos.itemId]);
    const [stored] = serviceUsers(fake);
    assert.deepEqual(stored!.Policy.EnabledFolders, [LIBS.movies.guid, mixedShows.guid, mixedMovies.guid, homeVideos.guid]);
  } finally {
    await fake.close();
  }
});

test('a mediapeer user someone made by hand: setup asks first and changes nothing; approved, it is taken over and keeps its id', async () => {
  await withServer('jellyfin', async (fake) => {
    const admin = await adminClient(fake);
    handMade(fake);
    await authenticate(fake, 'MediaPeer', 'typed-by-hand');
    const before = structuredClone(fake.users[1]);
    const writes = fake.writes().length;

    for (const approved of [[], ['0123456789abcdef0123456789abcdef']]) {
      const asked = await linkServiceUser(admin, [LIBS.movies.itemId], approved);
      assert.ok(asked.state === 'confirm-adopt', asked.state);
      assert.deepEqual({ ...asked.user, lastUsed: typeof asked.user.lastUsed }, { id: HAND_MADE, name: 'MediaPeer', hidden: false, disabled: false, lastUsed: 'string' });
      assert.ok(Date.now() - Date.parse(asked.user.lastUsed!) < 60_000, 'last used at the sign-in just now');
      assert.deepEqual(fake.users[1], before, 'its password and policy are untouched');
      assert.equal(fake.writes().length, writes, 'nothing on the server changed');
    }

    const user = await linked(admin, [LIBS.movies.itemId], [HAND_MADE]);
    assert.equal(user.id, HAND_MADE);
    assert.equal(fake.users.length, 2, 'no second user');
    assert.equal(fake.users[1]!.Policy.EnableAllFolders, false);
    assert.equal(fake.users[1]!.Policy.IsHidden, true);
    await assert.rejects(authenticate(fake, 'MediaPeer', 'typed-by-hand'), MediaServerError, 'the old password stops working');
  });
});

test('a mediapeer user never used and turned off says so', async () => {
  await withServer('emby', async (fake) => {
    handMade(fake, { IsHidden: true, IsDisabled: true });
    const asked = await linkServiceUser(await adminClient(fake), [LIBS.movies.itemId]);
    assert.deepEqual(asked, { state: 'confirm-adopt', user: { id: HAND_MADE, name: 'MediaPeer', hidden: true, disabled: true } });
  });
});

test('an administrator named mediapeer is never changed, even with its id approved', async () => {
  await withServer('emby', async (fake) => {
    const admin = await adminClient(fake);
    fake.users.push({ Id: HAND_MADE, Name: 'mediapeer', password: 'x', Policy: { ...fake.users[0]!.Policy } });
    const before = structuredClone(fake.users[1]);
    const writes = fake.writes().length;
    for (const approved of [[], [HAND_MADE]]) {
      assert.deepEqual(await linkServiceUser(admin, [LIBS.movies.itemId], approved), { state: 'admin', user: { id: HAND_MADE, name: 'mediapeer', hidden: false, disabled: false } });
    }
    assert.deepEqual(fake.users[1], before);
    assert.equal(fake.writes().length, writes);
    await assert.rejects(admin.setServicePolicy(HAND_MADE, servicePolicy([])), WriteRefused, 'the client refuses it too');
  });
});

test('an unknown library id stops setup before any user is made', async () => {
  await withServer('emby', async (fake) => {
    const admin = await adminClient(fake);
    await assert.rejects(linkServiceUser(admin, ['not-a-library']), UnknownLibrary);
    assert.deepEqual(serviceUsers(fake), []);
    assert.deepEqual(fake.writes().map((w) => w.path), ['/Users/AuthenticateByName']);
  });
});

test('the setup client will not touch any user except mediapeer', async () => {
  await withServer('jellyfin', async (fake) => {
    const admin = await adminClient(fake);
    const owner = fake.users[0]!;
    await assert.rejects(admin.setServicePolicy(owner.Id, servicePolicy([])), WriteRefused);
    await assert.rejects(admin.setServicePassword(owner.Id, 'x'), WriteRefused);
    assert.equal(owner.password, fake.admin.password);
    assert.equal(owner.Policy.IsAdministrator, true);
  });
});

describe('POST /api/setup/server: a user already named mediapeer is taken over only with a yes', () => {
  async function withPeer(kind: ServerKind, fn: (fake: FakeMediaServer, peer: Awaited<ReturnType<typeof startMediaPeer>>, setup: (extra?: object) => Promise<{ status: number; body: any }>) => Promise<void>) {
    const fake = await startFakeMediaServer({ kind, libraries: [LIBS.movies, LIBS.shows], items: [rawMovie(LIBS.movies, 'Shared Film', 2001, { Tmdb: '1' })] });
    const peer = await startMediaPeer('Sam');
    try {
      const setup = (extra = {}) => peer.call('POST', '/api/setup/server', { kind, url: fake.url, adminKey: fake.apiKey, sharedLibraryIds: [LIBS.movies.itemId], ...extra });
      await fn(fake, peer, setup);
    } finally {
      await peer.close();
      await fake.close();
    }
  }

  test('no user by that name: made at once, with no question', async () => {
    await withPeer('emby', async (fake, peer, setup) => {
      const res = await setup();
      assert.deepEqual([res.status, res.body.state, res.body.serviceUser], [200, 'linked', 'mediapeer']);
      assert.equal(serviceUsers(fake).length, 1);
      assert.equal(peer.store.get('setup').state, 'linked');
    });
  });

  for (const kind of ['emby', 'jellyfin'] as ServerKind[]) {
    test(`${kind}: the first answer shows the user and changes nothing; its id sent back takes it over, the same user`, async () => {
      await withPeer(kind, async (fake, peer, setup) => {
        handMade(fake);
        await authenticate(fake, 'MediaPeer', 'typed-by-hand');
        const before = structuredClone(fake.users);
        const writes = fake.writes().length;

        const asked = await setup();
        assert.equal(asked.status, 200);
        assert.deepEqual({ ...asked.body, user: { ...asked.body.user, lastUsed: typeof asked.body.user.lastUsed } }, { state: 'confirm-adopt', user: { id: HAND_MADE, name: 'MediaPeer', hidden: false, disabled: false, lastUsed: 'string' } });
        assert.deepEqual(fake.users, before, 'no user changed');
        assert.equal(fake.writes().length, writes, 'no write at all');
        assert.deepEqual(peer.store.get('setup'), { state: 'needs-server' });
        assert.ok(await authenticate(fake, 'MediaPeer', 'typed-by-hand'), 'the old password still works');

        const elsewhere = await setup({ adoptUserId: '0123456789abcdef0123456789abcdef' });
        assert.deepEqual([elsewhere.status, elsewhere.body.state, elsewhere.body.user.id], [200, 'confirm-adopt', HAND_MADE], 'a yes for another user asks about this one');
        assert.equal(fake.writes().length, writes + 1, 'only the sign-in above');

        const adopted = await setup({ adoptUserId: HAND_MADE });
        assert.deepEqual([adopted.status, adopted.body.state, adopted.body.serviceUser], [200, 'linked', 'MediaPeer']);
        const stored = peer.store.get('setup');
        assert.ok(stored.state === 'linked');
        assert.equal(stored.serviceUser.id, HAND_MADE);
        assert.equal(fake.users.length, before.length, 'no second user');
        assert.equal(fake.users[1]!.Policy.IsHidden, true);
        await assert.rejects(authenticate(fake, 'MediaPeer', 'typed-by-hand'), MediaServerError, 'the old password stops working');

        const again = await setup();
        assert.deepEqual([again.status, again.body.state], [200, 'linked'], 'its own user from an earlier setup needs no new yes');
      });
    });
  }

  test('an administrator by that name: refused in plain words, with nothing changed, even with its id sent', async () => {
    await withPeer('jellyfin', async (fake, peer, setup) => {
      fake.users.push({ Id: HAND_MADE, Name: 'mediapeer', password: 'x', Policy: { ...fake.users[0]!.Policy } });
      const before = structuredClone(fake.users);
      for (const extra of [{}, { adoptUserId: HAND_MADE }]) {
        const res = await setup(extra);
        assert.deepEqual([res.status, res.body], [409, { error: 'Your Jellyfin already has an administrator called mediapeer. MediaPeer never changes an administrator: rename that user in Jellyfin, then try again.' }]);
      }
      assert.deepEqual(fake.users, before);
      assert.deepEqual(fake.writes(), []);
      assert.deepEqual(peer.store.get('setup'), { state: 'needs-server' });
    });
  });

  test('a user only linked by its token is asked about before setup takes it over', async () => {
    await withPeer('jellyfin', async (fake, peer, setup) => {
      handMade(fake);
      const { token } = await authenticate(fake, 'MediaPeer', 'typed-by-hand');
      assert.equal((await peer.call('POST', '/api/setup/link-existing', { kind: 'jellyfin', url: fake.url, token })).status, 200);
      const asked = await setup();
      assert.deepEqual([asked.body.state, asked.body.user.id], ['confirm-adopt', HAND_MADE]);
      assert.ok(await authenticate(fake, 'MediaPeer', 'typed-by-hand'));
    });
  });

  test('adoptUserId must be a user id', async () => {
    await withPeer('emby', async (fake, _peer, setup) => {
      const res = await setup({ adoptUserId: 7 });
      assert.deepEqual([res.status, res.body.error], [400, 'adoptUserId must be the id of the user in the confirm-adopt answer.']);
      assert.deepEqual(fake.writes(), []);
    });
  });
});
