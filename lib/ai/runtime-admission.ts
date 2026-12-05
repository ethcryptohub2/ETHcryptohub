import {
  createAiGateway,
  type GatewayProviderState,
  type Provider,
} from './gateway';

type RuntimeOptions = {
  enabled: () => boolean;
  reserve: (configurationId: number, input: string) => Promise<boolean>;
  now?: () => number;
  sharedStates?: Map<string, GatewayProviderState>;
};

export function createBudgetedAdvisoryRuntime(
  providers: readonly Provider[],
  options: RuntimeOptions,
) {
  for (const provider of providers) {
    if (!Number.isSafeInteger(provider.configurationId) ||
        Number(provider.configurationId) < 1 ||
    provider.requestCostMicros < 0 ||
    (provider.requestCostMicros === 0 &&
      provider.freeEligibilityVerified !== true)) {
      throw new Error('Invalid runtime provider identity or cost.');
    }
  }

  return createAiGateway(providers, {
    enabled: options.enabled,
    now: options.now,
    sharedStates: options.sharedStates,
    requireDurableBudget: true,
    reserveDurable: async (provider, input) => {
      if (!options.enabled()) return false;

      const id = provider.configurationId;

      if (id === undefined ||
          !Number.isSafeInteger(id) ||
          id < 1) return false;

      const reserved = await options.reserve(id, input);

      return reserved && options.enabled();
    },
  });
}