import type { createAiGateway } from './gateway';

type Role = 'TRADE_GUARDIAN' | 'FINANCIAL_AUDITOR' | 'STRATEGY_ANALYST' | 'SYSTEM_MONITOR';
type Code = 'STOP_UNVERIFIED' | 'TRAILING_WITHOUT_TP1' | 'FILL_UNVERIFIED' | 'FINANCIALS_UNVERIFIED' |
  'STRATEGY_SAMPLE_INSUFFICIENT' | 'WORKER_HEARTBEAT_STALE';
export type Finding = { role: Role; code: Code };

export type SupervisorEvent =
  | { kind: 'TRADE'; environment: 'DEMO' | 'LIVE'; position: 'OPEN' | 'CLOSED' | 'UNKNOWN';
      verifiedStop: boolean; trailingExit: boolean; recordedTp1: boolean; verifiedFill: boolean; verifiedFinancials: boolean }
  | { kind: 'STRATEGY_REVIEW'; environment: 'DEMO' | 'LIVE'; verifiedTrades: number; minimumSample: number }
  | { kind: 'WORKER_HEALTH'; environment: 'DEMO' | 'LIVE'; heartbeatMs: number | null; nowMs: number; maxAgeMs: number };

function determineFindings(event: SupervisorEvent): Finding[] {
  const findings: Finding[] = [];
  if (event.kind === 'TRADE') {
    if (event.position === 'OPEN' && !event.verifiedStop) findings.push({ role: 'TRADE_GUARDIAN', code: 'STOP_UNVERIFIED' });
    if (event.trailingExit && !event.recordedTp1) findings.push({ role: 'TRADE_GUARDIAN', code: 'TRAILING_WITHOUT_TP1' });
    if (event.position === 'CLOSED' && !event.verifiedFill) findings.push({ role: 'FINANCIAL_AUDITOR', code: 'FILL_UNVERIFIED' });
    if (event.position === 'CLOSED' && !event.verifiedFinancials) findings.push({ role: 'FINANCIAL_AUDITOR', code: 'FINANCIALS_UNVERIFIED' });
  } else if (event.kind === 'STRATEGY_REVIEW') {
    if (!Number.isSafeInteger(event.verifiedTrades) || !Number.isSafeInteger(event.minimumSample) ||
        event.minimumSample < 1 || event.verifiedTrades < event.minimumSample) {
      findings.push({ role: 'STRATEGY_ANALYST', code: 'STRATEGY_SAMPLE_INSUFFICIENT' });
    }
  } else {
    const heartbeat = event.heartbeatMs;
    if (heartbeat === null || ![heartbeat, event.nowMs, event.maxAgeMs].every(Number.isFinite) ||
        event.maxAgeMs <= 0 || heartbeat < 0 || heartbeat > event.nowMs || event.nowMs - heartbeat > event.maxAgeMs) {
      findings.push({ role: 'SYSTEM_MONITOR', code: 'WORKER_HEARTBEAT_STALE' });
    }
  }
  return findings;
}

function validateExplanation(raw: unknown) {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 500) throw new Error('Invalid advisory explanation');
  return raw.trim();
}

/** No transport is wired by default. Model output is display-only and cannot alter findings. */
export function createAdvisorySupervisor(options: {
  gateway?: Pick<ReturnType<typeof createAiGateway>, 'analyze'>;
  allowProviderCalls?: () => boolean;
  gatewayForRole?: (
    role: Finding['role'],
  ) => Pick<ReturnType<typeof createAiGateway>, 'analyze'> | undefined;
} = {}) {
  return async function inspect(event: SupervisorEvent) {
    const findings = determineFindings(event);
    if (!findings.length || event.environment !== 'DEMO' || (!options.gateway && !options.gatewayForRole) || !options.allowProviderCalls?.()) {
      return { findings, explanation: null };
    }
    if (options.gatewayForRole) {
      const explanations: string[] = [];
      const roles = [...new Set(findings.map(finding => finding.role))];

      for (const role of roles) {
        if (!options.allowProviderCalls?.()) {
          return { findings, explanation: null };
        }

        try {
          const gateway = options.gatewayForRole(role);
          if (!gateway) continue;

          const scoped = findings.filter(finding => finding.role === role);

          const result = await gateway.analyze(
            JSON.stringify({ kind: event.kind, findings: scoped }),
            validateExplanation,
          );

          if (result.status === 'OK' && options.allowProviderCalls?.()) {
            explanations.push(`${role}: ${result.value}`);
          }
        } catch {
          // Rule-based findings remain available.
        }
      }

      return {
        findings,
        explanation: options.allowProviderCalls?.()
          ? explanations.join('\n').slice(0, 1200) || null
          : null,
      };
    }

    // Construct a fresh allow-listed payload. Never send event objects, credentials, or order IDs.
    if (!options.gateway) return { findings, explanation: null };
    try {
      const result = await options.gateway.analyze(JSON.stringify({ kind: event.kind, findings }), validateExplanation);
      return {
        findings,
        explanation: result.status === 'OK' &&
          options.allowProviderCalls?.()
          ? result.value : null,
      };
    } catch {
      return { findings, explanation: null };
    }
  };
}
