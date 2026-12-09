'use client';

/**
 * SignalPopup — instant overlay popup for new trading signals.
 *
 * Shows on any authenticated page within 1 second of signal delivery
 * via the SSE stream. Plays the configured siren immediately.
 *
 * Mounted once inside PanelNavigation and listens independently of the notification drawer.
 *
 * Closing a popup marks the signal as seen only for this user and
 * decrements that user's NEW counter. Other sessions are unaffected.
 */

import { useEffect, useRef, useState, useCallback } from 'react';
import Link from 'next/link';
import { playAlarm, stopAlarm } from './notification-audio';
import { useAlarmPreferences, loadStoredAlarmPreferences, DEFAULT_UNIFIED_PREFERENCES } from './use-alarm-preferences';
import type { NotificationItem } from './panel-notifications';

const POPUP_STORAGE_KEY = 'smartexit-popup-seen-signals';
const POPUP_AUTO_DISMISS_MS = 60_000; // 60 seconds auto-dismiss

/** Load the set of signal IDs this tab has already dismissed. */
function loadLocalSeen(userId: number): Set<string> {
  try {
    const raw = sessionStorage.getItem(`${POPUP_STORAGE_KEY}:${userId}`);
    if (raw) return new Set((JSON.parse(raw) as (number | string)[]).map(String));
  } catch { /* ignore */ }
  return new Set();
}

function saveLocalSeen(userId: number, seen: Set<string>) {
  try {
    sessionStorage.setItem(`${POPUP_STORAGE_KEY}:${userId}`, JSON.stringify([...seen].slice(-200)));
  } catch { /* ignore */ }
}

async function getCsrfToken(): Promise<string> {
  const r = await fetch('/api/csrf', { cache: 'no-store' });
  const b = await r.json() as { data?: { csrfToken: string } };
  if (!r.ok || !b.data) throw new Error('CSRF unavailable');
  return b.data.csrfToken;
}

async function markSignalSeen(signalId: number | string) {
  try {
    const csrf = await getCsrfToken();
    const response = await fetch('/api/notifications/seen', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
      body: JSON.stringify({ signalId: Number(signalId) }),
    });
    return response.ok;
  } catch { return false; }
}

function formatPrice(p: string | undefined) {
  if (!p) return '—';
  const n = parseFloat(p);
  return Number.isFinite(n) ? n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 }) : p;
}

function formatTimeAgo(iso: string) {
  const diff = Date.now() - Date.parse(iso);
  if (diff < 60_000) return `${Math.round(diff / 1000)}s ago`;
  if (diff < 3_600_000) return `${Math.round(diff / 60_000)}m ago`;
  return new Date(iso).toLocaleTimeString();
}

function formatExpiry(expiresAt: string | null | undefined) {
  if (!expiresAt) return null;
  const remaining = Date.parse(expiresAt) - Date.now();
  if (remaining <= 0) return 'Expired';
  const s = Math.ceil(remaining / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m left`;
  if (m > 0) return `${m}m ${String(ss).padStart(2, '0')}s left`;
  return `${ss}s left`;
}

export type SignalPopupItem = NotificationItem & {
  signal_id?: string | number;
  generated_at?: string;
  expires_at?: string | null;
  status?: string;
};

function SinglePopup({
  item,
  index,
  total,
  onClose,
  onView,
}: {
  item: SignalPopupItem;
  index: number;
  total: number;
  onClose: (item: SignalPopupItem) => void;
  onView: (item: SignalPopupItem) => void;
}) {
  const isLong = item.side === 'LONG';
  const isHighRisk = item.scanner_type === 'HIGH_RISK';
  const signalId = item.signal_id ?? item.id;
  const [expiry, setExpiry] = useState(() => formatExpiry(item.expires_at));
  const [timeAgo, setTimeAgo] = useState(() => formatTimeAgo(item.generated_at ?? item.created_at));

  useEffect(() => {
    const interval = setInterval(() => {
      setExpiry(formatExpiry(item.expires_at));
      setTimeAgo(formatTimeAgo(item.generated_at ?? item.created_at));
    }, 1000);
    return () => clearInterval(interval);
  }, [item.expires_at, item.generated_at, item.created_at]);

  const accentColor = isLong ? '#10b981' : '#ef4444';
  const accentBg = isLong ? 'rgba(16,185,129,0.10)' : 'rgba(239,68,68,0.10)';
  const popupOffset = Math.max(0, total - 1 - index) * 12; // stack offset

  return (
    <div
      role="alertdialog"
      aria-modal="false"
      aria-label={`New ${item.side ?? 'Signal'} signal for ${item.symbol}`}
      style={{
        position: 'fixed',
        top: `calc(50% + ${popupOffset}px)`,
        left: '50%',
        translate: '-50% -50%',
        width: 'min(400px, calc(100vw - 32px))',
        maxHeight: 'calc(100dvh - 32px)',
        overflowY: 'auto',
        background: 'var(--surface, #18181b)',
        border: `1.5px solid ${accentColor}`,
        borderRadius: 14,
        boxShadow: `0 8px 32px rgba(0,0,0,0.5), 0 0 0 1px rgba(0,0,0,0.3), 0 0 20px ${accentColor}20`,
        zIndex: 9000 + index,
        overflowX: 'hidden',
        animation: 'smartexit-popup-in 0.25s cubic-bezier(0.34,1.56,0.64,1) forwards',
      }}
    >
      {/* Top accent stripe */}
      <div style={{ height: 3, background: accentColor, width: '100%' }} />

      {/* Header */}
      <div style={{ padding: '12px 14px 0', display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', rowGap: 4 }}>
          <span style={{
            background: '#f59e0b',
            color: '#000',
            fontWeight: 800,
            fontSize: 10,
            letterSpacing: '0.08em',
            padding: '2px 7px',
            borderRadius: 4,
          }}>NEW</span>
          <span style={{
            background: accentBg,
            color: accentColor,
            fontWeight: 700,
            fontSize: 11,
            padding: '2px 8px',
            borderRadius: 4,
            border: `1px solid ${accentColor}40`,
          }}>{item.side ?? 'SIGNAL'}</span>
          {isHighRisk && (
            <span style={{
              background: 'rgba(239,68,68,0.15)',
              color: '#ef4444',
              fontWeight: 700,
              fontSize: 10,
              padding: '2px 6px',
              borderRadius: 4,
              border: '1px solid rgba(239,68,68,0.3)',
            }}>HIGH-RISK</span>
          )}
          {total > 1 && (
            <span style={{ color: 'var(--text-muted, #9ca3af)', fontSize: 11 }}>
              {index + 1}/{total}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={() => onClose(item)}
          aria-label="Dismiss signal notification"
          style={{
            background: 'none',
            border: 'none',
            cursor: 'pointer',
            color: 'var(--text-muted, #9ca3af)',
            padding: '2px 4px',
            borderRadius: 4,
            fontSize: 18,
            lineHeight: 1,
            flexShrink: 0,
            position: 'relative',
            zIndex: 2,
            minWidth: 32,
            minHeight: 32,
          }}
        >×</button>
      </div>

      {/* Symbol and strategy */}
      <div style={{ padding: '10px 14px 0' }}>
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 10 }}>
          <span style={{ fontSize: 22, fontWeight: 800, color: 'var(--text-primary, #0f172a)', letterSpacing: '-0.01em' }}>
            {item.symbol}
          </span>
          <span style={{ fontSize: 12, color: 'var(--text-muted, #9ca3af)', fontWeight: 500 }}>
            {item.strategy_name ?? (isHighRisk ? 'High-Risk Strategy' : 'Standard Strategy')}
          </span>
        </div>
        <div style={{ display: 'flex', gap: 10, marginTop: 2, fontSize: 11, color: 'var(--text-muted, #6b7280)' }}>
          <span>{timeAgo}</span>
          {expiry && <span style={{ color: expiry === 'Expired' ? '#ef4444' : '#f59e0b' }}>⏱ {expiry}</span>}
          <span style={{ textTransform: 'capitalize' }}>{(item.status ?? 'ACTIVE').toLowerCase().replace(/_/g, ' ')}</span>
        </div>
      </div>

      {/* Price levels */}
      <div style={{ padding: '12px 14px', display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '6px 12px' }}>
        {[
          { label: 'Entry', value: formatPrice(item.entry_price), color: 'var(--text-primary, #0f172a)' },
          { label: 'Stop Loss', value: formatPrice(item.initial_stop), color: '#ef4444' },
          { label: 'TP1', value: formatPrice(item.tp1), color: '#10b981' },
          { label: 'TP2', value: formatPrice(item.tp2), color: '#10b981' },
          { label: 'TP3', value: formatPrice(item.tp3), color: '#10b981' },
        ].map(({ label, value, color }) => (
          <div key={label} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12 }}>
            <span style={{ color: 'var(--text-muted, #6b7280)', fontWeight: 500 }}>{label}</span>
            <span style={{ color, fontWeight: 700, fontFamily: 'monospace', fontSize: 12 }}>{value}</span>
          </div>
        ))}
      </div>

      {/* Action buttons */}
      <div style={{ padding: '0 14px 14px', display: 'flex', gap: 8 }}>
        <Link
          href={`/signals/${signalId}`}
          onClick={() => onView(item)}
          style={{
            flex: 1,
            padding: '8px 0',
            background: accentColor,
            color: '#fff',
            fontWeight: 700,
            fontSize: 13,
            borderRadius: 7,
            textAlign: 'center',
            textDecoration: 'none',
            display: 'block',
          }}
        >
          View Signal →
        </Link>
        <button
          type="button"
          onClick={() => onClose(item)}
          style={{
            padding: '8px 14px',
            background: 'var(--surface-raised, rgba(255,255,255,0.06))',
            border: '1px solid var(--surface-border, rgba(255,255,255,0.1))',
            color: 'var(--text-primary, #0f172a)',
            fontWeight: 600,
            fontSize: 13,
            borderRadius: 7,
            cursor: 'pointer',
          }}
        >
          Close
        </button>
      </div>
    </div>
  );
}

/** Global keyframe injection — runs once */
let keyframesInjected = false;
function injectKeyframes() {
  if (keyframesInjected || typeof document === 'undefined') return;
  keyframesInjected = true;
  const style = document.createElement('style');
  style.textContent = `
    @keyframes smartexit-popup-in {
      0%   { opacity: 0; transform: translateY(32px) scale(0.92); }
      100% { opacity: 1; transform: translateY(0) scale(1); }
    }
  `;
  document.head.appendChild(style);
}

export function SignalPopupOverlay({
  userId,
  onNewSignalCount,
}: {
  userId: number;
  /** Called whenever unseen new-signal count changes (+1 on arrival, -1 on dismiss) */
  onNewSignalCount?: (count: number) => void;
}) {
  const { preferences, hydrated } = useAlarmPreferences();
  const prefsRef = useRef(preferences);
  const hydratedRef = useRef(hydrated);
  useEffect(() => {
    prefsRef.current = preferences;
    hydratedRef.current = hydrated;
  }, [preferences, hydrated]);
  const [queue, setQueue] = useState<SignalPopupItem[]>([]);
  const countRequest = useRef<AbortController | null>(null);
  const refreshUnseen = useCallback(async () => {
    countRequest.current?.abort();
    const controller = new AbortController();
    countRequest.current = controller;
    try {
      const response = await fetch('/api/notifications/seen', { cache: 'no-store', signal: controller.signal });
      if (!response.ok) return null;
      const data = await response.json() as { unseenCount?: number; unseenSignals?: SignalPopupItem[] };
      if (controller.signal.aborted) return null;
      if (typeof data.unseenCount === 'number' && Number.isSafeInteger(data.unseenCount) && data.unseenCount >= 0) {
        onNewSignalCount?.(data.unseenCount);
      }
      return data;
    } catch { return null; }
  }, [onNewSignalCount]);
  const [acknowledgementError, setAcknowledgementError] = useState(false);
  const acknowledging = useRef(new Set<string>());
  const localSeen = useRef(loadLocalSeen(userId));
  const autoDismissTimers = useRef<Map<string | number, ReturnType<typeof setTimeout>>>(new Map());

  useEffect(() => {
    injectKeyframes();
  }, []);

  const dismiss = useCallback(async (item: SignalPopupItem) => {
    const signalId = item.signal_id ?? item.id;
    const key = String(signalId);
    if (acknowledging.current.has(key)) return;
    acknowledging.current.add(key);
    setAcknowledgementError(false);
    stopAlarm();
    const saved = await markSignalSeen(signalId);
    acknowledging.current.delete(key);
    if (!saved) {
      setAcknowledgementError(true);
      return;
    }
    // Remove from queue
    setQueue((prev) => prev.filter((q) => (q.signal_id ?? q.id) !== signalId));
    // Mark seen locally
    localSeen.current.add(String(signalId));
    saveLocalSeen(userId, localSeen.current);
    // Clear auto-dismiss timer
    const timer = autoDismissTimers.current.get(signalId);
    if (timer) { clearTimeout(timer); autoDismissTimers.current.delete(signalId); }
    // Stop siren
    stopAlarm();
    // Mark seen on server (non-blocking)
    // Decrement counter
    void refreshUnseen();
    // Broadcast to other tabs so they don't re-show
    try {
      const bc = new BroadcastChannel(`smartexit-signal-seen:${userId}`);
      bc.postMessage({ type: 'SEEN', signalId });
      bc.close();
    } catch { /* safari/no-bc */ }
  }, [refreshUnseen, userId]);

  const addToQueue = useCallback((item: SignalPopupItem) => {
    const signalId = item.signal_id ?? item.id;
    // Check local dedup
    if (localSeen.current.has(String(signalId))) return;
    localSeen.current.add(String(signalId));

    setQueue((prev) => {
      // If already in queue, skip
      if (prev.some((q) => (q.signal_id ?? q.id) === signalId)) return prev;
      return [...prev, item];
    });

    // Play siren (checks user preferences; never inherit another user's localStorage preferences)
    const stored = loadStoredAlarmPreferences();
    const prefs = hydratedRef.current
      ? prefsRef.current
      : stored.userId === userId
        ? stored
        : stored.userId === undefined
          ? stored
          : DEFAULT_UNIFIED_PREFERENCES;
    if ((prefs.userId === undefined || prefs.userId === userId) && prefs.master_enabled && prefs.sound_enabled) {
      const isHighRisk = item.scanner_type === 'HIGH_RISK';
      const shouldPlay = isHighRisk ? prefs.high_risk_strategy_enabled : prefs.standard_strategy_enabled;
      if (shouldPlay) {
        void playAlarm('signal', {
          volume: prefs.volume,
          duration: prefs.duration,
          ringtone: prefs.ringtone,
        });
      }
    }

    // Auto-dismiss after 60s
    const timer = setTimeout(() => {
      setQueue((prev) => prev.filter((q) => (q.signal_id ?? q.id) !== signalId));
      autoDismissTimers.current.delete(signalId);
    }, POPUP_AUTO_DISMISS_MS);
    autoDismissTimers.current.set(signalId, timer);
  }, [userId]);

  // Listen for the custom window event emitted by the SSE stream handler
  useEffect(() => {
    const handler = (item: SignalPopupItem) => {
      if (item && (item.event_type === 'NEW_SIGNAL' || item.event_type === 'SIGNAL_GENERATED')) {
        addToQueue(item);
        void refreshUnseen();
      }
    };
    const stream = typeof EventSource !== 'undefined' ? new EventSource('/api/notifications/stream') : null;
    const receive = (event: MessageEvent<string>) => {
      try {
        handler(JSON.parse(event.data) as SignalPopupItem);
      } catch { /* ignore malformed stream frames */ }
    };
    stream?.addEventListener('notification', receive);

    // Also listen for cross-tab "seen" broadcasts
    let bc: BroadcastChannel | null = null;
    try {
      bc = new BroadcastChannel(`smartexit-signal-seen:${userId}`);
      bc.onmessage = (e) => {
        if (e.data?.type === 'SEEN') {
          const signalId = e.data.signalId as string | number;
          localSeen.current.add(String(signalId));
          setQueue((prev) => prev.filter((q) => (q.signal_id ?? q.id) !== signalId));
          void refreshUnseen();
        }
      };
    } catch { /* no BroadcastChannel */ }

    return () => {
      stream?.close();
      bc?.close();
    };
  }, [addToQueue, refreshUnseen, userId]);

  // On mount: fetch unseen signals that arrived in the last 24h once preferences hydrate
  useEffect(() => {
    if (!hydrated) return;
    let cancelled = false;
    void refreshUnseen()
      .then((data) => {
        if (cancelled || !data?.unseenSignals?.length) return;
        // Only show the most recent unseen signal as popup on reload (not all of them)
        const newest = data.unseenSignals[0];
        if (newest) {
          // Add signal_id from the response field
          addToQueue({ ...newest, event_type: 'NEW_SIGNAL' });
        }
      })
      .catch(() => { /* non-critical */ });
    return () => { cancelled = true; countRequest.current?.abort(); };
  }, [addToQueue, hydrated, refreshUnseen]);

  if (!queue.length) return null;

  return (
    <>
      {acknowledgementError && (
        <p role="alert" style={{ position: 'fixed', top: 80, right: 20, zIndex: 9100, background: 'var(--surface, #18181b)', padding: 12 }}>
          Could not acknowledge the signal. Try dismissing it again.
        </p>
      )}
      {queue.map((item, index) => (
        <SinglePopup
          key={item.signal_id ?? item.id}
          item={item}
          index={index}
          total={queue.length}
          onClose={dismiss}
          onView={dismiss}
        />
      ))}
    </>
  );
}
