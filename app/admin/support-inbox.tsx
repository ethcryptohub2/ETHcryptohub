'use client';

import { useCallback, useEffect, useState } from 'react';
import { SupportMarkdown } from '../support-markdown';

type SupportSettings = {
  global_enabled: boolean;
  ai_auto_reply_enabled: boolean;
  daily_coin_analysis_limit?: number;
};

type SupportUserPerm = {
  id: number;
  email: string;
  full_name: string | null;
  role: string;
  support_enabled: boolean;
};

type ConversationSummary = {
  id: string;
  user_id: number;
  customer_name: string | null;
  customer_email: string;
  subject: string;
  status: 'OPEN' | 'ESCALATED' | 'RESOLVED' | 'CLOSED';
  language: string;
  unread_for_admin: number;
  last_message_at: string;
  message_count: number;
  latest_message: string | null;
};

type SupportMessage = {
  id: string;
  sender_role: 'USER' | 'AI' | 'ADMIN' | 'SYSTEM';
  content: string;
  ai_provider?: string | null;
  ai_model?: string | null;
  created_at: string;
};

type SupportAttachment = {
  id: string;
  message_id: string | null;
  file_name: string;
  mime_type: string;
  size_bytes: number;
};

async function getCsrf(): Promise<string> {
  const res = await fetch('/api/csrf', { cache: 'no-store' });
  const json = (await res.json()) as { data?: { csrfToken?: string }; csrfToken?: string };
  const token = json?.data?.csrfToken ?? json?.csrfToken;
  if (!res.ok || !token) throw new Error('Secure session unavailable.');
  return token;
}

export function AdminSupportInbox() {
  const [settings, setSettings] = useState<SupportSettings>({
    global_enabled: true,
    ai_auto_reply_enabled: true,
    daily_coin_analysis_limit: 5,
  });
  const [coinLimitDraft, setCoinLimitDraft] = useState('5');
  const [users, setUsers] = useState<SupportUserPerm[]>([]);
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [messages, setMessages] = useState<SupportMessage[]>([]);
  const [attachments, setAttachments] = useState<SupportAttachment[]>([]);
  const [replyDraft, setReplyDraft] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const loadInbox = useCallback(async () => {
    const res = await fetch('/api/admin/support', { cache: 'no-store' });
    if (!res.ok) return;
    const json = (await res.json()) as {
      settings: SupportSettings;
      users: SupportUserPerm[];
      conversations: ConversationSummary[];
    };
    setSettings(json.settings);
    setCoinLimitDraft(String(json.settings?.daily_coin_analysis_limit ?? 5));
    setUsers(json.users ?? []);
    setConversations(json.conversations ?? []);
    setSelectedId((prev) => prev ?? json.conversations?.[0]?.id ?? null);
  }, []);

  const loadThread = useCallback(async (convId: string) => {
    const res = await fetch(`/api/admin/support?conversationId=${encodeURIComponent(convId)}`, { cache: 'no-store' });
    if (!res.ok) return;
    const json = (await res.json()) as { messages: SupportMessage[]; attachments: SupportAttachment[] };
    setMessages(json.messages ?? []);
    setAttachments(json.attachments ?? []);
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => {
      void loadInbox();
    }, 0);
    const poll = setInterval(() => {
      void loadInbox();
    }, 3000);
    return () => {
      clearTimeout(timer);
      clearInterval(poll);
    };
  }, [loadInbox]);

  useEffect(() => {
    if (!selectedId) return;
    const refresh = () => void loadThread(selectedId);
    refresh();
    const timer = setInterval(refresh, 3000);
    return () => clearInterval(timer);
  }, [selectedId, loadThread]);

  const toggleGlobal = async (globalEnabled: boolean) => {
    setBusy(true);
    try {
      const csrf = await getCsrf();
      await fetch('/api/admin/support', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'x-csrf-token': csrf },
        body: JSON.stringify({ action: 'update_settings', globalEnabled }),
      });
      await loadInbox();
      setNotice(`Global Customer Support ${globalEnabled ? 'enabled' : 'disabled'}.`);
    } finally {
      setBusy(false);
    }
  };

  const toggleUserAccess = async (userId: number, supportEnabled: boolean) => {
    setBusy(true);
    try {
      const csrf = await getCsrf();
      await fetch('/api/admin/support', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'x-csrf-token': csrf },
        body: JSON.stringify({ action: 'set_user_permission', userId, supportEnabled }),
      });
      await loadInbox();
    } finally {
      setBusy(false);
    }
  };

  const updateStatus = async (conversationId: string, status: ConversationSummary['status']) => {
    setBusy(true);
    try {
      const csrf = await getCsrf();
      await fetch('/api/admin/support', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'x-csrf-token': csrf },
        body: JSON.stringify({ action: 'update_ticket_status', conversationId, status }),
      });
      await loadInbox();
      setNotice(`Ticket #${conversationId} marked ${status}.`);
    } finally {
      setBusy(false);
    }
  };

  const sendReply = async () => {
    if (!selectedId || !replyDraft.trim()) return;
    setBusy(true);
    try {
      const csrf = await getCsrf();
      const res = await fetch('/api/admin/support/reply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-csrf-token': csrf },
        body: JSON.stringify({ conversationId: selectedId, message: replyDraft.trim() }),
      });
      if (res.ok) {
        setReplyDraft('');
        await Promise.all([loadInbox(), loadThread(selectedId)]);
        setNotice('Admin reply sent and customer notification queued.');
      }
    } finally {
      setBusy(false);
    }
  };

  const selectedConv = conversations.find((c) => c.id === selectedId) ?? null;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      {notice ? <div className="card" style={{ padding: 12, borderColor: '#0ea5e9' }}>{notice}</div> : null}

      <section className="card" style={{ padding: 18 }}>
        <h2 style={{ marginTop: 0 }}>Customer Support Controls</h2>
        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
          <button
            type="button"
            disabled={busy}
            className="button"
            onClick={() => void toggleGlobal(!settings.global_enabled)}
          >
            Global Support: {settings.global_enabled ? 'ENABLED' : 'DISABLED'}
          </button>
          <span className="muted">Per-user permissions control whether each customer sees the floating chat widget.</span>
          <label className="muted" style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
            Daily market analyses
            <input
              type="number"
              min={1}
              max={50}
              value={coinLimitDraft}
              aria-label="Daily market analysis limit"
              onChange={(e) => setCoinLimitDraft(e.target.value)}
              style={{ width: 72, padding: '4px 6px' }}
            />
            <button
              type="button"
              disabled={busy}
              className="button"
              onClick={() => {
                const next = Number(coinLimitDraft);
                if (!Number.isInteger(next) || next < 1 || next > 50) return;
                setBusy(true);
                void (async () => {
                  try {
                    const csrf = await getCsrf();
                    await fetch('/api/admin/support', {
                      method: 'PATCH',
                      headers: { 'Content-Type': 'application/json', 'x-csrf-token': csrf },
                      body: JSON.stringify({
                        action: 'update_settings',
                        globalEnabled: settings.global_enabled,
                        dailyCoinAnalysisLimit: next,
                      }),
                    });
                    await loadInbox();
                    setNotice(`Daily coin-analysis limit set to ${next}.`);
                  } finally {
                    setBusy(false);
                  }
                })();
              }}
            >
              Save limit
            </button>
          </label>
        </div>
      </section>

      <section className="card" style={{ padding: 18, display: 'grid', gridTemplateColumns: 'minmax(260px, 1fr) minmax(340px, 2fr)', gap: 16 }}>
        <div>
          <h3 style={{ marginTop: 0 }}>Conversations ({conversations.length})</h3>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {conversations.map((conv) => (
              <button
                key={conv.id}
                type="button"
                onClick={() => setSelectedId(conv.id)}
                style={{
                  textAlign: 'left',
                  padding: 10,
                  borderRadius: 8,
                  border: selectedId === conv.id ? '2px solid #0ea5e9' : '1px solid var(--border-color, #cbd5e1)',
                  background: 'transparent',
                  color: 'inherit',
                  cursor: 'pointer',
                }}
              >
                <div style={{ fontWeight: 600, fontSize: 13 }}>
                  {conv.customer_name || conv.customer_email} · {conv.status}
                  {conv.unread_for_admin > 0 ? ` (${conv.unread_for_admin} new)` : ''}
                </div>
                <div className="muted" style={{ fontSize: 11 }}>{conv.customer_email}</div>
                <div style={{ fontSize: 12, marginTop: 4, maxHeight: 36, overflow: 'hidden' }}>
                  {conv.latest_message
                    ? <SupportMarkdown content={conv.latest_message} />
                    : 'No messages yet'}
                </div>
              </button>
            ))}
          </div>
        </div>

        <div>
          {selectedConv ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <div>
                  <strong>{selectedConv.customer_name || selectedConv.customer_email}</strong>
                  <div className="muted" style={{ fontSize: 12 }}>{selectedConv.customer_email}</div>
                </div>
                <select
                  aria-label="Ticket status"
                  value={selectedConv.status}
                  onChange={(e) => void updateStatus(selectedConv.id, e.target.value as ConversationSummary['status'])}
                >
                  <option value="OPEN">OPEN</option>
                  <option value="ESCALATED">ESCALATED</option>
                  <option value="RESOLVED">RESOLVED</option>
                  <option value="CLOSED">CLOSED</option>
                </select>
              </div>

              <div style={{ maxHeight: 360, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 8, padding: 10, border: '1px solid var(--border-color, #cbd5e1)', borderRadius: 8 }}>
                {messages.map((m) => {
                  const msgAtts = attachments.filter((a) => a.message_id === m.id);
                  return (
                    <div key={m.id} style={{ padding: 8, borderRadius: 8, border: '1px solid var(--border-color, #e2e8f0)' }}>
                      <div className="mono" style={{ fontSize: 11 }}>{m.sender_role} · {new Date(m.created_at).toLocaleString()}</div>
                      <div style={{ fontSize: 13, marginTop: 4 }}>
                        <SupportMarkdown content={m.content} />
                      </div>
                      {msgAtts.map((a) => (
                        <div key={a.id} style={{ marginTop: 6 }}>
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img src={`/api/support/attachments/${a.id}`} alt={a.file_name} style={{ maxWidth: 220, borderRadius: 6 }} />
                        </div>
                      ))}
                    </div>
                  );
                })}
              </div>

              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  type="text"
                  aria-label="Admin support reply"
                  placeholder="Write an Admin reply..."
                  value={replyDraft}
                  onChange={(e) => setReplyDraft(e.target.value)}
                  style={{ flex: 1, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--border-color, #cbd5e1)' }}
                />
                <button type="button" disabled={busy} className="button" onClick={() => void sendReply()}>
                  Send Reply
                </button>
              </div>
            </div>
          ) : (
            <p className="muted">Select a customer conversation to inspect messages and attachments.</p>
          )}
        </div>
      </section>

      <section className="card" style={{ padding: 18 }}>
        <h3 style={{ marginTop: 0 }}>Per-User Support Access</h3>
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
            <thead>
              <tr>
                <th align="left">User</th>
                <th align="left">Email</th>
                <th align="left">Role</th>
                <th align="left">Support Access</th>
              </tr>
            </thead>
            <tbody>
              {users.map((u) => (
                <tr key={u.id}>
                  <td>{u.full_name || `#${u.id}`}</td>
                  <td>{u.email}</td>
                  <td>{u.role}</td>
                  <td>
                    <button
                      type="button"
                      disabled={busy}
                      className="button-secondary"
                      onClick={() => void toggleUserAccess(u.id, !u.support_enabled)}
                    >
                      {u.support_enabled ? 'Enabled' : 'Disabled'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
