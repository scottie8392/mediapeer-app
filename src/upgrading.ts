import { isRecord } from './domain.ts';
import type { ArrServer, Which } from './arr.ts';
import type { Store } from './store.ts';
import { trashClient } from './trashMatch.ts';

// Whether each member's Radarr and Sonarr keep upgrading (owner, 2026-12-21): a copy tagged "Lower quality, upgrade on
// the way" is replaced only when the app may upgrade the profile its title is in, has a quality to upgrade until (the
// cutoff), monitors the title, and hears of new releases (RSS). MediaPeer reads these and writes none of them: its
// client is the TRaSH minimum's, given nothing it may write, so any write is refused before it is sent.
//
// Per app: the profiles in use (held by a title with a file) with upgrades off, and with no cutoff among the
// qualities they allow; of the titles with a file (movies in Radarr, shows in Sonarr), how many it monitors; its
// indexers with RSS on, and its RSS sync interval in minutes (0: off). error: the app did not answer.
export type AppUpgrading = { which: Which; error?: string; upgradesOff: string[]; noCutoff: string[]; monitored: { titles: number; of: number }; rssIndexers: number; rssMinutes: number };
// at: when it was read. apps: the apps connected then; none, no Radarr or Sonarr.
export type Upgrading = { at: string; apps: AppUpgrading[] };

export const RECHECK_UPGRADING_MS = 24 * 3_600_000;
// Below this share of its titles monitored, an app is not said to keep upgrading (my pick, 2026-12-21: some members
// stop monitoring a title once it is in, on purpose; a few left that way are no reason to say upgrading is off).
export const MONITORED_ENOUGH = 0.9;

type Item = { quality?: { id?: number }; id?: number; allowed?: boolean; items?: Item[] };
type ArrProfile = { id: number; name: string; upgradeAllowed?: boolean; cutoff?: number; items?: Item[] };
type Title = { qualityProfileId?: number; monitored?: boolean; hasFile?: boolean; movieFile?: unknown; statistics?: { episodeFileCount?: number } };

// Whether the cutoff names a quality, or a group of them, the profile allows.
function cutoffSet(p: ArrProfile): boolean {
  const allowed = (items: Item[] = []): boolean => items.some((i) => (i.allowed && (i.quality?.id === p.cutoff || (i.items?.length && i.id === p.cutoff))) || allowed(i.items));
  return typeof p.cutoff === 'number' && allowed(p.items);
}

export async function readUpgrading(which: Which, server: ArrServer): Promise<AppUpgrading> {
  const call = trashClient(which, server, { which, url: server.url, profiles: new Set(), made: [] });
  const [profiles, titles, indexers, config] = (await Promise.all([
    call('GET', '/api/v3/qualityprofile'),
    call('GET', which === 'radarr' ? '/api/v3/movie' : '/api/v3/series'),
    call('GET', '/api/v3/indexer'),
    call('GET', '/api/v3/config/indexer'),
  ])) as [ArrProfile[], Title[], { enableRss?: boolean }[], { rssSyncInterval?: number }];
  const withFile = titles.filter((t) => (which === 'radarr' ? (t.hasFile ?? Boolean(t.movieFile)) : (t.statistics?.episodeFileCount ?? 0) > 0));
  const inUse = profiles.filter((p) => withFile.some((t) => t.qualityProfileId === p.id));
  return {
    which,
    upgradesOff: inUse.filter((p) => p.upgradeAllowed === false).map((p) => p.name),
    noCutoff: inUse.filter((p) => !cutoffSet(p)).map((p) => p.name),
    monitored: { titles: withFile.filter((t) => t.monitored !== false).length, of: withFile.length },
    rssIndexers: indexers.filter((i) => i.enableRss === true).length,
    rssMinutes: isRecord(config) && typeof config.rssSyncInterval === 'number' ? config.rssSyncInterval : 0,
  };
}

// Whether an app keeps upgrading, by what it said.
export const upgradingOn = (a: AppUpgrading): boolean =>
  !a.error && !a.upgradesOff.length && !a.noCutoff.length && (a.monitored.of === 0 || a.monitored.titles / a.monitored.of >= MONITORED_ENOUGH) && a.rssIndexers > 0 && a.rssMinutes > 0;

// Each connected app read now, kept in the store and sent to the group with the catalog (resolver.ts).
export async function checkUpgrading(store: Store, now = new Date()): Promise<Upgrading> {
  const arr = store.get('arr');
  const apps = await Promise.all(
    (['radarr', 'sonarr'] as const).flatMap((which) => {
      const server = arr[which];
      return server ? [readUpgrading(which, server).catch((err: Error): AppUpgrading => ({ which, error: err.message.slice(0, 200), upgradesOff: [], noCutoff: [], monitored: { titles: 0, of: 0 }, rssIndexers: 0, rssMinutes: 0 }))] : [];
    }),
  );
  const upgrading = { at: now.toISOString(), apps };
  store.put({ upgrading });
  return upgrading;
}

// Each sync: read again once a day, or when the apps connected changed since.
export async function upgradingTick(store: Store, now = Date.now()): Promise<void> {
  const last = store.get('upgrading');
  const connected = (['radarr', 'sonarr'] as const).filter((w) => store.get('arr')[w]).join();
  if (last && now - Date.parse(last.at) < RECHECK_UPGRADING_MS && last.apps.map((a) => a.which).join() === connected) return;
  await checkUpgrading(store, new Date(now)).catch(() => undefined);
}

// A member's upgrading as their MediaPeer sent it with its catalog; each part that is not the right shape is left out,
// and names are cut short. undefined: none sent (a MediaPeer from before 0.5.0-beta.18).
export function parseUpgrading(raw: unknown): Upgrading | undefined {
  if (!isRecord(raw) || typeof raw.at !== 'string' || !Array.isArray(raw.apps)) return undefined;
  const names = (v: unknown) => (Array.isArray(v) ? v.filter((n): n is string => typeof n === 'string').slice(0, 20).map((n) => n.slice(0, 80)) : []);
  const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.min(Math.floor(v), 1e7) : 0);
  const apps = raw.apps.flatMap((a): AppUpgrading[] => {
    if (!isRecord(a) || (a.which !== 'radarr' && a.which !== 'sonarr')) return [];
    const m = isRecord(a.monitored) ? a.monitored : {};
    return [{ which: a.which, ...(typeof a.error === 'string' && { error: a.error.slice(0, 200) }), upgradesOff: names(a.upgradesOff), noCutoff: names(a.noCutoff), monitored: { titles: count(m.titles), of: count(m.of) }, rssIndexers: count(a.rssIndexers), rssMinutes: count(a.rssMinutes) }];
  });
  return { at: raw.at.slice(0, 40), apps: apps.slice(0, 2) };
}
