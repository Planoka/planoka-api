# Planoka Performance Diagnosis (F0 Baseline)

Measured on branch `perf/read-models-pagination-media` against local PostgreSQL 16 (`planoka_test`, 150 plans, 30 users) and local Redis 7 (`db 1`), using `Server-Timing` + Prisma `$use` + `AsyncLocalStorage` instrumentation.

## 1. Baseline Measurements (Local 1.2ms DB RTT)

| Endpoint | Cold/Warm | Total (ms) | Auth (ms) | Redis (ms / count) | DB (ms / count) | Ranking (ms) | Payload (bytes) |
|---|---|---:|---:|---:|---:|---:|---:|
| `GET /api/feed/recommended?page=1&limit=20` | Cold cache | 167.8 | 9.3 | 7.8 / 4 | 117.1 / 8 | 0.0* | 33,464 |
| `GET /api/feed/recommended?page=1&limit=20` | Warm cache | 30.9 | 3.9 | 1.8 / 2 | 22.7 / 6 | 0.0* | 33,464 |
| `GET /api/feed/top?page=1&limit=20` | Warm | 36.7 | 2.4 | 2.0 / 2 | 30.3 / 6 | 0.0 | 35,321 |
| `GET /api/reels/feed?page=1&limit=8` | Cold cache | 191.2 | 2.7 | 6.1 / 4 | 147.9 / 10 | 8.5 | 7,556 |
| `GET /api/reels/feed?page=1&limit=8` | Warm cache | 72.1 | 2.5 | 2.0 / 4 | 58.1 / 8 | 2.9 | 7,556 |
| `GET /api/search?q=yaounde` | Uncached | 44.6 | 2.1 | 0.0 / 0 | 110.9 / 5 | 0.0 | 114 |
| `GET /api/plans/:id` | Uncached | 39.1 | 5.3 | 0.0 / 0 | 35.7 / 6 | 0.0 | 1,489 |
| `GET /api/users/:id` | Uncached | 17.9 | 2.5 | 0.0 / 0 | 14.3 / 5 | 0.0 | 356 |

- **NestJS Cold Start (`NestFactory.create` + `listen`)**: `134.0 ms` (warm Node process, local DB).
- **DB `SELECT 1` RTT**: `75.87 ms` (first query / pool init), then `1.23–1.50 ms` locally.
- **`pg_stat_statements`**: Available (`1.10`) in PostgreSQL, not preloaded in `shared_preload_libraries` on local Docker; per-query timing is captured via Prisma `$use` middleware and `Server-Timing`.

## 2. Ranked Root Causes of Production 8–12s Latency

1. **Cross-Region Vercel ↔ Supabase Network RTT (Highest Impact — ~1.5s–4s+ per request)**
   - Supabase `DATABASE_URL` / `DIRECT_URL` host is `aws-0-eu-north-1.pooler.supabase.com` (Stockholm, `eu-north-1`).
   - `vercel.json` has **no `regions` configuration**, so Vercel serverless functions default to `iad1` (US East).
   - Each sequential DB round-trip crosses the Atlantic (~95–120ms RTT). With 8–10 sequential Prisma queries per request, network latency alone adds **~1.0–1.5s** on warm requests and **2–4s+** when combined with TLS/connection setup.
   - Same applies to Upstash Redis (`unique-terrapin-205605.upstash.io`) with 2–4 sequential calls.

2. **Excessive Sequential Queries & Multi-Table Joins on Hot Paths (~1–3s)**
   - `feed/recommended` runs **8 DB queries** cold / **6 DB queries** warm:
     - `user.findFirst` (including `interests`, `following`, `preferences`, `affinities`)
     - `feedConfiguration.findUnique`
     - `plan.findMany` (600 recent + 30 featured) with `categories` & `_count` subqueries
     - `plan.findMany` again for hydration with `media`, `categories`, `user`, `_count(favorites, comments, boosts)`
     - `userEvent.groupBy` (`VIEW` count per plan — full index/table scan on `user_events`)
     - `findUserByIdOrClerkId` **a second time** inside `attachViewerState`!
     - `boost.findMany` + `favorite.findMany`
   - `reels/feed` runs **10 DB queries** cold / **8 DB queries** warm, including `reelLaunch` initialization writes on the read path.
   - `search` runs **5 DB queries** using `ILIKE '%q%'` across `titre`, `description`, `ville`, `user.nom`, `categories` + `distinct: ['ville']` on `plans` (sequential scans at scale).

3. **Unpooled / Non-Serverless-Tuned Prisma & Vercel Cold Starts (~1–3s)**
   - `PrismaService` creates a new client without explicit `connection_limit=1` enforcement or `pgbouncer=true` guardrails, and `main.ts` only runs `app.listen()` (no dedicated serverless handler export).
   - `AppModule` eagerly loads all 16 feature modules + `RateLimitMiddleware` (even on `GET`s) + `ClerkGuard` network/JWKS overhead.

4. **In-JS Ranking & Over-Fetching / Offset Pagination (~0.5–1.5s + Client TTI)**
   - Feed fetches up to 600 candidates + `_count` aggregates, scores in JS, and returns 20 full-weight plan objects (~33–35 KB) with nested `media`, `categories`, and `description`s.
   - Frontend loads large initial pages (`limit=20` or `limit=100`) without virtualization or cursor pagination.

5. **Video Upload & Publish Pipeline Bottleneck (10–30s+ on Publish)**
   - `MediaController` (`POST /upload`) proxies up to 100MB buffers through the serverless API (`upload_stream` with `resource_type: 'auto'`), hitting serverless body limits/timeouts and slow double-hop upload.
   - `MediaService.uploadMedia` generates on-demand `m3u8` HLS URLs without pre-transcoded `eager_async` 480p MP4 + poster.
   - `PlansService.create` calls `mediaService.verifyUploadedResource` sequentially per media item via Cloudinary Admin API (`cloudinary.api.resource`), adding external HTTP round-trips to the publish request.

## 3. Phase Plan Relevance
All phases F1–F9 directly address these measured bottlenecks and will be executed in order.
