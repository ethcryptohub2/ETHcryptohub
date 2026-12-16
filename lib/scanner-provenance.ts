export function resolveSignalPersistenceTarget(dataProvider?: string): {
  executable: boolean;
  exchange: 'BINANCE' | 'BYBIT' | 'OKX' | 'GATEIO' | 'AI_HUB' | 'PUBLIC';
  priceSource: string;
} {
  const provider = dataProvider?.trim().toUpperCase() ?? '';
  if (provider === 'BINANCE' || provider === 'BINANCE_USDM_WS' || provider === 'BINANCE_USDM_BRIDGE') {
    return {
      executable: true,
      exchange: 'BINANCE',
      priceSource:
        provider === 'BINANCE_USDM_WS'
          ? 'BINANCE_USDM_WS'
          : provider === 'BINANCE_USDM_BRIDGE'
            ? 'BINANCE_USDM_BRIDGE'
            : 'BINANCE_USDM_TICKER_LAST_PRICE',
    };
  }
  const exchange = provider.startsWith('BYBIT')
    ? 'BYBIT'
    : provider.startsWith('OKX')
      ? 'OKX'
      : provider.startsWith('GATE')
        ? 'GATEIO'
        : provider.includes('HUB')
          ? 'AI_HUB'
          : 'PUBLIC';
  return {
    executable: false,
    exchange,
    priceSource: provider ? provider.slice(0, 64) : 'UNSPECIFIED',
  };
}

export function normalizeMarketDataProvider(dataProvider?: string): string {
  const normalized = dataProvider?.trim().toUpperCase() || 'UNSPECIFIED';
  if (normalized === 'OKX') return 'OKX_PUBLIC';
  if (normalized === 'BYBIT') return 'BYBIT_PUBLIC';
  if (normalized === 'GATE' || normalized === 'GATEIO') return 'GATEIO_PUBLIC';
  return normalized;
}

export function describeScannerCandidateProvenance(dataProvider?: string): {
  executionVenue: 'BINANCE';
  marketDataProvider: string;
  executionEligible: boolean;
} {
  const marketDataProvider = dataProvider?.trim().toUpperCase() || 'UNSPECIFIED';
  return {
    executionVenue: 'BINANCE',
    marketDataProvider,
    executionEligible: resolveSignalPersistenceTarget(marketDataProvider).executable,
  };
}

export function readyCandidateRejection(
  candidate: {
    status?: string;
    side?: string;
    setup?: { entryPrice?: number; initialStop?: number; tp1?: number; tp2?: number; tp3?: number } | null;
    score?: { value?: number | null };
    lastCandleCloseAt?: string | null;
    price?: number | null;
    supertrend?: { atr?: number | null };
  },
  minimumSetupScore: number,
): string | null {
  if (candidate.status !== 'READY') return null;
  if (candidate.side !== 'LONG' && candidate.side !== 'SHORT') return 'side';
  if (!candidate.setup) return 'missing_setup';
  if (candidate.score?.value == null) return 'missing_score';
  if (candidate.score.value < minimumSetupScore) return 'score_below_minimum';
  if (!candidate.lastCandleCloseAt) return 'missing_candle_close';
  const prices = [
    candidate.setup.entryPrice,
    candidate.setup.initialStop,
    candidate.setup.tp1,
    candidate.setup.tp2,
    candidate.setup.tp3,
    candidate.price ?? candidate.setup.entryPrice,
  ];
  if (!prices.every((value) => typeof value === 'number' && Number.isFinite(value) && value > 0)) {
    return 'invalid_prices';
  }
  if (!Number.isFinite(candidate.supertrend?.atr) || !candidate.supertrend?.atr) return 'missing_atr';
  return null;
}

export function classifySignalWriteFailure(error: unknown): { code: string; detail: string } {
  const message = error instanceof Error ? error.message : 'Unknown signal persistence failure.';
  const clean = message.replace(/[\r\n]/g, ' ').replace(/https?:\/\/\S+/gi, '[url]').slice(0, 300);
  const denied = /permission denied for function\s+([a-z0-9_]+)/i.exec(clean);
  if (denied) return { code: 'schema_privilege', detail: denied[1].toLowerCase() };
  if (/permission denied/i.test(clean)) return { code: 'schema_privilege', detail: 'permission_denied' };
  if (/duplicate key/i.test(clean)) return { code: 'duplicate', detail: 'conflict' };
  if (/null value|invalid input|check constraint|value too long/i.test(clean)) {
    return { code: 'schema_validation', detail: 'constraint' };
  }
  return { code: 'write_failed', detail: clean.slice(0, 120) };
}
