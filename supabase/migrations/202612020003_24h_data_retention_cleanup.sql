BEGIN;

CREATE EXTENSION IF NOT EXISTS pg_cron;

CREATE TABLE IF NOT EXISTS public.news_deleted_tombstones (
  id BIGSERIAL PRIMARY KEY,
  canonical_url TEXT NOT NULL,
  article_key CHAR(64) NOT NULL,
  source_id BIGINT REFERENCES public.news_sources(id) ON DELETE CASCADE,
  external_id VARCHAR(300),
  headline_lower TEXT,
  deleted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '30 days')
);

CREATE UNIQUE INDEX IF NOT EXISTS news_deleted_tombstones_canonical_uidx
  ON public.news_deleted_tombstones(canonical_url);
CREATE UNIQUE INDEX IF NOT EXISTS news_deleted_tombstones_key_uidx
  ON public.news_deleted_tombstones(article_key);
CREATE UNIQUE INDEX IF NOT EXISTS news_deleted_tombstones_source_ext_uidx
  ON public.news_deleted_tombstones(source_id, external_id)
  WHERE source_id IS NOT NULL AND external_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS news_deleted_tombstones_expires_idx
  ON public.news_deleted_tombstones(expires_at ASC);
CREATE INDEX IF NOT EXISTS news_deleted_tombstones_headline_idx
  ON public.news_deleted_tombstones(headline_lower);

ALTER TABLE public.news_deleted_tombstones ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.news_deleted_tombstones FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.news_deleted_tombstones TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.news_deleted_tombstones_id_seq TO service_role;

CREATE TABLE IF NOT EXISTS public.retention_cleanup_runs (
  id BIGSERIAL PRIMARY KEY,
  ran_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  cutoff_utc TIMESTAMPTZ NOT NULL,
  square_history_deleted INTEGER NOT NULL DEFAULT 0,
  square_queue_deleted INTEGER NOT NULL DEFAULT 0,
  square_media_deleted INTEGER NOT NULL DEFAULT 0,
  square_events_deleted INTEGER NOT NULL DEFAULT 0,
  square_notifications_deleted INTEGER NOT NULL DEFAULT 0,
  news_articles_deleted INTEGER NOT NULL DEFAULT 0,
  news_logs_deleted INTEGER NOT NULL DEFAULT 0,
  tombstones_pruned INTEGER NOT NULL DEFAULT 0,
  cleanup_logs_pruned INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS retention_cleanup_runs_ran_at_idx
  ON public.retention_cleanup_runs(ran_at DESC);

ALTER TABLE public.retention_cleanup_runs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.retention_cleanup_runs FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.retention_cleanup_runs TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.retention_cleanup_runs_id_seq TO service_role;

CREATE INDEX IF NOT EXISTS square_post_queue_retention_idx
  ON public.square_post_queue(created_at ASC)
  WHERE status IN ('PENDING','AWAITING_APPROVAL','FAILED','RETRY_SCHEDULED','QUOTA_HOLD','STALE','CANCELLED','DRY_RUN');

CREATE INDEX IF NOT EXISTS square_media_assets_retention_idx
  ON public.square_media_assets(created_at ASC);

CREATE INDEX IF NOT EXISTS square_post_history_retention_idx
  ON public.square_post_history(created_at ASC)
  WHERE status NOT IN ('PUBLISHED','UNKNOWN_SUBMISSION_OUTCOME');

CREATE INDEX IF NOT EXISTS square_signal_events_retention_idx
  ON public.square_signal_events(event_timestamp ASC);

CREATE INDEX IF NOT EXISTS news_articles_retention_idx
  ON public.news_articles((COALESCE(published_at, fetched_at, created_at)) ASC);

CREATE INDEX IF NOT EXISTS news_processing_logs_retention_idx
  ON public.news_processing_logs(created_at ASC);

CREATE OR REPLACE FUNCTION public.run_24h_data_retention_cleanup(
  p_batch_size INTEGER DEFAULT 500,
  p_dry_run BOOLEAN DEFAULT FALSE
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_started_ms DOUBLE PRECISION := extract(epoch FROM clock_timestamp()) * 1000.0;
  v_batch INTEGER := GREATEST(1, LEAST(COALESCE(p_batch_size, 500), 5000));
  v_cutoff TIMESTAMPTZ := timezone('UTC', NOW()) AT TIME ZONE 'UTC' - INTERVAL '24 hours';
  v_log_cutoff TIMESTAMPTZ := timezone('UTC', NOW()) AT TIME ZONE 'UTC' - INTERVAL '7 days';
  v_lock_acquired BOOLEAN;
  v_step INTEGER := 0;
  v_iter INTEGER := 0;
  v_square_history_deleted INTEGER := 0;
  v_square_queue_deleted INTEGER := 0;
  v_square_media_deleted INTEGER := 0;
  v_square_events_deleted INTEGER := 0;
  v_square_notifications_deleted INTEGER := 0;
  v_news_articles_deleted INTEGER := 0;
  v_news_logs_deleted INTEGER := 0;
  v_tombstones_pruned INTEGER := 0;
  v_cleanup_logs_pruned INTEGER := 0;
  v_preserved JSONB;
BEGIN
  v_lock_acquired := pg_try_advisory_xact_lock(918274, 24);
  IF NOT v_lock_acquired THEN
    RETURN jsonb_build_object(
      'ok', TRUE,
      'skipped', TRUE,
      'reason', 'concurrent_cleanup_in_progress',
      'cutoff_utc', v_cutoff
    );
  END IF;

  IF p_dry_run THEN
    SELECT COUNT(*)::INT INTO v_square_history_deleted
      FROM public.square_post_history
     WHERE status NOT IN ('PUBLISHED','UNKNOWN_SUBMISSION_OUTCOME')
       AND created_at < v_cutoff;

    SELECT COUNT(*)::INT INTO v_square_queue_deleted
      FROM public.square_post_queue q
     WHERE q.created_at < v_cutoff
       AND q.status NOT IN ('PUBLISHED','SCHEDULED','PROCESSING','UNKNOWN_SUBMISSION_OUTCOME')
       AND NOT EXISTS (
         SELECT 1 FROM public.square_post_history h
          WHERE h.queue_id = q.id
            AND h.status IN ('PUBLISHED','UNKNOWN_SUBMISSION_OUTCOME')
       );

    SELECT COUNT(*)::INT INTO v_square_media_deleted
      FROM public.square_media_assets m
     WHERE m.created_at < v_cutoff
       AND NOT EXISTS (
         SELECT 1 FROM public.square_post_queue q
          WHERE q.chart_asset_id = m.id
            AND (
              q.status IN ('PUBLISHED','SCHEDULED','PROCESSING','UNKNOWN_SUBMISSION_OUTCOME')
              OR q.created_at >= v_cutoff
            )
       )
       AND NOT EXISTS (
         SELECT 1 FROM public.square_post_history h
          WHERE h.signal_event_id = m.signal_event_id
            AND h.status IN ('PUBLISHED','UNKNOWN_SUBMISSION_OUTCOME')
       );

    SELECT COUNT(*)::INT INTO v_square_events_deleted
      FROM public.square_signal_events e
     WHERE e.event_timestamp < v_cutoff
       AND NOT EXISTS (
         SELECT 1 FROM public.square_post_queue q
          WHERE q.signal_event_id = e.id
            AND (
              q.created_at >= v_cutoff
              OR q.status IN ('PUBLISHED','SCHEDULED','PROCESSING','UNKNOWN_SUBMISSION_OUTCOME')
            )
       )
       AND NOT EXISTS (
         SELECT 1 FROM public.square_post_history h
          WHERE h.signal_event_id = e.id
            AND (
              h.created_at >= v_cutoff
              OR h.status IN ('PUBLISHED','UNKNOWN_SUBMISSION_OUTCOME')
            )
       )
       AND NOT EXISTS (
         SELECT 1 FROM public.square_media_assets m
          WHERE m.signal_event_id = e.id
            AND m.created_at >= v_cutoff
       );

    SELECT COUNT(*)::INT INTO v_square_notifications_deleted
      FROM public.square_notification_events
     WHERE created_at < v_cutoff;

    SELECT COUNT(*)::INT INTO v_news_articles_deleted
      FROM public.news_articles
     WHERE COALESCE(published_at, fetched_at, created_at) < v_cutoff;

    SELECT COUNT(*)::INT INTO v_news_logs_deleted
      FROM public.news_processing_logs
     WHERE created_at < v_log_cutoff;

    SELECT COUNT(*)::INT INTO v_tombstones_pruned
      FROM public.news_deleted_tombstones
     WHERE expires_at < NOW();

    SELECT COUNT(*)::INT INTO v_cleanup_logs_pruned
      FROM public.retention_cleanup_runs
     WHERE ran_at < v_log_cutoff;
  ELSE
    -- 1. Prune non-published transient Square history older than 24h (preserve PUBLISHED & UNKNOWN_SUBMISSION_OUTCOME permanently).
    FOR v_iter IN 1..50 LOOP
      WITH victims AS (
        SELECT id FROM public.square_post_history
         WHERE status NOT IN ('PUBLISHED','UNKNOWN_SUBMISSION_OUTCOME')
           AND created_at < v_cutoff
         ORDER BY created_at ASC, id ASC
         LIMIT v_batch
         FOR UPDATE SKIP LOCKED
      )
      DELETE FROM public.square_post_history h
      USING victims v
      WHERE h.id = v.id;
      GET DIAGNOSTICS v_step = ROW_COUNT;
      v_square_history_deleted := v_square_history_deleted + v_step;
      EXIT WHEN v_step < v_batch;
    END LOOP;

    -- 2. Delete unpublished Square queue rows older than 24h while protecting PUBLISHED, SCHEDULED, PROCESSING, UNKNOWN_SUBMISSION_OUTCOME.
    FOR v_iter IN 1..50 LOOP
      WITH victims AS (
        SELECT q.id FROM public.square_post_queue q
         WHERE q.created_at < v_cutoff
           AND q.status NOT IN ('PUBLISHED','SCHEDULED','PROCESSING','UNKNOWN_SUBMISSION_OUTCOME')
           AND NOT EXISTS (
             SELECT 1 FROM public.square_post_history h
              WHERE h.queue_id = q.id
                AND h.status IN ('PUBLISHED','UNKNOWN_SUBMISSION_OUTCOME')
           )
         ORDER BY q.created_at ASC, q.id ASC
         LIMIT v_batch
         FOR UPDATE OF q SKIP LOCKED
      )
      DELETE FROM public.square_post_queue q
      USING victims v
      WHERE q.id = v.id;
      GET DIAGNOSTICS v_step = ROW_COUNT;
      v_square_queue_deleted := v_square_queue_deleted + v_step;
      EXIT WHEN v_step < v_batch;
    END LOOP;

    -- 3. Delete unused / orphaned Square media assets older than 24h not referenced by protected or active records.
    FOR v_iter IN 1..50 LOOP
      WITH victims AS (
        SELECT m.id FROM public.square_media_assets m
         WHERE m.created_at < v_cutoff
           AND NOT EXISTS (
             SELECT 1 FROM public.square_post_queue q
              WHERE q.chart_asset_id = m.id
                AND (
                  q.status IN ('PUBLISHED','SCHEDULED','PROCESSING','UNKNOWN_SUBMISSION_OUTCOME')
                  OR q.created_at >= v_cutoff
                )
           )
           AND NOT EXISTS (
             SELECT 1 FROM public.square_post_history h
              WHERE h.signal_event_id = m.signal_event_id
                AND h.status IN ('PUBLISHED','UNKNOWN_SUBMISSION_OUTCOME')
           )
         ORDER BY m.created_at ASC, m.id ASC
         LIMIT v_batch
         FOR UPDATE OF m SKIP LOCKED
      )
      DELETE FROM public.square_media_assets m
      USING victims v
      WHERE m.id = v.id;
      GET DIAGNOSTICS v_step = ROW_COUNT;
      v_square_media_deleted := v_square_media_deleted + v_step;
      EXIT WHEN v_step < v_batch;
    END LOOP;

    -- 4. Delete unreferenced Square signal event snapshots older than 24h (never touches market_signals or signal_events).
    FOR v_iter IN 1..50 LOOP
      WITH victims AS (
        SELECT e.id FROM public.square_signal_events e
         WHERE e.event_timestamp < v_cutoff
           AND NOT EXISTS (SELECT 1 FROM public.square_post_queue q WHERE q.signal_event_id = e.id)
           AND NOT EXISTS (SELECT 1 FROM public.square_post_history h WHERE h.signal_event_id = e.id)
           AND NOT EXISTS (SELECT 1 FROM public.square_media_assets m WHERE m.signal_event_id = e.id)
         ORDER BY e.event_timestamp ASC, e.id ASC
         LIMIT v_batch
         FOR UPDATE OF e SKIP LOCKED
      )
      DELETE FROM public.square_signal_events e
      USING victims v
      WHERE e.id = v.id;
      GET DIAGNOSTICS v_step = ROW_COUNT;
      v_square_events_deleted := v_square_events_deleted + v_step;
      EXIT WHEN v_step < v_batch;
    END LOOP;

    -- 5. Delete transient Square notification events older than 24h.
    FOR v_iter IN 1..50 LOOP
      WITH victims AS (
        SELECT id FROM public.square_notification_events
         WHERE created_at < v_cutoff
         ORDER BY created_at ASC, id ASC
         LIMIT v_batch
         FOR UPDATE SKIP LOCKED
      )
      DELETE FROM public.square_notification_events n
      USING victims v
      WHERE n.id = v.id;
      GET DIAGNOSTICS v_step = ROW_COUNT;
      v_square_notifications_deleted := v_square_notifications_deleted + v_step;
      EXIT WHEN v_step < v_batch;
    END LOOP;

    -- 6. Tombstone and hard-delete News articles older than 24h (news_notifications cascades).
    FOR v_iter IN 1..50 LOOP
      WITH victims AS (
        SELECT id, source_id, external_id, article_key, canonical_url, LOWER(headline) AS headline_lower
          FROM public.news_articles
         WHERE COALESCE(published_at, fetched_at, created_at) < v_cutoff
         ORDER BY id ASC
         LIMIT v_batch
         FOR UPDATE SKIP LOCKED
      ),
      tombstoned AS (
        INSERT INTO public.news_deleted_tombstones (
          canonical_url, article_key, source_id, external_id, headline_lower, deleted_at, expires_at
        )
        SELECT canonical_url, article_key, source_id, external_id, headline_lower, NOW(), NOW() + INTERVAL '30 days'
          FROM victims
        ON CONFLICT DO NOTHING
      )
      DELETE FROM public.news_articles a
      USING victims v
      WHERE a.id = v.id;
      GET DIAGNOSTICS v_step = ROW_COUNT;
      v_news_articles_deleted := v_news_articles_deleted + v_step;
      EXIT WHEN v_step < v_batch;
    END LOOP;

    -- 7. Bounded operational log / tombstone retention (7d logs, 30d expired tombstones).
    FOR v_iter IN 1..20 LOOP
      WITH victims AS (
        SELECT id FROM public.news_processing_logs
         WHERE created_at < v_log_cutoff
         ORDER BY created_at ASC, id ASC
         LIMIT v_batch
         FOR UPDATE SKIP LOCKED
      )
      DELETE FROM public.news_processing_logs l
      USING victims v
      WHERE l.id = v.id;
      GET DIAGNOSTICS v_step = ROW_COUNT;
      v_news_logs_deleted := v_news_logs_deleted + v_step;
      EXIT WHEN v_step < v_batch;
    END LOOP;

    FOR v_iter IN 1..20 LOOP
      WITH victims AS (
        SELECT id FROM public.news_deleted_tombstones
         WHERE expires_at < NOW()
         ORDER BY expires_at ASC, id ASC
         LIMIT v_batch
         FOR UPDATE SKIP LOCKED
      )
      DELETE FROM public.news_deleted_tombstones t
      USING victims v
      WHERE t.id = v.id;
      GET DIAGNOSTICS v_step = ROW_COUNT;
      v_tombstones_pruned := v_tombstones_pruned + v_step;
      EXIT WHEN v_step < v_batch;
    END LOOP;

    DELETE FROM public.retention_cleanup_runs
     WHERE ran_at < v_log_cutoff;
    GET DIAGNOSTICS v_cleanup_logs_pruned = ROW_COUNT;

    INSERT INTO public.retention_cleanup_runs (
      cutoff_utc,
      square_history_deleted,
      square_queue_deleted,
      square_media_deleted,
      square_events_deleted,
      square_notifications_deleted,
      news_articles_deleted,
      news_logs_deleted,
      tombstones_pruned,
      cleanup_logs_pruned,
      duration_ms
    ) VALUES (
      v_cutoff,
      v_square_history_deleted,
      v_square_queue_deleted,
      v_square_media_deleted,
      v_square_events_deleted,
      v_square_notifications_deleted,
      v_news_articles_deleted,
      v_news_logs_deleted,
      v_tombstones_pruned,
      v_cleanup_logs_pruned,
      GREATEST(0, ROUND(extract(epoch FROM clock_timestamp()) * 1000.0 - v_started_ms)::INT)
    );
  END IF;

  SELECT jsonb_build_object(
    'square_queue_published', (SELECT COUNT(*)::INT FROM public.square_post_queue WHERE status = 'PUBLISHED'),
    'square_queue_scheduled', (SELECT COUNT(*)::INT FROM public.square_post_queue WHERE status = 'SCHEDULED'),
    'square_queue_processing', (SELECT COUNT(*)::INT FROM public.square_post_queue WHERE status = 'PROCESSING'),
    'square_queue_unknown', (SELECT COUNT(*)::INT FROM public.square_post_queue WHERE status = 'UNKNOWN_SUBMISSION_OUTCOME'),
    'square_queue_within_24h', (SELECT COUNT(*)::INT FROM public.square_post_queue WHERE created_at >= v_cutoff),
    'square_history_published', (SELECT COUNT(*)::INT FROM public.square_post_history WHERE status = 'PUBLISHED'),
    'square_media_remaining', (SELECT COUNT(*)::INT FROM public.square_media_assets),
    'square_quota_rows', (SELECT COUNT(*)::INT FROM public.square_daily_quota),
    'market_signals_count', (SELECT COUNT(*)::INT FROM public.market_signals),
    'news_articles_within_24h', (SELECT COUNT(*)::INT FROM public.news_articles WHERE COALESCE(published_at, fetched_at, created_at) >= v_cutoff)
  ) INTO v_preserved;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'skipped', FALSE,
    'dry_run', p_dry_run,
    'cutoff_utc', v_cutoff,
    'deleted', jsonb_build_object(
      'square_history', v_square_history_deleted,
      'square_queue', v_square_queue_deleted,
      'square_media', v_square_media_deleted,
      'square_events', v_square_events_deleted,
      'square_notifications', v_square_notifications_deleted,
      'news_articles', v_news_articles_deleted,
      'news_logs', v_news_logs_deleted,
      'tombstones_pruned', v_tombstones_pruned,
      'cleanup_logs_pruned', v_cleanup_logs_pruned
    ),
    'preserved', v_preserved,
    'duration_ms', GREATEST(0, ROUND(extract(epoch FROM clock_timestamp()) * 1000.0 - v_started_ms)::INT)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.run_24h_data_retention_cleanup(INTEGER, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.run_24h_data_retention_cleanup(INTEGER, BOOLEAN) TO service_role;

DO $$
DECLARE
  v_existing_job BIGINT;
BEGIN
  SELECT jobid INTO v_existing_job
    FROM cron.job
   WHERE jobname = 'smartexit_24h_data_retention_cleanup'
   LIMIT 1;
  IF v_existing_job IS NOT NULL THEN
    PERFORM cron.unschedule(v_existing_job);
  END IF;
  PERFORM cron.schedule(
    'smartexit_24h_data_retention_cleanup',
    '*/15 * * * *',
    $cron$SELECT public.run_24h_data_retention_cleanup(500, false);$cron$
  );
END;
$$;

COMMIT;
