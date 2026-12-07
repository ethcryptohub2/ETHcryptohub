import type { NextRequest } from 'next/server';
import { createHmac, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  AdminDemoRequestValidationError,
  type AdminDemoRouteContext,
  resolveProvider,
  withAdmin,
  withMutation,
} from '../../_shared';
import { isApprovedAdminDemoDeployment } from '../../../../../../../lib/admin-demo-staging-policy';
import { AdminDemoProviderSecurityError } from '../../../../../../../lib/admin-demo-provider-security';
import {
  decryptCredential,
  isCredentialEncryptionConfigured,
} from '../../../../../../../lib/binance-credentials';
import { resolveRequestHostname } from '../../../../../../../lib/http';
import { query } from '../../../../../../../lib/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

const DEMO_FAPI_ORIGIN = 'https://demo-fapi.binance.com';
const MAX_APPROVAL_WINDOW_MS = 20 * 60 * 1000;

const closeRequestSchema = z.object({
  executionId: z.number().int().positive(),
  symbol: z.string().regex(/^[A-Z0-9]{2,24}$/),
  confirmation: z.literal('CLOSE_APPROVED_DEMO_POSITION'),
}).strict();

type CredRow = {
  api_key_ciphertext: string;
  secret_key_ciphertext: string;
  revoked_at: string | null;
  owner_confirmed_at: string | null;
};

type ExecutionRow = {
  id: number;
  user_id: number;
  exchange: string;
  environment: string;
  symbol: string;
  side: string;
  quantity: string;
  entry_price: string;
  execution_status: string;
  reconciliation_status: string;
  exit_client_order_id: string | null;
};

function readCloseApprovalEnv(adminId: number, provider: string) {
  const sha = process.env.SMARTEXIT_ADMIN_DEMO_CLOSE_APPROVED_SHA?.trim() ?? '';
  const until = process.env.SMARTEXIT_ADMIN_DEMO_CLOSE_APPROVED_UNTIL?.trim() ?? '';
  const approvedProvider = process.env.SMARTEXIT_ADMIN_DEMO_CLOSE_APPROVED_PROVIDER?.trim().toUpperCase() ?? '';
  const approvedAdminId = process.env.SMARTEXIT_ADMIN_DEMO_CLOSE_APPROVED_ADMIN_ID?.trim() ?? '';
  const approvedExecutionId = process.env.SMARTEXIT_ADMIN_DEMO_CLOSE_APPROVED_EXECUTION_ID?.trim() ?? '';
  const approvedSymbol = process.env.SMARTEXIT_ADMIN_DEMO_CLOSE_APPROVED_SYMBOL?.trim().toUpperCase() ?? '';
  const deployedSha = process.env.RENDER_GIT_COMMIT?.trim() || process.env.VERCEL_GIT_COMMIT_SHA?.trim() || '';

  if (!sha || !until || !approvedProvider || !approvedAdminId || !approvedExecutionId || !approvedSymbol) {
    return { state: 'APPROVAL_REQUIRED' as const, enabled: false };
  }
  const untilMs = Date.parse(until);
  if (!Number.isFinite(untilMs) || untilMs <= Date.now() || untilMs - Date.now() > MAX_APPROVAL_WINDOW_MS) {
    return { state: 'EXPIRED' as const, enabled: false, expiresAt: until };
  }
  if (
    !deployedSha ||
    sha !== deployedSha ||
    approvedProvider !== provider.toUpperCase() ||
    approvedAdminId !== String(adminId)
  ) {
    return { state: 'APPROVAL_REQUIRED' as const, enabled: false };
  }
  return {
    state: 'READY' as const,
    enabled: true,
    expiresAt: until,
    executionId: Number(approvedExecutionId),
    symbol: approvedSymbol,
  };
}

async function loadAdminDemoCredentials(adminId: number): Promise<{ apiKey: string; apiSecret: string }> {
  if (!isCredentialEncryptionConfigured()) {
    throw new AdminDemoProviderSecurityError('Credential encryption key is not configured.', 503);
  }
  const res = await query<CredRow>(
    `SELECT api_key_ciphertext, secret_key_ciphertext, revoked_at, owner_confirmed_at
       FROM public.admin_demo_exchange_credentials
      WHERE admin_user_id = $1 AND admin_scope = 'ADMIN' AND provider = 'BINANCE'::public.admin_demo_provider
      ORDER BY created_at DESC
      LIMIT 1`,
    [adminId],
  );
  const cred = res.rows[0];
  if (!cred || cred.revoked_at || !cred.owner_confirmed_at) {
    throw new AdminDemoProviderSecurityError('Admin Demo credentials are not configured.', 409);
  }
  return {
    apiKey: decryptCredential(cred.api_key_ciphertext),
    apiSecret: decryptCredential(cred.secret_key_ciphertext),
  };
}

async function signedBinanceDemoRequest(
  creds: { apiKey: string; apiSecret: string },
  method: 'GET' | 'POST',
  pathname: string,
  params: Record<string, string>,
): Promise<{ status: number; body: unknown }> {
  const queryParams = new URLSearchParams({
    ...params,
    recvWindow: '5000',
    timestamp: String(Date.now()),
  });
  const signature = createHmac('sha256', creds.apiSecret).update(queryParams.toString()).digest('hex');
  queryParams.set('signature', signature);
  const url =
    method === 'GET'
      ? `${DEMO_FAPI_ORIGIN}${pathname}?${queryParams.toString()}`
      : `${DEMO_FAPI_ORIGIN}${pathname}`;
  const response = await fetch(url, {
    method,
    headers: {
      'X-MBX-APIKEY': creds.apiKey,
      ...(method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
    },
    ...(method === 'POST' ? { body: queryParams.toString() } : {}),
    cache: 'no-store',
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // preserve raw text
  }
  return { status: response.status, body };
}

export async function GET(request: NextRequest, { params }: AdminDemoRouteContext) {
  return withAdmin(async (admin) => {
    const { provider } = await params;
    const scope = await resolveProvider(request, provider);
    return { data: readCloseApprovalEnv(admin.id, scope.provider) };
  });
}

export async function POST(request: NextRequest, { params }: AdminDemoRouteContext) {
  return withMutation(request, async (admin) => {
    const { provider } = await params;
    const scope = await resolveProvider(request, provider);
    if (scope.provider !== 'BINANCE' || scope.environment !== 'DEMO') {
      throw new AdminDemoRequestValidationError('Approved closure is restricted to BINANCE DEMO.');
    }
    const hostname = resolveRequestHostname(request);
    if (!isApprovedAdminDemoDeployment(process.env, hostname)) {
      throw new AdminDemoProviderSecurityError('Approved closure requires Staging deployment.', 403);
    }

    const parsed = closeRequestSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      throw new AdminDemoRequestValidationError('Invalid closure payload.');
    }

    const approval = readCloseApprovalEnv(admin.id, scope.provider);
    if (!approval.enabled || approval.executionId !== parsed.data.executionId || approval.symbol !== parsed.data.symbol) {
      throw new AdminDemoProviderSecurityError('Scoped Demo closure approval is required.', 403);
    }

    const execRes = await query<ExecutionRow>(
      `SELECT id, user_id, exchange, environment, symbol, side, quantity, entry_price,
              execution_status, reconciliation_status, exit_client_order_id
         FROM public.trade_executions
        WHERE id = $1
        LIMIT 1`,
      [parsed.data.executionId],
    );
    const execution = execRes.rows[0];
    if (
      !execution ||
      Number(execution.user_id) !== admin.id ||
      execution.exchange !== 'BINANCE' ||
      execution.environment !== 'DEMO' ||
      execution.symbol !== parsed.data.symbol ||
      execution.side !== 'SHORT'
    ) {
      throw new AdminDemoProviderSecurityError('Execution ownership or scope mismatch.', 403);
    }

    const creds = await loadAdminDemoCredentials(admin.id);

    const prePosRes = await signedBinanceDemoRequest(creds, 'GET', '/fapi/v2/positionRisk', {
      symbol: parsed.data.symbol,
    });
    if (prePosRes.status !== 200 || !Array.isArray(prePosRes.body)) {
      throw new AdminDemoProviderSecurityError(`Failed to read Binance Demo position (${prePosRes.status}).`, 502);
    }
    const prePos = (prePosRes.body as Record<string, unknown>[]).find(
      (row) => row.symbol === parsed.data.symbol && Number(row.positionAmt ?? 0) !== 0,
    );
    if (!prePos) {
      return {
        data: {
          status: 'ALREADY_CLOSED',
          environment: 'DEMO',
          exchange: 'BINANCE',
          executionId: execution.id,
          symbol: parsed.data.symbol,
          remainingPositionAmt: '0',
          orderPlaced: false,
        },
      };
    }

    const rawAmt = Number(prePos.positionAmt);
    if (!(rawAmt < 0)) {
      throw new AdminDemoProviderSecurityError(`Expected SHORT position for ${parsed.data.symbol}, found ${prePos.positionAmt}.`, 409);
    }
    const closeQty = String(Math.abs(rawAmt));
    const clientOrderId = `ac${execution.id}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;

    const orderRes = await signedBinanceDemoRequest(creds, 'POST', '/fapi/v1/order', {
      symbol: parsed.data.symbol,
      side: 'BUY',
      type: 'MARKET',
      quantity: closeQty,
      reduceOnly: 'true',
      newClientOrderId: clientOrderId,
    });
    if (orderRes.status !== 200 || !orderRes.body || typeof orderRes.body !== 'object') {
      throw new AdminDemoProviderSecurityError(
        `Binance Demo closure order failed (${orderRes.status}): ${JSON.stringify(orderRes.body)}`,
        502,
      );
    }

    const orderAck = orderRes.body as Record<string, unknown>;
    const orderId = String(orderAck.orderId ?? '');
    const orderCheck = orderId
      ? await signedBinanceDemoRequest(creds, 'GET', '/fapi/v1/order', {
          symbol: parsed.data.symbol,
          orderId,
        })
      : null;
    const tradesCheck = orderId
      ? await signedBinanceDemoRequest(creds, 'GET', '/fapi/v1/userTrades', {
          symbol: parsed.data.symbol,
          orderId,
        })
      : null;
    const postPosCheck = await signedBinanceDemoRequest(creds, 'GET', '/fapi/v2/positionRisk', {
      symbol: parsed.data.symbol,
    });
    const postOpenOrders = await signedBinanceDemoRequest(creds, 'GET', '/fapi/v1/openOrders', {
      symbol: parsed.data.symbol,
    });
    const postAlgoOrders = await signedBinanceDemoRequest(creds, 'GET', '/fapi/v1/openAlgoOrders', {
      symbol: parsed.data.symbol,
    });

    const trades = Array.isArray(tradesCheck?.body) ? (tradesCheck.body as Record<string, unknown>[]) : [];
    const totalCommission = trades.reduce((acc, t) => acc + Number(t.commission ?? 0), 0);
    const totalRealizedPnl = trades.reduce((acc, t) => acc + Number(t.realizedPnl ?? 0), 0);
    const totalFilledQty = trades.reduce((acc, t) => acc + Number(t.qty ?? 0), 0);
    const postPos = Array.isArray(postPosCheck.body)
      ? (postPosCheck.body as Record<string, unknown>[]).find((r) => r.symbol === parsed.data.symbol) ?? null
      : null;

    return {
      data: {
        status: 'CLOSED_ON_EXCHANGE',
        environment: 'DEMO',
        exchange: 'BINANCE',
        executionId: execution.id,
        symbol: parsed.data.symbol,
        preClosePosition: {
          positionAmt: prePos.positionAmt,
          entryPrice: prePos.entryPrice,
          markPrice: prePos.markPrice,
          unRealizedProfit: prePos.unRealizedProfit,
        },
        orderAck,
        orderStatus: orderCheck?.body ?? null,
        fills: trades,
        summary: {
          filledQty: totalFilledQty,
          realizedPnl: totalRealizedPnl,
          commission: totalCommission,
          commissionAsset: trades[0]?.commissionAsset ?? 'USDT',
          netRealizedPnlDelta: Number((totalRealizedPnl - totalCommission).toFixed(8)),
        },
        postClosePositionAmt: postPos?.positionAmt ?? '0',
        residualOpenOrders: postOpenOrders.body,
        residualOpenAlgoOrders: postAlgoOrders.body,
        reconciliationPreview: {
          executionId: execution.id,
          priorExecutionStatus: execution.execution_status,
          proposedExecutionStatus: 'CLOSED',
          proposedReconciliationStatus: 'RECONCILED',
          reopenedPrior969Batch: false,
          note: 'New closure reconciliation preview prepared; existing 969-record batch untouched.',
        },
      },
    };
  });
}
