import type { SquareEventType, SquareSignalPayload, SquareTemplateSettings } from './types';
import { buildHashtags } from './hashtags';

export function formatPrice(_symbol: string, value: number | string): string {
  const exact = String(value).trim();
  if (/^\d+(?:\.\d+)?$/.test(exact)) {
    const [whole, fraction = ''] = exact.split('.');
    const trimmedFraction = fraction.replace(/0+$/, '');
    return trimmedFraction ? `${whole}.${trimmedFraction}` : whole!;
  }
  const price = Number(value);
  if (!Number.isFinite(price)) return 'N/A';
  const decimals = price < 1 ? 8 : price < 100 ? 4 : 2;
  return price.toFixed(decimals).replace(/\.?0+$/, (match) => match.startsWith('.') ? '' : match);
}

export function directionAwareMovement(entry: number, exit: number, side: 'LONG' | 'SHORT'): number {
  if (!Number.isFinite(entry) || entry <= 0 || !Number.isFinite(exit)) return Number.NaN;
  return side === 'LONG' ? ((exit - entry) / entry) * 100 : ((entry - exit) / entry) * 100;
}

function computeDisplayRiskReward(payload: SquareSignalPayload): number | null {
  if (typeof payload.riskReward === 'number' && Number.isFinite(payload.riskReward) && payload.riskReward > 0) {
    return payload.riskReward;
  }
  const entry = Number(payload.entryPrice);
  const stop = Number(payload.stopLoss);
  const target = Number(payload.tp3 ?? payload.tp2 ?? payload.tp1);
  if (![entry, stop, target].every((v) => Number.isFinite(v) && v > 0)) return null;
  const risk = payload.side === 'LONG' ? entry - stop : stop - entry;
  const reward = payload.side === 'LONG' ? target - entry : entry - target;
  if (risk <= 0 || reward <= 0) return null;
  return reward / risk;
}

function buildTechnicalAnalysisLine(payload: SquareSignalPayload): string | null {
  if (typeof payload.technicalSummary === 'string' && payload.technicalSummary.trim()) {
    return `Technical Evidence: ${payload.technicalSummary.trim()}`;
  }
  const tech = payload.technicalIndicators;
  if (!tech) return null;
  const parts: string[] = [];
  if (tech.supertrend && tech.supertrend !== 'UNAVAILABLE') parts.push(`SuperTrend ${tech.supertrend}`);
  if (tech.emaDirection && tech.emaDirection !== 'UNAVAILABLE') parts.push(`EMA ${tech.emaDirection}`);
  if (typeof tech.rsi === 'number' && Number.isFinite(tech.rsi)) parts.push(`RSI(14) ${tech.rsi.toFixed(1)}`);
  if (typeof tech.adx === 'number' && Number.isFinite(tech.adx)) parts.push(`ADX(14) ${tech.adx.toFixed(1)}`);
  if (typeof tech.relativeVolume === 'number' && Number.isFinite(tech.relativeVolume)) parts.push(`RVol ${tech.relativeVolume.toFixed(2)}x`);
  if (tech.btcRegime && tech.btcRegime !== 'UNAVAILABLE') parts.push(`BTC ${tech.btcRegime}`);
  return parts.length > 0 ? `Technical Evidence: ${parts.join(' | ')}` : null;
}

export function renderSquareTemplate(
  payload: SquareSignalPayload,
  eventType: SquareEventType,
  customHashtags: string[],
  automaticCashtags = true,
  settings: SquareTemplateSettings = {},
): string {
  const symbol = payload.symbol.replace(/(USDT|USDC|USD)$/, '');
  const bias = payload.side === 'LONG' ? 'BULLISH' : 'BEARISH';
  const direction = payload.side === 'LONG' ? 'LONG 🟢' : 'SHORT 🔴';
  const environmentLabel = payload.fixtureLabel?.trim()
    || payload.environmentLabel?.trim()
    || (payload.demoMode !== false ? 'DEMO / Testing (Non-Advisory Market Observation)' : 'Market Observation');
  const achieved = new Set(payload.achievedTargets ?? []);
  if (eventType === 'TP1_HIT') achieved.add('TP1_HIT');
  if (eventType === 'TP2_HIT') {
    achieved.add('TP1_HIT');
    achieved.add('TP2_HIT');
  }
  if (eventType === 'TP3_HIT') {
    achieved.add('TP1_HIT');
    achieved.add('TP2_HIT');
    achieved.add('TP3_HIT');
  }

  const line = (label: string, value: number | string | null, hit = false) =>
    value === null ? '' : `${label}: ${formatPrice(payload.symbol, value)}${hit ? ' ✓' : ''}`;
  const qualityScore = typeof payload.qualityScore === 'number' && Number.isFinite(payload.qualityScore)
    ? `${Math.round(payload.qualityScore)}/100`
    : null;
  const riskRewardValue = computeDisplayRiskReward(payload);
  const riskRewardText = riskRewardValue !== null ? `1:${riskRewardValue.toFixed(2)}` : null;
  const qualityMetricLine = [
    qualityScore ? `Quality Score: ${qualityScore}` : '',
    riskRewardText ? `R:R: ${riskRewardText}` : '',
  ].filter(Boolean).join(' · ');
  const technicalLine = buildTechnicalAnalysisLine(payload);

  const levelsBlock = [
    `Pair: ${payload.symbol} (${bias})`,
    `Entry: ${formatPrice(payload.symbol, payload.entryPrice)}`,
    line('TP1', payload.tp1, achieved.has('TP1_HIT')),
    line('TP2', payload.tp2, achieved.has('TP2_HIT')),
    payload.tp3 ? line('TP3', payload.tp3, achieved.has('TP3_HIT')) : '',
    `SL: ${formatPrice(payload.symbol, payload.stopLoss)}`,
  ].filter(Boolean);

  let body: string;
  if (eventType === 'ENTRY_READY') {
    body = [
      `$${symbol} ${direction} · [${environmentLabel}]`,
      '',
      ...levelsBlock,
      '',
      qualityMetricLine,
      technicalLine ?? '',
      `Strategy: ${payload.strategy === 'HIGH_RISK' ? 'High-Risk' : 'Standard'} | Timeframe: ${payload.timeframe}`,
      `Signal ID: ${payload.publicSignalId}`,
      'Awaiting entry. Informational signal only; not an execution instruction or exchange-confirmed fill.',
      '',
      'Demo/testing market observation. Automated market signal. Manage your own risk.',
    ].filter(Boolean).join('\n');
  } else if (eventType === 'ENTRY_TRIGGERED') {
    const evidenceLine = payload.exchangeEvidenceSource
      ? `Exchange Evidence: ${payload.exchangeEvidenceSource}`
      : '';
    body = [
      `$${symbol} ${direction} · ENTRY ZONE OBSERVED · [${environmentLabel}]`,
      '',
      ...levelsBlock,
      '',
      qualityMetricLine,
      technicalLine ?? '',
      evidenceLine,
      `Strategy: ${payload.strategy === 'HIGH_RISK' ? 'High-Risk' : 'Standard'} | Timeframe: ${payload.timeframe}`,
      `Signal ID: ${payload.publicSignalId}`,
      'Market data observed price in the reference entry zone.',
      'This does not confirm a customer trade or exchange fill.',
      '',
      'Demo/testing market observation. Automated market signal. Manage your own risk.',
    ].filter(Boolean).join('\n');
  } else {
    const evidenceLine = payload.exchangeEvidenceSource
      ? `Exchange Evidence: ${payload.exchangeEvidenceSource}`
      : '';
    const triggerLine = payload.triggerPrice !== null && payload.triggerPrice !== undefined
      ? `Observed Trigger Level: ${formatPrice(payload.symbol, payload.triggerPrice)}`
      : '';
    body = [
      `$${symbol} ${payload.side} · ${eventType.replaceAll('_', ' ')} · [${environmentLabel}]`,
      '',
      ...levelsBlock,
      '',
      qualityMetricLine,
      technicalLine ?? '',
      evidenceLine,
      triggerLine,
      `Strategy: ${payload.strategy === 'HIGH_RISK' ? 'High-Risk' : 'Standard'} | Timeframe: ${payload.timeframe}`,
      `Signal ID: ${payload.publicSignalId}`,
      '',
      'Market-data milestone observation only; no customer execution or exchange fill is implied.',
      'No realized profit or loss is claimed.',
      '',
      'Demo/testing market observation. Automated market signal. Manage your own risk.',
    ].filter(Boolean).join('\n');
  }
  const configuredTemplate = settings.eventTemplates?.[eventType];
  if (configuredTemplate) {
    const values: Record<string, string> = {
      symbol,
      pair: payload.symbol,
      side: payload.side,
      direction,
      entryPrice: formatPrice(payload.symbol, payload.entryPrice),
      entryZoneLow: formatPrice(payload.symbol, payload.entryZoneLow),
      entryZoneHigh: formatPrice(payload.symbol, payload.entryZoneHigh),
      tp1: formatPrice(payload.symbol, payload.tp1),
      tp2: formatPrice(payload.symbol, payload.tp2),
      tp3: payload.tp3 === null ? 'N/A' : formatPrice(payload.symbol, payload.tp3),
      stopLoss: formatPrice(payload.symbol, payload.stopLoss),
      strategy: payload.strategy === 'HIGH_RISK' ? 'High-Risk' : 'Standard',
      timeframe: payload.timeframe,
      signalId: payload.publicSignalId,
      eventType,
      qualityScore: qualityScore ?? 'N/A',
      riskReward: riskRewardText ?? 'N/A',
      technicalSummary: payload.technicalSummary?.trim() || 'Verified market indicators',
      environment: environmentLabel,
    };
    const rendered = configuredTemplate.replace(/\{\{([A-Za-z]+)\}\}/g, (token, key: string) => values[key] ?? token).trim();
    const safetyNotice = eventType === 'ENTRY_READY'
      ? `Mode: ${environmentLabel}. Awaiting entry. Informational signal only; not an execution instruction or exchange-confirmed fill.`
      : `Mode: ${environmentLabel}. Market-data observation only; no customer execution, exchange fill, or realized profit or loss is implied.`;
    body = `${rendered}\n\n${safetyNotice}\nAutomated market signal. Manage your own risk.`;
  }
  const scopedHashtags = [
    ...customHashtags,
    ...(settings.strategyHashtags?.[payload.strategy] ?? []),
    ...(settings.eventHashtags?.[eventType] ?? []),
  ];
  return `${body}\n\n${buildHashtags(payload, eventType, scopedHashtags, automaticCashtags)}`.trim();
}
