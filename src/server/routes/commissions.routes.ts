import { Router } from 'express';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import {
  accounts,
  branches,
  commissionLineItems,
  commissionPolicies,
  commissionRules,
  commissionRuns,
  commissionStatements,
  employees,
  incentiveSlabs,
  productBrands,
  products,
  salesmen,
  territories,
  users,
} from '../../db/schema.ts';
import { AuthRequest, requirePermission, writeAuditLog } from '../../middleware/auth.ts';
import {
  calculateMonthlyCommissions,
  createHistoricalRuleVersion,
  createHistoricalSlabVersion,
  executePayrollRunWithCommissions,
  getOrCreateCommissionPolicy,
} from '../services/commission.service.ts';
import {
  assertBranchAccess,
  assertCompanyRecord,
  canViewInternalCosts,
  HttpError,
  isBranchScopedRole,
  resolveAuthenticatedSalesman,
  sanitizeProductForTenant,
  sendRouteError,
  withTenantTx,
} from '../services/tenant-guard.ts';

const router = Router();
const MONTH_RE = /^\d{4}-\d{2}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

async function resolveSelfSalesmanId(tx: any, companyId: string, userId: string): Promise<string | null> {
  const rows = await tx
    .select({ salesmanId: salesmen.id })
    .from(salesmen)
    .innerJoin(employees, eq(salesmen.employeeId, employees.id))
    .where(and(eq(salesmen.companyId, companyId), eq(employees.userId, userId)))
    .limit(1);
  return rows[0]?.salesmanId ?? null;
}

// 1. Overview (policy, rules + historical versions, slabs, runs, statements, ranking, lookups)
router.get('/commissions/overview', requirePermission('commissions', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const cid = tenant.companyId;
    const periodMonth =
      typeof req.query.periodMonth === 'string' && MONTH_RE.test(req.query.periodMonth)
        ? req.query.periodMonth
        : new Date().toISOString().slice(0, 7);
    const branchScoped = isBranchScopedRole(tenant);
    const requestedBranchId = typeof req.query.branchId === 'string' && req.query.branchId ? req.query.branchId : undefined;
    if (branchScoped && requestedBranchId && tenant.branchId && requestedBranchId !== tenant.branchId) {
      throw new HttpError(403, 'Forbidden: Cross-branch commission access denied.');
    }
    const effectiveBranchId = requestedBranchId || (branchScoped ? tenant.branchId || undefined : undefined);

    const payload = await withTenantTx(tenant, async (tx) => {
      const policy = await getOrCreateCommissionPolicy(tx, cid);
      const isSalesmanRole = !tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN';
      const selfSalesman = isSalesmanRole ? await resolveAuthenticatedSalesman(tx, tenant) : null;
      const selfSalesmanId = selfSalesman?.id ?? null;

      const branchRows = await tx.select().from(branches).where(eq(branches.companyId, cid));
      const territoryRows = await tx.select().from(territories).where(eq(territories.companyId, cid));
      const brandRows = await tx.select().from(productBrands).where(eq(productBrands.companyId, cid));
      const productRows = await tx
        .select({ id: products.id, sku: products.sku, name: products.name, brandId: products.brandId })
        .from(products)
        .where(eq(products.companyId, cid));

      const smRows = await tx
        .select({
          id: salesmen.id,
          salesmanCode: salesmen.salesmanCode,
          branchId: salesmen.branchId,
          employeeId: salesmen.employeeId,
          territoryId: salesmen.territoryId,
          monthlySalesTarget: salesmen.monthlySalesTarget,
          monthlyRecoveryTarget: salesmen.monthlyRecoveryTarget,
          commissionRate: salesmen.commissionRate,
          status: salesmen.status,
          fullName: employees.fullName,
          empCode: employees.empCode,
        })
        .from(salesmen)
        .innerJoin(employees, eq(salesmen.employeeId, employees.id))
        .where(eq(salesmen.companyId, cid));

      const ruleRows = await tx
        .select()
        .from(commissionRules)
        .where(eq(commissionRules.companyId, cid))
        .orderBy(desc(commissionRules.isActive), asc(commissionRules.ruleCode), desc(commissionRules.versionNo));

      const slabRows = await tx
        .select()
        .from(incentiveSlabs)
        .where(eq(incentiveSlabs.companyId, cid))
        .orderBy(desc(incentiveSlabs.isActive), asc(incentiveSlabs.incentiveType), asc(incentiveSlabs.minAchievementPct));

      const runRowsAll = await tx
        .select()
        .from(commissionRuns)
        .where(eq(commissionRuns.companyId, cid))
        .orderBy(desc(commissionRuns.periodMonth), desc(commissionRuns.createdAt));

      const stmtRowsAll = await tx
        .select()
        .from(commissionStatements)
        .where(eq(commissionStatements.companyId, cid))
        .orderBy(desc(commissionStatements.periodMonth), asc(commissionStatements.performanceRank));

      const accountRows = await tx
        .select()
        .from(accounts)
        .where(and(eq(accounts.companyId, cid), eq(accounts.isPostable, true)));

      const userRows = await tx.select({ id: users.id, fullName: users.fullName }).from(users);

      const branchMap = new Map<string, any>(branchRows.map((b: any) => [b.id, b.name]));
      const territoryMap = new Map<string, any>(territoryRows.map((t: any) => [t.id, t.name]));
      const brandMap = new Map<string, any>(brandRows.map((b: any) => [b.id, b.name]));
      const productMap = new Map<string, any>(productRows.map((p: any) => [p.id, `${p.sku} — ${p.name}`]));
      const smMap = new Map<string, any>(smRows.map((s: any) => [s.id, s]));
      const userMap = new Map<string, any>(userRows.map((u: any) => [u.id, u.fullName]));

      const enrichedRules = ruleRows.map((r: any) => ({
        ...r,
        branchName: r.branchId ? branchMap.get(r.branchId) || null : 'All Branches',
        territoryName: r.territoryId ? territoryMap.get(r.territoryId) || null : null,
        brandName: r.brandId ? brandMap.get(r.brandId) || null : null,
        productName: r.productId ? productMap.get(r.productId) || null : null,
        salesmanName: r.salesmanId ? smMap.get(r.salesmanId)?.fullName || null : null,
      }));

      const enrichedSlabs = slabRows.map((s: any) => ({
        ...s,
        branchName: s.branchId ? branchMap.get(s.branchId) || null : 'All Branches',
        territoryName: s.territoryId ? territoryMap.get(s.territoryId) || null : null,
        brandName: s.brandId ? brandMap.get(s.brandId) || null : null,
      }));

      let scopedRuns = effectiveBranchId
        ? runRowsAll.filter((r: any) => !r.branchId || r.branchId === effectiveBranchId)
        : runRowsAll;

      let scopedStatements = stmtRowsAll.filter((st: any) => {
        if (effectiveBranchId && st.branchId !== effectiveBranchId) return false;
        if (isSalesmanRole && st.salesmanId !== selfSalesmanId) return false;
        return true;
      });

      const enrichedStatements = scopedStatements.map((st: any) => {
        const sm = smMap.get(st.salesmanId);
        return {
          ...st,
          salesmanCode: sm?.salesmanCode || '—',
          salesmanName: sm?.fullName || 'Salesman',
          empCode: sm?.empCode || '—',
          branchName: branchMap.get(st.branchId) || '—',
          territoryName: st.territoryId ? territoryMap.get(st.territoryId) || '—' : 'All Territories',
          approvedByName: st.approvedBy ? userMap.get(st.approvedBy) || null : null,
        };
      });

      // Ranking leaderboard for requested periodMonth (exclude REJECTED statements)
      const rankingSource = stmtRowsAll.filter((st: any) => {
        if (st.periodMonth !== periodMonth) return false;
        if (st.status === 'REJECTED') return false;
        if (effectiveBranchId && st.branchId !== effectiveBranchId) return false;
        return true;
      });

      const ranking = rankingSource
        .sort((a: any, b: any) => a.performanceRank - b.performanceRank)
        .map((st: any) => {
          const sm = smMap.get(st.salesmanId);
          return {
            statementId: isSalesmanRole && st.salesmanId !== selfSalesmanId ? null : st.id,
            salesmanId: st.salesmanId,
            salesmanCode: sm?.salesmanCode || '—',
            salesmanName: sm?.fullName || 'Salesman',
            branchName: branchMap.get(st.branchId) || '—',
            territoryName: st.territoryId ? territoryMap.get(st.territoryId) || '—' : '—',
            netEligibleSales: Number(st.netEligibleSales),
            salesAchievementPct: Number(st.salesAchievementPct),
            recoveredAmount: Number(st.recoveredAmount),
            recoveryAchievementPct: Number(st.recoveryAchievementPct),
            totalCommissionPayable: isSalesmanRole && st.salesmanId !== selfSalesmanId ? null : Number(st.totalCommissionPayable),
            performanceScore: Number(st.performanceScore),
            performanceRank: st.performanceRank,
            status: st.status,
            isSelf: isSalesmanRole ? st.salesmanId === selfSalesmanId : false,
          };
        });

      const enrichedRuns = scopedRuns.map((r: any) => ({
        ...r,
        branchName: r.branchId ? branchMap.get(r.branchId) || '—' : 'All Branches',
        calculatedByName: r.calculatedBy ? userMap.get(r.calculatedBy) || null : null,
        approvedByName: r.approvedBy ? userMap.get(r.approvedBy) || null : null,
      }));

      if (isSalesmanRole) {
        const myRunIds = new Set(enrichedStatements.map((s: any) => s.commissionRunId));
        scopedRuns = enrichedRuns.filter((r: any) => myRunIds.has(r.id));
      } else {
        scopedRuns = enrichedRuns;
      }

      const periodStmts = enrichedStatements.filter((s: any) => s.periodMonth === periodMonth && s.status !== 'REJECTED');
      const kpis = {
        periodMonth,
        totalPayable: periodStmts.reduce((sum: number, s: any) => sum + Number(s.totalCommissionPayable || 0), 0),
        approvedPayable: periodStmts
          .filter((s: any) => s.status === 'APPROVED' || s.status === 'POSTED_TO_PAYROLL')
          .reduce((sum: number, s: any) => sum + Number(s.totalCommissionPayable || 0), 0),
        pendingApprovalCount: periodStmts.filter((s: any) => s.status === 'CALCULATED' || s.status === 'PENDING_APPROVAL').length,
        postedToPayrollCount: periodStmts.filter((s: any) => s.status === 'POSTED_TO_PAYROLL').length,
        activeRulesCount: enrichedRules.filter((r: any) => r.isActive).length,
        activeSlabsCount: enrichedSlabs.filter((s: any) => s.isActive).length,
      };

      return {
        policy,
        kpis,
        rules: enrichedRules,
        slabs: enrichedSlabs,
        runs: scopedRuns,
        statements: enrichedStatements,
        ranking,
        lookups: {
          branches:
            isSalesmanRole && (selfSalesman?.branchId || tenant.branchId)
              ? branchRows.filter((b: any) => b.id === (selfSalesman?.branchId || tenant.branchId))
              : effectiveBranchId
              ? branchRows.filter((b: any) => b.id === effectiveBranchId)
              : branchRows,
          territories:
            isSalesmanRole && selfSalesman?.territoryId
              ? territoryRows.filter((t: any) => t.id === selfSalesman.territoryId)
              : territoryRows,
          brands: brandRows,
          products: productRows.map((p: any) => sanitizeProductForTenant(tenant, p)),
          salesmen: isSalesmanRole
            ? smRows.filter((s: any) => s.id === selfSalesmanId)
            : effectiveBranchId
            ? smRows.filter((s: any) => s.branchId === effectiveBranchId)
            : smRows,
          cashBankAccounts: canViewInternalCosts(tenant)
            ? accountRows.filter((a: any) => a.subType === 'CASH' || a.subType === 'BANK')
            : [],
        },
        isSalesmanSelfView: isSalesmanRole,
      };
    });

    res.json(payload);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load commissions & incentives overview.');
  }
});

// 2. Update Company Commission Policy
router.put('/commissions/policy', requirePermission('commissions', 'edit'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      eligibleBasis: z.enum(['POSTED_SALES', 'COLLECTED_AMOUNTS', 'HYBRID']),
      taxBasis: z.enum(['NET_OF_TAX', 'GROSS_TOTAL']),
      deductReturns: z.boolean(),
      deductCreditNotes: z.boolean(),
      excludeFreeItems: z.boolean(),
      requireManagementApproval: z.boolean(),
      applyDefaultSalesmanRateFallback: z.boolean(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const updated = await withTenantTx(tenant, async (tx) => {
      const existing = await getOrCreateCommissionPolicy(tx, tenant.companyId);
      const [row] = await tx
        .update(commissionPolicies)
        .set({
          eligibleBasis: d.eligibleBasis,
          taxBasis: d.taxBasis,
          deductReturns: d.deductReturns,
          deductCreditNotes: d.deductCreditNotes,
          excludeFreeItems: d.excludeFreeItems,
          requireManagementApproval: d.requireManagementApproval,
          applyDefaultSalesmanRateFallback: d.applyDefaultSalesmanRateFallback,
          updatedBy: tenant.userId,
          updatedAt: new Date(),
        })
        .where(eq(commissionPolicies.id, existing.id))
        .returning();
      return row;
    });

    await writeAuditLog({
      tenant,
      entityType: 'COMMISSION_POLICY',
      entityId: updated.id,
      action: 'UPDATE',
      newValues: updated,
    });
    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Failed to update commission policy.');
  }
});

// 3. Commission Rules CRUD (with immutable historical versioning)
router.post('/commissions/rules', requirePermission('commissions', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      ruleCode: z.string().min(2).max(40),
      ruleName: z.string().min(2).max(120),
      ruleScope: z.enum(['GLOBAL', 'TERRITORY', 'BRAND', 'PRODUCT', 'SALESMAN']),
      calcBasis: z.enum(['SALES', 'COLLECTION', 'RECOVERY']).default('SALES'),
      commissionMode: z.enum(['PERCENTAGE', 'FIXED_PER_INVOICE', 'FIXED_PER_UNIT', 'FIXED_MONTHLY']).default('PERCENTAGE'),
      ratePercent: z.coerce.number().min(0).max(100).default(0),
      fixedAmount: z.coerce.number().min(0).default(0),
      branchId: z.string().uuid().optional().nullable(),
      territoryId: z.string().uuid().optional().nullable(),
      brandId: z.string().uuid().optional().nullable(),
      productId: z.string().uuid().optional().nullable(),
      salesmanId: z.string().uuid().optional().nullable(),
      priority: z.coerce.number().int().min(1).max(1000).default(100),
      effectiveFrom: z.string().regex(DATE_RE, 'Effective From must be YYYY-MM-DD'),
      effectiveTo: z.string().regex(DATE_RE).optional().nullable(),
      notes: z.string().optional().nullable(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    if (d.branchId) assertBranchAccess(tenant, d.branchId, 'commission rule');
    if (d.ruleScope === 'TERRITORY' && !d.territoryId) {
      throw new HttpError(400, 'Territory is required for TERRITORY scope rules.');
    }
    if (d.ruleScope === 'BRAND' && !d.brandId) {
      throw new HttpError(400, 'Brand is required for BRAND scope rules.');
    }
    if (d.ruleScope === 'PRODUCT' && !d.productId) {
      throw new HttpError(400, 'Product is required for PRODUCT scope rules.');
    }
    if (d.ruleScope === 'SALESMAN' && !d.salesmanId) {
      throw new HttpError(400, 'Salesman is required for SALESMAN scope rules.');
    }
    if (d.commissionMode === 'PERCENTAGE' && d.ratePercent <= 0) {
      throw new HttpError(400, 'Rate percentage must be greater than 0 for PERCENTAGE mode.');
    }
    if (d.commissionMode !== 'PERCENTAGE' && d.fixedAmount <= 0) {
      throw new HttpError(400, 'Fixed commission amount must be greater than 0 for fixed modes.');
    }

    const created = await withTenantTx(tenant, async (tx) => {
      if (d.branchId) await assertCompanyRecord(tx, branches, d.branchId, tenant.companyId, 'Branch');
      if (d.territoryId) await assertCompanyRecord(tx, territories, d.territoryId, tenant.companyId, 'Territory');
      if (d.brandId) await assertCompanyRecord(tx, productBrands, d.brandId, tenant.companyId, 'Product brand');
      if (d.productId) await assertCompanyRecord(tx, products, d.productId, tenant.companyId, 'Product');
      if (d.salesmanId) await assertCompanyRecord(tx, salesmen, d.salesmanId, tenant.companyId, 'Salesman');

      const [row] = await tx
        .insert(commissionRules)
        .values({
          companyId: tenant.companyId,
          branchId: d.branchId ?? (isBranchScopedRole(tenant) ? tenant.branchId : null),
          ruleCode: d.ruleCode.trim().toUpperCase(),
          ruleName: d.ruleName.trim(),
          versionNo: 1,
          ruleScope: d.ruleScope,
          calcBasis: d.calcBasis,
          commissionMode: d.commissionMode,
          ratePercent: d.ratePercent.toFixed(4),
          fixedAmount: d.fixedAmount.toFixed(2),
          territoryId: d.territoryId ?? null,
          brandId: d.brandId ?? null,
          productId: d.productId ?? null,
          salesmanId: d.salesmanId ?? null,
          priority: d.priority,
          effectiveFrom: d.effectiveFrom,
          effectiveTo: d.effectiveTo ?? null,
          isActive: true,
          notes: d.notes ?? null,
          createdBy: tenant.userId,
        })
        .returning();
      return row;
    });

    await writeAuditLog({
      tenant,
      entityType: 'COMMISSION_RULE',
      entityId: created.id,
      action: 'CREATE',
      newValues: created,
    });
    res.status(201).json(created);
  } catch (error) {
    sendRouteError(res, error, 'Failed to create commission rule.');
  }
});

router.put('/commissions/rules/:id', requirePermission('commissions', 'edit'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      ruleName: z.string().min(2).max(120).optional(),
      ruleScope: z.enum(['GLOBAL', 'TERRITORY', 'BRAND', 'PRODUCT', 'SALESMAN']).optional(),
      calcBasis: z.enum(['SALES', 'COLLECTION', 'RECOVERY']).optional(),
      commissionMode: z.enum(['PERCENTAGE', 'FIXED_PER_INVOICE', 'FIXED_PER_UNIT', 'FIXED_MONTHLY']).optional(),
      ratePercent: z.coerce.number().min(0).max(100).optional(),
      fixedAmount: z.coerce.number().min(0).optional(),
      priority: z.coerce.number().int().min(1).max(1000).optional(),
      effectiveFrom: z.string().regex(DATE_RE, 'Effective From date (YYYY-MM-DD) is required for versioned update'),
      effectiveTo: z.string().regex(DATE_RE).optional().nullable(),
      notes: z.string().optional().nullable(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const result = await withTenantTx(tenant, async (tx) => {
      const existing = await assertCompanyRecord<any>(tx, commissionRules, req.params.id, tenant.companyId, 'Commission rule');
      if (existing.branchId) assertBranchAccess(tenant, existing.branchId, 'commission rule');
      return await createHistoricalRuleVersion(tx, {
        companyId: tenant.companyId,
        existingRuleId: existing.id,
        patch: d,
        userId: tenant.userId,
      });
    });

    await writeAuditLog({
      tenant,
      entityType: 'COMMISSION_RULE',
      entityId: result.newRule.id,
      action: 'CREATE_VERSION',
      oldValues: result.previousRule,
      newValues: result.newRule,
    });
    res.json(result.newRule);
  } catch (error) {
    sendRouteError(res, error, 'Failed to version commission rule.');
  }
});

router.post('/commissions/rules/:id/deactivate', requirePermission('commissions', 'edit'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const effectiveTo =
      typeof req.body?.effectiveTo === 'string' && DATE_RE.test(req.body.effectiveTo)
        ? req.body.effectiveTo
        : new Date().toISOString().slice(0, 10);

    const updated = await withTenantTx(tenant, async (tx) => {
      const existing = await assertCompanyRecord<any>(tx, commissionRules, req.params.id, tenant.companyId, 'Commission rule');
      if (existing.branchId) assertBranchAccess(tenant, existing.branchId, 'commission rule');
      const [row] = await tx
        .update(commissionRules)
        .set({ isActive: false, effectiveTo, updatedAt: new Date() })
        .where(eq(commissionRules.id, existing.id))
        .returning();
      return row;
    });
    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Failed to deactivate commission rule.');
  }
});

// 4. Incentive Achievement Slabs CRUD (versioned)
router.post('/commissions/slabs', requirePermission('commissions', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      planCode: z.string().min(2).max(40),
      planName: z.string().min(2).max(120),
      incentiveType: z.enum(['SALES_TARGET', 'RECOVERY_TARGET', 'COLLECTION_BASED']),
      branchId: z.string().uuid().optional().nullable(),
      territoryId: z.string().uuid().optional().nullable(),
      minAchievementPct: z.coerce.number().min(0).max(1000),
      maxAchievementPct: z.coerce.number().min(0).max(1000).optional().nullable(),
      rewardMode: z.enum(['FIXED_BONUS', 'PERCENT_OF_ACHIEVED', 'PERCENT_OF_SURPLUS']),
      rewardValue: z.coerce.number().positive(),
      effectiveFrom: z.string().regex(DATE_RE),
      effectiveTo: z.string().regex(DATE_RE).optional().nullable(),
      notes: z.string().optional().nullable(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    if (d.branchId) assertBranchAccess(tenant, d.branchId, 'incentive slab');
    if (d.maxAchievementPct !== null && d.maxAchievementPct !== undefined && d.maxAchievementPct < d.minAchievementPct) {
      throw new HttpError(400, 'Max achievement % cannot be lower than min achievement %.');
    }

    const created = await withTenantTx(tenant, async (tx) => {
      if (d.branchId) await assertCompanyRecord(tx, branches, d.branchId, tenant.companyId, 'Branch');
      if (d.territoryId) await assertCompanyRecord(tx, territories, d.territoryId, tenant.companyId, 'Territory');

      const [row] = await tx
        .insert(incentiveSlabs)
        .values({
          companyId: tenant.companyId,
          branchId: d.branchId ?? (isBranchScopedRole(tenant) ? tenant.branchId : null),
          planCode: d.planCode.trim().toUpperCase(),
          planName: d.planName.trim(),
          versionNo: 1,
          incentiveType: d.incentiveType,
          territoryId: d.territoryId ?? null,
          minAchievementPct: d.minAchievementPct.toFixed(2),
          maxAchievementPct: d.maxAchievementPct !== undefined && d.maxAchievementPct !== null ? d.maxAchievementPct.toFixed(2) : null,
          rewardMode: d.rewardMode,
          rewardValue: d.rewardValue.toFixed(4),
          effectiveFrom: d.effectiveFrom,
          effectiveTo: d.effectiveTo ?? null,
          isActive: true,
          notes: d.notes ?? null,
          createdBy: tenant.userId,
        })
        .returning();
      return row;
    });

    res.status(201).json(created);
  } catch (error) {
    sendRouteError(res, error, 'Failed to create incentive slab.');
  }
});

router.put('/commissions/slabs/:id', requirePermission('commissions', 'edit'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      planName: z.string().min(2).max(120).optional(),
      incentiveType: z.enum(['SALES_TARGET', 'RECOVERY_TARGET', 'COLLECTION_BASED']).optional(),
      minAchievementPct: z.coerce.number().min(0).max(1000).optional(),
      maxAchievementPct: z.coerce.number().min(0).max(1000).optional().nullable(),
      rewardMode: z.enum(['FIXED_BONUS', 'PERCENT_OF_ACHIEVED', 'PERCENT_OF_SURPLUS']).optional(),
      rewardValue: z.coerce.number().positive().optional(),
      effectiveFrom: z.string().regex(DATE_RE),
      effectiveTo: z.string().regex(DATE_RE).optional().nullable(),
      notes: z.string().optional().nullable(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const result = await withTenantTx(tenant, async (tx) => {
      const existing = await assertCompanyRecord<any>(tx, incentiveSlabs, req.params.id, tenant.companyId, 'Incentive slab');
      if (existing.branchId) assertBranchAccess(tenant, existing.branchId, 'incentive slab');
      return await createHistoricalSlabVersion(tx, {
        companyId: tenant.companyId,
        existingSlabId: existing.id,
        patch: parsed.data,
        userId: tenant.userId,
      });
    });

    res.json(result.newSlab);
  } catch (error) {
    sendRouteError(res, error, 'Failed to update incentive slab.');
  }
});

// 5. Calculate Monthly Commissions & Incentives (Duplicate-safe & Idempotent)
router.post('/commissions/calculate', requirePermission('commissions', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      periodMonth: z.string().regex(MONTH_RE, 'Period must be YYYY-MM'),
      branchId: z.string().uuid().optional().nullable(),
      salesmanIds: z.array(z.string().uuid()).optional(),
      autoSubmitForApproval: z.boolean().default(true),
      notes: z.string().optional(),
      idempotencyKey: z.string().min(6).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const effectiveBranchId = d.branchId ?? (isBranchScopedRole(tenant) ? tenant.branchId : null);
    if (effectiveBranchId) assertBranchAccess(tenant, effectiveBranchId, 'commission calculation');

    const result = await withTenantTx(tenant, async (tx) => {
      return await calculateMonthlyCommissions(tx, {
        companyId: tenant.companyId,
        periodMonth: d.periodMonth,
        branchId: effectiveBranchId,
        salesmanIds: d.salesmanIds,
        autoSubmitForApproval: d.autoSubmitForApproval,
        notes: d.notes,
        idempotencyKey: d.idempotencyKey,
        userId: tenant.userId,
      });
    });

    if (!result.deduplicated) {
      await writeAuditLog({
        tenant,
        entityType: 'COMMISSION_RUN',
        entityId: result.run.id,
        action: 'CALCULATE',
        newValues: result.run,
      });
    }

    res.status(result.deduplicated ? 200 : 201).json(result);
  } catch (error) {
    sendRouteError(res, error, 'Failed to calculate monthly commissions.');
  }
});

// 6. Run & Statement Management Approval Workflow
router.post('/commissions/runs/:id/submit', requirePermission('commissions', 'edit'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const updated = await withTenantTx(tenant, async (tx) => {
      const [run] = await tx
        .select()
        .from(commissionRuns)
        .where(and(eq(commissionRuns.id, req.params.id), eq(commissionRuns.companyId, tenant.companyId)))
        .for('update');
      if (!run) throw new HttpError(404, 'Commission run not found.');
      if (run.branchId) assertBranchAccess(tenant, run.branchId, 'commission run');
      if (run.status !== 'CALCULATED') {
        throw new HttpError(409, `Run cannot be submitted from status ${run.status}.`);
      }

      const [r] = await tx
        .update(commissionRuns)
        .set({ status: 'PENDING_APPROVAL', submittedBy: tenant.userId, submittedAt: new Date(), updatedAt: new Date() })
        .where(eq(commissionRuns.id, run.id))
        .returning();

      await tx
        .update(commissionStatements)
        .set({ status: 'PENDING_APPROVAL', updatedAt: new Date() })
        .where(and(eq(commissionStatements.commissionRunId, run.id), eq(commissionStatements.status, 'CALCULATED')));
      return r;
    });
    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Failed to submit commission run.');
  }
});

router.post('/commissions/runs/:id/approve', requirePermission('commissions', 'approve'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const approved = await withTenantTx(tenant, async (tx) => {
      const [run] = await tx
        .select()
        .from(commissionRuns)
        .where(and(eq(commissionRuns.id, req.params.id), eq(commissionRuns.companyId, tenant.companyId)))
        .for('update');
      if (!run) throw new HttpError(404, 'Commission run not found.');
      if (run.branchId) assertBranchAccess(tenant, run.branchId, 'commission run');
      if (!['CALCULATED', 'PENDING_APPROVAL'].includes(run.status)) {
        throw new HttpError(409, `Commission run cannot be approved from status ${run.status}.`);
      }

      const [r] = await tx
        .update(commissionRuns)
        .set({
          status: 'APPROVED',
          approvedBy: tenant.userId,
          approvedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(commissionRuns.id, run.id))
        .returning();

      await tx
        .update(commissionStatements)
        .set({
          status: 'APPROVED',
          approvedBy: tenant.userId,
          approvedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(commissionStatements.commissionRunId, run.id),
            inArray(commissionStatements.status, ['CALCULATED', 'PENDING_APPROVAL'])
          )
        );

      return r;
    });

    await writeAuditLog({
      tenant,
      entityType: 'COMMISSION_RUN',
      entityId: approved.id,
      action: 'APPROVE',
      newValues: approved,
    });
    res.json(approved);
  } catch (error) {
    sendRouteError(res, error, 'Failed to approve commission run.');
  }
});

router.post('/commissions/runs/:id/reject', requirePermission('commissions', 'reject'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const reason = typeof req.body?.reason === 'string' && req.body.reason.trim() ? req.body.reason.trim() : 'Rejected by management';

    const rejected = await withTenantTx(tenant, async (tx) => {
      const [run] = await tx
        .select()
        .from(commissionRuns)
        .where(and(eq(commissionRuns.id, req.params.id), eq(commissionRuns.companyId, tenant.companyId)))
        .for('update');
      if (!run) throw new HttpError(404, 'Commission run not found.');
      if (run.branchId) assertBranchAccess(tenant, run.branchId, 'commission run');
      if (run.status === 'POSTED_TO_PAYROLL') {
        throw new HttpError(409, 'Cannot reject a commission run already posted to payroll.');
      }
      if (run.status === 'REJECTED') {
        throw new HttpError(409, 'Commission run is already rejected.');
      }

      const [r] = await tx
        .update(commissionRuns)
        .set({
          status: 'REJECTED',
          rejectedBy: tenant.userId,
          rejectedAt: new Date(),
          rejectionReason: reason,
          updatedAt: new Date(),
        })
        .where(eq(commissionRuns.id, run.id))
        .returning();

      // Clear activePeriodKey so recalculation is permitted after rejection
      await tx
        .update(commissionStatements)
        .set({
          status: 'REJECTED',
          activePeriodKey: null,
          rejectedReason: reason,
          updatedAt: new Date(),
        })
        .where(eq(commissionStatements.commissionRunId, run.id));

      return r;
    });

    await writeAuditLog({
      tenant,
      entityType: 'COMMISSION_RUN',
      entityId: rejected.id,
      action: 'REJECT',
      newValues: rejected,
    });
    res.json(rejected);
  } catch (error) {
    sendRouteError(res, error, 'Failed to reject commission run.');
  }
});

router.post('/commissions/statements/:id/approve', requirePermission('commissions', 'approve'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const updated = await withTenantTx(tenant, async (tx) => {
      const [stmt] = await tx
        .select()
        .from(commissionStatements)
        .where(and(eq(commissionStatements.id, req.params.id), eq(commissionStatements.companyId, tenant.companyId)))
        .for('update');
      if (!stmt) throw new HttpError(404, 'Commission statement not found.');
      assertBranchAccess(tenant, stmt.branchId, 'commission statement');
      if (!['CALCULATED', 'PENDING_APPROVAL'].includes(stmt.status)) {
        throw new HttpError(409, `Statement cannot be approved from status ${stmt.status}.`);
      }

      const [row] = await tx
        .update(commissionStatements)
        .set({ status: 'APPROVED', approvedBy: tenant.userId, approvedAt: new Date(), updatedAt: new Date() })
        .where(eq(commissionStatements.id, stmt.id))
        .returning();

      const siblings = await tx
        .select()
        .from(commissionStatements)
        .where(eq(commissionStatements.commissionRunId, stmt.commissionRunId));
      const allApproved = siblings.every((s: any) => s.status === 'APPROVED' || s.status === 'POSTED_TO_PAYROLL' || s.status === 'REJECTED');
      if (allApproved) {
        await tx
          .update(commissionRuns)
          .set({ status: 'APPROVED', approvedBy: tenant.userId, approvedAt: new Date(), updatedAt: new Date() })
          .where(eq(commissionRuns.id, stmt.commissionRunId));
      }
      return row;
    });
    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Failed to approve commission statement.');
  }
});

router.post('/commissions/statements/:id/reject', requirePermission('commissions', 'reject'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const reason = typeof req.body?.reason === 'string' && req.body.reason.trim() ? req.body.reason.trim() : 'Rejected by management';

    const updated = await withTenantTx(tenant, async (tx) => {
      const [stmt] = await tx
        .select()
        .from(commissionStatements)
        .where(and(eq(commissionStatements.id, req.params.id), eq(commissionStatements.companyId, tenant.companyId)))
        .for('update');
      if (!stmt) throw new HttpError(404, 'Commission statement not found.');
      assertBranchAccess(tenant, stmt.branchId, 'commission statement');
      if (stmt.status === 'POSTED_TO_PAYROLL') {
        throw new HttpError(409, 'Cannot reject a statement already posted to payroll.');
      }

      const [row] = await tx
        .update(commissionStatements)
        .set({
          status: 'REJECTED',
          activePeriodKey: null,
          rejectedReason: reason,
          updatedAt: new Date(),
        })
        .where(eq(commissionStatements.id, stmt.id))
        .returning();

      const siblings = await tx
        .select()
        .from(commissionStatements)
        .where(eq(commissionStatements.commissionRunId, stmt.commissionRunId));
      if (siblings.every((s: any) => s.status === 'REJECTED')) {
        await tx
          .update(commissionRuns)
          .set({ status: 'REJECTED', rejectedBy: tenant.userId, rejectedAt: new Date(), rejectionReason: reason, updatedAt: new Date() })
          .where(eq(commissionRuns.id, stmt.commissionRunId));
      }
      return row;
    });
    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Failed to reject commission statement.');
  }
});

// 7. Post Approved Commission Run to HR Payroll & General Ledger
router.post('/commissions/runs/:id/post-to-payroll', requirePermission('commissions', 'approve'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      paidFromAccountId: z.string().uuid(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const result = await withTenantTx(tenant, async (tx) => {
      await assertCompanyRecord(tx, accounts, parsed.data.paidFromAccountId, tenant.companyId, 'Disbursement account');
      const run = await assertCompanyRecord<any>(tx, commissionRuns, req.params.id, tenant.companyId, 'Commission run');
      if (run.branchId) assertBranchAccess(tenant, run.branchId, 'commission run');

      return await executePayrollRunWithCommissions(tx, {
        companyId: tenant.companyId,
        branchId: run.branchId ?? tenant.branchId ?? null,
        periodMonth: run.periodMonth,
        paidFromAccountId: parsed.data.paidFromAccountId,
        userId: tenant.userId,
        commissionRunId: run.id,
      });
    });

    await writeAuditLog({
      tenant,
      entityType: 'COMMISSION_PAYROLL_POST',
      entityId: req.params.id,
      action: 'POST_TO_PAYROLL',
      newValues: result,
    });
    res.json(result);
  } catch (error) {
    sendRouteError(res, error, 'Failed to post commissions to payroll.');
  }
});

// 8. Detailed Printable Salesman Incentive Statement
router.get('/commissions/statements/:id', requirePermission('commissions', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const detail = await withTenantTx(tenant, async (tx) => {
      const stmt = await assertCompanyRecord<any>(tx, commissionStatements, req.params.id, tenant.companyId, 'Commission statement');
      assertBranchAccess(tenant, stmt.branchId, 'commission statement');

      if (!tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN') {
        const selfSmId = await resolveSelfSalesmanId(tx, tenant.companyId, tenant.userId);
        if (!selfSmId || stmt.salesmanId !== selfSmId) {
          throw new HttpError(403, 'Forbidden: Salesmen may only view their own commission statements.');
        }
      }

      const [run] = await tx.select().from(commissionRuns).where(eq(commissionRuns.id, stmt.commissionRunId));
      const [sm] = await tx
        .select({
          id: salesmen.id,
          salesmanCode: salesmen.salesmanCode,
          fullName: employees.fullName,
          empCode: employees.empCode,
          designation: employees.designation,
          phone: employees.phone,
        })
        .from(salesmen)
        .innerJoin(employees, eq(salesmen.employeeId, employees.id))
        .where(eq(salesmen.id, stmt.salesmanId));

      const [branch] = await tx.select().from(branches).where(eq(branches.id, stmt.branchId));
      const territory = stmt.territoryId
        ? (await tx.select().from(territories).where(eq(territories.id, stmt.territoryId)))[0]
        : null;

      const lines = await tx
        .select()
        .from(commissionLineItems)
        .where(eq(commissionLineItems.statementId, stmt.id))
        .orderBy(asc(commissionLineItems.sourceDate), asc(commissionLineItems.sourceType));

      return {
        statement: stmt,
        run,
        salesman: sm,
        branchName: branch?.name || '—',
        territoryName: territory?.name || 'All Territories',
        lines,
      };
    });

    res.json(detail);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load salesman incentive statement.');
  }
});

// 9. Performance Ranking Leaderboard endpoint
router.get('/commissions/ranking', requirePermission('commissions', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const periodMonth =
      typeof req.query.periodMonth === 'string' && MONTH_RE.test(req.query.periodMonth)
        ? req.query.periodMonth
        : new Date().toISOString().slice(0, 7);
    const branchScoped = isBranchScopedRole(tenant);

    const rows = await withTenantTx(tenant, async (tx) => {
      const isSalesmanRole = !tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN';
      const selfSalesman = isSalesmanRole ? await resolveAuthenticatedSalesman(tx, tenant) : null;
      const selfSalesmanId = selfSalesman?.id ?? null;

      const smRows = await tx
        .select({
          id: salesmen.id,
          salesmanCode: salesmen.salesmanCode,
          fullName: employees.fullName,
        })
        .from(salesmen)
        .innerJoin(employees, eq(salesmen.employeeId, employees.id))
        .where(eq(salesmen.companyId, tenant.companyId));
      const smMap = new Map<string, any>(smRows.map((s: any) => [s.id, s]));
      const terrRows = await tx.select().from(territories).where(eq(territories.companyId, tenant.companyId));
      const terrMap = new Map<string, any>(terrRows.map((t: any) => [t.id, t.name]));

      const stmts = await tx
        .select()
        .from(commissionStatements)
        .where(and(eq(commissionStatements.companyId, tenant.companyId), eq(commissionStatements.periodMonth, periodMonth)))
        .orderBy(asc(commissionStatements.performanceRank));

      return stmts
        .filter((s: any) => s.status !== 'REJECTED' && (!branchScoped || !tenant.branchId || s.branchId === tenant.branchId))
        .map((s: any) => ({
          salesmanId: s.salesmanId,
          salesmanCode: smMap.get(s.salesmanId)?.salesmanCode || '—',
          salesmanName: smMap.get(s.salesmanId)?.fullName || 'Salesman',
          territoryName: s.territoryId ? terrMap.get(s.territoryId) || '—' : '—',
          netEligibleSales: Number(s.netEligibleSales),
          salesAchievementPct: Number(s.salesAchievementPct),
          recoveredAmount: Number(s.recoveredAmount),
          recoveryAchievementPct: Number(s.recoveryAchievementPct),
          totalCommissionPayable: isSalesmanRole && s.salesmanId !== selfSalesmanId ? null : Number(s.totalCommissionPayable),
          performanceScore: Number(s.performanceScore),
          performanceRank: s.performanceRank,
          status: s.status,
        }));
    });

    res.json({ periodMonth, ranking: rows });
  } catch (error) {
    sendRouteError(res, error, 'Failed to load salesman ranking.');
  }
});

export default router;
