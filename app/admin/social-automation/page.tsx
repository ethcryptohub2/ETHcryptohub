import { redirect } from 'next/navigation';
import { currentUser } from '../../../lib/auth';
import { SquareAutomationDashboard } from './square-automation-dashboard';

export const dynamic = 'force-dynamic';

export default async function SocialAutomationPage() {
  const user = await currentUser();
  if (!user) redirect('/login');
  if (user.role !== 'admin') redirect('/dashboard');
  return <SquareAutomationDashboard />;
}
