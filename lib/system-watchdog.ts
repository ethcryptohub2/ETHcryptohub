export const WATCHDOG_INTERVAL_MS = 60_000;
export const WATCHDOG_STALE_SCANNER_MS = 10 * 60_000;
export const WATCHDOG_STATE_KEY = 'system_watchdog_state';
export const WATCHDOG_INCIDENTS_KEY = 'system_watchdog_incidents';

type WatchdogIncident = {
  at: string;
  type: 'SCANNER_STALE' | 'SCANNER_RECOVERY_FAILED' | 'WORKER_OFFLINE';
  message: string;
};

type WatchdogState = {
  checkedAt: string;
  scannerFresh: boolean;
  workerStatus: 'ONLINE' | 'DEGRADED' | 'DORMANT' | 'OFFLINE' | 'UNKNOWN';
  recoveryAttempted: boolean;
  recoverySucceeded: boolean;
  incidentCount: number;
};

const globalForWatchdog = globalThis as typeof globalThis & {
  __smartexitSystemWatchdogTimer?: ReturnType<typeof setInterval> | null;
  __smartexitSystemWatchdogBusy?: boolean;
};

export function isWatchdogRuntimeApproved(): boolean {
  return (
    process.env.RENDER === 'true' &&
    process.env.RENDER_SERVICE_ID === 'srv-dc3ute6q1p3s73cdssl0' &&
    process.env.RENDER_GIT_BRANCH === 'functional-staging' &&
    process.env.SMARTEXIT_DEPLOYMENT_ENV?.trim().toLowerCase() === 'staging' &&
    process.env.SMARTEXIT_STAGING_NEON_BRANCH_ID?.trim() !== 'br-red-block-bizcjxvp' &&
    Boolean(process.env.SMARTEXIT_STAGING_NEON_BRANCH_ID?.trim()) &&
    Boolean(process.env.SMARTEXIT_STAGING_DIAGNOSTICS_DB_IDENTITY?.trim())
  );
}

export function didWatchdogRecoverySucceed(
  recoveryStartedAt: string,
  lastSuccessfulScanAt: string | null,
): boolean {
  const startedAt = Date.parse(recoveryStartedAt);
  const successAt = lastSuccessfulScanAt ? Date.parse(lastSuccessfulScanAt) : 0;
  return Number.isFinite(startedAt) && successAt > startedAt;
}

export function isScannerStateFresh(
  scanner: {
    lastSuccessfulScanAt: string | null;
    coveragePercent: number;
    totalEligible: number;
    cacheEntries: number;
  },
  now = Date.now(),
): boolean {
  const lastSuccess = scanner.lastSuccessfulScanAt ? Date.parse(scanner.lastSuccessfulScanAt) : 0;
  return (
    Number.isFinite(lastSuccess) &&
    lastSuccess > 0 &&
    lastSuccess <= now &&
    now - lastSuccess <= WATCHDOG_STALE_SCANNER_MS &&
    scanner.totalEligible > 0 &&
    scanner.coveragePercent >= 95 &&
    scanner.cacheEntries > 0
  );
}

async function persistWatchdogState(state: WatchdogState, incidents: WatchdogIncident[]): Promise<void> {
  try {
    const db = await import('./db'); const query = db.authQuery ?? db.query;
    await query(
      `INSERT INTO public.app_settings (key, value_json, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = NOW()`,
      [WATCHDOG_STATE_KEY, JSON.stringify(state)],
    );
    await query(
      `INSERT INTO public.app_settings (key, value_json, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = NOW()`,
      [WATCHDOG_INCIDENTS_KEY, JSON.stringify(incidents.slice(-20))],
    );
  } catch {
    // The watchdog must never fail closed by starting external recovery or trading.
  }
}

async function readIncidents(): Promise<WatchdogIncident[]> {
  try {
    const db = await import('./db'); const query = db.authQuery ?? db.query;
    const result = await query<{ value_json: WatchdogIncident[] }>(
      'SELECT value_json FROM public.app_settings WHERE key = $1 LIMIT 1',
      [WATCHDOG_INCIDENTS_KEY],
    );
    return Array.isArray(result.rows[0]?.value_json) ? result.rows[0].value_json : [];
  } catch {
    return [];
  }
}

export async function runSystemWatchdogCheck(): Promise<WatchdogState> {
  const checkedAt = new Date().toISOString();
  if (!isWatchdogRuntimeApproved()) {
    return {
      checkedAt,
      scannerFresh: false,
      workerStatus: 'UNKNOWN',
      recoveryAttempted: false,
      recoverySucceeded: false,
      incidentCount: 0,
    };
  }

  const [{ getScannerV2State }, { getWorkerHealthStatus }, { triggerCoordinatedV2Scan }] =
    await Promise.all([
      import('./scanner-scheduler'),
      import('./worker-lease'),
      import('./scanner-scheduler'),
    ]);

  const [scanner, worker] = await Promise.all([
    getScannerV2State(),
    getWorkerHealthStatus(),
  ]);

  const scannerFresh = isScannerStateFresh(scanner);

  const incidents = await readIncidents();
  let recoveryAttempted = false;
  let recoverySucceeded = false;

  if (!scannerFresh) {
    incidents.push({
      at: checkedAt,
      type: 'SCANNER_STALE',
      message: 'Scanner freshness exceeded the 10-minute watchdog threshold.',
    });
  }

  if (worker.status === 'OFFLINE' || worker.status === 'DORMANT') {
    incidents.push({
      at: checkedAt,
      type: 'WORKER_OFFLINE',
      message: `Primary worker status is ${worker.status}; automatic trading remains disabled.`,
    });
  }

  if (!scannerFresh) {
    recoveryAttempted = true;
    try {
      const result = await triggerCoordinatedV2Scan({ timeframe: '15m', deliverNotifications: false });
      recoverySucceeded = didWatchdogRecoverySucceed(
        checkedAt,
        result.state.lastSuccessfulScanAt,
      );
      if (!recoverySucceeded) {
        incidents.push({
          at: new Date().toISOString(),
          type: 'SCANNER_RECOVERY_FAILED',
          message: 'Bounded scanner recovery completed without fresh last-success evidence.',
        });
      }
    } catch {
      incidents.push({
        at: new Date().toISOString(),
        type: 'SCANNER_RECOVERY_FAILED',
        message: 'Bounded scanner recovery failed without starting an order or bypassing cooldown.',
      });
    }
  }

  const state: WatchdogState = {
    checkedAt,
    scannerFresh,
    workerStatus: worker.status,
    recoveryAttempted,
    recoverySucceeded,
    incidentCount: incidents.length,
  };
  await persistWatchdogState(state, incidents);
  return state;
}

export function startSystemWatchdog(): void {
  if (!isWatchdogRuntimeApproved()) return;
  if (globalForWatchdog.__smartexitSystemWatchdogTimer) return;
  if (globalForWatchdog.__smartexitSystemWatchdogBusy) return;
  globalForWatchdog.__smartexitSystemWatchdogTimer = setInterval(() => {
    if (globalForWatchdog.__smartexitSystemWatchdogBusy) return;
    globalForWatchdog.__smartexitSystemWatchdogBusy = true;
    void runSystemWatchdogCheck()
      .catch(() => undefined)
      .finally(() => {
        globalForWatchdog.__smartexitSystemWatchdogBusy = false;
      });
  }, WATCHDOG_INTERVAL_MS);
  void runSystemWatchdogCheck().catch(() => undefined);
}

export function stopSystemWatchdog(): void {
  if (globalForWatchdog.__smartexitSystemWatchdogTimer) {
    clearInterval(globalForWatchdog.__smartexitSystemWatchdogTimer);
    globalForWatchdog.__smartexitSystemWatchdogTimer = null;
  }
  globalForWatchdog.__smartexitSystemWatchdogBusy = false;
}
