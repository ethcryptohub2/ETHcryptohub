import { NextRequest, NextResponse } from 'next/server';
import { AuthError, requireAdmin } from '../../../../../../lib/auth';
import { query } from '../../../../../../lib/db';
import { decryptApiKey } from '../../../../../../lib/ai/key-encryption';
import { isAllowedProviderEndpoint } from '../../../../../../lib/ai/provider-security';
import { normalizeProviderId, providerIdInputSchema } from '../../../../../../lib/ai/provider-id';
import { discoverProviderModels, type ModelCatalog } from '../../../../../../lib/ai/model-discovery';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const noStore = { 'Cache-Control': 'no-store' };

type ProviderRow = {
  id: number;
  provider_type: string;
  api_base_url: string;
  api_key_encrypted: string;
  api_version: string;
  timeout_ms: number;
  is_free_tier: boolean;
  free_eligibility_verified: boolean;
  monthly_cost_limit_usd: string;
};

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ providerId: string }> },
) {
  try {
    await requireAdmin();
    const params = await context.params;
    const parsed = providerIdInputSchema.safeParse(params.providerId);
    if (!parsed.success) return NextResponse.json({ error: 'Invalid provider ID.' }, { status: 400, headers: noStore });

    const result = await query<ProviderRow>(
      `SELECT id, provider_type, api_base_url, api_key_encrypted, api_version,
              timeout_ms, is_free_tier, free_eligibility_verified, monthly_cost_limit_usd
         FROM public.ai_provider_configs WHERE id = $1`,
      [normalizeProviderId(parsed.data)],
    );
    const provider = result.rows[0];
    if (!provider) return NextResponse.json({ error: 'Provider not found.' }, { status: 404, headers: noStore });
    if (!isAllowedProviderEndpoint(provider.provider_type, provider.api_base_url, process.env.SMARTEXIT_AI_ALLOWED_ORIGINS ?? '')) {
      return NextResponse.json({ error: 'Provider endpoint is not approved.' }, { status: 422, headers: noStore });
    }

    const refresh = request.nextUrl.searchParams.get('refresh') === '1';
    const cacheKey = `ai_model_catalog:${provider.id}`;
    if (!refresh) {
      const cached = await query<{ value_json: ModelCatalog; updated_at: string }>(
        `SELECT value_json, updated_at::text FROM public.app_settings WHERE key = $1`,
        [cacheKey],
      );
      const row = cached.rows[0];
      if (row) {
        const ageMs = Date.now() - Date.parse(row.updated_at);
        if (Number.isFinite(ageMs) && ageMs < 24 * 60 * 60 * 1000) {
          return NextResponse.json({ ok: true, catalog: row.value_json, cached: true }, { headers: noStore });
        }
      }
    }

    let apiKey = '';
    if (provider.provider_type !== 'OLLAMA') {
      if (!provider.api_key_encrypted) {
        return NextResponse.json({
          ok: false,
          catalog: {
            providerType: provider.provider_type,
            models: [],
            discoveredAt: new Date().toISOString(),
            source: 'MANUAL',
            manualReason: 'Saved API key is required for model discovery.',
            warning: null,
          } satisfies ModelCatalog,
        }, { headers: noStore });
      }
      try {
        apiKey = decryptApiKey(provider.api_key_encrypted);
      } catch {
        return NextResponse.json({ ok: false, status: 'KEY_DECRYPT_FAILED', error: 'Failed to decrypt the saved provider key.' }, { status: 422, headers: noStore });
      }
    }

    const freeCompatible = provider.provider_type === 'OLLAMA'
      || (provider.is_free_tier &&
          provider.free_eligibility_verified &&
          Number(provider.monthly_cost_limit_usd) === 0 &&
          process.env.SMARTEXIT_AI_FREE_USE_AUTHORIZED === 'true');
    const catalog = await discoverProviderModels({
      providerType: provider.provider_type,
      apiBaseUrl: provider.api_base_url,
      apiKey,
      apiVersion: provider.api_version,
      timeoutMs: provider.timeout_ms,
      freeCompatible,
    });

    await query(
      `INSERT INTO public.app_settings (key, value_json, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = NOW()`,
      [cacheKey, JSON.stringify(catalog)],
    );
    return NextResponse.json({ ok: true, catalog, cached: false }, { headers: noStore });
  } catch (error) {
    if (error instanceof AuthError) return NextResponse.json({ error: 'Admin only' }, { status: 403, headers: noStore });
    console.error('[ai-provider-model-catalog]', error);
    return NextResponse.json({ error: 'Model catalog could not be loaded.' }, { status: 500, headers: noStore });
  }
}
