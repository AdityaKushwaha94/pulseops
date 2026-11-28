# PulseOps

PulseOps is a distributed monitoring MVP with one central FastAPI service, lightweight Python agents, and a green management dashboard. It tracks CPU, memory, disk, load, uptime, alert history, and fleet health.

## Project structure

```text
pulseops/
├── .env.example             # Safe configuration template; copy to .env
├── .gitignore               # Secrets, local environments, databases, and build output
├── docker-compose.yml
├── Dockerfile
├── pyproject.toml
├── PLAN.md
└── src/pulseops/
    ├── agent.py             # Distributed host collector CLI
    ├── auth.py              # Management API bearer-token authentication
    ├── config.py            # Environment and .env configuration
    ├── database.py          # SQLite schema and connection handling
    ├── models.py            # Validated API request models
    ├── server.py            # FastAPI app, routes, and lifecycle
    ├── services/
    │   ├── ai.py            # On-demand OpenAI fleet advisor
    │   └── metrics.py       # Metric persistence, thresholds, demo fleet
    └── web/
        ├── app.js
        ├── index.html
        └── styles.css
```

## Run locally

Requires Python 3.10 or newer.

```powershell
python -m venv .venv
.venv\Scripts\Activate.ps1
Copy-Item .env.example .env
# Generate a unique admin token and set PULSEOPS_ADMIN_TOKEN in .env:
python -c "import secrets; print(secrets.token_urlsafe(48))"
pip install -e .
pulseops-server
```

Paste the generated value into `PULSEOPS_ADMIN_TOKEN` in `.env`. PulseOps refuses to start unless the administrator token is at least 32 characters. Open <http://127.0.0.1:8000> and enter the token to unlock the dashboard. The browser keeps the token in memory only; refresh or sign out to clear it. The demo fleet is simulated and enabled by default; set `PULSEOPS_DEMO=0` in `.env` to disable it.

## Connect another machine

1. In **Servers → Add server**, enter the machine name, hostname, and region.
2. Copy its one-time agent token.
3. Install PulseOps on that machine and run:

```powershell
pip install -e .
pulseops-agent --url http://PULSEOPS_HOST:8000 --server-id SERVER_ID --token AGENT_TOKEN
```

Run the agent with a service supervisor so it restarts after reboot. Use an HTTPS URL outside local development. The central service stores only a SHA-256 hash of each agent enrollment token. Agent tokens authorize ingestion only; they cannot access management routes.

## AI operations advisor

The advisor is optional and disabled by default. To enable it, set `PULSEOPS_AI_ENABLED=1` and add your OpenAI API key to the ignored `.env` file:

```dotenv
PULSEOPS_AI_ENABLED=1
OPENAI_API_KEY=your-key-here
OPENAI_MODEL=gpt-6.2-astra
OPENAI_TIMEOUT_SECONDS=20
```

Restart PulseOps, then click **Generate suggestions** in the dashboard. The request is on demand; it is never sent during the five-second dashboard refresh. PulseOps sends pseudonymous node labels, online/offline state, CPU/memory/disk/load readings, configured thresholds, and aggregated active-alert counts to the OpenAI Responses API. It omits hostnames, server names, server IDs, and agent tokens. Model API usage may incur charges. The UI shows an explanation before the feature is configured.

The advisor returns prioritized suggestions with observed metric evidence and safe diagnostic next steps. Treat its output as operational guidance to review, not an automated action.

## Configuration

Copy `.env.example` to `.env`; `.gitignore` excludes `.env` and other local secrets while keeping the example template tracked.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PULSEOPS_HOST` | `0.0.0.0` | API bind address |
| `PULSEOPS_PORT` | `8000` | API port |
| `PULSEOPS_DB` | `./pulseops.db` | SQLite database path |
| `PULSEOPS_DEMO` | `1` | Seed and simulate demo machines |
| `PULSEOPS_ADMIN_TOKEN` | required | At least 32 characters; protects every management API route |
| `PULSEOPS_AI_ENABLED` | `0` | Explicitly enable the AI advisor |
| `OPENAI_API_KEY` | empty | API credential; keep it in `.env` or a secret manager |
| `OPENAI_MODEL` | `gpt-6.2-astra` | Model used for on-demand fleet suggestions |
| `OPENAI_TIMEOUT_SECONDS` | `20` | Maximum wait for an advisor request |

## Architecture

```text
 monitored hosts                         central PulseOps service
 ┌────────────────────┐   HTTPS/JSON     ┌───────────────────────────┐
 │ PulseOps Python     │ ───────────────▶ │ FastAPI API + SQLite      │
 │ agent (psutil)      │                  │ metrics, alerts, AI route │
 └────────────────────┘                  └─────────────┬─────────────┘
                                                       │ HTTP polling
                                            ┌──────────▼──────────────┐
                                            │ Green browser dashboard │
                                            └─────────────────────────┘
```

## Docker

```powershell
Copy-Item .env.example .env
docker compose up --build
```

The SQLite database is stored in the named `pulseops-data` volume. Compose reads optional values from `.env`; AI stays off unless explicitly enabled.

## Security model

The browser dashboard and all fleet-management APIs require the configured administrator bearer token. The public health endpoint exposes only service status; agent ingestion uses a separate per-host token. The current deployment supports one shared administrator token rather than individual user accounts. Keep it in a secret manager, rotate it when an administrator leaves, and terminate TLS at a trusted reverse proxy before exposing the service. Never send the administrator token or agent tokens over plain HTTP on an untrusted network. AI remains opt-in and uses the same protected management API.
