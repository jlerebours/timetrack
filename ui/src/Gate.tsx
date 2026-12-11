import { useEffect, useState } from "react";
import type { UserManager } from "oidc-client-ts";
import { isTauri, loadTimezone } from "./api";
import { currentUser, getServerUrl, initAuth, setServerUrl } from "./auth";
import { Main } from "./App";

type Phase = "checking" | "server" | "login" | "ready";

/** Shows the app once an OIDC session exists; otherwise redirects to the provider's login. */
export function Gate() {
  const [phase, setPhase] = useState<Phase>("checking");
  const [url, setUrl] = useState(localStorage.getItem("timetrack-server-url") ?? "");
  const [err, setErr] = useState("");
  const [mgr, setMgr] = useState<UserManager | null>(null);
  const [version, setVersion] = useState("");
  useEffect(() => {
    if (isTauri) import("@tauri-apps/api/app").then((m) => m.getVersion()).then(setVersion).catch(() => {});
  }, []);

  const start = async () => {
    setErr("");
    setPhase("checking");
    // The webview storage can be wiped (AppImage updates); the shell keeps the server URL.
    if (isTauri && !getServerUrl()) {
      const { invoke } = await import("@tauri-apps/api/core");
      const c = await invoke<{ url: string }>("get_connection").catch(() => null);
      if (c?.url) setServerUrl(c.url);
    }
    const base = getServerUrl();
    if (isTauri && !base) return setPhase("server");
    try {
      const m = await initAuth(base);
      setMgr(m);
      const user = await currentUser(m, base);
      if (!user) {
        // First visit: go straight to the provider; a failed attempt shows the button instead.
        if (!sessionStorage.getItem("timetrack-login-tried")) {
          sessionStorage.setItem("timetrack-login-tried", "1");
          return void (await m.signinRedirect());
        }
        return setPhase("login");
      }
      sessionStorage.removeItem("timetrack-login-tried");
      await loadTimezone();
      setPhase("ready");
    } catch (e) {
      setErr(String(e instanceof Error ? e.message : e));
      setPhase("login");
    }
  };

  useEffect(() => {
    void start();
  }, []);

  const saveServer = () => {
    if (!url.trim()) return;
    setServerUrl(url);
    void start();
  };

  if (phase === "checking") return <div className="login">Connecting…</div>;
  if (phase === "ready") return <Main />;
  return (
    <div className="login">
      <h2>Timetrack</h2>
      {phase === "server" && (
        <>
          <input
            className="wide"
            value={url}
            placeholder="https://timetrack.example.com"
            onChange={(e) => setUrl(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && saveServer()}
          />
          <button onClick={saveServer}>Continue</button>
        </>
      )}
      {phase === "login" && (
        <>
          <button
            onClick={() => {
              sessionStorage.removeItem("timetrack-login-tried");
              void (mgr ? mgr.signinRedirect() : start());
            }}
          >
            Sign in
          </button>
          {isTauri && (
            <p>
              <button
                onClick={() => {
                  localStorage.removeItem("timetrack-server-url");
                  setPhase("server");
                }}
              >
                Change server
              </button>
            </p>
          )}
        </>
      )}
      {err && <p className="msg">{err}</p>}
      <p className="muted">{version && `v${version}`}</p>
    </div>
  );
}
