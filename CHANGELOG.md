# Changelog

This file lists the changes in each version of MediaPeer. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and version numbers follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Each version has a Git tag, such as `v0.5.0-beta.4`, and an image tag without the `v`, such as `ghcr.io/scottie8392/mediapeer:0.5.0-beta.4`. The `beta` image is the newest version, and the `latest` image is the newest one that has passed a test on real servers (README, "Update channels"). From 0.6.0, version numbers have no `-beta.N`. This repository starts at 0.5.0-beta.3, so earlier versions have no tag here.

## [Unreleased]

## [0.6.0] - 2026-12-21

### Added

- **Save 4K copies to my box** in Settings, off unless you turn it on. 4K always streams. With it off, MediaPeer never saves a 4K file: it saves a friend's 1080p copy instead. When you watch a title only a friend has in 4K, MediaPeer asks your own Radarr or Sonarr for it in 1080p, and Kept safe says **1080p on the way**. Without Radarr or Sonarr, Kept safe says **Streams only (4K)**. If your Radarr or Sonarr already has the title on a profile that gets 4K, MediaPeer asks for nothing and Kept safe says to change it to a 1080p profile there.
- Sharing shows, for you and each friend, whether Radarr and Sonarr keep upgrading: **Upgrading: on**, or what is off ("Upgrades are off in Radarr's HD-1080p", "Radarr's RSS sync is off", "Radarr monitors only 610 of 1,240 movies"). A copy tagged **Lower quality** is replaced only when its owner's apps upgrade it. MediaPeer reads these settings once a day and changes none of them.
- **Better copy now** on Home: when a friend's Radarr or Sonarr replaces a lower-quality copy of a title you hearted, are watching or saved, Home says so for 14 days, with whose copy it is. A saved title says your copy is the earlier one.

### Changed

- Version numbers are plain from this one on: 0.6.0, then 0.6.1 and so on, with no `-beta.N`. The 0 means MediaPeer is before 1.0. New versions come out on the `beta` channel; `latest`, the install's default, moves to one only after it has passed a test on real servers.
- A long list on any tab shows its first 50 titles, a search box, and **Show 50 more**: Kept safe, a long season, Recently removed and the Library. A tab no longer draws thousands of rows at once.
- Every copy you share is shared. MediaPeer no longer hides reduced-quality copies (a low-quality group, a raw disc copy, 3D, an x265 re-encode in HD) from your friends: they see them tagged **Lower quality, upgrade on the way**, whatever the title's age. **Share anyway**, the **Hidden from your friends** list, the 2016 split and friends' line of titles not shared are gone. The Quality tab says what your friends see instead. Your choices from **Share anyway** are kept for a downgrade, unused.

### Fixed

- MediaPeer scanned the quality of every library your server has, ticked on Sharing or not: an unshared YouTube library of 19,000 videos took the scans meant for your shared titles. It now scans only the libraries ticked on Sharing.
- A title you watched from a friend's stream while MediaPeer saved it showed "no longer available" at the end, resumed where the copy landed, and stayed "Until watched". MediaPeer now changes nothing about a title while anyone is playing it: the copy waits, whole, and takes its place once the player stops, with what the player recorded, so the title shows watched.

## [0.5.0-beta.18] - 2026-12-21

### Added

- An invite's message starts with a link to a page that walks your friend through joining: it asks whether they have MediaPeer yet, then shows the steps to update or install it and join, each with a tick box and what they should see, and the code with **Copy code**. The inviter's name, the expiry and the code stay in the link after `#`, which a browser never sends to the page's host. The page is `docs/join.html`, served by GitHub Pages from `main`'s `/docs` folder. The whole message, or the link alone, still pastes into MediaPeer.

### Changed

- An expired invite is told as soon as it is pasted ("This invite has expired. Ask Alex for a new one."), not when you press **Join the group**. An invite on Home that ran out says so, with no Join button. Invites now carry their expiry; invites from earlier versions still work.
- An invite left on screen past its expiry offers **Make a new invite** in place of the message.
- Two update channels: a new version goes to `beta` the day it comes out, and becomes `latest`, the install's default, only after it has passed a test on real servers (README, "Update channels").

## [0.5.0-beta.17] - 2026-12-20

### Added

- After **Walk through setup again**, **Show me around** takes you on a short tour of the real tabs: it opens each tab, lights up the card a thing lives on (your group, where your friends' titles go, what MediaPeer keeps safe, room for copies), and says what it is, with **Back**, **Next** and **Skip the tour**. It changes no setting. Settings' **Setup** card has **Show me around**, or **Resume the tour** if you skipped it part way.
- An invite to a group comes with a ready-to-text message that ends with the code: **Copy message** copies it, **Copy code only** the code. The friend can paste the whole message.
- The group step of Walk through setup again says whom MediaPeer invited by itself when you started the group, and has an invite code for someone new right there: **Make an invite code**.

### Changed

- Walk through setup again keeps only the steps where you choose something. Where your friends' titles go and what MediaPeer keeps safe moved into the tour, on the tabs where you change them. In a group, the group step's heading says **You're in Alex's group**, and the step says how to leave (on Sharing).
- After you start a group, a friend you were connected with by code who hasn't joined yet shows as **invited to your group** ("MediaPeer sent Alex an invite when you started the group. They'll see it on their MediaPeer's Home."), with when the invite expires and **Invited, hasn't joined yet**, never as offline or online, and Home no longer offers Check now or Sync now for them. If their invite expired, or their MediaPeer was off and never got it, the row says so and offers **Make an invite for Alex**. When they join with a texted invite instead of the one on their Home, they stay the same friend, with nothing doubled.
- Start a group: step 1's address to copy is the whole Gmail address, such as `alex.mediapeer.group@gmail.com`, and the box takes the address Google gave you. Step 2 says to skip Tailscale's **Add your first device**. Step 3 names **Generate API access token…**, gives the **Description** (`MediaPeer`, with Copy) and **Expiration** (`1` day), and says MediaPeer uses the token once to make the group's own key, which doesn't expire, so there is nothing to renew.

### Fixed

- Walk through setup again's Quality check showed its own **Continue** next to **Back** and **Next** after Fix it. Next is now the one way on.

## [0.5.0-beta.16] - 2026-12-20

### Added

- A **Quality** tab. The Quality check, the titles MediaPeer hides from your friends (with Share anyway) and Undo are all there. Home shows one short line, "Quality check needed before you join a group", only while the check is needed. When you try to join or start a group first, MediaPeer sends you to the Quality tab.
- **Walk through setup again**, in Settings (or open the page at `#setup`). MediaPeer shows every setup step in order, including Join or Start a group and the Quality check. A step you finished has a green check and shows what you chose. MediaPeer changes nothing unless you press a step's own button, so you can walk it any time. Start a group there is the real one. Leaving it takes you back to Home.
- While MediaPeer is in beta, the first screen of Walk through setup again has a Testing box to start fresh: **Clear the saved group login** (the Gmail address and password typed on Start a group, before the group exists) and **Undo the Quality fix**. Each asks once and touches nothing else: not your friends, your group, your saved copies or Tailscale.

### Changed

- The Quality check uses plain words. It says how many of your movies and episodes are reduced-quality copies, then what Fix it does: it tells Radarr and Sonarr to choose higher-quality copies first, and reduced-quality ones only when nothing better exists, and asks them to search for better copies of the ones you have now. The profile-by-profile score changes, and your own choices for raw disc copies (kept as you set them, with Block), are under **See exact changes**.
- Fix it now changes only the scores of TRaSH's formats in your profiles, and only scores that were not set or that you chose Block for. It never changes upgrades, the lowest allowed score, the cutoff or anything else. Raw disc copies are blocked only if you choose Block.
- The Quality check says exactly what Fix it will do for your own settings. Step 2 now reads "Asks Radarr and Sonarr to search for better copies of those 81 movies and 884 episodes", with your own numbers, and the screen says that when Radarr and Sonarr find one they replace the old file, as they always do; MediaPeer itself deletes nothing. A profile that would refuse re-encodes entirely, custom formats being added, upgrades that are off, and a profile that accepts anything each get one plain line, only when they apply. See exact changes lists every score it changes.
- Pressing Fix it again with nothing to change no longer starts another search.
- Undo now puts back only the scores MediaPeer set, and only where they are still as MediaPeer left them. Anything you changed in Radarr or Sonarr since stays yours. This applies to Undo, Undo everything, Leave group, Take MediaPeer out and the testing box's Undo the Quality fix. If an earlier version's Fix it also turned upgrades on or raised a score limit, Undo puts that back too.
- MediaPeer won't undo or delete anything on a different Radarr or Sonarr than the one it changed, and says so. If Radarr or Sonarr is no longer connected, Undo tells you to connect it again instead of failing silently. If you deleted a profile in Radarr since, Undo tells you once and moves on.
- If Radarr or Sonarr stops answering part-way through Fix it, the other one is still done, and the message says what changed and what didn't. Leave group and Take MediaPeer out now tell you when they couldn't undo the Quality changes.
- Fix it, Undo and Undo everything run one at a time in the order you press them, and each profile is read again just before it changes, so an edit you make in Radarr meanwhile stays.
- Fix it changes exactly what the Quality check showed, and nothing else. If Radarr or Sonarr changed since the page showed it, Fix it changes nothing, checks again and asks you to look once more. An app that didn't answer the check, or had nothing to change, is never touched.
- An app that doesn't answer the check is shown as not checked ("MediaPeer couldn't check Sonarr: Sonarr didn't answer."), never as done. A refused key reads "Radarr refused MediaPeer's key (401)". The Done screen names only the apps where every change worked, and says each failure plainly.
- If Fix it stops part-way, the message counts the formats it added and the profiles it changed out of those that needed it. Undo everything stays until every format MediaPeer added is gone.
- Undo after updating from 0.5.0-beta.14 or beta.15 now puts back everything those versions changed, including raw disc copies set to -10000 at Fix it, and removes the formats they added. A value you changed since stays yours.
- If Radarr or Sonarr moved to a new address, **This is the same Radarr at a new address** lets Undo work there, after MediaPeer finds every profile and custom format just as it last saw them at the old address. If anything doesn't match, it says what and changes nothing.
- If the search for better copies fails, can't be followed, or doesn't start, the Quality tab says so and offers **Search again**. MediaPeer no longer counts a search as finished just because Radarr didn't answer once.
- "Some scores MediaPeer set were changed since" (Notifiarr or Recyclarr, if they manage these formats) no longer shows when you chose Block yourself.
- A profile whose lowest allowed score is -1 now gets a re-encode score of -1, so its gap closes. Before, it stayed open and joining stayed blocked.
- The count of reduced-quality copies uses the same rule as the quality bar, so x265 copies with HDR or Dolby Vision are no longer counted. The screen names movies or shows only for what it counted, and says Radarr or Sonarr replaces old files only where upgrades are on.
- Home says MediaPeer is changing your Radarr or Sonarr settings only while Fix it or Undo runs, and names only the apps it is changing. A check says "checking". Members already in a group are told they stay in.
- Keep, Block, and Start or Join a group answer at once instead of waiting for Radarr and Sonarr.
- "Waiting for a better copy" shows only where a search can bring one. Copies from poor-quality release names have their own words.
- Fix it and Undo are stricter about what they touch. A profile change may only change the scores of TRaSH's formats MediaPeer manages, and a new format must be exactly TRaSH's. If Radarr or Sonarr took a change but its answer was lost, MediaPeer reads it again and counts and records what was made, so Undo can take it back.
- Undo after updating from beta 14 or 15 takes back only what those versions wrote by their own rules: a score you had set yourself before (such as LQ at -500) is never undone, and a profile with nothing of theirs left shows no Undo row.
- MediaPeer's changes never follow Radarr or Sonarr to a new address on their own. **This is the same Radarr at a new address** now checks every profile and every custom format, including what each format matches, so two fresh installs set up differently are never taken as the same one. Fix it leaves an app alone while MediaPeer can't tell whether it is the one it changed before.
- The count of reduced-quality copies no longer counts anime that the quality bar shares, and is counted again when your settings change while it runs. See exact changes says when a profile also holds anime.
- A recent x265 title that Radarr or Sonarr doesn't monitor stays held back, with "Radarr isn't monitoring it, so it won't look for a better copy." Their search never looks for it. The Lower quality line names only the apps whose search finished.
- The Done screen after Fix it shows only that press's result, and an app that only got TRaSH formats reads "Added 4 TRaSH formats to Sonarr" instead of claiming it now chooses better copies. Sharing no longer says no copies were found before your titles were checked.
- A Quality press made while another runs no longer hides the first one's progress or failure. Leaving the group and taking MediaPeer out show "MediaPeer is changing your Radarr settings now" on Home while they undo the Quality fix.
- Fix it now asks Radarr and Sonarr to search for better copies of exactly the reduced-quality movies and episodes it counted that they monitor, instead of their "search all cutoff unmet". That search picks titles by quality alone, so it never looked for most x265 copies whose quality already met your cutoff (on one real Sonarr, 789 of 875). An app with nothing to search is not asked, and is not named in step 2. If you press Fix it before the count is done, Fix it waits for the count first and shows its progress.
- A title held back while it waits for a better copy is shared as Lower quality only after a search that named it has finished. A search started by an earlier version named no titles: the Quality tab says so and offers **Search again**, which searches the reduced-quality copies in the profiles MediaPeer changed.
- An SD x265 copy, such as a DVD rip re-encoded in x265, now passes the quality bar and is no longer counted. Only x265 at 720p or 1080p is held back.
- See exact changes says when a profile that refuses anything scored below zero also holds anime: x265 anime copies will be refused there.
- If Radarr's answer to a profile change is lost and MediaPeer can't read the profile again, Fix it says "MediaPeer can't tell whether Radarr took the change" instead of saying it changed nothing. Undo can still take the change back, and the next check finds out what Radarr took.
- Kept safe: an episode of a show being watched that was already played says **Watched · streams from Alex**, and its season counts it as watched. MediaPeer never copies a played episode of a show being watched, and the row now says why.

## [0.5.0-beta.15] - 2026-12-20

### Changed

- The Quality check counts your files in the background as soon as MediaPeer starts or Radarr or Sonarr is connected, so its numbers are ready when you open it. Fix it no longer counts them again: it updates the profiles and starts the search in seconds.

## [0.5.0-beta.14] - 2026-12-19

### Added

- A quality bar from the TRaSH Guides: a copy from a low-quality group, a raw disc copy or a 3D copy is not shown to your friends and is never saved. An x265 re-encode of a title released in 2016 or later waits for a better copy; an older one, or one your Radarr or Sonarr found nothing better for, is shared with a Lower quality tag. Old and SD copies still count. Under Quality check you see which of your titles won't be shared and why, and can press Share anyway on any of them. Your friends see a quiet count of what you held back, so no title goes missing without a reason.
- Quality check: if you use Radarr or Sonarr, one Fix it press, needed before you join or start a group, sets up every profile so low-quality copies stop coming in and x265 re-encodes are taken only when nothing better exists, then has Radarr and Sonarr search once for better copies. It first says in plain words what it found and how many of your files are below the group's quality. Members already in a group see it on Home. Scores you set on purpose stay. Undo any profile, or Remove everything MediaPeer added. Works with Recyclarr and Notifiarr.
- Best copy wins: when several of you have a title, everyone plays and saves the best copy (a straight download or disc over a re-encode, then the higher resolution, then the higher bit rate).

## [0.5.0-beta.13] - 2026-12-19

### Changed

- **Start a new group** asks for each thing where you make it, and a green check means MediaPeer confirmed it. Step 1 gives Google's First name (`MediaPeer`) and Last name (`Group`) apart from the Gmail address to make, each with Copy, and holds the boxes for the group's Gmail address and password. Step 3 holds the access token box and checks the token with Tailscale as soon as it is pasted: that it works, that the account has no devices of its own, and, when Tailscale shows it, that the account is the group's Gmail address. **Start the group** turns on only when every step is checked. Before, a step was ticked when you came back to the page, and the boxes were at the bottom.

### Fixed

- A test that started MediaPeer on a port another test could take in between now waits for MediaPeer's own start-up lines and tries new ports.

## [0.5.0-beta.12] - 2026-12-19

### Changed

- One update channel while MediaPeer is in beta: `latest`, what the install gives you, is always the newest version, the same image as `beta`. Nobody needs to switch to `beta` to test. A stable channel comes with 1.0. README, "Update channels".
- The Unraid template describes groups: join with a friend's invite code, or start a group. Joining needs no Tailscale account. It names the license and the README and is marked beta, ready for Unraid's Community Apps, with `ca_profile.xml` at the root.

## [0.5.0-beta.11] - 2026-12-19

### Added

- README, "How MediaPeer is made": MediaPeer's code is written by an AI (Claude), directed and tried by a person, and every release passes the tests that guard your server and your time.

## [0.5.0-beta.10] - 2026-12-19

### Fixed

- Friends already connected by a code can start a group from the page: **Sharing** has a **Group** card with **Start a group** and **I have an invite**. In 0.5.0-beta.9 the card showed only before the first friend.

## [0.5.0-beta.9] - 2026-12-19

### Added

- Groups. Friends share as a group instead of in pairs: one person starts it, everyone else pastes an invite and presses **Join the group**, and reaches every member. Joiners sign in to nothing. The group has its own Tailscale network and its own login, so it keeps working when anyone leaves. Any member can invite or remove a member, and everyone sees who did. One to three group admins keep the group's login on their own server. Friends connected by a code move into a group with nothing in their libraries changing. README, "Join your friends" and "More friends".

### Changed

- No press on the page leaves you waiting. **Join the group** shows the group at once, its members coming online one by one while MediaPeer reaches them; **Start the group** shows it once the token is checked, while MediaPeer invites your friends (all at once) and moves into the group's network; **Connect** with a friend's code shows each try at reaching them. Every wait names what MediaPeer is doing and counts its seconds, and a button still at work counts them too. A join or a connection that fails says why and what to do, under the invite or the code.
- Joining a group reaches the inviter sooner: each try lasts 3 seconds at first, half a second apart, so a first connection lost while Tailscale sets up the way is tried again at once instead of waiting on its own retries.
- Sync now pressed while another sync runs shows that sync's steps instead of "Waiting", and passing the group's news on counts the members told.
- Two update channels. `latest`, the Unraid template's default, is now the stable channel: a new version reaches it once it has run on the maintainers' own servers, not on the day it is released. The new `beta` image gets each version on the day it comes out. Each version keeps its own tag, such as `0.5.0-beta.8`, to stay on it or to go back to it. README, "Update channels", says how to switch.

- A sync reads every friend's library at once, each with its own answer: one friend offline never holds up the others.
- A title several friends have is one pointer. It plays, shows its poster and is copied from the next friend that has it when one is offline or deleted it, and keeps its place in your library, with hearts and watch position, while any friend has it.
- A play no longer waits up to a minute for a friend that went offline since the last sync: when the first friend has not answered within 5 seconds, the next one is asked too, and the first to answer plays.
- A snapshot being written when MediaPeer stopped is no longer lost: it is written as MediaPeer stops.
- Connect with several friends: each code works once for 24 hours, and making one no longer cancels the last. Connecting again from a friend's MediaPeer updates that friend, titles kept. Your own code is refused. `GET /api/friends`, `GET /api/friends/<id>/removal` and `POST /api/friends/remove` (a job) list, count and remove friends; the CLI has `friends` and `remove-friend --friend ID`. A friend who removed you is named as such in the sync's errors.
- **Sharing** has a **Friends** card: each friend with the titles only they give, their link with **Check now**, and **Remove…**, which first says what leaves your server, what stays (titles another friend also has, your saved copies, your own files) and what Home will ask about, then removes them with its progress. **Connect another friend** makes or types in a code, with the Tailscale shares for the new friend; their titles join at the next sync, with no duplicates. With several friends, **What your friends can see** is one list for all of them.
- **Library** with several friends is "Your friends' library": one grid of every friend's titles, each once, a **From** filter (**All**, **Alex**, **Riley**), and the friends that have each title on its tile ("From Alex and Riley"). Saving a show's episodes says which friends the copies come from.
- After the last friend is removed, connecting again says the new friend's titles go into the libraries you picked before, at the next sync, instead of promising nothing is added until you say so.
- The page with several friends: Home's Health has a **Link to** row with **Check now** for each friend, and the friend pill says how many are online, such as "1 of 2 friends online". Home, the library, Kept safe, Settings and Tailscale's steps speak of "your friends", and **Get it back?** says none of them has the title any more. With one friend the page reads as before. `GET /api/view` no longer has `friend`: read `friends` and `invite`.
- `GET /api/library` lists every friend's titles, each with the friends it comes from (`from`), and `GET /api/friends` counts the titles only each friend gives as movies, shows and episodes. A copy kept because no friend has its title any more says "your friends no longer have it" with several friends. Send feedback's details give each friend's server and how many friends the last sync reached, still with no names.
- Keep safe counts every friend: a copy goes back to streaming when any friend has the title now, and is kept for good, or "Get it back?" asked, only when no friend has it. **Stream instead** and the quick check ask each friend in turn.
- MediaPeer reads the size of each movie and episode file on your server: from Emby with the rest of each title, from Jellyfin up to 2,000 titles a sync until all are known. A friend's MediaPeer that runs this version sends them, so their movies show their size on **Save** and can be sorted by **Smallest file**.
- MediaPeer keeps a list of friends instead of one friend. The first start of this version makes your friend the first in the list, with nothing else changed: the same connection, titles, copies and questions, and no pointer written again. Going back to 0.5.0-beta.8 keeps you connected with your first friend; beta 8 reads their library again at its first sync.
- The README, the Unraid template and the reference describe MediaPeer as a Docker app for a group of friends, with an Unraid template included, instead of an Unraid app for two friends.
- When your media server can't see MediaPeer's folder, or MediaPeer has no media share, the page's help also says where that is in `docker-compose.yml`, after Unraid's steps.

### Added

- **Kept safe** says what every episode of a kept show is. Each season's chip says it in words, such as **Season 1 · 14 episodes · 13 saved · 1 watched**, instead of **Season 1 · 13/14**, which read as something wrong when the missing one had simply been watched and gone back to streaming. **See episodes** lists every episode by season, the ones not kept as **Watched, streams from Sam**, **Streams from Sam**, **In your library** or **Missing**. `GET /api/view` has them as `otherEpisodes`, in place of `keptSeasons`.
- **Recently removed** on **Kept safe**: the copies that went back to streaming in the last 30 days, each with why (watched, 30 days without playing, Stream instead, or un-hearted), a show's episodes folded into one row or on the show's own card. `GET /api/view` has them as `removed`. Going back to 0.5.0-beta.8 is unaffected: it does not read the new table.
- **Fill with Sonarr** on **Kept safe**: an episode that no server has, between two that someone has, can be asked of Sonarr from its row, the same way as a yes to **Get it back?**. The row then says Sonarr is looking, or why it could not, with **Try again**; without Sonarr, it says to set Sonarr up. **Settings**, **Fill gaps with Sonarr** (off to start) has each full sync ask by itself for up to 20 such episodes of the shows someone hearts or is watching. `POST /api/fill` asks for one; the setting is `save.fillGaps`.
- Progress bars for copies. On **Kept safe**, each copy under way shows how much has arrived, its speed and the time left; a show's card adds up its episodes being copied, and Home's **Saved for you** adds up every copy. The bars move every 3 seconds, and are still there after a reload. `GET /api/view` has each copy's `bytesPerSec` and the totals as `copyRun`.
- `docker-compose.yml`, to run MediaPeer on a Docker host other than Unraid, with the Unraid template's settings and comments on what to change. README, "Other Docker hosts (Synology, TrueNAS, any Linux)", says how to install with it, how to find `PUID` and `PGID`, and what to do where the guide names Unraid's screens. Before each image is published, it is started from this file.
- README: "Update channels", how to go back to the version before, and "Known rough edges" under Troubleshooting.
- **Settings**, **Drive space**: **Held twice** says how many titles your group holds two or more copies of, the space the extra copies take, and about how much of yours keeping one copy of each would free, with **Show the biggest** listing up to 20 and who holds each. It only counts and deletes nothing. `GET /api/duplicates` answers the same.

### Fixed

- A title started just as its copy went back to streaming is saved again at the next quick check. Before, when the play began before MediaPeer had moved the copy's hearts and watch positions onto the pointer, the watching copy waited for the next full sync, 15 minutes by default.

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

[Unreleased]: https://github.com/scottie8392/mediapeer-app/compare/v0.6.0...HEAD
[0.6.0]: https://github.com/scottie8392/mediapeer-app/compare/v0.5.0-beta.18...v0.6.0
[0.5.0-beta.18]: https://github.com/scottie8392/mediapeer-app/compare/v0.5.0-beta.17...v0.5.0-beta.18
[0.5.0-beta.17]: https://github.com/scottie8392/mediapeer-app/compare/v0.5.0-beta.16...v0.5.0-beta.17
[0.5.0-beta.16]: https://github.com/scottie8392/mediapeer-app/compare/v0.5.0-beta.15...v0.5.0-beta.16
[0.5.0-beta.15]: https://github.com/scottie8392/mediapeer-app/compare/v0.5.0-beta.14...v0.5.0-beta.15
[0.5.0-beta.14]: https://github.com/scottie8392/mediapeer-app/compare/v0.5.0-beta.13...v0.5.0-beta.14
[0.5.0-beta.13]: https://github.com/scottie8392/mediapeer-app/compare/v0.5.0-beta.12...v0.5.0-beta.13
[0.5.0-beta.12]: https://github.com/scottie8392/mediapeer-app/compare/v0.5.0-beta.11...v0.5.0-beta.12
[0.5.0-beta.11]: https://github.com/scottie8392/mediapeer-app/compare/v0.5.0-beta.10...v0.5.0-beta.11
[0.5.0-beta.10]: https://github.com/scottie8392/mediapeer-app/compare/v0.5.0-beta.9...v0.5.0-beta.10
[0.5.0-beta.9]: https://github.com/scottie8392/mediapeer-app/compare/v0.5.0-beta.8...v0.5.0-beta.9
[0.5.0-beta.8]: https://github.com/scottie8392/mediapeer-app/compare/v0.5.0-beta.7...v0.5.0-beta.8
[0.5.0-beta.7]: https://github.com/scottie8392/mediapeer-app/compare/v0.5.0-beta.6...v0.5.0-beta.7
[0.5.0-beta.6]: https://github.com/scottie8392/mediapeer-app/compare/v0.5.0-beta.5...v0.5.0-beta.6
[0.5.0-beta.5]: https://github.com/scottie8392/mediapeer-app/compare/v0.5.0-beta.4...v0.5.0-beta.5
[0.5.0-beta.4]: https://github.com/scottie8392/mediapeer-app/compare/v0.5.0-beta.3...v0.5.0-beta.4
[0.5.0-beta.3]: https://github.com/scottie8392/mediapeer-app/tree/v0.5.0-beta.3
