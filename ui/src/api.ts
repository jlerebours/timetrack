import { invoke } from "@tauri-apps/api/core";

export interface Task {
  id: number;
  source: "azure" | "local";
  azure_id: number | null;
  title: string;
  state: string | null;
  url: string | null;
  total_seconds: number;
  pushed_seconds: number;
  item_type: string | null;
  priority: number | null;
  context: string | null;
}
export interface StateDef {
  item_type: string;
  name: string;
  category: string;
  ord: number;
}
export interface Current {
  task: Task;
  started_at: number;
  elapsed_seconds: number;
}
export interface Recap {
  items: { task: Task; seconds: number }[];
  total_seconds: number;
}
export type Slot = "AM" | "PM";

export interface PlanItem {
  id: number;
  task: Task;
  day: string;
  slot: Slot;
}

export interface DayEntry {
  id: number;
  task: Task;
  start: number;
  end: number;
}
export interface Config {
  org: string;
  project: string;
  has_pat: boolean;
  closed_days: number;
  team_epic: string;
  team_members: string;
  has_ics: boolean;
}
export interface Meeting {
  title: string;
  start: number;
  end: number;
}
export interface TeamData {
  items: TeamItem[];
  people: { name: string; email: string }[];
}
export interface TeamItem {
  id: number;
  title: string;
  state: string;
  url: string;
  item_type: string;
  priority: number | null;
  context: string;
  assignee: string | null;
  assignee_id: string | null;
}

export const api = {
  getConfig: () => invoke<Config>("get_config"),
  saveConfig: (org: string, project: string, pat: string | null) =>
    invoke<void>("save_config", { org, project, pat }),
  setClosedDays: (days: number) => invoke<void>("set_closed_days", { days }),
  setTeamMembers: (members: string) => invoke<void>("set_team_members", { members }),
  setTeamEpic: (title: string) => invoke<void>("set_team_epic", { title }),
  teamItems: () => invoke<TeamData>("team_items"),
  assignItem: (id: number, who: string | null) => invoke<void>("assign_item", { id, who }),
  saveIcs: (url: string) => invoke<void>("save_ics", { url }),
  meetings: (from: number, to: number, force = false) =>
    invoke<Meeting[]>("meetings", { from, to, force }),
  testAzure: (org: string, project: string, pat: string | null) =>
    invoke<string>("test_azure", { org, project, pat }),
  testIcs: (url: string | null) => {
    const from = Math.floor(Date.now() / 1000);
    return invoke<string>("test_ics", { url, from, to: from + 7 * 86400 });
  },
  listTasks: () => invoke<Task[]>("list_tasks"),
  addLocalTask: (title: string) => invoke<Task>("add_local_task", { title }),
  archiveTask: (id: number) => invoke<void>("archive_task", { id }),
  /** `date` is YYYY-MM-DD; the half-day only decides where the entry shows in the planning. */
  addTime: (id: number, minutes: number, date: string, slot: Slot) =>
    invoke<void>("add_time", { id, minutes, start: slotStart(date, slot) }),
  updateEntry: (id: number, minutes: number, start: number) => invoke<void>("update_entry", { id, minutes, start }),
  deleteEntry: (id: number) => invoke<void>("delete_entry", { id }),
  addPlan: (id: number, day: string, slot: Slot) => invoke<void>("add_plan", { id, day, slot }),
  listPlans: (day: string) => invoke<PlanItem[]>("list_plans", { day }),
  movePlan: (id: number, slot: Slot) => invoke<void>("move_plan", { id, slot }),
  deletePlan: (id: number) => invoke<void>("delete_plan", { id }),
  startTask: (id: number) => invoke<void>("start_task", { id }),
  stopTimer: () => invoke<void>("stop_timer"),
  current: () => invoke<Current | null>("current"),
  dayEntries: (from: number, to: number) => invoke<DayEntry[]>("day_entries", { from, to }),
  recap: (from: number, to: number) => invoke<Recap>("recap", { from, to }),
  syncAzure: () => invoke<number>("sync_azure"),
  boardStates: () => invoke<StateDef[]>("board_states"),
  moveTask: (id: number, newState: string) => invoke<void>("move_task", { id, newState }),
  toggleWindow: (label: string) => invoke<void>("toggle_window", { label }),
  pushTime: (id: number) => invoke<number>("push_time", { id }),
};

export function fmt(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(h)}:${pad(m)}:${pad(s % 60)}`;
}

/** Local-day boundaries [from, to) as unix seconds for a YYYY-MM-DD string. */
export function dayRange(date: string): [number, number] {
  const [y, m, d] = date.split("-").map(Number);
  const from = new Date(y, m - 1, d).getTime() / 1000;
  const to = new Date(y, m - 1, d + 1).getTime() / 1000;
  return [from, to];
}

export function todayStr(): string {
  const n = new Date();
  const pad = (v: number) => String(v).padStart(2, "0");
  return `${n.getFullYear()}-${pad(n.getMonth() + 1)}-${pad(n.getDate())}`;
}

/** Half-day of a timestamp: before 13:00 local time is the morning. */
export function slotOf(ts: number): Slot {
  return new Date(ts * 1000).getHours() < 13 ? "AM" : "PM";
}

/** Nominal start of a half-day (09:00 or 14:00 local) for entries logged without a real time. */
export function slotStart(date: string, slot: Slot): number {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(y, m - 1, d, slot === "AM" ? 9 : 14).getTime() / 1000;
}
