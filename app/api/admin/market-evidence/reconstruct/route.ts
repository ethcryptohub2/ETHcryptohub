import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { AuthError, requireAdmin } from '@/lib/auth';
import { validCsrf } from '@/lib/http';
import { query } from '@/lib/db';
import JSZip from 'jszip';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const noStore = { 'Cache-Control': 'no-store' };

const schema = z.object({ limit: z.number().int().min(1).max(500).default(500) }).strict();

function ema(values: number[], period: number): number | null {
  if (values.length === 0) return null;
  const multiplier = 2 / (period + 1);
  let result = values[0];
  for (let index = 1; index < values.length; index++) {
    result = (values[index] - result) * multiplier + result;
  }
  return result;
}

function rsi(values: number[], period = 14): number | null {
  if (values.length < period + 1) return null;
  let gains = 0;
  let losses = 0;
  for (let index = values.length - period; index < values.length; index++) {
    const change = values[index] - values[index - 1];
    if (change >= 0) gains += change;
    else losses += Math.abs(change);
  }
  if (losses === 0) return 100;
  return 100 - (100 / (1 + gains / losses));
}

function atr(candles: Array<{ high: number; low: number; close: number }>, period = 14): number | null {
  if (candles.length < period + 1) return null;
  const recent = candles.slice(-period);
  let previousClose = candles[candles.length - period - 1]?.close ?? recent[0].close;
  let sum = 0;
  for (const candle of recent) {
    sum += Math.max(
      candle.high - candle.low,
      Math.abs(candle.high - previousClose),
      Math.abs(candle.low - previousClose),
    );
    previousClose = candle.close;
  }
  return sum / recent.length;
}

async function archiveKlines(symbol: string, interval: '5m' | '15m', endTimeMs: number) {
  const intervalMs = interval === '5m' ? 300_000 : 900_000;
  const startMs = endTimeMs - intervalMs * 300;
  const dates = new Set<string>();
  for (let time = startMs; time <= endTimeMs; time += 86_400_000) {
    dates.add(new Date(time).toISOString().slice(0, 10));
  }
  dates.add(new Date(endTimeMs).toISOString().slice(0, 10));

  const candles: Array<{ openTime: number; closeTime: number; open: number; high: number; low: number; close: number; volume: number; quoteVolume: number }> = [];
  for (const date of dates) {
    const url = `https://data.binance.vision/data/futures/um/daily/klines/${symbol}/${interval}/${symbol}-${interval}-${date}.zip`;
    const response = await fetch(url, { headers: { Accept: 'application/zip' }, redirect: 'error' });
    if (!response.ok) continue;
    const zip = await JSZip.loadAsync(await response.arrayBuffer());
    const csvName = Object.keys(zip.files).find((name) => name.endsWith('.csv'));
    if (!csvName) continue;
    const csv = await zip.files[csvName].async('string');
    for (const line of csv.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const row = line.split(',');
      if (row.length < 12) continue;
      const openTime = Number(row[0]);
      const closeTime = Number(row[6]);
      if (!Number.isSafeInteger(openTime) || !Number.isSafeInteger(closeTime) ||
          closeTime >= endTimeMs || openTime < startMs) continue;
      candles.push({
        openTime,
        closeTime,
        open: Number(row[1]),
        high: Number(row[2]),
        low: Number(row[3]),
        close: Number(row[4]),
        volume: Number(row[5]),
        quoteVolume: Number(row[7]),
      });
    }
  }
  return candles.sort((a, b) => a.openTime - b.openTime);
}

async function publicKlines(symbol: string, interval: '5m' | '15m', endTimeMs: number) {
  const endpoints = [
    'https://fapi.binance.com/fapi/v1/klines',
    'https://api.binance.com/api/v3/klines',
    'https://data-api.binance.vision/api/v3/klines',
  ];
  let raw: unknown = null;
  let lastStatus = 0;
  for (const endpoint of endpoints) {
    const url = new URL(endpoint);
    url.searchParams.set('symbol', symbol);
    url.searchParams.set('interval', interval);
    url.searchParams.set('endTime', String(endTimeMs));
    url.searchParams.set('limit', '500');
    const response = await fetch(url, { headers: { Accept: 'application/json' }, redirect: 'error' }).catch(() => null);
    if (!response) continue;
    lastStatus = response.status;
    if (response.ok) {
      raw = await response.json();
      break;
    }
  }
  if (!raw) {
    const archived = await archiveKlines(symbol, interval, endTimeMs).catch(() => []);
    if (archived.length >= 30) return archived;
    throw new Error(`BINANCE_PUBLIC_KLINES_${lastStatus}`);
  }
  if (!Array.isArray(raw)) throw new Error('INVALID_KLINES_RESPONSE');
  return raw.map((row) => ({
    openTime: Number(row[0]),
    closeTime: Number(row[6]),
    open: Number(row[1]),
    high: Number(row[2]),
    low: Number(row[3]),
    close: Number(row[4]),
    volume: Number(row[5]),
    quoteVolume: Number(row[7]),
  })).filter((row) =>
    Number.isSafeInteger(row.openTime) &&
    Number.isSafeInteger(row.closeTime) &&
    row.closeTime < endTimeMs,
  );
}

export async function POST(request: NextRequest) {
  try {
    await requireAdmin();
    if (!await validCsrf(request)) {
      return NextResponse.json({ error: 'Invalid CSRF' }, { status: 403, headers: noStore });
    }
    const parsed = schema.safeParse(await request.json().catch(() => ({ limit: 500 })));
    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid reconstruction limit.' }, { status: 422, headers: noStore });
    }
    const boundedLimit = Math.min(parsed.data.limit, 200);
    const result = await query<{
      snapshot_id: string;
      symbol: string;
      timeframe: string;
      generated_at: string;
      indicator_snapshot: Record<string, unknown> | null;
      volume_snapshot: Record<string, unknown> | null;
      market_structure_snapshot: Record<string, unknown> | null;
      derivatives_snapshot: Record<string, unknown> | null;
    }>(`
      SELECT r.id::text AS snapshot_id,s.symbol,s.timeframe,s.generated_at::text,
             r.indicator_snapshot,r.volume_snapshot,r.market_structure_snapshot,r.derivatives_snapshot
        FROM public.market_signals s
        JOIN public.signal_research_snapshots r ON r.signal_id=s.id
       WHERE s.generated_at < NOW()-INTERVAL '15 minutes'
          AND (
            COALESCE(r.derivatives_snapshot->>'btcRegime','') = ''
            OR COALESCE(r.indicator_snapshot->'context'->>'atr','') = ''
            OR COALESCE(r.market_structure_snapshot->>'source','') = ''
          )
       ORDER BY s.generated_at DESC
       LIMIT $1
    `, [boundedLimit]);

    let reconstructed = 0;
    let skipped = 0;
    const skippedReasons: Record<string, number> = {};
    for (const row of result.rows) {
      const endTimeMs = Date.parse(row.generated_at);
      if (!Number.isSafeInteger(endTimeMs) || endTimeMs <= 0) {
        skipped++;
        skippedReasons.INVALID_TIMESTAMP = (skippedReasons.INVALID_TIMESTAMP ?? 0) + 1;
        continue;
      }
      try {
        const interval = row.timeframe === '5m' ? '5m' : '15m';
        const [symbolCandles, btcCandles] = await Promise.all([
          publicKlines(row.symbol, interval, endTimeMs),
          publicKlines('BTCUSDT', interval, endTimeMs),
        ]);
        if (symbolCandles.length < 30 || btcCandles.length < 30) {
          skipped++;
          skippedReasons.INSUFFICIENT_CLOSED_CANDLES = (skippedReasons.INSUFFICIENT_CLOSED_CANDLES ?? 0) + 1;
          continue;
        }
        const closes = symbolCandles.map((candle) => candle.close);
        const btcCloses = btcCandles.map((candle) => candle.close);
        const ema9 = ema(closes, 9);
        const ema20 = ema(closes, 20);
        const btcChangePercent = btcCloses[0] > 0
          ? ((btcCloses.at(-1)! - btcCloses[0]) / btcCloses[0]) * 100
          : null;
        const btcRegime = btcChangePercent === null
          ? 'UNAVAILABLE'
          : btcChangePercent > 0.2 ? 'BULLISH' : btcChangePercent < -0.2 ? 'BEARISH' : 'NEUTRAL';
        const atrValue = atr(symbolCandles);
        const rsiValue = rsi(closes);
        const emaDirection = ema9 !== null && ema20 !== null
          ? ema9 > ema20 ? 'BULLISH' : ema9 < ema20 ? 'BEARISH' : 'MIXED'
          : 'UNAVAILABLE';
        const dayCandles = interval === '5m' ? 288 : 96;
        const quoteVolume = symbolCandles.slice(-dayCandles).reduce((sum, candle) => sum + candle.quoteVolume, 0);
        const volWindow = symbolCandles.slice(-21);
        const latestVol = volWindow.at(-1)?.volume ?? null;
        const avgVol = volWindow.length > 1
          ? volWindow.slice(0, -1).reduce((sum, c) => sum + c.volume, 0) / (volWindow.length - 1)
          : null;
        const relVol = latestVol !== null && avgVol !== null && avgVol > 0 ? latestVol / avgVol : null;
        const highs = symbolCandles.slice(-20).map((candle) => candle.high);
        const lows = symbolCandles.slice(-20).map((candle) => candle.low);
        const indicatorSnapshot = {
          ...(row.indicator_snapshot ?? {}),
          context: {
            ...((row.indicator_snapshot?.context as Record<string, unknown> | undefined) ?? {}),
            atr: atrValue,
            rsi: rsiValue,
            ema9,
            ema20,
            emaDirection,
            btcRegime,
            btcDirection: btcRegime,
            ...(relVol !== null ? { relativeVolume: relVol } : {}),
          },
        };
        const volumeSnapshot = {
          ...(row.volume_snapshot ?? {}),
          quoteVolume24h: quoteVolume,
          ...(relVol !== null ? { relativeVolume: relVol } : {}),
          quoteVolumeSource: 'BINANCE_PUBLIC_CLOSED_KLINES',
          observedAt: endTimeMs,
        };
        const marketStructureSnapshot = {
          ...(row.market_structure_snapshot ?? {}),
          support: lows.length ? Math.min(...lows) : null,
          resistance: highs.length ? Math.max(...highs) : null,
          btcRegime,
          emaDirection,
          source: 'BINANCE_PUBLIC_CLOSED_KLINES',
          observedAt: endTimeMs,
        };
        const derivativesSnapshot = {
          ...(row.derivatives_snapshot ?? {}),
          btcRegime,
          btcChangePercent,
          source: 'BINANCE_PUBLIC_CLOSED_KLINES',
          observedAt: endTimeMs,
        };
        await query(
          `UPDATE public.signal_research_snapshots
              SET indicator_snapshot=$2::jsonb,volume_snapshot=$3::jsonb,
                  market_structure_snapshot=$4::jsonb,derivatives_snapshot=$5::jsonb
            WHERE id=$1::bigint`,
          [row.snapshot_id, JSON.stringify(indicatorSnapshot), JSON.stringify(volumeSnapshot),
            JSON.stringify(marketStructureSnapshot), JSON.stringify(derivativesSnapshot)],
        );
        reconstructed++;
      } catch (error) {
        skipped++;
        const reason = error instanceof Error ? error.message : 'UNKNOWN';
        const key = reason.startsWith('BINANCE_PUBLIC_KLINES_')
          ? reason
          : reason === 'INVALID_KLINES_RESPONSE'
            ? 'INVALID_KLINES_RESPONSE'
            : 'OTHER';
        skippedReasons[key] = (skippedReasons[key] ?? 0) + 1;
      }
    }
    return NextResponse.json({ ok: true, reconstructed, skipped, skippedReasons, limit: boundedLimit }, { headers: noStore });
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: 'Admin only' }, { status: 403, headers: noStore });
    }
    console.error('[market-evidence-reconstruction]', error);
    return NextResponse.json({ error: 'Historical evidence reconstruction failed.' }, { status: 500, headers: noStore });
  }
}
