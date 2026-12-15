-- Staging-only least-privilege grants for subscription extension, plan updates,
-- license code generation, and customer license code redemption via smartexit_cf_customer_staging.
-- NOT applied automatically; requires owner review and approval.

BEGIN;

GRANT SELECT, INSERT, UPDATE ON public.subscription_admin_rate_limits TO smartexit_cf_customer_staging;
GRANT SELECT, INSERT, UPDATE ON public.subscription_activation_attempts TO smartexit_cf_customer_staging;
GRANT SELECT, INSERT, UPDATE ON public.subscriptions TO smartexit_cf_customer_staging;
GRANT SELECT, UPDATE ON public.subscription_plans TO smartexit_cf_customer_staging;
GRANT SELECT, INSERT, UPDATE ON public.license_codes TO smartexit_cf_customer_staging;
GRANT SELECT, INSERT ON public.subscription_transactions TO smartexit_cf_customer_staging;
GRANT SELECT, INSERT ON public.subscription_audit_log TO smartexit_cf_customer_staging;

GRANT USAGE, SELECT ON SEQUENCE public.subscriptions_id_seq TO smartexit_cf_customer_staging;
GRANT USAGE, SELECT ON SEQUENCE public.subscription_plans_id_seq TO smartexit_cf_customer_staging;
GRANT USAGE, SELECT ON SEQUENCE public.license_codes_id_seq TO smartexit_cf_customer_staging;
GRANT USAGE, SELECT ON SEQUENCE public.subscription_transactions_id_seq TO smartexit_cf_customer_staging;
GRANT USAGE, SELECT ON SEQUENCE public.subscription_audit_log_id_seq TO smartexit_cf_customer_staging;

-- subscription_admin_rate_limits (SELECT, INSERT, UPDATE)
DROP POLICY IF EXISTS cf_customer_subscription_admin_rate_limits_rw ON public.subscription_admin_rate_limits;
DROP POLICY IF EXISTS cf_customer_subscription_admin_rate_limits_select ON public.subscription_admin_rate_limits;
DROP POLICY IF EXISTS cf_customer_subscription_admin_rate_limits_insert ON public.subscription_admin_rate_limits;
DROP POLICY IF EXISTS cf_customer_subscription_admin_rate_limits_update ON public.subscription_admin_rate_limits;
CREATE POLICY cf_customer_subscription_admin_rate_limits_select ON public.subscription_admin_rate_limits FOR SELECT TO smartexit_cf_customer_staging USING (true);
CREATE POLICY cf_customer_subscription_admin_rate_limits_insert ON public.subscription_admin_rate_limits FOR INSERT TO smartexit_cf_customer_staging WITH CHECK (true);
CREATE POLICY cf_customer_subscription_admin_rate_limits_update ON public.subscription_admin_rate_limits FOR UPDATE TO smartexit_cf_customer_staging USING (true) WITH CHECK (true);

-- subscription_activation_attempts (SELECT, INSERT, UPDATE)
DROP POLICY IF EXISTS cf_customer_subscription_activation_attempts_rw ON public.subscription_activation_attempts;
DROP POLICY IF EXISTS cf_customer_subscription_activation_attempts_select ON public.subscription_activation_attempts;
DROP POLICY IF EXISTS cf_customer_subscription_activation_attempts_insert ON public.subscription_activation_attempts;
DROP POLICY IF EXISTS cf_customer_subscription_activation_attempts_update ON public.subscription_activation_attempts;
CREATE POLICY cf_customer_subscription_activation_attempts_select ON public.subscription_activation_attempts FOR SELECT TO smartexit_cf_customer_staging USING (true);
CREATE POLICY cf_customer_subscription_activation_attempts_insert ON public.subscription_activation_attempts FOR INSERT TO smartexit_cf_customer_staging WITH CHECK (true);
CREATE POLICY cf_customer_subscription_activation_attempts_update ON public.subscription_activation_attempts FOR UPDATE TO smartexit_cf_customer_staging USING (true) WITH CHECK (true);

-- subscriptions (SELECT, INSERT, UPDATE — no DELETE)
DROP POLICY IF EXISTS cf_customer_subscriptions_rw ON public.subscriptions;
DROP POLICY IF EXISTS cf_customer_subscriptions_insert ON public.subscriptions;
DROP POLICY IF EXISTS cf_customer_subscriptions_update ON public.subscriptions;
CREATE POLICY cf_customer_subscriptions_insert ON public.subscriptions FOR INSERT TO smartexit_cf_customer_staging WITH CHECK (true);
CREATE POLICY cf_customer_subscriptions_update ON public.subscriptions FOR UPDATE TO smartexit_cf_customer_staging USING (true) WITH CHECK (true);

-- subscription_plans (SELECT already exists; UPDATE only for admin price/active toggles)
DROP POLICY IF EXISTS cf_customer_subscription_plans_rw ON public.subscription_plans;
DROP POLICY IF EXISTS cf_customer_subscription_plans_update ON public.subscription_plans;
CREATE POLICY cf_customer_subscription_plans_update ON public.subscription_plans FOR UPDATE TO smartexit_cf_customer_staging USING (true) WITH CHECK (true);

-- license_codes (SELECT, INSERT, UPDATE — no DELETE)
DROP POLICY IF EXISTS cf_customer_license_codes_rw ON public.license_codes;
DROP POLICY IF EXISTS cf_customer_license_codes_select ON public.license_codes;
DROP POLICY IF EXISTS cf_customer_license_codes_insert ON public.license_codes;
DROP POLICY IF EXISTS cf_customer_license_codes_update ON public.license_codes;
CREATE POLICY cf_customer_license_codes_select ON public.license_codes FOR SELECT TO smartexit_cf_customer_staging USING (true);
CREATE POLICY cf_customer_license_codes_insert ON public.license_codes FOR INSERT TO smartexit_cf_customer_staging WITH CHECK (true);
CREATE POLICY cf_customer_license_codes_update ON public.license_codes FOR UPDATE TO smartexit_cf_customer_staging USING (true) WITH CHECK (true);

-- subscription_transactions (append-only: SELECT, INSERT)
DROP POLICY IF EXISTS cf_customer_subscription_transactions_rw ON public.subscription_transactions;
DROP POLICY IF EXISTS cf_customer_subscription_transactions_select ON public.subscription_transactions;
DROP POLICY IF EXISTS cf_customer_subscription_transactions_insert ON public.subscription_transactions;
CREATE POLICY cf_customer_subscription_transactions_select ON public.subscription_transactions FOR SELECT TO smartexit_cf_customer_staging USING (true);
CREATE POLICY cf_customer_subscription_transactions_insert ON public.subscription_transactions FOR INSERT TO smartexit_cf_customer_staging WITH CHECK (true);

-- subscription_audit_log (append-only: SELECT, INSERT)
DROP POLICY IF EXISTS cf_customer_subscription_audit_log_rw ON public.subscription_audit_log;
DROP POLICY IF EXISTS cf_customer_subscription_audit_log_select ON public.subscription_audit_log;
DROP POLICY IF EXISTS cf_customer_subscription_audit_log_insert ON public.subscription_audit_log;
CREATE POLICY cf_customer_subscription_audit_log_select ON public.subscription_audit_log FOR SELECT TO smartexit_cf_customer_staging USING (true);
CREATE POLICY cf_customer_subscription_audit_log_insert ON public.subscription_audit_log FOR INSERT TO smartexit_cf_customer_staging WITH CHECK (true);

COMMIT;
