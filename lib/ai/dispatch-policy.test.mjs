import test from 'node:test';
import assert from 'node:assert/strict';
import { isAiDispatchAllowed } from './dispatch-policy.ts';

const settings = {
  emergency_stop: false,
  external_calls_enabled: true,
  daily_request_limit: 10,
  daily_token_limit: 1000,
  daily_spend_limit_usd: 0.02,
};

const paidRequest = {
  settings,
  environmentEnabled: true,
  estimatedRequestCostUsd: 0.01,
  freeEligibilityVerified: false,
  freeUseAuthorized: false,
};

test('paid dispatch requires explicit authorization and stays within the daily cap', () => {
  assert.equal(isAiDispatchAllowed({ ...paidRequest }), false);
  assert.equal(isAiDispatchAllowed({
    ...paidRequest,
    paidCallsAuthorized: false,
  }), false);
  assert.equal(isAiDispatchAllowed({
    ...paidRequest,
    paidCallsAuthorized: true,
  }), true);
  assert.equal(isAiDispatchAllowed({
    ...paidRequest,
    paidCallsAuthorized: true,
    estimatedRequestCostUsd: 0.03,
  }), false);
  assert.equal(isAiDispatchAllowed({
    ...paidRequest,
    paidCallsAuthorized: true,
    settings: { ...settings, daily_spend_limit_usd: 0 },
  }), false);
});

test('zero-cost dispatch still requires verified free eligibility and authorization', () => {
  assert.equal(isAiDispatchAllowed({
    ...paidRequest,
    estimatedRequestCostUsd: 0,
    freeEligibilityVerified: true,
    freeUseAuthorized: true,
  }), true);
  assert.equal(isAiDispatchAllowed({
    ...paidRequest,
    estimatedRequestCostUsd: 0,
    freeEligibilityVerified: false,
    freeUseAuthorized: true,
  }), false);
});
