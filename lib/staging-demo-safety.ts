export function isStagingDemoAutoEntryEnabled(): boolean {
  const deploymentEnvironment = process.env.SMARTEXIT_DEPLOYMENT_ENV?.trim().toLowerCase();
  if (!deploymentEnvironment) return false;
  return deploymentEnvironment !== 'staging' ||
    process.env.SMARTEXIT_STAGING_DEMO_AUTO_ENTRIES_ENABLED === 'true';
}
