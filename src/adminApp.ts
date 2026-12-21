import { readFile } from 'node:fs/promises';
import type { IncomingMessage, Server } from 'node:http';
import type { Socket } from 'node:net';
import { hostname } from 'node:os';
import { extname, resolve, sep } from 'node:path';
import { episodePrefix, parseReleaseTarget, parseSaveTarget, parseServer, parseServerLogin, parseSettings } from './adminParse.ts';
import type { ServerLogin } from './adminParse.ts';
import { arrConfig, getBackFrom } from './arr.ts';
import { arrRoutes } from './arrRoutes.ts';
import { qualityRoutes } from './qualityRoutes.ts';
import { checkTrash, removeAllTrash, trashBlocksJoining, trashView, trashWrites } from './trashRun.ts';
import { answerAsk } from './asks.ts';
import { gate, startThrottle, viaTailscale } from './auth.ts';
import type { Who } from './auth.ts';
import { authRoutes } from './authRoutes.ts';
import { isRecord, KIND_NAME, parseFriendId } from './domain.ts';
import type { Ask, Friend, MemberId } from './domain.ts';
import { duplicates } from './duplicates.ts';
import { FEEDBACK_REPO, feedbackDetails, IN_BETA } from './feedback.ts';
import { fillGap } from './fills.ts';
import { removeFriend, removalOf } from './friends.ts';
import * as groups from './groupRun.ts';
import { hook, move, NotReady, unhook } from './hookup.ts';
import { startJobs } from './jobs.ts';
import type { Job, JobKind, Report } from './jobs.ts';
import { BadRequest, listen, NotFound, send } from './http.ts';
import type { Config, Handler, Loop, Reply, Streamer } from './http.ts';
import { authenticate, careClient, findServers, mediapeerApiKey, readOnlyClient, SERVER_URLS, setupClient } from './mediaserver.ts';
import { checkLink, linkProblem } from './link.ts';
import { decodeCode, isOwnCode, issueCode, liveInvites, PairingError, redeemCode, withFriend } from './pairing.ts';
import { releaseCopies } from './release.ts';
import { posterFromFriend } from './resolver.ts';
import { diskOf, manualSave } from './saver.ts';
import type { Disk } from './saver.ts';
import { linkServiceUser, SERVICE_USER_NAME, shareLibraries } from './serviceUser.ts';
import { friendCatalogs } from './store.ts';
import type { Store } from './store.ts';
import type { Tailscale, TailscaleState } from './tailscale.ts';
import { buildLibrary, buildView, friendOnline, friendViews, shownPointers } from './view.ts';
import type { TailscaleView } from './view.ts';

// The admin listener: the web page, the JSON API it calls, and the login gate in front of both.

const DEFAULT_WEB_DIR = new URL('../web/', import.meta.url).pathname;

const LOOPBACK_ONE = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

// The libraries a friend can be shown: movies, TV, and mixed ones (no type).
const SHAREABLE = new Set([undefined, 'movies', 'tvshows', 'mixed']);

export function createAdminApp(store: Store, config: Config, loop: Loop): Server {
  const throttle = startThrottle();
  const syncLater = () => void loop.syncNow().catch(() => undefined);
  // Long work runs as a job (jobs.ts). With "Prefer: respond-async", as the page sends it, the call answers 202 with
  // the job at once and the page follows it in GET /api/view; without, it answers when the work ends, as before.
  const jobs = startJobs();
  const longWork = async <T>(prefer: string | undefined, kind: JobKind, work: (report: Report) => Promise<T>, answer: (value: T) => unknown, as?: string, writes?: Job['writes']): Promise<Reply> => {
    const { job, result } = jobs.start(kind, work, as, writes);
    if (/(^|[\s,;])respond-async\b/i.test(prefer ?? '')) return { status: 202, json: { job }, headers: { 'preference-applied': 'respond-async' } };
    return { status: 200, json: answer(await result) };
  };
  const friendOf = (id: string): Friend => {
    const friend = store.get('friends').find((f) => f.id === parseFriendId(id));
    if (!friend) throw new NotFound('No friend with that id. GET /api/friends lists them.');
    return friend;
  };
  // Undo everything when the member leaves the group or takes MediaPeer out: a trash job of its own, writing to the
  // apps it names, so Home says MediaPeer is changing their settings while it runs.
  const undoAllTrash = (): Promise<void> => {
    const writes = trashWrites(store);
    return writes.length ? jobs.start('trash', (report) => removeAllTrash(store, report), 'remove-all', writes).result : removeAllTrash(store);
  };
  let removing: Friend | undefined;
  const groupDeps = { store, config, loop };
  // Starting or joining a group waits for the TRaSH minimum when Radarr or Sonarr is connected, by the stored check, so
  // the press answers at once. With no check yet, one starts as the trash job, which the Quality tab follows.
  const mustMeetTrash = () => {
    const blocks = trashBlocksJoining(store);
    if (blocks) throw new NotReady('Finish the Quality check first: open the Quality tab and press Fix it, then join.');
    if (blocks === undefined) {
      jobs.start('trash', (report) => checkTrash(store, report, { files: true }), 'check');
      throw new NotReady('MediaPeer is checking your Radarr and Sonarr for the Quality check first. Open the Quality tab to follow it, then join.');
    }
  };
  // An invite pasted ({code}), or the one a friend connected by code offered ({from: <friend id>}).
  const inviteOf = (body: unknown): string => {
    const { code, from } = isRecord(body) ? body : {};
    if (typeof code === 'string') return code;
    const offer = store.get('groupOffers').find((o) => o.from === from);
    if (offer) return offer.code;
    throw new BadRequest('Send the invite as {"code": "MPG1-..."}, or {"from": "<friend id>"} for one a friend offered.');
  };
  const adminClient = (login: ServerLogin) => setupClientFor(login, config.serviceUserName ?? SERVICE_USER_NAME);
  const { folders } = config;
  const webDir = config.webDir ?? DEFAULT_WEB_DIR;
  const disk = (): Disk | undefined => {
    const saves = folders.roots().saves;
    if (!saves) return undefined;
    try {
      return (config.statfs ?? diskOf)(saves.root);
    } catch {
      return undefined;
    }
  };

  // The linked server, through MediaPeer's own API key: what needs no admin login once setup is done.
  const linked = () => {
    const setup = store.get('setup');
    if (setup.state !== 'linked' || !setup.apiKey) throw new NotReady('Link your media server with an admin login first.');
    return { setup, conn: { kind: setup.kind, url: setup.url, token: setup.apiKey } };
  };
  const shareable = async () => {
    const { setup, conn } = linked();
    return (await setupClient(conn, setup.serviceUser.name).libraries()).filter((lib) => SHAREABLE.has(lib.collectionType));
  };

  const routes: Record<string, Handler> = {
    'POST /api/setup/find': async () => ({ status: 200, json: { found: await findServers(config.findUrls ?? SERVER_URLS) } }),

    'POST /api/setup/libraries': async ({ body }) => {
      const admin = await adminClient(parseServerLogin(body));
      const libraries = await admin.libraries();
      return { status: 200, json: libraries.map(({ id, name, collectionType }) => ({ id, name, collectionType })) };
    },

    // A user already named like the service user is taken over only with its id sent back as adoptUserId, after the
    // answer {state: "confirm-adopt", user} showed it; until then nothing on the server changes.
    'POST /api/setup/server': async ({ body }) => {
      const login = parseServerLogin(body);
      const sharedLibraryIds = isRecord(body) && Array.isArray(body.sharedLibraryIds) ? body.sharedLibraryIds : undefined;
      if (!sharedLibraryIds?.every((id): id is string => typeof id === 'string')) throw new BadRequest('sharedLibraryIds must be a list of library ids.');
      const adoptUserId = isRecord(body) ? body.adoptUserId : undefined;
      if (adoptUserId !== undefined && typeof adoptUserId !== 'string') throw new BadRequest('adoptUserId must be the id of the user in the confirm-adopt answer.');
      const admin = await adminClient(login);
      const before = store.get('setup');
      // Its own user from an earlier setup needs no new yes; a user only linked by its token (link-existing) does.
      const own = before.state === 'linked' && before.apiKey ? before.serviceUser.id : undefined;
      const outcome = await linkServiceUser(admin, sharedLibraryIds, [adoptUserId, own].filter((id) => id !== undefined));
      if (outcome.state === 'confirm-adopt') return { status: 200, json: outcome };
      if (outcome.state === 'admin') {
        const sv = KIND_NAME[login.kind];
        return { status: 409, json: { error: `Your ${sv} already has an administrator called ${outcome.user.name}. MediaPeer never changes an administrator: rename that user in ${sv}, then try again.` } };
      }
      const { serviceUser } = outcome;
      const apiKey = await mediapeerApiKey({ kind: login.kind, url: login.url, token: admin.token });
      store.put({ setup: { state: 'linked', kind: login.kind, url: login.url, serviceUser, sharedLibraryIds, apiKey } });
      // The page shows what the check found; one that failed says why, and the page offers to check again.
      await folders.check().catch(() => undefined);
      syncLater();
      return { status: 200, json: { state: 'linked', kind: login.kind, url: login.url, serviceUser: serviceUser.name, sharedLibraryIds } };
    },

    'POST /api/setup/link-existing': async ({ body }) => {
      const server = parseServer(body);
      if (!isRecord(body) || typeof body.token !== 'string') throw new BadRequest('Send kind ("emby" or "jellyfin"), url and token, and userId if you have it.');
      const conn = { ...server, token: body.token, userId: typeof body.userId === 'string' ? body.userId : undefined };
      const user = await readOnlyClient(conn).user();
      const sharedLibraryIds = await readOnlyClient({ ...conn, userId: user.id }).viewIds();
      store.put({ setup: { state: 'linked', kind: conn.kind, url: conn.url, serviceUser: { id: user.id, name: user.name, token: conn.token }, sharedLibraryIds } });
      // Without an admin login there is no API key to ask with: the page says so.
      await folders.check().catch(() => undefined);
      syncLater();
      return { status: 200, json: { state: 'linked', kind: conn.kind, url: conn.url, user: user.name, sharedLibraryIds } };
    },

    'POST /api/folders/check': async () => ({ status: 200, json: await folders.check() }),

    'GET /api/libraries': async () => ({ status: 200, json: (await shareable()).map(({ id, name, collectionType }) => ({ id, name, collectionType })) }),

    'POST /api/sharing': async ({ body }) => {
      const ids = isRecord(body) && Object.keys(body).length === 1 && Array.isArray(body.sharedLibraryIds) ? body.sharedLibraryIds : undefined;
      if (!ids?.every((id): id is string => typeof id === 'string')) throw new BadRequest('Send {"sharedLibraryIds": [...]}, the libraries your friend sees, from GET /api/libraries.');
      const libraries = await shareable();
      const unknown = ids.find((id) => !libraries.some((lib) => lib.id === id));
      if (unknown !== undefined) throw new BadRequest(`${unknown} is not one of your movie or TV libraries in GET /api/libraries.`);
      const { setup, conn } = linked();
      const sharedLibraryIds = [...new Set(ids)];
      await shareLibraries(setupClient(conn, setup.serviceUser.name), setup.serviceUser.id, sharedLibraryIds);
      const now = store.get('setup');
      if (now.state === 'linked') store.put({ setup: { ...now, sharedLibraryIds } });
      return { status: 200, json: { sharedLibraryIds } };
    },

    'GET /api/users': async () => {
      const { setup, conn } = linked();
      const users = (await careClient(conn).users()).filter((u) => u.id !== setup.serviceUser.id);
      return { status: 200, json: users.map(({ id, name, policy }) => ({ id, name, admin: policy.admin })) };
    },

    // A code for one more friend. Codes made before stay valid until used or expired.
    'POST /api/pair/code': async () => {
      const now = new Date();
      const { code, invite } = issueCode(await config.publicUrl(), now);
      store.put({ invites: [...liveInvites(store.get('invites'), now), invite] });
      return { status: 200, json: { code, expiresAt: invite.expiresAt } };
    },

    // Connects with the code's MediaPeer: a new friend, or one already connected at that address, updated with the same
    // id. The link to it is checked first (link.ts): one that cannot work answers 502 at once, with the reason as
    // error and the check as link.
    'POST /api/pair/redeem': async ({ body, prefer }) => {
      if (!isRecord(body) || typeof body.code !== 'string') throw new BadRequest('Send the code as {"code": "..."}.');
      const code = body.code;
      const { url, secret } = decodeCode(code);
      if (isOwnCode(store.get('invites'), secret) || url === (await config.publicUrl())) throw new PairingError('own-code', 'That code is your own. Send it to your friend.');
      // Reaching the friend can take seconds the first time: the page follows it as the pair job.
      const connect = async (report: Report) => {
        const link = await checkLink(url, config.tailscale, report);
        if (link.state !== 'ok') throw new PairingError('unreachable', linkProblem(link), link);
        const friends = withFriend(store.get('friends'), await redeemCode(code, { name: config.name, url: await config.publicUrl() }));
        store.put({ friends });
        syncLater();
        const friend = friends.find((f) => f.url === url)!;
        return { state: 'paired', friend: friend.name, id: friend.id };
      };
      return longWork(prefer, 'pair', connect, (paired) => paired);
    },

    // The link to a friend's MediaPeer ({friend}, or {} for the first friend), or to a code's ({code}), step by step
    // (link.ts).
    'POST /api/link/check': async ({ body }) => {
      const { code, friend } = isRecord(body) ? body : {};
      if ((code !== undefined && typeof code !== 'string') || (friend !== undefined && typeof friend !== 'string')) {
        throw new BadRequest('Send {"friend": "<id>"} for a friend, {} for the first friend, or {"code": "..."} for a code.');
      }
      const url = code !== undefined ? decodeCode(code).url : friend !== undefined ? friendOf(friend).url : store.get('friends')[0]?.url;
      if (!url) throw new NotReady('Not paired yet. Send {"code": "..."} to check the link to the MediaPeer that made the code.');
      return { status: 200, json: await checkLink(url, config.tailscale) };
    },

    'GET /api/friends': async () => ({ status: 200, json: { friends: friendViews(store.get('friends'), store.get('lastSync'), shownPointers(store.get('dryRun'), store.get('writeMode'))) } }),

    // What removing the friend takes away, for its confirm (friends.ts).
    'GET /api/friends/<id>/removal': async ({ params }) => ({ status: 200, json: removalOf(store, friendOf(params.id).id) }),

    // Removes a friend as a job in the sync's lane. One removal at a time: asking for the same friend joins it.
    'POST /api/friends/remove': async ({ body, prefer }) => {
      if (!isRecord(body) || typeof body.friend !== 'string') throw new BadRequest('Send the friend to remove as {"friend": "<id>"}; GET /api/friends lists them.');
      const friend = friendOf(body.friend);
      if (removing && removing.id !== friend.id) throw new NotReady(`Removing ${removing.name} is under way. Try again when it is done.`);
      removing = friend;
      const work = (report: Report) => removeFriend(store, loop, friend.id, report).finally(() => (removing = undefined));
      return longWork(prefer, 'remove', work, (sync) => ({ removed: friend.id, sync }));
    },

    'POST /api/sync': async ({ prefer }) => longWork(prefer, 'sync', (report) => loop.syncNow(report), (result) => result),

    'POST /api/write-mode': async ({ body, prefer }) => {
      if (!isRecord(body) || typeof body.movieLibraryId !== 'string' || typeof body.tvLibraryId !== 'string') {
        throw new BadRequest('Send movieLibraryId and tvLibraryId: the libraries that get MediaPeer\'s Movies and TV folders.');
      }
      const { onlyKeys } = body;
      if (onlyKeys !== undefined && !(Array.isArray(onlyKeys) && onlyKeys.length > 0 && onlyKeys.every((k) => typeof k === 'string'))) {
        throw new BadRequest('onlyKeys must be a non-empty list of item keys, such as "movie:tmdb:603". Leave it out to write every pointer.');
      }
      const ids = { movieLibraryId: body.movieLibraryId, tvLibraryId: body.tvLibraryId, ...(onlyKeys && { onlyKeys }) };
      const pointers = folders.need('pointers');
      const add = async (report: Report) => {
        await loop.serial(() => hook(store, pointers, ids, folders.roots().saves, report));
        return loop.syncNow(report);
      };
      return longWork(prefer, 'add', add, (sync) => ({ writeMode: store.get('writeMode'), sync }));
    },

    'POST /api/unhook': async ({ prefer }) => {
      const pointers = folders.need('pointers');
      return longWork(prefer, 'unhook', (report) => loop.serial(async () => {
        const unhooked = await unhook(store, pointers, report);
        // Taking MediaPeer out puts Radarr and Sonarr back too; an app that does not answer keeps its record for Undo,
        // and the job's error says so.
        await undoAllTrash().catch((err: Error) => {
          throw new Error(`MediaPeer is out of your libraries, but it couldn't undo its Quality changes. ${err.message} Then press Undo everything on the Quality tab.`);
        });
        return unhooked;
      }), (unhooked) => unhooked);
    },

    'POST /api/titles/move': async ({ body, prefer }) => {
      const shape = 'Send {"movieLibraryId", "tvLibraryId"}: a movies library and a TV library from GET /api/libraries.';
      if (!isRecord(body) || Object.keys(body).length !== 2 || typeof body.movieLibraryId !== 'string' || typeof body.tvLibraryId !== 'string') throw new BadRequest(shape);
      const ids = { movieLibraryId: body.movieLibraryId, tvLibraryId: body.tvLibraryId };
      const libraries = await shareable();
      const is = (id: string, type: string) => libraries.some((lib) => lib.id === id && lib.collectionType === type);
      if (!is(ids.movieLibraryId, 'movies') || !is(ids.tvLibraryId, 'tvshows')) throw new BadRequest(shape);
      const pointers = folders.need('pointers');
      return longWork(prefer, 'move', (report) => loop.serial(() => move(store, pointers, ids, folders.roots().saves, report)), () => ids);
    },

    'GET /api/saves': async () => ({ status: 200, json: { protected: store.get('protectedTitles'), saves: store.saves.all() } }),

    // Stream instead (docs/screens.md): a movie or an episode, or every copy of a show or one of its seasons.
    'POST /api/saves/release': async ({ body }) => {
      const target = parseReleaseTarget(body);
      const keys = 'itemKey' in target ? [target.itemKey] : store.saves.all().flatMap((r) => (r.itemKey.startsWith(episodePrefix(target)) ? [r.itemKey] : []));
      const outcome = await loop.serial(() => releaseCopies(store, folders.roots(), keys));
      if (!outcome.ok) return { status: outcome.status, json: { error: outcome.error } };
      void loop.quickCheck(true).catch(() => undefined);
      return { status: 200, json: { releasing: outcome.releasing } };
    },

    // One title answers its record; a whole show or one season answers how many episodes it put in the queue.
    'POST /api/saves': async ({ body }) => {
      folders.need('saves');
      const target = parseSaveTarget(body);
      if ('itemKey' in target) {
        const saved = manualSave(store, [target.itemKey]);
        if (saved.uhd.length) return { status: 409, json: { error: 'Your friends have it only in 4K, so it streams. Turn on Save 4K copies to my box in Settings to save 4K copies.' } };
        const [record] = saved.records;
        if (!record) return { status: 404, json: { error: 'No pointer has that item key.' } };
        loop.kickSaver();
        return { status: 200, json: record };
      }
      const prefix = episodePrefix(target);
      const episodes = store.pointers().flatMap((p) => (p.itemKey.startsWith(prefix) ? [p.itemKey] : []));
      if (episodes.length === 0) return { status: 404, json: { error: target.season === undefined ? 'No pointer is an episode of that show.' : 'No pointer is an episode of that season.' } };
      const { queued } = manualSave(store, episodes);
      loop.kickSaver();
      return { status: 200, json: { queued } };
    },

    'GET /api/asks': async () => ({ status: 200, json: { asks: sortAsks(store.asks.all()) } }),

    'POST /api/asks': async ({ body }) => {
      if (!isRecord(body) || typeof body.itemKey !== 'string' || (body.answer !== 'yes' && body.answer !== 'no') || Object.keys(body).length !== 2) {
        throw new BadRequest('Send {"itemKey": "...", "answer": "yes" or "no"}.');
      }
      const { itemKey, answer } = body;
      const ask = await loop.serial(() => answerAsk(store, itemKey, answer, getBackFrom(arrConfig(store.get('arr'), folders.roots().saves?.root))));
      return ask ? { status: 200, json: ask } : { status: 404, json: { error: 'No question about that title.' } };
    },

    // Fill with Sonarr on a missing episode's row (fills.ts): what Sonarr said, kept on the row.
    'POST /api/fill': async ({ body }) => {
      if (!isRecord(body) || typeof body.itemKey !== 'string' || !/^episode:(tvdb|tmdb|imdb):[^:]+:\d+:\d+$/.test(body.itemKey) || Object.keys(body).length !== 1) {
        throw new BadRequest('Send {"itemKey": "episode:tvdb:<id>:<season>:<episode>"}.');
      }
      const itemKey = body.itemKey;
      const answer = await loop.serial(() => fillGap(store, arrConfig(store.get('arr'), folders.roots().saves?.root), itemKey));
      return answer.ok ? { status: 200, json: answer.fill } : { status: answer.status, json: { error: answer.error } };
    },

    'GET /api/settings': async () => ({ status: 200, json: { protect: store.get('protectSettings'), save: store.get('saveSettings'), access: store.get('access') } }),

    'POST /api/settings': async ({ body, remote }) => {
      const settings = parseSettings(body, store.get('protectSettings'), store.get('saveSettings'), store.get('access'));
      // MediaPeer's own Tailscale node never opens this page, and the friend's connections come from this box.
      if (settings.access.tailscaleOnly && config.tailscale) return { status: 409, json: { error: 'MediaPeer runs its own Tailscale, which never opens this page. Leave this off.' } };
      // Turned on from an address it would then refuse, the page would lock its own user out.
      if (settings.access.tailscaleOnly && !viaTailscale(remote)) return { status: 409, json: { error: 'Open this page over Tailscale first, then turn this on.' } };
      store.put({ protectSettings: settings.protect, saveSettings: settings.save, access: settings.access });
      loop.kickSaver();
      syncLater();
      return { status: 200, json: settings };
    },

    'GET /api/dry-run': async () => {
      const dryRun = store.get('dryRun');
      return dryRun ? { status: 200, json: dryRun } : { status: 404, json: { error: 'No dry-run yet: link a server, pair, and sync.' } };
    },

    'GET /api/view': async () => {
      const [setup, friends, invites, lastSync, writeMode, dryRun] = [store.get('setup'), store.get('friends'), store.get('invites'), store.get('lastSync'), store.get('writeMode'), store.get('dryRun')];
      const [saveSettings, protectSettings, protectedTitles] = [store.get('saveSettings'), store.get('protectSettings'), store.get('protectedTitles')];
      const view = buildView({
        name: config.name,
        // In a group, a friend connected by code who hasn't joined it is not reached, and that is no problem: their row
        // says where their invite is.
        waiting: store.get('group') ? friends.filter((f) => !f.member).map((f) => f.id) : [],
        ...{ setup, friends, invites, lastSync, writeMode, dryRun, saveSettings, protectSettings, protectedTitles },
        own: store.get('ownCatalog'),
        removed: store.removed.all(),
        fills: store.fills.all(),
        played: store.get('playedEpisodes') ?? [],
        betterCopies: store.get('betterCopies'),
        asked1080: store.get('asked1080'),
        saves: store.saves.all(),
        asks: store.asks.all(),
        folders: folders.status(),
        folderSet: folders.roots().saves !== undefined,
        disk: disk(),
        arr: store.get('arr'),
        access: store.get('access'),
        tailscale: await tailscaleView(),
        jobs: jobs.latest(),
        endedJobs: jobs.ended(),
        syncing: loop.progress() ?? null,
        copies: loop.copies(),
      });
      const ts = await tailscaleState();
      const { group, offers } = groups.groupView(store, ts, (id) => friendOnline(lastSync, id));
      return { status: 200, json: { ...view, beta: IN_BETA, group, groupOffers: offers, quality: { trash: trashView(store), upgrading: { you: store.get('upgrading') ?? null, friends: friends.map((f) => ({ id: f.id, upgrading: store.friendCatalog(f.id)?.upgrading ?? null })) } } } };
    },

    'GET /api/library': async () => ({
      status: 200,
      json: buildLibrary(store.get('friends'), shownPointers(store.get('dryRun'), store.get('writeMode')), friendCatalogs(store), store.saves.all()),
    }),

    // The titles your group holds twice or more (duplicates.ts), from the catalogs the last syncs read. Worked out on
    // each call, not in the view the page polls: only Settings asks.
    'GET /api/duplicates': async () => {
      const read = store.get('friends').flatMap(({ id, name }) => {
        const catalog = store.friendCatalog(id);
        return catalog ? [{ id, name, catalog }] : [];
      });
      return { status: 200, json: duplicates(store.get('ownCatalog'), read) };
    },

    // Send feedback (docs/feedback.md): the block the page shows, and puts in the issue only if the user leaves it checked.
    'GET /api/feedback/details': async () => {
      const { name, serviceUserName, findUrls = [], arrFindUrls } = config;
      const { pointers: p, saves } = folders.roots();
      const ts = await tailscaleState();
      const own = [await config.publicUrl().catch(() => undefined), config.playBase(), ...(ts.state === 'running' ? [ts.address, ts.name] : [])];
      const extra = [name, hostname(), ...own, p?.root, p?.rootOnServer, saves?.root, saves?.rootOnServer, serviceUserName, ...findUrls, ...Object.values(arrFindUrls ?? {}).flat()];
      return { status: 200, json: { repo: config.feedbackRepo ?? FEEDBACK_REPO, details: feedbackDetails(store, { quickSeconds: config.quickSeconds ?? 0, extra }) } };
    },

    // A group (docs/groups.md; groupRun.ts). Starting or joining one needs the TRaSH minimum first, when Radarr or
    // Sonarr is connected (docs/reference.md, "The TRaSH minimum"). Starting, joining, leaving, removing and moving run as the group job.
    'POST /api/group/start': async ({ body, prefer }) => {
      const { token, email, password } = isRecord(body) ? body : {};
      if (typeof token !== 'string' || (email !== undefined && typeof email !== 'string') || (password !== undefined && typeof password !== 'string')) {
        throw new BadRequest('Send {"token": "tskey-api-...", "email"?: "...", "password"?: "..."}.');
      }
      mustMeetTrash();
      const secret = await groups.setUp(groupDeps, token, email?.trim() || undefined);
      return longWork(prefer, 'group', (report) => groups.start(groupDeps, { secret, email, password }, report), (r) => r);
    },

    // The start page's look at a pasted token (GET calls to Tailscale only): {"login": "..." | null}, or why not.
    'POST /api/group/check': async ({ body }) => {
      const { token, email } = isRecord(body) ? body : {};
      if (typeof token !== 'string' || (email !== undefined && typeof email !== 'string')) throw new BadRequest('Send {"token": "tskey-api-...", "email"?: "..."}.');
      return { status: 200, json: await groups.check(groupDeps, token, email?.trim() || undefined) };
    },

    // {"for": "<friend id>"}: an invite for a friend connected by code, whose row then says they are invited.
    'POST /api/group/invite': async ({ body }) => {
      const forFriend = isRecord(body) && body.for !== undefined ? parseFriendId(body.for) : undefined;
      if (isRecord(body) && body.for !== undefined && !forFriend) throw new BadRequest('Send {"for": "<friend id>"}, or nothing for an invite for anyone.');
      return { status: 200, json: await groups.invite(groupDeps, forFriend) };
    },

    'POST /api/group/preview': async ({ body }) => ({ status: 200, json: groups.preview(store, inviteOf(body)) }),

    // Pressing Join the group is the consent (docs/groups.md): the call says so with {"consent": true}.
    'POST /api/group/join': async ({ body, prefer }) => {
      const code = inviteOf(body);
      if (!isRecord(body) || body.consent !== true) throw new BadRequest('Send {"consent": true} with the invite: joining shares your ticked libraries with every member.');
      // An invite that cannot be used here is told at once; what follows runs behind the group the page shows.
      groups.preview(store, code);
      mustMeetTrash();
      return longWork(prefer, 'group', (report) => groups.join(groupDeps, code, report), (r) => r);
    },

    'POST /api/group/offers/decline': async ({ body }) => {
      const from = isRecord(body) ? body.from : undefined;
      store.put({ groupOffers: store.get('groupOffers').filter((o) => o.from !== from) });
      return { status: 200, json: {} };
    },

    'POST /api/group/leave': async ({ body, prefer }) => {
      const { handTo, withoutAdmin } = isRecord(body) ? body : {};
      const opts = { ...(typeof handTo === 'string' && { handTo: handTo as MemberId }), withoutAdmin: withoutAdmin === true };
      return longWork(prefer, 'group', async (report) => {
        const sync = await groups.leave(groupDeps, opts, report);
        await undoAllTrash().catch((err: Error) => {
          throw new Error(`You left the group, but MediaPeer couldn't undo its Quality changes. ${err.message} Then press Undo everything on the Quality tab.`);
        });
        return sync;
      }, (sync) => ({ left: true, sync }));
    },

    // What removing a member takes away, for its confirm: the same counts as removing a friend.
    'GET /api/group/members/<id>/removal': async ({ params }) => ({ status: 200, json: removalOf(store, groups.memberFriend(store, params.id as MemberId).id) }),

    'POST /api/group/remove': async ({ body, prefer }) => {
      if (!isRecord(body) || typeof body.member !== 'string') throw new BadRequest('Send {"member": "<member id>"}.');
      const id = body.member as MemberId;
      return longWork(prefer, 'group', (report) => groups.remove(groupDeps, id, report), (sync) => ({ removed: id, sync }));
    },

    'POST /api/group/admins': async ({ body }) => {
      if (!isRecord(body) || typeof body.member !== 'string') throw new BadRequest('Send {"member": "<member id>"}.');
      await groups.makeAdmin(groupDeps, body.member as MemberId);
      return { status: 200, json: {} };
    },

    'POST /api/group/account': async ({ body }) => {
      if (!isRecord(body) || typeof body.email !== 'string' || typeof body.password !== 'string') throw new BadRequest('Send {"email": "...", "password": "..."}.');
      await groups.setAccount(groupDeps, { email: body.email, password: body.password });
      return { status: 200, json: {} };
    },

    // The group's login, on a group admin's MediaPeer: only after Show, behind this page's own login.
    'POST /api/group/account/reveal': async () => {
      const login = store.get('groupLogin');
      if (!login) throw new NotReady("This MediaPeer does not keep the group's login.");
      return { status: 200, json: login };
    },

    'POST /api/group/move': async ({ body, prefer }) => {
      if (!isRecord(body) || typeof body.token !== 'string') throw new BadRequest('Send {"token": "tskey-api-..."}.');
      const token = body.token;
      return longWork(prefer, 'group', (report) => groups.move(groupDeps, token, report), (r) => r);
    },

    'GET /api/tailscale': async () => ({ status: 200, json: await tailscaleState() }),

    'POST /api/tailscale/login': async () => ({ status: 200, json: await ownTailscale().login() }),

    'POST /api/tailscale/logout': async () => ({ status: 200, json: await ownTailscale().logout() }),

    'GET /': () => webFile(webDir, 'index.html'),

    ...authRoutes(store, throttle),
    ...arrRoutes(store, config),
    ...qualityRoutes(store, longWork),
  };

  const streamers: Record<string, Streamer> = {
    '/web/': async (_req, res, path) => send(res, await webFile(webDir, path.slice('/web/'.length))),
    '/api/poster/': (req, res, path) => posterFromFriend(req, res, path, store),
  };
  const server = listen(routes, streamers, (req, path) => adminGuard(req) ?? gated(req, path));
  // The own Tailscale node hands each connection from the tailnet to 127.0.0.1 (docs/container.md, premise 2): none
  // of them may reach this page. The mediapeer command comes in on 127.0.0.2, the home network on the box's address.
  if (config.tailscale) server.prependListener('connection', (socket: Socket) => LOOPBACK_ONE.has(socket.localAddress ?? '') && socket.destroy());
  return server;

  function tailscaleState(): Promise<TailscaleState> {
    return config.tailscale ? config.tailscale.state() : Promise.resolve({ state: 'off' });
  }

  // The view adds the port the friend calls, so the page can offer an access rule that opens only that.
  async function tailscaleView(): Promise<TailscaleView> {
    const now = await tailscaleState();
    return now.state === 'running' ? { ...now, port: config.peerPort } : now;
  }

  function ownTailscale(): Tailscale {
    if (!config.tailscale) throw new NotReady('MediaPeer does not run its own Tailscale here (MEDIAPEER_TAILSCALE is off).');
    return config.tailscale;
  }

  // The first address someone logged in opened this page at: in a container MediaPeer cannot know the box's own
  // address, and the media server reaches the peer listener there too (serve.ts, the play base).
  function learnPlayHost(host: string | undefined) {
    if (store.get('playHost') || !host || !URL.canParse(`http://${host}`)) return;
    const name = new URL(`http://${host}`).hostname;
    if (!/^(127\.|\[::1\]$|localhost$)/i.test(name)) store.put({ playHost: name });
  }

  function gated(req: IncomingMessage, path: string): Reply | Who {
    const access = config.tailscale ? { tailscaleOnly: false } : store.get('access');
    const state = { access, sessions: store.get('sessions'), cliToken: config.cliToken, now: Date.now(), waitSeconds: (a: string) => throttle.waitSeconds(a, Date.now()) };
    const verdict = gate({ method: req.method ?? '', path, remote: req.socket.remoteAddress, cookie: req.headers.cookie, authorization: req.headers.authorization }, state);
    if ('via' in verdict) {
      if (verdict.via === 'session') learnPlayHost(req.headers.host);
      return verdict;
    }
    const { status, retryAfter, ...json } = verdict;
    return { status, json, ...(retryAfter !== undefined && { headers: { 'retry-after': String(retryAfter) } }) };
  }
}

// Another web site open in the same browser must not drive the admin API: a cross-site POST cannot send
// application/json without the browser asking first, and a page from elsewhere names itself in Origin.
function adminGuard(req: IncomingMessage): Reply | undefined {
  const { origin, host } = req.headers;
  if (origin !== undefined && (!URL.canParse(origin) || new URL(origin).host !== host?.toLowerCase())) {
    return { status: 403, json: { error: 'Only the MediaPeer page itself can use this.' } };
  }
  const type = req.headers['content-type']?.split(';')[0]!.trim().toLowerCase();
  if (req.method === 'POST' && type !== 'application/json') return { status: 415, json: { error: 'Send the request as JSON, with content-type: application/json.' } };
  return undefined;
}

const WEB_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

// A file of the page, by its path under the web folder. Hidden names, "..", and other file types answer 404.
async function webFile(dir: string, name: string): Promise<Reply> {
  const notFound: Reply = { status: 404, json: { error: 'Not found.' } };
  let rel: string;
  try {
    rel = decodeURIComponent(name);
  } catch {
    return notFound;
  }
  const type = WEB_TYPES[extname(rel).toLowerCase()];
  if (!type || rel.includes('\\') || rel.includes('\0') || rel.split('/').some((part) => part === '' || part.startsWith('.'))) return notFound;
  const base = resolve(dir);
  const file = resolve(base, rel);
  if (!file.startsWith(base + sep)) return notFound;
  try {
    return { status: 200, file: { data: await readFile(file), type } };
  } catch {
    return notFound;
  }
}

async function setupClientFor(login: ServerLogin, serviceUserName: string) {
  const token = 'adminKey' in login ? login.adminKey : (await authenticate(login, login.adminUser, login.adminPassword)).token;
  return { ...setupClient({ kind: login.kind, url: login.url, token }, serviceUserName), token };
}

const sortAsks = (asks: Ask[]) => [...asks].sort((a, b) => Number(b.state === 'open') - Number(a.state === 'open') || b.askedAt.localeCompare(a.askedAt));
