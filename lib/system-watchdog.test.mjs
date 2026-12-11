import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isWatchdogRuntimeApproved,
  didWatchdogRecoverySucceed,
  WATCHDOG_INTERVAL_MS,
  WATCHDOG_STALE_SCANNER_MS,
} from './system-watchdog.ts';

test('watchdog rejects the known Production branch', () => {
  const previous = { ...process.env };
  try {
    process.env.RENDER = 'true';
    process.env.RENDER_SERVICE_ID = 'srv-dc3ute6q1p3s73cdssl0';
    process.env.RENDER_GIT_BRANCH = 'functional-staging';
    process.env.SMARTEXIT_DEPLOYMENT_ENV = 'staging';
    process.env.SMARTEXIT_STAGING_NEON_BRANCH_ID = 'br-red-block-bizcjxvp';
    process.env.SMARTEXIT_STAGING_DIAGNOSTICS_DB_IDENTITY =
      'ep-production.c-5.ap-southeast-1.aws.neon.tech/smartexit_clean_staging';
    assert.equal(isWatchdogRuntimeApproved(), false);
  } finally {
    process.env = previous;
  }
});

test('watchdog accepts only isolated Staging with exact service and database pins', () => {
  const previous = { ...process.env };
  try {
    process.env.RENDER = 'true';
    process.env.RENDER_SERVICE_ID = 'srv-dc3ute6q1p3s73cdssl0';
    process.env.RENDER_GIT_BRANCH = 'functional-staging';
    process.env.SMARTEXIT_DEPLOYMENT_ENV = 'staging';
    process.env.SMARTEXIT_STAGING_NEON_BRANCH_ID = 'br-odd-bread-bi04vdnn';
    process.env.SMARTEXIT_STAGING_DIAGNOSTICS_DB_IDENTITY =
      'ep-twilight-rain-biwkxoyf.c-5.ap-southeast-1.aws.neon.tech/smartexit_clean_staging';
    assert.equal(isWatchdogRuntimeApproved(), true);
  } finally {
    process.env = previous;
  }
});

test('watchdog uses 60-second checks and 10-minute stale threshold', () => {
  assert.equal(WATCHDOG_INTERVAL_MS, 60_000);
  assert.equal(WATCHDOG_STALE_SCANNER_MS, 600_000);
});

test('watchdog accepts recovery only when a genuinely newer successful scan exists', () => {
  assert.equal(
    didWatchdogRecoverySucceed(
      '2026-12-11T23:00:42.510Z',
      '2026-12-11T23:00:44.405Z',
    ),
    true,
  );
  assert.equal(
    didWatchdogRecoverySucceed(
      '2026-12-11T23:00:42.510Z',
      '2026-12-08T21:14:46.916Z',
    ),
    false,
  );
});
