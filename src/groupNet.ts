import { isRecord } from './domain.ts';
import { groupPolicy, TAG } from './group.ts';
import type { GroupSecret } from './group.ts';

// The Tailscale API calls a group needs (docs/groups.md), each as Tailscale's API reference gives it
// (https://api.tailscale.com/api/v2?outputOpenapiSchema=true, read 2026-12-19):
// - GET /api/v2/tailnet/-/devices: refuse an account with devices of its own (untagged), before anything is written.
// - GET /api/v2/tailnet/-/users: the account's login (User.loginName of its owner), to match the group's Google email.
//   Its scope is users:read; a token that may not read users gets 404, and then the login is not known.
// - POST /api/v2/tailnet/-/acl with If-Match "ts-default": the group's rules, only over a new network's untouched ones.
// - POST /api/v2/tailnet/-/keys {keyType: "client"}: the OAuth client every member's MediaPeer holds.
// - POST /api/v2/oauth/token: a short-lived access token from that client (client_id, client_secret as a form).
// - POST /api/v2/tailnet/-/keys {capabilities}: a one-use, pre-approved key tagged tag:mediapeer, for one invite.
// - DELETE /api/v2/device/{nodeId}: a member's machine, when they leave or are removed.
// base: https://api.tailscale.com, or a stand-in in tests.

export const TAILSCALE_API = 'https://api.tailscale.com';
// A key works once and for a day (docs/groups.md, "How it works", step 2).
export const KEY_SECONDS = 24 * 60 * 60;

export class GroupApiError extends Error {}

const TIMEOUT_MS = 30_000;

async function call(base: string, path: string, init: { method?: string; token?: string; json?: unknown; form?: Record<string, string>; headers?: Record<string, string>; signal?: AbortSignal }): Promise<Response> {
  const headers: Record<string, string> = { accept: 'application/json', ...init.headers };
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  let body: string | undefined;
  if (init.json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(init.json);
  } else if (init.form) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(init.form).toString();
  }
  try {
    return await fetch(new URL(path, base), { method: init.method ?? (body ? 'POST' : 'GET'), headers, body, signal: init.signal ?? AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    if ((err as Error).name === 'TimeoutError') throw new GroupApiError("Tailscale did not answer in time. Check this server's internet connection, then try again.");
    throw new GroupApiError(`MediaPeer could not reach Tailscale (${(err as Error).message}). Check this server's internet connection, then try again.`);
  }
}

// Tailscale's own words for what went wrong, when it gave some.
async function said(res: Response): Promise<string> {
  const body: unknown = await res.json().catch(() => undefined);
  return isRecord(body) && typeof body.message === 'string' ? ` Tailscale said: ${body.message}` : ` (HTTP ${res.status})`;
}

const NOT_TAKEN = 'Tailscale did not take that access token. It may have expired or been cut short. Make a new one and paste all of it.';

// One mailbox, however it is typed: case never counts, and in a Gmail address neither do dots.
export function sameLogin(a: string, b: string): boolean {
  const norm = (x: string) => {
    const [user = '', domain = ''] = x.trim().toLowerCase().split(/@(?=[^@]*$)/);
    const gmail = domain === 'gmail.com' || domain === 'googlemail.com';
    return gmail ? `${user.replaceAll('.', '')}@gmail.com` : `${user}@${domain}`;
  };
  return norm(a) === norm(b);
}

// What MediaPeer can learn about the account behind an access token without changing anything (GET calls only): the
// token works, the account has no devices of its own, and, when Tailscale lets the token read the account's users,
// its login is the group's Google email. login is that login, or null when Tailscale did not show it. Throws a
// GroupApiError that says what to do for anything else. All of it within ms.
export async function checkAccount(base: string, apiToken: string, email: string | undefined, ms = TIMEOUT_MS): Promise<{ login: string | null }> {
  const token = apiToken.trim();
  if (!/^tskey-api-\S+$/.test(token)) throw new GroupApiError('That is not an access token. It starts with tskey-api-. In Tailscale, under Settings → Keys, press Generate API access token…, then Copy.');
  const signal = AbortSignal.timeout(ms);
  // If-Match "ts-default" can't tell a new group account from a person's own tailnet whose rules were never changed.
  // Its devices can: writing the group's rules there would cut those devices off from each other.
  const listed = await call(base, '/api/v2/tailnet/-/devices', { token, signal });
  if (listed.status === 401) throw new GroupApiError(NOT_TAKEN);
  if (!listed.ok) throw new GroupApiError(`Tailscale did not list the account's devices.${await said(listed)}`);
  const devices: unknown = await listed.json().catch(() => undefined);
  if (!isRecord(devices) || !Array.isArray(devices.devices)) throw new GroupApiError("Tailscale's answer had no device list in it. Try again.");
  if (devices.devices.some((d) => !isRecord(d) || !Array.isArray(d.tags) || !d.tags.includes(TAG))) {
    throw new GroupApiError("This Tailscale account already has your own devices. Use a new account made for the group. MediaPeer changed nothing in it.");
  }
  const users = await call(base, '/api/v2/tailnet/-/users', { token, signal });
  const listedUsers: unknown = users.ok ? await users.json().catch(() => undefined) : undefined;
  const all = isRecord(listedUsers) && Array.isArray(listedUsers.users) ? listedUsers.users.filter(isRecord) : [];
  const owner = all.find((u) => u.role === 'owner') ?? all[0];
  const login = typeof owner?.loginName === 'string' && owner.loginName ? owner.loginName : null;
  if (login && email && !sameLogin(login, email)) {
    throw new GroupApiError(
      `This Tailscale account is ${login}, not ${email.trim()}. If ${login} is the group's Google account, put it in step 1. If not, sign out of Tailscale, sign up again with Sign up with Google and the group's account, and make the token there.`,
    );
  }
  return { login };
}

// The one-time setup of a new group network, with an API access token the person made there: the account checked
// (checkAccount), the group's rules, then the OAuth client. The token itself is used for these calls only and kept
// nowhere. email, when given, must be the account's login.
export async function setUpNetwork(base: string, apiToken: string, port: number, email?: string): Promise<GroupSecret> {
  await checkAccount(base, apiToken, email);
  const token = apiToken.trim();
  const acl = await call(base, '/api/v2/tailnet/-/acl', { token, json: groupPolicy(port), headers: { 'if-match': '"ts-default"' } });
  if (acl.status === 401) throw new GroupApiError(NOT_TAKEN);
  if (acl.status === 403) throw new GroupApiError(`That access token cannot change the group's rules. Make it while signed in with the group's account.${await said(acl)}`);
  if (acl.status === 412) {
    throw new GroupApiError("That Tailscale account already has its own access rules, so it is not a new one made for the group. MediaPeer changes nothing there. Sign up to Tailscale with the group's new Google account and make the token there.");
  }
  if (!acl.ok) throw new GroupApiError(`Tailscale refused the group's rules.${await said(acl)}`);
  const made = await call(base, '/api/v2/tailnet/-/keys', {
    token,
    json: { keyType: 'client', description: 'MediaPeer group', scopes: ['auth_keys', 'devices:core'], tags: [TAG] },
  });
  if (!made.ok) throw new GroupApiError(`Tailscale did not make the group's key.${await said(made)}`);
  const key: unknown = await made.json().catch(() => undefined);
  if (!isRecord(key) || typeof key.id !== 'string' || typeof key.key !== 'string' || key.key === '') throw new GroupApiError("Tailscale's answer had no key in it. Try again.");
  return { clientId: key.id, clientSecret: key.key };
}

async function accessToken(base: string, secret: GroupSecret): Promise<string> {
  const res = await call(base, '/api/v2/oauth/token', { form: { client_id: secret.clientId, client_secret: secret.clientSecret } });
  if (res.status === 401 || res.status === 403 || res.status === 400) {
    throw new GroupApiError("The group's key no longer works in Tailscale: someone may have revoked it. A member can make a new one under Sharing → Group → Replace the group's key.");
  }
  if (!res.ok) throw new GroupApiError(`Tailscale did not answer for the group's key.${await said(res)}`);
  const body: unknown = await res.json().catch(() => undefined);
  if (!isRecord(body) || typeof body.access_token !== 'string') throw new GroupApiError("Tailscale's answer had no access token in it.");
  return body.access_token;
}

// A one-use, pre-approved key for one new machine in the group network, tagged so it belongs to no person.
export async function mintKey(base: string, secret: GroupSecret): Promise<string> {
  const token = await accessToken(base, secret);
  const res = await call(base, '/api/v2/tailnet/-/keys', {
    token,
    json: { capabilities: { devices: { create: { reusable: false, ephemeral: false, preauthorized: true, tags: [TAG] } } }, expirySeconds: KEY_SECONDS, description: 'MediaPeer invite' },
  });
  if (!res.ok) throw new GroupApiError(`Tailscale did not make an invite key.${await said(res)}`);
  const body: unknown = await res.json().catch(() => undefined);
  if (!isRecord(body) || typeof body.key !== 'string' || body.key === '') throw new GroupApiError("Tailscale's answer had no key in it.");
  return body.key;
}

// Takes a machine out of the group network. One already gone counts as done.
export async function removeDevice(base: string, secret: GroupSecret, deviceId: string): Promise<void> {
  if (!deviceId) return;
  const token = await accessToken(base, secret);
  const res = await call(base, `/api/v2/device/${encodeURIComponent(deviceId)}`, { method: 'DELETE', token });
  if (!res.ok && res.status !== 404) throw new GroupApiError(`Tailscale did not remove the machine.${await said(res)}`);
}
