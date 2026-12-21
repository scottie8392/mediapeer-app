import type { Roots } from './folders.ts';
import { careClient } from './mediaserver.ts';
import type { Store } from './store.ts';

// Never under a player (docs/screens.md): while any player on the media server plays a title MediaPeer holds (its
// pointer, or its saved copy), nothing about that title's items changes. No copy lands beside it, no item is swapped
// for another, moved or removed; all of it waits until the player stops. Measured 2026-12-21 on Emby 4.10 and
// Jellyfin 12.4 (test/servers/playing-probe.ts): an item that goes while it plays answers the player's end of play with
// 500 and its next look with 404 ("no longer available"), and Jellyfin records nothing more of a play once a second
// item of the same title appears beside it. So the end of play is recorded on the item played, and goes with it.
export type Playing = (itemKey: string) => boolean;

// Read once before the changes it guards. When the server can't say, every title counts as played: nothing changes now,
// and the next round tries again.
export async function playingNow(store: Store, { pointers, saves }: Roots): Promise<Playing> {
  const setup = store.get('setup');
  if (setup.state !== 'linked' || !setup.apiKey) return () => false;
  let paths: Set<string>;
  try {
    paths = await careClient({ kind: setup.kind, url: setup.url, token: setup.apiKey }).playing();
  } catch (err) {
    console.error(`MediaPeer: what is playing could not be read, so nothing is swapped now: ${(err as Error).message}`);
    return () => true;
  }
  if (paths.size === 0) return () => false;
  const at = (root: string, relPath: string) => `${root.replace(/\/+$/, '')}/${relPath}`;
  const keys = new Set<string>();
  if (pointers) for (const p of store.pointers()) if (paths.has(at(pointers.rootOnServer, p.relPath))) keys.add(p.itemKey);
  if (saves) for (const r of store.saves.all()) if (paths.has(at(saves.rootOnServer, r.relPath))) keys.add(r.itemKey);
  return (itemKey) => keys.has(itemKey);
}
