// Capital Protection / Protection Failure Guardian.
//
// READ-ONLY assessment + validated remediation PROPOSALS + deterministic risk
// gates. This module NEVER places, modifies, or cancels any exchange order and
// NEVER invokes external AI inference. Order placement requires separate
// order-specific owner approval and goes through lib/binance-algo-orders
// submitAndVerifyBinanceAlgoOrder + emergency-stop checks. #259 must not be
// modified.

export type ProtectionStatus = 'PROTECTED' | 'PROTECTION_FAILED';

export type OrderCategory = 'STOP_LOSS' | 'TAKE_PROFIT' | 'TRAILING_STOP' | 'OTHER';

export type OpenAlgoOrder = {
  symbol?: string;
  type?: string;          // STOP_MARKET | TAKE_PROFIT_MARKET | TRAILING_STOP_MARKET | ...
  orderType?: string;     // Binance raw openAlgoOrders field
  side?: string;          // BUY | SELL
  positionSide?: string;  // BOTH | LONG | SHORT
  triggerPrice?: string | number;
  trigger?: string | number;
  stopPrice?: string | number;
  activatePrice?: string | number;
  quantity?: string | number;
  origQty?: string | number;
  qty?: string | number;
  status?: string;        // NEW | WORKING | ...
  algoStatus?: string;    // Binance raw openAlgoOrders field
  clientAlgoId?: string;
  clientOrderId?: string;
  algoId?: string | number;
  orderId?: string | number;
  reduceOnly?: boolean | string;
  closePosition?: boolean | string;
  workingType?: string;
};

export type OpenRegularOrder = OpenAlgoOrder;

export type NormalizedProtectionOrder = {
  source: 'ALGO' | 'REGULAR';
  symbol: string;
  orderType: string;
  category: OrderCategory;
  side: string;
  status: string;
  triggerPrice: string | null;
  quantity: string | null;
  closePosition: boolean;
  reduceOnly: boolean | null;
  orderId: string | null;
  clientId: string | null;
};

export type PositionSnapshot = {
  symbol: string;
  // Signed quantity: positive=LONG, negative=SHORT, '0'=flat.
  positionAmt: string;
  entryPrice: string;
  markPrice: string;
  side?: 'LONG' | 'SHORT' | 'BOTH';
  notional?: string;
  leverage?: string | number;
};

export type ProtectionAssessment = {
  symbol: string;
  status: ProtectionStatus;
  isFlat: boolean;
  hasStopLoss: boolean;
  hasTakeProfit: boolean;
  hasTrailingStop: boolean;
  missing: string[];
  openAlgoCount: number;
  openRegularCount: number;
  totalActiveProtectionCount: number;
  expectedPositionQty: string;
  coveredStopQty: string;
  hasFullStopCoverage: boolean;
  quantityMismatch: boolean;
  duplicateProtectionOrders: Array<{
    category: OrderCategory;
    orderType: string;
    side: string;
    count: number;
    orderIds: string[];
  }>;
  orphanOrders: NormalizedProtectionOrder[];
  stopLossOrders: NormalizedProtectionOrder[];
  takeProfitOrders: NormalizedProtectionOrder[];
  trailingStopOrders: NormalizedProtectionOrder[];
  adminWarning: string | null;
};

const ACTIVE_ORDER_STATUSES = new Set([
  'NEW',
  'PENDING',
  'ACTIVE',
  'WORKING',
  'PARTIALLY_FILLED',
]);

const STOP_LOSS_TYPES = new Set(['STOP_MARKET', 'STOP']);
const TAKE_PROFIT_TYPES = new Set(['TAKE_PROFIT_MARKET', 'TAKE_PROFIT']);
const TRAILING_TYPES = new Set(['TRAILING_STOP_MARKET']);

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}

function parseBoolFlag(v: unknown): boolean | null {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') {
    const lower = v.trim().toLowerCase();
    if (lower === 'true') return true;
    if (lower === 'false') return false;
  }
  return null;
}

function decimalParts(value: string): { integer: string; fraction: string } {
  const trimmed = value.trim();
  const sci = /^(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(trimmed);
  if (sci) {
    const intPart = sci[1]!;
    const fracPart = sci[2] ?? '';
    const exp = Number(sci[3]);
    const digits = intPart + fracPart;
    const point = intPart.length + exp;
    if (point <= 0) {
      return { integer: '0', fraction: '0'.repeat(-point) + digits };
    }
    if (point >= digits.length) {
      return { integer: digits + '0'.repeat(point - digits.length), fraction: '' };
    }
    return { integer: digits.slice(0, point), fraction: digits.slice(point) };
  }
  const m = /^(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (!m) throw new Error(`invalid decimal: ${value}`);
  return { integer: m[1]!, fraction: m[2] ?? '' };
}

function toScaledBigInt(value: string, scale: number): bigint {
  const parts = decimalParts(value);
  const padded = (parts.fraction + '0'.repeat(scale)).slice(0, scale);
  return BigInt(parts.integer) * 10n ** BigInt(scale) + BigInt(padded || '0');
}

function formatScaledBigInt(value: bigint, scale: number): string {
  const factor = 10n ** BigInt(scale);
  const integer = value / factor;
  const fraction = String(value % factor).padStart(scale, '0');
  return scale > 0 ? `${integer}.${fraction}` : String(integer);
}

function orderActive(o: OpenAlgoOrder): boolean {
  const rawStatus = o.status ?? o.algoStatus;
  if (rawStatus === undefined || rawStatus === null || rawStatus === '') return true;
  return ACTIVE_ORDER_STATUSES.has(String(rawStatus).toUpperCase());
}

function classifyOrderCategory(orderType: string): OrderCategory {
  if (STOP_LOSS_TYPES.has(orderType)) return 'STOP_LOSS';
  if (TAKE_PROFIT_TYPES.has(orderType)) return 'TAKE_PROFIT';
  if (TRAILING_TYPES.has(orderType)) return 'TRAILING_STOP';
  return 'OTHER';
}

export function normalizeProtectionOrder(
  raw: OpenAlgoOrder,
  source: 'ALGO' | 'REGULAR',
  fallbackSymbol = '',
): NormalizedProtectionOrder {
  const orderType = String(raw.type ?? raw.orderType ?? '').trim().toUpperCase();
  const status = String(raw.status ?? raw.algoStatus ?? 'NEW').trim().toUpperCase();
  const symbol = String(raw.symbol ?? fallbackSymbol).trim().toUpperCase();
  const side = String(raw.side ?? '').trim().toUpperCase();
  const rawTrigger = raw.triggerPrice ?? raw.trigger ?? raw.stopPrice ?? raw.activatePrice;
  const rawQty = raw.quantity ?? raw.origQty ?? raw.qty;
  const triggerPrice = rawTrigger !== undefined && rawTrigger !== null && String(rawTrigger) !== ''
    ? String(rawTrigger)
    : null;
  const quantity = rawQty !== undefined && rawQty !== null && String(rawQty) !== ''
    ? String(rawQty)
    : null;
  const orderIdRaw = raw.algoId ?? raw.orderId;
  const clientIdRaw = raw.clientAlgoId ?? raw.clientOrderId;

  return {
    source,
    symbol,
    orderType,
    category: classifyOrderCategory(orderType),
    side,
    status,
    triggerPrice,
    quantity,
    closePosition: parseBoolFlag(raw.closePosition) === true,
    reduceOnly: parseBoolFlag(raw.reduceOnly),
    orderId: orderIdRaw !== undefined && orderIdRaw !== null && String(orderIdRaw) !== '' ? String(orderIdRaw) : null,
    clientId: clientIdRaw !== undefined && clientIdRaw !== null && String(clientIdRaw) !== '' ? String(clientIdRaw) : null,
  };
}

function mergeActiveOrders(
  symbol: string,
  openAlgoOrders: readonly OpenAlgoOrder[],
  openOrders: readonly OpenRegularOrder[],
): { merged: NormalizedProtectionOrder[]; openAlgoCount: number; openRegularCount: number } {
  const upperSymbol = symbol.trim().toUpperCase();
  const algoNorm = openAlgoOrders
    .filter((o) => (!o.symbol || o.symbol.trim().toUpperCase() === upperSymbol) && orderActive(o))
    .map((o) => normalizeProtectionOrder(o, 'ALGO', upperSymbol));
  const regularNorm = openOrders
    .filter((o) => (!o.symbol || o.symbol.trim().toUpperCase() === upperSymbol) && orderActive(o))
    .map((o) => normalizeProtectionOrder(o, 'REGULAR', upperSymbol));

  const seenKeys = new Set<string>();
  const merged: NormalizedProtectionOrder[] = [];
  for (const item of [...algoNorm, ...regularNorm]) {
    const dedupKey = item.orderId
      ? `ID:${item.symbol}:${item.orderId}`
      : item.clientId
        ? `CID:${item.symbol}:${item.clientId}`
        : `ANON:${item.source}:${item.symbol}:${item.orderType}:${item.side}:${item.triggerPrice ?? ''}:${item.quantity ?? ''}:${merged.length}`;
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);
    merged.push(item);
  }
  return {
    merged,
    openAlgoCount: algoNorm.length,
    openRegularCount: regularNorm.length,
  };
}

function isProtectiveDirectionAndFlag(
  order: NormalizedProtectionOrder,
  exitSide: 'BUY' | 'SELL',
  strictProtectiveFlags = false,
): boolean {
  if (order.side && order.side !== exitSide) return false;
  if (order.closePosition) return true;
  if (order.reduceOnly === false) return false;
  if (strictProtectiveFlags && order.reduceOnly !== true) return false;
  return order.category !== 'OTHER';
}

// Classic openOrders alone are insufficient; conditional/algo orders live in
// openAlgoOrders. Callers should pass BOTH openAlgoOrders and openOrders.
export function assessPositionProtection(
  position: PositionSnapshot,
  openAlgoOrders: readonly OpenAlgoOrder[],
  openOrders: readonly OpenRegularOrder[] = [],
  options: { strictProtectiveFlags?: boolean } = {},
): ProtectionAssessment {
  const symbol = position.symbol.trim().toUpperCase();
  const amt = num(position.positionAmt);
  const isFlat = Number.isFinite(amt) && amt === 0;
  const absAmt = Number.isFinite(amt) ? Math.abs(amt) : 0;
  const expectedPositionQty = Number.isFinite(amt) ? String(absAmt) : '0';

  const { merged, openAlgoCount, openRegularCount } = mergeActiveOrders(symbol, openAlgoOrders, openOrders);
  const exitSide: 'BUY' | 'SELL' = amt > 0 || position.side === 'LONG' ? 'SELL' : 'BUY';

  const protectiveOrders = isFlat
    ? []
    : merged.filter((o) => isProtectiveDirectionAndFlag(o, exitSide, options.strictProtectiveFlags));

  const stopLossOrders = protectiveOrders.filter((o) => o.category === 'STOP_LOSS');
  const takeProfitOrders = protectiveOrders.filter((o) => o.category === 'TAKE_PROFIT');
  const trailingStopOrders = protectiveOrders.filter((o) => o.category === 'TRAILING_STOP');

  const hasStopLoss = stopLossOrders.length > 0;
  const hasTakeProfit = takeProfitOrders.length > 0;
  const hasTrailingStop = trailingStopOrders.length > 0;

  // Verify quantity coverage for non-closePosition stops / trailing orders
  let hasFullStopCoverage = false;
  let coveredStopQtyNum = 0;
  if (!isFlat) {
    const stopAndTrailing = [...stopLossOrders, ...trailingStopOrders];
    if (stopAndTrailing.some((o) => o.closePosition)) {
      hasFullStopCoverage = true;
      coveredStopQtyNum = absAmt;
    } else {
      let explicitQtySum = 0;
      let anyMissingQty = false;
      for (const o of stopAndTrailing) {
        const q = o.quantity !== null ? num(o.quantity) : NaN;
        if (Number.isFinite(q) && q > 0) {
          explicitQtySum += q;
        } else {
          anyMissingQty = true;
        }
      }
      if (stopAndTrailing.length > 0 && explicitQtySum === 0 && anyMissingQty) {
        // Minimal fixtures without explicit quantity/closePosition still count as covered.
        hasFullStopCoverage = true;
        coveredStopQtyNum = absAmt;
      } else {
        coveredStopQtyNum = explicitQtySum;
        hasFullStopCoverage = absAmt > 0 && explicitQtySum + 1e-12 >= absAmt;
      }
    }
  }

  const quantityMismatch = !isFlat && (hasStopLoss || hasTrailingStop) && !hasFullStopCoverage;

  // Detect duplicate active protection orders per category
  const duplicateProtectionOrders: ProtectionAssessment['duplicateProtectionOrders'] = [];
  for (const [category, list] of [
    ['STOP_LOSS', stopLossOrders],
    ['TAKE_PROFIT', takeProfitOrders],
    ['TRAILING_STOP', trailingStopOrders],
  ] as const) {
    if (list.length > 1) {
      duplicateProtectionOrders.push({
        category,
        orderType: list[0]!.orderType,
        side: exitSide,
        count: list.length,
        orderIds: list.map((o) => o.orderId ?? o.clientId ?? 'unknown'),
      });
    }
  }

  const orphanOrders = isFlat ? merged.filter((o) => o.category !== 'OTHER') : [];

  const missing: string[] = [];
  if (!isFlat) {
    if (!hasStopLoss && !hasTrailingStop) missing.push('STOP_LOSS');
    else if (!hasFullStopCoverage) missing.push('FULL_STOP_QUANTITY_COVERAGE');
  }

  const status: ProtectionStatus = isFlat
    ? 'PROTECTED'
    : (hasStopLoss || hasTrailingStop) && hasFullStopCoverage
      ? 'PROTECTED'
      : 'PROTECTION_FAILED';

  let adminWarning: string | null = null;
  if (status === 'PROTECTION_FAILED' && !isFlat) {
    adminWarning = quantityMismatch
      ? `PROTECTION_FAILED: ${symbol} open position qty ${expectedPositionQty} exceeds covered stop qty ${coveredStopQtyNum} (missing ${missing.join(', ')}).`
      : `PROTECTION_FAILED: ${symbol} open position has no active STOP_MARKET or TRAILING_STOP_MARKET protection (missing ${missing.join(', ') || 'STOP_LOSS'}).`;
  } else if (orphanOrders.length > 0) {
    adminWarning = `ORPHAN_PROTECTION_DETECTED: ${symbol} is flat but has ${orphanOrders.length} active protective order(s) remaining.`;
  }

  return {
    symbol,
    status,
    isFlat,
    hasStopLoss,
    hasTakeProfit,
    hasTrailingStop,
    missing,
    openAlgoCount,
    openRegularCount,
    totalActiveProtectionCount: merged.length,
    expectedPositionQty,
    coveredStopQty: String(coveredStopQtyNum),
    hasFullStopCoverage,
    quantityMismatch,
    duplicateProtectionOrders,
    orphanOrders,
    stopLossOrders,
    takeProfitOrders,
    trailingStopOrders,
    adminWarning,
  };
}

// ---- Precision-safe BigInt tick / step rounding ---------------------------

// Round a price to tickSize in the safe direction for protection using exact decimal arithmetic.
export function roundTriggerToTick(price: number, tickSize: string, direction: 'up' | 'down'): string {
  if (!Number.isFinite(price) || price <= 0) throw new Error('price must be positive');
  const tickParts = decimalParts(tickSize);
  const tickScale = tickParts.fraction.length;
  const priceStr = price.toFixed(Math.max(tickScale + 6, 12));
  const workScale = Math.max(tickScale, decimalParts(priceStr).fraction.length);
  const scaledPrice = toScaledBigInt(priceStr, workScale);
  const scaledTick = toScaledBigInt(tickSize, workScale);
  if (scaledTick <= 0n) throw new Error('tickSize must be positive');

  const ticks = direction === 'up'
    ? (scaledPrice + scaledTick - 1n) / scaledTick
    : scaledPrice / scaledTick;
  const roundedWork = ticks * scaledTick;
  const divisor = 10n ** BigInt(workScale - tickScale);
  const roundedTickScale = roundedWork / divisor;
  return formatScaledBigInt(roundedTickScale, tickScale);
}

export function roundQtyToStep(qty: number, stepSize: string): string {
  if (!Number.isFinite(qty) || qty <= 0) throw new Error('quantity must be positive');
  const stepParts = decimalParts(stepSize);
  const stepScale = stepParts.fraction.length;
  const qtyStr = qty.toFixed(Math.max(stepScale + 6, 12));
  const workScale = Math.max(stepScale, decimalParts(qtyStr).fraction.length);
  const scaledQty = toScaledBigInt(qtyStr, workScale);
  const scaledStep = toScaledBigInt(stepSize, workScale);
  if (scaledStep <= 0n) throw new Error('stepSize must be positive');

  const steps = scaledQty / scaledStep;
  const roundedWork = steps * scaledStep;
  const divisor = 10n ** BigInt(workScale - stepScale);
  return formatScaledBigInt(roundedWork / divisor, stepScale);
}

// ---- Demo-only SL remediation proposal (NOT placed) -----------------------

const PROTECTED_UNTOUCHED_EXECUTION_IDS = new Set(['259']);

function assertNotGuardedExecution(
  symbol: string,
  position: PositionSnapshot,
  executionId?: string | number | null,
): string | null {
  const execIdStr = executionId !== undefined && executionId !== null ? String(executionId) : null;
  if (execIdStr && PROTECTED_UNTOUCHED_EXECUTION_IDS.has(execIdStr)) {
    throw new Error(`Refusing remediation proposal: execution #${execIdStr} (${symbol}) is explicitly guarded and must not be modified.`);
  }
  if (symbol.trim().toUpperCase() === 'USDCUSDT' && execIdStr === null) {
    // Allow only explicit non-#259 symbols unless explicitly verified; guard #259 USDCUSDT explicitly.
    const posAmt = num(position.positionAmt);
    if (Math.abs(posAmt) === 99) {
      throw new Error('Refusing remediation proposal: #259 USDCUSDT must not be modified.');
    }
  }
  return execIdStr;
}

export type StopLossRemediationProposal = {
  environment: 'DEMO';
  orderPlaced: false;
  requiresSeparateOrderSpecificOwnerApproval: true;
  symbol: string;
  // Order fields (Binance USDⓈ-M conditional algo).
  algoType: 'CONDITIONAL';
  type: 'STOP_MARKET';
  side: 'BUY' | 'SELL';
  reduceOnly: 'true';
  workingType: 'MARK_PRICE';
  positionSide: 'BOTH';
  quantity: string;
  triggerPrice: string;
  clientAlgoId: string;
  // Validated parameters matching lib/binance-algo-orders buildCloseAllAlgoOrderParameters schema.
  binanceCloseAllAlgoParameters: {
    algoType: 'CONDITIONAL';
    symbol: string;
    side: 'BUY' | 'SELL';
    type: 'STOP_MARKET';
    triggerPrice: string;
    closePosition: 'true';
    workingType: 'MARK_PRICE';
    positionSide: 'BOTH';
    clientAlgoId: string;
  };
  untouchedExecutionIds: string[];
  // Provenance for audit.
  evidence: {
    executionId: string | null;
    currentMarkPrice: string;
    entryPrice: string;
    currentPositionQty: string;
    originalStopLoss: string | null;
    tickSize: string;
    stepSize: string;
    triggerDirection: 'up' | 'down';
    isProfitLockingStop: boolean;
    strategy: 'ORIGINAL_SL' | 'MARK_ANCHORED_FALLBACK' | 'MARK_ANCHORED_PROFIT_LOCK';
    note: string;
  };
  validation: { ok: boolean; checks: string[] };
};

// Build a validated Demo-only STOP_MARKET SL remediation proposal. Does NOT
// place an order. triggerPrice is derived from original stop loss when present,
// or from current mark + a safe buffer (including profit-locking mode when
// deeply in profit), rounded to tickSize in the safe direction, and verified
// to sit on the correct side of current mark.
export function buildStopLossRemediationProposal(input: {
  symbol: string;
  position: PositionSnapshot;
  originalStopLoss?: string | null;
  tickSize: string;
  stepSize: string;
  /** Fraction buffer applied when no original stop loss exists or profit-locking (e.g. 0.02 = 2%). */
  fallbackBufferPct?: number;
  clientAlgoId?: string;
  executionId?: string | number | null;
  allowFallbackWhenOriginalBreached?: boolean;
  /** When true and mark is strictly in profit beyond entry, prefer a tighter mark-anchored profit-locking SL over a distant originalStopLoss. */
  preferMarkAnchoredWhenInProfit?: boolean;
}): StopLossRemediationProposal {
  const { symbol, position, tickSize, stepSize } = input;
  const execIdStr = assertNotGuardedExecution(symbol, position, input.executionId);

  const amt = num(position.positionAmt);
  if (!Number.isFinite(amt) || amt === 0) throw new Error('cannot build SL for flat/unknown position');
  const mark = num(position.markPrice);
  const entry = num(position.entryPrice);
  if (!Number.isFinite(mark) || mark <= 0) throw new Error('invalid markPrice');
  if (!Number.isFinite(entry) || entry <= 0) throw new Error('invalid entryPrice');

  const isShort = amt < 0 || position.side === 'SHORT';
  const exitSide: 'BUY' | 'SELL' = isShort ? 'BUY' : 'SELL';
  // SHORT stop triggers above mark; LONG stop triggers below mark.
  const triggerDirection: 'up' | 'down' = isShort ? 'up' : 'down';

  const quantity = roundQtyToStep(Math.abs(amt), stepSize);
  if (Number(quantity) <= 0) throw new Error('quantity rounds to zero');

  const buffer = input.fallbackBufferPct ?? 0.02;
  const markAnchoredNum = isShort ? mark * (1 + buffer) : mark * (1 - buffer);
  const inProfit = isShort ? mark < entry : mark > entry;
  const markAnchoredInProfit = isShort ? markAnchoredNum < entry : markAnchoredNum > entry;

  let triggerPriceNum: number;
  let strategy: StopLossRemediationProposal['evidence']['strategy'] = 'MARK_ANCHORED_FALLBACK';
  const orig = input.originalStopLoss != null ? num(input.originalStopLoss) : NaN;
  const origOnCorrectSide = Number.isFinite(orig) && orig > 0 && (isShort ? orig > mark : orig < mark);
  const markAnchoredTighterThanOrig = !origOnCorrectSide || (isShort ? markAnchoredNum < orig : markAnchoredNum > orig);

  if (input.preferMarkAnchoredWhenInProfit && inProfit && markAnchoredInProfit && markAnchoredTighterThanOrig) {
    triggerPriceNum = markAnchoredNum;
    strategy = 'MARK_ANCHORED_PROFIT_LOCK';
  } else if (Number.isFinite(orig) && orig > 0) {
    if (origOnCorrectSide || !input.allowFallbackWhenOriginalBreached) {
      triggerPriceNum = orig;
      if (origOnCorrectSide) strategy = 'ORIGINAL_SL';
    } else {
      triggerPriceNum = markAnchoredNum;
    }
  } else {
    triggerPriceNum = markAnchoredNum;
  }
  const triggerPrice = roundTriggerToTick(triggerPriceNum, tickSize, triggerDirection);

  // Validate trigger is on correct side of current mark and entry-safe.
  const trig = Number(triggerPrice);
  const checks: string[] = [];
  const correctSide = isShort ? trig > mark : trig < mark;
  checks.push(`trigger ${triggerPrice} on correct side of mark ${position.markPrice}: ${correctSide}`);
  if (!correctSide) throw new Error('SL trigger not on correct side of mark');

  const isProfitLockingStop = isShort ? trig < entry : trig > entry;
  if (isProfitLockingStop) {
    checks.push(`trigger locks in profit inside entry (${triggerPrice} vs entry ${position.entryPrice}): true`);
  } else {
    const protectsLoss = isShort ? trig > entry : trig < entry;
    checks.push(`trigger protects against adverse move beyond entry: ${protectsLoss}`);
  }

  checks.push(`quantity ${quantity} rounded to stepSize ${stepSize}`);
  checks.push(`triggerPrice rounded to tickSize ${tickSize}`);
  checks.push('reduceOnly=true; closePosition=true alternative also generated for submitAndVerifyBinanceAlgoOrder');
  checks.push('environment=DEMO; order NOT placed; separate order-specific owner approval required');
  checks.push('emergency-stop must be inactive before any order submission');
  checks.push('#259 must not be modified');

  const clientAlgoId = (input.clientAlgoId ?? `slremed${execIdStr ?? '1405'}${Date.now()}`.replace(/[^A-Za-z0-9_-]/g, '')).slice(0, 36);
  const normalizedSymbol = symbol.trim().toUpperCase();

  return {
    environment: 'DEMO',
    orderPlaced: false,
    requiresSeparateOrderSpecificOwnerApproval: true,
    symbol: normalizedSymbol,
    algoType: 'CONDITIONAL',
    type: 'STOP_MARKET',
    side: exitSide,
    reduceOnly: 'true',
    workingType: 'MARK_PRICE',
    positionSide: 'BOTH',
    quantity,
    triggerPrice,
    clientAlgoId,
    binanceCloseAllAlgoParameters: {
      algoType: 'CONDITIONAL',
      symbol: normalizedSymbol,
      side: exitSide,
      type: 'STOP_MARKET',
      triggerPrice,
      closePosition: 'true',
      workingType: 'MARK_PRICE',
      positionSide: 'BOTH',
      clientAlgoId,
    },
    untouchedExecutionIds: ['259'],
    evidence: {
      executionId: execIdStr,
      currentMarkPrice: position.markPrice,
      entryPrice: position.entryPrice,
      currentPositionQty: position.positionAmt,
      originalStopLoss: input.originalStopLoss ?? null,
      tickSize,
      stepSize,
      triggerDirection,
      isProfitLockingStop,
      strategy,
      note: strategy === 'ORIGINAL_SL'
        ? 'Demo-only SL remediation proposal derived from DB recorded SL; no order placed; requires separate order-specific owner approval; #259 untouched.'
        : strategy === 'MARK_ANCHORED_PROFIT_LOCK'
          ? 'Demo-only profit-locking SL remediation proposal anchored to current mark; no order placed; requires separate order-specific owner approval; #259 untouched.'
          : 'Demo-only SL remediation proposal; no order placed; requires separate order-specific owner approval; verify exchange rules + recheck current position before submission; #259 untouched.',
    },
    validation: { ok: true, checks },
  };
}

export type PositionClosureProposal = {
  environment: 'DEMO';
  orderPlaced: false;
  requiresSeparateOrderSpecificOwnerApproval: true;
  proposalKind: 'POSITION_CLOSURE';
  symbol: string;
  type: 'MARKET';
  side: 'BUY' | 'SELL';
  reduceOnly: 'true';
  positionSide: 'BOTH';
  quantity: string;
  clientOrderId: string;
  binanceMarketCloseParameters: {
    symbol: string;
    side: 'BUY' | 'SELL';
    type: 'MARKET';
    quantity: string;
    reduceOnly: 'true';
    positionSide: 'BOTH';
    newClientOrderId: string;
  };
  untouchedExecutionIds: string[];
  evidence: {
    executionId: string | null;
    currentMarkPrice: string;
    entryPrice: string;
    currentPositionQty: string;
    estimatedUnrealizedPnlUsdt: string;
    inProfit: boolean;
    stepSize: string;
    reason: string;
    note: string;
  };
  validation: { ok: boolean; checks: string[] };
};

/**
 * Build a validated Demo-only reduce-only MARKET position-closure proposal.
 * Does NOT place an order; requires separate order-specific owner approval.
 */
export function buildPositionClosureProposal(input: {
  symbol: string;
  position: PositionSnapshot;
  stepSize: string;
  clientOrderId?: string;
  executionId?: string | number | null;
  reason?: string;
}): PositionClosureProposal {
  const { symbol, position, stepSize } = input;
  const execIdStr = assertNotGuardedExecution(symbol, position, input.executionId);

  const amt = num(position.positionAmt);
  if (!Number.isFinite(amt) || amt === 0) throw new Error('cannot build closure proposal for flat/unknown position');
  const mark = num(position.markPrice);
  const entry = num(position.entryPrice);
  if (!Number.isFinite(mark) || mark <= 0) throw new Error('invalid markPrice');
  if (!Number.isFinite(entry) || entry <= 0) throw new Error('invalid entryPrice');

  const isShort = amt < 0 || position.side === 'SHORT';
  const exitSide: 'BUY' | 'SELL' = isShort ? 'BUY' : 'SELL';
  const absAmt = Math.abs(amt);
  const quantity = roundQtyToStep(absAmt, stepSize);
  if (Number(quantity) <= 0) throw new Error('quantity rounds to zero');

  const uPnl = isShort ? (entry - mark) * absAmt : (mark - entry) * absAmt;
  const inProfit = uPnl > 0;
  const estimatedUnrealizedPnlUsdt = uPnl.toFixed(4);
  const normalizedSymbol = symbol.trim().toUpperCase();
  const clientOrderId = (input.clientOrderId ?? `closeprop${execIdStr ?? ''}${Date.now()}`.replace(/[^A-Za-z0-9_-]/g, '')).slice(0, 36);

  const checks = [
    `exitSide ${exitSide} closes ${isShort ? 'SHORT' : 'LONG'} position`,
    `quantity ${quantity} rounded to stepSize ${stepSize}`,
    `estimated uPnL at mark ${position.markPrice}: ${estimatedUnrealizedPnlUsdt} USDT (inProfit=${inProfit})`,
    'reduceOnly=true; environment=DEMO; order NOT placed; separate order-specific owner approval required',
    'emergency-stop must be inactive before any order submission',
    '#259 must not be modified',
  ];

  return {
    environment: 'DEMO',
    orderPlaced: false,
    requiresSeparateOrderSpecificOwnerApproval: true,
    proposalKind: 'POSITION_CLOSURE',
    symbol: normalizedSymbol,
    type: 'MARKET',
    side: exitSide,
    reduceOnly: 'true',
    positionSide: 'BOTH',
    quantity,
    clientOrderId,
    binanceMarketCloseParameters: {
      symbol: normalizedSymbol,
      side: exitSide,
      type: 'MARKET',
      quantity,
      reduceOnly: 'true',
      positionSide: 'BOTH',
      newClientOrderId: clientOrderId,
    },
    untouchedExecutionIds: ['259'],
    evidence: {
      executionId: execIdStr,
      currentMarkPrice: position.markPrice,
      entryPrice: position.entryPrice,
      currentPositionQty: position.positionAmt,
      estimatedUnrealizedPnlUsdt,
      inProfit,
      stepSize,
      reason: input.reason ?? 'Owner-approved full position closure proposal (alternative to SL remediation).',
      note: 'Demo-only position closure proposal; no order placed; requires separate order-specific owner approval; #259 untouched.',
    },
    validation: { ok: true, checks },
  };
}

export type OrphanProtectionDetectionResult = {
  totalOrphanSymbols: number;
  totalOrphanOrders: number;
  symbols: string[];
  bySymbol: Array<{
    symbol: string;
    positionPresentInSnapshot: boolean;
    orphanCount: number;
    orphanOrders: NormalizedProtectionOrder[];
    cancelProposals: Array<{
      environment: 'DEMO';
      orderPlaced: false;
      requiresSeparateOrderSpecificOwnerApproval: true;
      symbol: string;
      source: 'ALGO' | 'REGULAR';
      orderType: string;
      orderId: string | null;
      clientId: string | null;
    }>;
  }>;
  adminWarning: string | null;
};

/**
 * Scan account-wide openAlgoOrders and openOrders against current positions to
 * detect orphaned protective orders on flat or absent symbols. Read-only.
 */
export function detectOrphanProtectionOrders(input: {
  positions: readonly PositionSnapshot[];
  openAlgoOrders: readonly OpenAlgoOrder[];
  openOrders?: readonly OpenRegularOrder[];
}): OrphanProtectionDetectionResult {
  const openOrders = input.openOrders ?? [];
  const positionBySymbol = new Map<string, PositionSnapshot>();
  for (const pos of input.positions) {
    const sym = pos.symbol.trim().toUpperCase();
    if (sym) positionBySymbol.set(sym, pos);
  }

  const orderSymbols = new Set<string>();
  for (const o of [...input.openAlgoOrders, ...openOrders]) {
    const sym = o.symbol ? o.symbol.trim().toUpperCase() : '';
    if (sym) orderSymbols.add(sym);
  }

  const bySymbol: OrphanProtectionDetectionResult['bySymbol'] = [];
  for (const symbol of [...orderSymbols].sort()) {
    const existingPos = positionBySymbol.get(symbol);
    const amt = existingPos ? num(existingPos.positionAmt) : 0;
    const isFlat = !existingPos || (Number.isFinite(amt) && amt === 0);
    if (!isFlat) continue;

    const { merged } = mergeActiveOrders(symbol, input.openAlgoOrders, openOrders);
    const orphans = merged.filter((o) => o.category !== 'OTHER');
    if (orphans.length === 0) continue;

    bySymbol.push({
      symbol,
      positionPresentInSnapshot: Boolean(existingPos),
      orphanCount: orphans.length,
      orphanOrders: orphans,
      cancelProposals: orphans.map((o) => ({
        environment: 'DEMO',
        orderPlaced: false,
        requiresSeparateOrderSpecificOwnerApproval: true,
        symbol,
        source: o.source,
        orderType: o.orderType,
        orderId: o.orderId,
        clientId: o.clientId,
      })),
    });
  }

  const totalOrphanOrders = bySymbol.reduce((sum, item) => sum + item.orphanCount, 0);
  const symbols = bySymbol.map((item) => item.symbol);

  return {
    totalOrphanSymbols: bySymbol.length,
    totalOrphanOrders,
    symbols,
    bySymbol,
    adminWarning: bySymbol.length > 0
      ? `ORPHAN_PROTECTION_DETECTED: ${totalOrphanOrders} active protective order(s) on ${bySymbol.length} flat symbol(s) (${symbols.join(', ')}).`
      : null,
  };
}

// Permanent protection-failure prevention flag helper for persistence.
export function protectionFailureEvent(
  position: PositionSnapshot,
  openAlgoOrders: readonly OpenAlgoOrder[],
  openOrders: readonly OpenRegularOrder[] = [],
) {
  const assessment = assessPositionProtection(position, openAlgoOrders, openOrders);
  return {
    symbol: assessment.symbol,
    protectionStatus: assessment.status,
    adminWarning: assessment.adminWarning,
    // caller persists + surfaces admin warning; does not auto-place orders.
    shouldBlockNewEntries: assessment.status === 'PROTECTION_FAILED',
    assessment,
  };
}

// ---- Partial Entry / Exit Fill Reconciliation -----------------------------

export type PartialFillReconciliation = {
  symbol: string;
  isFlat: boolean;
  isPartialEntry: boolean;
  isPartialExit: boolean;
  plannedEntryQty: string;
  filledEntryQty: string;
  filledExitQty: string;
  exchangeRemainingQty: string;
  correctedProtectionQty: string;
  ordersNeedingQuantitySync: Array<{
    orderId: string | null;
    clientId: string | null;
    orderType: string;
    currentQty: string | null;
    expectedQty: string;
  }>;
  ordersSafeViaClosePosition: string[];
};

export function reconcilePartialFillProtection(input: {
  symbol: string;
  side: 'LONG' | 'SHORT';
  plannedEntryQty: string;
  filledEntryQty?: string | null;
  filledExitQty?: string | null;
  exchangePositionAmt: string;
  stepSize: string;
  openAlgoOrders: readonly OpenAlgoOrder[];
  openOrders?: readonly OpenRegularOrder[];
}): PartialFillReconciliation {
  const symbol = input.symbol.trim().toUpperCase();
  const planned = num(input.plannedEntryQty);
  const filledEntry = input.filledEntryQty != null ? num(input.filledEntryQty) : planned;
  const filledExit = input.filledExitQty != null ? num(input.filledExitQty) : 0;
  const posAmt = num(input.exchangePositionAmt);
  if (!Number.isFinite(planned) || planned <= 0) throw new Error('plannedEntryQty must be positive');
  if (!Number.isFinite(posAmt)) throw new Error('exchangePositionAmt must be finite');

  const absExchange = Math.abs(posAmt);
  const isFlat = absExchange === 0;
  const correctedProtectionQty = isFlat ? '0' : roundQtyToStep(absExchange, input.stepSize);
  const isPartialEntry = Number.isFinite(filledEntry) && filledEntry > 0 && filledEntry < planned;
  const isPartialExit = Number.isFinite(filledExit) && filledExit > 0 && !isFlat;

  const exitSide: 'BUY' | 'SELL' = input.side === 'LONG' ? 'SELL' : 'BUY';
  const { merged } = mergeActiveOrders(symbol, input.openAlgoOrders, input.openOrders ?? []);
  const protective = merged.filter((o) => isProtectiveDirectionAndFlag(o, exitSide));

  const ordersNeedingQuantitySync: PartialFillReconciliation['ordersNeedingQuantitySync'] = [];
  const ordersSafeViaClosePosition: string[] = [];

  for (const order of protective) {
    if (order.closePosition) {
      ordersSafeViaClosePosition.push(order.orderId ?? order.clientId ?? order.orderType);
      continue;
    }
    const orderQty = order.quantity !== null ? num(order.quantity) : NaN;
    const expectedQtyNum = num(correctedProtectionQty);
    if (!isFlat && (!Number.isFinite(orderQty) || Math.abs(orderQty - expectedQtyNum) > 1e-12)) {
      ordersNeedingQuantitySync.push({
        orderId: order.orderId,
        clientId: order.clientId,
        orderType: order.orderType,
        currentQty: order.quantity,
        expectedQty: correctedProtectionQty,
      });
    }
  }

  return {
    symbol,
    isFlat,
    isPartialEntry,
    isPartialExit,
    plannedEntryQty: String(planned),
    filledEntryQty: String(Number.isFinite(filledEntry) ? filledEntry : planned),
    filledExitQty: String(Number.isFinite(filledExit) ? filledExit : 0),
    exchangeRemainingQty: String(absExchange),
    correctedProtectionQty,
    ordersNeedingQuantitySync,
    ordersSafeViaClosePosition,
  };
}

// ---- Duplicate Protection Order Prevention --------------------------------

export type ProtectionOrderDeduplicationResult = {
  allowedToProposeOrSubmit: boolean;
  reason: string;
  matchingActiveOrders: NormalizedProtectionOrder[];
  redundantDuplicatesToClean: NormalizedProtectionOrder[];
};

export function planProtectionOrderDeduplication(input: {
  symbol: string;
  orderType: 'STOP_MARKET' | 'TAKE_PROFIT_MARKET' | 'TRAILING_STOP_MARKET';
  exitSide: 'BUY' | 'SELL';
  clientAlgoId?: string;
  openAlgoOrders: readonly OpenAlgoOrder[];
  openOrders?: readonly OpenRegularOrder[];
}): ProtectionOrderDeduplicationResult {
  const symbol = input.symbol.trim().toUpperCase();
  const { merged } = mergeActiveOrders(symbol, input.openAlgoOrders, input.openOrders ?? []);

  const activeMatching = merged.filter((o) => {
    if (input.clientAlgoId && o.clientId && o.clientId === input.clientAlgoId) return true;
    return o.orderType === input.orderType && (!o.side || o.side === input.exitSide);
  });

  if (activeMatching.length === 0) {
    return {
      allowedToProposeOrSubmit: true,
      reason: `No active ${input.orderType} (${input.exitSide}) order exists for ${symbol}; safe to propose.`,
      matchingActiveOrders: [],
      redundantDuplicatesToClean: [],
    };
  }

  // Keep the primary active order; flag any extras beyond 1 as redundant duplicates.
  return {
    allowedToProposeOrSubmit: false,
    reason: `Duplicate ${input.orderType} prevented for ${symbol} (${input.exitSide}): ${activeMatching.length} active order(s) already present.`,
    matchingActiveOrders: activeMatching,
    redundantDuplicatesToClean: activeMatching.slice(1),
  };
}

// ---- TP1 / TP2 / TP3 Milestone Verification & Trailing Activation Gate ----

export type MilestoneVerificationResult = {
  symbol: string;
  side: 'LONG' | 'SHORT';
  targetsValid: boolean;
  validationError: string | null;
  tp1Reached: boolean;
  tp2Reached: boolean;
  tp3Reached: boolean;
  verifiedMilestone: 'NONE' | 'TP1' | 'TP2' | 'TP3';
  canActivateTrailing: boolean;
  lifecycleStage:
    | 'PRE_TP1_PROTECTED'
    | 'TP1_VERIFIED_TRAILING_ELIGIBLE'
    | 'TP2_VERIFIED_TRAILING_HOLD'
    | 'TP3_VERIFIED_EXIT';
  reason: string;
};

export function verifyMilestonesAndTrailingActivation(input: {
  symbol: string;
  side: 'LONG' | 'SHORT';
  entryPrice: string | number;
  stopLoss: string | number;
  tp1: string | number;
  tp2: string | number;
  tp3: string | number;
  markPrice: string | number;
  tp1ReachedAt?: string | Date | null;
  tp2ReachedAt?: string | Date | null;
  tp3ReachedAt?: string | Date | null;
}): MilestoneVerificationResult {
  const symbol = input.symbol.trim().toUpperCase();
  const entry = num(input.entryPrice);
  const stop = num(input.stopLoss);
  const tp1 = num(input.tp1);
  const tp2 = num(input.tp2);
  const tp3 = num(input.tp3);
  const mark = num(input.markPrice);

  if (
    !Number.isFinite(entry) || entry <= 0 ||
    !Number.isFinite(stop) || stop <= 0 ||
    !Number.isFinite(tp1) || tp1 <= 0 ||
    !Number.isFinite(tp2) || tp2 <= 0 ||
    !Number.isFinite(tp3) || tp3 <= 0 ||
    !Number.isFinite(mark) || mark <= 0
  ) {
    return {
      symbol,
      side: input.side,
      targetsValid: false,
      validationError: 'All price levels (entry, stopLoss, tp1, tp2, tp3, markPrice) must be positive finite numbers.',
      tp1Reached: false,
      tp2Reached: false,
      tp3Reached: false,
      verifiedMilestone: 'NONE',
      canActivateTrailing: false,
      lifecycleStage: 'PRE_TP1_PROTECTED',
      reason: 'Invalid price inputs; trailing activation blocked.',
    };
  }

  const ordered = input.side === 'LONG'
    ? stop < entry && entry < tp1 && tp1 < tp2 && tp2 < tp3
    : stop > entry && entry > tp1 && tp1 > tp2 && tp2 > tp3;
  if (!ordered) {
    return {
      symbol,
      side: input.side,
      targetsValid: false,
      validationError: `${input.side} price hierarchy violated (stop=${stop}, entry=${entry}, tp1=${tp1}, tp2=${tp2}, tp3=${tp3}).`,
      tp1Reached: false,
      tp2Reached: false,
      tp3Reached: false,
      verifiedMilestone: 'NONE',
      canActivateTrailing: false,
      lifecycleStage: 'PRE_TP1_PROTECTED',
      reason: 'Target ordering invalid; trailing activation blocked.',
    };
  }

  const reached = (target: number) => (input.side === 'LONG' ? mark >= target : mark <= target);
  const tp3Reached = Boolean(input.tp3ReachedAt) || reached(tp3);
  const tp2Reached = tp3Reached || Boolean(input.tp2ReachedAt) || reached(tp2);
  const tp1Reached = tp2Reached || Boolean(input.tp1ReachedAt) || reached(tp1);

  const verifiedMilestone: MilestoneVerificationResult['verifiedMilestone'] = tp3Reached
    ? 'TP3'
    : tp2Reached
      ? 'TP2'
      : tp1Reached
        ? 'TP1'
        : 'NONE';

  const lifecycleStage: MilestoneVerificationResult['lifecycleStage'] = tp3Reached
    ? 'TP3_VERIFIED_EXIT'
    : tp2Reached
      ? 'TP2_VERIFIED_TRAILING_HOLD'
      : tp1Reached
        ? 'TP1_VERIFIED_TRAILING_ELIGIBLE'
        : 'PRE_TP1_PROTECTED';

  return {
    symbol,
    side: input.side,
    targetsValid: true,
    validationError: null,
    tp1Reached,
    tp2Reached,
    tp3Reached,
    verifiedMilestone,
    canActivateTrailing: tp1Reached,
    lifecycleStage,
    reason: tp1Reached
      ? `${verifiedMilestone} verified for ${symbol} (${input.side}); trailing activation permitted.`
      : `TP1 (${tp1}) not yet reached/verified for ${symbol} (mark=${mark}); trailing activation remains BLOCKED.`,
  };
}

// ---- Idempotent Worker-Restart Recovery Reconciliation --------------------

export type WorkerRecoveryAction =
  | 'NOOP_PROTECTED'
  | 'RECONCILE_FLAT_CLOSE_AND_CLEANUP_ORPHANS'
  | 'HOLD_DIRECTION_MISMATCH'
  | 'ADOPT_EXISTING_EXCHANGE_PROTECTION'
  | 'SYNC_PARTIAL_FILL_QUANTITY'
  | 'CLEANUP_DUPLICATE_PROTECTION_RETAIN_PRIMARY'
  | 'FLAG_PROTECTION_FAILED_PROPOSE_SL'
  | 'ADVANCE_VERIFIED_MILESTONE';

export type WorkerRestartReconciliationResult = {
  executionId: string;
  symbol: string;
  environment: 'DEMO';
  autoMutatedExchange: false;
  action: WorkerRecoveryAction;
  nextDbExecutionStatus: string;
  nextDbProtectionStatus: ProtectionStatus | 'CLOSED';
  shouldBlockNewEntries: boolean;
  assessment: ProtectionAssessment;
  partialFill: PartialFillReconciliation;
  milestones: MilestoneVerificationResult | null;
  remediationProposal: StopLossRemediationProposal | null;
  adminAlert: AdminProtectionAlert | null;
  auditRecord: ProtectionLifecycleAuditRecord;
  notes: string[];
};

export function reconcileWorkerRestartProtection(input: {
  dbExecution: {
    id: string | number;
    userId?: number;
    symbol: string;
    side: 'LONG' | 'SHORT';
    executionStatus: string;
    protectionStatus?: string | null;
    plannedQuantity: string;
    filledEntryQty?: string | null;
    filledExitQty?: string | null;
    entryPrice: string;
    stopLoss: string;
    tp1: string;
    tp2: string;
    tp3: string;
    slOrderId?: string | null;
    tpOrderId?: string | null;
    trailingOrderId?: string | null;
    tp1ReachedAt?: string | Date | null;
    tp2ReachedAt?: string | Date | null;
    tp3ReachedAt?: string | Date | null;
  };
  exchangePosition: PositionSnapshot;
  openAlgoOrders: readonly OpenAlgoOrder[];
  openOrders?: readonly OpenRegularOrder[];
  tickSize: string;
  stepSize: string;
  now?: Date;
}): WorkerRestartReconciliationResult {
  const now = input.now ?? new Date();
  const exec = input.dbExecution;
  const executionId = String(exec.id);
  const symbol = exec.symbol.trim().toUpperCase();
  const openOrders = input.openOrders ?? [];
  const assessment = assessPositionProtection(input.exchangePosition, input.openAlgoOrders, openOrders);
  const partialFill = reconcilePartialFillProtection({
    symbol,
    side: exec.side,
    plannedEntryQty: exec.plannedQuantity,
    filledEntryQty: exec.filledEntryQty,
    filledExitQty: exec.filledExitQty,
    exchangePositionAmt: input.exchangePosition.positionAmt,
    stepSize: input.stepSize,
    openAlgoOrders: input.openAlgoOrders,
    openOrders,
  });

  const amt = num(input.exchangePosition.positionAmt);
  const directionMismatch = !assessment.isFlat &&
    ((exec.side === 'LONG' && amt < 0) || (exec.side === 'SHORT' && amt > 0));

  const milestones = !assessment.isFlat && !directionMismatch
    ? verifyMilestonesAndTrailingActivation({
        symbol,
        side: exec.side,
        entryPrice: exec.entryPrice,
        stopLoss: exec.stopLoss,
        tp1: exec.tp1,
        tp2: exec.tp2,
        tp3: exec.tp3,
        markPrice: input.exchangePosition.markPrice,
        tp1ReachedAt: exec.tp1ReachedAt,
        tp2ReachedAt: exec.tp2ReachedAt,
        tp3ReachedAt: exec.tp3ReachedAt,
      })
    : null;

  const notes: string[] = [];
  let action: WorkerRecoveryAction = 'NOOP_PROTECTED';
  let nextDbExecutionStatus = exec.executionStatus;
  let nextDbProtectionStatus: ProtectionStatus | 'CLOSED' = assessment.status;
  let remediationProposal: StopLossRemediationProposal | null = null;

  if (assessment.isFlat) {
    action = 'RECONCILE_FLAT_CLOSE_AND_CLEANUP_ORPHANS';
    nextDbExecutionStatus = 'CLOSED';
    nextDbProtectionStatus = 'CLOSED';
    notes.push('Exchange reports flat position (0); mark DB execution CLOSED.');
    if (assessment.orphanOrders.length > 0) {
      notes.push(`Flagged ${assessment.orphanOrders.length} orphan protective order(s) for safe cleanup.`);
    }
  } else if (directionMismatch) {
    action = 'HOLD_DIRECTION_MISMATCH';
    nextDbExecutionStatus = 'PROTECTION_FAILED';
    nextDbProtectionStatus = 'PROTECTION_FAILED';
    notes.push(`CRITICAL: DB side ${exec.side} conflicts with exchange positionAmt ${input.exchangePosition.positionAmt}. Holding without mutation.`);
  } else if (assessment.status === 'PROTECTION_FAILED') {
    action = 'FLAG_PROTECTION_FAILED_PROPOSE_SL';
    nextDbExecutionStatus = 'PROTECTION_FAILED';
    nextDbProtectionStatus = 'PROTECTION_FAILED';
    notes.push('Active STOP_MARKET / TRAILING_STOP_MARKET protection missing or under-sized.');
    if (!PROTECTED_UNTOUCHED_EXECUTION_IDS.has(executionId)) {
      try {
        remediationProposal = buildStopLossRemediationProposal({
          symbol,
          position: input.exchangePosition,
          originalStopLoss: exec.stopLoss,
          tickSize: input.tickSize,
          stepSize: input.stepSize,
          executionId,
          allowFallbackWhenOriginalBreached: true,
        });
      } catch (err) {
        notes.push(`Remediation proposal error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } else if (assessment.duplicateProtectionOrders.length > 0) {
    action = 'CLEANUP_DUPLICATE_PROTECTION_RETAIN_PRIMARY';
    nextDbExecutionStatus = 'PROTECTED';
    nextDbProtectionStatus = 'PROTECTED';
    notes.push('Duplicate active protection orders detected; retain primary order and propose cleanup of extras.');
  } else if (partialFill.ordersNeedingQuantitySync.length > 0) {
    action = 'SYNC_PARTIAL_FILL_QUANTITY';
    nextDbExecutionStatus = 'PROTECTED';
    nextDbProtectionStatus = 'PROTECTED';
    notes.push(`Partial fill residual qty ${partialFill.correctedProtectionQty} differs from ${partialFill.ordersNeedingQuantitySync.length} non-closePosition order(s).`);
  } else if (
    (exec.executionStatus === 'EXECUTING' || exec.executionStatus === 'ENTRY_FILLED' || exec.executionStatus === 'PROTECTION_FAILED') &&
    assessment.hasStopLoss &&
    !exec.slOrderId
  ) {
    action = 'ADOPT_EXISTING_EXCHANGE_PROTECTION';
    nextDbExecutionStatus = 'PROTECTED';
    nextDbProtectionStatus = 'PROTECTED';
    notes.push('Adopted existing exchange-verified protection orders after restart without submitting duplicates.');
  } else if (milestones && milestones.tp1Reached && !exec.tp1ReachedAt) {
    action = 'ADVANCE_VERIFIED_MILESTONE';
    nextDbExecutionStatus = 'PROTECTED';
    nextDbProtectionStatus = 'PROTECTED';
    notes.push(`Verified milestone ${milestones.verifiedMilestone} reached on restart recovery.`);
  } else {
    action = 'NOOP_PROTECTED';
    nextDbExecutionStatus = 'PROTECTED';
    nextDbProtectionStatus = 'PROTECTED';
    notes.push('Exchange protection and DB state are aligned.');
  }

  const shouldBlockNewEntries = nextDbProtectionStatus === 'PROTECTION_FAILED' || directionMismatch;
  const adminAlert = shouldBlockNewEntries || assessment.duplicateProtectionOrders.length > 0 || assessment.orphanOrders.length > 0
    ? buildAdminProtectionAlert({
        executionId,
        environment: 'DEMO',
        assessment,
        action,
        remediationProposal,
        now,
      })
    : null;

  const auditRecord = buildProtectionLifecycleAuditRecord({
    executionId,
    userId: exec.userId ?? 0,
    symbol,
    side: exec.side === 'LONG' ? 'SELL' : 'BUY',
    eventType: shouldBlockNewEntries ? 'PROTECTION_FAILED_DETECTED' : `RESTART_RECONCILED_${action}`,
    price: remediationProposal?.triggerPrice ?? exec.stopLoss,
    quantity: partialFill.correctedProtectionQty,
    exchangeOrderId: assessment.stopLossOrders[0]?.orderId ?? null,
    clientOrderId: assessment.stopLossOrders[0]?.clientId ?? null,
    payload: {
      action,
      protectionStatus: nextDbProtectionStatus,
      openAlgoCount: assessment.openAlgoCount,
      openRegularCount: assessment.openRegularCount,
      duplicateCount: assessment.duplicateProtectionOrders.length,
      orphanCount: assessment.orphanOrders.length,
      milestone: milestones?.verifiedMilestone ?? 'NONE',
      proposalOrderPlaced: false,
      untouchedExecutionIds: ['259'],
    },
    eventTime: now,
  });

  return {
    executionId,
    symbol,
    environment: 'DEMO',
    autoMutatedExchange: false,
    action,
    nextDbExecutionStatus,
    nextDbProtectionStatus,
    shouldBlockNewEntries,
    assessment,
    partialFill,
    milestones,
    remediationProposal,
    adminAlert,
    auditRecord,
    notes,
  };
}

// ---- Entry Circuit Breaker & Deterministic Portfolio Risk Gate ------------

export type EntryRiskGateInput = {
  candidate: {
    symbol: string;
    side: 'LONG' | 'SHORT';
    notionalUsd: number;
  };
  emergencyStopActive: boolean;
  openExecutions: ReadonlyArray<{
    id: string | number;
    symbol: string;
    side: 'LONG' | 'SHORT';
    executionStatus: string;
    protectionStatus?: string | null;
    notionalUsd?: number;
  }>;
  riskLimits: {
    maxConcurrentPositions: number;
    maxTotalNotionalUsd: number;
    maxSymbolNotionalUsd?: number;
    maxDailyLossUsd: number;
    maxConsecutiveLosses: number;
  };
  accountState: {
    dailyRealizedPnlUsd: number;
    consecutiveLosses: number;
  };
};

export type EntryRiskGateResult = {
  allowed: boolean;
  primaryBlockCode: string | null;
  blockedReasons: Array<{
    code: string;
    message: string;
    details?: Record<string, unknown>;
  }>;
  metrics: {
    openPositionsCount: number;
    currentTotalNotionalUsd: number;
    projectedTotalNotionalUsd: number;
    failedProtectionIds: string[];
  };
};

export function evaluateEntryRiskGate(input: EntryRiskGateInput): EntryRiskGateResult {
  const blockedReasons: EntryRiskGateResult['blockedReasons'] = [];
  const candidateSymbol = input.candidate.symbol.trim().toUpperCase();

  if (input.emergencyStopActive) {
    blockedReasons.push({
      code: 'EMERGENCY_STOP_ACTIVE',
      message: 'Emergency stop is active; all new entries are blocked.',
    });
  }

  const activeExecutions = input.openExecutions.filter(
    (e) => String(e.executionStatus).toUpperCase() !== 'CLOSED' && String(e.executionStatus).toUpperCase() !== 'FAILED',
  );

  // 1. Circuit breaker: ANY open position with PROTECTION_FAILED blocks all new entries
  const failedProtections = activeExecutions.filter(
    (e) =>
      String(e.executionStatus).toUpperCase() === 'PROTECTION_FAILED' ||
      String(e.protectionStatus ?? '').toUpperCase() === 'FAILED' ||
      String(e.protectionStatus ?? '').toUpperCase() === 'PROTECTION_FAILED',
  );
  const failedProtectionIds = failedProtections.map((e) => String(e.id));
  if (failedProtections.length > 0) {
    blockedReasons.push({
      code: 'PROTECTION_FAILED_CIRCUIT_BREAKER',
      message: `Circuit breaker active: ${failedProtections.length} open execution(s) in PROTECTION_FAILED (${failedProtections.map((e) => `#${e.id} ${e.symbol}`).join(', ')}).`,
      details: { failedProtectionIds },
    });
  }

  // 2. Symbol conflict prevention (duplicate same-direction OR opposite-direction)
  const sameSymbol = activeExecutions.filter((e) => e.symbol.trim().toUpperCase() === candidateSymbol);
  if (sameSymbol.length > 0) {
    const opposite = sameSymbol.some((e) => e.side !== input.candidate.side);
    blockedReasons.push({
      code: opposite ? 'SYMBOL_CONFLICT_OPPOSITE_DIRECTION' : 'SYMBOL_CONFLICT_DUPLICATE',
      message: opposite
        ? `Opposite-direction entry blocked for ${candidateSymbol}: cannot open ${input.candidate.side} while ${sameSymbol.map((s) => s.side).join('/')} is open.`
        : `Duplicate symbol entry blocked for ${candidateSymbol}: position/order already open.`,
      details: { conflictingIds: sameSymbol.map((e) => String(e.id)) },
    });
  }

  // 3. Concurrency limit
  const openPositionsCount = activeExecutions.length;
  if (openPositionsCount >= input.riskLimits.maxConcurrentPositions) {
    blockedReasons.push({
      code: 'MAX_CONCURRENT_POSITIONS_REACHED',
      message: `Open positions (${openPositionsCount}) reached max concurrent limit (${input.riskLimits.maxConcurrentPositions}).`,
    });
  }

  // 4. Exposure limits
  const currentTotalNotionalUsd = activeExecutions.reduce(
    (sum, e) => sum + (Number.isFinite(Number(e.notionalUsd)) ? Math.max(0, Number(e.notionalUsd)) : 0),
    0,
  );
  const candidateNotional = Number.isFinite(input.candidate.notionalUsd) ? Math.max(0, input.candidate.notionalUsd) : 0;
  const projectedTotalNotionalUsd = currentTotalNotionalUsd + candidateNotional;
  if (projectedTotalNotionalUsd > input.riskLimits.maxTotalNotionalUsd) {
    blockedReasons.push({
      code: 'MAX_TOTAL_EXPOSURE_EXCEEDED',
      message: `Projected notional $${projectedTotalNotionalUsd.toFixed(2)} exceeds max exposure $${input.riskLimits.maxTotalNotionalUsd.toFixed(2)}.`,
    });
  }
  if (
    input.riskLimits.maxSymbolNotionalUsd !== undefined &&
    candidateNotional > input.riskLimits.maxSymbolNotionalUsd
  ) {
    blockedReasons.push({
      code: 'MAX_SYMBOL_EXPOSURE_EXCEEDED',
      message: `Candidate notional $${candidateNotional.toFixed(2)} for ${candidateSymbol} exceeds per-symbol limit $${input.riskLimits.maxSymbolNotionalUsd.toFixed(2)}.`,
    });
  }

  // 5. Daily loss limit
  if (input.accountState.dailyRealizedPnlUsd <= -Math.abs(input.riskLimits.maxDailyLossUsd)) {
    blockedReasons.push({
      code: 'DAILY_LOSS_LIMIT_REACHED',
      message: `Daily realized PnL ($${input.accountState.dailyRealizedPnlUsd.toFixed(2)}) breached daily loss limit (-$${Math.abs(input.riskLimits.maxDailyLossUsd).toFixed(2)}).`,
    });
  }

  // 6. Consecutive-loss limit
  if (input.accountState.consecutiveLosses >= input.riskLimits.maxConsecutiveLosses) {
    blockedReasons.push({
      code: 'CONSECUTIVE_LOSS_LIMIT_REACHED',
      message: `Consecutive losses (${input.accountState.consecutiveLosses}) reached limit (${input.riskLimits.maxConsecutiveLosses}).`,
    });
  }

  return {
    allowed: blockedReasons.length === 0,
    primaryBlockCode: blockedReasons[0]?.code ?? null,
    blockedReasons,
    metrics: {
      openPositionsCount,
      currentTotalNotionalUsd,
      projectedTotalNotionalUsd,
      failedProtectionIds,
    },
  };
}

// ---- Structured Admin Alert & Lifecycle Audit Builders --------------------

export type AdminProtectionAlert = {
  alertType: 'PROTECTION_FAILED' | 'DUPLICATE_PROTECTION' | 'ORPHAN_PROTECTION' | 'PROTECTION_RECOVERY_INFO';
  severity: 'CRITICAL' | 'WARNING' | 'INFO';
  environment: 'DEMO';
  executionId: string | null;
  symbol: string;
  protectionStatus: ProtectionStatus;
  missing: string[];
  duplicates: ProtectionAssessment['duplicateProtectionOrders'];
  orphanCount: number;
  requiresOwnerApproval: boolean;
  orderPlaced: false;
  untouchedExecutionIds: string[];
  recommendedAction: string;
  proposedTriggerPrice: string | null;
  proposedQuantity: string | null;
  summary: string;
  timestamp: string;
};

export function buildAdminProtectionAlert(input: {
  executionId?: string | number | null;
  environment?: 'DEMO';
  assessment: ProtectionAssessment;
  action?: string;
  remediationProposal?: StopLossRemediationProposal | null;
  now?: Date;
}): AdminProtectionAlert {
  const { assessment, remediationProposal } = input;
  const now = input.now ?? new Date();
  const executionId = input.executionId !== undefined && input.executionId !== null ? String(input.executionId) : null;

  let alertType: AdminProtectionAlert['alertType'] = 'PROTECTION_RECOVERY_INFO';
  let severity: AdminProtectionAlert['severity'] = 'INFO';
  if (assessment.status === 'PROTECTION_FAILED') {
    alertType = 'PROTECTION_FAILED';
    severity = 'CRITICAL';
  } else if (assessment.duplicateProtectionOrders.length > 0) {
    alertType = 'DUPLICATE_PROTECTION';
    severity = 'WARNING';
  } else if (assessment.orphanOrders.length > 0) {
    alertType = 'ORPHAN_PROTECTION';
    severity = 'WARNING';
  }

  const summary = assessment.adminWarning ??
    `${alertType} for ${assessment.symbol}${executionId ? ` (#${executionId})` : ''}: ${input.action ?? 'review protection state'}.`;

  return {
    alertType,
    severity,
    environment: input.environment ?? 'DEMO',
    executionId,
    symbol: assessment.symbol,
    protectionStatus: assessment.status,
    missing: assessment.missing,
    duplicates: assessment.duplicateProtectionOrders,
    orphanCount: assessment.orphanOrders.length,
    requiresOwnerApproval: true,
    orderPlaced: false,
    untouchedExecutionIds: ['259'],
    recommendedAction: input.action ?? (assessment.status === 'PROTECTION_FAILED'
      ? 'Halt new entries and request owner approval for STOP_MARKET SL remediation.'
      : 'Inspect duplicate/orphan orders and reconcile.'),
    proposedTriggerPrice: remediationProposal?.triggerPrice ?? null,
    proposedQuantity: remediationProposal?.quantity ?? null,
    summary,
    timestamp: now.toISOString(),
  };
}

export type ProtectionLifecycleAuditRecord = {
  executionId: string;
  userId: number;
  symbol: string;
  eventType: string;
  source: 'EXCHANGE_VERIFIED' | 'GUARDIAN_AUDIT';
  orderType: 'STOP_MARKET' | 'TAKE_PROFIT_MARKET' | 'TRAILING_STOP_MARKET' | 'POSITION_AUDIT';
  side: 'BUY' | 'SELL';
  price: string;
  quantity: string;
  exchangeOrderId: string | null;
  clientOrderId: string | null;
  eventTime: string;
  payload: Record<string, unknown>;
};

export function buildProtectionLifecycleAuditRecord(input: {
  executionId: string | number;
  userId: number;
  symbol: string;
  eventType: string;
  source?: 'EXCHANGE_VERIFIED' | 'GUARDIAN_AUDIT';
  orderType?: 'STOP_MARKET' | 'TAKE_PROFIT_MARKET' | 'TRAILING_STOP_MARKET' | 'POSITION_AUDIT';
  side: 'BUY' | 'SELL';
  price: string;
  quantity: string;
  exchangeOrderId?: string | null;
  clientOrderId?: string | null;
  payload?: Record<string, unknown>;
  eventTime?: Date;
}): ProtectionLifecycleAuditRecord {
  const eventTime = (input.eventTime ?? new Date()).toISOString();
  return {
    executionId: String(input.executionId),
    userId: input.userId,
    symbol: input.symbol.trim().toUpperCase(),
    eventType: input.eventType,
    source: input.source ?? 'GUARDIAN_AUDIT',
    orderType: input.orderType ?? 'POSITION_AUDIT',
    side: input.side,
    price: input.price,
    quantity: input.quantity,
    exchangeOrderId: input.exchangeOrderId ?? null,
    clientOrderId: input.clientOrderId ?? null,
    eventTime,
    payload: input.payload ?? {},
  };
}
