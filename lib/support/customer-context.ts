import { query } from '../db';
import type { User } from '../auth';

/**
 * Read-only, non-sensitive facts the support model may cite.
 * Never includes prices, balances, positions, API keys, or trade instructions.
 */
export async function loadSupportCustomerFacts(user: User): Promise<string> {
  const facts: string[] = [
    `Authenticated customer display name: ${user.full_name?.trim() || 'Customer'}.`,
    `Account role: ${user.role === 'admin' ? 'Administrator' : 'Customer'}.`,
    'Do not invent balances, PnL, open orders, or live prices. If asked, say the customer should open Dashboard / Scanner / Reports in the app, or escalate to a human Admin.',
    'You cannot place, cancel, or modify trades.',
  ];

  try {
    const sub = await query<{ status: string; plan: string | null }>(
      `SELECT s.subscription_status AS status, p.plan_name AS plan
         FROM public.subscriptions s
         LEFT JOIN public.subscription_plans p ON p.id = s.plan_id
        WHERE s.user_id = $1
        LIMIT 1`,
      [user.id],
    );
    if (sub.rows[0]) {
      facts.push(
        `Membership status (from account record): ${sub.rows[0].status}${sub.rows[0].plan ? ` (${sub.rows[0].plan})` : ''}.`,
      );
    }
  } catch {
    facts.push('Membership record was not available for this reply.');
  }

  try {
    const ticket = await query<{ status: string }>(
      `SELECT status FROM public.support_conversations
        WHERE user_id = $1 AND status IN ('OPEN','ESCALATED')
        ORDER BY last_message_at DESC LIMIT 1`,
      [user.id],
    );
    if (ticket.rows[0]) {
      facts.push(`Current support ticket status: ${ticket.rows[0].status}.`);
    }
  } catch {
    // optional
  }

  facts.push(
    'Product navigation: Dashboard (/dashboard), Scanner (/scanner), Reports (/reports), Settings (/settings). Human Support uses the Escalate to Human button.',
  );
  return facts.join('\n');
}
