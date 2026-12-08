import { useCallback, useEffect, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api, Config, dayRange, fmt, Recap, Task, todayStr } from "./api";
import { useCurrent } from "./Compact";

type Tab = "tasks" | "recap" | "settings";

export function Main() {
  const [tab, setTab] = useState<Tab>("tasks");
  return (
    <div className="main">
      <nav>
        {(["tasks", "recap", "settings"] as Tab[]).map((t) => (
          <button key={t} className={t === tab ? "active" : ""} onClick={() => setTab(t)}>
            {t}
          </button>
        ))}
      </nav>
      {tab === "tasks" && <Tasks />}
      {tab === "recap" && <RecapView />}
      {tab === "settings" && <Settings />}
    </div>
  );
}

function Tasks() {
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
        <button
          type="button"
          onClick={() => run(api.syncAzure, (n) => `Synced ${n} work items`)}
        >
          Sync Azure
        </button>
      </form>
      {msg && <p className="msg">{msg}</p>}
      <table>
        <tbody>
          {tasks.map((t) => {
            const running = cur?.task.id === t.id;
            const unpushed = t.total_seconds - t.pushed_seconds;
            return (
              <tr key={t.id} className={running ? "running" : ""}>
                <td>
                  <span className={`badge ${t.source}`}>
                    {t.source === "azure" ? `#${t.azure_id}` : "local"}
                  </span>
                </td>
                <td>
                  {t.url ? (
                    <a href="#" onClick={(e) => (e.preventDefault(), openUrl(t.url!))}>
                      {t.title}
                    </a>
                  ) : (
                    t.title
                  )}
                  {t.state && <small> · {t.state}</small>}
                </td>
                <td className="num">{fmt(t.total_seconds + (running ? cur!.elapsed_seconds : 0))}</td>
                <td>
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
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}

function RecapView() {
  const [date, setDate] = useState(todayStr());
  const [recap, setRecap] = useState<Recap | null>(null);
  useEffect(() => {
    const [from, to] = dayRange(date);
    const load = () => api.recap(from, to).then(setRecap).catch(() => {});
    load();
    const id = setInterval(load, 5000);
    return () => clearInterval(id);
  }, [date]);
  return (
    <section>
      <input type="date" value={date} onChange={(e) => e.target.value && setDate(e.target.value)} />
      <table>
        <tbody>
          {recap?.items.map((i) => (
            <tr key={i.task.id}>
              <td>
                <span className={`badge ${i.task.source}`}>
                  {i.task.source === "azure" ? `#${i.task.azure_id}` : "local"}
                </span>
              </td>
              <td>{i.task.title}</td>
              <td className="num">{fmt(i.seconds)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p>
        <strong>Total: {fmt(recap?.total_seconds ?? 0)}</strong>
      </p>
      {recap && recap.items.length === 0 && <p>Nothing tracked this day.</p>}
    </section>
  );
}

function Settings() {
  const [cfg, setCfg] = useState<Config>({ org: "", project: "", has_pat: false });
  const [pat, setPat] = useState("");
  const [msg, setMsg] = useState("");
  useEffect(() => {
    api.getConfig().then(setCfg);
  }, []);
  return (
    <section>
      <form
        onSubmit={async (ev) => {
          ev.preventDefault();
          try {
            await api.saveConfig(cfg.org, cfg.project, pat || null);
            setPat("");
            setCfg(await api.getConfig());
            setMsg("Saved");
          } catch (e) {
            setMsg(String(e));
          }
        }}
      >
        <label>
          Organization
          <input value={cfg.org} onChange={(e) => setCfg({ ...cfg, org: e.target.value })} />
        </label>
        <label>
          Project
          <input value={cfg.project} onChange={(e) => setCfg({ ...cfg, project: e.target.value })} />
        </label>
        <label>
          Personal Access Token (Work Items: read &amp; write)
          <input
            type="password"
            value={pat}
            placeholder={cfg.has_pat ? "stored in OS keyring — leave empty to keep" : ""}
            onChange={(e) => setPat(e.target.value)}
          />
        </label>
        <button type="submit">Save</button>
        {msg && <span className="msg"> {msg}</span>}
      </form>
    </section>
  );
}
