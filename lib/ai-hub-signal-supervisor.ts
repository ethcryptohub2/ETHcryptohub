import { z } from 'zod';
import type { MarketScannerCandidate } from '../smartexit/apps/api/src/services/market-scanner';
import type { ScalpingSetup } from './high-risk-scalping-types';
import {
  DEFAULT_SIGNAL_QUALITY_POLICY,
  evaluateSignalQuality,
  type SignalQualityInput,
} from './signal-quality-supervisor';

const HUB_ORIGIN = 'https://smartexit-ai-hub.vercel.app';
const MAX_BATCH_SIZE = 3;
const MAX_EVIDENCE_AGE_MS = 15 * 60_000;
const DEFAULT_HUB_RPM_LIMIT = 5;
const MAX_HUB_RPM_LIMIT = 60;
const MAX_RATE_LIMIT_RETRIES = 2;
const ADVISORY_CACHE_TTL_MS = 15 * 60_000;
const MAX_ADVISORY_CACHE_ENTRIES = 500;

function resolveHubMinSpacingMs(env: NodeJS.ProcessEnv): number {
  const configured = Number(env.SMARTEXIT_AI_HUB_RPM_LIMIT);
  const rpm = Number.isFinite(configured) && configured >= 1
    ? Math.min(MAX_HUB_RPM_LIMIT, Math.floor(configured))
    : DEFAULT_HUB_RPM_LIMIT;
  return Math.ceil(60_000 / rpm) + 250;
}

const liveAdvisoryCache = new Map<string, { advisory: AiHubSignalAdvisory; cachedAt: number }>();
let supervisorQueueTail: Promise<void> = Promise.resolve();
let lastGatewayRequestAt = 0;

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function enqueueSupervisorWork<T>(work: () => Promise<T>): Promise<T> {
  const run = supervisorQueueTail.then(work, work);
  supervisorQueueTail = run.then(() => undefined, () => undefined);
  return run;
}

function pruneLiveAdvisoryCache(now: number) {
  for (const [key, entry] of liveAdvisoryCache.entries()) {
    if (now - entry.cachedAt > ADVISORY_CACHE_TTL_MS) {
      liveAdvisoryCache.delete(key);
    }
  }
  while (liveAdvisoryCache.size > MAX_ADVISORY_CACHE_ENTRIES) {
    const oldest = liveAdvisoryCache.keys().next().value;
    if (!oldest) break;
    liveAdvisoryCache.delete(oldest);
  }
}

function parseRetryAfterMs(headerValue: string | null, attempt: number, minSpacingMs: number): number {
  const numericSeconds = headerValue ? Number(headerValue) : NaN;
  if (Number.isFinite(numericSeconds) && numericSeconds > 0) {
    return Math.min(15_000, Math.round(numericSeconds * 1000));
  }
  const baseBackoff = Math.max(2_000 * (2 ** attempt), minSpacingMs);
  return Math.min(15_000, baseBackoff);
}

type HighRiskSupervisorCandidate = ScalpingSetup & { lastCandleCloseAt: string };
type AiHubSupervisorOptions = {
  env?: NodeJS.ProcessEnv;
  fetcher?: typeof fetch;
  now?: () => number;
};
type PreparedSupervisorCandidate = {
  id: string;
  symbol: string;
  side: 'LONG' | 'SHORT';
  timeframe: string;
  inputFor: (now: number) => SignalQualityInput | null;
  evidenceFor: (input: SignalQualityInput, riskReward: number) => string[];
};

const responseSchema = z.object({
  request_id: z.string().min(1).max(100),
  decisions: z.array(z.object({
    id: z.string().min(1).max(100),
    decision: z.enum(['APPROVE', 'REJECT', 'WAIT']),
    quality_score: z.number().finite().min(0).max(100),
    evidence: z.array(z.string().max(500)).max(20),
    risks: z.array(z.string().max(500)).max(20),
  }).strict()).min(1).max(MAX_BATCH_SIZE),
  shadow_mode: z.literal(true),
  cached: z.boolean().optional(),
  provider: z.string().optional(),
  provider_type: z.string().optional(),
  model: z.string().optional(),
  input_tokens: z.number().int().min(0).optional(),
  output_tokens: z.number().int().min(0).optional(),
  total_tokens: z.number().int().min(0).optional(),
  latency_ms: z.number().finite().min(0).optional(),
}).strict();

export type AiHubSignalAdvisory =
  | {
      source: 'AI_HUB';
      decision: 'APPROVE' | 'REJECT' | 'WAIT';
      quality_score: number;
      evidence: string[];
      risks: string[];
      shadow_mode: true;
      cached?: boolean;
      latency_ms: number;
      request_id: string;
      provider?: string;
      provider_type?: string;
      model?: string;
      input_tokens?: number;
      output_tokens?: number;
      total_tokens?: number;
    }
  | {
      source: 'AI_HUB_GATE';
      status: 'WAIT';
      reason: string;
      shadow_mode: true;
      latency_ms?: number;
    };

export function isAiHubSignalSupervisorRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  const isStaging = env.VERCEL_ENV === 'preview' ||
    (env.VERCEL_ENV !== 'production' &&
      env.SMARTEXIT_DEPLOYMENT_ENV?.trim().toLowerCase() === 'staging');
  return isStaging && env.SMARTEXIT_AI_HUB_SIGNAL_SUPERVISOR_ENABLED === 'true';
}

export function isAiHubPaidUsageAuthorized(env: NodeJS.ProcessEnv = process.env): boolean {
  const budget = Number(env.SMARTEXIT_AI_HUB_DAILY_SPEND_LIMIT_USD);
  return env.SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED === 'true' &&
    env.SMARTEXIT_AI_HUB_PAID_CALLS_AUTHORIZED === 'true' &&
    Number.isFinite(budget) && budget > 0;
}

export function isAiHubSupervisorCallAuthorized(env: NodeJS.ProcessEnv = process.env): boolean {
  return isAiHubPaidUsageAuthorized(env) || env.SMARTEXIT_AI_FREE_USE_AUTHORIZED === 'true';
}

export function getAiHubSignalId(candidate: MarketScannerCandidate): string | null {
  const timestamp = Date.parse(candidate.lastCandleCloseAt ?? '');
  if (!Number.isFinite(timestamp) ||
      (candidate.side !== 'LONG' && candidate.side !== 'SHORT')) return null;
  return `${candidate.symbol}:${candidate.timeframe}:${candidate.side}:${timestamp}`;
}

export function getAiHubHighRiskSignalId(candidate: HighRiskSupervisorCandidate): string | null {
  const timestamp = Date.parse(candidate.lastCandleCloseAt);
  if (!Number.isFinite(timestamp) ||
      (candidate.side !== 'LONG' && candidate.side !== 'SHORT') ||
      !candidate.signalKey || candidate.signalKey.length > 80) return null;
  return `HIGH_RISK:${candidate.signalKey}`;
}

export type AiHubSupervisorTelemetrySnapshot = {
  requested: boolean;
  authorized: boolean;
  requestsSent: number;
  decisionsReceived: number;
  failures: number;
  lastRequestId: string | null;
  lastLatencyMs: number | null;
  lastProvider: string | null;
  lastModel: string | null;
  lastErrorCode: string | null;
  fallbackStatus: 'OK' | 'AI_UNAVAILABLE' | 'GATE_DISABLED';
  lastEvaluatedAt: string | null;
};

const supervisorTelemetry: AiHubSupervisorTelemetrySnapshot = {
  requested: false,
  authorized: false,
  requestsSent: 0,
  decisionsReceived: 0,
  failures: 0,
  lastRequestId: null,
  lastLatencyMs: null,
  lastProvider: null,
  lastModel: null,
  lastErrorCode: null,
  fallbackStatus: 'GATE_DISABLED',
  lastEvaluatedAt: null,
};

export function getAiHubSupervisorTelemetrySnapshot(): AiHubSupervisorTelemetrySnapshot {
  return {
    ...supervisorTelemetry,
    requested: isAiHubSignalSupervisorRequested(),
    authorized: isAiHubSupervisorCallAuthorized(),
  };
}

function waitAdvisory(reason: string, latencyMs?: number): AiHubSignalAdvisory {
  return {
    source: 'AI_HUB_GATE',
    status: 'WAIT',
    reason,
    shadow_mode: true,
    ...(latencyMs !== undefined ? { latency_ms: latencyMs } : {}),
  };
}

function finite(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function qualityInput(
  candidate: MarketScannerCandidate,
  btcRegime: SignalQualityInput['btcRegime'],
  now: number,
): SignalQualityInput | null {
  if (candidate.status !== 'READY' ||
      (candidate.side !== 'LONG' && candidate.side !== 'SHORT') ||
      !candidate.setup ||
      !candidate.lastCandleCloseAt ||
      !finite(candidate.score.value) ||
      !finite(candidate.supertrend.atr) ||
      !finite(candidate.relativeVolume) ||
      !finite(candidate.indicators.rsi14) ||
      !finite(candidate.indicators.macdLine) ||
      !finite(candidate.indicators.macdSignal) ||
      !finite(candidate.indicators.macdHistogram) ||
      !finite(candidate.indicators.adx14) ||
      !finite(candidate.indicators.rollingVwap20) ||
      !finite(candidate.ema.ema9) ||
      !finite(candidate.ema.ema20) ||
      !finite(candidate.ema.ema50) ||
      !finite(candidate.ema.ema200) ||
      (candidate.side === 'LONG' && (!finite(candidate.supportResistance.support) || candidate.supportResistance.support >= candidate.setup.entryPrice)) ||
      (candidate.side === 'SHORT' && (!finite(candidate.supportResistance.resistance) || candidate.supportResistance.resistance <= candidate.setup.entryPrice)) ||
      !finite(candidate.price) ||
      candidate.price <= 0) return null;

  const generatedAtMs = Date.parse(candidate.lastCandleCloseAt);
  if (!Number.isFinite(generatedAtMs) ||
      now < generatedAtMs ||
      now - generatedAtMs > MAX_EVIDENCE_AGE_MS) return null;

  const support = finite(candidate.supportResistance.support) ? candidate.supportResistance.support : null;
  const resistance = finite(candidate.supportResistance.resistance) ? candidate.supportResistance.resistance : null;
  const structureAligned = candidate.side === 'LONG'
    ? support !== null && support < candidate.setup.entryPrice && (resistance === null || resistance > candidate.setup.entryPrice)
    : resistance !== null && resistance > candidate.setup.entryPrice && (support === null || support < candidate.setup.entryPrice);

  return {
    scannerType: 'STANDARD',
    symbol: candidate.symbol,
    side: candidate.side,
    timeframe: candidate.timeframe,
    generatedAtMs,
    evaluatedAtMs: now,
    entryPrice: candidate.setup.entryPrice,
    stopLoss: candidate.setup.initialStop,
    tp1: candidate.setup.tp1,
    tp2: candidate.setup.tp2,
    tp3: candidate.setup.tp3,
    setupScore: candidate.score.value,
    quoteVolume24h: candidate.quoteVolume24h,
    relativeVolume: candidate.relativeVolume,
    atr: candidate.supertrend.atr,
    supertrend: candidate.supertrend.direction,
    emaDirection: candidate.ema.direction,
    btcRegime,
    structureAligned,
    rsi: candidate.indicators.rsi14,
    macdLine: candidate.indicators.macdLine,
    macdSignal: candidate.indicators.macdSignal,
    macdHistogram: candidate.indicators.macdHistogram,
    adx: candidate.indicators.adx14,
    vwap: candidate.indicators.rollingVwap20,
    ema9: candidate.ema.ema9,
    ema20: candidate.ema.ema20,
    ema50: candidate.ema.ema50,
    ema200: candidate.ema.ema200,
    support: candidate.supportResistance.support,
    resistance: candidate.supportResistance.resistance,
    priceChangePercent24h: candidate.priceChangePercent24h,
    duplicate: false,
    approvedToday: 0,
    consecutiveLosses: 0,
  };
}

function evidenceFor(candidate: MarketScannerCandidate, input: SignalQualityInput, netRiskReward: number): string[] {
  const side = input.side;
  const price = candidate.price!;
  const direction = side === 'LONG' ? 'BULLISH' : 'BEARISH';
  return [
    `Trend: EMA stack ${candidate.ema.direction}; SuperTrend ${candidate.supertrend.direction}; proposed ${direction}.`,
    `EMA 9/20/50/200: ${input.ema9}/${input.ema20}/${input.ema50}/${input.ema200}.`,
    `Market structure: support ${input.support}, resistance ${input.resistance}, aligned ${input.structureAligned}.`,
    `RSI-14 ${input.rsi}; MACD line ${input.macdLine}, signal ${input.macdSignal}, histogram ${input.macdHistogram}.`,
    `ADX-14 ${input.adx}; rolling VWAP-20 ${input.vwap}; price ${price}.`,
    `Volume/liquidity: 24h quote volume ${input.quoteVolume24h}; relative volume ${input.relativeVolume}.`,
    `Volatility: ATR ${input.atr}; stop ${input.stopLoss}; TP1 ${input.tp1}; TP2 ${input.tp2}; TP3 ${input.tp3}.`,
    `BTC regime: ${input.btcRegime}; net risk/reward ${netRiskReward}.`,
  ];
}

function highRiskQualityInput(candidate: HighRiskSupervisorCandidate, now: number): SignalQualityInput | null {
  const context = candidate.context;
  const generatedAtMs = Date.parse(candidate.lastCandleCloseAt);
  const tp3 = candidate.tp3 ?? candidate.tp2;
  if (!Number.isFinite(generatedAtMs) ||
      now < generatedAtMs ||
      now - generatedAtMs > MAX_EVIDENCE_AGE_MS ||
      !finite(candidate.score) ||
      !finite(candidate.entryPrice) ||
      !finite(candidate.stop) ||
      !finite(candidate.tp1) ||
      !finite(candidate.tp2) ||
      !finite(tp3) ||
      !finite(context.quoteVolume24h) ||
      !finite(context.relativeVolume) ||
      !finite(context.atr) ||
      !finite(context.rsi) ||
      !finite(context.macdLine) ||
      !finite(context.macdSignal) ||
      !finite(context.macdHistogram) ||
      !finite(context.adx) ||
      !finite(context.vwap) ||
      !finite(context.ema9) ||
      !finite(context.ema20) ||
      typeof context.structureAligned !== 'boolean' ||
      (context.supertrend !== 'BULLISH' && context.supertrend !== 'BEARISH')) return null;

  return {
    scannerType: 'HIGH_RISK',
    symbol: candidate.symbol,
    side: candidate.side,
    timeframe: candidate.timeframe,
    generatedAtMs,
    evaluatedAtMs: now,
    entryPrice: candidate.entryPrice,
    stopLoss: candidate.stop,
    tp1: candidate.tp1,
    tp2: candidate.tp2,
    tp3,
    setupScore: candidate.score,
    quoteVolume24h: context.quoteVolume24h,
    relativeVolume: context.relativeVolume,
    atr: context.atr,
    supertrend: context.supertrend,
    emaDirection: context.ema9 > context.ema20 ? 'BULLISH' : 'BEARISH',
    btcRegime: context.btcDirection,
    structureAligned: context.structureAligned,
    rsi: context.rsi,
    macdLine: context.macdLine,
    macdSignal: context.macdSignal,
    macdHistogram: context.macdHistogram,
    adx: context.adx,
    vwap: context.vwap,
    ema9: context.ema9,
    ema20: context.ema20,
    duplicate: false,
    approvedToday: 0,
    consecutiveLosses: 0,
  };
}

function highRiskEvidenceFor(
  candidate: HighRiskSupervisorCandidate,
  input: SignalQualityInput,
  netRiskReward: number,
): string[] {
  const direction = input.side === 'LONG' ? 'BULLISH' : 'BEARISH';
  return [
    candidate.context.warning,
    `Trend: EMA 9/20 ${input.ema9}/${input.ema20}; SuperTrend ${input.supertrend}; proposed ${direction}.`,
    `Market structure: breakout level ${candidate.context.breakoutLevel}; aligned ${input.structureAligned}.`,
    `RSI-14 ${input.rsi}; MACD line ${input.macdLine}, signal ${input.macdSignal}, histogram ${input.macdHistogram}.`,
    `ADX-14 ${input.adx}; rolling VWAP-20 ${input.vwap}; entry ${input.entryPrice}.`,
    `Volume/liquidity: 24h quote volume ${input.quoteVolume24h}; relative volume ${input.relativeVolume}.`,
    `Volatility: ATR ${input.atr}; stop ${input.stopLoss}; TP1 ${input.tp1}; TP2 ${input.tp2}; TP3 ${input.tp3}.`,
    `BTC regime: ${input.btcRegime}; net risk/reward ${netRiskReward}.`,
  ];
}

async function requestPreparedSupervisorAdvisories(
  candidates: readonly PreparedSupervisorCandidate[],
  options: AiHubSupervisorOptions = {},
): Promise<Map<string, AiHubSignalAdvisory> | null> {
  const env = options.env ?? process.env;
  if (!isAiHubSignalSupervisorRequested(env)) return null;

  const decisions = new Map<string, AiHubSignalAdvisory>();
  if (!isAiHubSupervisorCallAuthorized(env)) {
    for (const candidate of candidates) {
      decisions.set(candidate.id, waitAdvisory('PAID_USAGE_NOT_AUTHORIZED'));
    }
    return decisions;
  }
  supervisorTelemetry.requested = true;
  supervisorTelemetry.authorized = true;
  if (supervisorTelemetry.fallbackStatus === 'GATE_DISABLED') {
    supervisorTelemetry.fallbackStatus = 'OK';
  }

  const inputs = new Map<string, {
    candidate: PreparedSupervisorCandidate;
    input: SignalQualityInput;
    riskReward: number;
  }>();
  const now = options.now?.() ?? Date.now();
  const useLiveCache = !options.fetcher;
  if (useLiveCache) pruneLiveAdvisoryCache(now);

  const seenPreparedIds = new Set<string>();
  for (const candidate of candidates) {
    if (seenPreparedIds.has(candidate.id)) continue;
    seenPreparedIds.add(candidate.id);
    if (useLiveCache) {
      const cachedEntry = liveAdvisoryCache.get(candidate.id);
      if (cachedEntry && now - cachedEntry.cachedAt <= ADVISORY_CACHE_TTL_MS) {
        decisions.set(candidate.id, cachedEntry.advisory);
        continue;
      }
    }
    const input = candidate.inputFor(now);
    if (!input) {
      decisions.set(candidate.id, waitAdvisory('TECHNICAL_EVIDENCE_MISSING_OR_STALE'));
      continue;
    }
    const quality = evaluateSignalQuality(input, DEFAULT_SIGNAL_QUALITY_POLICY);
    if (!quality.approved || quality.score < 90 || quality.riskReward === null || quality.riskReward < 2) {
      decisions.set(candidate.id, waitAdvisory('TECHNICAL_PREFILTER_REJECTED'));
      continue;
    }
    inputs.set(candidate.id, { candidate, input, riskReward: quality.riskReward ?? 0 });
  }

  if (!inputs.size) return decisions;

  const apiKey = env.AI_GATEWAY_API_KEY?.trim();
  const gatewayUrl = env.AI_GATEWAY_URL?.trim();
  let endpoint: URL;
  try {
    endpoint = new URL(gatewayUrl ?? '');
  } catch {
    for (const id of inputs.keys()) decisions.set(id, waitAdvisory('AI_HUB_GATEWAY_NOT_CONFIGURED'));
    return decisions;
  }
  if (!apiKey || endpoint.origin !== HUB_ORIGIN ||
      endpoint.pathname !== '/' || endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash) {
    for (const id of inputs.keys()) decisions.set(id, waitAdvisory('AI_HUB_GATEWAY_CONFIGURATION_INVALID'));
    return decisions;
  }

  const fetcher = options.fetcher ?? fetch;
  const minSpacingMs = options.fetcher ? 0 : resolveHubMinSpacingMs(env);
  const ids = [...inputs.keys()].sort();

  await enqueueSupervisorWork(async () => {
    for (let offset = 0; offset < ids.length; offset += MAX_BATCH_SIZE) {
      const batchIds = ids.slice(offset, offset + MAX_BATCH_SIZE);
      const activeIds: string[] = [];
      const currentCheckMs = options.now?.() ?? Date.now();
      for (const id of batchIds) {
        const entry = inputs.get(id)!;
        if (currentCheckMs - entry.input.generatedAtMs > MAX_EVIDENCE_AGE_MS) {
          decisions.set(id, waitAdvisory('AI_HUB_SIGNAL_EXPIRED'));
        } else {
          activeIds.push(id);
        }
      }
      if (!activeIds.length) continue;

      const signals = activeIds.map(id => {
        const { candidate, input, riskReward } = inputs.get(id)!;
        return {
          id,
          symbol: candidate.symbol,
          direction: candidate.side === 'LONG' ? 'BUY' as const : 'SELL' as const,
          timeframe: candidate.timeframe,
          market_timestamp: new Date(input.generatedAtMs).toISOString(),
          evidence: candidate.evidenceFor(input, riskReward),
        };
      });

      let completed = false;
      for (let attempt = 0; attempt <= MAX_RATE_LIMIT_RETRIES && !completed; attempt += 1) {
        try {
          if (minSpacingMs > 0) {
            const elapsed = Date.now() - lastGatewayRequestAt;
            if (elapsed < minSpacingMs) {
              await sleep(minSpacingMs - elapsed);
            }
          }
          const preSendNow = options.now?.() ?? Date.now();
          if (activeIds.some(id => preSendNow - inputs.get(id)!.input.generatedAtMs > MAX_EVIDENCE_AGE_MS)) {
            for (const id of activeIds) decisions.set(id, waitAdvisory('AI_HUB_SIGNAL_EXPIRED'));
            completed = true;
            continue;
          }
          const requestStartedAt = Date.now();
          lastGatewayRequestAt = requestStartedAt;
          supervisorTelemetry.requestsSent += 1;
          supervisorTelemetry.lastEvaluatedAt = new Date(requestStartedAt).toISOString();
          const response = await fetcher(`${endpoint.origin}/api/v1/signals/supervisor`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${apiKey}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ signals }),
            redirect: 'error',
            signal: AbortSignal.timeout(35_000),
          });
          if (response.status === 429 && attempt < MAX_RATE_LIMIT_RETRIES) {
            const backoffMs = parseRetryAfterMs(response.headers?.get?.('retry-after') ?? null, attempt, minSpacingMs);
            const afterBackoff = (options.now?.() ?? Date.now()) + backoffMs;
            if (activeIds.some(id => afterBackoff - inputs.get(id)!.input.generatedAtMs > MAX_EVIDENCE_AGE_MS)) {
              for (const id of activeIds) decisions.set(id, waitAdvisory('AI_HUB_SIGNAL_EXPIRED'));
              completed = true;
              continue;
            }
            console.warn(`[ai-hub-signal-supervisor] HTTP 429 rate-limited; retrying batch in ${backoffMs}ms (attempt ${attempt + 1}/${MAX_RATE_LIMIT_RETRIES}).`);
            await sleep(backoffMs);
            continue;
          }
          if (!response.ok) {
            const failLatencyMs = Math.max(0, Date.now() - requestStartedAt);
            const errCode = `AI_HUB_HTTP_${response.status}`;
            supervisorTelemetry.failures += 1;
            supervisorTelemetry.lastErrorCode = errCode;
            supervisorTelemetry.lastLatencyMs = failLatencyMs;
            supervisorTelemetry.fallbackStatus = 'AI_UNAVAILABLE';
            console.error(`[ai-hub-signal-supervisor] batch rejected with HTTP ${response.status}.`);
            for (const id of activeIds) decisions.set(id, waitAdvisory(errCode, failLatencyMs));
            completed = true;
            continue;
          }

          const parsed = responseSchema.safeParse(await response.json().catch(() => null));
          if (!parsed.success) {
            const failLatencyMs = Math.max(0, Date.now() - requestStartedAt);
            supervisorTelemetry.failures += 1;
            supervisorTelemetry.lastErrorCode = 'AI_HUB_RESPONSE_INVALID';
            supervisorTelemetry.lastLatencyMs = failLatencyMs;
            supervisorTelemetry.fallbackStatus = 'AI_UNAVAILABLE';
            console.error('[ai-hub-signal-supervisor] response did not match the supervisor contract.');
            for (const id of activeIds) decisions.set(id, waitAdvisory('AI_HUB_RESPONSE_INVALID', failLatencyMs));
            completed = true;
            continue;
          }

          const returnedIds = parsed.data.decisions.map(decision => decision.id);
          const expected = new Set(activeIds);
          const returned = new Set(returnedIds);
          if (returned.size !== activeIds.length ||
              returnedIds.length !== activeIds.length ||
              [...expected].some(id => !returned.has(id))) {
            console.error('[ai-hub-signal-supervisor] response omitted or duplicated signal decisions.');
            for (const id of activeIds) decisions.set(id, waitAdvisory('AI_HUB_RESPONSE_INCOMPLETE'));
            completed = true;
            continue;
          }

          const latencyMs = Math.max(0, Date.now() - requestStartedAt);
          const hubLatencyMs = parsed.data.latency_ms ?? latencyMs;
          supervisorTelemetry.decisionsReceived += parsed.data.decisions.length;
          supervisorTelemetry.lastRequestId = parsed.data.request_id;
          supervisorTelemetry.lastLatencyMs = hubLatencyMs;
          supervisorTelemetry.lastProvider = parsed.data.provider ?? null;
          supervisorTelemetry.lastModel = parsed.data.model ?? null;
          supervisorTelemetry.lastErrorCode = null;
          supervisorTelemetry.fallbackStatus = 'OK';
          const inputTokens = parsed.data.input_tokens;
          const outputTokens = parsed.data.output_tokens;
          const totalTokens = parsed.data.total_tokens ??
            (inputTokens !== undefined && outputTokens !== undefined
              ? inputTokens + outputTokens
              : undefined);
          const cacheTimestamp = Date.now();
          for (const decision of parsed.data.decisions) {
            const advisory: AiHubSignalAdvisory = {
              source: 'AI_HUB',
              decision: decision.decision,
              quality_score: decision.quality_score,
              evidence: decision.evidence,
              risks: decision.risks,
              shadow_mode: true,
              ...(parsed.data.cached !== undefined ? { cached: parsed.data.cached } : {}),
              latency_ms: hubLatencyMs,
              request_id: parsed.data.request_id,
              ...(parsed.data.provider ? { provider: parsed.data.provider } : {}),
              ...(parsed.data.provider_type ? { provider_type: parsed.data.provider_type } : {}),
              ...(parsed.data.model ? { model: parsed.data.model } : {}),
              ...(inputTokens !== undefined ? { input_tokens: inputTokens } : {}),
              ...(outputTokens !== undefined ? { output_tokens: outputTokens } : {}),
              ...(totalTokens !== undefined ? { total_tokens: totalTokens } : {}),
            };
            decisions.set(decision.id, advisory);
            if (useLiveCache) {
              liveAdvisoryCache.set(decision.id, { advisory, cachedAt: cacheTimestamp });
            }
          }
          completed = true;
        } catch (error) {
          const code = error instanceof Error && error.name === 'TimeoutError'
            ? 'AI_HUB_TIMEOUT'
            : 'AI_HUB_REQUEST_FAILED';
          console.error(`[ai-hub-signal-supervisor] ${code}.`);
          for (const id of activeIds) decisions.set(id, waitAdvisory(code));
          completed = true;
        }
      }
    }
  });

  return decisions;
}

export async function requestAiHubSignalAdvisories(
  candidates: readonly MarketScannerCandidate[],
  btcRegime: SignalQualityInput['btcRegime'],
  options: AiHubSupervisorOptions = {},
): Promise<Map<string, AiHubSignalAdvisory> | null> {
  const prepared: PreparedSupervisorCandidate[] = [];
  for (const candidate of candidates) {
    if (candidate.status !== 'READY' ||
        (candidate.side !== 'LONG' && candidate.side !== 'SHORT')) continue;
    const id = getAiHubSignalId(candidate);
    if (!id) continue;
    prepared.push({
      id,
      symbol: candidate.symbol,
      side: candidate.side,
      timeframe: candidate.timeframe,
      inputFor: now => qualityInput(candidate, btcRegime, now),
      evidenceFor: (input, riskReward) => evidenceFor(candidate, input, riskReward),
    });
  }
  return requestPreparedSupervisorAdvisories(prepared, options);
}

export async function requestAiHubHighRiskSignalAdvisories(
  candidates: readonly HighRiskSupervisorCandidate[],
  options: AiHubSupervisorOptions = {},
): Promise<Map<string, AiHubSignalAdvisory> | null> {
  const prepared: PreparedSupervisorCandidate[] = [];
  for (const candidate of candidates) {
    const id = getAiHubHighRiskSignalId(candidate);
    if (!id) continue;
    prepared.push({
      id,
      symbol: candidate.symbol,
      side: candidate.side,
      timeframe: candidate.timeframe,
      inputFor: now => highRiskQualityInput(candidate, now),
      evidenceFor: (input, riskReward) => highRiskEvidenceFor(candidate, input, riskReward),
    });
  }
  return requestPreparedSupervisorAdvisories(prepared, options);
}
