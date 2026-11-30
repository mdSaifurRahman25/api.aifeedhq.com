import crypto from 'node:crypto';
import { AppError } from '../../core/errors.js';

interface EpsConfig {
  baseUrl: string;
  userName: string;
  password: string;
  hashKey: string;
  merchantId: string;
  storeId: string;
}

function getEpsConfig(): EpsConfig {
  const baseUrl = (
    process.env.EPS_BASE_URL?.trim() || 'https://sandboxpgapi.eps.com.bd'
  ).replace(/\/+$/, '');
  const userName = process.env.EPS_USERNAME?.trim() || '';
  const password = process.env.EPS_PASSWORD?.trim() || '';
  const hashKey = process.env.EPS_HASH_KEY?.trim() || '';
  const merchantId = process.env.EPS_MERCHANT_ID?.trim() || '';
  const storeId = process.env.EPS_STORE_ID?.trim() || '';

  if (!userName || !password || !hashKey || !merchantId || !storeId) {
    throw new AppError(
      'EPS credentials are not configured. Set EPS_USERNAME, EPS_PASSWORD, EPS_HASH_KEY, EPS_MERCHANT_ID, and EPS_STORE_ID in backend/.env.',
      400,
      'VALIDATION_ERROR',
    );
  }

  return { baseUrl, userName, password, hashKey, merchantId, storeId };
}

/**
 * Generates EPS HMAC-SHA512 Base64 signature (`x-hash` header).
 */
export function generateEpsHash(payload: string, hashKey: string): string {
  return crypto.createHmac('sha512', hashKey).update(payload).digest('base64');
}

async function getEpsAuthToken(cfg: EpsConfig): Promise<string> {
  const res = await fetch(`${cfg.baseUrl}/v1/Auth/GetToken`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-hash': generateEpsHash(cfg.userName, cfg.hashKey),
    },
    body: JSON.stringify({
      userName: cfg.userName,
      password: cfg.password,
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new AppError(
      `EPS auth failed (${res.status}): ${errText.slice(0, 200)}`,
      502,
      'UPSTREAM_PROVIDER_ERROR',
    );
  }

  const data = (await res.json()) as { token?: string; errorMessage?: string };
  if (!data.token) {
    throw new AppError(
      data.errorMessage || 'EPS auth did not return a token',
      502,
      'UPSTREAM_PROVIDER_ERROR',
    );
  }
  return data.token;
}

export async function initializeEpsPayment(params: {
  merchantTransactionId: string;
  amount: number;
  customerName: string;
  customerEmail: string;
  customerPhone?: string;
  productName: string;
  successUrl: string;
  failUrl: string;
  cancelUrl: string;
}): Promise<{ redirectUrl: string; epsTransactionId: string }> {
  const cfg = getEpsConfig();
  const token = await getEpsAuthToken(cfg);

  const res = await fetch(`${cfg.baseUrl}/v1/EPSEngine/InitializeEPS`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'x-hash': generateEpsHash(params.merchantTransactionId, cfg.hashKey),
    },
    body: JSON.stringify({
      storeId: cfg.storeId,
      merchantId: cfg.merchantId,
      merchantTransactionId: params.merchantTransactionId,
      totalAmount: params.amount,
      transactionTypeId: 1,
      financialEntityId: 0,
      version: '1',
      successUrl: params.successUrl,
      failUrl: params.failUrl,
      cancelUrl: params.cancelUrl,
      customerName: params.customerName || 'AIFeedHQ Customer',
      customerEmail: params.customerEmail || 'billing@aifeedhq.com',
      customerAddress: 'Dhaka, Bangladesh',
      customerCity: 'Dhaka',
      customerState: 'Dhaka',
      customerPostcode: '1200',
      customerCountry: 'BD',
      customerPhone: params.customerPhone || '01700000000',
      productName: params.productName,
      productProfile: 'general',
      productCategory: 'SaaS Subscription',
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new AppError(
      `EPS InitializeEPS failed (${res.status}): ${errText.slice(0, 200)}`,
      502,
      'UPSTREAM_PROVIDER_ERROR',
    );
  }

  const data = (await res.json()) as {
    RedirectURL?: string;
    redirectUrl?: string;
    TransactionId?: string;
    transactionId?: string;
    ErrorMessage?: string;
    errorMessage?: string;
  };

  const redirectUrl = data.RedirectURL || data.redirectUrl || '';
  if (!redirectUrl) {
    throw new AppError(
      data.ErrorMessage || data.errorMessage || 'EPS did not return RedirectURL',
      502,
      'UPSTREAM_PROVIDER_ERROR',
    );
  }

  return {
    redirectUrl,
    epsTransactionId: data.TransactionId || data.transactionId || '',
  };
}

export interface EpsVerificationResult {
  verifiedSuccess: boolean;
  statusText: string;
  epsTransactionId: string;
  totalAmount: number;
  raw: Record<string, unknown>;
}

/**
 * Calls EPS's server-to-server verification endpoint (`CheckMerchantTransactionStatus`).
 */
export async function verifyEpsTransaction(
  merchantTransactionId: string,
): Promise<EpsVerificationResult> {
  const cfg = getEpsConfig();
  const token = await getEpsAuthToken(cfg);

  const url = `${cfg.baseUrl}/v1/EPSEngine/CheckMerchantTransactionStatus?merchantTransactionId=${encodeURIComponent(
    merchantTransactionId,
  )}`;

  const res = await fetch(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      'x-hash': generateEpsHash(merchantTransactionId, cfg.hashKey),
    },
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new AppError(
      `EPS verification failed (${res.status}): ${errText.slice(0, 200)}`,
      502,
      'UPSTREAM_PROVIDER_ERROR',
    );
  }

  const raw = (await res.json()) as Record<string, unknown>;
  const statusText = String(raw.Status ?? raw.status ?? '').trim();
  const epsTransactionId = String(
    raw.EpsTransactionId ?? raw.epsTransactionId ?? raw.TransactionId ?? '',
  ).trim();
  const totalAmount = Number(raw.TotalAmount ?? raw.totalAmount ?? 0);

  return {
    verifiedSuccess: statusText.toLowerCase() === 'success',
    statusText,
    epsTransactionId,
    totalAmount,
    raw,
  };
}
