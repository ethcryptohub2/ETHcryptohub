import * as db from '../db';
const pool = db.authPool ?? db.pool;

export async function reserveSquareQuota(kind: 'POST' | 'MEDIA', amount = 1, finalOutcome = false): Promise<string | null> {
  if (!Number.isInteger(amount) || amount < 1) throw new Error('Quota reservation amount must be a positive integer.');
  const client = await pool().connect();
  try {
    await client.query('BEGIN');
    const settings = await client.query<{ daily_post_limit: number; daily_media_limit: number; reserve_final_outcomes: number }>(
      `SELECT daily_post_limit,daily_media_limit,reserve_final_outcomes FROM public.square_settings WHERE id=1 FOR UPDATE`,
    );
    if (!settings.rowCount) {
      await client.query('ROLLBACK');
      return null;
    }
    await client.query(
      `INSERT INTO public.square_daily_quota(quota_date)
       VALUES((NOW() AT TIME ZONE 'UTC')::DATE) ON CONFLICT(quota_date) DO NOTHING`,
    );
    const quota = await client.query<{
      quota_date: string;
      posts_reserved: number; posts_published: number; posts_unknown: number;
      media_reserved: number; media_uploaded: number;
    }>(
      `SELECT quota_date::TEXT AS quota_date,posts_reserved,posts_published,posts_unknown,media_reserved,media_uploaded
         FROM public.square_daily_quota
        WHERE quota_date=(NOW() AT TIME ZONE 'UTC')::DATE
        FOR UPDATE`,
    );
    const row = quota.rows[0];
    if (!row) {
      await client.query('ROLLBACK');
      return null;
    }
    const postUse = row.posts_reserved + row.posts_published + row.posts_unknown;
    const mediaUse = row.media_reserved + row.media_uploaded;
    const allowed = kind === 'POST'
      ? postUse + amount <= settings.rows[0]!.daily_post_limit
        && (finalOutcome || postUse + amount <= settings.rows[0]!.daily_post_limit - settings.rows[0]!.reserve_final_outcomes)
      : mediaUse + amount <= settings.rows[0]!.daily_media_limit;
    if (!allowed) {
      await client.query('ROLLBACK');
      return null;
    }
    if (kind === 'POST') {
      await client.query(
        `UPDATE public.square_daily_quota
            SET posts_reserved=posts_reserved+$1,updated_at=NOW()
        WHERE quota_date=$2::DATE`,
        [amount, row.quota_date],
      );
    } else {
      await client.query(
        `UPDATE public.square_daily_quota
            SET media_reserved=media_reserved+$1,updated_at=NOW()
        WHERE quota_date=$2::DATE`,
        [amount, row.quota_date],
      );
    }
    await client.query('COMMIT');
    return row.quota_date;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function finalizeSquareQuota(
  kind: 'POST' | 'MEDIA',
  outcome: 'SUCCESS' | 'UNKNOWN' | 'RELEASE',
  quotaDate: string,
): Promise<void> {
  const client = await pool().connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO public.square_daily_quota(quota_date)
       VALUES($1::DATE) ON CONFLICT(quota_date) DO NOTHING`,
      [quotaDate],
    );
    if (kind === 'POST') {
      await client.query(
        `UPDATE public.square_daily_quota
            SET posts_reserved=GREATEST(0,posts_reserved-1),
                posts_published=posts_published+CASE WHEN $1='SUCCESS' THEN 1 ELSE 0 END,
                posts_unknown=posts_unknown+CASE WHEN $1='UNKNOWN' THEN 1 ELSE 0 END,
                updated_at=NOW()
          WHERE quota_date=$2::DATE`,
        [outcome, quotaDate],
      );
    } else {
      await client.query(
        `UPDATE public.square_daily_quota
            SET media_reserved=GREATEST(0,media_reserved-1),
                media_uploaded=media_uploaded+CASE WHEN $1='SUCCESS' THEN 1 ELSE 0 END,
                updated_at=NOW()
          WHERE quota_date=$2::DATE`,
        [outcome, quotaDate],
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
