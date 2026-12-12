# Sourced by up.sh, down.sh and check.sh. Sets KIND, PORT, CACHE, RUN.
CACHE=${MEDIAPEER_TEST_CACHE:-/mnt/cachessd/projects/.mediapeer-test-cache}
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
die() { echo "$(basename "$0"): $*" >&2; exit 1; }

fetch() { # fetch <url> <sha256>: prints the checked file in the download cache
  local f=$CACHE/downloads/${1##*/}
  mkdir -p "$CACHE/downloads"
  if [[ ! -f $f ]]; then
    echo "downloading ${1##*/}" >&2
    curl -fsSL --retry 3 -o "$f.part" "$1" && mv "$f.part" "$f"
  fi
  echo "$2  $f" | sha256sum -c --quiet - >&2 || { rm -f "$f"; die "checksum mismatch, deleted $f"; }
  echo "$f"
}

set_kind() {
  KIND=$1
  case $KIND in
    emby) PORT=18096 ;;
    jellyfin) PORT=18097 ;;
    *) die "kind must be emby or jellyfin, not '$KIND'" ;;
  esac
  RUN=$CACHE/run/$KIND
}

# The guard pid recorded by up.sh, if that process is still the fence for this kind.
running_pid() {
  local pid
  pid=$(cat "$RUN/pid" 2>/dev/null) || return 1
  { tr '\0' ' ' < "/proc/$pid/cmdline"; } 2>/dev/null | grep -q "fence.py $PORT " && echo "$pid"
}
