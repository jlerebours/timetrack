import { useEffect, useState } from "react";
import { api, Current, StateDef, Task } from "./api";

const LOCAL_CATEGORY: Record<string, string> = {
  "To Do": "Proposed",
  Doing: "InProgress",
  Done: "Completed",
};
export const CATEGORY_ORDER = ["Proposed", "InProgress", "Resolved", "Completed"];

export function useStateDefs(): StateDef[] {
  const [defs, setDefs] = useState<StateDef[]>([]);
  useEffect(() => {
    api.boardStates().then(setDefs).catch(() => {});
  }, []);
  return defs;
}

/** Azure state category of a task (local tasks use their own 3-state workflow). */
export function categoryOf(t: Task, defs: StateDef[]): string | undefined {
  if (t.source === "local") {
    return defs.find((d) => d.name === t.state)?.category ?? LOCAL_CATEGORY[t.state ?? "To Do"];
  }
  return defs.find((d) => d.item_type === t.item_type && d.name === t.state)?.category;
}

export function StateBadge({ task, defs }: { task: Task; defs: StateDef[] }) {
  const cat = categoryOf(task, defs) ?? "Unknown";
  return <span className={`state cat-${cat}`}>{task.state ?? "?"}</span>;
}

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
