import { binanceRateLimiter, type CircuitBreakerStatus } from './binance-rate-limit';
import { query } from './db';

function getCircuitBreakerKey(): string {
  const scope = process.env.SCANNER_CIRCUIT_BREAKER_SCOPE?.trim().toLowerCase() ?? '';
  return scope ? `binance_circuit_breaker:${scope}` : 'binance_circuit_breaker';
}
let persistenceRegistered = false;

export interface PersistedBinanceCooldownSnapshot {
  recorded: boolean;
  persistedState: CircuitBreakerStatus['state'] | null;
  state: CircuitBreakerStatus['state'] | null;
  cooldownUntil: number | null;
  statusCode: number | null;
  consecutiveTrips: number;
  reasonPresent: boolean;
}

export async function readPersistedBinanceCooldownSnapshot(
  now = Date.now(),
): Promise<PersistedBinanceCooldownSnapshot> {
  const res = await query<{ value_json: Partial<CircuitBreakerStatus> | null }>(
    `SELECT value_json FROM public.app_settings WHERE key = $1`,
    [getCircuitBreakerKey()],
  );
  const stored = res.rows[0]?.value_json;
  if (!stored || typeof stored !== 'object') {
    return {
      recorded: false,
      persistedState: null,
      state: null,
      cooldownUntil: null,
      statusCode: null,
      consecutiveTrips: 0,
      reasonPresent: false,
    };
  }

  const persistedState =
    stored.state === 'CLOSED' || stored.state === 'OPEN' || stored.state === 'HALF_OPEN'
      ? stored.state
      : null;
  const cooldownUntil =
    typeof stored.cooldownUntil === 'number' && Number.isFinite(stored.cooldownUntil)
      ? stored.cooldownUntil
      : null;
  const state =
    persistedState === 'OPEN' && cooldownUntil !== null && cooldownUntil <= now
      ? 'HALF_OPEN'
      : persistedState;

  return {
    recorded: true,
    persistedState,
    state,
    cooldownUntil,
    statusCode: typeof stored.statusCode === 'number' && Number.isFinite(stored.statusCode)
      ? stored.statusCode
      : null,
    consecutiveTrips: typeof stored.consecutiveTrips === 'number' && Number.isFinite(stored.consecutiveTrips)
      ? Math.max(0, Math.trunc(stored.consecutiveTrips))
      : 0,
    reasonPresent: typeof stored.reason === 'string' && stored.reason.length > 0,
  };
}

export async function ensureBinanceCooldownHydrated(now = Date.now()): Promise<CircuitBreakerStatus> {
  const cbKey = getCircuitBreakerKey();
  if (!persistenceRegistered) {
    persistenceRegistered = true;
    binanceRateLimiter.registerPersistence({
      load: async () => {
        const res = await query<{ value_json: Partial<CircuitBreakerStatus> }>(
          `SELECT value_json FROM public.app_settings WHERE key = $1`,
          [cbKey],
        );
        return res.rows[0]?.value_json ?? null;
      },
      save: async (status) => {
        await query(
          `INSERT INTO public.app_settings (key, value_json, updated_at)
           VALUES ($1, $2::jsonb, NOW())
           ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = NOW()`,
          [cbKey, JSON.stringify(status)],
        );
      },
    });
  }
  return binanceRateLimiter.hydrate(now);
}
