export type FuturesMarketSegment = 'USDM' | 'COINM';

export type FuturesAssetClass =
  | 'CRYPTO'
  | 'TRADFI_EQUITY'
  | 'TRADFI_INDEX'
  | 'TRADFI_ETF'
  | 'TRADFI_COMMODITY'
  | 'TRADFI_FX'
  | 'TRADFI_PREMARKET'
  | 'UNCLASSIFIED';

export type CryptoSector =
  | 'AI'
  | 'LAYER_1'
  | 'LAYER_2'
  | 'GAMING'
  | 'DEFI'
  | 'RWA'
  | 'DEPIN'
  | 'MEME'
  | 'ORACLE'
  | 'STORAGE'
  | 'INTEROPERABILITY'
  | 'RESTAKING'
  | 'PRIVACY'
  | 'PAYMENTS'
  | 'INFRASTRUCTURE'
  | 'SOCIAL'
  | 'BITCOIN_ECOSYSTEM'
  | 'NFT'
  | 'EXCHANGE'
  | 'UNVERIFIED';

export type SymbolAuditStatus =
  | 'DISCOVERED'
  | 'ELIGIBLE'
  | 'SCANNED'
  | 'EVALUATED'
  | 'SIGNAL_GENERATED'
  | 'NO_VALID_SETUP'
  | 'DATA_UNAVAILABLE'
  | 'UNSUPPORTED'
  | 'EXCLUDED';

export type BinanceRawContract = {
  symbol: string;
  pair?: string;
  baseAsset: string;
  quoteAsset: string;
  marginAsset?: string;
  contractType: string;
  status?: string;
  contractStatus?: string;
  onboardDate?: number;
  deliveryDate?: number;
  underlyingType?: string;
  underlyingSubType?: string[];
};

export type BinanceRawTicker24hr = {
  symbol: string;
  lastPrice?: string;
  priceChangePercent?: string;
  quoteVolume?: string;
  volume?: string;
};

export type SectorEvidence = {
  sectors: CryptoSector[];
  sourceName: string;
  sourceUrl: string;
  retrievedAt: string;
  verificationStatus: 'VERIFIED' | 'UNVERIFIED';
};

export type DiscoveredFuturesContract = {
  exchange: 'BINANCE';
  marketSegment: FuturesMarketSegment;
  symbol: string;
  pair: string;
  baseAsset: string;
  quoteAsset: string;
  contractType: string;
  tradingStatus: string;
  onboardDate: string | null;
  deliveryDate: string | null;
  assetClass: FuturesAssetClass;
  underlyingType: string | null;
  underlyingSubType: string[];
  sectors: CryptoSector[];
  sectorEvidence: SectorEvidence;
  auditStatus: SymbolAuditStatus;
  exclusionReason: string | null;
  lastPrice: number | null;
  priceChangePercent24h: number | null;
  quoteVolume24h: number | null;
  isNewListing: boolean;
};

export type DailyUniverseSnapshot = {
  retrievedAt: string;
  source: string;
  counts: {
    totalDiscovered: number;
    usdmTotal: number;
    usdmTrading: number;
    usdmCryptoPerpetual: number;
    usdmDelivery: number;
    coinmTotal: number;
    coinmTrading: number;
    tradfiTotal: number;
    tradfiEquity: number;
    tradfiOther: number;
    eligible: number;
    excluded: number;
    unsupported: number;
    newlyListed30d: number;
  };
  sectorCounts: Record<CryptoSector, number>;
  topGainers24h: DiscoveredFuturesContract[];
  topLosers24h: DiscoveredFuturesContract[];
  highVolume24h: DiscoveredFuturesContract[];
  newListings: DiscoveredFuturesContract[];
  contracts: DiscoveredFuturesContract[];
};

const VERIFIED_CRYPTO_SECTORS: Record<string, { sectors: CryptoSector[]; sourceName: string; sourceUrl: string }> = {
  BTC: { sectors: ['LAYER_1', 'BITCOIN_ECOSYSTEM', 'PAYMENTS'], sourceName: 'Bitcoin Whitepaper', sourceUrl: 'https://bitcoin.org/bitcoin.pdf' },
  ETH: { sectors: ['LAYER_1', 'INFRASTRUCTURE'], sourceName: 'Ethereum Docs', sourceUrl: 'https://ethereum.org/en/developers/docs/' },
  SOL: { sectors: ['LAYER_1', 'INFRASTRUCTURE'], sourceName: 'Solana Docs', sourceUrl: 'https://solana.com/docs' },
  BNB: { sectors: ['LAYER_1', 'EXCHANGE'], sourceName: 'BNB Chain Docs', sourceUrl: 'https://docs.bnbchain.org/' },
  XRP: { sectors: ['PAYMENTS', 'LAYER_1'], sourceName: 'XRPL Docs', sourceUrl: 'https://xrpl.org/docs' },
  ADA: { sectors: ['LAYER_1'], sourceName: 'Cardano Docs', sourceUrl: 'https://docs.cardano.org/' },
  AVAX: { sectors: ['LAYER_1', 'INFRASTRUCTURE'], sourceName: 'Avalanche Docs', sourceUrl: 'https://docs.avax.network/' },
  SUI: { sectors: ['LAYER_1'], sourceName: 'Sui Docs', sourceUrl: 'https://docs.sui.io/' },
  TON: { sectors: ['LAYER_1', 'PAYMENTS'], sourceName: 'TON Docs', sourceUrl: 'https://docs.ton.org/' },
  TRX: { sectors: ['LAYER_1', 'PAYMENTS'], sourceName: 'TRON Docs', sourceUrl: 'https://developers.tron.network/' },
  NEAR: { sectors: ['LAYER_1', 'AI'], sourceName: 'NEAR Docs', sourceUrl: 'https://docs.near.org/' },
  APT: { sectors: ['LAYER_1'], sourceName: 'Aptos Docs', sourceUrl: 'https://aptos.dev/' },
  ARB: { sectors: ['LAYER_2'], sourceName: 'Arbitrum Docs', sourceUrl: 'https://docs.arbitrum.io/' },
  OP: { sectors: ['LAYER_2'], sourceName: 'Optimism Docs', sourceUrl: 'https://docs.optimism.io/' },
  STRK: { sectors: ['LAYER_2'], sourceName: 'Starknet Docs', sourceUrl: 'https://docs.starknet.io/' },
  ZK: { sectors: ['LAYER_2'], sourceName: 'ZKsync Docs', sourceUrl: 'https://docs.zksync.io/' },
  POL: { sectors: ['LAYER_2', 'INFRASTRUCTURE'], sourceName: 'Polygon Docs', sourceUrl: 'https://docs.polygon.technology/' },
  MNT: { sectors: ['LAYER_2'], sourceName: 'Mantle Docs', sourceUrl: 'https://docs.mantle.xyz/' },
  TAO: { sectors: ['AI', 'DEPIN'], sourceName: 'Bittensor Docs', sourceUrl: 'https://docs.bittensor.com/' },
  FET: { sectors: ['AI'], sourceName: 'Fetch.ai Docs', sourceUrl: 'https://fetch.ai/docs' },
  RENDER: { sectors: ['AI', 'DEPIN'], sourceName: 'Render Network Docs', sourceUrl: 'https://docs.rendernetwork.com/' },
  WLD: { sectors: ['AI', 'PRIVACY'], sourceName: 'Worldcoin Docs', sourceUrl: 'https://docs.worldcoin.org/' },
  VIRTUAL: { sectors: ['AI', 'GAMING'], sourceName: 'Virtuals Protocol Docs', sourceUrl: 'https://whitepaper.virtuals.io/' },
  AIXBT: { sectors: ['AI', 'SOCIAL'], sourceName: 'Binance Listing / CoinGecko', sourceUrl: 'https://www.coingecko.com/en/categories/artificial-intelligence' },
  UNI: { sectors: ['DEFI'], sourceName: 'Uniswap Docs', sourceUrl: 'https://docs.uniswap.org/' },
  AAVE: { sectors: ['DEFI'], sourceName: 'Aave Docs', sourceUrl: 'https://aave.com/docs' },
  MKR: { sectors: ['DEFI', 'RWA'], sourceName: 'MakerDAO Docs', sourceUrl: 'https://docs.makerdao.com/' },
  CRV: { sectors: ['DEFI'], sourceName: 'Curve Docs', sourceUrl: 'https://resources.curve.fi/' },
  LDO: { sectors: ['RESTAKING', 'DEFI'], sourceName: 'Lido Docs', sourceUrl: 'https://docs.lido.fi/' },
  ETHFI: { sectors: ['RESTAKING', 'DEFI'], sourceName: 'ether.fi Docs', sourceUrl: 'https://etherfi.gitbook.io/' },
  EIGEN: { sectors: ['RESTAKING', 'INFRASTRUCTURE'], sourceName: 'EigenLayer Docs', sourceUrl: 'https://docs.eigenlayer.xyz/' },
  PENDLE: { sectors: ['DEFI', 'RWA'], sourceName: 'Pendle Docs', sourceUrl: 'https://docs.pendle.finance/' },
  ONDO: { sectors: ['RWA', 'DEFI'], sourceName: 'Ondo Finance Docs', sourceUrl: 'https://docs.ondo.finance/' },
  OM: { sectors: ['RWA', 'LAYER_1'], sourceName: 'MANTRA Docs', sourceUrl: 'https://docs.mantrachain.io/' },
  LINK: { sectors: ['ORACLE', 'INFRASTRUCTURE'], sourceName: 'Chainlink Docs', sourceUrl: 'https://docs.chain.link/' },
  PYTH: { sectors: ['ORACLE', 'INFRASTRUCTURE'], sourceName: 'Pyth Network Docs', sourceUrl: 'https://docs.pyth.network/' },
  TRB: { sectors: ['ORACLE'], sourceName: 'Tellor Docs', sourceUrl: 'https://docs.tellor.io/' },
  FIL: { sectors: ['STORAGE', 'DEPIN'], sourceName: 'Filecoin Docs', sourceUrl: 'https://docs.filecoin.io/' },
  AR: { sectors: ['STORAGE', 'INFRASTRUCTURE'], sourceName: 'Arweave Docs', sourceUrl: 'https://docs.arweave.org/' },
  WAL: { sectors: ['STORAGE'], sourceName: 'Walrus Docs', sourceUrl: 'https://docs.walrus.site/' },
  DOT: { sectors: ['INTEROPERABILITY', 'LAYER_1'], sourceName: 'Polkadot Wiki', sourceUrl: 'https://wiki.polkadot.network/' },
  ATOM: { sectors: ['INTEROPERABILITY', 'LAYER_1'], sourceName: 'Cosmos Docs', sourceUrl: 'https://docs.cosmos.network/' },
  AXL: { sectors: ['INTEROPERABILITY'], sourceName: 'Axelar Docs', sourceUrl: 'https://docs.axelar.dev/' },
  W: { sectors: ['INTEROPERABILITY'], sourceName: 'Wormhole Docs', sourceUrl: 'https://docs.wormhole.com/' },
  ZRO: { sectors: ['INTEROPERABILITY'], sourceName: 'LayerZero Docs', sourceUrl: 'https://docs.layerzero.network/' },
  HNT: { sectors: ['DEPIN'], sourceName: 'Helium Docs', sourceUrl: 'https://docs.helium.com/' },
  IO: { sectors: ['DEPIN', 'AI'], sourceName: 'io.net Docs', sourceUrl: 'https://docs.io.net/' },
  IMX: { sectors: ['GAMING', 'LAYER_2', 'NFT'], sourceName: 'Immutable Docs', sourceUrl: 'https://docs.immutable.com/' },
  AXS: { sectors: ['GAMING', 'NFT'], sourceName: 'Axie Infinity Docs', sourceUrl: 'https://whitepaper.axieinfinity.com/' },
  SAND: { sectors: ['GAMING', 'NFT'], sourceName: 'The Sandbox Docs', sourceUrl: 'https://docs.sandbox.game/' },
  GALA: { sectors: ['GAMING'], sourceName: 'Gala Games Docs', sourceUrl: 'https://docs.gala.com/' },
  DOGE: { sectors: ['MEME', 'PAYMENTS'], sourceName: 'Dogecoin Official', sourceUrl: 'https://dogecoin.com/' },
  SHIB: { sectors: ['MEME'], sourceName: 'Shiba Inu Docs', sourceUrl: 'https://shibatoken.com/' },
  PEPE: { sectors: ['MEME'], sourceName: 'CoinGecko Meme Index', sourceUrl: 'https://www.coingecko.com/en/categories/meme-token' },
  WIF: { sectors: ['MEME'], sourceName: 'CoinGecko Meme Index', sourceUrl: 'https://www.coingecko.com/en/categories/meme-token' },
  BONK: { sectors: ['MEME'], sourceName: 'CoinGecko Meme Index', sourceUrl: 'https://www.coingecko.com/en/categories/meme-token' },
  FLOKI: { sectors: ['MEME', 'GAMING'], sourceName: 'Floki Docs', sourceUrl: 'https://docs.floki.com/' },
  XMR: { sectors: ['PRIVACY', 'PAYMENTS'], sourceName: 'Monero Docs', sourceUrl: 'https://www.getmonero.org/resources/developer-guides/' },
  ZEC: { sectors: ['PRIVACY', 'PAYMENTS'], sourceName: 'Zcash Docs', sourceUrl: 'https://zcash.readthedocs.io/' },
  STX: { sectors: ['BITCOIN_ECOSYSTEM', 'LAYER_2'], sourceName: 'Stacks Docs', sourceUrl: 'https://docs.stacks.co/' },
  ORDI: { sectors: ['BITCOIN_ECOSYSTEM', 'NFT'], sourceName: 'Ordinals Docs', sourceUrl: 'https://docs.ordinals.com/' },
  XLM: { sectors: ['PAYMENTS', 'LAYER_1'], sourceName: 'Stellar Docs', sourceUrl: 'https://developers.stellar.org/' },
  LTC: { sectors: ['PAYMENTS'], sourceName: 'Litecoin Official', sourceUrl: 'https://litecoin.org/' },
  BLUR: { sectors: ['NFT', 'DEFI'], sourceName: 'Blur Docs', sourceUrl: 'https://docs.blur.io/' },
  APE: { sectors: ['NFT', 'GAMING'], sourceName: 'ApeCoin Docs', sourceUrl: 'https://apecoin.com/' },
  CHZ: { sectors: ['SOCIAL', 'NFT'], sourceName: 'Chiliz Docs', sourceUrl: 'https://docs.chiliz.com/' },
  CAKE: { sectors: ['DEFI', 'EXCHANGE'], sourceName: 'PancakeSwap Docs', sourceUrl: 'https://docs.pancakeswap.finance/' },
  OKB: { sectors: ['EXCHANGE'], sourceName: 'OKX Docs', sourceUrl: 'https://www.okx.com/' },
};

const ALL_SECTORS: CryptoSector[] = [
  'AI', 'LAYER_1', 'LAYER_2', 'GAMING', 'DEFI', 'RWA', 'DEPIN', 'MEME', 'ORACLE',
  'STORAGE', 'INTEROPERABILITY', 'RESTAKING', 'PRIVACY', 'PAYMENTS', 'INFRASTRUCTURE',
  'SOCIAL', 'BITCOIN_ECOSYSTEM', 'NFT', 'EXCHANGE', 'UNVERIFIED',
];

const ETF_SYMBOLS = new Set(['QQQ', 'SPY', 'IWM', 'EWY', 'EWJ', 'EWT', 'EWZ', 'XLE', 'XBI', 'GDX', 'SMH', 'SOXX', 'IGV', 'ARTY', 'IBIT', 'BITO', 'TQQQ', 'SQQQ', 'SOXL', 'SOXS', 'TMF', 'TBT', 'UVXY', 'TZA', 'NVDL', 'TSLL', 'MSTU', 'AMDL', 'URNM', 'EIDO']);

export function classifyAssetClass(contract: BinanceRawContract): FuturesAssetClass {
  const underlying = (contract.underlyingType ?? '').toUpperCase();
  const subTypes = (contract.underlyingSubType ?? []).map((s) => s.toUpperCase());
  const isTradFi = contract.contractType === 'TRADIFI_PERPETUAL' || subTypes.includes('TRADFI');

  if (!isTradFi && (underlying === '' || underlying === 'COIN')) {
    return 'CRYPTO';
  }
  if (underlying === 'INDEX') return 'TRADFI_INDEX';
  if (underlying === 'COMMODITY') return 'TRADFI_COMMODITY';
  if (underlying === 'FX') return 'TRADFI_FX';
  if (underlying === 'PREMARKET' || subTypes.includes('PRE-IPO')) return 'TRADFI_PREMARKET';
  if (underlying.includes('EQUITY')) {
    return ETF_SYMBOLS.has(contract.baseAsset.toUpperCase()) ? 'TRADFI_ETF' : 'TRADFI_EQUITY';
  }
  if (isTradFi) return 'TRADFI_EQUITY';
  return 'UNCLASSIFIED';
}

export function summarizeSectorCoverage(
  coins: ReadonlyArray<{ symbol: string; baseAsset: string; assetClass?: FuturesAssetClass }>,
  retrievedAt = new Date().toISOString(),
): {
  totalUnderlyingCoins: number;
  classifiedCount: number;
  unclassifiedCount: number;
  sectorCounts: Record<string, number>;
  coins: Array<{ underlyingCoinKey: string; symbol: string; sectors: string[] }>;
} {
  const seen = new Set<string>();
  const sectorCounts: Record<string, number> = {};
  const mapped: Array<{ underlyingCoinKey: string; symbol: string; sectors: string[] }> = [];
  let classifiedCount = 0;
  let unclassifiedCount = 0;

  for (const coin of coins) {
    const key = coin.baseAsset.trim().toUpperCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const evidence = classifyCryptoSectors(key, coin.assetClass ?? 'CRYPTO', retrievedAt);
    const isUnclassified = evidence.verificationStatus !== 'VERIFIED' ||
      (evidence.sectors.length === 1 && evidence.sectors[0] === 'UNVERIFIED');
    const labels = isUnclassified ? ['Unclassified'] : evidence.sectors;
    if (isUnclassified) unclassifiedCount += 1;
    else classifiedCount += 1;
    for (const label of labels) {
      sectorCounts[label] = (sectorCounts[label] ?? 0) + 1;
    }
    mapped.push({ underlyingCoinKey: key, symbol: coin.symbol, sectors: labels });
  }

  return {
    totalUnderlyingCoins: mapped.length,
    classifiedCount,
    unclassifiedCount,
    sectorCounts,
    coins: mapped,
  };
}

export function classifyCryptoSectors(baseAsset: string, assetClass: FuturesAssetClass, retrievedAt: string): SectorEvidence {
  if (assetClass !== 'CRYPTO') {
    return {
      sectors: ['UNVERIFIED'],
      sourceName: 'Binance Futures TradFi Metadata (Excluded from crypto sectors)',
      sourceUrl: 'https://fapi.binance.com/fapi/v1/exchangeInfo',
      retrievedAt,
      verificationStatus: 'UNVERIFIED',
    };
  }
  const normalized = baseAsset.toUpperCase().replace(/^(1000|1M)/, '');
  const entry = VERIFIED_CRYPTO_SECTORS[normalized] ?? VERIFIED_CRYPTO_SECTORS[baseAsset.toUpperCase()];
  if (!entry) {
    return {
      sectors: ['UNVERIFIED'],
      sourceName: 'Insufficient verified metadata',
      sourceUrl: 'https://fapi.binance.com/fapi/v1/exchangeInfo',
      retrievedAt,
      verificationStatus: 'UNVERIFIED',
    };
  }
  return {
    sectors: entry.sectors,
    sourceName: entry.sourceName,
    sourceUrl: entry.sourceUrl,
    retrievedAt,
    verificationStatus: 'VERIFIED',
  };
}

export function buildFuturesUniverseSnapshot(params: {
  usdmContracts: BinanceRawContract[];
  coinmContracts: BinanceRawContract[];
  usdmTickers?: BinanceRawTicker24hr[];
  coinmTickers?: BinanceRawTicker24hr[];
  nowMs?: number;
  source?: string;
}): DailyUniverseSnapshot {
  const nowMs = params.nowMs ?? Date.now();
  const retrievedAt = new Date(nowMs).toISOString();
  const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;

  const tickerMap = new Map<string, BinanceRawTicker24hr>();
  for (const t of [...(params.usdmTickers ?? []), ...(params.coinmTickers ?? [])]) {
    tickerMap.set(t.symbol, t);
  }

  const sectorCounts = Object.fromEntries(ALL_SECTORS.map((s) => [s, 0])) as Record<CryptoSector, number>;
  const contracts: DiscoveredFuturesContract[] = [];
  const seenKeys = new Set<string>();

  const ingest = (list: BinanceRawContract[], segment: FuturesMarketSegment) => {
    for (const raw of list) {
      const key = `${segment}:${raw.symbol}:${raw.contractType}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      const tradingStatus = (raw.status ?? raw.contractStatus ?? 'UNKNOWN').toUpperCase();
      const assetClass = classifyAssetClass(raw);
      const sectorEvidence = classifyCryptoSectors(raw.baseAsset, assetClass, retrievedAt);
      const ticker = tickerMap.get(raw.symbol);
      const lastPrice = ticker?.lastPrice && Number.isFinite(Number(ticker.lastPrice)) ? Number(ticker.lastPrice) : null;
      const priceChangePercent24h =
        ticker?.priceChangePercent && Number.isFinite(Number(ticker.priceChangePercent))
          ? Number(ticker.priceChangePercent)
          : null;
      const quoteVolume24h =
        ticker?.quoteVolume && Number.isFinite(Number(ticker.quoteVolume)) ? Number(ticker.quoteVolume) : null;

      let auditStatus: SymbolAuditStatus = 'ELIGIBLE';
      let exclusionReason: string | null = null;
      if (tradingStatus !== 'TRADING') {
        auditStatus = 'EXCLUDED';
        exclusionReason = `STATUS_${tradingStatus}`;
      } else if (assetClass === 'UNCLASSIFIED') {
        auditStatus = 'UNSUPPORTED';
        exclusionReason = 'UNCLASSIFIED_UNDERLYING';
      }

      if (auditStatus === 'ELIGIBLE' && assetClass === 'CRYPTO') {
        for (const sector of sectorEvidence.sectors) {
          sectorCounts[sector] = (sectorCounts[sector] ?? 0) + 1;
        }
      }

      const onboardMs = typeof raw.onboardDate === 'number' && Number.isFinite(raw.onboardDate) ? raw.onboardDate : null;
      const isNewListing = onboardMs !== null && nowMs - onboardMs <= thirtyDaysMs && tradingStatus === 'TRADING';

      contracts.push({
        exchange: 'BINANCE',
        marketSegment: segment,
        symbol: raw.symbol,
        pair: raw.pair ?? `${raw.baseAsset}${raw.quoteAsset}`,
        baseAsset: raw.baseAsset,
        quoteAsset: raw.quoteAsset,
        contractType: raw.contractType,
        tradingStatus,
        onboardDate: onboardMs !== null ? new Date(onboardMs).toISOString() : null,
        deliveryDate:
          typeof raw.deliveryDate === 'number' && raw.deliveryDate > 0 && raw.deliveryDate < 4_000_000_000_000
            ? new Date(raw.deliveryDate).toISOString()
            : null,
        assetClass,
        underlyingType: raw.underlyingType ?? null,
        underlyingSubType: raw.underlyingSubType ?? [],
        sectors: sectorEvidence.sectors,
        sectorEvidence,
        auditStatus,
        exclusionReason,
        lastPrice,
        priceChangePercent24h,
        quoteVolume24h,
        isNewListing,
      });
    }
  };

  ingest(params.usdmContracts, 'USDM');
  ingest(params.coinmContracts, 'COINM');

  const eligibleContracts = contracts.filter((c) => c.auditStatus === 'ELIGIBLE');
  const withChange = eligibleContracts.filter((c) => c.priceChangePercent24h !== null);
  const topGainers24h = [...withChange]
    .sort((a, b) => (b.priceChangePercent24h ?? 0) - (a.priceChangePercent24h ?? 0))
    .slice(0, 20);
  const topLosers24h = [...withChange]
    .sort((a, b) => (a.priceChangePercent24h ?? 0) - (b.priceChangePercent24h ?? 0))
    .slice(0, 20);
  const highVolume24h = [...eligibleContracts]
    .filter((c) => c.quoteVolume24h !== null)
    .sort((a, b) => (b.quoteVolume24h ?? 0) - (a.quoteVolume24h ?? 0))
    .slice(0, 20);
  const newListings = contracts
    .filter((c) => c.isNewListing)
    .sort((a, b) => Date.parse(b.onboardDate ?? '0') - Date.parse(a.onboardDate ?? '0'));

  const usdm = contracts.filter((c) => c.marketSegment === 'USDM');
  const coinm = contracts.filter((c) => c.marketSegment === 'COINM');
  const tradfi = contracts.filter((c) => c.assetClass.startsWith('TRADFI_'));

  return {
    retrievedAt,
    source: params.source ?? 'BINANCE_OFFICIAL_EXCHANGE_INFO',
    counts: {
      totalDiscovered: contracts.length,
      usdmTotal: usdm.length,
      usdmTrading: usdm.filter((c) => c.tradingStatus === 'TRADING').length,
      usdmCryptoPerpetual: usdm.filter(
        (c) => c.tradingStatus === 'TRADING' && c.contractType === 'PERPETUAL' && c.assetClass === 'CRYPTO',
      ).length,
      usdmDelivery: usdm.filter(
        (c) => c.tradingStatus === 'TRADING' && (c.contractType === 'CURRENT_QUARTER' || c.contractType === 'NEXT_QUARTER'),
      ).length,
      coinmTotal: coinm.length,
      coinmTrading: coinm.filter((c) => c.tradingStatus === 'TRADING').length,
      tradfiTotal: tradfi.length,
      tradfiEquity: tradfi.filter((c) => c.assetClass === 'TRADFI_EQUITY').length,
      tradfiOther: tradfi.filter((c) => c.assetClass !== 'TRADFI_EQUITY').length,
      eligible: eligibleContracts.length,
      excluded: contracts.filter((c) => c.auditStatus === 'EXCLUDED').length,
      unsupported: contracts.filter((c) => c.auditStatus === 'UNSUPPORTED').length,
      newlyListed30d: newListings.length,
    },
    sectorCounts,
    topGainers24h,
    topLosers24h,
    highVolume24h,
    newListings,
    contracts,
  };
}
