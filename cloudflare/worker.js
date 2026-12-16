import { health } from './health.js';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { coverageSlice } from './coverage.mjs';
import next from '../.open-next/worker.js';
import { commit } from './revision.js';

// Capabilities are separate so customer reads can open without exposing other runtime routes.
const CUSTOMER_RUNTIME_CAPABILITY = 'neon-auth-privileges-verified-v1';
const CUSTOMER_DATA_CAPABILITY = 'neon-customer-data-verified-v1';
const CUSTOMER_SIGNAL_DETAIL_ROUTE = /^\/api\/signals\/\d{1,20}$/;
const CUSTOMER_SIGNAL_DETAIL_METHODS = new Set(['GET', 'PUT']);
const CUSTOMER_DYNAMIC_ROUTES = [
  { pattern: /^\/signals\/\d{1,20}$/, methods: new Set(['GET', 'HEAD']) },
  { pattern: /^\/api\/announcements\/\d{1,20}\/receipt$/, methods: new Set(['POST']) },
  { pattern: /^\/api\/admin\/announcements\/\d{1,20}$/, methods: new Set(['GET', 'PATCH']) },
  { pattern: /^\/api\/admin\/ai-providers\/\d{1,20}\/models$/, methods: new Set(['GET']) },
  { pattern: /^\/api\/admin\/demo\/providers\/[A-Za-z0-9_-]{1,32}\/(?:history|approved-read)$/, methods: new Set(['GET']) },
  { pattern: /^\/api\/support\/attachments\/\d{1,20}$/, methods: new Set(['GET']) },
];
function isDynamicDashboardRoute(pathname, method) {
  return CUSTOMER_DYNAMIC_ROUTES.some((entry) => entry.pattern.test(pathname) && entry.methods.has(method));
}
const CUSTOMER_ROUTES = new Map([
  ['/login', new Set(['GET', 'HEAD'])],
  ['/dashboard', new Set(['GET', 'HEAD'])],
  ['/admin', new Set(['GET', 'HEAD'])],
  ['/admin/backtesting', new Set(['GET', 'HEAD'])],
  ['/admin/intelligence', new Set(['GET', 'HEAD'])],
  ['/admin/support', new Set(['GET', 'HEAD'])],
  ['/admin/system-diagnostics', new Set(['GET', 'HEAD'])],
  ['/admin/social-automation', new Set(['GET', 'HEAD'])],
  ['/admin/trade-performance', new Set(['GET', 'HEAD'])],
  ['/scanner', new Set(['GET', 'HEAD'])],
  ['/positions', new Set(['GET', 'HEAD'])],
  ['/trades', new Set(['GET', 'HEAD'])],
  ['/profile', new Set(['GET', 'HEAD'])],
  ['/settings', new Set(['GET', 'HEAD'])],
  ['/notifications', new Set(['GET', 'HEAD'])],
  ['/intelligence', new Set(['GET', 'HEAD'])],
  ['/admin/exchanges', new Set(['GET', 'HEAD'])],
  ['/admin/exchanges/testing', new Set(['GET', 'HEAD'])],
  ['/scanner/history', new Set(['GET', 'HEAD'])],
  ['/scanner/performance', new Set(['GET', 'HEAD'])],
  ['/scanner/successful', new Set(['GET', 'HEAD'])],
  ['/news', new Set(['GET', 'HEAD'])],
  ['/binance', new Set(['GET', 'HEAD'])],
  ['/api/settings', new Set(['GET', 'HEAD', 'PATCH'])],
  ['/api/subscription', new Set(['GET', 'HEAD'])],
  ['/api/auth/login', new Set(['POST'])],
  ['/api/auth/me', new Set(['GET', 'HEAD'])],
  ['/api/auth/logout', new Set(['POST'])],
  ['/api/csrf', new Set(['GET', 'HEAD'])],
  ['/api/environment', new Set(['GET', 'HEAD'])],
  ['/api/notifications', new Set(['GET', 'PATCH', 'DELETE'])],
  ['/api/notifications/preferences', new Set(['GET', 'PUT', 'PATCH'])],
  ['/api/notifications/seen', new Set(['GET', 'POST'])],
  ['/api/notifications/stream', new Set(['GET'])],
  ['/api/notifications/push', new Set(['GET', 'POST', 'DELETE'])],
  ['/api/positions', new Set(['GET', 'HEAD'])],
  ['/api/scalping', new Set(['GET', 'POST'])],
  ['/api/scalping/preferences', new Set(['GET', 'PUT'])],
  ['/api/signals/history', new Set(['GET', 'HEAD'])],
  ['/api/signals/performance', new Set(['GET', 'HEAD'])],
  ['/api/trading/executions', new Set(['GET', 'HEAD'])],
  ['/api/trading/positions', new Set(['GET', 'HEAD'])],
  ['/api/admin/notifications', new Set(['GET', 'PUT'])],
  ['/api/admin/users', new Set(['GET', 'POST'])],
  ['/api/admin/subscriptions', new Set(['GET', 'POST'])],
  ['/api/admin/square/health', new Set(['GET'])],
  ['/api/admin/square/settings', new Set(['GET', 'PUT'])],
  ['/api/admin/square/queue', new Set(['GET'])],
  ['/api/admin/square/history', new Set(['GET'])],
  ['/api/admin/square/preview', new Set(['GET'])],
  ['/api/admin/square/notifications', new Set(['GET'])],
  ['/api/admin/square/credentials', new Set(['GET', 'PUT', 'DELETE'])],
  ['/api/admin/square/connection', new Set(['GET'])],
  ['/api/admin/square/chart-preview', new Set(['GET'])],
  ['/api/admin/square/export', new Set(['GET'])],
  ['/api/admin/square/approve', new Set(['POST'])],
  ['/api/admin/square/publish', new Set(['POST'])],
  ['/api/admin/square/cancel', new Set(['POST'])],
  ['/api/admin/square/edit', new Set(['POST'])],
  ['/api/admin/square/retry', new Set(['POST'])],
  ['/api/admin/square/schedule', new Set(['POST'])],
  ['/api/admin/square/emergency-stop', new Set(['POST'])],
  ['/api/trading/settings', new Set(['GET', 'PUT', 'POST'])],
  ['/api/trading/auto-status', new Set(['GET'])],
  ['/api/trading/emergency-stop', new Set(['POST'])],
  ['/api/trading/strategies', new Set(['GET', 'PUT'])],
  ['/api/exchanges', new Set(['GET', 'PUT'])],
  ['/api/exchanges/credentials', new Set(['GET', 'POST'])],
  ['/api/binance', new Set(['GET', 'POST'])],
  ['/api/binance/futures/balance', new Set(['GET'])],
  ['/api/announcements', new Set(['GET'])],
  ['/api/support', new Set(['GET'])],
  ['/api/support/messages', new Set(['POST'])],
  ['/api/support/attachments', new Set(['POST'])],
  ['/api/admin/support', new Set(['GET', 'PATCH'])],
  ['/api/admin/support/reply', new Set(['POST'])],
  ['/api/news/unread', new Set(['GET', 'HEAD'])],
  ['/api/news/preferences', new Set(['GET', 'PUT'])],
  ['/api/admin/signals', new Set(['GET'])],
  ['/api/admin/signals/dashboard', new Set(['GET'])],
  ['/api/admin/worker-health', new Set(['GET'])],
  ['/api/admin/diagnostics', new Set(['GET'])],
  ['/api/admin/system-diagnostics', new Set(['GET'])],
  ['/api/admin/configuration-wizard', new Set(['GET', 'POST'])],
  ['/api/admin/live-trading-access', new Set(['GET'])],
  ['/api/admin/universe', new Set(['GET'])],
  ['/api/admin/exchanges', new Set(['GET', 'PUT'])],
  ['/api/admin/news', new Set(['GET', 'POST'])],
  ['/api/admin/scanner-management', new Set(['GET', 'POST'])],
  ['/api/admin/scanner-evaluation', new Set(['GET', 'POST'])],
  ['/api/admin/scanner-pilot', new Set(['GET', 'POST'])],
  ['/api/admin/scalping', new Set(['GET', 'PUT'])],
  ['/api/admin/market-research', new Set(['GET', 'POST'])],
  ['/api/admin/market-data', new Set(['GET', 'PUT'])],
  ['/api/admin/alpha-intelligence', new Set(['GET', 'POST'])],
  ['/api/admin/ai-providers', new Set(['GET', 'POST', 'PATCH'])],
  ['/api/admin/ai-providers/diagnostics', new Set(['GET'])],
  ['/api/admin/ai-supervisor', new Set(['GET', 'PATCH'])],
  ['/api/admin/ai-usage', new Set(['GET'])],
  ['/api/admin/ai-agents', new Set(['GET', 'POST', 'PATCH'])],
  ['/api/admin/announcements', new Set(['GET', 'POST'])],
  ['/api/admin/announcements/recipients', new Set(['GET'])],
  ['/api/admin/trade-performance/summary', new Set(['GET'])],
  ['/api/admin/trade-performance/executions', new Set(['GET'])],
  ['/api/admin/trade-performance/export', new Set(['GET'])],
  ['/api/admin/trade-performance/lifecycle', new Set(['GET'])],
  ['/api/admin/trade-performance/fresh-cycle-preview', new Set(['GET'])],
  ['/api/admin/trade-performance/cycles', new Set(['GET', 'POST'])],
  ['/api/admin/signal-quality/analytics', new Set(['GET'])],
  ['/api/admin/signal-quality/settings', new Set(['POST'])],
  ['/api/intelligence/market', new Set(['GET', 'HEAD'])],
  ['/api/market-intelligence', new Set(['GET', 'HEAD'])],
  ['/api/news', new Set(['GET', 'HEAD', 'PATCH'])],
  ['/api/scanner', new Set(['GET', 'HEAD'])],
  ['/api/scanner/scan', new Set(['POST'])],
  ['/api/internal/binance-bridge', new Set(['GET', 'POST'])],
  ['/api/signals/dashboard', new Set(['GET', 'HEAD'])],
  ['/api/subscription/history', new Set(['GET', 'HEAD'])],
]);
const CUSTOMER_AUTH_ROUTES = new Set([
  '/login',
  '/api/auth/login',
  '/api/auth/me',
  '/api/auth/logout',
  '/api/csrf',
]);
const CUSTOMER_DASHBOARD_ROUTES = new Set([
  '/admin',
  '/admin/backtesting',
  '/admin/intelligence',
  '/admin/support',
  '/admin/system-diagnostics',
  '/admin/social-automation',
  '/admin/trade-performance',
  '/scanner',
  '/positions',
  '/trades',
  '/profile',
  '/settings',
  '/notifications',
  '/intelligence',
  '/api/settings',
  '/api/subscription',
  '/api/subscription/history',
  '/api/scanner',
  '/dashboard',
  '/api/signals/dashboard',
  '/api/scanner/scan',
  '/api/intelligence/market',
  '/api/market-intelligence',
  '/api/news',
  '/api/notifications',
  '/api/notifications/preferences',
  '/api/notifications/seen',
  '/api/notifications/stream',
  '/api/notifications/push',
  '/api/positions',
  '/api/scalping',
  '/api/scalping/preferences',
  '/api/signals/history',
  '/api/signals/performance',
  '/api/trading/executions',
  '/api/trading/positions',
  '/api/admin/notifications',
  '/api/admin/users',
  '/api/admin/subscriptions',
  '/api/admin/square/health',
  '/api/admin/square/settings',
  '/api/admin/square/queue',
  '/api/admin/square/history',
  '/api/admin/square/preview',
  '/api/admin/square/notifications',
  '/api/admin/square/credentials',
  '/api/admin/square/connection',
  '/api/admin/square/chart-preview',
  '/api/admin/square/export',
  '/api/admin/square/approve',
  '/api/admin/square/publish',
  '/api/admin/square/cancel',
  '/api/admin/square/edit',
  '/api/admin/square/retry',
  '/api/admin/square/schedule',
  '/api/admin/square/emergency-stop',
  '/admin/exchanges',
  '/admin/exchanges/testing',
  '/scanner/history',
  '/scanner/performance',
  '/scanner/successful',
  '/news',
  '/binance',
  '/api/trading/settings',
  '/api/trading/auto-status',
  '/api/trading/emergency-stop',
  '/api/trading/strategies',
  '/api/exchanges',
  '/api/exchanges/credentials',
  '/api/binance',
  '/api/binance/futures/balance',
  '/api/announcements',
  '/api/support',
  '/api/support/messages',
  '/api/support/attachments',
  '/api/admin/support',
  '/api/admin/support/reply',
  '/api/news/unread',
  '/api/news/preferences',
  '/api/admin/signals',
  '/api/admin/signals/dashboard',
  '/api/admin/worker-health',
  '/api/admin/diagnostics',
  '/api/admin/system-diagnostics',
  '/api/admin/configuration-wizard',
  '/api/admin/live-trading-access',
  '/api/admin/universe',
  '/api/admin/exchanges',
  '/api/admin/news',
  '/api/admin/scanner-management',
  '/api/admin/scanner-evaluation',
  '/api/admin/scanner-pilot',
  '/api/admin/scalping',
  '/api/admin/market-research',
  '/api/admin/market-data',
  '/api/admin/alpha-intelligence',
  '/api/admin/ai-providers',
  '/api/admin/ai-providers/diagnostics',
  '/api/admin/ai-supervisor',
  '/api/admin/ai-usage',
  '/api/admin/ai-agents',
  '/api/admin/announcements',
  '/api/admin/announcements/recipients',
  '/api/admin/trade-performance/summary',
  '/api/admin/trade-performance/executions',
  '/api/admin/trade-performance/export',
  '/api/admin/trade-performance/lifecycle',
  '/api/admin/trade-performance/fresh-cycle-preview',
  '/api/admin/trade-performance/cycles',
  '/api/admin/signal-quality/analytics',
  '/api/admin/signal-quality/settings',
  '/api/internal/binance-bridge',
]);
const CUSTOMER_ENVIRONMENT_ROUTES = new Set([
  '/api/environment',
]);
const CUSTOMER_REQUEST_HEADERS = [
  'accept', 'authorization', 'content-type', 'cookie', 'origin', 'referer',
  'user-agent', 'x-csrf-token',
];

function isCustomerRuntimeReady(runtime) {
  return runtime?.database === true && runtime?.mongo === true &&
    runtime?.aiHub === true;
}

function isCustomerAuthReady(runtime) {
  return runtime?.authDatabase === true;
}

function isCustomerDashboardReady(runtime) {
  return runtime?.authDatabase === true && runtime?.customerDatabase === true;
}

function requiredRouteDatabase(pathname) {
  if (pathname === '/api/scanner' || pathname === '/api/scanner/scan') {
    return { key: 'scannerDatabase', feature: 'scanner' };
  }
  if (pathname === '/api/admin/users' || pathname === '/api/admin/subscriptions') {
    return { key: 'adminDatabase', feature: 'admin' };
  }
  if (pathname.startsWith('/api/admin/square/')) {
    return { key: 'squareDatabase', feature: 'square' };
  }
  return null;
}

function isBackgroundAutomationEnabled(env) {
  return [
    'DISABLE_BACKGROUND_SCANNER',
    'DISABLE_AI_AGENT_WORKER',
    'DISABLE_SQUARE_WORKER',
    'DISABLE_STARTUP_SCAN',
    'DISABLE_EMBEDDED_WORKER',
  ].some((name) => env[name] !== 'true') ||
    env.SMARTEXIT_CRON_RECONCILIATION_ENABLED === 'true';
}

function customerRequest(request) {
  const headers = new Headers();
  for (const name of CUSTOMER_REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  const requestUrl = new URL(request.url);
  if (requestUrl.origin === 'https://smartexit-cloudflare-staging.ethcryptohub2.workers.dev') {
    headers.set('host', requestUrl.host);
    headers.set('x-forwarded-host', requestUrl.host);
    headers.set('x-forwarded-proto', 'https');
  }
  const init = { method: request.method, headers, redirect: 'manual' };
  if (!['GET', 'HEAD'].includes(request.method)) {
    init.body = request.body;
    init.duplex = 'half';
  }
  return new Request(request.url, init);
}

function isCoreStagingReady(runtime) {
  return Boolean(
    runtime &&
      runtime.database === true &&
      runtime.authDatabase === true &&
      runtime.customerDatabase === true &&
      runtime.scannerDatabase === true,
  );
}

const worker = {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    const headers = { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' };
    if (['GET', 'HEAD'].includes(request.method)) {
      if (pathname === '/_version') {
        const runtime = await health(env);
        return Response.json(
          { commit, ready: isCoreStagingReady(runtime), automation: isBackgroundAutomationEnabled(env) },
          { headers },
        );
      }
      if (pathname.startsWith('/_next/static/') || pathname === '/icon.svg') {
        return env.ASSETS.fetch(request);
      }
      if (pathname === '/api/health') {
        const runtime = await health(env);
        const ready = isCoreStagingReady(runtime);
        return Response.json(
          {
            ...runtime,
            ready,
            workerRuntime: 'healthy',
            scanner: {
              backgroundEnabled: env.DISABLE_BACKGROUND_SCANNER !== 'true',
              startupScanEnabled: env.DISABLE_STARTUP_SCAN !== 'true',
              dataReady: runtime.scannerDatabase === true,
            },
            adminDataReady: runtime.adminDatabase === true,
            squareDataReady: runtime.squareDatabase === true,
            exchange: {
              connectivity: 'not-probed',
              demoOrderDispatchEnabled: env.DEMO_ORDER_DISPATCH_ENABLED === 'true' &&
                env.BINANCE_FUTURES_DEMO_TRADING_ENABLED === 'true',
              liveOrderDispatchEnabled: env.BINANCE_FUTURES_TRADING_ENABLED === 'true' &&
                env.BINANCE_FUTURES_LIVE_TRADING_ENABLED === 'true',
            },
            automation: isBackgroundAutomationEnabled(env),
          },
          { headers, status: ready ? 200 : 503 },
        );
      }
      if (pathname === '/') {
        // No forwarded paths, method overrides, cookies or server action headers.
        return next.fetch(new Request(new URL('/', request.url), { method: request.method }), env, ctx);
      }
    }
    if (pathname === '/api/subscription' &&
        new URL(request.url).searchParams.get('mode') !== 'read-only') {
      return Response.json(
        { error: 'READ_ONLY_REQUIRED' },
        { status: 403, headers }
      );
    }
    if (
      CUSTOMER_ROUTES.get(pathname)?.has(request.method) ||
      (CUSTOMER_SIGNAL_DETAIL_ROUTE.test(pathname) && CUSTOMER_SIGNAL_DETAIL_METHODS.has(request.method)) ||
      isDynamicDashboardRoute(pathname, request.method)
    ) {
      const customerDataRoute = CUSTOMER_AUTH_ROUTES.has(pathname) ||
        CUSTOMER_DASHBOARD_ROUTES.has(pathname) ||
        CUSTOMER_SIGNAL_DETAIL_ROUTE.test(pathname) ||
        isDynamicDashboardRoute(pathname, request.method);
      if (CUSTOMER_ENVIRONMENT_ROUTES.has(pathname)) {
        if (env.SMARTEXIT_CF_CUSTOMER_DATA_CAPABILITY === CUSTOMER_DATA_CAPABILITY) {
          return next.fetch(customerRequest(request), env, ctx);
        }
        return Response.json(
          { error: 'ENVIRONMENT_VERIFICATION_UNAVAILABLE', ready: false },
          { status: 503, headers },
        );
      }
      const capability = customerDataRoute
        ? env.SMARTEXIT_CF_CUSTOMER_DATA_CAPABILITY
        : env.SMARTEXIT_CF_CUSTOMER_RUNTIME_CAPABILITY;
      const expectedCapability = customerDataRoute
        ? CUSTOMER_DATA_CAPABILITY
        : CUSTOMER_RUNTIME_CAPABILITY;
      if (capability === expectedCapability) {
        const runtime = await health(env);
        const routeDatabase = requiredRouteDatabase(pathname);
        if (routeDatabase && runtime[routeDatabase.key] !== true) {
          return Response.json(
            { error: 'FEATURE_DATABASE_UNAVAILABLE', feature: routeDatabase.feature },
            { status: 503, headers },
          );
        }
        let ready;
        if (CUSTOMER_AUTH_ROUTES.has(pathname)) ready = isCustomerAuthReady(runtime);
        else if (
          CUSTOMER_DASHBOARD_ROUTES.has(pathname) ||
          CUSTOMER_SIGNAL_DETAIL_ROUTE.test(pathname) ||
          isDynamicDashboardRoute(pathname, request.method)
        ) ready = isCustomerDashboardReady(runtime);
        else ready = isCustomerRuntimeReady(runtime);
        if (ready) return next.fetch(customerRequest(request), env, ctx);
      }
    }
    if (pathname.startsWith('/api/')) {
      return Response.json(
        {
          error: 'STAGING_SERVICE_UNAVAILABLE',
          message: 'This service is temporarily unavailable.',
          ready: false
        },
        { status: 503, headers }
      );
    }
    return new Response('Staging service unavailable during migration.', { status: 503, headers });
  },
  async scheduled(controller, env, ctx) {
    if (env.VERCEL === '1') {
      return;
    }
    const cronExpr = typeof controller?.cron === 'string' && controller.cron ? controller.cron : '*/2 * * * *';
    const scheduledTime = String(controller?.scheduledTime ?? Date.now());
    const tasks = [];
    if (env.DISABLE_BACKGROUND_SCANNER !== 'true') {
      const scannerRequest = new Request('https://internal.smartexit/api/internal/scanner-cron', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-smartexit-cron': cronExpr,
          'x-smartexit-cron-time': scheduledTime,
          'x-smartexit-internal-cron': 'cloudflare-worker',
        },
        body: JSON.stringify({ cron: cronExpr, scheduledTime }),
      });
      tasks.push(
        next.fetch(scannerRequest, env, ctx).then(async (res) => {
          if (!res.ok) {
            console.error('[WorkerCron] Scheduled scanner returned non-OK status:', res.status);
          }
        }).catch((error) => {
          console.error('[WorkerCron] Scheduled scanner failed:', error instanceof Error ? error.message : String(error));
        }),
      );
    }
    if (env.DISABLE_SQUARE_WORKER !== 'true') {
      const squareRequest = new Request('https://internal.smartexit/api/internal/square-cron', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-smartexit-cron': cronExpr,
          'x-smartexit-cron-time': scheduledTime,
          'x-smartexit-internal-cron': 'cloudflare-worker',
        },
        body: JSON.stringify({ cron: cronExpr, scheduledTime }),
      });
      tasks.push(
        next.fetch(squareRequest, env, ctx).then(async (res) => {
          if (!res.ok) {
            console.error('[WorkerCron] Scheduled Square worker returned non-OK status:', res.status);
          }
        }).catch((error) => {
          console.error('[WorkerCron] Scheduled Square worker failed:', error instanceof Error ? error.message : String(error));
        }),
      );
    }
    if (tasks.length > 0) {
      ctx.waitUntil(Promise.allSettled(tasks));
    }
  }
};
export default worker;

// Only reachable via an explicit service binding, never by public HTTP.
export class ShadowScanner extends WorkerEntrypoint {
  async coverage(symbols) { return coverageSlice(symbols); }
}
