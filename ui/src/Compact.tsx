import { useEffect, useState } from "react";
import { api, Current, fmt } from "./api";
import { Square, X } from "lucide-react";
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
  return (
    <div className="compact" data-tauri-drag-region>
      <div className="compact-info" data-tauri-drag-region>
        <div className="compact-title" data-tauri-drag-region>
          {cur ? cur.task.title : "No task running"}
        </div>
        <div className="compact-time" data-tauri-drag-region>
          {cur ? fmt(cur.elapsed_seconds) : "--:--:--"}
        </div>
      </div>
      {cur && (
        <button className="icon stop" title="Stop" onClick={() => api.stopTimer()}>
          <Square size={14} />
        </button>
      )}
      <button className="icon" title="Hide" onClick={() => getCurrentWindow().hide()}>
        <X size={14} />
      </button>
    </div>
  );
}
