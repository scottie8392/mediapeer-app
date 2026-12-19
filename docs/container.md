# The container: how MediaPeer runs in Docker

Goal: one Docker image that a person installs from an Unraid template. It runs MediaPeer with its own Tailscale node, and the person signs in to Tailscale from MediaPeer's page. The choices below are the design as it was built.

## What the box allows

- The build box's login cannot use Docker (the socket is root-only), so the image cannot be built or run there. The image is built and smoke-tested by GitHub Actions. Everything inside it (MediaPeer plus `tailscaled`) is proven on the build box as plain programs, the way an earlier spike proved Tailscale.
- Tailscale's own control server is not used in tests. A local Headscale (open-source control server) on loopback joins two throwaway Tailscale nodes, so two MediaPeers can pair and play over a real WireGuard link with nobody signing in.

## Shape

| Part | Choice | Why |
|---|---|---|
| Tailscale mode | `tailscaled --tun=userspace-networking`, started and watched by MediaPeer itself (a child process), state in `<data>/tailscale`, its socket in `<data>`. | No root, no TUN device, no `NET_ADMIN` (the earlier spike measured 42 MB and a login link in 1 s). Same code path in the container and in tests. |
| Incoming (friend → me) | In userspace mode `tailscaled` hands each incoming connection to `127.0.0.1:<port>` inside the container. The peer listener (`/play`, `/api/peer`) on `0.0.0.0:8788` gets it. | No extra listener. |
| Admin page fence | When MediaPeer runs its own Tailscale, the admin listener refuses every connection whose local address is `127.0.0.1` or `::1` (that is where Tailscale's connections land). The CLI talks to `127.0.0.2` instead; `serve` writes the address to `<data>/admin-url`. The "Only over Tailscale" setting is hidden in this mode. | Shared machines accept all ports unless the sharer's rules say otherwise, so the friend could otherwise reach the admin page. |
| Outgoing (me → friend) | `tailscaled --outbound-http-proxy-listen=127.0.0.2:<port>`. Every call to the friend (`peerClient.ts`, and the pairing call in `pairing.ts`) goes through it with `node:http` and comes back as a normal `Response`, so callers do not change. | Node's `fetch` has no proxy setting without a package; `NODE_USE_ENV_PROXY` did not route on Node 22.23 (tried 2026-12-12). `127.0.0.2` is not where Tailscale's incoming connections land, so the friend cannot use the proxy to reach the owner's tailnet. |
| Own address | When Tailscale is running and `MEDIAPEER_PUBLIC_URL` is unset, the pairing code carries `http://<own Tailscale IPv4>:8788`. No code until Tailscale is signed in; the page says so. | The friend reaches only this node. |
| Play address | `MEDIAPEER_PLAY_BASE` if set; else learned once from the address the person used to open the admin page (`http://<that host>:8788`), kept in the store. | In bridge mode the container does not know the Unraid box's LAN address. |
| Sign-in | Admin API `GET /api/tailscale` (state, login link, address, machine name), `POST /api/tailscale/login`, `POST /api/tailscale/logout`. Setup gets a "Sign in with Tailscale" step before the pairing code; Sharing gets a Tailscale card with the walked-through Share and Accept steps and "turn off key expiry". Optional `MEDIAPEER_TAILSCALE_AUTHKEY` for people who prefer a key. | The only step for the person is one Sign in with Tailscale during setup; the page walks them through sharing. |
| Image | `node:22-alpine` plus pinned `tailscale` and `tailscaled` (official static build, checksum checked) and `su-exec`. Starts as root only to give `/config` to `PUID:PGID` (default 99:100, Unraid's `nobody:users`), then runs MediaPeer as that user. | Files MediaPeer writes must be removable by the media server and Radarr/Sonarr (step 3 finding). |
| Volumes and ports | `/config` (data and Tailscale state), `/media` (the media share; MediaPeer finds where the media server sees it, see `docs/reference.md`, "MediaPeer's folders"). Before the media share, `/pointers` and `/saves`, which still work. Ports 8788 (players and friend) and 8789 (admin page). Bridge network only: in host mode Tailscale's connections would land on the host's own loopback. | |
| Unraid template | `unraid/mediapeer.xml`: image, ports, your name, one **Media share** path, PUID/PGID, WebUI link. (Until 2026-12-12 it had two folders, each with an "as your media server sees it" twin.) | One-click install from Unraid's Docker tab now; Community Apps later. |
| Other Docker hosts | `docker-compose.yml`: the template's image, ports, folders and bridge network, with PUID/PGID 1000 to change, and `host.docker.internal` pointed at the host. Exported to the public repository; `test/unit/dockerHosts.test.ts` keeps it in step with the template. | Nothing in the image needs Unraid: the entrypoint, the PUID/PGID handover and the folder check work on any Linux Docker host. Unraid stays the main path. |
| Build | The maintainer's GitHub Actions workflow builds on every push and tag, runs a smoke test (container starts, admin page answers, Tailscale reports "needs login"), starts the image again from `docker-compose.yml` (page and peer port answer, runs as 1000:1000, makes its folder in the media share), and pushes to `ghcr.io/scottie8392/mediapeer` on tags. | No Docker on the build box. |

## Proofs before code (premises the shape rests on)

1. In userspace mode, a connection from the other node to `<my IP>:8788` reaches a listener on `127.0.0.1:8788`, and lands on local address `127.0.0.1`.
2. A connection from the other node to `<my IP>:<proxy port>` does not reach a proxy bound to `127.0.0.2`, and `<my IP>:8789` does not reach the admin page.
3. A request through the proxy on `127.0.0.2` reaches the other node's `8788`.

If any fails, stop and redesign that row.

### Results (2026-12-12, measured)

`node test/servers/tailnet-probe.ts` runs them under `browser-safe-herdr`: Headscale 0.29.8 on 127.0.0.1:18300 joins two `tailscaled --tun=userspace-networking` 1.106.5 nodes, "me" and "friend", each with its own state folder, socket and outbound proxy on `127.0.0.2`. Stand-ins for MediaPeer's peer and admin listeners on `0.0.0.0` answer with the addresses of each connection. The friend's connections start inside its `tailscaled` (`tailscale nc`). All three premises held in both full runs.

| Premise | Connection | What arrived |
|---|---|---|
| 1 | friend → `<my IPv4>:<peer port>` | The peer listener. Local address `127.0.0.1`, remote address `127.0.0.1`. |
| 1 | friend → `[<my IPv6>]:<peer port>` | The same listener, also as `127.0.0.1` from `127.0.0.1`, though it listens on IPv4 only. |
| 2 | friend → `<my IP>:<proxy port>` (proxy on `127.0.0.2`) | Nothing. The friend's `tailscaled` reports "connection was refused". |
| 2 | friend → `<my IPv4 or IPv6>:<admin port>` | The admin listener, local address `127.0.0.1`. |
| 2 | this box's LAN address → admin listener | Local address `192.168.1.10` (the box's LAN address). |
| 2 | this box, `127.0.0.2` → admin listener | Local address `127.0.0.2`. |
| 3 | me → my proxy → `<friend IP>:<friend's peer port>` | GET with `Range: bytes=10-` arrived with the header; a POST arrived with its 27-byte body; a 4 MB answer came back whole in 29 ms. A port nobody listens on answers 502. |

What it changes:

- Every connection from the tailnet, IPv4 or IPv6, arrives from `127.0.0.1` to `127.0.0.1`. So the admin fence can be "refuse local address `127.0.0.1` or `::1`", and a LAN visit or the CLI on `127.0.0.2` is never refused.
- Every friend connection has the same remote address, so the "Only over Tailscale" setting cannot tell a friend from this box. That is one more reason to hide it in this mode.
- Without a reachable relay, a node took about 7 s from `tailscale up --auth-key` to running. The probe's relay region answers nobody, so the nodes wait for a direct path. The first friend connection then worked 10 to 36 s after both were running, and up to four minutes in full integration runs, until 2026-12-19: the relay region had no STUN port (`stunport: -1`), so `tailscaled` never sent a STUN probe, counted UDP as unable to send, and rebound its socket at every endpoint update (`magicsock: last netcheck reported send error. Rebinding.`, 151 times in one run), which dropped every direct path. With a STUN port that sends (nobody needs to answer) it rebinds about once, and a join reaches the inviter 6 to 13 s after it runs in the new network (5 runs) (`test/integration/groups.test.ts` prints the split). Tailscale's own relays all have STUN ports, so a real node does not hit this.

## Built (2026-12-12)

| Part | Where | Proved by |
|---|---|---|
| Supervised `tailscaled`, one state (off, starting, needs-login, running, error), sign-in link, sign-out, own address, proxy | `src/tailscale.ts` | `test/unit/tailscale.test.ts`; `test/integration/tailnet.test.ts` signs a node in by its link, kills `tailscaled` and sees it come back signed in at the same address, signs out, and starts without the binaries |
| Friend calls and pairing through the proxy; code carries the Tailscale address, none before the sign-in; "has your friend shared…" when the friend can't be reached | `src/peerClient.ts`, `src/pairing.ts`, `src/serve.ts`, `src/adminApp.ts` | Unit tests against a stand-in proxy and node; the integration test pairs two `mediapeer serve` over 100.x |
| Admin fence, `admin-url` on `127.0.0.2`, Only over Tailscale refused and ignored | `src/adminApp.ts`, `src/serve.ts`, `src/cli.ts` | Unit tests; in the integration test the friend's node gets 502 from the admin port and the proxy port, and `mediapeer pair-code` finds the page by `admin-url` |
| Play base learned from the host a logged-in person opened the page at; with its own Tailscale `MEDIAPEER_PUBLIC_URL` is never the play base | `src/adminApp.ts`, `src/serve.ts` | Unit tests |
| Page: Sign in with Tailscale before the code; Share and Accept steps when joining, on a waiting Home, and on Sharing; Disable key expiry while it is on; Sign out asks first; Health row; Only over Tailscale hidden | `web/tailscale.js` and the screens | `test/web/render.test.ts`; Firefox 159 at 1280×900 and 390×844 on the web fixture, no page errors |
| Custom access rules: "Changed Tailscale's access rules?" under the share steps gives the grant `{"src": ["autogroup:shared"], "dst": ["<own IPv4>"], "ip": ["tcp:<peer port>"]}` to copy; an unreachable friend (pairing, or a sync while signed in) is told their rules may need it | `web/tailscale.js`, `src/adminApp.ts` (the view's port, the pairing message) | `test/web/render.test.ts`, `test/unit/tailscale.test.ts`; Firefox at 1280 and 390 wide. The grant is checked against Tailscale's docs only ([sharing](https://tailscale.com/kb/1084/sharing), [grants syntax](https://tailscale.com/kb/1538/grants-syntax)): Headscale has no machine sharing and no `autogroup:shared` ([its policy docs](https://headscale.net/stable/ref/policy/)), so the local tailnet cannot run this grant |
| Image, template, compose file, entrypoint | `Dockerfile`, `docker/entrypoint.sh`, `unraid/mediapeer.xml`, `docker-compose.yml` | Built and run only by the maintainer's GitHub Actions workflow; the entrypoint's non-root path was run on the build box |

Two media servers cannot run at once on the build box (one test server at a time), so the friend side of the integration test is the fake Jellyfin in `test/fakes/mediaServer.ts`; the other side is a real Emby 4.10.2.0. Both MediaPeers, both `tailscaled` and the Headscale are real.

## Not in this step

HTTPS with the node's `*.ts.net` certificate; making the share invite through the Tailscale API; Community Apps listing.
