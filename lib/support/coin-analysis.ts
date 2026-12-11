import type { PoolClient } from 'pg';
import { query } from '../db';
import { SMARTEXIT_INTELLIGENCE_SOURCE } from '../smart-exit-intelligence';

export type CoinQuota = {
  limit: number;
  used: number;
  remaining: number;
  consumed: boolean;
  kind: 'coin_analysis' | 'general_support' | 'quota_exhausted';
};

export type CoinMarketEvidence = {
  symbol: string;
  timeframe: string;
  scannedAt: string;
  freshnessMinutes: number;
  price: number | null;
  priceChangePercent24h: number | null;
  trend: string | null;
  supertrend: string | null;
  rsi14: number | null;
  adx14: number | null;
  macdHistogram: number | null;
  ema9: number | null;
  ema20: number | null;
  support: number | null;
  resistance: number | null;
  relativeVolume: number | null;
  status: string | null;
  riskNotes: string[];
  intelligenceRank: number | null;
  intelligenceMovePct3h: number | null;
  intelligenceSource: typeof SMARTEXIT_INTELLIGENCE_SOURCE | null;
  hasFreshNumericPrice: boolean;
};

const SUPPORT_CANDLE_MAX_AGE_MS: Record<string, number> = {
  '1m': 2 * 60_000,
  '3m': 4 * 60_000,
  '5m': 6 * 60_000,
  '15m': 16 * 60_000,
  '1h': 61 * 60_000,
  '4h': 241 * 60_000,
};

export function isFreshCoinMarketObservation(timeframe: string, observedAt: number, now = Date.now()): boolean {
  const maxAgeMs = SUPPORT_CANDLE_MAX_AGE_MS[timeframe];
  return maxAgeMs !== undefined &&
    Number.isFinite(observedAt) &&
    observedAt <= now &&
    now - observedAt <= maxAgeMs;
}

export function latestFreshCoinMarketCandle<T extends { closeTime: number; close: number }>(
  candles: T[],
  timeframe: string,
  now = Date.now(),
): T | null {
  return candles
    .filter(candle =>
      isFreshCoinMarketObservation(timeframe, candle.closeTime, now) &&
      Number.isFinite(candle.close) &&
      candle.close > 0,
    )
    .reduce<T | null>((latest, candle) => !latest || candle.closeTime > latest.closeTime ? candle : latest, null);
}

export function hasFreshCoinMarketPrice(input: {
  timeframe: string;
  price: number | null;
  candleCloseAt: string | null;
  snapshotSavedAt: string | null;
}, now = Date.now()): boolean {
  if (input.price === null || !Number.isFinite(input.price) || input.price <= 0 || !input.candleCloseAt || !input.snapshotSavedAt) {
    return false;
  }
  const candleCloseMs = Date.parse(input.candleCloseAt);
  const snapshotSavedMs = Date.parse(input.snapshotSavedAt);
  return isFreshCoinMarketObservation(input.timeframe, candleCloseMs, now) &&
    Number.isFinite(snapshotSavedMs) &&
    candleCloseMs <= snapshotSavedMs &&
    snapshotSavedMs <= now;
}

const ANALYSIS_HINT =
  /\b(analy[sz]e|analysis|price|trend|rsi|macd|support|resistance|momentum|outlook|chart|indicator|risk|target|kitna|kya chal|kaise chal|price kya|review)\b/i;

const ALIAS: Record<string, string> = {
  BTC: 'BTCUSDT',
  BITCOIN: 'BTCUSDT',
  ETH: 'ETHUSDT',
  ETHEREUM: 'ETHUSDT',
  SOL: 'SOLUSDT',
  SOLANA: 'SOLUSDT',
  BNB: 'BNBUSDT',
  XRP: 'XRPUSDT',
  DOGE: 'DOGEUSDT',
  DOGECOIN: 'DOGEUSDT',
  ADA: 'ADAUSDT',
  AVAX: 'AVAXUSDT',
  LINK: 'LINKUSDT',
};

let knownSymbolsCache: { at: number; symbols: Set<string> } | null = null;

export function extractRequestedSymbol(message: string, knownSymbols: Set<string>): string | null {
  const upper = message.toUpperCase();
  const pair = upper.match(/\b([A-Z0-9]{2,20})[/\-_]?USDT\b/);
  if (pair) {
    const symbol = `${pair[1]}USDT`;
    if (knownSymbols.has(symbol)) return symbol;
  }
  const tokens = upper.match(/\b[A-Z]{2,12}\b/g) ?? [];
  for (const token of tokens) {
    // Common words also list as tokens. Explicit trading pairs remain available above.
    if (/^(USDT|AI|SE|I|A|ME|MY|ON|IN|IS|KA|KI|KO|IT|THE|FOR|AND|OR|OF|TO|AN|AS|AT|BY|HOW|DO|CAN|OPEN|HELP|SUPPORT|PRICE|RISK|TREND|ABOUT|PLEASE|WITH|THIS|THAT|ONE|US|JUST|GIVE|MORE|WHAT|NOW|DATA|HIGH|LOW)$/.test(token)) continue;
    const aliased = ALIAS[token];
    if (aliased && knownSymbols.has(aliased)) return aliased;
    const asUsdt = `${token}USDT`;
    if (knownSymbols.has(asUsdt)) return asUsdt;
  }
  return null;
}

export function isCoinAnalysisRequest(message: string, symbol: string | null): boolean {
  if (!symbol) return false;
  if (ANALYSIS_HINT.test(message)) return true;
  const compact = message.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  return compact === symbol || compact === symbol.replace(/USDT$/, '') || compact === `${symbol}?`;
}

export async function loadKnownSupportSymbols(): Promise<Set<string>> {
  const now = Date.now();
  if (knownSymbolsCache && now - knownSymbolsCache.at < 5 * 60_000) {
    return knownSymbolsCache.symbols;
  }
  const res = await query<{ symbol: string }>(
    `SELECT symbol FROM public.scanner_coin_configs
      WHERE exchange = 'BINANCE' AND quote_asset = 'USDT' AND is_enabled = TRUE
        AND trading_status = 'TRADING'`,
  ).catch(() => ({ rows: [] as Array<{ symbol: string }> }));
  const symbols = new Set(res.rows.map((row) => row.symbol.toUpperCase()));
  knownSymbolsCache = { at: now, symbols };
  return symbols;
}

export async function loadCoinMarketEvidence(symbol: string): Promise<CoinMarketEvidence | null> {
  const snap = await query<{
    timeframe: string;
    scanned_at: string;
    candidate_json: Record<string, unknown>;
  }>(
    `SELECT timeframe, scanned_at::TEXT, candidate_json
       FROM public.scanner_candidate_snapshots
      WHERE exchange = 'BINANCE' AND symbol = $1
      ORDER BY CASE timeframe WHEN '15m' THEN 0 WHEN '1h' THEN 1 WHEN '5m' THEN 2 ELSE 3 END,
               scanned_at DESC
      LIMIT 1`,
    [symbol],
  ).catch(() => ({ rows: [] as Array<{ timeframe: string; scanned_at: string; candidate_json: Record<string, unknown> }> }));
  const row = snap.rows[0];
  if (!row) return null;

  const json = row.candidate_json ?? {};
  const ema = (json.ema ?? {}) as Record<string, unknown>;
  const indicators = (json.indicators ?? {}) as Record<string, unknown>;
  const sr = (json.supportResistance ?? {}) as Record<string, unknown>;
  const supertrend = (json.supertrend ?? {}) as Record<string, unknown>;
  const warnings = Array.isArray(json.warnings) ? json.warnings.map((w) => String(w)).slice(0, 4) : [];
  const candleCloseAt = typeof json.lastCandleCloseAt === 'string' ? json.lastCandleCloseAt : null;
  const scannedAt = candleCloseAt ?? row.scanned_at;
  const scannedMs = Date.parse(scannedAt);
  const now = Date.now();
  const freshnessMinutes = Number.isFinite(scannedMs) ? Math.floor((now - scannedMs) / 60000) : -1;
  const price = asFiniteNumber(json.price);

  let intelligenceRank: number | null = null;
  let intelligenceMovePct3h: number | null = null;
  let intelligenceSource: typeof SMARTEXIT_INTELLIGENCE_SOURCE | null = null;
  try {
    const intel = await query<{ value_json: { source?: string; officialBinanceAiSignalsApi?: boolean; rows?: Array<{ symbol: string; rank: number; expectedMovePct3h: number | null }> } }>(
      `SELECT value_json FROM public.app_settings WHERE key = 'smartexit_ai_intelligence' LIMIT 1`,
    );
    const stored = intel.rows[0]?.value_json;
    if (stored?.source === SMARTEXIT_INTELLIGENCE_SOURCE && stored.officialBinanceAiSignalsApi === false) {
      const match = stored.rows?.find((item) => item.symbol === symbol);
      if (match) {
        intelligenceRank = match.rank;
        intelligenceMovePct3h = match.expectedMovePct3h;
        intelligenceSource = SMARTEXIT_INTELLIGENCE_SOURCE;
      }
    }
  } catch {
    // optional
  }

  return {
    symbol,
    timeframe: row.timeframe,
    scannedAt,
    freshnessMinutes,
    price,
    priceChangePercent24h: asFiniteNumber(json.priceChangePercent24h),
    trend: typeof ema.direction === 'string' ? ema.direction : null,
    supertrend: typeof supertrend.direction === 'string' ? supertrend.direction : null,
    rsi14: asFiniteNumber(indicators.rsi14),
    adx14: asFiniteNumber(indicators.adx14),
    macdHistogram: asFiniteNumber(indicators.macdHistogram),
    ema9: asFiniteNumber(ema.ema9),
    ema20: asFiniteNumber(ema.ema20),
    support: asFiniteNumber(sr.support),
    resistance: asFiniteNumber(sr.resistance),
    relativeVolume: asFiniteNumber(json.relativeVolume),
    status: typeof json.status === 'string' ? json.status : null,
    riskNotes: warnings,
    intelligenceRank,
    intelligenceMovePct3h,
    intelligenceSource,
    hasFreshNumericPrice: hasFreshCoinMarketPrice({
      timeframe: row.timeframe,
      price,
      candleCloseAt,
      snapshotSavedAt: row.scanned_at,
    }, now),
  };
}

export function formatCoinMarketFacts(evidence: CoinMarketEvidence): string {
  const lines = [
    `Authorized market facts for ${evidence.symbol} (read-only scanner snapshot, timeframe ${evidence.timeframe}).`,
    `SmartExit scanner observation as of ${evidence.scannedAt} (~${evidence.freshnessMinutes} minutes since candle close).`,
    evidence.price !== null ? `Last scanner price: ${evidence.price}` : 'Last scanner price: unavailable.',
    evidence.priceChangePercent24h !== null ? `24h change %: ${evidence.priceChangePercent24h}` : '24h change %: unavailable.',
    `EMA trend: ${evidence.trend ?? 'unavailable'}; Supertrend: ${evidence.supertrend ?? 'unavailable'}.`,
    `ADX14: ${fmt(evidence.adx14)}; RSI14: ${fmt(evidence.rsi14)}; MACD histogram: ${fmt(evidence.macdHistogram)}; EMA9: ${fmt(evidence.ema9)}; EMA20: ${fmt(evidence.ema20)}.`,
    `Support: ${fmt(evidence.support)}; Resistance: ${fmt(evidence.resistance)}; Relative volume: ${fmt(evidence.relativeVolume)}.`,
    `Scanner status: ${evidence.status ?? 'unavailable'}.`,
  ];
  if (evidence.intelligenceSource && evidence.intelligenceRank !== null) {
    lines.push(
      `SmartExit AI Intelligence rank ${evidence.intelligenceRank} (source ${evidence.intelligenceSource}, not Binance AI Signals). 3h move estimate: ${fmt(evidence.intelligenceMovePct3h)}%. Unverified.`,
    );
  }
  if (evidence.riskNotes.length > 0) {
    lines.push(`Scanner risk notes: ${evidence.riskNotes.join(' | ')}`);
  }
  lines.push(
    'Cite only these numbers. If a field is unavailable, say so. Do not invent other prices, fills, or balances.',
    'Advisory only. Do not recommend placing, cancelling, or modifying trades. Never claim an order was executed.',
  );
  return lines.join('\n');
}

export async function getCoinAnalysisQuota(userId: number): Promise<CoinQuota> {
  const settings = await query<{ daily_coin_analysis_limit: number }>(
    `SELECT COALESCE(daily_coin_analysis_limit, 5)::int AS daily_coin_analysis_limit
       FROM public.support_settings WHERE id = 1 LIMIT 1`,
  ).catch(() => ({ rows: [] as Array<{ daily_coin_analysis_limit: number }> }));
  const limit = Math.min(50, Math.max(1, settings.rows[0]?.daily_coin_analysis_limit ?? 5));
  const usedRes = await query<{ used_count: number }>(
    `SELECT used_count::int FROM public.support_coin_analysis_usage
      WHERE user_id = $1 AND usage_date = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date
      LIMIT 1`,
    [userId],
  ).catch(() => ({ rows: [] as Array<{ used_count: number }> }));
  const used = usedRes.rows[0]?.used_count ?? 0;
  return {
    limit,
    used,
    remaining: Math.max(0, limit - used),
    consumed: false,
    kind: 'general_support',
  };
}

export async function tryConsumeCoinAnalysisSlot(client: PoolClient, userId: number, current: CoinQuota): Promise<CoinQuota> {
  const updated = await client.query<{ used_count: number }>(
    `INSERT INTO public.support_coin_analysis_usage (user_id, usage_date, used_count)
     VALUES ($1, (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date, 1)
     ON CONFLICT (user_id, usage_date) DO UPDATE
        SET used_count = public.support_coin_analysis_usage.used_count + 1
      WHERE public.support_coin_analysis_usage.used_count < $2
     RETURNING used_count::int`,
    [userId, current.limit],
  );
  const used = updated.rows[0]?.used_count;
  if (used === undefined) {
    return { ...current, used: current.limit, remaining: 0, consumed: false, kind: 'quota_exhausted' };
  }
  return {
    limit: current.limit,
    used,
    remaining: Math.max(0, current.limit - used),
    consumed: true,
    kind: 'coin_analysis',
  };
}

export function quotaExhaustedReply(language: 'auto' | 'en' | 'hi' | 'hinglish', quota: CoinQuota): string {
  if (language === 'hi') {
    return `आज की ${quota.limit} मुफ्त विश्लेषण सीमा पूरी हो गई है (शेष 0)। सामान्य सपोर्ट प्रश्न अभी भी पूछ सकते हैं। सीमा 00:00 UTC (सुबह 05:30 IST) पर रीसेट होगी।`;
  }
  if (language === 'hinglish') {
    return `Aaj ki ${quota.limit} free analysis limit khatam ho gayi hai (remaining 0). General support questions abhi bhi pooch sakte ho. Limit 00:00 UTC (05:30 IST) par reset hogi.`;
  }
  return `Today's free analysis limit (${quota.limit}) is used up (remaining 0). General support questions still do not use this quota. The limit resets at 00:00 UTC (05:30 IST).`;
}

function asFiniteNumber(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

function fmt(value: number | null): string {
  return value === null ? 'unavailable' : String(value);
}
