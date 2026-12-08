import { useEffect, useState } from "react";
import { api, Current, fmt } from "./api";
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
        <button title="Stop" onClick={() => api.stopTimer()}>
          ■
        </button>
      )}
      <button title="Hide" onClick={() => getCurrentWindow().hide()}>
        ×
      </button>
    </div>
  );
}
