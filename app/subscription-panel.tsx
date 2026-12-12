'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { signalRemainingMs } from '../lib/signal-countdown';

type Plan = { id: string; plan_key: string; plan_name: string; duration_days: number; price_usd: string };
type Subscription = {
  id: string;
  status: 'FREE_TRIAL' | 'PREMIUM_ACTIVE' | 'TRIAL_EXPIRED' | 'PREMIUM_EXPIRED';
  hasPremiumAccess: boolean;
  planId: string | null;
  planName: string | null;
  trialStartedAt: string;
  trialExpiresAt: string;
  premiumStartedAt: string | null;
  premiumExpiresAt: string | null;
  serverNow: string;
};
type History = {
  transactions: Array<{
    id: string; amount: string; currency: string; payment_status: string;
    transaction_type: string; previous_expiry: string | null; new_expiry: string | null;
    created_at: string; plan_name: string | null; duration_days: number | null;
  }>;
  events: Array<{ id: string; event_type: string; created_at: string; plan_name: string | null }>;
};

function remaining(expiresAt: string, serverNow: string, tick: number) {
  const end = Date.parse(expiresAt);
  const server = Date.parse(serverNow);
  if (!Number.isFinite(end) || !Number.isFinite(server)) return '—';
  const seconds = Math.ceil(signalRemainingMs(expiresAt, serverNow, tick) / 1000);
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = seconds % 60;
  return days > 0
    ? `${days}d ${hours}h ${minutes}m`
    : `${hours}h ${minutes}m ${remainder}s`;
}

function date(value: string | null) {
  return value ? new Date(value).toLocaleString() : '—';
}

export function SubscriptionPanel({ paywall = false }: { paywall?: boolean }) {
  const router = useRouter();
  const [subscription, setSubscription] = useState<Subscription | null>(null);
  const [plans, setPlans] = useState<Plan[]>([]);
  const [history, setHistory] = useState<History | null>(null);
  const [membershipLoading, setMembershipLoading] = useState(true);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [historyError, setHistoryError] = useState('');
  const [renewalOpen, setRenewalOpen] = useState(false);
  const [renewalDismissedKey, setRenewalDismissedKey] = useState('');
  const [activationCode, setActivationCode] = useState('');
  const [codeVisible, setCodeVisible] = useState(false);
  const [supportEmail, setSupportEmail] = useState('');
  const [paymentPlan, setPaymentPlan] = useState<Plan | null>(null);
  const [tick, setTick] = useState(0);
  const receivedAt = useRef<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const loadMembership = useCallback(async () => {
    setMembershipLoading(true);
    try {
      const subscriptionResponse = await fetch('/api/subscription?mode=read-only', { cache: 'no-store' });
      const body = await subscriptionResponse.json() as {
        data?: { subscription: Subscription; plans: Plan[]; supportEmail?: string };
        error?: string;
      };
      if (!subscriptionResponse.ok || !body.data) throw new Error(body.error ?? 'Subscription status is unavailable.');
      receivedAt.current = performance.now();
      setTick(0);
      setSubscription(body.data.subscription);
      setPlans(body.data.plans);
      setSupportEmail(body.data.supportEmail ?? '');
      const next = body.data.subscription;
      const expiry = next.status === 'PREMIUM_EXPIRED'
        ? next.premiumExpiresAt
        : next.status === 'TRIAL_EXPIRED'
          ? next.trialExpiresAt
          : '';
      const key = expiry ? `${next.status}:${expiry}` : '';
      setRenewalOpen(
        (next.status === 'PREMIUM_EXPIRED' || next.status === 'TRIAL_EXPIRED') &&
        renewalDismissedKey !== key,
      );
      setError('');
    } catch (reason) {
      setSubscription(null);
      setError(reason instanceof Error ? reason.message : 'Subscription status is unavailable.');
      throw reason;
    } finally {
      setMembershipLoading(false);
    }
  }, [renewalDismissedKey]);

  const loadHistory = useCallback(async () => {
    setHistoryLoading(true);
    setHistoryError('');
    try {
      const historyResponse = await fetch('/api/subscription/history', { cache: 'no-store' });
      const historyBody = await historyResponse.json() as { data?: History; error?: string };
      if (!historyResponse.ok || !historyBody.data) throw new Error(historyBody.error ?? 'Subscription history is unavailable.');
      setHistory(historyBody.data);
    } catch (reason) {
      setHistory(null);
      setHistoryError(reason instanceof Error ? reason.message : 'Subscription history is unavailable.');
    } finally {
      setHistoryLoading(false);
    }
  }, []);

  const load = useCallback(async () => {
    await Promise.all([loadMembership(), loadHistory()]);
  }, [loadHistory, loadMembership]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void load().catch((reason: unknown) =>
        setError(reason instanceof Error ? reason.message : 'Subscription status is unavailable.'),
      );
    }, 0);
    const refresh = window.setInterval(() => {
      if (receivedAt.current !== null) setTick(performance.now() - receivedAt.current);
    }, 1000);
    const membershipRefresh = window.setInterval(() => {
      void loadMembership().catch((reason: unknown) =>
        setError(reason instanceof Error ? reason.message : 'Subscription status is unavailable.'),
      );
    }, 60_000);
    const refreshOnFocus = () => {
      void loadMembership().catch((reason: unknown) =>
        setError(reason instanceof Error ? reason.message : 'Subscription status is unavailable.'),
      );
    };
    window.addEventListener('focus', refreshOnFocus);
    return () => {
      window.clearTimeout(timer);
      window.clearInterval(refresh);
      window.clearInterval(membershipRefresh);
      window.removeEventListener('focus', refreshOnFocus);
    };
  }, [load, loadMembership]);

  async function activate() {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const csrfResponse = await fetch('/api/csrf', { cache: 'no-store' });
      const csrfBody = await csrfResponse.json() as { data?: { csrfToken: string } };
      const csrf = csrfBody.data?.csrfToken;
      if (!csrfResponse.ok || !csrf) throw new Error('Secure account session unavailable.');
      const response = await fetch('/api/subscription', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
        body: JSON.stringify({ code: activationCode }),
      });
      const body = await response.json() as { data?: unknown; error?: string };
      if (!response.ok) throw new Error(body.error ?? 'Activation code could not be redeemed.');
      setActivationCode('');
      setNotice('Premium access activated successfully.');
      setRenewalOpen(false);
      setRenewalDismissedKey(
        subscription ? `${subscription.status}:${subscription.status === 'PREMIUM_EXPIRED' ? subscription.premiumExpiresAt : subscription.trialExpiresAt}` : 'activated',
      );
      await load();
      if (paywall) router.refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Activation code could not be redeemed.');
    } finally {
      setBusy(false);
    }
  }

  const expiration = subscription?.status === 'PREMIUM_ACTIVE'
    ? subscription.premiumExpiresAt
    : subscription?.trialExpiresAt ?? null;
  const isLocked = subscription === null
    ? paywall
    : !subscription.hasPremiumAccess || !expiration ||
      signalRemainingMs(expiration, subscription.serverNow, tick) === 0;
  const planHref = (plan: Plan) => {
    const subject = encodeURIComponent(`Manual payment instructions — ${plan.plan_name}`);
    const body = encodeURIComponent(`Hello,\n\nI would like to purchase ${plan.plan_name} (${plan.duration_days} days, $${Number(plan.price_usd).toFixed(2)} USD).\n\nAccount email:`);
    return `mailto:${encodeURIComponent(supportEmail)}?subject=${subject}&body=${body}`;
  };

  if (membershipLoading && !subscription) {
    return <section id="subscription" className="card stack subscription-panel" aria-busy="true">
      <p className="mono">ACCOUNT SUBSCRIPTION</p>
      <p className="muted">Loading membership status…</p>
    </section>;
  }

  return <>
    {renewalOpen && subscription && (subscription.status === 'PREMIUM_EXPIRED' || subscription.status === 'TRIAL_EXPIRED') && (
      <div className="subscription-renewal-backdrop" role="presentation">
        <section className="subscription-renewal-dialog" role="dialog" aria-modal="true" aria-labelledby="subscription-renewal-title">
          <button type="button" className="subscription-renewal-close" aria-label="Close renewal message" onClick={() => {
            setRenewalOpen(false);
            setRenewalDismissedKey(`${subscription.status}:${subscription.status === 'PREMIUM_EXPIRED' ? subscription.premiumExpiresAt : subscription.trialExpiresAt}`);
          }}>×</button>
          <p className="mono">MEMBERSHIP UPDATE</p>
          <h2 id="subscription-renewal-title">
            {subscription.status === 'PREMIUM_EXPIRED' ? 'Your Premium Subscription Has Expired' : 'Your Free Trial Has Expired'}
          </h2>
          {subscription.status === 'PREMIUM_EXPIRED' && <p className="muted">Previous plan: {subscription.planName ?? 'Premium'} · expired {date(subscription.premiumExpiresAt)}.</p>}
          <p className="muted">Renew access or enter a verified activation code. No payment is processed by this page.</p>
          <div className="subscription-renewal-actions">
            <button type="button" onClick={() => {
              setRenewalOpen(false);
              document.getElementById('subscription')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }}>View renewal options</button>
            <button type="button" className="button-secondary" onClick={() => {
              setRenewalOpen(false);
              setRenewalDismissedKey(`${subscription.status}:${subscription.status === 'PREMIUM_EXPIRED' ? subscription.premiumExpiresAt : subscription.trialExpiresAt}`);
            }}>Not now</button>
          </div>
        </section>
      </div>
    )}
    <section id="subscription" className={`card stack subscription-panel${isLocked ? ' is-locked' : ''}`}>
    {isLocked ? <>
      <p className="mono">SUBSCRIPTION REQUIRED</p>
      <h2>{subscription === null ? 'Subscription required'
        : subscription.status === 'PREMIUM_EXPIRED' || subscription.status === 'PREMIUM_ACTIVE'
          ? 'Your Premium Subscription Has Expired' : 'Your Free Trial Has Expired'}</h2>
      <p className="muted">Subscribe to Premium to unlock Smart Signals, Live Market Research, Technical Analysis and Trading Alerts. Manual payment verification is required; clicking a plan does not process a payment.</p>
      <div className="subscription-plan-grid">{plans.map((plan) => <article key={plan.id}>
        <p className="mono">{plan.plan_name}</p><strong>${Number(plan.price_usd).toFixed(2)} <small>USD</small></strong>
        <span>{plan.duration_days} days access</span>
        <button type="button" onClick={() => setPaymentPlan(plan)}>Subscribe Now</button>
      </article>)}</div>
      {paymentPlan && <div className="subscription-payment-instructions" role="status">
        <strong>{paymentPlan.plan_name} · ${Number(paymentPlan.price_usd).toFixed(2)} USD</strong>
        <p className="muted">Contact the administrator for payment instructions. Premium is activated only after an administrator independently verifies payment and issues a single-use code.</p>
        {supportEmail ? <a className="button" href={planHref(paymentPlan)}>Email administrator</a> : <p className="muted">Ask an administrator for payment instructions through your usual support channel.</p>}
      </div>}
    </> : <>
      <p className="mono">ACCOUNT SUBSCRIPTION</p>
      <div className="subscription-status-heading">
        <h2>{subscription?.status === 'PREMIUM_ACTIVE' ? 'Premium Active' : 'Free Trial'}</h2>
        <span className={`subscription-badge ${subscription?.status === 'PREMIUM_ACTIVE' ? 'is-premium' : 'is-trial'}`}>
          {subscription?.status === 'PREMIUM_ACTIVE' ? 'PREMIUM ACTIVE' : 'FREE TRIAL'}
        </span>
      </div>
      {subscription ? <div className="subscription-facts">
        {subscription.status === 'PREMIUM_ACTIVE' && <p><span>Plan</span><strong>{subscription.planName ?? 'Premium'}</strong></p>}
        <p><span>Activated</span><strong>{date(subscription.status === 'PREMIUM_ACTIVE' ? subscription.premiumStartedAt : subscription.trialStartedAt)}</strong></p>
        <p><span>Expires</span><strong>{date(expiration)}</strong></p>
        <p><span>Remaining</span><strong>{expiration ? remaining(expiration, subscription.serverNow, tick) : '—'}</strong></p>
      </div> : <p className="muted">Loading subscription status…</p>}
    </>}
    {!subscription && error && <p className="error" role="alert">{error}</p>}
    {subscription && subscription.status === 'PREMIUM_EXPIRED' && <p className="muted">Previous plan: {subscription.planName ?? 'Premium'} · expired {date(subscription.premiumExpiresAt)}.</p>}
    {error && subscription && <p className="error" role="alert">{error}</p>}
    {notice && <p className="success" role="status">{notice}</p>}
    <div className="subscription-code-entry">
      <label htmlFor="subscription-code">{isLocked ? 'Enter Activation Code' : 'Renew or activate premium'}</label>
      <div className="subscription-code-row">
        <input id="subscription-code" type={codeVisible ? 'text' : 'password'} autoComplete="off" maxLength={40}
          value={activationCode} onChange={(event) => setActivationCode(event.target.value.toUpperCase())}
          placeholder="SMRT-XXXX-XXXX-XXXX" />
        <button type="button" className="button-secondary" aria-label={codeVisible ? 'Hide code' : 'Show code'} onClick={() => setCodeVisible((value) => !value)}>{codeVisible ? 'Hide' : 'Show'}</button>
        <button type="button" disabled={busy || activationCode.trim().length < 10} onClick={() => void activate()}>{busy ? 'Activating…' : 'Activate Now'}</button>
      </div>
      {subscription?.status === 'FREE_TRIAL' && <p className="muted">Trial started {date(subscription.trialStartedAt)}. Your 7-day access period is server-recorded.</p>}
    </div>
    <details className="subscription-history">
      <summary>Subscription history</summary>
      {historyLoading && <p className="muted" aria-busy="true">Loading history…</p>}
      {!historyLoading && historyError && (
        <p className="error" role="alert">
          {historyError}{' '}
          <button type="button" className="button-secondary" onClick={() => void loadHistory()}>Retry history</button>
        </p>
      )}
      {history?.transactions.map((entry) => <p key={entry.id}>
        <strong>{entry.plan_name ?? entry.transaction_type}</strong> · {entry.duration_days ?? '—'} days · {entry.payment_status.replaceAll('_', ' ')} · {date(entry.created_at)}
      </p>)}
      {history?.events.map((entry) => <p key={`event-${entry.id}`}>
        <strong>{entry.event_type.replaceAll('_', ' ')}</strong> · {entry.plan_name ?? 'Account'} · {date(entry.created_at)}
      </p>)}
      {history && history.transactions.length === 0 && history.events.length === 0 && <p className="muted">No subscription history yet.</p>}
    </details>
    </section>
  </>;
}
