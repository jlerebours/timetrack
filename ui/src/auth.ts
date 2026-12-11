import { User, UserManager, WebStorageStateStore } from "oidc-client-ts";
import { isTauri, setConnection, setRefresher } from "./api";

const SERVER_KEY = "timetrack-server-url";

/** Server base URL: remembered by the desktop shell, same origin for the web/PWA build. */
export const getServerUrl = () => (isTauri ? (localStorage.getItem(SERVER_KEY) ?? "") : "");
export const setServerUrl = (u: string) => localStorage.setItem(SERVER_KEY, u.trim().replace(/\/+$/, ""));

let manager: UserManager | null = null;

async function persist(base: string, u: User) {
  await setConnection({ url: base, token: u.access_token });
}

/** Builds the OIDC client from the provider the server advertises (public client, code + PKCE). */
export async function initAuth(base: string): Promise<UserManager> {
  let res: Response;
  try {
    res = await fetch(`${base}/api/auth/config`);
  } catch {
    throw new Error("server unreachable");
  }
  if (!res.ok) throw new Error(`auth config: HTTP ${res.status}`);
  const cfg = (await res.json()) as { issuer: string; clientId: string };
  manager = new UserManager({
    authority: cfg.issuer,
    client_id: cfg.clientId,
    redirect_uri: `${location.origin}/`,
    response_type: "code",
    scope: "openid profile email offline_access",
    userStore: new WebStorageStateStore({ store: window.localStorage }),
    // Refresh tokens renew the short-lived access token in the background: no re-login.
    automaticSilentRenew: true,
    accessTokenExpiringNotificationTimeInSeconds: 120,
  });
  // Keep the stored token (and the desktop tray's copy) fresh.
  manager.events.addUserLoaded((u) => void persist(base, u));
  setRefresher(async () => {
    const u = await manager!.signinSilent();
    if (!u) throw new Error("session expired");
    await persist(base, u);
  });
  return manager;
}

/** Completes the redirect back from the provider, or restores/refreshes the saved session. */
export async function currentUser(m: UserManager, base: string): Promise<User | null> {
  const q = new URLSearchParams(location.search);
  let user: User | null = null;
  if (q.has("code") && q.has("state")) {
    try {
      user = (await m.signinCallback()) ?? null;
    } finally {
      history.replaceState(null, "", location.pathname);
    }
  } else {
    user = await m.getUser();
    if (user?.expired) {
      try {
        user = (await m.signinSilent()) ?? null;
      } catch {
        user = null;
      }
    }
  }
  if (user) await persist(base, user);
  return user;
}

export async function signOut() {
  if (manager) await manager.removeUser();
  await setConnection(null);
  if (isTauri) localStorage.removeItem(SERVER_KEY);
}
