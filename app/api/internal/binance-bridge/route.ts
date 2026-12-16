import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { safeEqual } from '../../../../lib/auth';
import { readBinanceBridgeStatus, saveBinanceBridgeIngest } from '../../../../lib/binance-bridge-store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const noStore = { 'Cache-Control': 'no-store' };

function isAuthorizedBridgeRequest(request: NextRequest): boolean {
  const bearer = request.headers.get('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  const workerHeader = request.headers.get('x-worker-secret')?.trim();
  const token = bearer || workerHeader;
  if (!token || token.length < 16) return false;

  const candidates = [
    process.env.MARKET_DATA_INGEST_SECRET,
    process.env.MARKET_DATA_INGEST_SECRET_PREVIOUS,
    process.env.WORKER_SECRET,
    process.env.CRON_SECRET,
  ].filter((s): s is string => typeof s === 'string' && s.trim().length >= 16);

  return candidates.some((expected) => safeEqual(expected.trim(), token));
}

const candleSchema = z.object({
  symbol: z.string().trim().min(5).max(32),
  openTime: z.number().finite().positive(),
  closeTime: z.number().finite().positive(),
  high: z.number().finite().positive(),
  low: z.number().finite().positive(),
  close: z.number().finite().positive(),
  volume: z.number().finite().nonnegative(),
  isClosed: z.literal(true),
  sourceTimestamp: z.number().finite().positive(),
});

const tickerSchema = z.object({
  symbol: z.string().trim().min(5).max(32),
  lastPrice: z.number().finite().positive(),
  quoteVolume24h: z.number().finite().nonnegative(),
  priceChangePercent24h: z.number().finite(),
  sourceTimestamp: z.number().finite().positive(),
});

const ingestBodySchema = z.object({
  workerId: z.string().trim().min(3).max(120),
  runId: z.string().trim().min(3).max(120),
  region: z.string().trim().min(2).max(64).default('in-bom-local'),
  timeframe: z.enum(['1m', '3m', '5m', '15m', '1h', '4h']).default('15m'),
  heartbeatAt: z.string().trim().min(10).max(64),
  wsConnected: z.boolean(),
  eligibleCount: z.number().int().nonnegative().default(0),
  lastError: z.string().max(300).nullable().optional(),
  tickers: z.array(tickerSchema).max(600).default([]),
  candles: z.array(candleSchema).max(500).default([]),
});

export async function GET(request: NextRequest) {
  if (!isAuthorizedBridgeRequest(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: noStore });
  }
  const status = await readBinanceBridgeStatus();
  return NextResponse.json({ ok: true, ...status }, { headers: noStore });
}

export async function POST(request: NextRequest) {
  if (!isAuthorizedBridgeRequest(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: noStore });
  }

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON payload.' }, { status: 400, headers: noStore });
  }

  const parsed = ingestBodySchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json({ error: 'Validation failed.' }, { status: 400, headers: noStore });
  }

  const now = Date.now();
  const hbMs = Date.parse(parsed.data.heartbeatAt);
  if (!Number.isFinite(hbMs) || hbMs > now + 10_000 || now - hbMs > 120_000) {
    return NextResponse.json({ error: 'Stale or future-dated bridge heartbeat.' }, { status: 422, headers: noStore });
  }

  const validCandles = parsed.data.candles.filter(
    (c) =>
      c.closeTime > c.openTime &&
      c.high >= c.low &&
      c.sourceTimestamp <= now + 10_000 &&
      now - c.sourceTimestamp <= 30 * 60_000,
  );

  const saved = await saveBinanceBridgeIngest({
    workerId: parsed.data.workerId,
    runId: parsed.data.runId,
    region: parsed.data.region,
    timeframe: parsed.data.timeframe,
    heartbeatAt: parsed.data.heartbeatAt,
    wsConnected: parsed.data.wsConnected,
    eligibleCount: parsed.data.eligibleCount,
    lastError: parsed.data.lastError ?? null,
    tickers: parsed.data.tickers,
    candles: validCandles,
    now,
  });

  return NextResponse.json(
    {
      ok: true,
      runId: parsed.data.runId,
      acceptedCandles: saved.acceptedCandles,
      rejectedCandles: parsed.data.candles.length - validCandles.length,
      acceptedTickers: saved.acceptedTickers,
      expiresAt: saved.expiresAt,
    },
    { headers: noStore },
  );
}
