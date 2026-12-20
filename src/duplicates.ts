import type { Catalog, FriendId, Item } from './domain.ts';
import { itemKeys, showKeys } from './plan.ts';
import { compareCopies } from './quality.ts';

// The duplicates report on Settings (Drive space): the titles your group holds two or more copies of, and the space
// keeping one copy of each would free. It only reads: nothing is deleted. Copies match the way the plan matches
// titles (plan.ts, itemKeys): two items are one when any of their keys is the same, such as a movie known by TMDb on
// one server and by IMDb on another. The space is split evenly: an item k people hold has k - 1 copies too many, and
// each one's share of them is (k - 1) / k of their own copy, so everyone's shares add up to the group's.

// Who holds a copy: you, or a friend.
export type Holder = 'you' | FriendId;

// A movie, or a show with the number of its episodes held twice or more. key: one of its keys, a movie's or its
// show's. holders: you first, then friends in the order they were connected. extraBytes: the copies past one;
// yoursBytes: your share of them. sized: every copy's size is known; when not, both are at least this much.
// best: who holds the best copy (quality.ts, compareCopies), the one the group plays and saves; a tie goes to the
// earlier holder.
export type DuplicateTitle = { key: string; title: string; episodes?: number; holders: Holder[]; extraBytes: number; yoursBytes: number; sized: boolean; best: Holder };

// unsized: how many titles have a copy of unknown size. biggest: the titles with the most extra space, at most top of
// them. friends: the friends compared, to name the holders.
export type DuplicatesReport = { titles: number; extraBytes: number; yoursBytes: number; unsized: number; biggest: DuplicateTitle[]; friends: { id: FriendId; name: string }[] };

type Copy = { holder: Holder; item: Item; keys: string[] };
type Title = { key: string; named: Copy; best: Copy; episodes: Set<string> | undefined; holders: Set<Holder>; extra: number; yours: number; sized: boolean };

// own: your catalog, undefined before your server was read. friends: each friend's latest catalog, in the order they
// were connected; a friend whose catalog was never read is left out.
export function duplicates(own: Catalog | undefined, friends: { id: FriendId; name: string; catalog: Catalog }[], top = 20): DuplicatesReport {
  const catalogs: { holder: Holder; catalog: Catalog }[] = [...(own ? [{ holder: 'you' as const, catalog: own }] : []), ...friends.map((f) => ({ holder: f.id, catalog: f.catalog }))];
  const rank = new Map(catalogs.map((c, i) => [c.holder, i]));
  const copies = catalogs.flatMap(({ holder, catalog }) =>
    [...catalog.movies, ...catalog.episodes].flatMap((item): Copy[] => {
      const keys = itemKeys(item);
      return keys.length > 0 ? [{ holder, item, keys }] : [];
    }),
  );
  const sameItem = keySets();
  const sameShow = keySets();
  for (const { item, keys } of copies) {
    sameItem.join(keys);
    if (item.kind === 'episode') sameShow.join(showKeys(item.series));
  }

  const titles = new Map<string, Title>();
  for (const group of groupBy(copies, (c) => sameItem.find(c.keys[0]!)).values()) {
    const held = groupBy(group, (c) => c.holder);
    if (held.size < 2) continue;
    const share = (held.size - 1) / held.size;
    const first = group[0]!;
    const key = first.item.kind === 'movie' ? sameItem.find(first.keys[0]!) : sameShow.find(showKeys(first.item.series)[0]!);
    const title = titles.get(key) ?? { key, named: first, best: first, episodes: first.item.kind === 'episode' ? new Set<string>() : undefined, holders: new Set<Holder>(), extra: 0, yours: 0, sized: true };
    titles.set(key, title);
    for (const [holder, theirs] of held) {
      title.holders.add(holder);
      if (rank.get(holder)! < rank.get(title.named.holder)!) title.named = theirs[0]!;
      const better = compareCopies(theirs[0]!.item, title.best.item);
      if (better < 0 || (better === 0 && rank.get(holder)! < rank.get(title.best.holder)!)) title.best = theirs[0]!;
      const bytes = copyBytes(theirs);
      if (bytes === undefined) title.sized = false;
      else {
        title.extra += bytes * share;
        if (holder === 'you') title.yours += bytes * share;
      }
    }
    for (const { item } of group) if (item.kind === 'episode') for (let n = item.episode; n <= (item.episodeEnd ?? item.episode); n++) title.episodes?.add(`${item.season}:${n}`);
  }

  const all = [...titles.values()].map((t): DuplicateTitle => ({
    key: t.key,
    title: nameOf(t.named.item),
    ...(t.episodes && { episodes: t.episodes.size }),
    holders: [...t.holders].sort((a, b) => rank.get(a)! - rank.get(b)!),
    extraBytes: Math.round(t.extra),
    yoursBytes: Math.round(t.yours),
    sized: t.sized,
    best: t.best.holder,
  }));
  return {
    titles: all.length,
    extraBytes: sum(all.map((t) => t.extraBytes)),
    yoursBytes: sum(all.map((t) => t.yoursBytes)),
    unsized: all.filter((t) => !t.sized).length,
    biggest: all.sort((a, b) => b.extraBytes - a.extraBytes || a.title.localeCompare(b.title)).slice(0, top),
    friends: friends.map(({ id, name }) => ({ id, name })),
  };
}

// One holder's copy of an item: every file of theirs that is it, such as two parts of one movie, or undefined when
// any of their sizes is unknown.
function copyBytes(copies: Copy[]): number | undefined {
  const files = new Map(copies.map((c) => [c.item.itemId, c.item.sizeBytes]));
  return [...files.values()].reduce<number | undefined>((total, size) => (total === undefined || size === undefined ? undefined : total + size), 0);
}

// "Heat (1995)"; an episode by its show, "Monk (2002)".
function nameOf(item: Item): string {
  const { title, year } = item.kind === 'movie' ? item : item.series;
  return year ? `${title} (${year})` : title;
}

// Keys that name one thing: join puts keys in one set, and find names a key's set by one of its keys.
function keySets() {
  const parent = new Map<string, string>();
  const find = (key: string): string => {
    let root = key;
    for (let up = parent.get(root); up !== undefined; up = parent.get(root)) root = up;
    for (let at = key; at !== root; ) {
      const next = parent.get(at)!;
      parent.set(at, root);
      at = next;
    }
    return root;
  };
  const join = (keys: string[]) => {
    const [first, ...rest] = keys.map(find);
    for (const root of rest) if (root !== first) parent.set(root, first!);
  };
  return { find, join };
}

function groupBy<T, K>(values: T[], keyOf: (value: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>();
  for (const value of values) {
    const key = keyOf(value);
    const group = groups.get(key);
    if (group) group.push(value);
    else groups.set(key, [value]);
  }
  return groups;
}

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
