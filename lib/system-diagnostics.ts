export type DiagnosticSeverity = 'info' | 'warning' | 'error';
export type SectionStatus = 'PASS' | 'WARN' | 'FAIL' | 'UNKNOWN';

export type DiagnosticEvent = {
  event_id: string;
  correlation_id: string;
  timestamp: string;
  environment: string;
  service: string;
  component: string;
  operation: string;
  severity: DiagnosticSeverity;
  status: string;
  request_host: string;
  request_path: string;
  http_status: number | null;
  error_code: string;
  sanitized_error_message: string;
  response_classification: string;
  retryable: boolean;
  attempt_number: number;
  duration_ms: number | null;
  remediation_hint: string;
};

export type DiagnosticSection = {
  id: string;
  title: string;
  status: SectionStatus;
  checkedAt: string;
  stale: boolean;
  observedError: string | null;
  failureStage: string | null;
  evidence: string[];
  remediation: string;
  approvalRequired: boolean;
  details: Record<string, string | number | boolean | null>;
};

const SECRET_PATTERNS: RegExp[] = [
  /authorization\s*[:=]\s*\S+/gi,
  /bearer\s+[a-z0-9._~+/-]+=*/gi,
  /api[_-]?key\s*[:=]\s*\S+/gi,
  /secret\s*[:=]\s*\S+/gi,
  /password\s*[:=]\s*\S+/gi,
  /signature\s*[:=]\s*\S+/gi,
  /postgres(?:ql)?:\/\/\S+/gi,
  /mongodb(?:\+srv)?:\/\/\S+/gi,
  /\bsk-[a-z0-9]{8,}\b/gi,
];

export function sanitizeDiagnosticText(value: unknown, limit = 180): string {
  const text = String(value ?? '').replace(/[\r\n\t]+/g, ' ');
  const redacted = SECRET_PATTERNS.reduce((current, pattern) => current.replace(pattern, '[redacted]'), text);
  return redacted.replace(/\s+/g, ' ').trim().slice(0, limit);
}

export function classifyDatabaseDiagnostic(error: { code?: string; message?: string } | null): 'ok' | 'permission' | 'connectivity' | 'unknown' {
  if (!error) return 'ok';
  const code = error.code ?? '';
  const message = error.message ?? '';
  if (code === '42501' || /permission denied/i.test(message)) return 'permission';
  if (code === '28P01' || /password authentication failed|authentication/i.test(message)) return 'permission';
  if (/ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|timeout|connection/i.test(`${code} ${message}`)) return 'connectivity';
  if (code.startsWith('08') || code === '53300' || code === '57P01') return 'connectivity';
  return 'unknown';
}

export function classifyBinanceDiagnostic(status: number | null, body: string): string {
  const text = body.toLowerCase();
  if (status == null && !text.trim()) return 'not_observed';
  if (status === 429 || status === 418 || text.includes('way too many') || text.includes('-1003')) return 'binance_rate_limit_json';
  if ((status === 403 || status === 401 || status === 451) && (text.includes('<html') || text.includes('cloudflare') || text.includes('attention required'))) {
    return 'cloudflare_edge_block_html';
  }
  if (status === 403 && text.includes('restricted location')) return 'binance_restricted_location_json';
  if (status === 403) return 'access_restricted';
  if (status != null && status >= 500) return 'retryable_upstream';
  return status != null && status < 400 ? 'ok' : 'unclassified';
}

let correlationId = '';
const memory: DiagnosticEvent[] = [];

export function setDiagnosticCorrelation(id: string) {
  correlationId = sanitizeDiagnosticText(id, 80);
}

export function currentDiagnosticCorrelation(): string {
  return correlationId;
}

export function recentDiagnosticEvents(): DiagnosticEvent[] {
  return memory.slice();
}

export function resetDiagnosticEventsForTests() {
  memory.splice(0, memory.length);
  correlationId = '';
}

type DiagnosticSink = (event: DiagnosticEvent) => void;
let sink: DiagnosticSink | null = null;

export function registerDiagnosticSink(next: DiagnosticSink) {
  sink = next;
}

export function recordDiagnosticEvent(input: Partial<DiagnosticEvent> & Pick<DiagnosticEvent, 'service' | 'component' | 'operation'>): DiagnosticEvent {
  const event: DiagnosticEvent = {
    event_id: input.event_id ?? `diag-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    correlation_id: sanitizeDiagnosticText(input.correlation_id || correlationId || 'unscoped', 80),
    timestamp: input.timestamp ?? new Date().toISOString(),
    environment: sanitizeDiagnosticText(input.environment ?? process.env.SMARTEXIT_DEPLOYMENT_ENV ?? 'unknown', 32),
    service: sanitizeDiagnosticText(input.service, 40),
    component: sanitizeDiagnosticText(input.component, 40),
    operation: sanitizeDiagnosticText(input.operation, 80),
    severity: input.severity ?? 'error',
    status: sanitizeDiagnosticText(input.status ?? 'failed', 32),
    request_host: sanitizeDiagnosticText(input.request_host ?? '', 80),
    request_path: sanitizeDiagnosticText(input.request_path ?? '', 120),
    http_status: Number.isInteger(input.http_status) ? input.http_status ?? null : null,
    error_code: sanitizeDiagnosticText(input.error_code ?? '', 64),
    sanitized_error_message: sanitizeDiagnosticText(input.sanitized_error_message ?? '', 180),
    response_classification: sanitizeDiagnosticText(input.response_classification ?? '', 64),
    retryable: input.retryable === true,
    attempt_number: Number.isFinite(input.attempt_number) ? Math.max(1, Math.trunc(input.attempt_number ?? 1)) : 1,
    duration_ms: Number.isFinite(input.duration_ms) ? Math.max(0, Math.trunc(input.duration_ms ?? 0)) : null,
    remediation_hint: sanitizeDiagnosticText(input.remediation_hint ?? '', 180),
  };
  memory.unshift(event);
  if (memory.length > 200) memory.length = 200;
  try {
    sink?.(event);
  } catch {
    // Diagnostic storage must not change the caller's outcome.
  }
  return event;
}

export type ProbeResult = {
  ok: boolean;
  durationMs: number | null;
  database: string | null;
  role: string | null;
  error: { code: string; message: string } | null;
};

export type DiagnosticsSnapshot = {
  checkedAt: string;
  environment: string;
  commit: string;
  workerVersion: string | null;
  tradingEnabled: boolean;
  demoDispatchEnabled: boolean;
  liveDispatchEnabled: boolean;
  paidAiEnabled: boolean;
  reader: ProbeResult;
  writer: ProbeResult;
  writerPrivileges: { normalizeSignalSymbol: boolean | null; insertMarketSignals: boolean | null };
  sync: {
    status: string | null;
    lastAttemptAt: string | null;
    lastSuccessAt: string | null;
    discovered: number | null;
    inactive: number | null;
    error: string | null;
  } | null;
  cycle: {
    cycleId: string | null;
    state: string | null;
    startedAt: string | null;
    completedAt: string | null;
    durationMs: number | null;
    cursor: number | null;
    total: number | null;
    successful: number | null;
    failed: number | null;
    skipped: number | null;
    coverage: number | null;
    newSignals: number | null;
  } | null;
  counts: {
    configured: number | null;
    writerEnabled: number | null;
    readerVisible: number | null;
    scanUniverse: number | null;
  };
  symbolFailures: Array<{ symbol: string; provider: string; outcome: string; message: string }>;
  persistenceFailures: Array<{ occurredAt: string; message: string }>;
  latestSignalAt: string | null;
  square: {
    mode: string | null;
    emergencyStop: boolean | null;
    counts: Record<string, number>;
    lastApprovedAt: string | null;
    lastError: string | null;
  } | null;
  events: DiagnosticEvent[];
};

function ageMs(value: string | null, now: number): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? now - parsed : null;
}

function section(input: DiagnosticSection): DiagnosticSection {
  return input;
}

export function buildSystemDiagnostics(snapshot: DiagnosticsSnapshot): {
  overall: SectionStatus;
  blockers: Array<{ id: string; severity: DiagnosticSeverity; message: string; at: string }>;
  sections: DiagnosticSection[];
  events: DiagnosticEvent[];
} {
  const now = Date.parse(snapshot.checkedAt);
  const readerClass = classifyDatabaseDiagnostic(snapshot.reader.error);
  const writerClass = classifyDatabaseDiagnostic(snapshot.writer.error);
  const syncError = snapshot.sync?.error ?? '';
  const binanceClass = classifyBinanceDiagnostic(
    /HTTP (\d+)/.exec(syncError)?.[1] ? Number(/HTTP (\d+)/.exec(syncError)?.[1]) : null,
    syncError,
  );
  const syncStale = (ageMs(snapshot.sync?.lastAttemptAt ?? null, now) ?? Number.POSITIVE_INFINITY) > 30 * 60_000;
  const syncFail = snapshot.sync?.status === 'ERROR' || [
    'cloudflare_edge_block_html',
    'binance_rate_limit_json',
    'binance_restricted_location_json',
    'access_restricted',
  ].includes(binanceClass);
  const privilegeFail = snapshot.writerPrivileges.normalizeSignalSymbol === false
    || (
      snapshot.writerPrivileges.normalizeSignalSymbol === null &&
      snapshot.persistenceFailures.some((failure) => /normalize_signal_symbol|permission denied/i.test(failure.message))
    );
  const latestUnresolvedFailure = snapshot.persistenceFailures.find(
    (failure) => !(snapshot.writerPrivileges.normalizeSignalSymbol === true && /normalize_signal_symbol|permission denied/i.test(failure.message)),
  ) ?? null;
  const readerStatus: SectionStatus = readerClass === 'ok' ? 'PASS' : readerClass === 'connectivity' ? 'FAIL' : readerClass === 'permission' ? 'FAIL' : 'UNKNOWN';
  const writerStatus: SectionStatus = writerClass === 'ok'
    ? privilegeFail ? 'FAIL' : 'PASS'
    : writerClass === 'unknown' ? 'UNKNOWN' : 'FAIL';

  const sections: DiagnosticSection[] = [
    section({
      id: 'worker',
      title: 'Cloudflare Worker',
      status: snapshot.commit ? 'PASS' : 'UNKNOWN',
      checkedAt: snapshot.checkedAt,
      stale: false,
      observedError: null,
      failureStage: null,
      evidence: [
        `commit ${snapshot.commit || 'unknown'}`,
        `environment ${snapshot.environment}`,
        `worker version ${snapshot.workerVersion ?? 'not exposed inside the isolate'}`,
        `paid AI ${snapshot.paidAiEnabled ? 'ENABLED' : 'disabled'}`,
        `demo dispatch ${snapshot.demoDispatchEnabled ? 'ENABLED' : 'disabled'}`,
        `live dispatch ${snapshot.liveDispatchEnabled ? 'ENABLED' : 'disabled'}`,
      ],
      remediation: 'Worker identity is read from the deployed revision. A platform version id is not stored in the isolate.',
      approvalRequired: false,
      details: {
        commit: snapshot.commit,
        environment: snapshot.environment,
        tradingEnabled: snapshot.tradingEnabled,
        paidAiEnabled: snapshot.paidAiEnabled,
      },
    }),
    section({
      id: 'database',
      title: 'Database',
      status: readerStatus === 'FAIL' || writerStatus === 'FAIL' ? 'FAIL' : readerStatus === 'PASS' && writerStatus === 'PASS' ? 'PASS' : 'WARN',
      checkedAt: snapshot.checkedAt,
      stale: false,
      observedError: snapshot.writer.error?.message ?? snapshot.reader.error?.message ?? (privilegeFail ? 'permission denied for function normalize_signal_symbol' : null),
      failureStage: privilegeFail ? 'schema_privilege' : writerClass !== 'ok' ? `writer_${writerClass}` : readerClass !== 'ok' ? `reader_${readerClass}` : null,
      evidence: [
        `reader ${snapshot.reader.database ?? 'unknown'} as ${snapshot.reader.role ?? 'unknown'} (${readerClass}, ${snapshot.reader.durationMs ?? 'n/a'} ms)`,
        `writer ${snapshot.writer.database ?? 'unknown'} as ${snapshot.writer.role ?? 'unknown'} (${writerClass}, ${snapshot.writer.durationMs ?? 'n/a'} ms)`,
        `normalize_signal_symbol EXECUTE ${snapshot.writerPrivileges.normalizeSignalSymbol === null ? 'unknown' : snapshot.writerPrivileges.normalizeSignalSymbol ? 'granted' : 'denied'}`,
        `market_signals INSERT ${snapshot.writerPrivileges.insertMarketSignals === null ? 'unknown' : snapshot.writerPrivileges.insertMarketSignals ? 'granted' : 'denied'}`,
      ],
      remediation: privilegeFail
        ? 'Grant EXECUTE on normalize_signal_symbol(text) to the customer writer only after approval. Do not change RLS.'
        : 'Inspect the SQLSTATE. Connectivity failures are retried by health probes; permission failures are not.',
      approvalRequired: privilegeFail,
      details: {
        readerClass,
        writerClass,
        normalizeSignalSymbol: snapshot.writerPrivileges.normalizeSignalSymbol,
      },
    }),
    section({
      id: 'scanner',
      title: 'Scanner',
      status: !snapshot.sync ? 'UNKNOWN' : syncFail ? 'FAIL' : syncStale ? 'WARN' : 'PASS',
      checkedAt: snapshot.sync?.lastAttemptAt ?? snapshot.checkedAt,
      stale: syncStale,
      observedError: syncError ? sanitizeDiagnosticText(syncError, 240) : null,
      failureStage: syncFail ? 'binance_exchange_info' : null,
      evidence: [
        `sync ${snapshot.sync?.status ?? 'missing'}`,
        `last attempt ${snapshot.sync?.lastAttemptAt ?? 'none'}`,
        `last success ${snapshot.sync?.lastSuccessAt ?? 'none'}`,
        `discovered ${snapshot.sync?.discovered ?? 'n/a'} from the last complete catalog, not the scan list`,
        `inactive ${snapshot.sync?.inactive ?? 'n/a'} from that same catalog`,
        `configured ${snapshot.counts.configured ?? 'n/a'}, writer-enabled ${snapshot.counts.writerEnabled ?? 'n/a'}, reader-visible ${snapshot.counts.readerVisible ?? 'n/a'}, scan universe ${snapshot.counts.scanUniverse ?? 'n/a'}`,
        `cycle ${snapshot.cycle?.cycleId ?? 'none'} ${snapshot.cycle?.state ?? ''} cursor ${snapshot.cycle?.cursor ?? 'n/a'}/${snapshot.cycle?.total ?? 'n/a'}`,
        `successful ${snapshot.cycle?.successful ?? 0}, failed ${snapshot.cycle?.failed ?? 0}, skipped ${snapshot.cycle?.skipped ?? 0}, coverage ${snapshot.cycle?.coverage ?? 'n/a'}`,
      ],
      remediation: syncFail
        ? 'Preserve the last-known-good universe. Do not retry an HTTP 403 edge block as if it were a 429 rate limit, and do not substitute another exchange.'
        : 'Coverage is the rotation cursor over the scan universe.',
      approvalRequired: false,
      details: {
        discovered: snapshot.sync?.discovered ?? null,
        inactive: snapshot.sync?.inactive ?? null,
        cursor: snapshot.cycle?.cursor ?? null,
        total: snapshot.cycle?.total ?? null,
        responseClassification: binanceClass,
      },
    }),
    section({
      id: 'binance',
      title: 'Binance API',
      status: syncFail ? 'FAIL' : snapshot.sync ? 'PASS' : 'UNKNOWN',
      checkedAt: snapshot.sync?.lastAttemptAt ?? snapshot.checkedAt,
      stale: syncStale,
      observedError: syncError ? sanitizeDiagnosticText(syncError, 240) : null,
      failureStage: binanceClass,
      evidence: [
        'host fapi.binance.com path /fapi/v1/exchangeInfo method GET',
        `classification ${binanceClass}`,
        'A Cloudflare HTML 403 is an edge block. A Binance 429 or 418 JSON body is a rate limit.',
      ],
      remediation: 'Use the official public endpoint only. Do not proxy around an edge block.',
      approvalRequired: false,
      details: { responseClassification: binanceClass },
    }),
    section({
      id: 'signals',
      title: 'Signal pipeline',
      status: privilegeFail ? 'FAIL' : snapshot.latestSignalAt ? 'PASS' : 'WARN',
      checkedAt: latestUnresolvedFailure?.occurredAt ?? snapshot.latestSignalAt ?? snapshot.checkedAt,
      stale: (ageMs(snapshot.latestSignalAt, now) ?? Number.POSITIVE_INFINITY) > 24 * 60 * 60_000,
      observedError: latestUnresolvedFailure ? sanitizeDiagnosticText(latestUnresolvedFailure.message, 180) : null,
      failureStage: privilegeFail ? 'market_signals_insert' : null,
      evidence: [
        'scanner cycle → market data → candidate snapshot → READY/WAIT → eligibility → persistence',
        `latest persisted signal ${snapshot.latestSignalAt ?? 'none'}`,
        `latest rejection ${latestUnresolvedFailure?.message ?? 'none'}`,
        'executionEligible is false for OKX, BYBIT_PUBLIC, and GATEIO_PUBLIC. Missing provider fails closed.',
        ...snapshot.symbolFailures.slice(0, 6).map((failure) => `${failure.symbol} provider ${failure.provider} ${failure.outcome}`),
      ],
      remediation: privilegeFail
        ? 'The insert is blocked by a function privilege. Approving EXECUTE does not make a fallback provider execution-eligible.'
        : 'A READY fallback candidate must persist with executionEligible false.',
      approvalRequired: privilegeFail,
      details: { executionEligibleDefaultForFallback: false },
    }),
    section({
      id: 'square',
      title: 'Binance Square',
      status: !snapshot.square ? 'UNKNOWN' : snapshot.square.mode === 'AUTOMATIC_PUBLIC_POSTING' ? 'WARN' : 'PASS',
      checkedAt: snapshot.checkedAt,
      stale: false,
      observedError: snapshot.square?.lastError ?? null,
      failureStage: snapshot.square?.lastError ? 'square_publish' : null,
      evidence: [
        `mode ${snapshot.square?.mode ?? 'unknown'}`,
        `emergency stop ${snapshot.square?.emergencyStop === null ? 'unknown' : snapshot.square?.emergencyStop ? 'on' : 'off'}`,
        `queue ${snapshot.square ? JSON.stringify(snapshot.square.counts) : 'unread'}`,
        `last approval ${snapshot.square?.lastApprovedAt ?? 'none'}`,
      ],
      remediation: 'Leave MANUAL_APPROVAL unchanged. This page cannot publish or enable automatic posting.',
      approvalRequired: false,
      details: { mode: snapshot.square?.mode ?? null },
    }),
    section({
      id: 'ai',
      title: 'AI Hub',
      status: snapshot.paidAiEnabled ? 'FAIL' : 'PASS',
      checkedAt: snapshot.checkedAt,
      stale: false,
      observedError: snapshot.paidAiEnabled ? 'Paid external AI calls are enabled.' : null,
      failureStage: snapshot.paidAiEnabled ? 'paid_ai_flag' : null,
      evidence: [`SMARTEXIT_AI_EXTERNAL_CALLS_ENABLED ${snapshot.paidAiEnabled ? 'true' : 'false'}`],
      remediation: 'Do not enable paid AI from diagnostics.',
      approvalRequired: false,
      details: { paidAiEnabled: snapshot.paidAiEnabled },
    }),
    section({
      id: 'payments',
      title: 'Subscriptions and payments',
      status: 'UNKNOWN',
      checkedAt: snapshot.checkedAt,
      stale: false,
      observedError: null,
      failureStage: null,
      evidence: ['Read-only. No payment, treasury, contract, or customer billing data is queried by this page.'],
      remediation: 'Payment and renewal actions are outside this diagnostic surface.',
      approvalRequired: true,
      details: { readOnly: true },
    }),
  ];

  const blockers = sections
    .filter((item) => item.status === 'FAIL' || item.status === 'WARN')
    .map((item) => ({
      id: item.id,
      severity: item.status === 'FAIL' ? 'error' as const : 'warning' as const,
      message: item.observedError ?? item.evidence[0] ?? item.title,
      at: item.checkedAt,
    }))
    .sort((left, right) => Date.parse(right.at) - Date.parse(left.at));
  const overall: SectionStatus = sections.some((item) => item.status === 'FAIL')
    ? 'FAIL'
    : sections.some((item) => item.status === 'WARN')
      ? 'WARN'
      : 'PASS';
  return { overall, blockers, sections, events: snapshot.events };
}

export function filterDiagnosticEvents(events: DiagnosticEvent[], filter: {
  service?: string;
  severity?: string;
  status?: string;
  query?: string;
  since?: string | null;
}): DiagnosticEvent[] {
  const query = filter.query?.trim().toLowerCase() ?? '';
  const since = filter.since ? Date.parse(filter.since) : null;
  return events.filter((event) => {
    if (filter.service && event.service !== filter.service) return false;
    if (filter.severity && event.severity !== filter.severity) return false;
    if (filter.status && event.status !== filter.status) return false;
    if (since != null && Number.isFinite(since) && Date.parse(event.timestamp) < since) return false;
    if (!query) return true;
    const haystack = [event.correlation_id, event.event_id, event.error_code, event.sanitized_error_message, event.request_path].join(' ').toLowerCase();
    return haystack.includes(query);
  });
}
