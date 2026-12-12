#!/usr/bin/env python3
"""Seed a fresh Emby or Jellyfin test server and print one JSON line describing it.

usage: seed.py <emby|jellyfin> <url> <run_dir> <clip.mkv> [arr]

With arr, Movies and Shows each get a second folder, the root folder of the
Radarr or Sonarr that up.sh started, and the JSON gains their logins.
Each step reads the server's state and does only what is missing, so a rerun
against a seeded server just prints the JSON again.
"""
import json
import os
import struct
import secrets
import shutil
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
import zlib

# (title, year, tmdb, imdb, file type)
MOVIES = [
    ("The Matrix", 1999, 603, "tt0133093", "mkv"),
    ("Heat", 1995, 949, "tt0113277", "mkv"),
    ("Ace Ventura Pet Detective", 1994, 3049, "tt0109040", "iso"),
]
FAMILY = [("Frozen", 2013, 109445, "tt2294629", "mkv")]
# (title, year, tvdb, tmdb, imdb, episode files)
SHOWS = [
    ("Monk", 2002, 78490, 1695, "tt0312172", ["S00E01", "S01E01", "S01E02", "S01E03-E04"]),
    ("Breaking Bad", 2008, 81189, 1396, "tt0903747", ["S01E01", "S01E02", "S01E03"]),
]
# title -> (genres, community rating, age rating) in its NFO, and a local poster.png: what the library screen shows
DETAILS = {
    "The Matrix": (["Action", "Science Fiction"], 8.2, "R"),
    "Monk": (["Comedy", "Crime"], 7.9, "TV-PG"),
}
# library name -> (collection type, item type -> count once scanned)
LIBRARIES = {
    "Movies": ("movies", {"Movie": 3}),
    "Shows": ("tvshows", {"Series": 2, "Season": 3, "Episode": 7}),
    "Family": ("movies", {"Movie": 1}),
}
# Arr app -> the library that also scans its root folder
ARR_LIBRARY = {"radarr": "Movies", "sonarr": "Shows"}
CLIENT = 'Client="mediapeer-test", Device="test", DeviceId="mediapeer-test", Version="1"'


def log(*a):
    print(*a, file=sys.stderr)


def write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        f.write(text)


def details(title):
    """NFO lines for the genres and ratings of a title in DETAILS."""
    if title not in DETAILS:
        return ""
    genres, rating, mpaa = DETAILS[title]
    return "".join(f"  <genre>{g}</genre>\n" for g in genres) + f"  <rating>{rating}</rating>\n  <mpaa>{mpaa}</mpaa>\n"


def poster(path):
    """A 20 x 30 PNG the server reads as the title's local poster."""
    width, height = 20, 30
    pixels = b"".join(b"\x00" + bytes((200, 80, 40)) * width for _ in range(height))

    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    with open(path, "wb") as f:
        f.write(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
                + chunk(b"IDAT", zlib.compress(pixels)) + chunk(b"IEND", b""))


def movie_files(root, movies, clip):
    for title, year, tmdb, imdb, ext in movies:
        name = f"{title} ({year})"
        folder = f"{root}/{name} [tmdbid-{tmdb}]"
        write(f"{folder}/{name}.nfo", f"""<?xml version="1.0" encoding="utf-8" standalone="yes"?>
<movie>
  <title>{title}</title>
  <year>{year}</year>
  <uniqueid type="tmdb" default="true">{tmdb}</uniqueid>
  <uniqueid type="imdb">{imdb}</uniqueid>
  <tmdbid>{tmdb}</tmdbid>
  <imdbid>{imdb}</imdbid>
{details(title)}</movie>
""")
        if title in DETAILS:
            poster(f"{folder}/poster.png")
        if ext == "mkv":
            shutil.copyfile(clip, f"{folder}/{name}.mkv")
        else:
            write(f"{folder}/{name}.iso", "not a real disc image\n")


def show_files(root):
    for title, year, tvdb, tmdb, imdb, episodes in SHOWS:
        name = f"{title} ({year})"
        folder = f"{root}/{name} [tvdbid-{tvdb}]"
        write(f"{folder}/tvshow.nfo", f"""<?xml version="1.0" encoding="utf-8" standalone="yes"?>
<tvshow>
  <title>{title}</title>
  <year>{year}</year>
  <uniqueid type="tvdb" default="true">{tvdb}</uniqueid>
  <uniqueid type="tmdb">{tmdb}</uniqueid>
  <uniqueid type="imdb">{imdb}</uniqueid>
  <tvdbid>{tvdb}</tvdbid>
  <tmdbid>{tmdb}</tmdbid>
  <imdbid>{imdb}</imdbid>
{details(title)}</tvshow>
""")
        if title in DETAILS:
            poster(f"{folder}/poster.png")
        for ep in episodes:
            write(f"{folder}/Season {ep[1:3]}/{name} - {ep}.strm", f"http://127.0.0.1:9/{tvdb}/{ep}\n")


def request(method, url, headers, body=None, ok_statuses=(200, 204)):
    headers = {"Content-Type": "application/json", "Accept": "application/json", **headers}
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    for _ in range(120):  # while a server is still loading it answers 503 or drops the connection
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                text, status = r.read(), r.status
        except urllib.error.HTTPError as e:
            text, status = e.read(), e.code
        except (urllib.error.URLError, ConnectionError) as e:
            text, status = str(e).encode(), 503
        if status != 503:
            break
        time.sleep(1)
    if status not in ok_statuses:
        raise RuntimeError(f"{method} {url}: HTTP {status} {text[:300]!r}")
    return json.loads(text) if status < 300 and text.strip() else None


class Server:
    def __init__(self, kind, url):
        self.kind, self.url, self.token = kind, url, None

    def call(self, method, path, body=None, ok_statuses=(200, 204)):
        auth = f'MediaBrowser {CLIENT}' + (f', Token="{self.token}"' if self.token else "")
        headers = {"X-Emby-Authorization" if self.kind == "emby" else "Authorization": auth}
        if self.token and self.kind == "emby":
            headers["X-Emby-Token"] = self.token
        return request(method, self.url + path, headers, body, ok_statuses)

    def wizard_done(self):
        if self.kind == "jellyfin":
            for _ in range(120):  # Jellyfin's loading page answers this path without the wizard flag
                info = self.call("GET", "/System/Info/Public")
                if "StartupWizardCompleted" in info:
                    return info["StartupWizardCompleted"]
                time.sleep(1)
            raise SystemExit("jellyfin: still loading after 2 minutes")
        # Emby 4.10's public info has no wizard flag; its Startup API locks once the wizard is done.
        return self.call("GET", "/Startup/Configuration", ok_statuses=(200, 401)) is None

    def run_wizard(self, password):
        self.call("POST", "/Startup/Configuration",
                  {"UICulture": "en-US", "MetadataCountryCode": "US", "PreferredMetadataLanguage": "en"})
        self.call("GET", "/Startup/User")
        self.call("POST", "/Startup/User", {"Name": "admin", "Password": password})
        self.call("POST", "/Startup/RemoteAccess", {"EnableRemoteAccess": False, "EnableAutomaticPortMapping": False})
        self.call("POST", "/Startup/Complete")

    def login(self, password):
        r = self.call("POST", "/Users/AuthenticateByName", {"Username": "admin", "Pw": password})
        self.token, self.user_id = r["AccessToken"], r["User"]["Id"]

    def libraries(self):
        return {f["Name"]: f for f in self.call("GET", "/Library/VirtualFolders")}

    def add_library(self, name, collection_type, paths):
        item_types = {"movies": ["Movie"], "tvshows": ["Series", "Season", "Episode"]}[collection_type]
        options = {
            "PathInfos": [{"Path": p} for p in paths],
            "EnableRealtimeMonitor": False,
            "EnableInternetProviders": False,
            "SaveLocalMetadata": False,
            "EnableChapterImageExtraction": False,
            "ExtractChapterImagesDuringLibraryScan": False,
            "TypeOptions": [{"Type": t, "MetadataFetchers": [], "ImageFetchers": []} for t in item_types],
        }
        q = urllib.parse.urlencode({"name": name, "collectionType": collection_type, "refreshLibrary": "false"})
        self.call("POST", f"/Library/VirtualFolders?{q}", {"LibraryOptions": options})

    def count(self, parent_id, item_type):
        q = urllib.parse.urlencode({"userId": self.user_id, "ParentId": parent_id, "Recursive": "true",
                                    "IncludeItemTypes": item_type, "Limit": "0"})
        return self.call("GET", f"/Items?{q}")["TotalRecordCount"]

    def scan_running(self):
        tasks = self.call("GET", "/ScheduledTasks")
        return any(t.get("Key") == "RefreshLibrary" and t.get("State") != "Idle" for t in tasks)


def arr_login(app, run_dir):
    """url and API key from the config.xml up.sh wrote; the app rewrites that file while it starts."""
    for _ in range(50):
        try:
            config = ET.parse(f"{run_dir}/{app}/config.xml").getroot()
            return f"http://127.0.0.1:{config.findtext('Port')}", config.findtext("ApiKey")
        except ET.ParseError:
            time.sleep(0.1)
    raise SystemExit(f"{app}: {run_dir}/{app}/config.xml stays unreadable")


def main():
    kind, url, run_dir, clip = sys.argv[1:5]
    arr = ARR_LIBRARY if sys.argv[5:] == ["arr"] else {}
    media = f"{run_dir}/media"
    movie_files(f"{media}/Movies", MOVIES, clip)
    movie_files(f"{media}/Family", FAMILY, clip)
    show_files(f"{media}/Shows")
    for app in arr:
        # Jellyfin 12.4 skips a library folder it finds empty: without this hidden file, a movie or episode put in
        # the root folder later is never found by a scan of its library (measured 2026-12-11).
        write(f"{media}/{app}/.keep", "")

    state_path = f"{run_dir}/state.json"
    state = json.load(open(state_path)) if os.path.exists(state_path) else {}
    s = Server(kind, url)
    if not s.wizard_done():
        state = {"password": secrets.token_urlsafe(18)}
        s.run_wizard(state["password"])
        with open(state_path + ".tmp", "w", opener=lambda p, f: os.open(p, f, 0o600)) as f:
            json.dump(state, f)
        os.replace(state_path + ".tmp", state_path)
        log(f"{kind}: wizard done, admin created")
    s.login(state["password"])

    have = s.libraries()
    for name, (ctype, _) in LIBRARIES.items():
        if name not in have:
            s.add_library(name, ctype, [f"{media}/{name}"] + [f"{media}/{app}" for app, lib in arr.items() if lib == name])
            log(f"{kind}: library {name} added")
    libs = s.libraries()

    def counts():
        return {n: {t: s.count(libs[n]["ItemId"], t) for t in want} for n, (_, want) in LIBRARIES.items()}

    expected = {n: want for n, (_, want) in LIBRARIES.items()}
    got = counts()
    if got != expected:
        s.call("POST", "/Library/Refresh")
        log(f"{kind}: scanning")
        deadline = time.time() + 300
        time.sleep(2)
        while (got := counts()) != expected or s.scan_running():
            if time.time() > deadline:
                raise SystemExit(f"{kind}: scan did not reach the seed counts in 5 minutes: {got}")
            time.sleep(1)
    log(f"{kind}: libraries match the seed: {got}")

    out = []
    for name in LIBRARIES:
        lib = {"name": name, "id": libs[name]["ItemId"]}
        if kind == "emby":
            lib["guid"] = libs[name]["Guid"]
        out.append(lib)
    info = {"kind": kind, "url": url, "adminUser": "admin", "adminPassword": state["password"], "libraries": out}

    for app in arr:
        app_url, key = arr_login(app, run_dir)
        auth = {"X-Api-Key": key}
        root = f"{media}/{app}"
        roots = request("GET", f"{app_url}/api/v3/rootfolder", auth)
        if root not in [r["path"] for r in roots]:
            request("POST", f"{app_url}/api/v3/rootfolder", auth, {"path": root}, (201,))
            log(f"{app}: root folder {root} added")
        # The test server has no internet, so like the seed, an imported title gets its ids only from an NFO file.
        nfo = next(m for m in request("GET", f"{app_url}/api/v3/metadata", auth) if m["implementation"] == "XbmcMetadata")
        if not nfo["enable"]:
            nfo["enable"] = True
            for field in nfo["fields"]:
                if field["name"].endswith("Images"):
                    field["value"] = False
            request("PUT", f"{app_url}/api/v3/metadata/{nfo['id']}", auth, nfo, (200, 202))
            log(f"{app}: {nfo['name']} NFO files on, images off")
        info[app] = {"url": app_url, "apiKey": key, "rootFolder": root}
    print(json.dumps(info))


if __name__ == "__main__":
    main()
