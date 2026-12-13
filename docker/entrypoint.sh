#!/bin/sh
# Starts as root only to hand /config to PUID:PGID (Unraid's nobody:users by default), then runs MediaPeer as them.
set -eu

# Unraid passes every template field, empty ones as empty strings; MediaPeer reads empty as set.
for var in $(env | sed -n 's/^\(MEDIAPEER_[A-Z0-9_]*\)=$/\1/p'); do unset "$var"; done

# The media share, mapped to /media, holds MediaPeer's folders; MediaPeer finds where the media server sees it.
if [ -z "${MEDIAPEER_MEDIA_ROOT:-}" ] && awk '$2 == "/media" { found = 1 } END { exit !found }' /proc/mounts; then export MEDIAPEER_MEDIA_ROOT=/media; fi

# The settings from before the media share: two folders, each with where the media server sees it. Set, they win.
if [ -n "${MEDIAPEER_POINTER_ROOT_ON_SERVER:-}" ]; then export MEDIAPEER_POINTER_ROOT="${MEDIAPEER_POINTER_ROOT:-/pointers}"; fi
if [ -n "${MEDIAPEER_SAVE_ROOT_ON_SERVER:-}" ]; then export MEDIAPEER_SAVE_ROOT="${MEDIAPEER_SAVE_ROOT:-/saves}"; fi

if [ "$(id -u)" != 0 ]; then exec "$@"; fi

PUID="${PUID:-99}"
PGID="${PGID:-100}"
mkdir -p "$MEDIAPEER_DATA"
chown -R "$PUID:$PGID" "$MEDIAPEER_DATA"
# A host folder Docker made for a mapping belongs to root; anything already there keeps its owner.
for dir in /pointers /saves; do
  if [ -d "$dir" ] && [ "$(stat -c %u "$dir")" = 0 ]; then chown "$PUID:$PGID" "$dir"; fi
done
# MediaPeer's own folder in the media share, never the share itself: the share and everything else in it keep
# their owners. A share MediaPeer can't write in is said on its page, so this never stops the start.
if [ -n "${MEDIAPEER_MEDIA_ROOT:-}" ] && [ -d "$MEDIAPEER_MEDIA_ROOT" ]; then
  mine="$MEDIAPEER_MEDIA_ROOT/mediapeer"
  if mkdir -p "$mine" 2>/dev/null && [ "$(stat -c %u "$mine")" = 0 ]; then chown "$PUID:$PGID" "$mine" || true; fi
fi
export HOME="$MEDIAPEER_DATA"
exec su-exec "$PUID:$PGID" "$@"
