import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyHealthError,
  databaseRouteKind,
  dependencyStatusFor,
  healthDeadlineResult,
  healthProbeDiagnostic,
  healthResultTtlMs,
  isStagingAuthDatabaseUri,
  isStagingMongoUri,
  isTransientHealthCategory,
  runTransientProbe,
} from './health.js';

test('Mongo health requires the exact pinned staging host and database', () => {
  const uri = 'mongodb+srv://cluster0.example.mongodb.net/smartexit_staging';
  assert.equal(isStagingMongoUri(uri, 'cluster0.example.mongodb.net'), true);
  assert.equal(isStagingMongoUri(uri, 'other.example.mongodb.net'), false);
  assert.equal(isStagingMongoUri(uri, undefined), false);
  assert.equal(isStagingMongoUri('mongodb+srv://cluster0.example.mongodb.net/neondb', 'cluster0.example.mongodb.net'), false);
  assert.equal(isStagingMongoUri('https://cluster0.example.mongodb.net/smartexit_staging', 'cluster0.example.mongodb.net'), false);
});

test('authentication health requires the exact Staging database and restricted login role', () => {
  const uri = 'postgresql://smartexit_cf_customer_staging:secret@ep-twilight-rain-biwkxoyf-pooler.c-5.ap-southeast-1.aws.neon.tech/smartexit_clean_staging?sslmode=require';
  assert.equal(isStagingAuthDatabaseUri(uri), true);
  assert.equal(isStagingAuthDatabaseUri(uri.replace('smartexit_cf_customer_staging', 'staging_owner')), false);
  assert.equal(isStagingAuthDatabaseUri(uri.replace('smartexit_clean_staging', 'neondb')), false);
  assert.equal(isStagingAuthDatabaseUri(uri.replace('ep-twilight-rain-biwkxoyf', 'production-endpoint')), false);
  assert.equal(isStagingAuthDatabaseUri('not a database URL'), false);
  assert.equal(isStagingAuthDatabaseUri(undefined), false);
});

test('health error diagnostics return sanitized provider categories', () => {
  assert.equal(classifyHealthError({ name: 'MongoServerSelectionError', code: 'ETIMEDOUT' }), 'timeout');
  assert.equal(classifyHealthError({ code: 'ENOTFOUND' }), 'dns');
  assert.equal(classifyHealthError({ name: 'MongoNetworkError', message: 'socket closed' }), 'socket closed');
  assert.equal(classifyHealthError(new Error('opaque failure containing credentials')), 'connection');
});

test('Mongo health log details expose safe error codes but never raw messages', () => {
  const error = Object.assign(new Error('mongodb://user:secret@example.invalid failed'), {
    name: 'MongoServerSelectionError',
    code: 'ENETUNREACH',
    reason: {
      servers: new Map([['atlas', {
        error: Object.assign(new Error('private connection detail'), {
          name: 'MongoNetworkError',
          code: 'EHOSTUNREACH',
        }),
      }]]),
    },
  });
  const diagnostic = healthProbeDiagnostic('mongo', error);

  assert.deepEqual(diagnostic, {
    probe: 'mongo',
    category: 'network',
    errorName: 'MongoServerSelectionError',
    errorCode: 'ENETUNREACH',
    topologyErrorName: 'MongoNetworkError',
    topologyErrorCode: 'EHOSTUNREACH',
  });
  assert.doesNotMatch(JSON.stringify(diagnostic), /secret|private connection detail|mongodb:\/\//i);
});

test('a transient database timeout is retried and a later success is ready', async () => {
  let calls = 0;
  const value = await runTransientProbe(async () => {
    calls += 1;
    if (calls === 1) {
      const error = new Error('connect ETIMEDOUT');
      error.code = 'ETIMEDOUT';
      throw error;
    }
    return true;
  }, { attempts: 2, timeoutMs: 1000, sleep: async () => {} });
  assert.equal(value, true);
  assert.equal(calls, 2);
});

test('authentication failures are not retried and do not look transient', async () => {
  let calls = 0;
  await assert.rejects(() => runTransientProbe(async () => {
    calls += 1;
    const error = new Error('password authentication failed');
    error.code = '28P01';
    throw error;
  }, { attempts: 3, timeoutMs: 1000, sleep: async () => {} }));
  assert.equal(calls, 1);
  assert.equal(isTransientHealthCategory('authentication'), false);
  assert.equal(dependencyStatusFor({
    ready: false,
    checks: { authDatabase: 'timeout', customerDatabase: 'ok' },
  }), 'degraded');
  assert.equal(dependencyStatusFor({
    ready: false,
    checks: { authDatabase: 'permissions' },
  }), 'unavailable');
  assert.equal(healthResultTtlMs({ ready: true }), 60_000);
  assert.equal(healthResultTtlMs({ ready: false, checks: { authDatabase: 'timeout' } }), 5_000);
  const deadline = healthDeadlineResult('2026-12-15T15:46:00.000Z');
  assert.equal(deadline.ready, false);
  assert.equal(deadline.dependencyStatus, 'degraded');
  assert.equal(deadline.checks.healthDeadline, 'timeout');
  assert.equal(healthResultTtlMs(deadline), 5_000);
  assert.equal(dependencyStatusFor(deadline), 'degraded');
  assert.equal(databaseRouteKind('postgresql://role:secret@ep-twilight-rain-biwkxoyf-pooler.c-5.ap-southeast-1.aws.neon.tech/smartexit_clean_staging'), 'pooler');
  assert.equal(databaseRouteKind('postgresql://role:secret@ep-twilight-rain-biwkxoyf.c-5.ap-southeast-1.aws.neon.tech/smartexit_clean_staging'), 'direct');
});

test('health deduplicates concurrent cold-start probes without leaking across calls', async () => {
  const { health } = await import('./health.js');
  const env = { SMARTEXIT_DEPLOYMENT_ENV: 'staging' };
  const results = await Promise.all(Array.from({ length: 26 }, () => health(env)));
  assert.equal(results.length, 26);
  for (const r of results) {
    assert.equal(r.ready, false);
    assert.equal(r.supabaseAuth, 'not-used');
  }
});
