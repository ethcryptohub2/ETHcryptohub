import { pool } from '../db';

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
}

export async function claimNextSquareJob(workerId: string): Promise<ClaimedSquareJob | null> {
  const client = await pool().connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `UPDATE public.square_post_queue
          SET status='UNKNOWN_SUBMISSION_OUTCOME',lease_owner=NULL,lease_until=NULL,
              error_code='LEASE_EXPIRED',
              error_reason='Worker lease expired while processing; submission outcome is unknown.',
              updated_at=NOW()
        WHERE status='PROCESSING' AND lease_until <= NOW()`,
    );
    const result = await client.query<ClaimedSquareJob>(
      `WITH claim AS (
         SELECT q.id
           FROM public.square_post_queue q
          WHERE q.status IN ('PENDING','RETRY_SCHEDULED')
            AND q.next_attempt_at <= NOW()
            AND (q.lease_until IS NULL OR q.lease_until <= NOW())
            AND NOT EXISTS (
              SELECT 1
                FROM public.square_post_queue prior_queue
                JOIN public.square_signal_events prior_event ON prior_event.id=prior_queue.signal_event_id
                JOIN public.square_signal_events next_event ON next_event.id=q.signal_event_id
               WHERE prior_event.signal_id=next_event.signal_id
                 AND prior_event.event_sequence < next_event.event_sequence
                 AND prior_queue.status NOT IN ('PUBLISHED','DRY_RUN','FAILED','STALE','CANCELLED')
            )
          ORDER BY q.created_at ASC
          FOR UPDATE SKIP LOCKED
          LIMIT 1
       )
       UPDATE public.square_post_queue q
          SET status='PROCESSING', lease_owner=$1, lease_until=NOW()+INTERVAL '2 minutes',
              attempt_count=attempt_count+1, updated_at=NOW()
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
              e.event_type, e.payload, q.settings_version, q.template_version, q.attempt_count, q.approved_at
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
