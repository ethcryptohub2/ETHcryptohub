export interface SquarePublishingSchedule {
  enabled: boolean;
  daysOfWeek: number[];
  startHour: number;
  endHour: number;
}

const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];

export function normalizeSquarePublishingSchedule(value: unknown): SquarePublishingSchedule {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Publishing schedule settings are invalid.');
  }

  const record = value as Record<string, unknown>;
  if (record['24x7'] === true) {
    return { enabled: false, daysOfWeek: ALL_DAYS, startHour: 0, endHour: 24 };
  }

  const daysOfWeek = record.daysOfWeek;
  const startHour = record.startHour;
  const endHour = record.endHour;
  const enabled = record.enabled;
  if (typeof enabled !== 'boolean'
    || !Array.isArray(daysOfWeek)
    || !daysOfWeek.every((day) => Number.isInteger(day) && day >= 0 && day <= 6)
    || !Number.isInteger(startHour) || Number(startHour) < 0 || Number(startHour) > 23
    || !Number.isInteger(endHour) || Number(endHour) < 1 || Number(endHour) > 24
    || Number(startHour) >= Number(endHour)
    || (enabled && daysOfWeek.length === 0)) {
    throw new Error('Publishing schedule settings are invalid.');
  }

  return {
    enabled,
    daysOfWeek: [...new Set(daysOfWeek as number[])].sort((a, b) => a - b),
    startHour: Number(startHour),
    endHour: Number(endHour),
  };
}

export function nextSquarePublishingWindow(
  value: unknown,
  now: Date = new Date(),
): Date | null {
  const schedule = normalizeSquarePublishingSchedule(value);
  if (!schedule.enabled) return null;

  const currentHour = now.getUTCHours() + now.getUTCMinutes() / 60;
  if (schedule.daysOfWeek.includes(now.getUTCDay())
    && currentHour >= schedule.startHour
    && currentHour < schedule.endHour) {
    return null;
  }

  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  for (let offset = 0; offset <= 7; offset++) {
    const candidateDay = new Date(midnight + offset * 24 * 60 * 60 * 1000);
    if (!schedule.daysOfWeek.includes(candidateDay.getUTCDay())) continue;
    const candidate = new Date(midnight + offset * 24 * 60 * 60 * 1000 + schedule.startHour * 60 * 60 * 1000);
    if (candidate.getTime() > now.getTime()) return candidate;
  }
  throw new Error('No future publishing window is available.');
}
