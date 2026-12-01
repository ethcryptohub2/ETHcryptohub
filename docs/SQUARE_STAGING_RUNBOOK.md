# Binance Square Staging Integration and Worker Runbook

## Status and safety boundary

This is a preparation checklist only. No migration, staging service, credential, external publishing request, or deployment has been exercised as part of this work. Do not use a Production database or service. Keep `publishing_mode=DRY_RUN` and `master_auto_trigger=false`; never put an API key in chat, logs, source control, or a browser-readable response. Trailing-event publication remains hard-disabled until its source and mapping are verified.

The worker requires a continuously running Node.js process, PostgreSQL connectivity, outbound access for public market candles, and a compatible `sharp` runtime. Do not assume Render or Northflank offers a suitable free always-on background worker: confirm current service limits and sleep/restart behavior before selecting a host. Do not purchase a plan or substitute a sleeping web service.

## Preconditions

- Obtain explicit authorization naming the staging project and database. Verify its project reference and database endpoint independently; compare both against the Production identifiers and stop on any ambiguity.
- Confirm the deployment uses staging-only database credentials and has no Production connection string in its environment.
- Confirm the selected host can run `node --import tsx scripts/square-publisher-worker.mjs` as a persistent background process on its free tier, including outbound HTTPS, available memory/CPU, restart policy, and `sharp` native compatibility.
- Keep secrets in the host's protected environment/secret store. Required secrets are not collected or configured by this runbook.
- Review all four additive Square migrations and the matching read-only SQL under `supabase/verification/` before any authorized staging application.
- Take and verify a restorable staging backup before applying migrations. Do not include production data or modify historical signals/trades.

## Staging migration gate

1. Stop any Square worker and confirm no Square job is being processed.
2. Verify the database endpoint is the authorized Staging endpoint, not Production.
3. Apply only the reviewed additive Square migrations after separate authorization. Migration application is not authorized by this document.
4. Run each matching verification SQL file read-only. Confirm RLS is enabled, browser roles have no table grants, `service_role` has required privileges, queue and notification columns/constraints exist, both queue/history status columns are at least 32 characters wide, and all trailing toggles are false.
5. Confirm the settings singleton is `DRY_RUN` with Auto Trigger off before starting a worker. Do not seed or backfill queue events from historical signal rows.
6. On any mismatch, stop and retain the evidence; do not attempt an improvised repair or touch historical financial records.

## Worker deployment and restart acceptance

1. Deploy only the worker process to the confirmed free Staging service; do not deploy the web app or worker to Production as part of this acceptance.
2. Set `SQUARE_WORKER_ID` to a non-secret stable identifier. Supply only the staging database connection through the host's protected secret settings.
3. Leave any Square API credential unconfigured. Leave Auto Trigger off and mode at DRY RUN. Never test public publication on this worker.
4. Verify the process starts, writes a fresh heartbeat, increments `claimed_jobs` when it claims a fixture, and reports errors without exposing credentials or customer execution data.
5. Confirm the host restarts the process after a controlled stop and that heartbeat resumes.
6. Use isolated, explicitly labeled staging signal fixtures only. Verify one pre-submission crashed lease becomes retryable and one post-submission-start lease becomes `UNKNOWN_SUBMISSION_OUTCOME` and is not retried. Remove or terminally mark only those test fixtures after owner review; preserve all historical records.
7. Measure queue-to-dry-run-history latency from timestamps, worker memory/CPU over a representative idle and fixture-processing interval, and chart-render compatibility. Record the actual observations; do not infer them from local tests.
8. Confirm no request to `/content/add` occurs. A mock publisher may be used for publication-path tests; a live API key and a public post are outside this runbook.

## Transition and Admin acceptance checklist

- Use isolated fixtures for Standard and High-Risk sources and verify the source event and durable queue row commit or roll back together.
- Verify mappings for `NEW_SIGNAL`/`SIGNAL_GENERATED` → `ENTRY_READY`, entry trigger, TP1/TP2/TP3, SL, expiry, and cancellation. Treat observations as public market-data milestones, not confirmed fills. Verify no private customer execution details enter payloads or posts.
- Verify `PENDING` and `AWAITING ENTRY` are never published as actionable events; no historical backfill is generated.
- Verify the Admin's IANA time-zone schedule across a DST boundary; nonexistent local start hours are deferred to the next valid configured window.
- Verify the signal snapshot stores exact persisted Entry, SL, TP1, TP2, TP3 decimal strings. Confirm chart candle close times do not exceed the event timestamp. Check a LONG and SHORT 1080×1080 chart for candles, legible levels, watermark, illustrative projection area, and green-up/red-down arrows.
- As Admin, verify dashboard access, masked-key status, settings read/save/reload, notification preferences/history, event toggles, templates, hashtags/cashtags, schedule, chart controls, queue/history/export, quota counters, and worker status. Do not configure real credentials.
- As an ordinary customer and without a session, verify dashboard redirects and every Square Admin API returns 403/401 respectively.
- Verify Emergency Stop, mode, approval, Auto Trigger, event/strategy/direction toggles, signal age, quota, and worker lease are rechecked before a public submission. Keep the system in DRY RUN and use mocks only.
- Confirm trailing activation/update/exit remain disabled regardless of dashboard or database toggle values.

## Rollback and incident response

- If any worker, migration, or settings check fails, stop the worker first. Set the Staging Emergency Stop and Auto Trigger off and retain DRY RUN.
- Preserve queue rows, notification events, logs, and the staging backup for investigation. Do not clear the queue or delete signal/history rows.
- Revert the worker application to the last reviewed feature commit if needed. The additive schema can remain in place; do not drop columns or tables as an automatic rollback.
- Treat any post-submission ambiguity as `UNKNOWN_SUBMISSION_OUTCOME`. Reconcile manually before any retry; never retry an uncertain post.
- Escalate host instability, missing free-tier continuous processing, unexpected Production identifiers, or uncertain API behavior as blockers. Do not solve these by purchasing a service or enabling public posting.

## Separate owner approvals

Staging migration application, staging deployment, credential configuration, changing mode/Auto Trigger, and any controlled public post each require their own explicit owner authorization. Approval of one does not authorize the others.
