import assert from 'node:assert/strict';
import test from 'node:test';
import { BinanceWsKlineEngine } from './ws-kline-engine.ts';

test('health reads report a stale socket without changing WebSocket engine state', () => {
  const engine = new BinanceWsKlineEngine();
  Object.assign(engine, {
    state: 'CONNECTED',
    lastMessageAt: 1_000,
    sockets: [],
  });

  const health = engine.getHealth(40_000);

  assert.equal(health.state, 'STALE');
  assert.equal(engine.state, 'CONNECTED');
});
