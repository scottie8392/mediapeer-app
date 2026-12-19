import type { Ask, Catalog, ProtectedTitle, SaveRecord } from './domain.ts';
import { itemKeys } from './plan.ts';
import type { Store } from './store.ts';

export const ASK_DAYS = 7;

// What a yes does: ask Radarr or Sonarr to download the title. note says what happened, in the user's words.
export type GetBack = (itemKey: string) => Promise<{ ok: true; note: string } | { ok: false; error: string }>;

export type AskChanges = { put: Ask[]; drop: string[] };

const keysOf = (catalog: Catalog) => new Set([...catalog.movies, ...catalog.episodes].flatMap(itemKeys));
export const hasCopy = (r: SaveRecord) => r.status.state === 'saved' || r.status.state === 'handed-over';

// Each title protected at the last sync that the friend no longer has, and that you have no copy of, gets an open
// Ask. An open Ask, or one whose yes failed, closes when the friend has the title again or you have it now, and
// expires ASK_DAYS after it was asked.
// friend is undefined when this sync could not read the friend's catalog: then nothing opens or closes.
// friendHas: whether some friend has the title, by its latest catalog; undefined when no friend's catalog was read
// this sync, so nothing new is asked.
export function reviewAsks(asks: Ask[], lastProtected: ProtectedTitle[], friendHas: ((itemKey: string) => boolean) | undefined, own: Catalog | undefined, saves: SaveRecord[], sizeOf: (itemKey: string) => number | undefined, now: Date): AskChanges {
  const changes: AskChanges = { put: [], drop: [] };
  const byKey = new Map(asks.map((a) => [a.itemKey, a]));
  const ownKeys = own ? keysOf(own) : new Set<string>();
  const copied = new Set(saves.filter(hasCopy).map((r) => r.itemKey));
  const yours = (key: string) => ownKeys.has(key) || copied.has(key);

  for (const ask of asks) {
    if (ask.state !== 'open' && ask.state !== 'failed') continue;
    if (friendHas?.(ask.itemKey) || yours(ask.itemKey)) changes.drop.push(ask.itemKey);
    else if (now.getTime() - Date.parse(ask.askedAt) > ASK_DAYS * 86_400_000) changes.put.push({ ...base(ask), state: 'expired', expiredAt: now.toISOString() });
  }
  if (!friendHas) return changes;
  for (const title of lastProtected) {
    const had = byKey.get(title.itemKey);
    if (friendHas(title.itemKey) || yours(title.itemKey) || had?.state === 'open' || had?.state === 'yes') continue;
    const sizeBytes = sizeOf(title.itemKey);
    changes.put.push({ itemKey: title.itemKey, title: titleOf(title.relPath), reasons: title.reasons, askedAt: now.toISOString(), ...(sizeBytes !== undefined && { sizeBytes }), state: 'open' });
  }
  return changes;
}

export const titleOf = (relPath: string) => relPath.split('/').at(-1)!.replace(/\.[^.]+$/, '');

const base = ({ itemKey, title, reasons, askedAt, sizeBytes }: Ask) => ({ itemKey, title, reasons, askedAt, ...(sizeBytes !== undefined && { sizeBytes }) });

export class AskRefused extends Error {}

// A no is final. A yes is recorded first, then carried out, so a stop in between leaves a yes the next sync finishes.
// A failed yes can be answered again, yes or no.
export async function answerAsk(store: Store, itemKey: string, answer: 'yes' | 'no', getBack: GetBack, now = new Date()): Promise<Ask | undefined> {
  const ask = store.asks.get(itemKey);
  if (!ask) return undefined;
  if (ask.state !== 'open' && ask.state !== 'failed') throw new AskRefused(`This question was already ${ask.state === 'expired' ? 'let go' : 'answered'}.`);
  const answeredAt = now.toISOString();
  if (answer === 'no') {
    const no: Ask = { ...base(ask), state: 'no', answeredAt };
    store.asks.put(no);
    return no;
  }
  store.asks.put({ ...base(ask), state: 'yes', answeredAt });
  return settleYes(store, itemKey, getBack, now);
}

export async function settleYes(store: Store, itemKey: string, getBack: GetBack, now = new Date()): Promise<Ask | undefined> {
  const ask = store.asks.get(itemKey);
  if (ask?.state !== 'yes') return ask;
  let result: Awaited<ReturnType<GetBack>>;
  try {
    result = await getBack(itemKey);
  } catch (err) {
    result = { ok: false, error: (err as Error).message };
  }
  const settled: Ask = result.ok
    ? { ...base(ask), state: 'done', answeredAt: ask.answeredAt, doneAt: now.toISOString(), note: result.note }
    : { ...base(ask), state: 'failed', answeredAt: ask.answeredAt, error: result.error };
  store.asks.put(settled);
  return settled;
}
