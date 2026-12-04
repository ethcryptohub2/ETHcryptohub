export type AdminDemoEnvironment = Record<string, string | undefined>;

const executionGateNames = [
  'BINANCE_FUTURES_TRADING_ENABLED',
  'BINANCE_FUTURES_DEMO_TRADING_ENABLED',
  'BINANCE_FUTURES_DEMO_VERIFIED',
  'BINANCE_FUTURES_LIVE_TRADING_APPROVED',
] as const;

function isDisabled(value: string | undefined) {
  return value === undefined || value.trim() === '' || value.trim().toLowerCase() === 'false';
}

function publicProjectReference(value: string | undefined) {
  if (!value) return null;
  try {
    const url = new URL(value);
    return /^([a-z0-9-]+)\.supabase\.co$/i.exec(url.hostname)?.[1]?.toLowerCase() ?? null;
  } catch {
    return null;
  }
}

function databaseProjectReference(env: AdminDemoEnvironment) {
  const connectionString = env.SUPABASE_DB_URL ?? env.DATABASE_URL;
  if (connectionString) {
    try {
      const url = new URL(connectionString);
      const direct = /^db\.([a-z0-9-]+)\.supabase\.co$/i.exec(url.hostname);
      if (direct) return direct[1]!.toLowerCase();
      return /^postgres\.([a-z0-9-]+)$/i.exec(decodeURIComponent(url.username))?.[1]?.toLowerCase() ?? null;
    } catch {
      return null;
    }
  }
  const host = env.SUPABASE_DB_HOST?.trim() ?? '';
  const direct = /^db\.([a-z0-9-]+)\.supabase\.co$/i.exec(host);
  if (direct) return direct[1]!.toLowerCase();
  return /^postgres\.([a-z0-9-]+)$/i.exec(env.SUPABASE_DB_USER?.trim() ?? '')?.[1]?.toLowerCase() ?? null;
}

function stagingTargetBlockers(env: AdminDemoEnvironment) {
  const blockers: string[] = [];
  const stagingRef = env.SMARTEXIT_STAGING_SUPABASE_PROJECT_REF?.trim().toLowerCase() ?? '';
  const productionRef = env.SMARTEXIT_PRODUCTION_SUPABASE_PROJECT_REF?.trim().toLowerCase() ?? '';
  const vercelEnvironment = env.VERCEL_ENV?.trim().toLowerCase();
  const explicitlyStaging = env.SMARTEXIT_DEPLOYMENT_ENV?.trim().toLowerCase() === 'staging';
  const classifiedAsPreview =
    vercelEnvironment !== 'production' &&
    (vercelEnvironment === 'preview' || explicitlyStaging);
  if (!classifiedAsPreview) blockers.push('STAGING_ENVIRONMENT_REQUIRED');
  if (!/^[a-z0-9-]+$/.test(stagingRef)) blockers.push('STAGING_PROJECT_REF_INVALID');
  if (!/^[a-z0-9-]+$/.test(productionRef)) blockers.push('PRODUCTION_PROJECT_REF_INVALID');
  if (stagingRef && stagingRef === productionRef) blockers.push('STAGING_AND_PRODUCTION_PROJECTS_MUST_DIFFER');
  if (publicProjectReference(env.NEXT_PUBLIC_SUPABASE_URL) !== stagingRef) blockers.push('PUBLIC_DATABASE_PROJECT_MISMATCH');
  if (databaseProjectReference(env) !== stagingRef) blockers.push('SERVER_DATABASE_PROJECT_MISMATCH');
  return blockers;
}

export function isApprovedAdminDemoStagingTarget(env: AdminDemoEnvironment) {
  return stagingTargetBlockers(env).length === 0;
}

export function getAdminDemoDeploymentBlockers(env: AdminDemoEnvironment, hostname: string) {
  const blockers = stagingTargetBlockers(env);
  if (blockers.length > 0) return blockers;

  const normalizedHostname = hostname.trim().toLowerCase();
  if (env.RENDER === 'true') {
    if (env.RENDER_SERVICE_ID !== 'srv-dc3ute6q1p3s73cdssl0') blockers.push('RENDER_SERVICE_ID_MISMATCH');
    if (env.RENDER_SERVICE_TYPE !== 'web') blockers.push('RENDER_SERVICE_TYPE_MISMATCH');
    if (env.RENDER_GIT_BRANCH !== 'functional-staging') blockers.push('RENDER_BRANCH_MISMATCH');
    if (env.SMARTEXIT_DEPLOYMENT_ENV?.trim().toLowerCase() !== 'staging') blockers.push('DEPLOYMENT_ENVIRONMENT_MISMATCH');
    if (env.RENDER_EXTERNAL_HOSTNAME?.trim().toLowerCase() !== normalizedHostname) blockers.push('RENDER_HOSTNAME_MISMATCH');
    return blockers;
  }

  if (env.RENDER) {
    blockers.push('RENDER_MARKER_INVALID');
    return blockers;
  }

  if (env.VERCEL_ENV?.trim().toLowerCase() !== 'preview') blockers.push('VERCEL_PREVIEW_REQUIRED');
  if (env.VERCEL_GIT_COMMIT_REF?.trim() !== 'functional-staging') blockers.push('VERCEL_BRANCH_MISMATCH');
  if (env.VERCEL_URL?.trim().toLowerCase() !== normalizedHostname) blockers.push('VERCEL_HOSTNAME_MISMATCH');
  return blockers;
}

export function isApprovedAdminDemoDeployment(env: AdminDemoEnvironment, hostname: string) {
  return getAdminDemoDeploymentBlockers(env, hostname).length === 0;
}

export function isAdminDemoExecutionRequestApproved(
  env: AdminDemoEnvironment,
  confirmation: string,
) {
  // This release authorizes Preview publication only. Neither an HTTP
  // confirmation nor a persistent flag grants remote Binance Demo execution.
  const remoteExecutionApproved = false;
  return remoteExecutionApproved && confirmation === 'RUN_BINANCE_DEMO_LIFECYCLE' &&
    isApprovedAdminDemoStagingTarget(env) &&
    isDisabled(env.BINANCE_DEMO_REMOTE_TESTS_AUTHORIZED) &&
    executionGateNames.every((name) => isDisabled(env[name]));
}

export function isPreviewMarketRequestApproved(
  env: AdminDemoEnvironment, hostname: string, operation: 'PUBLIC_REST_SNAPSHOT' | 'SCANNER_EVALUATION' | 'ALPHA_INTELLIGENCE' | 'ALPHA_HISTORY_WRITE',
  now = Date.now(),
) {
  const sha = env[`SMARTEXIT_${operation}_APPROVED_SHA`];
  const expires = Date.parse(env[`SMARTEXIT_${operation}_APPROVED_UNTIL`] ?? '');
  const isStaging = env.VERCEL_ENV === 'preview' || env.SMARTEXIT_DEPLOYMENT_ENV === 'staging';
  const expectedSha = env.RENDER_GIT_COMMIT || env.VERCEL_GIT_COMMIT_SHA;
  const expectedHost = env.RENDER_EXTERNAL_HOSTNAME || env.VERCEL_URL;
  const hostMatches = Boolean(expectedHost && (hostname === expectedHost || (env.RENDER && hostname.endsWith('.onrender.com'))));
  return Boolean(sha && /^[a-f0-9]{40}$/.test(sha) && sha === expectedSha &&
    hostMatches && isStaging &&
    env.SMARTEXIT_STAGING_SUPABASE_PROJECT_REF === 'ghecpkpaxbrvehquhzkr' &&
    expires > now && expires - now <= 15 * 60_000 && isApprovedAdminDemoStagingTarget(env));
}
