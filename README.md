# PulseOps

PulseOps is a distributed host-monitoring service with a TypeScript and Express API, PostgreSQL metric storage, Redis coordination, a lightweight Node.js host agent, and a green browser dashboard.

## Runtime layout

- src/app.ts defines the HTTP API, security middleware, readiness probes, metrics, and static dashboard delivery.
- src/services/metrics.ts validates and stores agent telemetry and applies alert thresholds transactionally.
- src/agent.ts collects CPU, memory, disk, load, and uptime metrics on monitored hosts.
- migrations/ contains ordered SQL schema changes. Metrics are range-partitioned by UTC day and old partitions are removed by the maintenance worker.
- Redis provides shared rate limits, short-lived dashboard caches, and event fanout across API replicas.
- src/pulseops/web/ contains the browser UI in plain JavaScript, HTML, and CSS.

The API is stateless across replicas. Dashboard requests use Redis-backed short-lived caches, and Server-Sent Events distribute alert changes through Redis Pub/Sub. PostgreSQL is the source of truth.

## Run with Docker Compose

1. Install Docker Compose.
2. Copy .env.example to .env.
3. Set POSTGRES_PASSWORD and PULSEOPS_ADMIN_TOKEN. The database password must match in DATABASE_URL; keep it URL-safe or URL-encode it.
4. Start PulseOps:

    docker compose up --build

Open http://localhost:8000. Sign in with PULSEOPS_ADMIN_TOKEN. The token is held in browser memory and is cleared on refresh or sign-out.

Compose starts PostgreSQL, Redis, a migration job, the API, and a partition-retention worker. Data is stored in named volumes. The demo fleet is off by default. To enable the four simulated hosts locally, set `PULSEOPS_DEMO=1` and run `docker compose --profile demo up --build`; keep it disabled in production.

## Run Node locally

Requires Node.js 22.13 or newer, PostgreSQL 18, and Redis 8.

    npm ci
    Copy-Item .env.example .env
    # Set local DATABASE_URL, MIGRATION_DATABASE_URL, REDIS_URL, and PULSEOPS_ADMIN_TOKEN.
    npm run build
    npm run migrate

If migrating an existing SQLite installation, import it now as described below. In one terminal, start the partition worker:

    npm run maintain

In another terminal, start the API:

    npm start

The API fails closed if the administrator token is missing or shorter than 32 characters. Generate one with:

    node -e "console.log(require('node:crypto').randomBytes(48).toString('base64url'))"

## Enroll a monitored host

Add a server in the dashboard and copy its one-time agent token. On the host, install Node.js 22.13 or newer and check out this repository. Build the agent once:

    npm ci
    npm run build

Save the enrollment token in a file named .pulseops-agent-token beside the checkout. On Linux or macOS, restrict it with chmod 600 .pulseops-agent-token. Then run the command copied from the enrollment dialog:

    node dist/agent.js --url https://PULSEOPS_HOST --server-id SERVER_ID --token-file ./.pulseops-agent-token

The agent samples every 15 seconds by default, uses bounded request timeouts and exponential backoff, and requires HTTPS outside localhost. Use a service manager to restart it after host reboots. Never put enrollment tokens in command arguments, shell history, logs, or source control.

## API contract

- GET /healthz is the liveness probe.
- GET /readyz checks PostgreSQL and Redis.
- GET /api/health is a minimal public health response.
- POST /api/v1/ingest/:serverId accepts a validated agent sample in X-Agent-Token.
- Management routes under /api require the configured administrator bearer token.
- GET /api/events streams dashboard refresh signals for alert transitions.

Agent tokens are stored as SHA-256 hashes and authorize ingestion only. Management routes use constant-time bearer-token comparison. AI suggestions are disabled by default and send only pseudonymous, minimized fleet readings to the configured model.

## Import an existing SQLite installation

Stop the old PulseOps API so the SQLite database is no longer changing, then make a backup of `pulseops.db` and keep it until the import is verified. After the new PostgreSQL schema is migrated, import the SQLite file once and before starting the API:

    npm run import:sqlite -- .\\pulseops.db

The importer opens SQLite read-only and transfers servers, metric history, alerts, and thresholds in one PostgreSQL transaction. It only imports into a PostgreSQL database with no existing servers, metrics, or alerts; this prevents accidental merges into a live fleet. It records a hashed source key so rerunning the same import is skipped. SQLite's older schema did not record the exact time a resolved alert recovered, so imported resolved alerts keep `resolved_at` empty.

## Data and retention

Metric rows use UTC timestamps in daily PostgreSQL partitions. A dedicated maintenance process creates future partitions and drops daily partitions older than 31 days. Keep PostgreSQL backups and point-in-time recovery enabled in production. Changing the default retention requires a reviewed migration and a storage-capacity plan.

Database queries use parameter binding, a bounded pool, request/query timeouts, and indexes that match the fleet and time-range access paths. For deployments with many API replicas, connect through a managed PostgreSQL pooler and size total connections against the database plan.

## Production deployment

The local Compose file is a single-host starting point. A production deployment should use:

- at least three stateless API replicas behind a TLS-terminating load balancer;
- a highly available managed PostgreSQL deployment with backups and point-in-time recovery;
- a highly available Redis deployment for shared rate limits, cache, and event fanout;
- a separate single logical maintenance worker (the database advisory lock prevents duplicate partition jobs);
- a trusted proxy configuration, secret manager, and alerting on readiness, database saturation, Redis failures, ingestion latency, and dropped agent samples.

This repository sets a target of 5,000 simultaneous dashboard users. That capacity is not certified by the local Compose setup: run the load profile under ops/load/ against production-sized API, Redis, and PostgreSQL resources before serving users. The current administrator credential is one shared token; individual user accounts, tenant isolation, roles, and audit history are still required before exposing the manager to a broad customer base.

The dashboard profile starts 5,000 users, requests all dashboard APIs every 25–35 seconds, and gates on p95 below 500 ms and less than 1% failed requests. The event-stream profile separately holds 5,000 authenticated SSE connections. Run the two profiles against staging, then repeat with both traffic types active using a distributed load generator. Keep the load generator outside the PulseOps hosts and record its CPU/network usage with each result.

## Configuration

| Variable | Purpose |
| --- | --- |
| DATABASE_URL | PostgreSQL connection string used by the API |
| MIGRATION_DATABASE_URL | Direct PostgreSQL connection used by migration and maintenance jobs |
| REDIS_URL | Shared Redis connection string |
| DB_POOL_MAX | Maximum PostgreSQL connections per API process |
| DB_SSL | Require verified TLS for PostgreSQL connections |
| TRUST_PROXY | Trust one reverse proxy hop for client IP handling |
| PULSEOPS_ADMIN_TOKEN | Required administrator bearer token, at least 32 characters |
| PULSEOPS_DEMO | Enable simulated demo machines; disabled by default |
| PULSEOPS_AI_ENABLED | Enable the on-demand AI advisor |
| OPENAI_API_KEY | Secret for the optional AI advisor |
| OPENAI_MODEL | Model used for fleet suggestions |
| OPENAI_TIMEOUT_SECONDS | Maximum wait for an advisor request |

## Delivery plan

See PLAN.md for the review sequence toward the 5,000-concurrent-user target and the checks still needed before production.
