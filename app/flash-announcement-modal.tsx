'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';

export type CustomerAnnouncementCategory =
  | 'SPECIAL_OFFER'
  | 'RENEWAL_REMINDER'
  | 'IMPORTANT_ANNOUNCEMENT'
  | 'GENERAL_INFO';

export type CustomerAnnouncementItem = {
  id: string;
  title: string;
  body: string;
  category: CustomerAnnouncementCategory;
  ctaLabel: string | null;
  ctaPath: string | null;
  publishedAt: string;
  expiresAt: string | null;
};

type CategoryTheme = {
  badge: string;
  accent: string;
  softBg: string;
  border: string;
};

const CATEGORY_THEMES: Record<CustomerAnnouncementCategory, CategoryTheme> = {
  SPECIAL_OFFER: {
    badge: 'SPECIAL OFFER',
    accent: '#f59e0b',
    softBg: 'rgba(245, 158, 11, 0.14)',
    border: 'rgba(245, 158, 11, 0.42)',
  },
  RENEWAL_REMINDER: {
    badge: 'RENEWAL REMINDER',
    accent: '#3b82f6',
    softBg: 'rgba(59, 130, 246, 0.14)',
    border: 'rgba(59, 130, 246, 0.42)',
  },
  IMPORTANT_ANNOUNCEMENT: {
    badge: 'IMPORTANT NOTICE',
    accent: '#ef4444',
    softBg: 'rgba(239, 68, 68, 0.14)',
    border: 'rgba(239, 68, 68, 0.42)',
  },
  GENERAL_INFO: {
    badge: 'ANNOUNCEMENT',
    accent: '#10b981',
    softBg: 'rgba(16, 185, 129, 0.14)',
    border: 'rgba(16, 185, 129, 0.42)',
  },
};

const SAFE_INTERNAL_CTA_REGEX =
  /^\/(dashboard|scanner(?:\/(?:history|performance|successful))?|positions|trades|binance|settings|notifications|news|profile|intelligence)(?:#[a-zA-Z0-9_-]+)?$/;

function isSafeInternalCtaPath(path: string | null): path is string {
  if (!path) return false;
  const trimmed = path.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return false;
  return SAFE_INTERNAL_CTA_REGEX.test(trimmed);
}

async function fetchCsrfToken(): Promise<string> {
  const response = await fetch('/api/csrf', { cache: 'no-store' });
  const payload = (await response.json().catch(() => ({}))) as { data?: { csrfToken?: string } };
  if (!response.ok || !payload.data?.csrfToken) {
    throw new Error('Secure session token is unavailable.');
  }
  return payload.data.csrfToken;
}

async function postReceipt(
  announcementId: string,
  event: 'DELIVERED' | 'SEEN' | 'DISMISSED' | 'CTA_CLICKED',
): Promise<boolean> {
  try {
    const csrf = await fetchCsrfToken();
    const response = await fetch(`/api/announcements/${encodeURIComponent(announcementId)}/receipt`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': csrf,
      },
      body: JSON.stringify({ event }),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export function FlashAnnouncementModal({ userId }: { userId?: number | null }) {
  const router = useRouter();
  const titleId = useId();
  const bodyId = useId();

  const [queue, setQueue] = useState<CustomerAnnouncementItem[]>([]);
  const [totalInitial, setTotalInitial] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const dialogRef = useRef<HTMLDivElement>(null);
  const gotItButtonRef = useRef<HTMLButtonElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const recordedDelivered = useRef<Set<string>>(new Set());
  const recordedSeen = useRef<Set<string>>(new Set());

  const active = queue[0] ?? null;

  const broadcastDismissed = useCallback(
    (announcementId: string) => {
      if (!userId || typeof BroadcastChannel === 'undefined') return;
      try {
        const channel = new BroadcastChannel(`smartexit-flash-announcement:${userId}`);
        channel.postMessage({ type: 'DISMISSED', announcementId });
        channel.close();
      } catch {
        // Ignore BroadcastChannel unavailability
      }
    },
    [userId],
  );

  // Fetch pending eligible announcements on login / mount
  useEffect(() => {
    let activeMount = true;
    const controller = new AbortController();

    async function loadAnnouncements() {
      try {
        const response = await fetch('/api/announcements', {
          cache: 'no-store',
          signal: controller.signal,
        });
        if (!response.ok) return;
        const payload = (await response.json().catch(() => ({}))) as {
          data?: { announcements?: CustomerAnnouncementItem[] };
        };
        if (!activeMount) return;
        const items = Array.isArray(payload.data?.announcements) ? payload.data.announcements : [];
        if (items.length > 0) {
          setQueue(items);
          setTotalInitial(items.length);
          for (const item of items) {
            if (!recordedDelivered.current.has(item.id)) {
              recordedDelivered.current.add(item.id);
              void postReceipt(item.id, 'DELIVERED');
            }
          }
        }
      } catch {
        // Non-blocking on initial render
      }
    }

    void loadAnnouncements();

    let channel: BroadcastChannel | null = null;
    if (userId && typeof BroadcastChannel !== 'undefined') {
      try {
        channel = new BroadcastChannel(`smartexit-flash-announcement:${userId}`);
        channel.onmessage = (event: MessageEvent<{ type?: string; announcementId?: string }>) => {
          if (event.data?.type === 'DISMISSED' && event.data.announcementId) {
            const dismissedId = event.data.announcementId;
            setQueue((prev) => prev.filter((item) => item.id !== dismissedId));
          }
        };
      } catch {
        channel = null;
      }
    }

    return () => {
      activeMount = false;
      controller.abort();
      channel?.close();
    };
  }, [userId]);

  // Record SEEN once when an announcement becomes the active displayed item
  useEffect(() => {
    if (!active) return;
    if (!recordedSeen.current.has(active.id)) {
      recordedSeen.current.add(active.id);
      void postReceipt(active.id, 'SEEN');
    }
  }, [active]);

  const dismissActive = useCallback(async () => {
    if (!active || busy) return;
    setBusy(true);
    setError('');
    const ok = await postReceipt(active.id, 'DISMISSED');
    setBusy(false);
    if (!ok) {
      setError('Could not save your dismissal. Please try again.');
      return;
    }
    const dismissedId = active.id;
    broadcastDismissed(dismissedId);
    setQueue((prev) => prev.filter((item) => item.id !== dismissedId));
  }, [active, broadcastDismissed, busy]);

  const handleCtaClick = useCallback(async () => {
    if (!active || busy) return;
    if (!isSafeInternalCtaPath(active.ctaPath)) {
      await dismissActive();
      return;
    }
    const targetPath = active.ctaPath;
    const announcementId = active.id;
    setBusy(true);
    setError('');
    await postReceipt(announcementId, 'CTA_CLICKED');
    const dismissedOk = await postReceipt(announcementId, 'DISMISSED');
    setBusy(false);
    if (dismissedOk) {
      broadcastDismissed(announcementId);
      setQueue((prev) => prev.filter((item) => item.id !== announcementId));
    }
    router.push(targetPath);
  }, [active, broadcastDismissed, busy, dismissActive, router]);

  // Focus trap, focus restoration, and Escape handling
  useEffect(() => {
    if (!active) {
      if (previousFocusRef.current && document.contains(previousFocusRef.current)) {
        previousFocusRef.current.focus();
        previousFocusRef.current = null;
      }
      return;
    }

    if (!previousFocusRef.current && document.activeElement instanceof HTMLElement) {
      previousFocusRef.current = document.activeElement;
    }

    const focusTimer = window.setTimeout(() => {
      gotItButtonRef.current?.focus();
    }, 10);

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        void dismissActive();
        return;
      }
      if (event.key === 'Tab' && dialogRef.current) {
        const focusable = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        ).filter((el) => el.getClientRects().length > 0);
        if (focusable.length === 0) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.clearTimeout(focusTimer);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [active, dismissActive]);

  if (!active) return null;

  const theme = CATEGORY_THEMES[active.category] ?? CATEGORY_THEMES.GENERAL_INFO;
  const hasValidCta = Boolean(active.ctaLabel && isSafeInternalCtaPath(active.ctaPath));
  const currentPosition = totalInitial > 1 ? Math.max(1, totalInitial - queue.length + 1) : 1;

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 9600,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 16,
        backgroundColor: 'rgba(9, 13, 22, 0.72)',
        backdropFilter: 'blur(4px)',
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        style={{
          width: 'min(520px, 100%)',
          maxHeight: 'calc(100dvh - 32px)',
          overflowY: 'auto',
          background: 'var(--surface, #111827)',
          color: 'var(--text-primary, #f8fafc)',
          border: `1.5px solid ${theme.border}`,
          borderRadius: 16,
          boxShadow: '0 24px 60px rgba(0, 0, 0, 0.45)',
          overflowX: 'hidden',
        }}
      >
        {/* Top category accent bar */}
        <div style={{ height: 4, width: '100%', background: theme.accent }} />

        <div style={{ padding: '18px 20px 20px', display: 'grid', gap: 14 }}>
          {/* Header row: badge + queue counter + close button */}
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  padding: '4px 10px',
                  borderRadius: 999,
                  fontSize: 11,
                  fontWeight: 700,
                  letterSpacing: '0.06em',
                  background: theme.softBg,
                  color: theme.accent,
                  border: `1px solid ${theme.border}`,
                }}
              >
                {theme.badge}
              </span>
              {queue.length > 1 && (
                <span
                  style={{
                    fontSize: 12,
                    color: 'var(--text-muted, #8e9fb5)',
                    fontWeight: 600,
                  }}
                >
                  {currentPosition} of {totalInitial}
                </span>
              )}
            </div>

            <button
              type="button"
              onClick={() => void dismissActive()}
              disabled={busy}
              aria-label="Close announcement"
              className="button-secondary"
              style={{
                padding: '6px 10px',
                minWidth: 34,
                minHeight: 34,
                borderRadius: 8,
                fontSize: 16,
                lineHeight: 1,
              }}
            >
              ×
            </button>
          </div>

          {/* Plain-text title (XSS-safe) */}
          <h2
            id={titleId}
            style={{
              margin: 0,
              fontSize: 20,
              lineHeight: 1.3,
              fontWeight: 700,
              color: 'var(--text-primary, #f8fafc)',
              wordBreak: 'break-word',
            }}
          >
            {active.title}
          </h2>

          {/* Plain-text message body (XSS-safe, preserves safe newlines) */}
          <div
            id={bodyId}
            style={{
              padding: '14px 16px',
              borderRadius: 12,
              background: 'var(--surface-raised, #1a2234)',
              border: '1px solid var(--surface-border, #283548)',
              color: 'var(--text-secondary, #cbd5e1)',
              fontSize: 14,
              lineHeight: 1.6,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
            }}
          >
            {active.body}
          </div>

          {active.expiresAt && (
            <p
              style={{
                margin: 0,
                fontSize: 12,
                color: 'var(--text-muted, #8e9fb5)',
              }}
            >
              Valid until {new Date(active.expiresAt).toLocaleString()}
            </p>
          )}

          {error && (
            <p className="error" role="alert" style={{ margin: 0 }}>
              {error}
            </p>
          )}

          {/* Action buttons */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'flex-end',
              gap: 10,
              flexWrap: 'wrap',
              paddingTop: 4,
            }}
          >
            <button
              ref={gotItButtonRef}
              type="button"
              onClick={() => void dismissActive()}
              disabled={busy}
              className={hasValidCta ? 'button-secondary' : 'button'}
              style={{ minWidth: 112 }}
            >
              {busy ? 'Saving…' : 'Got It'}
            </button>

            {hasValidCta && (
              <button
                type="button"
                onClick={() => void handleCtaClick()}
                disabled={busy}
                className="button"
                style={{
                  background: theme.accent,
                  color: active.category === 'SPECIAL_OFFER' ? '#090d16' : '#ffffff',
                  fontWeight: 700,
                }}
              >
                {active.ctaLabel}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
