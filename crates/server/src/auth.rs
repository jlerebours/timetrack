//! OIDC resource-server check: accepts the access tokens an OIDC provider (Authentik) issued to the
//! Timetrack public client. Signatures are verified against the provider's JWKS.

use jsonwebtoken::jwk::JwkSet;
use jsonwebtoken::{decode, decode_header, Algorithm, DecodingKey, Validation};
use serde::Deserialize;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Cached keys are trusted for this long; an unknown `kid` forces one refetch (rate limited).
const KEY_TTL: Duration = Duration::from_secs(3600);
const REFETCH_MIN_INTERVAL: Duration = Duration::from_secs(30);

#[derive(Deserialize)]
struct Claims {
    #[allow(dead_code)]
    sub: String,
}

struct Cache {
    keys: HashMap<String, DecodingKey>,
    fetched: Option<Instant>,
}

pub struct Oidc {
    pub issuer: String,
    pub client_id: String,
    /// `None` in tests, where keys are injected instead of fetched.
    discovery: Option<String>,
    cache: Mutex<Cache>,
}

impl Oidc {
    pub fn new(issuer: &str, client_id: &str) -> Self {
        let issuer = issuer.trim_end_matches('/').to_string() + "/";
        let discovery = format!("{issuer}.well-known/openid-configuration");
        Oidc {
            issuer,
            client_id: client_id.to_string(),
            discovery: Some(discovery),
            cache: Mutex::new(Cache { keys: HashMap::new(), fetched: None }),
        }
    }

    #[cfg(test)]
    pub fn with_keys(issuer: &str, client_id: &str, keys: HashMap<String, DecodingKey>) -> Self {
        Oidc {
            issuer: issuer.to_string(),
            client_id: client_id.to_string(),
            discovery: None,
            cache: Mutex::new(Cache { keys, fetched: Some(Instant::now()) }),
        }
    }

    fn fetch_keys(&self) -> Result<HashMap<String, DecodingKey>, String> {
        let url = self.discovery.as_ref().ok_or("no discovery url")?;
        let agent = ureq::AgentBuilder::new().timeout(Duration::from_secs(10)).build();
        let doc: serde_json::Value = agent.get(url).call().map_err(|e| e.to_string())?.into_json().map_err(|e| e.to_string())?;
        let jwks_uri = doc["jwks_uri"].as_str().ok_or("jwks_uri missing")?.to_string();
        let set: JwkSet = agent.get(&jwks_uri).call().map_err(|e| e.to_string())?.into_json().map_err(|e| e.to_string())?;
        let mut keys = HashMap::new();
        for jwk in &set.keys {
            if let (Some(kid), Ok(key)) = (jwk.common.key_id.clone(), DecodingKey::from_jwk(jwk)) {
                keys.insert(kid, key);
            }
        }
        Ok(keys)
    }

    /// Returns the key for `kid`, refreshing the JWKS when it is stale or the key is unknown.
    fn key_for(&self, kid: &str) -> Result<DecodingKey, String> {
        {
            let c = self.cache.lock().unwrap();
            let fresh = c.fetched.map_or(false, |t| t.elapsed() < KEY_TTL);
            if fresh {
                if let Some(k) = c.keys.get(kid) {
                    return Ok(k.clone());
                }
            }
            if c.fetched.map_or(false, |t| t.elapsed() < REFETCH_MIN_INTERVAL) {
                return Err("unknown signing key".into());
            }
        }
        let keys = self.fetch_keys()?;
        let mut c = self.cache.lock().unwrap();
        c.keys = keys;
        c.fetched = Some(Instant::now());
        c.keys.get(kid).cloned().ok_or_else(|| "unknown signing key".into())
    }

    /// Blocking: may fetch the JWKS over HTTP. Call from `spawn_blocking`.
    pub fn verify(&self, token: &str) -> Result<(), String> {
        let header = decode_header(token).map_err(|e| e.to_string())?;
        if header.alg != Algorithm::RS256 {
            return Err("unsupported algorithm".into());
        }
        let kid = header.kid.ok_or("missing kid")?;
        let key = self.key_for(&kid)?;
        let mut v = Validation::new(Algorithm::RS256);
        v.set_issuer(&[self.issuer.as_str()]);
        v.set_audience(&[self.client_id.as_str()]);
        v.set_required_spec_claims(&["exp", "iss", "aud", "sub"]);
        v.leeway = 30;
        decode::<Claims>(token, &key, &v).map(|_| ()).map_err(|e| e.to_string())
    }
}
