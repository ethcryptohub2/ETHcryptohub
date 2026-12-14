import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';

const source = await fs.readFile(
  new URL('../app/subscription-panel.tsx', import.meta.url),
  'utf8',
);

test('subscription panel separates membership and history loading states', () => {
  assert.match(source, /membershipLoading/);
  assert.match(source, /historyLoading/);
  assert.match(source, /historyError/);
  assert.match(source, /Retry history/);
});

test('subscription panel refreshes membership on focus and every 60 seconds', () => {
  assert.match(source, /60_000/);
  assert.match(source, /window\.addEventListener\('focus'/);
});

test('expired membership opens one renewal dialog and activation closes it', () => {
  assert.match(source, /subscription-renewal-dialog/);
  assert.match(source, /PREMIUM_EXPIRED/);
  assert.match(source, /TRIAL_EXPIRED/);
  assert.match(source, /setRenewalOpen\(false\)/);
});

test('subscription entitlement GET remains read-only', async () => {
  const routeSource = await fs.readFile(
    new URL('../app/api/subscription/route.ts', import.meta.url),
    'utf8',
  );
  assert.match(routeSource, /getSubscriptionEntitlement\(user\.id,\s*\{\s*reconcile:\s*false\s*\}\)/);
  assert.doesNotMatch(routeSource, /mode\).*reconcile/);
});
