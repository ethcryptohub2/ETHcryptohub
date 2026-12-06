'use client';

import { useCallback, useEffect, useState } from 'react';
import type {
  ActivateFreshCycleResult,
  FreshCyclePreviewData,
  TradingCyclesReport,
} from '@/lib/trading-cycles';

async function requestFreshCyclePreview() {
  const response = await fetch('/api/admin/trade-performance/fresh-cycle-preview', {
    cache: 'no-store',
  });
  const body = (await response.json()) as { data?: FreshCyclePreviewData; error?: string };
  if (!response.ok || !body.data) {
    throw new Error(body.error ?? 'Fresh cycle preview unavailable.');
  }
  return body.data;
}

async function requestTradingCycles() {
  const response = await fetch('/api/admin/trade-performance/cycles', {
    cache: 'no-store',
  });
  const body = (await response.json()) as { data?: TradingCyclesReport; error?: string };
  if (!response.ok || !body.data) {
    throw new Error(body.error ?? 'Trading cycles report unavailable.');
  }
  return body.data;
}

export function FreshCyclePreviewTab() {
  const [preview, setPreview] = useState<FreshCyclePreviewData | null>(null);
  const [cyclesReport, setCyclesReport] = useState<TradingCyclesReport | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  const [stagingOpen, setStagingOpen] = useState(false);
  const [cycleLabel, setCycleLabel] = useState('');
  const [cycleNotes, setCycleNotes] = useState('');
  const [manualBackupConfirmed, setManualBackupConfirmed] = useState(false);
  const [ownerApprovalConfirmed, setOwnerApprovalConfirmed] = useState(false);
  const [acknowledgeOpenPositions, setAcknowledgeOpenPositions] = useState(false);
  const [confirmationPhrase, setConfirmationPhrase] = useState('');
  const [activating, setActivating] = useState(false);
  const [activationError, setActivationError] = useState('');
  const [activationResult, setActivationResult] = useState<ActivateFreshCycleResult | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [nextPreview, nextCycles] = await Promise.all([
        requestFreshCyclePreview(),
        requestTradingCycles(),
      ]);
      setPreview(nextPreview);
      setCyclesReport(nextCycles);
      setCycleLabel((current) => current || nextPreview.nextCyclePreview.proposedLabel);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Fresh cycle preview unavailable.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    void Promise.all([requestFreshCyclePreview(), requestTradingCycles()])
      .then(([nextPreview, nextCycles]) => {
        if (!active) return;
        setPreview(nextPreview);
        setCyclesReport(nextCycles);
        setCycleLabel((current) => current || nextPreview.nextCyclePreview.proposedLabel);
      })
      .catch((reason: unknown) => {
        if (active) {
          setError(reason instanceof Error ? reason.message : 'Fresh cycle preview unavailable.');
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  async function handleActivateCycle() {
    if (!preview) return;
    setActivating(true);
    setActivationError('');
    setActivationResult(null);
    try {
      const csrfResponse = await fetch('/api/csrf', { cache: 'no-store' });
      const csrfBody = (await csrfResponse.json()) as { data?: { csrfToken: string } };
      const csrfToken = csrfBody.data?.csrfToken;
      if (!csrfResponse.ok || !csrfToken) {
        throw new Error('Secure admin session unavailable. Refresh and retry.');
      }

      const response = await fetch('/api/admin/trade-performance/cycles', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrfToken,
        },
        body: JSON.stringify({
          action: 'ACTIVATE_FRESH_CYCLE',
          environment: preview.environment,
          label: cycleLabel.trim() || preview.nextCyclePreview.proposedLabel,
          notes: cycleNotes.trim() || undefined,
          manualBackupConfirmed,
          ownerApprovalConfirmed,
          acknowledgeOpenPositionsPreserved: preview.safetyChecks.requiresOpenPositionAcknowledgment
            ? acknowledgeOpenPositions
            : true,
          confirmationPhrase: confirmationPhrase.trim(),
        }),
      });

      const body = (await response.json()) as {
        data?: ActivateFreshCycleResult;
        error?: string;
        blockers?: string[];
      };

      if (!response.ok || !body.data) {
        const blockerDetail = body.blockers?.length ? ` (${body.blockers.join(' ')})` : '';
        throw new Error((body.error ?? 'Cycle activation failed.') + blockerDetail);
      }

      setActivationResult(body.data);
      setConfirmationPhrase('');
      setManualBackupConfirmed(false);
      setOwnerApprovalConfirmed(false);
      setAcknowledgeOpenPositions(false);
      setStagingOpen(false);
      await loadAll();
    } catch (reason) {
      setActivationError(reason instanceof Error ? reason.message : 'Cycle activation failed.');
    } finally {
      setActivating(false);
    }
  }

  if (loading) {
    return <div className="card" style={{ padding: 18 }}>Loading read-only cycle preview…</div>;
  }
  if (error) {
    return (
      <div className="card" role="alert" style={{ padding: 18, color: 'var(--text-danger)' }}>
        {error}
      </div>
    );
  }
  if (!preview) return null;

  const activeMetrics = cyclesReport?.activeCycle.metrics;
  const requiredPhrase = preview.safetyChecks.requiredConfirmationPhrase;
  const openPosAckSatisfied =
    !preview.safetyChecks.requiresOpenPositionAcknowledgment || acknowledgeOpenPositions;
  const canSubmitActivation =
    preview.migrationApplied &&
    preview.safetyChecks.canActivate &&
    manualBackupConfirmed &&
    ownerApprovalConfirmed &&
    openPosAckSatisfied &&
    confirmationPhrase.trim() === requiredPhrase &&
    !activating;

  const preservedCards = [
    ['Historical signals preserved', preview.preservedHistory.signals.toLocaleString()],
    ['Binance Demo executions preserved', preview.preservedHistory.demoExecutions.toLocaleString()],
    ['Exchange evidence records', preview.preservedHistory.demoEvidenceRecords.toLocaleString()],
    ['Quality decisions preserved', preview.preservedHistory.qualityDecisions.toLocaleString()],
    ['Verified closed trades', preview.preservedHistory.verifiedClosedTrades.toLocaleString()],
    ['Verified net P&L', `${preview.preservedHistory.verifiedNetPnl.toFixed(4)} USDT`],
    ['Open Demo positions (untouched)', preview.demoReadiness.openPositions.toLocaleString()],
    ['Protection failures (blocker)', preview.demoReadiness.protectionFailed.toLocaleString()],
  ];

  const isolationCards = [
    ['Completed executions to archive', preview.isolationImpact.archivableCompletedExecutions.toLocaleString()],
    ['Pending execution jobs to cancel', preview.isolationImpact.pendingExecutionJobs.toLocaleString()],
    ['Signals to archive (no delete)', preview.isolationImpact.archivableSignals.toLocaleString()],
    ['Stale open signals to isolate', preview.isolationImpact.staleOpenSignals.toLocaleString()],
    ['Quality decisions to archive', preview.isolationImpact.archivableQualityDecisions.toLocaleString()],
    ['Stale AI tasks to expire', preview.isolationImpact.staleAiTasksPending.toLocaleString()],
    ['Stale Square jobs to cancel', preview.isolationImpact.staleSquareJobsPending.toLocaleString()],
    ['Active high-risk signals (info)', preview.isolationImpact.highRiskActiveSignals.toLocaleString()],
  ];

  return (
    <section style={{ display: 'grid', gap: 14 }}>
      <div className="card" style={{ padding: 16, borderLeft: '3px solid #f59e0b' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
          <strong>
            Fresh Trading Cycle · {preview.activeCycle.cycleKey} ·{' '}
            {preview.migrationApplied ? 'STAGED FOR OWNER APPROVAL' : 'MIGRATION PENDING (DRY-RUN ONLY)'}
          </strong>
          <button type="button" onClick={() => void loadAll()} disabled={loading}>
            Refresh read-only preview
          </button>
        </div>
        <p style={{ marginBottom: 6, color: 'var(--text-muted)' }}>
          Dry-run preview is read-only and makes zero changes. Activating a new cycle starts at{' '}
          <strong>0 closed trades / 0.0000 USDT / Win rate: Unavailable</strong> (requires at least{' '}
          {preview.safetyChecks.minimumTradesForWinRate} verified closed trades), preserves 100% of historical
          rows and reconciliation evidence, never resets unresolved open/unprotected exchange positions,
          and never alters Binance balances.
        </p>
        <small>Evidence snapshot: {new Date(preview.generatedAt).toLocaleString()}</small>
      </div>

      {activationResult && (
        <div className="card" role="status" style={{ padding: 16, borderLeft: '3px solid #10b981' }}>
          <strong>
            New cycle activated: {activationResult.activeCycle.cycleKey} ({activationResult.activeCycle.label})
          </strong>
          <p style={{ marginBottom: 0 }}>
            Archived {activationResult.archivedCycle.cycleKey}:{' '}
            {activationResult.isolationCounts.archivedExecutions} executions,{' '}
            {activationResult.isolationCounts.archivedSignals} signals,{' '}
            {activationResult.isolationCounts.archivedQualityDecisions} quality decisions,{' '}
            {activationResult.isolationCounts.expiredAiTasks} AI tasks expired,{' '}
            {activationResult.isolationCounts.cancelledSquareJobs} Square jobs cancelled,{' '}
            {activationResult.isolationCounts.preservedOpenPositions} open positions untouched,{' '}
            {activationResult.recordsDeleted} records deleted.
          </p>
        </div>
      )}

      {activeMetrics && (
        <div className="card" style={{ padding: 16 }}>
          <h3 style={{ marginTop: 0 }}>
            Active Cycle Reporting · {cyclesReport?.activeCycle.cycleKey} ({cyclesReport?.activeCycle.label})
          </h3>
          <div
            className="perf-summary-grid"
            style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(160px,1fr))', gap: 12 }}
          >
            <div className="card" style={{ padding: 12 }}>
              <small>Verified Closed Trades</small>
              <div style={{ fontSize: 20, fontWeight: 700 }}>{activeMetrics.verifiedClosedTrades}</div>
            </div>
            <div className="card" style={{ padding: 12 }}>
              <small>Cycle Net Realized P&amp;L</small>
              <div style={{ fontSize: 20, fontWeight: 700 }}>{activeMetrics.netRealizedPnl.toFixed(4)} USDT</div>
            </div>
            <div className="card" style={{ padding: 12 }}>
              <small>Cycle Win Rate</small>
              <div style={{ fontSize: 20, fontWeight: 700 }}>{activeMetrics.winRateLabel}</div>
              {activeMetrics.winRateSufficiencyReason && (
                <small style={{ color: 'var(--text-muted)' }}>{activeMetrics.winRateSufficiencyReason}</small>
              )}
            </div>
            <div className="card" style={{ padding: 12 }}>
              <small>Cycle Profit Factor</small>
              <div style={{ fontSize: 20, fontWeight: 700 }}>
                {activeMetrics.profitFactor === null ? 'Unavailable' : activeMetrics.profitFactor.toFixed(2)}
              </div>
            </div>
            <div className="card" style={{ padding: 12 }}>
              <small>Cycle Signals / Decisions</small>
              <div style={{ fontSize: 20, fontWeight: 700 }}>
                {activeMetrics.signalsCount.toLocaleString()} / {activeMetrics.qualityDecisionsCount.toLocaleString()}
              </div>
            </div>
          </div>
        </div>
      )}

      <div
        className="perf-summary-grid"
        style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(190px,1fr))', gap: 12 }}
      >
        {preservedCards.map(([label, value]) => (
          <div className="card" style={{ padding: 14 }} key={label}>
            <small>{label}</small>
            <div style={{ fontSize: 20, fontWeight: 700 }}>{value}</div>
          </div>
        ))}
      </div>

      <div className="card" style={{ padding: 16 }}>
        <h3 style={{ marginTop: 0 }}>Dry-Run Cycle Isolation Impact (Zero Changes Applied)</h3>
        <div
          className="perf-summary-grid"
          style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(190px,1fr))', gap: 12, marginBottom: 12 }}
        >
          {isolationCards.map(([label, value]) => (
            <div className="card" style={{ padding: 12 }} key={label}>
              <small>{label}</small>
              <div style={{ fontSize: 18, fontWeight: 700 }}>{value}</div>
            </div>
          ))}
        </div>
        <p style={{ marginBottom: 6 }}>
          Queue/task tables discovered:{' '}
          {preview.detectedQueueTables.length ? preview.detectedQueueTables.join(', ') : 'none'}.
        </p>
        <p style={{ marginBottom: 0 }}>
          {preview.preservedHistory.matchedTradeFills.toLocaleString()} exchange trade-fill records are linked to
          executions and remain 100% preserved.
        </p>
        {preview.executionsByStatus.length > 0 && (
          <ul style={{ marginBottom: 0 }}>
            {preview.executionsByStatus.map(({ status, count }) => (
              <li key={status}>
                {status}: {count.toLocaleString()}
              </li>
            ))}
          </ul>
        )}
      </div>

      {cyclesReport && (
        <div className="card" style={{ padding: 16 }}>
          <h3 style={{ marginTop: 0 }}>Trading Cycles &amp; Previous-Cycle Comparison</h3>
          {cyclesReport.comparison ? (
            <div style={{ marginBottom: 12, padding: 12, border: '1px solid var(--surface-border)', borderRadius: 8 }}>
              <strong>
                {cyclesReport.comparison.currentCycleKey} vs. {cyclesReport.comparison.previousCycleKey}
              </strong>
              <p style={{ marginBottom: 0, color: 'var(--text-muted)' }}>
                Net P&amp;L delta: {cyclesReport.comparison.netRealizedPnlDelta >= 0 ? '+' : ''}
                {cyclesReport.comparison.netRealizedPnlDelta.toFixed(4)} USDT · Verified closed delta:{' '}
                {cyclesReport.comparison.verifiedClosedTradesDelta >= 0 ? '+' : ''}
                {cyclesReport.comparison.verifiedClosedTradesDelta} · Win rate delta:{' '}
                {cyclesReport.comparison.winRateDelta === null
                  ? 'Unavailable'
                  : `${cyclesReport.comparison.winRateDelta >= 0 ? '+' : ''}${cyclesReport.comparison.winRateDelta.toFixed(1)}%`}
              </p>
            </div>
          ) : (
            <p style={{ color: 'var(--text-muted)' }}>
              No archived cycles exist yet. Once a fresh cycle is activated, side-by-side cycle comparison will appear here.
            </p>
          )}
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
              <thead>
                <tr style={{ textAlign: 'left', borderBottom: '1px solid var(--surface-border)' }}>
                  <th style={{ padding: 8 }}>Cycle</th>
                  <th style={{ padding: 8 }}>Status</th>
                  <th style={{ padding: 8 }}>Verified Closed</th>
                  <th style={{ padding: 8 }}>Win Rate</th>
                  <th style={{ padding: 8 }}>Net P&amp;L (USDT)</th>
                  <th style={{ padding: 8 }}>Profit Factor</th>
                  <th style={{ padding: 8 }}>Open Pos.</th>
                  <th style={{ padding: 8 }}>Signals</th>
                </tr>
              </thead>
              <tbody>
                {cyclesReport.cycles.map((cycle) => (
                  <tr key={cycle.cycleKey} style={{ borderBottom: '1px solid var(--surface-border)' }}>
                    <td style={{ padding: 8 }}>
                      <strong>{cycle.cycleKey}</strong>
                      <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{cycle.label}</div>
                    </td>
                    <td style={{ padding: 8 }}>{cycle.status}</td>
                    <td style={{ padding: 8 }}>{cycle.metrics.verifiedClosedTrades}</td>
                    <td style={{ padding: 8 }}>{cycle.metrics.winRateLabel}</td>
                    <td style={{ padding: 8 }}>{cycle.metrics.netRealizedPnl.toFixed(4)}</td>
                    <td style={{ padding: 8 }}>
                      {cycle.metrics.profitFactor === null ? 'Unavailable' : cycle.metrics.profitFactor.toFixed(2)}
                    </td>
                    <td style={{ padding: 8 }}>{cycle.metrics.openPositions}</td>
                    <td style={{ padding: 8 }}>{cycle.metrics.signalsCount.toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <div className="card" style={{ padding: 16, borderLeft: '3px solid #ef4444' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
          <div>
            <strong>Owner-Approved Fresh Cycle Activation Gate</strong>
            <p style={{ margin: '4px 0 0', color: 'var(--text-muted)' }}>
              Requires manual backup confirmation, zero safety blockers, and explicit typed owner confirmation.
            </p>
          </div>
          <button type="button" onClick={() => setStagingOpen((open) => !open)}>
            {stagingOpen ? 'Hide activation gate' : 'Stage Owner-Approved Cycle Activation…'}
          </button>
        </div>

        {preview.safetyChecks.blockers.length > 0 && (
          <div style={{ marginTop: 12, color: 'var(--text-danger)' }}>
            <strong>Safety Blockers ({preview.safetyChecks.blockers.length}):</strong>
            <ul style={{ marginBottom: 0 }}>
              {preview.safetyChecks.blockers.map((blocker) => (
                <li key={blocker}>{blocker}</li>
              ))}
            </ul>
          </div>
        )}

        {preview.safetyChecks.warnings.length > 0 && (
          <div style={{ marginTop: 10, color: '#f59e0b' }}>
            <strong>Operational Warnings:</strong>
            <ul style={{ marginBottom: 0 }}>
              {preview.safetyChecks.warnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          </div>
        )}

        {stagingOpen && (
          <div style={{ marginTop: 14, display: 'grid', gap: 10, paddingTop: 12, borderTop: '1px solid var(--surface-border)' }}>
            <label style={{ display: 'grid', gap: 4 }}>
              <span>New Cycle Label ({preview.nextCyclePreview.cycleKey})</span>
              <input
                type="text"
                maxLength={120}
                value={cycleLabel}
                onChange={(event) => setCycleLabel(event.target.value)}
                placeholder={preview.nextCyclePreview.proposedLabel}
              />
            </label>
            <label style={{ display: 'grid', gap: 4 }}>
              <span>Operator Notes (optional)</span>
              <textarea
                rows={2}
                maxLength={1000}
                value={cycleNotes}
                onChange={(event) => setCycleNotes(event.target.value)}
                placeholder="Reason for cycle boundary, backup reference, or verification notes"
              />
            </label>
            <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <input
                type="checkbox"
                checked={manualBackupConfirmed}
                onChange={(event) => setManualBackupConfirmed(event.target.checked)}
              />
              <span>I confirm a manual DB &amp; reconciliation evidence backup has been verified.</span>
            </label>
            <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <input
                type="checkbox"
                checked={ownerApprovalConfirmed}
                onChange={(event) => setOwnerApprovalConfirmed(event.target.checked)}
              />
              <span>I am the owner / authorized admin approving archival of {preview.activeCycle.cycleKey} (zero deletions).</span>
            </label>
            {preview.safetyChecks.requiresOpenPositionAcknowledgment && (
              <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <input
                  type="checkbox"
                  checked={acknowledgeOpenPositions}
                  onChange={(event) => setAcknowledgeOpenPositions(event.target.checked)}
                />
                <span>
                  I acknowledge {preview.demoReadiness.openPositions} open exchange position(s) will remain live,
                  protected, and unarchived (Binance balances are never altered).
                </span>
              </label>
            )}
            <label style={{ display: 'grid', gap: 4 }}>
              <span>
                Type exact confirmation phrase: <code>{requiredPhrase}</code>
              </span>
              <input
                type="text"
                value={confirmationPhrase}
                onChange={(event) => setConfirmationPhrase(event.target.value)}
                placeholder={requiredPhrase}
              />
            </label>
            {activationError && (
              <p role="alert" style={{ color: 'var(--text-danger)', margin: 0 }}>
                {activationError}
              </p>
            )}
            <div>
              <button
                type="button"
                disabled={!canSubmitActivation}
                onClick={() => void handleActivateCycle()}
              >
                {activating ? 'Activating Fresh Cycle…' : `Activate ${preview.nextCyclePreview.cycleKey}`}
              </button>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
