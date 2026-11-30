import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { AuthError, requireAdmin } from '../../../../../lib/auth';
import { query } from '../../../../../lib/db';
import { validCsrf } from '../../../../../lib/http';
import { decryptApiKey } from '../../../../../lib/ai/key-encryption';
import { reserveProviderTest } from '../../../../../lib/ai/test-budget';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const noStore = { 'Cache-Control': 'no-store' };

const testSchema = z.object({
  providerId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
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
};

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
      return NextResponse.json({ error: 'providerId required' }, { status: 400, headers: noStore });
    }

    const result = await query<ProviderRow>(
      `SELECT * FROM public.ai_provider_configs WHERE id = $1`,
      [parsed.data.providerId],
    );
    if (!result.rows.length) {
      return NextResponse.json({ error: 'Provider not found' }, { status: 404, headers: noStore });
    }
    const provider = result.rows[0]!;
    const providerOrigins: Record<string, string> = {
      OPENAI: 'https://api.openai.com',
      GROQ: 'https://api.groq.com',
      OPENROUTER: 'https://openrouter.ai',
      DEEPSEEK: 'https://api.deepseek.com',
      GEMINI: 'https://generativelanguage.googleapis.com',
    };
    const base = new URL(provider.api_base_url);
    const configuredOrigins = (process.env.SMARTEXIT_AI_ALLOWED_ORIGINS ?? '').split(',').map((value) => value.trim());
    const fixedOrigin = providerOrigins[provider.provider_type];
    const allowed = fixedOrigin ? base.origin === fixedOrigin : configuredOrigins.includes(base.origin);
    if (!allowed || base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) {
      return NextResponse.json({ ok: false, status: 'ORIGIN_NOT_ALLOWED', message: 'Provider URL is not approved.' }, { status: 422, headers: noStore });
    }

    if (!provider.api_key_encrypted) {
      return NextResponse.json({ ok: false, status: 'NO_KEY', message: 'No API key configured for this provider. Set a key first.' }, { headers: noStore });
    }

    let apiKey: string;
    try {
      apiKey = decryptApiKey(provider.api_key_encrypted);
    } catch {
      return NextResponse.json({ ok: false, status: 'KEY_DECRYPT_FAILED', message: 'Failed to decrypt stored API key.' }, { headers: noStore });
    }

    // Build a minimal test prompt per provider type
    const signal = AbortSignal.timeout(provider.timeout_ms);
    const startMs = Date.now();

    try {
      let testUrl = '';
      let testHeaders: Record<string, string> = {};
      let testBody = '';

      switch (provider.provider_type) {
        case 'OPENAI':
        case 'GROQ':
        case 'OPENROUTER':
        case 'DEEPSEEK':
        case 'CUSTOM':
          testUrl = `${provider.api_base_url.replace(/\/$/, '')}/chat/completions`;
          testHeaders = { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' };
          testBody = JSON.stringify({ model: provider.model_name, messages: [{ role: 'user', content: 'Reply with one word: OK' }], max_tokens: 5 });
          break;
        case 'GEMINI':
          testUrl = `${provider.api_base_url.replace(/\/$/, '')}/models/${encodeURIComponent(provider.model_name)}:generateContent`;
          testHeaders = { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey };
          testBody = JSON.stringify({ contents: [{ parts: [{ text: 'Reply with one word: OK' }] }], generationConfig: { maxOutputTokens: 5 } });
          break;
        case 'OLLAMA':
          testUrl = `${provider.api_base_url.replace(/\/$/, '')}/api/generate`;
          testHeaders = { 'Content-Type': 'application/json' };
          testBody = JSON.stringify({ model: provider.model_name, prompt: 'Reply with one word: OK', stream: false });
          break;
        default:
          return NextResponse.json({ ok: false, status: 'UNSUPPORTED_TYPE', message: `Provider type ${provider.provider_type} test not implemented` }, { headers: noStore });
      }

      const reservedHour = await reserveProviderTest(parsed.data.providerId);
      if (!reservedHour) {
        return NextResponse.json({ ok: false, status: 'BUDGET_UNAVAILABLE', message: 'Provider is disabled or its test spending allowance is unavailable.' }, { status: 429, headers: noStore });
      }
      if (process.env.SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED !== 'true') {
        return NextResponse.json({
          ok: false,
          status: 'EXTERNAL_AI_DISABLED',
          message: 'External AI calls are disabled.',
        }, { status: 403, headers: noStore });
      }

      const resp = await fetch(testUrl, { method: 'POST', headers: testHeaders, body: testBody, signal, redirect: 'error' })
        .catch(() => null);
      const latencyMs = Date.now() - startMs;

      if (!resp?.ok) {
        await resp?.body?.cancel().catch(() => {});
        const reason = resp ? `HTTP ${resp.status}` : 'Provider connection failed';
        await query(
          `UPDATE public.ai_provider_usage SET requests_failed = requests_failed + 1,
             last_error = $3, last_error_at = NOW() WHERE provider_id = $1 AND period_hour = $2`,
          [provider.id, reservedHour, reason],
        );
        return NextResponse.json({ ok: false, status: resp ? 'HTTP_ERROR' : 'CONNECTION_FAILED', message: reason, latencyMs }, { headers: noStore });
      }

      await resp.body?.cancel().catch(() => {});
      await query(
        `UPDATE public.ai_provider_usage SET requests_ok = requests_ok + 1, last_ok_at = NOW()
         WHERE provider_id = $1 AND period_hour = $2`,
        [provider.id, reservedHour],
      );

      return NextResponse.json({ ok: true, status: 'CONNECTED', message: `Connected to ${provider.provider_name} in ${latencyMs}ms`, latencyMs }, { headers: noStore });
    } catch {
      const latencyMs = Date.now() - startMs;
      const errMsg = 'Provider connection failed';
      return NextResponse.json({ ok: false, status: 'CONNECTION_FAILED', message: errMsg, latencyMs }, { headers: noStore });
    }
  } catch (err) {
    if (err instanceof AuthError) return NextResponse.json({ error: 'Admin only' }, { status: 403, headers: noStore });
    console.error('[ai-providers/test POST]', err);
    return NextResponse.json({ error: 'Test failed' }, { status: 500, headers: noStore });
  }
}
