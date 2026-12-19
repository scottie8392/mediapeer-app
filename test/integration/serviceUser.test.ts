import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Catalog, FriendId, ServerKind } from '../../src/domain.ts';
import { mediaFolders } from '../../src/folders.ts';
import { createPeerApp } from '../../src/peerApp.ts';
import { authenticate, readOnlyClient, setupClient } from '../../src/mediaserver.ts';
import type { SetupClient } from '../../src/mediaserver.ts';
import { sha256 } from '../../src/pairing.ts';
import { dryRun } from '../../src/plan.ts';
import { linkServiceUser, SERVICE_USER_NAME } from '../../src/serviceUser.ts';
import type { Takeover } from '../../src/serviceUser.ts';
import { startMediaPeer } from '../fakes/mediaPeer.ts';
import { openStore } from '../../src/store.ts';
import { parseCatalog } from '../../src/peerClient.ts';
import { asFriend } from '../fakes/friend.ts';

const run = promisify(execFile);
const SERVERS = new URL('../servers/', import.meta.url).pathname;
const HARNESS = existsSync(`${SERVERS}up.sh`);

type Harness = { kind: ServerKind; url: string; adminUser: string; adminPassword: string; libraries: { name: string; id: string; guid?: string }[] };

for (const kind of ['emby', 'jellyfin'] as ServerKind[]) {
  describe(`${kind} test server`, { skip: HARNESS ? false : 'test/servers/up.sh is missing' }, () => {
    let server: Harness;
    let admin: SetupClient;
    let adminToken: string;
    const lib = (name: string) => server.libraries.find((l) => l.name === name)!;
    const headers = (token: string) => ({ ...(token && { 'X-Emby-Token': token }), Authorization: `MediaBrowser Client="test", Device="test", DeviceId="test", Version="1"${token && `, Token="${token}"`}` });
    const raw = async (path: string, token: string) => {
      const res = await fetch(server.url + path, { headers: headers(token) });
      assert.equal(res.status, 200, `GET ${path}`);
      return res.json();
    };
    const post = async (path: string, body: unknown) => {
      const res = await fetch(server.url + path, { method: 'POST', headers: { ...headers(adminToken), 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const text = await res.text();
      assert.ok(res.ok, `POST ${path}: ${res.status} ${text}`);
      return text ? JSON.parse(text) : undefined;
    };
    const signsIn = (password: string) => authenticate(server, SERVICE_USER_NAME, password).then(() => true, () => false);
    const named = async () => ((await raw('/Users', adminToken)) as { Id: string; Name: string; Policy: Record<string, unknown> }[]).filter((u) => u.Name.toLowerCase() === SERVICE_USER_NAME);

    before(async () => {
      const { stdout } = await run('bash', [`${SERVERS}up.sh`, kind], { timeout: 600_000, maxBuffer: 16 * 1024 * 1024 });
      server = JSON.parse(stdout.trim().split('\n').at(-1)!);
      // As its own device: Jellyfin 12.4 ends a user's earlier token when that user signs in again from the same
      // device, and MediaPeer signs the admin in as its own device at each setup.
      const res = await fetch(`${server.url}/Users/AuthenticateByName`, { method: 'POST', headers: { ...headers(''), 'Content-Type': 'application/json' }, body: JSON.stringify({ Username: server.adminUser, Pw: server.adminPassword }) });
      adminToken = ((await res.json()) as { AccessToken: string }).AccessToken;
      admin = setupClient({ kind, url: server.url, token: adminToken }, SERVICE_USER_NAME);
    });

    after(async () => {
      await run('bash', [`${SERVERS}down.sh`, kind], { timeout: 120_000 });
    });

    let first: Extract<Takeover, { state: 'linked' }>['serviceUser'];
    let second: typeof first;
    let shared: string[];
    let own: Catalog;
    let peer: Catalog;

    test('libraries parse with the id the policy needs (Emby: Guid, Jellyfin: ItemId)', async () => {
      const libraries = await admin.libraries();
      for (const name of ['Movies', 'Shows', 'Family']) {
        const parsed = libraries.find((l) => l.name === name);
        assert.ok(parsed, name);
        assert.equal(parsed.id, lib(name).id);
        assert.equal(parsed.accessId, kind === 'emby' ? lib(name).guid : lib(name).id);
      }
    });

    test('a mediapeer user made by hand: an administrator is refused; once it is not, setup asks and changes nothing, and a yes takes it over as the same user', async () => {
      const made = await post('/Users/New', { Name: SERVICE_USER_NAME });
      const [path, query] = kind === 'emby' ? [`/Users/${made.Id}/Password`, ''] : ['/Users/Password', `?userId=${made.Id}`];
      await post(path + query, { Id: made.Id, CurrentPw: '', NewPw: 'typed-by-hand' });
      const policy = (await raw(`/Users/${made.Id}`, adminToken)).Policy as Record<string, unknown>;
      await post(`/Users/${made.Id}/Policy`, { ...policy, IsAdministrator: true });
      assert.ok(await signsIn('typed-by-hand'));
      const usersBefore = ((await raw('/Users', adminToken)) as unknown[]).length;

      const peer = await startMediaPeer(`adopt-${kind}`);
      try {
        const setup = (extra = {}) => peer.call('POST', '/api/setup/server', { kind, url: server.url, adminUser: server.adminUser, adminPassword: server.adminPassword, sharedLibraryIds: [lib('Movies').id], ...extra });
        const sv = kind === 'emby' ? 'Emby' : 'Jellyfin';
        for (const extra of [{}, { adoptUserId: made.Id }]) {
          const refused = await setup(extra);
          assert.deepEqual([refused.status, refused.body], [409, { error: `Your ${sv} already has an administrator called mediapeer. MediaPeer never changes an administrator: rename that user in ${sv}, then try again.` }]);
        }
        assert.equal((await named())[0]!.Policy.IsAdministrator, true, 'still an administrator');
        assert.ok(await signsIn('typed-by-hand'));

        await post(`/Users/${made.Id}/Policy`, { ...policy, IsAdministrator: false });
        const demoted = (await named())[0]!.Policy;
        const asked = await setup();
        assert.equal(asked.status, 200);
        const { lastUsed, ...facts } = asked.body.user;
        // Jellyfin 12.4 hides a new user from its sign-in screen; Emby 4.10 shows it.
        assert.deepEqual([asked.body.state, facts], ['confirm-adopt', { id: made.Id, name: SERVICE_USER_NAME, hidden: kind === 'jellyfin', disabled: false }]);
        assert.ok(Date.now() - Date.parse(lastUsed) < 10 * 60_000, `last used at the sign-in above: ${lastUsed}`);
        assert.deepEqual((await named())[0]!.Policy, demoted, 'its policy is untouched');
        assert.ok(await signsIn('typed-by-hand'), 'its password still works');
        assert.deepEqual(peer.store.get('setup'), { state: 'needs-server' });

        const adopted = await setup({ adoptUserId: made.Id });
        assert.deepEqual([adopted.status, adopted.body.state], [200, 'linked']);
        const stored = peer.store.get('setup');
        assert.ok(stored.state === 'linked');
        assert.equal(stored.serviceUser.id, made.Id, 'the same user');
        assert.equal(((await raw('/Users', adminToken)) as unknown[]).length, usersBefore, 'no second user');
        const [user] = await named();
        assert.deepEqual([user!.Id, user!.Policy.IsAdministrator, user!.Policy.IsHidden, user!.Policy.EnableAllFolders], [made.Id, false, true, false]);
        assert.equal(await signsIn('typed-by-hand'), false, 'the old password stops working');
        const views = (await raw(kind === 'emby' ? `/Users/${made.Id}/Views` : `/UserViews?userId=${made.Id}`, stored.serviceUser.token)) as { Items: { Name: string }[] };
        assert.ok(views.Items.some((v) => v.Name === 'Movies'), "MediaPeer's own sign-in works and sees the libraries");
      } finally {
        await peer.close();
      }
    });

    test('setup twice converges on one hidden, limited mediapeer user that sees every movie and TV library', async () => {
      shared = [lib('Movies').id, lib('Shows').id];
      const there = await linkServiceUser(admin, shared);
      assert.ok(there.state === 'confirm-adopt', 'the user taken over above is asked about without its id');
      const linked = async () => {
        const outcome = await linkServiceUser(admin, shared, [there.user.id]);
        assert.ok(outcome.state === 'linked');
        return outcome.serviceUser;
      };
      first = await linked();
      second = await linked();
      assert.equal(second.id, first.id);

      const users = (await raw('/Users', adminToken)) as { Name: string }[];
      assert.equal(users.filter((u) => u.Name.toLowerCase() === SERVICE_USER_NAME).length, 1);

      const user = (await raw(`/Users/${second.id}`, adminToken)) as { Policy: Record<string, unknown> };
      const p = user.Policy;
      assert.equal(p.IsAdministrator, false);
      assert.equal(p.IsHidden, true);
      assert.equal(p.IsDisabled, false);
      assert.equal(p.EnableAllFolders, false);
      assert.equal(p.EnableContentDeletion, false);
      assert.equal(p.EnableRemoteAccess, true);
      assert.equal(p.EnableMediaPlayback, true);
      const expected = ['Movies', 'Shows', 'Family'].map((name) => (kind === 'emby' ? lib(name).guid : lib(name).id));
      const norm = (ids: unknown) => (ids as string[]).map((s) => s.replace(/-/g, '').toLowerCase()).sort();
      assert.deepEqual(norm(p.EnabledFolders), norm(expected));

      const publicUsers = (await (await fetch(`${server.url}/Users/Public`)).json()) as { Name: string }[];
      assert.ok(!publicUsers.some((u) => u.Name.toLowerCase() === SERVICE_USER_NAME), 'not on the sign-in screen');
    });

    test('the service user sees Family too, so its own catalog counts Frozen as owned', async () => {
      const viewsPath = kind === 'emby' ? `/Users/${second.id}/Views` : `/UserViews?userId=${second.id}`;
      const views = (await raw(viewsPath, second.token)) as { Items: { Name: string }[] };
      assert.deepEqual(views.Items.map((v) => v.Name).sort(), ['Family', 'Movies', 'Shows']);

      own = await readOnlyClient({ kind, url: server.url, token: second.token, userId: second.id }).catalog();
      assert.deepEqual(own.movies.map((m) => m.title).sort(), ['Ace Ventura Pet Detective', 'Frozen', 'Heat', 'The Matrix']);
      assert.equal(own.episodes.length, 7);
    });

    test('the peer catalog served over HTTP holds only the shared libraries, never Family, even with a stale library id', async () => {
      const token = 'p'.repeat(43);
      const stale = '0123456789abcdef0123456789abcdef';
      const dir = mkdtempSync(join(tmpdir(), `mediapeer-it-${kind}-`));
      const store = openStore(dir);
      store.put({
        setup: { state: 'linked', kind, url: server.url, serviceUser: second, sharedLibraryIds: [...shared, stale] },
        friends: [asFriend({ name: 'Friend', url: 'http://127.0.0.1:9', outboundToken: 'unused', inboundTokenHash: sha256(token) })],
      });
      const idle = async () => ({ at: new Date().toISOString(), own: { ok: true as const }, friends: {}, friend: { ok: true as const } });
      const app = createPeerApp(
        store,
        { name: 'it', publicUrl: async () => 'http://127.0.0.1:9', peerPort: 9, playBase: () => 'http://127.0.0.1:9', folders: mediaFolders(store, { from: 'none' }) },
        { syncNow: idle, progress: () => undefined, copies: () => ({ landed: [] }), quickCheck: async () => undefined, serial: (work) => work(), kickSaver: () => undefined },
      );
      await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
      try {
        const res = await fetch(`http://127.0.0.1:${(app.address() as AddressInfo).port}/api/peer/catalog`, { headers: { Authorization: `Bearer ${token}` } });
        assert.equal(res.status, 200);
        peer = parseCatalog(await res.json());
      } finally {
        app.closeAllConnections();
        await new Promise<void>((resolve) => app.close(() => resolve()));
        store.close();
        rmSync(dir, { recursive: true, force: true });
      }
      const family = ((await raw(`/Items?ParentId=${lib('Family').id}&Recursive=true`, adminToken)) as { Items: { Id: string }[] }).Items.map((i) => i.Id);
      assert.ok(family.length > 0, 'the Family library has items to leak');
      const served = new Set([...peer.movies, ...peer.episodes].map((i) => i.itemId));
      assert.deepEqual(family.filter((id) => served.has(id)), []);
      assert.ok(!peer.movies.some((m) => m.title === 'Frozen'));
    });

    test('the peer catalog matches the seed of the shared libraries', () => {
      assert.deepEqual(
        peer.movies.map((m) => [m.title, m.year, m.ids.tmdb, m.isDisc]).sort(),
        [
          ['Ace Ventura Pet Detective', 1994, '3049', true],
          ['Heat', 1995, '949', false],
          ['The Matrix', 1999, '603', false],
        ].sort(),
      );
      assert.equal(peer.episodes.length, 7);
      assert.deepEqual(
        peer.episodes.map((e) => `${e.series.title} ${e.season}x${e.episode}${e.episodeEnd ? '-' + e.episodeEnd : ''} tvdb=${e.series.ids.tvdb}`).sort(),
        [
          'Breaking Bad 1x1 tvdb=81189',
          'Breaking Bad 1x2 tvdb=81189',
          'Breaking Bad 1x3 tvdb=81189',
          'Monk 0x1 tvdb=78490',
          'Monk 1x1 tvdb=78490',
          'Monk 1x2 tvdb=78490',
          'Monk 1x3-4 tvdb=78490',
        ],
      );
    });

    test('a dry-run from the peer catalog names pointers the standard way and skips the special and the disc', () => {
      const empty: Catalog = { ...peer, movies: [], episodes: [] };
      const result = dryRun(empty, [{ id: '5a000001' as FriendId, catalog: peer }], { playBase: 'http://nas:8788' });
      const paths = result.pointers.map((p) => p.relPath);
      assert.ok(paths.includes('Movies/The Matrix (1999) [tmdbid-603]/The Matrix (1999).strm'), paths.join('\n'));
      assert.ok(paths.includes('TV/Monk (2002) [tvdbid-78490] [tmdbid-1695]/Season 01/Monk (2002) - S01E03-E04.strm'), paths.join('\n'));
      assert.equal(result.counts.movies, 2);
      assert.equal(result.counts.episodes, 6);
      assert.equal(result.counts.skipped['disc-image'], 1);
      assert.equal(result.counts.skipped['special-season'], 1);
      assert.deepEqual(dryRun(own, [{ id: '5a000001' as FriendId, catalog: peer }], { playBase: 'http://nas:8788' }).pointers, []);
      assert.deepEqual(dryRun(peer, [{ id: '5a000001' as FriendId, catalog: own }], { playBase: 'http://nas:8788' }).pointers.map((p) => p.relPath), ['Movies/Frozen (2013) [tmdbid-109445]/Frozen (2013).strm']);
    });
  });
}
