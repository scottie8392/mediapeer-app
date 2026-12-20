import { ARR_NAME } from './arr.ts';
import type { Which } from './arr.ts';
import { posix } from 'node:path';
import { arrCandidates, checkArr, findArr } from './arrSetup.ts';
import { checkTrash } from './trashRun.ts';
import type { Saves } from './arrSetup.ts';
import { isRecord } from './domain.ts';
import { BadRequest } from './http.ts';
import type { Config, Handler } from './http.ts';
import type { Store } from './store.ts';
import { arrState } from './view.ts';

// Radarr and Sonarr set up from the page (docs/reference.md, "Radarr and Sonarr"). Kept in the store; each sync reads them.
export function arrRoutes(store: Store, config: Config): Record<string, Handler> {
  const which = (body: unknown): Which => {
    if (isRecord(body) && (body.which === 'radarr' || body.which === 'sonarr')) return body.which;
    throw new BadRequest('Send "which": "radarr" or "sonarr".');
  };
  // MediaPeer's folder in the media share holds the saves folder; a saves folder named outright is found itself.
  const savesProbe = (): Saves => {
    const saves = config.folders.roots().saves;
    if (!saves) return undefined;
    const share = config.folders.share();
    return share && posix.dirname(saves.root) === share ? { probe: share, under: posix.basename(saves.root) } : { probe: saves.root, under: '' };
  };
  return {
    'POST /api/arr/find': async ({ body }) => {
      const w = which(body);
      const setup = store.get('setup');
      const urls = config.arrFindUrls?.[w] ?? arrCandidates(w, setup.state === 'linked' ? setup.url : undefined);
      return { status: 200, json: { found: await findArr(urls) } };
    },

    'POST /api/arr/connect': async ({ body }) => {
      const w = which(body);
      if (!isRecord(body) || typeof body.url !== 'string' || typeof body.key !== 'string' || body.key.trim() === '') throw new BadRequest('Send which, url and key.');
      if (!URL.canParse(body.url) || !['http:', 'https:'].includes(new URL(body.url).protocol)) throw new BadRequest('The address starts with http:// or https://, such as http://radarr:7878.');
      if (body.saveRootOnArr !== undefined && (typeof body.saveRootOnArr !== 'string' || !body.saveRootOnArr.startsWith('/'))) throw new BadRequest(`saveRootOnArr is a folder as ${ARR_NAME[w]} sees it, such as /data/saved.`);
      // The saves folder as typed on the page, or as MEDIAPEER_SAVE_ROOT_ON_ARR names it; else MediaPeer finds it.
      const given = (body.saveRootOnArr as string | undefined) ?? store.get('arr').saveRootOnArr;
      const saves = given !== undefined ? { given } : savesProbe();
      const checked = await checkArr(w, body.url, body.key.trim(), saves);
      // inShare: the folder looked for is MediaPeer's folder in the media share, for the page's fix.
      if (!checked.ok) return { status: 400, json: 'tried' in checked ? { ...checked, inShare: saves !== undefined && 'probe' in saves && saves.under !== '' } : checked };
      const next = { ...store.get('arr'), [w]: checked.server };
      store.put({ arr: next });
      // The TRaSH minimum is read from the new app's profiles in the background (trashRun.ts).
      void checkTrash(store, undefined, { files: true }).catch(() => undefined);
      return { status: 200, json: { ok: true, arr: arrState(next[w]) } };
    },

    // Copies already handed over stay where they are.
    'POST /api/arr/remove': async ({ body }) => {
      const w = which(body);
      const { [w]: _gone, ...rest } = store.get('arr');
      store.put({ arr: rest });
      return { status: 200, json: { ok: true, arr: arrState(undefined) } };
    },
  };
}
