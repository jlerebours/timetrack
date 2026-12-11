//! Timetrack server: owns the database, the Azure DevOps access and the web UI.
//! Desktop and phone are clients of the same bearer-token protected RPC endpoint.

mod rpc;

use axum::extract::{DefaultBodyLimit, Path, State};
use axum::http::{header, HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{middleware, Json, Router};
use serde_json::Value;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use timetrack_core::db::Db;
use tower_http::cors::{Any, CorsLayer};
use tower_http::services::{ServeDir, ServeFile};

struct Inner {
    token: String,
    ctx: rpc::Ctx,
}

type Shared = Arc<Inner>;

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

/// `POST /api/rpc/<command>` with a JSON object of camelCase arguments; errors are plain text.
async fn rpc_call(
    State(st): State<Shared>,
    headers: HeaderMap,
    Path(cmd): Path<String>,
    body: Option<Json<Value>>,
) -> Result<Json<Value>, Response> {
    authorize(&st, &headers).await?;
    let args = body.map(|Json(v)| v).unwrap_or(Value::Null);
    let st2 = st.clone();
    let out = tokio::task::spawn_blocking(move || rpc::dispatch(&st2.ctx, &cmd, &args))
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())?;
    out.map(Json).map_err(|msg| (StatusCode::BAD_REQUEST, msg).into_response())
}

async fn require_auth(
    State(st): State<Shared>,
    req: axum::extract::Request,
    next: middleware::Next,
) -> Response {
    match authorize(&st, req.headers()).await {
        Ok(()) => next.run(req).await,
        Err(r) => r,
    }
}

async fn health() -> &'static str {
    "ok"
}

/// Desktop app builds dropped in `TIMETRACK_DOWNLOADS`; they are served only with the bearer token.
fn downloads_dir() -> PathBuf {
    PathBuf::from(std::env::var("TIMETRACK_DOWNLOADS").unwrap_or_else(|_| "/app/downloads".into()))
}

async fn downloads_list() -> Json<Vec<String>> {
    let mut names: Vec<String> = std::fs::read_dir(downloads_dir())
        .map(|rd| {
            rd.filter_map(|e| e.ok())
                .filter(|e| e.path().is_file())
                .filter_map(|e| e.file_name().into_string().ok())
                .collect()
        })
        .unwrap_or_default();
    names.sort();
    Json(names)
}

fn app(state: Shared, web: PathBuf) -> Router {
    // The UI is a static bundle; every data access goes through the authenticated RPC route.
    let ui = ServeDir::new(&web).fallback(ServeFile::new(web.join("index.html")));
    Router::new()
        .route("/healthz", get(health))
        .route("/api/rpc/:cmd", post(rpc_call))
        .merge(
            Router::new()
                .route("/downloads.json", get(downloads_list))
                .nest_service("/downloads", ServeDir::new(downloads_dir()))
                .route_layer(middleware::from_fn_with_state(state.clone(), require_auth)),
        )
        .fallback_service(ui)
        .layer(DefaultBodyLimit::max(1024 * 1024))
        .layer(
            CorsLayer::new()
                .allow_origin(Any)
                .allow_methods([Method::POST])
                .allow_headers([header::AUTHORIZATION, header::CONTENT_TYPE]),
        )
        .with_state(state)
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
    let db = Db::open(&dir.join("timetrack.db")).expect("cannot open database");
    let web = PathBuf::from(std::env::var("TIMETRACK_WEB").unwrap_or_else(|_| "/app/web".into()));
    let addr = std::env::var("TIMETRACK_LISTEN").unwrap_or_else(|_| "0.0.0.0:8080".into());
    let state = Arc::new(Inner { token, ctx: rpc::Ctx::new(db) });
    let listener = tokio::net::TcpListener::bind(&addr).await.expect("cannot bind");
    println!("timetrack-server listening on {addr}");
    axum::serve(listener, app(state, web)).await.unwrap();
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::Request;
    use tower::ServiceExt;

    const TOKEN: &str = "secret-secret-secret";

    fn state() -> Shared {
        Arc::new(Inner { token: TOKEN.into(), ctx: rpc::Ctx::new(Db::open_in_memory().unwrap()) })
    }

    fn call(st: &Shared, cmd: &str, token: Option<&str>, body: &str) -> impl std::future::Future<Output = Response> {
        let mut b = Request::builder()
            .method("POST")
            .uri(format!("/api/rpc/{cmd}"))
            .header("content-type", "application/json");
        if let Some(t) = token {
            b = b.header("authorization", format!("Bearer {t}"));
        }
        let req = b.body(Body::from(body.to_string())).unwrap();
        let router = app(st.clone(), std::env::temp_dir());
        async move { router.oneshot(req).await.unwrap() }
    }

    async fn json(r: Response) -> Value {
        serde_json::from_slice(&axum::body::to_bytes(r.into_body(), usize::MAX).await.unwrap()).unwrap()
    }

    #[tokio::test]
    async fn rejects_missing_or_bad_token() {
        let st = state();
        assert_eq!(call(&st, "list_tasks", None, "{}").await.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(call(&st, "list_tasks", Some("nope"), "{}").await.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn timer_roundtrip_with_camel_case_args() {
        let st = state();
        let t = json(call(&st, "add_local_task", Some(TOKEN), r#"{"title":"write"}"#).await).await;
        let id = t["id"].as_i64().unwrap();
        assert_eq!(call(&st, "start_task", Some(TOKEN), &format!(r#"{{"id":{id}}}"#)).await.status(), StatusCode::OK);
        let cur = json(call(&st, "current", Some(TOKEN), "{}").await).await;
        assert_eq!(cur["task"]["title"], "write");
        let tray = json(call(&st, "tray_state", Some(TOKEN), "{}").await).await;
        assert_eq!(tray["current"]["task"]["id"], id);
        assert_eq!(call(&st, "stop_timer", Some(TOKEN), "").await.status(), StatusCode::OK);
        assert!(json(call(&st, "current", Some(TOKEN), "{}").await).await.is_null());
    }

    #[tokio::test]
    async fn errors_are_plain_text_400() {
        let st = state();
        let r = call(&st, "nope", Some(TOKEN), "{}").await;
        assert_eq!(r.status(), StatusCode::BAD_REQUEST);
        let r = call(&st, "move_task", Some(TOKEN), r#"{"id":999,"newState":"Doing"}"#).await;
        assert_eq!(r.status(), StatusCode::BAD_REQUEST);
    }
}
