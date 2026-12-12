import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';

test('dashboard does not claim active scanner capacity or live signals without runtime evidence', async () => {
  const source = await fs.readFile(
    new URL('../app/dashboard/page.tsx', import.meta.url),
    'utf8',
  );
  assert.doesNotMatch(source, /500\+\s+Contracts Active/);
  assert.doesNotMatch(source, /522 active Binance/);
  assert.doesNotMatch(source, /LIVE SIGNALS DETECTED/);
  assert.doesNotMatch(source, /High-Conviction Technical Setups Ready/);
  assert.match(source, /Verification Required/);
  assert.match(source, /No Live Signal Availability Claimed/);
});
