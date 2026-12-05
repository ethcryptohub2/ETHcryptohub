import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import ts from 'typescript';

import {
  fetchBoundedHistory,
  fetchBoundedHistoryBatch,
  parseRateLimitInfo,
} from './bounded-history.ts';
import {
  classifyReconciliationRecord,
  buildReconciliationPreview,
  collectHistoricalEvidenceReadOnly,
  collectSymbolEvidenceBatch,
  createSymbolEvidenceCheckpoint,
  matchExecutionsWithExchangeEvidence,
} from './reconciliation-preview.ts';

function verifiedClosed(overrides = {}) {
  return {
    recordId: 'r1',
    reconciliationStatus: 'RECONCILED',
    account: 'user:2:BINANCE:DEMO',
    symbol: 'BULLAUSDT',
    exchangeOrderId: '12345',
    currency: 'USDT',
    verifiedEntryQty: 1930,
    verifiedExitQty: 1930,
    entryPrice: 0.0518,
    exitPrice: 0.05,
    grossRealizedPnl: 3.5,
    commission: 0.1,
    fundingFee: -0.02,
    netRealizedPnl: 3.38,
    sources: ['userTrades', 'income', 'allOrders'],
    isClosed: true,
    ...overrides,
  };
}

test('verified closed record reconciles net = gross - commission + funding', () => {
  const r = classifyReconciliationRecord(verifiedClosed());
  assert.equal(r.classification, 'verified');
});

test('unavailable when account-specific exchange evidence unavailable', () => {
  const r = classifyReconciliationRecord(verifiedClosed({ evidenceAvailable: false }));
  assert.equal(r.classification, 'unavailable');
});

test('ambiguous on conflicting identity / non-USDT / net mismatch', () => {
  assert.equal(classifyReconciliationRecord(verifiedClosed({ ambiguous: true })).classification, 'ambiguous');
  assert.equal(classifyReconciliationRecord(verifiedClosed({ currency: 'USDC' })).classification, 'ambiguous');
  assert.equal(classifyReconciliationRecord(verifiedClosed({ netRealizedPnl: 999 })).classification, 'ambiguous');
});

test('unmatched when no order identity or incomplete exit', () => {
  assert.equal(
    classifyReconciliationRecord(
      verifiedClosed({ exchangeOrderId: null, clientOrderId: null, algoId: null, clientAlgoId: null }),
    ).classification,
    'unmatched',
  );
  assert.equal(classifyReconciliationRecord(verifiedClosed({ verifiedExitQty: 1000 })).classification, 'unmatched');
  assert.equal(classifyReconciliationRecord(verifiedClosed({ commission: null })).classification, 'unmatched');
});

test('read-only preview performs no writes and counts classes', () => {
  const p = buildReconciliationPreview({
    records: [
      verifiedClosed(),
      verifiedClosed({ recordId: 'r2', evidenceAvailable: false }),
      verifiedClosed({ recordId: 'r3', ambiguous: true }),
    ],
  });
  assert.equal(p.readOnly, true);
  assert.equal(p.writesPerformed, 0);
  assert.equal(p.openPositionsExcluded, true);
  assert.equal(p.requiresSeparateApprovalForWrites, true);
  assert.equal(p.totalRecords, 3);
  assert.equal(p.counts.verified, 1);
  assert.equal(p.counts.unavailable, 1);
  assert.equal(p.counts.ambiguous, 1);
});

test('bounded-history detects 429, -1003, and Retry-After and backs off deterministically', async () => {
  assert.deepEqual(parseRateLimitInfo(Object.assign(new Error('HTTP 429'), { status: 429, retryAfter: '2' })), {
    isRateLimit: true,
    retryAfterMs: 2000,
  });
  assert.deepEqual(parseRateLimitInfo({ exchangeCode: -1003, message: 'Too many requests' }), {
    isRateLimit: true,
    retryAfterMs: null,
  });

  const sleeps = [];
  let calls = 0;
  const items = await fetchBoundedHistory(
    async () => {
      calls += 1;
      if (calls === 1) {
        throw Object.assign(new Error('Demo provider returned HTTP 429.'), {
          status: 429,
          headers: { 'retry-after': '1.5' },
        });
      }
      if (calls === 2) {
        throw Object.assign(new Error('Too many requests (-1003)'), { exchangeCode: -1003 });
      }
      return [{ id: 101 }];
    },
    'BTCUSDT',
    1000,
    2000,
    100,
    {
      baseBackoffMs: 200,
      maxBackoffMs: 5000,
      maxRetries: 3,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    },
  );

  assert.deepEqual(items, [{ id: 101 }]);
  assert.equal(calls, 3);
  // Attempt 0: max(200, 1500) = 1500; Attempt 1: 200 * 2^1 = 400.
  assert.deepEqual(sleeps, [1500, 400]);
});

test('bounded-history resumable batching checkpoints bisection without dropping records', async () => {
  // 8 records across timestamps 10..17, limit=2 triggers bisection across multiple small batches.
  const dataset = Array.from({ length: 8 }, (_, idx) => ({ id: idx + 1, time: 10 + idx }));
  const request = async (params) => {
    const start = Number(params.startTime);
    const end = Number(params.endTime);
    const lim = Number(params.limit);
    return dataset.filter((d) => d.time >= start && d.time <= end).slice(0, lim);
  };

  let cursor = null;
  let batches = 0;
  const collected = [];

  for (;;) {
    batches += 1;
    const res = await fetchBoundedHistoryBatch(request, 'ETHUSDT', 10, 17, 2, {
      maxRequests: 2,
      windowMs: 100,
      cursor,
    });
    collected.push(...res.items);
    if (res.completed) {
      assert.equal(res.cursor, null);
      break;
    }
    assert.equal(res.haltedReason, 'BUDGET_EXHAUSTED');
    assert.ok(res.cursor);
    cursor = res.cursor;
    assert.ok(batches < 20);
  }

  assert.ok(batches > 2);
  assert.deepEqual(
    collected.map((x) => x.id),
    [1, 2, 3, 4, 5, 6, 7, 8],
  );

  await assert.rejects(
    fetchBoundedHistory(request, 'ETHUSDT', 10, 17, 2, { maxRequests: 2, windowMs: 100 }),
    /budget exceeded/i,
  );
});

test('collectHistoricalEvidenceReadOnly & collectSymbolEvidenceBatch handle graceful algo fallback and batching', async () => {
  const calls = [];
  const adapter = {
    async request(_method, path, params = {}) {
      calls.push(path);
      if (path === '/fapi/v1/userTrades') {
        return [{ id: '1', orderId: '10', symbol: params.symbol, side: 'BUY', price: '100', qty: '2', realizedPnl: '0', commission: '0.04', commissionAsset: 'USDT', time: 1000 }];
      }
      if (path === '/fapi/v1/income') {
        return [{ tranId: '99', symbol: params.symbol, incomeType: 'REALIZED_PNL', income: '5', asset: 'USDT', time: 2000, tradeId: '2' }];
      }
      if (path === '/fapi/v1/allOrders') {
        return [{ orderId: '10', clientOrderId: 'c10', symbol: params.symbol, side: 'BUY', status: 'FILLED' }];
      }
      if (path === '/fapi/v1/openOrders') return [];
      if (path === '/fapi/v1/openAlgoOrders') return [{ algoId: '55', clientAlgoId: 'trail-1', symbol: params.symbol, side: 'SELL' }];
      if (path === '/fapi/v1/allAlgoOrders') {
        throw new Error('Demo provider returned HTTP 404.');
      }
      throw new Error(`Unexpected path ${path}`);
    },
  };

  const full = await collectHistoricalEvidenceReadOnly({
    adapter,
    account: 'user:2:BINANCE:DEMO',
    symbol: 'SOLUSDT',
    startTime: 500,
    endTime: 3000,
  });

  assert.equal(full.available, true);
  assert.equal(full.fills.length, 1);
  assert.equal(full.income.length, 1);
  assert.equal(full.orderHistory.length, 1);
  assert.equal(full.openAlgoSupported, true);
  assert.equal(full.allAlgoSupported, false);
  assert.ok(full.warnings.some((w) => w.includes('allAlgoOrders fallback')));

  // Resumable symbol batching with maxRequests=2 per step
  let cp = createSymbolEvidenceCheckpoint({
    account: 'user:2:BINANCE:DEMO',
    symbol: 'SOLUSDT',
    startTime: 500,
    endTime: 3000,
  });
  let steps = 0;
  for (;;) {
    steps += 1;
    const step = await collectSymbolEvidenceBatch({
      adapter,
      checkpoint: cp,
      maxRequests: 2,
    });
    cp = step.checkpoint;
    if (step.completed) break;
    assert.ok(steps < 10);
  }
  assert.ok(steps >= 3);
  assert.equal(cp.stage, 'DONE');
  assert.equal(cp.fills.length, 1);
  assert.equal(cp.allAlgoSupported, false);
});

test('matcher handles partial fills/exits, trailing algo exits, funding fees, failed & protection_failed buckets, and user isolation', () => {
  const adminAccount = 'user:2:BINANCE:DEMO';
  const evidenceByAccountSymbol = new Map([
    [
      `${adminAccount}:ETHUSDT`,
      {
        account: adminAccount,
        symbol: 'ETHUSDT',
        available: true,
        fills: [
          // Partial entry fills on orderId 1001
          { id: '1', orderId: '1001', symbol: 'ETHUSDT', side: 'BUY', price: '2000', qty: '0.4', realizedPnl: '0', commission: '0.4', commissionAsset: 'USDT', time: 10_000 },
          { id: '2', orderId: '1001', symbol: 'ETHUSDT', side: 'BUY', price: '2010', qty: '0.6', realizedPnl: '0', commission: '0.6', commissionAsset: 'USDT', time: 10_500 },
          // Partial exits: manual close + trailing stop triggered child order
          { id: '3', orderId: '2001', symbol: 'ETHUSDT', side: 'SELL', price: '2100', qty: '0.5', realizedPnl: '47', commission: '0.5', commissionAsset: 'USDT', time: 20_000 },
          { id: '4', orderId: '3001', symbol: 'ETHUSDT', side: 'SELL', price: '2120', qty: '0.5', realizedPnl: '57', commission: '0.5', commissionAsset: 'USDT', time: 30_000 },
        ],
        income: [
          { tranId: 'inc1', symbol: 'ETHUSDT', incomeType: 'REALIZED_PNL', income: '47', asset: 'USDT', time: 20_000, tradeId: '3' },
          { tranId: 'inc2', symbol: 'ETHUSDT', incomeType: 'REALIZED_PNL', income: '57', asset: 'USDT', time: 30_000, tradeId: '4' },
          { tranId: 'fund1', symbol: 'ETHUSDT', incomeType: 'FUNDING_FEE', income: '-0.25', asset: 'USDT', time: 15_000 },
        ],
        orderHistory: [
          { orderId: '1001', clientOrderId: 'entry-1', symbol: 'ETHUSDT', side: 'BUY', status: 'FILLED' },
          { orderId: '2001', clientOrderId: 'ec101', symbol: 'ETHUSDT', side: 'SELL', status: 'FILLED' },
          { orderId: '3001', clientOrderId: 'trail-101', symbol: 'ETHUSDT', side: 'SELL', status: 'FILLED' },
        ],
        openOrders: [],
        openAlgoOrders: [],
        allAlgoOrders: [
          { algoId: '9001', clientAlgoId: 'trail-101', actualOrderId: '3001', symbol: 'ETHUSDT', side: 'SELL', orderType: 'TRAILING_STOP_MARKET', algoStatus: 'TRIGGERED' },
        ],
        openAlgoSupported: true,
        allAlgoSupported: true,
      },
    ],
    [
      `${adminAccount}:BTCUSDT`,
      {
        account: adminAccount,
        symbol: 'BTCUSDT',
        available: true,
        fills: [
          // Open position entry fill for PROTECTION_FAILED record
          { id: '10', orderId: '5001', symbol: 'BTCUSDT', side: 'BUY', price: '50000', qty: '0.1', realizedPnl: '0', commission: '2', commissionAsset: 'USDT', time: 50_000 },
        ],
        income: [],
        orderHistory: [{ orderId: '5001', clientOrderId: 'entry-pf', symbol: 'BTCUSDT', side: 'BUY', status: 'FILLED' }],
        openOrders: [],
        openAlgoOrders: [],
        allAlgoOrders: [],
        openAlgoSupported: true,
        allAlgoSupported: false,
      },
    ],
  ]);

  const openPositionsByAccount = new Map([
    [
      adminAccount,
      [{ symbol: 'BTCUSDT', positionAmt: 0.1, entryPrice: 50000, markPrice: 50500, unRealizedProfit: 50, positionSide: 'BOTH' }],
    ],
  ]);

  const matched = matchExecutionsWithExchangeEvidence({
    executions: [
      // 1. CLOSED/PENDING belonging to user 2 with partial fills + trailing exit
      {
        id: '101',
        userId: 2,
        symbol: 'ETHUSDT',
        side: 'LONG',
        executionStatus: 'CLOSED',
        reconciliationStatus: 'PENDING',
        binanceOrderId: '1001',
        clientOrderId: 'entry-1',
        trailingOrderId: '9001',
        trailingClientAlgoId: 'trail-101',
        createdAt: '2026-12-01T00:00:00Z',
        closedAt: '2026-12-01T01:00:00Z',
      },
      // 2. FAILED/PENDING with NO fills on exchange -> verified no-fill, confirmedOpenOnExchange = false
      {
        id: '102',
        userId: 2,
        symbol: 'ETHUSDT',
        side: 'LONG',
        executionStatus: 'FAILED',
        reconciliationStatus: 'PENDING',
        clientOrderId: 'failed-no-fill',
      },
      // 3. PROTECTION_FAILED/PENDING with open position on BTCUSDT -> unmatched open position
      {
        id: '103',
        userId: 2,
        symbol: 'BTCUSDT',
        side: 'LONG',
        executionStatus: 'PROTECTION_FAILED',
        reconciliationStatus: 'PENDING',
        binanceOrderId: '5001',
        clientOrderId: 'entry-pf',
      },
      // 4. Customer user 5 CLOSED/PENDING on ETHUSDT -> MUST NOT borrow user 2's ETHUSDT evidence!
      {
        id: '104',
        userId: 5,
        symbol: 'ETHUSDT',
        side: 'LONG',
        executionStatus: 'CLOSED',
        reconciliationStatus: 'PENDING',
        binanceOrderId: '1001',
        clientOrderId: 'entry-1',
      },
      // 5. Customer user 5 FAILED/PENDING -> never confirmed open without exchange evidence
      {
        id: '105',
        userId: 5,
        symbol: 'BTCUSDT',
        side: 'LONG',
        executionStatus: 'FAILED',
        reconciliationStatus: 'PENDING',
        clientOrderId: 'cust-failed',
      },
    ],
    evidenceByAccountSymbol,
    openPositionsByAccount,
  });

  const preview = buildReconciliationPreview({
    records: matched,
    openPositions: [
      {
        recordId: '259',
        account: adminAccount,
        symbol: 'BTCUSDT',
        executionStatus: 'PROTECTED',
        quantity: 0.1,
        entryPrice: 50000,
        confirmedOpenOnExchange: true,
      },
    ],
  });

  const byId = new Map(preview.records.map((r) => [r.recordId, r]));

  // 101: verified with weighted entry (0.4*2000 + 0.6*2010 = 2006), weighted exit (2110), net = 104 - 2.0 - 0.25 = 101.75
  const r101 = byId.get('101');
  assert.equal(r101.classification, 'verified');
  assert.equal(r101.evidence.auditBucket, 'CLOSED_PENDING');
  assert.equal(r101.evidence.partialFillCount, 2);
  assert.equal(r101.evidence.partialExitCount, 2);
  assert.ok(Math.abs(r101.evidence.entryPrice - 2006) < 1e-6);
  assert.ok(Math.abs(r101.evidence.exitPrice - 2110) < 1e-6);
  assert.ok(Math.abs(r101.evidence.netRealizedPnl - 101.75) < 1e-6);

  // 102: FAILED confirmed no fills & not open
  const r102 = byId.get('102');
  assert.equal(r102.classification, 'verified');
  assert.equal(r102.evidence.auditBucket, 'FAILED_PENDING');
  assert.equal(r102.evidence.confirmedOpenOnExchange, false);

  // 103: PROTECTION_FAILED open on exchange
  const r103 = byId.get('103');
  assert.equal(r103.classification, 'unmatched');
  assert.equal(r103.evidence.auditBucket, 'PROTECTION_FAILED_PENDING');
  assert.equal(r103.evidence.confirmedOpenOnExchange, true);

  // 104 & 105: isolated user 5 unavailable + failed not confirmed open
  assert.equal(byId.get('104').classification, 'unavailable');
  assert.equal(byId.get('105').classification, 'unavailable');
  assert.equal(byId.get('105').evidence.confirmedOpenOnExchange, false);

  // Open position 259 excluded from closed-pending counts
  assert.equal(preview.openPositionsExcluded, true);
  assert.equal(preview.openPositionsCount, 1);
  assert.equal(preview.buckets.CLOSED_PENDING.totalInDb, 2);
  assert.equal(preview.buckets.FAILED_PENDING.totalInDb, 2);
  assert.equal(preview.buckets.PROTECTION_FAILED_PENDING.totalInDb, 1);
});

test('reconciliation-preview route refreshes dynamic counts, audits 3 buckets separately, and isolates accounts', async () => {
  const filename = path.resolve('app/api/admin/trade-performance/reconciliation-preview/route.ts');
  const mod = new Module(filename);
  mod.filename = filename;
  mod.paths = Module._nodeModulePaths(path.dirname(filename));
  const require = mod.require.bind(mod);

  class AuthError extends Error {
    constructor(status = 403, message = 'Admin only') {
      super(message);
      this.status = status;
    }
  }

  const mocks = {
    '../../../../../lib/auth': { AuthError, requireAdmin: async () => ({ id: 2, role: 'admin', is_active: 1 }) },
    '../../../../../lib/db': {
      query: async (sql) => {
        if (sql.includes('COUNT(*) FILTER')) {
          return {
            rows: [
              {
                closed_pending: '798',
                failed_pending: '176',
                protection_failed_pending: '1',
                open_positions: '1',
                reconciled: '0',
              },
            ],
          };
        }
        if (sql.includes("execution_status = ANY($2::TEXT[])")) {
          return {
            rows: [
              {
                id: '900',
                user_id: 2,
                symbol: 'BULLAUSDT',
                side: 'LONG',
                execution_status: 'CLOSED',
                reconciliation_status: 'PENDING',
                binance_order_id: '555',
                client_order_id: 'c555',
                quantity: '100',
                entry_price: '0.05',
              },
              {
                id: '901',
                user_id: 2,
                symbol: 'BULLAUSDT',
                side: 'LONG',
                execution_status: 'FAILED',
                reconciliation_status: 'PENDING',
                client_order_id: 'f901',
              },
              {
                id: '902',
                user_id: 2,
                symbol: 'SOLUSDT',
                side: 'SHORT',
                execution_status: 'PROTECTION_FAILED',
                reconciliation_status: 'PENDING',
                binance_order_id: '777',
                client_order_id: 'pf902',
              },
            ],
          };
        }
        if (sql.includes("execution_status IN ('ENTRY_FILLED', 'PROTECTED')")) {
          return {
            rows: [
              {
                id: '259',
                user_id: 2,
                symbol: 'BTCUSDT',
                execution_status: 'PROTECTED',
                quantity: '0.1',
                actual_fill_price: '60000',
                entry_price: '60000',
              },
            ],
          };
        }
        return { rows: [] };
      },
    },
  };
  mod.require = (key) => (key in mocks ? mocks[key] : require(key));
  mod._compile(
    ts.transpileModule(readFileSync(filename, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText,
    filename,
  );
  const { GET } = mod.exports;

  const res = await GET({ nextUrl: new URL('https://staging.example/api/admin/trade-performance/reconciliation-preview?environment=DEMO') });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.readOnly, true);
  assert.equal(body.writesPerformed, 0);
  assert.equal(body.openPositionsExcluded, true);
  assert.equal(body.dbCounts.closedPending, 798);
  assert.equal(body.dbCounts.failedPending, 176);
  assert.equal(body.dbCounts.protectionFailedPending, 1);
  assert.equal(body.dbCounts.openPositions, 1);
  assert.equal(body.openPositionsCount, 1);
  assert.equal(body.buckets.CLOSED_PENDING.totalInDb, 798);
  assert.equal(body.buckets.FAILED_PENDING.totalInDb, 176);
  assert.equal(body.buckets.PROTECTION_FAILED_PENDING.totalInDb, 1);
  // Without signed-read evidence, all 3 pending records are unavailable, and FAILED is never confirmedOpenOnExchange.
  assert.equal(body.counts.unavailable, 3);
  const failedRec = body.records.find((r) => r.recordId === '901');
  assert.equal(failedRec.evidence.confirmedOpenOnExchange, false);
});
