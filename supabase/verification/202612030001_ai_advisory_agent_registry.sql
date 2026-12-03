SELECT agent_name,agent_role,priority,enabled,schedule_interval_seconds,quota_daily
FROM public.ai_advisory_agents
ORDER BY priority,agent_name;

SELECT to_regclass('public.ai_advisory_agent_runs') AS agent_runs_table,
       relrowsecurity
FROM pg_class
WHERE oid=to_regclass('public.ai_advisory_agent_runs');
