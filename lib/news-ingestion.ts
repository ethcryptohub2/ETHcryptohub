import { randomUUID } from 'node:crypto';
import { query } from './db';
import {
  getPlatformNewsSettings,
  getNewsSourceCredential,
  listRunnableNewsSources,
  storeFetchedNewsArticle,
  updateNewsSourceFetchState,
  addNewsProcessingLog,
} from './news-store';
import {
  fetchNormalizedNews,
  shouldAutoPublishNews,
  type NewsSourceAdapterConfig,
} from '../smartexit/apps/api/src/services/news-aggregator';

const NEWS_INGESTION_LOCK_KEY = 'news_ingestion_lease_lock';
const NEWS_INGESTION_LOCK_TTL_MS = 5 * 60_000;
const MAX_STORED_PER_RUN = 500;
const NEWS_RETENTION_WINDOW_MS = 24 * 60 * 60 * 1000;

export function isNewsOlderThanRetention(publishedAt: string | null, nowMs = Date.now()): boolean {
  if (!publishedAt) return false;
  const parsed = Date.parse(publishedAt);
  return Number.isFinite(parsed) && parsed < nowMs - NEWS_RETENTION_WINDOW_MS;
}

function sourceAdapterConfig(source: Awaited<ReturnType<typeof listRunnableNewsSources>>[number]): NewsSourceAdapterConfig {
  return {
    id: source.id,
    sourceKey: source.source_key,
    name: source.name,
    adapter: source.adapter,
    sourceType: source.source_type as NewsSourceAdapterConfig['sourceType'],
    endpoint: source.endpoint,
    configuration: source.configuration ?? {},
    allowedCategories: source.allowed_categories,
    isTrusted: source.is_trusted,
    autoPublish: source.auto_publish,
  };
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : 'Unknown provider error.';
  return message.replace(/(auth[_-]?token|api[_-]?key|token|secret|signature)=([^&\s]+)/gi, '$1=[redacted]').slice(0, 1000);
}

async function categoryMap(): Promise<Map<string, number>> {
  const result = await query<{ id: number; category_key: string; is_enabled: boolean }>(
    'SELECT id, category_key, is_enabled FROM public.news_categories',
  );
  return new Map(result.rows.filter((row) => row.is_enabled).map((row) => [row.category_key, row.id]));
}

async function isPreviouslyDeletedNews(
  sourceId: number,
  externalId: string,
  canonicalUrl: string,
  headline: string,
): Promise<boolean> {
  const result = await query<{ deleted: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM public.news_deleted_tombstones
        WHERE expires_at > NOW()
          AND (
            canonical_url = $1
            OR (source_id = $2 AND external_id = $3)
            OR headline_lower = LOWER($4)
          )
     ) AS deleted`,
    [canonicalUrl, sourceId, externalId, headline],
  );
  return result.rows[0]?.deleted ?? false;
}

async function isNearDuplicate(headline: string, canonicalUrl: string): Promise<boolean> {
  const result = await query<{ duplicate: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM public.news_articles
        WHERE canonical_url = $1
           OR (LOWER(headline) = LOWER($2) AND fetched_at >= NOW() - INTERVAL '24 hours')
     ) AS duplicate`,
    [canonicalUrl, headline],
  );
  return result.rows[0]?.duplicate ?? false;
}

async function acquireNewsIngestionLease(ownerId: string, now = Date.now()): Promise<boolean> {
  try {
    const res = await query<{ value_json: { ownerId: string; leaseUntil: number } }>(
      `INSERT INTO public.app_settings (key, value_json, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE
         SET value_json = EXCLUDED.value_json, updated_at = NOW()
       WHERE (public.app_settings.value_json->>'leaseUntil')::bigint < $3
          OR public.app_settings.value_json->>'ownerId' = $4
       RETURNING value_json`,
      [
        NEWS_INGESTION_LOCK_KEY,
        JSON.stringify({ ownerId, leaseUntil: now + NEWS_INGESTION_LOCK_TTL_MS }),
        now,
        ownerId,
      ],
    );
    return res.rows.length > 0;
  } catch {
    return false;
  }
}

async function releaseNewsIngestionLease(ownerId: string): Promise<void> {
  await query(
    `DELETE FROM public.app_settings
      WHERE key = $1 AND value_json->>'ownerId' = $2`,
    [NEWS_INGESTION_LOCK_KEY, ownerId],
  );
}

export async function runNewsIngestion(options: { manual?: boolean } = {}) {
  const settings = await getPlatformNewsSettings();
  if (!settings.news_enabled) return { status: 'DISABLED' as const, sources: 0, stored: 0, duplicates: 0, published: 0, errors: 0 };
  if (!options.manual && !settings.automatic_fetching) {
    return { status: 'PAUSED' as const, sources: 0, stored: 0, duplicates: 0, published: 0, errors: 0 };
  }

  const ownerId = randomUUID();
  const locked = await acquireNewsIngestionLease(ownerId);
  if (!locked) return { status: 'BUSY' as const, sources: 0, stored: 0, duplicates: 0, published: 0, errors: 0 };

  try {
    if (options.manual) {
      const recent = await query<{ recent: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM public.news_processing_logs
            WHERE source_id IS NULL AND source_name = 'Manual admin fetch'
              AND started_at > NOW() - INTERVAL '5 minutes'
         ) AS recent`,
      );
      if (recent.rows[0]?.recent) {
        return { status: 'RATE_LIMITED' as const, sources: 0, stored: 0, duplicates: 0, published: 0, errors: 0 };
      }
    }

    const [sources, categories, articleCount] = await Promise.all([
      listRunnableNewsSources(),
      categoryMap(),
      query<{ total: string }>('SELECT COUNT(*)::TEXT AS total FROM public.news_articles'),
    ]);
    const totals = { sources: sources.length, stored: 0, duplicates: 0, published: 0, errors: 0 };
    const runStartedAt = new Date().toISOString();
    const now = Date.now();
    let remainingCapacity = Math.min(
      Math.max(0, settings.maximum_articles - Number(articleCount.rows[0]?.total ?? 0)),
      MAX_STORED_PER_RUN,
    );
    for (const source of sources) {
      const interval = (source.refresh_interval_minutes ?? settings.refresh_interval_minutes) * 60_000;
      const lastFetch = source.last_fetch_at ? Date.parse(source.last_fetch_at) : 0;
      if (!options.manual && lastFetch && now - lastFetch < interval) continue;

      const startedAt = new Date().toISOString();
      let fetched = 0;
      let stored = 0;
      let duplicates = 0;
      let published = 0;
      let failure: string | null = null;
      try {
        const credential = await getNewsSourceCredential(source.credential_ciphertext);
        const incoming = await fetchNormalizedNews(
          sourceAdapterConfig(source),
          credential,
          settings.sentiment_analysis_enabled,
        );
        fetched = incoming.length;
        const permittedCategories = new Set(settings.allowed_categories);
        const canAutoPublish = shouldAutoPublishNews(
          { newsEnabled: settings.news_enabled, automaticPublishing: settings.automatic_publishing },
          { enabled: true, trusted: source.is_trusted, autoPublish: source.auto_publish },
        );
        const sendBreakingAlerts = settings.breaking_news_alerts_enabled;

        for (const article of incoming) {
          if (remainingCapacity <= 0) break;
          if (!permittedCategories.has(article.categoryKey)) continue;
          const categoryId = categories.get(article.categoryKey);
          if (!categoryId) continue;
          if (isNewsOlderThanRetention(article.publishedAt, now)) {
            duplicates += 1;
            continue;
          }
          if (await isPreviouslyDeletedNews(source.id, article.externalId, article.canonicalUrl, article.headline)) {
            duplicates += 1;
            continue;
          }
          if (settings.duplicate_detection_enabled &&
              await isNearDuplicate(article.headline, article.canonicalUrl)) {
            duplicates += 1;
            continue;
          }
          const status = await storeFetchedNewsArticle(
            { id: source.id, name: source.name },
            article,
            categoryId,
            { publish: canAutoPublish, issueBreakingNotifications: sendBreakingAlerts },
          );
          if (status === 'duplicate') {
            duplicates += 1;
            continue;
          }
          stored += 1;
          remainingCapacity -= 1;
          if (canAutoPublish) published += 1;
        }
      } catch (error) {
        failure = errorMessage(error);
        totals.errors += 1;
      }

      await updateNewsSourceFetchState(source.id, { successful: failure === null, error: failure });
      totals.stored += stored;
      totals.duplicates += duplicates;
      totals.published += published;
      await addNewsProcessingLog({
        sourceId: source.id,
        sourceName: source.name,
        status: failure ? (stored > 0 ? 'PARTIAL' : 'FAILED') : 'SUCCESS',
        fetched,
        stored,
        duplicates,
        published,
        error: failure,
        startedAt,
      });
    }

    await addNewsProcessingLog({
      sourceId: null,
      sourceName: options.manual ? 'Manual admin fetch' : 'Scheduled ingestion',
      status: totals.errors ? 'PARTIAL' : 'SUCCESS',
      fetched: 0,
      stored: totals.stored,
      duplicates: totals.duplicates,
      published: totals.published,
      error: totals.errors ? `${totals.errors} source(s) failed.` : null,
      startedAt: runStartedAt,
    });

    return {
      status: totals.errors ? 'PARTIAL' as const : 'SUCCESS' as const,
      ...totals,
    };
  } finally {
    try {
      await releaseNewsIngestionLease(ownerId);
    } catch (error) {
      console.error('News ingestion lock release failed:', error instanceof Error ? error.message : 'Unknown database error.');
    }
  }
}
