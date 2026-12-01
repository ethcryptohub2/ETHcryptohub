export interface SquarePublishingSchedule {
  enabled: boolean;
  daysOfWeek: number[];
  startHour: number;
  endHour: number;
  timeZone: string;
}

const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

type ZonedParts = { year: number; month: number; day: number; hour: number; minute: number; weekday: number };

function readZonedParts(date: Date, formatter: Intl.DateTimeFormat): ZonedParts {
  const parts = Object.fromEntries(formatter.formatToParts(date).map((part) => [part.type, part.value]));
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    weekday: WEEKDAYS.indexOf(parts.weekday ?? ''),
  };
}

function localHourToInstant(
  year: number,
  month: number,
  day: number,
  hour: number,
  formatter: Intl.DateTimeFormat,
): Date | null {
  const desiredWallTime = Date.UTC(year, month - 1, day, hour);
  let candidate = desiredWallTime;
  for (let attempt = 0; attempt < 5; attempt++) {
    const observed = readZonedParts(new Date(candidate), formatter);
    const observedWallTime = Date.UTC(observed.year, observed.month - 1, observed.day, observed.hour, observed.minute);
    const correction = desiredWallTime - observedWallTime;
    if (correction === 0) return new Date(candidate);
    candidate += correction;
  }
  return null;
}

export function normalizeSquarePublishingSchedule(value: unknown): SquarePublishingSchedule {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Publishing schedule settings are invalid.');
  }

  const record = value as Record<string, unknown>;
  if (record['24x7'] === true) {
    return { enabled: false, daysOfWeek: ALL_DAYS, startHour: 0, endHour: 24, timeZone: 'UTC' };
  }

  const daysOfWeek = record.daysOfWeek;
  const startHour = record.startHour;
  const endHour = record.endHour;
  const enabled = record.enabled;
  const timeZone = record.timeZone ?? 'UTC';
  const timeZoneValue = typeof timeZone === 'string' ? timeZone : '';
  let validTimeZone = timeZoneValue.length > 0;
  if (validTimeZone) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: timeZoneValue }).format(new Date(0));
    } catch {
      validTimeZone = false;
    }
  }
  if (typeof enabled !== 'boolean'
    || !Array.isArray(daysOfWeek)
    || !daysOfWeek.every((day) => Number.isInteger(day) && day >= 0 && day <= 6)
    || !Number.isInteger(startHour) || Number(startHour) < 0 || Number(startHour) > 23
    || !Number.isInteger(endHour) || Number(endHour) < 1 || Number(endHour) > 24
    || Number(startHour) >= Number(endHour)
    || (enabled && daysOfWeek.length === 0)
    || !validTimeZone) {
    throw new Error('Publishing schedule settings are invalid.');
  }

  return {
    enabled,
    daysOfWeek: [...new Set(daysOfWeek as number[])].sort((a, b) => a - b),
    startHour: Number(startHour),
    endHour: Number(endHour),
    timeZone: timeZoneValue,
  };
}

export function nextSquarePublishingWindow(
  value: unknown,
  now: Date = new Date(),
): Date | null {
  const schedule = normalizeSquarePublishingSchedule(value);
  if (!schedule.enabled) return null;

  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: schedule.timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    weekday: 'short',
    hour: 'numeric',
    minute: 'numeric',
    hourCycle: 'h23',
  });
  const current = readZonedParts(now, formatter);
  const currentHour = current.hour + current.minute / 60;
  if (schedule.daysOfWeek.includes(current.weekday)
    && currentHour >= schedule.startHour
    && currentHour < schedule.endHour) {
    return null;
  }

  const localMidnight = Date.UTC(current.year, current.month - 1, current.day);
  for (let offset = 0; offset <= 7; offset++) {
    const date = new Date(localMidnight + offset * 24 * 60 * 60 * 1000);
    const weekday = date.getUTCDay();
    if (!schedule.daysOfWeek.includes(weekday)) continue;
    const candidate = localHourToInstant(
      date.getUTCFullYear(),
      date.getUTCMonth() + 1,
      date.getUTCDate(),
      schedule.startHour,
      formatter,
    );
    if (candidate && candidate.getTime() > now.getTime()) return candidate;
  }
  throw new Error('No future publishing window is available.');
}
