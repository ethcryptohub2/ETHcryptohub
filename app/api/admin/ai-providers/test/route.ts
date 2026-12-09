import { randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { AuthError, requireAdmin } from '../../../../../lib/auth';
import { query } from '../../../../../lib/db';
import { validCsrf } from '../../../../../lib/http';
import { decryptApiKey } from '../../../../../lib/ai/key-encryption';
import { reserveProviderTestWithReason } from '../../../../../lib/ai/test-budget';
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
  monthly_cost_limit_usd: string;
};

type SettingsRow = {
  emergency_stop: boolean;
  external_calls_enabled: boolean;
  daily_request_limit: number;
  daily_token_limit: number;
  daily_spend_limit_usd: string;
  request_timeout_ms: number;
};

function formatProviderFailureMessage(
  kind: string,
  httpStatus?: number,
  detail?: string,
  retryAfterMs?: number,
): string {
  const suffix = detail ? ` (${detail})` : '';
  if (kind === 'TIMEOUT') {
    return 'Request timed out waiting for provider response.';
  }
  if (kind === 'RATE_LIMIT' || httpStatus === 429) {
    const retryNote = retryAfterMs && retryAfterMs > 0
      ? `Retry after ~${Math.ceil(retryAfterMs / 1000)}s.`
      : 'Retry after cooldown.';
    return `Provider rate limit exceeded (HTTP 429). ${retryNote}${suffix}`;
  }
  if (kind === 'CREDITS_EXHAUSTED' || httpStatus === 402) {
    return `Provider credits are exhausted (HTTP 402). The provider is paused for cooldown; check its available balance before retrying.${suffix}`;
  }
  if (kind === 'QUOTA_EXCEEDED') {
    return `Provider quota or billing limit reached. The provider is paused for cooldown; check plan quota and billing before retrying.${suffix}`;
  }
  if (kind === 'REGIONAL_RESTRICTION') {
    return `Provider rejected requests from this server region. A different egress region or provider is required; the restriction is not bypassed.${suffix}`;
  }
  if (kind === 'MODEL_ACCESS') {
    return `Provider denied access to the configured model. Check model name, permissions, or plan eligibility.${suffix}`;
  }
  if (kind === 'AUTHENTICATION' || httpStatus === 401) {
    return `Provider authentication failed (HTTP 401 Unauthorized). Check API key.${suffix}`;
  }
  if (kind === 'ACCESS_DENIED' || httpStatus === 403) {
    return `Provider access denied (HTTP 403 Forbidden). Check model permissions, account policy, or billing.${suffix}`;
  }
  if (kind === 'NETWORK') {
    return 'Network connection to provider endpoint failed.';
  }
  if (kind === 'INVALID_OUTPUT') {
    return 'Provider returned an empty or unexpected response format.';
  }
  if (httpStatus === 400) {
    return `Provider rejected request (HTTP 400 Bad Request).${detail ? ` ${detail}` : ' Verify model name and settings.'}`;
  }
  if (httpStatus === 404) {
    return `Provider endpoint or model not found (HTTP 404). Check API Base URL and model name.${suffix}`;
  }
  if (typeof httpStatus === 'number' && httpStatus >= 400) {
    return `Provider returned HTTP ${httpStatus}.${suffix}`;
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
    if (!provider.model_name.trim()) {
      return NextResponse.json(
        { ok: false, status: 'NOT_CONFIGURED', message: 'Model ID is blank. Edit the provider and enter a supported model ID.' },
        { status: 400, headers: noStore },
      );
    }

    const controlsResult = await query<SettingsRow>(
      `SELECT emergency_stop, external_calls_enabled,
              daily_request_limit, daily_token_limit,
              daily_spend_limit_usd, request_timeout_ms
         FROM public.ai_supervisor_settings
        WHERE singleton_id = TRUE`,
    );
    const controls = controlsResult.rows[0] ?? null;
    const hasZeroMonthlyCap =
      provider.monthly_cost_limit_usd !== '' &&
      provider.monthly_cost_limit_usd !== null &&
      provider.monthly_cost_limit_usd !== undefined &&
      Number(provider.monthly_cost_limit_usd) === 0;
    const freeVerified = provider.provider_type === 'OLLAMA'
      || (provider.is_free_tier && provider.free_eligibility_verified && hasZeroMonthlyCap);
    const effectiveCostRaw = freeVerified
      ? '0.0000'
      : (process.env.SMARTEXIT_AI_TEST_MAX_COST_USD ?? '0.0100');
    const cost = /^\d{1,4}\.\d{4}$/.test(effectiveCostRaw) ? Number(effectiveCostRaw) : NaN;
    if (!isAiDispatchAllowed({
      settings: controls,
      environmentEnabled:
        process.env.SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED === 'true',
      estimatedRequestCostUsd: cost,
      freeEligibilityVerified: freeVerified,
      freeUseAuthorized:
        process.env.SMARTEXIT_AI_FREE_USE_AUTHORIZED === 'true',
      paidCallsAuthorized:
        process.env.SMARTEXIT_AI_PAID_CALLS_AUTHORIZED === 'true',
    })) {
      const reason = !controls || controls.emergency_stop
        ? 'Emergency Stop is active in Global AI Controls. Uncheck Emergency Stop and Save & Apply to test.'
        : !controls.external_calls_enabled
          ? 'External provider calls are disabled in Global AI Controls. Enable them and Save & Apply.'
          : controls.daily_request_limit < 1 || controls.daily_token_limit < 1
            ? 'Global AI Controls daily request or token limit is 0 (0 blocks all requests).'
            : cost === 0
              ? 'Provider requires verified zero-cost free eligibility and server free-use authorization.'
              : process.env.SMARTEXIT_AI_PAID_CALLS_AUTHORIZED !== 'true'
                ? 'Paid API usage is blocked until owner approval. Configure a zero-cost free-verified provider or authorize paid usage.'
                : 'Global daily spend limit blocks this test request.';
      return NextResponse.json(
        { ok: false, status: 'DISPATCH_BLOCKED', message: reason },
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

      const testMaxOutputTokens =
        provider.provider_type === 'OPENAI' ||
        provider.provider_type === 'XAI' ||
        provider.provider_type === 'GEMINI' ||
        provider.provider_type === 'OPENROUTER'
          ? Math.max(16, Math.min(provider.max_output_tokens, 128))
          : Math.min(provider.max_output_tokens, 32);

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

      const reservation = await reserveProviderTestWithReason(parsed.data.providerId, effectiveCostRaw);
      if (!reservation.ok) {
        return NextResponse.json(
          { ok: false, status: reservation.status, message: reservation.message },
          { status: reservation.httpStatus, headers: noStore },
        );
      }
      reservedHour = reservation.periodHour;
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
      const responseText = await requestProvider(
        'Reply with a short connection confirmation.',
        provider.model_name,
        signal,
      );
      const latencyMs = Date.now() - startMs;
      const testedAt = new Date().toISOString();
      const responsePreview = String(responseText ?? '').replace(/\s+/g, ' ').trim().slice(0, 140);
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

      return NextResponse.json({
        ok: true,
        status: 'CONNECTED',
        message: `Connected to ${provider.provider_name} (${provider.model_name}) in ${latencyMs}ms`,
        model: provider.model_name,
        responsePreview,
        latencyMs,
        tokenUsage: {
          inputTokens: usageCapture.value?.inputTokens ?? null,
          outputTokens: usageCapture.value?.outputTokens ?? null,
        },
        testedAt,
      }, { headers: noStore });
    } catch (error) {
      const latencyMs = Date.now() - startMs;
      const testedAt = new Date().toISOString();
      const status = error instanceof Error && 'kind' in error
        ? String(error.kind)
        : 'CONNECTION_FAILED';
      const httpStatus = error instanceof ProviderFailure ? error.httpStatus : undefined;
      const detail = error instanceof ProviderFailure ? error.detail : undefined;
      const retryAfterMs = error instanceof ProviderFailure ? error.retryAfterMs : undefined;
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
          ...(detail ? { detail } : {}),
          message: formatProviderFailureMessage(status, httpStatus, detail, retryAfterMs),
          latencyMs,
          testedAt,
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
