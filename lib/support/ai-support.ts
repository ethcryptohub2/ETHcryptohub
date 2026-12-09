import { randomUUID } from 'node:crypto';
import { query } from '../db';
import { createDatabaseBackedAdvisoryRuntime } from '../ai/database-runtime';
import type { Provider } from '../ai/gateway';
import { decryptApiKey } from '../ai/key-encryption';
import { buildRuntimeProvider, type RuntimeProviderRow } from '../ai/provider-runtime-factory';
import type { SupportLanguage } from './db';

export type SupportAiReply = {
  content: string;
  provider: string;
  model: string;
  visionUsed: boolean;
  usedHub: boolean;
};

const SUPPORT_SYSTEM_PROMPT = [
  'You are SmartExit Customer Support (ETHcryptohub).',
  'Supported languages: English, Hindi (Devanagari), and Hinglish (Romanized Hindi+English).',
  'Always reply in the exact language/style the user wrote in (English -> English, Hindi -> Hindi, Hinglish -> Hinglish).',
  'Rules:',
  '1. Advisory & support ONLY. You NEVER have permission or tools to place, cancel, or modify exchange orders or trades.',
  '2. Never invent prices, balances, API keys, or promise profits. Never reveal credentials or internal secrets.',
  '3. Keep answers concise (2-4 sentences), clear, and helpful.',
  '4. If the user asks for account-specific billing, trade reconciliation, or a human agent, tell them they can click "Escalate to Human" to notify an Admin.',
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

async function hasAuthorizedFreeVisionProvider(): Promise<boolean> {
  const res = await query<{ id: number }>(
    `SELECT id FROM public.ai_provider_configs
      WHERE enabled = TRUE
        AND is_free_tier = TRUE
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

export async function generateSupportAiReply(input: {
  conversationId: string;
  userMessage: string;
  language: SupportLanguage;
  history: Array<{ sender_role: string; content: string }>;
  attachments: Array<{ id: string; file_name: string; mime_type: string; size_bytes: number }>;
}): Promise<SupportAiReply> {
  const hasAttachments = input.attachments.length > 0;
  const visionAuthorized = hasAttachments ? await hasAuthorizedFreeVisionProvider() : false;
  const langHint = resolveLanguageHint(input.language, input.userMessage);
  const attachmentContext = hasAttachments
    ? visionAuthorized
      ? `User attached ${input.attachments.length} image(s): ${input.attachments.map((a) => `${a.file_name} (${a.mime_type})`).join(', ')}. Note: only text metadata is forwarded here; acknowledge the attachment honestly without inventing image details.`
      : `User attached ${input.attachments.length} image(s) (${input.attachments.map((a) => a.file_name).join(', ')}). No vision-capable free AI provider is enabled, so do NOT guess or fabricate what is inside the image—explicitly confirm the screenshot is saved securely for human Admin review.`
    : '';

  const recentHistory = input.history.slice(-6).map((m) => ({
    role: (m.sender_role === 'USER' ? 'user' : 'assistant') as 'user' | 'assistant',
    content: m.content.slice(0, 1200),
  }));

  const promptContent = [
    langHint,
    attachmentContext,
    `User message: ${input.userMessage}`,
  ].filter(Boolean).join('\n\n');

  // 1. Try SmartExit AI Hub (`customer-support` agent) when configured & free-tier authorized
  const hubUrl = (
    process.env.SMARTEXIT_AI_HUB_URL?.trim() ||
    process.env.AI_GATEWAY_URL?.trim() ||
    'https://smartexit-ai-hub.vercel.app'
  ).replace(/\/+$/, '');
  const hubKey =
    process.env.SMARTEXIT_AI_HUB_API_KEY?.trim() ||
    process.env.AI_GATEWAY_API_KEY?.trim() ||
    '';

  if (hubKey) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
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
          messages: [
            ...recentHistory,
            { role: 'user', content: promptContent },
          ],
          max_tokens: 450,
        }),
        signal: controller.signal,
        cache: 'no-store',
      });
      if (res.ok) {
        const json = (await res.json()) as {
          output?: string;
          provider?: string;
          model?: string;
        };
        if (typeof json.output === 'string' && json.output.trim()) {
          return {
            content: json.output.trim().slice(0, 2000),
            provider: json.provider || 'SMARTEXIT_AI_HUB',
            model: json.model || 'customer-support',
            visionUsed: false,
            usedHub: true,
          };
        }
      }
    } catch {
      // Fall through to free local gateway runtime
    } finally {
      clearTimeout(timer);
    }
  }

  // 2. Fallback to database-backed free-tier-only AI runtime (no paid calls)
  try {
    const providerRowsRes = await query<RuntimeProviderRow & { api_key_encrypted?: string }>(
      `SELECT id, provider_type, api_base_url, api_key_encrypted, model_name, api_version,
              enabled, priority, timeout_ms, cooldown_ms, failures_before_open,
              daily_request_limit, daily_token_limit, is_free_tier,
              free_eligibility_verified, monthly_cost_limit_usd, max_output_tokens
         FROM public.ai_provider_configs
        WHERE enabled = TRUE AND is_free_tier = TRUE
        ORDER BY priority ASC, id ASC
        LIMIT 6`,
    );
    const providers: Provider[] = [];
    for (const row of providerRowsRes.rows) {
      try {
        const apiKey = row.api_key_encrypted ? decryptApiKey(row.api_key_encrypted) : '';
        const built = buildRuntimeProvider(row, apiKey, '0.0000', {
          enabled: () => process.env.SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED === 'true',
          allowPaid: false,
          freeUseAuthorized: process.env.SMARTEXIT_AI_FREE_USE_AUTHORIZED === 'true',
          maxOutputTokens: 450,
          timeoutMs: 15_000,
        });
        if (built) providers.push(built);
      } catch {
        // Skip invalid or un-decryptable provider cleanly
      }
    }
    if (providers.length > 0) {
      const runtime = createDatabaseBackedAdvisoryRuntime(providers, {
        agentRole: 'CUSTOMER_SUPPORT',
        executionMode: 'AUTOMATIC_FAILOVER',
        dailySpendLimitUsd: '0.0000',
      });
      const result = await runtime.analyze(
        `${SUPPORT_SYSTEM_PROMPT}\n\n${promptContent}`,
        (raw) => {
          if (typeof raw !== 'string' || !raw.trim()) throw new Error('Empty support reply');
          return raw.trim().slice(0, 2000);
        },
      );
      if (result.status === 'OK') {
        return {
          content: result.value,
          provider: result.provider,
          model: result.model,
          visionUsed: false,
          usedHub: false,
        };
      }
    }
  } catch {
    // Fall through to safe localized fallback
  }

  return {
    content: fallbackLocalizedReply(input.language, input.userMessage, hasAttachments),
    provider: 'SYSTEM_FALLBACK',
    model: 'none',
    visionUsed: false,
    usedHub: false,
  };
}
