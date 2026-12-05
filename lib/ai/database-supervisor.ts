import type { GatewayProviderState, Provider } from './gateway';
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
import {
  advisoryAssessmentSchema,
  runMultiAiConsensus,
} from './consensus';

type ExecutionMode =
  | 'SINGLE_PROVIDER'
  | 'AUTOMATIC_FAILOVER'
  | 'MULTI_AI_CONSENSUS';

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
      const settingsResult = await query<{
        emergency_stop: boolean;
        external_calls_enabled: boolean;
        execution_mode: ExecutionMode;
        primary_provider_id: number | null;
        daily_spend_limit_usd: string;
      }>(`
        SELECT emergency_stop, external_calls_enabled, execution_mode,
               primary_provider_id, daily_spend_limit_usd
          FROM public.ai_supervisor_settings
         WHERE singleton_id = TRUE
      `);
      const settings = settingsResult.rows[0];
      if (!settings || settings.emergency_stop ||
          !settings.external_calls_enabled) {
        return baseline;
      }

      const primaryProviderId = settings.primary_provider_id !== null && settings.primary_provider_id !== undefined
        ? Number(settings.primary_provider_id)
        : null;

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

      const activeRoles = [
        ...new Set(baseline.findings.map(finding => finding.role)),
      ];

      const sharedStates = new Map<string, GatewayProviderState>();
      if (settings.execution_mode === 'MULTI_AI_CONSENSUS') {
        const explanations: string[] = [];
        for (const role of activeRoles) {
          if (!externalAiEnabled()) return baseline;
          const scoped = baseline.findings.filter(
            finding => finding.role === role,
          );
          const roleEnabled = assignments.rows.some(
            assignment => assignment.enabled &&
              assignment.agent_role === role,
          );
          if (!roleEnabled) continue;

          let selected = selectAgentProviders(
            role, assignments.rows, providers,
          );
          const primary = primaryProviderId === null
            ? undefined
            : providers.find(provider =>
                provider.enabled &&
                provider.configurationId === primaryProviderId,
              );
          if (primary && !selected.some(
            provider => provider.configurationId === primary.configurationId,
          )) {
            selected = [primary, ...selected];
          } else if (primary) {
            selected = [
              primary,
              ...selected.filter(
                provider => provider.configurationId !== primary.configurationId,
              ),
            ];
          }
          if (!selected.length) continue;

          const prompt = JSON.stringify({
            instructions: 'Return only a JSON object with marketDirection (BULLISH, BEARISH, NEUTRAL, UNCERTAIN), riskAssessment (LOW, MEDIUM, HIGH, UNCERTAIN), confidence (0 to 1), summary (at most 500 characters), and uncertainty (up to five short strings). This is advisory only; do not make a trade decision.',
            evidence: {
              kind: event.kind,
              findings: scoped,
            },
          });
          const result = await runMultiAiConsensus(
            selected,
            async provider => {
              const startedAt = Date.now();
              const runtime = createDatabaseBackedAdvisoryRuntime(
                [provider],
                {
                  agentRole: role,
                  executionMode: 'MULTI_AI_CONSENSUS',
                  dailySpendLimitUsd: settings.daily_spend_limit_usd,
                  sharedStates,
                },
              );
              const analysis = await runtime.analyze(
                prompt,
                raw => {
                  let decoded: unknown = raw;
                  if (typeof raw === 'string') {
                    try {
                      const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
                      decoded = JSON.parse(cleaned);
                    } catch {
                      throw new Error('Invalid structured advisory JSON.');
                    }
                  }
                  return advisoryAssessmentSchema.parse(decoded);
                },
              );
              if (analysis.status === 'OK') {
                return {
                  providerId: provider.id,
                  model: provider.model,
                  status: 'SUCCESS',
                  responseMs: Math.max(0, Date.now() - startedAt),
                  value: analysis.value,
                };
              }
              const wasRateLimited = analysis.status === 'UNAVAILABLE' &&
                analysis.attempts.some(
                  attempt => attempt.failure === 'RATE_LIMIT',
                );
              return {
                providerId: provider.id,
                model: provider.model,
                status: wasRateLimited ? 'RATE_LIMITED' : 'INVALID_RESPONSE',
                responseMs: Math.max(0, Date.now() - startedAt),
              };
            },
          );
          explanations.push(`${role}: ${result.summary}`);
        }

        return {
          findings: baseline.findings,
          explanation: explanations.join('\n').slice(0, 1200) || null,
        };
      }

      const gateways = new Map<
        Finding['role'],
        ReturnType<typeof createDatabaseBackedAdvisoryRuntime>
      >();

      for (const role of activeRoles) {
        if (!externalAiEnabled()) return baseline;

        let selected = selectAgentProviders(
          role, assignments.rows, providers,
        );
        const roleEnabled = assignments.rows.some(
          assignment => assignment.enabled &&
            assignment.agent_role === role,
        );
        if (!roleEnabled) continue;
        const primary = primaryProviderId === null
          ? undefined
          : providers.find(provider =>
              provider.enabled &&
              provider.configurationId === primaryProviderId,
            );
        if (primary && !selected.some(
          provider => provider.configurationId === primary.configurationId,
        )) {
          selected = [primary, ...selected];
        } else if (primary) {
          selected = [
            primary,
            ...selected.filter(
              provider => provider.configurationId !== primary.configurationId,
            ),
          ];
        }
        if (settings.execution_mode === 'SINGLE_PROVIDER') {
          selected = selected.slice(0, 1);
        }

        if (selected.length) {
          gateways.set(
            role,
            createDatabaseBackedAdvisoryRuntime(selected, {
              agentRole: role,
              executionMode: settings.execution_mode,
              dailySpendLimitUsd: settings.daily_spend_limit_usd,
              sharedStates,
            }),
          );
        }
      }

      const supervisor = createAdvisorySupervisor({
        gatewayForRole: role => gateways.get(role),
        allowProviderCalls: externalAiEnabled,
      });

      return supervisor(event);
    } catch (error) {
      console.error('[ai-advisory-supervisor]', error);
      return baseline;
    }
  };
}