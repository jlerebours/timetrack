import { useEffect, useMemo, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ExternalLink, RefreshCw, Undo2, UserCheck, UserPlus } from "lucide-react";
import { api, TeamItem } from "./api";

const UNDO_SECONDS = 6;

interface Member {
  name: string;
  email: string;
}

function parseMembers(raw: string): Member[] {
  return raw
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const m = l.match(/^(.*?)\s*<([^>]+)>$/);
      return m ? { name: m[1] || m[2], email: m[2] } : { name: l, email: l };
    });
}

interface Pending {
  label: string;
  timer: ReturnType<typeof setTimeout>;
}

export function Team() {
  const [items, setItems] = useState<TeamItem[]>([]);
  const [epic, setEpic] = useState("DevOps");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [onlyFree, setOnlyFree] = useState(true);
  const [who, setWho] = useState<Record<number, string>>({});
  const [members, setMembers] = useState<Member[]>([]);
  const [pending, setPending] = useState<Record<number, Pending>>({});
  const pendingRef = useRef(pending);
  pendingRef.current = pending;

  const load = async () => {
    setBusy(true);
    try {
      const cfg = await api.getConfig();
      setEpic(cfg.team_epic);
      setMembers(parseMembers(cfg.team_members));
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

  const commit = async (id: number, target: string | null) => {
    setBusy(true);
    try {
      await api.assignItem(id, target);
      setItems(await api.teamItems());
      setMsg("");
    } catch (e) {
      setMsg(String(e));
    }
    setPending((p) => {
      const { [id]: _done, ...rest } = p;
      return rest;
    });
    setBusy(false);
  };

  // Assignment is delayed so a misclick can be undone before anything is sent to Azure.
  const assign = (id: number, target: string | null, label: string) => {
    const prev = pendingRef.current[id];
    if (prev) clearTimeout(prev.timer);
    const timer = setTimeout(() => commit(id, target), UNDO_SECONDS * 1000);
    setPending((p) => ({ ...p, [id]: { label, timer } }));
  };

  const undo = (id: number) => {
    const prev = pendingRef.current[id];
    if (prev) clearTimeout(prev.timer);
    setPending((p) => {
      const { [id]: _gone, ...rest } = p;
      return rest;
    });
  };

  const shown = items
    .filter((i) => !onlyFree || !i.assignee || pending[i.id])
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
              {pending[i.id] ? (
                <td className="assign">
                  <span className="pending">→ {pending[i.id].label} (sending in {UNDO_SECONDS}s)</span>
                  <button onClick={() => undo(i.id)}>
                    <Undo2 size={14} /> Undo
                  </button>
                </td>
              ) : (
              <td className="assign">
                <button title="Assign to me" onClick={() => assign(i.id, null, "me")}>
                  <UserCheck size={14} /> Me
                </button>
                {members.map((m) => (
                  <button key={m.email} className="member" title={m.email} onClick={() => assign(i.id, m.email, m.name)}>
                    {m.name}
                  </button>
                ))}
                <input
                  list="people"
                  placeholder="email or pick…"
                  value={who[i.id] ?? ""}
                  onChange={(e) => setWho({ ...who, [i.id]: e.target.value })}
                />
                <button
                  disabled={!who[i.id]?.trim()}
                  title="Assign to this person"
                  onClick={() => assign(i.id, who[i.id].trim(), who[i.id].trim())}
                >
                  <UserPlus size={14} />
                </button>
              </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
      {!busy && shown.length === 0 && !msg && <p>Nothing to dispatch.</p>}
    </section>
  );
}
