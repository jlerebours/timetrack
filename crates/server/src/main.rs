//! Self-hosted sync server: stores the desktop snapshot, serves the phone web app and queues
//! the commands sent from the phone until the desktop picks them up.

use axum::extract::{DefaultBodyLimit, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use timetrack_core::sync::{Command, Snapshot, SyncRequest, SyncResponse};

#[derive(Serialize, Deserialize, Default)]
struct Store {
    snapshot: Snapshot,
    pending: Vec<Command>,
    next_id: i64,
}

struct Inner {
    token: String,
    path: PathBuf,
    store: Mutex<Store>,
}

type Shared = Arc<Inner>;

impl Inner {
    fn persist(&self, store: &Store) {
        let tmp = self.path.with_extension("tmp");
        if let Ok(json) = serde_json::to_vec(store) {
            if std::fs::write(&tmp, json).is_ok() {
                let _ = std::fs::rename(&tmp, &self.path);
            }
        }
    }
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    let mut diff = a.len() ^ b.len();
    for i in 0..a.len().max(b.len()) {
        diff |= (a.get(i).copied().unwrap_or(0) ^ b.get(i).copied().unwrap_or(0)) as usize;
    }
    diff == 0
}

/// Checks the bearer token; a wrong one costs a second to slow down guessing.
async fn authorize(st: &Shared, headers: &HeaderMap) -> Result<(), Response> {
    let given = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .unwrap_or("");
    if constant_time_eq(given.as_bytes(), st.token.as_bytes()) {
        Ok(())
    } else {
        tokio::time::sleep(Duration::from_secs(1)).await;
        Err(StatusCode::UNAUTHORIZED.into_response())
    }
}

/// Desktop endpoint: replaces the snapshot, drops acknowledged commands, returns the queue.
async fn sync(State(st): State<Shared>, headers: HeaderMap, Json(req): Json<SyncRequest>) -> Result<Json<SyncResponse>, Response> {
    authorize(&st, &headers).await?;
    let mut store = st.store.lock().unwrap();
    store.snapshot = req.snapshot;
    store.pending.retain(|c| !req.ack.contains(&c.id));
    st.persist(&store);
    Ok(Json(SyncResponse { commands: store.pending.clone() }))
}

#[derive(Serialize)]
struct View<'a> {
    snapshot: &'a Snapshot,
    pending: &'a [Command],
}

/// Phone endpoint: snapshot plus the commands the desktop has not applied yet.
async fn snapshot(State(st): State<Shared>, headers: HeaderMap) -> Result<Response, Response> {
    authorize(&st, &headers).await?;
    let store = st.store.lock().unwrap();
    Ok(Json(View { snapshot: &store.snapshot, pending: &store.pending }).into_response())
}

const MAX_PENDING: usize = 500;

async fn command(State(st): State<Shared>, headers: HeaderMap, Json(mut cmd): Json<Command>) -> Result<Json<Command>, Response> {
    authorize(&st, &headers).await?;
    let mut store = st.store.lock().unwrap();
    if store.pending.len() >= MAX_PENDING {
        return Err(StatusCode::TOO_MANY_REQUESTS.into_response());
    }
    store.next_id += 1;
    cmd.id = store.next_id;
    store.pending.push(cmd.clone());
    st.persist(&store);
    Ok(Json(cmd))
}

async fn index() -> Html<&'static str> {
    Html(include_str!("../web/index.html"))
}

async fn manifest() -> impl IntoResponse {
    ([(header::CONTENT_TYPE, "application/manifest+json")], include_str!("../web/manifest.webmanifest"))
}

async fn health() -> &'static str {
    "ok"
}

fn app(state: Shared) -> Router {
    Router::new()
        .route("/", get(index))
        .route("/manifest.webmanifest", get(manifest))
        .route("/healthz", get(health))
        .route("/api/sync", post(sync))
        .route("/api/snapshot", get(snapshot))
        .route("/api/commands", post(command))
        .layer(DefaultBodyLimit::max(4 * 1024 * 1024))
        .with_state(state)
}

fn load(path: &PathBuf) -> Store {
    std::fs::read(path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

#[tokio::main]
async fn main() {
    let token = std::env::var("TIMETRACK_TOKEN").unwrap_or_default();
    if token.len() < 16 {
        eprintln!("TIMETRACK_TOKEN must be set to a secret of at least 16 characters (e.g. `openssl rand -hex 24`)");
        std::process::exit(1);
    }
    let dir = PathBuf::from(std::env::var("TIMETRACK_DATA").unwrap_or_else(|_| "/data".into()));
    std::fs::create_dir_all(&dir).expect("cannot create data dir");
    let path = dir.join("state.json");
    let addr = std::env::var("TIMETRACK_LISTEN").unwrap_or_else(|_| "0.0.0.0:8080".into());
    let state = Arc::new(Inner { token, store: Mutex::new(load(&path)), path });
    let listener = tokio::net::TcpListener::bind(&addr).await.expect("cannot bind");
    println!("timetrack-server listening on {addr}");
    axum::serve(listener, app(state)).await.unwrap();
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::Request;
    use tower::ServiceExt;

    fn state() -> Shared {
        let path = std::env::temp_dir().join(format!("tt-test-{}-{:?}.json", std::process::id(), std::thread::current().id()));
        Arc::new(Inner { token: "secret-secret-secret".into(), path, store: Mutex::new(Store::default()) })
    }

    fn req(method: &str, uri: &str, token: Option<&str>, body: &str) -> Request<Body> {
        let mut b = Request::builder().method(method).uri(uri).header("content-type", "application/json");
        if let Some(t) = token {
            b = b.header("authorization", format!("Bearer {t}"));
        }
        b.body(Body::from(body.to_string())).unwrap()
    }

    #[tokio::test]
    async fn rejects_bad_token() {
        let res = app(state()).oneshot(req("GET", "/api/snapshot", Some("nope"), "")).await.unwrap();
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn phone_command_reaches_desktop_once_acked() {
        let st = state();
        let tok = Some("secret-secret-secret");
        let res = app(st.clone())
            .oneshot(req("POST", "/api/commands", tok, r#"{"at":10,"kind":"add_todo","title":"x"}"#))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);

        let sync_body = |ack: &str| format!(r#"{{"snapshot":{{"generated_at":1,"tasks":[],"current":null,"todos":[],"entries":[]}},"ack":{ack}}}"#);
        let bytes = |r: Response| async { axum::body::to_bytes(r.into_body(), usize::MAX).await.unwrap() };

        let r = app(st.clone()).oneshot(req("POST", "/api/sync", tok, &sync_body("[]"))).await.unwrap();
        let out: SyncResponse = serde_json::from_slice(&bytes(r).await).unwrap();
        assert_eq!(out.commands.len(), 1);

        let r = app(st.clone()).oneshot(req("POST", "/api/sync", tok, &sync_body("[1]"))).await.unwrap();
        let out: SyncResponse = serde_json::from_slice(&bytes(r).await).unwrap();
        assert!(out.commands.is_empty());
    }
}
