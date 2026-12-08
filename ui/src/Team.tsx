import { useEffect, useMemo, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ExternalLink, RefreshCw, UserCheck, UserPlus } from "lucide-react";
import { api, TeamItem } from "./api";

export function Team() {
  const [items, setItems] = useState<TeamItem[]>([]);
  const [epic, setEpic] = useState("DevOps");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [onlyFree, setOnlyFree] = useState(true);
  const [who, setWho] = useState<Record<number, string>>({});

  const load = async () => {
    setBusy(true);
    try {
      setEpic((await api.getConfig()).team_epic);
      setItems(await api.teamItems());
      setMsg("");
    } catch (e) {
      setMsg(String(e));
    }
    setBusy(false);
  };
  useEffect(() => {
    load();
  }, []);

  const people = useMemo(() => {
    const m = new Map<string, string>();
    for (const i of items) if (i.assignee_id) m.set(i.assignee_id, i.assignee ?? i.assignee_id);
    return [...m.entries()];
  }, [items]);

  const assign = async (id: number, target: string | null) => {
    setBusy(true);
    try {
      await api.assignItem(id, target);
      setItems(await api.teamItems());
      setMsg(target === "" ? "Unassigned" : "Assigned");
    } catch (e) {
      setMsg(String(e));
    }
    setBusy(false);
  };

  const shown = items
    .filter((i) => !onlyFree || !i.assignee)
    .sort((a, b) => (a.priority ?? 9) - (b.priority ?? 9) || a.id - b.id);

  return (
    <section className="team">
      <div className="toolbar">
        <h3 style={{ margin: 0 }}>Epic “{epic}”</h3>
        <span className="grow" />
        <label className="check">
          <input type="checkbox" checked={onlyFree} onChange={(e) => setOnlyFree(e.target.checked)} />
          Unassigned only
        </label>
        <button disabled={busy} onClick={load}>
          <RefreshCw size={14} className={busy ? "spin" : ""} /> Refresh
        </button>
      </div>
      {msg && <p className="msg">{msg}</p>}
      <datalist id="people">
        {people.map(([id, name]) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
      </datalist>
      <table className="team-table">
        <tbody>
          {shown.map((i) => (
            <tr key={i.id}>
              <td>
                {i.priority != null && <span className={`prio p${i.priority}`}>P{i.priority}</span>}
              </td>
              <td>
                {i.context && <div className="ctx">{i.context}</div>}
                <span className="badge type">{i.item_type}</span>{" "}
                <a href={i.url} onClick={(e) => (e.preventDefault(), openUrl(i.url))}>
                  #{i.id} <ExternalLink size={10} />
                </a>{" "}
                {i.title}
              </td>
              <td>
                <span className="state">{i.state}</span>
              </td>
              <td>{i.assignee ?? <em className="hint">unassigned</em>}</td>
              <td className="assign">
                <button disabled={busy} title="Assign to me" onClick={() => assign(i.id, null)}>
                  <UserCheck size={14} /> Me
                </button>
                <input
                  list="people"
                  placeholder="email or pick…"
                  value={who[i.id] ?? ""}
                  onChange={(e) => setWho({ ...who, [i.id]: e.target.value })}
                />
                <button
                  disabled={busy || !who[i.id]?.trim()}
                  title="Assign to this person"
                  onClick={() => assign(i.id, who[i.id].trim())}
                >
                  <UserPlus size={14} />
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {!busy && shown.length === 0 && !msg && <p>Nothing to dispatch.</p>}
    </section>
  );
}
