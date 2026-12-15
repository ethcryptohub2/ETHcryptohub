import { NextRequest, NextResponse } from 'next/server';
import { acquireExecutionLock, releaseExecutionLock } from '../../../../lib/scanner-lock';
import { isBackgroundScannerEnabled, triggerCoordinatedV2Scan } from '../../../../lib/scanner-scheduler';
import { ensureBinanceCooldownHydrated } from '../../../../lib/binance-rate-limit-db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

const CRON_STATE_KEY = 'scanner_cron_state';

type CronRunRecord = {
  cycleId: string | null;
  cron: string;
  scheduledAt: string;
  completedAt: string;
  status: string;
  successfulCount: number;
  failedCount: number;
  skippedCount: number;
  newSignals: number;
  durationMs: number;
  deduplicated: boolean;
  error: string | null;
};

async function recordCronRun(run: CronRunRecord): Promise<void> {
  try {
    const { authQuery } = await import('../../../../lib/db');
    const existingRes = await authQuery<{ value_json: { runCount?: number; recentRuns?: CronRunRecord[] } }>(
      `SELECT value_json FROM public.app_settings WHERE key = $1 LIMIT 1`,
      [CRON_STATE_KEY],
    );
    const prev = existingRes.rows[0]?.value_json ?? {};
    const runCount = Number(prev.runCount ?? 0) + 1;
    const recentRuns = [run, ...(Array.isArray(prev.recentRuns) ? prev.recentRuns : [])].slice(0, 10);
    const nextState = {
      cron: run.cron,
      runCount,
      lastScheduledAt: run.scheduledAt,
      lastCompletedAt: run.completedAt,
      lastCycleId: run.cycleId,
      lastStatus: run.status,
      successfulCount: run.successfulCount,
      failedCount: run.failedCount,
      newSignals: run.newSignals,
      lastError: run.error,
      recentRuns,
    };
    await authQuery(
      `INSERT INTO public.app_settings (key, value_json, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = NOW()`,
      [CRON_STATE_KEY, JSON.stringify(nextState)],
    );
  } catch (error) {
    console.warn('[ScannerCron] Failed to persist cron run state:', error instanceof Error ? error.message : error);
  }
}

export async function POST(request: NextRequest) {
  const internalSource = request.headers.get('x-smartexit-internal-cron');
  const cronExpr = request.headers.get('x-smartexit-cron');
  if (internalSource !== 'cloudflare-worker' || !cronExpr) {
    return NextResponse.json({ error: 'FORBIDDEN' }, { status: 403 });
  }

  if (!isBackgroundScannerEnabled()) {
    return NextResponse.json({ ok: false, disabled: true, reason: 'DISABLE_BACKGROUND_SCANNER=true' });
  }

  const startedMs = Date.now();
  const scheduledTimeRaw = Number(request.headers.get('x-smartexit-cron-time'));
  const scheduledAt = Number.isFinite(scheduledTimeRaw) && scheduledTimeRaw > 0
    ? new Date(scheduledTimeRaw).toISOString()
    : new Date(startedMs).toISOString();

  await ensureBinanceCooldownHydrated(startedMs);
  const lock = await acquireExecutionLock({ now: startedMs });
  if (!lock.acquired) {
    const skippedRun: CronRunRecord = {
      cycleId: null,
      cron: cronExpr,
      scheduledAt,
      completedAt: new Date().toISOString(),
      status: 'SKIPPED_LOCKED',
      successfulCount: 0,
      failedCount: 0,
      skippedCount: 0,
      newSignals: 0,
      durationMs: Date.now() - startedMs,
      deduplicated: true,
      error: null,
    };
    await recordCronRun(skippedRun);
    return NextResponse.json({ ok: true, skipped: true, reason: 'LOCK_HELD' });
  }

  let lockResult: unknown = null;
  try {
    const { state, deduplicated } = await triggerCoordinatedV2Scan({
      timeframe: '15m',
      deliverNotifications: true,
    });
    const completedAt = state.completedAt ?? new Date().toISOString();
    const runRecord: CronRunRecord = {
      cycleId: state.cycleId,
      cron: cronExpr,
      scheduledAt,
      completedAt,
      status: state.state,
      successfulCount: state.successfulCount,
      failedCount: state.failedCount,
      skippedCount: state.skippedCount,
      newSignals: state.newSignals,
      durationMs: state.durationMs ?? (Date.now() - startedMs),
      deduplicated,
      error: null,
    };
    lockResult = runRecord;
    await recordCronRun(runRecord);
    return NextResponse.json({ ok: true, data: runRecord });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Scheduled scan failed.';
    const failedRun: CronRunRecord = {
      cycleId: null,
      cron: cronExpr,
      scheduledAt,
      completedAt: new Date().toISOString(),
      status: 'ERROR',
      successfulCount: 0,
      failedCount: 0,
      skippedCount: 0,
      newSignals: 0,
      durationMs: Date.now() - startedMs,
      deduplicated: false,
      error: message,
    };
    lockResult = failedRun;
    await recordCronRun(failedRun);
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  } finally {
    await releaseExecutionLock(lock.ownerId, lockResult);
  }
}
