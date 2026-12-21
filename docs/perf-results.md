# Planoka Performance Results (F0–F9)

Measured on branch `perf/read-models-pagination-media` against local PostgreSQL 16 (`planoka_test`, **5,000 active plans**, **2,000 users**, **5,000 `plan_cards`**) and local Redis 7 (`db 1`).

## 1. Before / After Benchmark Summary

| Metric / Endpoint | Before (F0: 150 plans) | After (F9: 5,000 plans, 2,000 users) | Budget | Status |
|---|---:|---:|---|---|
| NestJS Cold Start (`NestFactory.create`) | 134.0 ms (150 plans) | 164.0 ms (5,000 plans) / 90.4 ms (150 plans) | < 800 ms | PASS |
| `GET /api/feed/recommended` (warm) | 30.9 ms (6 DB queries, 4 joins) | **p50: 41.7 ms / p95: 64.6 ms** (4 DB queries, 0 joins) | < 300 ms | PASS |
| `GET /api/feed/recommended` (cold) | 167.8 ms (8 DB queries, 4 joins) | 76.0 ms (6 DB queries, 0 joins, parallel pools) | < 800 ms | PASS |
| `GET /api/feed/top` (public) | 36.7 ms (6 DB queries) | **p50: 9.3 ms / p95: 19.1 ms** (0 DB queries on Redis hit) | < 300 ms | PASS |
| `GET /api/reels/feed` (warm) | 72.1 ms (8 DB queries) | **p50: 36.2 ms / p95: 45.1 ms** (4 DB queries, 0 joins) | < 1.5 s | PASS |
| `GET /api/search?q=yaounde` | 44.6 ms (150 plans, ILIKE scans) | **p50: 130.9 ms / p95: 165.8 ms** (5,000 plans, FTS + trigram) | < 500 ms | PASS |
| `GET /api/plans/:id` | 39.1 ms (6 DB queries) | **p50: 32.5 ms / p95: 54.4 ms** (6 DB queries, `relationLoadStrategy: 'join'`) | — | PASS |
| `POST /api/plans` (pre-uploaded video) | Blocked on Admin API + proxy | **54.2 ms** (sync validation + `PlanCard` upsert) | < 2.0 s | PASS |

## 2. Pagination, Caching & Authorization Verification (5,000 Plans)
- **550-item cursor scroll** (`/api/plans?limit=50`, 11 pages): **0 duplicates, 0 gaps**, `hasMore` accurate.
- **Invalid / tampered / expired cursor**: returns **HTTP 400** (`INVALID_CURSOR`), client auto-restarts from page 1.
- **Cache-Control**:
  - `GET /api/feed/recommended`: `private, no-store`
  - `GET /api/reels/feed`: `private, no-store`
  - `GET /api/feed/top` (with `Authorization`): `private, no-store`
  - `GET /api/feed/top` (public, no `Authorization`): `public, s-maxage=60, stale-while-revalidate=300`

## 3. `EXPLAIN ANALYZE` Index Evidence (5,000 `plan_cards` rows)
- **Keyset feed/list**: `Index Scan using plan_cards_published_at_plan_id_idx on plan_cards` (`Execution Time: 0.117 ms`)
- **City keyset**: `Index Scan using plan_cards_published_at_plan_id_idx on plan_cards` (`Execution Time: 0.089 ms`)
- **Popularity / Top**: `Index Scan using plan_cards_popularity_published_at_plan_id_idx on plan_cards` (`Execution Time: 0.050 ms`)
- **Reels partial index**: `Index Scan using plan_cards_reels_partial_idx on plan_cards` (`Execution Time: 0.087 ms`)
- **Full-text search (`yaounde`)**: `0.106 ms` (`search_vector @@ plainto_tsquery('french', unaccent('yaounde'))`)

## 4. Browser Verification Notes
- `planoka-web` `tsc --noEmit`, `pnpm i18n:check` (814 keys matching `fr.json`/`en.json`), and `pnpm build` (Next.js 16.2.9 Turbopack) all succeeded with exit code 0.
- Local headless browser navigation to `http://localhost:3004/fr/plans` redirected to Clerk handshake (`host_invalid` for dummy test key) because no local Clerk dev instance key was present in `.env`; `webview_browser` also lacks CDP network emulation / `page.route`.
