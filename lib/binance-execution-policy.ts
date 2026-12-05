export type BinanceSignalTargets = {
  tp1: string | null;
  tp2: string | null;
  tp3: string | null;
};

export type ProtectionPolicyDecision = {
  allowed: boolean;
  reasonCode: string | null;
  reasons: string[];
};

export function getFullPositionTakeProfit(targets: BinanceSignalTargets) {
  const target = Number(targets.tp3);
  if (typeof targets.tp3 !== 'string' || !Number.isFinite(target) || target <= 0) {
    throw new Error('A valid TP3 target is required for a full-position close.');
  }
  return targets.tp3;
}

/**
 * Validates that entry, stop loss, and TP1..TP3 targets are strictly ordered
 * in the direction of the trade.
 */
export function validateSignalTargetsDirection(input: {
  side: 'LONG' | 'SHORT';
  entryPrice: string | number;
  stopLoss: string | number;
  targets: BinanceSignalTargets;
}): { ok: boolean; reason: string | null } {
  const entry = Number(input.entryPrice);
  const stop = Number(input.stopLoss);
  const tp1 = Number(input.targets.tp1);
  const tp2 = Number(input.targets.tp2);
  const tp3 = Number(input.targets.tp3);

  if (
    !Number.isFinite(entry) || entry <= 0 ||
    !Number.isFinite(stop) || stop <= 0 ||
    !Number.isFinite(tp1) || tp1 <= 0 ||
    !Number.isFinite(tp2) || tp2 <= 0 ||
    !Number.isFinite(tp3) || tp3 <= 0
  ) {
    return { ok: false, reason: 'Entry, stop loss, and TP1/TP2/TP3 targets must all be positive finite numbers.' };
  }

  if (input.side === 'LONG') {
    if (!(stop < entry && entry < tp1 && tp1 < tp2 && tp2 < tp3)) {
      return { ok: false, reason: 'LONG targets must satisfy stopLoss < entry < tp1 < tp2 < tp3.' };
    }
  } else {
    if (!(stop > entry && entry > tp1 && tp1 > tp2 && tp2 > tp3)) {
      return { ok: false, reason: 'SHORT targets must satisfy stopLoss > entry > tp1 > tp2 > tp3.' };
    }
  }

  return { ok: true, reason: null };
}

/**
 * Deterministic entry & lifecycle protection policy gate.
 * Blocks new entries when emergency stop is active, any open position is in
 * PROTECTION_FAILED, or a same/opposite-direction symbol conflict exists.
 */
export function assertNewEntryExecutionPolicy(input: {
  symbol: string;
  side: 'LONG' | 'SHORT';
  emergencyStopActive: boolean;
  openExecutions: ReadonlyArray<{
    id?: string | number;
    symbol: string;
    side: 'LONG' | 'SHORT';
    executionStatus?: string | null;
    protectionStatus?: string | null;
  }>;
}): ProtectionPolicyDecision {
  const reasons: string[] = [];
  let reasonCode: string | null = null;

  if (input.emergencyStopActive) {
    reasonCode = 'EMERGENCY_STOP_ACTIVE';
    reasons.push('Emergency stop is active; new entries are blocked.');
  }

  const failedProtections = input.openExecutions.filter(
    (exec) =>
      String(exec.protectionStatus ?? '').toUpperCase() === 'FAILED' ||
      String(exec.protectionStatus ?? '').toUpperCase() === 'PROTECTION_FAILED' ||
      String(exec.executionStatus ?? '').toUpperCase() === 'PROTECTION_FAILED',
  );
  if (failedProtections.length > 0) {
    if (!reasonCode) reasonCode = 'PROTECTION_FAILED_CIRCUIT_BREAKER';
    const failedSymbols = failedProtections.map((e) => e.symbol).join(', ');
    reasons.push(`New entries blocked: open position(s) in PROTECTION_FAILED (${failedSymbols}).`);
  }

  const symbolUpper = input.symbol.trim().toUpperCase();
  const sameSymbol = input.openExecutions.filter(
    (exec) => exec.symbol.trim().toUpperCase() === symbolUpper && String(exec.executionStatus ?? '').toUpperCase() !== 'CLOSED',
  );
  if (sameSymbol.length > 0) {
    const hasOpposite = sameSymbol.some((exec) => exec.side !== input.side);
    const code = hasOpposite ? 'OPPOSITE_DIRECTION_SYMBOL_CONFLICT' : 'DUPLICATE_SYMBOL_CONFLICT';
    if (!reasonCode) reasonCode = code;
    reasons.push(
      hasOpposite
        ? `Opposite-direction conflict for ${symbolUpper}: cannot open ${input.side} while another direction is open.`
        : `Duplicate symbol conflict for ${symbolUpper}: an open or pending execution already exists.`,
    );
  }

  return {
    allowed: reasons.length === 0,
    reasonCode,
    reasons,
  };
}

