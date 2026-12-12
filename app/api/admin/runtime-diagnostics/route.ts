import { NextResponse } from 'next/server';
import { AuthError, requireAdmin } from '../../../../lib/auth';
import { createAdminReadLimiter } from '../../../../lib/admin-read-rate-limit';
import { query } from '../../../../lib/db';
import { readPersistedBinanceCooldownSnapshot } from '../../../../lib/binance-rate-limit-db';
import { getWorkerHealthStatus } from '../../../../lib/worker-lease';
import {
  binanceTracker,
  binanceVisionTracker,
  coinapiTracker,
  cryptoDataDownloadTracker,
} from '../../../../lib/market-data/provider-registry';
import { binanceWsKlineEngine } from '../../../../lib/ws-kline-engine';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const allowRead = createAdminReadLimiter();
const STAGING_RENDER_SERVICE_ID = 'srv-dc3ute6q1p3s73cdssl0';
const STAGING_RENDER_BRANCH = 'functional-staging';
const PRODUCTION_NEON_BRANCH_ID = 'br-red-block-bizcjxvp';
const SNAPSHOT_MAX_AGE_SECONDS = 20 * 60;
const CANDLE_MAX_AGE_SECONDS = 16 * 60;

type DatabaseIdentity = {
  provider: 'neon' | 'supabase' | 'postgres';
  host: string;
  database: string;
  value: string;
};

type ScannerFreshness = {
  status: 'ok' | 'warning' | 'unavailable';
  queryStatus: 'ok' | 'unavailable';
  timeframe: '15m';
  snapshotMaxAgeSeconds: number;
  candleMaxAgeSeconds: number;
  eligibleSymbols: number;
  savedSnapshots: number;
  freshSnapshots: number;
  missingSnapshots: number;
  staleSnapshots: number;
  freshCandles: number;
  missingCandleTimestamps: number;
  invalidCandleTimestamps: number;
  staleCandles: number;
  missingSnapshotSymbols: string[];
  missingCandleTimestampSymbols: string[];
  invalidCandleTimestampSymbols: string[];
  staleCandleSymbols: string[];
  latestSnapshotAt: string | null;
  latestCandleCloseAt: string | null;
};

type ScannerFreshnessRow = {
  [column: string]: unknown;
  eligible_symbols: number | null;
  saved_snapshots: number | null;
  fresh_snapshots: number | null;
  missing_snapshots: number | null;
  stale_snapshots: number | null;
  fresh_candles: number | null;
  missing_candle_timestamps: number | null;
  invalid_candle_timestamps: number | null;
  stale_candles: number | null;
  missing_snapshot_symbols: string[] | null;
  missing_candle_timestamp_symbols: string[] | null;
  invalid_candle_timestamp_symbols: string[] | null;
  stale_candle_symbols: string[] | null;
  latest_snapshot_at: string | null;
  latest_candle_close_at: string | null;
};

function getDatabaseIdentity(): DatabaseIdentity | null {
  const connectionString = process.env.SUPABASE_DB_URL ?? process.env.DATABASE_URL;
  if (!connectionString || connectionString.includes('[SENSITIVE]')) return null;

  try {
    const url = new URL(connectionString);
    if (!['postgres:', 'postgresql:'].includes(url.protocol)) return null;
    const database = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
    if (!url.hostname || !database) return null;
    const host = url.hostname.toLowerCase();
    const provider = host.endsWith('.neon.tech')
      ? 'neon'
      : host.endsWith('.supabase.co')
        ? 'supabase'
        : 'postgres';
    return { provider, host, database, value: `${host}/${database}` };
  } catch {
    return null;
  }
}

function getDeploymentIdentity() {
  const rawSha = process.env.RENDER_GIT_COMMIT?.trim() || process.env.VERCEL_GIT_COMMIT_SHA?.trim() || '';
  return {
    sha: /^[a-f0-9]{7,40}$/i.test(rawSha) ? rawSha.toLowerCase() : null,
    branch: process.env.RENDER_GIT_BRANCH?.trim() || process.env.VERCEL_GIT_COMMIT_REF?.trim() || null,
    serviceId: process.env.RENDER_SERVICE_ID?.trim() || null,
    environment: process.env.SMARTEXIT_DEPLOYMENT_ENV?.trim().toLowerCase() || process.env.VERCEL_ENV?.trim().toLowerCase() || null,
  };
}

function isApprovedStagingTarget(identity: DatabaseIdentity | null): boolean {
  const neonBranchId = process.env.SMARTEXIT_STAGING_NEON_BRANCH_ID?.trim();
  return Boolean(
    process.env.RENDER === 'true' &&
    process.env.RENDER_SERVICE_ID === STAGING_RENDER_SERVICE_ID &&
    process.env.RENDER_GIT_BRANCH === STAGING_RENDER_BRANCH &&
    process.env.SMARTEXIT_DEPLOYMENT_ENV?.trim().toLowerCase() === 'staging' &&
    identity &&
    process.env.SMARTEXIT_STAGING_DIAGNOSTICS_DB_IDENTITY?.trim() === identity.value &&
    (identity.provider !== 'neon' || (neonBranchId && neonBranchId !== PRODUCTION_NEON_BRANCH_ID)),
  );
}

function emptyScannerFreshness(
  status: ScannerFreshness['status'],
  queryStatus: ScannerFreshness['queryStatus'] = 'unavailable',
): ScannerFreshness {
  return {
    status,
    queryStatus,
    timeframe: '15m',
    snapshotMaxAgeSeconds: SNAPSHOT_MAX_AGE_SECONDS,
    candleMaxAgeSeconds: CANDLE_MAX_AGE_SECONDS,
    eligibleSymbols: 0,
    savedSnapshots: 0,
    freshSnapshots: 0,
    missingSnapshots: 0,
    staleSnapshots: 0,
    freshCandles: 0,
    missingCandleTimestamps: 0,
    invalidCandleTimestamps: 0,
    staleCandles: 0,
    missingSnapshotSymbols: [],
    missingCandleTimestampSymbols: [],
    invalidCandleTimestampSymbols: [],
    staleCandleSymbols: [],
    latestSnapshotAt: null,
    latestCandleCloseAt: null,
  };
}

async function readScannerFreshness(): Promise<ScannerFreshness> {
  const result = await query<ScannerFreshnessRow>(
    `WITH eligible AS (
      SELECT coin.symbol, snapshot.scanned_at, snapshot.candidate_json
         FROM public.scanner_coin_configs coin
         LEFT JOIN public.scanner_candidate_snapshots snapshot
           ON snapshot.exchange = coin.exchange
          AND snapshot.symbol = coin.symbol
          AND snapshot.timeframe = '15m'
        WHERE coin.exchange = 'BINANCE' AND coin.quote_asset = 'USDT'
          AND coin.contract_type = 'PERPETUAL' AND coin.trading_status = 'TRADING'
          AND coin.is_enabled AND coin.symbol = coin.base_asset || 'USDT'
          AND LENGTH(coin.base_asset) BETWEEN 1 AND 20
     ), observations AS (
       SELECT symbol, scanned_at, candidate_json,
              CASE WHEN pg_input_is_valid(candidate_json->>'lastCandleCloseAt', 'timestamptz')
                   THEN (candidate_json->>'lastCandleCloseAt')::timestamptz END AS candle_at
         FROM eligible
     )
     SELECT
       COUNT(*)::int AS eligible_symbols,
       COUNT(scanned_at)::int AS saved_snapshots,
       COUNT(*) FILTER (
         WHERE scanned_at >= statement_timestamp() - $1 * INTERVAL '1 second'
           AND scanned_at <= statement_timestamp()
       )::int AS fresh_snapshots,
       COUNT(*) FILTER (WHERE scanned_at IS NULL)::int AS missing_snapshots,
       COUNT(*) FILTER (
         WHERE scanned_at IS NOT NULL AND (
           scanned_at < statement_timestamp() - $1 * INTERVAL '1 second'
           OR scanned_at > statement_timestamp()
         )
       )::int AS stale_snapshots,
       COUNT(*) FILTER (
         WHERE candle_at >= statement_timestamp() - $2 * INTERVAL '1 second'
           AND candle_at <= statement_timestamp()
           AND candle_at <= scanned_at
       )::int AS fresh_candles,
       COUNT(*) FILTER (WHERE candidate_json->>'lastCandleCloseAt' IS NULL)::int AS missing_candle_timestamps,
       COUNT(*) FILTER (
         WHERE candidate_json->>'lastCandleCloseAt' IS NOT NULL AND candle_at IS NULL
       )::int AS invalid_candle_timestamps,
       COUNT(*) FILTER (
         WHERE candle_at IS NOT NULL AND (
           candle_at < statement_timestamp() - $2 * INTERVAL '1 second'
           OR candle_at > statement_timestamp()
           OR candle_at > scanned_at
         )
       )::int AS stale_candles,
       COALESCE(ARRAY_AGG(DISTINCT symbol ORDER BY symbol) FILTER (WHERE scanned_at IS NULL), ARRAY[]::TEXT[]) AS missing_snapshot_symbols,
       COALESCE(ARRAY_AGG(DISTINCT symbol ORDER BY symbol) FILTER (WHERE candidate_json->>'lastCandleCloseAt' IS NULL), ARRAY[]::TEXT[]) AS missing_candle_timestamp_symbols,
       COALESCE(ARRAY_AGG(DISTINCT symbol ORDER BY symbol) FILTER (
         WHERE candidate_json->>'lastCandleCloseAt' IS NOT NULL AND candle_at IS NULL
       ), ARRAY[]::TEXT[]) AS invalid_candle_timestamp_symbols,
       COALESCE(ARRAY_AGG(DISTINCT symbol ORDER BY symbol) FILTER (
         WHERE candle_at IS NOT NULL AND (
           candle_at < statement_timestamp() - $2 * INTERVAL '1 second'
           OR candle_at > statement_timestamp()
           OR candle_at > scanned_at
         )
       ), ARRAY[]::TEXT[]) AS stale_candle_symbols,
       MAX(scanned_at)::text AS latest_snapshot_at,
       MAX(candle_at)::text AS latest_candle_close_at
       FROM observations`,
    [SNAPSHOT_MAX_AGE_SECONDS, CANDLE_MAX_AGE_SECONDS],
  );
  const row = result.rows[0];
  if (!row) return emptyScannerFreshness('unavailable');

  const eligibleSymbols = Number(row.eligible_symbols ?? 0);
  const savedSnapshots = Number(row.saved_snapshots ?? 0);
  const freshSnapshots = Number(row.fresh_snapshots ?? 0);
  const missingSnapshots = Number(row.missing_snapshots ?? 0);
  const staleSnapshots = Number(row.stale_snapshots ?? 0);
  const freshCandles = Number(row.fresh_candles ?? 0);
  const missingCandleTimestamps = Number(row.missing_candle_timestamps ?? 0);
  const invalidCandleTimestamps = Number(row.invalid_candle_timestamps ?? 0);
  const staleCandles = Number(row.stale_candles ?? 0);
  const missingSnapshotSymbols = Array.isArray(row.missing_snapshot_symbols) ? row.missing_snapshot_symbols : [];
  const missingCandleTimestampSymbols = Array.isArray(row.missing_candle_timestamp_symbols)
    ? row.missing_candle_timestamp_symbols
    : [];
  const invalidCandleTimestampSymbols = Array.isArray(row.invalid_candle_timestamp_symbols)
    ? row.invalid_candle_timestamp_symbols
    : [];
  const staleCandleSymbols = Array.isArray(row.stale_candle_symbols) ? row.stale_candle_symbols : [];
  const status: ScannerFreshness['status'] = eligibleSymbols === 0
    ? 'unavailable'
    : missingSnapshots > 0 ||
      staleSnapshots > 0 ||
      missingCandleTimestamps > 0 ||
      invalidCandleTimestamps > 0 ||
      staleCandles > 0
      ? 'warning'
      : 'ok';
  return {
    status,
    queryStatus: 'ok',
    timeframe: '15m',
    snapshotMaxAgeSeconds: SNAPSHOT_MAX_AGE_SECONDS,
    candleMaxAgeSeconds: CANDLE_MAX_AGE_SECONDS,
    eligibleSymbols,
    savedSnapshots,
    freshSnapshots,
    missingSnapshots,
    staleSnapshots,
    freshCandles,
    missingCandleTimestamps,
    invalidCandleTimestamps,
    staleCandles,
    missingSnapshotSymbols,
    missingCandleTimestampSymbols,
    invalidCandleTimestampSymbols,
    staleCandleSymbols,
    latestSnapshotAt: row.latest_snapshot_at,
    latestCandleCloseAt: row.latest_candle_close_at,
  };
}

function getProviderHealth(now: number) {
  return [binanceTracker, coinapiTracker, cryptoDataDownloadTracker, binanceVisionTracker].map((tracker) => {
    const snapshot = tracker.peekSnapshot(now);
    return {
      id: snapshot.id,
      enabled: snapshot.enabled,
      configured: snapshot.configured,
      circuitState: snapshot.circuitState,
      cooldownUntil: snapshot.cooldownUntil,
      consecutiveFailures: snapshot.consecutiveFailures,
      lastSuccessAt: snapshot.lastSuccessAt,
      lastErrorAt: snapshot.lastErrorAt,
      errorPresent: Boolean(snapshot.lastErrorSanitized),
      quota: snapshot.quota,
      capabilities: snapshot.capabilities,
    };
  });
}

async function readSystemWatchdogState(): Promise<Record<string, unknown> | null> {
  try {
    const result = await query<{ value_json: Record<string, unknown> }>(
      'SELECT value_json FROM public.app_settings WHERE key = $1 LIMIT 1',
      ['system_watchdog_state'],
    );
    return result.rows[0]?.value_json ?? null;
  } catch {
    return null;
  }
}

function noStoreHeaders() {
  return { 'Cache-Control': 'no-store' };
}

export async function GET() {
  try {
    const admin = await requireAdmin();
    if (!allowRead(admin.id)) {
      return NextResponse.json({ error: 'Too many diagnostics requests. Wait a minute and retry.' }, {
        status: 429,
        headers: noStoreHeaders(),
      });
    }

    const deployment = getDeploymentIdentity();
    const databaseIdentity = getDatabaseIdentity();
    if (!databaseIdentity || !isApprovedStagingTarget(databaseIdentity)) {
      return NextResponse.json({
        error: 'Runtime diagnostics are blocked until the exact Staging Render service and database identity are approved.',
        data: {
          checkedAt: new Date().toISOString(),
          deployment,
          database: {
            provider: databaseIdentity?.provider ?? null,
            host: databaseIdentity?.host ?? null,
            name: databaseIdentity?.database ?? null,
            identityApproved: false,
          },
        },
      }, { status: 409, headers: noStoreHeaders() });
    }

    const checkedAt = new Date().toISOString();
    const now = Date.now();
    const [scannerFreshness, workerResult, persistedCooldown, watchdogState] = await Promise.all([
      readScannerFreshness().catch(() => emptyScannerFreshness('unavailable')),
      getWorkerHealthStatus().catch(() => null),
      readPersistedBinanceCooldownSnapshot(now).catch(() => null),
      readSystemWatchdogState(),
    ]);
    const wsHealth = binanceWsKlineEngine.getHealth(now);
    const worker = workerResult
      ? {
          status: workerResult.status,
          source: workerResult.source,
          checkedAt: workerResult.checkedAt,
          leaseStatus: workerResult.lease?.status ?? null,
          heartbeatAt: workerResult.lease?.heartbeatAt ?? null,
          lastSuccessfulScanAt: workerResult.lease?.lastSuccessfulScanAt ?? null,
          safeMode: workerResult.lease?.safeMode ?? null,
          executionStatus: workerResult.lease?.exchangeExecutionStatus ?? null,
        }
      : { status: 'UNAVAILABLE', source: 'NONE', checkedAt, leaseStatus: null, heartbeatAt: null, lastSuccessfulScanAt: null, safeMode: null, executionStatus: null };

    return NextResponse.json({
      data: {
        checkedAt,
        deployment,
        database: {
          provider: databaseIdentity.provider,
          host: databaseIdentity.host,
          name: databaseIdentity.database,
          identityApproved: true,
          accessMode: 'read-only',
          queryStatus: scannerFreshness.queryStatus === 'ok' && persistedCooldown
            ? 'ok'
            : scannerFreshness.queryStatus === 'unavailable' && !persistedCooldown
              ? 'unavailable'
              : 'partial',
        },
        scannerFreshness,
        worker,
        watchdog: watchdogState ?? {
          checkedAt: null,
          scannerFresh: false,
          workerStatus: 'UNKNOWN',
          recoveryAttempted: false,
          recoverySucceeded: false,
          incidentCount: 0,
        },
        marketData: {
          source: 'in-process health snapshots; no provider requests made',
          persistedBinanceCooldown: persistedCooldown ?? { status: 'unavailable' },
          webSocket: {
            state: wsHealth.state,
            activeConnections: wsHealth.activeConnections,
            subscribedStreams: wsHealth.subscribedStreams,
            lastMessageAt: wsHealth.lastMessageAt,
            closedCandlesReceived: wsHealth.closedCandlesReceived,
            reconnectCount: wsHealth.reconnectCount,
            errorPresent: Boolean(wsHealth.error),
          },
          providers: getProviderHealth(now),
        },
      },
    }, { headers: noStoreHeaders() });
  } catch (error) {
    const message = error instanceof AuthError ? error.message : 'Runtime diagnostics could not be completed.';
    const status = error instanceof AuthError ? error.status : 503;
    return NextResponse.json({ error: message }, { status, headers: noStoreHeaders() });
  }
}
