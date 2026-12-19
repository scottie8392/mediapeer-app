import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import type { FriendId, ServerKind } from './domain.ts';
import { renderDryRunPage } from './dryRunPage.ts';
import { readOnlyClient } from './mediaserver.ts';
import { dryRun } from './plan.ts';
import { serve, UsageError } from './serve.ts';

// The dry-run's one friend: a media server read directly, not a MediaPeer connected with this one.
const CLI_FRIEND = '00000000' as FriendId;

const USAGE = `Usage:
  mediapeer serve
  mediapeer dry-run --own-kind emby|jellyfin --own-url URL --own-key-file FILE
                    --friend-kind emby|jellyfin --friend-url URL --friend-token-file FILE
                    [--play-base URL] [--out dry-run.json] [--html dry-run.html]

  These talk to a running "mediapeer serve" on its admin address (MEDIAPEER_ADMIN_URL):
  mediapeer libraries --kind K --url URL (--admin-key-file FILE | --admin-user NAME --admin-password-file FILE)
  mediapeer setup     --kind K --url URL (--admin-key-file FILE | --admin-user NAME --admin-password-file FILE) --share ID,ID
                      [--adopt USER_ID]
  mediapeer link-existing --kind K --url URL --token-file FILE
  mediapeer folders-check
  mediapeer pair-code
  mediapeer pair-redeem --code CODE
  mediapeer friends
  mediapeer remove-friend --friend ID
  mediapeer sync
  mediapeer write-mode --movies LIBRARY_ID --tv LIBRARY_ID [--only-keys-file FILE]
  mediapeer unhook
  mediapeer saves
  mediapeer save --key ITEM_KEY
  mediapeer settings
  mediapeer settings-set --json '{"save": {"enabled": true, "limitBytes": 250000000000}}'
  mediapeer asks
  mediapeer answer --key ITEM_KEY --answer yes|no
  mediapeer reset-login

  They send the token "mediapeer serve" writes to MEDIAPEER_DATA/admin-token, so run them as the same user, with the
  same MEDIAPEER_DATA.`;

type AdminCommand = { method: 'GET' | 'POST'; path: string; options?: Record<string, { type: 'string' }>; body?: (v: Record<string, string | undefined>) => unknown };

const STRING = { type: 'string' } as const;

const LOGIN = { kind: STRING, url: STRING, 'admin-key-file': STRING, 'admin-user': STRING, 'admin-password-file': STRING };

function login(v: Record<string, string | undefined>): Record<string, string | undefined> {
  const server = { kind: v.kind, url: v.url };
  if (v['admin-key-file']) return { ...server, adminKey: readFileSync(v['admin-key-file'], 'utf8').trim() };
  if (v['admin-user'] && v['admin-password-file']) return { ...server, adminUser: v['admin-user'], adminPassword: readFileSync(v['admin-password-file'], 'utf8').trim() };
  throw new UsageError('Give --admin-key-file, or --admin-user with --admin-password-file.');
}

const ADMIN_COMMANDS: Record<string, AdminCommand> = {
  libraries: { method: 'POST', path: '/api/setup/libraries', options: LOGIN, body: login },
  setup: {
    method: 'POST',
    path: '/api/setup/server',
    options: { ...LOGIN, share: STRING, adopt: STRING },
    body: (v) => ({ ...login(v), sharedLibraryIds: (v.share ?? '').split(',').filter(Boolean), ...(v.adopt && { adoptUserId: v.adopt }) }),
  },
  'link-existing': {
    method: 'POST',
    path: '/api/setup/link-existing',
    options: { kind: STRING, url: STRING, 'token-file': STRING },
    body: (v) => {
      if (!v['token-file']) throw new UsageError('--token-file is required.');
      const { token, userId } = readToken(v['token-file']);
      return { kind: v.kind, url: v.url, token, userId };
    },
  },
  'folders-check': { method: 'POST', path: '/api/folders/check' },
  'pair-code': { method: 'POST', path: '/api/pair/code' },
  'pair-redeem': { method: 'POST', path: '/api/pair/redeem', options: { code: STRING }, body: (v) => ({ code: v.code }) },
  friends: { method: 'GET', path: '/api/friends' },
  'remove-friend': {
    method: 'POST',
    path: '/api/friends/remove',
    options: { friend: STRING },
    body: (v) => {
      if (!v.friend) throw new UsageError('--friend is required: the id "mediapeer friends" lists.');
      return { friend: v.friend };
    },
  },
  sync: { method: 'POST', path: '/api/sync' },
  'write-mode': {
    method: 'POST',
    path: '/api/write-mode',
    options: { movies: STRING, tv: STRING, 'only-keys-file': STRING },
    body: (v) => ({ movieLibraryId: v.movies, tvLibraryId: v.tv, onlyKeys: v['only-keys-file'] && readKeys(v['only-keys-file']) }),
  },
  unhook: { method: 'POST', path: '/api/unhook' },
  saves: { method: 'GET', path: '/api/saves' },
  save: { method: 'POST', path: '/api/saves', options: { key: STRING }, body: (v) => ({ itemKey: v.key }) },
  settings: { method: 'GET', path: '/api/settings' },
  asks: { method: 'GET', path: '/api/asks' },
  answer: { method: 'POST', path: '/api/asks', options: { key: STRING, answer: STRING }, body: (v) => ({ itemKey: v.key, answer: v.answer }) },
  'reset-login': { method: 'POST', path: '/api/auth/reset' },
  'settings-set': {
    method: 'POST',
    path: '/api/settings',
    options: { json: STRING },
    body: (v) => {
      try {
        return JSON.parse(v.json ?? '');
      } catch {
        throw new UsageError('--json takes the settings to change as JSON.');
      }
    },
  },
};

async function adminCommand(command: AdminCommand, args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: command.options ?? {} });
  const body = command.body?.(values as Record<string, string | undefined>);
  const dataDir = process.env.MEDIAPEER_DATA ?? './data';
  // serve writes where it can be reached from this box: 127.0.0.2 when it runs its own Tailscale node.
  const urlFile = join(dataDir, 'admin-url');
  const written = existsSync(urlFile) ? readFileSync(urlFile, 'utf8').trim() : undefined;
  const base = process.env.MEDIAPEER_ADMIN_URL ?? written ?? `http://127.0.0.1:${process.env.MEDIAPEER_ADMIN_PORT ?? 8789}`;
  const tokenFile = join(dataDir, 'admin-token');
  let token: string;
  try {
    token = readFileSync(tokenFile, 'utf8').trim();
  } catch (err) {
    throw new Error(`Could not read ${tokenFile} (${(err as Error).message}). Start "mediapeer serve" first, and run this as the same user with the same MEDIAPEER_DATA.`);
  }
  let res: Response;
  try {
    res = await fetch(new URL(command.path, base), {
      method: command.method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (err) {
    throw new Error(`No MediaPeer answered at ${base}. Start it with "mediapeer serve" first. (${(err as Error).message})`);
  }
  const text = await res.text();
  console.log(text.startsWith('{') || text.startsWith('[') ? JSON.stringify(JSON.parse(text), null, 2) : text);
  if (!res.ok) process.exitCode = 1;
}

async function dryRunCommand(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      'own-kind': { type: 'string' },
      'own-url': { type: 'string' },
      'own-key-file': { type: 'string' },
      'friend-kind': { type: 'string' },
      'friend-url': { type: 'string' },
      'friend-token-file': { type: 'string' },
      'play-base': { type: 'string' },
      out: { type: 'string' },
      html: { type: 'string' },
    },
  });
  const own = connection(values['own-kind'], values['own-url'], values['own-key-file'], '--own');
  const friend = connection(values['friend-kind'], values['friend-url'], values['friend-token-file'], '--friend');
  const [ownCatalog, friendCatalog] = await Promise.all([readOnlyClient(own).catalog(), readOnlyClient(friend).catalog()]);
  const result = dryRun(ownCatalog, [{ id: CLI_FRIEND, catalog: friendCatalog }], { playBase: values['play-base'] ?? `http://${hostname()}:8788` });

  const summary =
    `Own ${ownCatalog.server.kind} "${ownCatalog.server.name}": ${ownCatalog.movies.length} movies, ${ownCatalog.episodes.length} episodes. ` +
    `Friend ${friendCatalog.server.kind} "${friendCatalog.server.name}": ${friendCatalog.movies.length} movies, ${friendCatalog.episodes.length} episodes.\n` +
    `Would write ${result.counts.movies} movie and ${result.counts.episodes} episode pointers. Skipped: ` +
    Object.entries(result.counts.skipped).map(([reason, n]) => `${reason} ${n}`).join(', ');
  console.log(summary);

  if (values.out) writeFileSync(values.out, JSON.stringify({ own: ownCatalog.server, friend: friendCatalog.server, ...result }, null, 2));
  if (values.html) {
    const describe = (c: typeof ownCatalog) => `${c.server.kind} "${c.server.name}" ${c.server.version}: ${c.movies.length} movies, ${c.episodes.length} episodes`;
    const rows: [string, string][] = [
      ['Your media server', describe(ownCatalog)],
      ['Friend', describe(friendCatalog)],
      ['Read at', friendCatalog.takenAt],
    ];
    writeFileSync(values.html, renderDryRunPage(`${ownCatalog.server.name} and ${friendCatalog.server.name}`, rows, result));
  }
}

function connection(kind: string | undefined, url: string | undefined, tokenFile: string | undefined, prefix: string) {
  if ((kind !== 'emby' && kind !== 'jellyfin') || !url || !tokenFile) {
    throw new UsageError(`${prefix}-kind (emby or jellyfin), ${prefix}-url and the token file are all required.`);
  }
  return { kind: kind as ServerKind, url, ...readToken(tokenFile) };
}

function readToken(file: string): { token: string; userId?: string } {
  const text = readFileSync(file, 'utf8').trim();
  if (!text.startsWith('{')) return { token: text };
  const json: unknown = JSON.parse(text);
  const record = typeof json === 'object' && json !== null ? (json as Record<string, unknown>) : {};
  const token = record.token ?? record.AccessToken;
  const userId = record.user_id ?? record.userId ?? record.UserId;
  if (typeof token !== 'string') throw new UsageError(`${file} has no "token" field.`);
  return { token, userId: typeof userId === 'string' ? userId : undefined };
}

function readKeys(file: string): string[] {
  const keys = readFileSync(file, 'utf8').split('\n').map((k) => k.trim()).filter(Boolean);
  if (keys.length === 0) throw new UsageError(`${file} has no item keys. Leave out --only-keys-file to write every pointer.`);
  return keys;
}

const [command, ...rest] = process.argv.slice(2);
try {
  if (command === 'serve') await serve();
  else if (command === 'dry-run') await dryRunCommand(rest);
  else if (command && Object.hasOwn(ADMIN_COMMANDS, command)) await adminCommand(ADMIN_COMMANDS[command]!, rest);
  else throw new UsageError(command ? `Unknown command "${command}".` : 'No command given.');
} catch (err) {
  console.error((err as Error).message);
  if (err instanceof UsageError) console.error(USAGE);
  process.exit(err instanceof UsageError ? 2 : 1);
}
