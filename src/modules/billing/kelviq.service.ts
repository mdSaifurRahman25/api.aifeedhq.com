import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  ApiError,
  CHARGE_PERIOD_CHOICES,
  DEFAULT_API_URL,
  Kelviq,
  SANDBOX_API_URL,
} from '@kelviq/node-sdk';
import { AppError } from '../../core/errors.js';

export type KelviqEnvironment = 'sandbox' | 'production';

const KELVIQ_REQUEST_TIMEOUT_MS = 20_000;
const KELVIQ_WEBHOOK_TOLERANCE_SECONDS = 300;

export function getKelviqEnvironment(): KelviqEnvironment {
  const raw = (
    process.env.KELVIQ_ENVIRONMENT?.trim() ||
    process.env.KELVIQ_ENV?.trim() ||
    (process.env.NODE_ENV === 'production' ? 'production' : 'sandbox')
  ).toLowerCase();
  return raw === 'sandbox' || raw === 'test' ? 'sandbox' : 'production';
}

function getKelviqServerApiKey(env: KelviqEnvironment): string {
  if (env === 'sandbox') {
    return (
      process.env.KELVIQ_SANDBOX_SERVER_API_KEY?.trim() ||
      process.env.KELVIQ_SERVER_API_KEY?.trim() ||
      ''
    );
  }
  return (
    process.env.KELVIQ_PRODUCTION_SERVER_API_KEY?.trim() ||
    process.env.KELVIQ_SERVER_API_KEY?.trim() ||
    ''
  );
}

function getKelviqWebhookSecret(env: KelviqEnvironment): string {
  if (env === 'sandbox') {
    return (
      process.env.KELVIQ_SANDBOX_WEBHOOK_SECRET?.trim() ||
      process.env.KELVIQ_WEBHOOK_SECRET?.trim() ||
      ''
    );
  }
  return (
    process.env.KELVIQ_PRODUCTION_WEBHOOK_SECRET?.trim() ||
    process.env.KELVIQ_WEBHOOK_SECRET?.trim() ||
    ''
  );
}

export function isKelviqConfigured(): boolean {
  return Boolean(getKelviqServerApiKey(getKelviqEnvironment()));
}

function createKelviqClient(): Kelviq {
  const env = getKelviqEnvironment();
  const apiKey = getKelviqServerApiKey(env);
  if (!apiKey) {
    throw new AppError(
      'Kelviq API key is not configured. Set KELVIQ_SERVER_API_KEY (or sandbox/production key).',
      400,
      'VALIDATION_ERROR',
    );
  }
  return new Kelviq({
    accessToken: apiKey,
    environment: env,
    timeout: KELVIQ_REQUEST_TIMEOUT_MS,
    logger: false,
    enableCache: false,
  });
}

function resolveKelviqPlanIdentifier(planCode: string, storedPlanId?: string): string {
  const envMap: Record<string, string | undefined> = {
    starter: process.env.KELVIQ_PLAN_STARTER_ID,
    growth: process.env.KELVIQ_PLAN_GROWTH_ID,
    professional: process.env.KELVIQ_PLAN_PROFESSIONAL_ID,
    agency: process.env.KELVIQ_PLAN_AGENCY_ID,
    topup: process.env.KELVIQ_PLAN_TOPUP_ID,
  };
  return (
    storedPlanId?.trim() ||
    envMap[planCode]?.trim() ||
    process.env.KELVIQ_DEFAULT_PLAN_ID?.trim() ||
    planCode
  );
}

export async function createKelviqCheckoutSession(params: {
  tenantId: string;
  merchantTransactionId: string;
  planCode: string;
  storedKelviqPlanId?: string;
  amountUsd: number;
  isCustomAmount: boolean;
  isRecurringMonthly: boolean;
  customerEmail?: string;
  customerName?: string;
  successUrl: string;
}): Promise<{ checkoutUrl: string; sessionId: string }> {
  const client = createKelviqClient();
  const planIdentifier = resolveKelviqPlanIdentifier(params.planCode, params.storedKelviqPlanId);

  try {
    await client.customers.create({
      customerId: params.tenantId,
      email: params.customerEmail || 'billing@aifeedhq.com',
      ...(params.customerName ? { name: params.customerName } : {}),
    });
  } catch (err) {
    if (err instanceof ApiError && (err.statusCode === 401 || err.statusCode === 403)) {
      throw new AppError(`Kelviq authentication failed (${err.statusCode})`, 502, 'UPSTREAM_PROVIDER_ERROR');
    }
    try {
      await client.customers.update({
        customerId: params.tenantId,
        email: params.customerEmail || 'billing@aifeedhq.com',
        ...(params.customerName ? { name: params.customerName } : {}),
      });
    } catch {
      // Customer already exists or update ignored
    }
  }

  try {
    const session = await client.checkout.createSession({
      planIdentifier,
      chargePeriod: params.isRecurringMonthly
        ? CHARGE_PERIOD_CHOICES.MONTHLY
        : CHARGE_PERIOD_CHOICES.ONE_TIME,
      customerId: params.tenantId,
      successUrl: params.successUrl,
      lockEmail: true,
      discountsEnabled: !params.isCustomAmount,
      ...(params.isCustomAmount
        ? {
            currencyCode: 'USD',
            customAmount: Number(params.amountUsd.toFixed(2)),
            taxBehavior: 'EXCLUSIVE' as const,
          }
        : {}),
      metadata: {
        tenantId: params.tenantId,
        merchantTransactionId: params.merchantTransactionId,
        planCode: params.planCode,
      },
    });

    const checkoutUrl = String(session.checkoutUrl || '').trim();
    const sessionId = String(session.checkoutSessionId || '').trim();
    if (!checkoutUrl || !sessionId) {
      throw new AppError('Kelviq did not return a checkout URL', 502, 'UPSTREAM_PROVIDER_ERROR');
    }
    return { checkoutUrl, sessionId };
  } catch (err) {
    if (err instanceof AppError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new AppError(`Kelviq checkout error: ${msg}`, 502, 'UPSTREAM_PROVIDER_ERROR');
  }
}

export async function retrieveKelviqCheckoutSession(sessionId: string): Promise<{
  status: string;
  paid: boolean;
  amountUsd: number | null;
  currency: string;
  customerId: string;
  orderId: string;
  metadata: Record<string, unknown>;
  raw: Record<string, unknown>;
}> {
  const env = getKelviqEnvironment();
  const apiKey = getKelviqServerApiKey(env);
  if (!apiKey) {
    throw new AppError('Kelviq API key is not configured.', 400, 'VALIDATION_ERROR');
  }
  const baseUrl = env === 'sandbox' ? SANDBOX_API_URL : DEFAULT_API_URL;
  const response = await fetch(
    `${baseUrl}/api/v1/checkout/sessions/${encodeURIComponent(sessionId.trim())}/`,
    {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      signal: AbortSignal.timeout(KELVIQ_REQUEST_TIMEOUT_MS),
    },
  );
  const res = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    throw new AppError(
      typeof res.detail === 'string' ? res.detail : `Kelviq session lookup failed (${response.status})`,
      response.status >= 400 && response.status < 500 ? 400 : 502,
      'UPSTREAM_PROVIDER_ERROR',
    );
  }
  const status = String(res.status || res.sessionStatus || '').toLowerCase();
  const order = (res.order as Record<string, unknown> | undefined) || {};
  const customer = (res.customer as Record<string, unknown> | undefined) || {};
  const orderStatus = String(order.status || res.orderStatus || '').toLowerCase();
  const paid =
    status === 'completed' ||
    status === 'paid' ||
    status === 'succeeded' ||
    orderStatus === 'paid' ||
    orderStatus === 'completed';

  const rawAmt = order.totalAmount ?? res.amount ?? res.customAmount;
  const amountUsd =
    typeof rawAmt === 'number'
      ? rawAmt
      : typeof rawAmt === 'string' && Number.isFinite(Number(rawAmt))
        ? Number(rawAmt)
        : null;

  return {
    status,
    paid,
    amountUsd,
    currency: String(order.currencyCode || res.currency || res.currencyCode || 'USD').toUpperCase(),
    customerId: String(customer.customerId || customer.customer_id || res.customerId || ''),
    orderId: String(order.id || res.orderId || sessionId),
    metadata: (res.metadata as Record<string, unknown>) || {},
    raw: res,
  };
}

export function verifyKelviqWebhookSignature(params: {
  rawBody: string;
  headers: Record<string, string | undefined>;
}): Record<string, unknown> {
  const env = getKelviqEnvironment();
  const secret = getKelviqWebhookSecret(env);
  if (!secret) {
    throw new AppError('Kelviq webhook secret is not configured', 500, 'INTERNAL_ERROR');
  }

  const getHeader = (name: string) => {
    const lower = name.toLowerCase();
    for (const [k, v] of Object.entries(params.headers)) {
      if (k.toLowerCase() === lower && typeof v === 'string') return v.trim();
    }
    return '';
  };

  const webhookId = getHeader('webhook-id');
  const webhookTimestamp = getHeader('webhook-timestamp');
  const webhookSignature = getHeader('webhook-signature');

  if (!webhookId || !webhookTimestamp || !webhookSignature) {
    throw new AppError('Missing Kelviq webhook signature headers', 401, 'UNAUTHORIZED');
  }

  const ts = Number(webhookTimestamp);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > KELVIQ_WEBHOOK_TOLERANCE_SECONDS) {
    throw new AppError('Kelviq webhook timestamp expired', 401, 'UNAUTHORIZED');
  }

  if (!webhookSignature.startsWith('v1,')) {
    throw new AppError('Invalid Kelviq webhook signature format', 401, 'UNAUTHORIZED');
  }
  const receivedHex = webhookSignature.slice(3).trim();
  if (!/^[a-f0-9]+$/i.test(receivedHex)) {
    throw new AppError('Malformed Kelviq webhook signature', 401, 'UNAUTHORIZED');
  }

  const signedPayload = `${webhookId}.${webhookTimestamp}.${params.rawBody}`;
  const expectedHex = createHmac('sha256', secret).update(signedPayload, 'utf8').digest('hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const receivedBuf = Buffer.from(receivedHex, 'hex');
  if (expectedBuf.length !== receivedBuf.length || !timingSafeEqual(expectedBuf, receivedBuf)) {
    throw new AppError('Kelviq webhook signature verification failed', 401, 'UNAUTHORIZED');
  }

  try {
    return JSON.parse(params.rawBody) as Record<string, unknown>;
  } catch {
    throw new AppError('Invalid JSON payload in Kelviq webhook', 400, 'VALIDATION_ERROR');
  }
}
