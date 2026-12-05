import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import {
  claimSettlements,
  claims,
  creditControlEvents,
  creditControlPolicies,
  customers,
  distributors,
  notifications,
  paymentFollowups,
  payments,
  purchases,
  receiptAllocations,
  receipts,
  returns,
  salesInvoices,
  suppliers,
} from '../../db/schema.ts';
import { round2 } from '../../lib/pk-validators.ts';
import { TenantContext } from '../../middleware/auth.ts';
import { HttpError } from './tenant-guard.ts';

export type CreditPartyType = 'DISTRIBUTOR' | 'CUSTOMER';
export type LedgerPartyType = 'DISTRIBUTOR' | 'CUSTOMER' | 'SUPPLIER';
export type AgingBasis = 'INVOICE_DATE' | 'DUE_DATE';
export type ApprovalTier = 'TIER_1' | 'TIER_2' | 'TIER_3';
export type RiskCategory = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

export interface AgingBreakdown {
  d0_30: number;
  d31_60: number;
  d61_90: number;
  d90Plus: number;
  notYetDue: number;
  overdue0_30: number;
  overdue31_60: number;
  overdue61_90: number;
  overdue90Plus: number;
  totalOpenInvoices: number;
  totalOverdue: number;
  maxOverdueDays: number;
}

export interface LedgerEntryRow {
  id: string;
  entryDate: string;
  docNumber: string;
  docType:
    | 'OPENING_BALANCE'
    | 'SALES_INVOICE_CREDIT'
    | 'SALES_INVOICE_CASH'
    | 'RECEIPT'
    | 'RETURN_CREDIT_NOTE'
    | 'CLAIM_CREDIT_NOTE'
    | 'PURCHASE_GRN'
    | 'SUPPLIER_PAYMENT'
    | 'PURCHASE_RETURN_DEBIT';
  debit: number;
  credit: number;
  runningBalance: number;
  dueDate: string | null;
  status: string | null;
  reference: string | null;
  narration: string;
  createdAt: string;
}

export interface OpenDocumentAgingItem {
  id: string;
  docNumber: string;
  docDate: string;
  dueDate: string;
  netTotal: number;
  paidAmount: number;
  remainingAmount: number;
  paymentStatus: string;
  invoiceAgeDays: number;
  daysPastDue: number;
  isOverdue: boolean;
  bucket: '0-30' | '31-60' | '61-90' | '90+';
}

export interface PartyLedgerAndAgingResult {
  partyType: LedgerPartyType;
  partyId: string;
  partyCode: string;
  partyName: string;
  branchId: string | null;
  creditLimit: number;
  creditDays: number;
  openingBalance: number;
  postedOutstanding: number;
  storedBalance: number;
  balanceVariance: number;
  totalDebits: number;
  totalCredits: number;
  availableCredit: number;
  creditOverrideUntil: string | null;
  creditOverrideAmount: number;
  hasActiveOverride: boolean;
  aging: AgingBreakdown;
  openDocuments: OpenDocumentAgingItem[];
  ledgerEntries: LedgerEntryRow[];
}

export function todayIsoPKT(): string {
  // Asia/Karachi is fixed UTC+5
  const now = new Date(Date.now() + 5 * 60 * 60 * 1000);
  return now.toISOString().slice(0, 10);
}

export function addDaysIso(dateStr: string, days: number): string {
  const ms = new Date(`${dateStr}T00:00:00Z`).getTime();
  if (Number.isNaN(ms)) return dateStr;
  return new Date(ms + days * 86_400_000).toISOString().slice(0, 10);
}

export function diffDaysIso(fromDateStr: string, toDateStr: string): number {
  const fromMs = new Date(`${fromDateStr}T00:00:00Z`).getTime();
  const toMs = new Date(`${toDateStr}T00:00:00Z`).getTime();
  if (Number.isNaN(fromMs) || Number.isNaN(toMs)) return 0;
  return Math.floor((toMs - fromMs) / 86_400_000);
}

export async function getOrCreateCreditPolicy(tx: any, companyId: string, branchId?: string | null) {
  if (branchId) {
    const [branchPolicy] = await tx
      .select()
      .from(creditControlPolicies)
      .where(and(eq(creditControlPolicies.companyId, companyId), eq(creditControlPolicies.branchId, branchId)))
      .limit(1);
    if (branchPolicy) return branchPolicy;
  }

  const [companyPolicy] = await tx
    .select()
    .from(creditControlPolicies)
    .where(and(eq(creditControlPolicies.companyId, companyId), isNull(creditControlPolicies.branchId)))
    .limit(1);

  if (companyPolicy) return companyPolicy;

  const [created] = await tx
    .insert(creditControlPolicies)
    .values({
      companyId,
      branchId: null,
      defaultCustomerCreditDays: 30,
      defaultDistributorCreditDays: 30,
      defaultSupplierCreditDays: 30,
      graceDays: 0,
      blockSalesOnCreditHold: true,
      blockSalesOnOverdue: true,
      autoHoldDaysOverdue: 60,
      autoHoldOnLimitBreach: false,
      tier1ReleaseLimit: '50000.00',
      tier2ReleaseLimit: '200000.00',
      tier1LimitIncrease: '100000.00',
      tier2LimitIncrease: '500000.00',
    })
    .returning();
  return created;
}

export function determineApprovalTier(
  amount: number,
  policy: any,
  mode: 'RELEASE' | 'LIMIT_INCREASE'
): ApprovalTier {
  const t1 = Number(mode === 'LIMIT_INCREASE' ? policy.tier1LimitIncrease : policy.tier1ReleaseLimit);
  const t2 = Number(mode === 'LIMIT_INCREASE' ? policy.tier2LimitIncrease : policy.tier2ReleaseLimit);
  if (amount <= t1) return 'TIER_1';
  if (amount <= t2) return 'TIER_2';
  return 'TIER_3';
}

export function canRoleApproveTier(tenant: Pick<TenantContext, 'isSuperAdmin' | 'roleCode'>, tier: ApprovalTier): boolean {
  if (tenant.isSuperAdmin) return true;
  const code = tenant.roleCode;
  if (code === 'SUPER_ADMIN' || code === 'GROUP_ADMIN' || code === 'COMPANY_ADMIN' || code === 'GENERAL_MANAGER') {
    return true;
  }
  if (tier === 'TIER_3') {
    return false;
  }
  if (tier === 'TIER_2') {
    return code === 'REGIONAL_MANAGER';
  }
  return ['REGIONAL_MANAGER', 'BRANCH_MANAGER', 'SALES_MANAGER', 'ACCOUNTANT'].includes(code);
}

export async function recordCreditControlEvent(
  tx: any,
  params: {
    companyId: string;
    branchId?: string | null;
    partyType: 'DISTRIBUTOR' | 'CUSTOMER' | 'SUPPLIER' | 'POLICY';
    distributorId?: string | null;
    customerId?: string | null;
    supplierId?: string | null;
    eventType: string;
    referenceId?: string | null;
    previousState?: unknown;
    newState?: unknown;
    notes?: string | null;
    actorId?: string | null;
    actorName?: string | null;
  }
) {
  await tx.insert(creditControlEvents).values({
    companyId: params.companyId,
    branchId: params.branchId ?? null,
    partyType: params.partyType,
    distributorId: params.distributorId ?? null,
    customerId: params.customerId ?? null,
    supplierId: params.supplierId ?? null,
    eventType: params.eventType,
    referenceId: params.referenceId ?? null,
    previousState: params.previousState ?? null,
    newState: params.newState ?? null,
    notes: params.notes ?? null,
    actorId: params.actorId ?? null,
    actorName: params.actorName ?? null,
  });
}

function classifyAgeBucket(days: number): '0-30' | '31-60' | '61-90' | '90+' {
  if (days <= 30) return '0-30';
  if (days <= 60) return '31-60';
  if (days <= 90) return '61-90';
  return '90+';
}

export async function computePartyPostedLedgerAndAging(
  tx: any,
  companyId: string,
  partyType: LedgerPartyType,
  partyId: string,
  asOfDate = todayIsoPKT(),
  agingBasis: AgingBasis = 'INVOICE_DATE'
): Promise<PartyLedgerAndAgingResult> {
  const policy = await getOrCreateCreditPolicy(tx, companyId);
  const graceDays = Number(policy.graceDays || 0);

  if (partyType === 'SUPPLIER') {
    const [sup] = await tx
      .select()
      .from(suppliers)
      .where(and(eq(suppliers.id, partyId), eq(suppliers.companyId, companyId)))
      .limit(1);
    if (!sup) throw new HttpError(404, 'Supplier not found.');

    const creditDays = Number(sup.creditDays ?? policy.defaultSupplierCreditDays ?? 30);
    const openingBal = round2(Number(sup.openingBalance || 0));

    const [poRows, payRows, retRows] = await Promise.all([
      tx
        .select()
        .from(purchases)
        .where(
          and(
            eq(purchases.companyId, companyId),
            eq(purchases.supplierId, sup.id),
            inArray(purchases.status, ['RECEIVED', 'INVOICED'])
          )
        ),
      tx
        .select()
        .from(payments)
        .where(and(eq(payments.companyId, companyId), eq(payments.supplierId, sup.id))),
      tx
        .select()
        .from(returns)
        .where(
          and(
            eq(returns.companyId, companyId),
            eq(returns.supplierId, sup.id),
            eq(returns.returnType, 'PURCHASE_RETURN'),
            eq(returns.status, 'APPROVED')
          )
        ),
    ]);

    const rawEvents: Array<{
      id: string;
      entryDate: string;
      createdAt: string;
      docNumber: string;
      docType: LedgerEntryRow['docType'];
      debit: number;
      credit: number;
      dueDate: string | null;
      status: string | null;
      reference: string | null;
      narration: string;
    }> = [];

    let totalPostedPurchases = 0;
    let totalPayments = 0;
    let totalPurchaseReturns = 0;

    for (const po of poRows) {
      const amt = round2(Number(po.netTotal || 0));
      totalPostedPurchases = round2(totalPostedPurchases + amt);
      const due = addDaysIso(po.orderDate, creditDays);
      rawEvents.push({
        id: po.id,
        entryDate: po.orderDate,
        createdAt: po.createdAt ? new Date(po.createdAt).toISOString() : `${po.orderDate}T00:00:00Z`,
        docNumber: po.poNumber,
        docType: 'PURCHASE_GRN',
        debit: 0,
        credit: amt,
        dueDate: due,
        status: po.status,
        reference: po.notes ?? null,
        narration: `Supplier purchase (${po.poNumber})`,
      });
    }

    for (const pay of payRows) {
      const amt = round2(Number(pay.amount || 0));
      totalPayments = round2(totalPayments + amt);
      rawEvents.push({
        id: pay.id,
        entryDate: pay.paymentDate,
        createdAt: pay.createdAt ? new Date(pay.createdAt).toISOString() : `${pay.paymentDate}T12:00:00Z`,
        docNumber: pay.paymentNumber,
        docType: 'SUPPLIER_PAYMENT',
        debit: amt,
        credit: 0,
        dueDate: null,
        status: pay.paymentMethod,
        reference: pay.referenceNo ?? null,
        narration: `Payment via ${pay.paymentMethod}`,
      });
    }

    for (const ret of retRows) {
      const amt = round2(Number(ret.totalAmount || 0));
      totalPurchaseReturns = round2(totalPurchaseReturns + amt);
      const dt = ret.createdAt ? new Date(ret.createdAt).toISOString().slice(0, 10) : asOfDate;
      rawEvents.push({
        id: ret.id,
        entryDate: dt,
        createdAt: ret.createdAt ? new Date(ret.createdAt).toISOString() : `${dt}T15:00:00Z`,
        docNumber: ret.noteNumber || ret.returnNumber,
        docType: 'PURCHASE_RETURN_DEBIT',
        debit: amt,
        credit: 0,
        dueDate: null,
        status: ret.status,
        reference: ret.returnNumber,
        narration: `Purchase return debit note (${ret.reason})`,
      });
    }

    rawEvents.sort((a, b) => a.entryDate.localeCompare(b.entryDate) || a.createdAt.localeCompare(b.createdAt));

    let running = openingBal;
    const ledgerEntries: LedgerEntryRow[] = [];
    if (Math.abs(openingBal) > 0.005) {
      ledgerEntries.push({
        id: `open-${sup.id}`,
        entryDate: 'OPENING',
        docNumber: 'OPENING-AP',
        docType: 'OPENING_BALANCE',
        debit: openingBal < 0 ? Math.abs(openingBal) : 0,
        credit: openingBal >= 0 ? openingBal : 0,
        runningBalance: openingBal,
        dueDate: null,
        status: 'POSTED',
        reference: null,
        narration: 'Opening payable balance',
        createdAt: sup.createdAt ? new Date(sup.createdAt).toISOString() : '',
      });
    }

    for (const ev of rawEvents) {
      running = round2(running + ev.credit - ev.debit);
      ledgerEntries.push({ ...ev, runningBalance: running });
    }

    const postedPayable = round2(openingBal + totalPostedPurchases - totalPayments - totalPurchaseReturns);

    // FIFO adjust open purchase balances against any unallocated payments/returns
    const openPosRaw = poRows
      .map((po: any) => ({
        po,
        net: round2(Number(po.netTotal || 0)),
        paid: round2(Number(po.paidAmount || 0)),
        remaining: Math.max(0, round2(Number(po.netTotal || 0) - Number(po.paidAmount || 0))),
      }))
      .filter((x: any) => x.remaining > 0.005)
      .sort((a: any, b: any) => String(a.po.orderDate).localeCompare(String(b.po.orderDate)));

    const sumOpenPos = round2(openPosRaw.reduce((s: number, x: any) => s + x.remaining, 0));
    let unallocatedDebit = Math.max(0, round2(sumOpenPos - Math.max(0, postedPayable)));

    const aging: AgingBreakdown = {
      d0_30: 0,
      d31_60: 0,
      d61_90: 0,
      d90Plus: 0,
      notYetDue: 0,
      overdue0_30: 0,
      overdue31_60: 0,
      overdue61_90: 0,
      overdue90Plus: 0,
      totalOpenInvoices: 0,
      totalOverdue: 0,
      maxOverdueDays: 0,
    };

    const openDocuments: OpenDocumentAgingItem[] = [];
    for (const row of openPosRaw) {
      let rem = row.remaining;
      if (unallocatedDebit > 0) {
        const deduct = Math.min(rem, unallocatedDebit);
        rem = round2(rem - deduct);
        unallocatedDebit = round2(unallocatedDebit - deduct);
      }
      if (rem <= 0.005) continue;

      const dueDate = addDaysIso(row.po.orderDate, creditDays);
      const invoiceAgeDays = Math.max(0, diffDaysIso(row.po.orderDate, asOfDate));
      const rawDaysPastDue = diffDaysIso(dueDate, asOfDate);
      const daysPastDue = Math.max(0, rawDaysPastDue);
      const isOverdue = rawDaysPastDue > graceDays;
      const basisDays = agingBasis === 'DUE_DATE' ? daysPastDue : invoiceAgeDays;
      const bucket = classifyAgeBucket(basisDays);

      if (bucket === '0-30') aging.d0_30 = round2(aging.d0_30 + rem);
      else if (bucket === '31-60') aging.d31_60 = round2(aging.d31_60 + rem);
      else if (bucket === '61-90') aging.d61_90 = round2(aging.d61_90 + rem);
      else aging.d90Plus = round2(aging.d90Plus + rem);

      if (!isOverdue) {
        aging.notYetDue = round2(aging.notYetDue + rem);
      } else {
        aging.totalOverdue = round2(aging.totalOverdue + rem);
        if (daysPastDue > aging.maxOverdueDays) aging.maxOverdueDays = daysPastDue;
        const ovBucket = classifyAgeBucket(daysPastDue);
        if (ovBucket === '0-30') aging.overdue0_30 = round2(aging.overdue0_30 + rem);
        else if (ovBucket === '31-60') aging.overdue31_60 = round2(aging.overdue31_60 + rem);
        else if (ovBucket === '61-90') aging.overdue61_90 = round2(aging.overdue61_90 + rem);
        else aging.overdue90Plus = round2(aging.overdue90Plus + rem);
      }

      aging.totalOpenInvoices = round2(aging.totalOpenInvoices + rem);
      openDocuments.push({
        id: row.po.id,
        docNumber: row.po.poNumber,
        docDate: row.po.orderDate,
        dueDate,
        netTotal: row.net,
        paidAmount: round2(row.net - rem),
        remainingAmount: rem,
        paymentStatus: rem >= row.net - 0.01 ? 'UNPAID' : 'PARTIAL',
        invoiceAgeDays,
        daysPastDue,
        isOverdue,
        bucket,
      });
    }

    if (postedPayable > aging.totalOpenInvoices + 0.01) {
      const openingRemainder = round2(postedPayable - aging.totalOpenInvoices);
      aging.d0_30 = round2(aging.d0_30 + openingRemainder);
      aging.notYetDue = round2(aging.notYetDue + openingRemainder);
      aging.totalOpenInvoices = round2(aging.totalOpenInvoices + openingRemainder);
    }

    const storedBalance = round2(Number(sup.currentBalance || 0));
    return {
      partyType: 'SUPPLIER',
      partyId: sup.id,
      partyCode: sup.code,
      partyName: sup.name,
      branchId: null,
      creditLimit: 0,
      creditDays,
      openingBalance: openingBal,
      postedOutstanding: postedPayable,
      storedBalance,
      balanceVariance: round2(storedBalance - postedPayable),
      totalDebits: round2(totalPayments + totalPurchaseReturns),
      totalCredits: round2(openingBal + totalPostedPurchases),
      availableCredit: 0,
      creditOverrideUntil: null,
      creditOverrideAmount: 0,
      hasActiveOverride: false,
      aging,
      openDocuments,
      ledgerEntries,
    };
  }

  // DISTRIBUTOR or CUSTOMER Receivable Ledger & Aging
  const partyRow =
    partyType === 'DISTRIBUTOR'
      ? (
          await tx
            .select()
            .from(distributors)
            .where(and(eq(distributors.id, partyId), eq(distributors.companyId, companyId)))
            .limit(1)
        )[0]
      : (
          await tx
            .select()
            .from(customers)
            .where(and(eq(customers.id, partyId), eq(customers.companyId, companyId)))
            .limit(1)
        )[0];

  if (!partyRow) {
    throw new HttpError(404, `${partyType === 'DISTRIBUTOR' ? 'Distributor' : 'Customer'} not found.`);
  }

  const partyName = partyType === 'DISTRIBUTOR' ? partyRow.businessName : partyRow.shopName;
  const partyBranchPolicy = await getOrCreateCreditPolicy(tx, companyId, partyRow.branchId);
  const defaultPartyDays =
    partyType === 'DISTRIBUTOR'
      ? Number(partyBranchPolicy.defaultDistributorCreditDays || 30)
      : Number(partyBranchPolicy.defaultCustomerCreditDays || 30);
  const creditDays = Number(partyRow.creditDays ?? defaultPartyDays);
  const partyGrace = Number(partyBranchPolicy.graceDays || 0);
  const openingBal = round2(Number(partyRow.openingBalance || 0));

  const partyInvFilter =
    partyType === 'DISTRIBUTOR'
      ? eq(salesInvoices.distributorId, partyRow.id)
      : eq(salesInvoices.customerId, partyRow.id);
  const partyRecFilter =
    partyType === 'DISTRIBUTOR' ? eq(receipts.distributorId, partyRow.id) : eq(receipts.customerId, partyRow.id);
  const partyRetFilter =
    partyType === 'DISTRIBUTOR' ? eq(returns.distributorId, partyRow.id) : eq(returns.customerId, partyRow.id);
  const partyClaimFilter =
    partyType === 'DISTRIBUTOR' ? eq(claims.distributorId, partyRow.id) : eq(claims.customerId, partyRow.id);

  const [invRows, recRows, retRows, claimSettleRows] = await Promise.all([
    tx
      .select()
      .from(salesInvoices)
      .where(and(eq(salesInvoices.companyId, companyId), partyInvFilter, eq(salesInvoices.status, 'POSTED'))),
    tx.select().from(receipts).where(and(eq(receipts.companyId, companyId), partyRecFilter)),
    tx
      .select()
      .from(returns)
      .where(and(eq(returns.companyId, companyId), partyRetFilter, eq(returns.status, 'APPROVED'))),
    tx
      .select({
        id: claimSettlements.id,
        settlementNumber: claimSettlements.settlementNumber,
        creditNoteNumber: claimSettlements.creditNoteNumber,
        settlementDate: claimSettlements.settlementDate,
        settledAmount: claimSettlements.settledAmount,
        notes: claimSettlements.notes,
        createdAt: claimSettlements.createdAt,
        claimNumber: claims.claimNumber,
        invoiceSource: claims.invoiceSource,
      })
      .from(claimSettlements)
      .innerJoin(claims, eq(claimSettlements.claimId, claims.id))
      .where(
        and(
          eq(claimSettlements.companyId, companyId),
          partyClaimFilter,
          eq(claimSettlements.settlementType, 'CREDIT_NOTE')
        )
      ),
  ]);

  const rawEvents: Array<{
    id: string;
    entryDate: string;
    createdAt: string;
    docNumber: string;
    docType: LedgerEntryRow['docType'];
    debit: number;
    credit: number;
    dueDate: string | null;
    status: string | null;
    reference: string | null;
    narration: string;
    affectsAr: boolean;
  }> = [];

  let totalCreditInvoices = 0;
  for (const inv of invRows) {
    const net = round2(Number(inv.netTotal || 0));
    const isCredit = inv.saleType === 'CREDIT';
    const effDue = inv.dueDate || addDaysIso(inv.invoiceDate, creditDays);
    if (isCredit) {
      totalCreditInvoices = round2(totalCreditInvoices + net);
      rawEvents.push({
        id: inv.id,
        entryDate: inv.invoiceDate,
        createdAt: inv.createdAt ? new Date(inv.createdAt).toISOString() : `${inv.invoiceDate}T09:00:00Z`,
        docNumber: inv.invoiceNumber,
        docType: 'SALES_INVOICE_CREDIT',
        debit: net,
        credit: 0,
        dueDate: effDue,
        status: inv.paymentStatus,
        reference: inv.fbrInvoiceNumber ?? null,
        narration: `Credit sales invoice (${inv.invoiceNumber})`,
        affectsAr: true,
      });
    } else {
      rawEvents.push({
        id: inv.id,
        entryDate: inv.invoiceDate,
        createdAt: inv.createdAt ? new Date(inv.createdAt).toISOString() : `${inv.invoiceDate}T09:00:00Z`,
        docNumber: inv.invoiceNumber,
        docType: 'SALES_INVOICE_CASH',
        debit: 0,
        credit: 0,
        dueDate: inv.invoiceDate,
        status: 'PAID',
        reference: `Cash Sale Rs. ${net.toFixed(2)}`,
        narration: `Cash sales invoice (${inv.invoiceNumber}) settled on spot (non-AR)`,
        affectsAr: false,
      });
    }
  }

  let totalReceipts = 0;
  for (const rec of recRows) {
    const amt = round2(Number(rec.amount || 0));
    totalReceipts = round2(totalReceipts + amt);
    rawEvents.push({
      id: rec.id,
      entryDate: rec.receiptDate,
      createdAt: rec.createdAt ? new Date(rec.createdAt).toISOString() : `${rec.receiptDate}T14:00:00Z`,
      docNumber: rec.receiptNumber,
      docType: 'RECEIPT',
      debit: 0,
      credit: amt,
      dueDate: null,
      status: rec.paymentMethod,
      reference: rec.referenceNo ?? null,
      narration: rec.notes || `Recovery receipt via ${rec.paymentMethod}`,
      affectsAr: true,
    });
  }

  let totalReturnsCredit = 0;
  for (const ret of retRows) {
    // Only non-purchase returns that posted an AR journal entry (claims link returns without journalEntryId and post AR via claimSettlements)
    if (ret.returnType === 'PURCHASE_RETURN' || !ret.journalEntryId) continue;
    const amt = round2(Number(ret.totalAmount || 0));
    totalReturnsCredit = round2(totalReturnsCredit + amt);
    const dt = ret.createdAt ? new Date(ret.createdAt).toISOString().slice(0, 10) : asOfDate;
    rawEvents.push({
      id: ret.id,
      entryDate: dt,
      createdAt: ret.createdAt ? new Date(ret.createdAt).toISOString() : `${dt}T16:00:00Z`,
      docNumber: ret.noteNumber || ret.returnNumber,
      docType: 'RETURN_CREDIT_NOTE',
      debit: 0,
      credit: amt,
      dueDate: null,
      status: ret.status,
      reference: ret.returnNumber,
      narration: `Sales return credit note (${ret.reason})`,
      affectsAr: true,
    });
  }

  let totalClaimCredits = 0;
  for (const cs of claimSettleRows) {
    if (cs.invoiceSource === 'SECONDARY_INVOICE') continue;
    const amt = round2(Number(cs.settledAmount || 0));
    totalClaimCredits = round2(totalClaimCredits + amt);
    rawEvents.push({
      id: cs.id,
      entryDate: cs.settlementDate,
      createdAt: cs.createdAt ? new Date(cs.createdAt).toISOString() : `${cs.settlementDate}T17:00:00Z`,
      docNumber: cs.creditNoteNumber || cs.settlementNumber,
      docType: 'CLAIM_CREDIT_NOTE',
      debit: 0,
      credit: amt,
      dueDate: null,
      status: 'SETTLED',
      reference: cs.claimNumber,
      narration: cs.notes || `Claim credit note (${cs.claimNumber})`,
      affectsAr: true,
    });
  }

  rawEvents.sort((a, b) => a.entryDate.localeCompare(b.entryDate) || a.createdAt.localeCompare(b.createdAt));

  let running = openingBal;
  const ledgerEntries: LedgerEntryRow[] = [];
  if (Math.abs(openingBal) > 0.005) {
    ledgerEntries.push({
      id: `open-${partyRow.id}`,
      entryDate: 'OPENING',
      docNumber: 'OPENING-AR',
      docType: 'OPENING_BALANCE',
      debit: openingBal >= 0 ? openingBal : 0,
      credit: openingBal < 0 ? Math.abs(openingBal) : 0,
      runningBalance: openingBal,
      dueDate: null,
      status: 'POSTED',
      reference: null,
      narration: 'Opening receivable balance',
      createdAt: partyRow.createdAt ? new Date(partyRow.createdAt).toISOString() : '',
    });
  }

  for (const ev of rawEvents) {
    if (ev.affectsAr) {
      running = round2(running + ev.debit - ev.credit);
    }
    ledgerEntries.push({
      id: ev.id,
      entryDate: ev.entryDate,
      docNumber: ev.docNumber,
      docType: ev.docType,
      debit: ev.debit,
      credit: ev.credit,
      runningBalance: running,
      dueDate: ev.dueDate,
      status: ev.status,
      reference: ev.reference,
      narration: ev.narration,
      createdAt: ev.createdAt,
    });
  }

  const postedOutstanding = round2(
    openingBal + totalCreditInvoices - totalReceipts - totalReturnsCredit - totalClaimCredits
  );

  // Open credit invoices aging
  const openCreditInvsRaw = invRows
    .filter((i: any) => i.saleType === 'CREDIT')
    .map((inv: any) => ({
      inv,
      net: round2(Number(inv.netTotal || 0)),
      paid: round2(Number(inv.paidAmount || 0)),
      remaining: Math.max(0, round2(Number(inv.netTotal || 0) - Number(inv.paidAmount || 0))),
    }))
    .filter((x: any) => x.remaining > 0.005)
    .sort((a: any, b: any) => String(a.inv.invoiceDate).localeCompare(String(b.inv.invoiceDate)));

  const sumOpenInvoices = round2(openCreditInvsRaw.reduce((s: number, x: any) => s + x.remaining, 0));
  let unallocatedCredits = Math.max(0, round2(sumOpenInvoices - Math.max(0, postedOutstanding)));

  const aging: AgingBreakdown = {
    d0_30: 0,
    d31_60: 0,
    d61_90: 0,
    d90Plus: 0,
    notYetDue: 0,
    overdue0_30: 0,
    overdue31_60: 0,
    overdue61_90: 0,
    overdue90Plus: 0,
    totalOpenInvoices: 0,
    totalOverdue: 0,
    maxOverdueDays: 0,
  };

  const openDocuments: OpenDocumentAgingItem[] = [];
  for (const row of openCreditInvsRaw) {
    let rem = row.remaining;
    if (unallocatedCredits > 0) {
      const deduct = Math.min(rem, unallocatedCredits);
      rem = round2(rem - deduct);
      unallocatedCredits = round2(unallocatedCredits - deduct);
    }
    if (rem <= 0.005) continue;

    const effDueDate = row.inv.dueDate || addDaysIso(row.inv.invoiceDate, creditDays);
    const invoiceAgeDays = Math.max(0, diffDaysIso(row.inv.invoiceDate, asOfDate));
    const rawDaysPastDue = diffDaysIso(effDueDate, asOfDate);
    const daysPastDue = Math.max(0, rawDaysPastDue);
    const isOverdue = rawDaysPastDue > partyGrace;
    const basisDays = agingBasis === 'DUE_DATE' ? daysPastDue : invoiceAgeDays;
    const bucket = classifyAgeBucket(basisDays);

    if (bucket === '0-30') aging.d0_30 = round2(aging.d0_30 + rem);
    else if (bucket === '31-60') aging.d31_60 = round2(aging.d31_60 + rem);
    else if (bucket === '61-90') aging.d61_90 = round2(aging.d61_90 + rem);
    else aging.d90Plus = round2(aging.d90Plus + rem);

    if (!isOverdue) {
      aging.notYetDue = round2(aging.notYetDue + rem);
    } else {
      aging.totalOverdue = round2(aging.totalOverdue + rem);
      if (daysPastDue > aging.maxOverdueDays) aging.maxOverdueDays = daysPastDue;
      const ovBucket = classifyAgeBucket(daysPastDue);
      if (ovBucket === '0-30') aging.overdue0_30 = round2(aging.overdue0_30 + rem);
      else if (ovBucket === '31-60') aging.overdue31_60 = round2(aging.overdue31_60 + rem);
      else if (ovBucket === '61-90') aging.overdue61_90 = round2(aging.overdue61_90 + rem);
      else aging.overdue90Plus = round2(aging.overdue90Plus + rem);
    }

    aging.totalOpenInvoices = round2(aging.totalOpenInvoices + rem);
    openDocuments.push({
      id: row.inv.id,
      docNumber: row.inv.invoiceNumber,
      docDate: row.inv.invoiceDate,
      dueDate: effDueDate,
      netTotal: row.net,
      paidAmount: round2(row.net - rem),
      remainingAmount: rem,
      paymentStatus: rem >= row.net - 0.01 ? 'UNPAID' : 'PARTIAL',
      invoiceAgeDays,
      daysPastDue,
      isOverdue,
      bucket,
    });
  }

  // If positive opening balance remains unexplained by open invoices, attribute it cleanly
  if (postedOutstanding > aging.totalOpenInvoices + 0.01) {
    const remOpen = round2(postedOutstanding - aging.totalOpenInvoices);
    aging.d0_30 = round2(aging.d0_30 + remOpen);
    aging.notYetDue = round2(aging.notYetDue + remOpen);
    aging.totalOpenInvoices = round2(aging.totalOpenInvoices + remOpen);
  }

  const creditLimit = round2(Number(partyRow.creditLimit || 0));
  const creditOverrideUntil = partyRow.creditOverrideUntil ? String(partyRow.creditOverrideUntil) : null;
  const creditOverrideAmount = round2(Number(partyRow.creditOverrideAmount || 0));
  const hasActiveOverride = Boolean(creditOverrideUntil && creditOverrideUntil >= asOfDate);
  const effectiveLimit = round2(creditLimit + (hasActiveOverride ? creditOverrideAmount : 0));
  const availableCredit = round2(effectiveLimit - postedOutstanding);
  const storedBalance = round2(Number(partyRow.currentBalance || 0));

  return {
    partyType,
    partyId: partyRow.id,
    partyCode: partyRow.code,
    partyName,
    branchId: partyRow.branchId ?? null,
    creditLimit,
    creditDays,
    openingBalance: openingBal,
    postedOutstanding,
    storedBalance,
    balanceVariance: round2(storedBalance - postedOutstanding),
    totalDebits: round2(openingBal + totalCreditInvoices),
    totalCredits: round2(totalReceipts + totalReturnsCredit + totalClaimCredits),
    availableCredit,
    creditOverrideUntil,
    creditOverrideAmount,
    hasActiveOverride,
    aging,
    openDocuments,
    ledgerEntries,
  };
}

export function computeRiskClassification(params: {
  postedOutstanding: number;
  creditLimit: number;
  maxOverdueDays: number;
  brokenCommitments: number;
}): { score: number; category: RiskCategory } {
  const overduePts =
    params.maxOverdueDays >= 90
      ? 45
      : params.maxOverdueDays >= 60
        ? 35
        : params.maxOverdueDays >= 30
          ? 25
          : params.maxOverdueDays > 0
            ? 15
            : 0;

  const utilPct =
    params.creditLimit > 0
      ? (params.postedOutstanding / params.creditLimit) * 100
      : params.postedOutstanding > 0
        ? 200
        : 0;

  const utilPts = utilPct >= 100 ? 30 : utilPct >= 85 ? 20 : utilPct >= 60 ? 10 : 0;
  const brokenPts = Math.min(25, params.brokenCommitments * 10);
  const score = Math.min(100, overduePts + utilPts + brokenPts);

  let category: RiskCategory = 'LOW';
  if (score >= 70) category = 'CRITICAL';
  else if (score >= 45) category = 'HIGH';
  else if (score >= 20) category = 'MEDIUM';

  return { score, category };
}

export async function refreshOverdueAndRiskFlags(
  tx: any,
  companyId: string,
  opts?: {
    partyType?: CreditPartyType;
    partyId?: string;
    asOfDate?: string;
    actorId?: string | null;
    actorName?: string | null;
    createAlerts?: boolean;
  }
) {
  const asOfDate = opts?.asOfDate || todayIsoPKT();
  const policy = await getOrCreateCreditPolicy(tx, companyId);
  const createAlerts = opts?.createAlerts ?? true;

  // 1. Flag expired PENDING payment commitments as BROKEN
  const expiredCommitments = await tx
    .select()
    .from(paymentFollowups)
    .where(
      and(
        eq(paymentFollowups.companyId, companyId),
        eq(paymentFollowups.commitmentStatus, 'PENDING'),
        sql`${paymentFollowups.commitmentDate} IS NOT NULL AND ${paymentFollowups.commitmentDate} < ${asOfDate}`
      )
    );

  let brokenMarkedCount = 0;
  for (const fc of expiredCommitments) {
    if (opts?.partyId && fc.distributorId !== opts.partyId && fc.customerId !== opts.partyId) continue;
    await tx
      .update(paymentFollowups)
      .set({ commitmentStatus: 'BROKEN', updatedAt: new Date() })
      .where(eq(paymentFollowups.id, fc.id));
    brokenMarkedCount += 1;
    await recordCreditControlEvent(tx, {
      companyId,
      branchId: fc.branchId,
      partyType: fc.partyType as 'DISTRIBUTOR' | 'CUSTOMER',
      distributorId: fc.distributorId,
      customerId: fc.customerId,
      eventType: 'COMMITMENT_BROKEN',
      referenceId: fc.id,
      notes: `Payment commitment of Rs. ${Number(fc.commitmentAmount || 0).toFixed(2)} due ${fc.commitmentDate} missed`,
      actorId: opts?.actorId ?? null,
      actorName: opts?.actorName ?? 'System Credit Monitor',
    });
  }

  const brokenAll = await tx
    .select()
    .from(paymentFollowups)
    .where(and(eq(paymentFollowups.companyId, companyId), eq(paymentFollowups.commitmentStatus, 'BROKEN')));

  const brokenByParty = new Map<string, number>();
  for (const b of brokenAll) {
    const pid = b.distributorId || b.customerId;
    if (pid) brokenByParty.set(pid, (brokenByParty.get(pid) || 0) + 1);
  }

  let flaggedOverdueCount = 0;
  let autoHoldCount = 0;

  const processParties = async (pType: CreditPartyType) => {
    const tbl = pType === 'DISTRIBUTOR' ? distributors : customers;
    const rows =
      opts?.partyId && opts?.partyType === pType
        ? await tx.select().from(tbl).where(and(eq(tbl.companyId, companyId), eq(tbl.id, opts.partyId))).for('update')
        : await tx.select().from(tbl).where(eq(tbl.companyId, companyId)).for('update');

    for (const p of rows) {
      const ledger = await computePartyPostedLedgerAndAging(tx, companyId, pType, p.id, asOfDate);
      const brokenCount = brokenByParty.get(p.id) || 0;
      const risk = computeRiskClassification({
        postedOutstanding: ledger.postedOutstanding,
        creditLimit: ledger.creditLimit,
        maxOverdueDays: ledger.aging.maxOverdueDays,
        brokenCommitments: brokenCount,
      });

      const isOverdueNow = ledger.aging.totalOverdue > 0.01;
      const wasOverdue = Boolean(p.isOverdue);

      let nextHold = Boolean(p.creditHold);
      let nextHoldReason = p.creditHoldReason;
      let nextHoldAt = p.creditHoldAt;
      let triggeredAutoHold = false;

      if (
        !nextHold &&
        policy.autoHoldDaysOverdue > 0 &&
        isOverdueNow &&
        ledger.aging.maxOverdueDays >= Number(policy.autoHoldDaysOverdue) &&
        !ledger.hasActiveOverride
      ) {
        nextHold = true;
        nextHoldReason = `Automatic credit hold: overdue ${ledger.aging.maxOverdueDays} days (>= ${policy.autoHoldDaysOverdue} days threshold)`;
        nextHoldAt = new Date();
        triggeredAutoHold = true;
        autoHoldCount += 1;
      }

      if (isOverdueNow) flaggedOverdueCount += 1;

      await tx
        .update(tbl)
        .set({
          isOverdue: isOverdueNow,
          overdueAmount: ledger.aging.totalOverdue.toFixed(2),
          maxOverdueDays: ledger.aging.maxOverdueDays,
          riskScore: risk.score,
          riskCategory: risk.category,
          creditHold: nextHold,
          creditHoldReason: nextHoldReason,
          creditHoldAt: nextHoldAt,
          updatedAt: new Date(),
        })
        .where(eq(tbl.id, p.id));

      if (isOverdueNow && !wasOverdue) {
        await recordCreditControlEvent(tx, {
          companyId,
          branchId: p.branchId,
          partyType: pType,
          distributorId: pType === 'DISTRIBUTOR' ? p.id : null,
          customerId: pType === 'CUSTOMER' ? p.id : null,
          eventType: 'OVERDUE_FLAGGED',
          previousState: { isOverdue: false, overdueAmount: Number(p.overdueAmount || 0) },
          newState: {
            isOverdue: true,
            overdueAmount: ledger.aging.totalOverdue,
            maxOverdueDays: ledger.aging.maxOverdueDays,
            riskCategory: risk.category,
          },
          notes: `Account automatically flagged overdue: Rs. ${ledger.aging.totalOverdue.toFixed(2)} (${ledger.aging.maxOverdueDays} days past due)`,
          actorId: opts?.actorId ?? null,
          actorName: opts?.actorName ?? 'System Credit Monitor',
        });

        if (createAlerts) {
          await tx.insert(notifications).values({
            companyId,
            branchId: p.branchId,
            category: 'CREDIT_OVERDUE',
            severity: risk.category === 'CRITICAL' ? 'CRITICAL' : 'WARNING',
            title: `Overdue Account Flagged: ${ledger.partyName}`,
            message: `${ledger.partyName} (${ledger.partyCode}) has overdue balance Rs. ${ledger.aging.totalOverdue.toFixed(2)} (${ledger.aging.maxOverdueDays} days past due). Risk: ${risk.category}.`,
            entityType: pType,
            entityId: p.id,
          });
        }
      }

      if (triggeredAutoHold) {
        await recordCreditControlEvent(tx, {
          companyId,
          branchId: p.branchId,
          partyType: pType,
          distributorId: pType === 'DISTRIBUTOR' ? p.id : null,
          customerId: pType === 'CUSTOMER' ? p.id : null,
          eventType: 'CREDIT_HOLD',
          previousState: { creditHold: false },
          newState: { creditHold: true, creditHoldReason: nextHoldReason },
          notes: nextHoldReason,
          actorId: opts?.actorId ?? null,
          actorName: opts?.actorName ?? 'System Credit Monitor',
        });
      }
    }
  };

  if (!opts?.partyType || opts.partyType === 'DISTRIBUTOR') {
    await processParties('DISTRIBUTOR');
  }
  if (!opts?.partyType || opts.partyType === 'CUSTOMER') {
    await processParties('CUSTOMER');
  }

  return { flaggedOverdueCount, autoHoldCount, brokenMarkedCount };
}

export async function calculateCreditDueDate(
  tx: any,
  companyId: string,
  branchId: string | null | undefined,
  baseDate: string,
  partyType: CreditPartyType | null,
  partyCreditDays?: number | null
): Promise<string> {
  if (partyCreditDays !== undefined && partyCreditDays !== null && partyCreditDays >= 0) {
    return addDaysIso(baseDate, Number(partyCreditDays));
  }
  const policy = await getOrCreateCreditPolicy(tx, companyId, branchId);
  const days =
    partyType === 'DISTRIBUTOR'
      ? Number(policy.defaultDistributorCreditDays || 30)
      : Number(policy.defaultCustomerCreditDays || 30);
  return addDaysIso(baseDate, days);
}

export async function enforceCreditControlBeforeSale(
  tx: any,
  params: {
    companyId: string;
    branchId: string;
    partyType: CreditPartyType;
    partyId: string;
    saleAmount: number;
    orderDate: string;
  }
) {
  const tbl = params.partyType === 'DISTRIBUTOR' ? distributors : customers;
  const [party] = await tx
    .select()
    .from(tbl)
    .where(and(eq(tbl.id, params.partyId), eq(tbl.companyId, params.companyId)))
    .for('update');

  if (!party) {
    throw new HttpError(404, `${params.partyType === 'DISTRIBUTOR' ? 'Distributor' : 'Customer'} not found.`);
  }

  const partyName = params.partyType === 'DISTRIBUTOR' ? party.businessName : party.shopName;
  const policy = await getOrCreateCreditPolicy(tx, params.companyId, params.branchId);
  const ledger = await computePartyPostedLedgerAndAging(
    tx,
    params.companyId,
    params.partyType,
    party.id,
    params.orderDate
  );

  // Use actual posted transaction exposure; if legacy seed balance exists with zero posted transactions, respect max
  const actualOutstanding =
    ledger.postedOutstanding > 0 || ledger.totalDebits > 0 || ledger.totalCredits > 0
      ? ledger.postedOutstanding
      : round2(Number(party.currentBalance || 0));

  const effectiveLimit = round2(
    ledger.creditLimit + (ledger.hasActiveOverride ? ledger.creditOverrideAmount : 0)
  );
  const availableCredit = round2(effectiveLimit - actualOutstanding);
  const projectedBalance = round2(actualOutstanding + params.saleAmount);

  // 1. Check explicit Credit Hold
  if (party.creditHold && policy.blockSalesOnCreditHold && !ledger.hasActiveOverride) {
    throw new HttpError(
      403,
      `Credit hold active for ${partyName}: ${party.creditHoldReason || 'Account is on credit hold'}. Submit and approve a Credit Release Request before invoicing.`
    );
  }

  // 2. Check Overdue Invoices Block
  if (ledger.aging.totalOverdue > 0.01 && policy.blockSalesOnOverdue && !ledger.hasActiveOverride) {
    await tx
      .update(tbl)
      .set({
        isOverdue: true,
        overdueAmount: ledger.aging.totalOverdue.toFixed(2),
        maxOverdueDays: ledger.aging.maxOverdueDays,
        updatedAt: new Date(),
      })
      .where(eq(tbl.id, party.id));

    throw new HttpError(
      400,
      `Credit blocked for ${partyName}: Overdue balance Rs. ${ledger.aging.totalOverdue.toFixed(2)} (${ledger.aging.maxOverdueDays} days past due). Collect overdue payment or obtain Credit Release approval.`
    );
  }

  // 3. Check Credit Limit (Actual Posted Transactions + New Sale <= Credit Limit + Active Override)
  if (projectedBalance > effectiveLimit + 0.01) {
    const excess = round2(projectedBalance - effectiveLimit);
    const tier = determineApprovalTier(excess, policy, 'RELEASE');
    throw new HttpError(
      400,
      `Credit limit exceeded for ${partyName}: Posted Outstanding Rs. ${actualOutstanding.toFixed(2)} + Order Rs. ${params.saleAmount.toFixed(2)} = Rs. ${projectedBalance.toFixed(2)} > Effective Limit Rs. ${effectiveLimit.toFixed(2)} (Available: Rs. ${Math.max(0, availableCredit).toFixed(2)}; ${tier} credit release required).`
    );
  }

  const effectiveDueDate = addDaysIso(params.orderDate, ledger.creditDays);

  // Persist synchronized posted balance + new credit sale exposure
  await tx
    .update(tbl)
    .set({
      currentBalance: projectedBalance.toFixed(2),
      isOverdue: ledger.aging.totalOverdue > 0.01,
      overdueAmount: ledger.aging.totalOverdue.toFixed(2),
      maxOverdueDays: ledger.aging.maxOverdueDays,
      updatedAt: new Date(),
    })
    .where(eq(tbl.id, party.id));

  return {
    party,
    partyName,
    creditDays: ledger.creditDays,
    effectiveDueDate,
    actualOutstanding,
    projectedBalance,
    availableCredit,
  };
}
