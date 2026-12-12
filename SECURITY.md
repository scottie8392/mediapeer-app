# Security policy

## Supported versions

Only the newest version gets security fixes. Update to it before you report.

| Version | Security fixes |
|---|---|
| 0.5.0-beta.4 (image tag `latest`) | Yes |
| 0.5.0-beta.3 and earlier | No |

## Report a vulnerability

Report a vulnerability privately. Don't open an issue, and don't use **Send feedback** on MediaPeer's page. Both make the report public.

1. On the repository page, open the **Security** tab.
2. Choose **Report a vulnerability**. GitHub opens a private advisory that only you and the maintainers can see.
3. Say what an attacker can do, which version you ran, and the steps that show it.

Remove your own addresses, names, and keys from the report. If the **Report a vulnerability** button is missing, open an issue that asks for a private way to report. Put no details in that issue.

## In scope

- **The admin page and its API, port 8789.** For example: a way in without the login, past the wait after wrong passwords, or through Tailscale when MediaPeer runs its own Tailscale. Also a request from another web site that the page acts on.
- **The peer listener, port 8788** (`/play/*` and `/api/peer/*`). For example: your friend reads a library you did not share, anyone reads another file on your box, or a MediaPeer that is not paired with you reads your catalog.
- **MediaPeer's own Tailscale machine.** For example: your friend reaches the admin page, the outbound proxy on `127.0.0.2`, or another machine on your tailnet through it.
- **The `mediapeer` user and the API key on your media server.** For example: MediaPeer changes or deletes something outside its own folders, takes over a user without your yes, or exposes that user's password or the key.
- **The details that Send feedback adds to an issue.** For example: a name, an address, a folder path, or a key that gets past the scrub.
- **The Docker image.** For example: MediaPeer still runs as root after it starts, or other users on the box can read `mediapeer.db` or `admin-token` in `/config`.

## Known limits

[docs/reference.md](docs/reference.md), "Limits in this step", describes these limits. A report that only restates one of them is not a vulnerability. Open an issue if you think one should change.

- `/play/*` has no login, because your media server and your TVs open it. Anyone who can reach port 8788 can play the titles your friend shares with you.
- The admin page uses plain HTTP on your home network, like Radarr and Sonarr.
- Until someone chooses the admin login, anyone who can reach the page can choose it. Open the page soon after you install, or set `MEDIAPEER_ADMIN_USER` and `MEDIAPEER_ADMIN_PASSWORD`.
- With **Only open this page over Tailscale** on, a reverse proxy on the same box lets in everyone who reaches the proxy.

## Out of scope

- Bugs in Emby, Jellyfin, Radarr, Sonarr, or Tailscale. Report them to those projects.
- Attacks that need root on your server, or write access to `/config`.
