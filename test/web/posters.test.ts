import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { LIMIT, NONE_MS, posterLoader, RETRY_MS } from '../../web/posters.js';

// A loader with a clock and timers in the test's hands. answer(key, status) ends that key's load.
function rig() {
  let clock = 0;
  const timers: { at: number; fn: () => void }[] = [];
  const pending = new Map<string, (status: number) => void>();
  const asked: string[] = [];
  const changed: string[] = [];
  const loader = posterLoader({
    load: (key: string) => new Promise<number>((resolve) => (asked.push(key), pending.set(key, resolve))),
    now: () => clock,
    later: (fn: () => void, ms: number) => void timers.push({ at: clock + ms, fn }),
    onChange: (key: string) => void changed.push(key),
  });
  const settle = () => new Promise((r) => setImmediate(r));
  return {
    loader,
    asked,
    changed,
    async answer(key: string, status: number) {
      const resolve = pending.get(key);
      assert.ok(resolve, `${key} is loading`);
      pending.delete(key);
      resolve(status);
      await settle();
    },
    loading: () => [...pending.keys()],
    async pass(ms: number) {
      clock += ms;
      for (const t of timers.splice(0).sort((a, b) => a.at - b.at)) {
        if (t.at <= clock) t.fn();
        else timers.push(t);
      }
      await settle();
    },
  };
}

describe('posters load through one queue, and a failed one is tried again', () => {
  test(`at most ${LIMIT} load at once; the next starts as one ends, and a tile scrolled past before its turn is dropped`, async () => {
    const r = rig();
    const keys = Array.from({ length: 10 }, (_, i) => `movie:tmdb:${i}`);
    for (const key of keys) r.loader.want(key);
    assert.deepEqual(r.loading(), keys.slice(0, LIMIT));
    r.loader.unwant(keys[4]!);
    await r.answer(keys[0]!, 200);
    assert.deepEqual(r.loading(), [...keys.slice(1, 4), keys[5]], 'the one scrolled past waits until it is back');
    assert.equal(r.loader.status(keys[0]!), 'ok');
    assert.deepEqual(r.changed, [keys[0]]);
    r.loader.want(keys[0]!);
    assert.equal(r.asked.filter((k) => k === keys[0]).length, 1, 'a loaded poster is not asked for again');
  });

  test('a poster that failed is pending, not blank, and is asked for again after 15 s, then 1 min', async () => {
    const r = rig();
    const key = 'show:tvdb:78490';
    r.loader.want(key);
    await r.answer(key, 503);
    assert.equal(r.loader.status(key), 'pending', 'the tile shows its name until it loads');
    assert.deepEqual(r.changed, []);
    r.loader.want(key);
    assert.deepEqual(r.loading(), [], 'not again before its time');
    await r.pass(RETRY_MS[0]! - 1);
    assert.deepEqual(r.loading(), []);
    await r.pass(1);
    assert.deepEqual(r.loading(), [key], 'again after 15 s');
    await r.answer(key, 0);
    await r.pass(RETRY_MS[0]!);
    assert.deepEqual(r.loading(), [], 'the second wait is longer');
    await r.pass(RETRY_MS[1]! - RETRY_MS[0]!);
    assert.deepEqual(r.loading(), [key]);
    await r.answer(key, 200);
    assert.equal(r.loader.status(key), 'ok');
    assert.deepEqual(r.changed, [key]);
  });

  test('when the friend comes back, the failed ones go again at once; one off screen waits until it is back', async () => {
    const r = rig();
    for (const key of ['movie:tmdb:1', 'movie:tmdb:2']) {
      r.loader.want(key);
      await r.answer(key, 503);
    }
    r.loader.unwant('movie:tmdb:2');
    r.loader.retryNow();
    assert.deepEqual(r.loading(), ['movie:tmdb:1']);
    r.loader.want('movie:tmdb:2');
    assert.deepEqual(r.loading(), ['movie:tmdb:1', 'movie:tmdb:2']);
  });

  test('404: no poster, the name shows; asked again only after 30 min', async () => {
    const r = rig();
    const key = 'movie:tmdb:949';
    r.loader.want(key);
    await r.answer(key, 404);
    assert.equal(r.loader.status(key), 'none');
    assert.deepEqual(r.changed, [key]);
    await r.pass(RETRY_MS.at(-1)!);
    r.loader.want(key);
    assert.deepEqual(r.loading(), []);
    await r.pass(NONE_MS);
    r.loader.want(key);
    assert.deepEqual(r.loading(), [key]);
  });

  test("a loaded poster's <img> that fails after all is pending again, and tried again later", async () => {
    const r = rig();
    const key = 'movie:tmdb:603';
    r.loader.want(key);
    await r.answer(key, 200);
    r.loader.failed(key);
    assert.equal(r.loader.status(key), 'pending');
    await r.pass(RETRY_MS[0]!);
    assert.deepEqual(r.loading(), [key]);
  });
});

describe('a tile draws its poster by the loader', () => {
  test('loaded: the <img>; missing: nothing, so the name shows; else a mark the page watches', async () => {
    const { poster } = await import('../../web/ui.js');
    const s = { posters: { status: (key: string) => (key.endsWith(':1') ? 'ok' : key.endsWith(':2') ? 'none' : 'pending') } };
    assert.equal(poster(s, 'movie:tmdb:1'), '<img src="api/poster/movie:tmdb:1" data-poster="movie:tmdb:1" alt="" decoding="async">');
    assert.equal(poster(s, 'movie:tmdb:2'), '');
    assert.equal(poster(s, 'show:tvdb:3'), '<span class="pw" data-poster="show:tvdb:3"></span>');
    assert.equal(poster(s, 'movie:"><b>'), '<span class="pw" data-poster="movie:&#34;&#62;&#60;b&#62;"></span>');
  });
});
