# MediaPeer

[Install](#install) · [Troubleshooting](#troubleshooting) · [Uninstall](#uninstall) · [Changelog](CHANGELOG.md) · [Report a bug](https://github.com/scottie8392/mediapeer-app/issues/new/choose) · [Reference](docs/reference.md) · [License](LICENSE)

MediaPeer lets a group of friends watch each other's Emby or Jellyfin movies and TV from their own library. Your friends' titles show up mixed in with yours, on every TV and phone. You see only the ones you don't already have, and a title two friends have shows once, so nothing is duplicated. They stream from a friend's server when you press play, and nothing is copied to your disk.

If someone on your server hearts one of your friends' titles or is partway through it, MediaPeer can also keep a copy on your disk. Then you still have it if the friend deletes it.

Friends share as a group. One of you starts it; everyone else joins with an invite code and presses **Join**. The servers reach each other over [Tailscale](https://tailscale.com), on a network made for the group, so nobody opens a port to the internet. MediaPeer brings its own Tailscale, and your server needs nothing else. Joiners don't need a Tailscale account.

MediaPeer is a Docker app (Unraid template included), in beta. On Unraid, the template fills in its settings. On another Docker host, `docker-compose.yml` does: see [Other Docker hosts](#other-docker-hosts-synology-truenas-any-linux).

## What you need

- An Unraid server with Docker turned on. Not on Unraid? See [Other Docker hosts](#other-docker-hosts-synology-truenas-any-linux) for what you need instead.
- Emby or Jellyfin running on it in Docker, with a Movies library and a TV library, and the admin name and password you use to sign in to it.
- An invite code from a friend whose MediaPeer is in a group. If nobody you know has a group yet, you start one: that takes a new Google account and a free Tailscale account for the group, made once (step 4).
- At least one friend who does the same on their server. Send them the link to this page.

Each of you needs about 15 minutes. Nothing has to be done together: an invite code waits 24 hours. In this guide, you are Alex and your friend is Sam.

## Install

### 1. Add MediaPeer to Unraid

1. Open Unraid's terminal with the `>_` icon at the top right. Paste this line and press Enter:
	```
	curl -fsSL -o /boot/config/plugins/dockerMan/templates-user/my-MediaPeer.xml https://raw.githubusercontent.com/scottie8392/mediapeer-app/main/unraid/mediapeer.xml
	```
	You should see no output. That means it worked.
2. Go to the **Docker** tab and press **Add Container**. Under **Template**, pick **MediaPeer**.

	You should see MediaPeer's icon and a form with empty fields.

### 2. Fill in the form

| Field | What to type | Example |
|---|---|---|
| **Your name** | The name your friends see. | `Alex` |
| **Media share** | The share that holds your movies and TV: the same folder you gave Emby or Jellyfin. | `/mnt/user/media` |

To find your media share, go to the **Docker** tab, click the Emby or Jellyfin icon, and choose **Edit**. Look at its paths. The **Host Path** of the one your movies and TV are in is your media share, for example `/mnt/user/media` (its **Container Path** might be `/data`). Type that Host Path. If Emby or Jellyfin has your movies and TV as two separate paths, such as `/mnt/user/media/movies` and `/mnt/user/media/tv`, type the folder that holds both: `/mnt/user/media`. Setup then shows the one path to add to Emby or Jellyfin.

MediaPeer makes a `mediapeer` folder in your media share, with `titles` inside for one small link file per friend's title and `saved` for saved copies. It finds by itself where Emby or Jellyfin sees that folder.

Leave everything else as it is. Keep **Network Type** on **bridge**. Press **Apply**.

You should see Unraid download the image and then show **MediaPeer** as started on the **Docker** tab.

### Other Docker hosts (Synology, TrueNAS, any Linux)

Not on Unraid? Do these steps in place of steps 1 and 2, then go on with step 3. MediaPeer runs on any Docker host with Docker Compose, from the `docker-compose.yml` file in this repository. Before each version of the image is published, it is started from that file on Linux.

You need:

- A 64-bit Intel or AMD machine (x86-64). The image does not run on ARM machines, such as a Raspberry Pi or an ARM-based NAS.
- Docker with Docker Compose. The command `docker compose version` prints a version.
- Emby or Jellyfin on the same machine, with your movies and TV in a folder on it.

1. Make a folder for MediaPeer, and download `docker-compose.yml` into it:
	```
	mkdir -p ~/mediapeer && cd ~/mediapeer && curl -fsSL -O https://raw.githubusercontent.com/scottie8392/mediapeer-app/main/docker-compose.yml
	```
2. Open `docker-compose.yml` in a text editor. Change the four settings under the comments that start with `Change this`:

	| Setting | What to put | Example |
	|---|---|---|
	| `MEDIAPEER_NAME` | The name your friends see. | `Alex` |
	| `PUID` and `PGID` | The numbers of the user and the group that own your movies and TV. | `1000` and `1000` |
	| The line that ends in `:/media` | Before the colon, the folder that holds your movies and TV: the same one you gave Emby or Jellyfin. | `/srv/media:/media` |

	To find `PUID` and `PGID`, run `id` with the name of the user that owns your movies and TV, such as `id alex`. It prints a line such as `uid=1000(alex) gid=1000(alex) groups=...`. `PUID` is the number after `uid=`, and `PGID` is the number after `gid=`. If Emby or Jellyfin runs in Docker with a `PUID` and a `PGID`, use the same numbers.

	To find the folder that holds your movies and TV, look at how Emby or Jellyfin gets it. In its compose file or its Docker settings, a line such as `/srv/media:/data` gives it the folder `/srv/media`, the part before the colon.
3. In the same folder, start MediaPeer:
	```
	docker compose up -d
	```
	You should see Docker download the image and start the `mediapeer` container. MediaPeer keeps its settings in the `config` folder next to `docker-compose.yml`.
4. Go on with [step 3](#3-set-up-on-mediapeers-page), and open the page at `http://<this machine's address>:8789`.

The rest of this guide names Unraid's screens. On another Docker host, do this instead, in MediaPeer's folder:

| Where this guide says | Do this |
|---|---|
| `<your Unraid address>` | Use the address of the machine that runs MediaPeer. |
| **Media share** | The part before `:/media` in `docker-compose.yml`. |
| Change a field in a Docker form, then press **Apply** | Change the line in `docker-compose.yml`, then run `docker compose up -d`. |
| A **Host Path** and its **Container Path** | In a line under `volumes:`, the part before the colon and the part after it. |
| **Play address** or **Tailscale auth key**, under **Show more settings** | Delete the `#` and the space after it at the start of the `MEDIAPEER_PLAY_BASE` or `MEDIAPEER_TAILSCALE_AUTHKEY` line, and type your value after the colon. |
| Click MediaPeer's icon, then **Logs** | Run `docker compose logs mediapeer`. |
| `docker exec MediaPeer ...`, in Unraid's terminal | Run `docker compose exec mediapeer ...`. |
| **Check for Updates**, then **Apply Update** | Run `docker compose pull`, then `docker compose up -d`. |
| Change **Repository** to change the update channel | Change the `image:` line, then run `docker compose up -d`. |
| `/mnt/user/appdata/mediapeer` | The `config` folder next to `docker-compose.yml`. |
| Uninstall, steps 2 and 3 | Run `docker compose down --rmi all`. Then delete MediaPeer's folder, such as `~/mediapeer`, with its `config` folder. |

### 3. Set up on MediaPeer's page

On the **Docker** tab, click the MediaPeer icon and choose **WebUI**. You can also go to `http://<your Unraid address>:8789`, such as `http://192.168.1.10:8789`, from a computer on your home network. Open the page right after you install. Whoever opens it first chooses its login.

| Screen | What to do | What you should see next |
|---|---|---|
| **Choose a login for this page** | Pick a username and a password of at least 10 characters. | **Welcome to MediaPeer** |
| **Welcome to MediaPeer** | Press **Get started**. | **Your media server**, with your Emby or Jellyfin marked **Found** |
| **Your media server** | Type your Emby or Jellyfin admin name and password, and press **Continue**. MediaPeer uses the password once and doesn't keep it. If it didn't find your server, press **Type its address** and enter `http://<your Unraid address>:8096`. | **What your friend can see** |
| **What your friend can see** | Tick the libraries your friend may see, and press **Continue**. | **Join your friends** |
| **Your Emby can't see MediaPeer's folder** | You see this only if **Media share** is not the folder Emby or Jellyfin has. The screen lists the folders your libraries use. Follow its steps in the Docker form, press **Apply**, then press **Check again**. | **Join your friends** |
| **Use the mediapeer user you already have?** | You see this only if your server already has a user named `mediapeer`, for example from an earlier install. If that user came from MediaPeer, press **Use this user**. Otherwise rename that user in Emby or Jellyfin, then press **Back** and **Continue**. | **Join your friends** |

### 4. Join your friends

The page asks **Join a group** (picked for you) or **Start a new group**.

**Join a group.** Paste the invite your friend texted you (the whole message, or the code that starts with `MPG1-`) and press **Next**. If the invite has expired, the page says so right away: ask your friend for a new one. The page says **Join Alex's group?**, who is in it, that everyone in it sees the titles in the libraries you ticked and you see theirs, and that you can leave at any time. Press **Join the group**. MediaPeer joins the group's network by itself: you sign in to nothing. Within a minute you should see **Checking the connection** with **"Alex's MediaPeer answered"**. Press **Continue**.

**Start a new group.** Only if nobody you know has one: if a friend already uses MediaPeer, ask them for an invite instead. A group has its own Google account and its own Tailscale account, which belong to the group and not to you, so the group keeps working if you leave. Tailscale is free for up to 50 servers. The page walks you through it. You type each thing in the step where you make it, and a step gets its green check only once MediaPeer has confirmed it.

1. **Make a Google account for the group.** Press **Open Google sign-up**. In Google's **First name** and **Last name** boxes, type the group's name the page gives (`MediaPeer` and `Group`), not an address. When Google asks for an address, choose **Create your own Gmail address** and type the one the page suggests, such as `alex.mediapeer.group@gmail.com` (it has **Copy**). If it is taken, Google offers another. Type the address Google gave you, and its password, in step 1. Step 1 gets its check once both are in. MediaPeer can't sign in to Google, so step 3 checks the address.
2. **Sign up to Tailscale with it.** Press **Open Tailscale sign-up** and choose **Sign up with Google** with the account you just made. Tailscale then asks you to **Add your first device**: don't add one, since this account is only for the group. Go straight to step 3. This step gets its check with step 3.
3. **Make an access token.** Press **Open Tailscale keys**, then **Generate API access token…**. Tailscale asks for two things: type `MediaPeer` as the **Description** (the page has **Copy**) and `1` day as the **Expiration**. Press **Generate**, then **Copy**, and paste it in step 3. MediaPeer uses the token once, to make the group's own key, which doesn't expire, so there is nothing to renew. The page shows **Checking the token with Tailscale…**, then a check on steps 2 and 3 with the account it found, such as **it is alex.mediapeer.group@gmail.com, the group's Google account**. If it says why not, such as the account already having your own devices or being another Google account, do what it says.
4. Press **Start the group**. It can be pressed once every step has its check.

MediaPeer sets up the group's network with the token (its access rules and a limited key for adding and removing group machines), then forgets the token. The Google password stays on your server only. Each friend you were connected with by code gets an invite on their MediaPeer's Home. Until they join, their row on your Home and Sharing says **Alex is invited to your group**, that MediaPeer sent the invite, when it expires, and **Invited, hasn't joined yet**, whether their MediaPeer is online or not. If it expired or never reached them, the row has **Make an invite for Alex**: text them the message it makes. To invite anyone else, on **Sharing** press **Invite someone**, or on the group step of **Walk through setup again** press **Make an invite code**. **Copy message** copies a ready-to-text message. Its first line is a link to a page with your friend's steps: update or install MediaPeer, then join, each with what they should see. It ends with the code, and the friend can paste the whole message. It works once and lasts 24 hours.

If the Tailscale account already has devices of its own, or access rules of its own, starting stops, changes nothing there, and says so: use a new account made for the group.

Once a friend joins, the page shows **Checking the connection**. Meanwhile MediaPeer reads your friends' libraries in the background: the next screens say **Reading Sam's library…** until it has counted the movies and shows your friends have that you don't, and **Add** waits for that count. See [Troubleshooting](#troubleshooting).

**MediaPeer without its own Tailscale** (`MEDIAPEER_TAILSCALE=off`, not the Unraid image) can't be in a group. It connects with one friend by a code, as before: one of you makes a code, the other types it in.

### 5. Add your friend's titles

| Screen | What to do | What you should see next |
|---|---|---|
| **Where should Sam's titles go?** | Pick your Movies library and your TV library, and press **Continue**. | **Ready to add Sam's titles** |
| **Ready to add Sam's titles** | Press **Add to my Emby** (or Jellyfin). | **Keep Sam's titles safe**, with **Adding Sam's titles: 4,210 of 20,015** and a bar at the top |
| **Keep Sam's titles safe** | While the titles are added, choose what MediaPeer keeps (the four parts below), or press **Set up later in Settings** on a part. Then press **Continue**. You can leave the page: adding carries on, and the page shows where it is when you come back. | **Sam's titles are in your Emby** at the top once adding is done; after **Continue**, **You're all set** and your friend's library |

Within a few minutes your friend's titles appear in your Emby or Jellyfin libraries, mixed in with your own. They keep your friend's dates, so they don't flood **Recently added**.

**Keep Sam's titles safe** has four parts:

- **If Sam deletes one.** **Copy ahead** (recommended, picked for you): when someone hearts or starts one of your friend's titles, MediaPeer copies it to the `mediapeer/saved` folder in your media share. If your friend deletes it, you still have it. **Ask me after**: MediaPeer copies nothing. If your friend deletes a title you care about, **Home** asks whether Radarr or Sonarr should download it again.
- **Whose hearts and watching count.** The people on your Emby or Jellyfin. MediaPeer keeps what the ticked ones heart or are watching. To start, the people who run your server (its administrators) are ticked.
- **Drive space for copies.** The most the copies may take, 250 GB to start. When they reach it, MediaPeer stops copying and tells you. It never deletes anything to make room.
- **Radarr and Sonarr.** If you run them, MediaPeer looks for them. Press **Use this one**, paste the API key (in Radarr: **Settings → General → API Key**), and press **Test and save**. It finds where Radarr sees MediaPeer's folder, such as **Radarr sees MediaPeer's saves folder at /data/mediapeer/saved**. Then saved copies are filed and named the way you file your own. If it says **Radarr can't see MediaPeer's saves folder**, add the path it shows to Radarr in Unraid's **Docker** tab, then press **Test and save** again. Press **Skip** for one you don't use.

### 6. Keep Tailscale signed in

In a group there is nothing to do: MediaPeer's machine in the group network is a group machine, and Tailscale does not expire those. Outside a group, open [Machines in Tailscale](https://console.tailscale.com/admin/machines) and, on your `mediapeer-<your name>` machine, choose **⋯** and then **Disable key expiry**. Otherwise Tailscale signs MediaPeer out after 180 days.

### 7. Change what MediaPeer keeps (optional)

Everything on **Keep Sam's titles safe** is also on the page's **Settings**: **If Sam deletes one** and **Whose count** under **Keep safe**, the limit and Radarr and Sonarr under **Drive space**. A part you set up later waits for you there. If you put off **If Sam deletes one**, nothing is copied until you pick **Copy ahead** or **Ask me after**. Connect Radarr or Sonarr with the **Radarr: not set up** and **Sonarr: not set up** buttons, the same way as in step 5.

**Fill gaps with Sonarr**, under **Drive space**, is off to start. On, each full sync asks Sonarr for up to 20 episodes that no server has, of the shows someone hearts or is watching, when an episode before and after it is on some server. Each episode is asked once a week at most. It needs Sonarr set up.

**Save 4K copies to my box**, under **Drive space**, is off to start. 4K always streams. Off, MediaPeer never saves a 4K file: it saves a friend's 1080p copy instead, and when you watch a title only a friend has in 4K, it asks your Radarr or Sonarr for it in 1080p (Kept safe says **1080p on the way**). Without Radarr or Sonarr, Kept safe says **Streams only (4K)**. On, it saves 4K copies too, which take about four times the space.

At the end of **Drive space**, **Held twice** says how many titles your group holds two or more copies of, how much space the extra copies take, and how much of yours one copy of each would free. **Show the biggest** lists them, with who holds each. It only counts: MediaPeer deletes nothing.

## Check that it works

- On MediaPeer's **Home**, under **Health**, **Link to Sam** says **Online**, **Your Emby** (or Jellyfin) says **Linked**, and **MediaPeer's folder** says **Emby sees it**.
- In Emby or Jellyfin, open a movie that only your friend has and press play. It plays like your own.

## Kept safe

**Kept safe** lists what MediaPeer keeps on your server: the titles you saved, and the ones someone hearted or is watching, each with how long it is kept.

- A show has a chip for each season that says what its episodes are, such as **Season 1 · 14 episodes · 13 saved · 1 watched**. **See episodes** lists every episode by season: a kept one with its copy, and the others as **Watched, streams from Sam**, **Streams from Sam**, **In your library**, or **Missing: not on your server or Sam's** when an episode between two that someone has is on no server. A season that only streams is one line.
- A missing episode has **Fill with Sonarr** when Sonarr is set up: MediaPeer asks Sonarr to find it, the same way as a yes to **Get it back?**, and the row then says **Missing: Sonarr is looking for it**. If Sonarr says no, the row says why and offers **Try again**. Without Sonarr, the row says to set it up in **Settings**. To have MediaPeer ask by itself, turn on **Fill gaps with Sonarr** in **Settings**.
- **Recently removed** lists the copies that went back to streaming in the last 30 days, and why: **Watched**, **Removed after 30 days without playing**, **Let go with Stream instead** or **Un-hearted**. A show's episodes fold into one row, or show on the show's own card while some of it is still kept.
- A copy under way shows a bar with how much has arrived, its speed and the time left, such as **Copying: 43%, 2.1 GB of 4.8 GB · 11.4 MB/s · 4 min left**. A show's card adds up its episodes being copied, and Home's **Saved for you** adds up every copy, such as **Copying 11 titles: 2 done · 2.6 GB of about 17.2 GB**. A copy still waiting counts as a typical size, so the total says "about". The bars move by themselves and are still there after a reload.

## Quality

Your group sees every title you share. A copy of reduced quality by the [TRaSH Guides](https://trash-guides.info/) standard (a copy from a known low-quality group, a raw disc copy, 3D, or an x265 re-encode in HD) shows to your friends as **Lower quality, upgrade on the way**. When your Radarr or Sonarr replaces it with a better copy, the tag goes. Old and SD copies, such as a DVD rip of an old show, are not tagged. Nothing on your server changes: your copy stays yours.

- **Quality check**: if you use Radarr or Sonarr, one **Fix it** sets them up the same way before you join or start a group: low-quality groups, raw disc copies and 3D never come in, and an x265 re-encode comes in only when nothing better exists and is swapped when a better copy appears. Before you press, it says what it found in plain words and how many of your files are below the group's quality; the exact changes open under "What stays the same". Then Radarr and Sonarr each search once for better copies of the reduced-quality titles it counted. Scores you set on purpose stay unless you choose Block. **Undo** any profile in Settings, or **Remove everything MediaPeer added**. It works with Recyclarr and Notifiarr, though their next sync can undo it; MediaPeer then tells you.
- When several members have a title, everyone gets the best copy: one without the tag comes first.
- **Better copy now** on Home: when a friend's Radarr or Sonarr replaces a tagged copy of a title you hearted, are watching or saved, Home says so for 14 days.
- **Upgrading** on Sharing: for you and each friend, whether Radarr and Sonarr will replace a tagged copy (**Upgrading: on**), or what is off: upgrades off in a profile, no cutoff, too few titles monitored, or no RSS. MediaPeer reads these once a day and changes none of them.
- The quality of a copy is read only in the libraries ticked on Sharing.

## More friends

### Invite someone

Any member, on **Sharing**, presses **Invite someone** and texts the message it makes (or only the code). The message starts with a link to a page that walks the new member through installing or updating MediaPeer and joining. The new member joins as in step 4 and reaches everyone in the group: nobody connects with anyone one by one. Everyone sees **Riley joined, invited by Sam** on **Sharing**, under **What happened**.

Each title shows once in your libraries, however many members have it, and plays from whichever of them has it, so if one deletes it or is offline, it still plays. Home says how many friends are online, such as **2 of 3 friends online**. Every member sees the same libraries of yours: the ones ticked under **What your friends can see** on **Sharing**.

### Remove a member, or leave

Any member can remove another: on **Sharing**, press **Remove…** beside them. The page says it is for everyone in the group, what leaves your libraries (the titles only they have, with their hearts and watch progress), and that your saved copies and your own files stay. Press **Remove Riley** to go on, or **Cancel**. Their server leaves the group's network, and everyone sees who removed them. They can come back only with a new invite.

To leave, press **Leave the group…** on **Sharing**. Titles only the others have leave your libraries; your saved copies and your own files stay.

### Group admins

One to three members keep the group's login (its Google and Tailscale account) on their own server. They are the group admins; the one who started the group is the first. A group admin can press **Make group admin…** beside a member: MediaPeer sends the login to that member's MediaPeer, sealed so only it can read it, and everyone sees **Alex made Sam a group admin**. Keep two: if the group's network is ever lost, a group admin is who sets it up again, from **Sharing**. The last group admin who leaves is asked to pick who takes over.

**Settings → Group account** shows every member the group's email and its group admins. Only a group admin's page can show the password, after a confirm.

### Moving a pair into a group

Friends who connected by a code before groups keep everything. When one of you starts a group (on **Sharing**, the **Group** card, **Start a group**), the other's **Home** says **Alex invited you to a group**; press **Join the group**. Nothing in your libraries changes: the same titles, hearts and watch progress. You don't touch Tailscale; only the one who starts the group makes its accounts. Your own Tailscale account is not used or changed. Its old `mediapeer-<your name>` machine stays listed there, signed out: you may delete it in [Machines in Tailscale](https://console.tailscale.com/admin/machines).

## Update

On the **Docker** tab, press **Check for Updates**. When MediaPeer shows **update ready**, click it and choose **Apply Update**. Your login, settings, group, and Tailscale sign-in are kept in `/mnt/user/appdata/mediapeer`. They stay through updates. The [Changelog](CHANGELOG.md) lists what changed in each version.

### Update channels

| Channel | Repository | What you get |
|---|---|---|
| **latest** (the install's default) | `ghcr.io/scottie8392/mediapeer:latest` | A version once it has passed a test on real servers. |
| **beta** | `ghcr.io/scottie8392/mediapeer:beta` | Each new version the day it comes out, before it is tested on real servers. |

To change channel: click the MediaPeer icon on the **Docker** tab, choose **Edit**, change the end of **Repository** to `latest` or `beta`, and press **Apply**.

To go back to the version before, if a new one gives you trouble: click the MediaPeer icon on the **Docker** tab, choose **Edit**, type that version in place of `latest` in **Repository**, such as `ghcr.io/scottie8392/mediapeer:0.5.0-beta.11`, and press **Apply**. Your login, settings, friends and the titles in your libraries stay. Go back one version at a time: each version is tested to open what the next one leaves. MediaPeer then stays on that version. To get updates again, put back `latest`.

## Troubleshooting

| What you see | What to do |
|---|---|
| The page doesn't open | On the **Docker** tab, check that MediaPeer is started. Open the page from a computer on your home network, using your Unraid server's address and port 8789. |
| **MediaPeer did not find a media server**, or found the wrong one | Pick Emby or Jellyfin and type `http://<your Unraid address>:8096`. If it found the wrong one, press **Type its address** first. |
| The admin name or password is refused | Use the name and password you sign in to Emby or Jellyfin with, for an administrator. |
| **Your Emby can't see MediaPeer's folder**, or **MediaPeer's folder** says **Emby can't see it** on Home | **Media share** must be the folder Emby or Jellyfin has, as in step 2. The page lists the folders your libraries use and the steps. Change **Media share** in the Docker form and press **Apply**, then press **Check again**. |
| **MediaPeer needs your media share** | Set **Media share** in the Docker form, as in step 2, and press **Apply**. |
| **Use the mediapeer user you already have?** | See step 3. If an earlier MediaPeer made the user, press **Use this user**. |
| The code doesn't work, or **That invite was used already or has expired** | An invite works once and lasts 24 hours. Ask for a new one. |
| **You are already in Alex's group. Leave it first to join another group.** | A MediaPeer is in one group at a time. Leave the one you're in on **Sharing** first. |
| **MediaPeer joined the group's network but could not reach Alex's MediaPeer there** | Alex's MediaPeer is off, or offline. Check that it is started, then press **Join the group** again with the same invite, within a day. |
| **This Tailscale account already has your own devices**, or **already has its own access rules** (when starting a group) | Make a new Tailscale account for the group, as in step 4, and use a token from it. MediaPeer changes nothing in the account that has rules. |
| **Your MediaPeer is not in the group's network now** on **Sharing** | Someone removed you, or the group's network was lost. Ask a group admin for a new invite and paste it under **Join a group**. A group admin sees **Set up a new network for the group** there instead. |
| **Your friend hasn't shared their MediaPeer with you yet**, or **Sam hasn't shared their MediaPeer with you yet** | Outside a group only ([connecting by a code](docs/reference.md#connecting-by-a-code-outside-a-group)): your friend shares their `mediapeer-<name>` machine and texts you the invite link. Open it and press **Accept**. Then press **Try again**, **Check again** or **Check now**. |
| **mediapeer-sam is offline in Tailscale**, or **is signed out of Tailscale** | Your friend's server or MediaPeer is off, or its Tailscale signed out. Your friend starts it, or signs in again on their page and does step 6. Then press **Check again**. |
| **mediapeer-sam does not answer in Tailscale yet** | Tailscale knows the machine but can't get through to it yet. If it is on, press **Check again** in a minute. |
| **MediaPeer on mediapeer-sam does not answer** | Your friend checks that MediaPeer is started. If your friend ever changed Tailscale's access rules, they add the rule from [connecting by a code](docs/reference.md#connecting-by-a-code-outside-a-group). Then press **Check again**. |
| **Sam's MediaPeer did not answer** | Check that both MediaPeers are started, and, outside a group, that both of you accepted each other's share and are signed in to Tailscale on the page. If either of you ever changed Tailscale's access rules, that person adds the rule from [connecting by a code](docs/reference.md#connecting-by-a-code-outside-a-group). Then press **Check again**. |
| **Link to Sam** says **Offline** or **Not reached** on Home or Sharing | Home checks the link by itself and says under it why Sam can't be reached, as in the rows above. Press **Check now** to check again; once it says **Online**, MediaPeer syncs. |
| A friend's titles show up but won't play | Your media server reaches MediaPeer at `http://<the address you opened the page at>:8788`. If you opened the page by another address, or changed port 8788, set **Play address** under **Show more settings** in the Docker form, such as `http://192.168.1.10:8788`. |
| MediaPeer signed out of Tailscale | Sign in again on the page, then do step 6. |
| **Sam's MediaPeer no longer knows yours** | Sam removed you, or reinstalled MediaPeer. On **Sharing**, press **Remove…** beside Sam, then ask a member for a new invite. |
| You forgot the page's username or password | On the login screen, click **Forgot your username or password?**, then **Put a code in the log**. In Unraid's Docker tab, click MediaPeer's icon, then **Logs**: the newest **Reset code** line has the code and your username. Type the code and a new password. Or, in Unraid's terminal, run `docker exec MediaPeer node src/cli.ts reset-login` to start the login over. |

### Known rough edges

- **Your own Tailscale access rules** matter only outside a group: a group's network has its own rules, which MediaPeer sets. See [connecting by a code](docs/reference.md#connecting-by-a-code-outside-a-group).
- **Tested most on Unraid.** The maintainers run MediaPeer on Unraid, and the page's help gives Unraid's steps first. On another Docker host, see [Other Docker hosts](#other-docker-hosts-synology-truenas-any-linux).
- **64-bit Intel or AMD only.** The image does not run on ARM machines, such as a Raspberry Pi or an ARM-based NAS.

If something still doesn't work, press **Send feedback** at the bottom of any page. It opens a bug report form here on GitHub with the details already filled in. You need a GitHub account to send it.

## Uninstall

### What goes, and what stays

| | After **Take titles out** and removing the container | To remove it too |
|---|---|---|
| Your friends' titles in your libraries, and MediaPeer's two title folders there | Gone | |
| Your own files | Stay, untouched | |
| Saved copies, in `mediapeer/saved`, and its two folders in your libraries | Stay | Step 6 |
| Copies handed to Radarr or Sonarr | Stay: they are your files now, in your own folders | Delete them in Radarr or Sonarr like any other |
| Titles MediaPeer added to Radarr or Sonarr, or marked as wanted | Stay | Remove or unmonitor them in Radarr or Sonarr |
| Hearts and watch progress carried onto your own files | Stay: they are your users' own | |
| The hidden `mediapeer` user and the `MediaPeer` API key | Stay | Step 5 |
| MediaPeer's settings, in `/mnt/user/appdata/mediapeer` | Stay | Step 3 |
| The `mediapeer` folder in your media share | Stays | Step 6 |
| Your machine in Tailscale | Stays | Step 4 |

### Steps

1. If you are in a group, on **Sharing** press **Leave the group…** first, so the others see you left and your machine leaves the group's network. Then on **Settings**, under **Where titles show**, press **Take titles out…**, then **Take them out**. Your friends' titles leave your libraries. Your own files and your saved copies stay.
2. On the **Docker** tab, click the MediaPeer icon. Choose **Stop**, then **Remove**, and tick the box that removes the image too.
3. In Unraid's terminal, delete MediaPeer's settings and its template:
	```
	rm -rf /mnt/user/appdata/mediapeer /boot/config/plugins/dockerMan/templates-user/my-MediaPeer.xml
	```
4. Outside a group, in [Machines in Tailscale](https://console.tailscale.com/admin/machines), choose **⋯**, then **Remove** on your `mediapeer-<your name>` machine. That also ends the shares with your friends.
5. In Emby or Jellyfin, delete the hidden `mediapeer` user under **Users**, and the API key named **MediaPeer** under **API Keys**. If you plan to install MediaPeer again, you can keep the user, and setup will ask to use it again.
6. Delete the `mediapeer/titles` folder in your media share, such as `/mnt/user/media/mediapeer/titles`. It is empty after step 1. To keep your saved copies, leave `mediapeer/saved` as it is. To delete them, first remove its two folders from your Movies and TV libraries in Emby or Jellyfin, then delete the whole `mediapeer` folder.

Outside a group, your friends' MediaPeers show you as offline until each of them presses **Remove…** beside you on **Sharing**.

## Will this touch my media server?

### What MediaPeer changes on your side

- **Files.** MediaPeer never deletes, renames, moves or overwrites a file of yours. It writes only inside its own `mediapeer` folder in your media share. There it deletes only files it wrote, plus the artwork, `.nfo` and thumbnail files your media server saves beside them, and the `.DS_Store`, `Thumbs.db` and `desktop.ini` files a computer leaves.
- **Emby or Jellyfin.** It adds a hidden, non-admin user named `mediapeer` and an API key named `MediaPeer`. If you already have a user named `mediapeer` and choose **Use this user**, it resets that user's password and access (never an administrator's). It adds four folders to the libraries you pick (two for your friends' titles, two for saved copies) and scans your libraries; on Jellyfin it also starts the **Refresh People** task. It copies hearts and watch progress onto your own copy of a title when a friend's copy leaves, so nobody loses their place. It never removes a heart or lowers progress on your own files. It changes no other server setting and deletes nothing.
- **Radarr and Sonarr (only if you set them up).** It may add a title, mark a title or episode as wanted, and start a search. It asks them to move your saved copies into your own movie and TV folders, named your way. It never asks them to delete or replace a file: a title that already has a file there keeps it, and the saved copy stays in MediaPeer's folder.
- **Tailscale (only when you start a group).** It sets the access rules of the group's own Tailscale account. It refuses an account that already has your own devices.
- **Leaving the group** takes the other members' titles out of your libraries and leaves your saved copies and your own files as they are.

### Is my server safe?

- Your friends never sign in to your Emby or Jellyfin. Their MediaPeers ask yours, and yours shows only the libraries you ticked. Every friend sees the same ones.
- The hidden `mediapeer` user isn't an administrator and can't delete anything.
- Through Tailscale, a friend reaches only MediaPeer's player port on your server. They can't reach MediaPeer's page, your other machines, or the rest of your network.
- The page has its own login. MediaPeer never stores your Emby or Jellyfin password.

[SECURITY.md](SECURITY.md) explains how to report a security problem privately.

## How MediaPeer is made

MediaPeer's code is written by an AI, Anthropic's Claude. A person directs it, decides what MediaPeer does, and tries every release on his own server first.

Every release has to pass about 575 automatic tests before it goes out, including two that guard what matters most to you:

- One installs MediaPeer on a throwaway server, joins a friend, saves copies, leaves and uninstalls. It fails if any of your own files, library folders, hearts or watch progress changed.
- One fails if any button on MediaPeer's page keeps you waiting more than 5 seconds, or if a wait doesn't show progress.

Changes that touch your files or your server also get a separate review by another AI session that tries to break them. The code is open (AGPL-3.0), so anyone can read it or have it reviewed.

## More

- [Reference](docs/reference.md): commands, settings, and exactly what MediaPeer does to your server and disk.
- [CONTRIBUTING.md](CONTRIBUTING.md): run the tests and change the code.
- [Changelog](CHANGELOG.md): what changed in each version.

## License

MediaPeer is free software under the [GNU Affero General Public License, version 3](LICENSE) (`AGPL-3.0-only`).

The image also carries Tailscale, Node.js, and other software under their own licenses. [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) lists them, with Tailscale's license.
