import { z } from 'zod';
import type { MarketScannerCandidate } from '../smartexit/apps/api/src/services/market-scanner';
import {
  DEFAULT_SIGNAL_QUALITY_POLICY,
  evaluateSignalQuality,
  type SignalQualityInput,
} from './signal-quality-supervisor';

const HUB_ORIGIN = 'https://smartexit-ai-hub.vercel.app';
const MAX_BATCH_SIZE = 50;
const MAX_EVIDENCE_AGE_MS = 15 * 60_000;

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
    }
  | {
      source: 'AI_HUB_GATE';
      status: 'WAIT';
      reason: string;
      shadow_mode: true;
    };

export function isAiHubSignalSupervisorRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  const isStaging = env.VERCEL_ENV === 'preview' ||
    (env.VERCEL_ENV !== 'production' &&
      env.SMARTEXIT_DEPLOYMENT_ENV?.trim().toLowerCase() === 'staging');
  return isStaging && env.SMARTEXIT_AI_HUB_SIGNAL_SUPERVISOR_ENABLED === 'true';
}

export function isAiHubPaidUsageAuthorized(env: NodeJS.ProcessEnv = process.env): boolean {
  const budget = Number(env.SMARTEXIT_AI_HUB_DAILY_SPEND_LIMIT_USD);
  return env.SMARTEXIT_AI_HUB_PAID_CALLS_AUTHORIZED === 'true' &&
    Number.isFinite(budget) && budget > 0;
}

export function getAiHubSignalId(candidate: MarketScannerCandidate): string | null {
  const timestamp = Date.parse(candidate.lastCandleCloseAt ?? '');
  if (!Number.isFinite(timestamp) ||
      (candidate.side !== 'LONG' && candidate.side !== 'SHORT')) return null;
  return `${candidate.symbol}:${candidate.timeframe}:${candidate.side}:${timestamp}`;
}

function waitAdvisory(reason: string): AiHubSignalAdvisory {
  return { source: 'AI_HUB_GATE', status: 'WAIT', reason, shadow_mode: true };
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
      !finite(candidate.supportResistance.support) ||
      !finite(candidate.supportResistance.resistance) ||
      !finite(candidate.price) ||
      candidate.price <= 0) return null;

  const generatedAtMs = Date.parse(candidate.lastCandleCloseAt);
  if (!Number.isFinite(generatedAtMs) ||
      now < generatedAtMs ||
      now - generatedAtMs > MAX_EVIDENCE_AGE_MS) return null;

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
    structureAligned: candidate.supportResistance.support < candidate.setup.entryPrice &&
      candidate.supportResistance.resistance > candidate.setup.entryPrice,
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

export async function requestAiHubSignalAdvisories(
  candidates: readonly MarketScannerCandidate[],
  btcRegime: SignalQualityInput['btcRegime'],
  options: {
    env?: NodeJS.ProcessEnv;
    fetcher?: typeof fetch;
    now?: () => number;
  } = {},
): Promise<Map<string, AiHubSignalAdvisory> | null> {
  const env = options.env ?? process.env;
  if (!isAiHubSignalSupervisorRequested(env)) return null;

  const readyCandidates = candidates.filter(candidate =>
    candidate.status === 'READY' &&
    (candidate.side === 'LONG' || candidate.side === 'SHORT'),
  );
  const decisions = new Map<string, AiHubSignalAdvisory>();
  const readyIds = readyCandidates
    .map(candidate => getAiHubSignalId(candidate))
    .filter((id): id is string => id !== null);
  if (!isAiHubPaidUsageAuthorized(env)) {
    for (const id of readyIds) decisions.set(id, waitAdvisory('PAID_USAGE_NOT_AUTHORIZED'));
    return decisions;
  }

  const inputs = new Map<string, { candidate: MarketScannerCandidate; input: SignalQualityInput }>();
  const now = options.now?.() ?? Date.now();

  for (const candidate of readyCandidates) {
    const id = getAiHubSignalId(candidate);
    if (!id) continue;
    const input = qualityInput(candidate, btcRegime, now);
    if (!input) {
      decisions.set(id, waitAdvisory('TECHNICAL_EVIDENCE_MISSING_OR_STALE'));
      continue;
    }
    const quality = evaluateSignalQuality(input, DEFAULT_SIGNAL_QUALITY_POLICY);
    if (!quality.approved) {
      decisions.set(id, waitAdvisory('TECHNICAL_PREFILTER_REJECTED'));
      continue;
    }
    inputs.set(id, { candidate, input });
  }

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
  const ids = [...inputs.keys()].sort();
  for (let offset = 0; offset < ids.length; offset += MAX_BATCH_SIZE) {
    const batchIds = ids.slice(offset, offset + MAX_BATCH_SIZE);
    const signals = batchIds.map(id => {
      const { candidate, input } = inputs.get(id)!;
      const timestamp = new Date(input.generatedAtMs).toISOString();
      const quality = evaluateSignalQuality(input);
      return {
        id,
        symbol: candidate.symbol,
        direction: input.side === 'LONG' ? 'BUY' as const : 'SELL' as const,
        timeframe: candidate.timeframe,
        market_timestamp: timestamp,
        evidence: evidenceFor(candidate, input, quality.riskReward ?? 0),
      };
    });

    try {
      const requestStartedAt = Date.now();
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
      if (!response.ok) {
        console.error(`[ai-hub-signal-supervisor] batch rejected with HTTP ${response.status}.`);
        for (const id of batchIds) decisions.set(id, waitAdvisory(`AI_HUB_HTTP_${response.status}`));
        continue;
      }

      const parsed = responseSchema.safeParse(await response.json().catch(() => null));
      if (!parsed.success) {
        console.error('[ai-hub-signal-supervisor] response did not match the supervisor contract.');
        for (const id of batchIds) decisions.set(id, waitAdvisory('AI_HUB_RESPONSE_INVALID'));
        continue;
      }

      const returnedIds = parsed.data.decisions.map(decision => decision.id);
      const expected = new Set(batchIds);
      const returned = new Set(returnedIds);
      if (returned.size !== batchIds.length ||
          returnedIds.length !== batchIds.length ||
          [...expected].some(id => !returned.has(id))) {
        console.error('[ai-hub-signal-supervisor] response omitted or duplicated signal decisions.');
        for (const id of batchIds) decisions.set(id, waitAdvisory('AI_HUB_RESPONSE_INCOMPLETE'));
        continue;
      }

      const latencyMs = Math.max(0, Date.now() - requestStartedAt);
      for (const decision of parsed.data.decisions) {
        decisions.set(decision.id, {
          source: 'AI_HUB',
          decision: decision.decision,
          quality_score: decision.quality_score,
          evidence: decision.evidence,
          risks: decision.risks,
          shadow_mode: true,
          ...(parsed.data.cached !== undefined ? { cached: parsed.data.cached } : {}),
          latency_ms: latencyMs,
          request_id: parsed.data.request_id,
          ...(parsed.data.provider ? { provider: parsed.data.provider } : {}),
          ...(parsed.data.provider_type ? { provider_type: parsed.data.provider_type } : {}),
          ...(parsed.data.model ? { model: parsed.data.model } : {}),
        });
      }
    } catch (error) {
      const code = error instanceof Error && error.name === 'TimeoutError'
        ? 'AI_HUB_TIMEOUT'
        : 'AI_HUB_REQUEST_FAILED';
      console.error(`[ai-hub-signal-supervisor] ${code}.`);
      for (const id of batchIds) decisions.set(id, waitAdvisory(code));
    }
  }

  return decisions;
}
