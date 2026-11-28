"""SQLite connection management and schema initialization."""

from __future__ import annotations

import sqlite3
from contextlib import contextmanager

from pulseops.config import DB_PATH, DEFAULT_THRESHOLDS


@contextmanager
def connect():
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(DB_PATH, timeout=10)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA journal_mode=WAL")
    connection.execute("PRAGMA foreign_keys=ON")
    try:
        yield connection
        connection.commit()
    except Exception:
        connection.rollback()
        raise
    finally:
        connection.close()


def init_db() -> None:
    with connect() as db:
        db.executescript(
            """
            CREATE TABLE IF NOT EXISTS servers (
                id TEXT PRIMARY KEY, name TEXT NOT NULL, hostname TEXT NOT NULL,
                region TEXT NOT NULL DEFAULT 'Unassigned', token_hash TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 1, is_demo INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL, last_seen TEXT
            );
            CREATE TABLE IF NOT EXISTS metrics (
                id INTEGER PRIMARY KEY AUTOINCREMENT, server_id TEXT NOT NULL,
                ts TEXT NOT NULL, cpu REAL NOT NULL, memory REAL NOT NULL,
                disk REAL NOT NULL, memory_total REAL NOT NULL DEFAULT 0,
                disk_total REAL NOT NULL DEFAULT 0, load_1m REAL NOT NULL DEFAULT 0,
                uptime REAL NOT NULL DEFAULT 0,
                FOREIGN KEY(server_id) REFERENCES servers(id) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS metrics_server_ts ON metrics(server_id, ts);
            CREATE TABLE IF NOT EXISTS alerts (
                id TEXT PRIMARY KEY, server_id TEXT NOT NULL, metric TEXT NOT NULL,
                value REAL NOT NULL, threshold REAL NOT NULL, severity TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL,
                acknowledged_at TEXT,
                FOREIGN KEY(server_id) REFERENCES servers(id) ON DELETE CASCADE
            );
            CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            """
        )
        for key, value in DEFAULT_THRESHOLDS.items():
            db.execute("INSERT OR IGNORE INTO settings(key,value) VALUES(?,?)", (key, str(value)))
        db.execute("DELETE FROM metrics WHERE ts < datetime('now','-30 days')")


def thresholds(db: sqlite3.Connection) -> dict[str, float]:
    rows = db.execute("SELECT key,value FROM settings").fetchall()
    return {row["key"]: float(row["value"]) for row in rows}
