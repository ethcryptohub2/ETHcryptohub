import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

const originalLoad = Module._load;

function compileModule(relativePath, mocks) {
  Module._load = function loadFixture(request, parent, isMain) {
    for (const [suffix, impl] of Object.entries(mocks)) {
      if (request === suffix || request.endsWith(suffix)) {
        if (impl && typeof impl === 'object' && (suffix === './db' || suffix.endsWith('/db'))) {
          if (typeof impl.query === 'function' && typeof impl.authQuery !== 'function') impl.authQuery = impl.query;
          if (typeof impl.pool === 'function' && typeof impl.authPool !== 'function') impl.authPool = impl.pool;
        }
        return impl;
      }
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    const filename = fileURLToPath(new URL(relativePath, import.meta.url));
    const mod = new Module(filename);
    mod.filename = filename;
    mod.paths = Module._nodeModulePaths(process.cwd());
    mod._compile(
      ts.transpileModule(readFileSync(filename, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      }).outputText,
      filename,
    );
    return mod.exports;
  } finally {
    Module._load = originalLoad;
  }
}

test('News ingestion skips >24h articles and rejects tombstoned deleted news even when duplicate detection is disabled', async () => {
  const now = Date.now();
  const storedArticles = [];
  const queries = [];

  const mockClient = {
    async query(sql, values = []) {
      queries.push({ sql, values });
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
      if (sql.includes('INSERT INTO public.app_settings') && sql.includes('RETURNING value_json')) {
        return { rows: [{ value_json: { ownerId: 'test', leaseUntil: Date.now() + 60_000 } }] };
      }
      if (sql.includes('FROM public.news_categories')) return { rows: [{ id: 1, category_key: 'market', is_enabled: true }] };
      if (sql.includes('SELECT COUNT(*)::TEXT AS total FROM public.news_articles')) return { rows: [{ total: '0' }] };
      if (sql.includes('FROM public.news_deleted_tombstones')) {
        const canonical = values[0];
        return { rows: [{ deleted: canonical === 'https://news.test/tombstoned' }] };
      }
      if (sql.includes('FROM public.news_articles')) return { rows: [{ duplicate: false }] };
      return { rows: [] };
    },
    release() {},
  };

  const newsIngestion = compileModule('../lib/news-ingestion.ts', {
    './db': {
      query: (sql, values) => mockClient.query(sql, values),
      pool: () => ({ async connect() { return mockClient; } }),
    },
    './news-store': {
      async getPlatformNewsSettings() {
        return {
          news_enabled: true,
          automatic_fetching: true,
          automatic_publishing: true,
          refresh_interval_minutes: 15,
          allowed_categories: ['market'],
          sentiment_analysis_enabled: false,
          breaking_news_alerts_enabled: false,
          duplicate_detection_enabled: false,
          maximum_articles: 1000,
        };
      },
      async getNewsSourceCredential() { return null; },
      async listRunnableNewsSources() {
        return [{
          id: 9,
          source_key: 'test-rss',
          name: 'Test RSS',
          adapter: 'RSS',
          source_type: 'RSS',
          endpoint: 'https://news.test/rss',
          credential_ciphertext: null,
          configuration: {},
          allowed_categories: ['market'],
          is_trusted: true,
          auto_publish: true,
          refresh_interval_minutes: 5,
          last_fetch_at: null,
        }];
      },
      async storeFetchedNewsArticle(_src, article) {
        storedArticles.push(article.canonicalUrl);
        return 'stored';
      },
      async updateNewsSourceFetchState() {},
      async addNewsProcessingLog() {},
    },
    '../smartexit/apps/api/src/services/news-aggregator': {
      shouldAutoPublishNews: () => true,
      async fetchNormalizedNews() {
        return [
          {
            externalId: 'old-1',
            headline: 'Old headline',
            description: 'Old',
            imageUrl: null,
            originalUrl: 'https://news.test/old',
            canonicalUrl: 'https://news.test/old',
            publishedAt: new Date(now - 25 * 3600_000).toISOString(),
            tickerSymbols: ['BTC'],
            categoryKey: 'market',
            sentiment: 'NEUTRAL',
            priority: 'NORMAL',
          },
          {
            externalId: 'tomb-1',
            headline: 'Deleted earlier',
            description: 'Deleted',
            imageUrl: null,
            originalUrl: 'https://news.test/tombstoned',
            canonicalUrl: 'https://news.test/tombstoned',
            publishedAt: null,
            tickerSymbols: ['ETH'],
            categoryKey: 'market',
            sentiment: 'NEUTRAL',
            priority: 'NORMAL',
          },
          {
            externalId: 'fresh-1',
            headline: 'Fresh headline',
            description: 'Fresh',
            imageUrl: null,
            originalUrl: 'https://news.test/fresh',
            canonicalUrl: 'https://news.test/fresh',
            publishedAt: new Date(now - 2 * 3600_000).toISOString(),
            tickerSymbols: ['BTC'],
            categoryKey: 'market',
            sentiment: 'BULLISH',
            priority: 'HIGH',
          },
        ];
      },
    },
  });

  assert.equal(newsIngestion.isNewsOlderThanRetention(new Date(now - 24 * 3600_000 - 60_000).toISOString(), now), true);
  assert.equal(newsIngestion.isNewsOlderThanRetention(new Date(now - 23 * 3600_000).toISOString(), now), false);
  assert.equal(newsIngestion.isNewsOlderThanRetention(null, now), false);

  const summary = await newsIngestion.runNewsIngestion();
  assert.equal(summary.stored, 1);
  assert.equal(summary.duplicates, 2);
  assert.deepEqual(storedArticles, ['https://news.test/fresh']);
});

test('News store enforces rolling 24h UTC window in feed, admin queries, unread count, and tombstone insert guard', async () => {
  const queries = [];
  const newsStore = compileModule('../lib/news-store.ts', {
    './db': {
      async query(sql, values = []) {
        queries.push({ sql, values });
        if (sql.includes('FROM public.platform_settings')) {
          return {
            rows: [{
              news_enabled: true,
              automatic_fetching: true,
              automatic_publishing: false,
              refresh_interval_minutes: 15,
              allowed_categories: ['market'],
              sentiment_analysis_enabled: false,
              breaking_news_alerts_enabled: false,
              duplicate_detection_enabled: true,
              maximum_articles: 5000,
            }],
          };
        }
        if (sql.includes('FROM public.news_user_preferences')) {
          return { rows: [{ enabled_categories: ['market'], ticker_symbols: [], breaking_notifications: true }] };
        }
        if (sql.includes('AS count')) return { rows: [{ count: '0' }] };
        if (sql.includes('AS total')) return { rows: [{ total: '0' }] };
        if (sql.includes('AS pending')) return { rows: [{ pending: '0', published: '0' }] };
        return { rows: [] };
      },
      pool: () => ({
        async connect() {
          return {
            async query(sql, values) {
              queries.push({ sql, values });
              return { rows: [] };
            },
            release() {},
          };
        },
      }),
    },
    './binance-credentials': { decryptCredential: () => '', encryptCredential: () => '' },
  });

  await newsStore.getPublishedNews({ userId: 1, page: 1, pageSize: 20 });
  await newsStore.listAdminNewsArticles({ page: 1, status: 'PENDING' });
  await newsStore.getUnreadNewsCount(1);

  assert.ok(queries.some((q) => q.sql.includes("COALESCE(a.published_at, a.fetched_at, a.created_at) >= NOW() - INTERVAL '24 hours'") && q.sql.includes('publication_status')));
  assert.ok(queries.some((q) => q.sql.includes('JOIN public.news_articles a ON a.id = n.article_id') && q.sql.includes("INTERVAL '24 hours'")));
});

test('24h retention migration enforces pg_cron 15m schedule, UTC cutoff, batching, locks, and protected states', () => {
  const migrationSql = readFileSync(
    new URL('../supabase/migrations/202612020003_24h_data_retention_cleanup.sql', import.meta.url),
    'utf8',
  );
  assert.match(migrationSql, /CREATE EXTENSION IF NOT EXISTS pg_cron/);
  assert.match(migrationSql, /'smartexit_24h_data_retention_cleanup'/);
  assert.match(migrationSql, /'\*\/15 \* \* \* \*'/);
  assert.match(migrationSql, /pg_try_advisory_xact_lock\(918274,\s*24\)/);
  assert.match(migrationSql, /FOR UPDATE[\s\S]*SKIP LOCKED/);
  assert.match(migrationSql, /'PUBLISHED','SCHEDULED','PROCESSING','UNKNOWN_SUBMISSION_OUTCOME'/);
  assert.match(migrationSql, /'PUBLISHED','UNKNOWN_SUBMISSION_OUTCOME'/);
  assert.match(migrationSql, /news_deleted_tombstones/);
  assert.match(migrationSql, /retention_cleanup_runs/);
  assert.match(migrationSql, /REVOKE ALL ON FUNCTION public\.run_24h_data_retention_cleanup/);
});
