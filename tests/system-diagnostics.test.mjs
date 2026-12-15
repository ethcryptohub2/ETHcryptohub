import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  buildSystemDiagnostics,
  classifyBinanceDiagnostic,
  classifyDatabaseDiagnostic,
  filterDiagnosticEvents,
  recordDiagnosticEvent,
  resetDiagnosticEventsForTests,
  sanitizeDiagnosticText,
  setDiagnosticCorrelation,
} from '../lib/system-diagnostics.ts';
import { describeScannerCandidateProvenance } from '../lib/scanner-provenance.ts';

const routeSource = readFileSync(new URL('../app/api/admin/system-diagnostics/route.ts', import.meta.url), 'utf8');
const pageSource = readFileSync(new URL('../app/admin/system-diagnostics/page.tsx', import.meta.url), 'utf8');

function snapshot(overrides = {}) {
  return {
    checkedAt: '2026-12-15T17:20:00.000Z',
    environment: 'staging',
    commit: 'abc',
    workerVersion: null,
    tradingEnabled: false,
    demoDispatchEnabled: false,
    liveDispatchEnabled: false,
    paidAiEnabled: false,
    reader: { ok: true, durationMs: 20, database: 'smartexit_clean_staging', role: 'smartexit_cf_stage_reader', error: null },
    writer: { ok: true, durationMs: 30, database: 'smartexit_clean_staging', role: 'smartexit_cf_customer_staging', error: null },
    writerPrivileges: { normalizeSignalSymbol: true, insertMarketSignals: true },
    sync: {
      status: 'OK',
      lastAttemptAt: '2026-12-15T17:18:00.000Z',
      lastSuccessAt: '2026-12-15T17:18:00.000Z',
      discovered: 996,
      inactive: 142,
      error: null,
    },
    cycle: {
      cycleId: 'V2-1',
      state: 'PARTIAL',
      startedAt: '2026-12-15T17:18:00.000Z',
      completedAt: '2026-12-15T17:18:10.000Z',
      durationMs: 10000,
      cursor: 12,
      total: 579,
      successful: 6,
      failed: 0,
      skipped: 0,
      coverage: 2,
      newSignals: 0,
    },
    counts: { configured: 1008, writerEnabled: 581, readerVisible: 517, scanUniverse: 579 },
    symbolFailures: [],
    persistenceFailures: [],
    latestSignalAt: '2026-12-15T17:00:00.000Z',
    square: { mode: 'MANUAL_APPROVAL', emergencyStop: false, counts: { PENDING: 1 }, lastApprovedAt: null, lastError: null },
    events: [],
    ...overrides,
  };
}

test('admin diagnostics route is server-authorized and does not enable trading or posting', () => {
  assert.match(routeSource, /await requireAdmin\(\)/);
  assert.match(routeSource, /error instanceof AuthError \? error\.status/);
  assert.match(pageSource, /user\.role !== 'admin'/);
  assert.doesNotMatch(routeSource, /BINANCE_FUTURES_TRADING_ENABLED\s*=\s*['"]true['"]/);
  assert.doesNotMatch(routeSource, /DEMO_ORDER_DISPATCH_ENABLED\s*=\s*['"]true['"]/);
  assert.doesNotMatch(routeSource, /SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED\s*=\s*['"]true['"]/);
  assert.doesNotMatch(routeSource, /publishing_mode\s*=\s*'AUTOMATIC_PUBLIC_POSTING'/);
  assert.doesNotMatch(routeSource, /GRANT EXECUTE/i);
});

test('secrets are redacted and database permission is not a connectivity failure', () => {
  const redacted = sanitizeDiagnosticText('password=hunter2 authorization: Bearer abc.def api_key=sk-live-secret postgresql://user:pass@host/db');
  assert.doesNotMatch(redacted, /hunter2|Bearer abc|sk-live|user:pass/);
  assert.match(redacted, /\[redacted\]/);
  assert.equal(classifyDatabaseDiagnostic({ code: '42501', message: 'permission denied for function normalize_signal_symbol' }), 'permission');
  assert.equal(classifyDatabaseDiagnostic({ code: 'ETIMEDOUT', message: 'connect ETIMEDOUT' }), 'connectivity');
});

test('Binance HTML 403 is not classified as a JSON rate limit', () => {
  assert.equal(classifyBinanceDiagnostic(403, '<html>Attention Required Cloudflare</html>'), 'cloudflare_edge_block_html');
  assert.equal(classifyBinanceDiagnostic(429, '{"code":-1003,"msg":"Way too many requests"}'), 'binance_rate_limit_json');
  assert.equal(classifyBinanceDiagnostic(418, '{"code":-1003,"msg":"banned until 1"}'), 'binance_rate_limit_json');
  assert.notEqual(classifyBinanceDiagnostic(403, '<html>Cloudflare</html>'), 'binance_rate_limit_json');
});

test('fallback provider provenance cannot become execution eligible', () => {
  const provenance = describeScannerCandidateProvenance('OKX');
  assert.equal(provenance.executionEligible, false);
  assert.equal(provenance.executionVenue, 'BINANCE');
  assert.equal(provenance.marketDataProvider, 'OKX');
});

test('a healthy database does not hide a Binance sync failure or a permission rejection', () => {
  const failed = buildSystemDiagnostics(snapshot({
    sync: {
      status: 'ERROR',
      lastAttemptAt: '2026-12-15T17:18:18.640Z',
      lastSuccessAt: '2026-12-15T08:48:18.952Z',
      discovered: 996,
      inactive: 142,
      error: 'Binance exchange information failed with HTTP 403 (access_restricted, html_block, server=cloudflare, cf-ray=a6a71b55998fe55d-EWR).',
    },
    writerPrivileges: { normalizeSignalSymbol: false, insertMarketSignals: true },
    persistenceFailures: [{ occurredAt: '2026-12-15T16:12:37.353Z', message: 'permission denied for function normalize_signal_symbol' }],
    latestSignalAt: '2026-12-08T15:41:03.700Z',
  }));
  assert.equal(failed.overall, 'FAIL');
  assert.equal(failed.sections.find((item) => item.id === 'scanner').status, 'FAIL');
  assert.equal(failed.sections.find((item) => item.id === 'signals').status, 'FAIL');
  assert.equal(failed.sections.find((item) => item.id === 'database').failureStage, 'schema_privilege');
  assert.notEqual(failed.sections.find((item) => item.id === 'worker').status, 'FAIL');
});

test('stale successful sync is not presented as a current pass', () => {
  const report = buildSystemDiagnostics(snapshot({
    checkedAt: '2026-12-15T18:00:00.000Z',
    sync: {
      status: 'OK',
      lastAttemptAt: '2026-12-15T16:00:00.000Z',
      lastSuccessAt: '2026-12-15T16:00:00.000Z',
      discovered: 996,
      inactive: 142,
      error: null,
    },
  }));
  const scanner = report.sections.find((item) => item.id === 'scanner');
  assert.equal(scanner.stale, true);
  assert.equal(scanner.status, 'WARN');
});

test('correlation ids connect a scanner failure to persistence', () => {
  resetDiagnosticEventsForTests();
  setDiagnosticCorrelation('V2-cycle');
  const scan = recordDiagnosticEvent({
    service: 'scanner',
    component: 'symbol',
    operation: 'scan ZECUSDT',
    response_classification: 'OKX',
    sanitized_error_message: 'fallback',
  });
  const persist = recordDiagnosticEvent({
    service: 'signals',
    component: 'persistence',
    operation: 'INSERT market_signals',
    error_code: 'schema_privilege',
    sanitized_error_message: 'normalize_signal_symbol',
  });
  assert.equal(scan.correlation_id, 'V2-cycle');
  assert.equal(persist.correlation_id, 'V2-cycle');
  const filtered = filterDiagnosticEvents([scan, persist], { query: 'V2-cycle' });
  assert.equal(filtered.length, 2);
  resetDiagnosticEventsForTests();
});
