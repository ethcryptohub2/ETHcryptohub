const { query, pool } = await import('../lib/db.ts');
import JSZip from 'jszip';

function ema(values, period) {
  if (!values.length) return null;
  const multiplier = 2 / (period + 1);
  let value = values[0];
  for (let index = 1; index < values.length; index++) {
    value = (values[index] - value) * multiplier + value;
  }
  return value;
}

function rsi(values, period = 14) {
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

function atr(candles, period = 14) {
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

async function archiveKlines(symbol, interval, endTimeMs, limit = 300) {
  const intervalMs = interval === '5m' ? 300_000 : 900_000;
  const startMs = endTimeMs - intervalMs * limit;
  const dates = new Set();
  for (let time = startMs; time <= endTimeMs; time += 86_400_000) {
    dates.add(new Date(time).toISOString().slice(0, 10));
  }
  dates.add(new Date(endTimeMs).toISOString().slice(0, 10));
  const candles = [];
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

async function publicKlines(symbol, interval, endTimeMs, limit = 300) {
  const endpoints = [
    'https://api.binance.com/api/v3/klines',
    'https://data-api.binance.vision/api/v3/klines',
  ];
  let raw = null;
  let lastStatus = 0;
  for (const endpoint of endpoints) {
    const url = new URL(endpoint);
    url.searchParams.set('symbol', symbol);
    url.searchParams.set('interval', interval);
    url.searchParams.set('endTime', String(endTimeMs));
    url.searchParams.set('limit', String(limit));
    const response = await fetch(url, { headers: { Accept: 'application/json' }, redirect: 'error' });
    lastStatus = response.status;
    if (response.ok) {
      raw = await response.json();
      break;
    }
  }
  if (!raw) {
    const archived = await archiveKlines(symbol, interval, endTimeMs, limit).catch(() => []);
    if (archived.length >= 30) return archived;
    throw new Error(`BINANCE_PUBLIC_KLINES_${lastStatus}`);
  }
  if (!Array.isArray(raw)) throw new Error('INVALID_KLINES_RESPONSE');
  return raw
    .map((row) => ({
      openTime: Number(row[0]),
      open: Number(row[1]),
      high: Number(row[2]),
      low: Number(row[3]),
      close: Number(row[4]),
      volume: Number(row[5]),
      quoteVolume: Number(row[7]),
      closeTime: Number(row[6]),
    }))
    .filter((row) => Number.isSafeInteger(row.openTime) && row.closeTime < endTimeMs);
}

async function main() {
  const result = await query(`
    SELECT s.id::text, s.symbol, s.timeframe, s.generated_at::text,
           r.id::text AS snapshot_id, r.indicator_snapshot, r.volume_snapshot,
           r.market_structure_snapshot, r.derivatives_snapshot
      FROM public.market_signals s
      JOIN public.signal_research_snapshots r ON r.signal_id=s.id
     WHERE s.generated_at < NOW()-INTERVAL '15 minutes'
     ORDER BY s.generated_at DESC
     LIMIT 500
  `);

  let reconstructed = 0;
  let skipped = 0;
  for (const row of result.rows) {
    const endTimeMs = Date.parse(row.generated_at);
    if (!Number.isSafeInteger(endTimeMs) || endTimeMs <= 0) {
      skipped++;
      continue;
    }
    const interval = row.timeframe === '5m' ? '5m' : '15m';
    try {
      const [symbolCandles, btcCandles] = await Promise.all([
        publicKlines(row.symbol, interval, endTimeMs),
        publicKlines('BTCUSDT', interval, endTimeMs),
      ]);
      if (symbolCandles.length < 30 || btcCandles.length < 30) {
        skipped++;
        continue;
      }
      const closes = symbolCandles.map((candle) => candle.close);
      const btcCloses = btcCandles.map((candle) => candle.close);
      const ema9 = ema(closes, 9);
      const ema20 = ema(closes, 20);
      const emaDirection = ema9 !== null && ema20 !== null
        ? ema9 > ema20 ? 'BULLISH' : ema9 < ema20 ? 'BEARISH' : 'MIXED'
        : 'UNAVAILABLE';
      const btcStart = btcCloses[0];
      const btcEnd = btcCloses.at(-1);
      const btcChangePercent = btcStart > 0
        ? ((btcEnd - btcStart) / btcStart) * 100
        : null;
      const btcRegime = btcChangePercent === null
        ? 'UNAVAILABLE'
        : btcChangePercent > 0.2
          ? 'BULLISH'
          : btcChangePercent < -0.2
            ? 'BEARISH'
            : 'NEUTRAL';
      const atrValue = atr(symbolCandles);
      const quoteVolume = symbolCandles
        .slice(-24)
        .reduce((sum, candle) => sum + candle.quoteVolume, 0);
      const rsiValue = rsi(closes);
      const highs = symbolCandles.slice(-20).map((candle) => candle.high);
      const lows = symbolCandles.slice(-20).map((candle) => candle.low);
      const resistance = highs.length ? Math.max(...highs) : null;
      const support = lows.length ? Math.min(...lows) : null;
      const indicatorSnapshot = {
        ...(row.indicator_snapshot && typeof row.indicator_snapshot === 'object' ? row.indicator_snapshot : {}),
        context: {
          ...(row.indicator_snapshot?.context && typeof row.indicator_snapshot.context === 'object'
            ? row.indicator_snapshot.context : {}),
          atr: atrValue,
          rsi: rsiValue,
          ema9,
          ema20,
          emaDirection,
          btcRegime,
          btcDirection: btcRegime,
        },
      };
      const volumeSnapshot = {
        ...(row.volume_snapshot && typeof row.volume_snapshot === 'object' ? row.volume_snapshot : {}),
        quoteVolume24h: quoteVolume,
        quoteVolumeSource: 'BINANCE_PUBLIC_CLOSED_KLINES',
        observedAt: endTimeMs,
      };
      const marketStructureSnapshot = {
        ...(row.market_structure_snapshot && typeof row.market_structure_snapshot === 'object'
          ? row.market_structure_snapshot : {}),
        support,
        resistance,
        btcRegime,
        emaDirection,
        source: 'BINANCE_PUBLIC_CLOSED_KLINES',
        observedAt: endTimeMs,
      };
      const derivativesSnapshot = {
        ...(row.derivatives_snapshot && typeof row.derivatives_snapshot === 'object'
          ? row.derivatives_snapshot : {}),
        btcRegime,
        btcChangePercent,
        source: 'BINANCE_PUBLIC_CLOSED_KLINES',
        observedAt: endTimeMs,
      };
      await query(
        `UPDATE public.signal_research_snapshots
            SET indicator_snapshot=$2::jsonb,
                volume_snapshot=$3::jsonb,
                market_structure_snapshot=$4::jsonb,
                derivatives_snapshot=$5::jsonb
          WHERE id=$1::bigint`,
        [row.snapshot_id, JSON.stringify(indicatorSnapshot), JSON.stringify(volumeSnapshot),
          JSON.stringify(marketStructureSnapshot), JSON.stringify(derivativesSnapshot)],
      );
      reconstructed++;
    } catch {
      skipped++;
    }
  }
  process.stdout.write(`${JSON.stringify({ reconstructed, skipped, limit: 500 }, null, 2)}\n`);
}

try {
  await main();
} finally {
  await pool().end();
}
