#!/usr/bin/env bash
# up.sh <emby|jellyfin> [arr] [tailnet]: start a throwaway, fenced media server with seed libraries.
# With arr, the same run also starts a throwaway Radarr and Sonarr on 127.0.0.1, outside the fence
# (they fetch metadata online), each with a root folder that is also a folder of Movies or Shows.
# With tailnet, the same run also starts a Headscale on 127.0.0.1, outside the fence (tailnet.sh).
# Prints one JSON line on stdout (url, admin login, libraries, with arr the Radarr and Sonarr logins,
# with tailnet the control server); everything else goes to stderr.
# Safe to rerun: a healthy server started the same way (with the same extras) is reused, anything else
# is torn down and started fresh.
set -euo pipefail
. "$(dirname "$0")/common.sh"
set_kind "${1:-}"
ARR=() TAILNET=
for extra in "${@:2}"; do
  case $extra in
    arr) ARR=(radarr sonarr) ;;
    tailnet) TAILNET=1 ;;
    *) die "after the kind come arr, tailnet, both or nothing, not '$extra'" ;;
  esac
done
MODES="${ARR[*]:+arr}${TAILNET:+ tailnet}"

EMBY_DEB=https://github.com/MediaBrowser/Emby.Releases/releases/download/4.10.2.0/emby-server-deb_4.10.2.0_amd64.deb
EMBY_SHA=80c8666fc6f6143558c235c57932189a3f0b3f899b44519fc4621dd7dea16e32   # GitHub's release digest
JF_TAR=https://repo.jellyfin.org/files/server/linux/stable/v12.4/amd64/jellyfin_12.4-amd64.tar.xz
JF_SHA=29831bfda5699018d1d3058085c6b837fb31da34b5eab3c98259aa12da80375f     # no published sum; pinned at first download 2026-12-11
FF_TAR=https://repo.jellyfin.org/files/ffmpeg/linux/latest-7.x/amd64/jellyfin-ffmpeg_7.1.4-3_portable_linux64-gpl.tar.xz
FF_SHA=cab9ff40a47e4232d231e4eb7e4e85fabfeec56c6905266bc94291fc0881f83f     # same
# Arr app -> its port, its official release (current stable on 2026-12-11), GitHub's release digest
declare -A ARR_PORT=([radarr]=17878 [sonarr]=18989)
declare -A ARR_TAR=(
  [radarr]=https://github.com/Radarr/Radarr/releases/download/v7.0.3.10918/Radarr.master.7.0.3.10918.linux-core-x64.tar.gz
  [sonarr]=https://github.com/Sonarr/Sonarr/releases/download/v4.0.20.3014/Sonarr.main.4.0.20.3014.linux-x64.tar.gz)
declare -A ARR_SHA=(
  [radarr]=1737e72150ea991c8f224fcf529c419b7e6c567ba672cbf27a61f11c9a51fe8e
  [sonarr]=1fc48544b5a3401b2fc3df8d0642c1e6a73a28e41a351169edd9cd8f54770db5)

install_dist() { # unpacks into $CACHE/dist once; sets DIST
  DIST=$CACHE/dist/$KIND
  [[ -f $DIST/.done ]] && return
  rm -rf "$DIST"; mkdir -p "$DIST"
  if [[ $KIND == emby ]]; then
    ar p "$(fetch "$EMBY_DEB" "$EMBY_SHA")" data.tar.xz | tar xJ -C "$DIST" ./opt/emby-server
    rm -f "$DIST"/opt/emby-server/system/plugins/{Emby.Dlna,Emby.PortMapper}.dll
  else
    tar xJf "$(fetch "$JF_TAR" "$JF_SHA")" -C "$DIST"
    mkdir "$DIST/ffmpeg" && tar xJf "$(fetch "$FF_TAR" "$FF_SHA")" -C "$DIST/ffmpeg"
  fi
  touch "$DIST/.done"
}

install_arr() { # unpacks each Arr app into $CACHE/dist/<app> once
  local app dist
  for app in "${ARR[@]}"; do
    dist=$CACHE/dist/$app
    [[ -f $dist/.done ]] && continue
    rm -rf "$dist"; mkdir -p "$dist"
    tar xzf "$(fetch "${ARR_TAR[$app]}" "${ARR_SHA[$app]}")" -C "$dist"
    touch "$dist/.done"
  done
}

write_config() { # discovery and port mapping off before the first start
  if [[ $KIND == emby ]]; then
    mkdir -p "$RUN/data/config"
    cat > "$RUN/data/config/system.xml" <<'EOF'
<?xml version="1.0"?>
<ServerConfiguration xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">
  <EnableUPnP>false</EnableUPnP>
  <HttpServerPortNumber>8096</HttpServerPortNumber>
  <EnableHttps>false</EnableHttps>
</ServerConfiguration>
EOF
  else
    mkdir -p "$RUN/config"
    cat > "$RUN/config/network.xml" <<'EOF'
<?xml version="1.0" encoding="utf-8"?>
<NetworkConfiguration xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">
  <AutoDiscovery>false</AutoDiscovery>
  <EnableUPnP>false</EnableUPnP>
  <EnableRemoteAccess>false</EnableRemoteAccess>
  <EnableIPv6>false</EnableIPv6>
  <InternalHttpPort>8096</InternalHttpPort>
</NetworkConfiguration>
EOF
  fi
  local app
  for app in "${ARR[@]}"; do # loopback only, API key, no login page, no analytics, never updates itself
    mkdir -p "$RUN/$app"
    (umask 077; cat > "$RUN/$app/config.xml") <<EOF
<Config>
  <BindAddress>127.0.0.1</BindAddress>
  <Port>${ARR_PORT[$app]}</Port>
  <ApiKey>$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')</ApiKey>
  <AuthenticationMethod>External</AuthenticationMethod>
  <AnalyticsEnabled>False</AnalyticsEnabled>
  <UpdateAutomatically>False</UpdateAutomatically>
</Config>
EOF
  done
}

server_command() { # the server's own command line, run inside the fence
  if [[ $KIND == emby ]]; then
    local app=$DIST/opt/emby-server
    # The binaries name their loader as lib/ld-linux-x86-64.so.2, relative to the app folder.
    echo env -C "$app" FONTCONFIG_PATH="$app/etc/fonts" SSL_CERT_FILE="$app/etc/ssl/certs/ca-certificates.crt" \
      XDG_CACHE_HOME="$RUN/data/cache" "$app/system/EmbyServer" -programdata "$RUN/data" \
      -ffdetect "$app/bin/ffdetect" -ffmpeg "$app/bin/ffmpeg" -ffprobe "$app/bin/ffprobe" -restartexitcode 3
  else
    echo "$DIST/jellyfin/jellyfin" --datadir "$RUN/data" --configdir "$RUN/config" --cachedir "$RUN/cache" \
      --logdir "$RUN/log" --webdir "$DIST/jellyfin/jellyfin-web" --ffmpeg "$DIST/ffmpeg/ffmpeg"
  fi
}

make_clip() { # a one-second video both servers can probe, made once with the kind's own ffmpeg
  CLIP=$CACHE/seed/clip.mkv
  [[ -s $CLIP ]] && return
  mkdir -p "$CACHE/seed"
  local ff=$DIST/ffmpeg/ffmpeg
  [[ $KIND == emby ]] && ff=$DIST/opt/emby-server/bin/ffmpeg
  (cd "$(dirname "$(dirname "$ff")")" && "$ff" -v error -y -f lavfi -i testsrc=duration=1:size=320x240:rate=10 \
    -f lavfi -i sine=duration=1 -c:v mpeg4 -c:a aac -shortest "$CLIP.tmp.mkv") && mv "$CLIP.tmp.mkv" "$CLIP"
}

start() {
  "$HERE/down.sh" "$KIND"
  local other=jellyfin; [[ $KIND == jellyfin ]] && other=emby
  (set_kind "$other"; ! running_pid >/dev/null) || die "the $other test server is up; one at a time (run down.sh $other)"
  local app port ports=("$PORT") outside=()
  for app in "${ARR[@]}"; do
    ports+=("${ARR_PORT[$app]}")
    outside+=(--outside "$CACHE/dist/$app/${app^}/${app^} -nobrowser -data=$RUN/$app")
  done
  [[ -n $TAILNET ]] && outside+=(--outside "$HERE/tailnet.sh serve $RUN/headscale")
  for port in "${ports[@]}"; do
    (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null && die "something else is listening on 127.0.0.1:$port"
  done
  mkdir -p "$RUN"
  echo "$MODES" > "$RUN/mode"
  write_config
  echo "$KIND: starting on 127.0.0.1:$PORT (fenced)${ARR[*]:+, with ${ARR[*]} on ports ${ports[*]:1} (not fenced)}${TAILNET:+, with Headscale (not fenced)}" >&2
  # shellcheck disable=SC2046  # server_command's words are paths without spaces
  BROWSER_SAFE_TIMEOUT_S=${MEDIAPEER_TEST_TIMEOUT_S:-7200} BROWSER_SAFE_WAIT_S=60 \
    setsid browser-safe-herdr python3 -I "$HERE/fence.py" "$PORT" 8096 "${outside[@]}" -- $(server_command) \
    > "$RUN/server.log" 2>&1 < /dev/null &
  echo $! > "$RUN/pid"
  for _ in $(seq 240); do
    curl -fsS -o /dev/null "http://127.0.0.1:$PORT/System/Info/Public" 2>/dev/null && return
    kill -0 "$(cat "$RUN/pid")" 2>/dev/null || { tail -20 "$RUN/server.log" >&2; die "$KIND: server exited during start"; }
    sleep 1
  done
  die "$KIND: no answer on port $PORT after 4 minutes (log: $RUN/server.log)"
}

# With tailnet, the seed's JSON line gains the control server: its URL, the folder tailnet.sh key and register
# take, and the folder with tailscale and tailscaled.
tailnet() {
  local info
  info=$("$HERE/tailnet.sh" install)
  for _ in $(seq 100); do curl -fsS -o /dev/null http://127.0.0.1:18300/health 2>/dev/null && break; sleep 0.2; done
  python3 -I -c 'import json, sys; seed = json.loads(sys.stdin.read().splitlines()[-1]); t = json.loads(sys.argv[1]); seed["tailnet"] = {"controlUrl": t["controlUrl"], "bin": t["bin"], "dir": sys.argv[2]}; print(json.dumps(seed))' "$info" "$RUN/headscale"
}
seed() {
  python3 -I "$HERE/seed.py" "$KIND" "http://127.0.0.1:$PORT" "$RUN" "$CLIP" ${ARR[*]:+arr} | if [[ -n $TAILNET ]]; then tailnet; else cat; fi
}
same_mode() { [[ $(cat "$RUN/mode" 2>/dev/null) == "$MODES" ]]; }
install_dist
install_arr
[[ -z $TAILNET ]] || "$HERE/tailnet.sh" install > /dev/null
make_clip
if running_pid > /dev/null && same_mode && [[ -f $RUN/state.json ]] && seed; then exit 0; fi
start
seed
