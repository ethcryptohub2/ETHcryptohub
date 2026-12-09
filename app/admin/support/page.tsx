import Link from 'next/link';
import { redirect } from 'next/navigation';
import { currentUser } from '../../../lib/auth';
import { AdminSupportInbox } from '../support-inbox';

export const dynamic = 'force-dynamic';

export default async function AdminSupportPage() {
  const user = await currentUser();
  if (!user) redirect('/login');
  if (user.role !== 'admin') redirect('/dashboard');

  return (
    <main className="shell">
      <section className="hero">
        <p className="mono">SMARTEXIT · CUSTOMER SUPPORT OPERATIONS</p>
        <h1>Admin Support Inbox</h1>
        <p className="muted">
          Manage global support availability, per-user permissions, escalated tickets, attachments, and human replies.
        </p>
        <div className="links">
          <Link href="/admin" className="button-secondary">
            Back to Admin Command Center
          </Link>
        </div>
      </section>
      <AdminSupportInbox />
    </main>
  );
}
