import * as db from '../db';
const pool = db.authPool ?? db.pool;

export interface ClaimedSquareJob {
  id: string;
  event_id: string;
  signal_id: string;
  event_type: string;
  payload: Record<string, unknown>;
  settings_version: number;
  template_version: number;
  attempt_count: number;
  approved_at: string | null;
  content: string | null;
  custom_content_edited: boolean;
  scheduled_for: string | null;
}

export async function claimNextSquareJob(workerId: string): Promise<ClaimedSquareJob | null> {
  const client = await pool().connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `UPDATE public.square_post_queue
          SET status=CASE WHEN submission_started_at IS NULL THEN 'RETRY_SCHEDULED'
                          ELSE 'UNKNOWN_SUBMISSION_OUTCOME' END,
              lease_owner=NULL,lease_until=NULL,
              next_attempt_at=CASE WHEN submission_started_at IS NULL THEN NOW() ELSE next_attempt_at END,
              error_code=CASE WHEN submission_started_at IS NULL THEN 'LEASE_EXPIRED_PRE_SUBMISSION'
                              ELSE 'LEASE_EXPIRED_DURING_SUBMISSION' END,
              error_reason=CASE WHEN submission_started_at IS NULL
                                THEN 'Worker lease expired before external submission; the job is safe to retry.'
                                ELSE 'Worker lease expired after submission started; reconcile before retrying.' END,
              updated_at=NOW()
        WHERE status='PROCESSING' AND lease_until <= NOW()`,
    );
    const result = await client.query<ClaimedSquareJob>(
      `WITH claim AS (
         SELECT q.id
           FROM public.square_post_queue q
           JOIN public.square_signal_events event ON event.id = q.signal_event_id
          WHERE q.status IN ('PENDING','SCHEDULED','RETRY_SCHEDULED')
            AND q.next_attempt_at <= NOW()
            AND (q.lease_until IS NULL OR q.lease_until <= NOW())
            AND public.signal_quality_allows(event.signal_id)
            AND NOT EXISTS (
              SELECT 1
                FROM public.square_post_queue prior_queue
                JOIN public.square_signal_events prior_event ON prior_event.id=prior_queue.signal_event_id
                JOIN public.square_signal_events next_event ON next_event.id=q.signal_event_id
               WHERE prior_event.signal_id=next_event.signal_id
                 AND prior_event.event_sequence < next_event.event_sequence
                 AND prior_queue.status NOT IN ('PUBLISHED','DRY_RUN','FAILED','STALE','CANCELLED')
            )
          ORDER BY CASE WHEN q.scheduled_for IS NULL THEN 0
                        WHEN q.status = 'SCHEDULED' THEN 1
                        ELSE 2 END,
                   q.next_attempt_at ASC,
                   q.created_at ASC
          FOR UPDATE SKIP LOCKED
          LIMIT 1
       )
       UPDATE public.square_post_queue q
          SET status='PROCESSING', lease_owner=$1, lease_until=NOW()+INTERVAL '2 minutes',
              attempt_count=attempt_count+1,submission_started_at=NULL,updated_at=NOW()
         FROM claim
        WHERE q.id=claim.id
        RETURNING q.id::TEXT, q.settings_version, q.template_version, q.attempt_count, q.approved_at`,
      [workerId],
    );
    if (!result.rowCount) {
      await client.query('COMMIT');
      return null;
    }
    const queueId = result.rows[0]!.id;
    const job = await client.query<ClaimedSquareJob>(
      `SELECT q.id::TEXT AS id, e.id::TEXT AS event_id, e.signal_id::TEXT AS signal_id,
              e.event_type, e.payload, q.settings_version, q.template_version,
              q.attempt_count, q.approved_at, q.content,
              COALESCE(q.custom_content_edited, FALSE) AS custom_content_edited,
              q.scheduled_for
         FROM public.square_post_queue q
         JOIN public.square_signal_events e ON e.id=q.signal_event_id
        WHERE q.id=$1`,
      [queueId],
    );
    await client.query('COMMIT');
    return job.rows[0] ?? null;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function claimSpecificSquareJobForManualPublish(
  queueId: string,
  workerId: string,
): Promise<ClaimedSquareJob | null> {
  const client = await pool().connect();
  try {
    await client.query('BEGIN');
    const claimed = await client.query<{ id: string }>(
      `UPDATE public.square_post_queue
          SET status='PROCESSING',
              lease_owner=$2,
              lease_until=NOW()+INTERVAL '2 minutes',
              approved_at=COALESCE(approved_at, NOW()),
              attempt_count=attempt_count+1,
              submission_started_at=NULL,
              error_code=NULL,
              error_reason=NULL,
              updated_at=NOW()
        WHERE id=$1
          AND EXISTS (
            SELECT 1
              FROM public.square_signal_events event
             WHERE event.id = square_post_queue.signal_event_id
               AND public.signal_quality_allows(event.signal_id)
          )
          AND status NOT IN ('PUBLISHED','PROCESSING','UNKNOWN_SUBMISSION_OUTCOME')
        RETURNING id::TEXT AS id`,
      [queueId, workerId],
    );
    if (!claimed.rowCount) {
      await client.query('COMMIT');
      return null;
    }
    const job = await client.query<ClaimedSquareJob>(
      `SELECT q.id::TEXT AS id, e.id::TEXT AS event_id, e.signal_id::TEXT AS signal_id,
              e.event_type, e.payload, q.settings_version, q.template_version,
              q.attempt_count, q.approved_at, q.content,
              COALESCE(q.custom_content_edited, FALSE) AS custom_content_edited,
              q.scheduled_for
         FROM public.square_post_queue q
         JOIN public.square_signal_events e ON e.id=q.signal_event_id
        WHERE q.id=$1`,
      [queueId],
    );
    await client.query('COMMIT');
    return job.rows[0] ?? null;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
