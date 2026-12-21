import type { Access } from './auth.ts';
import { isRecord } from './domain.ts';
import type { ProtectSettings, SaveSettings, ServerKind } from './domain.ts';
import { BadRequest } from './http.ts';

// The admin API's request bodies, checked: each parser answers the shape it promises or throws BadRequest (400).

type ServerAddress = { kind: ServerKind; url: string };
export type ServerLogin = ServerAddress & ({ adminUser: string; adminPassword: string } | { adminKey: string });

export function parseServer(body: unknown): ServerAddress {
  if (isRecord(body) && (body.kind === 'emby' || body.kind === 'jellyfin') && typeof body.url === 'string' && URL.canParse(body.url)) {
    return { kind: body.kind, url: body.url };
  }
  throw new BadRequest('Send kind ("emby" or "jellyfin") and the server url.');
}

export function parseServerLogin(body: unknown): ServerLogin {
  const server = parseServer(body);
  if (isRecord(body) && typeof body.adminKey === 'string' && body.adminKey !== '') return { ...server, adminKey: body.adminKey };
  if (isRecord(body) && typeof body.adminUser === 'string' && typeof body.adminPassword === 'string') {
    return { ...server, adminUser: body.adminUser, adminPassword: body.adminPassword };
  }
  throw new BadRequest('Send adminUser and adminPassword, or adminKey.');
}

export const episodePrefix = (target: { showKey: string; season?: number }) => `episode:${target.showKey.slice('show:'.length)}:${target.season === undefined ? '' : `${target.season}:`}`;

export function parseReleaseTarget(body: unknown): { itemKey: string } | { showKey: string; season?: number } {
  const shape = 'Send {"key": "movie:tmdb:603"} for a movie or an episode, or {"key": "show:tvdb:78490"} with "season": 1 for one season of a show.';
  if (!isRecord(body) || typeof body.key !== 'string' || Object.keys(body).some((k) => k !== 'key' && k !== 'season')) throw new BadRequest(shape);
  if (/^(movie|episode):/.test(body.key) && body.season === undefined) return { itemKey: body.key };
  return parseSaveTarget({ showKey: body.key, ...(body.season !== undefined && { season: body.season }) });
}

export function parseSaveTarget(body: unknown): { itemKey: string } | { showKey: string; season?: number } {
  const shape = 'Send {"itemKey": "movie:tmdb:603"} for one title, or {"showKey": "show:tvdb:78490"} with "season": 1 for one season of a show.';
  if (!isRecord(body)) throw new BadRequest(shape);
  const keys = Object.keys(body);
  if (keys.length === 1 && typeof body.itemKey === 'string') return { itemKey: body.itemKey };
  if (typeof body.showKey !== 'string' || !/^show:(tvdb|tmdb|imdb):[^:]+$/.test(body.showKey) || keys.some((k) => k !== 'showKey' && k !== 'season')) throw new BadRequest(shape);
  if (body.season === undefined) return { showKey: body.showKey };
  if (!Number.isSafeInteger(body.season) || (body.season as number) < 0) throw new BadRequest('season is a whole number, such as 1.');
  return { showKey: body.showKey, season: body.season as number };
}

type Settings = { protect: ProtectSettings; save: SaveSettings; access: Access };

export function parseSettings(body: unknown, protect: ProtectSettings, save: SaveSettings, access: Access): Settings {
  const shape = 'Send {"protect": {"hearted", "watching", "userIds"}, "save": {"enabled", "mode", "limitBytes", "freeFloor", "handoff", "fillGaps", "save4k"}, "access": {"tailscaleOnly"}}; leave out what stays.';
  const part = (v: unknown, keys: string[]) => {
    if (v === undefined) return {};
    if (!isRecord(v) || Object.keys(v).some((k) => !keys.includes(k))) throw new BadRequest(shape);
    return v;
  };
  if (!isRecord(body) || Object.keys(body).some((k) => k !== 'protect' && k !== 'save' && k !== 'access')) throw new BadRequest(shape);
  const p = part(body.protect, ['hearted', 'watching', 'userIds']);
  const s = part(body.save, ['enabled', 'mode', 'limitBytes', 'freeFloor', 'handoff', 'fillGaps', 'save4k']);
  const a = part(body.access, ['tailscaleOnly']);
  const flag = (v: unknown, name: string, was: boolean) => {
    if (v === undefined) return was;
    if (typeof v !== 'boolean') throw new BadRequest(`${name} is true or false.`);
    return v;
  };
  const next: Settings = {
    protect: { hearted: flag(p.hearted, 'protect.hearted', protect.hearted), watching: flag(p.watching, 'protect.watching', protect.watching) },
    save: {
      enabled: flag(s.enabled, 'save.enabled', save.enabled),
      mode: save.mode,
      limitBytes: save.limitBytes,
      freeFloor: save.freeFloor,
      handoff: flag(s.handoff, 'save.handoff', save.handoff),
      fillGaps: flag(s.fillGaps, 'save.fillGaps', save.fillGaps),
      save4k: flag(s.save4k, 'save.save4k', save.save4k),
    },
    access: { tailscaleOnly: flag(a.tailscaleOnly, 'access.tailscaleOnly', access.tailscaleOnly) },
  };
  if (s.mode !== undefined) {
    if (s.mode !== 'save' && s.mode !== 'ask') throw new BadRequest('save.mode is "save" (copy ahead while enabled is on) or "ask" (copy nothing ahead).');
    next.save.mode = s.mode;
  }
  const userIds = p.userIds === undefined ? protect.userIds : p.userIds;
  if (userIds !== null && userIds !== undefined) {
    if (!Array.isArray(userIds) || userIds.length > 100 || !userIds.every((id) => typeof id === 'string' && /^[0-9a-f-]{1,64}$/i.test(id))) {
      throw new BadRequest('protect.userIds is a list of user ids, or null for the server\'s administrators.');
    }
    next.protect.userIds = userIds;
  }
  if (s.limitBytes !== undefined) {
    if (s.limitBytes !== null && !(Number.isSafeInteger(s.limitBytes) && (s.limitBytes as number) >= 0)) throw new BadRequest('save.limitBytes is a whole number of bytes, or null for Unlimited.');
    next.save.limitBytes = s.limitBytes as number | null;
  }
  if (s.freeFloor !== undefined) {
    if (typeof s.freeFloor !== 'number' || !(s.freeFloor >= 0.05 && s.freeFloor <= 0.95)) throw new BadRequest('save.freeFloor is the share of the disk to keep free, from 0.05 to 0.95.');
    next.save.freeFloor = s.freeFloor;
  }
  return next;
}
