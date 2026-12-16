import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BRIDGE_HEARTBEAT_TTL_MS,
  isBridgeHeartbeatFresh,
  readFreshBridgeCandles,
  saveBinanceBridgeIngest,
} from '../lib/binance-bridge-store.ts';
import { describeScannerCandidateProvenance, resolveSignalPersistenceTarget } from '../lib/scanner-provenance.ts';

test('isBridgeHeartbeatFresh rejects expired/stale/future heartbeats and accepts fresh ones', () => {
  const now = 1_797_413_000_000;
  assert.equal(isBridgeHeartbeatFresh(null, now), false);
  assert.equal(
    isBridgeHeartbeatFresh({
      workerId: 'w1',
      runId: 'run-1',
      region: 'in-bom-local',
      heartbeatAt: new Date(now - 10_000).toISOString(),
      expiresAt: new Date(now + 60_000).toISOString(),
      wsConnected: true,
      eligibleCount: 520,
      lastError: null,
    }, now),
    true,
  );

  assert.equal(
    isBridgeHeartbeatFresh({
      workerId: 'w1',
      runId: 'run-1',
      region: 'in-bom-local',
      heartbeatAt: new Date(now - BRIDGE_HEARTBEAT_TTL_MS - 1_000).toISOString(),
      expiresAt: new Date(now - 1_000).toISOString(),
      wsConnected: true,
      eligibleCount: 520,
      lastError: null,
    }, now),
    false,
  );
});

test('bridge store persists valid Binance candles, rejects stale after stop, and recovers on restart', async () => {
  const store = new Map();
  const mockQuery = async (sql, params = []) => {
    const s = String(sql);
    if (s.includes('INSERT INTO public.app_settings')) {
      store.set(params[0], JSON.parse(params[1]));
      return { rows: [], rowCount: 1 };
    }
    if (s.includes('FROM public.app_settings WHERE key = $1')) {
      const val = store.get(params[0]);
      return { rows: val ? [{ value_json: val }] : [], rowCount: val ? 1 : 0 };
    }
    if (s.includes('FROM public.app_settings WHERE key IN')) {
      const rows = params.filter((k) => store.has(k)).map((k) => ({ key: k, value_json: store.get(k) }));
      return { rows, rowCount: rows.length };
    }
    return { rows: [], rowCount: 0 };
  };

  const tfMs = 900_000;
  const now = Date.now();
  const aligned = Math.floor(now / tfMs) * tfMs - tfMs * 215;
  const candles = Array.from({ length: 215 }, (_, i) => ({
    symbol: 'BTCUSDT',
    openTime: aligned + i * tfMs,
    closeTime: aligned + (i + 1) * tfMs - 1,
    high: 95200,
    low: 94900,
    close: 95100 + i,
    volume: 100,
  }));

  const saved = await saveBinanceBridgeIngest({
    workerId: 'bridge-local-1',
    runId: 'e2e-run-1',
    region: 'in-bom-local',
    timeframe: '15m',
    heartbeatAt: new Date(now - 5_000).toISOString(),
    wsConnected: true,
    eligibleCount: 520,
    tickers: [{ symbol: 'BTCUSDT', lastPrice: 95314, quoteVolume24h: 5_000_000_000, priceChangePercent24h: 2.1, sourceTimestamp: now }],
    candles,
    now,
    queryFn: mockQuery,
  });
  assert.equal(saved.acceptedCandles, 215);
  assert.equal(saved.acceptedTickers, 1);

  const fresh = await readFreshBridgeCandles('BTCUSDT', '15m', 210, now, 30 * 60_000, mockQuery);
  assert.ok(fresh);
  assert.equal(fresh.candles.length, 210);
  assert.equal(fresh.runId, 'e2e-run-1');

  // Simulate bridge stopped -> heartbeat expired after TTL
  const staleNow = now + BRIDGE_HEARTBEAT_TTL_MS + 5_000;
  const staleRes = await readFreshBridgeCandles('BTCUSDT', '15m', 210, staleNow, 30 * 60_000, mockQuery);
  assert.equal(staleRes, null);

  // Simulate bridge restart -> fresh heartbeat restores availability
  const restartedNow = staleNow + 2_000;
  await saveBinanceBridgeIngest({
    workerId: 'bridge-local-1',
    runId: 'e2e-run-2',
    region: 'in-bom-local',
    timeframe: '15m',
    heartbeatAt: new Date(restartedNow - 1_000).toISOString(),
    wsConnected: true,
    eligibleCount: 520,
    candles,
    now: restartedNow,
    queryFn: mockQuery,
  });
  const recovered = await readFreshBridgeCandles('BTCUSDT', '15m', 210, restartedNow, 30 * 60_000, mockQuery);
  assert.ok(recovered);
  assert.equal(recovered.runId, 'e2e-run-2');

  // Provenance verification
  assert.equal(resolveSignalPersistenceTarget('BINANCE_USDM_BRIDGE').executable, true);
  assert.equal(describeScannerCandidateProvenance('BINANCE_USDM_BRIDGE').executionEligible, true);
  assert.equal(describeScannerCandidateProvenance('GATEIO_PUBLIC').executionEligible, false);
});
