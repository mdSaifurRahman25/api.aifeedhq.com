import {
  AiCostTelemetryLog,
  IAiCostTelemetryLog,
  ICostTelemetryItem,
} from './costTelemetry.model.js';
import { PaymentTransaction } from '../billing/billing.model.js';
import { Tenant } from '../tenants/tenants.model.js';
import { CreditWallet } from '../billing/billing.model.js';

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export async function recordAiCostTelemetry(params: {
  tenantId: string;
  userId?: string;
  workspaceId?: string;
  postLogId?: string;
  postType: string;
  action: string;
  topic?: string;
  creditsCharged?: number;
  items: ICostTelemetryItem[];
}): Promise<IAiCostTelemetryLog | null> {
  if (!params.tenantId) return null;

  let imageCostUsd = 0;
  let ttsCostUsd = 0;
  let textCostUsd = 0;
  let sttCostUsd = 0;
  let anyEstimated = false;

  for (const item of params.items) {
    const c = Number.isFinite(item.costUsd) && item.costUsd > 0 ? item.costUsd : 0;
    if (item.isEstimated) anyEstimated = true;
    if (item.component === 'image') imageCostUsd += c;
    else if (item.component === 'tts') ttsCostUsd += c;
    else if (item.component === 'llm') textCostUsd += c;
    else if (item.component === 'stt') sttCostUsd += c;
  }

  const totalCostUsd = roundUsd(imageCostUsd + ttsCostUsd + textCostUsd + sttCostUsd);

  return AiCostTelemetryLog.create({
    tenantId: params.tenantId,
    userId: params.userId || '',
    workspaceId: params.workspaceId || '',
    postLogId: params.postLogId || '',
    postType: params.postType,
    action: params.action,
    topic: (params.topic || '').slice(0, 240),
    creditsCharged: Math.max(0, Math.round(params.creditsCharged || 0)),
    totalCostUsd,
    costIsEstimated: anyEstimated,
    imageCostUsd: roundUsd(imageCostUsd),
    ttsCostUsd: roundUsd(ttsCostUsd),
    textCostUsd: roundUsd(textCostUsd),
    sttCostUsd: roundUsd(sttCostUsd),
    items: params.items,
  });
}

export interface TenantPnlRow {
  tenantId: string;
  tenantName: string;
  billingEmail: string;
  totalPaidUsd: number;
  totalPaidBdt: number;
  totalApiCostUsd: number;
  imageCostUsd: number;
  ttsCostUsd: number;
  textCostUsd: number;
  sttCostUsd: number;
  netProfitUsd: number;
  marginPercent: number;
  creditsUsed: number;
  creditsRemaining: number;
  jobsCount: number;
}

export interface TelemetryJobRow {
  id: string;
  tenantId: string;
  userId: string;
  postType: string;
  action: string;
  topic: string;
  creditsCharged: number;
  totalCostUsd: number;
  costIsEstimated: boolean;
  imageCostUsd: number;
  ttsCostUsd: number;
  textCostUsd: number;
  sttCostUsd: number;
  items: ICostTelemetryItem[];
  createdAt: string;
}

const USD_PER_BDT_APPROX = 1 / 125;

export async function getPerUserPnlAndTelemetry(windowDays = 30): Promise<{
  perUserPnl: TenantPnlRow[];
  recentTelemetry: TelemetryJobRow[];
}> {
  const safeDays = Math.min(365, Math.max(1, Math.round(windowDays)));
  const since = new Date(Date.now() - safeDays * 24 * 60 * 60 * 1000);

  const [logs, payments, tenants, wallets] = await Promise.all([
    AiCostTelemetryLog.find({ createdAt: { $gte: since } })
      .sort({ createdAt: -1 })
      .limit(500)
      .lean(),
    PaymentTransaction.find({
      status: 'succeeded',
      createdAt: { $gte: since },
    })
      .select({ tenantId: 1, amount: 1, currency: 1 })
      .lean(),
    Tenant.find({})
      .select({ _id: 1, name: 1, billingEmail: 1 })
      .lean(),
    CreditWallet.find({})
      .select({ tenantId: 1, subscriptionCredits: 1, topupCredits: 1, totalSpent: 1 })
      .lean(),
  ]);

  const tenantMap = new Map(
    tenants.map((t) => [
      t._id.toString(),
      { name: t.name || 'Organization', billingEmail: t.billingEmail || '' },
    ]),
  );
  const walletMap = new Map(
    wallets.map((w) => [
      w.tenantId,
      {
        remaining: (w.subscriptionCredits || 0) + (w.topupCredits || 0),
        spent: w.totalSpent || 0,
      },
    ]),
  );

  const pnlMap = new Map<string, TenantPnlRow>();
  const ensureRow = (tenantId: string): TenantPnlRow => {
    const existing = pnlMap.get(tenantId);
    if (existing) return existing;
    const meta = tenantMap.get(tenantId);
    const wallet = walletMap.get(tenantId);
    const row: TenantPnlRow = {
      tenantId,
      tenantName: meta?.name || tenantId,
      billingEmail: meta?.billingEmail || '',
      totalPaidUsd: 0,
      totalPaidBdt: 0,
      totalApiCostUsd: 0,
      imageCostUsd: 0,
      ttsCostUsd: 0,
      textCostUsd: 0,
      sttCostUsd: 0,
      netProfitUsd: 0,
      marginPercent: 0,
      creditsUsed: wallet?.spent || 0,
      creditsRemaining: wallet?.remaining || 0,
      jobsCount: 0,
    };
    pnlMap.set(tenantId, row);
    return row;
  };

  for (const p of payments) {
    const row = ensureRow(p.tenantId);
    if (p.currency === 'BDT') {
      row.totalPaidBdt += p.amount || 0;
      row.totalPaidUsd += (p.amount || 0) * USD_PER_BDT_APPROX;
    } else {
      row.totalPaidUsd += p.amount || 0;
    }
  }

  for (const log of logs) {
    const row = ensureRow(log.tenantId);
    row.jobsCount += 1;
    row.totalApiCostUsd += log.totalCostUsd || 0;
    row.imageCostUsd += log.imageCostUsd || 0;
    row.ttsCostUsd += log.ttsCostUsd || 0;
    row.textCostUsd += log.textCostUsd || 0;
    row.sttCostUsd += log.sttCostUsd || 0;
  }

  const perUserPnl = Array.from(pnlMap.values())
    .map((r) => {
      const paid = roundUsd(r.totalPaidUsd);
      const cost = roundUsd(r.totalApiCostUsd);
      const profit = roundUsd(paid - cost);
      const margin = paid > 0 ? Math.round((profit / paid) * 1000) / 10 : cost > 0 ? -100 : 0;
      return {
        ...r,
        totalPaidUsd: paid,
        totalPaidBdt: Math.round(r.totalPaidBdt * 100) / 100,
        totalApiCostUsd: cost,
        imageCostUsd: roundUsd(r.imageCostUsd),
        ttsCostUsd: roundUsd(r.ttsCostUsd),
        textCostUsd: roundUsd(r.textCostUsd),
        sttCostUsd: roundUsd(r.sttCostUsd),
        netProfitUsd: profit,
        marginPercent: margin,
      };
    })
    .sort((a, b) => b.totalApiCostUsd - a.totalApiCostUsd || b.totalPaidUsd - a.totalPaidUsd)
    .slice(0, 50);

  const recentTelemetry: TelemetryJobRow[] = logs.slice(0, 40).map((d) => ({
    id: d._id.toString(),
    tenantId: d.tenantId,
    userId: d.userId || '',
    postType: d.postType,
    action: d.action,
    topic: d.topic || '',
    creditsCharged: d.creditsCharged || 0,
    totalCostUsd: roundUsd(d.totalCostUsd || 0),
    costIsEstimated: d.costIsEstimated !== false,
    imageCostUsd: roundUsd(d.imageCostUsd || 0),
    ttsCostUsd: roundUsd(d.ttsCostUsd || 0),
    textCostUsd: roundUsd(d.textCostUsd || 0),
    sttCostUsd: roundUsd(d.sttCostUsd || 0),
    items: Array.isArray(d.items) ? d.items : [],
    createdAt: d.createdAt ? new Date(d.createdAt).toISOString() : '',
  }));

  return { perUserPnl, recentTelemetry };
}
