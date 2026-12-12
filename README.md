# PulseOps

PulseOps is a distributed host-monitoring service with a TypeScript and Express API, PostgreSQL metric storage, Redis coordination, a lightweight Node.js host agent, and a green browser dashboard.

## Download the desktop app

Free for macOS, Windows and Linux. It monitors this computer on its own: no server, account or cloud needed. Go to the [latest release](https://github.com/AdityaKushwaha94/pulseops/releases/latest) and take the file for your system:

| System | File | Steps |
|---|---|---|
| Mac (Apple silicon) | `PulseOps-<version>-mac-arm64.dmg` | Open the DMG and drag PulseOps to Applications. On first launch, approve it in System Settings, Privacy & Security, Open Anyway. |
| Mac (Intel) | `PulseOps-<version>-mac-x64.dmg` | Same as above. |
| Windows | `PulseOps-<version>-win-x64.exe` | Run it. If SmartScreen warns, click More info, then Run anyway. |
| Linux | `PulseOps-<version>-linux-*.AppImage` or `.deb` | `chmod +x` and run the AppImage, or `sudo apt install ./file.deb`. |

The first-launch prompts appear once per computer because the installers are not signed with a paid certificate. Full steps, checksum verification and troubleshooting are in [docs/install.md](docs/install.md).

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
3. Set POSTGRES_PASSWORD, PULSEOPS_BOOTSTRAP_EMAIL, and a PULSEOPS_BOOTSTRAP_PASSWORD with at least 14 characters. The database password must match in DATABASE_URL; keep it URL-safe or URL-encode it.
4. Start PulseOps:

    docker compose up --build

Open http://localhost:8000 and sign in with the bootstrap email and password. PulseOps creates that owner account only when the users table is empty. After first sign-in, clear both bootstrap values from `.env`; the owner can create, disable, reset, and remove workspace accounts in Settings. New members share the default workspace and receive their own role and revocable sessions.

Compose starts PostgreSQL, Redis, a migration job, the API, and a partition-retention worker. Data is stored in named volumes. The demo fleet is off by default. To enable the four simulated hosts locally, set `PULSEOPS_DEMO=1` and run `docker compose --profile demo up --build`; keep it disabled in production.

## Run Node locally

Requires Node.js 22.13 or newer, PostgreSQL 18, and Redis 8.

    npm ci
    Copy-Item .env.example .env
    # Set local DATABASE_URL, MIGRATION_DATABASE_URL, REDIS_URL, PULSEOPS_BOOTSTRAP_EMAIL, and PULSEOPS_BOOTSTRAP_PASSWORD.
    npm run build
    npm run migrate

If migrating an existing SQLite installation, import it now as described below. In one terminal, start the partition worker:

    npm run maintain

In another terminal, start the API:

    npm start

For an existing database with accounts, the bootstrap email and password can remain unset. If it has no accounts, startup fails until both bootstrap values are set.

## Desktop client

PulseOps includes an Electron desktop client for Windows, macOS, and Linux. It connects to an existing PulseOps deployment; it does not bundle PostgreSQL, Redis, or the API. Install and run the server stack separately using the steps above, then open the client and enter its HTTPS address. For local development, `http://localhost:8000` is also accepted.

To run the desktop client from a checkout, install dependencies with `npm ci` and use `npm run desktop`. To package the current operating system, run `npm run desktop:dist`; installers are written to `release/desktop`. `npm run desktop:dir` creates an unpacked application for local packaging checks. CI release builds are described in [docs/desktop-app.md](docs/desktop-app.md).

The client stores the selected server address in its per-user application data directory. It does not save account passwords. Sign-in uses the existing PulseOps session flow. Only HTTPS endpoints are accepted for remote servers; plain HTTP is restricted to loopback addresses. The dashboard window blocks cross-origin navigation, popups, embedded web views, and browser permissions.

## Enroll a monitored host

Add a server in the dashboard and copy its one-time agent token. On the host, install Node.js 22.13 or newer and check out this repository. Build the agent once:

    npm ci
    npm run build

Save the enrollment token in a file named .pulseops-agent-token beside the checkout. On Linux or macOS, restrict it with chmod 600 .pulseops-agent-token. Then run the command copied from the enrollment dialog:

    node dist/agent.js --url https://PULSEOPS_HOST --server-id SERVER_ID --token-file ./.pulseops-agent-token

The agent samples every 15 seconds by default, uses bounded request timeouts and exponential backoff, and requires HTTPS outside localhost. Use a service manager to restart it after host reboots. Owners and administrators can rotate a server's token from the fleet table; rotation invalidates the previous token immediately, so replace the host's token file and restart that agent before it can send metrics again. Never put enrollment tokens in command arguments, shell history, logs, or source control.

## API contract

- GET /healthz is the liveness probe.
- GET /readyz checks PostgreSQL and Redis.
- GET /api/health is a minimal public health response.
- POST /api/v1/ingest/:serverId accepts a validated agent sample in X-Agent-Token.
- Management routes under /api require an active workspace account and a valid browser session.
- POST /api/servers/:serverId/rotate-token invalidates the previous agent credential and returns the replacement once.
- GET /api/audit-events returns the owner-visible security activity history using cursor pagination.
- GET /api/events streams dashboard refresh signals for alert transitions.

Agent tokens and session tokens are stored as SHA-256 hashes. Browser sessions use HTTP-only, SameSite cookies with a separate CSRF token for write requests. Passwords use scrypt; login attempts are rate-limited. Owners can add administrators and viewers, disable accounts, and revoke their sessions. Server, alert, metric, AI, cache, settings, and event data are scoped to the account's workspace. AI suggestions are disabled by default and send only pseudonymous, minimized fleet readings to the configured model.

## Import an existing SQLite installation

Stop the old PulseOps API so the SQLite database is no longer changing, then make a backup of `pulseops.db` and keep it until the import is verified. After the new PostgreSQL schema is migrated, import the SQLite file once and before starting the API:

    npm run import:sqlite -- .\\pulseops.db

The importer opens SQLite read-only and transfers servers, metric history, alerts, and thresholds in one PostgreSQL transaction. It only imports into a PostgreSQL database with no existing servers, metrics, or alerts; this prevents accidental merges into a live fleet. It records a SHA-256 hash of the source file so rerunning the same backup is skipped. Metric samples outside the 31-day retention window are omitted and counted in the import log. SQLite's older schema did not record the exact time a resolved alert recovered, so imported resolved alerts keep `resolved_at` empty.

## Data and retention

The migration runner serializes deployments with a PostgreSQL advisory lock, records a SHA-256 checksum for each applied SQL file, and refuses to start if an applied migration was changed or removed. Add a new forward migration for schema changes. On the first run after checksum tracking is introduced, older migration records without checksums are initialized from the checked-out files and logged as legacy backfills.

Metric rows use UTC timestamps in daily PostgreSQL partitions. A dedicated maintenance process creates future partitions and drops daily partitions older than 31 days. Security activity records cover sign-ins, sign-outs, password changes, member lifecycle actions, and agent-token rotations; they are visible to the workspace owner and removed after 365 days. Passwords, session cookies, and agent tokens are never stored in the audit record. Keep PostgreSQL backups and point-in-time recovery enabled in production. Changing either retention period requires a reviewed migration and a storage-capacity plan.

Database queries use parameter binding, a bounded pool, request/query timeouts, and indexes that match the fleet and time-range access paths. For deployments with many API replicas, connect through a managed PostgreSQL pooler and size total connections against the database plan.

## Production deployment

The local Compose file is a single-host starting point. A production deployment should use:

- at least three stateless API replicas behind a TLS-terminating load balancer;
- a highly available managed PostgreSQL deployment with backups and point-in-time recovery;
- a highly available Redis deployment for shared rate limits, cache, and event fanout;
- a separate single logical maintenance worker (the database advisory lock prevents duplicate partition jobs);
- a trusted proxy configuration, secret manager, and alerting on readiness, database saturation, Redis failures, ingestion latency, and dropped agent samples.

Use the [production runbook](docs/production-runbook.md) for rollout, database connection budgeting, backup/restore drills, 5,000-session capacity acceptance, and incident response.

This repository sets a target of 5,000 simultaneous dashboard users. The API supports individual owner, administrator, and viewer accounts with records scoped to the default workspace, but that capacity is not certified by the local Compose setup. Workspace creation, SSO, MFA, and verified email are still open. Run the load profile against production-sized API, Redis, and PostgreSQL resources before making a capacity claim.

Provision 5,000 distinct viewer accounts in staging with `npm run load:provision` after setting `PULSEOPS_BASE_URL`, `PULSEOPS_OWNER_EMAIL`, and `PULSEOPS_OWNER_PASSWORD`. The script writes randomized credentials to the ignored local file `ops/load/user-credentials.json`; protect it. Then set `PULSEOPS_USERS_FILE`, `K6_VUS=5000`, and `K6_DURATION_SECONDS=1800`, and run `k6 run ops/load/dashboard.js`. Each virtual user signs in, keeps one SSE connection open, and requests all dashboard APIs every 25–35 seconds; the profile gates on dashboard API p95 below 500 ms and less than 1% failed requests. `ops/load/events.js` isolates the SSE connection profile and should be run separately. Afterward, run `npm run load:cleanup` with the same owner settings to remove the generated accounts and delete the credentials file. Keep the load generator outside the PulseOps hosts and record its CPU/network usage with each result.

## Configuration

| Variable | Purpose |
| --- | --- |
| DATABASE_URL | PostgreSQL connection string used by the API |
| MIGRATION_DATABASE_URL | Direct PostgreSQL connection used by migration and maintenance jobs |
| REDIS_URL | Shared Redis connection string |
| DB_POOL_MAX | Maximum PostgreSQL connections per API process |
| DB_SSL | Require verified TLS for PostgreSQL connections |
| TRUST_PROXY | Trust one reverse proxy hop for client IP handling |
| PULSEOPS_BOOTSTRAP_EMAIL | Initial owner email, used only while no user accounts exist |
| PULSEOPS_BOOTSTRAP_PASSWORD | Initial owner password, at least 14 characters; remove after first account creation |
| PULSEOPS_DEMO | Enable simulated demo machines; disabled by default |
| PULSEOPS_AI_ENABLED | Enable the on-demand AI advisor |
| OPENAI_API_KEY | Secret for the optional AI advisor |
| OPENAI_MODEL | Model used for fleet suggestions |
| OPENAI_TIMEOUT_SECONDS | Maximum wait for an advisor request |

## Delivery plan

See PLAN.md for the review sequence toward the 5,000-concurrent-user target and the checks still needed before production.
