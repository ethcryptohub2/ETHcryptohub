'use client';

import { usePathname } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { SupportMarkdown } from './support-markdown';

type SupportMessage = {
  id: string;
  sender_role: 'USER' | 'AI' | 'ADMIN' | 'SYSTEM';
  content: string;
  ai_provider?: string | null;
  ai_model?: string | null;
  created_at: string;
};

type SupportAttachment = {
  id: string;
  message_id: string | null;
  file_name: string;
  mime_type: string;
  size_bytes: number;
};

type PendingAttachment = {
  id: string;
  fileName: string;
  url: string;
  previewUrl: string;
};

type SupportStateResponse = {
  authenticated?: boolean;
  enabled?: boolean;
  welcomeMessage?: string;
  customerName?: string;
  customerUserId?: number;
  unreadCount?: number;
  unreadForAdmin?: number;
  conversation?: {
    id: string;
    status: 'OPEN' | 'ESCALATED' | 'RESOLVED' | 'CLOSED';
    language: 'auto' | 'en' | 'hi' | 'hinglish';
  };
  messages?: SupportMessage[];
  attachments?: SupportAttachment[];
  coinQuota?: {
    limit: number;
    used: number;
    remaining: number;
  };
};

const CATEGORIES = [
  { id: 'trading', label: 'Trading', prompt: 'I have a question about trading (advisory only — do not place orders): ' },
  { id: 'signals', label: 'Signals', prompt: 'I have a question about scanner signals: ' },
  { id: 'account', label: 'Account', prompt: 'I need help with my account: ' },
  { id: 'membership', label: 'Membership', prompt: 'I have a membership / billing question: ' },
  { id: 'technical', label: 'Technical Support', prompt: 'I am seeing a technical issue: ' },
  { id: 'human', label: 'Human Support', prompt: '' },
] as const;

const VIEW_KEY = 'smartexit-cs-view';
const WELCOME_KEY = 'smartexit-cs-welcome-user';
const SOUND_KEY = 'smartexit-cs-customer-sound';

async function fetchCsrfToken(): Promise<string> {
  const res = await fetch('/api/csrf', { cache: 'no-store' });
  const body = (await res.json()) as { data?: { csrfToken?: string }; csrfToken?: string };
  const token = body?.data?.csrfToken ?? body?.csrfToken;
  if (!res.ok || !token) throw new Error('Secure session unavailable.');
  return token;
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function playCustomerChime() {
  try {
    if (localStorage.getItem(SOUND_KEY) === 'off') return;
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = 660;
    gain.gain.value = 0.05;
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.frequency.exponentialRampToValueAtTime(990, ctx.currentTime + 0.12);
    osc.stop(ctx.currentTime + 0.22);
    osc.onended = () => void ctx.close();
  } catch {
    // ignore
  }
}

export function CustomerSupportWidget() {
  const pathname = usePathname() || '/';
  const isHiddenRoute = pathname.startsWith('/admin') || pathname === '/login' || pathname === '/register';

  const [ready, setReady] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [viewMode, setViewMode] = useState<'closed' | 'minimized' | 'open'>('closed');
  const [messages, setMessages] = useState<SupportMessage[]>([]);
  const [attachments, setAttachments] = useState<SupportAttachment[]>([]);
  const [ticketStatus, setTicketStatus] = useState<'OPEN' | 'ESCALATED' | 'RESOLVED' | 'CLOSED'>('OPEN');
  const [language, setLanguage] = useState<'auto' | 'en' | 'hi' | 'hinglish'>('auto');
  const [unreadCount, setUnreadCount] = useState(0);
  const [unreadForAdmin, setUnreadForAdmin] = useState(0);
  const [welcomeMessage, setWelcomeMessage] = useState('Hi! Ask SmartExit Support in English, Hindi, or Hinglish.');
  const [customerName, setCustomerName] = useState('Customer');
  const [draft, setDraft] = useState('');
  const [pendingAttachments, setPendingAttachments] = useState<PendingAttachment[]>([]);
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [adminToast, setAdminToast] = useState<string | null>(null);
  const [soundOn, setSoundOn] = useState(true);
  const [lightbox, setLightbox] = useState<{ src: string; alt: string } | null>(null);
  const [zoom, setZoom] = useState(1);
  const [showWelcomeBanner, setShowWelcomeBanner] = useState(false);
  const [coinQuota, setCoinQuota] = useState<{ limit: number; used: number; remaining: number }>({
    limit: 5,
    used: 0,
    remaining: 5,
  });

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const prevUnreadRef = useRef(0);
  const loadedReplies = useRef(false);
  const widgetRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport || !widgetRef.current) return;
    const resize = () => {
      widgetRef.current?.style.setProperty('--chat-height', viewport.height + 'px');
      widgetRef.current?.style.setProperty('--chat-inset', Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop) + 'px');
    };
    resize();
    viewport.addEventListener('resize', resize);
    viewport.addEventListener('scroll', resize);
    return () => {
      viewport.removeEventListener('resize', resize);
      viewport.removeEventListener('scroll', resize);
    };
  }, [ready, enabled, viewMode]);
  const lastReplyIdRef = useRef<string | null>(null);
  const viewModeRef = useRef(viewMode);

  useEffect(() => {
    viewModeRef.current = viewMode;
  }, [viewMode]);

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      try {
        setSoundOn(localStorage.getItem(SOUND_KEY) !== 'off');
      } catch {
        // ignore
      }
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  const loadSupport = useCallback(async (markRead = false) => {
    try {
      const res = await fetch(`/api/support${markRead ? '?markRead=1' : ''}`, { cache: 'no-store' });
      if (!res.ok) {
        setReady(true);
        setEnabled(false);
        return;
      }
      const data = (await res.json()) as SupportStateResponse;
      setReady(true);
      if (!data.authenticated || !data.enabled) {
        setEnabled(false);
        return;
      }
      setEnabled(true);
      if (data.welcomeMessage) setWelcomeMessage(data.welcomeMessage);
      if (data.customerName) setCustomerName(data.customerName);
      if (data.conversation?.status) setTicketStatus(data.conversation.status);
      if (data.conversation?.language) setLanguage(data.conversation.language);
      const nextMessages = data.messages ?? [];
      setMessages(nextMessages);
      setAttachments(data.attachments ?? []);
      setUnreadForAdmin(Number(data.unreadForAdmin ?? 0));
      const nextUnread = Number(data.unreadCount ?? 0);
      const latestInbound = [...nextMessages].reverse().find((m) => m.sender_role === 'AI' || m.sender_role === 'ADMIN');
      if (
        latestInbound &&
        latestInbound.id !== lastReplyIdRef.current &&
        loadedReplies.current
      ) {
        playCustomerChime();
        if (viewModeRef.current !== 'open') setAdminToast(latestInbound.sender_role === 'ADMIN' ? 'Support Admin replied to your ticket.' : 'AI Support replied.');
      }
      loadedReplies.current = true;
      if (latestInbound) lastReplyIdRef.current = latestInbound.id;
      if (nextUnread > prevUnreadRef.current && viewModeRef.current !== 'open') {
        setAdminToast((prev) => prev ?? 'You have a new support reply.');
      }
      prevUnreadRef.current = nextUnread;
      setUnreadCount(nextUnread);
      if (data.coinQuota) {
        setCoinQuota({
          limit: Number(data.coinQuota.limit ?? 5),
          used: Number(data.coinQuota.used ?? 0),
          remaining: Number(data.coinQuota.remaining ?? 5),
        });
      }
    } catch {
      setReady(true);
    }
  }, []);

  useEffect(() => {
    if (isHiddenRoute) return;
    const initial = setTimeout(() => {
      void loadSupport(viewMode === 'open');
    }, 0);
    const timer = setInterval(() => {
      void loadSupport(viewModeRef.current === 'open');
    }, 4000);
    return () => {
      clearTimeout(initial);
      clearInterval(timer);
    };
  }, [isHiddenRoute, loadSupport, viewMode]);

  const persistView = useCallback((mode: typeof viewMode) => {
    setViewMode(mode);
    try {
      sessionStorage.setItem(VIEW_KEY, mode);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    if (isHiddenRoute || !ready || !enabled) return;
    try {
      const storedView = sessionStorage.getItem(VIEW_KEY);
      if (storedView === 'minimized' || storedView === 'closed' || storedView === 'open') {
        const frame = requestAnimationFrame(() => setViewMode(storedView));
        return () => cancelAnimationFrame(frame);
      }
      const welcomeFor = sessionStorage.getItem(WELCOME_KEY);
      const identity = String(customerName);
      if (welcomeFor === identity) return;
      const timer = setTimeout(() => {
        persistView('open');
        setShowWelcomeBanner(true);
        sessionStorage.setItem(WELCOME_KEY, identity);
        void loadSupport(true);
      }, 2500);
      return () => clearTimeout(timer);
    } catch {
      // ignore
    }
  }, [isHiddenRoute, ready, enabled, customerName, loadSupport, persistView]);

  useEffect(() => {
    if (viewMode === 'open') {
      messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [messages.length, viewMode, sending]);

  if (isHiddenRoute || !ready || !enabled) return null;

  const openChat = () => {
    persistView('open');
    setAdminToast(null);
    void loadSupport(true);
  };

  const handleFileSelect = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setError(null);
    if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type)) {
      setError('Allowed image formats: PNG, JPEG, WEBP, GIF.');
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      setError('Image must be 5 MB or smaller.');
      return;
    }

    try {
      const csrf = await fetchCsrfToken();
      const formData = new FormData();
      formData.append('file', file);
      setUploadProgress(5);

      const uploaded = await new Promise<{ id: string; fileName: string; url: string }>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', '/api/support/attachments');
        xhr.setRequestHeader('x-csrf-token', csrf);
        xhr.upload.onprogress = (ev) => {
          if (ev.lengthComputable) {
            setUploadProgress(Math.max(10, Math.min(99, Math.round((ev.loaded / ev.total) * 100))));
          }
        };
        xhr.onload = () => {
          setUploadProgress(null);
          try {
            const json = JSON.parse(xhr.responseText) as {
              ok?: boolean;
              error?: string;
              attachment?: { id: string; fileName: string; url: string };
            };
            if (xhr.status >= 200 && xhr.status < 300 && json.ok && json.attachment) {
              resolve(json.attachment);
            } else {
              reject(new Error(json.error || 'Attachment upload failed.'));
            }
          } catch {
            reject(new Error('Invalid upload response.'));
          }
        };
        xhr.onerror = () => {
          setUploadProgress(null);
          reject(new Error('Network error during attachment upload.'));
        };
        xhr.send(formData);
      });

      const previewUrl = URL.createObjectURL(file);
      setPendingAttachments((prev) => [...prev, { ...uploaded, previewUrl }]);
    } catch (err) {
      setUploadProgress(null);
      setError(err instanceof Error ? err.message : 'Unable to upload image.');
    }
  };

  const removePendingAttachment = (id: string) => {
    setPendingAttachments((prev) => {
      const target = prev.find((item) => item.id === id);
      if (target) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((item) => item.id !== id);
    });
  };

  const sendMessage = async (escalate = false) => {
    if (sending) return;
    if (!escalate && !draft.trim() && pendingAttachments.length === 0) return;
    setSending(true);
    setError(null);
    try {
      const csrf = await fetchCsrfToken();
      const res = await fetch('/api/support/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-csrf-token': csrf,
        },
        body: JSON.stringify({
          message: draft.trim(),
          language,
          attachmentIds: pendingAttachments.map((a) => a.id),
          escalate,
        }),
      });
      const json = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(json.error || 'Failed to send support message.');
      setDraft('');
      pendingAttachments.forEach((a) => URL.revokeObjectURL(a.previewUrl));
      setPendingAttachments([]);
      await loadSupport(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to send support message.');
    } finally {
      setSending(false);
    }
  };

  const lastUserMessage = [...messages].reverse().find((m) => m.sender_role === 'USER');
  const deliveryLabel = lastUserMessage
    ? unreadForAdmin > 0
      ? 'Sent'
      : 'Read'
    : null;

  return (
    <div
      ref={widgetRef}
      data-testid="customer-support-widget"
      style={{
        position: 'fixed',
        maxWidth: 'calc(100% - 24px)',
        overflowWrap: 'anywhere',
        right: 12,
        bottom: 'calc(12px + var(--chat-inset, 0px))',
        zIndex: 950,
        fontFamily: 'inherit',
      }}
    >
      {adminToast && viewMode !== 'open' ? (
        <div
          role="status"
          style={{
            marginBottom: 8,
            padding: '10px 14px',
            borderRadius: 12,
            background: '#0f172a',
            color: '#f8fafc',
            border: '1px solid #38bdf8',
            fontSize: 12,
            boxShadow: '0 8px 24px rgba(0,0,0,0.25)',
            display: 'flex',
            alignItems: 'center',
            gap: 10,
          }}
        >
          <span>{adminToast}</span>
          <button
            type="button"
            onClick={openChat}
            style={{
              background: '#0ea5e9',
              color: '#fff',
              border: 'none',
              borderRadius: 6,
              padding: '4px 8px',
              fontSize: 11,
              cursor: 'pointer',
              fontWeight: 600,
            }}
          >
            View
          </button>
        </div>
      ) : null}

      {viewMode === 'closed' ? (
        <button
          type="button"
          aria-label="Open Customer Support"
          data-testid="support-fab"
          onClick={openChat}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 8,
            padding: '12px 18px',
            borderRadius: 999,
            border: '1px solid rgba(56, 189, 248, 0.45)',
            background: 'linear-gradient(135deg, #0f172a 0%, #0369a1 100%)',
            color: '#f8fafc',
            fontWeight: 700,
            fontSize: 14,
            cursor: 'pointer',
            boxShadow: '0 10px 28px rgba(15, 23, 42, 0.35)',
          }}
        >
          <span>Support Chat</span>
          {unreadCount > 0 ? (
            <span
              data-testid="support-unread-badge"
              style={{
                background: '#ef4444',
                color: '#fff',
                borderRadius: 999,
                padding: '2px 7px',
                fontSize: 11,
                fontWeight: 700,
              }}
            >
              {unreadCount}
            </span>
          ) : null}
        </button>
      ) : null}

      {viewMode === 'minimized' ? (
        <div
          data-testid="support-minimized-bar"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            padding: '10px 14px',
            borderRadius: 14,
            background: 'linear-gradient(135deg, #0f172a 0%, #0369a1 100%)',
            color: '#f8fafc',
            border: '1px solid #334155',
            boxShadow: '0 10px 28px rgba(15, 23, 42, 0.35)',
          }}
        >
          <span style={{ fontSize: 13, fontWeight: 700 }}>SmartExit Support ({ticketStatus})</span>
          {unreadCount > 0 ? (
            <span data-testid="support-unread-badge" style={{ background: '#ef4444', borderRadius: 999, padding: '1px 7px', fontSize: 11, fontWeight: 700 }}>
              {unreadCount}
            </span>
          ) : null}
          <button
            type="button"
            aria-label="Restore Customer Support"
            onClick={openChat}
            style={{ background: '#0ea5e9', color: '#fff', border: 'none', borderRadius: 6, padding: '4px 9px', fontSize: 12, cursor: 'pointer' }}
          >
            Open
          </button>
          <button
            type="button"
            aria-label="Close Customer Support"
            onClick={() => persistView('closed')}
            style={{ background: 'transparent', color: '#cbd5e1', border: '1px solid #475569', borderRadius: 6, padding: '4px 8px', fontSize: 12, cursor: 'pointer' }}
          >
            ×
          </button>
        </div>
      ) : null}

      {viewMode === 'open' ? (
        <section
          aria-label="Customer Support Chat"
          data-testid="support-popup"
          style={{
            width: 'min(400px, calc(100vw - 24px))',
            boxSizing: 'border-box',
            maxWidth: '100%',
            height: 'min(620px, calc(var(--chat-height, 100dvh) - 24px))',
            display: 'flex',
            flexDirection: 'column',
            borderRadius: 18,
            overflow: 'hidden',
            background: 'var(--bg-card, #ffffff)',
            color: 'var(--text-primary, #0f172a)',
            border: '1px solid var(--border-color, #cbd5e1)',
            boxShadow: '0 22px 60px rgba(15, 23, 42, 0.38)',
            animation: 'cs-pop 180ms ease-out',
          }}
        >
          <header
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              padding: '8px 10px',
              background: 'linear-gradient(135deg, #0f172a 0%, #0369a1 100%)',
              color: '#f8fafc',
              gap: 8,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <span style={{ width: 34, height: 34, borderRadius: 10, background: '#38bdf8', color: '#0f172a', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontWeight: 800, fontSize: 12 }}>SE</span>
              <div>
                <div style={{ fontWeight: 800, fontSize: 14 }}>ETHcryptohub Support</div>
                <div style={{ fontSize: 11, color: '#bae6fd' }}>
                  English · हिन्दी · Hinglish · {ticketStatus}
                </div>
                <div data-testid="support-coin-quota" style={{ fontSize: 10, color: '#7dd3fc', marginTop: 2 }}>
                  Analyses remaining: {coinQuota.remaining}/{coinQuota.limit} · Resets 00:00 UTC
                </div>
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <select
                aria-label="Support Language"
                value={language}
                onChange={(e) => setLanguage(e.target.value as 'auto' | 'en' | 'hi' | 'hinglish')}
                style={{
                  background: '#1e293b',
                  color: '#f8fafc',
                  border: '1px solid #334155',
                  borderRadius: 6,
                  padding: '3px 6px',
                  fontSize: 11,
                }}
              >
                <option value="auto">Auto</option>
                <option value="en">English</option>
                <option value="hi">हिन्दी</option>
                <option value="hinglish">Hinglish</option>
              </select>
              <button
                type="button"
                aria-label="Minimize Customer Support"
                onClick={() => persistView('minimized')}
                style={{ background: '#1e293b', color: '#e2e8f0', border: '1px solid #334155', borderRadius: 6, padding: '3px 8px', fontSize: 12, cursor: 'pointer' }}
              >
                _
              </button>
              <button
                type="button"
                aria-label="Close Customer Support"
                onClick={() => persistView('closed')}
                style={{ background: '#1e293b', color: '#e2e8f0', border: '1px solid #334155', borderRadius: 6, padding: '3px 8px', fontSize: 12, cursor: 'pointer' }}
              >
                ×
              </button>
            </div>
          </header>

          <div
            style={{
              flex: 1,
              overflowY: 'auto',
              padding: 12,
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
              background: 'var(--bg-body, #f8fafc)',
            }}
          >
            {showWelcomeBanner ? (
              <div
                data-testid="support-welcome-banner"
                style={{
                  padding: 12,
                  borderRadius: 12,
                  background: 'linear-gradient(135deg, #e0f2fe, #fff)',
                  border: '1px solid #7dd3fc',
                  fontSize: 13,
                }}
              >
                <strong>Welcome to ETHcryptohub 👋</strong>
                <div style={{ marginTop: 4 }}>
                  Hi {customerName}, I am SmartExit Support. How can I help with Trading, Signals, Account, Membership, or Technical issues?
                </div>
              </div>
            ) : null}

            {messages.length === 0 && !showWelcomeBanner ? (
              <div style={{ padding: 10, borderRadius: 10, background: 'var(--bg-card, #ffffff)', border: '1px solid var(--border-color, #e2e8f0)', fontSize: 13 }}>
                {welcomeMessage}
              </div>
            ) : null}

            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {CATEGORIES.map((cat) => (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => {
                    if (cat.id === 'human') {
                      void sendMessage(true);
                      return;
                    }
                    setDraft(cat.prompt);
                  }}
                  style={{
                    fontSize: 11,
                    padding: '4px 8px',
                    borderRadius: 999,
                    border: '1px solid var(--border-color, #cbd5e1)',
                    background: 'var(--bg-card, #fff)',
                    cursor: 'pointer',
                    color: 'inherit',
                  }}
                >
                  {cat.label}
                </button>
              ))}
            </div>

            {messages.map((msg) => {
              const isUser = msg.sender_role === 'USER';
              const msgAttachments = attachments.filter((a) => a.message_id === msg.id);
              const avatar = isUser ? 'You' : msg.sender_role === 'ADMIN' ? 'AD' : msg.sender_role === 'SYSTEM' ? 'SE' : 'AI';
              return (
                <div
                  key={msg.id}
                  style={{
                    alignSelf: isUser ? 'flex-end' : 'flex-start',
                    maxWidth: '88%',
                    padding: '9px 12px',
                    borderRadius: 14,
                    background: isUser
                      ? '#0284c7'
                      : msg.sender_role === 'ADMIN'
                        ? '#065f46'
                        : msg.sender_role === 'SYSTEM'
                          ? '#475569'
                          : 'var(--bg-card, #ffffff)',
                    color: isUser || msg.sender_role === 'ADMIN' || msg.sender_role === 'SYSTEM'
                      ? '#ffffff'
                      : 'var(--text-primary, #0f172a)',
                    border: isUser ? 'none' : '1px solid var(--border-color, #cbd5e1)',
                    fontSize: 13,
                    lineHeight: 1.45,
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 10, opacity: 0.85, marginBottom: 3, fontWeight: 700 }}>
                    <span>{isUser ? 'You' : msg.sender_role === 'ADMIN' ? 'Support Admin' : msg.sender_role === 'SYSTEM' ? 'Ticket Update' : 'AI Support'} · {avatar}</span>
                    <span>{formatTime(msg.created_at)}</span>
                  </div>
                  <SupportMarkdown content={msg.content} />
                  {msgAttachments.length > 0 ? (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
                      {msgAttachments.map((att) => (
                        <button
                          key={att.id}
                          type="button"
                          onClick={() => {
                            setZoom(1);
                            setLightbox({ src: `/api/support/attachments/${att.id}`, alt: att.file_name });
                          }}
                          style={{ padding: 0, border: 'none', background: 'transparent', cursor: 'zoom-in' }}
                        >
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img
                            src={`/api/support/attachments/${att.id}`}
                            alt={att.file_name}
                            style={{ width: 96, height: 72, objectFit: 'cover', borderRadius: 6, border: '1px solid rgba(255,255,255,0.35)' }}
                          />
                        </button>
                      ))}
                    </div>
                  ) : null}
                  {isUser && msg.id === lastUserMessage?.id && deliveryLabel ? (
                    <div style={{ fontSize: 10, opacity: 0.8, marginTop: 4, textAlign: 'right' }}>{deliveryLabel}</div>
                  ) : null}
                </div>
              );
            })}
            {sending ? (
              <div data-testid="support-typing" style={{ fontSize: 12, color: '#64748b', fontStyle: 'italic' }}>
                AI Support is typing…
              </div>
            ) : null}
            <div ref={messagesEndRef} />
          </div>

          {error ? (
            <div style={{ padding: '6px 12px', background: '#fef2f2', color: '#b91c1c', fontSize: 12 }}>
              {error}
            </div>
          ) : null}

          {uploadProgress !== null ? (
            <div style={{ padding: '6px 12px', background: 'var(--bg-card, #ffffff)', fontSize: 11 }}>
              Uploading screenshot... {uploadProgress}%
              <div style={{ height: 4, background: '#e2e8f0', borderRadius: 4, marginTop: 3 }}>
                <div style={{ width: `${uploadProgress}%`, height: '100%', background: '#0ea5e9', borderRadius: 4 }} />
              </div>
            </div>
          ) : null}

          {pendingAttachments.length > 0 ? (
            <div style={{ display: 'flex', gap: 8, padding: '6px 12px', overflowX: 'auto', borderTop: '1px solid var(--border-color, #e2e8f0)' }}>
              {pendingAttachments.map((att) => (
                <div key={att.id} style={{ position: 'relative', display: 'inline-block' }}>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={att.previewUrl}
                    alt={att.fileName}
                    style={{ width: 64, height: 64, objectFit: 'cover', borderRadius: 8, border: '1px solid #94a3b8' }}
                  />
                  <button
                    type="button"
                    aria-label={`Remove ${att.fileName}`}
                    onClick={() => removePendingAttachment(att.id)}
                    style={{
                      position: 'absolute',
                      top: -6,
                      right: -6,
                      width: 18,
                      height: 18,
                      borderRadius: '50%',
                      border: 'none',
                      background: '#ef4444',
                      color: '#fff',
                      fontSize: 11,
                      cursor: 'pointer',
                    }}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          ) : null}

          <footer style={{ padding: 10, borderTop: '1px solid var(--border-color, #e2e8f0)', background: 'var(--bg-card, #ffffff)', display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif"
                onChange={handleFileSelect}
                style={{ display: 'none' }}
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                style={{ fontSize: 11, padding: '4px 8px', borderRadius: 6, border: '1px solid var(--border-color, #cbd5e1)', background: 'transparent', color: 'inherit', cursor: 'pointer' }}
              >
                Attach Screenshot
              </button>
              <button
                type="button"
                onClick={() => {
                  const next = !soundOn;
                  setSoundOn(next);
                  try {
                    localStorage.setItem(SOUND_KEY, next ? 'on' : 'off');
                  } catch {
                    // ignore
                  }
                }}
                style={{ fontSize: 11, padding: '4px 8px', borderRadius: 6, border: '1px solid var(--border-color, #cbd5e1)', background: 'transparent', color: 'inherit', cursor: 'pointer' }}
              >
                Reply sound: {soundOn ? 'ON' : 'OFF'}
              </button>
              <button
                type="button"
                disabled={sending}
                onClick={() => void sendMessage(true)}
                style={{ fontSize: 11, padding: '4px 8px', borderRadius: 6, border: '1px solid #f59e0b', background: 'transparent', color: '#d97706', cursor: 'pointer', fontWeight: 600 }}
              >
                Escalate to Human
              </button>
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              <input
                type="text"
                aria-label="Support message input"
                placeholder="Type in English, Hindi, or Hinglish..."
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void sendMessage(false);
                  }
                }}
                style={{
                  flex: 1,
                  minWidth: 0,
                  padding: '8px 10px',
                  borderRadius: 8,
                  border: '1px solid var(--border-color, #cbd5e1)',
                  fontSize: 16,
                  background: 'var(--bg-body, #fff)',
                  color: 'inherit',
                }}
              />
              <button
                type="button"
                disabled={sending}
                onClick={() => void sendMessage(false)}
                style={{
                  padding: '8px 14px',
                  borderRadius: 8,
                  border: 'none',
                  background: '#0ea5e9',
                  color: '#fff',
                  fontWeight: 700,
                  fontSize: 13,
                  cursor: 'pointer',
                }}
              >
                {sending ? '...' : 'Send'}
              </button>
            </div>
          </footer>
        </section>
      ) : null}

      {lightbox ? (
        <div
          role="dialog"
          aria-label="Attachment preview"
          onClick={() => setLightbox(null)}
          style={{
            position: 'fixed',
            inset: 0,
            overflow: 'hidden',
            background: 'rgba(15,23,42,0.84)',
            zIndex: 1200,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <div onClick={(e) => e.stopPropagation()} style={{ position: 'relative' }}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={lightbox.src}
              alt={lightbox.alt}
              style={{ maxWidth: '92vw', maxHeight: '82vh', transform: `scale(${zoom})`, transformOrigin: 'center', borderRadius: 8 }}
            />
            <div style={{ position: 'absolute', top: -36, right: 0, display: 'flex', gap: 6 }}>
              <button type="button" onClick={() => setZoom((z) => Math.min(3, z + 0.25))} style={{ padding: '4px 8px', borderRadius: 6, cursor: 'pointer' }}>Zoom +</button>
              <button type="button" onClick={() => setZoom((z) => Math.max(0.5, z - 0.25))} style={{ padding: '4px 8px', borderRadius: 6, cursor: 'pointer' }}>Zoom −</button>
              <button type="button" onClick={() => setLightbox(null)} style={{ padding: '4px 8px', borderRadius: 6, cursor: 'pointer' }}>Close</button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
