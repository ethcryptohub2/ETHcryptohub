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
  error_reason: string | null;
  chart_url?: string | null;
  chart_asset_id?: string | null;
  payload: { publicSignalId?: string };
};

type Overview = {
  settings: Settings;
  workers: Array<{ status: string; last_seen_at: string; last_error: string | null }>;
  counters: Record<string, number | string | null>;
};

const EVENT_NAMES = [
  'ENTRY_READY','ENTRY_TRIGGERED','TP1_HIT','TP2_HIT','TP3_HIT','SL_HIT',
  'TRAILING_ACTIVATED','TRAILING_UPDATED','TRAILING_EXIT','SIGNAL_EXPIRED','SIGNAL_CANCELLED',
];

type PostPreview = {
  content: string;
  chartDataUrl: string | null;
  chartError?: string | null;
  chartWidth: number;
  chartHeight: number;
};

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

  const load = useCallback(async () => {
    const historyParams = historyFilterParams(appliedHistoryFilters);
    historyParams.set('page', String(historyPage));
    historyParams.set('pageSize', '10');
    const [healthResponse, settingsResponse, queueResponse, historyResponse, credentialResponse, notificationResponse] = await Promise.all([
      fetch('/api/admin/square/health', { cache: 'no-store' }),
      fetch('/api/admin/square/settings', { cache: 'no-store' }),
      fetch('/api/admin/square/queue?page=1&pageSize=10', { cache: 'no-store' }),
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
    setHistory(historyBody.items ?? []);
    setHistoryTotal(historyBody.total ?? 0);
    setNotifications(notificationBody.events ?? []);
    setCredential(credentialBody);
  }, [appliedHistoryFilters, historyPage]);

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

  async function showPreview(queueId: string) {
    setError('');
    setPreviewLoading(queueId);
    try {
      const response = await fetch(`/api/admin/square/preview?id=${encodeURIComponent(queueId)}`, { cache: 'no-store' });
      const body = await response.json() as PostPreview & { error?: string };
      if (!response.ok) throw new Error(body.error ?? 'Post preview could not be generated.');
      setPreview(body);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Post preview could not be generated.');
    } finally {
      setPreviewLoading(null);
    }
  }

  const counters = overview?.counters;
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
      {preview && <section className="card" aria-label="Post preview">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <h2>Preview only · no public post created</h2>
          <button type="button" onClick={() => setPreview(null)}>Close preview</button>
        </div>
        <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{preview.content}</pre>
        {preview.chartError && <p className="muted">Chart preview unavailable: {preview.chartError}</p>}
        {preview.chartDataUrl && <Image
          src={preview.chartDataUrl}
          alt="Signal chart preview"
          width={preview.chartWidth}
          height={preview.chartHeight}
          unoptimized
          style={{ maxWidth: '100%', height: 'auto' }}
        />}
        {!preview.chartDataUrl && !preview.chartError && <p className="muted">Chart attachment is disabled for this post.</p>}
      </section>}

      <section className="card" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(170px,1fr))', gap: 12 }}>
        {[
          ['Posts published today', counters?.postsPublishedToday],
          ['Pending posts', counters?.pendingPosts],
          ['Failed posts', counters?.failedPosts],
          ['Remaining daily quota', counters?.remainingDailyQuota],
          ['Media uploads today', counters?.mediaUploadsToday],
          ['Unknown outcomes', counters?.unknownSubmissionOutcomes],
          ['Average latency (ms)', counters?.averagePublishingLatencyMs],
        ].map(([label, value]) => <div key={String(label)}><span className="mono muted">{label}</span><br/><strong>{String(value ?? 0)}</strong></div>)}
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
            <h2>Limits</h2>
            <label>Daily post limit <input type="number" min={1} max={100} value={settings.daily_post_limit} onChange={(event) => update('daily_post_limit', Number(event.target.value))}/></label>
            <label>Daily media limit <input type="number" min={1} max={400} value={settings.daily_media_limit} onChange={(event) => update('daily_media_limit', Number(event.target.value))}/></label>
            <label>Final outcome reserve <input type="number" min={0} max={100} value={settings.reserve_final_outcomes} onChange={(event) => update('reserve_final_outcomes', Number(event.target.value))}/></label>
            <label>Maximum signal age (seconds) <input type="number" min={30} value={settings.maximum_signal_age_seconds} onChange={(event) => update('maximum_signal_age_seconds', Number(event.target.value))}/></label>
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
              {' {{symbol}}, {{side}}, {{direction}}, {{entryPrice}}, {{tp1}}, {{tp2}}, {{tp3}}, {{stopLoss}}, {{strategy}}, {{timeframe}}, {{signalId}}, {{eventType}}.'}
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
        <h2>Worker status</h2>
        {overview?.workers.map((worker, index) => <p key={`${worker.last_seen_at}-${index}`}>{worker.status} · last heartbeat {worker.last_seen_at} {worker.last_error ? `· ${worker.last_error}` : ''}</p>)}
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
        <h2>Publishing queue</h2>
        <div style={{ overflowX: 'auto' }}><table className="scan-table"><thead><tr><th>Signal</th><th>Event</th><th>Mode status</th><th>Content</th><th>Actions</th></tr></thead><tbody>
          {queue.map((item) => <tr key={item.id}><td>{item.symbol} {item.side}<br/>{item.payload?.publicSignalId}</td><td>{item.event_type}</td><td>{item.status}<br/>{item.error_reason}</td><td>{item.content}</td><td>
            <button type="button" disabled={previewLoading === item.id} onClick={() => void showPreview(item.id)}>
              {previewLoading === item.id ? 'Generating…' : 'Preview post'}
            </button>
            {item.status === 'AWAITING_APPROVAL' && <button onClick={() => void approve(item.id)}>Approve</button>}
            {['FAILED','QUOTA_HOLD','STALE'].includes(item.status) && <button onClick={() => void retry(item.id)}>Retry</button>}
            {item.chart_url && <a href={item.chart_url} target="_blank" rel="noreferrer">Published chart</a>}
            {!item.chart_url && item.chart_asset_id && <a href={`/api/admin/square/chart-preview?id=${item.chart_asset_id}`} target="_blank" rel="noreferrer">Preview chart</a>}
          </td></tr>)}
        </tbody></table></div>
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
