-- SmartExit Adaptive Profit Protection — Progressive Stop-Loss Upgrade
-- Migration: 202611290002_adaptive_profit_protection.sql

-- 1. Create Settings Table for Adaptive Profit Protection
CREATE TABLE IF NOT EXISTS public.adaptive_protection_settings (
    id INTEGER PRIMARY KEY DEFAULT 1,
    master_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    shadow_mode BOOLEAN NOT NULL DEFAULT TRUE,
    emergency_stop_kill_switch BOOLEAN NOT NULL DEFAULT FALSE,
    allowed_user_ids INTEGER[] NOT NULL DEFAULT '{}',
    standard_strategy_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    high_risk_strategy_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    threshold_25_risk_reduction_pct NUMERIC(5, 2) NOT NULL DEFAULT 50.00,
    threshold_50_breakeven_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    fee_adjusted_breakeven_buffer_pct NUMERIC(5, 3) NOT NULL DEFAULT 0.100,
    threshold_75_lock_distance_pct NUMERIC(5, 2) NOT NULL DEFAULT 10.00,
    threshold_90_lock_distance_pct NUMERIC(5, 2) NOT NULL DEFAULT 40.00,
    min_sl_adjustment_interval_seconds INTEGER NOT NULL DEFAULT 15,
    min_price_movement_pct NUMERIC(5, 3) NOT NULL DEFAULT 0.100,
    trailing_callback_rate NUMERIC(5, 2) NOT NULL DEFAULT 1.00,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT single_row_settings CHECK (id = 1)
);

-- Seed initial default configuration row
INSERT INTO public.adaptive_protection_settings (
    id, master_enabled, shadow_mode, emergency_stop_kill_switch,
    allowed_user_ids, standard_strategy_enabled, high_risk_strategy_enabled,
    threshold_25_risk_reduction_pct, threshold_50_breakeven_enabled, fee_adjusted_breakeven_buffer_pct,
    threshold_75_lock_distance_pct, threshold_90_lock_distance_pct,
    min_sl_adjustment_interval_seconds, min_price_movement_pct, trailing_callback_rate
) VALUES (
    1, FALSE, TRUE, FALSE,
    '{}', TRUE, TRUE,
    50.00, TRUE, 0.100,
    10.00, 40.00,
    15, 0.100, 1.00
) ON CONFLICT (id) DO NOTHING;

-- 2. Add Progressive Tracking Columns to trade_executions
ALTER TABLE public.trade_executions
    ADD COLUMN IF NOT EXISTS max_favorable_progress NUMERIC(8, 4) DEFAULT 0,
    ADD COLUMN IF NOT EXISTS max_favorable_price NUMERIC(30, 12),
    ADD COLUMN IF NOT EXISTS mfe_percent NUMERIC(10, 4) DEFAULT 0,
    ADD COLUMN IF NOT EXISTS progressive_sl_stage VARCHAR(32) DEFAULT 'STAGE_0_ENTRY',
    ADD COLUMN IF NOT EXISTS progressive_sl_price NUMERIC(30, 12),
    ADD COLUMN IF NOT EXISTS last_progressive_sl_update_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS progressive_sl_order_id VARCHAR(64),
    ADD COLUMN IF NOT EXISTS progressive_sl_client_algo_id VARCHAR(64);

-- 3. Indexes for efficient lookup
CREATE INDEX IF NOT EXISTS trade_executions_progressive_stage_idx
    ON public.trade_executions (progressive_sl_stage)
    WHERE execution_status IN ('PROTECTED', 'ENTRY_FILLED');

-- 4. Enable RLS and grant read access to authenticated
ALTER TABLE public.adaptive_protection_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.adaptive_protection_settings FROM anon;
GRANT SELECT ON public.adaptive_protection_settings TO authenticated;
