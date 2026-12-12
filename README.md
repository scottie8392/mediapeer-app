# MediaPeer

[Changelog](CHANGELOG.md) · [Image](https://github.com/users/scottie8392/packages/container/package/mediapeer) · [Report a bug](https://github.com/scottie8392/mediapeer-app/issues/new/choose) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [License](LICENSE)

MediaPeer lets two friends see each other's Emby or Jellyfin movies and TV in their own library. It links your media server, pairs with a friend by one code, and syncs both catalogs. For each friend title you lack, it can write a small pointer file into its own folder, add that folder to your Movies and TV libraries, and play the pointer by streaming the friend's file through both MediaPeers.

When someone on your server hearts a friend title or is watching it, MediaPeer can also keep a copy of the friend's file on your disk, so you still have it if your friend deletes it.

This is the beta for two friends on Unraid. Writing is off until you turn it on. Until then MediaPeer only lists the pointer files it would write. Copying is off until you turn it on too.

## Install on Unraid

The image `ghcr.io/scottie8392/mediapeer` runs MediaPeer with its own Tailscale machine, so neither of you opens a port to the internet. Your Unraid box needs no Tailscale of its own.

1. Put the template on your Unraid box. In Unraid's terminal (the `>_` icon at the top right), run:
	```
	curl -fsSL -o /boot/config/plugins/dockerMan/templates-user/my-MediaPeer.xml https://raw.githubusercontent.com/scottie8392/mediapeer-app/main/unraid/mediapeer.xml
	```
	Then in **Docker**, choose **Add Container**, and pick **MediaPeer** under **Template**.
2. Fill in:
	- **Your name**: the name your friend sees. Your Tailscale machine is called `mediapeer-<your name>`.
	- **Friend's titles folder**: a folder your Emby or Jellyfin container can see, such as a new `mediapeer/titles` folder in your media share. MediaPeer puts a small link file there for each of your friend's titles.
	- **Saved copies folder**: another such folder, such as `mediapeer/saved`, not inside the first.
	- Each folder **as your media server sees it**: the path your Emby or Jellyfin container uses for that same folder. If Emby maps `/mnt/user/media` to `/media`, that is `/media/mediapeer/titles` and `/media/mediapeer/saved`.
3. Keep the network on **bridge**, and press **Apply**.
4. Open the WebUI (port 8789) from your home network, by your Unraid box's address, such as `http://192.168.1.10:8789`. Choose the page's login, link your media server, and pick what your friend sees.
5. **Sign in with Tailscale.** The page shows a link; sign in there with your Tailscale account (or make a free one). The page moves on by itself.
6. One of you makes a code and texts it to the other, who types it in. In Tailscale, each of you shares their MediaPeer machine with the other: on Tailscale's Machines page, pick ⋯ → **Share** → **Copy invite link** on your `mediapeer-…` machine, and text the link. Each of you opens the other's link and accepts it. The page walks you through it, and Sharing keeps the steps.
7. **Changed Tailscale's access rules?** Most people never have, and with Tailscale's default rules the share is enough. If you did, a share lets your friend in only once your rules allow it. On Tailscale's **Access controls** page, put this rule at the start of the `"grants"` list, with your `mediapeer-…` machine's address and a comma after it, and press **Save**:
	```
	{"src": ["autogroup:shared"], "dst": ["100.x.y.z"], "ip": ["tcp:8788"]}
	```
	It lets the people you share this machine with reach port 8788 on it, and nothing else. The page shows the rule with your address filled in, ready to copy, under **Changed Tailscale's access rules?** on Sharing. Each of you checks your own rules: if pairing or a sync can't reach your friend, the page says so.
8. On the same Machines page, pick ⋯ → **Disable key expiry** on your `mediapeer-…` machine. Otherwise Tailscale signs it out after 180 days, and your friend can't reach you until you sign in again on the page.

What runs in the container:

- MediaPeer's Tailscale sends no logs to Tailscale (`--no-logs-no-support`). Tailscale's support then can't look into your machine.
- MediaPeer runs as `nobody:users` (99:100, change with `PUID` and `PGID`). `/config` holds its database and its Tailscale sign-in.
- Your media server plays your friend's titles from `http://<the address you opened the page at>:8788`. If your media server can't reach that address, or you changed the host port 8788, set **Play address** (`MEDIAPEER_PLAY_BASE`) under **Show more settings**.
- Your friend reaches only port 8788 of your MediaPeer, through Tailscale. The admin page refuses every connection that comes through Tailscale. Inside the container, `mediapeer` commands reach the page at `127.0.0.2` (from `/config/admin-url`): run them with `docker exec MediaPeer node src/cli.ts <command>`.
- **Tailscale auth key** (`MEDIAPEER_TAILSCALE_AUTHKEY`, optional) signs in without the page. Use a key without tags: a tagged machine can't reach a machine shared from another tailnet.

## Run it

You need Node 22.18 or later. There are no npm dependencies.

1. Run the unit and component tests with `npm test`.
2. Run the tests against throwaway Emby 4.10.2.0 and Jellyfin 12.4.0 with `npm run test:integration`. They start each server with `test/servers/up.sh`, one at a time, and write pointers and saved copies in scratch folders on disk. Set `MEDIAPEER_TEST_CACHE`, `MEDIAPEER_STEP2_SCRATCH`, `MEDIAPEER_STEP3_SCRATCH` and `MEDIAPEER_CONTAINER_SCRATCH` to folders of your own. [CONTRIBUTING.md](CONTRIBUTING.md) says what else they need.
3. Start the server with `npm start`. It opens two listeners:
	- The admin page and admin API on `http://127.0.0.1:8789/`: the web page in `web/` (setup, Home, your friend's library, Kept safe, Sharing, Settings) and the JSON API it calls, listed in `docs/step4-screens.md`. Every `POST` must be JSON (else 415), and a request from another web site's page is refused (403).
	- The peer listener on `0.0.0.0:8788`: only `/play/*` (the links inside pointer files) and `/api/peer/*` (your friend's MediaPeer).
4. Check types with `npm run typecheck`. It fetches TypeScript through `npx` and adds nothing to the repo.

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
| `setup --kind K --url URL --admin-key-file F --share ID,ID [--adopt USER_ID]` | Makes the hidden `mediapeer` user (or the name in `MEDIAPEER_SERVICE_USER`), gets MediaPeer's own API key, and shares the listed libraries with your friend. If a user by that name is there already, it changes nothing and answers `confirm-adopt` with that user; `--adopt` and its id take it over. |
| `link-existing --kind K --url URL --token-file F` | Links with a token you already have. See "Link with an existing token". |
| `pair-code` | Makes a pairing code for your friend. |
| `pair-redeem --code CODE` | Pairs with the friend whose code you typed. |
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

## What the `mediapeer` user sees

Setup makes one hidden `mediapeer` user on your media server. It is not an administrator and cannot delete. Remote access is on: only MediaPeer knows its random password, and friends never reach the media server directly.

- It can see every movie and TV library you have, shared or not, plus mixed libraries that hold movies or episodes. MediaPeer reads all of them to learn what you own, so a title you keep only in an unshared library, such as Family, never gets a second copy from your friend.
- Your friend gets only the libraries you ticked at setup. MediaPeer keeps that list and reads only those libraries when your friend's MediaPeer asks for your catalog or plays a title. It skips a ticked library that the `mediapeer` user can no longer see, such as one you deleted, so a stale entry never widens the read.
- Running setup again resets the user's libraries to the current ones. Run it after you add a movie or TV library.
- If your server already has a user with this name, such as one left from an earlier install or one your friend signs in with, setup changes nothing and asks first. Say yes and MediaPeer takes that user over, the same user, with a new password: whatever signed in with the old one stops working. It never takes over an administrator. To keep the user as it is, rename it, or set `MEDIAPEER_SERVICE_USER` to another name. MediaPeer never writes to a user with any other name.

Setup also gets an API key named `MediaPeer` from your server, the same kind of key Radarr and Sonarr keep. MediaPeer uses it only to add and remove its own folders, scan the libraries that hold them, and on Jellyfin start the **Refresh People** task. Its client refuses every other change. Setup never stores your admin password.

## Writing pointers

Set the pointer folder before you start the server:

- `MEDIAPEER_POINTER_ROOT` is the folder as MediaPeer sees it, such as `/pointers` inside its container.
- `MEDIAPEER_POINTER_ROOT_ON_SERVER` is the same folder as your media server sees it, such as `/data/mediapeer` inside the Emby container.

MediaPeer writes `Movies/Title (Year) [tmdbid-N]/Title (Year).strm` and `TV/Show (Year) [tvdbid-N] [tmdbid-M]/Season 01/Show (Year) - S01E01.strm` under that folder. Each file holds one link to the peer listener, such as `http://192.168.1.10:8788/play/movie/tmdb/603`.

1. Run `setup` and pair with your friend.
2. Run `write-mode --movies ID --tv ID` with the ids of your Movies and TV libraries from `libraries`. MediaPeer adds its `Movies` and `TV` folders to those libraries, writes the pointers, and scans those two libraries. On Jellyfin this first scan covers the whole server, because Jellyfin 12.4 finds a newly added folder in no other way.
3. Each sync then writes pointers for new friend titles, rewrites a pointer whose link or date changed, and removes pointers for titles your friend no longer has or that you now own. It scans only a library whose pointers changed, and no library when nothing changed.
4. To turn writing off, run `unhook`. MediaPeer removes its folders from every library and scans the libraries it took them from. On Jellyfin it also starts **Refresh People**, which clears the cast photos. Then it deletes the pointer files it wrote.

These rules keep MediaPeer to its own files:

- The pointer folder must be empty the first time, or hold the `.mediapeer-root` marker MediaPeer made. A folder with other files and no marker is refused before anything is written.
- Its `Movies` and `TV` folders each hold a hidden `.mediapeer-folder` file. Jellyfin 12.4 skips a library folder it finds empty and keeps listing what was in it, so without the file the last pointer removed from a folder would stay on your server.
- MediaPeer records every pointer it writes. It deletes or replaces a pointer only when the file is one it recorded and still holds the link MediaPeer wrote.
- A pointer takes with it the NFO files and artwork your media server saved for it: files named after the pointer, such as `Up (2009).nfo` and `Show (2002) - S01E01-thumb.jpg`, its `.bif` thumbnails and its `.trickplay` folder. When a folder has no pointer left in it, the server's files for its movie, show or season go too, such as `movie.nfo`, `tvshow.nfo`, `season.nfo`, `poster.jpg`, `fanart.jpg`, `season01-poster.jpg`, and the `extrafanart`, `extrathumbs` and `metadata` folders. `src/sidecars.ts` has the full list.
- Any other file stays, such as a subtitle you added, and so does the folder that holds it. MediaPeer deletes a folder only when nothing else is left in it.
- It refuses any path that leaves its `Movies` or `TV` folder, and never follows a link.
- Each pointer gets your friend's "date added" as its file date, again after every rewrite, so a thousand new pointers stay out of "Recently added".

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

When your server opens a pointer's link, your MediaPeer asks your friend's MediaPeer for the same title. Your friend's MediaPeer finds it by its id among the libraries they share with you, and streams the file from their server. Byte ranges pass through, so seeking works. Nothing is stored on the way.

- If your friend's MediaPeer is offline, the link answers 503.
- A title that is not in their shared libraries, an unknown id, and a disc image answer 404.
- If the friend's server renames or rescans a title, the friend's MediaPeer looks it up again once.

## Saving copies

A friend title is **protected** while anyone it counts for has hearted it, or is watching it: part-way through, or an episode of a show they played in the last 30 days. By default that is every administrator on your server. Hearting a show or a season protects all its episodes.

Set the save folder before you start the server, as for the pointer folder:

- `MEDIAPEER_SAVE_ROOT` is the folder as MediaPeer sees it, such as `/saved` inside its container.
- `MEDIAPEER_SAVE_ROOT_ON_SERVER` is the same folder as your media server sees it. It must not be inside the pointer folder, nor the pointer folder inside it.

`write-mode` adds the save folder's `Movies` and `TV` folders to the same libraries as the pointers. If you set the save folder after turning writing on, MediaPeer adds them the next time it starts.

With **Copy right away** on, MediaPeer copies each protected title's file from your friend in the background:

- One copy at a time, into a hidden `.Title (Year).mkv.mediapeer-part` file beside where the copy goes. A copy that stops (MediaPeer restarts, your friend goes offline) picks up where it left off.
- The copy gets the friend file's real extension, and its size is checked before it is put in place. MediaPeer never writes over a file that is already there.
- If the copy would take saved copies over the size limit, or leave less than the free-space floor on that disk, it waits and says why. MediaPeer never deletes anything to make room.
- A copy that fails is tried again after 5 minutes, then 10, 20, and so on up to every 6 hours.
- MediaPeer looks at hearts and watching on your server every minute (`MEDIAPEER_QUICK_SECONDS`), so a heart starts its copy within about a minute, without asking your friend's MediaPeer for its whole list again. That look reads only your server and changes nothing when nobody hearted, un-hearted, started or finished anything.
- Once a copy is in place, MediaPeer scans it in. The next sync sees the title as yours and removes the pointer. For half an hour after a copy lands, MediaPeer syncs every two minutes until that pointer has gone.
- If a title stops being protected before its copy starts, the copy is not made. A copy made for a heart goes back to streaming when the heart goes, and one made for watching when that movie or episode is played: within about two minutes, and only when your friend's MediaPeer says right then that it still has the title. With no answer it waits; if your friend no longer has the title, the copy stays for good. A copy kept for watching also goes back to streaming once nobody has played it for 30 days (counted from when it was saved if nobody ever played it). Marked played and unmarked again before the removal, a copy stays.
- **Stream instead** (`POST /api/saves/release`) lets a copy in MediaPeer's folder go back to streaming now, by the same two steps. It is refused, and nothing changes, while someone hearts the title, when Radarr or Sonarr has the copy, when its file was changed outside MediaPeer, or when your friend's MediaPeer does not say right then that it has the title. A title let go is not copied again for watching until someone hearts it or plays on past where it was. A copy you saved yourself always stays. `unhook` leaves the saved copies and their folders in your libraries.

Saved copies sit in the same libraries as the pointers. If you share those libraries with your friend, they see the copies like your other titles.

When a pointer goes because you have the title now (a saved copy, or one you added yourself), MediaPeer first moves each user's heart, played state, play count, position and last-played date from the pointer onto the item you have. Newer data already on that item is kept. Data waiting for an item not scanned in yet is kept for 7 days.

### Ask mode

With `save.mode` set to `ask`, MediaPeer copies nothing ahead, whatever **Copy right away** says.

### Get it back?

In either mode, when a title that was protected at the last sync is gone from your friend's library, and you have no saved copy or copy of your own, MediaPeer asks "Get it back?" at the top of the admin page. The pointer goes as before. The question shows why the title was protected and the size of your friend's file.

- **Yes** asks Radarr (movies) or Sonarr (episodes) to download it: the title is added, or wanted again if it is there, and searched for. A new download may differ in size from your friend's copy. Without Radarr or Sonarr set up, the question says so, and a yes cannot do anything. After a yes that failed you can try again or say no.
- **No** is final.
- A question closes on its own when your friend has the title again or you have it now, and after 7 days with no answer.

### Radarr and Sonarr

Set them up on the admin page, under Settings: each "not set up" chip opens a form. "Find" tries the usual addresses (`http://radarr:7878`, `localhost`, `host.docker.internal`, and your media server's host; Sonarr the same on 8989). The API key is in Radarr or Sonarr under Settings, General. "Test and save" keeps them only when the key works, the address is that app, and it sees the save folder. When it sees the save folder at another path than MediaPeer does, the form asks for that path. Each sync uses what is set up then, with no restart. Removing one leaves the copies it has already taken where they are.

`MEDIAPEER_RADARR_*`, `MEDIAPEER_SONARR_*` and `MEDIAPEER_SAVE_ROOT_ON_ARR` still work: at each start they fill in a server the page has not set up. One removed on the page comes back at the next start while its variables are still set.

With Radarr or Sonarr set up and `save.handoff` on, each saved copy is handed over once your server has scanned it in:

- MediaPeer adds the movie or show when it is missing: wanted, with the quality profile and root folder most of your titles use, and no search. A show it adds wants only the episodes MediaPeer hands over or you say yes to, not new ones.
- It imports the saved file in Move mode, so it lands in your own folder with your naming, and the copy is listed as handed over with its new path. Hearts and positions follow it to the item it becomes.
- If Radarr or Sonarr already has a file for the title, its file stays, the saved copy stays in MediaPeer's folder, and the admin page says so. MediaPeer never deletes or replaces their files.
- A hand-over that fails is tried again later, like a copy.

MediaPeer and Radarr/Sonarr must run as the same user (on Unraid, PUID 99 and PGID 100) so the hand-over can move files out of the save folder.

Radarr and Sonarr must see the save folder, at the path the page asked for (or `MEDIAPEER_SAVE_ROOT_ON_ARR`) when they see it at another path than MediaPeer does. Their root folders should be folders of the libraries MediaPeer writes into, so one scan sees the file move.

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
| `access.tailscaleOnly` | `false` | The admin page opens only from a Tailscale address or this box. See "The admin page and its login" |

The admin API is `GET /api/saves`, `POST /api/saves {"itemKey": "..."}`, `GET /api/asks`, `POST /api/asks {"itemKey": "...", "answer": "yes"}`, `GET /api/settings` and `POST /api/settings {"protect": {...}, "save": {...}}`. `POST /api/saves {"showKey": "show:tvdb:78490", "season": 1}` saves every episode of one season, or of the whole show without `season`. The admin page asks "Get it back?" on Home and lists protected and saved titles under Kept safe.

## The admin page and its login

The admin page is at `http://<your box>:8789`, on your home network. Like Radarr and Sonarr, it has one admin login and no user list.

- **First visit.** The page asks you to choose a username and a password of at least 10 characters. Anyone who can reach the page could choose it first, so open it soon after installing, or set `MEDIAPEER_ADMIN_USER` and `MEDIAPEER_ADMIN_PASSWORD`: at start, they set the login when there is none yet.
- **Sessions.** Logging in keeps you in for 30 days in that browser. Settings has Log out, and Change password, which needs the current one and logs out every other browser.
- **Wrong passwords.** After 5 wrong tries from one address, each further try waits 1 second, then 2, 4, and so on, up to 60 seconds. A right password resets the count.
- **Forgot the password.** Run `mediapeer reset-login` on the box. The next visit chooses a new login.
- **MediaPeer's own Tailscale.** When MediaPeer runs its own Tailscale machine (`MEDIAPEER_TAILSCALE=on`, as in the Unraid image), Tailscale hands every connection from your tailnet to `127.0.0.1` inside MediaPeer, so the page refuses every connection to `127.0.0.1` and `::1`. Your home network and the `mediapeer` commands (on `127.0.0.2`) still reach it. Only over Tailscale is hidden, since the page never answers Tailscale in this mode.
- **Only over Tailscale.** Settings, "Login and access", has "Only open this page over Tailscale", off by default. When it is on, the page answers only addresses in 100.64.0.0/10 or fd7a:115c:a1e0::/48, and this box itself. It can be turned on only from one of those, so you cannot lock yourself out. MediaPeer judges the address the connection comes from and ignores forwarding headers. Behind a reverse proxy it sees the proxy's address: a proxy on this box counts as this box, so everyone who reaches the proxy gets in. Do not put the page behind a proxy if you turn this on.
- The login is stored as a salted scrypt hash in `mediapeer.db`; sessions as hashes of their tokens. The page is plain HTTP on your home network, like Radarr and Sonarr; over Tailscale the connection is encrypted.

The page's calls: `GET /api/auth` answers `{state: "setup" | "login" | "in", user?}`; `POST /api/auth/setup` and `POST /api/auth/login` take `{"user", "password"}`; `POST /api/auth/logout`; `POST /api/auth/password {"current", "password"}`. Without a session every other call answers 401 `{"error", "login": true}`.

## Link with an existing token (test and advanced use)

`link-existing` links MediaPeer with a token for a user that already exists, such as a limited user your friend made for you on their Jellyfin. MediaPeer makes no user and gets no API key. It shares the libraries that user can see. A server linked this way can serve titles to a friend, but cannot have writing turned on. On Emby 4.10, put `user_id` in the token file, because Emby cannot say which user a bare token belongs to.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `MEDIAPEER_DATA` | `./data` | Folder for `mediapeer.db` (mode 600) |
| `MEDIAPEER_BIND` | `0.0.0.0` | Address of the peer listener |
| `MEDIAPEER_PORT` | `8788` | Port of the peer listener |
| `MEDIAPEER_ADMIN_BIND` | `0.0.0.0` | Address of the admin page and API: every address, so your home network reaches the login |
| `MEDIAPEER_ADMIN_PORT` | `8789` | Port of the admin page and API |
| `MEDIAPEER_ADMIN_URL` | `MEDIAPEER_DATA/admin-url`, else `http://127.0.0.1:8789` | Where the CLI commands send their requests. `serve` writes `admin-url` at each start: `127.0.0.2` with its own Tailscale, else `127.0.0.1` |
| `MEDIAPEER_ADMIN_USER`, `MEDIAPEER_ADMIN_PASSWORD` | none | The admin page's login, set at start when there is none yet. Set both or neither |
| `MEDIAPEER_NAME` | host name | Name your friend sees |
| `MEDIAPEER_PUBLIC_URL` | `http://<host>:<port>`, or with its own Tailscale `http://<its Tailscale IPv4>:<port>` | Address your friend's MediaPeer uses. The pairing code carries it. With its own Tailscale, no code is made before the sign-in |
| `MEDIAPEER_PLAY_BASE` | `MEDIAPEER_PUBLIC_URL` (not with its own Tailscale), else `http://<host>:<port>` with the host you first opened the admin page at, logged in | Start of each pointer's link. Your media server must reach it. |
| `MEDIAPEER_TAILSCALE` | `off` (`on` in the Unraid image) | `on`: MediaPeer starts and watches its own `tailscaled` in userspace mode (no root, no TUN device), restarts it when it stops, and calls your friend through it |
| `MEDIAPEER_TAILSCALE_HOSTNAME` | `mediapeer-<MEDIAPEER_NAME>` | Its machine name in Tailscale |
| `MEDIAPEER_TAILSCALE_AUTHKEY` | none | Signs in with this key instead of the page's link |
| `MEDIAPEER_TAILSCALE_BIN_DIR` | `PATH` | Folder with `tailscale` and `tailscaled` |
| `MEDIAPEER_TAILSCALE_PROXY_PORT` | `8790` | Port of Tailscale's outbound proxy, on `127.0.0.2` |
| `MEDIAPEER_TAILSCALE_LOGIN_SERVER` | Tailscale's | Another control server, such as a Headscale (tests use one) |
| `MEDIAPEER_POINTER_ROOT` | none | Pointer folder as MediaPeer sees it |
| `MEDIAPEER_POINTER_ROOT_ON_SERVER` | none | Pointer folder as your media server sees it |
| `MEDIAPEER_SAVE_ROOT` | none | Folder for saved copies as MediaPeer sees it |
| `MEDIAPEER_SAVE_ROOT_ON_SERVER` | none | Folder for saved copies as your media server sees it |
| `MEDIAPEER_RADARR_URL`, `MEDIAPEER_RADARR_KEY` | none | Radarr's address and API key, used when the page has not set Radarr up. Set both or neither |
| `MEDIAPEER_SONARR_URL`, `MEDIAPEER_SONARR_KEY` | none | Sonarr's, the same way |
| `MEDIAPEER_SAVE_ROOT_ON_ARR` | `MEDIAPEER_SAVE_ROOT` | Folder for saved copies as Radarr and Sonarr see it, when the page has not set one |
| `MEDIAPEER_SYNC_MINUTES` | `15` | Minutes between full syncs (1 or more) |
| `MEDIAPEER_QUICK_SECONDS` | `60` | Time between quick checks of hearts and watching on your own server; `0` turns them off |
| `MEDIAPEER_SERVICE_USER` | `mediapeer` | Name of the hidden user setup makes and manages |
| `MEDIAPEER_SERVER_URL` | none | Where setup's "find my server" looks first, before the usual addresses (ports 8096, and 8920 over HTTPS) |
| `MEDIAPEER_FEEDBACK_REPO` | `scottie8392/mediapeer-app` | The GitHub repository (owner/name) whose bug or idea form the page's **Send feedback** fills in. That repository needs MediaPeer's two issue forms. MediaPeer sends nothing itself: the form opens in your browser, and you press Submit there |

## Limits in this step

- The image is built for `linux/amd64` only, like Unraid.
- The code carries your MediaPeer's Tailscale address in your own tailnet. If your friend's tailnet already uses that address for one of its machines, Tailscale shows yours there at another address, and the code can't reach you. Then set `MEDIAPEER_PUBLIC_URL` to `http://<the address your friend's Tailscale shows>:8788` and make a new code.
- Each friend shares their MediaPeer machine with the other in Tailscale. A shared machine accepts connections but cannot start them, so pulling both ways needs a share each way.
- The `mediapeer` user has remote access turned on. On an Emby 4.10 server (2026-12-11), a sign-in from the same box through Docker's port mapping counted as remote, and a user without remote access got 403 at setup. Friends never reach the media server: they talk only to MediaPeer.
- `/play/*` has no login, because your media server and TVs open it. Anyone who can reach the peer listener can play the titles your friend shares with you.
- After a rewrite, Jellyfin 12.4's item details still show the old link, but playback reads the new link from the file.
- MediaPeer copies only when told to (Copy right away, or `save`). It has no night window or bandwidth cap yet. "Get it back?" shows on the admin page only: no notice in Jellyfin or Emby yet.
- MediaPeer does not add Radarr or Sonarr list exclusions, and does not work with Sportarr.
- A saved copy you delete yourself stays listed as saved, and MediaPeer does not copy it again.
- In the minutes between a copy landing and its pointer going, Jellyfin lists the title twice, and Emby shows one title with two versions.

## License

MediaPeer is free software under the [GNU Affero General Public License, version 3](LICENSE) (`AGPL-3.0-only`).

The image also carries Tailscale, Node.js, and other software under their own licenses. [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) lists them, with Tailscale's license.
