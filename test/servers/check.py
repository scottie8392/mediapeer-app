#!/usr/bin/env python3
"""Prove the harness: up.sh twice, check the seed over the API and the fence, down.sh, check cleanup.

usage: check.py <emby|jellyfin>... [arr]      exit 0 when every check passes

With arr, every up is `up.sh <kind> arr` and also checks Radarr and Sonarr: the API key, loopback only, the root
folder, nothing to download from, online lookups, and a file dropped in each root folder found by a scan of
one library. Then up.sh without arr and with arr again must each restart the stack the way asked.
"""
import glob
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
CACHE = os.environ.get("MEDIAPEER_TEST_CACHE", "/mnt/cachessd/projects/.mediapeer-test-cache")
PORTS = {"emby": 18096, "jellyfin": 18097}
CG_RUNS = "/sys/fs/cgroup/browser-safe-herdr/browser/runs"
# Arr app -> (online lookup, title it must answer, library that scans its root folder, file dropped there, item type)
ARR = {
    "radarr": ("/api/v3/movie/lookup/tmdb?tmdbId=27205", "Inception", "Movies",
               "Inception (2010)/Inception (2010).mkv", "Movie"),
    "sonarr": ("/api/v3/series/lookup?term=tvdb:73739", "Lost", "Shows",
               "Lost/Season 1/Lost (2004) - S01E01.mkv", "Episode"),
}
failures = []


def check(ok, what):
    print(("PASS " if ok else "FAIL ") + what)
    if not ok:
        failures.append(what)


def api(info, path, token=None, body=None, method=None):
    auth = 'MediaBrowser Client="check", Device="check", DeviceId="check", Version="1"'
    if token:
        auth += f', Token="{token}"'
    header = "X-Emby-Authorization" if info["kind"] == "emby" else "Authorization"
    req = urllib.request.Request(info["url"] + path, method=method or ("POST" if body else "GET"),
                                 data=json.dumps(body).encode() if body else None,
                                 headers={header: auth, "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=30) as r:
        text = r.read()
    return json.loads(text) if text.strip() else None


def login(info):
    r = api(info, "/Users/AuthenticateByName", body={"Username": info["adminUser"], "Pw": info["adminPassword"]})
    return r["AccessToken"], r["User"]["Id"]


def items(info, token, uid, lib, types):
    lib_id = next(x["id"] for x in info["libraries"] if x["name"] == lib)
    q = urllib.parse.urlencode({"userId": uid, "ParentId": lib_id, "Recursive": "true",
                                "IncludeItemTypes": types, "Fields": "ProviderIds,Path"})
    return api(info, f"/Items?{q}", token)["Items"]


def check_seed(info):
    token, uid = login(info)
    libs = {lib["name"]: lib for lib in info["libraries"]}
    check(sorted(libs) == ["Family", "Movies", "Shows"], f"libraries {sorted(libs)}")
    check(all(("guid" in lib) == (info["kind"] == "emby") for lib in libs.values()), "guid only on emby")

    movies = items(info, token, uid, "Movies", "Movie")
    check(len(movies) == 3, f"Movies: {len(movies)} movies")
    check(all({"Tmdb", "Imdb"} <= set(m["ProviderIds"]) for m in movies), "Movies: every movie has Tmdb and Imdb ids")
    check(sum(m["Path"].endswith(".iso") for m in movies) == 1, "Movies: one .iso")
    family = items(info, token, uid, "Family", "Movie")
    check([m["Name"] for m in family] == ["Frozen"] and "Tmdb" in family[0]["ProviderIds"], "Family: Frozen with Tmdb id")
    series = items(info, token, uid, "Shows", "Series")
    check(len(series) == 2 and all({"Tvdb", "Tmdb"} <= set(s["ProviderIds"]) for s in series),
          f"Shows: {len(series)} series with Tvdb and Tmdb ids")
    eps = items(info, token, uid, "Shows", "Episode")
    check(len(eps) == 7, f"Shows: {len(eps)} episodes")
    check(any(e.get("IndexNumber") == 3 and e.get("IndexNumberEnd") == 4 for e in eps), "Shows: double episode E03-E04")
    check(any(e.get("ParentIndexNumber") == 0 for e in eps), "Shows: a Season 00 special")


def arr_get(app, path, key=True):
    req = urllib.request.Request(app["url"] + path, headers={"X-Api-Key": app["apiKey"]} if key else {})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return r.status, json.load(r)
    except urllib.error.HTTPError as e:
        return e.code, None


def wait_until(probe, seconds=90):
    start = time.time()
    while time.time() - start < seconds:
        if probe():
            return time.time() - start
        time.sleep(0.5)
    return None


def check_arr(info):
    token, uid = login(info)
    for name, (lookup, title, lib, drop, item_type) in ARR.items():
        app = info[name]
        status, body = arr_get(app, "/api/v3/system/status")
        check(status == 200 and body["appName"].lower() == name, f"{name}: {app['url']} answers with the key ({body and body['version']})")
        status, _ = arr_get(app, "/api/v3/system/status", key=False)
        check(status == 401, f"{name}: refused without the key (HTTP {status})")
        roots = arr_get(app, "/api/v3/rootfolder")[1]
        check([(r["path"], r["accessible"]) for r in roots] == [(app["rootFolder"], True)], f"{name}: root folder {app['rootFolder']}")
        on = [m["name"] for m in arr_get(app, "/api/v3/metadata")[1] if m["enable"]]
        check(on == ["Kodi (XBMC) / Emby"], f"{name}: metadata files on: {on}")
        for kind in ("indexer", "downloadclient", "importlist"):
            got = arr_get(app, f"/api/v3/{kind}")[1]
            check(got == [], f"{name}: {len(got)} {kind}s")
        t = time.time()
        status, body = arr_get(app, lookup)
        found = body if isinstance(body, dict) else (body or [{}])[0]
        check(status == 200 and found.get("title") == title,
              f"{name}: online lookup {lookup} gave {found.get('title')!r} in {time.time() - t:.1f} s")

        # A file that appears in the root folder later must reach the media server through a scan of one library.
        path = f"{app['rootFolder']}/{drop}"
        top = f"{app['rootFolder']}/{drop.split('/')[0]}"
        os.makedirs(os.path.dirname(path), exist_ok=True)
        shutil.copyfile(f"{CACHE}/seed/clip.mkv", path)
        lib_id = next(x["id"] for x in info["libraries"] if x["name"] == lib)
        refresh = f"/Items/{lib_id}/Refresh?Recursive=true&MetadataRefreshMode=Default&ImageRefreshMode=Default&ReplaceAllMetadata=false&ReplaceAllImages=false"
        listed = lambda: any(i.get("Path") == path for i in items(info, token, uid, lib, item_type))
        api(info, refresh, token, method="POST")
        secs = wait_until(listed)
        check(secs is not None, f"{name}: {drop} dropped in its root folder is found by a scan of {lib} alone"
              + (f" ({secs:.1f} s)" if secs is not None else ""))
        shutil.rmtree(top)
        api(info, refresh, token, method="POST")
        secs = wait_until(lambda: not listed())
        check(secs is not None, f"{name}: and is gone after it is deleted and {lib} is scanned again"
              + (f" ({secs:.1f} s)" if secs is not None else ""))


def host_sockets():
    """inode -> (proto, local address, state) for every socket in the host's network namespace."""
    out = {}
    for proto in ("tcp", "tcp6", "udp", "udp6"):
        for line in open(f"/proc/net/{proto}").readlines()[1:]:
            f = line.split()
            out[f[9]] = (proto, f[1], f[3])
    return out


def run_pids(guard_pid):
    try:
        return [int(p) for p in open(f"{CG_RUNS}/run-{guard_pid}/cgroup.procs").read().split()]
    except FileNotFoundError:
        return []


def loopback(port):
    return f"0100007F:{port:04X}"


def arr_ports(info):
    return [int(info[name]["url"].rsplit(":", 1)[1]) for name in ARR if name in info]


def check_fence(kind, info):
    guard = int(open(f"{CACHE}/run/{kind}/pid").read())
    pids = run_pids(guard)
    check(len(pids) >= 2, f"{len(pids)} processes in the run's memory group")
    cg = f"{CG_RUNS}/run-{guard}"
    mb = {k: int(open(f"{cg}/memory.{k}").read()) // 2**20 for k in ("peak", "max")}
    print(f"     memory group: peak {mb['peak']} MB of a {mb['max']} MB cap")
    host_ns = os.readlink("/proc/self/ns/net")
    # Radarr and Sonarr, and anything they start from their own folders, run in the host's network namespace.
    arr = {p for p in pids if any(os.readlink(f"/proc/{p}/exe").startswith(f"{CACHE}/dist/{name}/") for name in ARR)}
    fenced = [p for p in pids if os.readlink(f"/proc/{p}/ns/net") != host_ns]
    check(set(fenced) == set(pids) - arr and fenced,
          f"every run process but Radarr and Sonarr is in its own network namespace ({len(fenced)}/{len(pids)})")
    names = sorted(open(f"/proc/{p}/comm").read().strip() for p in arr)
    check(len(names) == len(arr_ports(info)), f"Radarr and Sonarr processes in the host's network namespace: {names}")
    host = host_sockets()
    held = {}
    for pid in pids:
        for fd in glob.glob(f"/proc/{pid}/fd/*"):
            try:
                target = os.readlink(fd)
            except OSError:
                continue
            if target.startswith("socket:[") and target[8:-1] in host:
                held.setdefault(pid, []).append(host[target[8:-1]])
    relay = loopback(PORTS[kind])
    fenced_held = sorted({s for p in fenced for s in held.get(p, [])})
    check(all(p == "tcp" and addr == relay for p, addr, _ in fenced_held),
          f"host-namespace sockets held by fenced processes: {fenced_held} (only the relay on 127.0.0.1:{PORTS[kind]})")
    listening = sorted({(p, addr) for socks in held.values() for p, addr, st in socks if st == "0A"})
    want = sorted(("tcp", loopback(port)) for port in [PORTS[kind]] + arr_ports(info))
    check(listening == want, f"listening on the host: {listening} (only 127.0.0.1 on {[PORTS[kind]] + arr_ports(info)})")
    udp = [(p, addr) for socks in held.values() for p, addr, st in socks if p.startswith("udp") and st == "07"]
    check(not udp, f"no UDP port open on the host ({udp})")
    for p in fenced[:1]:
        routes = open(f"/proc/{p}/net/route").readlines()[1:]
        trie = open(f"/proc/{p}/net/fib_trie").read().split("\n")
        addrs = {trie[i - 1].split()[-1] for i, line in enumerate(trie) if "/32 host LOCAL" in line}
        v6 = {line.split()[-1] for line in open(f"/proc/{p}/net/if_inet6")}
        check(not routes and addrs == {"127.0.0.1"} and v6 <= {"lo"},
              f"inside the fence: IPv4 addresses {sorted(addrs)}, IPv6 only on {sorted(v6)}, {len(routes)} routes")
        listens = [line.split()[1] for v in ("tcp", "tcp6") for line in open(f"/proc/{p}/net/{v}").readlines()[1:]
                   if line.split()[3] == "0A"]
        print(f"     inside the fence the server listens on {listens}")
    return guard


def check_down(kind, guard, info):
    t = time.time()
    subprocess.run([f"{HERE}/down.sh", kind], check=True)
    print(f"     down.sh {kind}: {time.time() - t:.1f} s")
    check(not os.path.exists(f"/proc/{guard}"), "guard process gone")
    check(not os.path.exists(f"{CG_RUNS}/run-{guard}"), "memory group gone")
    left = [p for p in glob.glob("/proc/[0-9]*/cmdline") if f"{CACHE}/run/{kind}".encode() in open(p, "rb").read()]
    check(not left, f"no process names the run folder ({left})")
    ports = [PORTS[kind]] + arr_ports(info)
    listening = {addr for _, addr, st in host_sockets().values() if st == "0A"}
    check(not listening & {loopback(p) for p in ports}, f"nothing listens on {ports}")
    check(not os.path.exists(f"{CACHE}/run/{kind}"), "server data deleted")
    kept = [kind] + [name for name in ARR if name in info]
    check(all(os.path.exists(f"{CACHE}/dist/{k}/.done") for k in kept), f"downloads kept ({kept})")


def up(kind, arr, label):
    print(f"== {kind} {label}")
    t = time.time()
    r = subprocess.run([f"{HERE}/up.sh", kind] + (["arr"] if arr else []), capture_output=True, text=True)
    print(f"     up.sh {kind}{' arr' if arr else ''}: {time.time() - t:.1f} s, exit {r.returncode}")
    lines = r.stdout.splitlines()
    check(r.returncode == 0 and len(lines) == 1, "one JSON line on stdout")
    if r.returncode:
        sys.exit(r.stderr[-2000:])
    info = json.loads(lines[0])
    keys = ["kind", "url", "adminUser", "adminPassword", "libraries"] + (list(ARR) if arr else [])
    check(list(info) == keys, f"JSON keys {list(info)}")
    check(info["url"] == f"http://127.0.0.1:{PORTS[kind]}", f"url {info['url']}")
    check_seed(info)
    if arr:
        check_arr(info)
    return info, check_fence(kind, info)


def main():
    arr = "arr" in sys.argv[1:]
    for kind in [a for a in sys.argv[1:] if a != "arr"]:
        info, guard = up(kind, arr, "run 1: up")
        again, guard2 = up(kind, arr, "run 1: up again on the running server")
        check(guard2 == guard and again == info, "second up reused the same server and printed the same JSON")
        if arr:
            _, guard = up(kind, False, "run 2: up without arr on the stack with arr")
            check(guard != guard2 and not os.path.exists(f"/proc/{guard2}"), "up without arr restarted the server")
            info, guard3 = up(kind, True, "run 3: up with arr on the server without")
            check(guard3 != guard and not os.path.exists(f"/proc/{guard}"), "up with arr restarted the server")
            check_down(kind, guard3, info)
            continue
        check_down(kind, guard, info)
        _, guard = up(kind, arr, "run 2: up after down")
        check_down(kind, guard, info)
    print(f"{len(failures)} failed" if failures else "all passed")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
