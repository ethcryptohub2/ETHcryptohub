import type { Provider } from './gateway';
import type { Finding } from './supervisor';
import { query } from '../db';
import {
  createDatabaseBackedAdvisoryRuntime,
  externalAiEnabled,
} from './database-runtime';
import { createAdvisorySupervisor } from './supervisor';
import {
  selectAgentProviders,
  type AgentAssignment,
} from './agent-routing';

export function createDatabaseAdvisorySupervisor(
  providers: readonly Provider[],
) {
  const offline = createAdvisorySupervisor();

  if (!externalAiEnabled() || providers.length === 0) {
    return offline;
  }

  return async function inspect(
    event: Parameters<typeof offline>[0],
  ) {
    if (!externalAiEnabled() || event.environment !== 'DEMO') {
      return offline(event);
    }

    const baseline = await offline(event);

    if (!baseline.findings.length) return baseline;

    try {
      const assignments = await query<AgentAssignment>(`
        SELECT a.id, a.agent_role, a.provider_id,
               a.priority, a.enabled
          FROM public.ai_advisory_agents a
          JOIN public.ai_provider_configs p
            ON p.id = a.provider_id
         WHERE a.enabled = true AND p.enabled = true
         ORDER BY a.priority, a.id
         LIMIT 100
      `);

      const gateways = new Map<
        Finding['role'],
        ReturnType<typeof createDatabaseBackedAdvisoryRuntime>
      >();

      for (const role of new Set(
        baseline.findings.map(finding => finding.role),
      )) {
        if (!externalAiEnabled()) return baseline;

        const selected = selectAgentProviders(
          role, assignments.rows, providers,
        );

        if (selected.length) {
          gateways.set(
            role,
            createDatabaseBackedAdvisoryRuntime(selected),
          );
        }
      }

      const supervisor = createAdvisorySupervisor({
        gatewayForRole: role => gateways.get(role),
        allowProviderCalls: externalAiEnabled,
      });

      return supervisor(event);
    } catch {
      return baseline;
    }
  };
}