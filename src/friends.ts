import { hasCopy } from './asks.ts';
import type { FriendId, SyncResult } from './domain.ts';
import type { Loop } from './http.ts';
import type { Report } from './jobs.ts';
import type { Store } from './store.ts';
import { shownPointers } from './view.ts';

// Removing a friend (docs/several-friends.md, "Removing a friend").

// What removing the friend takes away, for its confirm. leaving: the titles only this friend gives, which leave your
// libraries with their hearts and watch progress; asking: those of them hearted or watched with no copy, which Home
// then asks "Get it back?" about. staying: the friend's titles another friend also has. copies: your saved copies,
// which all stay.
export type Removal = { id: FriendId; name: string; leaving: number; staying: number; copies: number; asking: number };

export function removalOf(store: Store, id: FriendId): Removal | undefined {
  const friend = store.get('friends').find((f) => f.id === id);
  if (!friend) return undefined;
  const theirs = shownPointers(store.get('dryRun'), store.get('writeMode')).filter((p) => p.sources.some((s) => s.friend === id));
  const leaving = new Set(theirs.filter((p) => p.sources.length === 1).map((p) => p.itemKey));
  const copied = new Set(store.saves.all().filter(hasCopy).map((r) => r.itemKey));
  const asking = store.get('protectedTitles').filter((t) => leaving.has(t.itemKey) && !copied.has(t.itemKey)).length;
  return { id, name: friend.name, leaving: leaving.size, staying: theirs.length - leaving.size, copies: copied.size, asking };
}

// In the sync's lane, so never beside a sync: the friend and their catalog go, then a sync takes their titles out.
// From then on their MediaPeer's calls answer 401.
export async function removeFriend(store: Store, loop: Pick<Loop, 'serial' | 'syncNow'>, id: FriendId, report: Report): Promise<SyncResult> {
  await loop.serial(async () => {
    store.put({ friends: store.get('friends').filter((f) => f.id !== id) });
    store.putFriendCatalog(id, undefined);
  });
  return loop.syncNow(report);
}
