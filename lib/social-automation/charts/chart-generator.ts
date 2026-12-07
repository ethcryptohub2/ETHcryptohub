import sharp from 'sharp';
import type { SquareSignalPayload } from '../types';
import {
  formatPriceWithPrecision,
  getCachedSymbolPrecision,
  type SymbolPricePrecision,
} from '../symbol-precision';

export interface Candle {
  openTime: number;
  closeTime?: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

function escapeXml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export function createSignalChartSvg(
  payload: SquareSignalPayload,
  candles: Candle[],
  options: {
    width?: number;
    height?: number;
    theme?: 'dark' | 'light';
    arrows?: boolean;
    watermarkText?: string;
    candleTimeframe?: string;
  } = {},
): string {
  if (candles.length < 2) throw new Error('No valid candlestick history is available.');
  for (const candle of candles) {
    if (![candle.openTime, candle.open, candle.high, candle.low, candle.close].every((value) => Number.isFinite(value) && value > 0)
      || !Number.isFinite(candle.volume) || candle.volume < 0
      || candle.high < Math.max(candle.open, candle.close)
      || candle.low > Math.min(candle.open, candle.close)
      || candle.high < candle.low) {
      throw new Error('Invalid OHLCV candle values.');
    }
  }
  for (let index = 1; index < candles.length; index++) {
    if (candles[index]!.openTime <= candles[index - 1]!.openTime) {
      throw new Error('Candles must be in strictly ascending time order.');
    }
  }
  const entry = Number(payload.entryPrice);
  const stop = Number(payload.stopLoss);
  const targets = [payload.tp1, payload.tp2, payload.tp3]
    .filter((value): value is number | string => value !== null)
    .map(Number);
  const targetsInDirection = targets.every((value, index) => payload.side === 'LONG'
    ? value > (index ? targets[index - 1]! : entry)
    : value < (index ? targets[index - 1]! : entry));
  if (![entry, stop, ...targets].every((value) => Number.isFinite(value) && value > 0)
    || targets.length !== 3
    || (payload.side === 'LONG' ? stop >= entry : stop <= entry)
    || !targetsInDirection) {
    throw new Error('Signal entry, target, or stop levels are invalid for the selected direction.');
  }
  const width = options.width ?? 1080;
  const height = options.height ?? 1080;
  if (width < 540 || width > 2160 || height < 540 || height > 2160) {
    throw new Error('Chart dimensions are outside the allowed range.');
  }
  const watermarkText = options.watermarkText?.trim() || 'ETHcryptohub';
  if (watermarkText.length > 64) throw new Error('Watermark text exceeds the allowed length.');
  const left = 90;
  const right = 80;
  const top = 120;
  const bottom = 110;
  const plotWidth = width - left - right;
  const historyWidth = plotWidth * 0.68;
  const projectionLeft = left + historyWidth;
  const plotHeight = height - top - bottom;
  const priceHeight = plotHeight - 100;
  const levels = [payload.entryPrice, payload.tp1, payload.tp2, payload.tp3, payload.stopLoss]
    .map(Number).filter((value) => Number.isFinite(value) && value > 0);
  const lows = candles.map((candle) => candle.low);
  const highs = candles.map((candle) => candle.high);
  const dataMin = Math.min(...lows, ...levels);
  const dataMax = Math.max(...highs, ...levels);
  const snapshotPrice = candles[candles.length - 1]!.close;
  const padding = Math.max((dataMax - dataMin) * 0.12, dataMax * 0.0001);
  const min = dataMin - padding;
  const max = dataMax + padding;
  const y = (value: number) => top + ((max - value) / (max - min)) * priceHeight;
  const candleWidth = Math.max(3, historyWidth / candles.length * 0.58);
  const background = options.theme === 'light' ? '#f8fafc' : '#07111f';
  const grid = options.theme === 'light' ? '#dbe3ee' : '#1c2a40';
  const text = options.theme === 'light' ? '#0f172a' : '#e5edf7';
  const biasLabel = payload.side === 'LONG' ? 'BULLISH' : 'BEARISH';
  const biasColor = payload.side === 'LONG' ? '#22c55e' : '#ef4444';
  const precision: SymbolPricePrecision | null = (payload.tickSize !== undefined && payload.tickSize !== null)
    || (payload.pricePrecision !== undefined && payload.pricePrecision !== null)
    ? { tickSize: payload.tickSize, pricePrecision: payload.pricePrecision }
    : getCachedSymbolPrecision(payload.symbol);
  const qualityText = typeof payload.qualityScore === 'number' && Number.isFinite(payload.qualityScore)
    ? `Quality ${Math.round(payload.qualityScore)}/100`
    : '';
  const riskRewardVal = typeof payload.riskReward === 'number' && Number.isFinite(payload.riskReward) && payload.riskReward > 0
    ? payload.riskReward
    : (() => {
        const r = payload.side === 'LONG' ? entry - stop : stop - entry;
        const t = Number(payload.tp3);
        const rew = payload.side === 'LONG' ? t - entry : entry - t;
        return r > 0 && rew > 0 ? rew / r : null;
      })();
  const rrText = riskRewardVal !== null ? `R:R 1:${riskRewardVal.toFixed(2)}` : '';
  const techBar = [qualityText, rrText, payload.technicalSummary?.trim() ?? ''].filter(Boolean).join(' · ');

  let svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
    <rect width="${width}" height="${height}" fill="${background}"/>
    <text x="${left}" y="48" fill="${text}" font-family="Arial" font-size="34" font-weight="700">ETHcryptohub · SmartExit</text>
    <text x="${left}" y="82" fill="${text}" font-family="Arial" font-size="22">${escapeXml(payload.symbol)} · <tspan fill="${biasColor}" font-weight="700">${payload.side} (${biasLabel})</tspan> · ${escapeXml(payload.strategy)}</text>
    <text x="${width-right}" y="82" fill="${text}" font-family="Arial" font-size="15" text-anchor="end">${escapeXml(payload.publicSignalId)}</text>`;
  svg += `<text x="${left}" y="108" fill="${text}" font-family="Arial" font-size="15">Signal TF: ${escapeXml(payload.timeframe)} · Candle TF: ${escapeXml(options.candleTimeframe ?? payload.timeframe)}${techBar ? ` · ${escapeXml(techBar.slice(0, 72))}` : ''}</text>`;
  svg += `<rect x="${projectionLeft}" y="${top}" width="${plotWidth-historyWidth}" height="${priceHeight}" fill="${options.theme === 'light' ? '#eaf2fb' : '#101e32'}" opacity="0.88"/>
    <text x="${projectionLeft+12}" y="${top+25}" fill="${text}" font-family="Arial" font-size="15">ILLUSTRATIVE PROJECTION</text>`;
  for (let i = 0; i <= 6; i++) {
    const gy = top + (priceHeight / 6) * i;
    svg += `<line x1="${left}" y1="${gy}" x2="${width-right}" y2="${gy}" stroke="${grid}" stroke-width="1"/>`;
    const price = max - ((max - min) / 6) * i;
    svg += `<text x="${left-10}" y="${gy+6}" fill="${text}" font-family="Arial" font-size="15" text-anchor="end">${priceLabel(price, payload.symbol, precision)}</text>`;
  }
  svg += `<line x1="${projectionLeft}" y1="${top}" x2="${projectionLeft}" y2="${top+priceHeight}" stroke="${grid}" stroke-width="2" stroke-dasharray="8 8"/>`;
  const line = (
    value: number,
    color: string,
    label: string,
    labelY: number,
    dashed = false,
    achieved = false,
    exactValue = priceLabel(value, payload.symbol, precision),
  ) => {
    const py = y(value);
    const dash = dashed ? ' stroke-dasharray="6 6"' : '';
    const marker = achieved ? ' ✓' : '';
    const fontSize = Math.max(9, Math.min(16, Math.floor(250 / (label.length + exactValue.length + 2))));
    const boxLeft = width - right - 165;
    const connector = Math.abs(labelY - py) > 2
      ? `<line x1="${boxLeft}" y1="${py}" x2="${boxLeft}" y2="${labelY}" stroke="${color}" stroke-width="1" opacity="0.75"/>`
      : '';
    return `<line x1="${left}" y1="${py}" x2="${width-right}" y2="${py}" stroke="${color}" stroke-width="3"${dash}/>
      ${connector}<rect x="${boxLeft}" y="${labelY-20}" width="165" height="40" rx="6" fill="${background}" opacity="0.96"/>
      <text x="${width-right-8}" y="${labelY+6}" fill="${color}" font-family="Arial" font-size="${fontSize}" text-anchor="end">${escapeXml(label)}${marker} ${escapeXml(exactValue)}</text>`;
  };
  const entryY = y(Number(payload.entryPrice));
  const stopY = y(Number(payload.stopLoss));
  const targetY = y(Number(payload.side === 'LONG' ? payload.tp1 : payload.tp1));
  svg += `<rect x="${left}" y="${Math.min(entryY, targetY)}" width="${plotWidth}" height="${Math.max(1, Math.abs(entryY-targetY))}" fill="#22c55e" opacity="0.07"/>
    <rect x="${left}" y="${Math.min(entryY, stopY)}" width="${plotWidth}" height="${Math.max(1, Math.abs(entryY-stopY))}" fill="#ef4444" opacity="0.08"/>`;
  const levelLines = [
    { value: snapshotPrice, color: '#38bdf8', label: 'SNAPSHOT', dashed: true, exactValue: priceLabel(snapshotPrice, payload.symbol, precision) },
    { value: Number(payload.entryPrice), color: '#facc15', label: 'ENTRY', exactValue: preciseLevelLabel(payload.entryPrice, payload.symbol, precision) },
    { value: Number(payload.stopLoss), color: '#ef4444', label: 'SL', exactValue: preciseLevelLabel(payload.stopLoss, payload.symbol, precision) },
    { value: Number(payload.tp1), color: '#22c55e', label: 'TP1', exactValue: preciseLevelLabel(payload.tp1, payload.symbol, precision), achieved: payload.achievedTargets?.includes('TP1_HIT') },
    { value: Number(payload.tp2), color: '#22c55e', label: 'TP2', exactValue: preciseLevelLabel(payload.tp2, payload.symbol, precision), achieved: payload.achievedTargets?.includes('TP2_HIT') },
    ...(payload.tp3 ? [{
      value: Number(payload.tp3), color: '#22c55e', label: 'TP3',
      exactValue: preciseLevelLabel(payload.tp3, payload.symbol, precision),
      achieved: payload.achievedTargets?.includes('TP3_HIT'),
    }] : []),
  ].map((item) => ({ ...item, lineY: y(item.value), labelY: y(item.value) }))
    .sort((a, b) => a.lineY - b.lineY);
  const minLabelY = top + 20;
  const maxLabelY = top + priceHeight - 20;
  const labelGap = 44;
  for (let index = 0; index < levelLines.length; index++) {
    const previousLabelY = levelLines[index - 1]?.labelY;
    levelLines[index]!.labelY = Math.max(levelLines[index]!.lineY, previousLabelY === undefined
      ? minLabelY
      : previousLabelY + labelGap);
  }
  const overflow = levelLines[levelLines.length - 1]!.labelY - maxLabelY;
  if (overflow > 0) {
    for (const item of levelLines) item.labelY -= overflow;
    for (let index = levelLines.length - 2; index >= 0; index--) {
      levelLines[index]!.labelY = Math.min(levelLines[index]!.labelY, levelLines[index + 1]!.labelY - labelGap);
    }
  }
  const underflow = minLabelY - levelLines[0]!.labelY;
  if (underflow > 0) {
    for (const item of levelLines) item.labelY += underflow;
  }
  for (const item of levelLines) {
    svg += line(item.value, item.color, item.label, item.labelY, item.dashed, item.achieved, item.exactValue);
  }
  const tech = payload.technicalIndicators;
  if (tech) {
    for (const [techLabel, techValue, techColor] of [
      ['SUP', tech.support, '#94a3b8'],
      ['RES', tech.resistance, '#cbd5e1'],
    ] as const) {
      if (typeof techValue === 'number' && Number.isFinite(techValue) && techValue > min && techValue < max) {
        const ty = y(techValue);
        svg += `<line x1="${left}" y1="${ty}" x2="${projectionLeft}" y2="${ty}" stroke="${techColor}" stroke-width="1.5" stroke-dasharray="4 6" opacity="0.7"/>
          <text x="${left+6}" y="${Math.max(top + 16, ty - 5)}" fill="${techColor}" font-family="Arial" font-size="12" opacity="0.9">${techLabel} ${priceLabel(techValue, payload.symbol, precision)}</text>`;
      }
    }
  }

  candles.forEach((candle, index) => {
    const cx = left + (index + 0.5) * (historyWidth / candles.length);
    const bullish = candle.close >= candle.open;
    const color = bullish ? '#22c55e' : '#ef4444';
    const openY = y(candle.open);
    const closeY = y(candle.close);
    svg += `<line x1="${cx}" y1="${y(candle.high)}" x2="${cx}" y2="${y(candle.low)}" stroke="${color}" stroke-width="2"/>`;
    svg += `<rect x="${cx-candleWidth/2}" y="${Math.min(openY, closeY)}" width="${candleWidth}" height="${Math.max(2, Math.abs(closeY-openY))}" fill="${color}" rx="1"/>`;
  });
  const volumeMax = Math.max(...candles.map((candle) => candle.volume), 1);
  const volumeTop = top + priceHeight + 20;
  const volumeHeight = 65;
  svg += `<line x1="${left}" y1="${volumeTop}" x2="${width-right}" y2="${volumeTop}" stroke="${grid}" stroke-width="1"/>
    <text x="${left}" y="${volumeTop+16}" fill="${text}" font-family="Arial" font-size="13">VOLUME</text>`;
  candles.forEach((candle, index) => {
    const cx = left + (index + 0.5) * (historyWidth / candles.length);
    const barHeight = candle.volume / volumeMax * volumeHeight;
    const color = candle.close >= candle.open ? '#22c55e' : '#ef4444';
    svg += `<rect x="${cx-candleWidth/2}" y="${volumeTop+volumeHeight-barHeight}" width="${candleWidth}" height="${Math.max(1, barHeight)}" fill="${color}" opacity="0.72"/>`;
  });
  const firstTime = new Date(candles[0]!.openTime);
  const lastTime = new Date(candles[candles.length - 1]!.closeTime ?? candles[candles.length - 1]!.openTime);
  const timeAxisY = volumeTop + volumeHeight + 28;
  svg += `<text x="${left}" y="${timeAxisY}" fill="${text}" font-family="Arial" font-size="15">${firstTime.toISOString().slice(0,16).replace('T',' ')} UTC</text>
    <text x="${left+historyWidth}" y="${timeAxisY}" fill="${text}" font-family="Arial" font-size="15" text-anchor="end">${lastTime.toISOString().slice(0,16).replace('T',' ')} UTC</text>`;

  if (options.arrows !== false) {
    const projectionX = projectionLeft + 12;
    if (payload.side === 'LONG') {
      const arrowY = y(snapshotPrice);
      svg += `<path d="M ${projectionX+4} ${arrowY+80} C ${projectionX+36} ${arrowY+20}, ${projectionX+70} ${arrowY-18}, ${projectionX+112} ${arrowY-95}" fill="none" stroke="#22c55e" stroke-width="8" stroke-linecap="round"/>
        <path d="M ${projectionX+112} ${arrowY-95} l -30 10 m 30 -10 l -8 32" fill="none" stroke="#22c55e" stroke-width="8" stroke-linecap="round"/>
        <text x="${projectionX+8}" y="${arrowY+115}" fill="#22c55e" font-family="Arial" font-size="16">Possible LONG</text>`;
    } else {
      const arrowY = y(snapshotPrice);
      const labelY = Math.max(top + 50, arrowY - 115);
      svg += `<path d="M ${projectionX+4} ${arrowY-80} C ${projectionX+36} ${arrowY-20}, ${projectionX+70} ${arrowY+18}, ${projectionX+112} ${arrowY+95}" fill="none" stroke="#ef4444" stroke-width="8" stroke-linecap="round"/>
        <path d="M ${projectionX+112} ${arrowY+95} l -30 -10 m 30 10 l -8 -32" fill="none" stroke="#ef4444" stroke-width="8" stroke-linecap="round"/>
        <text x="${projectionX+8}" y="${labelY}" fill="#ef4444" font-family="Arial" font-size="16">Possible SHORT</text>`;
    }
  }
  const signalTime = new Date(payload.eventTimestamp ?? payload.generatedAt).toISOString().slice(0, 16).replace('T', ' ');
  svg += `<text x="${left}" y="${height-70}" fill="${text}" font-family="Arial" font-size="17">Snapshot ${priceLabel(snapshotPrice, payload.symbol, precision)} · Signal ${signalTime} UTC</text>
    <text x="${left}" y="${height-38}" fill="${text}" font-family="Arial" font-size="17">Market snapshot · Direction arrow is illustrative, not a forecast or guarantee</text>
    <text x="${width-right}" y="${height-38}" fill="${text}" font-family="Arial" font-size="18" text-anchor="end">${escapeXml(watermarkText)}</text></svg>`;
  return svg;
}

export async function generateSignalChart(
  payload: SquareSignalPayload,
  candles: Candle[],
  options: {
    width?: number;
    height?: number;
    theme?: 'dark' | 'light';
    arrows?: boolean;
    watermarkText?: string;
    candleTimeframe?: string;
  } = {},
): Promise<Buffer> {
  return sharp(Buffer.from(createSignalChartSvg(payload, candles, options))).png().toBuffer();
}

function priceLabel(value: number, symbol?: string, precision?: SymbolPricePrecision | null): string {
  if (symbol && precision) {
    return formatPriceWithPrecision(symbol, value, precision);
  }
  const magnitude = Math.abs(value);
  const digits = magnitude >= 1000 ? 2 : magnitude >= 1 ? 4 : 8;
  return value.toLocaleString('en-US', { maximumFractionDigits: digits, useGrouping: false });
}

function preciseLevelLabel(
  value: number | string,
  symbol?: string,
  precision?: SymbolPricePrecision | null,
): string {
  if (symbol && precision) {
    return formatPriceWithPrecision(symbol, value, precision);
  }
  if (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value)) {
    const [whole, fraction = ''] = value.split('.');
    const exactFraction = fraction.replace(/0+$/, '');
    return exactFraction ? `${whole}.${exactFraction}` : whole!;
  }
  return Number(value).toLocaleString('en-US', { maximumFractionDigits: 12, useGrouping: false });
}
