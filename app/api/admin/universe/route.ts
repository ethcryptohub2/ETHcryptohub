import { NextResponse } from 'next/server';
import { AuthError, requireAdmin } from '../../../../lib/auth';
import * as db from '../../../../lib/db';
import { getAiHubSupervisorTelemetrySnapshot } from '../../../../lib/ai-hub-signal-supervisor';
import {
  buildFuturesUniverseSnapshot,
  type BinanceRawContract,
  type BinanceRawTicker24hr,
} from '../../../../lib/futures-universe';

const query = db.authQuery ?? db.query;

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const noStore = { 'Cache-Control': 'no-store' };

async function fetchBinanceJson<T>(url: string): Promise<{ ok: boolean; status: number; data: T | null }> {
  try {
    const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(8_000) });
    if (!response.ok) return { ok: false, status: response.status, data: null };
    return { ok: true, status: response.status, data: (await response.json()) as T };
  } catch {
    return { ok: false, status: 503, data: null };
  }
}

export async function GET() {
  try {
    await requireAdmin();
    const [usdmInfo, coinmInfo, usdmTickers, coinmTickers, dbCoins] = await Promise.all([
      fetchBinanceJson<{ symbols?: BinanceRawContract[] }>('https://fapi.binance.com/fapi/v1/exchangeInfo'),
      fetchBinanceJson<{ symbols?: BinanceRawContract[] }>('https://dapi.binance.com/dapi/v1/exchangeInfo'),
      fetchBinanceJson<BinanceRawTicker24hr[]>('https://fapi.binance.com/fapi/v1/ticker/24hr'),
      fetchBinanceJson<BinanceRawTicker24hr[]>('https://dapi.binance.com/dapi/v1/ticker/24hr'),
      query<{ total: number; enabled: number; disabled: number }>(
        `SELECT COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE is_enabled)::int AS enabled,
                COUNT(*) FILTER (WHERE NOT is_enabled)::int AS disabled
           FROM public.scanner_coin_configs`,
      ).catch(() => ({ rows: [{ total: 0, enabled: 0, disabled: 0 }] })),
    ]);

    const snapshot = buildFuturesUniverseSnapshot({
      usdmContracts: usdmInfo.data?.symbols ?? [],
      coinmContracts: coinmInfo.data?.symbols ?? [],
      usdmTickers: usdmTickers.data ?? [],
      coinmTickers: coinmTickers.data ?? [],
      source: usdmInfo.ok ? 'BINANCE_OFFICIAL_EXCHANGE_INFO' : 'BINANCE_UNAVAILABLE_FROM_EDGE',
    });

    return NextResponse.json(
      {
        data: {
          retrievedAt: snapshot.retrievedAt,
          source: snapshot.source,
          upstreamStatus: {
            usdmExchangeInfo: usdmInfo.status,
            coinmExchangeInfo: coinmInfo.status,
            usdmTickers: usdmTickers.status,
            coinmTickers: coinmTickers.status,
          },
          storedScannerCoins: dbCoins.rows[0] ?? { total: 0, enabled: 0, disabled: 0 },
          counts: snapshot.counts,
          sectorCounts: snapshot.sectorCounts,
          topGainers24h: snapshot.topGainers24h.slice(0, 10),
          topLosers24h: snapshot.topLosers24h.slice(0, 10),
          highVolume24h: snapshot.highVolume24h.slice(0, 10),
          newListings: snapshot.newListings.slice(0, 20),
          aiHubTelemetry: getAiHubSupervisorTelemetrySnapshot(),
        },
      },
      { headers: noStore },
    );
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status, headers: noStore });
    }
    return NextResponse.json({ error: 'Futures universe report unavailable.' }, { status: 503, headers: noStore });
  }
}
