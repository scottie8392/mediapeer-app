import type { DryRun, Friend, FriendId, Source } from './domain.ts';
import type { FriendSays } from './keeper.ts';
import { askFriend } from './peerClient.ts';
import { showKeyOf } from './plan.ts';
import type { Store } from './store.ts';

// Which friends to ask for a title, and in what order (docs/several-friends.md, "Playing, posters and copies fall
// back to the next friend").

// uhd: that friend's copy is 4K (domain.ts, Source), asked for a stream but not for a copy with save4k off.
export type Ask = { friend: Friend; key: string; uhd?: true };

// A friend's answer that sends the call on to the next friend: it no longer knows you (401), no longer has the title
// (404), or failed (5xx). Any other answer is the answer.
export const passOn = (status: number) => status === 401 || status === 404 || status >= 500;

const indexes = new WeakMap<DryRun, Map<string, Source[]>>();

// The plan's sources by each key the page and the server ask by: a pointer's item key, and a show's key, for its
// poster. A show's sources are the friends that have any of its episodes, each with the key it knows the show by.
function indexOf(plan: DryRun): Map<string, Source[]> {
  let index = indexes.get(plan);
  if (index) return index;
  index = new Map();
  for (const p of plan.pointers) {
    index.set(p.itemKey, p.sources);
    if (p.item.kind !== 'episode') continue;
    const show = showKeyOf(p.itemKey);
    const had = index.get(show) ?? [];
    const more = p.sources.filter((s) => !had.some((h) => h.friend === s.friend)).map((s) => ({ friend: s.friend, key: showKeyOf(s.key) }));
    index.set(show, [...had, ...more]);
  }
  indexes.set(plan, index);
  return index;
}

// The friends to ask for a title by its key, each with the key that friend knows it by: the title's sources in the
// plan's order, best copy first (plan.ts), with the friends that did not answer the last sync moved last. A title the plan
// does not know (no sync has planned yet) is asked of every friend by its own key.
export function friendsFor(store: Pick<Store, 'get'>, key: string): Ask[] {
  const friends = store.get('friends');
  const plan = store.get('dryRun');
  const sources: Source[] = (plan && indexOf(plan).get(key)) ?? friends.map((f) => ({ friend: f.id, key }));
  const rank = (s: Source) => friends.findIndex((f) => f.id === s.friend);
  const last = store.get('lastSync');
  const away = (s: Source) => (last?.friends[s.friend]?.ok === false ? 1 : 0);
  const order = new Map(sources.map((s, i) => [s, i]));
  return [...sources]
    .filter((s) => rank(s) >= 0)
    .sort((a, b) => away(a) - away(b) || order.get(a)! - order.get(b)!)
    .map((s) => ({ friend: friends[rank(s)]!, key: s.key, ...(s.uhd && { uhd: true as const }) }));
}

// A title only friends' 4K copies have now (owner, 2026-12-21): with save4k off it streams, and is never saved.
export function uhdOnly(plan: DryRun | undefined, key: string): boolean {
  const sources = plan && indexOf(plan).get(key);
  return sources !== undefined && sources.length > 0 && sources.every((s) => s.uhd);
}

// The key a friend's server knows a title by, as the plan says: the source's key when the friend is one of the
// title's sources, else the title's own key.
export function keyFor(plan: DryRun | undefined, friend: FriendId, key: string): string {
  return (plan && indexOf(plan).get(key)?.find((s) => s.friend === friend)?.key) ?? key;
}

// "Does some friend have it?" (docs/several-friends.md, "Keep safe, per friend"): yes when a friend says now that
// it has the title; no only when every friend answered and none has it; else no answer.
export const anyFriendSays = (friends: Friend[], has: (friend: Friend) => boolean | undefined): boolean | undefined => {
  const answers = friends.map(has);
  return answers.includes(true) ? true : friends.length > 0 && answers.every((a) => a === false) ? false : undefined;
};

// Asks each friend in turn which titles it has now (POST /api/peer/has), each by the key it knows the title by, and
// only about the titles no friend has said yes to yet. A friend that fails is told to failed and not asked again by
// this asker; answered says whether a friend has not failed yet. Each title is asked of each friend once.
export function askingFriends(store: Pick<Store, 'get'>, friends: Friend[], answered: (friend: Friend) => boolean, failed: (friend: Friend, err: unknown) => void): (keys: string[]) => Promise<FriendSays> {
  const said = new Map<string, Map<FriendId, boolean>>();
  const of = (key: string) => said.get(key) ?? said.set(key, new Map()).get(key)!;
  const says: FriendSays = (key) => anyFriendSays(friends, (f) => said.get(key)?.get(f.id));
  return async (keys) => {
    for (const friend of friends) {
      const open = [...new Set(keys)].filter((k) => says(k) !== true && !of(k).has(friend.id));
      if (open.length === 0 || !answered(friend)) continue;
      const plan = store.get('dryRun');
      const theirs = (k: string) => keyFor(plan, friend.id, k);
      try {
        const has = await askFriend(friend, [...new Set(open.map(theirs))]);
        for (const k of open) of(k).set(friend.id, has.has(theirs(k)));
      } catch (err) {
        failed(friend, err);
      }
    }
    return says;
  };
}
