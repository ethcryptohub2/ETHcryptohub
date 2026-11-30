import { z } from 'zod';

export const agentRoles = [
  'TRADE_GUARDIAN',
  'FINANCIAL_AUDITOR',
  'STRATEGY_ANALYST',
  'SYSTEM_MONITOR',
] as const;

export const agentSchema = z.object({
  agentName: z.string().trim().min(1).max(60),
  agentRole: z.enum(agentRoles),
  providerId: z.number().int().positive()
    .max(Number.MAX_SAFE_INTEGER).nullable(),
  priority: z.number().int().min(1).max(100),
  enabled: z.boolean(),
}).strict();

export const agentUpdateSchema = agentSchema.extend({
  id: z.number().int().positive().max(2147483647),
});