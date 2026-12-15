import Link from 'next/link';
import { redirect } from 'next/navigation';
import { currentUser } from '../../lib/auth';
import { AdminUsers } from './users';
import { AdminMarketResearch } from './market-research';
import { AdminMarketData } from './market-data';
import { AdminNotifications } from './notifications';
import { AdminScannerManagement } from './scanner-management';
import { AdminSubscriptions } from './subscriptions';
import { AdminDiagnostics } from './diagnostics';
import { AdminScalping } from './scalping';
import { AdminSignalManagement } from './signal-management';
import { AdminNewsSettings } from './news-settings';
import { AdminWorkerDashboard } from './worker-dashboard';
import { AdminLiveTradingAccess } from './live-trading-access';
import { AdminAiControlCenter } from './ai-control-center';
import { AdminFlashMessagingPanel } from './flash-messaging-panel';
import { AdminConfigurationWizard } from './configuration-wizard';

export const dynamic = 'force-dynamic';

export default async function AdminPage() {
  const user = await currentUser();
  if (!user) redirect('/login');
  if (user.role !== 'admin') redirect('/dashboard');

  return (
    <main className="shell">
      <section className="hero">
        <p className="mono">SMARTEXIT · RESTRICTED OPERATIONS</p>
        <h1>Admin Command Center</h1>
        <p className="muted">
          Platform supervision, exchange gate controls, quantitative scanner management, user authorization, and system diagnostics.
        </p>
        <div className="links">
          <Link href="/admin/trade-performance" className="button" style={{ background: '#10b981', color: '#fff', border: '1px solid #059669', fontWeight: 600 }}>
            📈 Trade Performance Report
          </Link>
          <Link href="/admin/support" className="button-secondary" style={{ border: '1px solid #0ea5e9', color: '#0ea5e9', fontWeight: 600 }}>
            Support Inbox
          </Link>
          <Link href="/admin/social-automation" className="button-secondary" style={{ border: '1px solid #f59e0b', color: '#f59e0b', fontWeight: 600 }}>
            Binance Square
          </Link>
          <Link href="/admin/exchanges" className="button">
            Exchange Control
          </Link>
          <Link href="/admin/exchanges/testing" className="button-secondary">
            Demo Testing Lab
          </Link>
          <Link href="/dashboard" className="button-secondary">
            User Dashboard View
          </Link>
        </div>
      </section>

      {/* Admin Quick Jump Bar */}
      <section className="card" style={{ marginBottom: 20, padding: '14px 18px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <span className="mono" style={{ color: 'var(--text-muted)', marginRight: 6 }}>SECTIONS:</span>
          <Link href="/admin/trade-performance" className="button-secondary" style={{ padding: '6px 12px', fontSize: 12, border: '1px solid #10b981', color: '#10b981', fontWeight: 600 }}>
            📈 Trade Performance Report
          </Link>
          <a href="#system-diagnostics" className="button-secondary" style={{ padding: '6px 12px', fontSize: 12 }}>
            Diagnostics
          </a>
          <Link href="/admin/system-diagnostics" className="button-secondary" style={{ padding: '6px 12px', fontSize: 12, border: '1px solid #ef4444', color: '#ef4444', fontWeight: 600 }}>
            System Diagnostics
          </Link>
          <a href="#scanner-management" className="button-secondary" style={{ padding: '6px 12px', fontSize: 12 }}>
            Scanner Coins
          </a>
          <a href="#admin-signal-management" className="button-secondary" style={{ padding: '6px 12px', fontSize: 12 }}>
            Signals
          </a>
          <a href="#admin-subscriptions" className="button-secondary" style={{ padding: '6px 12px', fontSize: 12 }}>
            Subscriptions
          </a>
          <a href="#admin-users" className="button-secondary" style={{ padding: '6px 12px', fontSize: 12 }}>
            Users
          </a>
          <a href="#admin-live-trading-access" className="button-secondary" style={{ padding: '6px 12px', fontSize: 12, border: '1px solid #f59e0b' }}>
            Live Trading Access
          </a>
          <a href="#admin-news" className="button-secondary" style={{ padding: '6px 12px', fontSize: 12 }}>
            News Settings
          </a>
          <a href="#admin-market-data" className="button-secondary" style={{ padding: '6px 12px', fontSize: 12 }}>
            Market Data Failover
          </a>
          <a href="#admin-worker-dashboard" className="button-secondary" style={{ padding: '6px 12px', fontSize: 12, border: '1px solid var(--accent)' }}>
            24×7 Worker
          </a>
          <a href="#ai-control-center" className="button-secondary" style={{ padding: '6px 12px', fontSize: 12, border: '1px solid #3b82f6', color: '#3b82f6', fontWeight: 600 }}>
            🤖 AI Control Center
          </a>
          <a href="#admin-flash-messaging" className="button-secondary" style={{ padding: '6px 12px', fontSize: 12 }}>
            Flash Messaging
          </a>
        </div>
      </section>

      {/* Main Administrative Modules */}
      <div className="stack" style={{ gap: 24 }}>
        <AdminConfigurationWizard />
        <AdminWorkerDashboard />
        <AdminDiagnostics />
        <AdminAiControlCenter />
        <AdminSubscriptions />
        <AdminFlashMessagingPanel />
        <AdminNotifications />
        <AdminNewsSettings />
        <AdminScannerManagement />
        <AdminScalping />
        <AdminSignalManagement />
        <AdminMarketResearch />
        <AdminMarketData />
        <AdminLiveTradingAccess />
        <AdminUsers />
      </div>
    </main>
  );
}
