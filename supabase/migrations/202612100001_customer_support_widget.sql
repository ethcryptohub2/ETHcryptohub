-- Customer Support Chat Widget, Attachments, Tickets & Permissions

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

CREATE INDEX IF NOT EXISTS idx_support_conversations_user_updated
  ON public.support_conversations (user_id, last_message_at DESC);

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

CREATE INDEX IF NOT EXISTS idx_support_messages_conv_created
  ON public.support_messages (conversation_id, created_at ASC, id ASC);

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

CREATE INDEX IF NOT EXISTS idx_support_attachments_conv
  ON public.support_attachments (conversation_id, created_at ASC);
