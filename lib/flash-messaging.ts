import type { QueryResultRow } from 'pg';
import { pool, query } from './db';
import type { SubscriptionStatus } from './subscription-utils';

export const ANNOUNCEMENT_CATEGORIES = [
  'SPECIAL_OFFER',
  'RENEWAL_REMINDER',
  'IMPORTANT_ANNOUNCEMENT',
  'GENERAL_INFO',
] as const;
export type AnnouncementCategory = (typeof ANNOUNCEMENT_CATEGORIES)[number];

export const ANNOUNCEMENT_STATUSES = ['DRAFT', 'PUBLISHED', 'DEACTIVATED'] as const;
export type AnnouncementStatus = (typeof ANNOUNCEMENT_STATUSES)[number];

export const TARGET_MODES = [
  'ALL_USERS',
  'ACTIVE_SUBSCRIPTION',
  'EXPIRED_SUBSCRIPTION',
  'EXPIRING_SOON',
  'SELECTED_USERS',
] as const;
export type TargetMode = (typeof TARGET_MODES)[number];

export const RECEIPT_EVENTS = [
  'DELIVERED',
  'SEEN',
  'DISMISSED',
  'CTA_CLICKED',
] as const;
export type ReceiptEvent = (typeof RECEIPT_EVENTS)[number];

export const TITLE_MAX_LENGTH = 140;
export const BODY_MAX_LENGTH = 2000;
export const CTA_LABEL_MAX_LENGTH = 40;
export const CTA_PATH_MAX_LENGTH = 160;
export const DEFAULT_EXPIRING_WITHIN_DAYS = 7;
export const MAX_EXPIRING_WITHIN_DAYS = 30;
export const MAX_EXPLICIT_RECIPIENTS = 5000;

export const ALLOWED_CTA_DESTINATIONS: ReadonlyArray<{ path: string; label: string }> = [
  { path: '/dashboard#subscription-management', label: 'Subscription & Renewal' },
  { path: '/dashboard', label: 'Trading Dashboard' },
  { path: '/scanner', label: 'Market Scanner' },
  { path: '/scanner/history', label: 'Signal History' },
  { path: '/scanner/performance', label: 'Signal Performance' },
  { path: '/positions', label: 'Active Trades' },
  { path: '/trades', label: 'Trade History' },
  { path: '/binance', label: 'Exchange Connections' },
  { path: '/settings#trading-settings', label: 'Trading Settings' },
  { path: '/settings', label: 'Account Settings' },
  { path: '/notifications', label: 'Notifications Center' },
  { path: '/news', label: 'Crypto News' },
  { path: '/intelligence', label: 'Intelligence Watchlist' },
  { path: '/profile', label: 'Profile' },
];

const INTERNAL_CTA_PATH_REGEX =
  /^\/(dashboard|scanner(?:\/(?:history|performance|successful))?|positions|trades|binance|settings|notifications|news|profile|intelligence)(?:#[a-zA-Z0-9_-]+)?$/;

export class FlashMessagingError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = 'FlashMessagingError';
  }
}

export type QueryResultLike<Row> = {
  rows: Row[];
  rowCount: number | null;
};

export type QueryFn = <Row extends QueryResultRow = Record<string, unknown>>(
  sql: string,
  values?: readonly unknown[],
) => Promise<QueryResultLike<Row>>;

export type PoolClientLike = {
  query: QueryFn;
  release: () => void;
};

export type PoolLike = {
  connect: () => Promise<PoolClientLike>;
};

export type AnnouncementInput = {
  title: string;
  body: string;
  category: AnnouncementCategory;
  ctaLabel?: string | null;
  ctaPath?: string | null;
  targetMode: TargetMode;
  expiringWithinDays?: number;
  expiresAt?: string | null;
  recipientUserIds?: number[];
};

export type SanitizedAnnouncementInput = {
  title: string;
  body: string;
  category: AnnouncementCategory;
  ctaLabel: string | null;
  ctaPath: string | null;
  targetMode: TargetMode;
  expiringWithinDays: number;
  expiresAt: string | null;
  recipientUserIds: number[];
};

export type AdminAnnouncementRecord = {
  id: string;
  title: string;
  body: string;
  category: AnnouncementCategory;
  ctaLabel: string | null;
  ctaPath: string | null;
  status: AnnouncementStatus;
  targetMode: TargetMode;
  expiringWithinDays: number;
  expiresAt: string | null;
  createdBy: number;
  createdByEmail: string | null;
  publishedBy: number | null;
  deactivatedBy: number | null;
  publishedAt: string | null;
  deactivatedAt: string | null;
  createdAt: string;
  updatedAt: string;
  metrics: {
    targetedCount: number;
    deliveredCount: number;
    seenCount: number;
    dismissedCount: number;
    ctaClickedCount: number;
  };
};

export type RecipientPreviewUser = {
  id: number;
  email: string;
  fullName: string | null;
  subscriptionStatus: SubscriptionStatus;
  effectiveExpiresAt: string | null;
};

export type AnnouncementAuditEvent = {
  id: string;
  eventType: string;
  actorUserId: number | null;
  actorEmail: string | null;
  details: Record<string, unknown>;
  createdAt: string;
};

export type CustomerAnnouncement = {
  id: string;
  title: string;
  body: string;
  category: AnnouncementCategory;
  ctaLabel: string | null;
  ctaPath: string | null;
  publishedAt: string;
  expiresAt: string | null;
};

export type UserEligibilityContext = {
  userId: number;
  role: 'user' | 'admin';
  isActive: boolean;
  isEmailVerified: boolean;
  subscriptionStatus: SubscriptionStatus | null;
  effectiveExpiresAtMs: number | null;
};

export function sanitizeAnnouncementText(
  raw: string,
  fieldLabel: string,
  maxLength: number,
  options: { preserveNewlines?: boolean; allowEmpty?: boolean } = {},
): string {
  if (typeof raw !== 'string') {
    throw new FlashMessagingError('INVALID_TEXT', `${fieldLabel} must be text.`, 422);
  }
  const preserveNewlines = options.preserveNewlines ?? false;
  let cleaned = raw
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<\/?[a-zA-Z][^>]*>/g, '');

  if (preserveNewlines) {
    cleaned = cleaned
      .split('\n')
      .map((line) => line.replace(/[ \t]+/g, ' ').trim())
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  } else {
    cleaned = cleaned.replace(/\s+/g, ' ').trim();
  }

  if (!cleaned) {
    if (options.allowEmpty) return '';
    throw new FlashMessagingError('EMPTY_FIELD', `${fieldLabel} is required.`, 422);
  }
  if (cleaned.length > maxLength) {
    throw new FlashMessagingError(
      'FIELD_TOO_LONG',
      `${fieldLabel} must be ${maxLength} characters or fewer.`,
      422,
    );
  }
  return cleaned;
}

export function validateInternalCtaPath(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (trimmed.length > CTA_PATH_MAX_LENGTH) {
    throw new FlashMessagingError(
      'INVALID_CTA_PATH',
      `CTA destination must be ${CTA_PATH_MAX_LENGTH} characters or fewer.`,
      422,
    );
  }

  const lower = trimmed.toLowerCase();
  if (
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    trimmed.includes('?') ||
    /[\s<>"':`]/.test(trimmed) ||
    lower.includes('javascript:') ||
    lower.includes('data:') ||
    lower.includes('vbscript:')
  ) {
    throw new FlashMessagingError(
      'INVALID_CTA_PATH',
      'CTA destination must be an approved internal application route starting with /.',
      422,
    );
  }

  if (!INTERNAL_CTA_PATH_REGEX.test(trimmed)) {
    throw new FlashMessagingError(
      'INVALID_CTA_PATH',
      'CTA destination is not in the approved internal customer route whitelist.',
      422,
    );
  }

  return trimmed;
}

export function normalizeRecipientUserIds(ids: unknown): number[] {
  if (ids === undefined || ids === null) return [];
  if (!Array.isArray(ids)) {
    throw new FlashMessagingError('INVALID_RECIPIENTS', 'Recipient list must be an array of user IDs.', 422);
  }
  const unique = new Set<number>();
  for (const entry of ids) {
    if (typeof entry !== 'number' || !Number.isSafeInteger(entry) || entry <= 0) {
      throw new FlashMessagingError('INVALID_RECIPIENTS', 'Recipient user IDs must be positive integers.', 422);
    }
    unique.add(entry);
    if (unique.size > MAX_EXPLICIT_RECIPIENTS) {
      throw new FlashMessagingError(
        'TOO_MANY_RECIPIENTS',
        `At most ${MAX_EXPLICIT_RECIPIENTS} explicit recipients may be selected per announcement.`,
        422,
      );
    }
  }
  return [...unique];
}

export function validateAnnouncementInput(input: AnnouncementInput): SanitizedAnnouncementInput {
  if (!ANNOUNCEMENT_CATEGORIES.includes(input.category)) {
    throw new FlashMessagingError('INVALID_CATEGORY', 'Unsupported announcement category.', 422);
  }
  if (!TARGET_MODES.includes(input.targetMode)) {
    throw new FlashMessagingError('INVALID_TARGET_MODE', 'Unsupported targeting mode.', 422);
  }

  const title = sanitizeAnnouncementText(input.title, 'Title', TITLE_MAX_LENGTH, { preserveNewlines: false });
  const body = sanitizeAnnouncementText(input.body, 'Message body', BODY_MAX_LENGTH, { preserveNewlines: true });

  const rawLabel = input.ctaLabel?.trim() ?? '';
  const rawPath = input.ctaPath?.trim() ?? '';
  let ctaLabel: string | null = null;
  let ctaPath: string | null = null;

  if (rawLabel || rawPath) {
    if (!rawLabel || !rawPath) {
      throw new FlashMessagingError(
        'INVALID_CTA',
        'Provide both a CTA button label and an internal destination path, or leave both blank.',
        422,
      );
    }
    ctaLabel = sanitizeAnnouncementText(rawLabel, 'CTA button label', CTA_LABEL_MAX_LENGTH, {
      preserveNewlines: false,
    });
    ctaPath = validateInternalCtaPath(rawPath);
  }

  const expiringWithinDays = input.expiringWithinDays ?? DEFAULT_EXPIRING_WITHIN_DAYS;
  if (
    !Number.isSafeInteger(expiringWithinDays) ||
    expiringWithinDays < 1 ||
    expiringWithinDays > MAX_EXPIRING_WITHIN_DAYS
  ) {
    throw new FlashMessagingError(
      'INVALID_EXPIRING_WINDOW',
      `Expiring-soon window must be between 1 and ${MAX_EXPIRING_WITHIN_DAYS} days.`,
      422,
    );
  }

  let expiresAt: string | null = null;
  if (input.expiresAt !== undefined && input.expiresAt !== null && input.expiresAt.trim() !== '') {
    const parsedMs = Date.parse(input.expiresAt);
    if (!Number.isFinite(parsedMs)) {
      throw new FlashMessagingError('INVALID_EXPIRES_AT', 'Announcement expiration date is invalid.', 422);
    }
    expiresAt = new Date(parsedMs).toISOString();
  }

  const recipientUserIds =
    input.targetMode === 'SELECTED_USERS' ? normalizeRecipientUserIds(input.recipientUserIds) : [];

  return {
    title,
    body,
    category: input.category,
    ctaLabel,
    ctaPath,
    targetMode: input.targetMode,
    expiringWithinDays,
    expiresAt,
    recipientUserIds,
  };
}

export function canTransitionAnnouncementStatus(
  current: AnnouncementStatus,
  next: AnnouncementStatus,
): boolean {
  if (current === 'DRAFT' && next === 'PUBLISHED') return true;
  if (current === 'PUBLISHED' && next === 'DEACTIVATED') return true;
  return false;
}

export function isUserEligibleForAnnouncement(
  announcement: {
    status: AnnouncementStatus;
    targetMode: TargetMode;
    expiringWithinDays: number;
    expiresAtMs: number | null;
    selectedUserIds?: ReadonlySet<number>;
  },
  user: UserEligibilityContext,
  nowMs: number,
): boolean {
  if (!user.isActive || !user.isEmailVerified) return false;
  if (announcement.status !== 'PUBLISHED') return false;
  if (announcement.expiresAtMs !== null && announcement.expiresAtMs <= nowMs) return false;

  if (announcement.targetMode === 'SELECTED_USERS') {
    return announcement.selectedUserIds?.has(user.userId) ?? false;
  }

  if (user.role !== 'user') return false;

  switch (announcement.targetMode) {
    case 'ALL_USERS':
      return true;
    case 'ACTIVE_SUBSCRIPTION':
      return (
        (user.subscriptionStatus === 'FREE_TRIAL' || user.subscriptionStatus === 'PREMIUM_ACTIVE') &&
        user.effectiveExpiresAtMs !== null &&
        user.effectiveExpiresAtMs > nowMs
      );
    case 'EXPIRED_SUBSCRIPTION':
      return (
        user.subscriptionStatus === 'TRIAL_EXPIRED' ||
        user.subscriptionStatus === 'PREMIUM_EXPIRED' ||
        (user.effectiveExpiresAtMs !== null && user.effectiveExpiresAtMs <= nowMs)
      );
    case 'EXPIRING_SOON': {
      if (user.effectiveExpiresAtMs === null) return false;
      const horizonMs = nowMs + announcement.expiringWithinDays * 86_400_000;
      return (
        (user.subscriptionStatus === 'FREE_TRIAL' || user.subscriptionStatus === 'PREMIUM_ACTIVE') &&
        user.effectiveExpiresAtMs > nowMs &&
        user.effectiveExpiresAtMs <= horizonMs
      );
    }
    default:
      return false;
  }
}

export function summarizeReceipts(
  targetedCount: number,
  receipts: ReadonlyArray<{
    deliveredAt: string | null;
    seenAt: string | null;
    dismissedAt: string | null;
    ctaClickedAt: string | null;
  }>,
) {
  let deliveredCount = 0;
  let seenCount = 0;
  let dismissedCount = 0;
  let ctaClickedCount = 0;
  for (const row of receipts) {
    if (row.deliveredAt) deliveredCount += 1;
    if (row.seenAt) seenCount += 1;
    if (row.dismissedAt) dismissedCount += 1;
    if (row.ctaClickedAt) ctaClickedCount += 1;
  }
  return {
    targetedCount: Math.max(targetedCount, receipts.length),
    deliveredCount,
    seenCount,
    dismissedCount,
    ctaClickedCount,
  };
}

/**
 * Shared SQL predicate for segment eligibility.
 * Parameter convention:
 * - $targetModeParam: announcement.target_mode
 * - $expiringDaysParam: announcement.expiring_within_days
 * - $announcementIdParam: announcement.id (optional; null when previewing unsaved targetMode)
 * Expects aliases: u (public.users), s (public.subscriptions).
 */
function segmentEligibilitySql(
  targetModeParam: string,
  expiringDaysParam: string,
  announcementIdParam: string | null,
): string {
  const effectiveStatus = `
    CASE
      WHEN s.premium_expires_at > NOW() THEN 'PREMIUM_ACTIVE'
      WHEN s.premium_started_at IS NOT NULL THEN 'PREMIUM_EXPIRED'
      WHEN s.trial_expires_at > NOW() THEN 'FREE_TRIAL'
      ELSE 'TRIAL_EXPIRED'
    END
  `;
  const effectiveExpiry = `
    CASE
      WHEN s.premium_started_at IS NOT NULL THEN s.premium_expires_at
      ELSE s.trial_expires_at
    END
  `;

  const selectedClause = announcementIdParam
    ? `EXISTS (
         SELECT 1 FROM public.flash_announcement_recipients rcp
          WHERE rcp.announcement_id = ${announcementIdParam}
            AND rcp.user_id = u.id
       )`
    : 'FALSE';

  return `
    u.is_active = 1
    AND u.is_email_verified = 1
    AND (
      (${targetModeParam} = 'SELECTED_USERS' AND ${selectedClause})
      OR (
        u.role = 'user'
        AND (
          ${targetModeParam} = 'ALL_USERS'
          OR (
            ${targetModeParam} = 'ACTIVE_SUBSCRIPTION'
            AND s.user_id IS NOT NULL
            AND (${effectiveStatus}) IN ('FREE_TRIAL', 'PREMIUM_ACTIVE')
          )
          OR (
            ${targetModeParam} = 'EXPIRED_SUBSCRIPTION'
            AND s.user_id IS NOT NULL
            AND (${effectiveStatus}) IN ('TRIAL_EXPIRED', 'PREMIUM_EXPIRED')
          )
          OR (
            ${targetModeParam} = 'EXPIRING_SOON'
            AND s.user_id IS NOT NULL
            AND (${effectiveStatus}) IN ('FREE_TRIAL', 'PREMIUM_ACTIVE')
            AND (${effectiveExpiry}) > NOW()
            AND (${effectiveExpiry}) <= NOW() + (${expiringDaysParam}::integer * INTERVAL '1 day')
          )
        )
      )
    )
  `;
}

type AnnouncementRow = {
  id: string;
  title: string;
  body: string;
  category: AnnouncementCategory;
  cta_label: string | null;
  cta_path: string | null;
  status: AnnouncementStatus;
  target_mode: TargetMode;
  expiring_within_days: number;
  expires_at: string | null;
  created_by: number;
  created_by_email: string | null;
  published_by: number | null;
  deactivated_by: number | null;
  published_at: string | null;
  deactivated_at: string | null;
  created_at: string;
  updated_at: string;
  targeted_count: string;
  delivered_count: string;
  seen_count: string;
  dismissed_count: string;
  cta_clicked_count: string;
};

function mapAdminAnnouncement(row: AnnouncementRow): AdminAnnouncementRecord {
  return {
    id: row.id,
    title: row.title,
    body: row.body,
    category: row.category,
    ctaLabel: row.cta_label,
    ctaPath: row.cta_path,
    status: row.status,
    targetMode: row.target_mode,
    expiringWithinDays: Number(row.expiring_within_days),
    expiresAt: row.expires_at,
    createdBy: Number(row.created_by),
    createdByEmail: row.created_by_email,
    publishedBy: row.published_by === null ? null : Number(row.published_by),
    deactivatedBy: row.deactivated_by === null ? null : Number(row.deactivated_by),
    publishedAt: row.published_at,
    deactivatedAt: row.deactivated_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    metrics: {
      targetedCount: Number(row.targeted_count ?? 0),
      deliveredCount: Number(row.delivered_count ?? 0),
      seenCount: Number(row.seen_count ?? 0),
      dismissedCount: Number(row.dismissed_count ?? 0),
      ctaClickedCount: Number(row.cta_clicked_count ?? 0),
    },
  };
}

export function createFlashMessagingService(deps: {
  query: QueryFn;
  pool: PoolLike;
  env?: NodeJS.ProcessEnv;
}) {
  const runQuery = deps.query;
  const runPool = deps.pool;

  async function countEligibleRecipientsForAnnouncement(
    clientQuery: QueryFn,
    params: {
      announcementId: string | null;
      targetMode: TargetMode;
      expiringWithinDays: number;
      selectedUserIds?: number[];
    },
  ): Promise<number> {
    if (params.targetMode === 'SELECTED_USERS' && params.selectedUserIds) {
      if (params.selectedUserIds.length === 0) return 0;
      const res = await clientQuery<{ count: string }>(
        `SELECT COUNT(*)::text AS count
           FROM public.users u
          WHERE u.id = ANY($1::integer[])
            AND u.is_active = 1
            AND u.is_email_verified = 1`,
        [params.selectedUserIds],
      );
      return Number(res.rows[0]?.count ?? 0);
    }

    const res = await clientQuery<{ count: string }>(
      `SELECT COUNT(*)::text AS count
         FROM public.users u
         LEFT JOIN public.subscriptions s ON s.user_id = u.id
        WHERE ${segmentEligibilitySql('$1', '$2', params.announcementId ? '$3' : null)}`,
      params.announcementId
        ? [params.targetMode, params.expiringWithinDays, params.announcementId]
        : [params.targetMode, params.expiringWithinDays],
    );
    return Number(res.rows[0]?.count ?? 0);
  }

  async function listAdminAnnouncements(filters: {
    status?: AnnouncementStatus | 'ALL';
    category?: AnnouncementCategory | 'ALL';
    search?: string;
    page?: number;
    pageSize?: number;
  } = {}) {
    const status = filters.status ?? 'ALL';
    const category = filters.category ?? 'ALL';
    const search = (filters.search ?? '').trim();
    const pageSize = Math.max(1, Math.min(50, filters.pageSize ?? 20));
    const page = Math.max(1, filters.page ?? 1);
    const offset = (page - 1) * pageSize;

    const [rowsResult, countResult] = await Promise.all([
      runQuery<AnnouncementRow>(
        `SELECT a.id::text, a.title, a.body, a.category, a.cta_label, a.cta_path,
                a.status, a.target_mode, a.expiring_within_days, a.expires_at,
                a.created_by, creator.email::text AS created_by_email,
                a.published_by, a.deactivated_by, a.published_at, a.deactivated_at,
                a.created_at, a.updated_at,
                GREATEST(
                  (SELECT COUNT(*)::bigint FROM public.flash_announcement_receipts r WHERE r.announcement_id = a.id),
                  (SELECT COUNT(*)::bigint
                     FROM public.users u
                     LEFT JOIN public.subscriptions s ON s.user_id = u.id
                    WHERE ${segmentEligibilitySql('a.target_mode', 'a.expiring_within_days', 'a.id')})
                )::text AS targeted_count,
                (SELECT COUNT(*)::text FROM public.flash_announcement_receipts r WHERE r.announcement_id = a.id AND r.delivered_at IS NOT NULL) AS delivered_count,
                (SELECT COUNT(*)::text FROM public.flash_announcement_receipts r WHERE r.announcement_id = a.id AND r.seen_at IS NOT NULL) AS seen_count,
                (SELECT COUNT(*)::text FROM public.flash_announcement_receipts r WHERE r.announcement_id = a.id AND r.dismissed_at IS NOT NULL) AS dismissed_count,
                (SELECT COUNT(*)::text FROM public.flash_announcement_receipts r WHERE r.announcement_id = a.id AND r.cta_clicked_at IS NOT NULL) AS cta_clicked_count
           FROM public.flash_announcements a
           LEFT JOIN public.users creator ON creator.id = a.created_by
          WHERE ($1 = 'ALL' OR a.status = $1)
            AND ($2 = 'ALL' OR a.category = $2)
            AND ($3 = '' OR a.title ILIKE '%' || $3 || '%' OR a.body ILIKE '%' || $3 || '%')
          ORDER BY a.created_at DESC, a.id DESC
          LIMIT $4 OFFSET $5`,
        [status, category, search, pageSize, offset],
      ),
      runQuery<{ total: string; draft_count: string; published_count: string; deactivated_count: string }>(
        `SELECT COUNT(*)::text AS total,
                COUNT(*) FILTER (WHERE status = 'DRAFT')::text AS draft_count,
                COUNT(*) FILTER (WHERE status = 'PUBLISHED')::text AS published_count,
                COUNT(*) FILTER (WHERE status = 'DEACTIVATED')::text AS deactivated_count
           FROM public.flash_announcements
          WHERE ($1 = 'ALL' OR status = $1)
            AND ($2 = 'ALL' OR category = $2)
            AND ($3 = '' OR title ILIKE '%' || $3 || '%' OR body ILIKE '%' || $3 || '%')`,
        [status, category, search],
      ),
    ]);

    const summary = countResult.rows[0];
    return {
      announcements: rowsResult.rows.map(mapAdminAnnouncement),
      total: Number(summary?.total ?? 0),
      summary: {
        draftCount: Number(summary?.draft_count ?? 0),
        publishedCount: Number(summary?.published_count ?? 0),
        deactivatedCount: Number(summary?.deactivated_count ?? 0),
      },
      page,
      pageSize,
    };
  }

  async function getAdminAnnouncementDetail(id: string) {
    if (!/^\d{1,20}$/.test(id)) {
      throw new FlashMessagingError('NOT_FOUND', 'Announcement not found.', 404);
    }

    const rowResult = await runQuery<AnnouncementRow>(
      `SELECT a.id::text, a.title, a.body, a.category, a.cta_label, a.cta_path,
              a.status, a.target_mode, a.expiring_within_days, a.expires_at,
              a.created_by, creator.email::text AS created_by_email,
              a.published_by, a.deactivated_by, a.published_at, a.deactivated_at,
              a.created_at, a.updated_at,
              GREATEST(
                (SELECT COUNT(*)::bigint FROM public.flash_announcement_receipts r WHERE r.announcement_id = a.id),
                (SELECT COUNT(*)::bigint
                   FROM public.users u
                   LEFT JOIN public.subscriptions s ON s.user_id = u.id
                  WHERE ${segmentEligibilitySql('a.target_mode', 'a.expiring_within_days', 'a.id')})
              )::text AS targeted_count,
              (SELECT COUNT(*)::text FROM public.flash_announcement_receipts r WHERE r.announcement_id = a.id AND r.delivered_at IS NOT NULL) AS delivered_count,
              (SELECT COUNT(*)::text FROM public.flash_announcement_receipts r WHERE r.announcement_id = a.id AND r.seen_at IS NOT NULL) AS seen_count,
              (SELECT COUNT(*)::text FROM public.flash_announcement_receipts r WHERE r.announcement_id = a.id AND r.dismissed_at IS NOT NULL) AS dismissed_count,
              (SELECT COUNT(*)::text FROM public.flash_announcement_receipts r WHERE r.announcement_id = a.id AND r.cta_clicked_at IS NOT NULL) AS cta_clicked_count
         FROM public.flash_announcements a
         LEFT JOIN public.users creator ON creator.id = a.created_by
        WHERE a.id = $1::bigint`,
      [id],
    );
    const row = rowResult.rows[0];
    if (!row) {
      throw new FlashMessagingError('NOT_FOUND', 'Announcement not found.', 404);
    }

    const [recipientsRes, auditRes] = await Promise.all([
      runQuery<{
        id: number;
        email: string;
        full_name: string | null;
        subscription_status: SubscriptionStatus;
        effective_expires_at: string | null;
      }>(
        `SELECT u.id, u.email::text, u.full_name,
                CASE
                  WHEN s.premium_expires_at > NOW() THEN 'PREMIUM_ACTIVE'
                  WHEN s.premium_started_at IS NOT NULL THEN 'PREMIUM_EXPIRED'
                  WHEN s.trial_expires_at > NOW() THEN 'FREE_TRIAL'
                  ELSE 'TRIAL_EXPIRED'
                END AS subscription_status,
                CASE
                  WHEN s.premium_started_at IS NOT NULL THEN s.premium_expires_at
                  ELSE s.trial_expires_at
                END AS effective_expires_at
           FROM public.flash_announcement_recipients rcp
           JOIN public.users u ON u.id = rcp.user_id
           LEFT JOIN public.subscriptions s ON s.user_id = u.id
          WHERE rcp.announcement_id = $1::bigint
          ORDER BY u.email ASC`,
        [id],
      ),
      runQuery<{
        id: string;
        event_type: string;
        actor_user_id: number | null;
        actor_email: string | null;
        details: Record<string, unknown>;
        created_at: string;
      }>(
        `SELECT ev.id::text, ev.event_type, ev.actor_user_id, actor.email::text AS actor_email,
                ev.details, ev.created_at
           FROM public.flash_announcement_audit_events ev
           LEFT JOIN public.users actor ON actor.id = ev.actor_user_id
          WHERE ev.announcement_id = $1::bigint
          ORDER BY ev.created_at DESC, ev.id DESC
          LIMIT 100`,
        [id],
      ),
    ]);

    return {
      announcement: mapAdminAnnouncement(row),
      selectedRecipients: recipientsRes.rows.map((u) => ({
        id: u.id,
        email: u.email,
        fullName: u.full_name,
        subscriptionStatus: u.subscription_status,
        effectiveExpiresAt: u.effective_expires_at,
      })),
      auditEvents: auditRes.rows.map((ev) => ({
        id: ev.id,
        eventType: ev.event_type,
        actorUserId: ev.actor_user_id === null ? null : Number(ev.actor_user_id),
        actorEmail: ev.actor_email,
        details: ev.details ?? {},
        createdAt: ev.created_at,
      })),
    };
  }

  async function replaceRecipientsTx(
    clientQuery: QueryFn,
    announcementId: string,
    adminUserId: number,
    userIds: number[],
  ) {
    await clientQuery(
      `DELETE FROM public.flash_announcement_recipients
        WHERE announcement_id = $1::bigint`,
      [announcementId],
    );
    if (userIds.length === 0) return [];
    const inserted = await clientQuery<{ user_id: number }>(
      `INSERT INTO public.flash_announcement_recipients (announcement_id, user_id, added_by)
       SELECT $1::bigint, u.id, $2::integer
         FROM public.users u
        WHERE u.id = ANY($3::integer[])
          AND u.is_active = 1
          AND u.is_email_verified = 1
       ON CONFLICT (announcement_id, user_id) DO NOTHING
       RETURNING user_id`,
      [announcementId, adminUserId, userIds],
    );
    return inserted.rows.map((r) => Number(r.user_id));
  }

  async function createAnnouncementDraft(adminUserId: number, rawInput: AnnouncementInput) {
    const clean = validateAnnouncementInput(rawInput);
    const client = await runPool.connect();
    let txOpen = false;
    try {
      await client.query('BEGIN');
      txOpen = true;
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO public.flash_announcements
           (title, body, category, cta_label, cta_path, status, target_mode,
            expiring_within_days, expires_at, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, 'DRAFT', $6, $7, $8, $9, $9)
         RETURNING id::text`,
        [
          clean.title,
          clean.body,
          clean.category,
          clean.ctaLabel,
          clean.ctaPath,
          clean.targetMode,
          clean.expiringWithinDays,
          clean.expiresAt,
          adminUserId,
        ],
      );
      const id = inserted.rows[0]!.id;
      let storedRecipientIds: number[] = [];
      if (clean.targetMode === 'SELECTED_USERS' && clean.recipientUserIds.length > 0) {
        storedRecipientIds = await replaceRecipientsTx(client.query.bind(client), id, adminUserId, clean.recipientUserIds);
      }

      await client.query(
        `INSERT INTO public.flash_announcement_audit_events
           (announcement_id, actor_user_id, event_type, details)
         VALUES ($1::bigint, $2, 'CREATED', $3::jsonb)`,
        [
          id,
          adminUserId,
          JSON.stringify({
            category: clean.category,
            targetMode: clean.targetMode,
            expiringWithinDays: clean.expiringWithinDays,
            selectedRecipientCount: storedRecipientIds.length,
          }),
        ],
      );
      await client.query('COMMIT');
      txOpen = false;
      return await getAdminAnnouncementDetail(id);
    } catch (error) {
      if (txOpen) {
        await client.query('ROLLBACK').catch(() => undefined);
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async function updateAnnouncementDraft(
    id: string,
    adminUserId: number,
    rawInput: AnnouncementInput,
  ) {
    if (!/^\d{1,20}$/.test(id)) {
      throw new FlashMessagingError('NOT_FOUND', 'Announcement not found.', 404);
    }
    const clean = validateAnnouncementInput(rawInput);
    const client = await runPool.connect();
    let txOpen = false;
    try {
      await client.query('BEGIN');
      txOpen = true;
      const existingRes = await client.query<{ status: AnnouncementStatus }>(
        `SELECT status FROM public.flash_announcements WHERE id = $1::bigint FOR UPDATE`,
        [id],
      );
      const existing = existingRes.rows[0];
      if (!existing) {
        throw new FlashMessagingError('NOT_FOUND', 'Announcement not found.', 404);
      }
      if (existing.status !== 'DRAFT') {
        throw new FlashMessagingError(
          'IMMUTABLE_ANNOUNCEMENT',
          'Only draft announcements can be edited. Deactivate and create a new announcement if changes are needed.',
          409,
        );
      }

      await client.query(
        `UPDATE public.flash_announcements
            SET title = $2,
                body = $3,
                category = $4,
                cta_label = $5,
                cta_path = $6,
                target_mode = $7,
                expiring_within_days = $8,
                expires_at = $9,
                updated_by = $10,
                updated_at = NOW()
          WHERE id = $1::bigint`,
        [
          id,
          clean.title,
          clean.body,
          clean.category,
          clean.ctaLabel,
          clean.ctaPath,
          clean.targetMode,
          clean.expiringWithinDays,
          clean.expiresAt,
          adminUserId,
        ],
      );

      const storedRecipientIds = await replaceRecipientsTx(
        client.query.bind(client),
        id,
        adminUserId,
        clean.targetMode === 'SELECTED_USERS' ? clean.recipientUserIds : [],
      );

      await client.query(
        `INSERT INTO public.flash_announcement_audit_events
           (announcement_id, actor_user_id, event_type, details)
         VALUES ($1::bigint, $2, 'UPDATED', $3::jsonb)`,
        [
          id,
          adminUserId,
          JSON.stringify({
            category: clean.category,
            targetMode: clean.targetMode,
            expiringWithinDays: clean.expiringWithinDays,
            selectedRecipientCount: storedRecipientIds.length,
          }),
        ],
      );

      await client.query('COMMIT');
      txOpen = false;
      return await getAdminAnnouncementDetail(id);
    } catch (error) {
      if (txOpen) {
        await client.query('ROLLBACK').catch(() => undefined);
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async function publishAnnouncement(id: string, adminUserId: number) {
    if (!/^\d{1,20}$/.test(id)) {
      throw new FlashMessagingError('NOT_FOUND', 'Announcement not found.', 404);
    }
    const client = await runPool.connect();
    let txOpen = false;
    try {
      await client.query('BEGIN');
      txOpen = true;
      const existingRes = await client.query<{
        status: AnnouncementStatus;
        target_mode: TargetMode;
        expiring_within_days: number;
        expires_at: string | null;
      }>(
        `SELECT status, target_mode, expiring_within_days, expires_at
           FROM public.flash_announcements
          WHERE id = $1::bigint
          FOR UPDATE`,
        [id],
      );
      const existing = existingRes.rows[0];
      if (!existing) {
        throw new FlashMessagingError('NOT_FOUND', 'Announcement not found.', 404);
      }
      if (!canTransitionAnnouncementStatus(existing.status, 'PUBLISHED')) {
        throw new FlashMessagingError(
          'INVALID_STATUS_TRANSITION',
          `Cannot publish an announcement in ${existing.status} state.`,
          409,
        );
      }
      if (existing.expires_at && Date.parse(existing.expires_at) <= Date.now()) {
        throw new FlashMessagingError(
          'EXPIRED_SCHEDULE',
          'Expiration time must be in the future before publishing.',
          422,
        );
      }

      const eligibleCount = await countEligibleRecipientsForAnnouncement(client.query.bind(client), {
        announcementId: id,
        targetMode: existing.target_mode,
        expiringWithinDays: Number(existing.expiring_within_days),
      });

      if (existing.target_mode === 'SELECTED_USERS' && eligibleCount === 0) {
        throw new FlashMessagingError(
          'NO_RECIPIENTS_SELECTED',
          'Select at least one active, email-verified user before publishing a Selected Users announcement.',
          422,
        );
      }

      await client.query(
        `UPDATE public.flash_announcements
            SET status = 'PUBLISHED',
                published_by = $2,
                published_at = NOW(),
                updated_by = $2,
                updated_at = NOW()
          WHERE id = $1::bigint`,
        [id, adminUserId],
      );

      await client.query(
        `INSERT INTO public.flash_announcement_audit_events
           (announcement_id, actor_user_id, event_type, details)
         VALUES ($1::bigint, $2, 'PUBLISHED', $3::jsonb)`,
        [
          id,
          adminUserId,
          JSON.stringify({
            targetMode: existing.target_mode,
            estimatedTargetedCount: eligibleCount,
          }),
        ],
      );

      await client.query('COMMIT');
      txOpen = false;
      return await getAdminAnnouncementDetail(id);
    } catch (error) {
      if (txOpen) {
        await client.query('ROLLBACK').catch(() => undefined);
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async function deactivateAnnouncement(id: string, adminUserId: number, reason?: string | null) {
    if (!/^\d{1,20}$/.test(id)) {
      throw new FlashMessagingError('NOT_FOUND', 'Announcement not found.', 404);
    }
    const cleanReason = reason?.trim()
      ? sanitizeAnnouncementText(reason, 'Deactivation reason', 300, { preserveNewlines: false })
      : null;

    const client = await runPool.connect();
    let txOpen = false;
    try {
      await client.query('BEGIN');
      txOpen = true;
      const existingRes = await client.query<{ status: AnnouncementStatus }>(
        `SELECT status FROM public.flash_announcements WHERE id = $1::bigint FOR UPDATE`,
        [id],
      );
      const existing = existingRes.rows[0];
      if (!existing) {
        throw new FlashMessagingError('NOT_FOUND', 'Announcement not found.', 404);
      }
      if (!canTransitionAnnouncementStatus(existing.status, 'DEACTIVATED')) {
        throw new FlashMessagingError(
          'INVALID_STATUS_TRANSITION',
          `Only published announcements can be deactivated (current state: ${existing.status}).`,
          409,
        );
      }

      await client.query(
        `UPDATE public.flash_announcements
            SET status = 'DEACTIVATED',
                deactivated_by = $2,
                deactivated_at = NOW(),
                updated_by = $2,
                updated_at = NOW()
          WHERE id = $1::bigint`,
        [id, adminUserId],
      );

      await client.query(
        `INSERT INTO public.flash_announcement_audit_events
           (announcement_id, actor_user_id, event_type, details)
         VALUES ($1::bigint, $2, 'DEACTIVATED', $3::jsonb)`,
        [id, adminUserId, JSON.stringify({ reason: cleanReason })],
      );

      await client.query('COMMIT');
      txOpen = false;
      return await getAdminAnnouncementDetail(id);
    } catch (error) {
      if (txOpen) {
        await client.query('ROLLBACK').catch(() => undefined);
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async function previewTargetRecipients(input: {
    targetMode: TargetMode;
    expiringWithinDays?: number;
    search?: string;
    page?: number;
    pageSize?: number;
    selectedUserIds?: number[];
  }) {
    const targetMode = input.targetMode;
    const expiringWithinDays = Math.max(
      1,
      Math.min(MAX_EXPIRING_WITHIN_DAYS, input.expiringWithinDays ?? DEFAULT_EXPIRING_WITHIN_DAYS),
    );
    const search = (input.search ?? '').trim();
    const pageSize = Math.max(1, Math.min(50, input.pageSize ?? 20));
    const page = Math.max(1, input.page ?? 1);
    const offset = (page - 1) * pageSize;

    const effectiveStatusExpr = `
      CASE
        WHEN s.premium_expires_at > NOW() THEN 'PREMIUM_ACTIVE'
        WHEN s.premium_started_at IS NOT NULL THEN 'PREMIUM_EXPIRED'
        WHEN s.trial_expires_at > NOW() THEN 'FREE_TRIAL'
        ELSE 'TRIAL_EXPIRED'
      END
    `;
    const effectiveExpiryExpr = `
      CASE
        WHEN s.premium_started_at IS NOT NULL THEN s.premium_expires_at
        ELSE s.trial_expires_at
      END
    `;

    // For SELECTED_USERS, directory search lists all active verified users so admin can search & pick.
    const directoryFilter =
      targetMode === 'SELECTED_USERS'
        ? `u.is_active = 1 AND u.is_email_verified = 1`
        : segmentEligibilitySql('$1', '$2', null);

    const searchClause = `AND ($3 = '' OR u.email::text ILIKE '%' || $3 || '%' OR COALESCE(u.full_name, '') ILIKE '%' || $3 || '%' OR u.id::text = $3)`;

    const paramsList =
      targetMode === 'SELECTED_USERS'
        ? [search, pageSize, offset]
        : [targetMode, expiringWithinDays, search, pageSize, offset];

    const listSql =
      targetMode === 'SELECTED_USERS'
        ? `SELECT u.id, u.email::text, u.full_name,
                  ${effectiveStatusExpr} AS subscription_status,
                  ${effectiveExpiryExpr} AS effective_expires_at
             FROM public.users u
             LEFT JOIN public.subscriptions s ON s.user_id = u.id
            WHERE u.is_active = 1
              AND u.is_email_verified = 1
              AND ($1 = '' OR u.email::text ILIKE '%' || $1 || '%' OR COALESCE(u.full_name, '') ILIKE '%' || $1 || '%' OR u.id::text = $1)
            ORDER BY u.role DESC, u.created_at DESC, u.id DESC
            LIMIT $2 OFFSET $3`
        : `SELECT u.id, u.email::text, u.full_name,
                  ${effectiveStatusExpr} AS subscription_status,
                  ${effectiveExpiryExpr} AS effective_expires_at
             FROM public.users u
             LEFT JOIN public.subscriptions s ON s.user_id = u.id
            WHERE ${directoryFilter}
              ${searchClause}
            ORDER BY u.created_at DESC, u.id DESC
            LIMIT $4 OFFSET $5`;

    const countSql =
      targetMode === 'SELECTED_USERS'
        ? `SELECT COUNT(*)::text AS count
             FROM public.users u
            WHERE u.is_active = 1
              AND u.is_email_verified = 1
              AND ($1 = '' OR u.email::text ILIKE '%' || $1 || '%' OR COALESCE(u.full_name, '') ILIKE '%' || $1 || '%' OR u.id::text = $1)`
        : `SELECT COUNT(*)::text AS count
             FROM public.users u
             LEFT JOIN public.subscriptions s ON s.user_id = u.id
            WHERE ${directoryFilter}
              ${searchClause}`;

    const countParams =
      targetMode === 'SELECTED_USERS' ? [search] : [targetMode, expiringWithinDays, search];

    const [usersRes, matchingCountRes, totalSegmentCount] = await Promise.all([
      runQuery<{
        id: number;
        email: string;
        full_name: string | null;
        subscription_status: SubscriptionStatus;
        effective_expires_at: string | null;
      }>(listSql, paramsList),
      runQuery<{ count: string }>(countSql, countParams),
      countEligibleRecipientsForAnnouncement(runQuery, {
        announcementId: null,
        targetMode,
        expiringWithinDays,
        selectedUserIds: targetMode === 'SELECTED_USERS' ? (input.selectedUserIds ?? []) : undefined,
      }),
    ]);

    return {
      targetMode,
      expiringWithinDays,
      totalEligibleCount: totalSegmentCount,
      matchingCount: Number(matchingCountRes.rows[0]?.count ?? 0),
      page,
      pageSize,
      users: usersRes.rows.map((u) => ({
        id: Number(u.id),
        email: u.email,
        fullName: u.full_name,
        subscriptionStatus: u.subscription_status,
        effectiveExpiresAt: u.effective_expires_at,
      })),
    };
  }

  async function requestAiDraftHelper(input: {
    adminUserId: number;
    category: AnnouncementCategory;
    goal?: string;
    announcementId?: string;
  }) {
    const env = deps.env ?? process.env;
    const envEnabled = env.SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED === 'true';
    const freeAuthorized = env.SMARTEXIT_AI_FREE_USE_AUTHORIZED === 'true';
    const paidAuthorized = env.SMARTEXIT_AI_PAID_CALLS_AUTHORIZED === 'true';

    let supervisorAllows = false;
    try {
      const settingsRes = await runQuery<{
        emergency_stop: boolean;
        external_calls_enabled: boolean;
        daily_request_limit: number;
        daily_token_limit: number;
        daily_spend_limit_usd: string;
      }>(
        `SELECT emergency_stop, external_calls_enabled, daily_request_limit,
                daily_token_limit, daily_spend_limit_usd::text
           FROM public.ai_supervisor_settings
          WHERE singleton_id = TRUE`,
      );
      const settings = settingsRes.rows[0];
      if (
        settings &&
        envEnabled &&
        !settings.emergency_stop &&
        settings.external_calls_enabled &&
        settings.daily_request_limit >= 1 &&
        settings.daily_token_limit >= 1
      ) {
        const spendLimit = Number(settings.daily_spend_limit_usd);
        supervisorAllows = freeAuthorized || (paidAuthorized && Number.isFinite(spendLimit) && spendLimit > 0);
      }
    } catch {
      supervisorAllows = false;
    }

    if (input.announcementId && /^\d{1,20}$/.test(input.announcementId)) {
      await runQuery(
        `INSERT INTO public.flash_announcement_audit_events
           (announcement_id, actor_user_id, event_type, details)
         VALUES ($1::bigint, $2, 'AI_DRAFT_REQUESTED', $3::jsonb)`,
        [
          input.announcementId,
          input.adminUserId,
          JSON.stringify({ available: supervisorAllows, category: input.category }),
        ],
      ).catch(() => undefined);
    }

    if (!supervisorAllows) {
      return {
        available: false,
        notice:
          'External AI drafting is disabled by AI spending and supervisor safety gates. Use manual editing or local presets instead.',
        draft: null,
      };
    }

    return {
      available: false,
      notice:
        'AI spending gates allow dispatch, but automated announcement copy calls are kept offline to prevent unintended token charges. Use local templates or manual editing.',
      draft: null,
    };
  }

  /**
   * Customer-facing: returns ONLY pending eligible published announcements for the authenticated user.
   * Works for ALL authenticated active verified users (including expired trial & expired premium users).
   * Never returns targeting criteria, other users, or admin metadata.
   */
  async function getPendingUserAnnouncements(userId: number): Promise<CustomerAnnouncement[]> {
    const res = await runQuery<{
      id: string;
      title: string;
      body: string;
      category: AnnouncementCategory;
      cta_label: string | null;
      cta_path: string | null;
      published_at: string;
      expires_at: string | null;
    }>(
      `SELECT a.id::text, a.title, a.body, a.category, a.cta_label, a.cta_path,
              a.published_at, a.expires_at
         FROM public.flash_announcements a
         JOIN public.users u ON u.id = $1::integer
         LEFT JOIN public.subscriptions s ON s.user_id = u.id
        WHERE a.status = 'PUBLISHED'
          AND (a.expires_at IS NULL OR a.expires_at > NOW())
          AND ${segmentEligibilitySql('a.target_mode', 'a.expiring_within_days', 'a.id')}
          AND NOT EXISTS (
            SELECT 1 FROM public.flash_announcement_receipts r
             WHERE r.announcement_id = a.id
               AND r.user_id = $1::integer
               AND r.dismissed_at IS NOT NULL
          )
        ORDER BY a.published_at DESC, a.id DESC
        LIMIT 20`,
      [userId],
    );

    return res.rows.map((row) => ({
      id: row.id,
      title: row.title,
      body: row.body,
      category: row.category,
      ctaLabel: row.cta_label,
      ctaPath: row.cta_path,
      publishedAt: row.published_at,
      expiresAt: row.expires_at,
    }));
  }

  /**
   * Customer-facing: idempotently records DELIVERED / SEEN / DISMISSED / CTA_CLICKED
   * for an announcement that the authenticated user is eligible to view.
   * Rejects announcements the user is NOT eligible for (strict cross-user isolation).
   */
  async function recordAnnouncementReceipt(input: {
    announcementId: string;
    userId: number;
    event: ReceiptEvent;
  }) {
    if (!/^\d{1,20}$/.test(input.announcementId)) {
      throw new FlashMessagingError('NOT_FOUND', 'Announcement not found.', 404);
    }
    if (!RECEIPT_EVENTS.includes(input.event)) {
      throw new FlashMessagingError('INVALID_EVENT', 'Unsupported receipt event.', 422);
    }

    const res = await runQuery<{
      announcement_id: string;
      delivered_at: string | null;
      seen_at: string | null;
      dismissed_at: string | null;
      cta_clicked_at: string | null;
      last_event: ReceiptEvent;
    }>(
      `WITH eligible AS (
         SELECT a.id AS announcement_id, u.id AS user_id
           FROM public.flash_announcements a
           JOIN public.users u ON u.id = $2::integer
           LEFT JOIN public.subscriptions s ON s.user_id = u.id
          WHERE a.id = $1::bigint
            AND (
              (
                a.status = 'PUBLISHED'
                AND (a.expires_at IS NULL OR a.expires_at > NOW())
                AND ${segmentEligibilitySql('a.target_mode', 'a.expiring_within_days', 'a.id')}
              )
              OR EXISTS (
                SELECT 1 FROM public.flash_announcement_receipts existing_r
                 WHERE existing_r.announcement_id = a.id
                   AND existing_r.user_id = $2::integer
              )
            )
          LIMIT 1
       )
       INSERT INTO public.flash_announcement_receipts (
         announcement_id,
         user_id,
         delivered_at,
         seen_at,
         dismissed_at,
         cta_clicked_at,
         last_event,
         updated_at
       )
       SELECT
         eligible.announcement_id,
         eligible.user_id,
         NOW(),
         CASE WHEN $3 IN ('SEEN', 'DISMISSED', 'CTA_CLICKED') THEN NOW() ELSE NULL END,
         CASE WHEN $3 = 'DISMISSED' THEN NOW() ELSE NULL END,
         CASE WHEN $3 = 'CTA_CLICKED' THEN NOW() ELSE NULL END,
         $3,
         NOW()
       FROM eligible
       ON CONFLICT (announcement_id, user_id) DO UPDATE SET
         delivered_at = COALESCE(public.flash_announcement_receipts.delivered_at, NOW()),
         seen_at = CASE
           WHEN $3 IN ('SEEN', 'DISMISSED', 'CTA_CLICKED')
             THEN COALESCE(public.flash_announcement_receipts.seen_at, NOW())
           ELSE public.flash_announcement_receipts.seen_at
         END,
         dismissed_at = CASE
           WHEN $3 = 'DISMISSED'
             THEN COALESCE(public.flash_announcement_receipts.dismissed_at, NOW())
           ELSE public.flash_announcement_receipts.dismissed_at
         END,
         cta_clicked_at = CASE
           WHEN $3 = 'CTA_CLICKED'
             THEN COALESCE(public.flash_announcement_receipts.cta_clicked_at, NOW())
           ELSE public.flash_announcement_receipts.cta_clicked_at
         END,
         last_event = $3,
         updated_at = NOW()
       RETURNING announcement_id::text, delivered_at, seen_at, dismissed_at, cta_clicked_at, last_event`,
      [input.announcementId, input.userId, input.event],
    );

    const recorded = res.rows[0];
    if (!recorded) {
      throw new FlashMessagingError('NOT_FOUND', 'Announcement not found.', 404);
    }

    return {
      announcementId: recorded.announcement_id,
      event: input.event,
      deliveredAt: recorded.delivered_at,
      seenAt: recorded.seen_at,
      dismissedAt: recorded.dismissed_at,
      ctaClickedAt: recorded.cta_clicked_at,
    };
  }

  return {
    listAdminAnnouncements,
    getAdminAnnouncementDetail,
    createAnnouncementDraft,
    updateAnnouncementDraft,
    publishAnnouncement,
    deactivateAnnouncement,
    previewTargetRecipients,
    requestAiDraftHelper,
    getPendingUserAnnouncements,
    recordAnnouncementReceipt,
  };
}

const defaultService = createFlashMessagingService({
  query: <Row extends QueryResultRow = Record<string, unknown>>(
    sql: string,
    values?: readonly unknown[],
  ) => query<Row>(sql, values),
  pool: { connect: () => pool().connect() },
});

export const {
  listAdminAnnouncements,
  getAdminAnnouncementDetail,
  createAnnouncementDraft,
  updateAnnouncementDraft,
  publishAnnouncement,
  deactivateAnnouncement,
  previewTargetRecipients,
  requestAiDraftHelper,
  getPendingUserAnnouncements,
  recordAnnouncementReceipt,
} = defaultService;
