import test from 'node:test';
import assert from 'node:assert/strict';
import {
  agentSchema,
  agentUpdateSchema,
  agentRoles,
} from './ai/agent-config.ts';
import {
  isAllowedProviderEndpoint,
  requiresNewProviderKey,
} from './ai/provider-security.ts';

const valid = {
  agentName: 'Offline Guardian',
  agentRole: 'TRADE_GUARDIAN',
  providerId: null,
  priority: 10,
  enabled: false,
};

test('all four advisory roles register', () => {
  for (const agentRole of agentRoles) {
    assert.equal(agentSchema.safeParse({
      ...valid, agentRole,
    }).success, true);
  }
});

test('agent rejects execution permission injection', () => {
  assert.equal(agentSchema.safeParse({
    ...valid, canTrade: true,
  }).success, false);
});

test('agent rejects invalid roles and limits', () => {
  for (const patch of [
    { agentRole: 'TRADER' },
    { agentName: ' ' },
    { priority: 0 },
    { priority: 101 },
    { providerId: -1 },
    { enabled: 'true' },
  ]) {
    assert.equal(agentSchema.safeParse({
      ...valid, ...patch,
    }).success, false);
  }
});

test('agent updates require a valid id', () => {
  assert.equal(agentUpdateSchema.safeParse({
    ...valid, id: 1,
  }).success, true);

  assert.equal(agentUpdateSchema.safeParse({
    ...valid, id: 0,
  }).success, false);
});

test('known providers accept only their approved origins', () => {
  assert.equal(isAllowedProviderEndpoint(
    'OPENAI', 'https://api.openai.com/v1',
  ), true);

  for (const url of [
    'https://evil.example/v1',
    'https://api.openai.com.evil.example/v1',
    'http://api.openai.com/v1',
    'https://user:pass@api.openai.com/v1',
    'https://api.openai.com/v1?token=x',
    'https://api.openai.com/v1#secret',
    'https://127.0.0.1',
  ]) {
    assert.equal(isAllowedProviderEndpoint(
      'OPENAI', url,
    ), false);
  }
});

test('custom endpoints require explicit origin allowlisting', () => {
  assert.equal(isAllowedProviderEndpoint(
    'CUSTOM', 'https://example.com/v1',
  ), false);

  assert.equal(isAllowedProviderEndpoint(
    'CUSTOM', 'https://example.com/v1',
    'https://example.com',
  ), true);
});

test('changing provider origin or type requires a new key', () => {
  assert.equal(requiresNewProviderKey(
    'OPENAI', 'https://api.openai.com/v1',
    'GROQ', 'https://api.groq.com/v1',
  ), true);

  assert.equal(requiresNewProviderKey(
    'CUSTOM', 'https://a.example/v1',
    'CUSTOM', 'https://b.example/v1',
  ), true);

  assert.equal(requiresNewProviderKey(
    'OPENAI', 'https://api.openai.com/v1',
    'OPENAI', 'https://api.openai.com/v2',
  ), false);
});