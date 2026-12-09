import { useEffect, useState } from "react";
import { api, Current, Task, fmt } from "./api";
import { categoryOf, useStateDefs } from "./state";
import { GripVertical, Play, Square, X } from "lucide-react";
import { getCurrentWindow } from "@tauri-apps/api/window";

export function useCurrent(): Current | null {
  const [cur, setCur] = useState<Current | null>(null);
  useEffect(() => {
    const tick = () => api.current().then(setCur).catch(() => {});
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, []);
  return cur;
}

export function Compact() {
  const cur = useCurrent();
  const defs = useStateDefs();
  const [tasks, setTasks] = useState<Task[]>([]);
  useEffect(() => {
    const load = () => api.listTasks().then(setTasks).catch(() => {});
    load();
    const id = setInterval(load, 15000);
    return () => clearInterval(id);
  }, []);
  const startable = tasks.filter(
    (t) => t.source === "local" || categoryOf(t, defs) === "InProgress",
  );
  const pick = async (v: string) => {
    if (!v) return;
    await api.startTask(Number(v));
  };
  const win = getCurrentWindow();
  return (
    <div className="compact" data-tauri-drag-region>
      <div className="compact-handle" title="Drag to move" data-tauri-drag-region>
          <GripVertical size={16} data-tauri-drag-region />
      </div>
      <div className="compact-col" data-tauri-drag-region>
      <div className="compact-top" data-tauri-drag-region>
        <span className="compact-time" data-tauri-drag-region>
          {cur ? fmt(cur.elapsed_seconds) : "--:--:--"}
        </span>
        <span className="compact-spacer" data-tauri-drag-region />
        {cur && (
          <button className="icon stop" title="Stop" onClick={() => api.stopTimer()}>
            <Square size={14} />
          </button>
        )}
        {!cur && <Play size={14} className="compact-idle" />}
        <button className="icon" title="Hide" onClick={() => win.hide()}>
          <X size={14} />
        </button>
      </div>
      <div className="compact-pick">
        <div className="compact-shown">
          {cur?.task.context && <div className="compact-ctx">{cur.task.context}</div>}
          <div className="compact-title">{cur ? cur.task.title : "Pick a task…"}</div>
        </div>
        <select
          className="compact-select"
          value={cur ? String(cur.task.id) : ""}
          title={cur ? cur.task.title : "Pick a task to start"}
          onChange={(e) => pick(e.target.value)}
        >
          <option value="">{cur ? cur.task.title : "Pick a task…"}</option>
          {startable
            .filter((t) => !cur || t.id !== cur.task.id)
            .map((t) => (
              <option key={t.id} value={t.id}>
                {t.context ? `${t.context} › ` : ""}
                {t.title}
              </option>
            ))}
        </select>
      </div>
      </div>
      <div className="compact-grip" onMouseDown={() => win.startResizeDragging("SouthEast")} />
    </div>
  );
}
