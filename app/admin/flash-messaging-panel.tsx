'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AdminAnnouncementRecord,
  AnnouncementAuditEvent,
  AnnouncementCategory,
  AnnouncementStatus,
  RecipientPreviewUser,
  TargetMode,
} from '../../lib/flash-messaging';
import {
  ALLOWED_CTA_DESTINATIONS,
  BODY_MAX_LENGTH,
  CTA_LABEL_MAX_LENGTH,
  TITLE_MAX_LENGTH,
} from '../../lib/flash-messaging-constants';

type ListResponse = {
  announcements: AdminAnnouncementRecord[];
  total: number;
  summary: {
    draftCount: number;
    publishedCount: number;
    deactivatedCount: number;
  };
  page: number;
  pageSize: number;
};

type DetailResponse = {
  announcement: AdminAnnouncementRecord;
  selectedRecipients: RecipientPreviewUser[];
  auditEvents: AnnouncementAuditEvent[];
};

type RecipientPreviewResponse = {
  targetMode: TargetMode;
  expiringWithinDays: number;
  totalEligibleCount: number;
  matchingCount: number;
  page: number;
  pageSize: number;
  users: RecipientPreviewUser[];
};

const CATEGORY_LABELS: Record<AnnouncementCategory, { label: string; color: string; bg: string }> = {
  SPECIAL_OFFER: { label: 'Special Offer', color: '#f59e0b', bg: 'rgba(245, 158, 11, 0.14)' },
  RENEWAL_REMINDER: { label: 'Renewal Reminder', color: '#3b82f6', bg: 'rgba(59, 130, 246, 0.14)' },
  IMPORTANT_ANNOUNCEMENT: { label: 'Important Announcement', color: '#ef4444', bg: 'rgba(239, 68, 68, 0.14)' },
  GENERAL_INFO: { label: 'General Info', color: '#10b981', bg: 'rgba(16, 185, 129, 0.14)' },
};

const TARGET_MODE_LABELS: Record<TargetMode, string> = {
  ALL_USERS: 'All Customers',
  ACTIVE_SUBSCRIPTION: 'Active Subscription / Trial',
  EXPIRED_SUBSCRIPTION: 'Expired Subscription / Trial',
  EXPIRING_SOON: 'Expiring Soon',
  SELECTED_USERS: 'Specific Selected Users',
};

const LOCAL_TEMPLATES: ReadonlyArray<{
  key: string;
  label: string;
  category: AnnouncementCategory;
  title: string;
  body: string;
  ctaLabel: string;
  ctaPath: string;
}> = [
  {
    key: 'renewal',
    label: 'Renewal Reminder',
    category: 'RENEWAL_REMINDER',
    title: 'Your SmartExit access is expiring soon',
    body: 'Renew your subscription before expiration to keep uninterrupted access to real-time market scanner setups, notifications, and Demo execution.',
    ctaLabel: 'Renew Now',
    ctaPath: '/dashboard#subscription-management',
  },
  {
    key: 'offer',
    label: 'Special Offer',
    category: 'SPECIAL_OFFER',
    title: 'Limited-time renewal offer available',
    body: 'Upgrade or extend your SmartExit membership today to unlock full multi-timeframe signal alerts and strategy automation.',
    ctaLabel: 'View Offer',
    ctaPath: '/dashboard#subscription-management',
  },
  {
    key: 'important',
    label: 'Important Notice',
    category: 'IMPORTANT_ANNOUNCEMENT',
    title: 'Important platform notice for your account',
    body: 'Please review the latest scanner and exchange connectivity guidelines in your settings to keep your account configured smoothly.',
    ctaLabel: 'Open Settings',
    ctaPath: '/settings',
  },
];

async function getCsrfToken(): Promise<string> {
  const response = await fetch('/api/csrf', { cache: 'no-store' });
  const body = (await response.json().catch(() => ({}))) as { data?: { csrfToken?: string } };
  if (!response.ok || !body.data?.csrfToken) {
    throw new Error('Secure administrator session unavailable.');
  }
  return body.data.csrfToken;
}

function formatDate(iso: string | null | undefined) {
  return iso ? new Date(iso).toLocaleString() : '—';
}

function toDatetimeLocalValue(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function pct(part: number, total: number) {
  if (total <= 0) return '0%';
  return `${Math.round((part / total) * 100)}%`;
}

export function AdminFlashMessagingPanel() {
  // List & filter state
  const [listData, setListData] = useState<ListResponse | null>(null);
  const [statusFilter, setStatusFilter] = useState<'ALL' | AnnouncementStatus>('ALL');
  const [categoryFilter, setCategoryFilter] = useState<'ALL' | AnnouncementCategory>('ALL');
  const [listSearch, setListSearch] = useState('');
  const [listPage, setListPage] = useState(1);

  // Composer / editor state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [category, setCategory] = useState<AnnouncementCategory>('GENERAL_INFO');
  const [includeCta, setIncludeCta] = useState(false);
  const [ctaLabel, setCtaLabel] = useState('View Offer');
  const [ctaPath, setCtaPath] = useState(ALLOWED_CTA_DESTINATIONS[0].path);
  const [targetMode, setTargetMode] = useState<TargetMode>('ALL_USERS');
  const [expiringWithinDays, setExpiringWithinDays] = useState(7);
  const [expiresAtLocal, setExpiresAtLocal] = useState('');
  const [selectedUsersMap, setSelectedUsersMap] = useState<Record<number, RecipientPreviewUser>>({});
  const [showLivePreview, setShowLivePreview] = useState(false);

  // Recipient preview state
  const [recipientSearch, setRecipientSearch] = useState('');
  const [recipientPage, setRecipientPage] = useState(1);
  const [recipientPreview, setRecipientPreview] = useState<RecipientPreviewResponse | null>(null);
  const [recipientLoading, setRecipientLoading] = useState(false);

  // Detail & audit report state
  const [detail, setDetail] = useState<DetailResponse | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  // Feedback & busy state
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [aiNotice, setAiNotice] = useState('');

  const selectedIds = useMemo(
    () => Object.keys(selectedUsersMap).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0),
    [selectedUsersMap],
  );

  const loadList = useCallback(async (signal?: AbortSignal) => {
    const params = new URLSearchParams({
      status: statusFilter,
      category: categoryFilter,
      search: listSearch,
      page: String(listPage),
      pageSize: '15',
    });
    const response = await fetch(`/api/admin/announcements?${params}`, {
      cache: 'no-store',
      signal,
    });
    const payload = (await response.json().catch(() => ({}))) as { data?: ListResponse; error?: string };
    if (!response.ok || !payload.data) {
      throw new Error(payload.error ?? 'Could not load flash announcements.');
    }
    setListData(payload.data);
  }, [categoryFilter, listPage, listSearch, statusFilter]);

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void loadList(controller.signal).catch((reason: unknown) => {
        if (!controller.signal.aborted) {
          setError(reason instanceof Error ? reason.message : 'Could not load flash announcements.');
        }
      });
    }, 100);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [loadList]);

  const loadRecipients = useCallback(async (signal?: AbortSignal) => {
    setRecipientLoading(true);
    try {
      const params = new URLSearchParams({
        targetMode,
        expiringWithinDays: String(expiringWithinDays),
        search: recipientSearch,
        page: String(recipientPage),
        pageSize: '10',
      });
      if (targetMode === 'SELECTED_USERS' && selectedIds.length > 0) {
        params.set('selectedIds', selectedIds.slice(0, 500).join(','));
      }
      const response = await fetch(`/api/admin/announcements/recipients?${params}`, {
        cache: 'no-store',
        signal,
      });
      const payload = (await response.json().catch(() => ({}))) as {
        data?: RecipientPreviewResponse;
        error?: string;
      };
      if (!signal?.aborted && response.ok && payload.data) {
        setRecipientPreview(payload.data);
      }
    } finally {
      if (!signal?.aborted) setRecipientLoading(false);
    }
  }, [expiringWithinDays, recipientPage, recipientSearch, selectedIds, targetMode]);

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void loadRecipients(controller.signal);
    }, 180);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [loadRecipients]);

  const refreshDetail = useCallback(async (id: string) => {
    setDetailLoading(true);
    try {
      const response = await fetch(`/api/admin/announcements/${encodeURIComponent(id)}`, {
        cache: 'no-store',
      });
      const payload = (await response.json().catch(() => ({}))) as {
        data?: DetailResponse;
        error?: string;
      };
      if (!response.ok || !payload.data) {
        throw new Error(payload.error ?? 'Could not load announcement report.');
      }
      setDetail(payload.data);
      return payload.data;
    } finally {
      setDetailLoading(false);
    }
  }, []);

  function resetComposer() {
    setEditingId(null);
    setTitle('');
    setBody('');
    setCategory('GENERAL_INFO');
    setIncludeCta(false);
    setCtaLabel('View Offer');
    setCtaPath(ALLOWED_CTA_DESTINATIONS[0].path);
    setTargetMode('ALL_USERS');
    setExpiringWithinDays(7);
    setExpiresAtLocal('');
    setSelectedUsersMap({});
    setAiNotice('');
  }

  async function loadIntoEditor(id: string) {
    setError('');
    setNotice('');
    try {
      const loaded = await refreshDetail(id);
      if (loaded.announcement.status !== 'DRAFT') {
        setError('Only draft announcements can be edited. You can still review full metrics below.');
        return;
      }
      const a = loaded.announcement;
      setEditingId(a.id);
      setTitle(a.title);
      setBody(a.body);
      setCategory(a.category);
      setIncludeCta(Boolean(a.ctaLabel && a.ctaPath));
      setCtaLabel(a.ctaLabel ?? 'View Offer');
      setCtaPath(a.ctaPath ?? ALLOWED_CTA_DESTINATIONS[0].path);
      setTargetMode(a.targetMode);
      setExpiringWithinDays(a.expiringWithinDays);
      setExpiresAtLocal(toDatetimeLocalValue(a.expiresAt));
      const map: Record<number, RecipientPreviewUser> = {};
      for (const recipient of loaded.selectedRecipients) {
        map[recipient.id] = recipient;
      }
      setSelectedUsersMap(map);
      setNotice(`Loaded draft #${a.id} into editor.`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Failed to load draft.');
    }
  }

  function buildPayload() {
    return {
      title,
      body,
      category,
      ctaLabel: includeCta ? ctaLabel : null,
      ctaPath: includeCta ? ctaPath : null,
      targetMode,
      expiringWithinDays: targetMode === 'EXPIRING_SOON' ? expiringWithinDays : 7,
      expiresAt: expiresAtLocal ? new Date(expiresAtLocal).toISOString() : null,
      recipientUserIds: targetMode === 'SELECTED_USERS' ? selectedIds : [],
    };
  }

  async function saveDraft(): Promise<DetailResponse | null> {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const csrf = await getCsrfToken();
      const payload = buildPayload();
      const url = editingId
        ? `/api/admin/announcements/${encodeURIComponent(editingId)}`
        : '/api/admin/announcements';
      const method = editingId ? 'PATCH' : 'POST';
      const requestBody = editingId ? { action: 'update', ...payload } : { action: 'create', ...payload };

      const response = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
        body: JSON.stringify(requestBody),
      });
      const result = (await response.json().catch(() => ({}))) as {
        data?: DetailResponse;
        error?: string;
      };
      if (!response.ok || !result.data) {
        throw new Error(result.error ?? 'Could not save announcement draft.');
      }

      setEditingId(result.data.announcement.id);
      setDetail(result.data);
      setNotice(
        editingId
          ? `Draft #${result.data.announcement.id} updated.`
          : `Draft #${result.data.announcement.id} created.`,
      );
      await loadList();
      return result.data;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not save announcement draft.');
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function publishById(id: string, targetLabel: string, estimatedCount?: number) {
    const countText = estimatedCount !== undefined ? ` (approx. ${estimatedCount} user(s))` : '';
    if (
      !window.confirm(
        `Publish flash announcement #${id} to ${targetLabel}${countText}? Eligible logged-in users will see it on their next dashboard load.`,
      )
    ) {
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const csrf = await getCsrfToken();
      const response = await fetch(`/api/admin/announcements/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
        body: JSON.stringify({ action: 'publish' }),
      });
      const result = (await response.json().catch(() => ({}))) as {
        data?: DetailResponse;
        error?: string;
      };
      if (!response.ok || !result.data) {
        throw new Error(result.error ?? 'Could not publish announcement.');
      }
      setDetail(result.data);
      if (editingId === id) {
        resetComposer();
      }
      setNotice(`Announcement #${id} published.`);
      await loadList();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not publish announcement.');
    } finally {
      setBusy(false);
    }
  }

  async function saveAndPublish() {
    const saved = await saveDraft();
    if (!saved) return;
    await publishById(
      saved.announcement.id,
      TARGET_MODE_LABELS[saved.announcement.targetMode],
      saved.announcement.metrics.targetedCount,
    );
  }

  async function deactivateById(id: string) {
    const reason = window.prompt('Optional reason for deactivating this announcement:', 'Campaign completed');
    if (reason === null) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const csrf = await getCsrfToken();
      const response = await fetch(`/api/admin/announcements/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
        body: JSON.stringify({ action: 'deactivate', reason: reason.trim() || null }),
      });
      const result = (await response.json().catch(() => ({}))) as {
        data?: DetailResponse;
        error?: string;
      };
      if (!response.ok || !result.data) {
        throw new Error(result.error ?? 'Could not deactivate announcement.');
      }
      setDetail(result.data);
      setNotice(`Announcement #${id} deactivated. Users will no longer receive it.`);
      await loadList();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not deactivate announcement.');
    } finally {
      setBusy(false);
    }
  }

  async function requestAiDraft() {
    setBusy(true);
    setAiNotice('');
    setError('');
    try {
      const csrf = await getCsrfToken();
      const response = await fetch('/api/admin/announcements', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
        body: JSON.stringify({
          action: 'ai_draft',
          category,
          goal: title.trim() || undefined,
          announcementId: editingId ?? undefined,
        }),
      });
      const result = (await response.json().catch(() => ({}))) as {
        data?: { available: boolean; notice: string; draft: { title: string; body: string } | null };
        error?: string;
      };
      if (!response.ok || !result.data) {
        throw new Error(result.error ?? 'AI draft helper unavailable.');
      }
      setAiNotice(result.data.notice);
      if (result.data.draft) {
        setTitle(result.data.draft.title);
        setBody(result.data.draft.body);
      }
    } catch (reason) {
      setAiNotice(reason instanceof Error ? reason.message : 'AI draft helper unavailable.');
    } finally {
      setBusy(false);
    }
  }

  function toggleRecipient(user: RecipientPreviewUser) {
    setSelectedUsersMap((prev) => {
      const next = { ...prev };
      if (next[user.id]) {
        delete next[user.id];
      } else {
        next[user.id] = user;
      }
      return next;
    });
  }

  function selectAllVisibleRecipients() {
    if (!recipientPreview?.users.length) return;
    setSelectedUsersMap((prev) => {
      const next = { ...prev };
      for (const user of recipientPreview.users) {
        next[user.id] = user;
      }
      return next;
    });
  }

  const totalPages = Math.max(1, Math.ceil((listData?.total ?? 0) / (listData?.pageSize ?? 15)));
  const recipientTotalPages = Math.max(
    1,
    Math.ceil((recipientPreview?.matchingCount ?? 0) / (recipientPreview?.pageSize ?? 10)),
  );
  const activeCategoryTheme = CATEGORY_LABELS[category];
  const effectiveTargetCount =
    targetMode === 'SELECTED_USERS'
      ? selectedIds.length
      : (recipientPreview?.totalEligibleCount ?? 0);

  const lastActionRef = useRef(0);
  void lastActionRef;

  return (
    <section id="admin-flash-messaging" className="card stack">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: 12 }}>
        <div>
          <p className="mono">ADMIN · CUSTOMER COMMUNICATIONS</p>
          <h2 style={{ margin: '4px 0 6px' }}>Flash Announcements & Targeted Messaging</h2>
          <p className="muted" style={{ margin: 0 }}>
            Send one-time, dismissible modal announcements to all users, subscription segments, or specific customers. Announcements never alter trading or subscription entitlements.
          </p>
        </div>
        {editingId && (
          <button type="button" className="button-secondary" onClick={resetComposer} disabled={busy}>
            + New Announcement
          </button>
        )}
      </div>

      {error && <p className="error" role="alert">{error}</p>}
      {notice && <p className="success" role="status">{notice}</p>}

      {/* Summary KPIs */}
      {listData && (
        <div className="grid">
          <article className="card" style={{ padding: '14px 16px' }}>
            <span className="mono">TOTAL CAMPAIGNS</span>
            <h3 style={{ margin: '6px 0 0', fontSize: 22 }}>{listData.total}</h3>
          </article>
          <article className="card" style={{ padding: '14px 16px' }}>
            <span className="mono">DRAFTS</span>
            <h3 style={{ margin: '6px 0 0', fontSize: 22 }}>{listData.summary.draftCount}</h3>
          </article>
          <article className="card" style={{ padding: '14px 16px' }}>
            <span className="mono">PUBLISHED</span>
            <h3 style={{ margin: '6px 0 0', fontSize: 22, color: 'var(--text-success)' }}>
              {listData.summary.publishedCount}
            </h3>
          </article>
          <article className="card" style={{ padding: '14px 16px' }}>
            <span className="mono">DEACTIVATED</span>
            <h3 style={{ margin: '6px 0 0', fontSize: 22, color: 'var(--text-muted)' }}>
              {listData.summary.deactivatedCount}
            </h3>
          </article>
        </div>
      )}

      {/* Composer + Live Targeting Grid */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))',
          gap: 18,
          alignItems: 'start',
        }}
      >
        {/* Left: Composer */}
        <div
          className="stack"
          style={{
            padding: 18,
            borderRadius: 12,
            border: '1px solid var(--surface-border)',
            background: 'var(--surface-raised)',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
            <h3 style={{ margin: 0 }}>
              {editingId ? `Editing Draft #${editingId}` : 'Compose Announcement'}
            </h3>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {LOCAL_TEMPLATES.map((tpl) => (
                <button
                  key={tpl.key}
                  type="button"
                  className="button-secondary"
                  style={{ padding: '5px 9px', fontSize: 11 }}
                  disabled={busy}
                  onClick={() => {
                    setCategory(tpl.category);
                    setTitle(tpl.title);
                    setBody(tpl.body);
                    setIncludeCta(true);
                    setCtaLabel(tpl.ctaLabel);
                    setCtaPath(tpl.ctaPath);
                  }}
                >
                  Use {tpl.label}
                </button>
              ))}
              <button
                type="button"
                className="button-secondary"
                style={{ padding: '5px 9px', fontSize: 11 }}
                disabled={busy}
                onClick={() => void requestAiDraft()}
              >
                AI Draft Helper
              </button>
            </div>
          </div>

          {aiNotice && (
            <p
              role="status"
              style={{
                margin: 0,
                padding: '8px 12px',
                borderRadius: 8,
                fontSize: 12,
                background: 'var(--surface)',
                border: '1px solid var(--surface-border)',
                color: 'var(--text-secondary)',
              }}
            >
              {aiNotice}
            </p>
          )}

          <label>
            Category
            <select
              value={category}
              onChange={(event) => setCategory(event.target.value as AnnouncementCategory)}
              disabled={busy}
            >
              {Object.entries(CATEGORY_LABELS).map(([key, meta]) => (
                <option key={key} value={key}>
                  {meta.label}
                </option>
              ))}
            </select>
          </label>

          <label>
            <span>
              Title ({title.length}/{TITLE_MAX_LENGTH})
            </span>
            <input
              value={title}
              maxLength={TITLE_MAX_LENGTH}
              onChange={(event) => setTitle(event.target.value)}
              placeholder="Concise headline shown at the top of the modal"
              disabled={busy}
            />
          </label>

          <label>
            <span>
              Message ({body.length}/{BODY_MAX_LENGTH})
            </span>
            <textarea
              rows={5}
              value={body}
              maxLength={BODY_MAX_LENGTH}
              onChange={(event) => setBody(event.target.value)}
              placeholder="Plain-text message displayed to targeted customers immediately after login"
              disabled={busy}
            />
          </label>

          <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={includeCta}
              onChange={(event) => setIncludeCta(event.target.checked)}
              disabled={busy}
            />
            <span>Include optional internal CTA button</span>
          </label>

          {includeCta && (
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
                gap: 10,
                padding: 12,
                borderRadius: 10,
                border: '1px solid var(--surface-border)',
                background: 'var(--surface)',
              }}
            >
              <label>
                <span>
                  CTA Label ({ctaLabel.length}/{CTA_LABEL_MAX_LENGTH})
                </span>
                <input
                  value={ctaLabel}
                  maxLength={CTA_LABEL_MAX_LENGTH}
                  onChange={(event) => setCtaLabel(event.target.value)}
                  placeholder="Renew Now"
                  disabled={busy}
                />
              </label>

              <label>
                Internal Destination (Whitelist)
                <select
                  value={ctaPath}
                  onChange={(event) => setCtaPath(event.target.value)}
                  disabled={busy}
                >
                  {ALLOWED_CTA_DESTINATIONS.map((dest) => (
                    <option key={dest.path} value={dest.path}>
                      {dest.label} ({dest.path})
                    </option>
                  ))}
                </select>
              </label>
            </div>
          )}

          <label>
            Optional Expiration (auto-stops delivery after this time)
            <input
              type="datetime-local"
              value={expiresAtLocal}
              onChange={(event) => setExpiresAtLocal(event.target.value)}
              disabled={busy}
            />
          </label>

          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', paddingTop: 4 }}>
            <button
              type="button"
              className="button-secondary"
              onClick={() => setShowLivePreview((prev) => !prev)}
            >
              {showLivePreview ? 'Hide Modal Preview' : 'Preview Customer Modal'}
            </button>
            <button
              type="button"
              className="button-secondary"
              disabled={busy || !title.trim() || !body.trim()}
              onClick={() => void saveDraft()}
            >
              {busy ? 'Saving…' : editingId ? 'Update Draft' : 'Save Draft'}
            </button>
            <button
              type="button"
              className="button"
              disabled={busy || !title.trim() || !body.trim() || (targetMode === 'SELECTED_USERS' && selectedIds.length === 0)}
              onClick={() => void saveAndPublish()}
            >
              {busy ? 'Publishing…' : 'Publish Now'}
            </button>
          </div>
        </div>

        {/* Right: Audience Targeting & Recipient Preview */}
        <div
          className="stack"
          style={{
            padding: 18,
            borderRadius: 12,
            border: '1px solid var(--surface-border)',
            background: 'var(--surface-raised)',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
            <h3 style={{ margin: 0 }}>Audience Targeting</h3>
            <span
              style={{
                padding: '4px 10px',
                borderRadius: 999,
                fontSize: 12,
                fontWeight: 700,
                background: 'var(--accent-light)',
                color: 'var(--accent-strong)',
                border: '1px solid var(--accent-border)',
              }}
            >
              {effectiveTargetCount} Eligible Recipient{effectiveTargetCount === 1 ? '' : 's'}
            </span>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 10 }}>
            <label>
              Target Segment
              <select
                value={targetMode}
                onChange={(event) => {
                  setTargetMode(event.target.value as TargetMode);
                  setRecipientPage(1);
                }}
                disabled={busy}
              >
                {(Object.keys(TARGET_MODE_LABELS) as TargetMode[]).map((mode) => (
                  <option key={mode} value={mode}>
                    {TARGET_MODE_LABELS[mode]}
                  </option>
                ))}
              </select>
            </label>

            {targetMode === 'EXPIRING_SOON' && (
              <label>
                Expiring Within (Days)
                <input
                  type="number"
                  min={1}
                  max={30}
                  value={expiringWithinDays}
                  onChange={(event) => {
                    const parsed = Number(event.target.value);
                    setExpiringWithinDays(Number.isFinite(parsed) ? Math.max(1, Math.min(30, Math.trunc(parsed))) : 7);
                    setRecipientPage(1);
                  }}
                  disabled={busy}
                />
              </label>
            )}
          </div>

          {targetMode === 'SELECTED_USERS' && (
            <div className="stack" style={{ gap: 8 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                  Selected users: <strong>{selectedIds.length}</strong>
                </span>
                <div style={{ display: 'flex', gap: 6 }}>
                  <button
                    type="button"
                    className="button-secondary"
                    style={{ padding: '4px 9px', fontSize: 11 }}
                    onClick={selectAllVisibleRecipients}
                    disabled={!recipientPreview?.users.length}
                  >
                    Select Visible
                  </button>
                  <button
                    type="button"
                    className="button-secondary"
                    style={{ padding: '4px 9px', fontSize: 11 }}
                    onClick={() => setSelectedUsersMap({})}
                    disabled={selectedIds.length === 0}
                  >
                    Clear Selected
                  </button>
                </div>
              </div>

              {selectedIds.length > 0 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, maxHeight: 110, overflowY: 'auto' }}>
                  {Object.values(selectedUsersMap).map((user) => (
                    <button
                      key={user.id}
                      type="button"
                      className="button-secondary"
                      style={{ padding: '4px 8px', fontSize: 11 }}
                      onClick={() => toggleRecipient(user)}
                      title="Remove recipient"
                    >
                      {user.email} ×
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          <label>
            Search Users by Name, Email, or ID
            <input
              value={recipientSearch}
              onChange={(event) => {
                setRecipientSearch(event.target.value);
                setRecipientPage(1);
              }}
              placeholder="Filter recipient directory..."
            />
          </label>

          <div className="scanner-management-table-wrap">
            <table className="scanner-management-table">
              <thead>
                <tr>
                  {targetMode === 'SELECTED_USERS' && <th style={{ width: 36 }}>Pick</th>}
                  <th>User</th>
                  <th>Status</th>
                  <th>Expiry</th>
                </tr>
              </thead>
              <tbody>
                {recipientLoading && !recipientPreview && (
                  <tr>
                    <td colSpan={targetMode === 'SELECTED_USERS' ? 4 : 3} className="muted">
                      Loading recipients…
                    </td>
                  </tr>
                )}
                {!recipientLoading && recipientPreview?.users.length === 0 && (
                  <tr>
                    <td colSpan={targetMode === 'SELECTED_USERS' ? 4 : 3} className="muted">
                      No matching active verified users.
                    </td>
                  </tr>
                )}
                {recipientPreview?.users.map((user) => {
                  const checked = Boolean(selectedUsersMap[user.id]);
                  return (
                    <tr key={user.id}>
                      {targetMode === 'SELECTED_USERS' && (
                        <td>
                          <input
                            type="checkbox"
                            checked={checked}
                            aria-label={`Select ${user.email}`}
                            onChange={() => toggleRecipient(user)}
                          />
                        </td>
                      )}
                      <td>
                        <div style={{ fontWeight: 600 }}>{user.email}</div>
                        {user.fullName && (
                          <div className="muted" style={{ fontSize: 11 }}>
                            {user.fullName} · #{user.id}
                          </div>
                        )}
                      </td>
                      <td>{user.subscriptionStatus.replaceAll('_', ' ')}</td>
                      <td style={{ fontSize: 12 }}>{formatDate(user.effectiveExpiresAt)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12 }}>
            <span className="muted">
              Page {recipientPage} of {recipientTotalPages} ({recipientPreview?.matchingCount ?? 0} matching)
            </span>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                className="button-secondary"
                style={{ padding: '4px 10px', fontSize: 12 }}
                disabled={recipientPage <= 1}
                onClick={() => setRecipientPage((p) => Math.max(1, p - 1))}
              >
                Prev
              </button>
              <button
                type="button"
                className="button-secondary"
                style={{ padding: '4px 10px', fontSize: 12 }}
                disabled={recipientPage >= recipientTotalPages}
                onClick={() => setRecipientPage((p) => Math.min(recipientTotalPages, p + 1))}
              >
                Next
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Live Customer Modal Preview */}
      {showLivePreview && (
        <div
          style={{
            padding: 20,
            borderRadius: 14,
            border: '1px dashed var(--accent-border)',
            background: 'var(--app-background)',
            display: 'grid',
            justifyItems: 'center',
            gap: 10,
          }}
        >
          <span className="mono">CUSTOMER MODAL PREVIEW (SAFE PLAIN-TEXT RENDERING)</span>
          <div
            style={{
              width: 'min(500px, 100%)',
              background: 'var(--surface)',
              border: `1.5px solid ${activeCategoryTheme.color}`,
              borderRadius: 16,
              overflow: 'hidden',
              boxShadow: 'var(--card-shadow-hover)',
            }}
          >
            <div style={{ height: 4, background: activeCategoryTheme.color }} />
            <div style={{ padding: 18, display: 'grid', gap: 12 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span
                  style={{
                    padding: '4px 10px',
                    borderRadius: 999,
                    fontSize: 11,
                    fontWeight: 700,
                    background: activeCategoryTheme.bg,
                    color: activeCategoryTheme.color,
                  }}
                >
                  {activeCategoryTheme.label.toUpperCase()}
                </span>
                <span className="muted" style={{ fontSize: 16 }}>×</span>
              </div>
              <h3 style={{ margin: 0, fontSize: 19 }}>{title.trim() || 'Announcement headline preview'}</h3>
              <div
                style={{
                  padding: '12px 14px',
                  borderRadius: 10,
                  background: 'var(--surface-raised)',
                  border: '1px solid var(--surface-border)',
                  whiteSpace: 'pre-wrap',
                  fontSize: 13,
                  color: 'var(--text-secondary)',
                }}
              >
                {body.trim() || 'Announcement body text will appear here cleanly without raw HTML execution.'}
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <span className="button-secondary" style={{ pointerEvents: 'none' }}>Got It</span>
                {includeCta && ctaLabel.trim() && (
                  <span
                    className="button"
                    style={{
                      background: activeCategoryTheme.color,
                      color: category === 'SPECIAL_OFFER' ? '#090d16' : '#fff',
                      pointerEvents: 'none',
                    }}
                  >
                    {ctaLabel.trim()}
                  </span>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Announcements History & Analytics Table */}
      <div className="stack">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
          <h3 style={{ margin: 0 }}>Announcement History & Delivery Analytics</h3>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <input
              style={{ width: 200 }}
              value={listSearch}
              onChange={(event) => {
                setListSearch(event.target.value);
                setListPage(1);
              }}
              placeholder="Search title or body..."
            />
            <select
              style={{ width: 150 }}
              value={statusFilter}
              onChange={(event) => {
                setStatusFilter(event.target.value as 'ALL' | AnnouncementStatus);
                setListPage(1);
              }}
            >
              <option value="ALL">All Statuses</option>
              <option value="DRAFT">Draft</option>
              <option value="PUBLISHED">Published</option>
              <option value="DEACTIVATED">Deactivated</option>
            </select>
            <select
              style={{ width: 180 }}
              value={categoryFilter}
              onChange={(event) => {
                setCategoryFilter(event.target.value as 'ALL' | AnnouncementCategory);
                setListPage(1);
              }}
            >
              <option value="ALL">All Categories</option>
              {Object.entries(CATEGORY_LABELS).map(([key, meta]) => (
                <option key={key} value={key}>
                  {meta.label}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="scanner-management-table-wrap">
          <table className="scanner-management-table">
            <thead>
              <tr>
                <th>ID</th>
                <th>Announcement</th>
                <th>Target</th>
                <th>Status</th>
                <th>Targeted</th>
                <th>Delivered</th>
                <th>Seen</th>
                <th>Dismissed</th>
                <th>CTA Clicks</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {!listData && (
                <tr>
                  <td colSpan={10} className="muted">Loading announcements…</td>
                </tr>
              )}
              {listData && listData.announcements.length === 0 && (
                <tr>
                  <td colSpan={10} className="muted">No flash announcements match the selected filters.</td>
                </tr>
              )}
              {listData?.announcements.map((item) => {
                const cat = CATEGORY_LABELS[item.category];
                return (
                  <tr key={item.id}>
                    <td>#{item.id}</td>
                    <td>
                      <div style={{ fontWeight: 700 }}>{item.title}</div>
                      <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginTop: 4, flexWrap: 'wrap' }}>
                        <span
                          style={{
                            padding: '2px 7px',
                            borderRadius: 999,
                            fontSize: 10,
                            fontWeight: 700,
                            background: cat.bg,
                            color: cat.color,
                          }}
                        >
                          {cat.label}
                        </span>
                        <span className="muted" style={{ fontSize: 11 }}>
                          {formatDate(item.publishedAt ?? item.createdAt)}
                        </span>
                      </div>
                    </td>
                    <td>
                      {TARGET_MODE_LABELS[item.targetMode]}
                      {item.targetMode === 'EXPIRING_SOON' ? ` (${item.expiringWithinDays}d)` : ''}
                    </td>
                    <td>
                      <strong>{item.status}</strong>
                    </td>
                    <td>{item.metrics.targetedCount}</td>
                    <td>
                      {item.metrics.deliveredCount} ({pct(item.metrics.deliveredCount, item.metrics.targetedCount)})
                    </td>
                    <td>
                      {item.metrics.seenCount} ({pct(item.metrics.seenCount, item.metrics.targetedCount)})
                    </td>
                    <td>{item.metrics.dismissedCount}</td>
                    <td>{item.metrics.ctaClickedCount}</td>
                    <td>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          className="button-secondary"
                          style={{ padding: '5px 9px', fontSize: 11 }}
                          onClick={() => void refreshDetail(item.id)}
                          disabled={busy || detailLoading}
                        >
                          Report
                        </button>
                        {item.status === 'DRAFT' && (
                          <>
                            <button
                              type="button"
                              className="button-secondary"
                              style={{ padding: '5px 9px', fontSize: 11 }}
                              onClick={() => void loadIntoEditor(item.id)}
                              disabled={busy}
                            >
                              Edit
                            </button>
                            <button
                              type="button"
                              className="button"
                              style={{ padding: '5px 9px', fontSize: 11 }}
                              onClick={() =>
                                void publishById(
                                  item.id,
                                  TARGET_MODE_LABELS[item.targetMode],
                                  item.metrics.targetedCount,
                                )
                              }
                              disabled={busy}
                            >
                              Publish
                            </button>
                          </>
                        )}
                        {item.status === 'PUBLISHED' && (
                          <button
                            type="button"
                            className="button-secondary"
                            style={{ padding: '5px 9px', fontSize: 11, color: 'var(--text-danger)' }}
                            onClick={() => void deactivateById(item.id)}
                            disabled={busy}
                          >
                            Deactivate
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12 }}>
          <span className="muted">
            Page {listPage} of {totalPages}
          </span>
          <div style={{ display: 'flex', gap: 6 }}>
            <button
              type="button"
              className="button-secondary"
              style={{ padding: '4px 10px', fontSize: 12 }}
              disabled={listPage <= 1}
              onClick={() => setListPage((p) => Math.max(1, p - 1))}
            >
              Prev
            </button>
            <button
              type="button"
              className="button-secondary"
              style={{ padding: '4px 10px', fontSize: 12 }}
              disabled={listPage >= totalPages}
              onClick={() => setListPage((p) => Math.min(totalPages, p + 1))}
            >
              Next
            </button>
          </div>
        </div>
      </div>

      {/* Selected Campaign Detail & Audit History */}
      {detail && (
        <div
          className="stack"
          style={{
            padding: 18,
            borderRadius: 12,
            border: '1px solid var(--accent-border)',
            background: 'var(--surface-raised)',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
            <div>
              <span className="mono">CAMPAIGN REPORT & AUDIT LOG</span>
              <h3 style={{ margin: '4px 0 0' }}>
                #{detail.announcement.id} · {detail.announcement.title}
              </h3>
            </div>
            <button
              type="button"
              className="button-secondary"
              style={{ padding: '5px 10px', fontSize: 12 }}
              onClick={() => setDetail(null)}
            >
              Close Report
            </button>
          </div>

          <div className="grid">
            <article className="card" style={{ padding: 12 }}>
              <span className="mono">TARGETED</span>
              <h4 style={{ margin: '4px 0 0', fontSize: 20 }}>{detail.announcement.metrics.targetedCount}</h4>
            </article>
            <article className="card" style={{ padding: 12 }}>
              <span className="mono">DELIVERED</span>
              <h4 style={{ margin: '4px 0 0', fontSize: 20 }}>{detail.announcement.metrics.deliveredCount}</h4>
            </article>
            <article className="card" style={{ padding: 12 }}>
              <span className="mono">SEEN</span>
              <h4 style={{ margin: '4px 0 0', fontSize: 20 }}>{detail.announcement.metrics.seenCount}</h4>
            </article>
            <article className="card" style={{ padding: 12 }}>
              <span className="mono">DISMISSED</span>
              <h4 style={{ margin: '4px 0 0', fontSize: 20 }}>{detail.announcement.metrics.dismissedCount}</h4>
            </article>
            <article className="card" style={{ padding: 12 }}>
              <span className="mono">CTA CLICKS</span>
              <h4 style={{ margin: '4px 0 0', fontSize: 20 }}>{detail.announcement.metrics.ctaClickedCount}</h4>
            </article>
          </div>

          {detail.selectedRecipients.length > 0 && (
            <div className="stack" style={{ gap: 6 }}>
              <h4 style={{ margin: 0 }}>Explicitly Selected Recipients ({detail.selectedRecipients.length})</h4>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {detail.selectedRecipients.map((recipient) => (
                  <span
                    key={recipient.id}
                    style={{
                      padding: '4px 9px',
                      borderRadius: 999,
                      fontSize: 12,
                      background: 'var(--surface)',
                      border: '1px solid var(--surface-border)',
                    }}
                  >
                    {recipient.email} ({recipient.subscriptionStatus.replaceAll('_', ' ')})
                  </span>
                ))}
              </div>
            </div>
          )}

          <div className="stack" style={{ gap: 6 }}>
            <h4 style={{ margin: 0 }}>Audit Events</h4>
            <div className="scanner-management-table-wrap">
              <table className="scanner-management-table">
                <thead>
                  <tr>
                    <th>Time</th>
                    <th>Event</th>
                    <th>Actor</th>
                    <th>Details</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.auditEvents.map((ev) => (
                    <tr key={ev.id}>
                      <td style={{ fontSize: 12 }}>{formatDate(ev.createdAt)}</td>
                      <td><strong>{ev.eventType}</strong></td>
                      <td>{ev.actorEmail ?? (ev.actorUserId ? `User #${ev.actorUserId}` : '—')}</td>
                      <td style={{ fontSize: 12, fontFamily: 'DM Mono, monospace' }}>
                        {JSON.stringify(ev.details)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
