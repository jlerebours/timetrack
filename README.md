# Timetrack

Tauri desktop app to track time on Azure DevOps work items and local tasks.

- Sync work items assigned to you (WIQL), start/stop a timer (one at a time)
- Quick-add local-only tasks
- System tray: running timer next to the icon, start/stop from the menu
- Daily recap
- Manual "Push": adds unpushed time (hours) to `Microsoft.VSTS.Scheduling.CompletedWork`
- Data in SQLite (app data dir); the PAT is stored in the OS keyring

## Setup (podman, nothing installed on the host)

```
./dev.sh image   # build the toolchain image (once)
./dev.sh dev     # run the app (Wayland/X11 forwarded from the host)
./dev.sh test    # cargo test -p timetrack-core
./dev.sh build   # release binary + bundles into ./out
./dev.sh shell   # shell in the container
```

Cargo target, node_modules, keyring and app data live in named podman volumes.
The PAT is stored in a gnome-keyring inside the container (persisted in a volume).
In Settings, enter organization, project and a PAT with *Work Items: Read & write*.
The tray icon needs the host session bus (mounted by `dev.sh`) and, on GNOME, the AppIndicator extension.

## Tests

`./dev.sh test` (DB logic, recap, Azure payloads).

## Phone sync (optional, self-hosted)

The desktop stays the source of truth. It uploads a snapshot (tasks, running timer, todos, 14 days of entries)
to a small server every 10 s; the server serves a phone web app (PWA: timer, recap, todos) and queues commands
from the phone (start/stop, add task/todo) that the desktop applies, with the phone timestamps, on its next sync.

```sh
podman build -t timetrack-server -f crates/server/Containerfile .
podman run -d --name timetrack-server -p 8080:8080 -v timetrack-data:/data \
  -e TIMETRACK_TOKEN=$(openssl rand -hex 24) timetrack-server
```

Put it behind your HTTPS reverse proxy (the token is a bearer secret, never expose it over plain HTTP).
In the desktop Settings → *Phone sync*, enter the URL and token; on the phone open the URL, enter the token, then
“Add to home screen”. The phone keeps working with the PC off (commands queue up), but nothing is applied to
the desktop database until it is running again.

## Layout

- `crates/core`: SQLite storage + Azure DevOps client + sync protocol (no Tauri dependency)
- `crates/server`: sync server + phone web app

- `src-tauri`: Tauri shell (commands, tray, keyring)
- `ui`: React frontend
