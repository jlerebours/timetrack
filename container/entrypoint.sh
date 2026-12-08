#!/bin/bash
set -e
# Private session bus + unlocked (empty password) keyring so the PAT can be stored.
exec dbus-run-session -- bash -c '
  echo "" | gnome-keyring-daemon --unlock --components=secrets >/dev/null 2>&1 || true
  exec "$@"
' bash "$@"
