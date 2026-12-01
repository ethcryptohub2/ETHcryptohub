'use client';

/**
 * AI Control Center — Admin Dynamic AI Provider Management UI
 * Task 6: Add, edit, replace keys, enable/disable, priority, test connection,
 * failover status, usage tracking, encrypted storage.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { AiAgentManagement } from './ai-agent-management';

const PROVIDER_TYPES = [
  'OPENAI', 'GEMINI', 'DEEPSEEK', 'GROQ', 'OPENROUTER',
  'XAI', 'ANTHROPIC', 'OLLAMA', 'CUSTOM',
] as const;
type ProviderType = typeof PROVIDER_TYPES[number];

type ProviderUsage = {
  requestsTotal: number;
  requestsOk: number;
  requestsFailed: number;
  estimatedCostUsd: number;
  lastError: string | null;
  lastOkAt: string | null;
  lastErrorAt: string | null;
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
  usage: ProviderUsage | null;
};

type FormState = Omit<Provider, 'id' | 'apiKeyMasked' | 'hasApiKey' | 'createdAt' | 'updatedAt' | 'usage'> & {
  apiKey: string; // plaintext, never stored; empty = keep existing
  removeApiKey?: boolean;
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
  XAI: 'https://api.x.ai/v1',
  ANTHROPIC: 'https://api.anthropic.com/v1',
  OLLAMA: 'http://localhost:11434',
  CUSTOM: '',
};

async function getCsrf(): Promise<string> {
  const r = await fetch('/api/csrf', { cache: 'no-store' });
  const b = await r.json() as { data?: { csrfToken: string } };
  if (!r.ok || !b.data) throw new Error('CSRF unavailable');
  return b.data.csrfToken;
}

function statusDot(provider: Provider) {
  if (!provider.enabled) return { color: '#6b7280', label: 'Disabled' };
  const u = provider.usage;
  if (!u) return { color: '#3b82f6', label: 'No data yet' };
  if (u.lastErrorAt && (!u.lastOkAt || u.lastErrorAt > u.lastOkAt)) {
    return { color: '#ef4444', label: 'Error' };
  }
  if (u.requestsFailed > 0 && u.requestsFailed / (u.requestsTotal || 1) > 0.5) {
    return { color: '#f59e0b', label: 'Degraded' };
  }
  if (u.lastOkAt) return { color: '#10b981', label: 'Healthy' };
  return { color: '#6b7280', label: 'Standby' };
}

function formatDate(iso: string | null) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString();
}

function ProviderCard({ provider, onEdit, onDelete, onTest, testingId }: {
  provider: Provider;
  onEdit: (p: Provider) => void;
  onDelete: (id: number) => void;
  onTest: (id: number) => void;
  testingId: number | null;
}) {
  const dot = statusDot(provider);
  const isTesting = testingId === provider.id;
  const u = provider.usage;

  return (
    <div style={{
      border: `1.5px solid ${provider.enabled ? 'var(--surface-border)' : 'rgba(107,114,128,0.3)'}`,
      borderRadius: 10,
      padding: 16,
      background: provider.enabled ? 'var(--surface)' : 'rgba(0,0,0,0.03)',
      opacity: provider.enabled ? 1 : 0.75,
      position: 'relative',
    }}>
      {/* Priority badge */}
      <span style={{
        position: 'absolute', top: 10, right: 10,
        background: 'var(--surface-raised)', borderRadius: 4,
        padding: '2px 7px', fontSize: 11, fontWeight: 700, color: 'var(--text-muted)',
      }}>P{provider.priority}</span>

      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 8 }}>
        {/* Status dot */}
        <span style={{ width: 10, height: 10, borderRadius: '50%', background: dot.color, flexShrink: 0 }} title={dot.label} />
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

      <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 10, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '3px 16px' }}>
        <span>Model: <b style={{ color: 'var(--text)' }}>{provider.modelName}</b></span>
        <span>Key: <b style={{ color: 'var(--text)' }}>{provider.apiKeyMasked}</b></span>
        <span>Timeout: {provider.timeoutMs}ms</span>
        <span>Daily limit: {provider.dailyRequestLimit} req</span>
        <span>Cooldown: {provider.cooldownMs}ms</span>
        <span>Cost cap: ${provider.monthlyCostLimitUsd}/mo</span>
      </div>

      {/* Usage stats */}
      {u && (
        <div style={{ fontSize: 11, background: 'var(--surface-raised)', borderRadius: 6, padding: '7px 10px', marginBottom: 10, display: 'grid', gridTemplateColumns: 'repeat(4,1fr)', gap: 6 }}>
          <div><div style={{ color: 'var(--text-muted)' }}>Total</div><b>{u.requestsTotal}</b></div>
          <div><div style={{ color: '#10b981' }}>OK</div><b style={{ color: '#10b981' }}>{u.requestsOk}</b></div>
          <div><div style={{ color: '#ef4444' }}>Failed</div><b style={{ color: '#ef4444' }}>{u.requestsFailed}</b></div>
          <div><div style={{ color: 'var(--text-muted)' }}>Reserved estimate</div><b>${u.estimatedCostUsd.toFixed(4)}</b></div>
          {u.lastOkAt && <div style={{ gridColumn: '1/-1', color: '#10b981' }}>✓ Last OK: {formatDate(u.lastOkAt)}</div>}
          {u.lastError && <div style={{ gridColumn: '1/-1', color: '#ef4444' }}>⚠ {u.lastError.slice(0, 100)}</div>}
        </div>
      )}

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <button
          type="button"
          onClick={() => onTest(provider.id)}
          disabled={isTesting || !provider.enabled || (!provider.hasApiKey && provider.providerType !== 'OLLAMA')}
          style={{
            padding: '5px 12px', fontSize: 12, borderRadius: 6,
            background: isTesting ? 'var(--surface-raised)' : '#3b82f6', color: '#fff',
            border: 'none', cursor: isTesting ? 'not-allowed' : 'pointer', fontWeight: 600,
          }}
        >
          {isTesting ? '⟳ Testing…' : '⚡ Test Connection'}
        </button>
        <button type="button" onClick={() => onEdit(provider)}
          style={{ padding: '5px 12px', fontSize: 12, borderRadius: 6, background: 'var(--surface-raised)', border: '1px solid var(--surface-border)', cursor: 'pointer', fontWeight: 600 }}>
          Edit
        </button>
        <button type="button" disabled={!provider.enabled} onClick={() => onDelete(provider.id)}
          style={{ padding: '5px 12px', fontSize: 12, borderRadius: 6, background: 'rgba(239,68,68,0.1)', border: '1px solid rgba(239,68,68,0.3)', color: '#ef4444', cursor: 'pointer', fontWeight: 600 }}>
          Disable
        </button>
      </div>
    </div>
  );
}

function ProviderForm({ initial, onSave, onCancel, saving }: {
  initial: (FormState & { id?: number }) | null;
  onSave: (data: FormState & { id?: number }) => void;
  onCancel: () => void;
  saving: boolean;
}) {
  const [form, setForm] = useState<FormState & { id?: number }>(initial ?? DEFAULTS);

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
  }

  const isEdit = Boolean(form.id);

  return (
    <div style={{ border: '1.5px solid #3b82f6', borderRadius: 10, padding: 20, background: 'var(--surface)' }}>
      <h3 style={{ margin: '0 0 16px', fontSize: 15, fontWeight: 700 }}>
        {isEdit ? '✏️ Edit Provider' : '+ Add New Provider'}
      </h3>

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
          <span style={{ fontWeight: 600, color: 'var(--text-muted)' }}>Provider Display Name *</span>
          <input value={form.providerName} onChange={(e) => set('providerName', e.target.value)} placeholder="e.g. OpenAI GPT-4o" style={{ padding: '7px 10px', borderRadius: 6, border: '1px solid var(--surface-border)', background: 'var(--surface-raised)', color: 'var(--text)', fontSize: 13 }} />
        </label>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
          <span style={{ fontWeight: 600, color: 'var(--text-muted)' }}>Provider Type *</span>
          <select value={form.providerType} onChange={(e) => handleTypeChange(e.target.value as ProviderType)} style={{ padding: '7px 10px', borderRadius: 6, border: '1px solid var(--surface-border)', background: 'var(--surface-raised)', color: 'var(--text)', fontSize: 13 }}>
            {PROVIDER_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
          </select>
        </label>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12, gridColumn: '1/-1' }}>
          <span style={{ fontWeight: 600, color: 'var(--text-muted)' }}>API Base URL *</span>
          <input value={form.apiBaseUrl} onChange={(e) => set('apiBaseUrl', e.target.value)} placeholder="https://api.openai.com/v1" style={{ padding: '7px 10px', borderRadius: 6, border: '1px solid var(--surface-border)', background: 'var(--surface-raised)', color: 'var(--text)', fontSize: 13 }} />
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
          }))} placeholder={isEdit ? '•••• (keep existing key)' : 'sk-...'} autoComplete="new-password" style={{ padding: '7px 10px', borderRadius: 6, border: '1px solid var(--surface-border)', background: 'var(--surface-raised)', color: 'var(--text)', fontSize: 13 }} />
          <span style={{ color: '#6b7280', fontSize: 11 }}>Encrypted at rest with AES-256-GCM. Never returned to browser. Local Ollama does not require a key.</span>
          {isEdit && (
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, color: 'var(--text-muted)', marginTop: 2 }}>
              <input
                type="checkbox"
                checked={Boolean(form.removeApiKey)}
                onChange={(event) => setForm((prev) => ({
                  ...prev,
                  removeApiKey: event.target.checked,
                  apiKey: event.target.checked ? '' : prev.apiKey,
                }))}
              />
              Remove existing API key
            </label>
          )}
        </label>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
          <span style={{ fontWeight: 600, color: 'var(--text-muted)' }}>Model ID from provider documentation *</span>
          <input value={form.modelName} onChange={(e) => set('modelName', e.target.value)} placeholder="Enter a currently supported model ID" style={{ padding: '7px 10px', borderRadius: 6, border: '1px solid var(--surface-border)', background: 'var(--surface-raised)', color: 'var(--text)', fontSize: 13 }} />
        </label>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
          <span style={{ fontWeight: 600, color: 'var(--text-muted)' }}>API Version (optional)</span>
          <input value={form.apiVersion} onChange={(e) => set('apiVersion', e.target.value)} placeholder="2024-02-15-preview" style={{ padding: '7px 10px', borderRadius: 6, border: '1px solid var(--surface-border)', background: 'var(--surface-raised)', color: 'var(--text)', fontSize: 13 }} />
        </label>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
          <span style={{ fontWeight: 600, color: 'var(--text-muted)' }}>Failover Priority (1=highest)</span>
          <input type="number" min={1} max={100} value={form.priority} onChange={(e) => set('priority', parseInt(e.target.value) || 1)} style={{ padding: '7px 10px', borderRadius: 6, border: '1px solid var(--surface-border)', background: 'var(--surface-raised)', color: 'var(--text)', fontSize: 13 }} />
        </label>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
          <span style={{ fontWeight: 600, color: 'var(--text-muted)' }}>Daily Request Limit</span>
          <input type="number" min={1} max={10000} value={form.dailyRequestLimit} onChange={(e) => set('dailyRequestLimit', parseInt(e.target.value) || 1)} style={{ padding: '7px 10px', borderRadius: 6, border: '1px solid var(--surface-border)', background: 'var(--surface-raised)', color: 'var(--text)', fontSize: 13 }} />
        </label>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
          <span style={{ fontWeight: 600, color: 'var(--text-muted)' }}>Daily Token Limit (0 = block)</span>
          <input type="number" min={0} max={10000000} value={form.dailyTokenLimit} onChange={(e) => set('dailyTokenLimit', parseInt(e.target.value) || 0)} style={{ padding: '7px 10px', borderRadius: 6, border: '1px solid var(--surface-border)', background: 'var(--surface-raised)', color: 'var(--text)', fontSize: 13 }} />
        </label>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
          <span style={{ fontWeight: 600, color: 'var(--text-muted)' }}>Maximum Output Tokens</span>
          <input type="number" min={1} max={8192} value={form.maxOutputTokens} onChange={(e) => set('maxOutputTokens', parseInt(e.target.value) || 256)} style={{ padding: '7px 10px', borderRadius: 6, border: '1px solid var(--surface-border)', background: 'var(--surface-raised)', color: 'var(--text)', fontSize: 13 }} />
        </label>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
          <span style={{ fontWeight: 600, color: 'var(--text-muted)' }}>Monthly Spend Cap (USD)</span>
          <input type="number" min={0} max={1000} step={0.5} value={form.monthlyCostLimitUsd} onChange={(e) => set('monthlyCostLimitUsd', parseFloat(e.target.value) || 0)} style={{ padding: '7px 10px', borderRadius: 6, border: '1px solid var(--surface-border)', background: 'var(--surface-raised)', color: 'var(--text)', fontSize: 13 }} />
        </label>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
          <span style={{ fontWeight: 600, color: 'var(--text-muted)' }}>Timeout (ms)</span>
          <input type="number" min={1000} max={60000} value={form.timeoutMs} onChange={(e) => set('timeoutMs', parseInt(e.target.value) || 15000)} style={{ padding: '7px 10px', borderRadius: 6, border: '1px solid var(--surface-border)', background: 'var(--surface-raised)', color: 'var(--text)', fontSize: 13 }} />
        </label>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
          <span style={{ fontWeight: 600, color: 'var(--text-muted)' }}>Cooldown (ms)</span>
          <input type="number" min={100} max={60000} value={form.cooldownMs} onChange={(e) => set('cooldownMs', parseInt(e.target.value) || 5000)} style={{ padding: '7px 10px', borderRadius: 6, border: '1px solid var(--surface-border)', background: 'var(--surface-raised)', color: 'var(--text)', fontSize: 13 }} />
        </label>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
          <span style={{ fontWeight: 600, color: 'var(--text-muted)' }}>Failures before circuit-break</span>
          <input type="number" min={1} max={20} value={form.failuresBeforeOpen} onChange={(e) => set('failuresBeforeOpen', parseInt(e.target.value) || 3)} style={{ padding: '7px 10px', borderRadius: 6, border: '1px solid var(--surface-border)', background: 'var(--surface-raised)', color: 'var(--text)', fontSize: 13 }} />
        </label>

        <div style={{ display: 'flex', gap: 16, gridColumn: '1/-1', flexWrap: 'wrap' }}>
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

      <div style={{ display: 'flex', gap: 10, marginTop: 18 }}>
        <button type="button" onClick={() => onSave(form)} disabled={saving}
          style={{ padding: '9px 20px', background: '#3b82f6', color: '#fff', border: 'none', borderRadius: 7, fontWeight: 700, cursor: saving ? 'not-allowed' : 'pointer', fontSize: 13 }}>
          {saving ? 'Saving…' : '💾 Save & Apply'}
        </button>
        <button type="button" onClick={onCancel}
          style={{ padding: '9px 16px', background: 'var(--surface-raised)', border: '1px solid var(--surface-border)', borderRadius: 7, fontWeight: 600, cursor: 'pointer', fontSize: 13 }}>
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
  const [testResult, setTestResult] = useState<Record<number, { ok: boolean; message: string; latencyMs?: number }>>({});
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);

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
      };
      setTestResult((prev) => ({
        ...prev,
        [id]: {
          ok: r.ok && Boolean(data.ok),
          message: getApiErrorMessage(data, r.status),
          latencyMs: data.latencyMs,
        },
      }));
      await load(); // refresh usage
    } catch (e) {
      setTestResult((prev) => ({ ...prev, [id]: { ok: false, message: e instanceof Error ? e.message : 'Test failed' } }));
    } finally {
      setTestingId(null);
    }
  }

  async function handleDelete(id: number) {
    if (confirmDeleteId !== id) { setConfirmDeleteId(id); return; }
    setConfirmDeleteId(null);
    try {
      const csrf = await getCsrf();
      const r = await fetch(`/api/admin/ai-providers?id=${id}`, {
        method: 'DELETE',
        headers: { 'X-CSRF-Token': csrf },
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      await load();
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : 'Disable failed');
    }
  }

  const activePrimary = providers.find(p => p.enabled && p.usage?.lastOkAt && (!p.usage.lastErrorAt || p.usage.lastOkAt > p.usage.lastErrorAt));
  const standby = providers.filter(p => p.enabled && p !== activePrimary);
  const offline = providers.filter(p => !p.enabled);

  return (
    <div id="ai-control-center" style={{ maxWidth: 900, margin: '0 auto' }}>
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
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(210px,1fr))', gap: 12 }}>
          <label>
            <input
              type="checkbox"
              checked={settingsDraft.emergencyStop}
              onChange={event => setSettingsDraft({ ...settingsDraft, emergencyStop: event.target.checked })}
            /> Emergency Stop
          </label>
          <label>
            <input
              type="checkbox"
              checked={settingsDraft.externalCallsEnabled}
              onChange={event => setSettingsDraft({ ...settingsDraft, externalCallsEnabled: event.target.checked })}
            /> Enable external provider calls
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
          </label>
          <label>
            Daily request limit
            <input type="number" min={0} value={settingsDraft.dailyRequestLimit}
              onChange={event => setSettingsDraft({ ...settingsDraft, dailyRequestLimit: Number(event.target.value) || 0 })} />
          </label>
          <label>
            Daily token limit
            <input type="number" min={0} value={settingsDraft.dailyTokenLimit}
              onChange={event => setSettingsDraft({ ...settingsDraft, dailyTokenLimit: Number(event.target.value) || 0 })} />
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
        <button type="button" onClick={() => void saveSupervisorSettings()} disabled={savingSettings || loading}>
          {savingSettings ? 'Saving…' : 'Save & Apply AI Controls'}
        </button>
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
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3,1fr)', gap: 12, marginBottom: 20 }}>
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
        <div key={id} style={{ padding: '8px 12px', background: result.ok ? 'rgba(16,185,129,0.08)' : 'rgba(239,68,68,0.08)', border: `1px solid ${result.ok ? 'rgba(16,185,129,0.3)' : 'rgba(239,68,68,0.3)'}`, borderRadius: 6, marginBottom: 8, fontSize: 12, color: result.ok ? '#10b981' : '#ef4444' }}>
          {result.ok ? '✓' : '✗'} Provider #{id}: {result.message}{result.latencyMs ? ` (${result.latencyMs}ms)` : ''}
        </div>
      ))}

      {/* Add button */}
      {!showForm && !editProvider && (
        <button type="button" onClick={() => { setSaveError(''); setSaveOk(''); setShowForm(true); }}
          style={{ padding: '9px 18px', background: '#3b82f6', color: '#fff', border: 'none', borderRadius: 7, fontWeight: 700, cursor: 'pointer', fontSize: 13, marginBottom: 16 }}>
          + Add AI Provider
        </button>
      )}

      {/* Add / Edit Form */}
      {(showForm || editProvider) && (
        <div style={{ marginBottom: 20 }}>
          <ProviderForm
            key={editProvider ? `edit-${editProvider.id}` : 'new'}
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
            <div key={p.id}>
              {confirmDeleteId === p.id && (
                <div style={{ padding: '10px 14px', background: 'rgba(239,68,68,0.1)', border: '1px solid #ef4444', borderRadius: 7, marginBottom: 6, fontSize: 13, display: 'flex', gap: 10, alignItems: 'center' }}>
                  <span style={{ color: '#ef4444', flex: 1 }}>Disable &quot;{p.providerName}&quot;? Configuration and usage history will be preserved.</span>
                  <button type="button" onClick={() => handleDelete(p.id)} style={{ padding: '4px 12px', background: '#ef4444', color: '#fff', border: 'none', borderRadius: 5, cursor: 'pointer', fontWeight: 700, fontSize: 12 }}>Confirm Disable</button>
                  <button type="button" onClick={() => setConfirmDeleteId(null)} style={{ padding: '4px 10px', background: 'var(--surface-raised)', border: '1px solid var(--surface-border)', borderRadius: 5, cursor: 'pointer', fontSize: 12 }}>Cancel</button>
                </div>
              )}
              <ProviderCard
                provider={p}
                onEdit={(prov) => { setSaveError(''); setSaveOk(''); setEditProvider(prov); setShowForm(false); }}
                onDelete={handleDelete}
                onTest={handleTest}
                testingId={testingId}
              />
            </div>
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
