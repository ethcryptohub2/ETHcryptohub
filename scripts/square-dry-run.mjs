import { renderSquareTemplate } from '../lib/social-automation/templates.ts';

const payload = {
  publicSignalId: 'SE-EXAMPLE',
  symbol: 'BTCUSDT',
  side: 'LONG',
  strategy: 'STANDARD',
  timeframe: '15m',
  entryPrice: 95000,
  entryZoneLow: 94850,
  entryZoneHigh: 95150,
  tp1: 95750,
  tp2: 96500,
  tp3: 97500,
  stopLoss: 94000,
  generatedAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
  marketObservationOnly: true,
};

console.log(renderSquareTemplate(payload, 'ENTRY_READY', ['#SmartExit', '#ETHcryptohub'], true));
