import { afterEach, describe, expect, it } from 'vitest';
import type { FuturesMarketSnapshot } from '../src/services/binance-futures-markets.js';
import { emptyMarketResearch } from '../src/services/market-research.js';
import { binanceRateLimiter } from '../../../../lib/binance-rate-limit.js';
import {
  BinanceMarketScannerService,
  calculateAtr,
  calculateAdx,
  calculateBollingerBands,
  calculateEma,
  calculateMacd,
  calculateRsi,
  calculateRollingVwap,
  calculateSupportResistance,
  calculateSupertrend,
  hasConfirmedStructureReversal,
  recommendedMaxAgeSeconds,
  type MarketCandle,
  type ScannerConfiguration,
} from '../src/services/market-scanner.js';

const config: ScannerConfiguration = {
  quoteAsset: 'USDT',
  timeframe: '15m',
  minimumVolume: 10_000_000,
  limit: 1,
  atrPeriod: 10,
  multiplier: 3,
  maxAgeSeconds: 180,
  minimumScore: 60,
};

afterEach(() => {
  binanceRateLimiter.reset();
});

function candle(close: number, index: number): MarketCandle {
  return {
    openTime: index * 60_000,
    high: close + 2,
    low: close - 2,
    close,
    volume: 100,
    closeTime: (index + 1) * 60_000 - 1,
  };
}

function snapshot(now: number, market: { price?: number; change?: number } = {}): FuturesMarketSnapshot {
  return {
    exchange: 'BINANCE',
    market: 'USDⓈ-M FUTURES',
    source: 'test fixture',
    updatedAt: new Date(now - 1000).toISOString(),
    symbols: [
      {
        symbol: 'BTCUSDT',
        contractType: 'PERPETUAL',
        baseAsset: 'BTC',
        quoteAsset: 'USDT',
        lastPrice: market.price ?? 147.8,
        priceChangePercent24h: market.change ?? 2,
        quoteVolume24h: 20_000_000,
        tradeCount24h: 1,
      },
    ],
  };
}

function binanceRow(item: MarketCandle): string[] {
  return [
    String(item.openTime),
    String(item.close),
    String(item.high),
    String(item.low),
    String(item.close),
    String(item.volume),
    String(item.closeTime),
  ];
}

describe('market scanner indicators', () => {
  it('recommends freshness limits that allow a completed candle on each timeframe', () => {
    expect(recommendedMaxAgeSeconds('5m')).toBe(1800);
    expect(recommendedMaxAgeSeconds('15m')).toBe(1800);
    expect(recommendedMaxAgeSeconds('1h')).toBe(3660);
    expect(recommendedMaxAgeSeconds('4h')).toBe(14_460);
  });

  it('calculates ATR from true ranges and smooths subsequent candles', () => {
    const candles = [
      { ...candle(10, 0), high: 12, low: 8 },
      { ...candle(12, 1), high: 14, low: 10 },
      { ...candle(14, 2), high: 15, low: 11 },
    ];
    expect(calculateAtr(candles, 2)).toBe(4);
    expect(calculateAtr(candles.slice(0, 2), 2)).toBeNull();
  });

  it('confirms Supertrend direction from a sufficient rising or falling candle history', () => {
    const rising = Array.from({ length: 40 }, (_, index) => candle(100 + index * 2, index));
    const falling = Array.from({ length: 40 }, (_, index) => candle(200 - index * 2, index));
    expect(calculateSupertrend(rising, 10, 3)?.direction).toBe('BULLISH');
    expect(calculateSupertrend(falling, 10, 3)?.direction).toBe('BEARISH');
    expect(calculateSupertrend(rising.slice(0, 10), 10, 3)).toBeNull();
  });

  it('calculates EMA and nearest confirmed candle-swing support and resistance', () => {
    expect(calculateEma([candle(1, 0), candle(2, 1), candle(3, 2)], 2)).toBe(2.5);
    expect(calculateEma([candle(1, 0)], 2)).toBeNull();

    const swings = [15, 14, 16, 20, 16, 17, 18].map((high, index) => ({
      ...candle(12 + index, index),
      high,
      low: [10, 8, 11, 12, 9, 13, 14][index]!,
    }));
    expect(calculateSupportResistance(swings, 15)).toEqual({ support: 9, resistance: 20 });
  });

  it('confirms directional structure breaks only from completed candles', () => {
    const bullishBreak: MarketCandle[] = [
      { ...candle(10, 0), high: 12, low: 9 },
      { ...candle(12, 1), high: 13, low: 10 },
      { ...candle(11, 2), high: 12, low: 9 },
      { ...candle(13, 3), high: 14, low: 11 },
      { ...candle(14, 4), high: 15, low: 12 },
    ];
    const bearishBreak: MarketCandle[] = [
      { ...candle(10, 0), high: 11, low: 9 },
      { ...candle(9, 1), high: 10, low: 8 },
      { ...candle(10, 2), high: 11, low: 9 },
      { ...candle(8, 3), high: 9, low: 7 },
      { ...candle(7, 4), high: 8, low: 6 },
    ];
    expect(hasConfirmedStructureReversal(bullishBreak, 'LONG')).toBe(true);
    expect(hasConfirmedStructureReversal(bearishBreak, 'SHORT')).toBe(true);
    expect(hasConfirmedStructureReversal(bullishBreak.slice(0, -1), 'LONG')).toBe(false);
    expect(hasConfirmedStructureReversal(bearishBreak.slice(0, -1), 'SHORT')).toBe(false);
  });

  it('calculates RSI, MACD, rolling VWAP, Bollinger Bands, and ADX from candles', () => {
    const rising = Array.from({ length: 60 }, (_, index) => candle(100 + index + index ** 2 * 0.1, index));
    const falling = Array.from({ length: 60 }, (_, index) => candle(220 - index - index ** 2 * 0.1, index));

    expect(calculateRsi(rising)).toBe(100);
    expect(calculateRsi(falling)).toBe(0);
    expect(calculateRsi([candle(1, 0)], 14)).toBeNull();
    expect(calculateMacd(rising)?.histogram).toBeGreaterThan(0);
    expect(calculateMacd(falling)?.histogram).toBeLessThan(0);
    expect(calculateMacd(rising.slice(0, 34))).not.toBeNull();
    expect(calculateMacd(rising.slice(0, 33))).toBeNull();
    expect(calculateRollingVwap(rising)).toBeGreaterThan(rising[39]!.close);
    expect(calculateRollingVwap(rising.slice(0, 19))).toBeNull();
    expect(calculateBollingerBands(rising)?.lower).toBeLessThan(
      calculateBollingerBands(rising)!.middle,
    );
    expect(calculateBollingerBands(rising)!.middle).toBeLessThan(
      calculateBollingerBands(rising)!.upper,
    );
    expect(calculateAdx(rising)).toBeGreaterThan(20);
    expect(calculateAdx(rising.slice(0, 28))).toBeNull();
  });
});

describe('Binance market scanner service', () => {
  it('scans Binance perpetuals with Unicode symbols safely encoded in candle requests', async () => {
    const now = 241 * 60_000;
    const symbol = '币安人生USDT';
    const baseMarket = snapshot(now).symbols[0]!;
    let requestedSymbol = '';
    const service = new BinanceMarketScannerService(
      {
        list: async () => ({
          ...snapshot(now),
          symbols: [{ ...baseMarket, symbol, baseAsset: '币安人生' }],
        }),
      },
      async (input) => {
        requestedSymbol = new URL(String(input)).searchParams.get('symbol') ?? '';
        const candles = Array.from({ length: 240 }, (_, index) => candle(100 + index * 0.2, index));
        return new Response(JSON.stringify(candles.map(binanceRow)));
      },
      () => now,
    );

    const result = await service.scan({ ...config, symbols: [symbol] });

    expect(requestedSymbol).toBe(symbol);
    expect(result.candidates.map((candidate) => candidate.symbol)).toContain(symbol);
  });

  it('does not mix Binance candles into a failed Bybit market snapshot', async () => {
    const now = 241 * 60_000;
    const closedCandles = Array.from({ length: 240 }, (_, index) => candle(100 + index * 0.2, index));
    const market = snapshot(now);
    const fetcher: typeof fetch = async (input) => {
      if (String(input).includes('api.bybit.com')) return new Response('unavailable', { status: 503 });
      return new Response(JSON.stringify(closedCandles.map(binanceRow)));
    };
    const bybitSnapshot = { ...market, exchange: 'BYBIT' as const, market: 'USDT LINEAR PERPETUALS' as const };
    const service = new BinanceMarketScannerService({ list: async () => bybitSnapshot }, fetcher, () => now);

    const result = await service.scan(config);

    expect(result.exchange).toBe('BYBIT');
    expect(result.candidates[0]?.status).toBe('DATA_UNAVAILABLE');
  });

  it('limits top-volume results while including the leading gainers and losers', async () => {
    const now = 241 * 60_000;
    const closedCandles = Array.from({ length: 240 }, (_, index) => candle(100 + index * 0.2, index));
    const markets = snapshot(now);
    const btc = markets.symbols[0]!;
    const service = new BinanceMarketScannerService(
      {
        list: async () => ({
          ...markets,
          symbols: [
            btc,
            {
              ...btc,
              symbol: 'ETHUSDT',
              baseAsset: 'ETH',
              lastPrice: 147.8,
              priceChangePercent24h: -1,
            },
          ],
        }),
      },
      async () => new Response(JSON.stringify(closedCandles.map(binanceRow))),
      () => now,
    );

    const result = await service.scan({ ...config, limit: 1 });

    expect(result.candidates.map((candidate) => candidate.symbol).sort()).toEqual(['BTCUSDT', 'ETHUSDT']);
  });

  it('scans every requested background-batch symbol beyond the ranked display limit', async () => {
    const now = 241 * 60_000;
    const candles = Array.from({ length: 240 }, (_, index) => candle(100 + index * 0.2, index));
    const markets = snapshot(now);
    const btc = markets.symbols[0]!;
    const eth = { ...btc, symbol: 'ETHUSDT', baseAsset: 'ETH', quoteVolume24h: 12_000_000 };
    const service = new BinanceMarketScannerService(
      { list: async () => ({ ...markets, symbols: [btc, eth] }) },
      async () => new Response(JSON.stringify(candles.map(binanceRow))),
      () => now,
    );

    const result = await service.scan({ ...config, symbols: ['BTCUSDT', 'ETHUSDT'], limit: 1 });

    expect(result.candidates.map((candidate) => candidate.symbol).sort()).toEqual(['BTCUSDT', 'ETHUSDT']);
    expect(result.candidates.find((candidate) => candidate.symbol === 'ETHUSDT')?.marketRank).toContain('TOP_GAINER');
  });

  it('bounds candle requests to the configured market limit plus the top mover lists', async () => {
    const now = 241 * 60_000;
    const markets = snapshot(now);
    const neutralMarket = { ...markets.symbols[0]!, symbol: 'NEUTRALUSDT', baseAsset: 'NEUTRAL', priceChangePercent24h: 0, quoteVolume24h: 50_000_000 };
    const movers = Array.from({ length: 20 }, (_, index) => ({
      ...markets.symbols[0]!,
      symbol: `COIN${index}USDT`,
      baseAsset: `COIN${index}`,
      priceChangePercent24h: index < 10 ? index + 1 : -(index - 9),
      quoteVolume24h: 20_000_000,
    }));
    const request = async () => new Response('[]');
    const service = new BinanceMarketScannerService(
      { list: async () => ({ ...markets, symbols: [neutralMarket, ...movers] }) },
      request as typeof fetch,
      () => now,
    );

    const result = await service.scan({ ...config, limit: 1 });

    expect(result.candidates).toHaveLength(11);
  });

  it('uses completed candles only and creates directionally valid informational levels', async () => {
    const now = 241 * 60_000;
    const closedCandles = Array.from({ length: 240 }, (_, index) => candle(100 + index * 0.2, index));
    const unfinishedCandle: MarketCandle = {
      openTime: now,
      high: 300,
      low: 1,
      close: 1,
      volume: 1000,
      closeTime: now + 60_000,
    };
    const fetcher: typeof fetch = async () =>
      new Response(JSON.stringify([...closedCandles.map(binanceRow), binanceRow(unfinishedCandle)]));
    const service = new BinanceMarketScannerService({ list: async () => snapshot(now) }, fetcher, () => now);
    const result = await service.scan(config);
    const candidate = result.candidates[0]!;

    expect(result.status).toBe('LIVE');
    expect(candidate.status).toBe('READY');
    expect(candidate.side).toBe('LONG');
    expect(candidate.ema.direction).toBe('BULLISH');
    expect(candidate.ema.ema9).not.toBeNull();
    expect(candidate.supertrend.direction).toBe('BULLISH');
    expect(candidate.indicators.rsi14).toBeGreaterThan(50);
    expect(candidate.indicators.macdHistogram).toBeGreaterThan(0);
    expect(candidate.indicators.adx14).toBeGreaterThan(20);
    expect(candidate.lastCandleCloseAt).toBe(new Date(closedCandles.at(-1)!.closeTime).toISOString());
    expect(candidate.newsSentiment.status).toBe('UNAVAILABLE');
    expect(candidate.socialSentiment.status).toBe('UNAVAILABLE');
    expect(candidate.score.coverage).toBe(95);
    expect(candidate.marketRank).toContain('TOP_GAINER');
    expect(candidate.ema.ema200).not.toBeNull();
    expect(candidate.setup).not.toBeNull();
    expect(candidate.setup!.initialStop).toBeLessThan(candidate.setup!.entryPrice);
    expect(candidate.setup!.entryPrice).toBeLessThan(candidate.setup!.tp1);
    expect(candidate.setup!.tp1).toBeLessThan(candidate.setup!.tp2);
    expect(candidate.setup!.tp2).toBeLessThan(candidate.setup!.tp3);
    expect(candidate.setup).not.toHaveProperty('quantity');
    expect(candidate.setup).not.toHaveProperty('estimatedRisk');
  });

  it('creates correctly ordered SHORT levels from a confirmed bearish trend', async () => {
    const now = 241 * 60_000;
    const closedCandles = Array.from(
      { length: 240 },
      (_, index) => candle(200 - index * 0.1 - index ** 2 * 0.001, index),
    );
    const fetcher: typeof fetch = async () => new Response(JSON.stringify(closedCandles.map(binanceRow)));
    const service = new BinanceMarketScannerService(
      { list: async () => snapshot(now, { price: closedCandles.at(-1)!.close, change: -2 }) },
      fetcher,
      () => now,
    );
    const result = await service.scan(config);
    const candidate = result.candidates[0]!;

    expect(candidate.status).toBe('READY');
    expect(candidate.side).toBe('SHORT');
    expect(candidate.ema.direction).toBe('BEARISH');
    expect(candidate.setup).not.toBeNull();
    expect(candidate.setup!.tp3).toBeLessThan(candidate.setup!.tp2);
    expect(candidate.setup!.tp2).toBeLessThan(candidate.setup!.tp1);
    expect(candidate.setup!.tp1).toBeLessThan(candidate.setup!.entryPrice);
    expect(candidate.setup!.entryPrice).toBeLessThan(candidate.setup!.initialStop);
    expect(candidate.setup).not.toHaveProperty('quantity');
    expect(candidate.setup).not.toHaveProperty('estimatedRisk');
  });

  it('returns WAIT when the last completed candle exceeds the configured age', async () => {
    const now = 280 * 60_000;
    const closedCandles = Array.from({ length: 240 }, (_, index) => candle(100 + index * 0.2, index));
    const fetcher: typeof fetch = async () => new Response(JSON.stringify(closedCandles.map(binanceRow)));
    const service = new BinanceMarketScannerService({ list: async () => snapshot(now) }, fetcher, () => now);
    const result = await service.scan({ ...config, maxAgeSeconds: 180 });

    expect(result.status).toBe('DEGRADED');
    expect(result.candidates[0]?.status).toBe('STALE');
    expect(result.candidates[0]?.side).toBe('WAIT');
    expect(result.candidates[0]?.setup).toBeNull();
  });

  it('returns WAIT with an explicit provider warning rather than fabricated data', async () => {
    const now = 241 * 60_000;
    const fetcher: typeof fetch = async () => new Response('[]', { status: 429 });
    const service = new BinanceMarketScannerService({ list: async () => snapshot(now) }, fetcher, () => now);
    const result = await service.scan(config);

    expect(result.status).toBe('DEGRADED');
    expect(result.candidates[0]?.status).toBe('DATA_UNAVAILABLE');
    expect(result.candidates[0]?.side).toBe('WAIT');
    expect(result.candidates[0]?.setup).toBeNull();
    expect(result.candidates[0]?.warnings[0]).toContain('429');
  });

  it('provides technical analysis without paper-account risk settings', async () => {
    const now = 241 * 60_000;
    const candles = Array.from({ length: 240 }, (_, index) => candle(100 + index * 0.2, index));
    const fetcher: typeof fetch = async () => new Response(JSON.stringify(candles.map(binanceRow)));
    const service = new BinanceMarketScannerService({ list: async () => snapshot(now) }, fetcher, () => now);
    const result = await service.scan(config);

    expect(result.candidates[0]?.side).toBe('LONG');
    expect(result.candidates[0]?.setup).not.toBeNull();
    expect(result.candidates[0]?.setup).not.toHaveProperty('quantity');
  });

  it('includes research values and missing-provider reasons in the signal rationale', async () => {
    const now = 241 * 60_000;
    const candles = Array.from({ length: 240 }, (_, index) => candle(100 + index * 0.2, index));
    const research = emptyMarketResearch();
    research.derivatives = {
      status: 'LIVE',
      source: 'Bybit public funding/open-interest endpoints',
      updatedAt: new Date(now).toISOString(),
      reason: null,
      data: { fundingRatePercent: 0.01, openInterestChangePercent: 2.5 },
    };
    const service = new BinanceMarketScannerService(
      { list: async () => snapshot(now) },
      async () => new Response(JSON.stringify(candles.map(binanceRow))),
      () => now,
      { getResearch: async () => research },
    );

    const result = await service.scan(config);
    const candidate = result.candidates[0]!;

    expect(candidate.status).toBe('READY');
    expect(candidate.rationale).toContain('funding 0.0100%, open interest +2.50%');
    expect(candidate.rationale).toContain('Glassnode API key is not configured');
  });

  it('includes top gainers and losers alongside the volume-ranked pool', async () => {
    const now = 241 * 60_000;
    const markets = snapshot(now).symbols[0]!;
    const marketList: FuturesMarketSnapshot = {
      ...snapshot(now),
      symbols: [
        {
          ...markets,
          symbol: 'BTCUSDT',
          baseAsset: 'BTC',
          quoteVolume24h: 50_000_000,
          priceChangePercent24h: 1,
        },
        {
          ...markets,
          symbol: 'GAINUSDT',
          baseAsset: 'GAIN',
          quoteVolume24h: 20_000_000,
          priceChangePercent24h: 25,
        },
        {
          ...markets,
          symbol: 'LOSSUSDT',
          baseAsset: 'LOSS',
          quoteVolume24h: 15_000_000,
          priceChangePercent24h: -20,
        },
      ],
    };
    const candles = Array.from({ length: 240 }, (_, index) => candle(100 + index * 0.2, index));
    const service = new BinanceMarketScannerService(
      { list: async () => marketList },
      async () => new Response(JSON.stringify(candles.map(binanceRow))),
      () => now,
    );
    const result = await service.scan({ ...config, limit: 1 });
    const candidates = new Map(result.candidates.map((candidate) => [candidate.symbol, candidate]));

    expect(candidates.size).toBe(3);
    expect(candidates.get('BTCUSDT')?.marketRank).toContain('TOP_VOLUME');
    expect(candidates.get('GAINUSDT')?.marketRank).toContain('TOP_GAINER');
    expect(candidates.get('LOSSUSDT')?.marketRank).toContain('TOP_LOSER');
  });
});
