BEGIN;

CREATE TABLE IF NOT EXISTS public.square_settings (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  master_auto_trigger BOOLEAN NOT NULL DEFAULT FALSE,
  emergency_stop BOOLEAN NOT NULL DEFAULT FALSE,
  publishing_mode VARCHAR(16) NOT NULL DEFAULT 'DRY_RUN'
    CHECK (publishing_mode IN ('DRY_RUN','MANUAL_APPROVAL','AUTOMATIC_PUBLIC_POSTING')),
  standard_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  high_risk_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  long_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  short_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  chart_attachment_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  arrows_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  automatic_cashtags BOOLEAN NOT NULL DEFAULT TRUE,
  custom_hashtags_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  custom_hashtags TEXT[] NOT NULL DEFAULT ARRAY['#SmartExit','#ETHcryptohub']::TEXT[],
  watermark_text TEXT NOT NULL DEFAULT 'ETHcryptohub' CHECK (length(watermark_text) BETWEEN 1 AND 64),
  chart_theme VARCHAR(10) NOT NULL DEFAULT 'dark',
  chart_timeframe VARCHAR(8) NOT NULL DEFAULT '15m',
  candle_count INTEGER NOT NULL DEFAULT 80 CHECK (candle_count BETWEEN 20 AND 300),
  image_width INTEGER NOT NULL DEFAULT 1080,
  image_height INTEGER NOT NULL DEFAULT 1080,
  chart_failure_behavior VARCHAR(16) NOT NULL DEFAULT 'TEXT_ONLY'
    CHECK (chart_failure_behavior IN ('TEXT_ONLY','HOLD_REVIEW')),
  activation_timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  maximum_signal_age_seconds INTEGER NOT NULL DEFAULT 300,
  minimum_interval_seconds INTEGER NOT NULL DEFAULT 20,
  daily_post_limit INTEGER NOT NULL DEFAULT 100 CHECK (daily_post_limit BETWEEN 1 AND 100),
  daily_media_limit INTEGER NOT NULL DEFAULT 400 CHECK (daily_media_limit BETWEEN 1 AND 400),
  reserve_final_outcomes INTEGER NOT NULL DEFAULT 10 CHECK (reserve_final_outcomes BETWEEN 0 AND 100),
  publishing_schedule JSONB NOT NULL DEFAULT '{"24x7":true}'::JSONB,
  event_toggles JSONB NOT NULL DEFAULT '{"ENTRY_READY":true,"ENTRY_TRIGGERED":true,"TP1_HIT":true,"TP2_HIT":true,"TP3_HIT":true,"SL_HIT":true,"TRAILING_ACTIVATED":false,"TRAILING_UPDATED":false,"TRAILING_EXIT":false,"SIGNAL_EXPIRED":false,"SIGNAL_CANCELLED":true,"DAILY_SUMMARY":false,"WEEKLY_SUMMARY":false}'::JSONB,
  templates JSONB NOT NULL DEFAULT '{}'::JSONB,
  applied_template_version INTEGER NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.square_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.square_credentials (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  encrypted_key TEXT NOT NULL DEFAULT '',
  key_last4 VARCHAR(4) NOT NULL DEFAULT '',
  key_masked VARCHAR(16) NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by_user_id INTEGER REFERENCES public.users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS public.square_signal_events (
  id BIGSERIAL PRIMARY KEY,
  signal_id BIGINT NOT NULL REFERENCES public.market_signals(id) ON DELETE CASCADE,
  source_event_id BIGINT NOT NULL UNIQUE REFERENCES public.signal_events(id) ON DELETE CASCADE,
  event_type VARCHAR(32) NOT NULL,
  event_sequence BIGINT NOT NULL,
  stable_event_id TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::JSONB,
  event_timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at TIMESTAMPTZ,
  UNIQUE (stable_event_id)
);
CREATE INDEX IF NOT EXISTS square_signal_events_signal_idx ON public.square_signal_events(signal_id, event_timestamp);

CREATE TABLE IF NOT EXISTS public.square_post_queue (
  id BIGSERIAL PRIMARY KEY,
  signal_event_id BIGINT NOT NULL REFERENCES public.square_signal_events(id) ON DELETE CASCADE,
  status VARCHAR(24) NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING','PROCESSING','PUBLISHED','DRY_RUN','AWAITING_APPROVAL','FAILED','RETRY_SCHEDULED','QUOTA_HOLD','STALE','CANCELLED','UNKNOWN_SUBMISSION_OUTCOME')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  lease_owner TEXT,
  lease_until TIMESTAMPTZ,
  content TEXT,
  chart_asset_id BIGINT,
  settings_version INTEGER NOT NULL DEFAULT 1,
  template_version INTEGER NOT NULL DEFAULT 1,
  approved_at TIMESTAMPTZ,
  latency_ms INTEGER,
  error_code TEXT,
  error_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (signal_event_id)
);
CREATE INDEX IF NOT EXISTS square_post_queue_claim_idx ON public.square_post_queue(status, next_attempt_at, lease_until);

CREATE TABLE IF NOT EXISTS public.square_post_history (
  id BIGSERIAL PRIMARY KEY,
  queue_id BIGINT NOT NULL REFERENCES public.square_post_queue(id) ON DELETE CASCADE,
  signal_event_id BIGINT NOT NULL REFERENCES public.square_signal_events(id) ON DELETE CASCADE,
  post_id TEXT,
  public_url TEXT,
  status VARCHAR(24) NOT NULL,
  content_snapshot TEXT,
  chart_url TEXT,
  latency_ms INTEGER,
  error_code TEXT,
  error_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS square_post_history_created_idx ON public.square_post_history(created_at DESC);

CREATE TABLE IF NOT EXISTS public.square_daily_quota (
  quota_date DATE PRIMARY KEY,
  posts_reserved INTEGER NOT NULL DEFAULT 0,
  posts_published INTEGER NOT NULL DEFAULT 0,
  posts_unknown INTEGER NOT NULL DEFAULT 0,
  media_reserved INTEGER NOT NULL DEFAULT 0,
  media_uploaded INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.square_audit_logs (
  id BIGSERIAL PRIMARY KEY,
  admin_user_id INTEGER REFERENCES public.users(id) ON DELETE SET NULL,
  action VARCHAR(64) NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::JSONB,
  ip_address INET,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.square_worker_heartbeats (
  worker_id TEXT PRIMARY KEY,
  status VARCHAR(24) NOT NULL,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_error TEXT,
  claimed_jobs INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS public.square_media_assets (
  id BIGSERIAL PRIMARY KEY,
  signal_event_id BIGINT REFERENCES public.square_signal_events(id) ON DELETE CASCADE,
  content_type VARCHAR(32) NOT NULL DEFAULT 'image/png',
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  sha256 VARCHAR(64) NOT NULL,
  chart_storage_key TEXT,
  image_data BYTEA,
  uploaded_url TEXT,
  upload_status VARCHAR(24) NOT NULL DEFAULT 'PENDING',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'square_post_queue_chart_asset_fk'
       AND conrelid = 'public.square_post_queue'::regclass
  ) THEN
    ALTER TABLE public.square_post_queue
      ADD CONSTRAINT square_post_queue_chart_asset_fk
      FOREIGN KEY (chart_asset_id) REFERENCES public.square_media_assets(id) ON DELETE SET NULL;
  END IF;
END;
$$;

ALTER TABLE public.square_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.square_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.square_signal_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.square_post_queue ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.square_post_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.square_daily_quota ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.square_audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.square_worker_heartbeats ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.square_media_assets ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.signal_events DROP CONSTRAINT IF EXISTS signal_events_event_type_check;
ALTER TABLE public.signal_events ADD CONSTRAINT signal_events_event_type_check
  CHECK (event_type IN (
    'NEW_SIGNAL','SIGNAL_GENERATED','SIGNAL_UPDATED','ENTRY_OPEN','ENTRY_REACHED',
    'ENTRY_MARKED_AS_ENTERED','ENTRY_MISSED','PARTIAL_TARGET_HIT','TP1_HIT','TP2_HIT',
    'TP3_HIT','STOP_LOSS_HIT','SIGNAL_EXPIRED','SIGNAL_INVALIDATED','ENTRY_INVALIDATED',
    'TRADE_CLOSED','AMBIGUOUS_PRICE_PATH','ENTRY_TRIGGERED','TRAILING_ACTIVATED',
    'TRAILING_UPDATED','TRAILING_EXIT','SIGNAL_CANCELLED','CONFIRMED_DEMO_EXECUTION',
    'TRADE_FILLED','EXCHANGE_FAILURE','EXECUTION_REJECTED','PROTECTION_FAILED'
  ));

REVOKE ALL ON public.square_settings, public.square_credentials, public.square_signal_events,
  public.square_post_queue, public.square_post_history, public.square_daily_quota,
  public.square_audit_logs, public.square_worker_heartbeats, public.square_media_assets
  FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.square_settings, public.square_credentials, public.square_signal_events,
  public.square_post_queue, public.square_post_history, public.square_daily_quota,
  public.square_audit_logs, public.square_worker_heartbeats, public.square_media_assets TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.square_signal_events_id_seq, public.square_post_queue_id_seq,
  public.square_post_history_id_seq, public.square_audit_logs_id_seq,
  public.square_media_assets_id_seq TO service_role;

CREATE OR REPLACE FUNCTION public.enqueue_square_signal_event() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  signal public.market_signals%ROWTYPE;
  settings public.square_settings%ROWTYPE;
  mapped_event VARCHAR(32);
  public_id TEXT;
BEGIN
  SELECT * INTO signal FROM public.market_signals WHERE id = NEW.signal_id;
  IF NOT FOUND THEN RETURN NEW; END IF;
  SELECT * INTO settings FROM public.square_settings WHERE id = 1;

  mapped_event := CASE NEW.event_type
    WHEN 'NEW_SIGNAL' THEN 'ENTRY_READY'
    WHEN 'SIGNAL_GENERATED' THEN 'ENTRY_READY'
    WHEN 'ENTRY_REACHED' THEN 'ENTRY_TRIGGERED'
    WHEN 'ENTRY_TRIGGERED' THEN 'ENTRY_TRIGGERED'
    WHEN 'TP1_HIT' THEN 'TP1_HIT'
    WHEN 'TP2_HIT' THEN 'TP2_HIT'
    WHEN 'TP3_HIT' THEN 'TP3_HIT'
    WHEN 'STOP_LOSS_HIT' THEN 'SL_HIT'
    WHEN 'SIGNAL_EXPIRED' THEN 'SIGNAL_EXPIRED'
    WHEN 'SIGNAL_INVALIDATED' THEN 'SIGNAL_CANCELLED'
    WHEN 'ENTRY_INVALIDATED' THEN 'SIGNAL_CANCELLED'
    WHEN 'ENTRY_MISSED' THEN 'SIGNAL_CANCELLED'
    WHEN 'TRAILING_ACTIVATED' THEN 'TRAILING_ACTIVATED'
    WHEN 'TRAILING_UPDATED' THEN 'TRAILING_UPDATED'
    WHEN 'TRAILING_EXIT' THEN 'TRAILING_EXIT'
    WHEN 'SIGNAL_CANCELLED' THEN 'SIGNAL_CANCELLED'
    ELSE NULL
  END;
  IF mapped_event IS NULL THEN RETURN NEW; END IF;
  IF NEW.event_type = 'SIGNAL_GENERATED' AND signal.scanner_type <> 'HIGH_RISK' THEN RETURN NEW; END IF;
  IF NEW.event_type IN ('TRAILING_ACTIVATED','TRAILING_UPDATED','TRAILING_EXIT')
     AND COALESCE(NEW.metadata->>'priceSource','') <> 'BINANCE_USDM_KLINES_HIGH_LOW' THEN
    RETURN NEW;
  END IF;

  public_id := 'SE-' || replace(NEW.signal_id::TEXT, '-', '');
  IF NEW.event_timestamp < settings.activation_timestamp THEN
    RETURN NEW;
  END IF;

  INSERT INTO public.square_signal_events(
    signal_id, source_event_id, event_type, event_sequence, stable_event_id, payload, event_timestamp
  ) VALUES (
    NEW.signal_id,
    NEW.id,
    mapped_event,
    NEW.id,
    NEW.signal_id::TEXT || ':' || mapped_event || ':' ||
      CASE WHEN mapped_event = 'TRAILING_UPDATED' THEN NEW.id::TEXT ELSE '1' END,
    jsonb_build_object(
      'publicSignalId', public_id,
      'signalSnapshotSource', 'public.market_signals',
      'symbol', signal.symbol,
      'side', signal.side,
      'strategy', signal.scanner_type,
      'timeframe', signal.timeframe,
      'entryPrice', signal.entry_price::TEXT,
      'entryZoneLow', signal.entry_zone_low::TEXT,
      'entryZoneHigh', signal.entry_zone_high::TEXT,
      'tp1', signal.tp1::TEXT,
      'tp2', signal.tp2::TEXT,
      'tp3', signal.tp3::TEXT,
      'stopLoss', signal.initial_stop::TEXT,
      'generatedAt', signal.generated_at,
      'expiresAt', signal.expires_at,
      'eventTimestamp', NEW.event_timestamp,
      'achievedTargets', COALESCE((
        SELECT jsonb_agg(DISTINCT prior.event_type)
          FROM public.signal_events prior
         WHERE prior.signal_id = NEW.signal_id
           AND prior.id <= NEW.id
           AND prior.event_type IN ('TP1_HIT','TP2_HIT','TP3_HIT')
      ), '[]'::JSONB),
      'marketObservationOnly', true,
      'executionConfirmed', false,
      'sourceEventType', NEW.event_type
    ),
    NEW.event_timestamp
  ) ON CONFLICT (stable_event_id) DO NOTHING;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_enqueue_square_signal_event ON public.signal_events;
CREATE TRIGGER trg_enqueue_square_signal_event
AFTER INSERT ON public.signal_events
FOR EACH ROW EXECUTE FUNCTION public.enqueue_square_signal_event();

CREATE OR REPLACE FUNCTION public.queue_square_signal_event() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  INSERT INTO public.square_post_queue (
    signal_event_id, status, next_attempt_at, settings_version, template_version
  ) VALUES (
    NEW.id,
    'PENDING',
    NOW(),
    (SELECT applied_template_version FROM public.square_settings WHERE id = 1),
    (SELECT applied_template_version FROM public.square_settings WHERE id = 1)
  )
  ON CONFLICT (signal_event_id) DO NOTHING;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_queue_square_signal_event ON public.square_signal_events;
CREATE TRIGGER trg_queue_square_signal_event
AFTER INSERT ON public.square_signal_events
FOR EACH ROW EXECUTE FUNCTION public.queue_square_signal_event();

COMMIT;
