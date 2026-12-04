import type { NextRequest } from 'next/server';
import { createHmac } from 'node:crypto';
import { AdminDemoRequestValidationError, type AdminDemoRouteContext, resolveProvider, withAdmin, withMutation } from '../../_shared';
import { isApprovedAdminDemoDeployment } from '../../../../../../../lib/admin-demo-staging-policy';
import { AdminDemoProviderSecurityError } from '../../../../../../../lib/admin-demo-provider-security';
import { supportsApprovedDemoRead, createApprovedDemoReadTransport } from '../../../../../../../lib/admin-demo-read-transport';
import { decryptCredential, isCredentialEncryptionConfigured } from '../../../../../../../lib/binance-credentials';
import { resolveRequestHostname } from '../../../../../../../lib/http';
import { query } from '../../../../../../../lib/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

type ClaimRow = { id: number; consumed_at: string | null; result_status: string | null };
type CredRow = { api_key_ciphertext: string; secret_key_ciphertext: string; passphrase_ciphertext: string | null; revoked_at: string | null; owner_confirmed_at: string | null };

function approval(request: NextRequest, provider: string, adminId: number) {
  const env = process.env;
  const sha = env.SMARTEXIT_ADMIN_DEMO_READ_APPROVED_SHA;
  const until = env.SMARTEXIT_ADMIN_DEMO_READ_APPROVED_UNTIL ?? '';
  const remaining = Date.parse(until) - Date.now();
  const currentSha = env.RENDER_GIT_COMMIT || env.VERCEL_GIT_COMMIT_SHA;
  const ok = isApprovedAdminDemoDeployment(env, resolveRequestHostname(request)) &&
    sha && /^[a-f0-9]{40}$/.test(sha) && sha === currentSha &&
    provider === env.SMARTEXIT_ADMIN_DEMO_READ_APPROVED_PROVIDER &&
    String(adminId) === env.SMARTEXIT_ADMIN_DEMO_READ_APPROVED_ADMIN_ID &&
    remaining > 0 && remaining <= 15 * 60_000;
  return ok ? { sha: sha as string, until } : null;
}

function claimKey(input: { sha: string; provider: string; adminId: number; until: string }) {
  return `${input.sha}:${input.provider}:${input.adminId}:${input.until}`;
}

async function getClaim(key: string): Promise<ClaimRow | null> {
  try {
    const res = await query<ClaimRow>(
      `SELECT id, consumed_at, result_status FROM public.admin_demo_read_claims WHERE claim_key = $1 LIMIT 1`,
      [key],
    );
    return res.rows[0] ?? null;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (msg.includes('admin_demo_read_claims') && (msg.includes('does not exist') || msg.includes('relation'))) return null;
    throw error;
  }
}

async function consumeClaim(input: { key: string; provider: string; adminId: number; sha: string; until: string }) {
  const res = await query<ClaimRow>(
    `INSERT INTO public.admin_demo_read_claims (provider, admin_user_id, approval_sha, approval_until, claim_key)
     VALUES ($1,$2,$3,$4::timestamptz,$5)
     ON CONFLICT (claim_key) DO NOTHING
     RETURNING id, consumed_at, result_status`,
    [input.provider, input.adminId, input.sha, input.until, input.key],
  );
  return res.rows[0] ?? null;
}

function signedBinanceUrl(base: string, path: string, apiSecret: string, params: Record<string, string> = {}) {
  const qs = new URLSearchParams({ recvWindow: '10000', ...params, timestamp: String(Date.now() - 1500) });
  const signature = createHmac('sha256', apiSecret).update(qs.toString()).digest('hex');
  return `${base}${path}?${qs.toString()}&signature=${signature}`;
}

async function readJson(transport: typeof fetch, url: string, headers: Record<string, string>) {
  const res = await transport(url, { method: 'GET', headers });
  return await res.json().catch(() => null) as unknown;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export async function GET(request: NextRequest, { params }: AdminDemoRouteContext) {
  return withAdmin(async admin => {
    const { provider } = await resolveProvider(request, (await params).provider);
    if (!supportsApprovedDemoRead(provider)) return { state: 'UNSUPPORTED', enabled: false };
    const window = approval(request, provider, admin.id);
    if (!window || !isCredentialEncryptionConfigured()) return { state: 'APPROVAL_REQUIRED', enabled: false };
    const key = claimKey({ sha: window.sha, provider, adminId: admin.id, until: window.until });
    const claim = await getClaim(key);
    if (claim?.consumed_at) return { state: 'CLAIM_ALREADY_CONSUMED', enabled: false, consumedAt: claim.consumed_at };
    return { state: 'READY', enabled: true, claimRequired: true, expiresAt: window.until };
  });
}

export async function POST(request: NextRequest, { params }: AdminDemoRouteContext) {
  return withMutation(request, async admin => {
    const rawBody = typeof (request as unknown as { text?: () => Promise<string> }).text === 'function' ? await (request as unknown as { text: () => Promise<string> }).text() : String((request as unknown as { body?: unknown }).body ?? '');
    if (rawBody.trim() !== '') throw new AdminDemoRequestValidationError('Use an empty Demo read request.');
    const { provider } = await resolveProvider(request, (await params).provider);
    const window = approval(request, provider, admin.id);
    if (!supportsApprovedDemoRead(provider) || !window || !isCredentialEncryptionConfigured()) {
      throw new AdminDemoProviderSecurityError('This Demo read has no verified approval window.', 503);
    }
    if (provider !== 'BINANCE') {
      throw new AdminDemoProviderSecurityError('Signed read execution is only implemented for Binance in this release.', 503);
    }

    const key = claimKey({ sha: window.sha, provider, adminId: admin.id, until: window.until });
    let claim;
    try {
      claim = await consumeClaim({ key, provider, adminId: admin.id, sha: window.sha, until: window.until });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes('admin_demo_read_claims') && (msg.includes('does not exist') || msg.includes('relation'))) {
        throw new AdminDemoProviderSecurityError('Durable read-claim storage is unavailable. Apply the Staging migration before signed reads.', 503);
      }
      throw error;
    }
    if (!claim) {
      const existing = await getClaim(key);
      if (existing?.consumed_at) {
        throw new AdminDemoProviderSecurityError('This approval claim was already consumed.', 409);
      }
      // Allow a single retry when the same approval-window claim exists but was not consumed (e.g. previous attempt failed before completion).
      if (existing && !existing.consumed_at) {
        claim = existing;
      } else {
        throw new AdminDemoProviderSecurityError('A durable one-time approval claim could not be acquired.', 503);
      }
    }

    const credRes = await query<CredRow>(
      `SELECT api_key_ciphertext, secret_key_ciphertext, passphrase_ciphertext, revoked_at, owner_confirmed_at
         FROM public.admin_demo_exchange_credentials
        WHERE admin_user_id = $1 AND admin_scope = 'ADMIN' AND provider = $2::public.admin_demo_provider
        ORDER BY created_at DESC
        LIMIT 1`,
      [admin.id, provider],
    );
    const cred = credRes.rows[0];
    if (!cred || cred.revoked_at || !cred.owner_confirmed_at) {
      throw new AdminDemoProviderSecurityError('Admin Demo credentials are not configured.', 409);
    }
    const apiKey = decryptCredential(cred.api_key_ciphertext);
    const apiSecret = decryptCredential(cred.secret_key_ciphertext);

    const transport = createApprovedDemoReadTransport('BINANCE', request.signal);
    const base = 'https://demo-fapi.binance.com';
    const headers = { 'X-MBX-APIKEY': apiKey, Accept: 'application/json' };

    const account = asRecord(await readJson(transport, signedBinanceUrl(base, '/fapi/v3/account', apiSecret), headers));
    const positionsRaw = await readJson(transport, signedBinanceUrl(base, '/fapi/v2/positionRisk', apiSecret), headers);
    const openOrdersRaw = await readJson(transport, signedBinanceUrl(base, '/fapi/v1/openOrders', apiSecret), headers);
    const openAlgoRaw = await readJson(transport, signedBinanceUrl(base, '/fapi/v1/openAlgoOrders', apiSecret), headers).catch((e) => ({ __error: String(e instanceof Error ? e.message : e) }));

    const assets = Array.isArray(account.assets) ? account.assets as Record<string, unknown>[] : [];
    const balances = assets
      .filter((a) => Number(a.walletBalance ?? 0) !== 0 || Number(a.availableBalance ?? 0) !== 0)
      .slice(0, 20)
      .map((a) => ({ asset: a.asset, walletBalance: a.walletBalance, availableBalance: a.availableBalance, unrealizedProfit: a.unrealizedProfit ?? a.crossUnPnl ?? null }));

    const positions = (Array.isArray(positionsRaw) ? positionsRaw as Record<string, unknown>[] : [])
      .filter((p) => Number(p.positionAmt ?? 0) !== 0)
      .slice(0, 50)
      .map((p) => ({ symbol: p.symbol, positionAmt: p.positionAmt, entryPrice: p.entryPrice, markPrice: p.markPrice, unRealizedProfit: p.unRealizedProfit, leverage: p.leverage, liquidationPrice: p.liquidationPrice, positionSide: p.positionSide ?? null }));

    const openOrders = (Array.isArray(openOrdersRaw) ? openOrdersRaw as Record<string, unknown>[] : [])
      .slice(0, 100)
      .map((o) => ({ orderId: o.orderId, clientOrderId: o.clientOrderId, symbol: o.symbol, side: o.side, type: o.type, status: o.status, reduceOnly: o.reduceOnly, closePosition: o.closePosition, stopPrice: o.stopPrice, price: o.price, origQty: o.origQty, workingType: o.workingType ?? null, time: o.time ?? null, updateTime: o.updateTime ?? null }));

    const openAlgoOrders = Array.isArray(openAlgoRaw)
      ? (openAlgoRaw as Record<string, unknown>[]).slice(0, 100).map((o) => ({ algoId: o.algoId ?? o.orderId ?? null, clientAlgoId: o.clientAlgoId ?? o.clientOrderId ?? null, symbol: o.symbol, side: o.side, type: o.type ?? o.orderType ?? null, status: o.algoStatus ?? o.status ?? null, reduceOnly: o.reduceOnly ?? null, closePosition: o.closePosition ?? null, triggerPrice: o.triggerPrice ?? o.stopPrice ?? null, price: o.price ?? null, quantity: o.quantity ?? o.origQty ?? null, workingType: o.workingType ?? null, createTime: o.createTime ?? o.time ?? null, updateTime: o.updateTime ?? null }))
      : { error: (openAlgoRaw as Record<string, unknown> | null)?.__error ?? 'unexpected_response' };

    const summary = {
      provider,
      environment: 'DEMO',
      readAt: new Date().toISOString(),
      account: {
        canTrade: account.canTrade ?? null,
        totalWalletBalance: account.totalWalletBalance ?? null,
        totalUnrealizedProfit: account.totalUnrealizedProfit ?? null,
        availableBalance: account.availableBalance ?? null,
      },
      balances,
      activePositions: positions,
      openOrders,
      openAlgoOrders,
      counts: { balances: balances.length, activePositions: positions.length, openOrders: openOrders.length, openAlgoOrders: Array.isArray(openAlgoOrders) ? openAlgoOrders.length : null },
      note: 'Read-only signed evidence. No order execution performed.',
    };

    await query(
      `UPDATE public.admin_demo_read_claims SET consumed_at = NOW(), result_status = 'COMPLETED', result_summary = $2::jsonb WHERE id = $1`,
      [claim.id, JSON.stringify({ counts: summary.counts, readAt: summary.readAt, provider })],
    ).catch(() => undefined);

    try {
      await query(
        `INSERT INTO public.admin_demo_exchange_audit_events
          (admin_user_id, admin_scope, provider, environment, event_type, event_status, detail)
         VALUES ($1,'ADMIN',$2,'DEMO','BALANCE_READ','COMPLETED',$3::jsonb)`,
        [admin.id, provider, JSON.stringify({ readAt: summary.readAt, counts: summary.counts, approvalSha: window.sha })],
      );
    } catch { /* audit best-effort */ }

    return summary;
  });
}

