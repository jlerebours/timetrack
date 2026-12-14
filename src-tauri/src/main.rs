//! Desktop shell: a window onto the Timetrack server plus a tray with quick timer controls.
//! All data lives on the server; this process only remembers where it is and how to log in.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};

#[derive(Serialize, Deserialize, Clone, Default)]
struct Connection {
    url: String,
    token: String,
}

struct AppState {
    conn: Mutex<Connection>,
    file: std::path::PathBuf,
    paused: Mutex<Option<i64>>,
}

/// Remembers the server for the tray; the token file is readable by the owner only.
#[tauri::command]
fn set_connection(state: State<AppState>, url: String, token: String) -> Result<(), String> {
    let conn = Connection { url: url.trim().trim_end_matches('/').to_string(), token };
    let body = serde_json::to_vec(&conn).map_err(|e| e.to_string())?;
    std::fs::write(&state.file, body).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&state.file, std::fs::Permissions::from_mode(0o600));
    }
    *state.conn.lock().map_err(|e| e.to_string())? = conn;
    Ok(())
}

#[tauri::command]
fn get_connection(state: State<AppState>) -> Connection {
    state.conn.lock().map(|c| c.clone()).unwrap_or_default()
}

fn rpc(app: &AppHandle, cmd: &str, args: Value) -> Result<Value, String> {
    let conn = app.state::<AppState>().conn.lock().map_err(|e| e.to_string())?.clone();
    if conn.url.is_empty() || conn.token.is_empty() {
        return Err("not connected".into());
    }
    let res = ureq::post(&format!("{}/api/rpc/{cmd}", conn.url))
        .set("Authorization", &format!("Bearer {}", conn.token))
        .timeout(Duration::from_secs(10))
        .send_json(args);
    match res {
        Ok(r) => r.into_json::<Value>().map_err(|e| e.to_string()),
        Err(ureq::Error::Status(code, r)) => Err(format!("HTTP {code}: {}", r.into_string().unwrap_or_default())),
        Err(e) => Err(e.to_string()),
    }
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

struct Snapshot {
    cur: Option<Value>,
    fetched: Instant,
    startable: Vec<Value>,
    paused: Option<Value>,
}

fn task_id(t: &Value) -> i64 {
    t["id"].as_i64().unwrap_or(0)
}

fn fetch_snapshot(app: &AppHandle) -> Option<Snapshot> {
    let st = rpc(app, "tray_state", json!({})).ok()?;
    let cur = st["current"].as_object().map(|_| st["current"].clone());
    let cur_id = cur.as_ref().map(|c| task_id(&c["task"]));
    let all: Vec<Value> = st["startable"].as_array().cloned().unwrap_or_default();
    let state = app.state::<AppState>();
    let mut pg = state.paused.lock().unwrap();
    if cur.is_some() {
        *pg = None;
    }
    let paused = pg.and_then(|id| all.iter().find(|t| task_id(t) == id).cloned());
    let startable = all.into_iter().filter(|t| Some(task_id(t)) != cur_id).collect();
    Some(Snapshot { cur, fetched: Instant::now(), startable, paused })
}

fn menu_label(t: &Value) -> String {
    let title = t["title"].as_str().unwrap_or("");
    match t["context"].as_str() {
        Some(ctx) if !ctx.is_empty() => format!("{ctx} › {title}"),
        _ => title.to_string(),
    }
}

/// Updates the label beside the icon every call and rebuilds the menu only when `rebuild` is set.
fn render_tray(app: &AppHandle, snap: &Snapshot, rebuild: bool) {
    let title = match &snap.cur {
        Some(c) => {
            let secs = c["elapsed_seconds"].as_i64().unwrap_or(0) + snap.fetched.elapsed().as_secs() as i64;
            let name: String = c["task"]["title"].as_str().unwrap_or("").chars().take(28).collect();
            format!(" {} · {}", hms(secs), name)
        }
        None => String::new(),
    };
    let cur = snap.cur.clone();
    let startable = snap.startable.clone();
    let paused = snap.paused.clone();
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
                Some(c) => format!("▶ {}", c["task"]["title"].as_str().unwrap_or("")),
                None => "No task running".to_string(),
            };
            if let Some(ctx) = cur.as_ref().and_then(|c| c["task"]["context"].as_str()).filter(|c| !c.is_empty()) {
                menu.append(&MenuItem::with_id(&app2, "status-ctx", ctx, false, None::<&str>)?)?;
            }
            menu.append(&MenuItem::with_id(&app2, "status", status, false, None::<&str>)?)?;
            if cur.is_some() {
                menu.append(&MenuItem::with_id(&app2, "pause", "Pause", true, None::<&str>)?)?;
                menu.append(&MenuItem::with_id(&app2, "stop", "Stop timer", true, None::<&str>)?)?;
            }
            if let Some(t) = &paused {
                let label = format!("▶ Resume: {}", t["title"].as_str().unwrap_or(""));
                menu.append(&MenuItem::with_id(&app2, format!("start:{}", task_id(t)), label, true, None::<&str>)?)?;
            }
            let sub = Submenu::with_id(&app2, "start", "Start…", true)?;
            sub.append(&MenuItem::with_id(&app2, "new", "＋ New local task…", true, None::<&str>)?)?;
            if !startable.is_empty() {
                sub.append(&PredefinedMenuItem::separator(&app2)?)?;
            }
            for t in startable.iter().take(25) {
                sub.append(&MenuItem::with_id(&app2, format!("start:{}", task_id(t)), menu_label(t), true, None::<&str>)?)?;
            }
            menu.append(&sub)?;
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

/// Runs a tray action off the UI thread, then asks the poller to refresh right away.
fn act(app: &AppHandle, f: impl FnOnce(&AppHandle) + Send + 'static) {
    let app = app.clone();
    std::thread::spawn(move || {
        f(&app);
        let _ = app.emit("timer-changed", ());
        POKE.store(true, std::sync::atomic::Ordering::Relaxed);
    });
}

const LOCAL_PORT: u16 = 14201;

static POKE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn main() {
    tauri::Builder::default()
        // OIDC providers refuse custom schemes such as tauri://localhost as redirect URIs, so release
        // builds serve the UI from http://localhost:PORT (register `http://localhost:14201/` as redirect URI).
        .plugin(tauri_plugin_localhost::Builder::new(LOCAL_PORT).build())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            let file = dir.join("connection.json");
            let conn = std::fs::read(&file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
            app.manage(AppState { conn: Mutex::new(conn), file, paused: Mutex::new(None) });

            let url = if cfg!(debug_assertions) {
                tauri::WebviewUrl::App("index.html".into())
            } else {
                tauri::WebviewUrl::External(format!("http://localhost:{LOCAL_PORT}/").parse().unwrap())
            };
            tauri::WebviewWindowBuilder::new(app, "main", url)
                .title("Timetrack")
                .inner_size(1000.0, 680.0)
                .decorations(false)
                .disable_drag_drop_handler()
                .build()?;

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
                    "pause" => act(app, |app| {
                        if let Ok(c) = rpc(app, "current", json!({})) {
                            if c.is_object() {
                                *app.state::<AppState>().paused.lock().unwrap() = Some(task_id(&c["task"]));
                            }
                        }
                        let _ = rpc(app, "stop_timer", json!({}));
                    }),
                    "stop" => act(app, |app| {
                        let _ = rpc(app, "stop_timer", json!({}));
                    }),
                    id if id.starts_with("start:") => {
                        if let Ok(task) = id[6..].parse::<i64>() {
                            act(app, move |app| {
                                let _ = rpc(app, "start_task", json!({ "id": task }));
                            });
                        }
                    }
                    "status" | "status-ctx" | "start" => {}
                    id => toggle(app, id),
                })
                .build(app)?;

            // The server is polled every few seconds; the clock in between is extrapolated locally.
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                let mut snap: Option<Snapshot> = None;
                let mut sig = String::new();
                let mut last_fetch: Option<Instant> = None;
                loop {
                    let due = last_fetch.map_or(true, |t| t.elapsed() >= Duration::from_secs(5));
                    if due || POKE.swap(false, std::sync::atomic::Ordering::Relaxed) {
                        last_fetch = Some(Instant::now());
                        if let Some(s) = fetch_snapshot(&handle) {
                            snap = Some(s);
                        }
                    }
                    if let Some(s) = &snap {
                        let new_sig = format!(
                            "{:?}|{:?}|{}",
                            s.cur.as_ref().map(|c| task_id(&c["task"])),
                            s.paused.as_ref().map(task_id),
                            s.startable.iter().map(|t| task_id(t).to_string()).collect::<Vec<_>>().join(",")
                        );
                        let rebuild = new_sig != sig;
                        sig = new_sig;
                        render_tray(&handle, s, rebuild);
                    }
                    std::thread::sleep(Duration::from_secs(1));
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![set_connection, get_connection])
        .run(tauri::generate_context!())
        .expect("error while running Timetrack");
}
