SELECT
  to_regclass('public.signal_quality_decisions') AS signal_quality_decisions,
  EXISTS (
    SELECT 1
      FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = 'signal_quality_decisions'
       AND column_name = 'decision_status'
       AND data_type = 'character varying'
  ) AS decision_status_column_present,
  EXISTS (
    SELECT 1
      FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = 'signal_quality_decisions'
       AND column_name = 'risk_flags'
       AND data_type = 'jsonb'
  ) AS risk_flags_column_present;

SELECT decision_status, COUNT(*) AS decisions
  FROM public.signal_quality_decisions
 GROUP BY decision_status
 ORDER BY decision_status;
