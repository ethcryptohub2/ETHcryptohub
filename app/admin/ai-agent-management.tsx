'use client';

import { useCallback, useEffect, useState } from 'react';
import { agentRoles } from '../../lib/ai/agent-config';

const roles = [...agentRoles];

type Agent = {
  id: number;
  agentName: string;
  agentRole: string;
  providerId: string | null;
  providerName?: string | null;
  providerEnabled?: boolean;
  providerModel?: string | null;
  priority: number;
  enabled: boolean;
  scheduleIntervalSeconds: number;
  quotaDaily: number;
  runsToday?: number;
  runtimeStatus?: string;
  runtimeReason?: string;
  lastRunAt?: string | null;
  lastHeartbeatAt?: string | null;
  lastStatus?: string | null;
  lastError?: string | null;
};

const defaults: Agent = {
  id: 0,
  agentName: '',
  agentRole: 'TRADE_GUARDIAN',
  providerId: null,
  priority: 10,
  enabled: false,
  scheduleIntervalSeconds: 900,
  quotaDaily: 20,
};

export function AiAgentManagement({ providers }: {
  providers: { id: number; providerName: string; modelName: string }[];
}) {
  const [agents, setAgents] = useState<Agent[]>([]);
  const [runtimeMode, setRuntimeMode] = useState<string>('OFFLINE_CONFIGURATION');
  const [runtimeConnected, setRuntimeConnected] = useState<boolean>(false);
  const [runtimeReason, setRuntimeReason] = useState<string>('');
  const [form, setForm] = useState<Agent>(defaults);
  const [message, setMessage] = useState('');
  const [available, setAvailable] = useState(false);
  const [saving, setSaving] = useState(false);
  const [runningId, setRunningId] = useState<number | null>(null);

  const load = useCallback(async () => {
    try {
      const result = await fetch('/api/admin/ai-agents', {
        cache: 'no-store',
      });

      if (!result.ok) throw new Error('Unavailable');

      const body = await result.json();
      setAgents(body.agents ?? []);
      setRuntimeMode(body.mode ?? 'OFFLINE_CONFIGURATION');
      setRuntimeConnected(Boolean(body.runtimeConnected));
      setRuntimeReason(body.runtimeReason ?? '');
      setAvailable(true);
    } catch {
      setAvailable(false);
      setMessage('Agent storage unavailable. Migration or access verification required.');
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void load();
    }, 0);

    return () => window.clearTimeout(timer);
  }, [load]);

  async function save() {
    setSaving(true);
    setMessage('');

    try {
      const csrf = await fetch('/api/csrf', {
        cache: 'no-store',
      });

      const token = (await csrf.json()).data?.csrfToken;
      if (!csrf.ok || !token) throw new Error('CSRF unavailable');

      const payload = {
        ...(form.id ? { id: form.id } : {}),
        agentName: form.agentName,
        agentRole: form.agentRole,
        providerId: form.providerId === null
          ? null : Number(form.providerId),
        priority: form.priority,
        enabled: form.enabled,
        scheduleIntervalSeconds: form.scheduleIntervalSeconds,
        quotaDaily: form.quotaDaily,
      };

      const result = await fetch('/api/admin/ai-agents', {
        method: form.id ? 'PATCH' : 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': token,
        },
        body: JSON.stringify(payload),
      });

      const body = await result.json();

      if (!result.ok) {
        throw new Error(body.error ?? 'Save failed');
      }

      setForm(defaults);
      setMessage('Agent configuration saved.');
      await load();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Save failed');
    } finally {
      setSaving(false);
    }
  }

  async function runAgent(agentId: number) {
    setRunningId(agentId);
    setMessage('');
    try {
      const csrf = await fetch('/api/csrf', { cache: 'no-store' });
      const token = (await csrf.json()).data?.csrfToken;
      if (!csrf.ok || !token) throw new Error('CSRF unavailable');

      const res = await fetch('/api/admin/ai-agents/run', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': token,
        },
        body: JSON.stringify({ agentId, forceRun: true }),
      });
      const body = await res.json();
      setMessage(body.reason ?? (res.ok ? 'Advisory run completed.' : 'Advisory run blocked.'));
      await load();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Advisory run failed.');
    } finally {
      setRunningId(null);
    }
  }

  return (
    <section style={{
      padding: 16,
      margin: '16px 0',
      border: '1px solid var(--surface-border)',
      borderRadius: 10,
    }}>
      <h3>AI Agent Management</h3>
      <p>
        Advisory only (no direct order permissions). Mode:{' '}
        <b>{runtimeMode.replaceAll('_', ' ')}</b>
        {runtimeReason ? ` — ${runtimeReason}` : ''}
      </p>

      {message && <p role="status">{message}</p>}

      {agents.map(agent => (
        <div key={agent.id} style={{
          padding: 10,
          marginBottom: 8,
          border: '1px solid var(--surface-border)',
          borderRadius: 6,
        }}>
          <strong>{agent.agentName}</strong>
          <p>{agent.agentRole.replaceAll('_', ' ')}</p>
          <p>
            Provider: {agent.providerName ?? 'Failover routing'}
            {agent.providerModel ? ` (${agent.providerModel})` : ''}
          </p>
          <p>Configuration: {agent.enabled ? 'Enabled' : 'Disabled'} · Schedule: {agent.scheduleIntervalSeconds}s · Quota: {agent.runsToday ?? 0}/{agent.quotaDaily}/day</p>
          <p>Runtime: {agent.runtimeStatus ? agent.runtimeStatus.replaceAll('_', ' ') : (runtimeConnected ? 'Connected' : 'Gated')}{agent.runtimeReason ? ` — ${agent.runtimeReason}` : ''}</p>
          {agent.lastHeartbeatAt && <p>Heartbeat: {agent.lastHeartbeatAt}</p>}
          {agent.lastRunAt && <p>Last run: {agent.lastRunAt}</p>}
          {agent.lastStatus && <p>Status: {agent.lastStatus}</p>}
          {agent.lastError && <p style={{ color: '#ef4444' }}>Last error: {agent.lastError}</p>}
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 6 }}>
            <button type="button" onClick={() => setForm(agent)}>
              Edit Agent
            </button>
            <button
              type="button"
              disabled={!agent.enabled || !runtimeConnected || runningId === agent.id}
              onClick={() => void runAgent(agent.id)}
            >
              {runningId === agent.id ? 'Running...' : 'Run Advisory Now'}
            </button>
          </div>
        </div>
      ))}

      <fieldset disabled={!available || saving}>
        <legend>{form.id ? 'Edit Agent' : 'Register Agent'}</legend>

        <div style={{ display: 'grid', gap: 10 }}>
          <label>
            Agent name
            <input value={form.agentName}
              maxLength={60}
              onChange={e => setForm({
                ...form, agentName: e.target.value,
              })} />
          </label>

          <label>
            Agent role
            <select value={form.agentRole}
              onChange={e => setForm({
                ...form, agentRole: e.target.value,
              })}>
              {roles.map(role => (
                <option key={role} value={role}>
                  {role.replaceAll('_', ' ')}
                </option>
              ))}
            </select>
          </label>

          <label>
            Assigned provider
            <select value={form.providerId ?? ''}
              onChange={e => setForm({
                ...form, providerId: e.target.value || null,
              })}>
              <option value="">Offline only</option>
              {providers.map(provider => (
                <option key={provider.id} value={provider.id}>
                  {provider.providerName}
                </option>
              ))}
            </select>
          </label>
          <label>
            Selected provider model
            <select
              value={
                form.providerId
                  ? providers.find(provider => provider.id === Number(form.providerId))?.modelName ?? ''
                  : ''
              }
              disabled
            >
              <option value="">
                {form.providerId ? 'No model configured' : 'Offline only'}
              </option>
              {form.providerId && (
                <option value={
                  providers.find(provider => provider.id === Number(form.providerId))?.modelName ?? ''
                }>
                  {providers.find(provider => provider.id === Number(form.providerId))?.modelName || '(not set)'}
                </option>
              )}
            </select>
          </label>

          <label>
            Priority
            <input type="number" min={1} max={100}
              value={form.priority}
              onChange={e => setForm({
                ...form, priority: Number(e.target.value),
              })} />
          </label>

          <label>
            Advisory interval (seconds)
            <input type="number" min={60} max={86400}
              value={form.scheduleIntervalSeconds}
              onChange={e => setForm({
                ...form, scheduleIntervalSeconds: Number(e.target.value),
              })} />
          </label>

          <label>
            Daily advisory quota
            <input type="number" min={0} max={10000}
              value={form.quotaDaily}
              onChange={e => setForm({
                ...form, quotaDaily: Number(e.target.value),
              })} />
          </label>

          <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
            <input type="checkbox" checked={form.enabled}
              onChange={e => setForm({
                ...form, enabled: e.target.checked,
              })} />
            <span>Enable advisory configuration</span>
          </label>

          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            <button type="button"
              disabled={!form.agentName.trim() || saving}
              onClick={() => void save()}>
              {saving ? 'Saving...' : 'Save & Apply'}
            </button>

            <button type="button"
              className="button-secondary"
              onClick={() => setForm(defaults)}>
              Cancel
            </button>
          </div>
        </div>
      </fieldset>
    </section>
  );
}