export interface ControlledDemoScope {
  userId: number;
  maxExecutions: number;
}

export function validateControlledDemoScope(
  input: unknown,
): ControlledDemoScope {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Invalid reconciliation scope');
  }

  const scope = input as Record<string, unknown>;

  if (
    typeof scope.userId !== 'number' ||
    !Number.isSafeInteger(scope.userId) ||
    scope.userId <= 0
  ) {
    throw new Error('A valid user ID is required');
  }

  if (
    typeof scope.maxExecutions !== 'number' ||
    !Number.isSafeInteger(scope.maxExecutions) ||
    scope.maxExecutions < 1 ||
    scope.maxExecutions > 5
  ) {
    throw new Error('Execution limit must be between 1 and 5');
  }

  return {
    userId: scope.userId,
    maxExecutions: scope.maxExecutions,
  };
}

export const CONTROLLED_DEMO_SELECTION_SQL = `
  SELECT
    e.id::TEXT AS id,
    e.symbol,
    e.side,
    e.quantity::TEXT AS quantity,
    e.binance_order_id,
    e.exit_order_id,
    e.sl_order_id,
    e.tp_order_id,
    e.trailing_order_id,
    e.created_at::TEXT AS created_at,
    e.closed_at::TEXT AS closed_at
  FROM public.trade_executions e
  WHERE e.user_id = $1
    AND e.exchange = 'BINANCE'
    AND e.environment = 'DEMO'
    AND e.execution_status = 'CLOSED'
    AND e.closed_at IS NOT NULL
    AND e.binance_order_id IS NOT NULL
    AND (
      EXISTS (
        SELECT 1
        FROM public.binance_api_credentials c
        WHERE c.user_id = e.user_id
          AND c.environment = 'DEMO'
          AND c.environment_confirmed = true
      )
      OR EXISTS (
        SELECT 1
        FROM public.exchange_api_credentials c
        WHERE c.user_id = e.user_id
          AND c.exchange = 'BINANCE'
          AND c.environment = 'DEMO'
          AND c.environment_confirmed = true
      )
    )
  ORDER BY e.closed_at DESC, e.id DESC
  LIMIT $2
`;

export function buildControlledDemoSelection(input: unknown) {
  const scope = validateControlledDemoScope(input);

  return {
    text: CONTROLLED_DEMO_SELECTION_SQL,
    values: [scope.userId, scope.maxExecutions],
  };
}

type ExitLink = { kind: 'SL' | 'TP' | 'TRAILING'; algoId: string };
type AlgoEvidence = { algoId: string; actualOrderId: string; symbol: string; side: string };

/** An Algo order ID is only a link. A matching child order still requires fill verification. */
export function resolveControlledDemoExit(input: {
  symbol: string;
  exitSide: 'BUY' | 'SELL';
  entryOrderId: string;
  storedExitOrderId: string | null;
  links: readonly ExitLink[];
  evidence: readonly AlgoEvidence[];
}) {
  const orderId = /^[1-9]\d*$/;
  const matches = input.links.flatMap((link) =>
    input.evidence.filter((row) => orderId.test(link.algoId) && row.algoId === link.algoId &&
      row.symbol === input.symbol && row.side === input.exitSide && orderId.test(row.actualOrderId))
      .map((row) => ({ kind: link.kind, orderId: row.actualOrderId })));
  const distinct = new Map(matches.map((match) => [`${match.kind}:${match.orderId}`, match]));
  if (distinct.size !== 1) return null;
  const [match] = distinct.values();
  if (!match || match.orderId === input.entryOrderId ||
      (input.storedExitOrderId !== null && input.storedExitOrderId !== match.orderId)) return null;
  return match;
}

type FillEvidence = {
  id: string; orderId: string; symbol: string; side: string; time: number;
  quantity: string; price: string; realizedPnl: string; commission: string; commissionAsset: string;
};

function fixedDecimal(value: string): bigint | null {
  if (!/^-?\d{1,24}(?:\.\d{1,18})?$/.test(value)) return null;
  const [whole, fraction = ''] = value.replace(/^-/, '').split('.');
  const amount = BigInt(whole + fraction.padEnd(18, '0'));
  return value.startsWith('-') ? -amount : amount;
}

export function validateControlledDemoFills(input: {
  symbol: string; entryOrderId: string; exitOrderId: string; entrySide: 'BUY' | 'SELL';
  entry: readonly FillEvidence[]; exit: readonly FillEvidence[];
}) {
  const seen = new Set<string>();
  const summarize = (rows: readonly FillEvidence[], side: string, orderId: string) => {
    if (!rows.length || rows.length >= 100) return null;
    let quantity = 0n, first = Infinity, last = 0;
    for (const row of rows) {
      const size = fixedDecimal(row.quantity);
      const price = fixedDecimal(row.price);
      const pnl = fixedDecimal(row.realizedPnl);
      const fee = fixedDecimal(row.commission);
      if (!/^[1-9]\d*$/.test(row.id) || seen.has(row.id) || row.symbol !== input.symbol ||
          row.orderId !== orderId || row.side !== side || row.commissionAsset !== 'USDT' ||
          !Number.isSafeInteger(row.time) || row.time <= 0 ||
          size === null || size <= 0n || price === null || price <= 0n || pnl === null ||
          fee === null || fee < 0n) return null;
      seen.add(row.id);
      quantity += size;
      first = Math.min(first, row.time);
      last = Math.max(last, row.time);
    }
    return { quantity, first, last };
  };
  const entry = summarize(input.entry, input.entrySide, input.entryOrderId);
  const exit = summarize(input.exit, input.entrySide === 'BUY' ? 'SELL' : 'BUY', input.exitOrderId);
  return input.entryOrderId !== input.exitOrderId && entry !== null && exit !== null &&
    entry.quantity === exit.quantity && entry.last <= exit.first;
}
