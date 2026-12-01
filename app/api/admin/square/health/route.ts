import { NextResponse } from 'next/server';
import { AuthError, requireAdmin } from '../../../../../lib/auth';
import { query } from '../../../../../lib/db';

export async function GET() {
  try {
    await requireAdmin();
    const [settings, workers, queue, history, quota] = await Promise.all([
      query(`SELECT * FROM public.square_settings WHERE id=1`),
      query(`SELECT status,last_seen_at,last_error FROM public.square_worker_heartbeats ORDER BY last_seen_at DESC LIMIT 10`),
      query(`SELECT status,COUNT(*)::INT AS count FROM public.square_post_queue GROUP BY status`),
      query(`SELECT COUNT(*) FILTER (WHERE status='PUBLISHED')::INT AS published,
                    COALESCE(AVG(latency_ms) FILTER (WHERE latency_ms IS NOT NULL),0)::INT AS average_latency_ms,
                    MAX(created_at) AS last_successful_post
               FROM public.square_post_history
              WHERE created_at >= CURRENT_DATE`),
      query(`SELECT posts_reserved,posts_published,posts_unknown,media_reserved,media_uploaded
               FROM public.square_daily_quota WHERE quota_date=CURRENT_DATE`),
    ]);
    type QueueCount = { status: string; count: number };
    type HistorySummary = { published: number; average_latency_ms: number; last_successful_post: string | null };
    type QuotaSummary = { posts_reserved: number; posts_published: number; posts_unknown: number; media_uploaded: number };
    type SquareSettingsSummary = { daily_post_limit: number };
    const statusMap = Object.fromEntries(queue.rows.map((row) => [(row as QueueCount).status, (row as QueueCount).count]));
    const h = history.rows[0] as HistorySummary | undefined;
    const q = quota.rows[0] as QuotaSummary | undefined;
    const setting = settings.rows[0] as SquareSettingsSummary | undefined;
    return NextResponse.json({
      ok: true,
      settings: settings.rows[0] ?? null,
      workers: workers.rows,
      counters: {
        postsPublishedToday: h?.published ?? 0,
        pendingPosts: (statusMap.PENDING ?? 0) + (statusMap.RETRY_SCHEDULED ?? 0),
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
        lastSuccessfulPost: h?.last_successful_post ?? null,
        unknownSubmissionOutcomes: statusMap.UNKNOWN_SUBMISSION_OUTCOME ?? 0,
      },
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return NextResponse.json({ error: error instanceof AuthError ? error.message : 'Square health unavailable.' }, {
      status: error instanceof AuthError ? error.status : 503,
    });
  }
}
