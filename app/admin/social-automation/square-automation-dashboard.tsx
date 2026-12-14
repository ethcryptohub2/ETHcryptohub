'use client';

import { useCallback, useEffect, useState } from 'react';
import Image from 'next/image';
import { normalizeSquarePublishingSchedule } from '../../../lib/social-automation/schedule';

type PublishingSchedule = ReturnType<typeof normalizeSquarePublishingSchedule>;

type TemplateSettings = {
  eventTemplates?: Record<string, string>;
  strategyHashtags?: Record<string, string[]>;
  eventHashtags?: Record<string, string[]>;
};

type Settings = {
  master_auto_trigger: boolean;
  emergency_stop: boolean;
  publishing_mode: 'DRY_RUN' | 'MANUAL_APPROVAL' | 'AUTOMATIC_PUBLIC_POSTING';
  standard_enabled: boolean;
  high_risk_enabled: boolean;
  long_enabled: boolean;
  short_enabled: boolean;
  chart_attachment_enabled: boolean;
  arrows_enabled: boolean;
  automatic_cashtags: boolean;
  custom_hashtags_enabled: boolean;
  custom_hashtags: string[];
  watermark_text: string;
  chart_theme: 'dark' | 'light';
  chart_timeframe: string;
  candle_count: number;
  image_width: number;
  image_height: number;
  chart_failure_behavior: 'TEXT_ONLY' | 'HOLD_REVIEW';
  maximum_signal_age_seconds: number;
  minimum_interval_seconds: number;
  daily_post_limit: number;
  daily_media_limit: number;
  reserve_final_outcomes: number;
  event_toggles: Record<string, boolean>;
  notification_preferences: {
    publish_succeeded: boolean;
    publish_failed: boolean;
    quota_exhausted: boolean;
    worker_failed: boolean;
  };
  publishing_schedule: PublishingSchedule;
  templates: TemplateSettings;
};

type NotificationItem = {
  id: number;
  event_type: string;
  details: { publicSignalId?: string | null; symbol?: string | null; errorCode?: string | null };
  created_at: string;
};

type QueueItem = {
  id: string;
  status: string;
  event_type: string;
  symbol: string;
  side: string;
  public_url?: string | null;
  post_id?: string | null;
  content: string | null;
  custom_content_edited?: boolean;
  scheduled_for?: string | null;
  next_attempt_at?: string | null;
  signal_status?: string | null;
  signal_expires_at?: string | null;
  quality_score?: number | null;
  risk_reward?: string | null;
  decision_status?: string | null;
  deterministic_approved?: boolean | null;
  ai_verdict?: string | null;
  error_reason: string | null;
  chart_url?: string | null;
  chart_asset_id?: string | null;
  payload: { publicSignalId?: string; symbol?: string };
};

type SchedulerInfo = {
  workerOnline: boolean;
  workerStatus: string;
  lastHeartbeat: string | null;
  lastWorkerError: string | null;
  minimumIntervalSeconds: number;
  lastSuccessfulPost: string | null;
  lastSuccessfulPostId: string | null;
  lastSuccessfulPostUrl: string | null;
  nextPublishAt: string | null;
  nextScheduledPost: {
    id: string;
    symbol: string;
    event_type: string;
    status: string;
    next_attempt_at: string;
    scheduled_for: string | null;
  } | null;
  exactFailureReason: string | null;
};

type Overview = {
  settings: Settings;
  workers: Array<{ worker_id?: string; status: string; last_seen_at: string; last_error: string | null }>;
  scheduler?: SchedulerInfo;
  counters: Record<string, number | string | null>;
};

const EVENT_NAMES = [
  'ENTRY_READY','ENTRY_TRIGGERED','TP1_HIT','TP2_HIT','TP3_HIT','SL_HIT',
  'TRAILING_ACTIVATED','TRAILING_UPDATED','TRAILING_EXIT','SIGNAL_EXPIRED','SIGNAL_CANCELLED',
];

const INTERVAL_PRESETS = [
  { label: '5m', seconds: 300 },
  { label: '10m', seconds: 600 },
  { label: '15m', seconds: 900 },
  { label: '30m', seconds: 1800 },
  { label: '60m', seconds: 3600 },
];

type PostPreview = {
  queueId?: string;
  status?: string;
  customContentEdited?: boolean;
  scheduledFor?: string | null;
  content: string;
  chartDataUrl: string | null;
  chartError?: string | null;
  chartCandleProvider?: string | null;
  chartWidth: number;
  chartHeight: number;
  eligibility?: {
    eligible: boolean;
    reasons: string[];
    summaryReason: string;
    qualityScore: number | null;
    riskReward: number | null;
    decisionStatus: string | null;
    deterministicApproved: boolean;
    aiAssistedRequired: boolean;
    aiVerdict: string | null;
    exchangeEvidenceSource: string | null;
  };
};

function formatCountdown(targetIso: string | null | undefined, nowMs: number): string {
  if (!targetIso) return '—';
  const targetMs = Date.parse(targetIso);
  if (!Number.isFinite(targetMs)) return '—';
  const diffSec = Math.round((targetMs - nowMs) / 1000);
  if (diffSec <= 0) return 'Due now';
  const hours = Math.floor(diffSec / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  const secs = diffSec % 60;
  if (hours > 0) return `${hours}h ${mins}m ${secs}s`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

function defaultScheduleInput(): string {
  const target = new Date(Date.now() + 30 * 60_000);
  const local = new Date(target.getTime() - target.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

type HistoryFilters = {
  status: string;
  symbol: string;
  strategy: string;
  event: string;
  from: string;
  to: string;
};

function historyFilterParams(filters: HistoryFilters): URLSearchParams {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value) params.set(key, value);
  }
  return params;
}

export function SquareAutomationDashboard() {
  const [overview, setOverview] = useState<Overview | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [queueTotal, setQueueTotal] = useState(0);
  const [queuePage, setQueuePage] = useState(1);
  const [queueStatusFilter, setQueueStatusFilter] = useState('');
  const [history, setHistory] = useState<QueueItem[]>([]);
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [historyTotal, setHistoryTotal] = useState(0);
  const [historyPage, setHistoryPage] = useState(1);
  const [historyFilters, setHistoryFilters] = useState<HistoryFilters>({
    status: '', symbol: '', strategy: '', event: '', from: '', to: '',
  });
  const [appliedHistoryFilters, setAppliedHistoryFilters] = useState<HistoryFilters>({
    status: '', symbol: '', strategy: '', event: '', from: '', to: '',
  });
  const [credential, setCredential] = useState({ configured: false, maskedKey: '(not configured)' });
  const [apiKey, setApiKey] = useState('');
  const [templatesJson, setTemplatesJson] = useState('{}');
  const [csrf, setCsrf] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [preview, setPreview] = useState<PostPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingContent, setEditingContent] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);
  const [autoPostingBusy, setAutoPostingBusy] = useState(false);
  const [confirmPublishId, setConfirmPublishId] = useState<string | null>(null);
  const [publishingId, setPublishingId] = useState<string | null>(null);
  const [schedulingId, setSchedulingId] = useState<string | null>(null);
  const [scheduleValue, setScheduleValue] = useState(defaultScheduleInput);
  const [confirmCancelId, setConfirmCancelId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const load = useCallback(async () => {
    const queueParams = new URLSearchParams({ page: String(queuePage), pageSize: '15' });
    if (queueStatusFilter) queueParams.set('status', queueStatusFilter);
    const historyParams = historyFilterParams(appliedHistoryFilters);
    historyParams.set('page', String(historyPage));
    historyParams.set('pageSize', '10');
    const [healthResponse, settingsResponse, queueResponse, historyResponse, credentialResponse, notificationResponse] = await Promise.all([
      fetch('/api/admin/square/health', { cache: 'no-store' }),
      fetch('/api/admin/square/settings', { cache: 'no-store' }),
      fetch(`/api/admin/square/queue?${queueParams.toString()}`, { cache: 'no-store' }),
      fetch(`/api/admin/square/history?${historyParams.toString()}`, { cache: 'no-store' }),
      fetch('/api/admin/square/credentials', { cache: 'no-store' }),
      fetch('/api/admin/square/notifications', { cache: 'no-store' }),
    ]);
    if (![healthResponse, settingsResponse, queueResponse, historyResponse, credentialResponse, notificationResponse].every((response) => response.ok)) {
      throw new Error('Square Admin data could not be loaded.');
    }
    const [health, settingBody, queueBody, historyBody, credentialBody, notificationBody] = await Promise.all([
      healthResponse.json(), settingsResponse.json(), queueResponse.json(), historyResponse.json(), credentialResponse.json(), notificationResponse.json(),
    ]);
    setOverview(health);
    if (settingBody.settings) {
      const loadedSettings = settingBody.settings as Settings;
      const templates = loadedSettings.templates ?? {};
      setSettings({
        ...loadedSettings,
        publishing_schedule: normalizeSquarePublishingSchedule(loadedSettings.publishing_schedule),
        templates,
      });
      setTemplatesJson(JSON.stringify(templates, null, 2));
    } else {
      setSettings(null);
    }
    setQueue(queueBody.items ?? []);
    setQueueTotal(queueBody.total ?? 0);
    setHistory(historyBody.items ?? []);
    setHistoryTotal(historyBody.total ?? 0);
    setNotifications(notificationBody.events ?? []);
    setCredential(credentialBody);
  }, [appliedHistoryFilters, historyPage, queuePage, queueStatusFilter]);

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  async function refreshNotifications() {
    try {
      const response = await fetch('/api/admin/square/notifications', { cache: 'no-store' });
      if (!response.ok) throw new Error('Square notification history could not be refreshed.');
      const body = await response.json() as { events?: NotificationItem[] };
      setNotifications(body.events ?? []);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Square notification history could not be refreshed.');
    }
  }

  useEffect(() => {
    const initialize = async () => {
      try {
        await load();
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : 'Square data is unavailable.');
      }
    };
    void initialize();
  }, [load]);

  useEffect(() => {
    void fetch('/api/csrf', { cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error('CSRF token could not be loaded.');
        return response.json() as Promise<{ data?: { csrfToken: string } }>;
      })
      .then((body) => setCsrf(body.data?.csrfToken ?? ''))
      .catch((reason) => setError(reason instanceof Error ? reason.message : 'CSRF token could not be loaded.'));
  }, []);

  function update<K extends keyof Settings>(key: K, value: Settings[K]) {
    setSettings((current) => current ? { ...current, [key]: value } : current);
  }

  async function saveSettings() {
    if (!settings || !csrf) return;
    setError('');
    let templates: unknown;
    try {
      templates = JSON.parse(templatesJson);
    } catch {
      setError('Template configuration must be valid JSON.');
      return;
    }
    const response = await fetch('/api/admin/square/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
      body: JSON.stringify({
        masterAutoTrigger: settings.master_auto_trigger,
        emergencyStop: settings.emergency_stop,
        publishingMode: settings.publishing_mode,
        standardEnabled: settings.standard_enabled,
        highRiskEnabled: settings.high_risk_enabled,
        longEnabled: settings.long_enabled,
        shortEnabled: settings.short_enabled,
        chartAttachmentEnabled: settings.chart_attachment_enabled,
        arrowsEnabled: settings.arrows_enabled,
        automaticCashtags: settings.automatic_cashtags,
        customHashtagsEnabled: settings.custom_hashtags_enabled,
        customHashtags: settings.custom_hashtags,
        watermarkText: settings.watermark_text,
        chartTheme: settings.chart_theme,
        chartTimeframe: settings.chart_timeframe,
        candleCount: settings.candle_count,
        imageWidth: settings.image_width,
        imageHeight: settings.image_height,
        chartFailureBehavior: settings.chart_failure_behavior,
        maximumSignalAgeSeconds: settings.maximum_signal_age_seconds,
        minimumIntervalSeconds: settings.minimum_interval_seconds,
        dailyPostLimit: settings.daily_post_limit,
        dailyMediaLimit: settings.daily_media_limit,
        reserveFinalOutcomes: settings.reserve_final_outcomes,
        eventToggles: settings.event_toggles,
        notificationPreferences: settings.notification_preferences,
        publishingSchedule: settings.publishing_schedule,
        templates,
      }),
    });
    if (!response.ok) {
      setError((await response.json()).error ?? 'Settings could not be saved.');
      return;
    }
    setMessage('Settings saved and applied to subsequent queue jobs.');
    await load();
  }

  async function setEmergencyStop(active: boolean) {
    const response = await fetch('/api/admin/square/emergency-stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
      body: JSON.stringify({ emergencyStop: active }),
    });
    if (!response.ok) setError('Emergency Stop could not be changed.');
    else {
      setMessage(active ? 'Emergency Stop enabled.' : 'Emergency Stop disabled.');
      await load();
    }
  }

  async function setAutoPosting(enabled: boolean) {
    if (!csrf || autoPostingBusy) return;
    setAutoPostingBusy(true);
    setError('');
    try {
      const response = await fetch('/api/admin/square/auto-posting', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
        body: JSON.stringify({ enabled }),
      });
      const body = await response.json() as { error?: string };
      if (!response.ok) throw new Error(body.error ?? 'Auto Posting could not be changed.');
      setMessage(enabled
        ? 'Auto Posting enabled. Older queued posts are excluded from automatic publishing.'
        : 'Auto Posting disabled.');
      await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Auto Posting could not be changed.');
    } finally {
      setAutoPostingBusy(false);
    }
  }

  async function saveCredential() {
    const response = await fetch('/api/admin/square/credentials', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
      body: JSON.stringify({ apiKey }),
    });
    if (!response.ok) {
      setError((await response.json()).error ?? 'Credential could not be saved.');
      return;
    }
    setApiKey('');
    setMessage('Square key saved. The key is not returned to the browser.');
    await load();
  }

  async function removeCredential() {
    const response = await fetch('/api/admin/square/credentials', {
      method: 'DELETE',
      headers: { 'X-CSRF-Token': csrf },
    });
    if (!response.ok) {
      setError((await response.json()).error ?? 'Credential could not be removed.');
      return;
    }
    setMessage('Square key removed.');
    await load();
  }

  async function approve(queueId: string) {
    const response = await fetch('/api/admin/square/approve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
      body: JSON.stringify({ queueId }),
    });
    if (!response.ok) setError((await response.json()).error ?? 'Approval failed.');
    else await load();
  }

  async function retry(queueId: string) {
    const response = await fetch('/api/admin/square/retry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
      body: JSON.stringify({ queueId }),
    });
    if (!response.ok) setError((await response.json()).error ?? 'Retry failed.');
    else await load();
  }

  async function showPreview(queueId: string, openPublishReview = false) {
    setError('');
    setPreviewLoading(queueId);
    try {
      const response = await fetch(`/api/admin/square/preview?id=${encodeURIComponent(queueId)}`, { cache: 'no-store' });
      const body = await response.json() as PostPreview & { error?: string };
      if (!response.ok) throw new Error(body.error ?? 'Post preview could not be generated.');
      setPreview(body);
      setConfirmPublishId(openPublishReview ? queueId : null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Post preview could not be generated.');
    } finally {
      setPreviewLoading(null);
    }
  }

  async function openEditor(item: QueueItem) {
    setError('');
    setConfirmCancelId(null);
    if (item.content && item.content.trim().length > 0) {
      setEditingId(item.id);
      setEditingContent(item.content);
      return;
    }
    setPreviewLoading(item.id);
    try {
      const response = await fetch(`/api/admin/square/preview?id=${encodeURIComponent(item.id)}`, { cache: 'no-store' });
      const body = await response.json() as PostPreview & { error?: string };
      if (!response.ok) throw new Error(body.error ?? 'Could not load post text for editing.');
      setEditingId(item.id);
      setEditingContent(body.content ?? '');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not load post text for editing.');
    } finally {
      setPreviewLoading(null);
    }
  }

  async function saveEdit() {
    if (!editingId || !csrf) return;
    setError('');
    setSavingEdit(true);
    try {
      const response = await fetch('/api/admin/square/edit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
        body: JSON.stringify({ queueId: editingId, content: editingContent }),
      });
      const body = await response.json() as { error?: string; content?: string };
      if (!response.ok) throw new Error(body.error ?? 'Could not save post edit.');
      if (preview?.queueId === editingId && body.content) {
        setPreview({ ...preview, content: body.content, customContentEdited: true });
      }
      setEditingId(null);
      setEditingContent('');
      setMessage('Post content saved.');
      await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not save post edit.');
    } finally {
      setSavingEdit(false);
    }
  }

  async function confirmPublishNow(queueId: string) {
    if (!csrf) return;
    setError('');
    setPublishingId(queueId);
    try {
      const response = await fetch('/api/admin/square/publish', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
        body: JSON.stringify({ queueId }),
      });
      const body = await response.json() as {
        ok?: boolean;
        status?: string;
        postId?: string | null;
        publicUrl?: string | null;
        error?: string;
      };
      if (!response.ok) throw new Error(body.error ?? 'Manual publish failed.');
      setConfirmPublishId(null);
      setPreview(null);
      setMessage(
        body.status === 'DRY_RUN'
          ? `Dry-run completed for queue item #${queueId}. No public post was sent.`
          : `Published post #${queueId} (${body.postId ?? body.status ?? 'PUBLISHED'}).`,
      );
      await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Manual publish failed.');
      await load();
    } finally {
      setPublishingId(null);
    }
  }

  function openScheduler(item: QueueItem) {
    setError('');
    setConfirmCancelId(null);
    setSchedulingId(item.id);
    if (item.scheduled_for && Number.isFinite(Date.parse(item.scheduled_for))) {
      const d = new Date(item.scheduled_for);
      const local = new Date(d.getTime() - d.getTimezoneOffset() * 60_000);
      setScheduleValue(local.toISOString().slice(0, 16));
    } else {
      setScheduleValue(defaultScheduleInput());
    }
  }

  async function saveSchedule(queueId: string) {
    if (!csrf || !scheduleValue) return;
    setError('');
    const parsedMs = Date.parse(scheduleValue);
    if (!Number.isFinite(parsedMs)) {
      setError('Please select a valid future date and time.');
      return;
    }
    const response = await fetch('/api/admin/square/schedule', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
      body: JSON.stringify({ queueId, scheduledFor: new Date(parsedMs).toISOString() }),
    });
    const body = await response.json() as { error?: string; scheduledFor?: string };
    if (!response.ok) {
      setError(body.error ?? 'Could not schedule post.');
      return;
    }
    setSchedulingId(null);
    setMessage(`Post #${queueId} scheduled for ${new Date(parsedMs).toLocaleString()}.`);
    await load();
  }

  async function cancelPost(queueId: string) {
    if (!csrf) return;
    setError('');
    const response = await fetch('/api/admin/square/cancel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
      body: JSON.stringify({ queueId }),
    });
    const body = await response.json() as { error?: string };
    if (!response.ok) {
      setError(body.error ?? 'Could not cancel queued post.');
      return;
    }
    setConfirmCancelId(null);
    if (preview?.queueId === queueId) setPreview(null);
    setMessage(`Queue item #${queueId} cancelled.`);
    await load();
  }

  const counters = overview?.counters;
  const scheduler = overview?.scheduler;
  const autoPostingEnabled = Boolean(
    settings?.master_auto_trigger
      && !settings.emergency_stop
      && settings.publishing_mode === 'AUTOMATIC_PUBLIC_POSTING',
  );
  const historyExportQuery = historyFilterParams(appliedHistoryFilters).toString();
  const checkbox = (label: string, value: boolean, onChange: (value: boolean) => void, disabled = false) => (
    <label key={label} style={{ display: 'block', margin: '8px 0' }}>
      <input type="checkbox" checked={value} disabled={disabled} onChange={(event) => onChange(event.target.checked)} /> {label}
    </label>
  );
  return (
    <main className="shell">
      <section className="hero">
        <p className="mono">SMARTEXIT · SOCIAL AUTOMATION</p>
        <h1>Binance Square</h1>
        <p className="muted">Admin controls for SmartExit signal publication. No customer execution details are published.</p>
      </section>
      {error && <p className="error" role="alert">{error}</p>}
      {message && <p className="success" role="status">{message}</p>}
      {!settings && !error && (
        <section className="card" style={{ marginTop: 16 }}>
          <p className="muted" style={{ margin: 0 }}>Loading Binance Square controls…</p>
        </section>
      )}
      {settings && (
        <section
          className="card"
          aria-label="Automatic Square posting control"
          style={{ marginTop: 16, border: '2px solid rgba(255,255,255,0.28)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 16, flexWrap: 'wrap' }}
        >
          <div>
            <p className="mono" style={{ margin: '0 0 6px' }}>PERSISTENT PUBLISHING CONTROL</p>
            <h2 style={{ margin: '0 0 6px' }}>Auto Posting: {autoPostingEnabled ? 'ON' : 'OFF'}</h2>
            <p className="muted" style={{ margin: 0 }}>
              Emergency Stop and Automatic Public Posting mode are required. Turning Auto Posting on excludes older queued posts.
            </p>
            {settings.emergency_stop && <p role="status" className="error" style={{ marginBottom: 0 }}>Emergency Stop is active; Auto Posting is locked off.</p>}
          </div>
          <button
            type="button"
            aria-pressed={autoPostingEnabled}
            disabled={!csrf || autoPostingBusy || (!autoPostingEnabled && (settings.emergency_stop || settings.publishing_mode !== 'AUTOMATIC_PUBLIC_POSTING'))}
            onClick={() => void setAutoPosting(!autoPostingEnabled)}
            style={{
              padding: '12px 18px',
              border: '1px solid rgba(255,255,255,0.35)',
              borderRadius: 8,
              background: autoPostingEnabled ? '#8b1e1e' : '#176b48',
              color: '#fff',
              fontWeight: 700,
              cursor: 'pointer',
              opacity: !csrf || autoPostingBusy || (!autoPostingEnabled && (settings.emergency_stop || settings.publishing_mode !== 'AUTOMATIC_PUBLIC_POSTING')) ? 0.6 : 1,
            }}
          >
            {autoPostingBusy ? 'Saving…' : autoPostingEnabled ? 'Turn Auto Posting OFF' : 'Turn Auto Posting ON'}
          </button>
        </section>
      )}
      {preview && <section className="card" aria-label="Post preview">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <h2>
            {confirmPublishId === preview.queueId
              ? `Review & Confirm Publish · Queue #${preview.queueId}`
              : 'Preview only · no public post created'}
          </h2>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {preview.queueId && !['PUBLISHED', 'PROCESSING', 'UNKNOWN_SUBMISSION_OUTCOME'].includes(preview.status ?? '') && (
              <>
                <button type="button" onClick={() => {
                  setEditingId(preview.queueId ?? null);
                  setEditingContent(preview.content);
                }}>Edit text</button>
                <button type="button" onClick={() => setConfirmPublishId(preview.queueId ?? null)}>Publish Now</button>
              </>
            )}
            <button type="button" onClick={() => { setPreview(null); setConfirmPublishId(null); }}>Close preview</button>
          </div>
        </div>
        {preview.customContentEdited && <p className="mono muted">Custom edited text active</p>}
        {preview.eligibility && (
          <div style={{ margin: '10px 0', padding: 10, border: '1px solid rgba(255,255,255,0.16)', borderRadius: 8 }}>
            <div className="mono" style={{ fontSize: 13 }}>
              Quality Verdict: <strong>{preview.eligibility.decisionStatus ?? 'UNVERIFIED'}</strong>
              {preview.eligibility.qualityScore !== null ? ` · Score ${Math.round(preview.eligibility.qualityScore)}/100` : ''}
              {preview.eligibility.riskReward !== null ? ` · R:R 1:${preview.eligibility.riskReward.toFixed(2)}` : ''}
              {preview.eligibility.aiVerdict ? ` · AI: ${preview.eligibility.aiVerdict}` : ''}
              {preview.eligibility.exchangeEvidenceSource ? ` · Evidence: ${preview.eligibility.exchangeEvidenceSource}` : ''}
            </div>
            {!preview.eligibility.eligible && (
              <p className="error" style={{ margin: '6px 0 0' }}>
                Publishing blocked: {preview.eligibility.summaryReason}
              </p>
            )}
          </div>
        )}
        <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{preview.content}</pre>
        {preview.chartError && <p className="muted">Chart preview unavailable: {preview.chartError}</p>}
        {preview.chartCandleProvider && <p className="muted">Candle provider: {preview.chartCandleProvider}</p>}
        {preview.chartDataUrl && <Image
          src={preview.chartDataUrl}
          alt="Signal chart preview"
          width={preview.chartWidth}
          height={preview.chartHeight}
          unoptimized
          style={{ maxWidth: '100%', height: 'auto' }}
        />}
        {!preview.chartDataUrl && !preview.chartError && <p className="muted">Chart attachment is disabled for this post.</p>}
        {preview.queueId && confirmPublishId === preview.queueId && (
          <div style={{ marginTop: 14, padding: 12, border: '1px solid rgba(255,255,255,0.2)', borderRadius: 8 }}>
            <p style={{ margin: '0 0 8px' }}>
              <strong>Publishing Mode:</strong> {settings?.publishing_mode ?? 'DRY_RUN'}{' '}
              {settings?.publishing_mode === 'DRY_RUN'
                ? '(Simulates publish locally and records DRY_RUN history — no Binance Square post created.)'
                : '(Will send this text and chart to live Binance Square right now.)'}
            </p>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="button"
                disabled={publishingId === preview.queueId || !csrf}
                onClick={() => void confirmPublishNow(preview.queueId!)}
              >
                {publishingId === preview.queueId
                  ? 'Publishing…'
                  : settings?.publishing_mode === 'DRY_RUN'
                    ? 'Confirm Publish Now (DRY RUN)'
                    : 'Confirm Publish Now (LIVE)'}
              </button>
              <button type="button" onClick={() => setConfirmPublishId(null)}>Cancel confirmation</button>
            </div>
          </div>
        )}
      </section>}

      <section className="card" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(170px,1fr))', gap: 12 }}>
        {[
          ['Posts published today', counters?.postsPublishedToday],
          ['Pending posts', counters?.pendingPosts],
          ['Scheduled posts', counters?.scheduledPosts],
          ['Failed posts', counters?.failedPosts],
          ['Remaining daily quota', counters?.remainingDailyQuota],
          ['Media uploads today', counters?.mediaUploadsToday],
          ['Unknown outcomes', counters?.unknownSubmissionOutcomes],
          ['Average latency (ms)', counters?.averagePublishingLatencyMs],
        ].map(([label, value]) => <div key={String(label)}><span className="mono muted">{label}</span><br/><strong>{String(value ?? 0)}</strong></div>)}
      </section>

      <section className="card" style={{ marginTop: 16 }} aria-label="Scheduler health summary">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
          <h2 style={{ margin: 0 }}>Worker &amp; Scheduler Health</h2>
          <span
            className="mono"
            style={{
              padding: '4px 10px',
              borderRadius: 999,
              fontWeight: 700,
              backgroundColor: scheduler?.workerOnline ? 'rgba(16, 185, 129, 0.2)' : 'rgba(239, 68, 68, 0.2)',
              color: scheduler?.workerOnline ? '#34d399' : '#f87171',
            }}
          >
            {scheduler?.workerOnline
              ? 'WORKER ONLINE'
              : scheduler?.workerStatus === 'DISABLED_BY_POLICY'
                ? 'DISABLED BY STAGING POLICY'
                : 'WORKER OFFLINE'}
          </span>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(210px,1fr))', gap: 12, marginTop: 12 }}>
          <div>
            <span className="mono muted">Last heartbeat</span><br/>
            <strong>{scheduler?.lastHeartbeat ? new Date(scheduler.lastHeartbeat).toLocaleString() : 'Never recorded'}</strong>
          </div>
          <div>
            <span className="mono muted">Last successful post</span><br/>
            <strong>{scheduler?.lastSuccessfulPost ? new Date(scheduler.lastSuccessfulPost).toLocaleString() : 'None yet'}</strong>
            {scheduler?.lastSuccessfulPostUrl && (
              <>
                <br/>
                <a href={scheduler.lastSuccessfulPostUrl} target="_blank" rel="noreferrer">View post #{scheduler.lastSuccessfulPostId ?? ''}</a>
              </>
            )}
          </div>
          <div>
            <span className="mono muted">Next publishing time</span><br/>
            <strong>{scheduler?.nextPublishAt ? new Date(scheduler.nextPublishAt).toLocaleString() : 'Waiting for eligible post'}</strong>
            {scheduler?.nextPublishAt && (
              <div className="mono muted">Countdown: {formatCountdown(scheduler.nextPublishAt, nowMs)}</div>
            )}
          </div>
          <div>
            <span className="mono muted">Posting interval limit</span><br/>
            <strong>{Math.round((scheduler?.minimumIntervalSeconds ?? settings?.minimum_interval_seconds ?? 1800) / 60)} min</strong>
            <div className="muted" style={{ fontSize: 12 }}>1 eligible post per interval</div>
          </div>
        </div>
        {scheduler?.exactFailureReason && (
          <p className="error" style={{ marginTop: 12, marginBottom: 0 }}>
            Exact failure reason: {scheduler.exactFailureReason}
          </p>
        )}
      </section>

      {settings && (
        <section className="stack" style={{ marginTop: 20 }}>
          <div className="card">
            <h2>Mode and Safety</h2>
            <label>Publishing mode{' '}
              <select value={settings.publishing_mode} onChange={(event) => update('publishing_mode', event.target.value as Settings['publishing_mode'])}>
                <option value="DRY_RUN">DRY RUN</option>
                <option value="MANUAL_APPROVAL">MANUAL APPROVAL</option>
                <option value="AUTOMATIC_PUBLIC_POSTING">AUTOMATIC PUBLIC POSTING</option>
              </select>
            </label>
            {checkbox('Master Auto Trigger', settings.master_auto_trigger, (value) => update('master_auto_trigger', value))}
            {checkbox('Emergency Stop (checked = stopped)', settings.emergency_stop, (value) => void setEmergencyStop(value))}
            <p className="muted">DRY RUN is default. Public posts require automatic mode, Auto Trigger, credentials, and a running worker.</p>
          </div>
          <div className="card">
            <h2>Signal Filters</h2>
            {checkbox('Standard strategy', settings.standard_enabled, (value) => update('standard_enabled', value))}
            {checkbox('High-Risk strategy', settings.high_risk_enabled, (value) => update('high_risk_enabled', value))}
            {checkbox('LONG', settings.long_enabled, (value) => update('long_enabled', value))}
            {checkbox('SHORT', settings.short_enabled, (value) => update('short_enabled', value))}
            <h3>Event toggles</h3>
            {EVENT_NAMES.map((name) => {
              const trailing = ['TRAILING_ACTIVATED', 'TRAILING_UPDATED', 'TRAILING_EXIT'].includes(name);
              return checkbox(
                trailing ? `${name} (disabled until source verification)` : name,
                trailing ? false : settings.event_toggles[name] ?? false,
                (value) => update('event_toggles', { ...settings.event_toggles, [name]: value }),
                trailing,
              );
            })}
          </div>
          <div className="card">
            <h2>Content and Hashtags</h2>
            {checkbox('Automatic cashtags', settings.automatic_cashtags, (value) => update('automatic_cashtags', value))}
            {checkbox('Custom hashtags', settings.custom_hashtags_enabled, (value) => update('custom_hashtags_enabled', value))}
            <label>Custom hashtags (space or comma separated)
              <input
                value={settings.custom_hashtags.join(' ')}
                onChange={(event) => update('custom_hashtags', event.target.value.split(/[,\s]+/).filter(Boolean))}
              />
            </label>
            <p className="muted">Current combined preview tags include #SmartExit, #ETHcryptohub and a validated symbol cashtag.</p>
          </div>
          <div className="card">
            <h2>Chart Settings</h2>
            {checkbox('Attach chart', settings.chart_attachment_enabled, (value) => update('chart_attachment_enabled', value))}
            {checkbox('Directional projection arrows', settings.arrows_enabled, (value) => update('arrows_enabled', value))}
            <label>Theme <select value={settings.chart_theme} onChange={(event) => update('chart_theme', event.target.value as Settings['chart_theme'])}><option value="dark">Dark</option><option value="light">Light</option></select></label>
            <label>Chart timeframe <select value={settings.chart_timeframe} onChange={(event) => update('chart_timeframe', event.target.value)}>{['1m','3m','5m','15m','1h','4h'].map((value) => <option key={value}>{value}</option>)}</select></label>
            <label>Candles <input type="number" min={20} max={300} value={settings.candle_count} onChange={(event) => update('candle_count', Number(event.target.value))}/></label>
            <label>Chart failure behavior <select value={settings.chart_failure_behavior} onChange={(event) => update('chart_failure_behavior', event.target.value as Settings['chart_failure_behavior'])}><option value="TEXT_ONLY">Text-only fallback</option><option value="HOLD_REVIEW">Hold for review</option></select></label>
            <label>Watermark text <input maxLength={64} value={settings.watermark_text} onChange={(event) => update('watermark_text', event.target.value)}/></label>
            <label>Image width <input type="number" min={540} max={2160} value={settings.image_width} onChange={(event) => update('image_width', Number(event.target.value))}/></label>
            <label>Image height <input type="number" min={540} max={2160} value={settings.image_height} onChange={(event) => update('image_height', Number(event.target.value))}/></label>
          </div>
          <div className="card">
            <h2>Limits &amp; Posting Interval</h2>
            <label>Daily post limit <input type="number" min={1} max={100} value={settings.daily_post_limit} onChange={(event) => update('daily_post_limit', Number(event.target.value))}/></label>
            <label>Daily media limit <input type="number" min={1} max={400} value={settings.daily_media_limit} onChange={(event) => update('daily_media_limit', Number(event.target.value))}/></label>
            <label>Final outcome reserve <input type="number" min={0} max={100} value={settings.reserve_final_outcomes} onChange={(event) => update('reserve_final_outcomes', Number(event.target.value))}/></label>
            <label>Maximum signal age (seconds) <input type="number" min={30} value={settings.maximum_signal_age_seconds} onChange={(event) => update('maximum_signal_age_seconds', Number(event.target.value))}/></label>
            <div style={{ marginTop: 12 }}>
              <span style={{ display: 'block', marginBottom: 6 }}>Posting interval (default 30 min · publishes 1 eligible post per interval, no burst)</span>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
                {INTERVAL_PRESETS.map((preset) => {
                  const selected = settings.minimum_interval_seconds === preset.seconds;
                  return (
                    <button
                      key={preset.label}
                      type="button"
                      className={selected ? 'button' : 'button-secondary'}
                      onClick={() => update('minimum_interval_seconds', preset.seconds)}
                    >
                      {preset.label}
                    </button>
                  );
                })}
              </div>
              <label>
                Custom interval (minutes){' '}
                <input
                  type="number"
                  min={1}
                  max={1440}
                  value={Math.max(1, Math.round(settings.minimum_interval_seconds / 60))}
                  onChange={(event) => {
                    const mins = Math.max(1, Math.min(1440, Number(event.target.value) || 30));
                    update('minimum_interval_seconds', mins * 60);
                  }}
                />
              </label>
            </div>
          </div>
          <div className="card">
            <h2>Publishing schedule</h2>
            {checkbox('Restrict publishing to selected hours', settings.publishing_schedule.enabled, (value) => update(
              'publishing_schedule',
              { ...settings.publishing_schedule, enabled: value },
            ))}
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>
              {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((day, index) => (
                <label key={day}>
                  <input
                    type="checkbox"
                    checked={settings.publishing_schedule.daysOfWeek.includes(index)}
                    onChange={(event) => update('publishing_schedule', {
                      ...settings.publishing_schedule,
                      daysOfWeek: event.target.checked
                        ? [...settings.publishing_schedule.daysOfWeek, index].sort((a, b) => a - b)
                        : settings.publishing_schedule.daysOfWeek.filter((value) => value !== index),
                    })}
                  /> {day}
                </label>
              ))}
            </div>
            <label>IANA time zone <input
              value={settings.publishing_schedule.timeZone}
              onChange={(event) => update('publishing_schedule', { ...settings.publishing_schedule, timeZone: event.target.value })}
              placeholder="UTC or Australia/Sydney"
            /></label>
            <label>Start hour (selected time zone) <input type="number" min={0} max={23} value={settings.publishing_schedule.startHour} onChange={(event) => update('publishing_schedule', { ...settings.publishing_schedule, startHour: Number(event.target.value) })}/></label>
            <label>End hour (selected time zone, exclusive) <input type="number" min={1} max={24} value={settings.publishing_schedule.endHour} onChange={(event) => update('publishing_schedule', { ...settings.publishing_schedule, endHour: Number(event.target.value) })}/></label>
            <p className="muted">Disabled means 24/7. Jobs outside the selected window are deferred; dry runs and manual previews remain available.</p>
          </div>
          <div className="card">
            <h2>Owner notifications</h2>
            {checkbox('Successful publishing', settings.notification_preferences.publish_succeeded, (value) => update(
              'notification_preferences',
              { ...settings.notification_preferences, publish_succeeded: value },
            ))}
            {checkbox('Publishing failures and unknown outcomes', settings.notification_preferences.publish_failed, (value) => update(
              'notification_preferences',
              { ...settings.notification_preferences, publish_failed: value },
            ))}
            {checkbox('Quota exhaustion', settings.notification_preferences.quota_exhausted, (value) => update(
              'notification_preferences',
              { ...settings.notification_preferences, quota_exhausted: value },
            ))}
            {checkbox('Worker failures', settings.notification_preferences.worker_failed, (value) => update(
              'notification_preferences',
              { ...settings.notification_preferences, worker_failed: value },
            ))}
            <p className="muted">Events are stored for Admin review; no email, push, or external notification is sent.</p>
          </div>
          <div className="card">
            <h2>Templates and scoped hashtags</h2>
            <label>Event templates and strategy/event hashtag overrides (JSON)
              <textarea
                rows={14}
                spellCheck={false}
                value={templatesJson}
                onChange={(event) => setTemplatesJson(event.target.value)}
                style={{ display: 'block', width: '100%', fontFamily: 'monospace' }}
              />
            </label>
            <p className="muted">
              Optional JSON keys: eventTemplates, strategyHashtags, eventHashtags. Template tokens include
              {' {{symbol}}, {{pair}}, {{side}}, {{direction}}, {{entryPrice}}, {{tp1}}, {{tp2}}, {{tp3}}, {{stopLoss}}, {{strategy}}, {{timeframe}}, {{signalId}}, {{eventType}}, {{qualityScore}}, {{riskReward}}, {{technicalSummary}}, {{environment}}.'}
              Safety disclosures, built-in tags, and the automatic cashtag are appended by the publisher.
            </p>
          </div>
          <div className="card">
            <h2>Square API key</h2>
            <p>Saved: <strong>{credential.maskedKey}</strong></p>
            <input type="password" autoComplete="new-password" value={apiKey} onChange={(event) => setApiKey(event.target.value)} placeholder="Enter key securely in this Admin form"/>
            <button type="button" disabled={!apiKey || !csrf} onClick={() => void saveCredential()}>Save / replace key</button>
            {credential.configured && <button type="button" disabled={!csrf} onClick={() => void removeCredential()}>Remove saved key</button>}
            <p className="muted">No non-mutating API connectivity check is documented. Configuration status is not proof of posting access.</p>
          </div>
          <button type="button" className="button" onClick={() => void saveSettings()}>Save &amp; Apply</button>
        </section>
      )}

      <section className="card" style={{ marginTop: 20 }}>
        <h2>Worker status history</h2>
        {overview?.workers.map((worker, index) => (
          <p key={`${worker.last_seen_at}-${index}`}>
            {worker.worker_id ? `${worker.worker_id} · ` : ''}{worker.status} · last heartbeat {new Date(worker.last_seen_at).toLocaleString()} {worker.last_error ? `· ${worker.last_error}` : ''}
          </p>
        ))}
        {!overview?.workers.length && <p className="muted">No worker heartbeat recorded.</p>}
      </section>

      <section className="card" style={{ marginTop: 20 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
          <h2>Owner notification history</h2>
          <button type="button" onClick={() => void refreshNotifications()}>Refresh</button>
        </div>
        {!notifications.length && <p className="muted">No notification events recorded.</p>}
        {notifications.map((item) => (
          <p key={item.id}>
            {item.event_type} · {item.details.symbol ?? 'Worker'} {item.details.publicSignalId ?? ''}
            {item.details.errorCode ? ` · ${item.details.errorCode}` : ''}
            {' · '}{new Date(item.created_at).toLocaleString()}
          </p>
        ))}
      </section>

      <section className="card" style={{ marginTop: 20 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12, marginBottom: 12 }}>
          <h2 style={{ margin: 0 }}>Publishing queue</h2>
          <label>
            Filter status{' '}
            <select
              value={queueStatusFilter}
              onChange={(event) => {
                setQueueStatusFilter(event.target.value);
                setQueuePage(1);
              }}
            >
              <option value="">All statuses</option>
              {['PENDING','SCHEDULED','AWAITING_APPROVAL','RETRY_SCHEDULED','PROCESSING','QUOTA_HOLD','FAILED','STALE','CANCELLED','DRY_RUN','PUBLISHED','UNKNOWN_SUBMISSION_OUTCOME'].map((s) => (
                <option key={s} value={s}>{s}</option>
              ))}
            </select>
          </label>
        </div>

        {editingId && (
          <div className="card" style={{ marginBottom: 16 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h3 style={{ margin: 0 }}>Edit Post Content · Queue #{editingId}</h3>
              <button type="button" onClick={() => { setEditingId(null); setEditingContent(''); }}>Close editor</button>
            </div>
            <textarea
              rows={7}
              maxLength={2000}
              value={editingContent}
              onChange={(event) => setEditingContent(event.target.value)}
              style={{ display: 'block', width: '100%', marginTop: 8, fontFamily: 'inherit' }}
            />
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 8 }}>
              <span className="mono muted">{editingContent.length} / 2000 characters</span>
              <button type="button" className="button" disabled={savingEdit || !editingContent.trim() || !csrf} onClick={() => void saveEdit()}>
                {savingEdit ? 'Saving…' : 'Save edited text'}
              </button>
            </div>
          </div>
        )}

        {schedulingId && (
          <div className="card" style={{ marginBottom: 16 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h3 style={{ margin: 0 }}>Schedule Post · Queue #{schedulingId}</h3>
              <button type="button" onClick={() => setSchedulingId(null)}>Close</button>
            </div>
            <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginTop: 8 }}>
              <label>
                Publish at{' '}
                <input
                  type="datetime-local"
                  value={scheduleValue}
                  onChange={(event) => setScheduleValue(event.target.value)}
                />
              </label>
              <button type="button" className="button" disabled={!scheduleValue || !csrf} onClick={() => void saveSchedule(schedulingId)}>
                Confirm Schedule
              </button>
            </div>
            <p className="muted" style={{ marginBottom: 0 }}>Persists across restarts; signal freshness is revalidated before publishing.</p>
          </div>
        )}

        <div style={{ overflowX: 'auto' }}><table className="scan-table"><thead><tr><th>Signal</th><th>Event</th><th>Status</th><th>Schedule / Next Try</th><th>Content</th><th>Actions</th></tr></thead><tbody>
          {queue.map((item) => {
            const targetTime = item.scheduled_for ?? item.next_attempt_at;
            const isTerminalOrActive = ['PUBLISHED', 'PROCESSING', 'UNKNOWN_SUBMISSION_OUTCOME'].includes(item.status);
            return (
              <tr key={item.id}>
                <td>
                  {item.symbol} {item.side}<br/>
                  <span className="mono muted">{item.payload?.publicSignalId ?? `#${item.id}`}</span>
                  {item.signal_status && <div className="muted" style={{ fontSize: 12 }}>Signal: {item.signal_status}</div>}
                  {(item.decision_status || item.quality_score !== null && item.quality_score !== undefined) && (
                    <div className="mono muted" style={{ fontSize: 12 }}>
                      Quality: {item.decision_status ?? 'PENDING'}
                      {item.quality_score !== null && item.quality_score !== undefined ? ` (${Math.round(item.quality_score)}/100)` : ''}
                      {item.risk_reward ? ` · R:R 1:${Number(item.risk_reward).toFixed(2)}` : ''}
                      {item.ai_verdict ? ` · AI ${item.ai_verdict}` : ''}
                    </div>
                  )}
                </td>
                <td>{item.event_type}</td>
                <td>
                  <strong>{item.status}</strong>
                  {item.custom_content_edited && <div className="mono muted">Edited</div>}
                  {item.error_reason && <div className="muted" style={{ fontSize: 12 }}>{item.error_reason}</div>}
                </td>
                <td>
                  {item.scheduled_for ? (
                    <>
                      <div className="mono">Scheduled: {new Date(item.scheduled_for).toLocaleString()}</div>
                      <div className="mono muted">In: {formatCountdown(item.scheduled_for, nowMs)}</div>
                    </>
                  ) : targetTime && ['PENDING', 'RETRY_SCHEDULED', 'AWAITING_APPROVAL'].includes(item.status) ? (
                    <>
                      <div className="mono">{new Date(targetTime).toLocaleString()}</div>
                      <div className="mono muted">{formatCountdown(targetTime, nowMs)}</div>
                    </>
                  ) : (
                    <span className="muted">—</span>
                  )}
                </td>
                <td style={{ maxWidth: 280, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{item.content ?? <span className="muted">(Rendered on publish / preview)</span>}</td>
                <td>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                    <button type="button" disabled={previewLoading === item.id} onClick={() => void showPreview(item.id)}>
                      {previewLoading === item.id ? 'Generating…' : 'Preview'}
                    </button>
                    {!isTerminalOrActive && (
                      <>
                        <button type="button" onClick={() => void openEditor(item)}>Edit</button>
                        <button type="button" disabled={publishingId === item.id || previewLoading === item.id} onClick={() => void showPreview(item.id, true)}>
                          {publishingId === item.id ? 'Publishing…' : 'Publish Now'}
                        </button>
                        <button type="button" onClick={() => openScheduler(item)}>Schedule</button>
                      </>
                    )}
                    {item.status === 'AWAITING_APPROVAL' && <button type="button" onClick={() => void approve(item.id)}>Approve</button>}
                    {['FAILED', 'QUOTA_HOLD', 'STALE'].includes(item.status) && <button type="button" onClick={() => void retry(item.id)}>Retry</button>}
                    {!isTerminalOrActive && item.status !== 'CANCELLED' && (
                      confirmCancelId === item.id ? (
                        <>
                          <button type="button" onClick={() => void cancelPost(item.id)}>Confirm Cancel</button>
                          <button type="button" onClick={() => setConfirmCancelId(null)}>Keep</button>
                        </>
                      ) : (
                        <button type="button" onClick={() => setConfirmCancelId(item.id)}>Cancel</button>
                      )
                    )}
                    {item.chart_url && <a href={item.chart_url} target="_blank" rel="noreferrer">Published chart</a>}
                    {!item.chart_url && item.chart_asset_id && <a href={`/api/admin/square/chart-preview?id=${item.chart_asset_id}`} target="_blank" rel="noreferrer">Preview chart</a>}
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody></table></div>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 10 }}>
          <span>Showing {queue.length ? (queuePage - 1) * 15 + 1 : 0}–{Math.min(queuePage * 15, queueTotal)} of {queueTotal}</span>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" disabled={queuePage <= 1} onClick={() => setQueuePage(queuePage - 1)}>Previous</button>
            <button type="button" disabled={queuePage * 15 >= queueTotal} onClick={() => setQueuePage(queuePage + 1)}>Next</button>
          </div>
        </div>
      </section>
      <section className="card" style={{ marginTop: 20 }}>
        <h2>Post history</h2>
        <form className="card" onSubmit={(event) => {
          event.preventDefault();
          setAppliedHistoryFilters(historyFilters);
          setHistoryPage(1);
        }}>
          <label>Status <select value={historyFilters.status} onChange={(event) => setHistoryFilters({ ...historyFilters, status: event.target.value })}>
            <option value="">All statuses</option>
            {['PUBLISHED','DRY_RUN','FAILED','RETRY_SCHEDULED','QUOTA_HOLD','STALE','CANCELLED','UNKNOWN_SUBMISSION_OUTCOME'].map((value) => <option key={value}>{value}</option>)}
          </select></label>
          <label>Symbol <input value={historyFilters.symbol} onChange={(event) => setHistoryFilters({ ...historyFilters, symbol: event.target.value })}/></label>
          <label>Strategy <select value={historyFilters.strategy} onChange={(event) => setHistoryFilters({ ...historyFilters, strategy: event.target.value })}>
            <option value="">All strategies</option><option value="STANDARD">Standard</option><option value="HIGH_RISK">High-Risk</option>
          </select></label>
          <label>Event <select value={historyFilters.event} onChange={(event) => setHistoryFilters({ ...historyFilters, event: event.target.value })}>
            <option value="">All events</option>{EVENT_NAMES.map((value) => <option key={value}>{value}</option>)}
          </select></label>
          <label>From <input type="date" value={historyFilters.from} onChange={(event) => setHistoryFilters({ ...historyFilters, from: event.target.value })}/></label>
          <label>To <input type="date" value={historyFilters.to} onChange={(event) => setHistoryFilters({ ...historyFilters, to: event.target.value })}/></label>
          <button type="submit">Apply filters</button>
        </form>
        <p><a className="button-secondary" href={`/api/admin/square/export${historyExportQuery ? `?${historyExportQuery}` : ''}`}>Export all matching CSV</a></p>
        <div style={{ overflowX: 'auto' }}><table className="scan-table"><thead><tr><th>Symbol</th><th>Event</th><th>Status</th><th>Latency</th><th>Post</th></tr></thead><tbody>
          {history.map((item) => <tr key={item.id}><td>{item.symbol} {item.side}</td><td>{item.event_type}</td><td>{item.status}</td><td>{String((item as QueueItem & { latency_ms?: number }).latency_ms ?? '')}</td><td>
            {item.public_url && <a href={item.public_url} target="_blank" rel="noreferrer">Open post</a>}
            {!item.public_url && item.post_id}
            {item.chart_url && <a href={item.chart_url} target="_blank" rel="noreferrer"> · Chart</a>}
          </td></tr>)}
        </tbody></table></div>
        <p>Showing {history.length ? (historyPage - 1) * 10 + 1 : 0}–{Math.min(historyPage * 10, historyTotal)} of {historyTotal}</p>
        <button type="button" disabled={historyPage <= 1} onClick={() => setHistoryPage(historyPage - 1)}>Previous</button>
        <button type="button" disabled={historyPage * 10 >= historyTotal} onClick={() => setHistoryPage(historyPage + 1)}>Next</button>
      </section>
    </main>
  );
}
