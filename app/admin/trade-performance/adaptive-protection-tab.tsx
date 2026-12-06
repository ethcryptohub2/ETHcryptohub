'use client';

import React, { useState, useEffect, useCallback } from 'react';
import type { AdaptiveProtectionConfig } from '@/lib/adaptive-profit-protection';
import type { MonitorHealth } from '@/lib/progressive-price-monitor';

interface ExecutionItem {
  id: string | number;
  user_id: number;
  symbol: string;
  side: 'LONG' | 'SHORT';
  strategy: string;
  entry_price: string;
  actual_fill_price: string;
  quantity: string;
  stop_loss: string;
  tp1_price: string;
  tp2_price: string;
  tp3_price: string;
  sl_order_id?: string | null;
  sl_client_algo_id?: string | null;
  tp_order_id?: string | null;
  tp_client_algo_id?: string | null;
  trailing_order_id?: string | null;
  trailing_client_algo_id?: string | null;
  exit_fill_price?: string | null;
  exit_reason?: string | null;
  realized_pnl?: string | null;
  net_realized_pnl?: string | null;
  execution_status: string;
  created_at: string;
  closed_at?: string | null;
  progressive_sl_stage: string;
  progressive_sl_price?: string | null;
  progressive_sl_order_id?: string | null;
  progressive_sl_client_algo_id?: string | null;
  last_progressive_sl_update_at?: string | null;
  max_favorable_progress?: string | null;
  max_favorable_price?: string | null;
  mfe_percent?: string | null;
  tp1_reached_at?: string | null;
  tp2_reached_at?: string | null;
  tp3_reached_at?: string | null;
}

interface LifecycleEvent {
  id: string | number;
  event_type: string;
  source: string;
  price?: string | null;
  activation_price?: string | null;
  callback_rate?: string | null;
  exchange_order_id?: string | null;
  client_order_id?: string | null;
  order_type?: string | null;
  side?: string | null;
  event_time: string;
  payload?: unknown;
}

export function AdaptiveProtectionTab({
  fmtUsdt,
  fmtDate,
}: {
  fmtUsdt: (val: number | null | undefined, includeSign?: boolean) => string;
  fmtDate: (isoStr: string | null | undefined) => string;
}) {
  const [config, setConfig] = useState<AdaptiveProtectionConfig | null>(null);
  const [monitor, setMonitor] = useState<MonitorHealth | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [executions, setExecutions] = useState<ExecutionItem[]>([]);
  const [selectedExecution, setSelectedExecution] = useState<ExecutionItem | null>(null);
  const [selectedEvents, setSelectedEvents] = useState<LifecycleEvent[]>([]);
  const [loadingEvents, setLoadingEvents] = useState(false);

  // Form states
  const [masterEnabled, setMasterEnabled] = useState(false);
  const [shadowMode, setShadowMode] = useState(true);
  const [emergencyStopKillSwitch, setEmergencyStopKillSwitch] = useState(false);
  const [standardStrategyEnabled, setStandardStrategyEnabled] = useState(true);
  const [highRiskStrategyEnabled, setHighRiskStrategyEnabled] = useState(true);
  const [allowedUserIdsStr, setAllowedUserIdsStr] = useState('');
  const [threshold25RiskReductionPct, setThreshold25RiskReductionPct] = useState(50);
  const [threshold50BreakevenEnabled, setThreshold50BreakevenEnabled] = useState(true);
  const [feeAdjustedBreakevenBufferPct, setFeeAdjustedBreakevenBufferPct] = useState(0.1);
  const [threshold75LockDistancePct, setThreshold75LockDistancePct] = useState(10);
  const [threshold90LockDistancePct, setThreshold90LockDistancePct] = useState(40);
  const [minSlAdjustmentIntervalSeconds, setMinSlAdjustmentIntervalSeconds] = useState(15);
  const [minPriceMovementPct, setMinPriceMovementPct] = useState(0.1);
  const [trailingCallbackRate, setTrailingCallbackRate] = useState(1.0);

  const fetchSettings = useCallback(async () => {
    try {
      const res = await fetch('/api/admin/adaptive-protection/settings');
      if (res.ok) {
        const json = await res.json();
        const c = json.data as AdaptiveProtectionConfig;
        setConfig(c);
        setMonitor(json.monitor);

        setMasterEnabled(c.masterEnabled);
        setShadowMode(c.shadowMode);
        setEmergencyStopKillSwitch(c.emergencyStopKillSwitch);
        setStandardStrategyEnabled(c.standardStrategyEnabled);
        setHighRiskStrategyEnabled(c.highRiskStrategyEnabled);
        setAllowedUserIdsStr(Array.isArray(c.allowedUserIds) ? c.allowedUserIds.join(', ') : '');
        setThreshold25RiskReductionPct(c.threshold25RiskReductionPct ?? 50);
        setThreshold50BreakevenEnabled(c.threshold50BreakevenEnabled ?? true);
        setFeeAdjustedBreakevenBufferPct(c.feeAdjustedBreakevenBufferPct ?? 0.1);
        setThreshold75LockDistancePct(c.threshold75LockDistancePct ?? 10);
        setThreshold90LockDistancePct(c.threshold90LockDistancePct ?? 40);
        setMinSlAdjustmentIntervalSeconds(c.minSlAdjustmentIntervalSeconds ?? 15);
        setMinPriceMovementPct(c.minPriceMovementPct ?? 0.1);
        setTrailingCallbackRate(c.trailingCallbackRate ?? 1.0);
      }
    } catch (err) {
      console.error('Failed to load adaptive protection settings:', err);
    } finally {
      setLoading(false);
    }
  }, []);

  const fetchExecutions = useCallback(async () => {
    try {
      const res = await fetch('/api/admin/adaptive-protection/lifecycle');
      if (res.ok) {
        const json = await res.json();
        setExecutions(json.executions || []);
      }
    } catch (err) {
      console.error('Failed to load executions:', err);
    }
  }, []);

  const inspectTimeline = async (exec: ExecutionItem) => {
    setSelectedExecution(exec);
    setLoadingEvents(true);
    setSelectedEvents([]);
    try {
      const res = await fetch(`/api/admin/adaptive-protection/lifecycle?executionId=${exec.id}`);
      if (res.ok) {
        const json = await res.json();
        setSelectedEvents(json.events || []);
      }
    } catch (err) {
      console.error('Failed to load lifecycle events for execution:', err);
    } finally {
      setLoadingEvents(false);
    }
  };

  useEffect(() => {
    const timer = setTimeout(() => {
      void fetchSettings();
      void fetchExecutions();
    }, 0);
    return () => clearTimeout(timer);
  }, [fetchSettings, fetchExecutions]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setSaveMessage(null);
    setErrorMessage(null);

    const userIds = allowedUserIdsStr
      .split(',')
      .map((s) => parseInt(s.trim(), 10))
      .filter((n) => !isNaN(n) && n > 0);

    const payload: Partial<AdaptiveProtectionConfig> = {
      masterEnabled,
      shadowMode,
      emergencyStopKillSwitch,
      standardStrategyEnabled,
      highRiskStrategyEnabled,
      allowedUserIds: userIds,
      threshold25RiskReductionPct,
      threshold50BreakevenEnabled,
      feeAdjustedBreakevenBufferPct,
      threshold75LockDistancePct,
      threshold90LockDistancePct,
      minSlAdjustmentIntervalSeconds,
      minPriceMovementPct,
      trailingCallbackRate,
    };

    try {
      const res = await fetch('/api/admin/adaptive-protection/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      if (res.ok) {
        const json = await res.json();
        setConfig(json.data);
        setMonitor(json.monitor);
        setSaveMessage('Adaptive Profit Protection settings successfully updated and applied.');
        setTimeout(() => setSaveMessage(null), 5000);
      } else {
        const errJson = await res.json();
        setErrorMessage(errJson.error || 'Failed to update settings.');
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Network error.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      {/* Status Bar */}
      <div className="card" style={{ padding: '16px 20px', background: 'var(--surface-raised)', border: '1px solid var(--surface-border)' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ fontSize: 18 }}>🛡️</span>
              <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>Adaptive Profit Protection & Progressive Stop Loss</h3>
              <span
                className="badge"
                style={{
                  background: masterEnabled ? 'rgba(34, 197, 94, 0.15)' : 'rgba(239, 68, 68, 0.15)',
                  color: masterEnabled ? '#22c55e' : '#ef4444',
                  border: `1px solid ${masterEnabled ? 'rgba(34, 197, 94, 0.3)' : 'rgba(239, 68, 68, 0.3)'}`,
                  fontSize: 11,
                }}
              >
                {masterEnabled ? 'ENGINE ACTIVE' : 'MASTER DISABLED'}
              </span>
              <span
                className="badge"
                style={{
                  background: shadowMode ? 'rgba(245, 158, 11, 0.15)' : 'rgba(56, 189, 248, 0.15)',
                  color: shadowMode ? '#f59e0b' : '#38bdf8',
                  border: `1px solid ${shadowMode ? 'rgba(245, 158, 11, 0.3)' : 'rgba(56, 189, 248, 0.3)'}`,
                  fontSize: 11,
                }}
              >
                {shadowMode ? 'SHADOW MODE (ZERO MUTATIONS)' : 'EXCHANGE LIVE DEMO'}
              </span>
              {emergencyStopKillSwitch && (
                <span
                  className="badge"
                  style={{
                    background: 'rgba(239, 68, 68, 0.25)',
                    color: '#ef4444',
                    border: '1px solid rgba(239, 68, 68, 0.6)',
                    fontSize: 11,
                    fontWeight: 700,
                  }}
                >
                  ⚠️ EMERGENCY KILL SWITCH ARMED
                </span>
              )}
            </div>
            <p style={{ margin: '4px 0 0', fontSize: 12, color: 'var(--text-secondary)' }}>
              Real-time mark price progress tracking toward TP1 with non-loosening ratchet stop loss protection.
            </p>
          </div>

          {monitor && (
            <div style={{ display: 'flex', gap: 14, alignItems: 'center' }}>
              <div style={{ textAlign: 'right' }}>
                <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>WebSocket Monitor</div>
                <div style={{ fontSize: 13, fontWeight: 700, color: monitor.state === 'CONNECTED' ? '#22c55e' : '#f59e0b' }}>
                  {monitor.state} ({monitor.activeSymbols.length} pairs)
                </div>
              </div>
              <div style={{ textAlign: 'right' }}>
                <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>Decisions / Updates</div>
                <div className="mono" style={{ fontSize: 13, fontWeight: 700 }}>
                  {monitor.evaluationsTotal} / {monitor.updatesTotal}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {saveMessage && (
        <div style={{ padding: '12px 16px', borderRadius: 8, background: 'rgba(34, 197, 94, 0.15)', border: '1px solid #22c55e', color: '#22c55e', fontSize: 13 }}>
          ✓ {saveMessage}
        </div>
      )}
      {errorMessage && (
        <div style={{ padding: '12px 16px', borderRadius: 8, background: 'rgba(239, 68, 68, 0.15)', border: '1px solid #ef4444', color: '#ef4444', fontSize: 13 }}>
          ✕ {errorMessage}
        </div>
      )}

      {/* Main Settings Form */}
      <form onSubmit={handleSave} style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 16 }}>
          {/* Section 1: Engine Controls */}
          <div className="card" style={{ padding: '16px 20px', display: 'flex', flexDirection: 'column', gap: 14 }}>
            <h4 style={{ margin: 0, fontSize: 14, fontWeight: 700, color: 'var(--accent)' }}>1. Global Master & Safety Controls</h4>

            <label style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={masterEnabled}
                onChange={(e) => setMasterEnabled(e.target.checked)}
                style={{ width: 16, height: 16 }}
              />
              <div>
                <strong style={{ fontSize: 13 }}>Master Protection Engine Switch</strong>
                <p style={{ margin: 0, fontSize: 11, color: 'var(--text-muted)' }}>
                  Enables progressive evaluation and stop adjustment for eligible trades.
                </p>
              </div>
            </label>

            <label style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={shadowMode}
                onChange={(e) => setShadowMode(e.target.checked)}
                style={{ width: 16, height: 16 }}
              />
              <div>
                <strong style={{ fontSize: 13 }}>Shadow Monitoring Mode</strong>
                <p style={{ margin: 0, fontSize: 11, color: 'var(--text-muted)' }}>
                  Records MFE and simulated candidate stop updates without placing or cancelling exchange orders.
                </p>
              </div>
            </label>

            <label style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer', background: 'rgba(239, 68, 68, 0.08)', padding: '8px 10px', borderRadius: 6 }}>
              <input
                type="checkbox"
                checked={emergencyStopKillSwitch}
                onChange={(e) => setEmergencyStopKillSwitch(e.target.checked)}
                style={{ width: 16, height: 16 }}
              />
              <div>
                <strong style={{ fontSize: 13, color: '#ef4444' }}>Emergency Protection-Update Kill Switch</strong>
                <p style={{ margin: 0, fontSize: 11, color: 'var(--text-muted)' }}>
                  Immediately freezes all stop modifications while strictly retaining existing exchange orders.
                </p>
              </div>
            </label>

            <div style={{ display: 'flex', gap: 16, marginTop: 4 }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
                <input
                  type="checkbox"
                  checked={standardStrategyEnabled}
                  onChange={(e) => setStandardStrategyEnabled(e.target.checked)}
                />
                Standard Strategy
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
                <input
                  type="checkbox"
                  checked={highRiskStrategyEnabled}
                  onChange={(e) => setHighRiskStrategyEnabled(e.target.checked)}
                />
                High-Risk Scalping
              </label>
            </div>

            <div>
              <label style={{ fontSize: 12, fontWeight: 600, display: 'block', marginBottom: 4 }}>
                User Experimental Whitelist (IDs):
              </label>
              <input
                type="text"
                value={allowedUserIdsStr}
                onChange={(e) => setAllowedUserIdsStr(e.target.value)}
                placeholder="Leave blank for all users, or comma-separated (e.g. 1, 2)"
                style={{
                  width: '100%',
                  padding: '8px 10px',
                  borderRadius: 6,
                  background: 'var(--surface-input)',
                  border: '1px solid var(--surface-border)',
                  color: 'inherit',
                  fontSize: 12,
                }}
              />
            </div>
          </div>

          {/* Section 2: Milestones & Thresholds */}
          <div className="card" style={{ padding: '16px 20px', display: 'flex', flexDirection: 'column', gap: 14 }}>
            <h4 style={{ margin: 0, fontSize: 14, fontWeight: 700, color: 'var(--accent)' }}>2. Progressive Milestones (Before TP1)</h4>

            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
                <span>Milestone 1 (25% progress): Risk Reduction</span>
                <strong>{threshold25RiskReductionPct}%</strong>
              </div>
              <input
                type="range"
                min={10}
                max={90}
                step={5}
                value={threshold25RiskReductionPct}
                onChange={(e) => setThreshold25RiskReductionPct(Number(e.target.value))}
                style={{ width: '100%' }}
              />
              <span style={{ fontSize: 10, color: 'var(--text-muted)' }}>
                Reduces initial SL risk by {threshold25RiskReductionPct}% once mark price achieves 25% progress toward TP1.
              </span>
            </div>

            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, alignItems: 'center' }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <input
                    type="checkbox"
                    checked={threshold50BreakevenEnabled}
                    onChange={(e) => setThreshold50BreakevenEnabled(e.target.checked)}
                  />
                  <span>Milestone 2 (50% progress): Fee-Adjusted Break-Even</span>
                </label>
                <strong>+{feeAdjustedBreakevenBufferPct.toFixed(2)}%</strong>
              </div>
              <input
                type="range"
                min={0.05}
                max={0.3}
                step={0.01}
                value={feeAdjustedBreakevenBufferPct}
                onChange={(e) => setFeeAdjustedBreakevenBufferPct(Number(e.target.value))}
                style={{ width: '100%' }}
              />
              <span style={{ fontSize: 10, color: 'var(--text-muted)' }}>
                Locks entry fill price + {feeAdjustedBreakevenBufferPct.toFixed(2)}% buffer to absorb round-trip taker fees.
              </span>
            </div>

            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
                <span>Milestone 3 (75% progress): Profit Lock</span>
                <strong>{threshold75LockDistancePct}% of TP1 distance</strong>
              </div>
              <input
                type="range"
                min={5}
                max={30}
                step={1}
                value={threshold75LockDistancePct}
                onChange={(e) => setThreshold75LockDistancePct(Number(e.target.value))}
                style={{ width: '100%' }}
              />
            </div>

            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
                <span>Milestone 4 (90% progress): High Profit Lock</span>
                <strong>{threshold90LockDistancePct}% of TP1 distance</strong>
              </div>
              <input
                type="range"
                min={20}
                max={60}
                step={5}
                value={threshold90LockDistancePct}
                onChange={(e) => setThreshold90LockDistancePct(Number(e.target.value))}
                style={{ width: '100%' }}
              />
            </div>
          </div>

          {/* Section 3: Safety Guardrails */}
          <div className="card" style={{ padding: '16px 20px', display: 'flex', flexDirection: 'column', gap: 14 }}>
            <h4 style={{ margin: 0, fontSize: 14, fontWeight: 700, color: 'var(--accent)' }}>3. Rate Limits & Cooldown Guardrails</h4>

            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
                <span>Minimum SL Modification Interval</span>
                <strong>{minSlAdjustmentIntervalSeconds} seconds</strong>
              </div>
              <input
                type="range"
                min={5}
                max={120}
                step={5}
                value={minSlAdjustmentIntervalSeconds}
                onChange={(e) => setMinSlAdjustmentIntervalSeconds(Number(e.target.value))}
                style={{ width: '100%' }}
              />
              <span style={{ fontSize: 10, color: 'var(--text-muted)' }}>
                Prevents order rate-limit exhaustion by throttling stop order replacements.
              </span>
            </div>

            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
                <span>Minimum Price Movement Filter</span>
                <strong>{minPriceMovementPct.toFixed(2)}%</strong>
              </div>
              <input
                type="range"
                min={0.05}
                max={0.5}
                step={0.05}
                value={minPriceMovementPct}
                onChange={(e) => setMinPriceMovementPct(Number(e.target.value))}
                style={{ width: '100%' }}
              />
              <span style={{ fontSize: 10, color: 'var(--text-muted)' }}>
                Ignores micro-tick noise that does not shift the stop by at least this percentage.
              </span>
            </div>

            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
                <span>Exchange Trailing Callback Rate</span>
                <strong>{trailingCallbackRate.toFixed(1)}%</strong>
              </div>
              <span style={{ fontSize: 10, color: 'var(--text-muted)' }}>
                Activates upon reaching TP1 with Binance native trailing stop order.
              </span>
            </div>

            <div style={{ marginTop: 'auto', paddingTop: 10 }}>
              <button
                type="submit"
                disabled={saving}
                className="button-primary"
                style={{
                  width: '100%',
                  padding: '10px 18px',
                  fontWeight: 700,
                  fontSize: 13,
                  cursor: saving ? 'not-allowed' : 'pointer',
                }}
              >
                {saving ? 'Saving & Applying...' : 'Save & Apply Settings'}
              </button>
            </div>
          </div>
        </div>
      </form>

      {/* Active Executions Table with Adaptive Protection Status */}
      <div className="card" style={{ padding: '18px 20px', display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div>
            <h3 style={{ fontSize: 14, fontWeight: 700, margin: 0 }}>Active & Recent Adaptive Protection Executions</h3>
            <p className="muted" style={{ margin: '4px 0 0', fontSize: 12 }}>
              Real-time MFE, TP1 normalized progress, progressive stop levels, and exchange algo order IDs.
            </p>
          </div>
          <button
            type="button"
            className="button-secondary"
            onClick={fetchExecutions}
            style={{ fontSize: 12, padding: '4px 12px' }}
          >
            ↻ Refresh Positions
          </button>
        </div>

        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
            <thead>
              <tr style={{ borderBottom: '1px solid var(--surface-border)', textAlign: 'left', color: 'var(--text-muted)' }}>
                <th style={{ padding: '8px' }}>Trade / ID</th>
                <th style={{ padding: '8px' }}>Side / Strat</th>
                <th style={{ padding: '8px' }}>Entry Fill</th>
                <th style={{ padding: '8px' }}>Current SL</th>
                <th style={{ padding: '8px' }}>TP1 Price</th>
                <th style={{ padding: '8px' }}>Max Progress</th>
                <th style={{ padding: '8px' }}>MFE</th>
                <th style={{ padding: '8px' }}>Progressive Stage</th>
                <th style={{ padding: '8px' }}>Status</th>
                <th style={{ padding: '8px', textAlign: 'center' }}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {executions.length === 0 ? (
                <tr>
                  <td colSpan={10} style={{ padding: 24, textAlign: 'center', color: 'var(--text-muted)' }}>
                    No trade executions found.
                  </td>
                </tr>
              ) : (
                executions.map((item) => {
                  const progressPct = ((Number(item.max_favorable_progress) || 0) * 100).toFixed(1);
                  return (
                    <tr key={item.id} style={{ borderBottom: '1px solid var(--surface-border)' }}>
                      <td style={{ padding: '10px 8px' }}>
                        <div style={{ fontWeight: 700 }}>{item.symbol}</div>
                        <div className="mono" style={{ fontSize: 10, color: 'var(--text-muted)' }}>#{item.id}</div>
                      </td>
                      <td style={{ padding: '10px 8px' }}>
                        <span className={`badge ${item.side === 'LONG' ? 'badge-success' : 'badge-danger'}`} style={{ fontSize: 10 }}>
                          {item.side}
                        </span>
                        <div style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 2 }}>{item.strategy}</div>
                      </td>
                      <td style={{ padding: '10px 8px' }} className="mono">
                        ${Number(item.actual_fill_price || item.entry_price).toFixed(4)}
                      </td>
                      <td style={{ padding: '10px 8px' }}>
                        <div className="mono" style={{ fontWeight: 700, color: '#f59e0b' }}>
                          ${Number(item.progressive_sl_price || item.stop_loss).toFixed(4)}
                        </div>
                        {item.progressive_sl_price && (
                          <div style={{ fontSize: 10, color: 'var(--text-muted)' }}>
                            orig: ${Number(item.stop_loss).toFixed(4)}
                          </div>
                        )}
                      </td>
                      <td style={{ padding: '10px 8px' }} className="mono">
                        ${Number(item.tp1_price).toFixed(4)}
                      </td>
                      <td style={{ padding: '10px 8px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <div style={{ width: 60, height: 6, background: 'var(--surface-border)', borderRadius: 3, overflow: 'hidden' }}>
                            <div
                              style={{
                                width: `${Math.min(100, Math.max(0, Number(progressPct)))}%`,
                                height: '100%',
                                background: Number(progressPct) >= 100 ? '#22c55e' : '#38bdf8',
                              }}
                            />
                          </div>
                          <span className="mono" style={{ fontSize: 11, fontWeight: 700 }}>
                            {progressPct}%
                          </span>
                        </div>
                      </td>
                      <td style={{ padding: '10px 8px' }} className="mono">
                        {item.mfe_percent ? `+${Number(item.mfe_percent).toFixed(2)}%` : '0.00%'}
                      </td>
                      <td style={{ padding: '10px 8px' }}>
                        <span
                          className="badge"
                          style={{
                            fontSize: 10,
                            padding: '2px 8px',
                            background:
                              item.progressive_sl_stage === 'STAGE_4_PROFIT_LOCK_40' ? 'rgba(34, 197, 94, 0.2)' :
                              item.progressive_sl_stage === 'STAGE_3_PROFIT_LOCK_10' ? 'rgba(56, 189, 248, 0.2)' :
                              item.progressive_sl_stage === 'STAGE_2_FEE_ADJUSTED_BREAKEVEN' ? 'rgba(245, 158, 11, 0.2)' :
                              item.progressive_sl_stage === 'STAGE_1_RISK_REDUCED_50' ? 'rgba(168, 85, 247, 0.2)' :
                              'rgba(148, 163, 184, 0.15)',
                            color:
                              item.progressive_sl_stage === 'STAGE_4_PROFIT_LOCK_40' ? '#22c55e' :
                              item.progressive_sl_stage === 'STAGE_3_PROFIT_LOCK_10' ? '#38bdf8' :
                              item.progressive_sl_stage === 'STAGE_2_FEE_ADJUSTED_BREAKEVEN' ? '#f59e0b' :
                              item.progressive_sl_stage === 'STAGE_1_RISK_REDUCED_50' ? '#a855f7' :
                              '#94a3b8',
                          }}
                        >
                          {item.progressive_sl_stage || 'STAGE_0_ENTRY'}
                        </span>
                      </td>
                      <td style={{ padding: '10px 8px' }}>
                        <span className={`badge ${item.closed_at ? 'badge-secondary' : 'badge-success'}`} style={{ fontSize: 10 }}>
                          {item.closed_at ? 'CLOSED' : item.execution_status}
                        </span>
                      </td>
                      <td style={{ padding: '10px 8px', textAlign: 'center' }}>
                        <button
                          type="button"
                          className="button-secondary"
                          onClick={() => inspectTimeline(item)}
                          style={{ fontSize: 11, padding: '3px 8px' }}
                        >
                          Inspect Timeline →
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Per-Trade Lifecycle Timeline Drawer */}
      {selectedExecution && (
        <div
          style={{
            position: 'fixed',
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            background: 'rgba(0, 0, 0, 0.65)',
            zIndex: 9999,
            display: 'flex',
            justifyContent: 'flex-end',
          }}
        >
          <div
            style={{
              width: '100%',
              maxWidth: 680,
              height: '100%',
              background: 'var(--surface)',
              boxShadow: 'var(--card-shadow-hover)',
              display: 'flex',
              flexDirection: 'column',
              overflowY: 'auto',
              padding: 24,
              gap: 16,
            }}
          >
            {/* Header */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div>
                <h3 style={{ margin: 0, fontSize: 18, fontWeight: 700 }}>
                  {selectedExecution.symbol} — Execution #{selectedExecution.id}
                </h3>
                <p style={{ margin: '2px 0 0', fontSize: 12, color: 'var(--text-muted)' }}>
                  Side: {selectedExecution.side} | Strategy: {selectedExecution.strategy} | Status: {selectedExecution.execution_status}
                </p>
              </div>
              <button
                type="button"
                className="button-secondary"
                onClick={() => setSelectedExecution(null)}
                style={{ fontSize: 16, padding: '4px 10px', cursor: 'pointer' }}
              >
                ✕
              </button>
            </div>

            {/* Quick Metrics Grid */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 10 }}>
              <div className="card" style={{ padding: '10px 12px' }}>
                <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>Entry Fill</span>
                <div className="mono" style={{ fontSize: 14, fontWeight: 700 }}>
                  ${Number(selectedExecution.actual_fill_price || selectedExecution.entry_price).toFixed(4)}
                </div>
              </div>
              <div className="card" style={{ padding: '10px 12px' }}>
                <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>Current SL</span>
                <div className="mono" style={{ fontSize: 14, fontWeight: 700, color: '#f59e0b' }}>
                  ${Number(selectedExecution.progressive_sl_price || selectedExecution.stop_loss).toFixed(4)}
                </div>
              </div>
              <div className="card" style={{ padding: '10px 12px' }}>
                <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>Max Progress</span>
                <div className="mono" style={{ fontSize: 14, fontWeight: 700, color: '#38bdf8' }}>
                  {((Number(selectedExecution.max_favorable_progress) || 0) * 100).toFixed(1)}%
                </div>
              </div>
              <div className="card" style={{ padding: '10px 12px' }}>
                <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>Net Realized PnL</span>
                <div
                  className="mono"
                  style={{
                    fontSize: 14,
                    fontWeight: 700,
                    color:
                      selectedExecution.net_realized_pnl == null
                        ? 'var(--text-muted)'
                        : Number(selectedExecution.net_realized_pnl) > 0
                          ? '#22c55e'
                          : Number(selectedExecution.net_realized_pnl) < 0
                            ? '#ef4444'
                            : 'var(--text-muted)',
                  }}
                >
                  {selectedExecution.net_realized_pnl != null ? fmtUsdt(Number(selectedExecution.net_realized_pnl), true) : 'Pending'}
                </div>
              </div>
            </div>

            {/* Timeline Events List */}
            <h4 style={{ margin: '10px 0 4px', fontSize: 14, fontWeight: 700 }}>
              Complete Lifecycle Events ({selectedEvents.length})
            </h4>

            {loadingEvents ? (
              <div style={{ padding: 30, textAlign: 'center', color: 'var(--text-muted)' }}>
                Loading event audit history...
              </div>
            ) : selectedEvents.length === 0 ? (
              <div style={{ padding: 20, textAlign: 'center', color: 'var(--text-muted)' }}>
                No recorded lifecycle events found for this execution.
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {selectedEvents.map((ev, idx) => (
                  <div
                    key={ev.id || idx}
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 4,
                      padding: '10px 14px',
                      borderRadius: 8,
                      background: 'var(--surface-raised)',
                      border: '1px solid var(--surface-border)',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <span
                          className="badge"
                          style={{
                            fontSize: 10,
                            padding: '2px 8px',
                            background:
                              ev.source === 'EXCHANGE_VERIFIED' ? 'rgba(34, 197, 94, 0.15)' : 'rgba(245, 158, 11, 0.15)',
                            color: ev.source === 'EXCHANGE_VERIFIED' ? '#22c55e' : '#f59e0b',
                          }}
                        >
                          {ev.source}
                        </span>
                        <strong style={{ fontSize: 13 }}>{ev.event_type}</strong>
                      </div>
                      <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                        {fmtDate(ev.event_time)}
                      </span>
                    </div>

                    <div style={{ display: 'flex', gap: 16, fontSize: 11, marginTop: 4, flexWrap: 'wrap' }}>
                      {ev.price && (
                        <div>
                          <span style={{ color: 'var(--text-muted)' }}>Price: </span>
                          <span className="mono" style={{ fontWeight: 700 }}>${Number(ev.price).toFixed(4)}</span>
                        </div>
                      )}
                      {ev.exchange_order_id && (
                        <div>
                          <span style={{ color: 'var(--text-muted)' }}>Order ID: </span>
                          <span className="mono">{ev.exchange_order_id}</span>
                        </div>
                      )}
                      {ev.client_order_id && (
                        <div>
                          <span style={{ color: 'var(--text-muted)' }}>Client ID: </span>
                          <span className="mono">{ev.client_order_id}</span>
                        </div>
                      )}
                    </div>

                    {ev.payload != null && typeof ev.payload === 'object' && (
                      <div
                        style={{
                          marginTop: 4,
                          padding: '6px 8px',
                          background: 'rgba(0,0,0,0.2)',
                          borderRadius: 4,
                          fontSize: 10,
                          fontFamily: 'monospace',
                          color: 'var(--text-secondary)',
                          whiteSpace: 'pre-wrap',
                          wordBreak: 'break-all',
                        }}
                      >
                        {JSON.stringify(ev.payload, null, 2)}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
