import * as db from '../db';
const pool = db.authPool ?? db.pool;

export interface CleanupUnpublishedDraftsOptions {
  maxAgeHours?: number;
  batchSize?: number;
  dryRun?: boolean;
}

export interface CleanupUnpublishedDraftsResult {
  ok: boolean;
  skipped: boolean;
  dryRun: boolean;
  reason?: string;
  cutoffUtc: string;
  deleted: {
    squareHistory: number;
    squareQueue: number;
    squareMedia: number;
    squareEvents: number;
    squareNotifications: number;
  };
}

/**
 * Safely prunes expired unpublished Square drafts/artifacts older than 24 hours
 * while permanently preserving all published history, ambiguous submission outcomes,
 * active/scheduled queue items, and financial/signal performance records.
 */
export async function cleanupExpiredUnpublishedDrafts(
  options: CleanupUnpublishedDraftsOptions = {},
): Promise<CleanupUnpublishedDraftsResult> {
  const maxAgeHours = Math.max(24, Math.floor(options.maxAgeHours ?? 24));
  const batchSize = Math.max(1, Math.min(5000, Math.floor(options.batchSize ?? 500)));
  const dryRun = Boolean(options.dryRun);
  const cutoffIso = new Date(Date.now() - maxAgeHours * 3_600_000).toISOString();

  const client = await pool().connect();
  try {
    await client.query('BEGIN');
    const lockRes = await client.query<{ locked: boolean }>(
      `SELECT pg_try_advisory_xact_lock(918274, 24) AS locked`,
    );
    if (!lockRes.rows[0]?.locked) {
      await client.query('ROLLBACK');
      return {
        ok: true,
        skipped: true,
        dryRun,
        reason: 'concurrent_cleanup_in_progress',
        cutoffUtc: cutoffIso,
        deleted: {
          squareHistory: 0,
          squareQueue: 0,
          squareMedia: 0,
          squareEvents: 0,
          squareNotifications: 0,
        },
      };
    }

    if (dryRun) {
      const [histRes, queueRes, mediaRes, eventsRes, notifRes] = await Promise.all([
        client.query<{ count: number }>(
          `SELECT COUNT(*)::INT AS count
             FROM public.square_post_history
            WHERE status NOT IN ('PUBLISHED','UNKNOWN_SUBMISSION_OUTCOME')
              AND created_at < $1::TIMESTAMPTZ`,
          [cutoffIso],
        ),
        client.query<{ count: number }>(
          `SELECT COUNT(*)::INT AS count
             FROM public.square_post_queue q
            WHERE q.created_at < $1::TIMESTAMPTZ
              AND q.status NOT IN ('PUBLISHED','SCHEDULED','PROCESSING','UNKNOWN_SUBMISSION_OUTCOME')
              AND NOT EXISTS (
                SELECT 1
                  FROM public.square_post_history h
                 WHERE h.queue_id = q.id
                   AND h.status IN ('PUBLISHED','UNKNOWN_SUBMISSION_OUTCOME')
              )`,
          [cutoffIso],
        ),
        client.query<{ count: number }>(
          `SELECT COUNT(*)::INT AS count
             FROM public.square_media_assets m
            WHERE m.created_at < $1::TIMESTAMPTZ
              AND NOT EXISTS (
                SELECT 1
                  FROM public.square_post_queue q
                 WHERE q.chart_asset_id = m.id
                   AND (
                     q.status IN ('PUBLISHED','SCHEDULED','PROCESSING','UNKNOWN_SUBMISSION_OUTCOME')
                     OR q.created_at >= $1::TIMESTAMPTZ
                   )
              )
              AND NOT EXISTS (
                SELECT 1
                  FROM public.square_post_history h
                 WHERE h.signal_event_id = m.signal_event_id
                   AND h.status IN ('PUBLISHED','UNKNOWN_SUBMISSION_OUTCOME')
              )`,
          [cutoffIso],
        ),
        client.query<{ count: number }>(
          `SELECT COUNT(*)::INT AS count
             FROM public.square_signal_events e
            WHERE e.event_timestamp < $1::TIMESTAMPTZ
              AND NOT EXISTS (
                SELECT 1 FROM public.square_post_queue q
                 WHERE q.signal_event_id = e.id
                   AND (
                     q.created_at >= $1::TIMESTAMPTZ
                     OR q.status IN ('PUBLISHED','SCHEDULED','PROCESSING','UNKNOWN_SUBMISSION_OUTCOME')
                   )
              )
              AND NOT EXISTS (
                SELECT 1 FROM public.square_post_history h
                 WHERE h.signal_event_id = e.id
                   AND (
                     h.created_at >= $1::TIMESTAMPTZ
                     OR h.status IN ('PUBLISHED','UNKNOWN_SUBMISSION_OUTCOME')
                   )
              )
              AND NOT EXISTS (
                SELECT 1 FROM public.square_media_assets m
                 WHERE m.signal_event_id = e.id
                   AND m.created_at >= $1::TIMESTAMPTZ
              )`,
          [cutoffIso],
        ),
        client.query<{ count: number }>(
          `SELECT COUNT(*)::INT AS count
             FROM public.square_notification_events
            WHERE created_at < $1::TIMESTAMPTZ`,
          [cutoffIso],
        ),
      ]);

      await client.query('COMMIT');
      return {
        ok: true,
        skipped: false,
        dryRun: true,
        cutoffUtc: cutoffIso,
        deleted: {
          squareHistory: histRes.rows[0]?.count ?? 0,
          squareQueue: queueRes.rows[0]?.count ?? 0,
          squareMedia: mediaRes.rows[0]?.count ?? 0,
          squareEvents: eventsRes.rows[0]?.count ?? 0,
          squareNotifications: notifRes.rows[0]?.count ?? 0,
        },
      };
    }

    const deleteInBatches = async (sql: string): Promise<number> => {
      let total = 0;
      for (let iter = 0; iter < 50; iter++) {
        const res = await client.query(sql, [cutoffIso, batchSize]);
        const count = res.rowCount ?? 0;
        total += count;
        if (count < batchSize) break;
      }
      return total;
    };

    const squareHistory = await deleteInBatches(
      `WITH victims AS (
         SELECT id
           FROM public.square_post_history
          WHERE status NOT IN ('PUBLISHED','UNKNOWN_SUBMISSION_OUTCOME')
            AND created_at < $1::TIMESTAMPTZ
          ORDER BY created_at ASC, id ASC
          LIMIT $2
          FOR UPDATE SKIP LOCKED
       )
       DELETE FROM public.square_post_history h
       USING victims v
       WHERE h.id = v.id`,
    );

    const squareQueue = await deleteInBatches(
      `WITH victims AS (
         SELECT q.id
           FROM public.square_post_queue q
          WHERE q.created_at < $1::TIMESTAMPTZ
            AND q.status NOT IN ('PUBLISHED','SCHEDULED','PROCESSING','UNKNOWN_SUBMISSION_OUTCOME')
            AND NOT EXISTS (
              SELECT 1
                FROM public.square_post_history h
               WHERE h.queue_id = q.id
                 AND h.status IN ('PUBLISHED','UNKNOWN_SUBMISSION_OUTCOME')
            )
          ORDER BY q.created_at ASC, q.id ASC
          LIMIT $2
          FOR UPDATE OF q SKIP LOCKED
       )
       DELETE FROM public.square_post_queue q
       USING victims v
       WHERE q.id = v.id`,
    );

    const squareMedia = await deleteInBatches(
      `WITH victims AS (
         SELECT m.id
           FROM public.square_media_assets m
          WHERE m.created_at < $1::TIMESTAMPTZ
            AND NOT EXISTS (
              SELECT 1
                FROM public.square_post_queue q
               WHERE q.chart_asset_id = m.id
                 AND (
                   q.status IN ('PUBLISHED','SCHEDULED','PROCESSING','UNKNOWN_SUBMISSION_OUTCOME')
                   OR q.created_at >= $1::TIMESTAMPTZ
                 )
            )
            AND NOT EXISTS (
              SELECT 1
                FROM public.square_post_history h
               WHERE h.signal_event_id = m.signal_event_id
                 AND h.status IN ('PUBLISHED','UNKNOWN_SUBMISSION_OUTCOME')
            )
          ORDER BY m.created_at ASC, m.id ASC
          LIMIT $2
          FOR UPDATE OF m SKIP LOCKED
       )
       DELETE FROM public.square_media_assets m
       USING victims v
       WHERE m.id = v.id`,
    );

    const squareEvents = await deleteInBatches(
      `WITH victims AS (
         SELECT e.id
           FROM public.square_signal_events e
          WHERE e.event_timestamp < $1::TIMESTAMPTZ
            AND NOT EXISTS (SELECT 1 FROM public.square_post_queue q WHERE q.signal_event_id = e.id)
            AND NOT EXISTS (SELECT 1 FROM public.square_post_history h WHERE h.signal_event_id = e.id)
            AND NOT EXISTS (SELECT 1 FROM public.square_media_assets m WHERE m.signal_event_id = e.id)
          ORDER BY e.event_timestamp ASC, e.id ASC
          LIMIT $2
          FOR UPDATE OF e SKIP LOCKED
       )
       DELETE FROM public.square_signal_events e
       USING victims v
       WHERE e.id = v.id`,
    );

    const squareNotifications = await deleteInBatches(
      `WITH victims AS (
         SELECT id
           FROM public.square_notification_events
          WHERE created_at < $1::TIMESTAMPTZ
          ORDER BY created_at ASC, id ASC
          LIMIT $2
          FOR UPDATE SKIP LOCKED
       )
       DELETE FROM public.square_notification_events n
       USING victims v
       WHERE n.id = v.id`,
    );

    await client.query('COMMIT');
    return {
      ok: true,
      skipped: false,
      dryRun: false,
      cutoffUtc: cutoffIso,
      deleted: {
        squareHistory,
        squareQueue,
        squareMedia,
        squareEvents,
        squareNotifications,
      },
    };
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // ignore rollback failure
    }
    throw error;
  } finally {
    client.release();
  }
}
