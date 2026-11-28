"""FastAPI routes and lifecycle for the PulseOps central service."""

from __future__ import annotations

import asyncio
import hashlib
import logging
import secrets
import sqlite3
import threading
import time
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from typing import Any

import uvicorn
from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from openai import OpenAIError

from pulseops.config import AI_ENABLED, DEMO_ENABLED, HOST, OPENAI_API_KEY, OPENAI_MODEL, PORT, WEB_DIR
from pulseops.config import validate_security_config
from pulseops.auth import require_admin
from pulseops.database import connect, init_db, thresholds
from pulseops.models import MetricInput, ServerInput, ThresholdInput
from pulseops.services.ai import AIUnavailable, build_fleet_context, generate_suggestions
from pulseops.services.metrics import demo_loop, insert_metric, metric_dict, now_iso, seed_demo

LOG = logging.getLogger("pulseops.server")
_AI_REQUEST_LOCK = threading.Lock()
_AI_LAST_REQUEST: dict[str, float] = {}
_AI_REQUEST_COOLDOWN_SECONDS = 30


@asynccontextmanager
async def lifespan(_: FastAPI):
    validate_security_config()
    init_db()
    task = None
    if DEMO_ENABLED:
        seed_demo()
        task = asyncio.create_task(demo_loop())
    yield
    if task:
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass


app = FastAPI(title="PulseOps API", version="0.2.0", lifespan=lifespan)
app.mount("/assets", StaticFiles(directory=WEB_DIR), name="assets")


@app.get("/")
def home() -> FileResponse:
    return FileResponse(WEB_DIR / "index.html")


@app.get("/api/health")
def health() -> dict[str, str]:
    return {"status": "ok", "service": "pulseops-central"}


@app.get("/api/servers", dependencies=[Depends(require_admin)])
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


@app.post("/api/servers", status_code=201, dependencies=[Depends(require_admin)])
def create_server(payload: ServerInput) -> dict[str, Any]:
    server_id = uuid.uuid4().hex[:10]
    token = secrets.token_urlsafe(32)
    with connect() as db:
        db.execute(
            "INSERT INTO servers(id,name,hostname,region,token_hash,created_at) VALUES(?,?,?,?,?,?)",
            (server_id, payload.name, payload.hostname, payload.region, hashlib.sha256(token.encode()).hexdigest(), now_iso()),
        )
    return {"id": server_id, **payload.model_dump(), "agent_token": token}


@app.put("/api/servers/{server_id}", dependencies=[Depends(require_admin)])
def update_server(server_id: str, payload: ServerInput) -> dict[str, Any]:
    with connect() as db:
        cursor = db.execute(
            "UPDATE servers SET name=?,hostname=?,region=? WHERE id=?",
            (payload.name, payload.hostname, payload.region, server_id),
        )
        if cursor.rowcount == 0:
            raise HTTPException(404, "Server not found")
    return {"id": server_id, **payload.model_dump()}


@app.delete("/api/servers/{server_id}", status_code=204, dependencies=[Depends(require_admin)])
def delete_server(server_id: str) -> Response:
    with connect() as db:
        cursor = db.execute("DELETE FROM servers WHERE id=?", (server_id,))
        if cursor.rowcount == 0:
            raise HTTPException(404, "Server not found")
    return Response(status_code=204)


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


@app.get("/api/metrics", dependencies=[Depends(require_admin)])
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


@app.get("/api/alerts", dependencies=[Depends(require_admin)])
def list_alerts(status: str = Query(default="active", pattern="^(active|all|resolved)$")) -> list[dict[str, Any]]:
    where = "WHERE a.status IN ('open','acknowledged')" if status == "active" else ("WHERE a.status='resolved'" if status == "resolved" else "")
    with connect() as db:
        rows = db.execute(
            f"""SELECT a.*,s.name AS server_name,s.hostname FROM alerts a
                JOIN servers s ON s.id=a.server_id {where} ORDER BY a.created_at DESC LIMIT 200"""
        ).fetchall()
        return [dict(row) for row in rows]


@app.post("/api/alerts/{alert_id}/ack", dependencies=[Depends(require_admin)])
def acknowledge_alert(alert_id: str) -> dict[str, str]:
    with connect() as db:
        cursor = db.execute(
            "UPDATE alerts SET status='acknowledged',acknowledged_at=? WHERE id=? AND status='open'",
            (now_iso(), alert_id),
        )
        if cursor.rowcount == 0:
            row = db.execute("SELECT status FROM alerts WHERE id=?", (alert_id,)).fetchone()
            if not row:
                raise HTTPException(404, "Alert not found")
            return {"status": row["status"]}
    return {"status": "acknowledged"}


@app.get("/api/settings", dependencies=[Depends(require_admin)])
def get_settings() -> dict[str, Any]:
    with connect() as db:
        return {
            "thresholds": thresholds(db), "demo_enabled": DEMO_ENABLED, "refresh_seconds": 5,
            "ai_enabled": AI_ENABLED and bool(OPENAI_API_KEY), "ai_model": OPENAI_MODEL,
        }


@app.put("/api/settings/thresholds", dependencies=[Depends(require_admin)])
def update_thresholds(payload: ThresholdInput) -> dict[str, Any]:
    with connect() as db:
        for key, value in payload.model_dump().items():
            db.execute(
                "INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                (key, str(value)),
            )
    return {"thresholds": payload.model_dump()}


@app.post("/api/ai/suggestions", dependencies=[Depends(require_admin)])
async def ai_suggestions(request: Request) -> dict[str, str]:
    if not AI_ENABLED or not OPENAI_API_KEY:
        raise HTTPException(503, "AI advisor is disabled. Set PULSEOPS_AI_ENABLED=1 and configure OPENAI_API_KEY.")
    caller = request.client.host if request.client else "unknown"
    now = time.monotonic()
    with _AI_REQUEST_LOCK:
        previous = _AI_LAST_REQUEST.get(caller, 0)
        if now - previous < _AI_REQUEST_COOLDOWN_SECONDS:
            raise HTTPException(429, "Please wait 30 seconds before requesting more suggestions.")
        _AI_LAST_REQUEST[caller] = now
        if len(_AI_LAST_REQUEST) > 1000:
            _AI_LAST_REQUEST.clear()
            _AI_LAST_REQUEST[caller] = now
    context = build_fleet_context()
    try:
        suggestions = await asyncio.to_thread(generate_suggestions, context)
    except AIUnavailable as exc:
        raise HTTPException(503, str(exc)) from exc
    except (OpenAIError, RuntimeError):
        LOG.exception("AI suggestion request failed")
        raise HTTPException(502, "The AI advisor could not complete this request. Try again later.") from None
    return {"model": OPENAI_MODEL, "generated_at": now_iso(), "suggestions": suggestions}


@app.get("/api/overview", dependencies=[Depends(require_admin)])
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
    uvicorn.run("pulseops.server:app", host=HOST, port=PORT, reload=False)


if __name__ == "__main__":
    run()
