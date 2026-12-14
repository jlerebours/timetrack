/** True inside the desktop shell, where the UI is bundled and the server is remote. */
export const isTauri = "__TAURI_INTERNALS__" in window;

const CONN_KEY = "timetrack-connection";

export interface Connection {
  url: string;
  token: string;
}

export function getConnection(): Connection | null {
  try {
    const c = JSON.parse(localStorage.getItem(CONN_KEY) ?? "null");
    if (c?.token && (c.url || !isTauri)) return c;
  } catch {
    /* ignore corrupt value */
  }
  return null;
}

/** Remembers the server; the desktop tray reads the same values through the shell. */
export async function setConnection(c: Connection | null) {
  if (c) localStorage.setItem(CONN_KEY, JSON.stringify(c));
  else localStorage.removeItem(CONN_KEY);
  if (isTauri) {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("set_connection", { url: c?.url ?? "", token: c?.token ?? "" });
  }
}

export class AuthError extends Error {}

/** Renews the OIDC access token; registered by auth.ts. */
let refresher: (() => Promise<void>) | null = null;
export const setRefresher = (f: () => Promise<void>) => {
  refresher = f;
};

async function rpc<T>(cmd: string, args: Record<string, unknown> = {}, conn = getConnection(), retried = false): Promise<T> {
  if (!conn) throw new AuthError("not connected");
  const base = conn.url.replace(/\/+$/, "");
  let res: Response;
  try {
    res = await fetch(`${base}/api/rpc/${cmd}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${conn.token}` },
      body: JSON.stringify(args),
    });
  } catch {
    throw new Error("server unreachable");
  }
  if (res.status === 401) {
    if (!retried && refresher) {
      try {
        await refresher();
      } catch {
        throw new AuthError("session expired");
      }
      return rpc<T>(cmd, args, getConnection(), true);
    }
    throw new AuthError("session expired");
  }
  const text = await res.text();
  if (!res.ok) throw new Error(text || `HTTP ${res.status}`);
  return text ? JSON.parse(text) : (undefined as T);
}

const call = rpc;

export async function openExternal(url: string) {
  if (isTauri) {
    const { openUrl } = await import("@tauri-apps/plugin-opener");
    await openUrl(url);
  } else window.open(url, "_blank", "noopener");
}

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
  getConfig: () => call<Config>("get_config"),
  saveConfig: (org: string, project: string, pat: string | null) =>
    call<void>("save_config", { org, project, pat }),
  setTimezone: (tz: string) => call<void>("set_timezone", { tz }),
  searchAzure: (query: string) => call<Task[]>("search_azure", { query }),
  setClosedDays: (days: number) => call<void>("set_closed_days", { days }),
  setTeamMembers: (members: string) => call<void>("set_team_members", { members }),
  setTeamEpic: (title: string) => call<void>("set_team_epic", { title }),
  teamItems: () => call<TeamData>("team_items"),
  assignItem: (id: number, who: string | null) => call<void>("assign_item", { id, who }),
  saveIcs: (url: string) => call<void>("save_ics", { url }),
  meetings: (from: number, to: number, force = false) =>
    call<Meeting[]>("meetings", { from, to, force }),
  testAzure: (org: string, project: string, pat: string | null) =>
    call<string>("test_azure", { org, project, pat }),
  testIcs: (url: string | null) => {
    const from = Math.floor(Date.now() / 1000);
    return call<string>("test_ics", { url, from, to: from + 7 * 86400 });
  },
  listTasks: () => call<Task[]>("list_tasks"),
  addLocalTask: (title: string) => call<Task>("add_local_task", { title }),
  listTodos: () => call<Todo[]>("list_todos"),
  addTodo: (title: string) => call<void>("add_todo", { title }),
  setTodoDone: (id: number, done: boolean) => call<void>("set_todo_done", { id, done }),
  deleteTodo: (id: number) => call<void>("delete_todo", { id }),
  promoteTodo: (id: number) => call<Task>("promote_todo", { id }),
  archiveTask: (id: number) => call<void>("archive_task", { id }),
  /** `date` is YYYY-MM-DD; the half-day only decides where the entry shows in the planning. */
  addTime: (id: number, minutes: number, date: string, slot: Slot) =>
    call<void>("add_time", { id, minutes, start: slotStart(date, slot) }),
  updateEntry: (id: number, minutes: number, start: number) => call<void>("update_entry", { id, minutes, start }),
  deleteEntry: (id: number) => call<void>("delete_entry", { id }),
  addPlan: (id: number, day: string, slot: Slot) => call<void>("add_plan", { id, day, slot }),
  listPlans: (day: string) => call<PlanItem[]>("list_plans", { day }),
  movePlan: (id: number, slot: Slot) => call<void>("move_plan", { id, slot }),
  getNote: (day: string) => call<string>("get_note", { day }),
  setNote: (day: string, body: string) => call<void>("set_note", { day, body }),
  deletePlan: (id: number) => call<void>("delete_plan", { id }),
  startTask: (id: number) => call<void>("start_task", { id }),
  stopTimer: () => call<void>("stop_timer"),
  stopTimerAt: (end: number) => call<void>("stop_timer_at", { end }),
  current: () => call<Current | null>("current"),
  dayEntries: (from: number, to: number) => call<DayEntry[]>("day_entries", { from, to }),
  recap: (from: number, to: number) => call<Recap>("recap", { from, to }),
  syncAzure: () => call<number>("sync_azure"),
  boardStates: () => call<StateDef[]>("board_states"),
  moveTask: (id: number, newState: string, originalEstimate?: number) =>
    call<void>("move_task", { id, newState, originalEstimate: originalEstimate ?? null }),
  pushTime: (id: number, originalEstimate?: number) =>
    call<number>("push_time", { id, originalEstimate: originalEstimate ?? null }),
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
