import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';

type TestRole = 'admin' | 'user';
type Identity = {
  id: number;
  email: string;
  role: TestRole;
};
type CachedSession = {
  origin: string;
  identity: Identity;
  storageState: Awaited<ReturnType<BrowserContext['storageState']>>;
};
const roleSessionCache = new Map<TestRole, CachedSession>();

const defaultPreviewUrl = process.env.SMARTEXIT_TEST_BASE_URL ?? 'https://smartexit-staging.onrender.com';

function credentials(role: TestRole) {
  const prefix = role === 'admin' ? 'SMARTEXIT_ADMIN_TEST' : 'SMARTEXIT_USER_TEST';
  const email = process.env[`${prefix}_EMAIL`];
  const password = process.env[`${prefix}_PASSWORD`];
  if (!email || !password) {
    throw new Error('The required test-account credentials are not available in the local secure store.');
  }
  return { email, password };
}

async function openLoginPage(page: Page) {
  const targetUrl = process.env.SMARTEXIT_TEST_ACCESS_URL
    ?? process.env.SMARTEXIT_TEST_BASE_URL
    ?? defaultPreviewUrl;

  try {
    await page.goto(targetUrl, { waitUntil: 'load' });
  } catch {
    throw new Error('The configured functional-staging Preview could not be reached.');
  }

  let landedUrl: URL;
  try {
    landedUrl = new URL(page.url());
  } catch {
    throw new Error('The configured functional-staging Preview URL is invalid.');
  }
  const hostname = landedUrl.hostname.toLowerCase();
  if (hostname === 'vercel.com' || hostname.endsWith('.vercel.com')) {
    throw new Error('Vercel Deployment Protection is blocking the Preview. Store the existing Shareable Link with npm.cmd run setup:test-auth.');
  }
  if (
    landedUrl.protocol !== 'https:' ||
    hostname === 'cryptohub.vercel.app' ||
    hostname === 'cryptohub.app' ||
    (!hostname.endsWith('.vercel.app') && !hostname.endsWith('.onrender.com') && !hostname.endsWith('.code.run'))
  ) {
    throw new Error('The configured target is not an HTTPS staging environment. Production is not an E2E target.');
  }

  const origin = landedUrl.origin;
  try {
    await page.goto(`${origin}/login`, { waitUntil: 'load' });
  } catch {
    throw new Error('The functional-staging login page could not be opened.');
  }
  if (await page.locator('input[name="email"]').count() !== 1) {
    throw new Error(
      'Vercel Deployment Protection is blocking the Preview. Store the existing Shareable Link with npm.cmd run setup:test-auth.',
    );
  }
  await expect(page.locator('input[name="password"]')).toBeVisible();
  return origin;
}

async function submitLogin(page: Page, email: string, password: string) {
  const emailInput = page.locator('input[name="email"]');
  const passwordInput = page.locator('input[name="password"]');
  const submitButton = page.getByRole('button', { name: 'Sign in' });

  await emailInput.waitFor({ state: 'visible' });
  await emailInput.fill(email);
  await passwordInput.waitFor({ state: 'visible' });
  await passwordInput.fill(password);
  await expect(passwordInput).toHaveValue(password);

  const [response] = await Promise.all([
    page.waitForResponse((response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/auth/login',
    ),
    submitButton.click(),
  ]);
  return response;
}

async function getIdentity(page: Page, origin: string) {
  const response = await page.request.get(`${origin}/api/auth/me`);
  expect(response.status()).toBe(200);
  const body = await response.json() as { data: Identity | null };
  expect(body.data).not.toBeNull();
  return body.data as Identity;
}

async function signIn(page: Page, origin: string, role: TestRole) {
  const account = credentials(role);
  let response = await submitLogin(page, account.email.toUpperCase(), account.password);
  for (let attempt = 0; attempt < 2 && response.status() === 429; attempt += 1) {
    const retryAfterSec = Number(response.headers()['retry-after'] ?? '');
    const waitMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
      ? Math.min(15_000, retryAfterSec * 1_000)
      : (attempt + 1) * 3_000;
    await page.waitForTimeout(waitMs);
    response = await submitLogin(page, account.email.toUpperCase(), account.password);
  }
  expect(response.status()).toBe(200);
  await expect(page).toHaveURL(/\/dashboard(?:\?.*)?$/);
  await expect(page.getByRole('heading', { name: /Trading Dashboard/i })).toBeVisible();

  const identity = await getIdentity(page, origin);
  expect(identity.role).toBe(role);
  expect(identity.email.toLowerCase() === account.email.toLowerCase()).toBe(true);
  return identity;
}

async function revokeSession(page: Page, origin: string) {
  const hasSessionCookie = (await page.context().cookies(origin))
    .some((cookie) => cookie.name === 'ethcryptohub_session');
  if (!hasSessionCookie) {
    const identityResponse = await page.request.get(`${origin}/api/auth/me`);
    if (identityResponse.ok()) {
      const identityBody = await identityResponse.json() as { data: Identity | null };
      if (identityBody.data === null) return;
    }
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const csrfResponse = await page.request.get(`${origin}/api/csrf`);
      if (!csrfResponse.ok()) continue;
      const csrfBody = await csrfResponse.json() as { data?: { csrfToken?: string } };
      const token = csrfBody.data?.csrfToken;
      if (!token || !/^[a-f0-9]{64}$/.test(token)) continue;

      const logoutResponse = await page.request.post(`${origin}/api/auth/logout`, {
        headers: { Origin: origin, 'X-CSRF-Token': token },
      });
      if (!logoutResponse.ok()) continue;
      const logoutBody = await logoutResponse.json() as { data?: { signedOut?: boolean } };
      if (logoutBody.data?.signedOut !== true) continue;

      const sessionCookieRemains = (await page.context().cookies(origin))
        .some((cookie) => cookie.name === 'ethcryptohub_session');
      const identityResponse = await page.request.get(`${origin}/api/auth/me`);
      if (!identityResponse.ok() || sessionCookieRemains) continue;
      const identityBody = await identityResponse.json() as { data: Identity | null };
      if (identityBody.data !== null) continue;
      return;
    } catch {
      // Retry the app logout flow once; never fall back to direct session-store access.
    }
  }
  throw new Error('The test session could not be revoked through the app logout endpoint.');
}

async function restoreCachedSession(page: Page, role: TestRole): Promise<{ origin: string; identity: Identity } | null> {
  const cached = roleSessionCache.get(role);
  if (!cached) return null;
  if (cached.storageState.cookies.length > 0) {
    await page.context().addCookies(cached.storageState.cookies);
  }
  const meResponse = await page.request.get(`${cached.origin}/api/auth/me`);
  if (!meResponse.ok()) {
    roleSessionCache.delete(role);
    return null;
  }
  const body = await meResponse.json() as { data: Identity | null };
  if (!body.data || body.data.role !== role) {
    roleSessionCache.delete(role);
    return null;
  }
  return { origin: cached.origin, identity: body.data };
}

async function ensureSignedIn(
  page: Page,
  role: TestRole,
  options: { freshLogin?: boolean } = {},
): Promise<{ origin: string; identity: Identity; cached: boolean }> {
  if (!options.freshLogin) {
    const restored = await restoreCachedSession(page, role);
    if (restored) {
      return { ...restored, cached: true };
    }
  }
  const origin = await openLoginPage(page);
  const identity = await signIn(page, origin, role);
  if (!options.freshLogin) {
    const storageState = await page.context().storageState();
    roleSessionCache.set(role, { origin, identity, storageState });
    return { origin, identity, cached: true };
  }
  return { origin, identity, cached: false };
}

async function withSignedInPage(
  page: Page,
  role: TestRole,
  verify: (origin: string, identity: Identity) => Promise<void>,
  options: { freshLogin?: boolean } = {},
) {
  let origin: string | undefined;
  let shouldRevoke = false;
  try {
    const session = await ensureSignedIn(page, role, options);
    origin = session.origin;
    shouldRevoke = !session.cached;
    await verify(session.origin, session.identity);
  } finally {
    if (origin && shouldRevoke) await revokeSession(page, origin);
  }
}

async function assertForgedUserIdCannotReadAdminData(
  skipTest: (description: string) => void,
  adminPage: Page,
  userPage: Page,
  origin: string,
  adminUserId: number,
  path: string,
  hasAdminOwnedEvidence: (data: unknown) => boolean,
) {
  const adminResponse = await adminPage.request.get(`${origin}${path}`);
  const userResponse = await userPage.request.get(`${origin}${path}`);
  expect(adminResponse.status()).toBe(200);
  expect(userResponse.status()).toBe(200);

  const adminBody = await adminResponse.json() as { data: unknown };
  const userBody = await userResponse.json() as { data: unknown };
  const adminPayload = JSON.stringify(adminBody);
  const userPayload = JSON.stringify(userBody);
  const forgedResponse = await userPage.request.get(
    `${origin}${path}${path.includes('?') ? '&' : '?'}userId=${encodeURIComponent(String(adminUserId))}`,
  );
  expect(forgedResponse.status()).toBe(200);
  const forgedPayload = JSON.stringify(await forgedResponse.json());
  expect(forgedPayload === userPayload, 'forged userId must return only the signed-in user data').toBe(true);
  if (!hasAdminOwnedEvidence(adminBody.data)) {
    skipTest('No existing admin-owned record is available for this endpoint.');
    return;
  }

  if (adminPayload === userPayload) {
    skipTest('Existing account data does not distinguish the two accounts for this endpoint.');
    return;
  }

  expect(forgedPayload !== adminPayload, 'forged userId must not return the existing admin-owned data').toBe(true);
  console.log(`Staging isolation verified ${path.split('?')[0]}`);
}

async function withAdminAndUser(
  browser: Browser,
  userPage: Page,
  verify: (
    adminPage: Page,
    origin: string,
    adminUserId: number,
  ) => Promise<void>,
) {
  const adminContext = await browser.newContext();
  let adminPage: Page | undefined;
  try {
    adminPage = await adminContext.newPage();
    const adminSession = await ensureSignedIn(adminPage, 'admin');
    const userSession = await ensureSignedIn(userPage, 'user');
    expect(userSession.origin).toBe(adminSession.origin);
    expect(userSession.identity.id !== adminSession.identity.id).toBe(true);
    await verify(adminPage, userSession.origin, adminSession.identity.id);
  } finally {
    await adminContext.close();
  }
}

test.afterAll(async ({ browser }) => {
  for (const [role, cached] of roleSessionCache.entries()) {
    const context = await browser.newContext({ storageState: cached.storageState });
    try {
      const page = await context.newPage();
      await revokeSession(page, cached.origin);
    } catch {
      // Best-effort cleanup of cached test sessions.
    } finally {
      await context.close();
      roleSessionCache.delete(role);
    }
  }
});

test('admin: login persists across refresh and logout invalidates the session', async ({ page }) => {
  await withSignedInPage(page, 'admin', async (origin) => {
    const sessionCookie = (await page.context().cookies(origin))
      .find((cookie) => cookie.name === 'ethcryptohub_session');
    expect(sessionCookie).toBeDefined();
    expect(sessionCookie?.httpOnly).toBe(true);
    expect(sessionCookie?.sameSite).toBe('Strict');
    expect(sessionCookie?.secure).toBe(true);

    await page.reload();
    await expect(page.getByRole('heading', { name: /Trading Dashboard/i })).toBeVisible();
    expect((await getIdentity(page, origin)).role).toBe('admin');

    const accountButton = page.getByLabel('Account');
    if (await accountButton.isVisible()) {
      await accountButton.click();
    }
    const logoutButton = page.getByRole('button', { name: 'Log out' }).first();
    await expect(logoutButton).toBeVisible();
    await logoutButton.click();
    await expect(page).toHaveURL(/\/login(?:\?.*)?$/);
    expect((await page.context().cookies(origin))
      .some((cookie) => cookie.name === 'ethcryptohub_session')).toBe(false);
    expect((await page.request.get(`${origin}/api/trading/settings`)).status()).toBe(401);
  }, { freshLogin: true });
});

test('admin: invalid password is rejected without creating a session', async ({ page }) => {
  const origin = await openLoginPage(page);
  const account = credentials('admin');
  const response = await submitLogin(page, account.email, 'invalid-e2e-password');

  expect(response.status()).toBe(401);
  await expect(page.locator('p[role="alert"]')).toHaveText('Email or password is incorrect.');
  expect((await page.context().cookies(origin))
    .some((cookie) => cookie.name === 'ethcryptohub_session')).toBe(false);
});

test('admin: authorized account reaches the Admin dashboard and API', async ({ page }) => {
  await withSignedInPage(page, 'admin', async (origin) => {
    await page.goto(`${origin}/admin`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { name: /Admin Command Center/i })).toBeVisible();
    expect((await page.request.get(`${origin}/api/admin/users`)).status()).toBe(200);
    const squarePage = await page.goto(`${origin}/admin/social-automation`, { waitUntil: 'domcontentloaded' });
    expect(squarePage?.status()).toBe(200);
    await expect(page.getByRole('heading', { name: 'Binance Square' })).toBeVisible();
    expect((await page.request.get(`${origin}/api/admin/square/settings`)).status()).toBe(200);
    expect((await page.request.get(`${origin}/api/admin/square/notifications`)).status()).toBe(200);
  });
});

test('admin: explicit Render Demo reconciliation acceptance', async ({ page }) => {
  test.skip(process.env.SMARTEXIT_RUN_DEMO_RECONCILIATION !== 'true');
  test.setTimeout(120_000);
  await withSignedInPage(page, 'admin', async (origin) => {
    expect(origin).toBe('https://smartexit-staging.onrender.com');
    const csrf = await page.request.get(`${origin}/api/csrf`);
    expect(csrf.ok()).toBe(true);
    const token = (await csrf.json()).data?.csrfToken;
    expect(typeof token === 'string').toBe(true);
    const response = await page.request.post(`${origin}/api/admin/trade-performance/reconcile`, {
      headers: { Origin: origin, 'X-CSRF-Token': token },
      data: { fullBackfill: false },
      timeout: 75_000,
    });
    console.log(`Demo reconciliation HTTP ${response.status()}`);
    expect(response.ok()).toBe(true);
    const { data } = await response.json();
    console.log(`Demo reconciliation ok=${data?.ok === true}, stale=${data?.isStale === true}, matched=${Number(data?.reconciledCount ?? 0)}`);
    expect(data?.ok).toBe(true);
    expect(data?.isStale).toBe(false);
  });
});

test('admin: Staging authenticated AI agent response', async ({ page }) => {
  test.skip(process.env.SMARTEXIT_TEST_BASE_URL !== 'https://smartexit-staging.onrender.com');
  test.setTimeout(90_000);
  await withSignedInPage(page, 'admin', async (origin) => {
    const registry = await page.request.get(`${origin}/api/admin/ai-agents`);
    expect(registry.ok()).toBe(true);
    const registryBody = await registry.json();
    const agentId = Number(registryBody.agents?.[0]?.id);
    expect(Number.isInteger(agentId) && agentId > 0).toBe(true);
    const csrf = await page.request.get(`${origin}/api/csrf`);
    expect(csrf.ok()).toBe(true);
    const token = (await csrf.json()).data?.csrfToken;
    expect(typeof token === 'string').toBe(true);
    const run = await page.request.post(`${origin}/api/admin/ai-agents/run`, {
      headers: { Origin: origin, 'X-CSRF-Token': token },
      data: { mode: 'SINGLE', agentId, forceRun: false, limit: 1 },
      timeout: 75_000,
    });
    const body = await run.json();
    console.log('Staging AI agent run', JSON.stringify({ status: run.status(), result: body }));
    expect([200, 202, 204].includes(run.status())).toBe(true);
    expect(body.executed?.some((item: { status: string }) => item.status === 'SUCCESS')).toBe(true);
  });
});

test('admin: Staging advisory and operational readback', async ({ page }) => {
  test.skip(process.env.SMARTEXIT_TEST_BASE_URL !== 'https://smartexit-staging.onrender.com');
  test.setTimeout(90_000);
  if (process.env.SMARTEXIT_TEST_MOBILE === 'true') await page.setViewportSize({ width: 390, height: 844 });
  await withSignedInPage(page, 'admin', async (origin, identity) => {
    const agentsResponse = await page.request.get(`${origin}/api/admin/ai-agents`);
    expect(agentsResponse.status()).toBe(200);
    const runtime = await agentsResponse.json();
    expect(runtime.agents.length).toBeGreaterThanOrEqual(13);
    console.log('Staging advisory readback', JSON.stringify({
      connected: runtime.runtimeConnected,
      agents: runtime.agents.map((agent: { agentName: string; lastStatus: string; runtimeStatus: string; lastRunAt: string }) =>
        [agent.agentName, agent.lastStatus, agent.runtimeStatus, agent.lastRunAt]),
      queue: runtime.taskQueue?.byStatus ?? {},
    }));
    const diagnosticsResponse = await page.request.get(`${origin}/api/admin/diagnostics`);
    expect(diagnosticsResponse.status()).toBe(200);
    const { data } = await diagnosticsResponse.json();
    const checks = data.checks.filter((check: { id: string }) =>
      ['ai-task-queue', 'reconciliation', 'protection'].includes(check.id));
    expect(checks).toHaveLength(3);
    console.log('Staging diagnostics readback', JSON.stringify(checks.map((check: { id: string; status: string; detail: string }) =>
      [check.id, check.status, check.detail])));
    const providersResponse = await page.request.get(`${origin}/api/admin/ai-providers`);
    expect(providersResponse.status()).toBe(200);
    const { providers } = await providersResponse.json();
    console.log('Staging provider readback', JSON.stringify(providers.map((provider: {
      providerType: string; effectiveStatus: string; usage?: { lastOkAt?: string; lastTestedAt?: string };
    }) => [provider.providerType, provider.effectiveStatus, provider.usage?.lastOkAt, provider.usage?.lastTestedAt])));
    if (process.env.SMARTEXIT_REFRESH_MODEL_CATALOGS === 'true') {
      for (const provider of providers) {
        if (!['OPENAI', 'GEMINI'].includes(provider.providerType) || !provider.hasApiKey) continue;
        const response = await page.request.get(`${origin}/api/admin/ai-providers/${encodeURIComponent(provider.id)}/models?refresh=1`);
        const result = await response.json();
        const reason = String(result.catalog?.manualReason ?? result.status ?? '');
        const reasonCategory = /\[credential\] not valid|invalid \[credential\]|API_KEY_INVALID/i.test(reason) ? 'INVALID_CREDENTIAL' :
          /country|region|location/i.test(reason) ? 'REGIONAL_RESTRICTION' :
          /quota|billing/i.test(reason) ? 'QUOTA_OR_BILLING' :
          /version|unsupported|not found/i.test(reason) ? 'ENDPOINT_OR_VERSION' : null;
        console.log('Staging model catalog readback', JSON.stringify({ provider: provider.providerType,
          httpStatus: response.status(), source: result.catalog?.source, models: result.catalog?.models.length,
          separatelyVerifiedFree: provider.isFreeTier === true,
          reasonCategory, reasonCode: reason.match(/\b(?:[A-Z]+_)*(?:[A-Z]+_\d{3}|REQUEST_TIMEOUT|KEY_DECRYPT_FAILED)\b/)?.[0] }));
      }
    }
    const approvalResponse = await page.request.get(`${origin}/api/admin/demo/providers/BINANCE/approved-read`);
    expect(approvalResponse.status()).toBe(200);
    const approval = await approvalResponse.json();
    console.log('Staging signed-read readiness', JSON.stringify({ adminId: identity.id, status: approvalResponse.status(),
      state: approval.data?.state }));
  });
});

test('admin: Staging reporting and maintenance acceptance', async ({ page }) => {
  test.skip(process.env.SMARTEXIT_TEST_BASE_URL !== 'https://smartexit-staging.onrender.com');
  test.setTimeout(100_000);
  await withSignedInPage(page, 'admin', async (origin) => {
    expect(origin).toBe('https://smartexit-staging.onrender.com');
    const report = await page.goto(`${origin}/admin/trade-performance`, { waitUntil: 'domcontentloaded' });
    expect(report?.status()).toBe(200);
    console.log('Admin report HTTP 200');
    const csv = await page.request.get(`${origin}/api/admin/trade-performance/export?reportType=daily&dateFilter=LAST_7_DAYS`, { timeout: 20_000 });
    expect(csv.status()).toBe(200);
    expect((await csv.text()).split(/\r?\n/, 1)[0].includes('Closed Trades Missing Verified Financial Evidence')).toBe(true);
    console.log('Daily CSV evidence header verified');
    const csrf = await page.request.get(`${origin}/api/csrf`);
    const token = (await csrf.json()).data?.csrfToken;
    const reconcile = await page.request.post(`${origin}/api/admin/trade-performance/reconcile`, {
      headers: { Origin: origin, 'X-CSRF-Token': token }, data: { fullBackfill: false },
      timeout: 20_000,
    });
    expect(reconcile.status()).toBe(200);
    const { data } = await reconcile.json();
    expect(data?.ok).toBe(false);
    expect(data?.staleReason).toBe('Financial reconciliation is paused for maintenance.');
    console.log('Maintenance lock verified');
  });
});

test('user: Staging reporting and scanner acceptance', async ({ page }) => {
  test.skip(process.env.SMARTEXIT_TEST_BASE_URL !== 'https://smartexit-staging.onrender.com');
  test.setTimeout(100_000);
  if (process.env.SMARTEXIT_TEST_MOBILE === 'true') await page.setViewportSize({ width: 390, height: 844 });
  await withSignedInPage(page, 'user', async (origin) => {
    expect(origin).toBe('https://smartexit-staging.onrender.com');
    expect((await page.request.get(`${origin}/api/admin/trade-performance/export?reportType=daily`)).status()).toBe(403);
    const response = await page.goto(`${origin}/scanner`, { waitUntil: 'domcontentloaded' });
    expect(response?.status()).toBe(200);
    await expect(page.getByRole('tab', { name: /Standard Signals/i })).toHaveAttribute('aria-selected', 'true');
    const highRisk = page.getByRole('tab', { name: /High-Risk Scalping/i });
    await highRisk.click();
    await expect(highRisk).toHaveAttribute('aria-selected', 'true');

    const readCoverage = async (pageNumber: number) => {
      const result = await page.request.get(`${origin}/api/scanner?coverage=eligible&timeframe=15m&limit=100&page=${pageNumber}`);
      expect(result.status()).toBe(200);
      return await result.json();
    };
    let first: Awaited<ReturnType<typeof readCoverage>> | undefined;
    await expect.poll(async () => {
      const snapshot = await readCoverage(1);
      first = snapshot;
      const state = snapshot.v2State;
      return Boolean(
        (state?.state === 'COMPLETED' || state?.state === 'WAITING_FOR_NEXT_CYCLE') &&
        state?.completedAt &&
        state.totalBatches > 0 &&
        state.completedBatches === state.totalBatches,
      );
    }, {
      message: 'wait for active scanner cycle to complete before running strict coverage assertions',
      timeout: 75_000,
      intervals: [2_000, 3_000, 5_000],
    }).toBe(true);
    const cycle = first!.v2State;
    expect(cycle?.completedAt, 'audit requires a completed scanner cycle').toBeTruthy();
    expect(cycle.completedBatches).toBe(cycle.totalBatches);
    expect(cycle.successfulCount).toBe(first.data.eligibleCount);
    expect(cycle.failedCount).toBe(0);
    expect(cycle.skippedCount).toBe(0);
    const rows: Array<{ symbol: string; eligible: boolean; savedScanAt: string | null }> = first.data.instruments;
    for (let index = 2; index <= Math.ceil(first.data.matchingCount / 100); index++) {
      const next = await readCoverage(index);
      expect(next.diagnostics.cycleId).toBe(first.diagnostics.cycleId);
      expect(next.data.updatedAt).toBe(first.data.updatedAt);
      rows.push(...next.data.instruments);
    }
    const startedAt = Date.parse(cycle.startedAt);
    const completedAt = Date.parse(cycle.completedAt);
    const covered = rows.filter(row => row.eligible && row.savedScanAt &&
      Date.parse(row.savedScanAt) >= startedAt && Date.parse(row.savedScanAt) <= completedAt);
    expect(rows).toHaveLength(first.data.eligibleCount);
    expect(new Set(covered.map(row => row.symbol)).size).toBe(first.data.eligibleCount);
    expect(first.data.recentUntil).toHaveLength(covered.length);
    console.log('Staging scanner readback', JSON.stringify({ cycleId: first.diagnostics.cycleId,
      startedAt: cycle.startedAt, completedAt: cycle.completedAt, batches: cycle.completedBatches,
      uniqueCovered: covered.length, freshCandles: first.data.recentUntil.length,
      failures: cycle.failedCount, skipped: cycle.skippedCount }));
  });
});

test('user: Staging scanner circuit readback', async ({ page }) => {
  test.skip(process.env.SMARTEXIT_TEST_BASE_URL !== 'https://smartexit-staging.onrender.com');
  await withSignedInPage(page, 'user', async (origin) => {
    const response = await page.request.get(
      `${origin}/api/scanner?coverage=eligible&timeframe=15m&limit=1&page=1`,
    );
    expect(response.status()).toBe(200);
    const body = await response.json();
    const state = body.v2State ?? {};
    console.log('Staging scanner circuit readback', JSON.stringify({
      circuit: body.circuitBreaker ?? null,
      backgroundScannerEnabled: body.diagnostics?.backgroundScannerEnabled ?? null,
      state: state.state ?? null,
      cooldownUntil: state.cooldownUntil ?? null,
      totalEligible: state.totalEligible ?? null,
      successfulCount: state.successfulCount ?? null,
      failedCount: state.failedCount ?? null,
      skippedCount: state.skippedCount ?? null,
      usedWeight1m: state.usedWeight1m ?? null,
      weightLimit1m: state.weightLimit1m ?? null,
      cacheEntries: state.cacheEntries ?? null,
      nextScanAt: state.nextScanAt ?? null,
    }));
  });
});

async function assertResponsiveShell(page: Page, origin: string, path: string) {
  await page.setViewportSize({ width: 1280, height: 800 });
  const desktopResponse = await page.goto(`${origin}${path}`, { waitUntil: 'domcontentloaded' });
  expect(desktopResponse?.status()).toBe(200);
  const mobileToggle = page.getByRole('button', { name: 'Navigation menu' });
  await expect(mobileToggle).toBeHidden();
  const desktopOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(desktopOverflow).toBeLessThanOrEqual(1);

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(mobileToggle).toBeVisible();
  await mobileToggle.click();
  const drawer = page.locator('.panel-navigation');
  await expect(drawer).toHaveClass(/is-mobile-open/);
  const closeNav = page.getByRole('button', { name: 'Close navigation' });
  await expect(closeNav).toBeVisible();
  await closeNav.click();
  await expect(drawer).not.toHaveClass(/is-mobile-open/);
  await expect(page.getByRole('button', { name: 'Dismiss navigation' })).toBeHidden();
  const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(mobileOverflow).toBeLessThanOrEqual(1);
}

test('admin: Staging responsive desktop and mobile shell acceptance', async ({ page }) => {
  test.skip(process.env.SMARTEXIT_TEST_BASE_URL !== 'https://smartexit-staging.onrender.com');
  await withSignedInPage(page, 'admin', async (origin) => {
    await assertResponsiveShell(page, origin, '/admin');
    await assertResponsiveShell(page, origin, '/admin/trade-performance');
  });
});

test('user: Staging responsive desktop and mobile shell acceptance', async ({ page }) => {
  test.skip(process.env.SMARTEXIT_TEST_BASE_URL !== 'https://smartexit-staging.onrender.com');
  await withSignedInPage(page, 'user', async (origin) => {
    await assertResponsiveShell(page, origin, '/dashboard');
    await assertResponsiveShell(page, origin, '/scanner');
  });
});

test('user: Staging NEW counter response acceptance', async ({ page }) => {
  test.skip(process.env.SMARTEXIT_TEST_BASE_URL !== 'https://smartexit-staging.onrender.com');
  await withSignedInPage(page, 'user', async (origin) => {
    expect(origin).toBe('https://smartexit-staging.onrender.com');
    const response = await page.request.get(`${origin}/api/notifications/seen`);
    expect(response.status()).toBe(200);
    const { unseenCount, unseenSignals } = await response.json();
    expect(Number.isSafeInteger(unseenCount) && unseenCount >= 0).toBe(true);
    expect(Array.isArray(unseenSignals)).toBe(true);
    const ids = unseenSignals.map((entry: { signal_id: number | string }) => String(entry.signal_id));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBe(Math.min(20, unseenCount));
  });
});

test('user: Staging notification siren and acknowledgement browser fixture', async ({ page }) => {
  test.skip(process.env.SMARTEXIT_TEST_BASE_URL !== 'https://smartexit-staging.onrender.com');
  await withSignedInPage(page, 'user', async (origin, identity) => {
    expect(origin).toBe('https://smartexit-staging.onrender.com');
    await page.addInitScript(({ userId }) => {
      localStorage.setItem('ethcryptohub-notification-preferences', JSON.stringify({
        userId, master_enabled: true, sound_enabled: true, high_risk_strategy_enabled: true, ringtone: 'custom-mp3',
      }));
      localStorage.removeItem('ethcryptohub-active-alarm');
      HTMLMediaElement.prototype.play = function () {
        if (this.src.endsWith('/audio/alarm_tone.mp3')) sessionStorage.setItem('fixture-siren-requested', 'yes');
        return Promise.resolve();
      };
    }, { userId: identity.id });
    let acknowledged = false;
    const fixture = {
      id: 987001, signal_id: 987001, symbol: 'FIXTUREUSDT', side: 'LONG', scanner_type: 'HIGH_RISK',
      created_at: new Date().toISOString(), generated_at: new Date().toISOString(),
    };
    await page.route('**/api/notifications/seen', async (route) => {
      if (route.request().method() === 'POST') {
        expect(route.request().postDataJSON().signalId).toBe(fixture.signal_id);
        acknowledged = true;
        return route.fulfill({ json: { ok: true } });
      }
      return route.fulfill({ json: {
        unseenCount: acknowledged ? 0 : 1, unseenSignals: acknowledged ? [] : [fixture],
      } });
    });
    await page.route('**/api/notifications/stream', (route) =>
      route.fulfill({ contentType: 'text/event-stream', body: ': fixture heartbeat\n\n' }));
    await page.goto(`${origin}/dashboard`, { waitUntil: 'domcontentloaded' });
    const popup = page.getByRole('alertdialog', { name: /FIXTUREUSDT/i });
    await expect(popup).toBeVisible();
    await expect.poll(() => page.evaluate(() => sessionStorage.getItem('fixture-siren-requested'))).toBe('yes');
    await popup.getByRole('button', { name: 'Dismiss signal notification' }).click();
    await expect(popup).toHaveCount(0);
    expect(acknowledged).toBe(true);
    // Clear browser dedup state. The fixture server must still suppress the acknowledged signal.
    await page.evaluate(() => sessionStorage.clear());
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(popup).toHaveCount(0);
    expect(await page.evaluate(() => sessionStorage.getItem('fixture-siren-requested'))).toBeNull();
  });
});

test('user: login persists across refresh and logout invalidates the session', async ({ page }) => {
  await withSignedInPage(page, 'user', async (origin) => {
    const sessionCookie = (await page.context().cookies(origin))
      .find((cookie) => cookie.name === 'ethcryptohub_session');
    expect(sessionCookie).toBeDefined();
    expect(sessionCookie?.httpOnly).toBe(true);
    expect(sessionCookie?.sameSite).toBe('Strict');
    expect(sessionCookie?.secure).toBe(true);

    await page.reload();
    await expect(page.getByRole('heading', { name: /Trading Dashboard/i })).toBeVisible();
    expect((await getIdentity(page, origin)).role).toBe('user');

    const accountButton = page.getByLabel('Account');
    if (await accountButton.isVisible()) {
      await accountButton.click();
    }
    const logoutButton = page.getByRole('button', { name: 'Log out' }).first();
    await expect(logoutButton).toBeVisible();
    await logoutButton.click();
    await expect(page).toHaveURL(/\/login(?:\?.*)?$/);
    expect((await page.context().cookies(origin))
      .some((cookie) => cookie.name === 'ethcryptohub_session')).toBe(false);
    expect((await page.request.get(`${origin}/api/trading/settings`)).status()).toBe(401);
  }, { freshLogin: true });
});

test('user: Admin routes and APIs reject the non-admin account', async ({ page }) => {
  await withSignedInPage(page, 'user', async (origin) => {
    await page.goto(`${origin}/admin`, { waitUntil: 'domcontentloaded' });
    await expect(page).toHaveURL(/\/dashboard(?:\?.*)?$/);
    expect((await page.request.get(`${origin}/api/admin/users`)).status()).toBe(403);
    expect((await page.request.get(`${origin}/api/admin/square/settings`)).status()).toBe(403);
    expect((await page.request.get(`${origin}/api/admin/square/notifications`)).status()).toBe(403);
    await page.goto(`${origin}/admin/social-automation`, { waitUntil: 'domcontentloaded' });
    await expect(page).toHaveURL(/\/dashboard(?:\?.*)?$/);
  });
});

test('user: profile lookup is scoped and trading history rejects forged user IDs', async ({ browser, page }) => {
  await withAdminAndUser(browser, page, async (_adminPage, userOrigin, adminUserId) => {
    const userIdentity = await getIdentity(page, userOrigin);
    expect(userIdentity.id !== adminUserId).toBe(true);

    const response = await page.request.get(
      `${userOrigin}/api/settings?userId=${encodeURIComponent(String(adminUserId))}`,
    );
    expect(response.status()).toBe(200);
    const body = await response.json() as { data: Identity };
    expect(body.data.id === userIdentity.id).toBe(true);
    expect(body.data.email.toLowerCase() === userIdentity.email.toLowerCase()).toBe(true);

    const executionHistory = await page.request.get(`${userOrigin}/api/trading/executions`);
    expect(executionHistory.status()).toBe(200);
    const forgedExecutionHistory = await page.request.get(
      `${userOrigin}/api/trading/executions?userId=${encodeURIComponent(String(adminUserId))}`,
    );
    expect(forgedExecutionHistory.status()).toBe(422);
  });
});

test('user: forged userId cannot read another account’s credentials or subscriptions', async ({ browser, page }) => {
  await withAdminAndUser(browser, page, async (adminPage, origin, adminUserId) => {
    await test.step('Bybit credentials', step =>
    assertForgedUserIdCannotReadAdminData(
      (description) => step.skip(true, description),
      adminPage,
      page,
      origin,
      adminUserId,
      '/api/exchanges/credentials?exchange=BYBIT&environment=DEMO',
      (data) => typeof data === 'object' && data !== null &&
        'configured' in data && data.configured === true,
    ));
    await test.step('Exchange overview & strict POST forged userId rejection', async () => {
      const ownExchanges = await page.request.get(`${origin}/api/exchanges`);
      const forgedExchanges = await page.request.get(`${origin}/api/exchanges?userId=${encodeURIComponent(String(adminUserId))}`);
      expect(ownExchanges.status()).toBe(200);
      expect(forgedExchanges.status()).toBe(200);
      expect(JSON.stringify(await forgedExchanges.json())).toBe(JSON.stringify(await ownExchanges.json()));

      const csrfResponse = await page.request.get(`${origin}/api/csrf`);
      expect(csrfResponse.ok()).toBe(true);
      const token = (await csrfResponse.json() as { data?: { csrfToken?: string } }).data?.csrfToken;
      expect(typeof token).toBe('string');
      const forgedPost = await page.request.post(`${origin}/api/exchanges/credentials`, {
        headers: { Origin: origin, 'X-CSRF-Token': token! },
        data: { action: 'remove', exchange: 'BYBIT', environment: 'DEMO', userId: adminUserId },
      });
      expect(forgedPost.status()).toBe(422);
    });
    await test.step('Binance credentials', step =>
    assertForgedUserIdCannotReadAdminData(
      (description) => step.skip(true, description),
      adminPage,
      page,
      origin,
      adminUserId,
      '/api/binance?environment=DEMO',
      (data) => typeof data === 'object' && data !== null &&
        'configured' in data && data.configured === true,
    ));
    await test.step('Subscription history', step =>
    assertForgedUserIdCannotReadAdminData(
      (description) => step.skip(true, description),
      adminPage,
      page,
      origin,
      adminUserId,
      '/api/subscription/history',
      (data) => typeof data === 'object' && data !== null && (
        ('transactions' in data && Array.isArray(data.transactions) && data.transactions.length > 0) ||
        ('events' in data && Array.isArray(data.events) && data.events.length > 0)
      ),
    ));
  });
});

test('user & admin: Flash Messaging, Fresh Cycle preview, Square settings, and Copilot/notifications persistence', async ({ browser, page }) => {
  await withAdminAndUser(browser, page, async (adminPage, origin) => {
    await test.step('Flash Messaging customer vs admin isolation', async () => {
      const userAnnouncements = await page.request.get(`${origin}/api/announcements`);
      expect(userAnnouncements.status()).toBe(200);
      const userPayload = await userAnnouncements.json() as { data?: { announcements?: unknown[] } };
      expect(Array.isArray(userPayload.data?.announcements)).toBe(true);

      expect((await page.request.get(`${origin}/api/admin/announcements`)).status()).toBe(403);
      const userCsrf = await page.request.get(`${origin}/api/csrf`);
      const userToken = ((await userCsrf.json()) as { data?: { csrfToken?: string } }).data?.csrfToken;
      expect(typeof userToken).toBe('string');
      const forgedCreate = await page.request.post(`${origin}/api/admin/announcements`, {
        headers: { Origin: origin, 'X-CSRF-Token': userToken! },
        data: { title: 'Blocked', body: 'Blocked', category: 'GENERAL_INFO', targetMode: 'ALL_USERS' },
      });
      expect(forgedCreate.status()).toBe(403);

      const adminAnnouncements = await adminPage.request.get(`${origin}/api/admin/announcements`);
      expect(adminAnnouncements.status()).toBe(200);
      const adminPayload = await adminAnnouncements.json() as { data?: { announcements?: unknown[] } };
      expect(Array.isArray(adminPayload.data?.announcements)).toBe(true);
    });

    await test.step('Fresh Cycle preview & cycles read-only admin-only enforcement', async () => {
      expect((await page.request.get(`${origin}/api/admin/trade-performance/fresh-cycle-preview?environment=DEMO`)).status()).toBe(403);
      expect((await page.request.get(`${origin}/api/admin/trade-performance/cycles?environment=DEMO`)).status()).toBe(403);

      const previewRes = await adminPage.request.get(`${origin}/api/admin/trade-performance/fresh-cycle-preview?environment=DEMO`);
      expect(previewRes.status()).toBe(200);
      const previewJson = await previewRes.json() as { data?: Record<string, unknown> };
      expect(typeof previewJson.data).toBe('object');
      expect(previewJson.data).not.toBeNull();

      const cyclesRes = await adminPage.request.get(`${origin}/api/admin/trade-performance/cycles?environment=DEMO`);
      expect(cyclesRes.status()).toBe(200);
      const cyclesJson = await cyclesRes.json() as { data?: Record<string, unknown> };
      expect(typeof cyclesJson.data).toBe('object');
      expect(cyclesJson.data).not.toBeNull();
    });

    await test.step('Square settings & queue admin-only enforcement', async () => {
      expect((await page.request.get(`${origin}/api/admin/square/settings`)).status()).toBe(403);
      expect((await page.request.get(`${origin}/api/admin/square/queue`)).status()).toBe(403);

      const squareSettingsRes = await adminPage.request.get(`${origin}/api/admin/square/settings`);
      expect(squareSettingsRes.status()).toBe(200);
      const squareSettingsJson = await squareSettingsRes.json() as { ok?: boolean; settings?: unknown };
      expect(squareSettingsJson.ok).toBe(true);
      expect(squareSettingsJson.settings === null || typeof squareSettingsJson.settings === 'object').toBe(true);
    });

    await test.step('AI Copilot status & notifications preference persistence (non-destructive)', async () => {
      const intelligenceRes = await page.request.get(`${origin}/api/intelligence`);
      expect(intelligenceRes.status()).toBe(200);
      const intelligenceJson = await intelligenceRes.json() as { data?: Record<string, unknown> };
      expect(typeof intelligenceJson.data).toBe('object');
      expect(intelligenceJson.data).not.toBeNull();

      expect((await page.request.get(`${origin}/api/admin/ai-agents`)).status()).toBe(403);
      const adminAgentsRes = await adminPage.request.get(`${origin}/api/admin/ai-agents`);
      expect(adminAgentsRes.status()).toBe(200);

      const prefsGet = await page.request.get(`${origin}/api/notifications/preferences`);
      expect(prefsGet.status()).toBe(200);
      const prefsJson = await prefsGet.json() as { data?: { sound_enabled?: boolean } };
      expect(typeof prefsJson.data?.sound_enabled).toBe('boolean');
      const originalSound = prefsJson.data!.sound_enabled!;

      const csrfRes = await page.request.get(`${origin}/api/csrf`);
      const token = ((await csrfRes.json()) as { data?: { csrfToken?: string } }).data?.csrfToken;
      expect(typeof token).toBe('string');

      try {
        const patchRes = await page.request.patch(`${origin}/api/notifications/preferences`, {
          headers: { Origin: origin, 'X-CSRF-Token': token! },
          data: { sound_enabled: !originalSound },
        });
        expect(patchRes.status()).toBe(200);
        const verifyGet = await page.request.get(`${origin}/api/notifications/preferences`);
        expect(verifyGet.status()).toBe(200);
        const verifyJson = await verifyGet.json() as { data?: { sound_enabled?: boolean } };
        expect(verifyJson.data?.sound_enabled).toBe(!originalSound);
      } finally {
        const restoreRes = await page.request.patch(`${origin}/api/notifications/preferences`, {
          headers: { Origin: origin, 'X-CSRF-Token': token! },
          data: { sound_enabled: originalSound },
        });
        expect(restoreRes.status()).toBe(200);
      }
    });
  });
});

test('customer & admin: Customer Support widget, attachments, escalation, Admin Inbox, permissions, and mobile popup', async ({ browser, page }) => {
    test.setTimeout(120_000);
    await withAdminAndUser(browser, page, async (adminPage, origin) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${origin}/dashboard`, { waitUntil: 'domcontentloaded' });

      const fab = page.getByTestId('support-fab');
      const popupEarly = page.getByTestId('support-popup');
      await expect(fab.or(popupEarly)).toBeVisible({ timeout: 20_000 });
      await expect(page.getByTestId('support-welcome-banner').or(fab)).toBeVisible({ timeout: 8_000 });
      if (await fab.isVisible()) {
        await fab.click();
      }

      const popup = page.getByTestId('support-popup');
      await expect(popup).toBeVisible();
      for (const width of [320, 360, 390, 430]) {
        await page.setViewportSize({ width, height: 700 });
        const box = await popup.boundingBox();
        expect(box).not.toBeNull();
        expect(box!.x).toBeGreaterThanOrEqual(0);
        expect(box!.x + box!.width).toBeLessThanOrEqual(width);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      }
      await page.setViewportSize({ width: 320, height: 400 });
      await page.getByLabel('Support message input').focus();
      await expect(page.getByLabel('Support message input')).toBeInViewport();
      await page.setViewportSize({ width: 390, height: 844 });

      // Minimize -> Restore
      await page.getByRole('button', { name: 'Minimize Customer Support' }).click();
      await expect(page.getByTestId('support-minimized-bar')).toBeVisible();
      await page.getByRole('button', { name: 'Restore Customer Support' }).click();
      await expect(popup).toBeVisible();

      // Upload 1x1 PNG screenshot attachment via hidden file input
      const pngBytes = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        'base64',
      );
      const fileInput = page.locator('input[type="file"]');
      await fileInput.setInputFiles({ name: 'support-check.png', mimeType: 'image/png', buffer: pngBytes });
      await expect(page.getByRole('button', { name: 'Remove support-check.png' })).toBeVisible({ timeout: 15_000 });

      // Send Hinglish message with attachment and verify persistence + AI reply
      await page.getByLabel('Support message input').fill('Mera scanner status check karna hai bhai');
      await page.getByRole('button', { name: 'Send' }).click();
      await expect(page.getByText('Mera scanner status check karna hai bhai').first()).toBeVisible({ timeout: 20_000 });
      await expect(page.getByText('AI Support').first()).toBeVisible({ timeout: 45_000 });

      await page.getByLabel('Support message input').fill('How do I open the scanner page?');
      await page.getByRole('button', { name: 'Send' }).click();
      await expect(page.getByText('How do I open the scanner page?').first()).toBeVisible({ timeout: 20_000 });

      await page.getByLabel('Support message input').fill('स्कैनर कहाँ मिलेगा?');
      await page.getByRole('button', { name: 'Send' }).click();
      await expect(page.getByText('स्कैनर कहाँ मिलेगा?').first()).toBeVisible({ timeout: 20_000 });

      await page.getByRole('button', { name: 'Close Customer Support' }).click();
      await expect(page.getByTestId('support-fab')).toBeVisible();
      await page.getByTestId('support-fab').click();
      await expect(popup).toBeVisible();

      await page.getByRole('button', { name: 'Escalate to Human' }).click();
      await expect(page.getByText(/Hinglish · ESCALATED/i)).toBeVisible({ timeout: 15_000 });

      // Admin Support Inbox verification & reply
      await adminPage.goto(`${origin}/admin/support`, { waitUntil: 'domcontentloaded' });
      await expect(adminPage.getByRole('heading', { name: 'Admin Support Inbox' })).toBeVisible({ timeout: 20_000 });
      await expect(adminPage.getByTestId('support-admin-alarm-active').first()).toBeVisible({ timeout: 20_000 });
      await expect(adminPage.getByText('Mera scanner status check karna hai bhai').first()).toBeVisible({ timeout: 20_000 });

      const adminReply = `Admin checked your ticket ${Date.now()}.`;
      await adminPage.getByLabel('Admin support reply').fill(adminReply);
      await adminPage.getByRole('button', { name: 'Send Reply' }).click();
      await expect(adminPage.getByText(adminReply).first()).toBeVisible({ timeout: 15_000 });

      // Customer sees unread badge on FAB/minimized bar, or the Admin reply if the session auto-opens chat
      await page.goto(`${origin}/dashboard`, { waitUntil: 'domcontentloaded' });
      const customerPopup = page.getByTestId('support-popup');
      const customerFab = page.getByTestId('support-fab');
      await expect(customerPopup.or(customerFab).or(page.getByTestId('support-minimized-bar'))).toBeVisible({ timeout: 20_000 });
      if (await customerFab.isVisible()) {
        await expect(page.getByTestId('support-unread-badge')).toBeVisible({ timeout: 20_000 });
        await customerFab.click();
      } else if (await page.getByTestId('support-minimized-bar').isVisible()) {
        await expect(page.getByTestId('support-unread-badge')).toBeVisible({ timeout: 20_000 });
        await page.getByRole('button', { name: 'Restore Customer Support' }).click();
      }
      await expect(page.getByText(adminReply).first()).toBeVisible({ timeout: 15_000 });
    });
});

test('user: authenticated Staging market data and quota smoke', async ({ page }) => {
  test.skip(process.env.SMARTEXIT_RUN_LIVE_MARKET_E2E !== 'true', 'Opt in to the stateful Staging market-data test.');
  test.setTimeout(240_000);

  const origin = await openLoginPage(page);
  await signIn(page, origin, 'user');

  const supportResponse = await page.request.get(`${origin}/api/support`);
  expect(supportResponse.status()).toBe(200);
  const support = await supportResponse.json() as {
    enabled: boolean;
    coinQuota: { limit: number; used: number; remaining: number; kind: string; consumed: boolean };
  };
  expect(support.enabled).toBe(true);

  const csrfResponse = await page.request.get(`${origin}/api/csrf`);
  expect(csrfResponse.status()).toBe(200);
  const csrfBody = await csrfResponse.json() as { data?: { csrfToken?: string } };
  const csrfToken = csrfBody.data?.csrfToken;
  if (!csrfToken || !/^[a-f0-9]{64}$/.test(csrfToken)) {
    throw new Error('Staging did not return a valid CSRF token.');
  }

  type MarketReply = {
    createdMessages: Array<{ sender_role: string; ai_provider: string | null }>;
    coinQuota: { limit: number; used: number; remaining: number; kind: string; consumed: boolean };
  };
  const send = async (message: string): Promise<MarketReply> => {
    const response = await page.request.post(`${origin}/api/support/messages`, {
      headers: { Origin: origin, 'X-CSRF-Token': csrfToken },
      data: { message, language: 'en' },
      timeout: 30_000,
    });
    expect(response.status()).toBe(200);
    const result = await response.json() as MarketReply;
    expect(result.createdMessages.some((row) => row.sender_role === 'AI')).toBe(true);
    return result;
  };

  const equityUsed = support.coinQuota.used;
  for (const ticker of ['SOXL', 'AAPL']) {
    const result = await send(`Please analyze ${ticker} using current market data.`);
    expect(result.coinQuota.kind).toBe('general_support');
    expect(result.coinQuota.used).toBe(equityUsed);
  }

  let quota = support.coinQuota;
  let verifiedAnalyses = 0;
  let verifiedMarketRequests = 0;
  for (const message of [
    'Analyze BTCUSDT with current market data.',
    'Analyze gold XAU/USD with current market data.',
    'Analyze EUR/USD with current market data.',
    'Analyze GBP/JPY with current market data.',
  ]) {
    const result = await send(message);
    if (/XAU\/USD|EUR\/USD|GBP\/JPY/.test(message)) {
      expect(['coin_analysis', 'quota_exhausted']).toContain(result.coinQuota.kind);
      verifiedMarketRequests += 1;
    }
    if (result.coinQuota.kind === 'coin_analysis') {
      expect(result.coinQuota.consumed).toBe(true);
      expect(result.coinQuota.used).toBe(quota.used + 1);
      verifiedAnalyses += 1;
    } else if (result.coinQuota.kind === 'quota_exhausted') {
      expect(result.createdMessages.find((row) => row.sender_role === 'AI')?.ai_provider).toBe('SYSTEM_QUOTA');
      expect(result.coinQuota.remaining).toBe(0);
    } else {
      expect(result.coinQuota.kind).toBe('general_support');
      expect(result.coinQuota.used).toBe(quota.used);
    }
    quota = result.coinQuota;
  }

  for (let attempt = 0; quota.limit === 5 && quota.remaining > 0 && attempt < 5; attempt += 1) {
    const result = await send('Analyze gold XAU/USD using its latest available reference data.');
    expect(result.coinQuota.kind).toBe('coin_analysis');
    expect(result.coinQuota.consumed).toBe(true);
    expect(result.coinQuota.used).toBe(quota.used + 1);
    quota = result.coinQuota;
    verifiedAnalyses += 1;
  }

  if (quota.remaining === 0) {
    const blocked = await send('Analyze gold XAU/USD again.');
    expect(blocked.coinQuota.kind).toBe('quota_exhausted');
    expect(blocked.createdMessages.find((row) => row.sender_role === 'AI')?.ai_provider).toBe('SYSTEM_QUOTA');
    verifiedMarketRequests += 1;

    const general = await send('How do I open the scanner page?');
    expect(general.coinQuota.kind).toBe('general_support');
    expect(general.coinQuota.used).toBe(quota.used);
  }

  console.log(`Staging support checks: SOXL/AAPL background-only; ${verifiedMarketRequests} live gold/forex requests; ${verifiedAnalyses} analyses consumed; ${quota.remaining} quota remaining.`);
});
