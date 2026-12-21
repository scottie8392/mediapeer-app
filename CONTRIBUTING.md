# Contributing

MediaPeer is a Docker app (Unraid template included) for a group of friends, in beta. Before a large change, open an issue so we can agree on it first. To report a security problem, follow [SECURITY.md](SECURITY.md) instead.

## Run it

You need Node 22.18 or later. MediaPeer has no npm dependencies, so there is nothing to install. Node runs the TypeScript in `src/` directly, so there is no build step. The page in `web/` is plain JavaScript that MediaPeer serves as it is.

| Command | What it does |
|---|---|
| `npm test` | Runs the unit tests and the page tests. |
| `npm run typecheck` | Checks types. It fetches TypeScript through `npx` and adds nothing to the repo. |
| `npm start` | Starts MediaPeer: the admin page on port 8789 and the peer listener on port 8788. Its data goes in `./data`. |
| `npm run test:integration` | Runs the tests against throwaway Emby, Jellyfin, Radarr, Sonarr, and Headscale servers. |

The integration tests need no Docker. `test/servers/up.sh` sets up each throwaway server from its official release, checksummed, and runs it as a plain process fenced off from your network. [test/servers/README.md](test/servers/README.md) says what each server holds and how the fence works. The tests need Linux and about 2.5 GB of disk for the downloaded servers. Their folders default to the maintainer's, so set `MEDIAPEER_TEST_CACHE`, `MEDIAPEER_STEP2_SCRATCH`, `MEDIAPEER_STEP3_SCRATCH` and `MEDIAPEER_CONTAINER_SCRATCH` to folders of your own on disk. They also need `browser-safe-herdr`, a memory cap from the maintainer's build box, so today they run only there.

Every test run has a memory and time budget (`test/memcap.sh`): `npm test` may use 4 GB and 15 minutes, `npm run test:integration` 6 GB and 90 minutes. A run that passes its budget is stopped and fails red with a message, instead of growing until the machine stalls. To run one test file, run it the same way: `test/memcap.sh -- node --test test/unit/store.test.ts`. A job that really needs more raises it on purpose with `MEDIAPEER_TEST_MEM_MB`, `MEDIAPEER_TEST_SECS` or `MEDIAPEER_TEST_HEAP_MB`, and the raised budget shows in the output.

The maintainer builds the Docker image from each release tag, starts it once as a smoke test, and pushes it to `ghcr.io/scottie8392/mediapeer`.

## Release

The maintainer releases from the private repository. A release goes to the `beta` channel first and becomes `latest`, what testers run, only after it has run on real servers. [docs/reference.md](docs/reference.md), "Versions and update channels", says what each image tag is.

1. Run `npm test`, `npm run typecheck` and `npm run test:integration`.
   `test/integration/yourServerIsUntouched.test.ts` must pass before every release: it is the promise that installing, joining or leaving never deletes, renames or reorganizes a media server. It runs a whole life of MediaPeer on a throwaway Emby with Radarr and Sonarr and checks that every file there is byte-identical at its path, every library keeps its folders, and no heart or progress went down. A failure stops the release.
   `test/integration/presses.test.ts` must pass too: it is the promise that no press on the page leaves a person waiting. It walks setup, pairing, Add, Sync now and a group (start, join from an offer, invite, join by invite, leave) on a throwaway Jellyfin with Radarr, Sonarr and a local Headscale, and fails when any press takes over 5 seconds to show the next screen or a done state, or when work that runs behind a press shows no named step and moving seconds on the page, or goes 10 seconds without its step or count changing. It prints the time of every press. A failure stops the release.
2. Run `scripts/upgrade-test.sh`, the upgrade test (in the private repository only). It takes the previous release's code from its tag, has it fill a data folder like a long-running install, opens that with the new code, checks that nothing is lost and that no pointer would change, and opens it again with the previous release, as a rollback does. It takes about 10 seconds. `--large`, a library of 20,000 episodes, runs in CI before any image is pushed; on your own machine it needs `--here` too. A failed check stops the release.
3. Move the **Unreleased** entries in `CHANGELOG.md` under the new version, set `version` in `package.json`, commit, and tag the commit `v<version>`, such as `v0.6.0`. Version numbers are plain from 0.6.0 (0.6.0, 0.6.1, …); the 0 means before 1.0. Pushing the tag builds the image and pushes it as `<version>` and `beta`, never `latest`. Before tagging, `scripts/release-check.sh v<version>` must pass (version, dated changelog, no stale wording). After the public export, publish a GitHub release from the version's changelog notes, marked as a pre-release, then `scripts/release-check.sh v<version> --public` must pass: description, topics, the release page and its notes.
4. Export the tag to the public repository with `scripts/export-public.sh`, and push it there.
5. Update the maintainer's own server to `beta` and use it for a day. Then a friend's server.
6. When both run well, make it `latest`: in the repository's **Actions**, run **promote** with the version, such as `0.5.0-beta.9`. It points `latest` at that version's image. Then mark that version's GitHub release in the public repository as the latest release, not a pre-release. To take a bad stable version back, run **promote** with the version before.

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
