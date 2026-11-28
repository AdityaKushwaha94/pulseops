"""Metric persistence, alert evaluation, and demo fleet simulation."""

from __future__ import annotations

import asyncio
import hashlib
import math
import secrets
import sqlite3
import time
import uuid
from datetime import datetime, timezone
from typing import Any

from pulseops.database import connect, thresholds


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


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
        active = db.execute(
            "SELECT id FROM alerts WHERE server_id=? AND metric=? AND status IN ('open','acknowledged')",
            (server_id, metric),
        ).fetchone()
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
                sample_time = datetime.fromtimestamp(now - (47 - index) * 1800, timezone.utc).isoformat(timespec="seconds")
                insert_metric(db, sid, sample, sample_time)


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
