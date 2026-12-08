# Timetrack

Tauri desktop app to track time on Azure DevOps work items and local tasks.

- Sync work items assigned to you (WIQL), start/stop a timer (one at a time)
- Quick-add local-only tasks
- Always-on-top compact window (current task + elapsed), system tray menu
- Daily recap
- Manual "Push": adds unpushed time (hours) to `Microsoft.VSTS.Scheduling.CompletedWork`
- Data in SQLite (app data dir); the PAT is stored in the OS keyring

## Setup

1. Install Rust and the [Tauri prerequisites](https://tauri.app/start/prerequisites/)
   (Linux: `libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev libdbus-1-dev`).
2. `npm install`
3. `npm run tauri dev`
4. In Settings, enter organization, project and a PAT with *Work Items: Read & write*.

## Tests

`cargo test -p timetrack-core` (DB logic, recap, Azure payloads).

## Layout

- `crates/core`: SQLite storage + Azure DevOps client (no Tauri dependency)
- `src-tauri`: Tauri shell (commands, tray, keyring)
- `ui`: React frontend (`?view=compact` is the compact window)
