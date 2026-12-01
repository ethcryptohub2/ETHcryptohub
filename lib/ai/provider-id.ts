import { z } from 'zod';

const providerIdNumberSchema = z.number()
  .int()
  .positive()
  .max(Number.MAX_SAFE_INTEGER);

export const providerIdInputSchema = z.union([
  providerIdNumberSchema,
  z.string()
    .regex(/^[1-9]\d*$/)
    .transform(Number)
    .pipe(providerIdNumberSchema),
]);

export function normalizeProviderId(value: unknown): number {
  if (typeof value !== 'number' &&
      typeof value !== 'string') {
    throw new Error('Invalid provider identity');
  }

  if (typeof value === 'string' &&
      !/^[1-9]\d*$/.test(value)) {
    throw new Error('Invalid provider identity');
  }

  const id = Number(value);

  if (!Number.isSafeInteger(id) || id < 1) {
    throw new Error('Invalid provider identity');
  }

  return id;
}