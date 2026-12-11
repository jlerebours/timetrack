//! RPC surface: one handler per former Tauri command, addressed by name with camelCase JSON args.
//! Runs on a blocking thread; the DB lock is never held during network requests.

use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::Value;
use std::sync::Mutex;
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use timetrack_core::azure::Client;
use timetrack_core::db::Db;

pub struct Ctx {
    pub db: Mutex<Db>,
    ics_cache: Mutex<Option<(Instant, String)>>,
}

impl Ctx {
    pub fn new(db: Db) -> Self {
        Self { db: Mutex::new(db), ics_cache: Mutex::new(None) }
    }
}

type R = Result<Value, String>;

fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

fn e<E: std::fmt::Display>(err: E) -> String {
    err.to_string()
}

fn ok<T: Serialize>(v: T) -> R {
    serde_json::to_value(v).map_err(e)
}

fn args<T: DeserializeOwned>(v: &Value) -> Result<T, String> {
    serde_json::from_value(if v.is_null() { Value::Object(Default::default()) } else { v.clone() }).map_err(e)
}

// Secrets live in the server database (inside the data volume), never in the UI.
const PAT_KEY: &str = "secret_pat";
const ICS_KEY: &str = "secret_ics";

fn secret(db: &Db, key: &str) -> Option<String> {
    db.get_setting(key).ok().flatten().filter(|v| !v.is_empty())
}

fn client(db: &Db) -> Result<Client, String> {
    let org = db.get_setting("org").map_err(e)?.unwrap_or_default();
    let project = db.get_setting("project").map_err(e)?.unwrap_or_default();
    let pat = secret(db, PAT_KEY).ok_or("No PAT configured")?;
    if org.is_empty() || project.is_empty() {
        return Err("Azure DevOps organization/project not configured".into());
    }
    Ok(Client::new(&org, &project, &pat))
}

fn closed_days_of(db: &Db) -> u32 {
    db.get_setting("closed_days").ok().flatten().and_then(|v| v.parse().ok()).unwrap_or(7)
}

fn team_epic_of(db: &Db) -> String {
    db.get_setting("team_epic")
        .ok()
        .flatten()
        .filter(|v| !v.trim().is_empty())
        .unwrap_or_else(|| "DevOps".into())
}

#[derive(Serialize)]
struct Config {
    org: String,
    project: String,
    has_pat: bool,
    closed_days: u32,
    team_epic: String,
    team_members: String,
    has_ics: bool,
    timezone: String,
}

/// Declares the typed camelCase arguments of one command.
macro_rules! a {
    ($v:expr, { $($f:ident : $t:ty),* $(,)? }) => {{
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct A { $( #[serde(default)] $f: $t ),* }
        args::<A>($v)?
    }};
}

pub fn dispatch(ctx: &Ctx, cmd: &str, v: &Value) -> R {
    let lock = || ctx.db.lock().map_err(e);
    match cmd {
        "get_config" => {
            let db = lock()?;
            ok(Config {
                org: db.get_setting("org").map_err(e)?.unwrap_or_default(),
                project: db.get_setting("project").map_err(e)?.unwrap_or_default(),
                has_pat: secret(&db, PAT_KEY).is_some(),
                closed_days: closed_days_of(&db),
                team_epic: team_epic_of(&db),
                team_members: db.get_setting("team_members").map_err(e)?.unwrap_or_default(),
                has_ics: secret(&db, ICS_KEY).is_some(),
                timezone: db.get_setting("timezone").map_err(e)?.unwrap_or_default(),
            })
        }
        "save_config" => {
            let a = a!(v, { org: String, project: String, pat: Option<String> });
            let db = lock()?;
            db.set_setting("org", a.org.trim()).map_err(e)?;
            db.set_setting("project", a.project.trim()).map_err(e)?;
            if let Some(pat) = a.pat.filter(|p| !p.trim().is_empty()) {
                db.set_setting(PAT_KEY, pat.trim()).map_err(e)?;
            }
            ok(())
        }
        "save_ics" => {
            let a = a!(v, { url: String });
            lock()?.set_setting(ICS_KEY, a.url.trim()).map_err(e)?;
            *ctx.ics_cache.lock().map_err(e)? = None;
            ok(())
        }
        "set_team_members" => {
            let a = a!(v, { members: String });
            ok(lock()?.set_setting("team_members", a.members.trim()).map_err(e)?)
        }
        "set_team_epic" => {
            let a = a!(v, { title: String });
            ok(lock()?.set_setting("team_epic", a.title.trim()).map_err(e)?)
        }
        "set_closed_days" => {
            let a = a!(v, { days: u32 });
            ok(lock()?.set_setting("closed_days", &a.days.to_string()).map_err(e)?)
        }
        "set_timezone" => {
            let a = a!(v, { tz: String });
            ok(lock()?.set_setting("timezone", a.tz.trim()).map_err(e)?)
        }
        "test_azure" => {
            let a = a!(v, { org: String, project: String, pat: Option<String> });
            let stored = secret(&*lock()?, PAT_KEY);
            let pat = a.pat.filter(|p| !p.trim().is_empty()).or(stored).ok_or("No PAT configured")?;
            if a.org.trim().is_empty() || a.project.trim().is_empty() {
                return Err("Organization and project are required".into());
            }
            ok(Client::new(&a.org, &a.project, pat.trim()).check().map_err(e)?)
        }
        "test_ics" => {
            let a = a!(v, { url: Option<String>, from: i64, to: i64 });
            let stored = secret(&*lock()?, ICS_KEY);
            let url = a.url.filter(|u| !u.trim().is_empty()).or(stored).ok_or("No calendar link configured")?;
            let body = timetrack_core::ics::fetch(url.trim()).map_err(e)?;
            if !body.contains("BEGIN:VCALENDAR") {
                return Err("The link did not return an iCalendar file".into());
            }
            let n = timetrack_core::ics::meetings_between(&body, a.from, a.to).len();
            ok(format!("Calendar OK — {n} meetings in the next 7 days"))
        }
        "meetings" => {
            let a = a!(v, { from: i64, to: i64, force: Option<bool> });
            let Some(url) = secret(&*lock()?, ICS_KEY) else { return ok(Vec::<()>::new()) };
            let cached = ctx
                .ics_cache
                .lock()
                .map_err(e)?
                .as_ref()
                .filter(|(t, _)| !a.force.unwrap_or(false) && t.elapsed().as_secs() < 3600)
                .map(|(_, b)| b.clone());
            let body = match cached {
                Some(b) => b,
                None => {
                    let body = timetrack_core::ics::fetch(&url).map_err(e)?;
                    *ctx.ics_cache.lock().map_err(e)? = Some((Instant::now(), body.clone()));
                    body
                }
            };
            ok(timetrack_core::ics::meetings_between(&body, a.from, a.to))
        }
        "team_items" => {
            let (client, epic, hidden) = {
                let db = lock()?;
                let mut hidden = db.states_in_category("Completed").map_err(e)?;
                hidden.extend(db.states_in_category("Removed").map_err(e)?);
                hidden.extend(["Closed", "Done", "Removed"].map(String::from));
                (client(&db)?, team_epic_of(&db), hidden)
            };
            ok(client.fetch_team(&epic, &hidden).map_err(e)?)
        }
        "assign_item" => {
            let a = a!(v, { id: i64, who: Option<String> });
            let client = client(&*lock()?)?;
            let who = match a.who {
                Some(w) => w,
                None => client.me().map_err(e)?,
            };
            ok(client.assign(a.id, &who).map_err(e)?)
        }
        "search_azure" => {
            let a = a!(v, { query: String });
            let client = client(&*lock()?)?;
            let items = client.search(&a.query).map_err(e)?;
            let mut types: Vec<String> = items.iter().map(|i| i.item_type.clone()).collect();
            types.sort();
            types.dedup();
            let missing: Vec<String> = {
                let db = lock()?;
                types.into_iter().filter(|t| !t.is_empty() && !db.has_states_for(t).unwrap_or(true)).collect()
            };
            let fetched = missing
                .into_iter()
                .map(|t| client.fetch_states(&t).map(|d| (t, d)))
                .collect::<Result<Vec<_>, _>>()
                .map_err(e)?;
            let db = lock()?;
            for (t, defs) in &fetched {
                db.replace_states(t, defs).map_err(e)?;
            }
            let tasks = items.iter().map(|i| db.adopt_azure_task(i).map_err(e)).collect::<Result<Vec<_>, _>>()?;
            ok(tasks)
        }
        "sync_azure" => {
            let (client, closed_days, closed_states, removed_states) = {
                let db = lock()?;
                (
                    client(&db)?,
                    closed_days_of(&db),
                    db.states_in_category("Completed").map_err(e)?,
                    db.states_in_category("Removed").map_err(e)?,
                )
            };
            let items = client.fetch_assigned(closed_days, &closed_states, &removed_states).map_err(e)?;
            let mut types: Vec<String> = items.iter().map(|i| i.item_type.clone()).collect();
            types.sort();
            types.dedup();
            let mut states = Vec::new();
            for t in types.iter().filter(|t| !t.is_empty()) {
                states.push((t.clone(), client.fetch_states(t).map_err(e)?));
            }
            let db = lock()?;
            for (t, defs) in &states {
                db.replace_states(t, defs).map_err(e)?;
            }
            db.upsert_azure_tasks(&items).map_err(e)?;
            ok(items.len())
        }
        "board_states" => ok(lock()?.list_states().map_err(e)?),
        "move_task" => {
            let a = a!(v, { id: i64, new_state: String, original_estimate: Option<f64> });
            let (task, client) = {
                let db = lock()?;
                let task = db.get_task(a.id).map_err(e)?;
                if task.source == "local" {
                    return ok(db.set_state(a.id, &a.new_state).map_err(e)?);
                }
                (task, client(&db)?)
            };
            let azure_id = task.azure_id.ok_or("Not an Azure task")?;
            client.update_state(azure_id, &a.new_state, a.original_estimate).map_err(e)?;
            ok(lock()?.set_state(a.id, &a.new_state).map_err(e)?)
        }
        "push_time" => {
            let a = a!(v, { id: i64, original_estimate: Option<f64> });
            let (client, task, allowed) = {
                let db = lock()?;
                let task = db.get_task(a.id).map_err(e)?;
                let allowed = db.can_push(&task).map_err(e)?;
                (client(&db)?, task, allowed)
            };
            let azure_id = task.azure_id.ok_or("Local tasks cannot be pushed")?;
            if !allowed {
                return Err("Time cannot be pushed while the ticket is still new".into());
            }
            let delta = task.total_seconds - task.pushed_seconds;
            if delta <= 0 {
                return Err("Nothing to push".into());
            }
            let hours = (delta as f64 / 3600.0 * 100.0).round() / 100.0;
            if hours <= 0.0 {
                return Err("Less than 36 seconds to push".into());
            }
            client.push_completed_work(azure_id, hours, a.original_estimate).map_err(e)?;
            // Only the pushed (rounded) amount is marked, so rounding remainders carry over.
            lock()?
                .mark_pushed(a.id, task.pushed_seconds + (hours * 3600.0).round() as i64)
                .map_err(e)?;
            ok(hours)
        }

        "list_tasks" => ok(lock()?.list_tasks().map_err(e)?),
        // Everything the desktop tray needs in one call: the running task and what can be started.
        "tray_state" => {
            let db = lock()?;
            let tasks = db.list_tasks().map_err(e)?;
            let mut startable = Vec::new();
            for t in tasks {
                if db.can_start(&t).map_err(e)? {
                    startable.push(t);
                }
            }
            ok(serde_json::json!({ "current": db.current(now()).map_err(e)?, "startable": startable }))
        }
        "add_local_task" => {
            let a = a!(v, { title: String });
            ok(lock()?.create_local_task(&a.title).map_err(e)?)
        }
        "archive_task" => {
            let a = a!(v, { id: i64 });
            ok(lock()?.archive_task(a.id).map_err(e)?)
        }
        "list_todos" => ok(lock()?.list_todos().map_err(e)?),
        "add_todo" => {
            let a = a!(v, { title: String });
            ok(lock()?.add_todo(&a.title).map_err(e)?)
        }
        "set_todo_done" => {
            let a = a!(v, { id: i64, done: bool });
            ok(lock()?.set_todo_done(a.id, a.done).map_err(e)?)
        }
        "delete_todo" => {
            let a = a!(v, { id: i64 });
            ok(lock()?.delete_todo(a.id).map_err(e)?)
        }
        "promote_todo" => {
            let a = a!(v, { id: i64 });
            ok(lock()?.promote_todo(a.id).map_err(e)?)
        }

        "start_task" => {
            let a = a!(v, { id: i64 });
            let db = lock()?;
            let task = db.get_task(a.id).map_err(e)?;
            if !db.can_start(&task).map_err(e)? {
                return Err("The timer can only be started on tickets in an in-progress state".into());
            }
            ok(db.start_timer(a.id, now()).map_err(e)?)
        }
        "stop_timer" => ok(lock()?.stop_timer(now()).map_err(e)?),
        "stop_timer_at" => {
            let a = a!(v, { end: i64 });
            ok(lock()?.stop_timer_at(a.end, now()).map_err(e)?)
        }
        "current" => ok(lock()?.current(now()).map_err(e)?),
        "add_time" => {
            let a = a!(v, { id: i64, minutes: i64, start: i64 });
            let db = lock()?;
            let task = db.get_task(a.id).map_err(e)?;
            if task.source == "local" && task.state.as_deref() != Some("Doing") {
                db.set_state(a.id, "Doing").map_err(e)?;
            }
            let task = db.get_task(a.id).map_err(e)?;
            if !db.can_log(&task).map_err(e)? {
                return Err("Time cannot be logged on a ticket that is still new".into());
            }
            ok(db.add_manual_time(a.id, a.minutes * 60, a.start).map_err(e)?)
        }
        "update_entry" => {
            let a = a!(v, { id: i64, minutes: i64, start: i64 });
            ok(lock()?.update_entry(a.id, a.minutes * 60, a.start).map_err(e)?)
        }
        "delete_entry" => {
            let a = a!(v, { id: i64 });
            ok(lock()?.delete_entry(a.id).map_err(e)?)
        }
        "day_entries" => {
            let a = a!(v, { from: i64, to: i64 });
            ok(lock()?.day_entries(a.from, a.to, now()).map_err(e)?)
        }
        "recap" => {
            let a = a!(v, { from: i64, to: i64 });
            ok(lock()?.recap(a.from, a.to, now()).map_err(e)?)
        }

        "add_plan" => {
            let a = a!(v, { id: i64, day: String, slot: String });
            ok(lock()?.add_plan(a.id, &a.day, &a.slot).map_err(e)?)
        }
        "list_plans" => {
            let a = a!(v, { day: String });
            ok(lock()?.list_plans(&a.day).map_err(e)?)
        }
        "move_plan" => {
            let a = a!(v, { id: i64, slot: String });
            ok(lock()?.move_plan(a.id, &a.slot).map_err(e)?)
        }
        "delete_plan" => {
            let a = a!(v, { id: i64 });
            ok(lock()?.delete_plan(a.id).map_err(e)?)
        }
        "get_note" => {
            let a = a!(v, { day: String });
            ok(lock()?.get_note(&a.day).map_err(e)?)
        }
        "set_note" => {
            let a = a!(v, { day: String, body: String });
            ok(lock()?.set_note(&a.day, &a.body).map_err(e)?)
        }
        other => Err(format!("unknown command: {other}")),
    }
}
