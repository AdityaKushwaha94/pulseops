# PulseOps delivery plan

## Product goal

Give a small operations team one manageable view of CPU, memory, disk, and host availability across machines. A central service stores the time series; a lightweight agent on each host reports measurements over an authenticated API.

## MVP capabilities

- Central FastAPI service with SQLite-backed host inventory, telemetry, thresholds, and alert history.
- Unique host enrollment token, hashed at rest and displayed once.
- Python/psutil agent that reports CPU, RAM, disk, load, and uptime on a configurable interval.
- Green management dashboard with server CRUD, live fleet overview, resource history, alert acknowledgement, and configurable thresholds.
- In-app alert notifications, five-second refresh, demo fleet, and Docker Compose startup.
- Optional, on-demand OpenAI operations advisor based on minimized fleet telemetry.

## Review sequence (four PRs)

1. **Central service and data model** — health endpoint, SQLite schema, server and settings APIs, retention policy.
2. **Distributed agent ingestion** — per-host enrollment tokens, signed-by-token metric ingestion, agent CLI, offline detection.
3. **Management UI and alert workflow** — fleet dashboard, add/edit/remove hosts, threshold configuration, alert acknowledgement.
4. **History, AI advisor, and operations packaging** — historical charts, explicit opt-in LLM suggestions, environment template, Docker Compose, operator setup guide.

## Definition of done

- A fresh install starts the central service and dashboard using the documented command.
- A second machine can enroll, run its agent, and appear with live CPU, memory, and disk readings.
- Telemetry persists across service restarts and charts support 1 hour, 6 hour, 24 hour, and 7 day views.
- Threshold events appear in the dashboard, can be acknowledged, and resolve when readings return below threshold.
- Fleet managers can add, edit, search, and remove machines.

## Follow-up before public production use

- Authenticate dashboard and management APIs; add role-based access controls.
- Add a shared rate limit and per-user authorization for the paid AI suggestion endpoint.
- Use TLS, rotate/revoke tokens, and rate-limit agent ingestion.
- Move to PostgreSQL and a dedicated time-series store when scale requires it.
- Add external notification channels, alert routing, and agent service installers for each OS.
