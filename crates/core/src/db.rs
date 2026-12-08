use crate::{Error, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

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

#[derive(Debug, Clone)]
pub struct AzureItem {
    pub id: i64,
    pub title: String,
    pub state: String,
    pub url: String,
}

pub struct Db {
    conn: Connection,
}

const TASK_COLS: &str = "t.id, t.source, t.azure_id, t.title, t.state, t.url, t.pushed_seconds, \
     COALESCE((SELECT SUM(e.ended_at - e.started_at) FROM time_entry e \
               WHERE e.task_id = t.id AND e.ended_at IS NOT NULL), 0)";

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
             CREATE TABLE IF NOT EXISTS time_entry (
                 id INTEGER PRIMARY KEY AUTOINCREMENT,
                 task_id INTEGER NOT NULL REFERENCES task(id),
                 started_at INTEGER NOT NULL,
                 ended_at INTEGER
             );
             CREATE UNIQUE INDEX IF NOT EXISTS one_running_entry
                 ON time_entry ((ended_at IS NULL)) WHERE ended_at IS NULL;",
        )?;
        Ok(Self { conn })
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

    pub fn create_local_task(&self, title: &str) -> Result<Task> {
        let title = title.trim();
        if title.is_empty() {
            return Err(Error::Invalid("title is empty".into()));
        }
        self.conn.execute(
            "INSERT INTO task (source, title) VALUES ('local', ?1)",
            [title],
        )?;
        self.get_task(self.conn.last_insert_rowid())
    }

    /// Inserts or updates Azure tasks; tasks no longer assigned stay (they may hold unpushed time).
    pub fn upsert_azure_tasks(&self, items: &[AzureItem]) -> Result<()> {
        for it in items {
            self.conn.execute(
                "INSERT INTO task (source, azure_id, title, state, url) VALUES ('azure', ?1, ?2, ?3, ?4)
                 ON CONFLICT(azure_id) DO UPDATE SET
                     title = excluded.title, state = excluded.state, url = excluded.url, archived = 0",
                params![it.id, it.title, it.state, it.url],
            )?;
        }
        Ok(())
    }

    pub fn get_task(&self, id: i64) -> Result<Task> {
        Ok(self.conn.query_row(
            &format!("SELECT {TASK_COLS} FROM task t WHERE t.id = ?1"),
            [id],
            row_to_task,
        )?)
    }

    pub fn list_tasks(&self) -> Result<Vec<Task>> {
        let mut stmt = self.conn.prepare(&format!(
            "SELECT {TASK_COLS} FROM task t WHERE t.archived = 0 ORDER BY t.source DESC, t.id DESC"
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
        self.get_task(task_id)?;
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
        let item = |t: &str| AzureItem { id: 42, title: t.into(), state: "Active".into(), url: "u".into() };
        db.upsert_azure_tasks(&[item("old")]).unwrap();
        let id = db.list_tasks().unwrap()[0].id;
        db.start_timer(id, 0).unwrap();
        db.stop_timer(30).unwrap();
        db.upsert_azure_tasks(&[item("new")]).unwrap();
        let tasks = db.list_tasks().unwrap();
        assert_eq!(tasks.len(), 1);
        assert_eq!(tasks[0].title, "new");
        assert_eq!(tasks[0].total_seconds, 30);
    }

    #[test]
    fn empty_title_rejected() {
        let db = Db::open_in_memory().unwrap();
        assert!(db.create_local_task("  ").is_err());
    }
}
