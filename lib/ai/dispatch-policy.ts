export type AiDispatchSettings = {
  emergency_stop: boolean;
  external_calls_enabled: boolean;
  daily_request_limit: number;
  daily_token_limit: number;
  daily_spend_limit_usd: number | string;
};

export function isAiDispatchAllowed(input: {
  settings: AiDispatchSettings | null;
  environmentEnabled: boolean;
  estimatedRequestCostUsd: number;
  freeEligibilityVerified: boolean;
  freeUseAuthorized: boolean;
  paidCallsAuthorized?: boolean;
}): boolean {
  const { settings } = input;
  if (!settings || !input.environmentEnabled ||
      settings.emergency_stop ||
      !settings.external_calls_enabled ||
      settings.daily_request_limit < 1 ||
      settings.daily_token_limit < 1 ||
      !Number.isFinite(input.estimatedRequestCostUsd) ||
      input.estimatedRequestCostUsd < 0) {
    return false;
  }

  const spendLimit = Number(settings.daily_spend_limit_usd);
  if (!Number.isFinite(spendLimit) || spendLimit < 0) return false;

  if (input.estimatedRequestCostUsd === 0) {
    return input.freeEligibilityVerified &&
      input.freeUseAuthorized;
  }

  if (input.paidCallsAuthorized === false) {
    return false;
  }

  return spendLimit > 0 &&
    input.estimatedRequestCostUsd <= spendLimit;
}
