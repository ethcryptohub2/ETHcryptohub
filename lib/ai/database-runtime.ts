import type { Provider } from './gateway';
import { createBudgetedAdvisoryRuntime } from './runtime-admission';
import { reserveProviderRuntime } from './test-budget';

export function externalAiEnabled(): boolean {
  return process.env.SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED === 'true';
}

export function createDatabaseBackedAdvisoryRuntime(
  providers: readonly Provider[],
) {
  return createBudgetedAdvisoryRuntime(providers, {
    enabled: externalAiEnabled,
    reserve: async configurationId => {
      if (!externalAiEnabled()) return false;

      const reservation = await reserveProviderRuntime(configurationId);

      return reservation !== null && externalAiEnabled();
    },
  });
}