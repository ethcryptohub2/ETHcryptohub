import { randomUUID } from 'node:crypto';
import { binanceRateLimiter, type CircuitBreakerStatus } from './binance-rate-limit';
import { authQuery as query } from './db';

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
      save: async (status, expectedProbeToken) => {
        if (expectedProbeToken) {
          await query(
            `UPDATE public.app_settings
                SET value_json = $2::jsonb, updated_at = NOW()
              WHERE key = $1 AND value_json->>'probeToken' = $3
              RETURNING key`,
            [cbKey, JSON.stringify(status), expectedProbeToken],
          );
          return;
        }
        await query(
          `INSERT INTO public.app_settings (key, value_json, updated_at)
           VALUES ($1, $2::jsonb, NOW())
           ON CONFLICT (key) DO UPDATE
             SET value_json = EXCLUDED.value_json, updated_at = NOW()
           WHERE NOT (
             public.app_settings.value_json->>'state' = 'OPEN'
             AND COALESCE((public.app_settings.value_json->>'cooldownUntil')::bigint, 0)
                   > (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint
             AND EXCLUDED.value_json->>'state' = 'CLOSED'
           )
             AND NOT (
               public.app_settings.value_json->>'state' = 'OPEN'
               AND EXCLUDED.value_json->>'state' = 'OPEN'
               AND COALESCE((public.app_settings.value_json->>'cooldownUntil')::bigint, 0)
                     > COALESCE((EXCLUDED.value_json->>'cooldownUntil')::bigint, 0)
             )`,
          [cbKey, JSON.stringify(status)],
        );
      },
      claimHalfOpenProbe: async (now, leaseMs) => {
        const probeToken = randomUUID();
        const result = await query(
          `UPDATE public.app_settings
              SET value_json = value_json || jsonb_build_object(
                    'state', 'HALF_OPEN',
                    'probeToken', $2::text,
                    'probeLeaseUntil', $3::bigint
                  ),
                  updated_at = NOW()
            WHERE key = $1
              AND value_json->>'state' IN ('OPEN', 'HALF_OPEN')
              AND COALESCE((value_json->>'cooldownUntil')::bigint, 0) <= $4::bigint
              AND COALESCE((value_json->>'probeLeaseUntil')::bigint, 0) <= $4::bigint
            RETURNING key`,
          [cbKey, probeToken, now + leaseMs, now],
        );
        return result.rows.length > 0 ? probeToken : null;
      },
    });
  }
  return binanceRateLimiter.hydrate(now);
}
