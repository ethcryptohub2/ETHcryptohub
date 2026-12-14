import nodemailer from 'nodemailer';

function resolveBackendBaseUrl(): string | null {
  const raw = process.env.SMARTEXIT_BACKEND_URL?.trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (parsed.username || parsed.password) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export class EmailDeliveryError extends Error {
  constructor(message: string) { super(message); this.name = 'EmailDeliveryError'; }
}

type MailTransportFailure = Error & {
  code?: string;
  command?: string;
  responseCode?: number;
};

export function smtpAcceptedRecipient(accepted: readonly string[], email: string) {
  return accepted.some((recipient) => recipient.toLowerCase() === email.toLowerCase());
}

export function verificationLink(email: string, code: string) {
  const configuredOrigin = process.env.APP_URL?.trim();
  const renderOrigin = process.env.RENDER_EXTERNAL_URL?.trim();
  const productionHost = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
  const deploymentHost = process.env.VERCEL_URL?.trim();
  const previewHost = process.env.VERCEL_BRANCH_URL?.trim() || deploymentHost;
  const vercelEnvironment = process.env.VERCEL_ENV;
  const isRender = process.env.RENDER === 'true' || Boolean(renderOrigin);

  let originCandidate = configuredOrigin;
  if (isRender && (!originCandidate || originCandidate.includes('vercel.app'))) {
    originCandidate = renderOrigin || 'https://smartexit-staging.onrender.com';
  }

  if (vercelEnvironment === 'preview' && !originCandidate && !previewHost) {
    throw new EmailDeliveryError('APP_URL, VERCEL_BRANCH_URL, or VERCEL_URL must identify the Preview origin.');
  }
  const vercelHost = vercelEnvironment === 'preview' ? previewHost : productionHost || deploymentHost;
  const origin = originCandidate || (vercelHost ? `https://${vercelHost}` : 'http://localhost:3000');
  let url: URL;
  try {
    url = new URL('/verify-email', origin);
  } catch {
    throw new EmailDeliveryError('APP_URL must be a valid HTTP or HTTPS origin.');
  }
  if (vercelEnvironment === 'preview' && productionHost) {
    const productionOrigin = productionHost.startsWith('http') ? productionHost : `https://${productionHost}`;
    if (url.hostname.toLowerCase() === new URL(productionOrigin).hostname.toLowerCase()) {
      throw new EmailDeliveryError('Preview verification links must not use the Production host.');
    }
  }
  const isDeployed = vercelEnvironment === 'preview' ||
    vercelEnvironment === 'production' ||
    process.env.NODE_ENV === 'production' ||
    isRender;
  if (url.protocol !== 'https:' && !(url.hostname === 'localhost' && !isDeployed)) {
    throw new EmailDeliveryError('APP_URL must use HTTPS in deployed environments.');
  }
  url.searchParams.set('email', email);
  url.searchParams.set('code', code);
  return url.toString();
}

export async function sendEmailDirectly(email: string, subject: string, text: string, html: string) {
  const gmailUser = process.env.GMAIL_USER?.trim();
  const gmailAppPassword = process.env.GMAIL_APP_PASSWORD?.replace(/\s/g, '');
  if (gmailUser || gmailAppPassword) {
    if (!gmailUser || !gmailAppPassword) {
      throw new EmailDeliveryError('Gmail delivery requires both GMAIL_USER and GMAIL_APP_PASSWORD.');
    }

    const portValue = process.env.GMAIL_SMTP_PORT?.trim() || '587';
    if (portValue !== '465' && portValue !== '587') {
      throw new EmailDeliveryError('GMAIL_SMTP_PORT must be 465 (SSL) or 587 (STARTTLS).');
    }
    const preferredPort = Number(portValue);
    const ports = preferredPort === 465 ? [465, 587] : [587, 465];

    let lastError: unknown;
    for (const port of ports) {
      try {
        const transporter = nodemailer.createTransport({
          host: 'smtp.gmail.com',
          port,
          secure: port === 465,
          requireTLS: port === 587,
          auth: { user: gmailUser, pass: gmailAppPassword },
          connectionTimeout: 20_000,
          greetingTimeout: 20_000,
          socketTimeout: 20_000,
        });
        const delivery = await transporter.sendMail({
          from: { name: 'ETHcryptohub', address: gmailUser },
          to: email,
          subject,
          text,
          html,
        });
        if (!smtpAcceptedRecipient(delivery.accepted, email)) {
          throw new EmailDeliveryError('Gmail SMTP did not accept the recipient address.');
        }
        return;
      } catch (error) {
        if (error instanceof EmailDeliveryError) throw error;
        lastError = error;
        const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
        if (!['ETIMEDOUT', 'ESOCKET', 'ECONNECTION', 'ECONNRESET'].includes(code) || port === ports[ports.length - 1]) {
          break;
        }
        console.error(`Gmail SMTP port ${port} timed out; trying the other Gmail port.`);
      }
    }
    const error = lastError;
    if (error instanceof EmailDeliveryError) throw error;
    const failure = error instanceof Error ? error as MailTransportFailure : null;
    console.error('Gmail authentication email delivery failed:', {
      errorName: error instanceof Error ? error.name : 'UnknownError',
      code: failure?.code,
      command: failure?.command,
      responseCode: failure?.responseCode,
    });
    if (failure?.code === 'EAUTH') {
      throw new EmailDeliveryError(
        'Gmail rejected SMTP authentication. Confirm GMAIL_USER matches the account that created the Google App Password; changing port 465/587 will not fix invalid credentials.',
      );
    }
    const resendApiKey = process.env.RESEND_API_KEY?.trim();
    const resendFrom = process.env.MAIL_FROM?.trim();
    if (!resendApiKey || !resendFrom) {
      const isWorkersRuntime = typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers';
      if (isWorkersRuntime && failure?.code === 'ESOCKET') {
        throw new EmailDeliveryError(
          `Cloudflare Workers cannot open raw Gmail SMTP sockets (ESOCKET on ports 587/465). Configure RESEND_API_KEY and MAIL_FROM secrets for HTTPS email delivery on Staging.`,
        );
      }
      throw new EmailDeliveryError(
        `Gmail SMTP could not send the verification email${failure?.code ? ` (${failure.code})` : ''}. Check the sender settings and selected SMTP port.`,
      );
    }
    console.warn(`Gmail SMTP failed (${failure?.code ?? 'error'}); falling back to Resend HTTPS API.`);
  }

  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.MAIL_FROM;
  if (!apiKey || !from) {
    throw new EmailDeliveryError(
      'Email delivery is not configured. Set GMAIL_USER and GMAIL_APP_PASSWORD, or RESEND_API_KEY and MAIL_FROM.',
    );
  }

  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from,
        to: [email],
        subject,
        text,
        html,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new EmailDeliveryError(`Email delivery provider returned status ${response.status}.`);
  } catch (error) {
    if (error instanceof EmailDeliveryError) throw error;
    throw new EmailDeliveryError('Email delivery provider could not be reached.');
  }
}

async function sendEmail(email: string, subject: string, text: string, html: string) {
  const isRender = process.env.RENDER === 'true';
  const backendUrl = resolveBackendBaseUrl();
  const isNorthflank = process.env.SCANNER_CIRCUIT_BREAKER_SCOPE?.trim().toLowerCase() === 'northflank';

  // When running on Render with a backend URL configured, forward via the Northflank HTTPS email relay
  if (isRender && backendUrl && !isNorthflank) {
    const relaySecret = process.env.AUTH_SECRET?.trim() || process.env.CRON_SECRET?.trim();
    if (relaySecret) {
      try {
        const response = await fetch(`${backendUrl}/api/internal/email-relay`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-relay-secret': relaySecret,
          },
          body: JSON.stringify({
            to: email,
            subject,
            text,
            html,
            timestamp: Date.now(),
          }),
          signal: AbortSignal.timeout(18_000),
        });

        if (response.ok) {
          const body = await response.json().catch(() => ({}));
          if (body.ok || body.delivered) {
            return;
          }
        }
        const errData = await response.json().catch(() => null);
        console.error('Northflank email relay rejected delivery:', response.status, errData);
        if (response.status === 502 && errData?.error) {
          throw new EmailDeliveryError(errData.error);
        }
      } catch (err) {
        if (err instanceof EmailDeliveryError) throw err;
        console.error('Northflank email relay attempt failed:', err instanceof Error ? err.message : 'Unknown error');
      }
    }
  }

  // Direct delivery (when running on Northflank itself, or local development, or fallback)
  return sendEmailDirectly(email, subject, text, html);
}

export async function sendVerificationCode(email: string, code: string) {
  const verifyUrl = verificationLink(email, code);
  const text = `Your verification code is ${code}. It expires in 10 minutes.\n\nActivate your account: ${verifyUrl}`;
  const htmlLink = verifyUrl.replace(/&/g, '&amp;');
  const html = `<p>Your verification code is <strong>${code}</strong>. It expires in 10 minutes.</p><p><a href="${htmlLink}">Activate your ETHcryptohub account</a></p>`;
  await sendEmail(email, 'Your ETHcryptohub verification code', text, html);
}

export async function sendPasswordResetCode(email: string, code: string) {
  const text = `Your password reset code is ${code}. It expires in 10 minutes. If you did not request this, you can ignore this email.`;
  const html = `<p>Your password reset code is <strong>${code}</strong>. It expires in 10 minutes.</p><p>If you did not request this, you can ignore this email.</p>`;
  await sendEmail(email, 'Your ETHcryptohub password reset code', text, html);
}
