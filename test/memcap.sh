#!/usr/bin/env bash
# memcap.sh [--mb N] [--secs N] [--heap-mb N] [--name TEXT] -- command...
#
# Runs a test command inside a memory and time budget, so a leak fails red instead of growing until the machine
# stalls (2026-12-13: a comparison in the upgrade test grew past 4.4 GB in under five minutes and stalled a shared
# server). Three limits, each logged when the run starts:
#   --mb      the whole process tree's resident memory, polled every 0.2 s; past it the tree is killed, exit 137.
#   --secs    the wall-clock time; past it the tree is killed, exit 124.
#   --heap-mb each Node process's JavaScript heap (NODE_OPTIONS --max-old-space-size): a heap that passes it stops
#             at once with Node's own "JavaScript heap out of memory" error.
# The defaults are generous for this repo's tests. A job that needs more raises them on purpose, by flag or by
# MEDIAPEER_TEST_MEM_MB, MEDIAPEER_TEST_SECS and MEDIAPEER_TEST_HEAP_MB, which win over the flags, and the raised
# budget is printed. At the end it prints the peak memory the tree reached. Works on Linux and macOS (ps, no /proc).
set -uo pipefail

mb=4096 secs=1800 heap=2048 name=''
while [ $# -gt 0 ]; do
  case $1 in
    --mb) mb=$2; shift 2 ;;
    --secs) secs=$2; shift 2 ;;
    --heap-mb) heap=$2; shift 2 ;;
    --name) name=$2; shift 2 ;;
    --) shift; break ;;
    *) break ;;
  esac
done
[ $# -gt 0 ] || { echo "usage: memcap.sh [--mb N] [--secs N] [--heap-mb N] [--name TEXT] -- command..." >&2; exit 2; }
mb=${MEDIAPEER_TEST_MEM_MB:-$mb} secs=${MEDIAPEER_TEST_SECS:-$secs} heap=${MEDIAPEER_TEST_HEAP_MB:-$heap}
for n in "$mb" "$secs" "$heap"; do case $n in ''|*[!0-9]*) echo "memcap: limits must be whole numbers" >&2; exit 2 ;; esac; done
name=${name:-$(basename "$1")}
echo "memcap: $name: budget $mb MB for the process tree, $heap MB heap per Node process, $secs s" >&2

export NODE_OPTIONS="${NODE_OPTIONS:-} --max-old-space-size=$heap"
"$@" &
pid=$!

# The pids of pid's tree, pid first.
tree() { ps -A -o pid= -o ppid= | awk -v root="$1" '{ parent[$1] = $2 } END { want[root] = 1; changed = 1
  while (changed) { changed = 0; for (p in parent) if (!(p in want) && (parent[p] in want)) { want[p] = 1; changed = 1 } }
  for (p in want) print p }'; }
kill_tree() { local pids; pids=$(tree "$pid"); kill -9 $pids 2> /dev/null; }
trap 'kill_tree; exit 130' INT TERM

peak=0 started=$SECONDS rc=''
while kill -0 "$pid" 2> /dev/null; do
  pids=$(tree "$pid" | paste -sd, -)
  kb=$(ps -o rss= -p "$pids" 2> /dev/null | awk '{ s += $1 } END { print s + 0 }')
  used=$((kb / 1024))
  [ "$used" -gt "$peak" ] && peak=$used
  if [ "$used" -gt "$mb" ]; then
    kill_tree; rc=137
    echo "memcap: $name: FAILED: the process tree reached $used MB, past its budget of $mb MB, and was stopped. A leak, or a job that needs more: raise it with MEDIAPEER_TEST_MEM_MB." >&2
    break
  fi
  if [ $((SECONDS - started)) -gt "$secs" ]; then
    kill_tree; rc=124
    echo "memcap: $name: FAILED: still running after $secs s, and stopped. Raise it with MEDIAPEER_TEST_SECS if the job needs longer." >&2
    break
  fi
  sleep 0.2
done
wait "$pid" 2> /dev/null
status=$?
[ -n "$rc" ] || rc=$status
echo "memcap: $name: peak $peak MB of $mb MB, exit $rc, $((SECONDS - started)) s" >&2
exit "$rc"
