import { z } from 'zod';

export const agentRoles = [
  'TRADE_GUARDIAN',
  'FINANCIAL_AUDITOR',
  'STRATEGY_ANALYST',
  'SYSTEM_MONITOR',
  'MARKET_SENTIMENT',
  'TECHNICAL_REVIEW',
  'RISK_ASSESSMENT',
  'STRATEGY_PERFORMANCE',
  'TRADE_LIFECYCLE_ANOMALY',
  'SCANNER_DIAGNOSTICS',
  'REPORTING_DISCREPANCY',
  'SYSTEM_HEALTH',
  'SQUARE_CONTENT',
  'CONSOLIDATED_REPORT',
] as const;

export const agentSchema = z.object({
  agentName: z.string().trim().min(1).max(60),
  agentRole: z.enum(agentRoles),
  providerId: z.number().int().positive()
    .max(Number.MAX_SAFE_INTEGER).nullable(),
  priority: z.number().int().min(1).max(100),
  enabled: z.boolean(),
  scheduleIntervalSeconds: z.number().int().min(60).max(86400).default(900),
  quotaDaily: z.number().int().min(0).max(10000).default(20),
}).strict();

export const agentUpdateSchema = agentSchema.extend({
  id: z.number().int().positive().max(2147483647),
});