#!/usr/bin/env bash
# tailnet.sh: a throwaway Tailscale network on this box's loopback, for tests. A local Headscale is the control
# server, so no test ever signs in to Tailscale's own.
#   tailnet.sh install                  fetch Headscale and Tailscale (checksummed) into the cache; prints one JSON
#                                       line: {"headscale": FILE, "bin": DIR with tailscale and tailscaled}
#   tailnet.sh serve <dir>              write Headscale's config in <dir> and run it in the foreground
#   tailnet.sh key <dir>                print a reusable pre-auth key of user "test", made by the running Headscale
#   tailnet.sh register <dir> <url>     approve the login link a node printed, as its owner signing in would
set -euo pipefail
. "$(dirname "$0")/common.sh"

HS_VERSION=0.29.8
HS_URL=https://github.com/juanfont/headscale/releases/download/v$HS_VERSION/headscale_${HS_VERSION}_linux_amd64
HS_SHA=4f55dc066924bdc234a4b300c7330df4fbd89d42ba180176b6335d4a3c19759b   # GitHub's release digest
TS_VERSION=1.106.5
TS_URL=https://pkgs.tailscale.com/stable/tailscale_${TS_VERSION}_amd64.tgz
TS_SHA=260dac5f494b7cac5f15afcf52231295e225d7d4200d3cee5af8ba53bc6ccf60   # pkgs.tailscale.com's .sha256
PORT=18300        # Headscale's HTTP on 127.0.0.1; the gRPC API takes the next port
DERP_PORT=18302   # a DERP region nothing answers: Headscale needs one, and the nodes find each other directly
DIST=$CACHE/dist/tailnet
HEADSCALE=$DIST/headscale
BIN=$DIST/tailscale_${TS_VERSION}_amd64

install_tailnet() {
  if [[ ! -f $DIST/.done-$HS_VERSION-$TS_VERSION ]]; then
    rm -rf "$DIST"; mkdir -p "$DIST"
    install -m 755 "$(fetch "$HS_URL" "$HS_SHA")" "$HEADSCALE"
    tar xzf "$(fetch "$TS_URL" "$TS_SHA")" -C "$DIST"
    touch "$DIST/.done-$HS_VERSION-$TS_VERSION"
  fi
  printf '{"headscale": "%s", "bin": "%s", "controlUrl": "http://127.0.0.1:%s"}\n' "$HEADSCALE" "$BIN" "$PORT"
}

serve() {
  local dir=$1
  mkdir -p "$dir"
  cat > "$dir/derp.yaml" <<EOF
regions:
  900:
    regionid: 900
    regioncode: test
    regionname: Nobody answers
    nodes:
      - name: 900a
        regionid: 900
        hostname: 127.0.0.1
        ipv4: 127.0.0.1
        stunport: -1
        derpport: $DERP_PORT
EOF
  cat > "$dir/config.yaml" <<EOF
server_url: http://127.0.0.1:$PORT
listen_addr: 127.0.0.1:$PORT
metrics_listen_addr: ""
grpc_listen_addr: 127.0.0.1:$((PORT + 1))
noise:
  private_key_path: $dir/noise_private.key
prefixes:
  v4: 100.64.0.0/10
  v6: fd7a:115c:a1e0::/48
  allocation: sequential
derp:
  server:
    enabled: false
  urls: []
  paths: [$dir/derp.yaml]
  auto_update_enabled: false
disable_check_updates: true
database:
  type: sqlite
  sqlite:
    path: $dir/db.sqlite
log:
  level: warn
dns:
  magic_dns: false
  override_local_dns: false
unix_socket: $dir/headscale.sock
unix_socket_permission: "0700"
EOF
  exec "$HEADSCALE" -c "$dir/config.yaml" serve
}

hs() { local dir=$1; shift; "$HEADSCALE" -c "$dir/config.yaml" "$@"; }

user_id() { # the id of user "test", made on first use
  local dir=$1 id
  id=$(hs "$dir" users list -o json | python3 -I -c 'import json,sys; print(next((u["id"] for u in json.load(sys.stdin) or [] if u["name"] == "test"), ""))')
  [[ -n $id ]] || id=$(hs "$dir" users create test -o json | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["id"])')
  echo "$id"
}

case ${1:-} in
  install) install_tailnet ;;
  serve) serve "${2:?usage: tailnet.sh serve <dir>}" ;;
  key) hs "$2" preauthkeys create --user "$(user_id "$2")" --reusable --expiration 24h -o json | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["key"])' ;;
  register) user_id "$2" > /dev/null; hs "$2" auth register --user test --auth-id "${3##*/}" ;;
  *) die "usage: tailnet.sh install | serve <dir> | key <dir> | register <dir> <login url>" ;;
esac
