'use client';

import { useEffect, useState } from 'react';

type Analytics = {
  settings: { shadow_mode: boolean; customer_enforcement_enabled: boolean; minimum_quality_score: number; minimum_risk_reward: string; maximum_approved_daily: number; maximum_consecutive_losses: number; symbol_cooldown_minutes: number } | null;
  decisions: { total: number; approved: number; rejected: number; waiting: number; shadow_retained: number; average_score: number | null };
  advisory: { approved: number; rejected: number; waiting: number; not_sent: number; batches: number };
  hubUsage: Array<{ provider: string | null; provider_type: string | null; model: string | null; signal_decisions: number; batches: number; approved: number; rejected: number; waiting: number; average_quality_score: number | null; average_latency_ms: number | null; cost_usd: string | null }>;
  aiHubReasons: Array<{ reason: string; count: number }>;
  strategy: Array<{ scanner_type: string; total: number; approved: number; average_score: number }>;
  reasons: Array<{ reason: string; count: number }>;
  performance: { trades: number; netPnl: number; winRate: number | null; profitFactor: number | null; expectancy: number | null; maximumDrawdown: number };
  providers: Array<{ id: number; provider_name: string; provider_type: string; model_name: string; enabled: boolean; zero_cost_verified: boolean; daily_request_limit: number; requests_today: number; last_status: string | null; response_ms: number | null; last_tested_at: string | null; sanitized_error_code: string | null }>;
  providerUsage: Array<{ provider_id: number | null; provider_name: string | null; requests: number; successful: number; failed: number; input_tokens: string; output_tokens: string; estimated_cost_usd: string; reported_cost_usd: string; reported_cost_events: number; average_response_ms: number | null; failover_attempts: number }>;
  warning: string;
};

export function SignalQualityTab() {
  const [data, setData] = useState<Analytics | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [saving, setSaving] = useState(false);
  const [reconstructing, setReconstructing] = useState(false);
  const [policy, setPolicy] = useState({
    minimumQualityScore: 85,
    minimumRiskReward: 2,
    maximumApprovedDaily: 5,
    maximumConsecutiveLosses: 2,
    symbolCooldownMinutes: 30,
  });
  async function load() {
    const response = await fetch('/api/admin/signal-quality/analytics', { cache: 'no-store' });
    const body = await response.json() as { data?: Analytics; error?: string };
    if (!response.ok || !body.data) throw new Error(body.error ?? 'Signal quality analytics unavailable.');
    return body.data;
  }
  useEffect(() => {
    let active = true;
    void load().then((nextData) => {
      if (!active) return;
      setData(nextData);
      if (nextData.settings) {
        setPolicy({
          minimumQualityScore: nextData.settings.minimum_quality_score,
          minimumRiskReward: Number(nextData.settings.minimum_risk_reward),
          maximumApprovedDaily: nextData.settings.maximum_approved_daily,
          maximumConsecutiveLosses: nextData.settings.maximum_consecutive_losses,
          symbolCooldownMinutes: nextData.settings.symbol_cooldown_minutes,
        });
      }
    }).catch((reason: unknown) => {
      if (active) setError(reason instanceof Error ? reason.message : 'Analytics unavailable.');
    });
    return () => { active = false; };
  }, []);
  async function reconstructEvidence() {
    setReconstructing(true);
    setError('');
    setNotice('');
    try {
      const csrfResponse = await fetch('/api/csrf', { cache: 'no-store' });
      const csrfBody = await csrfResponse.json() as { data?: { csrfToken: string } };
      const csrfToken = csrfBody.data?.csrfToken;
      if (!csrfResponse.ok || !csrfToken) throw new Error('Secure admin session unavailable.');
      const response = await fetch('/api/admin/market-evidence/reconstruct', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ limit: 500 }),
      });
      const body = await response.json() as { reconstructed?: number; skipped?: number; error?: string };
      if (!response.ok) throw new Error(body.error ?? 'Historical evidence reconstruction failed.');
      setNotice(`Historical evidence reconstructed: ${body.reconstructed ?? 0}; missing/skipped: ${body.skipped ?? 0}.`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Historical evidence reconstruction failed.');
    } finally {
      setReconstructing(false);
    }
  }
  async function savePolicy() {
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const csrfResponse = await fetch('/api/csrf', { cache: 'no-store' });
      const csrfBody = await csrfResponse.json() as { data?: { csrfToken: string } };
      const csrfToken = csrfBody.data?.csrfToken;
      if (!csrfResponse.ok || !csrfToken) throw new Error('Secure admin session unavailable.');
      const response = await fetch('/api/admin/signal-quality/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify(policy),
      });
      const body = await response.json() as { error?: string };
      if (!response.ok) throw new Error(body.error ?? 'Signal quality settings could not be saved.');
      const nextData = await load();
      setData(nextData);
      if (nextData.settings) {
        setPolicy({
          minimumQualityScore: nextData.settings.minimum_quality_score,
          minimumRiskReward: Number(nextData.settings.minimum_risk_reward),
          maximumApprovedDaily: nextData.settings.maximum_approved_daily,
          maximumConsecutiveLosses: nextData.settings.maximum_consecutive_losses,
          symbolCooldownMinutes: nextData.settings.symbol_cooldown_minutes,
        });
      }
      setNotice('Signal quality settings saved and applied.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Signal quality settings could not be saved.');
    } finally {
      setSaving(false);
    }
  }
  if (error) return <div className="card" style={{ padding: 18, color: 'var(--text-danger)' }}>{error}</div>;
  if (!data) return <div className="card" style={{ padding: 18 }}>Loading signal quality evidence…</div>;
  const metrics = [
    ['Approved / Rejected', `${data.decisions.approved} / ${data.decisions.rejected}`],
    ['Win rate', data.performance.winRate === null ? 'Unverified' : `${(data.performance.winRate * 100).toFixed(2)}%`],
    ['Profit factor', data.performance.profitFactor === null ? 'Unverified' : data.performance.profitFactor.toFixed(3)],
    ['Expectancy', data.performance.expectancy === null ? 'Unverified' : `${data.performance.expectancy.toFixed(4)} USDT`],
    ['Net P&L · Demo', `${data.performance.netPnl.toFixed(4)} USDT · ${data.performance.trades} trades`],
    ['Maximum drawdown', `${data.performance.maximumDrawdown.toFixed(4)} USDT`],
  ];
  return <section style={{ display: 'grid', gap: 14 }}>
    <div className="card" style={{ padding: 16 }}>
      <strong>Signal Quality Supervisor · {data.settings?.shadow_mode ? 'SHADOW MODE' : 'ENFORCED'}</strong>
      <p style={{ marginBottom: 0, color: 'var(--text-muted)' }}>{data.warning}</p>
    </div>
    <div className="card" style={{ padding: 16 }}>
      <h3>Original candidates vs. quality decisions</h3>
      <p>{data.decisions.total} recorded original candidates · {data.decisions.approved} deterministic APPROVE · {data.decisions.rejected} REJECT · {data.decisions.waiting} WAIT · {data.decisions.shadow_retained} retained in Shadow Mode.</p>
      <p>AI Hub Shadow outcomes (advisory only): APPROVE {data.advisory.approved} · REJECT {data.advisory.rejected} · WAIT {data.advisory.waiting} · not submitted / gated {data.advisory.not_sent} · saved batches {data.advisory.batches}.</p>
      <p>AI Hub non-approvals are shadow comparisons only; Hub REJECT/WAIT does not remove a signal or alter execution.</p>
    </div>
    <div className="card" style={{ padding: 16 }}><h3>AI Hub provider usage · saved Shadow decisions</h3>
      {data.hubUsage.length ? data.hubUsage.map((usage) => <p key={`${usage.provider ?? 'unreported'}-${usage.model ?? 'unknown'}`}>
        {usage.provider ?? 'Provider not reported (cached response)'} · {usage.model ?? 'model not reported'} ·
        {' '}{usage.signal_decisions} decisions / {usage.batches} batches ·
        {' '}APPROVE {usage.approved} / REJECT {usage.rejected} / WAIT {usage.waiting} ·
        {' '}average score {usage.average_quality_score === null ? 'unavailable' : usage.average_quality_score} ·
        {' '}{usage.average_latency_ms === null ? 'latency unavailable' : `${usage.average_latency_ms} ms average`} ·
        {' '}cost {usage.cost_usd === null ? 'not returned by the Supervisor API' : `$${Number(usage.cost_usd).toFixed(4)}`}
      </p>) : <p>No AI Hub decisions have been recorded.</p>}
      <small>Saved decisions are advisory only. Hub API responses do not include token usage or cost; verify spend in the AI Hub Admin before authorizing paid calls.</small>
    </div>
    <div className="card" style={{ padding: 16 }}>
      <h3>Quality policy</h3>
      <p className="muted">These limits do not enable customer enforcement or change shadow mode.</p>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(170px,1fr))', gap: 12 }}>
        <label>Minimum score
          <input type="number" min={0} max={100} value={policy.minimumQualityScore} onChange={(event) => setPolicy({ ...policy, minimumQualityScore: Number(event.target.value) })} />
        </label>
        <label>Minimum risk/reward
          <input type="number" min={1} max={20} step={0.1} value={policy.minimumRiskReward} onChange={(event) => setPolicy({ ...policy, minimumRiskReward: Number(event.target.value) })} />
        </label>
        <label>Daily approval cap
          <input type="number" min={1} max={50} value={policy.maximumApprovedDaily} onChange={(event) => setPolicy({ ...policy, maximumApprovedDaily: Number(event.target.value) })} />
        </label>
        <label>Consecutive-loss breaker
          <input type="number" min={1} max={10} value={policy.maximumConsecutiveLosses} onChange={(event) => setPolicy({ ...policy, maximumConsecutiveLosses: Number(event.target.value) })} />
        </label>
        <label>Per-coin cooldown (minutes)
          <input type="number" min={30} max={60} step={5} value={policy.symbolCooldownMinutes} onChange={(event) => setPolicy({ ...policy, symbolCooldownMinutes: Number(event.target.value) })} />
        </label>
      </div>
      {error && <p role="alert" className="error">{error}</p>}
      {notice && <p role="status" className="success">{notice}</p>}
      <button type="button" onClick={() => void savePolicy()} disabled={saving}>{saving ? 'Applying…' : 'Save & Apply'}</button>
      <button type="button" onClick={() => void reconstructEvidence()} disabled={reconstructing} style={{ marginLeft: 10 }}>
        {reconstructing ? 'Reconstructing evidence…' : 'Reconstruct Historical Evidence'}
      </button>
    </div>
    <div className="perf-summary-grid" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(170px,1fr))', gap: 12 }}>
      {metrics.map(([label, value]) => <div className="card" style={{ padding: 14 }} key={label}><small>{label}</small><div style={{ fontSize: 20, fontWeight: 700 }}>{value}</div></div>)}
    </div>
    <div className="card" style={{ padding: 16 }}><h3>Deterministic rejection reasons</h3>
      {data.reasons.length ? <ul>{data.reasons.map((item) => <li key={item.reason}>{item.reason}: {item.count}</li>)}</ul> : <p>No shadow decisions recorded yet.</p>}
    </div>
    <div className="card" style={{ padding: 16 }}><h3>AI Hub rejection reasons and risk flags</h3>
      {data.aiHubReasons.length ? <ul>{data.aiHubReasons.map((item) => <li key={item.reason}>{item.reason}: {item.count}</li>)}</ul> : <p>No AI Hub risks reported.</p>}
    </div>
    <div className="card" style={{ padding: 16 }}><h3>Strategy quality</h3>
      {data.strategy.map((item) => <p key={item.scanner_type}>{item.scanner_type}: {item.approved}/{item.total} approved · average {item.average_score}</p>)}
    </div>
    <div className="card" style={{ padding: 16 }}><h3>SmartExit local AI provider health</h3>
      {data.providers.map((provider) => <p key={provider.id}>
        {provider.provider_name} · {provider.enabled ? 'ENABLED' : 'DISABLED'} · {provider.model_name || 'Model not configured'} ·
        {' '}{provider.last_status ?? 'UNTESTED'} · {provider.response_ms == null ? 'latency unavailable' : `${provider.response_ms} ms`} ·
        {' '}configured requests remaining {Math.max(0, provider.daily_request_limit - provider.requests_today)} ·
        {' '}{provider.zero_cost_verified ? 'zero-cost verified' : 'zero-cost unverified'}
        {provider.last_tested_at ? ` · ${new Date(provider.last_tested_at).toLocaleString()}` : ''}
        {provider.sanitized_error_code ? ` · ${provider.sanitized_error_code}` : ''}
      </p>)}
      {!data.providers.length && <p>No provider health telemetry available.</p>}
    </div>
    <div className="card" style={{ padding: 16 }}><h3>SmartExit local provider usage · last 30 days</h3>
      {data.providerUsage.length ? data.providerUsage.map((usage) => <p key={`${usage.provider_id ?? 'removed'}-${usage.provider_name ?? 'unknown'}`}>
        {usage.provider_name ?? `Provider ${usage.provider_id ?? 'removed'}`} · {usage.successful}/{usage.requests} successful · {usage.failed} failed ·
        {' '}{usage.average_response_ms === null ? 'latency unavailable' : `${usage.average_response_ms} ms average`} ·
        {' '}estimated ${Number(usage.estimated_cost_usd).toFixed(4)} · reported {usage.reported_cost_events ? `$${Number(usage.reported_cost_usd).toFixed(4)}` : 'unreported'} ·
        {' '}{usage.failover_attempts} failover attempts
      </p>) : <p>No provider usage events in this period.</p>}
      <small>Estimated reservation and provider-reported cost are shown separately; neither is exchange evidence.</small>
    </div>
  </section>;
}
