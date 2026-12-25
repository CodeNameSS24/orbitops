# OrbitOps

Real-time 3D global incident command center combining a custom-shader Three.js Earth with a zero-dependency Node.js + SQLite backend, Server-Sent Events (SSE) streaming, API-key ingestion, threshold alerting, RBAC auth, and historical outage replay.

**Live Demo:** https://orbitops-6xip.onrender.com/ *(Hosted on Render free tier — first visit may take ~30–50s to wake.)*

## Screenshots

![OrbitOps Live Overview](docs/screenshots/01-overview.png)
*Live global overview streaming telemetry over SSE across 20 regions, showing the real-time UTC day/night terminator, animated great-circle backbone arcs, and global KPI strip.*

![Incident Drill-Down and Failover](docs/screenshots/02-incident-drilldown.png)
*Critical outage injected on Frankfurt (`eu-central-1`) as Admin: pulsing failover beacon, rerouted coral arcs, spiked p95 latency sparkline, workflow stage selector, live operator comment, and WebGL Perf HUD.*

![Historical Outage Replay](docs/screenshots/03-replay.png)
*Replay mode scrubbing through SQLite time-series history (`Play / 1× / 4×`), reconstructing past outages, degraded peers, and smooth historical sparkline curves.*

![Ops Console Alert Rules](docs/screenshots/04-ops-console.png)
*Ops Console for managing consecutive-breach alert rules, optional HMAC-SHA256 webhook targets, webhook delivery logs, ingestion API keys, and the append-only audit trail.*

![Guide and Glossary Modal](docs/screenshots/05-guide.png)
*Built-in Guide & Glossary (`?`) explaining metrics, globe layers, stream modes, RBAC roles, Ops Console tools, and keyboard shortcuts.*

## Features

- **Interactive 3D Globe:** Custom GLSL day/night city lights, terrain relief, ocean glint/flow, cloud shells, atmosphere halo, live UTC solar terminator, animated great-circle failover arcs, hover tooltips, click-to-fly camera transitions, and adaptive DPR.
- **Persistence & Replay:** Built-in `node:sqlite` (WAL) storing metrics, incidents, comments, alert rules, webhook deliveries, sessions, API keys, and audit logs. Supports `15m / 1h / 24h / 7d` time-bucketed queries and a timeline replay scrubber.
- **Ingestion & Alerting:** Rate-limited `POST /api/ingest` (`X-API-Key`), standalone HTTP/edge probe worker (`worker/probe.mjs`), consecutive-breach alert rules with cooldown deduplication, and HMAC-SHA256 signed webhooks with retry backoff.
- **Auth & Workflow:** `scrypt`-hashed passwords, `HttpOnly` sessions, RBAC (`viewer < operator < admin`), append-only audit trail, incident workflow stages, and live SSE-synced operator comments.
- **Ops & Accessibility:** `/healthz`, `/readyz`, Prometheus `/metrics`, Docker Compose setup, GitHub Actions CI, `?` Guide & Glossary modal, keyboard shortcuts, and an accessible Table View fallback.

## Quick Start

Requires **Node.js 22.13+**.

```bash
npm start   # http://127.0.0.1:4173
npm test    # unit + HTTP integration tests
```

Run the optional probe worker after generating a key in **Ops → API Keys**:

```bash
ORBITOPS_API_URL=http://127.0.0.1:4173 ORBITOPS_API_KEY=ops_YOUR_KEY npm run probe
```

### Docker Compose

```bash
docker compose up --build
```

Starts `orbitops-api` (with persistent SQLite volume) and `orbitops-probe`.

## Demo Accounts

| Role | Email | Password |
| :--- | :--- | :--- |
| Admin | `admin@orbitops.dev` | `admin123` |
| Operator | `operator@orbitops.dev` | `operator123` |
| Viewer | `viewer@orbitops.dev` | `viewer123` |

## Structure

```text
index.html                  # App shell + Three.js importmap
styles.css                  # Glassmorphism UI styles
docs/screenshots/           # Full-frame live deployment screenshots
Dockerfile / docker-compose.yml
.github/workflows/ci.yml    # Tests + Docker build check
server/
  index.mjs                 # HTTP/SSE server & REST API
  db.mjs                    # node:sqlite schema, time-bucketed & replay queries
  auth.mjs                  # scrypt, sessions, RBAC, HMAC signing
  alerts.mjs                # Alert rule evaluator & webhook dispatcher
  ratelimit.mjs             # Sliding-window rate limiter
worker/probe.mjs            # Standalone telemetry probe worker
src/
  core/                     # Shared geo math, 20 regions, telemetry engine
  scene/globe.js            # Three.js shaders, arcs, raycasting
  ui/app.js                 # UI controller (SSE + local fallback)
tests/
  core.test.mjs             # Unit tests
  integration.test.mjs      # HTTP integration tests
```

## API Overview

| Route | Auth | Purpose |
| :--- | :--- | :--- |
| `GET /healthz`, `/readyz`, `/metrics` | Public | Health, readiness, Prometheus metrics |
| `GET /api/stream` | Public | SSE stream (`snapshot`, `event`, `comment`) |
| `GET /api/series/:regionId?window=` | Public | Time-bucketed metrics (`15m`, `1h`, `24h`, `7d`) |
| `GET /api/replay/range`, `/api/replay?ts=` | Public | Historical replay timeline & snapshot |
| `POST /api/auth/*` | Public | `login`, `demo-login`, `register`, `logout` |
| `POST /api/ingest` | `X-API-Key` / `admin` | Ingest regional metric batches |
| `POST /api/chaos` | `admin` | Inject fault & trigger failover arcs |
| `POST /api/incidents/:id/*` | `operator+` | `ack`, `resolve`, `status`, `comments` |
| `GET/POST/PATCH/DELETE /api/rules` | `operator+` / `admin` | Manage alert rules & webhooks |
| `GET /api/webhooks/deliveries` | `operator+` | Webhook delivery history |
| `GET/POST/DELETE /api/keys` | `admin` | Create/revoke ingestion API keys |
| `GET /api/audit` | `operator+` | Append-only audit log |
