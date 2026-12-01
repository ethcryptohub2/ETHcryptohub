SELECT extname, extversion
  FROM pg_extension
 WHERE extname = 'pg_cron';

SELECT table_name
  FROM information_schema.tables
 WHERE table_schema = 'public'
   AND table_name IN ('news_deleted_tombstones', 'retention_cleanup_runs')
 ORDER BY table_name;

SELECT jobid, jobname, schedule, command, active
  FROM cron.job
 WHERE jobname = 'smartexit_24h_data_retention_cleanup';

SELECT public.run_24h_data_retention_cleanup(500, true) AS dry_run_summary;
