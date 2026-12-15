import { randomUUID } from 'node:crypto';
import type { QueryResultRow } from 'pg';

export const SCANNER_EXECUTION_LOCK_KEY = 'scanner_execution_lock';
export const DEFAULT_EXECUTION_LOCK_TTL_MS = 60_000;

export type ScannerExecutionLockPayload = {
  ownerId?: string;
  status: 'RUNNING' | 'IDLE';
  lockedAt: number;
  startedAt?: string;
  heartbeatAt?: number;
  leaseUntil?: number;
  completedAt?: string;
  lastResult?: unknown;
};

export type LockQueryFn = <T extends QueryResultRow = QueryResultRow>(
  sql: string,
  params?: unknown[],
) => Promise<{ rows: T[] }>;

async function defaultLockQuery<T extends QueryResultRow = QueryResultRow>(
  sql: string,
  params: unknown[] = [],
): Promise<{ rows: T[] }> {
  const { authQuery } = await import('./db');
  return authQuery<T>(sql, params);
}

export async function acquireExecutionLock(options: {
  now?: number;
  ttlMs?: number;
  ownerId?: string;
  queryFn?: LockQueryFn;
} = {}): Promise<{
  acquired: boolean;
  ownerId: string;
  lastResult?: unknown;
  leaseUntil?: number;
}> {
  const now = options.now ?? Date.now();
  const ttlMs = options.ttlMs ?? DEFAULT_EXECUTION_LOCK_TTL_MS;
  const ownerId = options.ownerId ?? randomUUID();
  const queryFn = options.queryFn ?? defaultLockQuery;
  const leaseUntil = now + ttlMs;
  const staleLegacyCutoff = now - ttlMs;

  const payload: ScannerExecutionLockPayload = {
    ownerId,
    status: 'RUNNING',
    lockedAt: now,
    startedAt: new Date(now).toISOString(),
    heartbeatAt: now,
    leaseUntil,
  };

  try {
    const acquiredRes = await queryFn<{ value_json: ScannerExecutionLockPayload }>(
      `INSERT INTO public.app_settings (key, value_json, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE
         SET value_json = EXCLUDED.value_json, updated_at = NOW()
       WHERE (public.app_settings.value_json->>'status' IS DISTINCT FROM 'RUNNING')
          OR ((public.app_settings.value_json->>'leaseUntil') IS NOT NULL
              AND (public.app_settings.value_json->>'leaseUntil')::bigint < $3)
          OR ((public.app_settings.value_json->>'leaseUntil') IS NULL
              AND COALESCE((public.app_settings.value_json->>'lockedAt')::bigint, 0) < $4)
       RETURNING value_json`,
      [SCANNER_EXECUTION_LOCK_KEY, JSON.stringify(payload), now, staleLegacyCutoff],
    );

    if (acquiredRes.rows.length > 0) {
      return { acquired: true, ownerId, leaseUntil };
    }

    const currentRes = await queryFn<{ value_json: ScannerExecutionLockPayload }>(
      `SELECT value_json FROM public.app_settings WHERE key = $1 LIMIT 1`,
      [SCANNER_EXECUTION_LOCK_KEY],
    );
    const active = currentRes.rows[0]?.value_json;
    return {
      acquired: false,
      ownerId,
      lastResult: active?.lastResult,
      leaseUntil: active?.leaseUntil,
    };
  } catch (error) {
    console.warn('[ScannerLock] Execution lock acquisition failed; failing open only on DB outage:', error instanceof Error ? error.message : error);
    return { acquired: true, ownerId, leaseUntil };
  }
}

export async function renewExecutionLock(
  ownerId: string,
  options: { now?: number; ttlMs?: number; queryFn?: LockQueryFn } = {},
): Promise<boolean> {
  const now = options.now ?? Date.now();
  const ttlMs = options.ttlMs ?? DEFAULT_EXECUTION_LOCK_TTL_MS;
  const queryFn = options.queryFn ?? defaultLockQuery;
  const leaseUntil = now + ttlMs;

  try {
    const res = await queryFn<{ key: string }>(
      `UPDATE public.app_settings
       SET value_json = value_json || jsonb_build_object('heartbeatAt', $3::bigint, 'leaseUntil', $4::bigint, 'lockedAt', $3::bigint),
           updated_at = NOW()
       WHERE key = $1
         AND value_json->>'status' = 'RUNNING'
         AND value_json->>'ownerId' = $2
       RETURNING key`,
      [SCANNER_EXECUTION_LOCK_KEY, ownerId, now, leaseUntil],
    );
    return res.rows.length > 0;
  } catch {
    return false;
  }
}

export async function releaseExecutionLock(
  ownerId: string,
  resultData?: unknown,
  options: { now?: number; queryFn?: LockQueryFn } = {},
): Promise<boolean> {
  const now = options.now ?? Date.now();
  const queryFn = options.queryFn ?? defaultLockQuery;
  const payload: ScannerExecutionLockPayload = {
    ownerId,
    status: 'IDLE',
    lockedAt: now,
    completedAt: new Date(now).toISOString(),
    ...(resultData !== undefined ? { lastResult: resultData } : {}),
  };

  try {
    const res = await queryFn<{ key: string }>(
      `UPDATE public.app_settings
       SET value_json = $1::jsonb, updated_at = NOW()
       WHERE key = $2
         AND (value_json->>'ownerId' = $3 OR value_json->>'ownerId' IS NULL)
       RETURNING key`,
      [JSON.stringify(payload), SCANNER_EXECUTION_LOCK_KEY, ownerId],
    );
    return res.rows.length > 0;
  } catch (error) {
    console.warn('[ScannerLock] Execution lock release failed:', error instanceof Error ? error.message : error);
    return false;
  }
}
