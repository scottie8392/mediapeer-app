import type { Roots } from './folders.ts';
import { fileOf, sameFile, saveFolder } from './keeper.ts';
import { careClient } from './mediaserver.ts';
import type { Friend } from './domain.ts';
import { careOf, countedUsers, readCare, readSignals } from './protector.ts';
import { askingFriends } from './sources.ts';
import type { Store } from './store.ts';
import { heldOf } from './sync.ts';

// The answer to Stream instead (docs/screens.md): the copies now on their way back to streaming, or why none is.
export type ReleaseOutcome = { ok: true; releasing: string[] } | { ok: false; status: 404 | 409 | 503; error: string };

// Stream instead: lets copies in MediaPeer's folder go back to streaming, by the round 3 removal path. Each must be
// a copy there (not one Radarr or Sonarr manages), nobody counted may heart it, its file must be the one MediaPeer
// wrote, and a friend's MediaPeer must say now that it has the title; otherwise nothing changes for it. Each one
// let go is marked removing and no longer kept for good, and its release is kept, so watching does not copy it back
// (applyReleases). The next quick run removes it. Run it in the lane.
export async function releaseCopies(store: Store, { pointers, saves }: Roots, keys: string[]): Promise<ReleaseOutcome> {
  const setup = store.get('setup');
  const friends = store.get('friends');
  const base = saves && saveFolder(saves.root);
  if (!pointers || !saves || !base || setup.state !== 'linked' || !setup.apiKey || friends.length === 0) {
    return { ok: false, status: 409, error: 'MediaPeer needs its save folder, a linked server and a paired friend to remove a copy.' };
  }
  const named = (f: Friend) => f.name.charAt(0).toUpperCase() + f.name.slice(1);
  const records = keys.flatMap((key) => store.saves.get(key) ?? []).filter((r) => r.status.state === 'saved' || r.status.state === 'handed-over');
  if (records.length === 0) return { ok: false, status: 404, error: "No copy of that title is in MediaPeer's folder." };
  const refused: ReleaseOutcome[] = [];
  const refuse = (status: 409 | 503, error: string) => void refused.push({ ok: false, status, error });
  const client = careClient({ kind: setup.kind, url: setup.url, token: setup.apiKey });
  const read = await readCare(client, await countedUsers(client, store.get('protectSettings'), setup.serviceUser.id));
  const care = careOf(records.flatMap((r) => heldOf(pointers, saves, r)), await readSignals(client, read, new Date()));
  const candidates = records.flatMap((r) => {
    const s = r.status;
    const facts = s.state === 'saved' ? fileOf(base, r.relPath) : undefined;
    const mtimeMs = s.state === 'saved' ? (s.mtimeMs ?? (facts?.state === 'file' && facts.size === s.bytes ? facts.mtimeMs : undefined)) : undefined;
    if (s.state === 'handed-over') refuse(409, `${s.arr} manages this one.`);
    else if (s.state !== 'saved') return [];
    else if (care.get(r.itemKey)?.hearted) refuse(409, 'Un-heart it to let it go.');
    else if (mtimeMs === undefined || !sameFile(facts!, s.bytes, mtimeMs)) refuse(409, 'Its file was changed outside MediaPeer, so the copy stays.');
    else return [{ record: r, saved: s, mtimeMs }];
    return [];
  });
  const silent: Friend[] = [];
  const says = await askingFriends(store, friends, (f) => !silent.includes(f), (f) => void silent.push(f))(candidates.map((c) => c.record.itemKey));
  const releasedAt = new Date().toISOString();
  const releasing: string[] = [];
  for (const { record, saved, mtimeMs } of candidates) {
    const said = says(record.itemKey);
    if (said === undefined) {
      refuse(503, `${silent.map(named).join(' and ')}'s MediaPeer did not answer, so the copy stays for now.`);
      continue;
    }
    if (said === false) {
      refuse(409, friends.length === 1 ? `${named(friends[0]!)} no longer has it, so the copy stays.` : 'None of your friends has it now, so the copy stays.');
      continue;
    }
    store.releases.put({ itemKey: record.itemKey, releasedAt, position: care.get(record.itemKey)?.position ?? 0 });
    const { keptBecause: _kept, ...rest } = record;
    store.saves.put({ ...rest, by: 'protected', status: { state: 'removing', bytes: saved.bytes, savedAt: saved.savedAt, mtimeMs, why: 'stream-instead' } });
    releasing.push(record.itemKey);
  }
  return releasing.length > 0 ? { ok: true, releasing } : refused[0]!;
}
