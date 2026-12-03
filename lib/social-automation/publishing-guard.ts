export function isCurrentSquareSettingsVersion(queueVersion: number, activeVersion: number): boolean {
  return Number.isSafeInteger(queueVersion)
    && Number.isSafeInteger(activeVersion)
    && queueVersion === activeVersion;
}
