import dns from 'node:dns/promises';
import https from 'node:https';
import { NextResponse } from 'next/server';
import { AuthError, requireAdmin } from '../../../../../lib/auth';
import { query } from '../../../../../lib/db';
import { decryptApiKey } from '../../../../../lib/ai/key-encryption';
import { resolveRuntimeMaxCostRaw } from '../../../../../lib/ai/database-runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const noStore = { 'Cache-Control': 'no-store' };

type ProbeResult = {
  family: 'ipv4' | 'ipv6' | 'default';
  ok: boolean;
  httpStatus: number | null;
  modelCount: number | null;
  error: string | null;
  remoteAddress?: string | null;
};

function sanitizeMessage(raw: string): string {
  return raw
    .replace(/(?:api[_ -]?key|token|secret|bearer|authorization)[^\s,.;:"]*/gi, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
}

async function fetchIp(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, {
      method: 'GET',
      signal: AbortSignal.timeout(5000),
      cache: 'no-store',
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { ip?: unknown };
    return typeof data.ip === 'string' ? data.ip : null;
  } catch {
    return null;
  }
}

function probeGeminiModels(
  path: string,
  apiKey: string,
  family: 4 | 6 | undefined,
): Promise<ProbeResult> {
  return new Promise((resolve) => {
    const label: ProbeResult['family'] = family === 4 ? 'ipv4' : family === 6 ? 'ipv6' : 'default';
    let settled = false;
    const done = (result: ProbeResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const req = https.request(
      {
        hostname: 'generativelanguage.googleapis.com',
        port: 443,
        path,
        method: 'GET',
        family,
        timeout: 8000,
        headers: {
          Accept: 'application/json',
          'x-goog-api-key': apiKey,
        },
      },
      (res) => {
        let raw = '';
        let bytes = 0;
        const remoteAddress = res.socket?.remoteAddress ?? null;
        res.on('data', (chunk: Buffer) => {
          if (bytes < 65536) {
            bytes += chunk.byteLength;
            raw += chunk.toString('utf8');
          }
        });
        res.on('end', () => {
          const status = res.statusCode ?? null;
          try {
            const json = JSON.parse(raw) as {
              models?: unknown[];
              error?: { message?: unknown } | string;
            };
            if (status && status >= 200 && status < 300 && Array.isArray(json.models)) {
              done({
                family: label,
                ok: true,
                httpStatus: status,
                modelCount: json.models.length,
                error: null,
                remoteAddress,
              });
              return;
            }
            const msg = typeof json.error === 'string'
              ? json.error
              : typeof json.error?.message === 'string'
                ? json.error.message
                : `HTTP_${status ?? 'UNKNOWN'}`;
            done({
              family: label,
              ok: false,
              httpStatus: status,
              modelCount: null,
              error: sanitizeMessage(msg),
              remoteAddress,
            });
          } catch {
            done({
              family: label,
              ok: false,
              httpStatus: status,
              modelCount: null,
              error: sanitizeMessage(raw || `HTTP_${status ?? 'PARSE_ERROR'}`),
              remoteAddress,
            });
          }
        });
      },
    );

    req.on('timeout', () => {
      req.destroy(new Error('TIMEOUT'));
    });
    req.on('error', (err) => {
      done({
        family: label,
        ok: false,
        httpStatus: null,
        modelCount: null,
        error: sanitizeMessage(err.message || 'NETWORK_ERROR'),
        remoteAddress: null,
      });
    });
    req.end();
  });
}

export async function GET() {
  try {
    await requireAdmin();

    const [ipv4, ip64, dnsA, dnsAaaa, geminiRow] = await Promise.all([
      fetchIp('https://api.ipify.org?format=json'),
      fetchIp('https://api64.ipify.org?format=json'),
      dns.resolve4('generativelanguage.googleapis.com').catch(() => [] as string[]),
      dns.resolve6('generativelanguage.googleapis.com').catch(() => [] as string[]),
      query<{
        id: number;
        api_base_url: string;
        api_key_encrypted: string;
        model_name: string;
        enabled: boolean;
      }>(
        `SELECT id, api_base_url, api_key_encrypted, model_name, enabled
           FROM public.ai_provider_configs
          WHERE provider_type = 'GEMINI'
          ORDER BY priority ASC, id ASC
          LIMIT 1`,
      ),
    ]);

    const gemini = geminiRow.rows[0] ?? null;
    let geminiProbes: ProbeResult[] = [];
    let geminiKeyStatus: 'MISSING' | 'PRESENT' | 'DECRYPT_FAILED' = 'MISSING';

    if (gemini?.api_key_encrypted) {
      try {
        const key = decryptApiKey(gemini.api_key_encrypted);
        if (key.trim()) {
          geminiKeyStatus = 'PRESENT';
          geminiProbes = await Promise.all([
            probeGeminiModels('/v1beta/models', key, 4),
            probeGeminiModels('/v1beta/models', key, 6),
            probeGeminiModels('/v1beta/models', key, undefined),
          ]);
        }
      } catch {
        geminiKeyStatus = 'DECRYPT_FAILED';
      }
    }

    return NextResponse.json(
      {
        ok: true,
        checkedAt: new Date().toISOString(),
        runtime: {
          renderRegion: process.env.RENDER_REGION ?? null,
          deploymentEnv: process.env.SMARTEXIT_DEPLOYMENT_ENV ?? null,
          externalCallsEnabled: process.env.SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED === 'true',
          paidCallsAuthorized: process.env.SMARTEXIT_AI_PAID_CALLS_AUTHORIZED === 'true',
          freeUseAuthorized: process.env.SMARTEXIT_AI_FREE_USE_AUTHORIZED === 'true',
          testMaxCostUsd: process.env.SMARTEXIT_AI_TEST_MAX_COST_USD ?? null,
          resolvedRuntimeMaxCostUsd: resolveRuntimeMaxCostRaw() || null,
        },
        outbound: {
          ipv4,
          ipv6OrDual: ip64,
          ipv6DifferentFromIpv4: Boolean(ip64 && ipv4 && ip64 !== ipv4),
        },
        gemini: {
          configured: Boolean(gemini),
          enabled: gemini?.enabled ?? false,
          modelName: gemini?.model_name ?? '',
          apiBaseUrl: gemini?.api_base_url ?? '',
          keyStatus: geminiKeyStatus,
          dnsA: dnsA.slice(0, 4),
          dnsAaaa: dnsAaaa.slice(0, 4),
          probes: geminiProbes,
        },
      },
      { headers: noStore },
    );
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: 'Admin only' }, { status: 403, headers: noStore });
    }
    console.error('[ai-providers/diagnostics GET]', error);
    return NextResponse.json(
      { error: 'Failed to run AI provider diagnostics.' },
      { status: 500, headers: noStore },
    );
  }
}
