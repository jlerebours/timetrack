import { useState } from "react";

export interface Member {
  name: string;
  email: string;
}

export function parseMembers(raw: string): Member[] {
  return raw
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const m = l.match(/^(.*?)\s*<([^>]+)>$/);
      return m ? { name: m[1] || m[2], email: m[2] } : { name: l, email: l };
    });
}


export function serializeMembers(ms: Member[]): string {
  return ms.map((m) => (m.name === m.email ? m.email : `${m.name} <${m.email}>`)).join("\n");
}

export function PersonPicker({ people, onPick, placeholder }: { people: Member[]; onPick: (m: Member) => void; placeholder?: string }) {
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
        placeholder={placeholder ?? "assign to… (type name or email)"}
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

