'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import type { ConfigItemStatus, ConfigurationWizardStatus } from '../api/admin/configuration-wizard/route';

const REMIND_STORAGE_KEY = 'smartexit_admin_wizard_remind_until';
const REMIND_COOLDOWN_MS = 24 * 60 * 60 * 1000;

type WizardTab = 'binance' | 'email' | 'ai';

function statusLabel(status: ConfigItemStatus): string {
  return status.replaceAll('_', ' ');
}

function statusClass(status: ConfigItemStatus): string {
  if (status === 'CONFIGURED') return 'is-ok';
  if (status === 'OPTIONAL') return 'is-optional';
  if (status === 'VERIFICATION_REQUIRED') return 'is-warning';
  return 'is-error';
}

export function AdminConfigurationWizard() {
  const [status, setStatus] = useState<ConfigurationWizardStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [modalOpen, setModalOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<WizardTab>('binance');
  const [bannerDismissed, setBannerDismissed] = useState(true);
  const [verifying, setVerifying] = useState(false);
  const [testingEmail, setTestingEmail] = useState(false);
  const [actionMessage, setActionMessage] = useState('');
  const [actionError, setActionError] = useState('');

  const loadStatus = useCallback(async () => {
    setError('');
    try {
      const response = await fetch('/api/admin/configuration-wizard', { cache: 'no-store' });
      const text = await response.text();
      let body: { data?: ConfigurationWizardStatus; error?: string } = {};
      try {
        body = JSON.parse(text) as { data?: ConfigurationWizardStatus; error?: string };
      } catch {
        throw new Error(`Configuration wizard returned a non-JSON response (HTTP ${response.status}).`);
      }
      if (!response.ok || !body.data) {
        throw new Error(body.error ?? 'Configuration status could not be loaded.');
      }
      setStatus(body.data);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Configuration status could not be loaded.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadStatus();
      try {
        const raw = window.localStorage.getItem(REMIND_STORAGE_KEY);
        const until = raw ? Number(raw) : 0;
        setBannerDismissed(Number.isFinite(until) && until > Date.now());
      } catch {
        setBannerDismissed(false);
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [loadStatus]);

  useEffect(() => {
    if (!modalOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setModalOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [modalOpen]);

  function openWizard(tab: WizardTab) {
    setActiveTab(tab);
    setActionMessage('');
    setActionError('');
    setModalOpen(true);
  }

  function remindLater() {
    try {
      window.localStorage.setItem(REMIND_STORAGE_KEY, String(Date.now() + REMIND_COOLDOWN_MS));
    } catch {
      // Ignore storage restrictions
    }
    setBannerDismissed(true);
  }

  async function getCsrfToken(): Promise<string> {
    const res = await fetch('/api/csrf', { cache: 'no-store' });
    const body = (await res.json()) as { data?: { csrfToken?: string } };
    return body.data?.csrfToken ?? '';
  }

  async function verifyBinanceConfig() {
    setVerifying(true);
    setActionMessage('');
    setActionError('');
    try {
      const csrf = await getCsrfToken();
      const response = await fetch('/api/admin/configuration-wizard', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
        },
        body: JSON.stringify({ action: 'verify_binance' }),
      });
      const body = (await response.json()) as { data?: ConfigurationWizardStatus; error?: string };
      if (!response.ok || !body.data) {
        throw new Error(body.error ?? 'Verification failed.');
      }
      setStatus(body.data);
      setActionMessage(
        body.data.binanceEncryption.status === 'CONFIGURED'
          ? 'BINANCE_CREDENTIALS_KEY verified on the Staging Worker. You can now store Demo API credentials on /binance.'
          : body.data.binanceEncryption.detail,
      );
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : 'Verification failed.');
    } finally {
      setVerifying(false);
    }
  }

  async function sendTestEmail() {
    setTestingEmail(true);
    setActionMessage('');
    setActionError('');
    try {
      const csrf = await getCsrfToken();
      const response = await fetch('/api/admin/configuration-wizard', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
        },
        body: JSON.stringify({ action: 'test_email' }),
      });
      const body = (await response.json()) as { ok?: boolean; message?: string; error?: string };
      if (!response.ok || !body.ok) {
        throw new Error(body.error ?? 'Test email failed.');
      }
      setActionMessage(body.message ?? 'Test email sent.');
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : 'Test email failed.');
    } finally {
      setTestingEmail(false);
    }
  }

  const binanceIncomplete =
    status !== null &&
    (status.binanceEncryption.status !== 'CONFIGURED' ||
      status.binanceDemoCredentials.status !== 'CONFIGURED');
  const emailNotConfigured = status !== null && status.emailDelivery.status !== 'CONFIGURED';
  const showNotification = !bannerDismissed && (binanceIncomplete || emailNotConfigured);

  return (
    <>
      {showNotification && (
        <aside className="wizard-banner" role="status" aria-live="polite">
          <div className="wizard-banner-copy">
            <strong>
              {binanceIncomplete
                ? 'Binance Demo setup is incomplete.'
                : 'Email delivery is not configured.'}
            </strong>
            <p className="muted">
              {binanceIncomplete
                ? 'Configure the encryption secret and Demo API credentials to enable read-only account verification.'
                : 'Add Gmail App Password or Resend credentials if email notifications are required.'}
            </p>
          </div>
          <div className="wizard-banner-actions">
            <button
              type="button"
              className="button"
              onClick={() => openWizard(binanceIncomplete ? 'binance' : 'email')}
            >
              Configure Now
            </button>
            <button type="button" className="button-secondary" onClick={remindLater}>
              Remind Me Later
            </button>
          </div>
        </aside>
      )}

      <section className="card stack wizard-card" id="configuration-wizard">
        <div className="wizard-header">
          <div>
            <p className="mono">ADMIN · SECURE CONFIGURATION WIZARD</p>
            <h2>Staging Environment Setup</h2>
            <p className="muted">
              Guided, read-only status checks for server-side secrets. Secret values are never stored in the browser or returned by APIs.
            </p>
          </div>
          <div className="wizard-header-actions">
            {status && (
              <span
                className={`wizard-badge ${
                  status.overallStatus === 'COMPLETE' ? 'is-ok' : 'is-warning'
                }`}
              >
                SETUP {status.overallStatus}
              </span>
            )}
            <button
              type="button"
              className="button"
              onClick={() => openWizard(binanceIncomplete ? 'binance' : 'email')}
            >
              Configure Now
            </button>
          </div>
        </div>

        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        {loading && !status && <p className="muted">Checking configuration status…</p>}

        {status && (
          <div className="wizard-status-grid">
            <article className="wizard-status-item">
              <div className="wizard-item-top">
                <strong>Binance encryption configuration</strong>
                <span className={`wizard-badge ${statusClass(status.binanceEncryption.status)}`}>
                  {statusLabel(status.binanceEncryption.status)}
                </span>
              </div>
              <p className="muted">{status.binanceEncryption.detail}</p>
            </article>

            <article className="wizard-status-item">
              <div className="wizard-item-top">
                <strong>Binance Demo API credentials</strong>
                <span className={`wizard-badge ${statusClass(status.binanceDemoCredentials.status)}`}>
                  {statusLabel(status.binanceDemoCredentials.status)}
                </span>
              </div>
              <p className="muted">{status.binanceDemoCredentials.detail}</p>
            </article>

            <article className="wizard-status-item">
              <div className="wizard-item-top">
                <strong>Email delivery configuration</strong>
                <span className={`wizard-badge ${statusClass(status.emailDelivery.status)}`}>
                  {statusLabel(status.emailDelivery.status)}
                </span>
              </div>
              <p className="muted">{status.emailDelivery.detail}</p>
            </article>

            <article className="wizard-status-item">
              <div className="wizard-item-top">
                <strong>AI configuration</strong>
                <span className={`wizard-badge ${statusClass(status.aiConfiguration.status)}`}>
                  {statusLabel(status.aiConfiguration.status)}
                </span>
              </div>
              <p className="muted">{status.aiConfiguration.detail}</p>
            </article>
          </div>
        )}
      </section>

      {modalOpen && (
        <div
          className="wizard-modal-backdrop"
          role="presentation"
          onClick={(event) => {
            if (event.target === event.currentTarget) setModalOpen(false);
          }}
        >
          <div
            className="wizard-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="wizard-modal-title"
          >
            <div className="wizard-modal-header">
              <div>
                <p className="mono">CLOUDFLARE STAGING · GUIDED SETUP</p>
                <h2 id="wizard-modal-title">Secure Configuration Wizard</h2>
              </div>
              <button
                type="button"
                className="button-secondary"
                onClick={() => setModalOpen(false)}
                aria-label="Close setup wizard"
              >
                Close
              </button>
            </div>

            <div className="wizard-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'binance'}
                className={activeTab === 'binance' ? 'button' : 'button-secondary'}
                onClick={() => {
                  setActiveTab('binance');
                  setActionMessage('');
                  setActionError('');
                }}
              >
                Binance Demo
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'email'}
                className={activeTab === 'email' ? 'button' : 'button-secondary'}
                onClick={() => {
                  setActiveTab('email');
                  setActionMessage('');
                  setActionError('');
                }}
              >
                Email Delivery
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'ai'}
                className={activeTab === 'ai' ? 'button' : 'button-secondary'}
                onClick={() => {
                  setActiveTab('ai');
                  setActionMessage('');
                  setActionError('');
                }}
              >
                AI Gateway
              </button>
            </div>

            {actionMessage && (
              <p className="success" role="status">
                {actionMessage}
              </p>
            )}
            {actionError && (
              <p className="error" role="alert">
                {actionError}
              </p>
            )}

            {activeTab === 'binance' && (
              <div className="wizard-step-list">
                <div className="wizard-step">
                  <h3>Step 1 — Add Server-Side Encryption Secret</h3>
                  <p>
                    <code>BINANCE_CREDENTIALS_KEY</code> is a server-side AES-256-GCM encryption secret. It is never stored in the browser or accepted via application APIs.
                  </p>
                  <div className="wizard-instructions">
                    <p>
                      <strong>Where to enter it:</strong>
                      <br />
                      Cloudflare Dashboard → Workers &amp; Pages →{' '}
                      <code>smartexit-cloudflare-staging</code> → Settings → Variables and Secrets → Add Secret
                    </p>
                    <p>
                      <strong>Name:</strong> <code>BINANCE_CREDENTIALS_KEY</code>
                      <br />
                      <strong>Value:</strong> Existing compatible 64-character hexadecimal encryption key
                    </p>
                  </div>
                  <p className="error">
                    Warning: Never generate a random replacement key if encrypted credentials already exist — an incorrect key makes existing encrypted credentials unreadable.
                  </p>
                </div>

                <div className="wizard-step">
                  <h3>Step 2 — Verify Server-Side Configuration</h3>
                  <p className="muted">
                    After saving the secret in Cloudflare, click below to run a read-only server-side check.
                  </p>
                  <div className="wizard-step-actions">
                    <button
                      type="button"
                      className="button"
                      disabled={verifying}
                      onClick={() => void verifyBinanceConfig()}
                    >
                      {verifying ? 'Verifying…' : 'Verify Configuration'}
                    </button>
                    {status && (
                      <span className={`wizard-badge ${statusClass(status.binanceEncryption.status)}`}>
                        {statusLabel(status.binanceEncryption.status)}
                      </span>
                    )}
                  </div>
                </div>

                <div className="wizard-step">
                  <h3>Step 3 — Enter Binance Demo API Credentials</h3>
                  <p className="muted">
                    Once encryption is <strong>CONFIGURED</strong>, enter your Binance Demo API Key and Secret on the Binance Exchange Credentials page. Credentials are encrypted server-side; Demo order dispatch remains disabled.
                  </p>
                  <div className="wizard-step-actions">
                    <Link
                      href="/binance"
                      className={
                        status?.binanceEncryption.status === 'CONFIGURED'
                          ? 'button'
                          : 'button-secondary'
                      }
                    >
                      Open /binance Demo Credentials
                    </Link>
                  </div>
                </div>
              </div>
            )}

            {activeTab === 'email' && (
              <div className="wizard-step-list">
                <div className="wizard-step">
                  <h3>Gmail Setup (Recommended) or Optional Resend</h3>
                  <p>
                    Your Gmail address goes into <code>GMAIL_USER</code>, and your 16-character Google App Password goes into <code>GMAIL_APP_PASSWORD</code>. <strong>Do not use your normal Gmail login password.</strong>
                  </p>
                  <div className="wizard-instructions">
                    <p>
                      <strong>Where to enter them:</strong>
                      <br />
                      Cloudflare Dashboard → Workers &amp; Pages →{' '}
                      <code>smartexit-cloudflare-staging</code> → Settings → Variables and Secrets → Add Secret
                    </p>
                    <p>
                      <strong>Gmail Secrets:</strong> <code>GMAIL_USER</code> and{' '}
                      <code>GMAIL_APP_PASSWORD</code> (SMTP port:{' '}
                      <code>{status?.emailDelivery.smtpPort ?? '587'}</code>)
                      <br />
                      <strong>Resend HTTPS Secrets (Recommended for Cloudflare Workers):</strong>{' '}
                      <code>RESEND_API_KEY</code> and <code>MAIL_FROM</code>
                    </p>
                    <p className="muted" style={{ marginTop: 6 }}>
                      Note: Cloudflare Workers may reject raw SMTP sockets (<code>ESOCKET</code> on ports 587/465). Adding <code>RESEND_API_KEY</code> + <code>MAIL_FROM</code> enables HTTPS email delivery.
                    </p>
                  </div>
                </div>

                <div className="wizard-step">
                  <h3>Verify &amp; Send Safe Test Email</h3>
                  <p className="muted">
                    {status?.emailDelivery.detail ?? 'Check current email configuration status.'}
                  </p>
                  <div className="wizard-step-actions">
                    <button
                      type="button"
                      className="button-secondary"
                      onClick={() => void loadStatus()}
                    >
                      Refresh Email Status
                    </button>
                    <button
                      type="button"
                      className="button"
                      disabled={
                        testingEmail || status?.emailDelivery.status !== 'CONFIGURED'
                      }
                      onClick={() => void sendTestEmail()}
                    >
                      {testingEmail ? 'Sending…' : 'Send Test Email'}
                    </button>
                  </div>
                </div>
              </div>
            )}

            {activeTab === 'ai' && (
              <div className="wizard-step-list">
                <div className="wizard-step">
                  <h3>AI Hub Gateway Status</h3>
                  <p>{status?.aiConfiguration.detail ?? 'Checking AI Gateway status…'}</p>
                  <p className="muted">
                    Paid external AI calls remain disabled (<code>SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED=false</code>, daily paid budget <code>$0</code>).
                  </p>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
}
