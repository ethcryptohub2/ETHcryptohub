import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';

const source = fs.readFileSync(
  new URL('./trade-performance-reconciliation.ts', import.meta.url),
  'utf8'
);

const migration = fs.readFileSync(
  new URL('../supabase/migrations/20261130060000_demo_reconciliation_symbol_identity.sql', import.meta.url),
  'utf8'
);

test('All three cache upserts use symbol-specific identity', () => {
  const matches = source.match(
    /ON CONFLICT \(user_id, symbol, record_type, exchange_id\)/g
  );

  assert.equal(matches?.length, 3);
});

test('Legacy conflict target is removed from reconciliation code', () => {
  assert.doesNotMatch(
    source,
    /ON CONFLICT \(user_id, record_type, exchange_id\)/
  );
});

test('Migration and cache identity use the same columns', () => {
  assert.match(
    migration,
    /UNIQUE \(user_id, symbol, record_type, exchange_id\)/
  );
});

test('Migration has explicit transaction boundaries', () => {
  assert.match(migration, /^BEGIN;/);
  assert.match(migration.trim(), /COMMIT;$/);
});

test('Migration does not delete or truncate historical records', () => {
  assert.doesNotMatch(
    migration,
    /\b(?:DELETE\s+FROM|TRUNCATE|DROP\s+TABLE)\b/i
  );
});