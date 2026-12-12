export async function register() {
  if (process.env.SMARTEXIT_WORKERS_BUILD === '1') return;
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    if (process.env.VERCEL !== '1' && process.env.DISABLE_SQUARE_WORKER !== 'true' && !process.env.NODE_TEST_CONTEXT) {
      try {
        const { ensureSquareWorkerStarted } = await import('./workers/square-publisher-worker');
        ensureSquareWorkerStarted();
      } catch (error) {
        console.error('Square publisher worker startup skipped due to error:', error);
      }
    }
    if (process.env.VERCEL !== '1' && process.env.DISABLE_AI_AGENT_WORKER !== 'true' && !process.env.NODE_TEST_CONTEXT) {
      try {
        const { ensureAiAgentWorkerStarted } = await import('./workers/ai-agent-worker');
        ensureAiAgentWorkerStarted();
      } catch (error) {
        console.error('AI advisory agent worker startup skipped due to error:', error);
      }
    }
    if (process.env.VERCEL === '1' || process.env.DISABLE_BACKGROUND_SCANNER === 'true') {
      return;
    }
    if (process.env.NEXT_RUNTIME === 'nodejs') {
      try {
        const { startSystemWatchdog } = await import('./lib/system-watchdog');
        startSystemWatchdog();
      } catch (error) {
        console.error('[Instrumentation] System watchdog startup skipped:', error);
      }
    }
    try {
      const { ensureBinanceCooldownHydrated } = await import('./lib/binance-rate-limit-db');
      const cb = await ensureBinanceCooldownHydrated();
      const { startFiveMinuteScheduler, startDemoAutomationLoop, triggerCoordinatedV2Scan } = await import('./lib/scanner-scheduler');
      const { summarizeScannerError } = await import('./lib/scanner-error-summary');
      startFiveMinuteScheduler();
      startDemoAutomationLoop();

      if (cb.state !== 'OPEN') {
        const { getEnabledScannerSymbols } = await import('./lib/scanner-coins');
        const { binanceWsKlineEngine } = await import('./lib/ws-kline-engine');
        const symbols = await getEnabledScannerSymbols().catch(() => []);
        if (symbols.length > 0) {
          binanceWsKlineEngine.start(symbols, '15m');
        }
      }
      if (process.env.DISABLE_STARTUP_SCAN !== 'true') {
        setTimeout(() => {
          void triggerCoordinatedV2Scan({ timeframe: '15m', deliverNotifications: true }).catch((error) => {
            console.error('[Instrumentation] Startup scanner cycle failed:', summarizeScannerError(error));
          });
        }, 8_000);
      }
    } catch (err) {
      console.warn('[Instrumentation] Scanner boot initialization deferred:', err instanceof Error ? err.message : err);
    }
  }
}
