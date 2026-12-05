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
  lastModelName?: string | null;
  lastResponseMs?: number | null;
  lastSummary?: string | null;
};

type SupervisorHeartbeat = {
  lastTickAt?: string;
  triggerSource?: string;
  mode?: string;
  activeAgents?: number;
  executedCount?: number;
  successCount?: number;
  reason?: string;
} | null;

type TaskQueueMetrics = {
  byStatus?: Record<string, number>;
  backlog?: number;
  oldestPendingAt?: string | null;
  nextRetryAt?: string | null;
  perAgentOpen?: Array<{
    agentId: number;
    agentName: string | null;
    openCount: number;
    failedCount: number;
  }>;
  recentFailures?: Array<{
    id: number;
    agentId: number;
    agentName: string | null;
    attempts: number;
    maxAttempts: number;
    lastError: string | null;
    updatedAt: string;
  }>;
} | null;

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
  providers: { id: number; providerName: string; modelName: string; enabled?: boolean }[];
}) {
  const [agents, setAgents] = useState<Agent[]>([]);
  const [runtimeMode, setRuntimeMode] = useState<string>('OFFLINE_CONFIGURATION');
  const [runtimeConnected, setRuntimeConnected] = useState<boolean>(false);
  const [runtimeReason, setRuntimeReason] = useState<string>('');
  const [heartbeat, setHeartbeat] = useState<SupervisorHeartbeat>(null);
  const [taskQueue, setTaskQueue] = useState<TaskQueueMetrics>(null);
  const [form, setForm] = useState<Agent>(defaults);
  const [message, setMessage] = useState('');
  const [available, setAvailable] = useState(false);
  const [saving, setSaving] = useState(false);
  const [runningId, setRunningId] = useState<number | null>(null);
  const [sweeping, setSweeping] = useState(false);
  const [bulkProviderId, setBulkProviderId] = useState<string>('');
  const [bulkBusy, setBulkBusy] = useState(false);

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
      setHeartbeat(body.supervisorHeartbeat ?? null);
      setTaskQueue(body.taskQueue ?? null);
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
    const poll = window.setInterval(() => {
      void load();
    }, 15_000);

    return () => {
      window.clearTimeout(timer);
      window.clearInterval(poll);
    };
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
      const firstRun = body.executed?.[0];
      setMessage(firstRun?.summary ?? firstRun?.error ?? body.reason ?? (res.ok ? 'Advisory run completed.' : 'Advisory run blocked.'));
      await load();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Advisory run failed.');
    } finally {
      setRunningId(null);
    }
  }

  async function runBatch(forceRun: boolean) {
    setSweeping(true);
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
        body: JSON.stringify({ forceRun }),
      });
      const body = await res.json();
      setMessage(body.reason ?? (res.ok ? 'Batch advisory cycle completed.' : 'Batch run blocked.'));
      await load();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Batch advisory run failed.');
    } finally {
      setSweeping(false);
    }
  }

  async function bulkConfigure(enabled: boolean) {
    setBulkBusy(true);
    setMessage('');
    try {
      const csrf = await fetch('/api/csrf', { cache: 'no-store' });
      const token = (await csrf.json()).data?.csrfToken;
      if (!csrf.ok || !token) throw new Error('CSRF unavailable');

      const res = await fetch('/api/admin/ai-agents', {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': token,
        },
        body: JSON.stringify({
          action: 'BULK_CONFIGURE',
          providerId: bulkProviderId ? Number(bulkProviderId) : null,
          enabled,
        }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? 'Bulk update failed');
      setMessage(`Updated ${body.updatedCount ?? 0} agents (${enabled ? 'enabled' : 'disabled'}).`);
      await load();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Bulk update failed.');
    } finally {
      setBulkBusy(false);
    }
  }

  const enabledAgentCount = agents.filter(a => a.enabled).length;

  return (
    <section style={{
      padding: 16,
      margin: '16px 0',
      border: '1px solid var(--surface-border)',
      borderRadius: 10,
    }}>
      <h3>AI Agent Management ({enabledAgentCount}/{agents.length} Active)</h3>
      <p>
        Advisory only (no direct order permissions). Mode:{' '}
        <b>{runtimeMode.replaceAll('_', ' ')}</b>
        {runtimeReason ? ` — ${runtimeReason}` : ''}
      </p>
      {heartbeat?.lastTickAt && (
        <p style={{ fontSize: 12, color: 'var(--text-muted)' }}>
          Scheduler heartbeat: {new Date(heartbeat.lastTickAt).toLocaleString()} ({heartbeat.triggerSource ?? 'WORKER'} · {heartbeat.mode ?? 'UNKNOWN'})
        </p>
      )}
      {taskQueue && (
        <div style={{
          padding: 10,
          marginBottom: 12,
          border: '1px solid var(--surface-border)',
          borderRadius: 8,
          fontSize: 13,
        }}>
          <strong>Durable Task Queue</strong>
          <p style={{ margin: '6px 0' }}>
            Backlog: {taskQueue.backlog ?? 0} · Pending: {taskQueue.byStatus?.pending ?? 0} · Running: {taskQueue.byStatus?.running ?? 0} · Deferred: {taskQueue.byStatus?.deferred ?? 0} · Completed: {taskQueue.byStatus?.completed ?? 0} · Failed: {taskQueue.byStatus?.failed ?? 0} · Expired: {taskQueue.byStatus?.expired ?? 0}
          </p>
          <p style={{ margin: '6px 0', color: 'var(--text-muted)' }}>
            Oldest pending: {taskQueue.oldestPendingAt ? new Date(taskQueue.oldestPendingAt).toLocaleString() : 'none'}
            {' · '}Next retry/defer release: {taskQueue.nextRetryAt ? new Date(taskQueue.nextRetryAt).toLocaleString() : 'none'}
          </p>
          {taskQueue.perAgentOpen && taskQueue.perAgentOpen.length > 0 && (
            <p style={{ margin: '6px 0' }}>
              Open tasks — {taskQueue.perAgentOpen.map(a => `${a.agentName ?? `Agent ${a.agentId}`}: ${a.openCount}${a.failedCount ? ` (${a.failedCount} failed)` : ''}`).join(' · ')}
            </p>
          )}
          {taskQueue.recentFailures && taskQueue.recentFailures.length > 0 && (
            <details style={{ marginTop: 6 }}>
              <summary>Recent task failures ({taskQueue.recentFailures.length})</summary>
              <ul style={{ margin: '6px 0', paddingLeft: 18 }}>
                {taskQueue.recentFailures.map(f => (
                  <li key={f.id} style={{ marginBottom: 4 }}>
                    {f.agentName ?? `Agent ${f.agentId}`} — attempt {f.attempts}/{f.maxAttempts}
                    {f.lastError ? `: ${f.lastError}` : ''}
                    <span style={{ color: 'var(--text-muted)' }}> ({new Date(f.updatedAt).toLocaleString()})</span>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 12 }}>
        <button type="button" disabled={!runtimeConnected || sweeping} onClick={() => void runBatch(false)}>
          {sweeping ? 'Running…' : 'Run Due Agents'}
        </button>
        <button type="button" disabled={!runtimeConnected || sweeping} onClick={() => void runBatch(true)}>
          {sweeping ? 'Running…' : 'Run All Enabled'}
        </button>
        <button type="button" className="button-secondary" onClick={() => void load()}>
          Refresh Status
        </button>
        <select value={bulkProviderId} onChange={e => setBulkProviderId(e.target.value)} aria-label="Bulk assign provider">
          <option value="">Failover / Primary</option>
          {providers.map(p => (
            <option key={p.id} value={p.id}>{p.providerName} ({p.modelName || 'no model'})</option>
          ))}
        </select>
        <button type="button" disabled={bulkBusy || !available} onClick={() => void bulkConfigure(true)}>
          {bulkBusy ? 'Updating…' : 'Assign & Enable All'}
        </button>
        <button type="button" className="button-secondary" disabled={bulkBusy || !available} onClick={() => void bulkConfigure(false)}>
          Disable All
        </button>
      </div>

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
          {agent.lastStatus && (
            <p>
              Status: {agent.lastStatus}
              {agent.lastModelName ? ` · Model: ${agent.lastModelName}` : ''}
              {agent.lastResponseMs !== null && agent.lastResponseMs !== undefined ? ` (${agent.lastResponseMs}ms)` : ''}
            </p>
          )}
          {agent.lastSummary && <p style={{ color: '#10b981' }}>Summary: {agent.lastSummary}</p>}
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