#!/bin/bash
# Run everything in a podman container; nothing is installed on the host.
# Usage: ./dev.sh [image|test|dev|build|shell]
set -euo pipefail
cd "$(dirname "$0")"

IMAGE=timetrack-dev
RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"

ARGS=(
  --rm -i $([ -t 0 ] && echo -t || true) --network=host --security-opt label=disable
  -v "$PWD":/work
  -v /etc/localtime:/etc/localtime:ro
  -v "$PWD/container/entrypoint.sh":/usr/local/bin/entrypoint.sh:ro
  -v timetrack-target:/cache/target
  -v timetrack-node-modules:/work/node_modules
  -v timetrack-cargo:/usr/local/cargo/registry
  -v timetrack-keyring:/root/.local/share/keyrings
  -v timetrack-data:/root/.local/share/dev.timetrack.app
)

# Host-side opener: the container's xdg-open shim writes URLs to a FIFO; open http(s) ones here.
OPEN_DIR="$RUNTIME_DIR/timetrack-open"
start_opener() {
  mkdir -p "$OPEN_DIR"
  rm -f "$OPEN_DIR/fifo"
  mkfifo "$OPEN_DIR/fifo"
  (
    while read -r url; do
      case "$url" in http://*|https://*) xdg-open "$url" >/dev/null 2>&1 || true ;; esac
    done <> "$OPEN_DIR/fifo"
  ) &
  OPENER_PID=$!
  trap 'kill $OPENER_PID 2>/dev/null || true' EXIT
  GUI+=(-v "$OPEN_DIR":/tmp/open -v "$PWD/container/xdg-open":/usr/local/bin/xdg-open:ro)
}

gui_args() {
  GUI=(--device /dev/dri -e GDK_BACKEND=${TIMETRACK_BACKEND:-wayland,x11} -e WEBKIT_DISABLE_DMABUF_RENDERER=1 -e XDG_RUNTIME_DIR=/tmp/xdg)
  if [ -n "${WAYLAND_DISPLAY:-}" ]; then
    GUI+=(-v "$RUNTIME_DIR/$WAYLAND_DISPLAY":/tmp/xdg/"$WAYLAND_DISPLAY" -e WAYLAND_DISPLAY="$WAYLAND_DISPLAY")
  fi
  if [ -n "${DISPLAY:-}" ]; then
    GUI+=(-v /tmp/.X11-unix:/tmp/.X11-unix -e DISPLAY="$DISPLAY")
    [ -n "${XAUTHORITY:-}" ] && GUI+=(-v "$XAUTHORITY":/tmp/.Xauthority:ro -e XAUTHORITY=/tmp/.Xauthority)
  fi
  # Host session bus: needed for the tray icon (StatusNotifier). Secrets then live in the host keyring.
  # The bus checks the uid claimed during auth against the peer uid; in the rootless container root is
  # seen as the host user, so the app runs in a nested user namespace where its uid equals the host uid.
  # Set TIMETRACK_HOST_BUS=0 to use the container's private bus and keyring instead.
  if [ "${TIMETRACK_HOST_BUS:-1}" = 1 ] && [ -S "$RUNTIME_DIR/bus" ]; then
    GUI+=(-v "$RUNTIME_DIR/bus":/tmp/xdg/bus -e DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/xdg/bus -e HOST_DBUS=1 -e HOST_UID="$(id -u)" -e HOST_GID="$(id -g)")
  fi
  # The tray icon is handed to the host shell as a file path under $XDG_RUNTIME_DIR/tray-icon (/tmp/xdg in
  # the container), so the same path must exist on the host.
  mkdir -p /tmp/xdg/tray-icon
  GUI+=(-v /tmp/xdg/tray-icon:/tmp/xdg/tray-icon)
  start_opener
}

case "${1:-dev}" in
  image) podman build --network=host -t "$IMAGE" -f Containerfile . ;;
  test)  podman run "${ARGS[@]}" "$IMAGE" cargo test -p timetrack-core ;;
  dev)
    gui_args
    podman run "${ARGS[@]}" "${GUI[@]}" "$IMAGE" bash -c '
      npm install
      if [ -n "${HOST_DBUS:-}" ]; then
        exec unshare --user --map-user="$HOST_UID" --map-group="$HOST_GID" npm run tauri dev
      fi
      exec npm run tauri dev' ;;
  build)
    # Bundles land in the named volume; copy them to ./out
    mkdir -p out
    podman run "${ARGS[@]}" -v "$PWD/out":/out "$IMAGE" \
      bash -c 'npm install && npm run tauri build && cp -r /cache/target/release/bundle /out/ && cp /cache/target/release/timetrack /out/' ;;
  shell) gui_args; podman run "${ARGS[@]}" "${GUI[@]}" "$IMAGE" bash ;;
  desktop)
    # Per-user launcher so GNOME shows the app name and icon in the dock (window app id is "timetrack").
    mkdir -p ~/.local/share/applications ~/.local/share/icons
    cp src-tauri/icons/128x128.png ~/.local/share/icons/timetrack.png
    cat > ~/.local/share/applications/timetrack.desktop <<EOF
[Desktop Entry]
Type=Application
Name=Timetrack
Comment=Time tracking for Azure DevOps tickets
Exec=$PWD/dev.sh dev
Icon=$HOME/.local/share/icons/timetrack.png
Terminal=false
Categories=Office;
StartupWMClass=timetrack
EOF
    echo "Installed ~/.local/share/applications/timetrack.desktop" ;;
  *) echo "usage: $0 [image|test|dev|build|shell|desktop]"; exit 1 ;;
esac
