import { isRecord } from './domain.ts';
import { BadRequest } from './http.ts';
import type { Handler, Reply } from './http.ts';
import type { JobKind, Report } from './jobs.ts';
import type { Store } from './store.ts';
import { applyTrash, checkTrash, removeAllTrash, undoTrash } from './trashRun.ts';
import { NO_TRASH } from './trashMatch.ts';

type LongWork = <T>(prefer: string | undefined, kind: JobKind, work: (report: Report) => Promise<T>, answer: (value: T) => unknown) => Promise<Reply>;

// The quality bar on the page (docs/reference.md, "Quality bar"): Share anyway, and Hide again, on a title of yours the
// bar hides. It changes what your friends' MediaPeers read at their next sync; nothing on your server changes.
// The TRaSH minimum (docs/reference.md, "The TRaSH minimum"): Check again, Fix it, Keep or
// Block on a score the member set, Undo of one profile, and Remove everything MediaPeer added. The work with Radarr
// and Sonarr runs as the trash job.
export function qualityRoutes(store: Store, longWork: LongWork): Record<string, Handler> {
  const trash = () => store.get('trash') ?? NO_TRASH;
  return {
    // Check now: the profiles, and the files the block would replace.
    'POST /api/trash/check': async ({ prefer }) => longWork(prefer, 'trash', (report) => checkTrash(store, report, { files: true }), (check) => check),
    // Fix it: the press is the consent.
    'POST /api/trash/apply': async ({ prefer }) => longWork(prefer, 'trash', (report) => applyTrash(store, report), (check) => check),
    'POST /api/trash/remove-all': async ({ prefer }) => longWork(prefer, 'trash', (report) => removeAllTrash(store, report), () => ({ ok: true })),
    'POST /api/trash/undo': async ({ body, prefer }) => {
      const { which, id } = isRecord(body) ? body : {};
      if ((which !== 'radarr' && which !== 'sonarr') || !Number.isSafeInteger(id)) throw new BadRequest('Send {"which": "radarr", "id": 4}: the profile to put back.');
      return longWork(prefer, 'trash', (report) => undoTrash(store, which, id as number, report), (check) => check);
    },
    // Keep or Block on a score the member set; the check runs again.
    'POST /api/trash/own': async ({ body }) => {
      const { key, block } = isRecord(body) ? body : {};
      const own = trash().check?.own.find((o) => o.key === key);
      if (!own || typeof block !== 'boolean') throw new BadRequest('Send {"key": <a score you set, from quality.trash.own>, "block": true}.');
      const chosen = [...trash().block.filter((k) => k !== key), ...(block ? [own.key] : [])];
      store.put({ trash: { ...trash(), block: chosen } });
      await checkTrash(store);
      return { status: 200, json: { key, block } };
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
