export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const STAGING_RENDER_SERVICE_ID = 'srv-dc3ute6q1p3s73cdssl0';
const STAGING_RENDER_BRANCH = 'functional-staging';
const PRODUCTION_NEON_BRANCH_ID = 'br-red-block-bizcjxvp';

function extractPublicRef(urlStr?: string): string | null {
  if (!urlStr) return null;
  try {
    const url = new URL(urlStr);
    const match = /^([a-z0-9-]+)\.supabase\.co$/i.exec(url.hostname);
    return match?.[1]?.toLowerCase() ?? null;
  } catch {
    return null;
  }
}

function getDatabaseIdentity(env: NodeJS.ProcessEnv): string | null {
  const connectionString = env.SUPABASE_DB_URL ?? env.DATABASE_URL;
  if (!connectionString) return null;

  try {
    const url = new URL(connectionString);
    if (!['postgres:', 'postgresql:'].includes(url.protocol)) return null;
    const database = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
    if (!url.hostname || !database) return null;
    return `${url.hostname.toLowerCase()}/${database}`;
  } catch {
    return null;
  }
}

function extractDatabaseRef(env: NodeJS.ProcessEnv): string | null {
  const conn = env.SUPABASE_DB_URL ?? env.DATABASE_URL;
  if (conn) {
    try {
      const url = new URL(conn);
      if (/\.neon\.tech$/i.test(url.hostname)) return 'neon';
      const direct = /^db\.([a-z0-9-]+)\.supabase\.co$/i.exec(url.hostname);
      if (direct) return direct[1].toLowerCase();
      const user = decodeURIComponent(url.username);
      const pooler = /^postgres\.([a-z0-9-]+)$/i.exec(user);
      return pooler?.[1]?.toLowerCase() ?? null;
    } catch {
      return null;
    }
  }

  const host = env.SUPABASE_DB_HOST?.trim() ?? '';
  const direct = /^db\.([a-z0-9-]+)\.supabase\.co$/i.exec(host);
  if (direct) return direct[1].toLowerCase();
  const poolerUser = /^postgres\.([a-z0-9-]+)$/i.exec(env.SUPABASE_DB_USER?.trim() ?? '');
  return poolerUser?.[1]?.toLowerCase() ?? null;
}

export async function GET() {
  const env = process.env;
  const vercelEnv = env.VERCEL_ENV?.trim().toLowerCase();
  const deploymentEnv = env.SMARTEXIT_DEPLOYMENT_ENV?.trim().toLowerCase();
  const stagingExpectedRef = env.SMARTEXIT_STAGING_SUPABASE_PROJECT_REF?.trim().toLowerCase() || 'ghecpkpaxbrvehquhzkr';
  const prodExpectedRef = env.SMARTEXIT_PRODUCTION_SUPABASE_PROJECT_REF?.trim().toLowerCase() || 'kafsdnzzjawikoavkhvm';
  const cloudflareWorker = typeof navigator !== 'undefined' &&
    navigator.userAgent === 'Cloudflare-Workers';

  const publicRef = extractPublicRef(env.NEXT_PUBLIC_SUPABASE_URL);
  const dbRef = extractDatabaseRef(env);

  // Supabase Auth and a Neon relational database are separate Staging dependencies.
  if (publicRef && dbRef && dbRef !== 'neon' && publicRef !== dbRef) {
    return Response.json(
      {
        ok: false,
        status: 'FAILED_CLOSED',
        label: 'Config Inconsistent (Fail-Closed)',
        error: `Supabase public ref (${publicRef}) does not match DB ref (${dbRef}).`,
        publicRef,
        dbRef,
      },
      { status: 500 },
    );
  }

  const activeRef = dbRef || publicRef;

  // Staging / Preview Classification
  const isPreview = vercelEnv === 'preview' || deploymentEnv === 'staging';
  if (isPreview) {
    if (env.RENDER === 'true') {
      const renderEnvironment = env.SMARTEXIT_RENDER_PROJECT_ENVIRONMENT?.trim().toLowerCase();
      const databaseIdentity = getDatabaseIdentity(env);
      const verifiedDatabaseIdentity = env.SMARTEXIT_STAGING_DIAGNOSTICS_DB_IDENTITY?.trim();
      const neonBranchId = env.SMARTEXIT_STAGING_NEON_BRANCH_ID?.trim();
      const isApprovedRenderStaging =
        env.RENDER_SERVICE_ID === STAGING_RENDER_SERVICE_ID &&
        env.RENDER_GIT_BRANCH === STAGING_RENDER_BRANCH &&
        renderEnvironment === 'staging' &&
        databaseIdentity !== null &&
        verifiedDatabaseIdentity === databaseIdentity &&
        (dbRef !== 'neon' || (Boolean(neonBranchId) && neonBranchId !== PRODUCTION_NEON_BRANCH_ID));

      if (!isApprovedRenderStaging) {
        return Response.json(
          {
            ok: false,
            status: 'FAILED_CLOSED',
            label: 'Config Inconsistent (Fail-Closed)',
            error: 'Render Staging service, environment, Neon branch, or database identity is missing or does not match its verified pin.',
          },
          { status: 500 },
        );
      }
    }

    // Staging must NEVER point to Production
    if (activeRef === prodExpectedRef) {
      return Response.json(
        {
          ok: false,
          status: 'FAILED_CLOSED',
          label: 'Config Inconsistent (Fail-Closed)',
          error: 'Preview environment is dangerously targeting Production database!',
        },
        { status: 500 },
      );
    }

    const renderStaging = env.RENDER === 'true';
    return Response.json({
      ok: true,
      status: 'STAGING',
      label: renderStaging ? 'Staging · Singapore' : cloudflareWorker ? 'Staging · Cloudflare' : 'Staging · Preview',
      projectRef: dbRef === 'neon' ? 'neon' : activeRef || stagingExpectedRef,
      relationalDatabase: dbRef === 'neon' ? 'neon' : 'supabase',
      authProjectRef: dbRef === 'neon' ? null : publicRef || stagingExpectedRef,
      authProvider: dbRef === 'neon' ? 'neon-custom-auth' : 'supabase',
      region: renderStaging ? 'ap-southeast-1' : 'provider-managed',
      hosting: renderStaging ? 'Render' : cloudflareWorker ? 'Cloudflare Workers' : (vercelEnv ? 'Vercel Preview' : 'Staging'),
      liveTradingEnabled: false,
    });
  }

  // Production Classification
  const isProduction = vercelEnv === 'production' || deploymentEnv === 'production';
  if (isProduction) {
    // Production should target Production Supabase
    if (activeRef && activeRef !== prodExpectedRef) {
      return Response.json(
        {
          ok: false,
          status: 'FAILED_CLOSED',
          label: 'Config Inconsistent (Fail-Closed)',
          error: `Production environment expected ${prodExpectedRef} but detected ${activeRef}.`,
        },
        { status: 500 },
      );
    }

    return Response.json({
      ok: true,
      status: 'PRODUCTION',
      label: 'Production · Mumbai',
      projectRef: activeRef || prodExpectedRef,
      region: 'ap-south-1',
      hosting: 'Vercel Production',
      liveTradingEnabled: false,
    });
  }

  // Local / Development Environment
  return Response.json({
    ok: true,
    status: 'LOCAL',
    label: 'Development · Local',
    projectRef: activeRef || 'local',
    region: 'local',
    hosting: 'Localhost',
    liveTradingEnabled: false,
  });
}
