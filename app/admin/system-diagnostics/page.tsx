import Link from 'next/link';
import { redirect } from 'next/navigation';
import { currentUser } from '../../../lib/auth';
import { SystemDiagnosticsPanel } from './panel';

export const dynamic = 'force-dynamic';

export default async function SystemDiagnosticsPage() {
  const user = await currentUser();
  if (!user) redirect('/login');
  if (user.role !== 'admin') redirect('/dashboard');

  return (
    <main className="shell">
      <section className="hero">
        <p className="mono">SMARTEXIT · ADMIN DIAGNOSTICS</p>
        <h1>System diagnostics</h1>
        <p className="muted">
          Read-only evidence for the worker, database, scanner, Binance requests, signal persistence, Square, and AI flags.
          A healthy worker probe does not mark a failed catalog sync or a denied insert as passing.
        </p>
        <div className="links">
          <Link href="/admin" className="button-secondary">Back to Admin Command Center</Link>
        </div>
      </section>
      <SystemDiagnosticsPanel />
    </main>
  );
}
