# Send feedback or a bug from the page (2026-12-12)

A way to send feedback or report a bug from the page.

## How it works

This is what self-hosted apps like Radarr and Sonarr do. MediaPeer sends nothing by itself. Reports go to the project's GitHub issues, in the user's own browser and under their own GitHub account, after they read exactly what will be sent. MediaPeer needs no server of its own, holds no keys, and makes no hidden calls.

- **Where it is.** A **Send feedback** link sits at the bottom of the sidebar, above the friend status pill, on every screen. It is also in the setup wizard, for when setup fails.
- **The dialog.**
  1. **What kind:** two choices, **Something's wrong** or **An idea**.
  2. **What happened / what you'd like:** one text box, required, at least 10 characters.
  3. **Include details to help fix it:** checked by default, only for Something's wrong. The details show right there in a read-only box, exactly as they will be sent.
  4. Buttons: **Open on GitHub** (primary) and Cancel. Under them: "Opens GitHub in a new tab with this filled in. You check it and press Submit there. You'll need a free GitHub account."
- **What Open on GitHub does.** It opens the repository's issue form, filled in, in a new tab (`rel="noopener"`): `https://github.com/<repo>/issues/new?template=bug_report.yml&title=…&what-happened=…&details=…` for Something's wrong, `?template=feature_request.yml&title=…&idea=…` for An idea. Each field is filled by its `id` in `.github/ISSUE_TEMPLATE`.
  - The title is the kind plus the first 60 characters of the text.
  - The text goes in the form's first box, and the details, if checked, in its Details box, which shows them as a code block.
  - The form sets the label (`bug` or `enhancement`). A `labels=` link would not work: GitHub answers 404 to it for anyone who may not label issues, which is everyone outside the repository.
  - If the URL would pass about 7,000 characters, the details are cut down first, then the text. The page says so.
  - Copy-to-clipboard fallback: a **Copy instead** link copies the same title and body, for someone without GitHub.
- **The repo.** It is a single constant `FEEDBACK_REPO = 'scottie8392/mediapeer-app'`, the public repository, overridable with `MEDIAPEER_FEEDBACK_REPO`. Anyone with a free GitHub account can file there. A repository set with `MEDIAPEER_FEEDBACK_REPO` needs the same two forms.

## Details block: no private data

The details are built on the server by `GET /api/feedback/details`, so the page can't add more than this list:

- MediaPeer version (package.json), Node version, OS platform
- media server kind and version, and each friend's server kind and version if known
- state words only:
  - linked or not
  - how many friends, and how many the last sync reached (online), did not reach (offline) or has not asked yet
  - write mode on or off
  - Radarr and Sonarr set up or not
  - quick check seconds
  - login on or off
  - Tailscale-only on or off
- last sync: when, how long it took, and its problem sentences, with addresses, paths, names and keys removed
- counts: titles shown, copies by kind, asks open

Never in it:

- names (the friend's, users', the server's)
- addresses or URLs, or folder paths
- API keys, tokens, passwords
- titles
- library names

The scrub replaces anything that looks like a URL, IP, path, key or token with `[removed]`. A test feeds sentences full of these and checks none survive. A second test builds the block from a full fixture store and checks that no store string outside the allow-list appears.

## As built (2026-12-12)

- **Route.** `GET /api/feedback/details` answers `{ repo, details }`; the repo comes from the server so `MEDIAPEER_FEEDBACK_REPO` reaches the page. A bad value stops `serve` with a usage error.
- **The block** (`src/feedback.ts`, `Facts` then `detailsText`): one fact per line, words, numbers and version numbers only. A version that is not shaped like one (`4.10.2.0`) shows as `unknown`. Times are UTC. "Last sync" says how long it took: sync results now record `tookMs`.
- **The scrub** first removes every string the store holds (walked generically with `Store.contents()`, so a field added later is covered too), plus this MediaPeer's name, host name, addresses and folders; names from 2 characters, anything else from 3, state words such as "saved" kept. Then patterns: `key=`/`token:`/`Bearer` values, quoted text, emails, item keys and IMDb ids, anything with a slash or backslash (paths and URLs), IPv6, IPv4, host:port, host names, long hex and long tokens. Control characters and backticks go; each sentence is one line of at most 300 characters; at most 8 sentences. Over-removal is the safe side: a title such as "Answer" also takes that word out of a sentence.
- **The link.** Open on GitHub is a real link (`<a target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">`), so no popup blocker stops it and GitHub never learns the page's own address. The title is cut at a word within its 60 characters. Past 7,000 characters the details lose lines from the end, then go, then the words are cut, and the page says which. A test reads the two forms and checks that the fields the link fills are there.
- **Changed from the plan above:** Copy instead copies the whole title and body, not the cut-down link's, so someone without GitHub loses nothing; the page says "Copy instead keeps all of it" when the link was cut. On a phone, where the sidebar is hidden, the Send feedback link ends each screen instead.
- **The draft** stays when the dialog is closed with ✕, Esc or a click outside, and through the page's own refreshes; Cancel drops it; Open on GitHub sends it and clears it.

## Done when

- **Tests:** the dialog renders and its states, the URL is built and cut down, the scrub and allow-list tests pass, and escaping holds.
- **Checks:** `npm test`, `npm run typecheck` and `npm run test:integration` pass.
- **Firefox:** a screenshot of the dialog with details shown, run through browser-safe-herdr.
- **Try-it:** one real report filed from a test page.
