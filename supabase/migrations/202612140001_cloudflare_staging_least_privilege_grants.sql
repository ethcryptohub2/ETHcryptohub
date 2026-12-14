-- Least-privilege grants and RLS policies for Cloudflare Staging Neon roles.
-- Safe and idempotent: only applies when the Staging Cloudflare roles exist.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'smartexit_cf_stage_reader') THEN
    -- Read-only grants for smartexit_cf_stage_reader (DATABASE_URL)
    GRANT USAGE ON SCHEMA public TO smartexit_cf_stage_reader;

    GRANT SELECT ON
      public.scanner_coin_configs,
      public.market_signals,
      public.signal_quality_decisions,
      public.signal_quality_settings,
      public.signal_quality_decision_events,
      public.signal_events,
      public.signal_performance,
      public.signal_research_snapshots,
      public.signal_user_entries,
      public.trading_cycles,
      public.trade_executions,
      public.trade_lifecycle_events,
      public.binance_demo_reconciliation_records,
      public.scanner_candidate_snapshots,
      public.scanner_sync_state,
      public.app_settings,
      public.platform_settings,
      public.notification_system_settings,
      public.high_risk_scalping_signals,
      public.high_risk_scalping_settings,
      public.news_articles,
      public.news_categories,
      public.news_sources,
      public.license_codes,
      public.square_post_queue,
      public.square_signal_events,
      public.square_settings,
      public.square_post_history,
      public.square_media_assets,
      public.square_daily_quota,
      public.square_worker_heartbeats,
      public.square_notification_events,
      public.square_audit_logs
    TO smartexit_cf_stage_reader;

    -- Safe non-credential user columns only (never password_hash)
    GRANT SELECT (
      id, email, full_name, role, is_active, is_email_verified,
      is_x_verified, last_login, created_at, x_handle
    ) ON public.users TO smartexit_cf_stage_reader;

    GRANT EXECUTE ON FUNCTION public.signal_quality_allows(bigint) TO smartexit_cf_stage_reader;

    -- RLS policies for smartexit_cf_stage_reader
    DROP POLICY IF EXISTS cf_stage_market_signals_read ON public.market_signals;
    CREATE POLICY cf_stage_market_signals_read ON public.market_signals FOR SELECT TO smartexit_cf_stage_reader USING (true);

    DROP POLICY IF EXISTS cf_stage_signal_quality_decisions_read ON public.signal_quality_decisions;
    CREATE POLICY cf_stage_signal_quality_decisions_read ON public.signal_quality_decisions FOR SELECT TO smartexit_cf_stage_reader USING (true);

    DROP POLICY IF EXISTS cf_stage_signal_quality_settings_read ON public.signal_quality_settings;
    CREATE POLICY cf_stage_signal_quality_settings_read ON public.signal_quality_settings FOR SELECT TO smartexit_cf_stage_reader USING (true);

    DROP POLICY IF EXISTS cf_stage_signal_quality_decision_events_read ON public.signal_quality_decision_events;
    CREATE POLICY cf_stage_signal_quality_decision_events_read ON public.signal_quality_decision_events FOR SELECT TO smartexit_cf_stage_reader USING (true);

    DROP POLICY IF EXISTS cf_stage_signal_events_read ON public.signal_events;
    CREATE POLICY cf_stage_signal_events_read ON public.signal_events FOR SELECT TO smartexit_cf_stage_reader USING (true);

    DROP POLICY IF EXISTS cf_stage_signal_performance_read ON public.signal_performance;
    CREATE POLICY cf_stage_signal_performance_read ON public.signal_performance FOR SELECT TO smartexit_cf_stage_reader USING (true);

    DROP POLICY IF EXISTS cf_stage_signal_research_snapshots_read ON public.signal_research_snapshots;
    CREATE POLICY cf_stage_signal_research_snapshots_read ON public.signal_research_snapshots FOR SELECT TO smartexit_cf_stage_reader USING (true);

    DROP POLICY IF EXISTS cf_stage_signal_user_entries_read ON public.signal_user_entries;
    CREATE POLICY cf_stage_signal_user_entries_read ON public.signal_user_entries FOR SELECT TO smartexit_cf_stage_reader USING (true);

    DROP POLICY IF EXISTS cf_stage_trading_cycles_read ON public.trading_cycles;
    CREATE POLICY cf_stage_trading_cycles_read ON public.trading_cycles FOR SELECT TO smartexit_cf_stage_reader USING (true);

    DROP POLICY IF EXISTS cf_stage_trade_executions_read ON public.trade_executions;
    CREATE POLICY cf_stage_trade_executions_read ON public.trade_executions FOR SELECT TO smartexit_cf_stage_reader USING (true);

    DROP POLICY IF EXISTS cf_stage_trade_lifecycle_events_read ON public.trade_lifecycle_events;
    CREATE POLICY cf_stage_trade_lifecycle_events_read ON public.trade_lifecycle_events FOR SELECT TO smartexit_cf_stage_reader USING (true);

    DROP POLICY IF EXISTS cf_stage_binance_demo_reconcil_read ON public.binance_demo_reconciliation_records;
    CREATE POLICY cf_stage_binance_demo_reconcil_read ON public.binance_demo_reconciliation_records FOR SELECT TO smartexit_cf_stage_reader USING (true);

    DROP POLICY IF EXISTS cf_stage_scanner_candidate_snapshots_read ON public.scanner_candidate_snapshots;
    CREATE POLICY cf_stage_scanner_candidate_snapshots_read ON public.scanner_candidate_snapshots FOR SELECT TO smartexit_cf_stage_reader USING (true);

    DROP POLICY IF EXISTS cf_stage_scanner_sync_state_read ON public.scanner_sync_state;
    CREATE POLICY cf_stage_scanner_sync_state_read ON public.scanner_sync_state FOR SELECT TO smartexit_cf_stage_reader USING (true);

    DROP POLICY IF EXISTS cf_stage_app_settings_read ON public.app_settings;
    CREATE POLICY cf_stage_app_settings_read ON public.app_settings FOR SELECT TO smartexit_cf_stage_reader USING (true);

    DROP POLICY IF EXISTS cf_stage_platform_settings_read ON public.platform_settings;
    CREATE POLICY cf_stage_platform_settings_read ON public.platform_settings FOR SELECT TO smartexit_cf_stage_reader USING (true);

    DROP POLICY IF EXISTS cf_stage_notification_system_settings_read ON public.notification_system_settings;
    CREATE POLICY cf_stage_notification_system_settings_read ON public.notification_system_settings FOR SELECT TO smartexit_cf_stage_reader USING (true);

    DROP POLICY IF EXISTS cf_stage_high_risk_signals_read ON public.high_risk_scalping_signals;
    CREATE POLICY cf_stage_high_risk_signals_read ON public.high_risk_scalping_signals FOR SELECT TO smartexit_cf_stage_reader USING (true);

    DROP POLICY IF EXISTS cf_stage_high_risk_settings_read ON public.high_risk_scalping_settings;
    CREATE POLICY cf_stage_high_risk_settings_read ON public.high_risk_scalping_settings FOR SELECT TO smartexit_cf_stage_reader USING (true);

    DROP POLICY IF EXISTS cf_stage_news_articles_read ON public.news_articles;
    CREATE POLICY cf_stage_news_articles_read ON public.news_articles FOR SELECT TO smartexit_cf_stage_reader USING (true);

    DROP POLICY IF EXISTS cf_stage_news_categories_read ON public.news_categories;
    CREATE POLICY cf_stage_news_categories_read ON public.news_categories FOR SELECT TO smartexit_cf_stage_reader USING (true);

    DROP POLICY IF EXISTS cf_stage_news_sources_read ON public.news_sources;
    CREATE POLICY cf_stage_news_sources_read ON public.news_sources FOR SELECT TO smartexit_cf_stage_reader USING (true);

    DROP POLICY IF EXISTS cf_stage_license_codes_read ON public.license_codes;
    CREATE POLICY cf_stage_license_codes_read ON public.license_codes FOR SELECT TO smartexit_cf_stage_reader USING (true);

    DROP POLICY IF EXISTS cf_stage_square_post_queue_read ON public.square_post_queue;
    CREATE POLICY cf_stage_square_post_queue_read ON public.square_post_queue FOR SELECT TO smartexit_cf_stage_reader USING (true);

    DROP POLICY IF EXISTS cf_stage_square_signal_events_read ON public.square_signal_events;
    CREATE POLICY cf_stage_square_signal_events_read ON public.square_signal_events FOR SELECT TO smartexit_cf_stage_reader USING (true);

    DROP POLICY IF EXISTS cf_stage_square_settings_read ON public.square_settings;
    CREATE POLICY cf_stage_square_settings_read ON public.square_settings FOR SELECT TO smartexit_cf_stage_reader USING (true);

    DROP POLICY IF EXISTS cf_stage_square_post_history_read ON public.square_post_history;
    CREATE POLICY cf_stage_square_post_history_read ON public.square_post_history FOR SELECT TO smartexit_cf_stage_reader USING (true);

    DROP POLICY IF EXISTS cf_stage_square_media_assets_read ON public.square_media_assets;
    CREATE POLICY cf_stage_square_media_assets_read ON public.square_media_assets FOR SELECT TO smartexit_cf_stage_reader USING (true);

    DROP POLICY IF EXISTS cf_stage_square_daily_quota_read ON public.square_daily_quota;
    CREATE POLICY cf_stage_square_daily_quota_read ON public.square_daily_quota FOR SELECT TO smartexit_cf_stage_reader USING (true);

    DROP POLICY IF EXISTS cf_stage_square_worker_heartbeats_read ON public.square_worker_heartbeats;
    CREATE POLICY cf_stage_square_worker_heartbeats_read ON public.square_worker_heartbeats FOR SELECT TO smartexit_cf_stage_reader USING (true);

    DROP POLICY IF EXISTS cf_stage_square_notification_events_read ON public.square_notification_events;
    CREATE POLICY cf_stage_square_notification_events_read ON public.square_notification_events FOR SELECT TO smartexit_cf_stage_reader USING (true);

    DROP POLICY IF EXISTS cf_stage_square_audit_logs_read ON public.square_audit_logs;
    CREATE POLICY cf_stage_square_audit_logs_read ON public.square_audit_logs FOR SELECT TO smartexit_cf_stage_reader USING (true);

    DROP POLICY IF EXISTS cf_stage_users_read ON public.users;
    CREATE POLICY cf_stage_users_read ON public.users FOR SELECT TO smartexit_cf_stage_reader USING (true);
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'smartexit_cf_customer_staging') THEN
    -- Customer read/write grants for smartexit_cf_customer_staging (AUTH_DATABASE_URL)
    GRANT USAGE ON SCHEMA public TO smartexit_cf_customer_staging;

    GRANT SELECT, INSERT, UPDATE, DELETE ON
      public.app_settings,
      public.scanner_sync_state,
      public.scanner_candidate_snapshots,
      public.market_signals,
      public.signal_events,
      public.signal_quality_decisions,
      public.signal_quality_decision_events,
      public.signal_persistence_failures,
      public.signal_user_entries,
      public.user_signal_notifications,
      public.user_signal_seen,
      public.user_notification_preferences,
      public.push_subscriptions,
      public.push_delivery_attempts,
      public.high_risk_scalping_signals,
      public.high_risk_scalping_preferences,
      public.high_risk_scalping_user_states,
      public.high_risk_scalping_notifications,
      public.news_notifications,
      public.news_user_preferences,
      public.user_trading_settings,
      public.user_strategy_settings,
      public.user_exchange_preferences,
      public.user_exchange_trading_settings
    TO smartexit_cf_customer_staging;

    -- Read-only tables for customer role (never write subscriptions, plans, license_codes, or credentials)
    GRANT SELECT ON
      public.signal_quality_settings,
      public.notification_system_settings,
      public.high_risk_scalping_settings,
      public.news_articles,
      public.news_categories,
      public.news_sources,
      public.signal_performance
    TO smartexit_cf_customer_staging;

    -- Allow updating x_handle on users (for /api/settings PATCH)
    GRANT UPDATE (x_handle) ON public.users TO smartexit_cf_customer_staging;

    -- Sequence USAGE for tables where customer role inserts
    GRANT USAGE ON SEQUENCE
      public.market_signals_id_seq,
      public.signal_events_id_seq,
      public.signal_quality_decisions_id_seq,
      public.signal_quality_decision_events_id_seq,
      public.signal_persistence_failures_id_seq,
      public.user_signal_notifications_id_seq,
      public.user_signal_seen_id_seq,
      public.push_subscriptions_id_seq,
      public.high_risk_scalping_signals_id_seq,
      public.high_risk_scalping_notifications_id_seq,
      public.news_notifications_id_seq
    TO smartexit_cf_customer_staging;

    -- RLS policies for smartexit_cf_customer_staging
    DROP POLICY IF EXISTS cf_customer_scanner_coin_configs_read ON public.scanner_coin_configs;
    CREATE POLICY cf_customer_scanner_coin_configs_read ON public.scanner_coin_configs FOR SELECT TO smartexit_cf_customer_staging USING (true);

    DROP POLICY IF EXISTS cf_customer_subscriptions_read ON public.subscriptions;
    CREATE POLICY cf_customer_subscriptions_read ON public.subscriptions FOR SELECT TO smartexit_cf_customer_staging USING (true);

    DROP POLICY IF EXISTS cf_customer_subscription_plans_read ON public.subscription_plans;
    CREATE POLICY cf_customer_subscription_plans_read ON public.subscription_plans FOR SELECT TO smartexit_cf_customer_staging USING (true);

    DROP POLICY IF EXISTS cf_customer_trading_cycles_read ON public.trading_cycles;
    CREATE POLICY cf_customer_trading_cycles_read ON public.trading_cycles FOR SELECT TO smartexit_cf_customer_staging USING (true);

    DROP POLICY IF EXISTS cf_customer_trade_executions_read ON public.trade_executions;
    CREATE POLICY cf_customer_trade_executions_read ON public.trade_executions FOR SELECT TO smartexit_cf_customer_staging USING (true);

    DROP POLICY IF EXISTS cf_customer_signal_quality_settings_read ON public.signal_quality_settings;
    CREATE POLICY cf_customer_signal_quality_settings_read ON public.signal_quality_settings FOR SELECT TO smartexit_cf_customer_staging USING (true);

    DROP POLICY IF EXISTS cf_customer_notification_system_settings_read ON public.notification_system_settings;
    CREATE POLICY cf_customer_notification_system_settings_read ON public.notification_system_settings FOR SELECT TO smartexit_cf_customer_staging USING (true);

    DROP POLICY IF EXISTS cf_customer_high_risk_settings_read ON public.high_risk_scalping_settings;
    CREATE POLICY cf_customer_high_risk_settings_read ON public.high_risk_scalping_settings FOR SELECT TO smartexit_cf_customer_staging USING (true);

    DROP POLICY IF EXISTS cf_customer_news_articles_read ON public.news_articles;
    CREATE POLICY cf_customer_news_articles_read ON public.news_articles FOR SELECT TO smartexit_cf_customer_staging USING (true);

    DROP POLICY IF EXISTS cf_customer_news_categories_read ON public.news_categories;
    CREATE POLICY cf_customer_news_categories_read ON public.news_categories FOR SELECT TO smartexit_cf_customer_staging USING (true);

    DROP POLICY IF EXISTS cf_customer_news_sources_read ON public.news_sources;
    CREATE POLICY cf_customer_news_sources_read ON public.news_sources FOR SELECT TO smartexit_cf_customer_staging USING (true);

    DROP POLICY IF EXISTS cf_customer_signal_performance_read ON public.signal_performance;
    CREATE POLICY cf_customer_signal_performance_read ON public.signal_performance FOR SELECT TO smartexit_cf_customer_staging USING (true);

    DROP POLICY IF EXISTS cf_customer_app_settings_all ON public.app_settings;
    CREATE POLICY cf_customer_app_settings_all ON public.app_settings FOR ALL TO smartexit_cf_customer_staging USING (true) WITH CHECK (true);

    DROP POLICY IF EXISTS cf_customer_scanner_sync_state_all ON public.scanner_sync_state;
    CREATE POLICY cf_customer_scanner_sync_state_all ON public.scanner_sync_state FOR ALL TO smartexit_cf_customer_staging USING (true) WITH CHECK (true);

    DROP POLICY IF EXISTS cf_customer_scanner_candidate_snapshots_all ON public.scanner_candidate_snapshots;
    CREATE POLICY cf_customer_scanner_candidate_snapshots_all ON public.scanner_candidate_snapshots FOR ALL TO smartexit_cf_customer_staging USING (true) WITH CHECK (true);

    DROP POLICY IF EXISTS cf_customer_market_signals_all ON public.market_signals;
    CREATE POLICY cf_customer_market_signals_all ON public.market_signals FOR ALL TO smartexit_cf_customer_staging USING (true) WITH CHECK (true);

    DROP POLICY IF EXISTS cf_customer_signal_events_all ON public.signal_events;
    CREATE POLICY cf_customer_signal_events_all ON public.signal_events FOR ALL TO smartexit_cf_customer_staging USING (true) WITH CHECK (true);

    DROP POLICY IF EXISTS cf_customer_signal_quality_decisions_all ON public.signal_quality_decisions;
    CREATE POLICY cf_customer_signal_quality_decisions_all ON public.signal_quality_decisions FOR ALL TO smartexit_cf_customer_staging USING (true) WITH CHECK (true);

    DROP POLICY IF EXISTS cf_customer_signal_quality_decision_events_all ON public.signal_quality_decision_events;
    CREATE POLICY cf_customer_signal_quality_decision_events_all ON public.signal_quality_decision_events FOR ALL TO smartexit_cf_customer_staging USING (true) WITH CHECK (true);

    DROP POLICY IF EXISTS cf_customer_signal_persistence_failures_all ON public.signal_persistence_failures;
    CREATE POLICY cf_customer_signal_persistence_failures_all ON public.signal_persistence_failures FOR ALL TO smartexit_cf_customer_staging USING (true) WITH CHECK (true);

    DROP POLICY IF EXISTS cf_customer_signal_user_entries_all ON public.signal_user_entries;
    CREATE POLICY cf_customer_signal_user_entries_all ON public.signal_user_entries FOR ALL TO smartexit_cf_customer_staging USING (true) WITH CHECK (true);

    DROP POLICY IF EXISTS cf_customer_user_signal_notifications_all ON public.user_signal_notifications;
    CREATE POLICY cf_customer_user_signal_notifications_all ON public.user_signal_notifications FOR ALL TO smartexit_cf_customer_staging USING (true) WITH CHECK (true);

    DROP POLICY IF EXISTS cf_customer_user_signal_seen_all ON public.user_signal_seen;
    CREATE POLICY cf_customer_user_signal_seen_all ON public.user_signal_seen FOR ALL TO smartexit_cf_customer_staging USING (true) WITH CHECK (true);

    DROP POLICY IF EXISTS cf_customer_user_notification_preferences_all ON public.user_notification_preferences;
    CREATE POLICY cf_customer_user_notification_preferences_all ON public.user_notification_preferences FOR ALL TO smartexit_cf_customer_staging USING (true) WITH CHECK (true);

    DROP POLICY IF EXISTS cf_customer_push_subscriptions_all ON public.push_subscriptions;
    CREATE POLICY cf_customer_push_subscriptions_all ON public.push_subscriptions FOR ALL TO smartexit_cf_customer_staging USING (true) WITH CHECK (true);

    DROP POLICY IF EXISTS cf_customer_push_delivery_attempts_all ON public.push_delivery_attempts;
    CREATE POLICY cf_customer_push_delivery_attempts_all ON public.push_delivery_attempts FOR ALL TO smartexit_cf_customer_staging USING (true) WITH CHECK (true);

    DROP POLICY IF EXISTS cf_customer_high_risk_signals_all ON public.high_risk_scalping_signals;
    CREATE POLICY cf_customer_high_risk_signals_all ON public.high_risk_scalping_signals FOR ALL TO smartexit_cf_customer_staging USING (true) WITH CHECK (true);

    DROP POLICY IF EXISTS cf_customer_high_risk_preferences_all ON public.high_risk_scalping_preferences;
    CREATE POLICY cf_customer_high_risk_preferences_all ON public.high_risk_scalping_preferences FOR ALL TO smartexit_cf_customer_staging USING (true) WITH CHECK (true);

    DROP POLICY IF EXISTS cf_customer_high_risk_user_states_all ON public.high_risk_scalping_user_states;
    CREATE POLICY cf_customer_high_risk_user_states_all ON public.high_risk_scalping_user_states FOR ALL TO smartexit_cf_customer_staging USING (true) WITH CHECK (true);

    DROP POLICY IF EXISTS cf_customer_high_risk_notifications_all ON public.high_risk_scalping_notifications;
    CREATE POLICY cf_customer_high_risk_notifications_all ON public.high_risk_scalping_notifications FOR ALL TO smartexit_cf_customer_staging USING (true) WITH CHECK (true);

    DROP POLICY IF EXISTS cf_customer_news_notifications_all ON public.news_notifications;
    CREATE POLICY cf_customer_news_notifications_all ON public.news_notifications FOR ALL TO smartexit_cf_customer_staging USING (true) WITH CHECK (true);

    DROP POLICY IF EXISTS cf_customer_news_user_preferences_all ON public.news_user_preferences;
    CREATE POLICY cf_customer_news_user_preferences_all ON public.news_user_preferences FOR ALL TO smartexit_cf_customer_staging USING (true) WITH CHECK (true);

    DROP POLICY IF EXISTS cf_customer_user_trading_settings_all ON public.user_trading_settings;
    CREATE POLICY cf_customer_user_trading_settings_all ON public.user_trading_settings FOR ALL TO smartexit_cf_customer_staging USING (true) WITH CHECK (true);

    DROP POLICY IF EXISTS cf_customer_user_strategy_settings_all ON public.user_strategy_settings;
    CREATE POLICY cf_customer_user_strategy_settings_all ON public.user_strategy_settings FOR ALL TO smartexit_cf_customer_staging USING (true) WITH CHECK (true);

    DROP POLICY IF EXISTS cf_customer_user_exchange_preferences_all ON public.user_exchange_preferences;
    CREATE POLICY cf_customer_user_exchange_preferences_all ON public.user_exchange_preferences FOR ALL TO smartexit_cf_customer_staging USING (true) WITH CHECK (true);

    DROP POLICY IF EXISTS cf_customer_user_exchange_trading_settings_all ON public.user_exchange_trading_settings;
    CREATE POLICY cf_customer_user_exchange_trading_settings_all ON public.user_exchange_trading_settings FOR ALL TO smartexit_cf_customer_staging USING (true) WITH CHECK (true);
  END IF;
END $$;
