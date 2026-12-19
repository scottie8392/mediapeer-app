import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { Which } from './arr.ts';
import { AskRefused } from './asks.ts';
import { LoginRefused } from './auth.ts';
import type { Who } from './auth.ts';
import type { Folders } from './folders.ts';
import { NotReady } from './hookup.ts';
import type { SyncLoop } from './loop.ts';
import { MediaServerError, UnknownLibrary, WriteRefused } from './mediaserver.ts';
import { GroupCodeError } from './group.ts';
import { GroupApiError } from './groupNet.ts';
import { PairingError } from './pairing.ts';
import type { PairingFailure } from './pairing.ts';
import { RootRefused } from './pointers.ts';
import type { Disk } from './saver.ts';
import type { Tailscale } from './tailscale.ts';

// What both listeners share: the config, the router, and how a reply or an error is sent.

// cliToken: what the mediapeer command sends (issueCliToken). webDir: the page's files (default web/ beside src/).
// statfs: the save folder's disk, for tests. findUrls: where "find my server" looks (default SERVER_URLS); arrFindUrls:
// where "find" looks for Radarr and Sonarr (default arrCandidates). quickSeconds: between quick checks, 0 for off.
// feedbackRepo: where Send feedback files issues (default FEEDBACK_REPO). publicUrl: where the friend's MediaPeer
// reaches this one, which the pairing code carries; with the own Tailscale node it is known once that is signed in.
// peerPort: the peer listener's port, the one the friend calls over the tailnet. playBase: the start of each
// pointer's link, which can be learned from the address the admin page was opened at.
// tailscale: MediaPeer's own Tailscale node, when it runs one. folders: where MediaPeer's folders are now.
export type Config = {
  name: string;
  publicUrl: () => Promise<string>;
  peerPort: number;
  playBase: () => string;
  tailscale?: Tailscale;
  cliToken: string;
  folders: Folders;
  serviceUserName?: string;
  webDir?: string;
  statfs?: (path: string) => Disk;
  findUrls?: string[];
  arrFindUrls?: Record<Which, string[]>;
  quickSeconds?: number;
  feedbackRepo?: string;
  // Tailscale's API, for a group (groupNet.ts): https://api.tailscale.com unless set, as tests do.
  tailscaleApi?: string;
};

export type Loop = Pick<SyncLoop, 'syncNow' | 'progress' | 'copies' | 'quickCheck' | 'serial' | 'kickSaver'>;
export type Reply = { status: number; json?: unknown; file?: { data: Buffer; type: string }; headers?: Record<string, string> };
// prefer: the Prefer header; "respond-async" asks long work to answer at once (adminApp.ts, jobs.ts). params: the
// <name> segments of the route's path.
type Request = { body: unknown; authorization: string | undefined; who: Who; remote: string | undefined; prefer: string | undefined; params: Record<string, string> };
export type Handler = (req: Request) => Promise<Reply>;
export type Streamer = (req: IncomingMessage, res: ServerResponse, path: string) => Promise<void>;

export class BadRequest extends Error {}
export class NotFound extends Error {}

const PAIRING_STATUS: Record<PairingFailure, number> = {
  'bad-code': 400,
  'bad-request': 400,
  'wrong-secret': 403,
  'no-code': 409,
  'own-code': 400,
  expired: 410,
  unreachable: 502,
};

// guard sees every request first, with the path the router uses, and refuses it or says who is asking.
export function listen(routes: Record<string, Handler>, streamers: Record<string, Streamer> = {}, guard?: (req: IncomingMessage, path: string) => Reply | Who): Server {
  return createServer(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://local').pathname;
    const verdict = guard?.(req, path) ?? { via: 'nobody' };
    if (!('via' in verdict)) return void req.resume().on('end', () => send(res, verdict));
    const prefix = req.method === 'GET' || req.method === 'HEAD' ? Object.keys(streamers).find((p) => path.startsWith(p)) : undefined;
    if (prefix) {
      try {
        await streamers[prefix]!(req, res, path);
      } catch (err) {
        if (res.headersSent) res.destroy();
        else send(res, errorReply(err));
      }
      return;
    }
    let reply: Reply;
    try {
      const [handler, params] = route(routes, `${req.method} ${path}`);
      reply = handler
        ? await handler({ body: await readJson(req), authorization: req.headers.authorization, who: verdict, remote: req.socket.remoteAddress, prefer: [req.headers.prefer].flat().join(',') || undefined, params })
        : { status: 404, json: { error: 'Not found.' } };
    } catch (err) {
      reply = errorReply(err);
    }
    send(res, reply);
  });
}

// A route's path may have <name> segments, such as GET /api/friends/<id>/removal: each matches one segment.
function route(routes: Record<string, Handler>, key: string): [Handler | undefined, Record<string, string>] {
  if (routes[key]) return [routes[key], {}];
  const parts = key.split('/');
  for (const [pattern, handler] of Object.entries(routes)) {
    const want = pattern.split('/');
    if (!pattern.includes('<') || want.length !== parts.length) continue;
    const params: Record<string, string> = {};
    if (want.every((w, i) => (/^<\w+>$/.test(w) ? (params[w.slice(1, -1)] = parts[i]!) !== '' : w === parts[i]))) return [handler, params];
  }
  return [undefined, {}];
}

// The page's files are never framed by another site, and never read as another type.
export function send(res: ServerResponse, reply: Reply): void {
  if (reply.file) {
    const frame = reply.file.type.startsWith('text/html') ? { 'x-frame-options': 'DENY', 'content-security-policy': "frame-ancestors 'none'" } : {};
    res.writeHead(reply.status, { 'content-type': reply.file.type, 'x-content-type-options': 'nosniff', 'cache-control': 'no-cache', ...frame }).end(reply.file.data);
  } else {
    res.writeHead(reply.status, { 'content-type': 'application/json', ...reply.headers }).end(JSON.stringify(reply.json ?? {}));
  }
}

function errorReply(err: unknown): Reply {
  if (err instanceof PairingError) return { status: PAIRING_STATUS[err.reason], json: { error: err.message, reason: err.reason, ...(err.link && { link: err.link }) } };
  if (err instanceof GroupApiError) return { status: 502, json: { error: err.message } };
  if (err instanceof BadRequest || err instanceof GroupCodeError || err instanceof UnknownLibrary || err instanceof LoginRefused) return { status: 400, json: { error: err.message } };
  if (err instanceof NotFound) return { status: 404, json: { error: err.message } };
  if (err instanceof NotReady || err instanceof RootRefused || err instanceof AskRefused) return { status: 409, json: { error: err.message } };
  if (err instanceof MediaServerError) {
    const status = err.status === 401 || err.status === 403 ? 403 : 502;
    return { status, json: { error: err.message } };
  }
  if (err instanceof WriteRefused) return { status: 403, json: { error: err.message } };
  return { status: 500, json: { error: (err as Error).message } };
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 1_000_000) throw new BadRequest('Request body too large.');
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new BadRequest('Request body is not JSON.');
  }
}
