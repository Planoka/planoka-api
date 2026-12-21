-- Script SQL complet et idempotent pour Supabase SQL Editor
-- Crée/met à jour les extensions, types, tables (PlanCard, UserFeedItem),
-- index sources & lecture, backfill complet de plan_cards et RLS sur tout public.

-- 1. Extensions
CREATE EXTENSION IF NOT EXISTS unaccent;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- 2. Enums
DO $$ BEGIN
  CREATE TYPE "PlanCardMediaKind" AS ENUM ('NONE', 'PHOTOS', 'VIDEO');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "UserFeedPool" AS ENUM ('INTEREST', 'FOLLOWING');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- 3. Index sur les tables sources (plans, boosts, favorites, comments, users)
CREATE INDEX IF NOT EXISTS plans_user_id_created_at_idx ON plans (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS plans_ville_created_at_idx ON plans (ville, created_at DESC);
CREATE INDEX IF NOT EXISTS boosts_plan_id_idx ON boosts (plan_id);
CREATE INDEX IF NOT EXISTS boosts_user_id_plan_id_idx ON boosts (user_id, plan_id);
CREATE INDEX IF NOT EXISTS favorites_plan_id_idx ON favorites (plan_id);
CREATE INDEX IF NOT EXISTS comments_plan_id_created_at_idx ON comments (plan_id, created_at DESC);
CREATE INDEX IF NOT EXISTS users_nom_idx ON users (nom);
CREATE INDEX IF NOT EXISTS users_nom_trgm_gin_idx ON users USING GIN (nom gin_trgm_ops);

-- 4. Table plan_cards + colonnes ajoutées
CREATE TABLE IF NOT EXISTS plan_cards (
  plan_id text PRIMARY KEY,
  author_id text NOT NULL,
  author_name varchar(80) NOT NULL,
  author_username varchar(80),
  author_avatar text,
  title varchar(120) NOT NULL,
  excerpt varchar(140) NOT NULL,
  city varchar(80) NOT NULL,
  latitude double precision,
  longitude double precision,
  category_ids text[] NOT NULL DEFAULT ARRAY[]::text[],
  media_kind "PlanCardMediaKind" NOT NULL DEFAULT 'NONE'::"PlanCardMediaKind",
  cover_url text,
  photo_urls text[] NOT NULL DEFAULT ARRAY[]::text[],
  poster_url text,
  video_url text,
  media_count integer NOT NULL DEFAULT 0,
  reel_format "ReelFormat" NOT NULL DEFAULT 'NONE'::"ReelFormat",
  reel_ready_at timestamp(3),
  is_featured boolean NOT NULL DEFAULT false,
  show_in_reels boolean NOT NULL DEFAULT true,
  boosts_count integer NOT NULL DEFAULT 0,
  favorites_count integer NOT NULL DEFAULT 0,
  comments_count integer NOT NULL DEFAULT 0,
  shares_count integer NOT NULL DEFAULT 0,
  views_count integer NOT NULL DEFAULT 0,
  popularity double precision NOT NULL DEFAULT 0,
  search_vector tsvector,
  published_at timestamp(3) NOT NULL,
  updated_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

ALTER TABLE plan_cards ADD COLUMN IF NOT EXISTS photo_urls text[] NOT NULL DEFAULT ARRAY[]::text[];
ALTER TABLE plan_cards ADD COLUMN IF NOT EXISTS latitude double precision;
ALTER TABLE plan_cards ADD COLUMN IF NOT EXISTS longitude double precision;
ALTER TABLE plan_cards ADD COLUMN IF NOT EXISTS views_count integer NOT NULL DEFAULT 0;

-- 5. Index sur plan_cards
CREATE INDEX IF NOT EXISTS plan_cards_published_at_plan_id_idx
  ON plan_cards (published_at DESC, plan_id DESC);
CREATE INDEX IF NOT EXISTS plan_cards_city_published_at_plan_id_idx
  ON plan_cards (city, published_at DESC, plan_id DESC);
CREATE INDEX IF NOT EXISTS plan_cards_author_id_published_at_plan_id_idx
  ON plan_cards (author_id, published_at DESC, plan_id DESC);
CREATE INDEX IF NOT EXISTS plan_cards_popularity_published_at_plan_id_idx
  ON plan_cards (popularity DESC, published_at DESC, plan_id DESC);
CREATE INDEX IF NOT EXISTS plan_cards_category_ids_gin_idx
  ON plan_cards USING GIN (category_ids);
CREATE INDEX IF NOT EXISTS plan_cards_reels_partial_idx
  ON plan_cards (reel_format, reel_ready_at DESC, plan_id DESC)
  WHERE reel_format <> 'NONE';
CREATE INDEX IF NOT EXISTS plan_cards_search_vector_gin_idx
  ON plan_cards USING GIN (search_vector);
CREATE INDEX IF NOT EXISTS plan_cards_title_trgm_gin_idx
  ON plan_cards USING GIN (title gin_trgm_ops);

-- 6. Table user_feed_items (fan-out derrière FEED_FANOUT)
CREATE TABLE IF NOT EXISTS user_feed_items (
  id text PRIMARY KEY,
  user_id text NOT NULL,
  plan_id text NOT NULL,
  pool "UserFeedPool" NOT NULL,
  score double precision NOT NULL DEFAULT 0,
  created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS user_feed_items_user_id_plan_id_key
  ON user_feed_items (user_id, plan_id);
CREATE INDEX IF NOT EXISTS user_feed_items_user_id_pool_score_plan_id_idx
  ON user_feed_items (user_id, pool, score DESC, plan_id DESC);

-- 7. Backfill SQL complet & idempotent de plan_cards depuis la source de vérité
INSERT INTO plan_cards (
  plan_id, author_id, author_name, author_username, author_avatar,
  title, excerpt, city, latitude, longitude, category_ids,
  media_kind, cover_url, photo_urls, poster_url, video_url, media_count,
  reel_format, reel_ready_at, is_featured, show_in_reels,
  boosts_count, favorites_count, comments_count, shares_count, views_count,
  popularity, search_vector, published_at, updated_at
)
SELECT
  p.id AS plan_id,
  p.user_id AS author_id,
  u.nom AS author_name,
  NULL::varchar(80) AS author_username,
  u.avatar_url AS author_avatar,
  p.titre AS title,
  LEFT(REGEXP_REPLACE(TRIM(p.description), '\s+', ' ', 'g'), 140) AS excerpt,
  p.ville AS city,
  p.latitude,
  p.longitude,
  COALESCE(cat_agg.category_ids, ARRAY[]::text[]) AS category_ids,
  CASE
    WHEN COALESCE(m_agg.has_video, false) THEN 'VIDEO'::"PlanCardMediaKind"
    WHEN COALESCE(m_agg.has_photo, false) THEN 'PHOTOS'::"PlanCardMediaKind"
    ELSE 'NONE'::"PlanCardMediaKind"
  END AS media_kind,
  COALESCE(m_agg.first_photo_url, m_agg.first_video_poster) AS cover_url,
  COALESCE(m_agg.photo_urls, ARRAY[]::text[]) AS photo_urls,
  COALESCE(m_agg.first_video_poster, m_agg.first_photo_url) AS poster_url,
  m_agg.ready_video_url AS video_url,
  COALESCE(m_agg.media_count, 0) AS media_count,
  p.reel_format,
  p.reel_ready_at,
  p.is_featured,
  p.show_in_reels,
  GREATEST(p.boosts_count, COALESCE(b_agg.cnt, 0)) AS boosts_count,
  COALESCE(f_agg.cnt, 0) AS favorites_count,
  GREATEST(p.comments_count, COALESCE(c_agg.cnt, 0)) AS comments_count,
  p.shares_count,
  COALESCE(v_agg.cnt, 0) AS views_count,
  ROUND(
    (
      (
        GREATEST(p.boosts_count, COALESCE(b_agg.cnt, 0)) * 4
        + COALESCE(f_agg.cnt, 0) * 5
        + GREATEST(p.comments_count, COALESCE(c_agg.cnt, 0)) * 2
        + p.shares_count * 3
      )::numeric
      / POWER(GREATEST(EXTRACT(EPOCH FROM (NOW() - p.created_at)) / 3600.0, 1.0) + 2.0, 0.8)::numeric
    ),
    6
  )::double precision AS popularity,
  to_tsvector(
    'french',
    unaccent(
      coalesce(p.titre, '') || ' ' || coalesce(p.ville, '') || ' ' || coalesce(p.description, '') || ' ' || coalesce(u.nom, '') || ' ' || coalesce(cat_agg.cat_names, '')
    )
  ) AS search_vector,
  p.created_at AS published_at,
  NOW() AS updated_at
FROM plans p
JOIN users u ON u.id = p.user_id
LEFT JOIN LATERAL (
  SELECT
    ARRAY_AGG(c.id ORDER BY c.id) AS category_ids,
    STRING_AGG(c.nom_fr || ' ' || c.nom_en, ' ') AS cat_names
  FROM "_CategoryToPlan" cp
  JOIN categories c ON c.id = cp."A"
  WHERE cp."B" = p.id
) cat_agg ON true
LEFT JOIN LATERAL (
  SELECT
    COUNT(*)::int AS media_count,
    BOOL_OR(pm.type = 'VIDEO') AS has_video,
    BOOL_OR(pm.type = 'PHOTO') AS has_photo,
    (ARRAY_AGG(pm.url ORDER BY pm.position) FILTER (WHERE pm.type = 'PHOTO'))[1] AS first_photo_url,
    ARRAY_AGG(pm.url ORDER BY pm.position) FILTER (WHERE pm.type = 'PHOTO' AND pm.processing_status = 'READY') AS photo_urls,
    (ARRAY_AGG(pm.poster_url ORDER BY pm.position) FILTER (WHERE pm.type = 'VIDEO'))[1] AS first_video_poster,
    (ARRAY_AGG(COALESCE(pm.stream_url, pm.url) ORDER BY pm.position) FILTER (WHERE pm.type = 'VIDEO' AND pm.processing_status <> 'FAILED'))[1] AS ready_video_url
  FROM plan_media pm
  WHERE pm.plan_id = p.id
) m_agg ON true
LEFT JOIN LATERAL (SELECT COUNT(*)::int AS cnt FROM boosts b WHERE b.plan_id = p.id) b_agg ON true
LEFT JOIN LATERAL (SELECT COUNT(*)::int AS cnt FROM favorites f WHERE f.plan_id = p.id) f_agg ON true
LEFT JOIN LATERAL (SELECT COUNT(*)::int AS cnt FROM comments c WHERE c.plan_id = p.id) c_agg ON true
LEFT JOIN LATERAL (SELECT COUNT(*)::int AS cnt FROM user_events ue WHERE ue.plan_id = p.id AND ue.event_type = 'VIEW') v_agg ON true
WHERE p.status = 'ACTIVE'
  AND NOT (COALESCE(m_agg.has_video, false) AND m_agg.ready_video_url IS NULL)
ON CONFLICT (plan_id) DO UPDATE SET
  author_id = EXCLUDED.author_id,
  author_name = EXCLUDED.author_name,
  author_avatar = EXCLUDED.author_avatar,
  title = EXCLUDED.title,
  excerpt = EXCLUDED.excerpt,
  city = EXCLUDED.city,
  latitude = EXCLUDED.latitude,
  longitude = EXCLUDED.longitude,
  category_ids = EXCLUDED.category_ids,
  media_kind = EXCLUDED.media_kind,
  cover_url = EXCLUDED.cover_url,
  photo_urls = EXCLUDED.photo_urls,
  poster_url = EXCLUDED.poster_url,
  video_url = EXCLUDED.video_url,
  media_count = EXCLUDED.media_count,
  reel_format = EXCLUDED.reel_format,
  reel_ready_at = EXCLUDED.reel_ready_at,
  is_featured = EXCLUDED.is_featured,
  show_in_reels = EXCLUDED.show_in_reels,
  boosts_count = EXCLUDED.boosts_count,
  favorites_count = EXCLUDED.favorites_count,
  comments_count = EXCLUDED.comments_count,
  shares_count = EXCLUDED.shares_count,
  views_count = EXCLUDED.views_count,
  popularity = EXCLUDED.popularity,
  search_vector = EXCLUDED.search_vector,
  published_at = EXCLUDED.published_at,
  updated_at = NOW();

-- Supprimer les éventuelles lignes plan_cards dont le plan n'est plus ACTIVE
DELETE FROM plan_cards pc
WHERE NOT EXISTS (
  SELECT 1 FROM plans p WHERE p.id = pc.plan_id AND p.status = 'ACTIVE'
);

-- 8. Activer la RLS (default-deny) sur TOUTES les tables du schéma public
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT tablename
    FROM pg_tables
    WHERE schemaname = 'public'
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', r.tablename);
  END LOOP;
END
$$;
