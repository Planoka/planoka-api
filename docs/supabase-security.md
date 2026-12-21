# Supabase Row Level Security (F8)

## Changes Applied
- Created [enable-rls-all.sql](file:///home/blerio/planoka-api/prisma/enable-rls-all.sql) which executes `ALTER TABLE public.<table> ENABLE ROW LEVEL SECURITY;` for **every table in the `public` schema** (including `users`, `categories`, `plans`, `plan_cards`, `user_feed_items`, `plan_media`, `boosts`, `favorites`, `comments`, `follows`, `user_interests`, `user_events`, `user_category_preferences`, `user_category_affinities`, `feed_configurations`, `reel_metrics`, `reel_launches`, `reports`, `notifications`, `push_subscriptions`, `notification_preferences`, `scheduled_pushes`, and `_CategoryToPlan`).
- **No permissive RLS policies** were added: Supabase `anon` and `authenticated` Data API roles are denied all access by default.
- **Prisma role**: Connects as the database owner / `postgres` role (which has `BYPASSRLS` / table ownership), so all NestJS API queries continue to work normally without policy overhead.
- **Client exposure check**: Verified `planoka-web` contains zero references to `SUPABASE_SERVICE_ROLE_KEY` or `service_role`.

## Manual Production Step
Run `psql "$DIRECT_URL" -f prisma/enable-rls-all.sql` (or paste the `DO $$ ... END $$;` block into the Supabase SQL Editor) on the production Supabase project, or disable the Supabase Data API in Project Settings -> API if unused.
