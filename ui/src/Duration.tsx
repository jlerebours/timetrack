const PRESETS: [string, number][] = [
  ["15m", 15],
  ["30m", 30],
  ["1h", 60],
  ["2h", 120],
  ["4h", 240],
];

// Accepts "45", "45m", "1h", "1h30", "1:30", "1.5h".
export function parseDuration(s: string): number {
  const t = s.trim().toLowerCase().replace(",", ".");
  let m = t.match(/^(\d+(?:\.\d+)?)\s*h(?:\s*(\d+))?\s*(?:m|min)?$/);
  if (m) return Math.round(Number(m[1]) * 60 + Number(m[2] ?? 0));
  m = t.match(/^(\d+):(\d{1,2})$/);
  if (m) return Number(m[1]) * 60 + Number(m[2]);
  m = t.match(/^(\d+(?:\.\d+)?)\s*(?:m|min)?$/);
  return m ? Math.round(Number(m[1])) : 0;
}

export function DurationInput({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const cur = parseDuration(value);
  return (
    <span className="duration">
      {PRESETS.map(([label, mins]) => (
        <button
          key={label}
          type="button"
          className={"chip" + (cur === mins ? " on" : "")}
          onClick={() => onChange(String(mins))}
        >
          {label}
        </button>
      ))}
      <input
        className="dur-input"
        autoFocus
        value={value}
        placeholder="1h30"
        onChange={(e) => onChange(e.target.value)}
      />
    </span>
  );
}
