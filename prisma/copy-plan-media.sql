BEGIN;

SELECT
  COUNT(*) FILTER (
    WHERE cardinality(p.images) > 0
      AND NOT EXISTS (
        SELECT 1
        FROM plan_media pm
        WHERE pm.plan_id = p.id AND pm.type = 'PHOTO'
      )
  ) AS plans_missing_photo_media,
  COUNT(*) FILTER (
    WHERE p.video_url IS NOT NULL
      AND p.video_url <> ''
      AND NOT EXISTS (
        SELECT 1
        FROM plan_media pm
        WHERE pm.plan_id = p.id AND pm.type = 'VIDEO'
      )
  ) AS plans_missing_video_media
FROM plans p;

-- Keep legacy media exclusive: mixed legacy plans are reported below for manual review.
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
WHERE image.url IS NOT NULL
  AND image.url <> ''
  AND (p.video_url IS NULL OR p.video_url = '')
  AND NOT EXISTS (
    SELECT 1
    FROM plan_media pm
    WHERE pm.plan_id = p.id AND pm.position = image.position - 1
  )
ON CONFLICT (plan_id, position) DO NOTHING;

-- A stored legacy video_url is already the final playable asset, not an upload job.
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
  0,
  p.video_url,
  'READY'::"MediaProcessingStatus",
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
FROM plans p
WHERE p.video_url IS NOT NULL
  AND p.video_url <> ''
  AND NOT EXISTS (
    SELECT 1
    FROM plan_media pm
    WHERE pm.plan_id = p.id AND pm.type = 'VIDEO'
  )
ON CONFLICT (plan_id, position) DO NOTHING;

UPDATE plan_media pm
SET
  processing_status = 'READY'::"MediaProcessingStatus"
FROM plans p
WHERE pm.plan_id = p.id
  AND pm.type = 'VIDEO'
  AND pm.url = p.video_url
  AND pm.processing_status = 'PROCESSING'::"MediaProcessingStatus"
  AND pm.public_id IS NULL;

WITH media_counts AS (
  SELECT
    p.id,
    COUNT(pm.id) FILTER (WHERE pm.type = 'PHOTO') AS photo_count,
    COUNT(pm.id) FILTER (WHERE pm.type = 'VIDEO') AS video_count,
    COUNT(pm.id) FILTER (
      WHERE pm.type = 'PHOTO'
        AND pm.processing_status = 'READY'::"MediaProcessingStatus"
    ) AS ready_photo_count,
    COUNT(pm.id) FILTER (
      WHERE pm.type = 'VIDEO'
        AND pm.processing_status = 'READY'::"MediaProcessingStatus"
    ) AS ready_video_count,
    MAX(pm.duration_ms) FILTER (WHERE pm.type = 'VIDEO') AS video_duration_ms
  FROM plans p
  LEFT JOIN plan_media pm ON pm.plan_id = p.id
  GROUP BY p.id
),
eligibility AS (
  SELECT
    id,
    CASE
      WHEN video_count = 1 AND ready_video_count = 1 AND photo_count = 0
        THEN 'VIDEO'::"ReelFormat"
      WHEN video_count = 0 AND photo_count >= 2 AND ready_photo_count = photo_count
        THEN 'PHOTOS'::"ReelFormat"
      ELSE 'NONE'::"ReelFormat"
    END AS reel_format,
    CASE
      WHEN video_count = 1 AND ready_video_count = 1 AND photo_count = 0
        THEN video_duration_ms
      WHEN video_count = 0 AND photo_count >= 2 AND ready_photo_count = photo_count
        THEN photo_count * 3000
      ELSE NULL
    END AS reel_duration_ms
  FROM media_counts
)
UPDATE plans p
SET
  reel_format = eligibility.reel_format,
  reel_duration_ms = eligibility.reel_duration_ms,
  reel_ready_at = CASE
    WHEN eligibility.reel_format <> 'NONE'::"ReelFormat"
      THEN COALESCE(p.reel_ready_at, CURRENT_TIMESTAMP)
    ELSE NULL
  END
FROM eligibility
WHERE p.id = eligibility.id;

SELECT
  COUNT(*) FILTER (
    WHERE p.video_url IS NOT NULL
      AND p.video_url <> ''
      AND NOT EXISTS (
        SELECT 1
        FROM plan_media pm
        WHERE pm.plan_id = p.id
          AND pm.type = 'VIDEO'
          AND pm.processing_status = 'READY'::"MediaProcessingStatus"
      )
  ) AS legacy_videos_still_not_ready,
  COUNT(*) FILTER (
    WHERE p.reel_format <> 'NONE'::"ReelFormat"
      AND p.reel_ready_at IS NULL
  ) AS eligible_plans_missing_reel_ready_at
FROM plans p;

SELECT
  p.id AS legacy_mixed_plan_id
FROM plans p
WHERE cardinality(p.images) > 0
  AND p.video_url IS NOT NULL
  AND p.video_url <> ''
ORDER BY p.id;

COMMIT;
