import { z } from 'zod';
import type { Provider } from './gateway';

export const advisoryAssessmentSchema = z.object({
  marketDirection: z.enum(['BULLISH', 'BEARISH', 'NEUTRAL', 'UNCERTAIN']),
  riskAssessment: z.enum(['LOW', 'MEDIUM', 'HIGH', 'UNCERTAIN']),
  confidence: z.number().min(0).max(1),
  summary: z.string().trim().min(1).max(500),
  uncertainty: z.array(z.string().trim().min(1).max(160)).max(5),
}).strict();

export type AdvisoryAssessment = z.infer<typeof advisoryAssessmentSchema>;

export type ConsensusAttempt = {
  providerId: Provider['id'];
  model: string;
  status: 'SUCCESS' | 'FAILURE' | 'RATE_LIMITED' | 'INVALID_RESPONSE';
  responseMs: number | null;
  value?: AdvisoryAssessment;
};

function agreement(values: string[]): 'NO_RESPONSE' | 'SINGLE_RESPONSE' | 'UNANIMOUS' | 'MIXED' {
  if (!values.length) return 'NO_RESPONSE';
  if (values.length === 1) return 'SINGLE_RESPONSE';
  return new Set(values).size === 1 ? 'UNANIMOUS' : 'MIXED';
}

export async function runMultiAiConsensus(
  providers: readonly Provider[],
  run: (provider: Provider) => Promise<ConsensusAttempt>,
) {
  const attempts: ConsensusAttempt[] = [];
  for (const provider of providers) {
    attempts.push(await run(provider));
  }

  const successful = attempts.filter(
    attempt => attempt.status === 'SUCCESS' && attempt.value,
  );
  const directions = successful.map(attempt => attempt.value!.marketDirection);
  const risks = successful.map(attempt => attempt.value!.riskAssessment);
  const missingResponses = attempts
    .filter(attempt => attempt.status !== 'SUCCESS')
    .map(attempt => attempt.providerId);
  const disagreement = {
    marketDirection: [...new Set(directions)],
    riskAssessment: [...new Set(risks)],
  };
  const providerReports = attempts.map(attempt => {
    const latency = attempt.responseMs === null
      ? 'latency unavailable'
      : `${attempt.responseMs}ms`;
    return attempt.value
      ? `${attempt.providerId}/${attempt.model} ${attempt.status} (${latency}): ` +
          `${attempt.value.marketDirection} direction, ${attempt.value.riskAssessment} risk. ` +
          attempt.value.summary
      : `${attempt.providerId}/${attempt.model} ${attempt.status} (${latency}).`;
  });
  const summary = successful.length
    ? providerReports.join(' ')
    : 'No provider returned a valid advisory response. ' + providerReports.join(' ');

  return {
    analyzedAt: new Date().toISOString(),
    status: successful.length === attempts.length
      ? 'COMPLETE'
      : successful.length
        ? 'PARTIAL'
        : 'UNAVAILABLE',
    agreement: {
      marketDirection: agreement(directions),
      riskAssessment: agreement(risks),
    },
    disagreement,
    missingResponses,
    attempts,
    summary: `${summary} Direction/risk agreement: ` +
      `${agreement(directions)}/${agreement(risks)}. Missing responses: ` +
      `${missingResponses.join(', ') || 'none'}. Token usage unavailable. ` +
      'Provider agreement is not a guarantee of signal accuracy.',
    accuracyGuaranteed: false as const,
  };
}
