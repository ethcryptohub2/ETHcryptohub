import type { NextRequest } from 'next/server';
import { createHmac, randomUUID } from 'node:crypto';
import {
  AdminDemoRequestValidationError,
  type AdminDemoRouteContext,
  resolveProvider,
  withAdmin,
  withMutation,
} from '../../_shared';
import { isApprovedAdminDemoDeployment } from '../../../../../../../lib/admin-demo-staging-policy';
import { AdminDemoProviderSecurityError } from '../../../../../../../lib/admin-demo-provider-security';
import {
  supportsApprovedDemoRead,
  createApprovedDemoReadTransport,
} from '../../../../../../../lib/admin-demo-read-transport';
import {
  decryptCredential,
  isCredentialEncryptionConfigured,
} from '../../../../../../../lib/binance-credentials';
import { resolveRequestHostname } from '../../../../../../../lib/http';
import { query } from '../../../../../../../lib/db';
import type { BinanceAlgoAdapter } from '../../../../../../../lib/binance-algo-orders';
import {
  accountScopeKey,
  buildReconciliationPreview,
  collectSymbolEvidenceBatch,
  createSymbolEvidenceCheckpoint,
  matchExecutionsWithExchangeEvidence,
  normalizePositionRisks,
  type NormalizedPositionRisk,
  type ReconciliationPreview,
  type SymbolEvidenceCheckpoint,
  type SymbolExchangeEvidence,
  type TradeExecutionAuditInput,
} from '../../../../../../../lib/reconciliation-preview';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

type ClaimRow = {
  id: number;
  consumed_at: string | null;
  result_status: string | null;
};

type CredRow = {
  api_key_ciphertext: string;
  secret_key_ciphertext: string;
  passphrase_ciphertext: string | null;
  revoked_at: string | null;
  owner_confirmed_at: string | null;
};

type AuditAction = 'START_HISTORICAL_AUDIT' | 'RESUME_HISTORICAL_AUDIT';

type AuditSingleFlightLock = {
  lockToken: string;
  lockedAt: string;
  expiresAt: string;
};

type DbPendingCounts = {
  closedPending: number;
  failedPending: number;
  protectionFailedPending: number;
  openPositions: number;
  reconciled: number;
  refreshedAt: string;
};

type LiveAccountSnapshot = {
  readAt: string;
  account: {
    canTrade: unknown;
    totalWalletBalance: unknown;
    totalUnrealizedProfit: unknown;
    availableBalance: unknown;
  };
  balances: Array<{
    asset: unknown;
    walletBalance: unknown;
    availableBalance: unknown;
    unrealizedProfit: unknown;
  }>;
  activePositions: Array<{
    symbol: unknown;
    positionAmt: unknown;
    entryPrice: unknown;
    markPrice: unknown;
    unRealizedProfit: unknown;
    leverage: unknown;
    liquidationPrice: unknown;
    positionSide: unknown;
  }>;
  openOrders: Array<Record<string, unknown>>;
  openAlgoOrders: Array<Record<string, unknown>> | { error: unknown };
  counts: {
    balances: number;
    activePositions: number;
    openOrders: number;
    openAlgoOrders: number | null;
  };
};

type StoredAuditJobState = {
  jobId: string;
  claimId: number;
  claimKey: string;
  provider: string;
  environment: 'DEMO';
  adminUserId: number;
  approvalSha: string;
  approvalUntil: string;
  status: 'IN_PROGRESS' | 'COMPLETED' | 'FAILED';
  createdAt: string;
  updatedAt: string;
  nextBatchSeq: number;
  singleFlightLock: AuditSingleFlightLock | null;
  dbCounts: DbPendingCounts;
  liveSnapshot: LiveAccountSnapshot | null;
  normalizedPositions: NormalizedPositionRisk[];
  symbolCheckpoints: SymbolEvidenceCheckpoint[];
  previewSummary: {
    generatedAt: string;
    totalRecords: number;
    counts: ReconciliationPreview['counts'];
    buckets: ReconciliationPreview['buckets'];
    openPositionsCount: number;
  } | null;
};

const AUDIT_LOCK_TTL_MS = 45_000;
const DEFAULT_BATCH_REQUEST_BUDGET = 8;
const MAX_BATCH_REQUEST_BUDGET = 10;

function approval(request: NextRequest, provider: string, adminId: number) {
  const env = process.env;
  const sha = env.SMARTEXIT_ADMIN_DEMO_READ_APPROVED_SHA;
  const until = env.SMARTEXIT_ADMIN_DEMO_READ_APPROVED_UNTIL ?? '';
  const remaining = Date.parse(until) - Date.now();
  const currentSha = env.RENDER_GIT_COMMIT || env.VERCEL_GIT_COMMIT_SHA;
  const ok =
    isApprovedAdminDemoDeployment(env, resolveRequestHostname(request)) &&
    sha &&
    /^[a-f0-9]{40}$/.test(sha) &&
    sha === currentSha &&
    provider === env.SMARTEXIT_ADMIN_DEMO_READ_APPROVED_PROVIDER &&
    String(adminId) === env.SMARTEXIT_ADMIN_DEMO_READ_APPROVED_ADMIN_ID &&
    remaining > 0 &&
    remaining <= 15 * 60_000;
  return ok ? { sha: sha as string, until } : null;
}

function claimKey(input: { sha: string; provider: string; adminId: number; until: string }) {
  return `${input.sha}:${input.provider}:${input.adminId}:${input.until}`;
}

function auditJobSettingsKey(input: { sha: string; provider: string; adminId: number }) {
  return `admin_demo_audit_job:${input.sha}:${input.provider}:${input.adminId}`;
}

function latestAuditPreviewKey(provider: string, environment = 'DEMO') {
  return `smartexit_demo_audit_latest_preview:${provider}:${environment}`;
}

async function getClaim(key: string): Promise<ClaimRow | null> {
  try {
    const res = await query<ClaimRow>(
      `SELECT id, consumed_at, result_status FROM public.admin_demo_read_claims WHERE claim_key = $1 LIMIT 1`,
      [key],
    );
    return res.rows[0] ?? null;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (msg.includes('admin_demo_read_claims') && (msg.includes('does not exist') || msg.includes('relation'))) {
      return null;
    }
    throw error;
  }
}

async function consumeClaim(input: {
  key: string;
  provider: string;
  adminId: number;
  sha: string;
  until: string;
}) {
  const res = await query<ClaimRow>(
    `INSERT INTO public.admin_demo_read_claims (provider, admin_user_id, approval_sha, approval_until, claim_key)
     SELECT $1,$2,$3,$4::timestamptz,$5
     WHERE $4::timestamptz > clock_timestamp()
     ON CONFLICT (claim_key) DO NOTHING
     RETURNING id, consumed_at, result_status`,
    [input.provider, input.adminId, input.sha, input.until, input.key],
  );
  return res.rows[0] ?? null;
}

function signedBinanceUrl(
  base: string,
  path: string,
  apiSecret: string,
  params: Record<string, string> = {},
) {
  const qs = new URLSearchParams({
    recvWindow: '10000',
    ...params,
    timestamp: String(Date.now() - 1500),
  });
  const signature = createHmac('sha256', apiSecret).update(qs.toString()).digest('hex');
  return `${base}${path}?${qs.toString()}&signature=${signature}`;
}

async function readJson(
  transport: typeof fetch,
  url: string,
  headers: Record<string, string>,
) {
  const res = await transport(url, { method: 'GET', headers });
  return (await res.json().catch(() => null)) as unknown;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function getSearchParams(request: NextRequest): URLSearchParams {
  if (request.nextUrl?.searchParams) return request.nextUrl.searchParams;
  if (typeof request.url === 'string' && request.url.trim() !== '') {
    return new URL(request.url).searchParams;
  }
  return new URLSearchParams();
}

async function loadConfirmedBinanceDemoCredentials(adminId: number, provider: string) {
  const credRes = await query<CredRow>(
    `SELECT api_key_ciphertext, secret_key_ciphertext, passphrase_ciphertext, revoked_at, owner_confirmed_at
       FROM public.admin_demo_exchange_credentials
      WHERE admin_user_id = $1 AND admin_scope = 'ADMIN' AND provider = $2::public.admin_demo_provider
      ORDER BY created_at DESC
      LIMIT 1`,
    [adminId, provider],
  );
  const cred = credRes.rows[0];
  if (!cred || cred.revoked_at || !cred.owner_confirmed_at) {
    throw new AdminDemoProviderSecurityError('Admin Demo credentials are not configured.', 409);
  }
  return {
    apiKey: decryptCredential(cred.api_key_ciphertext),
    apiSecret: decryptCredential(cred.secret_key_ciphertext),
  };
}

function summarizeLiveSnapshot(input: {
  accountRaw: unknown;
  positionsRaw: unknown;
  openOrdersRaw: unknown;
  openAlgoRaw: unknown;
}): LiveAccountSnapshot {
  const account = asRecord(input.accountRaw);
  const assets = Array.isArray(account.assets) ? (account.assets as Record<string, unknown>[]) : [];
  const balances = assets
    .filter((a) => Number(a.walletBalance ?? 0) !== 0 || Number(a.availableBalance ?? 0) !== 0)
    .slice(0, 20)
    .map((a) => ({
      asset: a.asset,
      walletBalance: a.walletBalance,
      availableBalance: a.availableBalance,
      unrealizedProfit: a.unrealizedProfit ?? a.crossUnPnl ?? null,
    }));

  const positions = (Array.isArray(input.positionsRaw)
    ? (input.positionsRaw as Record<string, unknown>[])
    : []
  )
    .filter((p) => Number(p.positionAmt ?? 0) !== 0)
    .slice(0, 50)
    .map((p) => ({
      symbol: p.symbol,
      positionAmt: p.positionAmt,
      entryPrice: p.entryPrice,
      markPrice: p.markPrice,
      unRealizedProfit: p.unRealizedProfit,
      leverage: p.leverage,
      liquidationPrice: p.liquidationPrice,
      positionSide: p.positionSide ?? null,
    }));

  const openOrders = (Array.isArray(input.openOrdersRaw)
    ? (input.openOrdersRaw as Record<string, unknown>[])
    : []
  )
    .slice(0, 100)
    .map((o) => ({
      orderId: o.orderId,
      clientOrderId: o.clientOrderId,
      symbol: o.symbol,
      side: o.side,
      type: o.type,
      status: o.status,
      reduceOnly: o.reduceOnly,
      closePosition: o.closePosition,
      stopPrice: o.stopPrice,
      price: o.price,
      origQty: o.origQty,
      workingType: o.workingType ?? null,
      time: o.time ?? null,
      updateTime: o.updateTime ?? null,
    }));

  const openAlgoOrders = Array.isArray(input.openAlgoRaw)
    ? (input.openAlgoRaw as Record<string, unknown>[]).slice(0, 100).map((o) => ({
        algoId: o.algoId ?? o.orderId ?? null,
        clientAlgoId: o.clientAlgoId ?? o.clientOrderId ?? null,
        symbol: o.symbol,
        side: o.side,
        type: o.type ?? o.orderType ?? null,
        status: o.algoStatus ?? o.status ?? null,
        reduceOnly: o.reduceOnly ?? null,
        closePosition: o.closePosition ?? null,
        triggerPrice: o.triggerPrice ?? o.stopPrice ?? null,
        price: o.price ?? null,
        quantity: o.quantity ?? o.origQty ?? null,
        workingType: o.workingType ?? null,
        createTime: o.createTime ?? o.time ?? null,
        updateTime: o.updateTime ?? null,
      }))
    : { error: (input.openAlgoRaw as Record<string, unknown> | null)?.__error ?? 'unexpected_response' };

  return {
    readAt: new Date().toISOString(),
    account: {
      canTrade: account.canTrade ?? null,
      totalWalletBalance: account.totalWalletBalance ?? null,
      totalUnrealizedProfit: account.totalUnrealizedProfit ?? null,
      availableBalance: account.availableBalance ?? null,
    },
    balances,
    activePositions: positions,
    openOrders,
    openAlgoOrders,
    counts: {
      balances: balances.length,
      activePositions: positions.length,
      openOrders: openOrders.length,
      openAlgoOrders: Array.isArray(openAlgoOrders) ? openAlgoOrders.length : null,
    },
  };
}

async function fetchDynamicDbCounts(): Promise<DbPendingCounts> {
  const res = await query<{
    closed_pending: string;
    failed_pending: string;
    protection_failed_pending: string;
    open_positions: string;
    reconciled: string;
  }>(
    `SELECT
       COUNT(*) FILTER (WHERE execution_status = 'CLOSED' AND COALESCE(reconciliation_status, 'PENDING') <> 'RECONCILED')::TEXT AS closed_pending,
       COUNT(*) FILTER (WHERE execution_status = 'FAILED' AND COALESCE(reconciliation_status, 'PENDING') <> 'RECONCILED')::TEXT AS failed_pending,
       COUNT(*) FILTER (WHERE execution_status = 'PROTECTION_FAILED' AND COALESCE(reconciliation_status, 'PENDING') <> 'RECONCILED')::TEXT AS protection_failed_pending,
       COUNT(*) FILTER (WHERE execution_status IN ('ENTRY_FILLED', 'PROTECTED'))::TEXT AS open_positions,
       COUNT(*) FILTER (WHERE COALESCE(reconciliation_status, 'PENDING') = 'RECONCILED')::TEXT AS reconciled
     FROM public.trade_executions
     WHERE exchange = 'BINANCE' AND environment = 'DEMO'`,
  );
  const row = res.rows[0];
  return {
    closedPending: Number(row?.closed_pending ?? 0),
    failedPending: Number(row?.failed_pending ?? 0),
    protectionFailedPending: Number(row?.protection_failed_pending ?? 0),
    openPositions: Number(row?.open_positions ?? 0),
    reconciled: Number(row?.reconciled ?? 0),
    refreshedAt: new Date().toISOString(),
  };
}

async function loadPendingExecutionsForAudit(): Promise<{
  pending: TradeExecutionAuditInput[];
  openPositions: TradeExecutionAuditInput[];
}> {
  const res = await query<{
    id: string;
    user_id: number | string;
    symbol: string;
    side: string;
    execution_status: string;
    reconciliation_status: string | null;
    quantity: string | null;
    entry_price: string | null;
    actual_fill_price: string | null;
    exit_fill_price: string | null;
    binance_order_id: string | null;
    client_order_id: string | null;
    sl_order_id: string | null;
    tp_order_id: string | null;
    trailing_order_id: string | null;
    exit_order_id: string | null;
    sl_client_algo_id: string | null;
    tp_client_algo_id: string | null;
    trailing_client_algo_id: string | null;
    progressive_sl_order_id: string | null;
    progressive_sl_client_algo_id: string | null;
    exit_client_order_id: string | null;
    created_at: string | null;
    closed_at: string | null;
  }>(
    `SELECT id::TEXT, user_id, symbol, side, execution_status, reconciliation_status,
            quantity::TEXT, entry_price::TEXT, actual_fill_price::TEXT, exit_fill_price::TEXT,
            binance_order_id, client_order_id, sl_order_id, tp_order_id, trailing_order_id,
            exit_order_id, sl_client_algo_id, tp_client_algo_id, trailing_client_algo_id,
            progressive_sl_order_id, progressive_sl_client_algo_id, exit_client_order_id,
            created_at::TEXT, closed_at::TEXT
       FROM public.trade_executions
      WHERE exchange = 'BINANCE' AND environment = 'DEMO'
        AND (
          (execution_status IN ('CLOSED', 'FAILED', 'PROTECTION_FAILED')
            AND COALESCE(reconciliation_status, 'PENDING') <> 'RECONCILED')
          OR execution_status IN ('ENTRY_FILLED', 'PROTECTED')
        )
      ORDER BY id DESC
      LIMIT 5000`,
  );

  const pending: TradeExecutionAuditInput[] = [];
  const openPositions: TradeExecutionAuditInput[] = [];

  for (const r of res.rows) {
    const item: TradeExecutionAuditInput = {
      id: r.id,
      userId: r.user_id,
      provider: 'BINANCE',
      environment: 'DEMO',
      symbol: r.symbol,
      side: r.side,
      executionStatus: r.execution_status,
      reconciliationStatus: r.reconciliation_status,
      quantity: r.quantity,
      entryPrice: r.entry_price,
      actualFillPrice: r.actual_fill_price,
      exitFillPrice: r.exit_fill_price,
      binanceOrderId: r.binance_order_id,
      clientOrderId: r.client_order_id,
      slOrderId: r.sl_order_id,
      tpOrderId: r.tp_order_id,
      trailingOrderId: r.trailing_order_id,
      exitOrderId: r.exit_order_id,
      slClientAlgoId: r.sl_client_algo_id,
      tpClientAlgoId: r.tp_client_algo_id,
      trailingClientAlgoId: r.trailing_client_algo_id,
      progressiveSlOrderId: r.progressive_sl_order_id,
      progressiveSlClientAlgoId: r.progressive_sl_client_algo_id,
      exitClientOrderId: r.exit_client_order_id,
      createdAt: r.created_at,
      closedAt: r.closed_at,
    };
    if (r.execution_status === 'ENTRY_FILLED' || r.execution_status === 'PROTECTED') {
      openPositions.push(item);
    } else {
      pending.push(item);
    }
  }

  return { pending, openPositions };
}

async function loadSymbolRangesForAdmin(adminId: number): Promise<
  Array<{ symbol: string; startTime: number; endTime: number }>
> {
  const res = await query<{
    symbol: string;
    min_time: string;
    max_time: string;
  }>(
    `SELECT symbol,
            MIN(created_at)::TEXT AS min_time,
            MAX(
              CASE
                WHEN execution_status IN ('ENTRY_FILLED', 'PROTECTED', 'PROTECTION_FAILED')
                  THEN COALESCE(closed_at, NOW())
                WHEN execution_status = 'CLOSED'
                  THEN COALESCE(closed_at, created_at + INTERVAL '24 hours')
                ELSE created_at + INTERVAL '1 hour'
              END
            )::TEXT AS max_time
       FROM public.trade_executions
      WHERE user_id = $1
        AND exchange = 'BINANCE'
        AND environment = 'DEMO'
        AND (
          (execution_status IN ('CLOSED', 'FAILED', 'PROTECTION_FAILED')
            AND COALESCE(reconciliation_status, 'PENDING') <> 'RECONCILED')
          OR execution_status IN ('ENTRY_FILLED', 'PROTECTED')
        )
      GROUP BY symbol
      ORDER BY MAX(created_at) DESC`,
    [adminId],
  );

  const now = Date.now();
  return res.rows.map((r) => {
    const parsedStart = Date.parse(r.min_time);
    const parsedEnd = Date.parse(r.max_time);
    const endTime = Number.isFinite(parsedEnd) ? Math.min(now, parsedEnd + 300_000) : now;
    const startTime = Number.isFinite(parsedStart)
      ? Math.min(endTime, parsedStart - 120_000)
      : endTime - 86_400_000;
    return {
      symbol: r.symbol,
      startTime,
      endTime,
    };
  });
}

function createSignedBinanceAdapter(
  apiKey: string,
  apiSecret: string,
  signal: AbortSignal,
): {
  adapter: BinanceAlgoAdapter;
  createOptionalAdapter: () => BinanceAlgoAdapter;
  getRequestsMade: () => number;
} {
  const base = 'https://demo-fapi.binance.com';
  const headers = { 'X-MBX-APIKEY': apiKey, Accept: 'application/json' };
  let transport = createApprovedDemoReadTransport('BINANCE', signal);
  let requestsMade = 0;

  const makeRequest = (freshTransport: boolean): BinanceAlgoAdapter['request'] => {
    return async <T>(
      _method: 'GET' | 'POST' | 'DELETE',
      path: string,
      parameters: Record<string, string> = {},
    ): Promise<T> => {
      if (_method !== 'GET') {
        throw new AdminDemoProviderSecurityError('Signed read adapter permits GET only.', 403);
      }
      const activeTransport = freshTransport
        ? createApprovedDemoReadTransport('BINANCE', signal)
        : transport;
      const url = signedBinanceUrl(base, path, apiSecret, parameters);
      requestsMade += 1;
      try {
        return (await readJson(activeTransport, url, headers)) as T;
      } catch (err) {
        // Because createApprovedDemoReadTransport aborts its internal stop signal on
        // HTTP errors (e.g. 429), refresh the main transport handle on error so
        // deterministic backoff retries can proceed within the batch request budget.
        if (!freshTransport) {
          transport = createApprovedDemoReadTransport('BINANCE', signal);
        }
        throw err;
      }
    };
  };

  return {
    adapter: { request: makeRequest(false) },
    createOptionalAdapter: () => ({ request: makeRequest(true) }),
    getRequestsMade: () => requestsMade,
  };
}

async function getStoredAuditJob(settingsKey: string): Promise<StoredAuditJobState | null> {
  const res = await query<{ value_json: StoredAuditJobState }>(
    `SELECT value_json FROM public.app_settings WHERE key = $1 LIMIT 1`,
    [settingsKey],
  ).catch(() => ({ rows: [] as Array<{ value_json: StoredAuditJobState }> }));
  return res.rows[0]?.value_json ?? null;
}

async function saveStoredAuditJob(settingsKey: string, state: StoredAuditJobState): Promise<void> {
  await query(
    `INSERT INTO public.app_settings (key, value_json, updated_at)
     VALUES ($1, $2::jsonb, NOW())
     ON CONFLICT (key) DO UPDATE
       SET value_json = EXCLUDED.value_json, updated_at = NOW()`,
    [settingsKey, JSON.stringify(state)],
  );
}

async function acquireAuditJobLock(input: {
  settingsKey: string;
  approvalSha: string;
  approvalUntil: string;
  jobId?: string;
  lock: AuditSingleFlightLock;
}): Promise<StoredAuditJobState | null> {
  const res = await query<{ value_json: StoredAuditJobState }>(
    `UPDATE public.app_settings
        SET value_json = jsonb_set(value_json, '{singleFlightLock}', $2::jsonb, true),
            updated_at = NOW()
      WHERE key = $1
        AND value_json->>'status' = 'IN_PROGRESS'
        AND value_json->>'approvalSha' = $3
        AND value_json->>'approvalUntil' = $4
        AND ($5::text IS NULL OR value_json->>'jobId' = $5::text)
        AND (
          value_json->'singleFlightLock' IS NULL
          OR value_json->'singleFlightLock' = 'null'::jsonb
          OR (value_json->'singleFlightLock'->>'expiresAt')::timestamptz < NOW()
        )
      RETURNING value_json`,
    [
      input.settingsKey,
      JSON.stringify(input.lock),
      input.approvalSha,
      input.approvalUntil,
      input.jobId ?? null,
    ],
  );
  return res.rows[0]?.value_json ?? null;
}

async function releaseAuditJobLock(settingsKey: string, lockToken: string): Promise<void> {
  await query(
    `UPDATE public.app_settings
        SET value_json = jsonb_set(value_json, '{singleFlightLock}', 'null'::jsonb, true),
            updated_at = NOW()
      WHERE key = $1
        AND value_json->'singleFlightLock'->>'lockToken' = $2`,
    [settingsKey, lockToken],
  ).catch(() => undefined);
}

function buildAuditPreviewFromJob(input: {
  job: StoredAuditJobState;
  adminId: number;
  pending: TradeExecutionAuditInput[];
  openPositions: TradeExecutionAuditInput[];
}): ReconciliationPreview {
  const evidenceByAccountSymbol = new Map<string, SymbolExchangeEvidence>();
  const adminAccount = accountScopeKey(input.adminId, 'BINANCE', 'DEMO');

  for (const cp of input.job.symbolCheckpoints) {
    if (cp.stage !== 'DONE') continue;
    evidenceByAccountSymbol.set(`${adminAccount}:${cp.symbol}`, {
      account: adminAccount,
      symbol: cp.symbol,
      available: true,
      fills: cp.fills,
      income: cp.income,
      orderHistory: cp.orderHistory,
      openOrders: cp.openOrders,
      openAlgoOrders: cp.openAlgoOrders,
      allAlgoOrders: cp.allAlgoOrders,
      openAlgoSupported: cp.openAlgoSupported,
      allAlgoSupported: cp.allAlgoSupported,
      warnings: cp.warnings,
    });
  }

  const openPositionsByAccount = new Map<string, NormalizedPositionRisk[]>();
  openPositionsByAccount.set(adminAccount, input.job.normalizedPositions);

  const matchedRecords = matchExecutionsWithExchangeEvidence({
    executions: input.pending,
    evidenceByAccountSymbol,
    openPositionsByAccount,
  });

  const openPosSummaries = input.openPositions.map((op) => {
    const account = accountScopeKey(op.userId, 'BINANCE', 'DEMO');
    const liveMatch =
      account === adminAccount &&
      input.job.normalizedPositions.some((p) => p.symbol === op.symbol && p.positionAmt !== 0);
    return {
      recordId: op.id,
      account,
      symbol: op.symbol,
      executionStatus: op.executionStatus,
      quantity: op.quantity != null ? Number(op.quantity) : null,
      entryPrice: op.actualFillPrice != null ? Number(op.actualFillPrice) : op.entryPrice != null ? Number(op.entryPrice) : null,
      confirmedOpenOnExchange: account === adminAccount ? liveMatch : null,
    };
  });

  return buildReconciliationPreview({
    records: matchedRecords,
    environment: 'DEMO',
    bucketTotalsInDb: {
      CLOSED_PENDING: input.job.dbCounts.closedPending,
      FAILED_PENDING: input.job.dbCounts.failedPending,
      PROTECTION_FAILED_PENDING: input.job.dbCounts.protectionFailedPending,
    },
    openPositions: openPosSummaries,
  });
}

function parseAuditPostRequest(
  request: NextRequest,
  rawBody: string,
): {
  mode: 'CLASSIC_SNAPSHOT' | AuditAction;
  jobId?: string;
  expectedBatchSeq?: number;
  maxRequests: number;
  resumePrior: boolean;
} {
  const searchParams = getSearchParams(request);
  const queryMode = searchParams.get('mode');
  const queryJobId = searchParams.get('jobId') ?? undefined;
  const queryMaxReq = searchParams.get('maxRequests');
  const queryResumePrior = searchParams.get('resumePrior') === '1' || searchParams.get('resumePrior') === 'true';

  if (rawBody.trim() === '') {
    if (!queryMode) {
      return { mode: 'CLASSIC_SNAPSHOT', maxRequests: 4, resumePrior: false };
    }
    if (queryMode === 'audit-start') {
      const parsedMax = queryMaxReq ? Number(queryMaxReq) : DEFAULT_BATCH_REQUEST_BUDGET;
      return {
        mode: 'START_HISTORICAL_AUDIT',
        maxRequests: Number.isFinite(parsedMax)
          ? Math.max(4, Math.min(Math.floor(parsedMax), MAX_BATCH_REQUEST_BUDGET))
          : DEFAULT_BATCH_REQUEST_BUDGET,
        resumePrior: queryResumePrior,
      };
    }
    if (queryMode === 'audit-resume') {
      const parsedMax = queryMaxReq ? Number(queryMaxReq) : DEFAULT_BATCH_REQUEST_BUDGET;
      return {
        mode: 'RESUME_HISTORICAL_AUDIT',
        jobId: queryJobId,
        maxRequests: Number.isFinite(parsedMax)
          ? Math.max(1, Math.min(Math.floor(parsedMax), MAX_BATCH_REQUEST_BUDGET))
          : DEFAULT_BATCH_REQUEST_BUDGET,
        resumePrior: false,
      };
    }
    throw new AdminDemoRequestValidationError('Invalid Demo read mode.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw new AdminDemoRequestValidationError('Use an empty Demo read request.');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AdminDemoRequestValidationError('Use an empty Demo read request.');
  }

  const obj = parsed as Record<string, unknown>;
  const action = obj.action;
  if (action !== 'START_HISTORICAL_AUDIT' && action !== 'RESUME_HISTORICAL_AUDIT') {
    throw new AdminDemoRequestValidationError('Use an empty Demo read request.');
  }
  if (obj.jobId !== undefined && (typeof obj.jobId !== 'string' || obj.jobId.trim() === '')) {
    throw new AdminDemoRequestValidationError('Invalid historical audit jobId.');
  }
  if (
    obj.expectedBatchSeq !== undefined &&
    (typeof obj.expectedBatchSeq !== 'number' || !Number.isSafeInteger(obj.expectedBatchSeq) || obj.expectedBatchSeq < 0)
  ) {
    throw new AdminDemoRequestValidationError('Invalid expectedBatchSeq.');
  }
  const maxReqRaw = obj.maxRequests ?? (queryMaxReq ? Number(queryMaxReq) : DEFAULT_BATCH_REQUEST_BUDGET);
  const maxReq = typeof maxReqRaw === 'number' && Number.isFinite(maxReqRaw)
    ? Math.max(action === 'START_HISTORICAL_AUDIT' ? 4 : 1, Math.min(Math.floor(maxReqRaw), MAX_BATCH_REQUEST_BUDGET))
    : DEFAULT_BATCH_REQUEST_BUDGET;

  return {
    mode: action,
    jobId: typeof obj.jobId === 'string' ? obj.jobId.trim() : queryJobId,
    expectedBatchSeq: typeof obj.expectedBatchSeq === 'number' ? obj.expectedBatchSeq : undefined,
    maxRequests: maxReq,
    resumePrior: obj.resumePrior === true || queryResumePrior,
  };
}

export async function GET(request: NextRequest, { params }: AdminDemoRouteContext) {
  return withAdmin(async (admin) => {
    const { provider } = await resolveProvider(
      request,
      (await params).provider,
      undefined,
      ['environment', 'mode', 'jobId'],
    );
    if (!supportsApprovedDemoRead(provider)) return { state: 'UNSUPPORTED', enabled: false };
    const window = approval(request, provider, admin.id);
    if (!window || !isCredentialEncryptionConfigured()) {
      return { state: 'APPROVAL_REQUIRED', enabled: false };
    }
    const key = claimKey({ sha: window.sha, provider, adminId: admin.id, until: window.until });
    const claim = await getClaim(key);
    const searchParams = getSearchParams(request);
    const wantsAuditStatus = searchParams.get('mode') === 'audit-status' || Boolean(searchParams.get('jobId'));

    if (wantsAuditStatus) {
      const settingsKey = auditJobSettingsKey({ sha: window.sha, provider, adminId: admin.id });
      const job = await getStoredAuditJob(settingsKey);
      const completedSymbols = job ? job.symbolCheckpoints.filter((s) => s.stage === 'DONE').length : 0;
      const totalSymbols = job ? job.symbolCheckpoints.length : 0;
      return {
        state: claim?.result_status === 'AUDIT_IN_PROGRESS'
          ? 'AUDIT_IN_PROGRESS'
          : claim
            ? 'CLAIM_ALREADY_CONSUMED'
            : 'READY',
        enabled: !claim,
        claimRequired: !claim,
        expiresAt: window.until,
        consumedAt: claim?.consumed_at ?? null,
        auditJob: job
          ? {
              jobId: job.jobId,
              status: job.status,
              nextBatchSeq: job.nextBatchSeq,
              completedSymbols,
              totalSymbols,
              remainingSymbols: totalSymbols - completedSymbols,
              dbCounts: job.dbCounts,
              previewSummary: job.previewSummary,
              updatedAt: job.updatedAt,
            }
          : null,
      };
    }

    if (claim) {
      if (claim.result_status === 'AUDIT_IN_PROGRESS') {
        return {
          state: 'AUDIT_IN_PROGRESS',
          enabled: false,
          claimRequired: false,
          consumedAt: claim.consumed_at,
          expiresAt: window.until,
          resumeSupported: true,
        };
      }
      return { state: 'CLAIM_ALREADY_CONSUMED', enabled: false, consumedAt: claim.consumed_at };
    }

    return { state: 'READY', enabled: true, claimRequired: true, expiresAt: window.until };
  });
}

export async function POST(request: NextRequest, { params }: AdminDemoRouteContext) {
  return withMutation(request, async (admin) => {
    const rawBody =
      typeof (request as unknown as { text?: () => Promise<string> }).text === 'function'
        ? await (request as unknown as { text: () => Promise<string> }).text()
        : String((request as unknown as { body?: unknown }).body ?? '');

    const { provider } = await resolveProvider(
      request,
      (await params).provider,
      undefined,
      ['environment', 'mode', 'jobId', 'maxRequests'],
    );
    const parsedReq = parseAuditPostRequest(request, rawBody);

    const window = approval(request, provider, admin.id);
    if (!supportsApprovedDemoRead(provider) || !window || !isCredentialEncryptionConfigured()) {
      throw new AdminDemoProviderSecurityError('This Demo read has no verified approval window.', 503);
    }
    if (provider !== 'BINANCE') {
      throw new AdminDemoProviderSecurityError(
        'Signed read execution is only implemented for Binance in this release.',
        503,
      );
    }

    const key = claimKey({ sha: window.sha, provider, adminId: admin.id, until: window.until });

    if (parsedReq.mode === 'CLASSIC_SNAPSHOT') {
      let claim: ClaimRow | null;
      try {
        claim = await consumeClaim({
          key,
          provider,
          adminId: admin.id,
          sha: window.sha,
          until: window.until,
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (msg.includes('admin_demo_read_claims') && (msg.includes('does not exist') || msg.includes('relation'))) {
          throw new AdminDemoProviderSecurityError(
            'Durable read-claim storage is unavailable. Apply the Staging migration before signed reads.',
            503,
          );
        }
        throw error;
      }
      if (!claim) {
        const existing = await getClaim(key);
        if (existing) throw new AdminDemoProviderSecurityError('This approval claim was already consumed.', 409);
        throw new AdminDemoProviderSecurityError('A durable one-time approval claim could not be acquired.', 503);
      }

      const { apiKey, apiSecret } = await loadConfirmedBinanceDemoCredentials(admin.id, provider);
      const transport = createApprovedDemoReadTransport('BINANCE', request.signal);
      const base = 'https://demo-fapi.binance.com';
      const headers = { 'X-MBX-APIKEY': apiKey, Accept: 'application/json' };

      const accountRaw = await readJson(transport, signedBinanceUrl(base, '/fapi/v3/account', apiSecret), headers);
      const positionsRaw = await readJson(transport, signedBinanceUrl(base, '/fapi/v2/positionRisk', apiSecret), headers);
      const openOrdersRaw = await readJson(transport, signedBinanceUrl(base, '/fapi/v1/openOrders', apiSecret), headers);
      const openAlgoRaw = await readJson(
        transport,
        signedBinanceUrl(base, '/fapi/v1/openAlgoOrders', apiSecret),
        headers,
      ).catch((e) => ({ __error: String(e instanceof Error ? e.message : e) }));

      const live = summarizeLiveSnapshot({ accountRaw, positionsRaw, openOrdersRaw, openAlgoRaw });
      const summary = {
        provider,
        environment: 'DEMO',
        ...live,
        note: 'Read-only signed evidence. No order execution performed.',
      };

      await query(
        `UPDATE public.admin_demo_read_claims SET consumed_at = NOW(), result_status = 'COMPLETED', result_summary = $2::jsonb WHERE id = $1`,
        [claim.id, JSON.stringify({ counts: summary.counts, readAt: summary.readAt, provider })],
      ).catch(() => undefined);

      try {
        await query(
          `INSERT INTO public.admin_demo_exchange_audit_events
            (admin_user_id, admin_scope, provider, environment, event_type, event_status, detail)
           VALUES ($1,'ADMIN',$2,'DEMO','BALANCE_READ','COMPLETED',$3::jsonb)`,
          [admin.id, provider, JSON.stringify({ readAt: summary.readAt, counts: summary.counts, approvalSha: window.sha })],
        );
      } catch {
        /* audit best-effort */
      }

      return summary;
    }

    // Scoped resumable historical audit job (START_HISTORICAL_AUDIT | RESUME_HISTORICAL_AUDIT).
    const settingsKey = auditJobSettingsKey({ sha: window.sha, provider, adminId: admin.id });
    const lockToken = randomUUID();
    const lockObj: AuditSingleFlightLock = {
      lockToken,
      lockedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + AUDIT_LOCK_TTL_MS).toISOString(),
    };

    let job: StoredAuditJobState;
    let claimId: number;

    if (parsedReq.mode === 'START_HISTORICAL_AUDIT') {
      let claim: ClaimRow | null;
      try {
        claim = await consumeClaim({
          key,
          provider,
          adminId: admin.id,
          sha: window.sha,
          until: window.until,
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (msg.includes('admin_demo_read_claims') && (msg.includes('does not exist') || msg.includes('relation'))) {
          throw new AdminDemoProviderSecurityError(
            'Durable read-claim storage is unavailable. Apply the Staging migration before signed reads.',
            503,
          );
        }
        throw error;
      }
      if (!claim) {
        const existing = await getClaim(key);
        if (existing) throw new AdminDemoProviderSecurityError('This approval claim was already consumed.', 409);
        throw new AdminDemoProviderSecurityError('A durable one-time approval claim could not be acquired.', 503);
      }
      claimId = claim.id;

      const dbCounts = await fetchDynamicDbCounts();
      const symbolRanges = await loadSymbolRangesForAdmin(admin.id);
      const adminAccount = accountScopeKey(admin.id, provider, 'DEMO');
      const nowIso = new Date().toISOString();

      const carriedBySymbol = new Map<string, SymbolEvidenceCheckpoint>();
      if (parsedReq.resumePrior) {
        const priorRes = await query<{ value_json: StoredAuditJobState }>(
          `SELECT value_json
             FROM public.app_settings
            WHERE key LIKE $1
            ORDER BY updated_at DESC
            LIMIT 1`,
          [`admin_demo_audit_job:%:${provider}:${admin.id}`],
        ).catch(() => ({ rows: [] as Array<{ value_json: StoredAuditJobState }> }));
        const priorJob = priorRes.rows[0]?.value_json;
        if (priorJob && Array.isArray(priorJob.symbolCheckpoints)) {
          for (const cp of priorJob.symbolCheckpoints) {
            if (cp && cp.stage === 'DONE' && cp.account === adminAccount) {
              carriedBySymbol.set(cp.symbol, cp);
            }
          }
        }
      }

      job = {
        jobId: randomUUID(),
        claimId: claim.id,
        claimKey: key,
        provider,
        environment: 'DEMO',
        adminUserId: admin.id,
        approvalSha: window.sha,
        approvalUntil: window.until,
        status: 'IN_PROGRESS',
        createdAt: nowIso,
        updatedAt: nowIso,
        nextBatchSeq: 0,
        singleFlightLock: lockObj,
        dbCounts,
        liveSnapshot: null,
        normalizedPositions: [],
        symbolCheckpoints: symbolRanges.map((sr) => {
          const carried = carriedBySymbol.get(sr.symbol);
          if (
            carried &&
            carried.startTime <= sr.startTime &&
            carried.endTime >= sr.endTime
          ) {
            return carried;
          }
          return createSymbolEvidenceCheckpoint({
            account: adminAccount,
            symbol: sr.symbol,
            startTime: sr.startTime,
            endTime: sr.endTime,
          });
        }),
        previewSummary: null,
      };

      await saveStoredAuditJob(settingsKey, job);
      await query(
        `UPDATE public.admin_demo_read_claims
            SET result_status = 'AUDIT_IN_PROGRESS',
                result_summary = $2::jsonb
          WHERE id = $1`,
        [claim.id, JSON.stringify({ jobId: job.jobId, provider, dbCounts })],
      ).catch(() => undefined);
    } else {
      const existingClaim = await getClaim(key);
      if (!existingClaim) {
        throw new AdminDemoProviderSecurityError(
          'No active historical audit claim exists for this approval window.',
          409,
        );
      }
      if (existingClaim.result_status !== 'AUDIT_IN_PROGRESS') {
        throw new AdminDemoProviderSecurityError('This approval claim was already consumed.', 409);
      }
      claimId = existingClaim.id;

      const acquired = await acquireAuditJobLock({
        settingsKey,
        approvalSha: window.sha,
        approvalUntil: window.until,
        jobId: parsedReq.jobId,
        lock: lockObj,
      });
      if (!acquired) {
        throw new AdminDemoProviderSecurityError(
          'Historical audit batch is already in progress, completed, or invalid for this scope.',
          409,
        );
      }
      job = acquired;

      if (
        job.adminUserId !== admin.id ||
        job.provider !== provider ||
        job.claimKey !== key
      ) {
        await releaseAuditJobLock(settingsKey, lockToken);
        throw new AdminDemoProviderSecurityError('Audit job scope mismatch.', 403);
      }
      if (
        parsedReq.expectedBatchSeq !== undefined &&
        parsedReq.expectedBatchSeq !== job.nextBatchSeq
      ) {
        await releaseAuditJobLock(settingsKey, lockToken);
        throw new AdminDemoProviderSecurityError('Audit batch sequence mismatch or replay rejected.', 409);
      }
    }

    let lockReleased = false;
    try {
      const { apiKey, apiSecret } = await loadConfirmedBinanceDemoCredentials(admin.id, provider);
      const { adapter, createOptionalAdapter, getRequestsMade } = createSignedBinanceAdapter(
        apiKey,
        apiSecret,
        request.signal,
      );

      // Refresh DB counts dynamically before processing this batch.
      job.dbCounts = await fetchDynamicDbCounts();
      let budgetLeft = parsedReq.maxRequests;
      let rateLimitRetries = 0;

      // Batch 0 fetches live account, positions, openOrders, openAlgoOrders.
      if (!job.liveSnapshot && budgetLeft >= 3) {
        const accountRaw = await adapter.request('GET', '/fapi/v3/account');
        const positionsRaw = await adapter.request('GET', '/fapi/v2/positionRisk');
        const openOrdersRaw = await adapter.request('GET', '/fapi/v1/openOrders');
        budgetLeft -= 3;

        let openAlgoRaw: unknown = { __error: 'skipped_budget' };
        if (budgetLeft >= 1) {
          budgetLeft -= 1;
          openAlgoRaw = await createOptionalAdapter()
            .request('GET', '/fapi/v1/openAlgoOrders')
            .catch((e) => ({ __error: String(e instanceof Error ? e.message : e) }));
        }

        job.liveSnapshot = summarizeLiveSnapshot({
          accountRaw,
          positionsRaw,
          openOrdersRaw,
          openAlgoRaw,
        });
        job.normalizedPositions = normalizePositionRisks(
          Array.isArray(positionsRaw) ? positionsRaw : [],
        );

        // Ensure any live open position symbol is also audited.
        const adminAccount = accountScopeKey(admin.id, provider, 'DEMO');
        const existingSymbols = new Set(job.symbolCheckpoints.map((s) => s.symbol));
        const now = Date.now();
        for (const pos of job.normalizedPositions) {
          if (!existingSymbols.has(pos.symbol)) {
            existingSymbols.add(pos.symbol);
            job.symbolCheckpoints.push(
              createSymbolEvidenceCheckpoint({
                account: adminAccount,
                symbol: pos.symbol,
                startTime: now - 86_400_000,
                endTime: now,
              }),
            );
          }
        }
      }

      // Process incomplete symbols within remaining bounded request budget.
      for (let i = 0; i < job.symbolCheckpoints.length && budgetLeft > 0; i += 1) {
        const cp = job.symbolCheckpoints[i]!;
        if (cp.stage === 'DONE') continue;
        const step = await collectSymbolEvidenceBatch({
          adapter,
          optionalAdapter: createOptionalAdapter,
          checkpoint: cp,
          maxRequests: budgetLeft,
          historyOptions: {
            maxRetries: 2,
            baseBackoffMs: 250,
            maxBackoffMs: 2000,
          },
        });
        job.symbolCheckpoints[i] = step.checkpoint;
        budgetLeft = Math.max(0, budgetLeft - step.requestsUsed);
        rateLimitRetries += step.rateLimitRetries;
        if (!step.completed) break;
      }

      const completedSymbols = job.symbolCheckpoints.filter((s) => s.stage === 'DONE').length;
      const totalSymbols = job.symbolCheckpoints.length;
      const allCompleted = completedSymbols === totalSymbols;
      const executedBatchSeq = job.nextBatchSeq;
      const shouldMaterializePreview = allCompleted || executedBatchSeq === 0 || executedBatchSeq % 10 === 0;

      let preview: ReconciliationPreview | null = null;
      if (shouldMaterializePreview) {
        const { pending, openPositions } = await loadPendingExecutionsForAudit();
        preview = buildAuditPreviewFromJob({
          job,
          adminId: admin.id,
          pending,
          openPositions,
        });
        job.previewSummary = {
          generatedAt: preview.generatedAt,
          totalRecords: preview.totalRecords,
          counts: preview.counts,
          buckets: preview.buckets,
          openPositionsCount: openPositions.length,
        };
      }

      job.nextBatchSeq += 1;
      job.updatedAt = new Date().toISOString();
      job.status = allCompleted ? 'COMPLETED' : 'IN_PROGRESS';
      job.singleFlightLock = null;

      await saveStoredAuditJob(settingsKey, job);
      lockReleased = true;

      // Persist read-only preview snapshot in app_settings for /reconciliation-preview consumption.
      if (preview) {
        await query(
          `INSERT INTO public.app_settings (key, value_json, updated_at)
           VALUES ($1, $2::jsonb, NOW())
           ON CONFLICT (key) DO UPDATE
             SET value_json = EXCLUDED.value_json, updated_at = NOW()`,
          [
            latestAuditPreviewKey(provider, 'DEMO'),
            JSON.stringify({
              jobId: job.jobId,
              approvalSha: window.sha,
              status: job.status,
              adminUserId: admin.id,
              dbCounts: job.dbCounts,
              preview,
              updatedAt: job.updatedAt,
            }),
          ],
        ).catch(() => undefined);
      }

      if (allCompleted && preview) {
        await query(
          `UPDATE public.admin_demo_read_claims
              SET consumed_at = NOW(),
                  result_status = 'COMPLETED',
                  result_summary = $2::jsonb
            WHERE id = $1`,
          [
            claimId,
            JSON.stringify({
              jobId: job.jobId,
              provider,
              status: 'COMPLETED',
              dbCounts: job.dbCounts,
              previewCounts: preview.counts,
              readAt: job.updatedAt,
            }),
          ],
        ).catch(() => undefined);

        try {
          await query(
            `INSERT INTO public.admin_demo_exchange_audit_events
              (admin_user_id, admin_scope, provider, environment, event_type, event_status, detail)
             VALUES ($1,'ADMIN',$2,'DEMO','HISTORICAL_AUDIT_READ','COMPLETED',$3::jsonb)`,
            [
              admin.id,
              provider,
              JSON.stringify({
                jobId: job.jobId,
                approvalSha: window.sha,
                completedSymbols,
                totalSymbols,
                previewCounts: preview.counts,
                dbCounts: job.dbCounts,
              }),
            ],
          );
        } catch {
          /* audit best-effort */
        }
      }

      return {
        provider,
        environment: 'DEMO',
        readOnly: true,
        writesPerformed: 0,
        requiresSeparateApprovalForWrites: true,
        jobId: job.jobId,
        claimId,
        status: job.status,
        batchSeq: executedBatchSeq,
        nextBatchSeq: job.nextBatchSeq,
        requestsUsed: getRequestsMade(),
        rateLimitRetries,
        completedSymbols,
        totalSymbols,
        remainingSymbols: totalSymbols - completedSymbols,
        dbCounts: job.dbCounts,
        liveSnapshot: executedBatchSeq === 0 || allCompleted ? job.liveSnapshot : null,
        previewSummary: job.previewSummary,
        ...(preview ? { preview } : {}),
        note: 'Read-only signed historical audit. Zero financial writes performed.',
      };
    } finally {
      if (!lockReleased) {
        await releaseAuditJobLock(settingsKey, lockToken);
      }
    }
  });
}
