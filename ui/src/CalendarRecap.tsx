import { useEffect, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { api, dayRange, fmt, Recap } from "./api";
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

  useEffect(() => {
    const [from, to] = dayRange(selected);
    const load = () => api.recap(from, to).then(setRecap).catch(() => {});
    load();
    const id = setInterval(load, 5000);
    return () => clearInterval(id);
  }, [selected]);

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
