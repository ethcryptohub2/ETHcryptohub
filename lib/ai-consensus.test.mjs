import test from 'node:test';
import assert from 'node:assert/strict';
import {
  advisoryAssessmentSchema,
  runMultiAiConsensus,
} from './ai/consensus.ts';

const assessment = {
  marketDirection: 'BULLISH',
  riskAssessment: 'MEDIUM',
  confidence: 0.62,
  summary: 'Fixture review only.',
  uncertainty: ['Synthetic fixture input.'],
};

test('structured advisory response rejects malformed fields and extra data', () => {
  assert.equal(advisoryAssessmentSchema.safeParse(assessment).success, true);
  assert.equal(advisoryAssessmentSchema.safeParse({
    ...assessment,
    confidence: 1.1,
  }).success, false);
  assert.equal(advisoryAssessmentSchema.safeParse({
    ...assessment,
    canTrade: true,
  }).success, false);
});

test('consensus reports disagreement, missing providers, and no accuracy guarantee', async () => {
  const providers = [
    { id: 'OPENAI', model: 'model-a' },
    { id: 'XAI', model: 'model-b' },
    { id: 'GEMINI', model: 'model-c' },
  ];
  let index = 0;
  const result = await runMultiAiConsensus(providers, async provider => {
    index += 1;
    if (provider.id === 'GEMINI') {
      return {
        providerId: provider.id,
        model: provider.model,
        status: 'RATE_LIMITED',
        responseMs: 120,
      };
    }
    return {
      providerId: provider.id,
      model: provider.model,
      status: 'SUCCESS',
      responseMs: 30,
      value: {
        ...assessment,
        marketDirection: provider.id === 'OPENAI' ? 'BULLISH' : 'BEARISH',
      },
    };
  });

  assert.equal(index, 3);
  assert.equal(result.status, 'PARTIAL');
  assert.equal(result.agreement.marketDirection, 'MIXED');
  assert.deepEqual(result.disagreement.marketDirection, ['BULLISH', 'BEARISH']);
  assert.deepEqual(result.missingResponses, ['GEMINI']);
  assert.equal(result.accuracyGuaranteed, false);
  assert.match(result.summary, /not a guarantee/);
});

test('consensus distinguishes unavailable responses', async () => {
  const result = await runMultiAiConsensus(
    [{ id: 'OPENAI', model: 'fixture' }],
    async provider => ({
      providerId: provider.id,
      model: provider.model,
      status: 'INVALID_RESPONSE',
      responseMs: 5,
    }),
  );
  assert.equal(result.status, 'UNAVAILABLE');
  assert.equal(result.agreement.marketDirection, 'NO_RESPONSE');
});
