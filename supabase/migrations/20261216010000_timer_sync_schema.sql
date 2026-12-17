-- Add timer synchronization columns to synced_study_items
-- Safe, idempotent migration for scanner-to-companion timer sync

ALTER TABLE IF EXISTS public.synced_study_items
  ADD COLUMN IF NOT EXISTS estimated_duration_seconds integer NULL,
  ADD COLUMN IF NOT EXISTS countdown_started_at timestamptz NULL;

CREATE INDEX IF NOT EXISTS idx_synced_study_items_timer_sync
  ON public.synced_study_items (session_id, created_at DESC)
  INCLUDE (estimated_duration_seconds, countdown_started_at);
