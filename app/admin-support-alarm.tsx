'use client';

import { useEffect, useRef, useState } from 'react';
import { usePathname } from 'next/navigation';

const CHANNEL = 'smartexit-cs-admin-alarm';
const LOCK_KEY = 'smartexit-cs-admin-alarm-leader';
const SOUND_PREF_KEY = 'smartexit-cs-admin-sound';
const TAB_ID = typeof crypto !== 'undefined' && crypto.randomUUID
  ? crypto.randomUUID()
  : `tab-${Date.now()}`;

type ConversationSummary = {
  id: string;
  unread_for_admin: number;
  status: string;
  customer_name: string | null;
  customer_email: string;
};

function isLeader(): boolean {
  try {
    const raw = localStorage.getItem(LOCK_KEY);
    const now = Date.now();
    if (!raw) {
      localStorage.setItem(LOCK_KEY, JSON.stringify({ tabId: TAB_ID, at: now }));
      return true;
    }
    const parsed = JSON.parse(raw) as { tabId?: string; at?: number };
    if (!parsed.tabId || !parsed.at || now - parsed.at > 4000) {
      localStorage.setItem(LOCK_KEY, JSON.stringify({ tabId: TAB_ID, at: now }));
      return true;
    }
    if (parsed.tabId === TAB_ID) {
      localStorage.setItem(LOCK_KEY, JSON.stringify({ tabId: TAB_ID, at: now }));
      return true;
    }
    return false;
  } catch {
    return true;
  }
}

export function AdminSupportAlarm() {
  const pathname = usePathname() || '/';
  const isAdminRoute = pathname.startsWith('/admin');
  const [alarming, setAlarming] = useState(false);
  const [unread, setUnread] = useState<ConversationSummary[]>([]);
  const [soundOn, setSoundOn] = useState(true);
  const [browserNotes, setBrowserNotes] = useState('default');
  const ctxRef = useRef<AudioContext | null>(null);
  const oscRef = useRef<{ osc: OscillatorNode; gain: GainNode } | null>(null);
  const selectedRef = useRef<string | null>(null);

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      try {
        setSoundOn(localStorage.getItem(SOUND_PREF_KEY) !== 'off');
      } catch {
        // ignore
      }
      if (typeof Notification !== 'undefined') {
        setBrowserNotes(Notification.permission);
      }
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  const stopTone = () => {
    try {
      oscRef.current?.osc.stop();
    } catch {
      // ignore
    }
    oscRef.current = null;
  };

  const startTone = async () => {
    if (!soundOn) return;
    if (!isLeader()) return;
    if (oscRef.current) return;
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    ctxRef.current ??= new AudioCtx();
    if (ctxRef.current.state === 'suspended') await ctxRef.current.resume();
    const osc = ctxRef.current.createOscillator();
    const gain = ctxRef.current.createGain();
    osc.type = 'square';
    osc.frequency.value = 880;
    gain.gain.value = 0.04;
    osc.connect(gain);
    gain.connect(ctxRef.current.destination);
    osc.start();
    oscRef.current = { osc, gain };
  };

  useEffect(() => {
    if (!isAdminRoute) {
      stopTone();
      return;
    }

    let cancelled = false;
    const poll = async () => {
      try {
        const res = await fetch('/api/admin/support', { cache: 'no-store' });
        if (!res.ok) return;
        const json = (await res.json()) as { conversations?: ConversationSummary[] };
        if (cancelled) return;
        const pending = (json.conversations ?? []).filter((c) => Number(c.unread_for_admin) > 0);
        setUnread(pending);
        const shouldAlarm = pending.length > 0;
        setAlarming(shouldAlarm);
        if (shouldAlarm) {
          await startTone();
          if (typeof Notification !== 'undefined' && Notification.permission === 'granted' && pending[0]) {
            try {
              new Notification('SmartExit Support', {
                body: `Unread support ticket from ${pending[0].customer_name || pending[0].customer_email}`,
                tag: `support-${pending[0].id}`,
              });
            } catch {
              // ignore
            }
          }
        } else {
          stopTone();
        }
      } catch {
        // ignore
      }
    };

    void poll();
    const timer = setInterval(() => {
      void poll();
    }, 3000);
    const heartbeat = setInterval(() => {
      if (alarming && soundOn) void isLeader();
    }, 2000);

    let channel: BroadcastChannel | null = null;
    try {
      channel = new BroadcastChannel(CHANNEL);
      channel.onmessage = (event) => {
        if (event.data?.type === 'ACK' && event.data?.conversationId) {
          selectedRef.current = String(event.data.conversationId);
        }
      };
    } catch {
      // ignore
    }

    return () => {
      cancelled = true;
      clearInterval(timer);
      clearInterval(heartbeat);
      channel?.close();
      stopTone();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAdminRoute, soundOn]);

  useEffect(() => {
    if (!alarming) stopTone();
  }, [alarming]);

  if (!isAdminRoute) return null;

  return (
    <div
      data-testid={alarming ? 'support-admin-alarm-active' : 'support-admin-alarm-idle'}
      style={{
        position: 'fixed',
        left: 18,
        bottom: 18,
        zIndex: 960,
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        maxWidth: 280,
      }}
    >
      {alarming ? (
        <div
          role="alert"
          style={{
            padding: '10px 12px',
            borderRadius: 12,
            background: '#7f1d1d',
            color: '#fff',
            boxShadow: '0 10px 28px rgba(127,29,29,0.45)',
            fontSize: 12,
            fontWeight: 600,
            animation: 'pulse 1.2s ease-in-out infinite',
          }}
        >
          Support alarm: {unread.length} unread conversation{unread.length === 1 ? '' : 's'}. Open the ticket in Admin Support Inbox to stop this alarm.
        </div>
      ) : null}
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        <button
          type="button"
          onClick={() => {
            const next = !soundOn;
            setSoundOn(next);
            try {
              localStorage.setItem(SOUND_PREF_KEY, next ? 'on' : 'off');
            } catch {
              // ignore
            }
            if (!next) stopTone();
          }}
          style={{
            fontSize: 11,
            padding: '4px 8px',
            borderRadius: 8,
            border: '1px solid #64748b',
            background: soundOn ? '#0f172a' : '#e2e8f0',
            color: soundOn ? '#f8fafc' : '#0f172a',
            cursor: 'pointer',
          }}
        >
          Admin alarm sound: {soundOn ? 'ON' : 'OFF'}
        </button>
        <button
          type="button"
          onClick={() => {
            if (typeof Notification === 'undefined') return;
            void Notification.requestPermission().then((perm) => setBrowserNotes(perm));
          }}
          style={{
            fontSize: 11,
            padding: '4px 8px',
            borderRadius: 8,
            border: '1px solid #64748b',
            background: '#fff',
            cursor: 'pointer',
          }}
        >
          Browser alerts: {browserNotes}
        </button>
      </div>
    </div>
  );
}
