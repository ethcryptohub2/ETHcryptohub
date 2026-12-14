import { sharedCandleCache, type CachedCandle } from './candle-cache';

export const SMARTEXIT_INTELLIGENCE_SOURCE = 'SMARTEXIT_AI_INTELLIGENCE' as const;

export const SMARTEXIT_INTELLIGENCE_DISCLAIMER =
  'Confidence and expected 3-hour move are unverified SmartExit estimates from public closed candles. This is not an official Binance AI Signals or Hot Search feed.';

export type SmartExitIntelligenceRow = {
  rank: number;
  symbol: string;
  expectedMovePct3h: number | null;
  confidencePct: number;
  bullishMomentum: boolean;
  quoteVolumeProxy: number;
  source: typeof SMARTEXIT_INTELLIGENCE_SOURCE;
  observedAt: string;
  candleSource: string;
};

export type SmartExitIntelligenceSnapshot = {
  label: 'SmartExit AI Intelligence';
  source: typeof SMARTEXIT_INTELLIGENCE_SOURCE;
  officialBinanceAiSignalsApi: false;
  generatedAt: string;
  rows: SmartExitIntelligenceRow[];
  disclaimer: string;
  available: boolean;
  reason: string | null;
};

const THREE_HOURS_MS = 3 * 60 * 60 * 1000;

export function expectedMovePct3h(candles: readonly CachedCandle[], now = Date.now()): number | null {
  if (candles.length < 4) return null;
  const latest = candles[candles.length - 1];
  if (!latest || latest.closeTime > now) return null;
  const targetOpen = latest.closeTime - THREE_HOURS_MS;
  let prior = candles[0];
  for (const candle of candles) {
    if (candle.closeTime <= targetOpen) prior = candle;
  }
  if (!prior || prior.close <= 0 || latest.close <= 0) return null;
  if (latest.closeTime - prior.closeTime < THREE_HOURS_MS * 0.75) return null;
  return Number((((latest.close - prior.close) / prior.close) * 100).toFixed(3));
}

export function quoteVolumeProxy(candles: readonly CachedCandle[], bars = 12): number {
  const slice = candles.slice(-Math.max(1, bars));
  return slice.reduce((sum, candle) => sum + candle.volume * candle.close, 0);
}

export function unverifiedConfidencePct(input: {
  expectedMovePct3h: number | null;
  quoteVolumeProxy: number;
  volumeRank01: number;
}): number {
  const move = input.expectedMovePct3h;
  if (move === null || !Number.isFinite(input.quoteVolumeProxy) || input.quoteVolumeProxy <= 0) return 0;
  const magnitude = Math.min(1, Math.abs(move) / 6);
  const volume = Math.min(1, Math.max(0, input.volumeRank01));
  return Math.round((0.55 * magnitude + 0.45 * volume) * 100);
}

export function buildSmartExitIntelligence(
  entries: ReadonlyArray<{ key: string; candles: CachedCandle[]; lastUpdatedAt: number; source: string }>,
  now = Date.now(),
): SmartExitIntelligenceSnapshot {
  const ranked: Omit<SmartExitIntelligenceRow, 'rank' | 'confidencePct'>[] = [];
  for (const entry of entries) {
    const parts = entry.key.split(':');
    const exchange = parts[0] ?? '';
    const symbol = parts[1] ?? '';
    const timeframe = parts[2] ?? '';
    if (!symbol.endsWith('USDT') || timeframe !== '15m') continue;
    if (exchange !== 'BINANCE' && exchange !== 'BYBIT' && exchange !== 'OKX' && exchange !== 'GATEIO') continue;
    if (entry.candles.length < 12) continue;
    if (now - entry.lastUpdatedAt > 30 * 60_000) continue;
    const move = expectedMovePct3h(entry.candles, now);
    const volume = quoteVolumeProxy(entry.candles);
    if (volume <= 0) continue;
    ranked.push({
      symbol,
      expectedMovePct3h: move,
      bullishMomentum: (move ?? 0) > 0.4,
      quoteVolumeProxy: volume,
      source: SMARTEXIT_INTELLIGENCE_SOURCE,
      observedAt: new Date(entry.lastUpdatedAt).toISOString(),
      candleSource: `${exchange}:${timeframe}`,
    });
  }
  ranked.sort((a, b) => b.quoteVolumeProxy - a.quoteVolumeProxy);
  const top = ranked.slice(0, 20);
  const maxVol = top[0]?.quoteVolumeProxy ?? 0;
  const rows = top.map((row, index) => ({
    ...row,
    rank: index + 1,
    confidencePct: unverifiedConfidencePct({
      expectedMovePct3h: row.expectedMovePct3h,
      quoteVolumeProxy: row.quoteVolumeProxy,
      volumeRank01: maxVol > 0 ? row.quoteVolumeProxy / maxVol : 0,
    }),
  }));
  return {
    label: 'SmartExit AI Intelligence',
    source: SMARTEXIT_INTELLIGENCE_SOURCE,
    officialBinanceAiSignalsApi: false,
    generatedAt: new Date(now).toISOString(),
    rows,
    disclaimer: SMARTEXIT_INTELLIGENCE_DISCLAIMER,
    available: rows.length > 0,
    reason: rows.length > 0 ? null : 'INSUFFICIENT_FRESH_PUBLIC_CANDLES',
  };
}

const PERSIST_KEY = 'smartexit_ai_intelligence';
const PERSIST_MAX_AGE_MS = 30 * 60_000;

export function currentSmartExitIntelligence(now = Date.now()): SmartExitIntelligenceSnapshot {
  return buildSmartExitIntelligence(sharedCandleCache.exportSnapshot(48), now);
}

export async function persistSmartExitIntelligence(snapshot: SmartExitIntelligenceSnapshot): Promise<void> {
  if (!snapshot.available || snapshot.rows.length === 0) return;
  const db = await import('./db'); const query = db.authQuery ?? db.query;
  await query(
    `INSERT INTO public.app_settings (key, value_json, updated_at)
     VALUES ($1, $2::jsonb, NOW())
     ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = NOW()`,
    [PERSIST_KEY, JSON.stringify(snapshot)],
  );
}

export async function readPersistedSmartExitIntelligence(now = Date.now()): Promise<SmartExitIntelligenceSnapshot | null> {
  try {
    const db = await import('./db'); const query = db.authQuery ?? db.query;
    const result = await query<{ value_json: SmartExitIntelligenceSnapshot }>(
      `SELECT value_json FROM public.app_settings WHERE key = $1`,
      [PERSIST_KEY],
    );
    const stored = result.rows[0]?.value_json;
    if (!stored || stored.source !== SMARTEXIT_INTELLIGENCE_SOURCE || stored.officialBinanceAiSignalsApi !== false) {
      return null;
    }
    const generatedAt = Date.parse(stored.generatedAt);
    if (!Number.isFinite(generatedAt) || now - generatedAt > PERSIST_MAX_AGE_MS) {
      return stored.rows?.length
        ? { ...stored, available: true, reason: 'PERSISTED_SNAPSHOT_MAY_BE_STALE' }
        : null;
    }
    return stored;
  } catch {
    return null;
  }
}

export async function resolveSmartExitIntelligence(now = Date.now()): Promise<SmartExitIntelligenceSnapshot> {
  const live = currentSmartExitIntelligence(now);
  if (live.available) {
    await persistSmartExitIntelligence(live).catch(() => {});
    return live;
  }
  return (await readPersistedSmartExitIntelligence(now)) ?? live;
}
