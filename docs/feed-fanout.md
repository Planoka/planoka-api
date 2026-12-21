# Per-User Feed Fan-Out (`UserFeedItem`)

## Overview
`UserFeedItem` (`user_feed_items`) precomputes `INTEREST` and `FOLLOWING` feed entries per user so that `GET /api/feed/recommended` avoids scanning `PlanCard` across categories/follows at read time. `DISCOVERY` remains a shared trending list per city cached in Redis (`feed:discovery:v1:<city>`) and is **never** fanned out per user.

- **Feature Flag**: `FEED_FANOUT` (default: `false` / off).
- **Table & Indexes**: `(user_id, pool, score DESC, plan_id DESC)`, `UNIQUE (user_id, plan_id)`, RLS enabled.
- **Cap**: 300 rows per user (trimmed via `ROW_NUMBER()` on write).
- **Async Fan-Out**: Triggered via `waitUntil` (`runInBackground`) in bounded batches of 200 when a plan becomes `ACTIVE`, targeting followers (`FOLLOWING`) and users active in the last 14 days in the same city with matching interests (`INTEREST`), excluding the author.
- **Cleanup**: Removes rows on reject, archive, or delete.
- **Lazy Rebuild**: Empty feeds are lazily populated from `PlanCard` on first read.

## Activation Criteria
Enable `FEED_FANOUT=true` when **any** of the following thresholds is reached:
1. `GET /api/feed/recommended` p95 exceeds **300ms warm** or **800ms cold** due to `PlanCard` candidate pool queries.
2. Daily Active Users (DAU) exceeds **3,000–5,000+**, causing high read-time `categoryIds && ...` GIN scans.
3. Database CPU / read IOPS approaches Supabase plan limits during peak hours.

## Rollback Procedure
1. Set `FEED_FANOUT=false` (or remove the env var) in Vercel Environment Variables and redeploy (takes < 30s).
2. `FeedService.getCandidatePools` immediately reverts to reading the 3 parallel `PlanCard` pools + Redis SWR snapshots with zero downtime.
3. Optionally truncate stale rows: `TRUNCATE TABLE user_feed_items;`.
