# OrbitOps — Full-Stack 3D Global Incident Command Center

OrbitOps is a full-stack observability & incident command center pairing a **custom-shader Three.js Earth** with a **zero-dependency Node.js + SQLite backend**, real-time **SSE streaming**, **API-key metric ingestion**, **alert rules with HMAC-signed webhooks**, **auth + RBAC + audit logging**, **collaborative incident timelines**, **historical outage replay**, **Docker Compose**, and **GitHub Actions CI**.

## Highlights

- **Calibrated 3D Earth (`src/scene/globe.js`):** Custom GLSL day/night city lights, terrain relief via `dFdx`/`dFdy`, ocean shimmer/flow/sun-glint, atmosphere halo, three drifting cloud shells, starfield, live **UTC solar terminator**, and animated great-circle failover arcs. Verified **20/20** land/ocean coordinate accuracy against real global cities.
- **SQLite Persistence & Historical Replay (`server/db.mjs`):** Built-in `node:sqlite` (`WAL` mode) stores users, hashed sessions, API keys, time-series `metric_samples`, `incidents`, `incident_comments`, `alert_rules`, `webhook_deliveries`, `audit_logs`, and `events`. Powers real SQL time-bucketed queries (`15m / 1h / 24h / 7d`) and a timeline **Replay Scrubber** (`Play/Pause`, `1× / 4×`).
- **Real Telemetry Ingestion & Alerting (`server/alerts.mjs`, `worker/probe.mjs`):** API key–protected `POST /api/ingest` (with sliding-window rate limiting) accepts batches from external agents or the included probe worker. Evaluates alert rules with consecutive-breach tracking & cooldown deduplication, dispatching **HMAC-SHA256 signed webhooks** with exponential backoff retries.
- **Auth, RBAC & Audit Trail (`server/auth.mjs`):** `scrypt`-salted passwords, server-side hashed `HttpOnly` sessions, role hierarchy (`viewer < operator < admin`), append-only audit log, and live SSE-synced incident comments + workflow stages.
- **Production Hygiene:** `/healthz`, `/readyz`, Prometheus `/metrics`, multi-stage `Dockerfile`, `docker-compose.yml` (`api` + `probe-worker`), and GitHub Actions CI running unit tests, HTTP integration tests, syntax checks, and Docker build verification.

## Quick Start

### Local (Node.js 22.13+ / 24+)

```bash
npm start   # starts full-stack server at http://127.0.0.1:4173
npm test    # runs 11 unit + HTTP integration tests
```

Optional probe worker (in a second terminal after creating an API key in **Ops Console → API Keys**):

```bash
ORBITOPS_API_URL=http://127.0.0.1:4173 ORBITOPS_API_KEY=ops_YOUR_KEY npm run probe
```

### Docker Compose

```bash
docker compose up --build
```

Starts `orbitops-api` (with persistent SQLite volume) and `orbitops-probe` (reporting into `POST /api/ingest`).

## Demo Accounts (1-Click in Sign In Modal)

| Role | Email | Password | Permissions |
| :--- | :--- | :--- | :--- |
| **Admin** | `admin@orbitops.dev` | `admin123` | Chaos injection, alert rules, API keys + all Operator actions |
| **Operator** | `operator@orbitops.dev` | `operator123` | Ack/resolve incidents, workflow stages, comments, audit log |
| **Viewer** | `viewer@orbitops.dev` | `viewer123` | Read-only globe, table view, and historical replay |

## Architecture

```text
├── index.html                  # App shell + Three.js importmap
├── styles.css                  # Deep-space glassmorphism UI system
├── Dockerfile / docker-compose.yml
├── .github/workflows/ci.yml    # Automated tests + Docker build smoke test
├── server/
│   ├── index.mjs               # HTTP + SSE server, REST API, /metrics, /readyz
│   ├── db.mjs                  # node:sqlite schema, WAL, time-bucketed & replay queries
│   ├── auth.mjs                # scrypt hashing, sessions, RBAC, HMAC signing
│   ├── alerts.mjs              # Consecutive-breach alert engine + webhook retries
│   └── ratelimit.mjs           # Sliding-window rate limiter
├── worker/
│   └── probe.mjs               # Standalone HTTP/edge telemetry probe agent
├── src/
│   ├── core/                   # Isomorphic geo math, regions, telemetry engine
│   ├── scene/globe.js          # Three.js shaders, arcs, raycasting, adaptive DPR
│   └── ui/app.js               # Auth, Ops Console, Replay scrubber, SSE + fallback
└── tests/
    ├── core.test.mjs           # Unit tests (geo math, arcs, sun, telemetry)
    └── integration.test.mjs    # HTTP integration tests (auth/RBAC, ingest, HMAC, replay)
```

## Key API Routes

| Method | Route | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/healthz`, `/readyz`, `/metrics` | Public | Liveness, SQLite readiness, Prometheus metrics |
| `GET` | `/api/stream` | Public | Real-time SSE (`snapshot`, `event`, `comment`) |
| `GET` | `/api/series/:regionId?window=` | Public | SQLite time-bucketed metrics (`15m/1h/24h/7d`) |
| `GET` | `/api/replay/range`, `/api/replay?ts=` | Public | Historical replay timeline & snapshot |
| `POST` | `/api/auth/login`, `demo-login`, `register`, `logout` | Public | Session auth (`HttpOnly` cookie) |
| `POST` | `/api/ingest` | `X-API-Key` / `admin` | Rate-limited external metric ingestion |
| `POST` | `/api/chaos` | `admin` | Inject live fault & trigger failover arcs |
| `POST` | `/api/incidents/:id/ack`, `resolve`, `status`, `comments` | `operator+` | Collaborative incident workflow |
| `GET/POST/PATCH/DELETE` | `/api/rules`, `/api/webhooks/deliveries` | `operator+` / `admin` | Alert rules & webhook logs |
| `GET/POST/DELETE` | `/api/keys` | `admin` | Create/revoke hashed ingestion API keys |
| `GET` | `/api/audit` | `operator+` | Append-only audit log |

## Resume Bullet Ideas

- **OrbitOps — Full-Stack 3D Global Incident Command Center** *(Three.js, WebGL/GLSL, Node.js, SQLite, SSE, Docker)*
  - Engineered a full-stack observability platform with a rate-limited ingestion API (`X-API-Key`), consecutive-breach alert rules with HMAC-SHA256 signed webhooks (retry backoff), and SSE fan-out onto a custom-shader WebGL Earth with live UTC solar terminator (**60 FPS**, adaptive DPR).
  - Built persistent `node:sqlite` (WAL) time-series storage powering time-bucketed SQL queries (`15m–7d`) and a historical outage **Replay Scrubber**, alongside `scrypt`/session RBAC auth (`viewer/operator/admin`), append-only audit logging, and real-time collaborative incident comments.
  - Packaged with a standalone probe worker, Prometheus `/metrics`, multi-stage `Dockerfile` + `docker-compose.yml`, GitHub Actions CI, and **11/11** passing unit & HTTP integration tests (`node --test`).
