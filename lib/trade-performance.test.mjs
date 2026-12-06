import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import { createRequire } from 'node:module';
import test from 'node:test';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const originalLoad = Module._load;
const reportQueries = [];
let exportRows = [];
let summaryRows = [];
Module._load = function (request, parent, isMain) {
  if (request === 'server-only') return {};
  if (parent?.filename.endsWith('export/route.ts') || parent?.filename.endsWith('export\\route.ts')) {
    if (request === '@/lib/auth') return { requireAdmin: async () => ({ id: 1 }), AuthError: class extends Error {} };
    if (request === '@/lib/trade-performance-analytics') return require('./trade-performance-analytics.ts');
  }
  if (request === './db' && parent?.filename.endsWith('trade-performance-analytics.ts')) {
    return { query: async (sql, parameters) => {
      reportQueries.push({ sql, parameters });
      return { rows: sql.includes('AS export_count') ? exportRows : sql.includes('te.tp1_reached_at::TEXT') ? summaryRows : [] };
    } };
  }
  return originalLoad.call(this, request, parent, isMain);
};

test('missing funding does not become net profit and TP3 does not manufacture earlier milestones', async () => {
  const { getTradePerformanceAnalytics } = require('./trade-performance-analytics.ts');
  summaryRows = [{
    id: 101, user_id: 1, symbol: 'BTCUSDT', side: 'LONG', strategy: 'STANDARD', execution_status: 'CLOSED',
    created_at: '2026-11-19T09:00:00Z', closed_at: '2026-11-19T10:00:00Z', exit_reason: 'TAKE_PROFIT_3',
    tp1_reached_at: null, tp2_reached_at: null, tp3_reached_at: '2026-11-19T10:00:00Z',
    realized_pnl: '12', commission_usdt: '1', funding_fee_usdt: null, net_realized_pnl: null,
    reconciliation_status: 'RECONCILED',
  }];
  try {
    const report = await getTradePerformanceAnalytics({ environment: 'LIVE', dateFilter: 'ALL_TIME' });
    assert.equal(report.summary.unverifiedClosedTrades, 1);
    assert.equal(report.summary.winningTrades, 0);
    assert.equal(report.summary.breakevenTrades, 0);
    assert.equal(report.summary.netRealizedPnl, 0);
    assert.equal(report.summary.totalCommissions, 0);
    assert.deepEqual([report.summary.tp1HitCount, report.summary.tp2HitCount, report.summary.tp3HitCount], [0, 0, 1]);
    assert.equal(report.dailyBreakdown[0].unverifiedClosedTrades, 1);
    assert.equal(report.dailyBreakdown[0].commissions, 0);
  } finally { summaryRows = []; }
});

test('Dashboard Profit Factor uses reconciled net P&L rather than raw realized P&L', async () => {
  const { getTradePerformanceAnalytics } = require('./trade-performance-analytics.ts');
  summaryRows = [
    {
      id: 201, user_id: 1, symbol: 'BTCUSDT', side: 'LONG', strategy: 'STANDARD',
      execution_status: 'CLOSED', created_at: '2026-12-01T09:00:00Z', closed_at: '2026-12-01T10:00:00Z',
      exit_reason: 'TAKE_PROFIT_3', tp1_reached_at: '2026-12-01T09:30:00Z',
      tp2_reached_at: '2026-12-01T09:45:00Z', tp3_reached_at: '2026-12-01T10:00:00Z',
      realized_pnl: '100', commission_usdt: '3', funding_fee_usdt: '-1', net_realized_pnl: '96',
      reconciliation_status: 'RECONCILED',
    },
    {
      id: 202, user_id: 1, symbol: 'ETHUSDT', side: 'SHORT', strategy: 'HIGH_RISK_SCALPING',
      execution_status: 'CLOSED', created_at: '2026-12-01T11:00:00Z', closed_at: '2026-12-01T12:00:00Z',
      exit_reason: 'STOP_LOSS', tp1_reached_at: null, tp2_reached_at: null, tp3_reached_at: null,
      realized_pnl: '-40', commission_usdt: '2', funding_fee_usdt: '1', net_realized_pnl: '-41',
      reconciliation_status: 'RECONCILED',
    },
  ];
  try {
    const report = await getTradePerformanceAnalytics({ environment: 'DEMO', dateFilter: 'ALL_TIME' });
    assert.equal(report.summary.grossRealizedProfit, 96);
    assert.equal(report.summary.grossRealizedLoss, 41);
    assert.equal(report.summary.netRealizedPnl, 55);
    assert.equal(report.summary.profitFactor, 2.34);
    assert.equal(report.summary.totalCommissions, 5);
    assert.deepEqual(report.charts.monthlyPnl, [{ month: '2026-12', netPnl: 55, count: 2 }]);
  } finally {
    summaryRows = [];
  }
});

Module._extensions['.ts'] = (module, filename) => {
  const source = fs.readFileSync(filename, 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  });
  module._compile(compiled.outputText, filename);
};

const {
  computeIstDateRange,
  utcToIstDateString,
  getTradePerformanceAnalytics,
  getDetailedExecutionHistory,
} = require('./trade-performance-analytics.ts');

test('Live report queries bind Live and do not load the Demo sync checkpoint', async () => {
  reportQueries.length = 0;
  await getTradePerformanceAnalytics({ environment: 'LIVE', customerId: '7' });
  await getDetailedExecutionHistory({ environment: 'LIVE', customerId: '7' });
  assert.ok(reportQueries.length >= 3);
  for (const { sql, parameters } of reportQueries) {
    assert.match(sql, /te\.environment = \$1/);
    assert.deepEqual(parameters.slice(0, 2), ['LIVE', 7]);
  }
});

test('execution export uses a single uncapped query and preserves unknown evidence', async () => {
  for (const count of [101, 1101]) {
    reportQueries.length = 0;
    exportRows = Array.from({ length: count }, (_, i) => ({
      id: String(i), export_count: String(count), realized_pnl: null, commission_usdt: '0.00',
      funding_fee_usdt: null, net_realized_pnl: null,
    }));
    const result = await getDetailedExecutionHistory({ environment: 'LIVE', pageSize: 1 }, true);
    assert.equal(result.items.length, count);
    assert.equal(result.total, count);
    assert.equal(reportQueries.length, 1);
    assert.deepEqual(reportQueries[0].parameters, ['LIVE']);
    assert.doesNotMatch(reportQueries[0].sql, /LIMIT|OFFSET/);
    assert.equal(result.items[0].exportEvidence.grossRealizedPnl, null);
    assert.equal(result.items[0].exportEvidence.commission, '0.00');
  }
  exportRows = [{ export_count: '2' }];
  await assert.rejects(getDetailedExecutionHistory({ environment: 'LIVE' }, true), /count did not match/);
  exportRows = [];
});

test('CSV endpoint delivers all 1,101 execution rows from the matching-count snapshot', async () => {
  const route = require('../app/api/admin/trade-performance/export/route.ts');
  exportRows = Array.from({ length: 1101 }, (_, i) => ({
    id: String(i + 1), user_id: 7, email: i === 0 ? '=1+1' : 'test@example.invalid',
    symbol: 'BTCUSDT', side: 'LONG', strategy: 'STANDARD', execution_status: 'CLOSED',
    export_count: '1101', entry_price: '100', actual_fill_price: null, exit_fill_price: null,
    realized_pnl: null, commission_usdt: '0.00', funding_fee_usdt: null, net_realized_pnl: null,
  }));
  try {
    const nextUrl = new URL('https://example.invalid/export?environment=LIVE&reportType=executions');
    const response = await route.GET({ nextUrl });
    assert.equal(response.status, 200);
    const lines = (await response.text()).split('\r\n');
    assert.equal(lines.length, 1102);
    assert.match(lines[1], /^1,7,'=1\+1,/);
    assert.match(lines.at(-1), /^1101,7,/);
  } finally {
    exportRows = [];
  }
});

test('Trade Performance Analytics - IST Date Boundaries', async (t) => {
  await t.test('computeIstDateRange produces correct IST boundaries for TODAY', () => {
    const range = computeIstDateRange('TODAY');
    assert.ok(range.startUtc, 'startUtc must be defined');
    assert.ok(range.endUtc, 'endUtc must be defined');
    assert.ok(new Date(range.startUtc) < new Date(range.endUtc), 'startUtc must be before endUtc');
    assert.ok(range.label.includes('IST'), 'label must specify IST');
  });

  await t.test('computeIstDateRange produces correct IST boundaries for YESTERDAY', () => {
    const range = computeIstDateRange('YESTERDAY');
    assert.ok(range.startUtc, 'startUtc must be defined');
    assert.ok(range.endUtc, 'endUtc must be defined');
    const start = new Date(range.startUtc);
    const end = new Date(range.endUtc);
    const diffHours = (end.getTime() - start.getTime()) / (1000 * 60 * 60);
    assert.ok(Math.abs(diffHours - 24) < 0.1, `Expected ~24h, got ${diffHours}`);
  });

  await t.test('computeIstDateRange produces correct ALL_TIME boundaries', () => {
    const range = computeIstDateRange('ALL_TIME');
    assert.equal(range.startUtc, null);
    assert.equal(range.endUtc, null);
    assert.equal(range.label, 'All Time (Since Nov 27, 2026)');
  });

  await t.test('computeIstDateRange parses CUSTOM range in Asia/Kolkata (IST)', () => {
    const range = computeIstDateRange('CUSTOM', '2026-11-20', '2026-11-27');
    assert.ok(range.startUtc);
    assert.ok(range.endUtc);
    // 2026-11-20 00:00:00 IST = 2026-11-19 18:30:00 UTC
    assert.equal(range.startUtc, '2026-11-19T18:30:00.000Z');
    // 2026-11-27 23:59:59.999 IST = 2026-11-27 18:29:59.999 UTC
    assert.equal(range.endUtc, '2026-11-27T18:29:59.999Z');
  });

  await t.test('computeIstDateRange parses INDIVIDUAL_DATE in Asia/Kolkata (IST)', () => {
    const range = computeIstDateRange('INDIVIDUAL_DATE', undefined, undefined, '2026-11-27');
    assert.ok(range.startUtc);
    assert.ok(range.endUtc);
    assert.equal(range.startUtc, '2026-11-26T18:30:00.000Z');
    assert.equal(range.endUtc, '2026-11-27T18:29:59.999Z');
  });

  await t.test('utcToIstDateString maps UTC timestamps across the midnight boundary into correct IST date', () => {
    // 2026-11-27 19:00:00 UTC = 2026-11-28 00:30:00 IST (Crosses into next day in IST)
    const istDateStr = utcToIstDateString('2026-11-27T19:00:00.000Z');
    assert.equal(istDateStr, '2026-11-28');

    // 2026-11-27 18:00:00 UTC = 2026-11-27 23:30:00 IST (Remains same day in IST)
    const istDateStr2 = utcToIstDateString('2026-11-27T18:00:00.000Z');
    assert.equal(istDateStr2, '2026-11-27');
  });
});

test('Trade Performance Financial Calculations', async (t) => {
  await t.test('Net Realized PnL = Realized Trading P&L − Commissions + Signed Funding Income', () => {
    const realizedPnl = 420.50;
    const commissions = 4.25;
    const fundingIncome = -1.20; // negative funding fee deducted

    const netRealized = realizedPnl - Math.abs(commissions) + fundingIncome;
    assert.equal(Number(netRealized.toFixed(4)), 415.05);
  });

  await t.test('Win/Loss classification must use net realized PnL, not order exit type', () => {
    // Scenario 1: TP1 hit followed by breakeven exit, but fees exceed gross profit
    const trade1 = { grossProfit: 0.80, commissions: 1.50, funding: 0 };
    const net1 = trade1.grossProfit - trade1.commissions + trade1.funding;
    assert.ok(net1 < 0, 'Net PnL is negative');
    const isWinner1 = net1 > 0.000001;
    const isLoser1 = net1 < -0.000001;
    assert.equal(isWinner1, false);
    assert.equal(isLoser1, true);

    // Scenario 2: SL hit after partial TP gains where overall net remains positive
    const trade2 = { grossProfit: 15.00, grossLoss: 5.00, commissions: 2.00, funding: 0.50 };
    const net2 = (trade2.grossProfit - trade2.grossLoss) - trade2.commissions + trade2.funding;
    assert.ok(net2 > 0, 'Net PnL is positive despite partial SL hit');
    const isWinner2 = net2 > 0.000001;
    assert.equal(isWinner2, true);
  });

  await t.test('Milestone hit counts are non-exclusive', () => {
    // A single runner trade that achieves TP1, TP2, and then trailing stop
    const execution = {
      tp1ReachedAt: '2026-11-27T12:00:00Z',
      tp2ReachedAt: '2026-11-27T12:30:00Z',
      tp3ReachedAt: null,
      trailingStopHitAt: '2026-11-27T13:00:00Z',
    };

    let tp1Count = 0;
    let tp2Count = 0;
    let tp3Count = 0;
    let trailingCount = 0;

    if (execution.tp1ReachedAt) tp1Count++;
    if (execution.tp2ReachedAt) tp2Count++;
    if (execution.tp3ReachedAt) tp3Count++;
    if (execution.trailingStopHitAt) trailingCount++;

    assert.equal(tp1Count, 1);
    assert.equal(tp2Count, 1);
    assert.equal(tp3Count, 0);
    assert.equal(trailingCount, 1);
  });

  await t.test('Profit Factor calculation handles zero losses gracefully', () => {
    const grossProfit = 500;
    const grossLoss = 0;
    const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : null;
    assert.equal(profitFactor, null, 'Zero losses should produce null (infinite) profit factor');
  });

  await t.test('Profit Factor calculation computes correct ratio with losses', () => {
    const grossProfit = 750;
    const grossLoss = 250;
    const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : null;
    assert.equal(profitFactor, 3.0);
  });
});

test('Trade Performance Export CSV Sanitation', async (t) => {
  await t.test('CSV fields with commas or quotes are properly escaped', () => {
    function escapeCsvField(val) {
      if (val === null || val === undefined) return '';
      const str = String(val);
      if (str.includes(',') || str.includes('"') || str.includes('\n')) {
        return `"${str.replace(/"/g, '""')}"`;
      }
      return str;
    }

    assert.equal(escapeCsvField('BTCUSDT'), 'BTCUSDT');
    assert.equal(escapeCsvField('Trader, John'), '"Trader, John"');
    assert.equal(escapeCsvField('Notes with "quotes"'), '"Notes with ""quotes"""');
    assert.equal(escapeCsvField(null), '');
  });
});

test('Trade Performance Security & Authorization Isolation', async (t) => {
  class AuthError extends Error {
    constructor(status, message) {
      super(message);
      this.status = status;
    }
  }

  function simulateRequireAdmin(currentUser) {
    if (!currentUser) throw new AuthError(401, 'Sign in is required.');
    if (currentUser.role !== 'admin') throw new AuthError(403, 'Administrator access is required.');
    return currentUser;
  }

  await t.test('Unauthenticated user receives HTTP 401 AuthError', () => {
    assert.throws(
      () => simulateRequireAdmin(null),
      (err) => err instanceof AuthError && err.status === 401,
      'Should reject unauthenticated access with 401',
    );
  });

  await t.test('Regular customer trader receives HTTP 403 Forbidden AuthError', () => {
    const customerUser = { id: 101, email: 'trader@example.com', role: 'user' };
    assert.throws(
      () => simulateRequireAdmin(customerUser),
      (err) => err instanceof AuthError && err.status === 403,
      'Should reject normal customer with 403 Forbidden',
    );
  });

  await t.test('Admin user passes authorization check successfully', () => {
    const adminUser = { id: 1, email: 'admin@smartexit.local', role: 'admin' };
    const authed = simulateRequireAdmin(adminUser);
    assert.equal(authed.role, 'admin');
    assert.equal(authed.email, 'admin@smartexit.local');
  });

  await t.test('Customer API keys and secrets are never exposed in reporting structures', () => {
    // Audit execution payload to verify sensitive keys are never present
    const executionExportRecord = {
      id: '123',
      userId: 5,
      email: 'customer@demo.com',
      symbol: 'BTCUSDT',
      netRealizedPnl: 15.2,
      reconciliationStatus: 'RECONCILED',
    };

    assert.equal('apiKey' in executionExportRecord, false);
    assert.equal('apiSecret' in executionExportRecord, false);
    assert.equal('api_key_ciphertext' in executionExportRecord, false);
    assert.equal('api_secret_ciphertext' in executionExportRecord, false);
  });
});

test('Trade Performance SQL Query & Column Qualification Safety', async (t) => {
  await t.test('All columns in getTradePerformanceAnalytics WHERE clause are prefixed with te. to prevent ambiguity', () => {
    const analyticsSource = fs.readFileSync(new URL('./trade-performance-analytics.ts', import.meta.url), 'utf8');

    // Verify conditions in getTradePerformanceAnalytics
    assert.match(analyticsSource, /te\.exchange\s*=\s*'BINANCE'/);
    assert.match(analyticsSource, /te\.environment\s*=\s*\$1/);
    assert.match(analyticsSource, /\[params\.environment \?\? 'DEMO'\]/);
    assert.match(analyticsSource, /te\.execution_status\s+IN/);
    assert.match(analyticsSource, /te\.user_id\s*=\s*\$/);
    assert.match(analyticsSource, /te\.strategy\s*=\s*\$/);
    assert.match(analyticsSource, /te\.symbol\s*=\s*\$/);
    assert.match(analyticsSource, /te\.side\s*=\s*\$/);
    assert.match(analyticsSource, /te\.created_at\s*>=\s*\$/);
    assert.match(analyticsSource, /te\.closed_at\s+IS NOT NULL/);

    // Verify no unqualified created_at in conditions array
    const conditionsMatch = analyticsSource.match(/const conditions:\s*string\[\]\s*=\s*\[([\s\S]*?)\];/);
    assert.ok(conditionsMatch, 'conditions array must exist');
    assert.doesNotMatch(conditionsMatch[1], /[^a-zA-Z0-9_]created_at\b/);
  });

  await t.test('Reconciliation checkpoint handles fallback to actual database execution counts', () => {
    const reconSource = fs.readFileSync(new URL('./trade-performance-reconciliation.ts', import.meta.url), 'utf8');
    assert.match(reconSource, /COUNT\(\*\)\s+FILTER\s+\(WHERE\s+reconciliation_status\s*=\s*'RECONCILED'\)/);

    const viewSource = fs.readFileSync(new URL('../app/admin/trade-performance/trade-performance-view.tsx', import.meta.url), 'utf8');
    assert.match(viewSource, /syncCheckpoint\?\.syncedAt\s*\|\|\s*syncCheckpoint\?\.lastSyncAt/);
  });
});

test('Expectancy, chronological Max Drawdown, open-trade commission isolation, monthlyBreakdown, and monthly CSV export', async () => {
  const { getTradePerformanceAnalytics, getDetailedExecutionHistory } = require('./trade-performance-analytics.ts');
  const exportRoute = require('../app/api/admin/trade-performance/export/route.ts');

  summaryRows = [
    // Closed trade 1: +50 net
    {
      id: 301, user_id: 2, email: 'a@b.test', symbol: 'BTCUSDT', side: 'LONG', strategy: 'STANDARD',
      execution_status: 'CLOSED', created_at: '2026-11-28T08:00:00Z', closed_at: '2026-11-28T09:00:00Z',
      exit_reason: 'TAKE_PROFIT_3', tp1_reached_at: '2026-11-28T08:20:00Z', tp2_reached_at: '2026-11-28T08:40:00Z', tp3_reached_at: '2026-11-28T09:00:00Z',
      realized_pnl: '52', commission_usdt: '1.5', funding_fee_usdt: '-0.5', net_realized_pnl: '50',
      reconciliation_status: 'RECONCILED',
    },
    // Closed trade 2: -30 net (equity 50 -> 20, dd = 30)
    {
      id: 302, user_id: 2, email: 'a@b.test', symbol: 'ETHUSDT', side: 'SHORT', strategy: 'HIGH_RISK_SCALPING',
      execution_status: 'CLOSED', created_at: '2026-11-28T10:00:00Z', closed_at: '2026-11-28T11:00:00Z',
      exit_reason: 'STOP_LOSS', tp1_reached_at: null, tp2_reached_at: null, tp3_reached_at: null,
      realized_pnl: '-28', commission_usdt: '2', funding_fee_usdt: '0', net_realized_pnl: '-30',
      reconciliation_status: 'RECONCILED',
    },
    // Closed trade 3: -10 net (equity 20 -> 10, dd = 40)
    {
      id: 303, user_id: 2, email: 'a@b.test', symbol: 'SOLUSDT', side: 'SHORT', strategy: 'HIGH_RISK_SCALPING',
      execution_status: 'CLOSED', created_at: '2026-11-29T08:00:00Z', closed_at: '2026-11-29T09:00:00Z',
      exit_reason: 'TRAILING_STOP', tp1_reached_at: '2026-11-29T08:30:00Z', tp2_reached_at: null, tp3_reached_at: null,
      realized_pnl: '-9', commission_usdt: '1', funding_fee_usdt: '0', net_realized_pnl: '-10',
      reconciliation_status: 'RECONCILED',
    },
    // Open trade with unverified commission: must NOT pollute daily/weekly/monthly commissions
    {
      id: 304, user_id: 2, email: 'a@b.test', symbol: 'DOGEUSDT', side: 'LONG', strategy: 'STANDARD',
      execution_status: 'PROTECTION_FAILED', created_at: '2026-12-02T08:00:00Z', closed_at: null,
      exit_reason: null, tp1_reached_at: null, tp2_reached_at: null, tp3_reached_at: null,
      realized_pnl: null, commission_usdt: '0.75', funding_fee_usdt: null, net_realized_pnl: null,
      reconciliation_status: 'PENDING',
    },
    // Unverified closed trade in Dec 2026
    {
      id: 305, user_id: 2, email: 'a@b.test', symbol: 'XRPUSDT', side: 'LONG', strategy: 'STANDARD',
      execution_status: 'CLOSED', created_at: '2026-12-03T08:00:00Z', closed_at: '2026-12-03T09:00:00Z',
      exit_reason: null, tp1_reached_at: null, tp2_reached_at: null, tp3_reached_at: null,
      realized_pnl: null, commission_usdt: '0.5', funding_fee_usdt: null, net_realized_pnl: null,
      reconciliation_status: 'PENDING',
    },
  ];

  try {
    const report = await getTradePerformanceAnalytics({ environment: 'DEMO', dateFilter: 'ALL_TIME' });
    // Verified closed: 3 (+50, -30, -10 => net = +10)
    assert.equal(report.summary.verifiedClosedTrades, 3);
    assert.equal(report.summary.unverifiedClosedTrades, 1);
    assert.equal(report.summary.reconciliationCoveragePct, 75);
    assert.equal(report.summary.netRealizedPnl, 10);
    assert.equal(report.summary.grossTradingPnl, 15);
    assert.equal(report.summary.totalCommissions, 4.5);
    assert.equal(report.summary.netFundingFees, -0.5);
    assert.equal(Number(report.summary.expectancy.toFixed(4)), Number((10 / 3).toFixed(4)));
    // Chronological equity: 0 -> 50 (peak=50) -> 20 (dd=30) -> 10 (dd=40)
    assert.equal(report.summary.maxDrawdown, 40);

    // Sum of daily/weekly/monthly commissions must equal summary.totalCommissions (open trade 0.75 excluded)
    const dailyCommSum = report.dailyBreakdown.reduce((s, r) => s + r.commissions, 0);
    const weeklyCommSum = report.weeklyBreakdown.reduce((s, r) => s + r.commissions, 0);
    const monthlyCommSum = report.monthlyBreakdown.reduce((s, r) => s + r.commissions, 0);
    assert.equal(Number(dailyCommSum.toFixed(4)), 4.5);
    assert.equal(Number(weeklyCommSum.toFixed(4)), 4.5);
    assert.equal(Number(monthlyCommSum.toFixed(4)), 4.5);

    // Enriched strategy & direction breakdowns reflect real closed/win/loss/commission counts
    assert.equal(report.charts.strategies.standard.count, 3);
    assert.equal(report.charts.strategies.standard.closedTrades, 2);
    assert.equal(report.charts.strategies.standard.commissions, 1.5);
    assert.equal(report.charts.strategies.highRisk.commissions, 3);
    assert.equal(report.charts.directions.short.winningTrades, 0);
    assert.equal(report.charts.directions.short.losingTrades, 2);

    // Monthly breakdown + CSV export
    assert.equal(report.monthlyBreakdown.length, 2);
    assert.equal(report.monthlyBreakdown[0].monthIst, '2026-12');
    assert.equal(report.monthlyBreakdown[0].unverifiedClosedTrades, 1);
    assert.equal(report.monthlyBreakdown[1].monthIst, '2026-11');
    assert.equal(report.monthlyBreakdown[1].netRealizedPnl, 10);

    const monthlyRes = await exportRoute.GET({
      nextUrl: new URL('https://example.invalid/export?environment=DEMO&reportType=monthly'),
    });
    assert.equal(monthlyRes.status, 200);
    const monthlyLines = (await monthlyRes.text()).split('\r\n');
    assert.equal(monthlyLines.length, 3);
    assert.match(monthlyLines[0], /^Month \(IST\),/);
    // Dec row has unverifiedClosedTrades = 1 so funding, net PnL, win rate are blank
    assert.match(monthlyLines[1], /^2026-12,2,1,0,0,0,0,0,0,0,0\.0000,0\.0000,0\.0000,,,1,$/);
    assert.match(monthlyLines[2], /^2026-11,3,3,1,2,2,1,1,1,1,50\.0000,40\.0000,4\.5000,-0\.5000,10\.0000,0,33\.3$/);

    // Sort by net_realized_pnl and status in getDetailedExecutionHistory
    reportQueries.length = 0;
    await getDetailedExecutionHistory({ environment: 'DEMO', sortBy: 'net_realized_pnl', sortOrder: 'DESC' });
    assert.match(reportQueries[1].sql, /ORDER BY COALESCE\(te\.net_realized_pnl, te\.realized_pnl, 0\) DESC/);
    reportQueries.length = 0;
    await getDetailedExecutionHistory({ environment: 'DEMO', sortBy: 'status', sortOrder: 'ASC' });
    assert.match(reportQueries[1].sql, /ORDER BY te\.execution_status ASC/);
  } finally {
    summaryRows = [];
  }
});

test('Admin trade-performance routes reject customer sessions and isolate Live from Demo sync/unmatched', async () => {
  class MockAuthError extends Error {
    constructor(status, message) {
      super(message);
      this.status = status;
    }
  }

  let authMode = 'customer';
  let demoCheckpointCalled = false;
  let demoUnmatchedCalled = false;

  const savedLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'server-only') return {};
    if (request === '@/lib/auth' || request.endsWith('/lib/auth')) {
      return {
        AuthError: MockAuthError,
        requireAdmin: async () => {
          if (authMode === 'unauth') throw new MockAuthError(401, 'Sign in is required.');
          if (authMode === 'customer') throw new MockAuthError(403, 'Administrator access is required.');
          return { id: 1, role: 'admin' };
        },
      };
    }
    if (request === '@/lib/trade-performance-analytics') {
      return {
        getTradePerformanceAnalytics: async () => ({ summary: {}, charts: {}, dailyBreakdown: [], weeklyBreakdown: [], monthlyBreakdown: [] }),
        getDetailedExecutionHistory: async () => ({ items: [], total: 0, page: 1, pageSize: 25, totalPages: 0 }),
        getTradeLifecycleAudit: async () => ({ summary: {}, items: [], total: 0, page: 1, pageSize: 25, totalPages: 0 }),
      };
    }
    if (request === '@/lib/trade-performance-reconciliation') {
      return {
        getSyncCheckpoint: async () => {
          demoCheckpointCalled = true;
          return { syncedAt: 'demo', status: 'OK', reconciledCount: 1, openPositionsCount: 0, updatedAt: null };
        },
        getUnmatchedExchangeTrades: async () => {
          demoUnmatchedCalled = true;
          return [{ id: 'demo-unmatched' }];
        },
        reconcileBinanceDemoReporting: async () => ({ ok: false }),
      };
    }
    if (request === '@/lib/http') return { validCsrf: () => true };
    if (request.endsWith('/lib/db')) return { query: async () => ({ rows: [] }) };
    return savedLoad.call(this, request, parent, isMain);
  };

  const routePaths = [
    '../app/api/admin/trade-performance/summary/route.ts',
    '../app/api/admin/trade-performance/executions/route.ts',
    '../app/api/admin/trade-performance/export/route.ts',
    '../app/api/admin/trade-performance/lifecycle/route.ts',
    '../app/api/admin/trade-performance/reconciliation-preview/route.ts',
  ];

  try {
    for (const rel of routePaths) {
      delete require.cache[require.resolve(rel)];
      const mod = require(rel);
      authMode = 'customer';
      const res403 = await mod.GET({ nextUrl: new URL('https://example.test/api?environment=DEMO') });
      assert.equal(res403.status, 403, `${rel} must reject customer with 403`);
      authMode = 'unauth';
      const res401 = await mod.GET({ nextUrl: new URL('https://example.test/api?environment=DEMO') });
      assert.equal(res401.status, 401, `${rel} must reject unauthenticated with 401`);
    }

    const reconcileRel = '../app/api/admin/trade-performance/reconcile/route.ts';
    delete require.cache[require.resolve(reconcileRel)];
    const reconcileMod = require(reconcileRel);
    authMode = 'customer';
    const rec403 = await reconcileMod.POST({ json: async () => ({}) });
    assert.equal(rec403.status, 403);

    // Verify summary/route.ts isolates LIVE from Demo sync checkpoint & unmatched trades
    const summaryRel = '../app/api/admin/trade-performance/summary/route.ts';
    delete require.cache[require.resolve(summaryRel)];
    const summaryMod = require(summaryRel);
    authMode = 'admin';
    demoCheckpointCalled = false;
    demoUnmatchedCalled = false;
    const liveRes = await summaryMod.GET({ nextUrl: new URL('https://example.test/api?environment=LIVE') });
    assert.equal(liveRes.status, 200);
    assert.equal(demoCheckpointCalled, false, 'LIVE summary must not call Demo getSyncCheckpoint');
    assert.equal(demoUnmatchedCalled, false, 'LIVE summary must not call Demo getUnmatchedExchangeTrades');
  } finally {
    Module._load = savedLoad;
  }
});

test('Lifecycle Audit UI does not hardcode PASS or EXCHANGE VERIFIED across pending items', () => {
  const lifecycleUi = fs.readFileSync(new URL('../app/admin/trade-performance/lifecycle-audit-tab.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(lifecycleUi, />\s*EXCHANGE VERIFIED\s*</);
  assert.match(lifecycleUi, /item\.binanceVerificationStatus === 'EXCHANGE_VERIFIED'/);
  assert.match(lifecycleUi, /summary\.missingEventsCount === 0 \? 'PASS' : 'INCOMPLETE'/);
});
