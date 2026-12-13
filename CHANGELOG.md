# Changelog

This file lists the changes in each version of MediaPeer. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and version numbers follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Each version has a Git tag, such as `v0.5.0-beta.4`, and an image tag without the `v`, such as `ghcr.io/scottie8392/mediapeer:0.5.0-beta.4`. The `latest` image is the newest version. This repository starts at 0.5.0-beta.3, so earlier versions have no tag here.

## [Unreleased]

## [0.5.0-beta.8] - 2026-12-13

### Changed

- Adding your friend's titles is about 7 times faster on an Unraid share and about 50 times faster on a cache drive: MediaPeer records pointers in batches of 500 instead of one at a time, and makes 3 file calls per pointer instead of 10. 2,000 titles take about 15 seconds instead of about 2 minutes.
- MediaPeer's page, the peer listener and playing titles keep answering while pointers are written and while a big library syncs. Before, a sync of 20,000 episodes held everything for up to 2 s at a time, and each refresh of the page for about 0.4 s on an Unraid share.
- A sync reads your library while your friend's comes, instead of one after the other: about a second quicker for each sync when your friend's MediaPeer is far away.
- The catalogs and the plan of the last sync are files in `snapshots` in MediaPeer's data folder, written in the background, instead of rows in `mediapeer.db`. The first start of this version moves them there.
- **Add to my Emby**, **Move**, **Take titles out** and **Sync now** show what they are doing, with a count and a bar while titles are added or taken out, such as **Adding Sam's titles: 4,210 of 20,015**, then **Asking Emby to look at the new folder…**. Before, the button said **Adding…** for minutes. The work carries on if you leave or reload the page, and the page shows where it is when you come back. Pressing twice never runs it twice.
- Connecting shows both Tailscale shares before the code, for whoever makes it and whoever types it in, and again on Home while you wait: share your MediaPeer with your friend, accept their invite, and both of you do both. Connect shows each check while it runs (finding the machine, reaching it, asking MediaPeer), and the one that failed with what to do, such as **Your friend hasn't shared their MediaPeer with you yet**.
- The library pickers in setup's **Where should Sam's titles go?** and on Settings' **Where titles show** are one width and line up, on a computer and on a phone, where each sits under its label.
- Setting up Radarr or Sonarr finds where each sees MediaPeer's saves folder, such as **Radarr sees MediaPeer's saves folder at /data/mediapeer/saved**, instead of asking you to type it. When one can't see it, the page shows its root folders and the Docker path to add. Radarr and Sonarr may see it at different paths.
- A poster that does not load is tried again later (after 15 s, 1 min, 4 min, then every 15 min, and at once when your friend is back online) instead of staying blank until the page is reloaded. Posters load four at a time, only those on screen, so a long library no longer floods your friend's MediaPeer, and a redraw of the page no longer starts a loading poster over.

### Added

- A last setup step, **Keep Sam's titles safe**, while the titles are added: what happens if Sam deletes one (**Copy ahead** is picked for you), whose hearts and watching count, the drive space copies may take, and Radarr and Sonarr, found for you with **Use this one** and a box for the API key. Each part has **Set up later in Settings**; **Continue** finishes setup. Before, these waited unseen in Settings, and nothing was copied until you found them.
- **Link to <friend>** with **Check now** on Home's Health card and on Sharing. When the last sync did not reach your friend, Home checks by itself and says why, such as **Sam hasn't shared their MediaPeer with you yet**, in place of a guess.
- `Prefer: respond-async` on `POST /api/write-mode`, `/api/titles/move`, `/api/unhook` and `/api/sync`: the call answers at once with its job, and `GET /api/view` has `jobs` and `syncing`. See "Long work and its progress" in docs/reference.md.

## [0.5.0-beta.7] - 2026-12-12

### Changed

- Setup's **Checking the connection** takes seconds: it checks that your friend's MediaPeer answers, and **Continue** works as soon as it does. Before, it waited for a whole sync of your friend's library, which can take minutes. That sync now runs in the background: the next screens say **Reading Sam's library…** until it has counted your friend's titles, and **Add** waits for the count.
- When the check fails, it says at which step and what to do: your friend's machine is not shared with you, it is offline in Tailscale, Tailscale can't get through to it yet, or MediaPeer on it does not answer.
- **Connect** checks the link to your friend's MediaPeer first, and stops at once when the link can't work, saying why. For example: **Your friend hasn't shared their MediaPeer with you yet.** Before, it could wait and then show a general message.

### Added

- `POST /api/link/check`: the link check, for the paired friend or for a code. See docs/reference.md.

## [0.5.0-beta.6] - 2026-12-12

### Changed

- The Unraid form asks for one folder, **Media share**: the share that holds your movies and TV, the same one you gave Emby or Jellyfin, such as `/mnt/user/media`. It replaces the four folder fields. MediaPeer keeps your friend's titles in `mediapeer/titles` and saved copies in `mediapeer/saved` inside that share, and finds by itself where Emby or Jellyfin sees them: right after you link your server, at each start, and when you press **Check again**.
- Setup stops before pairing when your media server can't see MediaPeer's folder. The screen lists the folders your libraries use and how to fix it in Unraid's Docker form. Nothing is added to your libraries until the folder is found. Home's **Health** has a row for MediaPeer's folder.

### Upgrading from 0.5.0-beta.5

- If your two folders were `<share>/mediapeer/titles` and `<share>/mediapeer/saved`, as the README suggested: set **Media share** to `<share>`, such as `/mnt/user/media`, and remove the four old fields. Nothing moves, and your titles and saved copies stay where they are.
- If your folders were somewhere else: first press **Take titles out…** under **Settings**, then set **Media share** and remove the old fields, and add the titles again from the page. Saved copies in the old folder stay in your libraries until you remove that folder from them.
- Or keep the old fields: while they are set, MediaPeer uses them as before.

## [0.5.0-beta.5] - 2026-12-12

### Changed

- The README is now a full install guide that needs nothing else: what you need first, each Unraid form field with an example, how to find the path your media server sees, each setup screen with what you should see next, connecting with your friend, then checking that it works, updating, troubleshooting, and a clean uninstall. Commands, settings, and how MediaPeer works in detail moved to [docs/reference.md](docs/reference.md).

## [0.5.0-beta.4] - 2026-12-12

### Added

- **Changed Tailscale's access rules?** sits under the steps that share your MediaPeer machine: when you join in setup, on Home while your code is out, and on Sharing. With Tailscale's default rules the share is all you need. A tailnet with its own rules may let shared-in people reach nothing, and then pairing fails. Opened, the item gives the grant for your tailnet policy file, filled in with your MediaPeer machine's address: people you share it with reach port 8788 on it, and nothing else. It has a **Copy rule** button and a link to Tailscale's Access controls page. The README's install steps give the same grant.

### Changed

- When pairing can't reach your friend through Tailscale, the message now also says that a friend who changed Tailscale's access rules adds the rule their page shows, and that each of you checks your own. Home's Health and setup's connection check say the same when a sync finds your friend offline.

## [0.5.0-beta.3] - 2026-12-12

The first public version.

### Added

- MediaPeer's code is public at [scottie8392/mediapeer-app](https://github.com/scottie8392/mediapeer-app), under the GNU AGPL, version 3 (`AGPL-3.0-only`). The image holds the license text in `/app/LICENSE` and names the license in its `org.opencontainers.image.licenses` label.
- `THIRD_PARTY_NOTICES.md`, also in the image at `/app/THIRD_PARTY_NOTICES.md`: Tailscale's license for the `tailscale` and `tailscaled` programs in the image, and the other software MediaPeer carries.
- The Unraid template has an icon, MediaPeer's logo mark, and its links lead to the public repository. The README gives one command that puts the template on your Unraid box.

### Fixed

- **Send feedback** worked only for members of the repository. Its link set the issue's label, and GitHub answers such a link with "404 Not Found" for anyone who may not label issues. Now it opens the repository's bug or idea form with your words and the details filled in, and the form sets the label. Issues go to `scottie8392/mediapeer-app`.

## 0.5.0-beta.2 - 2026-12-12

### Fixed

- Setup took over an existing user with the service-user name (`mediapeer`, or the name in `MEDIAPEER_SERVICE_USER`) without asking. It changed that user's password and policy, even for an administrator. Now setup changes nothing and asks first. The page shows the user and what taking it over does. On the command line, `mediapeer setup` answers `confirm-adopt`, and `--adopt USER_ID` takes the user over. MediaPeer never takes over an administrator.

### Changed

- Settings lists **Whose count** one person a line, with a tick and the name.
- **If your friend deletes one** is two large choices again, **Copy ahead** and **Ask me after**, each with one line on what it does. Settings and Kept safe show the same choices.
- After **Move**, the page says that your media server is scanning now. Move already asked the server to scan before it answered. Tests on Emby and Jellyfin now prove it: the titles showed in the new library 1 s (Emby) and 3 s (Jellyfin) later.

## 0.5.0-beta.1 - 2026-12-12

The first version you can install on Unraid.

### Added

- The Docker image `ghcr.io/scottie8392/mediapeer`, for `linux/amd64`, and the Unraid template `unraid/mediapeer.xml`.
- MediaPeer runs its own Tailscale machine: `tailscaled` in userspace mode, with no root and no TUN device. MediaPeer starts it, and starts it again if it stops. Your Unraid box needs no Tailscale of its own.
- **Sign in with Tailscale** on the page, before the pairing code. Sharing walks you through the Share and Accept steps in Tailscale, and asks you to turn off key expiry. `MEDIAPEER_TAILSCALE_AUTHKEY` signs in with a key instead.
- With its own Tailscale, the admin page refuses every connection that comes through Tailscale. Your friend reaches only port 8788. Calls to your friend go through Tailscale's outbound proxy on `127.0.0.2`.
- The pairing code carries your MediaPeer's Tailscale address. The page makes no code before you sign in.
- MediaPeer learns the play address from the address you opened the page at. `MEDIAPEER_PLAY_BASE` sets it.
- The container starts as root only to give `/config` to `PUID:PGID` (default `99:100`, Unraid's `nobody:users`). Then it runs MediaPeer as that user.
- MediaPeer's Tailscale sends no logs to Tailscale (`--no-logs-no-support`).
- The log says why your friend could not be reached.

### Changed

- MediaPeer refuses a `MEDIAPEER_SYNC_MINUTES` under 1.

### Known issues

- This image reports its version as `0.4.0`, in **Send feedback** and in your media server's list of devices, because its `package.json` still said `0.4.0`. Version 0.5.0-beta.2 reports its own version.

## 0.4.0 - 2026-12-12

The first tagged version. It ran on a test bed only, without a container. Earlier work has no tags. It is summed up here.

- Pairing with a friend by one code that you type, and a sync of both catalogs.
- Pointer files (`.strm`) for your friend's titles in MediaPeer's own folders, added to your Movies and TV libraries. A pointer plays by streaming your friend's file through both MediaPeers.
- A hidden `mediapeer` user on your media server, which is not an administrator, and MediaPeer's own API key. Your friend gets only the libraries you share.
- Saved copies of the titles someone hearted or is watching: copied, checked, and resumed after a stop. Hearts, played state, and position carry over to the copy. Copies can go to Radarr and Sonarr. Ask mode copies nothing and asks "Get it back?" after your friend removes a title.
- The admin page: setup, Home, your friend's library, Kept safe, Sharing, and Settings. It has one admin login, Move for your friend's titles, and a check of hearts and watching every minute.
- **Send feedback** opens a GitHub issue with the form filled in. Its details leave out names, addresses, and keys.

[Unreleased]: https://github.com/scottie8392/mediapeer-app/compare/v0.5.0-beta.8...HEAD
[0.5.0-beta.8]: https://github.com/scottie8392/mediapeer-app/compare/v0.5.0-beta.7...v0.5.0-beta.8
[0.5.0-beta.7]: https://github.com/scottie8392/mediapeer-app/compare/v0.5.0-beta.6...v0.5.0-beta.7
[0.5.0-beta.6]: https://github.com/scottie8392/mediapeer-app/compare/v0.5.0-beta.5...v0.5.0-beta.6
[0.5.0-beta.5]: https://github.com/scottie8392/mediapeer-app/compare/v0.5.0-beta.4...v0.5.0-beta.5
[0.5.0-beta.4]: https://github.com/scottie8392/mediapeer-app/compare/v0.5.0-beta.3...v0.5.0-beta.4
[0.5.0-beta.3]: https://github.com/scottie8392/mediapeer-app/tree/v0.5.0-beta.3
