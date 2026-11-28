# PulseOps production-readiness plan

## Capacity objective

Support 5,000 simultaneous authenticated dashboard connections across multiple API replicas, with distributed agents ingesting telemetry and PostgreSQL retaining 31 days of metrics. This is a design target; capacity must be measured with a repeatable load profile on representative production resources.

## Review sequence

1. **Foundation and distributed monitoring** — central API, agent ingestion, green dashboard, metric history, and alerts.
2. **Management API protection** — administrator token, protected management routes, and sign-in UI.
3. **Node.js and PostgreSQL migration** — strict TypeScript and Express runtime, PostgreSQL SQL migrations and daily partitions, a read-only SQLite import path, bounded database pools, Redis-backed rate limits/cache/events, readiness probes, structured logs, metrics, graceful shutdown, Node agent, and optional single-leader demo worker.
4. **Customer identity and isolation** — individual users, organizations, password hashing or SSO, session rotation, roles, tenant-scoped data access, audit events, recovery, and secret rotation.
5. **Load and data-path scaling** — paginated fleet APIs, bounded metric aggregation, agent batch ingestion, queue/backpressure decisions, Redis and PostgreSQL capacity profiles, and a 5,000-user load run with published hardware/results.
6. **Operational hardening** — CI checks, vulnerability scanning, backup/restore drills, deployment manifests, autoscaling, SLO dashboards, alert routing, and incident runbooks.

## Completion criteria

- A clean PostgreSQL and Redis install can migrate and start without manual schema setup.
- Management APIs enforce identity, role, and organization boundaries on every request.
- Agents send authenticated samples over HTTPS with jittered retries and no secret-bearing logs.
- Historical queries are bounded and indexed; retention maintenance is safe across multiple deployments.
- API replicas share cache, rate-limit, and event state and can drain connections during rollout.
- The load run sustains 5,000 simultaneous dashboard sessions for at least 30 minutes with agreed p95 latency, error-rate, and database utilization budgets.
- Restore, token rotation, dependency update, and incident procedures are documented and rehearsed.
