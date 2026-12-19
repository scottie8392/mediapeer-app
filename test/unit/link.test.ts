import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkLink, linkProblem } from '../../src/link.ts';
import type { FriendLink } from '../../src/link.ts';
import { issueCode } from '../../src/pairing.ts';
import { callFriendsThrough } from '../../src/peerClient.ts';
import type { PeerSeen } from '../../src/tailscale.ts';
import { startMediaPeer } from '../fakes/mediaPeer.ts';
import { fakeTailnetProxy, fakeTailscale } from '../fakes/tailscale.ts';

// The link to the friend's MediaPeer (src/link.ts), with a stand-in for MediaPeer's own Tailscale node and for its
// proxy. Headscale has no sharing, so the not-shared and shared-one-way cases are proved here only;
// test/integration/tailnet.test.ts runs the rest on a real tailnet.

const ALEX = '100.64.0.7';
const SAM = '100.64.0.9';
const running = { state: 'running' as const, address: ALEX, name: 'mediapeer-alex' };
// The admin API as the mediapeer command calls it, on 127.0.0.2: with its own Tailscale node, 127.0.0.1 is fenced off.
type Peer = Awaited<ReturnType<typeof startMediaPeer>>;
async function admin(peer: Peer, path: string, body: unknown = {}) {
  const res = await fetch(`http://127.0.0.2:${peer.adminPort}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${peer.cliToken}` }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}
const onTailnet = (name: string, address: string) => startMediaPeer(name, { tailscale: fakeTailscale({ state: 'running', address, name: `mediapeer-${name.toLowerCase()}` }), adminBind: '127.0.0.2' });

const samSeen = (more: Partial<Extract<PeerSeen, { seen: 'yes' }>> = {}): PeerSeen => ({ seen: 'yes', name: 'mediapeer-sam', online: true, expired: false, ...more });

test('each step of the link; the call and the ping go at once, and the ping explains a call that fails', async () => {
  // A MediaPeer that answers, on this box, reached at Sam's tailnet address through the stand-in proxy.
  const sam = await startMediaPeer('Sam');
  const samPort = Number(new URL(sam.url).port);
  // Tailscale's proxy reaches an address outside the tailnet the way this box does.
  const proxy = await fakeTailnetProxy({ [`${SAM}:8788`]: samPort, [`${SAM}:9999`]: 9, [`127.0.0.1:${samPort}`]: samPort });
  callFriendsThrough(proxy.via);
  const url = `http://${SAM}:8788`;
  const check = async (peers: Record<string, PeerSeen>, pings: string[] = [], at = url, state: Parameters<typeof fakeTailscale>[0] = running) => {
    const node = fakeTailscale(state, { peers, pings: new Set(pings) });
    return { link: await checkLink(at, node), calls: node.calls };
  };
  try {
    const cases: [string, Awaited<ReturnType<typeof check>>, FriendLink, string[]][] = [
      ['signed out', await check({ [SAM]: samSeen() }, [SAM], url, { state: 'needs-login' }), { state: 'not-signed-in' }, []],
      ['not shared', await check({}), { state: 'not-shared', acceptedYours: false }, [`peer ${SAM}`]],
      ['shared one way only', await check({ [SAM]: { seen: 'sharee' } }), { state: 'not-shared', acceptedYours: true }, [`peer ${SAM}`]],
      ['offline', await check({ [SAM]: samSeen({ online: false, lastSeen: '2026-12-12T03:00:00Z' }) }, [], `http://${SAM}:9999`), { state: 'offline', machine: 'mediapeer-sam', expired: false, lastSeen: '2026-12-12T03:00:00Z' }, [`peer ${SAM}`, `ping ${SAM}`]],
      ['key expired', await check({ [SAM]: samSeen({ expired: true }) }, [], `http://${SAM}:9999`), { state: 'offline', machine: 'mediapeer-sam', expired: true }, [`peer ${SAM}`, `ping ${SAM}`]],
      ['online but no ping', await check({ [SAM]: samSeen() }, [], `http://${SAM}:9999`), { state: 'no-path', machine: 'mediapeer-sam' }, [`peer ${SAM}`, `ping ${SAM}`]],
      ['pings, nothing on the port', await check({ [SAM]: samSeen() }, [SAM], `http://${SAM}:9999`), { state: 'not-answering', machine: 'mediapeer-sam' }, [`peer ${SAM}`, `ping ${SAM}`]],
      ['offline by Tailscale, but it answers', await check({ [SAM]: samSeen({ online: false }) }, [SAM]), { state: 'ok', machine: 'mediapeer-sam' }, [`peer ${SAM}`, `ping ${SAM}`]],
      ['all the way', await check({ [SAM]: samSeen() }, [SAM]), { state: 'ok', machine: 'mediapeer-sam' }, [`peer ${SAM}`, `ping ${SAM}`]],
    ];
    for (const [name, got, link, calls] of cases) {
      assert.deepEqual(got.link, link, name);
      assert.deepEqual(got.calls, calls, `${name}: what was asked of Tailscale`);
    }
    proxy.seen.length = 0;

    const lan = await checkLink(sam.url, fakeTailscale(running));
    assert.deepEqual(lan, { state: 'ok' }, 'an address outside the tailnet skips the Tailscale steps');
    assert.deepEqual(await checkLink(url, undefined), { state: 'ok' }, 'without its own Tailscale, only whether MediaPeer answers');
  } finally {
    await proxy.close();
    await sam.close();
  }
});

test('Connect with a code whose machine is not shared is refused at once, with the reason and the check; nothing is called', async () => {
  const proxy = await fakeTailnetProxy({});
  callFriendsThrough(proxy.via);
  const node = fakeTailscale(running, { peers: { [SAM]: { seen: 'sharee' } } });
  const alex = await startMediaPeer('Alex', { tailscale: node, adminBind: '127.0.0.2' });
  try {
    const code = issueCode(`http://${SAM}:8788`, new Date()).code;
    const asked = Date.now();
    const refused = await admin(alex, '/api/pair/redeem', { code });
    assert.ok(Date.now() - asked < 1000, `answered in ${Date.now() - asked} ms`);
    assert.deepEqual([refused.status, refused.body.reason, refused.body.link], [502, 'unreachable', { state: 'not-shared', acceptedYours: true }]);
    assert.match(refused.body.error, /^Your friend hasn't shared their MediaPeer with you yet\./);
    assert.deepEqual(proxy.seen, [], 'no call left this box');
    assert.deepEqual(node.calls, [`peer ${SAM}`], 'no ping either');
    assert.deepEqual(alex.store.get('friends'), []);

    const typo = await admin(alex, '/api/pair/redeem', { code: code.slice(0, -1) + (code.endsWith('A') ? 'B' : 'A') });
    assert.deepEqual([typo.status, typo.body.reason], [400, 'bad-code'], 'a typo is said before any check');

    assert.deepEqual((await admin(alex, '/api/link/check', { code })).body, { state: 'not-shared', acceptedYours: true });
    assert.equal((await admin(alex, '/api/link/check')).status, 409, 'no friend yet and no code');
  } finally {
    await alex.close();
    await proxy.close();
  }
});

test('with the link up, Connect pairs through the proxy, and the check works for the paired friend', async () => {
  const sam = await onTailnet('Sam', SAM);
  const alexNode = fakeTailscale(running, { peers: { [SAM]: samSeen() }, pings: new Set([SAM]) });
  const alex = await startMediaPeer('Alex', { tailscale: alexNode, adminBind: '127.0.0.2' });
  const port = (peer: { url: string }) => Number(new URL(peer.url).port);
  const routes: Record<string, number> = { [`${SAM}:${port(sam)}`]: port(sam), [`${ALEX}:${port(alex)}`]: port(alex) };
  const proxy = await fakeTailnetProxy(routes);
  callFriendsThrough(proxy.via);
  try {
    const { code } = (await admin(sam, '/api/pair/code')).body;
    const paired = await admin(alex, '/api/pair/redeem', { code });
    assert.deepEqual([paired.status, paired.body], [200, { state: 'paired', friend: 'Sam', id: alex.store.get('friends')[0]!.id }]);
    assert.deepEqual(sam.store.get('friends').map((f) => f.name), ['Alex']);
    // Sam, who made the code, reads Alex's library right away too (Alex's first sync asks Sam's catalog, which starts
    // Sam's): here Alex has no media server yet, so it answers 503.
    const samAsked = () => JSON.stringify(sam.store.get('lastSync')?.friend ?? {});
    for (const end = Date.now() + 5000; !samAsked().includes('503') && Date.now() < end; ) await new Promise((r) => setTimeout(r, 50));
    assert.match(samAsked(), /"error":"Alex's MediaPeer: answered HTTP 503"/, 'a sync started at pairing, and reached Alex');
    assert.deepEqual((await admin(alex, '/api/link/check')).body, { state: 'ok', machine: 'mediapeer-sam' });
    // Sam goes offline: Tailscale says so, the ping fails, and nothing reaches Sam's MediaPeer.
    alexNode.peers[SAM] = samSeen({ online: false });
    alexNode.pings.clear();
    routes[`${SAM}:${port(sam)}`] = 9;
    assert.deepEqual((await admin(alex, '/api/link/check')).body, { state: 'offline', machine: 'mediapeer-sam', expired: false });
  } finally {
    await alex.close();
    await sam.close();
    await proxy.close();
  }
});

test('the reason names the friend and what to do, in plain words', () => {
  assert.equal(linkProblem({ state: 'not-shared', acceptedYours: false }, 'sam'), "Sam hasn't shared their MediaPeer with you yet. In Tailscale, sam shares their MediaPeer machine and texts you the invite link; open it and accept it, then try again.");
  assert.match(linkProblem({ state: 'offline', machine: 'mediapeer-sam', expired: false }, 'sam'), /^mediapeer-sam is offline in Tailscale\. Sam checks/);
  assert.match(linkProblem({ state: 'offline', machine: 'mediapeer-sam', expired: true }), /its key expired\. Your friend signs in again on their MediaPeer page\./);
  assert.match(linkProblem({ state: 'not-answering', machine: 'mediapeer-sam' }), /they add the rule their MediaPeer page shows under "Changed Tailscale's access rules\?"\.$/);
  assert.doesNotMatch(linkProblem({ state: 'not-answering' }), /Tailscale/, 'without its own Tailscale, nothing about Tailscale');
});
