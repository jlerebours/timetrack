use crate::db::AzureItem;
use crate::{Error, Result};
use base64::Engine;
use serde_json::{json, Value};

pub const COMPLETED_WORK: &str = "Microsoft.VSTS.Scheduling.CompletedWork";
const API: &str = "api-version=7.1";

pub struct Client {
    org: String,
    project: String,
    auth: String,
}

pub fn wiql_query(project: &str) -> String {
    format!(
        "SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = '{}' \
         AND [System.AssignedTo] = @Me AND [System.State] NOT IN ('Closed','Done','Removed') \
         ORDER BY [System.ChangedDate] DESC",
        project.replace('\'', "''")
    )
}

/// JSON-patch adding `delta_hours` to the current CompletedWork; `test` on rev guards against concurrent edits.
pub fn push_patch(rev: i64, current_hours: f64, delta_hours: f64) -> Value {
    let new = ((current_hours + delta_hours) * 100.0).round() / 100.0;
    json!([
        {"op": "test", "path": "/rev", "value": rev},
        {"op": "add", "path": format!("/fields/{COMPLETED_WORK}"), "value": new}
    ])
}

pub fn parse_items(org: &str, body: &Value) -> Vec<AzureItem> {
    body["value"]
        .as_array()
        .map(|a| a.as_slice())
        .unwrap_or(&[])
        .iter()
        .filter_map(|w| {
            let id = w["id"].as_i64()?;
            let f = &w["fields"];
            Some(AzureItem {
                id,
                title: f["System.Title"].as_str()?.to_string(),
                state: f["System.State"].as_str().unwrap_or("").to_string(),
                url: format!("https://dev.azure.com/{}/_workitems/edit/{}", org, id),
            })
        })
        .collect()
}

fn map_err(e: ureq::Error) -> Error {
    match e {
        ureq::Error::Status(401 | 403, _) => Error::Azure(
            "unauthorized: check your PAT and its scopes (Work Items read & write)".into(),
        ),
        ureq::Error::Status(code, r) => {
            Error::Azure(format!("HTTP {code}: {}", r.into_string().unwrap_or_default()))
        }
        e => Error::Azure(e.to_string()),
    }
}

impl Client {
    pub fn new(org: &str, project: &str, pat: &str) -> Self {
        let token = base64::engine::general_purpose::STANDARD.encode(format!(":{pat}"));
        Self {
            org: org.trim().to_string(),
            project: project.trim().to_string(),
            auth: format!("Basic {token}"),
        }
    }

    fn base(&self) -> String {
        format!("https://dev.azure.com/{}", self.org)
    }

    pub fn fetch_assigned(&self) -> Result<Vec<AzureItem>> {
        let wiql: Value = ureq::post(&format!(
            "{}/{}/_apis/wit/wiql?{API}",
            self.base(),
            self.project
        ))
        .set("Authorization", &self.auth)
        .send_json(json!({"query": wiql_query(&self.project)}))
        .map_err(map_err)?
        .into_json()
        .map_err(|e| Error::Azure(e.to_string()))?;
        let ids: Vec<String> = wiql["workItems"]
            .as_array()
            .map(|a| a.as_slice())
            .unwrap_or(&[])
            .iter()
            .filter_map(|w| w["id"].as_i64().map(|i| i.to_string()))
            .collect();
        let mut out = Vec::new();
        for chunk in ids.chunks(200) {
            let body: Value = ureq::get(&format!(
                "{}/_apis/wit/workitems?ids={}&fields=System.Id,System.Title,System.State&{API}",
                self.base(),
                chunk.join(",")
            ))
            .set("Authorization", &self.auth)
            .call()
            .map_err(map_err)?
            .into_json()
            .map_err(|e| Error::Azure(e.to_string()))?;
            out.extend(parse_items(&self.org, &body));
        }
        Ok(out)
    }

    /// Adds `delta_hours` to CompletedWork of the work item.
    pub fn push_completed_work(&self, work_item_id: i64, delta_hours: f64) -> Result<()> {
        let url = format!("{}/_apis/wit/workitems/{}?{API}", self.base(), work_item_id);
        let item: Value = ureq::get(&url)
            .set("Authorization", &self.auth)
            .call()
            .map_err(map_err)?
            .into_json()
            .map_err(|e| Error::Azure(e.to_string()))?;
        let rev = item["rev"]
            .as_i64()
            .ok_or_else(|| Error::Azure("missing rev".into()))?;
        let current = item["fields"][COMPLETED_WORK].as_f64().unwrap_or(0.0);
        ureq::request("PATCH", &url)
            .set("Authorization", &self.auth)
            .set("Content-Type", "application/json-patch+json")
            .send_json(push_patch(rev, current, delta_hours))
            .map_err(map_err)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wiql_escapes_quotes() {
        assert!(wiql_query("O'Brien").contains("'O''Brien'"));
    }

    #[test]
    fn patch_adds_and_rounds() {
        let p = push_patch(7, 1.5, 0.3333);
        assert_eq!(p[0]["value"], 7);
        assert_eq!(p[1]["path"], format!("/fields/{COMPLETED_WORK}"));
        assert_eq!(p[1]["value"], 1.83);
    }

    #[test]
    fn parses_items() {
        let body = json!({"value": [
            {"id": 1, "fields": {"System.Title": "T", "System.State": "Active"}},
            {"id": 2, "fields": {}}
        ]});
        let items = parse_items("org", &body);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].url, "https://dev.azure.com/org/_workitems/edit/1");
    }
}
