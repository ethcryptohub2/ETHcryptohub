import { runtimeCostMicros } from './runtime-cost';
import type { Provider } from './gateway';
import { createBudgetedAdvisoryRuntime } from './runtime-admission';
import { reserveProviderRuntime } from './test-budget';

export function externalAiEnabled(): boolean {
  return process.env.SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED === 'true';
}

export function createDatabaseBackedAdvisoryRuntime(
  providers: readonly Provider[],
) {
  const rawCost = process.env.SMARTEXIT_AI_RUNTIME_MAX_COST_USD ?? '';
  const expectedCost = runtimeCostMicros(rawCost);

  if (expectedCost === null ||
      providers.some(p => p.requestCostMicros !== expectedCost)) {
    throw new Error('Runtime cost reservation mismatch.');
  }

  return createBudgetedAdvisoryRuntime(providers, {
    enabled: externalAiEnabled,
    reserve: async configurationId => {
      if (!externalAiEnabled() ||
          process.env.SMARTEXIT_AI_RUNTIME_MAX_COST_USD !== rawCost) {
        return false;
      }

      const reservation = await reserveProviderRuntime(configurationId);

      return reservation !== null && externalAiEnabled();
    },
  });
}