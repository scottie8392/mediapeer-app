import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SaveRecord } from '../../src/domain.ts';
import { friendEpisode, friendMovie, FRIEND_TOKEN, keyOf, startFakeFriend } from '../fakes/friend.ts';
import { eventually, startMediaPeer } from '../fakes/mediaPeer.ts';
import { LIBS, startFakeMediaServer } from '../fakes/mediaServer.ts';

test('Save a whole show or one season: every episode of it you lack is queued once, as saved by you', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-show-'));
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const file = { bytes: new Uint8Array(10), gate: () => gate };
  const lost = [friendEpisode('Lost', 2004, '73739', 1, 1), friendEpisode('Lost', 2004, '73739', 1, 2), friendEpisode('Lost', 2004, '73739', 2, 1)];
  const monk = friendEpisode('Monk', 2002, '78490', 1, 1);
  const friend = await startFakeFriend([...lost, monk, friendMovie('Up', 2009, '14160')].map((item) => ({ item, file })));
  const own = await startFakeMediaServer({ kind: 'jellyfin', libraries: [LIBS.movies, LIBS.shows], items: [] });
  const peer = await startMediaPeer('Alex', { pointers: { root: join(dir, 'pointers'), rootOnServer: '/data/mediapeer' }, saves: { root: join(dir, 'saves'), rootOnServer: '/data/saved' } });
  try {
    const login = { kind: own.kind, url: own.url, adminUser: own.admin.name, adminPassword: own.admin.password, sharedLibraryIds: [LIBS.movies.itemId] };
    assert.equal((await peer.call('POST', '/api/setup/server', login)).status, 200);
    peer.store.put({ pairing: { state: 'paired', peer: { name: 'Sam', url: friend.url, outboundToken: FRIEND_TOKEN, inboundTokenHash: '00' } } });
    assert.equal((await peer.call('POST', '/api/write-mode', { movieLibraryId: LIBS.movies.itemId, tvLibraryId: LIBS.shows.itemId })).status, 200);
    assert.equal(peer.store.pointers().length, 5);
    const saves = async (): Promise<SaveRecord[]> => (await peer.call('GET', '/api/saves')).body.saves;

    for (const body of [{ showKey: 'show:tvdb:73739', season: -1 }, { showKey: 'show:tvdb:73739', season: 1.5 }, { showKey: 'episode:tvdb:73739:1:1' }, { showKey: 'show:tvdb:73739', itemKey: keyOf(monk) }, { showKey: 'show:tvdb:73739', extra: 1 }, {}]) {
      assert.equal((await peer.call('POST', '/api/saves', body)).status, 400, JSON.stringify(body));
    }
    assert.equal((await peer.call('POST', '/api/saves', { showKey: 'show:tvdb:73739', season: 9 })).status, 404);
    assert.equal((await peer.call('POST', '/api/saves', { showKey: 'show:tvdb:1' })).status, 404);
    assert.deepEqual(await saves(), [], 'nothing queued by a refused ask');

    assert.deepEqual((await peer.call('POST', '/api/saves', { showKey: 'show:tvdb:73739', season: 1 })).body, { queued: 2 });
    assert.deepEqual((await saves()).map((r) => [r.itemKey, r.by, r.reasons]), [[keyOf(lost[0]!), 'manual', []], [keyOf(lost[1]!), 'manual', []]], 'season 2 and the other show are left');
    await eventually(async () => (friend.streams.length > 0 ? true : undefined));

    assert.deepEqual((await peer.call('POST', '/api/saves', { showKey: 'show:tvdb:73739' })).body, { queued: 1 }, 'the whole show adds only the episode not already waiting or copying');
    assert.deepEqual((await peer.call('POST', '/api/saves', { showKey: 'show:tvdb:73739' })).body, { queued: 0 }, 'asking again queues nothing twice');
    assert.deepEqual((await saves()).map((r) => r.itemKey).sort(), lost.map(keyOf).sort());
    assert.equal((await peer.call('POST', '/api/saves', { itemKey: keyOf(monk) })).body.itemKey, keyOf(monk), 'one title still answers its record');
  } finally {
    open();
    await peer.close();
    await friend.close();
    await own.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
