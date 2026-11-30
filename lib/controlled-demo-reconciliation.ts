import { createHash } from 'node:crypto';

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

type FundingEvidence = {
  transactionId: string; executionId: string; userId: number; symbol: string;
  asset: string; time: number; amount: string;
};

/** Time and symbol constrain an already linked record. They never establish ownership. */
export function controlledFunding(
  scope: { executionId: string; userId: number; symbol: string; opened: number; closed: number },
  records: readonly FundingEvidence[] | null,
) {
  if (!records?.length) return null;
  const seen = new Set<string>();
  for (const record of records) {
    if (!/^[1-9]\d*$/.test(record.transactionId) || seen.has(record.transactionId) ||
        record.executionId !== scope.executionId || record.userId !== scope.userId || record.symbol !== scope.symbol ||
        record.asset !== 'USDT' || !Number.isSafeInteger(record.time) ||
        record.time < scope.opened || record.time > scope.closed || fixedDecimal(record.amount) === null) {
      throw new Error('Funding evidence is invalid or ownership is ambiguous');
    }
    seen.add(record.transactionId);
  }
  return records.map(({ amount }) => amount);
}

type ReconciliationEvidence = Parameters<typeof validateControlledDemoFills>[0] & {
  executionId: string;
  algos: readonly AlgoEvidence[];
  funding: readonly FundingEvidence[] | null;
};

/** The approval digest binds the reviewed payload, project, customer, and exact execution IDs. */
export function prepareControlledDemoWriteReview(userId: number, evidence: readonly ReconciliationEvidence[]) {
  validateControlledDemoScope({ userId, maxExecutions: evidence.length });
  if (evidence.length !== 5 || new Set(evidence.map(({ executionId }) => executionId)).size !== 5 ||
      evidence.some((item) => !/^[1-9]\d{0,18}$/.test(item.executionId) || !validateControlledDemoFills(item))) {
    throw new Error('Approval requires five distinct executions with complete verified fills');
  }
  const orderKeys = new Set<string>();
  const fundingIds = new Set<string>();
  for (const item of evidence) {
    for (const orderId of [item.entryOrderId, item.exitOrderId]) {
      const key = `${item.symbol}:${orderId}`;
      if (orderKeys.has(key)) throw new Error('Approval cannot reuse an exchange order');
      orderKeys.add(key);
    }
    controlledFunding({ executionId: item.executionId, userId, symbol: item.symbol,
      opened: Math.min(...item.entry.map(({ time }) => time)),
      closed: Math.max(...item.exit.map(({ time }) => time)) }, item.funding);
    for (const record of item.funding ?? []) {
      if (fundingIds.has(record.transactionId)) throw new Error('Approval cannot reuse a funding transaction');
      fundingIds.add(record.transactionId);
    }
  }
  const orderBy = <T>(rows: readonly T[], key: (row: T) => string) =>
    [...rows].sort((left, right) => key(left).localeCompare(key(right), 'en'));
  const normalized = orderBy(evidence, (row) => row.executionId).map((item) => ({
    executionId: item.executionId, symbol: item.symbol, entrySide: item.entrySide,
    entryOrderId: item.entryOrderId, exitOrderId: item.exitOrderId,
    entry: orderBy(item.entry, (row) => row.id), exit: orderBy(item.exit, (row) => row.id),
    algos: orderBy(item.algos, (row) => row.algoId),
    funding: item.funding ? orderBy(item.funding, (row) => row.transactionId) : null,
  }));
  const project = 'ghecpkpaxbrvehquhzkr';
  return {
    project, executionIds: normalized.map(({ executionId }) => executionId),
    fundingUnknown: normalized.filter(({ funding }) => !funding?.length).length,
    digest: createHash('sha256').update(JSON.stringify({ project, userId, normalized })).digest('hex'),
    persisted: false,
  };
}

type LockedExecution = {
  id: string; symbol: string; side: string; entry: string; exit: string | null;
  sl: string | null; tp: string | null; trailing: string | null; exit_reason: string | null;
};

type TransactionClient = {
  query(sql: string, values?: unknown[]): Promise<{ rows: unknown[]; rowCount: number | null }>;
};

/** Rehearsal only. Persisting changes requires a separately approved release. */
export async function rehearseControlledDemoUpdates(
  client: TransactionClient,
  userId: number,
  evidence: readonly ReconciliationEvidence[],
) {
  validateControlledDemoScope({ userId, maxExecutions: evidence.length });
  const ids = evidence.map(({ executionId }) => executionId);
  if (new Set(ids).size !== ids.length || ids.some((id) => !/^[1-9]\d{0,18}$/.test(id))) {
    throw new Error('Invalid or duplicate execution ID');
  }
  await client.query('BEGIN');
  try {
    await client.query("SET LOCAL lock_timeout = '3s'");
    await client.query('SELECT pg_advisory_xact_lock(815432, hashint8($1::bigint))', [userId]);
    const result = await client.query(
      `SELECT id::text, symbol, side, binance_order_id::text AS entry, exit_order_id::text AS exit,
              sl_order_id::text AS sl, tp_order_id::text AS tp, trailing_order_id::text AS trailing, exit_reason
         FROM public.trade_executions
        WHERE user_id = $1 AND id = ANY($2::bigint[]) AND exchange = 'BINANCE'
          AND environment = 'DEMO' AND execution_status = 'CLOSED' AND closed_at IS NOT NULL
        ORDER BY id FOR UPDATE`, [userId, ids],
    );
    if (result.rows.length !== ids.length) throw new Error('Selected executions are outside the controlled Demo scope');
    let changed = 0;
    const usedOrders = new Set<string>();
    const usedFunding = new Set<string>();
    for (const row of result.rows as LockedExecution[]) {
      const item = evidence.find((candidate) => candidate.executionId === row.id)!;
      const side = row.side === 'LONG' ? 'BUY' : row.side === 'SHORT' ? 'SELL' : null;
      const links: ExitLink[] = [];
      if (row.sl) links.push({ kind: 'SL', algoId: row.sl });
      if (row.tp) links.push({ kind: 'TP', algoId: row.tp });
      if (row.trailing) links.push({ kind: 'TRAILING', algoId: row.trailing });
      const exit = side && resolveControlledDemoExit({ symbol: row.symbol, exitSide: side === 'BUY' ? 'SELL' : 'BUY',
        entryOrderId: row.entry, storedExitOrderId: row.exit, links, evidence: item.algos });
      if (!exit || exit.orderId !== item.exitOrderId || row.entry !== item.entryOrderId ||
          side !== item.entrySide || row.symbol !== item.symbol || !validateControlledDemoFills(item)) {
        throw new Error('Execution fill ownership or completeness could not be verified');
      }
      const verifiedReason = exit.kind === 'SL' ? 'STOP_LOSS' : exit.kind === 'TRAILING' ? 'TRAILING_STOP' : null;
      if (row.exit_reason && (verifiedReason ? row.exit_reason !== verifiedReason :
          !/^TAKE_PROFIT_[123]$/.test(row.exit_reason))) {
        throw new Error('Stored exit classification conflicts with exchange evidence');
      }
      const collisions = await client.query(
        `SELECT 1 FROM public.trade_executions
         WHERE id <> $1 AND user_id = $2 AND symbol = $3 AND exchange = 'BINANCE' AND environment = 'DEMO'
           AND (binance_order_id = ANY($4::varchar[]) OR exit_order_id = ANY($4::varchar[]))
         LIMIT 1`, [row.id, userId, row.symbol, [row.entry, exit.orderId]],
      );
      if (collisions.rowCount) throw new Error('Exchange order is shared by multiple executions');
      for (const id of [row.entry, exit.orderId]) {
        const key = `${row.symbol}:${id}`;
        if (usedOrders.has(key)) throw new Error('Exchange order is shared by multiple executions');
        usedOrders.add(key);
      }
      const opening = Math.min(...item.entry.map(({ time }) => time));
      const closing = Math.max(...item.exit.map(({ time }) => time));
      const funding = controlledFunding({ executionId: row.id, userId, symbol: row.symbol, opened: opening, closed: closing }, item.funding);
      for (const record of item.funding ?? []) {
        if (usedFunding.has(record.transactionId)) throw new Error('Funding transaction is shared by multiple executions');
        usedFunding.add(record.transactionId);
      }
      const update = await client.query(
        `WITH fills AS (
           SELECT * FROM jsonb_to_recordset($4::jsonb) AS f(leg text, quantity numeric, price numeric, pnl numeric, fee numeric)
         ), totals AS (
           SELECT ROUND(SUM(quantity * price) FILTER (WHERE leg = 'entry') / SUM(quantity) FILTER (WHERE leg = 'entry'), 8) AS entry_price,
                  ROUND(SUM(quantity * price) FILTER (WHERE leg = 'exit') / SUM(quantity) FILTER (WHERE leg = 'exit'), 8) AS exit_price,
                  SUM(pnl) AS pnl, SUM(fee) AS fee, (SELECT SUM(v) FROM unnest($5::numeric[]) v) AS funding
           FROM fills
         )
         UPDATE public.trade_executions e
         SET exit_order_id = $3, actual_fill_price = t.entry_price, exit_fill_price = t.exit_price,
             realized_pnl = t.pnl, commission_usdt = t.fee, funding_fee_usdt = t.funding,
             net_realized_pnl = t.pnl - t.fee + t.funding, exit_reason = COALESCE(e.exit_reason, $6::varchar)
         FROM totals t
         WHERE e.id = $1 AND e.user_id = $2
           AND ROW(e.exit_order_id, e.actual_fill_price, e.exit_fill_price, e.realized_pnl, e.commission_usdt, e.funding_fee_usdt, e.net_realized_pnl, e.exit_reason)
             IS DISTINCT FROM ROW($3::varchar, t.entry_price, t.exit_price, t.pnl, t.fee, t.funding, t.pnl - t.fee + t.funding, COALESCE(e.exit_reason, $6::varchar))`,
        [row.id, userId, exit.orderId, JSON.stringify([
          ...item.entry.map((fill) => ({ ...fill, leg: 'entry', pnl: fill.realizedPnl, fee: fill.commission })),
          ...item.exit.map((fill) => ({ ...fill, leg: 'exit', pnl: fill.realizedPnl, fee: fill.commission })),
        ]), funding, verifiedReason],
      );
      changed += update.rowCount ?? 0;
    }
    return { selected: ids.length, changed, persisted: false };
  } finally {
    await client.query('ROLLBACK');
  }
}
