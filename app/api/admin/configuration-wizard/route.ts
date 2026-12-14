import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { AuthError, requireAdmin } from '../../../../lib/auth';
import { isCredentialEncryptionConfigured } from '../../../../lib/binance-credentials';
import * as db from '../../../../lib/db';
import { EmailDeliveryError, sendEmailDirectly } from '../../../../lib/email';
import { validCsrf } from '../../../../lib/http';

const query = db.authQuery ?? db.query;

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const noStore = { 'Cache-Control': 'no-store' };

export type ConfigItemStatus =
  | 'CONFIGURED'
  | 'NOT_CONFIGURED'
  | 'VERIFICATION_REQUIRED'
  | 'OPTIONAL';

export interface ConfigurationWizardStatus {
  overallStatus: 'COMPLETE' | 'INCOMPLETE';
  environment: string;
  binanceEncryption: {
    status: ConfigItemStatus;
    keyBound: boolean;
    keyFormatValid: boolean;
    detail: string;
  };
  binanceDemoCredentials: {
    status: ConfigItemStatus;
    storedCount: number;
    confirmed: boolean;
    detail: string;
  };
  emailDelivery: {
    status: ConfigItemStatus;
    provider: 'GMAIL' | 'RESEND' | 'NONE';
    gmailConfigured: boolean;
    gmailPartial: boolean;
    smtpPort: string;
    resendConfigured: boolean;
    resendPartial: boolean;
    detail: string;
  };
  aiConfiguration: {
    status: ConfigItemStatus;
    gatewayConfigured: boolean;
    paidCallsEnabled: boolean;
    detail: string;
  };
  safetyGates: {
    liveTradingEnabled: boolean;
    demoOrderDispatchEnabled: boolean;
    backgroundAutomationEnabled: boolean;
    paidAiCallsEnabled: boolean;
  };
  checkedAt: string;
}

const postSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('verify_binance') }).strict(),
  z.object({
    action: z.literal('test_email'),
    recipientEmail: z.string().trim().email().max(255).optional(),
  }).strict(),
]);

export async function inspectConfigurationWizardStatus(): Promise<ConfigurationWizardStatus> {
  const rawKey = process.env.BINANCE_CREDENTIALS_KEY ?? '';
  const keyBound = rawKey.trim().length > 0;
  const keyFormatValid = isCredentialEncryptionConfigured();

  let binanceEncryptionStatus: ConfigItemStatus = 'NOT_CONFIGURED';
  let binanceEncryptionDetail =
    'Server-side secret BINANCE_CREDENTIALS_KEY is not bound in Cloudflare Staging.';
  if (keyFormatValid) {
    binanceEncryptionStatus = 'CONFIGURED';
    binanceEncryptionDetail =
      'BINANCE_CREDENTIALS_KEY is bound and matches the required 64-character hexadecimal format.';
  } else if (keyBound) {
    binanceEncryptionStatus = 'VERIFICATION_REQUIRED';
    binanceEncryptionDetail =
      'BINANCE_CREDENTIALS_KEY is present but does not match the required 64-character hexadecimal format.';
  }

  let storedCount = 0;
  let confirmed = false;
  let demoQueryFailed = false;
  try {
    const demoRes = await query<{ cnt: number; confirmed: boolean | null }>(
      `SELECT COUNT(*)::int AS cnt, BOOL_OR(environment_confirmed) AS confirmed
         FROM public.binance_api_credentials
        WHERE environment = 'DEMO'`,
    );
    storedCount = Number(demoRes.rows[0]?.cnt ?? 0);
    confirmed = Boolean(demoRes.rows[0]?.confirmed);
  } catch {
    demoQueryFailed = true;
  }

  let demoStatus: ConfigItemStatus = 'NOT_CONFIGURED';
  let demoDetail = 'No Binance Demo API credentials are stored yet.';
  if (!keyFormatValid) {
    demoStatus = 'VERIFICATION_REQUIRED';
    demoDetail =
      'Configure BINANCE_CREDENTIALS_KEY first before storing or verifying encrypted Demo API credentials.';
  } else if (demoQueryFailed) {
    demoStatus = 'VERIFICATION_REQUIRED';
    demoDetail = 'Binance Demo credential metadata could not be read from the Staging database.';
  } else if (storedCount > 0 && confirmed) {
    demoStatus = 'CONFIGURED';
    demoDetail = `${storedCount} encrypted Binance Demo credential record(s) stored and confirmed.`;
  } else if (storedCount > 0) {
    demoStatus = 'VERIFICATION_REQUIRED';
    demoDetail = `${storedCount} encrypted Binance Demo credential record(s) stored; environment confirmation pending.`;
  }

  const gmailUser = Boolean(process.env.GMAIL_USER?.trim());
  const gmailPass = Boolean(process.env.GMAIL_APP_PASSWORD?.replace(/\s/g, ''));
  const gmailConfigured = gmailUser && gmailPass;
  const gmailPartial = (gmailUser || gmailPass) && !gmailConfigured;
  const smtpPort = process.env.GMAIL_SMTP_PORT?.trim() || '587';
  const smtpPortValid = smtpPort === '465' || smtpPort === '587';

  const resendKey = Boolean(process.env.RESEND_API_KEY?.trim());
  const mailFrom = Boolean(process.env.MAIL_FROM?.trim());
  const resendConfigured = resendKey && mailFrom;
  const resendPartial = (resendKey || mailFrom) && !resendConfigured;

  let emailStatus: ConfigItemStatus = 'OPTIONAL';
  let emailProvider: 'GMAIL' | 'RESEND' | 'NONE' = 'NONE';
  let emailDetail =
    'Email delivery is not configured (optional on Staging). Add RESEND_API_KEY + MAIL_FROM for HTTPS email delivery on Cloudflare Workers.';
  const isWorkersRuntime =
    typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers';
  if (resendConfigured) {
    emailStatus = 'CONFIGURED';
    emailProvider = 'RESEND';
    emailDetail = 'Resend HTTPS email delivery is configured (RESEND_API_KEY and MAIL_FROM bound).';
  } else if (gmailConfigured && isWorkersRuntime) {
    emailStatus = 'VERIFICATION_REQUIRED';
    emailProvider = 'GMAIL';
    emailDetail = `Gmail SMTP secrets are bound (port ${smtpPort}), but raw Gmail SMTP sockets are unsupported on Cloudflare Workers (ESOCKET). Configure RESEND_API_KEY and MAIL_FROM for HTTPS email delivery.`;
  } else if (gmailConfigured && !smtpPortValid) {
    emailStatus = 'VERIFICATION_REQUIRED';
    emailProvider = 'GMAIL';
    emailDetail = `Invalid GMAIL_SMTP_PORT (${smtpPort}). Must be 465 (SSL) or 587 (STARTTLS).`;
  } else if (gmailConfigured) {
    emailStatus = 'CONFIGURED';
    emailProvider = 'GMAIL';
    emailDetail = `Gmail SMTP delivery is configured (GMAIL_USER and GMAIL_APP_PASSWORD bound, SMTP port ${smtpPort}).`;
  } else if (gmailPartial || resendPartial) {
    emailStatus = 'VERIFICATION_REQUIRED';
    emailDetail = resendPartial
      ? 'Partial Resend configuration detected. Both RESEND_API_KEY and MAIL_FROM are required.'
      : 'Partial Gmail configuration detected. Note: raw Gmail SMTP is unsupported on Cloudflare Workers; use RESEND_API_KEY and MAIL_FROM instead.';
  }

  const gatewayUrl = Boolean(process.env.AI_GATEWAY_URL?.trim());
  const gatewayKey = Boolean(process.env.AI_GATEWAY_API_KEY?.trim());
  const gatewayConfigured = gatewayUrl && gatewayKey;
  const paidCallsEnabled = process.env.SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED === 'true';

  const aiStatus: ConfigItemStatus = gatewayConfigured ? 'CONFIGURED' : 'NOT_CONFIGURED';
  const aiDetail = gatewayConfigured
    ? `AI Hub gateway is configured (${paidCallsEnabled ? 'external calls enabled' : 'paid external calls disabled by safety policy'}).`
    : 'AI_GATEWAY_URL or AI_GATEWAY_API_KEY is not bound.';

  const overallStatus: 'COMPLETE' | 'INCOMPLETE' =
    binanceEncryptionStatus === 'CONFIGURED' &&
    demoStatus === 'CONFIGURED' &&
    aiStatus === 'CONFIGURED'
      ? 'COMPLETE'
      : 'INCOMPLETE';

  return {
    overallStatus,
    environment: process.env.SMARTEXIT_DEPLOYMENT_ENV ?? 'staging',
    binanceEncryption: {
      status: binanceEncryptionStatus,
      keyBound,
      keyFormatValid,
      detail: binanceEncryptionDetail,
    },
    binanceDemoCredentials: {
      status: demoStatus,
      storedCount,
      confirmed,
      detail: demoDetail,
    },
    emailDelivery: {
      status: emailStatus,
      provider: emailProvider,
      gmailConfigured,
      gmailPartial,
      smtpPort,
      resendConfigured,
      resendPartial,
      detail: emailDetail,
    },
    aiConfiguration: {
      status: aiStatus,
      gatewayConfigured,
      paidCallsEnabled,
      detail: aiDetail,
    },
    safetyGates: {
      liveTradingEnabled: process.env.BINANCE_FUTURES_LIVE_TRADING_ENABLED === 'true',
      demoOrderDispatchEnabled: process.env.DEMO_ORDER_DISPATCH_ENABLED === 'true',
      backgroundAutomationEnabled:
        process.env.DISABLE_BACKGROUND_SCANNER !== 'true' ||
        process.env.DISABLE_AI_AGENT_WORKER !== 'true' ||
        process.env.DISABLE_SQUARE_WORKER !== 'true',
      paidAiCallsEnabled: paidCallsEnabled,
    },
    checkedAt: new Date().toISOString(),
  };
}

export async function GET() {
  try {
    await requireAdmin();
    const data = await inspectConfigurationWizardStatus();
    return NextResponse.json({ ok: true, data }, { headers: noStore });
  } catch (error) {
    const status = error instanceof AuthError ? error.status : 503;
    const message = error instanceof AuthError ? error.message : 'Configuration status unavailable.';
    return NextResponse.json({ error: message }, { status, headers: noStore });
  }
}

export async function POST(request: NextRequest) {
  if (!validCsrf(request)) {
    return NextResponse.json({ error: 'Invalid CSRF' }, { status: 403, headers: noStore });
  }

  try {
    const admin = await requireAdmin();
    let rawBody: unknown;
    try {
      rawBody = await request.json();
    } catch {
      return NextResponse.json({ error: 'Invalid JSON request payload.' }, { status: 400, headers: noStore });
    }

    const parsed = postSchema.safeParse(rawBody);
    if (!parsed.success) {
      return NextResponse.json({ error: 'Unsupported configuration wizard action.' }, { status: 422, headers: noStore });
    }

    if (parsed.data.action === 'verify_binance') {
      const data = await inspectConfigurationWizardStatus();
      return NextResponse.json({ ok: true, data }, { headers: noStore });
    }

    // action === 'test_email'
    const statusBefore = await inspectConfigurationWizardStatus();
    if (statusBefore.emailDelivery.status !== 'CONFIGURED') {
      return NextResponse.json(
        {
          error:
            'Email delivery is not configured. Bind GMAIL_USER and GMAIL_APP_PASSWORD (or RESEND_API_KEY and MAIL_FROM) in Cloudflare Secrets first.',
        },
        { status: 400, headers: noStore },
      );
    }

    const targetEmail = parsed.data.recipientEmail ?? admin.email;
    const subject = 'SmartExit Staging — Email Delivery Verification';
    const text = `This is a Staging email delivery verification test triggered by ${admin.email} at ${new Date().toISOString()}.`;
    const html = `<p>This is a <strong>SmartExit Staging</strong> email delivery verification test.</p><p>Provider: ${statusBefore.emailDelivery.provider}</p>`;

    await sendEmailDirectly(targetEmail, subject, text, html);
    return NextResponse.json(
      {
        ok: true,
        provider: statusBefore.emailDelivery.provider,
        message: `Test email sent via ${statusBefore.emailDelivery.provider}.`,
      },
      { headers: noStore },
    );
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status, headers: noStore });
    }
    if (error instanceof EmailDeliveryError) {
      return NextResponse.json({ error: error.message }, { status: 502, headers: noStore });
    }
    return NextResponse.json(
      { error: 'Configuration wizard action could not be completed.' },
      { status: 503, headers: noStore },
    );
  }
}
