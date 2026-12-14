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
  scannerDatabase: true,
  adminDatabase: true,
  squareDatabase: true,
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

test('customer data routes stay closed without capability and verified Neon readiness', async () => {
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

  const unhealthy = createWorker({ ...ready, customerDatabase: false });
  const blockedResponse = await unhealthy.worker.fetch(
    request('/api/news'),
    { SMARTEXIT_CF_CUSTOMER_DATA_CAPABILITY: dataCapability },
    {},
  );
  assert.equal(blockedResponse.status, 503);
  assert.equal(unhealthy.calls.health, 1);
  assert.equal(unhealthy.calls.forwarded.length, 0);

  const dataOnly = createWorker(ready);
  const dataOnlyResponse = await dataOnly.worker.fetch(
    request('/api/news'),
    { SMARTEXIT_CF_CUSTOMER_RUNTIME_CAPABILITY: runtimeCapability },
    {},
  );
  assert.equal(dataOnlyResponse.status, 503);
  assert.equal(dataOnly.calls.forwarded.length, 0);
});

test('an explicitly verified runtime opens only the exact customer route and method pairs', async () => {
  const { worker, calls } = createWorker(dashboardReady);
  const env = { SMARTEXIT_CF_CUSTOMER_DATA_CAPABILITY: dataCapability };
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
    mongo: false,
    supabaseAuth: 402,
    aiHub: false,
    authDatabase: true,
    customerDatabase: true,
  };
  const { worker, calls } = createWorker(runtime);
  const env = { SMARTEXIT_CF_CUSTOMER_DATA_CAPABILITY: dataCapability };
  const response = await worker.fetch(request('/api/news'), env, {});

  assert.equal(response.status, 200);
  assert.equal(calls.forwarded.length, 1);
});

test('data-backed customer APIs and manual scan use Neon readiness, not optional health probes', async () => {
  const runtime = {
    database: true,
    authDatabase: true,
    customerDatabase: true,
    scannerDatabase: true,
    mongo: false,
    aiHub: false,
    supabaseAuth: 'not-used',
  };
  const { worker, calls } = createWorker(runtime);
  const env = { SMARTEXIT_CF_CUSTOMER_DATA_CAPABILITY: dataCapability };

  for (const [path, method] of [
    ['/api/news', 'GET'],
    ['/api/intelligence/market', 'GET'],
    ['/api/market-intelligence', 'GET'],
    ['/api/scanner/scan', 'POST'],
  ]) {
    const response = await worker.fetch(request(path, method, {
      cookie: 'ethcryptohub_session=fixture',
      origin: 'https://staging.example',
      'x-csrf-token': 'csrf-fixture',
      'content-type': 'application/json',
    }, method === 'POST' ? '{}' : undefined), env, {});
    assert.equal(response.status, 200, `${method} ${path}`);
  }

  assert.equal(calls.forwarded.length, 4);
  assert.equal(calls.forwarded[3].request.method, 'POST');
  assert.equal(calls.forwarded[3].request.headers.get('x-csrf-token'), 'csrf-fixture');
});

test('news mark-read mutation is forwarded only with customer data capability', async () => {
  const { worker, calls } = createWorker(dashboardReady);
  const env = { SMARTEXIT_CF_CUSTOMER_DATA_CAPABILITY: dataCapability };
  const response = await worker.fetch(request('/api/news', 'PATCH', {
    cookie: 'ethcryptohub_session=fixture',
    origin: 'https://staging.example',
    'x-csrf-token': 'csrf-fixture',
    'content-type': 'application/json',
  }, '{"action":"mark_read"}'), env, {});

  assert.equal(response.status, 200);
  assert.equal(calls.forwarded.length, 1);
  assert.equal(calls.forwarded[0].request.method, 'PATCH');
  assert.equal(await calls.forwarded[0].request.text(), '{"action":"mark_read"}');
  assert.equal(calls.forwarded[0].request.headers.get('x-csrf-token'), 'csrf-fixture');
});

test('authenticated customer history, preferences, and ownership routes use the Neon data gate', async () => {
  const { worker, calls } = createWorker(dashboardReady);
  const env = { SMARTEXIT_CF_CUSTOMER_DATA_CAPABILITY: dataCapability };
  const allowed = [
    ['/api/positions', 'GET'],
    ['/api/trading/positions', 'GET'],
    ['/api/trading/executions', 'GET'],
    ['/api/signals/history', 'GET'],
    ['/api/signals/performance', 'GET'],
    ['/api/signals/42', 'GET'],
    ['/api/settings', 'PATCH', '{"xHandle":"test_user"}'],
    ['/api/scalping', 'GET'],
    ['/api/scalping', 'POST', '{"action":"scan"}'],
    ['/api/scalping/preferences', 'GET'],
    ['/api/scalping/preferences', 'PUT', '{"pushEnabled":false}'],
    ['/api/signals/42', 'PUT', '{"entryPrice":"1.25"}'],
  ];

  for (const [path, method, body] of allowed) {
    const response = await worker.fetch(request(path, method, {
      cookie: 'ethcryptohub_session=fixture',
      origin: 'https://staging.example',
      'x-csrf-token': 'csrf-fixture',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    }, body), env, {});
    assert.equal(response.status, 200, `${method} ${path}`);
  }

  assert.equal(calls.forwarded.length, allowed.length);
  for (const index of [6, 8, 10, 11]) {
    assert.equal(calls.forwarded[index].request.headers.get('x-csrf-token'), 'csrf-fixture');
  }

  for (const [path, method] of [
    ['/api/signals/not-a-number', 'GET'],
    ['/api/signals/123456789012345678901', 'GET'],
    ['/api/signals/42', 'DELETE'],
    ['/api/trading/execute', 'POST'],
    ['/api/trading/auto-trade', 'POST'],
  ]) {
    assert.equal((await worker.fetch(request(path, method), env, {})).status, 503, `${method} ${path}`);
  }
});

test('customer forwarding strips method-override and server-action headers while retaining auth context', async () => {
  const { worker, calls } = createWorker(dashboardReady);
  const env = { SMARTEXIT_CF_CUSTOMER_DATA_CAPABILITY: dataCapability };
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
  assert.equal((await available.worker.fetch(request('/api/scanner/scan', 'POST'), env, {})).status, 200);
  assert.equal((await available.worker.fetch(request('/api/news'), env, {})).status, 200);
  assert.equal((await available.worker.fetch(request('/api/intelligence/market'), env, {})).status, 200);
  assert.equal((await available.worker.fetch(request('/api/market-intelligence'), env, {})).status, 200);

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
    assert.equal(
      (await worker.fetch(request('/api/scanner/scan', 'POST'), env, {})).status,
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

test('scanner, Admin and Square routes fail closed without their primary-role data access', async () => {
  const env = { SMARTEXIT_CF_CUSTOMER_DATA_CAPABILITY: dataCapability };
  const unavailable = [
    ['/api/scanner', 'GET', 'scannerDatabase', 'scanner'],
    ['/api/scanner/scan', 'POST', 'scannerDatabase', 'scanner'],
    ['/api/admin/users', 'GET', 'adminDatabase', 'admin'],
    ['/api/admin/subscriptions', 'GET', 'adminDatabase', 'admin'],
    ['/api/admin/square/preview', 'GET', 'squareDatabase', 'square'],
    ['/api/admin/square/queue', 'GET', 'squareDatabase', 'square'],
  ];

  for (const [path, method, key, feature] of unavailable) {
    const { worker, calls } = createWorker({ ...dashboardReady, [key]: false });
    const response = await worker.fetch(request(path, method), env, {});
    assert.equal(response.status, 503, `${method} ${path}`);
    assert.deepEqual(await response.json(), {
      error: 'FEATURE_DATABASE_UNAVAILABLE',
      feature,
    });
    assert.equal(calls.forwarded.length, 0);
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
    ['/api/news', 'POST'],
    ['/api/news', 'DELETE'],
    ['/api/settings', 'POST'],
    ['/api/scalping/preferences', 'POST'],
    ['/api/scalping', 'PUT'],
    ['/api/scanner/scan', 'GET'],
  ];
  for (const [path, method] of excluded) {
    assert.equal((await worker.fetch(request(path, method), env, {})).status, 503, `${method} ${path}`);
  }
  assert.equal(calls.forwarded.length, 0);
});

test('health reports core readiness and distinct optional dependency states', async () => {
  const { worker } = createWorker({
    ...ready,
    database: true,
    authDatabase: true,
    customerDatabase: true,
    scannerDatabase: true,
    adminDatabase: true,
    squareDatabase: true,
    mongo: false,
    supabaseAuth: 'not-used',
    aiHub: false,
  });
  const disabledEnv = {
    DISABLE_BACKGROUND_SCANNER: 'true',
    DISABLE_AI_AGENT_WORKER: 'true',
    DISABLE_SQUARE_WORKER: 'true',
    DISABLE_STARTUP_SCAN: 'true',
    DISABLE_EMBEDDED_WORKER: 'true',
    SMARTEXIT_CRON_RECONCILIATION_ENABLED: 'false',
    DEMO_ORDER_DISPATCH_ENABLED: 'false',
    BINANCE_FUTURES_DEMO_TRADING_ENABLED: 'false',
    BINANCE_FUTURES_TRADING_ENABLED: 'false',
    BINANCE_FUTURES_LIVE_TRADING_ENABLED: 'false',
  };
  const version = await worker.fetch(request('/_version'), disabledEnv, {});
  assert.deepEqual(await version.json(), { commit: 'test-commit', ready: true, automation: false });

  const degraded = createWorker({
    database: true,
    authDatabase: true,
    customerDatabase: false,
    scannerDatabase: true,
  });
  const degradedVersion = await degraded.worker.fetch(request('/_version'), disabledEnv, {});
  assert.deepEqual(await degradedVersion.json(), { commit: 'test-commit', ready: false, automation: false });

  const healthResponse = await worker.fetch(request('/api/health'), disabledEnv, {});
  assert.equal(healthResponse.status, 200);
  const health = await healthResponse.json();
  assert.equal(health.ready, true);
  assert.equal(health.workerRuntime, 'healthy');
  assert.equal(health.automation, false);
  assert.deepEqual(health.scanner, { backgroundEnabled: false, startupScanEnabled: false, dataReady: true });
  assert.deepEqual(health.exchange, {
    connectivity: 'not-probed',
    demoOrderDispatchEnabled: false,
    liveOrderDispatchEnabled: false,
  });
  assert.equal(health.database, true);
  assert.equal(health.mongo, false);
  assert.equal(health.scannerDatabase, true);
  assert.equal(health.adminDatabase, true);
  assert.equal(health.squareDatabase, true);
  assert.equal(health.supabaseAuth, 'not-used');
  assert.equal(healthResponse.headers.get('cache-control'), 'no-store');
  assert.equal(healthResponse.headers.get('x-robots-tag'), 'noindex');
});

test('health fails safe when any background automation is not explicitly disabled', async () => {
  const { worker } = createWorker({
    database: true,
    authDatabase: true,
    customerDatabase: true,
    scannerDatabase: true,
  });
  const response = await worker.fetch(request('/api/health'), {
    DISABLE_BACKGROUND_SCANNER: 'true',
    DISABLE_AI_AGENT_WORKER: 'true',
    DISABLE_SQUARE_WORKER: 'false',
    DISABLE_STARTUP_SCAN: 'true',
    DISABLE_EMBEDDED_WORKER: 'true',
    SMARTEXIT_CRON_RECONCILIATION_ENABLED: 'false',
  }, {});
  const health = await response.json();

  assert.equal(health.ready, true);
  assert.equal(health.automation, true);
  assert.equal(health.scanner.backgroundEnabled, false);
  assert.equal(health.exchange.connectivity, 'not-probed');
});

test('health fails readiness when the scanner data role cannot read persisted signals', async () => {
  const { worker } = createWorker({
    database: true,
    authDatabase: true,
    customerDatabase: true,
    scannerDatabase: false,
    adminDatabase: false,
    squareDatabase: false,
  });
  const response = await worker.fetch(request('/api/health'), {
    DISABLE_BACKGROUND_SCANNER: 'true',
    DISABLE_AI_AGENT_WORKER: 'true',
    DISABLE_SQUARE_WORKER: 'true',
    DISABLE_STARTUP_SCAN: 'true',
    DISABLE_EMBEDDED_WORKER: 'true',
    SMARTEXIT_CRON_RECONCILIATION_ENABLED: 'false',
  }, {});
  const health = await response.json();

  assert.equal(response.status, 503);
  assert.equal(health.ready, false);
  assert.equal(health.scanner.dataReady, false);
  assert.equal(health.adminDataReady, false);
  assert.equal(health.squareDataReady, false);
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
    const disallowedMethod = (path === '/api/admin/users' || path === '/api/admin/subscriptions') ? 'DELETE' : 'POST';
    assert.equal(
      (await available.worker.fetch(request(path, disallowedMethod), env, {})).status,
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

test('Admin Square and notification routes require customer and square readiness; auto-posting stays closed', async () => {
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

  const openWriteRoutes = [
    ['/api/admin/notifications', 'PUT'],
    ['/api/admin/square/settings', 'PUT'],
    ['/api/admin/square/publish', 'POST'],
    ['/api/admin/square/schedule', 'POST'],
    ['/api/admin/square/approve', 'POST'],
    ['/api/admin/square/cancel', 'POST'],
    ['/api/admin/square/edit', 'POST'],
    ['/api/admin/square/retry', 'POST'],
    ['/api/admin/square/emergency-stop', 'POST'],
    ['/api/admin/square/credentials', 'PUT'],
    ['/api/admin/square/credentials', 'DELETE'],
  ];
  for (const [path, method] of openWriteRoutes) {
    assert.equal((await worker.fetch(request(path, method), env, {})).status, 200, `${method} ${path}`);
  }
  assert.equal(calls.forwarded.length, readRoutes.length + openWriteRoutes.length);

  assert.equal((await worker.fetch(request('/api/admin/square/auto-posting', 'POST'), env, {})).status, 503);
  assert.equal(calls.forwarded.length, readRoutes.length + openWriteRoutes.length);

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
test('Admin configuration wizard requires verified readiness for GET and POST', async () => {
  const env = { SMARTEXIT_CF_CUSTOMER_DATA_CAPABILITY: dataCapability };
  const { worker } = createWorker(dashboardReady);
  assert.equal((await worker.fetch(request('/api/admin/configuration-wizard', 'GET'), env, {})).status, 200);
  assert.equal((await worker.fetch(request('/api/admin/configuration-wizard', 'POST'), env, {})).status, 200);
  assert.equal((await worker.fetch(request('/api/admin/configuration-wizard', 'DELETE'), env, {})).status, 503);
  const noCap = createWorker(dashboardReady);
  assert.equal((await noCap.worker.fetch(request('/api/admin/configuration-wizard', 'GET'), {}, {})).status, 503);
});
