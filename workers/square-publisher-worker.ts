import { createHash, randomUUID } from 'node:crypto';
import * as db from '../lib/db';
const pool = db.authPool ?? db.pool;
const query = db.authQuery ?? db.query;
import { claimNextSquareJob, type ClaimedSquareJob } from '../lib/social-automation/queue-repository';
import { getStoredSquareCredential } from '../lib/social-automation/credential-store';
import { renderSquareTemplate } from '../lib/social-automation/templates';
import { nextSquarePublishingWindow } from '../lib/social-automation/schedule';
import { fetchSignalCandles } from '../lib/social-automation/chart-data';
import { ChartValidationError, generateSignalChart } from '../lib/social-automation/charts/chart-generator';
import { publishSquarePost, uploadSquareImage, SquareApiError } from '../lib/social-automation/square-client';
import { finalizeSquareQuota, reserveSquareQuota } from '../lib/social-automation/quota';
import { isCurrentSquareSettingsVersion } from '../lib/social-automation/publishing-guard';
import { cleanupExpiredUnpublishedDrafts } from '../lib/social-automation/cleanup';
import {
  enrichPayloadWithEligibility,
  verifySquareSignalEligibility,
} from '../lib/social-automation/signal-eligibility';
import { resolveSymbolPrecision } from '../lib/social-automation/symbol-precision';
import {
  isImmediateSignalEvent,
  triggerImmediateSquarePublishForSignals,
  wakeSquarePublisherWorker,
} from '../lib/social-automation/instant-publish';
import type {
  SquareEventType,
  SquareSignalPayload,
  SquareTemplateSettings,
} from '../lib/social-automation/types';

export { triggerImmediateSquarePublishForSignals, wakeSquarePublisherWorker };

const workerId =
  process.env.SQUARE_WORKER_ID?.trim()
  || (process.env.RENDER === 'true'
    ? 'square-render-web'
    : process.env.SCANNER_CIRCUIT_BREAKER_SCOPE?.trim().toLowerCase() === 'northflank'
      ? 'square-northflank'
      : `square-worker-${randomUUID()}`);

let lastHeartbeatAt = 0;
let lastHeartbeatStatus = '';

type WorkerSettings = {
  emergency_stop: boolean;
  master_auto_trigger: boolean;
  applied_template_version: number;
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

const disabledUntilVerified = new Set<SquareEventType>([
  'TRAILING_ACTIVATED',
  'TRAILING_UPDATED',
  'TRAILING_EXIT',
]);

type SquareNotificationType = 'PUBLISH_SUCCEEDED' | 'PUBLISH_FAILED' | 'QUOTA_EXHAUSTED' | 'WORKER_FAILED';

const notificationPreferences: Record<SquareNotificationType, string> = {
  PUBLISH_SUCCEEDED: 'publish_succeeded',
  PUBLISH_FAILED: 'publish_failed',
  QUOTA_EXHAUSTED: 'quota_exhausted',
  WORKER_FAILED: 'worker_failed',
};

async function updateHeartbeat(status: string, error?: string, claimedJobs = 0) {
  const now = Date.now();
  if (claimedJobs === 0 && !error && status === lastHeartbeatStatus && now - lastHeartbeatAt < 30_000) return;
  lastHeartbeatAt = now;
  lastHeartbeatStatus = status;
  await query(
    `INSERT INTO public.square_worker_heartbeats(worker_id,status,last_seen_at,last_error,claimed_jobs)
     VALUES ($1,$2,NOW(),$3,$4)
     ON CONFLICT(worker_id) DO UPDATE
       SET status=$2,last_seen_at=NOW(),last_error=$3,
           claimed_jobs=public.square_worker_heartbeats.claimed_jobs+EXCLUDED.claimed_jobs`,
    [workerId, status, error ?? null, claimedJobs],
  );
}

async function recordNotification(
  type: SquareNotificationType,
  job?: { id: string; event_type: string },
  payload?: SquareSignalPayload,
  errorCode?: string,
) {
  const queueKey = job?.id ?? `${workerId}:${Math.floor(Date.now() / 60_000)}`;
  const eventKey = `${queueKey}:${type}`;
  const details = {
    publicSignalId: payload?.publicSignalId ?? null,
    symbol: payload?.symbol ?? null,
    eventType: job?.event_type ?? null,
    errorCode: errorCode ?? null,
  };
  try {
    await query(
      `INSERT INTO public.square_notification_events(event_key,event_type,queue_id,worker_id,details)
       SELECT $1,$2,$3,$4,$5::JSONB
         FROM public.square_settings settings
        WHERE settings.id=1
          AND COALESCE(settings.notification_preferences->>$6,'true')='true'
       ON CONFLICT(event_key) DO NOTHING`,
      [eventKey, type, job?.id ?? null, workerId, JSON.stringify(details), notificationPreferences[type]],
    );
  } catch (error) {
    console.error('Square notification event could not be recorded.', error);
  }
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

async function releaseLease(
  queueId: string,
  status: string,
  reason: string,
  retryAt?: number,
  decrementAttempt = false,
) {
  await query(
    `UPDATE public.square_post_queue
        SET status=$2,lease_owner=NULL,lease_until=NULL,error_reason=$3,
            attempt_count=CASE WHEN $6::BOOLEAN THEN GREATEST(0, attempt_count-1) ELSE attempt_count END,
            next_attempt_at=COALESCE(to_timestamp($4),next_attempt_at),updated_at=NOW()
      WHERE id=$1 AND status='PROCESSING' AND lease_owner=$5`,
    [queueId, status, reason, retryAt ?? null, workerId, decrementAttempt],
  );
}

async function checkNonEntryReadyFreshness(
  eventType: SquareEventType,
  signalId: string,
): Promise<{ ok: true } | { ok: false; nextStatus: 'STALE' | 'CANCELLED'; reason: string }> {
  const res = await query<{ status: string; expires_at: string | null }>(
    `SELECT status,expires_at FROM public.market_signals WHERE id=$1`,
    [signalId],
  );
  const persisted = res.rows[0];
  if (!persisted) return { ok: true };
  if (
    persisted.status === 'CANCELLED'
    || persisted.status === 'INVALIDATED'
    || (!['SIGNAL_EXPIRED', 'SIGNAL_CANCELLED'].includes(eventType)
      && ['ENTRY_INVALIDATED', 'MISSED', 'AMBIGUOUS'].includes(persisted.status))
  ) {
    return {
      ok: false,
      nextStatus: 'CANCELLED',
      reason: `Signal was ${persisted.status.toLowerCase()} before publishing.`,
    };
  }
  if (
    eventType === 'ENTRY_TRIGGERED'
    && (persisted.status !== 'ACTIVE'
      || (persisted.expires_at && Number.isFinite(Date.parse(persisted.expires_at)) && Date.now() >= Date.parse(persisted.expires_at)))
  ) {
    return {
      ok: false,
      nextStatus: 'STALE',
      reason: persisted.status === 'EXPIRED'
        ? 'Signal expired before entry confirmation could be published.'
        : `Signal already reached ${persisted.status} before entry confirmation could be published.`,
    };
  }
  return { ok: true };
}

type EntryReadyResolution =
  | { action: 'PROCEED'; effectiveEventType: 'ENTRY_READY' | 'ENTRY_TRIGGERED' }
  | { action: 'STALE' | 'CANCELLED'; reason: string };

async function resolveEntryReadyTransition(
  queueId: string,
  signalId: string,
  payload: SquareSignalPayload,
  config: WorkerSettings,
  checkMaxAge = true,
): Promise<EntryReadyResolution> {
  const currentSignal = await query<{ status: string; entry_status: string; expires_at: string }>(
    `SELECT status,entry_status,expires_at FROM public.market_signals WHERE id=$1`,
    [signalId],
  );
  const persisted = currentSignal.rows[0];
  if (!persisted) {
    return { action: 'STALE', reason: 'Signal record is missing.' };
  }
  if (['CANCELLED', 'INVALIDATED', 'ENTRY_INVALIDATED', 'MISSED', 'AMBIGUOUS'].includes(persisted.status)) {
    return { action: 'CANCELLED', reason: `Signal was ${persisted.status.toLowerCase()} before publishing.` };
  }
  if (persisted.status !== 'ACTIVE') {
    return { action: 'STALE', reason: `Signal already reached ${persisted.status} before publishing.` };
  }
  if (Date.now() >= Date.parse(payload.expiresAt) || Date.now() >= Date.parse(persisted.expires_at)) {
    return { action: 'STALE', reason: 'Signal expired before publishing.' };
  }
  if (persisted.entry_status === 'ENTERED') {
    const existingTriggered = await query<{ id: string }>(
      `SELECT q2.id::TEXT AS id
         FROM public.square_post_queue q2
         JOIN public.square_signal_events e2 ON e2.id = q2.signal_event_id
        WHERE e2.signal_id = $1
          AND e2.event_type = 'ENTRY_TRIGGERED'
          AND q2.id::TEXT <> $2
          AND q2.status IN (
            'PENDING', 'SCHEDULED', 'RETRY_SCHEDULED', 'PROCESSING',
            'AWAITING_APPROVAL', 'PUBLISHED', 'UNKNOWN_SUBMISSION_OUTCOME', 'DRY_RUN'
          )
        LIMIT 1`,
      [signalId, String(queueId)],
    ).catch(() => ({ rows: [] as Array<{ id: string }> }));
    if (existingTriggered.rows.length > 0) {
      return { action: 'STALE', reason: 'Superseded by ENTRY_TRIGGERED event for this signal.' };
    }
    if (config.event_toggles.ENTRY_TRIGGERED === false) {
      return { action: 'STALE', reason: 'Signal entered entry zone and ENTRY_TRIGGERED updates are disabled.' };
    }
    return { action: 'PROCEED', effectiveEventType: 'ENTRY_TRIGGERED' };
  }
  if (persisted.entry_status !== 'OPEN') {
    return { action: 'STALE', reason: `Signal entry status is ${persisted.entry_status}.` };
  }
  if (checkMaxAge) {
    const age = Date.now() - Date.parse(payload.generatedAt);
    if (!Number.isFinite(age) || age < 0 || age > config.maximum_signal_age_seconds * 1000) {
      return { action: 'STALE', reason: 'Signal is stale, no longer awaiting entry, or expired.' };
    }
  }
  return { action: 'PROCEED', effectiveEventType: 'ENTRY_READY' };
}

async function renewLease(queueId: string): Promise<boolean> {
  const result = await query(
    `UPDATE public.square_post_queue
        SET lease_until=NOW()+INTERVAL '2 minutes',updated_at=NOW()
      WHERE id=$1 AND status='PROCESSING' AND lease_owner=$2 AND lease_until>NOW()
      RETURNING id`,
    [queueId, workerId],
  );
  return result.rowCount === 1;
}

async function markSubmissionStarted(
  queueId: string,
  config: WorkerSettings,
  eventType: SquareEventType,
  signalStrategy: 'STANDARD' | 'HIGH_RISK' | null,
  signalSide: 'LONG' | 'SHORT' | null,
  manualOverride = false,
  bypassMinimumInterval = manualOverride,
): Promise<boolean> {
  const result = await query(
    `WITH lock_guard AS (
       SELECT CASE WHEN $7::BOOLEAN THEN NULL ELSE pg_advisory_xact_lock(918273, 1)::TEXT END
     )
     UPDATE public.square_post_queue q
        SET submission_started_at=NOW(),lease_until=NOW()+INTERVAL '2 minutes',updated_at=NOW()
       FROM lock_guard, public.square_settings settings
      WHERE q.id=$1 AND q.status='PROCESSING' AND q.lease_owner=$2 AND q.lease_until>NOW()
        AND settings.id=1 AND settings.emergency_stop=false
        AND (settings.publishing_mode <> 'AUTOMATIC_PUBLIC_POSTING'
             OR q.settings_version=settings.applied_template_version)
        AND ($7::BOOLEAN OR settings.publishing_mode=$3)
        AND (
          (settings.publishing_mode='AUTOMATIC_PUBLIC_POSTING' AND settings.master_auto_trigger=true)
          OR (settings.publishing_mode='MANUAL_APPROVAL' AND q.approved_at IS NOT NULL)
          OR ($7::BOOLEAN AND settings.publishing_mode IN ('MANUAL_APPROVAL','AUTOMATIC_PUBLIC_POSTING') AND q.approved_at IS NOT NULL)
        )
        AND settings.event_toggles->>$4 IS DISTINCT FROM 'false'
        AND ($5::TEXT IS NULL OR ($5='STANDARD' AND settings.standard_enabled=true)
             OR ($5='HIGH_RISK' AND settings.high_risk_enabled=true))
        AND ($6::TEXT IS NULL OR ($6='LONG' AND settings.long_enabled=true)
             OR ($6='SHORT' AND settings.short_enabled=true))
        AND ($8::BOOLEAN OR settings.minimum_interval_seconds <= 0 OR NOT EXISTS (
          SELECT 1
            FROM public.square_post_history h
           WHERE h.status IN ('PUBLISHED','UNKNOWN_SUBMISSION_OUTCOME')
             AND h.created_at > NOW() - make_interval(secs => settings.minimum_interval_seconds)
        ))
      RETURNING q.id`,
    [
      queueId,
      workerId,
      config.publishing_mode,
      eventType,
      signalStrategy,
      signalSide,
      manualOverride,
      bypassMinimumInterval,
    ],
  );
  return result.rowCount === 1;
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
    const updated = await client.query(
      `UPDATE public.square_post_queue
          SET status=$2,content=$3,latency_ms=$4,lease_owner=NULL,lease_until=NULL,
              error_reason=$5,updated_at=NOW()
        WHERE id=$1 AND status='PROCESSING' AND lease_owner=$6`,
      [job.id, status, content, latency, errorReason, workerId],
    );
    if (updated.rowCount !== 1) throw new Error('Square worker lost its queue lease before recording history.');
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
  let postRequestResolved = false;
  let historyRecorded = false;
  let postQuotaDate: string | null = null;
  let mediaQuotaDate: string | null = null;
  let chartFailureReason: string | null = null;
  try {
    await updateHeartbeat('ONLINE', undefined, 1);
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
    if (config.publishing_mode === 'AUTOMATIC_PUBLIC_POSTING'
      && !isCurrentSquareSettingsVersion(job.settings_version, config.applied_template_version)) {
      await releaseLease(job.id, 'CANCELLED', 'Queued post predates the active Auto Posting settings; it cannot be automatically published.');
      return true;
    }

    const payload = job.payload as unknown as SquareSignalPayload;
    const eventType = job.event_type as SquareEventType;
    let effectiveEventType: SquareEventType = eventType;
    if (disabledUntilVerified.has(eventType)
      || config.event_toggles[eventType] === false
      || (strategy(job.payload) === 'STANDARD' && !config.standard_enabled)
      || (strategy(job.payload) === 'HIGH_RISK' && !config.high_risk_enabled)
      || (side(job.payload) === 'LONG' && !config.long_enabled)
      || (side(job.payload) === 'SHORT' && !config.short_enabled)) {
      await releaseLease(job.id, 'CANCELLED', 'The event, strategy, or direction is disabled.');
      return true;
    }
    if (eventType === 'ENTRY_READY') {
      const resolution = await resolveEntryReadyTransition(job.id, job.signal_id, payload, config, true);
      if (resolution.action !== 'PROCEED') {
        await releaseLease(job.id, resolution.action, resolution.reason);
        return true;
      }
      effectiveEventType = resolution.effectiveEventType;
    } else {
      const freshness = await checkNonEntryReadyFreshness(eventType, job.signal_id);
      if (!freshness.ok) {
        await releaseLease(job.id, freshness.nextStatus, freshness.reason);
        return true;
      }
    }

    const eligibility = await verifySquareSignalEligibility({
      queueId: job.id,
      signalId: job.signal_id,
      eventId: job.event_id,
      eventType: effectiveEventType,
      payload,
      maximumSignalAgeSeconds: config.maximum_signal_age_seconds,
      allowFixtureInDryRun: config.publishing_mode === 'DRY_RUN',
    });
    if (!eligibility.eligible) {
      await releaseLease(job.id, eligibility.nextStatus ?? 'CANCELLED', eligibility.summaryReason);
      return true;
    }
    const baseEnrichedPayload = enrichPayloadWithEligibility(payload, eligibility);
    const symbolPrecision = (baseEnrichedPayload.tickSize != null || baseEnrichedPayload.pricePrecision != null)
      ? null
      : await resolveSymbolPrecision(baseEnrichedPayload.symbol);
    const enrichedPayload: SquareSignalPayload = symbolPrecision
      ? {
          ...baseEnrichedPayload,
          tickSize: symbolPrecision.tickSize !== undefined && symbolPrecision.tickSize !== null
            ? String(symbolPrecision.tickSize)
            : null,
          pricePrecision: symbolPrecision.pricePrecision ?? null,
        }
      : baseEnrichedPayload;

    const isManual = config.publishing_mode === 'MANUAL_APPROVAL';
    const shouldPublish = config.publishing_mode === 'AUTOMATIC_PUBLIC_POSTING'
      && config.master_auto_trigger;
    if (config.publishing_mode === 'AUTOMATIC_PUBLIC_POSTING' && !shouldPublish) {
      await query(
        `UPDATE public.square_post_queue
            SET status='PENDING',lease_owner=NULL,lease_until=NULL,
                attempt_count=GREATEST(0, attempt_count-1),
                next_attempt_at=NOW()+INTERVAL '30 seconds',error_reason='Auto Trigger is disabled.',updated_at=NOW()
          WHERE id=$1 AND status='PROCESSING' AND lease_owner=$2`,
        [job.id, workerId],
      );
      return true;
    }

    const renderedDefault = renderSquareTemplate(
      enrichedPayload,
      effectiveEventType,
      config.custom_hashtags_enabled ? config.custom_hashtags ?? [] : [],
      config.automatic_cashtags,
      config.templates ?? {},
    );
    let text = job.custom_content_edited && typeof job.content === 'string' && job.content.trim().length > 0
      ? job.content.trim()
      : renderedDefault;
    if (isManual && !job.approved_at) {
      await query(
        `UPDATE public.square_post_queue
            SET status='AWAITING_APPROVAL',content=$2,lease_owner=NULL,lease_until=NULL,
                error_reason=NULL,updated_at=NOW()
          WHERE id=$1 AND status='PROCESSING' AND lease_owner=$3`,
        [job.id, text, workerId],
      );
      return true;
    }
    const mustPublish = shouldPublish || (isManual && Boolean(job.approved_at));
    if (mustPublish && (
      Boolean(job.payload.fixtureLabel)
      || job.payload.signalSnapshotSource !== 'public.market_signals'
      || ![payload.entryPrice, payload.stopLoss, payload.tp1, payload.tp2, payload.tp3]
        .every((level) => typeof level === 'string' && /^\d+(?:\.\d+)?$/.test(level) && Number(level) > 0)
    )) {
      await releaseLease(job.id, 'CANCELLED', 'Publish requires a persisted signal snapshot with exact Entry, SL, TP1, TP2, and TP3 levels.');
      return true;
    }
    const immediateSignalPost = isImmediateSignalEvent(effectiveEventType, job.scheduled_for);
    if (mustPublish) {
      const nextWindow = nextSquarePublishingWindow(config.publishing_schedule);
      if (nextWindow) {
        await releaseLease(
          job.id,
          'PENDING',
          'Outside the configured publishing schedule.',
          nextWindow.getTime() / 1000,
          true,
        );
        return true;
      }
      if (!immediateSignalPost && config.minimum_interval_seconds > 0) {
        const lastPost = await query<{ created_at: string | null }>(
          `SELECT MAX(created_at) AS created_at
             FROM public.square_post_history
            WHERE status IN ('PUBLISHED','UNKNOWN_SUBMISSION_OUTCOME')`,
        );
        const lastPostAt = lastPost.rows[0]?.created_at ? Date.parse(lastPost.rows[0].created_at) : 0;
        if (lastPostAt && Date.now() - lastPostAt < config.minimum_interval_seconds * 1000) {
          await query(
            `UPDATE public.square_post_queue SET status='RETRY_SCHEDULED',
             next_attempt_at=to_timestamp($2),lease_owner=NULL,lease_until=NULL,
             attempt_count=GREATEST(0, attempt_count-1),
             error_reason='Minimum interval between posts is active.',updated_at=NOW()
             WHERE id=$1 AND status='PROCESSING' AND lease_owner=$3`,
            [job.id, (lastPostAt + config.minimum_interval_seconds * 1000) / 1000, workerId],
          );
          return true;
        }
      }
    }

    let chart: Buffer | null = null;
    if (config.chart_attachment_enabled) {
      try {
        const eventAt = Date.parse(enrichedPayload.eventTimestamp ?? enrichedPayload.generatedAt);
        const candles = await fetchSignalCandles(enrichedPayload.symbol, config.chart_timeframe, config.candle_count, eventAt);
        if (candles.length < 2) throw new Error('Insufficient candle history for this event timestamp.');
        chart = await generateSignalChart(enrichedPayload, candles, {
          width: config.image_width,
          height: config.image_height,
          theme: config.chart_theme,
          arrows: config.arrows_enabled,
          watermarkText: config.watermark_text,
          candleTimeframe: config.chart_timeframe,
        });
        const digest = createHash('sha256').update(chart).digest('hex');
        const asset = await query<{ id: string }>(
          `INSERT INTO public.square_media_assets(
             signal_event_id,content_type,width,height,sha256,image_data,upload_status
           ) VALUES ($1,'image/png',$2,$3,$4,$5,'GENERATED') RETURNING id::TEXT AS id`,
          [job.event_id, config.image_width, config.image_height, digest, chart],
        );
        if (asset.rows[0]) {
          const attached = await query(
            `UPDATE public.square_post_queue SET chart_asset_id=$2
              WHERE id=$1 AND status='PROCESSING' AND lease_owner=$3`,
            [job.id, asset.rows[0].id, workerId],
          );
          if (attached.rowCount !== 1) return true;
        }
      } catch (error) {
        chartFailureReason = error instanceof Error
          ? `Chart unavailable: ${error.message}`
          : 'Chart unavailable due to an unknown rendering error.';
        if (error instanceof ChartValidationError || config.chart_failure_behavior === 'HOLD_REVIEW') {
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
      historyRecorded = true;
      await updateHeartbeat('ONLINE');
      return true;
    }
    const finalOutcome = ['TP3_HIT', 'SL_HIT', 'TRAILING_EXIT', 'SIGNAL_EXPIRED', 'SIGNAL_CANCELLED'].includes(effectiveEventType);
    postQuotaDate = await reserveSquareQuota('POST', 1, finalOutcome);
    if (!postQuotaDate) {
      await releaseLease(job.id, 'QUOTA_HOLD', 'Daily posting quota is exhausted.');
      await recordNotification('QUOTA_EXHAUSTED', job, payload, 'POST_QUOTA_EXHAUSTED');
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
        await recordNotification('QUOTA_EXHAUSTED', job, payload, 'MEDIA_QUOTA_EXHAUSTED');
        return true;
      }
      mediaQuotaReserved = true;
      if (!(await renewLease(job.id))) {
        await finalizeSquareQuota('MEDIA', 'RELEASE', mediaQuotaDate);
        mediaQuotaReserved = false;
        mediaQuotaDate = null;
        await finalizeSquareQuota('POST', 'RELEASE', postQuotaDate);
        postQuotaReserved = false;
        postQuotaDate = null;
        return true;
      }
      const mediaCredential = await getStoredSquareCredential();
      if (!mediaCredential) throw new Error('Binance Square credential is not configured.');
      imageUrl = (await uploadSquareImage(mediaCredential, `smartexit-${payload.publicSignalId}.png`, chart)).uploadedUrl;
      await finalizeSquareQuota('MEDIA', 'SUCCESS', mediaQuotaDate);
      mediaQuotaReserved = false;
      mediaQuotaDate = null;
    }
    if (chart && !(await renewLease(job.id))) {
      await finalizeSquareQuota('POST', 'RELEASE', postQuotaDate);
      postQuotaReserved = false;
      postQuotaDate = null;
      return true;
    }

    const credential = await getStoredSquareCredential();
    if (!credential) throw new Error('Binance Square credential is not configured.');
    if (eventType === 'ENTRY_READY') {
      const latestResolution = await resolveEntryReadyTransition(job.id, job.signal_id, payload, config, false);
      if (latestResolution.action !== 'PROCEED') {
        await finalizeSquareQuota('POST', 'RELEASE', postQuotaDate);
        postQuotaReserved = false;
        postQuotaDate = null;
        await releaseLease(job.id, latestResolution.action, latestResolution.reason);
        return true;
      }
      if (latestResolution.effectiveEventType !== effectiveEventType) {
        effectiveEventType = latestResolution.effectiveEventType;
        if (!job.custom_content_edited) {
          text = renderSquareTemplate(
            enrichedPayload,
            effectiveEventType,
            config.custom_hashtags_enabled ? config.custom_hashtags ?? [] : [],
            config.automatic_cashtags,
            config.templates ?? {},
          );
        }
      }
    }
    const submissionMarked = await markSubmissionStarted(
      job.id,
      config,
      effectiveEventType,
      strategy(job.payload),
      side(job.payload),
      false,
      isImmediateSignalEvent(effectiveEventType, job.scheduled_for),
    );
    if (!submissionMarked) {
      await finalizeSquareQuota('POST', 'RELEASE', postQuotaDate);
      postQuotaReserved = false;
      postQuotaDate = null;
      await releaseLease(job.id, 'CANCELLED', 'Publishing stopped before external submission.');
      return true;
    }

    postSubmissionStarted = true;
    const result = await publishSquarePost(credential, text, imageUrl);
    postRequestResolved = true;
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
    historyRecorded = true;
    await updateHeartbeat('ONLINE');
    if (result.unknownSubmissionOutcome) {
      await recordNotification('PUBLISH_FAILED', job, payload, 'UNKNOWN_SUBMISSION_OUTCOME');
    } else {
      await recordNotification('PUBLISH_SUCCEEDED', job, payload);
    }
    return true;
  } catch (error) {
    if (historyRecorded) {
      const safeReason = 'Worker heartbeat failed after the queue result was stored.';
      console.error(safeReason, error);
      try {
        await updateHeartbeat('DEGRADED', safeReason);
        await recordNotification('WORKER_FAILED', undefined, undefined, 'HEARTBEAT_UPDATE_FAILED');
      } catch (heartbeatError) {
        console.error('Square worker status could not be updated after history was stored.', heartbeatError);
      }
      return true;
    }
    const apiError = error instanceof SquareApiError ? error : null;
    const rawDetail = error instanceof Error ? error.message : String(error ?? 'Unknown error');
    const safeDetail = rawDetail.replace(/\s+/g, ' ').trim().slice(0, 180);
    console.error('[square-publisher-worker] job failed:', {
      queueId: job.id,
      signalId: job.signal_id,
      eventType: job.event_type,
      postSubmissionStarted,
      code: apiError?.code ?? 'WORKER_ERROR',
      status: apiError?.status ?? null,
      detail: safeDetail,
    });
    const code = apiError?.code ?? 'WORKER_ERROR';
    const unknown = postSubmissionStarted && (
      postRequestResolved
      || apiError === null
      || apiError.status < 400
      || apiError.status >= 500
    );
    if (mediaQuotaReserved && mediaQuotaDate) await finalizeSquareQuota('MEDIA', 'RELEASE', mediaQuotaDate);
    if (postQuotaReserved) {
      if (!postQuotaDate) throw new Error('Post quota reservation date is missing.');
      await finalizeSquareQuota('POST', unknown ? 'UNKNOWN' : 'RELEASE', postQuotaDate);
    }
    const safeReason = unknown
      ? 'Submission outcome is unknown; no automatic retry will be attempted.'
      : apiError
        ? `Square API rejected the request (${code}, HTTP ${apiError.status}).`
        : `Publishing worker failed before submission: ${safeDetail}`;
    if (unknown) {
      await query(
        `UPDATE public.square_post_queue SET status='UNKNOWN_SUBMISSION_OUTCOME',lease_owner=NULL,
         lease_until=NULL,error_code=$2,error_reason=$3,updated_at=NOW()
         WHERE id=$1 AND status='PROCESSING' AND lease_owner=$4`,
        [job.id, code, safeReason, workerId],
      );
    } else if (apiError && (apiError.status === 401 || apiError.status === 403)) {
      await query(
        `UPDATE public.square_post_queue SET status='FAILED',lease_owner=NULL,
         lease_until=NULL,error_code=$2,error_reason=$3,updated_at=NOW()
         WHERE id=$1 AND status='PROCESSING' AND lease_owner=$4`,
        [job.id, code, safeReason, workerId],
      );
    } else {
      const retrySeconds = apiError?.status === 429
        ? Math.max(60, Math.ceil(retryDelay(job.attempt_count) / 1000), apiError.retryAfterSeconds ?? 0)
        : Math.ceil(retryDelay(job.attempt_count) / 1000);
      await query(
        `UPDATE public.square_post_queue SET status='RETRY_SCHEDULED',lease_owner=NULL,
         lease_until=NULL,next_attempt_at=NOW()+make_interval(secs=>$2),
         error_code=$3,error_reason=$4,updated_at=NOW()
         WHERE id=$1 AND status='PROCESSING' AND lease_owner=$5`,
        [job.id, retrySeconds, code, safeReason, workerId],
      );
    }
    await updateHeartbeat('DEGRADED', safeReason);
    await recordNotification('PUBLISH_FAILED', job, job.payload as unknown as SquareSignalPayload, code);
    return true;
  }
}

export interface ManualPublishResult {
  ok: boolean;
  httpStatus: number;
  status: string;
  postId: string | null;
  publicUrl: string | null;
  chartAttached: boolean;
  errorReason: string | null;
}

async function claimJobById(
  queueId: string,
): Promise<{ job: ClaimedSquareJob | null; existingStatus: string | null; blockedReason?: string | null }> {
  const client = await pool().connect();
  try {
    await client.query('BEGIN');
    const existing = await client.query<{ status: string; quality_allowed: boolean | null }>(
      `SELECT q.status,
              public.signal_quality_allows(e.signal_id) AS quality_allowed
         FROM public.square_post_queue q
         JOIN public.square_signal_events e ON e.id = q.signal_event_id
        WHERE q.id = $1
        FOR UPDATE OF q`,
      [queueId],
    );
    const currentStatus = existing.rows[0]?.status ?? null;
    if (!currentStatus) {
      await client.query('COMMIT');
      return { job: null, existingStatus: null };
    }
    if (['PUBLISHED', 'PROCESSING', 'UNKNOWN_SUBMISSION_OUTCOME'].includes(currentStatus)) {
      await client.query('COMMIT');
      return { job: null, existingStatus: currentStatus };
    }
    if (existing.rows[0]?.quality_allowed === false) {
      await client.query('COMMIT');
      return {
        job: null,
        existingStatus: currentStatus,
        blockedReason: 'Signal quality gate blocked manual publishing.',
      };
    }
    await client.query(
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
        WHERE id=$1`,
      [queueId, workerId],
    );
    const jobRes = await client.query<ClaimedSquareJob>(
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
    return { job: jobRes.rows[0] ?? null, existingStatus: currentStatus };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function executeSquareJobById(queueId: string, adminId: string): Promise<ManualPublishResult> {
  const { job, existingStatus, blockedReason } = await claimJobById(queueId);
  if (!job) {
    if (!existingStatus) {
      return {
        ok: false,
        httpStatus: 404,
        status: 'NOT_FOUND',
        postId: null,
        publicUrl: null,
        chartAttached: false,
        errorReason: 'Queued post was not found.',
      };
    }
    return {
      ok: false,
      httpStatus: 409,
      status: existingStatus,
      postId: null,
      publicUrl: null,
      chartAttached: false,
      errorReason: blockedReason ?? `Cannot manually publish a post in ${existingStatus} state.`,
    };
  }

  const started = Date.now();
  let postQuotaReserved = false;
  let mediaQuotaReserved = false;
  let postSubmissionStarted = false;
  let postRequestResolved = false;
  let historyRecorded = false;
  let postQuotaDate: string | null = null;
  let mediaQuotaDate: string | null = null;
  let chartFailureReason: string | null = null;

  try {
    const settings = await query<WorkerSettings>(`SELECT * FROM public.square_settings WHERE id=1`);
    const config = settings.rows[0];
    if (!config) {
      await releaseLease(job.id, 'AWAITING_APPROVAL', 'Square settings are unavailable.', undefined, true);
      return {
        ok: false,
        httpStatus: 500,
        status: 'AWAITING_APPROVAL',
        postId: null,
        publicUrl: null,
        chartAttached: false,
        errorReason: 'Square settings are unavailable.',
      };
    }
    if (config.emergency_stop) {
      const reason = 'Emergency Stop is active. Disable Emergency Stop before publishing.';
      await releaseLease(job.id, 'AWAITING_APPROVAL', reason, undefined, true);
      return {
        ok: false,
        httpStatus: 409,
        status: 'AWAITING_APPROVAL',
        postId: null,
        publicUrl: null,
        chartAttached: false,
        errorReason: reason,
      };
    }

    const payload = job.payload as unknown as SquareSignalPayload;
    const eventType = job.event_type as SquareEventType;
    let effectiveEventType: SquareEventType = eventType;
    if (disabledUntilVerified.has(eventType)
      || config.event_toggles[eventType] === false
      || (strategy(job.payload) === 'STANDARD' && !config.standard_enabled)
      || (strategy(job.payload) === 'HIGH_RISK' && !config.high_risk_enabled)
      || (side(job.payload) === 'LONG' && !config.long_enabled)
      || (side(job.payload) === 'SHORT' && !config.short_enabled)) {
      const reason = 'The event, strategy, or direction is disabled in settings.';
      await releaseLease(job.id, 'CANCELLED', reason);
      return {
        ok: false,
        httpStatus: 409,
        status: 'CANCELLED',
        postId: null,
        publicUrl: null,
        chartAttached: false,
        errorReason: reason,
      };
    }

    if (eventType === 'ENTRY_READY') {
      const resolution = await resolveEntryReadyTransition(job.id, job.signal_id, payload, config, true);
      if (resolution.action !== 'PROCEED') {
        await releaseLease(job.id, resolution.action, resolution.reason);
        return {
          ok: false,
          httpStatus: 409,
          status: resolution.action,
          postId: null,
          publicUrl: null,
          chartAttached: false,
          errorReason: resolution.reason,
        };
      }
      effectiveEventType = resolution.effectiveEventType;
    } else {
      const freshness = await checkNonEntryReadyFreshness(eventType, job.signal_id);
      if (!freshness.ok) {
        await releaseLease(job.id, freshness.nextStatus, freshness.reason);
        return {
          ok: false,
          httpStatus: 409,
          status: freshness.nextStatus,
          postId: null,
          publicUrl: null,
          chartAttached: false,
          errorReason: freshness.reason,
        };
      }
    }

    const eligibility = await verifySquareSignalEligibility({
      queueId: job.id,
      signalId: job.signal_id,
      eventId: job.event_id,
      eventType: effectiveEventType,
      payload,
      maximumSignalAgeSeconds: config.maximum_signal_age_seconds,
      allowFixtureInDryRun: config.publishing_mode === 'DRY_RUN',
    });
    if (!eligibility.eligible) {
      const blockedStatus = eligibility.nextStatus ?? 'CANCELLED';
      await releaseLease(job.id, blockedStatus, eligibility.summaryReason);
      return {
        ok: false,
        httpStatus: 409,
        status: blockedStatus,
        postId: null,
        publicUrl: null,
        chartAttached: false,
        errorReason: eligibility.summaryReason,
      };
    }
    const baseEnrichedPayload = enrichPayloadWithEligibility(payload, eligibility);
    const symbolPrecision = (baseEnrichedPayload.tickSize != null || baseEnrichedPayload.pricePrecision != null)
      ? null
      : await resolveSymbolPrecision(baseEnrichedPayload.symbol);
    const enrichedPayload: SquareSignalPayload = symbolPrecision
      ? {
          ...baseEnrichedPayload,
          tickSize: symbolPrecision.tickSize !== undefined && symbolPrecision.tickSize !== null
            ? String(symbolPrecision.tickSize)
            : null,
          pricePrecision: symbolPrecision.pricePrecision ?? null,
        }
      : baseEnrichedPayload;

    const renderedDefault = renderSquareTemplate(
      enrichedPayload,
      effectiveEventType,
      config.custom_hashtags_enabled ? config.custom_hashtags ?? [] : [],
      config.automatic_cashtags,
      config.templates ?? {},
    );
    const text = job.custom_content_edited && typeof job.content === 'string' && job.content.trim().length > 0
      ? job.content.trim()
      : renderedDefault;

    let chart: Buffer | null = null;
    if (config.chart_attachment_enabled) {
      try {
        const eventAt = Date.parse(enrichedPayload.eventTimestamp ?? enrichedPayload.generatedAt);
        const candles = await fetchSignalCandles(enrichedPayload.symbol, config.chart_timeframe, config.candle_count, eventAt);
        if (candles.length < 2) throw new Error('Insufficient candle history for this event timestamp.');
        chart = await generateSignalChart(enrichedPayload, candles, {
          width: config.image_width,
          height: config.image_height,
          theme: config.chart_theme,
          arrows: config.arrows_enabled,
          watermarkText: config.watermark_text,
          candleTimeframe: config.chart_timeframe,
        });
        const digest = createHash('sha256').update(chart).digest('hex');
        const asset = await query<{ id: string }>(
          `INSERT INTO public.square_media_assets(
             signal_event_id,content_type,width,height,sha256,image_data,upload_status
           ) VALUES ($1,'image/png',$2,$3,$4,$5,'GENERATED') RETURNING id::TEXT AS id`,
          [job.event_id, config.image_width, config.image_height, digest, chart],
        );
        if (asset.rows[0]) {
          await query(
            `UPDATE public.square_post_queue SET chart_asset_id=$2
              WHERE id=$1 AND status='PROCESSING' AND lease_owner=$3`,
            [job.id, asset.rows[0].id, workerId],
          );
        }
      } catch (error) {
        chartFailureReason = error instanceof Error
          ? `Chart unavailable: ${error.message}`
          : 'Chart unavailable due to an unknown rendering error.';
        if (error instanceof ChartValidationError || config.chart_failure_behavior === 'HOLD_REVIEW') {
          await releaseLease(job.id, 'AWAITING_APPROVAL', chartFailureReason, undefined, true);
          return {
            ok: false,
            httpStatus: 422,
            status: 'AWAITING_APPROVAL',
            postId: null,
            publicUrl: null,
            chartAttached: false,
            errorReason: chartFailureReason,
          };
        }
        chart = null;
      }
    }

    if (config.publishing_mode === 'DRY_RUN') {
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
      historyRecorded = true;
      await query(
        `INSERT INTO public.square_audit_logs(admin_user_id,action,details)
         VALUES ($1,'POST_MANUAL_DRY_RUN',$2::JSONB)`,
        [adminId, JSON.stringify({ queueId: job.id, symbol: payload.symbol, eventType })],
      );
      await updateHeartbeat('ONLINE');
      return {
        ok: true,
        httpStatus: 200,
        status: 'DRY_RUN',
        postId: null,
        publicUrl: null,
        chartAttached: Boolean(chart),
        errorReason: chartFailureReason,
      };
    }

    if (
      Boolean(job.payload.fixtureLabel)
      || job.payload.signalSnapshotSource !== 'public.market_signals'
      || ![payload.entryPrice, payload.stopLoss, payload.tp1, payload.tp2, payload.tp3]
        .every((level) => typeof level === 'string' && /^\d+(?:\.\d+)?$/.test(level) && Number(level) > 0)
    ) {
      const reason = 'Publish requires a persisted signal snapshot with exact Entry, SL, TP1, TP2, and TP3 levels.';
      await releaseLease(job.id, 'CANCELLED', reason);
      return {
        ok: false,
        httpStatus: 422,
        status: 'CANCELLED',
        postId: null,
        publicUrl: null,
        chartAttached: false,
        errorReason: reason,
      };
    }

    const credential = await getStoredSquareCredential();
    if (!credential) {
      const reason = 'Binance Square API key is not configured.';
      await releaseLease(job.id, 'AWAITING_APPROVAL', reason, undefined, true);
      return {
        ok: false,
        httpStatus: 400,
        status: 'AWAITING_APPROVAL',
        postId: null,
        publicUrl: null,
        chartAttached: false,
        errorReason: reason,
      };
    }

    const finalOutcome = ['TP3_HIT', 'SL_HIT', 'TRAILING_EXIT', 'SIGNAL_EXPIRED', 'SIGNAL_CANCELLED'].includes(effectiveEventType);
    postQuotaDate = await reserveSquareQuota('POST', 1, finalOutcome);
    if (!postQuotaDate) {
      const reason = 'Daily posting quota is exhausted.';
      await releaseLease(job.id, 'QUOTA_HOLD', reason, undefined, true);
      await recordNotification('QUOTA_EXHAUSTED', job, payload, 'POST_QUOTA_EXHAUSTED');
      return {
        ok: false,
        httpStatus: 429,
        status: 'QUOTA_HOLD',
        postId: null,
        publicUrl: null,
        chartAttached: false,
        errorReason: reason,
      };
    }
    postQuotaReserved = true;

    let imageUrl: string | undefined;
    if (chart && config.chart_attachment_enabled) {
      mediaQuotaDate = await reserveSquareQuota('MEDIA');
      if (!mediaQuotaDate) {
        await finalizeSquareQuota('POST', 'RELEASE', postQuotaDate);
        postQuotaReserved = false;
        postQuotaDate = null;
        const reason = 'Daily media quota is exhausted.';
        await releaseLease(job.id, 'QUOTA_HOLD', reason, undefined, true);
        await recordNotification('QUOTA_EXHAUSTED', job, payload, 'MEDIA_QUOTA_EXHAUSTED');
        return {
          ok: false,
          httpStatus: 429,
          status: 'QUOTA_HOLD',
          postId: null,
          publicUrl: null,
          chartAttached: false,
          errorReason: reason,
        };
      }
      mediaQuotaReserved = true;
      await renewLease(job.id);
      imageUrl = (await uploadSquareImage(credential, `smartexit-${payload.publicSignalId}.png`, chart)).uploadedUrl;
      await finalizeSquareQuota('MEDIA', 'SUCCESS', mediaQuotaDate);
      mediaQuotaReserved = false;
      mediaQuotaDate = null;
      await renewLease(job.id);
    }

    const submissionMarked = await markSubmissionStarted(
      job.id,
      config,
      effectiveEventType,
      strategy(job.payload),
      side(job.payload),
      true,
      true,
    );
    if (!submissionMarked) {
      await finalizeSquareQuota('POST', 'RELEASE', postQuotaDate);
      postQuotaReserved = false;
      postQuotaDate = null;
      const reason = 'Publishing blocked before submission (check settings or emergency stop).';
      await releaseLease(job.id, 'AWAITING_APPROVAL', reason, undefined, true);
      return {
        ok: false,
        httpStatus: 409,
        status: 'AWAITING_APPROVAL',
        postId: null,
        publicUrl: null,
        chartAttached: false,
        errorReason: reason,
      };
    }

    postSubmissionStarted = true;
    const result = await publishSquarePost(credential, text, imageUrl);
    postRequestResolved = true;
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
    historyRecorded = true;
    await query(
      `INSERT INTO public.square_audit_logs(admin_user_id,action,details)
       VALUES ($1,'POST_MANUAL_PUBLISHED',$2::JSONB)`,
      [adminId, JSON.stringify({ queueId: job.id, status, postId: result.postId, publicUrl: result.publicUrl })],
    );
    await updateHeartbeat('ONLINE');
    if (result.unknownSubmissionOutcome) {
      await recordNotification('PUBLISH_FAILED', job, payload, 'UNKNOWN_SUBMISSION_OUTCOME');
    } else {
      await recordNotification('PUBLISH_SUCCEEDED', job, payload);
    }
    return {
      ok: true,
      httpStatus: 200,
      status,
      postId: result.postId,
      publicUrl: result.publicUrl,
      chartAttached: Boolean(imageUrl),
      errorReason: reason,
    };
  } catch (error) {
    if (historyRecorded) {
      return {
        ok: true,
        httpStatus: 200,
        status: 'PUBLISHED',
        postId: null,
        publicUrl: null,
        chartAttached: false,
        errorReason: 'Published, but worker heartbeat update failed.',
      };
    }
    const apiError = error instanceof SquareApiError ? error : null;
    const code = apiError?.code ?? 'WORKER_ERROR';
    const unknown = postSubmissionStarted && (
      postRequestResolved
      || apiError === null
      || apiError.status < 400
      || apiError.status >= 500
    );
    if (mediaQuotaReserved && mediaQuotaDate) await finalizeSquareQuota('MEDIA', 'RELEASE', mediaQuotaDate);
    if (postQuotaReserved && postQuotaDate) {
      await finalizeSquareQuota('POST', unknown ? 'UNKNOWN' : 'RELEASE', postQuotaDate);
    }
    const safeReason = unknown
      ? 'Submission outcome is unknown; no automatic retry will be attempted.'
      : apiError
        ? `Square API rejected the request (${code}, HTTP ${apiError.status}).`
        : error instanceof Error
          ? error.message
          : 'Manual publish failed before submission.';
    const nextStatus = unknown
      ? 'UNKNOWN_SUBMISSION_OUTCOME'
      : apiError && (apiError.status === 401 || apiError.status === 403)
        ? 'FAILED'
        : 'RETRY_SCHEDULED';
    const retrySeconds = apiError?.status === 429
      ? Math.max(60, Math.ceil(retryDelay(job.attempt_count) / 1000), apiError.retryAfterSeconds ?? 0)
      : 30;
    await query(
      `UPDATE public.square_post_queue
          SET status=$2,lease_owner=NULL,lease_until=NULL,error_code=$3,error_reason=$4,
              next_attempt_at=CASE WHEN $2='RETRY_SCHEDULED' THEN NOW()+make_interval(secs=>$6) ELSE next_attempt_at END,
              updated_at=NOW()
        WHERE id=$1 AND status='PROCESSING' AND lease_owner=$5`,
      [job.id, nextStatus, code, safeReason, workerId, retrySeconds],
    );
    await updateHeartbeat('DEGRADED', safeReason);
    await recordNotification('PUBLISH_FAILED', job, job.payload as unknown as SquareSignalPayload, code);
    return {
      ok: false,
      httpStatus: apiError?.status === 429 ? 429 : 502,
      status: nextStatus,
      postId: null,
      publicUrl: null,
      chartAttached: false,
      errorReason: safeReason,
    };
  }
}

function waitForNextPollOrWake(delayMs: number): Promise<void> {
  const globalState = globalThis as Record<string, unknown>;
  if (globalState.__smartexitSquareWorkerWakeRequested) {
    globalState.__smartexitSquareWorkerWakeRequested = false;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (globalState.__smartexitSquareWorkerWake === finish) {
        globalState.__smartexitSquareWorkerWake = undefined;
      }
      globalState.__smartexitSquareWorkerWakeRequested = false;
      resolve();
    };
    const timer = setTimeout(finish, delayMs);
    globalState.__smartexitSquareWorkerWake = finish;
  });
}

export async function runSquarePublisherWorker() {
  let lastCleanup = 0;
  let lastHeartbeat = 0;
  while (true) {
    try {
      if (lastHeartbeat === 0 || Date.now() - lastHeartbeat >= 15_000) {
        await updateHeartbeat('ONLINE');
        lastHeartbeat = Date.now();
      }
      if (lastCleanup === 0 || Date.now() - lastCleanup >= 15 * 60_000) {
        try {
          await cleanupExpiredUnpublishedDrafts({ maxAgeHours: 24, batchSize: 500, dryRun: false });
        } catch (cleanupError) {
          console.warn('Square unpublished draft cleanup skipped:', cleanupError instanceof Error ? cleanupError.message : cleanupError);
        }
        lastCleanup = Date.now();
      }
      const processed = await processOneSquareJob();
      await waitForNextPollOrWake(processed ? 50 : 1500);
    } catch (error) {
      const safeReason = 'Publisher worker loop failed; it will retry after a short delay.';
      console.error(safeReason, error);
      try {
        await updateHeartbeat('DEGRADED', safeReason);
        await recordNotification('WORKER_FAILED', undefined, undefined, 'WORKER_LOOP_ERROR');
      } catch (heartbeatError) {
        console.error('Square worker failure status could not be recorded.', heartbeatError);
      }
      await waitForNextPollOrWake(5_000);
    }
  }
}

export async function tickSquareWorker(options: { maxJobs?: number; runCleanup?: boolean } = {}) {
  const maxJobs = Math.max(1, Math.min(20, options.maxJobs ?? 5));
  await updateHeartbeat('ONLINE');
  let processed = 0;
  for (let i = 0; i < maxJobs; i += 1) {
    const didWork = await processOneSquareJob();
    if (!didWork) break;
    processed += 1;
  }
  if (options.runCleanup) {
    try {
      await cleanupExpiredUnpublishedDrafts({ maxAgeHours: 24, batchSize: 500, dryRun: false });
    } catch (cleanupError) {
      console.warn('Square unpublished draft cleanup skipped:', cleanupError instanceof Error ? cleanupError.message : cleanupError);
    }
  }
  return { ok: true, processed };
}

export function ensureSquareWorkerStarted() {
  const globalState = globalThis as Record<string, unknown>;
  globalState.__smartexitSquareKickRunner = ensureSquareWorkerStarted;
  if (globalState.__smartexitSquareWorkerStarted) return;
  globalState.__smartexitSquareWorkerStarted = true;
  void runSquarePublisherWorker();
}
