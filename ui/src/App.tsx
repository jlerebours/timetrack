import { useCallback, useEffect, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { api, fmt, StateDef, Task } from "./api";
import { useCurrent } from "./Compact";
import { CalendarRecap } from "./CalendarRecap";
import { Settings } from "./Settings";

type Tab = "board" | "recap" | "settings";

export function Main() {
  const [tab, setTab] = useState<Tab>("board");
  return (
    <div className="main">
      <TitleBar tab={tab} setTab={setTab} />
      {tab === "board" && <Board />}
      {tab === "recap" && <CalendarRecap />}
      {tab === "settings" && <Settings />}
    </div>
  );
}

const LOCAL = "Local";
const CATEGORY_ORDER = ["Proposed", "InProgress", "Resolved", "Completed"];

function categoryRank(c: string | undefined) {
  const i = CATEGORY_ORDER.indexOf(c ?? "");
  return i === -1 ? CATEGORY_ORDER.length : i;
}

/** Columns follow the Azure workflow: category order, then state order; Local first. */
function columnsOf(tasks: Task[], defs: StateDef[]): [string, Task[]][] {
  const rank = new Map<string, [number, number]>();
  for (const d of defs) {
    const r: [number, number] = [categoryRank(d.category), d.ord];
    const old = rank.get(d.name);
    if (!old || r[0] < old[0] || (r[0] === old[0] && r[1] < old[1])) rank.set(d.name, r);
  }
  const map = new Map<string, Task[]>();
  for (const d of rank.keys()) map.set(d, []);
  for (const t of tasks) {
    const col = t.source === "local" ? LOCAL : t.state || "Unknown";
    map.set(col, [...(map.get(col) ?? []), t]);
  }
  const key = (c: string): [number, number] =>
    c === LOCAL ? [-1, 0] : rank.get(c) ?? [CATEGORY_ORDER.length, 0];
  return [...map.entries()].sort((a, b) => {
    const ka = key(a[0]);
    const kb = key(b[0]);
    return ka[0] - kb[0] || ka[1] - kb[1] || a[0].localeCompare(b[0]);
  });
}

function TitleBar({ tab, setTab }: { tab: Tab; setTab: (t: Tab) => void }) {
  const w = getCurrentWindow();
  return (
    <header className="titlebar" data-tauri-drag-region>
      <nav>
        {(["board", "recap", "settings"] as Tab[]).map((t) => (
          <button key={t} className={t === tab ? "active" : ""} onClick={() => setTab(t)}>
            {t}
          </button>
        ))}
      </nav>
      <span className="grow" data-tauri-drag-region />
      <button title="Show/hide the compact timer" onClick={() => api.toggleWindow("compact")}>
        ⧉ Compact
      </button>
      <button title="Minimize" onClick={() => w.minimize()}>
        –
      </button>
      <button title="Maximize / restore" onClick={() => w.toggleMaximize()}>
        ▢
      </button>
      <button title="Quit" className="close" onClick={() => w.close()}>
        ✕
      </button>
    </header>
  );
}

function Board() {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [title, setTitle] = useState("");
  const [msg, setMsg] = useState("");
  const [defs, setDefs] = useState<StateDef[]>([]);
  const [over, setOver] = useState<string | null>(null);
  const [closed, setClosed] = useState(7);
  const [busy, setBusy] = useState(false);
  const [logging, setLogging] = useState<number | null>(null);
  const [minutes, setMinutes] = useState("30");
  useEffect(() => {
    api.getConfig().then((c) => setClosed(c.closed_days));
  }, []);
  const cur = useCurrent();

  const refresh = useCallback(() => {
    api.boardStates().then(setDefs);
    return api.listTasks().then(setTasks);
  }, []);
  const stateNames = (t: Task) =>
    defs.filter((d) => d.item_type === t.item_type).sort((a, b) => a.ord - b.ord).map((d) => d.name);
  const category = (t: Task) =>
    defs.find((d) => d.item_type === t.item_type && d.name === t.state)?.category;
  const move = (id: number, state: string) => {
    const t = tasks.find((x) => x.id === id);
    if (t && t.source === "azure" && t.state !== state)
      run(() => api.moveTask(id, state), () => `Moved #${t.azure_id} to ${state}`);
  };
  // Refresh on timer changes so per-task totals stay current.
  useEffect(() => {
    refresh();
  }, [refresh, cur?.task.id]);

  const run = async (fn: () => Promise<unknown>, ok?: (r: any) => string) => {
    setBusy(true);
    try {
      const r = await fn();
      setMsg(ok ? ok(r) : "");
    } catch (e) {
      setMsg(String(e));
    }
    await refresh();
    setBusy(false);
  };

  return (
    <section className="board-view">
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
        <select
          disabled={busy}
          title="Closed tickets to keep on the board"
          value={closed}
          onChange={(e) =>
            run(async () => {
              const d = Number(e.target.value);
              setClosed(d);
              await api.setClosedDays(d);
              return api.syncAzure();
            }, (n) => `Synced ${n} work items`)
          }
        >
          {[...new Set([1, 7, 14, 30, 0, closed])].sort((a, b) => (a || 1e9) - (b || 1e9)).map((d) => (
            <option key={d} value={d}>
              {d === 0 ? "closed: all" : `closed: ${d}d`}
            </option>
          ))}
        </select>
        <button type="button" disabled={busy} onClick={() => run(api.syncAzure, (n) => `Synced ${n} work items`)}>
          Sync Azure
        </button>
        {busy && <span className="spinner" title="Working…" />}
      </form>
      {msg && <p className="msg">{msg}</p>}
      <div className="board">
        {columnsOf(tasks, defs).map(([col, items]) => (
          <div
            key={col}
            className={`column ${over === col ? "over" : ""}`}
            onDragOver={(e) => (e.preventDefault(), setOver(col))}
            onDragLeave={() => setOver(null)}
            onDrop={(e) => {
              e.preventDefault();
              setOver(null);
              const id = Number(e.dataTransfer.getData("text/plain"));
              if (id && col !== LOCAL) move(id, col);
            }}
          >
            <h4>
              {col} <small>{items.length}</small>
            </h4>
            <div className="cards">
            {items.map((t) => {
              const running = cur?.task.id === t.id;
              const unpushed = t.total_seconds - t.pushed_seconds;
              return (
                <div
                  key={t.id}
                  className={`card ${running ? "running" : ""}`}
                  draggable={t.source === "azure"}
                  onDragStart={(e) => e.dataTransfer.setData("text/plain", String(t.id))}
                >
                  {t.context && <div className="ctx">{t.context}</div>}
                  <div>
                    {t.priority != null && <span className={`prio p${t.priority}`}>P{t.priority}</span>}{" "}
                    {t.item_type && <span className="badge type">{t.item_type}</span>}{" "}
                    <span
                      className={`badge ${t.source}`}
                      title={t.url ? "Open in Azure DevOps" : undefined}
                      style={t.url ? { cursor: "pointer" } : undefined}
                      onClick={() => t.url && openUrl(t.url)}
                    >
                      {t.source === "azure" ? `#${t.azure_id}` : "local"}
                    </span>{" "}
                    {t.url ? (
                      <a href="#" title="Open in Azure DevOps" onClick={(e) => (e.preventDefault(), openUrl(t.url!))}>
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
                      (t.source === "local" || category(t) === "InProgress") && (
                        <button onClick={() => run(() => api.startTask(t.id))}>Start</button>
                      )
                    )}
                    {(t.source === "local" || (category(t) && category(t) !== "Proposed")) && (
                      logging === t.id ? (
                        <form
                          onSubmit={(ev) => {
                            ev.preventDefault();
                            const m = Math.round(Number(minutes));
                            setLogging(null);
                            if (m > 0) run(() => api.addTime(t.id, m), () => `Added ${m} min`);
                          }}
                        >
                          <input
                            autoFocus
                            type="number"
                            min={1}
                            style={{ width: 60, minWidth: 0 }}
                            value={minutes}
                            onChange={(e) => setMinutes(e.target.value)}
                            onKeyDown={(e) => e.key === "Escape" && setLogging(null)}
                          />
                          min <button type="submit">OK</button>
                          <button type="button" title="Cancel" onClick={() => setLogging(null)}>
                            ✕
                          </button>
                        </form>
                      ) : (
                        <button
                          title="Log time manually without the timer"
                          onClick={() => (setMinutes("30"), setLogging(t.id))}
                        >
                          +⏱
                        </button>
                      )
                    )}
                    {t.source === "azure" && (
                      <select
                        value={t.state ?? ""}
                        title="Change the Azure state"
                        onChange={(e) => move(t.id, e.target.value)}
                      >
                        {[...new Set([t.state ?? "", ...stateNames(t)])].map((n) => (
                          <option key={n}>{n}</option>
                        ))}
                      </select>
                    )}
                    {t.source === "azure" && (
                      <button
                        disabled={unpushed < 36 || !category(t) || category(t) === "Proposed"}
                        title={
                          !category(t) || category(t) === "Proposed"
                            ? "Time cannot be pushed while the ticket is still new"
                            : "Add unpushed time to CompletedWork"
                        }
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
          </div>
        ))}
      </div>
    </section>
  );
}
