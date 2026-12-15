import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildFuturesUniverseSnapshot,
  classifyAssetClass,
  classifyCryptoSectors,
} from '../lib/futures-universe';
import {
  getAiHubSupervisorTelemetrySnapshot,
  isAiHubPaidUsageAuthorized,
  isAiHubSupervisorCallAuthorized,
} from '../lib/ai-hub-signal-supervisor';

test('buildFuturesUniverseSnapshot parses >521 USD-M + COIN-M + TradFi equity contracts without truncation', () => {
  const now = Date.now();
  const usdmCrypto = Array.from({ length: 530 }, (_, i) => ({
    symbol: `COIN${i}USDT`,
    pair: `COIN${i}USDT`,
    baseAsset: i === 0 ? 'TAO' : i === 1 ? 'ETH' : `COIN${i}`,
    quoteAsset: i < 490 ? 'USDT' : 'USDC',
    contractType: 'PERPETUAL',
    status: i === 529 ? 'SETTLING' : 'TRADING',
    onboardDate: i === 2 ? now - 2 * 86_400_000 : now - 120 * 86_400_000,
    underlyingType: 'COIN',
    underlyingSubType: ['Layer-1'],
  }));

  const tradfiExamples = ['PATH', 'AMC', 'ANET', 'HUT', 'APLD', 'BYD'].map((sym) => ({
    symbol: `${sym}USDT`,
    pair: `${sym}USDT`,
    baseAsset: sym,
    quoteAsset: 'USDT',
    contractType: 'TRADIFI_PERPETUAL',
    status: 'TRADING',
    onboardDate: now - 5 * 86_400_000,
    underlyingType: sym === 'BYD' ? 'HK_EQUITY' : 'EQUITY',
    underlyingSubType: ['TradFi'],
  }));

  const coinm = Array.from({ length: 30 }, (_, i) => ({
    symbol: i === 0 ? 'BTCUSD_PERP' : `ALT${i}USD_PERP`,
    pair: i === 0 ? 'BTCUSD' : `ALT${i}USD`,
    baseAsset: i === 0 ? 'BTC' : `ALT${i}`,
    quoteAsset: 'USD',
    contractType: 'PERPETUAL',
    contractStatus: 'TRADING',
    onboardDate: now - 200 * 86_400_000,
  }));

  const snapshot = buildFuturesUniverseSnapshot({
    usdmContracts: [...usdmCrypto, ...tradfiExamples],
    coinmContracts: coinm,
    usdmTickers: [
      { symbol: 'COIN0USDT', lastPrice: '450', priceChangePercent: '12.5', quoteVolume: '90000000' },
      { symbol: 'COIN1USDT', lastPrice: '3200', priceChangePercent: '-4.2', quoteVolume: '500000000' },
      { symbol: 'PATHUSDT', lastPrice: '15.2', priceChangePercent: '3.1', quoteVolume: '12000000' },
    ],
    nowMs: now,
  });

  assert.equal(snapshot.counts.totalDiscovered, 566);
  assert.equal(snapshot.counts.usdmTotal, 536);
  assert.equal(snapshot.counts.coinmTotal, 30);
  assert.equal(snapshot.counts.tradfiTotal, 6);
  assert.equal(snapshot.counts.tradfiEquity, 6);
  assert.equal(snapshot.counts.excluded, 1);
  assert.equal(snapshot.counts.newlyListed30d, 7);
  assert.ok(snapshot.sectorCounts.AI >= 1);
  assert.ok(snapshot.sectorCounts.UNVERIFIED >= 1);
  assert.equal(snapshot.topGainers24h[0]?.symbol, 'COIN0USDT');
  assert.equal(snapshot.topLosers24h[0]?.symbol, 'COIN1USDT');
});

test('TradFi equity contracts are never misclassified into crypto sectors', () => {
  const pathContract = {
    symbol: 'PATHUSDT',
    baseAsset: 'PATH',
    quoteAsset: 'USDT',
    contractType: 'TRADIFI_PERPETUAL',
    underlyingType: 'EQUITY',
    underlyingSubType: ['TradFi'],
  };
  const assetClass = classifyAssetClass(pathContract);
  assert.equal(assetClass, 'TRADFI_EQUITY');
  const sec = classifyCryptoSectors('PATH', assetClass, new Date().toISOString());
  assert.equal(sec.verificationStatus, 'UNVERIFIED');
  assert.deepEqual(sec.sectors, ['UNVERIFIED']);
});

test('AI Hub paid usage stays blocked when SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED=false', () => {
  assert.equal(
    isAiHubPaidUsageAuthorized({
      SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED: 'false',
      SMARTEXIT_AI_HUB_PAID_CALLS_AUTHORIZED: 'true',
      SMARTEXIT_AI_HUB_DAILY_SPEND_LIMIT_USD: '50',
    }),
    false,
  );
  assert.equal(
    isAiHubSupervisorCallAuthorized({
      SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED: 'false',
      SMARTEXIT_AI_FREE_USE_AUTHORIZED: 'true',
    }),
    true,
  );
  const snap = getAiHubSupervisorTelemetrySnapshot();
  assert.equal(typeof snap.requestsSent, 'number');
  assert.ok(['OK', 'AI_UNAVAILABLE', 'GATE_DISABLED'].includes(snap.fallbackStatus));
});
