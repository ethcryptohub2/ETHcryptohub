import * as db from '../db';
const query = db.authQuery ?? db.query;

const LIVE_SIGNAL_EVENT_TYPES = new Set<string>([
  'ENTRY_READY',
  'ENTRY_TRIGGERED',
  'TP1_HIT',
  'TP2_HIT',
  'TP3_HIT',
  'SL_HIT',
  'TRAILING_ACTIVATED',
  'TRAILING_UPDATED',
  'TRAILING_EXIT',
  'SIGNAL_EXPIRED',
  'SIGNAL_CANCELLED',
]);

type GlobalSquareWakeState = Record<string, unknown> & {
  __smartexitSquareWorkerWake?: () => void;
  __smartexitSquareWorkerWakeRequested?: boolean;
  __smartexitSquareKickRunner?: () => void;
};

/**
 * Returns true when a Square queue item represents a fresh live signal event
 * rather than a scheduled, educational, or summary post.
 */
export function isImmediateSignalEvent(
  eventType: string,
  scheduledFor?: string | null,
): boolean {
  if (scheduledFor !== null && scheduledFor !== undefined && String(scheduledFor).trim() !== '') {
    return false;
  }
  return LIVE_SIGNAL_EVENT_TYPES.has(eventType);
}

/**
 * Immediately wakes a sleeping Square publisher worker loop, or requests
 * an immediate next-cycle poll if the worker is currently mid-iteration.
 */
export function wakeSquarePublisherWorker(): void {
  const globalState = globalThis as GlobalSquareWakeState;
  globalState.__smartexitSquareWorkerWakeRequested = true;
  const wake = globalState.__smartexitSquareWorkerWake;
  if (typeof wake === 'function') {
    try {
      wake();
    } catch {
      // Ignore wake errors; the worker loop will still observe the wake flag.
    }
  }
}

export type ImmediateSquarePublishTriggerInput =
  | Array<string | number>
  | {
      signalIds?: Array<string | number>;
      reason?: string;
    };

function normalizeSignalIds(input?: ImmediateSquarePublishTriggerInput): string[] {
  const rawList = Array.isArray(input) ? input : input?.signalIds ?? [];
  const unique = new Set<string>();
  for (const item of rawList) {
    const str = String(item).trim();
    if (/^\d+$/.test(str) && Number(str) > 0) {
      unique.add(str);
    }
  }
  return [...unique];
}

/**
 * Non-blocking trigger to publish freshly created AI-approved final signals
 * to Binance Square immediately without waiting for the worker's idle sleep
 * or scheduled-content intervals.
 */
export function triggerImmediateSquarePublishForSignals(
  input?: ImmediateSquarePublishTriggerInput,
): void {
  const signalIds = normalizeSignalIds(input);

  queueMicrotask(() => {
    void (async () => {
      try {
        if (signalIds.length > 0) {
          await query(
            `UPDATE public.square_post_queue q
                SET next_attempt_at = LEAST(q.next_attempt_at, NOW()),
                    updated_at = NOW()
               FROM public.square_signal_events e
              WHERE e.id = q.signal_event_id
                AND e.signal_id = ANY($1::BIGINT[])
                AND q.status IN ('PENDING', 'RETRY_SCHEDULED')
                AND q.next_attempt_at > NOW()`,
            [signalIds],
          ).catch(() => undefined);
        }

        const globalState = globalThis as GlobalSquareWakeState;
        if (
          typeof globalState.__smartexitSquareKickRunner === 'function'
          && process.env.SQUARE_DISABLE_WORKER !== 'true'
          && process.env.NODE_ENV !== 'test'
        ) {
          globalState.__smartexitSquareKickRunner();
        }
        wakeSquarePublisherWorker();
      } catch (error) {
        console.warn(
          'Non-blocking Square immediate publish trigger skipped:',
          error instanceof Error ? error.message : error,
        );
      }
    })();
  });
}
