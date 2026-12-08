# Timetrack

Tauri desktop app to track time on Azure DevOps work items and local tasks.

- Sync work items assigned to you (WIQL), start/stop a timer (one at a time)
- Quick-add local-only tasks
- Always-on-top compact window (current task + elapsed), system tray menu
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
The system tray icon may not show inside the container; the compact window can be toggled from the main window's session.

## Tests

`./dev.sh test` (DB logic, recap, Azure payloads).

## Layout

- `crates/core`: SQLite storage + Azure DevOps client (no Tauri dependency)
- `src-tauri`: Tauri shell (commands, tray, keyring)
- `ui`: React frontend (`?view=compact` is the compact window)
