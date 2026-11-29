-- ==============================================================
-- Pretty Corner: Reconcile Historical Promotion Usage Counts
-- Migration: 20261129_reconcile_promotion_usage_counts.sql
-- ==============================================================

UPDATE promotions p
SET usage_count = COALESCE((
  SELECT COUNT(*)::INT
  FROM orders o
  WHERE UPPER(TRIM(o.promo_code)) = UPPER(TRIM(p.code))
    AND o.promo_quota_counted = TRUE
), 0),
updated_at = NOW();
