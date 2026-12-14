import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { AuthError, requireAdmin } from '../../../../../lib/auth';
import { validCsrf } from '../../../../../lib/http';
import * as db from '../../../../../lib/db';
const query = db.authQuery ?? db.query;

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const eventType = z.enum([
  'ENTRY_READY','ENTRY_TRIGGERED','TP1_HIT','TP2_HIT','TP3_HIT','SL_HIT',
  'TRAILING_ACTIVATED','TRAILING_UPDATED','TRAILING_EXIT','SIGNAL_EXPIRED','SIGNAL_CANCELLED',
]);
const hashtagList = z.array(z.string().trim().regex(/^#[A-Za-z0-9_]{1,49}$/)).max(100);
const templateSettings = z.object({
  eventTemplates: z.record(eventType, z.string().max(2000)).optional(),
  strategyHashtags: z.record(z.enum(['STANDARD', 'HIGH_RISK']), hashtagList).optional(),
  eventHashtags: z.record(eventType, hashtagList).optional(),
}).strict().default({});

const schema = z.object({
  masterAutoTrigger: z.boolean(),
  emergencyStop: z.boolean(),
  publishingMode: z.enum(['DRY_RUN','MANUAL_APPROVAL','AUTOMATIC_PUBLIC_POSTING']),
  standardEnabled: z.boolean(),
  highRiskEnabled: z.boolean(),
  longEnabled: z.boolean(),
  shortEnabled: z.boolean(),
  chartAttachmentEnabled: z.boolean(),
  arrowsEnabled: z.boolean(),
  automaticCashtags: z.boolean(),
  customHashtagsEnabled: z.boolean(),
  customHashtags: z.array(z.string().trim().regex(/^#[A-Za-z0-9_]{1,49}$/)).max(100),
  watermarkText: z.string().trim().min(1).max(64),
  chartTheme: z.enum(['dark','light']),
  chartTimeframe: z.enum(['1m','3m','5m','15m','1h','4h']),
  candleCount: z.number().int().min(20).max(300),
  imageWidth: z.number().int().min(540).max(2160),
  imageHeight: z.number().int().min(540).max(2160),
  chartFailureBehavior: z.enum(['TEXT_ONLY','HOLD_REVIEW']),
  maximumSignalAgeSeconds: z.number().int().min(30).max(86400),
  minimumIntervalSeconds: z.number().int().min(0).max(86400),
  dailyPostLimit: z.number().int().min(1).max(100),
  dailyMediaLimit: z.number().int().min(1).max(400),
  reserveFinalOutcomes: z.number().int().min(0).max(100),
  eventToggles: z.record(z.string(), z.boolean()),
  notificationPreferences: z.object({
    publish_succeeded: z.boolean(),
    publish_failed: z.boolean(),
    quota_exhausted: z.boolean(),
    worker_failed: z.boolean(),
  }).strict(),
  publishingSchedule: z.object({
    enabled: z.boolean(),
    daysOfWeek: z.array(z.number().int().min(0).max(6)).max(7),
    startHour: z.number().int().min(0).max(23),
    endHour: z.number().int().min(1).max(24),
    timeZone: z.string().trim().min(1).max(64).refine((timeZone) => {
      try {
        new Intl.DateTimeFormat('en-US', { timeZone }).format(new Date(0));
        return true;
      } catch {
        return false;
      }
    }, 'Enter a valid IANA time zone.'),
  }).strict().superRefine((schedule, context) => {
    if (schedule.startHour >= schedule.endHour) {
      context.addIssue({ code: 'custom', path: ['endHour'], message: 'End hour must be after start hour.' });
    }
    if (schedule.enabled && schedule.daysOfWeek.length === 0) {
      context.addIssue({ code: 'custom', path: ['daysOfWeek'], message: 'Select at least one publishing day.' });
    }
    if (new Set(schedule.daysOfWeek).size !== schedule.daysOfWeek.length) {
      context.addIssue({ code: 'custom', path: ['daysOfWeek'], message: 'Publishing days must be unique.' });
    }
  }),
  templates: templateSettings,
}).strict().superRefine((settings, context) => {
  if (settings.masterAutoTrigger && settings.emergencyStop) {
    context.addIssue({
      code: 'custom',
      path: ['masterAutoTrigger'],
      message: 'Auto Posting cannot be enabled while Emergency Stop is active.',
    });
  }
  if (settings.masterAutoTrigger && settings.publishingMode !== 'AUTOMATIC_PUBLIC_POSTING') {
    context.addIssue({
      code: 'custom',
      path: ['masterAutoTrigger'],
      message: 'Auto Posting requires Automatic Public Posting mode.',
    });
  }
  if (settings.reserveFinalOutcomes > settings.dailyPostLimit) {
    context.addIssue({
      code: 'custom',
      path: ['reserveFinalOutcomes'],
      message: 'Final outcome reserve cannot exceed the daily post limit.',
    });
  }
  const allowedTokens = new Set([
    'symbol', 'pair', 'side', 'direction', 'entryPrice', 'entryZoneLow', 'entryZoneHigh',
    'tp1', 'tp2', 'tp3', 'stopLoss', 'strategy', 'timeframe', 'signalId', 'eventType',
    'qualityScore', 'riskReward', 'technicalSummary', 'environment',
  ]);
  for (const [name, template] of Object.entries(settings.templates.eventTemplates ?? {})) {
    for (const match of template.matchAll(/\{\{([^}]+)\}\}/g)) {
      if (!allowedTokens.has(match[1].trim())) {
        context.addIssue({
          code: 'custom',
          path: ['templates', 'eventTemplates', name],
          message: `Unsupported template token: ${match[1].trim()}`,
        });
      }
    }
  }
  for (const name of ['TRAILING_ACTIVATED', 'TRAILING_UPDATED', 'TRAILING_EXIT']) {
    if (settings.eventToggles[name] === true) {
      context.addIssue({
        code: 'custom',
        path: ['eventToggles', name],
        message: 'Trailing events remain disabled until their source is verified.',
      });
    }
  }
});

export async function GET() {
  try {
    await requireAdmin();
    const result = await query(`SELECT * FROM public.square_settings WHERE id=1`);
    return NextResponse.json({ ok:true, settings: result.rows[0] ?? null }, { headers:{'Cache-Control':'no-store'} });
  } catch (error) {
    return NextResponse.json({ error: error instanceof AuthError ? error.message : 'Square settings unavailable.' }, {
      status: error instanceof AuthError ? error.status : 503,
    });
  }
}

export async function PUT(request: NextRequest) {
  if (!validCsrf(request)) return NextResponse.json({error:'Invalid CSRF'}, {status:403});
  try {
    const admin = await requireAdmin();
    const body = await request.json();
    const parsed = schema.safeParse(body);
    if (!parsed.success) return NextResponse.json({error:'Invalid Square settings.', issues:parsed.error.flatten()}, {status:422});
    const d = parsed.data;
    const hashtags = d.customHashtags.map((tag) => tag.trim());
    const unique = [...new Set(hashtags)];
    await query(
      `INSERT INTO public.square_settings(
         id, master_auto_trigger, emergency_stop, publishing_mode, standard_enabled, high_risk_enabled,
         long_enabled, short_enabled, chart_attachment_enabled, arrows_enabled, automatic_cashtags,
         custom_hashtags_enabled, custom_hashtags, watermark_text, chart_theme, chart_timeframe, candle_count, image_width, image_height,
         chart_failure_behavior, maximum_signal_age_seconds, minimum_interval_seconds,
         daily_post_limit, daily_media_limit, reserve_final_outcomes, event_toggles,
         publishing_schedule, templates, notification_preferences, applied_template_version, updated_at
       ) VALUES (
         1,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,
         COALESCE((SELECT applied_template_version FROM public.square_settings WHERE id=1),0)+1,NOW()
       )
       ON CONFLICT(id) DO UPDATE SET
         master_auto_trigger=EXCLUDED.master_auto_trigger, emergency_stop=EXCLUDED.emergency_stop,
         publishing_mode=EXCLUDED.publishing_mode, standard_enabled=EXCLUDED.standard_enabled,
         high_risk_enabled=EXCLUDED.high_risk_enabled, long_enabled=EXCLUDED.long_enabled,
         short_enabled=EXCLUDED.short_enabled, chart_attachment_enabled=EXCLUDED.chart_attachment_enabled,
         arrows_enabled=EXCLUDED.arrows_enabled, automatic_cashtags=EXCLUDED.automatic_cashtags,
         custom_hashtags_enabled=EXCLUDED.custom_hashtags_enabled, custom_hashtags=EXCLUDED.custom_hashtags,
         watermark_text=EXCLUDED.watermark_text,
         chart_theme=EXCLUDED.chart_theme,
         chart_timeframe=EXCLUDED.chart_timeframe, candle_count=EXCLUDED.candle_count,
         image_width=EXCLUDED.image_width, image_height=EXCLUDED.image_height,
         chart_failure_behavior=EXCLUDED.chart_failure_behavior,
         maximum_signal_age_seconds=EXCLUDED.maximum_signal_age_seconds,
         minimum_interval_seconds=EXCLUDED.minimum_interval_seconds,
         daily_post_limit=EXCLUDED.daily_post_limit, daily_media_limit=EXCLUDED.daily_media_limit,
         reserve_final_outcomes=EXCLUDED.reserve_final_outcomes, event_toggles=EXCLUDED.event_toggles,
         publishing_schedule=EXCLUDED.publishing_schedule, templates=EXCLUDED.templates,
         notification_preferences=EXCLUDED.notification_preferences,
         applied_template_version=EXCLUDED.applied_template_version, updated_at=NOW()`,
      [d.masterAutoTrigger,d.emergencyStop,d.publishingMode,d.standardEnabled,d.highRiskEnabled,
       d.longEnabled,d.shortEnabled,d.chartAttachmentEnabled,d.arrowsEnabled,d.automaticCashtags,
       d.customHashtagsEnabled,unique,d.watermarkText,d.chartTheme,d.chartTimeframe,d.candleCount,d.imageWidth,d.imageHeight,
       d.chartFailureBehavior,d.maximumSignalAgeSeconds,d.minimumIntervalSeconds,
       d.dailyPostLimit,d.dailyMediaLimit,d.reserveFinalOutcomes,d.eventToggles,d.publishingSchedule,d.templates,
       d.notificationPreferences],
    );
    await query(
      `INSERT INTO public.square_audit_logs(admin_user_id,action,details,ip_address)
       VALUES ($1,'SETTINGS_SAVED',$2::JSONB,NULL)`,
      [admin.id, JSON.stringify({ publishingMode:d.publishingMode, masterAutoTrigger:d.masterAutoTrigger })],
    );
    return NextResponse.json({ok:true});
  } catch (error) {
    return NextResponse.json({error:error instanceof AuthError ? error.message : 'Square settings could not be saved.'}, {
      status:error instanceof AuthError ? error.status : 503,
    });
  }
}
