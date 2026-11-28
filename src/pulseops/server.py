"""PulseOps central API and dashboard server."""

from __future__ import annotations

import asyncio
import hashlib
import json
import math
import os
import secrets
import sqlite3
import time
import uuid
from contextlib import asynccontextmanager, contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import uvicorn
from fastapi import FastAPI, Header, HTTPException, Query
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

DB_PATH = Path(os.getenv("PULSEOPS_DB", "pulseops.db"))
DEMO_ENABLED = os.getenv("PULSEOPS_DEMO", "1").lower() not in {"0", "false", "no"}
WEB_DIR = Path(__file__).parent / "web"
DEFAULT_THRESHOLDS = {"cpu": 85, "memory": 90, "disk": 90}


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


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
                acknowledged_at TEXT, FOREIGN KEY(server_id) REFERENCES servers(id) ON DELETE CASCADE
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


def insert_metric(db: sqlite3.Connection, server_id: str, data: dict[str, Any], ts: str | None = None) -> None:
    timestamp = ts or now_iso()
    db.execute(
        """INSERT INTO metrics(server_id,ts,cpu,memory,disk,memory_total,disk_total,load_1m,uptime)
           VALUES(?,?,?,?,?,?,?,?,?)""",
        (server_id, timestamp, data["cpu_percent"], data["memory_percent"], data["disk_percent"],
         data.get("memory_total_bytes", 0) / (1024 ** 3), data.get("disk_total_bytes", 0) / (1024 ** 3),
         data.get("load_1m", 0), data.get("uptime_seconds", 0)),
    )
    db.execute("UPDATE servers SET last_seen=? WHERE id=?", (timestamp, server_id))
    limits = thresholds(db)
    for metric, value in (("cpu", data["cpu_percent"]), ("memory", data["memory_percent"]), ("disk", data["disk_percent"])):
        active = db.execute("SELECT id FROM alerts WHERE server_id=? AND metric=? AND status IN ('open','acknowledged')", (server_id, metric)).fetchone()
        if value >= limits[metric] and not active:
            severity = "critical" if value >= min(99, limits[metric] + 10) else "warning"
            db.execute(
                "INSERT INTO alerts(id,server_id,metric,value,threshold,severity,status,created_at) VALUES(?,?,?,?,?,?,?,?)",
                (uuid.uuid4().hex[:10], server_id, metric, value, limits[metric], severity, "open", timestamp),
            )
        elif value < limits[metric] and active:
            db.execute("UPDATE alerts SET status='resolved' WHERE id=?", (active["id"],))


def metric_dict(row: sqlite3.Row | None) -> dict[str, Any] | None:
    if row is None:
        return None
    return {
        "timestamp": row["ts"], "cpu": row["cpu"], "memory": row["memory"], "disk": row["disk"],
        "memory_total_gb": row["memory_total"], "disk_total_gb": row["disk_total"],
        "load_1m": row["load_1m"], "uptime_seconds": row["uptime"],
    }


def seed_demo() -> None:
    with connect() as db:
        if db.execute("SELECT 1 FROM servers WHERE is_demo=1 LIMIT 1").fetchone():
            return
        machines = [
            ("edge-01", "Edge Gateway 01", "edge-01.pulse.local", "US East", 35, 54, 42),
            ("api-01", "API Node 01", "api-01.pulse.local", "US East", 63, 71, 61),
            ("db-01", "Primary Database", "db-01.pulse.local", "EU West", 48, 82, 74),
            ("worker-02", "Worker Node 02", "worker-02.pulse.local", "AP South", 76, 64, 39),
        ]
        now = time.time()
        for sid, name, hostname, region, cpu, memory, disk in machines:
            db.execute(
                "INSERT OR IGNORE INTO servers(id,name,hostname,region,token_hash,is_demo,created_at,last_seen) VALUES(?,?,?,?,?,?,?,?)",
                (sid, name, hostname, region, hashlib.sha256(secrets.token_bytes(24)).hexdigest(), 1, now_iso(), now_iso()),
            )
            for index in range(48):
                phase = (index / 48) * math.tau
                sample = {
                    "cpu_percent": max(2, min(98, cpu + math.sin(phase) * 15 + math.sin(phase * 3) * 5)),
                    "memory_percent": max(5, min(98, memory + math.sin(phase - .8) * 6)),
                    "disk_percent": max(5, min(98, disk + math.sin(phase / 6) * 1.7)),
                    "memory_total_bytes": (16 if "db" in sid else 8) * 1024 ** 3,
                    "disk_total_bytes": 200 * 1024 ** 3,
                    "load_1m": round(cpu / 100 * 8, 2),
                    "uptime_seconds": 10_000_000 + index * 1800,
                }
                insert_metric(db, sid, sample, datetime.fromtimestamp(now - (47 - index) * 1800, timezone.utc).isoformat(timespec="seconds"))


async def demo_loop() -> None:
    phase = 0.0
    while True:
        await asyncio.sleep(5)
        phase += .25
        with connect() as db:
            rows = db.execute("SELECT id FROM servers WHERE is_demo=1 AND enabled=1").fetchall()
            for index, row in enumerate(rows):
                base = [36, 63, 48, 76][index % 4]
                cpu = max(4, min(99, base + math.sin(phase + index) * 24 + math.sin(phase * .35) * 8))
                memory = [55, 71, 82, 64][index % 4] + math.sin(phase * .18 + index) * 3
                disk = [42, 61, 74, 39][index % 4] + min(12, phase / 180)
                sample = {
                    "cpu_percent": cpu, "memory_percent": memory, "disk_percent": disk,
                    "memory_total_bytes": (16 if index == 2 else 8) * 1024 ** 3,
                    "disk_total_bytes": 200 * 1024 ** 3, "load_1m": round(cpu / 100 * 8, 2),
                    "uptime_seconds": 10_000_000 + int(time.time() % 100_000),
                }
                insert_metric(db, row["id"], sample)


@asynccontextmanager
async def lifespan(_: FastAPI):
    init_db()
    if DEMO_ENABLED:
        seed_demo()
        task = asyncio.create_task(demo_loop())
    else:
        task = None
    yield
    if task:
        task.cancel()


app = FastAPI(title="PulseOps API", version="0.1.0", lifespan=lifespan)
app.mount("/assets", StaticFiles(directory=WEB_DIR), name="assets")


class ServerInput(BaseModel):
    name: str = Field(min_length=2, max_length=80)
    hostname: str = Field(min_length=2, max_length=253)
    region: str = Field(default="Unassigned", min_length=2, max_length=80)


class MetricInput(BaseModel):
    cpu_percent: float = Field(ge=0, le=100)
    memory_percent: float = Field(ge=0, le=100)
    disk_percent: float = Field(ge=0, le=100)
    memory_total_bytes: int = Field(default=0, ge=0)
    disk_total_bytes: int = Field(default=0, ge=0)
    load_1m: float = Field(default=0, ge=0)
    uptime_seconds: int = Field(default=0, ge=0)


class ThresholdInput(BaseModel):
    cpu: float = Field(ge=1, le=100)
    memory: float = Field(ge=1, le=100)
    disk: float = Field(ge=1, le=100)


@app.get("/")
def home() -> FileResponse:
    return FileResponse(WEB_DIR / "index.html")


@app.get("/api/health")
def health() -> dict[str, str]:
    return {"status": "ok", "service": "pulseops-central"}


@app.get("/api/servers")
def list_servers() -> list[dict[str, Any]]:
    with connect() as db:
        servers = db.execute("SELECT * FROM servers ORDER BY name COLLATE NOCASE").fetchall()
        results = []
        for server in servers:
            latest = db.execute("SELECT * FROM metrics WHERE server_id=? ORDER BY ts DESC LIMIT 1", (server["id"],)).fetchone()
            results.append({
                "id": server["id"], "name": server["name"], "hostname": server["hostname"],
                "region": server["region"], "enabled": bool(server["enabled"]), "is_demo": bool(server["is_demo"]),
                "last_seen": server["last_seen"], "metrics": metric_dict(latest),
            })
        return results


@app.post("/api/servers", status_code=201)
def create_server(payload: ServerInput) -> dict[str, Any]:
    server_id = uuid.uuid4().hex[:10]
    token = secrets.token_urlsafe(32)
    with connect() as db:
        db.execute(
            "INSERT INTO servers(id,name,hostname,region,token_hash,created_at) VALUES(?,?,?,?,?,?)",
            (server_id, payload.name, payload.hostname, payload.region, hashlib.sha256(token.encode()).hexdigest(), now_iso()),
        )
    return {"id": server_id, "name": payload.name, "hostname": payload.hostname, "region": payload.region, "agent_token": token}


@app.put("/api/servers/{server_id}")
def update_server(server_id: str, payload: ServerInput) -> dict[str, Any]:
    with connect() as db:
        cursor = db.execute("UPDATE servers SET name=?,hostname=?,region=? WHERE id=?", (payload.name, payload.hostname, payload.region, server_id))
        if cursor.rowcount == 0:
            raise HTTPException(404, "Server not found")
    return {"id": server_id, **payload.model_dump()}


@app.delete("/api/servers/{server_id}", status_code=204)
def delete_server(server_id: str) -> None:
    with connect() as db:
        db.execute("PRAGMA foreign_keys=ON")
        cursor = db.execute("DELETE FROM servers WHERE id=?", (server_id,))
        if cursor.rowcount == 0:
            raise HTTPException(404, "Server not found")


@app.post("/api/v1/ingest/{server_id}")
def ingest(server_id: str, payload: MetricInput, x_agent_token: str = Header(default="")) -> dict[str, str]:
    token_hash = hashlib.sha256(x_agent_token.encode()).hexdigest()
    with connect() as db:
        server = db.execute("SELECT id,enabled FROM servers WHERE id=? AND token_hash=?", (server_id, token_hash)).fetchone()
        if not server:
            raise HTTPException(401, "Invalid server ID or agent token")
        if not server["enabled"]:
            raise HTTPException(403, "Server monitoring is paused")
        insert_metric(db, server_id, payload.model_dump())
    return {"status": "accepted"}


@app.get("/api/metrics")
def get_metrics(
    server_id: str | None = None,
    range: str = Query(default="1h", pattern="^(1h|6h|24h|7d)$"),
) -> dict[str, Any]:
    seconds = {"1h": 3600, "6h": 21600, "24h": 86400, "7d": 604800}[range]
    since = datetime.fromtimestamp(time.time() - seconds, timezone.utc).isoformat(timespec="seconds")
    with connect() as db:
        if server_id:
            rows = db.execute("SELECT * FROM metrics WHERE server_id=? AND ts>=? ORDER BY ts", (server_id, since)).fetchall()
            return {"server_id": server_id, "points": [metric_dict(row) for row in rows]}
        rows = db.execute("SELECT * FROM metrics WHERE ts>=? ORDER BY ts", (since,)).fetchall()
        grouped: dict[str, list[dict[str, Any]]] = {}
        for row in rows:
            grouped.setdefault(row["server_id"], []).append(metric_dict(row))
        return {"series": grouped}


@app.get("/api/alerts")
def list_alerts(status: str = Query(default="active", pattern="^(active|all|resolved)$")) -> list[dict[str, Any]]:
    where = "WHERE a.status IN ('open','acknowledged')" if status == "active" else ("WHERE a.status='resolved'" if status == "resolved" else "")
    with connect() as db:
        rows = db.execute(
            f"""SELECT a.*,s.name AS server_name,s.hostname FROM alerts a
                JOIN servers s ON s.id=a.server_id {where} ORDER BY a.created_at DESC LIMIT 200"""
        ).fetchall()
        return [dict(row) for row in rows]


@app.post("/api/alerts/{alert_id}/ack")
def acknowledge_alert(alert_id: str) -> dict[str, str]:
    with connect() as db:
        cursor = db.execute("UPDATE alerts SET status='acknowledged',acknowledged_at=? WHERE id=? AND status='open'", (now_iso(), alert_id))
        if cursor.rowcount == 0:
            row = db.execute("SELECT status FROM alerts WHERE id=?", (alert_id,)).fetchone()
            if not row:
                raise HTTPException(404, "Alert not found")
            return {"status": row["status"]}
    return {"status": "acknowledged"}


@app.get("/api/settings")
def get_settings() -> dict[str, Any]:
    with connect() as db:
        return {"thresholds": thresholds(db), "demo_enabled": DEMO_ENABLED, "refresh_seconds": 5}


@app.put("/api/settings/thresholds")
def update_thresholds(payload: ThresholdInput) -> dict[str, Any]:
    with connect() as db:
        for key, value in payload.model_dump().items():
            db.execute("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", (key, str(value)))
    return {"thresholds": payload.model_dump()}


@app.get("/api/overview")
def overview() -> dict[str, Any]:
    servers = list_servers()
    metrics = [server["metrics"] for server in servers if server["metrics"]]
    with connect() as db:
        active_alerts = db.execute("SELECT COUNT(*) AS count FROM alerts WHERE status IN ('open','acknowledged')").fetchone()["count"]
    total = len(servers)
    online = sum(1 for server in servers if server["last_seen"] and (time.time() - datetime.fromisoformat(server["last_seen"]).timestamp()) < 30)
    return {
        "total_servers": total, "online_servers": online, "offline_servers": total - online,
        "active_alerts": active_alerts,
        "avg_cpu": round(sum(item["cpu"] for item in metrics) / len(metrics), 1) if metrics else 0,
        "avg_memory": round(sum(item["memory"] for item in metrics) / len(metrics), 1) if metrics else 0,
        "servers": servers,
    }


def run() -> None:
    uvicorn.run("pulseops.server:app", host=os.getenv("PULSEOPS_HOST", "0.0.0.0"), port=int(os.getenv("PULSEOPS_PORT", "8000")), reload=False)


if __name__ == "__main__":
    run()
