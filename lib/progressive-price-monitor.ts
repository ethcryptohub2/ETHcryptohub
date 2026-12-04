import { query } from './db';
import {
  type ProtectedExecutionRecord,
  executeProgressiveSlUpdate,
  type SlReplacementResult,
} from './binance-progressive-sl-executor';
import {
  evaluateAdaptiveProtection,
  type AdaptiveProtectionConfig,
  type TradeProgressContext,
  getAdaptiveProtectionSettings,
  DEFAULT_ADAPTIVE_CONFIG,
} from './adaptive-profit-protection';
import { hasReachedTarget } from './binance-protection-lifecycle';

export interface MarkPriceEntry {
  price: number;
  timestamp: number;
  source: 'WEBSOCKET' | 'REST_FALLBACK';
}

export interface MonitorHealth {
  state: 'CONNECTED' | 'CONNECTING' | 'RECONNECTING' | 'DISCONNECTED' | 'STOPPED';
  activeSymbols: string[];
  activePositionsCount: number;
  lastMessageAt: number | null;
  lastEvaluationAt: number | null;
  evaluationsTotal: number;
  updatesTotal: number;
  staleCount: number;
  wsReconnects: number;
  restFallbacks: number;
}

const STALE_PRICE_THRESHOLD_MS = 10_000;
const BINANCE_WS_URL = 'wss://fstream.binance.com/ws';
const BINANCE_REST_URL = 'https://fapi.binance.com/fapi/v1/premiumIndex';

export class ProgressivePriceMonitor {
  private ws: WebSocket | null = null;
  private state: 'CONNECTED' | 'CONNECTING' | 'RECONNECTING' | 'DISCONNECTED' | 'STOPPED' = 'STOPPED';
  private symbols: Set<string> = new Set();
  private markPrices: Map<string, MarkPriceEntry> = new Map();
  private positions: Map<string, ProtectedExecutionRecord> = new Map();
  private tickSizes: Map<string, string> = new Map();

  private lastMessageAt: number | null = null;
  private lastEvaluationAt: number | null = null;
  private evaluationsTotal = 0;
  private updatesTotal = 0;
  private wsReconnects = 0;
  private restFallbacks = 0;

  private pollIntervalTimer: NodeJS.Timeout | null = null;
  private restFallbackTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private isEvaluating = false;
  private running = false;

  private cachedConfig: AdaptiveProtectionConfig = DEFAULT_ADAPTIVE_CONFIG;
  private lastConfigFetch = 0;

  constructor() {}

  public async getConfig(): Promise<AdaptiveProtectionConfig> {
    const now = Date.now();
    if (now - this.lastConfigFetch > 10_000) {
      this.cachedConfig = await getAdaptiveProtectionSettings();
      this.lastConfigFetch = now;
    }
    return this.cachedConfig;
  }

  public getHealth(): MonitorHealth {
    const now = Date.now();
    let staleCount = 0;
    for (const [_, entry] of this.markPrices.entries()) {
      if (now - entry.timestamp > STALE_PRICE_THRESHOLD_MS) {
        staleCount++;
      }
    }

    return {
      state: this.state,
      activeSymbols: Array.from(this.symbols),
      activePositionsCount: this.positions.size,
      lastMessageAt: this.lastMessageAt,
      lastEvaluationAt: this.lastEvaluationAt,
      evaluationsTotal: this.evaluationsTotal,
      updatesTotal: this.updatesTotal,
      staleCount,
      wsReconnects: this.wsReconnects,
      restFallbacks: this.restFallbacks,
    };
  }

  /**
   * Refreshes active protected positions directly from the database.
   */
  public async refreshPositions(): Promise<void> {
    try {
      const res = await query<ProtectedExecutionRecord>(`
        SELECT id, user_id, symbol, side, strategy,
               entry_price, actual_fill_price, quantity,
               stop_loss, tp1_price, tp2_price, tp3_price,
               sl_order_id, sl_client_algo_id, tp_order_id, tp_client_algo_id,
               trailing_order_id, trailing_client_algo_id,
               progressive_sl_stage, progressive_sl_price,
               progressive_sl_order_id, progressive_sl_client_algo_id,
               last_progressive_sl_update_at,
               max_favorable_progress, max_favorable_price, mfe_percent,
               tp1_reached_at, tp2_reached_at, tp3_reached_at
          FROM public.trade_executions
         WHERE execution_status IN ('PROTECTED', 'ENTRY_FILLED')
           AND closed_at IS NULL
         ORDER BY id ASC
      `);

      const currentIds = new Set<string>();
      const newSymbols = new Set<string>();

      for (const row of res.rows) {
        const id = String(row.id);
        currentIds.add(id);
        this.positions.set(id, {
          ...row,
          side: row.side?.toUpperCase() === 'SHORT' ? 'SHORT' : 'LONG',
          progressive_sl_stage: row.progressive_sl_stage || 'STAGE_0_ENTRY',
        });
        newSymbols.add(row.symbol.toUpperCase());
      }

      // Remove closed positions
      for (const id of this.positions.keys()) {
        if (!currentIds.has(id)) {
          this.positions.delete(id);
        }
      }

      // Check if symbols changed
      const symbolsChanged =
        newSymbols.size !== this.symbols.size ||
        Array.from(newSymbols).some((s) => !this.symbols.has(s));

      if (symbolsChanged) {
        const prevSymbols = Array.from(this.symbols);
        this.symbols = newSymbols;
        await this.syncSubscriptions(prevSymbols, Array.from(newSymbols));
      }
    } catch (err) {
      console.warn('[ProgressiveMonitor] Failed to refresh positions from DB:', err);
    }
  }

  /**
   * Starts the real-time monitoring engine.
   */
  public async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    await this.refreshPositions();
    await this.connectWs();

    // Start background fallback and refresh timers
    this.pollIntervalTimer = setInterval(async () => {
      await this.refreshPositions();
    }, 15_000);

    this.restFallbackTimer = setInterval(async () => {
      await this.checkStalePricesAndFallback();
    }, 5_000);
  }

  /**
   * Stops the monitoring engine cleanly.
   */
  public async stop(): Promise<void> {
    this.running = false;
    this.state = 'STOPPED';

    if (this.pollIntervalTimer) clearInterval(this.pollIntervalTimer);
    if (this.restFallbackTimer) clearInterval(this.restFallbackTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);

    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // cleanup
      }
      this.ws = null;
    }
  }

  /**
   * Establishes WebSocket connection to Binance Futures.
   */
  private async connectWs(): Promise<void> {
    if (!this.running) return;
    if (typeof WebSocket === 'undefined') {
      console.warn('[ProgressiveMonitor] Global WebSocket not available; operating in REST-only mode.');
      this.state = 'DISCONNECTED';
      return;
    }

    try {
      this.state = 'CONNECTING';
      const ws = new WebSocket(BINANCE_WS_URL);
      this.ws = ws;

      ws.onopen = () => {
        this.state = 'CONNECTED';
        this.lastMessageAt = Date.now();
        console.log(`[ProgressiveMonitor] WebSocket connected to Binance Futures (${this.symbols.size} symbols).`);

        if (this.symbols.size > 0) {
          const streams = Array.from(this.symbols).map((s) => `${s.toLowerCase()}@markPrice@1s`);
          const msg = JSON.stringify({
            method: 'SUBSCRIBE',
            params: streams,
            id: Date.now(),
          });
          ws.send(msg);
        }
      };

      ws.onmessage = (event) => {
        this.lastMessageAt = Date.now();
        try {
          const data = JSON.parse(typeof event.data === 'string' ? event.data : event.data.toString());
          this.handleWsMessage(data);
        } catch (err) {
          // ignore malformed message
        }
      };

      ws.onerror = (err) => {
        console.warn('[ProgressiveMonitor] WebSocket error:', err instanceof ErrorEvent ? err.message : err);
      };

      ws.onclose = () => {
        console.warn('[ProgressiveMonitor] WebSocket closed. Scheduling reconnect...');
        this.state = 'RECONNECTING';
        this.ws = null;
        this.wsReconnects++;
        if (this.running) {
          this.reconnectTimer = setTimeout(() => {
            this.connectWs();
          }, 3_000);
        }
      };
    } catch (err) {
      console.error('[ProgressiveMonitor] Failed to instantiate WebSocket:', err);
      this.state = 'DISCONNECTED';
    }
  }

  /**
   * Synchronizes dynamic symbol subscriptions on open WebSocket.
   */
  private async syncSubscriptions(oldSymbols: string[], newSymbols: string[]): Promise<void> {
    if (!this.ws || this.ws.readyState !== 1) return; // 1 = OPEN

    const toUnsub = oldSymbols.filter((s) => !newSymbols.includes(s));
    const toSub = newSymbols.filter((s) => !oldSymbols.includes(s));

    if (toUnsub.length > 0) {
      this.ws.send(
        JSON.stringify({
          method: 'UNSUBSCRIBE',
          params: toUnsub.map((s) => `${s.toLowerCase()}@markPrice@1s`),
          id: Date.now(),
        }),
      );
    }

    if (toSub.length > 0) {
      this.ws.send(
        JSON.stringify({
          method: 'SUBSCRIBE',
          params: toSub.map((s) => `${s.toLowerCase()}@markPrice@1s`),
          id: Date.now() + 1,
        }),
      );
    }
  }

  /**
   * Processes incoming mark price message from WebSocket.
   */
  private handleWsMessage(payload: unknown): void {
    if (!payload || typeof payload !== 'object') return;
    const envelope = payload as Record<string, unknown>;
    const candidate = envelope.data ?? envelope;
    if (!candidate || typeof candidate !== 'object') return;
    const item = candidate as Record<string, unknown>;
    if (item.e === 'markPriceUpdate' && item.s && item.p) {
      const symbol = String(item.s).toUpperCase();
      const markPrice = Number(item.p);
      if (Number.isFinite(markPrice) && markPrice > 0) {
        this.markPrices.set(symbol, {
          price: markPrice,
          timestamp: Date.now(),
          source: 'WEBSOCKET',
        });

        // Trigger decoupled evaluation for matching positions
        this.evaluateSymbolPositions(symbol, markPrice);
      }
    }
  }

  /**
   * Evaluates protection for all open positions of a specific symbol.
   */
  public async evaluateSymbolPositions(symbol: string, markPrice: number): Promise<void> {
    if (this.isEvaluating) return;
    const matching: ProtectedExecutionRecord[] = [];
    for (const pos of this.positions.values()) {
      if (pos.symbol.toUpperCase() === symbol.toUpperCase()) {
        matching.push(pos);
      }
    }
    if (matching.length === 0) return;

    this.isEvaluating = true;
    try {
      const config = await this.getConfig();
      const now = new Date();

      for (const pos of matching) {
        const tickSize = this.tickSizes.get(symbol) || '0.0001';
        const ctx: TradeProgressContext = {
          executionId: pos.id,
          userId: pos.user_id,
          symbol: pos.symbol,
          side: pos.side,
          strategy: pos.strategy,
          actualEntryPrice: Number(pos.actual_fill_price || pos.entry_price),
          tp1Price: Number(pos.tp1_price),
          tp2Price: Number(pos.tp2_price),
          tp3Price: Number(pos.tp3_price),
          originalStopLoss: Number(pos.stop_loss),
          currentStopLoss: Number(pos.progressive_sl_price || pos.stop_loss),
          currentMarkPrice: markPrice,
          tickSize,
          maxFavorableProgress: Number(pos.max_favorable_progress ?? 0),
          maxFavorablePrice: pos.max_favorable_price ? Number(pos.max_favorable_price) : null,
          currentStage: pos.progressive_sl_stage,
          lastSlUpdateAt: pos.last_progressive_sl_update_at,
          tp1Reached: Boolean(pos.tp1_reached_at),
          tp2Reached: Boolean(pos.tp2_reached_at),
          tp3Reached: Boolean(pos.tp3_reached_at),
        };

        const result = evaluateAdaptiveProtection(ctx, config, now);
        this.evaluationsTotal++;
        this.lastEvaluationAt = Date.now();

        // Persist TP1/TP2 milestone timestamps on first real-time cross so fast reversals between cron polls are captured
        const tp1Num = Number(pos.tp1_price);
        const tp2Num = Number(pos.tp2_price);
        const newlyReachedTp1 = !pos.tp1_reached_at && Number.isFinite(tp1Num) && tp1Num > 0 &&
          hasReachedTarget(pos.side, String(markPrice), String(tp1Num));
        const newlyReachedTp2 = !pos.tp2_reached_at && Number.isFinite(tp2Num) && tp2Num > 0 &&
          hasReachedTarget(pos.side, String(markPrice), String(tp2Num));
        if (newlyReachedTp1 || newlyReachedTp2) {
          const reachedAtIso = now.toISOString();
          try {
            await query(
              `UPDATE public.trade_executions
                  SET tp1_reached_at = CASE WHEN $2 THEN COALESCE(tp1_reached_at, $4::timestamptz) ELSE tp1_reached_at END,
                      tp2_reached_at = CASE WHEN $3 THEN COALESCE(tp2_reached_at, $4::timestamptz) ELSE tp2_reached_at END,
                      updated_at = NOW()
                WHERE id = $1 AND closed_at IS NULL`,
              [pos.id, newlyReachedTp1, newlyReachedTp2, reachedAtIso],
            );
            if (newlyReachedTp1) pos.tp1_reached_at = reachedAtIso;
            if (newlyReachedTp2) pos.tp2_reached_at = reachedAtIso;
          } catch (milestoneErr) {
            console.warn(`[ProgressiveMonitor] Failed to persist TP milestone for ${pos.symbol}:`, milestoneErr);
          }
        }

        // Update in-memory MFE
        if (result.effectiveMaxProgress > (Number(pos.max_favorable_progress) || 0)) {
          pos.max_favorable_progress = result.effectiveMaxProgress;
          pos.max_favorable_price = result.mfePrice;
          pos.mfe_percent = result.mfePercent;
        }

        // Execute SL update if condition met
        if (result.shouldUpdateStop) {
          const updateRes: SlReplacementResult = await executeProgressiveSlUpdate(
            pos,
            result,
            markPrice,
            config,
          );
          if (updateRes.status === 'UPDATED') {
            this.updatesTotal++;
            pos.progressive_sl_stage = result.stage;
            pos.progressive_sl_price = result.quantizedStopPrice;
            pos.stop_loss = result.quantizedStopPrice;
            pos.last_progressive_sl_update_at = now.toISOString();
          }
        }
      }
    } catch (err) {
      console.warn(`[ProgressiveMonitor] Error evaluating positions for ${symbol}:`, err);
    } finally {
      this.isEvaluating = false;
    }
  }

  /**
   * Fallback: checks for stale prices or REST polling when WebSocket is absent.
   */
  public async checkStalePricesAndFallback(): Promise<void> {
    if (this.symbols.size === 0) return;
    const now = Date.now();
    const staleSymbols: string[] = [];

    for (const sym of this.symbols) {
      const entry = this.markPrices.get(sym);
      if (!entry || now - entry.timestamp > STALE_PRICE_THRESHOLD_MS) {
        staleSymbols.push(sym);
      }
    }

    if (staleSymbols.length === 0) return;

    this.restFallbacks++;
    try {
      // Single batch request to /fapi/v1/premiumIndex
      const resp = await fetch(BINANCE_REST_URL, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(4000),
      });

      if (!resp.ok) {
        console.warn(`[ProgressiveMonitor] Binance REST premiumIndex returned status ${resp.status}`);
        return;
      }

      const rows: unknown = await resp.json();
      if (!Array.isArray(rows)) return;

      for (const candidate of rows) {
        if (!candidate || typeof candidate !== 'object') continue;
        const row = candidate as Record<string, unknown>;
        const symbol = String(row.symbol).toUpperCase();
        if (this.symbols.has(symbol)) {
          const markPrice = Number(row.markPrice);
          if (Number.isFinite(markPrice) && markPrice > 0) {
            this.markPrices.set(symbol, {
              price: markPrice,
              timestamp: Date.now(),
              source: 'REST_FALLBACK',
            });
            await this.evaluateSymbolPositions(symbol, markPrice);
          }
        }
      }
    } catch (err) {
      console.warn('[ProgressiveMonitor] Controlled REST fallback failed:', err instanceof Error ? err.message : err);
    }
  }

  /**
   * Helper to manually evaluate all active positions (used during worker business ticks).
   */
  public async evaluateAllPositions(triggerSource = 'MANUAL'): Promise<{
    evaluated: number;
    updated: number;
  }> {
    await this.refreshPositions();
    await this.checkStalePricesAndFallback();

    let updated = 0;
    const count = this.positions.size;

    for (const [_, pos] of this.positions.entries()) {
      const priceEntry = this.markPrices.get(pos.symbol.toUpperCase());
      if (priceEntry && priceEntry.price > 0) {
        const prevUpdates = this.updatesTotal;
        await this.evaluateSymbolPositions(pos.symbol, priceEntry.price);
        if (this.updatesTotal > prevUpdates) {
          updated++;
        }
      }
    }

    return { evaluated: count, updated };
  }
}

// Global Singleton Instance
export const progressivePriceMonitor = new ProgressivePriceMonitor();
