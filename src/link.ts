import { BlockList, isIPv4 } from 'node:net';
import { friendFetch } from './peerClient.ts';
import type { Tailscale } from './tailscale.ts';

// The link to the friend's MediaPeer, checked the way a call to it goes, so a call that cannot work is refused at
// once with the reason. Each state is the first step that fails, in order; 'ok' passed them all. The Tailscale steps
// are taken only with MediaPeer's own Tailscale and a friend at a Tailscale address.
// not-shared: the friend's machine is not among this machine's peers, so Tailscale has no way to it. acceptedYours:
// the friend did accept this machine's share (its owner's machines show as peers that may call in).
// offline: Tailscale says the machine is offline or its key expired, and it does not answer a ping.
// no-path: Tailscale says it is online, but it does not answer a ping.
// not-answering: the machine answers, but MediaPeer on it does not: stopped, or the friend's access rules.
export type FriendLink =
  | { state: 'not-signed-in' }
  | { state: 'not-shared'; acceptedYours: boolean }
  | { state: 'offline'; machine: string; expired: boolean; lastSeen?: string }
  | { state: 'no-path'; machine: string }
  | { state: 'not-answering'; machine?: string }
  | { state: 'ok'; machine?: string };

// Through Tailscale's proxy a call to a port nothing answers waits until it is given up, so this is how long that is.
const ANSWER_MS = 8_000;

const TAILNET = new BlockList();
TAILNET.addSubnet('100.64.0.0', 10, 'ipv4');
TAILNET.addSubnet('fd7a:115c:a1e0::', 48, 'ipv6');

export async function checkLink(url: string, tailscale: Tailscale | undefined): Promise<FriendLink> {
  const ip = new URL(url).hostname.replace(/^\[|\]$/g, '');
  let machine: string | undefined;
  if (tailscale && TAILNET.check(ip, isIPv4(ip) ? 'ipv4' : 'ipv6')) {
    if ((await tailscale.state()).state !== 'running') return { state: 'not-signed-in' };
    const peer = await tailscale.peer(ip);
    if (peer.seen !== 'yes') return { state: 'not-shared', acceptedYours: peer.seen === 'sharee' };
    machine = peer.name;
    if (!(await tailscale.ping(ip))) {
      if (peer.online && !peer.expired) return { state: 'no-path', machine };
      return { state: 'offline', machine, expired: peer.expired, ...(peer.lastSeen && { lastSeen: peer.lastSeen }) };
    }
  }
  return { state: (await answers(url)) ? 'ok' : 'not-answering', ...(machine && { machine }) };
}

// A MediaPeer answers JSON even to a call without its token; anything else came from the way there.
async function answers(url: string): Promise<boolean> {
  try {
    const res = await friendFetch(new URL('/api/peer/catalog', url), { signal: AbortSignal.timeout(ANSWER_MS) });
    await res.json();
    return true;
  } catch {
    return false;
  }
}

export const RULES_ITEM = "Changed Tailscale's access rules?";

// What to tell the person, for the API and the mediapeer command; the page words its own, with links. friend: their
// name once paired.
export function linkProblem(link: Exclude<FriendLink, { state: 'ok' }>, friend = 'your friend'): string {
  const who = friend.charAt(0).toUpperCase() + friend.slice(1);
  switch (link.state) {
    case 'not-signed-in':
      return 'Sign in with Tailscale first.';
    case 'not-shared':
      return `${who} hasn't shared their MediaPeer with you yet. In Tailscale, ${friend} shares their MediaPeer machine and texts you the invite link; open it and accept it, then try again.`;
    case 'offline':
      return link.expired
        ? `${link.machine} is signed out of Tailscale: its key expired. ${who} signs in again on their MediaPeer page.`
        : `${link.machine} is offline in Tailscale. ${who} checks that their server and MediaPeer are on.`;
    case 'no-path':
      return `${link.machine} does not answer in Tailscale yet. If it is on, try again in a minute.`;
    case 'not-answering':
      return link.machine
        ? `${link.machine} answers in Tailscale, but MediaPeer on it does not. ${who} checks that MediaPeer is running. If ${friend} changed Tailscale's access rules, they add the rule their MediaPeer page shows under "${RULES_ITEM}".`
        : `${who}'s MediaPeer did not answer. Check that it is running and that this box can reach its address.`;
  }
}
