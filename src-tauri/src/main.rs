use serde::Serialize;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};
use timetrack_core::azure::{Client, TeamData};
use timetrack_core::db::{Current, Db, Recap, StateDef, Task};

struct AppState {
    db: Mutex<Db>,
    ics_cache: Mutex<Option<(std::time::Instant, String)>>,
    paused: Mutex<Option<i64>>,
}

type CmdResult<T> = Result<T, String>;

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn e<E: std::fmt::Display>(err: E) -> String {
    err.to_string()
}

const KEYRING_SERVICE: &str = "timetrack";
const KEYRING_USER: &str = "azure-devops-pat";

fn pat_entry() -> CmdResult<keyring::Entry> {
    keyring::Entry::new(KEYRING_SERVICE, KEYRING_USER).map_err(e)
}

fn get_pat() -> Option<String> {
    pat_entry().ok()?.get_password().ok()
}

const ICS_USER: &str = "outlook-ics-url";

fn get_ics_url() -> Option<String> {
    keyring::Entry::new(KEYRING_SERVICE, ICS_USER).ok()?.get_password().ok().filter(|u| !u.is_empty())
}

/// Stores the published calendar URL (a secret link) in the keyring; empty clears it.
#[tauri::command]
fn save_ics(state: State<AppState>, url: String) -> CmdResult<()> {
    let entry = keyring::Entry::new(KEYRING_SERVICE, ICS_USER).map_err(e)?;
    let url = url.trim();
    if url.is_empty() {
        let _ = entry.delete_credential();
    } else {
        entry.set_password(url).map_err(e)?;
    }
    *state.ics_cache.lock().map_err(e)? = None;
    Ok(())
}

/// Tests the Azure DevOps connection with the given (unsaved) form values; the stored PAT is used if none is given.
#[tauri::command]
async fn test_azure(org: String, project: String, pat: Option<String>) -> CmdResult<String> {
    let pat = pat.filter(|p| !p.trim().is_empty()).or_else(get_pat).ok_or("No PAT configured")?;
    if org.trim().is_empty() || project.trim().is_empty() {
        return Err("Organization and project are required".into());
    }
    let client = Client::new(&org, &project, pat.trim());
    tauri::async_runtime::spawn_blocking(move || client.check())
        .await
        .map_err(e)?
        .map_err(e)
}

/// Tests the calendar link (the typed one, else the stored one) and counts upcoming meetings.
#[tauri::command]
async fn test_ics(url: Option<String>, from: i64, to: i64) -> CmdResult<String> {
    let url = url.filter(|u| !u.trim().is_empty()).or_else(get_ics_url).ok_or("No calendar link configured")?;
    tauri::async_runtime::spawn_blocking(move || {
        let body = timetrack_core::ics::fetch(url.trim())?;
        if !body.contains("BEGIN:VCALENDAR") {
            return Err("The link did not return an iCalendar file".to_string());
        }
        let n = timetrack_core::ics::meetings_between(&body, from, to).len();
        Ok(format!("Calendar OK — {n} meetings in the next 7 days"))
    })
    .await
    .map_err(e)?
}

/// Meetings overlapping [from, to) from the published ICS calendar (cached for 1 hour unless `force`).
#[tauri::command]
async fn meetings(app: AppHandle, from: i64, to: i64, force: Option<bool>) -> CmdResult<Vec<timetrack_core::ics::Meeting>> {
    let Some(url) = get_ics_url() else { return Ok(Vec::new()) };
    let cached = {
        let state = app.state::<AppState>();
        let cache = state.ics_cache.lock().map_err(e)?;
        cache
            .as_ref()
            .filter(|(t, _)| !force.unwrap_or(false) && t.elapsed().as_secs() < 3600)
            .map(|(_, body)| body.clone())
    };
    let body = match cached {
        Some(b) => b,
        None => {
            let body = tauri::async_runtime::spawn_blocking(move || timetrack_core::ics::fetch(&url))
            .await
            .map_err(e)??;
            let state = app.state::<AppState>();
            *state.ics_cache.lock().map_err(e)? = Some((std::time::Instant::now(), body.clone()));
            body
        }
    };
    Ok(timetrack_core::ics::meetings_between(&body, from, to))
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
    sync_url: String,
    has_sync_token: bool,
}

const SYNC_USER: &str = "sync-token";

fn get_sync_token() -> Option<String> {
    keyring::Entry::new(KEYRING_SERVICE, SYNC_USER).ok()?.get_password().ok().filter(|t| !t.is_empty())
}

/// Stores the sync server URL (and token in the keyring); an empty URL disables syncing.
#[tauri::command]
fn save_sync(state: State<AppState>, url: String, token: Option<String>) -> CmdResult<()> {
    state.db.lock().map_err(e)?.set_setting("sync_url", url.trim()).map_err(e)?;
    if let Some(token) = token.filter(|t| !t.trim().is_empty()) {
        keyring::Entry::new(KEYRING_SERVICE, SYNC_USER)
            .map_err(e)?
            .set_password(token.trim())
            .map_err(e)?;
    }
    Ok(())
}

/// One sync round-trip: upload the snapshot, apply what the phone queued, acknowledge it next time.
fn sync_once(app: &AppHandle, ack: &mut Vec<i64>) -> Result<usize, String> {
    let state = app.state::<AppState>();
    let url = state.db.lock().map_err(e)?.get_setting("sync_url").map_err(e)?.unwrap_or_default();
    if url.is_empty() {
        return Ok(0);
    }
    let token = get_sync_token().ok_or("no sync token stored")?;
    let snapshot = state.db.lock().map_err(e)?.snapshot(now()).map_err(e)?;
    let req = timetrack_core::sync::SyncRequest { snapshot, ack: std::mem::take(ack) };
    let resp = timetrack_core::sync::sync(&url, &token, &req).map_err(e)?;
    let applied = state.db.lock().map_err(e)?.apply_commands(&resp.commands, now()).map_err(e)?;
    let n = applied.len();
    *ack = applied;
    Ok(n)
}

#[tauri::command]
async fn test_sync(app: AppHandle) -> CmdResult<String> {
    tauri::async_runtime::spawn_blocking(move || {
        if get_sync_token().is_none() {
            return Err("save a token first".to_string());
        }
        sync_once(&app, &mut Vec::new()).map(|n| format!("Connected ({n} command(s) applied)"))
    })
    .await
    .map_err(e)?
}

fn client(db: &Db) -> CmdResult<Client> {
    let org = db.get_setting("org").map_err(e)?.unwrap_or_default();
    let project = db.get_setting("project").map_err(e)?.unwrap_or_default();
    let pat = get_pat().ok_or("No PAT configured")?;
    if org.is_empty() || project.is_empty() {
        return Err("Azure DevOps organization/project not configured".into());
    }
    Ok(Client::new(&org, &project, &pat))
}

fn closed_days_of(db: &Db) -> u32 {
    db.get_setting("closed_days")
        .ok()
        .flatten()
        .and_then(|v| v.parse().ok())
        .unwrap_or(7)
}

fn team_epic_of(db: &Db) -> String {
    db.get_setting("team_epic")
        .ok()
        .flatten()
        .filter(|v| !v.trim().is_empty())
        .unwrap_or_else(|| "DevOps".into())
}

#[tauri::command]
fn set_team_members(state: State<AppState>, members: String) -> CmdResult<()> {
    state.db.lock().map_err(e)?.set_setting("team_members", members.trim()).map_err(e)
}

#[tauri::command]
fn set_team_epic(state: State<AppState>, title: String) -> CmdResult<()> {
    state.db.lock().map_err(e)?.set_setting("team_epic", title.trim()).map_err(e)
}

#[tauri::command]
async fn team_items(app: AppHandle) -> CmdResult<TeamData> {
    let (client, epic, hidden) = {
        let state = app.state::<AppState>();
        let db = state.db.lock().map_err(e)?;
        let mut hidden = db.states_in_category("Completed").map_err(e)?;
        hidden.extend(db.states_in_category("Removed").map_err(e)?);
        hidden.extend(["Closed", "Done", "Removed"].map(String::from));
        (client(&db)?, team_epic_of(&db), hidden)
    };
    tauri::async_runtime::spawn_blocking(move || client.fetch_team(&epic, &hidden))
        .await
        .map_err(e)?
        .map_err(e)
}

/// Assigns a ticket; `who` = None assigns to the PAT owner, empty string unassigns.
#[tauri::command]
async fn assign_item(app: AppHandle, id: i64, who: Option<String>) -> CmdResult<()> {
    let client = {
        let state = app.state::<AppState>();
        let db = state.db.lock().map_err(e)?;
        client(&db)?
    };
    tauri::async_runtime::spawn_blocking(move || {
        let who = match who {
            Some(w) => w,
            None => client.me()?,
        };
        client.assign(id, &who)
    })
    .await
    .map_err(e)?
    .map_err(e)
}

#[tauri::command]
fn set_closed_days(state: State<AppState>, days: u32) -> CmdResult<()> {
    state.db.lock().map_err(e)?.set_setting("closed_days", &days.to_string()).map_err(e)
}

#[tauri::command]
fn set_timezone(state: State<AppState>, tz: String) -> CmdResult<()> {
    state.db.lock().map_err(e)?.set_setting("timezone", tz.trim()).map_err(e)
}

/// Searches Azure for any ticket (any state) and stores the results off-board so they can be planned or logged.
#[tauri::command]
async fn search_azure(app: AppHandle, query: String) -> CmdResult<Vec<Task>> {
    let client = {
        let state = app.state::<AppState>();
        let db = state.db.lock().map_err(e)?;
        client(&db)?
    };
    let (items, states) = tauri::async_runtime::spawn_blocking(move || {
        let items = client.search(&query)?;
        let mut types: Vec<String> = items.iter().map(|i| i.item_type.clone()).collect();
        types.sort();
        types.dedup();
        Ok::<_, timetrack_core::Error>((items, (client, types)))
    })
    .await
    .map_err(e)?
    .map_err(e)?;
    let (client, types) = states;
    let missing: Vec<String> = {
        let state = app.state::<AppState>();
        let db = state.db.lock().map_err(e)?;
        types
            .into_iter()
            .filter(|t| !t.is_empty() && !db.has_states_for(t).unwrap_or(true))
            .collect()
    };
    let fetched = tauri::async_runtime::spawn_blocking(move || {
        missing
            .into_iter()
            .map(|t| client.fetch_states(&t).map(|d| (t, d)))
            .collect::<Result<Vec<_>, _>>()
    })
    .await
    .map_err(e)?
    .map_err(e)?;
    let state = app.state::<AppState>();
    let db = state.db.lock().map_err(e)?;
    for (t, defs) in &fetched {
        db.replace_states(t, defs).map_err(e)?;
    }
    items.iter().map(|i| db.adopt_azure_task(i).map_err(e)).collect()
}

#[tauri::command]
fn get_config(state: State<AppState>) -> CmdResult<Config> {
    let db = state.db.lock().map_err(e)?;
    Ok(Config {
        org: db.get_setting("org").map_err(e)?.unwrap_or_default(),
        project: db.get_setting("project").map_err(e)?.unwrap_or_default(),
        has_pat: get_pat().is_some(),
        closed_days: closed_days_of(&db),
        team_epic: team_epic_of(&db),
        team_members: db.get_setting("team_members").map_err(e)?.unwrap_or_default(),
        has_ics: get_ics_url().is_some(),
        timezone: db.get_setting("timezone").map_err(e)?.unwrap_or_default(),
        sync_url: db.get_setting("sync_url").map_err(e)?.unwrap_or_default(),
        has_sync_token: get_sync_token().is_some(),
    })
}

#[tauri::command]
fn save_config(state: State<AppState>, org: String, project: String, pat: Option<String>) -> CmdResult<()> {
    let db = state.db.lock().map_err(e)?;
    db.set_setting("org", org.trim()).map_err(e)?;
    db.set_setting("project", project.trim()).map_err(e)?;
    if let Some(pat) = pat.filter(|p| !p.trim().is_empty()) {
        pat_entry()?.set_password(pat.trim()).map_err(e)?;
    }
    Ok(())
}

#[tauri::command]
fn list_tasks(state: State<AppState>) -> CmdResult<Vec<Task>> {
    state.db.lock().map_err(e)?.list_tasks().map_err(e)
}

#[tauri::command]
fn list_todos(state: State<AppState>) -> CmdResult<Vec<timetrack_core::db::Todo>> {
    state.db.lock().map_err(e)?.list_todos().map_err(e)
}

#[tauri::command]
fn add_todo(state: State<AppState>, title: String) -> CmdResult<()> {
    state.db.lock().map_err(e)?.add_todo(&title).map_err(e)
}

#[tauri::command]
fn set_todo_done(state: State<AppState>, id: i64, done: bool) -> CmdResult<()> {
    state.db.lock().map_err(e)?.set_todo_done(id, done).map_err(e)
}

#[tauri::command]
fn delete_todo(state: State<AppState>, id: i64) -> CmdResult<()> {
    state.db.lock().map_err(e)?.delete_todo(id).map_err(e)
}

#[tauri::command]
fn promote_todo(state: State<AppState>, id: i64) -> CmdResult<Task> {
    state.db.lock().map_err(e)?.promote_todo(id).map_err(e)
}

#[tauri::command]
fn add_local_task(state: State<AppState>, title: String) -> CmdResult<Task> {
    state.db.lock().map_err(e)?.create_local_task(&title).map_err(e)
}

#[tauri::command]
fn archive_task(state: State<AppState>, id: i64) -> CmdResult<()> {
    state.db.lock().map_err(e)?.archive_task(id).map_err(e)
}

#[tauri::command]
fn start_task(state: State<AppState>, id: i64) -> CmdResult<()> {
    let db = state.db.lock().map_err(e)?;
    let task = db.get_task(id).map_err(e)?;
    if !db.can_start(&task).map_err(e)? {
        return Err("The timer can only be started on tickets in an in-progress state".into());
    }
    db.start_timer(id, now()).map_err(e)
}

/// Adds a finished time entry (minutes) without running the timer, on the day starting at `day`
/// (unix seconds).
#[tauri::command]
fn add_time(state: State<AppState>, id: i64, minutes: i64, start: i64) -> CmdResult<()> {
    let db = state.db.lock().map_err(e)?;
    let task = db.get_task(id).map_err(e)?;
    if task.source == "local" && task.state.as_deref() != Some("Doing") {
        db.set_state(id, "Doing").map_err(e)?;
    }
    let task = db.get_task(id).map_err(e)?;
    if !db.can_log(&task).map_err(e)? {             return Err("Time cannot be logged on a ticket that is still new".into());
    }
    db.add_manual_time(id, minutes * 60, start).map_err(e)
}

#[tauri::command]
fn stop_timer_at(state: State<AppState>, end: i64) -> CmdResult<()> {
    state.db.lock().map_err(e)?.stop_timer_at(end, now()).map_err(e)
}

#[tauri::command]
fn stop_timer(state: State<AppState>) -> CmdResult<()> {
    state.db.lock().map_err(e)?.stop_timer(now()).map_err(e)
}

#[tauri::command]
fn current(state: State<AppState>) -> CmdResult<Option<Current>> {
    state.db.lock().map_err(e)?.current(now()).map_err(e)
}

#[tauri::command]
fn day_entries(state: State<AppState>, from: i64, to: i64) -> CmdResult<Vec<timetrack_core::db::DayEntry>> {
    state.db.lock().map_err(e)?.day_entries(from, to, now()).map_err(e)
}

#[tauri::command]
fn update_entry(state: State<AppState>, id: i64, minutes: i64, start: i64) -> CmdResult<()> {
    state.db.lock().map_err(e)?.update_entry(id, minutes * 60, start).map_err(e)
}

#[tauri::command]
fn delete_entry(state: State<AppState>, id: i64) -> CmdResult<()> {
    state.db.lock().map_err(e)?.delete_entry(id).map_err(e)
}

#[tauri::command]
fn add_plan(state: State<AppState>, id: i64, day: String, slot: String) -> CmdResult<()> {
    state.db.lock().map_err(e)?.add_plan(id, &day, &slot).map_err(e)
}

#[tauri::command]
fn list_plans(state: State<AppState>, day: String) -> CmdResult<Vec<timetrack_core::db::PlanItem>> {
    state.db.lock().map_err(e)?.list_plans(&day).map_err(e)
}

#[tauri::command]
fn move_plan(state: State<AppState>, id: i64, slot: String) -> CmdResult<()> {
    state.db.lock().map_err(e)?.move_plan(id, &slot).map_err(e)
}

#[tauri::command]
fn get_note(state: State<AppState>, day: String) -> CmdResult<String> {
    state.db.lock().map_err(e)?.get_note(&day).map_err(e)
}

#[tauri::command]
fn set_note(state: State<AppState>, day: String, body: String) -> CmdResult<()> {
    state.db.lock().map_err(e)?.set_note(&day, &body).map_err(e)
}

#[tauri::command]
fn delete_plan(state: State<AppState>, id: i64) -> CmdResult<()> {
    state.db.lock().map_err(e)?.delete_plan(id).map_err(e)
}

#[tauri::command]
fn recap(state: State<AppState>, from: i64, to: i64) -> CmdResult<Recap> {
    state.db.lock().map_err(e)?.recap(from, to, now()).map_err(e)
}

// Network commands are async so they never block the UI thread; the DB lock is not held during requests.
#[tauri::command]
async fn sync_azure(app: AppHandle) -> CmdResult<usize> {
    let client = {
        let state = app.state::<AppState>();
        let db = state.db.lock().map_err(e)?;
        client(&db)?
    };
    let closed_days = {
        let state = app.state::<AppState>();
        let db = state.db.lock().map_err(e)?;
        (
            closed_days_of(&db),
            db.states_in_category("Completed").map_err(e)?,
            db.states_in_category("Removed").map_err(e)?,
        )
    };
    let (closed_days, closed_states, removed_states) = closed_days;
    let (items, states) = tauri::async_runtime::spawn_blocking(move || {
        let items = client.fetch_assigned(closed_days, &closed_states, &removed_states)?;
        let mut types: Vec<String> = items.iter().map(|i| i.item_type.clone()).collect();
        types.sort();
        types.dedup();
        let mut states = Vec::new();
        for t in types.iter().filter(|t| !t.is_empty()) {
            states.push((t.clone(), client.fetch_states(t)?));
        }
        Ok::<_, timetrack_core::Error>((items, states))
    })
    .await
    .map_err(e)?
    .map_err(e)?;
    let state = app.state::<AppState>();
    let db = state.db.lock().map_err(e)?;
    for (t, defs) in &states {
        db.replace_states(t, defs).map_err(e)?;
    }
    db.upsert_azure_tasks(&items).map_err(e)?;
    Ok(items.len())
}

#[tauri::command]
fn board_states(state: State<AppState>) -> CmdResult<Vec<StateDef>> {
    state.db.lock().map_err(e)?.list_states().map_err(e)
}

/// Changes the Azure state of a ticket, then mirrors it locally.
#[tauri::command]
async fn move_task(
    app: AppHandle,
    id: i64,
    new_state: String,
    original_estimate: Option<f64>,
) -> CmdResult<()> {
    let task = {
        let state = app.state::<AppState>();
        let db = state.db.lock().map_err(e)?;
        let task = db.get_task(id).map_err(e)?;
        if task.source == "local" {
            return db.set_state(id, &new_state).map_err(e);
        }
        task
    };
    let client = {
        let state = app.state::<AppState>();
        let db = state.db.lock().map_err(e)?;
        client(&db)?
    };
    let azure_id = task.azure_id.ok_or("Not an Azure task")?;
    let target = new_state.clone();
    tauri::async_runtime::spawn_blocking(move || {
        client.update_state(azure_id, &target, original_estimate)
    })
        .await
        .map_err(e)?
        .map_err(e)?;
    let state = app.state::<AppState>();
    let db = state.db.lock().map_err(e)?;
    db.set_state(id, &new_state).map_err(e)
}

/// Pushes finished-but-unpushed time of an Azure task to CompletedWork (hours, 2 decimals).
#[tauri::command]
async fn push_time(app: AppHandle, id: i64, original_estimate: Option<f64>) -> CmdResult<f64> {
    let (client, task) = {
        let state = app.state::<AppState>();
        let db = state.db.lock().map_err(e)?;
        (client(&db)?, db.get_task(id).map_err(e)?)
    };
    let azure_id = task.azure_id.ok_or("Local tasks cannot be pushed")?;
    let allowed = {
        let state = app.state::<AppState>();
        let db = state.db.lock().map_err(e)?;
        db.can_push(&task).map_err(e)?
    };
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
    tauri::async_runtime::spawn_blocking(move || {
        client.push_completed_work(azure_id, hours, original_estimate)
    })
        .await
        .map_err(e)?
        .map_err(e)?;
    let state = app.state::<AppState>();
    let db = state.db.lock().map_err(e)?;
    // Only the pushed (rounded) amount is marked, so rounding remainders carry over.
    db.mark_pushed(id, task.pushed_seconds + (hours * 3600.0).round() as i64)
        .map_err(e)?;
    Ok(hours)
}

fn toggle(app: &AppHandle, label: &str) {
    if let Some(w) = app.get_webview_window(label) {
        let _ = w.show();
        let _ = w.set_focus();
    }
}

fn hms(secs: i64) -> String {
    format!("{}:{:02}:{:02}", secs / 3600, secs / 60 % 60, secs % 60)
}

/// Rebuilds the tray menu (status, stop, start list) and refreshes the label next to the icon.
fn refresh_tray(app: &AppHandle, last_sig: &mut Option<String>) {
    let (cur, startable, paused) = {
        let state = app.state::<AppState>();
        let Ok(db) = state.db.lock() else { return };
        let cur = db.current(now()).ok().flatten();
        let mut startable = Vec::new();
        if let Ok(tasks) = db.list_tasks() {
            for t in tasks {
                if db.can_start(&t).unwrap_or(false) && cur.as_ref().map_or(true, |c| c.task.id != t.id) {
                    startable.push(t);
                }
            }
        }
        let mut pg = state.paused.lock().unwrap();
        if cur.is_some() {
            *pg = None;
        }
        let paused = pg.and_then(|id| {
            db.list_tasks().ok()?.into_iter().find(|t| t.id == id && db.can_start(t).unwrap_or(false))
        });
        (cur, startable, paused)
    };
    let title = match &cur {
        Some(c) => {
            let name: String = c.task.title.chars().take(28).collect();
            format!(" {} · {}", hms(c.elapsed_seconds), name)
        }
        None => String::new(),
    };
    let sig = format!(
        "{:?}|{:?}|{}",
        cur.as_ref().map(|c| c.task.id),
        paused.as_ref().map(|t| t.id),
        startable.iter().map(|t| t.id.to_string()).collect::<Vec<_>>().join(",")
    );
    let rebuild = last_sig.as_deref() != Some(&sig);
    if rebuild {
        *last_sig = Some(sig);
    }
    let app2 = app.clone();
    let _ = app.run_on_main_thread(move || {
        let Some(tray) = app2.tray_by_id("main") else { return };
        let _ = tray.set_title(Some(title));
        if !rebuild {
            return;
        }
        let build = || -> tauri::Result<Menu<tauri::Wry>> {
            let menu = Menu::new(&app2)?;
            let status = match &cur {
                Some(c) => format!("▶ {}", c.task.title),
                None => "No task running".to_string(),
            };
            if let Some(ctx) = cur.as_ref().and_then(|c| c.task.context.as_ref()).filter(|c| !c.is_empty()) {
                menu.append(&MenuItem::with_id(&app2, "status-ctx", ctx, false, None::<&str>)?)?;
            }
            menu.append(&MenuItem::with_id(&app2, "status", status, false, None::<&str>)?)?;
            if cur.is_some() {
                menu.append(&MenuItem::with_id(&app2, "pause", "Pause", true, None::<&str>)?)?;
                menu.append(&MenuItem::with_id(&app2, "stop", "Stop timer", true, None::<&str>)?)?;
            }
            if let Some(t) = &paused {
                let label = format!("▶ Resume: {}", t.title);
                menu.append(&MenuItem::with_id(&app2, format!("start:{}", t.id), label, true, None::<&str>)?)?;
            }
            {
                let sub = Submenu::with_id(&app2, "start", "Start…", true)?;
                sub.append(&MenuItem::with_id(&app2, "new", "＋ New local task…", true, None::<&str>)?)?;
                if !startable.is_empty() {
                    sub.append(&PredefinedMenuItem::separator(&app2)?)?;
                }
                for t in startable.iter().take(25) {
                    let label = match &t.context {
                        Some(ctx) if !ctx.is_empty() => format!("{} › {}", ctx, t.title),
                        _ => t.title.clone(),
                    };
                    sub.append(&MenuItem::with_id(&app2, format!("start:{}", t.id), label, true, None::<&str>)?)?;
                }
                menu.append(&sub)?;
            }
            menu.append(&PredefinedMenuItem::separator(&app2)?)?;
            menu.append(&MenuItem::with_id(&app2, "main", "Show Timetrack", true, None::<&str>)?)?;
            menu.append(&MenuItem::with_id(&app2, "quit", "Quit", true, None::<&str>)?)?;
            Ok(menu)
        };
        if let Ok(menu) = build() {
            let _ = tray.set_menu(Some(menu));
        }
    });
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            let db = Db::open(&dir.join("timetrack.db"))?;
            app.manage(AppState { db: Mutex::new(db), ics_cache: Mutex::new(None), paused: Mutex::new(None) });

            // Keep the calendar cache warm so the day view never waits on the network.
            let bg = app.handle().clone();
            std::thread::spawn(move || loop {
                if let Some(url) = get_ics_url() {
                    if let Ok(body) = timetrack_core::ics::fetch(&url) {
                        if let Ok(mut cache) = bg.state::<AppState>().ics_cache.lock() {
                            *cache = Some((std::time::Instant::now(), body));
                        }
                    }
                }
                std::thread::sleep(std::time::Duration::from_secs(3000));
            });

            // Phone sync: upload the snapshot and apply queued commands every few seconds.
            let syncer = app.handle().clone();
            std::thread::spawn(move || {
                let mut ack = Vec::new();
                loop {
                    let _ = sync_once(&syncer, &mut ack);
                    std::thread::sleep(std::time::Duration::from_secs(10));
                }
            });

            if let Some(icon) = app.default_window_icon() {
                for (_, w) in app.webview_windows() {
                    let _ = w.set_icon(icon.clone());
                }
            }

            // AppIndicator hides tray icons that have no menu, so start with a static one.
            let initial = Menu::with_items(
                app,
                &[
                    &MenuItem::with_id(app, "main", "Show Timetrack", true, None::<&str>)?,
                    &MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?,
                ],
            )?;
            TrayIconBuilder::with_id("main")
                .icon(app.default_window_icon().unwrap().clone())
                .menu(&initial)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "quit" => app.exit(0),
                    "new" => {
                        toggle(app, "main");
                        let _ = app.emit("new-task", ());
                    }
                    "pause" => {
                    let st = app.state::<AppState>();
                    if let Ok(db) = st.db.lock() {
                        if let Ok(Some(c)) = db.current(now()) {
                            *st.paused.lock().unwrap() = Some(c.task.id);
                        }
                        let _ = db.stop_timer(now());
                    };
                }
                    "stop" => {
                        if let Ok(db) = app.state::<AppState>().db.lock() {
                            let _ = db.stop_timer(now());
                        }
                    }
                    id if id.starts_with("start:") => {
                        if let Ok(task_id) = id[6..].parse::<i64>() {
                            if let Ok(db) = app.state::<AppState>().db.lock() {
                                let _ = db.start_timer(task_id, now());
                            }
                        }
                    }
                    "status" | "status-ctx" | "start" => {}
                    id => toggle(app, id),
                })
                .build(app)?;

            let handle = app.handle().clone();
            std::thread::spawn(move || {
                let mut sig = None;
                let mut tick = 0u32;
                loop {
                    refresh_tray(&handle, &mut sig);
                    tick += 1;
                    // Force a menu rebuild now and then so the task list stays fresh.
                    if tick % 30 == 0 {
                        sig = None;
                    }
                    std::thread::sleep(std::time::Duration::from_secs(1));
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            // The timer lives in the DB, so quitting never loses time.
            if let WindowEvent::CloseRequested { .. } = event {
                if window.label() == "main" {
                    window.app_handle().exit(0);
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_config,
            save_config,
            set_closed_days,
            set_timezone,
            search_azure,
            set_team_epic,
            set_team_members,
            save_ics,
            save_sync,
            test_sync,
            test_azure,
            test_ics,
            meetings,
            team_items,
            assign_item,
            list_tasks,
            add_local_task,
            list_todos,
            add_todo,
            set_todo_done,
            delete_todo,
            promote_todo,
            archive_task,
            start_task,
            stop_timer,
            stop_timer_at,
            current,
            recap,
            day_entries,
            update_entry,
            delete_entry,
            add_plan,
            list_plans,
            move_plan,
            delete_plan,
            sync_azure,
            board_states,
            get_note,
            set_note,
            move_task,
            add_time,
            push_time
        ])
        .run(tauri::generate_context!())
        .expect("error while running Timetrack");
}
