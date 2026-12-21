import { randomBytes } from 'node:crypto';
import { isRecord } from './domain.ts';
import type { Friend, FriendId, GroupInvited, Invite, MemberId, SyncResult } from './domain.ts';
import {
  codeExpired,
  decodeGroupCode,
  encodeGroupCode,
  friendsWithGroup,
  GroupCodeError,
  memberOf,
  mergeEvents,
  newIdentity,
  newJoinSecret,
  openFrom,
  pairMark,
  pairProof,
  samePairProof,
  parseEvents,
  parseMember,
  rosterOf,
  sameSecret,
  sealFor,
  secretHash,
  signEvent,
  signText,
  verifyText,
} from './group.ts';
import type { EventBody, Group, GroupCode, GroupEvent, GroupSecret, Identity, Member, Roster } from './group.ts';
import { checkAccount, mintKey, removeDevice, setUpNetwork, TAILSCALE_API } from './groupNet.ts';
import { BadRequest, NotFound } from './http.ts';
import type { Config, Handler, Loop } from './http.ts';
import { NotReady } from './hookup.ts';
import type { Report } from './jobs.ts';
import { CODE_TTL_MS, callingFriend, liveInvites, sha256 } from './pairing.ts';
import { friendFetch, peerFetch } from './peerClient.ts';
import type { Store } from './store.ts';
import type { Tailscale, TailscaleState } from './tailscale.ts';

// Running a group (docs/groups.md): starting one, inviting, joining, the log passed on at each sync, leaving, removing,
// group admins, and moving the group to a new network. group.ts holds the rules; this file does the calls.

// An invite a friend connected before the group sent this MediaPeer (docs/groups.md, "Moving the pair connected today").
export type GroupOffer = { from: FriendId; code: string; at: string };
// The group's account login, on a group admin's MediaPeer only: never in the log, never sent but sealed to a new admin.
export type GroupLogin = { email: string; password: string };

type Deps = { store: Store; config: Omit<Config, 'cliToken'>; loop: Pick<Loop, 'serial' | 'syncNow'> };

// How long a joiner keeps asking the inviter in before it gives up. Through Tailscale's relays the first answer comes in
// seconds (docs/container.md); the rest is room for an inviter whose MediaPeer is starting again.
const REACH_MS = 240_000;
const CALL_MS = 10_000;
// One try at the inviter while a join reaches it. A first connection through a new path can be lost while the path is
// being set up and then waits on TCP's own retries (7 s and more); a new try gets through as soon as the path is
// there. Short at first, then long enough for a slow relay.
const tryMs = (tries: number) => (tries < 10 ? 3_000 : 20_000);
export const MAX_ADMINS = 3;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
// The pause between two tries at reaching the inviter: short at first, when the way there is being set up and an
// answer is a second away, then longer (docs/groups.md, "Every press answers at once").
const pauseAfter = (tries: number) => (tries < 10 ? 500 : 2000);
const apiBase = (config: Deps['config']) => config.tailscaleApi ?? TAILSCALE_API;

function node(config: Deps['config']): Tailscale {
  if (!config.tailscale) throw new NotReady('Groups need MediaPeer to run its own Tailscale (MEDIAPEER_TAILSCALE=on, as the Docker image does).');
  return config.tailscale;
}

function inGroup(store: Store): { group: Group; roster: Roster } {
  const group = store.get('group');
  const roster = group && rosterOf(group.events);
  if (!group || !roster) throw new NotReady('This MediaPeer is not in a group.');
  return { group, roster };
}

// The group this MediaPeer is joining or starting, while that work runs: the page shows it at once, with the members
// the invite names, and the work goes on behind it (docs/groups.md, "Every press answers at once").
type Arriving = { kind: 'join' | 'start'; name: string; by: string; me: string; members: string[] };
const arriving = new WeakMap<Store, Arriving>();

async function arrive<T>(store: Store, coming: Arriving, work: () => Promise<T>): Promise<T> {
  arriving.set(store, coming);
  try {
    return await work();
  } finally {
    arriving.delete(store);
  }
}

// Changes to the group, one at a time: each reads the group as it is then, so a log passed on by one member and an
// event made here never undo each other. Not the sync's lane: a sync can take minutes, and a member asking to join
// waits on this. A sync under way keeps no catalog of a friend taken away meanwhile (sync.ts).
const locks = new WeakMap<Store, Promise<unknown>>();
function locked<T>(store: Store, work: () => T | Promise<T>): Promise<T> {
  const next = (locks.get(store) ?? Promise.resolve()).then(work);
  locks.set(store, next.catch(() => undefined));
  return next;
}

// The group, with the friends it gives, put in one step: a friend who left or was removed goes, with their catalog,
// and the next sync takes their titles out.
// A friend's invite (Friend.invited) is to the group it was made in: leaving it, or joining another, drops them all.
function apply(store: Store, group: Group | null, values: Parameters<Store['put']>[0] = {}): void {
  const had = store.get('group');
  const same = Boolean(group && had && rosterOf(had.events)?.id === rosterOf(group.events)?.id);
  const given = values.friends ?? store.get('friends');
  const { friends, dropped } = friendsWithGroup(same ? given : given.map(withoutInvite), group ?? undefined);
  store.put({ ...values, group, friends });
  for (const id of dropped) store.putFriendCatalog(id, undefined);
}

const addEvent = (group: Group, body: EventBody): Group => ({ ...group, events: mergeEvents(group.events, [signEvent(group.me, body)]) });

// One more event, signed here, on the group as it is now.
const commit = (store: Store, body: EventBody, values?: Parameters<Store['put']>[0]): Promise<Group> =>
  locked(store, () => {
    const next = addEvent(inGroup(store).group, body);
    apply(store, next, values);
    return next;
  });

async function jsonOf(res: Response): Promise<Record<string, unknown>> {
  const body: unknown = await res.json().catch(() => undefined);
  return isRecord(body) ? body : {};
}

// --- Finding a member and passing the log on ---

// The member's MediaPeer among the machines this one sees, by asking each who it is: a member signs its answer, so a
// machine cannot pass for another. For a member not in the group network yet, or moved to a new one.
async function findMember(config: Deps['config'], id: MemberId, signKey: string, port: number, whoMs = 4_000): Promise<string | undefined> {
  const ips = await node(config).peerIps().catch(() => []);
  const found = await Promise.all(
    ips.map(async (ip) => {
      const url = `http://${ip}:${port}`;
      const nonce = randomBytes(12).toString('base64url');
      try {
        const res = await friendFetch(new URL('/api/peer/group/who', url), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ nonce }), signal: AbortSignal.timeout(whoMs) });
        const body = await jsonOf(res);
        return body.member === id && typeof body.signature === 'string' && verifyText(signKey, `who ${nonce} ${id}`, body.signature) ? url : undefined;
      } catch {
        return undefined;
      }
    }),
  );
  return found.find(Boolean);
}

// The log, to a member and back: what each side lacks. undefined: no answer.
async function swap(friend: Friend, at: string, events: GroupEvent[]): Promise<GroupEvent[] | undefined> {
  try {
    const res = await peerFetch({ url: at, outboundToken: friend.outboundToken }, '/api/peer/group/events', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ events }),
      signal: AbortSignal.timeout(CALL_MS),
    });
    return res.ok ? parseEvents((await jsonOf(res)).events) : undefined;
  } catch {
    return undefined;
  }
}

// Each sync, before the friends' catalogs are read (docs/groups.md, "Changes spread at each sync"): the log goes to
// every member and back. A member who does not answer at their address is looked for among the machines this one sees,
// as after the group moved to a new network.
// report: how many members have been asked, as each one answers or is given up on.
export async function passOn(deps: Deps, report: Report = () => undefined): Promise<void> {
  const group = deps.store.get('group');
  if (!group || !rosterOf(group.events)) return;
  const roster = rosterOf(group.events)!;
  const members = new Map(roster.members.map((m) => [m.id, m]));
  const friends = deps.store.get('friends').filter((f) => f.member && members.has(f.member));
  let asked = 0;
  report({ step: 'reaching', done: 0, total: friends.length });
  const answers = await Promise.all(
    friends.map(async (f) => {
      try {
        const got = await swap(f, f.url, group.events);
        if (got || !deps.config.tailscale) return got;
        const m = members.get(f.member!)!;
        const found = await findMember(deps.config, m.id, m.signKey, Number(new URL(m.address).port) || deps.config.peerPort);
        return found && found !== f.url ? swap(f, found, group.events) : undefined;
      } finally {
        report({ step: 'reaching', done: ++asked, total: friends.length });
      }
    }),
  );
  await take(deps, answers.flatMap((a) => a ?? []));
}

// Events from another member: kept when they count, and acted on. A member newly gone has their machine taken out of
// the group network by whoever sees it first; a second try finds it gone, which is fine.
async function take(deps: Deps, events: GroupEvent[]): Promise<GroupEvent[]> {
  const { store } = deps;
  const outcome = await locked(store, () => {
    const group = store.get('group');
    if (!group) return undefined;
    const merged = mergeEvents(group.events, events);
    if (merged.length === group.events.length) return { merged, newlyGone: [] };
    const before = new Set(rosterOf(group.events)!.gone.map((g) => g.id));
    const after = rosterOf(merged)!;
    // Removed by another member: this MediaPeer is out, as when it leaves.
    if (after.gone.some((g) => g.id === group.me.id)) apply(store, null, { groupInvites: [], groupLogin: null });
    else apply(store, { ...group, events: merged });
    return { merged, after, newlyGone: after.gone.filter((x) => !before.has(x.id) && x.id !== group.me.id) };
  });
  if (!outcome) return [];
  for (const g of outcome.newlyGone) await dropMachine(deps, outcome.after!, g.deviceId);
  return outcome.merged;
}

async function dropMachine(deps: Deps, roster: Roster, deviceId: string): Promise<void> {
  if (!roster.secret || !deviceId) return;
  await removeDevice(apiBase(deps.config), roster.secret, deviceId).catch((err) => console.error(`MediaPeer could not take a machine out of the group network: ${(err as Error).message}`));
}

// Right away, not at the next sync: a removal or a departure reaches whoever answers now.
async function tellAll(deps: Deps, group: Group): Promise<void> {
  const ids = new Set(rosterOf(group.events)?.members.map((m) => m.id));
  await Promise.all(deps.store.get('friends').filter((f) => f.member && ids.has(f.member)).map((f) => swap(f, f.url, group.events)));
}

// --- Invites ---

// pairs: the friends connected by code this invite is for (pairMark), so whichever of them joins with it keeps their
// id, tokens and titles here, as one joining from an offer does.
function makeInvite(group: Group, roster: Roster, me: Member | undefined, key: string, port: number, name: string, pairs: Friend[]): { code: string; invite: Invite } {
  const secret = newJoinSecret();
  const expiresAt = new Date(Date.now() + CODE_TTL_MS).toISOString();
  const code: GroupCode = {
    key,
    ...(me?.address && { url: me.address }),
    port,
    inviter: group.me.id,
    inviterKey: group.me.signPublic,
    secret,
    group: roster.name,
    by: name,
    members: roster.members.map((m) => m.name),
    expiresAt,
  };
  if (pairs.length > 0) code.pairs = pairs.map((f) => pairMark(f.inboundTokenHash, code));
  return { code: encodeGroupCode(code), invite: { secretHash: secretHash(secret), expiresAt } };
}

const byCode = (friends: Friend[]) => friends.filter((f) => !f.member);
// A friend who joined has no invite out any more.
const withoutInvite = ({ invited: _, ...f }: Friend): Friend => f;

// An invite to text. forFriend: a friend connected by code it is made for, whose row then says they are invited until
// it expires.
export async function invite(deps: Deps, forFriend?: FriendId): Promise<{ code: string; expiresAt: string }> {
  const { group, roster } = inGroup(deps.store);
  if (!roster.secret) throw new NotReady("This MediaPeer does not have the group's key yet. It gets it at the next sync with another member.");
  if (forFriend && !byCode(deps.store.get('friends')).some((f) => f.id === forFriend)) throw new NotFound('No friend connected by code with that id. GET /api/view lists them under friends.');
  const me = roster.members.find((m) => m.id === group.me.id);
  const key = await mintKey(apiBase(deps.config), roster.secret);
  // One for a friend names only them; one for anyone names every friend connected by code, any of whom may use it.
  const friends = byCode(deps.store.get('friends'));
  const { code, invite } = makeInvite(group, roster, me, key, deps.config.peerPort, deps.config.name, forFriend ? friends.filter((f) => f.id === forFriend) : friends);
  deps.store.put({ groupInvites: [...liveInvites(deps.store.get('groupInvites'), new Date()), invite] });
  if (forFriend) await locked(deps.store, () => invited(deps.store, new Map([[forFriend, { sent: 'code', expiresAt: invite.expiresAt }]])));
  return { code, expiresAt: invite.expiresAt };
}

// Puts what each friend connected by code was sent, by id.
function invited(store: Store, sent: Map<FriendId, GroupInvited>): void {
  store.put({ friends: store.get('friends').map((f) => (sent.has(f.id) && !f.member ? { ...f, invited: sent.get(f.id)! } : f)) });
}

// What the join screen shows, read from the code alone, before anything is joined. outside: the friends connected by
// code who are not in that group, who cannot reach this MediaPeer once it moves.
export function preview(store: Store, text: string) {
  const code = decodeGroupCode(text);
  if (codeExpired(code)) throw new GroupCodeError(`This invite has expired. Ask ${code.by} for a new one.`);
  const group = store.get('group');
  const roster = group && rosterOf(group.events);
  const rejoin = Boolean(roster?.members.some((m) => m.id === code.inviter));
  if (roster && !rejoin) throw new NotReady(`You are already in ${roster.name}. Leave it first to join another group.`);
  const outside = store.get('friends').filter((f) => !f.member && !code.members.includes(f.name)).map((f) => f.name);
  return { group: code.group, by: code.by, members: code.members, rejoin, outside };
}

// --- Joining ---

async function reachAndJoin(deps: Deps, code: GroupCode, member: Member, me: Identity, { authorization, pair }: { authorization?: string; pair?: string }, report: Report): Promise<GroupEvent[]> {
  const end = Date.now() + REACH_MS;
  let last = 'no answer';
  for (let tries = 0; Date.now() < end; tries++) {
    report({ step: 'reaching', done: tries });
    const url = code.url ?? (await findMember(deps.config, code.inviter, code.inviterKey, code.port, tryMs(tries)));
    if (url) {
      try {
        const res = await friendFetch(new URL('/api/peer/group/join', url), {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(authorization && { authorization }) },
          body: JSON.stringify({ secret: code.secret, member, proof: signText(me, `join ${code.secret} ${member.id}`), ...(pair && { pair }) }),
          signal: AbortSignal.timeout(tryMs(tries)),
        });
        const body = await jsonOf(res);
        if (res.ok) return parseEvents(body.events);
        // A MediaPeer always answers JSON; anything else came from the way there.
        if (typeof body.error === 'string') {
          if (res.status !== 409) throw new NotReady(`${code.by}'s MediaPeer said: ${body.error}`);
          last = body.error;
        }
      } catch (err) {
        if (err instanceof NotReady) throw err;
        last = (err as Error).message;
      }
    }
    if (tries % 5 === 4) console.error(`MediaPeer is still reaching ${code.by}'s MediaPeer in the group network (${last}).`);
    await sleep(pauseAfter(tries));
  }
  throw new NotReady(`MediaPeer joined the group's network but could not reach ${code.by}'s MediaPeer there (${last}). Check that it is running, then try the same invite again within a day.`);
}

// Joins the group of an invite: this MediaPeer's machine moves to the group network with the invite's key, then asks
// the inviter in, and takes the whole log back. Pressing Join is the consent (docs/groups.md, "Joining, in plain
// words"). A member whose group moved to a new network joins the same way, with the same member id.
export function join(deps: Deps, text: string, report: Report): Promise<{ group: string; members: string[] }> {
  const code = decodeGroupCode(text);
  return arrive(deps.store, { kind: 'join', name: code.group, by: code.by, me: deps.config.name, members: code.members }, () => joinNow(deps, text, code, report));
}

async function joinNow(deps: Deps, text: string, code: GroupCode, report: Report): Promise<{ group: string; members: string[] }> {
  const { store, config } = deps;
  preview(store, text);
  const ts = node(config);
  const had = store.get('group');
  const me = had?.me ?? newIdentity();
  const offer = store.get('groupOffers').find((o) => decodeGroupCode(o.code).secret === code.secret);
  // The friend connected by code who invited this MediaPeer: by the offer they sent over the link you have, or by a
  // texted invite whose mark only they could make (pairMark).
  const marks = new Set(code.pairs ?? []);
  const byMark = offer ? undefined : byCode(store.get('friends')).find((f) => marks.has(pairMark(sha256(f.outboundToken), code)));
  const fromFriend = offer ? store.get('friends').find((f) => f.id === offer.from) : byMark;
  report({ step: 'network' });
  const now = await ts.join(code.key);
  if (now.state !== 'running') throw new NotReady("MediaPeer could not start in the group's network.");
  console.error(`MediaPeer is in the group's network at ${now.address}. Reaching ${code.by}'s MediaPeer there.`);
  const member = memberOf(me, config.name, `http://${now.address}:${config.peerPort}`, now.deviceId ?? '');
  // Over the offer's link the friend's token says who is joining, as before; for a texted invite, a proof made from it.
  const known = offer ? { authorization: fromFriend && `Bearer ${fromFriend.outboundToken}` } : { pair: byMark && pairProof(sha256(byMark.outboundToken), code.secret, me.id) };
  const theirs = await reachAndJoin(deps, code, member, me, known, report);
  const group = await locked(store, () => {
    let next: Group = { me, events: mergeEvents(store.get('group')?.events ?? [], theirs) };
    if (!rosterOf(next.events)?.members.some((m) => m.id === me.id)) throw new NotReady("The group's list came back without this MediaPeer in it. Ask for a new invite.");
    if (had) next = addEvent(next, { kind: 'moved', member: me.id, address: member.address, deviceId: member.deviceId });
    const friends = store.get('friends').map((f) => (fromFriend && f.id === fromFriend.id ? { ...withoutInvite(f), member: code.inviter } : f));
    apply(store, next, { friends, groupOffers: [] });
    return next;
  });
  void deps.loop.syncNow().catch(() => undefined);
  const roster = rosterOf(group.events)!;
  return { group: roster.name, members: roster.members.map((m) => m.name) };
}

// --- Starting ---

// The press of Start the group (docs/groups.md, "Starting the group"): MediaPeer writes the rules and makes the OAuth
// client with the API access token made in the group's new Tailscale network, keeps only the client, and forgets the
// token. A token that cannot do it is told at once, on the form; the rest runs as the group job (start).
export async function setUp(deps: Deps, token: string, email?: string): Promise<GroupSecret> {
  mayStart(deps);
  return setUpNetwork(apiBase(deps.config), token, deps.config.peerPort, email);
}

// The start page's check of a pasted token, before Start the group: read-only (checkAccount), and within CHECK_MS so
// the page answers within 5 s (test/integration/presses.test.ts).
export const CHECK_MS = 4_000;
export async function check(deps: Deps, token: string, email?: string): Promise<{ login: string | null }> {
  mayStart(deps);
  return checkAccount(apiBase(deps.config), token, email, CHECK_MS);
}

function mayStart({ store, config }: Deps): void {
  if (store.get('group')) throw new NotReady('You are already in a group.');
  if (store.get('groupOffers').length > 0) throw new NotReady('A friend has invited you to a group. Join it instead of starting a second one.');
  node(config);
}

// Each friend connected by code is offered an invite over the link they have today, all at once, before this machine
// moves; then the machine moves into the group's network. The page shows the group from the start.
export function start(deps: Deps, input: { secret: GroupSecret; email?: string; password?: string }, report: Report): Promise<{ offered: string[]; notReached: string[] }> {
  const { config } = deps;
  const name = `${config.name}'s group`;
  return arrive(deps.store, { kind: 'start', name, by: config.name, me: config.name, members: [] }, () => startNow(deps, name, input, report));
}

async function startNow(deps: Deps, name: string, input: { secret: GroupSecret; email?: string; password?: string }, report: Report): Promise<{ offered: string[]; notReached: string[] }> {
  const { store, config } = deps;
  const { secret } = input;
  const ts = node(config);
  const base = apiBase(config);
  const me = newIdentity();
  const draft: Group = { me, events: [] };
  const draftRoster: Roster = { id: '', name, members: [{ ...memberOf(me, config.name, 'http://0.0.0.0', ''), joinedAt: '' }], gone: [], admins: [], lines: [], events: [] };
  const friends = byCode(store.get('friends'));
  let asked = 0;
  report({ step: 'offering', done: 0, total: friends.length });
  // What each friend was sent, for their row on Home until they join: an offer their MediaPeer took, or one it did not.
  const sent = new Map<FriendId, GroupInvited>();
  await Promise.all(
    friends.map(async (f) => {
      try {
        const { code, invite } = makeInvite(draft, draftRoster, undefined, await mintKey(base, secret), config.peerPort, config.name, [f]);
        store.put({ groupInvites: [...store.get('groupInvites'), invite] });
        const res = await peerFetch(f, '/api/peer/group/offer', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }), signal: AbortSignal.timeout(CALL_MS) });
        if (res.ok) sent.set(f.id, { sent: 'offer', expiresAt: invite.expiresAt });
      } catch {
        // Not taken: below.
      } finally {
        if (!sent.has(f.id)) sent.set(f.id, { sent: 'failed', at: new Date().toISOString() });
        report({ step: 'offering', done: ++asked, total: friends.length });
      }
    }),
  );
  const offered = friends.filter((f) => sent.get(f.id)?.sent === 'offer').map((f) => f.name);
  const notReached = friends.filter((f) => sent.get(f.id)?.sent !== 'offer').map((f) => f.name);
  report({ step: 'network' });
  const now = await ts.join(await mintKey(base, secret));
  if (now.state !== 'running') throw new NotReady("MediaPeer could not start in the group's network.");
  const member = memberOf(me, config.name, `http://${now.address}:${config.peerPort}`, now.deviceId ?? '');
  let group: Group = { me, events: [signEvent(me, { kind: 'started', group: { name }, member })] };
  group = addEvent(group, { kind: 'secret', secret });
  if (input.email?.trim()) group = addEvent(group, { kind: 'account', email: input.email.trim() });
  const login = input.email?.trim() ? { groupLogin: { email: input.email.trim(), password: input.password ?? '' } } : {};
  // The friends offered an invite are linked when they join: the founder knows them by their token then.
  await locked(store, () => {
    apply(store, group, login);
    invited(store, sent);
  });
  void deps.loop.syncNow().catch(() => undefined);
  return { offered, notReached };
}

// --- Leaving, removing, admins ---

export async function leave(deps: Deps, opts: { handTo?: MemberId; withoutAdmin?: boolean }, report: Report): Promise<SyncResult> {
  const { group, roster } = inGroup(deps.store);
  const others = roster.members.filter((m) => m.id !== group.me.id);
  const lastAdmin = roster.admins.length === 1 && roster.admins[0] === group.me.id && others.length > 0;
  if (lastAdmin && opts.handTo) await makeAdmin(deps, opts.handTo);
  else if (lastAdmin && !opts.withoutAdmin) throw new NotReady('You are the last group admin. Pick a member to be the group admin before you leave.');
  const left = await locked(deps.store, () => addEvent(inGroup(deps.store).group, { kind: 'left', member: group.me.id }));
  report({ step: 'reaching' });
  await tellAll(deps, left);
  const me = roster.members.find((m) => m.id === group.me.id);
  if (me) await dropMachine(deps, roster, me.deviceId);
  await deps.config.tailscale?.logout().catch(() => undefined);
  await locked(deps.store, () => apply(deps.store, null, { groupInvites: [], groupLogin: null }));
  return deps.loop.syncNow(report);
}

// What removing a member takes away, for its confirm: the friend they are, so friends.ts counts their titles.
export function memberFriend(store: Store, id: MemberId): Friend {
  const friend = store.get('friends').find((f) => f.member === id);
  if (!friend) throw new NotFound('No member with that id. GET /api/view lists them under group.');
  return friend;
}

export async function remove(deps: Deps, id: MemberId, report: Report): Promise<SyncResult> {
  const { group, roster } = inGroup(deps.store);
  const target = roster.members.find((m) => m.id === id);
  if (!target || id === group.me.id) throw new NotFound('No other member with that id.');
  const next = await commit(deps.store, { kind: 'removed', member: id });
  report({ step: 'reaching' });
  await tellAll(deps, next);
  await dropMachine(deps, roster, target.deviceId);
  return deps.loop.syncNow(report);
}

// Hands the group's login to another member's MediaPeer, sealed to that member's key, then logs that they are a group
// admin (docs/groups.md, "Group admins").
export async function makeAdmin(deps: Deps, id: MemberId): Promise<void> {
  const { group, roster } = inGroup(deps.store);
  if (!roster.admins.includes(group.me.id)) throw new NotReady('Only a group admin can make another.');
  if (roster.admins.includes(id)) return;
  if (roster.admins.length >= MAX_ADMINS) throw new NotReady(`A group has at most ${MAX_ADMINS} group admins.`);
  const member = roster.members.find((m) => m.id === id);
  const friend = deps.store.get('friends').find((f) => f.member === id);
  if (!member || !friend) throw new NotFound('No member with that id.');
  const login = deps.store.get('groupLogin');
  if (!login) throw new NotReady("This MediaPeer does not keep the group's login, so it has none to hand over. Add it under Settings → Group account first.");
  const res = await peerFetch(friend, '/api/peer/group/admin-login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sealed: sealFor(group.me, member, JSON.stringify(login)) }),
    signal: AbortSignal.timeout(CALL_MS),
  }).catch(() => undefined);
  if (!res?.ok) throw new NotReady(`${member.name}'s MediaPeer did not answer. Try again when ${member.name} is online.`);
  await tellAll(deps, await commit(deps.store, { kind: 'admin', member: id }));
}

// The group's account: its email is the group's to see; the password stays on this box (a group admin's).
export async function setAccount(deps: Deps, login: GroupLogin): Promise<void> {
  const { group, roster } = inGroup(deps.store);
  if (!roster.admins.includes(group.me.id)) throw new NotReady("Only a group admin keeps the group's login.");
  const email = login.email.trim();
  if (!email) throw new BadRequest("Type the group account's email.");
  deps.store.put({ groupLogin: { email, password: login.password } });
  if (roster.account !== email) await tellAll(deps, await commit(deps.store, { kind: 'account', email }));
  void group;
}

// --- Moving to a new network ---

// When the group network or its login is lost (docs/groups.md, "Ownership: the catch, and the answer"): a group admin
// sets up a new network with a new access token. Each member who answers now gets a key over the old network and
// moves by itself; the others get a new invite, and keep their member id, pointers and watch state.
export async function move(deps: Deps, token: string, report: Report): Promise<{ moved: string[]; notReached: string[] }> {
  const { store, config } = deps;
  const { group, roster } = inGroup(store);
  if (!roster.admins.includes(group.me.id)) throw new NotReady('Only a group admin can move the group to a new network.');
  const ts = node(config);
  report({ step: 'rules' });
  const base = apiBase(config);
  const secret = await setUpNetwork(base, token, config.peerPort);
  const next = await commit(store, { kind: 'secret', secret });
  report({ step: 'offering' });
  const moved: string[] = [];
  const notReached: string[] = [];
  for (const m of roster.members.filter((x) => x.id !== group.me.id)) {
    const friend = store.get('friends').find((f) => f.member === m.id);
    const { code, invite } = makeInvite(next, roster, undefined, await mintKey(base, secret), config.peerPort, config.name, []);
    // Kept before it is sent: the member may come back with it at once.
    store.put({ groupInvites: [...liveInvites(store.get('groupInvites'), new Date()), invite] });
    const res = friend
      ? await peerFetch(friend, '/api/peer/group/move', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, events: next.events }), signal: AbortSignal.timeout(CALL_MS) }).catch(() => undefined)
      : undefined;
    (res?.ok ? moved : notReached).push(m.name);
  }
  report({ step: 'network' });
  const now = await ts.join(await mintKey(base, secret));
  if (now.state !== 'running') throw new NotReady("MediaPeer could not start in the group's new network.");
  await commit(store, { kind: 'moved', member: group.me.id, address: `http://${now.address}:${config.peerPort}`, deviceId: now.deviceId ?? '' });
  void deps.loop.syncNow().catch(() => undefined);
  return { moved, notReached };
}

// --- The peer listener's group calls ---

export function groupPeerRoutes(deps: Deps, startJoin: (code: string) => void): Record<string, Handler> {
  const { store, config } = deps;
  // The calling member, by the token it shows, while they are a member.
  const callingMember = (authorization: string | undefined) => {
    const friend = callingFriend(store.get('friends'), authorization);
    const group = store.get('group');
    const roster = group && rosterOf(group.events);
    const member = friend?.member && roster?.members.find((m) => m.id === friend.member);
    return member && group && roster ? { friend: friend!, member, group, roster } : undefined;
  };
  const notMember = { status: 401, json: { error: 'Not a member of your group.' } };
  return {
    // Who this MediaPeer is in its group, signed, for a member looking for it (findMember).
    'POST /api/peer/group/who': async ({ body }) => {
      const group = store.get('group');
      const nonce = isRecord(body) && typeof body.nonce === 'string' && body.nonce.length <= 100 ? body.nonce : undefined;
      if (!group || !nonce) return { status: 404, json: { error: 'Not in a group.' } };
      return { status: 200, json: { member: group.me.id, signature: signText(group.me, `who ${nonce} ${group.me.id}`) } };
    },

    // A new member with one of this MediaPeer's invites, or a member coming back after the group moved.
    'POST /api/peer/group/join': async ({ body, authorization }) => {
      const group = store.get('group');
      const roster = group && rosterOf(group.events);
      if (!group || !roster) return { status: 409, json: { error: 'This MediaPeer is not in its group yet. Try again in a minute.' } };
      const secret = isRecord(body) && typeof body.secret === 'string' ? body.secret : '';
      const member = isRecord(body) ? parseMember(body.member) : undefined;
      if (!member || !isRecord(body) || typeof body.proof !== 'string') throw new BadRequest('Send {secret, member, proof}.');
      if (!verifyText(member.signKey, `join ${secret} ${member.id}`, body.proof)) return { status: 403, json: { error: 'That request is not signed by the MediaPeer it names.' } };
      const known = roster.members.find((m) => m.id === member.id);
      if (known && known.signKey !== member.signKey) return { status: 403, json: { error: 'That member id belongs to another MediaPeer.' } };
      // Asked again by a member already in (its first answer was lost on the way): the same answer, so a retry is safe.
      const invite = liveInvites(store.get('groupInvites'), new Date()).find((i) => sameSecret(secret, i.secretHash));
      if (!invite && known) return { status: 200, json: { events: group.events } };
      if (!invite) return { status: 403, json: { error: 'That invite was used already or has expired. Ask for a new one.' } };
      if (!known && roster.gone.some((g) => g.id === member.id)) return { status: 403, json: { error: 'That MediaPeer left or was removed from the group. It joins again as a new member: leave the group on it, then use a new invite.' } };
      if (!known && roster.members.some((m) => m.signKey === member.signKey)) return { status: 409, json: { error: 'That MediaPeer is in the group already.' } };
      const next = await locked(store, () => {
        const now = inGroup(store).group;
        const added = known ? now : addEvent(now, { kind: 'joined', member });
        // A friend connected by code before the group keeps its id and tokens (docs/groups.md, "Moving the pair"): known
        // by the token it sends over an offer, or by its proof (pairProof) with an invite texted to it.
        const before = callingFriend(store.get('friends'), authorization) ?? byCode(store.get('friends')).find((f) => samePairProof(f.inboundTokenHash, secret, member.id, body.pair));
        const friends = store.get('friends').map((f) => (before && f.id === before.id && !f.member ? { ...withoutInvite(f), member: member.id } : f));
        apply(store, added, { friends, groupInvites: store.get('groupInvites').filter((i) => i.secretHash !== invite.secretHash) });
        return added;
      });
      void deps.loop.syncNow().catch(() => undefined);
      return { status: 200, json: { events: next.events } };
    },

    'POST /api/peer/group/events': async ({ body, authorization }) => {
      if (!callingMember(authorization)) return notMember;
      const merged = await take(deps, parseEvents(isRecord(body) ? body.events : undefined));
      return { status: 200, json: { events: merged } };
    },

    // A friend connected by code started a group and offers this MediaPeer an invite.
    'POST /api/peer/group/offer': async ({ body, authorization }) => {
      const friend = callingFriend(store.get('friends'), authorization);
      if (!friend) return { status: 401, json: { error: 'Not paired with you.' } };
      const code = isRecord(body) && typeof body.code === 'string' ? body.code : '';
      decodeGroupCode(code);
      if (store.get('group')) return { status: 409, json: { error: 'Already in a group.' } };
      const offers = store.get('groupOffers').filter((o) => o.from !== friend.id);
      store.put({ groupOffers: [...offers, { from: friend.id, code, at: new Date().toISOString() }] });
      return { status: 200, json: {} };
    },

    // The group moves to a new network: a member's MediaPeer moves with it by itself, with the key it is sent.
    'POST /api/peer/group/move': async ({ body, authorization }) => {
      const caller = callingMember(authorization);
      if (!caller || !caller.roster.admins.includes(caller.member.id)) return notMember;
      const code = isRecord(body) && typeof body.code === 'string' ? body.code : '';
      decodeGroupCode(code);
      await take(deps, parseEvents(isRecord(body) ? body.events : undefined));
      startJoin(code);
      return { status: 202, json: {} };
    },

    // A group admin hands this MediaPeer the group's login, sealed to its key.
    'POST /api/peer/group/admin-login': async ({ body, authorization }) => {
      const caller = callingMember(authorization);
      if (!caller || !caller.roster.admins.includes(caller.member.id)) return notMember;
      const text = isRecord(body) && typeof body.sealed === 'string' ? openFrom(caller.group.me, caller.member, body.sealed) : undefined;
      const login: unknown = text && JSON.parse(text);
      if (!isRecord(login) || typeof login.email !== 'string' || typeof login.password !== 'string') throw new BadRequest('That login could not be opened.');
      store.put({ groupLogin: { email: login.email, password: login.password } });
      return { status: 200, json: {} };
    },
  };
}

// --- What the page shows ---

export type GroupView = {
  name: string;
  me: MemberId;
  admin: boolean;
  members: { id: MemberId; friend?: FriendId; name: string; you: boolean; admin: boolean; invitedBy?: string; joinedAt: string; online: boolean | null }[];
  lines: Roster['lines'];
  account: string | null;
  loginKept: boolean;
  canInvite: boolean;
  // in: this machine is the group network's member machine; out: it is not, as after the network was lost or this
  // MediaPeer was removed.
  network: 'in' | 'out' | 'unknown';
  // Joining or starting, while that work runs: the group as the invite names it, its members not reached yet.
  arriving: { kind: 'join' | 'start'; by: string } | null;
};

// expired: the offer's key has run out. A code from before 0.5.0-beta.18 has no expiry; its offer was made as it was
// sent, so it runs out a day after it arrived.
export type OfferView = { from: FriendId; name: string; group: string; by: string; members: string[]; at: string; expired: boolean };

export function groupView(store: Store, ts: TailscaleState, online: (id: FriendId) => boolean | null): { group: GroupView | null; offers: OfferView[] } {
  const offers = store.get('groupOffers').flatMap((o): OfferView[] => {
    const friend = store.get('friends').find((f) => f.id === o.from);
    try {
      const c = decodeGroupCode(o.code);
      const expired = c.expiresAt ? codeExpired(c) : Date.parse(o.at) + CODE_TTL_MS <= Date.now();
      return friend ? [{ from: o.from, name: friend.name, group: c.group, by: c.by, members: c.members, at: o.at, expired }] : [];
    } catch {
      return [];
    }
  });
  const group = store.get('group');
  const roster = group && rosterOf(group.events);
  const coming = arriving.get(store);
  if ((!group || !roster) && coming) return { group: arrivingView(coming), offers: [] };
  if (!group || !roster) return { group: null, offers };
  const friends = store.get('friends');
  const name = (id: MemberId | undefined) => roster.members.find((m) => m.id === id)?.name ?? roster.gone.find((g) => g.id === id)?.name;
  const mine = roster.members.find((m) => m.id === group.me.id);
  return {
    offers,
    group: {
      name: roster.name,
      me: group.me.id,
      admin: roster.admins.includes(group.me.id),
      members: roster.members.map((m) => {
        const friend = friends.find((f) => f.member === m.id);
        const invitedBy = name(m.invitedBy);
        return { id: m.id, ...(friend && { friend: friend.id }), name: m.name, you: m.id === group.me.id, admin: roster.admins.includes(m.id), ...(invitedBy && { invitedBy }), joinedAt: m.joinedAt, online: m.id === group.me.id ? true : friend ? online(friend.id) : null };
      }),
      lines: roster.lines.slice(-20).reverse(),
      account: roster.account ?? null,
      loginKept: Boolean(store.get('groupLogin')),
      canInvite: Boolean(roster.secret),
      network: ts.state === 'off' ? 'unknown' : ts.state === 'running' && mine && ts.deviceId === mine.deviceId ? 'in' : ts.state === 'starting' ? 'unknown' : 'out',
      arriving: null,
    },
  };
}

function arrivingView(coming: Arriving): GroupView {
  const id = (n: number) => `arriving-${n}` as MemberId;
  const others = coming.members.map((name, i) => ({ id: id(i + 1), name, you: false, admin: false, joinedAt: '', online: null }));
  const me = { id: id(0), name: coming.me, you: true, admin: coming.kind === 'start', ...(coming.kind === 'join' && { invitedBy: coming.by }), joinedAt: '', online: true };
  return { name: coming.name, me: me.id, admin: me.admin, members: [...others, me], lines: [], account: null, loginKept: false, canInvite: false, network: 'unknown', arriving: { kind: coming.kind, by: coming.by } };
}
