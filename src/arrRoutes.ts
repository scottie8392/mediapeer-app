import { ARR_NAME } from './arr.ts';
import type { Which } from './arr.ts';
import { arrCandidates, checkArr, findArr } from './arrSetup.ts';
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
      const settings = store.get('arr');
      const saveRootOnArr = (body.saveRootOnArr as string | undefined) ?? settings.saveRootOnArr;
      const checked = await checkArr(w, body.url, body.key.trim(), saveRootOnArr ?? config.folders.roots().saves?.root);
      if (!checked.ok) return { status: 400, json: checked };
      const next = { ...store.get('arr'), [w]: checked.server, ...(saveRootOnArr !== undefined && { saveRootOnArr }) };
      store.put({ arr: next });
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
