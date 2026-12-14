# SmartExit Staging Rollback Plan

1. Use the previous verified Staging commit `f29c27c3b6ae56dd86847b5f5ba705d8f384164e` only as the rollback baseline if required.
2. Redeploy the prior known Staging commit using the Cloudflare Staging account and `npx wrangler deploy --keep-vars`.
3. Verify `/_version`, `/api/environment`, `/api/health`, and unauthorized route responses.
4. Keep trading, Demo dispatch, background workers, and Square publishing disabled.
5. Do not modify or roll back any Production database or deployment.
