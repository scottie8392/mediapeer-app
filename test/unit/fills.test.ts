import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ArrConfig } from '../../src/arr.ts';
import type { SyncResult } from '../../src/domain.ts';
import type { OtherEpisode } from '../../src/episodes.ts';
import { fillStep } from '../../src/fills.ts';
import type { View } from '../../src/view.ts';
import { startFakeArr } from '../fakes/arr.ts';
import { asFriend, FRIEND_TOKEN, friendEpisode, keyOf, startFakeFriend } from '../fakes/friend.ts';
import { eventually, startMediaPeer } from '../fakes/mediaPeer.ts';
import { LIBS, rawEpisode, rawSeries, startFakeMediaServer } from '../fakes/mediaServer.ts';

// Fill with Sonarr (docs/screens.md): Sam has Lost's first and last episodes of a season, with a gap
// between; Alex is watching the first. The gap is missing, and Sonarr is asked for it on its row or, with Fill gaps on,
// by the sync.
const ON_SERVER = '/data/mediapeer';
const LOST = (episode: number) => friendEpisode('Lost', 2004, '73739', 1, episode, { container: 'mkv' });
const SHOW = 'show:tvdb:73739';
const key = (episode: number) => `episode:tvdb:73739:1:${episode}`;
const KNOWN = { series: [{ tvdbId: 73739, title: 'Lost', year: 2004, episodes: Array.from({ length: 30 }, (_, i): [number, number] => [1, i + 1]) }] };

async function scenario(last: number, { sonarr: withSonarr = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mediapeer-fill-'));
  const friend = await startFakeFriend([{ item: LOST(1) }, { item: LOST(last) }]);
  const own = await startFakeMediaServer({ kind: 'emby', libraries: [LIBS.movies, LIBS.shows], items: [] });
  const saves = { root: join(dir, 'saves'), rootOnServer: '/data/saved' };
  const sonarr = withSonarr ? await startFakeArr('sonarr', join(dir, 'shows'), KNOWN) : undefined;
  const arr: ArrConfig | undefined = sonarr && { sonarr: { url: sonarr.url, key: sonarr.key }, saveRootOnArr: saves.root };
  const alex = await startMediaPeer('Alex', { pointers: { root: join(dir, 'pointers'), rootOnServer: ON_SERVER }, saves, ...(arr && { arr }), dir: join(dir, 'data') });
  const login = { kind: own.kind, url: own.url, adminUser: own.admin.name, adminPassword: own.admin.password, sharedLibraryIds: [LIBS.movies.itemId, LIBS.shows.itemId] };
  assert.equal((await alex.call('POST', '/api/setup/server', login)).status, 200);
  alex.store.put({ friends: [asFriend({ name: 'Sam', url: friend.url, outboundToken: FRIEND_TOKEN, inboundTokenHash: '00' })] });
  assert.equal((await alex.call('POST', '/api/write-mode', { movieLibraryId: LIBS.movies.itemId, tvLibraryId: LIBS.shows.itemId })).status, 200);
  const show = rawSeries(LIBS.shows, 'Lost', 2004, { Tvdb: '73739' });
  own.items.push(show);
  await alex.call('POST', '/api/sync');
  // Alex part way through the first episode, on its pointer.
  const pointer = rawEpisode(show, 1, 1, { Path: `${ON_SERVER}/${alex.store.pointers().find((p) => p.itemKey === keyOf(LOST(1)))!.relPath}` });
  own.items.push(pointer);
  own.setUserData(own.owner.Id, pointer.Id, { PlaybackPositionTicks: 9_000_000, PlayCount: 1, LastPlayedDate: new Date().toISOString() });
  const view = async (): Promise<View> => (await alex.call('GET', '/api/view')).body;
  return {
    alex,
    friend,
    sonarr,
    sync: async (): Promise<SyncResult> => (await alex.call('POST', '/api/sync')).body,
    fill: (itemKey: unknown) => alex.call('POST', '/api/fill', { itemKey }),
    missing: async () => ((await view()).otherEpisodes[SHOW] ?? []).filter((e): e is Extract<OtherEpisode, { state: 'missing' }> => e.state === 'missing'),
    searched: () => sonarr!.commands.filter((c) => c.name === 'EpisodeSearch').flatMap((c) => c.episodeIds.map((id: number) => sonarr!.episodes.find((e) => e.id === id).episodeNumber)),
    close: async () => {
      await alex.close();
      await friend.close();
      await own.close();
      await sonarr?.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('Fill with Sonarr on a missing episode asks Sonarr for it by the Get it back path, and the row says Sonarr is looking; anything else is refused', async () => {
  const t = await scenario(3);
  try {
    await t.sync();
    assert.deepEqual(await t.missing(), [{ state: 'missing', itemKey: key(2), season: 1, episode: 2 }], 'E01 is kept for watching, E03 streams: E02 is missing');

    const asked = await t.fill(key(2));
    assert.deepEqual([asked.status, asked.body.itemKey, asked.body.state], [200, key(2), 'asked']);
    assert.deepEqual(t.searched(), [2], 'an EpisodeSearch for that episode only');
    assert.deepEqual(t.sonarr!.episodes.filter((e) => e.monitored).map((e) => e.episodeNumber), [2], 'and only it is wanted');
    const [row] = await t.missing();
    assert.equal(row?.fill?.state, 'asked');

    for (const [body, status] of [[key(1), 409], [key(3), 409], ['episode:tvdb:73739:1', 400], [7, 400]] as const) assert.equal((await t.fill(body)).status, status, String(body));
    assert.deepEqual(t.searched(), [2], 'nothing else asked');
    assert.equal((await t.alex.call('POST', '/api/fill', { itemKey: key(2), extra: 1 })).status, 400);
  } finally {
    await t.close();
  }
});

test('without Sonarr the row cannot fill, and Fill gaps asks nothing', async () => {
  const t = await scenario(3, { sonarr: false });
  try {
    assert.equal((await t.alex.call('POST', '/api/settings', { save: { fillGaps: true } })).status, 200);
    const synced = await t.sync();
    assert.equal(synced.fill, undefined);
    assert.equal((await t.missing()).length, 1);
    assert.deepEqual([(await t.fill(key(2))).status, (await t.fill(key(2))).body.error], [409, 'Set up Sonarr in Settings first.']);
    assert.equal(t.alex.store.fills.all().length, 0);
  } finally {
    await t.close();
  }
});

test('Fill gaps on: a full sync asks Sonarr for the missing episodes, up to 20 at a time, once each; a fill goes once the episode is back, and after 7 days is asked again', async () => {
  const t = await scenario(27);
  try {
    assert.equal((await t.sync()).fill, undefined, 'off by default');
    assert.deepEqual(t.searched(), []);
    assert.equal((await t.alex.call('POST', '/api/settings', { save: { fillGaps: true } })).status, 200);
    const first = await eventually(async () => t.alex.store.get('lastSync')?.fill);
    assert.deepEqual(first, { asked: 20, failed: 0 }, 'turning it on starts a sync, which asks');
    assert.deepEqual(t.searched(), Array.from({ length: 20 }, (_, i) => i + 2), 'E02 to E21');
    assert.deepEqual((await t.sync()).fill, { asked: 5, failed: 0 });
    assert.equal((await t.sync()).fill, undefined, 'each asked once');
    assert.equal(t.searched().length, 25);

    t.friend.titles.set(keyOf(LOST(2)), { item: LOST(2) });
    await t.sync();
    assert.equal(t.alex.store.fills.get(key(2)), undefined, 'Sam has E02 now: its fill goes');
    assert.equal((await t.missing()).length, 24);

    const old = t.alex.store.fills.get(key(3))!;
    t.alex.store.fills.put({ ...old, askedAt: new Date(Date.now() - 8 * 86_400_000).toISOString() });
    assert.deepEqual((await t.sync()).fill, { asked: 1, failed: 0 }, 'asked 8 days ago: asked again');
    assert.deepEqual(t.searched().at(-1), 3);
  } finally {
    await t.close();
  }
});

test('Fill gaps asks only for shows someone hearts or is watching; a show only you saved is filled by its row alone', async () => {
  const t = await scenario(3);
  try {
    await t.sync();
    // The watching ends and the copy saved by you stays: a show on Kept safe that nobody hearts or watches.
    const [protectedTitle] = t.alex.store.get('protectedTitles');
    t.alex.store.put({ protectedTitles: [] });
    t.alex.store.saves.put({ itemKey: key(1), relPath: protectedTitle!.relPath.replace(/\.strm$/, '.mkv'), reasons: [], by: 'manual', createdAt: new Date().toISOString(), status: { state: 'queued' } });
    t.alex.store.put({ saveSettings: { ...t.alex.store.get('saveSettings'), fillGaps: true } });
    assert.equal(await fillStep(t.alex.store, { sonarr: { url: t.sonarr!.url, key: t.sonarr!.key }, saveRootOnArr: '/x' }), undefined);
    assert.deepEqual(t.searched(), []);
    assert.equal((await t.missing()).length, 1, 'still listed, with its button');
  } finally {
    await t.close();
  }
});
