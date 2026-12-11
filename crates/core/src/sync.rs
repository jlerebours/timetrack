//! Desktop ↔ sync server protocol.
//!
//! The desktop stays the source of truth: it uploads a read-only snapshot and pulls the
//! commands queued from other devices (phone), applying them with their original timestamps.

use crate::db::{Current, DayEntry, Db, Task, Todo};
use crate::{Error, Result};
use serde::{Deserialize, Serialize};

/// How many days of time entries the snapshot carries.
pub const SNAPSHOT_DAYS: i64 = 14;
const LAST_COMMAND_KEY: &str = "sync_last_command";

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
pub struct Snapshot {
    pub generated_at: i64,
    pub tasks: Vec<Task>,
    pub current: Option<Current>,
    pub todos: Vec<Todo>,
    pub entries: Vec<DayEntry>,
    /// Tasks the desktop would let you start (local, or Azure tickets in progress).
    #[serde(default)]
    pub startable: Vec<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CommandKind {
    Start { task_id: i64 },
    Stop,
    AddTodo { title: String },
    SetTodoDone { todo_id: i64, done: bool },
    AddTask { title: String },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Command {
    /// Assigned by the server, strictly increasing.
    #[serde(default)]
    pub id: i64,
    /// Unix seconds at which the user acted on the device.
    pub at: i64,
    #[serde(flatten)]
    pub kind: CommandKind,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct SyncRequest {
    pub snapshot: Snapshot,
    /// Commands the desktop has applied and the server can drop.
    pub ack: Vec<i64>,
}

#[derive(Debug, Serialize, Deserialize, Default)]
pub struct SyncResponse {
    pub commands: Vec<Command>,
}

impl Db {
    pub fn snapshot(&self, now: i64) -> Result<Snapshot> {
        let tasks = self.list_tasks()?;
        let mut startable = Vec::new();
        for t in &tasks {
            if self.can_start(t)? {
                startable.push(t.id);
            }
        }
        Ok(Snapshot {
            generated_at: now,
            startable,
            tasks,
            current: self.current(now)?,
            todos: self.list_todos()?,
            entries: self.day_entries(now - SNAPSHOT_DAYS * 86_400, now + 1, now)?,
        })
    }

    /// Applies commands not seen yet (server ids only grow) and returns the ids to acknowledge.
    /// A command that cannot be applied (e.g. task now in a non-startable state) is still acknowledged.
    pub fn apply_commands(&self, commands: &[Command], now: i64) -> Result<Vec<i64>> {
        let mut last: i64 = self
            .get_setting(LAST_COMMAND_KEY)?
            .and_then(|v| v.parse().ok())
            .unwrap_or(0);
        let mut acked = Vec::new();
        let mut sorted: Vec<&Command> = commands.iter().collect();
        sorted.sort_by_key(|c| c.id);
        for c in sorted {
            if c.id > last {
                let _ = self.apply_command(c, now);
                last = c.id;
                self.set_setting(LAST_COMMAND_KEY, &last.to_string())?;
            }
            acked.push(c.id);
        }
        Ok(acked)
    }

    fn apply_command(&self, c: &Command, now: i64) -> Result<()> {
        // Never place an event in the future, whatever the phone clock says.
        let at = c.at.min(now);
        match &c.kind {
            CommandKind::Start { task_id } => {
                let task = self.get_task(*task_id)?;
                if !self.can_start(&task)? {
                    return Err(Error::Invalid("task cannot be started".into()));
                }
                self.start_timer(*task_id, at)
            }
            CommandKind::Stop => self.stop_timer(at),
            CommandKind::AddTodo { title } if !title.trim().is_empty() => self.add_todo(title.trim()),
            CommandKind::AddTodo { .. } => Ok(()),
            CommandKind::SetTodoDone { todo_id, done } => self.set_todo_done(*todo_id, *done),
            CommandKind::AddTask { title } if !title.trim().is_empty() => {
                self.create_local_task(title.trim()).map(|_| ())
            }
            CommandKind::AddTask { .. } => Ok(()),
        }
    }
}

/// One round-trip with the sync server: uploads the snapshot, returns the queued commands.
pub fn sync(base_url: &str, token: &str, req: &SyncRequest) -> Result<SyncResponse> {
    let url = format!("{}/api/sync", base_url.trim_end_matches('/'));
    let resp = ureq::post(&url)
        .set("Authorization", &format!("Bearer {token}"))
        .timeout(std::time::Duration::from_secs(15))
        .send_json(req)
        .map_err(|e| match e {
            ureq::Error::Status(401, _) => Error::Invalid("sync server rejected the token".into()),
            other => Error::Invalid(format!("sync failed: {other}")),
        })?;
    resp.into_json()
        .map_err(|e| Error::Invalid(format!("bad sync response: {e}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cmd(id: i64, at: i64, kind: CommandKind) -> Command {
        Command { id, at, kind }
    }

    #[test]
    fn applies_each_command_once_with_its_timestamp() {
        let db = Db::open_in_memory().unwrap();
        let t = db.create_local_task("write").unwrap();
        let cmds = vec![
            cmd(2, 1_100, CommandKind::Stop),
            cmd(1, 1_000, CommandKind::Start { task_id: t.id }),
            cmd(3, 1_200, CommandKind::AddTodo { title: " buy milk ".into() }),
        ];
        let acked = db.apply_commands(&cmds, 2_000).unwrap();
        assert_eq!(acked, vec![1, 2, 3]);
        let snap = db.snapshot(2_000).unwrap();
        assert_eq!(snap.tasks[0].total_seconds, 100);
        assert_eq!(snap.todos[0].title, "buy milk");
        assert!(snap.current.is_none());

        // Redelivery after a lost ack changes nothing.
        db.apply_commands(&cmds, 2_000).unwrap();
        assert_eq!(db.snapshot(2_000).unwrap().todos.len(), 1);
    }

    #[test]
    fn future_timestamps_are_clamped_to_now() {
        let db = Db::open_in_memory().unwrap();
        let t = db.create_local_task("x").unwrap();
        db.apply_commands(&[cmd(1, 9_999, CommandKind::Start { task_id: t.id })], 500).unwrap();
        assert_eq!(db.current(500).unwrap().unwrap().started_at, 500);
    }

    #[test]
    fn command_json_is_flat() {
        let c = cmd(0, 5, CommandKind::SetTodoDone { todo_id: 3, done: true });
        let v = serde_json::to_value(&c).unwrap();
        assert_eq!(v["kind"], "set_todo_done");
        assert_eq!(v["id"], 0);
        let back: Command = serde_json::from_value(v).unwrap();
        assert_eq!(back, c);
    }
}
