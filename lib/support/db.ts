import * as db from '../db';
const query = db.authQuery ?? db.query;

export const SUPPORT_ALLOWED_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

export const SUPPORT_MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024; // 5 MB

export type SupportTicketStatus = 'OPEN' | 'ESCALATED' | 'RESOLVED' | 'CLOSED';
export type SupportLanguage = 'auto' | 'en' | 'hi' | 'hinglish';

export type SupportSettingsRow = {
  global_enabled: boolean;
  ai_auto_reply_enabled: boolean;
  welcome_message: string;
  daily_coin_analysis_limit: number;
  updated_at: string;
};

export type SupportConversationRow = {
  id: string;
  user_id: number;
  subject: string;
  status: SupportTicketStatus;
  language: SupportLanguage;
  unread_for_user: number;
  unread_for_admin: number;
  escalated_at: string | null;
  last_message_at: string;
  created_at: string;
};

export type SupportMessageRow = {
  id: string;
  conversation_id: string;
  sender_role: 'USER' | 'AI' | 'ADMIN' | 'SYSTEM';
  sender_user_id: number | null;
  content: string;
  ai_provider: string | null;
  ai_model: string | null;
  created_at: string;
};

export type SupportAttachmentMeta = {
  id: string;
  conversation_id: string;
  message_id: string | null;
  user_id: number;
  file_name: string;
  mime_type: string;
  size_bytes: number;
  created_at: string;
};

let schemaPromise: Promise<void> | null = null;

/**
 * Ensures Customer Support tables exist idempotently on Neon/Postgres.
 */
export async function ensureSupportSchema(): Promise<void> {
  if (!schemaPromise) {
    schemaPromise = (async () => {
      const existing = await query<{ tbl: string | null }>(
        `SELECT to_regclass('public.support_settings')::text AS tbl`,
      );
      if (existing.rows[0]?.tbl) {
        return;
      }
      await query(`
        CREATE TABLE IF NOT EXISTS public.support_settings (
          id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
          global_enabled BOOLEAN NOT NULL DEFAULT TRUE,
          ai_auto_reply_enabled BOOLEAN NOT NULL DEFAULT TRUE,
          welcome_message TEXT NOT NULL DEFAULT 'Hi! Ask SmartExit Support in English, Hindi, or Hinglish.',
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        INSERT INTO public.support_settings (id, global_enabled, ai_auto_reply_enabled)
        VALUES (1, TRUE, TRUE)
        ON CONFLICT (id) DO NOTHING;

        ALTER TABLE public.support_settings
          ADD COLUMN IF NOT EXISTS daily_coin_analysis_limit INTEGER NOT NULL DEFAULT 5;
        ALTER TABLE public.support_settings
          DROP CONSTRAINT IF EXISTS support_settings_daily_coin_analysis_limit_check;
        ALTER TABLE public.support_settings
          ADD CONSTRAINT support_settings_daily_coin_analysis_limit_check
          CHECK (daily_coin_analysis_limit BETWEEN 1 AND 50);

        CREATE TABLE IF NOT EXISTS public.support_coin_analysis_usage (
          user_id BIGINT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
          usage_date DATE NOT NULL,
          used_count INTEGER NOT NULL DEFAULT 0 CHECK (used_count >= 0),
          PRIMARY KEY (user_id, usage_date)
        );

        CREATE TABLE IF NOT EXISTS public.support_user_permissions (
          user_id BIGINT PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
          support_enabled BOOLEAN NOT NULL DEFAULT TRUE,
          updated_by BIGINT REFERENCES public.users(id) ON DELETE SET NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS public.support_conversations (
          id BIGSERIAL PRIMARY KEY,
          user_id BIGINT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
          subject TEXT NOT NULL DEFAULT 'Support Chat',
          status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'ESCALATED', 'RESOLVED', 'CLOSED')),
          language TEXT NOT NULL DEFAULT 'auto',
          unread_for_user INTEGER NOT NULL DEFAULT 0,
          unread_for_admin INTEGER NOT NULL DEFAULT 0,
          escalated_at TIMESTAMPTZ,
          last_message_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS public.support_messages (
          id BIGSERIAL PRIMARY KEY,
          conversation_id BIGINT NOT NULL REFERENCES public.support_conversations(id) ON DELETE CASCADE,
          sender_role TEXT NOT NULL CHECK (sender_role IN ('USER', 'AI', 'ADMIN', 'SYSTEM')),
          sender_user_id BIGINT REFERENCES public.users(id) ON DELETE SET NULL,
          content TEXT NOT NULL,
          ai_provider TEXT,
          ai_model TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS public.support_attachments (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          conversation_id BIGINT NOT NULL REFERENCES public.support_conversations(id) ON DELETE CASCADE,
          message_id BIGINT REFERENCES public.support_messages(id) ON DELETE CASCADE,
          user_id BIGINT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
          file_name TEXT NOT NULL,
          mime_type TEXT NOT NULL CHECK (mime_type IN ('image/png', 'image/jpeg', 'image/webp', 'image/gif')),
          size_bytes INTEGER NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 5242880),
          image_data BYTEA NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `);
    })().catch((err) => {
      schemaPromise = null;
      throw err;
    });
  }
  await schemaPromise;
}

/**
 * Validates image binary magic bytes so spoofed MIME types or extensions are rejected.
 */
export function detectVerifiedImageMime(buffer: Buffer): string | null {
  if (buffer.length < 12) return null;
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return 'image/png';
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  const gifHeader = buffer.subarray(0, 6).toString('ascii');
  if (gifHeader === 'GIF87a' || gifHeader === 'GIF89a') {
    return 'image/gif';
  }
  return null;
}

export async function getSupportAccessState(userId: number): Promise<{
  settings: SupportSettingsRow;
  userAllowed: boolean;
  effectiveEnabled: boolean;
}> {
  await ensureSupportSchema();
  const [settingsRes, permRes] = await Promise.all([
    query<SupportSettingsRow>(
      `SELECT global_enabled, ai_auto_reply_enabled, welcome_message,
              COALESCE(daily_coin_analysis_limit, 5)::int AS daily_coin_analysis_limit,
              updated_at::TEXT
         FROM public.support_settings WHERE id = 1 LIMIT 1`,
    ),
    query<{ support_enabled: boolean }>(
      `SELECT support_enabled FROM public.support_user_permissions WHERE user_id = $1 LIMIT 1`,
      [userId],
    ),
  ]);
  const settings: SupportSettingsRow = settingsRes.rows[0] ?? {
    global_enabled: true,
    ai_auto_reply_enabled: true,
    welcome_message: 'Hi! Ask SmartExit Support in English, Hindi, or Hinglish.',
    daily_coin_analysis_limit: 5,
    updated_at: new Date().toISOString(),
  };
  const userAllowed = permRes.rows[0]?.support_enabled ?? true;
  return {
    settings,
    userAllowed,
    effectiveEnabled: settings.global_enabled && userAllowed,
  };
}

export async function getOrCreateActiveConversation(userId: number): Promise<SupportConversationRow> {
  await ensureSupportSchema();
  const existing = await query<SupportConversationRow>(
    `SELECT id::TEXT, user_id::int, subject, status, language,
            unread_for_user, unread_for_admin, escalated_at::TEXT,
            last_message_at::TEXT, created_at::TEXT
       FROM public.support_conversations
      WHERE user_id = $1
      ORDER BY last_message_at DESC, id DESC
      LIMIT 1`,
    [userId],
  );
  if (existing.rows[0]) return existing.rows[0];

  const created = await query<SupportConversationRow>(
    `INSERT INTO public.support_conversations (user_id, subject, status, language)
     VALUES ($1, 'Support Chat', 'OPEN', 'auto')
     RETURNING id::TEXT, user_id::int, subject, status, language,
               unread_for_user, unread_for_admin, escalated_at::TEXT,
               last_message_at::TEXT, created_at::TEXT`,
    [userId],
  );
  return created.rows[0]!;
}
