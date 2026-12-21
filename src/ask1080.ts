import { ask1080p, serverFor } from './arr.ts';
import type { ArrConfig } from './arr.ts';
import { FILL_DAYS } from './domain.ts';
import type { Asked1080, FillOutcome } from './domain.ts';
import { showKeyOf } from './plan.ts';
import { uhdOnly } from './sources.ts';
import type { Store } from './store.ts';

// Watching a title only friends' 4K copies have, with Save 4K copies to my box off (owner, 2026-12-21): it streams in
// 4K, and is never saved. If any friend has it below 4K, the saver saves that copy (saver.ts) and nothing here is
// needed. Else MediaPeer asks the member's own Radarr or Sonarr for it in 1080p (arr.ts, ask1080p), once, and Kept
// safe says "1080p on the way". Until it lands the title streams in 4K; if the friend goes away first it can drop
// (an accepted cost). A heart alone asks for nothing: only a watch does.

// The titles that want a 1080p ask now: watched, with a pointer, only friends' 4K copies, and no copy of ours.
export function wanted1080(store: Store): string[] {
  if (store.get('saveSettings').save4k) return [];
  const plan = store.get('dryRun');
  const pointers = new Set(store.pointers().map((p) => p.itemKey));
  return store
    .get('protectedTitles')
    .filter((t) => t.reasons.includes('watching') && pointers.has(t.itemKey) && uhdOnly(plan, t.itemKey) && !store.saves.get(t.itemKey))
    .map((t) => t.itemKey);
}

// At most this many titles (a movie, or a show's episodes together) are asked for by one sync.
export const ASKS_1080_PER_SYNC = 10;

// Each sync: an ask whose title no longer wants one goes, and so does one older than FILL_DAYS (a failed one after a
// day: Radarr may only have been down), so it may be asked again; then each title that wants one and was not asked
// lately is asked of its app, a show's episodes in one ask.
export async function ask1080Step(store: Store, arr: ArrConfig | undefined, now = Date.now()): Promise<FillOutcome | undefined> {
  const want = wanted1080(store);
  const wanted = new Set(want);
  const had = store.get('asked1080') ?? [];
  const kept = had.filter((a) => wanted.has(a.itemKey) && now - Date.parse(a.askedAt) <= (a.state === 'failed' ? 1 : FILL_DAYS) * 86_400_000);
  if (kept.length !== had.length) store.put({ asked1080: kept });
  if (!arr) return undefined;
  const asked = new Set(kept.map((a) => a.itemKey));
  const groups = new Map<string, string[]>();
  for (const key of want) {
    if (asked.has(key) || !serverFor(arr, key)) continue;
    const group = key.startsWith('episode:') ? showKeyOf(key) : key;
    groups.set(group, [...(groups.get(group) ?? []), key]);
  }
  if (groups.size === 0) return undefined;
  const outcome: FillOutcome = { asked: 0, failed: 0 };
  for (const keys of [...groups.values()].slice(0, ASKS_1080_PER_SYNC)) {
    const askedAt = new Date(now).toISOString();
    const answer = await ask1080p(arr, keys);
    const records: Asked1080[] = keys.map((itemKey) => (answer.ok ? { itemKey, askedAt, state: 'asked', note: answer.note } : { itemKey, askedAt, state: 'failed', error: answer.error }));
    store.put({ asked1080: [...(store.get('asked1080') ?? []), ...records] });
    if (answer.ok) outcome.asked += keys.length;
    else outcome.failed += keys.length;
  }
  return outcome;
}
