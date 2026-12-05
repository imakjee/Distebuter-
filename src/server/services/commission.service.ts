import { and, asc, desc, eq, gte, inArray, isNull, lte, or } from 'drizzle-orm';
import {
  accounts,
  branches,
  claims,
  claimSettlements,
  commissionLineItems,
  commissionPolicies,
  commissionRules,
  commissionRuns,
  commissionStatements,
  customers,
  distributors,
  employees,
  incentiveSlabs,
  journalEntries,
  payrollItems,
  payrollRuns,
  productBrands,
  products,
  receipts,
  recoveryTargets,
  returnItems,
  returns,
  salesInvoiceItems,
  salesInvoices,
  salesmen,
  territories,
  users,
} from '../../db/schema.ts';
import { round2, round4 } from '../../lib/pk-validators.ts';
import { getControlAccount, postJournalEntry } from './accounting.service.ts';
import { HttpError } from './tenant-guard.ts';

export type CommissionBasis = 'POSTED_SALES' | 'COLLECTED_AMOUNTS' | 'HYBRID';
export type TaxBasis = 'NET_OF_TAX' | 'GROSS_TOTAL';

const SCOPE_PRIORITY: Record<string, number> = {
  PRODUCT: 1,
  BRAND: 2,
  TERRITORY: 3,
  SALESMAN: 4,
  GLOBAL: 5,
};

export function getMonthBounds(periodMonth: string): { startDate: string; endDate: string } {
  const [yStr, mStr] = periodMonth.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  if (!y || !m || m < 1 || m > 12) {
    throw new HttpError(400, `Invalid periodMonth (${periodMonth}). Expected YYYY-MM.`);
  }
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const mm = String(m).padStart(2, '0');
  return {
    startDate: `${y}-${mm}-01`,
    endDate: `${y}-${mm}-${String(lastDay).padStart(2, '0')}`,
  };
}

export function subtractOneDay(isoDate: string): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

export async function getOrCreateCommissionPolicy(tx: any, companyId: string) {
  const [existing] = await tx
    .select()
    .from(commissionPolicies)
    .where(eq(commissionPolicies.companyId, companyId))
    .limit(1);
  if (existing) return existing;

  const [created] = await tx
    .insert(commissionPolicies)
    .values({
      companyId,
      eligibleBasis: 'HYBRID',
      taxBasis: 'NET_OF_TAX',
      deductReturns: true,
      deductCreditNotes: true,
      excludeFreeItems: true,
      requireManagementApproval: true,
      applyDefaultSalesmanRateFallback: true,
    })
    .returning();
  return created;
}

function isRuleEffectiveOnDate(rule: any, txnDate: string, branchId: string | null): boolean {
  if (rule.branchId && branchId && rule.branchId !== branchId) return false;
  if (rule.effectiveFrom > txnDate) return false;
  if (rule.effectiveTo && rule.effectiveTo < txnDate) return false;
  return true;
}

function matchBestRule(
  rules: any[],
  opts: {
    txnDate: string;
    branchId: string | null;
    calcBasis: 'SALES' | 'COLLECTION' | 'RECOVERY';
    modes: string[];
    productId?: string | null;
    brandId?: string | null;
    territoryId?: string | null;
    salesmanId: string;
  }
): any | null {
  const candidates = rules.filter((r) => {
    if (r.calcBasis !== opts.calcBasis) return false;
    if (!opts.modes.includes(r.commissionMode)) return false;
    if (!isRuleEffectiveOnDate(r, opts.txnDate, opts.branchId)) return false;

    if (r.ruleScope === 'PRODUCT') {
      return Boolean(opts.productId && r.productId === opts.productId);
    }
    if (r.ruleScope === 'BRAND') {
      return Boolean(opts.brandId && r.brandId === opts.brandId);
    }
    if (r.ruleScope === 'TERRITORY') {
      return Boolean(opts.territoryId && r.territoryId === opts.territoryId);
    }
    if (r.ruleScope === 'SALESMAN') {
      return r.salesmanId === opts.salesmanId;
    }
    if (r.ruleScope === 'GLOBAL') {
      return true;
    }
    return false;
  });

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    const scopeDiff = (SCOPE_PRIORITY[a.ruleScope] ?? 99) - (SCOPE_PRIORITY[b.ruleScope] ?? 99);
    if (scopeDiff !== 0) return scopeDiff;
    const prioDiff = Number(a.priority ?? 100) - Number(b.priority ?? 100);
    if (prioDiff !== 0) return prioDiff;
    return Number(b.versionNo ?? 1) - Number(a.versionNo ?? 1);
  });

  return candidates[0];
}

function evaluateBestSlab(
  slabs: any[],
  opts: {
    incentiveType: 'SALES_TARGET' | 'RECOVERY_TARGET' | 'COLLECTION_BASED';
    achievementPct: number;
    achievedAmount: number;
    targetAmount: number;
    branchId: string | null;
    territoryId: string | null;
    periodEnd: string;
  }
): { slab: any; amount: number } | null {
  const matching = slabs.filter((s) => {
    if (s.incentiveType !== opts.incentiveType) return false;
    if (s.branchId && opts.branchId && s.branchId !== opts.branchId) return false;
    if (s.territoryId && opts.territoryId && s.territoryId !== opts.territoryId) return false;
    if (s.territoryId && !opts.territoryId) return false;
    if (s.effectiveFrom > opts.periodEnd) return false;
    if (s.effectiveTo && s.effectiveTo < opts.periodEnd) return false;
    const minP = Number(s.minAchievementPct);
    const maxP = s.maxAchievementPct !== null && s.maxAchievementPct !== undefined ? Number(s.maxAchievementPct) : null;
    if (opts.achievementPct < minP) return false;
    if (maxP !== null && opts.achievementPct > maxP) return false;
    return true;
  });

  if (matching.length === 0) return null;

  // Prefer territory-specific slab, then highest minAchievementPct, then latest version
  matching.sort((a, b) => {
    const terrA = a.territoryId ? 0 : 1;
    const terrB = b.territoryId ? 0 : 1;
    if (terrA !== terrB) return terrA - terrB;
    const minDiff = Number(b.minAchievementPct) - Number(a.minAchievementPct);
    if (minDiff !== 0) return minDiff;
    return Number(b.versionNo ?? 1) - Number(a.versionNo ?? 1);
  });

  const slab = matching[0];
  const val = Number(slab.rewardValue || 0);
  let amount = 0;
  if (slab.rewardMode === 'FIXED_BONUS') {
    amount = round2(val);
  } else if (slab.rewardMode === 'PERCENT_OF_ACHIEVED') {
    amount = round2((opts.achievedAmount * val) / 100);
  } else if (slab.rewardMode === 'PERCENT_OF_SURPLUS') {
    const surplus = Math.max(0, opts.achievedAmount - opts.targetAmount);
    amount = round2((surplus * val) / 100);
  }
  return { slab, amount };
}

export async function createHistoricalRuleVersion(
  tx: any,
  params: {
    companyId: string;
    existingRuleId: string;
    patch: {
      ruleName?: string;
      ruleScope?: 'GLOBAL' | 'TERRITORY' | 'BRAND' | 'PRODUCT' | 'SALESMAN';
      calcBasis?: 'SALES' | 'COLLECTION' | 'RECOVERY';
      commissionMode?: 'PERCENTAGE' | 'FIXED_PER_INVOICE' | 'FIXED_PER_UNIT' | 'FIXED_MONTHLY';
      ratePercent?: number;
      fixedAmount?: number;
      branchId?: string | null;
      territoryId?: string | null;
      brandId?: string | null;
      productId?: string | null;
      salesmanId?: string | null;
      priority?: number;
      effectiveFrom: string;
      effectiveTo?: string | null;
      notes?: string | null;
    };
    userId: string;
  }
) {
  const [oldRule] = await tx
    .select()
    .from(commissionRules)
    .where(and(eq(commissionRules.id, params.existingRuleId), eq(commissionRules.companyId, params.companyId)))
    .for('update');

  if (!oldRule) throw new HttpError(404, 'Commission rule not found.');
  if (!oldRule.isActive) {
    throw new HttpError(409, 'Historical rule versions are immutable. Edit only the currently active rule version.');
  }

  const newFrom = params.patch.effectiveFrom;
  const closedOldTo =
    newFrom > oldRule.effectiveFrom
      ? subtractOneDay(newFrom)
      : oldRule.effectiveFrom;

  await tx
    .update(commissionRules)
    .set({
      isActive: false,
      effectiveTo: oldRule.effectiveTo && oldRule.effectiveTo < closedOldTo ? oldRule.effectiveTo : closedOldTo,
      updatedAt: new Date(),
    })
    .where(eq(commissionRules.id, oldRule.id));

  const nextVersion = Number(oldRule.versionNo) + 1;
  const [newRule] = await tx
    .insert(commissionRules)
    .values({
      companyId: params.companyId,
      branchId: params.patch.branchId !== undefined ? params.patch.branchId : oldRule.branchId,
      ruleCode: oldRule.ruleCode,
      ruleName: params.patch.ruleName ?? oldRule.ruleName,
      versionNo: nextVersion,
      parentRuleId: oldRule.id,
      ruleScope: params.patch.ruleScope ?? oldRule.ruleScope,
      calcBasis: params.patch.calcBasis ?? oldRule.calcBasis,
      commissionMode: params.patch.commissionMode ?? oldRule.commissionMode,
      ratePercent:
        params.patch.ratePercent !== undefined
          ? params.patch.ratePercent.toFixed(4)
          : oldRule.ratePercent,
      fixedAmount:
        params.patch.fixedAmount !== undefined
          ? params.patch.fixedAmount.toFixed(2)
          : oldRule.fixedAmount,
      territoryId: params.patch.territoryId !== undefined ? params.patch.territoryId : oldRule.territoryId,
      brandId: params.patch.brandId !== undefined ? params.patch.brandId : oldRule.brandId,
      productId: params.patch.productId !== undefined ? params.patch.productId : oldRule.productId,
      salesmanId: params.patch.salesmanId !== undefined ? params.patch.salesmanId : oldRule.salesmanId,
      priority: params.patch.priority ?? oldRule.priority,
      effectiveFrom: newFrom,
      effectiveTo: params.patch.effectiveTo !== undefined ? params.patch.effectiveTo : null,
      isActive: true,
      notes: params.patch.notes !== undefined ? params.patch.notes : oldRule.notes,
      createdBy: params.userId,
    })
    .returning();

  return { previousRule: oldRule, newRule };
}

export async function createHistoricalSlabVersion(
  tx: any,
  params: {
    companyId: string;
    existingSlabId: string;
    patch: {
      planName?: string;
      incentiveType?: 'SALES_TARGET' | 'RECOVERY_TARGET' | 'COLLECTION_BASED';
      minAchievementPct?: number;
      maxAchievementPct?: number | null;
      rewardMode?: 'FIXED_BONUS' | 'PERCENT_OF_ACHIEVED' | 'PERCENT_OF_SURPLUS';
      rewardValue?: number;
      effectiveFrom: string;
      effectiveTo?: string | null;
      notes?: string | null;
    };
    userId: string;
  }
) {
  const [oldSlab] = await tx
    .select()
    .from(incentiveSlabs)
    .where(and(eq(incentiveSlabs.id, params.existingSlabId), eq(incentiveSlabs.companyId, params.companyId)))
    .for('update');

  if (!oldSlab) throw new HttpError(404, 'Incentive slab not found.');
  if (!oldSlab.isActive) {
    throw new HttpError(409, 'Historical slab versions are immutable. Edit only the active slab version.');
  }

  const newFrom = params.patch.effectiveFrom;
  const closedOldTo = newFrom > oldSlab.effectiveFrom ? subtractOneDay(newFrom) : oldSlab.effectiveFrom;

  await tx
    .update(incentiveSlabs)
    .set({
      isActive: false,
      effectiveTo: oldSlab.effectiveTo && oldSlab.effectiveTo < closedOldTo ? oldSlab.effectiveTo : closedOldTo,
      updatedAt: new Date(),
    })
    .where(eq(incentiveSlabs.id, oldSlab.id));

  const [newSlab] = await tx
    .insert(incentiveSlabs)
    .values({
      companyId: params.companyId,
      branchId: oldSlab.branchId,
      planCode: oldSlab.planCode,
      planName: params.patch.planName ?? oldSlab.planName,
      versionNo: Number(oldSlab.versionNo) + 1,
      parentSlabId: oldSlab.id,
      incentiveType: params.patch.incentiveType ?? oldSlab.incentiveType,
      territoryId: oldSlab.territoryId,
      brandId: oldSlab.brandId,
      minAchievementPct:
        params.patch.minAchievementPct !== undefined
          ? params.patch.minAchievementPct.toFixed(2)
          : oldSlab.minAchievementPct,
      maxAchievementPct:
        params.patch.maxAchievementPct !== undefined
          ? params.patch.maxAchievementPct === null
            ? null
            : params.patch.maxAchievementPct.toFixed(2)
          : oldSlab.maxAchievementPct,
      rewardMode: params.patch.rewardMode ?? oldSlab.rewardMode,
      rewardValue:
        params.patch.rewardValue !== undefined
          ? params.patch.rewardValue.toFixed(4)
          : oldSlab.rewardValue,
      effectiveFrom: newFrom,
      effectiveTo: params.patch.effectiveTo !== undefined ? params.patch.effectiveTo : null,
      isActive: true,
      notes: params.patch.notes !== undefined ? params.patch.notes : oldSlab.notes,
      createdBy: params.userId,
    })
    .returning();

  return { previousSlab: oldSlab, newSlab };
}

export async function calculateMonthlyCommissions(
  tx: any,
  params: {
    companyId: string;
    periodMonth: string;
    branchId?: string | null;
    salesmanIds?: string[];
    autoSubmitForApproval?: boolean;
    notes?: string;
    idempotencyKey?: string;
    userId: string;
  }
) {
  const { startDate, endDate } = getMonthBounds(params.periodMonth);

  if (params.idempotencyKey) {
    const [existingRun] = await tx
      .select()
      .from(commissionRuns)
      .where(and(eq(commissionRuns.companyId, params.companyId), eq(commissionRuns.idempotencyKey, params.idempotencyKey)))
      .limit(1);
    if (existingRun) {
      const existingStmts = await tx
        .select()
        .from(commissionStatements)
        .where(eq(commissionStatements.commissionRunId, existingRun.id))
        .orderBy(asc(commissionStatements.performanceRank));
      return { deduplicated: true, run: existingRun, statements: existingStmts };
    }
  }

  const policy = await getOrCreateCommissionPolicy(tx, params.companyId);

  // Load salesmen (scoped to branch / selection if specified)
  const smConds: any[] = [eq(salesmen.companyId, params.companyId), eq(salesmen.status, 'ACTIVE')];
  if (params.branchId) smConds.push(eq(salesmen.branchId, params.branchId));

  const smRowsAll = await tx
    .select({
      id: salesmen.id,
      companyId: salesmen.companyId,
      branchId: salesmen.branchId,
      employeeId: salesmen.employeeId,
      territoryId: salesmen.territoryId,
      salesmanCode: salesmen.salesmanCode,
      monthlySalesTarget: salesmen.monthlySalesTarget,
      monthlyRecoveryTarget: salesmen.monthlyRecoveryTarget,
      commissionRate: salesmen.commissionRate,
      fullName: employees.fullName,
    })
    .from(salesmen)
    .innerJoin(employees, eq(salesmen.employeeId, employees.id))
    .where(and(...smConds));

  const targetSalesmen =
    params.salesmanIds && params.salesmanIds.length > 0
      ? smRowsAll.filter((s: any) => params.salesmanIds!.includes(s.id))
      : smRowsAll;

  if (targetSalesmen.length === 0) {
    throw new HttpError(400, 'No active salesmen found matching the selected criteria.');
  }

  // Duplicate Commission Prevention Check (Business Rule 4)
  const existingActiveStmts = await tx
    .select()
    .from(commissionStatements)
    .where(
      and(
        eq(commissionStatements.companyId, params.companyId),
        eq(commissionStatements.periodMonth, params.periodMonth)
      )
    )
    .for('update');

  const activeSalesmanSet = new Set(
    existingActiveStmts.filter((s: any) => s.activePeriodKey !== null && s.status !== 'REJECTED').map((s: any) => s.salesmanId)
  );
  const blockedSalesmen = targetSalesmen.filter((s: any) => activeSalesmanSet.has(s.id));
  if (blockedSalesmen.length > 0) {
    const names = blockedSalesmen.map((s: any) => `${s.fullName} (${s.salesmanCode})`).join(', ');
    throw new HttpError(
      409,
      `Duplicate commission calculation blocked for ${params.periodMonth}: ${names} already have an active or posted commission statement. Reject the existing statement/run first if recalculation is needed.`
    );
  }

  // Sequential tenant-safe reads (Rule: avoid Promise.all on single pg client)
  const allRules = await tx
    .select()
    .from(commissionRules)
    .where(eq(commissionRules.companyId, params.companyId));

  const allSlabs = await tx
    .select()
    .from(incentiveSlabs)
    .where(eq(incentiveSlabs.companyId, params.companyId));

  const allProducts = await tx
    .select({ id: products.id, sku: products.sku, name: products.name, brandId: products.brandId })
    .from(products)
    .where(eq(products.companyId, params.companyId));
  const productMap = new Map<string, any>(allProducts.map((p: any) => [p.id, p]));

  const allCustomers = await tx
    .select({ id: customers.id, territoryId: customers.territoryId })
    .from(customers)
    .where(eq(customers.companyId, params.companyId));
  const customerMap = new Map<string, any>(allCustomers.map((c: any) => [c.id, c]));

  const allDistributors = await tx
    .select({ id: distributors.id, territoryId: distributors.territoryId })
    .from(distributors)
    .where(eq(distributors.companyId, params.companyId));
  const distributorMap = new Map<string, any>(allDistributors.map((d: any) => [d.id, d]));

  const recTargetRows = await tx
    .select()
    .from(recoveryTargets)
    .where(and(eq(recoveryTargets.companyId, params.companyId), eq(recoveryTargets.periodMonth, params.periodMonth)));
  const recTargetMap = new Map<string, number>();
  for (const rt of recTargetRows) {
    if (rt.salesmanId) recTargetMap.set(rt.salesmanId, Number(rt.targetAmount || 0));
  }

  // Load journal entry reversal status so reversed invoices/receipts are strictly excluded (Rule 2)
  const jeRows = await tx
    .select({ id: journalEntries.id, status: journalEntries.status, reversedEntryId: journalEntries.reversedEntryId })
    .from(journalEntries)
    .where(eq(journalEntries.companyId, params.companyId));

  const reversedJeIds = new Set<string>();
  for (const j of jeRows) {
    if (j.status === 'REVERSED') reversedJeIds.add(j.id);
    if (j.reversedEntryId) reversedJeIds.add(j.reversedEntryId);
  }

  // Fetch all invoices for company (we need both period invoices and older invoices for returns/receipt matching)
  const allCompanyInvoices = await tx
    .select()
    .from(salesInvoices)
    .where(eq(salesInvoices.companyId, params.companyId));

  const invoiceMap = new Map<string, any>(allCompanyInvoices.map((i: any) => [i.id, i]));

  // Eligible POSTED non-reversed invoices in periodMonth (Rule 1 & 2)
  const periodEligibleInvoices = allCompanyInvoices.filter((inv: any) => {
    if (inv.status !== 'POSTED') return false;
    if (inv.journalEntryId && reversedJeIds.has(inv.journalEntryId)) return false;
    if (inv.invoiceDate < startDate || inv.invoiceDate > endDate) return false;
    if (!inv.salesmanId) return false;
    return true;
  });

  const periodInvIds = periodEligibleInvoices.map((i: any) => i.id);
  const periodInvoiceItems =
    periodInvIds.length > 0
      ? await tx.select().from(salesInvoiceItems).where(inArray(salesInvoiceItems.salesInvoiceId, periodInvIds))
      : [];
  const itemsByInvoiceId = new Map<string, any[]>();
  for (const item of periodInvoiceItems) {
    const arr = itemsByInvoiceId.get(item.salesInvoiceId) || [];
    arr.push(item);
    itemsByInvoiceId.set(item.salesInvoiceId, arr);
  }

  // Fetch receipts in periodMonth (exclude reversed JEs)
  const allPeriodReceiptsRaw = await tx
    .select()
    .from(receipts)
    .where(
      and(
        eq(receipts.companyId, params.companyId),
        gte(receipts.receiptDate, startDate),
        lte(receipts.receiptDate, endDate)
      )
    );

  const periodEligibleReceipts = allPeriodReceiptsRaw.filter((r: any) => {
    if (r.journalEntryId && reversedJeIds.has(r.journalEntryId)) return false;
    if (r.salesInvoiceId) {
      const linkedInv = invoiceMap.get(r.salesInvoiceId);
      if (!linkedInv || linkedInv.status !== 'POSTED') return false;
      if (linkedInv.journalEntryId && reversedJeIds.has(linkedInv.journalEntryId)) return false;
    }
    return true;
  });

  // Fetch approved returns (excluding PURCHASE_RETURN)
  const allApprovedReturns = await tx
    .select()
    .from(returns)
    .where(and(eq(returns.companyId, params.companyId), eq(returns.status, 'APPROVED')));

  const approvedReturnIds = allApprovedReturns.map((r: any) => r.id);
  const allReturnItems =
    approvedReturnIds.length > 0
      ? await tx.select().from(returnItems).where(inArray(returnItems.returnId, approvedReturnIds))
      : [];
  const retItemsByRetId = new Map<string, any[]>();
  for (const ri of allReturnItems) {
    const arr = retItemsByRetId.get(ri.returnId) || [];
    arr.push(ri);
    retItemsByRetId.set(ri.returnId, arr);
  }

  // Fetch approved/settled credit notes via claims & claimSettlements
  const periodCreditNoteSettlements = await tx
    .select({
      settlementId: claimSettlements.id,
      settlementNumber: claimSettlements.settlementNumber,
      settlementDate: claimSettlements.settlementDate,
      settledAmount: claimSettlements.settledAmount,
      creditNoteNumber: claimSettlements.creditNoteNumber,
      returnId: claimSettlements.returnId,
      journalEntryId: claimSettlements.journalEntryId,
      claimId: claims.id,
      salesInvoiceId: claims.salesInvoiceId,
    })
    .from(claimSettlements)
    .innerJoin(claims, eq(claimSettlements.claimId, claims.id))
    .where(
      and(
        eq(claimSettlements.companyId, params.companyId),
        eq(claimSettlements.settlementType, 'CREDIT_NOTE'),
        gte(claimSettlements.settlementDate, startDate),
        lte(claimSettlements.settlementDate, endDate)
      )
    );

  const runNumber = `COMM-${params.periodMonth}-${Date.now().toString().slice(-5)}`;
  const initialStatus = params.autoSubmitForApproval ? 'PENDING_APPROVAL' : 'CALCULATED';

  const [createdRun] = await tx
    .insert(commissionRuns)
    .values({
      companyId: params.companyId,
      branchId: params.branchId ?? null,
      runNumber,
      periodMonth: params.periodMonth,
      status: initialStatus,
      policySnapshotJson: {
        eligibleBasis: policy.eligibleBasis,
        taxBasis: policy.taxBasis,
        deductReturns: policy.deductReturns,
        deductCreditNotes: policy.deductCreditNotes,
        excludeFreeItems: policy.excludeFreeItems,
        requireManagementApproval: policy.requireManagementApproval,
        applyDefaultSalesmanRateFallback: policy.applyDefaultSalesmanRateFallback,
      },
      calculatedBy: params.userId,
      submittedBy: params.autoSubmitForApproval ? params.userId : null,
      submittedAt: params.autoSubmitForApproval ? new Date() : null,
      idempotencyKey: params.idempotencyKey ?? null,
      notes: params.notes ?? null,
    })
    .returning();

  interface ComputedDraft {
    sm: any;
    eligibleGrossSales: number;
    returnsDeducted: number;
    creditNotesDeducted: number;
    netEligibleSales: number;
    collectedAmount: number;
    recoveredAmount: number;
    monthlySalesTarget: number;
    salesAchievementPct: number;
    monthlyRecoveryTarget: number;
    recoveryAchievementPct: number;
    salesCommissionAmount: number;
    productBrandCommissionAmount: number;
    fixedMonthlyCommissionAmount: number;
    targetIncentiveAmount: number;
    recoveryIncentiveAmount: number;
    collectionIncentiveAmount: number;
    totalCommissionPayable: number;
    performanceScore: number;
    ruleSnapshots: Record<string, any>[];
    lines: any[];
  }

  const drafts: ComputedDraft[] = [];

  const resolvePartyTerritoryId = (invOrRec: any, sm: any): string | null => {
    if (invOrRec?.customerId) {
      const cust = customerMap.get(invOrRec.customerId);
      if (cust?.territoryId) return cust.territoryId;
    }
    if (invOrRec?.distributorId) {
      const dist = distributorMap.get(invOrRec.distributorId);
      if (dist?.territoryId) return dist.territoryId;
    }
    return sm.territoryId ?? null;
  };

  for (const sm of targetSalesmen) {
    const smInvoices = periodEligibleInvoices.filter((i: any) => i.salesmanId === sm.id);
    const smReceipts = periodEligibleReceipts.filter((r: any) => {
      if (r.salesmanId === sm.id) return true;
      if (!r.salesmanId && r.salesInvoiceId) {
        const inv = invoiceMap.get(r.salesInvoiceId);
        return inv?.salesmanId === sm.id;
      }
      return false;
    });

    const linesToCreate: any[] = [];
    const ruleSnapshotMap = new Map<string, Record<string, any>>();
    const trackRuleSnapshot = (rule: any) => {
      if (!rule) return;
      ruleSnapshotMap.set(rule.id, {
        kind: 'RULE',
        id: rule.id,
        ruleCode: rule.ruleCode,
        ruleName: rule.ruleName,
        versionNo: rule.versionNo,
        ruleScope: rule.ruleScope,
        calcBasis: rule.calcBasis,
        commissionMode: rule.commissionMode,
        ratePercent: Number(rule.ratePercent),
        fixedAmount: Number(rule.fixedAmount),
        effectiveFrom: rule.effectiveFrom,
        effectiveTo: rule.effectiveTo,
      });
    };
    const trackSlabSnapshot = (slab: any) => {
      if (!slab) return;
      ruleSnapshotMap.set(`SLAB:${slab.id}`, {
        kind: 'SLAB',
        id: slab.id,
        planCode: slab.planCode,
        planName: slab.planName,
        versionNo: slab.versionNo,
        incentiveType: slab.incentiveType,
        minAchievementPct: Number(slab.minAchievementPct),
        maxAchievementPct: slab.maxAchievementPct !== null ? Number(slab.maxAchievementPct) : null,
        rewardMode: slab.rewardMode,
        rewardValue: Number(slab.rewardValue),
      });
    };

    let eligibleGrossSales = 0;
    let returnsDeducted = 0;
    let creditNotesDeducted = 0;
    let collectedAmount = 0;
    let salesCommissionAmount = 0;
    let productBrandCommissionAmount = 0;
    let fixedMonthlyCommissionAmount = 0;
    let targetIncentiveAmount = 0;
    let recoveryIncentiveAmount = 0;
    let collectionIncentiveAmount = 0;

    // Collection ratio map per invoice when eligibleBasis === 'COLLECTED_AMOUNTS'
    const smReceiptsTotal = round2(smReceipts.reduce((s: number, r: any) => s + Number(r.amount || 0), 0));
    collectedAmount = smReceiptsTotal;

    const getInvoiceBaseValue = (inv: any) => {
      if (policy.taxBasis === 'GROSS_TOTAL') return round2(Number(inv.netTotal));
      return round2(Math.max(0, Number(inv.subtotal) - Number(inv.discountTotal)));
    };

    // 1. Evaluate eligible posted sales invoices & items (if policy allows POSTED_SALES or HYBRID, OR COLLECTED_AMOUNTS)
    const invBaseAmountsById = new Map<string, number>();
    const smReturnIdsHandled = new Set<string>();

    for (const inv of smInvoices) {
      const invTerritoryId = resolvePartyTerritoryId(inv, sm);
      const invBase = getInvoiceBaseValue(inv);
      // If policy is COLLECTED_AMOUNTS, commissionable factor for this invoice is collected portion (paidAmount / netTotal)
      const collectedFactor =
        policy.eligibleBasis === 'COLLECTED_AMOUNTS'
          ? inv.saleType === 'CASH'
            ? 1
            : Number(inv.netTotal) > 0
              ? Math.min(1, Math.max(0, Number(inv.paidAmount || 0) / Number(inv.netTotal)))
              : 0
          : 1;

      const commissionableInvBase = round2(invBase * collectedFactor);
      invBaseAmountsById.set(inv.id, commissionableInvBase);
      eligibleGrossSales = round2(eligibleGrossSales + invBase);

      const items = itemsByInvoiceId.get(inv.id) || [];
      let invItemBaseSum = 0;
      const eligibleItems: any[] = [];
      for (const item of items) {
        if (policy.excludeFreeItems && (item.isFreeItem || Number(item.lineTotal) <= 0)) continue;
        const rawLineBase =
          policy.taxBasis === 'GROSS_TOTAL'
            ? round2(Number(item.lineTotal))
            : round2(Math.max(0, Number(item.lineTotal) - Number(item.taxAmount || 0)));
        if (rawLineBase <= 0) continue;
        invItemBaseSum = round2(invItemBaseSum + rawLineBase);
        eligibleItems.push({ item, rawLineBase });
      }

      // Evaluate line-level SALES rules (PERCENTAGE or FIXED_PER_UNIT)
      if (eligibleItems.length > 0) {
        for (const { item, rawLineBase } of eligibleItems) {
          const prod = productMap.get(item.productId);
          const lineBase = round2(rawLineBase * collectedFactor);
          if (lineBase <= 0) continue;

          const matched = matchBestRule(allRules, {
            txnDate: inv.invoiceDate,
            branchId: inv.branchId || sm.branchId,
            calcBasis: 'SALES',
            modes: ['PERCENTAGE', 'FIXED_PER_UNIT'],
            productId: item.productId,
            brandId: prod?.brandId ?? null,
            territoryId: invTerritoryId,
            salesmanId: sm.id,
          });

          if (matched) {
            trackRuleSnapshot(matched);
            const qty = Number(item.baseQty || 0);
            let commAmt = 0;
            let rateApplied = 0;
            if (matched.commissionMode === 'PERCENTAGE') {
              rateApplied = Number(matched.ratePercent || 0);
              commAmt = round2((lineBase * rateApplied) / 100);
            } else {
              rateApplied = Number(matched.fixedAmount || 0);
              commAmt = round2(qty * collectedFactor * rateApplied);
            }

            if (matched.ruleScope === 'PRODUCT' || matched.ruleScope === 'BRAND') {
              productBrandCommissionAmount = round2(productBrandCommissionAmount + commAmt);
            } else {
              salesCommissionAmount = round2(salesCommissionAmount + commAmt);
            }

            linesToCreate.push({
              sourceType: 'INVOICE_ITEM',
              sourceId: item.id,
              sourceNumber: inv.invoiceNumber,
              sourceDate: inv.invoiceDate,
              productId: item.productId,
              brandId: prod?.brandId ?? null,
              territoryId: invTerritoryId,
              ruleId: matched.id,
              slabId: null,
              ruleVersionNo: matched.versionNo,
              ruleSummary: `${matched.ruleCode} v${matched.versionNo} (${matched.ruleScope} ${matched.commissionMode})`,
              calcBasis: 'SALES',
              commissionMode: matched.commissionMode,
              baseAmount: lineBase,
              qtyUnits: qty,
              rateApplied,
              commissionAmount: commAmt,
            });
          } else if (policy.applyDefaultSalesmanRateFallback && Number(sm.commissionRate || 0) > 0) {
            const rate = Number(sm.commissionRate);
            const commAmt = round2((lineBase * rate) / 100);
            salesCommissionAmount = round2(salesCommissionAmount + commAmt);
            linesToCreate.push({
              sourceType: 'INVOICE_ITEM',
              sourceId: item.id,
              sourceNumber: inv.invoiceNumber,
              sourceDate: inv.invoiceDate,
              productId: item.productId,
              brandId: prod?.brandId ?? null,
              territoryId: invTerritoryId,
              ruleId: null,
              slabId: null,
              ruleVersionNo: null,
              ruleSummary: `Salesman Default Rate (${rate}%)`,
              calcBasis: 'SALES',
              commissionMode: 'PERCENTAGE',
              baseAmount: lineBase,
              qtyUnits: Number(item.baseQty || 0),
              rateApplied: rate,
              commissionAmount: commAmt,
            });
          }
        }
      } else if (commissionableInvBase > 0) {
        // Fallback if invoice has no separate item lines
        const matched = matchBestRule(allRules, {
          txnDate: inv.invoiceDate,
          branchId: inv.branchId || sm.branchId,
          calcBasis: 'SALES',
          modes: ['PERCENTAGE'],
          territoryId: invTerritoryId,
          salesmanId: sm.id,
        });
        const rate = matched ? Number(matched.ratePercent || 0) : policy.applyDefaultSalesmanRateFallback ? Number(sm.commissionRate || 0) : 0;
        if (matched) trackRuleSnapshot(matched);
        if (rate > 0) {
          const commAmt = round2((commissionableInvBase * rate) / 100);
          salesCommissionAmount = round2(salesCommissionAmount + commAmt);
          linesToCreate.push({
            sourceType: 'INVOICE',
            sourceId: inv.id,
            sourceNumber: inv.invoiceNumber,
            sourceDate: inv.invoiceDate,
            productId: null,
            brandId: null,
            territoryId: invTerritoryId,
            ruleId: matched?.id ?? null,
            slabId: null,
            ruleVersionNo: matched?.versionNo ?? null,
            ruleSummary: matched ? `${matched.ruleCode} v${matched.versionNo} (${matched.ruleScope})` : `Salesman Default Rate (${rate}%)`,
            calcBasis: 'SALES',
            commissionMode: 'PERCENTAGE',
            baseAmount: commissionableInvBase,
            qtyUnits: 1,
            rateApplied: rate,
            commissionAmount: commAmt,
          });
        }
      }

      // Also check FIXED_PER_INVOICE rules (e.g., fixed Rs. 250 per eligible invoice)
      if (commissionableInvBase > 0) {
        const fixedInvRule = matchBestRule(allRules, {
          txnDate: inv.invoiceDate,
          branchId: inv.branchId || sm.branchId,
          calcBasis: 'SALES',
          modes: ['FIXED_PER_INVOICE'],
          territoryId: invTerritoryId,
          salesmanId: sm.id,
        });
        if (fixedInvRule) {
          trackRuleSnapshot(fixedInvRule);
          const fixedAmt = round2(Number(fixedInvRule.fixedAmount || 0));
          salesCommissionAmount = round2(salesCommissionAmount + fixedAmt);
          linesToCreate.push({
            sourceType: 'INVOICE',
            sourceId: inv.id,
            sourceNumber: inv.invoiceNumber,
            sourceDate: inv.invoiceDate,
            productId: null,
            brandId: null,
            territoryId: invTerritoryId,
            ruleId: fixedInvRule.id,
            slabId: null,
            ruleVersionNo: fixedInvRule.versionNo,
            ruleSummary: `${fixedInvRule.ruleCode} v${fixedInvRule.versionNo} (FIXED_PER_INVOICE)`,
            calcBasis: 'SALES',
            commissionMode: 'FIXED_PER_INVOICE',
            baseAmount: commissionableInvBase,
            qtyUnits: 1,
            rateApplied: fixedAmt,
            commissionAmount: fixedAmt,
          });
        }
      }
    }

    // 2. Deduct Approved Returns (Business Rule 3)
    if (policy.deductReturns) {
      for (const ret of allApprovedReturns) {
        if (ret.returnType === 'PURCHASE_RETURN') continue;
        if (ret.journalEntryId && reversedJeIds.has(ret.journalEntryId)) continue;
        const retDate = new Date(ret.createdAt).toISOString().slice(0, 10);
        if (retDate < startDate || retDate > endDate) continue;

        let linkedInv: any = ret.salesInvoiceId ? invoiceMap.get(ret.salesInvoiceId) : null;
        if (linkedInv && linkedInv.salesmanId !== sm.id) continue;
        if (!linkedInv) {
          // If return has no direct salesInvoiceId, check if party belongs to this salesman's period invoices (only attribute if salesman had invoices for same customer/distributor)
          const samePartyInv = smInvoices.find(
            (i: any) => (ret.customerId && i.customerId === ret.customerId) || (ret.distributorId && i.distributorId === ret.distributorId)
          );
          if (!samePartyInv) continue;
          linkedInv = samePartyInv;
        }
        if (linkedInv.status !== 'POSTED') continue;
        if (linkedInv.journalEntryId && reversedJeIds.has(linkedInv.journalEntryId)) continue;

        smReturnIdsHandled.add(ret.id);
        const retAmt = round2(Number(ret.totalAmount || 0));
        returnsDeducted = round2(returnsDeducted + retAmt);

        const retItems = retItemsByRetId.get(ret.id) || [];
        const terrId = resolvePartyTerritoryId(ret, sm);
        let retCommDeducted = 0;

        if (retItems.length > 0) {
          for (const ri of retItems) {
            const prod = productMap.get(ri.productId);
            const matched = matchBestRule(allRules, {
              txnDate: linkedInv.invoiceDate,
              branchId: ret.branchId || sm.branchId,
              calcBasis: 'SALES',
              modes: ['PERCENTAGE', 'FIXED_PER_UNIT'],
              productId: ri.productId,
              brandId: prod?.brandId ?? null,
              territoryId: terrId,
              salesmanId: sm.id,
            });
            const qty = Number(ri.qtyBaseUnits || 0);
            const lineVal = round2(Number(ri.lineTotal || 0));
            let ded = 0;
            let rate = 0;
            if (matched) {
              trackRuleSnapshot(matched);
              if (matched.commissionMode === 'PERCENTAGE') {
                rate = Number(matched.ratePercent || 0);
                ded = round2((lineVal * rate) / 100);
              } else {
                rate = Number(matched.fixedAmount || 0);
                ded = round2(qty * rate);
              }
              if (matched.ruleScope === 'PRODUCT' || matched.ruleScope === 'BRAND') {
                productBrandCommissionAmount = round2(productBrandCommissionAmount - ded);
              } else {
                salesCommissionAmount = round2(salesCommissionAmount - ded);
              }
            } else if (policy.applyDefaultSalesmanRateFallback && Number(sm.commissionRate || 0) > 0) {
              rate = Number(sm.commissionRate);
              ded = round2((lineVal * rate) / 100);
              salesCommissionAmount = round2(salesCommissionAmount - ded);
            }
            retCommDeducted = round2(retCommDeducted + ded);
            linesToCreate.push({
              sourceType: 'RETURN',
              sourceId: ret.id,
              sourceNumber: ret.noteNumber || ret.returnNumber,
              sourceDate: retDate,
              productId: ri.productId,
              brandId: prod?.brandId ?? null,
              territoryId: terrId,
              ruleId: matched?.id ?? null,
              slabId: null,
              ruleVersionNo: matched?.versionNo ?? null,
              ruleSummary: `Return Clawback (${ret.returnNumber})`,
              calcBasis: 'SALES',
              commissionMode: matched?.commissionMode || 'PERCENTAGE',
              baseAmount: -lineVal,
              qtyUnits: -qty,
              rateApplied: rate,
              commissionAmount: -ded,
            });
          }
        } else if (retAmt > 0) {
          const fallbackRate = Number(sm.commissionRate || 0);
          const ded = round2((retAmt * fallbackRate) / 100);
          salesCommissionAmount = round2(salesCommissionAmount - ded);
          linesToCreate.push({
            sourceType: 'RETURN',
            sourceId: ret.id,
            sourceNumber: ret.noteNumber || ret.returnNumber,
            sourceDate: retDate,
            productId: null,
            brandId: null,
            territoryId: terrId,
            ruleId: null,
            slabId: null,
            ruleVersionNo: null,
            ruleSummary: `Return Clawback (${ret.returnNumber})`,
            calcBasis: 'SALES',
            commissionMode: 'PERCENTAGE',
            baseAmount: -retAmt,
            qtyUnits: 0,
            rateApplied: fallbackRate,
            commissionAmount: -ded,
          });
        }
      }
    }

    // 3. Deduct Approved Credit Notes from Claim Settlements (Business Rule 3)
    if (policy.deductCreditNotes) {
      for (const cn of periodCreditNoteSettlements) {
        if (cn.journalEntryId && reversedJeIds.has(cn.journalEntryId)) continue;
        if (cn.returnId && smReturnIdsHandled.has(cn.returnId)) continue; // Already deducted via return
        if (!cn.salesInvoiceId) continue;
        const linkedInv = invoiceMap.get(cn.salesInvoiceId);
        if (!linkedInv || linkedInv.salesmanId !== sm.id || linkedInv.status !== 'POSTED') continue;
        if (linkedInv.journalEntryId && reversedJeIds.has(linkedInv.journalEntryId)) continue;

        const cnAmt = round2(Number(cn.settledAmount || 0));
        if (cnAmt <= 0) continue;
        creditNotesDeducted = round2(creditNotesDeducted + cnAmt);

        const terrId = resolvePartyTerritoryId(linkedInv, sm);
        const matched = matchBestRule(allRules, {
          txnDate: linkedInv.invoiceDate,
          branchId: linkedInv.branchId || sm.branchId,
          calcBasis: 'SALES',
          modes: ['PERCENTAGE'],
          territoryId: terrId,
          salesmanId: sm.id,
        });
        const rate = matched
          ? Number(matched.ratePercent || 0)
          : policy.applyDefaultSalesmanRateFallback
            ? Number(sm.commissionRate || 0)
            : 0;
        const ded = round2((cnAmt * rate) / 100);
        salesCommissionAmount = round2(salesCommissionAmount - ded);

        linesToCreate.push({
          sourceType: 'CREDIT_NOTE',
          sourceId: cn.settlementId,
          sourceNumber: cn.creditNoteNumber || cn.settlementNumber,
          sourceDate: cn.settlementDate,
          productId: null,
          brandId: null,
          territoryId: terrId,
          ruleId: matched?.id ?? null,
          slabId: null,
          ruleVersionNo: matched?.versionNo ?? null,
          ruleSummary: `Credit Note Deduction (${cn.creditNoteNumber || cn.settlementNumber})`,
          calcBasis: 'SALES',
          commissionMode: 'PERCENTAGE',
          baseAmount: -cnAmt,
          qtyUnits: 0,
          rateApplied: rate,
          commissionAmount: -ded,
        });
      }
    }

    const netEligibleSales = round2(Math.max(0, eligibleGrossSales - returnsDeducted - creditNotesDeducted));

    // 4. Collection & Recovery Commission Rules (when policy is COLLECTED_AMOUNTS or HYBRID)
    if (policy.eligibleBasis === 'COLLECTED_AMOUNTS' || policy.eligibleBasis === 'HYBRID') {
      for (const rec of smReceipts) {
        const recAmt = round2(Number(rec.amount || 0));
        if (recAmt <= 0) continue;
        const recTerrId = resolvePartyTerritoryId(rec, sm);
        const matchedRecRule =
          matchBestRule(allRules, {
            txnDate: rec.receiptDate,
            branchId: rec.branchId || sm.branchId,
            calcBasis: 'COLLECTION',
            modes: ['PERCENTAGE', 'FIXED_PER_INVOICE'],
            territoryId: recTerrId,
            salesmanId: sm.id,
          }) ||
          matchBestRule(allRules, {
            txnDate: rec.receiptDate,
            branchId: rec.branchId || sm.branchId,
            calcBasis: 'RECOVERY',
            modes: ['PERCENTAGE', 'FIXED_PER_INVOICE'],
            territoryId: recTerrId,
            salesmanId: sm.id,
          });

        if (matchedRecRule) {
          trackRuleSnapshot(matchedRecRule);
          const rate =
            matchedRecRule.commissionMode === 'PERCENTAGE'
              ? Number(matchedRecRule.ratePercent || 0)
              : Number(matchedRecRule.fixedAmount || 0);
          const amt =
            matchedRecRule.commissionMode === 'PERCENTAGE'
              ? round2((recAmt * rate) / 100)
              : round2(rate);
          collectionIncentiveAmount = round2(collectionIncentiveAmount + amt);
          linesToCreate.push({
            sourceType: 'RECEIPT',
            sourceId: rec.id,
            sourceNumber: rec.receiptNumber,
            sourceDate: rec.receiptDate,
            productId: null,
            brandId: null,
            territoryId: recTerrId,
            ruleId: matchedRecRule.id,
            slabId: null,
            ruleVersionNo: matchedRecRule.versionNo,
            ruleSummary: `${matchedRecRule.ruleCode} v${matchedRecRule.versionNo} (${matchedRecRule.calcBasis})`,
            calcBasis: matchedRecRule.calcBasis,
            commissionMode: matchedRecRule.commissionMode,
            baseAmount: recAmt,
            qtyUnits: 1,
            rateApplied: rate,
            commissionAmount: amt,
          });
        }
      }
    }

    // 5. Fixed Monthly Commission Rules
    const fixedMonthlyRule = matchBestRule(allRules, {
      txnDate: endDate,
      branchId: sm.branchId,
      calcBasis: 'SALES',
      modes: ['FIXED_MONTHLY'],
      territoryId: sm.territoryId ?? null,
      salesmanId: sm.id,
    });
    if (fixedMonthlyRule) {
      trackRuleSnapshot(fixedMonthlyRule);
      const fixedMonthly = round2(Number(fixedMonthlyRule.fixedAmount || 0));
      fixedMonthlyCommissionAmount = round2(fixedMonthlyCommissionAmount + fixedMonthly);
      linesToCreate.push({
        sourceType: 'FIXED_MONTHLY',
        sourceId: fixedMonthlyRule.id,
        sourceNumber: fixedMonthlyRule.ruleCode,
        sourceDate: endDate,
        productId: null,
        brandId: null,
        territoryId: sm.territoryId ?? null,
        ruleId: fixedMonthlyRule.id,
        slabId: null,
        ruleVersionNo: fixedMonthlyRule.versionNo,
        ruleSummary: `${fixedMonthlyRule.ruleCode} v${fixedMonthlyRule.versionNo} (FIXED_MONTHLY)`,
        calcBasis: 'SALES',
        commissionMode: 'FIXED_MONTHLY',
        baseAmount: netEligibleSales,
        qtyUnits: 1,
        rateApplied: fixedMonthly,
        commissionAmount: fixedMonthly,
      });
    }

    // Floor negative clawback subtotals only if gross went below zero, keep accurate net
    salesCommissionAmount = round2(Math.max(0, salesCommissionAmount));
    productBrandCommissionAmount = round2(Math.max(0, productBrandCommissionAmount));

    // 6. Target, Recovery & Collection Achievement Slabs
    const monthlySalesTarget = round2(Number(sm.monthlySalesTarget || 0));
    const salesAchievementPct = monthlySalesTarget > 0 ? round2((netEligibleSales / monthlySalesTarget) * 100) : 0;

    const monthlyRecoveryTarget = round2(recTargetMap.get(sm.id) ?? Number(sm.monthlyRecoveryTarget || 0));
    const recoveredAmount = collectedAmount;
    const recoveryAchievementPct =
      monthlyRecoveryTarget > 0 ? round2((recoveredAmount / monthlyRecoveryTarget) * 100) : 0;

    const salesSlabMatch = evaluateBestSlab(allSlabs, {
      incentiveType: 'SALES_TARGET',
      achievementPct: salesAchievementPct,
      achievedAmount: netEligibleSales,
      targetAmount: monthlySalesTarget,
      branchId: sm.branchId,
      territoryId: sm.territoryId ?? null,
      periodEnd: endDate,
    });
    if (salesSlabMatch && salesSlabMatch.amount > 0) {
      trackSlabSnapshot(salesSlabMatch.slab);
      targetIncentiveAmount = salesSlabMatch.amount;
      linesToCreate.push({
        sourceType: 'SALES_TARGET_SLAB',
        sourceId: salesSlabMatch.slab.id,
        sourceNumber: salesSlabMatch.slab.planCode,
        sourceDate: endDate,
        productId: null,
        brandId: null,
        territoryId: sm.territoryId ?? null,
        ruleId: null,
        slabId: salesSlabMatch.slab.id,
        ruleVersionNo: salesSlabMatch.slab.versionNo,
        ruleSummary: `${salesSlabMatch.slab.planCode} v${salesSlabMatch.slab.versionNo} (${salesAchievementPct.toFixed(1)}% Sales Target)`,
        calcBasis: 'SALES',
        commissionMode: salesSlabMatch.slab.rewardMode,
        baseAmount: netEligibleSales,
        qtyUnits: 1,
        rateApplied: Number(salesSlabMatch.slab.rewardValue),
        commissionAmount: targetIncentiveAmount,
      });
    }

    const recoverySlabMatch = evaluateBestSlab(allSlabs, {
      incentiveType: 'RECOVERY_TARGET',
      achievementPct: recoveryAchievementPct,
      achievedAmount: recoveredAmount,
      targetAmount: monthlyRecoveryTarget,
      branchId: sm.branchId,
      territoryId: sm.territoryId ?? null,
      periodEnd: endDate,
    });
    if (recoverySlabMatch && recoverySlabMatch.amount > 0) {
      trackSlabSnapshot(recoverySlabMatch.slab);
      recoveryIncentiveAmount = recoverySlabMatch.amount;
      linesToCreate.push({
        sourceType: 'RECOVERY_TARGET_SLAB',
        sourceId: recoverySlabMatch.slab.id,
        sourceNumber: recoverySlabMatch.slab.planCode,
        sourceDate: endDate,
        productId: null,
        brandId: null,
        territoryId: sm.territoryId ?? null,
        ruleId: null,
        slabId: recoverySlabMatch.slab.id,
        ruleVersionNo: recoverySlabMatch.slab.versionNo,
        ruleSummary: `${recoverySlabMatch.slab.planCode} v${recoverySlabMatch.slab.versionNo} (${recoveryAchievementPct.toFixed(1)}% Recovery Target)`,
        calcBasis: 'RECOVERY',
        commissionMode: recoverySlabMatch.slab.rewardMode,
        baseAmount: recoveredAmount,
        qtyUnits: 1,
        rateApplied: Number(recoverySlabMatch.slab.rewardValue),
        commissionAmount: recoveryIncentiveAmount,
      });
    }

    const collectionRatioPct =
      netEligibleSales > 0 ? round2((collectedAmount / netEligibleSales) * 100) : recoveryAchievementPct;
    const collectionSlabMatch = evaluateBestSlab(allSlabs, {
      incentiveType: 'COLLECTION_BASED',
      achievementPct: collectionRatioPct,
      achievedAmount: collectedAmount,
      targetAmount: netEligibleSales > 0 ? netEligibleSales : monthlyRecoveryTarget,
      branchId: sm.branchId,
      territoryId: sm.territoryId ?? null,
      periodEnd: endDate,
    });
    if (collectionSlabMatch && collectionSlabMatch.amount > 0) {
      trackSlabSnapshot(collectionSlabMatch.slab);
      collectionIncentiveAmount = round2(collectionIncentiveAmount + collectionSlabMatch.amount);
      linesToCreate.push({
        sourceType: 'COLLECTION_SLAB',
        sourceId: collectionSlabMatch.slab.id,
        sourceNumber: collectionSlabMatch.slab.planCode,
        sourceDate: endDate,
        productId: null,
        brandId: null,
        territoryId: sm.territoryId ?? null,
        ruleId: null,
        slabId: collectionSlabMatch.slab.id,
        ruleVersionNo: collectionSlabMatch.slab.versionNo,
        ruleSummary: `${collectionSlabMatch.slab.planCode} v${collectionSlabMatch.slab.versionNo} (${collectionRatioPct.toFixed(1)}% Collection Ratio)`,
        calcBasis: 'COLLECTION',
        commissionMode: collectionSlabMatch.slab.rewardMode,
        baseAmount: collectedAmount,
        qtyUnits: 1,
        rateApplied: Number(collectionSlabMatch.slab.rewardValue),
        commissionAmount: collectionSlabMatch.amount,
      });
    }

    const totalCommissionPayable = round2(
      salesCommissionAmount +
        productBrandCommissionAmount +
        fixedMonthlyCommissionAmount +
        targetIncentiveAmount +
        recoveryIncentiveAmount +
        collectionIncentiveAmount
    );

    const performanceScore = round2(salesAchievementPct * 0.55 + recoveryAchievementPct * 0.45);

    drafts.push({
      sm,
      eligibleGrossSales,
      returnsDeducted,
      creditNotesDeducted,
      netEligibleSales,
      collectedAmount,
      recoveredAmount,
      monthlySalesTarget,
      salesAchievementPct,
      monthlyRecoveryTarget,
      recoveryAchievementPct,
      salesCommissionAmount,
      productBrandCommissionAmount,
      fixedMonthlyCommissionAmount,
      targetIncentiveAmount,
      recoveryIncentiveAmount,
      collectionIncentiveAmount,
      totalCommissionPayable,
      performanceScore,
      ruleSnapshots: Array.from(ruleSnapshotMap.values()),
      lines: linesToCreate,
    });
  }

  // Assign deterministic performance ranking
  drafts.sort((a, b) => {
    if (b.performanceScore !== a.performanceScore) return b.performanceScore - a.performanceScore;
    if (b.netEligibleSales !== a.netEligibleSales) return b.netEligibleSales - a.netEligibleSales;
    if (b.recoveredAmount !== a.recoveredAmount) return b.recoveredAmount - a.recoveredAmount;
    return a.sm.salesmanCode.localeCompare(b.sm.salesmanCode);
  });

  const insertedStatements: any[] = [];
  let totalEligibleSales = 0;
  let totalReturnsDeducted = 0;
  let totalCreditNotesDeducted = 0;
  let totalNetSales = 0;
  let totalCollections = 0;
  let totalBaseCommission = 0;
  let totalProductBrandCommission = 0;
  let totalTargetIncentive = 0;
  let totalRecoveryIncentive = 0;
  let totalCollectionIncentive = 0;
  let totalPayableAmount = 0;

  for (let i = 0; i < drafts.length; i++) {
    const d = drafts[i];
    const rank = i + 1;
    const stmtNum = `STMT-${params.periodMonth}-${d.sm.salesmanCode}-${Date.now().toString().slice(-4)}`;

    const [stmt] = await tx
      .insert(commissionStatements)
      .values({
        commissionRunId: createdRun.id,
        companyId: params.companyId,
        branchId: d.sm.branchId,
        salesmanId: d.sm.id,
        employeeId: d.sm.employeeId,
        territoryId: d.sm.territoryId ?? null,
        periodMonth: params.periodMonth,
        activePeriodKey: `${params.periodMonth}:${d.sm.id}`,
        statementNumber: stmtNum,
        eligibleGrossSales: d.eligibleGrossSales.toFixed(2),
        returnsDeducted: d.returnsDeducted.toFixed(2),
        creditNotesDeducted: d.creditNotesDeducted.toFixed(2),
        netEligibleSales: d.netEligibleSales.toFixed(2),
        collectedAmount: d.collectedAmount.toFixed(2),
        recoveredAmount: d.recoveredAmount.toFixed(2),
        monthlySalesTarget: d.monthlySalesTarget.toFixed(2),
        salesAchievementPct: d.salesAchievementPct.toFixed(2),
        monthlyRecoveryTarget: d.monthlyRecoveryTarget.toFixed(2),
        recoveryAchievementPct: d.recoveryAchievementPct.toFixed(2),
        salesCommissionAmount: d.salesCommissionAmount.toFixed(2),
        productBrandCommissionAmount: d.productBrandCommissionAmount.toFixed(2),
        fixedMonthlyCommissionAmount: d.fixedMonthlyCommissionAmount.toFixed(2),
        targetIncentiveAmount: d.targetIncentiveAmount.toFixed(2),
        recoveryIncentiveAmount: d.recoveryIncentiveAmount.toFixed(2),
        collectionIncentiveAmount: d.collectionIncentiveAmount.toFixed(2),
        totalCommissionPayable: d.totalCommissionPayable.toFixed(2),
        performanceScore: d.performanceScore.toFixed(2),
        performanceRank: rank,
        status: initialStatus,
        ruleSnapshotJson: d.ruleSnapshots,
      })
      .returning();

    for (const line of d.lines) {
      await tx.insert(commissionLineItems).values({
        statementId: stmt.id,
        commissionRunId: createdRun.id,
        companyId: params.companyId,
        salesmanId: d.sm.id,
        periodMonth: params.periodMonth,
        sourceType: line.sourceType,
        sourceId: line.sourceId ?? null,
        sourceNumber: line.sourceNumber ?? null,
        sourceDate: line.sourceDate ?? null,
        productId: line.productId ?? null,
        brandId: line.brandId ?? null,
        territoryId: line.territoryId ?? null,
        ruleId: line.ruleId ?? null,
        slabId: line.slabId ?? null,
        ruleVersionNo: line.ruleVersionNo ?? null,
        ruleSummary: line.ruleSummary,
        calcBasis: line.calcBasis,
        commissionMode: line.commissionMode,
        baseAmount: Number(line.baseAmount).toFixed(2),
        qtyUnits: Number(line.qtyUnits).toFixed(3),
        rateApplied: Number(line.rateApplied).toFixed(4),
        commissionAmount: Number(line.commissionAmount).toFixed(2),
      });
    }

    insertedStatements.push(stmt);
    totalEligibleSales = round2(totalEligibleSales + d.eligibleGrossSales);
    totalReturnsDeducted = round2(totalReturnsDeducted + d.returnsDeducted);
    totalCreditNotesDeducted = round2(totalCreditNotesDeducted + d.creditNotesDeducted);
    totalNetSales = round2(totalNetSales + d.netEligibleSales);
    totalCollections = round2(totalCollections + d.collectedAmount);
    totalBaseCommission = round2(totalBaseCommission + d.salesCommissionAmount + d.fixedMonthlyCommissionAmount);
    totalProductBrandCommission = round2(totalProductBrandCommission + d.productBrandCommissionAmount);
    totalTargetIncentive = round2(totalTargetIncentive + d.targetIncentiveAmount);
    totalRecoveryIncentive = round2(totalRecoveryIncentive + d.recoveryIncentiveAmount);
    totalCollectionIncentive = round2(totalCollectionIncentive + d.collectionIncentiveAmount);
    totalPayableAmount = round2(totalPayableAmount + d.totalCommissionPayable);
  }

  const [updatedRun] = await tx
    .update(commissionRuns)
    .set({
      salesmenCount: insertedStatements.length,
      totalEligibleSales: totalEligibleSales.toFixed(2),
      totalReturnsDeducted: totalReturnsDeducted.toFixed(2),
      totalCreditNotesDeducted: totalCreditNotesDeducted.toFixed(2),
      totalNetSales: totalNetSales.toFixed(2),
      totalCollections: totalCollections.toFixed(2),
      totalBaseCommission: totalBaseCommission.toFixed(2),
      totalProductBrandCommission: totalProductBrandCommission.toFixed(2),
      totalTargetIncentive: totalTargetIncentive.toFixed(2),
      totalRecoveryIncentive: totalRecoveryIncentive.toFixed(2),
      totalCollectionIncentive: totalCollectionIncentive.toFixed(2),
      totalPayableAmount: totalPayableAmount.toFixed(2),
      updatedAt: new Date(),
    })
    .where(eq(commissionRuns.id, createdRun.id))
    .returning();

  return { deduplicated: false, run: updatedRun, statements: insertedStatements };
}

/**
 * Shared Payroll + Commission Integration helper.
 * Used by BOTH `POST /hr/payroll/run` and `POST /commissions/runs/:id/post-to-payroll`.
 * Enforces Business Rule 5: Only APPROVED commission statements can ever be posted to payroll.
 */
export async function executePayrollRunWithCommissions(
  tx: any,
  params: {
    companyId: string;
    branchId: string | null;
    periodMonth: string;
    paidFromAccountId: string;
    userId: string;
    commissionRunId?: string;
  }
) {
  const [existingPayroll] = await tx
    .select()
    .from(payrollRuns)
    .where(and(eq(payrollRuns.companyId, params.companyId), eq(payrollRuns.periodMonth, params.periodMonth)))
    .for('update');

  // Check if a specific commission run was passed to post
  if (params.commissionRunId) {
    const [targetRun] = await tx
      .select()
      .from(commissionRuns)
      .where(and(eq(commissionRuns.id, params.commissionRunId), eq(commissionRuns.companyId, params.companyId)))
      .for('update');
    if (!targetRun) throw new HttpError(404, 'Commission run not found.');
    if (targetRun.status === 'POSTED_TO_PAYROLL') {
      throw new HttpError(409, 'Commission run has already been posted to payroll.');
    }
    if (targetRun.status !== 'APPROVED') {
      throw new HttpError(
        409,
        `Management approval is required before payroll posting (current status: ${targetRun.status}).`
      );
    }
  }

  // Pull APPROVED, unposted commission statements for this periodMonth
  const stmtConds: any[] = [
    eq(commissionStatements.companyId, params.companyId),
    eq(commissionStatements.periodMonth, params.periodMonth),
    eq(commissionStatements.status, 'APPROVED'),
    isNull(commissionStatements.payrollRunId),
  ];
  if (params.commissionRunId) {
    stmtConds.push(eq(commissionStatements.commissionRunId, params.commissionRunId));
  }

  const approvedStmts = await tx
    .select()
    .from(commissionStatements)
    .where(and(...stmtConds))
    .for('update');

  if (params.commissionRunId && approvedStmts.length === 0) {
    throw new HttpError(409, 'No approved unposted salesman statements found in this commission run.');
  }

  const incentivesByEmployee = new Map<string, { total: number; stmts: any[] }>();
  for (const st of approvedStmts) {
    const cur = incentivesByEmployee.get(st.employeeId) || { total: 0, stmts: [] };
    cur.total = round2(cur.total + Number(st.totalCommissionPayable || 0));
    cur.stmts.push(st);
    incentivesByEmployee.set(st.employeeId, cur);
  }

  // Case A: Payroll for periodMonth already ran earlier -> post an immutable supplemental Payroll Incentive Settlement!
  if (existingPayroll) {
    if (approvedStmts.length === 0) {
      throw new HttpError(409, `Payroll for ${params.periodMonth} has already been posted.`);
    }

    const existingItems = await tx
      .select()
      .from(payrollItems)
      .where(eq(payrollItems.payrollRunId, existingPayroll.id))
      .for('update');
    const existingItemByEmp = new Map<string, any>(existingItems.map((i: any) => [i.employeeId, i]));

    let addGross = 0;
    let addTax = 0;
    let addNet = 0;

    for (const [employeeId, info] of incentivesByEmployee.entries()) {
      const incAmt = info.total;
      const existingItem = existingItemByEmp.get(employeeId);

      if (existingItem) {
        const oldGross = round2(
          Number(existingItem.basicSalary) + Number(existingItem.allowances) + Number(existingItem.incentives || 0)
        );
        const oldTax = Number(existingItem.taxDeduction || 0);
        const newGross = round2(oldGross + incAmt);
        const newTax = newGross > 50000 ? round2((newGross - 50000) * 0.05) : 0;
        const deltaTax = round2(Math.max(0, newTax - oldTax));
        const deltaNet = round2(incAmt - deltaTax);
        const newIncentives = round2(Number(existingItem.incentives || 0) + incAmt);
        const newNet = round2(Number(existingItem.netSalary) + deltaNet);

        await tx
          .update(payrollItems)
          .set({
            incentives: newIncentives.toFixed(2),
            taxDeduction: newTax.toFixed(2),
            netSalary: newNet.toFixed(2),
          })
          .where(eq(payrollItems.id, existingItem.id));

        for (const st of info.stmts) {
          await tx
            .update(commissionStatements)
            .set({
              status: 'POSTED_TO_PAYROLL',
              payrollRunId: existingPayroll.id,
              payrollItemId: existingItem.id,
              payrollPostedAt: new Date(),
              updatedAt: new Date(),
            })
            .where(eq(commissionStatements.id, st.id));
        }

        addGross = round2(addGross + incAmt);
        addTax = round2(addTax + deltaTax);
        addNet = round2(addNet + deltaNet);
      } else {
        const [emp] = await tx
          .select()
          .from(employees)
          .where(and(eq(employees.id, employeeId), eq(employees.companyId, params.companyId)));
        const tax = incAmt > 50000 ? round2((incAmt - 50000) * 0.05) : 0;
        const net = round2(incAmt - tax);

        const [insertedItem] = await tx
          .insert(payrollItems)
          .values({
            payrollRunId: existingPayroll.id,
            employeeId: emp ? emp.id : employeeId,
            basicSalary: '0.00',
            allowances: '0.00',
            incentives: incAmt.toFixed(2),
            taxDeduction: tax.toFixed(2),
            netSalary: net.toFixed(2),
          })
          .returning();

        for (const st of info.stmts) {
          await tx
            .update(commissionStatements)
            .set({
              status: 'POSTED_TO_PAYROLL',
              payrollRunId: existingPayroll.id,
              payrollItemId: insertedItem.id,
              payrollPostedAt: new Date(),
              updatedAt: new Date(),
            })
            .where(eq(commissionStatements.id, st.id));
        }

        addGross = round2(addGross + incAmt);
        addTax = round2(addTax + tax);
        addNet = round2(addNet + net);
      }
    }

    if (addGross > 0) {
      const payrollAcc = await getControlAccount(tx, params.companyId, 'PAYROLL');
      const taxAccount = await getControlAccount(tx, params.companyId, 'TAX_PAYABLE');
      const jeLines: any[] = [
        {
          accountId: payrollAcc.id,
          debit: addGross,
          credit: 0,
          narration: `Salesman Commission & Incentives Settlement (${params.periodMonth})`,
        },
        {
          accountId: params.paidFromAccountId,
          debit: 0,
          credit: addNet,
          narration: `Net Commission Incentives Payout (${params.periodMonth})`,
        },
      ];
      if (addTax > 0) {
        jeLines.push({
          accountId: taxAccount.id,
          debit: 0,
          credit: addTax,
          narration: `Incremental Income Tax Withheld on Incentives (${params.periodMonth})`,
        });
      }

      await postJournalEntry(tx, {
        companyId: params.companyId,
        branchId: params.branchId,
        voucherType: 'PAYROLL',
        entryDate: new Date().toISOString().slice(0, 10),
        description: `Salesman Commission & Incentive Settlement (${params.periodMonth})`,
        referenceType: 'COMMISSION_PAYROLL',
        referenceId: existingPayroll.id,
        createdBy: params.userId,
        lines: jeLines,
      });

      await tx
        .update(payrollRuns)
        .set({
          totalGross: round2(Number(existingPayroll.totalGross) + addGross).toFixed(2),
          totalDeductions: round2(Number(existingPayroll.totalDeductions) + addTax).toFixed(2),
          totalNet: round2(Number(existingPayroll.totalNet) + addNet).toFixed(2),
        })
        .where(eq(payrollRuns.id, existingPayroll.id));
    }

    // Update parent commission_runs statuses
    const affectedRunIds: string[] = Array.from(new Set(approvedStmts.map((s: any) => String(s.commissionRunId))));
    for (const rId of affectedRunIds) {
      const siblingStmts = await tx
        .select()
        .from(commissionStatements)
        .where(eq(commissionStatements.commissionRunId, rId));
      const allPosted = siblingStmts.every((s: any) => s.status === 'POSTED_TO_PAYROLL' || s.status === 'REJECTED');
      if (allPosted) {
        await tx
          .update(commissionRuns)
          .set({
            status: 'POSTED_TO_PAYROLL',
            payrollRunId: existingPayroll.id,
            payrollPostedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(commissionRuns.id, rId));
      }
    }

    const [refreshedRun] = await tx.select().from(payrollRuns).where(eq(payrollRuns.id, existingPayroll.id));
    return {
      payrollRun: refreshedRun,
      incentivesIncluded: addGross,
      statementsPosted: approvedStmts.length,
      mode: 'SUPPLEMENTAL_SETTLEMENT',
    };
  }

  // Case B: Create fresh monthly Payroll Run including all active employees + approved incentives
  const empConds: any[] = [eq(employees.companyId, params.companyId), eq(employees.status, 'ACTIVE')];
  if (params.branchId) empConds.push(eq(employees.branchId, params.branchId));

  const empRows = await tx.select().from(employees).where(and(...empConds));
  if (empRows.length === 0) throw new HttpError(400, 'No active employees found.');

  let totalGross = 0;
  let totalDeductions = 0;
  let totalNet = 0;
  let totalIncentivesIncluded = 0;

  const preparedItems = empRows.map((e: any) => {
    const incInfo = incentivesByEmployee.get(e.id);
    const incAmt = incInfo ? incInfo.total : 0;
    const gross = round2(Number(e.basicSalary) + Number(e.allowances) + incAmt);
    const tax = gross > 50000 ? round2((gross - 50000) * 0.05) : 0;
    const net = round2(gross - tax);
    totalGross = round2(totalGross + gross);
    totalDeductions = round2(totalDeductions + tax);
    totalNet = round2(totalNet + net);
    totalIncentivesIncluded = round2(totalIncentivesIncluded + incAmt);
    return {
      employeeId: e.id,
      basicSalary: e.basicSalary,
      allowances: e.allowances,
      incentives: incAmt.toFixed(2),
      taxDeduction: tax,
      netSalary: net,
      stmts: incInfo?.stmts ?? [],
    };
  });

  const payrollAcc = await getControlAccount(tx, params.companyId, 'PAYROLL');
  const taxAccount = await getControlAccount(tx, params.companyId, 'TAX_PAYABLE');
  const jeLines: any[] = [
    {
      accountId: payrollAcc.id,
      debit: totalGross,
      credit: 0,
      narration:
        totalIncentivesIncluded > 0
          ? `Gross Salaries & Salesman Incentives (Rs. ${totalIncentivesIncluded.toFixed(2)}) for ${params.periodMonth}`
          : `Gross Salaries for ${params.periodMonth}`,
    },
    {
      accountId: params.paidFromAccountId,
      debit: 0,
      credit: totalNet,
      narration: `Net Payroll disbursement ${params.periodMonth}`,
    },
  ];
  if (totalDeductions > 0) {
    jeLines.push({
      accountId: taxAccount.id,
      debit: 0,
      credit: totalDeductions,
      narration: `Payroll Income Tax Withheld (${params.periodMonth})`,
    });
  }

  const je = await postJournalEntry(tx, {
    companyId: params.companyId,
    branchId: params.branchId,
    voucherType: 'PAYROLL',
    entryDate: new Date().toISOString().slice(0, 10),
    description:
      totalIncentivesIncluded > 0
        ? `Monthly Payroll Run (${params.periodMonth}) incl. Approved Commissions`
        : `Monthly Payroll Run (${params.periodMonth})`,
    referenceType: 'PAYROLL',
    createdBy: params.userId,
    lines: jeLines,
  });

  const [pr] = await tx
    .insert(payrollRuns)
    .values({
      companyId: params.companyId,
      branchId: params.branchId,
      periodMonth: params.periodMonth,
      totalGross: totalGross.toFixed(2),
      totalDeductions: totalDeductions.toFixed(2),
      totalNet: totalNet.toFixed(2),
      journalEntryId: je.id,
      createdBy: params.userId,
    })
    .returning();

  const postedStmtIds: any[] = [];
  for (const item of preparedItems) {
    const [insertedPayItem] = await tx
      .insert(payrollItems)
      .values({
        payrollRunId: pr.id,
        employeeId: item.employeeId,
        basicSalary: item.basicSalary,
        allowances: item.allowances,
        incentives: item.incentives,
        taxDeduction: item.taxDeduction.toFixed(2),
        netSalary: item.netSalary.toFixed(2),
      })
      .returning();

    for (const st of item.stmts) {
      await tx
        .update(commissionStatements)
        .set({
          status: 'POSTED_TO_PAYROLL',
          payrollRunId: pr.id,
          payrollItemId: insertedPayItem.id,
          payrollPostedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(commissionStatements.id, st.id));
      postedStmtIds.push(st);
    }
  }

  const affectedRunIds = Array.from(new Set(postedStmtIds.map((s: any) => s.commissionRunId)));
  for (const rId of affectedRunIds) {
    const siblingStmts = await tx
      .select()
      .from(commissionStatements)
      .where(eq(commissionStatements.commissionRunId, rId));
    const allPosted = siblingStmts.every((s: any) => s.status === 'POSTED_TO_PAYROLL' || s.status === 'REJECTED');
    if (allPosted) {
      await tx
        .update(commissionRuns)
        .set({
          status: 'POSTED_TO_PAYROLL',
          payrollRunId: pr.id,
          payrollPostedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(commissionRuns.id, rId));
    }
  }

  return {
    payrollRun: pr,
    incentivesIncluded: totalIncentivesIncluded,
    statementsPosted: postedStmtIds.length,
    mode: 'NEW_PAYROLL_RUN',
  };
}
