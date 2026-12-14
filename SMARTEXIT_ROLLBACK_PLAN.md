# SmartExit Staging Rollback Plan

1. Use the previous Cloudflare deployment version `4bf7bcd010d7fed1bd45e858ffa3eef6ec8461c5` only as the rollback baseline if required.
2. Redeploy the prior known Staging commit using the Cloudflare Staging account and `npx wrangler deploy --keep-vars`.
3. Verify `/_version`, `/api/environment`, `/api/health`, and unauthorized route responses.
4. Keep trading, Demo dispatch, background workers, and Square publishing disabled.
5. Do not modify or roll back any Production database or deployment.
