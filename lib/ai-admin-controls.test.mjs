import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const supervisorRoute = fs.readFileSync(
  'app/api/admin/ai-supervisor/route.ts',
  'utf8',
);
const usageRoute = fs.readFileSync(
  'app/api/admin/ai-usage/route.ts',
  'utf8',
);
const providerRoute = fs.readFileSync(
  'app/api/admin/ai-providers/route.ts',
  'utf8',
);
const providerRuntime = fs.readFileSync(
  'lib/ai/database-runtime.ts',
  'utf8',
);

test('AI supervisor settings require Admin and CSRF before mutation', () => {
  const patch = supervisorRoute.slice(
    supervisorRoute.indexOf('export async function PATCH('),
  );
  assert.ok(patch.indexOf('await requireAdmin()') >= 0);
  assert.ok(patch.indexOf('await validCsrf(request)') >
    patch.indexOf('await requireAdmin()'));
  assert.match(patch, /settingsSchema\.safeParse/);
  assert.match(patch, /dailySpendLimitUsd > 0/);
  assert.match(patch, /emergency_stop/);
});

test('AI usage endpoint is Admin-only and exports no credential fields', () => {
  assert.match(usageRoute, /await requireAdmin\(\)/);
  assert.match(usageRoute, /format === 'csv'/);
  assert.match(usageRoute, /input_tokens/);
  assert.match(usageRoute, /reported_cost_usd/);
  assert.match(usageRoute, /billingVerified: false/);
  assert.match(usageRoute, /NO_INDEPENDENT_PROVIDER_BILLING_EVIDENCE/);
  assert.match(usageRoute, /recordedUsage/);
  assert.match(usageRoute, /nextQuotaResetAt/);
  assert.doesNotMatch(usageRoute, /api_key_encrypted|apiKey/);
});

test('provider API returns masked credentials and gates external key use', () => {
  assert.match(providerRoute, /apiKeyMasked/);
  assert.match(providerRoute, /api_key_last4/);
  assert.match(providerRoute, /encryptApiKey/);
  assert.match(providerRoute, /externalAiEnabled/);
  assert.match(providerRuntime, /SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED/);
  assert.match(providerRoute, /SMARTEXIT_AI_FREE_USE_AUTHORIZED/);
});
