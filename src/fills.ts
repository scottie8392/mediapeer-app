import { getBackFrom, serverFor } from './arr.ts';
import type { ArrConfig } from './arr.ts';
import { FILL_DAYS } from './domain.ts';
import type { Fill, FillOutcome } from './domain.ts';
import { episodeSources, otherEpisodes, streamsFrom } from './episodes.ts';
import type { Store } from './store.ts';
import { episodesOf, keptRows, removedRows } from './view.ts';

// Fill with Sonarr (docs/screens.md): an episode of a show on Kept safe that no server has (missing in
// episodes.ts) is asked of Sonarr, by the same path as a yes to "Get it back?" (getBackFrom: the series added or
// found, the episode monitored, an EpisodeSearch).

// A missing episode, and whether someone hearts or is watching its show (cared): only those are asked for by itself.
export type Missing = { itemKey: string; showKey: string; season: number; episode: number; cared: boolean };

// Each kept show's missing episodes now, worked out from the store the way GET /api/view does for Kept safe.
export function missingEpisodes(store: Store): Missing[] {
  const sources = episodeSources(store.get('dryRun'), store.get('writeMode'), store.get('ownCatalog'));
  const kept = episodesOf(keptRows(store.get('protectedTitles'), store.saves.all(), []));
  const removed = episodesOf(removedRows(store.removed.all(), kept, streamsFrom(sources)));
  const cared = new Set(kept.flatMap((e) => (e.reasons.length > 0 ? [e.showKey] : [])));
  return Object.entries(otherEpisodes(kept, sources, removed)).flatMap(([showKey, episodes]) =>
    episodes.flatMap((e) => (e.state === 'missing' ? [{ itemKey: e.itemKey, showKey, season: e.season, episode: e.episode, cared: cared.has(showKey) }] : [])),
  );
}

export type FillReply = { ok: true; fill: Fill } | { ok: false; status: 409; error: string };

// Fill with Sonarr on one episode row. Refused, with nothing asked, when the episode is not missing now or Sonarr is not
// set up. What Sonarr says, yes or no, is kept on the row. Run it in the lane.
export async function fillGap(store: Store, arr: ArrConfig | undefined, itemKey: string): Promise<FillReply> {
  if (!missingEpisodes(store).some((m) => m.itemKey === itemKey)) return { ok: false, status: 409, error: 'That episode is not missing now: a server has it, or its show is not on Kept safe.' };
  if (!arr || !serverFor(arr, itemKey)) return { ok: false, status: 409, error: 'Set up Sonarr in Settings first.' };
  return { ok: true, fill: await ask(store, arr, itemKey) };
}

async function ask(store: Store, arr: ArrConfig, itemKey: string): Promise<Fill> {
  const askedAt = new Date().toISOString();
  const answer = await getBackFrom(arr)(itemKey);
  const fill: Fill = answer.ok ? { itemKey, askedAt, state: 'asked', note: answer.note } : { itemKey, askedAt, state: 'failed', error: answer.error };
  store.fills.put(fill);
  return fill;
}

// At most this many episodes are asked for by one sync, so a show with a long gap reaches Sonarr a little at a time.
export const FILLS_PER_SYNC = 20;

// After a full sync: a fill whose episode is no longer missing goes (Sonarr or a friend brought it), and so does one
// older than FILL_DAYS, so it may be asked again. With fillGaps on and Sonarr set up, the missing episodes of the shows
// someone hearts or watches that were not asked lately are asked, up to FILLS_PER_SYNC.
export async function fillStep(store: Store, arr: ArrConfig | undefined, now = Date.now()): Promise<FillOutcome | undefined> {
  const missing = missingEpisodes(store);
  const still = new Set(missing.map((m) => m.itemKey));
  for (const f of store.fills.all()) if (!still.has(f.itemKey) || now - Date.parse(f.askedAt) > FILL_DAYS * 86_400_000) store.fills.drop(f.itemKey);
  if (!store.get('saveSettings').fillGaps || !arr) return undefined;
  const due = missing.filter((m) => m.cared && serverFor(arr, m.itemKey) && !store.fills.get(m.itemKey)).slice(0, FILLS_PER_SYNC);
  if (due.length === 0) return undefined;
  const outcome: FillOutcome = { asked: 0, failed: 0 };
  for (const m of due) {
    if ((await ask(store, arr, m.itemKey)).state === 'asked') outcome.asked++;
    else outcome.failed++;
  }
  return outcome;
}
