import type { Carry, Catalog, UserData } from './domain.ts';
import type { UserDataClient } from './mediaserver.ts';
import { itemKeys } from './plan.ts';
import type { Store } from './store.ts';

// A carry whose title never shows up as another item (a hand-over that did not land) is let go after this.
export const CARRY_DAYS = 7;

const hasPlay = (d: UserData) => d.played || d.playCount > 0 || d.positionTicks > 0 || d.lastPlayed !== undefined;

// What to write onto the item that holds the title now: the heart, and the play state when the old item had one.
// Nothing when the new item was played more recently, or already has it all. A plain carry only adds: a heart, a
// played mark, a later position; it never takes a heart away or lowers what the item has. exact (see Carry), for
// MediaPeer's own pointer only, never your file: the heart as the old item had it, on or off, even when the new item
// was played more recently; with no play on the old item, no resume position either.
export function carried(from: UserData, to: UserData, exact = false): UserData | undefined {
  const newer = to.lastPlayed !== undefined && (from.lastPlayed === undefined || Date.parse(to.lastPlayed) > Date.parse(from.lastPlayed));
  if (newer && !exact) return undefined;
  const next: UserData = { ...to, favorite: exact ? from.favorite : to.favorite || from.favorite };
  if (!newer && hasPlay(from) && exact) {
    Object.assign(next, { played: from.played, playCount: Math.max(from.playCount, to.playCount), positionTicks: from.positionTicks, lastPlayed: from.lastPlayed });
  } else if (!newer && hasPlay(from)) {
    Object.assign(next, { played: to.played || from.played, playCount: Math.max(from.playCount, to.playCount), positionTicks: Math.max(from.positionTicks, to.positionTicks), lastPlayed: from.lastPlayed ?? to.lastPlayed });
  } else if (!newer && exact) {
    next.positionTicks = 0;
  }
  const fields: (keyof UserData)[] = ['favorite', 'played', 'playCount', 'positionTicks', 'lastPlayed'];
  return fields.every((k) => next[k] === to[k]) ? undefined : next;
}

// Every user's data on each item about to go, kept for the users who have any; exact (a copy going back to
// streaming): for every user.
export async function takeCarries(client: UserDataClient, going: { itemKey: string; itemId: string }[], now: Date, exact = false): Promise<Carry[]> {
  if (going.length === 0) return [];
  const userIds = await client.userIds();
  const carries: Carry[] = [];
  for (const { itemKey, itemId } of going) {
    const users: Carry['users'] = [];
    for (const userId of userIds) {
      const data = await client.userData(userId, itemId);
      if (data && (exact || data.favorite || hasPlay(data))) users.push({ userId, data });
    }
    if (users.length > 0) carries.push({ itemKey, fromItemId: itemId, users, takenAt: now.toISOString(), ...(exact && { exact: true as const }) });
  }
  return carries;
}

// Writes each kept carry onto every item that holds its title, other than the item it came from: the own catalog's,
// and pointers (a copy going back to streaming hands its data to its pointer). An exact carry is exact on pointers
// only: onto your own files it is a plain one, which never takes a heart or progress away. A carry waits while no such item
// exists yet (the server has not scanned it in), and is let go after CARRY_DAYS.
export async function applyCarries(store: Store, clientFor: (targets: string[]) => UserDataClient, own: Catalog, now: Date, pointers: { itemKey: string; itemId: string }[] = []): Promise<{ carried: number; waiting: number }> {
  const holders = new Map<string, string[]>();
  const hold = (key: string, itemId: string) => holders.set(key, [...(holders.get(key) ?? []), itemId]);
  for (const item of [...own.movies, ...own.episodes]) for (const key of itemKeys(item)) hold(key, item.itemId);
  for (const { itemKey, itemId } of pointers) hold(itemKey, itemId);
  const pointerIds = new Set(pointers.map((p) => p.itemId));
  let done = 0;
  let waiting = 0;
  for (const carry of store.carries.all()) {
    const targets = (holders.get(carry.itemKey) ?? []).filter((id) => id !== carry.fromItemId);
    if (targets.length === 0) {
      if (now.getTime() - Date.parse(carry.takenAt) > CARRY_DAYS * 86_400_000) store.carries.drop(carry.itemKey);
      else waiting++;
      continue;
    }
    const client = clientFor(targets);
    for (const target of targets) {
      for (const { userId, data } of carry.users) {
        const current = await client.userData(userId, target);
        const next = current && carried(data, current, carry.exact === true && pointerIds.has(target));
        if (current && next) await client.setUserData(userId, target, next, current);
      }
    }
    store.carries.drop(carry.itemKey);
    done++;
  }
  return { carried: done, waiting };
}
