import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { INVITE_PAGE, inviteLink } from '../../web/group.js';

// The invite page (docs/join.html), run as a browser runs it: its own inline script, against a small stand-in for the
// DOM that keeps every element the script makes, so a test sees the page's words, presses its buttons, and ticks its
// boxes. The stand-in has no HTML parser, so text the script set can only ever be text here, as in a browser.

const html = readFileSync(new URL('../../docs/join.html', import.meta.url), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)![1]!;
const CODE = `MPG1-${'AbCd_eF-0123456789'.repeat(20)}`;
const hour = 3_600_000;

class El {
  kids: (El | string)[] = [];
  attrs = new Map<string, string>();
  on = new Map<string, ((e: unknown) => void)[]>();
  checked = false;
  value = '';
  readonly tag: string;
  constructor(tag: string) {
    this.tag = tag;
  }
  get id() {
    return this.attrs.get('id') ?? '';
  }
  append(...xs: (El | string)[]) {
    this.kids.push(...xs);
  }
  replaceChildren(...xs: (El | string)[]) {
    this.kids = [];
    this.append(...xs);
  }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v));
  }
  getAttribute(k: string) {
    return this.attrs.get(k) ?? null;
  }
  addEventListener(type: string, f: (e: unknown) => void) {
    this.on.set(type, [...(this.on.get(type) ?? []), f]);
  }
  get classList() {
    return { toggle: (c: string, on: boolean) => this.setAttribute('class', [...(this.attrs.get('class') ?? '').split(' ').filter((x) => x && x !== c), ...(on ? [c] : [])].join(' ')) };
  }
  set textContent(v: string) {
    this.kids = [String(v)];
  }
  get textContent(): string {
    return this.kids.map((k) => (typeof k === 'string' ? k : k.textContent)).join('');
  }
  focus() {
    focused = this;
  }
  select() {}
}
let focused: El | null = null;

const all = (el: El): El[] => [el, ...el.kids.flatMap((k) => (typeof k === 'string' ? [] : all(k)))];
// The words a person reads: blocks and inline parts apart, as a browser lays them out.
const spaced = (el: El): string => el.kids.map((k) => (typeof k === 'string' ? k : ` ${spaced(k)} `)).join('');
const words = (el: El) => spaced(el).replace(/\s+/g, ' ').replace(/ ([.,?!:])/g, '$1').trim();

function open(link: string, storage = new Map<string, string>()) {
  const body = new El('body');
  const app = new El('main');
  app.setAttribute('id', 'app');
  body.append(app);
  const copied: string[] = [];
  const url = new URL(link);
  const ctx: Record<string, unknown> = {
    document: { createElement: (tag: string) => new El(tag), getElementById: (id: string) => all(body).find((e) => e.id === id) ?? null, execCommand: () => false },
    location: { hash: url.hash, search: url.search, href: link },
    navigator: { clipboard: { writeText: async (t: string) => void copied.push(t) } },
    localStorage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, v) },
    addEventListener: () => {},
    URLSearchParams,
  };
  ctx.window = ctx;
  vm.runInNewContext(script, ctx);
  const find = (tag: string, text: string | RegExp) => {
    const hit = all(app).find((e) => e.tag === tag && (typeof text === 'string' ? words(e) === text : text.test(words(e))));
    assert.ok(hit, `no <${tag}> saying ${text} in: ${words(app)}`);
    return hit;
  };
  const press = async (text: string | RegExp) => {
    for (const f of find('button', text).on.get('click') ?? []) f({});
    await new Promise((r) => setImmediate(r));
  };
  const tick = (step: string) => {
    const box = find('label', step).kids.find((k): k is El => typeof k !== 'string' && k.tag === 'input')!;
    box.checked = !box.checked;
    for (const f of box.on.get('change') ?? []) f({ target: box });
  };
  const steps = () => all(app).filter((e) => e.tag === 'li' && (e.attrs.get('class') ?? '').includes('step')).map((li) => words(li.kids[0] as El));
  return { app, copied, storage, find, press, tick, steps, text: () => words(app) };
}

const linkFor = (from: string, expiresAt = new Date(Date.now() + 20 * hour).toISOString()) => inviteLink({ code: CODE, from, expiresAt });

test('the invite page reads the inviter, the expiry and the code from the link after #, then walks either path', async () => {
  const page = open(linkFor('Alex'));
  assert.equal(words(page.find('h1', /invited you/)), 'Alex invited you to their MediaPeer group');
  assert.match(page.text(), /This invite works once, until \w+day, \w+ \d+, \d+:\d\d/);
  assert.match(page.text(), /Do you have MediaPeer on your server yet\? Yes No, or not sure/);
  assert.deepEqual(page.steps(), [], 'no steps before the question is answered');

  await page.press('Yes');
  assert.deepEqual(page.steps(), ['1. Update MediaPeer', '2. Open MediaPeer', '3. Quality check (only if asked)', '4. Join the group']);
  assert.equal(focused?.id, 'steps-title', 'the answer moves focus to the steps');
  assert.equal(page.find('button', 'Yes').getAttribute('aria-pressed'), 'true');
  assert.match(page.text(), /Check for Updates .*Apply Update.*force update.*WebUI.*Open the Quality check → Fix it.*Undo any time in Settings.*Home: Alex invited you to a group → Join the group.*Sharing → I have an invite/);
  for (const li of all(page.app).filter((e) => e.tag === 'li' && (e.attrs.get('class') ?? '').includes('step'))) {
    assert.ok(all(li).some((e) => e.tag === 'input' && e.getAttribute('type') === 'checkbox'), 'each step can be ticked');
    assert.match(words(li), /You'll see: \S/, 'each step says what you should see');
  }
  const code = all(page.app).find((e) => e.tag === 'textarea')!;
  assert.equal(code.value, CODE);
  await page.press('Copy code');
  assert.deepEqual(page.copied, [CODE]);
  assert.match(page.text(), /Copied\./);

  await page.press('No, or not sure');
  assert.deepEqual(page.steps(), ['1. Install MediaPeer', '2. Fill in the form', '3. Open MediaPeer', '4. Set it up', '5. Join the group']);
  assert.match(page.text(), /Apps → search MediaPeer → Install.*curl -fsSL .*unraid\/mediapeer\.xml Copy this line.*Join your friends.*Paste the code below.*Alex's MediaPeer answered/);
  assert.match(page.text(), /Stuck\? Screenshot it and text Alex\./);
});

test('a hostile name is shown as text: no element, attribute or handler comes from the link', async () => {
  const names = ['<img src=x onerror=alert(1)>', `"><script>alert(1)</script>`, "$& $' {from} *bold*"];
  for (const from of names) {
    const page = open(linkFor(from));
    await page.press('Yes');
    assert.equal(words(page.find('h1', /invited you/)), `${from} invited you to their MediaPeer group`);
    assert.ok(page.text().includes(`Home: ${from} invited you to a group`), 'the name, word for word, inside a step');
    assert.ok(page.text().includes(`text ${from}.`));
    const made = all(page.app);
    assert.deepEqual([...new Set(made.map((e) => e.tag))].filter((t) => !['main', 'h1', 'h2', 'p', 'b', 'span', 'div', 'section', 'button', 'ol', 'ul', 'li', 'label', 'input', 'textarea', 'code', 'a'].includes(t)), []);
    assert.deepEqual(made.flatMap((e) => [...e.attrs.keys()].filter((k) => k.startsWith('on'))), []);
  }
  assert.doesNotMatch(script, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/);
  const long = open(linkFor('A'.repeat(500)));
  assert.equal(words(long.find('h1', /invited you/)), `${'A'.repeat(60)} invited you to their MediaPeer group`, 'a name is cut to 60 characters');
});

test('nothing is read from the query string, and the page can reach no server', () => {
  const page = open(`${INVITE_PAGE}?from=Eve&code=${CODE}`);
  assert.equal(words(page.find('h1', /invited/)), "You're invited to a MediaPeer group");
  assert.match(page.text(), /This page needs the whole link from your friend's text/);
  assert.ok(!page.text().includes('Eve') && !page.text().includes(CODE));
  assert.doesNotMatch(script, /location\.search|fetch\(|XMLHttpRequest|sendBeacon|WebSocket|EventSource|import\(/);
  const csp = html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)![1]!;
  const hash = createHash('sha256').update(script).digest('base64');
  assert.match(csp, /^default-src 'none'; /, 'connect-src falls back to none: no fetch, beacon or socket can leave the page');
  assert.ok(csp.includes(`script-src 'sha256-${hash}'`), 'the CSP allows another script: run node scripts/join-csp.ts');
});

test('an invite that ran out says so and whom to ask, in place of the steps; a link without its code says what to do', () => {
  const late = open(linkFor('Alex', new Date(Date.now() - hour).toISOString()));
  assert.match(late.text(), /This invite has expired\. Ask Alex for a new one, then open the link in the new message\./);
  assert.doesNotMatch(late.text(), /Do you have MediaPeer|Copy code/, 'no steps to follow with an invite that will not work');
  const cut = open(`${INVITE_PAGE}#from=Alex&code=MPG1-short`);
  assert.match(cut.text(), /This link lost its invite code\. Open the whole link from Alex's text again/);
  const unknown = open(linkFor('Alex', 'not a date'));
  assert.match(unknown.text(), /This invite works once, within a day of when it was made\./);
});

test('ticks and the chosen path stay on this device for this invite, under a hash, never the code', async () => {
  const storage = new Map<string, string>();
  const page = open(linkFor('Alex'), storage);
  await page.press('Yes');
  page.tick('1. Update MediaPeer');
  assert.match(page.text(), /1 of 4 steps done/);
  assert.equal(storage.size, 1);
  const [[key, value]] = [...storage];
  assert.ok(!key!.includes(CODE.slice(5, 25)) && !value!.includes(CODE.slice(5, 25)), 'the code is not stored');
  assert.match(all(page.app).find((e) => e.tag === 'li')!.getAttribute('class')!, /\bdone\b/);

  const again = open(linkFor('Alex'), storage);
  assert.equal(again.find('button', 'Yes').getAttribute('aria-pressed'), 'true', 'back on the same path');
  assert.match(again.text(), /1 of 4 steps done/);
  for (const n of [2, 3, 4]) again.tick(['', '', '2. Open MediaPeer', '3. Quality check (only if asked)', '4. Join the group'][n]!);
  assert.match(again.text(), /All 4 steps done\. Welcome to the group!/);

  const other = open(inviteLink({ code: `${CODE}x`, from: 'Sam', expiresAt: new Date(Date.now() + hour).toISOString() }), storage);
  assert.equal(other.find('button', 'Yes').getAttribute('aria-pressed'), 'false', 'another invite starts fresh');
});

test('the page is the one the invite link names, and needs nothing from anywhere else', () => {
  assert.ok(INVITE_PAGE.endsWith('/join.html'), 'docs/join.html is published as join.html');
  assert.doesNotMatch(html, /<link|<script src|<img|<iframe|@import/);
  assert.deepEqual([...html.matchAll(/url\(([^)]{0,30})/g)].map((m) => m[1]!.slice(0, 5)), ['data:'], 'the one url() is the font, inline');
  const font = readFileSync(new URL('../../web/fonts/sora-latin.woff2', import.meta.url)).toString('base64');
  assert.ok(html.includes(`url(data:font/woff2;base64,${font})`), "the app's own Sora font, inline");
});
