import { useCallback, useEffect, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  CalendarDays,
  Check,
  ExternalLink,
  KanbanSquare,
  Minus,
  PictureInPicture2,
  Play,
  Plus,
  RefreshCw,
  Settings as SettingsIcon,
  Square,
  StickyNote,
  Timer,
  Upload,
  Users,
  X,
} from "lucide-react";
import { api, fmt, StateDef, Task } from "./api";
import { useCurrent } from "./Compact";
import { CalendarRecap } from "./CalendarRecap";
import { Settings } from "./Settings";
import { Team } from "./Team";
import { CATEGORY_ORDER, categoryOf, LOCAL_STATES } from "./state";

type Tab = "board" | "team" | "recap" | "settings";

const TABS: { id: Tab; label: string; icon: React.ReactNode }[] = [
  { id: "board", label: "Board", icon: <KanbanSquare size={15} /> },
  { id: "team", label: "Team", icon: <Users size={15} /> },
  { id: "recap", label: "Recap", icon: <CalendarDays size={15} /> },
  { id: "settings", label: "Settings", icon: <SettingsIcon size={15} /> },
];

export function Main() {
  const [tab, setTab] = useState<Tab>("board");
  return (
    <div className="main">
      <TitleBar tab={tab} setTab={setTab} />
      {tab === "board" && <Board />}
      {tab === "team" && <Team />}
      {tab === "recap" && <CalendarRecap />}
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
  for (const d of defs) {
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
      const cat = categoryOf(t, defs);
      col = (cat && firstOf(cat)) || localFallback(cat);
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

/** Local status matching the category of the column a card is dropped on. */
const localStateFor = (cat?: string) => localFallback(cat);

function TitleBar({ tab, setTab }: { tab: Tab; setTab: (t: Tab) => void }) {
  const w = getCurrentWindow();
  const cur = useCurrent();
  return (
    <header className="titlebar" data-tauri-drag-region>
      <span className="brand" data-tauri-drag-region>
        <Timer size={16} /> Timetrack
      </span>
      <nav className="tabs">
        {TABS.map((t) => (
          <button key={t.id} className={t.id === tab ? "active" : ""} onClick={() => setTab(t.id)}>
            {t.icon} {t.label}
          </button>
        ))}
      </nav>
      <span className="grow" data-tauri-drag-region />
      {cur && (
        <span className="now" data-tauri-drag-region title={cur.task.title}>
          <span className="dot" /> {fmt(cur.elapsed_seconds)}
        </span>
      )}
      <button className="icon" title="Show/hide the compact timer" onClick={() => api.toggleWindow("compact")}>
        <PictureInPicture2 size={15} />
      </button>
      <button className="icon" title="Minimize" onClick={() => w.minimize()}>
        <Minus size={15} />
      </button>
      <button className="icon" title="Maximize / restore" onClick={() => w.toggleMaximize()}>
        <Square size={13} />
      </button>
      <button className="icon close" title="Quit" onClick={() => w.close()}>
        <X size={15} />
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

  const stateNames = (t: Task) =>
    t.source === "local"
      ? LOCAL_STATES
      : defs.filter((d) => d.item_type === t.item_type).sort((a, b) => a.ord - b.ord).map((d) => d.name);
  const category = (t: Task) => categoryOf(t, defs);
  const move = (id: number, state: string) => {
    const t = tasks.find((x) => x.id === id);
    if (!t || t.state === state) return;
    run(() => api.moveTask(id, state), () => `Moved ${t.source === "azure" ? `#${t.azure_id}` : "task"} to ${state}`);
  };

  return (
    <section className="board-view">
      <form
        className="toolbar"
        onSubmit={(ev) => {
          ev.preventDefault();
          if (!title.trim()) return;
          run(() => api.addLocalTask(title));
          setTitle("");
        }}
      >
        <div className="addbox">
          <StickyNote size={15} />
          <input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Quick add a local task…"
          />
          <button type="submit" className="primary" title="Add local task">
            <Plus size={15} /> Add
          </button>
        </div>
        <span className="grow" />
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
          <RefreshCw size={14} className={busy ? "spin" : ""} /> Sync Azure
        </button>
      </form>
      {msg && <p className="msg">{msg}</p>}
      <div className="board">
        {columnsOf(tasks, defs).map((col) => (
          <div
            key={col.key}
            className={`column cat-${col.category ?? "Unknown"} ${over === col.key ? "over" : ""}`}
            onDragOver={(e) => (e.preventDefault(), setOver(col.key))}
            onDragLeave={() => setOver(null)}
            onDrop={(e) => {
              e.preventDefault();
              setOver(null);
              const t = tasks.find((x) => x.id === Number(e.dataTransfer.getData("text/plain")));
              if (!t) return;
              move(t.id, t.source === "local" ? localStateFor(col.category) : col.title);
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
                const canLog = t.source === "local" || (cat && cat !== "Proposed");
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
                          onClick={(e) => (e.preventDefault(), t.url && openUrl(t.url))}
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
                        <button className="stop" title="Stop timer" onClick={() => run(api.stopTimer)}>
                          <Square size={12} /> Stop
                        </button>
                      ) : (
                        (t.source === "local" || cat === "InProgress") && (
                          <button className="go" title="Start timer" onClick={() => run(() => api.startTask(t.id))}>
                            <Play size={12} /> Start
                          </button>
                        )
                      )}
                      {canLog &&
                        (logging === t.id ? (
                          <form
                            className="inline"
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
                              value={minutes}
                              onChange={(e) => setMinutes(e.target.value)}
                              onKeyDown={(e) => e.key === "Escape" && setLogging(null)}
                            />
                            min
                            <button type="submit" className="icon" title="Add">
                              <Check size={14} />
                            </button>
                            <button type="button" className="icon" title="Cancel" onClick={() => setLogging(null)}>
                              <X size={14} />
                            </button>
                          </form>
                        ) : (
                          <button
                            className="icon"
                            title="Log time manually without the timer"
                            onClick={() => (setMinutes("30"), setLogging(t.id))}
                          >
                            <Plus size={14} />
                            <Timer size={14} />
                          </button>
                        ))}
                      <select
                        value={t.state ?? ""}
                        title={t.source === "azure" ? "Change the Azure state" : "Change the status"}
                        onChange={(e) => move(t.id, e.target.value)}
                      >
                        {[...new Set([t.state ?? "", ...stateNames(t)])].map((n) => (
                          <option key={n}>{n}</option>
                        ))}
                      </select>
                      {t.source === "azure" && (
                        <button
                          disabled={!canPush}
                          title={
                            !cat || cat === "Proposed"
                              ? "Time cannot be pushed while the ticket is still new"
                              : "Add unpushed time to CompletedWork"
                          }
                          onClick={() =>
                            run(() => api.pushTime(t.id), (h) => `Pushed ${h}h to #${t.azure_id}`)
                          }
                        >
                          <Upload size={12} /> Push {unpushed >= 36 ? fmt(unpushed) : ""}
                        </button>
                      )}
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
    </section>
  );
}
