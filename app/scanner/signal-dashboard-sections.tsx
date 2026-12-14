'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import type {
  ActiveTradeItem,
  AwaitingReviewItem,
  DashboardCycleFilter,
  DashboardScannerFilter,
  FinalSignalItem,
  SignalDashboardPayload,
  SignalHistoryItem,
} from '../api/signals/_dashboard';
import { playSignalAlarm } from '../notification-audio';
import { useAlarmPreferences } from '../use-alarm-preferences';

const SEEN_SIGNALS_STORAGE_KEY = 'smartexit-seen-final-signals-v1';
const MAX_STORED_SEEN_KEYS = 500;
const DASHBOARD_POLL_MS = 20_000;

type SectionKey = 'final' | 'awaiting' | 'trades' | 'history';

function fmtPrice(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) return '—';
  if (value >= 1000) return value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (value >= 1) return value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
  return value.toLocaleString('en-US', { minimumFractionDigits: 4, maximumFractionDigits: 6 });
}

function fmtPnl(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const sign = value > 0 ? '+' : '';
  return `${sign}${value.toFixed(2)} USDT`;
}

function readSeenSignalKeys(): Set<string> {
  if (typeof window === 'undefined') return new Set();
  try {
    const raw = window.localStorage.getItem(SEEN_SIGNALS_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((item): item is string => typeof item === 'string'));
  } catch {
    return new Set();
  }
}

function writeSeenSignalKeys(keys: Set<string>) {
  if (typeof window === 'undefined') return;
  try {
    const arr = Array.from(keys).slice(-MAX_STORED_SEEN_KEYS);
    window.localStorage.setItem(SEEN_SIGNALS_STORAGE_KEY, JSON.stringify(arr));
  } catch {
    // ignore storage quota errors
  }
}

function strategyLabel(scannerType: string): string {
  return scannerType === 'HIGH_RISK' || scannerType === 'HIGH_RISK_SCALPING' ? 'High-Risk' : 'Standard';
}

export function SignalDashboardSections({
  mode,
  scannerType = 'ALL',
  symbolFilter = '',
  title = 'AI-Verified Signal Command Dashboard',
}: {
  mode: 'customer' | 'admin';
  scannerType?: DashboardScannerFilter;
  symbolFilter?: string;
  title?: string;
}) {
  const [data, setData] = useState<SignalDashboardPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [activeSection, setActiveSection] = useState<SectionKey>('final');
  const [cycleFilter, setCycleFilter] = useState<DashboardCycleFilter>('ALL');
  const [nowMs, setNowMs] = useState(0);
  useEffect(() => {
    const initId = window.setTimeout(() => setNowMs(Date.now()), 0);
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => {
      window.clearTimeout(initId);
      window.clearInterval(id);
    };
  }, []);
  const [newSignalKeys, setNewSignalKeys] = useState<Set<string>>(() => new Set());
  const [toastSignals, setToastSignals] = useState<FinalSignalItem[]>([]);
  const seenKeysRef = useRef<Set<string> | null>(null);
  const requestRef = useRef<AbortController | null>(null);

  const { preferences: alarmPrefs } = useAlarmPreferences();
  const alarmPrefsRef = useRef(alarmPrefs);
  useEffect(() => {
    alarmPrefsRef.current = alarmPrefs;
  }, [alarmPrefs]);

  const endpoint = mode === 'admin' ? '/api/admin/signals/dashboard' : '/api/signals/dashboard';

  const loadDashboard = useCallback(async () => {
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    try {
      const params = new URLSearchParams({
        scannerType,
        cycleFilter,
      });
      if (symbolFilter.trim()) params.set('symbol', symbolFilter.trim());
      const res = await fetch(`${endpoint}?${params}`, {
        credentials: 'same-origin',
        cache: 'no-store',
        signal: controller.signal,
      });
      const json = (await res.json().catch(() => null)) as { data?: SignalDashboardPayload; error?: string } | null;
      if (controller.signal.aborted) return;
      if (!res.ok || !json?.data) {
        throw new Error(json?.error ?? 'Signal dashboard data is unavailable.');
      }

      const payload = json.data;
      setData(payload);
      setNowMs(Date.parse(payload.serverNow) || Date.now());
      setError('');

      // Deduplicated NEW badge + toast + sound for newly arriving Final AI-approved signals
      if (!seenKeysRef.current) {
        seenKeysRef.current = readSeenSignalKeys();
      }
      const seen = seenKeysRef.current;
      const freshUnseen: FinalSignalItem[] = [];
      for (const sig of payload.finalSignals) {
        const key = sig.signalKey || sig.id;
        if (!seen.has(key)) {
          seen.add(key);
          freshUnseen.push(sig);
        }
      }
      if (freshUnseen.length > 0) {
        writeSeenSignalKeys(seen);
        setNewSignalKeys((prev) => {
          const next = new Set(prev);
          for (const sig of freshUnseen) next.add(sig.signalKey || sig.id);
          return next;
        });
        setToastSignals((prev) => {
          const existingIds = new Set(prev.map((p) => p.signalKey || p.id));
          const merged = [...freshUnseen.filter((s) => !existingIds.has(s.signalKey || s.id)), ...prev];
          return merged.slice(0, 4);
        });
        const prefs = alarmPrefsRef.current;
        if (prefs.master_enabled && prefs.sound_enabled) {
          void playSignalAlarm(prefs.volume, prefs.ringtone).catch(() => {
            // Autoplay may be blocked before user interaction; fail silently
          });
        }
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      setError(err instanceof Error ? err.message : 'Signal dashboard refresh failed.');
    } finally {
      if (requestRef.current === controller) {
        requestRef.current = null;
        setLoading(false);
      }
    }
  }, [cycleFilter, endpoint, scannerType, symbolFilter]);

  useEffect(() => {
    const initialId = window.setTimeout(() => void loadDashboard(), 0);
    const pollId = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void loadDashboard();
      }
    }, DASHBOARD_POLL_MS);
    const clockId = window.setInterval(() => {
      setNowMs((prev) => prev + 1000);
    }, 1000);
    const onVis = () => {
      if (document.visibilityState === 'visible') void loadDashboard();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      requestRef.current?.abort();
      window.clearTimeout(initialId);
      window.clearInterval(pollId);
      window.clearInterval(clockId);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [loadDashboard]);

  // Auto-remove expired/invalidated signals from Section A immediately on client clock tick
  const activeFinalSignals = useMemo(() => {
    if (!data) return [];
    return data.finalSignals.filter((sig) => {
      const exp = Date.parse(sig.expiresAt);
      const isValidStatus = sig.status === 'ACTIVE' || sig.status === 'TP1_HIT' || sig.status === 'TP2_HIT';
      return isValidStatus && (!Number.isFinite(exp) || exp > nowMs);
    });
  }, [data, nowMs]);

  const awaitingReview = data?.awaitingReview ?? [];
  const activeTrades = data?.activeTrades ?? [];
  const signalHistory = data?.signalHistory ?? [];

  const dismissToast = (key: string) => {
    setToastSignals((prev) => prev.filter((s) => (s.signalKey || s.id) !== key));
  };

  return (
    <>
      {/* Deduplicated Popup / Toast for New Final AI-Approved Signals */}
      {toastSignals.length > 0 && (
        <div
          role="status"
          aria-live="polite"
          style={{
            position: 'fixed',
            top: 18,
            right: 18,
            zIndex: 9999,
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
            maxWidth: 360,
            width: 'calc(100vw - 32px)',
          }}
        >
          {toastSignals.map((sig) => {
            const key = sig.signalKey || sig.id;
            const isLong = sig.side === 'LONG';
            return (
              <div
                key={key}
                className="card"
                style={{
                  padding: '12px 14px',
                  border: `1px solid ${isLong ? '#10b981' : '#ef4444'}`,
                  background: 'var(--surface)',
                  boxShadow: '0 10px 28px rgba(0, 0, 0, 0.35)',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span
                      className="table-badge"
                      style={{ background: '#6366f1', color: '#fff', fontSize: 10, fontWeight: 700, padding: '2px 6px', borderRadius: 4 }}
                    >
                      NEW FINAL SIGNAL
                    </span>
                    <strong style={{ fontSize: 13 }}>{sig.symbol}</strong>
                    <span className={`table-badge ${isLong ? 'table-badge-long' : 'table-badge-short'}`} style={{ fontSize: 10 }}>
                      {sig.side}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="button-secondary"
                    aria-label="Dismiss new signal alert"
                    onClick={() => dismissToast(key)}
                    style={{ padding: '2px 7px', fontSize: 11 }}
                  >
                    ✕
                  </button>
                </div>
                <div className="mono" style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 6 }}>
                  {strategyLabel(sig.scannerType)} ({sig.timeframe}) · Tech {sig.technicalQualityScore}/100 · AI {sig.aiScore ?? '—'}/100
                </div>
                <div className="mono" style={{ fontSize: 11, marginTop: 4 }}>
                  Entry ${fmtPrice(sig.entryPrice)} · SL ${fmtPrice(sig.stopLoss)} · TP1 ${fmtPrice(sig.tp1)}
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 8 }}>
                  <span className="muted" style={{ fontSize: 10 }}>
                    {new Date(sig.generatedAt).toLocaleTimeString()}
                  </span>
                  <Link
                    href={`/signals/${sig.id}`}
                    className="button"
                    style={{ fontSize: 11, padding: '3px 9px' }}
                    onClick={() => dismissToast(key)}
                  >
                    ⚡ Trade Demo
                  </Link>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <section className="card stack" style={{ marginBottom: 20 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
          <div>
            <p className="mono" style={{ margin: 0, fontSize: 11, color: 'var(--accent)' }}>
              LIVE 4-STAGE PIPELINE · AUTO-REFRESH 20S · {data?.cycleInfo.currentCycleKey ?? 'DEMO-CYCLE-002'}
            </p>
            <h2 style={{ margin: '4px 0 0' }}>{title}</h2>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <button
              type="button"
              className="button-secondary"
              style={{ fontSize: 12, padding: '5px 10px' }}
              onClick={() => void loadDashboard()}
            >
              {loading ? 'Refreshing…' : '↻ Refresh Now'}
            </button>
          </div>
        </div>

        {error && <p className="error" role="alert" style={{ margin: 0 }}>{error}</p>}

        {/* 4 Clear Section Tabs */}
        <div className="filter-tabs" style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          <button
            type="button"
            className={`filter-tab-btn ${activeSection === 'final' ? 'is-active' : ''}`}
            onClick={() => setActiveSection('final')}
          >
            <span>A. Final Signals (AI Approved)</span>
            <span className="filter-tab-count">{activeFinalSignals.length}</span>
          </button>
          <button
            type="button"
            className={`filter-tab-btn ${activeSection === 'awaiting' ? 'is-active' : ''}`}
            onClick={() => setActiveSection('awaiting')}
          >
            <span>B. Awaiting / Review</span>
            <span className="filter-tab-count">{awaitingReview.length}</span>
          </button>
          <button
            type="button"
            className={`filter-tab-btn ${activeSection === 'trades' ? 'is-active' : ''}`}
            onClick={() => setActiveSection('trades')}
          >
            <span>C. Active Trades (Binance Demo)</span>
            <span className="filter-tab-count">{activeTrades.length}</span>
          </button>
          <button
            type="button"
            className={`filter-tab-btn ${activeSection === 'history' ? 'is-active' : ''}`}
            onClick={() => setActiveSection('history')}
          >
            <span>D. Signal History ({data?.cycleInfo.currentCycleKey ?? 'Cycle'})</span>
            <span className="filter-tab-count">{signalHistory.length}</span>
          </button>
        </div>

        {/* SECTION A: FINAL SIGNALS */}
        {activeSection === 'final' && (
          <div className="stack" style={{ gap: 10 }}>
            <p className="muted" style={{ margin: 0, fontSize: 12 }}>
              Only deterministic + Gemini AI <strong>APPROVE</strong> fresh actionable signals. Expired or invalidated signals are automatically removed.
            </p>
            {activeFinalSignals.length === 0 ? (
              <p className="muted" style={{ padding: '14px 0', margin: 0 }}>
                No fresh AI-approved Final Signals right now. Candidates awaiting AI or deterministic checks appear in Section B.
              </p>
            ) : (
              <div className="scanner-table-wrap">
                <table className="compact-scanner-table">
                  <thead>
                    <tr>
                      <th>Pair / Time</th>
                      <th>Dir</th>
                      <th>Strategy</th>
                      <th>Tech Score</th>
                      <th>AI Score</th>
                      <th>R:R</th>
                      <th>Current</th>
                      <th>Entry</th>
                      <th>SL</th>
                      <th>TP1 / TP2 / TP3</th>
                      <th>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {activeFinalSignals.map((sig) => {
                      const key = sig.signalKey || sig.id;
                      const isLong = sig.side === 'LONG';
                      const ageMs = nowMs - Date.parse(sig.generatedAt);
                      const isNew = newSignalKeys.has(key) || (Number.isFinite(ageMs) && ageMs >= 0 && ageMs < 15 * 60_000);
                      return (
                        <tr key={sig.id} className={`${isLong ? 'is-ready-row' : 'is-short-row'}${isNew ? ' is-new-signal-highlight' : ''}`}>
                          <td>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                              <strong>{sig.symbol}</strong>
                              <span className="muted" style={{ fontSize: 10 }}>({sig.timeframe})</span>
                              {isNew && (
                                <span
                                  className="table-badge"
                                  style={{ background: '#6366f1', color: '#fff', fontSize: 9, fontWeight: 700, padding: '1px 5px', borderRadius: 4 }}
                                >
                                  NEW
                                </span>
                              )}
                            </div>
                            <div className="muted" style={{ fontSize: 10 }}>
                              {new Date(sig.generatedAt).toLocaleString()}
                            </div>
                          </td>
                          <td>
                            <span className={`table-badge ${isLong ? 'table-badge-long' : 'table-badge-short'}`}>
                              {sig.side}
                            </span>
                          </td>
                          <td>
                            <span className="mono" style={{ fontSize: 11 }}>{strategyLabel(sig.scannerType)}</span>
                          </td>
                          <td>
                            <strong className="mono" style={{ color: '#10b981' }}>{sig.technicalQualityScore}/100</strong>
                          </td>
                          <td>
                            <strong className="mono" style={{ color: '#3b82f6' }}>
                              {sig.aiScore !== null ? `${sig.aiScore}/100` : 'APPROVE'}
                            </strong>
                          </td>
                          <td className="mono">{sig.riskReward ? `1:${sig.riskReward.toFixed(2)}` : '—'}</td>
                          <td className="mono">${fmtPrice(sig.currentPrice)}</td>
                          <td className="mono">
                            ${fmtPrice(sig.entryPrice)}
                            {sig.entryZoneLow && sig.entryZoneHigh && (
                              <div className="muted" style={{ fontSize: 10 }}>
                                ${fmtPrice(sig.entryZoneLow)}–${fmtPrice(sig.entryZoneHigh)}
                              </div>
                            )}
                          </td>
                          <td className="mono" style={{ color: '#ef4444' }}>${fmtPrice(sig.stopLoss)}</td>
                          <td className="mono" style={{ fontSize: 11 }}>
                            ${fmtPrice(sig.tp1)} / ${fmtPrice(sig.tp2)} / ${fmtPrice(sig.tp3)}
                          </td>
                          <td>
                            <Link
                              href={`/signals/${sig.id}`}
                              className="button"
                              style={{ fontSize: 11, padding: '4px 8px', whiteSpace: 'nowrap' }}
                            >
                              ⚡ Trade Demo
                            </Link>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {/* SECTION B: AWAITING / REVIEW */}
        {activeSection === 'awaiting' && (
          <div className="stack" style={{ gap: 10 }}>
            <p className="muted" style={{ margin: 0, fontSize: 12 }}>
              Candidates in <strong>PENDING_AI</strong>, <strong>WAIT</strong>, or terminal <strong>REJECTED</strong> state. Execution controls are disabled on all unapproved and rejected setups.
            </p>
            {awaitingReview.length === 0 ? (
              <p className="muted" style={{ padding: '14px 0', margin: 0 }}>
                No candidates currently awaiting review or rejected in the last 24 hours.
              </p>
            ) : (
              <div className="scanner-table-wrap">
                <table className="compact-scanner-table">
                  <thead>
                    <tr>
                      <th>Pair</th>
                      <th>Strategy</th>
                      <th>Dir</th>
                      <th>Tech Score</th>
                      <th>AI Score</th>
                      <th>Status</th>
                      <th>Rejection / Wait Reasons</th>
                      <th>Evaluated</th>
                    </tr>
                  </thead>
                  <tbody>
                    {awaitingReview.map((item: AwaitingReviewItem) => {
                      const badgeStyle =
                        item.reviewStatus === 'REJECTED'
                          ? { background: 'rgba(239,68,68,0.16)', color: '#f87171', border: '1px solid rgba(239,68,68,0.4)' }
                          : item.reviewStatus === 'PENDING_AI'
                            ? { background: 'rgba(59,130,246,0.16)', color: '#60a5fa', border: '1px solid rgba(59,130,246,0.4)' }
                            : { background: 'rgba(245,158,11,0.16)', color: '#fbbf24', border: '1px solid rgba(245,158,11,0.4)' };
                      return (
                        <tr key={item.id}>
                          <td>
                            <strong>{item.symbol}</strong>{' '}
                            <span className="muted" style={{ fontSize: 10 }}>({item.timeframe})</span>
                          </td>
                          <td className="mono" style={{ fontSize: 11 }}>{strategyLabel(item.scannerType)}</td>
                          <td className="mono">{item.side}</td>
                          <td className="mono">{item.technicalQualityScore}/100</td>
                          <td className="mono">{item.aiScore !== null ? `${item.aiScore}/100` : '—'}</td>
                          <td>
                            <span className="table-badge" style={badgeStyle}>
                              {item.reviewStatus === 'REJECTED' ? 'REJECTED (Terminal)' : item.reviewStatus}
                            </span>
                          </td>
                          <td style={{ fontSize: 11, maxWidth: 340 }}>
                            {item.reasons.length > 0 ? item.reasons.join(' · ') : (item.aiStatus ?? 'Awaiting evaluation')}
                          </td>
                          <td className="muted" style={{ fontSize: 11 }}>
                            {new Date(item.createdAt).toLocaleString()}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {/* SECTION C: ACTIVE TRADES (REAL BINANCE DEMO EXECUTIONS) */}
        {activeSection === 'trades' && (
          <div className="stack" style={{ gap: 10 }}>
            <p className="muted" style={{ margin: 0, fontSize: 12 }}>
              Actual Binance Demo order executions separated from theoretical scanner signals, showing actual fill price, SL/TP/trailing protection, TP milestones, and exchange-backed PnL.
            </p>
            {activeTrades.length === 0 ? (
              <p className="muted" style={{ padding: '14px 0', margin: 0 }}>
                No active open Binance Demo trades at this time.
              </p>
            ) : (
              <div className="scanner-table-wrap">
                <table className="compact-scanner-table">
                  <thead>
                    <tr>
                      <th>Pair / Order</th>
                      {mode === 'admin' && <th>User</th>}
                      <th>Dir / Strategy</th>
                      <th>Actual Fill</th>
                      <th>Qty / Lev</th>
                      <th>Protection (SL / TP / Trail)</th>
                      <th>TP Milestones</th>
                      <th>Exchange PnL</th>
                      <th>Opened</th>
                    </tr>
                  </thead>
                  <tbody>
                    {activeTrades.map((trade: ActiveTradeItem) => (
                      <tr key={trade.id}>
                        <td>
                          <strong>{trade.symbol}</strong>
                          <div className="muted mono" style={{ fontSize: 10 }}>
                            {trade.exchange} · #{trade.binanceOrderId ?? trade.id}
                          </div>
                        </td>
                        {mode === 'admin' && (
                          <td style={{ fontSize: 11 }}>{trade.userEmail ?? `User #${trade.userId}`}</td>
                        )}
                        <td>
                          <span className={`table-badge ${trade.side === 'LONG' ? 'table-badge-long' : 'table-badge-short'}`}>
                            {trade.side}
                          </span>
                          <div className="muted mono" style={{ fontSize: 10, marginTop: 2 }}>
                            {strategyLabel(trade.strategy)}
                          </div>
                        </td>
                        <td className="mono">
                          <strong>${fmtPrice(trade.actualFillPrice ?? trade.entryPrice)}</strong>
                          {trade.actualFillPrice && trade.actualFillPrice !== trade.entryPrice && (
                            <div className="muted" style={{ fontSize: 10 }}>Ref ${fmtPrice(trade.entryPrice)}</div>
                          )}
                        </td>
                        <td className="mono" style={{ fontSize: 11 }}>
                          {trade.quantity} · {trade.leverage}x
                        </td>
                        <td className="mono" style={{ fontSize: 11 }}>
                          <span
                            className="table-badge"
                            style={{
                              background: trade.protectionStatus === 'PROTECTED' || trade.protectionStatus === 'TRAILING'
                                ? 'rgba(16,185,129,0.15)'
                                : 'rgba(239,68,68,0.15)',
                              color: trade.protectionStatus === 'PROTECTED' || trade.protectionStatus === 'TRAILING'
                                ? '#10b981'
                                : '#f87171',
                            }}
                          >
                            {trade.protectionStatus}
                          </span>
                          <div className="muted" style={{ fontSize: 10, marginTop: 2 }}>
                            SL ${fmtPrice(trade.stopLoss)} · TP ${fmtPrice(trade.takeProfit)}
                            {trade.trailingOrderId ? ' · Trail ON' : ''}
                          </div>
                        </td>
                        <td className="mono" style={{ fontSize: 11 }}>
                          <span style={{ color: trade.tp1ReachedAt ? '#10b981' : 'var(--text-muted)' }}>
                            TP1 {trade.tp1ReachedAt ? '✓' : '·'}
                          </span>{' '}
                          <span style={{ color: trade.tp2ReachedAt ? '#10b981' : 'var(--text-muted)' }}>
                            TP2 {trade.tp2ReachedAt ? '✓' : '·'}
                          </span>{' '}
                          <span style={{ color: trade.tp3ReachedAt ? '#10b981' : 'var(--text-muted)' }}>
                            TP3 {trade.tp3ReachedAt ? '✓' : '·'}
                          </span>
                        </td>
                        <td className="mono">
                          <strong style={{ color: (trade.netRealizedPnl ?? trade.realizedPnl ?? 0) >= 0 ? '#10b981' : '#ef4444' }}>
                            {fmtPnl(trade.netRealizedPnl ?? trade.realizedPnl)}
                          </strong>
                        </td>
                        <td className="muted" style={{ fontSize: 11 }}>
                          {new Date(trade.createdAt).toLocaleString()}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {/* SECTION D: SIGNAL HISTORY WITH CYCLE SEPARATION */}
        {activeSection === 'history' && (
          <div className="stack" style={{ gap: 10 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
              <p className="muted" style={{ margin: 0, fontSize: 12 }}>
                Historical, expired, closed, TP-hit, and SL-hit signals separated by trading cycle (<strong>{data?.cycleInfo.currentCycleKey ?? 'DEMO-CYCLE-002'}</strong> vs prior cycles).
              </p>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
                <span>Cycle:</span>
                <select
                  value={cycleFilter}
                  onChange={(e) => setCycleFilter(e.target.value as DashboardCycleFilter)}
                >
                  <option value="ALL">All Cycles</option>
                  <option value="CURRENT">Current ({data?.cycleInfo.currentCycleKey ?? 'DEMO-CYCLE-002'})</option>
                  <option value="PRIOR">Prior Cycles</option>
                </select>
              </label>
            </div>
            {signalHistory.length === 0 ? (
              <p className="muted" style={{ padding: '14px 0', margin: 0 }}>
                No historical signals match this filter.
              </p>
            ) : (
              <div className="scanner-table-wrap">
                <table className="compact-scanner-table">
                  <thead>
                    <tr>
                      <th>Cycle</th>
                      <th>Pair</th>
                      <th>Dir / Strategy</th>
                      <th>Tech / AI</th>
                      <th>Entry / SL</th>
                      <th>Targets</th>
                      <th>Outcome / PnL</th>
                      <th>Generated</th>
                    </tr>
                  </thead>
                  <tbody>
                    {signalHistory.map((sig: SignalHistoryItem) => (
                      <tr key={sig.id}>
                        <td>
                          <span
                            className="table-badge"
                            style={{
                              background: sig.isCurrentCycle ? 'rgba(16,185,129,0.15)' : 'rgba(148,163,184,0.15)',
                              color: sig.isCurrentCycle ? '#10b981' : 'var(--text-muted)',
                              fontSize: 10,
                            }}
                          >
                            {sig.cycleKey}
                          </span>
                        </td>
                        <td>
                          <strong>{sig.symbol}</strong>{' '}
                          <span className="muted" style={{ fontSize: 10 }}>({sig.timeframe})</span>
                        </td>
                        <td className="mono" style={{ fontSize: 11 }}>
                          {sig.side} · {strategyLabel(sig.scannerType)}
                        </td>
                        <td className="mono" style={{ fontSize: 11 }}>
                          Tech {sig.technicalQualityScore ?? sig.setupScore}/100 · AI {sig.aiScore ?? '—'}
                        </td>
                        <td className="mono" style={{ fontSize: 11 }}>
                          ${fmtPrice(sig.entryPrice)} / ${fmtPrice(sig.stopLoss)}
                        </td>
                        <td className="mono" style={{ fontSize: 11 }}>
                          {sig.achievedTargets.length > 0 ? sig.achievedTargets.join(', ') : 'None'}
                        </td>
                        <td className="mono" style={{ fontSize: 11 }}>
                          <strong>{sig.status}</strong>
                          {(sig.realizedPnl !== null || sig.simulatedPnl !== null) && (
                            <div className="muted">{fmtPnl(sig.realizedPnl ?? sig.simulatedPnl)}</div>
                          )}
                        </td>
                        <td className="muted" style={{ fontSize: 11 }}>
                          {new Date(sig.generatedAt).toLocaleString()}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </section>
    </>
  );
}
