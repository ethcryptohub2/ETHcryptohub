-- Default sound ON for new preference rows.
-- Preserve all existing user preferences.
ALTER TABLE public.user_notification_preferences ALTER COLUMN sound_enabled SET DEFAULT TRUE;
