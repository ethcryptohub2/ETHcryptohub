import test from 'node:test';
import assert from 'node:assert/strict';
import { isAiDispatchAllowed } from './ai/dispatch-policy.ts';

const settings = {
  emergency_stop: false,
  external_calls_enabled: true,
  daily_request_limit: 10,
  daily_token_limit: 1000,
  daily_spend_limit_usd: '1.0000',
};

const paidRequest = {
  settings,
  environmentEnabled: true,
  estimatedRequestCostUsd: 0.1,
  freeEligibilityVerified: false,
  freeUseAuthorized: false,
  paidCallsAuthorized: true,
};

test('paid dispatch requires all environment, settings and spend gates', () => {
  assert.equal(isAiDispatchAllowed(paidRequest), true);
  assert.equal(isAiDispatchAllowed({
    ...paidRequest,
    paidCallsAuthorized: false,
  }), false);
  assert.equal(isAiDispatchAllowed({
    ...paidRequest,
    environmentEnabled: false,
  }), false);
  assert.equal(isAiDispatchAllowed({
    ...paidRequest,
    settings: { ...settings, emergency_stop: true },
  }), false);
  assert.equal(isAiDispatchAllowed({
    ...paidRequest,
    settings: { ...settings, daily_spend_limit_usd: 0 },
  }), false);
  assert.equal(isAiDispatchAllowed({
    ...paidRequest,
    estimatedRequestCostUsd: 1.01,
  }), false);
});

test('zero-cost dispatch requires separately verified free eligibility', () => {
  assert.equal(isAiDispatchAllowed({
    ...paidRequest,
    estimatedRequestCostUsd: 0,
    settings: { ...settings, daily_spend_limit_usd: 0 },
    freeEligibilityVerified: true,
    freeUseAuthorized: true,
  }), true);
  assert.equal(isAiDispatchAllowed({
    ...paidRequest,
    estimatedRequestCostUsd: 0,
    settings: { ...settings, daily_spend_limit_usd: 0 },
    freeEligibilityVerified: true,
    freeUseAuthorized: false,
  }), false);
});

test('dispatch fails closed without request and token limits', () => {
  assert.equal(isAiDispatchAllowed({
    ...paidRequest,
    settings: { ...settings, daily_request_limit: 0 },
  }), false);
  assert.equal(isAiDispatchAllowed({
    ...paidRequest,
    settings: { ...settings, daily_token_limit: 0 },
  }), false);
  assert.equal(isAiDispatchAllowed({
    ...paidRequest,
    settings: null,
  }), false);
});
