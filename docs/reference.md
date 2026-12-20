# MediaPeer reference

How MediaPeer works in detail: its commands, its settings, and what it does to your media server and your disk. To install it, follow the [README](../README.md). To run the tests or change the code, see [CONTRIBUTING.md](../CONTRIBUTING.md). [screens.md](screens.md) lists the admin API that the page calls.

## What runs in the container

- MediaPeer's Tailscale sends no logs to Tailscale (`--no-logs-no-support`). Tailscale's support then can't look into your machine.
- MediaPeer runs as the user and group that `PUID` and `PGID` name. Unset, they are 99 and 100, Unraid's `nobody:users`. `docker-compose.yml` sets 1000 and 1000, for you to change to the user that owns your movies and TV. `/config` holds its database and its Tailscale sign-in.
- On a Docker host other than Unraid, `docker-compose.yml` starts the image with the Unraid template's settings: the media share before `:/media`, `/config` in a `config` folder next to the file, ports 8788 and 8789, and the bridge network. It also points `host.docker.internal` at the host, where setup looks for your media server, Radarr and Sonarr.
- Your media server plays your friends' titles from `http://<the address you opened the page at>:8788`. If your media server can't reach that address, or you changed the host port 8788, set **Play address** (`MEDIAPEER_PLAY_BASE`) under **Show more settings**.
- Your friends reach only port 8788 of your MediaPeer, through Tailscale. The admin page refuses every connection that comes through Tailscale. Inside the container, `mediapeer` commands reach the page at `127.0.0.2` (from `/config/admin-url`): run them with `docker exec MediaPeer node src/cli.ts <command>`, or with `docker compose exec mediapeer node src/cli.ts <command>` in the folder of `docker-compose.yml`.
- **Tailscale auth key** (`MEDIAPEER_TAILSCALE_AUTHKEY`, optional) signs in without the page. Use a key without tags: a tagged machine can't reach a machine shared from another tailnet.
- [container.md](container.md) has the design of the image and the proofs behind it.

## Versions and update channels

The image is `ghcr.io/scottie8392/mediapeer`. Each version has three kinds of tag:

| Tag | Moves | What it is |
|---|---|---|
| `<version>`, such as `0.5.0-beta.8` | Never | That version. Pin it to stay on it, or to go back to it. |
| `beta` | With each release | The newest version, the day it is released. |
| `latest` | With each release, before 1.0 | The default of the Unraid template and `docker-compose.yml`. Before 1.0, every version is a beta and `latest` is the newest, the same image as `beta`. From 1.0, `latest` is the stable channel: a version without a `-` is stable as it is released, and a beta becomes stable by pointing `latest` at the very image `<version>` is, with the same digest, after it has run on real servers. |

From the version after 0.5.0-beta.8, MediaPeer keeps a list of friends. Its first start makes your friend the first one, with the same name, address and tokens, and their catalog file theirs, before it answers anything. Each time the friends change, it also writes the first friend where beta 8 looks, so beta 8, pinned again, is still connected with them, and with nobody once every friend is removed. Beta 8 reads that friend's library again at its first sync, and takes out the titles only later friends gave.

Going back works one version at a time. Each release is tested ("Release" in [CONTRIBUTING.md](../CONTRIBUTING.md)): the version before it fills a data folder the way a long-running install does, the new version opens it and must find every setting, pointer, copy and question as it was and plan no change to any pointer, and then the version before opens it again and must still read all it wrote. When a version changes what MediaPeer keeps, its [changelog](../CHANGELOG.md) entry says what going back to the version before keeps.

## Commands

`mediapeer serve` starts the server. `mediapeer dry-run` compares two servers without pairing:

```
node src/cli.ts dry-run --own-kind emby --own-url http://127.0.0.1:8096 --own-key-file KEYFILE \
	--friend-kind jellyfin --friend-url http://100.x.y.z:8096 --friend-token-file TOKENFILE \
	--out dry-run.json --html dry-run.html
```

The dry-run sends GET requests only. It reads every library the friend's token can see, so give it a token for a user limited to the friend's shared libraries.

The other commands call the admin API of a running `mediapeer serve` at `MEDIAPEER_ADMIN_URL` (default: the address `serve` wrote to `MEDIAPEER_DATA/admin-url`, else `http://127.0.0.1:8789`) and print its answer. They need no password: each start, `serve` writes a new random token to `MEDIAPEER_DATA/admin-token` (mode 600), and the commands send it. Run them as the same user as `serve`, with the same `MEDIAPEER_DATA`.

| Command | What it does |
|---|---|
| `libraries --kind K --url URL --admin-key-file F` | Lists your libraries with their ids. |
| `setup --kind K --url URL --admin-key-file F --share ID,ID [--adopt USER_ID]` | Makes the hidden `mediapeer` user (or the name in `MEDIAPEER_SERVICE_USER`), gets MediaPeer's own API key, and shares the listed libraries with your friends. If a user by that name is there already, it changes nothing and answers `confirm-adopt` with that user; `--adopt` and its id take it over. |
| `link-existing --kind K --url URL --token-file F` | Links with a token you already have. See "Link with an existing token". |
| `folders-check` | Looks again for where your media server sees the media share. See "MediaPeer's folders". |
| `pair-code` | Makes a pairing code for a friend. Codes made before stay valid. |
| `pair-redeem --code CODE` | Pairs with the friend whose code you typed. |
| `friends` | Lists your friends with their ids, in the order they connected. See "Several friends". |
| `remove-friend --friend ID` | Removes a friend and takes out the titles only they gave. See "Several friends". |
| `sync` | Syncs now. |
| `write-mode --movies ID --tv ID [--only-keys-file F]` | Turns writing on. See "Writing pointers" and "Write only some pointers". |
| `unhook` | Turns writing off and removes the pointers and the pointer folder. Saved copies stay. |
| `saves` | Lists the protected titles and the saved copies with their state. |
| `save --key ITEM_KEY` | Copies one friend title now, whether or not it is protected. Needs a save folder. |
| `asks` | Lists the "Get it back?" questions, newest first. |
| `answer --key ITEM_KEY --answer yes\|no` | Answers one. See "Get it back?". |
| `settings` | Shows the protection and copy settings. |
| `settings-set --json '{"save": {"enabled": true}}'` | Changes the settings you name. See "Saving copies". |
| `reset-login` | Deletes the admin page's login and ends every session. The next visit to the page chooses a new one. See "The admin page and its login". |

`libraries` and `setup` also take `--admin-user NAME --admin-password-file F` instead of `--admin-key-file`. A token file holds the raw token, or JSON with `token` and `user_id`.

`POST /api/link/check` checks the link to a friend's MediaPeer in seconds, without a sync: send `{"friend": "<id>"}` for a friend, `{}` for the first friend, or `{"code": "..."}` for the MediaPeer that made a code. Its `state` is the first step that fails, in the order a call takes them: `not-signed-in` (this MediaPeer's own Tailscale is signed out), `not-shared` (the friend's machine is not among this machine's Tailscale peers; `acceptedYours` is true when they did accept your share), `offline` (Tailscale says it is offline or its key expired, and it does not answer a `tailscale ping`), `no-path` (Tailscale says it is online, but it does not answer a ping), `not-answering` (it answers a ping, but MediaPeer on it does not answer within 8 s), or `ok`. `machine` is its name in Tailscale. The Tailscale steps run only with MediaPeer's own Tailscale and a friend at a Tailscale address; otherwise only whether MediaPeer answers. `pair-redeem` (`POST /api/pair/redeem`) runs the same check first: a link that is not `ok` answers 502 at once, with `reason: "unreachable"`, what to do as `error`, and the check as `link`. Both MediaPeers start a sync as soon as they are paired.

The page uses the check in four places. Connect shows its steps while it runs, and the step that failed with what to do. Setup's connection check runs it for the first friend before Continue. Home's Health card and Sharing's **Friends** card have a row for each friend with **Check now**: it says whether the last sync reached that friend, or what the check found, step by step. Home runs the check once by itself for each friend the last sync did not reach, so it says why. A check's answer stands until a sync newer than it.

### Several friends

You can connect with several friends, one code each. Each code works once and lasts 24 hours, and making one does not cancel the others. A code from a MediaPeer you are already connected with (the same address, as after it was installed again) updates that friend in place, with the same id, so no title is lost. Your own code is refused: "That code is your own. Send it to your friend." Each friend calls with their own token; a call whose token matches no friend answers 401.

- `GET /api/friends` (`mediapeer friends`) lists them as `{ id, name, online, titles }`: `online` is whether the last sync reached them (`null` before one asked them), `titles` the titles only they give, as `{ movies, shows, episodes }`. `GET /api/view` has the same list as `friends`, and `invite: { expiresAt }` for the newest code not used yet, or `null`.
- `GET /api/library` lists every friend's titles you lack in one list, as the page's library shows them: `friends` (each `{ id, name }`), then `movies` and `shows`, each with `from`, the ids of the friends that have it in the order they were connected. A show is from each friend that has any of its episodes.
- `GET /api/duplicates` says which titles your group holds twice or more, from your last catalog and each friend's (only what they share with you). It only reads: nothing is deleted. Copies match the way pointers do, by any id they share. It answers `titles` (movies, and shows with an episode held twice), `extraBytes` (the copies past one of each), `yoursBytes` (your share of that: an item k of you hold counts (k − 1)/k of each copy, so everyone's shares add up to `extraBytes`), `unsized` (titles with a copy of unknown size, which makes both numbers floors), `friends` (each `{ id, name }` compared) and `biggest`: up to 20 titles, most extra space first, each `{ key, title, episodes?, holders, extraBytes, yoursBytes, sized }`, `holders` being `you` and friend ids. Two copies in your own library alone do not count. File sizes come from Emby with each title, and from Jellyfin up to 2,000 titles a sync; a friend's MediaPeer sends sizes from this version on.
- `GET /api/friends/<id>/removal` says what removing a friend takes away: `leaving` (the titles only they give, which leave your libraries with their hearts and watch progress), `asking` (of those, the ones hearted or watched with no copy, which Home asks "Get it back?" about), `staying` (their titles another friend also has) and `copies` (your saved copies, which all stay).
- `POST /api/friends/remove {"friend": "<id>"}` (`mediapeer remove-friend --friend ID`) removes the friend as a job in the sync's lane: the friend and their catalog go, then a sync takes their titles out. Removing the last friend takes every title out. Their MediaPeer's sync then says "Alex's MediaPeer no longer knows yours: Alex removed you or reinstalled. Remove Alex, then connect again with a new code." One removal runs at a time; asking to remove another friend meanwhile answers 409.

On the page, Sharing's **Friends** card lists each friend with the titles only they give, their link with **Check now**, and **Remove…**, whose confirm shows these counts before anything goes and then follows the job. **Connect another friend** there makes or takes a code, with the Tailscale shares for the new friend. Every friend sees the same libraries, the ones ticked on Sharing. With several friends, the pill says how many are online ("1 of 2 friends online"), the library has a **From** filter and names each title's friends on its tile, and the page says "your friends" where it named the one friend.

## What the `mediapeer` user sees

Setup makes one hidden `mediapeer` user on your media server. It is not an administrator and cannot delete. Remote access is on: only MediaPeer knows its random password, and friends never reach the media server directly.

- It can see every movie and TV library you have, shared or not, plus mixed libraries that hold movies or episodes. MediaPeer reads all of them to learn what you own, so a title you keep only in an unshared library, such as Family, never gets a second copy from your friend.
- Your friends get only the libraries you ticked at setup. MediaPeer keeps that list and reads only those libraries when a friend's MediaPeer asks for your catalog or plays a title. It skips a ticked library that the `mediapeer` user can no longer see, such as one you deleted, so a stale entry never widens the read.
- Running setup again resets the user's libraries to the current ones. Run it after you add a movie or TV library.
- If your server already has a user with this name, such as one left from an earlier install or one your friend signs in with, setup changes nothing and asks first. Say yes and MediaPeer takes that user over, the same user, with a new password: whatever signed in with the old one stops working. It never takes over an administrator. To keep the user as it is, rename it, or set `MEDIAPEER_SERVICE_USER` to another name. MediaPeer never writes to a user with any other name.

Setup also gets an API key named `MediaPeer` from your server, the same kind of key Radarr and Sonarr keep. MediaPeer uses it only to add and remove its own folders, scan the libraries, on Jellyfin start the **Refresh People** task, and write a user's heart, played state and position onto the items it was told to (a carry, below). Its client refuses every other change (`checkRequest` in `src/mediaserver.ts`). A carry onto your own file only adds: a heart, a played mark, a later position; it never removes a heart or lowers progress. Setup never stores your admin password.

## MediaPeer's folders

MediaPeer keeps two folders your media server must see: pointers to your friends' titles, and saved copies. Give it one of these before you start the server:

- **A media share** (`MEDIAPEER_MEDIA_ROOT`, the Unraid form's **Media share** mapped to `/media`): the share that holds your movies and TV, as MediaPeer sees it. MediaPeer keeps its folders in `<share>/mediapeer/titles` and `<share>/mediapeer/saved`, and learns where your media server sees them. Right after `setup` links your server, it writes a check file with a name nobody else uses in `<share>/mediapeer`. Then it asks your server, with its `MediaPeer` API key, to list `<folder>/mediapeer` for each folder above your libraries' folders, longest first, down to `/`. It never asks for a library's own folder or one inside it. The first listing that shows the file says where the server sees the share, and the file is always deleted. It looks again at each start, before the first sync, and on `POST /api/folders/check` (`mediapeer folders-check`, or **Check again** on the page). A check that fails, as when the server is not up yet, keeps what an earlier one found. Until it has found the share, `write-mode` is refused and the page stops setup before pairing. What it found is in `GET /api/view` as `folders`.
- **The two folders named outright**, each as MediaPeer sees it and as your media server sees it: `MEDIAPEER_POINTER_ROOT` with `MEDIAPEER_POINTER_ROOT_ON_SERVER`, and `MEDIAPEER_SAVE_ROOT` with `MEDIAPEER_SAVE_ROOT_ON_SERVER`. Set, they win over the media share, which is then not used. Installs from before the media share keep working this way.

## Writing pointers

MediaPeer writes `Movies/Title (Year) [tmdbid-N]/Title (Year).strm` and `TV/Show (Year) [tvdbid-N] [tmdbid-M]/Season 01/Show (Year) - S01E01.strm` under that folder. Each file holds one link to the peer listener, such as `http://192.168.1.10:8788/play/movie/tmdb/603`.

1. Run `setup` and pair with your friend.
2. Run `write-mode --movies ID --tv ID` with the ids of your Movies and TV libraries from `libraries`. MediaPeer adds its `Movies` and `TV` folders to those libraries, writes the pointers, and scans those two libraries. On Jellyfin this first scan covers the whole server, because Jellyfin 12.4 finds a newly added folder in no other way.
3. Each sync then writes pointers for new friend titles, rewrites a pointer whose link or date changed, and removes pointers for titles no friend has any more or that you now own. It scans only a library whose pointers changed, and no library when nothing changed.

A title is one pointer, whichever friends have it. The friend connected first that has it gives its name, path and date; the others that have it are its other sources (`sources` in `GET /api/dry-run`, each friend with the id their server knows the title by). A title that already has a pointer keeps its path and link while any friend has it, also when the friend it came from deleted it and another names it differently, so your server keeps its item, hearts and watch position. Until every friend's catalog has been read once, as just after connecting a friend who is offline, no pointer is removed.
4. To turn writing off, run `unhook`. MediaPeer removes its folders from every library and scans the libraries it took them from. On Jellyfin it also starts **Refresh People**, which clears the cast photos. Then it deletes the pointer files it wrote.

These rules keep MediaPeer to its own files:

- The pointer folder must be empty the first time, or hold the `.mediapeer-root` marker MediaPeer made. A folder with other files and no marker is refused before anything is written.
- Its `Movies` and `TV` folders each hold a hidden `.mediapeer-folder` file. Jellyfin 12.4 skips a library folder it finds empty and keeps listing what was in it, so without the file the last pointer removed from a folder would stay on your server.
- MediaPeer records every pointer it writes. It deletes or replaces a pointer only when the file is one it recorded and still holds the link MediaPeer wrote.
- A pointer takes with it the NFO files and artwork your media server saved for it: files named after the pointer, such as `Up (2009).nfo` and `Show (2002) - S01E01-thumb.jpg`, its `.bif` thumbnails and its `.trickplay` folder. When a folder has no pointer left in it, the server's files for its movie, show or season go too, such as `movie.nfo`, `tvshow.nfo`, `season.nfo`, `poster.jpg`, `fanart.jpg`, `season01-poster.jpg`, and the `extrafanart`, `extrathumbs` and `metadata` folders. `src/sidecars.ts` has the full list.
- Any other file stays, such as a subtitle you added, and so does the folder that holds it. MediaPeer deletes a folder only when nothing else is left in it.
- It refuses any path that leaves its `Movies` or `TV` folder, and never follows a link.
- Each pointer gets the friend's "date added" as its file date, again after every rewrite, so a thousand new pointers stay out of "Recently added".
- A pointer is written to a hidden temporary file beside it, then takes its place, so a pointer is never half-written.
- MediaPeer works in batches of 500 pointers. Before a batch, it notes in its database which pointers it is about to write or remove. After the batch, it records what it did and clears the note, in one step. If MediaPeer stops partway, as in a crash or a power cut, the next run first settles the note by what is on disk: a pointer that holds its link is recorded, one that is gone is forgotten and its server files go with it, and a leftover temporary file is deleted. Only then does it plan what to write.
- Writing never holds up the page, the peer listener or a playing title: every file step waits for the disk without stopping MediaPeer's other work.

## Long work and its progress

Five calls can take minutes on a big library: `POST /api/write-mode` (Add), `POST /api/titles/move` (Move), `POST /api/unhook` (Take titles out), `POST /api/sync` (Sync now) and `POST /api/friends/remove` (Remove a friend). Each runs as a job. Called as before, the call answers when the work ends, as the `mediapeer` commands wait. Called with the header `Prefer: respond-async`, as the page calls it, it answers `202` at once with `{ "job": ... }` and the header `Preference-Applied: respond-async`, and the work goes on.

- One job of each kind runs at a time. The same call while one runs joins it and answers the same job, so a second press never runs the work twice.
- `GET /api/view` has `jobs`: the latest job of each kind since MediaPeer started, as `{ id, kind, state, startedAt, endedAt, elapsedMs, progress, error }`. `elapsedMs` is how long it has run as of the read (the page counts the seconds on from it). `state` is `running`, `done` or `failed`, with the failure's words in `error`. `progress` is `{ step, done, total }`, `step` one of `waiting` (behind other work), `folders` (adding MediaPeer's folders to libraries or taking them out), `reading` (the two catalogs), `writing` or `removing` (pointers, `done` of `total`), `scanning` (asking the media server to look) and `checking` (what people hearted and are watching). A group job also has `rules`, `offering` (friends invited, `done` of `total`), `network` (moving into the group's network) and `reaching` (the inviter, `done` tries so far; or the members told, `done` of `total`). A sync asked for while another runs reports that one's steps until it ends.
- `GET /api/view` also has `syncing`: where the full sync under way is, as the same `progress`, or `null`. It is there for any sync, also one MediaPeer started on its own.
- The page reads its view every second while a job runs. It shows the job in place of its button: Add's count and bar sit at the top of setup's last step (**Keep <friend>'s titles safe**), which opens when Add is pressed and stays until its **Continue**, also after a reload (once Add has ended, in the same browser tab); Settings shows Move and Take titles out; Home's Health card shows Sync now, and the count of any sync while it writes pointers.

## Keeping MediaPeer answering

The page, the admin API, the peer listener and `/play` share one Node.js event loop with the syncs and the writing. Long work gives them a turn at least every 200 ms or so:

- Pointers are written as described in "Writing pointers": each file step waits for the disk in the background.
- A sync reads your server's catalog and every friend's at once, and gives way between its long steps: reading each catalog, planning, and recording. Each friend has its own answer in the sync's result (`lastSync.friends`, by friend id). A friend that does not answer keeps their last catalog, and a friend removed while a sync reads theirs keeps none.
- The last catalogs read from your server and from each friend, and the plan, are kept in memory, and each is a file of its own in `MEDIAPEER_DATA/snapshots` (a friend's is `friend_<id>`), written in the background: to a temporary name, flushed to disk, then renamed to `<name>.<n>.json`, `n` counting up. At start, MediaPeer reads the highest `n` of each that reads and deletes the rest. A file is written only when what it holds changed. Before 0.5.0-beta.8 these were rows in `mediapeer.db`, and replacing the plan of 20,000 titles took about 2 s on an Unraid share, with nothing else answered meanwhile; the first start of beta 8 moves them to their files.
- Every other value in `mediapeer.db` is read from the disk once, then served from memory. Only `mediapeer serve` opens the database.

Measured with 1,000 movies and 20,000 episodes, the store and the folder on an Unraid share (`/mnt/user`), on 0.5.0-beta.7 and then this version: the longest time a sync held the event loop went from 0.8 to 2.3 s to about 0.2 s, and each `GET /api/view` the page makes every few seconds from about 0.4 s to under 0.06 s.

## Write only some pointers (test and advanced use)

To try writing on a small test library first, give `write-mode` a file of item keys, one per line:

```
movie:tmdb:603
episode:tvdb:78490:1:3
```

```
node src/cli.ts write-mode --movies ID --tv ID --only-keys-file keys.txt
```

The admin API takes the same list as `onlyKeys` in the `POST /api/write-mode` body. Each pointer's `itemKey` is in `GET /api/dry-run`. Each sync then writes only the pointers whose key is in the list, and removes any pointer it wrote earlier whose key is not. Run `write-mode` again with a shorter list to remove pointers, or without `--only-keys-file` to write them all. An empty file is refused, so it never falls back to writing every pointer.

## Playing a pointer

When your server opens a pointer's link, your MediaPeer asks a friend's MediaPeer for the same title. That MediaPeer finds it by its id among the libraries they share with you, and streams the file from their server. Byte ranges pass through, so seeking works. Nothing is stored on the way.

- The title's friends are asked in the order they were connected, with any friend that did not answer the last sync asked last. The next one is asked when a friend does not answer within 60 s, answers 401 (it no longer knows you), 404 (it no longer has the title) or a 5xx error. A friend that has not answered within 5 s keeps its 60 s, and the next one is asked beside it: the first to answer plays. Posters on the page are asked for the same way.
- When every friend said 404, the link answers 404 with the last one's reason: a title that is not in their shared libraries, an unknown id, or a disc image. When any friend did not answer, it answers 503.
- If the friend's server renames or rescans a title, the friend's MediaPeer looks it up again once.

## Quality bar

MediaPeer holds every copy shared in the group to the [TRaSH Guides](https://trash-guides.info/) standard. A copy below it is not shown to friends, does not stream to them, and is never saved or carried. Its owner keeps it, untouched.

A copy fails when it is one of TRaSH's unwanted formats, read from its file name the way Radarr and Sonarr read a release name: LQ and LQ (Release Title) groups, BR-DISK, and for movies 3D, whatever their age.

An x265 re-encode at 720p or 1080p (TRaSH's "x265 (HD)") depends on age, the same rule for every member. For a title released in 2016 or later, when 4K Blu-ray arrived (a movie's release date, an episode's air date; `RECENT_FROM` in `src/quality.ts`), a better copy should exist, so it is held back: "A better copy should exist. Waiting for it." It stays held back until the owner's own Radarr or Sonarr has run its search for better copies (see "The TRaSH minimum") and the file is still the one that was there before that search ended: then it is the best available. An x265 copy of an older title, and a best-available one, are shared with a **Lower quality** tag on the friend's Library tile (`lowerQuality` in the catalog), since for an old or obscure title a re-encode is often the only copy there is. A member who has not put the minimum in place is held to the age rule alone. Best copy wins on top: a copy without the tag beats one with it.

These are TRaSH's unwanted formats about the picture. Its formats about trust or naming (No-RlsGroup, Obfuscated, Retags, Scene, Bad Dual Groups) are not used, so an old copy with no group in its name passes. Upscaled is not used either: an SD show broadcast in HD, such as classic Doctor Who as HDTV-720p, matches it and stays shared. The bar lets an x265 copy with HDR or Dolby Vision (named, or measured by the server) through. A file Radarr or Sonarr renamed is judged by what the media server measured: an x265 video at 720p or 1080p with no HDR counts as x265 (HD). Anime and animation keep x265, as TRaSH's anime profiles do. Old and SD copies pass: a DVD rip of an old show is not below the bar for being SD.

A second check fails a starved HD copy: video under 1.5 Mbps at 1080p (1.0 Mbps for x265), 0.8 at 720p (0.5), 6 at 2160p (4). SD has no floor. When the server gave no video bit rate, the whole file's (size over running time) is used, which is never lower, so the floor never fails a good file.

TRaSH's formats are copied into `src/trash/` (MIT license, `src/trash/SOURCE.md` names the commit). `node scripts/trash-refresh.ts` takes TRaSH's latest.

What a copy is travels with it in the catalog a friend reads (`quality`: the file name, picture size, codec, HDR, video bit rate in kbit/s, running time, release or air date). The size, codec, HDR and bit rate come from the server's `MediaSources`, looked up like Jellyfin's file sizes: up to 2,000 a sync, kept by item id while the file keeps its name. A friend's MediaPeer also skips a copy below the bar that an older MediaPeer still sends (`below-bar` in the plan).

The owner sees the copies of theirs that the bar holds back under **Quality check**: on Sharing, on Home while one is held back, and in setup's last step. Each has its reason (`GET /api/view`, `quality.hidden`, as of the last sync). Friends see only a count and the titles, never a button: the catalog carries `belowBar` (key, title, reason), and the friend's Library page has one quiet line per member, such as "2 titles from Sam aren't shared: below TRaSH quality", which opens to the titles and says "Showing Riley's copy instead" when another member's copy is shown (`quality.fromFriends`). **Share anyway** shares one all the same (`POST /api/quality/share {"key": "movie:tmdb:603", "anyway": true}`; `false` hides it again); friends see it at their next sync, marked shared anyway, and a better copy from someone else still wins.

### The TRaSH minimum

A member meets the TRaSH minimum when every quality profile in their Radarr and Sonarr holds TRaSH's Unwanted formats of the bar: LQ, LQ (Release Title), BR-DISK, and in Radarr 3D, blocked at TRaSH's score, -10000 (or below the profile's own minimum); and x265 (HD) at a last-resort score. That score sits just above the profile's minimum (two thirds of it: -1000 with a minimum of -1500), so Radarr and Sonarr take an x265 copy only when nothing better exists, and swap it when a better one appears; a profile whose minimum is 0 or more chose strict, and gets -10000. Upgrades must be on, with an upgrade cutoff above that score, and the minimum must refuse a -10000 copy. MediaPeer reads this from the profiles themselves (`GET /api/v3/qualityprofile` and `customformat`), not from files: a profile that lacks it fails with no bad file on disk. It reads them again every 15 minutes in the sync and after any change, so a gap made later (a new profile, a score edited, a Notifiarr or Recyclarr sync) brings the card back, worded "Something changed your settings back (Notifiarr or Recyclarr can do this)" when a profile MediaPeer changed has a gap again. An anime profile (its name says anime) keeps x265, as TRaSH's anime profiles do.

**Joining needs it.** A member with Radarr or Sonarr connected meets the TRaSH minimum before starting or joining a group: `POST /api/group/start` and `/api/group/join` answer 409 "Finish the Quality check first: press Fix it, then join." until then, and the page shows the Quality check in place of the group choice. A member already at the minimum passes straight through; one without Radarr or Sonarr skips it (the share bar still applies). A member who undoes it later stays in the group: the Quality check comes back as a card on Home that cannot be put off, and their new x265 copies fall under the age rule again. Members who joined before this get the same Home card. Setup's last step shows it as a part that cannot be put off, and its Continue waits for it.

The Quality check is two screens, the same wherever it shows (joining, Home, Sharing, setup). Screen 1 says what MediaPeer found in plain words, per app ("Your Radarr ranks re-encodes the same as good copies. Re-encodes stay allowed but come last."; "Radarr only upgrades new releases, never your existing ones. We'll ask it to look once."), how many files are below the group's quality (`quality.trash.check.files`, counted when Radarr or Sonarr is connected, on Check again, and at the press, by each file's release name as Radarr and Sonarr read it), any Keep / Block line, and one line, "What stays the same", that opens to the exact score changes per profile ("HD-1080p (Radarr): x265 (HD) 0 → -1000; LQ 0 → -10000"). Its one button is **Fix it**. Screen 2 shows the progress, then a green check, "Radarr and Sonarr are looking for better copies.", with each app's own search status, and Continue. Sharing also lists the titles held back.

**Fix it** (`POST /api/trash/apply`) is the consent. It runs as the `trash` job: it makes the formats that are missing (TRaSH's JSON, the same the bar reads), sets each that scores 0 to its score in every profile, turns on upgrades where they are off, and raises a minimum of -10000 or lower to -9999 (any other minimum stays). Then it sends each app its own search for better copies, once: Radarr's Wanted, Cutoff Unmet, Search All (`CutoffUnmetMoviesSearch`) and Sonarr's (`CutoffUnmetEpisodeSearch`). MediaPeer runs no search of its own and keeps no queue; the card shows each app's command status ("Radarr is searching for better copies (started)") and when it ended. Radarr and Sonarr replace a file only when a better one is found.

A TRaSH format the member scored themselves, other than 0 and not already blocking (BR-DISK at -500 with a minimum of -1500, or x265 allowed at +100), is never changed unless they choose **Block** on its own line ("Your WEB-1080p profile allows raw disc copies on purpose (scored -500). Keep / Block", Keep first; `POST /api/trash/own`). No other format, score or setting is touched, and MediaPeer deletes, renames and moves no file. Its client refuses any write but these, before it is sent: making one of the block's formats, changing a profile it read, removing a format it made, and the app's own cutoff-unmet search.

Each profile is kept as it was before its first change. In Settings, the TRaSH minimum card lists each profile MediaPeer changed with **Undo** (`POST /api/trash/undo {"which": "radarr", "id": 4}`), which puts it back as it was; **Remove everything MediaPeer added** (`POST /api/trash/remove-all`) removes the formats MediaPeer made (by id) and puts every profile back. It runs too when the member leaves the group or takes MediaPeer out of their server. Tested byte for byte against a real Radarr 7 and Sonarr 4, with their cutoff searches run to completion.

Recyclarr and Notifiarr can manage the same formats and work alongside: a format already there by TRaSH's name is used, not made again. Their next sync can undo the minimum, and the card then says so. Notifiarr has no documented way for another app to change its TRaSH settings, so MediaPeer only reads the result in Radarr and Sonarr.

### Best copy wins

When several members have a title, the best copy is the one the group plays and saves. Copies are ranked by TRaSH's order: a copy shared anyway goes last; then the source, a Remux, Blu-ray or WEB-DL above a WEBRip or HDTV capture, and those above DVD and SDTV (a name that does not say sits with WEBRip); then the resolution; then the video bit rate. Between copies as good, the member connected first keeps it. A pointer keeps its path, so the title stays the same item on your server, with its hearts and places, whoever's copy it plays. A copy below the bar is hidden only when nobody has a better one: Library then says whose copy is shown instead. Held twice, under Drive space, names whose copy is the best.

## Saving copies

A friend title is **protected** while anyone it counts for has hearted it, or is watching it: part-way through, or an episode of a show they played in the last 30 days. By default that is every administrator on your server. Hearting a show or a season protects all its episodes.

Setup's last step, **Keep <friend>'s titles safe**, opens while Add runs and shows what Settings' **Keep safe** and **Drive space** show, with the same calls: the delete rule (`POST /api/settings {"save": {"mode"}}`), whose hearts and watching count (`{"protect": {"userIds"}}`, from `GET /api/users`), the limit for copies (`{"save": {"limitBytes"}}`), and Radarr and Sonarr, each looked for once with `POST /api/arr/find` and set up with `POST /api/arr/connect`. Each part can be put off until Settings. **Copy ahead** shows picked; **Continue** saves it (`{"save": {"mode": "save", "enabled": true}}`) unless **Ask me after** was picked or the part was put off, and nothing is copied until a choice is saved.

Saved copies go in the save folder ([MediaPeer's folders](#mediapeers-folders)). Named outright, it must not be inside the pointer folder, nor the pointer folder inside it.

`write-mode` adds the save folder's `Movies` and `TV` folders to the same libraries as the pointers. If you set the save folder after turning writing on, MediaPeer adds them the next time it starts.

With **Copy right away** on, MediaPeer copies each protected title's file from a friend that has it, in the background:

- One copy at a time, into a hidden `.Title (Year).mkv.mediapeer-part` file beside where the copy goes, from the first of the title's friends that answers, as for playing. A copy that stops (MediaPeer restarts, the friend goes offline) picks up where it left off from the same friend, who is asked first; from another friend it starts over, since their file differs.
- `GET /api/view`'s `otherEpisodes` has, for each show with an episode in `kept`, by show key, its episodes no copy is kept of, in season and episode order, each `{ season, episode, episodeEnd?, state }`: `removed`, a copy that went back to streaming lately, with `why`, `removedAt` and `from` (as in `removed` below); `streams` with `from`, the ids of the friends that have it; `yours`, in your own library; or `missing`, a number no server has between the season's first episode and the last one anyone has (kept copies included), with the `itemKey` it would have and, once Sonarr was asked for it lately, `fill` (see "Fill with Sonarr" below). An episode after that can't be told from a season that ended, so it is never `missing`, and before the first sync nothing is. Specials are left out. With `kept`, that is every episode of the show; Kept safe's season chips and **See episodes** read both.
- `GET /api/view` shows the copy under way as it arrives, from the saver's memory, with no file read: its `kept` row's `copy` is `{ state: "copying", bytes, total, bytesPerSec }`, where `bytesPerSec` is the speed over the last 10 seconds, absent for the copy's first second and 0 while nothing arrives. `copyRun` adds up the copies under way, as `{ all, shows }`, `shows` by show key, each `{ copies, landed, bytes, total, estimated, bytesPerSec }`: the copies that landed since the queue was last empty (`landed`), the one copying, and the ones queued. A queued copy counts the typical size of its kind (`saving.typical`), so `estimated` is true; `total` is absent while a size can't be told. `copyRun` is `null` while nothing copies. The page reads the view every 3 s then, on Home and Kept safe.
- The copy gets the friend file's real extension, and its size is checked before it is put in place. MediaPeer never writes over a file that is already there.
- If the copy would take saved copies over the size limit, or leave less than the free-space floor on that disk, it waits and says why. MediaPeer never deletes anything to make room.
- A copy that fails is tried again after 5 minutes, then 10, 20, and so on up to every 6 hours.
- MediaPeer looks at hearts and watching on your server every minute (`MEDIAPEER_QUICK_SECONDS`), so a heart starts its copy within about a minute, without asking your friends' MediaPeers for their whole lists again. That look reads only your server and changes nothing when nobody hearted, un-hearted, started or finished anything.
- Once a copy is in place, MediaPeer scans it in. The next sync sees the title as yours and removes the pointer. For half an hour after a copy lands, MediaPeer syncs every two minutes until that pointer has gone.
- If a title stops being protected before its copy starts, the copy is not made. A copy made for a heart goes back to streaming when the heart goes, and one made for watching when that movie or episode is played: within about two minutes, and only when a friend's MediaPeer says right then that it still has the title. With no answer it waits; when every friend answered and none has the title any more, the copy stays for good. The quick check asks each friend in turn about the titles no friend has said yes to, each by the id their server knows the title by, and stops asking a friend that did not answer. A copy kept for watching also goes back to streaming once nobody has played it for 30 days (counted from when it was saved if nobody ever played it). Marked played and unmarked again before the removal, a copy stays.
- Each copy that goes back to streaming is remembered for 30 days, for Kept safe's **Recently removed**, with what let it go: `watched` (played), `unplayed` (nobody played it for 30 days), `stream-instead`, or `unhearted`. MediaPeer records the reason when it marks the copy `removing` (on the save record's `status.why`), and the row (`{ itemKey, relPath, why, removedAt }`, one per title, in the `removed` table of `mediapeer.db`) when the file is gone. Each full sync lets rows older than 30 days go. `GET /api/view` has them as `removed`, newest first, each `{ itemKey, title, why, removedAt, from }` with an episode's `showKey`, `show`, `season` and `episode`; `from` is the friends it streams from now, empty until the next sync puts its pointer back. A title kept again has no row. A copy an earlier version marked `removing` has no reason, and no row. Going back to 0.5.0-beta.8 leaves the table unread.
- **Stream instead** (`POST /api/saves/release`) lets a copy in MediaPeer's folder go back to streaming now, by the same two steps. It is refused, and nothing changes, while someone hearts the title, when Radarr or Sonarr has the copy, when its file was changed outside MediaPeer, or when no friend's MediaPeer says right then that it has the title. A title let go is not copied again for watching until someone hearts it or plays on past where it was. A copy you saved yourself always stays. `unhook` leaves the saved copies and their folders in your libraries.

Saved copies sit in the same libraries as the pointers. If you share those libraries with your friends, they see the copies like your other titles.

When a pointer goes because you have the title now (a saved copy, or one you added yourself), MediaPeer first moves each user's heart, played state, play count, position and last-played date from the pointer onto the item you have. Newer data already on that item is kept. Data waiting for an item not scanned in yet is kept for 7 days.

### Ask mode

With `save.mode` set to `ask`, MediaPeer copies nothing ahead, whatever **Copy right away** says.

### Get it back?

In either mode, when a title that was protected at the last sync is gone from every friend's library, and you have no saved copy or copy of your own, MediaPeer asks "Get it back?" at the top of the admin page. The pointer goes as before. The question shows why the title was protected and the size of the friend's file. A friend who did not answer counts with the library they had at the last look, so nothing is asked while a friend who may still have the title is away, and nothing new is asked by a sync that reached no friend.

- **Yes** asks Radarr (movies) or Sonarr (episodes) to download it: the title is added, or wanted again if it is there, and searched for. A new download may differ in size from the friend's copy. Without Radarr or Sonarr set up, the question says so, and a yes cannot do anything. After a yes that failed you can try again or say no.
- **No** is final.
- A question closes on its own when a friend has the title again or you have it now, and after 7 days with no answer.

### Radarr and Sonarr

Set them up on the admin page, under Settings: each "not set up" chip opens a form. "Find" tries the usual addresses (`http://radarr:7878`, `localhost`, `host.docker.internal`, and your media server's host; Sonarr the same on 8989). The API key is in Radarr or Sonarr under Settings, General. "Test and save" keeps them only when the key works, the address is that app, and it sees the save folder. Each sync uses what is set up then, with no restart. Removing one leaves the copies it has already taken where they are.

MediaPeer finds where each app sees the save folder, the way it finds where the media server sees its folder. It writes a check file in its folder in the media share (or in the save folder, when that was named outright), reads the app's root folders (`GET /api/v3/rootfolder`), and asks the app to list `mediapeer` under each folder above them, longest first, down to `/`, then the folder where MediaPeer sees it (`GET /api/v3/filesystem?path=<folder>/&includeFiles=true`). The first listing that shows the file wins, and the file is deleted. All of these are GET calls. A Radarr whose root folder is `/data/movies` and that sees the media share as `/data` sees the save folder at `/data/mediapeer/saved`. That path is kept for that app only (`savesAt`, also in `GET /api/view`'s `arr`), so Radarr and Sonarr may see it at different paths. When an app sees it nowhere MediaPeer looked, Test and save answers 400 with `needs: "saveRootOnArr"`, the app's `roots` and the folders `tried`; the page shows them with the Docker path to add, and a box to type the path instead (`saveRootOnArr` in the body, checked as it is).

`MEDIAPEER_RADARR_*`, `MEDIAPEER_SONARR_*` and `MEDIAPEER_SAVE_ROOT_ON_ARR` still work: at each start they fill in a server the page has not set up. One removed on the page comes back at the next start while its variables are still set.

With Radarr or Sonarr set up and `save.handoff` on, each saved copy is handed over once your server has scanned it in:

- MediaPeer adds the movie or show when it is missing: wanted, with the quality profile and root folder most of your titles use, and no search. A show it adds wants only the episodes MediaPeer hands over or you say yes to, not new ones.
- It imports the saved file in Move mode, so it lands in your own folder with your naming, and the copy is listed as handed over with its new path. Hearts and positions follow it to the item it becomes.
- If Radarr or Sonarr already has a file for the title, its file stays, the saved copy stays in MediaPeer's folder, and the admin page says so. MediaPeer never deletes or replaces their files.
- A hand-over that fails is tried again later, like a copy.

MediaPeer and Radarr/Sonarr must run as the same user (on Unraid, PUID 99 and PGID 100) so the hand-over can move files out of the save folder.

Radarr and Sonarr must see the save folder: at the path MediaPeer found or was given for each, else at `MEDIAPEER_SAVE_ROOT_ON_ARR`, else where MediaPeer sees it. Their root folders should be folders of the libraries MediaPeer writes into, so one scan sees the file move.

`settings-set` takes the parts you want to change; it refuses anything else.

| Setting | Default | Meaning |
|---|---|---|
| `protect.hearted` | `true` | A heart protects a title |
| `protect.watching` | `true` | Watching protects a title |
| `protect.userIds` | `null` | Whose hearts and watching count: a list of user ids, or `null` for every administrator |
| `save.enabled` | `false` | **Copy right away**: copy protected titles |
| `save.limitBytes` | `250000000000` | Most space all saved copies may take, or `null` for no limit |
| `save.freeFloor` | `0.15` | Part of the disk to leave free, from 0.05 to 0.95 |
| `save.mode` | `save` | `save`: copy ahead while Copy right away is on. `ask`: copy nothing ahead |
| `save.handoff` | `true` | Hand saved copies to Radarr or Sonarr, when set up |
| `save.fillGaps` | `false` | Each full sync asks Sonarr for the missing episodes of the shows someone hearts or is watching. See "Fill with Sonarr" |
| `access.tailscaleOnly` | `false` | The admin page opens only from a Tailscale address or this box. See "The admin page and its login" |

The admin API is `GET /api/saves`, `POST /api/saves {"itemKey": "..."}`, `GET /api/asks`, `POST /api/asks {"itemKey": "...", "answer": "yes"}`, `POST /api/fill {"itemKey": "episode:tvdb:<id>:<season>:<episode>"}`, `GET /api/settings` and `POST /api/settings {"protect": {...}, "save": {...}}`. `POST /api/saves {"showKey": "show:tvdb:78490", "season": 1}` saves every episode of one season, or of the whole show without `season`. The admin page asks "Get it back?" on Home and lists protected and saved titles under Kept safe.

### Fill with Sonarr

An episode `missing` from a show on Kept safe (in `otherEpisodes`) can be asked of Sonarr, the same way as a yes to "Get it back?": the series is added or found, the episode alone is monitored, and Sonarr searches for it (`EpisodeSearch`).

- `POST /api/fill {"itemKey": "..."}` asks for one episode and answers `{ itemKey, askedAt, state: "asked", note }`, or `{ itemKey, askedAt, state: "failed", error }` when Sonarr said no. It answers 409, asking nothing, when the episode is not missing now or Sonarr is not set up. Kept safe's **Fill with Sonarr** and **Try again** use it.
- With `save.fillGaps` on and Sonarr set up, each full sync asks for up to 20 missing episodes of the shows on Kept safe that someone hearts or is watching, skipping any asked in the last 7 days. A show kept only because you saved it is filled from its row. Turning the setting on starts a sync. `lastSync.fill` says `{ asked, failed }` when the sync asked for any.
- What Sonarr said is kept per episode (the `fills` table of `mediapeer.db`, `{ itemKey, askedAt, state, note | error }`) and shows on the row as `fill`. Each full sync lets a fill go when its episode is no longer missing (Sonarr or a friend brought it), or after 7 days, so it may be asked again. Going back to 0.5.0-beta.8 leaves the table unread and the setting ignored.

## The admin page and its login

The admin page is at `http://<your box>:8789`, on your home network. Like Radarr and Sonarr, it has one admin login and no user list.

- **First visit.** The page asks you to choose a username and a password of at least 10 characters. Anyone who can reach the page could choose it first, so open it soon after installing, or set `MEDIAPEER_ADMIN_USER` and `MEDIAPEER_ADMIN_PASSWORD`: at start, they set the login when there is none yet.
- **Sessions.** Logging in keeps you in for 30 days in that browser. Settings has Log out, and Change password, which needs the current one and logs out every other browser.
- **Wrong passwords.** After 5 wrong tries from one address, each further try waits 1 second, then 2, 4, and so on, up to 60 seconds. A right password resets the count.
- **Forgot the username or password.** The login screen's "Forgot your username or password?" asks for a one-time code (`POST /api/auth/forgot`). MediaPeer prints the code and the username to its log, never to the page. The code is 8 characters, works once, for 15 minutes; 5 wrong tries end it, a new one comes at most every 30 s, and only its hash is kept, in memory. `POST /api/auth/recover {code, password}` keeps the username, sets the new password, ends every session and logs this browser in. Both obey Tailscale-only; wrong codes count toward the login wait. Or run `mediapeer reset-login` on the box: the next visit chooses a new login.
- **MediaPeer's own Tailscale.** When MediaPeer runs its own Tailscale machine (`MEDIAPEER_TAILSCALE=on`, as in the Unraid image), Tailscale hands every connection from your tailnet to `127.0.0.1` inside MediaPeer, so the page refuses every connection to `127.0.0.1` and `::1`. Your home network and the `mediapeer` commands (on `127.0.0.2`) still reach it. Only over Tailscale is hidden, since the page never answers Tailscale in this mode.
- **Only over Tailscale.** Settings, "Login and access", has "Only open this page over Tailscale", off by default. When it is on, the page answers only addresses in 100.64.0.0/10 or fd7a:115c:a1e0::/48, and this box itself. It can be turned on only from one of those, so you cannot lock yourself out. MediaPeer judges the address the connection comes from and ignores forwarding headers. Behind a reverse proxy it sees the proxy's address: a proxy on this box counts as this box, so everyone who reaches the proxy gets in. Do not put the page behind a proxy if you turn this on.
- The login is stored as a salted scrypt hash in `mediapeer.db`; sessions as hashes of their tokens. The page is plain HTTP on your home network, like Radarr and Sonarr; over Tailscale the connection is encrypted.

The page's calls: `GET /api/auth` answers `{state: "setup" | "login" | "in", user?}`; `POST /api/auth/setup` and `POST /api/auth/login` take `{"user", "password"}`; `POST /api/auth/logout`; `POST /api/auth/password {"current", "password"}`. Without a session every other call answers 401 `{"error", "login": true}`.

Posters: `GET /api/poster/<key>` relays a movie's or show's poster from a friend's MediaPeer that has the title (`/api/peer/image/<key>`, about 300 px wide, from the libraries shared with you), with `cache-control: max-age=86400`; 404 when the title has none, 503 when that friend's MediaPeer did not answer. The page loads them itself (`web/posters.js`): four at a time, only the tiles on screen, and draws a poster once it is in the browser's cache, so a redraw never starts one over. A 404 shows the title's name and is asked again after 30 minutes; any other failure is tried again after 15 s, 1 min, 4 min, then every 15 min, and at once when that friend comes back online.

## Groups

A group is a signed, grow-only log of membership events (`started`, `joined`, `moved`, `left`, `removed`, `secret`, `account`, `admin`), each signed with its member's Ed25519 key, kept by every member and passed on at each sync (`POST /api/peer/group/events`, before the full sync). The members are read from the set of events, in any order. Each member is a friend entry as before, so sync, play and pointers work unchanged; two members' tokens come from their X25519 keys with no exchange.

The group's network is a Tailscale network of its own. Its members' machines are tagged `tag:mediapeer` and may reach each other only on MediaPeer's peer port. Every member keeps the group's limited OAuth secret (scopes `auth_keys` and `devices:core`, tag `tag:mediapeer` only): with it any member makes one-use invite keys and takes a removed member's machine out. The group's Google and Tailscale login stays only on the group admins' servers, never synced; a new group admin gets it sealed to their key (AES-256-GCM under their shared X25519 key).

Admin API (login needed):

| Call | What it does |
|---|---|
| `POST /api/group/start` `{"token": "tskey-api-...", "email"?, "password"?}` | Starts a group: writes the group's access rules, makes the OAuth client, forgets the token, offers each friend connected by code an invite, and moves this machine into the group network. Refused (409) in a group or with an invite pending. Long work (`group`) |
| `POST /api/group/invite` | A one-use invite, 24 hours: `{"code": "MPG1-...", "expiresAt"}` |
| `POST /api/group/preview` `{"code"}` or `{"from": "<friend id>"}` | What the invite is: `{group, by, members, rejoin, outside}` |
| `POST /api/group/join` `{"code"}` or `{"from"}`, with `"consent": true` | Joins: the machine moves to the group network with the invite's key, then asks the inviter in. Long work (`group`) |
| `POST /api/group/offers/decline` `{"from"}` | Says no to an invite a friend offered |
| `GET /api/group/members/<id>/removal` | What removing them takes out, as for a friend |
| `POST /api/group/remove` `{"member"}` | Removes a member for everyone, and their machine from the network. Long work (`group`) |
| `POST /api/group/leave` `{"handTo"?: "<member id>", "withoutAdmin"?: true}` | Leaves. The last group admin with others left names who takes over, or says `withoutAdmin` |
| `POST /api/group/admins` `{"member"}` | A group admin makes a member a group admin (three at most) |
| `POST /api/group/account` `{"email", "password"}` | A group admin changes the login kept on this server |
| `POST /api/group/account/reveal` | The login, on a group admin's server only (409 elsewhere) |
| `POST /api/group/move` `{"token"}` | A group admin sets up a new group network; members online move by themselves, the others need a new invite |

`GET /api/view` has `group` (name, members with who invited them and who is a group admin, the last 20 lines of what happened, the group's email, and whether this machine is in the group network) and `groupOffers`.

Peer API (members only, by member token, except `who` and `join`): `who` (a signed nonce: is this the member I mean?), `join`, `events`, `offer` (from a friend connected by code), `move` and `admin-login` (from a group admin), all under `POST /api/peer/group/`.

The Tailscale API calls, from Tailscale's OpenAPI description (`https://api.tailscale.com/api/v2?outputOpenapiSchema=true`, read 2026-12-19): `GET /api/v2/tailnet/-/devices` (an account with any device not tagged `tag:mediapeer` is refused before anything is written), `POST /api/v2/tailnet/-/acl` with `If-Match: "ts-default"` (refused with 412 when the account has rules of its own), `POST /api/v2/tailnet/-/keys` with `keyType: "client"`, `POST /api/v2/oauth/token`, `POST /api/v2/tailnet/-/keys` with `capabilities.devices.create` for invite keys, and `DELETE /api/v2/device/{deviceId}`.

## Connecting by a code (outside a group)

A MediaPeer without its own Tailscale (`MEDIAPEER_TAILSCALE=off`) connects with one friend by a code in setup, and any MediaPeer outside a group can on **Sharing** with **Connect another friend**. This is how beta 8 connected friends. With MediaPeer's own Tailscale, each of you signs in to your own tailnet on **Settings** first.

Do this step together. You can be in different places and text each other.

1. **Share your MediaPeer machines in Tailscale, in both directions, first.** Each of you does this:
	1. Open [Machines in Tailscale](https://console.tailscale.com/admin/machines).
	2. On your `mediapeer-<your name>` machine, choose **⋯**, then **Share**, then **Copy invite link**. Text the link to your friend.
	3. Open the link your friend sent you, and press **Accept**.

	Both shares are needed. A shared machine can answer your friend but can't call them, so each of you shares your own machine with the other. The page shows these steps too, with links, above the code.
2. **Exchange the code.** Whoever got here first chooses **I'm first: make a code for my friend**, presses **Make my code**, and texts the code. The code works once and lasts 24 hours. The other person chooses **My friend sent me a code**, pastes it, and presses **Connect**. While it connects, the page shows each check: finding your friend's machine in Tailscale, reaching it, and asking their MediaPeer.
3. **Only if you ever changed Tailscale's access rules.** Most people never have, and with Tailscale's default rules the shares are enough. If you did change them, your friend can't reach you until your rules let them in. On the page, open **Changed Tailscale's access rules?** and press **Copy rule**. Open [Access controls in Tailscale](https://console.tailscale.com/admin/acls), paste the rule at the start of the `"grants"` list, put a comma after it, and press **Save**. The rule looks like this, with your machine's address filled in:
	```
	{"src": ["autogroup:shared"], "dst": ["100.x.y.z"], "ip": ["tcp:8788"]}
	```
	It lets the people you share this machine with reach MediaPeer on it, and nothing else on your tailnet.

If **Connect** says **Your friend hasn't shared their MediaPeer with you yet**, your friend's share in 1 is not done: they share their machine with you and you accept it. Then press **Try again**.

Once you're connected, both pages show **Checking the connection**. Within seconds you should see **"Sam's MediaPeer answered"**. Press **Continue**. Meanwhile MediaPeer reads your friend's library in the background: the next screens say **Reading Sam's library…** until it has counted the movies and shows your friend has that you don't, and **Add** waits for that count. If the check stops at a step, it says why and what to do. See [Troubleshooting](../README.md#troubleshooting).


## Link with an existing token (test and advanced use)

`link-existing` links MediaPeer with a token for a user that already exists, such as a limited user your friend made for you on their Jellyfin. MediaPeer makes no user and gets no API key. It shares the libraries that user can see. A server linked this way can serve titles to a friend, but cannot have writing turned on. On Emby 4.10, put `user_id` in the token file, because Emby cannot say which user a bare token belongs to.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `MEDIAPEER_DATA` | `./data` | Folder for `mediapeer.db` and `snapshots/` (mode 600) |
| `MEDIAPEER_BIND` | `0.0.0.0` | Address of the peer listener |
| `MEDIAPEER_PORT` | `8788` | Port of the peer listener |
| `MEDIAPEER_ADMIN_BIND` | `0.0.0.0` | Address of the admin page and API: every address, so your home network reaches the login |
| `MEDIAPEER_ADMIN_PORT` | `8789` | Port of the admin page and API |
| `MEDIAPEER_ADMIN_URL` | `MEDIAPEER_DATA/admin-url`, else `http://127.0.0.1:8789` | Where the CLI commands send their requests. `serve` writes `admin-url` at each start: `127.0.0.2` with its own Tailscale, else `127.0.0.1` |
| `MEDIAPEER_ADMIN_USER`, `MEDIAPEER_ADMIN_PASSWORD` | none | The admin page's login, set at start when there is none yet. Set both or neither |
| `MEDIAPEER_NAME` | host name | Name your friends see |
| `MEDIAPEER_PUBLIC_URL` | `http://<host>:<port>`, or with its own Tailscale `http://<its Tailscale IPv4>:<port>` | Address your friends' MediaPeers use. The pairing code carries it. With its own Tailscale, no code is made before the sign-in |
| `MEDIAPEER_PLAY_BASE` | `MEDIAPEER_PUBLIC_URL` (not with its own Tailscale), else `http://<host>:<port>` with the host you first opened the admin page at, logged in | Start of each pointer's link. Your media server must reach it. |
| `MEDIAPEER_TAILSCALE` | `off` (`on` in the Docker image) | `on`: MediaPeer starts and watches its own `tailscaled` in userspace mode (no root, no TUN device), restarts it when it stops, and calls your friends through it |
| `MEDIAPEER_TAILSCALE_HOSTNAME` | `mediapeer-<MEDIAPEER_NAME>` | Its machine name in Tailscale |
| `MEDIAPEER_TAILSCALE_AUTHKEY` | none | Signs in with this key instead of the page's link |
| `MEDIAPEER_TAILSCALE_BIN_DIR` | `PATH` | Folder with `tailscale` and `tailscaled` |
| `MEDIAPEER_TAILSCALE_PROXY_PORT` | `8790` | Port of Tailscale's outbound proxy, on `127.0.0.2` |
| `MEDIAPEER_TAILSCALE_LOGIN_SERVER` | Tailscale's | Another control server, such as a Headscale (tests use one) |
| `MEDIAPEER_TAILSCALE_API` | `https://api.tailscale.com` | Tailscale's API, for a group: tests point it at a stand-in |
| `MEDIAPEER_MEDIA_ROOT` | none (`/media` in the image when `/media` is mapped) | The media share as MediaPeer sees it, a full path. MediaPeer keeps its folders in `<share>/mediapeer` and finds where your media server sees them. Not used when the folders below are set |
| `MEDIAPEER_POINTER_ROOT` | none (`/pointers` in the image when `MEDIAPEER_POINTER_ROOT_ON_SERVER` is set) | Pointer folder as MediaPeer sees it. With its `_ON_SERVER` twin, or the save folder's pair, it wins over `MEDIAPEER_MEDIA_ROOT` |
| `MEDIAPEER_POINTER_ROOT_ON_SERVER` | none | Pointer folder as your media server sees it |
| `MEDIAPEER_SAVE_ROOT` | none (`/saves` in the image when `MEDIAPEER_SAVE_ROOT_ON_SERVER` is set) | Folder for saved copies as MediaPeer sees it |
| `MEDIAPEER_SAVE_ROOT_ON_SERVER` | none | Folder for saved copies as your media server sees it |
| `MEDIAPEER_RADARR_URL`, `MEDIAPEER_RADARR_KEY` | none | Radarr's address and API key, used when the page has not set Radarr up. Set both or neither |
| `MEDIAPEER_SONARR_URL`, `MEDIAPEER_SONARR_KEY` | none | Sonarr's, the same way |
| `MEDIAPEER_SAVE_ROOT_ON_ARR` | `MEDIAPEER_SAVE_ROOT` | Folder for saved copies as Radarr and Sonarr see it, when the page has not set one |
| `MEDIAPEER_SYNC_MINUTES` | `15` | Minutes between full syncs (1 or more) |
| `MEDIAPEER_QUICK_SECONDS` | `60` | Time between quick checks of hearts and watching on your own server; `0` turns them off |
| `MEDIAPEER_SERVICE_USER` | `mediapeer` | Name of the hidden user setup makes and manages |
| `MEDIAPEER_SERVER_URL` | none | Where setup's "find my server" looks first, before the usual addresses: port 8096, and 8920 over HTTPS, on `host.docker.internal`, `172.17.0.1` (Docker's default bridge) and `127.0.0.1` |
| `MEDIAPEER_FEEDBACK_REPO` | `scottie8392/mediapeer-app` | The GitHub repository (owner/name) whose bug or idea form the page's **Send feedback** fills in. That repository needs MediaPeer's two issue forms. MediaPeer sends nothing itself: the form opens in your browser, and you press Submit there |

## Limits in this step

- The image is built for `linux/amd64` only (64-bit Intel or AMD), like Unraid. It does not run on ARM machines, such as a Raspberry Pi.
- The code carries your MediaPeer's Tailscale address in your own tailnet. If your friend's tailnet already uses that address for one of its machines, Tailscale shows yours there at another address, and the code can't reach you. Then set `MEDIAPEER_PUBLIC_URL` to `http://<the address your friend's Tailscale shows>:8788` and make a new code.
- You and each friend share your MediaPeer machines with each other in Tailscale. A shared machine accepts connections but cannot start them, so pulling both ways needs a share each way.
- The `mediapeer` user has remote access turned on. On an Emby 4.10 server (2026-12-11), a sign-in from the same box through Docker's port mapping counted as remote, and a user without remote access got 403 at setup. Friends never reach the media server: they talk only to MediaPeer.
- `/play/*` has no login, because your media server and TVs open it. Anyone who can reach the peer listener can play the titles your friends share with you.
- After a rewrite, Jellyfin 12.4's item details still show the old link, but playback reads the new link from the file.
- MediaPeer copies only when told to (Copy right away, or `save`). It has no night window or bandwidth cap yet. "Get it back?" shows on the admin page only: no notice in Jellyfin or Emby yet.
- MediaPeer does not add Radarr or Sonarr list exclusions, and does not work with Sportarr.
- A saved copy you delete yourself stays listed as saved, and MediaPeer does not copy it again.
- In the minutes between a copy landing and its pointer going, Jellyfin lists the title twice, and Emby shows one title with two versions.

