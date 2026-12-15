import { NextRequest, NextResponse } from 'next/server';
import { AuthError } from '../../../../lib/auth';
import { requirePremiumUser, SubscriptionError } from '../../../../lib/subscriptions';
import { getScannerConfiguration, SignalScanError } from '../../../../lib/signal-scan';
import { runHighRiskScalpingScan } from '../../../../lib/high-risk-scalping';
import { getAiHubSupervisorTelemetrySnapshot } from '../../../../lib/ai-hub-signal-supervisor';
import { binanceRateLimiter } from '../../../../lib/binance-rate-limit';
import { ensureBinanceCooldownHydrated } from '../../../../lib/binance-rate-limit-db';
import { forwardRequestToBackend, shouldForwardToBackend } from '../../../../lib/backend-proxy';
import { triggerCoordinatedV2Scan } from '../../../../lib/scanner-scheduler';
import { acquireExecutionLock, releaseExecutionLock } from '../../../../lib/scanner-lock';
import { guardedPost } from '../../../../lib/http';
import { z } from 'zod';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

const scanRequestSchema = z.object({
  timeframe: z.enum(['5m', '15m', '1h', '4h']).default('15m'),
  strategy: z.enum(['STANDARD', 'HIGH_RISK']).default('STANDARD'),
  limit: z.coerce.number().int().min(1).max(100).optional(),
}).strict();

const noStore = { 'Cache-Control': 'no-store' };

export async function POST(request: NextRequest) {
  const csrfBlocked = guardedPost(request);
  if (csrfBlocked) return csrfBlocked;

  try {
    await requirePremiumUser({ reconcile: false });
  } catch (error) {
    return NextResponse.json(
      {
        error: error instanceof AuthError || error instanceof SubscriptionError ? error.message : 'Scanner access could not be verified. Try again.',
        ...(error instanceof SubscriptionError ? { code: error.code } : {}),
      },
      { status: error instanceof AuthError || error instanceof SubscriptionError ? error.status : 403, headers: noStore },
    );
  }

  let body: unknown = {};
  try {
    const text = await request.text();
    if (text.trim().length > 0) {
      body = JSON.parse(text);
    }
  } catch {
    return NextResponse.json({ error: 'Invalid JSON request payload.' }, { status: 400, headers: noStore });
  }

  const parsed = scanRequestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid scan options. Choose a supported timeframe and strategy.' },
      { status: 422, headers: noStore },
    );
  }

  const { timeframe, strategy } = parsed.data;

  if (shouldForwardToBackend()) {
    try {
      const forwarded = await forwardRequestToBackend(request, '/api/scanner/scan', {
        method: 'POST',
        bodyText: JSON.stringify(parsed.data),
        timeoutMs: 28_000,
      });
      if (forwarded) return forwarded;
    } catch {
      // Fall through to local scanner execution on upstream proxy timeout/error
    }
  }

  await ensureBinanceCooldownHydrated();
  const lockStatus = await acquireExecutionLock();
  if (!lockStatus.acquired) {
    if (lockStatus.lastResult) {
      return NextResponse.json({
        ok: true,
        deduplicated: true,
        data: lockStatus.lastResult,
      }, { headers: noStore });
    }
    return NextResponse.json({
      ok: false,
      error: 'A scanner cycle is currently in progress. Please wait for the current batch to complete.',
      inFlight: true,
    }, { status: 429, headers: noStore });
  }

  let lockReleaseResult: unknown = null;
  try {
    if (strategy === 'HIGH_RISK') {
      const scanStart = Date.now();
      const result = await runHighRiskScalpingScan(globalThis.fetch, scanStart, { deliverNotifications: false });
      const durationMs = Date.now() - scanStart;
      const responseData = {
        strategy: 'HIGH_RISK' as const,
        enabled: result.enabled,
        scannedCount: result.scanned,
        createdSignals: result.created,
        failedCount: result.failed,
        batchSize: result.batchSize,
        enabledPairs: result.enabledPairs,
        timeframes: result.timeframes,
        completedAt: result.scannedAt,
        durationMs,
      };
      lockReleaseResult = responseData;
      return NextResponse.json({
        ok: true,
        data: responseData,
      }, { headers: noStore });
    }

    // Hybrid Parallel V2 Coordinated Full-Market Scan
    const { state: v2State, deduplicated } = await triggerCoordinatedV2Scan({
      timeframe,
      deliverNotifications: true,
    });

    if (v2State.state === 'RATE_LIMIT_COOLDOWN' && v2State.cooldownUntil) {
      lockReleaseResult = { state: v2State.state, cooldownUntil: v2State.cooldownUntil };
      return NextResponse.json({
        ok: false,
        cooldown: true,
        cooldownUntil: v2State.cooldownUntil,
        circuitBreaker: binanceRateLimiter.getStatus(),
        v2State,
        error: 'Market data temporarily unavailable. Automatic recovery in progress.',
      }, { status: 429, headers: noStore });
    }

    const responseData = {
      strategy: 'STANDARD' as const,
      version: v2State.version,
      timeframe: v2State.timeframe,
      scannerStatus: v2State.state,
      provider: v2State.cooldownUntil ? null : (v2State.standardStatus === 'ACTIVE' ? 'ALT_SHADOW_PUBLIC_CEX' : 'BINANCE'),
      scannedCount: v2State.successfulCount + v2State.failedCount,
      successfulCount: v2State.successfulCount,
      failedCount: v2State.failedCount,
      skippedCount: v2State.skippedCount,
      qualifiedCount: v2State.qualifiedCount,
      newSignals: v2State.newSignals,
      deduplicatedSignals: v2State.deduplicatedSignals,
      enabledCoins: v2State.totalEligible,
      batchSize: 32,
      cycleId: v2State.cycleId,
      totalBatches: v2State.totalBatches,
      batchIndex: v2State.completedBatches,
      completedBatches: v2State.completedBatches,
      activeWorkers: v2State.activeWorkers,
      coveragePercent: v2State.coveragePercent,
      scannedAt: v2State.completedAt ?? new Date().toISOString(),
      startedAt: v2State.startedAt,
      completedAt: v2State.completedAt,
      durationMs: v2State.durationMs ?? 0,
      aiHubTelemetry: getAiHubSupervisorTelemetrySnapshot(),
      circuitBreaker: binanceRateLimiter.getStatus(),
      v2State,
    };
    lockReleaseResult = {
      strategy: responseData.strategy,
      cycleId: responseData.cycleId,
      scannerStatus: responseData.scannerStatus,
      successfulCount: responseData.successfulCount,
      failedCount: responseData.failedCount,
      completedAt: responseData.completedAt,
    };

    return NextResponse.json({
      ok: true,
      deduplicated,
      data: responseData,
    }, { headers: noStore });
  } catch (error) {
    console.error('On-demand scan error:', error);
    const message = error instanceof SignalScanError
      ? error.message
      : error instanceof Error
        ? error.message
        : 'Scan cycle encountered an unexpected error.';
    return NextResponse.json({ error: message }, { status: 500, headers: noStore });
  } finally {
    await releaseExecutionLock(lockStatus.ownerId, lockReleaseResult);
  }
}

export async function GET() {
  try {
    await requirePremiumUser({ reconcile: false });
    const config = await getScannerConfiguration();
    const { getScannerSyncState } = await import('../../../../lib/scanner-coins');
    const syncState = await getScannerSyncState();
    return NextResponse.json({
      ok: true,
      data: {
        configuration: config,
        syncState,
      },
    }, { headers: noStore });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Scanner info unavailable.' },
      { status: 503, headers: noStore },
    );
  }
}
