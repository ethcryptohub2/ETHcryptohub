export function runtimeCostMicros(raw: string): number | null {
  if (!/^\d{1,4}\.\d{4}$/.test(raw)) return null;

  const [whole, fraction] = raw.split('.');
  const micros = Number(whole) * 1000000 +
    Number(fraction) * 100;

  return Number.isSafeInteger(micros) && micros > 0
    ? micros : null;
}