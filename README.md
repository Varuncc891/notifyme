# NotifyFlow – Event-Driven Webhook Delivery System

**Live dashboard:** https://notifyme-woad.vercel.app/  
**API:** https://notifyflow-api-kbx4.onrender.com

> Deployed on free tiers. The API sleeps when idle, so the first request after a quiet period can take 30 to 60 seconds.

---

## Overview

NotifyFlow is a failure-tolerant backend system that delivers webhook notifications using asynchronous processing, classified retries, and observability.

Instead of calling webhooks directly from the API, each request is persisted in PostgreSQL, queued in BullMQ/Redis, delivered by a background worker, retried when the failure is transient, and tracked through its whole lifecycle.

Delivery is **at-least-once**. Every webhook carries an `Idempotency-Key` header (the notification ID) so receivers can deduplicate.

---

## Architecture

```text
Client (browser)
   ↓
React Dashboard (Vercel)
   ↓ HTTPS
Express API / Producer (Render)
   ↓
PostgreSQL (Neon)          ← source of truth for business status
   ↓
BullMQ Queue (Redis)       ← queue runtime state
   ↓
Worker / Consumer (+ reconciler)
   ↓
External Webhook
   ↓
Update DB status
```

Key principles:

1. PostgreSQL owns business status. BullMQ owns queue runtime state.
2. At-least-once delivery with idempotency keys, never exactly-once.
3. SSRF protection at delivery time, enforced on every resolved address.
4. The reconciler runs in exactly one place: the worker process.

---

## Tech Stack

| Layer | Technology |
|-------|------------|
| Backend | Node.js 22 (CI), Express 5, TypeScript 5.9 |
| Database | PostgreSQL (Neon in deployment, `postgres:16` in Docker locally), Prisma 6.19 with migrations |
| Queue | BullMQ 5, Redis (ioredis 5) |
| Security | ipaddr.js 2 for IP range checks |
| Logging | pino 10 (structured JSON, pino-pretty in dev) |
| Tests | vitest |
| Frontend | React, Vite, Axios |
| Hosting | Vercel (dashboard), Render (API and Redis), Neon (PostgreSQL) |
| CI | GitHub Actions |
| Local infra | Docker Compose, PM2 config for VM hosting |

---

## Features

### Producer / consumer separation
The API never sends webhooks. The worker never serves HTTP and hosts the reconciler. They run as separate processes locally, in Docker, and under PM2. For free-tier hosting there is also a co-located mode (`start:all`) that runs the API and worker as two child processes in one service and forwards shutdown signals to both.

### Classified retries
Up to 4 attempts with exponential backoff (2s, 4s, 8s) plus up to 20% random jitter. Failures are classified, and only transient ones are retried.

| Failure | Category | Behaviour |
|---------|----------|-----------|
| Network errors (ECONNREFUSED, ECONNRESET, ...) | `NETWORK_ERROR` | Retry |
| Timeout (5 s) | `TIMEOUT` | Retry |
| 5xx | `HTTP_5XX` | Retry |
| 408, 429 | `HTTP_4XX` | Retry |
| DNS lookup failure | `DNS_FAILURE` | Retry |
| Other 4xx | `HTTP_4XX` | FAILED immediately |
| Blocked target address | `SSRF_BLOCKED` | FAILED immediately |
| 3xx (redirects disabled), unexpected status | `UNKNOWN` | FAILED immediately |
| Anything else | `UNKNOWN` | Retry |

A notification is marked `FAILED` when the error is unrecoverable or the attempts are exhausted.

### At-least-once delivery with idempotency keys
The BullMQ `jobId` is the notification ID, so re-enqueueing is safe. Every outbound request carries `Idempotency-Key: <notification id>`.

### Terminal-state guard
At the start of every job the worker loads the row and returns early if it is already `SUCCESS` or `FAILED`, so a job re-run after a stall never delivers twice. BullMQ's job lock is what prevents two workers from running the same job at once.

### Reconciler
Runs in the worker process every 60 seconds (with an in-flight guard) and repairs stale state between PostgreSQL and the queue. It scans up to 100 rows, oldest first:

- `PENDING` for more than 2 minutes, or `PROCESSING` for more than 10 minutes.
- For each row it checks `queue.getJob(id)`: a missing job is re-added, a failed job marks the row `FAILED`, a completed job marks it `SUCCESS`, and waiting/active/delayed jobs are left alone.

The `getJob` check matters because BullMQ ignores `add()` for a retained job id, and without it a permanently failed webhook could be re-delivered after retention expires.

### SSRF protection
- Creation does a syntax check only (HTTPS, hostname present, IP literals in blocked ranges rejected).
- Enforcement happens at delivery: IP literals are validated directly, and hostnames go through a custom `lookup` on the `https.Agent` that checks every resolved address against the block list before connecting. SNI and certificate validation still use the hostname.
- Only addresses classified as `unicast` by ipaddr.js are allowed. IPv4-mapped IPv6 addresses are classified using the embedded IPv4 address. This also rejects reserved, multicast, carrier-grade NAT, 6to4, Teredo, and NAT64 ranges.
- Redirects are disabled and environment proxies are ignored (`maxRedirects: 0`, `proxy: false`).
- `ALLOW_PRIVATE_WEBHOOK_TARGETS=true` skips the check for local development, and is ignored when `NODE_ENV=production`.

### Delivery safety
5 second hard timeout (`timeout` plus `AbortSignal.timeout`), 1 MB response cap, 1 MB request body limit (413 on oversize), and `lastError` stores only a fixed category (never a raw error). Raw errors go to structured logs with a small summary (jobId, notificationId, attempt, category, httpStatus), not the full Axios error, so headers and payloads are never logged.

### Graceful shutdown
API and worker handle both `SIGTERM` and `SIGINT` once. A 10 second safety timer starts first, then the reconciler is stopped, then the worker/server, queue, Prisma and Redis are closed.

### Observability
`/metrics` returns BullMQ gauges, Postgres status totals, and `worker.heartbeatAgeMs` (null when the worker heartbeat is missing). `/health` supports platform health checks and remains independent of the worker heartbeat. Pino logs carry `jobId`, `notificationId` and `attempt`.

### Dashboard
Create form (shows API validation errors), paginated notifications table with status filter, status badges, retry counts, cycle, error category and HTTP status, queue gauges, database totals, worker heartbeat, and failure analysis for FAILED notifications. Public list/detail responses omit payloads and show only the URL scheme and host.

### AI operations and MCP
The `/analyze` endpoint is opt-in (`AI_ENABLED=true`), rate-limited, and accepts only FAILED notification IDs. It sends sanitized host, status, delivery categories, HTTP statuses, durations, and counts to the configured OpenAI-compatible model endpoint. It never sends payloads, URL paths, headers, or credentials. Results are schema-validated and cached in Redis for 24 hours under a cycle/update-specific key; Redis failure skips caching. Langfuse tracing is best effort and disabled when keys are absent.

Delivery attempts are stored separately from notification payloads and include host, category, status, HTTP status, duration, cycle, and attempt number. Optional worker pruning is controlled by `RETENTION_DAYS` (default `0`, disabled); when enabled it removes old attempt history and terminal notifications.

The MCP server runs locally over stdio (`pnpm --filter api mcp`) and is not hosted. It exposes six summary, metrics, attempt-history, retry, and replay tools. The agent reads delivery-attempt history, not raw logs. MCP tools never return payloads or URL paths. The production Render Redis is internal and cannot be reached from a local MCP client; use a local Docker Postgres/Redis setup.

---

## Notification Lifecycle

```text
PENDING
   ↓
PROCESSING
   ├── success ───────────────────────────→ SUCCESS
   ├── transient failure → retry (2s, 4s, 8s + jitter)
   │        └── attempts exhausted ───────→ FAILED
   └── unrecoverable error ───────────────→ FAILED (immediately)
```

`retries` counts attempts completed so far. The status stays `PROCESSING` between retries. BullMQ states (waiting, active, delayed) are runtime gauges, not business statuses.

---

## Database Schema

Prisma model `Notification`:

| Field | Type | Description |
|-------|------|-------------|
| id | String (UUID) | Primary key, also the BullMQ `jobId` |
| type | String | `webhook` (default, extensible) |
| url | String | Target endpoint |
| payload | Json | Request body (max 1 MB) |
| status | Enum | `PENDING` / `PROCESSING` / `SUCCESS` / `FAILED` |
| retries | Int | Attempts completed so far (default 0) |
| lastError | String? | Sanitized error category only |
| httpStatus | Int? | Last HTTP status, when the failure was an HTTP response |
| cycle | Int | Retry/replay cycle (default 1) |
| replayOfId | String? | Self-reference to the source notification for replayed rows |
| createdAt | DateTime | Creation time |
| updatedAt | DateTime | Last state change |

Indexes: `(status, createdAt)` for dashboard queries and the reconciler, and `(createdAt)` for pagination.

`DeliveryAttempt` stores cycle, attempt number, destination host, status, error category, HTTP status, duration, and timestamps. It intentionally stores no payload, headers, or URL path. Its indexes support per-notification cycle history and host-level aggregates.

---

## API Endpoints

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/health` | Returns `{"status":"ok"}`. Does not touch the DB or Redis. |
| POST | `/notifications` | Validate, save as `PENDING`, enqueue, return `201` immediately |
| GET | `/notifications` | Paginated list: `?status=&page=&limit=` (default limit 20, max 100) |
| GET | `/notifications/:id` | Single notification, `404` if not found |
| GET | `/metrics` | Queue gauges and database status totals |
| POST | `/analyze` | Rate-limited failure analysis for a FAILED notification; opt-in through `AI_ENABLED` |

Notification list and detail responses omit `payload` and return only the target URL's scheme and host. Notification creation still returns the created row for compatibility with the existing API.

### Create a notification

```http
POST /notifications
```

```json
{
  "type": "webhook",
  "url": "https://example.com/webhook",
  "payload": {
    "message": "Hello World"
  }
}
```

`url` must be HTTPS and `payload` must be a JSON object (max 1 MB). If the enqueue fails after the row is saved, the API still returns `201` and the reconciler re-enqueues the stuck row.

### List response

```json
{ "data": [], "page": 1, "limit": 20, "total": 0, "totalPages": 0 }
```

### Metrics response

```json
{
  "queue":    { "waiting": 0, "active": 0, "delayed": 0 },
  "database": { "PENDING": 0, "PROCESSING": 0, "SUCCESS": 0, "FAILED": 0 },
  "worker":   { "heartbeatAgeMs": null }
}
```

Errors: `400` for validation failures or malformed JSON, `413` for bodies over 1 MB, `500` for anything unhandled.

---

## Configuration

Copy `apps/api/.env.example` and `apps/web/.env.example` to local env files and fill in the values.

| Variable | Used by | Purpose |
|----------|---------|---------|
| `PORT` | API | Listen port (3000) |
| `DATABASE_URL` | API, worker | Database URL (the pooled URL on Neon) |
| `DATABASE_URL_UNPOOLED` | Prisma CLI | Direct Neon URL, used for migrations |
| `REDIS_URL` | API, worker | Redis connection string |
| `REDIS_HOST` / `REDIS_PORT` / `REDIS_PASSWORD` / `REDIS_TLS` | API, worker | Alternative to `REDIS_URL` |
| `NODE_ENV` | API, worker | Production behaviour |
| `ALLOW_PRIVATE_WEBHOOK_TARGETS` | Worker | Dev-only SSRF toggle |
| `WORKER_CONCURRENCY` | Worker | Parallel delivery limit (default 5) |
| `RETENTION_DAYS` | Worker | Prune old attempts and terminal notifications; 0 disables pruning |
| `CORS_ORIGIN` | API | Allowed dashboard origin |
| `AI_ENABLED` | API | Enables failure analysis only when `true` |
| `LLM_BASE_URL` / `LLM_MODEL` / `LLM_API_KEY` | API | OpenAI-compatible model endpoint, model name, and secret key |
| `LANGFUSE_PUBLIC_KEY` / `LANGFUSE_SECRET_KEY` / `LANGFUSE_BASEURL` | API | Optional Langfuse v3 tracing credentials and endpoint |
| `LOG_LEVEL` | API, worker | pino log level |
| `VITE_API_URL` | Web (build time) | Public API base URL, falls back to `http://localhost:3000` |

Keep credentials in environment variables or a secret manager, never in the repo. For local webhook development, [webhook.site](https://webhook.site) is a convenient receiver (the block list rejects `localhost` targets).

---

## Local Development

```bash
# Start Postgres and Redis
docker compose up -d postgres redis

# Install dependencies and apply migrations
pnpm install --frozen-lockfile
pnpm --filter api exec prisma migrate deploy

# Run each process in its own terminal
pnpm --filter api dev       # API
pnpm --filter api worker    # Worker + reconciler
pnpm --filter web dev       # Dashboard
```

API scripts: `dev`, `worker`, `build`, `start` (API only), `start:worker`, `start:all` (API and worker as two child processes), `typecheck`, `test`.

---

## Deployment

| Component | Host |
|-----------|------|
| Dashboard | Vercel |
| API | Render web service (`notifyflow-api`, free) |
| Redis | Render Key Value (free, `noeviction`, internal only) |
| Database | Neon PostgreSQL |

Vercel and Render both deploy from `main`.

**Vercel.** `vercel.json` at the repository root sets the install command (`pnpm install --frozen-lockfile`), build command (`pnpm --filter web build`) and output directory (`apps/web/dist`). The project's Root Directory must be the repository root with "Include files outside the root directory" enabled. `VITE_API_URL` must point at the Render API URL (no trailing slash) and is inlined at build time, so changing it needs a redeploy.

**Render.** `render.yaml` defines the Key Value instance and the `notifyflow-api` web service (health check path `/health`, Node 22, start command `pnpm --filter api start:all`). The combined supervisor runs API and worker children and exits nonzero if either child dies, allowing Render to restart the service. Render has no free background worker.

**Neon.** Migrations are not run by the Render start command. Apply them manually with the direct (unpooled) connection string:

```bash
pnpm --filter api exec prisma migrate deploy
pnpm --filter api exec prisma migrate status
```

Neon provides a pooled URL (`DATABASE_URL`, host contains `-pooler`) and a direct URL (`DATABASE_URL_UNPOOLED`). If the CLI reports the pooled host, set `DATABASE_URL` to the direct string for the migration command.

**Free-tier behaviour.** The Render web service sleeps after about 15 minutes idle and takes roughly 30 to 60 seconds to wake, and a co-located worker, retries and the reconciler pause with it. Free Render Key Value is small (25 MB) and not persisted, so a restart can lose queued jobs, and the reconciler re-enqueues rows that never finished. Neon's free tier scales to zero, so the first query after idle is slower.

### Optional: VM hosting

The repo keeps `ecosystem.config.js` as an optional PM2 example for self-managed VM hosting. GitHub Actions CI does not deploy, run migrations, or connect to external services. The repository alone does not verify an AWS EC2/RDS/PM2 deployment.

---

## Testing and CI

```bash
pnpm --filter api test
```

The vitest suite runs with no real Redis, database or network. It covers retry classification, delivery configuration, the processor (attempt counting and terminal-state guard), reconciler outcomes, the SSRF block list and lookup callback, and request validation.

GitHub Actions runs on every push and pull request: install, `prisma generate`, API typecheck, web build, and API tests. The CI workflow does not deploy or connect to live services. Vercel and Render deployment behavior is configured separately by those hosting providers.

---

## Verification Status

Verified on 2026-12-16 against the deployed service (`dc97b9f`):

- **Neon migrations:** `20261216000000_ai_operations` applied with Prisma; `prisma migrate status` reports the schema is up to date.
- **Render API and worker:** `/health` returned `{"status":"ok"}`. `/metrics` showed a live worker heartbeat and database totals.
- **Vercel dashboard:** `https://notifyme-woad.vercel.app/` loaded notification rows and live metrics from the API. The dashboard showed only scheme and hostname for webhook URLs and hid payloads.
- **Live webhook cases:** `/status/200` succeeded; `/status/404` failed as `HTTP_4XX`; `/status/429` failed after four attempts as `HTTP_4XX`; `/status/500` failed after four attempts as `HTTP_5XX`; `/delay/10` failed after four attempts as `TIMEOUT`; `/status/302` failed without following the redirect; and an `.invalid` host failed as `DNS_FAILURE`. A private HTTPS IP target was rejected before creating a notification.
- **Attempt storage:** the live 500 case has four `DeliveryAttempt` rows. The production table contains no payload, header, URL, or path columns.
- **Public API redaction:** list and detail responses omit payloads and reduce webhook URLs to scheme and hostname.
- **CI:** GitHub Actions run 15 passed for commit `dc97b9f`. The API unit suite passed 71/71 tests; this verification changed documentation only.

Not verified live:

- **Webhook.site idempotency receipt:** verified 2026-12-16. A dummy notification delivered with HTTP 200; webhook.site recorded an `Idempotency-Key` equal to the notification ID.
- **AI analysis:** `/analyze` returned “AI analysis is disabled.” Render has no `LLM_API_KEY`, so live model, cache-hit, and model-error checks were not possible. Delivery still works with AI disabled.
- **Langfuse:** tracing code is present and no-ops without credentials; Render has no Langfuse keys, so no live trace was observed. The installed `langfuse` package is v3.39.2. The app reads `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, and `LANGFUSE_BASEURL`, then passes `publicKey`, `secretKey`, and `baseUrl` to the v3 constructor; this SDK build does not read those environment variables itself.
- **Local MCP Inspector run:** the MCP server implements six tools, but Inspector verification was blocked because this session cannot access Docker Desktop’s named pipe. The production Redis is internal to Render and is not reachable from the local machine.
- **Vercel account settings:** the public site works, but the signed-in Vercel dashboard account showed a 404 for this project, so its environment-variable names and deployed commit could not be read there.
- **AWS:** the repository contains an optional PM2 example only. There is no evidence of an EC2/RDS/PM2 deployment, and no AWS verification run was performed.

The separate “NotifyFlow v5” document named in the takeover brief was not present. Phase-specific names for phases 0–13 and the original section 15 checklist therefore cannot be independently reconstructed from the pasted brief alone.

## Known Limitations

- The create endpoint has no inbound idempotency key, so client retries can create duplicates.
- Webhook requests have no HMAC signature.
- The API has no authentication. Anyone who can reach it can make the server POST to arbitrary public HTTPS URLs (SSRF protection limits targets to public addresses).
- There is no API authentication. Public notification list/detail responses omit payloads and reduce URLs to scheme and host, but notification creation remains public.
- Notification retry and replay actions are available only through the local MCP server; there is no API authentication layer.
- Migrations are manual.
- Free-tier limits apply (sleeping API, non-persistent Redis), see Deployment.

---

## Project Structure

```text
.
├── apps/
│   ├── api/                 # Express API, worker, reconciler, Prisma
│   └── web/                 # Vite + React dashboard
├── .github/workflows/ci.yml # CI
├── docker-compose.yml       # Local Postgres + Redis
├── ecosystem.config.js      # PM2 config for VM hosting
├── render.yaml              # Render blueprint
└── vercel.json              # Vercel build config
```

---

## Screenshots

### Dashboard

![Dashboard](docs/screenshots/status.png)

### Notification Creation

![Notification Creation](docs/screenshots/create.png)

### Successful Delivery

![Successful Delivery](docs/screenshots/success.png)

### Failed Notification

![Failed Notification](docs/screenshots/failed.png)

### History

![History](docs/screenshots/history.png)

