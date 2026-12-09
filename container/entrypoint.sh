#!/bin/bash
set -e
# With the host session bus (tray icon + host keyring) just run; otherwise use a private bus with an
# unlocked (empty password) keyring so the PAT can still be stored.
if [ -n "${HOST_DBUS:-}" ]; then
  exec "$@"
fi
exec dbus-run-session -- bash -c '
  echo "" | gnome-keyring-daemon --unlock --components=secrets >/dev/null 2>&1 || true
  exec "$@"
' bash "$@"
