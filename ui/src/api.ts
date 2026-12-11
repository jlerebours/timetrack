import { invoke } from "@tauri-apps/api/core";

export interface Todo {
  id: number;
  title: string;
  done: boolean;
}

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
  timezone: string;
  team_epic: string;
  team_members: string;
  has_ics: boolean;
  sync_url: string;
  has_sync_token: boolean;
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
  setTimezone: (tz: string) => invoke<void>("set_timezone", { tz }),
  searchAzure: (query: string) => invoke<Task[]>("search_azure", { query }),
  setClosedDays: (days: number) => invoke<void>("set_closed_days", { days }),
  setTeamMembers: (members: string) => invoke<void>("set_team_members", { members }),
  setTeamEpic: (title: string) => invoke<void>("set_team_epic", { title }),
  teamItems: () => invoke<TeamData>("team_items"),
  assignItem: (id: number, who: string | null) => invoke<void>("assign_item", { id, who }),
  saveIcs: (url: string) => invoke<void>("save_ics", { url }),
  saveSync: (url: string, token: string | null) => invoke<void>("save_sync", { url, token }),
  testSync: () => invoke<string>("test_sync"),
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
  listTodos: () => invoke<Todo[]>("list_todos"),
  addTodo: (title: string) => invoke<void>("add_todo", { title }),
  setTodoDone: (id: number, done: boolean) => invoke<void>("set_todo_done", { id, done }),
  deleteTodo: (id: number) => invoke<void>("delete_todo", { id }),
  promoteTodo: (id: number) => invoke<Task>("promote_todo", { id }),
  archiveTask: (id: number) => invoke<void>("archive_task", { id }),
  /** `date` is YYYY-MM-DD; the half-day only decides where the entry shows in the planning. */
  addTime: (id: number, minutes: number, date: string, slot: Slot) =>
    invoke<void>("add_time", { id, minutes, start: slotStart(date, slot) }),
  updateEntry: (id: number, minutes: number, start: number) => invoke<void>("update_entry", { id, minutes, start }),
  deleteEntry: (id: number) => invoke<void>("delete_entry", { id }),
  addPlan: (id: number, day: string, slot: Slot) => invoke<void>("add_plan", { id, day, slot }),
  listPlans: (day: string) => invoke<PlanItem[]>("list_plans", { day }),
  movePlan: (id: number, slot: Slot) => invoke<void>("move_plan", { id, slot }),
  getNote: (day: string) => invoke<string>("get_note", { day }),
  setNote: (day: string, body: string) => invoke<void>("set_note", { day, body }),
  deletePlan: (id: number) => invoke<void>("delete_plan", { id }),
  startTask: (id: number) => invoke<void>("start_task", { id }),
  stopTimer: () => invoke<void>("stop_timer"),
  stopTimerAt: (end: number) => invoke<void>("stop_timer_at", { end }),
  current: () => invoke<Current | null>("current"),
  dayEntries: (from: number, to: number) => invoke<DayEntry[]>("day_entries", { from, to }),
  recap: (from: number, to: number) => invoke<Recap>("recap", { from, to }),
  syncAzure: () => invoke<number>("sync_azure"),
  boardStates: () => invoke<StateDef[]>("board_states"),
  moveTask: (id: number, newState: string, originalEstimate?: number) =>
    invoke<void>("move_task", { id, newState, originalEstimate: originalEstimate ?? null }),
  pushTime: (id: number, originalEstimate?: number) =>
    invoke<number>("push_time", { id, originalEstimate: originalEstimate ?? null }),
};

export function fmt(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(h)}:${pad(m)}:${pad(s % 60)}`;
}

/** Local-day boundaries [from, to) as unix seconds for a YYYY-MM-DD string. */
let zone: string | undefined;

/** Time zone used for days, half-days and clocks; empty = the system one. */
export function setTimezone(tz: string) {
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: tz || undefined });
    zone = tz || undefined;
  } catch {
    zone = undefined;
  }
}

export const loadTimezone = () =>
  api.getConfig().then((c) => setTimezone(c.timezone)).catch(() => {});

function wall(ts: number) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
      .formatToParts(new Date(ts * 1000))
      .map((x) => [x.type, Number(x.value)]),
  );
  return p as Record<"year" | "month" | "day" | "hour" | "minute" | "second", number>;
}

/** Unix time of a wall-clock moment in the configured zone (month is 1-based; overflowing days roll over). */
function zoned(y: number, m: number, d: number, h = 0): number {
  const guess = Date.UTC(y, m - 1, d, h) / 1000;
  let ts = guess;
  for (let i = 0; i < 2; i++) {
    const w = wall(ts);
    ts -= Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second) / 1000 - guess;
  }
  return ts;
}

export function dayRange(date: string): [number, number] {
  const [y, m, d] = date.split("-").map(Number);
  return [zoned(y, m, d), zoned(y, m, d + 1)];
}

export function todayStr(): string {
  const w = wall(Date.now() / 1000);
  const pad = (v: number) => String(v).padStart(2, "0");
  return `${w.year}-${pad(w.month)}-${pad(w.day)}`;
}

/** Half-day of a timestamp: before 13:00 is the morning. */
export function slotOf(ts: number): Slot {
  return wall(ts).hour < 13 ? "AM" : "PM";
}

export const currentSlot = (): Slot => slotOf(Date.now() / 1000);

/** Nominal start of a half-day (09:00 or 14:00) for entries logged without a real time. */
export function slotStart(date: string, slot: Slot): number {
  const [y, m, d] = date.split("-").map(Number);
  return zoned(y, m, d, slot === "AM" ? 9 : 14);
}

export function clock(ts: number): string {
  return new Date(ts * 1000).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", timeZone: zone });
}
