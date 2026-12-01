# PulseOps production-readiness plan

## Capacity objective

Support 5,000 simultaneous authenticated dashboard connections across multiple API replicas, with distributed agents ingesting telemetry and PostgreSQL retaining 31 days of metrics. This is a design target; capacity must be measured with a repeatable load profile on representative production resources.

## Review sequence

1. **Foundation and distributed monitoring** — central API, agent ingestion, green dashboard, metric history, and alerts.
2. **Management API protection** — administrator token, protected management routes, and sign-in UI.
3. **Node.js and PostgreSQL migration** — strict TypeScript and Express runtime, checksummed PostgreSQL SQL migrations and daily partitions, a read-only SQLite import path, bounded database pools, Redis-backed rate limits/cache/events, readiness probes, structured logs, metrics, graceful shutdown, Node agent, and optional single-leader demo worker.
4. **Workspace identity and isolation** — individual owner, administrator, and viewer accounts, scrypt password hashes, short-lived cached sessions, CSRF protection, session revocation, login rate limits, and organization-scoped records are implemented for the default workspace. Owner-visible audit records now cover sign-ins, sign-outs, password changes, and member lifecycle actions, with a 365-day retention window. SSO, MFA, verified email, account recovery, and self-service workspace creation remain open.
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

## Current evidence and open work

- TypeScript type checking and production build pass locally; no deployment services or production load run are available in this workspace.
- The workspace model currently provisions one default organization. Workspace creation and cross-workspace administration are not exposed in the UI.
- The 5,000-user load profile covers authenticated API polling and one SSE connection per user, but the capacity objective remains unverified until the profile runs against representative infrastructure and its results are recorded.
- Add SSO or MFA, email verification, account recovery, workspace provisioning, backup/restore drills, and production deployment manifests before treating this as a complete customer-facing service. The operations runbook defines the drill and load acceptance procedures; they still need to be executed and recorded against production-sized infrastructure.
