import { resolveSupervisorRuntimeIdentity, runAdvisoryAgents } from '../lib/ai/agent-runtime';

declare global {
  var __smartexitAiAgentWorkerStarted: boolean | undefined;
}

const TICK_INTERVAL_MS = 60_000;
const STARTUP_DELAY_MS = 15_000;

export type AiAgentWorkerHandle = {
  started: boolean;
  polling: boolean;
  hostId: string;
  stop: () => void;
};

export function startAiAgentWorker(options: {
  env?: Record<string, string | undefined>;
  tickIntervalMs?: number;
  startupDelayMs?: number;
  registerSignals?: boolean;
  runAdvisoryFn?: typeof runAdvisoryAgents;
} = {}): AiAgentWorkerHandle {
  const env = options.env ?? process.env;
  const identity = resolveSupervisorRuntimeIdentity(env);
  const tickIntervalMs = options.tickIntervalMs ?? TICK_INTERVAL_MS;
  const startupDelayMs = options.startupDelayMs ?? STARTUP_DELAY_MS;
  const runAdvisory = options.runAdvisoryFn ?? runAdvisoryAgents;

  let stopped = false;
  let tickRunning = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearScheduled = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const scheduleNext = (delayMs: number) => {
    if (stopped) return;
    clearScheduled();
    timer = setTimeout(() => {
      void executeTick();
    }, delayMs);
    timer.unref?.();
  };

  const executeTick = async () => {
    if (stopped || tickRunning) return;
    tickRunning = true;
    try {
      await runAdvisory({
        triggerSource: 'WORKER',
        forceRun: false,
        limit: 4,
        env,
      });
    } catch (error) {
      console.error(
        '[ai-agent-worker]',
        error instanceof Error ? error.message : 'Unknown error',
      );
    } finally {
      tickRunning = false;
      if (!stopped && identity.deploymentGateEnabled) {
        scheduleNext(tickIntervalMs);
      }
    }
  };

  if (!identity.deploymentGateEnabled) {
    console.info(
      `[ai-agent-worker] Deployment gate SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED is disabled on ${identity.hostId}; recording single fenced host heartbeat and skipping recurring polling.`,
    );
  }

  scheduleNext(startupDelayMs);

  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearScheduled();
  };

  if (options.registerSignals !== false) {
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
  }

  return {
    started: true,
    polling: identity.deploymentGateEnabled,
    hostId: identity.hostId,
    stop,
  };
}

export function ensureAiAgentWorkerStarted(): AiAgentWorkerHandle | undefined {
  if (globalThis.__smartexitAiAgentWorkerStarted) {
    return undefined;
  }
  globalThis.__smartexitAiAgentWorkerStarted = true;
  return startAiAgentWorker();
}
