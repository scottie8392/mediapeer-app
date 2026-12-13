// Posters of the friend's titles (GET api/poster/<key>, through the friend's MediaPeer). They load here, not by the
// <img> itself, so that:
// - at most LIMIT load at once, the tiles on screen only, and a tile scrolled past before its turn is dropped;
// - a redraw of the page never cancels one: a loaded poster is in the browser's cache (it is sent with max-age), and
//   its <img> is drawn only then;
// - one that failed is tried again later, instead of leaving the tile blank for the rest of the visit.
// 404: the title has no poster, and the tile shows its name; asked again after NONE_MS, in case the friend's library
// changed. Anything else (the friend's MediaPeer busy, slow or offline): tried again after RETRY_MS, and at once when
// the friend comes back online.
export const LIMIT = 4;
export const RETRY_MS = [15_000, 60_000, 240_000, 900_000];
export const NONE_MS = 30 * 60_000;

export const posterUrl = (key) => `api/poster/${encodeURIComponent(key).replace(/%3A/gi, ':')}`;

// The answer's status, once its body is in; 0 when MediaPeer did not answer.
async function fetchPoster(key) {
  try {
    const res = await fetch(posterUrl(key));
    await res.arrayBuffer();
    return res.status;
  } catch {
    return 0;
  }
}

// onChange(key): a poster loaded (draw it) or turned out to be missing (leave the name). later: setTimeout.
/** @param {{ load?: (key: string) => Promise<number>, now?: () => number, later?: (fn: () => void, ms: number) => unknown, onChange?: (key: string) => void }} [options] */
export function posterLoader({ load = fetchPoster, now = () => Date.now(), later = (fn, ms) => setTimeout(fn, ms), onChange = () => {} } = {}) {
  // key → { state: 'ok' | 'none' | 'failed' | 'loading', tries, at }. A key not in it is not asked for yet.
  const known = new Map();
  const queue = [];
  const wanted = new Set();
  let active = 0;

  const due = (key) => {
    const k = known.get(key);
    if (!k) return true;
    if (k.state === 'none') return now() - k.at >= NONE_MS;
    if (k.state === 'failed') return now() >= k.at;
    return false;
  };

  function pump() {
    while (active < LIMIT && queue.length) {
      const key = queue.shift();
      if (!wanted.has(key) || !due(key)) continue;
      const tries = known.get(key)?.tries ?? 0;
      known.set(key, { state: 'loading', tries });
      active++;
      load(key).then((status) => {
        active--;
        if (status === 404) known.set(key, { state: 'none', tries: 0, at: now() });
        else if (status >= 200 && status < 300) known.set(key, { state: 'ok', tries: 0 });
        else fail(key, tries);
        if (known.get(key).state !== 'failed') onChange(key);
        pump();
      });
    }
  }

  function fail(key, tries) {
    const wait = RETRY_MS[Math.min(tries, RETRY_MS.length - 1)];
    known.set(key, { state: 'failed', tries: tries + 1, at: now() + wait });
    later(() => ask(key), wait);
  }

  function ask(key) {
    if (!wanted.has(key) || !due(key) || queue.includes(key)) return;
    queue.push(key);
    pump();
  }

  return {
    // What to draw: 'ok' (the <img>), 'none' (the name only), or 'pending' (the name until it loads).
    status(key) {
      const state = known.get(key)?.state;
      return state === 'ok' || state === 'none' ? state : 'pending';
    },
    // The tile is on screen, or near it.
    want(key) {
      wanted.add(key);
      ask(key);
    },
    // The tile left the screen: if it has not started, it waits until it is back.
    unwant(key) {
      wanted.delete(key);
    },
    // The <img> of a loaded poster failed after all, such as when it fell out of the browser's cache.
    failed(key) {
      if (known.get(key)?.state === 'ok') fail(key, 0);
    },
    // The friend came back online: the failed ones go again now.
    retryNow() {
      for (const [key, k] of known) {
        if (k.state === 'failed') {
          known.set(key, { ...k, at: 0 });
          ask(key);
        }
      }
    },
    // For tests: how many load now, and how many wait.
    busy: () => ({ active, queued: queue.length }),
  };
}
