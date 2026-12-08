'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { SignalDashboardSections } from '../scanner/signal-dashboard-sections';

type SignalRow = {
  id: string;
  scanner_type: string;
  symbol: string;
  side: string;
  timeframe: string;
  setup_score: number;
  entry_price?: string | null;
  stop_loss?: string | null;
  take_profit_1?: string | null;
  take_profit_2?: string | null;
  take_profit_3?: string | null;
  current_market_price?: string | null;
  decision_quality_score?: number | null;
  decision_risk_reward?: string | null;
  quality_decision_status?: string | null;
  quality_reasons?: string[] | null;
  ai_advisory?: { source?: string; status?: string; decision?: string; reason?: string } | null;
  square_status?: string | null;
  square_error_reason?: string | null;
  generated_at: string;
  status: string;
};

function fmtPrice(value: string | null | undefined) {
  const n = Number(value);
  return value && Number.isFinite(n) ? n.toLocaleString(undefined, { maximumSignificantDigits: 7 }) : '—';
}

function fmtRr(signal: SignalRow) {
  const rr = Number(signal.decision_risk_reward);
  if (Number.isFinite(rr) && rr > 0) return `1:${rr.toFixed(2)}`;
  const entry = Number(signal.entry_price);
  const sl = Number(signal.stop_loss);
  const tp3 = Number(signal.take_profit_3);
  const risk = Math.abs(entry - sl);
  return Number.isFinite(entry) && Number.isFinite(tp3) && risk > 0
    ? `1:${(Math.abs(tp3 - entry) / risk).toFixed(2)}`
    : '—';
}

function aiLabel(signal: SignalRow) {
  const gate = signal.quality_decision_status ?? 'PENDING';
  const ai = signal.ai_advisory;
  const aiPart = !ai
    ? 'AI_PENDING'
    : ai.source === 'AI_HUB' && ai.decision
      ? `AI_HUB:${ai.decision}`
      : ai.decision
        ? `AI:${ai.decision}`
        : ai.status === 'ADVISORY_ATTACHED'
          ? 'GROQ_ADVISORY'
          : ai.status ?? 'AI_PENDING';
  const reasonPart = Array.isArray(signal.quality_reasons) && signal.quality_reasons.length > 0
    ? ` [${signal.quality_reasons.slice(0, 2).join(', ')}]`
    : '';
  return `${gate} · ${aiPart}${reasonPart}`;
}

function isFreshSignal(signal: SignalRow) {
  const ageMs = Date.now() - Date.parse(signal.generated_at);
  return signal.status === 'ACTIVE' && Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= 30 * 60_000;
}

type AdminData = {
  stats: {
    summary: Record<string, string>;
    persistenceFailures: Record<string, string>;
    pendingEvents: number;
    duplicatePreventionEvents: number;
    lastSuccessfulWrite: string | null;
    byScanner: Array<Record<string, string>>;
  };
  history: { items: SignalRow[]; total: number; page: number; pageSize: number };
};

export function AdminSignalManagement() {
  const [data, setData] = useState<AdminData | null>(null);
  const [page, setPage] = useState(1);
  const [symbol, setSymbol] = useState('');
  const [scannerType, setScannerType] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const loadInFlight = useRef(false);
  const load = useCallback(async () => {
    if (loadInFlight.current) return;
    loadInFlight.current = true;
    setBusy(true);
    setError('');
    const params = new URLSearchParams({ page: String(page) });
    if (symbol.trim()) params.set('symbol', symbol.trim());
    if (scannerType) params.set('scannerType', scannerType);
    try {
      const response = await fetch(`/api/admin/signals?${params}`, { cache: 'no-store' });
      const body = await response.json() as { data?: AdminData; error?: string };
      if (!response.ok || !body.data) throw new Error(body.error ?? 'Signal management is unavailable.');
      setData(body.data);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Signal management is unavailable.');
    } finally {
      loadInFlight.current = false;
      setBusy(false);
    }
  }, [page, symbol, scannerType]);

  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 0);
    const interval = window.setInterval(() => void load(), 20_000);
    return () => {
      window.clearTimeout(timer);
      window.clearInterval(interval);
    };
  }, [load]);

  const summary = data?.stats.summary;
  const failures = data?.stats.persistenceFailures;
  const pageCount = data ? Math.max(1, Math.ceil(data.history.total / data.history.pageSize)) : 1;

  return <section className="card stack admin-signal-management" id="admin-signal-management">
    <div><p className="mono">RESTRICTED OPERATIONS</p><h2>Signal Management</h2><p className="muted">Search and monitor immutable scanner records. Historical records cannot be deleted here.</p></div>
    <SignalDashboardSections
      mode="admin"
      scannerType={scannerType === 'STANDARD' || scannerType === 'HIGH_RISK' ? scannerType : 'ALL'}
      symbolFilter={symbol}
      title="Admin 4-Stage Signal & Execution Dashboard"
    />
    {summary && failures && <div className="notification-preference-grid admin-stat-grid">
      <p>Total signals stored <strong>{summary.total ?? '0'}</strong></p>
      <p>Generated today <strong>{summary.generated_today ?? '0'}</strong></p>
      <p>Successful target milestones <strong>{summary.successful_targets ?? '0'}</strong></p>
      <p>Active <strong>{summary.active ?? '0'}</strong></p>
      <p>Stop-loss outcomes <strong>{summary.stop_loss ?? '0'}</strong></p>
      <p>Expired / missed / invalidated <strong>{summary.expired ?? '0'} / {summary.missed ?? '0'} / {summary.invalidated ?? '0'}</strong></p>
      <p>Persistence failures · 24h <strong>{failures.last_24_hours ?? '0'}</strong></p>
      <p>Unresolved persistence failures <strong>{failures.unresolved ?? '0'}</strong></p>
      <p>Pending lifecycle/notification events <strong>{data.stats.pendingEvents}</strong></p>
      <p>Repeated Standard scans deduplicated <strong>{data.stats.duplicatePreventionEvents}</strong></p>
      <p>Last successful signal write <strong>{data.stats.lastSuccessfulWrite ? new Date(data.stats.lastSuccessfulWrite).toLocaleString() : '—'}</strong></p>
      {data.stats.byScanner.map((item) => <p key={item.scanner_type}>{item.scanner_type} signals <strong>{item.total}</strong></p>)}
    </div>}
    <div className="signal-history-filters">
      <label>Coin pair<input value={symbol} maxLength={30} placeholder="Search pair" onChange={(event) => { setPage(1); setSymbol(event.target.value); }} /></label>
      <label>Scanner<select value={scannerType} onChange={(event) => { setPage(1); setScannerType(event.target.value); }}><option value="">All scanners</option><option value="STANDARD">Standard</option><option value="HIGH_RISK">High-Risk</option></select></label>
    </div>
    {error && <p className="error" role="alert">{error}</p>}
    {busy && <p className="muted">Loading persisted signal records…</p>}
    {data && <div className="scanner-table-wrap"><table className="scan-table signal-history-table">
      <thead><tr><th>ID</th><th>Pair</th><th>Side</th><th>Category</th><th>Now</th><th>Entry</th><th>TP1 / TP2 / TP3</th><th>SL</th><th>R:R</th><th>Score / AI</th><th>Square</th><th>Status</th><th>Generated</th></tr></thead>
      <tbody>{data.history.items.map((signal) => <tr key={signal.id}><td>{signal.id}{isFreshSignal(signal) && <span className="scanner-signal-badge is-long"> NEW</span>}</td><td>{signal.symbol} ({signal.timeframe})</td><td>{signal.side}</td><td>{signal.scanner_type}</td><td>{fmtPrice(signal.current_market_price)}</td><td>{fmtPrice(signal.entry_price)}</td><td>{fmtPrice(signal.take_profit_1)} / {fmtPrice(signal.take_profit_2)} / {fmtPrice(signal.take_profit_3)}</td><td>{fmtPrice(signal.stop_loss)}</td><td>{fmtRr(signal)}</td><td>{signal.decision_quality_score ?? signal.setup_score}/100 · {aiLabel(signal)}</td><td>{signal.square_status ?? 'NOT_QUEUED'}{signal.square_error_reason ? ` (${signal.square_error_reason.slice(0, 60)})` : ''}</td><td>{signal.status}</td><td>{new Date(signal.generated_at).toLocaleString()}</td></tr>)}
        {!data.history.items.length && <tr><td colSpan={13}>No matching signals.</td></tr>}</tbody>
    </table></div>}
    {data && <div className="signal-history-pagination"><span>{data.history.total} signals · page {page} of {pageCount}</span><button type="button" className="button-secondary" disabled={page <= 1 || busy} onClick={() => setPage((value) => value - 1)}>Previous</button><button type="button" className="button-secondary" disabled={page >= pageCount || busy} onClick={() => setPage((value) => value + 1)}>Next</button></div>}
  </section>;
}
