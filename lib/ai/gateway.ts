export type ProviderId =
  | 'OPENAI'
  | 'GEMINI'
  | 'DEEPSEEK'
  | 'GROQ'
  | 'OPENROUTER'
  | 'NARAROUTER'
  | 'XAI'
  | 'ANTHROPIC'
  | 'OLLAMA'
  | 'CUSTOM';
export type Failure =
  | 'TIMEOUT'
  | 'RATE_LIMIT'
  | 'QUOTA_EXCEEDED'
  | 'CREDITS_EXHAUSTED'
  | 'AUTHENTICATION'
  | 'ACCESS_DENIED'
  | 'REGIONAL_RESTRICTION'
  | 'MODEL_ACCESS'
  | 'NETWORK'
  | 'INVALID_OUTPUT'
  | 'PROVIDER';

export class ProviderFailure extends Error {
  readonly kind: Failure;
  readonly retryAfterMs: number;
  readonly httpStatus?: number;
  readonly detail?: string;
  constructor(kind: Failure, retryAfterMs = 0, httpStatus?: number, detail?: string) {
    super(kind);
    this.kind = kind;
    this.retryAfterMs = retryAfterMs;
    this.httpStatus = httpStatus;
    this.detail = detail;
  }
}

export type Provider = {
  id: ProviderId;
  configurationId?: number;
  model: string;
  enabled: boolean;
  priority: number;
  timeoutMs: number;
  cooldownMs: number;
  failuresBeforeOpen: number;
  dailyRequestLimit: number;
  dailyCostMicros: number;
  monthlyCostMicros: number;
  /** Configured conservative upper bound, including unsuccessful attempts. */
  requestCostMicros: number;
  freeEligibilityVerified?: boolean;
  consumeUsage?: () => {
    inputTokens: number | null;
    outputTokens: number | null;
    reportedCostUsd: string | null;
  } | null;
  request(input: string, model: string, signal: AbortSignal): Promise<unknown>;
};

type Usage = { period: string; requests: number; reservedCostMicros: number };
type State = {
  failures: number; blockedUntil: number; inFlight: boolean; rateLimitedUntil: number;
  day?: Usage; month?: Usage;
};

export function createAiGateway(
  providers: readonly Provider[],
  options: {
    enabled: () => boolean;
    now?: () => number;
    reserveDurable?: (provider: Provider, input: string) => Promise<boolean>;
    requireDurableBudget?: boolean;
  },
) {
  const now = options.now ?? Date.now;
  const ordered = [...providers].sort((a, b) => a.priority - b.priority);
  const states = new Map<string, State>();
  const identity = (provider: Provider): string =>
    provider.configurationId === undefined
      ? provider.id
      : `config:${provider.configurationId}`;
  for (const provider of ordered) {
    const limits = [provider.timeoutMs, provider.cooldownMs, provider.failuresBeforeOpen,
      provider.dailyRequestLimit, provider.dailyCostMicros, provider.monthlyCostMicros, provider.requestCostMicros];
    if ((provider.configurationId !== undefined &&
         (!Number.isSafeInteger(provider.configurationId) ||
          provider.configurationId < 1)) ||
        states.has(identity(provider)) ||
        !provider.model.trim() || !Number.isFinite(provider.priority) ||
        limits.some((value) => !Number.isSafeInteger(value) || value < 0) ||
        (provider.requestCostMicros === 0 &&
          provider.freeEligibilityVerified !== true) ||
        provider.timeoutMs === 0 || provider.timeoutMs > 60_000 || provider.failuresBeforeOpen === 0) {
      throw new Error('Invalid AI provider configuration.');
    }
    states.set(identity(provider), { failures: 0, blockedUntil: 0, inFlight: false, rateLimitedUntil: 0 });
  }

  function reserve(provider: Provider, state: State, timestamp: number) {
    const iso = new Date(timestamp).toISOString();
    const day = iso.slice(0, 10);
    const month = iso.slice(0, 7);
    if (state.day?.period !== day) state.day = { period: day, requests: 0, reservedCostMicros: 0 };
    if (state.month?.period !== month) state.month = { period: month, requests: 0, reservedCostMicros: 0 };
    const cost = provider.requestCostMicros;
    if (state.day.requests >= provider.dailyRequestLimit ||
        cost > provider.dailyCostMicros - state.day.reservedCostMicros ||
        cost > provider.monthlyCostMicros - state.month.reservedCostMicros) return false;
    for (const usage of [state.day, state.month]) {
      usage.requests++;
      usage.reservedCostMicros += cost;
    }
    return true;
  }

  async function analyze<T>(input: string, validate: (response: unknown) => T) {
    const attempts: { provider: ProviderId; failure: Failure }[] = [];
    if (!options.enabled()) return { status: 'DISABLED' as const, attempts };
    if (!input.trim() || input.length > 16_000) return { status: 'INVALID_INPUT' as const, attempts };
    for (const provider of ordered) {
      if (!options.enabled()) return { status: 'DISABLED' as const, attempts };
      const state = states.get(identity(provider))!;
      const timestamp = now();
      if (!Number.isSafeInteger(timestamp) ||
          timestamp < 0 || timestamp > 8640000000000000) {
        return { status: 'UNAVAILABLE' as const, attempts };
      }
      if (!provider.enabled || state.inFlight || timestamp < Math.max(state.blockedUntil, state.rateLimitedUntil) ||
          !reserve(provider, state, timestamp)) continue;
      state.inFlight = true;
      if (options.requireDurableBudget || options.reserveDurable) {
        let admitted = false;
        try {
          admitted = Boolean(
            options.reserveDurable &&
            await options.reserveDurable(provider, input)
          );
        } catch {
          admitted = false;
        }
        if (!admitted || !options.enabled()) {
          state.inFlight = false;
          if (!options.enabled()) {
            return { status: 'DISABLED' as const, attempts };
          }
          continue;
        }
      }
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const response = await Promise.race([
          Promise.resolve().then(() => {
            if (!options.enabled() || controller.signal.aborted) {
              throw new ProviderFailure('PROVIDER');
            }
            return provider.request(input, provider.model, controller.signal);
          }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              reject(new ProviderFailure('TIMEOUT'));
              controller.abort();
            }, provider.timeoutMs);
          }),
        ]);
        if (!options.enabled()) {
          controller.abort();
          return { status: 'DISABLED' as const, attempts };
        }
        let value: T;
        try { value = validate(response); }
        catch { throw new ProviderFailure('INVALID_OUTPUT'); }
        if (!options.enabled()) {
          controller.abort();
          return { status: 'DISABLED' as const, attempts };
        }
        state.failures = 0;
        state.blockedUntil = 0;
        return {
          status: 'OK' as const,
          provider: provider.id,
          ...(provider.configurationId === undefined
            ? {} : { configurationId: provider.configurationId }),
          model: provider.model,
          value,
          attempts,
        };
      } catch (error) {
        if (!options.enabled()) {
          controller.abort();
          return { status: 'DISABLED' as const, attempts };
        }
        const failure = error instanceof ProviderFailure ? error : new ProviderFailure('NETWORK');
        attempts.push({ provider: provider.id, failure: failure.kind });
        state.failures++;
        const delay = Number.isFinite(failure.retryAfterMs) ? Math.max(0, failure.retryAfterMs) : 0;
        const failedAt = now();
        if (!Number.isSafeInteger(failedAt) ||
            failedAt < 0 || failedAt > 8640000000000000) {
          return { status: 'UNAVAILABLE' as const, attempts };
        }
        if (failure.kind === 'RATE_LIMIT') {
          state.rateLimitedUntil = Math.min(
            Number.MAX_SAFE_INTEGER,
            failedAt + Math.max(delay, provider.cooldownMs),
          );
        } else if (failure.kind === 'CREDITS_EXHAUSTED' ||
                   failure.kind === 'QUOTA_EXCEEDED' ||
                   failure.kind === 'AUTHENTICATION' ||
                   failure.kind === 'ACCESS_DENIED' ||
                   failure.kind === 'REGIONAL_RESTRICTION' ||
                   failure.kind === 'MODEL_ACCESS') {
          state.blockedUntil = Math.min(
            Number.MAX_SAFE_INTEGER,
            failedAt + Math.max(delay, provider.cooldownMs),
          );
        }
        if (state.failures >= provider.failuresBeforeOpen) {
          state.blockedUntil = Math.min(
            Number.MAX_SAFE_INTEGER,
            failedAt + provider.cooldownMs,
          );
        }
      } finally {
        clearTimeout(timer);
        state.inFlight = false;
      }
    }
    return { status: 'UNAVAILABLE' as const, attempts };
  }

  function status() {
    return ordered.map(provider => {
      const { id, model, enabled, configurationId } = provider;
      const state = states.get(identity(provider))!;
      return { id, model, enabled, ...(configurationId === undefined ? {} : { configurationId }), failures: state.failures, blockedUntil: state.blockedUntil,
        rateLimitedUntil: state.rateLimitedUntil, dailyUsage: state.day && { ...state.day },
        monthlyUsage: state.month && { ...state.month } };
    });
  }

  return { analyze, status };
}
