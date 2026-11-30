import type { Provider } from './gateway';
import {
  createDatabaseBackedAdvisoryRuntime,
  externalAiEnabled,
} from './database-runtime';
import { createAdvisorySupervisor } from './supervisor';

export function createDatabaseAdvisorySupervisor(
  providers: readonly Provider[],
) {
  if (!externalAiEnabled() || providers.length === 0) {
    return createAdvisorySupervisor();
  }

  try {
    const gateway =
      createDatabaseBackedAdvisoryRuntime(providers);

    return createAdvisorySupervisor({
      gateway,
      allowProviderCalls: externalAiEnabled,
    });
  } catch {
    return createAdvisorySupervisor();
  }
}