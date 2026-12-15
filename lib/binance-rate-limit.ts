export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export interface CircuitBreakerStatus {
  state: CircuitState;
  statusCode: number | null;
  reason: string | null;
  trippedAt: number | null;
  cooldownUntil: number | null;
  consecutiveTrips: number;
  usedWeight1m: number;
  weightLimit1m: number;
}

export interface BinanceRequestPermit {
  generation: number;
  halfOpenProbe: boolean;
  probeToken: string | null;
}

interface CircuitBreakerPersistence {
  load: () => Promise<Partial<CircuitBreakerStatus> | null>;
  save: (status: CircuitBreakerStatus, expectedProbeToken?: string) => Promise<void>;
  claimHalfOpenProbe?: (now: number, leaseMs: number) => Promise<string | null>;
}

export class BinanceCooldownError extends Error {
  readonly statusCode: number;
  readonly cooldownUntil: number;
  readonly retryAfterMs: number;

  constructor(message: string, statusCode: number, cooldownUntil: number, now = Date.now()) {
    super(message);
    this.name = 'BinanceCooldownError';
    this.statusCode = statusCode;
    this.cooldownUntil = cooldownUntil;
    this.retryAfterMs = Math.max(0, cooldownUntil - now);
  }
}

export function parseRetryAfterMs(headerValue: string | null, now = Date.now()): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.round(seconds * 1000);
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    const diff = parsedDate - now;
    return diff > 0 ? diff : null;
  }
  return null;
}

const BINANCE_FUTURES_1M_HARD_LIMIT = 2400;
const BINANCE_FUTURES_1M_SAFE_BUDGET = 1200; // 50% safety margin
const BINANCE_REST_MAX_TIMEOUT_MS = 30_000;

interface WeightEntry {
  timestamp: number;
  weight: number;
}

class BinanceRateLimitCoordinator {
  private state: CircuitState = 'CLOSED';
  private statusCode: number | null = null;
  private reason: string | null = null;
  private trippedAt: number | null = null;
  private cooldownUntil: number | null = null;
  private consecutiveTrips = 0;

  private weightWindow: WeightEntry[] = [];
  private remoteUsedWeight1m = 0;
  private remoteWeightUpdatedAt = 0;

  private inFlight = new Map<string, Promise<unknown>>();
  private cache = new Map<string, { expiresAt: number; value: unknown }>();
  private persistence: CircuitBreakerPersistence | null = null;
  private hydrated = false;
  private hydrating: Promise<CircuitBreakerStatus> | null = null;
  private generation = 0;
  private halfOpenProbeActive = false;
  private persistenceTail: Promise<void> = Promise.resolve();

  registerPersistence(handlers: CircuitBreakerPersistence): void {
    this.persistence = handlers;
    this.hydrated = false;
    this.hydrating = null;
  }

  async hydrate(now = Date.now()): Promise<CircuitBreakerStatus> {
    if (this.hydrated || !this.persistence) return this.getStatus(now);
    if (this.hydrating) return this.hydrating;
    const generation = this.generation;
    this.hydrating = (async () => {
      const stored = await this.persistence!.load();
      if (generation !== this.generation) {
        this.hydrated = true;
        return this.getStatus(now);
      }
      const storedCooldownUntil = typeof stored?.cooldownUntil === 'number' && Number.isFinite(stored.cooldownUntil)
        ? stored.cooldownUntil
        : null;
      if (stored?.state === 'OPEN' || stored?.state === 'HALF_OPEN') {
        this.statusCode = stored.statusCode ?? 418;
        this.cooldownUntil = storedCooldownUntil;
        this.reason = stored.reason ?? (
          storedCooldownUntil === null
            ? 'Persisted Binance cooldown has no valid expiry; requests remain blocked.'
            : `Binance API cooldown active until ${new Date(storedCooldownUntil).toISOString()}.`
        );
        this.trippedAt = stored.trippedAt ?? now;
        this.consecutiveTrips = stored.consecutiveTrips ?? 1;
        this.state = storedCooldownUntil !== null && storedCooldownUntil <= now
          ? 'HALF_OPEN'
          : 'OPEN';
        this.halfOpenProbeActive = false;
      } else if (stored?.state === 'CLOSED') {
        this.state = 'CLOSED';
        this.statusCode = null;
        this.reason = null;
        this.trippedAt = null;
        this.cooldownUntil = null;
        this.consecutiveTrips = 0;
      }
      this.generation += 1;
      this.hydrated = true;
      return this.getStatus(now);
    })();
    try {
      return await this.hydrating;
    } finally {
      this.hydrating = null;
    }
  }

  getStatus(now = Date.now()): CircuitBreakerStatus {
    if (this.state === 'OPEN' && this.cooldownUntil !== null && now >= this.cooldownUntil) {
      this.state = 'HALF_OPEN';
      this.halfOpenProbeActive = false;
    }
    return {
      state: this.state,
      statusCode: this.statusCode,
      reason: this.reason,
      trippedAt: this.trippedAt,
      cooldownUntil: this.cooldownUntil,
      consecutiveTrips: this.consecutiveTrips,
      usedWeight1m: this.getCurrentUsedWeight(now),
      weightLimit1m: BINANCE_FUTURES_1M_SAFE_BUDGET,
    };
  }

  getCurrentUsedWeight(now = Date.now()): number {
    const cutoff = now - 60_000;
    this.weightWindow = this.weightWindow.filter((e) => e.timestamp > cutoff);
    const localWeight = this.weightWindow.reduce((sum, e) => sum + e.weight, 0);
    // Use remote header if it was updated within the last 60s and is higher
    if (now - this.remoteWeightUpdatedAt < 60_000) {
      return Math.max(localWeight, this.remoteUsedWeight1m);
    }
    return localWeight;
  }

  assertCanRequest(weight: number, now = Date.now()): void {
    const status = this.getStatus(now);
    if (status.state === 'OPEN') {
      if (status.cooldownUntil === null) {
        throw new BinanceCooldownError(
          'Binance API cooldown is active but its expiry could not be verified; requests remain blocked.',
          status.statusCode ?? 418,
          now,
          now,
        );
      }
      const remainingSec = Math.ceil((status.cooldownUntil - now) / 1000);
      throw new BinanceCooldownError(
        `Binance API cooldown active (HTTP ${status.statusCode ?? 418}). Resuming in ${remainingSec}s (at ${new Date(status.cooldownUntil).toISOString()}).`,
        status.statusCode ?? 418,
        status.cooldownUntil,
        now,
      );
    }
    if (status.state === 'HALF_OPEN' && this.halfOpenProbeActive) {
      throw new BinanceCooldownError(
        'Binance cooldown recovery probe is already in progress.',
        status.statusCode ?? 418,
        now + 5_000,
        now,
      );
    }
    const used = this.getCurrentUsedWeight(now);
    if (used + weight > BINANCE_FUTURES_1M_SAFE_BUDGET) {
      const oldest = this.weightWindow[0]?.timestamp ?? now;
      const waitUntil = Math.max(now + 10_000, oldest + 60_000);
      throw new BinanceCooldownError(
        `Binance API 1-minute weight safety budget reached (${used}/${BINANCE_FUTURES_1M_SAFE_BUDGET}, Binance limit ${BINANCE_FUTURES_1M_HARD_LIMIT}). Deferring requests.`,
        429,
        waitUntil,
        now,
      );
    }
  }

  async waitForBudget(weight: number, maxWaitMs = 65_000): Promise<void> {
    const startWait = Date.now();
    while (true) {
      const now = Date.now();
      const status = this.getStatus(now);
      if (status.state === 'OPEN') return; // Fail fast if already in cooldown
      const used = this.getCurrentUsedWeight(now);
      if (used + weight <= BINANCE_FUTURES_1M_SAFE_BUDGET - 80) return;
      if (now - startWait >= maxWaitMs) return;
      const oldest = this.weightWindow[0]?.timestamp ?? now;
      const sleepMs = Math.min(5_000, Math.max(250, oldest + 60_050 - now));
      await new Promise((resolve) => setTimeout(resolve, sleepMs));
    }
  }

  recordWeight(weight: number, now = Date.now()): void {
    this.weightWindow.push({ timestamp: now, weight });
  }

  async acquireRequestPermit(
    weight: number,
    now = Date.now(),
    probeLeaseMs = 20_000,
  ): Promise<BinanceRequestPermit> {
    this.assertCanRequest(weight, now);
    const status = this.getStatus(now);
    const generation = this.generation;
    const halfOpenProbe = status.state === 'HALF_OPEN';
    let probeToken: string | null = null;
    if (halfOpenProbe) {
      this.halfOpenProbeActive = true;
      try {
        const claimProbe = this.persistence?.claimHalfOpenProbe;
        if (claimProbe) {
          probeToken = await claimProbe(now, probeLeaseMs);
        }
        if (claimProbe && !probeToken) {
          this.halfOpenProbeActive = false;
          throw new BinanceCooldownError(
            'Another scanner instance owns the Binance cooldown recovery probe.',
            status.statusCode ?? 418,
            now + 5_000,
            now,
          );
        }
      } catch (error) {
        this.halfOpenProbeActive = false;
        throw error;
      }
    }
    if (generation !== this.generation || (halfOpenProbe && this.state !== 'HALF_OPEN')) {
      this.halfOpenProbeActive = false;
      throw new BinanceCooldownError(
        'Binance cooldown state changed before the recovery probe could start.',
        this.statusCode ?? 418,
        this.cooldownUntil ?? now + 5_000,
        now,
      );
    }
    const used = this.getCurrentUsedWeight(now);
    if (used + weight > BINANCE_FUTURES_1M_SAFE_BUDGET) {
      this.halfOpenProbeActive = false;
      throw new BinanceCooldownError(
        `Binance API 1-minute weight safety budget reached (${used}/${BINANCE_FUTURES_1M_SAFE_BUDGET}).`,
        429,
        now + 10_000,
        now,
      );
    }
    this.recordWeight(weight, now);
    return { generation: this.generation, halfOpenProbe, probeToken };
  }

  recordResponseHeaders(headers: Headers | Record<string, string | undefined>, now = Date.now()): void {
    const getHeader = (name: string): string | null => {
      if (typeof (headers as Headers).get === 'function') {
        return (headers as Headers).get(name);
      }
      const record = headers as Record<string, string | undefined>;
      return record[name] ?? record[name.toLowerCase()] ?? null;
    };
    const usedHeader = getHeader('x-mbx-used-weight-1m') ?? getHeader('x-mbx-used-weight');
    if (usedHeader) {
      const parsed = Number(usedHeader);
      if (Number.isFinite(parsed) && parsed >= 0) {
        this.remoteUsedWeight1m = parsed;
        this.remoteWeightUpdatedAt = now;
      }
    }
  }

  recordSuccess(permit: BinanceRequestPermit, now = Date.now()): boolean {
    if (permit.generation !== this.generation) return false;
    if (permit.halfOpenProbe) this.halfOpenProbeActive = false;
    if (this.state === 'HALF_OPEN' || this.state === 'OPEN') {
      this.state = 'CLOSED';
      this.statusCode = null;
      this.reason = null;
      this.trippedAt = null;
      this.cooldownUntil = null;
      this.consecutiveTrips = 0;
      this.generation += 1;
      this.persistStatus(now, permit.probeToken ?? undefined);
    }
    this.remoteWeightUpdatedAt = Math.max(this.remoteWeightUpdatedAt, now - 59_000);
    return true;
  }

  recordRequestFailure(
    permit: BinanceRequestPermit,
    statusCode: number | null,
    now = Date.now(),
  ): void {
    if (!permit.halfOpenProbe || permit.generation !== this.generation || this.state !== 'HALF_OPEN') return;
    this.halfOpenProbeActive = false;
    this.state = 'OPEN';
    this.statusCode = statusCode ?? this.statusCode ?? 418;
    this.trippedAt = now;
    this.cooldownUntil = now + 60_000;
    this.reason = 'Binance cooldown recovery probe failed; requests remain blocked temporarily.';
    this.generation += 1;
    this.persistStatus(now, permit.probeToken ?? undefined);
  }

  async flushPersistence(): Promise<void> {
    await this.persistenceTail;
  }

  private persistStatus(now: number, expectedProbeToken?: string): void {
    if (!this.persistence) return;
    const snapshot = this.getStatus(now);
    this.persistenceTail = this.persistenceTail
      .then(async () => this.persistence?.save(snapshot, expectedProbeToken))
      .then(() => undefined)
      .catch((error: unknown) => {
        const errorType = error instanceof Error ? error.name : 'UnknownError';
        console.warn('[BinanceCooldown] persisted circuit update failed', { errorType });
      });
  }

  trip(statusCode: number, retryAfterHeader: string | null, reason?: string, now = Date.now()): BinanceCooldownError {
    this.consecutiveTrips += 1;
    let retryAfterMs = parseRetryAfterMs(retryAfterHeader, now);
    if (retryAfterMs === null && reason) {
      const match = /banned until (\d{13})/i.exec(reason);
      if (match) {
        const banUntil = Number(match[1]);
        if (Number.isFinite(banUntil) && banUntil > now) {
          retryAfterMs = banUntil - now;
        }
      }
    }
    const isBan = statusCode === 418;
    const isAccessBlock = statusCode === 403 || statusCode === 451;
    const baseMs = isBan ? 180_000 : isAccessBlock ? 120_000 : 60_000; // 3m 418 ban, 2m 403/451 block, 1m 429 rate limit
    const maxMs = 15 * 60_000; // cap at 15m
    const exponent = Math.min(4, this.consecutiveTrips - 1);
    const jitter = Math.floor(Math.random() * 5_000);
    const computedMs = Math.min(maxMs, baseMs * 2 ** exponent + jitter);
    const cooldownMs = retryAfterMs !== null ? Math.max(retryAfterMs, isBan ? 60_000 : 15_000) : computedMs;

    this.generation += 1;
    this.halfOpenProbeActive = false;
    this.state = 'OPEN';
    this.statusCode = statusCode;
    this.trippedAt = now;
    this.cooldownUntil = now + cooldownMs;
    const safeReason = reason?.replace(/https?:\/\/\S+/gi, '[provider]').slice(0, 180);
    this.reason = safeReason ?? (isBan
      ? `Binance IP rate-limit ban (HTTP 418). Cooldown until ${new Date(this.cooldownUntil).toISOString()}.`
      : isAccessBlock
        ? `Binance access restricted (HTTP ${statusCode}). Cooldown until ${new Date(this.cooldownUntil).toISOString()}.`
        : `Binance rate limit exceeded (HTTP 429). Cooldown until ${new Date(this.cooldownUntil).toISOString()}.`);
    this.persistStatus(now);

    return new BinanceCooldownError(this.reason, statusCode, this.cooldownUntil, now);
  }

  reset(): void {
    this.generation += 1;
    this.halfOpenProbeActive = false;
    this.state = 'CLOSED';
    this.statusCode = null;
    this.reason = null;
    this.trippedAt = null;
    this.cooldownUntil = null;
    this.consecutiveTrips = 0;
    this.weightWindow = [];
    this.remoteUsedWeight1m = 0;
    this.remoteWeightUpdatedAt = 0;
    this.inFlight.clear();
    this.cache.clear();
    this.hydrated = false;
    this.hydrating = null;
  }

  getCached<T>(key: string, now = Date.now()): T | null {
    const entry = this.cache.get(key);
    if (!entry) return null;
    if (now >= entry.expiresAt) {
      this.cache.delete(key);
      return null;
    }
    return entry.value as T;
  }

  setCached<T>(key: string, value: T, ttlMs: number, now = Date.now()): void {
    // Keep cache bounded to 1500 entries
    if (this.cache.size >= 1500) {
      const firstKey = this.cache.keys().next().value;
      if (firstKey !== undefined) this.cache.delete(firstKey);
    }
    this.cache.set(key, { expiresAt: now + ttlMs, value });
  }

  async dedupe<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.inFlight.get(key);
    if (existing) return existing as Promise<T>;
    const promise = fn().finally(() => {
      this.inFlight.delete(key);
    });
    this.inFlight.set(key, promise);
    return promise;
  }
}

const globalForRateLimiter = globalThis as typeof globalThis & {
  __smartexitBinanceRateLimiter?: BinanceRateLimitCoordinator;
};
export const binanceRateLimiter =
  globalForRateLimiter.__smartexitBinanceRateLimiter ??= new BinanceRateLimitCoordinator();

/**
 * Wrapper around fetch for Binance Futures REST APIs with:
 * - Circuit breaker check before making any request
 * - Weight accounting & x-mbx-used-weight-1m tracking
 * - Immediate circuit trip on HTTP 418 or 429 honoring Retry-After
 */
export async function fetchBinanceRest(
  request: typeof fetch,
  url: string | URL,
  options: { weight: number; timeoutMs?: number; now?: number; tripOnAccessBlock?: boolean } = { weight: 2 },
): Promise<Response> {
  await binanceRateLimiter.hydrate(options.now ?? Date.now());
  if (options.now === undefined) {
    await binanceRateLimiter.waitForBudget(options.weight);
  }
  const now = options.now ?? Date.now();
  const requestedTimeoutMs = options.timeoutMs ?? 10_000;
  const timeoutMs = Number.isFinite(requestedTimeoutMs)
    ? Math.max(1, Math.min(BINANCE_REST_MAX_TIMEOUT_MS, requestedTimeoutMs))
    : 10_000;
  const permit = await binanceRateLimiter.acquireRequestPermit(options.weight, now, timeoutMs + 5_000);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      const error = new Error('Binance request timed out.');
      error.name = 'TimeoutError';
      reject(error);
    }, timeoutMs);
  });
  try {
    const response = await Promise.race([
      request(url, { signal: controller.signal, cache: 'no-store' }),
      timedOut,
    ]);
    binanceRateLimiter.recordResponseHeaders(response.headers, Date.now());

    if (response.status === 418 || response.status === 429) {
      throw binanceRateLimiter.trip(
        response.status,
        response.headers.get('retry-after'),
        `Binance API ${response.status}`,
        Date.now(),
      );
    }

    if ((response.status === 403 || response.status === 451) && (options.tripOnAccessBlock || request === globalThis.fetch)) {
      binanceRateLimiter.trip(
        response.status,
        response.headers.get('retry-after'),
        `Binance API ${response.status}`,
        Date.now(),
      );
      return response;
    }
    if (response.ok && !binanceRateLimiter.recordSuccess(permit, Date.now())) {
      throw new Error('Late Binance response discarded after circuit state changed.');
    }
    if (!response.ok) {
      binanceRateLimiter.recordRequestFailure(permit, response.status, Date.now());
    }
    return response;
  } catch (error) {
    if (!(error instanceof BinanceCooldownError)) {
      binanceRateLimiter.recordRequestFailure(permit, null, Date.now());
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
