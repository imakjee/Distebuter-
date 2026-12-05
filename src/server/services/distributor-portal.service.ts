import crypto from 'crypto';
import { and, asc, desc, eq, gte, inArray, isNull, lte, sql } from 'drizzle-orm';
import {
  accounts,
  branches,
  claimHistory,
  claimItems,
  claims,
  companies,
  customers,
  deliveryChallans,
  distributorGoodsReceipts,
  distributorInventoryBalances,
  distributorPayments,
  distributors,
  inventoryBalances,
  notifications,
  pickLists,
  products,
  productUnits,
  receiptAllocations,
  receipts,
  returnItems,
  returns,
  salesChannelTargets,
  salesInvoiceItems,
  salesInvoices,
  salesOrderItems,
  salesOrders,
  secondaryInvoices,
  secondaryOrders,
  stockBatches,
  tradeSchemes,
  warehouses,
} from '../../db/schema.ts';
import { TenantContext } from '../../middleware/auth.ts';
import { round2 } from '../../lib/pk-validators.ts';
import { getControlAccount, postJournalEntry } from './accounting.service.ts';
import {
  computePartyPostedLedgerAndAging,
  refreshOverdueAndRiskFlags,
  todayIsoPKT,
} from './credit-control.service.ts';
import { convertToBaseUnits } from './inventory.service.ts';
import {
  assertBranchAccess,
  assertCompanyRecord,
  assertDistributorAccess,
  canViewInternalCosts,
  HttpError,
  isBranchScopedRole,
  sanitizeDistributorInventoryForTenant,
  sanitizeInvoiceForTenant,
} from './tenant-guard.ts';

// Ephemeral fallback secret for non-configured dev/test preview only; real deployments set PAYMENT_GATEWAY_WEBHOOK_SECRET.
const FALLBACK_GATEWAY_SECRET = crypto.randomBytes(32).toString('hex');

function getGatewaySecret(): string {
  const envSecret = (process.env.PAYMENT_GATEWAY_WEBHOOK_SECRET || '').trim();
  return envSecret.length >= 16 ? envSecret : FALLBACK_GATEWAY_SECRET;
}

export function computeGatewaySignature(params: {
  merchantRef: string;
  companyId: string;
  distributorId: string;
  amount: string;
  currency: string;
  provider: string;
}): string {
  const payload = [
    params.merchantRef,
    params.companyId,
    params.distributorId,
    params.amount,
    params.currency,
    params.provider,
  ].join('|');
  return crypto.createHmac('sha256', getGatewaySecret()).update(payload).digest('hex');
}

export function verifyGatewaySignature(expectedHex: string, providedHex: string): boolean {
  if (!expectedHex || !providedHex || expectedHex.length !== providedHex.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(expectedHex, 'hex'), Buffer.from(providedHex, 'hex'));
  } catch {
    return false;
  }
}

const ALLOWED_PROOF_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'application/pdf']);
const MAX_PROOF_BYTES = 1_500_000;

export function sanitizeProofAttachment(input: {
  proofFileName?: string;
  proofMimeType?: string;
  proofDataBase64?: string;
  proofUrl?: string;
}) {
  let cleanUrl: string | null = null;
  let cleanName: string | null = null;
  let cleanMime: string | null = null;
  let cleanBase64: string | null = null;
  let byteSize: number | null = null;

  if (input.proofUrl && input.proofUrl.trim()) {
    let parsed: URL;
    try {
      parsed = new URL(input.proofUrl.trim());
    } catch {
      throw new HttpError(400, 'Proof URL must be a valid https:// URL.');
    }
    if (parsed.protocol !== 'https:') {
      throw new HttpError(400, 'Only https:// URLs are permitted for IBFT proof links.');
    }
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '0.0.0.0' ||
      host.startsWith('169.254.') ||
      host.startsWith('10.') ||
      host.startsWith('192.168.')
    ) {
      throw new HttpError(400, 'Private or local network URLs are not permitted.');
    }
    cleanUrl = parsed.toString();
  }

  if (input.proofDataBase64 && input.proofDataBase64.trim()) {
    const mime = (input.proofMimeType || '').toLowerCase().trim();
    if (!ALLOWED_PROOF_MIMES.has(mime)) {
      throw new HttpError(400, 'Unsupported IBFT proof MIME type. Allowed: image/jpeg, image/png, image/webp, application/pdf.');
    }
    let raw = input.proofDataBase64.trim();
    const match = /^data:([^;]+);base64,(.*)$/s.exec(raw);
    if (match) {
      if (match[1].toLowerCase() !== mime) {
        throw new HttpError(400, 'Data URL MIME type does not match declared proofMimeType.');
      }
      raw = match[2];
    }
    if (!/^[A-Za-z0-9+/=\r\n]+$/.test(raw)) {
      throw new HttpError(400, 'Invalid base64 encoding for IBFT proof.');
    }
    const stripped = raw.replace(/[\r\n]/g, '');
    const buf = Buffer.from(stripped, 'base64');
    if (buf.length === 0) throw new HttpError(400, 'IBFT proof file cannot be empty.');
    if (buf.length > MAX_PROOF_BYTES) throw new HttpError(400, 'IBFT proof file exceeds 1.5 MB limit.');
    cleanMime = mime;
    cleanBase64 = stripped;
    byteSize = buf.length;
    cleanName = (input.proofFileName || 'ibft_proof').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
  }

  if (!cleanUrl && !cleanBase64) {
    throw new HttpError(400, 'IBFT transfer requires either an uploaded proof file or an https:// proof URL.');
  }

  return { cleanUrl, cleanName, cleanMime, cleanBase64, byteSize };
}

export async function resolveScopedDistributor(
  tx: any,
  tenant: TenantContext,
  requestedDistId?: string
): Promise<{ activeDist: any | null; distList: any[] }> {
  if (!tenant.isSuperAdmin && tenant.roleCode === 'DISTRIBUTOR') {
    if (!tenant.distributorId) {
      throw new HttpError(403, 'Forbidden: No distributor account linked to your user.');
    }
    if (requestedDistId && requestedDistId !== tenant.distributorId) {
      throw new HttpError(403, 'Forbidden: Cross-distributor portal access denied.');
    }
  }

  const allCompanyDists = await tx.select().from(distributors).where(eq(distributors.companyId, tenant.companyId));
  const distList =
    isBranchScopedRole(tenant) && tenant.branchId
      ? allCompanyDists.filter((d: any) => d.branchId === tenant.branchId)
      : allCompanyDists;

  if (requestedDistId) {
    const requestedObj = allCompanyDists.find((d: any) => d.id === requestedDistId);
    if (!requestedObj) {
      throw new HttpError(404, 'Distributor not found in active company.');
    }
    assertDistributorAccess(tenant, requestedObj.id);
    assertBranchAccess(tenant, requestedObj.branchId, 'distributor portal');
    return {
      activeDist: requestedObj,
      distList: tenant.roleCode === 'DISTRIBUTOR' && !tenant.isSuperAdmin ? [requestedObj] : distList,
    };
  }

  const activeDist =
    tenant.roleCode === 'DISTRIBUTOR' && !tenant.isSuperAdmin
      ? distList.find((d: any) => d.id === tenant.distributorId) || null
      : (tenant.distributorId ? distList.find((d: any) => d.id === tenant.distributorId) : null) || distList[0] || null;

  return {
    activeDist,
    distList: tenant.roleCode === 'DISTRIBUTOR' && !tenant.isSuperAdmin ? (activeDist ? [activeDist] : []) : distList,
  };
}

export async function getDistributorPortalOverview(
  tx: any,
  tenant: TenantContext,
  requestedDistId?: string
) {
  const { activeDist, distList } = await resolveScopedDistributor(tx, tenant, requestedDistId);
  const cid = tenant.companyId;
  const todayStr = todayIsoPKT();

  if (!activeDist) {
    return {
      distributor: null,
      allDistributors: [],
      orders: [],
      orderTracking: [],
      invoices: [],
      deliveries: [],
      receipts: [],
      payments: [],
      depositAccounts: [],
      catalogue: [],
      distributorInventory: [],
      pendingPrimaryReceipts: [],
      eligibleSchemes: [],
      schemeClaims: [],
      returnRequests: [],
      creditSummary: null,
      outstandingAlerts: [],
      performanceReport: null,
      secondarySummary: { ordersCount: 0, invoicesCount: 0, netSales: 0, retailerOutstanding: 0 },
    };
  }

  const [
    orders,
    invoices,
    recs,
    portalPayments,
    prods,
    stockRows,
    distInvRows,
    distGrnRows,
    secOrdersRows,
    secInvRows,
    distCustRows,
    allSchemes,
    distClaims,
    distReturns,
    challans,
    picks,
    bankCashAccounts,
    ledgerAndAging,
    unreadAlerts,
  ] = await Promise.all([
    tx
      .select()
      .from(salesOrders)
      .where(and(eq(salesOrders.companyId, cid), eq(salesOrders.distributorId, activeDist.id)))
      .orderBy(desc(salesOrders.createdAt)),
    tx
      .select()
      .from(salesInvoices)
      .where(and(eq(salesInvoices.companyId, cid), eq(salesInvoices.distributorId, activeDist.id)))
      .orderBy(desc(salesInvoices.createdAt)),
    tx
      .select()
      .from(receipts)
      .where(and(eq(receipts.companyId, cid), eq(receipts.distributorId, activeDist.id)))
      .orderBy(desc(receipts.createdAt)),
    tx
      .select({
        id: distributorPayments.id,
        paymentNumber: distributorPayments.paymentNumber,
        paymentChannel: distributorPayments.paymentChannel,
        gatewayProvider: distributorPayments.gatewayProvider,
        gatewayMerchantRef: distributorPayments.gatewayMerchantRef,
        gatewayTransactionRef: distributorPayments.gatewayTransactionRef,
        depositAccountId: distributorPayments.depositAccountId,
        bankName: distributorPayments.bankName,
        senderAccountTitle: distributorPayments.senderAccountTitle,
        senderAccountNo: distributorPayments.senderAccountNo,
        senderIban: distributorPayments.senderIban,
        ibftTransactionId: distributorPayments.ibftTransactionId,
        transferDate: distributorPayments.transferDate,
        amount: distributorPayments.amount,
        currency: distributorPayments.currency,
        invoiceIds: distributorPayments.invoiceIds,
        proofFileName: distributorPayments.proofFileName,
        proofMimeType: distributorPayments.proofMimeType,
        proofUrl: distributorPayments.proofUrl,
        notes: distributorPayments.notes,
        status: distributorPayments.status,
        receiptId: distributorPayments.receiptId,
        journalEntryId: distributorPayments.journalEntryId,
        verifiedAt: distributorPayments.verifiedAt,
        verificationNotes: distributorPayments.verificationNotes,
        rejectionReason: distributorPayments.rejectionReason,
        createdAt: distributorPayments.createdAt,
      })
      .from(distributorPayments)
      .where(and(eq(distributorPayments.companyId, cid), eq(distributorPayments.distributorId, activeDist.id)))
      .orderBy(desc(distributorPayments.createdAt)),
    tx
      .select({
        id: products.id,
        sku: products.sku,
        name: products.name,
        baseUnitId: products.baseUnitId,
        distributorPrice: products.distributorPrice,
        mrp: products.mrp,
        gstRate: products.gstRate,
      })
      .from(products)
      .where(and(eq(products.companyId, cid), eq(products.status, 'ACTIVE'))),
    tx
      .select({
        productId: inventoryBalances.productId,
        availableQty: sql<string>`SUM(${inventoryBalances.availableQty})`,
      })
      .from(inventoryBalances)
      .where(eq(inventoryBalances.companyId, cid))
      .groupBy(inventoryBalances.productId),
    tx
      .select()
      .from(distributorInventoryBalances)
      .where(and(eq(distributorInventoryBalances.companyId, cid), eq(distributorInventoryBalances.distributorId, activeDist.id))),
    tx
      .select({ salesInvoiceId: distributorGoodsReceipts.salesInvoiceId })
      .from(distributorGoodsReceipts)
      .where(and(eq(distributorGoodsReceipts.companyId, cid), eq(distributorGoodsReceipts.distributorId, activeDist.id))),
    tx
      .select()
      .from(secondaryOrders)
      .where(and(eq(secondaryOrders.companyId, cid), eq(secondaryOrders.distributorId, activeDist.id))),
    tx
      .select()
      .from(secondaryInvoices)
      .where(and(eq(secondaryInvoices.companyId, cid), eq(secondaryInvoices.distributorId, activeDist.id))),
    tx
      .select({ secondaryBalance: customers.secondaryBalance })
      .from(customers)
      .where(and(eq(customers.companyId, cid), eq(customers.distributorId, activeDist.id))),
    tx
      .select()
      .from(tradeSchemes)
      .where(
        and(
          eq(tradeSchemes.companyId, cid),
          eq(tradeSchemes.status, 'APPROVED'),
          lte(tradeSchemes.startDate, todayStr),
          gte(tradeSchemes.endDate, todayStr)
        )
      ),
    tx
      .select()
      .from(claims)
      .where(and(eq(claims.companyId, cid), eq(claims.distributorId, activeDist.id)))
      .orderBy(desc(claims.createdAt)),
    tx
      .select()
      .from(returns)
      .where(and(eq(returns.companyId, cid), eq(returns.distributorId, activeDist.id)))
      .orderBy(desc(returns.createdAt)),
    tx
      .select()
      .from(deliveryChallans)
      .where(eq(deliveryChallans.companyId, cid))
      .orderBy(desc(deliveryChallans.dispatchAt)),
    tx
      .select()
      .from(pickLists)
      .where(eq(pickLists.companyId, cid)),
    tx
      .select({
        id: accounts.id,
        accountCode: accounts.accountCode,
        accountName: accounts.accountName,
        subType: accounts.subType,
      })
      .from(accounts)
      .where(and(eq(accounts.companyId, cid), eq(accounts.accountType, 'ASSET'), eq(accounts.isPostable, true)))
      .orderBy(asc(accounts.accountCode)),
    computePartyPostedLedgerAndAging(tx, cid, 'DISTRIBUTOR', activeDist.id, todayStr, 'DUE_DATE'),
    tx
      .select()
      .from(notifications)
      .where(eq(notifications.companyId, cid))
      .orderBy(desc(notifications.createdAt))
      .limit(40),
  ]);

  const orderIds = new Set(orders.map((o: any) => o.id));
  const invIds = new Set(invoices.map((i: any) => i.id));
  const distChallans = challans.filter(
    (c: any) => (c.salesOrderId && orderIds.has(c.salesOrderId)) || (c.salesInvoiceId && invIds.has(c.salesInvoiceId))
  );
  const challanByOrder = new Map<string, any>();
  const challanByInv = new Map<string, any>();
  for (const ch of distChallans) {
    if (ch.salesOrderId) challanByOrder.set(ch.salesOrderId, ch);
    if (ch.salesInvoiceId) challanByInv.set(ch.salesInvoiceId, ch);
  }
  const pickByOrder = new Map<string, any>();
  for (const p of picks) {
    if (p.salesOrderId && orderIds.has(p.salesOrderId)) pickByOrder.set(p.salesOrderId, p);
  }
  const invByOrder = new Map<string, any>();
  for (const inv of invoices) {
    if (inv.salesOrderId) invByOrder.set(inv.salesOrderId, inv);
  }

  const orderTracking = orders.map((o: any) => {
    const pick = pickByOrder.get(o.id);
    const inv = invByOrder.get(o.id);
    const ch = challanByOrder.get(o.id) || (inv ? challanByInv.get(inv.id) : null);
    let stage = o.status;
    if (ch?.status === 'DELIVERED' || ch?.status === 'SHORT_DELIVERED') stage = ch.status;
    else if (ch) stage = ch.status;
    else if (inv) stage = 'INVOICED';
    else if (pick) stage = `PICKING_${pick.status}`;

    return {
      orderId: o.id,
      orderNumber: o.orderNumber,
      orderDate: o.orderDate,
      orderSource: o.orderSource,
      netTotal: Number(o.netTotal),
      orderStatus: o.status,
      pickStatus: pick?.status || null,
      invoiceId: inv?.id || null,
      invoiceNumber: inv?.invoiceNumber || null,
      paymentStatus: inv?.paymentStatus || null,
      challanId: ch?.id || null,
      challanNumber: ch?.challanNumber || null,
      deliveryStatus: ch?.status || null,
      driverName: ch?.driverName || null,
      vehicleNo: ch?.vehicleNo || null,
      scheduledDeliveryDate: ch?.scheduledDeliveryDate || null,
      deliveredAt: ch?.deliveredAt || null,
      podReceiverName: ch?.podReceiverName || null,
      trackingStage: stage,
    };
  });

  const stockMap = new Map<string, number>(stockRows.map((s: any) => [s.productId, Number(s.availableQty)]));
  const prodMap = new Map<string, any>(prods.map((p: any) => [p.id, p]));
  const receivedInvIds = new Set(distGrnRows.map((g: any) => g.salesInvoiceId));
  const showCosts = canViewInternalCosts(tenant);
  const safeInvoices = invoices.map((i: any) => sanitizeInvoiceForTenant(tenant, i));
  const pendingPrimaryReceipts = safeInvoices.filter((i: any) => i.status === 'POSTED' && !receivedInvIds.has(i.id));

  const distributorInventory = distInvRows.map((b: any) => {
    const p = prodMap.get(b.productId);
    const enriched = {
      ...b,
      sku: p?.sku || '',
      productName: p?.name || '',
      ...(showCosts ? { stockValue: round2(Number(b.availableQty) * Number(b.weightedAvgCost)) } : {}),
    };
    return sanitizeDistributorInventoryForTenant(tenant, enriched);
  });

  const catalogue = prods.map((p: any) => ({
    ...p,
    availableQty: stockMap.get(p.id) ?? 0,
  }));

  const eligibleSchemes = allSchemes
    .filter((s: any) => {
      if (s.partyScope && !['ALL', 'DISTRIBUTOR', 'TERRITORY'].includes(s.partyScope)) return false;
      if (s.branchId && s.branchId !== activeDist.branchId) return false;
      if (s.distributorId && s.distributorId !== activeDist.id) return false;
      if (s.territoryId && activeDist.territoryId && s.territoryId !== activeDist.territoryId) return false;
      return true;
    })
    .map((s: any) => ({
      ...s,
      schemeName: s.name,
      remainingBudget: s.budgetAmount ? round2(Math.max(0, Number(s.budgetAmount) - Number(s.utilizedBudget || 0))) : null,
    }));

  const depositAccounts = bankCashAccounts.filter((a: any) =>
    ['1010', '1020', '1021', '1022'].includes(a.accountCode) || a.subType === 'CASH' || a.subType === 'BANK'
  );

  const creditLimit = Number(activeDist.creditLimit || 0);
  const overrideAmt =
    activeDist.creditOverrideUntil && String(activeDist.creditOverrideUntil) >= todayStr
      ? Number(activeDist.creditOverrideAmount || 0)
      : 0;
  const effectiveLimit = round2(creditLimit + overrideAmt);
  const currentBalance = Number(activeDist.currentBalance || 0);
  const availableCredit = round2(Math.max(0, effectiveLimit - currentBalance));
  const utilizationPct = effectiveLimit > 0 ? round2((currentBalance / effectiveLimit) * 100) : 0;

  const creditSummary = {
    creditLimit,
    overrideAmount: overrideAmt,
    creditOverrideUntil: activeDist.creditOverrideUntil || null,
    effectiveLimit,
    currentBalance,
    postedBalance: ledgerAndAging.postedOutstanding,
    availableCredit,
    utilizationPct,
    creditHold: Boolean(activeDist.creditHold),
    creditHoldReason: activeDist.creditHoldReason || null,
    isOverdue: Boolean(activeDist.isOverdue) || ledgerAndAging.aging.totalOverdue > 0,
    overdueAmount: round2(ledgerAndAging.aging.totalOverdue),
    maxOverdueDays: ledgerAndAging.aging.maxOverdueDays,
    riskCategory: activeDist.riskCategory || 'LOW',
    aging: ledgerAndAging.aging,
  };

  const outstandingAlerts: { severity: 'CRITICAL' | 'WARNING' | 'INFO'; code: string; title: string; message: string }[] = [];
  if (activeDist.creditHold) {
    outstandingAlerts.push({
      severity: 'CRITICAL',
      code: 'CREDIT_HOLD',
      title: 'Account on Credit Hold',
      message: activeDist.creditHoldReason || 'New orders are paused until overdue balance is cleared.',
    });
  }
  if (ledgerAndAging.aging.totalOverdue > 0) {
    outstandingAlerts.push({
      severity: ledgerAndAging.aging.maxOverdueDays >= 30 ? 'CRITICAL' : 'WARNING',
      code: 'OVERDUE_INVOICES',
      title: `Rs. ${round2(ledgerAndAging.aging.totalOverdue).toLocaleString()} Overdue`,
      message: `${ledgerAndAging.openDocuments.filter((d) => d.isOverdue).length} invoice(s) past due (oldest ${ledgerAndAging.aging.maxOverdueDays} days).`,
    });
  }
  if (utilizationPct >= 85) {
    outstandingAlerts.push({
      severity: utilizationPct >= 100 ? 'CRITICAL' : 'WARNING',
      code: 'HIGH_CREDIT_UTILIZATION',
      title: `Credit Utilization at ${utilizationPct}%`,
      message: `Available credit remaining: Rs. ${availableCredit.toLocaleString()}. Clear pending invoices via Gateway or IBFT.`,
    });
  }
  const upcomingDocs = ledgerAndAging.openDocuments.filter((d) => !d.isOverdue && d.daysPastDue >= -7);
  if (upcomingDocs.length > 0) {
    outstandingAlerts.push({
      severity: 'INFO',
      code: 'UPCOMING_DUE',
      title: `${upcomingDocs.length} Invoice(s) Due Within 7 Days`,
      message: `Total due soon: Rs. ${round2(upcomingDocs.reduce((s, d) => s + d.remainingAmount, 0)).toLocaleString()}.`,
    });
  }

  for (const n of unreadAlerts) {
    if (n.isRead) continue;
    const isOwnPrivate = n.userId === tenant.userId;
    const isActiveDistAlert = n.userId === null && n.entityId === activeDist.id;
    const isInternalBroadcast =
      showCosts && n.userId === null && (n.category === 'PAYMENT' || n.category === 'CREDIT_LIMIT');
    if (isOwnPrivate || isActiveDistAlert || isInternalBroadcast) {
      outstandingAlerts.push({
        severity: (n.severity as any) || 'INFO',
        code: n.category,
        title: n.title,
        message: n.message,
      });
    }
  }

  const performanceReport = await buildDistributorPerformanceReport(tx, cid, activeDist.id, 6, {
    invoices,
    receipts: recs,
    returns: distReturns,
    secInvoices: secInvRows,
    prods,
  });

  return {
    distributor: activeDist,
    allDistributors: distList,
    orders,
    orderTracking,
    invoices: safeInvoices,
    deliveries: distChallans,
    receipts: recs,
    payments: portalPayments,
    depositAccounts,
    catalogue,
    distributorInventory,
    pendingPrimaryReceipts,
    eligibleSchemes,
    schemeClaims: distClaims,
    returnRequests: distReturns,
    creditSummary,
    outstandingAlerts,
    performanceReport,
    secondarySummary: {
      ordersCount: secOrdersRows.length,
      invoicesCount: secInvRows.length,
      netSales: round2(secInvRows.reduce((s: number, i: any) => s + Number(i.netTotal), 0)),
      retailerOutstanding: round2(distCustRows.reduce((s: number, c: any) => s + Number(c.secondaryBalance || 0), 0)),
    },
  };
}

export async function buildDistributorPerformanceReport(
  tx: any,
  companyId: string,
  distributorId: string,
  months = 6,
  preloaded?: { invoices?: any[]; receipts?: any[]; returns?: any[]; secInvoices?: any[]; prods?: any[] }
) {
  const [invRows, recRows, retRows, secInvRows, targetRows, invItemRows, prodRows] = await Promise.all([
    preloaded?.invoices
      ? Promise.resolve(preloaded.invoices)
      : tx.select().from(salesInvoices).where(and(eq(salesInvoices.companyId, companyId), eq(salesInvoices.distributorId, distributorId))),
    preloaded?.receipts
      ? Promise.resolve(preloaded.receipts)
      : tx.select().from(receipts).where(and(eq(receipts.companyId, companyId), eq(receipts.distributorId, distributorId))),
    preloaded?.returns
      ? Promise.resolve(preloaded.returns)
      : tx.select().from(returns).where(and(eq(returns.companyId, companyId), eq(returns.distributorId, distributorId))),
    preloaded?.secInvoices
      ? Promise.resolve(preloaded.secInvoices)
      : tx.select().from(secondaryInvoices).where(and(eq(secondaryInvoices.companyId, companyId), eq(secondaryInvoices.distributorId, distributorId))),
    tx
      .select()
      .from(salesChannelTargets)
      .where(and(eq(salesChannelTargets.companyId, companyId), eq(salesChannelTargets.distributorId, distributorId))),
    tx
      .select({
        id: salesInvoiceItems.id,
        salesInvoiceId: salesInvoiceItems.salesInvoiceId,
        productId: salesInvoiceItems.productId,
        batchId: salesInvoiceItems.batchId,
        baseQty: salesInvoiceItems.baseQty,
        freeBaseQty: salesInvoiceItems.freeBaseQty,
        isFreeItem: salesInvoiceItems.isFreeItem,
        appliedSchemeId: salesInvoiceItems.appliedSchemeId,
        unitPrice: salesInvoiceItems.unitPrice,
        costPrice: salesInvoiceItems.costPrice,
        taxAmount: salesInvoiceItems.taxAmount,
        lineTotal: salesInvoiceItems.lineTotal,
      })
      .from(salesInvoiceItems)
      .innerJoin(salesInvoices, eq(salesInvoiceItems.salesInvoiceId, salesInvoices.id))
      .where(and(eq(salesInvoices.companyId, companyId), eq(salesInvoices.distributorId, distributorId))),
    preloaded?.prods
      ? Promise.resolve(preloaded.prods)
      : tx.select({ id: products.id, sku: products.sku, name: products.name }).from(products).where(eq(products.companyId, companyId)),
  ]);

  const postedInvs = invRows.filter((i: any) => i.status === 'POSTED');
  const invIdSet = new Set(postedInvs.map((i: any) => i.id));
  const primaryGross = round2(postedInvs.reduce((s: number, i: any) => s + Number(i.netTotal), 0));
  const approvedReturns = round2(
    retRows.filter((r: any) => r.status === 'APPROVED').reduce((s: number, r: any) => s + Number(r.totalAmount), 0)
  );
  const netPrimaryIntake = round2(primaryGross - approvedReturns);
  const totalCollected = round2(recRows.reduce((s: number, r: any) => s + Number(r.amount), 0));
  const collectionRatePct = primaryGross > 0 ? round2((totalCollected / primaryGross) * 100) : 100;
  const secondarySales = round2(secInvRows.reduce((s: number, i: any) => s + Number(i.netTotal), 0));
  const sellThroughPct = netPrimaryIntake > 0 ? round2((secondarySales / netPrimaryIntake) * 100) : 0;

  const currentMonth = todayIsoPKT().slice(0, 7);
  const monthTarget = round2(
    targetRows
      .filter((t: any) => t.periodMonth === currentMonth)
      .reduce((s: number, t: any) => s + Number(t.targetAmount), 0)
  );
  const monthPrimary = round2(
    postedInvs
      .filter((i: any) => String(i.invoiceDate).startsWith(currentMonth))
      .reduce((s: number, i: any) => s + Number(i.netTotal), 0)
  );
  const targetAchievementPct = monthTarget > 0 ? round2((monthPrimary / monthTarget) * 100) : null;

  // Build month trend
  const now = new Date();
  const monthBuckets: string[] = [];
  for (let i = months - 1; i >= 0; i--) {
    const dt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    monthBuckets.push(dt.toISOString().slice(0, 7));
  }

  const monthlyTrend = monthBuckets.map((ym) => {
    const pVal = round2(
      postedInvs.filter((i: any) => String(i.invoiceDate).startsWith(ym)).reduce((s: number, i: any) => s + Number(i.netTotal), 0)
    );
    const sVal = round2(
      secInvRows.filter((i: any) => String(i.invoiceDate).startsWith(ym)).reduce((s: number, i: any) => s + Number(i.netTotal), 0)
    );
    const cVal = round2(
      recRows.filter((r: any) => String(r.receiptDate).startsWith(ym)).reduce((s: number, r: any) => s + Number(r.amount), 0)
    );
    return { month: ym, primaryIntake: pVal, secondarySales: sVal, collections: cVal };
  });

  // Top SKUs
  const prodMap = new Map<string, any>(prodRows.map((p: any) => [p.id, p]));
  const skuAgg = new Map<string, { productId: string; sku: string; name: string; totalQtyBase: number; totalValue: number }>();
  for (const line of invItemRows) {
    if (!invIdSet.has(line.salesInvoiceId)) continue;
    const prod = prodMap.get(line.productId);
    const prev = skuAgg.get(line.productId) || {
      productId: line.productId,
      sku: prod?.sku || '',
      name: prod?.name || 'SKU',
      totalQtyBase: 0,
      totalValue: 0,
    };
    prev.totalQtyBase += Number(line.baseQty || 0);
    prev.totalValue = round2(prev.totalValue + Number(line.lineTotal || 0));
    skuAgg.set(line.productId, prev);
  }
  const topSkus = Array.from(skuAgg.values())
    .sort((a, b) => b.totalValue - a.totalValue)
    .slice(0, 8);

  return {
    summary: {
      invoiceCount: postedInvs.length,
      primaryGross,
      approvedReturns,
      netPrimaryIntake,
      secondarySales,
      sellThroughPct,
      totalCollected,
      collectionRatePct,
      currentMonth,
      currentMonthPrimary: monthPrimary,
      currentMonthTarget: monthTarget,
      targetAchievementPct,
    },
    monthlyTrend,
    topSkus,
  };
}

export async function applyDistributorPaymentReceipt(
  tx: any,
  params: {
    companyId: string;
    branchId: string;
    distributor: any;
    depositAccountId: string;
    amount: number;
    paymentMethod: 'ONLINE' | 'BANK_TRANSFER';
    receiptDate: string;
    referenceNo: string;
    notes: string;
    invoiceIds?: string[] | null;
    idempotencyKey: string;
    actorUserId: string;
    actorName?: string | null;
  }
) {
  const arAccount = await getControlAccount(tx, params.companyId, 'AR');

  const je = await postJournalEntry(tx, {
    companyId: params.companyId,
    branchId: params.branchId,
    voucherType: 'RV',
    entryDate: params.receiptDate,
    description: params.notes,
    referenceType: 'DISTRIBUTOR_PORTAL_PAYMENT',
    referenceId: params.distributor.id,
    createdBy: params.actorUserId,
    lines: [
      {
        accountId: params.depositAccountId,
        debit: params.amount,
        credit: 0,
        narration: `${params.paymentMethod} settlement (${params.referenceNo})`,
      },
      {
        accountId: arAccount.id,
        partyType: 'DISTRIBUTOR',
        partyId: params.distributor.id,
        debit: 0,
        credit: params.amount,
        narration: `AR settlement (${params.distributor.businessName})`,
      },
    ],
  });

  const [rec] = await tx
    .insert(receipts)
    .values({
      companyId: params.companyId,
      branchId: params.branchId,
      receiptNumber: `DP-RV-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`,
      distributorId: params.distributor.id,
      salesInvoiceId: params.invoiceIds?.[0] ?? null,
      accountId: params.depositAccountId,
      paymentMethod: params.paymentMethod,
      amount: params.amount.toFixed(2),
      receiptDate: params.receiptDate,
      referenceNo: params.referenceNo,
      notes: params.notes,
      journalEntryId: je.id,
      idempotencyKey: params.idempotencyKey,
      createdBy: params.actorUserId,
    })
    .returning();

  // Allocate against specified open invoices first, then FIFO open invoices
  const openInvs = await tx
    .select()
    .from(salesInvoices)
    .where(
      and(
        eq(salesInvoices.companyId, params.companyId),
        eq(salesInvoices.distributorId, params.distributor.id),
        eq(salesInvoices.status, 'POSTED')
      )
    )
    .orderBy(asc(salesInvoices.invoiceDate), asc(salesInvoices.createdAt))
    .for('update');

  const preferredSet = new Set(params.invoiceIds || []);
  const orderedOpen = [
    ...openInvs.filter((i: any) => preferredSet.has(i.id) && i.paymentStatus !== 'PAID'),
    ...openInvs.filter((i: any) => !preferredSet.has(i.id) && i.paymentStatus !== 'PAID'),
  ];

  let unallocated = round2(params.amount);
  for (const inv of orderedOpen) {
    if (unallocated <= 0.009) break;
    const paidAlready = Number(inv.paidAmount || 0);
    const remainingInv = round2(Math.max(0, Number(inv.netTotal) - paidAlready));
    if (remainingInv <= 0) continue;

    const alloc = round2(Math.min(unallocated, remainingInv));
    const nextPaid = round2(paidAlready + alloc);
    const nextStatus = nextPaid + 0.01 >= Number(inv.netTotal) ? 'PAID' : 'PARTIAL';

    await tx
      .update(salesInvoices)
      .set({ paidAmount: nextPaid.toFixed(2), paymentStatus: nextStatus })
      .where(eq(salesInvoices.id, inv.id));

    await tx.insert(receiptAllocations).values({
      companyId: params.companyId,
      receiptId: rec.id,
      salesInvoiceId: inv.id,
      allocatedAmount: alloc.toFixed(2),
    });

    unallocated = round2(unallocated - alloc);
  }

  // Update distributor balance
  const newBal = round2(Number(params.distributor.currentBalance) - params.amount);
  await tx
    .update(distributors)
    .set({ currentBalance: newBal.toFixed(2), updatedAt: new Date() })
    .where(eq(distributors.id, params.distributor.id));

  await refreshOverdueAndRiskFlags(tx, params.companyId, {
    partyType: 'DISTRIBUTOR',
    partyId: params.distributor.id,
    actorId: params.actorUserId,
    actorName: params.actorName || 'Distributor Portal',
    createAlerts: false,
  });

  return { receipt: rec, journalEntry: je, newBalance: newBal };
}

export async function resolveDepositAccountForPortal(tx: any, companyId: string, requestedAccountId?: string | null) {
  if (requestedAccountId) {
    const acc = await assertCompanyRecord<any>(tx, accounts, requestedAccountId, companyId, 'Deposit bank/cash account');
    if (acc.accountType !== 'ASSET') {
      throw new HttpError(400, 'Deposit account must be a Bank/Cash ASSET account.');
    }
    return acc;
  }
  const [bankAcc] = await tx
    .select()
    .from(accounts)
    .where(and(eq(accounts.companyId, companyId), eq(accounts.accountType, 'ASSET'), eq(accounts.subType, 'BANK'), eq(accounts.isPostable, true)))
    .orderBy(asc(accounts.accountCode))
    .limit(1);
  if (bankAcc) return bankAcc;

  const [cashAcc] = await tx
    .select()
    .from(accounts)
    .where(and(eq(accounts.companyId, companyId), eq(accounts.accountType, 'ASSET'), eq(accounts.isPostable, true)))
    .orderBy(asc(accounts.accountCode))
    .limit(1);
  if (!cashAcc) throw new HttpError(400, 'No active Bank/Cash account configured in Chart of Accounts.');
  return cashAcc;
}

export async function getDistributorInvoiceDownloadData(
  tx: any,
  tenant: TenantContext,
  invoiceId: string
) {
  const inv = await assertCompanyRecord<any>(tx, salesInvoices, invoiceId, tenant.companyId, 'Sales invoice');
  if (!inv.distributorId) {
    throw new HttpError(403, 'Forbidden: Requested invoice is not a distributor invoice.');
  }
  assertDistributorAccess(tenant, inv.distributorId);
  assertBranchAccess(tenant, inv.branchId, 'distributor invoice download');

  const [comp] = await tx.select().from(companies).where(eq(companies.id, tenant.companyId)).limit(1);
  const [branch] = await tx.select().from(branches).where(eq(branches.id, inv.branchId)).limit(1);
  const [dist] = await tx.select().from(distributors).where(eq(distributors.id, inv.distributorId)).limit(1);
  const [order] = inv.salesOrderId
    ? await tx.select().from(salesOrders).where(eq(salesOrders.id, inv.salesOrderId)).limit(1)
    : [null];

  const items = await tx
    .select({
      id: salesInvoiceItems.id,
      productId: salesInvoiceItems.productId,
      sku: products.sku,
      productName: products.name,
      gstRate: products.gstRate,
      batchId: salesInvoiceItems.batchId,
      batchNumber: stockBatches.batchNumber,
      expiryDate: stockBatches.expiryDate,
      baseQty: salesInvoiceItems.baseQty,
      freeBaseQty: salesInvoiceItems.freeBaseQty,
      isFreeItem: salesInvoiceItems.isFreeItem,
      unitPrice: salesInvoiceItems.unitPrice,
      taxAmount: salesInvoiceItems.taxAmount,
      lineTotal: salesInvoiceItems.lineTotal,
    })
    .from(salesInvoiceItems)
    .innerJoin(products, eq(salesInvoiceItems.productId, products.id))
    .innerJoin(stockBatches, eq(salesInvoiceItems.batchId, stockBatches.id))
    .where(eq(salesInvoiceItems.salesInvoiceId, inv.id));

  const challans = await tx
    .select()
    .from(deliveryChallans)
    .where(and(eq(deliveryChallans.companyId, tenant.companyId), eq(deliveryChallans.salesInvoiceId, inv.id)));

  const allocs = await tx
    .select({
      receiptId: receiptAllocations.receiptId,
      allocatedAmount: receiptAllocations.allocatedAmount,
      receiptNumber: receipts.receiptNumber,
      receiptDate: receipts.receiptDate,
      paymentMethod: receipts.paymentMethod,
      referenceNo: receipts.referenceNo,
    })
    .from(receiptAllocations)
    .innerJoin(receipts, eq(receiptAllocations.receiptId, receipts.id))
    .where(and(eq(receiptAllocations.companyId, tenant.companyId), eq(receiptAllocations.salesInvoiceId, inv.id)));

  return {
    company: comp ? { name: comp.legalName || comp.name, ntn: comp.ntn, strn: comp.strn, address: comp.headOfficeAddress, phone: comp.phone } : null,
    branch: branch ? { name: branch.name, code: branch.code, city: branch.city } : null,
    distributor: dist ? { id: dist.id, code: dist.code, businessName: dist.businessName, ownerName: dist.ownerName, ntn: dist.ntn, strn: dist.strn, cnic: dist.cnic, city: dist.city, address: dist.address, phone: dist.phone } : null,
    invoice: sanitizeInvoiceForTenant(tenant, inv),
    salesOrder: order,
    items,
    deliveries: challans,
    paymentAllocations: allocs,
  };
}
