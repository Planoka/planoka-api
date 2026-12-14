BEGIN;

INSERT INTO plan_media (
  id,
  plan_id,
  type,
  position,
  url,
  processing_status,
  created_at,
  updated_at
)
SELECT
  gen_random_uuid()::text,
  p.id,
  'PHOTO'::"PlanMediaType",
  image.position - 1,
  image.url,
  'READY'::"MediaProcessingStatus",
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
FROM plans p
CROSS JOIN LATERAL unnest(p.images) WITH ORDINALITY AS image(url, position)
WHERE image.url IS NOT NULL AND image.url <> '';

INSERT INTO plan_media (
  id,
  plan_id,
  type,
  position,
  url,
  processing_status,
  created_at,
  updated_at
)
SELECT
  gen_random_uuid()::text,
  p.id,
  'VIDEO'::"PlanMediaType",
  COALESCE(cardinality(p.images), 0),
  p.video_url,
  'PROCESSING'::"MediaProcessingStatus",
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
FROM plans p
WHERE p.video_url IS NOT NULL AND p.video_url <> '';

WITH media_counts AS (
  SELECT
    p.id,
    COUNT(pm.id) FILTER (WHERE pm.type = 'PHOTO') AS photo_count,
    COUNT(pm.id) FILTER (WHERE pm.type = 'VIDEO') AS video_count,
    COALESCE(SUM(pm.duration_ms) FILTER (WHERE pm.type = 'PHOTO'), 0) AS photo_duration_ms
  FROM plans p
  LEFT JOIN plan_media pm ON pm.plan_id = p.id
  GROUP BY p.id
)
UPDATE plans p
SET
  reel_format = CASE
    WHEN counts.video_count > 0 AND counts.photo_count > 0 THEN 'NONE'::"ReelFormat"
    WHEN counts.video_count = 1 THEN 'NONE'::"ReelFormat"
    WHEN counts.photo_count >= 2 THEN 'PHOTOS'::"ReelFormat"
    ELSE 'NONE'::"ReelFormat"
  END,
  reel_duration_ms = CASE
    WHEN counts.video_count > 0 THEN NULL
    WHEN counts.photo_count >= 2 THEN counts.photo_count * 3000
    ELSE NULL
  END,
  reel_ready_at = CASE
    WHEN counts.video_count = 0 AND counts.photo_count >= 2 THEN CURRENT_TIMESTAMP
    ELSE NULL
  END
FROM media_counts counts
WHERE p.id = counts.id;

SELECT
  p.id AS mixed_plan_id,
  p.images,
  p.video_url
FROM plans p
WHERE cardinality(p.images) > 0
  AND p.video_url IS NOT NULL
  AND p.video_url <> ''
ORDER BY p.id;

COMMIT;
