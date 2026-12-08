import { useEffect, useMemo, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ExternalLink, RefreshCw, Undo2, UserCheck } from "lucide-react";
import { api, TeamItem } from "./api";

function PersonPicker({ people, onPick }: { people: Member[]; onPick: (m: Member) => void }) {
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const needle = q.trim().toLowerCase();
  const list = people.filter(
    (p) => !needle || p.name.toLowerCase().includes(needle) || p.email.toLowerCase().includes(needle),
  );
  const choose = (m: Member) => {
    setQ("");
    setOpen(false);
    onPick(m);
  };
  return (
    <div className="picker">
      <input
        placeholder="assign to… (type name or email)"
        value={q}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        onChange={(e) => (setQ(e.target.value), setOpen(true))}
        onKeyDown={(e) => {
          if (e.key !== "Enter") return;
          if (list.length > 0) choose(list[0]);
          else if (q.includes("@")) choose({ name: q.trim(), email: q.trim() });
        }}
      />
      {open && (list.length > 0 || q.includes("@")) && (
        <ul className="picker-list">
          {list.map((m) => (
            <li key={m.email} onMouseDown={() => choose(m)}>
              {m.name}
              {m.name !== m.email && <span className="muted"> {m.email}</span>}
            </li>
          ))}
          {list.length === 0 && <li onMouseDown={() => choose({ name: q.trim(), email: q.trim() })}>Assign to {q.trim()}</li>}
        </ul>
      )}
    </div>
  );
}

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
  const [known, setKnown] = useState<Member[]>([]);
  const [epic, setEpic] = useState("DevOps");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [onlyFree, setOnlyFree] = useState(true);
  const [members, setMembers] = useState<Member[]>([]);
  const [pending, setPending] = useState<Record<number, Pending>>({});
  const pendingRef = useRef(pending);
  pendingRef.current = pending;

  const reload = async () => {
    const d = await api.teamItems();
    setItems(d.items);
    setKnown(d.people);
  };

  const load = async () => {
    setBusy(true);
    try {
      const cfg = await api.getConfig();
      setEpic(cfg.team_epic);
      setMembers(parseMembers(cfg.team_members));
      await reload();
      setMsg("");
    } catch (e) {
      setMsg(String(e));
    }
    setBusy(false);
  };
  useEffect(() => {
    load();
  }, []);

  // Configured team first, then anyone assigned on the Epic, closed tickets included.
  const people = useMemo(() => {
    const m = new Map<string, Member>();
    for (const x of members) m.set(x.email.toLowerCase(), x);
    for (const p of known) if (!m.has(p.email.toLowerCase())) m.set(p.email.toLowerCase(), p);
    return [...m.values()];
  }, [known, members]);

  const commit = async (id: number, target: string | null) => {
    setBusy(true);
    try {
      await api.assignItem(id, target);
      await reload();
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
                <PersonPicker
                  people={people}
                  onPick={(m) => assign(i.id, m.email, m.name)}
                />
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
