import type { Provider } from './gateway';
import type { Finding } from './supervisor';
import { normalizeProviderId } from './provider-id';

export type AgentAssignment = {
  id: number;
  agent_role: string;
  provider_id: string | number | null;
  priority: number;
  enabled: boolean;
};

export function selectAgentProviders(
  role: Finding['role'],
  agents: readonly AgentAssignment[],
  providers: readonly Provider[],
): Provider[] {
  const selected: Provider[] = [];
  const used = new Set<number>();

  const assignments = agents
    .filter(agent =>
      agent.enabled === true &&
      agent.agent_role === role &&
      Number.isSafeInteger(agent.id) &&
      agent.id > 0 &&
      Number.isSafeInteger(agent.priority) &&
      agent.priority >= 1 &&
      agent.priority <= 100,
    )
    .sort((a, b) =>
      a.priority - b.priority || a.id - b.id,
    );

  for (const agent of assignments) {
    try {
      const id = normalizeProviderId(agent.provider_id);

      if (used.has(id)) continue;

      const provider = providers.find(candidate =>
        candidate.enabled === true &&
        candidate.configurationId === id,
      );

      if (!provider) continue;

      used.add(id);

      selected.push({
        ...provider,
        priority: selected.length + 1,
      });
    } catch {
      // Invalid assignments cannot authorize provider calls.
    }
  }

  return selected;
}