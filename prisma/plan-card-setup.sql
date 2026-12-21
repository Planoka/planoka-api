-- PlanCard extensions, GIN/partial indexes, and RLS
CREATE EXTENSION IF NOT EXISTS unaccent;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX IF NOT EXISTS plan_cards_category_ids_gin_idx
  ON plan_cards USING GIN (category_ids);

CREATE INDEX IF NOT EXISTS plan_cards_reels_partial_idx
  ON plan_cards (reel_format, reel_ready_at DESC, plan_id DESC)
  WHERE reel_format <> 'NONE';

CREATE INDEX IF NOT EXISTS plan_cards_search_vector_gin_idx
  ON plan_cards USING GIN (search_vector);

CREATE INDEX IF NOT EXISTS plan_cards_title_trgm_gin_idx
  ON plan_cards USING GIN (title gin_trgm_ops);

ALTER TABLE plan_cards ENABLE ROW LEVEL SECURITY;

CREATE INDEX IF NOT EXISTS users_nom_trgm_gin_idx
  ON users USING GIN (nom gin_trgm_ops);

ALTER TABLE user_feed_items ENABLE ROW LEVEL SECURITY;
