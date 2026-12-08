import { useCallback, useEffect, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api, fmt, Task } from "./api";
import { useCurrent } from "./Compact";
import { CalendarRecap } from "./CalendarRecap";
import { Settings } from "./Settings";

type Tab = "board" | "recap" | "settings";

export function Main() {
  const [tab, setTab] = useState<Tab>("board");
  return (
    <div className="main">
      <nav>
        {(["board", "recap", "settings"] as Tab[]).map((t) => (
          <button key={t} className={t === tab ? "active" : ""} onClick={() => setTab(t)}>
            {t}
          </button>
        ))}
      </nav>
      {tab === "board" && <Board />}
      {tab === "recap" && <CalendarRecap />}
      {tab === "settings" && <Settings />}
    </div>
  );
}

const LOCAL = "Local";
const STATE_ORDER = ["new", "to do", "proposed", "approved", "active", "in progress", "doing", "committed", "resolved", "review", "done", "closed"];

function columnsOf(tasks: Task[]): [string, Task[]][] {
  const map = new Map<string, Task[]>();
  for (const t of tasks) {
    const col = t.source === "local" ? LOCAL : t.state || "Unknown";
    map.set(col, [...(map.get(col) ?? []), t]);
  }
  const rank = (c: string) => {
    if (c === LOCAL) return -1;
    const i = STATE_ORDER.indexOf(c.toLowerCase());
    return i === -1 ? STATE_ORDER.length : i;
  };
  return [...map.entries()].sort((a, b) => rank(a[0]) - rank(b[0]) || a[0].localeCompare(b[0]));
}

function Board() {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [title, setTitle] = useState("");
  const [msg, setMsg] = useState("");
  const cur = useCurrent();

  const refresh = useCallback(() => api.listTasks().then(setTasks), []);
  // Refresh on timer changes so per-task totals stay current.
  useEffect(() => {
    refresh();
  }, [refresh, cur?.task.id]);

  const run = async (fn: () => Promise<unknown>, ok?: (r: any) => string) => {
    try {
      const r = await fn();
      setMsg(ok ? ok(r) : "");
    } catch (e) {
      setMsg(String(e));
    }
    refresh();
  };

  return (
    <section>
      <form
        onSubmit={(ev) => {
          ev.preventDefault();
          if (!title.trim()) return;
          run(() => api.addLocalTask(title));
          setTitle("");
        }}
      >
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Quick add a local task…"
        />
        <button type="submit">Add</button>
        <button type="button" onClick={() => run(api.syncAzure, (n) => `Synced ${n} work items`)}>
          Sync Azure
        </button>
      </form>
      {msg && <p className="msg">{msg}</p>}
      <div className="board">
        {columnsOf(tasks).map(([col, items]) => (
          <div key={col} className="column">
            <h4>
              {col} <small>{items.length}</small>
            </h4>
            {items.map((t) => {
              const running = cur?.task.id === t.id;
              const unpushed = t.total_seconds - t.pushed_seconds;
              return (
                <div key={t.id} className={`card ${running ? "running" : ""}`}>
                  <div>
                    <span className={`badge ${t.source}`}>
                      {t.source === "azure" ? `#${t.azure_id}` : "local"}
                    </span>{" "}
                    {t.url ? (
                      <a href="#" onClick={(e) => (e.preventDefault(), openUrl(t.url!))}>
                        {t.title}
                      </a>
                    ) : (
                      t.title
                    )}
                  </div>
                  <div className="card-foot">
                    <span className="num">
                      {fmt(t.total_seconds + (running ? cur!.elapsed_seconds : 0))}
                    </span>
                    {running ? (
                      <button onClick={() => run(api.stopTimer)}>Stop</button>
                    ) : (
                      <button onClick={() => run(() => api.startTask(t.id))}>Start</button>
                    )}
                    {t.source === "azure" && (
                      <button
                        disabled={unpushed < 36}
                        title="Add unpushed time to CompletedWork"
                        onClick={() =>
                          run(() => api.pushTime(t.id), (h) => `Pushed ${h}h to #${t.azure_id}`)
                        }
                      >
                        Push {unpushed >= 36 ? fmt(unpushed) : ""}
                      </button>
                    )}
                    {t.source === "local" && !running && (
                      <button title="Archive" onClick={() => run(() => api.archiveTask(t.id))}>
                        ✕
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </section>
  );
}
