//! Timetrack server: owns the database, the Azure DevOps access and the web UI.
//! Desktop and phone are clients of the same RPC endpoint, protected by OIDC access tokens
//! (Authentik, public client with PKCE): the server only validates tokens, it never sees a password.

mod auth;
mod rpc;

use axum::extract::{DefaultBodyLimit, Path, State};
use axum::http::{header, HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::Value;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use timetrack_core::db::Db;
use tower_http::cors::{Any, CorsLayer};
use tower_http::services::{ServeDir, ServeFile};

struct Inner {
    oidc: auth::Oidc,
    ctx: rpc::Ctx,
}

type Shared = Arc<Inner>;

/// Checks the OIDC access token; a rejected one costs a second to slow down guessing.
async fn authorize(st: &Shared, headers: &HeaderMap) -> Result<(), Response> {
    let given = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .unwrap_or("")
        .to_string();
    let st2 = st.clone();
    let ok = tokio::task::spawn_blocking(move || st2.oidc.verify(&given))
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())?;
    match ok {
        Ok(()) => Ok(()),
        Err(_) => {
            tokio::time::sleep(Duration::from_secs(1)).await;
            Err(StatusCode::UNAUTHORIZED.into_response())
        }
    }
}

/// Public: tells a client which OIDC provider and client id to use.
async fn auth_config(State(st): State<Shared>) -> Json<Value> {
    Json(serde_json::json!({ "issuer": st.oidc.issuer, "clientId": st.oidc.client_id }))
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

async fn health() -> &'static str {
    "ok"
}

fn app(state: Shared, web: PathBuf) -> Router {
    // The UI is a static bundle; every data access goes through the authenticated RPC route.
    let ui = ServeDir::new(&web).fallback(ServeFile::new(web.join("index.html")));
    Router::new()
        .route("/healthz", get(health))
        .route("/api/auth/config", get(auth_config))
        .route("/api/rpc/:cmd", post(rpc_call))
        .fallback_service(ui)
        .layer(DefaultBodyLimit::max(1024 * 1024))
        .layer(
            CorsLayer::new()
                .allow_origin(Any)
                .allow_methods([Method::GET, Method::POST])
                .allow_headers([header::AUTHORIZATION, header::CONTENT_TYPE]),
        )
        .with_state(state)
}

#[tokio::main]
async fn main() {
    let issuer = std::env::var("OIDC_ISSUER").unwrap_or_default();
    let client_id = std::env::var("OIDC_CLIENT_ID").unwrap_or_default();
    if !issuer.starts_with("https://") || client_id.is_empty() {
        eprintln!("OIDC_ISSUER (https URL of the provider, e.g. https://authentik.example.com/application/o/timetrack/) and OIDC_CLIENT_ID must be set");
        std::process::exit(1);
    }
    let dir = PathBuf::from(std::env::var("TIMETRACK_DATA").unwrap_or_else(|_| "/data".into()));
    std::fs::create_dir_all(&dir).expect("cannot create data dir");
    let db = Db::open(&dir.join("timetrack.db")).expect("cannot open database");
    let web = PathBuf::from(std::env::var("TIMETRACK_WEB").unwrap_or_else(|_| "/app/web".into()));
    let addr = std::env::var("TIMETRACK_LISTEN").unwrap_or_else(|_| "0.0.0.0:8080".into());
    let state = Arc::new(Inner { oidc: auth::Oidc::new(&issuer, &client_id), ctx: rpc::Ctx::new(db) });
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

    use jsonwebtoken::{encode, Algorithm, DecodingKey, EncodingKey, Header};

    const ISS: &str = "https://idp.test/application/o/timetrack/";
    const AUD: &str = "client-123";
    const KID: &str = "k1";
    const PEM: &[u8] = include_bytes!("test_key.pem");
    // Public half of test_key.pem.
    const N: &str = "tPNdW14cyqiZZYKUXYOhL6XIjk6RUnNzF5as4a7lMPuS1cZChakeWEoOVrbdePgOtH-U0Hj4MkUa2T2BvQdGNmbJhH7-Gt05tw73ez69dcG-tPObtJ5O8s193nroVqwLcyWSfn8yCpCgXxBh_gX10hOaYq53qc1e0yJYIcwmtd_OiIWIiKYPRDs-N8rbE_8PEcybs9LhUzqXwtaIpcAOVULsvbDjZzy5d6kdNTtPd5OZ6LgTSm_dFsuOvHXGzR0wi_SIBRpGgkumyzwZcmZwJnSLkcQiL3EffmBEkk2pmGKgjvWBUufA_AOA0ir3tPrJ_fXhSwNdw_ywG2RK3rT2bQ";

    fn state() -> Shared {
        let mut keys = std::collections::HashMap::new();
        keys.insert(KID.to_string(), DecodingKey::from_rsa_components(N, "AQAB").unwrap());
        Arc::new(Inner { oidc: auth::Oidc::with_keys(ISS, AUD, keys), ctx: rpc::Ctx::new(Db::open_in_memory().unwrap()) })
    }

    fn now() -> u64 {
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs()
    }

    fn mint(iss: &str, aud: &str, exp_in: i64, kid: &str) -> String {
        let mut h = Header::new(Algorithm::RS256);
        h.kid = Some(kid.into());
        let claims = serde_json::json!({ "iss": iss, "aud": aud, "sub": "u1", "exp": now() as i64 + exp_in });
        encode(&h, &claims, &EncodingKey::from_rsa_pem(PEM).unwrap()).unwrap()
    }

    fn good() -> String {
        mint(ISS, AUD, 600, KID)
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
        // Valid signature but wrong issuer, audience, expired, or unknown key id.
        for t in [mint("https://evil/", AUD, 600, KID), mint(ISS, "other", 600, KID), mint(ISS, AUD, -600, KID), mint(ISS, AUD, 600, "k2")] {
            assert_eq!(call(&st, "list_tasks", Some(t.as_str()), "{}").await.status(), StatusCode::UNAUTHORIZED);
        }
    }

    #[tokio::test]
    async fn accepts_valid_token_and_serves_public_config() {
        let st = state();
        assert_eq!(call(&st, "list_tasks", Some(good().as_str()), "{}").await.status(), StatusCode::OK);
        let req = Request::builder().uri("/api/auth/config").body(Body::empty()).unwrap();
        let r = app(st.clone(), std::env::temp_dir()).oneshot(req).await.unwrap();
        assert_eq!(r.status(), StatusCode::OK);
        let v = json(r).await;
        assert_eq!(v["issuer"], ISS);
        assert_eq!(v["clientId"], AUD);
    }

    #[tokio::test]
    async fn timer_roundtrip_with_camel_case_args() {
        let st = state();
        let t = json(call(&st, "add_local_task", Some(good().as_str()), r#"{"title":"write"}"#).await).await;
        let id = t["id"].as_i64().unwrap();
        assert_eq!(call(&st, "start_task", Some(good().as_str()), &format!(r#"{{"id":{id}}}"#)).await.status(), StatusCode::OK);
        let cur = json(call(&st, "current", Some(good().as_str()), "{}").await).await;
        assert_eq!(cur["task"]["title"], "write");
        let tray = json(call(&st, "tray_state", Some(good().as_str()), "{}").await).await;
        assert_eq!(tray["current"]["task"]["id"], id);
        assert_eq!(call(&st, "stop_timer", Some(good().as_str()), "").await.status(), StatusCode::OK);
        assert!(json(call(&st, "current", Some(good().as_str()), "{}").await).await.is_null());
    }

    #[tokio::test]
    async fn errors_are_plain_text_400() {
        let st = state();
        let r = call(&st, "nope", Some(good().as_str()), "{}").await;
        assert_eq!(r.status(), StatusCode::BAD_REQUEST);
        let r = call(&st, "move_task", Some(good().as_str()), r#"{"id":999,"newState":"Doing"}"#).await;
        assert_eq!(r.status(), StatusCode::BAD_REQUEST);
    }
}
