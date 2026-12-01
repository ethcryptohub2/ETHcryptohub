import { createHash, randomUUID } from 'node:crypto';
import { pool, query } from '../lib/db';
import { claimNextSquareJob } from '../lib/social-automation/queue-repository';
import { getStoredSquareCredential } from '../lib/social-automation/credential-store';
import { renderSquareTemplate } from '../lib/social-automation/templates';
import { nextSquarePublishingWindow } from '../lib/social-automation/schedule';
import { fetchSignalCandles } from '../lib/social-automation/chart-data';
import { generateSignalChart } from '../lib/social-automation/charts/chart-generator';
import { publishSquarePost, uploadSquareImage, SquareApiError } from '../lib/social-automation/square-client';
import { finalizeSquareQuota, reserveSquareQuota } from '../lib/social-automation/quota';
import type {
  SquareEventType,
  SquareSignalPayload,
  SquareTemplateSettings,
} from '../lib/social-automation/types';

const workerId = process.env.SQUARE_WORKER_ID?.trim() || `square-worker-${randomUUID()}`;

type WorkerSettings = {
  emergency_stop: boolean;
  master_auto_trigger: boolean;
  publishing_mode: 'DRY_RUN' | 'MANUAL_APPROVAL' | 'AUTOMATIC_PUBLIC_POSTING';
  standard_enabled: boolean;
  high_risk_enabled: boolean;
  long_enabled: boolean;
  short_enabled: boolean;
  custom_hashtags: string[];
  custom_hashtags_enabled: boolean;
  automatic_cashtags: boolean;
  watermark_text: string;
  chart_attachment_enabled: boolean;
  arrows_enabled: boolean;
  chart_timeframe: string;
  candle_count: number;
  image_width: number;
  image_height: number;
  chart_theme: 'dark' | 'light';
  chart_failure_behavior: 'TEXT_ONLY' | 'HOLD_REVIEW';
  maximum_signal_age_seconds: number;
  minimum_interval_seconds: number;
  event_toggles: Record<string, boolean>;
  publishing_schedule: unknown;
  templates: SquareTemplateSettings;
};

async function updateHeartbeat(status: string, error?: string) {
  await query(
    `INSERT INTO public.square_worker_heartbeats(worker_id,status,last_seen_at,last_error,claimed_jobs)
     VALUES ($1,$2,NOW(),$3,0)
     ON CONFLICT(worker_id) DO UPDATE SET status=$2,last_seen_at=NOW(),last_error=$3`,
    [workerId, status, error ?? null],
  );
}

function retryDelay(attempt: number): number {
  return Math.min(300_000, 2_000 * 2 ** Math.max(0, attempt - 1)) + Math.floor(Math.random() * 750);
}

function strategy(payload: Record<string, unknown>) {
  return payload.strategy === 'STANDARD' || payload.strategy === 'HIGH_RISK' ? payload.strategy : null;
}

function side(payload: Record<string, unknown>) {
  return payload.side === 'LONG' || payload.side === 'SHORT' ? payload.side : null;
}

async function releaseLease(queueId: string, status: string, reason: string, retryAt?: number) {
  await query(
    `UPDATE public.square_post_queue
        SET status=$2,lease_owner=NULL,lease_until=NULL,error_reason=$3,
            next_attempt_at=COALESCE(to_timestamp($4),next_attempt_at),updated_at=NOW()
      WHERE id=$1`,
    [queueId, status, reason, retryAt ?? null],
  );
}

async function saveHistory(
  job: { id: string; event_id: string },
  status: string,
  content: string,
  latency: number,
  imageUrl: string | null,
  postId: string | null = null,
  publicUrl: string | null = null,
  errorReason: string | null = null,
) {
  const client = await pool().connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `UPDATE public.square_post_queue
          SET status=$2,content=$3,latency_ms=$4,lease_owner=NULL,lease_until=NULL,
              error_reason=$5,updated_at=NOW()
        WHERE id=$1`,
      [job.id, status, content, latency, errorReason],
    );
    await client.query(
      `INSERT INTO public.square_post_history(
         queue_id,signal_event_id,post_id,public_url,status,content_snapshot,chart_url,latency_ms,error_reason
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [job.id, job.event_id, postId, publicUrl, status, content, imageUrl, latency, errorReason],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

function elapsedFromEvent(payload: SquareSignalPayload, started: number): number {
  const eventTime = Date.parse(payload.eventTimestamp ?? payload.generatedAt);
  return Number.isFinite(eventTime) ? Math.max(0, Date.now() - eventTime) : Date.now() - started;
}

export async function processOneSquareJob(): Promise<boolean> {
  const job = await claimNextSquareJob(workerId);
  if (!job) return false;
  const started = Date.now();
  let postQuotaReserved = false;
  let mediaQuotaReserved = false;
  let postSubmissionStarted = false;
  let postQuotaDate: string | null = null;
  let mediaQuotaDate: string | null = null;
  let chartFailureReason: string | null = null;
  try {
    const settings = await query<WorkerSettings>(`SELECT * FROM public.square_settings WHERE id=1`);
    const config = settings.rows[0];
    if (!config || config.emergency_stop) {
      await releaseLease(job.id, 'CANCELLED', 'Emergency Stop is active or settings are unavailable.');
      return true;
    }
    if (job.attempt_count > 10) {
      await releaseLease(job.id, 'FAILED', 'Bounded retry limit reached.');
      return true;
    }

    const payload = job.payload as unknown as SquareSignalPayload;
    const eventType = job.event_type as SquareEventType;
    if (config.event_toggles[eventType] === false
      || (strategy(job.payload) === 'STANDARD' && !config.standard_enabled)
      || (strategy(job.payload) === 'HIGH_RISK' && !config.high_risk_enabled)
      || (side(job.payload) === 'LONG' && !config.long_enabled)
      || (side(job.payload) === 'SHORT' && !config.short_enabled)) {
      await releaseLease(job.id, 'CANCELLED', 'The event, strategy, or direction is disabled.');
      return true;
    }
    if (eventType === 'ENTRY_READY') {
      const age = Date.now() - Date.parse(payload.generatedAt);
      const currentSignal = await query<{ status: string; entry_status: string; expires_at: string }>(
        `SELECT status,entry_status,expires_at FROM public.market_signals WHERE id=$1`,
        [job.signal_id],
      );
      const persisted = currentSignal.rows[0];
      if (!Number.isFinite(age) || age < 0 || age > config.maximum_signal_age_seconds * 1000
        || !persisted || persisted.status !== 'ACTIVE' || persisted.entry_status !== 'OPEN'
        || Date.now() >= Date.parse(payload.expiresAt) || Date.now() >= Date.parse(persisted.expires_at)) {
        await releaseLease(job.id, 'STALE', 'Signal is stale, no longer awaiting entry, or expired.');
        return true;
      }
    }

    const isManual = config.publishing_mode === 'MANUAL_APPROVAL';
    const shouldPublish = config.publishing_mode === 'AUTOMATIC_PUBLIC_POSTING'
      && config.master_auto_trigger;
    if (config.publishing_mode === 'AUTOMATIC_PUBLIC_POSTING' && !shouldPublish) {
      await query(
        `UPDATE public.square_post_queue
            SET status='PENDING',lease_owner=NULL,lease_until=NULL,
                next_attempt_at=NOW()+INTERVAL '30 seconds',error_reason='Auto Trigger is disabled.',updated_at=NOW()
          WHERE id=$1`,
        [job.id],
      );
      return true;
    }

    const text = renderSquareTemplate(
      payload,
      eventType,
      config.custom_hashtags_enabled ? config.custom_hashtags ?? [] : [],
      config.automatic_cashtags,
      config.templates ?? {},
    );
    if (isManual && !job.approved_at) {
      await query(
        `UPDATE public.square_post_queue
            SET status='AWAITING_APPROVAL',content=$2,lease_owner=NULL,lease_until=NULL,
                error_reason=NULL,updated_at=NOW()
          WHERE id=$1`,
        [job.id, text],
      );
      return true;
    }
    const mustPublish = shouldPublish || (isManual && Boolean(job.approved_at));
    if (mustPublish) {
      const nextWindow = nextSquarePublishingWindow(config.publishing_schedule);
      if (nextWindow) {
        await releaseLease(
          job.id,
          'PENDING',
          'Outside the configured publishing schedule.',
          nextWindow.getTime() / 1000,
        );
        return true;
      }
    }

    let chart: Buffer | null = null;
    if (config.chart_attachment_enabled) {
      try {
        const eventAt = Date.parse(payload.eventTimestamp ?? payload.generatedAt);
        const candles = await fetchSignalCandles(payload.symbol, config.chart_timeframe, config.candle_count, eventAt);
        if (candles.length < 2) throw new Error('Insufficient candle history for this event timestamp.');
        chart = await generateSignalChart(payload, candles, {
          width: config.image_width,
          height: config.image_height,
          theme: config.chart_theme,
          arrows: config.arrows_enabled,
          watermarkText: config.watermark_text,
        });
        const digest = createHash('sha256').update(chart).digest('hex');
        const asset = await query<{ id: string }>(
          `INSERT INTO public.square_media_assets(
             signal_event_id,content_type,width,height,sha256,image_data,upload_status
           ) VALUES ($1,'image/png',$2,$3,$4,$5,'GENERATED') RETURNING id::TEXT AS id`,
          [job.event_id, config.image_width, config.image_height, digest, chart],
        );
        if (asset.rows[0]) {
          await query(`UPDATE public.square_post_queue SET chart_asset_id=$2 WHERE id=$1`, [job.id, asset.rows[0].id]);
        }
      } catch (error) {
        chartFailureReason = error instanceof Error
          ? `Chart unavailable: ${error.message}`
          : 'Chart unavailable due to an unknown rendering error.';
        if (config.chart_failure_behavior === 'HOLD_REVIEW') {
          await releaseLease(job.id, 'AWAITING_APPROVAL', chartFailureReason);
          return true;
        }
        chart = null;
      }
    }

    if (!mustPublish) {
      await saveHistory(
        { id: job.id, event_id: job.event_id },
        'DRY_RUN',
        text,
        elapsedFromEvent(payload, started),
        null,
        null,
        null,
        chartFailureReason,
      );
      await updateHeartbeat('ONLINE');
      return true;
    }
    const lastPost = await query<{ created_at: string | null }>(
      `SELECT MAX(created_at) AS created_at FROM public.square_post_history WHERE status='PUBLISHED'`,
    );
    const lastPostAt = lastPost.rows[0]?.created_at ? Date.parse(lastPost.rows[0].created_at) : 0;
    if (lastPostAt && Date.now() - lastPostAt < config.minimum_interval_seconds * 1000) {
      await query(
        `UPDATE public.square_post_queue SET status='RETRY_SCHEDULED',
         next_attempt_at=to_timestamp($2),lease_owner=NULL,lease_until=NULL,
         error_reason='Minimum interval between posts is active.',updated_at=NOW() WHERE id=$1`,
        [job.id, (lastPostAt + config.minimum_interval_seconds * 1000) / 1000],
      );
      return true;
    }
    const finalOutcome = ['TP3_HIT', 'SL_HIT', 'TRAILING_EXIT', 'SIGNAL_EXPIRED', 'SIGNAL_CANCELLED'].includes(eventType);
    postQuotaDate = await reserveSquareQuota('POST', 1, finalOutcome);
    if (!postQuotaDate) {
      await releaseLease(job.id, 'QUOTA_HOLD', 'Daily posting quota is exhausted.');
      return true;
    }
    postQuotaReserved = true;

    let imageUrl: string | undefined;
    if (chart && config.chart_attachment_enabled) {
      mediaQuotaDate = await reserveSquareQuota('MEDIA');
      if (!mediaQuotaDate) {
        await finalizeSquareQuota('POST', 'RELEASE', postQuotaDate);
        postQuotaReserved = false;
        postQuotaDate = null;
        await releaseLease(job.id, 'QUOTA_HOLD', 'Daily media quota is exhausted.');
        return true;
      }
      mediaQuotaReserved = true;
      const mediaCredential = await getStoredSquareCredential();
      if (!mediaCredential) throw new Error('Binance Square credential is not configured.');
      imageUrl = (await uploadSquareImage(mediaCredential, `smartexit-${payload.publicSignalId}.png`, chart)).uploadedUrl;
      await finalizeSquareQuota('MEDIA', 'SUCCESS', mediaQuotaDate);
      mediaQuotaReserved = false;
      mediaQuotaDate = null;
    }

    const credential = await getStoredSquareCredential();
    if (!credential) throw new Error('Binance Square credential is not configured.');
    if (eventType === 'ENTRY_READY') {
      const latestSignal = await query<{ status: string; entry_status: string; expires_at: string }>(
        `SELECT status,entry_status,expires_at FROM public.market_signals WHERE id=$1`,
        [job.signal_id],
      );
      const persisted = latestSignal.rows[0];
      if (!persisted || persisted.status !== 'ACTIVE' || persisted.entry_status !== 'OPEN'
        || Date.now() >= Date.parse(payload.expiresAt) || Date.now() >= Date.parse(persisted.expires_at)) {
        await finalizeSquareQuota('POST', 'RELEASE', postQuotaDate);
        postQuotaReserved = false;
        postQuotaDate = null;
        await releaseLease(job.id, 'STALE', 'Signal is no longer awaiting entry or has expired before submission.');
        return true;
      }
    }
    const finalSettings = await query<{ emergency_stop: boolean; master_auto_trigger: boolean; publishing_mode: string }>(
      `SELECT emergency_stop,master_auto_trigger,publishing_mode FROM public.square_settings WHERE id=1`,
    );
    const latest = finalSettings.rows[0];
    if (!latest || latest.emergency_stop
      || (latest.publishing_mode === 'AUTOMATIC_PUBLIC_POSTING' && !latest.master_auto_trigger)
      || latest.publishing_mode !== config.publishing_mode) {
      await finalizeSquareQuota('POST', 'RELEASE', postQuotaDate);
      postQuotaReserved = false;
      postQuotaDate = null;
      await releaseLease(job.id, 'CANCELLED', 'Publishing stopped before external submission.');
      return true;
    }

    postSubmissionStarted = true;
    const result = await publishSquarePost(credential, text, imageUrl);
    await finalizeSquareQuota('POST', result.unknownSubmissionOutcome ? 'UNKNOWN' : 'SUCCESS', postQuotaDate);
    postQuotaReserved = false;
    postQuotaDate = null;
    const status = result.unknownSubmissionOutcome ? 'UNKNOWN_SUBMISSION_OUTCOME' : 'PUBLISHED';
    const reason = [
      chartFailureReason,
      result.unknownSubmissionOutcome ? 'Submission may have succeeded; reconcile manually.' : null,
    ].filter(Boolean).join(' ') || null;
    await saveHistory(
      { id: job.id, event_id: job.event_id },
      status,
      text,
      elapsedFromEvent(payload, started),
      imageUrl ?? null,
      result.postId,
      result.publicUrl,
      reason,
    );
    await updateHeartbeat('ONLINE');
    return true;
  } catch (error) {
    if (mediaQuotaReserved && mediaQuotaDate) await finalizeSquareQuota('MEDIA', 'RELEASE', mediaQuotaDate);
    if (postQuotaReserved) {
      if (!postQuotaDate) throw new Error('Post quota reservation date is missing.');
      await finalizeSquareQuota('POST', postSubmissionStarted ? 'UNKNOWN' : 'RELEASE', postQuotaDate);
    }
    const apiError = error instanceof SquareApiError ? error : null;
    const code = apiError?.code ?? 'WORKER_ERROR';
    const safeReason = postSubmissionStarted && (code === 'NETWORK_ERROR' || code === 'NETWORK_TIMEOUT')
      ? 'Network outcome is unknown; no automatic retry will be attempted.'
      : error instanceof Error ? error.message : 'Unknown publishing error.';
    const unknown = postSubmissionStarted && (
      code === 'NETWORK_TIMEOUT' || code === 'NETWORK_ERROR' || (apiError !== null && apiError.status >= 500)
    );
    if (unknown) {
      await query(
        `UPDATE public.square_post_queue SET status='UNKNOWN_SUBMISSION_OUTCOME',lease_owner=NULL,
         lease_until=NULL,error_code=$2,error_reason=$3,updated_at=NOW() WHERE id=$1`,
        [job.id, code, safeReason],
      );
    } else {
      await query(
        `UPDATE public.square_post_queue SET status='RETRY_SCHEDULED',lease_owner=NULL,
         lease_until=NULL,next_attempt_at=NOW()+make_interval(secs=>$2),
         error_code=$3,error_reason=$4,updated_at=NOW() WHERE id=$1`,
        [job.id, Math.ceil(retryDelay(job.attempt_count) / 1000), code, safeReason],
      );
    }
    await updateHeartbeat('DEGRADED', safeReason);
    return true;
  }
}

export async function runSquarePublisherWorker() {
  await updateHeartbeat('ONLINE');
  while (true) {
    const processed = await processOneSquareJob();
    await new Promise((resolve) => setTimeout(resolve, processed ? 250 : 1500));
  }
}
