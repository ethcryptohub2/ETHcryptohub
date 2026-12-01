import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const worker = fs.readFileSync(
  'scripts/demo-trading-worker.mjs', 'utf8',
);

const engine = fs.readFileSync(
  'lib/trade-performance-reconciliation.ts', 'utf8',
);

const summary = fs.readFileSync(
  'app/api/admin/trade-performance/summary/route.ts',
  'utf8',
);

const admin = fs.readFileSync(
  'app/api/admin/trade-performance/reconcile/route.ts',
  'utf8',
);

test('standalone worker cannot initiate reporting reconciliation', () => {
  assert.doesNotMatch(
    worker,
    /trade-performance-reconciliation|reconcileBinanceDemoReporting/,
  );
});

test('server-only boundary is preserved', () => {
  assert.match(engine, /import ['"]server-only['"]/);
});

test('financial write approval remains mandatory', () => {
  assert.match(
    engine,
    /SMARTEXIT_DEMO_REPORTING_WRITES_APPROVED\s*!==\s*['"]true['"]/,
  );
});

test('maintenance lock remains mandatory', () => {
  assert.match(engine, /isReportingMigrationLocked\(\)/);
});

test('Admin summary remains read-only', () => {
  assert.doesNotMatch(
    summary,
    /reconcileBinanceDemoReporting/,
  );
});

test('explicit Admin reconciliation remains available', () => {
  assert.match(
    admin,
    /export async function POST/,
  );
  assert.match(
    admin,
    /reconcileBinanceDemoReporting/,
  );
});