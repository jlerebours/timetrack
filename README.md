# Timetrack

Tauri desktop app to track time on Azure DevOps work items and local tasks.

- Sync work items assigned to you (WIQL), start/stop a timer (one at a time)
- Quick-add local-only tasks
- System tray: running timer next to the icon, start/stop from the menu
- Daily recap
- Manual "Push": adds unpushed time (hours) to `Microsoft.VSTS.Scheduling.CompletedWork`
- Data in SQLite on the server; the PAT is stored server-side (see Server below)

## Setup (podman, nothing installed on the host)

```
./dev.sh image   # build the toolchain image (once)
./dev.sh dev     # run the app (Wayland/X11 forwarded from the host)
./dev.sh test    # cargo test -p timetrack-core
./dev.sh build   # release binary + bundles into ./out
./dev.sh shell   # shell in the container
```

Cargo target and node_modules live in named podman volumes.
The desktop app needs a running server (see below). In Settings, enter organization, project and a PAT with *Work Items: Read & write*.
The tray icon needs the host session bus (mounted by `dev.sh`) and, on GNOME, the AppIndicator extension.

## Tests

`./dev.sh test` (DB logic, recap, Azure payloads).

## Server (holds the data; desktop and phone are clients)

The server owns the SQLite database, the Azure DevOps PAT and the calendar link, and serves the web UI. The desktop
app is a thin window (+ tray) on it; the phone uses the same UI as a PWA with full parity.

```sh
podman build -t timetrack-server -f crates/server/Containerfile .
podman run -d --name timetrack-server -p 8080:8080 -v timetrack-data:/data \
  -e OIDC_ISSUER=https://authentik.example.com/application/o/timetrack/ -e OIDC_CLIENT_ID=<client id> timetrack-server
```

Authentication is OIDC (tested with Authentik): the server only validates the provider's access tokens (RS256, issuer,
audience, expiry) against its JWKS; it never sees a password. Create a **public** OAuth2 client (code + PKCE) with the
scopes `openid profile email offline_access` and the redirect URIs `https://<server>/` (web/PWA) and
`http://localhost:14201/` (desktop; the app serves its UI there because providers reject `tauri://` redirects). Restrict who may sign in with a policy on the provider's application: any user the
provider lets in gets full access, including the stored PAT. A refresh token renews the short-lived access token in the
background, so sessions are not interrupted.

Put it behind your HTTPS reverse proxy, never expose it over plain HTTP. Open the URL in the phone browser, sign in,
then "Add to home screen". In the desktop app, enter the server URL on first launch and sign in in the window; the tray
receives the renewed access token from the window (stored in `connection.json`, mode 0600), so the app must stay
running (the window hides to the tray).

Migration from the standalone version: copy the old `timetrack.db` (desktop app data dir) to the data volume as
`timetrack.db` before the first start, then re-enter the PAT and calendar link in Settings (they are now stored on
the server, not in the OS keyring). The server has no offline mode: the clients need to reach it.

### Prebuilt image (GitHub Actions)

`.github/workflows/server-image.yml` builds the server image and pushes it to
`ghcr.io/jlerebours/timetrack-server:latest` (also tagged with the commit SHA). The repo is private, so the package
is too: log in once on the homelab with a GitHub PAT that has `read:packages`, then pull instead of building:

```sh
echo "$GH_PAT" | podman login ghcr.io -u jlerebours --password-stdin
podman run -d --name timetrack-server --restart=always -p 8080:8080 -v timetrack-data:/data \
  -e OIDC_ISSUER=<issuer> -e OIDC_CLIENT_ID=<client id> ghcr.io/jlerebours/timetrack-server:latest
# update: podman pull ghcr.io/jlerebours/timetrack-server:latest, then recreate the container
```

### Desktop app (tray)

The tray needs the native Tauri app. The GitHub Actions workflow `.github/workflows/desktop.yml` builds the AppImage
and publishes it as a GitHub release (on pushes touching `src-tauri/` or `ui/`, or manually from the Actions tab).
Settings → “Desktop app (tray)” links to the latest release. Then `chmod +x Timetrack*.AppImage && ./Timetrack*.AppImage`
and enter the server URL and token.

**Auto-update**: the app checks `releases/latest/download/latest.json` (public repo required) at startup and every
6 h; when a newer signed build exists, an “Update vX” button appears in the title bar and replaces the AppImage in
place, then restarts. One-time setup: add the repo secret `TAURI_SIGNING_PRIVATE_KEY` (the private key generated with
`npx tauri signer generate`; the matching public key is in `src-tauri/tauri.conf.json`). CI stamps the version as
`0.1.<run number>`. The AppImage must be writable by you (keep it in e.g. `~/Applications`).

## Layout

- `crates/core`: SQLite storage + Azure DevOps client (no Tauri dependency)
- `crates/server`: HTTP server (`POST /api/rpc/<command>`, bearer token) serving the built UI
- `src-tauri`: desktop shell (window + tray calling the server)
- `ui`: React frontend (browser PWA and desktop window)
