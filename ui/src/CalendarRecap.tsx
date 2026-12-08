import { useEffect, useState } from "react";
import { ChevronLeft, ChevronRight, RefreshCw } from "lucide-react";
import { api, DayEntry, dayRange, fmt, Meeting, Recap } from "./api";
import { Timeline } from "./Timeline";
import { StateBadge, useStateDefs } from "./state";

const pad = (n: number) => String(n).padStart(2, "0");
const key = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const hm = (s: number) => `${Math.floor(s / 3600)}h${pad(Math.floor((s % 3600) / 60))}`;

export function CalendarRecap() {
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
    const [from, to] = dayRange(selected);
    const load = () => {
      api.dayEntries(from, to).then(setEntries).catch(() => {});
      return api.recap(from, to).then(setRecap).catch(() => {});
    };
    load();
    const id = setInterval(load, 5000);
    return () => clearInterval(id);
  }, [selected]);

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
        <Timeline dayFrom={dayFrom} meetings={meetings} entries={entries} />
        <h4 className="meetings-head">
          Meetings
          <button className="icon" title="Refresh calendar" disabled={syncing} onClick={() => loadMeetings(true)}>
            <RefreshCw size={14} className={syncing ? "spin" : ""} />
          </button>
          <span className="muted">
            {syncError ? `Error: ${syncError}` : syncedAt ? `synced ${syncedAt.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : ""}
          </span>
        </h4>
        {meetings.length > 0 && (
          <>
            <table>
              <tbody>
                {meetings.map((m, k) => (
                  <tr key={k} className="meeting-row">
                    <td className="num">
                      {clock(m.start)}–{clock(m.end)}
                    </td>
                    <td>{m.title}</td>
                    <td className="num">{fmt(m.end - m.start)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <h4>Tickets &amp; tasks</h4>
          </>
        )}
        <table>
          <tbody>
            {recap?.items.map((i) => (
              <tr key={i.task.id} className={i.task.source === "local" ? "local-row" : ""}>
                <td>
                  <span className={`badge ${i.task.source}`}>
                    {i.task.source === "azure" ? `#${i.task.azure_id}` : "local"}
                  </span>
                </td>
                <td>{i.task.title}</td>
                <td>
                  <StateBadge task={i.task} defs={defs} />
                </td>
                <td className="num">{fmt(i.seconds)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {recap && recap.items.length === 0 && <p>Nothing tracked this day.</p>}
        <p>
          <strong>Total: {fmt(recap?.total_seconds ?? 0)}</strong>
        </p>
      </div>
    </section>
  );
}
