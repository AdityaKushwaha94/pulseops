# PulseOps

PulseOps is a distributed system monitoring platform with a central FastAPI service and lightweight Python agents. The green dashboard manages machines, shows live CPU/RAM/disk telemetry, tracks metric history, and raises configurable threshold alerts.

## What works

- SQLite-backed server inventory, metrics, alert history, and thresholds.
- Unique per-server enrollment tokens (hashed at rest and displayed once).
- Python/psutil agent for CPU, memory, disk, load average, and uptime.
- Server add/edit/remove, live fleet overview, historical charts, alert acknowledgement, and threshold management.
- Built-in simulated fleet for a ready-to-view demo; set PULSEOPS_DEMO=0 to disable it.
- Docker Compose deployment for the central service.

Demo telemetry is simulated. To monitor real hosts, enroll each host and run its agent. The dashboard refreshes every five seconds.

## Run locally

Requires Python 3.10 or newer.

```powershell
python -m venv .venv
.venv\Scripts\Activate.ps1
pip install -e .
pulseops-server
```

Open http://127.0.0.1:8000. API docs are at http://127.0.0.1:8000/docs.

## Connect another machine

1. In **Servers → Add server**, enter the machine name, hostname, and region.
2. Copy the one-time agent token shown after creation.
3. On the monitored host, install this project and run:

```powershell
pip install -e .
pulseops-agent --url http://PULSEOPS_HOST:8000 --server-id SERVER_ID --token AGENT_TOKEN
```

Keep the token secret and run the agent under a service supervisor so it restarts after reboot.

## Start with Docker

```powershell
docker compose up --build
```

The SQLite database is stored in the named pulseops-data volume. Configure PULSEOPS_DB, PULSEOPS_HOST, PULSEOPS_PORT, and PULSEOPS_DEMO with environment variables.

## Production note

The management UI is not authenticated yet. Keep it on a trusted network and add HTTPS plus an authentication proxy before exposing it publicly. See PLAN.md for the four-PR delivery roadmap and hardening follow-ups.
