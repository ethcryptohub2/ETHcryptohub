'use client';

import { useCallback, useEffect, useState } from 'react';

type Row = Record<string, string | number | boolean | null> & { id: number; email: string; full_name: string | null };
type AuditEntry = { id: string; admin_user_id: number; action: string; reason: string; created_at: string };

export function AdminLiveTradingAccess() {
  const [rows, setRows] = useState<Row[]>([]);
  const [selected, setSelected] = useState<Row | null>(null);
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [history, setHistory] = useState<{ userId: number; entries: AuditEntry[] } | null>(null);
  const [historyError, setHistoryError] = useState('');
  const load = useCallback(async () => {
    const response = await fetch(`/api/admin/live-trading-access?q=${encodeURIComponent(search)}`, { cache: 'no-store' });
    const body = await response.json() as { data?: Row[]; error?: string };
    if (!response.ok || !body.data) throw new Error(body.error ?? 'Could not load Live Trading access.');
    setRows(body.data); setError('');
  }, [search]);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      void load().catch((e: unknown) => setError(e instanceof Error ? e.message : 'Load failed.'));
    }, 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  function field(name: string, value: string | number | boolean | null) {
    setSelected((current) => current ? { ...current, [name]: value } : current);
  }
  async function loadHistory(userId: number) {
    setHistoryError('');
    try {
      const response = await fetch(`/api/admin/live-trading-access?auditUserId=${userId}`, { cache: 'no-store' });
      const body = await response.json() as { data?: AuditEntry[] };
      if (!response.ok || !body.data) throw new Error();
      setHistory({ userId, entries: body.data });
    } catch {
      setHistoryError('Permission audit history is unavailable.');
    }
  }
  async function save() {
    if (!selected) return;
    const reason = window.prompt('Enter the audit reason (minimum 10 characters):')?.trim();
    if (!reason || reason.length < 10) return;
    if (!window.confirm('Apply these sensitive Live Trading permissions to this immutable user ID?')) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const csrf = await fetch('/api/csrf', { cache: 'no-store' });
      const token = (await csrf.json() as { data?: { csrfToken: string } }).data?.csrfToken;
      if (!token) throw new Error('Secure session unavailable.');
      const number = (key: string) => Number(selected[key]);
      const response = await fetch('/api/admin/live-trading-access', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token },
        body: JSON.stringify({
          userId: selected.id, eligible: Boolean(selected.eligible), manualEnabled: Boolean(selected.manual_enabled),
          automaticEnabled: Boolean(selected.automatic_enabled), standardEnabled: Boolean(selected.standard_enabled),
          highRiskEnabled: Boolean(selected.high_risk_enabled), paused: Boolean(selected.paused),
          progressiveSlEnabled: false, liveNotificationsEnabled: Boolean(selected.live_notifications_enabled),
          maxRiskPercent: number('max_risk_percent'), maxLeverage: number('max_leverage'),
          maxPositionNotional: number('max_position_notional'), maxTotalExposure: number('max_total_exposure'),
          maxConcurrentPositions: number('max_concurrent_positions'), dailyLossLimit: number('daily_loss_limit'),
          dailyTradeLimit: number('daily_trade_limit'), minimumAvailableMargin: number('minimum_available_margin'),
          slippageTolerancePercent: number('slippage_tolerance_percent'), consecutiveLossLimit: number('consecutive_loss_limit'),
          expiresAt: selected.expires_at || null, adminNote: String(selected.admin_note ?? ''), reason, confirmSensitiveChange: true,
        }),
      });
      const body = await response.json() as { error?: string };
      if (!response.ok) throw new Error(body.error ?? 'Permission update failed.');
      setNotice('Live Trading permissions saved and audited. Execution remains subject to the global gates.');
      await load();
      await loadHistory(selected.id);
    } catch (e) { setError(e instanceof Error ? e.message : 'Permission update failed.'); }
    finally { setBusy(false); }
  }
  const checkbox = (key: string, label: string) => selected && <label><input type="checkbox" checked={Boolean(selected[key])} onChange={(e) => field(key, e.target.checked)} /> {label}</label>;
  const numeric = (key: string, label: string, step = '1') => selected && <label>{label}<input type="number" step={step} value={String(selected[key] ?? '')} onChange={(e) => field(key, e.target.value)} /></label>;
  return <section className="stack" id="admin-live-trading-access">
    <div><p className="mono">USER MANAGEMENT · BINANCE LIVE</p><h2>Live Trading Access</h2><p className="muted">Deny-by-default permissions. Global real-money execution remains independently locked.</p></div>
    {error && <p className="error" role="alert">{error}</p>}{notice && <p className="success" role="status">{notice}</p>}
    <div className="card"><div className="links"><input aria-label="Search users" placeholder="Name, email, or user ID" value={search} onChange={(e) => setSearch(e.target.value)} /><button onClick={() => void load()}>Search</button></div>
      <div style={{ overflowX: 'auto' }}><table className="scan-table"><thead><tr><th>User</th><th>Subscription</th><th>Status</th><th /></tr></thead><tbody>{rows.map((r) => <tr key={r.id}><td>{r.email}<br/><span className="muted">ID {r.id} · {r.full_name ?? '—'}</span></td><td>{String(r.subscription_status ?? 'Unknown')}</td><td>{String(r.live_status)}</td><td><button onClick={() => setSelected({ ...r })}>Manage</button></td></tr>)}</tbody></table></div>
    </div>
    {selected && <div className="card stack"><h3>{selected.email} · immutable ID {selected.id}</h3><div className="grid">{checkbox('eligible','Live eligible')}{checkbox('manual_enabled','Live Manual Trading')}{checkbox('automatic_enabled','Live Automatic Trading')}{checkbox('standard_enabled','Standard strategy')}{checkbox('high_risk_enabled','High-Risk strategy')}{checkbox('paused','Pause new Live entries')}{checkbox('live_notifications_enabled','Live notifications')}</div>
      <p className="muted">Progressive SL requires separate Live validation.</p>
      <div className="grid">{numeric('max_risk_percent','Maximum risk per trade (%)','0.01')}{numeric('max_leverage','Maximum leverage')}{numeric('max_position_notional','Maximum position notional','0.01')}{numeric('max_total_exposure','Maximum total exposure','0.01')}{numeric('max_concurrent_positions','Maximum concurrent positions')}{numeric('daily_loss_limit','Daily loss limit','0.01')}{numeric('daily_trade_limit','Daily trade limit')}{numeric('minimum_available_margin','Minimum available margin','0.01')}{numeric('slippage_tolerance_percent','Slippage tolerance (%)','0.001')}{numeric('consecutive_loss_limit','Consecutive loss limit')}</div>
      <label>Permission expiry (ISO UTC, optional)<input value={String(selected.expires_at ?? '')} onChange={(e) => field('expires_at', e.target.value || null)} placeholder="2027-01-31T23:59:59.000Z" /></label>
      <label>Internal admin note<textarea value={String(selected.admin_note ?? '')} onChange={(e) => field('admin_note', e.target.value)} /></label>
      <button type="button" disabled={busy} onClick={() => void loadHistory(selected.id)}>Load permission audit history</button>
      {historyError && <p role="alert">{historyError}</p>}
      {history?.userId === selected.id && (
        history.entries.length === 0 ? <p>No permission changes recorded.</p> :
          <ul>{history.entries.map((entry) => <li key={entry.id}>
            {new Date(entry.created_at).toLocaleString()} · Admin {entry.admin_user_id} · {entry.action} · {entry.reason}
          </li>)}</ul>
      )}
      <div className="links"><button disabled={busy} onClick={() => void save()}>{busy ? 'Saving…' : 'Save & Apply permissions'}</button><button className="button-secondary" onClick={() => setSelected(null)}>Cancel</button></div>
    </div>}
  </section>;
}
