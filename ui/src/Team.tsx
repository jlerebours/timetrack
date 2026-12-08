import { useEffect, useMemo, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ExternalLink, RefreshCw, Undo2, UserCheck } from "lucide-react";
import { api, TeamItem } from "./api";
import { Member, parseMembers, PersonPicker } from "./people";

const UNDO_SECONDS = 6;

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

  // Restricted to the configured team; with none configured, everyone seen on the Epic.
  const people = useMemo(() => (members.length > 0 ? members : known), [known, members]);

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

  const [nameFilter, setNameFilter] = useState("");
  const [feature, setFeature] = useState("");
  // Every ancestor level under the Epic can be used as a "Feature" filter.
  const segments = (ctx: string) => ctx.split("›").map((x) => x.trim()).filter((x) => x && x !== epic);
  const features = useMemo(
    () => [...new Set(items.flatMap((i) => segments(i.context)))].sort((a, b) => a.localeCompare(b)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [items, epic],
  );
  const needle = nameFilter.trim().toLowerCase();

  const shown = items
    .filter((i) => !onlyFree || !i.assignee || pending[i.id])
    .filter((i) => !feature || segments(i.context).includes(feature))
    .filter(
      (i) =>
        !needle ||
        `${i.title} #${i.id} ${i.assignee ?? ""} ${i.context}`.toLowerCase().includes(needle),
    )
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
      <div className="team-filters">
        <input
          className="grow"
          value={nameFilter}
          placeholder="Filter by title, id, assignee or parent (US, feature)…"
          onChange={(e) => setNameFilter(e.target.value)}
        />
        <select value={feature} onChange={(e) => setFeature(e.target.value)}>
          <option value="">All features</option>
          {features.map((f) => (
            <option key={f} value={f}>
              {f}
            </option>
          ))}
        </select>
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
