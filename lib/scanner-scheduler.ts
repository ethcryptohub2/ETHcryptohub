import { randomUUID } from 'node:crypto';
import os from 'node:os';
import type { QueryResultRow } from 'pg';
import { tradingExecutionGate } from './binance-futures';
import { binanceRateLimiter, BinanceCooldownError } from './binance-rate-limit';
import { ensureBinanceCooldownHydrated } from './binance-rate-limit-db';
import { sharedCandleCache, type CachedCandle } from './candle-cache';
import {
  fetchAlternativePublicCandles,
  fetchHubCandlesWithBackup,
  type MarketDataProviderDiagnostic,
} from './market-data-hub-client';
import {
  analyzeHighRiskScalpingSetup,
  getHighRiskScalpingSettings,
  insertHighRiskSignal,
} from './high-risk-scalping';
import {
  getAiHubHighRiskSignalId,
  requestAiHubHighRiskSignalAdvisories,
} from './ai-hub-signal-supervisor';
import { authPool as pool } from './db';
import { getStoredMarketDataSettings, resolveCoinApiKey } from './market-data/settings';
import { syncProviderTrackersWithConfig, fetchCandlesWithFailover } from './market-data/provider-manager';
import { coinapiTracker } from './market-data/provider-registry';
import type { FuturesMarketSnapshot, FuturesMarketsProvider } from '../smartexit/apps/api/src/services/binance-futures-markets';
import { runHybridParallelWorkPool, type ScannerV2LifecycleState } from './hybrid-scanner-v2';
import { loadMarketResearchProvider } from './market-research-settings';
import {
  flushSignalNotifications,
  getNotificationSystemSettings,
  persistSignalScan,
  processSignalLifecycle,
} from './notifications';
import { describeScannerCandidateProvenance, normalizeMarketDataProvider } from './scanner-provenance';
import { isCanonicalUsdtPerpetualSymbol } from './market-data/alternative-instruments';
import { normalizeSignalSymbol } from './signal-quality-supervisor';
import { recordDiagnosticEvent, setDiagnosticCorrelation } from './system-diagnostics';
import { installSystemDiagnosticPersistence } from './system-diagnostics-store';
import { triggerImmediateSquarePublishForSignals } from './social-automation/instant-publish';
import {
  getEnabledFailoverScannerSymbols,
  getEnabledScannerSymbols,
  getScannerSyncState,
  saveScannerCandidates,
  syncBinanceScannerUniverse,
} from './scanner-coins';
import { binanceWsKlineEngine } from './ws-kline-engine';
import { readFreshBridgeCandles } from './binance-bridge-store';
import { BinanceFuturesMarketsService, BinanceMarketDataError } from '../smartexit/apps/api/src/services/binance-futures-markets';
import {
  BinanceMarketScannerService,
  recommendedMaxAgeSeconds,
  type ScannerConfiguration,
} from '../smartexit/apps/api/src/services/market-scanner';
import { summarizeScannerError } from './scanner-error-summary';

export const FULL_SCAN_INTERVAL_MS = 300_000; // 5 minutes

export function executionSideEffectsForPersistedSignals(
  executableSignalIds: readonly string[],
  failoverActive: boolean,
): { squareSignalIds: string[]; demoSignalIds: string[] } {
  const squareSignalIds = [...executableSignalIds];
  return {
    squareSignalIds,
    demoSignalIds: failoverActive ? [] : squareSignalIds,
  };
}

export function selectScannerCycleSymbols(
  orderedSymbols: readonly string[],
  previousCursor: number,
  options: { failoverActive: boolean; maxSymbolsThisCycle: number; allowFullBatch?: boolean },
): { cycleSymbols: string[]; nextCursor: number } {
  const length = orderedSymbols.length;
  const startCursor = length > 0 && Number.isFinite(previousCursor) && previousCursor >= 0
    ? previousCursor % length
    : 0;
  if (!options.failoverActive) {
    const rotatedSymbols = startCursor > 0
      ? [...orderedSymbols.slice(startCursor), ...orderedSymbols.slice(0, startCursor)]
      : [...orderedSymbols];
    return {
      cycleSymbols: rotatedSymbols,
      nextCursor: length > 0 ? (startCursor + rotatedSymbols.length) % length : 0,
    };
  }
  const remaining = orderedSymbols.slice(startCursor);
  const cap = options.allowFullBatch ? options.maxSymbolsThisCycle : Math.min(options.maxSymbolsThisCycle, 6);
  const take = Math.min(cap, remaining.length);
  const cycleSymbols = remaining.slice(0, take);
  const nextCursor = length > 0 && startCursor + cycleSymbols.length < length
    ? startCursor + cycleSymbols.length
    : 0;
  return { cycleSymbols, nextCursor };
}

export function scannerCycleStateAfterRotation(
  workState: ScannerV2LifecycleState,
  failoverActive: boolean,
  nextCursor: number,
  scannedCount: number,
): ScannerV2LifecycleState {
  if (failoverActive && workState === 'COMPLETED' && !(nextCursor === 0 && scannedCount > 0)) {
    return 'PARTIAL';
  }
  return workState;
}
export const DEFAULT_V2_BATCH_SIZE = 32;
export function resolveScannerConcurrency(value: string | undefined): number {
  if (value === '2' || value === '4' || value === '6') {
    return Number(value);
  }
  return 2;
}

export const DEFAULT_V2_CONCURRENCY = resolveScannerConcurrency(
  process.env.SMARTEXIT_SCANNER_CONCURRENCY,
);
export function resolveScannerFailoverPolicy(scannerConcurrency: number): {
  totalTimeoutMs: number;
  prefetchConcurrency: number;
} {
  const concurrency = Number.isFinite(scannerConcurrency)
    ? Math.max(1, Math.floor(scannerConcurrency))
    : DEFAULT_V2_CONCURRENCY;
  return {
    totalTimeoutMs: Math.max(4_000, Math.min(12_000, Math.floor(24_000 / concurrency))),
    prefetchConcurrency: Math.max(2, Math.floor(8 / concurrency)),
  };
}

export function isBackgroundScannerEnabled(): boolean {
  return process.env.VERCEL !== '1' && process.env.DISABLE_BACKGROUND_SCANNER !== 'true';
}

async function fetchScannerFailoverCandles(
  symbol: string,
  timeframe: ScannerConfiguration['timeframe'],
  limit = 210,
  reportStage?: (stage: string) => void,
  timeoutMs = 8_000,
  onProviderDiagnostic?: (diagnostic: MarketDataProviderDiagnostic) => void,
): Promise<{ candles: CachedCandle[]; provider: string } | null> {
  if (!isCanonicalUsdtPerpetualSymbol(symbol)) {
    onProviderDiagnostic?.({ provider: 'failover_universe', outcome: 'unsupported' });
    return null;
  }
  reportStage?.('cache-check');
  const now = Date.now();
  const maxAgeMs = recommendedMaxAgeSeconds(timeframe) * 1000;
  const bridgeData = await readFreshBridgeCandles(symbol, timeframe, limit, now, maxAgeMs);
  if (bridgeData && bridgeData.candles.length >= Math.min(210, limit)) {
    return { candles: bridgeData.candles, provider: 'BINANCE_USDM_BRIDGE' };
  }
  const wsCandles = binanceWsKlineEngine.getClosedCandles(symbol, timeframe, limit, now, maxAgeMs);
  if (wsCandles.length >= Math.min(210, limit)) {
    return { candles: wsCandles.slice(-limit), provider: 'BINANCE_USDM_WS' };
  }
  const circuitState = binanceRateLimiter.getStatus(now).state;
  const cachedProviders = circuitState === 'OPEN'
    ? ['BYBIT_PUBLIC', 'OKX_PUBLIC', 'GATEIO_PUBLIC', 'COINAPI']
    : ['BINANCE', 'BYBIT_PUBLIC', 'OKX_PUBLIC', 'GATEIO_PUBLIC', 'COINAPI'];
  for (const provider of cachedProviders) {
    const cached = sharedCandleCache.assess(provider, symbol, timeframe, now, false);
    const latestCached = cached.candles.at(-1);
    if (
      (cached.status === 'FRESH_LIVE' || cached.status === 'VALID_CACHED') &&
      cached.candles.length >= Math.min(210, limit) &&
      !cached.hasGaps &&
      latestCached &&
      latestCached.closeTime < now &&
      now - latestCached.closeTime <= maxAgeMs
    ) {
      return { candles: cached.candles.slice(-limit), provider };
    }
  }

  const deadline = Date.now() + timeoutMs;
  const alternativeBudget = Math.max(1, Math.floor(timeoutMs * 0.65));
  reportStage?.('alternative-public-provider');
  const alternative = await fetchAlternativePublicCandles(
    symbol,
    timeframe,
    limit,
    fetch,
    alternativeBudget,
    (provider) => reportStage?.(`alternative-${provider}:instrument-discovery-or-candles`),
    onProviderDiagnostic,
  );
  if (alternative?.candles.length) return { candles: alternative.candles, provider: alternative.provider };

  const hubBudget = deadline - Date.now();
  if (hubBudget <= 0) {
    onProviderDiagnostic?.({ provider: 'MARKET_DATA_HUB', outcome: 'timeout' });
    return null;
  }
  reportStage?.('market-data-hub');
  const hub = await fetchHubCandlesWithBackup(
    symbol,
    timeframe,
    limit,
    undefined,
    {
      forceRefresh: true,
      timeoutMs: hubBudget,
      onEndpointAttempt: (source) => reportStage?.(`hub-${source}`),
      onProviderDiagnostic,
    },
  );
  return hub?.candles?.length ? { candles: hub.candles, provider: hub.provider } : null;
}
const SCANNER_V2_STATE_KEY = 'scanner_v2_state';
const SCANNER_V2_LOCK_KEY = 'scanner_v2_lock';
const SCANNER_SYMBOL_DIAGNOSTICS_KEY = 'scanner_symbol_diagnostics';
const COINAPI_QUOTA_KEY = 'coinapi_daily_quota';

export interface ScannerSymbolDiagnostic {
  symbol: string;
  cycleId: string;
  provider: string;
  httpStatus: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  retryCount: number;
  cooldownState: string;
  candleValidationResult: 'VALID' | 'DATA_UNAVAILABLE' | 'INVALID_CANDLES' | 'TIMEOUT' | 'UNSUPPORTED';
  durationMs: number;
  finalOutcome: 'READY' | 'WAIT' | 'FAILED' | 'SKIPPED';
  recordedAt: string;
}
const LOCK_TTL_MS = 60_000; // 60s bounded lease so Worker crashes/timeouts recover promptly
const AUTOMATION_TICK_INTERVAL_MS = 45_000;
const globalForScheduler = globalThis as typeof globalThis & {
  __smartexitInstanceOwnerId?: string;
  __smartexitActiveCyclePromise?: Promise<ScannerV2PersistedState> | null;
  __smartexitSchedulerTimer?: ReturnType<typeof setInterval> | null;
  __smartexitAutomationTimer?: ReturnType<typeof setInterval> | null;
  __smartexitAutomationBusy?: boolean;
  __smartexitAutomationTickCount?: number;
  __smartexitAutomationFailures?: number;
  __smartexitAutomationLastError?: string | null;
  __smartexitAutomationSignalsBound?: boolean;
};
const INSTANCE_OWNER_ID = globalForScheduler.__smartexitInstanceOwnerId ??= randomUUID();

async function hydrateCoinApiQuotaFromDb(): Promise<void> {
  const res = await safeDbQuery<{ value_json: { dailyUsed?: number; dailyWindowStart?: number } }>(
    `SELECT value_json FROM public.app_settings WHERE key = $1 LIMIT 1`,
    [COINAPI_QUOTA_KEY],
  );
  const row = res.rows[0]?.value_json;
  if (row && typeof row.dailyUsed === 'number' && typeof row.dailyWindowStart === 'number') {
    coinapiTracker.hydrateQuotaState(row.dailyUsed, row.dailyWindowStart);
  }
}

async function persistCoinApiQuotaToDb(): Promise<void> {
  const state = coinapiTracker.exportQuotaState();
  await safeDbQuery(
    `INSERT INTO public.app_settings (key, value_json, updated_at)
     VALUES ($1, $2::jsonb, NOW())
     ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = NOW()`,
    [COINAPI_QUOTA_KEY, JSON.stringify(state)],
  );
}

async function acquireGlobalV2Lock(now = Date.now()): Promise<boolean> {
  try {
    const res = await safeDbQuery<{ value_json: { ownerId: string; leaseUntil: number; startedAt?: string; heartbeatAt?: number } }>(
      `INSERT INTO public.app_settings (key, value_json, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE
         SET value_json = EXCLUDED.value_json, updated_at = NOW()
       WHERE (public.app_settings.value_json->>'leaseUntil')::bigint < $3
          OR public.app_settings.value_json->>'ownerId' = $4
       RETURNING value_json`,
      [
        SCANNER_V2_LOCK_KEY,
        JSON.stringify({
          ownerId: INSTANCE_OWNER_ID,
          startedAt: new Date(now).toISOString(),
          heartbeatAt: now,
          leaseUntil: now + LOCK_TTL_MS,
        }),
        now,
        INSTANCE_OWNER_ID,
      ],
    );
    return res.rows.length > 0;
  } catch {
    return false;
  }
}

async function renewGlobalV2Lock(now = Date.now()): Promise<boolean> {
  try {
    const res = await safeDbQuery<{ key: string }>(
      `UPDATE public.app_settings
       SET value_json = value_json || jsonb_build_object('heartbeatAt', $3::bigint, 'leaseUntil', $4::bigint),
           updated_at = NOW()
       WHERE key = $1
         AND value_json->>'ownerId' = $2
       RETURNING key`,
      [SCANNER_V2_LOCK_KEY, INSTANCE_OWNER_ID, now, now + LOCK_TTL_MS],
    );
    return res.rows.length > 0;
  } catch {
    return false;
  }
}

async function releaseGlobalV2Lock(): Promise<void> {
  try {
    const db = await import('./db');
    const query = db.authQuery ?? db.query;
    await query(
      `DELETE FROM public.app_settings
        WHERE key = $1 AND value_json->>'ownerId' = $2`,
      [SCANNER_V2_LOCK_KEY, INSTANCE_OWNER_ID],
    );
  } catch (error) {
    console.warn('[ScannerScheduler] Failed to release scanner_v2_lock:', summarizeScannerError(error));
  }
}

export interface ScannerV2PersistedState {
  version: 'Hybrid Parallel V2';
  state: ScannerV2LifecycleState;
  cycleId: string;
  timeframe: '5m' | '15m' | '1h' | '4h';
  concurrency: number;
  totalEligible: number;
  totalBatches: number;
  completedBatches: number;
  activeWorkers: number;
  successfulCount: number;
  failedCount: number;
  skippedCount: number;
  qualifiedCount: number;
  newSignals: number;
  deduplicatedSignals: number;
  coveragePercent: number;
  startedAt: string | null;
  lastSuccessfulScanAt: string | null;
  completedAt: string | null;
  durationMs: number | null;
  nextScanAt: string | null;
  usedWeight1m: number;
  weightLimit1m: number;
  cooldownUntil: number | null;
  cooldownReason: string | null;
  standardStatus: 'ACTIVE' | 'COOLDOWN' | 'ERROR' | 'IDLE';
  highRiskStatus: 'ACTIVE' | 'COOLDOWN' | 'DISABLED' | 'IDLE';
  cacheEntries: number;
  cycleCursor?: number;
}

const markets = new BinanceFuturesMarketsService();

async function safeDbQuery<T extends QueryResultRow = QueryResultRow>(
  sql: string,
  params: unknown[] = [],
): Promise<{ rows: T[] }> {
  try {
    const db = await import('./db'); const query = db.authQuery ?? db.query;
    return await query<T>(sql, params);
  } catch {
    return { rows: [] };
  }
}

export function defaultScannerV2State(): ScannerV2PersistedState {
  const cb = binanceRateLimiter.getStatus();
  return {
    version: 'Hybrid Parallel V2',
    state: cb.state === 'OPEN' ? 'RATE_LIMIT_COOLDOWN' : 'INITIALIZING',
    cycleId: 'V2-INIT',
    timeframe: '15m',
    concurrency: DEFAULT_V2_CONCURRENCY,
    totalEligible: 0,
    totalBatches: 0,
    completedBatches: 0,
    activeWorkers: 0,
    successfulCount: 0,
    failedCount: 0,
    skippedCount: 0,
    qualifiedCount: 0,
    newSignals: 0,
    deduplicatedSignals: 0,
    coveragePercent: 0,
    startedAt: null,
    lastSuccessfulScanAt: null,
    completedAt: null,
    durationMs: null,
    nextScanAt: new Date(Date.now() + FULL_SCAN_INTERVAL_MS).toISOString(),
    usedWeight1m: cb.usedWeight1m,
    weightLimit1m: cb.weightLimit1m,
    cooldownUntil: cb.cooldownUntil,
    cooldownReason: cb.reason,
    standardStatus: cb.state === 'OPEN' ? 'COOLDOWN' : 'IDLE',
    highRiskStatus: cb.state === 'OPEN' ? 'COOLDOWN' : 'IDLE',
    cacheEntries: sharedCandleCache.size(),
  };
}

export async function saveScannerV2State(state: ScannerV2PersistedState): Promise<void> {
  await safeDbQuery(
    `INSERT INTO public.app_settings (key, value_json, updated_at)
     VALUES ($1, $2::jsonb, NOW())
     ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = NOW()`,
    [SCANNER_V2_STATE_KEY, JSON.stringify(state)],
  );
}

export async function getScannerV2State(): Promise<ScannerV2PersistedState> {
  const now = Date.now();
  const cb = await ensureBinanceCooldownHydrated(now);
  await hydrateCoinApiQuotaFromDb();
  const mdSettings = await getStoredMarketDataSettings();
  const coinapiKey = resolveCoinApiKey(mdSettings);
  syncProviderTrackersWithConfig(
    {
      autoFailoverEnabled: mdSettings.autoFailoverEnabled,
      binanceEnabled: mdSettings.binanceEnabled,
      coinapiEnabled: mdSettings.coinapiEnabled,
      coinapiApiKey: coinapiKey,
      alternativeEnabled: mdSettings.alternativeEnabled,
      historicalCacheEnabled: mdSettings.historicalCacheEnabled,
    },
    now,
  );
  const hasBackupLiveProvider =
    mdSettings.autoFailoverEnabled &&
    (
      mdSettings.alternativeEnabled ||
      (mdSettings.coinapiEnabled && Boolean(coinapiKey) && coinapiTracker.isEligible(now))
    );

  const res = await safeDbQuery<{ value_json: Partial<ScannerV2PersistedState> }>(
    `SELECT value_json FROM public.app_settings WHERE key = $1`,
    [SCANNER_V2_STATE_KEY],
  );
  const base = defaultScannerV2State();
  const stored = res.rows[0]?.value_json;
  const merged: ScannerV2PersistedState = stored ? { ...base, ...stored } : base;

  // Always reflect live circuit-breaker and cache status
  merged.usedWeight1m = cb.usedWeight1m;
  merged.weightLimit1m = cb.weightLimit1m;
  merged.cacheEntries = sharedCandleCache.size();

  if (
    merged.state === 'SCANNING' &&
    !globalForScheduler.__smartexitActiveCyclePromise &&
    (!merged.startedAt || now - Date.parse(merged.startedAt) > LOCK_TTL_MS)
  ) {
    merged.state = merged.lastSuccessfulScanAt ? 'COMPLETED' : 'INITIALIZING';
    merged.activeWorkers = 0;
    merged.standardStatus = 'IDLE';
    merged.highRiskStatus = merged.highRiskStatus === 'DISABLED' ? 'DISABLED' : 'IDLE';
  }

  if (cb.state === 'OPEN' && !hasBackupLiveProvider) {
    merged.state = 'RATE_LIMIT_COOLDOWN';
    merged.cooldownUntil = cb.cooldownUntil;
    merged.cooldownReason = 'Market data temporarily unavailable. Automatic recovery in progress.';
    merged.standardStatus = 'COOLDOWN';
    merged.highRiskStatus = 'COOLDOWN';
  } else {
    merged.cooldownUntil = null;
    merged.cooldownReason = null;
    if (merged.state === 'RATE_LIMIT_COOLDOWN') {
      merged.state = 'INITIALIZING';
      merged.standardStatus = 'IDLE';
      merged.highRiskStatus = 'IDLE';
    } else if (merged.state === 'COMPLETED' && merged.nextScanAt && Date.parse(merged.nextScanAt) > now) {
      merged.state = 'WAITING_FOR_NEXT_CYCLE';
    }
  }

  return merged;
}

export async function triggerCoordinatedV2Scan(options: {
  timeframe?: '5m' | '15m' | '1h' | '4h';
  deliverNotifications?: boolean;
  concurrency?: number;
  batchSize?: number;
  signal?: AbortSignal;
} = {}): Promise<{ state: ScannerV2PersistedState; deduplicated: boolean }> {
  // Single-flight: if a V2 cycle is already running in this instance, join it
  if (globalForScheduler.__smartexitActiveCyclePromise) {
    const state = await globalForScheduler.__smartexitActiveCyclePromise;
    return { state, deduplicated: true };
  }

  const runPromise = executeCoordinatedV2Cycle(options);
  globalForScheduler.__smartexitActiveCyclePromise = runPromise;
  try {
    const state = await runPromise;
    return { state, deduplicated: false };
  } finally {
    if (globalForScheduler.__smartexitActiveCyclePromise === runPromise) {
      globalForScheduler.__smartexitActiveCyclePromise = null;
    }
  }
}

async function executeCoordinatedV2Cycle(options: {
  timeframe?: '5m' | '15m' | '1h' | '4h';
  deliverNotifications?: boolean;
  concurrency?: number;
  batchSize?: number;
  signal?: AbortSignal;
}): Promise<ScannerV2PersistedState> {
  const timeframe = options.timeframe ?? '15m';
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const cycleId = `V2-${startedMs}`;
  installSystemDiagnosticPersistence();
  setDiagnosticCorrelation(cycleId);

  const cb = await ensureBinanceCooldownHydrated(startedMs);
  await hydrateCoinApiQuotaFromDb();
  const existing = await getScannerV2State();
  const mdSettings = await getStoredMarketDataSettings();
  const coinapiKey = resolveCoinApiKey(mdSettings);
  syncProviderTrackersWithConfig(
    {
      autoFailoverEnabled: mdSettings.autoFailoverEnabled,
      binanceEnabled: mdSettings.binanceEnabled,
      coinapiEnabled: mdSettings.coinapiEnabled,
      coinapiApiKey: coinapiKey,
      alternativeEnabled: mdSettings.alternativeEnabled,
      historicalCacheEnabled: mdSettings.historicalCacheEnabled,
    },
    startedMs,
  );
  const hasCoinapiBackup =
    mdSettings.autoFailoverEnabled &&
    mdSettings.coinapiEnabled &&
    Boolean(coinapiKey) &&
    coinapiTracker.isEligible(startedMs);
  const hasAlternativeShadowProvider =
    mdSettings.autoFailoverEnabled &&
    mdSettings.alternativeEnabled;
  const hasBackupLiveProvider = hasCoinapiBackup || hasAlternativeShadowProvider;

  if (cb.state === 'OPEN' && !hasBackupLiveProvider) {
    const cooldownState: ScannerV2PersistedState = {
      ...existing,
      version: 'Hybrid Parallel V2',
      state: 'RATE_LIMIT_COOLDOWN',
      timeframe,
      usedWeight1m: cb.usedWeight1m,
      weightLimit1m: cb.weightLimit1m,
      cooldownUntil: cb.cooldownUntil,
      cooldownReason: 'Market data temporarily unavailable. Automatic recovery in progress.',
      standardStatus: 'COOLDOWN',
      highRiskStatus: 'COOLDOWN',
      activeWorkers: 0,
    };
    await saveScannerV2State(cooldownState);
    return cooldownState;
  }

  const lockAcquired = await acquireGlobalV2Lock(startedMs);
  if (!lockAcquired) {
    return existing;
  }

  const failoverConfig = {
    autoFailoverEnabled: mdSettings.autoFailoverEnabled,
    binanceEnabled: mdSettings.binanceEnabled,
    coinapiEnabled: mdSettings.coinapiEnabled,
    coinapiApiKey: coinapiKey,
    alternativeEnabled: mdSettings.alternativeEnabled,
    historicalCacheEnabled: mdSettings.historicalCacheEnabled,
  };

  let cycleCompleted = false;
  let inFlightProgress: Promise<void> | null = null;
  const cycleDiagnostics: ScannerSymbolDiagnostic[] = [];
  try {
    let failoverActive = cb.state === 'OPEN' && hasBackupLiveProvider;

    if (!failoverActive) {
      const syncState = await getScannerSyncState();
      const lastAttempt = syncState?.last_attempt_at ? Date.parse(syncState.last_attempt_at) : 0;
      if (!lastAttempt || Date.now() - lastAttempt >= 15 * 60_000) {
        await syncBinanceScannerUniverse(null).catch((err) => {
          if ((err instanceof BinanceCooldownError || err instanceof BinanceMarketDataError) && hasBackupLiveProvider) {
            failoverActive = true;
            return;
          }
          if (err instanceof BinanceCooldownError) throw err;
        });
      }
    }

    const enabledSymbols = await getEnabledScannerSymbols();
    const settings = await getNotificationSystemSettings();
    const highRiskSettings = await getHighRiskScalpingSettings().catch(() => null);
    const researchProvider = await loadMarketResearchProvider().catch((err) => {
      console.warn('[ScannerScheduler] Market research provider unavailable:', summarizeScannerError(err));
      return undefined;
    });

    const isWorkersRuntime =
      typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers';
    if (!isWorkersRuntime) {
      binanceWsKlineEngine.start(enabledSymbols, timeframe);
    }

    let marketSnapshot: FuturesMarketSnapshot | null = null;
    if (!failoverActive) {
      try {
        marketSnapshot = await markets.list();
      } catch (err: unknown) {
        if ((err instanceof BinanceCooldownError || err instanceof BinanceMarketDataError) && hasBackupLiveProvider) {
          failoverActive = true;
        } else if (err instanceof BinanceCooldownError) {
          throw err;
        } else if (err instanceof BinanceMarketDataError) {
          throw new Error('Market data acquisition failed.');
        } else {
          throw err;
        }
      }
    }
    if (failoverActive || !marketSnapshot) {
      // Backup live provider mode (Hub / Bybit / OKX shadow or CoinAPI): build snapshot without hitting Binance
      marketSnapshot = {
        exchange: 'BINANCE',
        market: 'USDⓈ-M FUTURES',
        source: hasAlternativeShadowProvider ? 'ALT_SHADOW_PUBLIC_CEX' : 'COINAPI_BINANCEFTS_FAILOVER',
        updatedAt: new Date().toISOString(),
        symbols: [],
      };
      if (hasAlternativeShadowProvider) {
        const btcCandles = await fetchScannerFailoverCandles(
          'BTCUSDT',
          timeframe,
          120,
          undefined,
          resolveScannerFailoverPolicy(options.concurrency ?? DEFAULT_V2_CONCURRENCY).totalTimeoutMs,
        );
        if (btcCandles?.candles.length) {
          const latestBtc = btcCandles.candles.at(-1)!;
          const bars24h = btcCandles.candles.slice(-96);
          const first24h = bars24h[0];
          const pct = first24h && first24h.close > 0 ? ((latestBtc.close - first24h.close) / first24h.close) * 100 : 0;
          const quoteVol = bars24h.reduce((sum, c) => sum + c.volume * c.close, 0);
          marketSnapshot.symbols.push({
            symbol: 'BTCUSDT',
            contractType: 'PERPETUAL',
            baseAsset: 'BTC',
            quoteAsset: 'USDT',
            lastPrice: latestBtc.close,
            priceChangePercent24h: pct,
            quoteVolume24h: quoteVol,
            tradeCount24h: bars24h.length,
          });
        }
      }
    }

    const rawUniverseSymbols = failoverActive
      ? await (async () => {
          const failoverFiltered = await getEnabledFailoverScannerSymbols().catch(() => []);
          return failoverFiltered.length > 0
            ? failoverFiltered
            : enabledSymbols.filter(isCanonicalUsdtPerpetualSymbol);
        })()
      : enabledSymbols.filter(isCanonicalUsdtPerpetualSymbol);
    const seenUnderlying = new Set<string>();
    const activeUniverseSymbols: string[] = [];
    for (const sym of rawUniverseSymbols) {
      const coinKey = normalizeSignalSymbol(sym);
      if (!coinKey || seenUnderlying.has(coinKey)) continue;
      seenUnderlying.add(coinKey);
      activeUniverseSymbols.push(sym);
    }
    const PRIORITY_CORE = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT', 'DOGEUSDT', 'ADAUSDT', 'AVAXUSDT', 'LINKUSDT', 'DOTUSDT', 'SUIUSDT', 'APTUSDT', 'NEARUSDT', 'ARBUSDT', 'OPUSDT', 'LTCUSDT'];
    const orderedSymbols = failoverActive
      ? [
          ...PRIORITY_CORE.filter((s) => activeUniverseSymbols.includes(s)),
          ...activeUniverseSymbols.filter((s) => !PRIORITY_CORE.includes(s)),
        ]
      : activeUniverseSymbols;
    const maxSymbolsThisCycle = failoverActive
      ? (isWorkersRuntime ? 6 : (!hasAlternativeShadowProvider ? 16 : orderedSymbols.length))
      : orderedSymbols.length;
    let failoverUsedCount = 0;

    const btcMarket = marketSnapshot.symbols.find((m) => m.symbol === 'BTCUSDT');
    const btcChange = btcMarket?.priceChangePercent24h;
    const btcDirection = btcChange == null || !Number.isFinite(btcChange)
      ? ('UNAVAILABLE' as const)
      : btcChange > 0.2
        ? ('BULLISH' as const)
        : btcChange < -0.2
          ? ('BEARISH' as const)
          : ('NEUTRAL' as const);

    const maxAgeSeconds = recommendedMaxAgeSeconds(timeframe);

    const scannerConcurrency = options.concurrency ?? DEFAULT_V2_CONCURRENCY;
    const failoverPolicy = resolveScannerFailoverPolicy(scannerConcurrency);
    const prevCursor = Number((existing as { cycleCursor?: number }).cycleCursor ?? 0);
    const rotation = selectScannerCycleSymbols(orderedSymbols, prevCursor, {
      failoverActive,
      maxSymbolsThisCycle,
      allowFullBatch: !isWorkersRuntime,
    });
    const cycleSymbols = rotation.cycleSymbols;
    const nextCycleCursor = rotation.nextCursor;
    const runningState: ScannerV2PersistedState & { cycleCursor?: number } = {
      ...existing,
      version: 'Hybrid Parallel V2',
      state: 'SCANNING',
      cycleId,
      timeframe,
      concurrency: scannerConcurrency,
      totalEligible: activeUniverseSymbols.length,
      totalBatches: Math.max(1, Math.ceil(cycleSymbols.length / (options.batchSize ?? DEFAULT_V2_BATCH_SIZE))),
      completedBatches: 0,
      activeWorkers: scannerConcurrency,
      successfulCount: 0,
      failedCount: 0,
      skippedCount: 0,
      qualifiedCount: 0,
      newSignals: 0,
      deduplicatedSignals: 0,
      coveragePercent: 0,
      startedAt,
      completedAt: null,
      durationMs: null,
      cooldownUntil: null,
      cooldownReason: null,
      standardStatus: 'ACTIVE',
      highRiskStatus: highRiskSettings?.enabled ? 'ACTIVE' : 'DISABLED',
      cycleCursor: nextCycleCursor,
    };
    await saveScannerV2State(runningState);

    const summary = await runHybridParallelWorkPool({
      cycleId,
      symbols: cycleSymbols,
      batchSize: options.batchSize ?? DEFAULT_V2_BATCH_SIZE,
      concurrency: scannerConcurrency,
      allowFailoverMode: failoverActive,
      signal: options.signal,
      processBatch: async (batchSymbols, batchIndex, _totalBatches, _signal, setBatchStage) => {
        setBatchStage(failoverActive ? 'failover-prefetch' : 'technical-analysis');
        let activeBatchSymbols = batchSymbols;
        let preSkipped = 0;
        const providerBySymbol = new Map<string, string>();
        const prefetchedCandles = new Map<string, CachedCandle[]>();
        const prefetchFailed = new Set<string>();
        const symbolTimings = new Map<string, number>();
        const symbolAttempts = new Map<string, MarketDataProviderDiagnostic[]>();
        const failedPrefetches = new Map<string, MarketDataProviderDiagnostic[]>();
        if (failoverActive) {
          const remainingBudget = Math.max(0, maxSymbolsThisCycle - failoverUsedCount);
          if (remainingBudget === 0 || (!hasAlternativeShadowProvider && !coinapiTracker.isEligible())) {
            return {
              successfulCount: 0,
              failedCount: 0,
              skippedCount: batchSymbols.length,
              qualifiedCount: 0,
              newSignals: 0,
              deduplicatedSignals: 0,
            };
          }
          activeBatchSymbols = batchSymbols.slice(0, remainingBudget);
          preSkipped = batchSymbols.length - activeBatchSymbols.length;
          failoverUsedCount += activeBatchSymbols.length;

          const prefetchConcurrency = failoverPolicy.prefetchConcurrency;
          const prefetchChunkCount = Math.ceil(activeBatchSymbols.length / prefetchConcurrency);
          for (let offset = 0; offset < activeBatchSymbols.length; offset += prefetchConcurrency) {
            const prefetchChunkIndex = Math.floor(offset / prefetchConcurrency) + 1;
            const symbols = activeBatchSymbols.slice(offset, offset + prefetchConcurrency);
            const pendingStages = new Map<string, string>();
            const updatePrefetchStage = () => {
              const pending = Array.from(pendingStages, ([symbol, stage]) => `${symbol}:${stage}`).join(',');
              setBatchStage(`failover-prefetch ${prefetchChunkIndex}/${prefetchChunkCount} ${pending}`);
            };
            const results = await Promise.all(symbols.map(async (sym) => {
              const symStartedAt = Date.now();
              pendingStages.set(sym, 'starting');
              updatePrefetchStage();
              const diagnostics: MarketDataProviderDiagnostic[] = [];
              try {
                const data = hasAlternativeShadowProvider
                  ? await fetchScannerFailoverCandles(sym, timeframe, 250, (stage) => {
                      pendingStages.set(sym, stage);
                      updatePrefetchStage();
                    }, failoverPolicy.totalTimeoutMs, (diagnostic) => diagnostics.push(diagnostic))
                  : await fetchCandlesWithFailover({
                      symbol: sym,
                      timeframe,
                      limit: 250,
                      config: failoverConfig,
                    }).then((response) => response
                      ? { candles: response.candles as CachedCandle[], provider: response.provider }
                      : null);
                symbolAttempts.set(sym, diagnostics);
                symbolTimings.set(sym, Date.now() - symStartedAt);
                if (!data) {
                  prefetchFailed.add(sym);
                  failedPrefetches.set(sym, diagnostics.length
                    ? diagnostics
                    : [{ provider: 'all', outcome: 'invalid_candles' }]);
                } else {
                  providerBySymbol.set(sym, normalizeMarketDataProvider(data.provider));
                  prefetchedCandles.set(sym, data.candles);
                }
                return { sym, data };
              } catch (error) {
                prefetchFailed.add(sym);
                symbolAttempts.set(sym, diagnostics);
                symbolTimings.set(sym, Date.now() - symStartedAt);
                failedPrefetches.set(sym, diagnostics.length
                  ? diagnostics
                  : [{
                      provider: error instanceof BinanceCooldownError ? 'BINANCE' : 'scanner',
                      outcome: error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'invalid_response',
                    }]);
                return { sym, data: null };
              } finally {
                pendingStages.delete(sym);
                updatePrefetchStage();
              }
            }));
            for (const { sym, data } of results) {
              if (!data) continue;
              const latest = data.candles.at(-1);
              if (!latest) continue;
              const bars24h = data.candles.slice(-96);
              const first24h = bars24h[0];
              const quoteVol = bars24h.reduce((sum, c) => sum + c.volume * c.close, 0);
              const pct = first24h && first24h.close > 0
                ? ((latest.close - first24h.close) / first24h.close) * 100
                : 0;
              if (!marketSnapshot.symbols.some((m) => m.symbol === sym)) {
                const quoteAsset = sym.endsWith('USD_PERP')
                  ? 'USD'
                  : sym.endsWith('USDC')
                    ? 'USDC'
                    : sym.endsWith('USD1')
                      ? 'USD1'
                      : sym.endsWith('BTC')
                        ? 'BTC'
                        : 'USDT';
                const baseAsset = sym.endsWith('USD_PERP')
                  ? sym.slice(0, -8)
                  : sym.slice(0, -quoteAsset.length);
                marketSnapshot.symbols.push({
                  symbol: sym,
                  contractType: 'PERPETUAL',
                  baseAsset,
                  quoteAsset,
                  lastPrice: latest.close,
                  priceChangePercent24h: pct,
                  quoteVolume24h: quoteVol,
                  tradeCount24h: bars24h.length,
                  dataProvider: data.provider,
                });
              }
            }
            if (failedPrefetches.size > 0) {
              console.warn('[ScannerScheduler] alternative candle providers unavailable', {
                cycleId,
                batchIndex,
                symbols: Array.from(failedPrefetches, ([failedSymbol, diagnostics]) => ({
                  symbol: failedSymbol,
                  attempts: diagnostics.map(({ provider, outcome, statusCode }) => ({
                    provider,
                    outcome,
                    ...(statusCode ? { statusCode } : {}),
                  })),
                })),
              });
            }
          }
        }

        setBatchStage('technical-analysis');
        const batchMarketsProvider: FuturesMarketsProvider = {
          list: async () => marketSnapshot,
        };
        const batchScanner = new BinanceMarketScannerService(
          batchMarketsProvider,
          globalThis.fetch,
          Date.now,
          failoverActive ? undefined : researchProvider,
          failoverActive
            ? async (sym, tf) => {
                const prefetched = prefetchedCandles.get(sym);
                if (prefetched?.length) {
                  return prefetched;
                }
                if (prefetchFailed.has(sym)) {
                  throw new Error('Market candle unavailable from failover provider.');
                }
                const data = await fetchScannerFailoverCandles(
                  sym,
                  tf,
                  210,
                  undefined,
                  failoverPolicy.totalTimeoutMs,
                );
                if (data?.candles.length) {
                  providerBySymbol.set(sym, normalizeMarketDataProvider(data.provider));
                  return data.candles;
                }
                throw new Error('Market candle unavailable from failover provider.');
              }
            : undefined,
        );

        const result = await batchScanner.scan({
          quoteAsset: 'ALL',
          timeframe,
          symbols: activeBatchSymbols,
          minimumVolume: 5_000_000,
          limit: activeBatchSymbols.length,
          atrPeriod: 10,
          multiplier: 3,
          maxAgeSeconds,
          minimumScore: settings.minimumSetupScore,
        });
        if (failoverActive && result.candidates.some((c) => c.status === 'DATA_UNAVAILABLE')) {
          console.warn('[ScannerScheduler] failover candidate diagnostics', {
            cycleId,
            batchIndex,
            sample: result.candidates
              .filter((c) => c.status === 'DATA_UNAVAILABLE')
              .slice(0, 3)
              .map((c) => ({ symbol: c.symbol, warnings: c.warnings })),
          });
        }
        for (const candidate of result.candidates) {
          const observedProvider = providerBySymbol.get(candidate.symbol) ??
            marketSnapshot.symbols.find((market) => market.symbol === candidate.symbol)?.dataProvider ??
            candidate.dataProvider;
          const provenance = describeScannerCandidateProvenance(
            observedProvider ?? (failoverActive ? 'UNAVAILABLE' : undefined),
          );
          candidate.dataProvider = provenance.marketDataProvider;
          candidate.executionVenue = provenance.executionVenue;
          candidate.marketDataProvider = provenance.marketDataProvider;
          candidate.executionEligible = provenance.executionEligible;
        }
        const cbNow = binanceRateLimiter.getStatus().state;
        const candidateBySymbol = new Map(result.candidates.map((c) => [c.symbol, c]));
        for (const sym of activeBatchSymbols) {
          const cand = candidateBySymbol.get(sym);
          const attempts = symbolAttempts.get(sym) ?? failedPrefetches.get(sym) ?? [];
          const lastAttempt = attempts.at(-1);
          const isSkipped = cand?.warnings.some((w) => w.includes('Skipped due to Binance cooldown')) ?? false;
          const isFailed = !cand || (cand.status === 'DATA_UNAVAILABLE' && !isSkipped);
          const candleValidationResult: ScannerSymbolDiagnostic['candleValidationResult'] = !isFailed
            ? 'VALID'
            : lastAttempt?.outcome === 'timeout'
              ? 'TIMEOUT'
              : lastAttempt?.outcome === 'unsupported'
                ? 'UNSUPPORTED'
                : lastAttempt?.outcome === 'invalid_candles'
                  ? 'INVALID_CANDLES'
                  : 'DATA_UNAVAILABLE';
          cycleDiagnostics.push({
            symbol: sym,
            cycleId,
            provider: normalizeMarketDataProvider(
              providerBySymbol.get(sym) ?? lastAttempt?.provider ?? (failoverActive ? 'UNAVAILABLE' : 'BINANCE'),
            ),
            httpStatus: isFailed ? (lastAttempt?.statusCode ?? null) : 200,
            errorCode: isFailed ? (lastAttempt?.outcome ?? 'data_unavailable') : null,
            errorMessage: isFailed ? (cand?.warnings[0] ?? 'Market candle unavailable from failover providers.') : null,
            retryCount: attempts.length,
            cooldownState: cbNow,
            candleValidationResult,
            durationMs: symbolTimings.get(sym) ?? 0,
            finalOutcome: isSkipped ? 'SKIPPED' : isFailed ? 'FAILED' : (cand?.status === 'READY' ? 'READY' : 'WAIT'),
            recordedAt: new Date().toISOString(),
          });
        }

        setBatchStage('candidate-persistence');
        await saveScannerCandidates(result.candidates);
        setBatchStage('signal-persistence');
        const persisted = await persistSignalScan(result.candidates, settings, {
          dispatchNotifications: options.deliverNotifications ?? true,
        });
        if ((options.deliverNotifications ?? true) && persisted.created > 0) {
          await flushSignalNotifications();
        }
        const sideEffects = executionSideEffectsForPersistedSignals(persisted.executableSignalIds, failoverActive);
        if (sideEffects.squareSignalIds.length > 0) {
          triggerImmediateSquarePublishForSignals({
            signalIds: sideEffects.squareSignalIds,
            reason: 'V2 Standard AI-Approved Final Signal',
          });
        }
        if (sideEffects.demoSignalIds.length > 0) {
          await triggerImmediateDemoExecution(sideEffects.demoSignalIds, 'V2 Standard Auto-Execution');
        }

        // Shared-cache High-Risk Strategy evaluation (zero extra REST candle requests)
        let hrCreated = 0;
        const hrCreatedIds: string[] = [];
        if (
          highRiskSettings?.enabled &&
          (timeframe === '5m' || timeframe === '15m') &&
          highRiskSettings.enabledTimeframes.includes(timeframe)
        ) {
          setBatchStage('high-risk-persistence');
          const highRiskSetups = [];
          for (const sym of batchSymbols) {
            const mkt = marketSnapshot.symbols.find((m) => m.symbol === sym);
            if (!mkt?.lastPrice || mkt.quoteVolume24h < highRiskSettings.minimumQuoteVolume) continue;
            const assessed = sharedCandleCache.assess('BINANCE', sym, timeframe, Date.now(), false);
            if (assessed.status !== 'FRESH_LIVE' && assessed.status !== 'VALID_CACHED') continue;
            const setup = analyzeHighRiskScalpingSetup({
              symbol: sym,
              timeframe,
              candles: assessed.candles,
              price: mkt.lastPrice,
              quoteVolume24h: mkt.quoteVolume24h,
              btcDirection,
              settings: highRiskSettings,
              now: Date.now(),
            });
            if (setup) highRiskSetups.push(setup);
          }
          const aiAdvisories = await requestAiHubHighRiskSignalAdvisories(highRiskSetups);
          const client = await pool().connect().catch((error) => {
            console.error('High-risk signal database connection failed:', error instanceof Error ? error.message : 'Unknown database error.');
            return null;
          });
          if (client) {
            try {
              for (const setup of highRiskSetups) {
                await client.query('BEGIN');
                const hubSignalId = getAiHubHighRiskSignalId(setup);
                const hrRes = await insertHighRiskSignal(
                  client,
                  setup,
                  highRiskSettings,
                  hubSignalId ? aiAdvisories?.get(hubSignalId) : undefined,
                );
                await client.query('COMMIT');
                if (hrRes) {
                  hrCreated += 1;
                  hrCreatedIds.push(hrRes.centralId);
                }
              }
            } catch (error) {
              await client.query('ROLLBACK').catch(() => {});
              console.error('High-risk signal batch persistence failed:', error instanceof Error ? error.message : 'Unknown persistence error.');
            } finally {
              client.release();
            }
          }
          if (hrCreatedIds.length > 0) {
            triggerImmediateSquarePublishForSignals({
              signalIds: hrCreatedIds,
              reason: 'V2 High-Risk AI-Approved Final Signal',
            });
            if (!failoverActive) {
              await triggerImmediateDemoExecution(hrCreatedIds, 'V2 High-Risk Auto-Execution');
            }
          }
        }

        const skipped = result.candidates.filter((c) =>
          c.warnings.some((w) => w.includes('Skipped due to Binance cooldown')),
        ).length;
        const failedFromCandidates = result.candidates.filter((c) =>
          c.status === 'DATA_UNAVAILABLE' && !c.warnings.some((w) => w.includes('Skipped due to Binance cooldown')),
        ).length;
        const evaluatedSymbols = new Set(result.candidates.map((c) => c.symbol));
        const missingFailoverCount = failoverActive
          ? activeBatchSymbols.filter((s) => !evaluatedSymbols.has(s)).length
          : 0;
        const failed = failedFromCandidates + missingFailoverCount;
        const successful = Math.max(0, result.candidates.length - failedFromCandidates - skipped);
        const qualified = result.candidates.filter((c) => c.status === 'READY' && c.setup).length;

        setBatchStage('complete');
        return {
          successfulCount: successful,
          failedCount: failed,
          skippedCount: skipped + preSkipped,
          qualifiedCount: qualified + hrCreated,
          newSignals: persisted.created + hrCreated,
          deduplicatedSignals: Math.max(0, qualified - persisted.created),
          cooldownTripped: !failoverActive && binanceRateLimiter.getStatus().state === 'OPEN',
        };
      },
      onProgress: async (progress) => {
        if (cycleCompleted) return;
        const task = (async () => {
          await renewGlobalV2Lock().catch(() => false);
          if (cycleCompleted) return;
          await saveScannerV2State({
            ...runningState,
            completedBatches: progress.completedBatches,
            activeWorkers: progress.activeWorkers,
            successfulCount: progress.successfulCount,
            failedCount: progress.failedCount,
            skippedCount: progress.skippedCount,
            qualifiedCount: progress.qualifiedCount,
            newSignals: progress.newSignals,
            coveragePercent: activeUniverseSymbols.length > 0
              ? Number(((progress.successfulCount / activeUniverseSymbols.length) * 100).toFixed(2))
              : 0,
            usedWeight1m: binanceRateLimiter.getStatus().usedWeight1m,
            cacheEntries: sharedCandleCache.size(),
          });
        })();
        inFlightProgress = task;
        try {
          await task;
        } finally {
          if (inFlightProgress === task) inFlightProgress = null;
        }
      },
    });

    cycleCompleted = true;
    // Independent lifecycle reconciliation. During Binance cooldown this uses
    // alternative public candles / time-based expiry only — never Binance REST.
    await processSignalLifecycle(marketSnapshot).catch((err) => {
      console.warn('V2 lifecycle reconciliation notice:', err instanceof Error ? err.message : err);
    });

    const cbEnd = binanceRateLimiter.getStatus();
    const globalCooldown = !failoverActive && cbEnd.state === 'OPEN';
    const nextScanAt = new Date(Date.now() + FULL_SCAN_INTERVAL_MS).toISOString();
    const finalState: ScannerV2PersistedState = {
      version: 'Hybrid Parallel V2',
      state: summary.state,
      cycleId: summary.cycleId,
      timeframe,
      concurrency: summary.concurrency,
      totalEligible: activeUniverseSymbols.length,
      totalBatches: summary.totalBatches,
      completedBatches: summary.completedBatches,
      activeWorkers: 0,
      successfulCount: summary.successfulCount,
      failedCount: summary.failedCount,
      skippedCount: summary.skippedCount,
      qualifiedCount: summary.qualifiedCount,
      newSignals: summary.newSignals,
      deduplicatedSignals: summary.deduplicatedSignals,
      coveragePercent: summary.coveragePercent,
      startedAt: summary.startedAt,
      lastSuccessfulScanAt: summary.successfulCount > 0 ? summary.completedAt : existing.lastSuccessfulScanAt,
      completedAt: summary.completedAt,
      durationMs: summary.durationMs,
      nextScanAt,
      usedWeight1m: cbEnd.usedWeight1m,
      weightLimit1m: cbEnd.weightLimit1m,
      cooldownUntil: globalCooldown ? cbEnd.cooldownUntil : null,
      cooldownReason: globalCooldown ? 'Market data temporarily unavailable. Automatic recovery in progress.' : null,
      standardStatus: globalCooldown ? 'COOLDOWN' : 'ACTIVE',
      highRiskStatus: globalCooldown ? 'COOLDOWN' : (highRiskSettings?.enabled ? 'ACTIVE' : 'DISABLED'),
      cacheEntries: sharedCandleCache.size(),
      cycleCursor: nextCycleCursor,
    };
    if (failoverActive && activeUniverseSymbols.length > 0) {
      const rotationCovered = nextCycleCursor === 0 && cycleSymbols.length > 0
        ? activeUniverseSymbols.length
        : nextCycleCursor;
      finalState.coveragePercent = Number(((rotationCovered / activeUniverseSymbols.length) * 100).toFixed(2));
    }
    finalState.state = scannerCycleStateAfterRotation(
      finalState.state,
      failoverActive,
      nextCycleCursor,
      cycleSymbols.length,
    );

    await saveScannerV2State(finalState);
    if (cycleDiagnostics.length > 0) {
      const existingDiagRes = await safeDbQuery<{ value_json: { recentFailures?: ScannerSymbolDiagnostic[] } }>(
        `SELECT value_json FROM public.app_settings WHERE key = $1 LIMIT 1`,
        [SCANNER_SYMBOL_DIAGNOSTICS_KEY],
      );
      const prevFailures = Array.isArray(existingDiagRes.rows[0]?.value_json?.recentFailures)
        ? existingDiagRes.rows[0].value_json.recentFailures
        : [];
      const newFailures = cycleDiagnostics.filter((d) => d.finalOutcome === 'FAILED');
      const recentFailures = [...newFailures, ...prevFailures].slice(0, 30);
      await safeDbQuery(
        `INSERT INTO public.app_settings (key, value_json, updated_at)
         VALUES ($1, $2::jsonb, NOW())
         ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = NOW()`,
        [SCANNER_SYMBOL_DIAGNOSTICS_KEY, JSON.stringify({
          cycleId: summary.cycleId,
          recordedAt: summary.completedAt,
          latestCycle: cycleDiagnostics,
          recentFailures,
        })],
      );
    }
    for (const diagnostic of cycleDiagnostics.filter((item) => item.finalOutcome === 'FAILED').slice(0, 6)) {
      recordDiagnosticEvent({
        correlation_id: cycleId,
        service: 'scanner',
        component: 'symbol',
        operation: `scan ${diagnostic.symbol}`,
        severity: 'warning',
        status: 'failed',
        http_status: diagnostic.httpStatus,
        error_code: diagnostic.errorCode ?? 'symbol_failed',
        sanitized_error_message: diagnostic.errorMessage ?? diagnostic.candleValidationResult,
        response_classification: diagnostic.provider,
        retryable: diagnostic.candleValidationResult === 'TIMEOUT',
        attempt_number: diagnostic.retryCount || 1,
        duration_ms: diagnostic.durationMs,
        remediation_hint: 'Fallback provider provenance is diagnostic only and cannot authorize Binance execution.',
      });
    }
    const prevRotationRes = await safeDbQuery<{ value_json: { lastCompletedFullRotationAt?: string | null } }>(
      `SELECT value_json FROM public.app_settings WHERE key = 'scanner_rotation_state' LIMIT 1`,
    );
    const prevLastCompletedRotationAt = prevRotationRes.rows[0]?.value_json?.lastCompletedFullRotationAt ?? null;
    const completedFullRotation = nextCycleCursor === 0 && cycleSymbols.length > 0;
    const lastCompletedFullRotationAt = completedFullRotation ? summary.completedAt : prevLastCompletedRotationAt;
    const evaluatedCount = failoverActive
      ? (completedFullRotation ? activeUniverseSymbols.length : nextCycleCursor)
      : summary.successfulCount + summary.failedCount;
    const remainingCount = Math.max(0, activeUniverseSymbols.length - evaluatedCount);
    const providerDistribution: Record<string, number> = {};
    for (const diag of cycleDiagnostics) {
      const key = normalizeMarketDataProvider(diag.provider);
      providerDistribution[key] = (providerDistribution[key] ?? 0) + 1;
    }
    await safeDbQuery(
      `INSERT INTO public.app_settings (key, value_json, updated_at)
       VALUES ('scanner_rotation_state', $1::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = NOW()`,
      [JSON.stringify({
        cursor: nextCycleCursor,
        cycleId: summary.cycleId,
        totalEligible: activeUniverseSymbols.length,
        eligibleCount: activeUniverseSymbols.length,
        evaluatedCount,
        remainingCount,
        failedCount: summary.failedCount,
        providerDistribution,
        lastCompletedFullRotationAt,
        lastScannedAt: summary.startedAt,
        lastCompletedAt: summary.completedAt,
        lastDurationMs: summary.durationMs,
        lastScannedCount: summary.successfulCount + summary.failedCount,
        lastSuccessfulCount: summary.successfulCount,
        lastFailedCount: summary.failedCount,
        lastSkippedCount: summary.skippedCount,
        lastBatchIndex: summary.completedBatches,
        lastTotalBatches: summary.totalBatches,
      })],
    );
    try {
      const { persistSmartExitIntelligence, currentSmartExitIntelligence } = await import('./smart-exit-intelligence');
      await persistSmartExitIntelligence(currentSmartExitIntelligence());
    } catch {
      // Intelligence snapshot is supplementary; scanner completion still stands.
    }
    if (failoverActive) {
      await persistCoinApiQuotaToDb();
    }
    return finalState;
  } catch (err) {
    console.error('[ScannerScheduler] V2 cycle failed:', summarizeScannerError(err));
    const cbErr = binanceRateLimiter.getStatus();
    const isCooldown = err instanceof BinanceCooldownError || cbErr.state === 'OPEN';
    const errorState: ScannerV2PersistedState = {
      ...existing,
      version: 'Hybrid Parallel V2',
      state: isCooldown ? 'RATE_LIMIT_COOLDOWN' : 'ERROR',
      cycleId,
      timeframe,
      completedBatches: 0,
      activeWorkers: 0,
      successfulCount: 0,
      failedCount: existing.totalEligible || 0,
      skippedCount: 0,
      qualifiedCount: 0,
      newSignals: 0,
      deduplicatedSignals: 0,
      coveragePercent: 0,
      startedAt,
      completedAt: new Date().toISOString(),
      durationMs: Date.now() - startedMs,
      nextScanAt: new Date(Date.now() + FULL_SCAN_INTERVAL_MS).toISOString(),
      usedWeight1m: cbErr.usedWeight1m,
      weightLimit1m: cbErr.weightLimit1m,
      cooldownUntil: cbErr.cooldownUntil,
      cooldownReason: 'Market data temporarily unavailable. Automatic recovery in progress.',
      standardStatus: isCooldown ? 'COOLDOWN' : 'ERROR',
      highRiskStatus: isCooldown ? 'COOLDOWN' : 'IDLE',
      cacheEntries: sharedCandleCache.size(),
    };
    await saveScannerV2State(errorState);
    return errorState;
  } finally {
    cycleCompleted = true;
    if (inFlightProgress) {
      await Promise.resolve(inFlightProgress).catch(() => {});
    }
    await binanceRateLimiter.flushPersistence().catch(() => {});
    await releaseGlobalV2Lock();
  }
}

export function startFiveMinuteScheduler(): void {
  if (process.env.DISABLE_SQUARE_WORKER !== 'true' && process.env.VERCEL !== '1') {
    void import('../workers/square-publisher-worker')
      .then((mod) => mod.ensureSquareWorkerStarted())
      .catch((error) => {
        console.error('Square publisher worker startup skipped:', error);
      });
  }
  if (!isBackgroundScannerEnabled()) return;
  if (globalForScheduler.__smartexitSchedulerTimer) return;
  globalForScheduler.__smartexitSchedulerTimer = setInterval(() => {
    if (globalForScheduler.__smartexitActiveCyclePromise) return; // Never overlap cycles
    void triggerCoordinatedV2Scan({ timeframe: '15m', deliverNotifications: true }).catch((error) => {
      console.error('[ScannerScheduler] Scheduled V2 scan failed:', summarizeScannerError(error));
    });
  }, FULL_SCAN_INTERVAL_MS);
}

export function stopFiveMinuteScheduler(): void {
  if (globalForScheduler.__smartexitSchedulerTimer) {
    clearInterval(globalForScheduler.__smartexitSchedulerTimer);
    globalForScheduler.__smartexitSchedulerTimer = null;
  }
}

async function triggerImmediateDemoExecution(signalIds: string[], contextLabel: string): Promise<void> {
  if (
    signalIds.length === 0 ||
    !isBackgroundScannerEnabled() ||
    process.env.WORKER_SAFE_MODE === 'true' ||
    process.env.DEMO_ORDER_DISPATCH_ENABLED !== 'true' ||
    !tradingExecutionGate('DEMO')
  ) {
    return;
  }
  try {
    const { dispatchDemoExecution } = await import('./trading-execution');
    await dispatchDemoExecution(signalIds);
  } catch (err) {
    console.warn(`[${contextLabel}] Immediate Demo dispatch warning:`, err instanceof Error ? err.message : err);
  }
}

async function runDemoAutomationTick(workerId: string): Promise<void> {
  if (!isBackgroundScannerEnabled() || globalForScheduler.__smartexitAutomationBusy) return;
  globalForScheduler.__smartexitAutomationBusy = true;
  const safeMode =
    process.env.WORKER_SAFE_MODE === 'true' ||
    process.env.DEMO_ORDER_DISPATCH_ENABLED !== 'true' ||
    !tradingExecutionGate('DEMO');
  const nextTick = (globalForScheduler.__smartexitAutomationTickCount ?? 0) + 1;
  globalForScheduler.__smartexitAutomationTickCount = nextTick;
  let protectionFailures = 0;

  try {
    const { acquireWorkerLease, renewWorkerLease, releaseWorkerLease } = await import('./worker-lease');
    const hostname = os.hostname() || 'northflank-container';

    if (!globalForScheduler.__smartexitAutomationSignalsBound) {
      globalForScheduler.__smartexitAutomationSignalsBound = true;
      const onExit = () => {
        stopDemoAutomationLoop();
        void releaseWorkerLease(workerId).catch(() => {});
      };
      process.once('SIGTERM', onExit);
      process.once('SIGINT', onExit);
    }

    const leaseAttempt = await acquireWorkerLease({
      workerId,
      hostname,
      pid: process.pid,
      version: '2.1.0-northflank',
      environment: 'DEMO',
      ttlSeconds: 120,
      safeMode,
    });
    if (!leaseAttempt.ok) {
      return;
    }

    if (!safeMode) {
      const { reconcileBinanceDemoProtection, dispatchDemoExecution } = await import('./trading-execution');
      const reconciled = await reconcileBinanceDemoProtection(10).catch((err) => {
        console.warn('[Automation] Demo protection reconciliation error:', err instanceof Error ? err.message : err);
        return null;
      });
      if (reconciled && Array.isArray(reconciled.results)) {
        protectionFailures = reconciled.results.filter(
          (r) => r.status === 'FAILED' || r.status === 'PROTECTION_FAILED',
        ).length;
      }
      await dispatchDemoExecution([]).catch((err) => {
        console.warn('[Automation] Demo signal dispatch error:', err instanceof Error ? err.message : err);
      });
    }

    const v2 = await getScannerV2State().catch(() => null);
    let totalTradesExecuted = 0;
    try {
      const db = await import('./db'); const query = db.authQuery ?? db.query;
      const countRes = await query<{ cnt: string }>(
        `SELECT COUNT(*)::TEXT AS cnt FROM public.trade_executions WHERE environment = 'DEMO' AND execution_status IN ('PROTECTED', 'CLOSED', 'ENTRY_FILLED')`,
      );
      totalTradesExecuted = Number(countRes.rows[0]?.cnt ?? 0);
    } catch {}

    globalForScheduler.__smartexitAutomationFailures = 0;
    globalForScheduler.__smartexitAutomationLastError = null;
    await renewWorkerLease({
      workerId,
      tickCount: nextTick,
      activeCycle: v2?.cycleId ?? 'V2-RUNTIME',
      batchProgress: v2 ? `${v2.completedBatches}/${v2.totalBatches}` : '0/0',
      scannedPairsCount: v2?.successfulCount ?? 0,
      lastSuccessfulScanAt: v2?.lastSuccessfulScanAt ?? null,
      lastScanDurationMs: v2?.durationMs ?? undefined,
      lastCandidateCount: v2?.totalEligible ?? 0,
      lastQualifiedCount: v2?.qualifiedCount ?? 0,
      totalTradesExecuted,
      exchangeExecutionStatus: safeMode ? 'SAFE_MODE (READ_ONLY)' : 'DEMO_DISPATCH_ENABLED',
      protectionFailures,
      emergencyStopStatus: 'CLEAR',
      consecutiveFailures: 0,
      lastError: null,
      safeMode,
      ttlSeconds: 120,
    });
  } catch (err) {
    const failures = (globalForScheduler.__smartexitAutomationFailures ?? 0) + 1;
    globalForScheduler.__smartexitAutomationFailures = failures;
    const msg = err instanceof Error ? err.message.slice(0, 240) : 'Automation tick error';
    globalForScheduler.__smartexitAutomationLastError = msg;
    const { renewWorkerLease } = await import('./worker-lease').catch(() => ({ renewWorkerLease: null }));
    if (renewWorkerLease) {
      await renewWorkerLease({
        workerId,
        tickCount: nextTick,
        exchangeExecutionStatus: safeMode ? 'SAFE_MODE (READ_ONLY)' : 'DEGRADED',
        protectionFailures,
        consecutiveFailures: failures,
        lastError: msg,
        safeMode,
        ttlSeconds: 120,
      }).catch(() => {});
    }
  } finally {
    globalForScheduler.__smartexitAutomationBusy = false;
  }
}

export function startDemoAutomationLoop(): void {
  if (!isBackgroundScannerEnabled()) return;
  if (globalForScheduler.__smartexitAutomationTimer) return;
  const workerId = `northflank-${os.hostname() || 'worker'}-${INSTANCE_OWNER_ID.slice(0, 8)}`;
  setTimeout(() => {
    void runDemoAutomationTick(workerId);
  }, 5_000);
  globalForScheduler.__smartexitAutomationTimer = setInterval(() => {
    void runDemoAutomationTick(workerId);
  }, AUTOMATION_TICK_INTERVAL_MS);
}

export function stopDemoAutomationLoop(): void {
  if (globalForScheduler.__smartexitAutomationTimer) {
    clearInterval(globalForScheduler.__smartexitAutomationTimer);
    globalForScheduler.__smartexitAutomationTimer = null;
  }
}
