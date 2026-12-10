import { randomUUID } from 'node:crypto';
import { query } from '../db';
import { decryptApiKey } from '../ai/key-encryption';
import { buildRuntimeProvider, type RuntimeProviderRow } from '../ai/provider-runtime-factory';
import type { Provider } from '../ai/gateway';
import type { SupportLanguage } from './db';
import type { User } from '../auth';
import { loadSupportCustomerFacts } from './customer-context';
import {
  extractRequestedSymbol,
  formatCoinMarketFacts,
  getCoinAnalysisQuota,
  isCoinAnalysisRequest,
  loadCoinMarketEvidence,
  loadKnownSupportSymbols,
  quotaExhaustedReply,
  releaseCoinAnalysisSlot,
  tryConsumeCoinAnalysisSlot,
  type CoinQuota,
} from './coin-analysis';

export type SupportAiReply = {
  content: string;
  provider: string;
  model: string;
  visionUsed: boolean;
  usedHub: boolean;
  quota: CoinQuota;
};

const SUPPORT_SYSTEM_PROMPT = [
  'You are SmartExit Customer Support for ETHcryptohub.',
  'Reply in the user language: English, Hindi (Devanagari), or Hinglish (Romanized Hindi+English).',
  'Keep 2-4 helpful sentences. Be a professional fintech support agent.',
  'Rules:',
  '1. Advisory and product help ONLY. You have no tools to place, cancel, or modify exchange orders or trades. Never say you executed a trade.',
  '2. Never invent prices, balances, fills, API keys, or profit promises. Never reveal secrets.',
  '3. You may use only Authorized account facts and Authorized market facts. If a fact is missing, say so and offer Escalate to Human.',
  '4. Screenshots: if no vision is authorized, say the image is saved for human Admin review and do not guess what it shows.',
  '5. For billing disputes, Demo reconciliation, or account-specific money questions, ask the user to Escalate to Human.',
  '6. For coin analysis, summarize price, trend, indicators, support/resistance, momentum, risk, and data freshness from Authorized market facts. Never fabricate prices or give trade orders.',
].join('\n');

function resolveLanguageHint(language: SupportLanguage, userMessage: string): string {
  if (language === 'hi') return 'Reply in clear natural Hindi (Devanagari script).';
  if (language === 'hinglish') return 'Reply in friendly natural Hinglish (Romanized Hindi + English).';
  if (language === 'en') return 'Reply in clear concise English.';
  if (/[\u0900-\u097F]/.test(userMessage)) return 'User wrote in Hindi. Reply in Hindi (Devanagari).';
  if (/\b(kya|kaise|nahi|hai|mera|meri|karo|bhai|batao|samjhao|madad|chahiye)\b/i.test(userMessage)) {
    return 'User wrote in Hinglish. Reply in Hinglish.';
  }
  return 'Reply in the same language as the user (English, Hindi, or Hinglish).';
}

function fallbackLocalizedReply(language: SupportLanguage, userMessage: string, hasAttachments: boolean): string {
  const hint = resolveLanguageHint(language, userMessage);
  const attachNoteEn = hasAttachments
    ? ' Your screenshot has been saved securely for human Admin review.'
    : '';
  if (hint.includes('Hindi (Devanagari)')) {
    return `धन्यवाद! आपका संदेश प्राप्त हो गया है।${hasAttachments ? ' आपका स्क्रीनशॉट सुरक्षित रूप से एडमिन समीक्षा के लिए सहेजा गया है।' : ''} लाइव AI सपोर्ट अभी व्यस्त है—कृपया तुरंत मानवीय सहायता के लिए "Escalate to Human" पर क्लिक करें।`;
  }
  if (hint.includes('Hinglish')) {
    return `Thanks! Aapka message mil gaya hai.${hasAttachments ? ' Aapka screenshot Admin review ke liye safely save ho gaya hai.' : ''} Abhi AI support busy hai — turant human Admin help ke liye "Escalate to Human" button click karein.`;
  }
  return `Thanks for reaching out to SmartExit Support.${attachNoteEn} Automated AI support is temporarily unavailable; please click "Escalate to Human" so an Admin can reply directly.`;
}

function stripModelNoise(raw: string): string {
  return raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/^\s*```(?:text|markdown)?\s*/i, '')
    .replace(/\s*```\s*$/i, '')
    .trim()
    .slice(0, 2000);
}

async function hasAuthorizedFreeVisionProvider(): Promise<boolean> {
  const res = await query<{ id: number }>(
    `SELECT id FROM public.ai_provider_configs
      WHERE enabled = TRUE
        AND is_free_tier = TRUE
        AND free_eligibility_verified = TRUE
        AND (
          LOWER(model_name) LIKE '%vision%'
          OR LOWER(model_name) LIKE '%-vl%'
          OR LOWER(model_name) LIKE '%gemma-3%'
          OR LOWER(model_name) LIKE '%gemma-4%'
          OR (provider_type = 'GEMINI' AND LOWER(model_name) LIKE '%flash%')
        )
      LIMIT 1`,
  ).catch(() => ({ rows: [] as Array<{ id: number }> }));
  return res.rows.length > 0;
}

async function supervisorAllowsFreeSupport(): Promise<boolean> {
  if (process.env.SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED !== 'true') return false;
  if (process.env.SMARTEXIT_AI_FREE_USE_AUTHORIZED !== 'true') return false;
  if (process.env.SMARTEXIT_AI_PAID_CALLS_AUTHORIZED === 'true') {
    // Paid remains disabled for support even if the env is mis-set.
  }
  const row = await query<{ emergency_stop: boolean; external_calls_enabled: boolean }>(
    `SELECT emergency_stop, external_calls_enabled
       FROM public.ai_supervisor_settings WHERE singleton_id = TRUE LIMIT 1`,
  ).catch(() => ({ rows: [] as Array<{ emergency_stop: boolean; external_calls_enabled: boolean }> }));
  const settings = row.rows[0];
  if (!settings) return process.env.SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED === 'true';
  return !settings.emergency_stop && settings.external_calls_enabled;
}

function extractText(result: unknown): string | null {
  if (typeof result === 'string' && result.trim()) return stripModelNoise(result);
  if (result && typeof result === 'object') {
    const rec = result as Record<string, unknown>;
    for (const key of ['output', 'text', 'content', 'message']) {
      if (typeof rec[key] === 'string' && rec[key].trim()) return stripModelNoise(rec[key] as string);
    }
  }
  return null;
}

export async function generateSupportAiReply(input: {
  conversationId: string;
  userMessage: string;
  language: SupportLanguage;
  history: Array<{ sender_role: string; content: string }>;
  attachments: Array<{ id: string; file_name: string; mime_type: string; size_bytes: number }>;
  user: User;
}): Promise<SupportAiReply> {
  const hasAttachments = input.attachments.length > 0;
  const visionAuthorized = hasAttachments ? await hasAuthorizedFreeVisionProvider() : false;
  const langHint = resolveLanguageHint(input.language, input.userMessage);
  const customerFacts = await loadSupportCustomerFacts(input.user);
  const knownSymbols = await loadKnownSupportSymbols();
  const requestedSymbol = extractRequestedSymbol(input.userMessage, knownSymbols);
  const coinAnalysis = isCoinAnalysisRequest(input.userMessage, requestedSymbol);
  let quota = await getCoinAnalysisQuota(input.user.id);
  quota = { ...quota, kind: coinAnalysis ? 'coin_analysis' : 'general_support' };

  if (coinAnalysis) {
    const reserved = await tryConsumeCoinAnalysisSlot(input.user.id);
    if (reserved.kind === 'quota_exhausted') {
      return {
        content: quotaExhaustedReply(input.language, reserved),
        provider: 'SYSTEM_QUOTA',
        model: 'coin-analysis-daily',
        visionUsed: false,
        usedHub: false,
        quota: reserved,
      };
    }
    quota = reserved;
  }

  let marketFacts = '';
  try {
    if (coinAnalysis && requestedSymbol) {
      const evidence = await loadCoinMarketEvidence(requestedSymbol);
      if (evidence?.hasNumericPrice) {
        marketFacts = formatCoinMarketFacts(evidence);
      } else {
        marketFacts = `Authorized market facts: no usable numeric scanner price is available for ${requestedSymbol}. Say the scanner snapshot is unavailable. Do not invent a price.`;
      }
    }
  } catch {
    marketFacts = requestedSymbol
      ? `Authorized market facts: scanner lookup failed for ${requestedSymbol}. Do not invent a price.`
      : '';
  }

  const attachmentContext = hasAttachments
    ? visionAuthorized
      ? `User attached ${input.attachments.length} image(s): ${input.attachments.map((a) => `${a.file_name} (${a.mime_type})`).join(', ')}. Only text metadata is available; do not invent image contents.`
      : `User attached ${input.attachments.length} image(s) (${input.attachments.map((a) => a.file_name).join(', ')}). No vision-capable free AI provider is enabled. Confirm the screenshot is saved for human Admin review. Do not guess the image.`
    : '';

  const recentHistory = input.history.slice(-6).map((m) => (
    `${m.sender_role}: ${m.content.slice(0, 800)}`
  )).join('\n');

  const promptContent = [
    SUPPORT_SYSTEM_PROMPT,
    langHint,
    'Authorized account facts:',
    customerFacts,
    marketFacts,
    attachmentContext,
    recentHistory ? `Recent thread:\n${recentHistory}` : '',
    `User message: ${input.userMessage}`,
  ].filter(Boolean).join('\n\n');

  const hubUrl = (
    process.env.SMARTEXIT_AI_HUB_URL?.trim() ||
    process.env.AI_GATEWAY_URL?.trim() ||
    'https://smartexit-ai-hub.vercel.app'
  ).replace(/\/+$/, '');
  const hubKey =
    process.env.SMARTEXIT_AI_HUB_API_KEY?.trim() ||
    process.env.AI_GATEWAY_API_KEY?.trim() ||
    '';

  if (hubKey && await supervisorAllowsFreeSupport()) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    try {
      const res = await fetch(`${hubUrl}/api/v1/agents/run`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${hubKey}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': `support-${input.conversationId}-${randomUUID()}`,
        },
        body: JSON.stringify({
          agent: 'customer-support',
          messages: [{ role: 'user', content: promptContent }],
          max_tokens: 256,
        }),
        signal: controller.signal,
        cache: 'no-store',
      });
      if (res.ok) {
        const json = (await res.json()) as { output?: string; provider?: string; model?: string };
        const text = extractText(json.output ?? '');
        if (text) {
          return {
            content: text,
            provider: json.provider || 'SMARTEXIT_AI_HUB',
            model: json.model || 'customer-support',
            visionUsed: false,
            usedHub: true,
            quota,
          };
        }
      }
    } catch {
      // Continue to Groq/free providers
    } finally {
      clearTimeout(timer);
    }
  }

  if (await supervisorAllowsFreeSupport()) {
    try {
      const providerRowsRes = await query<RuntimeProviderRow & { api_key_encrypted?: string }>(
        `SELECT id, provider_type, api_base_url, api_key_encrypted, model_name, api_version,
                enabled, priority, timeout_ms, cooldown_ms, failures_before_open,
                daily_request_limit, daily_token_limit, is_free_tier,
                free_eligibility_verified, monthly_cost_limit_usd, max_output_tokens
           FROM public.ai_provider_configs
          WHERE enabled = TRUE AND is_free_tier = TRUE AND free_eligibility_verified = TRUE
            AND provider_type <> 'OPENROUTER'
          ORDER BY CASE WHEN provider_type = 'GROQ' THEN 0 ELSE 1 END, priority ASC, id ASC
          LIMIT 6`,
      );
      const providers: Provider[] = [];
      for (const row of providerRowsRes.rows) {
        try {
          const apiKey = row.api_key_encrypted ? decryptApiKey(row.api_key_encrypted) : '';
          if (!apiKey) continue;
          const built = buildRuntimeProvider(row, apiKey, '0.0000', {
            enabled: () => process.env.SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED === 'true',
            allowPaid: false,
            freeUseAuthorized: process.env.SMARTEXIT_AI_FREE_USE_AUTHORIZED === 'true',
            maxOutputTokens: Math.min(256, row.max_output_tokens || 256),
            timeoutMs: Math.min(12_000, row.timeout_ms || 10_000),
          });
          if (built) providers.push(built);
        } catch {
          // skip
        }
      }

      for (const provider of providers) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), provider.timeoutMs);
        try {
          const raw = await provider.request(promptContent, provider.model, controller.signal);
          const text = extractText(raw);
          if (text) {
            return {
              content: text,
              provider: provider.id,
              model: provider.model,
              visionUsed: false,
              usedHub: false,
              quota,
            };
          }
        } catch (error) {
          console.warn(
            '[support-ai] free provider failed',
            provider.id,
            error instanceof Error ? error.message.slice(0, 80) : 'error',
          );
        } finally {
          clearTimeout(timer);
        }
      }
    } catch (error) {
      console.warn('[support-ai] free runtime unavailable', error instanceof Error ? error.message.slice(0, 80) : 'error');
    }
  } else {
    console.warn('[support-ai] free inference gated (external calls, free-use auth, or emergency stop)');
  }

  if (quota.consumed) {
    await releaseCoinAnalysisSlot(input.user.id);
    quota = { ...quota, used: Math.max(0, quota.used - 1), remaining: quota.remaining + 1, consumed: false };
  }

  return {
    content: fallbackLocalizedReply(input.language, input.userMessage, hasAttachments),
    provider: 'SYSTEM_FALLBACK',
    model: 'none',
    visionUsed: false,
    usedHub: false,
    quota,
  };
}
