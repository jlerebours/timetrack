use crate::db::{AzureItem, StateDef};
use crate::{Error, Result};
use base64::Engine;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

pub const COMPLETED_WORK: &str = "Microsoft.VSTS.Scheduling.CompletedWork";
pub const ORIGINAL_ESTIMATE: &str = "Microsoft.VSTS.Scheduling.OriginalEstimate";
const API: &str = "api-version=7.1";
const FORWARD: &str = "System.LinkTypes.Hierarchy-Forward";
const MAX_DEPTH: usize = 6;

pub struct Client {
    org: String,
    project: String,
    auth: String,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct TeamItem {
    #[serde(flatten)]
    pub item: AzureItem,
    pub assignee: Option<String>,
    pub assignee_id: Option<String>,
}

/// Open tickets to dispatch, plus everyone assigned anywhere under the Epic (closed tickets included).
#[derive(Debug, Clone, serde::Serialize)]
pub struct TeamData {
    pub items: Vec<TeamItem>,
    pub people: Vec<Person>,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct Person {
    pub name: String,
    pub email: String,
}

#[derive(Debug, Clone)]
pub struct Ancestor {
    pub title: String,
    pub parent: Option<i64>,
}

fn wiql_list(names: &[String]) -> String {
    names
        .iter()
        .map(|n| format!("'{}'", n.replace('\'', "''")))
        .collect::<Vec<_>>()
        .join(",")
}

/// Open items plus items in a `closed` state (category Completed) finished within `closed_days`
/// (0 = every closed item). `removed` states are never listed.
pub fn wiql_query(project: &str, closed_days: u32, closed: &[String], removed: &[String]) -> String {
    let mut closed: Vec<String> = closed.to_vec();
    for d in ["Closed", "Done"] {
        if !closed.iter().any(|c| c == d) {
            closed.push(d.to_string());
        }
    }
    let mut removed: Vec<String> = removed.to_vec();
    if !removed.iter().any(|c| c == "Removed") {
        removed.push("Removed".to_string());
    }
    let scope = if closed_days == 0 {
        format!("[System.State] NOT IN ({})", wiql_list(&removed))
    } else {
        let mut hidden = closed.clone();
        hidden.extend(removed);
        format!(
            "([System.State] NOT IN ({}) OR ([System.State] IN ({}) AND \
             ([Microsoft.VSTS.Common.ClosedDate] >= @Today - {closed_days} OR \
             ([Microsoft.VSTS.Common.ClosedDate] = '' AND [System.ChangedDate] >= @Today - {closed_days}))))",
            wiql_list(&hidden),
            wiql_list(&closed),
        )
    };
    format!(
        "SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = '{}' \
         AND [System.AssignedTo] = @Me AND {scope} ORDER BY [System.ChangedDate] DESC",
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

pub fn state_patch(state: &str) -> Value {
    json!([{"op": "add", "path": "/fields/System.State", "value": state}])
}

/// A terminal node has no child link.
pub fn is_leaf(w: &Value) -> bool {
    !w["relations"]
        .as_array()
        .map(|a| a.as_slice())
        .unwrap_or(&[])
        .iter()
        .any(|r| r["rel"] == FORWARD)
}

/// "Epic › Feature › Story", outermost first. Stops on cycles / excessive depth.
pub fn build_context(parent: Option<i64>, ancestors: &HashMap<i64, Ancestor>) -> String {
    let mut chain = Vec::new();
    let mut seen = HashSet::new();
    let mut next = parent;
    while let Some(id) = next {
        if chain.len() >= MAX_DEPTH || !seen.insert(id) {
            break;
        }
        match ancestors.get(&id) {
            Some(a) => {
                chain.push(a.title.clone());
                next = a.parent;
            }
            None => break,
        }
    }
    chain.reverse();
    chain.join(" › ")
}

pub fn parse_item(
    org: &str,
    w: &Value,
    ancestors: &HashMap<i64, Ancestor>,
) -> Option<AzureItem> {
    let id = w["id"].as_i64()?;
    let f = &w["fields"];
    let project = f["System.TeamProject"].as_str().unwrap_or("").replace(' ', "%20");
    let url = if project.is_empty() {
        format!("https://dev.azure.com/{org}/_workitems/edit/{id}")
    } else {
        format!("https://dev.azure.com/{org}/{project}/_workitems/edit/{id}")
    };
    Some(AzureItem {
        id,
        title: f["System.Title"].as_str()?.to_string(),
        state: f["System.State"].as_str().unwrap_or("").to_string(),
        url,
        item_type: f["System.WorkItemType"].as_str().unwrap_or("").to_string(),
        priority: f["Microsoft.VSTS.Common.Priority"].as_i64(),
        rank: f["Microsoft.VSTS.Common.StackRank"]
            .as_f64()
            .or_else(|| f["Microsoft.VSTS.Common.BacklogPriority"].as_f64()),
        context: build_context(f["System.Parent"].as_i64(), ancestors),
    })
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

fn json_body(r: ureq::Response) -> Result<Value> {
    r.into_json().map_err(|e| Error::Azure(e.to_string()))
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

    fn get(&self, url: &str) -> Result<Value> {
        json_body(
            ureq::get(url)
                .set("Authorization", &self.auth)
                .call()
                .map_err(map_err)?,
        )
    }

    fn get_items(&self, ids: &[i64], query: &str) -> Result<Vec<Value>> {
        let mut out = Vec::new();
        for chunk in ids.chunks(200) {
            let ids = chunk.iter().map(|i| i.to_string()).collect::<Vec<_>>().join(",");
            let body = self.get(&format!(
                "{}/_apis/wit/workitems?ids={ids}&{query}&{API}",
                self.base()
            ))?;
            out.extend(body["value"].as_array().cloned().unwrap_or_default());
        }
        Ok(out)
    }

    /// Work items assigned to me that are terminal nodes of the hierarchy, with their ancestor titles.
    pub fn fetch_assigned(&self, closed_days: u32, closed: &[String], removed: &[String]) -> Result<Vec<AzureItem>> {
        let wiql = json_body(
            ureq::post(&format!(
                "{}/{}/_apis/wit/wiql?{API}",
                self.base(),
                self.project
            ))
            .set("Authorization", &self.auth)
            .send_json(json!({"query": wiql_query(&self.project, closed_days, closed, removed)}))
            .map_err(map_err)?,
        )?;
        let ids: Vec<i64> = wiql["workItems"]
            .as_array()
            .map(|a| a.as_slice())
            .unwrap_or(&[])
            .iter()
            .filter_map(|w| w["id"].as_i64())
            .collect();
        // $expand=relations returns all fields plus the links needed to detect leaves.
        let leaves: Vec<Value> = self
            .get_items(&ids, "$expand=relations")?
            .into_iter()
            .filter(is_leaf)
            .collect();

        let ancestors = self.load_ancestors(&leaves)?;
        Ok(leaves
            .iter()
            .filter_map(|w| parse_item(&self.org, w, &ancestors))
            .collect())
    }

    /// Any work item (any state, assignee or level) matching an id or a title fragment, newest first.
    pub fn search(&self, text: &str) -> Result<Vec<AzureItem>> {
        let text = text.trim().trim_start_matches('#');
        if text.is_empty() {
            return Ok(Vec::new());
        }
        let by_id = text.parse::<i64>().map(|n| format!(" OR [System.Id] = {n}")).unwrap_or_default();
        let query = format!(
            "SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = '{}' \
             AND ([System.Title] CONTAINS '{}'{by_id}) ORDER BY [System.ChangedDate] DESC",
            self.project.replace('\'', "''"),
            text.replace('\'', "''"),
        );
        let wiql = json_body(
            ureq::post(&format!("{}/{}/_apis/wit/wiql?{API}", self.base(), self.project))
                .set("Authorization", &self.auth)
                .send_json(json!({ "query": query }))
                .map_err(map_err)?,
        )?;
        let mut ids: Vec<i64> = wiql["workItems"]
            .as_array()
            .map(|a| a.as_slice())
            .unwrap_or(&[])
            .iter()
            .filter_map(|w| w["id"].as_i64())
            .take(40)
            .collect();
        // Descendants of any item whose title matches, so searching a parent name finds its tasks.
        let tree = json_body(
            ureq::post(&format!("{}/{}/_apis/wit/wiql?{API}", self.base(), self.project))
                .set("Authorization", &self.auth)
                .send_json(json!({ "query": format!(
                    "SELECT [System.Id] FROM WorkItemLinks WHERE [Source].[System.TeamProject] = '{}' \
                     AND [Source].[System.Title] CONTAINS '{}' \
                     AND [System.Links.LinkType] = 'System.LinkTypes.Hierarchy-Forward' MODE (Recursive)",
                    self.project.replace('\'', "''"),
                    text.replace('\'', "''"),
                ) }))
                .map_err(map_err)?,
        )?;
        for r in tree["workItemRelations"].as_array().map(|a| a.as_slice()).unwrap_or(&[]) {
            if let Some(id) = r["target"]["id"].as_i64() {
                if !ids.contains(&id) && ids.len() < 200 {
                    ids.push(id);
                }
            }
        }
        let items: Vec<Value> = self
            .get_items(&ids, "$expand=relations")?
            .into_iter()
            .filter(is_leaf)
            .take(15)
            .collect();
        let ancestors = self.load_ancestors(&items)?;
        Ok(items.iter().filter_map(|w| parse_item(&self.org, w, &ancestors)).collect())
    }

    fn load_ancestors(&self, leaves: &[Value]) -> Result<HashMap<i64, Ancestor>> {
        let mut ancestors: HashMap<i64, Ancestor> = HashMap::new();
        let mut pending: Vec<i64> = leaves
            .iter()
            .filter_map(|w| w["fields"]["System.Parent"].as_i64())
            .collect();
        for _ in 0..MAX_DEPTH {
            pending.sort_unstable();
            pending.dedup();
            pending.retain(|id| !ancestors.contains_key(id));
            if pending.is_empty() {
                break;
            }
            let fetched = self.get_items(&pending, "fields=System.Title,System.Parent")?;
            pending = Vec::new();
            for w in fetched {
                if let (Some(id), Some(title)) = (w["id"].as_i64(), w["fields"]["System.Title"].as_str()) {
                    let parent = w["fields"]["System.Parent"].as_i64();
                    pending.extend(parent);
                    ancestors.insert(id, Ancestor { title: title.to_string(), parent });
                }
            }
        }
        Ok(ancestors)
    }

    /// Open terminal items under the epic titled `epic_title` (any assignee), to dispatch to the team.
    pub fn fetch_team(&self, epic_title: &str, hidden: &[String]) -> Result<TeamData> {
        let post = |q: String| -> Result<Value> {
            json_body(
                ureq::post(&format!("{}/{}/_apis/wit/wiql?{API}", self.base(), self.project))
                    .set("Authorization", &self.auth)
                    .send_json(json!({ "query": q }))
                    .map_err(map_err)?,
            )
        };
        let found = post(format!(
            "SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = '{}' \
             AND [System.WorkItemType] = 'Epic' AND [System.Title] = '{}' AND [System.State] <> 'Removed'",
            self.project.replace('\'', "''"),
            epic_title.replace('\'', "''")
        ))?;
        let epics: Vec<i64> = found["workItems"]
            .as_array()
            .map(|a| a.as_slice())
            .unwrap_or(&[])
            .iter()
            .filter_map(|w| w["id"].as_i64())
            .collect();
        if epics.is_empty() {
            return Err(Error::Azure(format!("No epic titled '{epic_title}' found")));
        }
        let mut ids: Vec<i64> = Vec::new();
        for epic in &epics {
            let links = post(format!(
                "SELECT [System.Id] FROM WorkItemLinks WHERE [Source].[System.Id] = {epic} \
                 AND [System.Links.LinkType] = 'System.LinkTypes.Hierarchy-Forward' MODE (Recursive)"
            ))?;
            ids.extend(
                links["workItemRelations"]
                    .as_array()
                    .map(|a| a.as_slice())
                    .unwrap_or(&[])
                    .iter()
                    .filter_map(|r| r["target"]["id"].as_i64()),
            );
        }
        ids.sort_unstable();
        ids.dedup();
        ids.retain(|i| !epics.contains(i));
        let all_leaves: Vec<Value> = self.get_items(&ids, "$expand=relations")?.into_iter().filter(is_leaf).collect();
        let mut people: Vec<Person> = Vec::new();
        for w in &all_leaves {
            let who = &w["fields"]["System.AssignedTo"];
            if let Some(email) = who["uniqueName"].as_str() {
                if !people.iter().any(|p| p.email.eq_ignore_ascii_case(email)) {
                    let name = who["displayName"].as_str().unwrap_or(email);
                    people.push(Person { name: name.into(), email: email.into() });
                }
            }
        }
        people.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
        let leaves: Vec<Value> = all_leaves
            .into_iter()
            .filter(|w| {
                let st = w["fields"]["System.State"].as_str().unwrap_or("");
                !hidden.iter().any(|h| h == st)
            })
            .collect();
        let ancestors = self.load_ancestors(&leaves)?;
        let items = leaves
            .iter()
            .filter_map(|w| {
                let item = parse_item(&self.org, w, &ancestors)?;
                let who = &w["fields"]["System.AssignedTo"];
                Some(TeamItem {
                    item,
                    assignee: who["displayName"].as_str().map(String::from),
                    assignee_id: who["uniqueName"].as_str().map(String::from),
                })
            })
            .collect();
        Ok(TeamData { items, people })
    }

    /// Verifies the PAT and the project; returns a human-readable summary.
    pub fn check(&self) -> Result<String> {
        let me = self.get(&format!("{}/_apis/connectionData", self.base()))?;
        let name = me["authenticatedUser"]["providerDisplayName"].as_str().unwrap_or("?").to_string();
        let proj = self.get(&format!("{}/_apis/projects/{}?{API}", self.base(), self.project))?;
        let pname = proj["name"].as_str().unwrap_or(&self.project);
        Ok(format!("Connected as {name} — project \"{pname}\" found"))
    }

    /// Email/account of the PAT owner.
    pub fn me(&self) -> Result<String> {
        let b = self.get(&format!("{}/_apis/connectionData", self.base()))?;
        b["authenticatedUser"]["properties"]["Account"]["$value"]
            .as_str()
            .map(String::from)
            .ok_or_else(|| Error::Azure("cannot determine current user".into()))
    }

    /// Assigns the work item to `who` (email/unique name); empty string unassigns.
    pub fn assign(&self, work_item_id: i64, who: &str) -> Result<()> {
        self.patch(
            work_item_id,
            json!([{"op": "add", "path": "/fields/System.AssignedTo", "value": who}]),
        )
    }

    /// Workflow states of a work item type (e.g. "User Story"), in workflow order.
    pub fn fetch_states(&self, item_type: &str) -> Result<Vec<StateDef>> {
        let body = self.get(&format!(
            "{}/{}/_apis/wit/workitemtypes/{}/states?{API}",
            self.base(),
            self.project,
            item_type
        ))?;
        Ok(body["value"]
            .as_array()
            .map(|a| a.as_slice())
            .unwrap_or(&[])
            .iter()
            .enumerate()
            .filter_map(|(i, s)| {
                Some(StateDef {
                    item_type: item_type.to_string(),
                    name: s["name"].as_str()?.to_string(),
                    category: s["category"].as_str().unwrap_or("").to_string(),
                    ord: i as i64,
                })
            })
            .collect())
    }

    fn patch(&self, work_item_id: i64, body: Value) -> Result<()> {
        let url = format!("{}/_apis/wit/workitems/{}?{API}", self.base(), work_item_id);
        ureq::request("PATCH", &url)
            .set("Authorization", &self.auth)
            .set("Content-Type", "application/json-patch+json")
            .send_json(body)
            .map_err(map_err)?;
        Ok(())
    }

    /// Fails with `ORIGINAL_ESTIMATE_REQUIRED` when the item has no Original Estimate and none is given.
    pub fn update_state(
        &self,
        work_item_id: i64,
        state: &str,
        original_estimate: Option<f64>,
    ) -> Result<()> {
        let mut body = state_patch(state);
        if let Some(est) = original_estimate {
            body.as_array_mut().unwrap().push(
                json!({"op": "add", "path": format!("/fields/{ORIGINAL_ESTIMATE}"), "value": est}),
            );
        }
        match self.patch(work_item_id, body) {
            Err(Error::Azure(m)) if m.contains("OriginalEstimate") && original_estimate.is_none() => {
                Err(Error::Azure("ORIGINAL_ESTIMATE_REQUIRED".into()))
            }
            r => r,
        }
    }

    /// Adds `delta_hours` to CompletedWork of the work item.
    /// Fails with `ORIGINAL_ESTIMATE_REQUIRED` when the item has no Original Estimate and none is given.
    pub fn push_completed_work(
        &self,
        work_item_id: i64,
        delta_hours: f64,
        original_estimate: Option<f64>,
    ) -> Result<()> {
        let item = self.get(&format!(
            "{}/_apis/wit/workitems/{}?{API}",
            self.base(),
            work_item_id
        ))?;
        let rev = item["rev"]
            .as_i64()
            .ok_or_else(|| Error::Azure("missing rev".into()))?;
        let current = item["fields"][COMPLETED_WORK].as_f64().unwrap_or(0.0);
        let mut body = push_patch(rev, current, delta_hours);
        if item["fields"][ORIGINAL_ESTIMATE].is_null() {
            let est = original_estimate
                .ok_or_else(|| Error::Azure("ORIGINAL_ESTIMATE_REQUIRED".into()))?;
            body.as_array_mut().unwrap().push(
                json!({"op": "add", "path": format!("/fields/{ORIGINAL_ESTIMATE}"), "value": est}),
            );
        }
        self.patch(work_item_id, body)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wiql_closed_window() {
        let q = wiql_query("P", 7, &["Terminé".to_string()], &[]);
        assert!(q.contains("@Today - 7") && q.contains("'Terminé'") && q.contains("'Done'"));
        assert!(!wiql_query("P", 0, &[], &[]).contains("@Today"));
    }

    #[test]
    fn wiql_escapes_quotes() {
        assert!(wiql_query("O'Brien", 7, &[], &[]).contains("'O''Brien'"));
    }

    #[test]
    fn patch_adds_and_rounds() {
        let p = push_patch(7, 1.5, 0.3333);
        assert_eq!(p[0]["value"], 7);
        assert_eq!(p[1]["path"], format!("/fields/{COMPLETED_WORK}"));
        assert_eq!(p[1]["value"], 1.83);
    }

    #[test]
    fn leaf_detection() {
        assert!(is_leaf(&json!({"relations": [{"rel": "System.LinkTypes.Hierarchy-Reverse"}]})));
        assert!(is_leaf(&json!({"id": 1})));
        assert!(!is_leaf(&json!({"relations": [{"rel": FORWARD}]})));
    }

    #[test]
    fn context_chain_outermost_first_and_cycle_safe() {
        let mut a = HashMap::new();
        a.insert(2, Ancestor { title: "Story".into(), parent: Some(3) });
        a.insert(3, Ancestor { title: "Epic".into(), parent: Some(2) });
        assert_eq!(build_context(Some(2), &a), "Epic › Story");
        assert_eq!(build_context(None, &a), "");
    }

    #[test]
    fn parses_item() {
        let w = json!({"id": 1, "fields": {
            "System.Title": "T", "System.State": "Active", "System.TeamProject": "My Proj", "System.WorkItemType": "Task",
            "Microsoft.VSTS.Common.Priority": 2, "Microsoft.VSTS.Common.StackRank": 5.5,
            "System.Parent": 9}});
        let mut a = HashMap::new();
        a.insert(9, Ancestor { title: "Story".into(), parent: None });
        let it = parse_item("org", &w, &a).unwrap();
        assert_eq!(it.url, "https://dev.azure.com/org/My%20Proj/_workitems/edit/1");
        assert_eq!(it.priority, Some(2));
        assert_eq!(it.rank, Some(5.5));
        assert_eq!(it.context, "Story");
        assert!(parse_item("org", &json!({"id": 2, "fields": {}}), &a).is_none());
    }
}
