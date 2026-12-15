'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';

type Status = 'PASS' | 'WARN' | 'FAIL' | 'UNKNOWN';
type EventRow = {
  event_id: string;
  correlation_id: string;
  timestamp: string;
  service: string;
  component: string;
  operation: string;
  severity: string;
  status: string;
  http_status: number | null;
  error_code: string;
  sanitized_error_message: string;
  response_classification: string;
  retryable: boolean;
  attempt_number: number;
  duration_ms: number | null;
  remediation_hint: string;
  request_host: string;
  request_path: string;
};
type Section = {
  id: string;
  title: string;
  status: Status;
  checkedAt: string;
  stale: boolean;
  observedError: string | null;
  failureStage: string | null;
  evidence: string[];
  remediation: string;
  approvalRequired: boolean;
};
type Report = {
  overall: Status;
  checkedAt: string;
  blockers: Array<{ id: string; severity: string; message: string; at: string }>;
  sections: Section[];
  events: EventRow[];
};

const tone: Record<Status, string> = {
  PASS: '#10b981',
  WARN: '#f59e0b',
  FAIL: '#ef4444',
  UNKNOWN: '#94a3b8',
};

export function SystemDiagnosticsPanel() {
  const [report, setReport] = useState<Report | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [service, setService] = useState('');
  const [severity, setSeverity] = useState('');
  const [status, setStatus] = useState('');
  const [query, setQuery] = useState('');
  const [range, setRange] = useState('24h');
  const [openId, setOpenId] = useState('');

  const load = useCallback(async () => {
    const params = new URLSearchParams();
    if (service) params.set('service', service);
    if (severity) params.set('severity', severity);
    if (status) params.set('status', status);
    if (query.trim()) params.set('q', query.trim());
    if (range) params.set('range', range);
    const response = await fetch(`/api/admin/system-diagnostics?${params.toString()}`, { cache: 'no-store' });
    const body = await response.json() as { data?: Report; error?: string };
    if (!response.ok || !body.data) throw new Error(body.error ?? `Diagnostics returned HTTP ${response.status}.`);
    setReport(body.data);
  }, [query, range, service, severity, status]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void load().catch((reason: unknown) => setError(reason instanceof Error ? reason.message : 'Diagnostics could not be loaded.'));
    }, 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  const exportJson = useMemo(() => JSON.stringify(report ?? {}, null, 2), [report]);

  async function refresh() {
    setBusy(true);
    setError('');
    try {
      await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Diagnostics could not be loaded.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack" style={{ gap: 16 }}>
      <section className="card stack">
        <div className="links" style={{ justifyContent: 'space-between' }}>
          <strong style={{ color: report ? tone[report.overall] : undefined }}>
            Overall {report?.overall ?? '…'}
          </strong>
          <div className="links">
            <button type="button" className="button-secondary" disabled={busy} onClick={() => void refresh()}>
              {busy ? 'Refreshing…' : 'Refresh checks'}
            </button>
            <button type="button" className="button-secondary" disabled={!report} onClick={() => void navigator.clipboard.writeText(exportJson)}>
              Copy diagnostics
            </button>
            <button type="button" className="button-secondary" disabled={!report} onClick={() => {
              const blob = new Blob([exportJson], { type: 'application/json' });
              const url = URL.createObjectURL(blob);
              const anchor = document.createElement('a');
              anchor.href = url;
              anchor.download = 'smartexit-system-diagnostics.json';
              anchor.click();
              URL.revokeObjectURL(url);
            }}>
              Export JSON
            </button>
          </div>
        </div>
        {error && <p className="error" role="alert">{error}</p>}
        <p className="mono">Checked {report ? new Date(report.checkedAt).toLocaleString() : '…'}. Read-only. No grants, orders, posts, or paid AI calls.</p>
        {report?.blockers.map((blocker) => (
          <p key={`${blocker.id}-${blocker.at}`} className={blocker.severity === 'error' ? 'error' : 'muted'}>
            {blocker.id}: {blocker.message}
          </p>
        ))}
      </section>

      <section className="card stack">
        <div className="links">
          <select aria-label="Service" value={service} onChange={(event) => setService(event.target.value)}>
            <option value="">All services</option>
            {['binance', 'scanner', 'signals', 'database', 'square', 'ai'].map((item) => <option key={item}>{item}</option>)}
          </select>
          <select aria-label="Severity" value={severity} onChange={(event) => setSeverity(event.target.value)}>
            <option value="">All severities</option>
            <option value="error">error</option>
            <option value="warning">warning</option>
            <option value="info">info</option>
          </select>
          <select aria-label="Status" value={status} onChange={(event) => setStatus(event.target.value)}>
            <option value="">All statuses</option>
            <option value="failed">failed</option>
          </select>
          <select aria-label="Time range" value={range} onChange={(event) => setRange(event.target.value)}>
            <option value="24h">Last 24 hours</option>
            <option value="latest">Latest stored</option>
          </select>
          <input aria-label="Search diagnostics" placeholder="Correlation, cycle, CF-Ray, request id" value={query} onChange={(event) => setQuery(event.target.value)} />
        </div>
      </section>

      {report?.sections.map((item) => (
        <section className="card stack" key={item.id} id={item.id}>
          <div className="links" style={{ justifyContent: 'space-between' }}>
            <h2 style={{ margin: 0 }}>{item.title}</h2>
            <strong style={{ color: tone[item.status] }}>{item.status}{item.stale ? ' · STALE' : ''}</strong>
          </div>
          <p className="mono">Checked {new Date(item.checkedAt).toLocaleString()}{item.failureStage ? ` · stage ${item.failureStage}` : ''}</p>
          {item.observedError && <p className="error">{item.observedError}</p>}
          <ul>{item.evidence.map((line) => <li key={line}>{line}</li>)}</ul>
          <p className="muted">{item.remediation}{item.approvalRequired ? ' Approval required.' : ''}</p>
        </section>
      ))}

      <section className="card stack">
        <h2>Events</h2>
        {!report && !error && <p className="muted">Loading diagnostic events…</p>}
        {report?.events.length === 0 && <p className="muted">No events match this filter.</p>}
        {report?.events.map((event) => (
          <article key={event.event_id} className="card" style={{ padding: 12 }}>
            <button type="button" className="button-secondary" onClick={() => setOpenId(openId === event.event_id ? '' : event.event_id)}>
              {event.timestamp} · {event.service}/{event.component} · {event.response_classification || event.status}
            </button>
            <p>{event.sanitized_error_message || event.operation}</p>
            {openId === event.event_id && (
              <pre className="mono" style={{ whiteSpace: 'pre-wrap' }}>{JSON.stringify(event, null, 2)}</pre>
            )}
          </article>
        ))}
      </section>
    </div>
  );
}
