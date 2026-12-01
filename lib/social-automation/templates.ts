import type { SquareEventType, SquareSignalPayload } from './types';
import { buildHashtags } from './hashtags';

export function formatPrice(symbol: string, value: number | string): string {
  const price = Number(value);
  if (!Number.isFinite(price)) return 'N/A';
  const decimals = /USDT$/.test(symbol) && price < 1 ? 6 : price < 1 ? 8 : price < 100 ? 4 : 2;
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
  return `${body}\n\n${buildHashtags(payload, eventType, customHashtags, automaticCashtags)}`.trim();
}
