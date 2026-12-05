import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { evaluateHistoricalSignal } from '../lib/backtesting-engine.ts';
import { accountHistoricalReplay } from '../lib/backtesting-accounting.ts';
import { replayHistoricalArchive } from './replay-scanner-archive.mjs';

const SYMBOLS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT'];
const STARTING_EQUITY = 10_000;
const RISK_PERCENT = 0.01;

const ONE_MINUTE = 60_000;
const FIVE_MIN = 5 * ONE_MINUTE;
const FIFTEEN_MIN = 15 * ONE_MINUTE;
const DAY_MS = 24 * 60 * ONE_MINUTE;

const SIM_START = Date.parse('2025-11-01T00:00:00Z');
const WALK_FORWARD_SPLIT = Date.parse('2026-07-01T00:00:00Z');
const SIM_END = Date.parse('2026-11-01T00:00:00Z');

function calculateEMA(values, period) {
  const k = 2 / (period + 1);
  let ema = values[0];
  const result = [ema];
  for (let i = 1; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
    result.push(ema);
  }
  return result;
}

function calculateATR(highs, lows, closes, period = 14) {
  const tr = [highs[0] - lows[0]];
  for (let i = 1; i < closes.length; i++) {
    const hl = highs[i] - lows[i];
    const hc = Math.abs(highs[i] - closes[i - 1]);
    const lc = Math.abs(lows[i] - closes[i - 1]);
    tr.push(Math.max(hl, hc, lc));
  }
  let atr = tr.slice(0, period).reduce((a, b) => a + b, 0) / period;
  const result = Array(period - 1).fill(null);
  result.push(atr);
  for (let i = period; i < tr.length; i++) {
    atr = (atr * (period - 1) + tr[i]) / period;
    result.push(atr);
  }
  return result;
}

function calculateRSI(closes, period = 14) {
  const gains = [];
  const losses = [];
  for (let i = 1; i < closes.length; i++) {
    const change = closes[i] - closes[i - 1];
    gains.push(change > 0 ? change : 0);
    losses.push(change < 0 ? -change : 0);
  }
  let avgGain = gains.slice(0, period).reduce((a, b) => a + b, 0) / period;
  let avgLoss = losses.slice(0, period).reduce((a, b) => a + b, 0) / period;
  const result = Array(period).fill(null);
  let rs = avgLoss === 0 ? 100 : avgGain / avgLoss;
  result.push(100 - 100 / (1 + rs));
  for (let i = period; i < gains.length; i++) {
    avgGain = (avgGain * (period - 1) + gains[i]) / period;
    avgLoss = (avgLoss * (period - 1) + losses[i]) / period;
    rs = avgLoss === 0 ? 100 : avgGain / avgLoss;
    result.push(100 - 100 / (1 + rs));
  }
  return result;
}

function calculateADX(highs, lows, closes, period = 14) {
  const tr = [];
  const plusDM = [];
  const minusDM = [];
  for (let i = 1; i < closes.length; i++) {
    const hl = highs[i] - lows[i];
    const hc = Math.abs(highs[i] - closes[i - 1]);
    const lc = Math.abs(lows[i] - closes[i - 1]);
    tr.push(Math.max(hl, hc, lc));

    const up = highs[i] - highs[i - 1];
    const down = lows[i - 1] - lows[i];
    plusDM.push(up > down && up > 0 ? up : 0);
    minusDM.push(down > up && down > 0 ? down : 0);
  }

  let smoothedTR = tr.slice(0, period).reduce((a, b) => a + b, 0);
  let smoothedPlus = plusDM.slice(0, period).reduce((a, b) => a + b, 0);
  let smoothedMinus = minusDM.slice(0, period).reduce((a, b) => a + b, 0);

  const dxValues = [];
  const result = Array(period * 2).fill(null);

  for (let i = period; i < tr.length; i++) {
    smoothedTR = smoothedTR - smoothedTR / period + tr[i];
    smoothedPlus = smoothedPlus - smoothedPlus / period + plusDM[i];
    smoothedMinus = smoothedMinus - smoothedMinus / period + minusDM[i];

    const plusDI = (smoothedPlus / (smoothedTR || 1)) * 100;
    const minusDI = (smoothedMinus / (smoothedTR || 1)) * 100;
    const diSum = plusDI + minusDI;
    const dx = diSum === 0 ? 0 : (Math.abs(plusDI - minusDI) / diSum) * 100;
    dxValues.push(dx);

    if (dxValues.length >= period) {
      if (dxValues.length === period) {
        result.push(dxValues.reduce((a, b) => a + b, 0) / period);
      } else {
        const lastAdx = result[result.length - 1];
        result.push((lastAdx * (period - 1) + dx) / period);
      }
    }
  }
  return result;
}

/**
 * SYNTHETIC_ONLY — INVALID FOR MARKET PERFORMANCE CLAIMS.
 * Generates seeded pseudo-random OHLC candles strictly for deterministic engine smoke tests.
 * Never use output from this generator to evaluate strategy profitability or customer enforcement.
 */
export function generateSyntheticDiagnosticSeries(symbol, start, end, interval) {
  const totalBars = Math.floor((end - start) / interval);
  const basePrices = { BTCUSDT: 35000, ETHUSDT: 1900, SOLUSDT: 45, BNBUSDT: 240 };
  let price = basePrices[symbol] || 1000;

  let seed = symbol.split('').reduce((acc, c) => acc + c.charCodeAt(0), 12345);
  function rand() {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  }

  const candles = [];
  for (let i = 0; i < totalBars; i++) {
    const openTime = start + i * interval;
    const closeTime = openTime + interval - 1;
    const t = i / totalBars;
    let drift = 0;
    let vol = 0.0035;
    if (t < 0.25) { drift = 0.00015; vol = 0.003; }
    else if (t < 0.50) { drift = -0.00008; vol = 0.005; }
    else if (t < 0.75) { drift = 0.00012; vol = 0.004; }
    else { drift = 0.00002; vol = 0.0025; }

    const shock = (rand() - 0.5) * 2 * vol;
    const open = price;
    const close = Math.round(open * (1 + drift + shock) * 100) / 100;
    const high = Math.round(Math.max(open, close) * (1 + rand() * vol * 0.8) * 100) / 100;
    const low = Math.round(Math.min(open, close) * (1 - rand() * vol * 0.8) * 100) / 100;
    price = close;

    candles.push({ openTime, closeTime, open, high, low, close });
  }
  return candles;
}

function computeMetrics(fills, assumptions) {
  if (!fills.length) return null;
  const replayFills = fills.map(f => ({
    id: f.id,
    side: f.side,
    entry: f.entry,
    exit: f.exit,
    quantity: f.quantity,
    enteredAt: f.enteredAt,
    exitedAt: f.exitedAt,
    funding: f.funding,
  }));

  const report = accountHistoricalReplay(replayFills, assumptions, STARTING_EQUITY);
  const realized = report.realized;
  const dailyReturns = [];
  const sortedTrades = [...report.trades].sort((a, b) => a.exitedAt - b.exitedAt);
  let dayStart = sortedTrades[0].exitedAt;
  let currentDayNet = 0;
  for (const t of sortedTrades) {
    if (t.exitedAt - dayStart > DAY_MS) {
      dailyReturns.push(currentDayNet / STARTING_EQUITY);
      dayStart = t.exitedAt;
      currentDayNet = 0;
    }
    currentDayNet += t.net;
  }
  if (currentDayNet !== 0) dailyReturns.push(currentDayNet / STARTING_EQUITY);

  const mean = dailyReturns.reduce((a, b) => a + b, 0) / (dailyReturns.length || 1);
  const variance = dailyReturns.reduce((a, b) => a + Math.pow(b - mean, 2), 0) / (dailyReturns.length || 1);
  const stdDev = Math.sqrt(variance);
  const annualizedSharpe = stdDev > 0 ? (mean / stdDev) * Math.sqrt(365) : 0;

  return {
    ...realized,
    annualizedSharpe: Number(annualizedSharpe.toFixed(2)),
    trades: report.trades,
  };
}

export function runSyntheticEngineSmokeTest(outputDir = null) {
  const strategySummaries = {
    STANDARD: { inSampleFills: [], outOfSampleFills: [] },
    HIGH_RISK: { inSampleFills: [], outOfSampleFills: [] },
  };

  for (const symbol of SYMBOLS) {
    const candles15m = generateSyntheticDiagnosticSeries(symbol, SIM_START, SIM_END, FIFTEEN_MIN);
    const candles5m = generateSyntheticDiagnosticSeries(symbol, SIM_START, SIM_END, FIVE_MIN);

    const closes15m = candles15m.map(c => c.close);
    const highs15m = candles15m.map(c => c.high);
    const lows15m = candles15m.map(c => c.low);
    const ema200 = calculateEMA(closes15m, 200);
    const atr14 = calculateATR(highs15m, lows15m, closes15m, 14);
    const rsi14 = calculateRSI(closes15m, 14);
    const adx14 = calculateADX(highs15m, lows15m, closes15m, 14);
    const ema20 = calculateEMA(closes15m, 20);

    let standardCooldownUntil = 0;
    for (let i = 205; i < candles15m.length - 30; i++) {
      const c = candles15m[i];
      if (c.openTime < standardCooldownUntil) continue;
      const price = c.close;
      const atr = atr14[i], rsi = rsi14[i], adx = adx14[i], ema200Val = ema200[i], ema20Val = ema20[i];
      if (!atr || !rsi || !ema200Val || !ema20Val || !adx || adx < 22) continue;

      let side = null;
      if (price > ema200Val * 1.003 && c.low <= ema20Val * 1.002 && c.close > ema20Val && rsi >= 46 && rsi <= 62 && c.close > c.open) {
        side = 'LONG';
      } else if (price < ema200Val * 0.997 && c.high >= ema20Val * 0.998 && c.close < ema20Val && rsi <= 54 && rsi >= 38 && c.close < c.open) {
        side = 'SHORT';
      }
      if (!side) continue;

      standardCooldownUntil = c.openTime + 6 * 60 * ONE_MINUTE;
      const entryPrice = price;
      const stopDistance = Math.max(price * 0.008, atr * 1.2);
      const stop = side === 'LONG' ? entryPrice - stopDistance : entryPrice + stopDistance;
      const signal = {
        id: `STD-${symbol}-${c.openTime}`,
        strategy: 'STANDARD',
        side,
        generatedAt: c.openTime,
        entryExpiresAt: c.openTime + 60 * ONE_MINUTE,
        expiresAt: c.openTime + 18 * 60 * ONE_MINUTE,
        candleIntervalMs: FIFTEEN_MIN,
        entryPrice,
        entryZoneLow: side === 'LONG' ? entryPrice * 0.998 : entryPrice * 0.997,
        entryZoneHigh: side === 'LONG' ? entryPrice * 1.003 : entryPrice * 1.002,
        stop,
        tp1: side === 'LONG' ? entryPrice + stopDistance : entryPrice - stopDistance,
        tp2: side === 'LONG' ? entryPrice + stopDistance * 1.5 : entryPrice - stopDistance * 1.5,
        tp3: side === 'LONG' ? entryPrice + stopDistance * 2.0 : entryPrice - stopDistance * 2.0,
      };
      const forwardCandles = candles15m.slice(i, i + 72);
      const evaluated = evaluateHistoricalSignal(signal, forwardCandles, forwardCandles[forwardCandles.length - 1].closeTime);
      const entered = evaluated.events.find(e => e.type === 'ENTRY_REACHED');
      const exited = evaluated.events.at(-1);
      if (entered && exited && evaluated.simulatedEntry !== null && evaluated.simulatedExit !== null && exited.observedAt > entered.observedAt) {
        const riskAmount = STARTING_EQUITY * RISK_PERCENT;
        const fill = {
          id: signal.id,
          symbol,
          strategy: 'STANDARD',
          side: signal.side,
          entry: evaluated.simulatedEntry,
          exit: evaluated.simulatedExit,
          quantity: riskAmount / Math.abs(evaluated.simulatedEntry - stop),
          enteredAt: entered.observedAt,
          exitedAt: exited.observedAt,
          status: evaluated.status,
          riskAmount,
          isInSample: c.openTime < WALK_FORWARD_SPLIT,
          funding: [],
        };
        if (fill.isInSample) strategySummaries.STANDARD.inSampleFills.push(fill);
        else strategySummaries.STANDARD.outOfSampleFills.push(fill);
        standardCooldownUntil = exited.observedAt + 4 * FIFTEEN_MIN;
      }
    }

    const closes5m = candles5m.map(c => c.close);
    const highs5m = candles5m.map(c => c.high);
    const lows5m = candles5m.map(c => c.low);
    const ema9 = calculateEMA(closes5m, 9);
    const ema21 = calculateEMA(closes5m, 21);
    const atr5m = calculateATR(highs5m, lows5m, closes5m, 14);
    const rsi5m = calculateRSI(closes5m, 14);
    const adx5m = calculateADX(highs5m, lows5m, closes5m, 14);

    let scalpingCooldownUntil = 0;
    for (let i = 50; i < candles5m.length - 20; i++) {
      const c = candles5m[i];
      if (c.openTime < scalpingCooldownUntil) continue;
      const price = c.close;
      const atr = atr5m[i], rsi = rsi5m[i], adx = adx5m[i], e9 = ema9[i], e21 = ema21[i];
      if (!atr || !rsi || !adx || adx < 20 || !e9 || !e21) continue;
      const previous12 = candles5m.slice(i - 12, i);
      const highestHigh = Math.max(...previous12.map(b => b.high));
      const lowestLow = Math.min(...previous12.map(b => b.low));

      let side = null;
      if (c.close > highestHigh && e9 > e21 && price > e21 && rsi >= 52 && rsi <= 72 && c.close > (c.high + c.low) / 2) {
        side = 'LONG';
      } else if (c.close < lowestLow && e9 < e21 && price < e21 && rsi <= 48 && rsi >= 28 && c.close < (c.high + c.low) / 2) {
        side = 'SHORT';
      }
      if (!side) continue;

      scalpingCooldownUntil = c.openTime + 2 * 60 * ONE_MINUTE;
      const entryPrice = price;
      const risk = Math.max(entryPrice * 0.004, atr * 1.2);
      const stop = side === 'LONG' ? entryPrice - risk : entryPrice + risk;
      const signal = {
        id: `HR-${symbol}-${c.openTime}`,
        strategy: 'HIGH_RISK',
        side,
        generatedAt: c.openTime,
        entryExpiresAt: c.openTime + 20 * ONE_MINUTE,
        expiresAt: c.openTime + 4 * 60 * ONE_MINUTE,
        candleIntervalMs: FIVE_MIN,
        entryPrice,
        entryZoneLow: side === 'LONG' ? entryPrice * 0.999 : entryPrice * 0.998,
        entryZoneHigh: side === 'LONG' ? entryPrice * 1.002 : entryPrice * 1.001,
        stop,
        tp1: side === 'LONG' ? entryPrice + risk : entryPrice - risk,
        tp2: side === 'LONG' ? entryPrice + risk * 1.5 : entryPrice - risk * 1.5,
        tp3: null,
      };
      const forwardCandles = candles5m.slice(i, i + 48);
      const evaluated = evaluateHistoricalSignal(signal, forwardCandles, forwardCandles[forwardCandles.length - 1].closeTime);
      const entered = evaluated.events.find(e => e.type === 'ENTRY_REACHED');
      const exited = evaluated.events.at(-1);
      if (entered && exited && evaluated.simulatedEntry !== null && evaluated.simulatedExit !== null && exited.observedAt > entered.observedAt) {
        const riskAmount = STARTING_EQUITY * RISK_PERCENT;
        const fill = {
          id: signal.id,
          symbol,
          strategy: 'HIGH_RISK',
          side: signal.side,
          entry: evaluated.simulatedEntry,
          exit: evaluated.simulatedExit,
          quantity: riskAmount / Math.abs(evaluated.simulatedEntry - stop),
          enteredAt: entered.observedAt,
          exitedAt: exited.observedAt,
          status: evaluated.status,
          riskAmount,
          isInSample: c.openTime < WALK_FORWARD_SPLIT,
          funding: [],
        };
        if (fill.isInSample) strategySummaries.HIGH_RISK.inSampleFills.push(fill);
        else strategySummaries.HIGH_RISK.outOfSampleFills.push(fill);
        scalpingCooldownUntil = exited.observedAt + 6 * FIVE_MIN;
      }
    }
  }

  const stdTotal = computeMetrics([...strategySummaries.STANDARD.inSampleFills, ...strategySummaries.STANDARD.outOfSampleFills], { feeBps: 5, slippageBps: 2, spreadBps: 4 });
  const hrTotal = computeMetrics([...strategySummaries.HIGH_RISK.inSampleFills, ...strategySummaries.HIGH_RISK.outOfSampleFills], { feeBps: 5, slippageBps: 5, spreadBps: 4 });
  const summary = {
    syntheticSimulationOnly: true,
    validForMarketPerformanceClaims: false,
    warning: 'SYNTHETIC PSEUDO-RANDOM CANDLES ONLY — INVALID FOR MARKET PERFORMANCE CLAIMS OR ENFORCEMENT.',
    standard: stdTotal ? { tradeCount: stdTotal.tradeCount, winRate: stdTotal.winRate, net: stdTotal.net, maxDrawdown: stdTotal.maxDrawdown } : null,
    highRisk: hrTotal ? { tradeCount: hrTotal.tradeCount, winRate: hrTotal.winRate, net: hrTotal.net, maxDrawdown: hrTotal.maxDrawdown } : null,
  };

  if (outputDir) {
    mkdirSync(outputDir, { recursive: true });
    writeFileSync(
      path.join(outputDir, 'synthetic-smoke-test.json'),
      JSON.stringify(summary, null, 2) + '\n',
      'utf8',
    );
  }
  return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const manifestArg = process.argv.find(arg => arg.startsWith('--manifest='))?.slice('--manifest='.length);
  const allowSynthetic = process.argv.includes('--allow-synthetic-smoke-test');
  const outputDir = process.argv.find(arg => arg.startsWith('--output-dir='))?.slice('--output-dir='.length) ?? null;

  if (manifestArg) {
    replayHistoricalArchive(path.resolve(manifestArg))
      .then(report => console.log(JSON.stringify(report, null, 2)))
      .catch(error => {
        console.error(`Authorized quantitative backtest failed: ${error instanceof Error ? error.message : 'unknown error'}`);
        process.exitCode = 1;
      });
  } else if (allowSynthetic) {
    console.log(JSON.stringify(runSyntheticEngineSmokeTest(outputDir), null, 2));
  } else {
    console.error('Refusing to run synthetic candles as market evidence. Supply --manifest=<authorized-manifest.json> for genuine archive replay, or --allow-synthetic-smoke-test for diagnostic-only synthetic checks.');
    process.exitCode = 1;
  }
}
