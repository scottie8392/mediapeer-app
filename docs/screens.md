# The screens and the admin API behind them

The page is MediaPeer's web UI. This file is the design of each screen and the admin API it calls, kept with the code.

## Goal

The admin page (`createAdminApp`, `GET /`) is the MediaPeer web UI: a first-run setup wizard, then Home, the friend's library, Kept safe, Sharing and Settings. Every control does the real thing through the admin API. A control with nothing behind it yet is **left out**, never shown as a dummy.

## What is in, what waits

| Prototype part | Built | Why |
|---|---|---|
| Setup: welcome, find the media server, admin sign-in, what your friend can see | In | APIs exist (`/api/setup/*`); "find" is new |
| Setup: connect with a friend (I have a code / I'm first) | In | `/api/pair/*` exist |
| Setup: checks after pairing | In, from the first sync (friend answered, what they share) | Link speed test waits |
| Setup: how titles show (mixed into which of my libraries) + Ready to add + Add | In: pick the Movies and TV library, see real counts, **Add** = write mode | "Their own libraries" needs library creation: later |
| Setup: Sign in with Tailscale, rules check | Waits for the container step | Tailscale is not in the process yet |
| Home: friend online, counts, Kept safe count, Saved for you, Health | In | From the store |
| Home: Get it back? (Ask mode) | In | `/api/asks` exists |
| Friend's library: posters, search, genre, decade, family-friendly, sort, Save with size, room on the server | In | Posters through a new peer image route; genres/ratings added to the catalog read |
| Friend's library: Save episodes of a show | In: whole show or one season | New body on `POST /api/saves` |
| Friend's library: disc images "Save to watch" | Waits | Disc images have no pointer, and Save needs one |
| Kept safe: list, copy state, "asks once before the first copy" | In: the yes turns on Copy right away | `save.enabled` |
| Where titles show: placement, preview | In as the setup step, and in Settings with **Move** | `POST /api/titles/move` |
| Where titles show: who sees them, Recently added toggle, hide when offline | Waits | Not built in the backend |
| Sharing: which of my libraries the friend sees | In | New `POST /api/sharing` |
| Sharing: when the friend copies from you (night / cap) | Waits | Not built |
| Settings: hearted, watching, who counts, copy right away, save or ask, disk limit, keep free, hand to Radarr/Sonarr | In | `/api/settings` |
| Settings: copies at night, copies go to separate folder, Tailscale key, unpair | Waits | Not built |
| Settings: Remove everything | In as "Take {friend}'s titles out of my {server}" (unhook) | Removing the user and the pairing is not built |

## The admin API the page uses

Everything is JSON. Every `POST` must send `content-type: application/json`; any other `POST` answers 415. A request whose `Origin` header names a different host than its `Host` header answers 403. (Both stop another web site in the same browser from driving the admin API.)

Then the login gate, in this order:

1. With `access.tailscaleOnly` on, a caller outside 100.64.0.0/10, fd7a:115c:a1e0::/48 and loopback (IPv4-mapped forms included) gets 403 `{ error: "This page only opens over Tailscale." }` for everything, the page included.
2. Without a session cookie (`mp_session`) or the command's token (`Authorization: Bearer <MEDIAPEER_DATA/admin-token>`), everything answers 401 `{ error: "Log in first.", login: true }`, except `GET /`, `GET /web/*`, `GET /api/auth`, `POST /api/auth/setup`, `POST /api/auth/login` and `POST /api/auth/logout`. An unknown path answers 401 too.
3. `POST /api/auth/login` and `POST /api/auth/password` during a wait after wrong passwords answer 429 `{ error: "Too many tries. Wait N seconds." }` with `Retry-After: N`.

### `GET /api/view`: everything every screen shows except the library

```ts
type View = {
  me: { name: string };                       // config.name
  server:
    | { state: 'needs-server' }
    | { state: 'linked'; kind: 'emby' | 'jellyfin'; url: string; sharedLibraryIds: string[] };
  friend:
    | { state: 'unpaired' }
    | { state: 'waiting'; expiresAt: string }  // a code is out; the code itself is only in the POST /api/pair/code answer
    | { state: 'paired'; name: string; online: boolean | null };  // null: no sync has asked yet
  lastSync: { at: string; ok: boolean; problems: string[] } | null;  // problems: plain sentences, empty when ok
  titles: {
    writing: boolean;                          // writeMode.state === 'writing'
    movieLibraryId?: string; tvLibraryId?: string;
    movies: number; shows: number; episodes: number;  // friend titles you lack (dry-run counts; shows = distinct series)
  };
  saving: {
    folderSet: boolean;                        // config.saves present
    settings: SaveSettings;                    // as GET /api/settings
    usedBytes: number;                         // Saved copies: bytes of copies MediaPeer holds (saved, or on their way out; not handed over)
    disk?: { size: number; free: number };     // statfs of the save folder
    roomBytes?: number;                        // Can still save; present exactly when disk is
    stoppedBy?: 'limit' | 'floor' | 'unlimited-floor';  // the cap that sets roomBytes; present exactly when disk is
    typical?: { movieBytes?: number; episodeBytes?: number };  // median size of the friend's movies / episodes; absent when unknown
  };
  protect: ProtectSettings;
  arr: { radarr: ArrState; sonarr: ArrState };
  access: { tailscaleOnly: boolean };          // the "Only open this page over Tailscale" switch
  kept: KeptRow[];                             // copies newest first, then protected titles with no copy, by title
  better: { itemKey: string; title: string; episode?: string; from: FriendId; at: string; saved?: true }[];  // Home's Better copy now (below)
  keptSeasons: Record<string, { season: number; episodes: number }[]>;  // by showKey of the episodes in kept
  asks: Ask[];                                 // open and failed only, newest first (domain type)
};
type ArrState = { state: 'set-up' | 'not-set-up'; url?: string; version?: string };  // never the API key
type KeptRow = {
  itemKey: string; title: string;              // "Up (2009)" or "Lost (2004) - S01E01"
  reasons: Reason[];                           // empty: you saved it yourself, or it is kept for good
  kind: 'forever' | 'hearted' | 'watching';    // what the copy is for; for a row with no copy, what one would be
  goesWhen: string;                            // when MediaPeer removes it, in the page's words (below)
  copy: Exclude<SaveStatus, { state: 'removing' }> | { state: 'none' };  // domain SaveStatus
  release: 'yes' | 'hearted' | 'managed';      // what Stream instead can do (below)
} & (
  | { showKey: string; show: string; season: number; episode: number }  // an episode: "show:tvdb:73739", "Lost (2004)", 1, 1
  | {}                                                                   // a movie has none of the four
);
```

- **roomBytes** is min(limit − usedBytes, free − freeFloor × size), never below 0; with no limit (Unlimited), free − freeFloor × size. **stoppedBy** names the smaller: `'limit'` (the most space copies may use; also when the two are equal), `'floor'` (the space always kept empty), `'unlimited-floor'` (no limit set, so only the space kept empty).
- **kind** and **goesWhen**: `forever` is a copy you saved from the friend's library, one handed to Radarr or Sonarr, or one MediaPeer kept for good on its own; `hearted` and `watching` are copies made because someone hearted or is watching the title (both reasons: `hearted`). goesWhen is one of: "Yours to keep"; "Yours to keep: Sam no longer has it" (the friend's name, capitalized); "Yours to keep: its file was changed outside MediaPeer"; "Removed when you un-heart it"; "Removed when you un-heart it and finish it"; "Removed after you finish it, or after 30 days without playing". kind is worked out from the record each time (`by`, `keptBecause`, the state and `reasons`), not stored.
- **release**: `'managed'` when Radarr or Sonarr has the copy (`copy.state: 'handed-over'`); `'hearted'` while a heart keeps the title (reasons include `hearted`, or kind `hearted`); else `'yes'`. On a row with `copy.state: 'none'` there is nothing to remove whatever it says. `'yes'` means the call may be tried; the call itself checks the heart, the file and the friend again.
- **better**: the titles in kept whose copy was tagged Lower quality and is not any more, newest first (`quality.ts`, `betterCopies`). Each sync compares its plan with the last one: a pointer whose item had `lowerQuality` and has none now is a better copy, because the owner's Radarr or Sonarr replaced the file or another member's better copy came; `from` is whose copy it is now, `episode` "S01E02" for an episode. Kept 14 days (`store.betterCopies`), and dropped sooner when the title is tagged again or its pointer goes. `saved`: you hold a copy of your own, which is the earlier one. Home shows them in one **Better copy now** card, a show's episodes on one line, five lines at most.
- **quality.upgrading** (added by `GET /api/view`, `src/upgrading.ts`; owner, 2026-12-21): whether your Radarr and Sonarr (`you`), and each friend's (`friends`, by id), keep upgrading, as last read: per app, the profiles in use with upgrades off or no cutoff, how many of its titles with a file it monitors, its indexers with RSS on and its RSS sync interval. Each member reads their own once a day (and at once when an app is connected or removed, and on **Check again**) with GETs only, through the TRaSH client given nothing it may write, and sends it with the catalog (`Catalog.upgrading`). `null`: not known (a friend's MediaPeer from before 0.5.0-beta.18). Sharing has an **Upgrading** card: one row per member, you first, **Upgrading: on** or **Upgrading: off** with what is off in plain words ("Upgrades are off in Radarr's HD-1080p. Radarr's RSS sync is off."); an app monitoring under 90% of its titles counts as off. The Quality tab's **What your friends see** card says the same of yours.
- **A copy on its way back to streaming** (state `removing` in `GET /api/saves`) has no row in kept, and the library shows its title with `copy: 'none'`: the title streams from the friend again.
- **typical** is the median over the friend's titles whose size is known, each title once: the size the friend's server sent for a movie on the page (`shownPointers`), and the real size of every copy saved from the friend (saved, handed over, or the total of one being copied). Neither server sends sizes in the catalog read (see the library below), so before the first saved copy it is usually absent, and episodes have a size only from saved copies.
- **keptSeasons**: for each show among the kept episodes, the seasons the friend has now, from the friend's catalog: how many episode files each season has (one per episode number; a second version of an episode counts once). Specials (season 0) are left out, as MediaPeer never points at them. A show the friend no longer has, or no catalog yet, has no key.

### `GET /api/library`: the friend's titles you lack

```ts
type Library = { friend: string; movies: LibMovie[]; shows: LibShow[] };
type LibMovie = {
  key: string;                // pointer itemKey, e.g. "movie:tmdb:603"
  title: string; year?: number; added: string;
  sizeBytes?: number;         // the friend's file, when their server says; Emby 4.10 and Jellyfin 12.4 do not without MediaSources
  genres?: string[]; rating?: number; officialRating?: string;
  copy: Exclude<SaveStatus['state'], 'removing'> | 'none';  // a copy on its way out shows as none
};
type LibShow = {
  key: string;                // "show:tvdb:78490" (first of tvdb, tmdb, imdb the series has)
  title: string; year?: number; added: string;  // newest episode's date
  seasons: { season: number; episodes: number }[];  // episodes you lack, per season (no sizes: see below)
  genres?: string[]; rating?: number; officialRating?: string;
  savedEpisodes: number;      // episodes with a SaveRecord
};
```

Genres, rating (CommunityRating) and officialRating (age rating) come from the friend's catalog, so they appear only once both MediaPeers run this version. The page treats them as optional. They are read for movies and series only and sent once per show (`Catalog.shows`), not on each of 20,000 episodes. Episode sizes are not read: both servers send a file size only inside MediaSources, 1 to 10 KB an item (measured 2026-12-11), so a season has no size.

### `GET /api/poster/<key>`: a poster for a movie key or a show key

The admin listener asks the friend's MediaPeer `GET /api/peer/image/<key>` (pairing token), which looks the key up in its shared index and streams `Images/Primary` (about 300 px wide) from its own server. Only titles in the libraries the friend shares. 404 when there is no poster (Emby answers 500 for that, Jellyfin 404; both become 404) or the key is not shared; 503 when the friend's MediaPeer does not answer. The page shows the title on a plain tile for either. `cache-control: max-age=86400` on a poster only. A change in `POST /api/sharing` takes effect at once: the index is built again before the next poster or play.

### Actions

| Call | Body | Does |
|---|---|---|
| `POST /api/setup/find` | `{}` | Tries `MEDIAPEER_SERVER_URL`, then `http://host.docker.internal:8096`, `http://172.17.0.1:8096`, `http://127.0.0.1:8096`, and the same hosts as `https://…:8920`, all at once, 2 s each; answers `{ found: [{ kind, url, name, version }] }` from each server's public info, one entry per server Id. Jellyfin says `ProductName: "Jellyfin Server"`; Emby sends no ProductName |
| `POST /api/setup/libraries` | login (exists) | Your libraries with ids |
| `POST /api/setup/server` | login + `sharedLibraryIds` (exists) | Makes the hidden user, links |
| `GET /api/libraries` | | Every movie, TV and mixed library on your server, read with MediaPeer's own API key (the service user sees only what is shared, plus libraries it needs to know what you own): `[{ id, name, collectionType? }]`. 409 before linking |
| `POST /api/sharing` | `{ sharedLibraryIds }`, nothing else | Changes what the friend sees; each id must be one of `GET /api/libraries`, else 400. Sets the service user's folders without touching its password. Answers `{ sharedLibraryIds }` |
| `GET /api/users` | | Your server's people: `[{ id, name, admin }]`, without the service user. 409 before linking |
| `POST /api/pair/code`, `/api/pair/redeem` | (exist) | |
| `POST /api/sync` | (exists) | |
| `POST /api/write-mode` | (exists) | Add the friend's titles |
| `POST /api/unhook` | (exists) | Take them out |
| `POST /api/titles/move` | `{ movieLibraryId, tvLibraryId }`, nothing else | Moves MediaPeer's Movies and TV folders (pointers, and saved copies when that folder is set) into the chosen libraries. Each folder goes into its new library before it leaves every other one, so a stop halfway leaves the titles showing and asking again finishes. Keeps `onlyKeys`; the libraries left get a files-changed scan and the new ones a folder-added scan (written down first, so the next sync does them after a stop). Runs in `loop.serial`. Answers `{ movieLibraryId, tvLibraryId }`. The same ids again change nothing and scan nothing. 400 when `movieLibraryId` is not a `movies` library or `tvLibraryId` not a `tvshows` library in `GET /api/libraries`, or for any other shape; 409 before the friend's titles are added (not writing) or before linking |
| `POST /api/saves` | `{ itemKey }` (exists) or `{ showKey, season? }` | Save a movie, a whole show, or one season; answers the record for `itemKey`, `{ queued: n }` for a show: the episodes this call put in the queue (new, or failed before). Saved here, a copy is kept for good (`by: 'manual'`), and a copy on its way out stays (back to `saved`). 404 when no pointer matches (so a hearted or watched copy whose pointer has gone cannot be made kept for good from the page yet); 400 for any other shape or a season that is not a whole number ≥ 0 |
| `POST /api/saves/release` | `{ key }`: a movie or episode key, or a `show:` key with an optional `season` | Stream instead. Lets each copy under the key that may go back to streaming go: marks it `removing` (no longer kept for good) and keeps a release (`releasedAt`, the position then), then forces a quick run, which asks the friend again and removes it. Runs in `loop.serial`. Answers 200 `{ releasing: string[] }` when at least one copy goes. Refused with nothing changed: 404 no copy in MediaPeer's folder under the key; 409 "Radarr manages this one." (or Sonarr), "Un-heart it to let it go.", "Its file was changed outside MediaPeer, so the copy stays.", "Sam no longer has it, so the copy stays." (the friend's MediaPeer answered without the title), and 409 when no save folder, linked server or paired friend; 503 "Sam's MediaPeer did not answer, so the copy stays for now."; 400 another shape. For a show or season some copies may go while others are refused; the answer lists the ones going |
| `POST /api/asks` | (exists) | |
| `GET/POST /api/settings` | (exist); adds `access: { tailscaleOnly }` | Turning `tailscaleOnly` on from an address it would refuse answers 409 `{ error: "Open this page over Tailscale first, then turn this on." }` and changes nothing |
| `GET /api/auth` | | `{ state: 'setup' }` (no login yet), `{ state: 'login' }` (no session), or `{ state: 'in', user }` |
| `POST /api/auth/setup` | `{ user, password }` | Only while no login exists, else 409. Password at least 10 characters, user 1 to 64 (400 otherwise). Logs in: answers `{ state: 'in', user }` and sets the cookie |
| `POST /api/auth/login` | `{ user, password }` | `{ state: 'in', user }` and the cookie; a wrong pair 401 `{ error, login: true }`; 409 before setup |
| `POST /api/auth/logout` | | Ends this session and clears the cookie: `{ state: 'login' }` |
| `POST /api/auth/password` | `{ current, password }` | A wrong `current` answers 403 (not 401, so the page stays); ends every other session: `{ state: 'in', user }` |
| `POST /api/auth/reset` | | Only with the command's token (`mediapeer reset-login`), else 403. Deletes the login and every session: `{ state: 'setup' }` |
| `POST /api/arr/find` | `{ which: 'radarr' \| 'sonarr' }` | `{ found: string[] }`: the usual addresses that answer `GET /ping` within 1.5 s. `/ping` needs no key and both apps answer it, so Sonarr's address can show up for Radarr; connect tells them apart |
| `POST /api/arr/connect` | `{ which, url, key, saveRootOnArr? }` | 200 `{ ok: true, arr: ArrState }` once the key works, the app is `which`, and it sees the saves folder (`saveRootOnArr`, else the one kept, else MediaPeer's own; one path for both apps, kept when given). Else 400 `{ ok: false, error }`, saving nothing; when only the folder failed, `{ ok: false, error, needs: 'saveRootOnArr', path }` with `path` the folder it checked. Errors: "Nothing answered at that address.", "Radarr said the API key is wrong.", "That address is Sonarr, not Radarr.", "That address answered, but not as Radarr.", "Radarr can't see MediaPeer's saves folder at /x." |
| `POST /api/arr/remove` | `{ which }` | Forgets it: `{ ok: true, arr: { state: 'not-set-up' } }`. Copies already handed over stay |
| `GET /api/feedback/details` | | Send feedback (docs/feedback.md): `{ repo, details }`, the GitHub repository for new issues and the details block, built from an allow-list with the last sync's problem sentences scrubbed. Behind the login like every route here |

## Copies going back to streaming

The server side of the three kinds of copy: kept for good, kept while hearted, and kept until watched. `src/keeper.ts` holds the rule as one pure planner, `planKeep` (records, what the users do with each title, the friend's keys when it answered, each file as found → `{ update, forever, remove, forget }`); `src/sync.ts` applies it.

- **What keeps a copy.** Hearted by a counted user, on the copy or its pointer (Emby shows the two as one item until the pointer is scanned out); or kept for watching until that movie or episode is played. A show being watched keeps an episode not yet played, never a played one, and pulls no played episode either, so a finished episode is not copied again. Kept safe says so on such an episode: "Watched · streams from <friend>", and its season counts it as watched (the sync keeps the played episodes it read in `playedEpisodes`). Settings' hearts and watching switches only stop new copies; they never remove one.
- **Not judged.** Kept-for-good copies; copies not made yet; a copy the server does not list yet; a title whose users' data is still on its way from one item to another.
- **Two syncs.** The sync that finds nothing keeps a copy marks it `removing` and deletes nothing; MediaPeer syncs again a second later. That sync writes the pointer back, keeps each user's heart, position and played state from the copy (the same carry as saving), looks at the file one last time, deletes it and its folders left empty (never Movies or TV, never a folder holding another copy), forgets the record and scans the library. The pointer item gets every user's data from the copy once the server lists it, and the title is not judged until then. That carry is exact: the heart as it was on the copy, on or off, and no resume position the copy did not have. Jellyfin 12.4 makes an item's id from its path, so the pointer comes back as the very item it was before the copy, with the heart it had then; without the exact carry the title was copied again at once (measured 2026-12-12, test/integration/offload.test.ts). Emby 4.10 gives it a new item.
- **Kept for good instead.** The friend answered and no longer lists the title (`keptBecause: 'friend-lost'`), or the file is not the one MediaPeer wrote: another size, another modified second, a link, a folder, or a link among the folders above it (`keptBecause: 'file-changed'`). Such a copy is never removed and is handed to Radarr or Sonarr when hand-over is on.
- **Waits.** No answer from the friend this sync: nothing is decided, and a removal already decided goes back to `saved`. The pointer cannot be written, or the users' data cannot be read: the copy stays `removing` and the next sync tries again. A Save on the page in between keeps it for good.
- **After a stop.** A copy marked `removing` whose file is gone (deleted just before the stop) is forgotten and its library scanned; one whose file is there is judged again and finishes.
- Copies saved before this version have no recorded modified time: the first sync records the file's time when its size matches.

## Never under a player

While any player on the media server plays a title MediaPeer holds (its pointer or its saved copy, for any user), nothing about that title's items changes until the player stops (`src/playing.ts`): a copy that comes in whole waits beside its place (its part file) and lands at the first round after the stop, with nothing fetched again; the pointer stays though the copy is yours; a copy going back to streaming, or to Radarr or Sonarr, waits. Each sync reads `GET /Sessions` (every `NowPlayingItem` and its `PlayState.MediaSourceId`) and the paths of those items once, before anything is swapped; the saver reads them again just before a copy lands. When the server can't say, nothing is swapped that round. The data carried from the pointer to the copy is read at the swap, after the stop, so it holds what the player recorded at the end.

Why (owner, 2026-12-20, "What About Bob?"): watched from the friend's stream, saved while it played, the copy was scanned in about 15 minutes in and the pointer taken away under the player. At the end Emby said the title was no longer available, it resumed at 15 minutes, and Kept safe said "Until watched". Measured 2026-12-21 on both test servers (`test/servers/README.md`, "A player part way through"): an item that goes while it plays answers the end of play with 500 and its next look with 404, so the end is recorded nowhere; and Jellyfin records nothing more of a play once a second item of the same title appears beside it. `test/integration/playing.test.ts` plays the pointer, saves the copy, stops at the end, and checks the title shows played on both servers.

## Closing the loop: Stream instead and 30 days without playing

The server side of Stream instead and of half-watched copies that expire. Every removal rule above holds for both ways out.

- **Stream instead** is `POST /api/saves/release` (above). A title let go keeps a release (`store.releases`: item key, `releasedAt`, the furthest position any counted user had then). While it stands, watching never wants the title again (`protector.applyReleases` marks its care `released`), so the pointer coming back part-watched is not copied back. It ends, and is forgotten, when a counted user hearts the title or plays on past that position; the next sync then copies it as usual. The quick check's fingerprint has no positions, so playing on is noticed by the next full sync (15 minutes), or at once with anything else that changes the fingerprint.
- **30 days without playing.** A copy kept for watching that nobody counted played for 30 days goes back to streaming, by the same two steps. The last-played date is read for the copy's items (the copy and its pointer path), the latest of all counted users; never played counts from `savedAt`. A part-watched item last played more than 30 days ago no longer counts as watching anywhere, so it is not copied again either.
- **Checked again at removal time.** A copy marked `removing` goes only when, read again just before the removal, nothing keeps it (`keeper.keepReasons` with the reasons it had): marked played and then unmarked, it stays. If that read fails, nothing goes this time. A removing record keeps the reasons it had, so the check knows it was kept until watched.

## Acting on hearts and watching within a minute

How MediaPeer acts on a heart or a play within about a minute. The full sync still runs every 15 minutes and is the only thing that reads the friend's whole catalog.

- **The quick check.** A second timer in the sync loop, every `MEDIAPEER_QUICK_SECONDS` (default 60, 0 = off). It reads only the own server: for each counted user, hearts (`Filters=IsFavorite`), part-watched items (`IsResumable`) and the latest 500 played episodes, plus `/Users` when Settings names no one. `protector.fingerprint` turns that read into one string: item ids, and each played episode's last-played date. It changes with a heart, an un-heart, a title started and a title played; a position moving inside a part-watched title does not change it. Every sync's care step stores the fingerprint of the read it acted on (`careSeen`): a title whose users' data is still on its way from one item to another is not judged, so its items are left out, and the quick check runs again while someone hearts, watches or plays one of them. The quick check compares, and when they match it does nothing else: no writes, no call to the friend.
- **When it changed.** A quick run: the sync's steps with the last friend catalog for planning (pointers, carries, hand-over, removal, protect, save, keep), without the friend's catalog and without the asks about titles the friend lost (those need the whole catalog). It reads the own catalog again for item ids. It does not become the page's "Last sync".
- **Never at once.** Quick checks queue in the same lane as syncs (`serial`). A quick check waiting is joined, and none is queued behind a sync that has not started yet: that sync does all of it.
- **Removal safety.** A quick run asks the friend's MediaPeer `POST /api/peer/has` about only the titles it must decide: at the start, the copies already marked `removing`; in the keep step, the copies nothing keeps any more. Each title is asked about once a run, and a friend that did not answer is not asked again that run. The answer is three-way (`keeper.FriendSays`): yes lets a copy go; no keeps it for good (`keptBecause: 'friend-lost'`); no answer (offline, or a MediaPeer from before this call, which answers 404) changes nothing and calls off a removal already decided, so the next full sync decides again. A full sync answers from the catalog it just read, as before. The other removal rules are unchanged.
- **Two runs.** The quick run that finds nothing keeps a copy marks it `removing`; a forced quick run a second later asks again and removes it.
- **Measured 2026-12-12** (`test/integration/quick.test.ts`, one run each, Emby 4.10.2.0 / Jellyfin 12.4.0 test servers, fake friend):

  | | every 10 s | every 60 s (default) |
  |---|---|---|
  | Quick check, nothing changed (the own server read) | Emby 19–25 ms, Jellyfin 89–104 ms | Emby 15–36 ms, Jellyfin 91–102 ms |
  | Heart → copy starts | Emby 8.9 s, Jellyfin 6.4 s | Emby 59.2 s, Jellyfin 56.2 s |
  | Un-heart → copy gone, pointer back | Emby 10.0 s, Jellyfin 8.8 s | Emby 60.1 s, Jellyfin 59.1 s |

  The wait for the next tick sets these: a heart lands at a random point of the interval. A quick run that acts also reads the own catalog again (for item ids); on the test servers that is under a second, on a large library it adds that read's time once per change.
- **`POST /api/peer/has`** (peer listener, pairing token as for the catalog): body `{ keys: string[] }`, up to 1,000 movie or episode keys; answer `{ has: string[] }`, the keys asked about that are in the shared libraries now. Each key is looked up in the shared index (the catalog last sent to the friend), and the item must still be listed by the server (`GET /Items?Ids=…`, asked the way the catalog is read). A key not found, or whose item is gone (deleted, or a new id after a rescan or a Radarr upgrade), is looked up once more in a fresh read of the catalog. 401 without the pairing token, 400 for another body, 503 with no server linked.

## The page

Static files in `web/` (`index.html`, `app.js`, `style.css`, fonts), served by the admin listener at `/` and `/web/*`. No build step, no npm dependency.

**Long lists** (owner, 2026-12-21): any list on any tab shows its first 50, a search box and **Show 50 more** (with "50 of 19,000"), so no tab ever draws thousands of rows. `web/ui.js` `longList` does it for Kept safe, each long season of an open show, Recently removed and a removed show's episodes; the Library's poster grid does the same with its own search (`PAGE` 50). A list of 50 or fewer draws whole, with no box. What is typed, and how far a list shows, stay while the page redraws (`s.lists`, by the list's key). The look is the prototype's Ember CSS. Sora is vendored as a woff2 file (SIL Open Font License), never fetched from Google: a self-hosted app makes no calls out.

Which screen shows is derived from `GET /api/view`, never from a flag of its own:

| Server state | Shows |
|---|---|
| `server.state === 'needs-server'` | Wizard: welcome, your media server, what your friend can see |
| linked, friend `unpaired` | Wizard: connect with a friend |
| linked, friend `waiting` | App, Home says "Waiting for your friend" (Make a new code) |
| paired, `titles.writing === false` | Wizard: checks, where titles go, Ready to add |
| paired and writing | App |

Render functions are pure (`view → HTML string`) in a module the unit tests import under Node. Every text uses the server's real name (Emby or Jellyfin) and the friend's real name.

## Kept safe tells the whole story

The owner, 2026-12-19: a season chip such as "Season 1 · 13/14" reads as "Yikes, something's wrong" when the missing one was simply watched and removed; and "having progress bars for copying would be nice too." Kept safe must never look broken when it works as intended.

### Copies in progress

- The saver keeps, in memory, the copy under way (`CopyProgress`: bytes written of total, and bytes a second over the last 10 s) and the copies that landed since its queue was last empty (`SaverReport`). The view reads that on each poll, never a file; the record in the store still gets its checkpoint every 5 s, for a restart.
- A `kept` row copying has `copy: { state: 'copying', bytes, total?, bytesPerSec? }`. `copyRun: { all, shows } | null` adds up the run: `{ copies, landed, bytes, total?, estimated, bytesPerSec? }`, where a queued copy counts the typical size of its kind (or, with none yet, the copy under way's when it is of that kind), and `total` is absent while a size can't be told. The bar fills by bytes when `total` is there, else by copies done.
- The page reads the view every 3 s while `copyRun` is there, on Home and Kept safe.

### Every episode's state

- `otherEpisodes` (episodes.ts) lists, per show in `kept`, the episodes no copy is kept of: `NotKept = yours | streams { from } | missing`. Kept episodes stay in `kept`, the one place their copy is described, and the page puts the two together by season and episode. A kept copy beats your own file, which beats a pointer.
- Missing: MediaPeer knows only the episodes some server has, so a number is missing when it lies between 1 and the last episode anyone has in that season (two-part files and kept copies count) and no server has it. Emby and Jellyfin only list the files they hold, so an episode after the last one held can't be told from a season that ended: it is never called missing. Before the first plan nothing is. Specials are left out, as MediaPeer never points at them. A friend's disc-image episode, never pointed at, counts as missing.
- The plan and your catalog change only at a sync, as new objects, so each is grouped by show once (a WeakMap) and each poll reads only the kept shows' episodes.
- Each season's chip counts in words, in a fixed order (saved, copying, waiting to copy, waiting for space, copy failed, not copied, streaming, in your library, missing), and "all saved" when one word covers every episode. Its colour is the most pressing kept copy's; a season with nothing kept is grey. Missing never colours a chip: it is not MediaPeer's fault, and not a copy that went wrong.
- An open show lists each season with the same words, then every episode. A season whose episodes all stream or are yours is its heading only: a 30-season show with one kept episode would otherwise list hundreds of rows saying the same thing.

### Recently removed

- `RemovedWhy = watched | unplayed | stream-instead | unhearted`. The keeper knows which reason ended when it marks a copy `removing` (`endedBy`: Stream instead first; then, for a copy kept for watching, played or 30 days unplayed; else the heart went), and Stream instead marks its own. The reason rides on the `removing` status until the file is gone, then `Removed = { itemKey, relPath, why, removedAt }` goes in a table of its own, one row per title, and the next full sync past 30 days lets it go. A stop between the delete and the record is caught by the run that forgets the record.
- In `otherEpisodes`, `removed` beats `yours`: the catalog your server sent before the removal still lists the copy until the next sync. Its `from` is the plan's pointer, empty until the pointer is back. A title kept again has no row.
- On the page, a removed episode of a show still on Kept safe is on that show's card ("Watched, streams from Alex · Dec 9"; the chip "1 watched"). The card **Recently removed** lists removed movies and the shows with nothing kept now, a show's episodes folded into one row.
- Going back to 0.5.0-beta.8: beta 8 never opens the `removed` table, and reads a `removing` status with `why` as one without. `scripts/upgrade/check.ts` writes a row before the rollback opens the store.

### 4K: 1080p on the way, or Streams only

With **Save 4K copies to my box** off (Settings, the drive space card; off unless turned on, owner, 2026-12-21), a kept title with no copy that only friends' 4K copies have carries `uhd` (`view.ts`, `only4k`): `asked` with Radarr's or Sonarr's words ("1080p on the way. Radarr is getting it.", amber, Waiting), `failed` with the error ("Streams only (4K). MediaPeer couldn't ask for 1080p: …"), else `streams` ("Streams only (4K)"). Only a watch asks; a heart alone streams. The Settings ? says: 4K always streams; off, MediaPeer saves a friend's 1080p copy instead, and when nobody has one, asks your Radarr or Sonarr for 1080p of a title you're watching; on, it saves 4K copies too, about four times the space.

### Fill with Sonarr

- A missing episode carries the `itemKey` it would have. Fill with Sonarr is a yes to "Get it back?" without the Ask: `fills.ts` checks the episode is missing now (the same `otherEpisodes` the page reads, built from the store) and that Sonarr is set up, then calls `getBackFrom`. What Sonarr said goes in `Fill = { itemKey, askedAt } & (asked { note } | failed { error })`, one per episode, kept until the episode stops being missing or 7 days pass.
- The row: a button while nothing was asked; "Sonarr is looking for it · asked Dec 11" and nothing to press after a yes; Sonarr's own words and Try again after a no; without Sonarr, a link to Settings. Missing still never colours a chip.
- Fill gaps with Sonarr (`save.fillGaps`, off): each full sync asks for up to 20, only for shows someone hearts or is watching. A show you saved for good may have gaps you chose; its row still has the button. The switch sits under the Radarr/Sonarr chips and their form, greyed until Sonarr is set up.

