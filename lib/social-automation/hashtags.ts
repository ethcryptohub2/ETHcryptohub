import type { SquareEventType, SquareSignalPayload } from './types';

export function cashtagForSymbol(symbol: string): string | null {
  if (!/^[A-Z0-9]{2,32}$/.test(symbol)) return null;
  for (const suffix of ['USDT', 'USDC', 'USD', 'BTC', 'ETH']) {
    if (symbol.endsWith(suffix) && symbol.length > suffix.length) {
      return `$${symbol.slice(0, -suffix.length)}`;
    }
  }
  return null;
}

export function buildHashtags(
  payload: SquareSignalPayload,
  eventType: SquareEventType,
  custom: string[],
  automaticCashtags: boolean,
): string {
  const tags = new Set<string>();
  for (const tag of [...custom, '#SmartExit', '#ETHcryptohub']) {
    const trimmed = tag.trim();
    if (!/^#[A-Za-z0-9_]{1,50}$/.test(trimmed)) continue;
    tags.add(trimmed);
  }
  if (automaticCashtags) {
    const cashtag = cashtagForSymbol(payload.symbol);
    if (cashtag) tags.add(cashtag);
  }
  return [...tags].join(' ');
}
