import { NextRequest, NextResponse } from 'next/server';
import { AuthError, requireAdmin } from '../../../../../lib/auth';
import * as db from '../../../../../lib/db';
const query = db.authQuery ?? db.query;
import { createSignalChartSvg, generateSignalChart } from '../../../../../lib/social-automation/charts/chart-generator';
import type { SquareSignalPayload } from '../../../../../lib/social-automation/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type ChartCandle = Parameters<typeof generateSignalChart>[1][number];

function buildSampleChartCandles(nowSec: number): ChartCandle[] {
  const candles: ChartCandle[] = [];
  let price = 94200;
  for (let i = 0; i < 40; i++) {
    const delta = (i % 5 === 0 ? -180 : 120) + ((i % 3) - 1) * 90;
    const open = price;
    const close = open + delta;
    const high = Math.max(open, close) + 140;
    const low = Math.min(open, close) - 130;
    candles.push({
      openTime: (nowSec - (40 - i) * 900) * 1000,
      open,
      high,
      low,
      close,
      volume: 1200 + i * 75,
    });
    price = close;
  }
  return candles;
}

export async function GET(request: NextRequest) {
  try {
    await requireAdmin();
    if (request.nextUrl.searchParams.get('sample') === '1') {
      const nowIso = new Date().toISOString();
      const expIso = new Date(Date.now() + 3600_000).toISOString();
      const payload: SquareSignalPayload = {
        publicSignalId: 'sample-render-check',
        symbol: 'BTCUSDT',
        side: 'LONG',
        strategy: 'STANDARD',
        timeframe: '15m',
        entryPrice: 95200,
        entryZoneLow: 95050,
        entryZoneHigh: 95350,
        stopLoss: 93800,
        tp1: 96500,
        tp2: 97800,
        tp3: 99200,
        eventPrice: 96750,
        qualityScore: 89,
        riskReward: 2.86,
        achievedTargets: ['TP1_HIT'],
        marketObservationOnly: false,
        generatedAt: nowIso,
        expiresAt: expIso,
        eventTimestamp: nowIso,
      };
      const sampleCandles = buildSampleChartCandles(Math.floor(Date.now() / 1000));
      const chartOptions = {
        width: 1080,
        height: 1080,
        theme: 'light' as const,
        arrows: true,
        watermarkText: 'ETHcryptohub',
        candleTimeframe: '15m',
      };
      try {
        const image = await generateSignalChart(payload, sampleCandles, chartOptions);
        return new NextResponse(new Uint8Array(image), {
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
        });
      } catch {
        const svg = createSignalChartSvg(payload, sampleCandles, chartOptions);
        return new NextResponse(svg, {
          headers: { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'private, no-store' },
        });
      }
    }
    const id = request.nextUrl.searchParams.get('id');
    if (!id || !/^\d+$/.test(id)) return NextResponse.json({ error: 'A valid chart asset ID is required.' }, { status: 400 });
    const result = await query<{ image_data: Buffer | null }>(
      `SELECT a.image_data FROM public.square_media_assets a
       JOIN public.square_post_queue q ON q.chart_asset_id=a.id WHERE a.id=$1`,
      [id],
    );
    const image = result.rows[0]?.image_data;
    if (!image) return NextResponse.json({ error: 'Chart preview is unavailable.' }, { status: 404 });
    return new NextResponse(new Uint8Array(image), {
      headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' },
    });
  } catch (error) {
    return NextResponse.json({ error: error instanceof AuthError ? error.message : 'Chart preview unavailable.' }, {
      status: error instanceof AuthError ? error.status : 503,
    });
  }
}
