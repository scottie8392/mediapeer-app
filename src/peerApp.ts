import type { Server } from 'node:http';
import { isRecord } from './domain.ts';
import { BadRequest, listen } from './http.ts';
import type { Config, Handler, Loop } from './http.ts';
import { readOnlyClient } from './mediaserver.ts';
import { groupPeerRoutes, join as joinGroup } from './groupRun.ts';
import { acceptPairing, callingFriend, liveInvites, parsePairRequest, withFriend } from './pairing.ts';
import { imageToFriend, playFromFriend, readSharedCatalog, sharedIndex, stillHas, streamToFriend } from './resolver.ts';
import type { Store } from './store.ts';

// The peer listener: what friends' MediaPeers call, and the links inside pointer files. It has no login gate: each
// friend's MediaPeer shows the token it got at pairing instead, which says which friend is calling.
export function createPeerApp(store: Store, config: Omit<Config, 'cliToken'>, loop: Loop): Server {
  const readShared = readSharedCatalog(store, () => config.folders.roots().pointers?.rootOnServer);
  const index = sharedIndex(readShared, () => {
    const setup = store.get('setup');
    return setup.state === 'linked' ? setup.sharedLibraryIds.join() : '';
  });

  const deps = { store, config, loop };
  // The group moved to a new network: this MediaPeer follows with the key it was sent, in the background.
  const follow = (code: string) => void joinGroup(deps, code, () => undefined).catch((err) => console.error(`MediaPeer could not follow the group to its new network: ${(err as Error).message}`));
  const routes: Record<string, Handler> = {
    ...groupPeerRoutes(deps, follow),
    'GET /api/peer/catalog': async ({ authorization }) => {
      const friend = callingFriend(store.get('friends'), authorization);
      if (!friend) return { status: 401, json: { error: 'Not paired with you.' } };
      if (!store.friendCatalog(friend.id)) void loop.syncNow().catch(() => undefined);
      if (store.get('setup').state !== 'linked') return { status: 503, json: { error: 'This MediaPeer has no media server linked yet.' } };
      const catalog = await readShared();
      index.remember(catalog);
      return { status: 200, json: catalog };
    },

    // Which of these titles this MediaPeer still shares, checked now (docs/screens.md): the friend's quick check
    // asks before it removes a copy.
    'POST /api/peer/has': async ({ authorization, body }) => {
      if (!callingFriend(store.get('friends'), authorization)) return { status: 401, json: { error: 'Not paired with you.' } };
      const setup = store.get('setup');
      if (setup.state !== 'linked') return { status: 503, json: { error: 'This MediaPeer has no media server linked yet.' } };
      const keys = parseTitleKeys(body);
      const { kind, url, serviceUser, apiKey } = setup;
      const client = readOnlyClient({ kind, url, token: serviceUser.token, userId: serviceUser.id, serverKey: apiKey });
      return { status: 200, json: { has: await stillHas(index, (ids) => client.listed(ids), keys) } };
    },

    'POST /api/peer/pair': async ({ body }) => {
      const now = new Date();
      const { friend, invites, tokenForPeer } = acceptPairing(store.get('invites'), parsePairRequest(body), now);
      store.put({ friends: withFriend(store.get('friends'), friend), invites: liveInvites(invites, now) });
      return { status: 200, json: { name: config.name, token: tokenForPeer } };
    },
  };

  return listen(routes, {
    '/play/': (req, res, path) => playFromFriend(req, res, path, store),
    '/api/peer/stream/': (req, res, path) => streamToFriend(req, res, path, store, index),
    '/api/peer/image/': (req, res, path) => imageToFriend(req, res, path, store, index),
  });
}

const MAX_TITLE_KEYS = 1000;

function parseTitleKeys(body: unknown): string[] {
  const keys = isRecord(body) && Array.isArray(body.keys) ? body.keys : undefined;
  if (!keys || keys.length > MAX_TITLE_KEYS || !keys.every((k): k is string => typeof k === 'string' && k.length <= 200 && /^(movie|episode):/.test(k))) {
    throw new BadRequest(`Send {"keys": [...]}: up to ${MAX_TITLE_KEYS} movie or episode keys, such as "movie:tmdb:603".`);
  }
  return [...new Set(keys)];
}
