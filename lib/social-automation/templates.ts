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

export function renderSquareTemplate(
  payload: SquareSignalPayload,
  eventType: SquareEventType,
  customHashtags: string[],
  automaticCashtags = true,
  settings: SquareTemplateSettings = {},
): string {
  const symbol = payload.symbol.replace(/(USDT|USDC|USD)$/, '');
  const direction = payload.side === 'LONG' ? 'LONG 🟢' : 'SHORT 🔴';
  const line = (label: string, value: number | string | null) =>
    value === null ? '' : `${label}: ${formatPrice(payload.symbol, value)}`;
  let body: string;
  if (eventType === 'ENTRY_READY') {
    body = [
      `$${symbol} ${direction}`,
      '',
      `Entry: ${formatPrice(payload.symbol, payload.entryPrice)}`,
      line('TP1', payload.tp1),
      line('TP2', payload.tp2),
      payload.tp3 ? line('TP3', payload.tp3) : '',
      `SL: ${formatPrice(payload.symbol, payload.stopLoss)}`,
      '',
      `Strategy: ${payload.strategy === 'HIGH_RISK' ? 'High-Risk' : 'Standard'}`,
      `Timeframe: ${payload.timeframe}`,
      `Signal ID: ${payload.publicSignalId}`,
      'Awaiting entry. Informational signal only; not an execution instruction or exchange-confirmed fill.',
      '',
      'Automated market signal. Manage your own risk.',
    ].filter(Boolean).join('\n');
  } else if (eventType === 'ENTRY_TRIGGERED') {
    body = [
      `$${symbol} ${direction} · ENTRY ZONE OBSERVED`,
      '',
      `Signal ID: ${payload.publicSignalId}`,
      'Market data observed price in the reference entry zone.',
      'This does not confirm a customer trade or exchange fill.',
      '',
      'Automated market signal. Manage your own risk.',
    ].filter(Boolean).join('\n');
  } else {
    body = [
      `$${symbol} ${payload.side} · ${eventType.replaceAll('_', ' ')}`,
      '',
      `Signal ID: ${payload.publicSignalId}`,
      '',
      'Market-data milestone observation only; no customer execution or exchange fill is implied.',
      'No realized profit or loss is claimed.',
      '',
      'Automated market signal. Manage your own risk.',
    ].filter(Boolean).join('\n');
  }
  const configuredTemplate = settings.eventTemplates?.[eventType];
  if (configuredTemplate) {
    const values: Record<string, string> = {
      symbol,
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
    };
    const rendered = configuredTemplate.replace(/\{\{([A-Za-z]+)\}\}/g, (token, key: string) => values[key] ?? token).trim();
    const safetyNotice = eventType === 'ENTRY_READY'
      ? 'Awaiting entry. Informational signal only; not an execution instruction or exchange-confirmed fill.'
      : 'Market-data observation only; no customer execution, exchange fill, or realized profit or loss is implied.';
    body = `${rendered}\n\n${safetyNotice}\nAutomated market signal. Manage your own risk.`;
  }
  const scopedHashtags = [
    ...customHashtags,
    ...(settings.strategyHashtags?.[payload.strategy] ?? []),
    ...(settings.eventHashtags?.[eventType] ?? []),
  ];
  return `${body}\n\n${buildHashtags(payload, eventType, scopedHashtags, automaticCashtags)}`.trim();
}
