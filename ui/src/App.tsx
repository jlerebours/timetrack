import { useCallback, useEffect, useRef, useState } from "react";
import {
  CalendarDays,
  Check,
  Clock,
  Download,
  ExternalLink,
  KanbanSquare,
  ListTodo,
  Minus,
  Play,
  Plus,
  RefreshCw,
  Search,
  Settings as SettingsIcon,
  Square,
  Timer,
  Upload,
  Users,
  X,
} from "lucide-react";
import { api, currentSlot, fmt, isTauri, openExternal, Slot, StateDef, Task, todayStr } from "./api";
import { DurationInput, parseDuration } from "./Duration";
import { Planning } from "./Planning";
import { Settings } from "./Settings";
import { Team } from "./Team";
import { Todos } from "./Todos";
import { CATEGORY_ORDER, categoryOf, useCurrent } from "./state";

type Tab = "board" | "todos" | "team" | "recap" | "settings";

const TABS: { id: Tab; label: string; icon: React.ReactNode }[] = [
  { id: "board", label: "Board", icon: <KanbanSquare size={15} /> },
  { id: "todos", label: "Todos", icon: <ListTodo size={15} /> },
  { id: "team", label: "Team", icon: <Users size={15} /> },
  { id: "recap", label: "Planning", icon: <CalendarDays size={15} /> },
  { id: "settings", label: "Settings", icon: <SettingsIcon size={15} /> },
];

export function Main() {
  const [tab, setTab] = useState<Tab>("board");
  const [newSignal, setNewSignal] = useState(0);
  useEffect(() => {
    if (!isTauri) return;
    const un = import("@tauri-apps/api/event").then(({ listen }) =>
      listen("new-task", () => (setTab("board"), setNewSignal((n) => n + 1))),
    );
    return () => void un.then((f) => f());
  }, []);
  return (
    <div className="main">
      <TitleBar tab={tab} setTab={setTab} />
      {tab === "board" && <Board newSignal={newSignal} />}
      {tab === "todos" && <Todos onPromoted={() => setTab("board")} />}
      {tab === "team" && <Team />}
      {tab === "recap" && <Planning />}
      {tab === "settings" && <Settings />}
    </div>
  );
}

function categoryRank(c: string | undefined) {
  const i = CATEGORY_ORDER.indexOf(c ?? "");
  return i === -1 ? CATEGORY_ORDER.length : i;
}

interface Column {
  key: string;
  title: string;
  category?: string;
  tasks: Task[];
}

/** Columns follow the Azure workflow (category, then state order); local tasks join the column of their category. */
function columnsOf(tasks: Task[], defs: StateDef[]): Column[] {
  const rank = new Map<string, [number, number, string]>();
  // Only the workflows of the item types actually on the board (searched tickets may add others).
  const types = new Set(tasks.map((t) => t.item_type).filter(Boolean));
  for (const d of defs) {
    if (types.size && !types.has(d.item_type)) continue;
    const r: [number, number, string] = [categoryRank(d.category), d.ord, d.category];
    const old = rank.get(d.name);
    if (!old || r[0] < old[0] || (r[0] === old[0] && r[1] < old[1])) rank.set(d.name, r);
  }
  const names = [...rank.keys()].sort(
    (a, b) => rank.get(a)![0] - rank.get(b)![0] || rank.get(a)![1] - rank.get(b)![1] || a.localeCompare(b),
  );
  const firstOf = (cat: string) => names.find((n) => rank.get(n)![2] === cat);
  const map = new Map<string, Task[]>(names.map((n) => [n, []]));
  for (const t of tasks) {
    let col = t.state || "Unknown";
    if (t.source === "local") {
      if (!rank.has(col)) {
        const cat = categoryOf(t, defs);
        col = (cat && firstOf(cat)) || localFallback(cat);
      }
    }
    map.set(col, [...(map.get(col) ?? []), t]);
  }
  return [...map.entries()]
    .map(([name, ts]) => ({ key: name, title: name, category: rank.get(name)?.[2] ?? localCat[name], tasks: ts }))
    .sort((a, b) => {
      const ka = rank.get(a.key) ?? [categoryRank(localCat[a.key]), 0];
      const kb = rank.get(b.key) ?? [categoryRank(localCat[b.key]), 0];
      return ka[0] - kb[0] || ka[1] - kb[1] || a.title.localeCompare(b.title);
    });
}

// Before any Azure sync there are no known states: fall back to the local names.
const localCat: Record<string, string> = { "To Do": "Proposed", Doing: "InProgress", Done: "Completed" };
const localFallback = (cat?: string) => Object.entries(localCat).find(([, c]) => c === cat)?.[0] ?? "To Do";

function TitleBar({ tab, setTab }: { tab: Tab; setTab: (t: Tab) => void }) {
  const win = () => import("@tauri-apps/api/window").then((m) => m.getCurrentWindow());
  const cur = useCurrent();
  const [update, setUpdate] = useState<{ version: string; install: () => Promise<void> } | null>(null);
  const [updating, setUpdating] = useState(false);
  useEffect(() => {
    if (!isTauri) return;
    const check = async () => {
      try {
        const { check } = await import("@tauri-apps/plugin-updater");
        const u = await check();
        if (u) {
          setUpdate({
            version: u.version,
            install: async () => {
              await u.downloadAndInstall();
              const { relaunch } = await import("@tauri-apps/plugin-process");
              await relaunch();
            },
          });
        }
      } catch {
        // offline or no release yet
      }
    };
    check();
    const id = setInterval(check, 6 * 3600 * 1000);
    return () => clearInterval(id);
  }, []);
  return (
    <header className="titlebar" data-tauri-drag-region>
      <span className="brand" data-tauri-drag-region>
        <Timer size={16} /> Timetrack
      </span>
      <nav className="tabs">
        {TABS.map((t) => (
          <button key={t.id} className={t.id === tab ? "active" : ""} onClick={() => setTab(t.id)}>
            {t.icon} <span className="tab-label">{t.label}</span>
          </button>
        ))}
      </nav>
      <span className="grow" data-tauri-drag-region />
      {cur && (
        <span className="now" data-tauri-drag-region title={cur.task.title}>
          <span className="dot" /> {fmt(cur.elapsed_seconds)}
        </span>
      )}
      {update && (
        <button
          className="primary update-btn"
          disabled={updating}
          title="Download the new version and restart"
          onClick={() => {
            setUpdating(true);
            update.install().catch(() => setUpdating(false));
          }}
        >
          <Download size={14} /> {updating ? "Updating…" : `Update ${update.version}`}
        </button>
      )}
      {isTauri && (
        <>
          <button className="icon" title="Minimize" onClick={() => win().then((w) => w.minimize())}>
            <Minus size={15} />
          </button>
          <button className="icon" title="Maximize / restore" onClick={() => win().then((w) => w.toggleMaximize())}>
            <Square size={13} />
          </button>
          <button className="icon close" title="Close to tray" onClick={() => win().then((w) => w.close())}>
            <X size={15} />
          </button>
        </>
      )}
    </header>
  );
}

function Board({ newSignal }: { newSignal: number }) {
  const addRef = useRef<HTMLInputElement>(null);
  const [startNew, setStartNew] = useState(false);
  useEffect(() => {
    if (newSignal > 0) {
      setStartNew(true);
      addRef.current?.focus();
    }
  }, [newSignal]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [title, setTitle] = useState("");
  const [msg, setMsg] = useState("");
  const [defs, setDefs] = useState<StateDef[]>([]);
  const [over, setOver] = useState<string | null>(null);
  const [closed, setClosed] = useState(7);
  const [busy, setBusy] = useState(false);
  const [logging, setLogging] = useState<number | null>(null);
  const [minutes, setMinutes] = useState("30");
  const [planning, setPlanning] = useState<number | null>(null);
  const [planDate, setPlanDate] = useState(todayStr());
  const [logDate, setLogDate] = useState(todayStr());
  const [logSlot, setLogSlot] = useState<Slot>(currentSlot());
  const [stopAt, setStopAt] = useState<string | null>(null);
  const [pushAsk, setPushAsk] = useState<number | null>(null);
  const [estAsk, setEstAsk] = useState<{ id: number; value: string; moveTo?: string } | null>(null);
  const [hits, setHits] = useState<Task[]>([]);
  const [activeCol, setActiveCol] = useState<string | null>(null);
  const cur = useCurrent();

  // Azure tickets matching the quick-add text, so they can be assigned to me.
  useEffect(() => {
    setHits([]);
    const q = title.trim();
    if (q.length < 2) return;
    const id = setTimeout(() => {
      api.searchAzure(q).then(setHits).catch(() => {});
    }, 400);
    return () => clearTimeout(id);
  }, [title]);

  const assignToMe = (t: Task) => {
    setTitle("");
    run(async () => {
      await api.assignItem(t.azure_id!, null);
      return api.syncAzure();
    }, () => `Assigned #${t.azure_id} to me`);
  };

  const refresh = useCallback(() => {
    api.boardStates().then(setDefs);
    return api.listTasks().then(setTasks);
  }, []);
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

  // Azure may require an Original Estimate before time can be logged; ask for it when missing.
  const pushTask = async (t: Task, estimate?: number) => {
    setBusy(true);
    try {
      const h = await api.pushTime(t.id, estimate);
      setMsg(`Pushed ${h}h to #${t.azure_id}`);
    } catch (err) {
      if (String(err).includes("ORIGINAL_ESTIMATE_REQUIRED")) {
        setMsg("");
        setEstAsk({ id: t.id, value: "" });
      } else setMsg(String(err));
    }
    await refresh();
    setBusy(false);
  };

  // Sync from Azure every time the Board is shown (the tab remounts), once Azure is configured.
  useEffect(() => {
    api.getConfig().then((c) => {
      setClosed(c.closed_days);
      if (c.has_pat && c.org && c.project) run(api.syncAzure, (n) => `Synced ${n} work items`);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const category = (t: Task) => categoryOf(t, defs);
  const move = async (id: number, state: string, estimate?: number) => {
    const t = tasks.find((x) => x.id === id);
    if (!t || t.state === state) return;
    const leaving = t.source === "azure" && category(t) === "InProgress";
    const target = defs.find((d) => d.item_type === t.item_type && d.name === state)?.category;
    setBusy(true);
    try {
      await api.moveTask(id, state, estimate);
      setMsg(`Moved ${t.source === "azure" ? `#${t.azure_id}` : "task"} to ${state}`);
      // Leaving "in progress": offer to push the tracked time so it doesn't stay behind.
      if (leaving && target && target !== "InProgress" && target !== "Proposed" && t.total_seconds - t.pushed_seconds >= 36) {
        setPushAsk(t.id);
      }
    } catch (err) {
      if (String(err).includes("ORIGINAL_ESTIMATE_REQUIRED")) {
        setMsg("");
        setEstAsk({ id, value: "", moveTo: state });
      } else setMsg(String(err));
    }
    await refresh();
    setBusy(false);
  };

  return (
    <section className="board-view">
      <form
        className="toolbar"
        onSubmit={(ev) => {
          ev.preventDefault();
          if (!title.trim()) return;
          const start = startNew;
          run(async () => {
            const t = await api.addLocalTask(title);
            if (start) await api.startTask(t.id);
          });
          setStartNew(false);
          setTitle("");
        }}
      >
        <div className="addbox">
          <Search size={15} />
          <input
            ref={addRef}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            enterKeyHint="done"
            placeholder={startNew ? "New local task to start now (Enter)…" : "Search Azure · Enter creates a local task"}
          />
          {title.trim() && (
            <button type="submit" className="icon" title="Create a local task with this title">
              <Plus size={15} />
            </button>
          )}
          {hits.length > 0 && (
            <div className="hits">
              {hits.slice(0, 8).map((t) => (
                <button key={t.id} type="button" className="pick-row" onClick={() => assignToMe(t)}>
                  <span>
                    #{t.azure_id} {t.title} {t.state && <small className="muted">[{t.state}]</small>}
                  </span>
                  <small>{t.context ? `${t.context} · ` : ""}Assign to me</small>
                </button>
              ))}
            </div>
          )}
        </div>
        <span className="grow" />
        <label className="closed-filter" title="Closed tickets to keep on the board">
        <span>Closed</span>
        <select
          disabled={busy}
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
              {d === 0 ? "all" : `${d}d`}
            </option>
          ))}
        </select>
        </label>
        <button type="button" disabled={busy} onClick={() => run(api.syncAzure, (n) => `Synced ${n} work items`)}>
          <RefreshCw size={14} className={busy ? "spin" : ""} /> Sync Azure
        </button>
      </form>
      {msg && <p className="msg">{msg}</p>}
      {(() => {
        const cols = columnsOf(tasks, defs);
        const shown = cols.find((c) => c.key === activeCol) ?? cols.find((c) => c.category === "InProgress") ?? cols[0];
        return (
          <>
            <div className="col-tabs">
              {cols.map((c) => (
                <button
                  key={c.key}
                  className={`col-tab cat-${c.category ?? "Unknown"} ${c.key === shown?.key ? "on" : ""}`}
                  onClick={() => setActiveCol(c.key)}
                >
                  {c.title} <small>{c.tasks.length}</small>
                </button>
              ))}
            </div>
      <div className="board">
        {cols.map((col) => (
          <div
            key={col.key}
            className={`column cat-${col.category ?? "Unknown"} ${over === col.key ? "over" : ""} ${col.key === shown?.key ? "active" : ""}`}
            onDragOver={(e) => (e.preventDefault(), setOver(col.key))}
            onDragLeave={() => setOver(null)}
            onDrop={(e) => {
              e.preventDefault();
              setOver(null);
              const t = tasks.find((x) => x.id === Number(e.dataTransfer.getData("text/plain")));
              if (!t) return;
              move(t.id, col.title);
            }}
          >
            <h4>
              {col.title} <small>{col.tasks.length}</small>
            </h4>
            <div className="cards">
              {col.tasks.map((t) => {
                const running = cur?.task.id === t.id;
                const unpushed = t.total_seconds - t.pushed_seconds;
                const cat = category(t);
                const canLog = cat && cat !== "Proposed";
                const canPush = unpushed >= 36 && cat && cat !== "Proposed";
                return (
                  <div
                    key={t.id}
                    className={`card ${t.source} ${running ? "running" : ""}`}
                    draggable
                    onDragStart={(e) => e.dataTransfer.setData("text/plain", String(t.id))}
                  >
                    {t.context && <div className="ctx">{t.context}</div>}
                    <div className="card-title">
                      {t.priority != null && <span className={`prio p${t.priority}`}>P{t.priority}</span>}
                      {t.item_type && <span className="badge type">{t.item_type}</span>}
                      {t.source === "azure" ? (
                        <a
                          className="idlink"
                          href={t.url ?? "#"}
                          title="Open in Azure DevOps"
                          onClick={(e) => (e.preventDefault(), t.url && openExternal(t.url))}
                        >
                          #{t.azure_id} <ExternalLink size={10} />
                        </a>
                      ) : (
                        <span className="badge local">local</span>
                      )}
                      <span className="title-text">{t.title}</span>
                    </div>
                    <div className="card-foot">
                      <span className="num">
                        {fmt(t.total_seconds + (running ? cur!.elapsed_seconds : 0))}
                      </span>
                      {running ? (
                        <>
                          <button className="icon stop" title="Stop timer" onClick={() => run(api.stopTimer)}>
                            <Square size={12} />
                          </button>
                          {stopAt === null ? (
                            <button
                              className="icon"
                              title="Stop at a past time (forgot to stop)"
                              onClick={() => setStopAt(new Date().toTimeString().slice(0, 5))}
                            >
                              <Clock size={12} />
                            </button>
                          ) : (
                            <>
                              <input type="time" value={stopAt} onChange={(e) => setStopAt(e.target.value)} />
                              <button
                                className="icon go"
                                title="Stop at this time"
                                onClick={() => {
                                  const [h, m] = stopAt.split(":").map(Number);
                                  const d = new Date();
                                  d.setHours(h, m, 0, 0);
                                  setStopAt(null);
                                  run(() => api.stopTimerAt(Math.floor(d.getTime() / 1000)));
                                }}
                              >
                                <Check size={12} />
                              </button>
                            </>
                          )}
                        </>
                      ) : (
                        (t.source === "local" || cat === "InProgress") && (
                          <button className="icon go" title="Start timer" onClick={() => run(() => api.startTask(t.id))}>
                            <Play size={12} />
                          </button>
                        )
                      )}
                      {canLog && (
                        <button
                          className="icon"
                          title="Log time manually without the timer"
                          onClick={() => (setMinutes("30"), setLogDate(todayStr()), setLogSlot(currentSlot()), setLogging(t.id))}
                        >
                          <Plus size={14} />
                          <Timer size={14} />
                        </button>
                      )}
                      {t.source === "azure" && (
                        <button
                          disabled={!canPush}
                          title={
                            !cat || cat === "Proposed"
                              ? "Time cannot be pushed while the ticket is still new"
                              : "Add unpushed time to CompletedWork"
                          }
                          onClick={() => pushTask(t)}
                        >
                          <Upload size={12} /> Push {unpushed >= 36 ? fmt(unpushed) : ""}
                        </button>
                      )}
                      {planning === t.id ? (
                        <form
                          className="inline"
                          onSubmit={(ev) => {
                            ev.preventDefault();
                            setPlanning(null);
                            run(() => api.addPlan(t.id, planDate, "AM"), () => `Planned on ${planDate}`);
                          }}
                        >
                          <input autoFocus type="date" value={planDate} onChange={(e) => setPlanDate(e.target.value)} />
                          <button type="submit" className="icon" title="Add to the todo">
                            <Check size={14} />
                          </button>
                          <button type="button" className="icon" title="Cancel" onClick={() => setPlanning(null)}>
                            <X size={14} />
                          </button>
                        </form>
                      ) : (
                        <button
                          className="icon"
                          title="Add to the planning todo"
                          onClick={() => (setPlanDate(todayStr()), setPlanning(t.id))}
                        >
                          <ListTodo size={14} />
                        </button>
                      )}
                      <select
                        className="move-select"
                        disabled={busy}
                        value=""
                        title="Move to another column"
                        onChange={(e) => e.target.value && move(t.id, e.target.value)}
                      >
                        <option value="">Move to…</option>
                        {cols.filter((c) => c.key !== col.key).map((c) => (
                          <option key={c.key} value={c.title}>
                            {c.title}
                          </option>
                        ))}
                      </select>
                      {t.source === "local" && !running && (
                        <button className="icon" title="Archive" onClick={() => run(() => api.archiveTask(t.id))}>
                          <X size={14} />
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
          </>
        );
      })()}
      {logging !== null && (
        <div className="overlay" onMouseDown={() => setLogging(null)}>
          <form
            className="dialog"
            onMouseDown={(ev) => ev.stopPropagation()}
            onKeyDown={(ev) => ev.key === "Escape" && setLogging(null)}
            onSubmit={(ev) => {
              ev.preventDefault();
              const m = parseDuration(minutes);
              const id = logging;
              setLogging(null);
              if (m > 0) run(() => api.addTime(id, m, logDate, logSlot), () => `Added ${m} min`);
            }}
          >
            <h4>Log time</h4>
            <small className="muted">{tasks.find((x) => x.id === logging)?.title}</small>
            <DurationInput value={minutes} onChange={setMinutes} />
            <div className="row">
              <input type="date" value={logDate} onChange={(e) => setLogDate(e.target.value)} />
              <button type="button" className={"chip" + (logSlot === "AM" ? " on" : "")} onClick={() => setLogSlot("AM")}>
                AM
              </button>
              <button type="button" className={"chip" + (logSlot === "PM" ? " on" : "")} onClick={() => setLogSlot("PM")}>
                PM
              </button>
            </div>
            <div className="row actions">
              <button type="button" onClick={() => setLogging(null)}>
                Cancel
              </button>
              <button type="submit" className="primary">
                Add
              </button>
            </div>
          </form>
        </div>
      )}
      {pushAsk !== null && (() => {
        const t = tasks.find((x) => x.id === pushAsk);
        if (!t) return null;
        return (
          <div className="overlay" onMouseDown={() => setPushAsk(null)}>
            <div className="dialog" onMouseDown={(ev) => ev.stopPropagation()}>
              <h4>Push time to Azure?</h4>
              <small className="muted">
                #{t.azure_id} {t.title}
              </small>
              <p>{fmt(t.total_seconds - t.pushed_seconds)} not pushed yet to CompletedWork.</p>
              <div className="row actions">
                <button onClick={() => setPushAsk(null)}>Later</button>
                <button
                  className="primary"
                  autoFocus
                  onClick={() => (setPushAsk(null), pushTask(t))}
                >
                  Push
                </button>
              </div>
            </div>
          </div>
        );
      })()}
      {estAsk && (() => {
        const t = tasks.find((x) => x.id === estAsk.id);
        if (!t) return null;
        const est = parseFloat(estAsk.value.replace(",", "."));
        const ok = est > 0;
        return (
          <div className="overlay" onMouseDown={() => setEstAsk(null)}>
            <form
              className="dialog"
              onMouseDown={(ev) => ev.stopPropagation()}
              onSubmit={(ev) => {
                ev.preventDefault();
                if (!ok) return;
                setEstAsk(null);
                if (estAsk.moveTo) move(t.id, estAsk.moveTo, est);
                else pushTask(t, est);
              }}
            >
              <h4>Original Estimate required</h4>
              <small className="muted">
                #{t.azure_id} {t.title}
              </small>
              <p>Azure requires an Original Estimate on this ticket. Hours:</p>
              <input
                autoFocus
                type="number"
                min="0"
                step="0.25"
                value={estAsk.value}
                onChange={(ev) => setEstAsk({ ...estAsk, value: ev.target.value })}
              />
              <div className="row actions">
                <button type="button" onClick={() => setEstAsk(null)}>Cancel</button>
                <button className="primary" disabled={!ok}>                {estAsk.moveTo ? "Set & move" : "Set & push"}</button>
              </div>
            </form>
          </div>
        );
      })()}
    </section>
  );
}
