'use client';

import { useState, type ReactNode } from 'react';

type Permissions = {
  consented: boolean; manual: boolean; automatic: boolean;
  standard: boolean; highRisk: boolean; paused: boolean;
  savedMode?: 'CONFIRM' | 'AUTOMATIC';
};
type Balance = { walletBalance: string; availableBalance: string; unrealizedPnl: string };
type Snapshot = {
  executions: { id: string; symbol: string; side: string; status: string; realizedPnl: string | null }[];
  account: {
    positions: { symbol: string; positionAmt: string; unRealizedProfit: string }[];
    orders: { symbol: string; side: string; type: string; status: string }[];
    protections: { symbol: string; side: string; orderType: string; algoStatus: string }[];
  } | null;
};

export function LiveAccountPanel({ permissions, children }: { permissions: Permissions; children: ReactNode }) {
  const [live, setLive] = useState(false);
  const [consented, setConsented] = useState(permissions.consented);
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [balance, setBalance] = useState<Balance | null>(null);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [mode, setMode] = useState<'CONFIRM' | 'AUTOMATIC'>(
    permissions.automatic && (!permissions.manual || permissions.savedMode === 'AUTOMATIC') ? 'AUTOMATIC' : 'CONFIRM',
  );

  async function run(action: 'consent' | 'mode' | 'pause' | 'save' | 'test' | 'balance' | 'snapshot', form?: HTMLFormElement) {
    setBusy(true);
    setMessage('');
    if (action === 'balance') setBalance(null);
    if (action === 'snapshot') setSnapshot(null);
    try {
      const endpoint = action === 'consent' || action === 'mode' ? '/api/trading/live-consent'
        : action === 'balance' ? '/api/binance/futures/balance?environment=LIVE'
        : action === 'pause' ? '/api/trading/emergency-stop'
        : action === 'snapshot' ? '/api/binance/futures/live-account' : '/api/binance';
      let init: RequestInit = { cache: 'no-store' };
      if (action !== 'balance' && action !== 'snapshot') {
        const csrf = await fetch('/api/csrf', { cache: 'no-store' });
        const token = (await csrf.json()).data?.csrfToken;
        if (!csrf.ok || !token) throw new Error('Secure session unavailable.');
        const fields = form ? new FormData(form) : null;
        const payload = action === 'consent' ? { acknowledgeRealMoneyRisk: acknowledged }
          : action === 'mode' ? { executionMode: mode }
          : action === 'pause' ? { environment: 'LIVE', action: 'STOP' }
          : action === 'save' ? { action, environment: 'LIVE', apiKey: fields?.get('apiKey'),
            apiSecret: fields?.get('apiSecret'), confirmCredentialEnvironment: acknowledged }
          : { action, environment: 'LIVE' };
        init = {
          ...init, method: action === 'mode' ? 'PUT' : 'POST', body: JSON.stringify(payload),
          headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token },
        };
      }
      const response = await fetch(endpoint, init);
      const body = await response.json();
      if (!response.ok) throw new Error(body.error ?? 'Live account request failed.');
      if (action === 'consent') setConsented(true);
      if (action === 'balance') setBalance(body.data);
      if (action === 'snapshot') setSnapshot(body.data);
      setMessage({ consent: 'Consent recorded.', save: 'Credentials saved.', test: 'Connection verified.',
        pause: 'New Live entries paused. Existing protection orders remain in place.',
        mode: 'Mode preference saved. Automatic dispatch is disabled.',
        balance: 'Balance refreshed.', snapshot: 'Live account view refreshed.' }[action]);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Live account request failed.');
    } finally {
      form?.reset();
      setBusy(false);
    }
  }

  return <section className="stack">
    <div className="links" aria-label="Account environment">
      <button type="button" disabled={busy} aria-pressed={!live} onClick={() => {
        setLive(false); setBalance(null); setSnapshot(null); setAcknowledged(false); setMessage('');
      }}>DEMO</button>
      <button type="button" disabled={busy} aria-pressed={live} onClick={() => setLive(true)}>LIVE</button>
    </div>
    {!live ? children : <div className="card stack">
      <h2>Binance USDⓈ-M Live</h2>
      <p className="scanner-warning">REAL FUNDS · Leveraged futures can result in losses. Order execution is disabled during staging acceptance.</p>
      <p>Admin permissions: manual {permissions.manual ? 'allowed' : 'off'}, automatic {permissions.automatic ? 'allowed' : 'off'},
        Standard {permissions.standard ? 'allowed' : 'off'}, High-Risk {permissions.highRisk ? 'allowed' : 'off'}.
        {permissions.paused ? ' New entries are paused.' : ''}</p>
      <label><input type="checkbox" checked={acknowledged} onChange={(event) => setAcknowledged(event.target.checked)} />
        I understand this is a real-money account and am using dedicated Binance Live credentials.</label>
      <button type="button" disabled={busy || !acknowledged || consented} onClick={() => void run('consent')}>
        {consented ? 'Consent recorded' : 'Record real-money consent'}
      </button>
      {(permissions.manual || permissions.automatic) && <div className="links">
        <label>Live execution preference
          <select value={mode} onChange={(event) => setMode(event.target.value === 'AUTOMATIC' ? 'AUTOMATIC' : 'CONFIRM')}>
            {permissions.manual && <option value="CONFIRM">Manual confirmation</option>}
            {permissions.automatic && <option value="AUTOMATIC">Automatic</option>}
          </select>
        </label>
        <button type="button" disabled={busy || !consented} onClick={() => void run('mode')}>Save mode preference</button>
      </div>}
      <form className="stack" onSubmit={(event) => { event.preventDefault(); void run('save', event.currentTarget); }}>
        <label>Live API key<input name="apiKey" type="password" autoComplete="off" required /></label>
        <label>Live secret key<input name="apiSecret" type="password" autoComplete="off" required /></label>
        <button type="submit" disabled={busy || !acknowledged || !consented}>Save &amp; Apply credentials</button>
      </form>
      <div className="links">
        <button type="button" disabled={busy} onClick={() => void run('pause')}>Pause new Live entries</button>
        <button type="button" disabled={busy} onClick={() => void run('test')}>Test Connection</button>
        <button type="button" disabled={busy} onClick={() => void run('balance')}>Refresh Live Balance</button>
        <button type="button" disabled={busy} onClick={() => void run('snapshot')}>Refresh Positions, Orders and History</button>
      </div>
      {message && <p role="status">{message}</p>}
      {balance && <dl>
        <dt>Wallet balance</dt><dd>{balance.walletBalance} USDT</dd>
        <dt>Available margin</dt><dd>{balance.availableBalance} USDT</dd>
        <dt>Unrealized PnL</dt><dd>{balance.unrealizedPnl} USDT</dd>
      </dl>}
      {snapshot && <>
        <h3>Recent SmartExit executions</h3>
        {snapshot.executions.length === 0 ? <p>No recorded Live executions.</p> : <ul>{snapshot.executions.map((item) =>
          <li key={item.id}>{item.symbol} {item.side} · {item.status} · Realized PnL {item.realizedPnl ?? 'unavailable'}</li>)}</ul>}
        {snapshot.account ? <>
          <h3>Open positions</h3>
          <p>{snapshot.account.positions.map((row) => `${row.symbol}: ${row.positionAmt}, unrealized PnL ${row.unRealizedProfit}`).join(' · ') || 'None'}</p>
          <h3>Open orders and protection</h3>
          <p>{[
            ...snapshot.account.orders.map((row) => `${row.symbol} ${row.side} ${row.type}: ${row.status}`),
            ...snapshot.account.protections.map((row) => `${row.symbol} ${row.side} ${row.orderType}: ${row.algoStatus}`),
          ].join(' · ') || 'None'}</p>
        </> : <p>Authenticated Live exchange reads are disabled.</p>}
      </>}
    </div>}
  </section>;
}
