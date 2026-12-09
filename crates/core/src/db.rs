use crate::{Error, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Todo {
    pub id: i64,
    pub title: String,
    pub done: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Task {
    pub id: i64,
    pub source: String,
    pub azure_id: Option<i64>,
    pub title: String,
    pub state: Option<String>,
    pub url: Option<String>,
    /// Seconds of finished time entries.
    pub total_seconds: i64,
    /// Seconds already pushed to Azure DevOps.
    pub pushed_seconds: i64,
    pub item_type: Option<String>,
    /// Azure priority, 1 (highest) to 4.
    pub priority: Option<i64>,
    /// Ancestor titles, e.g. "Epic › Feature › User story".
    pub context: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Current {
    pub task: Task,
    pub started_at: i64,
    pub elapsed_seconds: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RecapItem {
    pub task: Task,
    pub seconds: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Recap {
    pub items: Vec<RecapItem>,
    pub total_seconds: i64,
}

/// One tracked interval, clipped to the requested window (running entries end at `now`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DayEntry {
    pub id: i64,
    pub task: Task,
    pub start: i64,
    pub end: i64,
}

/// A task planned for a day and half-day ("AM" / "PM"), without any time attached.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PlanItem {
    pub id: i64,
    pub task: Task,
    pub day: String,
    pub slot: String,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct AzureItem {
    pub id: i64,
    pub title: String,
    pub state: String,
    pub url: String,
    pub item_type: String,
    pub priority: Option<i64>,
    /// Backlog order (StackRank / BacklogPriority); lower comes first.
    pub rank: Option<f64>,
    pub context: String,
}

pub struct Db {
    conn: Connection,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct StateDef {
    pub item_type: String,
    pub name: String,
    /// Azure state category: Proposed, InProgress, Resolved, Completed.
    pub category: String,
    pub ord: i64,
}

/// Initial state of local tasks until they are moved to an Azure column.
pub const LOCAL_STATES: [&str; 3] = ["To Do", "Doing", "Done"];

const TASK_COLS: &str = "t.id, t.source, t.azure_id, t.title, t.state, t.url, t.pushed_seconds, \
     COALESCE((SELECT SUM(e.ended_at - e.started_at) FROM time_entry e \
               WHERE e.task_id = t.id AND e.ended_at IS NOT NULL), 0), \
     t.item_type, t.priority, t.context";

fn row_to_task(r: &rusqlite::Row) -> rusqlite::Result<Task> {
    Ok(Task {
        id: r.get(0)?,
        source: r.get(1)?,
        azure_id: r.get(2)?,
        title: r.get(3)?,
        state: r.get(4)?,
        url: r.get(5)?,
        pushed_seconds: r.get(6)?,
        total_seconds: r.get(7)?,
        item_type: r.get(8)?,
        priority: r.get(9)?,
        context: r.get(10)?,
    })
}

impl Db {
    pub fn open(path: &std::path::Path) -> Result<Self> {
        Self::init(Connection::open(path)?)
    }

    pub fn open_in_memory() -> Result<Self> {
        Self::init(Connection::open_in_memory()?)
    }

    fn init(conn: Connection) -> Result<Self> {
        conn.execute_batch(
            "PRAGMA foreign_keys = ON;
             CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS task (
                 id INTEGER PRIMARY KEY AUTOINCREMENT,
                 source TEXT NOT NULL CHECK (source IN ('azure','local')),
                 azure_id INTEGER UNIQUE,
                 title TEXT NOT NULL,
                 state TEXT,
                 url TEXT,
                 pushed_seconds INTEGER NOT NULL DEFAULT 0,
                 archived INTEGER NOT NULL DEFAULT 0
             );
             CREATE TABLE IF NOT EXISTS state_def (
                 item_type TEXT NOT NULL,
                 name TEXT NOT NULL,
                 category TEXT NOT NULL,
                 ord INTEGER NOT NULL,
                 PRIMARY KEY (item_type, name)
             );
             CREATE TABLE IF NOT EXISTS time_entry (
                 id INTEGER PRIMARY KEY AUTOINCREMENT,
                 task_id INTEGER NOT NULL REFERENCES task(id),
                 started_at INTEGER NOT NULL,
                 ended_at INTEGER
             );
             CREATE TABLE IF NOT EXISTS plan (
                 id INTEGER PRIMARY KEY AUTOINCREMENT,
                 task_id INTEGER NOT NULL REFERENCES task(id),
                 day TEXT NOT NULL,
                 slot TEXT NOT NULL CHECK (slot IN ('AM','PM'))
             );
             CREATE TABLE IF NOT EXISTS note (
                 day TEXT PRIMARY KEY,
                 body TEXT NOT NULL
             );
             CREATE TABLE IF NOT EXISTS todo (
                 id INTEGER PRIMARY KEY AUTOINCREMENT,
                 title TEXT NOT NULL,
                 done INTEGER NOT NULL DEFAULT 0
             );
             CREATE UNIQUE INDEX IF NOT EXISTS one_running_entry
                 ON time_entry ((ended_at IS NULL)) WHERE ended_at IS NULL;",
        )?;
        let db = Self { conn };
        db.add_column_if_missing("item_type", "TEXT")?;
        db.add_column_if_missing("priority", "INTEGER")?;
        db.add_column_if_missing("rank", "REAL")?;
        db.add_column_if_missing("context", "TEXT")?;
        let has_manual = db
            .conn
            .prepare("PRAGMA table_info(time_entry)")?
            .query_map([], |r| r.get::<_, String>(1))?
            .collect::<rusqlite::Result<Vec<_>>>()?
            .iter()
            .any(|c| c == "manual");
        if !has_manual {
            db.conn
                .execute("ALTER TABLE time_entry ADD COLUMN manual INTEGER NOT NULL DEFAULT 0", [])?;
        }
        db.conn.execute(
            "UPDATE task SET state = 'To Do' WHERE source = 'local' AND state IS NULL",
            [],
        )?;
        Ok(db)
    }

    fn add_column_if_missing(&self, name: &str, ty: &str) -> Result<()> {
        let mut stmt = self.conn.prepare("PRAGMA table_info(task)")?;
        let exists = stmt
            .query_map([], |r| r.get::<_, String>(1))?
            .collect::<rusqlite::Result<Vec<_>>>()?
            .iter()
            .any(|c| c == name);
        if !exists {
            self.conn
                .execute(&format!("ALTER TABLE task ADD COLUMN {name} {ty}"), [])?;
        }
        Ok(())
    }

    pub fn get_setting(&self, key: &str) -> Result<Option<String>> {
        Ok(self
            .conn
            .query_row("SELECT value FROM settings WHERE key = ?1", [key], |r| r.get(0))
            .optional()?)
    }

    pub fn set_setting(&self, key: &str, value: &str) -> Result<()> {
        self.conn.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
        Ok(())
    }

    pub fn list_todos(&self) -> Result<Vec<Todo>> {
        let mut st = self
            .conn
            .prepare("SELECT id, title, done FROM todo ORDER BY done, id")?;
        let rows = st.query_map([], |r| {
            Ok(Todo { id: r.get(0)?, title: r.get(1)?, done: r.get::<_, i64>(2)? != 0 })
        })?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    pub fn add_todo(&self, title: &str) -> Result<()> {
        let title = title.trim();
        if title.is_empty() {
            return Err(Error::Invalid("title is empty".into()));
        }
        self.conn.execute("INSERT INTO todo (title) VALUES (?1)", [title])?;
        Ok(())
    }

    pub fn set_todo_done(&self, id: i64, done: bool) -> Result<()> {
        self.conn
            .execute("UPDATE todo SET done = ?2 WHERE id = ?1", rusqlite::params![id, done])?;
        Ok(())
    }

    pub fn delete_todo(&self, id: i64) -> Result<()> {
        self.conn.execute("DELETE FROM todo WHERE id = ?1", [id])?;
        Ok(())
    }

    /// Turns a todo item into a local task and removes it from the list.
    pub fn promote_todo(&self, id: i64) -> Result<Task> {
        let title: String =
            self.conn.query_row("SELECT title FROM todo WHERE id = ?1", [id], |r| r.get(0))?;
        let task = self.create_local_task(&title)?;
        self.delete_todo(id)?;
        Ok(task)
    }

    pub fn create_local_task(&self, title: &str) -> Result<Task> {
        let title = title.trim();
        if title.is_empty() {
            return Err(Error::Invalid("title is empty".into()));
        }
        self.conn.execute(
            "INSERT INTO task (source, title, state) VALUES ('local', ?1, 'To Do')",
            [title],
        )?;
        self.get_task(self.conn.last_insert_rowid())
    }

    /// Inserts or updates Azure tasks, then archives synced tasks that are no longer returned
    /// (unassigned, closed, or no longer terminal) unless they hold tracked time.
    pub fn upsert_azure_tasks(&self, items: &[AzureItem]) -> Result<()> {
        for it in items {
            self.conn.execute(
                "INSERT INTO task (source, azure_id, title, state, url, item_type, priority, rank, context)
                 VALUES ('azure', ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                 ON CONFLICT(azure_id) DO UPDATE SET
                     title = excluded.title, state = excluded.state, url = excluded.url,
                     item_type = excluded.item_type, priority = excluded.priority,
                     rank = excluded.rank, context = excluded.context, archived = 0",
                params![it.id, it.title, it.state, it.url, it.item_type, it.priority, it.rank, it.context],
            )?;
        }
        let mut stale = self.conn.prepare(
            "SELECT id, azure_id FROM task WHERE source = 'azure' AND archived = 0
             AND NOT EXISTS (SELECT 1 FROM time_entry e WHERE e.task_id = task.id AND e.ended_at IS NULL)
             AND COALESCE((SELECT SUM(e.ended_at - e.started_at) FROM time_entry e
                           WHERE e.task_id = task.id AND e.ended_at IS NOT NULL), 0) <= pushed_seconds",
        )?;
        let stale: Vec<(i64, i64)> = stale
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?;
        for (id, azure_id) in stale {
            if !items.iter().any(|i| i.id == azure_id) {
                self.archive_task(id)?;
            }
        }
        Ok(())
    }

    /// Stores a searched ticket (kept off the board) so time can be logged or planned on it.
    /// A ticket already known keeps its board state; its title and state are refreshed.
    pub fn adopt_azure_task(&self, it: &AzureItem) -> Result<Task> {
        self.conn.execute(
            "INSERT INTO task (source, azure_id, title, state, url, item_type, priority, rank, context, archived)
             VALUES ('azure', ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1)
             ON CONFLICT(azure_id) DO UPDATE SET
                 title = excluded.title, state = excluded.state, url = excluded.url,
                 item_type = excluded.item_type, context = excluded.context",
            params![it.id, it.title, it.state, it.url, it.item_type, it.priority, it.rank, it.context],
        )?;
        let id: i64 = self
            .conn
            .query_row("SELECT id FROM task WHERE azure_id = ?1", [it.id], |r| r.get(0))?;
        self.get_task(id)
    }

    pub fn has_states_for(&self, item_type: &str) -> Result<bool> {
        Ok(self
            .conn
            .query_row("SELECT 1 FROM state_def WHERE item_type = ?1 LIMIT 1", [item_type], |_| Ok(()))
            .optional()?
            .is_some())
    }

    pub fn get_task(&self, id: i64) -> Result<Task> {
        Ok(self.conn.query_row(
            &format!("SELECT {TASK_COLS} FROM task t WHERE t.id = ?1"),
            [id],
            row_to_task,
        )?)
    }

    /// Ordered by priority (1 first), then backlog rank; unprioritized and local tasks last / newest first.
    pub fn list_tasks(&self) -> Result<Vec<Task>> {
        let mut stmt = self.conn.prepare(&format!(
            "SELECT {TASK_COLS} FROM task t WHERE t.archived = 0
             ORDER BY t.priority IS NULL, t.priority, t.rank IS NULL, t.rank, t.id DESC"
        ))?;
        let rows = stmt.query_map([], row_to_task)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn archive_task(&self, id: i64) -> Result<()> {
        self.conn
            .execute("UPDATE task SET archived = 1 WHERE id = ?1", [id])?;
        Ok(())
    }

    /// Stops the running entry (if any) and starts a new one on `task_id`.
    pub fn start_timer(&self, task_id: i64, now: i64) -> Result<()> {
        let task = self.get_task(task_id)?;
        if task.source == "local" && task.state.as_deref() != Some("Doing") {
            self.set_state(task_id, "Doing")?;
        }
        self.stop_timer(now)?;
        self.conn.execute(
            "INSERT INTO time_entry (task_id, started_at) VALUES (?1, ?2)",
            params![task_id, now],
        )?;
        Ok(())
    }

    pub fn stop_timer(&self, now: i64) -> Result<()> {
        self.conn.execute(
            "UPDATE time_entry SET ended_at = MAX(?1, started_at) WHERE ended_at IS NULL",
            [now],
        )?;
        Ok(())
    }

    /// Stops the running entry at `end`, clamped between its start and `now`.
    pub fn stop_timer_at(&self, end: i64, now: i64) -> Result<()> {
        self.conn.execute(
            "UPDATE time_entry SET ended_at = MAX(MIN(?1, ?2), started_at) WHERE ended_at IS NULL",
            params![end, now],
        )?;
        Ok(())
    }

    pub fn current(&self, now: i64) -> Result<Option<Current>> {
        let row: Option<(i64, i64)> = self
            .conn
            .query_row(
                "SELECT task_id, started_at FROM time_entry WHERE ended_at IS NULL",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        match row {
            None => Ok(None),
            Some((task_id, started_at)) => Ok(Some(Current {
                task: self.get_task(task_id)?,
                started_at,
                elapsed_seconds: (now - started_at).max(0),
            })),
        }
    }

    /// Time spent per task within [from, to) (unix seconds); entries are clipped to the range.
    /// A running entry counts up to `now`.
    pub fn recap(&self, from: i64, to: i64, now: i64) -> Result<Recap> {
        let mut stmt = self.conn.prepare(
            "SELECT task_id,
                    SUM(MIN(COALESCE(ended_at, ?3), ?2) - MAX(started_at, ?1)) AS secs
             FROM time_entry
             WHERE started_at < ?2 AND COALESCE(ended_at, ?3) > ?1
             GROUP BY task_id
             ORDER BY secs DESC",
        )?;
        let rows: Vec<(i64, i64)> = stmt
            .query_map(params![from, to, now], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?;
        let mut items = Vec::new();
        let mut total = 0;
        for (task_id, seconds) in rows {
            total += seconds;
            items.push(RecapItem { task: self.get_task(task_id)?, seconds });
        }
        Ok(Recap { items, total_seconds: total })
    }

    pub fn day_entries(&self, from: i64, to: i64, now: i64) -> Result<Vec<DayEntry>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, task_id, MAX(started_at, ?1), MIN(COALESCE(ended_at, ?3), ?2)
             FROM time_entry
             WHERE started_at < ?2 AND COALESCE(ended_at, ?3) > ?1
             ORDER BY started_at",
        )?;
        let rows: Vec<(i64, i64, i64, i64)> = stmt
            .query_map(params![from, to, now], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
            .collect::<rusqlite::Result<_>>()?;
        rows.into_iter()
            .map(|(id, task, start, end)| Ok(DayEntry { id, task: self.get_task(task)?, start, end }))
            .collect()
    }

    /// Edits a finished entry (duration and start); the running entry cannot be edited.
    pub fn update_entry(&self, id: i64, seconds: i64, started_at: i64) -> Result<()> {
        if seconds <= 0 {
            return Err(Error::Invalid("Duration must be positive".into()));
        }
        let n = self.conn.execute(
            "UPDATE time_entry SET started_at = ?2, ended_at = ?2 + ?3, manual = 1
             WHERE id = ?1 AND ended_at IS NOT NULL",
            params![id, started_at, seconds],
        )?;
        if n == 0 {
            return Err(Error::Invalid("Entry not found or still running".into()));
        }
        Ok(())
    }

    pub fn delete_entry(&self, id: i64) -> Result<()> {
        self.conn
            .execute("DELETE FROM time_entry WHERE id = ?1 AND ended_at IS NOT NULL", [id])?;
        Ok(())
    }

    pub fn add_plan(&self, task_id: i64, day: &str, slot: &str) -> Result<()> {
        self.get_task(task_id)?;
        if slot != "AM" && slot != "PM" {
            return Err(Error::Invalid("slot must be AM or PM".into()));
        }
        self.conn.execute(
            "INSERT INTO plan (task_id, day, slot) VALUES (?1, ?2, ?3)",
            params![task_id, day, slot],
        )?;
        Ok(())
    }

    pub fn list_plans(&self, day: &str) -> Result<Vec<PlanItem>> {
        let mut stmt = self
            .conn
            .prepare("SELECT id, task_id, day, slot FROM plan WHERE day = ?1 ORDER BY id")?;
        let rows: Vec<(i64, i64, String, String)> = stmt
            .query_map([day], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
            .collect::<rusqlite::Result<_>>()?;
        rows.into_iter()
            .map(|(id, t, day, slot)| Ok(PlanItem { id, task: self.get_task(t)?, day, slot }))
            .collect()
    }

    pub fn move_plan(&self, id: i64, slot: &str) -> Result<()> {
        if slot != "AM" && slot != "PM" {
            return Err(Error::Invalid("slot must be AM or PM".into()));
        }
        self.conn.execute("UPDATE plan SET slot = ?2 WHERE id = ?1", params![id, slot])?;
        Ok(())
    }

    pub fn get_note(&self, day: &str) -> Result<String> {
        Ok(self
            .conn
            .query_row("SELECT body FROM note WHERE day = ?1", [day], |r| r.get(0))
            .optional()?
            .unwrap_or_default())
    }

    pub fn set_note(&self, day: &str, body: &str) -> Result<()> {
        if body.trim().is_empty() {
            self.conn.execute("DELETE FROM note WHERE day = ?1", [day])?;
        } else {
            self.conn.execute(
                "INSERT INTO note (day, body) VALUES (?1, ?2) ON CONFLICT(day) DO UPDATE SET body = excluded.body",
                params![day, body],
            )?;
        }
        Ok(())
    }

    pub fn delete_plan(&self, id: i64) -> Result<()> {
        self.conn.execute("DELETE FROM plan WHERE id = ?1", [id])?;
        Ok(())
    }

    pub fn replace_states(&self, item_type: &str, states: &[StateDef]) -> Result<()> {
        self.conn
            .execute("DELETE FROM state_def WHERE item_type = ?1", [item_type])?;
        for s in states {
            self.conn.execute(
                "INSERT INTO state_def (item_type, name, category, ord) VALUES (?1, ?2, ?3, ?4)",
                params![s.item_type, s.name, s.category, s.ord],
            )?;
        }
        Ok(())
    }

    pub fn list_states(&self) -> Result<Vec<StateDef>> {
        let mut stmt = self
            .conn
            .prepare("SELECT item_type, name, category, ord FROM state_def ORDER BY item_type, ord")?;
        let rows = stmt.query_map([], |r| {
            Ok(StateDef {
                item_type: r.get(0)?,
                name: r.get(1)?,
                category: r.get(2)?,
                ord: r.get(3)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// State names (across item types) whose category is `category`.
    pub fn states_in_category(&self, category: &str) -> Result<Vec<String>> {
        let mut stmt = self
            .conn
            .prepare("SELECT DISTINCT name FROM state_def WHERE category = ?1")?;
        let rows = stmt.query_map([category], |r| r.get(0))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    fn category(&self, task: &Task) -> Result<Option<String>> {
        if task.source == "local" {
            let name = task.state.as_deref().unwrap_or("To Do");
            let known: Option<String> = self
                .conn
                .query_row("SELECT category FROM state_def WHERE name = ?1 LIMIT 1", [name], |r| r.get(0))
                .optional()?;
            return Ok(known.or_else(|| {
                match name {
                    "To Do" => Some("Proposed"),
                    "Doing" => Some("InProgress"),
                    "Done" => Some("Completed"),
                    _ => None,
                }
                .map(String::from)
            }));
        }
        let (Some(t), Some(s)) = (&task.item_type, &task.state) else {
            return Ok(None);
        };
        Ok(self
            .conn
            .query_row(
                "SELECT category FROM state_def WHERE item_type = ?1 AND name = ?2",
                params![t, s],
                |r| r.get(0),
            )
            .optional()?)
    }

    /// Timer: local tasks, or Azure tickets whose state is "in progress".
    pub fn can_start(&self, task: &Task) -> Result<bool> {
        if task.source == "local" {
            return Ok(true);
        }
        Ok(self.category(task)?.as_deref() == Some("InProgress"))
    }

    /// Manual time entry and push: any state except "new" (Proposed), local tasks included.
    pub fn can_log(&self, task: &Task) -> Result<bool> {
        Ok(matches!(self.category(task)?.as_deref(), Some(c) if c != "Proposed"))
    }

    pub fn can_push(&self, task: &Task) -> Result<bool> {
        Ok(task.source == "azure" && self.can_log(task)?)
    }

    /// Records `seconds` as a finished entry starting at `started_at`.
    pub fn add_manual_time(&self, task_id: i64, seconds: i64, started_at: i64) -> Result<()> {
        if seconds <= 0 {
            return Err(Error::Invalid("Duration must be positive".into()));
        }
        self.get_task(task_id)?;
        self.conn.execute(
            "INSERT INTO time_entry (task_id, started_at, ended_at, manual) VALUES (?1, ?2, ?3, 1)",
            params![task_id, started_at, started_at + seconds],
        )?;
        Ok(())
    }

    pub fn set_state(&self, task_id: i64, state: &str) -> Result<()> {
        let task = self.get_task(task_id)?;
        if task.source == "local" && state.trim().is_empty() {
            return Err(Error::Invalid("empty state".into()));
        }
        self.conn.execute(
            "UPDATE task SET state = ?2 WHERE id = ?1",
            params![task_id, state],
        )?;
        Ok(())
    }

    pub fn mark_pushed(&self, task_id: i64, pushed_seconds: i64) -> Result<()> {
        self.conn.execute(
            "UPDATE task SET pushed_seconds = ?2 WHERE id = ?1",
            params![task_id, pushed_seconds],
        )?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn timer_switches_and_accumulates() {
        let db = Db::open_in_memory().unwrap();
        let a = db.create_local_task("A").unwrap();
        let b = db.create_local_task("B").unwrap();
        db.start_timer(a.id, 100).unwrap();
        assert_eq!(db.current(160).unwrap().unwrap().elapsed_seconds, 60);
        db.start_timer(b.id, 200).unwrap();
        assert_eq!(db.get_task(a.id).unwrap().total_seconds, 100);
        assert_eq!(db.current(210).unwrap().unwrap().task.id, b.id);
        db.stop_timer(300).unwrap();
        assert!(db.current(310).unwrap().is_none());
        assert_eq!(db.get_task(b.id).unwrap().total_seconds, 100);
    }

    #[test]
    fn recap_clips_to_range_and_counts_running() {
        let db = Db::open_in_memory().unwrap();
        let a = db.create_local_task("A").unwrap();
        db.start_timer(a.id, 50).unwrap();
        db.stop_timer(150).unwrap();
        db.start_timer(a.id, 180).unwrap();
        let r = db.recap(100, 200, 190).unwrap();
        assert_eq!(r.total_seconds, 50 + 10);
        assert_eq!(r.items.len(), 1);
        assert!(db.recap(151, 179, 500).unwrap().items.is_empty());
    }

    #[test]
    fn azure_upsert_keeps_time_and_updates_title() {
        let db = Db::open_in_memory().unwrap();
        let item = |t: &str| AzureItem {
            id: 42,
            title: t.into(),
            state: "Active".into(),
            url: "u".into(),
            item_type: "Task".into(),
            priority: Some(2),
            rank: None,
            context: "Story".into(),
        };
        db.upsert_azure_tasks(&[item("old")]).unwrap();
        let id = db.list_tasks().unwrap()[0].id;
        db.start_timer(id, 0).unwrap();
        db.stop_timer(30).unwrap();
        db.upsert_azure_tasks(&[item("new")]).unwrap();
        let tasks = db.list_tasks().unwrap();
        assert_eq!(tasks.len(), 1);
        assert_eq!(tasks[0].title, "new");
        assert_eq!(tasks[0].total_seconds, 30);
        assert_eq!(tasks[0].context.as_deref(), Some("Story"));
        // Tasks with tracked time survive a sync that no longer returns them.
        db.upsert_azure_tasks(&[]).unwrap();
        assert_eq!(db.list_tasks().unwrap().len(), 1);
    }

    #[test]
    fn stale_azure_tasks_without_unpushed_time_are_archived() {
        let db = Db::open_in_memory().unwrap();
        let item = |id: i64, p: Option<i64>| AzureItem {
            id,
            title: format!("t{id}"),
            state: "New".into(),
            url: "u".into(),
            item_type: "Task".into(),
            priority: p,
            rank: None,
            context: String::new(),
        };
        db.upsert_azure_tasks(&[item(1, None), item(2, Some(1))]).unwrap();
        let titles: Vec<_> = db.list_tasks().unwrap().into_iter().map(|t| t.title).collect();
        assert_eq!(titles, vec!["t2", "t1"]);
        db.upsert_azure_tasks(&[item(2, Some(1))]).unwrap();
        assert_eq!(db.list_tasks().unwrap().len(), 1);
    }

    #[test]
    fn push_allowed_only_in_progress_states() {
        let db = Db::open_in_memory().unwrap();
        let def = |n: &str, c: &str, o| StateDef {
            item_type: "Task".into(), name: n.into(), category: c.into(), ord: o,
        };
        db.replace_states("Task", &[def("To Do", "Proposed", 0), def("Doing", "InProgress", 1)]).unwrap();
        let item = AzureItem {
            id: 1, title: "t".into(), state: "To Do".into(), url: "u".into(),
            item_type: "Task".into(), priority: None, rank: None, context: String::new(),
        };
        db.upsert_azure_tasks(&[item]).unwrap();
        let id = db.list_tasks().unwrap()[0].id;
        let t = |db: &Db| db.get_task(id).unwrap();
        assert!(!db.can_push(&t(&db)).unwrap() && !db.can_start(&t(&db)).unwrap());
        db.set_state(id, "Doing").unwrap();
        assert!(db.can_push(&t(&db)).unwrap() && db.can_start(&t(&db)).unwrap());
        db.add_manual_time(id, 1800, 10_000).unwrap();
        assert_eq!(t(&db).total_seconds, 1800);
        let l = db.create_local_task("L").unwrap();
        assert_eq!(l.state.as_deref(), Some("To Do"));
        db.set_state(l.id, "Done").unwrap();
        assert!(db.set_state(l.id, " ").is_err());
        assert!(db.add_manual_time(id, 0, 10_000).is_err());
        // Local tasks in the "new" column cannot get time; moving them on allows it.
        let n = db.create_local_task("N").unwrap();
        assert!(!db.can_log(&n).unwrap());
        db.set_state(n.id, "Doing").unwrap();
        assert!(db.can_log(&db.get_task(n.id).unwrap()).unwrap());
    }

    #[test]
    fn plans_and_entry_edits() {
        let db = Db::open_in_memory().unwrap();
        let id = db.create_local_task("x").unwrap().id;
        db.add_plan(id, "2026-12-09", "AM").unwrap();
        db.move_plan(db.list_plans("2026-12-09").unwrap()[0].id, "PM").unwrap();
        assert_eq!(db.list_plans("2026-12-09").unwrap()[0].slot, "PM");
        assert!(db.list_plans("2026-12-10").unwrap().is_empty());
        db.delete_plan(db.list_plans("2026-12-09").unwrap()[0].id).unwrap();
        assert!(db.list_plans("2026-12-09").unwrap().is_empty());
        db.add_manual_time(id, 600, 1000).unwrap();
        let e = db.day_entries(0, 5000, 2000).unwrap()[0].id;
        db.update_entry(e, 1200, 2000).unwrap();
        assert_eq!(db.get_task(id).unwrap().total_seconds, 1200);
        db.delete_entry(e).unwrap();
        assert_eq!(db.get_task(id).unwrap().total_seconds, 0);
    }

    #[test]
    fn empty_title_rejected() {
        let db = Db::open_in_memory().unwrap();
        assert!(db.create_local_task("  ").is_err());
    }

    #[test]
    fn day_entries_are_clipped_and_ordered() {
        let db = Db::open_in_memory().unwrap();
        let id = db.create_local_task("x").unwrap().id;
        db.start_timer(id, 100).unwrap();
        db.stop_timer(200).unwrap();
        db.start_timer(id, 300).unwrap();
        let e = db.day_entries(150, 1000, 400).unwrap();
        assert_eq!(e.iter().map(|x| (x.start, x.end)).collect::<Vec<_>>(), vec![(150, 200), (300, 400)]);
    }
}
