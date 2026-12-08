import { DayEntry, fmt, Meeting } from "./api";

const HOUR_PX = 48;

interface Block {
  start: number;
  end: number;
  title: string;
  kind: "meeting" | "azure" | "local";
}

// Greedy lane assignment so overlapping meetings sit side by side.
function lanes(blocks: Block[]): { b: Block; lane: number; count: number }[] {
  const sorted = [...blocks].sort((a, b) => a.start - b.start);
  const ends: number[] = [];
  const placed = sorted.map((b) => {
    let lane = ends.findIndex((e) => e <= b.start);
    if (lane < 0) lane = ends.length;
    ends[lane] = b.end;
    return { b, lane };
  });
  return placed.map((p) => ({ ...p, count: Math.max(1, ends.length) }));
}

export function Timeline({
  dayFrom,
  meetings,
  entries,
}: {
  dayFrom: number;
  meetings: Meeting[];
  entries: DayEntry[];
}) {
  const dayTo = dayFrom + 86400;
  const clip = (s: number, e: number) => [Math.max(s, dayFrom), Math.min(e, dayTo)];
  const mBlocks: Block[] = meetings.map((m) => ({ start: m.start, end: m.end, title: m.title, kind: "meeting" }));
  const unscheduled = entries.filter((e) => e.unscheduled);
  const tBlocks: Block[] = entries.filter((e) => !e.unscheduled).map((e) => ({
    start: e.start,
    end: e.end,
    title: e.task.azure_id ? `#${e.task.azure_id} ${e.task.title}` : e.task.title,
    kind: e.task.source,
  }));
  const all = [...mBlocks, ...tBlocks];
  const loose = unscheduled.length > 0 && (
    <div className="tl-loose">
      <span className="muted">Logged for the day (no time):</span>
      {unscheduled.map((e, k) => (
        <span key={k} className={`tl-chip ${e.task.source}`}>
          {e.task.azure_id ? `#${e.task.azure_id} ` : ""}
          {e.task.title} · {fmt(e.end - e.start)}
        </span>
      ))}
    </div>
  );
  if (all.length === 0) return loose || null;

  // Show the working hours, widened to include anything outside them.
  const hour = (ts: number) => (ts - dayFrom) / 3600;
  const first = Math.min(8, Math.floor(Math.min(...all.map((b) => hour(clip(b.start, b.end)[0])))));
  const last = Math.max(19, Math.ceil(Math.max(...all.map((b) => hour(clip(b.start, b.end)[1])))));
  const hours = Array.from({ length: last - first }, (_, i) => first + i);
  const y = (ts: number) => (hour(ts) - first) * HOUR_PX;
  const hhmm = (ts: number) =>
    new Date(ts * 1000).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

  const column = (blocks: Block[], title: string) => (
    <div className="tl-col">
      <div className="tl-col-head">{title}</div>
      <div className="tl-col-body" style={{ height: hours.length * HOUR_PX }}>
        {lanes(blocks).map(({ b, lane, count }, k) => {
          const [s, e] = clip(b.start, b.end);
          return (
            <div
              key={k}
              className={`tl-block ${b.kind}`}
              title={`${b.title}\n${hhmm(s)}–${hhmm(e)} (${fmt(e - s)})`}
              style={{
                top: y(s),
                height: Math.max(14, y(e) - y(s) - 1),
                left: `${(lane / count) * 100}%`,
                width: `${100 / count}%`,
              }}
            >
              <span>{b.title}</span>
            </div>
          );
        })}
      </div>
    </div>
  );

  return (
    <>
    {loose}
    <div className="timeline">
      <div className="tl-axis" style={{ height: hours.length * HOUR_PX, marginTop: 22 }}>
        {hours.map((h) => (
          <div key={h} className="tl-hour" style={{ height: HOUR_PX }}>
            {String(h).padStart(2, "0")}:00
          </div>
        ))}
      </div>
      <div className="tl-grid">
        {hours.map((h, i) => (
          <div key={h} className="tl-line" style={{ top: 22 + i * HOUR_PX }} />
        ))}
        {column(mBlocks, "Meetings")}
        {column(tBlocks, "Tracked time")}
      </div>
    </div>
    </>
  );
}
