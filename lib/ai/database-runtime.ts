import { createHash, randomUUID } from 'node:crypto';
import { runtimeCostMicros } from './runtime-cost';
import {
  ProviderFailure,
  type GatewayProviderState,
  type Provider,
} from './gateway';
import { createBudgetedAdvisoryRuntime } from './runtime-admission';
import { isAiDispatchAllowed } from './dispatch-policy';
import { reserveProviderRuntime } from './test-budget';
import * as db from '../db';
const query = db.authQuery ?? db.query;

type ExecutionMode =
  | 'SINGLE_PROVIDER'
  | 'AUTOMATIC_FAILOVER'
  | 'MULTI_AI_CONSENSUS';

export function externalAiEnabled(): boolean {
  return process.env.SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED === 'true';
}

export function resolveRuntimeMaxCostRaw(options?: {
  dailySpendLimitUsd?: number | string | null;
}): string {
  const configured = process.env.SMARTEXIT_AI_RUNTIME_MAX_COST_USD?.trim() ?? '';
  if (configured === '0.0000') {
    return '0.0000';
  }
  const spendLimitRaw = options?.dailySpendLimitUsd;
  const spendLimitAllowed =
    spendLimitRaw === undefined || spendLimitRaw === null
      ? true
      : Number.isFinite(Number(spendLimitRaw)) && Number(spendLimitRaw) > 0;

  if (spendLimitAllowed && process.env.SMARTEXIT_AI_PAID_CALLS_AUTHORIZED === 'true') {
    if (configured) {
      return configured;
    }
    const testCap = process.env.SMARTEXIT_AI_TEST_MAX_COST_USD?.trim() ?? '';
    return testCap && testCap !== '0.0000' ? testCap : '0.0100';
  }
  if (process.env.SMARTEXIT_AI_FREE_USE_AUTHORIZED === 'true') {
    return '0.0000';
  }
  return '';
}

function formatMicrosAsCostRaw(micros: number): string {
  return (micros / 1_000_000).toFixed(4);
}

export async function recordAiUsageAttempt(input: {
  requestId: string;
  providerId: number;
  attemptNumber: number;
  agentRole: string;
  executionMode: ExecutionMode;
  status: 'SUCCESS' | 'FAILURE' | 'RATE_LIMITED' | 'CACHE_HIT';
  inputTokens: number | null;
  outputTokens: number | null;
  estimatedCostUsd: string;
  reportedCostUsd: string | null;
  responseMs: number;
  failover: boolean;
  errorCode: string | null;
}) {
  await query(
    `INSERT INTO public.ai_provider_usage_events
       (request_id, provider_id, attempt_number, agent_role,
        execution_mode, status, input_tokens, output_tokens,
        estimated_cost_usd, reported_cost_usd, response_ms,
        failover, rate_limited, sanitized_error_code)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
    [
      input.requestId,
      input.providerId,
      input.attemptNumber,
      input.agentRole,
      input.executionMode,
      input.status,
      input.inputTokens,
      input.outputTokens,
      input.estimatedCostUsd,
      input.reportedCostUsd,
      input.responseMs,
      input.failover,
      input.status === 'RATE_LIMITED',
      input.errorCode,
    ],
  );
  if (input.status !== 'CACHE_HIT') {
    await query(
      `INSERT INTO public.ai_provider_usage
         (provider_id, period_hour, requests_total, requests_ok, requests_failed,
          last_ok_at, last_error, last_error_at)
       VALUES (
         $1,
         date_trunc('hour', NOW(), 'UTC'),
         0,
         $2,
         $3,
         CASE WHEN $2 = 1 THEN NOW() ELSE NULL END,
         CASE WHEN $3 = 1 THEN $4 ELSE NULL END,
         CASE WHEN $3 = 1 THEN NOW() ELSE NULL END
       )
       ON CONFLICT (provider_id, period_hour) DO UPDATE SET
         requests_ok = ai_provider_usage.requests_ok + $2,
         requests_failed = ai_provider_usage.requests_failed + $3,
         last_ok_at = CASE WHEN $2 = 1 THEN NOW() ELSE ai_provider_usage.last_ok_at END,
         last_error = CASE WHEN $3 = 1 THEN $4 ELSE ai_provider_usage.last_error END,
         last_error_at = CASE WHEN $3 = 1 THEN NOW() ELSE ai_provider_usage.last_error_at END`,
      [
        input.providerId,
        input.status === 'SUCCESS' ? 1 : 0,
        input.status === 'FAILURE' || input.status === 'RATE_LIMITED' ? 1 : 0,
        input.errorCode,
      ],
    );
  }
}

export function createDatabaseBackedAdvisoryRuntime(
  providers: readonly Provider[],
  context: {
    agentRole?: string;
    executionMode?: ExecutionMode;
    dailySpendLimitUsd?: number | string | null;
    sharedStates?: Map<string, GatewayProviderState>;
  } = {},
) {
  const rawCost = resolveRuntimeMaxCostRaw({
    dailySpendLimitUsd: context.dailySpendLimitUsd,
  });
  const freeAuthorized = process.env.SMARTEXIT_AI_FREE_USE_AUTHORIZED === 'true';
  const paidAuthorized = process.env.SMARTEXIT_AI_PAID_CALLS_AUTHORIZED === 'true';
  const expectedPaidCost = paidAuthorized && rawCost !== '0.0000'
    ? runtimeCostMicros(rawCost)
    : null;

  const hasValidProviderCosts = providers.every((p) => {
    if (p.requestCostMicros === 0) {
      return p.freeEligibilityVerified === true && freeAuthorized;
    }
    return expectedPaidCost !== null && p.requestCostMicros === expectedPaidCost;
  });

  if (!hasValidProviderCosts) {
    throw new Error('Runtime cost reservation mismatch.');
  }

  const instrumented = providers.map((provider, index) => ({
    ...provider,
    request: async (
      input: string,
      model: string,
      signal: AbortSignal,
    ) => {
      const requestId = randomUUID();
      const startedAt = Date.now();
      let status: 'SUCCESS' | 'FAILURE' | 'RATE_LIMITED' = 'FAILURE';
      let errorCode: string | null = null;
      let usage: ReturnType<NonNullable<Provider['consumeUsage']>> = null;
      const requestKey = createHash('sha256')
        .update([
          context.agentRole ?? 'SYSTEM_HEALTH',
          provider.configurationId ?? provider.id,
          model,
          input,
        ].join('\0'))
        .digest('hex');
      const cachedResponse = cachedResponses.get(requestKey);
      if (cachedResponse !== undefined) {
        cachedResponses.delete(requestKey);
        cacheTtls.delete(requestKey);
        status = 'SUCCESS';
        const configurationId = provider.configurationId;
        if (configurationId !== undefined) {
          try {
            await recordAiUsageAttempt({
              requestId,
              providerId: configurationId,
              attemptNumber: 1,
              agentRole: context.agentRole ?? 'SYSTEM_HEALTH',
              executionMode: context.executionMode ?? 'AUTOMATIC_FAILOVER',
              status: 'CACHE_HIT',
              inputTokens: null,
              outputTokens: null,
              estimatedCostUsd: '0.00000000',
              reportedCostUsd: null,
              responseMs: Math.max(0, Date.now() - startedAt),
              failover: index > 0,
              errorCode: null,
            });
          } catch (loggingError) {
            console.error('[ai-usage-event insert]', loggingError);
          }
        }
        return cachedResponse;
      }

      const claimId = requestClaims.get(requestKey);
      try {
        const dispatch = await query<{
          emergency_stop: boolean;
          external_calls_enabled: boolean;
        }>(
          `SELECT s.emergency_stop, s.external_calls_enabled
             FROM public.ai_supervisor_settings s
             JOIN public.ai_provider_configs p
               ON p.id = $1 AND p.enabled = TRUE
            WHERE s.singleton_id = TRUE`,
          [provider.configurationId],
        );
        const control = dispatch.rows[0];
        if (!externalAiEnabled() || !control ||
            control.emergency_stop || !control.external_calls_enabled) {
          throw new ProviderFailure('PROVIDER');
        }
        const response = await provider.request(input, model, signal);
        status = 'SUCCESS';
        usage = provider.consumeUsage?.() ?? null;
        if (typeof response === 'string' && response.length <= 8192) {
          const ttl = cacheTtls.get(requestKey) ?? 0;
          if (ttl > 0) {
            try {
              await query(
                `DELETE FROM public.ai_response_cache
                  WHERE expires_at <= NOW()`,
              );
              await query(
                `INSERT INTO public.ai_response_cache
                   (cache_key, provider_id, model_name, response_text, expires_at)
                 VALUES ($1,$2,$3,$4,NOW() + ($5::int * INTERVAL '1 second'))
                 ON CONFLICT (cache_key) DO UPDATE SET
                   provider_id = EXCLUDED.provider_id,
                   model_name = EXCLUDED.model_name,
                   response_text = EXCLUDED.response_text,
                   created_at = NOW(),
                   expires_at = EXCLUDED.expires_at`,
                [requestKey, provider.configurationId, model, response, ttl],
              );
            } catch (cacheError) {
              console.error('[ai-response-cache write]', cacheError);
            }
          }
        }
        return response;
      } catch (error) {
        if (error instanceof ProviderFailure) {
          errorCode = error.kind;
          if (error.kind === 'RATE_LIMIT') status = 'RATE_LIMITED';
        } else {
          errorCode = 'PROVIDER';
        }
        throw error;
      } finally {
        const configurationId = provider.configurationId;
        if (claimId) {
          try {
            await query(
              `UPDATE public.ai_request_claims
                  SET status = $2::varchar,
                      finished_at = NOW(),
                      expires_at = CASE
                        WHEN $2::text = 'COMPLETED'
                          THEN NOW() + INTERVAL '5 minutes'
                        ELSE NOW()
                      END
                WHERE request_key = $1 AND request_id = $3`,
              [requestKey, status === 'SUCCESS' ? 'COMPLETED' : 'FAILED', claimId],
            );
          } catch (claimError) {
            console.error('[ai-request-claim update]', claimError);
          } finally {
            requestClaims.delete(requestKey);
            cacheTtls.delete(requestKey);
          }
        }
        if (configurationId !== undefined) {
          try {
            await recordAiUsageAttempt({
              requestId,
              providerId: configurationId,
              attemptNumber: 1,
              agentRole: context.agentRole ?? 'SYSTEM_HEALTH',
              executionMode: context.executionMode ?? 'AUTOMATIC_FAILOVER',
              status,
              inputTokens: usage?.inputTokens ?? null,
              outputTokens: usage?.outputTokens ?? null,
              estimatedCostUsd:
                (provider.requestCostMicros / 1_000_000).toFixed(8),
              reportedCostUsd: usage?.reportedCostUsd ?? null,
              responseMs: Math.max(0, Date.now() - startedAt),
              failover: index > 0,
              errorCode,
            });
          } catch (loggingError) {
            console.error('[ai-usage-event insert]', loggingError);
          }
        }
      }
    },
  }));

  const cachedResponses = new Map<string, string>();
  const requestClaims = new Map<string, string>();
  const cacheTtls = new Map<string, number>();

  return createBudgetedAdvisoryRuntime(instrumented, {
    enabled: externalAiEnabled,
    sharedStates: context.sharedStates,
    reserve: async (configurationId, input) => {
      if (!externalAiEnabled() ||
          resolveRuntimeMaxCostRaw({
            dailySpendLimitUsd: context.dailySpendLimitUsd,
          }) !== rawCost) {
        return false;
      }

      const provider = providers.find(
        candidate => candidate.configurationId === configurationId,
      );
      if (!provider) return false;
      const providerCostRaw = provider.requestCostMicros === 0
        ? '0.0000'
        : formatMicrosAsCostRaw(provider.requestCostMicros);
      const requestKey = createHash('sha256')
        .update([
          context.agentRole ?? 'SYSTEM_HEALTH',
          provider.configurationId ?? provider.id,
          provider.model,
          input,
        ].join('\0'))
        .digest('hex');
      const controls = await query<{
        emergency_stop: boolean;
        external_calls_enabled: boolean;
        daily_request_limit: number;
        daily_token_limit: number;
        daily_spend_limit_usd: string;
        response_cache_ttl_seconds: number;
      }>(
        `SELECT emergency_stop, external_calls_enabled,
                daily_request_limit, daily_token_limit,
                daily_spend_limit_usd, response_cache_ttl_seconds
           FROM public.ai_supervisor_settings
          WHERE singleton_id = TRUE`,
      );
      const settings = controls.rows[0];
      if (!settings || settings.emergency_stop ||
          !settings.external_calls_enabled ||
          settings.daily_request_limit < 1 ||
          settings.daily_token_limit < 1) return false;

      const runtimeCapRaw = resolveRuntimeMaxCostRaw({
        dailySpendLimitUsd: settings.daily_spend_limit_usd,
      });
      if (
        !isAiDispatchAllowed({
          settings,
          environmentEnabled: externalAiEnabled(),
          estimatedRequestCostUsd: provider.requestCostMicros / 1_000_000,
          freeEligibilityVerified: provider.freeEligibilityVerified === true,
          freeUseAuthorized: process.env.SMARTEXIT_AI_FREE_USE_AUTHORIZED === 'true',
          paidCallsAuthorized:
            runtimeCapRaw !== '0.0000' &&
            process.env.SMARTEXIT_AI_PAID_CALLS_AUTHORIZED === 'true',
        })
      ) {
        return false;
      }

      if (settings.response_cache_ttl_seconds > 0) {
        const cached = await query<{ response_text: string }>(
          `SELECT response_text FROM public.ai_response_cache
            WHERE cache_key = $1 AND expires_at > NOW()`,
          [requestKey],
        );
        if (cached.rows[0]) {
          cachedResponses.set(requestKey, cached.rows[0].response_text);
          cacheTtls.set(
            requestKey,
            settings.response_cache_ttl_seconds,
          );
          return true;
        }
      }

      const claimId = randomUUID();
      const claim = await query<{ request_id: string }>(
        `INSERT INTO public.ai_request_claims
           (request_key, request_id, status, claimed_at, expires_at)
         VALUES ($1,$2,'IN_PROGRESS',NOW(),NOW() + INTERVAL '2 minutes')
         ON CONFLICT (request_key) DO UPDATE SET
           request_id = EXCLUDED.request_id,
           status = 'IN_PROGRESS',
           claimed_at = NOW(),
           expires_at = EXCLUDED.expires_at,
           finished_at = NULL
         WHERE ai_request_claims.status = 'FAILED'
            OR ai_request_claims.expires_at <= NOW()
         RETURNING request_id`,
        [requestKey, claimId],
      );
      if (!claim.rows[0]) return false;
      requestClaims.set(requestKey, claimId);
      cacheTtls.set(requestKey, settings.response_cache_ttl_seconds);

      const reservation = await reserveProviderRuntime(configurationId, providerCostRaw);

      if (!reservation || !externalAiEnabled()) {
        await query(
          `UPDATE public.ai_request_claims
              SET status = 'FAILED', finished_at = NOW(), expires_at = NOW()
            WHERE request_key = $1 AND request_id = $2`,
          [requestKey, claimId],
        );
        requestClaims.delete(requestKey);
        cacheTtls.delete(requestKey);
        return false;
      }
      return true;
    },
  });
}