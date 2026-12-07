export class ApprovedCloseSecurityError extends Error {
  readonly status: number;

  constructor(message: string, status = 403) {
    super(message);
    this.name = 'ApprovedCloseSecurityError';
    this.status = status;
  }
}

export const MAX_CLOSE_APPROVAL_WINDOW_MS = 15 * 60 * 1000;

export const CLOSEABLE_EXECUTION_STATUSES = new Set([
  'ENTRY_FILLED',
  'OPEN',
  'PROTECTED',
  'PROTECTION_FAILED',
]);

export type CloseExecutionRow = {
  id: number;
  user_id: number;
  exchange: string;
  environment: string;
  symbol: string;
  side: string;
  quantity: string;
  entry_price: string;
  execution_status: string;
  reconciliation_status: string;
  exit_client_order_id: string | null;
};

export type CloseApprovalState =
  | { state: 'APPROVAL_REQUIRED'; enabled: false }
  | { state: 'EXPIRED'; enabled: false; expiresAt: string }
  | {
      state: 'READY';
      enabled: true;
      sha: string;
      expiresAt: string;
      executionId: number;
      symbol: string;
    };

export type CloseClaimRow = {
  id: number;
  consumed_at: string | null;
  result_status: string | null;
};

export type CloseQueryFn = <T extends Record<string, unknown>>(
  sql: string,
  params?: unknown[],
) => Promise<{ rows: T[] }>;

/**
 * Reads and validates scoped Demo closure approval environment variables.
 * Fails closed (`APPROVAL_REQUIRED`) unless all scoped fields match the
 * deployed commit SHA and a strict <=15-minute approval window.
 */
export function readCloseApprovalEnv(
  adminId: number,
  provider: string,
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now(),
): CloseApprovalState {
  const sha = env.SMARTEXIT_ADMIN_DEMO_CLOSE_APPROVED_SHA?.trim() ?? '';
  const until = env.SMARTEXIT_ADMIN_DEMO_CLOSE_APPROVED_UNTIL?.trim() ?? '';
  const approvedProvider = env.SMARTEXIT_ADMIN_DEMO_CLOSE_APPROVED_PROVIDER?.trim().toUpperCase() ?? '';
  const approvedAdminId = env.SMARTEXIT_ADMIN_DEMO_CLOSE_APPROVED_ADMIN_ID?.trim() ?? '';
  const approvedExecutionId = env.SMARTEXIT_ADMIN_DEMO_CLOSE_APPROVED_EXECUTION_ID?.trim() ?? '';
  const approvedSymbol = env.SMARTEXIT_ADMIN_DEMO_CLOSE_APPROVED_SYMBOL?.trim().toUpperCase() ?? '';
  const deployedSha = env.RENDER_GIT_COMMIT?.trim() || env.VERCEL_GIT_COMMIT_SHA?.trim() || '';

  if (!sha || !until || !approvedProvider || !approvedAdminId || !approvedExecutionId || !approvedSymbol) {
    return { state: 'APPROVAL_REQUIRED', enabled: false };
  }
  const untilMs = Date.parse(until);
  if (!Number.isFinite(untilMs) || untilMs <= nowMs || untilMs - nowMs > MAX_CLOSE_APPROVAL_WINDOW_MS) {
    return { state: 'EXPIRED', enabled: false, expiresAt: until };
  }
  const executionId = Number(approvedExecutionId);
  if (
    !deployedSha ||
    !/^[a-f0-9]{40}$/.test(sha) ||
    sha !== deployedSha ||
    approvedProvider !== provider.toUpperCase() ||
    approvedAdminId !== String(adminId) ||
    !Number.isSafeInteger(executionId) ||
    executionId <= 0
  ) {
    return { state: 'APPROVAL_REQUIRED', enabled: false };
  }
  return {
    state: 'READY',
    enabled: true,
    sha,
    expiresAt: until,
    executionId,
    symbol: approvedSymbol,
  };
}

/**
 * Builds a durable per-execution claim key so the same executionId cannot
 * be closed twice via approved-close, even within the 15-minute window.
 */
export function buildApprovedCloseClaimKey(provider: string, executionId: number): string {
  return `CLOSE_EXEC:${provider.toUpperCase()}:${executionId}`;
}

/**
 * Validates execution ownership, DEMO/BINANCE scope, SHORT side, and closeable status.
 */
export function validateCloseExecutionRow(
  execution: CloseExecutionRow | undefined,
  adminId: number,
  symbol: string,
): CloseExecutionRow {
  if (
    !execution ||
    Number(execution.user_id) !== adminId ||
    execution.exchange !== 'BINANCE' ||
    execution.environment !== 'DEMO' ||
    execution.symbol !== symbol ||
    execution.side !== 'SHORT'
  ) {
    throw new ApprovedCloseSecurityError('Execution ownership or scope mismatch.', 403);
  }
  if (!CLOSEABLE_EXECUTION_STATUSES.has(execution.execution_status)) {
    throw new ApprovedCloseSecurityError(
      `Execution #${execution.id} is ${execution.execution_status} and cannot be closed.`,
      409,
    );
  }
  return execution;
}

/**
 * Atomically claims a one-time durable lock in `admin_demo_read_claims` before
 * submitting any exchange closure order. Rejects replays with HTTP 409.
 */
export async function acquireApprovedCloseClaim(
  queryFn: CloseQueryFn,
  input: {
    provider: string;
    adminId: number;
    executionId: number;
    sha: string;
    until: string;
  },
): Promise<CloseClaimRow> {
  const key = buildApprovedCloseClaimKey(input.provider, input.executionId);
  const res = await queryFn<CloseClaimRow>(
    `INSERT INTO public.admin_demo_read_claims (provider, admin_user_id, approval_sha, approval_until, claim_key, result_status)
     SELECT $1, $2, $3, $4::timestamptz, $5, 'CLAIMED'
     WHERE $4::timestamptz > clock_timestamp()
     ON CONFLICT (claim_key) DO NOTHING
     RETURNING id, consumed_at, result_status`,
    [input.provider.toUpperCase(), input.adminId, input.sha, input.until, key],
  );
  const claim = res.rows[0];
  if (!claim) {
    throw new ApprovedCloseSecurityError(
      'Approved closure claim has already been consumed or expired.',
      409,
    );
  }
  return claim;
}

export async function finalizeApprovedCloseClaim(
  queryFn: CloseQueryFn,
  claimId: number,
  resultStatus: 'CLOSED_ON_EXCHANGE' | 'ALREADY_CLOSED' | 'FAILED',
): Promise<void> {
  await queryFn(
    `UPDATE public.admin_demo_read_claims SET result_status = $2 WHERE id = $1`,
    [claimId, resultStatus],
  );
}
