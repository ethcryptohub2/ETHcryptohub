import { randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { AuthError, requireAdmin } from '../../../../../lib/auth';
import { query } from '../../../../../lib/db';
import { validCsrf } from '../../../../../lib/http';
import { decryptApiKey } from '../../../../../lib/ai/key-encryption';
import { reserveProviderTest } from '../../../../../lib/ai/test-budget';
import { createProviderTransport } from '../../../../../lib/ai/provider-transport';
import { isAllowedProviderEndpoint } from '../../../../../lib/ai/provider-security';
import { isAiDispatchAllowed } from '../../../../../lib/ai/dispatch-policy';
import { recordAiUsageAttempt } from '../../../../../lib/ai/database-runtime';
import type { ProviderUsage } from '../../../../../lib/ai/provider-transport';
import { ProviderFailure } from '../../../../../lib/ai/gateway';
import { providerIdInputSchema } from '../../../../../lib/ai/provider-id';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const noStore = { 'Cache-Control': 'no-store' };

const testSchema = z.object({
  providerId: providerIdInputSchema,
}).strict();

type ProviderRow = {
  id: number;
  provider_name: string;
  provider_type: string;
  api_base_url: string;
  api_key_encrypted: string;
  model_name: string;
  api_version: string;
  timeout_ms: number;
  enabled: boolean;
  is_free_tier: boolean;
  free_eligibility_verified: boolean;
  daily_token_limit: number;
  max_output_tokens: number;
};

type SettingsRow = {
  emergency_stop: boolean;
  external_calls_enabled: boolean;
  daily_request_limit: number;
  daily_token_limit: number;
  daily_spend_limit_usd: string;
  request_timeout_ms: number;
};

function formatProviderFailureMessage(kind: string, httpStatus?: number): string {
  if (kind === 'TIMEOUT') {
    return 'Request timed out waiting for provider response.';
  }
  if (kind === 'RATE_LIMIT' || httpStatus === 429) {
    return 'Provider rate limit exceeded (HTTP 429). Retry after cooldown.';
  }
  if (kind === 'NETWORK') {
    return 'Network connection to provider endpoint failed.';
  }
  if (kind === 'INVALID_OUTPUT') {
    return 'Provider returned an empty or unexpected response format.';
  }
  if (httpStatus === 400) {
    return 'Provider rejected request (HTTP 400 Bad Request). Verify model name and settings.';
  }
  if (httpStatus === 401) {
    return 'Provider authentication failed (HTTP 401 Unauthorized). Check API key.';
  }
  if (httpStatus === 403) {
    return 'Provider access denied (HTTP 403 Forbidden). Check API key permissions or billing.';
  }
  if (httpStatus === 404) {
    return 'Provider endpoint or model not found (HTTP 404). Check API Base URL and model name.';
  }
  if (typeof httpStatus === 'number' && httpStatus >= 400) {
    return `Provider returned HTTP ${httpStatus}.`;
  }
  return 'Provider response was unavailable or invalid.';
}

/** POST /api/admin/ai-providers/test — test connectivity to a configured AI provider */
export async function POST(request: NextRequest) {
  try {
    await requireAdmin();
    if (!await validCsrf(request)) {
      return NextResponse.json({ error: 'Invalid CSRF' }, { status: 403, headers: noStore });
    }

    if (process.env.SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED !== 'true') {
      return NextResponse.json({
        ok: false,
        status: 'EXTERNAL_AI_DISABLED',
        message: 'External AI calls are disabled.'
      }, { status: 403, headers: noStore });
    }

    const body = await request.json() as unknown;
    const parsed = testSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({
        error: 'Invalid providerId',
        issues: parsed.error.flatten(),
      }, { status: 400, headers: noStore });
    }

    const result = await query<ProviderRow>(
      `SELECT * FROM public.ai_provider_configs WHERE id = $1`,
      [parsed.data.providerId],
    );
    if (!result.rows.length) {
      return NextResponse.json({ error: 'Provider not found' }, { status: 404, headers: noStore });
    }
    const provider = result.rows[0]!;
    if (!provider.enabled) {
      return NextResponse.json(
        { ok: false, status: 'PROVIDER_DISABLED', message: 'Enable the provider before testing it.' },
        { status: 409, headers: noStore },
      );
    }
    if (!isAllowedProviderEndpoint(
      provider.provider_type,
      provider.api_base_url,
      process.env.SMARTEXIT_AI_ALLOWED_ORIGINS ?? '',
    )) {
      return NextResponse.json({ ok: false, status: 'ORIGIN_NOT_ALLOWED', message: 'Provider URL is not approved.' }, { status: 422, headers: noStore });
    }

    if (!provider.api_key_encrypted && provider.provider_type !== 'OLLAMA') {
      return NextResponse.json({ ok: false, status: 'NO_KEY', message: 'No API key configured for this provider. Set a key first.' }, { headers: noStore });
    }

    const controlsResult = await query<SettingsRow>(
      `SELECT emergency_stop, external_calls_enabled,
              daily_request_limit, daily_token_limit,
              daily_spend_limit_usd, request_timeout_ms
         FROM public.ai_supervisor_settings
        WHERE singleton_id = TRUE`,
    );
    const controls = controlsResult.rows[0] ?? null;
    const rawCost = process.env.SMARTEXIT_AI_TEST_MAX_COST_USD ?? '';
    const cost = /^\d{1,4}\.\d{4}$/.test(rawCost) ? Number(rawCost) : NaN;
    if (!isAiDispatchAllowed({
      settings: controls,
      environmentEnabled:
        process.env.SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED === 'true',
      estimatedRequestCostUsd: cost,
      freeEligibilityVerified:
        provider.is_free_tier && provider.free_eligibility_verified,
      freeUseAuthorized:
        process.env.SMARTEXIT_AI_FREE_USE_AUTHORIZED === 'true',
    })) {
      return NextResponse.json(
        { ok: false, status: 'DISPATCH_BLOCKED', message: 'Global emergency, budget, eligibility, or deployment gates block external requests.' },
        { status: 403, headers: noStore },
      );
    }

    const signal = AbortSignal.timeout(Math.min(
      provider.timeout_ms,
      controls?.request_timeout_ms ?? provider.timeout_ms,
    ));
    const startMs = Date.now();
    let reservedHour: Date | null = null;
    const requestId = randomUUID();
    const usageCapture: { value: ProviderUsage | null } = { value: null };
    const estimatedCostUsd = Number.isFinite(cost)
      ? cost.toFixed(8)
      : '0.00000000';

    try {
      let apiKey = '';
      if (provider.api_key_encrypted) {
        try {
          apiKey = decryptApiKey(provider.api_key_encrypted);
        } catch {
          return NextResponse.json({ ok: false, status: 'KEY_DECRYPT_FAILED', message: 'Failed to decrypt stored API key.' }, { headers: noStore });
        }
      }

      if (process.env.SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED !== 'true') {
        return NextResponse.json({
          ok: false,
          status: 'EXTERNAL_AI_DISABLED',
          message: 'External AI calls are disabled.',
        }, { status: 403, headers: noStore });
      }

      const testMaxOutputTokens = provider.provider_type === 'OPENAI' || provider.provider_type === 'XAI'
        ? Math.max(16, Math.min(provider.max_output_tokens, 32))
        : Math.min(provider.max_output_tokens, 16);

      const requestProvider = createProviderTransport({
        type: provider.provider_type,
        baseUrl: provider.api_base_url,
        apiKey,
        model: provider.model_name,
        apiVersion: provider.api_version,
        maxOutputTokens: testMaxOutputTokens,
        allowedOrigins: process.env.SMARTEXIT_AI_ALLOWED_ORIGINS ?? '',
      }, {
        enabled: () =>
          process.env.SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED === 'true',
        onUsage: usage => { usageCapture.value = usage; },
      });

      reservedHour = await reserveProviderTest(parsed.data.providerId);
      if (!reservedHour) {
        return NextResponse.json({ ok: false, status: 'BUDGET_UNAVAILABLE', message: 'Provider or global request, token, or spending allowance is unavailable.' }, { status: 429, headers: noStore });
      }
      const dispatch = await query<{
        emergency_stop: boolean;
        external_calls_enabled: boolean;
        enabled: boolean;
      }>(
        `SELECT s.emergency_stop, s.external_calls_enabled, p.enabled
           FROM public.ai_supervisor_settings s
           JOIN public.ai_provider_configs p
             ON p.id = $1
          WHERE s.singleton_id = TRUE`,
        [provider.id],
      );
      const dispatchSettings = dispatch.rows[0];
      if (!dispatchSettings || dispatchSettings.emergency_stop ||
          !dispatchSettings.external_calls_enabled ||
          !dispatchSettings.enabled ||
          process.env.SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED !== 'true') {
        throw new ProviderFailure('PROVIDER');
      }
      await requestProvider(
        'Reply with a short connection confirmation.',
        provider.model_name,
        signal,
      );
      const latencyMs = Date.now() - startMs;
      try {
        await recordAiUsageAttempt({
          requestId,
          providerId: provider.id,
          attemptNumber: 1,
          agentRole: 'SYSTEM_HEALTH',
          executionMode: 'SINGLE_PROVIDER',
          status: 'SUCCESS',
          inputTokens: usageCapture.value?.inputTokens ?? null,
          outputTokens: usageCapture.value?.outputTokens ?? null,
          estimatedCostUsd,
          reportedCostUsd: usageCapture.value?.reportedCostUsd ?? null,
          responseMs: Math.max(0, latencyMs),
          failover: false,
          errorCode: null,
        });
      } catch (loggingError) {
        console.error('[ai-provider-test usage event]', loggingError);
      }

      return NextResponse.json({ ok: true, status: 'CONNECTED', message: `Connected to ${provider.provider_name} in ${latencyMs}ms`, latencyMs }, { headers: noStore });
    } catch (error) {
      const latencyMs = Date.now() - startMs;
      const status = error instanceof Error && 'kind' in error
        ? String(error.kind)
        : 'CONNECTION_FAILED';
      const httpStatus = error instanceof ProviderFailure ? error.httpStatus : undefined;
      if (reservedHour) {
        try {
          await recordAiUsageAttempt({
            requestId,
            providerId: provider.id,
            attemptNumber: 1,
            agentRole: 'SYSTEM_HEALTH',
            executionMode: 'SINGLE_PROVIDER',
            status: status === 'RATE_LIMIT'
              ? 'RATE_LIMITED'
              : 'FAILURE',
            inputTokens: usageCapture.value?.inputTokens ?? null,
            outputTokens: usageCapture.value?.outputTokens ?? null,
            estimatedCostUsd,
            reportedCostUsd: usageCapture.value?.reportedCostUsd ?? null,
            responseMs: Math.max(0, latencyMs),
            failover: false,
            errorCode: (httpStatus ? `${status}_${httpStatus}` : status).slice(0, 40),
          });
        } catch (loggingError) {
          console.error('[ai-provider-test usage event]', loggingError);
        }
      }
      return NextResponse.json(
        {
          ok: false,
          status,
          ...(httpStatus ? { httpStatus } : {}),
          message: formatProviderFailureMessage(status, httpStatus),
          latencyMs,
        },
        { headers: noStore },
      );
    }
  } catch (err) {
    if (err instanceof AuthError) return NextResponse.json({ error: 'Admin only' }, { status: 403, headers: noStore });
    console.error('[ai-providers/test POST]', err);
    return NextResponse.json({ error: 'Test failed' }, { status: 500, headers: noStore });
  }
}
