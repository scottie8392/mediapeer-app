// test/memcap.sh, the budget every test run has: a process that grows past it fails red with a plain message instead
// of growing until the machine stalls, a Node heap past its own limit stops with Node's out-of-memory error, a run past
// its time is stopped, and one inside its budget passes with its peak printed.
import { match, ok, strictEqual } from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';

const memcap = join(import.meta.dirname, '..', 'memcap.sh');
const run = (args: string[], env: Record<string, string> = {}) => spawnSync(memcap, args, { encoding: 'utf8', env: { ...process.env, ...env } });

test('a process that grows past the budget is stopped there and fails red', () => {
  const started = Date.now();
  // 20 MB more every 50 ms, off the heap: only the budget stops it.
  const r = run(['--mb', '150', '--secs', '30', '--name', 'grows', '--', process.execPath, '-e', 'const k = []; setInterval(() => k.push(Buffer.alloc(20e6, 1)), 50)']);
  strictEqual(r.status, 137, r.stderr);
  match(r.stderr, /grows: budget 150 MB for the process tree/);
  match(r.stderr, /grows: FAILED: the process tree reached \d+ MB, past its budget of 150 MB, and was stopped/);
  ok(Date.now() - started < 15_000, 'stopped within seconds');
  const peak = Number(/peak (\d+) MB/.exec(r.stderr)?.[1]);
  ok(peak > 150 && peak < 400, `peak ${peak} MB: stopped soon after the line`);
});

test("a Node heap past its limit stops with Node's own out-of-memory error", () => {
  const r = run(['--mb', '1000', '--heap-mb', '48', '--secs', '30', '--', process.execPath, '-e', 'const k = []; for (;;) k.push({ n: Math.random(), s: "x".repeat(40) + Math.random() })']);
  ok(r.status !== 0, r.stderr);
  match(r.stderr, /heap out of memory|Reached heap limit/);
});

test('a run past its time is stopped', () => {
  const r = run(['--secs', '1', '--', 'sleep', '30']);
  strictEqual(r.status, 124, r.stderr);
  match(r.stderr, /FAILED: still running after 1 s, and stopped/);
});

test('a run inside its budget passes, prints its peak, and a raised budget is logged', () => {
  const r = run(['--mb', '100', '--', process.execPath, '-e', 'console.log("done")'], { MEDIAPEER_TEST_MEM_MB: '300' });
  strictEqual(r.status, 0, r.stderr);
  strictEqual(r.stdout.trim(), 'done');
  match(r.stderr, /budget 300 MB for the process tree/);
  match(r.stderr, /peak \d+ MB of 300 MB, exit 0/);
});
