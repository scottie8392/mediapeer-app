# Contributing

MediaPeer is a beta for two friends on Unraid. Before a large change, open an issue so we can agree on it first. To report a security problem, follow [SECURITY.md](SECURITY.md) instead.

## Run it

You need Node 22.18 or later. MediaPeer has no npm dependencies, so there is nothing to install. Node runs the TypeScript in `src/` directly, so there is no build step. The page in `web/` is plain JavaScript that MediaPeer serves as it is.

| Command | What it does |
|---|---|
| `npm test` | Runs the unit tests and the page tests. |
| `npm run typecheck` | Checks types. It fetches TypeScript through `npx` and adds nothing to the repo. |
| `npm start` | Starts MediaPeer: the admin page on port 8789 and the peer listener on port 8788. Its data goes in `./data`. |
| `npm run test:integration` | Runs the tests against throwaway Emby, Jellyfin, Radarr, Sonarr, and Headscale servers. |

The integration tests need no Docker. `test/servers/up.sh` sets up each throwaway server from its official release, checksummed, and runs it as a plain process fenced off from your network. [test/servers/README.md](test/servers/README.md) says what each server holds and how the fence works. The tests need Linux and about 2.5 GB of disk for the downloaded servers. Their folders default to the maintainer's, so set `MEDIAPEER_TEST_CACHE`, `MEDIAPEER_STEP2_SCRATCH`, `MEDIAPEER_STEP3_SCRATCH` and `MEDIAPEER_CONTAINER_SCRATCH` to folders of your own on disk. They also need `browser-safe-herdr`, a memory cap from the maintainer's build box, so today they run only there.

The maintainer builds the Docker image from each release tag, starts it once as a smoke test, and pushes it to `ghcr.io/scottie8392/mediapeer`.

## Make a change

1. Make a branch from `main`.
2. Change the code and its tests together. A test checks what a user or a caller can see, not how the code does it.
3. Use made-up names, such as Alex and Sam, in code, tests, fixtures, and docs. Never use a real person's name, a real address, or a real key.
4. If what the page does changes, update `README.md`. If a command or a setting changes, update `docs/reference.md`. Add a line under **Unreleased** in `CHANGELOG.md`.
5. Run `npm test` and `npm run typecheck`. If you changed how MediaPeer talks to a media server, Radarr, Sonarr, or Tailscale, run `npm run test:integration` too.
6. Open a pull request against `main`. Each release replaces this repository's files with the maintainer's, so an accepted change is carried into the next release rather than merged here.

## Commit messages

Each commit is one change that passes `npm test` and `npm run typecheck` on its own.

- The subject says what changes, in plain words, with no period. For example: `Setup asks before taking over a user already named mediapeer`.
- A short prefix may name the part that changes, such as `Page:`, `Tests:`, or `Docs:`. For example: `Page: setup shows the user already named mediapeer and asks before using it`.
- The body says why, and what proves that the change works, such as the test that covers it or what a run on a real server showed.
