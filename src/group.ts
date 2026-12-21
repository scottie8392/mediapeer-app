import { createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, randomBytes, sign, timingSafeEqual, verify } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { isRecord } from './domain.ts';
import type { Friend, FriendId, MemberId } from './domain.ts';

// A group (docs/groups.md, "Membership with no owner"): every member's MediaPeer holds the whole member list as a log
// of signed events, and the friends it syncs with are read from that list. Nothing here touches the network.

export type { MemberId };

// This MediaPeer as a member: its id and two key pairs, each key DER in base64url. sign: Ed25519, which signs its
// events. dh: X25519, from which it and any other member derive the tokens they call each other with.
export type Identity = { id: MemberId; signPublic: string; signPrivate: string; dhPublic: string; dhPrivate: string };

// A member as the others know it. address: where the others call it in the group network, http://<ip>:<port>.
// deviceId: its machine in the group network, which the Tailscale API removes.
export type Member = { id: MemberId; name: string; address: string; deviceId: string; signKey: string; dhKey: string };

// The OAuth client every member's MediaPeer holds (docs/groups.md, "Who can make keys and remove machines").
export type GroupSecret = { clientId: string; clientSecret: string };

export type EventBody =
  | { kind: 'started'; group: { name: string }; member: Member }
  | { kind: 'joined'; member: Member }
  | { kind: 'moved'; member: MemberId; address: string; deviceId: string }
  | { kind: 'left' | 'removed'; member: MemberId }
  | { kind: 'secret'; secret: GroupSecret }
  | { kind: 'account'; email: string }
  // A group admin made by one: someone whose MediaPeer keeps the group's account login (never in this log).
  | { kind: 'admin'; member: MemberId };

// id: the hash of the event without id and signature; signature: by's Ed25519 signature of that id.
export type GroupEvent = EventBody & { at: string; by: MemberId; id: string; signature: string };

// What this MediaPeer keeps: who it is in the group, and every event it has seen. The group's id is its started
// event's id.
export type Group = { me: Identity; events: GroupEvent[] };

const b64 = (buf: Buffer) => buf.toString('base64url');
const der = (s: string) => Buffer.from(s, 'base64url');

export function newIdentity(): Identity {
  const s = generateKeyPairSync('ed25519');
  const d = generateKeyPairSync('x25519');
  return {
    id: randomBytes(8).toString('hex') as MemberId,
    signPublic: b64(s.publicKey.export({ type: 'spki', format: 'der' })),
    signPrivate: b64(s.privateKey.export({ type: 'pkcs8', format: 'der' })),
    dhPublic: b64(d.publicKey.export({ type: 'spki', format: 'der' })),
    dhPrivate: b64(d.privateKey.export({ type: 'pkcs8', format: 'der' })),
  };
}

export const memberOf = (me: Identity, name: string, address: string, deviceId: string): Member => ({ id: me.id, name, address, deviceId, signKey: me.signPublic, dhKey: me.dhPublic });

// JSON with every object's keys sorted: the same event hashes the same whichever MediaPeer sent it.
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (isRecord(v)) return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  return JSON.stringify(v);
}

const idOf = (unsigned: EventBody & { at: string; by: MemberId }) => createHash('sha256').update(canonical(unsigned)).digest('hex');

const privateKey = (pkcs8: string) => createPrivateKey({ key: der(pkcs8), format: 'der', type: 'pkcs8' });
const publicKey = (spki: string) => createPublicKey({ key: der(spki), format: 'der', type: 'spki' });

export const signText = (me: Identity, text: string): string => b64(sign(null, Buffer.from(text), privateKey(me.signPrivate)));

export function verifyText(signKey: string, text: string, signature: string): boolean {
  try {
    return verify(null, Buffer.from(text), publicKey(signKey), der(signature));
  } catch {
    return false;
  }
}

export function signEvent(me: Identity, body: EventBody, at = new Date()): GroupEvent {
  const unsigned = { ...body, at: at.toISOString(), by: me.id };
  const id = idOf(unsigned);
  return { ...unsigned, id, signature: signText(me, id) };
}

function sharedKey(me: Identity, other: Pick<Member, 'dhKey'>, purpose: string): Buffer {
  const shared = diffieHellman({ privateKey: privateKey(me.dhPrivate), publicKey: publicKey(other.dhKey) });
  return createHmac('sha256', shared).update(purpose).digest();
}

// Text only one other member can read: AES-256-GCM under a key both derive (the group's account login, handed to a
// new group admin).
export function sealFor(me: Identity, other: Pick<Member, 'dhKey'>, text: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', sharedKey(me, other, 'mediapeer sealed'), iv);
  const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return b64(Buffer.concat([iv, cipher.getAuthTag(), body]));
}

export function openFrom(me: Identity, other: Pick<Member, 'dhKey'>, sealed: string): string | undefined {
  try {
    const raw = der(sealed);
    const decipher = createDecipheriv('aes-256-gcm', sharedKey(me, other, 'mediapeer sealed'), raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
  } catch {
    return undefined;
  }
}

// The token one member shows another: both derive it from their own X25519 key and the other's public one, so two
// members who never met need no exchange (docs/groups.md, "Calls between members are authenticated by those keys").
export function memberToken(me: Identity, other: Pick<Member, 'dhKey'>, from: MemberId, to: MemberId): string {
  return sharedKey(me, other, `mediapeer group token ${from} ${to}`).toString('base64url');
}

// --- Reading the log ---

const MEMBER_ID = /^[0-9a-f]{16}$/;
const str = (v: unknown, max = 2000): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;

export function parseMember(v: unknown): Member | undefined {
  if (!isRecord(v) || !str(v.id) || !MEMBER_ID.test(v.id) || !str(v.name, 80) || !str(v.address, 200) || !URL.canParse(v.address) || typeof v.deviceId !== 'string' || !str(v.signKey) || !str(v.dhKey)) return undefined;
  return { id: v.id as MemberId, name: v.name, address: v.address, deviceId: v.deviceId, signKey: v.signKey, dhKey: v.dhKey };
}

function parseBody(v: Record<string, unknown>): EventBody | undefined {
  switch (v.kind) {
    case 'started': {
      const member = parseMember(v.member);
      return member && isRecord(v.group) && str(v.group.name, 80) ? { kind: 'started', group: { name: v.group.name }, member } : undefined;
    }
    case 'joined': {
      const member = parseMember(v.member);
      return member && { kind: 'joined', member };
    }
    case 'moved':
      return str(v.member) && MEMBER_ID.test(v.member) && str(v.address, 200) && URL.canParse(v.address) && typeof v.deviceId === 'string'
        ? { kind: 'moved', member: v.member as MemberId, address: v.address, deviceId: v.deviceId }
        : undefined;
    case 'left':
    case 'removed':
      return str(v.member) && MEMBER_ID.test(v.member) ? { kind: v.kind, member: v.member as MemberId } : undefined;
    case 'secret':
      return isRecord(v.secret) && str(v.secret.clientId, 200) && str(v.secret.clientSecret, 500) ? { kind: 'secret', secret: { clientId: v.secret.clientId, clientSecret: v.secret.clientSecret } } : undefined;
    case 'account':
      return str(v.email, 200) ? { kind: 'account', email: v.email } : undefined;
    case 'admin':
      return str(v.member) && MEMBER_ID.test(v.member) ? { kind: 'admin', member: v.member as MemberId } : undefined;
    default:
      return undefined;
  }
}

// The events of a list that have the shape of one and hash to their id; their signatures are checked by rosterOf.
// At most 5000: a group of 50 has a few hundred.
export function parseEvents(raw: unknown): GroupEvent[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 5000).flatMap((v): GroupEvent[] => {
    if (!isRecord(v) || !str(v.at, 40) || Number.isNaN(Date.parse(v.at)) || !str(v.by) || !MEMBER_ID.test(v.by) || !str(v.id) || !str(v.signature)) return [];
    const body = parseBody(v);
    if (!body) return [];
    const unsigned = { ...body, at: v.at, by: v.by as MemberId };
    return idOf(unsigned) === v.id ? [{ ...unsigned, id: v.id, signature: v.signature }] : [];
  });
}

export type RosterMember = Member & { joinedAt: string; invitedBy?: MemberId };
// One line of what happened, for Home and Sharing: "Lauren joined, invited by Alex", "Alex removed Riley".
export type GroupLine = { at: string; kind: 'started' | 'joined' | 'left' | 'removed' | 'admin'; member: string; by: string };

export type Roster = {
  id: string;
  name: string;
  members: RosterMember[];
  // Ever a member, and no longer: who left or was removed, and the device that machine had.
  gone: (RosterMember & { kind: 'left' | 'removed'; at: string; by: MemberId })[];
  secret?: GroupSecret;
  account?: string;
  // The group admins (docs/groups.md, "Group admins"): the founder, and each member a group admin made one, while they
  // are members.
  admins: MemberId[];
  lines: GroupLine[];
  // The events that count: signed by someone who was a member, in time order.
  events: GroupEvent[];
};

const byTime = (a: GroupEvent, b: GroupEvent) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id);

// The group a log describes, or undefined when it holds no started event that checks out. Order-free: any MediaPeer
// with the same events reads the same roster. Rules (docs/groups.md):
// - A joined event counts when its inviter was ever a member and signed it; one public key joins once, the first.
// - Every event is signed by its by; a moved or left is by the member it is about.
// - A member's events after they left or were removed do not count, nor do the joins they signed after it.
// - The latest moved is a member's address; the latest secret and account are the group's.
// - Only a group admin makes another; the founder is the first.
export function rosterOf(events: GroupEvent[]): Roster | undefined {
  const sorted = [...new Map(events.map((e) => [e.id, e])).values()].sort(byTime);
  const started = sorted.find((e): e is Extract<GroupEvent, { kind: 'started' }> => e.kind === 'started' && e.by === e.member.id && verifyText(e.member.signKey, e.id, e.signature));
  if (!started) return undefined;
  // Who was ever a member: the founder, then each join signed by someone already in, until nothing is added.
  const ever = new Map<MemberId, Member>([[started.member.id, started.member]]);
  const keys = new Set([started.member.signKey]);
  for (let added = true; added; ) {
    added = false;
    for (const e of sorted) {
      if (e.kind !== 'joined' || ever.has(e.member.id) || keys.has(e.member.signKey)) continue;
      const inviter = ever.get(e.by);
      if (!inviter || !verifyText(inviter.signKey, e.id, e.signature)) continue;
      ever.set(e.member.id, e.member);
      keys.add(e.member.signKey);
      added = true;
    }
  }
  const signed = sorted.filter((e) => {
    if (e.kind === 'started') return e === started;
    const signer = ever.get(e.by);
    if (!signer || !verifyText(signer.signKey, e.id, e.signature)) return false;
    if (e.kind === 'joined') return ever.get(e.member.id) === e.member;
    return (e.kind !== 'moved' && e.kind !== 'left') || e.member === e.by;
  });

  const goneAt = new Map<MemberId, GroupEvent & { kind: 'left' | 'removed' }>();
  // Out before this event: their leaving or removal came first.
  const isOut = (id: MemberId, e: GroupEvent) => {
    const g = goneAt.get(id);
    return g !== undefined && byTime(g, e) < 0;
  };
  const joined = new Map<MemberId, RosterMember>([[started.member.id, { ...started.member, joinedAt: started.at }]]);
  const where = new Map<MemberId, { address: string; deviceId: string }>();
  let secret: GroupSecret | undefined;
  let account: string | undefined;
  const admins = new Set<MemberId>([started.member.id]);
  const counted: GroupEvent[] = [started];
  for (const e of signed) {
    if (e === started || isOut(e.by, e)) continue;
    switch (e.kind) {
      case 'joined':
        if (isOut(e.member.id, e)) continue;
        joined.set(e.member.id, { ...e.member, joinedAt: e.at, invitedBy: e.by });
        break;
      case 'left':
      case 'removed':
        if (goneAt.has(e.member) || !ever.has(e.member)) continue;
        goneAt.set(e.member, e);
        break;
      case 'moved':
        where.set(e.member, { address: e.address, deviceId: e.deviceId });
        break;
      case 'secret':
        secret = e.secret;
        break;
      case 'account':
        account = e.email;
        break;
      case 'admin':
        if (!admins.has(e.by) || !joined.has(e.member) || isOut(e.member, e)) continue;
        admins.add(e.member);
        break;
    }
    counted.push(e);
  }
  const placed = (m: RosterMember): RosterMember => ({ ...m, ...where.get(m.id) });
  const name = (id: MemberId) => ever.get(id)?.name ?? 'Someone';
  const lines: GroupLine[] = counted.flatMap((e): GroupLine[] => {
    if (e.kind === 'started') return [{ at: e.at, kind: 'started', member: e.member.name, by: e.member.name }];
    if (e.kind === 'joined') return [{ at: e.at, kind: 'joined', member: e.member.name, by: name(e.by) }];
    if (e.kind === 'left' || e.kind === 'removed' || e.kind === 'admin') return [{ at: e.at, kind: e.kind, member: name(e.member), by: name(e.by) }];
    return [];
  });
  return {
    id: started.id,
    name: started.group.name,
    members: [...joined.values()].filter((m) => !goneAt.has(m.id)).map(placed),
    gone: [...joined.values()].flatMap((m) => {
      const g = goneAt.get(m.id);
      return g ? [{ ...placed(m), kind: g.kind, at: g.at, by: g.by }] : [];
    }),
    ...(secret && { secret }),
    ...(account && { account }),
    admins: [...admins].filter((id) => !goneAt.has(id)),
    lines,
    events: counted,
  };
}

// Two logs as one: the union by id, keeping only the events that count, so a log never grows with ones that do not.
// A log of another group adds nothing.
export function mergeEvents(mine: GroupEvent[], theirs: GroupEvent[]): GroupEvent[] {
  const own = rosterOf(mine);
  const both = rosterOf([...mine, ...theirs]);
  if (!both || (own && both.id !== own.id)) return mine;
  return both.events;
}

// --- The friends a group gives ---

// A member's friend id: from its member id, so every start reads the same one.
export const friendIdOf = (id: MemberId): FriendId => createHash('sha256').update(`member ${id}`).digest('hex').slice(0, 8) as FriendId;

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

// The friends with the group's members in: a friend of a member who left or was removed goes; a member's friend takes
// its latest name and address; a member with no friend yet gets one, with tokens both sides derive. A friend connected
// with a code before the group (Friend.member set when it joined) keeps its id and tokens, so no pointer changes
// (docs/groups.md, "Moving the pair connected today"). Friends from codes who are not members stay as they are.
export function friendsWithGroup(friends: Friend[], group: Group | undefined): { friends: Friend[]; dropped: FriendId[] } {
  const roster = group && rosterOf(group.events);
  const current = new Map((roster?.members ?? []).map((m) => [m.id, m]));
  const dropped: FriendId[] = [];
  const kept = friends.flatMap((f): Friend[] => {
    if (!f.member) return [f];
    const m = current.get(f.member);
    if (!m || !group || m.id === group.me.id) {
      dropped.push(f.id);
      return [];
    }
    return [{ ...f, name: m.name, url: m.address }];
  });
  if (!group || !roster) return { friends: kept, dropped };
  const linked = new Set(kept.flatMap((f) => (f.member ? [f.member] : [])));
  const added = roster.members
    .filter((m) => m.id !== group.me.id && !linked.has(m.id) && m.address)
    .map((m): Friend => ({
      id: friendIdOf(m.id),
      name: m.name,
      url: m.address,
      outboundToken: memberToken(group.me, m, group.me.id, m.id),
      inboundTokenHash: sha256(memberToken(group.me, m, m.id, group.me.id)),
      pairedAt: m.joinedAt,
      member: m.id,
    }));
  return { friends: [...kept, ...added], dropped };
}

// --- Invite codes ---

// What an invite carries (docs/groups.md, "How it works", step 3). key: a one-use tagged auth key of the group
// network. url: the inviter's address there, or none when the inviter is not in it yet (the group's start, which
// offers each friend connected today a code before it moves): then the joiner finds the inviter by id, on port.
// secret: the one-time join secret. The names are for the consent screen, read before anything is joined. pairs: a
// mark per friend connected by code the invite is for (pairMark), so such a friend joining is known as that friend.
// expiresAt: when the key and the secret stop working, so an expired invite is told at the paste, not at Join. A code
// from before 0.5.0-beta.18 has none, and those versions ignore it.
export type GroupCode = { key: string; url?: string; port: number; inviter: MemberId; inviterKey: string; secret: string; group: string; by: string; members: string[]; loginServer?: string; pairs?: string[]; expiresAt?: string };

const CODE_PREFIX = 'MPG1-';

export const isGroupCode = (code: string) => code.trim().toUpperCase().startsWith(CODE_PREFIX);

// A pair connected by code, in an invite texted to that friend (docs/groups.md, "Until the pair joins"). Only the two
// ends hold the hash of the token one friend sends the other: the inviter as Friend.inboundTokenHash, the friend as
// sha256(outboundToken). A mark made with it over the whole invite proves to the friend that this exact invite (its
// key, address, inviter and secret) came from their friend: one copied with any of those changed names no pair, so it
// can't make the friend take a stranger for them. Without the marks an invite joins as for anyone.
const signedPart = (c: GroupCode) => JSON.stringify([c.key, c.url ?? '', c.port, c.inviter, c.inviterKey, c.secret, c.group, c.by, c.members, c.loginServer ?? '']);
export const pairMark = (tokenHash: string, code: GroupCode) => createHmac('sha256', tokenHash).update(`invite ${signedPart(code)}`).digest('hex').slice(0, 32);
// What the friend sends back when joining with such an invite, for the inviter to know them by: the same hash, over
// this invite's secret and the friend's member id, so it proves nothing anywhere else. The token itself never goes.
export const pairProof = (tokenHash: string, secret: string, member: MemberId) => createHmac('sha256', tokenHash).update(`pair ${secret} ${member}`).digest('hex');
export const samePairProof = (tokenHash: string, secret: string, member: MemberId, proof: unknown) => {
  const want = Buffer.from(pairProof(tokenHash, secret, member), 'hex');
  const got = typeof proof === 'string' && /^[0-9a-f]{64}$/.test(proof) ? Buffer.from(proof, 'hex') : null;
  return got !== null && timingSafeEqual(want, got);
};
const PAIR_MARK = /^[0-9a-f]{32}$/;

export function encodeGroupCode(code: GroupCode): string {
  return CODE_PREFIX + b64(deflateRawSync(Buffer.from(JSON.stringify(code))));
}

export class GroupCodeError extends Error {}

// The code alone, or a message that ends with it, as the page's ready-to-text message does: from its last MPG1- on.
// Or the invite page's link alone (web/group.js, inviteLink), whose code= holds the code without its MPG1-.
export function decodeGroupCode(text: string): GroupCode {
  const at = [...text.matchAll(/MPG1-/gi)].at(-1)?.index;
  const linked = at === undefined ? /[#&]code=([\w-]+)/.exec(text)?.[1] : undefined;
  const body = linked ? CODE_PREFIX + linked : text.slice(at ?? 0).trim().replace(/\s+/g, '');
  if (!isGroupCode(body)) throw new GroupCodeError('That is not a group invite. A group invite starts with MPG1-.');
  let raw: unknown;
  try {
    raw = JSON.parse(inflateRawSync(Buffer.from(body.slice(CODE_PREFIX.length), 'base64url'), { maxOutputLength: 64 * 1024 }).toString('utf8'));
  } catch {
    throw new GroupCodeError('That invite is cut short or has a typo. Ask for it again and paste all of it.');
  }
  const c = isRecord(raw) ? raw : {};
  const ok =
    str(c.key, 500) &&
    (c.url === undefined || (str(c.url, 200) && URL.canParse(c.url))) &&
    Number.isInteger(c.port) &&
    str(c.inviter) &&
    MEMBER_ID.test(c.inviter) &&
    str(c.inviterKey) &&
    str(c.secret, 100) &&
    str(c.group, 80) &&
    str(c.by, 80) &&
    Array.isArray(c.members) &&
    c.members.every((n) => str(n, 80)) &&
    (c.loginServer === undefined || (str(c.loginServer, 200) && URL.canParse(c.loginServer))) &&
    (c.pairs === undefined || (Array.isArray(c.pairs) && c.pairs.length <= 50 && c.pairs.every((p) => typeof p === 'string' && PAIR_MARK.test(p)))) &&
    (c.expiresAt === undefined || (str(c.expiresAt, 40) && Number.isFinite(Date.parse(c.expiresAt))));
  if (!ok) throw new GroupCodeError('That invite is from a different MediaPeer version.');
  return c as GroupCode;
}

// Whether an invite has run out. A code with no expiresAt can't say: its inviter tells at Join.
export const codeExpired = (code: GroupCode, now = Date.now()) => code.expiresAt !== undefined && Date.parse(code.expiresAt) <= now;

// The join secret's hash, as the inviter keeps it, and whether a secret matches one.
export const secretHash = (secret: string) => sha256(`join ${secret}`);
export function sameSecret(secret: string, hash: string): boolean {
  const [a, b] = [Buffer.from(secretHash(secret), 'hex'), Buffer.from(hash, 'hex')];
  return a.length === b.length && timingSafeEqual(a, b);
}
export const newJoinSecret = () => randomBytes(16).toString('base64url');

// The policy the group network needs (docs/groups.md, "The policy the group network needs"): MediaPeer machines reach
// each other's player port, and nothing else.
export const TAG = 'tag:mediapeer';
export const groupPolicy = (port: number) => ({
  tagOwners: { [TAG]: ['autogroup:admin'] },
  grants: [{ src: [TAG], dst: [TAG], ip: [`tcp:${port}`] }],
});
