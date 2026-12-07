import assert from 'node:assert/strict';
import test from 'node:test';
import {
  acquireApprovedCloseClaim,
  buildApprovedCloseClaimKey,
  finalizeApprovedCloseClaim,
  MAX_CLOSE_APPROVAL_WINDOW_MS,
  readCloseApprovalEnv,
  validateCloseExecutionRow,
} from './approved-close-security.ts';

const VALID_SHA = 'a'.repeat(40);
const NOW_MS = Date.UTC(2026, 11, 7, 15, 0, 0);

function validEnv(overrides = {}) {
  return {
    RENDER_GIT_COMMIT: VALID_SHA,
    SMARTEXIT_ADMIN_DEMO_CLOSE_APPROVED_SHA: VALID_SHA,
    SMARTEXIT_ADMIN_DEMO_CLOSE_APPROVED_UNTIL: new Date(NOW_MS + 10 * 60_000).toISOString(),
    SMARTEXIT_ADMIN_DEMO_CLOSE_APPROVED_PROVIDER: 'BINANCE',
    SMARTEXIT_ADMIN_DEMO_CLOSE_APPROVED_ADMIN_ID: '1',
    SMARTEXIT_ADMIN_DEMO_CLOSE_APPROVED_EXECUTION_ID: '1405',
    SMARTEXIT_ADMIN_DEMO_CLOSE_APPROVED_SYMBOL: 'BULLAUSDT',
    ...overrides,
  };
}

test('readCloseApprovalEnv stays strictly locked (APPROVAL_REQUIRED) by default', () => {
  const res = readCloseApprovalEnv(1, 'BINANCE', {}, NOW_MS);
  assert.deepEqual(res, { state: 'APPROVAL_REQUIRED', enabled: false });
});

test('readCloseApprovalEnv enforces 15-minute expiry window and SHA/admin/provider match', () => {
  const expired = readCloseApprovalEnv(
    1,
    'BINANCE',
    validEnv({ SMARTEXIT_ADMIN_DEMO_CLOSE_APPROVED_UNTIL: new Date(NOW_MS - 1000).toISOString() }),
    NOW_MS,
  );
  assert.equal(expired.state, 'EXPIRED');
  assert.equal(expired.enabled, false);

  const tooLong = readCloseApprovalEnv(
    1,
    'BINANCE',
    validEnv({
      SMARTEXIT_ADMIN_DEMO_CLOSE_APPROVED_UNTIL: new Date(NOW_MS + MAX_CLOSE_APPROVAL_WINDOW_MS + 60_000).toISOString(),
    }),
    NOW_MS,
  );
  assert.equal(tooLong.state, 'EXPIRED');
  assert.equal(tooLong.enabled, false);

  const wrongAdmin = readCloseApprovalEnv(2, 'BINANCE', validEnv(), NOW_MS);
  assert.equal(wrongAdmin.state, 'APPROVAL_REQUIRED');
  assert.equal(wrongAdmin.enabled, false);

  const wrongSha = readCloseApprovalEnv(
    1,
    'BINANCE',
    validEnv({ RENDER_GIT_COMMIT: 'b'.repeat(40) }),
    NOW_MS,
  );
  assert.equal(wrongSha.state, 'APPROVAL_REQUIRED');
  assert.equal(wrongSha.enabled, false);

  const ready = readCloseApprovalEnv(1, 'BINANCE', validEnv(), NOW_MS);
  assert.equal(ready.state, 'READY');
  assert.equal(ready.enabled, true);
  assert.equal(ready.executionId, 1405);
  assert.equal(ready.symbol, 'BULLAUSDT');
});

test('validateCloseExecutionRow blocks closed or non-matching executions', () => {
  const baseRow = {
    id: 1405,
    user_id: 1,
    exchange: 'BINANCE',
    environment: 'DEMO',
    symbol: 'BULLAUSDT',
    side: 'SHORT',
    quantity: '100',
    entry_price: '0.1',
    execution_status: 'PROTECTION_FAILED',
    reconciliation_status: 'PENDING',
    exit_client_order_id: null,
  };

  assert.equal(validateCloseExecutionRow(baseRow, 1, 'BULLAUSDT').id, 1405);

  assert.throws(
    () => validateCloseExecutionRow({ ...baseRow, execution_status: 'CLOSED' }, 1, 'BULLAUSDT'),
    (err) => err?.status === 409,
  );

  assert.throws(
    () => validateCloseExecutionRow({ ...baseRow, execution_status: 'FAILED' }, 1, 'BULLAUSDT'),
    (err) => err?.status === 409,
  );

  assert.throws(
    () => validateCloseExecutionRow({ ...baseRow, user_id: 99 }, 1, 'BULLAUSDT'),
    (err) => err?.status === 403,
  );

  assert.throws(
    () => validateCloseExecutionRow({ ...baseRow, side: 'LONG' }, 1, 'BULLAUSDT'),
    (err) => err?.status === 403,
  );
});

test('acquireApprovedCloseClaim prevents replay of the same executionId within the 15-min window', async () => {
  const claims = new Map();
  let nextId = 1;
  const mockQuery = async (sql, params = []) => {
    if (sql.includes('INSERT INTO public.admin_demo_read_claims')) {
      const [provider, adminId, sha, until, claimKey] = params;
      if (Date.parse(String(until)) <= NOW_MS || claims.has(claimKey)) {
        return { rows: [] };
      }
      const row = {
        id: nextId++,
        provider,
        adminId,
        sha,
        until,
        consumed_at: new Date(NOW_MS).toISOString(),
        result_status: 'CLAIMED',
      };
      claims.set(claimKey, row);
      return { rows: [row] };
    }
    if (sql.includes('UPDATE public.admin_demo_read_claims')) {
      const [id, resultStatus] = params;
      for (const row of claims.values()) {
        if (row.id === id) row.result_status = resultStatus;
      }
      return { rows: [] };
    }
    return { rows: [] };
  };

  const first = await acquireApprovedCloseClaim(mockQuery, {
    provider: 'BINANCE',
    adminId: 1,
    executionId: 1405,
    sha: VALID_SHA,
    until: new Date(NOW_MS + 10 * 60_000).toISOString(),
  });
  assert.equal(first.id, 1);
  assert.equal(first.result_status, 'CLAIMED');

  await finalizeApprovedCloseClaim(mockQuery, first.id, 'CLOSED_ON_EXCHANGE');
  assert.equal(claims.get(buildApprovedCloseClaimKey('BINANCE', 1405)).result_status, 'CLOSED_ON_EXCHANGE');

  // Replay attempt even with a refreshed `until` within the 15-min window must be rejected (409)
  await assert.rejects(
    () =>
      acquireApprovedCloseClaim(mockQuery, {
        provider: 'BINANCE',
        adminId: 1,
        executionId: 1405,
        sha: VALID_SHA,
        until: new Date(NOW_MS + 14 * 60_000).toISOString(),
      }),
    (err) => err?.status === 409,
  );
});
