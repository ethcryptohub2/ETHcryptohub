import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  BODY_MAX_LENGTH,
  CTA_LABEL_MAX_LENGTH,
  TITLE_MAX_LENGTH,
  canTransitionAnnouncementStatus,
  createFlashMessagingService,
  FlashMessagingError,
  isUserEligibleForAnnouncement,
  sanitizeAnnouncementText,
  summarizeReceipts,
  validateAnnouncementInput,
  validateInternalCtaPath,
} from './flash-messaging.ts';

const DAY_MS = 86_400_000;
const NOW_MS = Date.parse('2026-12-06T12:00:00.000Z');

test('Targeting eligibility handles ALL_USERS, ACTIVE_SUBSCRIPTION, EXPIRED_SUBSCRIPTION, EXPIRING_SOON, and SELECTED_USERS', () => {
  const activePremium = {
    userId: 101,
    role: 'user',
    isActive: true,
    isEmailVerified: true,
    subscriptionStatus: 'PREMIUM_ACTIVE',
    effectiveExpiresAtMs: NOW_MS + 20 * DAY_MS,
  };
  const expiringSoonTrial = {
    userId: 102,
    role: 'user',
    isActive: true,
    isEmailVerified: true,
    subscriptionStatus: 'FREE_TRIAL',
    effectiveExpiresAtMs: NOW_MS + 3 * DAY_MS,
  };
  const expiredPremium = {
    userId: 103,
    role: 'user',
    isActive: true,
    isEmailVerified: true,
    subscriptionStatus: 'PREMIUM_EXPIRED',
    effectiveExpiresAtMs: NOW_MS - 2 * DAY_MS,
  };
  const expiredTrial = {
    userId: 104,
    role: 'user',
    isActive: true,
    isEmailVerified: true,
    subscriptionStatus: 'TRIAL_EXPIRED',
    effectiveExpiresAtMs: NOW_MS - 1 * DAY_MS,
  };
  const inactiveUser = {
    userId: 105,
    role: 'user',
    isActive: false,
    isEmailVerified: true,
    subscriptionStatus: 'PREMIUM_ACTIVE',
    effectiveExpiresAtMs: NOW_MS + 10 * DAY_MS,
  };
  const adminUser = {
    userId: 1,
    role: 'admin',
    isActive: true,
    isEmailVerified: true,
    subscriptionStatus: 'FREE_TRIAL',
    effectiveExpiresAtMs: NOW_MS + 5 * DAY_MS,
  };

  // ALL_USERS
  const allUsersAnn = {
    status: 'PUBLISHED',
    targetMode: 'ALL_USERS',
    expiringWithinDays: 7,
    expiresAtMs: null,
  };
  assert.equal(isUserEligibleForAnnouncement(allUsersAnn, activePremium, NOW_MS), true);
  assert.equal(isUserEligibleForAnnouncement(allUsersAnn, expiredPremium, NOW_MS), true);
  assert.equal(isUserEligibleForAnnouncement(allUsersAnn, expiredTrial, NOW_MS), true);
  assert.equal(isUserEligibleForAnnouncement(allUsersAnn, inactiveUser, NOW_MS), false);
  assert.equal(isUserEligibleForAnnouncement(allUsersAnn, adminUser, NOW_MS), false);

  // ACTIVE_SUBSCRIPTION
  const activeSubAnn = {
    status: 'PUBLISHED',
    targetMode: 'ACTIVE_SUBSCRIPTION',
    expiringWithinDays: 7,
    expiresAtMs: null,
  };
  assert.equal(isUserEligibleForAnnouncement(activeSubAnn, activePremium, NOW_MS), true);
  assert.equal(isUserEligibleForAnnouncement(activeSubAnn, expiringSoonTrial, NOW_MS), true);
  assert.equal(isUserEligibleForAnnouncement(activeSubAnn, expiredPremium, NOW_MS), false);
  assert.equal(isUserEligibleForAnnouncement(activeSubAnn, expiredTrial, NOW_MS), false);

  // EXPIRED_SUBSCRIPTION (expired users MUST still receive eligible announcements)
  const expiredSubAnn = {
    status: 'PUBLISHED',
    targetMode: 'EXPIRED_SUBSCRIPTION',
    expiringWithinDays: 7,
    expiresAtMs: null,
  };
  assert.equal(isUserEligibleForAnnouncement(expiredSubAnn, expiredPremium, NOW_MS), true);
  assert.equal(isUserEligibleForAnnouncement(expiredSubAnn, expiredTrial, NOW_MS), true);
  assert.equal(isUserEligibleForAnnouncement(expiredSubAnn, activePremium, NOW_MS), false);
  assert.equal(isUserEligibleForAnnouncement(expiredSubAnn, expiringSoonTrial, NOW_MS), false);

  // EXPIRING_SOON <= 7d
  const expiringSoonAnn = {
    status: 'PUBLISHED',
    targetMode: 'EXPIRING_SOON',
    expiringWithinDays: 7,
    expiresAtMs: null,
  };
  assert.equal(isUserEligibleForAnnouncement(expiringSoonAnn, expiringSoonTrial, NOW_MS), true);
  assert.equal(isUserEligibleForAnnouncement(expiringSoonAnn, activePremium, NOW_MS), false);
  assert.equal(isUserEligibleForAnnouncement(expiringSoonAnn, expiredPremium, NOW_MS), false);

  // SELECTED_USERS
  const selectedAnn = {
    status: 'PUBLISHED',
    targetMode: 'SELECTED_USERS',
    expiringWithinDays: 7,
    expiresAtMs: null,
    selectedUserIds: new Set([103, 102]),
  };
  assert.equal(isUserEligibleForAnnouncement(selectedAnn, expiringSoonTrial, NOW_MS), true);
  assert.equal(isUserEligibleForAnnouncement(selectedAnn, expiredPremium, NOW_MS), true);
  assert.equal(isUserEligibleForAnnouncement(selectedAnn, activePremium, NOW_MS), false);

  // Non-published or past expiresAt never eligible
  assert.equal(
    isUserEligibleForAnnouncement({ ...allUsersAnn, status: 'DRAFT' }, activePremium, NOW_MS),
    false,
  );
  assert.equal(
    isUserEligibleForAnnouncement({ ...allUsersAnn, status: 'DEACTIVATED' }, activePremium, NOW_MS),
    false,
  );
  assert.equal(
    isUserEligibleForAnnouncement({ ...allUsersAnn, expiresAtMs: NOW_MS - 1000 }, activePremium, NOW_MS),
    false,
  );
});

test('Internal CTA path validation enforces relative customer route whitelist and rejects unsafe redirects', () => {
  const validPaths = [
    '/dashboard',
    '/dashboard#subscription-management',
    '/scanner',
    '/scanner/history',
    '/scanner/performance',
    '/positions',
    '/trades',
    '/binance',
    '/settings',
    '/settings#trading-settings',
    '/notifications',
    '/news',
    '/profile',
    '/intelligence',
  ];
  for (const path of validPaths) {
    assert.equal(validateInternalCtaPath(path), path);
  }
  assert.equal(validateInternalCtaPath(null), null);
  assert.equal(validateInternalCtaPath('   '), null);

  const rejectedPaths = [
    'javascript:alert(1)',
    'JAVASCRIPT:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'https://evil.example.com/phish',
    'http://localhost:3000/dashboard',
    '//evil.example.com/dashboard',
    '/\\evil.example.com',
    '/admin',
    '/admin/users',
    '/api/auth/logout',
    '/dashboard?redirect=https://evil.com',
    '/dashboard/../admin',
    'dashboard',
  ];
  for (const bad of rejectedPaths) {
    assert.throws(
      () => validateInternalCtaPath(bad),
      (err) => err instanceof FlashMessagingError && err.code === 'INVALID_CTA_PATH',
      `Expected rejection for ${bad}`,
    );
  }
});

test('XSS-safe sanitization and field length checks strip scripts/HTML and enforce limits', () => {
  const sanitizedTitle = sanitizeAnnouncementText(
    '  <script>alert(1)</script>Flash <b>Sale</b> Offer  ',
    'Title',
    TITLE_MAX_LENGTH,
  );
  assert.equal(sanitizedTitle, 'Flash Sale Offer');

  const sanitizedBody = sanitizeAnnouncementText(
    'Line 1 <img src=x onerror=alert(1)>\n\nLine 2\u0000',
    'Message body',
    BODY_MAX_LENGTH,
    { preserveNewlines: true },
  );
  assert.equal(sanitizedBody, 'Line 1 \n\nLine 2'.replace(' \n\n', '\n\n'));

  assert.throws(
    () => sanitizeAnnouncementText('<script>alert(1)</script>', 'Title', TITLE_MAX_LENGTH),
    (err) => err instanceof FlashMessagingError && err.code === 'EMPTY_FIELD',
  );
  assert.throws(
    () => sanitizeAnnouncementText('A'.repeat(TITLE_MAX_LENGTH + 1), 'Title', TITLE_MAX_LENGTH),
    (err) => err instanceof FlashMessagingError && err.code === 'FIELD_TOO_LONG',
  );
  assert.throws(
    () => sanitizeAnnouncementText('B'.repeat(BODY_MAX_LENGTH + 1), 'Message body', BODY_MAX_LENGTH),
    (err) => err instanceof FlashMessagingError && err.code === 'FIELD_TOO_LONG',
  );
  assert.throws(
    () =>
      validateAnnouncementInput({
        title: 'Valid title',
        body: 'Valid body',
        category: 'SPECIAL_OFFER',
        ctaLabel: 'A'.repeat(CTA_LABEL_MAX_LENGTH + 1),
        ctaPath: '/dashboard',
        targetMode: 'ALL_USERS',
      }),
    (err) => err instanceof FlashMessagingError && err.code === 'FIELD_TOO_LONG',
  );
  assert.throws(
    () =>
      validateAnnouncementInput({
        title: 'Valid title',
        body: 'Valid body',
        category: 'SPECIAL_OFFER',
        ctaLabel: 'Renew Now',
        ctaPath: null,
        targetMode: 'ALL_USERS',
      }),
    (err) => err instanceof FlashMessagingError && err.code === 'INVALID_CTA',
  );

  const modalSource = readFileSync(
    fileURLToPath(new URL('../app/flash-announcement-modal.tsx', import.meta.url)),
    'utf8',
  );
  assert.equal(modalSource.includes('dangerouslySetInnerHTML'), false);
  assert.match(modalSource, /role="dialog"/);
  assert.match(modalSource, /aria-modal="true"/);
});

test('Status transitions and reporting summary counts work accurately', () => {
  assert.equal(canTransitionAnnouncementStatus('DRAFT', 'PUBLISHED'), true);
  assert.equal(canTransitionAnnouncementStatus('PUBLISHED', 'DEACTIVATED'), true);
  assert.equal(canTransitionAnnouncementStatus('DRAFT', 'DEACTIVATED'), false);
  assert.equal(canTransitionAnnouncementStatus('DEACTIVATED', 'PUBLISHED'), false);
  assert.equal(canTransitionAnnouncementStatus('PUBLISHED', 'DRAFT'), false);

  const summary = summarizeReceipts(10, [
    {
      deliveredAt: '2026-12-06T10:00:00Z',
      seenAt: '2026-12-06T10:00:05Z',
      dismissedAt: '2026-12-06T10:00:10Z',
      ctaClickedAt: '2026-12-06T10:00:09Z',
    },
    {
      deliveredAt: '2026-12-06T10:01:00Z',
      seenAt: '2026-12-06T10:01:02Z',
      dismissedAt: null,
      ctaClickedAt: null,
    },
    {
      deliveredAt: '2026-12-06T10:02:00Z',
      seenAt: null,
      dismissedAt: null,
      ctaClickedAt: null,
    },
  ]);

  assert.deepEqual(summary, {
    targetedCount: 10,
    deliveredCount: 3,
    seenCount: 2,
    dismissedCount: 1,
    ctaClickedCount: 1,
  });
});

test('Service layer enforces single-delivery, persistent dismissal, cross-user isolation, and AI spending gate', async () => {
  // Stateful mock DB validating the full lifecycle against the SQL contract
  const state = {
    nextId: 1,
    announcements: new Map(),
    recipients: new Map(), // announcementId -> Set<userId>
    receipts: new Map(), // `${announcementId}:${userId}` -> receipt row
    auditEvents: [],
    users: new Map([
      [1, { id: 1, email: 'admin@example.com', role: 'admin', is_active: 1, is_email_verified: 1, status: 'FREE_TRIAL' }],
      [10, { id: 10, email: 'expired@example.com', role: 'user', is_active: 1, is_email_verified: 1, status: 'PREMIUM_EXPIRED' }],
      [20, { id: 20, email: 'other@example.com', role: 'user', is_active: 1, is_email_verified: 1, status: 'PREMIUM_ACTIVE' }],
    ]),
  };

  function isEligibleSqlRow(ann, user) {
    if (!user || user.is_active !== 1 || user.is_email_verified !== 1) return false;
    if (ann.target_mode === 'SELECTED_USERS') {
      return state.recipients.get(ann.id)?.has(user.id) ?? false;
    }
    if (user.role !== 'user') return false;
    if (ann.target_mode === 'ALL_USERS') return true;
    if (ann.target_mode === 'ACTIVE_SUBSCRIPTION') {
      return user.status === 'FREE_TRIAL' || user.status === 'PREMIUM_ACTIVE';
    }
    if (ann.target_mode === 'EXPIRED_SUBSCRIPTION') {
      return user.status === 'TRIAL_EXPIRED' || user.status === 'PREMIUM_EXPIRED';
    }
    return false;
  }

  const mockQuery = async (sql, values = []) => {
    if (sql.includes('FROM public.ai_supervisor_settings')) {
      return {
        rows: [
          {
            emergency_stop: true,
            external_calls_enabled: false,
            daily_request_limit: 0,
            daily_token_limit: 0,
            daily_spend_limit_usd: '0.0000',
          },
        ],
        rowCount: 1,
      };
    }
    if (sql.startsWith('BEGIN') || sql.startsWith('COMMIT') || sql.startsWith('ROLLBACK')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('INSERT INTO public.flash_announcements')) {
      const id = String(state.nextId++);
      const now = new Date().toISOString();
      state.announcements.set(id, {
        id,
        title: values[0],
        body: values[1],
        category: values[2],
        cta_label: values[3],
        cta_path: values[4],
        status: 'DRAFT',
        target_mode: values[5],
        expiring_within_days: values[6],
        expires_at: values[7],
        created_by: values[8],
        published_by: null,
        deactivated_by: null,
        published_at: null,
        deactivated_at: null,
        created_at: now,
        updated_at: now,
      });
      state.recipients.set(id, new Set());
      return { rows: [{ id }], rowCount: 1 };
    }
    if (sql.includes('DELETE FROM public.flash_announcement_recipients')) {
      state.recipients.set(String(values[0]), new Set());
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('INSERT INTO public.flash_announcement_recipients')) {
      const id = String(values[0]);
      const set = state.recipients.get(id) ?? new Set();
      const inserted = [];
      for (const uid of values[2]) {
        if (state.users.has(uid)) {
          set.add(uid);
          inserted.push({ user_id: uid });
        }
      }
      state.recipients.set(id, set);
      return { rows: inserted, rowCount: inserted.length };
    }
    if (sql.includes('INSERT INTO public.flash_announcement_audit_events')) {
      state.auditEvents.push({
        id: String(state.auditEvents.length + 1),
        announcement_id: String(values[0]),
        actor_user_id: values[1],
        event_type: sql.includes("'CREATED'")
          ? 'CREATED'
          : sql.includes("'PUBLISHED'")
            ? 'PUBLISHED'
            : sql.includes("'DEACTIVATED'")
              ? 'DEACTIVATED'
              : 'AI_DRAFT_REQUESTED',
        details: JSON.parse(String(values[2])),
        created_at: new Date().toISOString(),
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('SELECT status, target_mode, expiring_within_days, expires_at') && sql.includes('FOR UPDATE')) {
      const ann = state.announcements.get(String(values[0]));
      return { rows: ann ? [ann] : [], rowCount: ann ? 1 : 0 };
    }
    if (sql.includes('SELECT status FROM public.flash_announcements WHERE id = $1::bigint FOR UPDATE')) {
      const ann = state.announcements.get(String(values[0]));
      return { rows: ann ? [{ status: ann.status }] : [], rowCount: ann ? 1 : 0 };
    }
    if (sql.includes('SELECT COUNT(*)::text AS count') && sql.includes('FROM public.users u')) {
      const targetMode = values[0];
      const annId = values[2] ? String(values[2]) : null;
      const fakeAnn = { id: annId, target_mode: targetMode };
      let count = 0;
      for (const user of state.users.values()) {
        if (isEligibleSqlRow(fakeAnn, user)) count += 1;
      }
      return { rows: [{ count: String(count) }], rowCount: 1 };
    }
    if (sql.includes("SET status = 'PUBLISHED'")) {
      const ann = state.announcements.get(String(values[0]));
      ann.status = 'PUBLISHED';
      ann.published_by = values[1];
      ann.published_at = new Date().toISOString();
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("SET status = 'DEACTIVATED'")) {
      const ann = state.announcements.get(String(values[0]));
      ann.status = 'DEACTIVATED';
      ann.deactivated_by = values[1];
      ann.deactivated_at = new Date().toISOString();
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('WHERE a.id = $1::bigint') && sql.includes('targeted_count')) {
      const ann = state.announcements.get(String(values[0]));
      if (!ann) return { rows: [], rowCount: 0 };
      const allReceipts = [...state.receipts.values()].filter((r) => r.announcement_id === ann.id);
      let eligible = 0;
      for (const user of state.users.values()) {
        if (isEligibleSqlRow(ann, user)) eligible += 1;
      }
      return {
        rows: [
          {
            ...ann,
            created_by_email: state.users.get(ann.created_by)?.email ?? null,
            targeted_count: String(Math.max(eligible, allReceipts.length)),
            delivered_count: String(allReceipts.filter((r) => r.delivered_at).length),
            seen_count: String(allReceipts.filter((r) => r.seen_at).length),
            dismissed_count: String(allReceipts.filter((r) => r.dismissed_at).length),
            cta_clicked_count: String(allReceipts.filter((r) => r.cta_clicked_at).length),
          },
        ],
        rowCount: 1,
      };
    }
    if (
      sql.includes('FROM public.flash_announcement_recipients rcp') &&
      sql.includes('WHERE rcp.announcement_id = $1::bigint')
    ) {
      const set = state.recipients.get(String(values[0])) ?? new Set();
      const rows = [...set].map((uid) => {
        const u = state.users.get(uid);
        return {
          id: u.id,
          email: u.email,
          full_name: null,
          subscription_status: u.status,
          effective_expires_at: null,
        };
      });
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('FROM public.flash_announcement_audit_events ev')) {
      const rows = state.auditEvents
        .filter((e) => e.announcement_id === String(values[0]))
        .map((e) => ({
          ...e,
          actor_email: state.users.get(e.actor_user_id)?.email ?? null,
        }));
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('FROM public.flash_announcements a') && sql.includes('NOT EXISTS')) {
      const userId = values[0];
      const user = state.users.get(userId);
      const rows = [];
      for (const ann of state.announcements.values()) {
        if (ann.status !== 'PUBLISHED') continue;
        if (!isEligibleSqlRow(ann, user)) continue;
        const receipt = state.receipts.get(`${ann.id}:${userId}`);
        if (receipt?.dismissed_at) continue;
        rows.push(ann);
      }
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('INSERT INTO public.flash_announcement_receipts')) {
      const annId = String(values[0]);
      const userId = Number(values[1]);
      const event = String(values[2]);
      const ann = state.announcements.get(annId);
      const user = state.users.get(userId);
      const key = `${annId}:${userId}`;
      const existing = state.receipts.get(key);
      const eligible = ann && ann.status === 'PUBLISHED' && isEligibleSqlRow(ann, user);
      if (!eligible && !existing) {
        return { rows: [], rowCount: 0 };
      }
      const now = new Date().toISOString();
      const next = {
        announcement_id: annId,
        user_id: userId,
        delivered_at: existing?.delivered_at ?? now,
        seen_at:
          existing?.seen_at ??
          (['SEEN', 'DISMISSED', 'CTA_CLICKED'].includes(event) ? now : null),
        dismissed_at: existing?.dismissed_at ?? (event === 'DISMISSED' ? now : null),
        cta_clicked_at: existing?.cta_clicked_at ?? (event === 'CTA_CLICKED' ? now : null),
        last_event: event,
      };
      state.receipts.set(key, next);
      return { rows: [next], rowCount: 1 };
    }
    throw new Error(`Unhandled mock SQL: ${sql.slice(0, 120)}`);
  };

  const service = createFlashMessagingService({
    query: mockQuery,
    pool: {
      connect: async () => ({
        query: mockQuery,
        release() {},
      }),
    },
    env: {},
  });

  // 1. AI draft helper respects disabled AI spending gates
  const aiResult = await service.requestAiDraftHelper({
    adminUserId: 1,
    category: 'RENEWAL_REMINDER',
  });
  assert.equal(aiResult.available, false);
  assert.equal(aiResult.draft, null);
  assert.match(aiResult.notice, /disabled/i);

  // 2. Create and publish targeted renewal offer for user 10 (expired user) ONLY
  const created = await service.createAnnouncementDraft(1, {
    title: 'Special Renewal Offer',
    body: 'Come back with 20% off your next plan.',
    category: 'RENEWAL_REMINDER',
    ctaLabel: 'Renew Now',
    ctaPath: '/dashboard#subscription-management',
    targetMode: 'SELECTED_USERS',
    recipientUserIds: [10],
  });
  assert.equal(created.announcement.status, 'DRAFT');

  // Draft must NOT be visible to user 10 yet
  assert.equal((await service.getPendingUserAnnouncements(10)).length, 0);

  await service.publishAnnouncement(created.announcement.id, 1);

  // 3. User 10 receives it; User 20 (not targeted) does NOT
  const pendingUser10 = await service.getPendingUserAnnouncements(10);
  const pendingUser20 = await service.getPendingUserAnnouncements(20);
  assert.equal(pendingUser10.length, 1);
  assert.equal(pendingUser10[0].title, 'Special Renewal Offer');
  assert.equal(pendingUser20.length, 0);

  // Cross-user isolation: User 20 CANNOT record a receipt for User 10's announcement
  await assert.rejects(
    () =>
      service.recordAnnouncementReceipt({
        announcementId: created.announcement.id,
        userId: 20,
        event: 'DISMISSED',
      }),
    (err) => err instanceof FlashMessagingError && err.status === 404,
  );

  // 4. Single-delivery & persistent dismissal
  await service.recordAnnouncementReceipt({
    announcementId: created.announcement.id,
    userId: 10,
    event: 'DELIVERED',
  });
  await service.recordAnnouncementReceipt({
    announcementId: created.announcement.id,
    userId: 10,
    event: 'SEEN',
  });
  await service.recordAnnouncementReceipt({
    announcementId: created.announcement.id,
    userId: 10,
    event: 'CTA_CLICKED',
  });
  // Before dismissal, still pending; after DISMISSED, permanently gone on refresh/new login
  assert.equal((await service.getPendingUserAnnouncements(10)).length, 1);
  await service.recordAnnouncementReceipt({
    announcementId: created.announcement.id,
    userId: 10,
    event: 'DISMISSED',
  });
  // Idempotent duplicate DISMISSED call does not create duplicate receipt rows
  await service.recordAnnouncementReceipt({
    announcementId: created.announcement.id,
    userId: 10,
    event: 'DISMISSED',
  });
  assert.equal((await service.getPendingUserAnnouncements(10)).length, 0);
  assert.equal(state.receipts.size, 1);

  // 5. Reporting metrics & audit log reflect exact unique counts
  const report = await service.getAdminAnnouncementDetail(created.announcement.id);
  assert.deepEqual(report.announcement.metrics, {
    targetedCount: 1,
    deliveredCount: 1,
    seenCount: 1,
    dismissedCount: 1,
    ctaClickedCount: 1,
  });
  assert.deepEqual(
    report.auditEvents.map((e) => e.eventType),
    ['CREATED', 'PUBLISHED'],
  );

  // 6. Deactivate works cleanly
  const deactivated = await service.deactivateAnnouncement(created.announcement.id, 1, 'Ended');
  assert.equal(deactivated.announcement.status, 'DEACTIVATED');
});

test('API routes enforce Auth/Admin/CSRF guards and customer cross-user isolation', async () => {
  function loadRoute(relativePath, mocks) {
    const file = fileURLToPath(new URL(relativePath, import.meta.url));
    const mod = new Module(file);
    mod.filename = file;
    mod.paths = Module._nodeModulePaths(process.cwd());
    const origLoad = Module._load;
    try {
      Module._load = function mockedLoad(name, parent, isMain) {
        for (const [suffix, impl] of Object.entries(mocks)) {
          if (name.endsWith(suffix)) return impl;
        }
        return origLoad.call(this, name, parent, isMain);
      };
      mod._compile(
        ts.transpileModule(readFileSync(file, 'utf8'), {
          compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
        }).outputText,
        file,
      );
      return mod.exports;
    } finally {
      Module._load = origLoad;
    }
  }

  class MockAuthError extends Error {
    constructor(status, message) {
      super(message);
      this.status = status;
    }
  }

  // Customer announcements route: allows expired user via requireUser (NOT requirePremiumUser)
  const customerRoute = loadRoute('../app/api/announcements/route.ts', {
    '/lib/auth': {
      AuthError: MockAuthError,
      requireUser: async () => ({ id: 77, role: 'user' }),
    },
    '/lib/flash-messaging': {
      FlashMessagingError,
      getPendingUserAnnouncements: async (uid) => [{ id: '5', title: `For ${uid}` }],
    },
  });
  const okRes = await customerRoute.GET();
  assert.equal(okRes.status, 200);
  const okJson = await okRes.json();
  assert.equal(okJson.data.announcements[0].title, 'For 77');

  // Receipt route rejects missing CSRF
  const receiptNoCsrf = loadRoute('../app/api/announcements/[id]/receipt/route.ts', {
    '/lib/auth': { AuthError: MockAuthError, requireUser: async () => ({ id: 77 }) },
    '/lib/http': { guardedPost: () => Response.json({ error: 'CSRF' }, { status: 403 }) },
    '/lib/flash-messaging': {
      FlashMessagingError,
      RECEIPT_EVENTS: ['DELIVERED', 'SEEN', 'DISMISSED', 'CTA_CLICKED'],
      recordAnnouncementReceipt: async () => {
        throw new Error('Should not run');
      },
    },
  });
  const csrfRes = await receiptNoCsrf.POST(
    { json: async () => ({ event: 'DISMISSED' }) },
    { params: Promise.resolve({ id: '5' }) },
  );
  assert.equal(csrfRes.status, 403);

  // Admin announcements route rejects non-admin (403)
  const adminRouteForbidden = loadRoute('../app/api/admin/announcements/route.ts', {
    '/lib/auth': {
      AuthError: MockAuthError,
      requireAdmin: async () => {
        throw new MockAuthError(403, 'Administrator access is required.');
      },
    },
    '/lib/http': { guardedPost: () => null },
    '/lib/admin-read-rate-limit': { createAdminReadLimiter: () => () => true },
    '/lib/flash-messaging': {
      ANNOUNCEMENT_CATEGORIES: ['SPECIAL_OFFER', 'RENEWAL_REMINDER', 'IMPORTANT_ANNOUNCEMENT', 'GENERAL_INFO'],
      ANNOUNCEMENT_STATUSES: ['DRAFT', 'PUBLISHED', 'DEACTIVATED'],
      TARGET_MODES: ['ALL_USERS', 'ACTIVE_SUBSCRIPTION', 'EXPIRED_SUBSCRIPTION', 'EXPIRING_SOON', 'SELECTED_USERS'],
      FlashMessagingError,
      listAdminAnnouncements: async () => ({}),
      createAnnouncementDraft: async () => ({}),
      requestAiDraftHelper: async () => ({}),
    },
  });
  const forbiddenRes = await adminRouteForbidden.GET({
    nextUrl: { searchParams: new URLSearchParams() },
  });
  assert.equal(forbiddenRes.status, 403);
});
