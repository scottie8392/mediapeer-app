# MediaPeer

[Install](#install) · [Troubleshooting](#troubleshooting) · [Uninstall](#uninstall) · [Changelog](CHANGELOG.md) · [Report a bug](https://github.com/scottie8392/mediapeer-app/issues/new/choose) · [Reference](docs/reference.md) · [License](LICENSE)

MediaPeer lets two friends watch each other's Emby or Jellyfin movies and TV from their own library. Your friend's titles show up mixed in with yours, on every TV and phone. You see only the ones you don't already have, so nothing is duplicated. They stream from your friend's server when you press play, and nothing is copied to your disk.

If someone on your server hearts one of your friend's titles or is partway through it, MediaPeer can also keep a copy on your disk. Then you still have it if your friend deletes it.

The two servers reach each other over [Tailscale](https://tailscale.com), so neither of you opens a port to the internet. MediaPeer brings its own Tailscale, and your server needs nothing else.

This is a beta for Unraid.

## What you need

- An Unraid server with Docker turned on.
- Emby or Jellyfin running on it in Docker, with a Movies library and a TV library, and the admin name and password you use to sign in to it.
- A Tailscale account. A free one works. If you don't have one, you make it during setup. Each friend uses their own account.
- A friend who does the same on their server. Send them the link to this page.

Each of you needs about 15 minutes. Step 4 is the only one you do together. In this guide, you are Alex and your friend is Sam.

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
| **Your name** | The name your friend sees. | `Alex` |
| **Media share** | The share that holds your movies and TV: the same folder you gave Emby or Jellyfin. | `/mnt/user/media` |

To find your media share, go to the **Docker** tab, click the Emby or Jellyfin icon, and choose **Edit**. Look at its paths. The **Host Path** of the one your movies and TV are in is your media share, for example `/mnt/user/media` (its **Container Path** might be `/data`). Type that Host Path. If Emby or Jellyfin has your movies and TV as two separate paths, such as `/mnt/user/media/movies` and `/mnt/user/media/tv`, type the folder that holds both: `/mnt/user/media`. Setup then shows the one path to add to Emby or Jellyfin.

MediaPeer makes a `mediapeer` folder in your media share, with `titles` inside for one small link file per friend's title and `saved` for saved copies. It finds by itself where Emby or Jellyfin sees that folder.

Leave everything else as it is. Keep **Network Type** on **bridge**. Press **Apply**.

You should see Unraid download the image and then show **MediaPeer** as started on the **Docker** tab.

### 3. Set up on MediaPeer's page

On the **Docker** tab, click the MediaPeer icon and choose **WebUI**. You can also go to `http://<your Unraid address>:8789`, such as `http://192.168.1.10:8789`, from a computer on your home network. Open the page right after you install. Whoever opens it first chooses its login.

| Screen | What to do | What you should see next |
|---|---|---|
| **Choose a login for this page** | Pick a username and a password of at least 10 characters. | **Welcome to MediaPeer** |
| **Welcome to MediaPeer** | Press **Get started**. | **Your media server**, with your Emby or Jellyfin marked **Found** |
| **Your media server** | Type your Emby or Jellyfin admin name and password, and press **Continue**. MediaPeer uses the password once and doesn't keep it. If it didn't find your server, press **Type its address** and enter `http://<your Unraid address>:8096`. | **What your friend can see** |
| **What your friend can see** | Tick the libraries your friend may see, and press **Continue**. | **Sign in with Tailscale** |
| **Your Emby can't see MediaPeer's folder** | You see this only if **Media share** is not the folder Emby or Jellyfin has. The screen lists the folders your libraries use. Follow its steps in the Docker form, press **Apply**, then press **Check again**. | **Sign in with Tailscale** |
| **Use the mediapeer user you already have?** | You see this only if your server already has a user named `mediapeer`, for example from an earlier install. If that user came from MediaPeer, press **Use this user**. Otherwise rename that user in Emby or Jellyfin, then press **Back** and **Continue**. | **Sign in with Tailscale** |
| **Sign in with Tailscale** | Press **Sign in with Tailscale**, then **Open Tailscale sign-in**. Sign in, or make a free account, in the tab that opens, then come back. | The page moves on by itself to **Connect with a friend** |

### 4. Connect with your friend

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

Once you're connected, both pages show **Checking the connection**. Within seconds you should see **"Sam's MediaPeer answered"**. Press **Continue**. Meanwhile MediaPeer reads your friend's library in the background: the next screens say **Reading Sam's library…** until it has counted the movies and shows your friend has that you don't, and **Add** waits for that count. If the check stops at a step, it says why and what to do. See [Troubleshooting](#troubleshooting).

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

Open [Machines in Tailscale](https://console.tailscale.com/admin/machines). On your `mediapeer-<your name>` machine, choose **⋯** and then **Disable key expiry**. If you skip this, Tailscale signs MediaPeer out after 180 days, and your friend can't reach you until you sign in again on the page.

### 7. Change what MediaPeer keeps (optional)

Everything on **Keep Sam's titles safe** is also on the page's **Settings**: **If Sam deletes one** and **Whose count** under **Keep safe**, the limit and Radarr and Sonarr under **Drive space**. A part you set up later waits for you there. If you put off **If Sam deletes one**, nothing is copied until you pick **Copy ahead** or **Ask me after**. Connect Radarr or Sonarr with the **Radarr: not set up** and **Sonarr: not set up** buttons, the same way as in step 5.

## Check that it works

- On MediaPeer's **Home**, under **Health**, **Link to Sam** says **Online**, **Your Emby** (or Jellyfin) says **Linked**, and **MediaPeer's folder** says **Emby sees it**.
- In Emby or Jellyfin, open a movie that only your friend has and press play. It plays like your own.

## Update

On the **Docker** tab, press **Check for Updates**. When MediaPeer shows **update ready**, click it and choose **Apply Update**. Your login, settings, pairing, and Tailscale sign-in are kept in `/mnt/user/appdata/mediapeer`. They stay through updates. The [Changelog](CHANGELOG.md) lists what changed in each version.

## Troubleshooting

| What you see | What to do |
|---|---|
| The page doesn't open | On the **Docker** tab, check that MediaPeer is started. Open the page from a computer on your home network, using your Unraid server's address and port 8789. |
| **MediaPeer did not find a media server**, or found the wrong one | Pick Emby or Jellyfin and type `http://<your Unraid address>:8096`. If it found the wrong one, press **Type its address** first. |
| The admin name or password is refused | Use the name and password you sign in to Emby or Jellyfin with, for an administrator. |
| **Your Emby can't see MediaPeer's folder**, or **MediaPeer's folder** says **Emby can't see it** on Home | **Media share** must be the folder Emby or Jellyfin has, as in step 2. The page lists the folders your libraries use and the steps. Change **Media share** in the Docker form and press **Apply**, then press **Check again**. |
| **MediaPeer needs your media share** | Set **Media share** in the Docker form, as in step 2, and press **Apply**. |
| **Use the mediapeer user you already have?** | See step 3. If an earlier MediaPeer made the user, press **Use this user**. |
| The code doesn't work | A code works once and lasts 24 hours. Make a new one. |
| **Your friend hasn't shared their MediaPeer with you yet**, or **Sam hasn't shared their MediaPeer with you yet** | Your friend does step 4.1: shares their `mediapeer-<name>` machine and texts you the invite link. Open it and press **Accept**. Then press **Try again**, **Check again** or **Check now**. |
| **mediapeer-sam is offline in Tailscale**, or **is signed out of Tailscale** | Your friend's server or MediaPeer is off, or its Tailscale signed out. Your friend starts it, or signs in again on their page and does step 6. Then press **Check again**. |
| **mediapeer-sam does not answer in Tailscale yet** | Tailscale knows the machine but can't get through to it yet. If it is on, press **Check again** in a minute. |
| **MediaPeer on mediapeer-sam does not answer** | Your friend checks that MediaPeer is started. If your friend ever changed Tailscale's access rules, they add the rule from step 4. Then press **Check again**. |
| **Sam's MediaPeer did not answer** | Check that both MediaPeers are started, that both of you accepted each other's share in step 4, and that both of you are signed in to Tailscale on the page. If either of you ever changed Tailscale's access rules, that person adds the rule from step 4. Then press **Check again**. |
| **Link to Sam** says **Offline** or **Not reached** on Home or Sharing | Home checks the link by itself and says under it why Sam can't be reached, as in the rows above. Press **Check now** to check again; once it says **Online**, MediaPeer syncs. |
| Your friend's titles show up but won't play | Your media server reaches MediaPeer at `http://<the address you opened the page at>:8788`. If you opened the page by another address, or changed port 8788, set **Play address** under **Show more settings** in the Docker form, such as `http://192.168.1.10:8788`. |
| MediaPeer signed out of Tailscale | Sign in again on the page, then do step 6. |
| You forgot the page's password | In Unraid's terminal, run `docker exec MediaPeer node src/cli.ts reset-login`. Then open the page and choose a new login. |

If something still doesn't work, press **Send feedback** at the bottom of any page. It opens a bug report form here on GitHub with the details already filled in. You need a GitHub account to send it.

## Uninstall

This removes everything MediaPeer added.

1. On MediaPeer's page, go to **Settings**. Under **Where titles show**, press **Take titles out…**, then **Take them out**. Your friend's titles leave your libraries. Your own files and your saved copies stay.
2. On the **Docker** tab, click the MediaPeer icon. Choose **Stop**, then **Remove**, and tick the box that removes the image too.
3. In Unraid's terminal, delete MediaPeer's settings and its template:
	```
	rm -rf /mnt/user/appdata/mediapeer /boot/config/plugins/dockerMan/templates-user/my-MediaPeer.xml
	```
4. In [Machines in Tailscale](https://console.tailscale.com/admin/machines), choose **⋯**, then **Remove** on your `mediapeer-<your name>` machine. That also ends the share with your friend.
5. In Emby or Jellyfin, delete the hidden `mediapeer` user under **Users**, and the API key named **MediaPeer** under **API Keys**. If you plan to install MediaPeer again, you can keep the user, and setup will ask to use it again.
6. Delete the `mediapeer/titles` folder in your media share, such as `/mnt/user/media/mediapeer/titles`. It is empty after step 1. Your saved copies stay in your libraries. To keep them, leave `mediapeer/saved` as it is. To delete them, first remove that folder from your Movies and TV libraries in Emby or Jellyfin, then delete the whole `mediapeer` folder.

Your friend's MediaPeer shows you as offline until they uninstall theirs too.

## Is my server safe?

- Your friend never signs in to your Emby or Jellyfin. Their MediaPeer asks yours, and yours shows only the libraries you ticked.
- MediaPeer uses one hidden user on your server. It isn't an administrator and can't delete anything.
- Like Radarr and Sonarr, MediaPeer keeps an API key for your server. It uses the key only to add its own folders to your libraries, remove them, and scan those libraries.
- Through Tailscale, your friend reaches only MediaPeer's player port on your server. They can't reach MediaPeer's page, your other machines, or the rest of your network.
- MediaPeer writes only inside its two folders. It deletes only files it wrote there, and the artwork your media server made for them. It never deletes your own files.
- The page has its own login. MediaPeer never stores your Emby or Jellyfin password.

[SECURITY.md](SECURITY.md) explains how to report a security problem privately.

## More

- [Reference](docs/reference.md): commands, settings, and exactly what MediaPeer does to your server and disk.
- [CONTRIBUTING.md](CONTRIBUTING.md): run the tests and change the code.
- [Changelog](CHANGELOG.md): what changed in each version.

## License

MediaPeer is free software under the [GNU Affero General Public License, version 3](LICENSE) (`AGPL-3.0-only`).

The image also carries Tailscale, Node.js, and other software under their own licenses. [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) lists them, with Tailscale's license.
