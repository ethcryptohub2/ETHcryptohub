// Read-only reconciliation PREVIEW and historical evidence matcher.
//
// Generates verified / unmatched / ambiguous / unavailable classifications with
// exact account-specific evidence across CLOSED/PENDING, FAILED/PENDING, and
// PROTECTION_FAILED/PENDING buckets while keeping open positions separate.
// PERFORMS NO FINANCIAL WRITES. Actual database corrections require separate
// owner approval and go through the locked lib/trade-performance-reconciliation
// path (which remains hard-locked + requires SMARTEXIT_DEMO_REPORTING_WRITES_APPROVED).

import {
  fetchBoundedHistory,
  fetchBoundedHistoryBatch,
  type BoundedHistoryCursor,
  type BoundedHistoryOptions,
} from './bounded-history';
import type { BinanceAlgoAdapter } from './binance-algo-orders';

export type ReconciliationClass = 'verified' | 'unmatched' | 'ambiguous' | 'unavailable';

export type AuditBucket =
  | 'CLOSED_PENDING'
  | 'FAILED_PENDING'
  | 'PROTECTION_FAILED_PENDING';

export type PreviewEvidence = {
  account: string | null; // exact account-specific scope (user:id:provider:environment)
  symbol?: string | null;
  executionStatus?: string | null;
  auditBucket?: AuditBucket | null;
  exchangeOrderId?: string | null;
  clientOrderId?: string | null;
  algoId?: string | null;
  clientAlgoId?: string | null;
  verifiedEntryQty?: number | null;
  verifiedExitQty?: number | null;
  entryPrice?: number | null;
  exitPrice?: number | null;
  grossRealizedPnl?: number | null;
  commission?: number | null;
  fundingFee?: number | null;
  netRealizedPnl?: number | null;
  currency?: string | null;
  exitReason?: string | null;
  confirmedOpenOnExchange?: boolean | null;
  partialFillCount?: number | null;
  partialExitCount?: number | null;
  sources?: string[];
  note?: string | null;
};

export type ReconciliationPreviewRecord = {
  recordId: string;
  classification: ReconciliationClass;
  reason: string;
  evidence: PreviewEvidence;
};

export type BucketSummary = {
  totalInDb: number;
  auditedCount: number;
  counts: Record<ReconciliationClass, number>;
};

export type OpenPositionSummary = {
  recordId: string;
  account: string;
  symbol: string;
  executionStatus: string;
  quantity: number | null;
  entryPrice: number | null;
  confirmedOpenOnExchange: boolean | null;
};

export type ReconciliationPreview = {
  environment: 'DEMO' | 'LIVE';
  readOnly: true;
  writesPerformed: 0;
  generatedAt: string;
  totalRecords: number;
  counts: Record<ReconciliationClass, number>;
  // Closed-pending reconciliation rows remain intact; open positions are separate.
  openPositionsExcluded: true;
  openPositionsCount?: number;
  openPositions?: OpenPositionSummary[];
  buckets?: Record<AuditBucket, BucketSummary>;
  records: ReconciliationPreviewRecord[];
  requiresSeparateApprovalForWrites: true;
};

export type NormalizedUserTrade = {
  id: string;
  orderId: string;
  symbol: string;
  side: 'BUY' | 'SELL';
  price: number;
  qty: number;
  realizedPnl: number;
  commission: number;
  commissionAsset: string;
  time: number;
};

export type NormalizedIncomeRecord = {
  tranId: string;
  symbol: string;
  incomeType: string;
  income: number;
  asset: string;
  time: number;
  tradeId: string | null;
};

export type NormalizedOrderRecord = {
  orderId: string;
  clientOrderId: string | null;
  symbol: string;
  side: 'BUY' | 'SELL' | null;
  type: string | null;
  status: string | null;
  origQty: number | null;
  executedQty: number | null;
  avgPrice: number | null;
  stopPrice: number | null;
  reduceOnly: boolean | null;
  closePosition: boolean | null;
  time: number | null;
  updateTime: number | null;
};

export type NormalizedAlgoOrderRecord = {
  algoId: string;
  clientAlgoId: string | null;
  actualOrderId: string | null;
  symbol: string;
  side: 'BUY' | 'SELL' | null;
  orderType: string | null;
  algoStatus: string | null;
  triggerPrice: number | null;
  activatePrice: number | null;
  callbackRate: number | null;
  quantity: number | null;
  reduceOnly: boolean | null;
  closePosition: boolean | null;
  createTime: number | null;
  updateTime: number | null;
};

export type NormalizedPositionRisk = {
  symbol: string;
  positionAmt: number;
  entryPrice: number;
  markPrice: number;
  unRealizedProfit: number;
  positionSide: string | null;
};

export type SymbolExchangeEvidence = {
  account: string;
  symbol: string;
  available: boolean;
  fills: unknown[];
  income: unknown[];
  orderHistory: unknown[];
  openOrders?: unknown[];
  openAlgoOrders?: unknown[];
  allAlgoOrders?: unknown[];
  openAlgoSupported?: boolean;
  allAlgoSupported?: boolean;
  warnings?: string[];
  error?: string;
};

export type TradeExecutionAuditInput = {
  id: string;
  userId: number | string;
  provider?: string | null;
  environment?: 'DEMO' | 'LIVE' | string | null;
  symbol: string;
  side: 'LONG' | 'SHORT' | string;
  executionStatus: string;
  reconciliationStatus?: string | null;
  quantity?: number | string | null;
  entryPrice?: number | string | null;
  actualFillPrice?: number | string | null;
  exitFillPrice?: number | string | null;
  binanceOrderId?: string | null;
  clientOrderId?: string | null;
  slOrderId?: string | null;
  tpOrderId?: string | null;
  trailingOrderId?: string | null;
  exitOrderId?: string | null;
  slClientAlgoId?: string | null;
  tpClientAlgoId?: string | null;
  trailingClientAlgoId?: string | null;
  progressiveSlOrderId?: string | null;
  progressiveSlClientAlgoId?: string | null;
  exitClientOrderId?: string | null;
  createdAt?: string | null;
  closedAt?: string | null;
};

export type SymbolEvidenceCollectionStage =
  | 'USER_TRADES'
  | 'INCOME'
  | 'ALL_ORDERS'
  | 'OPEN_ORDERS'
  | 'OPEN_ALGO_ORDERS'
  | 'ALL_ALGO_ORDERS'
  | 'DONE';

export type SymbolEvidenceCheckpoint = {
  account: string;
  symbol: string;
  startTime: number;
  endTime: number;
  stage: SymbolEvidenceCollectionStage;
  paginationCursor: BoundedHistoryCursor | null;
  fills: unknown[];
  income: unknown[];
  orderHistory: unknown[];
  openOrders: unknown[];
  openAlgoOrders: unknown[];
  allAlgoOrders: unknown[];
  openAlgoSupported: boolean;
  allAlgoSupported: boolean;
  warnings: string[];
  requestsUsed: number;
  rateLimitRetries: number;
};

function isFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function toFiniteNumber(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function toNullableBool(v: unknown): boolean | null {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') {
    const lower = v.trim().toLowerCase();
    if (lower === 'true') return true;
    if (lower === 'false') return false;
  }
  return null;
}

function asNonEmptyString(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
}

function isPositiveExchangeId(v: unknown): boolean {
  const s = asNonEmptyString(v);
  return s !== null && /^[1-9]\d*$/.test(s);
}

export function resolveAuditBucket(executionStatus: string | null | undefined): AuditBucket | null {
  if (executionStatus === 'CLOSED') return 'CLOSED_PENDING';
  if (executionStatus === 'FAILED') return 'FAILED_PENDING';
  if (executionStatus === 'PROTECTION_FAILED') return 'PROTECTION_FAILED_PENDING';
  return null;
}

// Strict fail-closed classification across CLOSED_PENDING, FAILED_PENDING,
// and PROTECTION_FAILED_PENDING records.
export function classifyReconciliationRecord(input: {
  recordId: string;
  reconciliationStatus?: string | null;
  executionStatus?: string | null;
  auditBucket?: AuditBucket | null;
  account?: string | null;
  symbol?: string | null;
  exchangeOrderId?: string | null;
  clientOrderId?: string | null;
  algoId?: string | null;
  clientAlgoId?: string | null;
  verifiedEntryQty?: number | null;
  verifiedExitQty?: number | null;
  entryPrice?: number | null;
  exitPrice?: number | null;
  grossRealizedPnl?: number | null;
  commission?: number | null;
  fundingFee?: number | null;
  netRealizedPnl?: number | null;
  currency?: string | null;
  exitReason?: string | null;
  confirmedOpenOnExchange?: boolean | null;
  partialFillCount?: number | null;
  partialExitCount?: number | null;
  sources?: string[];
  note?: string | null;
  evidenceAvailable?: boolean; // can we see account-specific exchange evidence at all?
  exchangeVerified?: boolean;  // true when account-specific signed-read evidence was directly checked
  ambiguous?: boolean;         // conflicting identity / ownership / duplicate
  isClosed?: boolean;
}): ReconciliationPreviewRecord {
  const executionStatus = input.executionStatus ?? (input.isClosed === false ? 'PROTECTED' : 'CLOSED');
  const auditBucket = input.auditBucket ?? resolveAuditBucket(executionStatus);

  const baseEvidence: PreviewEvidence = {
    account: input.account ?? null,
    symbol: input.symbol ?? null,
    executionStatus,
    auditBucket,
    exchangeOrderId: input.exchangeOrderId ?? null,
    clientOrderId: input.clientOrderId ?? null,
    algoId: input.algoId ?? null,
    clientAlgoId: input.clientAlgoId ?? null,
    verifiedEntryQty: input.verifiedEntryQty ?? null,
    verifiedExitQty: input.verifiedExitQty ?? null,
    entryPrice: input.entryPrice ?? null,
    exitPrice: input.exitPrice ?? null,
    grossRealizedPnl: input.grossRealizedPnl ?? null,
    commission: input.commission ?? null,
    fundingFee: input.fundingFee ?? null,
    netRealizedPnl: input.netRealizedPnl ?? null,
    currency: input.currency ?? null,
    exitReason: input.exitReason ?? null,
    confirmedOpenOnExchange:
      executionStatus === 'FAILED' && input.evidenceAvailable === false
        ? false
        : (input.confirmedOpenOnExchange ?? null),
    partialFillCount: input.partialFillCount ?? null,
    partialExitCount: input.partialExitCount ?? null,
    sources: input.sources ?? [],
    note: input.note ?? null,
  };

  // No account-specific exchange evidence available at all.
  if (input.evidenceAvailable === false) {
    return {
      recordId: input.recordId,
      classification: 'unavailable',
      reason: 'account-specific exchange evidence unavailable',
      evidence: baseEvidence,
    };
  }

  // Conflicting identity / ownership / duplicate linkage -> fail closed.
  if (input.ambiguous) {
    return {
      recordId: input.recordId,
      classification: 'ambiguous',
      reason: input.note ?? 'conflicting identity/ownership or duplicate linkage',
      evidence: baseEvidence,
    };
  }

  // FAILED/PENDING audit: never classify failed executions as confirmed open positions without exchange evidence.
  if (executionStatus === 'FAILED') {
    const hasUnexpectedFills = isFiniteNum(input.verifiedEntryQty) && input.verifiedEntryQty > 0;
    if (input.confirmedOpenOnExchange === true || hasUnexpectedFills) {
      return {
        recordId: input.recordId,
        classification: 'ambiguous',
        reason: 'FAILED execution has unexpected exchange fills or active position',
        evidence: baseEvidence,
      };
    }
    if (input.exchangeVerified === true) {
      return {
        recordId: input.recordId,
        classification: 'verified',
        reason: 'exchange evidence confirms failed execution has no fills or open position',
        evidence: { ...baseEvidence, confirmedOpenOnExchange: false },
      };
    }
    return {
      recordId: input.recordId,
      classification: 'unmatched',
      reason: 'failed execution lacks verified exchange confirmation',
      evidence: { ...baseEvidence, confirmedOpenOnExchange: false },
    };
  }

  // PROTECTION_FAILED/PENDING audit: separate bucket, never assumed closed-verified without conflict check.
  if (executionStatus === 'PROTECTION_FAILED') {
    const hasExitFills = isFiniteNum(input.verifiedExitQty) && input.verifiedExitQty > 0;
    if (hasExitFills) {
      return {
        recordId: input.recordId,
        classification: 'ambiguous',
        reason: 'exchange shows exit fills while DB status remains PROTECTION_FAILED',
        evidence: baseEvidence,
      };
    }
    if (input.confirmedOpenOnExchange === true) {
      return {
        recordId: input.recordId,
        classification: 'unmatched',
        reason: 'open position confirmed on exchange with PROTECTION_FAILED status',
        evidence: baseEvidence,
      };
    }
    if (isFiniteNum(input.verifiedEntryQty) && input.verifiedEntryQty > 0) {
      return {
        recordId: input.recordId,
        classification: 'ambiguous',
        reason: 'PROTECTION_FAILED has entry fills on exchange but no active position',
        evidence: baseEvidence,
      };
    }
    return {
      recordId: input.recordId,
      classification: 'unmatched',
      reason: 'PROTECTION_FAILED record has no attributable exchange fills or open position',
      evidence: baseEvidence,
    };
  }

  const hasOrderIdentity = Boolean(
    input.exchangeOrderId || input.clientOrderId || input.algoId || input.clientAlgoId,
  );
  if (!hasOrderIdentity) {
    return {
      recordId: input.recordId,
      classification: 'unmatched',
      reason: 'no exchange order/algo identity to match',
      evidence: baseEvidence,
    };
  }

  // Currency must be exactly USDT for verified financials.
  if ((input.currency ?? 'USDT') !== 'USDT') {
    return {
      recordId: input.recordId,
      classification: 'ambiguous',
      reason: `non-USDT currency ${input.currency}`,
      evidence: baseEvidence,
    };
  }

  const entryQty = input.verifiedEntryQty ?? null;
  const exitQty = input.verifiedExitQty ?? null;

  // Unmatched: identity present but no attributable fills.
  if (!isFiniteNum(entryQty) || entryQty <= 0) {
    return {
      recordId: input.recordId,
      classification: 'unmatched',
      reason: 'no attributable entry fills',
      evidence: baseEvidence,
    };
  }

  if (input.isClosed !== false) {
    // Closed completeness: exact entry/exit qty match + finite exit + prices + commission + funding + net.
    const complete =
      isFiniteNum(exitQty) && exitQty > 0 &&
      Math.abs(exitQty - entryQty) <= Math.max(entryQty * 1e-9, 1e-12) &&
      isFiniteNum(input.entryPrice) && input.entryPrice > 0 &&
      isFiniteNum(input.exitPrice) && input.exitPrice > 0 &&
      isFiniteNum(input.grossRealizedPnl) &&
      isFiniteNum(input.commission) &&
      isFiniteNum(input.fundingFee) &&
      isFiniteNum(input.netRealizedPnl);
    if (!complete) {
      return {
        recordId: input.recordId,
        classification: 'unmatched',
        reason: 'closed record lacks complete exit/financial evidence',
        evidence: baseEvidence,
      };
    }
    // Net identity: net = gross - commission + funding (fail-closed on mismatch).
    const expectedNet = (input.grossRealizedPnl ?? 0) - (input.commission ?? 0) + (input.fundingFee ?? 0);
    if (Math.abs(expectedNet - (input.netRealizedPnl ?? NaN)) > 1e-6) {
      return {
        recordId: input.recordId,
        classification: 'ambiguous',
        reason: 'net P&L does not reconcile: net != gross - commission + funding',
        evidence: baseEvidence,
      };
    }
    const verified =
      input.exchangeVerified === true ||
      (input.reconciliationStatus ?? 'PENDING') === 'RECONCILED' ||
      input.reconciliationStatus === undefined ||
      input.reconciliationStatus === null;
    return {
      recordId: input.recordId,
      classification: verified ? 'verified' : 'unmatched',
      reason: verified
        ? 'exact account-specific exchange evidence; net reconciles'
        : 'complete evidence but not marked RECONCILED',
      evidence: baseEvidence,
    };
  }

  // Open position with entry fills + protection noted but not closed: not a verified closed record.
  return {
    recordId: input.recordId,
    classification: 'unmatched',
    reason: 'open position not a verified closed reconciliation',
    evidence: baseEvidence,
  };
}

export function buildReconciliationPreview(input: {
  records: Array<Parameters<typeof classifyReconciliationRecord>[0]>;
  environment?: 'DEMO' | 'LIVE';
  generatedAt?: string;
  bucketTotalsInDb?: Partial<Record<AuditBucket, number>>;
  openPositions?: OpenPositionSummary[];
}): ReconciliationPreview {
  const records = input.records.map((r) => classifyReconciliationRecord(r));
  const counts: Record<ReconciliationClass, number> = {
    verified: 0,
    unmatched: 0,
    ambiguous: 0,
    unavailable: 0,
  };
  const bucketMap: Record<AuditBucket, BucketSummary> = {
    CLOSED_PENDING: {
      totalInDb: input.bucketTotalsInDb?.CLOSED_PENDING ?? 0,
      auditedCount: 0,
      counts: { verified: 0, unmatched: 0, ambiguous: 0, unavailable: 0 },
    },
    FAILED_PENDING: {
      totalInDb: input.bucketTotalsInDb?.FAILED_PENDING ?? 0,
      auditedCount: 0,
      counts: { verified: 0, unmatched: 0, ambiguous: 0, unavailable: 0 },
    },
    PROTECTION_FAILED_PENDING: {
      totalInDb: input.bucketTotalsInDb?.PROTECTION_FAILED_PENDING ?? 0,
      auditedCount: 0,
      counts: { verified: 0, unmatched: 0, ambiguous: 0, unavailable: 0 },
    },
  };

  for (const r of records) {
    counts[r.classification] += 1;
    const bucket = r.evidence.auditBucket;
    if (bucket && bucketMap[bucket]) {
      bucketMap[bucket].auditedCount += 1;
      bucketMap[bucket].counts[r.classification] += 1;
    }
  }

  for (const key of Object.keys(bucketMap) as AuditBucket[]) {
    if (input.bucketTotalsInDb?.[key] === undefined) {
      bucketMap[key].totalInDb = bucketMap[key].auditedCount;
    }
  }

  const preview: ReconciliationPreview = {
    environment: input.environment ?? 'DEMO',
    readOnly: true,
    writesPerformed: 0,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    totalRecords: records.length,
    counts,
    openPositionsExcluded: true,
    records,
    requiresSeparateApprovalForWrites: true,
  };

  if (input.bucketTotalsInDb || records.some((r) => r.evidence.auditBucket != null)) {
    preview.buckets = bucketMap;
  }
  if (input.openPositions !== undefined) {
    preview.openPositionsCount = input.openPositions.length;
    preview.openPositions = input.openPositions;
  }

  return preview;
}

export function createSymbolEvidenceCheckpoint(input: {
  account: string;
  symbol: string;
  startTime: number;
  endTime: number;
}): SymbolEvidenceCheckpoint {
  return {
    account: input.account,
    symbol: input.symbol,
    startTime: input.startTime,
    endTime: input.endTime,
    stage: 'USER_TRADES',
    paginationCursor: null,
    fills: [],
    income: [],
    orderHistory: [],
    openOrders: [],
    openAlgoOrders: [],
    allAlgoOrders: [],
    openAlgoSupported: true,
    allAlgoSupported: true,
    warnings: [],
    requestsUsed: 0,
    rateLimitRetries: 0,
  };
}

function cloneCheckpoint(cp: SymbolEvidenceCheckpoint): SymbolEvidenceCheckpoint {
  return {
    ...cp,
    paginationCursor: cp.paginationCursor
      ? {
          ...cp.paginationCursor,
          pendingSubRanges: cp.paginationCursor.pendingSubRanges.map((r) => ({ ...r })),
        }
      : null,
    fills: [...cp.fills],
    income: [...cp.income],
    orderHistory: [...cp.orderHistory],
    openOrders: [...cp.openOrders],
    openAlgoOrders: [...cp.openAlgoOrders],
    allAlgoOrders: [...cp.allAlgoOrders],
    warnings: [...cp.warnings],
  };
}

/**
 * Resumable, budget-bounded read-only historical evidence collector for one symbol.
 * Collects `/fapi/v1/userTrades`, `/fapi/v1/income`, `/fapi/v1/allOrders`,
 * `/fapi/v1/openOrders`, `/fapi/v1/openAlgoOrders` (graceful fallback), and
 * `/fapi/v1/allAlgoOrders` (graceful fallback) without exceeding `maxRequests`
 * in a single invocation.
 */
export async function collectSymbolEvidenceBatch(input: {
  adapter: BinanceAlgoAdapter;
  optionalAdapter?: () => BinanceAlgoAdapter;
  checkpoint: SymbolEvidenceCheckpoint;
  maxRequests?: number;
  historyOptions?: Omit<BoundedHistoryOptions, 'maxRequests' | 'cursor'>;
}): Promise<{
  checkpoint: SymbolEvidenceCheckpoint;
  completed: boolean;
  requestsUsed: number;
  rateLimitRetries: number;
}> {
  const cp = cloneCheckpoint(input.checkpoint);
  const maxRequests = Math.max(1, Math.floor(input.maxRequests ?? 8));
  let budgetRemaining = maxRequests;
  let batchRequestsUsed = 0;
  let batchRateLimitRetries = 0;

  const runPagedStage = async (
    target: 'fills' | 'income' | 'orderHistory',
    path: '/fapi/v1/userTrades' | '/fapi/v1/income' | '/fapi/v1/allOrders',
    limit: number,
    nextStage: SymbolEvidenceCollectionStage,
  ): Promise<boolean> => {
    if (budgetRemaining <= 0) return false;
    const batch = await fetchBoundedHistoryBatch(
      (params) => input.adapter.request('GET', path, params),
      cp.symbol,
      cp.startTime,
      cp.endTime,
      limit,
      {
        ...input.historyOptions,
        maxRequests: budgetRemaining,
        cursor: cp.paginationCursor,
        returnOnRateLimit: true,
      },
    );
    budgetRemaining -= batch.requestsUsed;
    batchRequestsUsed += batch.requestsUsed;
    batchRateLimitRetries += batch.rateLimitRetries;
    cp.requestsUsed += batch.requestsUsed;
    cp.rateLimitRetries += batch.rateLimitRetries;
    cp[target].push(...batch.items);
    if (!batch.completed) {
      cp.paginationCursor = batch.cursor;
      if (batch.haltedReason === 'RATE_LIMITED' && batch.error) {
        cp.warnings.push(`${path} rate-limited: ${batch.error}`);
      }
      return false;
    }
    cp.paginationCursor = null;
    cp.stage = nextStage;
    return true;
  };

  while (cp.stage !== 'DONE' && budgetRemaining > 0) {
    if (cp.stage === 'USER_TRADES') {
      const done = await runPagedStage('fills', '/fapi/v1/userTrades', 1000, 'INCOME');
      if (!done) break;
    } else if (cp.stage === 'INCOME') {
      const done = await runPagedStage('income', '/fapi/v1/income', 1000, 'ALL_ORDERS');
      if (!done) break;
    } else if (cp.stage === 'ALL_ORDERS') {
      const done = await runPagedStage('orderHistory', '/fapi/v1/allOrders', 500, 'OPEN_ORDERS');
      if (!done) break;
    } else if (cp.stage === 'OPEN_ORDERS') {
      budgetRemaining -= 1;
      batchRequestsUsed += 1;
      cp.requestsUsed += 1;
      const raw = await input.adapter.request('GET', '/fapi/v1/openOrders', { symbol: cp.symbol });
      if (!Array.isArray(raw)) {
        throw new Error('Invalid openOrders exchange response');
      }
      cp.openOrders.push(...raw);
      cp.stage = 'OPEN_ALGO_ORDERS';
    } else if (cp.stage === 'OPEN_ALGO_ORDERS') {
      budgetRemaining -= 1;
      batchRequestsUsed += 1;
      cp.requestsUsed += 1;
      try {
        const algoAdapter = input.optionalAdapter ? input.optionalAdapter() : input.adapter;
        const raw = await algoAdapter.request('GET', '/fapi/v1/openAlgoOrders', { symbol: cp.symbol });
        if (Array.isArray(raw)) {
          cp.openAlgoOrders.push(...raw);
        } else {
          cp.openAlgoSupported = false;
          cp.warnings.push('openAlgoOrders returned non-array response; continuing with regular orders');
        }
      } catch (err) {
        cp.openAlgoSupported = false;
        cp.warnings.push(
          `openAlgoOrders fallback: ${err instanceof Error ? err.message : 'unsupported'}`,
        );
      }
      cp.stage = 'ALL_ALGO_ORDERS';
    } else if (cp.stage === 'ALL_ALGO_ORDERS') {
      try {
        const algoAdapter = input.optionalAdapter ? input.optionalAdapter() : input.adapter;
        const batch = await fetchBoundedHistoryBatch(
          (params) => algoAdapter.request('GET', '/fapi/v1/allAlgoOrders', params),
          cp.symbol,
          cp.startTime,
          cp.endTime,
          100,
          {
            ...input.historyOptions,
            maxRequests: budgetRemaining,
            cursor: cp.paginationCursor,
            returnOnRateLimit: true,
          },
        );
        budgetRemaining -= batch.requestsUsed;
        batchRequestsUsed += batch.requestsUsed;
        batchRateLimitRetries += batch.rateLimitRetries;
        cp.requestsUsed += batch.requestsUsed;
        cp.rateLimitRetries += batch.rateLimitRetries;
        cp.allAlgoOrders.push(...batch.items);
        if (!batch.completed) {
          cp.paginationCursor = batch.cursor;
          if (batch.haltedReason === 'RATE_LIMITED') {
            // Do not block symbol completion if optional allAlgoOrders hits rate limit after retries
            cp.allAlgoSupported = false;
            cp.paginationCursor = null;
            cp.warnings.push(`allAlgoOrders fallback after rate limit: ${batch.error ?? 'rate limited'}`);
            cp.stage = 'DONE';
          }
          break;
        }
        cp.paginationCursor = null;
      } catch (err) {
        // Count the failed probe request if fetchBoundedHistoryBatch threw on first attempt
        if (batchRequestsUsed === 0 || cp.requestsUsed === 0) {
          budgetRemaining = Math.max(0, budgetRemaining - 1);
          batchRequestsUsed += 1;
          cp.requestsUsed += 1;
        }
        cp.allAlgoSupported = false;
        cp.paginationCursor = null;
        cp.warnings.push(
          `allAlgoOrders fallback: ${err instanceof Error ? err.message : 'unsupported'}`,
        );
      }
      cp.stage = 'DONE';
    }
  }

  return {
    checkpoint: cp,
    completed: cp.stage === 'DONE',
    requestsUsed: batchRequestsUsed,
    rateLimitRetries: batchRateLimitRetries,
  };
}

// READ-ONLY historical evidence collection (fills, commissions, funding,
// realized P&L, regular orders, conditional/algo orders with graceful fallback)
// using bounded 24h pagination + rate-limit backoff. No writes; no order endpoints.
export async function collectHistoricalEvidenceReadOnly(input: {
  adapter: BinanceAlgoAdapter;
  optionalAdapter?: () => BinanceAlgoAdapter;
  account: string;
  symbol: string;
  startTime: number;
  endTime: number;
  includeOpenOrders?: boolean;
  includeAlgoOrders?: boolean;
  historyOptions?: BoundedHistoryOptions;
}): Promise<SymbolExchangeEvidence> {
  const { adapter, symbol, startTime, endTime, account } = input;
  const warnings: string[] = [];
  try {
    const [fills, income, orderHistory] = await Promise.all([
      fetchBoundedHistory(
        (p) => adapter.request('GET', '/fapi/v1/userTrades', p),
        symbol,
        startTime,
        endTime,
        1000,
        input.historyOptions,
      ),
      fetchBoundedHistory(
        (p) => adapter.request('GET', '/fapi/v1/income', p),
        symbol,
        startTime,
        endTime,
        1000,
        input.historyOptions,
      ),
      fetchBoundedHistory(
        (p) => adapter.request('GET', '/fapi/v1/allOrders', p),
        symbol,
        startTime,
        endTime,
        500,
        input.historyOptions,
      ),
    ]);

    let openOrders: unknown[] = [];
    if (input.includeOpenOrders !== false) {
      const openRaw = await adapter.request('GET', '/fapi/v1/openOrders', { symbol });
      if (!Array.isArray(openRaw)) {
        throw new Error('Invalid openOrders exchange response');
      }
      openOrders = openRaw;
    }

    let openAlgoOrders: unknown[] = [];
    let allAlgoOrders: unknown[] = [];
    let openAlgoSupported = true;
    let allAlgoSupported = true;

    if (input.includeAlgoOrders !== false) {
      try {
        const algoAdapter = input.optionalAdapter ? input.optionalAdapter() : adapter;
        const openAlgoRaw = await algoAdapter.request('GET', '/fapi/v1/openAlgoOrders', { symbol });
        if (Array.isArray(openAlgoRaw)) {
          openAlgoOrders = openAlgoRaw;
        } else {
          openAlgoSupported = false;
          warnings.push('openAlgoOrders returned non-array response');
        }
      } catch (err) {
        openAlgoSupported = false;
        warnings.push(`openAlgoOrders fallback: ${err instanceof Error ? err.message : 'unsupported'}`);
      }

      try {
        const algoAdapter = input.optionalAdapter ? input.optionalAdapter() : adapter;
        allAlgoOrders = await fetchBoundedHistory(
          (p) => algoAdapter.request('GET', '/fapi/v1/allAlgoOrders', p),
          symbol,
          startTime,
          endTime,
          100,
          input.historyOptions,
        );
      } catch (err) {
        allAlgoSupported = false;
        warnings.push(`allAlgoOrders fallback: ${err instanceof Error ? err.message : 'unsupported'}`);
      }
    }

    return {
      account,
      symbol,
      available: true,
      fills,
      income,
      orderHistory,
      openOrders,
      openAlgoOrders,
      allAlgoOrders,
      openAlgoSupported,
      allAlgoSupported,
      warnings,
    };
  } catch (err) {
    return {
      account,
      symbol,
      available: false,
      fills: [],
      income: [],
      orderHistory: [],
      openOrders: [],
      openAlgoOrders: [],
      allAlgoOrders: [],
      openAlgoSupported: false,
      allAlgoSupported: false,
      warnings,
      error: err instanceof Error ? err.message : 'evidence unavailable',
    };
  }
}

export function normalizeUserTrades(raw: unknown[], expectedSymbol: string): NormalizedUserTrade[] {
  const seen = new Set<string>();
  const trades: NormalizedUserTrade[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const id = asNonEmptyString(r.id);
    const orderId = asNonEmptyString(r.orderId);
    const symbol = asNonEmptyString(r.symbol);
    const side = r.side === 'BUY' || r.side === 'SELL' ? r.side : null;
    const price = toFiniteNumber(r.price);
    const qty = toFiniteNumber(r.qty);
    const realizedPnl = toFiniteNumber(r.realizedPnl) ?? 0;
    const commission = toFiniteNumber(r.commission) ?? 0;
    const commissionAsset = asNonEmptyString(r.commissionAsset) ?? 'USDT';
    const time = toFiniteNumber(r.time);
    if (
      !id || !orderId || symbol !== expectedSymbol || !side ||
      !isFiniteNum(price) || price <= 0 || !isFiniteNum(qty) || qty <= 0 ||
      !isFiniteNum(time) || time <= 0
    ) {
      continue;
    }
    if (seen.has(id)) continue;
    seen.add(id);
    trades.push({
      id,
      orderId,
      symbol,
      side,
      price,
      qty,
      realizedPnl,
      commission,
      commissionAsset,
      time,
    });
  }
  trades.sort((a, b) => a.time - b.time || a.id.localeCompare(b.id));
  return trades;
}

export function normalizeIncomeRecords(raw: unknown[], expectedSymbol: string): NormalizedIncomeRecord[] {
  const seen = new Set<string>();
  const rows: NormalizedIncomeRecord[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const tranId = asNonEmptyString(r.tranId) ?? `${asNonEmptyString(r.incomeType) ?? 'UNK'}:${asNonEmptyString(r.time) ?? ''}:${asNonEmptyString(r.income) ?? ''}`;
    const symbol = asNonEmptyString(r.symbol);
    const incomeType = asNonEmptyString(r.incomeType);
    const income = toFiniteNumber(r.income);
    const asset = asNonEmptyString(r.asset) ?? 'USDT';
    const time = toFiniteNumber(r.time);
    const tradeId = asNonEmptyString(r.tradeId);
    if (symbol !== expectedSymbol || !incomeType || !isFiniteNum(income) || !isFiniteNum(time) || time <= 0) {
      continue;
    }
    const dedupeKey = `${incomeType}:${tranId}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    rows.push({ tranId, symbol, incomeType, income, asset, time, tradeId });
  }
  rows.sort((a, b) => a.time - b.time || a.tranId.localeCompare(b.tranId));
  return rows;
}

export function normalizeOrderRecords(raw: unknown[], expectedSymbol: string): NormalizedOrderRecord[] {
  const byId = new Map<string, NormalizedOrderRecord>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const orderId = asNonEmptyString(r.orderId);
    const symbol = asNonEmptyString(r.symbol);
    if (!orderId || symbol !== expectedSymbol) continue;
    const side = r.side === 'BUY' || r.side === 'SELL' ? r.side : null;
    byId.set(orderId, {
      orderId,
      clientOrderId: asNonEmptyString(r.clientOrderId),
      symbol,
      side,
      type: asNonEmptyString(r.type),
      status: asNonEmptyString(r.status),
      origQty: toFiniteNumber(r.origQty),
      executedQty: toFiniteNumber(r.executedQty),
      avgPrice: toFiniteNumber(r.avgPrice) ?? toFiniteNumber(r.price),
      stopPrice: toFiniteNumber(r.stopPrice),
      reduceOnly: toNullableBool(r.reduceOnly),
      closePosition: toNullableBool(r.closePosition),
      time: toFiniteNumber(r.time),
      updateTime: toFiniteNumber(r.updateTime),
    });
  }
  return Array.from(byId.values());
}

export function normalizeAlgoOrderRecords(raw: unknown[], expectedSymbol: string): NormalizedAlgoOrderRecord[] {
  const byId = new Map<string, NormalizedAlgoOrderRecord>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const algoId = asNonEmptyString(r.algoId ?? r.orderId);
    const symbol = asNonEmptyString(r.symbol);
    if (!algoId || symbol !== expectedSymbol) continue;
    const side = r.side === 'BUY' || r.side === 'SELL' ? r.side : null;
    byId.set(algoId, {
      algoId,
      clientAlgoId: asNonEmptyString(r.clientAlgoId ?? r.clientOrderId),
      actualOrderId: asNonEmptyString(r.actualOrderId),
      symbol,
      side,
      orderType: asNonEmptyString(r.orderType ?? r.type),
      algoStatus: asNonEmptyString(r.algoStatus ?? r.status),
      triggerPrice: toFiniteNumber(r.triggerPrice ?? r.stopPrice),
      activatePrice: toFiniteNumber(r.activatePrice),
      callbackRate: toFiniteNumber(r.callbackRate),
      quantity: toFiniteNumber(r.quantity ?? r.origQty),
      reduceOnly: toNullableBool(r.reduceOnly),
      closePosition: toNullableBool(r.closePosition),
      createTime: toFiniteNumber(r.createTime ?? r.time),
      updateTime: toFiniteNumber(r.updateTime),
    });
  }
  return Array.from(byId.values());
}

export function normalizePositionRisks(raw: unknown[]): NormalizedPositionRisk[] {
  const positions: NormalizedPositionRisk[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const symbol = asNonEmptyString(r.symbol);
    const positionAmt = toFiniteNumber(r.positionAmt);
    if (!symbol || !isFiniteNum(positionAmt) || positionAmt === 0) continue;
    positions.push({
      symbol,
      positionAmt,
      entryPrice: toFiniteNumber(r.entryPrice) ?? 0,
      markPrice: toFiniteNumber(r.markPrice) ?? 0,
      unRealizedProfit: toFiniteNumber(r.unRealizedProfit) ?? 0,
      positionSide: asNonEmptyString(r.positionSide),
    });
  }
  return positions;
}

export function accountScopeKey(
  userId: number | string,
  provider = 'BINANCE',
  environment = 'DEMO',
): string {
  return `user:${userId}:${provider}:${environment}`;
}

/**
 * Matches DB execution records strictly within their own account scope
 * (`userId + provider + environment`) against collected read-only exchange
 * evidence. Never infers one customer's evidence from another account and
 * never fabricates P&L.
 */
export function matchExecutionsWithExchangeEvidence(input: {
  executions: TradeExecutionAuditInput[];
  evidenceByAccountSymbol: Map<string, SymbolExchangeEvidence>;
  openPositionsByAccount?: Map<string, NormalizedPositionRisk[]>;
  nowMs?: number;
}): Array<Parameters<typeof classifyReconciliationRecord>[0]> {
  const nowMs = input.nowMs ?? Date.now();
  const claimedFillIdsByAccountSymbol = new Map<string, Map<string, string>>();
  const claimedIncomeIdsByAccountSymbol = new Map<string, Map<string, string>>();

  // Index executions per account+symbol so we can detect competing overlapping executions for funding fees.
  const siblingsByAccountSymbol = new Map<string, TradeExecutionAuditInput[]>();
  for (const exec of input.executions) {
    const provider = (exec.provider ?? 'BINANCE').toUpperCase();
    const environment = (exec.environment ?? 'DEMO').toUpperCase();
    const key = `${accountScopeKey(exec.userId, provider, environment)}:${exec.symbol}`;
    const list = siblingsByAccountSymbol.get(key) ?? [];
    list.push(exec);
    siblingsByAccountSymbol.set(key, list);
  }

  const results: Array<Parameters<typeof classifyReconciliationRecord>[0]> = [];

  for (const exec of input.executions) {
    const provider = (exec.provider ?? 'BINANCE').toUpperCase();
    const environment = (exec.environment ?? 'DEMO').toUpperCase();
    const account = accountScopeKey(exec.userId, provider, environment);
    const scopeSymbolKey = `${account}:${exec.symbol}`;
    const auditBucket = resolveAuditBucket(exec.executionStatus);
    const symbolEvidence = input.evidenceByAccountSymbol.get(scopeSymbolKey);
    const activePositions = (input.openPositionsByAccount?.get(account) ?? []).filter(
      (p) => p.symbol === exec.symbol && p.positionAmt !== 0,
    );

    if (!symbolEvidence || !symbolEvidence.available) {
      results.push({
        recordId: exec.id,
        reconciliationStatus: exec.reconciliationStatus ?? 'PENDING',
        executionStatus: exec.executionStatus,
        auditBucket,
        account,
        symbol: exec.symbol,
        exchangeOrderId: exec.binanceOrderId ?? null,
        clientOrderId: exec.clientOrderId ?? null,
        algoId: exec.slOrderId ?? exec.tpOrderId ?? exec.trailingOrderId ?? null,
        clientAlgoId: exec.slClientAlgoId ?? exec.tpClientAlgoId ?? exec.trailingClientAlgoId ?? null,
        confirmedOpenOnExchange: exec.executionStatus === 'FAILED' ? false : null,
        sources: ['trade_executions'],
        evidenceAvailable: false,
        exchangeVerified: false,
        isClosed: exec.executionStatus === 'CLOSED',
        note: symbolEvidence?.error ?? 'account-specific exchange evidence unavailable',
      });
      continue;
    }

    const trades = normalizeUserTrades(symbolEvidence.fills, exec.symbol);
    const incomeRows = normalizeIncomeRecords(symbolEvidence.income, exec.symbol);
    const orders = normalizeOrderRecords(
      [...symbolEvidence.orderHistory, ...(symbolEvidence.openOrders ?? [])],
      exec.symbol,
    );
    const algoOrders = normalizeAlgoOrderRecords(
      [...(symbolEvidence.allAlgoOrders ?? []), ...(symbolEvidence.openAlgoOrders ?? [])],
      exec.symbol,
    );

    const entrySide: 'BUY' | 'SELL' = exec.side === 'SHORT' ? 'SELL' : 'BUY';
    const exitSide: 'BUY' | 'SELL' = exec.side === 'SHORT' ? 'BUY' : 'SELL';

    const sources = new Set<string>(['userTrades', 'income', 'allOrders']);
    if ((symbolEvidence.openOrders?.length ?? 0) > 0) sources.add('openOrders');
    if (symbolEvidence.openAlgoSupported) sources.add('openAlgoOrders');
    if (symbolEvidence.allAlgoSupported) sources.add('allAlgoOrders');
    if (activePositions.length > 0) sources.add('positionRisk');

    let ambiguous = false;
    let ambiguityNote: string | null = null;

    // 1. Resolve entry order identity strictly for this account & symbol.
    let resolvedEntryOrderId = asNonEmptyString(exec.binanceOrderId);
    if (!resolvedEntryOrderId && exec.clientOrderId) {
      const matchingEntryOrders = orders.filter(
        (o) => o.clientOrderId === exec.clientOrderId && (!o.side || o.side === entrySide),
      );
      const uniqueIds = Array.from(new Set(matchingEntryOrders.map((o) => o.orderId)));
      if (uniqueIds.length > 1) {
        ambiguous = true;
        ambiguityNote = 'multiple exchange orderIds match entry clientOrderId';
      } else if (uniqueIds.length === 1) {
        resolvedEntryOrderId = uniqueIds[0]!;
      }
    }

    // 2. Resolve verified exit order IDs and client IDs (manual close, SL, Progressive SL, TP, Trailing).
    const verifiedExitOrders = new Map<string, string>(); // orderId -> reason
    const verifiedExitClientIds = new Map<string, string>(); // clientId -> reason

    const addExitOrderId = (orderId: string, reason: string) => {
      const prev = verifiedExitOrders.get(orderId);
      if (prev && prev !== 'MANUAL_CLOSE' && prev !== reason) {
        ambiguous = true;
        ambiguityNote = `conflicting exit order identity for orderId ${orderId}`;
        return;
      }
      verifiedExitOrders.set(orderId, reason);
    };

    if (isPositiveExchangeId(exec.exitOrderId)) {
      addExitOrderId(String(exec.exitOrderId), 'MANUAL_CLOSE');
    }

    const candidateCloseClientIds = [
      asNonEmptyString(exec.exitClientOrderId),
      `ec${exec.id}`.slice(0, 36),
    ].filter((v): v is string => Boolean(v));
    for (const cid of candidateCloseClientIds) {
      verifiedExitClientIds.set(cid, 'MANUAL_CLOSE');
      for (const ord of orders) {
        if (ord.clientOrderId === cid && (!ord.side || ord.side === exitSide) && isPositiveExchangeId(ord.orderId)) {
          addExitOrderId(ord.orderId, 'MANUAL_CLOSE');
        }
      }
    }

    const protections = [
      { id: asNonEmptyString(exec.slOrderId), clientId: asNonEmptyString(exec.slClientAlgoId), reason: 'STOP_LOSS' },
      { id: asNonEmptyString(exec.progressiveSlOrderId), clientId: asNonEmptyString(exec.progressiveSlClientAlgoId), reason: 'STOP_LOSS' },
      { id: asNonEmptyString(exec.tpOrderId), clientId: asNonEmptyString(exec.tpClientAlgoId), reason: 'TAKE_PROFIT_3' },
      { id: asNonEmptyString(exec.trailingOrderId), clientId: asNonEmptyString(exec.trailingClientAlgoId), reason: 'TRAILING_STOP' },
    ];

    for (const p of protections) {
      if (!p.id && !p.clientId) continue;
      if (p.clientId) {
        verifiedExitClientIds.set(p.clientId, p.reason);
        for (const ord of orders) {
          if (ord.clientOrderId === p.clientId && (!ord.side || ord.side === exitSide) && isPositiveExchangeId(ord.orderId)) {
            addExitOrderId(ord.orderId, p.reason);
          }
        }
      }
      for (const ao of algoOrders) {
        const matchesId = p.id !== null && ao.algoId === p.id;
        const matchesClient = p.clientId !== null && ao.clientAlgoId === p.clientId;
        if (!matchesId && !matchesClient) continue;
        if (ao.side && ao.side !== exitSide) {
          ambiguous = true;
          ambiguityNote = 'algo order side mismatch';
          continue;
        }
        if (p.id && ao.algoId !== p.id) {
          ambiguous = true;
          ambiguityNote = 'algo order ID mismatch';
          continue;
        }
        if (p.clientId && ao.clientAlgoId && ao.clientAlgoId !== p.clientId) {
          ambiguous = true;
          ambiguityNote = 'algo client ID mismatch';
          continue;
        }
        if (ao.actualOrderId && isPositiveExchangeId(ao.actualOrderId)) {
          addExitOrderId(ao.actualOrderId, p.reason);
        }
      }
      // Also handle legacy regular protective orders stored directly in sl_order_id/tp_order_id/trailing_order_id
      if (p.id && isPositiveExchangeId(p.id)) {
        const regularOrd = orders.find((o) => o.orderId === p.id);
        if (regularOrd && (!regularOrd.side || regularOrd.side === exitSide)) {
          addExitOrderId(regularOrd.orderId, p.reason);
        }
      }
    }

    // Check order lookup map by orderId so fills can also match clientOrderId when available
    const orderById = new Map<string, NormalizedOrderRecord>(orders.map((o) => [o.orderId, o]));

    // 3. Match entry fills
    const entryFills = resolvedEntryOrderId
      ? trades.filter((t) => t.orderId === resolvedEntryOrderId && t.side === entrySide)
      : [];

    const claimedFills = claimedFillIdsByAccountSymbol.get(scopeSymbolKey) ?? new Map<string, string>();
    claimedFillIdsByAccountSymbol.set(scopeSymbolKey, claimedFills);

    let verifiedEntryQty = 0;
    let sumEntryQuote = 0;
    let entryCommission = 0;
    let verifiedEntryTime = Number.POSITIVE_INFINITY;
    let currency = 'USDT';

    for (const fill of entryFills) {
      const priorOwner = claimedFills.get(fill.id);
      if (priorOwner && priorOwner !== exec.id) {
        ambiguous = true;
        ambiguityNote = `duplicate fill ownership on trade ${fill.id}`;
      }
      claimedFills.set(fill.id, exec.id);
      if (fill.commissionAsset !== 'USDT') {
        currency = fill.commissionAsset;
      }
      verifiedEntryQty += fill.qty;
      sumEntryQuote += fill.price * fill.qty;
      entryCommission += fill.commission;
      verifiedEntryTime = Math.min(verifiedEntryTime, fill.time);
    }
    const resolvedEntryPrice = verifiedEntryQty > 0 ? sumEntryQuote / verifiedEntryQty : null;

    // 4. Match exit fills (supports partial exits & trailing exits)
    const exitFills = trades.filter((t) => {
      if (t.side !== exitSide) return false;
      if (verifiedExitOrders.has(t.orderId)) return true;
      const ord = orderById.get(t.orderId);
      if (ord?.clientOrderId && verifiedExitClientIds.has(ord.clientOrderId)) return true;
      return false;
    });

    let verifiedExitQty = 0;
    let sumExitQuote = 0;
    let exitCommission = 0;
    let fillRealizedPnlSum = 0;
    let verifiedExitTime = 0;
    let exitReason: string | null = null;

    for (const fill of exitFills) {
      const priorOwner = claimedFills.get(fill.id);
      if (priorOwner && priorOwner !== exec.id) {
        ambiguous = true;
        ambiguityNote = `duplicate exit fill ownership on trade ${fill.id}`;
      }
      claimedFills.set(fill.id, exec.id);
      if (fill.commissionAsset !== 'USDT') {
        currency = fill.commissionAsset;
      }
      verifiedExitQty += fill.qty;
      sumExitQuote += fill.price * fill.qty;
      exitCommission += fill.commission;
      fillRealizedPnlSum += fill.realizedPnl;
      verifiedExitTime = Math.max(verifiedExitTime, fill.time);

      const ord = orderById.get(fill.orderId);
      const reason =
        verifiedExitOrders.get(fill.orderId) ??
        (ord?.clientOrderId ? verifiedExitClientIds.get(ord.clientOrderId) : undefined) ??
        null;
      if (reason) {
        if (exitReason && exitReason !== reason) {
          // Multiple partial exits across different mechanisms (e.g. TP + Trailing): preserve combined label or note
          exitReason = `${exitReason}+${reason}`;
        } else {
          exitReason = reason;
        }
      }
    }
    const resolvedExitPrice = verifiedExitQty > 0 ? sumExitQuote / verifiedExitQty : null;

    // 5. Match exact income rows (REALIZED_PNL, COMMISSION, FUNDING_FEE) without fabricating P&L
    const matchedFillIds = new Set([...entryFills, ...exitFills].map((f) => f.id));
    const claimedIncome = claimedIncomeIdsByAccountSymbol.get(scopeSymbolKey) ?? new Map<string, string>();
    claimedIncomeIdsByAccountSymbol.set(scopeSymbolKey, claimedIncome);

    let exactRealizedPnl = 0;
    let exactRealizedPnlRows = 0;
    for (const inc of incomeRows) {
      if (!inc.tradeId || !matchedFillIds.has(inc.tradeId)) continue;
      if (inc.incomeType !== 'REALIZED_PNL' && inc.incomeType !== 'COMMISSION') continue;
      if (inc.asset !== 'USDT') {
        currency = inc.asset;
      }
      const key = `${inc.incomeType}:${inc.tranId}`;
      const priorOwner = claimedIncome.get(key);
      if (priorOwner && priorOwner !== exec.id) {
        ambiguous = true;
        ambiguityNote = `duplicate income ownership on ${key}`;
      }
      claimedIncome.set(key, exec.id);
      if (inc.incomeType === 'REALIZED_PNL') {
        exactRealizedPnl += inc.income;
        exactRealizedPnlRows += 1;
      }
    }

    const grossRealizedPnl =
      exitFills.length > 0
        ? (exactRealizedPnlRows > 0 ? exactRealizedPnl : fillRealizedPnlSum)
        : null;

    // 6. Match funding fees during active lifetime, flagging competing executions
    let fundingFee = 0;
    if (Number.isFinite(verifiedEntryTime)) {
      const endWindow = exec.executionStatus === 'CLOSED' && verifiedExitTime > 0
        ? verifiedExitTime
        : nowMs;
      const siblings = (siblingsByAccountSymbol.get(scopeSymbolKey) ?? []).filter(
        (other) =>
          other.id !== exec.id &&
          ['ENTRY_FILLED', 'PROTECTED', 'PROTECTION_FAILED', 'CLOSED'].includes(other.executionStatus),
      );
      for (const f of incomeRows) {
        if (f.incomeType !== 'FUNDING_FEE') continue;
        if (f.time < verifiedEntryTime || f.time > endWindow) continue;
        if (f.asset !== 'USDT') {
          currency = f.asset;
        }
        const competing = siblings.some((other) => {
          const otherStart = other.createdAt ? Date.parse(other.createdAt) : Number.NaN;
          const otherEnd = other.closedAt ? Date.parse(other.closedAt) : Number.POSITIVE_INFINITY;
          return Number.isFinite(otherStart) && otherStart <= f.time && f.time <= otherEnd;
        });
        const key = `FUNDING_FEE:${f.tranId}`;
        const priorOwner = claimedIncome.get(key);
        if (competing || (priorOwner && priorOwner !== exec.id)) {
          ambiguous = true;
          ambiguityNote = 'ambiguous funding fee ownership across overlapping executions';
        }
        claimedIncome.set(key, exec.id);
        fundingFee += f.income;
      }
    }

    const totalCommission = entryFills.length > 0 ? entryCommission + exitCommission : null;
    const netRealizedPnl =
      grossRealizedPnl !== null && totalCommission !== null
        ? grossRealizedPnl - totalCommission + fundingFee
        : null;

    // 7. Determine whether exchange confirms an active open position for this execution's direction
    const expectedPositionSign = exec.side === 'SHORT' ? -1 : 1;
    const hasSameSideActivePosition = activePositions.some(
      (p) => Math.sign(p.positionAmt) === expectedPositionSign,
    );
    const hasMatchingOpenOrder = orders.some(
      (o) =>
        (o.status === 'NEW' || o.status === 'PARTIALLY_FILLED') &&
        ((resolvedEntryOrderId !== null && o.orderId === resolvedEntryOrderId) ||
          (exec.clientOrderId !== null && o.clientOrderId === exec.clientOrderId)),
    );
    const confirmedOpenOnExchange =
      exec.executionStatus === 'FAILED'
        ? (entryFills.length > 0 || hasMatchingOpenOrder)
        : (hasSameSideActivePosition && entryFills.length > 0 && exitFills.length === 0);

    results.push({
      recordId: exec.id,
      reconciliationStatus: exec.reconciliationStatus ?? 'PENDING',
      executionStatus: exec.executionStatus,
      auditBucket,
      account,
      symbol: exec.symbol,
      exchangeOrderId: resolvedEntryOrderId ?? exec.binanceOrderId ?? null,
      clientOrderId: exec.clientOrderId ?? null,
      algoId: exec.slOrderId ?? exec.tpOrderId ?? exec.trailingOrderId ?? null,
      clientAlgoId: exec.slClientAlgoId ?? exec.tpClientAlgoId ?? exec.trailingClientAlgoId ?? null,
      verifiedEntryQty: verifiedEntryQty > 0 ? verifiedEntryQty : null,
      verifiedExitQty: verifiedExitQty > 0 ? verifiedExitQty : null,
      entryPrice: resolvedEntryPrice,
      exitPrice: resolvedExitPrice,
      grossRealizedPnl,
      commission: totalCommission,
      fundingFee: entryFills.length > 0 ? fundingFee : null,
      netRealizedPnl,
      currency,
      exitReason,
      confirmedOpenOnExchange,
      partialFillCount: entryFills.length,
      partialExitCount: exitFills.length,
      sources: Array.from(sources),
      note: ambiguityNote ?? (symbolEvidence.warnings?.length ? symbolEvidence.warnings.join('; ') : null),
      evidenceAvailable: true,
      exchangeVerified: true,
      ambiguous,
      isClosed: exec.executionStatus === 'CLOSED',
    });
  }

  return results;
}
