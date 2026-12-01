import Link from 'next/link';
import { redirect } from 'next/navigation';
import { currentUser } from '../../lib/auth';
import { ExchangeConnections } from './exchange-connections';
import { requireLiveEligibility } from '../../lib/live-trading-access';
import { LiveAccountPanel } from './live-account-panel';
import { query } from '../../lib/db';

export const dynamic = 'force-dynamic';

export default async function BinancePage() {
  const user = await currentUser();
  if (!user) redirect('/login');
  const live = await requireLiveEligibility(user.id).catch(() => null);
  const savedMode = live ? await query<{ live_execution_mode: 'CONFIRM' | 'AUTOMATIC' }>(
    'SELECT live_execution_mode FROM public.user_trading_settings WHERE user_id = $1', [user.id],
  ).then((result) => result.rows[0]?.live_execution_mode).catch(() => undefined) : undefined;

  return (
    <main className="shell">
      <section className="hero">
        <p className="mono">EXCHANGE CONNECTIONS &amp; API GATEWAY</p>
        <h1>Exchange Credentials &amp; Sandboxes</h1>
        <p className="muted">
          Configure API credentials for Binance Futures Demo and partner exchange sandboxes. Credentials are encrypted at rest with AES-256-GCM.
        </p>
        <div className="links">
          <Link className="button-secondary" href="/dashboard">
            ← Back to Dashboard
          </Link>
          <Link className="button-secondary" href="/positions">
            View Exchange Positions
          </Link>
          <Link className="button-secondary" href="/scanner">
            Smart Scanner
          </Link>
        </div>
      </section>
      {live ? <LiveAccountPanel permissions={{
        consented: Boolean(live.consentedAt),
        manual: live.manualEnabled,
        automatic: live.automaticEnabled,
        standard: live.standardEnabled,
        highRisk: live.highRiskEnabled,
        paused: live.paused,
        savedMode,
      }}><ExchangeConnections /></LiveAccountPanel> : <ExchangeConnections />}
    </main>
  );
}
