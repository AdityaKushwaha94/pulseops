# PulseOps production runbook

## Scope

This runbook covers deployment and recovery for the Node.js API, PostgreSQL, Redis, maintenance worker, and distributed agents. The local Compose stack is for development and single-host evaluation; it is not a highly available production deployment. The 5,000-user objective remains unverified until the capacity procedure below passes on the intended infrastructure.

## Release and rollout

1. Build one immutable image from the reviewed commit and deploy that same image to the migration job and API replicas.
2. Confirm that a recent PostgreSQL backup or point-in-time recovery restore point exists before applying schema changes.
3. Run the migration job once. The migration runner serializes competing releases with a PostgreSQL advisory lock, records file checksums, and refuses changed or missing applied migrations. Add forward migrations; do not edit applied SQL files.
4. Roll API replicas gradually. Each replica must pass `/readyz`, which checks PostgreSQL and Redis. Use `/healthz` only for process liveness. The server handles `SIGTERM` by draining HTTP requests and closing SSE streams.
5. Keep one logical maintenance worker active. The advisory lock prevents duplicate partition cleanup, but extra replicas add needless connection and polling load.
6. Check agent ingestion, alert creation, dashboard refresh events, and structured logs after rollout. Confirm that no credentials appear in logs.

### PostgreSQL connection budget

Size total connections across the whole deployment, not per container. Budget at least:

```text
(API replicas × DB_POOL_MAX) + migration connections + maintenance connections + other consumers
```

Keep that total below the database or pooler limit with headroom for administration, failover, and bursts. The default API pool is 20 connections per replica. Use a managed pooler for multiple API replicas and monitor active, idle, waiting, and rejected connections before increasing replica count.

## Backup and restore

- Enable automated PostgreSQL backups and point-in-time recovery in the database provider. Keep encrypted copies in a separate account or failure domain and restrict restore permissions.
- Define backup retention against the required recovery-point and audit-retention policies. PostgreSQL is the source of truth; Redis contains rebuildable cache, session-cache, rate-limit, and event-fanout state.
- Perform a restore drill at least quarterly and after a major schema change. Restore into an isolated database and network, never over the live database as part of a drill.
- Verify the restored `schema_migrations` history, organizations, users, servers, recent metrics, alerts, and settings. Then run the migration job, start an API instance against the isolated copy, sign in, ingest one sample from a staging agent, and verify the dashboard and alert path.
- Record the restore point, elapsed recovery time, data loss window, image commit, and any failed checks. Keep the original backup until the drill is accepted.

## Capacity acceptance: 5,000 dashboard sessions

Run the profile from a separate load-generator host against a staging deployment sized like the intended production service:

1. Provision 5,000 distinct viewer accounts with `npm run load:provision` and protect the generated `ops/load/user-credentials.json` file.
2. Set `PULSEOPS_BASE_URL`, `PULSEOPS_USERS_FILE`, `K6_VUS=5000`, and `K6_DURATION_SECONDS=1800`.
3. Run `k6 run ops/load/dashboard.js`. Each virtual user signs in, holds an SSE connection, and polls five dashboard APIs every 25–35 seconds.
4. Accept the run only if the configured thresholds pass: failed requests below 1%, dashboard API p95 below 500 ms, dashboard API p99 below 1,000 ms, and checks above 99%.
5. Record the commit, API replica count and CPU/memory, database tier and connection limit, pooler settings, Redis tier and memory, load-generator CPU/network, achieved concurrency, p95/p99 latency, error rate, active database connections, and SSE disconnects.
6. Run `npm run load:cleanup` with the same owner settings and confirm the generated accounts and local credential file are removed.

Do not claim 5,000-user capacity from a successful local build or a short functional run. Repeat the profile during a rolling deployment and with representative agent ingestion before setting production autoscaling and alert thresholds.

## Incident response

### Readiness is failing

Check PostgreSQL reachability, pool saturation, and Redis health from the API network. `/readyz` fails closed when either dependency is unavailable. Restore dependency health before routing traffic back to the replica; do not disable readiness to mask an outage.

### Agent metrics stop

Check the agent service logs, `last_seen`, host DNS/TLS connectivity, and API ingestion errors. If an agent token may be exposed, rotate it in the fleet table, replace the host token file with owner-only permissions, and restart that agent. Rotation invalidates the old token immediately.

### Redis is unavailable

The API fails closed for authentication and shared rate limits. Restore Redis or fail over to the configured highly available service; do not route requests around authentication or rate limiting. Cache contents repopulate from PostgreSQL after recovery.

### Database saturation or storage growth

Check pooler wait time, active sessions, query latency, partition count, and the metrics retention worker. Reduce excess API replicas or pool sizes if total connections exceed budget. Preserve the latest backup before storage or retention changes.

## Credentials

Store database URLs, bootstrap credentials, and the OpenAI key in a secret manager. Clear `PULSEOPS_BOOTSTRAP_EMAIL` and `PULSEOPS_BOOTSTRAP_PASSWORD` after the owner account is created. Keep agent tokens in `.pulseops-agent-token` with owner-only file permissions; never pass tokens as command arguments or include them in support logs.
