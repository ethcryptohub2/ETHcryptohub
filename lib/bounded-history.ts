// READ-ONLY bounded historical evidence paginator.
// No writes; no server-only dependency; safe for unit tests. Invokes only the
// caller-provided read-only `request`. Supports 24h UTC-ms windows, recursive
// bisection on saturation, deterministic rate-limit (HTTP 429 / Binance -1003
// / Retry-After) backoff recovery, and resumable cursor checkpointing across
// bounded batches.

export type BoundedHistoryRange = {
  start: number;
  end: number;
};

export type BoundedHistoryCursor = {
  symbol: string;
  startTime: number;
  endTime: number;
  limit: number;
  nextWindowStart: number;
  pendingSubRanges: BoundedHistoryRange[];
  totalRequestsUsed: number;
  totalItemsFetched: number;
};

export type BoundedHistoryOptions = {
  maxRequests?: number;
  windowMs?: number;
  maxRetries?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  cursor?: BoundedHistoryCursor | null;
  returnOnRateLimit?: boolean;
};

export type BoundedHistoryHaltedReason =
  | 'COMPLETED'
  | 'BUDGET_EXHAUSTED'
  | 'RATE_LIMITED';

export type BoundedHistoryBatchResult<T = unknown> = {
  items: T[];
  completed: boolean;
  haltedReason: BoundedHistoryHaltedReason;
  cursor: BoundedHistoryCursor | null;
  requestsUsed: number;
  rateLimitRetries: number;
  error?: string;
};

export class BoundedHistoryRateLimitError extends Error {
  readonly retryAfterMs: number | null;
  readonly cursor: BoundedHistoryCursor;

  constructor(message: string, retryAfterMs: number | null, cursor: BoundedHistoryCursor) {
    super(message);
    this.name = 'BoundedHistoryRateLimitError';
    this.retryAfterMs = retryAfterMs;
    this.cursor = cursor;
  }
}

type RateLimitInfo = {
  isRateLimit: boolean;
  retryAfterMs: number | null;
};

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readRetryAfterHeader(headers: unknown): string | null {
  if (!headers || typeof headers !== 'object') return null;
  const candidate = headers as {
    get?: (name: string) => string | null;
    [key: string]: unknown;
  };
  if (typeof candidate.get === 'function') {
    return candidate.get('retry-after') ?? candidate.get('Retry-After');
  }
  const direct = candidate['retry-after'] ?? candidate['Retry-After'];
  return typeof direct === 'string' || typeof direct === 'number' ? String(direct) : null;
}

function parseRetryAfterValue(raw: unknown, nowMs: number): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return Math.round(raw * 1000);
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed);
    return Number.isFinite(secs) && secs >= 0 ? Math.round(secs * 1000) : null;
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    return Math.max(0, parsedDate - nowMs);
  }
  return null;
}

/**
 * Inspects an error thrown by an exchange request callback for HTTP 429,
 * Binance `-1003` rate-limit codes, and `Retry-After` hints.
 */
export function parseRateLimitInfo(error: unknown, nowMs = Date.now()): RateLimitInfo {
  if (!error || typeof error !== 'object') {
    const text = typeof error === 'string' ? error : '';
    const isRateLimit = /HTTP\s*429\b|\b429\b|too many requests|rate.?limit|-1003/i.test(text);
    const match = /retry[-_ ]after\s*[:=]\s*([^\s,;]+)/i.exec(text);
    return {
      isRateLimit,
      retryAfterMs: match ? parseRetryAfterValue(match[1], nowMs) : null,
    };
  }

  const record = error as Record<string, unknown>;
  const message = typeof record.message === 'string' ? record.message : '';
  const status = typeof record.status === 'number'
    ? record.status
    : (typeof record.httpStatus === 'number' ? record.httpStatus : null);
  const code = record.exchangeCode ?? record.code;
  const isRateLimit =
    status === 429 ||
    code === -1003 ||
    code === '-1003' ||
    /HTTP\s*429\b|\b429\b|too many requests|rate.?limit|-1003/i.test(message);

  let retryAfterMs: number | null = null;
  if (typeof record.retryAfterMs === 'number' && Number.isFinite(record.retryAfterMs) && record.retryAfterMs >= 0) {
    retryAfterMs = Math.round(record.retryAfterMs);
  } else if (record.retryAfter !== undefined) {
    retryAfterMs = parseRetryAfterValue(record.retryAfter, nowMs);
  } else {
    const headerVal = readRetryAfterHeader(record.headers);
    if (headerVal !== null) {
      retryAfterMs = parseRetryAfterValue(headerVal, nowMs);
    } else {
      const match = /retry[-_ ]after\s*[:=]\s*([^\s,;]+)/i.exec(message);
      if (match) retryAfterMs = parseRetryAfterValue(match[1], nowMs);
    }
  }

  return { isRateLimit, retryAfterMs };
}

function computeDeterministicBackoffMs(
  attempt: number,
  baseBackoffMs: number,
  maxBackoffMs: number,
  retryAfterMs: number | null,
): number {
  const expDelay = Math.min(maxBackoffMs, baseBackoffMs * Math.pow(2, attempt));
  if (retryAfterMs !== null && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
    return Math.min(maxBackoffMs, Math.max(expDelay, retryAfterMs));
  }
  return expDelay;
}

/**
 * Fetches one bounded batch of historical exchange records with 24h windowing,
 * recursive bisection on saturation, deterministic rate-limit retry/backoff,
 * and lossless cursor checkpointing for resumable execution across batches.
 */
export async function fetchBoundedHistoryBatch<T = unknown>(
  request: (params: Record<string, string>) => Promise<unknown>,
  symbol: string,
  startTime: number,
  endTime: number,
  limit: number,
  options: BoundedHistoryOptions = {},
): Promise<BoundedHistoryBatchResult<T>> {
  if (!Number.isSafeInteger(startTime) || !Number.isSafeInteger(endTime) || startTime > endTime) {
    throw new Error('Invalid historical synchronization range');
  }
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new Error('Invalid historical synchronization limit');
  }

  const maxRequests = Math.max(1, Math.floor(options.maxRequests ?? 200));
  const windowMs = Math.max(1, Math.floor(options.windowMs ?? 24 * 60 * 60 * 1000));
  const maxRetries = Math.max(0, Math.floor(options.maxRetries ?? 4));
  const baseBackoffMs = Math.max(0, Math.floor(options.baseBackoffMs ?? 500));
  const maxBackoffMs = Math.max(baseBackoffMs, Math.floor(options.maxBackoffMs ?? 15_000));
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;

  let nextWindowStart = startTime;
  let pendingSubRanges: BoundedHistoryRange[] = [];
  let priorRequestsUsed = 0;
  let priorItemsFetched = 0;

  if (options.cursor) {
    const c = options.cursor;
    if (
      c.symbol !== symbol ||
      c.startTime !== startTime ||
      c.endTime !== endTime ||
      c.limit !== limit
    ) {
      throw new Error('Invalid historical synchronization cursor');
    }
    nextWindowStart = c.nextWindowStart;
    pendingSubRanges = c.pendingSubRanges.map((r) => ({ start: r.start, end: r.end }));
    priorRequestsUsed = c.totalRequestsUsed;
    priorItemsFetched = c.totalItemsFetched;
  }

  const items: T[] = [];
  let requestsUsed = 0;
  let rateLimitRetries = 0;

  const snapshotCursor = (): BoundedHistoryCursor => ({
    symbol,
    startTime,
    endTime,
    limit,
    nextWindowStart,
    pendingSubRanges: pendingSubRanges.map((r) => ({ start: r.start, end: r.end })),
    totalRequestsUsed: priorRequestsUsed + requestsUsed,
    totalItemsFetched: priorItemsFetched + items.length,
  });

  while (pendingSubRanges.length > 0 || nextWindowStart <= endTime) {
    if (requestsUsed >= maxRequests) {
      return {
        items,
        completed: false,
        haltedReason: 'BUDGET_EXHAUSTED',
        cursor: snapshotCursor(),
        requestsUsed,
        rateLimitRetries,
      };
    }

    let range: BoundedHistoryRange;
    if (pendingSubRanges.length > 0) {
      range = pendingSubRanges.pop()!;
    } else {
      const start = nextWindowStart;
      const end = Math.min(start + windowMs - 1, endTime);
      nextWindowStart = end + 1;
      range = { start, end };
    }

    let raw: unknown;
    let attempt = 0;
    for (;;) {
      if (requestsUsed >= maxRequests) {
        pendingSubRanges.push(range);
        return {
          items,
          completed: false,
          haltedReason: 'BUDGET_EXHAUSTED',
          cursor: snapshotCursor(),
          requestsUsed,
          rateLimitRetries,
        };
      }

      requestsUsed += 1;
      try {
        raw = await request({
          symbol,
          startTime: String(range.start),
          endTime: String(range.end),
          limit: String(limit),
        });
        break;
      } catch (err) {
        const rateLimit = parseRateLimitInfo(err, now());
        if (!rateLimit.isRateLimit) {
          throw err;
        }
        if (attempt < maxRetries && requestsUsed < maxRequests) {
          const delayMs = computeDeterministicBackoffMs(
            attempt,
            baseBackoffMs,
            maxBackoffMs,
            rateLimit.retryAfterMs,
          );
          rateLimitRetries += 1;
          attempt += 1;
          await sleep(delayMs);
          continue;
        }
        pendingSubRanges.push(range);
        const cursor = snapshotCursor();
        const message = err instanceof Error ? err.message : String(err);
        if (options.returnOnRateLimit) {
          return {
            items,
            completed: false,
            haltedReason: 'RATE_LIMITED',
            cursor,
            requestsUsed,
            rateLimitRetries,
            error: message,
          };
        }
        throw new BoundedHistoryRateLimitError(message, rateLimit.retryAfterMs, cursor);
      }
    }

    if (!Array.isArray(raw)) {
      throw new Error('Invalid historical exchange response');
    }

    if (raw.length >= limit) {
      if (range.start >= range.end) {
        throw new Error('Historical records exceed timestamp capacity');
      }
      const midpoint = range.start + Math.floor((range.end - range.start) / 2);
      // Push right half first so left half is popped first (chronological order).
      pendingSubRanges.push({ start: midpoint + 1, end: range.end });
      pendingSubRanges.push({ start: range.start, end: midpoint });
      continue;
    }

    items.push(...(raw as T[]));
  }

  return {
    items,
    completed: true,
    haltedReason: 'COMPLETED',
    cursor: null,
    requestsUsed,
    rateLimitRetries,
  };
}

/**
 * Backward-compatible bounded historical paginator that fetches the entire
 * requested range within `maxRequests` (default 200) or throws on exhaustion.
 */
export async function fetchBoundedHistory(
  request: (params: Record<string, string>) => Promise<unknown>,
  symbol: string,
  startTime: number,
  endTime: number,
  limit: number,
  options: BoundedHistoryOptions = {},
): Promise<unknown[]> {
  const batch = await fetchBoundedHistoryBatch(
    request,
    symbol,
    startTime,
    endTime,
    limit,
    options,
  );
  if (!batch.completed) {
    if (batch.haltedReason === 'BUDGET_EXHAUSTED') {
      throw new Error('Historical synchronization request budget exceeded');
    }
    throw new Error(batch.error ?? 'Historical synchronization halted');
  }
  return batch.items;
}
