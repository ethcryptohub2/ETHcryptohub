'use client';

/**
 * AI Control Center — Admin Dynamic AI Provider Management UI
 * Task 6: Add, edit, replace keys, enable/disable, priority, test connection,
 * failover status, usage tracking, encrypted storage.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { AiAgentManagement } from './ai-agent-management';

const PROVIDER_TYPES = [
  'OPENAI', 'GEMINI', 'DEEPSEEK', 'GROQ', 'OPENROUTER', 'NARAROUTER',
  'XAI', 'ANTHROPIC', 'OLLAMA', 'CUSTOM',
] as const;
type ProviderType = typeof PROVIDER_TYPES[number];

type EffectiveProviderStatus =
  | 'DISABLED'
  | 'NOT_CONFIGURED'
  | 'READY_TO_TEST'
  | 'CONNECTED'
  | 'FAILED'
  | 'QUOTA_EXHAUSTED'
  | 'COOLDOWN';

type ProviderUsage = {
  requestsTotal: number;
  requestsOk: number;
  requestsFailed: number;
  requestsToday?: number;
  estimatedCostUsd: number;
  lastError: string | null;
  lastOkAt: string | null;
  lastErrorAt: string | null;
  lastTestedAt?: string | null;
  lastInputTokens?: number | null;
  lastOutputTokens?: number | null;
  lastLatencyMs?: number | null;
  consecutiveFailures?: number;
};

type Provider = {
  id: number;
  providerName: string;
  providerType: ProviderType;
  apiBaseUrl: string;
  apiKeyMasked: string;
  hasApiKey: boolean;
  modelName: string;
  apiVersion: string;
  priority: number;
  enabled: boolean;
  isFreeTier: boolean;
  dailyRequestLimit: number;
  dailyTokenLimit: number;
  maxOutputTokens: number;
  monthlyCostLimitUsd: number;
  timeoutMs: number;
  cooldownMs: number;
  failuresBeforeOpen: number;
  createdAt: string;
  updatedAt: string;
  effectiveStatus?: EffectiveProviderStatus;
  cooldownRemainingMs?: number;
  usage: ProviderUsage | null;
};

type FormState = Omit<Provider, 'id' | 'apiKeyMasked' | 'hasApiKey' | 'createdAt' | 'updatedAt' | 'usage'> & {
  apiKey: string; // plaintext, never stored; empty = keep existing
  removeApiKey?: boolean;
};

type DiscoveredModel = {
  id: string;
  name: string;
  version: string | null;
  capabilities: string[];
  contextLimit: number | null;
  outputLimit: number | null;
  costStatus: 'FREE' | 'PAID' | 'UNKNOWN' | 'PREVIEW' | 'DEPRECATED';
  billing?: {
    paygEnabled: boolean | null;
    subscriptionCoverage: 'INCLUDED' | 'NOT_INCLUDED' | 'UNKNOWN';
  };
  pricing: Record<string, unknown> | null;
  deprecated: boolean;
  preview: boolean;
};

type ModelCatalog = {
  providerType: string;
  models: DiscoveredModel[];
  discoveredAt: string;
  source: 'API' | 'MANUAL';
  manualReason: string | null;
  warning: string | null;
};

type SupervisorSettingsInput = {
  emergencyStop: boolean;
  externalCallsEnabled: boolean;
  executionMode: 'SINGLE_PROVIDER' | 'AUTOMATIC_FAILOVER' | 'MULTI_AI_CONSENSUS';
  primaryProviderId: number | null;
  dailyRequestLimit: number;
  dailyTokenLimit: number;
  dailySpendLimitUsd: number;
  maxOutputTokens: number;
  requestTimeoutMs: number;
  responseCacheTtlSeconds: number;
};

type SupervisorSettings = SupervisorSettingsInput & {
  updatedAt: string;
  environmentCallsEnabled: boolean;
  paidCallsAuthorized: boolean;
  freeUseAuthorized: boolean;
};

type AiUsageSummary = {
  provider_id: number | null;
  provider_name: string;
  provider_type: string;
  requests_total: number;
  requests_successful: number;
  requests_failed: number;
  input_tokens: number | null;
  output_tokens: number | null;
  estimated_cost_usd: string | null;
  reported_cost_usd: string | null;
  cache_hits: number;
  failover_events: number;
  rate_limit_events: number;
  average_response_ms: number | null;
};

type ApiErrorResponse = {
  error?: string;
  message?: string;
  status?: string;
  issues?: {
    fieldErrors?: Record<string, string[] | undefined>;
    formErrors?: string[];
  };
};

function getApiErrorMessage(data: ApiErrorResponse, status: number) {
  const fieldErrors = Object.entries(data.issues?.fieldErrors ?? {})
    .flatMap(([field, messages]) =>
      (messages ?? []).map((message) => `${field}: ${message}`),
    );
  const details = [...fieldErrors, ...(data.issues?.formErrors ?? [])];
  if (details.length > 0) {
    return `${data.error ?? 'Validation failed'}: ${details.join('; ')}`;
  }
  return data.error ?? data.message ?? data.status ?? `HTTP ${status}`;
}

const EMPTY_SUPERVISOR_SETTINGS: SupervisorSettingsInput = {
  emergencyStop: true,
  externalCallsEnabled: false,
  executionMode: 'AUTOMATIC_FAILOVER',
  primaryProviderId: null,
  dailyRequestLimit: 0,
  dailyTokenLimit: 0,
  dailySpendLimitUsd: 0,
  maxOutputTokens: 256,
  requestTimeoutMs: 15000,
  responseCacheTtlSeconds: 0,
};

const DEFAULTS: FormState = {
  providerName: '',
  providerType: 'OPENAI',
  apiBaseUrl: 'https://api.openai.com/v1',
  apiKey: '',
  removeApiKey: false,
  modelName: '',
  apiVersion: '',
  priority: 10,
  enabled: false,
  isFreeTier: false,
  dailyRequestLimit: 1,
  dailyTokenLimit: 2000,
  maxOutputTokens: 256,
  monthlyCostLimitUsd: 0,
  timeoutMs: 15000,
  cooldownMs: 5000,
  failuresBeforeOpen: 3,
};

const BASE_URLS: Record<ProviderType, string> = {
  OPENAI: 'https://api.openai.com/v1',
  GEMINI: 'https://generativelanguage.googleapis.com/v1beta',
  DEEPSEEK: 'https://api.deepseek.com',
  GROQ: 'https://api.groq.com/openai/v1',
  OPENROUTER: 'https://openrouter.ai/api/v1',
  NARAROUTER: 'https://router.bynara.id/v1',
  XAI: 'https://api.x.ai/v1',
  ANTHROPIC: 'https://api.anthropic.com/v1',
  OLLAMA: 'http://localhost:11434',
  CUSTOM: '',
};

const PROVIDER_DOCS_HINTS: Record<ProviderType, {
  authNote: string;
  modelExamples: string;
  keyPlaceholder: string;
}> = {
  OPENAI: {
    authNote: 'Auth: Authorization Bearer API key · Official Responses endpoint (/v1/responses)',
    modelExamples: 'e.g. gpt-5-mini, gpt-4.1-mini',
    keyPlaceholder: 'sk-proj-...',
  },
  GEMINI: {
    authNote: 'Auth: x-goog-api-key header · Official Native endpoint (/v1beta/models/{model}:generateContent)',
    modelExamples: 'e.g. gemini-2.5-flash, gemini-2.5-pro',
    keyPlaceholder: 'AIza...',
  },
  DEEPSEEK: {
    authNote: 'Auth: Authorization Bearer API key · OpenAI-compatible (/chat/completions)',
    modelExamples: 'e.g. deepseek-chat, deepseek-reasoner',
    keyPlaceholder: 'sk-...',
  },
  GROQ: {
    authNote: 'Auth: Authorization Bearer API key · OpenAI-compatible (/openai/v1/chat/completions)',
    modelExamples: 'e.g. llama-3.3-70b-versatile, llama-3.1-8b-instant',
    keyPlaceholder: 'gsk_...',
  },
  OPENROUTER: {
    authNote: 'Auth: Authorization Bearer API key · Unified /api/v1/chat/completions',
    modelExamples: 'e.g. google/gemini-2.5-flash, openai/gpt-4.1-mini',
    keyPlaceholder: 'sk-or-v1-...',
  },
  NARAROUTER: {
    authNote: 'Auth: Authorization Bearer API key · OpenAI-compatible (/v1/chat/completions); model pricing is checked from the live catalog',
    modelExamples: 'e.g. auto/bynara or an account-entitled model ID',
    keyPlaceholder: 'sk-nry-...',
  },
  XAI: {
    authNote: 'Auth: Authorization Bearer API key · Official Responses endpoint (/v1/responses)',
    modelExamples: 'e.g. grok-3-mini, grok-3',
    keyPlaceholder: 'xai-...',
  },
  ANTHROPIC: {
    authNote: 'Auth: x-api-key + anthropic-version (2023-06-01) · Messages endpoint (/v1/messages)',
    modelExamples: 'e.g. claude-sonnet-4-20250514, claude-3-5-haiku-latest',
    keyPlaceholder: 'sk-ant-...',
  },
  OLLAMA: {
    authNote: 'Local loopback only (http://localhost:11434/api/chat) · No API key required',
    modelExamples: 'e.g. llama3.2, qwen2.5',
    keyPlaceholder: '(no key required for local Ollama)',
  },
  CUSTOM: {
    authNote: 'Auth: Authorization Bearer API key · Allowlisted public HTTPS origin via SMARTEXIT_AI_ALLOWED_ORIGINS',
    modelExamples: 'Enter a model ID supported by your endpoint',
    keyPlaceholder: 'sk-...',
  },
};

async function getCsrf(): Promise<string> {
  const r = await fetch('/api/csrf', { cache: 'no-store' });
  const b = await r.json() as { data?: { csrfToken: string } };
  if (!r.ok || !b.data) throw new Error('CSRF unavailable');
  return b.data.csrfToken;
}

function statusDot(provider: Provider): { color: string; bg: string; label: string } {
  const effective = provider.effectiveStatus ?? (() => {
    if (!provider.enabled) return 'DISABLED' as const;
    if (!provider.modelName.trim() || (!provider.hasApiKey && provider.providerType !== 'OLLAMA')) {
      return 'NOT_CONFIGURED' as const;
    }
    if (provider.dailyTokenLimit === 0 || provider.dailyTokenLimit < provider.maxOutputTokens) {
      return 'QUOTA_EXHAUSTED' as const;
    }
    const u = provider.usage;
    if (!u) return 'READY_TO_TEST' as const;
    if (u.lastErrorAt && (!u.lastOkAt || u.lastErrorAt > u.lastOkAt)) return 'FAILED' as const;
    if (u.lastOkAt) return 'CONNECTED' as const;
    return 'READY_TO_TEST' as const;
  })();

  switch (effective) {
    case 'DISABLED':
      return { color: '#6b7280', bg: 'rgba(107,114,128,0.14)', label: 'Disabled' };
    case 'NOT_CONFIGURED':
      return { color: '#d97706', bg: 'rgba(245,158,11,0.14)', label: 'Not Configured' };
    case 'READY_TO_TEST':
      return { color: '#2563eb', bg: 'rgba(59,130,246,0.14)', label: 'Ready to Test' };
    case 'CONNECTED':
      return { color: '#10b981', bg: 'rgba(16,185,129,0.14)', label: 'Connected' };
    case 'FAILED':
      return { color: '#ef4444', bg: 'rgba(239,68,68,0.14)', label: 'Failed' };
    case 'QUOTA_EXHAUSTED':
      return { color: '#dc2626', bg: 'rgba(220,38,38,0.14)', label: 'Quota Exhausted' };
    case 'COOLDOWN': {
      const remMs = provider.cooldownRemainingMs ?? 0;
      const remLabel = remMs >= 60_000
        ? `Cooldown (${Math.ceil(remMs / 60_000)}m)`
        : remMs > 0
          ? `Cooldown (${Math.ceil(remMs / 1000)}s)`
          : 'Cooldown';
      return { color: '#d97706', bg: 'rgba(245,158,11,0.18)', label: remLabel };
    }
  }
}

function formatDate(iso: string | null | undefined) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString();
}

function ProviderCard({ provider, onEdit, onToggleEnabled, onTest, testingId, togglingId }: {
  provider: Provider;
  onEdit: (p: Provider) => void;
  onToggleEnabled: (p: Provider) => void;
  onTest: (id: number) => void;
  testingId: number | null;
  togglingId: number | null;
}) {
  const dot = statusDot(provider);
  const isTesting = testingId === provider.id;
  const isToggling = togglingId === provider.id;
  const u = provider.usage;
  const canTest = provider.enabled
    && Boolean(provider.modelName.trim())
    && (provider.hasApiKey || provider.providerType === 'OLLAMA');

  return (
    <div style={{
      border: `1.5px solid ${provider.enabled ? 'var(--surface-border)' : 'rgba(107,114,128,0.3)'}`,
      borderRadius: 10,
      padding: 16,
      background: provider.enabled ? 'var(--surface)' : 'rgba(0,0,0,0.03)',
      opacity: provider.enabled ? 1 : 0.82,
      position: 'relative',
    }}>
      {/* Priority badge */}
      <span style={{
        position: 'absolute', top: 10, right: 10,
        background: 'var(--surface-raised)', borderRadius: 4,
        padding: '2px 7px', fontSize: 11, fontWeight: 700, color: 'var(--text-muted)',
      }}>P{provider.priority}</span>

      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8, flexWrap: 'wrap', paddingRight: 44 }}>
        {/* Status dot + label */}
        <span style={{
          display: 'inline-flex', alignItems: 'center', gap: 6,
          padding: '2px 8px', borderRadius: 999, background: dot.bg, color: dot.color,
          fontSize: 11, fontWeight: 700,
        }}>
          <span style={{ width: 8, height: 8, borderRadius: '50%', background: dot.color, flexShrink: 0 }} />
          {dot.label}
        </span>
        <span style={{ fontWeight: 700, fontSize: 15 }}>{provider.providerName}</span>
        <span style={{ fontSize: 11, color: 'var(--text-muted)', background: 'var(--surface-raised)', borderRadius: 3, padding: '1px 6px' }}>
          {provider.providerType}
        </span>
        {provider.isFreeTier && (
          <span style={{ fontSize: 10, color: '#10b981', background: 'rgba(16,185,129,0.1)', borderRadius: 3, padding: '1px 5px', fontWeight: 600 }}>
            FREE VERIFIED
          </span>
        )}
      </div>

      <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 10, display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))', gap: '4px 16px' }}>
        <span style={{ wordBreak: 'break-word' }}>Model: <b style={{ color: 'var(--text)' }}>{provider.modelName || '(not set)'}</b></span>
        <span>Key: <b style={{ color: 'var(--text)' }}>{provider.apiKeyMasked}</b></span>
        <span>Timeout: {provider.timeoutMs}ms</span>
        <span>Daily limit: {provider.dailyRequestLimit} req / {provider.dailyTokenLimit === 0 ? '0 (blocked)' : `${provider.dailyTokenLimit} tok`}</span>
        <span>Cooldown: {provider.cooldownMs}ms ({provider.failuresBeforeOpen} fails)</span>
        <span>Cost cap: ${provider.monthlyCostLimitUsd}/mo</span>
      </div>

      {/* Usage stats */}
      {u && (
        <div style={{ fontSize: 11, background: 'var(--surface-raised)', borderRadius: 6, padding: '8px 10px', marginBottom: 10, display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(110px, 1fr))', gap: 6 }}>
          <div><div style={{ color: 'var(--text-muted)' }}>Total / Today</div><b>{u.requestsTotal} / {u.requestsToday ?? 0}</b></div>
          <div><div style={{ color: '#10b981' }}>OK / Failed</div><b style={{ color: '#10b981' }}>{u.requestsOk}</b> / <b style={{ color: '#ef4444' }}>{u.requestsFailed}</b></div>
          <div><div style={{ color: 'var(--text-muted)' }}>Last Latency</div><b>{u.lastLatencyMs !== null && u.lastLatencyMs !== undefined ? `${u.lastLatencyMs}ms` : '—'}</b></div>
          <div><div style={{ color: 'var(--text-muted)' }}>Last Tokens (In/Out)</div><b>{u.lastInputTokens ?? '—'} / {u.lastOutputTokens ?? '—'}</b></div>
          <div><div style={{ color: 'var(--text-muted)' }}>Reserved Estimate</div><b>${u.estimatedCostUsd.toFixed(4)}</b></div>
          <div><div style={{ color: 'var(--text-muted)' }}>Last Tested</div><b>{formatDate(u.lastTestedAt ?? u.lastOkAt ?? u.lastErrorAt)}</b></div>
          {u.lastOkAt && <div style={{ gridColumn: '1/-1', color: '#10b981' }}>✓ Last OK: {formatDate(u.lastOkAt)}</div>}
          {u.lastError && <div style={{ gridColumn: '1/-1', color: '#ef4444', wordBreak: 'break-word' }}>⚠ Last error: {u.lastError.slice(0, 140)}</div>}
        </div>
      )}

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <button
          type="button"
          onClick={() => onTest(provider.id)}
          disabled={isTesting || !canTest}
          style={{
            padding: '6px 12px', fontSize: 12, borderRadius: 6,
            background: isTesting ? 'var(--surface-raised)' : '#3b82f6', color: '#fff',
            border: 'none', cursor: isTesting || !canTest ? 'not-allowed' : 'pointer', fontWeight: 600,
          }}
        >
          {isTesting ? '⟳ Testing…' : '⚡ Test Connection'}
        </button>
        <button type="button" onClick={() => onEdit(provider)}
          style={{ padding: '6px 12px', fontSize: 12, borderRadius: 6, background: 'var(--surface-raised)', border: '1px solid var(--surface-border)', color: 'var(--text)', cursor: 'pointer', fontWeight: 600 }}>
          Edit Provider
        </button>
        <button
          type="button"
          disabled={isToggling}
          onClick={() => onToggleEnabled(provider)}
          style={{
            padding: '6px 12px',
            fontSize: 12,
            borderRadius: 6,
            background: provider.enabled ? 'rgba(239,68,68,0.1)' : 'rgba(16,185,129,0.14)',
            border: `1px solid ${provider.enabled ? 'rgba(239,68,68,0.35)' : 'rgba(16,185,129,0.4)'}`,
            color: provider.enabled ? '#ef4444' : '#10b981',
            cursor: isToggling ? 'not-allowed' : 'pointer',
            fontWeight: 700,
          }}
        >
          {isToggling ? 'Updating…' : provider.enabled ? 'Disable' : 'Enable'}
        </button>
      </div>
    </div>
  );
}

function ProviderForm({ initial, onSave, onCancel, saving, paidCallsAuthorized, freeUseAuthorized }: {
  initial: (FormState & { id?: number }) | null;
  onSave: (data: FormState & { id?: number }) => void;
  onCancel: () => void;
  saving: boolean;
  paidCallsAuthorized: boolean;
  freeUseAuthorized: boolean;
}) {
  const [form, setForm] = useState<FormState & { id?: number }>(initial ?? DEFAULTS);
  const [catalog, setCatalog] = useState<ModelCatalog | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [modelSearch, setModelSearch] = useState('');
  const [manualModelEntry, setManualModelEntry] = useState(false);

  function set<K extends keyof FormState>(k: K, v: FormState[K]) {
    setForm((prev) => ({ ...prev, [k]: v }));
  }

  function handleTypeChange(type: ProviderType) {
    setForm((prev) => ({
      ...prev,
      providerType: type,
      apiBaseUrl: BASE_URLS[type],
      modelName: '',
    }));
    setCatalog(null);
  }

  const refreshCatalog = useCallback(async (force = true) => {
    if (!form.id) return;
    setCatalogLoading(true);
    try {
      const response = await fetch(
        `/api/admin/ai-providers/${form.id}/models${force ? '?refresh=1' : ''}`,
        { cache: 'no-store' },
      );
      const data = await response.json() as { catalog?: ModelCatalog; error?: string };
      if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
      if (data.catalog) setCatalog(data.catalog);
    } catch (error) {
      setCatalog({
        providerType: form.providerType,
        models: [],
        discoveredAt: new Date().toISOString(),
        source: 'MANUAL',
        manualReason: error instanceof Error ? error.message : 'Model catalog unavailable.',
        warning: null,
      });
    } finally {
      setCatalogLoading(false);
    }
  }, [form.id, form.providerType]);

  useEffect(() => {
    if (form.id) {
      void Promise.resolve().then(() => refreshCatalog(false));
    }
  }, [form.id, refreshCatalog]);

  const isEdit = Boolean(form.id);
  const docsHint = PROVIDER_DOCS_HINTS[form.providerType];
  const tokenLimitBlocked = form.dailyTokenLimit === 0 || form.dailyTokenLimit < form.maxOutputTokens;
  const filteredModels = (catalog?.models ?? []).filter((model) =>
    !modelSearch ||
    model.id.toLowerCase().includes(modelSearch.toLowerCase()) ||
    model.name.toLowerCase().includes(modelSearch.toLowerCase()),
  );
  const selectedModelUnavailable = Boolean(
    form.modelName &&
    catalog?.source === 'API' &&
    !catalog.models.some((model) => model.id === form.modelName),
  );

  return (
    <div style={{ border: '1.5px solid #3b82f6', borderRadius: 10, padding: 20, background: 'var(--surface)' }}>
      <h3 style={{ margin: '0 0 16px', fontSize: 15, fontWeight: 700 }}>
        {isEdit ? '✏️ Edit Provider' : '+ Add New Provider'}
      </h3>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12 }}>
        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
          <span style={{ fontWeight: 600, color: 'var(--text-muted)' }}>Provider Display Name *</span>
          <input value={form.providerName} onChange={(e) => set('providerName', e.target.value)} placeholder="e.g. OpenAI Primary" style={{ padding: '7px 10px', borderRadius: 6, border: '1px solid var(--surface-border)', background: 'var(--surface-raised)', color: 'var(--text)', fontSize: 13 }} />
        </label>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
          <span style={{ fontWeight: 600, color: 'var(--text-muted)' }}>Provider Type *</span>
          <select value={form.providerType} onChange={(e) => handleTypeChange(e.target.value as ProviderType)} style={{ padding: '7px 10px', borderRadius: 6, border: '1px solid var(--surface-border)', background: 'var(--surface-raised)', color: 'var(--text)', fontSize: 13 }}>
            {PROVIDER_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
          </select>
        </label>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12, gridColumn: '1/-1' }}>
          <span style={{ fontWeight: 600, color: 'var(--text-muted)' }}>API Base URL *</span>
          <input value={form.apiBaseUrl} onChange={(e) => set('apiBaseUrl', e.target.value)} placeholder={BASE_URLS[form.providerType] || 'https://...'} style={{ padding: '7px 10px', borderRadius: 6, border: '1px solid var(--surface-border)', background: 'var(--surface-raised)', color: 'var(--text)', fontSize: 13 }} />
          <span style={{ color: 'var(--text-muted)', fontSize: 11 }}>{docsHint.authNote}</span>
        </label>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12, gridColumn: '1/-1' }}>
          <span style={{ fontWeight: 600, color: 'var(--text-muted)' }}>
            API Key {form.providerType === 'OLLAMA'
              ? '(not required for local Ollama)'
              : isEdit ? '(leave blank to keep existing)' : '*'}
          </span>
          <input type="password" value={form.apiKey} onChange={(e) => setForm((prev) => ({
            ...prev,
            apiKey: e.target.value,
            removeApiKey: e.target.value ? false : prev.removeApiKey,
          }))} placeholder={isEdit ? '•••• (leave blank to preserve stored key)' : docsHint.keyPlaceholder} autoComplete="new-password" style={{ padding: '7px 10px', borderRadius: 6, border: '1px solid var(--surface-border)', background: 'var(--surface-raised)', color: 'var(--text)', fontSize: 13 }} />
          <span style={{ color: '#6b7280', fontSize: 11 }}>Encrypted at rest with AES-256-GCM. Never returned to browser. Local Ollama does not require a key.</span>
          {isEdit && (
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, color: 'var(--text-muted)', marginTop: 4, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={Boolean(form.removeApiKey)}
                onChange={(event) => setForm((prev) => ({
                  ...prev,
                  removeApiKey: event.target.checked,
                  apiKey: event.target.checked ? '' : prev.apiKey,
                }))}
              />
              <span>Remove existing API key</span>
            </label>
          )}
        </label>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
          <span style={{ fontWeight: 600, color: 'var(--text-muted)' }}>Model ID *</span>
          {catalog?.source === 'API' && !manualModelEntry ? (
            <>
              <input
                value={modelSearch}
                onChange={(event) => setModelSearch(event.target.value)}
                placeholder="Search discovered models"
                style={{ padding: '7px 10px', borderRadius: 6, border: '1px solid var(--surface-border)', background: 'var(--surface-raised)', color: 'var(--text)', fontSize: 13 }}
              />
              <select
                value={form.modelName}
                onChange={(event) => set('modelName', event.target.value)}
                style={{ padding: '7px 10px', borderRadius: 6, border: '1px solid var(--surface-border)', background: 'var(--surface-raised)', color: 'var(--text)', fontSize: 13 }}
              >
                <option value="">Select a discovered model</option>
                {filteredModels.map((model) => {
                  const subscriptionIncluded = model.billing?.subscriptionCoverage === 'INCLUDED';
                  const paidCapOk = form.monthlyCostLimitUsd > 0 && paidCallsAuthorized;
                  const freeVerifiedForUi =
                    form.providerType === 'OLLAMA' || (form.isFreeTier && freeUseAuthorized);
                  const freeOk =
                    form.monthlyCostLimitUsd === 0 &&
                    freeVerifiedForUi &&
                    (model.costStatus === 'FREE' || subscriptionIncluded);
                  const executable = !model.deprecated && (paidCapOk || freeOk);
                  const statusLabel = model.billing?.subscriptionCoverage === 'UNKNOWN'
                    ? `${model.billing.paygEnabled === true ? 'PAYG enabled' : model.billing.paygEnabled === false ? 'PAYG disabled' : 'PAYG status unknown'}; sub unverified`
                    : model.costStatus;
                  const blockSuffix = model.deprecated
                    ? ' — deprecated'
                    : form.monthlyCostLimitUsd > 0 && !paidCallsAuthorized
                      ? ' — paid calls unauthorized on server'
                      : form.monthlyCostLimitUsd === 0 && !freeVerifiedForUi
                        ? ' — requires owner-verified free eligibility & server free-use authorization'
                        : ' — blocked under $0 spend cap';
                  return (
                    <option
                      key={model.id}
                      value={model.id}
                      disabled={!executable}
                    >
                      {model.name} ({model.id}) — {statusLabel}{executable ? '' : blockSuffix}
                    </option>
                  );
                })}
              </select>
              {form.providerType === 'NARAROUTER' && (
                <span style={{ color: '#d97706', fontSize: 11 }}>
                  {form.monthlyCostLimitUsd > 0 && paidCallsAuthorized
                    ? 'Listed IDR rates are PAYG estimates; existing account credits/cap ($' + form.monthlyCostLimitUsd + '/mo) apply.'
                    : 'Listed token rates describe PAYG pricing, not Free-plan inclusion. Set a positive Monthly Spend Cap or enter a free alias.'}
                </span>
              )}
              {selectedModelUnavailable && (
                <span style={{ color: '#dc2626', fontSize: 11 }}>
                  Warning: selected model is unavailable in the latest catalog. It has not been changed automatically.
                </span>
              )}
            </>
          ) : (
            <>
              <input value={form.modelName} onChange={(e) => set('modelName', e.target.value)} placeholder={docsHint.modelExamples} style={{ padding: '7px 10px', borderRadius: 6, border: '1px solid var(--surface-border)', background: 'var(--surface-raised)', color: 'var(--text)', fontSize: 13 }} />
              {catalog?.manualReason && (
                <span style={{ color: '#d97706', fontSize: 11 }}>
                  Manual configuration fallback: {catalog.manualReason}
                </span>
              )}
            </>
          )}
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            {isEdit && (
              <button
                type="button"
                onClick={() => void refreshCatalog(true)}
                disabled={catalogLoading}
                style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid var(--surface-border)', background: 'var(--surface-raised)', color: 'var(--text)', cursor: catalogLoading ? 'not-allowed' : 'pointer', fontSize: 12 }}
              >
                {catalogLoading ? 'Refreshing models…' : 'Refresh Models'}
              </button>
            )}
            {catalog?.source === 'API' && (
              <button
                type="button"
                onClick={() => setManualModelEntry((v) => !v)}
                style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid var(--surface-border)', background: 'var(--surface-raised)', color: 'var(--text)', cursor: 'pointer', fontSize: 12 }}
              >
                {manualModelEntry ? 'Use Catalog Dropdown' : 'Enter Custom Model / Alias'}
              </button>
            )}
          </div>
        </label>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
          <span style={{ fontWeight: 600, color: 'var(--text-muted)' }}>API Version (optional)</span>
          <input value={form.apiVersion} onChange={(e) => set('apiVersion', e.target.value)} placeholder={form.providerType === 'ANTHROPIC' ? '2023-06-01' : 'optional'} style={{ padding: '7px 10px', borderRadius: 6, border: '1px solid var(--surface-border)', background: 'var(--surface-raised)', color: 'var(--text)', fontSize: 13 }} />
        </label>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
          <span style={{ fontWeight: 600, color: 'var(--text-muted)' }}>Failover Priority (1=highest)</span>
          <input type="number" min={1} max={100} value={form.priority} onChange={(e) => set('priority', parseInt(e.target.value, 10) || 1)} style={{ padding: '7px 10px', borderRadius: 6, border: '1px solid var(--surface-border)', background: 'var(--surface-raised)', color: 'var(--text)', fontSize: 13 }} />
        </label>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
          <span style={{ fontWeight: 600, color: 'var(--text-muted)' }}>Daily Request Limit</span>
          <input type="number" min={1} max={10000} value={form.dailyRequestLimit} onChange={(e) => set('dailyRequestLimit', parseInt(e.target.value, 10) || 1)} style={{ padding: '7px 10px', borderRadius: 6, border: '1px solid var(--surface-border)', background: 'var(--surface-raised)', color: 'var(--text)', fontSize: 13 }} />
        </label>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
          <span style={{ fontWeight: 600, color: tokenLimitBlocked ? '#d97706' : 'var(--text-muted)' }}>
            Daily Token Limit (0 = blocks all requests)
          </span>
          <input type="number" min={0} max={10000000} value={form.dailyTokenLimit} onChange={(e) => set('dailyTokenLimit', Number.isFinite(parseInt(e.target.value, 10)) ? Math.max(0, parseInt(e.target.value, 10)) : 0)} style={{ padding: '7px 10px', borderRadius: 6, border: '1px solid var(--surface-border)', background: 'var(--surface-raised)', color: 'var(--text)', fontSize: 13 }} />
          <span style={{ fontSize: 11, color: tokenLimitBlocked ? '#d97706' : 'var(--text-muted)' }}>
            0 blocks requests. Set at least Max Output Tokens ({form.maxOutputTokens}) when enabled.
          </span>
        </label>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
          <span style={{ fontWeight: 600, color: 'var(--text-muted)' }}>Maximum Output Tokens</span>
          <input type="number" min={1} max={8192} value={form.maxOutputTokens} onChange={(e) => set('maxOutputTokens', parseInt(e.target.value, 10) || 256)} style={{ padding: '7px 10px', borderRadius: 6, border: '1px solid var(--surface-border)', background: 'var(--surface-raised)', color: 'var(--text)', fontSize: 13 }} />
        </label>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
          <span style={{ fontWeight: 600, color: 'var(--text-muted)' }}>Monthly Spend Cap (USD)</span>
          <input type="number" min={0} max={1000} step={0.5} value={form.monthlyCostLimitUsd} onChange={(e) => set('monthlyCostLimitUsd', parseFloat(e.target.value) || 0)} style={{ padding: '7px 10px', borderRadius: 6, border: '1px solid var(--surface-border)', background: 'var(--surface-raised)', color: 'var(--text)', fontSize: 13 }} />
        </label>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
          <span style={{ fontWeight: 600, color: 'var(--text-muted)' }}>Timeout (ms)</span>
          <input type="number" min={1000} max={60000} value={form.timeoutMs} onChange={(e) => set('timeoutMs', parseInt(e.target.value, 10) || 15000)} style={{ padding: '7px 10px', borderRadius: 6, border: '1px solid var(--surface-border)', background: 'var(--surface-raised)', color: 'var(--text)', fontSize: 13 }} />
        </label>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
          <span style={{ fontWeight: 600, color: 'var(--text-muted)' }}>Cooldown (ms)</span>
          <input type="number" min={100} max={60000} value={form.cooldownMs} onChange={(e) => set('cooldownMs', parseInt(e.target.value, 10) || 5000)} style={{ padding: '7px 10px', borderRadius: 6, border: '1px solid var(--surface-border)', background: 'var(--surface-raised)', color: 'var(--text)', fontSize: 13 }} />
        </label>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
          <span style={{ fontWeight: 600, color: 'var(--text-muted)' }}>Failures before circuit-break</span>
          <input type="number" min={1} max={20} value={form.failuresBeforeOpen} onChange={(e) => set('failuresBeforeOpen', parseInt(e.target.value, 10) || 3)} style={{ padding: '7px 10px', borderRadius: 6, border: '1px solid var(--surface-border)', background: 'var(--surface-raised)', color: 'var(--text)', fontSize: 13 }} />
        </label>

        <div style={{ display: 'flex', gap: 16, gridColumn: '1/-1', flexWrap: 'wrap', paddingTop: 4 }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', fontSize: 13 }}>
            <input type="checkbox" checked={form.enabled} onChange={(e) => set('enabled', e.target.checked)} />
            <span>Enable this provider</span>
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', fontSize: 13 }}>
            <input type="checkbox" checked={form.isFreeTier} onChange={(e) => set('isFreeTier', e.target.checked)} />
            <span>Owner-verified free eligibility (server authorization also required)</span>
          </label>
        </div>
      </div>

      <div style={{ display: 'flex', gap: 10, marginTop: 18, flexWrap: 'wrap' }}>
        <button type="button" onClick={() => onSave(form)} disabled={saving}
          style={{ padding: '9px 20px', background: '#3b82f6', color: '#fff', border: 'none', borderRadius: 7, fontWeight: 700, cursor: saving ? 'not-allowed' : 'pointer', fontSize: 13 }}>
          {saving ? 'Saving…' : '💾 Save & Apply'}
        </button>
        <button type="button" onClick={onCancel}
          style={{ padding: '9px 16px', background: 'var(--surface-raised)', border: '1px solid var(--surface-border)', color: 'var(--text)', borderRadius: 7, fontWeight: 600, cursor: 'pointer', fontSize: 13 }}>
          Cancel
        </button>
      </div>
    </div>
  );
}

export function AdminAiControlCenter() {
  const [providers, setProviders] = useState<Provider[]>([]);
  const [supervisorSettings, setSupervisorSettings] = useState<SupervisorSettings | null>(null);
  const [settingsDraft, setSettingsDraft] = useState<SupervisorSettingsInput>(EMPTY_SUPERVISOR_SETTINGS);
  const [advisory, setAdvisory] = useState<{
    sampled: number;
    mode?: string;
    explanations?: string[];
    findings: { role: string; code: string }[];
    signalReferences?: {
      id: string;
      symbol: string;
      side: string;
      timeframe: string;
      eventType?: string;
      createdAt?: string;
    }[];
    reportSections?: {
      name: string;
      status: 'AVAILABLE' | 'INCOMPLETE';
      referenceCount: number;
    }[];
  } | null>(null);

  const [runningAdvisory, setRunningAdvisory] = useState(false);
  const [advisoryMessage, setAdvisoryMessage] = useState('');
  const advisoryLock = useRef(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [showForm, setShowForm] = useState(false);
  const [editProvider, setEditProvider] = useState<Provider | null>(null);
  const [saving, setSaving] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const [settingsMessage, setSettingsMessage] = useState('');
  const [usageSummary, setUsageSummary] = useState<AiUsageSummary[]>([]);
  const [usageError, setUsageError] = useState('');
  const [usageFrom, setUsageFrom] = useState(
    new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10),
  );
  const [usageTo, setUsageTo] = useState(new Date().toISOString().slice(0, 10));
  const [saveError, setSaveError] = useState('');
  const [saveOk, setSaveOk] = useState('');
  const [testingId, setTestingId] = useState<number | null>(null);
  const [togglingId, setTogglingId] = useState<number | null>(null);
  const [diagLoading, setDiagLoading] = useState(false);
  const [diagResult, setDiagResult] = useState<Record<string, unknown> | null>(null);
  const [testResult, setTestResult] = useState<Record<number, {
    ok: boolean;
    message: string;
    latencyMs?: number;
    model?: string;
    responsePreview?: string;
    tokenUsage?: { inputTokens: number | null; outputTokens: number | null };
    testedAt?: string;
  }>>({});

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [providersResponse, settingsResponse] = await Promise.all([
        fetch('/api/admin/ai-providers', { cache: 'no-store' }),
        fetch('/api/admin/ai-supervisor', { cache: 'no-store' }),
      ]);
      if (!providersResponse.ok) throw new Error(`Provider settings HTTP ${providersResponse.status}`);
      if (!settingsResponse.ok) throw new Error(`Supervisor settings HTTP ${settingsResponse.status}`);
      const data = await providersResponse.json() as { providers: Provider[]; advisory?: typeof advisory };
      const control = await settingsResponse.json() as { settings: SupervisorSettings };
      setProviders(data.providers ?? []);
      setAdvisory(data.advisory ?? null);
      const normalizedPrimaryId = control.settings.primaryProviderId !== null && control.settings.primaryProviderId !== undefined
        ? Number(control.settings.primaryProviderId)
        : null;
      setSupervisorSettings({
        ...control.settings,
        primaryProviderId: normalizedPrimaryId,
      });
      setSettingsDraft({
        emergencyStop: control.settings.emergencyStop,
        externalCallsEnabled: control.settings.externalCallsEnabled,
        executionMode: control.settings.executionMode,
        primaryProviderId: normalizedPrimaryId,
        dailyRequestLimit: control.settings.dailyRequestLimit,
        dailyTokenLimit: control.settings.dailyTokenLimit,
        dailySpendLimitUsd: control.settings.dailySpendLimitUsd,
        maxOutputTokens: control.settings.maxOutputTokens,
        requestTimeoutMs: control.settings.requestTimeoutMs,
        responseCacheTtlSeconds: control.settings.responseCacheTtlSeconds,
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    const refreshCatalogs = () => {
      for (const provider of providers) {
        void fetch(`/api/admin/ai-providers/${provider.id}/models?refresh=1`, {
          cache: 'no-store',
        }).catch(() => undefined);
      }
    };
    const timer = window.setInterval(refreshCatalogs, 24 * 60 * 60 * 1000);
    return () => window.clearInterval(timer);
  }, [providers]);

  const loadUsage = useCallback(async (from = usageFrom, to = usageTo) => {
    setUsageError('');
    try {
      const start = new Date(`${from}T00:00:00.000Z`).toISOString();
      const end = new Date(
        new Date(`${to}T00:00:00.000Z`).getTime() + 86400000,
      ).toISOString();
      const response = await fetch(
        `/api/admin/ai-usage?from=${encodeURIComponent(start)}&to=${encodeURIComponent(end)}`,
        { cache: 'no-store' },
      );
      const data = await response.json() as {
        error?: string;
        summary?: AiUsageSummary[];
      };
      if (!response.ok || !data.summary) {
        throw new Error(data.error ?? `HTTP ${response.status}`);
      }
      setUsageSummary(data.summary);
    } catch (e) {
      setUsageError(e instanceof Error ? e.message : 'Usage report unavailable.');
    }
  }, [usageFrom, usageTo]);

  useEffect(() => { void loadUsage(); }, [loadUsage]);

  async function handleSave(form: FormState & { id?: number }) {
    setSaving(true);
    setSaveError('');
    setSaveOk('');
    try {
      if (form.enabled && form.dailyTokenLimit < form.maxOutputTokens) {
        throw new Error(
          form.dailyTokenLimit === 0
            ? `Daily Token Limit is 0 (0 blocks all requests). Set at least ${form.maxOutputTokens} tokens before enabling.`
            : `Daily Token Limit (${form.dailyTokenLimit}) must be at least Max Output Tokens (${form.maxOutputTokens}) when enabled.`,
        );
      }
      const csrf = await getCsrf();
      const method = form.id ? 'PATCH' : 'POST';
      const payload = form.id ? form : { ...form, removeApiKey: undefined };
      const r = await fetch('/api/admin/ai-providers', {
        method,
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
        body: JSON.stringify(payload),
      });
      if (!r.ok) {
        const error = await r.json() as ApiErrorResponse;
        throw new Error(getApiErrorMessage(error, r.status));
      }
      setSaveOk(form.id ? 'Provider updated.' : 'Provider added.');
      setShowForm(false);
      setEditProvider(null);
      await load();
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : 'Save failed');
    } finally {
      setSaving(false);
    }
  }

  async function saveSupervisorSettings() {
    setSavingSettings(true);
    setSettingsMessage('');
    try {
      const csrf = await getCsrf();
      const response = await fetch('/api/admin/ai-supervisor', {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrf,
        },
        body: JSON.stringify(settingsDraft),
      });
      const data = await response.json() as ApiErrorResponse & {
        settings?: SupervisorSettings;
      };
      if (!response.ok || !data.settings) {
        throw new Error(getApiErrorMessage(data, response.status));
      }
      setSupervisorSettings(data.settings);
      setSettingsMessage('AI supervisor settings saved.');
      await load();
    } catch (e) {
      setSettingsMessage(e instanceof Error ? e.message : 'Settings save failed.');
    } finally {
      setSavingSettings(false);
    }
  }

  async function runAdvisory() {
    if (advisoryLock.current) return;

    advisoryLock.current = true;
    setRunningAdvisory(true);
    setAdvisoryMessage('');

    try {
      const csrf = await getCsrf();

      const response = await fetch('/api/admin/ai-providers', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrf,
        },
        body: JSON.stringify({ action: 'RUN_ADVISORY' }),
      });

      if (!response.ok) {
        const errBody = await response.json().catch(() => ({})) as ApiErrorResponse;
        throw new Error(getApiErrorMessage(errBody, response.status));
      }

      const data = await response.json() as {
        ok: boolean;
        advisory?: typeof advisory;
        externalEnabled?: boolean;
      };

      if (!data.ok || !data.advisory ||
          !Array.isArray(data.advisory.findings)) {
        throw new Error('Advisory evidence unavailable');
      }

      setAdvisory(data.advisory);

      setAdvisoryMessage(
        data.advisory.mode === 'AI_ASSISTED'
          ? 'AI-assisted advisory completed.'
          : data.externalEnabled
            ? 'Offline findings available. No AI explanation returned.'
            : 'Offline advisory completed. External AI is disabled.',
      );

    } catch {
      setAdvisoryMessage(
        'Advisory failed. Previous findings may be outdated.',
      );
    } finally {
      advisoryLock.current = false;
      setRunningAdvisory(false);
    }
  }

  async function handleTest(id: number) {
    setTestingId(id);
    setTestResult((prev) => ({ ...prev, [id]: { ok: false, message: 'Testing…' } }));
    try {
      const csrf = await getCsrf();
      const r = await fetch('/api/admin/ai-providers/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
        body: JSON.stringify({ providerId: id }),
      });
      const data = await r.json() as ApiErrorResponse & {
        ok?: boolean;
        latencyMs?: number;
        model?: string;
        responsePreview?: string;
        tokenUsage?: { inputTokens: number | null; outputTokens: number | null };
        testedAt?: string;
      };
      setTestResult((prev) => ({
        ...prev,
        [id]: {
          ok: r.ok && Boolean(data.ok),
          message: getApiErrorMessage(data, r.status),
          latencyMs: data.latencyMs,
          model: data.model,
          responsePreview: data.responsePreview,
          tokenUsage: data.tokenUsage,
          testedAt: data.testedAt,
        },
      }));
      await load(); // refresh usage & live provider status
      await loadUsage();
    } catch (e) {
      setTestResult((prev) => ({ ...prev, [id]: { ok: false, message: e instanceof Error ? e.message : 'Test failed' } }));
    } finally {
      setTestingId(null);
    }
  }

  async function handleToggleEnabled(provider: Provider) {
    const nextEnabled = !provider.enabled;
    setTogglingId(provider.id);
    setSaveError('');
    setSaveOk('');
    try {
      const csrf = await getCsrf();
      const r = await fetch('/api/admin/ai-providers', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
        body: JSON.stringify({ id: provider.id, action: 'TOGGLE_ENABLED', enabled: nextEnabled }),
      });
      const body = await r.json() as ApiErrorResponse & { ok?: boolean; enabled?: boolean };
      if (!r.ok || !body.ok) {
        throw new Error(getApiErrorMessage(body, r.status));
      }
      setSaveOk(`${provider.providerName} ${nextEnabled ? 'enabled' : 'disabled'}.`);
      await load();
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : 'Status update failed');
    } finally {
      setTogglingId(null);
    }
  }

  const activePrimary = providers.find(p => p.enabled && p.usage?.lastOkAt && (!p.usage.lastErrorAt || p.usage.lastOkAt > p.usage.lastErrorAt));
  const standby = providers.filter(p => p.enabled && p !== activePrimary);
  const offline = providers.filter(p => !p.enabled);

  return (
    <div id="ai-control-center" style={{ maxWidth: 960, margin: '0 auto', width: '100%' }}>
      <h2 style={{ fontSize: 20, fontWeight: 700, marginBottom: 4 }}>🤖 AI Control Center</h2>
      <AiAgentManagement providers={providers} />
      <section aria-label="Global AI controls" style={{ border: '1px solid var(--surface-border)', borderRadius: 10, padding: 16, margin: '16px 0' }}>
        <h3 style={{ marginTop: 0 }}>Global AI controls</h3>
        <p>
          External dispatch is fail-closed. The deployment gate, emergency stop,
          request/token limits, provider eligibility and budget must all permit a request.
        </p>
        <p role="status">
          Environment gate: {supervisorSettings?.environmentCallsEnabled ? 'enabled' : 'disabled'} ·
          Paid-call authorization: {supervisorSettings?.paidCallsAuthorized ? 'verified' : 'not authorized'} ·
          Free-use authorization: {supervisorSettings?.freeUseAuthorized ? 'verified' : 'not authorized'}
        </p>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(220px,1fr))', gap: 12, alignItems: 'start' }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 38, cursor: 'pointer', fontSize: 13 }}>
            <input
              type="checkbox"
              checked={settingsDraft.emergencyStop}
              onChange={event => setSettingsDraft({ ...settingsDraft, emergencyStop: event.target.checked })}
            />
            <span>Emergency Stop</span>
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 38, cursor: 'pointer', fontSize: 13 }}>
            <input
              type="checkbox"
              checked={settingsDraft.externalCallsEnabled}
              onChange={event => setSettingsDraft({ ...settingsDraft, externalCallsEnabled: event.target.checked })}
            />
            <span>Enable external provider calls</span>
          </label>
          <label>
            Execution mode
            <select
              value={settingsDraft.executionMode}
              onChange={event => setSettingsDraft({
                ...settingsDraft,
                executionMode: event.target.value as SupervisorSettingsInput['executionMode'],
              })}
            >
              <option value="SINGLE_PROVIDER">Single provider</option>
              <option value="AUTOMATIC_FAILOVER">Automatic failover</option>
              <option value="MULTI_AI_CONSENSUS">Multi-AI consensus</option>
            </select>
          </label>
          <label>
            Primary provider
            <select
              value={settingsDraft.primaryProviderId ?? ''}
              onChange={event => setSettingsDraft({
                ...settingsDraft,
                primaryProviderId: event.target.value ? Number(event.target.value) : null,
              })}
            >
              <option value="">Use provider priority</option>
              {providers.filter(provider => provider.enabled).map(provider => (
                <option key={provider.id} value={provider.id}>{provider.providerName}</option>
              ))}
            </select>
            <span style={{ color: 'var(--text-muted)', fontSize: 11 }}>
              Selected model: {settingsDraft.primaryProviderId
                ? providers.find(provider => provider.id === settingsDraft.primaryProviderId)?.modelName || '(not set)'
                : 'Provider priority'}
            </span>
          </label>
          <label>
            Daily request limit (0 = block)
            <input type="number" min={0} value={settingsDraft.dailyRequestLimit}
              onChange={event => setSettingsDraft({ ...settingsDraft, dailyRequestLimit: Number(event.target.value) || 0 })} />
          </label>
          <label>
            Daily token limit (0 = blocks all requests)
            <input type="number" min={0} value={settingsDraft.dailyTokenLimit}
              onChange={event => setSettingsDraft({ ...settingsDraft, dailyTokenLimit: Number(event.target.value) || 0 })} />
            {settingsDraft.dailyTokenLimit === 0 && (
              <span style={{ color: '#d97706', fontSize: 11 }}>0 blocks all requests. Enter a positive limit to allow external calls.</span>
            )}
          </label>
          <label>
            Daily spend limit (USD)
            <input type="number" min={0} step="0.01" value={settingsDraft.dailySpendLimitUsd}
              onChange={event => setSettingsDraft({ ...settingsDraft, dailySpendLimitUsd: Number(event.target.value) || 0 })} />
          </label>
          <label>
            Max output tokens
            <input type="number" min={1} max={8192} value={settingsDraft.maxOutputTokens}
              onChange={event => setSettingsDraft({ ...settingsDraft, maxOutputTokens: Number(event.target.value) || 256 })} />
          </label>
          <label>
            Request timeout (ms)
            <input type="number" min={1000} max={60000} value={settingsDraft.requestTimeoutMs}
              onChange={event => setSettingsDraft({ ...settingsDraft, requestTimeoutMs: Number(event.target.value) || 15000 })} />
          </label>
          <label>
            Response cache TTL (seconds)
            <input type="number" min={0} max={3600} value={settingsDraft.responseCacheTtlSeconds}
              onChange={event => setSettingsDraft({ ...settingsDraft, responseCacheTtlSeconds: Number(event.target.value) || 0 })} />
          </label>
        </div>
        <div style={{ marginTop: 14 }}>
          <button type="button" onClick={() => void saveSupervisorSettings()} disabled={savingSettings || loading}>
            {savingSettings ? 'Saving…' : 'Save & Apply AI Controls'}
          </button>
        </div>
        {settingsMessage && <p role="status">{settingsMessage}</p>}
        <p>Last persisted update: {supervisorSettings?.updatedAt ? formatDate(supervisorSettings.updatedAt) : 'unavailable'}</p>
      </section>
      <section aria-label="Advisory supervisor">
        <h3>Advisory supervisor</h3>

        <button
          type="button"
          disabled={runningAdvisory || loading}
          onClick={() => void runAdvisory()}
          style={{
            padding: '9px 18px',
            background: '#3b82f6',
            color: '#fff',
            border: 'none',
            borderRadius: 7,
            fontWeight: 700,
            cursor: runningAdvisory ? 'not-allowed' : 'pointer',
          }}
        >
          {runningAdvisory ? 'Analyzing...' : 'Run AI Advisory'}
        </button>

        {advisoryMessage && (
          <p role="status" aria-live="polite">
            {advisoryMessage}
          </p>
        )}

        <p>
          Manual analysis only. External AI requires server approval
          and an available estimated-cost budget.
          AI cannot execute trades or change financial records.
        </p>
        {advisory ? (
          <>
            <p>
              Demo evidence from up to 100 recent closed trades
              and the worker heartbeat.
            </p>

            <p>
              Mode: <b>{advisory.mode === 'AI_ASSISTED'
                ? 'AI-assisted'
                : 'Offline'}</b>
            </p>

            <h4>Rule-based findings</h4>
            <p>{advisory.sampled} closed trades sampled.</p>
            {advisory.findings.length ? (
              <ul>{advisory.findings.map(({ role, code }) => (
                <li key={code}>{role.replaceAll('_', ' ')} · {code.replaceAll('_', ' ')}</li>
              ))}</ul>
            ) : <p>No findings in the sample.</p>}

            <h4>Structured advisory report</h4>
            <p>
              Deterministic evidence, advisory findings, and signal references are kept separate.
            </p>
            {advisory.reportSections?.length ? (
              <table style={{ width: '100%', borderCollapse: 'collapse', marginBottom: 12 }}>
                <thead>
                  <tr>
                    <th style={{ textAlign: 'left', borderBottom: '1px solid var(--surface-border)' }}>Section</th>
                    <th style={{ textAlign: 'left', borderBottom: '1px solid var(--surface-border)' }}>Status</th>
                    <th style={{ textAlign: 'right', borderBottom: '1px solid var(--surface-border)' }}>References</th>
                  </tr>
                </thead>
                <tbody>
                  {advisory.reportSections.map(section => (
                    <tr key={section.name}>
                      <td>{section.name}</td>
                      <td>{section.status}</td>
                      <td style={{ textAlign: 'right' }}>{section.referenceCount}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : null}
            {advisory.signalReferences?.length ? (
              <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead>
                  <tr>
                    <th style={{ textAlign: 'left', borderBottom: '1px solid var(--surface-border)' }}>Signal</th>
                    <th style={{ textAlign: 'left', borderBottom: '1px solid var(--surface-border)' }}>Symbol</th>
                    <th style={{ textAlign: 'left', borderBottom: '1px solid var(--surface-border)' }}>Side</th>
                    <th style={{ textAlign: 'left', borderBottom: '1px solid var(--surface-border)' }}>Timeframe</th>
                    <th style={{ textAlign: 'left', borderBottom: '1px solid var(--surface-border)' }}>Event</th>
                  </tr>
                </thead>
                <tbody>
                  {advisory.signalReferences.map(signal => (
                    <tr key={signal.id}>
                      <td>{signal.id}</td>
                      <td>{signal.symbol}</td>
                      <td>{signal.side}</td>
                      <td>{signal.timeframe}</td>
                      <td>{signal.eventType ?? 'REFERENCE'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p>Signal references unavailable in this offline sample.</p>
            )}

            {advisory.mode === 'AI_ASSISTED' &&
              advisory.explanations?.length ? (
                <div>
                  <h4>AI explanations</h4>
                  <p>
                    Advisory only. These explanations are not
                    verified financial evidence.
                  </p>
                  {advisory.explanations.map((explanation, index) => (
                    <p key={index}>{explanation}</p>
                  ))}
                </div>
              ) : null}
          </>
        ) : <p>Advisory evidence unavailable.</p>}
      </section>
      <section aria-label="AI usage reports" style={{ border: '1px solid var(--surface-border)', borderRadius: 10, padding: 16, margin: '16px 0' }}>
        <h3 style={{ marginTop: 0 }}>AI usage reports</h3>
        <p>Recorded provider events only. Costs are reserved estimates; reported billing data is not verified. Token counts are unknown when providers do not return them.</p>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'end' }}>
          <label>From <input type="date" value={usageFrom} onChange={event => setUsageFrom(event.target.value)} /></label>
          <label>To <input type="date" value={usageTo} onChange={event => setUsageTo(event.target.value)} /></label>
          <button type="button" onClick={() => {
            const today = new Date().toISOString().slice(0, 10);
            setUsageFrom(today);
            setUsageTo(today);
            void loadUsage(today, today);
          }}>Daily</button>
          <button type="button" onClick={() => {
            const today = new Date();
            const from = new Date(today.getTime() - 6 * 86400000).toISOString().slice(0, 10);
            const to = today.toISOString().slice(0, 10);
            setUsageFrom(from);
            setUsageTo(to);
            void loadUsage(from, to);
          }}>Weekly</button>
          <button type="button" onClick={() => {
            const today = new Date();
            const from = new Date(today.getTime() - 29 * 86400000).toISOString().slice(0, 10);
            const to = today.toISOString().slice(0, 10);
            setUsageFrom(from);
            setUsageTo(to);
            void loadUsage(from, to);
          }}>Monthly</button>
          <button type="button" onClick={() => void loadUsage()}>Refresh</button>
          <a
            href={usageFrom && usageTo
              ? `/api/admin/ai-usage?from=${encodeURIComponent(new Date(`${usageFrom}T00:00:00.000Z`).toISOString())}&to=${encodeURIComponent(new Date(new Date(`${usageTo}T00:00:00.000Z`).getTime() + 86400000).toISOString())}&format=csv`
              : '/api/admin/ai-usage?format=csv'}
          >Export complete CSV</a>
        </div>
        {usageError && <p role="alert">{usageError}</p>}
        <div style={{ overflowX: 'auto', marginTop: 12 }}>
          <table>
            <thead>
              <tr>
                <th>Provider</th><th>Requests</th><th>Success / failure</th>
                <th>Tokens in / out</th><th>Reserved estimate</th>
                <th>Reported cost</th><th>Cache / failover / rate limit</th>
                <th>Avg response</th>
              </tr>
            </thead>
            <tbody>
              {usageSummary.map(row => (
                <tr key={`${row.provider_id ?? 'removed'}-${row.provider_type}`}>
                  <td>{row.provider_name} ({row.provider_type})</td>
                  <td>{row.requests_total}</td>
                  <td>{row.requests_successful} / {row.requests_failed}</td>
                  <td>{row.input_tokens ?? 'unknown'} / {row.output_tokens ?? 'unknown'}</td>
                  <td>{row.estimated_cost_usd === null ? 'unknown' : `$${Number(row.estimated_cost_usd).toFixed(6)}`}</td>
                  <td>{row.reported_cost_usd === null ? 'not supplied' : `$${Number(row.reported_cost_usd).toFixed(6)}`}</td>
                  <td>{row.cache_hits} / {row.failover_events} / {row.rate_limit_events}</td>
                  <td>{row.average_response_ms === null ? 'unknown' : `${row.average_response_ms}ms`}</td>
                </tr>
              ))}
              {!usageSummary.length && (
                <tr><td colSpan={8}>No recorded provider usage for this period.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
      <p style={{ color: 'var(--text-muted)', fontSize: 13, marginBottom: 20 }}>
        AI Provider & Failover Management — configure, test and monitor all AI provider integrations.
        API keys are encrypted at rest with AES-256-GCM and never returned to the browser.
      </p>

      {/* Status Summary */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 12, marginBottom: 20 }}>
        {[
          { label: 'Preferred tested provider', count: activePrimary ? 1 : 0, color: '#10b981' },
          { label: 'Other enabled providers', count: standby.length, color: '#3b82f6' },
          { label: 'Disabled providers', count: offline.length, color: '#6b7280' },
        ].map(({ label, count, color }) => (
          <div key={label} style={{ background: 'var(--surface)', border: '1px solid var(--surface-border)', borderRadius: 8, padding: '12px 16px', textAlign: 'center' }}>
            <div style={{ fontSize: 24, fontWeight: 800, color }}>{count}</div>
            <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>{label}</div>
          </div>
        ))}
      </div>

      {/* Errors / Success */}
      {error && <div style={{ padding: '10px 14px', background: 'rgba(239,68,68,0.1)', border: '1px solid rgba(239,68,68,0.3)', borderRadius: 7, color: '#ef4444', marginBottom: 12, fontSize: 13 }}>⚠ {error}</div>}
      {saveError && <div style={{ padding: '10px 14px', background: 'rgba(239,68,68,0.1)', border: '1px solid rgba(239,68,68,0.3)', borderRadius: 7, color: '#ef4444', marginBottom: 12, fontSize: 13 }}>⚠ {saveError}</div>}
      {saveOk && <div style={{ padding: '10px 14px', background: 'rgba(16,185,129,0.1)', border: '1px solid rgba(16,185,129,0.3)', borderRadius: 7, color: '#10b981', marginBottom: 12, fontSize: 13 }}>✓ {saveOk}</div>}

      {/* Test results */}
      {Object.entries(testResult).map(([id, result]) => (
        <div key={id} style={{ padding: '10px 14px', background: result.ok ? 'rgba(16,185,129,0.08)' : 'rgba(239,68,68,0.08)', border: `1px solid ${result.ok ? 'rgba(16,185,129,0.3)' : 'rgba(239,68,68,0.3)'}`, borderRadius: 6, marginBottom: 8, fontSize: 12, color: result.ok ? '#10b981' : '#ef4444' }}>
          <div>
            <strong>{result.ok ? '✓' : '✗'} Provider #{id}:</strong> {result.message}
            {result.latencyMs ? ` (${result.latencyMs}ms)` : ''}
          </div>
          {result.ok && result.responsePreview && (
            <div style={{ marginTop: 4, color: 'var(--text-secondary)' }}>
              Model reply: &ldquo;{result.responsePreview}&rdquo;
              {result.tokenUsage && (result.tokenUsage.inputTokens !== null || result.tokenUsage.outputTokens !== null) && (
                <span> · Tokens in/out: {result.tokenUsage.inputTokens ?? '—'} / {result.tokenUsage.outputTokens ?? '—'}</span>
              )}
              {result.testedAt && <span> · Tested: {formatDate(result.testedAt)}</span>}
            </div>
          )}
        </div>
      ))}

      {/* Add button */}
      {!showForm && !editProvider && (
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 16 }}>
          <button type="button" onClick={() => { setSaveError(''); setSaveOk(''); setShowForm(true); }}
            style={{ padding: '9px 18px', background: '#3b82f6', color: '#fff', border: 'none', borderRadius: 7, fontWeight: 700, cursor: 'pointer', fontSize: 13 }}>
            + Add AI Provider
          </button>
          <button type="button" disabled={diagLoading} onClick={async () => {
            setDiagLoading(true);
            try {
              const res = await fetch('/api/admin/ai-providers/diagnostics', { cache: 'no-store' });
              const data = await res.json() as Record<string, unknown>;
              setDiagResult(data);
            } catch (err) {
              setDiagResult({ ok: false, error: err instanceof Error ? err.message : 'Diagnostics failed' });
            } finally {
              setDiagLoading(false);
            }
          }}
            style={{ padding: '9px 16px', background: 'var(--surface-raised)', border: '1px solid var(--surface-border)', color: 'var(--text)', borderRadius: 7, fontWeight: 600, cursor: diagLoading ? 'not-allowed' : 'pointer', fontSize: 13 }}>
            {diagLoading ? 'Diagnosing…' : '🔍 Diagnose Outbound & Gemini'}
          </button>
        </div>
      )}
      {diagResult && (
        <pre style={{ fontSize: 11, background: 'var(--surface-raised)', padding: 12, borderRadius: 8, overflowX: 'auto', marginBottom: 16 }}>
          {JSON.stringify(diagResult, null, 2)}
        </pre>
      )}

      {/* Add / Edit Form */}
      {(showForm || editProvider) && (
        <div style={{ marginBottom: 20 }}>
          <ProviderForm
            key={editProvider ? `edit-${editProvider.id}` : 'new'}
            paidCallsAuthorized={Boolean(supervisorSettings?.paidCallsAuthorized)}
            freeUseAuthorized={Boolean(supervisorSettings?.freeUseAuthorized)}
            initial={editProvider ? {
              id: editProvider.id,
              providerName: editProvider.providerName,
              providerType: editProvider.providerType,
              apiBaseUrl: editProvider.apiBaseUrl,
              apiKey: '',
              removeApiKey: false,
              modelName: editProvider.modelName,
              apiVersion: editProvider.apiVersion,
              priority: editProvider.priority,
              enabled: editProvider.enabled,
              isFreeTier: editProvider.isFreeTier,
              dailyRequestLimit: editProvider.dailyRequestLimit,
              dailyTokenLimit: editProvider.dailyTokenLimit,
              maxOutputTokens: editProvider.maxOutputTokens,
              monthlyCostLimitUsd: editProvider.monthlyCostLimitUsd,
              timeoutMs: editProvider.timeoutMs,
              cooldownMs: editProvider.cooldownMs,
              failuresBeforeOpen: editProvider.failuresBeforeOpen,
            } : null}
            onSave={handleSave}
            onCancel={() => { setShowForm(false); setEditProvider(null); }}
            saving={saving}
          />
        </div>
      )}

      {/* Provider cards */}
      {loading ? (
        <p style={{ color: 'var(--text-muted)', fontSize: 13 }}>Loading providers…</p>
      ) : providers.length === 0 ? (
        <div style={{ padding: 24, textAlign: 'center', color: 'var(--text-muted)', border: '1px dashed var(--surface-border)', borderRadius: 10 }}>
          No AI providers configured yet. Add your first provider above.
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {providers.map((p) => (
            <ProviderCard
              key={p.id}
              provider={p}
              onEdit={(prov) => { setSaveError(''); setSaveOk(''); setEditProvider(prov); setShowForm(false); }}
              onToggleEnabled={(prov) => void handleToggleEnabled(prov)}
              onTest={handleTest}
              testingId={testingId}
              togglingId={togglingId}
            />
          ))}
        </div>
      )}

      <div style={{ marginTop: 20, padding: '12px 16px', background: 'var(--surface-raised)', borderRadius: 8, fontSize: 12, color: 'var(--text-muted)' }}>
        <b>Failover order:</b> Providers are tried lowest priority number first. Circuit breaker opens after {providers[0]?.failuresBeforeOpen ?? 3} failures and recovers after cooldown.
        When all providers fail, the core trading engine continues independently without AI analysis.
      </div>
    </div>
  );
}
