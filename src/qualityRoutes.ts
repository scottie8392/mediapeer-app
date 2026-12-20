import { isRecord } from './domain.ts';
import { BadRequest } from './http.ts';
import type { Handler, Reply } from './http.ts';
import type { Job, JobKind, Report } from './jobs.ts';
import type { Store } from './store.ts';
import { applyTrash, checkTrash, chooseOwn, moveTrash, removeAllTrash, searchAgain, trashWrites, undoTrash } from './trashRun.ts';
import type { Which } from './arr.ts';
import { parseShown, parseTrash } from './trashMatch.ts';

type LongWork = <T>(prefer: string | undefined, kind: JobKind, work: (report: Report) => Promise<T>, answer: (value: T) => unknown, as?: string, writes?: Job['writes']) => Promise<Reply>;

// The quality bar on the page (docs/reference.md, "Quality bar"): Share anyway, and Hide again, on a title of yours the
// bar hides. It changes what your friends' MediaPeers read at their next sync; nothing on your server changes.
// The TRaSH minimum (docs/reference.md, "The TRaSH minimum"): Check again, Fix it, Keep or
// Block on a score the member set, Undo of one profile, and Undo everything. The work with Radarr and Sonarr runs as
// the trash job, each press a job of its own (as), one after another in the order pressed.
export function qualityRoutes(store: Store, longWork: LongWork): Record<string, Handler> {
  const trash = () => parseTrash(store.get('trash'), (w) => store.get('arr')[w]?.url);
  return {
    // Check now: the profiles, and the files the block would replace.
    'POST /api/trash/check': async ({ prefer }) => longWork(prefer, 'trash', (report) => checkTrash(store, report, { files: true }), (check) => check, 'check'),
    // Fix it: the press is the consent, to exactly what the screen showed, which it carries (shownOf).
    'POST /api/trash/apply': async ({ body, prefer }) => {
      const shown = parseShown(isRecord(body) ? body.shown : undefined);
      if (!shown) throw new BadRequest('Send {"shown": {"changes": [{"key", "was", "score"}], "missing": {"sonarr": ["LQ"]}}}: the changes the Quality check showed, from quality.trash.check.');
      const writes = (['radarr', 'sonarr'] as Which[]).filter((w) => shown.changes.some((c) => c.key.startsWith(`${w}:`)) || shown.missing[w]?.length);
      return longWork(prefer, 'trash', (report) => applyTrash(store, shown, report), (check) => check, 'apply', writes);
    },
    'POST /api/trash/remove-all': async ({ prefer }) => longWork(prefer, 'trash', (report) => removeAllTrash(store, report), () => ({ ok: true }), 'remove-all', trashWrites(store)),
    'POST /api/trash/undo': async ({ body, prefer }) => {
      const { which, id } = isRecord(body) ? body : {};
      if ((which !== 'radarr' && which !== 'sonarr') || !Number.isSafeInteger(id)) throw new BadRequest('Send {"which": "radarr", "id": 4}: the profile to put back.');
      return longWork(prefer, 'trash', (report) => undoTrash(store, which, id as number, report), (check) => check, `undo:${which}:${id}`, [which]);
    },
    // Search again: the app's own search for better copies, when its last one ended without completing.
    'POST /api/trash/search': async ({ body, prefer }) => {
      const which = isRecord(body) ? body.which : undefined;
      if (which !== 'radarr' && which !== 'sonarr') throw new BadRequest('Send {"which": "radarr"}: the app to search again.');
      return longWork(prefer, 'trash', (report) => searchAgain(store, which, report), (check) => check, `search:${which}`);
    },
    // "This is the same Radarr at a new address": MediaPeer's records there move to it, only when they all match.
    'POST /api/trash/move': async ({ body, prefer }) => {
      const which = isRecord(body) ? body.which : undefined;
      if (which !== 'radarr' && which !== 'sonarr') throw new BadRequest('Send {"which": "radarr"}: the app that is the same one at a new address.');
      return longWork(prefer, 'trash', (report) => moveTrash(store, which, report), (check) => check, `move:${which}`);
    },
    // Keep or Block on a score the member set; the check runs again.
    'POST /api/trash/own': async ({ body, prefer }) => {
      const { key, block } = isRecord(body) ? body : {};
      const own = trash().check?.own.find((o) => o.key === key);
      if (!own || typeof block !== 'boolean') throw new BadRequest('Send {"key": <a score you set, from quality.trash.own>, "block": true}.');
      return longWork(prefer, 'trash', (report) => chooseOwn(store, own.key, block, report), () => ({ key, block }), `own:${own.key}:${block}`);
    },
    'POST /api/quality/share': async ({ body }) => {
      const key = isRecord(body) && typeof body.key === 'string' ? body.key : undefined;
      if (!key || !/^(movie|episode):/.test(key) || key.length > 200 || typeof (body as Record<string, unknown>).anyway !== 'boolean') {
        throw new BadRequest('Send {"key": "movie:tmdb:603", "anyway": true}: a title below the quality bar, and whether to share it.');
      }
      const anyway = (body as { anyway: boolean }).anyway;
      const sharedAnyway = [...store.get('sharedAnyway').filter((k) => k !== key), ...(anyway ? [key] : [])];
      const belowBar = store.get('belowBar')?.map(({ sharedAnyway: _, ...b }) => ({ ...b, ...(sharedAnyway.includes(b.key) && { sharedAnyway: true as const }) }));
      store.put({ sharedAnyway, ...(belowBar && { belowBar }) });
      return { status: 200, json: { key, anyway } };
    },
  };
}
