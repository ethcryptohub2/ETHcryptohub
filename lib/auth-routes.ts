import { createHash, randomInt } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { NextResponse, type NextRequest } from 'next/server';
import { ZodError, z } from 'zod';
import { createSession, currentUser, safeEqual } from './auth';
import { authPool, authQuery } from './db';
import { EmailDeliveryError, sendPasswordResetCode, sendVerificationCode } from './email';
import { guardedPost, jsonError, resolveClientIp } from './http';
import { assertPasswordRecoveryReady, PasswordRecoveryUnavailableError } from './auth-recovery-readiness';

const emailSchema = z.string().trim().email().max(255);
const passwordResetNotice =
  'A reset code will arrive only if the address is eligible and the email provider accepts delivery. If no code arrives, verify the address or try again later.';

function requiredAuthSecret() {
  const secret = process.env.AUTH_SECRET ?? '';
  if (secret.length < 32) throw new Error('AUTH_SECRET must contain at least 32 characters.');
  return secret;
}

export function resolveRateLimitPeer(request: NextRequest, fallbackContext?: string): string {
  const clientIp = resolveClientIp(request);
  if (clientIp) {
    return `ip:${clientIp}`;
  }
  // Prevent shared unknown-IP lockouts (BUG-01) by isolating anonymous or non-proxied requests
  const ua = request.headers.get('user-agent') ?? '';
  const lang = request.headers.get('accept-language') ?? '';
  const chUa = request.headers.get('sec-ch-ua') ?? '';
  const context = fallbackContext ? `:${fallbackContext.trim().toLowerCase()}` : '';
  const fp = createHash('sha256')
    .update(`${ua}:${lang}:${chUa}${context}`)
    .digest('hex')
    .slice(0, 24);
  return `fp:${fp}`;
}
const signupSchema = z.object({
  email: emailSchema,
  password: z.string().min(8).max(72),
  fullName: z.string().trim().max(150).default(''),
  countryCode: z.enum(['+91', '+1', '+44', '+971']).default('+91'),
  phoneNumber: z.string().regex(/^(|[0-9]{10})$/),
});

const otpHash = (userId: number, code: string) =>
  createHash('sha256').update(`${requiredAuthSecret()}:${userId}:${code}`).digest('hex');

async function consumeRateLimit(bucket: string, limit: number, windowSeconds: number) {
  const rateKey = createHash('sha256')
    .update(`${requiredAuthSecret()}:${bucket}`)
    .digest('hex');
  const result = await authQuery<{ allowed: boolean }>(
    `INSERT INTO public.auth_rate_limits (rate_key, request_count, window_ends_at)
     VALUES ($1, 1, NOW() + ($3 * INTERVAL '1 second'))
     ON CONFLICT (rate_key) DO UPDATE SET
       request_count = CASE WHEN auth_rate_limits.window_ends_at <= NOW()
                            THEN 1 ELSE auth_rate_limits.request_count + 1 END,
       window_ends_at = CASE WHEN auth_rate_limits.window_ends_at <= NOW()
                             THEN NOW() + ($3 * INTERVAL '1 second')
                             ELSE auth_rate_limits.window_ends_at END
     RETURNING request_count <= $2 AS allowed`,
    [rateKey, limit, windowSeconds],
  );
  return result.rows[0]?.allowed === true;
}

async function issueCode(userId: number, email: string) {
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const codeHash = otpHash(userId, code);
  await authQuery(
    `INSERT INTO public.email_verification_codes (user_id, code_hash, expires_at, attempts, locked_until)
     VALUES ($1, $2, EXTRACT(EPOCH FROM NOW() + INTERVAL '10 minutes')::bigint, 0, NULL)
     ON CONFLICT (user_id) DO UPDATE SET code_hash = EXCLUDED.code_hash,
       expires_at = EXCLUDED.expires_at, attempts = 0, locked_until = NULL, created_at = NOW()`,
    [userId, codeHash],
  );
  try {
    await sendVerificationCode(email, code);
  } catch (error) {
    // A failed delivery must not leave a valid undelivered code. Match the hash
    // so a concurrent resend's newer code cannot be deleted by this cleanup.
    try {
      await authQuery('DELETE FROM public.email_verification_codes WHERE user_id = $1 AND code_hash = $2', [userId, codeHash]);
    } catch (cleanupError) {
      console.error('Verification code cleanup failed:', cleanupError instanceof Error ? cleanupError.name : 'UnknownError');
    }
    throw error;
  }
}

async function issuePasswordResetCode(userId: number, email: string) {
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const codeHash = otpHash(userId, code);
  await authQuery(
    `INSERT INTO public.auth_password_reset_codes (user_id, code_hash, expires_at, attempts, locked_until)
     VALUES ($1, $2, EXTRACT(EPOCH FROM NOW() + INTERVAL '10 minutes')::bigint, 0, NULL)
     ON CONFLICT (user_id) DO UPDATE SET code_hash = EXCLUDED.code_hash,
       expires_at = EXCLUDED.expires_at, attempts = 0, locked_until = NULL, created_at = NOW()`,
    [userId, codeHash],
  );
  try {
    await sendPasswordResetCode(email, code);
  } catch (error) {
    try {
      await authQuery(
        'DELETE FROM public.auth_password_reset_codes WHERE user_id = $1 AND code_hash = $2',
        [userId, codeHash],
      );
    } catch (cleanupError) {
      console.error(
        'Password reset code could not be invalidated after email delivery failed:',
        cleanupError instanceof Error ? cleanupError.name : 'UnknownError',
      );
    }
    throw error;
  }
}

export async function authRoute(action: string, request: NextRequest) {
  try {
    if (action === 'signup') {
      const blocked = guardedPost(request);
      if (blocked) return blocked;
      const body = signupSchema.parse(await request.json());
      const peer = resolveRateLimitPeer(request, body.email);
      if (!(await consumeRateLimit(`signup:${peer}`, 10, 3600))) return jsonError('Too many signup attempts. Try again later.', 429);
      if (Buffer.byteLength(body.password, 'utf8') > 72) return jsonError('Password must be 72 bytes or fewer.', 422);
      const passwordHash = await bcrypt.hash(body.password, 12);
      const email = body.email.toLowerCase();
      let userId: number;
      try {
        const inserted = await authQuery<{ id: number }>(
          `INSERT INTO public.users (email, password_hash, full_name, country_code, phone_number)
           VALUES ($1, $2, NULLIF($3, ''), $4, NULLIF($5, ''))
           RETURNING id`,
          [email, passwordHash, body.fullName, body.countryCode, body.phoneNumber],
        );
        userId = inserted.rows[0]!.id;
      } catch (error) {
        const pgCode = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
        if (pgCode !== '23505') throw error;
        const existing = await authQuery<{ id: number; password_hash: string; is_email_verified: number; is_active: number }>(
          `SELECT id, password_hash, is_email_verified, is_active
             FROM public.users WHERE email = $1 LIMIT 1`,
          [email],
        );
        const row = existing.rows[0];
        if (
          !row ||
          Number(row.is_email_verified) === 1 ||
          Number(row.is_active) !== 1 ||
          !(await bcrypt.compare(body.password, row.password_hash))
        ) {
          return jsonError('An account with that email already exists.', 409);
        }
        userId = row.id;
      }
      await issueCode(userId, email);
      return NextResponse.json({ data: { verificationRequired: true } }, { status: 201 });
    }

    if (action === 'login') {
      const blocked = guardedPost(request);
      if (blocked) return blocked;
      const body = z.object({ email: emailSchema, password: z.string().min(1).max(72) }).parse(await request.json());
      const email = body.email.toLowerCase();
      const peer = resolveRateLimitPeer(request, email);
      if (
          !(await consumeRateLimit(
            `login:${peer}`,
            process.env.SMARTEXIT_DEPLOYMENT_ENV === 'staging' ? 100 : 20,
            900,
          )) ||
          !(await consumeRateLimit(
            `login-email:${email}`,
            process.env.SMARTEXIT_DEPLOYMENT_ENV === 'staging' ? 50 : 10,
            900,
          ))
      ) {
        return jsonError('Too many sign-in attempts. Try again later.', 429);
      }
      const result = await authQuery<{ id: number; password_hash: string; is_email_verified: number; is_active: number }>(
        'SELECT id, password_hash, is_email_verified, is_active FROM public.users WHERE email = $1 LIMIT 1',
        [body.email.toLowerCase()],
      );
      const user = result.rows[0];
      if (!user || !(await bcrypt.compare(body.password, user.password_hash))) {
        return jsonError('Email or password is incorrect.', 401);
      }
      if (Number(user.is_email_verified) !== 1) {
        return NextResponse.json(
          { error: 'Verify your email to continue.', code: 'EMAIL_NOT_VERIFIED' },
          { status: 403, headers: { 'Cache-Control': 'no-store' } },
        );
      }
      if (Number(user.is_active) !== 1) return jsonError('This account is currently unavailable.', 403);
      await authQuery('UPDATE public.users SET last_login = NOW() WHERE id = $1', [user.id]);
      await createSession(user.id);
      return NextResponse.json({ data: { signedIn: true } });
    }

    if (action === 'verify') {
      const blocked = guardedPost(request);
      if (blocked) return blocked;
      const body = z.object({ email: emailSchema, code: z.string().regex(/^[0-9]{6}$/) }).parse(await request.json());
      const result = await authQuery<{ id: number; is_email_verified: number }>(
        'SELECT id, is_email_verified FROM public.users WHERE email = $1 LIMIT 1',
        [body.email.toLowerCase()],
      );
      const user = result.rows[0];
      if (!user) return jsonError('The code is invalid, expired, or temporarily locked.', 400);
      if (Number(user.is_email_verified) === 1) return NextResponse.json({ data: { verified: true } });
      const codeRow = await authQuery<{ code_hash: string; attempts: number; expires_at: number; locked_until: number | null }>(
        'SELECT code_hash, attempts, expires_at, locked_until FROM public.email_verification_codes WHERE user_id = $1 LIMIT 1',
        [user.id],
      );
      const row = codeRow.rows[0];
      const now = Math.floor(Date.now() / 1000);
      if (!row || Number(row.expires_at) <= now || Number(row.attempts) >= 5 || (row.locked_until !== null && Number(row.locked_until) > now)) {
        return jsonError('The code is invalid, expired, or temporarily locked.', 400);
      }
      const codeMatches = row.code_hash.startsWith('$2')
        ? await bcrypt.compare(body.code, row.code_hash)
        : safeEqual(row.code_hash, otpHash(user.id, body.code));
      if (!codeMatches) {
        await authQuery(
          `UPDATE public.email_verification_codes
              SET attempts = attempts + 1,
                  locked_until = CASE WHEN attempts + 1 >= 5 THEN $2 ELSE locked_until END
            WHERE user_id = $1
              AND code_hash = $3
              AND attempts < 5`,
          [user.id, now + 900, row.code_hash],
        );
        return jsonError('The code is invalid, expired, or temporarily locked.', 400);
      }
      const { withAuthTransaction } = await import('./db');
      const consumed = await withAuthTransaction(async (client) => {
        const deleted = await client.query<{ user_id: number }>(
          `DELETE FROM public.email_verification_codes
            WHERE user_id = $1
              AND code_hash = $2
              AND expires_at > $3
              AND attempts < 5
              AND (locked_until IS NULL OR locked_until <= $3)
            RETURNING user_id`,
          [user.id, row.code_hash, now],
        );
        if (deleted.rows.length === 0) return false;
        await client.query(
          'UPDATE public.users SET is_email_verified = 1, email_verification_token = NULL WHERE id = $1',
          [user.id],
        );
        return true;
      });
      if (!consumed) {
        return jsonError('The code is invalid, expired, or temporarily locked.', 400);
      }
      return NextResponse.json({ data: { verified: true } });
    }

    if (action === 'resend') {
      const blocked = guardedPost(request);
      if (blocked) return blocked;
      const body = z.object({ email: emailSchema }).parse(await request.json());
      const peer = resolveRateLimitPeer(request, body.email);
      if (!(await consumeRateLimit(`resend-v2:${peer}`, 10, 600))) {
        return NextResponse.json(
          { error: 'Too many verification requests from this network. Please wait up to 10 minutes before trying again.' },
          { status: 429, headers: { 'Cache-Control': 'no-store', 'Retry-After': '600' } },
        );
      }
      if (!(await consumeRateLimit(`resend-email-v2:${body.email.toLowerCase()}`, 3, 600))) {
        return NextResponse.json(
          { error: 'Too many verification emails were requested for this address. Please wait up to 10 minutes before trying again.' },
          { status: 429, headers: { 'Cache-Control': 'no-store', 'Retry-After': '600' } },
        );
      }
      const lookup = await authQuery<{ id: number; is_email_verified: number; is_active: number }>(
        'SELECT id, is_email_verified, is_active FROM public.users WHERE email = $1 LIMIT 1',
        [body.email.toLowerCase()],
      );
      const user = lookup.rows[0];
      if (user && Number(user.is_email_verified) !== 1 && Number(user.is_active) === 1) {
        await issueCode(user.id, body.email.toLowerCase());
      }
      return NextResponse.json({ data: { notice: 'If this address needs verification, a new code will be sent.' } });
    }

    if (action === 'password-reset-request') {
      const blocked = guardedPost(request);
      if (blocked) return blocked;
      const body = z.object({ email: emailSchema }).parse(await request.json());
      const email = body.email.toLowerCase();
      const peer = resolveRateLimitPeer(request, email);
      if (!(await consumeRateLimit(`password-reset:${peer}`, 10, 900)) ||
          !(await consumeRateLimit(`password-reset-email:${email}`, 3, 900))) {
        return NextResponse.json(
          { error: 'Too many password reset requests. Please wait before trying again.' },
          { status: 429, headers: { 'Cache-Control': 'no-store', 'Retry-After': '900' } },
        );
      }
      // Preserve rate limits, then check availability before account lookup so
      // missing schema cannot distinguish known and unknown addresses.
      await assertPasswordRecoveryReady((sql) => authQuery<{ ready: boolean }>(sql));
      const lookup = await authQuery<{ id: number; is_email_verified: number; is_active: number }>(
        'SELECT id, is_email_verified, is_active FROM public.users WHERE email = $1 LIMIT 1',
        [email],
      );
      const user = lookup.rows[0];
      if (user && Number(user.is_email_verified) === 1 && Number(user.is_active) === 1) {
        await issuePasswordResetCode(user.id, email);
      }
      return NextResponse.json({
        data: { notice: passwordResetNotice },
      }, { headers: { 'Cache-Control': 'no-store' } });
    }

    if (action === 'password-reset') {
      const blocked = guardedPost(request);
      if (blocked) return blocked;
      const body = z.object({
        email: emailSchema,
        code: z.string().regex(/^[0-9]{6}$/),
        password: z.string().min(8).max(72),
        confirmation: z.string(),
      }).parse(await request.json());
      if (body.password !== body.confirmation || Buffer.byteLength(body.password, 'utf8') > 72) {
        return jsonError('Passwords must match and be 72 bytes or fewer.', 422);
      }
      const email = body.email.toLowerCase();
      const peer = resolveRateLimitPeer(request, email);
      if (!(await consumeRateLimit(`password-reset-complete:${peer}`, 15, 900))) {
        return NextResponse.json(
          { error: 'Too many password reset attempts. Please wait before trying again.' },
          { status: 429, headers: { 'Cache-Control': 'no-store', 'Retry-After': '900' } },
        );
      }
      await assertPasswordRecoveryReady((sql) => authQuery<{ ready: boolean }>(sql));
      const lookup = await authQuery<{ id: number; is_email_verified: number; is_active: number }>(
        'SELECT id, is_email_verified, is_active FROM public.users WHERE email = $1 LIMIT 1',
        [email],
      );
      const user = lookup.rows[0];
      if (!user || Number(user.is_email_verified) !== 1 || Number(user.is_active) !== 1) {
        return jsonError('The reset code is invalid, expired, or temporarily locked.', 400);
      }
      const passwordHash = await bcrypt.hash(body.password, 12);
      const client = await authPool().connect();
      try {
        await client.query('BEGIN');
        const codeResult = await client.query<{
          code_hash: string;
          attempts: number;
          expires_at: number;
          locked_until: number | null;
        }>(
          'SELECT code_hash, attempts, expires_at, locked_until FROM public.auth_password_reset_codes WHERE user_id = $1 FOR UPDATE',
          [user.id],
        );
        const row = codeResult.rows[0];
        const now = Math.floor(Date.now() / 1000);
        if (!row || Number(row.expires_at) <= now || Number(row.attempts) >= 5 ||
            (row.locked_until !== null && Number(row.locked_until) > now)) {
          await client.query('ROLLBACK');
          return jsonError('The reset code is invalid, expired, or temporarily locked.', 400);
        }
        if (!safeEqual(row.code_hash, otpHash(user.id, body.code))) {
          const attempts = Number(row.attempts) + 1;
          await client.query(
            'UPDATE public.auth_password_reset_codes SET attempts = $2, locked_until = CASE WHEN $2 >= 5 THEN $3 ELSE locked_until END WHERE user_id = $1',
            [user.id, attempts, now + 900],
          );
          await client.query('COMMIT');
          return jsonError('The reset code is invalid, expired, or temporarily locked.', 400);
        }
        const updated = await client.query(
          'UPDATE public.users SET password_hash = $2 WHERE id = $1 AND is_active = 1 AND is_email_verified = 1',
          [user.id, passwordHash],
        );
        if (!updated.rowCount) {
          await client.query('ROLLBACK');
          return jsonError('The reset code is invalid, expired, or temporarily locked.', 400);
        }
        await client.query('DELETE FROM public.auth_sessions WHERE user_id = $1', [user.id]);
        await client.query('DELETE FROM public.auth_password_reset_codes WHERE user_id = $1', [user.id]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
      return NextResponse.json({ data: { passwordReset: true } });
    }

    if (action === 'logout') {
      const blocked = guardedPost(request);
      if (blocked) return blocked;
      const { destroySession } = await import('./auth');
      await destroySession();
      return NextResponse.json({ data: { signedOut: true } });
    }

    if (action === 'me') {
      return NextResponse.json({ data: await currentUser() }, { headers: { 'Cache-Control': 'no-store' } });
    }

    return jsonError('Not found.', 404);
  } catch (error) {
    if (error instanceof PasswordRecoveryUnavailableError) {
      return NextResponse.json({ error: error.message, code: 'PASSWORD_RECOVERY_UNAVAILABLE' }, {
        status: 503, headers: { 'Cache-Control': 'no-store' },
      });
    }
    if (error instanceof ZodError) return jsonError('Please check the submitted information.', 422);
    if (error instanceof SyntaxError) return jsonError('Invalid request body.', 400);
    if (error instanceof EmailDeliveryError) {
      if (action === 'password-reset-request') {
        console.error('Password reset email delivery failed:', error.message);
        return NextResponse.json({
          data: { notice: passwordResetNotice },
        }, { headers: { 'Cache-Control': 'no-store' } });
      }
      console.error(`Email delivery failed during auth action (${action}):`, error.message);
      const isSignup = action === 'signup';
      const userMessage = isSignup
        ? 'Your account was created, but the verification email could not be sent. Please use "Resend verification code" or contact support if the issue persists.'
        : 'The verification email could not be sent at this time. Please try again in a few moments or contact support.';
      return NextResponse.json({
        error: userMessage,
        code: 'EMAIL_DELIVERY_FAILED',
      }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
    }
    if (action === 'signup' && error instanceof Error && error.message.includes('duplicate key')) {
      return jsonError('An account with that email already exists.', 409);
    }
    if (error instanceof Error) {
      const pgCode = 'code' in error ? String((error as Error & { code?: string }).code) : '';
      console.error('Authentication route database error', JSON.stringify({
        action,
        code: pgCode,
        message: error.message,
      }));
    }
    console.error('Authentication route failed:', error instanceof Error ? error.message : 'Unknown error');
    return jsonError('Authentication is temporarily unavailable.', 503);
  }
}
