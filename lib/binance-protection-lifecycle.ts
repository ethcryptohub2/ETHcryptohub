import { verifyBinanceAlgoOrder, type BinanceTrailingAlgoParameters } from './binance-algo-orders';

export type BinancePositionSnapshot = {
  symbol: string;
  amount: string;
};

export type BinanceProtectionOrder = {
  id: string;
  clientId: string;
};

export type BinanceCloseOrder = {
  status: string;
};

export type BinanceProtectionExchange = {
  getPosition(symbol: string): Promise<BinancePositionSnapshot>;
  closePosition(input: {
    symbol: string;
    side: 'BUY' | 'SELL';
    quantity: string;
    reduceOnly: true;
    clientOrderId: string;
  }): Promise<BinanceCloseOrder>;
  getCloseOrder(symbol: string, clientOrderId: string): Promise<BinanceCloseOrder>;
  getOpenProtectionOrders(symbol: string): Promise<BinanceProtectionOrder[]>;
  cancelProtectionOrder(symbol: string, order: BinanceProtectionOrder): Promise<void>;
};

export class BinanceProtectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BinanceProtectionError';
  }
}

export function assertEmergencyStopInactive(active: boolean, environment: 'DEMO' | 'LIVE') {
  if (active) {
    throw new BinanceProtectionError(`The Binance ${environment} emergency stop is active; new entries are blocked.`);
  }
}

function decimalParts(value: string) {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(value);
  if (!match) throw new BinanceProtectionError('Binance price filters contain an invalid decimal value.');
  return { integer: match[1]!, fraction: match[2] ?? '' };
}

function scaledInteger(value: string, scale: number) {
  const parts = decimalParts(value);
  if (parts.fraction.length > scale) throw new BinanceProtectionError('Price precision exceeds the exchange tick size.');
  return BigInt(parts.integer) * 10n ** BigInt(scale) +
    BigInt((parts.fraction + '0'.repeat(scale)).slice(0, scale) || '0');
}

function formatScaled(value: bigint, scale: number) {
  const factor = 10n ** BigInt(scale);
  const integer = value / factor;
  const fraction = String(value % factor).padStart(scale, '0').replace(/0+$/, '');
  return fraction ? `${integer}.${fraction}` : String(integer);
}

export function getTrailingActivationPrice(
  side: 'LONG' | 'SHORT',
  tp1: string,
  tickSize: string,
) {
  const scale = Math.max(decimalParts(tp1).fraction.length, decimalParts(tickSize).fraction.length);
  const target = scaledInteger(tp1, scale);
  const tick = scaledInteger(tickSize, scale);
  if (target <= 0n || tick <= 0n) throw new BinanceProtectionError('TP1 and Binance tick size must be positive.');
  const ticks = side === 'LONG'
    ? (target + tick - 1n) / tick
    : target / tick;
  return formatScaled(ticks * tick, scale);
}

export function hasReachedTarget(side: 'LONG' | 'SHORT', markPrice: string, targetPrice: string) {
  const mark = Number(markPrice);
  const target = Number(targetPrice);
  if (!Number.isFinite(mark) || !Number.isFinite(target) || mark <= 0 || target <= 0) {
    throw new BinanceProtectionError('Binance returned an invalid mark price or target.');
  }
  return side === 'LONG' ? mark >= target : mark <= target;
}

export function buildTrailingStopOrderParameters(input: {
  symbol: string;
  positionSide: 'LONG' | 'SHORT';
  quantity: string;
  tp1: string;
  tickSize: string;
  clientAlgoId: string;
}): BinanceTrailingAlgoParameters {
  const quantity = Number(input.quantity);
  if (!/^\d+(?:\.\d+)?$/.test(input.quantity) || !Number.isFinite(quantity) || quantity <= 0) {
    throw new BinanceProtectionError('The full position quantity for the trailing stop is invalid.');
  }
  if (!/^[A-Za-z0-9_-]{1,36}$/.test(input.clientAlgoId)) {
    throw new BinanceProtectionError('The trailing-stop client id is invalid.');
  }
  return {
    algoType: 'CONDITIONAL',
    symbol: input.symbol,
    side: input.positionSide === 'LONG' ? 'SELL' : 'BUY',
    type: 'TRAILING_STOP_MARKET',
    activatePrice: getTrailingActivationPrice(input.positionSide, input.tp1, input.tickSize),
    callbackRate: '1',
    quantity: input.quantity,
    reduceOnly: 'true',
    workingType: 'MARK_PRICE',
    positionSide: 'BOTH',
    clientAlgoId: input.clientAlgoId,
  };
}

export function assertTrailingActivationDirection(
  side: 'LONG' | 'SHORT',
  activatePrice: string,
  currentPrice: string,
) {
  const activation = Number(activatePrice);
  const current = Number(currentPrice);
  if (
    !Number.isFinite(activation) ||
    !Number.isFinite(current) ||
    activation <= 0 ||
    current <= 0 ||
    (side === 'LONG' && activation <= current) ||
    (side === 'SHORT' && activation >= current)
  ) {
    throw new BinanceProtectionError(
      `The ${side} trailing activation price must remain beyond the current mark in the closing direction.`,
    );
  }
}

export function verifyTrailingStopOrder(
  order: unknown,
  expected: ReturnType<typeof buildTrailingStopOrderParameters>,
) {
  return verifyBinanceAlgoOrder(order, expected);
}

export async function closePositionAndVerify(
  exchange: Pick<BinanceProtectionExchange, 'getPosition' | 'closePosition' | 'getCloseOrder'>,
  input: {
    symbol: string;
    positionSide: 'LONG' | 'SHORT';
    clientOrderId: string;
    reconcileExistingOrder?: boolean;
  },
) {
  let position = await exchange.getPosition(input.symbol);
  let amount = Number(position.amount);
  if (!/^-?\d+(?:\.\d+)?$/.test(position.amount) || !Number.isFinite(amount)) {
    throw new BinanceProtectionError('Binance returned an invalid position quantity.');
  }
  if (amount === 0) return { closed: true as const, remainingQuantity: '0' };
  if ((input.positionSide === 'LONG' && amount < 0) || (input.positionSide === 'SHORT' && amount > 0)) {
    throw new BinanceProtectionError(`Binance position direction conflicts with ${input.positionSide}; no close order was submitted.`);
  }

  if (input.reconcileExistingOrder) {
    try {
      const existingOrder = await exchange.getCloseOrder(input.symbol, input.clientOrderId);
      position = await exchange.getPosition(input.symbol);
      amount = Number(position.amount);
      if (!/^-?\d+(?:\.\d+)?$/.test(position.amount) || !Number.isFinite(amount)) {
        throw new BinanceProtectionError('Binance returned an invalid position quantity while reconciling the previous close.');
      }
      if (amount === 0) return { closed: true as const, remainingQuantity: '0' };
      return {
        closed: false as const,
        remainingQuantity: position.amount,
        reason: `Existing reduce-only close order is ${existingOrder.status}; no duplicate was submitted.`,
      };
    } catch (error) {
      if (
        typeof error !== 'object' ||
        error === null ||
        !('exchangeCode' in error) ||
        error.exchangeCode !== -2013
      ) {
        position = await exchange.getPosition(input.symbol);
        amount = Number(position.amount);
        if (!/^-?\d+(?:\.\d+)?$/.test(position.amount) || !Number.isFinite(amount)) {
          throw new BinanceProtectionError('Previous close outcome is unknown and Binance position quantity is invalid.');
        }
        if (amount === 0) return { closed: true as const, remainingQuantity: '0' };
        return {
          closed: false as const,
          remainingQuantity: position.amount,
          reason: 'Previous close order could not be reconciled; no duplicate was submitted.',
        };
      }
    }
  }

  const quantity = position.amount.startsWith('-') ? position.amount.slice(1) : position.amount;
  let order: BinanceCloseOrder;
  try {
    order = await exchange.closePosition({
      symbol: input.symbol,
      side: input.positionSide === 'LONG' ? 'SELL' : 'BUY',
      quantity,
      reduceOnly: true,
      clientOrderId: input.clientOrderId,
    });
  } catch {
    try {
      order = await exchange.getCloseOrder(input.symbol, input.clientOrderId);
    } catch {
      position = await exchange.getPosition(input.symbol);
      amount = Number(position.amount);
      if (!/^-?\d+(?:\.\d+)?$/.test(position.amount) || !Number.isFinite(amount)) {
        throw new BinanceProtectionError('Close outcome is unknown and Binance position quantity is invalid.');
      }
      if (amount === 0) return { closed: true as const, remainingQuantity: '0' };
      return {
        closed: false as const,
        remainingQuantity: position.amount,
        reason: 'Close outcome is unknown; do not retry until the order is reconciled.',
      };
    }
  }

  position = await exchange.getPosition(input.symbol);
  amount = Number(position.amount);
  if (!/^-?\d+(?:\.\d+)?$/.test(position.amount) || !Number.isFinite(amount)) {
    throw new BinanceProtectionError('Binance returned an invalid position quantity after the close attempt.');
  }
  if (amount === 0) return { closed: true as const, remainingQuantity: '0' };
  return {
    closed: false as const,
    remainingQuantity: position.amount,
    reason: `Reduce-only close status is ${order.status}; Binance confirms residual position quantity ${position.amount}.`,
  };
}

export async function cancelProtectionAfterFlat(
  exchange: Pick<BinanceProtectionExchange, 'getPosition' | 'getOpenProtectionOrders' | 'cancelProtectionOrder'>,
  symbol: string,
  orderIds: string[],
) {
  const position = await exchange.getPosition(symbol);
  if (!Number.isFinite(Number(position.amount)) || Number(position.amount) !== 0) {
    throw new BinanceProtectionError('Protective orders were retained because Binance has not confirmed a flat position.');
  }
  const ids = new Set(orderIds.filter(Boolean));
  if (ids.size === 0) return;
  const openOrders = await exchange.getOpenProtectionOrders(symbol);
  for (const order of openOrders) {
    if (ids.has(order.id) || ids.has(order.clientId)) {
      await exchange.cancelProtectionOrder(symbol, order);
    }
  }
  const remaining = await exchange.getOpenProtectionOrders(symbol);
  if (remaining.some((order) => ids.has(order.id) || ids.has(order.clientId))) {
    throw new BinanceProtectionError('Binance still reports an obsolete protective order after cancellation.');
  }
}

export type ProtectionMilestoneStage = 'NONE' | 'TP1' | 'TP2' | 'TP3';

export type TakeProfitMilestoneEvaluation = {
  tp1Reached: boolean;
  tp2Reached: boolean;
  tp3Reached: boolean;
  verifiedMilestone: ProtectionMilestoneStage;
  trailingEligible: boolean;
  reason: string;
};

/**
 * Verifies TP1, TP2, and TP3 milestones deterministically and enforces that
 * trailing activation is ONLY eligible once TP1 has been reached/verified.
 */
export function evaluateTakeProfitMilestones(input: {
  side: 'LONG' | 'SHORT';
  markPrice: string;
  tp1: string;
  tp2: string;
  tp3: string;
  tp1VerifiedAt?: string | Date | null;
  tp2VerifiedAt?: string | Date | null;
  tp3VerifiedAt?: string | Date | null;
}): TakeProfitMilestoneEvaluation {
  const tp1Num = Number(input.tp1);
  const tp2Num = Number(input.tp2);
  const tp3Num = Number(input.tp3);
  if (
    !Number.isFinite(tp1Num) || tp1Num <= 0 ||
    !Number.isFinite(tp2Num) || tp2Num <= 0 ||
    !Number.isFinite(tp3Num) || tp3Num <= 0
  ) {
    throw new BinanceProtectionError('TP1, TP2, and TP3 must all be positive finite prices.');
  }
  if (input.side === 'LONG' && !(tp1Num < tp2Num && tp2Num < tp3Num)) {
    throw new BinanceProtectionError('LONG take-profit milestones must satisfy tp1 < tp2 < tp3.');
  }
  if (input.side === 'SHORT' && !(tp1Num > tp2Num && tp2Num > tp3Num)) {
    throw new BinanceProtectionError('SHORT take-profit milestones must satisfy tp1 > tp2 > tp3.');
  }

  const tp3Reached = Boolean(input.tp3VerifiedAt) || hasReachedTarget(input.side, input.markPrice, input.tp3);
  const tp2Reached = tp3Reached || Boolean(input.tp2VerifiedAt) || hasReachedTarget(input.side, input.markPrice, input.tp2);
  const tp1Reached = tp2Reached || Boolean(input.tp1VerifiedAt) || hasReachedTarget(input.side, input.markPrice, input.tp1);

  const verifiedMilestone: ProtectionMilestoneStage = tp3Reached
    ? 'TP3'
    : tp2Reached
      ? 'TP2'
      : tp1Reached
        ? 'TP1'
        : 'NONE';

  return {
    tp1Reached,
    tp2Reached,
    tp3Reached,
    verifiedMilestone,
    trailingEligible: tp1Reached,
    reason: tp1Reached
      ? `Verified ${verifiedMilestone} milestone reached; trailing protection is eligible.`
      : 'TP1 milestone has not been reached or verified; trailing activation must remain inactive.',
  };
}

/**
 * Hard gate preventing trailing activation before the TP1 milestone is verified.
 */
export function assertTrailingStageAllowed(input: {
  side: 'LONG' | 'SHORT';
  markPrice: string;
  tp1: string;
  tp1VerifiedAt?: string | Date | null;
}) {
  const reached = Boolean(input.tp1VerifiedAt) || hasReachedTarget(input.side, input.markPrice, input.tp1);
  if (!reached) {
    throw new BinanceProtectionError(
      `Trailing stop cannot activate before verified TP1 milestone (${input.tp1}) for ${input.side} position (mark=${input.markPrice}).`,
    );
  }
}

export type PartialFillQuantityPlan = {
  isFlat: boolean;
  isPartialEntry: boolean;
  isPartialExit: boolean;
  expectedRemainingQty: string;
  exchangeRemainingQty: string;
  correctedProtectionQty: string;
  needsQuantitySync: boolean;
};

/**
 * Computes exact remaining quantity across partial entry/exit fills and compares
 * against exchange positionAmt + currently protected order quantity.
 */
export function computeRemainingProtectionQuantity(input: {
  plannedEntryQty: string;
  filledEntryQty?: string | null;
  filledExitQty?: string | null;
  exchangePositionAmt: string;
  currentProtectionQty?: string | null;
  stepSize?: string;
}): PartialFillQuantityPlan {
  const stepSize = input.stepSize ?? '0.00000001';
  const plannedScale = Math.max(
    decimalParts(input.plannedEntryQty).fraction.length,
    decimalParts(stepSize).fraction.length,
  );
  const normalizeAbs = (raw: string): bigint => {
    const clean = raw.trim().startsWith('-') ? raw.trim().slice(1) : raw.trim();
    const parts = decimalParts(clean);
    const useScale = Math.max(plannedScale, parts.fraction.length);
    return scaledInteger(clean, useScale);
  };

  const scale = Math.max(
    plannedScale,
    decimalParts(input.exchangePositionAmt.trim().replace(/^-/, '')).fraction.length,
    input.filledEntryQty ? decimalParts(input.filledEntryQty).fraction.length : 0,
    input.filledExitQty ? decimalParts(input.filledExitQty).fraction.length : 0,
  );
  const toScaled = (v: string) => scaledInteger(v.trim().replace(/^-/, ''), scale);

  const planned = toScaled(input.plannedEntryQty);
  const filledEntry = input.filledEntryQty != null ? toScaled(input.filledEntryQty) : planned;
  const filledExit = input.filledExitQty != null ? toScaled(input.filledExitQty) : 0n;
  const expectedRemaining = filledEntry > filledExit ? filledEntry - filledExit : 0n;
  const exchangeRemaining = toScaled(input.exchangePositionAmt);
  const step = toScaled(stepSize);
  if (step <= 0n) throw new BinanceProtectionError('Step size must be positive.');

  // Authoritative live protection quantity is exchange remaining position floored to stepSize.
  const floored = exchangeRemaining === 0n ? 0n : (exchangeRemaining / step) * step;
  const isFlat = exchangeRemaining === 0n || floored === 0n;
  const isPartialEntry = filledEntry > 0n && filledEntry < planned;
  const isPartialExit = filledExit > 0n && exchangeRemaining > 0n;

  const currentProt = input.currentProtectionQty ? normalizeAbs(input.currentProtectionQty) : null;
  const currentProtScaled = input.currentProtectionQty ? toScaled(input.currentProtectionQty) : null;
  const needsQuantitySync = !isFlat && currentProt !== null && currentProtScaled !== floored;

  return {
    isFlat,
    isPartialEntry,
    isPartialExit,
    expectedRemainingQty: formatScaled(expectedRemaining, scale),
    exchangeRemainingQty: formatScaled(exchangeRemaining, scale),
    correctedProtectionQty: formatScaled(floored, scale),
    needsQuantitySync,
  };
}

export type ProtectionOrderCandidate = {
  symbol: string;
  type: 'STOP_MARKET' | 'TAKE_PROFIT_MARKET' | 'TRAILING_STOP_MARKET';
  side: 'BUY' | 'SELL';
  clientAlgoId?: string;
};

export type OpenOrderRecord = {
  symbol?: string;
  type?: string;
  orderType?: string;
  side?: string;
  status?: string;
  algoStatus?: string;
  clientAlgoId?: string;
  clientOrderId?: string;
  algoId?: string | number;
  orderId?: string | number;
};

const ACTIVE_STATUSES = new Set(['NEW', 'PENDING', 'ACTIVE', 'WORKING', 'PARTIALLY_FILLED']);

/**
 * Finds active duplicate or conflicting protection orders across openOrders + openAlgoOrders.
 */
export function findDuplicateProtectionOrders<T extends OpenOrderRecord>(
  openOrders: readonly T[],
  candidate: ProtectionOrderCandidate,
): T[] {
  const targetSymbol = candidate.symbol.toUpperCase();
  return openOrders.filter((order) => {
    const status = String(order.status ?? order.algoStatus ?? 'NEW').toUpperCase();
    if (!ACTIVE_STATUSES.has(status)) return false;
    const symbol = String(order.symbol ?? targetSymbol).toUpperCase();
    if (symbol !== targetSymbol) return false;
    const orderClientId = order.clientAlgoId ?? order.clientOrderId;
    if (candidate.clientAlgoId && orderClientId && orderClientId === candidate.clientAlgoId) {
      return true;
    }
    const orderType = String(order.type ?? order.orderType ?? '').toUpperCase();
    const orderSide = String(order.side ?? '').toUpperCase();
    return orderType === candidate.type && (!orderSide || orderSide === candidate.side);
  });
}

export function assertNoDuplicateProtectionOrder<T extends OpenOrderRecord>(
  openOrders: readonly T[],
  candidate: ProtectionOrderCandidate,
) {
  const duplicates = findDuplicateProtectionOrders(openOrders, candidate);
  if (duplicates.length > 0) {
    throw new BinanceProtectionError(
      `Duplicate ${candidate.type} protection order prevented for ${candidate.symbol} (${candidate.side}); ${duplicates.length} active order(s) already exist.`,
    );
  }
}
