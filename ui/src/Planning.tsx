import { useEffect, useState } from "react";
import { Check, ChevronLeft, ChevronRight, Pencil, Plus, RefreshCw, Trash2, X } from "lucide-react";
import { api, DayEntry, dayRange, fmt, Meeting, PlanItem, Recap, Slot, slotOf, slotStart, Task } from "./api";
import { StateBadge, useStateDefs } from "./state";

const pad = (n: number) => String(n).padStart(2, "0");
const key = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const hm = (s: number) => `${Math.floor(s / 3600)}h${pad(Math.floor((s % 3600) / 60))}`;

const SLOTS: { id: Slot; label: string }[] = [
  { id: "AM", label: "Morning" },
  { id: "PM", label: "Afternoon" },
];

const taskLabel = (t: Task) => (t.azure_id ? `#${t.azure_id} ${t.title}` : t.title);

export function Planning() {
  const today = key(new Date());
  const [selected, setSelected] = useState(today);
  const [month, setMonth] = useState(() => {
    const n = new Date();
    return new Date(n.getFullYear(), n.getMonth(), 1);
  });
  const [totals, setTotals] = useState<Record<string, number>>({});
  const [recap, setRecap] = useState<Recap | null>(null);
  const defs = useStateDefs();
  const [meetings, setMeetings] = useState<Meeting[]>([]);

  // Monday-first grid covering the whole month.
  const offset = (month.getDay() + 6) % 7;
  const daysInMonth = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
  const cells: (Date | null)[] = [
    ...Array(offset).fill(null),
    ...Array.from({ length: daysInMonth }, (_, i) => new Date(month.getFullYear(), month.getMonth(), i + 1)),
  ];

  useEffect(() => {
    const load = async () => {
      const days = cells.filter((d): d is Date => d !== null);
      const res = await Promise.all(
        days.map((d) => {
          const [from, to] = dayRange(key(d));
          return api.recap(from, to).then((r) => [key(d), r.total_seconds] as const);
        }),
      );
      setTotals(Object.fromEntries(res));
    };
    load().catch(() => {});
    const id = setInterval(() => load().catch(() => {}), 10000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [month]);

  const [entries, setEntries] = useState<DayEntry[]>([]);
  const [plans, setPlans] = useState<PlanItem[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [editing, setEditing] = useState<number | null>(null);
  const [editMin, setEditMin] = useState("30");
  const [editSlot, setEditSlot] = useState<Slot>("AM");
  const [addTitle, setAddTitle] = useState("");
  const [adding, setAdding] = useState<Slot | null>(null);
  const [err, setErr] = useState("");
  const [syncing, setSyncing] = useState(false);
  const [syncedAt, setSyncedAt] = useState<Date | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const loadMeetings = (force: boolean) => {
    const [from, to] = dayRange(selected);
    setSyncing(true);
    return api
      .meetings(from, to, force)
      .then((m) => {
        setMeetings(m);
        setSyncedAt(new Date());
        setSyncError(null);
      })
      .catch((err) => {
        setMeetings([]);
        setSyncError(String(err));
      })
      .finally(() => setSyncing(false));
  };

  // Calendar: the backend refreshes its cache hourly in the background; the button forces a fetch.
  useEffect(() => {
    loadMeetings(false);
    const id = setInterval(() => loadMeetings(false), 300_000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected]);

  useEffect(() => {
    reload();
    const id = setInterval(reload, 5000);
    return () => clearInterval(id);
  }, [selected]);

  const reload = () => {
    const [from, to] = dayRange(selected);
    api.dayEntries(from, to).then(setEntries).catch(() => {});
    api.listPlans(selected).then(setPlans).catch(() => {});
    api.listTasks().then(setTasks).catch(() => {});
    return api.recap(from, to).then(setRecap).catch(() => {});
  };

  const act = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      setErr("");
    } catch (e) {
      setErr(String(e));
    }
    await reload();
  };

  // Matches the title, id and parent chain (US, feature) so searching an US finds its tasks.
  const suggestions = (text: string) => {
    const needle = text.trim().toLowerCase();
    if (!needle) return [];
    return tasks
      .filter((t) => `${taskLabel(t)} ${t.context ?? ""}`.toLowerCase().includes(needle))
      .slice(0, 8);
  };

  const planTask = (task: Task | null, slot: Slot) => {
    const text = addTitle.trim();
    setAdding(null);
    setAddTitle("");
    if (!task && !text) return;
    act(async () => {
      const t = task ?? (await api.addLocalTask(text));
      await api.addPlan(t.id, selected, slot);
    });
  };

  const addPlanned = (ev: React.FormEvent, slot: Slot) => {
    ev.preventDefault();
    planTask(suggestions(addTitle)[0] ?? null, slot);
  };

  const saveEdit = (e: DayEntry) => {
    const minutes = Math.round(Number(editMin));
    setEditing(null);
    if (minutes <= 0) return;
    const start = slotOf(e.start) === editSlot ? e.start : slotStart(selected, editSlot);
    act(() => api.updateEntry(e.id, minutes, start));
  };

  // Union of meeting time (overlaps counted once), clipped to the selected day.
  const [dayFrom, dayTo] = dayRange(selected);
  let meetingSeconds = 0;
  let edge = dayFrom;
  for (const m of meetings) {
    const a = Math.max(m.start, edge, dayFrom);
    const b = Math.min(m.end, dayTo);
    if (b > a) meetingSeconds += b - a;
    edge = Math.max(edge, b);
  }
  const split = { azure: 0, local: 0 };
  for (const i of recap?.items ?? []) split[i.task.source] += i.seconds;
  const parts = [
    { key: "meeting", label: "Meetings", seconds: meetingSeconds },
    { key: "azure", label: "Tickets", seconds: split.azure },
    { key: "local", label: "Local tasks", seconds: split.local },
  ];
  const grand = parts.reduce((n, p) => n + p.seconds, 0);
  const clock = (ts: number) =>
    new Date(ts * 1000).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

  const shift = (delta: number) =>
    setMonth(new Date(month.getFullYear(), month.getMonth() + delta, 1));

  return (
    <section className="recap">
      <div className="calendar">
        <div className="cal-head">
          <button className="icon" onClick={() => shift(-1)}><ChevronLeft size={16} /></button>
          <strong>{month.toLocaleDateString(undefined, { month: "long", year: "numeric" })}</strong>
          <button className="icon" onClick={() => shift(1)}><ChevronRight size={16} /></button>
        </div>
        <div className="cal-grid">
          {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d) => (
            <div key={d} className="cal-dow">
              {d}
            </div>
          ))}
          {cells.map((d, i) =>
            d ? (
              <button
                key={i}
                className={`cal-day ${key(d) === selected ? "selected" : ""} ${key(d) === today ? "today" : ""}`}
                onClick={() => setSelected(key(d))}
              >
                <span>{d.getDate()}</span>
                {totals[key(d)] > 0 && <small>{hm(totals[key(d)])}</small>}
              </button>
            ) : (
              <div key={i} />
            ),
          )}
        </div>
      </div>
      <div className="day-detail">
        <h3>{new Date(selected + "T00:00:00").toLocaleDateString(undefined, { dateStyle: "full" })}</h3>
        {grand > 0 && (
          <div className="split">
            <div className="split-bar">
              {parts.map((p) => (
                <span key={p.key} className={`seg ${p.key}`} style={{ flex: p.seconds }} title={p.label} />
              ))}
            </div>
            <div className="split-legend">
              {parts.map((p) => (
                <span key={p.key}>
                  <i className={`seg ${p.key}`} /> {p.label} {fmt(p.seconds)} ({Math.round((p.seconds / grand) * 100)}%)
                </span>
              ))}
            </div>
          </div>
        )}
        {err && <p className="msg">{err}</p>}
        <div className="meetings-head">
          <button className="icon" title="Refresh calendar" disabled={syncing} onClick={() => loadMeetings(true)}>
            <RefreshCw size={14} className={syncing ? "spin" : ""} />
          </button>
          <span className="muted">
            Calendar{" "}
            {syncError ? `error: ${syncError}` : syncedAt ? `synced ${syncedAt.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : ""}
          </span>
        </div>
        <div className="slots">
          {SLOTS.map((sl) => {
            const ms = meetings.filter((m) => slotOf(m.start) === sl.id);
            const es = entries.filter((e) => slotOf(e.start) === sl.id);
            const ps = plans.filter((p) => p.slot === sl.id);
            const total = es.reduce((n, e) => n + e.end - e.start, 0);
            return (
              <div key={sl.id} className="slot">
                <h4>
                  {sl.label} <small>{total > 0 ? fmt(total) : ""}</small>
                </h4>
                {adding !== sl.id && (
                  <button
                    className="slot-add"
                    title={`Plan a task for ${sl.label.toLowerCase()}`}
                    onClick={() => (setAddTitle(""), setAdding(sl.id))}
                  >
                    <Plus size={22} />
                  </button>
                )}
                {adding === sl.id && (
                  <div className="plan-pick">
                    <form className="inline plan-add" onSubmit={(ev) => addPlanned(ev, sl.id)}>
                      <input
                        autoFocus
                        value={addTitle}
                        placeholder="Search a ticket (title, #id, US…) or type a new task"
                        onChange={(e) => setAddTitle(e.target.value)}
                        onKeyDown={(e) => e.key === "Escape" && setAdding(null)}
                      />
                      <button type="button" className="icon" title="Cancel" onClick={() => setAdding(null)}>
                        <X size={14} />
                      </button>
                    </form>
                    {suggestions(addTitle).map((t) => (
                      <button key={t.id} className="pick-row" onClick={() => planTask(t, sl.id)}>
                        <span>{taskLabel(t)}</span>
                        {t.context && <small>{t.context}</small>}
                      </button>
                    ))}
                    {addTitle.trim() && (
                      <button className="pick-row new" onClick={() => planTask(null, sl.id)}>
                        <Plus size={12} /> New local task “{addTitle.trim()}”
                      </button>
                    )}
                  </div>
                )}
                {ms.map((m, k) => (
                  <div key={`m${k}`} className="slot-row meeting">
                    <span className="num">
                      {clock(m.start)}–{clock(m.end)}
                    </span>
                    <span className="grow">{m.title}</span>
                  </div>
                ))}
                {es.map((e) => (
                  <div key={e.id} className={`slot-row ${e.task.source}`}>
                    {editing === e.id ? (
                      <form
                        className="inline grow"
                        onSubmit={(ev) => (ev.preventDefault(), saveEdit(e))}
                      >
                        <span className="grow">{taskLabel(e.task)}</span>
                        <input
                          autoFocus
                          type="number"
                          min={1}
                          value={editMin}
                          onChange={(ev) => setEditMin(ev.target.value)}
                        />
                        min
                        <select value={editSlot} onChange={(ev) => setEditSlot(ev.target.value as Slot)}>
                          <option value="AM">AM</option>
                          <option value="PM">PM</option>
                        </select>
                        <button type="submit" className="icon" title="Save">
                          <Check size={14} />
                        </button>
                        <button type="button" className="icon" title="Cancel" onClick={() => setEditing(null)}>
                          <X size={14} />
                        </button>
                      </form>
                    ) : (
                      <>
                        <span className="grow">{taskLabel(e.task)}</span>
                        <StateBadge task={e.task} defs={defs} />
                        <span className="num">{fmt(e.end - e.start)}</span>
                        <button
                          className="icon"
                          title="Edit"
                          onClick={() => (
                            setEditMin(String(Math.max(1, Math.round((e.end - e.start) / 60)))),
                            setEditSlot(sl.id),
                            setEditing(e.id)
                          )}
                        >
                          <Pencil size={13} />
                        </button>
                        <button
                          className="icon"
                          title="Delete this entry"
                          onClick={() => window.confirm("Delete this time entry?") && act(() => api.deleteEntry(e.id))}
                        >
                          <Trash2 size={13} />
                        </button>
                      </>
                    )}
                  </div>
                ))}
                {ps.map((p) => (
                  <div key={p.id} className="slot-row planned">
                    <span className="badge type">planned</span>
                    <span className="grow">{taskLabel(p.task)}</span>
                    <button
                      className="icon"
                      title={`Move to ${sl.id === "AM" ? "PM" : "AM"}`}
                      onClick={() => act(() => api.movePlan(p.id, sl.id === "AM" ? "PM" : "AM"))}
                    >
                      {sl.id === "AM" ? "→PM" : "→AM"}
                    </button>
                    <button className="icon" title="Remove" onClick={() => act(() => api.deletePlan(p.id))}>
                      <Trash2 size={13} />
                    </button>
                  </div>
                ))}
                {ms.length + es.length + ps.length === 0 && <p className="muted">Nothing.</p>}
              </div>
            );
          })}
        </div>
        <p>
          <strong>Total: {fmt(recap?.total_seconds ?? 0)}</strong>
        </p>
      </div>
    </section>
  );
}
