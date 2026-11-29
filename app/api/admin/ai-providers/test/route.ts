import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { AuthError, requireAdmin } from '../../../../../lib/auth';
import { query } from '../../../../../lib/db';
import { validCsrf } from '../../../../../lib/http';
import { decryptApiKey } from '../../../../../lib/ai/key-encryption';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const noStore = { 'Cache-Control': 'no-store' };

const testSchema = z.object({
  providerId: z.number().int().positive(),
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
          testUrl = `${provider.api_base_url.replace(/\/$/, '')}/models/${provider.model_name}:generateContent?key=${apiKey}`;
          testHeaders = { 'Content-Type': 'application/json' };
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

      const resp = await fetch(testUrl, { method: 'POST', headers: testHeaders, body: testBody, signal });
      const latencyMs = Date.now() - startMs;

      if (!resp.ok) {
        const errText = await resp.text().catch(() => resp.statusText);
        // Update last_error in usage
        await query(
          `INSERT INTO public.ai_provider_usage (provider_id, period_hour, requests_total, requests_failed, last_error, last_error_at)
           VALUES ($1, date_trunc('hour', NOW()), 1, 1, $2, NOW())
           ON CONFLICT (provider_id, period_hour) DO UPDATE SET
             requests_total = public.ai_provider_usage.requests_total + 1,
             requests_failed = public.ai_provider_usage.requests_failed + 1,
             last_error = $2, last_error_at = NOW()`,
          [provider.id, `HTTP ${resp.status}: ${errText.slice(0, 200)}`],
        );
        return NextResponse.json({ ok: false, status: 'HTTP_ERROR', httpStatus: resp.status, message: `Provider returned HTTP ${resp.status}`, latencyMs }, { headers: noStore });
      }

      // Record success
      await query(
        `INSERT INTO public.ai_provider_usage (provider_id, period_hour, requests_total, requests_ok, last_ok_at)
         VALUES ($1, date_trunc('hour', NOW()), 1, 1, NOW())
         ON CONFLICT (provider_id, period_hour) DO UPDATE SET
           requests_total = public.ai_provider_usage.requests_total + 1,
           requests_ok = public.ai_provider_usage.requests_ok + 1,
           last_ok_at = NOW()`,
        [provider.id],
      );

      return NextResponse.json({ ok: true, status: 'CONNECTED', message: `Connected to ${provider.provider_name} in ${latencyMs}ms`, latencyMs }, { headers: noStore });
    } catch (fetchErr) {
      const latencyMs = Date.now() - startMs;
      const errMsg = fetchErr instanceof Error ? fetchErr.message : 'Connection failed';
      await query(
        `INSERT INTO public.ai_provider_usage (provider_id, period_hour, requests_total, requests_failed, last_error, last_error_at)
         VALUES ($1, date_trunc('hour', NOW()), 1, 1, $2, NOW())
         ON CONFLICT (provider_id, period_hour) DO UPDATE SET
           requests_total = public.ai_provider_usage.requests_total + 1,
           requests_failed = public.ai_provider_usage.requests_failed + 1,
           last_error = $2, last_error_at = NOW()`,
        [provider.id, errMsg.slice(0, 200)],
      ).catch(() => {});
      return NextResponse.json({ ok: false, status: 'CONNECTION_FAILED', message: errMsg, latencyMs }, { headers: noStore });
    }
  } catch (err) {
    if (err instanceof AuthError) return NextResponse.json({ error: 'Admin only' }, { status: 403, headers: noStore });
    console.error('[ai-providers/test POST]', err);
    return NextResponse.json({ error: 'Test failed' }, { status: 500, headers: noStore });
  }
}
