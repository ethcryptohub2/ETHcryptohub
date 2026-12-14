import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import vm from 'node:vm';

const source = await fs.readFile(new URL('./worker.js', import.meta.url), 'utf8');
const runtimeCapability = 'neon-auth-privileges-verified-v1';
const dataCapability = 'neon-customer-data-verified-v1';
const ready = { database: true, mongo: true, supabaseAuth: true, aiHub: true };
const authReady = { database: false, authDatabase: true, mongo: false, supabaseAuth: false, aiHub: false };
const dashboardReady = {
  database: false,
  authDatabase: true,
  customerDatabase: true,
  mongo: false,
  supabaseAuth: false,
  aiHub: false,
};

function createWorker(runtime = ready) {
  const calls = { health: 0, forwarded: [] };
  const context = {
    URL,
    Request,
    Response,
    Headers,
    WorkerEntrypoint: class {},
    commit: 'test-commit',
    coverageSlice: async () => [],
    health: async () => {
      calls.health++;
      return runtime;
    },
    next: {
      fetch: async (request, env, ctx) => {
        calls.forwarded.push({ request, env, ctx });
        return new Response('forwarded', { status: 200 });
      },
    },
  };
  const executable = source
    .replace(/^import .* from .*;\r?\n/gm, '')
    .replace('export default worker;', 'globalThis.worker = worker;')
    .replace('export class ShadowScanner', 'class ShadowScanner');
  vm.runInNewContext(`${executable}\nglobalThis.shadowScanner = ShadowScanner;`, context);
  return { worker: context.worker, calls };
}

function request(path, method = 'GET', headers = {}, body) {
  return new Request(`https://staging.example${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body }),
  });
}

test('customer routes stay closed by default and until every runtime check passes', async () => {
  const closed = createWorker();
  const defaultResponse = await closed.worker.fetch(request('/api/news'), {}, {});
  assert.equal(defaultResponse.status, 503);
  assert.equal(closed.calls.health, 0);
  assert.equal(closed.calls.forwarded.length, 0);

  const authWithoutCapability = createWorker(authReady);
  const loginResponse = await authWithoutCapability.worker.fetch(
    request('/api/auth/login', 'POST'),
    {},
    {},
  );
  assert.equal(loginResponse.status, 503);
  assert.equal(authWithoutCapability.calls.health, 0);

  const unhealthy = createWorker({ ...ready, database: false });
  const blockedResponse = await unhealthy.worker.fetch(
    request('/api/news'),
    { SMARTEXIT_CF_CUSTOMER_RUNTIME_CAPABILITY: runtimeCapability },
    {},
  );
  assert.equal(blockedResponse.status, 503);
  assert.equal(unhealthy.calls.health, 1);
  assert.equal(unhealthy.calls.forwarded.length, 0);

  const dataOnly = createWorker(ready);
  const dataOnlyResponse = await dataOnly.worker.fetch(
    request('/api/news'),
    { SMARTEXIT_CF_CUSTOMER_DATA_CAPABILITY: dataCapability },
    {},
  );
  assert.equal(dataOnlyResponse.status, 503);
  assert.equal(dataOnly.calls.forwarded.length, 0);
});

test('an explicitly verified runtime opens only the exact customer route and method pairs', async () => {
  const { worker, calls } = createWorker();
  const env = { SMARTEXIT_CF_CUSTOMER_RUNTIME_CAPABILITY: runtimeCapability };
  const ctx = {};
  const response = await worker.fetch(request('/api/news?page=2'), env, ctx);

  assert.equal(response.status, 200);
  assert.equal(calls.forwarded.length, 1);
  assert.equal(calls.forwarded[0].request.url, 'https://staging.example/api/news?page=2');
  assert.equal(calls.forwarded[0].request.method, 'GET');
  assert.equal(calls.forwarded[0].ctx, ctx);
});

test('Supabase Auth 402 no longer blocks Neon-backed customer runtime gating', async () => {
  const runtime = {
    database: true,
    mongo: true,
    supabaseAuth: 402,
    aiHub: true,
  };
  const { worker, calls } = createWorker(runtime);
  const env = { SMARTEXIT_CF_CUSTOMER_RUNTIME_CAPABILITY: runtimeCapability };
  const response = await worker.fetch(request('/api/news'), env, {});

  assert.equal(response.status, 200);
  assert.equal(calls.forwarded.length, 1);
});

test('customer forwarding strips method-override and server-action headers while retaining auth context', async () => {
  const { worker, calls } = createWorker();
  const env = { SMARTEXIT_CF_CUSTOMER_RUNTIME_CAPABILITY: runtimeCapability };
  const response = await worker.fetch(request('/api/news', 'GET', {
    cookie: 'session=fixture',
    authorization: 'Bearer fixture',
    origin: 'https://staging.example',
    'x-http-method-override': 'DELETE',
    'x-forwarded-host': 'attacker.example',
    'next-action': 'fixture-action',
  }), env, {});

  assert.equal(response.status, 200);
  const headers = calls.forwarded[0].request.headers;
  assert.equal(headers.get('cookie'), 'session=fixture');
  assert.equal(headers.get('authorization'), 'Bearer fixture');
  assert.equal(headers.get('origin'), 'https://staging.example');
  assert.equal(headers.has('x-http-method-override'), false);
  assert.equal(headers.has('x-forwarded-host'), false);
  assert.equal(headers.has('next-action'), false);
});

test('login page, CSRF, login, me and logout need only auth-database readiness', async () => {
  const env = { SMARTEXIT_CF_CUSTOMER_DATA_CAPABILITY: dataCapability };
  const { worker, calls } = createWorker(authReady);
  const loginPage = await worker.fetch(request('/login'), env, {});
  const csrf = await worker.fetch(request('/api/csrf'), env, {});
  const login = await worker.fetch(request('/api/auth/login', 'POST', {
    'content-type': 'application/json',
    origin: 'https://staging.example',
  }, '{"email":"customer@example.test","password":"fixture"}'), env, {});
  const me = await worker.fetch(request('/api/auth/me'), env, {});
  const logout = await worker.fetch(request('/api/auth/logout', 'POST'), env, {});

  assert.equal(loginPage.status, 200);
  assert.equal(csrf.status, 200);
  assert.equal(login.status, 200);
  assert.equal(await calls.forwarded[2].request.text(), '{"email":"customer@example.test","password":"fixture"}');
  assert.equal(me.status, 200);
  assert.equal(logout.status, 200);
  assert.equal(calls.forwarded.length, 5);
});

test('login page and auth routes fail closed when auth-database readiness is missing', async () => {
  const excluded = [
    ['/login', 'GET'],
    ['/api/csrf', 'GET'],
    ['/api/auth/login', 'POST'],
    ['/api/auth/me', 'GET'],
    ['/api/auth/logout', 'POST'],
  ];
  for (const missing of ['authDatabase']) {
    const runtime = { ...authReady, [missing]: false };
    const { worker } = createWorker(runtime);
    const env = { SMARTEXIT_CF_CUSTOMER_DATA_CAPABILITY: dataCapability };
    for (const [path, method] of excluded) {
      assert.equal((await worker.fetch(request(path, method), env, {})).status, 503, `${missing}: ${method} ${path}`);
    }
  }
});

test('dashboard needs auth-database and customer-database readiness only', async () => {
  const env = { SMARTEXIT_CF_CUSTOMER_DATA_CAPABILITY: dataCapability };
  const available = createWorker(dashboardReady);
  assert.equal((await available.worker.fetch(request('/dashboard'), env, {})).status, 200);
  assert.equal((await available.worker.fetch(request('/api/signals/dashboard'), env, {})).status, 200);
  assert.equal((await available.worker.fetch(request('/api/scanner'), env, {})).status, 200);

  for (const missing of ['authDatabase', 'customerDatabase']) {
    const runtime = { ...dashboardReady, [missing]: false };
    const { worker } = createWorker(runtime);
    assert.equal(
      (await worker.fetch(request('/dashboard'), env, {})).status,
      503,
      `missing ${missing}`,
    );
    assert.equal(
      (await worker.fetch(request('/api/signals/dashboard'), env, {})).status,
      503,
      `missing ${missing}`,
    );
    assert.equal(
      (await worker.fetch(request('/api/scanner'), env, {})).status,
      503,
      `missing ${missing}`,
    );
  }

  for (const blockedEnv of [
    {},
    { SMARTEXIT_CF_CUSTOMER_RUNTIME_CAPABILITY: runtimeCapability },
  ]) {
    const noCapability = createWorker(dashboardReady);
    assert.equal((await noCapability.worker.fetch(request('/api/signals/dashboard'), blockedEnv, {})).status, 503);
    assert.equal((await noCapability.worker.fetch(request('/login'), blockedEnv, {})).status, 503);
    assert.equal(noCapability.calls.health, 0);
  }
});

test('signup, verification, privileged routes and unsafe customer methods remain closed', async () => {
  const { worker, calls } = createWorker(authReady);
  const env = {
    SMARTEXIT_CF_CUSTOMER_DATA_CAPABILITY: dataCapability,
    SMARTEXIT_CF_CUSTOMER_RUNTIME_CAPABILITY: runtimeCapability,
  };
  const excluded = [
    ['/login', 'POST'],
    ['/api/csrf', 'POST'],
    ['/api/auth/signup', 'POST'],
    ['/api/auth/verify', 'POST'],
    ['/api/cron/signal-scan', 'GET'],
    ['/api/trading/execute', 'POST'],
    ['/api/binance/futures/balance', 'GET'],
    ['/api/internal/email-relay', 'POST'],
    ['/api/square/publish', 'POST'],
    ['/api/auth/login', 'GET'],
    ['/api/news', 'PATCH'],
  ];
  for (const [path, method] of excluded) {
    assert.equal((await worker.fetch(request(path, method), env, {})).status, 503, `${method} ${path}`);
  }
  assert.equal(calls.forwarded.length, 0);
});

test('health derives readiness from Neon core checks and keeps automation disabled', async () => {
  const { worker } = createWorker({
    ...ready,
    database: true,
    authDatabase: true,
    customerDatabase: true,
    mongo: false,
    supabaseAuth: 'not-used',
    aiHub: false,
  });
  const version = await worker.fetch(request('/_version'), {}, {});
  assert.deepEqual(await version.json(), { commit: 'test-commit', ready: false, automation: false });

  const healthResponse = await worker.fetch(request('/api/health'), {}, {});
  assert.equal(healthResponse.status, 200);
  const health = await healthResponse.json();
  assert.equal(health.ready, true);
  assert.equal(health.automation, false);
  assert.equal(health.database, true);
  assert.equal(health.mongo, false);
  assert.equal(health.supabaseAuth, 'not-used');
  assert.equal(healthResponse.headers.get('cache-control'), 'no-store');
  assert.equal(healthResponse.headers.get('x-robots-tag'), 'noindex');
});

test('selected panel routes require verified customer readiness and reject writes', async () => {
  const env = {
    SMARTEXIT_CF_CUSTOMER_DATA_CAPABILITY: dataCapability
  };
  const available = createWorker(dashboardReady);
  const unavailable = createWorker(authReady);

  const paths = [
    '/admin',
    '/admin/support',
    '/admin/social-automation',
    '/admin/trade-performance',
    '/api/admin/users',
    '/api/admin/subscriptions',
    '/scanner',
    '/positions',
    '/trades',
    '/profile',
    '/settings',
    '/notifications',
    '/api/settings'
  ];

  for (const path of paths) {
    assert.equal(
      (await available.worker.fetch(request(path), env, {})).status,
      200
    );
    assert.equal(
      (await unavailable.worker.fetch(request(path), env, {})).status,
      503
    );
    assert.equal(
      (await available.worker.fetch(request(path, 'POST'), env, {})).status,
      503
    );
  }

  for (const path of [
    '/admin/setup',
    '/api/admin/setup',
    '/api/cron/signal-scan',
    '/api/trading/execute'
  ]) {
    assert.equal(
      (await available.worker.fetch(request(path), env, {})).status,
      503
    );
  }
});

test('notification routes require customer readiness and preserve authenticated mutation bodies', async () => {
  const env = { SMARTEXIT_CF_CUSTOMER_DATA_CAPABILITY: dataCapability };
  const requests = [
    ['/api/notifications', 'GET'],
    ['/api/notifications/preferences', 'GET'],
    ['/api/notifications/seen', 'GET'],
    ['/api/notifications/stream', 'GET'],
    ['/api/notifications/push', 'GET'],
    ['/api/notifications', 'PATCH', '{"action":"mark_all_read"}'],
    ['/api/notifications/preferences', 'PUT', '{"master_enabled":true}'],
    ['/api/notifications/seen', 'POST', '{"signalId":42}'],
    ['/api/notifications/push', 'DELETE', '{"disableAll":true}'],
  ];
  const { worker, calls } = createWorker(dashboardReady);

  for (const [path, method, body] of requests) {
    const response = await worker.fetch(request(path, method, {
      cookie: 'session=fixture',
      'x-csrf-token': 'csrf-fixture',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    }, body), env, {});
    assert.equal(response.status, 200, `${method} ${path}`);
  }

  assert.equal(calls.forwarded.length, requests.length);
  for (const index of [5, 6, 7, 8]) {
    assert.equal(await calls.forwarded[index].request.text(), requests[index][2]);
    assert.equal(calls.forwarded[index].request.headers.get('x-csrf-token'), 'csrf-fixture');
  }

  for (const runtime of [
    { ...dashboardReady, authDatabase: false },
    { ...dashboardReady, customerDatabase: false },
  ]) {
    const blocked = createWorker(runtime);
    assert.equal(
      (await blocked.worker.fetch(request('/api/notifications'), env, {})).status,
      503,
    );
    assert.equal(blocked.calls.forwarded.length, 0);
  }
});

test('Admin Square and notification reads require customer readiness; write routes stay closed', async () => {
  const env = { SMARTEXIT_CF_CUSTOMER_DATA_CAPABILITY: dataCapability };
  const readRoutes = [
    '/api/admin/notifications',
    '/api/admin/square/health',
    '/api/admin/square/settings',
    '/api/admin/square/queue',
    '/api/admin/square/history',
    '/api/admin/square/preview?id=42',
    '/api/admin/square/notifications',
    '/api/admin/square/credentials',
    '/api/admin/square/connection',
    '/api/admin/square/chart-preview?id=42',
    '/api/admin/square/export',
  ];
  const { worker, calls } = createWorker(dashboardReady);
  for (const path of readRoutes) {
    assert.equal((await worker.fetch(request(path), env, {})).status, 200, path);
  }
  assert.equal(calls.forwarded.length, readRoutes.length);

  for (const [path, method] of [
    ['/api/admin/notifications', 'PUT'],
    ['/api/admin/square/settings', 'PUT'],
    ['/api/admin/square/publish', 'POST'],
    ['/api/admin/square/schedule', 'POST'],
    ['/api/admin/square/auto-posting', 'POST'],
  ]) {
    assert.equal((await worker.fetch(request(path, method), env, {})).status, 503, `${method} ${path}`);
  }
  assert.equal(calls.forwarded.length, readRoutes.length);

  const noCapability = createWorker(dashboardReady);
  assert.equal((await noCapability.worker.fetch(request(readRoutes[0]), {}, {})).status, 503);
  assert.equal(noCapability.calls.forwarded.length, 0);
});

test('environment verification remains independent of Mongo and AI health', async () => {
  const env = {
    SMARTEXIT_CF_CUSTOMER_DATA_CAPABILITY: dataCapability
  };
  const { worker, calls } = createWorker({
    database: true,
    authDatabase: true,
    customerDatabase: true,
    mongo: false,
    supabaseAuth: 402,
    aiHub: true,
  });

  assert.equal((await worker.fetch(request('/api/environment'), env, {})).status, 200);
  assert.equal(calls.health, 0);

  assert.equal((await worker.fetch(request('/api/environment'), {}, {})).status, 503);
  assert.equal(calls.forwarded.length, 1);
});

test('subscription recovery stays read-only', async () => {
  const env = {
    SMARTEXIT_CF_CUSTOMER_DATA_CAPABILITY: dataCapability
  };
  const { worker } = createWorker(dashboardReady);

  assert.equal((await worker.fetch(
    request('/api/subscription?mode=read-only'), env, {}
  )).status, 200);

  assert.equal((await worker.fetch(
    request('/api/subscription/history'), env, {}
  )).status, 200);

  assert.equal((await worker.fetch(
    request('/api/subscription'), env, {}
  )).status, 403);

  assert.equal((await worker.fetch(
    request('/api/subscription?mode=read-only', 'POST'), env, {}
  )).status, 503);

  const blocked = await worker.fetch(
    request('/api/admin/users'), env, {}
  );
  assert.equal(blocked.status, 200);

  assert.equal((await worker.fetch(
    request('/api/admin/subscriptions'), env, {}
  )).status, 200);
});