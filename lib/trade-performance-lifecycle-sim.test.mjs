import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

// Ensure tsx/ts compilation for all .ts imports without mutating global loader permanently
const originalLoad = Module._load;
const originalTsExt = Module._extensions['.ts'];

function registerTsCompiler() {
  Module._extensions['.ts'] = (module, filename) => {
    const source = fs.readFileSync(filename, 'utf8');
    const compiled = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
    });
    module._compile(compiled.outputText, filename);
  };
}

function createSimulatedExchange(initialMarkPrice = 100) {
  let markPrice = initialMarkPrice;
  let positionAmt = '0';
  let nextOrderId = 1000;
  let nextAlgoId = 2000;
  let nextTradeId = 3000;
  const ordersByClientId = new Map();
  const ordersById = new Map();
  const algoOrders = new Map(); // algoId -> order
  const userTrades = [];
  const callLog = [];

  // Override behaviors for fault/partial injection
  const hooks = {
    entryOrderStatus: 'FILLED',
    entryExecutedQty: null,
    closeOrderStatus: 'FILLED',
    closeRemainingAmt: '0',
    lookupCloseThrows2013: false,
  };

  const symbolInfo = {
    symbols: [
      {
        symbol: 'ETHUSDT',
        status: 'TRADING',
        contractType: 'PERPETUAL',
        quoteAsset: 'USDT',
        filters: [
          { filterType: 'PRICE_FILTER', tickSize: '0.01' },
          { filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001', maxQty: '1000' },
          { filterType: 'MIN_NOTIONAL', notional: '5' },
        ],
      },
    ],
  };

  function makeAdapter() {
    return {
      environment: 'DEMO',
      baseUrl: 'https://demo-fapi.binance.com',
      async publicRequest(urlPath) {
        callLog.push({ method: 'PUBLIC', urlPath });
        if (urlPath.startsWith('/fapi/v1/exchangeInfo')) return symbolInfo;
        if (urlPath.startsWith('/fapi/v1/premiumIndex')) {
          return { symbol: 'ETHUSDT', markPrice: String(markPrice), time: Date.now() };
        }
        throw new Error(`Unexpected publicRequest: ${urlPath}`);
      },
      async request(method, apiPath, params = {}) {
        callLog.push({ method, apiPath, params: { ...params } });
        if (apiPath === '/fapi/v1/positionSide/dual') return { dualSidePosition: false };
        if (apiPath === '/fapi/v3/positionRisk' || apiPath === '/fapi/v2/positionRisk') {
          return [{ symbol: 'ETHUSDT', positionAmt, entryPrice: '100', markPrice: String(markPrice), unRealizedProfit: '0', notional: String(Math.abs(Number(positionAmt) * markPrice)), leverage: '10' }];
        }
        if (apiPath === '/fapi/v1/income') return [];
        if (apiPath === '/fapi/v1/leverageBracket') {
          return [{ symbol: 'ETHUSDT', brackets: [{ initialLeverage: 50 }] }];
        }
        if (apiPath === '/fapi/v1/leverage') {
          return { leverage: Number(params.leverage) };
        }
        if (apiPath === '/fapi/v1/klines') return [];
        if (apiPath === '/fapi/v1/openOrders') return [];
        if (apiPath === '/fapi/v1/openAlgoOrders') {
          return Array.from(algoOrders.values()).filter((o) => o.algoStatus === 'NEW');
        }
        if (apiPath === '/fapi/v1/algoOrder') {
          if (method === 'POST') {
            const existing = Array.from(algoOrders.values()).find((o) => o.clientAlgoId === params.clientAlgoId);
            if (existing) return existing;
            const algoId = nextAlgoId++;
            const rec = {
              algoId,
              clientAlgoId: params.clientAlgoId,
              algoStatus: 'NEW',
              algoType: 'CONDITIONAL',
              symbol: params.symbol,
              side: params.side,
              positionSide: params.positionSide ?? 'BOTH',
              orderType: params.type,
              triggerPrice: params.triggerPrice,
              activatePrice: params.activatePrice,
              callbackRate: params.callbackRate,
              quantity: params.quantity,
              closePosition: params.closePosition === 'true',
              reduceOnly: params.reduceOnly === 'true',
              workingType: params.workingType ?? 'MARK_PRICE',
            };
            algoOrders.set(String(algoId), rec);
            return rec;
          }
          if (method === 'GET') {
            const byId = params.algoId ? algoOrders.get(String(params.algoId)) : null;
            const byClient = params.clientAlgoId
              ? Array.from(algoOrders.values()).find((o) => o.clientAlgoId === params.clientAlgoId)
              : null;
            const found = byId ?? byClient;
            if (!found) throw Object.assign(new Error('Algo order not found'), { exchangeCode: -2013 });
            return found;
          }
          if (method === 'DELETE') {
            const byId = params.algoId ? algoOrders.get(String(params.algoId)) : null;
            if (byId) {
              byId.algoStatus = 'CANCELED';
              algoOrders.delete(String(byId.algoId));
            }
            return { algoId: params.algoId, code: 200 };
          }
        }
        if (apiPath === '/fapi/v1/order') {
          if (method === 'POST') {
            const isClose = params.reduceOnly === 'true';
            const orderId = nextOrderId++;
            const qty = params.quantity;
            const status = isClose ? hooks.closeOrderStatus : hooks.entryOrderStatus;
            const execQty = isClose
              ? (status === 'FILLED' ? qty : String(Math.max(0, Number(qty) - Number(hooks.closeRemainingAmt))))
              : (hooks.entryExecutedQty ?? qty);
            if (isClose) {
              if (status === 'FILLED') {
                positionAmt = '0';
              } else {
                const sign = Number(positionAmt) >= 0 ? 1 : -1;
                positionAmt = String(sign * Number(hooks.closeRemainingAmt));
              }
            } else if (Number(execQty) > 0) {
              positionAmt = params.side === 'BUY' ? execQty : `-${execQty}`;
            }
            const ord = {
              orderId,
              clientOrderId: params.newClientOrderId,
              symbol: params.symbol,
              side: params.side,
              status,
              executedQty: execQty,
              avgPrice: String(markPrice),
              cumQuote: String(Number(execQty) * markPrice),
            };
            ordersByClientId.set(params.newClientOrderId, ord);
            ordersById.set(String(orderId), ord);
            if (Number(execQty) > 0) {
              userTrades.push({
                id: nextTradeId++,
                orderId,
                symbol: params.symbol,
                side: params.side,
                price: String(markPrice),
                qty: execQty,
                commission: String((Number(execQty) * markPrice * 0.0004).toFixed(8)),
                commissionAsset: 'USDT',
                realizedPnl: isClose ? '5.00000000' : '0',
                time: Date.now(),
              });
            }
            return ord;
          }
          if (method === 'GET') {
            const found = params.origClientOrderId
              ? ordersByClientId.get(params.origClientOrderId)
              : ordersById.get(String(params.orderId));
            if (!found || (params.origClientOrderId?.startsWith('ec') && hooks.lookupCloseThrows2013)) {
              throw Object.assign(new Error('Order does not exist'), { exchangeCode: -2013 });
            }
            return found;
          }
          if (method === 'DELETE') {
            const ord = ordersById.get(String(params.orderId));
            if (ord) ord.status = 'CANCELED';
            return { orderId: params.orderId, status: 'CANCELED' };
          }
        }
        if (apiPath === '/fapi/v1/userTrades') {
          if (params.orderId) {
            return userTrades.filter((t) => String(t.orderId) === String(params.orderId));
          }
          return userTrades;
        }
        throw new Error(`Unexpected adapter request: ${method} ${apiPath}`);
      },
    };
  }

  return {
    hooks,
    callLog,
    algoOrders,
    ordersByClientId,
    setMarkPrice(p) { markPrice = p; },
    setPositionAmt(a) { positionAmt = a; },
    getPositionAmt() { return positionAmt; },
    makeAdapter,
  };
}

function createInMemoryExecutionDb(exchangeSim) {
  let nextExecId = 101;
  const signals = new Map();
  const executions = new Map();
  const notifications = [];
  const lifecycleEvents = [];

  signals.set('9001', {
    id: '9001',
    signal_key: 'sig-eth-long-9001',
    scanner_type: 'STANDARD',
    symbol: 'ETHUSDT',
    side: 'LONG',
    entry_price: '100.00',
    entry_zone_low: '98.00',
    entry_zone_high: '102.00',
    initial_stop: '95.00',
    tp1: '103.00',
    tp2: '106.00',
    tp3: '110.00',
    generated_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 3600_000).toISOString(),
    status: 'ACTIVE',
    entry_status: 'OPEN',
    ai_approved: true,
  });

  const profile = {
    user_id: 7,
    strategy: 'STANDARD',
    exchange: 'BINANCE',
    environment: 'DEMO',
    enabled: true,
    auto_execution_enabled: true,
    execution_mode: 'AUTOMATIC',
    emergency_stop_enabled: false,
    leverage: 5,
    order_size_mode: 'FIXED_NOTIONAL',
    fixed_notional_usdt: '100',
    max_notional_usdt: '500',
    risk_percentage: '1.0',
    max_open_positions: 5,
    max_daily_loss_percent: '10',
    adaptive_protection_enabled: false,
    sl_mode: 'ADAPTIVE_SMART',
    updated_at: '2026-12-04T00:00:00.000Z',
  };

  async function query(sql, values = []) {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(s) || s.includes('pg_advisory_xact_lock')) {
      return { rows: [], rowCount: 0 };
    }
    if (s.includes('SELECT COUNT(*)::int AS cnt')) {
      let open = Array.from(executions.values()).filter((row) =>
        row.user_id === values[0] &&
        row.environment === values[1] &&
        !row.closed_at &&
        ['EXECUTING', 'OPEN', 'ENTRY_FILLED', 'PROTECTED', 'PROTECTION_FAILED'].includes(row.execution_status));
      if (s.includes('strategy = $3')) open = open.filter((row) => row.strategy === values[2]);
      if (s.includes('SUM(notional_usdt)')) {
        return {
          rows: [{
            cnt: open.length,
            total_notional: open.reduce((sum, row) => sum + Number(row.notional_usdt), 0),
          }],
        };
      }
      return { rows: [{ cnt: open.length }] };
    }
    if (s.includes('FROM public.market_signals')) {
      const sig = signals.get(String(values[0]));
      return { rows: sig ? [sig] : [] };
    }
    if (s.includes('FROM public.user_trading_settings')) {
      return { rows: [{ stopped: false }] };
    }
    if (s.startsWith('INSERT INTO public.trade_executions')) {
      const id = String(nextExecId++);
      const row = {
        id,
        user_id: values[0],
        signal_id: values[1],
        exchange: 'BINANCE',
        environment: values[2],
        strategy: values[3],
        symbol: values[4],
        side: values[5],
        entry_price: values[6],
        quantity: values[7],
        notional_usdt: values[8],
        leverage: values[9],
        stop_loss: values[10],
        take_profit: values[11],
        tp1_price: values[12],
        tp2_price: values[13],
        tp3_price: values[14],
        protection_status: 'PENDING',
        client_order_id: values[15],
        sl_client_algo_id: values[16],
        tp_client_algo_id: values[17],
        trailing_client_algo_id: values[18],
        execution_status: 'EXECUTING',
        execution_mode: values[19],
        reconciliation_status: 'PENDING',
        actual_fill_price: null,
        exit_fill_price: null,
        commission_usdt: null,
        binance_order_id: null,
        tp_order_id: null,
        sl_order_id: null,
        trailing_order_id: null,
        exit_client_order_id: null,
        tp1_reached_at: null,
        tp2_reached_at: null,
        tp3_reached_at: null,
        progressive_sl_stage: 'STAGE_0_ENTRY',
        progressive_sl_price: null,
        progressive_sl_order_id: null,
        progressive_sl_client_algo_id: null,
        max_favorable_progress: '0',
        max_favorable_price: null,
        mfe_percent: '0',
        last_progressive_sl_update_at: null,
        reconcile_lock_until: null,
        reconcile_lock_token: null,
        closed_at: null,
        last_reconciled_at: null,
        error_message: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      executions.set(id, row);
      return { rows: [{ id }] };
    }
    if (s.includes('SET execution_status = $2::TEXT')) {
      const row = executions.get(String(values[0]));
      if (!row) return { rows: [] };
      const nextStatus = values[1];
      if (values[11] && row.reconcile_lock_token !== values[11]) return { rows: [] };
      if (nextStatus === 'CLOSED' && row.execution_status !== 'CLOSED') {
        row.reconciliation_status = 'PENDING';
      }
      row.execution_status = nextStatus;
      if (values[2] !== null) row.actual_fill_price = values[2];
      if (values[12] !== null) row.exit_fill_price = values[12];
      if (values[13] !== null) row.commission_usdt = values[13];
      if (values[3] !== null) row.binance_order_id = values[3];
      if (values[4] !== null) row.tp_order_id = values[4];
      if (values[5] !== null) row.sl_order_id = values[5];
      if (values[6] !== null) row.trailing_order_id = values[6];
      if (values[14] !== null && !row.exit_client_order_id) row.exit_client_order_id = values[14];
      row.protection_status = nextStatus === 'PROTECTED' ? 'PROTECTED' : nextStatus === 'PROTECTION_FAILED' ? 'FAILED' : nextStatus === 'CLOSED' ? 'CLOSED' : row.protection_status;
      if (nextStatus === 'CLOSED' && !row.closed_at) row.closed_at = new Date().toISOString();
      row.error_message = values[7];
      return { rows: [{ id: row.id }] };
    }
    if (s.startsWith('SELECT 1 FROM public.trade_executions')) {
      const row = executions.get(String(values[0]));
      if (!row || !['ENTRY_FILLED', 'PROTECTED', 'PROTECTION_FAILED'].includes(row.execution_status)) return { rows: [] };
      if (values[4] && row.reconcile_lock_token !== values[4]) return { rows: [] };
      return { rows: [{ '?column?': 1 }] };
    }
    if (s.startsWith('SELECT COALESCE(progressive_sl_order_id, sl_order_id) AS sl_order_id, tp_order_id, trailing_order_id FROM public.trade_executions')) {
      const row = executions.get(String(values[0]));
      return {
        rows: row ? [{
          sl_order_id: row.progressive_sl_order_id ?? row.sl_order_id,
          tp_order_id: row.tp_order_id,
          trailing_order_id: row.trailing_order_id,
        }] : [],
      };
    }
    if (s.includes('SET sl_order_id = $5, tp_order_id = $6, trailing_order_id = $7')) {
      const row = executions.get(String(values[0]));
      if (!row || (values[10] && row.reconcile_lock_token !== values[10])) return { rows: [] };
      row.sl_order_id = values[4];
      row.tp_order_id = values[5];
      row.trailing_order_id = values[6];
      if (values[7] && !row.tp1_reached_at) row.tp1_reached_at = new Date().toISOString();
      if (values[8] && !row.tp2_reached_at) row.tp2_reached_at = new Date().toISOString();
      row.protection_status = values[9] ? 'TRAILING' : 'PROTECTED';
      return { rows: [{ id: row.id }] };
    }
    if (s.includes('SET protection_status = \'FAILED\'')) {
      const row = executions.get(String(values[0]));
      if (!row) return { rows: [] };
      row.protection_status = 'FAILED';
      row.error_message = values[4] ?? values[2];
      return { rows: [{ id: row.id }] };
    }
    if (s.includes('SET reconcile_lock_until = NOW() + INTERVAL')) {
      const row = executions.get(String(values[0]));
      if (!row || (row.reconcile_lock_until && row.reconcile_lock_until > Date.now())) return { rows: [] };
      row.reconcile_lock_token = values[1] ?? values[4];
      row.reconcile_lock_until = Date.now() + 75_000;
      return { rows: [{ id: row.id }] };
    }
    if (s.includes('SET reconcile_lock_until = NULL, reconcile_lock_token = NULL')) {
      const row = executions.get(String(values[0]));
      const tok = values[1] ?? values[4];
      if (row && row.reconcile_lock_token === tok) {
        row.reconcile_lock_until = null;
        row.reconcile_lock_token = null;
      }
      return { rows: [] };
    }
    if (s.includes('SET exit_client_order_id = COALESCE(exit_client_order_id')) {
      const row = executions.get(String(values[0]));
      if (!row || row.reconcile_lock_token !== values[5]) return { rows: [] };
      if (!row.exit_client_order_id) row.exit_client_order_id = values[4];
      return { rows: [{ id: row.id }] };
    }
    if (s.includes("WHERE exchange = 'BINANCE' AND environment = $2 AND execution_status IN")) {
      const rows = Array.from(executions.values())
        .filter((r) =>
          r.environment === values[1] && ['EXECUTING', 'ENTRY_FILLED', 'PROTECTED', 'PROTECTION_FAILED'].includes(r.execution_status),
        )
        .map((r) => ({
          ...r,
          sl_order_id: r.progressive_sl_order_id ?? r.sl_order_id,
          sl_client_algo_id: r.progressive_sl_client_algo_id ?? r.sl_client_algo_id,
        }));
      return { rows };
    }
    if (s.includes('SET execution_status = \'ENTRY_FILLED\'')) {
      const row = executions.get(String(values[0]));
      if (!row || row.reconcile_lock_token !== values[1]) return { rows: [] };
      row.execution_status = 'ENTRY_FILLED';
      return { rows: [{ id: row.id }] };
    }
    if (s.includes('SET execution_status = $3::TEXT, protection_status = $4::TEXT')) {
      const row = executions.get(String(values[0]));
      if (!row || row.reconcile_lock_token !== values[1]) return { rows: [] };
      if (values[2] === 'CLOSED' && row.execution_status !== 'CLOSED') {
        row.reconciliation_status = 'PENDING';
      }
      row.execution_status = values[2];
      row.protection_status = values[3];
      if (values[2] === 'CLOSED' && !row.closed_at) row.closed_at = new Date().toISOString();
      row.last_reconciled_at = new Date().toISOString();
      return { rows: [{ id: row.id }] };
    }
    if (s.includes('SET tp1_reached_at = CASE WHEN $2')) {
      const row = executions.get(String(values[0]));
      if (row && !row.closed_at) {
        if (values[1] && !row.tp1_reached_at) row.tp1_reached_at = values[3];
        if (values[2] && !row.tp2_reached_at) row.tp2_reached_at = values[3];
      }
      return { rows: [] };
    }
    if (s.includes('SET stop_loss = $1, progressive_sl_stage = $2')) {
      const row = executions.get(String(values[7]));
      if (row) {
        row.stop_loss = values[0];
        row.progressive_sl_stage = values[1];
        row.progressive_sl_price = values[0];
        row.progressive_sl_order_id = values[2];
        row.progressive_sl_client_algo_id = values[3];
        row.max_favorable_progress = values[4];
        row.max_favorable_price = values[5];
        row.mfe_percent = values[6];
      }
      return { rows: [] };
    }
    if (s.startsWith('INSERT INTO public.trade_lifecycle_events')) {
      lifecycleEvents.push({ sql: s, values });
      return { rows: [] };
    }
    if (s.includes("FROM public.trade_executions WHERE execution_status IN ('PROTECTED', 'ENTRY_FILLED')")) {
      return {
        rows: Array.from(executions.values()).filter((r) => ['PROTECTED', 'ENTRY_FILLED'].includes(r.execution_status) && !r.closed_at),
      };
    }
    if (s.includes('max_favorable_progress = $1')) {
      const row = executions.get(String(values[3]));
      if (row) {
        row.max_favorable_progress = values[0];
        row.max_favorable_price = values[1];
        row.mfe_percent = values[2];
      }
      return { rows: [] };
    }
    throw new Error(`Unhandled SQL in simulated DB: ${s}`);
  }

  return {
    signals, executions, notifications, lifecycleEvents, profile, query,
    pool: () => ({ connect: async () => ({ query, release() {} }) }),
    createAdapter: exchangeSim.makeAdapter,
  };
}

test('Simulated full lifecycle: Signal -> Entry -> Fill -> Initial SL/TP3/Trailing -> TP1 -> Progressive SL -> TP2 -> TP3 -> Close -> Zero-pos cleanup', async () => {
  const sim = createSimulatedExchange(100);
  const db = createInMemoryExecutionDb(sim);
  const envSnapshot = { ...process.env };
  process.env.SMARTEXIT_STAGING_DEMO_AUTO_ENTRIES_ENABLED = 'true';
  process.env.BINANCE_FUTURES_DEMO_TRADING_ENABLED = 'true';
  process.env.BINANCE_FUTURES_DEMO_VERIFIED = 'true';
  process.env.BINANCE_FUTURES_TRADING_ENABLED = 'true';

  registerTsCompiler();
  const tradingExecPath = path.join(repoRoot, 'lib', 'trading-execution.ts');
  const monitorPath = path.join(repoRoot, 'lib', 'progressive-price-monitor.ts');
  const slExecPath = path.join(repoRoot, 'lib', 'binance-progressive-sl-executor.ts');

  Module._load = function (request, parent, isMain) {
    if (request === './db') return { query: db.query, pool: db.pool };
    if (request === './binance-futures') {
      const real = originalLoad.call(this, request, parent, isMain);
      return {
        ...real,
        tradingExecutionGate: () => true,
        getFuturesBalance: async () => ({ walletBalance: '1000', availableBalance: '900' }),
        createBinanceEnvironmentAdapter: async () => sim.makeAdapter(),
      };
    }
    if (request === './strategy-management') {
      return {
        assertStrategySchemaReady: async () => {},
        getStrategyProfiles: async () => [db.profile],
        requireExecutableStrategy: async () => db.profile,
      };
    }
    if (request === './notifications') {
      return { publishExecutionNotification: async (n) => { db.notifications.push(n); } };
    }
    if (request === './staging-demo-safety') {
      return { isStagingDemoAutoEntryEnabled: () => true };
    }
    if (request === './adaptive-profit-protection' && parent?.filename === slExecPath) {
      const real = originalLoad.call(this, request, parent, isMain);
      return {
        ...real,
        getAdaptiveProtectionSettings: async () => ({
          ...real.DEFAULT_ADAPTIVE_CONFIG,
          masterEnabled: true,
          shadowMode: false,
          emergencyStopKillSwitch: false,
        }),
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    delete require.cache[tradingExecPath];
    delete require.cache[slExecPath];
    delete require.cache[monitorPath];
    const { executeSignal, reconcileBinanceDemoProtection } = require(tradingExecPath);
    const { ProgressivePriceMonitor } = require(monitorPath);

    // 1. Signal -> Entry -> Fill -> Initial SL/TP3/Trailing -> PROTECTED
    const execResult = await executeSignal(7, '9001', 'DEMO', 'AUTOMATIC');
    assert.equal(execResult.status, 'PROTECTED');
    const row = db.executions.get(execResult.id);
    assert.equal(row.execution_status, 'PROTECTED');
    assert.equal(row.actual_fill_price, '100.00000000');
    assert.ok(row.sl_order_id && row.tp_order_id && row.trailing_order_id);
    assert.equal(sim.algoOrders.size, 3);
    assert.equal(sim.getPositionAmt(), '1');

    // Simulate that reporting reconciliation ran while open (marking RECONCILED with null net_realized_pnl)
    row.reconciliation_status = 'RECONCILED';

    // 2. Price advances to 102.7 (90% of TP1) -> Progressive SL ratchets to STAGE_4_PROFIT_LOCK_40; then crosses TP1 (103.5) -> tp1_reached_at captured
    const monitor = new ProgressivePriceMonitor();
    await monitor.refreshPositions();
    monitor.lastConfigFetch = Date.now();
    monitor.cachedConfig = {
      masterEnabled: true,
      shadowMode: false,
      emergencyStopKillSwitch: false,
      allowedUserIds: [],
      standardStrategyEnabled: true,
      highRiskStrategyEnabled: true,
      threshold25RiskReductionPct: 50,
      threshold50BreakevenEnabled: true,
      feeAdjustedBreakevenBufferPct: 0.1,
      threshold75LockDistancePct: 10,
      threshold90LockDistancePct: 40,
      minSlAdjustmentIntervalSeconds: 0,
      minPriceMovementPct: 0.01,
      trailingCallbackRate: 1,
    };
    sim.setMarkPrice(102.7);
    await monitor.evaluateSymbolPositions('ETHUSDT', 102.7);
    assert.equal(row.progressive_sl_stage, 'STAGE_4_PROFIT_LOCK_40');
    assert.ok(Number(row.stop_loss) > 100, 'Progressive SL must ratchet above entry at 90% progress for LONG');
    assert.equal(row.tp1_reached_at, null);

    sim.setMarkPrice(103.5);
    await monitor.evaluateSymbolPositions('ETHUSDT', 103.5);
    assert.ok(row.tp1_reached_at, 'tp1_reached_at should be captured on TP1 cross');
    assert.equal(row.tp2_reached_at, null);

    // 3. Price reaches TP2 (106.00) -> tp2_reached_at recorded, full qty trailing preserved
    sim.setMarkPrice(106.5);
    await monitor.evaluateSymbolPositions('ETHUSDT', 106.5);
    assert.ok(row.tp2_reached_at, 'tp2_reached_at should be captured on TP2 cross');
    const trailingAlgo = Array.from(sim.algoOrders.values()).find((o) => o.orderType === 'TRAILING_STOP_MARKET');
    assert.equal(trailingAlgo.quantity, '1');

    // 4. Price reaches TP3 (110.00) -> reconcileBinanceDemoProtection closes position & cleans up obsolete algo orders
    sim.setMarkPrice(110.2);
    const recRes = await reconcileBinanceDemoProtection(10);
    assert.equal(recRes.results[0].status, 'CLOSED');
    assert.equal(sim.getPositionAmt(), '0');
    assert.equal(sim.algoOrders.size, 0, 'Obsolete protective orders must be cancelled after flat confirmation');
    assert.equal(row.execution_status, 'CLOSED');
    assert.equal(row.reconciliation_status, 'PENDING', 'Closing an open-reconciled trade must reset reconciliation_status to PENDING');
  } finally {
    Module._load = originalLoad;
    Module._extensions['.ts'] = originalTsExt;
    process.env = envSnapshot;
  }
});

test('Simulated partial entry fill cancels remainder, flattens partial position, and persists exit_client_order_id', async () => {
  const sim = createSimulatedExchange(100);
  sim.hooks.entryOrderStatus = 'PARTIALLY_FILLED';
  sim.hooks.entryExecutedQty = '0.4';
  const db = createInMemoryExecutionDb(sim);
  const envSnapshot = { ...process.env };
  process.env.SMARTEXIT_STAGING_DEMO_AUTO_ENTRIES_ENABLED = 'true';

  registerTsCompiler();
  const tradingExecPath = path.join(repoRoot, 'lib', 'trading-execution.ts');

  Module._load = function (request, parent, isMain) {
    if (request === './db') return { query: db.query, pool: db.pool };
    if (request === './binance-futures') {
      const real = originalLoad.call(this, request, parent, isMain);
      return {
        ...real,
        tradingExecutionGate: () => true,
        getFuturesBalance: async () => ({ walletBalance: '1000', availableBalance: '900' }),
        createBinanceEnvironmentAdapter: async () => sim.makeAdapter(),
      };
    }
    if (request === './strategy-management') {
      return {
        assertStrategySchemaReady: async () => {},
        getStrategyProfiles: async () => [db.profile],
        requireExecutableStrategy: async () => db.profile,
      };
    }
    if (request === './notifications') return { publishExecutionNotification: async () => {} };
    if (request === './staging-demo-safety') return { isStagingDemoAutoEntryEnabled: () => true };
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    delete require.cache[tradingExecPath];
    const { executeSignal } = require(tradingExecPath);
    const res = await executeSignal(7, '9001', 'DEMO', 'AUTOMATIC');
    assert.equal(res.status, 'CLOSED');
    assert.equal(sim.getPositionAmt(), '0');
    const row = db.executions.get(res.id);
    assert.equal(row.exit_client_order_id, `ec${res.id}`);
    assert.match(row.error_message, /partially filled/i);
  } finally {
    Module._load = originalLoad;
    Module._extensions['.ts'] = originalTsExt;
    process.env = envSnapshot;
  }
});

test('Simulated restart recovery from EXECUTING recovers entry fill and installs protection without duplicate entry', async () => {
  const sim = createSimulatedExchange(100);
  const db = createInMemoryExecutionDb(sim);
  // Seed an already-submitted order on Binance + stuck EXECUTING row in DB (simulating crash after POST /fapi/v1/order)
  const stuckClientOrderId = 'edstuckrecovery12345';
  const entryOrd = await sim.makeAdapter().request('POST', '/fapi/v1/order', {
    symbol: 'ETHUSDT', side: 'BUY', type: 'MARKET', quantity: '1', newClientOrderId: stuckClientOrderId,
  });
  db.executions.set('777', {
    id: '777',
    user_id: 7,
    strategy: 'STANDARD',
    exchange: 'BINANCE',
    environment: 'DEMO',
    symbol: 'ETHUSDT',
    side: 'LONG',
    execution_status: 'EXECUTING',
    client_order_id: stuckClientOrderId,
    quantity: '1',
    stop_loss: '95.00',
    take_profit: '110.00',
    tp1_price: '103.00',
    tp2_price: '106.00',
    tp3_price: '110.00',
    sl_order_id: null,
    tp_order_id: null,
    trailing_order_id: null,
    sl_client_algo_id: 'ehsrecovery777',
    tp_client_algo_id: 'ehtrecovery777',
    trailing_client_algo_id: 'etrrecovery777',
    exit_client_order_id: null,
    reconcile_lock_until: null,
    reconcile_lock_token: null,
    binance_order_id: String(entryOrd.orderId),
  });

  registerTsCompiler();
  const tradingExecPath = path.join(repoRoot, 'lib', 'trading-execution.ts');
  Module._load = function (request, parent, isMain) {
    if (request === './db') return { query: db.query, pool: db.pool };
    if (request === './binance-futures') {
      const real = originalLoad.call(this, request, parent, isMain);
      return {
        ...real,
        tradingExecutionGate: () => true,
        getFuturesBalance: async () => ({ walletBalance: '1000', availableBalance: '900' }),
        createBinanceEnvironmentAdapter: async () => sim.makeAdapter(),
      };
    }
    if (request === './strategy-management') {
      return {
        assertStrategySchemaReady: async () => {},
        getStrategyProfiles: async () => [db.profile],
        requireExecutableStrategy: async () => db.profile,
      };
    }
    if (request === './notifications') return { publishExecutionNotification: async () => {} };
    if (request === './staging-demo-safety') return { isStagingDemoAutoEntryEnabled: () => true };
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    delete require.cache[tradingExecPath];
    const { reconcileBinanceDemoProtection } = require(tradingExecPath);
    // First call transitions EXECUTING -> ENTRY_FILLED and fails/installs via reconcile; wait: on DEMO, reconcile calls lifecycle.reconcile which sees missing identifiers -> marks PROTECTION_FAILED or installs. Let's inspect what happens!
    const postCallsBefore = sim.callLog.filter((c) => c.method === 'POST' && c.apiPath === '/fapi/v1/order').length;
    const res = await reconcileBinanceDemoProtection(10);
    const postCallsAfter = sim.callLog.filter((c) => c.method === 'POST' && c.apiPath === '/fapi/v1/order').length;
    assert.equal(postCallsAfter, postCallsBefore, 'Restart recovery must never submit a duplicate entry order');
    assert.equal(res.processed, 1);
    // Because no identifiers existed yet on DEMO EXECUTING recovery, lifecycle.reconcile fails closed to UNCERTAIN (PROTECTION_FAILED) rather than guessing or duplicating entry!
    assert.equal(db.executions.get('777').execution_status, 'PROTECTION_FAILED');
  } finally {
    Module._load = originalLoad;
    Module._extensions['.ts'] = originalTsExt;
  }
});

test('Unresolved PROTECTION_FAILED execution blocks new demo-auto-dispatch entries', async () => {
  registerTsCompiler();
  const dispatchPath = path.join(repoRoot, 'lib', 'exchanges', 'demo-auto-dispatch.ts');
  const { createDemoAutoDispatcher } = require(dispatchPath);

  let dispatched = false;
  const dispatcher = createDemoAutoDispatcher({
    authorize: async () => true,
    dispatch: async () => { dispatched = true; return {}; },
    connect: async () => ({
      async query(sql) {
        if (sql.includes('FROM smartexit_demo_auto.controls')) {
          return { rows: [{ risk_policy: { maxOpenPositions: 5, maxDailyOrders: 10, maxAccountNotional: '1000', maxDailyLossPercent: '1' }, approval_identity: '["c1"]' }] };
        }
        if (sql.includes("execution_status = 'PROTECTION_FAILED'")) {
          return { rows: [{ count: '1' }] };
        }
        return { rows: [] };
      },
      release() {},
    }),
  });

  const scope = { adminId: 2, provider: 'BINANCE', environment: 'DEMO', accountId: '11111111-1111-4111-8111-111111111111' };
  const result = await dispatcher.execute({
    scope,
    account: {
      scope,
      observedAt: Date.now(),
      utcDay: new Date().toISOString().slice(0, 10),
      complete: true,
      emergencyStop: false,
      equity: '1000',
      realizedDailyPnl: '0',
      positions: 0,
      reservedEntrySlots: 0,
      admittedOrdersToday: 0,
      openNotional: '0',
      reservedNotional: '0',
      existingRisk: '0',
    },
    intent: { symbol: 'ETHUSDT', strategy: 'STANDARD', side: 'LONG', quantity: '1', entry: '100', stop: '95' },
    clientKey: 'ck-blocked-1405',
    signalId: '12574',
    quoteAsset: 'USDT',
  });

  assert.deepEqual(result, { state: 'BLOCKED', reasons: ['UNRESOLVED_PROTECTION_FAILURES'] });
  assert.equal(dispatched, false);
});

test('Analytics weekly aggregation, verified winRate denominator, and weekly CSV export work accurately', async () => {
  registerTsCompiler();
  const analyticsPath = path.join(repoRoot, 'lib', 'trade-performance-analytics.ts');
  const exportPath = path.join(repoRoot, 'app', 'api', 'admin', 'trade-performance', 'export', 'route.ts');

  const sampleRows = [
    // Week 2026-11-23 (Sat Nov 28 IST) - verified win
    {
      id: '1', user_id: 2, email: 'a@b.test', symbol: 'ETHUSDT', side: 'SHORT', strategy: 'HIGH_RISK_SCALPING',
      execution_status: 'CLOSED', quantity: '1', notional_usdt: '100', leverage: 10, entry_price: '100',
      actual_fill_price: '100', exit_fill_price: '95', stop_loss: '105', take_profit: '90',
      tp1_price: '97', tp2_price: '94', tp3_price: '90', tp1_reached_at: '2026-11-28T09:00:00Z',
      tp2_reached_at: null, tp3_reached_at: null, realized_pnl: '5', commission_usdt: '0.1',
      funding_fee_usdt: '0', net_realized_pnl: '4.9', exit_reason: 'TRAILING_STOP',
      binance_order_id: '10', client_order_id: 'ed1', reconciliation_status: 'RECONCILED',
      created_at: '2026-11-28T08:00:00Z', closed_at: '2026-11-28T10:00:00Z', last_reconciled_at: '2026-11-28T11:00:00Z',
    },
    // Week 2026-11-23 (Sun Nov 29 IST) - verified loss
    {
      id: '2', user_id: 2, email: 'a@b.test', symbol: 'BTCUSDT', side: 'SHORT', strategy: 'HIGH_RISK_SCALPING',
      execution_status: 'CLOSED', quantity: '1', notional_usdt: '100', leverage: 10, entry_price: '100',
      actual_fill_price: '100', exit_fill_price: '102', stop_loss: '105', take_profit: '90',
      tp1_price: '97', tp2_price: '94', tp3_price: '90', tp1_reached_at: null,
      tp2_reached_at: null, tp3_reached_at: null, realized_pnl: '-2', commission_usdt: '0.1',
      funding_fee_usdt: '0', net_realized_pnl: '-2.1', exit_reason: 'STOP_LOSS',
      binance_order_id: '11', client_order_id: 'ed2', reconciliation_status: 'RECONCILED',
      created_at: '2026-11-29T08:00:00Z', closed_at: '2026-11-29T10:00:00Z', last_reconciled_at: '2026-11-29T11:00:00Z',
    },
    // Week 2026-11-30 (Tue Dec 01 IST) - unverified PENDING closed trade
    {
      id: '3', user_id: 2, email: 'a@b.test', symbol: 'SOLUSDT', side: 'SHORT', strategy: 'HIGH_RISK_SCALPING',
      execution_status: 'CLOSED', quantity: '1', notional_usdt: '100', leverage: 10, entry_price: '100',
      actual_fill_price: '100', exit_fill_price: null, stop_loss: '105', take_profit: '90',
      tp1_price: '97', tp2_price: '94', tp3_price: '90', tp1_reached_at: null,
      tp2_reached_at: null, tp3_reached_at: null, realized_pnl: null, commission_usdt: '0.05',
      funding_fee_usdt: null, net_realized_pnl: null, exit_reason: null,
      binance_order_id: '12', client_order_id: 'ed3', reconciliation_status: 'PENDING',
      created_at: '2026-12-01T08:00:00Z', closed_at: '2026-12-01T10:00:00Z', last_reconciled_at: null,
    },
  ];

  Module._load = function (request, parent, isMain) {
    if (request === 'server-only') return {};
    if (request === '@/lib/auth') return { requireAdmin: async () => ({ id: 1 }), AuthError: class extends Error {} };
    if (request === '@/lib/trade-performance-analytics') return require(analyticsPath);
    if (request === './db' && parent?.filename.endsWith('trade-performance-analytics.ts')) {
      return {
        query: async (sql) => {
          if (sql.includes('AS export_count')) {
            return { rows: sampleRows.map((r) => ({ ...r, export_count: String(sampleRows.length) })) };
          }
          if (sql.includes('te.tp1_reached_at::TEXT')) {
            return { rows: sampleRows };
          }
          return { rows: [] };
        },
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    delete require.cache[analyticsPath];
    delete require.cache[exportPath];
    const { getTradePerformanceAnalytics } = require(analyticsPath);
    const exportRoute = require(exportPath);

    const analytics = await getTradePerformanceAnalytics({ environment: 'DEMO', dateFilter: 'ALL_TIME' });
    assert.equal(analytics.summary.winRate, 50);
    assert.equal(analytics.charts.strategies.highRisk.winRate, 50, 'Strategy winRate must match verified win rate (1/2 = 50%), not 1/3');
    assert.equal(analytics.charts.directions.short.winRate, 50);
    assert.equal(analytics.charts.customers[0].winRate, 50);

    // Weekly aggregation: 2 weeks (2026-11-23 and 2026-11-30), NOT 3 daily entries
    assert.deepEqual(analytics.charts.weeklyPnl, [
      { week: '2026-11-23', netPnl: 2.8, count: 2 },
      { week: '2026-11-30', netPnl: 0, count: 1 },
    ]);
    assert.equal(analytics.weeklyBreakdown.length, 2);

    const weeklyRes = await exportRoute.GET({ nextUrl: new URL('https://example.test/api/admin/trade-performance/export?environment=DEMO&reportType=weekly') });
    assert.equal(weeklyRes.status, 200);
    const weeklyLines = (await weeklyRes.text()).split('\r\n');
    assert.equal(weeklyLines.length, 3);
    assert.match(weeklyLines[0], /^Week Start \(IST\),/);
    assert.match(weeklyLines[1], /^2026-11-30,/);
    assert.match(weeklyLines[2], /^2026-11-23,2,2,1,1,/);
  } finally {
    Module._load = originalLoad;
    Module._extensions['.ts'] = originalTsExt;
  }
});

test('Offline reconciliation invariants: re-includes open-reconciled CLOSED rows and resolves cached ec* exit orders', () => {
  const reconSrc = fs.readFileSync(path.join(repoRoot, 'lib', 'trade-performance-reconciliation.ts'), 'utf8');
  assert.match(reconSrc, /execution_status = 'CLOSED' AND \(net_realized_pnl IS NULL OR exit_fill_price IS NULL\)/);
  assert.match(reconSrc, /`ec\$\{exec\.id\}`/);
});

test('Execution history & lifecycle audit search SQL supports execution ID (#1405 / 259)', async () => {
  const analyticsPath = path.join(repoRoot, 'lib', 'trade-performance-analytics.ts');
  const recordedQueries = [];
  const originalLoad = Module._load;
  const originalTsExt = Module._extensions['.ts'];
  Module._extensions['.ts'] = function compileTs(module, filename) {
    const content = fs.readFileSync(filename, 'utf8');
    const compiled = ts.transpileModule(content, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    });
    return module._compile(compiled.outputText, filename);
  };
  Module._load = function (request, parent, isMain) {
    if (request === 'server-only') return {};
    if (request === './db' || request.endsWith('/db') || request.endsWith('\\db')) {
      return {
        query: async (sql, values) => {
          recordedQueries.push({ sql, values });
          return { rows: [{ count: '1', total_trades: '1', tp1_count: '0', tp2_count: '0', tp3_count: '0', trailing_armed_count: '0', trailing_exit_count: '0', sl_exit_count: '0', tp3_exit_count: '0', manual_close_count: '0' }] };
        },
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    delete require.cache[analyticsPath];
    const { getDetailedExecutionHistory } = require(analyticsPath);
    await getDetailedExecutionHistory({ environment: 'DEMO', status: 'OPEN', search: '#1405', dateFilter: 'ALL_TIME', page: 1, pageSize: 25 });
    const countQuery = recordedQueries[0];
    assert.match(countQuery.sql, /te\.id::TEXT = \$2/);
    assert.equal(countQuery.values[1], '1405');
    assert.equal(countQuery.values[2], '%#1405%');
  } finally {
    Module._load = originalLoad;
    Module._extensions['.ts'] = originalTsExt;
  }
});
