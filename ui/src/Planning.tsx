import { useEffect, useState } from "react";
import { CalendarDays, Check, ChevronLeft, ChevronRight, Pencil, Plus, RefreshCw, Trash2, X } from "lucide-react";
import { api, clock, DayEntry, dayRange, fmt, Meeting, PlanItem, Recap, Slot, slotOf, slotStart, Task, todayStr } from "./api";
import { DurationInput, parseDuration } from "./Duration";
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
  const today = todayStr();
  const [selected, setSelected] = useState(today);
  const [month, setMonth] = useState(() => {
    const [y, m] = todayStr().split("-").map(Number);
    return new Date(y, m - 1, 1);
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
  const [adding, setAdding] = useState<Slot | "TODO" | null>(null);
  const [err, setErr] = useState("");
  const [notes, setNotes] = useState<{ text: string; done: boolean }[]>([]);
  const [newNote, setNewNote] = useState("");
  useEffect(() => {
    let live = true;
    setNotes([]);
    setNewNote("");
    api
      .getNote(selected)
      .then((raw) => {
        if (!live || !raw) return;
        try {
          setNotes(JSON.parse(raw));
        } catch {
          // Older free-text notes: one item per line.
          setNotes(raw.split("\n").filter((l) => l.trim()).map((text) => ({ text, done: false })));
        }
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [selected]);
  const saveNotes = (next: { text: string; done: boolean }[]) => {
    setNotes(next);
    api.setNote(selected, next.length ? JSON.stringify(next) : "").catch((e) => setErr(String(e)));
  };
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

  const [picked, setPicked] = useState<Task | null>(null);
  const [pickMin, setPickMin] = useState("30");
  const closePicker = () => (setAdding(null), setPicked(null));

  const planTodo = (task: Task | null, title: string) => {
    closePicker();
    act(async () => {
      const t = task ?? (await api.addLocalTask(title));
      await api.addPlan(t.id, selected, "AM");
    });
  };

  const logTime = (ev: React.FormEvent, slot: Slot) => {
    ev.preventDefault();
    const m = parseDuration(pickMin);
    const t = picked;
    closePicker();
    if (t && m > 0) act(() => api.addTime(t.id, m, selected, slot));
  };

  const saveEdit = (e: DayEntry) => {
    const minutes = parseDuration(editMin);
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

  const [calOpen, setCalOpen] = useState(false);
  const goDay = (k: string) => {
    setSelected(k);
    const [y, m] = k.split("-").map(Number);
    setMonth(new Date(y, m - 1, 1));
  };
  const addDays = (k: string, n: number) => {
    const d = new Date(k + "T00:00:00");
    d.setDate(d.getDate() + n);
    return key(d);
  };
  // Closest earlier day (before the selected one) that has logged time.
  const goPrevWorked = async () => {
    for (let i = 1; i <= 31; i++) {
      const k = addDays(selected, -i);
      const [from, to] = dayRange(k);
      const r = await api.recap(from, to).catch(() => null);
      if (r && r.total_seconds > 0) return goDay(k);
    }
  };

  const shift = (delta: number) =>
    setMonth(new Date(month.getFullYear(), month.getMonth() + delta, 1));

  return (
    <section className="recap">
      <div className="day-nav">
        <button className="icon" title="Previous day" onClick={() => goDay(addDays(selected, -1))}><ChevronLeft size={16} /></button>
        <strong className="day-title">{new Date(selected + "T00:00:00").toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" })}</strong>
        <button className="icon" title="Next day" onClick={() => goDay(addDays(selected, 1))}><ChevronRight size={16} /></button>
        <button className="icon" title="Calendar" onClick={() => setCalOpen(!calOpen)}><CalendarDays size={16} /></button>
        <button title="Last day with entries" onClick={goPrevWorked}>Last worked</button>
        <button title="Today" disabled={selected === today} onClick={() => goDay(today)}>Today</button>
      </div>
      <div className="recap-body">
      <div className={`calendar ${calOpen ? "open" : ""}`}>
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
        {err && <p className="msg">{err}</p>}
        <div className="meetings-head">
          <button className="icon" title="Refresh calendar" disabled={syncing} onClick={() => loadMeetings(true)}>
            <RefreshCw size={14} className={syncing ? "spin" : ""} />
          </button>
          <span className="muted">
            Calendar{" "}
            {syncError ? `error: ${syncError}` : syncedAt ? `synced ${clock(syncedAt.getTime() / 1000)}` : ""}
          </span>
        </div>
        <section className="panel">
          <h3>
            Todo
            <button className="round" title="Add a todo" onClick={() => (setAdding("TODO"), setPicked(null))}>
              <Plus size={16} />
            </button>
          </h3>
          {adding === "TODO" && (
            <Picker tasks={tasks} allowNew onPick={planTodo} onCancel={closePicker} />
          )}
          {plans.map((p) => (
            <div key={p.id} className={`slot-row planned ${p.task.source}`}>
              <span className="grow">
                      {p.task.context && <div className="ctx" title={p.task.context}>{p.task.context}</div>}
                      {taskLabel(p.task)}
                    </span>
              <StateBadge task={p.task} defs={defs} />
              <button className="icon" title="Remove" onClick={() => act(() => api.deletePlan(p.id))}>
                <Trash2 size={13} />
              </button>
            </div>
          ))}
          {plans.length === 0 && adding !== "TODO" && <p className="muted">Nothing planned.</p>}
        </section>
        <section className="panel">
        <h3>Time tracking</h3>
        <div className="slots">
          {SLOTS.map((sl) => {
            const ms = meetings.filter((m) => slotOf(m.start) === sl.id);
            const es = entries.filter((e) => slotOf(e.start) === sl.id);
            const total = es.reduce((n, e) => n + e.end - e.start, 0);
            return (
              <div key={sl.id} className="slot">
                <h4>
                  {sl.label} <small>{total > 0 ? fmt(total) : ""}</small>
                  <button
                    className="round"
                    title={`Log time for the ${sl.label.toLowerCase()}`}
                    onClick={() => (setAdding(sl.id), setPicked(null), setPickMin("30"))}
                  >
                    <Plus size={16} />
                  </button>
                </h4>
                {adding === sl.id && !picked && (
                  <Picker
                    tasks={tasks}
                    allowNew
                    onPick={async (t, title) => {
                      try {
                        setPicked(t ?? (await api.addLocalTask(title)));
                      } catch (e) {
                        setErr(String(e));
                      }
                    }}
                    onCancel={closePicker}
                  />
                )}
                {adding === sl.id && picked && (
                  <form className="inline plan-add" onSubmit={(ev) => logTime(ev, sl.id)}>
                    <span className="grow">
                      {picked.context && <div className="ctx" title={picked.context}>{picked.context}</div>}
                      {taskLabel(picked)}
                    </span>
                    <DurationInput value={pickMin} onChange={setPickMin} />
                    <button type="submit" className="icon" title="Add">
                      <Check size={14} />
                    </button>
                    <button type="button" className="icon" title="Cancel" onClick={closePicker}>
                      <X size={14} />
                    </button>
                  </form>
                )}
                {ms.map((m, k) => (
                  <div key={`m${k}`} className="slot-row meeting">
                    <span className="num">
                      {clock(m.start)}–{clock(m.end)}
                    </span>
                    <span className="grow">{m.title}</span>
                    <span className="num">{fmt(m.end - m.start)}</span>
                  </div>
                ))}
                {es.map((e) => (
                  <div key={e.id} className={`slot-row ${e.task.source}`}>
                    {editing === e.id ? (
                      <form
                        className="inline grow"
                        onSubmit={(ev) => (ev.preventDefault(), saveEdit(e))}
                      >
                        <span className="grow">
                      {e.task.context && <div className="ctx" title={e.task.context}>{e.task.context}</div>}
                      {taskLabel(e.task)}
                    </span>
                        <DurationInput value={editMin} onChange={setEditMin} />
                        <button type="submit" className="icon" title="Save">
                          <Check size={14} />
                        </button>
                        <button type="button" className="icon" title="Cancel" onClick={() => setEditing(null)}>
                          <X size={14} />
                        </button>
                      </form>
                    ) : (
                      <>
                        <span className="grow">
                      {e.task.context && <div className="ctx" title={e.task.context}>{e.task.context}</div>}
                      {taskLabel(e.task)}
                    </span>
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
                {ms.length + es.length === 0 && <p className="muted">Nothing.</p>}
              </div>
            );
          })}
        </div>
        </section>
        <section className="panel">
          <h3>Notes / questions</h3>
          {notes.map((n, i) => (
            <div key={i} className={"note-row" + (n.done ? " done" : "")}>
              <input
                type="checkbox"
                checked={n.done}
                onChange={() => saveNotes(notes.map((x, j) => (j === i ? { ...x, done: !x.done } : x)))}
              />
              <span className="grow">{n.text}</span>
              <button className="icon" title="Remove" onClick={() => saveNotes(notes.filter((_, j) => j !== i))}>
                <Trash2 size={13} />
              </button>
            </div>
          ))}
          <form
            className="inline plan-add"
            onSubmit={(ev) => {
              ev.preventDefault();
              if (!newNote.trim()) return;
              saveNotes([...notes, { text: newNote.trim(), done: false }]);
              setNewNote("");
            }}
          >
            <input value={newNote} placeholder="Add a note or question…" onChange={(e) => setNewNote(e.target.value)} />
            <button type="submit" className="icon" title="Add">
              <Plus size={14} />
            </button>
          </form>
        </section>
        {grand > 0 && (
          <div className="split panel">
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
      </div>
      </div>
    </section>
  );
}

/** Search box over tasks (title, #id and parent chain such as the US); optionally creates a new local task. */
function Picker({
  tasks,
  allowNew,
  onPick,
  onCancel,
}: {
  tasks: Task[];
  allowNew?: boolean;
  onPick: (task: Task | null, title: string) => void;
  onCancel: () => void;
}) {
  const [text, setText] = useState("");
  const needle = text.trim().toLowerCase();
  const [remote, setRemote] = useState<Task[]>([]);
  const [searching, setSearching] = useState(false);

  // Any Azure ticket can be picked, whatever its state or assignee: search it remotely too.
  useEffect(() => {
    setRemote([]);
    if (needle.length < 2) return;
    setSearching(true);
    const id = setTimeout(() => {
      api
        .searchAzure(text.trim())
        .then(setRemote)
        .catch(() => {})
        .finally(() => setSearching(false));
    }, 400);
    return () => (clearTimeout(id), setSearching(false));
  }, [needle]);

  const local = needle
    ? tasks.filter((t) => `${taskLabel(t)} ${t.context ?? ""}`.toLowerCase().includes(needle))
    : [];
  const found = [...local, ...remote.filter((r) => !local.some((l) => l.id === r.id))].slice(0, 12);
  return (
    <div className="plan-pick">
      <form
        className="inline plan-add"
        onSubmit={(ev) => {
          ev.preventDefault();
          if (found[0]) onPick(found[0], text);
          else if (allowNew && text.trim()) onPick(null, text.trim());
        }}
      >
        <input
          autoFocus
          value={text}
          placeholder="Search a ticket (title, #id, US…)"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => e.key === "Escape" && onCancel()}
        />
        <button type="button" className="icon" title="Cancel" onClick={onCancel}>
          <X size={14} />
        </button>
      </form>
      {searching && <small className="muted">Searching Azure…</small>}
      {found.map((t) => (
        <button key={t.id} className="pick-row" onClick={() => onPick(t, text)}>
          <span>
            {taskLabel(t)} <StateTag task={t} />
          </span>
          {t.context && <small>{t.context}</small>}
        </button>
      ))}
      {allowNew && text.trim() && (
        <button className="pick-row new" onClick={() => onPick(null, text.trim())}>
          <Plus size={12} /> New local task “{text.trim()}”
        </button>
      )}
    </div>
  );
}

function StateTag({ task }: { task: Task }) {
  return task.state ? <small className="muted">[{task.state}]</small> : null;
}
