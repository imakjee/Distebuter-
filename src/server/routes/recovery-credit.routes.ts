import { Router } from 'express';
import { and, asc, desc, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  accounts,
  branches,
  creditControlEvents,
  creditControlPolicies,
  creditReleaseRequests,
  customers,
  distributors,
  employees,
  notifications,
  paymentFollowups,
  receiptAllocations,
  receipts,
  recoveryTargets,
  salesInvoices,
  salesmen,
  salesOrders,
  suppliers,
  users,
} from '../../db/schema.ts';
import { AuthRequest, requirePermission, writeAuditLog } from '../../middleware/auth.ts';
import { round2 } from '../../lib/pk-validators.ts';
import { getControlAccount, postJournalEntry } from '../services/accounting.service.ts';
import {
  addDaysIso,
  AgingBasis,
  canRoleApproveTier,
  computePartyPostedLedgerAndAging,
  computeRiskClassification,
  determineApprovalTier,
  getOrCreateCreditPolicy,
  LedgerPartyType,
  recordCreditControlEvent,
  refreshOverdueAndRiskFlags,
  todayIsoPKT,
} from '../services/credit-control.service.ts';
import {
  assertBranchAccess,
  assertCompanyRecord,
  assertCustomerAccess,
  assertDistributorAccess,
  assertSalesmanCustomerAccess,
  assertSalesmanDistributorAccess,
  filterCustomersForSalesman,
  HttpError,
  isBranchScopedRole,
  resolveAuthenticatedSalesman,
  resolveEffectiveBranchId,
  sendRouteError,
  withTenantTx,
} from '../services/tenant-guard.ts';

const router = Router();

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-\d{2}$/;

function daysInMonth(periodMonth: string): number {
  const [yStr, mStr] = periodMonth.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  if (!y || !m) return 30;
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

async function assertRecoveryPartyOwnership(
  tx: any,
  tenant: NonNullable<AuthRequest['tenant']>,
  partyType: 'DISTRIBUTOR' | 'CUSTOMER',
  partyRow: any,
  label: string
) {
  if (tenant.isSuperAdmin) return null;
  if (tenant.roleCode === 'CUSTOMER') {
    assertCustomerAccess(tenant, partyType === 'CUSTOMER' ? partyRow.id : null, label);
    return null;
  }
  if (tenant.roleCode === 'DISTRIBUTOR') {
    if (!tenant.distributorId) {
      throw new HttpError(403, 'Forbidden: No distributor account linked to your user.');
    }
    if (partyType === 'DISTRIBUTOR') {
      assertDistributorAccess(tenant, partyRow.id);
    } else if (partyRow.distributorId !== tenant.distributorId) {
      throw new HttpError(403, `Forbidden: Cannot access ${label} for a customer outside your distributor account.`);
    }
    return null;
  }
  if (tenant.roleCode === 'SALESMAN') {
    const callerSm = await resolveAuthenticatedSalesman(tx, tenant);
    if (partyType === 'DISTRIBUTOR') {
      assertSalesmanDistributorAccess(callerSm, partyRow.id, label);
    } else {
      await assertSalesmanCustomerAccess(tx, tenant, callerSm, partyRow, label);
    }
    return callerSm;
  }
  return null;
}

// ============================================================================
// 1. OVERVIEW DASHBOARD (RECEIVABLE AGING, RISK ROSTER, ALERTS, TARGETS)
// ============================================================================

router.get('/recovery/overview', requirePermission('recovery', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const cid = tenant.companyId;
    const branchScoped = isBranchScopedRole(tenant);
    const requestedBranchId = req.query.branchId as string | undefined;
    if (branchScoped && requestedBranchId && tenant.branchId && requestedBranchId !== tenant.branchId) {
      throw new HttpError(403, 'Forbidden: Cross-branch recovery overview access denied.');
    }
    const effectiveBranchId = requestedBranchId || (branchScoped ? tenant.branchId || undefined : undefined);
    const partyTypeFilter = ((req.query.partyType as string) || 'ALL').toUpperCase();
    const riskFilter = ((req.query.riskCategory as string) || 'ALL').toUpperCase();
    const overdueOnly = req.query.overdueOnly === 'true';
    const holdOnly = req.query.holdOnly === 'true';
    const searchQ = ((req.query.search as string) || '').trim().toLowerCase();
    const asOfDate =
      typeof req.query.asOfDate === 'string' && DATE_RE.test(req.query.asOfDate)
        ? req.query.asOfDate
        : todayIsoPKT();
    const periodMonth =
      typeof req.query.periodMonth === 'string' && MONTH_RE.test(req.query.periodMonth)
        ? req.query.periodMonth
        : asOfDate.slice(0, 7);
    const agingBasis: AgingBasis = req.query.agingBasis === 'DUE_DATE' ? 'DUE_DATE' : 'INVOICE_DATE';

    const payload = await withTenantTx(tenant, async (tx) => {
      const policy = await getOrCreateCreditPolicy(tx, cid, effectiveBranchId);
      const isDistRole = !tenant.isSuperAdmin && tenant.roleCode === 'DISTRIBUTOR';
      const isCustRole = !tenant.isSuperAdmin && tenant.roleCode === 'CUSTOMER';
      const isSmRole = !tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN';
      if (isDistRole && !tenant.distributorId) {
        throw new HttpError(403, 'Forbidden: Your user account is not linked to a distributor profile.');
      }
      if (isCustRole && !tenant.customerId) {
        throw new HttpError(403, 'Forbidden: Your user account is not linked to a customer profile.');
      }
      const callerSm = isSmRole ? await resolveAuthenticatedSalesman(tx, tenant) : null;

      const [
        branchRows,
        distRowsAll,
        custRowsAll,
        supRowsAll,
        releaseRowsAll,
        followupRowsAll,
        targetRowsAll,
        eventRowsAll,
        notifRowsAll,
        recRowsAll,
        invRowsAll,
        smRowsAll,
        accountRows,
        userRows,
      ] = await Promise.all([
        tx.select().from(branches).where(eq(branches.companyId, cid)),
        tx.select().from(distributors).where(eq(distributors.companyId, cid)),
        tx.select().from(customers).where(eq(customers.companyId, cid)),
        tx.select().from(suppliers).where(eq(suppliers.companyId, cid)),
        tx
          .select()
          .from(creditReleaseRequests)
          .where(eq(creditReleaseRequests.companyId, cid))
          .orderBy(desc(creditReleaseRequests.createdAt))
          .limit(100),
        tx
          .select()
          .from(paymentFollowups)
          .where(eq(paymentFollowups.companyId, cid))
          .orderBy(desc(paymentFollowups.createdAt))
          .limit(120),
        tx
          .select()
          .from(recoveryTargets)
          .where(and(eq(recoveryTargets.companyId, cid), eq(recoveryTargets.periodMonth, periodMonth))),
        tx
          .select()
          .from(creditControlEvents)
          .where(eq(creditControlEvents.companyId, cid))
          .orderBy(desc(creditControlEvents.createdAt))
          .limit(120),
        tx
          .select()
          .from(notifications)
          .where(and(eq(notifications.companyId, cid), eq(notifications.category, 'CREDIT_OVERDUE')))
          .orderBy(desc(notifications.createdAt))
          .limit(40),
        tx.select().from(receipts).where(eq(receipts.companyId, cid)),
        tx.select().from(salesInvoices).where(and(eq(salesInvoices.companyId, cid), eq(salesInvoices.status, 'POSTED'))),
        tx
          .select({
            id: salesmen.id,
            salesmanCode: salesmen.salesmanCode,
            branchId: salesmen.branchId,
            distributorId: salesmen.distributorId,
            monthlyRecoveryTarget: salesmen.monthlyRecoveryTarget,
            fullName: employees.fullName,
            userId: employees.userId,
          })
          .from(salesmen)
          .innerJoin(employees, eq(salesmen.employeeId, employees.id))
          .where(eq(salesmen.companyId, cid)),
        tx
          .select()
          .from(accounts)
          .where(and(eq(accounts.companyId, cid), eq(accounts.accountType, 'ASSET'))),
        tx.select({ id: users.id, fullName: users.fullName, email: users.email }).from(users),
      ]);

      const userNameMap = new Map(userRows.map((u: any) => [u.id, u.fullName]));
      const branchMap = new Map(branchRows.map((b: any) => [b.id, b.name]));

      // Filter distributors & customers by branch and distributor isolation
      let scopedDists = distRowsAll;
      let scopedCusts = custRowsAll;
      if (effectiveBranchId) {
        scopedDists = scopedDists.filter((d: any) => d.branchId === effectiveBranchId);
        scopedCusts = scopedCusts.filter((c: any) => c.branchId === effectiveBranchId);
      }
      if (isDistRole) {
        scopedDists = scopedDists.filter((d: any) => d.id === tenant.distributorId);
        scopedCusts = scopedCusts.filter((c: any) => c.distributorId === tenant.distributorId);
      } else if (isCustRole) {
        scopedDists = [];
        scopedCusts = scopedCusts.filter((c: any) => c.id === tenant.customerId);
      } else if (callerSm) {
        if (callerSm.distributorId) {
          scopedDists = scopedDists.filter((d: any) => d.id === callerSm.distributorId);
        }
        scopedCusts = await filterCustomersForSalesman(tx, cid, callerSm, scopedCusts);
      }
      const allowedCustIdSet = new Set(scopedCusts.map((c: any) => c.id));
      const allowedDistIdSet = new Set(scopedDists.map((d: any) => d.id));

      const pendingFollowupMap = new Map<string, any>();
      const brokenCountMap = new Map<string, number>();
      for (const f of followupRowsAll) {
        const pid = f.distributorId || f.customerId;
        if (!pid) continue;
        if (f.commitmentStatus === 'PENDING' && !pendingFollowupMap.has(pid)) {
          pendingFollowupMap.set(pid, f);
        }
        if (f.commitmentStatus === 'BROKEN') {
          brokenCountMap.set(pid, (brokenCountMap.get(pid) || 0) + 1);
        }
      }

      const lastReceiptByParty = new Map<string, string>();
      for (const r of recRowsAll) {
        const pid = r.distributorId || r.customerId;
        if (!pid) continue;
        const prev = lastReceiptByParty.get(pid);
        if (!prev || r.receiptDate > prev) lastReceiptByParty.set(pid, r.receiptDate);
      }

      const receivableAgingSummary = {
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
      };

      const partyRoster: any[] = [];
      let totalReceivablesPosted = 0;
      let accountsOnHold = 0;
      let overdueAccountsCount = 0;
      let highCriticalRiskCount = 0;

      const evaluateParty = async (pType: 'DISTRIBUTOR' | 'CUSTOMER', pRow: any) => {
        const ledger = await computePartyPostedLedgerAndAging(tx, cid, pType, pRow.id, asOfDate, agingBasis);
        const brokenCount = brokenCountMap.get(pRow.id) || 0;
        const computedRisk = computeRiskClassification({
          postedOutstanding: ledger.postedOutstanding,
          creditLimit: ledger.creditLimit,
          maxOverdueDays: ledger.aging.maxOverdueDays,
          brokenCommitments: brokenCount,
        });
        const effectiveRiskCategory =
          pRow.riskCategory && pRow.riskCategory !== 'LOW' ? pRow.riskCategory : computedRisk.category;
        const effectiveRiskScore = Math.max(Number(pRow.riskScore || 0), computedRisk.score);
        const isOverdueNow = Boolean(pRow.isOverdue) || ledger.aging.totalOverdue > 0.01;
        const utilPct =
          ledger.creditLimit > 0 ? round2((ledger.postedOutstanding / ledger.creditLimit) * 100) : 0;

        totalReceivablesPosted = round2(totalReceivablesPosted + ledger.postedOutstanding);
        if (pRow.creditHold) accountsOnHold += 1;
        if (isOverdueNow) overdueAccountsCount += 1;
        if (effectiveRiskCategory === 'HIGH' || effectiveRiskCategory === 'CRITICAL') highCriticalRiskCount += 1;

        receivableAgingSummary.d0_30 = round2(receivableAgingSummary.d0_30 + ledger.aging.d0_30);
        receivableAgingSummary.d31_60 = round2(receivableAgingSummary.d31_60 + ledger.aging.d31_60);
        receivableAgingSummary.d61_90 = round2(receivableAgingSummary.d61_90 + ledger.aging.d61_90);
        receivableAgingSummary.d90Plus = round2(receivableAgingSummary.d90Plus + ledger.aging.d90Plus);
        receivableAgingSummary.notYetDue = round2(receivableAgingSummary.notYetDue + ledger.aging.notYetDue);
        receivableAgingSummary.overdue0_30 = round2(receivableAgingSummary.overdue0_30 + ledger.aging.overdue0_30);
        receivableAgingSummary.overdue31_60 = round2(receivableAgingSummary.overdue31_60 + ledger.aging.overdue31_60);
        receivableAgingSummary.overdue61_90 = round2(receivableAgingSummary.overdue61_90 + ledger.aging.overdue61_90);
        receivableAgingSummary.overdue90Plus = round2(receivableAgingSummary.overdue90Plus + ledger.aging.overdue90Plus);
        receivableAgingSummary.totalOpenInvoices = round2(
          receivableAgingSummary.totalOpenInvoices + ledger.aging.totalOpenInvoices
        );
        receivableAgingSummary.totalOverdue = round2(
          receivableAgingSummary.totalOverdue + ledger.aging.totalOverdue
        );

        const pendingCom = pendingFollowupMap.get(pRow.id);
        partyRoster.push({
          partyType: pType,
          id: pRow.id,
          code: pRow.code,
          name: ledger.partyName,
          branchId: pRow.branchId,
          branchName: branchMap.get(pRow.branchId) || 'Branch',
          city: pRow.city,
          phone: pRow.phone,
          creditLimit: ledger.creditLimit,
          creditDays: ledger.creditDays,
          postedOutstanding: ledger.postedOutstanding,
          storedBalance: ledger.storedBalance,
          balanceVariance: ledger.balanceVariance,
          availableCredit: ledger.availableCredit,
          utilizationPct: utilPct,
          creditHold: Boolean(pRow.creditHold),
          creditHoldReason: pRow.creditHoldReason ?? null,
          creditOverrideUntil: ledger.creditOverrideUntil,
          creditOverrideAmount: ledger.creditOverrideAmount,
          hasActiveOverride: ledger.hasActiveOverride,
          isOverdue: isOverdueNow,
          overdueAmount: ledger.aging.totalOverdue,
          maxOverdueDays: ledger.aging.maxOverdueDays,
          riskCategory: effectiveRiskCategory,
          riskScore: effectiveRiskScore,
          brokenCommitmentsCount: brokenCount,
          aging: ledger.aging,
          openInvoicesCount: ledger.openDocuments.length,
          lastReceiptDate: lastReceiptByParty.get(pRow.id) ?? null,
          pendingCommitment: pendingCom
            ? {
                id: pendingCom.id,
                commitmentDate: pendingCom.commitmentDate,
                commitmentAmount: Number(pendingCom.commitmentAmount || 0),
                channel: pendingCom.channel,
              }
            : null,
        });
      };

      for (const d of scopedDists) await evaluateParty('DISTRIBUTOR', d);
      for (const c of scopedCusts) await evaluateParty('CUSTOMER', c);

      // Supplier Payable Aging (only visible to non-distributor/non-customer company staff)
      const payableAgingSummary = {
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
      };
      const suppliersPayableAging: any[] = [];
      let totalPayablesPosted = 0;
      if (!isDistRole && tenant.roleCode !== 'CUSTOMER') {
        for (const sup of supRowsAll) {
          const ap = await computePartyPostedLedgerAndAging(tx, cid, 'SUPPLIER', sup.id, asOfDate, agingBasis);
          totalPayablesPosted = round2(totalPayablesPosted + ap.postedOutstanding);
          payableAgingSummary.d0_30 = round2(payableAgingSummary.d0_30 + ap.aging.d0_30);
          payableAgingSummary.d31_60 = round2(payableAgingSummary.d31_60 + ap.aging.d31_60);
          payableAgingSummary.d61_90 = round2(payableAgingSummary.d61_90 + ap.aging.d61_90);
          payableAgingSummary.d90Plus = round2(payableAgingSummary.d90Plus + ap.aging.d90Plus);
          payableAgingSummary.notYetDue = round2(payableAgingSummary.notYetDue + ap.aging.notYetDue);
          payableAgingSummary.overdue0_30 = round2(payableAgingSummary.overdue0_30 + ap.aging.overdue0_30);
          payableAgingSummary.overdue31_60 = round2(payableAgingSummary.overdue31_60 + ap.aging.overdue31_60);
          payableAgingSummary.overdue61_90 = round2(payableAgingSummary.overdue61_90 + ap.aging.overdue61_90);
          payableAgingSummary.overdue90Plus = round2(payableAgingSummary.overdue90Plus + ap.aging.overdue90Plus);
          payableAgingSummary.totalOpenInvoices = round2(
            payableAgingSummary.totalOpenInvoices + ap.aging.totalOpenInvoices
          );
          payableAgingSummary.totalOverdue = round2(payableAgingSummary.totalOverdue + ap.aging.totalOverdue);
          suppliersPayableAging.push({
            id: sup.id,
            code: sup.code,
            name: sup.name,
            city: sup.city,
            phone: sup.phone,
            creditDays: ap.creditDays,
            postedOutstanding: ap.postedOutstanding,
            storedBalance: ap.storedBalance,
            balanceVariance: ap.balanceVariance,
            aging: ap.aging,
            openDocumentsCount: ap.openDocuments.length,
          });
        }
      }

      // Filter partyRoster for table view while keeping KPIs representative
      const filteredParties = partyRoster.filter((p) => {
        if (partyTypeFilter !== 'ALL' && p.partyType !== partyTypeFilter) return false;
        if (riskFilter !== 'ALL' && p.riskCategory !== riskFilter) return false;
        if (overdueOnly && !p.isOverdue) return false;
        if (holdOnly && !p.creditHold) return false;
        if (searchQ) {
          const hay = `${p.name} ${p.code} ${p.city} ${p.phone}`.toLowerCase();
          if (!hay.includes(searchQ)) return false;
        }
        return true;
      });
      filteredParties.sort((a, b) => b.overdueAmount - a.overdueAmount || b.postedOutstanding - a.postedOutstanding);

      const partyLabelMap = new Map<string, { name: string; code: string }>();
      for (const d of distRowsAll) partyLabelMap.set(d.id, { name: d.businessName, code: d.code });
      for (const c of custRowsAll) partyLabelMap.set(c.id, { name: c.shopName, code: c.code });
      for (const s of supRowsAll) partyLabelMap.set(s.id, { name: s.name, code: s.code });

      // Collections & Target Efficiency
      const scopedReceipts = recRowsAll.filter((r: any) => {
        if (effectiveBranchId && r.branchId !== effectiveBranchId) return false;
        if (isDistRole && r.distributorId !== tenant.distributorId) return false;
        return true;
      });
      const dailyCollectionsToday = round2(
        scopedReceipts
          .filter((r: any) => r.receiptDate === asOfDate)
          .reduce((s: number, r: any) => s + Number(r.amount || 0), 0)
      );
      const monthlyReceipts = scopedReceipts.filter((r: any) => String(r.receiptDate).startsWith(periodMonth));
      const monthlyCollected = round2(monthlyReceipts.reduce((s: number, r: any) => s + Number(r.amount || 0), 0));

      const scopedSalesmen = smRowsAll.filter((s: any) => {
        if (effectiveBranchId && s.branchId !== effectiveBranchId) return false;
        if (isDistRole && s.distributorId !== tenant.distributorId) return false;
        return true;
      });

      const salesmanTargetMap = new Map<string, number>();
      for (const rt of targetRowsAll) {
        if (rt.targetScope === 'SALESMAN' && rt.salesmanId) {
          salesmanTargetMap.set(rt.salesmanId, Number(rt.targetAmount || 0));
        }
      }

      const salesmanPerformance = scopedSalesmen.map((sm: any) => {
        const target = salesmanTargetMap.get(sm.id) ?? Number(sm.monthlyRecoveryTarget || 0);
        const collected = round2(
          monthlyReceipts
            .filter((r: any) => r.salesmanId === sm.id)
            .reduce((s: number, r: any) => s + Number(r.amount || 0), 0)
        );
        const dailyCollected = round2(
          scopedReceipts
            .filter((r: any) => r.salesmanId === sm.id && r.receiptDate === asOfDate)
            .reduce((s: number, r: any) => s + Number(r.amount || 0), 0)
        );
        const effPct = target > 0 ? round2((collected / target) * 100) : 0;
        return {
          salesmanId: sm.id,
          salesmanCode: sm.salesmanCode,
          fullName: sm.fullName,
          branchId: sm.branchId,
          targetAmount: round2(target),
          collectedAmount: collected,
          dailyCollected,
          efficiencyPct: effPct,
        };
      });

      // Company or branch target for periodMonth
      const companyLevelTargets = targetRowsAll.filter((t: any) =>
        effectiveBranchId ? t.targetScope === 'BRANCH' && t.branchId === effectiveBranchId : t.targetScope === 'COMPANY'
      );
      const monthlyRecoveryTarget =
        companyLevelTargets.length > 0
          ? round2(companyLevelTargets.reduce((s: number, t: any) => s + Number(t.targetAmount || 0), 0))
          : round2(salesmanPerformance.reduce((s: number, x: any) => s + x.targetAmount, 0));

      const totalDueInPeriod = round2(
        invRowsAll
          .filter(
            (i: any) =>
              i.saleType === 'CREDIT' &&
              (!effectiveBranchId || i.branchId === effectiveBranchId) &&
              (!isDistRole || i.distributorId === tenant.distributorId) &&
              (i.dueDate ? String(i.dueDate).slice(0, 7) <= periodMonth : true)
          )
          .reduce((s: number, i: any) => s + Number(i.netTotal || 0), 0)
      );

      const collectionEfficiencyPct =
        monthlyRecoveryTarget > 0
          ? round2((monthlyCollected / monthlyRecoveryTarget) * 100)
          : totalDueInPeriod > 0
            ? round2((monthlyCollected / totalDueInPeriod) * 100)
            : 0;

      const scopedReleases = releaseRowsAll
        .filter((r: any) => {
          if (effectiveBranchId && r.branchId !== effectiveBranchId) return false;
          if (isDistRole && r.distributorId !== tenant.distributorId) return false;
          return true;
        })
        .map((r: any) => {
          const pid = r.distributorId || r.customerId;
          const lbl = pid ? partyLabelMap.get(pid) : undefined;
          return {
            ...r,
            partyName: lbl?.name || 'Party',
            partyCode: lbl?.code || '',
            requestedByName: r.requestedBy ? userNameMap.get(r.requestedBy) || 'User' : 'User',
            reviewedByName: r.reviewedBy ? userNameMap.get(r.reviewedBy) || 'Reviewer' : null,
          };
        });

      const scopedFollowups = followupRowsAll
        .filter((f: any) => {
          if (effectiveBranchId && f.branchId !== effectiveBranchId) return false;
          if (isDistRole && f.distributorId !== tenant.distributorId && (!f.customerId || !allowedCustIdSet.has(f.customerId))) return false;
          if (isCustRole && f.customerId !== tenant.customerId) return false;
          if (callerSm) {
            if (f.customerId && !allowedCustIdSet.has(f.customerId)) return false;
            if (f.distributorId && !allowedDistIdSet.has(f.distributorId)) return false;
          }
          return true;
        })
        .map((f: any) => {
          const pid = f.distributorId || f.customerId;
          const lbl = pid ? partyLabelMap.get(pid) : undefined;
          return {
            ...f,
            partyName: lbl?.name || 'Party',
            partyCode: lbl?.code || '',
            loggedByName: f.loggedBy ? userNameMap.get(f.loggedBy) || 'User' : 'User',
          };
        });

      const scopedEvents = eventRowsAll
        .filter((e: any) => {
          if (effectiveBranchId && e.branchId && e.branchId !== effectiveBranchId) return false;
          if (isDistRole && e.distributorId !== tenant.distributorId && (!e.customerId || !allowedCustIdSet.has(e.customerId))) return false;
          if (isCustRole && e.customerId !== tenant.customerId) return false;
          if (callerSm) {
            if (e.customerId && !allowedCustIdSet.has(e.customerId)) return false;
            if (e.distributorId && !allowedDistIdSet.has(e.distributorId)) return false;
          }
          return true;
        })
        .map((e: any) => {
          const pid = e.distributorId || e.customerId || e.supplierId;
          const lbl = pid ? partyLabelMap.get(pid) : undefined;
          return {
            ...e,
            partyName: lbl?.name || (e.partyType === 'POLICY' ? 'Credit Control Policy' : 'Party'),
            partyCode: lbl?.code || '',
          };
        });

      const isExternalRole =
        !tenant.isSuperAdmin && ['DISTRIBUTOR', 'SALESMAN', 'CUSTOMER'].includes(tenant.roleCode);
      const scopedAlerts = notifRowsAll.filter((n: any) =>
        isExternalRole ? n.userId === tenant.userId : n.userId === null || n.userId === tenant.userId
      );

      const normalizedAccounts = accountRows
        .filter((a: any) => a.isPostable !== false)
        .map((a: any) => ({
          ...a,
          code: a.accountCode,
          name: a.accountName,
        }));
      const depositAccounts = normalizedAccounts.filter(
        (a: any) =>
          a.subType === 'CASH' ||
          a.subType === 'BANK' ||
          String(a.accountCode || '').startsWith('10') ||
          String(a.accountName || '').toLowerCase().includes('cash') ||
          String(a.accountName || '').toLowerCase().includes('bank')
      );

      return {
        policy,
        asOfDate,
        periodMonth,
        agingBasis,
        kpis: {
          totalReceivablesPosted,
          totalOverdue: receivableAgingSummary.totalOverdue,
          totalPayablesPosted,
          totalPayablesOverdue: payableAgingSummary.totalOverdue,
          accountsOnHold,
          overdueAccountsCount,
          highCriticalRiskCount,
          pendingReleasesCount: scopedReleases.filter((r: any) => r.status === 'PENDING').length,
          dailyCollectionsToday,
          monthlyCollected,
          monthlyRecoveryTarget,
          collectionEfficiencyPct,
        },
        receivableAgingSummary,
        payableAgingSummary,
        parties: filteredParties,
        suppliersPayableAging: isDistRole || isCustRole || isSmRole ? [] : suppliersPayableAging,
        creditReleases: isCustRole
          ? scopedReleases.filter((r: any) => r.customerId === tenant.customerId)
          : isSmRole
          ? scopedReleases.filter(
              (r: any) =>
                (r.customerId && allowedCustIdSet.has(r.customerId)) ||
                (r.distributorId && allowedDistIdSet.has(r.distributorId))
            )
          : scopedReleases,
        followups: scopedFollowups,
        overdueAlerts: isCustRole || isDistRole || isSmRole ? [] : scopedAlerts,
        recoveryHistory: scopedEvents,
        targets: isCustRole
          ? []
          : targetRowsAll
              .filter((t: any) => {
                if (isDistRole) return t.distributorId === tenant.distributorId;
                if (callerSm) return t.salesmanId === callerSm.id;
                return true;
              })
              .map((t: any) => {
                const pid = t.distributorId || t.customerId;
                const lbl = pid ? partyLabelMap.get(pid) : undefined;
                return { ...t, partyName: lbl?.name ?? null };
              }),
        salesmanPerformance: isCustRole
          ? []
          : callerSm
          ? salesmanPerformance.filter((sp: any) => sp.salesmanId === callerSm.id)
          : salesmanPerformance,
        lookups: {
          branches: branchRows,
          accounts: isCustRole ? [] : depositAccounts.length > 0 ? depositAccounts : normalizedAccounts,
          salesmen: isCustRole
            ? []
            : callerSm
            ? scopedSalesmen.filter((s: any) => s.id === callerSm.id)
            : scopedSalesmen,
        },
      };
    });

    res.json(payload);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load recovery and credit control overview.');
  }
});

// ============================================================================
// 2. AUTOMATED OVERDUE SCAN & RISK CLASSIFICATION REFRESH (RULE 5)
// ============================================================================

router.post('/recovery/scan-overdue', requirePermission('recovery', 'edit'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      asOfDate: z.string().regex(DATE_RE).optional(),
      partyType: z.enum(['DISTRIBUTOR', 'CUSTOMER']).optional(),
      partyId: z.string().uuid().optional(),
      createAlerts: z.boolean().optional().default(true),
    });
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const result = await withTenantTx(tenant, async (tx) => {
      return await refreshOverdueAndRiskFlags(tx, tenant.companyId, {
        asOfDate: d.asOfDate,
        partyType: d.partyType,
        partyId: d.partyId,
        actorId: tenant.userId,
        actorName: tenant.fullName,
        createAlerts: d.createAlerts,
      });
    });

    await writeAuditLog({
      tenant,
      entityType: 'CREDIT_CONTROL_SCAN',
      entityId: tenant.companyId,
      action: 'SCAN_OVERDUE_AND_RISK',
      newValues: result,
    });
    res.json(result);
  } catch (error) {
    sendRouteError(res, error, 'Failed to run overdue and risk evaluation.');
  }
});

// ============================================================================
// 3. COMPLETE PARTY LEDGER & RECOVERY HISTORY (RULE 7)
// ============================================================================

router.get('/recovery/ledger', requirePermission('recovery', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      partyType: z.enum(['DISTRIBUTOR', 'CUSTOMER', 'SUPPLIER']),
      partyId: z.string().uuid(),
      from: z.string().regex(DATE_RE).optional(),
      to: z.string().regex(DATE_RE).optional(),
      asOfDate: z.string().regex(DATE_RE).optional(),
      agingBasis: z.enum(['INVOICE_DATE', 'DUE_DATE']).optional(),
    });
    const parsed = schema.safeParse(req.query);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const q = parsed.data;

    const result = await withTenantTx(tenant, async (tx) => {
      const callerSm =
        !tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN'
          ? await resolveAuthenticatedSalesman(tx, tenant)
          : null;
      if (q.partyType === 'DISTRIBUTOR') {
        if (!tenant.isSuperAdmin && tenant.roleCode === 'CUSTOMER') {
          throw new HttpError(403, 'Forbidden: Customers cannot view distributor ledgers.');
        }
        const dist = await assertCompanyRecord<any>(tx, distributors, q.partyId, tenant.companyId, 'Distributor');
        assertBranchAccess(tenant, dist.branchId, 'distributor ledger');
        assertDistributorAccess(tenant, dist.id);
        if (callerSm) assertSalesmanDistributorAccess(callerSm, dist.id, 'distributor ledger');
      } else if (q.partyType === 'CUSTOMER') {
        assertCustomerAccess(tenant, q.partyId, 'customer ledger');
        const cust = await assertCompanyRecord<any>(tx, customers, q.partyId, tenant.companyId, 'Customer');
        assertBranchAccess(tenant, cust.branchId, 'customer ledger');
        if (!tenant.isSuperAdmin && tenant.roleCode === 'DISTRIBUTOR') {
          if (!tenant.distributorId || cust.distributorId !== tenant.distributorId) {
            throw new HttpError(403, 'Forbidden: Customer does not belong to your distributor account.');
          }
        }
        if (callerSm) await assertSalesmanCustomerAccess(tx, tenant, callerSm, cust, 'customer ledger');
      } else {
        if (
          !tenant.isSuperAdmin &&
          (tenant.roleCode === 'DISTRIBUTOR' || tenant.roleCode === 'CUSTOMER' || tenant.roleCode === 'SALESMAN')
        ) {
          throw new HttpError(403, 'Forbidden: Supplier payable ledger is restricted.');
        }
        await assertCompanyRecord<any>(tx, suppliers, q.partyId, tenant.companyId, 'Supplier');
      }

      const ledgerData = await computePartyPostedLedgerAndAging(
        tx,
        tenant.companyId,
        q.partyType as LedgerPartyType,
        q.partyId,
        q.asOfDate || todayIsoPKT(),
        q.agingBasis || 'INVOICE_DATE'
      );

      const filteredEntries = ledgerData.ledgerEntries.filter((e) => {
        if (e.entryDate === 'OPENING') return true;
        if (q.from && e.entryDate < q.from) return false;
        if (q.to && e.entryDate > q.to) return false;
        return true;
      });

      const partyEventCond =
        q.partyType === 'DISTRIBUTOR'
          ? eq(creditControlEvents.distributorId, q.partyId)
          : q.partyType === 'CUSTOMER'
            ? eq(creditControlEvents.customerId, q.partyId)
            : eq(creditControlEvents.supplierId, q.partyId);

      const historyEvents = await tx
        .select()
        .from(creditControlEvents)
        .where(and(eq(creditControlEvents.companyId, tenant.companyId), partyEventCond))
        .orderBy(desc(creditControlEvents.createdAt))
        .limit(80);

      let followups: any[] = [];
      let releases: any[] = [];
      if (q.partyType !== 'SUPPLIER') {
        const fCond =
          q.partyType === 'DISTRIBUTOR'
            ? eq(paymentFollowups.distributorId, q.partyId)
            : eq(paymentFollowups.customerId, q.partyId);
        const rCond =
          q.partyType === 'DISTRIBUTOR'
            ? eq(creditReleaseRequests.distributorId, q.partyId)
            : eq(creditReleaseRequests.customerId, q.partyId);
        [followups, releases] = await Promise.all([
          tx
            .select()
            .from(paymentFollowups)
            .where(and(eq(paymentFollowups.companyId, tenant.companyId), fCond))
            .orderBy(desc(paymentFollowups.createdAt))
            .limit(40),
          tx
            .select()
            .from(creditReleaseRequests)
            .where(and(eq(creditReleaseRequests.companyId, tenant.companyId), rCond))
            .orderBy(desc(creditReleaseRequests.createdAt))
            .limit(40),
        ]);
      }

      return {
        ...ledgerData,
        ledgerEntries: filteredEntries,
        recoveryHistory: historyEvents,
        followups,
        creditReleases: releases,
      };
    });

    res.json(result);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load party ledger and recovery history.');
  }
});

// ============================================================================
// 4. CREDIT POLICY & APPROVAL THRESHOLDS CONFIGURATION (RULE 6)
// ============================================================================

router.put('/recovery/policy', requirePermission('recovery', 'approve'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      branchId: z.string().uuid().optional().nullable(),
      defaultCustomerCreditDays: z.coerce.number().int().min(0).max(365),
      defaultDistributorCreditDays: z.coerce.number().int().min(0).max(365),
      defaultSupplierCreditDays: z.coerce.number().int().min(0).max(365),
      graceDays: z.coerce.number().int().min(0).max(90),
      blockSalesOnCreditHold: z.boolean(),
      blockSalesOnOverdue: z.boolean(),
      autoHoldDaysOverdue: z.coerce.number().int().min(0).max(365),
      autoHoldOnLimitBreach: z.boolean(),
      tier1ReleaseLimit: z.coerce.number().nonnegative(),
      tier2ReleaseLimit: z.coerce.number().nonnegative(),
      tier1LimitIncrease: z.coerce.number().nonnegative(),
      tier2LimitIncrease: z.coerce.number().nonnegative(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    if (d.tier2ReleaseLimit < d.tier1ReleaseLimit || d.tier2LimitIncrease < d.tier1LimitIncrease) {
      throw new HttpError(400, 'Tier 2 approval threshold must be greater than or equal to Tier 1 threshold.');
    }

    if (isBranchScopedRole(tenant)) {
      if (!d.branchId || d.branchId !== tenant.branchId) {
        throw new HttpError(403, 'Forbidden: Branch-scoped managers can only configure their assigned branch policy.');
      }
    }

    const updated = await withTenantTx(tenant, async (tx) => {
      if (d.branchId) {
        await assertCompanyRecord(tx, branches, d.branchId, tenant.companyId, 'Branch');
      }
      const current = await getOrCreateCreditPolicy(tx, tenant.companyId, d.branchId ?? null);
      const isExactScope = d.branchId ? current.branchId === d.branchId : current.branchId === null;

      let saved: any;
      if (isExactScope) {
        [saved] = await tx
          .update(creditControlPolicies)
          .set({
            defaultCustomerCreditDays: d.defaultCustomerCreditDays,
            defaultDistributorCreditDays: d.defaultDistributorCreditDays,
            defaultSupplierCreditDays: d.defaultSupplierCreditDays,
            graceDays: d.graceDays,
            blockSalesOnCreditHold: d.blockSalesOnCreditHold,
            blockSalesOnOverdue: d.blockSalesOnOverdue,
            autoHoldDaysOverdue: d.autoHoldDaysOverdue,
            autoHoldOnLimitBreach: d.autoHoldOnLimitBreach,
            tier1ReleaseLimit: d.tier1ReleaseLimit.toFixed(2),
            tier2ReleaseLimit: d.tier2ReleaseLimit.toFixed(2),
            tier1LimitIncrease: d.tier1LimitIncrease.toFixed(2),
            tier2LimitIncrease: d.tier2LimitIncrease.toFixed(2),
            updatedBy: tenant.userId,
            updatedAt: new Date(),
          })
          .where(eq(creditControlPolicies.id, current.id))
          .returning();
      } else {
        [saved] = await tx
          .insert(creditControlPolicies)
          .values({
            companyId: tenant.companyId,
            branchId: d.branchId ?? null,
            defaultCustomerCreditDays: d.defaultCustomerCreditDays,
            defaultDistributorCreditDays: d.defaultDistributorCreditDays,
            defaultSupplierCreditDays: d.defaultSupplierCreditDays,
            graceDays: d.graceDays,
            blockSalesOnCreditHold: d.blockSalesOnCreditHold,
            blockSalesOnOverdue: d.blockSalesOnOverdue,
            autoHoldDaysOverdue: d.autoHoldDaysOverdue,
            autoHoldOnLimitBreach: d.autoHoldOnLimitBreach,
            tier1ReleaseLimit: d.tier1ReleaseLimit.toFixed(2),
            tier2ReleaseLimit: d.tier2ReleaseLimit.toFixed(2),
            tier1LimitIncrease: d.tier1LimitIncrease.toFixed(2),
            tier2LimitIncrease: d.tier2LimitIncrease.toFixed(2),
            updatedBy: tenant.userId,
          })
          .returning();
      }

      await recordCreditControlEvent(tx, {
        companyId: tenant.companyId,
        branchId: d.branchId ?? null,
        partyType: 'POLICY',
        eventType: 'POLICY_UPDATED',
        referenceId: saved.id,
        previousState: current,
        newState: saved,
        notes: `Credit policy & approval thresholds updated (Customer ${d.defaultCustomerCreditDays}d, Distributor ${d.defaultDistributorCreditDays}d)`,
        actorId: tenant.userId,
        actorName: tenant.fullName,
      });

      return saved;
    });

    await writeAuditLog({
      tenant,
      entityType: 'CREDIT_CONTROL_POLICY',
      entityId: updated.id,
      action: 'UPDATE',
      newValues: updated,
    });
    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Failed to update credit control policy.');
  }
});

// ============================================================================
// 5. PARTY CREDIT PROFILE (LIMITS, PERIODS, CREDIT HOLD & RISK CLASSIFICATION)
// ============================================================================

router.put(
  '/recovery/parties/:partyType/:id/credit-profile',
  requirePermission('recovery', 'edit'),
  async (req: AuthRequest, res) => {
    try {
      const tenant = req.tenant!;
      const pTypeParam = String(req.params.partyType || '').toUpperCase();
      if (pTypeParam !== 'DISTRIBUTOR' && pTypeParam !== 'CUSTOMER') {
        throw new HttpError(400, 'partyType must be DISTRIBUTOR or CUSTOMER.');
      }
      const schema = z.object({
        creditLimit: z.coerce.number().nonnegative().optional(),
        creditDays: z.coerce.number().int().min(0).max(365).optional(),
        creditHold: z.boolean().optional(),
        creditHoldReason: z.string().max(400).optional().nullable(),
        riskCategory: z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']).optional(),
        notes: z.string().max(500).optional(),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
      const d = parsed.data;

      const updated = await withTenantTx(tenant, async (tx) => {
        const tbl = pTypeParam === 'DISTRIBUTOR' ? distributors : customers;
        const [party] = await tx
          .select()
          .from(tbl)
          .where(and(eq(tbl.id, req.params.id), eq(tbl.companyId, tenant.companyId)))
          .for('update');
        if (!party) throw new HttpError(404, `${pTypeParam} not found.`);
        assertBranchAccess(tenant, party.branchId, 'party credit profile');

        const policy = await getOrCreateCreditPolicy(tx, tenant.companyId, party.branchId);
        const oldLimit = round2(Number(party.creditLimit || 0));
        const newLimit = d.creditLimit !== undefined ? round2(d.creditLimit) : oldLimit;

        if (newLimit > oldLimit + 0.01) {
          const delta = round2(newLimit - oldLimit);
          const reqTier = determineApprovalTier(delta, policy, 'LIMIT_INCREASE');
          if (!canRoleApproveTier(tenant, reqTier)) {
            throw new HttpError(
              403,
              `Forbidden: Credit limit increase of Rs. ${delta.toFixed(2)} requires ${reqTier} approval threshold. Submit a Credit Release Request instead.`
            );
          }
        }

        const oldHold = Boolean(party.creditHold);
        const newHold = d.creditHold !== undefined ? d.creditHold : oldHold;
        if (oldHold && !newHold) {
          const ledger = await computePartyPostedLedgerAndAging(tx, tenant.companyId, pTypeParam, party.id);
          const exposure = Math.max(ledger.aging.totalOverdue, ledger.postedOutstanding);
          const reqTier = determineApprovalTier(exposure, policy, 'RELEASE');
          if (!canRoleApproveTier(tenant, reqTier)) {
            throw new HttpError(
              403,
              `Forbidden: Releasing credit hold with Rs. ${exposure.toFixed(2)} exposure requires ${reqTier} approval threshold.`
            );
          }
        }

        const [saved] = await tx
          .update(tbl)
          .set({
            creditLimit: newLimit.toFixed(2),
            creditDays: d.creditDays !== undefined ? d.creditDays : party.creditDays,
            creditHold: newHold,
            creditHoldReason: newHold
              ? d.creditHoldReason ?? party.creditHoldReason ?? 'Manual credit hold applied'
              : null,
            creditHoldAt: newHold ? (oldHold ? party.creditHoldAt : new Date()) : null,
            riskCategory: d.riskCategory ?? party.riskCategory,
            updatedAt: new Date(),
          })
          .where(eq(tbl.id, party.id))
          .returning();

        if (newLimit !== oldLimit || (d.creditDays !== undefined && d.creditDays !== party.creditDays)) {
          await recordCreditControlEvent(tx, {
            companyId: tenant.companyId,
            branchId: party.branchId,
            partyType: pTypeParam,
            distributorId: pTypeParam === 'DISTRIBUTOR' ? party.id : null,
            customerId: pTypeParam === 'CUSTOMER' ? party.id : null,
            eventType: 'LIMIT_UPDATED',
            previousState: { creditLimit: oldLimit, creditDays: party.creditDays },
            newState: { creditLimit: newLimit, creditDays: saved.creditDays },
            notes: d.notes || `Credit terms updated: Limit Rs. ${newLimit.toFixed(2)}, ${saved.creditDays} days`,
            actorId: tenant.userId,
            actorName: tenant.fullName,
          });
        }
        if (newHold !== oldHold) {
          await recordCreditControlEvent(tx, {
            companyId: tenant.companyId,
            branchId: party.branchId,
            partyType: pTypeParam,
            distributorId: pTypeParam === 'DISTRIBUTOR' ? party.id : null,
            customerId: pTypeParam === 'CUSTOMER' ? party.id : null,
            eventType: newHold ? 'CREDIT_HOLD' : 'CREDIT_RELEASED',
            previousState: { creditHold: oldHold },
            newState: { creditHold: newHold, reason: saved.creditHoldReason },
            notes: d.creditHoldReason || d.notes || (newHold ? 'Credit hold placed' : 'Credit hold released'),
            actorId: tenant.userId,
            actorName: tenant.fullName,
          });
        }
        if (d.riskCategory && d.riskCategory !== party.riskCategory) {
          await recordCreditControlEvent(tx, {
            companyId: tenant.companyId,
            branchId: party.branchId,
            partyType: pTypeParam,
            distributorId: pTypeParam === 'DISTRIBUTOR' ? party.id : null,
            customerId: pTypeParam === 'CUSTOMER' ? party.id : null,
            eventType: 'RISK_UPDATED',
            previousState: { riskCategory: party.riskCategory },
            newState: { riskCategory: d.riskCategory },
            notes: d.notes || `Risk classification updated from ${party.riskCategory} to ${d.riskCategory}`,
            actorId: tenant.userId,
            actorName: tenant.fullName,
          });
        }

        return saved;
      });

      await writeAuditLog({
        tenant,
        entityType: `${pTypeParam}_CREDIT_PROFILE`,
        entityId: updated.id,
        action: 'UPDATE',
        newValues: updated,
      });
      res.json(updated);
    } catch (error) {
      sendRouteError(res, error, 'Failed to update party credit profile.');
    }
  }
);

// ============================================================================
// 6. CREDIT RELEASE REQUEST & MULTI-TIER APPROVAL WORKFLOW (RULE 1 & 6)
// ============================================================================

router.post('/recovery/credit-releases', requirePermission('recovery', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      partyType: z.enum(['DISTRIBUTOR', 'CUSTOMER']),
      distributorId: z.string().uuid().optional().nullable(),
      customerId: z.string().uuid().optional().nullable(),
      requestType: z.enum(['RELEASE_HOLD', 'TEMP_LIMIT_OVERRIDE', 'PERMANENT_LIMIT_CHANGE']),
      requestedExtraLimit: z.coerce.number().nonnegative().default(0),
      newCreditLimit: z.coerce.number().nonnegative().optional().nullable(),
      validUntilDate: z.string().regex(DATE_RE).optional().nullable(),
      salesOrderId: z.string().uuid().optional().nullable(),
      reason: z.string().min(3).max(500),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const partyId = d.partyType === 'DISTRIBUTOR' ? d.distributorId : d.customerId;
    if (!partyId) {
      throw new HttpError(400, `${d.partyType === 'DISTRIBUTOR' ? 'distributorId' : 'customerId'} is required.`);
    }

    const created = await withTenantTx(tenant, async (tx) => {
      const partyRow =
        d.partyType === 'DISTRIBUTOR'
          ? await assertCompanyRecord<any>(tx, distributors, partyId, tenant.companyId, 'Distributor')
          : await assertCompanyRecord<any>(tx, customers, partyId, tenant.companyId, 'Customer');
      assertBranchAccess(tenant, partyRow.branchId, 'credit release request');
      await assertRecoveryPartyOwnership(tx, tenant, d.partyType, partyRow, 'credit release request');

      if (d.salesOrderId) {
        const so = await assertCompanyRecord<any>(tx, salesOrders, d.salesOrderId, tenant.companyId, 'Sales order');
        assertBranchAccess(tenant, so.branchId, 'sales order');
        const matchesParty =
          d.partyType === 'DISTRIBUTOR' ? so.distributorId === partyId : so.customerId === partyId;
        if (!matchesParty) {
          throw new HttpError(403, 'Forbidden: Referenced sales order does not belong to the specified party.');
        }
      }

      const policy = await getOrCreateCreditPolicy(tx, tenant.companyId, partyRow.branchId);
      const ledger = await computePartyPostedLedgerAndAging(tx, tenant.companyId, d.partyType, partyId);

      const thresholdBase =
        d.requestType === 'PERMANENT_LIMIT_CHANGE'
          ? Math.max(0, round2((d.newCreditLimit ?? ledger.creditLimit) - ledger.creditLimit))
          : Math.max(round2(d.requestedExtraLimit), round2(ledger.aging.totalOverdue), round2(ledger.postedOutstanding));

      const requiredTier = determineApprovalTier(
        thresholdBase,
        policy,
        d.requestType === 'PERMANENT_LIMIT_CHANGE' ? 'LIMIT_INCREASE' : 'RELEASE'
      );
      const reqNum = `CRR-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`;

      const [saved] = await tx
        .insert(creditReleaseRequests)
        .values({
          companyId: tenant.companyId,
          branchId: partyRow.branchId,
          requestNumber: reqNum,
          partyType: d.partyType,
          distributorId: d.partyType === 'DISTRIBUTOR' ? partyId : null,
          customerId: d.partyType === 'CUSTOMER' ? partyId : null,
          requestType: d.requestType,
          currentBalance: ledger.postedOutstanding.toFixed(2),
          creditLimit: ledger.creditLimit.toFixed(2),
          overdueAmount: ledger.aging.totalOverdue.toFixed(2),
          requestedExtraLimit: round2(d.requestedExtraLimit).toFixed(2),
          newCreditLimit: d.newCreditLimit !== undefined && d.newCreditLimit !== null ? round2(d.newCreditLimit).toFixed(2) : null,
          validUntilDate: d.validUntilDate ?? addDaysIso(todayIsoPKT(), 7),
          salesOrderId: d.salesOrderId ?? null,
          reason: d.reason,
          requiredApprovalLevel: requiredTier,
          status: 'PENDING',
          requestedBy: tenant.userId,
        })
        .returning();

      await recordCreditControlEvent(tx, {
        companyId: tenant.companyId,
        branchId: partyRow.branchId,
        partyType: d.partyType,
        distributorId: d.partyType === 'DISTRIBUTOR' ? partyId : null,
        customerId: d.partyType === 'CUSTOMER' ? partyId : null,
        eventType: 'CREDIT_RELEASE_REQUESTED',
        referenceId: saved.id,
        newState: { requestNumber: reqNum, requestType: d.requestType, requiredApprovalLevel: requiredTier },
        notes: `${d.requestType}: ${d.reason}`,
        actorId: tenant.userId,
        actorName: tenant.fullName,
      });

      return saved;
    });

    await writeAuditLog({
      tenant,
      entityType: 'CREDIT_RELEASE_REQUEST',
      entityId: created.id,
      action: 'CREATE',
      newValues: created,
    });
    res.status(201).json(created);
  } catch (error) {
    sendRouteError(res, error, 'Failed to submit credit release request.');
  }
});

router.post('/recovery/credit-releases/:id/decide', requirePermission('recovery', 'approve'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      decision: z.enum(['APPROVED', 'REJECTED']),
      reviewNotes: z.string().max(500).optional(),
      validUntilDate: z.string().regex(DATE_RE).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    if (d.decision === 'REJECTED' && !tenant.isSuperAdmin && !tenant.permissions.has('recovery:reject')) {
      throw new HttpError(403, "Forbidden: Missing 'reject' permission on 'recovery' module.");
    }

    const updated = await withTenantTx(tenant, async (tx) => {
      const [reqRow] = await tx
        .select()
        .from(creditReleaseRequests)
        .where(and(eq(creditReleaseRequests.id, req.params.id), eq(creditReleaseRequests.companyId, tenant.companyId)))
        .for('update');
      if (!reqRow) throw new HttpError(404, 'Credit release request not found.');
      assertBranchAccess(tenant, reqRow.branchId, 'credit release request');

      if (reqRow.status !== 'PENDING') {
        throw new HttpError(409, `Credit release request already ${reqRow.status.toLowerCase()}.`);
      }

      if (!canRoleApproveTier(tenant, reqRow.requiredApprovalLevel as any)) {
        throw new HttpError(
          403,
          `Forbidden: Request ${reqRow.requestNumber} requires ${reqRow.requiredApprovalLevel} authority per configured credit approval threshold.`
        );
      }

      const [decided] = await tx
        .update(creditReleaseRequests)
        .set({
          status: d.decision,
          reviewedBy: tenant.userId,
          reviewedAt: new Date(),
          reviewNotes: d.reviewNotes ?? null,
        })
        .where(eq(creditReleaseRequests.id, reqRow.id))
        .returning();

      const tbl = reqRow.partyType === 'DISTRIBUTOR' ? distributors : customers;
      const partyId = reqRow.partyType === 'DISTRIBUTOR' ? reqRow.distributorId! : reqRow.customerId!;
      const [party] = await tx
        .select()
        .from(tbl)
        .where(and(eq(tbl.id, partyId), eq(tbl.companyId, tenant.companyId)))
        .for('update');

      if (d.decision === 'APPROVED' && party) {
        const overrideUntil = d.validUntilDate || reqRow.validUntilDate || addDaysIso(todayIsoPKT(), 7);
        const extraAmt = round2(Number(reqRow.requestedExtraLimit || 0));

        if (reqRow.requestType === 'PERMANENT_LIMIT_CHANGE') {
          const targetLimit =
            reqRow.newCreditLimit !== null
              ? round2(Number(reqRow.newCreditLimit))
              : round2(Number(party.creditLimit || 0) + extraAmt);
          await tx
            .update(tbl)
            .set({
              creditLimit: targetLimit.toFixed(2),
              creditHold: false,
              creditHoldReason: null,
              creditHoldAt: null,
              updatedAt: new Date(),
            })
            .where(eq(tbl.id, party.id));
        } else {
          await tx
            .update(tbl)
            .set({
              creditHold: false,
              creditHoldReason: null,
              creditHoldAt: null,
              creditOverrideUntil: overrideUntil,
              creditOverrideAmount: extraAmt.toFixed(2),
              updatedAt: new Date(),
            })
            .where(eq(tbl.id, party.id));
        }

        await recordCreditControlEvent(tx, {
          companyId: tenant.companyId,
          branchId: reqRow.branchId,
          partyType: reqRow.partyType as 'DISTRIBUTOR' | 'CUSTOMER',
          distributorId: reqRow.distributorId,
          customerId: reqRow.customerId,
          eventType: 'CREDIT_RELEASED',
          referenceId: reqRow.id,
          newState: {
            requestNumber: reqRow.requestNumber,
            requestType: reqRow.requestType,
            overrideUntil,
            extraLimit: extraAmt,
            newCreditLimit: reqRow.newCreditLimit,
          },
          notes: d.reviewNotes || `Approved ${reqRow.requestNumber} (${reqRow.requestType})`,
          actorId: tenant.userId,
          actorName: tenant.fullName,
        });
      } else if (d.decision === 'REJECTED') {
        await recordCreditControlEvent(tx, {
          companyId: tenant.companyId,
          branchId: reqRow.branchId,
          partyType: reqRow.partyType as 'DISTRIBUTOR' | 'CUSTOMER',
          distributorId: reqRow.distributorId,
          customerId: reqRow.customerId,
          eventType: 'CREDIT_RELEASE_REJECTED',
          referenceId: reqRow.id,
          notes: d.reviewNotes || `Rejected ${reqRow.requestNumber}`,
          actorId: tenant.userId,
          actorName: tenant.fullName,
        });
      }

      return decided;
    });

    await writeAuditLog({
      tenant,
      entityType: 'CREDIT_RELEASE_REQUEST',
      entityId: updated.id,
      action: d.decision,
      newValues: updated,
    });
    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Failed to process credit release decision.');
  }
});

// ============================================================================
// 7. PAYMENT FOLLOW-UPS & PAYMENT COMMITMENT TRACKING
// ============================================================================

router.post('/recovery/followups', requirePermission('recovery', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      partyType: z.enum(['DISTRIBUTOR', 'CUSTOMER']),
      distributorId: z.string().uuid().optional().nullable(),
      customerId: z.string().uuid().optional().nullable(),
      salesInvoiceId: z.string().uuid().optional().nullable(),
      salesmanId: z.string().uuid().optional().nullable(),
      followupDate: z.string().regex(DATE_RE).optional(),
      channel: z.enum(['PHONE_CALL', 'IN_PERSON_VISIT', 'WHATSAPP', 'EMAIL', 'LEGAL_NOTICE']).default('PHONE_CALL'),
      outcome: z
        .enum(['PROMISED_TO_PAY', 'PARTIAL_PAID', 'DISPUTED', 'NO_RESPONSE', 'REQUESTED_EXTENSION'])
        .default('PROMISED_TO_PAY'),
      commitmentDate: z.string().regex(DATE_RE).optional().nullable(),
      commitmentAmount: z.coerce.number().positive().optional().nullable(),
      nextFollowupDate: z.string().regex(DATE_RE).optional().nullable(),
      notes: z.string().max(1000).optional().nullable(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const partyId = d.partyType === 'DISTRIBUTOR' ? d.distributorId : d.customerId;
    if (!partyId) throw new HttpError(400, 'Select a distributor or customer.');

    if (!tenant.isSuperAdmin && tenant.roleCode === 'CUSTOMER') {
      throw new HttpError(403, 'Forbidden: Customers cannot log internal payment follow-ups.');
    }

    const created = await withTenantTx(tenant, async (tx) => {
      const partyRow =
        d.partyType === 'DISTRIBUTOR'
          ? await assertCompanyRecord<any>(tx, distributors, partyId, tenant.companyId, 'Distributor')
          : await assertCompanyRecord<any>(tx, customers, partyId, tenant.companyId, 'Customer');
      assertBranchAccess(tenant, partyRow.branchId, 'payment follow-up');
      const callerSm = await assertRecoveryPartyOwnership(tx, tenant, d.partyType, partyRow, 'payment follow-up');

      if (d.salesInvoiceId) {
        const inv = await assertCompanyRecord<any>(tx, salesInvoices, d.salesInvoiceId, tenant.companyId, 'Sales invoice');
        assertBranchAccess(tenant, inv.branchId, 'sales invoice');
        const invMatches =
          d.partyType === 'DISTRIBUTOR' ? inv.distributorId === partyId : inv.customerId === partyId;
        if (!invMatches) {
          throw new HttpError(403, 'Forbidden: Referenced sales invoice does not belong to the specified party.');
        }
      }
      let effectiveSalesmanId = d.salesmanId ?? null;
      if (callerSm) {
        if (d.salesmanId && d.salesmanId !== callerSm.id) {
          throw new HttpError(403, 'Forbidden: Salesmen cannot log payment follow-ups on behalf of another salesman.');
        }
        effectiveSalesmanId = callerSm.id;
      } else if (d.salesmanId) {
        const sm = await assertCompanyRecord<any>(tx, salesmen, d.salesmanId, tenant.companyId, 'Salesman');
        assertBranchAccess(tenant, sm.branchId, 'salesman');
        if (!tenant.isSuperAdmin && tenant.roleCode === 'DISTRIBUTOR' && sm.distributorId !== tenant.distributorId) {
          throw new HttpError(403, 'Forbidden: Salesman does not belong to your distributor account.');
        }
      }

      const hasCommitment = Boolean(d.commitmentDate && d.commitmentAmount);
      const [saved] = await tx
        .insert(paymentFollowups)
        .values({
          companyId: tenant.companyId,
          branchId: partyRow.branchId,
          partyType: d.partyType,
          distributorId: d.partyType === 'DISTRIBUTOR' ? partyId : null,
          customerId: d.partyType === 'CUSTOMER' ? partyId : null,
          salesInvoiceId: d.salesInvoiceId ?? null,
          salesmanId: effectiveSalesmanId,
          followupDate: d.followupDate || todayIsoPKT(),
          channel: d.channel,
          outcome: d.outcome,
          commitmentDate: d.commitmentDate ?? null,
          commitmentAmount: d.commitmentAmount ? round2(d.commitmentAmount).toFixed(2) : null,
          commitmentStatus: hasCommitment ? 'PENDING' : 'NONE',
          nextFollowupDate: d.nextFollowupDate ?? null,
          notes: d.notes ?? null,
          loggedBy: tenant.userId,
        })
        .returning();

      await recordCreditControlEvent(tx, {
        companyId: tenant.companyId,
        branchId: partyRow.branchId,
        partyType: d.partyType,
        distributorId: d.partyType === 'DISTRIBUTOR' ? partyId : null,
        customerId: d.partyType === 'CUSTOMER' ? partyId : null,
        eventType: hasCommitment ? 'COMMITMENT_SET' : 'FOLLOWUP_LOGGED',
        referenceId: saved.id,
        newState: {
          channel: d.channel,
          outcome: d.outcome,
          commitmentDate: d.commitmentDate ?? null,
          commitmentAmount: d.commitmentAmount ?? null,
        },
        notes:
          d.notes ||
          `${d.channel} (${d.outcome})${hasCommitment ? ` — Commitment Rs. ${d.commitmentAmount?.toFixed(2)} by ${d.commitmentDate}` : ''}`,
        actorId: tenant.userId,
        actorName: tenant.fullName,
      });

      return saved;
    });

    await writeAuditLog({
      tenant,
      entityType: 'PAYMENT_FOLLOWUP',
      entityId: created.id,
      action: 'CREATE',
      newValues: created,
    });
    res.status(201).json(created);
  } catch (error) {
    sendRouteError(res, error, 'Failed to log payment follow-up.');
  }
});

router.patch('/recovery/followups/:id/commitment', requirePermission('recovery', 'edit'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      commitmentStatus: z.enum(['PENDING', 'FULFILLED', 'PARTIAL', 'BROKEN', 'CANCELLED']),
      commitmentDate: z.string().regex(DATE_RE).optional(),
      notes: z.string().max(500).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const updated = await withTenantTx(tenant, async (tx) => {
      const [existing] = await tx
        .select()
        .from(paymentFollowups)
        .where(and(eq(paymentFollowups.id, req.params.id), eq(paymentFollowups.companyId, tenant.companyId)))
        .for('update');
      if (!existing) throw new HttpError(404, 'Follow-up record not found.');
      if (!tenant.isSuperAdmin && tenant.roleCode === 'CUSTOMER') {
        throw new HttpError(403, 'Forbidden: Customers cannot modify internal payment follow-ups.');
      }
      assertBranchAccess(tenant, existing.branchId, 'payment follow-up');
      if (!tenant.isSuperAdmin && (tenant.roleCode === 'DISTRIBUTOR' || tenant.roleCode === 'SALESMAN')) {
        const targetId = existing.partyType === 'DISTRIBUTOR' ? existing.distributorId : existing.customerId;
        if (!targetId) throw new HttpError(403, 'Forbidden: Follow-up record is not linked to an accessible party.');
        const pRow =
          existing.partyType === 'DISTRIBUTOR'
            ? await assertCompanyRecord<any>(tx, distributors, targetId, tenant.companyId, 'Distributor')
            : await assertCompanyRecord<any>(tx, customers, targetId, tenant.companyId, 'Customer');
        await assertRecoveryPartyOwnership(tx, tenant, existing.partyType, pRow, 'payment follow-up');
      }

      const [saved] = await tx
        .update(paymentFollowups)
        .set({
          commitmentStatus: d.commitmentStatus,
          commitmentDate: d.commitmentDate ?? existing.commitmentDate,
          notes: d.notes ? `${existing.notes ? existing.notes + ' | ' : ''}${d.notes}` : existing.notes,
          updatedAt: new Date(),
        })
        .where(eq(paymentFollowups.id, existing.id))
        .returning();

      const eventType =
        d.commitmentStatus === 'FULFILLED'
          ? 'COMMITMENT_FULFILLED'
          : d.commitmentStatus === 'BROKEN'
            ? 'COMMITMENT_BROKEN'
            : 'COMMITMENT_SET';

      await recordCreditControlEvent(tx, {
        companyId: tenant.companyId,
        branchId: existing.branchId,
        partyType: existing.partyType as 'DISTRIBUTOR' | 'CUSTOMER',
        distributorId: existing.distributorId,
        customerId: existing.customerId,
        eventType,
        referenceId: existing.id,
        previousState: { commitmentStatus: existing.commitmentStatus },
        newState: { commitmentStatus: d.commitmentStatus, commitmentDate: saved.commitmentDate },
        notes: d.notes || `Commitment marked ${d.commitmentStatus}`,
        actorId: tenant.userId,
        actorName: tenant.fullName,
      });

      return saved;
    });

    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Failed to update payment commitment status.');
  }
});

// ============================================================================
// 8. PARTIAL / MULTI-INVOICE RECOVERY RECEIPTS & DUPLICATE PREVENTION (RULE 3 & 4)
// ============================================================================

router.post('/recovery/receipts', requirePermission('recovery', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      partyType: z.enum(['DISTRIBUTOR', 'CUSTOMER']).optional(),
      distributorId: z.string().uuid().optional().nullable(),
      customerId: z.string().uuid().optional().nullable(),
      salesmanId: z.string().uuid().optional().nullable(),
      salesInvoiceId: z.string().uuid().optional().nullable(),
      allocations: z
        .array(
          z.object({
            salesInvoiceId: z.string().uuid(),
            amount: z.coerce.number().positive(),
          })
        )
        .optional(),
      autoAllocateFifo: z.boolean().optional().default(true),
      accountId: z.string().uuid(),
      paymentMethod: z.enum(['CASH', 'BANK_TRANSFER', 'CHEQUE', 'ONLINE']).default('CASH'),
      amount: z.coerce.number().positive(),
      receiptDate: z.string().regex(DATE_RE),
      referenceNo: z.string().max(80).optional().nullable(),
      notes: z.string().max(500).optional().nullable(),
      idempotencyKey: z.string().min(6).max(120),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const amount = round2(d.amount);
    const resolvedType: 'DISTRIBUTOR' | 'CUSTOMER' | null =
      d.partyType || (d.distributorId ? 'DISTRIBUTOR' : d.customerId ? 'CUSTOMER' : null);
    if (!resolvedType) throw new HttpError(400, 'Select a distributor or customer.');
    const partyId = resolvedType === 'DISTRIBUTOR' ? d.distributorId : d.customerId;
    if (!partyId) throw new HttpError(400, `${resolvedType === 'DISTRIBUTOR' ? 'distributorId' : 'customerId'} is required.`);

    const result = await withTenantTx(tenant, async (tx) => {
      // 1. Idempotency Guard (Rule 4)
      const [existingIdem] = await tx
        .select()
        .from(receipts)
        .where(and(eq(receipts.companyId, tenant.companyId), eq(receipts.idempotencyKey, d.idempotencyKey)))
        .limit(1);
      if (existingIdem) {
        return { deduplicated: true, receipt: existingIdem, allocations: [] };
      }

      // 2. Duplicate reference number + amount guard (prevents accidental double entry of same cheque/slip)
      if (d.referenceNo && d.referenceNo.trim().length > 0) {
        const refTrim = d.referenceNo.trim();
        const partyFilter =
          resolvedType === 'DISTRIBUTOR' ? eq(receipts.distributorId, partyId) : eq(receipts.customerId, partyId);
        const [dupRef] = await tx
          .select()
          .from(receipts)
          .where(
            and(
              eq(receipts.companyId, tenant.companyId),
              partyFilter,
              eq(receipts.paymentMethod, d.paymentMethod),
              eq(receipts.referenceNo, refTrim),
              sql`${receipts.amount} = ${amount.toFixed(2)}`
            )
          )
          .limit(1);
        if (dupRef) {
          throw new HttpError(
            409,
            `Duplicate receipt detected: ${dupRef.receiptNumber} already recorded reference '${refTrim}' for Rs. ${amount.toFixed(2)}.`
          );
        }
      }

      if (!tenant.isSuperAdmin && tenant.roleCode === 'CUSTOMER') {
        throw new HttpError(403, 'Forbidden: Customers cannot post recovery receipts directly.');
      }
      const callerSm =
        !tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN'
          ? await resolveAuthenticatedSalesman(tx, tenant)
          : null;
      if (callerSm && d.salesmanId && d.salesmanId !== callerSm.id) {
        throw new HttpError(403, 'Forbidden: Salesman cannot post a receipt on behalf of another salesman.');
      }
      await assertCompanyRecord(tx, accounts, d.accountId, tenant.companyId, 'Deposit account');
      if (d.salesmanId) {
        const sm = await assertCompanyRecord<any>(tx, salesmen, d.salesmanId, tenant.companyId, 'Salesman');
        assertBranchAccess(tenant, sm.branchId, 'salesman');
      }

      const tbl = resolvedType === 'DISTRIBUTOR' ? distributors : customers;
      const [party] = await tx
        .select()
        .from(tbl)
        .where(and(eq(tbl.id, partyId), eq(tbl.companyId, tenant.companyId)))
        .for('update');
      if (!party) throw new HttpError(404, `${resolvedType} not found.`);
      assertBranchAccess(tenant, party.branchId, 'recovery receipt');
      if (resolvedType === 'DISTRIBUTOR') {
        assertDistributorAccess(tenant, party.id);
        if (callerSm) assertSalesmanDistributorAccess(callerSm, party.id, 'recovery receipt');
      } else {
        if (!tenant.isSuperAdmin && tenant.roleCode === 'DISTRIBUTOR') {
          if (!tenant.distributorId || party.distributorId !== tenant.distributorId) {
            throw new HttpError(403, 'Forbidden: Customer does not belong to your distributor account.');
          }
        }
        if (callerSm) await assertSalesmanCustomerAccess(tx, tenant, callerSm, party, 'recovery receipt');
      }

      const partyName = resolvedType === 'DISTRIBUTOR' ? party.businessName : party.shopName;
      const arAccount = await getControlAccount(tx, tenant.companyId, 'AR');

      // 3. Determine invoice allocations (explicit array, single salesInvoiceId, or FIFO open invoices)
      const allocRequests: Array<{ salesInvoiceId: string; amount: number }> = [];
      if (d.allocations && d.allocations.length > 0) {
        const sumAlloc = round2(d.allocations.reduce((s, a) => s + round2(a.amount), 0));
        if (sumAlloc > amount + 0.01) {
          throw new HttpError(400, `Allocated invoice total (Rs. ${sumAlloc.toFixed(2)}) exceeds receipt amount (Rs. ${amount.toFixed(2)}).`);
        }
        for (const a of d.allocations) {
          allocRequests.push({ salesInvoiceId: a.salesInvoiceId, amount: round2(a.amount) });
        }
      } else if (d.salesInvoiceId) {
        allocRequests.push({ salesInvoiceId: d.salesInvoiceId, amount });
      } else if (d.autoAllocateFifo) {
        const partyInvCond =
          resolvedType === 'DISTRIBUTOR'
            ? eq(salesInvoices.distributorId, party.id)
            : eq(salesInvoices.customerId, party.id);
        const openInvs = await tx
          .select()
          .from(salesInvoices)
          .where(
            and(
              eq(salesInvoices.companyId, tenant.companyId),
              partyInvCond,
              eq(salesInvoices.status, 'POSTED'),
              eq(salesInvoices.saleType, 'CREDIT'),
              sql`${salesInvoices.paymentStatus} <> 'PAID'`
            )
          )
          .orderBy(asc(salesInvoices.invoiceDate), asc(salesInvoices.createdAt))
          .for('update');

        let remReceipt = amount;
        for (const inv of openInvs) {
          if (remReceipt <= 0.005) break;
          const invDue = round2(Number(inv.netTotal || 0) - Number(inv.paidAmount || 0));
          if (invDue <= 0.005) continue;
          const take = round2(Math.min(remReceipt, invDue));
          allocRequests.push({ salesInvoiceId: inv.id, amount: take });
          remReceipt = round2(remReceipt - take);
        }
      }

      // Apply validated allocations to locked invoices
      const appliedAllocations: Array<{ salesInvoiceId: string; invoiceNumber: string; allocatedAmount: number; newPaymentStatus: string }> = [];
      for (const reqAlloc of allocRequests) {
        const [inv] = await tx
          .select()
          .from(salesInvoices)
          .where(and(eq(salesInvoices.id, reqAlloc.salesInvoiceId), eq(salesInvoices.companyId, tenant.companyId)))
          .for('update');
        if (!inv) throw new HttpError(404, 'Allocated sales invoice not found.');
        if (resolvedType === 'DISTRIBUTOR' && inv.distributorId !== party.id) {
          throw new HttpError(400, `Invoice ${inv.invoiceNumber} does not belong to selected distributor.`);
        }
        if (resolvedType === 'CUSTOMER' && inv.customerId !== party.id) {
          throw new HttpError(400, `Invoice ${inv.invoiceNumber} does not belong to selected customer.`);
        }
        const due = round2(Number(inv.netTotal || 0) - Number(inv.paidAmount || 0));
        if (reqAlloc.amount > due + 0.01) {
          throw new HttpError(
            400,
            `Allocation Rs. ${reqAlloc.amount.toFixed(2)} exceeds remaining balance on ${inv.invoiceNumber} (Due: Rs. ${due.toFixed(2)}).`
          );
        }
        const newPaid = round2(Number(inv.paidAmount || 0) + reqAlloc.amount);
        const newStatus = newPaid >= Number(inv.netTotal) - 0.01 ? 'PAID' : 'PARTIAL';
        await tx
          .update(salesInvoices)
          .set({ paidAmount: newPaid.toFixed(2), paymentStatus: newStatus })
          .where(eq(salesInvoices.id, inv.id));

        appliedAllocations.push({
          salesInvoiceId: inv.id,
          invoiceNumber: inv.invoiceNumber,
          allocatedAmount: reqAlloc.amount,
          newPaymentStatus: newStatus,
        });
      }

      const branchId = await resolveEffectiveBranchId(tx, tenant, party.branchId);
      const receiptNumber = `RV-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`;
      const je = await postJournalEntry(tx, {
        companyId: tenant.companyId,
        branchId,
        voucherType: 'RV',
        entryDate: d.receiptDate,
        description: `Recovery receipt ${receiptNumber} from ${partyName}`,
        referenceType: 'RECEIPT',
        referenceId: party.id,
        createdBy: tenant.userId,
        lines: [
          {
            accountId: d.accountId,
            debit: amount,
            credit: 0,
            narration: `${d.paymentMethod} recovery from ${partyName}`,
          },
          {
            accountId: arAccount.id,
            partyType: resolvedType,
            partyId: party.id,
            debit: 0,
            credit: amount,
            narration: `AR recovery settlement (${partyName})`,
          },
        ],
      });

      const [rec] = await tx
        .insert(receipts)
        .values({
          companyId: tenant.companyId,
          branchId,
          receiptNumber,
          distributorId: resolvedType === 'DISTRIBUTOR' ? party.id : null,
          customerId: resolvedType === 'CUSTOMER' ? party.id : null,
          salesmanId: d.salesmanId ?? null,
          salesInvoiceId: appliedAllocations[0]?.salesInvoiceId ?? d.salesInvoiceId ?? null,
          accountId: d.accountId,
          paymentMethod: d.paymentMethod,
          amount: amount.toFixed(2),
          receiptDate: d.receiptDate,
          referenceNo: d.referenceNo ? d.referenceNo.trim() : null,
          notes: d.notes ?? null,
          journalEntryId: je.id,
          idempotencyKey: d.idempotencyKey,
          createdBy: tenant.userId,
        })
        .returning();

      for (const a of appliedAllocations) {
        await tx.insert(receiptAllocations).values({
          companyId: tenant.companyId,
          receiptId: rec.id,
          salesInvoiceId: a.salesInvoiceId,
          allocatedAmount: a.allocatedAmount.toFixed(2),
        });
      }

      // Compute true posted balance after receipt & synchronize party balance
      const ledgerAfter = await computePartyPostedLedgerAndAging(
        tx,
        tenant.companyId,
        resolvedType,
        party.id,
        d.receiptDate
      );
      const nextBal =
        ledgerAfter.totalDebits > 0 || ledgerAfter.totalCredits > 0
          ? ledgerAfter.postedOutstanding
          : round2(Number(party.currentBalance || 0) - amount);

      await tx
        .update(tbl)
        .set({ currentBalance: nextBal.toFixed(2), updatedAt: new Date() })
        .where(eq(tbl.id, party.id));

      // Fulfill pending payment commitment if payment covers it
      const pendingComs = await tx
        .select()
        .from(paymentFollowups)
        .where(
          and(
            eq(paymentFollowups.companyId, tenant.companyId),
            resolvedType === 'DISTRIBUTOR'
              ? eq(paymentFollowups.distributorId, party.id)
              : eq(paymentFollowups.customerId, party.id),
            eq(paymentFollowups.commitmentStatus, 'PENDING')
          )
        )
        .orderBy(asc(paymentFollowups.commitmentDate))
        .for('update');

      if (pendingComs.length > 0) {
        const fc = pendingComs[0];
        const comAmt = Number(fc.commitmentAmount || 0);
        const nextStatus = amount >= comAmt - 0.01 ? 'FULFILLED' : 'PARTIAL';
        await tx
          .update(paymentFollowups)
          .set({ commitmentStatus: nextStatus, updatedAt: new Date() })
          .where(eq(paymentFollowups.id, fc.id));
        if (nextStatus === 'FULFILLED') {
          await recordCreditControlEvent(tx, {
            companyId: tenant.companyId,
            branchId,
            partyType: resolvedType,
            distributorId: resolvedType === 'DISTRIBUTOR' ? party.id : null,
            customerId: resolvedType === 'CUSTOMER' ? party.id : null,
            eventType: 'COMMITMENT_FULFILLED',
            referenceId: rec.id,
            notes: `Payment commitment fulfilled by receipt ${receiptNumber} (Rs. ${amount.toFixed(2)})`,
            actorId: tenant.userId,
            actorName: tenant.fullName,
          });
        }
      }

      await recordCreditControlEvent(tx, {
        companyId: tenant.companyId,
        branchId,
        partyType: resolvedType,
        distributorId: resolvedType === 'DISTRIBUTOR' ? party.id : null,
        customerId: resolvedType === 'CUSTOMER' ? party.id : null,
        eventType: 'RECEIPT_POSTED',
        referenceId: rec.id,
        newState: {
          receiptNumber,
          amount,
          paymentMethod: d.paymentMethod,
          allocations: appliedAllocations,
          balanceAfter: nextBal,
        },
        notes:
          d.notes ||
          `Posted ${d.paymentMethod} receipt ${receiptNumber} (Rs. ${amount.toFixed(2)})${
            appliedAllocations.length > 0
              ? ` allocated to ${appliedAllocations.map((x) => `${x.invoiceNumber} [${x.newPaymentStatus}]`).join(', ')}`
              : ''
          }`,
        actorId: tenant.userId,
        actorName: tenant.fullName,
      });

      // Refresh overdue & risk status after collection
      await refreshOverdueAndRiskFlags(tx, tenant.companyId, {
        partyType: resolvedType,
        partyId: party.id,
        asOfDate: todayIsoPKT(),
        actorId: tenant.userId,
        actorName: tenant.fullName,
        createAlerts: false,
      });

      return { deduplicated: false, receipt: rec, allocations: appliedAllocations, balanceAfter: nextBal };
    });

    if (!result.deduplicated) {
      await writeAuditLog({
        tenant,
        entityType: 'RECOVERY_RECEIPT',
        entityId: result.receipt.id,
        action: 'CREATE',
        newValues: result,
      });
    }
    res.status(result.deduplicated ? 200 : 201).json(result);
  } catch (error: any) {
    // Concurrent idempotency race safety: if unique index on idempotency_key triggered, fetch & return existing receipt
    const pgCode = error?.code || error?.cause?.code;
    if (pgCode === '23505' && req.body?.idempotencyKey && req.tenant) {
      try {
        const existing = await withTenantTx(req.tenant, async (tx) => {
          const [row] = await tx
            .select()
            .from(receipts)
            .where(and(eq(receipts.companyId, req.tenant!.companyId), eq(receipts.idempotencyKey, String(req.body.idempotencyKey))))
            .limit(1);
          return row;
        });
        if (existing) {
          return res.status(200).json({ deduplicated: true, receipt: existing, allocations: [] });
        }
      } catch {
        // Fall through to standard error handler
      }
    }
    sendRouteError(res, error, 'Failed to post recovery receipt.');
  }
});

// ============================================================================
// 9. RECOVERY & SALESMAN COLLECTION TARGETS + COLLECTION EFFICIENCY
// ============================================================================

router.get('/recovery/targets', requirePermission('recovery', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const periodMonth =
      typeof req.query.periodMonth === 'string' && MONTH_RE.test(req.query.periodMonth)
        ? req.query.periodMonth
        : todayIsoPKT().slice(0, 7);

    const data = await withTenantTx(tenant, async (tx) => {
      const isDist = !tenant.isSuperAdmin && tenant.roleCode === 'DISTRIBUTOR';
      const isCust = !tenant.isSuperAdmin && tenant.roleCode === 'CUSTOMER';
      const isSm = !tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN';

      if (isDist && !tenant.distributorId) {
        throw new HttpError(403, 'Forbidden: No distributor account linked to your user.');
      }
      if (isCust && !tenant.customerId) {
        throw new HttpError(403, 'Forbidden: No customer account linked to your user.');
      }
      const callerSm = isSm ? await resolveAuthenticatedSalesman(tx, tenant) : null;

      const [targets, recRows, smRows, distRows, custRows, branchRows] = await Promise.all([
        tx
          .select()
          .from(recoveryTargets)
          .where(and(eq(recoveryTargets.companyId, tenant.companyId), eq(recoveryTargets.periodMonth, periodMonth))),
        tx.select().from(receipts).where(eq(receipts.companyId, tenant.companyId)),
        tx
          .select({
            id: salesmen.id,
            salesmanCode: salesmen.salesmanCode,
            branchId: salesmen.branchId,
            distributorId: salesmen.distributorId,
            monthlyRecoveryTarget: salesmen.monthlyRecoveryTarget,
            fullName: employees.fullName,
          })
          .from(salesmen)
          .innerJoin(employees, eq(salesmen.employeeId, employees.id))
          .where(eq(salesmen.companyId, tenant.companyId)),
        tx.select().from(distributors).where(eq(distributors.companyId, tenant.companyId)),
        tx.select().from(customers).where(eq(customers.companyId, tenant.companyId)),
        tx.select().from(branches).where(eq(branches.companyId, tenant.companyId)),
      ]);

      const branchScoped = isBranchScopedRole(tenant);
      const monthReceipts = recRows.filter((r: any) => String(r.receiptDate).startsWith(periodMonth));
      const smMap = new Map<string, any>(smRows.map((s: any) => [s.id, s]));
      const distMap = new Map<string, any>(distRows.map((d: any) => [d.id, d]));
      const custMap = new Map<string, any>(custRows.map((c: any) => [c.id, c]));
      const brMap = new Map<string, any>(branchRows.map((b: any) => [b.id, b.name]));

      const distSmIds = isDist
        ? new Set(smRows.filter((s: any) => s.distributorId === tenant.distributorId).map((s: any) => s.id))
        : null;
      const distCustIds = isDist
        ? new Set(custRows.filter((c: any) => c.distributorId === tenant.distributorId).map((c: any) => c.id))
        : null;
      const smAllowedCustIds = callerSm
        ? new Set((await filterCustomersForSalesman(tx, tenant.companyId, callerSm, custRows)).map((c: any) => c.id))
        : null;

      const visibleTargets = targets.filter((t: any) => {
        if (isCust) {
          return t.targetScope === 'CUSTOMER' && t.customerId === tenant.customerId;
        }
        if (isDist) {
          if (t.targetScope === 'DISTRIBUTOR') return t.distributorId === tenant.distributorId;
          if (t.targetScope === 'SALESMAN') return Boolean(t.salesmanId && distSmIds!.has(t.salesmanId));
          if (t.targetScope === 'CUSTOMER') return Boolean(t.customerId && distCustIds!.has(t.customerId));
          return false;
        }
        if (callerSm) {
          if (t.targetScope === 'SALESMAN') return t.salesmanId === callerSm.id;
          if (t.targetScope === 'CUSTOMER') return Boolean(t.customerId && smAllowedCustIds!.has(t.customerId));
          return false;
        }
        return !branchScoped || !tenant.branchId || !t.branchId || t.branchId === tenant.branchId;
      });

      const enrichedTargets = visibleTargets
        .map((t: any) => {
          let collected = 0;
          if (t.targetScope === 'COMPANY') {
            collected = monthReceipts.reduce((s: number, r: any) => s + Number(r.amount || 0), 0);
          } else if (t.targetScope === 'BRANCH' && t.branchId) {
            collected = monthReceipts
              .filter((r: any) => r.branchId === t.branchId)
              .reduce((s: number, r: any) => s + Number(r.amount || 0), 0);
          } else if (t.targetScope === 'SALESMAN' && t.salesmanId) {
            collected = monthReceipts
              .filter((r: any) => r.salesmanId === t.salesmanId)
              .reduce((s: number, r: any) => s + Number(r.amount || 0), 0);
          } else if (t.targetScope === 'DISTRIBUTOR' && t.distributorId) {
            collected = monthReceipts
              .filter((r: any) => r.distributorId === t.distributorId)
              .reduce((s: number, r: any) => s + Number(r.amount || 0), 0);
          } else if (t.targetScope === 'CUSTOMER' && t.customerId) {
            collected = monthReceipts
              .filter((r: any) => r.customerId === t.customerId)
              .reduce((s: number, r: any) => s + Number(r.amount || 0), 0);
          }
          const targetNum = round2(Number(t.targetAmount || 0));
          const collectedNum = round2(collected);
          const efficiencyPct = targetNum > 0 ? round2((collectedNum / targetNum) * 100) : 0;
          const scopeLabel =
            t.targetScope === 'SALESMAN' && t.salesmanId
              ? smMap.get(t.salesmanId)?.fullName || 'Salesman'
              : t.targetScope === 'BRANCH' && t.branchId
                ? brMap.get(t.branchId) || 'Branch'
                : t.targetScope === 'DISTRIBUTOR' && t.distributorId
                  ? distMap.get(t.distributorId)?.businessName || 'Distributor'
                  : t.targetScope === 'CUSTOMER' && t.customerId
                    ? custMap.get(t.customerId)?.shopName || 'Customer'
                    : 'Company Overall';

          return {
            ...t,
            targetAmount: targetNum,
            collectedAmount: collectedNum,
            efficiencyPct,
            scopeLabel,
          };
        });

      return { periodMonth, targets: enrichedTargets };
    });

    res.json(data);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load recovery targets.');
  }
});

router.post('/recovery/targets', requirePermission('recovery', 'edit'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    if (!tenant.isSuperAdmin && ['CUSTOMER', 'SALESMAN', 'DISTRIBUTOR'].includes(tenant.roleCode)) {
      throw new HttpError(403, 'Forbidden: Recovery targets can only be modified by authorized management roles.');
    }
    const schema = z.object({
      periodMonth: z.string().regex(MONTH_RE),
      targetScope: z.enum(['COMPANY', 'BRANCH', 'SALESMAN', 'DISTRIBUTOR', 'CUSTOMER']),
      branchId: z.string().uuid().optional().nullable(),
      salesmanId: z.string().uuid().optional().nullable(),
      distributorId: z.string().uuid().optional().nullable(),
      customerId: z.string().uuid().optional().nullable(),
      targetAmount: z.coerce.number().positive(),
      notes: z.string().max(400).optional().nullable(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    if (d.targetScope === 'BRANCH' && !d.branchId) throw new HttpError(400, 'branchId required for BRANCH scope.');
    if (d.targetScope === 'SALESMAN' && !d.salesmanId) throw new HttpError(400, 'salesmanId required for SALESMAN scope.');
    if (d.targetScope === 'DISTRIBUTOR' && !d.distributorId)
      throw new HttpError(400, 'distributorId required for DISTRIBUTOR scope.');
    if (d.targetScope === 'CUSTOMER' && !d.customerId) throw new HttpError(400, 'customerId required for CUSTOMER scope.');
    if (isBranchScopedRole(tenant)) {
      if (d.targetScope === 'COMPANY') {
        throw new HttpError(403, 'Forbidden: Branch-scoped roles cannot set company-wide recovery targets.');
      }
      if (d.branchId && d.branchId !== tenant.branchId) {
        throw new HttpError(403, 'Forbidden: Cross-branch target modification denied.');
      }
    }

    const saved = await withTenantTx(tenant, async (tx) => {
      let effectiveBranchId = d.branchId ?? null;
      if (d.branchId) await assertCompanyRecord(tx, branches, d.branchId, tenant.companyId, 'Branch');
      if (d.salesmanId) {
        const sm = await assertCompanyRecord<any>(tx, salesmen, d.salesmanId, tenant.companyId, 'Salesman');
        assertBranchAccess(tenant, sm.branchId, 'salesman recovery target');
        effectiveBranchId = sm.branchId;
        await tx
          .update(salesmen)
          .set({ monthlyRecoveryTarget: round2(d.targetAmount).toFixed(2) })
          .where(eq(salesmen.id, sm.id));
      }
      if (d.distributorId) {
        const dist = await assertCompanyRecord<any>(tx, distributors, d.distributorId, tenant.companyId, 'Distributor');
        assertBranchAccess(tenant, dist.branchId, 'distributor target');
        effectiveBranchId = dist.branchId;
      }
      if (d.customerId) {
        const cust = await assertCompanyRecord<any>(tx, customers, d.customerId, tenant.companyId, 'Customer');
        assertBranchAccess(tenant, cust.branchId, 'customer target');
        effectiveBranchId = cust.branchId;
      }

      const matchConds: any[] = [
        eq(recoveryTargets.companyId, tenant.companyId),
        eq(recoveryTargets.periodMonth, d.periodMonth),
        eq(recoveryTargets.targetScope, d.targetScope),
      ];
      if (d.targetScope === 'BRANCH' && effectiveBranchId) matchConds.push(eq(recoveryTargets.branchId, effectiveBranchId));
      if (d.targetScope === 'SALESMAN' && d.salesmanId) matchConds.push(eq(recoveryTargets.salesmanId, d.salesmanId));
      if (d.targetScope === 'DISTRIBUTOR' && d.distributorId)
        matchConds.push(eq(recoveryTargets.distributorId, d.distributorId));
      if (d.targetScope === 'CUSTOMER' && d.customerId) matchConds.push(eq(recoveryTargets.customerId, d.customerId));

      const [existing] = await tx.select().from(recoveryTargets).where(and(...matchConds)).limit(1);
      if (existing) {
        const [upd] = await tx
          .update(recoveryTargets)
          .set({
            targetAmount: round2(d.targetAmount).toFixed(2),
            notes: d.notes ?? existing.notes,
            updatedAt: new Date(),
          })
          .where(eq(recoveryTargets.id, existing.id))
          .returning();
        return upd;
      }

      const [ins] = await tx
        .insert(recoveryTargets)
        .values({
          companyId: tenant.companyId,
          branchId: effectiveBranchId,
          periodMonth: d.periodMonth,
          targetScope: d.targetScope,
          salesmanId: d.salesmanId ?? null,
          distributorId: d.distributorId ?? null,
          customerId: d.customerId ?? null,
          targetAmount: round2(d.targetAmount).toFixed(2),
          notes: d.notes ?? null,
          createdBy: tenant.userId,
        })
        .returning();
      return ins;
    });

    await writeAuditLog({
      tenant,
      entityType: 'RECOVERY_TARGET',
      entityId: saved.id,
      action: 'UPSERT',
      newValues: saved,
    });
    res.status(201).json(saved);
  } catch (error) {
    sendRouteError(res, error, 'Failed to save recovery target.');
  }
});

// ============================================================================
// 10. DAILY COLLECTION REPORTS & COLLECTION EFFICIENCY
// ============================================================================

router.get('/recovery/reports/daily-collections', requirePermission('recovery', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const today = todayIsoPKT();
    const fromDate =
      typeof req.query.from === 'string' && DATE_RE.test(req.query.from) ? req.query.from : today;
    const toDate = typeof req.query.to === 'string' && DATE_RE.test(req.query.to) ? req.query.to : today;
    const branchScoped = isBranchScopedRole(tenant);
    const reqBranch = req.query.branchId as string | undefined;
    if (branchScoped && reqBranch && tenant.branchId && reqBranch !== tenant.branchId) {
      throw new HttpError(403, 'Forbidden: Cross-branch collection report denied.');
    }
    const effectiveBranchId = reqBranch || (branchScoped ? tenant.branchId || undefined : undefined);
    const salesmanFilter = req.query.salesmanId as string | undefined;
    const methodFilter = req.query.paymentMethod as string | undefined;

    const report = await withTenantTx(tenant, async (tx) => {
      const isDist = !tenant.isSuperAdmin && tenant.roleCode === 'DISTRIBUTOR';
      const isCust = !tenant.isSuperAdmin && tenant.roleCode === 'CUSTOMER';
      const isSm = !tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN';

      if (isDist && !tenant.distributorId) {
        throw new HttpError(403, 'Forbidden: No distributor account linked to your user.');
      }
      if (isCust && !tenant.customerId) {
        throw new HttpError(403, 'Forbidden: No customer account linked to your user.');
      }
      if (isCust && salesmanFilter) {
        throw new HttpError(403, 'Forbidden: Customers cannot filter collection reports by salesman.');
      }
      const callerSm = isSm ? await resolveAuthenticatedSalesman(tx, tenant) : null;
      if (callerSm && salesmanFilter && salesmanFilter !== callerSm.id) {
        throw new HttpError(403, 'Forbidden: Salesmen can only view their own daily collection report.');
      }

      const [distRows, custRows, smRows, accRows, brRows, allocRows, targetRows] = await Promise.all([
        tx.select().from(distributors).where(eq(distributors.companyId, tenant.companyId)),
        tx.select().from(customers).where(eq(customers.companyId, tenant.companyId)),
        tx
          .select({
            id: salesmen.id,
            distributorId: salesmen.distributorId,
            branchId: salesmen.branchId,
            salesmanCode: salesmen.salesmanCode,
            fullName: employees.fullName,
            monthlyRecoveryTarget: salesmen.monthlyRecoveryTarget,
          })
          .from(salesmen)
          .innerJoin(employees, eq(salesmen.employeeId, employees.id))
          .where(eq(salesmen.companyId, tenant.companyId)),
        tx.select().from(accounts).where(eq(accounts.companyId, tenant.companyId)),
        tx.select().from(branches).where(eq(branches.companyId, tenant.companyId)),
        tx.select().from(receiptAllocations).where(eq(receiptAllocations.companyId, tenant.companyId)),
        tx
          .select()
          .from(recoveryTargets)
          .where(and(eq(recoveryTargets.companyId, tenant.companyId), eq(recoveryTargets.periodMonth, fromDate.slice(0, 7)))),
      ]);

      const ownDistSmIds = isDist
        ? new Set(smRows.filter((s: any) => s.distributorId === tenant.distributorId).map((s: any) => s.id))
        : null;
      const ownDistCustIds = isDist
        ? new Set(custRows.filter((c: any) => c.distributorId === tenant.distributorId).map((c: any) => c.id))
        : null;
      if (isDist && salesmanFilter && !ownDistSmIds!.has(salesmanFilter)) {
        throw new HttpError(403, 'Forbidden: Cannot query collection report for a salesman outside your distributor account.');
      }
      const smAllowedCustIds = callerSm
        ? new Set((await filterCustomersForSalesman(tx, tenant.companyId, callerSm, custRows)).map((c: any) => c.id))
        : null;

      const conds: any[] = [
        eq(receipts.companyId, tenant.companyId),
        gte(receipts.receiptDate, fromDate),
        lte(receipts.receiptDate, toDate),
      ];
      if (effectiveBranchId) conds.push(eq(receipts.branchId, effectiveBranchId));
      if (callerSm) {
        conds.push(eq(receipts.salesmanId, callerSm.id));
      } else if (salesmanFilter) {
        conds.push(eq(receipts.salesmanId, salesmanFilter));
      }
      if (isCust) {
        conds.push(eq(receipts.customerId, tenant.customerId!));
      }
      if (methodFilter && methodFilter !== 'ALL') conds.push(eq(receipts.paymentMethod, methodFilter));

      const rawRecRows = await tx
        .select()
        .from(receipts)
        .where(and(...conds))
        .orderBy(desc(receipts.receiptDate), desc(receipts.createdAt));

      const recRows = rawRecRows.filter((r: any) => {
        if (isCust) return r.customerId === tenant.customerId;
        if (isDist) {
          return (
            r.distributorId === tenant.distributorId ||
            Boolean(r.customerId && ownDistCustIds!.has(r.customerId))
          );
        }
        if (callerSm) {
          if (r.salesmanId !== callerSm.id) return false;
          if (callerSm.distributorId) {
            if (r.distributorId) return r.distributorId === callerSm.distributorId;
            if (r.customerId) return smAllowedCustIds!.has(r.customerId);
            return false;
          }
          if (r.customerId) return smAllowedCustIds!.has(r.customerId);
        }
        return true;
      });

      const distMap = new Map<string, any>(distRows.map((d: any) => [d.id, d]));
      const custMap = new Map<string, any>(custRows.map((c: any) => [c.id, c]));
      const smMap = new Map<string, any>(smRows.map((s: any) => [s.id, s]));
      const accMap = new Map<string, any>(accRows.map((a: any) => [a.id, a]));
      const brMap = new Map<string, any>(brRows.map((b: any) => [b.id, b.name]));
      const allocByRec = new Map<string, number>();
      for (const a of allocRows) {
        allocByRec.set(a.receiptId, (allocByRec.get(a.receiptId) || 0) + 1);
      }

      const byMethod: Record<string, { count: number; amount: number }> = {
        CASH: { count: 0, amount: 0 },
        BANK_TRANSFER: { count: 0, amount: 0 },
        CHEQUE: { count: 0, amount: 0 },
        ONLINE: { count: 0, amount: 0 },
      };
      const bySalesman = new Map<string, { salesmanId: string; salesmanName: string; count: number; amount: number }>();
      const byDate = new Map<string, { date: string; count: number; amount: number }>();

      let totalAmount = 0;
      const items = recRows.map((r: any) => {
        const amt = round2(Number(r.amount || 0));
        totalAmount = round2(totalAmount + amt);
        const methodKey = byMethod[r.paymentMethod] ? r.paymentMethod : 'CASH';
        byMethod[methodKey].count += 1;
        byMethod[methodKey].amount = round2(byMethod[methodKey].amount + amt);

        const sm = r.salesmanId ? smMap.get(r.salesmanId) : null;
        const smKey = sm ? sm.id : 'OFFICE_DIRECT';
        const prevSm = bySalesman.get(smKey) || {
          salesmanId: smKey,
          salesmanName: sm ? `${sm.fullName} (${sm.salesmanCode})` : 'Direct Office / Bank Deposit',
          count: 0,
          amount: 0,
        };
        prevSm.count += 1;
        prevSm.amount = round2(prevSm.amount + amt);
        bySalesman.set(smKey, prevSm);

        const prevDt = byDate.get(r.receiptDate) || { date: r.receiptDate, count: 0, amount: 0 };
        prevDt.count += 1;
        prevDt.amount = round2(prevDt.amount + amt);
        byDate.set(r.receiptDate, prevDt);

        const dist = r.distributorId ? distMap.get(r.distributorId) : null;
        const cust = r.customerId ? custMap.get(r.customerId) : null;
        const acc = accMap.get(r.accountId);

        return {
          id: r.id,
          receiptNumber: r.receiptNumber,
          receiptDate: r.receiptDate,
          partyType: dist ? 'DISTRIBUTOR' : 'CUSTOMER',
          partyCode: dist?.code || cust?.code || '',
          partyName: dist?.businessName || cust?.shopName || 'Party',
          branchName: brMap.get(r.branchId) || 'Branch',
          salesmanName: sm?.fullName || 'Direct',
          depositAccountName: isCust ? 'Payment Account' : acc ? `${acc.accountCode} · ${acc.accountName}` : 'Account',
          paymentMethod: r.paymentMethod,
          referenceNo: r.referenceNo ?? null,
          notes: r.notes ?? null,
          amount: amt,
          allocatedInvoicesCount: allocByRec.get(r.id) || (r.salesInvoiceId ? 1 : 0),
        };
      });

      let monthTargetAmt = 0;
      if (isCust) {
        const custTarget = targetRows.find((t: any) => t.targetScope === 'CUSTOMER' && t.customerId === tenant.customerId);
        monthTargetAmt = custTarget ? Number(custTarget.targetAmount || 0) : 0;
      } else if (isDist) {
        const distTarget = targetRows.find((t: any) => t.targetScope === 'DISTRIBUTOR' && t.distributorId === tenant.distributorId);
        monthTargetAmt = distTarget
          ? Number(distTarget.targetAmount || 0)
          : smRows
              .filter((x: any) => x.distributorId === tenant.distributorId)
              .reduce((s: number, x: any) => s + Number(x.monthlyRecoveryTarget || 0), 0);
      } else if (callerSm) {
        const smTarget = targetRows.find((t: any) => t.targetScope === 'SALESMAN' && t.salesmanId === callerSm.id);
        monthTargetAmt = smTarget
          ? Number(smTarget.targetAmount || 0)
          : Number(smMap.get(callerSm.id)?.monthlyRecoveryTarget || 0);
      } else {
        const compTarget = targetRows.find((t: any) =>
          effectiveBranchId ? t.targetScope === 'BRANCH' && t.branchId === effectiveBranchId : t.targetScope === 'COMPANY'
        );
        const scopedSmRows = effectiveBranchId ? smRows.filter((x: any) => x.branchId === effectiveBranchId) : smRows;
        monthTargetAmt = compTarget
          ? Number(compTarget.targetAmount || 0)
          : scopedSmRows.reduce((s: number, x: any) => s + Number(x.monthlyRecoveryTarget || 0), 0);
      }
      const daysSpan = Math.max(1, Math.round((new Date(`${toDate}T00:00:00Z`).getTime() - new Date(`${fromDate}T00:00:00Z`).getTime()) / 86_400_000) + 1);
      const proratedTarget = round2((monthTargetAmt / daysInMonth(fromDate.slice(0, 7))) * daysSpan);
      const efficiencyPct = proratedTarget > 0 ? round2((totalAmount / proratedTarget) * 100) : 0;

      return {
        fromDate,
        toDate,
        totalReceiptsCount: items.length,
        totalCollectedAmount: totalAmount,
        proratedTargetAmount: proratedTarget,
        collectionEfficiencyPct: efficiencyPct,
        byMethod,
        bySalesman: Array.from(bySalesman.values()),
        byDate: Array.from(byDate.values()).sort((a, b) => a.date.localeCompare(b.date)),
        items,
      };
    });

    res.json(report);
  } catch (error) {
    sendRouteError(res, error, 'Failed to generate daily collection report.');
  }
});

export default router;
