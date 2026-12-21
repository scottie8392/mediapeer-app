# Throwaway Emby and Jellyfin for integration tests

`up.sh <emby|jellyfin>` starts Emby 4.10.2.0 (port 18096) or Jellyfin 12.4.0 (port 18097) on 127.0.0.1, runs the startup wizard, makes admin `admin` with a random password, adds three seeded libraries and waits for the scan. It prints one JSON line on stdout:

```json
{"kind": "emby", "url": "http://127.0.0.1:18096", "adminUser": "admin", "adminPassword": "...",
 "libraries": [{"name": "Movies", "id": "3", "guid": "..."}, {"name": "Shows", "id": "5", "guid": "..."}, {"name": "Family", "id": "7", "guid": "..."}]}
```

Jellyfin libraries have `id` only. `down.sh <emby|jellyfin|all>` stops the server and deletes its data. `check.py <kind>...` proves the whole loop: up, up again, API counts, fence, down, cleanup.

`up.sh <emby|jellyfin> arr` also starts a throwaway Radarr and Sonarr (see [Radarr and Sonarr](#radarr-and-sonarr-arr)), and the JSON line gains:

```json
 "radarr": {"url": "http://127.0.0.1:17878", "apiKey": "...", "rootFolder": "/mnt/cachessd/projects/.mediapeer-test-cache/run/emby/media/radarr"},
 "sonarr": {"url": "http://127.0.0.1:18989", "apiKey": "...", "rootFolder": "/mnt/cachessd/projects/.mediapeer-test-cache/run/emby/media/sonarr"}
```

## Seed (seed.py)

| Library | Content |
|---|---|
| Movies | The Matrix (1999), Heat (1995) as 1-second `.mkv` clips; Ace Ventura Pet Detective (1994) as a fake `.iso`. Folders `Title (Year) [tmdbid-N]`, NFO with TMDB and IMDb ids. |
| Shows | Monk (2002) `[tvdbid-78490]`: S00E01, S01E01, S01E02, S01E03-E04. Breaking Bad (2008) `[tvdbid-81189]`: S01E01 to S01E03. `.strm` files pointing at `http://127.0.0.1:9`. `tvshow.nfo` with TVDB, TMDB and IMDb ids. Episodes carry no ids. |
| Family | Frozen (2013), a real, matchable movie in a library that must never be shared. |

Scanned counts on both servers: 3 movies; 2 series, 3 seasons, 7 episodes; 1 movie. Metadata and image fetchers are off and the server has no internet, so every id comes from the NFO files.

## The fence

- Each server runs under `browser-safe-herdr`: memory cap (5% of RAM), one run at a time, everything killed when the run ends. A run ends after `MEDIAPEER_TEST_TIMEOUT_S` (default 7200) even without `down.sh`.
- `fence.py` puts the server in its own network namespace from its first start (user namespace, no root). It has loopback only, no route, so nothing on the LAN can see it or its discovery traffic. A relay listening on the host's 127.0.0.1 is the only way in.
- UPnP and auto-discovery are off in the config before the first start. Emby's DLNA and port-mapping plugins are deleted from the unpacked copy.
- Only one test server at a time. `up.sh` refuses to start the second kind while the first is up.
- Radarr and Sonarr are not fenced. See the next section.

## Radarr and Sonarr (arr)

- `up.sh <kind> arr` starts Radarr 7.0.3.10918 (127.0.0.1:17878) and Sonarr 4.0.20.3014 (127.0.0.1:18989) from their official GitHub releases (`linux-core-x64` and `linux-x64`), checked against GitHub's release digest. They run in the same `browser-safe-herdr` run as the media server, so the memory cap, the timeout and `down.sh` stop all three. `fence.py --outside` starts them before it enters the fence. They need no ICU setting on this box.
- Before the first start, `up.sh` writes each `config.xml`: bound to 127.0.0.1, a random API key, `AuthenticationMethod` `External` (no login page, the API still needs the key), analytics off, `UpdateAutomatically` off. Both apps set `UpdateMechanism` back to `BuiltIn` on their own, so they check for an update at start but never install one. They have no indexer, download client, import list or notification.
- `seed.py` turns on each app's "Kodi (XBMC) / Emby" metadata, with images off. An imported movie or episode then gets an NFO file beside it. The test server has no internet, so that NFO is where it gets the ids, as with the seed. Without it, Emby listed an imported Inception with no ids at all.
- Each root folder, `run/<kind>/media/radarr` and `run/<kind>/media/sonarr`, is also a second folder of `Movies` or `Shows`. A file that Radarr or Sonarr puts there reaches the media server with a scan of that one library. Each root folder holds a hidden `.keep` file. Without it, Jellyfin 12.4 skips the root folder at the first scan, and a scan of the library never finds a movie or episode put there later (measured 2026-12-11).
- `up.sh <kind> arr` restarts a server started without `arr`, and `up.sh <kind>` restarts a server started with `arr`. Each call gets the stack it asks for. A rerun the same way reuses the running stack.
- Not fenced: Radarr and Sonarr run in the host's network namespace, because they need the internet. The fence has loopback only and no route, so a lookup cannot work inside it. In one start, add and import, they reached `radarr.servarr.com` and `services.sonarr.tv` (update check), `api.radarr.video` and `skyhook.sonarr.tv` (lookups and adds), `image.tmdb.org` and `artworks.thetvdb.com` (posters for their own cache), and `thexem.info` (Sonarr's scene numbering), all on port 443. They listen only on 127.0.0.1, and the run opens no UDP port (`check.py` checks both). A test must never give them an indexer or a download client.
- `check.py <kind>... arr` runs every `up.sh` with `arr` and also checks, for each app: the API answers with the key and refuses without it (HTTP 401), the root folder, zero indexers, download clients and import lists, only the NFO metadata on, an online lookup (Inception by TMDB id 27205, Lost by TVDB id 73739), and a file dropped in the root folder that a scan of one library finds and, once deleted, removes. Then `up.sh <kind>` and `up.sh <kind> arr` must each restart the stack.

## Tailnet (tailnet)

MediaPeer's own Tailscale machine (docs/container.md) is tested on a local control server, never on Tailscale's.

- `tailnet.sh install` fetches Headscale 0.29.8 (the official GitHub release binary, checked against GitHub's release digest) and Tailscale 1.106.5's static build from pkgs.tailscale.com (checked against its published SHA-256) into the cache, and prints `{"headscale", "bin", "controlUrl"}`.
- `up.sh <kind> tailnet` also starts Headscale on `127.0.0.1:18300` (gRPC on 18301), in the same `browser-safe-herdr` run as the media server, started by `fence.py --outside` like Radarr and Sonarr. The JSON line gains `"tailnet": {"controlUrl", "bin", "dir"}`. Its database, socket and config live in `run/<kind>/headscale`. MagicDNS, update checks and metrics are off. Its relay (DERP) is Headscale's own, served on plain HTTP at its port, and its STUN answers on `127.0.0.1:18303`; each test `tailscaled` runs with `TS_DEBUG_USE_DERP_HTTP=1` to use that relay. Without a relay, the first WireGuard handshake to a new peer was lost and the next came 5 s later, so joining a group took 7 to 18 s here and a first connection 6 to 10 s (see `tailnet.sh`).
- `tailnet.sh key <dir>` prints a reusable 24-hour pre-auth key for the user `test`; `tailnet.sh register <dir> <login URL>` approves a node that is waiting at that sign-in link, as a person would on Tailscale's page.
- The tests start each `tailscaled` themselves, through `mediapeer serve` with `MEDIAPEER_TAILSCALE_LOGIN_SERVER` and `TS_NO_LOGS_NO_SUPPORT=true`, each with its own state folder and socket under the scratch folder, and stop them at the end.
- `up.sh <kind> tailnet`, `up.sh <kind> arr tailnet` and `up.sh <kind>` restart a stack started another way; a rerun the same way reuses it. Measured 2026-12-12: `up.sh emby tailnet` 27 s with the binaries cached, 0.3 s again on a running stack.
- `tailnet-probe.ts` proves the three premises in docs/container.md with stand-in listeners, and prints what each connection saw.

## Disk

Everything lives in `$MEDIAPEER_TEST_CACHE` (default `/mnt/cachessd/projects/.mediapeer-test-cache`, on disk, never `/tmp`): `downloads/` (official release files, checksummed, 376 MB, plus 208 MB for Radarr and Sonarr), `dist/` (unpacked: Emby 915 MB, Jellyfin with ffmpeg 439 MB, Radarr 266 MB, Sonarr 232 MB), `seed/clip.mkv`, and `run/<kind>/` (server data and seed media, a few MB, deleted by `down.sh`). Delete the folder to reclaim it all (2.4 GB with Radarr and Sonarr).

## Scanning one library (refresh-probe.ts)

`node test/servers/refresh-probe.ts <emby|jellyfin>` starts the server, changes files the way MediaPeer does, and scans one library with `POST /Items/{id}/Refresh` (`Recursive=true`, both refresh modes `Default`, nothing replaced). Each step also plants a control title in the same library's own folder and a title in Family. The control proves the scan ran. The Family title shows whether the scan reached other libraries. Results on 2026-12-11, one run each:

| Change, then a scan of that library | Emby 4.10.2.0 | Jellyfin 12.4.0 |
|---|---|---|
| New folder added to the library, with a movie or a series in it | Found | Missed. A whole-server scan (`POST /Library/Refresh`) finds it. |
| New movie folder or new episode in a folder the library already had | Found | Found |
| Movie folder or episode deleted | Removed | Removed |
| Folder taken out of the library | Its titles removed | Its titles removed |
| Family scanned too | No. A whole-server scan does scan it. | No. A whole-server scan does scan it. |

## Writing a user's heart and position (userdata-probe.ts)

`node test/servers/userdata-probe.ts <emby|jellyfin>` writes a heart, played state, play count, position and last-played date for a second, non-admin user, with an API key as MediaPeer does, through each candidate route, and reads them back from `GET /Users/{user}/Items/{id}`. Results on 2026-12-11:

| Route | Emby 4.10.2.0 | Jellyfin 12.4.0 |
|---|---|---|
| `POST /Users/{user}/Items/{id}/UserData` with `IsFavorite`, `Played`, `PlayCount`, `PlaybackPositionTicks`, `LastPlayedDate` | 204. Sets all but the heart. | 200. Sets all five. |
| `POST /Users/{user}/FavoriteItems/{id}` | Sets the heart | |
| `/UserItems/...`, `/UserFavoriteItems/...`, `/UserPlayedItems/...` | 404 | Work |

Emby's `/Items` list shows `PlayCount` 0; read one item to see it. MediaPeer writes with the `UserData` route on both servers, plus `FavoriteItems` for a heart on Emby, and only to the item ids it moves data onto.

## A player part way through (playing-probe.ts)

`node test/servers/playing-probe.ts <emby|jellyfin>` plays `.strm` movies the way an app does (`POST /Sessions/Playing`, `/Sessions/Playing/Progress`, `/Sessions/Playing/Stopped`, with an admin token and its own device id) and reads `GET /Sessions` and the item's user data with an API key at every step. It was written for "What About Bob?" (owner, 2026-12-20). Results on 2026-12-21, one run each (the runtime of a `.strm` the fenced server cannot probe is unknown):

| Step | Emby 4.10.2.0 | Jellyfin 12.4.0 |
|---|---|---|
| `GET /Sessions` with an API key while the admin plays | Every session; `NowPlayingItem.Id` and `PlayState.MediaSourceId` are the item played | The same |
| Progress at 15 min, runtime unknown | Played: true at once | The same |
| Position 15 min written, Playing again, Stopped at 99 min | Played: true, position 0 | The same |
| The item's file deleted and scanned out while it plays | Progress and Stopped answer 500 ("SQLiteException"); the item answers 404, "The requested item could not be found. It may have been recently removed from the server." Nothing is recorded anywhere. | Progress and Stopped answer 500; the item answers 404. Nothing is recorded anywhere. |
| A second item of the same title (same TMDB id) scanned in while the first plays, then Playing again and Stopped at 99 min | Both answer 204; Played: true on both items (Emby shares one title's user data) | Both answer 204, and nothing is recorded on either item: Played false, position 15 min, play count unchanged |

So MediaPeer changes nothing about a title while a player plays it: `src/playing.ts`, `test/integration/playing.test.ts`.

## Time (measured 2026-12-11, one run each)

| | Emby | Jellyfin |
|---|---|---|
| `up.sh`, empty cache (downloads included) | 15 s | 35 s |
| `up.sh`, warm cache | 7 s | 22 s |
| `up.sh` again on a running server | 0.2 s | 0.7 s |
| `down.sh` | 0.5 s | 0.3 s |

With `arr`, measured 2026-12-11: one run with an empty cache, six warm runs (two timed alone, four inside `check.py arr`), and every `check.py arr` and `arr-probe.ts` run for memory. Times count from the start of `up.sh`. The box's load average was about 11 on 56 cores.

| | Emby, Radarr, Sonarr | Jellyfin, Radarr, Sonarr |
|---|---|---|
| `up.sh <kind> arr`, empty cache (downloads included) | 35 s | 53 s |
| `up.sh <kind> arr`, warm cache | 12 to 15 s | 24 to 28 s |
| First answer, warm: media server, Radarr, Sonarr | 2 s, 12 to 13 s, 12 to 14 s | 9 to 10 s, 12 s, 12 to 13 s |
| `up.sh <kind> arr` again on a running stack | 0.3 s | 0.8 s |
| Peak memory of the whole run (`memory.peak`, page cache included), cap 3213 MB | 580 to 650 MB, up to 930 MB after `arr-probe.ts` | 690 to 875 MB, up to 960 MB after `arr-probe.ts` |
| `down.sh` | 0.3 s | 0.3 s |

Radarr and Sonarr set the pace with Emby. On a fresh database they run their migrations first: 10.2 s of Radarr's 10.9 s before it listens, and 12.4 s of Sonarr's 13.2 s. With Jellyfin, its own wizard and scan set the pace. Radarr and Sonarr answer at 12 to 13 s, long before `up.sh` ends. Warm runs took 24 to 28 s with `arr` and 21 to 24 s without. That gap is about the size of the run-to-run spread on this loaded box, and it was not profiled.

## Where the media server sees MediaPeer's folder (folders-probe.ts)

`node test/servers/folders-probe.ts <emby|jellyfin>` checks that MediaPeer can learn by itself where the media server sees its media share. The probe stands in for a container mount: a link in `$MEDIAPEER_CONTAINER_SCRATCH` points at the seed media folder, so MediaPeer writes through one path and the server reads through another. It writes `mediapeer/probe-<random>.txt` (and a hidden twin) through the link, then asks the server with an API key to list `<prefix>/mediapeer` for every folder above a library folder, longest first. Results on 2026-12-12, one run each:

| `GET /Environment/DirectoryContents?Path=...&IncludeFiles=true&IncludeDirectories=true` | Emby 4.10.2.0 | Jellyfin 12.4.0 |
|---|---|---|
| `<seed media>/mediapeer`, the folder the link leads to | 200, `[{"Name", "Path", "Type": "File"}]`, the probe and its hidden twin | The same |
| `<prefix>/mediapeer` for each folder further up, where there is no such folder | 404, `The directory '...' could not be found.` | 404, `Error processing request.` |
| `<seed media>/mediapeer` without `IncludeFiles` | 200, `[]` | 200, `[]` |
| The same after the probe is deleted | Only the hidden twin | Only the hidden twin |
| Parameter names in lower case (`path`, `includeFiles`) | Same answer | Same answer |

Both servers list hidden files too, and both read the disk at each call, so the listing shows a file at once and drops it once it is deleted. A folder above the media folder that happens to hold a `mediapeer` folder of its own answers 200 with that folder's files, without the probe. MediaPeer's API key and an administrator's token get the same answers.

## Handing a file to Radarr and Sonarr (arr-probe.ts)

`node test/servers/arr-probe.ts [emby|jellyfin]` starts the stack with `arr`, adds a movie and a series without a search, and has each app move a 1-second clip from a folder outside its root folder into it with a `ManualImport` command. Then it scans one library on the media server. Results on 2026-12-11, at least two runs on each server. Radarr and Sonarr answered the same way with Emby and with Jellyfin.

| Step | Radarr 7.0.3 | Sonarr 4.0.20 |
|---|---|---|
| Add without search | `POST /api/v3/movie` `{"title":"Inception","tmdbId":27205,"qualityProfileId":1,"rootFolderPath":"<root>","monitored":true,"minimumAvailability":"released","addOptions":{"searchForMovie":false}}`. Path `<root>/Inception (2010)`. | `POST /api/v3/series` `{"title":"Lost","tvdbId":73739,"qualityProfileId":1,"rootFolderPath":"<root>","monitored":true,"seasonFolder":true,"addOptions":{"monitor":"none","searchForMissingEpisodes":false,"searchForCutoffUnmetEpisodes":false}}`. Path `<root>/Lost`. The series comes back `monitored: false`. Its 149 episodes are listed within 0.1 s, none monitored. |
| What Radarr or Sonarr sees in the folder | `GET /api/v3/manualimport?folder=<dir>&filterExistingFiles=false`: the movie, quality WEBDL-480p, English, rejected as `Sample` | The same call: the series and S01E01, quality SDTV, English, rejected as `Sample` |
| Import | `POST /api/v3/command` `{"name":"ManualImport","importMode":"move","files":[{"path":"<dir>/Inception (2010).mkv","movieId":1,"quality":<from the GET>,"languages":<from the GET>}]}` | The same with `"seriesId":1,"episodeIds":[30]` in place of `movieId` |
| Command status seen (polled every 250 ms) | `started` ("Processing file 1 of 1"), then `completed`, result `successful` ("Manually imported 1 files") | The same |
| Time from the POST to `completed` | 0.4 to 0.7 s | 0.4 to 0.8 s |
| Final file | `<root>/Inception (2010)/Inception (2010).mkv` and `Inception (2010).nfo`. The source file is gone and its empty folder is left. | `<root>/Lost/Season 1/Lost (2004) - S01E01.mkv` and `.nfo`, `<root>/Lost/tvshow.nfo`. The empty source folder is left. |
| A scan of that one library | Listed within 0.8 s, with `Tmdb` 27205 and `Imdb` tt1375666 | Listed within 0.6 s, the series with `Tvdb` 73739, the episode with its own `Tvdb` id |

The `Sample` rejection does not stop a `ManualImport` that names the file. On Jellyfin, a new title can be listed before it has its ids: once Inception, once the episode, which got its ids 0.8 s later. Wait for the ids, not only for the title. `<root>` is the app's `rootFolder` from the JSON line, and `<dir>` is a folder outside it.
