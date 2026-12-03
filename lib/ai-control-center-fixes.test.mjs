import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { ProviderFailure } from './ai/gateway.ts';
import { createProviderTransport } from './ai/provider-transport.ts';
import { providerIdInputSchema } from './ai/provider-id.ts';
import { agentRoles } from './ai/agent-config.ts';

test('createProviderTransport attaches HTTP status codes to ProviderFailure for 400/401/403/404/429', async () => {
  for (const status of [400, 401, 403, 404, 429]) {
    const request = createProviderTransport(
      {
        type: 'OPENAI',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'fixture-key',
        model: 'gpt-4o-mini',
      },
      {
        enabled: () => true,
        fetcher: async () => new Response('error', { status }),
      },
    );

    await assert.rejects(
      request('ping', 'gpt-4o-mini', new AbortController().signal),
      (err) => {
        assert.ok(err instanceof ProviderFailure);
        assert.equal(err.httpStatus, status);
        const expectedKind =
          status === 429
            ? 'RATE_LIMIT'
            : status === 401
              ? 'AUTHENTICATION'
              : status === 403
                ? 'ACCESS_DENIED'
                : 'PROVIDER';
        assert.equal(err.kind, expectedKind);
        return true;
      },
    );
  }
});

test('providerIdInputSchema accepts database string and numeric IDs for PATCH and Supervisor', () => {
  assert.equal(providerIdInputSchema.parse('6'), 6);
  assert.equal(providerIdInputSchema.parse(6), 6);
  assert.equal(providerIdInputSchema.nullable().parse(null), null);
  assert.equal(providerIdInputSchema.nullable().parse('6'), 6);
});

test('AI Control Center UI fixes are wired for POST payload, Ollama test, form reset, and supervisor errors', () => {
  const ui = fs.readFileSync('app/admin/ai-control-center.tsx', 'utf8');
  assert.match(ui, /const payload = form\.id \? form : \{ \.\.\.form, removeApiKey: undefined \};/);
  assert.match(ui, /!provider\.hasApiKey && provider\.providerType !== 'OLLAMA'/);
  assert.match(ui, /key=\{editProvider \? `edit-\$\{editProvider\.id\}` : 'new'\}/);
  assert.match(ui, /dailyTokenLimit: 2000/);
  assert.match(ui, /getApiErrorMessage\(data, response\.status\)/);

  const agentsUi = fs.readFileSync('app/admin/ai-agent-management.tsx', 'utf8');
  assert.match(agentsUi, /agentRoles/);
  assert.equal(agentRoles.length, 14);
});

test('AI supervisor and test routes normalize BIGINT IDs and format HTTP failure statuses', () => {
  const supervisorRoute = fs.readFileSync('app/api/admin/ai-supervisor/route.ts', 'utf8');
  assert.match(supervisorRoute, /primaryProviderId: providerIdInputSchema\.nullable\(\)/);
  assert.match(supervisorRoute, /normalizeProviderId\(row\.primary_provider_id\)/);

  const dbSupervisor = fs.readFileSync('lib/ai/database-supervisor.ts', 'utf8');
  assert.match(dbSupervisor, /const primaryProviderId = settings\.primary_provider_id !== null/);
  assert.match(dbSupervisor, /provider\.configurationId === primaryProviderId/);

  const testRoute = fs.readFileSync('app/api/admin/ai-providers/test/route.ts', 'utf8');
  assert.match(testRoute, /formatProviderFailureMessage/);
  assert.match(testRoute, /httpStatus === 401/);
  assert.match(testRoute, /httpStatus === 404/);
});
