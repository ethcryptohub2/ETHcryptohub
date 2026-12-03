import { runAdvisoryAgents } from '../lib/ai/agent-runtime';

declare global {
  var __smartexitAiAgentWorkerStarted: boolean | undefined;
}

const TICK_INTERVAL_MS = 60_000;

export function ensureAiAgentWorkerStarted() {
  if (globalThis.__smartexitAiAgentWorkerStarted) {
    return;
  }
  globalThis.__smartexitAiAgentWorkerStarted = true;

  const runTick = async () => {
    try {
      await runAdvisoryAgents({
        triggerSource: 'WORKER',
        forceRun: false,
        limit: 4,
      });
    } catch (error) {
      console.error(
        '[ai-agent-worker]',
        error instanceof Error ? error.message : 'Unknown error',
      );
    }
  };

  setTimeout(() => {
    void runTick();
  }, 15_000);

  setInterval(() => {
    void runTick();
  }, TICK_INTERVAL_MS);
}
