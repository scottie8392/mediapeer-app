import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';

// A stand-in for the part of Tailscale's API a group uses (src/groupNet.ts), strict about the shapes Tailscale's API
// reference gives (https://api.tailscale.com/api/v2?outputOpenapiSchema=true, read 2026-12-19). Headscale 0.29.8 has
// no /api/v2 (it answers 404 there), so the integration test puts this in front of Headscale: the backend makes its
// keys and deletes its machines. Unit tests use the in-memory backend.

export type ApiBackend = {
  setPolicy(policy: unknown): Promise<void>;
  makeKey(tags: string[], expirySeconds: number): Promise<string>;
  deleteDevice(id: string): Promise<boolean>;
  // The tailnet's devices, as GET /api/v2/tailnet/-/devices lists them.
  listDevices(): Promise<{ id: string; name: string; tags?: string[] }[]>;
};

export type ApiCall = { method: string; path: string; auth: 'api' | 'oauth' | 'none'; body: unknown };

export function memoryBackend() {
  const keys: string[] = [];
  const devices = new Set<string>();
  // Devices of a person's own in the tailnet: untagged.
  const own: { id: string; name: string }[] = [];
  let policy: unknown;
  const backend: ApiBackend = {
    setPolicy: async (p) => void (policy = p),
    makeKey: async () => {
      const key = `tskey-auth-k${randomBytes(4).toString('hex')}-${randomBytes(12).toString('hex')}`;
      keys.push(key);
      return key;
    },
    deleteDevice: async (id) => devices.delete(id),
    listDevices: async () => [...own, ...[...devices].map((id) => ({ id, name: `mediapeer-${id}`, tags: ['tag:mediapeer'] }))],
  };
  return { backend, keys, devices, own, policy: () => policy };
}

const newApiToken = () => `tskey-api-k${randomBytes(4).toString('hex')}-${randomBytes(16).toString('hex')}`;

export async function startFakeTailscaleApi(backend: ApiBackend, firstToken = newApiToken()) {
  let apiToken = firstToken;
  const calls: ApiCall[] = [];
  const clients = new Map<string, { secret: string }>();
  const accessTokens = new Set<string>();
  let policySet = false;
  let revoked = false;
  // The login the account was made with, as GET /api/v2/tailnet/-/users gives its owner; null: Tailscale does not let
  // the token read users (404, "user does not have access to read users").
  let owner: string | null = null;
  // How long each answer waits, as a slow or stuck Tailscale.
  let delayMs = 0;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const text = Buffer.concat(chunks).toString('utf8');
    const type = req.headers['content-type'] ?? '';
    const body: unknown = type.startsWith('application/json') ? JSON.parse(text || 'null') : type.startsWith('application/x-www-form-urlencoded') ? Object.fromEntries(new URLSearchParams(text)) : text;
    const bearer = req.headers.authorization?.replace(/^Bearer /, '') ?? '';
    const auth = bearer === apiToken ? 'api' : accessTokens.has(bearer) ? 'oauth' : 'none';
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    calls.push({ method: req.method ?? '', path, auth, body });
    const send = (status: number, json: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(json));
    };
    const b = (body ?? {}) as Record<string, any>;
    if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
    if (res.destroyed) return;
    try {
      if (req.method === 'POST' && path === '/api/v2/tailnet/-/acl') {
        if (auth !== 'api') return send(401, { message: 'API token invalid' });
        if (req.headers['if-match'] !== '"ts-default"' || policySet) return send(412, { message: 'precondition failed, invalid old hash' });
        if (!b.tagOwners?.['tag:mediapeer'] || !Array.isArray(b.grants)) return send(400, { message: 'bad policy' });
        await backend.setPolicy(b);
        policySet = true;
        return send(200, b);
      }
      if (req.method === 'POST' && path === '/api/v2/oauth/token') {
        const client = clients.get(String(b.client_id));
        if (revoked || !client || client.secret !== b.client_secret) return send(401, { message: 'invalid client' });
        const token = `tskey-api-oauth${randomBytes(8).toString('hex')}`;
        accessTokens.add(token);
        return send(200, { access_token: token, token_type: 'Bearer', expires_in: 3600, scope: 'auth_keys devices:core' });
      }
      if (req.method === 'POST' && path === '/api/v2/tailnet/-/keys') {
        if (auth === 'none') return send(401, { message: 'API token invalid' });
        if (b.keyType === 'client') {
          if (auth !== 'api') return send(403, { message: 'only a user may make an OAuth client here' });
          const scopes = new Set(b.scopes);
          if (!scopes.has('auth_keys') || !scopes.has('devices:core') || JSON.stringify(b.tags) !== '["tag:mediapeer"]') return send(400, { message: 'tags are mandatory for auth_keys and devices:core' });
          if (!policySet) return send(400, { message: 'requested tags [tag:mediapeer] are invalid or not permitted' });
          const id = `k${randomBytes(5).toString('hex')}CNTRL`;
          const secret = `tskey-client-${id}-${randomBytes(16).toString('hex')}`;
          clients.set(id, { secret });
          return send(200, { id, key: secret, keyType: 'client', scopes: b.scopes, tags: b.tags, created: new Date().toISOString() });
        }
        const create = b.capabilities?.devices?.create;
        if (b.keyType !== undefined && b.keyType !== 'auth') return send(400, { message: 'bad keyType' });
        if (!create || create.reusable !== false || create.preauthorized !== true || JSON.stringify(create.tags) !== '["tag:mediapeer"]' || !Number.isInteger(b.expirySeconds)) return send(400, { message: 'bad capabilities' });
        const key = await backend.makeKey(create.tags, b.expirySeconds);
        return send(200, { id: `k${randomBytes(5).toString('hex')}CNTRL`, key, keyType: 'auth', capabilities: b.capabilities, expirySeconds: b.expirySeconds, created: new Date().toISOString() });
      }
      if (req.method === 'GET' && path === '/api/v2/tailnet/-/devices') {
        if (auth === 'none') return send(401, { message: 'API token invalid' });
        return send(200, { devices: (await backend.listDevices()).map((d) => ({ id: d.id, nodeId: `n${d.id}`, name: d.name, hostname: d.name, ...(d.tags && { tags: d.tags }) })) });
      }
      if (req.method === 'GET' && path === '/api/v2/tailnet/-/users') {
        if (auth === 'none') return send(401, { message: 'API token invalid' });
        if (owner === null) return send(404, { message: 'user does not have access to read users' });
        return send(200, { users: [{ id: 'u1', displayName: 'MediaPeer Group', loginName: owner, tailnetId: 'T1', created: new Date().toISOString(), type: 'member', role: 'owner', status: 'active', deviceCount: 0 }] });
      }
      const device = /^\/api\/v2\/device\/([^/]+)$/.exec(path);
      if (req.method === 'DELETE' && device) {
        if (auth === 'none') return send(401, { message: 'API token invalid' });
        return (await backend.deleteDevice(decodeURIComponent(device[1]!))) ? send(200, {}) : send(404, { message: 'not found' });
      }
      send(404, { message: 'not found' });
    } catch (err) {
      send(500, { message: (err as Error).message });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    calls,
    get apiToken() {
      return apiToken;
    },
    get owner() {
      return owner;
    },
    set owner(login: string | null) {
      owner = login;
    },
    set delayMs(ms: number) {
      delayMs = ms;
    },
    // As when someone with the group's login revokes the OAuth client.
    revokeClients: () => void (revoked = true),
    // A new, untouched network behind the same address, as when the group moves to one: a new access token for it.
    newTailnet: () => {
      policySet = false;
      clients.clear();
      return (apiToken = newApiToken());
    },
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}
