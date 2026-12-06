'use client';

import { useEffect, useState } from 'react';

type FreshCyclePreview = {
  previewOnly: true;
  activationAvailable: false;
  generatedAt: string;
  proposedReportingBaseline: { closedTrades: number; netRealizedPnl: number };
  preservedHistory: {
    signals: number;
    demoExecutions: number;
    demoEvidenceRecords: number;
    matchedTradeFills: number;
    verifiedClosedTrades: number;
    verifiedNetPnl: number;
  };
  demoReadiness: {
    openPositions: number;
    protectionFailed: number;
    closedPendingReconciliation: number;
  };
  executionsByStatus: Array<{ status: string; count: number }>;
  detectedQueueTables: string[];
  changesMade: {
    recordsArchived: 0;
    jobsCancelled: 0;
    cycleActivated: false;
  };
};

async function requestFreshCyclePreview() {
  const response = await fetch('/api/admin/trade-performance/fresh-cycle-preview', {
    cache: 'no-store',
  });
  const body = await response.json() as { data?: FreshCyclePreview; error?: string };
  if (!response.ok || !body.data) {
    throw new Error(body.error ?? 'Fresh cycle preview unavailable.');
  }
  return body.data;
}

export function FreshCyclePreviewTab() {
  const [preview, setPreview] = useState<FreshCyclePreview | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  async function loadPreview() {
    setLoading(true);
    setError('');
    try {
      setPreview(await requestFreshCyclePreview());
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Fresh cycle preview unavailable.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    let active = true;
    void requestFreshCyclePreview()
      .then((data) => {
        if (active) setPreview(data);
      })
      .catch((reason: unknown) => {
        if (active) setError(reason instanceof Error ? reason.message : 'Fresh cycle preview unavailable.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, []);

  if (loading) return <div className="card" style={{ padding: 18 }}>Loading read-only cycle preview…</div>;
  if (error) return <div className="card" role="alert" style={{ padding: 18, color: 'var(--text-danger)' }}>{error}</div>;
  if (!preview) return null;

  const metrics = [
    ['Historical signals preserved', preview.preservedHistory.signals.toLocaleString()],
    ['Binance Demo executions preserved', preview.preservedHistory.demoExecutions.toLocaleString()],
    ['Exchange evidence records', preview.preservedHistory.demoEvidenceRecords.toLocaleString()],
    ['Verified closed trades', preview.preservedHistory.verifiedClosedTrades.toLocaleString()],
    ['Verified net P&L', `${preview.preservedHistory.verifiedNetPnl.toFixed(4)} USDT`],
    ['Open Demo positions', preview.demoReadiness.openPositions.toLocaleString()],
    ['Protection failures', preview.demoReadiness.protectionFailed.toLocaleString()],
    ['Closed awaiting reconciliation', preview.demoReadiness.closedPendingReconciliation.toLocaleString()],
  ];

  return (
    <section style={{ display: 'grid', gap: 14 }}>
      <div className="card" style={{ padding: 16, borderLeft: '3px solid #f59e0b' }}>
        <strong>Fresh Trading Cycle · PREVIEW ONLY · NOT ACTIVATED</strong>
        <p style={{ marginBottom: 0, color: 'var(--text-muted)' }}>
          Reporting baseline is proposed as 0 closed trades / 0.0000 USDT. This preview makes no changes:
          no history is archived or deleted, no queued jobs are cancelled, and no new cycle is activated.
          Owner approval and exchange reconciliation are still required.
        </p>
        <small>Evidence snapshot: {new Date(preview.generatedAt).toLocaleString()}</small>
      </div>
      <div className="perf-summary-grid" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(190px,1fr))', gap: 12 }}>
        {metrics.map(([label, value]) => (
          <div className="card" style={{ padding: 14 }} key={label}>
            <small>{label}</small>
            <div style={{ fontSize: 20, fontWeight: 700 }}>{value}</div>
          </div>
        ))}
      </div>
      <div className="card" style={{ padding: 16 }}>
        <h3>Preserved Binance Demo execution history</h3>
        {preview.executionsByStatus.length ? (
          <ul>{preview.executionsByStatus.map(({ status, count }) => <li key={status}>{status}: {count.toLocaleString()}</li>)}</ul>
        ) : <p>No Binance Demo execution rows were found.</p>}
        <p>{preview.preservedHistory.matchedTradeFills.toLocaleString()} exchange trade-fill records are linked to executions.</p>
        <p>
          Queue tables discovered: {preview.detectedQueueTables.length
            ? preview.detectedQueueTables.join(', ')
            : 'none'}.
          {' '}No job cancellation was attempted.
        </p>
      </div>
      <div>
        <button type="button" onClick={() => void loadPreview()} disabled={loading}>
          Refresh read-only preview
        </button>
      </div>
    </section>
  );
}
