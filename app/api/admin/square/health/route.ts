import { NextResponse } from 'next/server';
import { AuthError, requireAdmin } from '../../../../../lib/auth';
import * as db from '../../../../../lib/db';
const query = db.authQuery ?? db.query;

async function runBoundedQueries<T extends readonly (() => Promise<unknown>)[]>(
  tasks: T,
  concurrency: number,
): Promise<{ [K in keyof T]: Awaited<ReturnType<T[K]>> }> {
  const results = new Array<unknown>(tasks.length);
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, tasks.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < tasks.length) {
        const index = nextIndex++;
        results[index] = await tasks[index]();
      }
    }),
  );
  return results as { [K in keyof T]: Awaited<ReturnType<T[K]>> };
}

export async function GET() {
  try {
    await requireAdmin();
    const [settings, workers, queue, history, quota, latestPublished, nextQueued, latestFailure] = await runBoundedQueries([
      () => query(`SELECT * FROM public.square_settings WHERE id=1`),
      () => query(`SELECT worker_id,status,last_seen_at,last_error FROM public.square_worker_heartbeats ORDER BY last_seen_at DESC LIMIT 10`),
      () => query(`SELECT status,COUNT(*)::INT AS count FROM public.square_post_queue GROUP BY status`),
      () => query(`SELECT COUNT(*) FILTER (WHERE status='PUBLISHED')::INT AS published,
                    COALESCE(AVG(latency_ms) FILTER (WHERE latency_ms IS NOT NULL),0)::INT AS average_latency_ms,
                    MAX(created_at) AS last_successful_post
               FROM public.square_post_history
              WHERE created_at >= CURRENT_DATE`),
      () => query(`SELECT posts_reserved,posts_published,posts_unknown,media_reserved,media_uploaded
               FROM public.square_daily_quota WHERE quota_date=CURRENT_DATE`),
      () => query(`SELECT post_id,public_url,created_at
               FROM public.square_post_history
              WHERE status='PUBLISHED'
              ORDER BY created_at DESC
              LIMIT 1`),
      () => query(`SELECT q.id::TEXT AS id,s.symbol,e.event_type,q.status,q.next_attempt_at,q.scheduled_for
               FROM public.square_post_queue q
               JOIN public.square_signal_events e ON e.id=q.signal_event_id
               JOIN public.market_signals s ON s.id=e.signal_id
              WHERE q.status IN ('SCHEDULED','PENDING','RETRY_SCHEDULED','AWAITING_APPROVAL')
              ORDER BY CASE WHEN q.status='SCHEDULED' THEN 0 ELSE 1 END,
                       COALESCE(q.scheduled_for, q.next_attempt_at) ASC,
                       q.created_at ASC
              LIMIT 1`),
      () => query(`SELECT error_code,error_reason,updated_at
               FROM public.square_post_queue
              WHERE error_reason IS NOT NULL
                AND status IN ('FAILED','RETRY_SCHEDULED','QUOTA_HOLD','UNKNOWN_SUBMISSION_OUTCOME','AWAITING_APPROVAL')
              ORDER BY updated_at DESC
              LIMIT 1`),
    ] as const, 3);
    type QueueCount = { status: string; count: number };
    type HistorySummary = { published: number; average_latency_ms: number; last_successful_post: string | null };
    type QuotaSummary = { posts_reserved: number; posts_published: number; posts_unknown: number; media_uploaded: number };
    type SquareSettingsSummary = { daily_post_limit: number; minimum_interval_seconds?: number };
    type WorkerRow = { worker_id?: string; status: string; last_seen_at: string; last_error: string | null };
    type PublishedRow = { post_id: string | null; public_url: string | null; created_at: string };
    type NextQueuedRow = {
      id: string;
      symbol: string;
      event_type: string;
      status: string;
      next_attempt_at: string;
      scheduled_for: string | null;
    };
    type FailureRow = { error_code: string | null; error_reason: string | null; updated_at: string };

    const statusMap = Object.fromEntries(queue.rows.map((row) => [(row as QueueCount).status, (row as QueueCount).count]));
    const h = history.rows[0] as HistorySummary | undefined;
    const q = quota.rows[0] as QuotaSummary | undefined;
    const setting = settings.rows[0] as SquareSettingsSummary | undefined;
    const latestWorker = workers.rows[0] as WorkerRow | undefined;
    const lastPub = latestPublished.rows[0] as PublishedRow | undefined;
    const nextJob = nextQueued.rows[0] as NextQueuedRow | undefined;
    const lastFail = latestFailure.rows[0] as FailureRow | undefined;

    const minimumIntervalSeconds = Number(setting?.minimum_interval_seconds ?? 1800);
    const lastSeenMs = latestWorker?.last_seen_at ? Date.parse(latestWorker.last_seen_at) : 0;
    const workerOnline = Boolean(
      process.env.DISABLE_SQUARE_WORKER !== 'true' && latestWorker && latestWorker.status === 'ONLINE' && Number.isFinite(lastSeenMs) && Date.now() - lastSeenMs <= 60_000,
    );
    const lastPubMs = lastPub?.created_at ? Date.parse(lastPub.created_at) : 0;
    const intervalUnlockMs = Number.isFinite(lastPubMs) && lastPubMs > 0 && minimumIntervalSeconds > 0
      ? lastPubMs + minimumIntervalSeconds * 1000
      : 0;
    const nextJobTargetMs = nextJob ? Date.parse(nextJob.scheduled_for ?? nextJob.next_attempt_at) : 0;
    const nextPublishMs = nextJob
      ? Math.max(Date.now(), intervalUnlockMs, Number.isFinite(nextJobTargetMs) ? nextJobTargetMs : 0)
      : intervalUnlockMs > Date.now()
        ? intervalUnlockMs
        : 0;

    return NextResponse.json({
      ok: true,
      settings: settings.rows[0] ?? null,
      workers: workers.rows,
      scheduler: {
        workerOnline,
        workerDisabledByPolicy: process.env.DISABLE_SQUARE_WORKER === 'true',
        workerStatus: process.env.DISABLE_SQUARE_WORKER === 'true' ? 'DISABLED_BY_POLICY' : workerOnline ? 'ONLINE' : 'OFFLINE',
        lastHeartbeat: latestWorker?.last_seen_at ?? null,
        lastWorkerError: latestWorker?.last_error ?? null,
        minimumIntervalSeconds,
        lastSuccessfulPost: lastPub?.created_at ?? h?.last_successful_post ?? null,
        lastSuccessfulPostId: lastPub?.post_id ?? null,
        lastSuccessfulPostUrl: lastPub?.public_url ?? null,
        nextPublishAt: nextPublishMs > 0 ? new Date(nextPublishMs).toISOString() : null,
        nextScheduledPost: nextJob ?? null,
        exactFailureReason: latestWorker?.last_error ?? lastFail?.error_reason ?? null,
      },
      counters: {
        postsPublishedToday: h?.published ?? 0,
        pendingPosts: (statusMap.PENDING ?? 0) + (statusMap.RETRY_SCHEDULED ?? 0) + (statusMap.SCHEDULED ?? 0),
        scheduledPosts: statusMap.SCHEDULED ?? 0,
        failedPosts: statusMap.FAILED ?? 0,
        remainingDailyQuota: Math.max(
          0,
          Number(setting?.daily_post_limit ?? 100) -
            (Number(q?.posts_reserved ?? 0) +
              Number(q?.posts_published ?? 0) +
              Number(q?.posts_unknown ?? 0)),
        ),
        mediaUploadsToday: q?.media_uploaded ?? 0,
        averagePublishingLatencyMs: h?.average_latency_ms ?? 0,
        lastSuccessfulPost: lastPub?.created_at ?? h?.last_successful_post ?? null,
        unknownSubmissionOutcomes: statusMap.UNKNOWN_SUBMISSION_OUTCOME ?? 0,
      },
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return NextResponse.json({ error: error instanceof AuthError ? error.message : 'Square health unavailable.' }, {
      status: error instanceof AuthError ? error.status : 503,
    });
  }
}
