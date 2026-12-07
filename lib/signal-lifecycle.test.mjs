import assert from 'node:assert/strict';
import test from 'node:test';
import { persistCandleTransitions } from './signal-lifecycle.ts';

function makeMockPool({ signalRow, executionRow = null }) {
  const queries = [];
  const client = {
    async query(sql, params = []) {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      queries.push({ sql: normalized, params });
      if (normalized === 'BEGIN' || normalized === 'COMMIT' || normalized === 'ROLLBACK') {
        return { rowCount: 0, rows: [] };
      }
      if (normalized.startsWith('SELECT status, entry_status')) {
        return { rowCount: 1, rows: [signalRow] };
      }
      if (normalized.startsWith('SELECT execution_status, created_at')) {
        return executionRow ? { rowCount: 1, rows: [executionRow] } : { rowCount: 0, rows: [] };
      }
      if (normalized.startsWith('INSERT INTO public.signal_events')) {
        return { rowCount: 1, rows: [{ id: 'evt-1' }] };
      }
      return { rowCount: 1, rows: [] };
    },
    release() {},
  };
  return {
    queries,
    pool: {
      async connect() {
        return client;
      },
    },
  };
}

const baseSignal = {
  id: 'sig-1',
  signal_key: 'HIGH_RISK:BTCUSDT:5m:1',
  legacy_scalping_signal_id: null,
  scanner_type: 'HIGH_RISK',
  symbol: 'BTCUSDT',
  timeframe: '5m',
  side: 'LONG',
  status: 'ACTIVE',
  entry_status: 'OPEN',
  generated_at: '2026-12-01T00:00:00.000Z',
  lifecycle_checked_at: '2026-12-01T00:00:00.000Z',
  entry_expires_at: '2026-12-01T00:10:00.000Z',
  expires_at: '2026-12-01T02:00:00.000Z',
  entry_price: '100',
  entry_zone_low: '99.9',
  entry_zone_high: '100.1',
  initial_stop: '98.5',
  tp1: '101.5',
  tp2: '103',
  tp3: null,
  latest_price: '100.2',
  setup_score: 90,
};

test('confirmed trade execution transitions entry_status to ENTERED and prevents false MISSED status', async () => {
  const { pool, queries } = makeMockPool({
    signalRow: { status: 'ACTIVE', entry_status: 'OPEN', entry_price: '100', setup_score: 90 },
    executionRow: { execution_status: 'CLOSED', created_at: '2026-12-01T00:01:00.000Z', entry_price: '100.05' },
  });
  const now = Date.parse('2026-12-01T00:15:00.000Z'); // past entry_expires_at
  await persistCandleTransitions(baseSignal, [], 100.5, now, pool);

  const eventInserts = queries.filter((q) => q.sql.startsWith('INSERT INTO public.signal_events'));
  assert.equal(eventInserts.length, 1);
  assert.equal(eventInserts[0].params[2], 'ENTRY_REACHED');

  const updates = queries.filter((q) => q.sql.startsWith('UPDATE public.market_signals SET status'));
  assert.equal(updates.length, 1);
  assert.equal(updates[0].params[1], 'ACTIVE');
  assert.equal(updates[0].params[2], 'ENTERED');
});

test('signal without confirmed trade execution still transitions to MISSED after entry_expires_at', async () => {
  const { pool, queries } = makeMockPool({
    signalRow: { status: 'ACTIVE', entry_status: 'OPEN', entry_price: '100', setup_score: 90 },
    executionRow: null,
  });
  const now = Date.parse('2026-12-01T00:15:00.000Z');
  await persistCandleTransitions(baseSignal, [], 100.5, now, pool);

  const eventInserts = queries.filter((q) => q.sql.startsWith('INSERT INTO public.signal_events'));
  assert.equal(eventInserts.length, 1);
  assert.equal(eventInserts[0].params[2], 'ENTRY_MISSED');

  const updates = queries.filter((q) => q.sql.startsWith('UPDATE public.market_signals SET status'));
  assert.equal(updates.length, 1);
  assert.equal(updates[0].params[1], 'MISSED');
  assert.equal(updates[0].params[2], 'MISSED');
});
