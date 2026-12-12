#!/usr/bin/env bash
# down.sh <emby|jellyfin|all>: stop the test server and its relay, delete its data. Keeps the downloads.
set -euo pipefail
. "$(dirname "$0")/common.sh"

stop() {
  set_kind "$1"
  local pid
  if pid=$(running_pid); then
    kill -TERM "$pid"   # browser-safe kills its whole memory group, server and relay included
    for _ in $(seq 100); do kill -0 "$pid" 2>/dev/null || break; sleep 0.2; done
    kill -0 "$pid" 2>/dev/null && die "$KIND: guard $pid did not stop"
    echo "$KIND: stopped" >&2
  fi
  # A guard that died without cleaning up (kill -9) leaves its memory group running.
  local cg=/sys/fs/cgroup/browser-safe-herdr/browser/runs/run-$(cat "$RUN/pid" 2>/dev/null)
  if [[ -n $(cat "$cg/cgroup.procs" 2>/dev/null) ]]; then
    echo 1 > "$cg/cgroup.kill"
    for _ in $(seq 50); do [[ -z $(cat "$cg/cgroup.procs" 2>/dev/null) ]] && break; sleep 0.1; done
    rmdir "$cg" 2>/dev/null || true
    echo "$KIND: killed a leftover run" >&2
  fi
  # The guard's timeout timer is a copy of the guard outside the memory group; once in a while it outlives the guard.
  local p
  for p in $(pgrep -f "^bash \S+/browser-safe.sh python3 -I $HERE/fence.py $PORT "); do
    pkill -P "$p" 2>/dev/null || true
    kill "$p" 2>/dev/null && echo "$KIND: killed a leftover timer $p" >&2
  done
  rm -rf "$RUN"
}

case ${1:-} in
  all) stop emby; stop jellyfin ;;
  *) stop "${1:-}" ;;
esac
