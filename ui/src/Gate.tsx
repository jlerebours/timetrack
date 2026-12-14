import { useEffect, useState } from "react";
import { checkConnection, getConnection, isTauri, loadTimezone, setConnection } from "./api";
import { Main } from "./App";

type Phase = "checking" | "login" | "ready";

/** Shows the app once the saved server/token pair works; otherwise asks for them. */
export function Gate() {
  const [phase, setPhase] = useState<Phase>("checking");
  const [url, setUrl] = useState(localStorage.getItem("timetrack-last-url") ?? "");
  const [token, setToken] = useState("");
  const [err, setErr] = useState("");
  const [version, setVersion] = useState("");
  useEffect(() => {
    if (isTauri) import("@tauri-apps/api/app").then((m) => m.getVersion()).then(setVersion).catch(() => {});
  }, []);

  useEffect(() => {
    (async () => {
      let saved = getConnection();
      // The webview storage can be wiped (AppImage updates); the shell keeps its own copy.
      if (!saved && isTauri) {
        const { invoke } = await import("@tauri-apps/api/core");
        const c = await invoke<{ url: string; token: string }>("get_connection").catch(() => null);
        if (c?.url && c.token) {
          localStorage.setItem("timetrack-connection", JSON.stringify(c));
          saved = c;
        }
      }
      if (!saved) return setPhase("login");
      // Re-announce to the shell so the tray keeps working after restarts.
      await setConnection(saved)
        .then(() => loadTimezone())
        .then(() => setPhase("ready"))
        .catch((e) => {
          setErr(String(e instanceof Error ? e.message : e));
          setPhase("login");
        });
    })();
  }, []);

  const connect = async () => {
    const c = { url: isTauri ? url.trim() : "", token: token.trim() };
    try {
      await checkConnection(c);
      localStorage.setItem("timetrack-last-url", c.url);
      await setConnection(c);
      await loadTimezone();
      setPhase("ready");
    } catch (e) {
      setErr(String(e instanceof Error ? e.message : e));
    }
  };

  if (phase === "checking") return <div className="login">Connecting…</div>;
  if (phase === "ready") return <Main />;
  return (
    <div className="login">
      <h2>Timetrack</h2>
      {isTauri && (
        <input
          className="wide"
          value={url}
          placeholder="https://timetrack.example.com"
          onChange={(e) => setUrl(e.target.value)}
        />
      )}
      <input
        className="wide"
        type="password"
        value={token}
        placeholder="server token"
        onChange={(e) => setToken(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && connect()}
      />
      <button onClick={connect}>Connect</button>
      {err && <p className="msg">{err}</p>}
      <p className="muted">{version && `v${version}`}</p>
    </div>
  );
}
