import { Router } from 'express';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../db/index.ts';
import {
  accountingPeriods,
  accounts,
  bankReconciliations,
  bankStatementLines,
  branches,
  companies,
  costCenters,
  expenses,
  financialYearOpeningBalances,
  financialYears,
  journalEntries,
  journalEntryLines,
  notifications,
  payments,
  profitCenters,
  receipts,
  taxRecords,
} from '../../db/schema.ts';
import { round2 } from '../../lib/pk-validators.ts';
import { AuthRequest, requirePermission, writeAuditLog } from '../../middleware/auth.ts';
import { ensureAccountByCode, postJournalEntry, reverseJournalEntry } from '../services/accounting.service.ts';
import {
  carryForwardOpeningBalances,
  closeFinancialYearAndCarryForward,
  computeAccountingAgingReports,
  computeBalanceSheet,
  computeBranchWiseFinancialReport,
  computeCashFlowStatement,
  computeConsolidatedFinancialStatements,
  computeExpenseAnalysis,
  computeGeneralLedger,
  computeProfitAndLoss,
  computeTaxReport,
  computeTrialBalance,
  generatePeriodsForFinancialYear,
  recalculateBankReconciliation,
} from '../services/accounting-reports.service.ts';
import {
  assertBranchAccess,
  assertCompanyRecord,
  HttpError,
  isBranchScopedRole,
  sendRouteError,
  withTenantTx,
} from '../services/tenant-guard.ts';

const router = Router();
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

router.use('/accounting', (req: AuthRequest, res, next) => {
  const tenant = req.tenant;
  if (!tenant) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  if (!tenant.isSuperAdmin && ['DISTRIBUTOR', 'CUSTOMER'].includes(tenant.roleCode)) {
    return res.status(403).json({
      error: 'Forbidden: External partner roles cannot access internal company accounting books or statements.',
    });
  }
  next();
});

function parseStatementFilters(req: AuthRequest) {
  const tenant = req.tenant!;
  const branchScoped = isBranchScopedRole(tenant);
  const requestedBranchId = typeof req.query.branchId === 'string' && req.query.branchId ? req.query.branchId : undefined;
  if (branchScoped && requestedBranchId && tenant.branchId && requestedBranchId !== tenant.branchId) {
    throw new HttpError(403, 'Forbidden: Cross-branch accounting access denied.');
  }
  return {
    financialYearId:
      typeof req.query.financialYearId === 'string' && req.query.financialYearId
        ? req.query.financialYearId
        : undefined,
    fromDate:
      typeof req.query.fromDate === 'string' && DATE_RE.test(req.query.fromDate)
        ? req.query.fromDate
        : undefined,
    toDate:
      typeof req.query.toDate === 'string' && DATE_RE.test(req.query.toDate)
        ? req.query.toDate
        : undefined,
    asOfDate:
      typeof req.query.asOfDate === 'string' && DATE_RE.test(req.query.asOfDate)
        ? req.query.asOfDate
        : undefined,
    branchId: requestedBranchId || (branchScoped ? tenant.branchId || undefined : undefined),
    costCenterId:
      typeof req.query.costCenterId === 'string' && req.query.costCenterId
        ? req.query.costCenterId
        : undefined,
    profitCenterId:
      typeof req.query.profitCenterId === 'string' && req.query.profitCenterId
        ? req.query.profitCenterId
        : undefined,
  };
}

// ============================================================================
// 1. OVERVIEW & CHART OF ACCOUNTS
// ============================================================================

router.get('/accounting/overview', requirePermission('accounting', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const cid = tenant.companyId;
    const filters = parseStatementFilters(req);

    const overview = await withTenantTx(tenant, async (tx) => {
      const coa = await tx.select().from(accounts).where(eq(accounts.companyId, cid)).orderBy(asc(accounts.accountCode));
      const entries = await tx
        .select()
        .from(journalEntries)
        .where(eq(journalEntries.companyId, cid))
        .orderBy(desc(journalEntries.entryDate), desc(journalEntries.createdAt));
      const expRows = await tx.select().from(expenses).where(eq(expenses.companyId, cid)).orderBy(desc(expenses.expenseDate), desc(expenses.createdAt));
      const taxRows = await tx.select().from(taxRecords).where(eq(taxRecords.companyId, cid)).orderBy(desc(taxRecords.createdAt));
      const fyRows = await tx.select().from(financialYears).where(eq(financialYears.companyId, cid)).orderBy(desc(financialYears.startDate));
      const periodRows = await tx
        .select()
        .from(accountingPeriods)
        .where(eq(accountingPeriods.companyId, cid))
        .orderBy(asc(accountingPeriods.periodCode));
      const ccRows = await tx.select().from(costCenters).where(eq(costCenters.companyId, cid)).orderBy(asc(costCenters.code));
      const pcRows = await tx.select().from(profitCenters).where(eq(profitCenters.companyId, cid)).orderBy(asc(profitCenters.code));
      const recRows = await tx
        .select()
        .from(bankReconciliations)
        .where(eq(bankReconciliations.companyId, cid))
        .orderBy(desc(bankReconciliations.statementDate), desc(bankReconciliations.createdAt));
      const openBalRows = await tx
        .select()
        .from(financialYearOpeningBalances)
        .where(eq(financialYearOpeningBalances.companyId, cid));

      const tb = await computeTrialBalance(tx, cid, filters);

      const branchFilteredExpenses =
        isBranchScopedRole(tenant) && tenant.branchId
          ? expRows.filter((e: any) => e.branchId === tenant.branchId)
          : expRows;

      const branchFilteredEntries =
        isBranchScopedRole(tenant) && tenant.branchId
          ? entries.filter((e: any) => !e.branchId || e.branchId === tenant.branchId)
          : entries;

      return {
        accounts: coa,
        entries: branchFilteredEntries,
        expenses: branchFilteredExpenses,
        taxRecords: taxRows,
        trialBalance: tb.rows,
        trialBalanceTotals: tb.totals,
        financialYears: fyRows,
        accountingPeriods: periodRows,
        costCenters: ccRows,
        profitCenters: pcRows,
        bankReconciliations: recRows,
        openingBalances: openBalRows,
      };
    });

    res.json(overview);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load accounting ledger.');
  }
});

router.post('/accounting/accounts', requirePermission('accounting', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      accountCode: z.string().min(2).max(20),
      accountName: z.string().min(2).max(120),
      accountType: z.enum(['ASSET', 'LIABILITY', 'EQUITY', 'INCOME', 'EXPENSE']),
      subType: z
        .enum(['GENERAL', 'CASH', 'BANK', 'AR', 'AP', 'INVENTORY', 'SALES', 'COGS', 'TAX_PAYABLE', 'PAYROLL'])
        .default('GENERAL'),
      statementGroup: z.string().optional(),
      cashFlowCategory: z.enum(['CASH_EQUIVALENT', 'OPERATING', 'INVESTING', 'FINANCING']).optional(),
      openingBalance: z.coerce.number().default(0),
      isPostable: z.boolean().default(true),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const created = await withTenantTx(tenant, async (tx) => {
      const [dup] = await tx
        .select()
        .from(accounts)
        .where(and(eq(accounts.companyId, tenant.companyId), eq(accounts.accountCode, d.accountCode.trim())))
        .limit(1);
      if (dup) throw new HttpError(409, `Account code ${d.accountCode} already exists.`);

      const [row] = await tx
        .insert(accounts)
        .values({
          companyId: tenant.companyId,
          accountCode: d.accountCode.trim(),
          accountName: d.accountName.trim(),
          accountType: d.accountType,
          subType: d.subType,
          statementGroup: d.statementGroup ?? null,
          cashFlowCategory: d.cashFlowCategory ?? null,
          openingBalance: round2(d.openingBalance).toFixed(2),
          isPostable: d.isPostable,
        })
        .returning();
      return row;
    });

    await writeAuditLog({
      tenant,
      entityType: 'ACCOUNT',
      entityId: created.id,
      action: 'CREATE',
      newValues: created,
    });
    res.status(201).json(created);
  } catch (error) {
    sendRouteError(res, error, 'Failed to create account.');
  }
});

// ============================================================================
// 2. CORE FINANCIAL STATEMENTS & GENERAL LEDGER
// ============================================================================

router.get('/accounting/statements/trial-balance', requirePermission('accounting', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const filters = parseStatementFilters(req);
    const includeClosingEntries = req.query.includeClosing !== 'false';
    const data = await withTenantTx(tenant, (tx) =>
      computeTrialBalance(tx, tenant.companyId, { ...filters, includeClosingEntries })
    );
    res.json(data);
  } catch (error) {
    sendRouteError(res, error, 'Failed to compute Trial Balance.');
  }
});

router.get('/accounting/statements/profit-loss', requirePermission('accounting', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const filters = parseStatementFilters(req);
    const data = await withTenantTx(tenant, (tx) => computeProfitAndLoss(tx, tenant.companyId, filters));
    res.json(data);
  } catch (error) {
    sendRouteError(res, error, 'Failed to compute Profit & Loss statement.');
  }
});

router.get('/accounting/statements/balance-sheet', requirePermission('accounting', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const filters = parseStatementFilters(req);
    const data = await withTenantTx(tenant, (tx) => computeBalanceSheet(tx, tenant.companyId, filters));
    res.json(data);
  } catch (error) {
    sendRouteError(res, error, 'Failed to compute Balance Sheet.');
  }
});

router.get('/accounting/statements/cash-flow', requirePermission('accounting', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const filters = parseStatementFilters(req);
    const data = await withTenantTx(tenant, (tx) => computeCashFlowStatement(tx, tenant.companyId, filters));
    res.json(data);
  } catch (error) {
    sendRouteError(res, error, 'Failed to compute Cash Flow statement.');
  }
});

router.get('/accounting/ledger', requirePermission('accounting', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const filters = parseStatementFilters(req);
    const accountId = typeof req.query.accountId === 'string' && req.query.accountId ? req.query.accountId : undefined;
    const voucherType = typeof req.query.voucherType === 'string' && req.query.voucherType ? req.query.voucherType : undefined;
    const search = typeof req.query.search === 'string' && req.query.search ? req.query.search : undefined;
    const data = await withTenantTx(tenant, (tx) =>
      computeGeneralLedger(tx, tenant.companyId, { ...filters, accountId, voucherType, search })
    );
    res.json(data);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load General Ledger.');
  }
});

// ============================================================================
// 3. JOURNAL VOUCHERS, IMMUTABLE REVERSALS & EXPENSES
// ============================================================================

router.post('/accounting/journal-entries', requirePermission('accounting', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      voucherType: z.enum(['JV', 'PV', 'RV', 'CV', 'ADJUSTMENT']).default('JV'),
      entryDate: z.string().regex(DATE_RE, 'Valid YYYY-MM-DD entry date required'),
      branchId: z.string().uuid().optional().nullable(),
      description: z.string().min(3),
      lines: z
        .array(
          z.object({
            accountId: z.string().uuid(),
            branchId: z.string().uuid().optional().nullable(),
            costCenterId: z.string().uuid().optional().nullable(),
            profitCenterId: z.string().uuid().optional().nullable(),
            partyType: z.enum(['NONE', 'CUSTOMER', 'DISTRIBUTOR', 'SUPPLIER', 'EMPLOYEE']).optional(),
            partyId: z.string().uuid().optional().nullable(),
            debit: z.coerce.number().min(0),
            credit: z.coerce.number().min(0),
            narration: z.string().optional(),
          })
        )
        .min(2),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const effectiveBranchId = d.branchId ?? tenant.branchId ?? null;
    if (effectiveBranchId) {
      assertBranchAccess(tenant, effectiveBranchId, 'journal voucher');
    }

    const je = await withTenantTx(tenant, async (tx) => {
      if (effectiveBranchId) {
        await assertCompanyRecord(tx, branches, effectiveBranchId, tenant.companyId, 'Branch');
      }
      const existingFys = await tx.select().from(financialYears).where(eq(financialYears.companyId, tenant.companyId)).limit(1);
      return await postJournalEntry(tx, {
        companyId: tenant.companyId,
        branchId: effectiveBranchId,
        voucherType: d.voucherType,
        entryDate: d.entryDate,
        description: d.description,
        createdBy: tenant.userId,
        lines: d.lines,
        enforceFiscalYear: existingFys.length > 0,
      });
    });

    await writeAuditLog({
      tenant,
      entityType: 'JOURNAL_ENTRY',
      entityId: je.id,
      action: 'POST_VOUCHER',
      newValues: je,
    });
    res.status(201).json(je);
  } catch (error) {
    sendRouteError(res, error, 'Journal voucher validation failed.');
  }
});

router.post('/accounting/journal-entries/:id/reverse', requirePermission('accounting', 'approve'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      reason: z.string().min(3).default('Manual correction reversal'),
      reversalDate: z.string().regex(DATE_RE).optional(),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const rev = await withTenantTx(tenant, async (tx) => {
      return await reverseJournalEntry(tx, {
        companyId: tenant.companyId,
        entryId: req.params.id,
        createdBy: tenant.userId,
        reason: parsed.data.reason,
        reversalDate: parsed.data.reversalDate,
      });
    });

    await writeAuditLog({
      tenant,
      entityType: 'JOURNAL_ENTRY',
      entityId: req.params.id,
      action: 'REVERSE_VOUCHER',
      newValues: { reversalId: rev.id, reason: parsed.data.reason, reversalDate: rev.entryDate },
    });
    res.status(201).json(rev);
  } catch (error) {
    sendRouteError(res, error, 'Failed to reverse voucher.');
  }
});

router.post('/accounting/expenses', requirePermission('accounting', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      branchId: z.string().uuid(),
      expenseAccountId: z.string().uuid(),
      paidFromAccountId: z.string().uuid(),
      costCenterId: z.string().uuid().optional().nullable(),
      profitCenterId: z.string().uuid().optional().nullable(),
      expenseCategory: z
        .enum(['FUEL_FLEET', 'WAREHOUSE_RENT', 'UTILITIES', 'SALARIES', 'MARKETING_SCHEME', 'ADMIN', 'MAINTENANCE', 'OPERATING'])
        .default('OPERATING'),
      amount: z.coerce.number().positive(),
      expenseDate: z.string().regex(DATE_RE, 'Valid YYYY-MM-DD expense date required'),
      description: z.string().min(3),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;
    assertBranchAccess(tenant, d.branchId, 'expense');

    const exp = await withTenantTx(tenant, async (tx) => {
      await assertCompanyRecord(tx, branches, d.branchId, tenant.companyId, 'Branch');
      const expAcc = await assertCompanyRecord<any>(tx, accounts, d.expenseAccountId, tenant.companyId, 'Expense account');
      await assertCompanyRecord(tx, accounts, d.paidFromAccountId, tenant.companyId, 'Payment account');

      if (expAcc.accountType !== 'EXPENSE') {
        throw new HttpError(400, 'Selected expense head must be an EXPENSE class account.');
      }

      const je = await postJournalEntry(tx, {
        companyId: tenant.companyId,
        branchId: d.branchId,
        voucherType: 'PV',
        entryDate: d.expenseDate,
        description: `Expense (${d.expenseCategory}): ${d.description}`,
        referenceType: 'EXPENSE',
        createdBy: tenant.userId,
        lines: [
          {
            accountId: d.expenseAccountId,
            branchId: d.branchId,
            costCenterId: d.costCenterId ?? null,
            profitCenterId: d.profitCenterId ?? null,
            debit: d.amount,
            credit: 0,
            narration: d.description,
          },
          {
            accountId: d.paidFromAccountId,
            branchId: d.branchId,
            costCenterId: d.costCenterId ?? null,
            profitCenterId: d.profitCenterId ?? null,
            debit: 0,
            credit: d.amount,
            narration: d.description,
          },
        ],
      });

      const [created] = await tx
        .insert(expenses)
        .values({
          companyId: tenant.companyId,
          branchId: d.branchId,
          costCenterId: d.costCenterId ?? null,
          profitCenterId: d.profitCenterId ?? null,
          expenseCategory: d.expenseCategory,
          expenseNumber: `EXP-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`,
          expenseAccountId: d.expenseAccountId,
          paidFromAccountId: d.paidFromAccountId,
          amount: d.amount.toFixed(2),
          expenseDate: d.expenseDate,
          description: d.description,
          status: 'APPROVED',
          journalEntryId: je.id,
          createdBy: tenant.userId,
        })
        .returning();
      return created;
    });

    await writeAuditLog({
      tenant,
      entityType: 'EXPENSE',
      entityId: exp.id,
      action: 'CREATE',
      newValues: exp,
    });
    res.status(201).json(exp);
  } catch (error) {
    sendRouteError(res, error, 'Failed to post expense.');
  }
});

// ============================================================================
// 4. FINANCIAL YEARS, ACCOUNTING PERIODS, CLOSING & CARRY FORWARD
// ============================================================================

router.get('/accounting/financial-years', requirePermission('accounting', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const data = await withTenantTx(tenant, async (tx) => {
      const fys = await tx
        .select()
        .from(financialYears)
        .where(eq(financialYears.companyId, tenant.companyId))
        .orderBy(desc(financialYears.startDate));
      const periods = await tx
        .select()
        .from(accountingPeriods)
        .where(eq(accountingPeriods.companyId, tenant.companyId))
        .orderBy(asc(accountingPeriods.periodCode));
      return { financialYears: fys, periods };
    });
    res.json(data);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load financial years.');
  }
});

router.post('/accounting/financial-years', requirePermission('accounting', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      label: z.string().min(3).max(40),
      startDate: z.string().regex(DATE_RE),
      endDate: z.string().regex(DATE_RE),
      autoGeneratePeriods: z.boolean().default(true),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;
    if (d.startDate >= d.endDate) {
      return res.status(400).json({ error: 'Financial Year startDate must precede endDate.' });
    }

    const result = await withTenantTx(tenant, async (tx) => {
      const [dup] = await tx
        .select()
        .from(financialYears)
        .where(and(eq(financialYears.companyId, tenant.companyId), eq(financialYears.label, d.label.trim())))
        .limit(1);
      if (dup) throw new HttpError(409, `Financial Year "${d.label}" already exists.`);

      const [fy] = await tx
        .insert(financialYears)
        .values({
          companyId: tenant.companyId,
          label: d.label.trim(),
          startDate: d.startDate,
          endDate: d.endDate,
          isClosed: false,
        })
        .returning();

      const periods = d.autoGeneratePeriods ? await generatePeriodsForFinancialYear(tx, tenant.companyId, fy.id) : [];
      return { financialYear: fy, periods };
    });

    await writeAuditLog({
      tenant,
      entityType: 'FINANCIAL_YEAR',
      entityId: result.financialYear.id,
      action: 'CREATE',
      newValues: result.financialYear,
    });
    res.status(201).json(result);
  } catch (error) {
    sendRouteError(res, error, 'Failed to create financial year.');
  }
});

router.post('/accounting/financial-years/:id/generate-periods', requirePermission('accounting', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const periods = await withTenantTx(tenant, (tx) =>
      generatePeriodsForFinancialYear(tx, tenant.companyId, req.params.id)
    );
    res.status(201).json({ periods });
  } catch (error) {
    sendRouteError(res, error, 'Failed to generate accounting periods.');
  }
});

router.post('/accounting/financial-years/:id/close', requirePermission('accounting', 'approve'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      retainedEarningsAccountId: z.string().uuid().optional(),
      notes: z.string().optional(),
      carryForward: z.boolean().default(true),
      targetFinancialYearId: z.string().uuid().optional(),
      nextFyLabel: z.string().optional(),
      nextStartDate: z.string().regex(DATE_RE).optional(),
      nextEndDate: z.string().regex(DATE_RE).optional(),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const closed = await withTenantTx(tenant, (tx) =>
      closeFinancialYearAndCarryForward(tx, {
        companyId: tenant.companyId,
        financialYearId: req.params.id,
        userId: tenant.userId,
        ...parsed.data,
      })
    );

    await writeAuditLog({
      tenant,
      entityType: 'FINANCIAL_YEAR',
      entityId: req.params.id,
      action: 'CLOSE_FINANCIAL_YEAR',
      newValues: {
        netProfit: closed.netProfit,
        closingJournalEntryId: closed.closingJournalEntry?.id,
        carryForwardTo: closed.carryForward?.targetFinancialYear?.id,
      },
    });
    res.json(closed);
  } catch (error) {
    sendRouteError(res, error, 'Failed to close financial year.');
  }
});

router.post('/accounting/financial-years/:id/carry-forward', requirePermission('accounting', 'approve'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      targetFinancialYearId: z.string().uuid().optional(),
      nextFyLabel: z.string().optional(),
      nextStartDate: z.string().regex(DATE_RE).optional(),
      nextEndDate: z.string().regex(DATE_RE).optional(),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const cf = await withTenantTx(tenant, (tx) =>
      carryForwardOpeningBalances(tx, {
        companyId: tenant.companyId,
        sourceFinancialYearId: req.params.id,
        userId: tenant.userId,
        ...parsed.data,
      })
    );

    await writeAuditLog({
      tenant,
      entityType: 'FINANCIAL_YEAR',
      entityId: req.params.id,
      action: 'CARRY_FORWARD_OPENING_BALANCES',
      newValues: {
        targetFinancialYearId: cf.targetFinancialYear.id,
        accountsCarriedCount: cf.accountsCarriedCount,
        totalOpeningDebit: cf.totalOpeningDebit,
        totalOpeningCredit: cf.totalOpeningCredit,
      },
    });
    res.json(cf);
  } catch (error) {
    sendRouteError(res, error, 'Failed to carry forward opening balances.');
  }
});

router.post('/accounting/periods/:id/close', requirePermission('accounting', 'approve'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const notes = typeof req.body?.notes === 'string' ? req.body.notes : undefined;

    const updated = await withTenantTx(tenant, async (tx) => {
      const [period] = await tx
        .select()
        .from(accountingPeriods)
        .where(and(eq(accountingPeriods.id, req.params.id), eq(accountingPeriods.companyId, tenant.companyId)))
        .for('update');
      if (!period) throw new HttpError(404, 'Accounting period not found.');
      if (period.status === 'CLOSED') {
        throw new HttpError(400, `Accounting period ${period.periodCode} is already CLOSED.`);
      }

      const tb = await computeTrialBalance(tx, tenant.companyId, {
        fromDate: period.startDate,
        toDate: period.endDate,
      });
      if (!tb.totals.isBalanced) {
        throw new HttpError(400, 'Cannot close period: Trial Balance debits and credits are out of balance.');
      }

      const [saved] = await tx
        .update(accountingPeriods)
        .set({
          status: 'CLOSED',
          closedBy: tenant.userId,
          closedAt: new Date(),
          closingNotes: notes || `Closed cleanly (Period Dr ${tb.totals.periodDebit.toFixed(2)} = Cr ${tb.totals.periodCredit.toFixed(2)})`,
          updatedAt: new Date(),
        })
        .where(eq(accountingPeriods.id, period.id))
        .returning();
      return saved;
    });

    await writeAuditLog({
      tenant,
      entityType: 'ACCOUNTING_PERIOD',
      entityId: updated.id,
      action: 'CLOSE_PERIOD',
      newValues: updated,
    });
    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Failed to close accounting period.');
  }
});

router.post('/accounting/periods/:id/reopen', requirePermission('accounting', 'approve'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const canReopen =
      tenant.isSuperAdmin ||
      ['GROUP_ADMIN', 'COMPANY_ADMIN', 'GENERAL_MANAGER', 'ACCOUNTANT'].includes(tenant.roleCode);
    if (!canReopen) {
      return res.status(403).json({ error: 'Forbidden: Authorized accounting approval role required to reopen closed periods.' });
    }

    const schema = z.object({
      reason: z.string().min(5, 'Reopening reason (min 5 characters) is mandatory for audit compliance.'),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const updated = await withTenantTx(tenant, async (tx) => {
      const [period] = await tx
        .select()
        .from(accountingPeriods)
        .where(and(eq(accountingPeriods.id, req.params.id), eq(accountingPeriods.companyId, tenant.companyId)))
        .for('update');
      if (!period) throw new HttpError(404, 'Accounting period not found.');
      if (period.status !== 'CLOSED') {
        throw new HttpError(400, `Accounting period ${period.periodCode} is currently ${period.status}.`);
      }

      const [fy] = await tx
        .select()
        .from(financialYears)
        .where(eq(financialYears.id, period.financialYearId))
        .limit(1);
      if (fy?.isClosed) {
        throw new HttpError(400, `Cannot reopen period ${period.periodCode} because Financial Year "${fy.label}" is closed.`);
      }

      const [saved] = await tx
        .update(accountingPeriods)
        .set({
          status: 'REOPENED',
          reopenedBy: tenant.userId,
          reopenedAt: new Date(),
          reopenReason: parsed.data.reason,
          updatedAt: new Date(),
        })
        .where(eq(accountingPeriods.id, period.id))
        .returning();

      await tx.insert(notifications).values({
        companyId: tenant.companyId,
        category: 'ACCOUNTING_CONTROL',
        severity: 'WARNING',
        title: `Accounting Period Reopened: ${period.periodCode}`,
        message: `${tenant.fullName} (${tenant.roleCode}) reopened ${period.periodName}. Reason: ${parsed.data.reason}`,
        entityType: 'ACCOUNTING_PERIOD',
        entityId: period.id,
      });

      return saved;
    });

    await writeAuditLog({
      tenant,
      entityType: 'ACCOUNTING_PERIOD',
      entityId: updated.id,
      action: 'REOPEN_PERIOD',
      newValues: { periodCode: updated.periodCode, reason: parsed.data.reason },
    });
    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Failed to reopen accounting period.');
  }
});

// ============================================================================
// 5. COST CENTERS & PROFIT CENTERS
// ============================================================================

router.get('/accounting/cost-centers', requirePermission('accounting', 'view'), async (req: AuthRequest, res) => {
  try {
    const rows = await withTenantTx(req.tenant!, (tx) =>
      tx.select().from(costCenters).where(eq(costCenters.companyId, req.tenant!.companyId)).orderBy(asc(costCenters.code))
    );
    res.json(rows);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load cost centers.');
  }
});

router.post('/accounting/cost-centers', requirePermission('accounting', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      code: z.string().min(2).max(30),
      name: z.string().min(2).max(120),
      branchId: z.string().uuid().optional().nullable(),
      centerType: z.enum(['DEPARTMENT', 'WAREHOUSE', 'FLEET', 'PRODUCTION', 'ADMIN', 'BRANCH']).default('DEPARTMENT'),
      managerName: z.string().optional(),
      budgetAmount: z.coerce.number().min(0).default(0),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;
    if (d.branchId) assertBranchAccess(tenant, d.branchId, 'cost center');

    const created = await withTenantTx(tenant, async (tx) => {
      if (d.branchId) await assertCompanyRecord(tx, branches, d.branchId, tenant.companyId, 'Branch');
      const [dup] = await tx
        .select()
        .from(costCenters)
        .where(and(eq(costCenters.companyId, tenant.companyId), eq(costCenters.code, d.code.trim())))
        .limit(1);
      if (dup) throw new HttpError(409, `Cost Center code ${d.code} already exists.`);

      const [row] = await tx
        .insert(costCenters)
        .values({
          companyId: tenant.companyId,
          branchId: d.branchId ?? null,
          code: d.code.trim(),
          name: d.name.trim(),
          centerType: d.centerType,
          managerName: d.managerName ?? null,
          budgetAmount: round2(d.budgetAmount).toFixed(2),
        })
        .returning();
      return row;
    });

    await writeAuditLog({ tenant, entityType: 'COST_CENTER', entityId: created.id, action: 'CREATE', newValues: created });
    res.status(201).json(created);
  } catch (error) {
    sendRouteError(res, error, 'Failed to create cost center.');
  }
});

router.patch('/accounting/cost-centers/:id', requirePermission('accounting', 'edit'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      name: z.string().min(2).optional(),
      budgetAmount: z.coerce.number().min(0).optional(),
      managerName: z.string().optional().nullable(),
      isActive: z.boolean().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const updated = await withTenantTx(tenant, async (tx) => {
      const existing = await assertCompanyRecord<any>(tx, costCenters, req.params.id, tenant.companyId, 'Cost center');
      if (existing.branchId) assertBranchAccess(tenant, existing.branchId, 'cost center');
      const [row] = await tx
        .update(costCenters)
        .set({
          name: parsed.data.name ?? existing.name,
          budgetAmount:
            parsed.data.budgetAmount !== undefined
              ? round2(parsed.data.budgetAmount).toFixed(2)
              : existing.budgetAmount,
          managerName: parsed.data.managerName !== undefined ? parsed.data.managerName : existing.managerName,
          isActive: parsed.data.isActive !== undefined ? parsed.data.isActive : existing.isActive,
          updatedAt: new Date(),
        })
        .where(eq(costCenters.id, existing.id))
        .returning();
      return row;
    });
    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Failed to update cost center.');
  }
});

router.get('/accounting/profit-centers', requirePermission('accounting', 'view'), async (req: AuthRequest, res) => {
  try {
    const rows = await withTenantTx(req.tenant!, (tx) =>
      tx.select().from(profitCenters).where(eq(profitCenters.companyId, req.tenant!.companyId)).orderBy(asc(profitCenters.code))
    );
    res.json(rows);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load profit centers.');
  }
});

router.post('/accounting/profit-centers', requirePermission('accounting', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      code: z.string().min(2).max(30),
      name: z.string().min(2).max(120),
      branchId: z.string().uuid().optional().nullable(),
      segment: z
        .enum(['PRIMARY_DISTRIBUTION', 'SECONDARY_RETAIL', 'VAN_SALES', 'PHARMA_COLD', 'MANUFACTURING', 'GENERAL'])
        .default('GENERAL'),
      targetRevenue: z.coerce.number().min(0).default(0),
      targetProfit: z.coerce.number().min(0).default(0),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;
    if (d.branchId) assertBranchAccess(tenant, d.branchId, 'profit center');

    const created = await withTenantTx(tenant, async (tx) => {
      if (d.branchId) await assertCompanyRecord(tx, branches, d.branchId, tenant.companyId, 'Branch');
      const [dup] = await tx
        .select()
        .from(profitCenters)
        .where(and(eq(profitCenters.companyId, tenant.companyId), eq(profitCenters.code, d.code.trim())))
        .limit(1);
      if (dup) throw new HttpError(409, `Profit Center code ${d.code} already exists.`);

      const [row] = await tx
        .insert(profitCenters)
        .values({
          companyId: tenant.companyId,
          branchId: d.branchId ?? null,
          code: d.code.trim(),
          name: d.name.trim(),
          segment: d.segment,
          targetRevenue: round2(d.targetRevenue).toFixed(2),
          targetProfit: round2(d.targetProfit).toFixed(2),
        })
        .returning();
      return row;
    });

    await writeAuditLog({ tenant, entityType: 'PROFIT_CENTER', entityId: created.id, action: 'CREATE', newValues: created });
    res.status(201).json(created);
  } catch (error) {
    sendRouteError(res, error, 'Failed to create profit center.');
  }
});

router.patch('/accounting/profit-centers/:id', requirePermission('accounting', 'edit'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      name: z.string().min(2).optional(),
      targetRevenue: z.coerce.number().min(0).optional(),
      targetProfit: z.coerce.number().min(0).optional(),
      isActive: z.boolean().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const updated = await withTenantTx(tenant, async (tx) => {
      const existing = await assertCompanyRecord<any>(tx, profitCenters, req.params.id, tenant.companyId, 'Profit center');
      if (existing.branchId) assertBranchAccess(tenant, existing.branchId, 'profit center');
      const [row] = await tx
        .update(profitCenters)
        .set({
          name: parsed.data.name ?? existing.name,
          targetRevenue:
            parsed.data.targetRevenue !== undefined
              ? round2(parsed.data.targetRevenue).toFixed(2)
              : existing.targetRevenue,
          targetProfit:
            parsed.data.targetProfit !== undefined
              ? round2(parsed.data.targetProfit).toFixed(2)
              : existing.targetProfit,
          isActive: parsed.data.isActive !== undefined ? parsed.data.isActive : existing.isActive,
          updatedAt: new Date(),
        })
        .where(eq(profitCenters.id, existing.id))
        .returning();
      return row;
    });
    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Failed to update profit center.');
  }
});

router.get('/accounting/centers/performance', requirePermission('accounting', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const filters = parseStatementFilters(req);
    const data = await withTenantTx(tenant, async (tx) => {
      const ccs = await tx.select().from(costCenters).where(eq(costCenters.companyId, tenant.companyId)).orderBy(asc(costCenters.code));
      const pcs = await tx.select().from(profitCenters).where(eq(profitCenters.companyId, tenant.companyId)).orderBy(asc(profitCenters.code));

      const costCenterPerformance: any[] = [];
      for (const cc of ccs) {
        const pnl = await computeProfitAndLoss(tx, tenant.companyId, { ...filters, costCenterId: cc.id });
        const actualCost = round2(pnl.summary.totalCogs + pnl.summary.totalOperatingExpenses);
        const budget = Number(cc.budgetAmount || 0);
        costCenterPerformance.push({
          ...cc,
          budgetAmount: budget,
          actualCost,
          variance: round2(budget - actualCost),
          utilizationPct: budget > 0 ? round2((actualCost / budget) * 100) : 0,
        });
      }

      const profitCenterPerformance: any[] = [];
      for (const pc of pcs) {
        const pnl = await computeProfitAndLoss(tx, tenant.companyId, { ...filters, profitCenterId: pc.id });
        const targetRev = Number(pc.targetRevenue || 0);
        const targetProf = Number(pc.targetProfit || 0);
        profitCenterPerformance.push({
          ...pc,
          targetRevenue: targetRev,
          targetProfit: targetProf,
          actualRevenue: pnl.summary.totalRevenue,
          actualCogs: pnl.summary.totalCogs,
          actualExpenses: pnl.summary.totalOperatingExpenses,
          actualNetProfit: pnl.summary.netProfit,
          profitVariance: round2(pnl.summary.netProfit - targetProf),
        });
      }

      return { costCenters: costCenterPerformance, profitCenters: profitCenterPerformance };
    });
    res.json(data);
  } catch (error) {
    sendRouteError(res, error, 'Failed to compute cost & profit center performance.');
  }
});

// ============================================================================
// 6. BRANCH-WISE, CONSOLIDATED, AGING, TAX & EXPENSE REPORTS
// ============================================================================

router.get('/accounting/reports/branch-wise', requirePermission('accounting', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const filters = parseStatementFilters(req);
    const data = await withTenantTx(tenant, (tx) => computeBranchWiseFinancialReport(tx, tenant, filters));
    res.json(data);
  } catch (error) {
    sendRouteError(res, error, 'Failed to compute branch-wise financial report.');
  }
});

router.get('/accounting/reports/consolidated', requirePermission('accounting', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    if (!tenant.isSuperAdmin && tenant.roleCode !== 'GROUP_ADMIN') {
      return res.status(403).json({
        error: 'Forbidden: Consolidated multi-company statements require Super Admin or Group Admin authorization.',
      });
    }

    const [activeCompany] = await db.select().from(companies).where(eq(companies.id, tenant.companyId)).limit(1);
    const orgCompanies = activeCompany
      ? await db
          .select()
          .from(companies)
          .where(eq(companies.organizationId, activeCompany.organizationId))
          .orderBy(asc(companies.name))
      : await db.select().from(companies).orderBy(asc(companies.name));

    const companyIdsParam =
      typeof req.query.companyIds === 'string' && req.query.companyIds.trim()
        ? req.query.companyIds.split(',').map((s) => s.trim()).filter(Boolean)
        : undefined;

    const filters = parseStatementFilters(req);
    const data = await computeConsolidatedFinancialStatements(tenant, orgCompanies, {
      ...filters,
      companyIds: companyIdsParam,
    });
    res.json(data);
  } catch (error) {
    sendRouteError(res, error, 'Failed to compute consolidated statements.');
  }
});

router.get('/accounting/reports/aging', requirePermission('accounting', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const filters = parseStatementFilters(req);
    const asOf = filters.asOfDate || filters.toDate || undefined;
    const data = await withTenantTx(tenant, (tx) =>
      computeAccountingAgingReports(tx, tenant.companyId, asOf, filters.branchId)
    );
    res.json(data);
  } catch (error) {
    sendRouteError(res, error, 'Failed to compute receivables and payables aging.');
  }
});

router.get('/accounting/reports/tax', requirePermission('accounting', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const periodMonth =
      typeof req.query.periodMonth === 'string' && /^\d{4}-\d{2}$/.test(req.query.periodMonth)
        ? req.query.periodMonth
        : undefined;
    const data = await withTenantTx(tenant, (tx) => computeTaxReport(tx, tenant.companyId, periodMonth));
    res.json(data);
  } catch (error) {
    sendRouteError(res, error, 'Failed to compute tax report.');
  }
});

router.post('/accounting/tax-records/export', requirePermission('accounting', 'export'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      periodMonth: z.string().regex(/^\d{4}-\d{2}$/).optional(),
      recordIds: z.array(z.string().uuid()).optional(),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const count = await withTenantTx(tenant, async (tx) => {
      const conds: any[] = [eq(taxRecords.companyId, tenant.companyId)];
      if (parsed.data.periodMonth) conds.push(eq(taxRecords.periodMonth, parsed.data.periodMonth));
      if (parsed.data.recordIds && parsed.data.recordIds.length > 0) {
        conds.push(inArray(taxRecords.id, parsed.data.recordIds));
      }
      const updated = await tx
        .update(taxRecords)
        .set({ fbrStatus: 'EXPORTED' })
        .where(and(...conds))
        .returning();
      return updated.length;
    });

    await writeAuditLog({
      tenant,
      entityType: 'TAX_REGISTER',
      entityId: parsed.data.periodMonth || 'ALL',
      action: 'FBR_EXPORT',
      newValues: { exportedCount: count, periodMonth: parsed.data.periodMonth },
    });
    res.json({ exportedCount: count });
  } catch (error) {
    sendRouteError(res, error, 'Failed to mark tax records as exported.');
  }
});

router.get('/accounting/reports/expenses', requirePermission('accounting', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const filters = parseStatementFilters(req);
    const data = await withTenantTx(tenant, (tx) => computeExpenseAnalysis(tx, tenant.companyId, filters));
    res.json(data);
  } catch (error) {
    sendRouteError(res, error, 'Failed to compute expense analysis.');
  }
});

// ============================================================================
// 7. BANK RECONCILIATION
// ============================================================================

router.get('/accounting/bank-reconciliations', requirePermission('accounting', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const rows = await withTenantTx(tenant, (tx) =>
      tx
        .select()
        .from(bankReconciliations)
        .where(eq(bankReconciliations.companyId, tenant.companyId))
        .orderBy(desc(bankReconciliations.statementDate), desc(bankReconciliations.createdAt))
    );
    res.json(rows);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load bank reconciliations.');
  }
});

router.get('/accounting/bank-reconciliations/:id', requirePermission('accounting', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const data = await withTenantTx(tenant, async (tx) => {
      const detail = await recalculateBankReconciliation(tx, tenant.companyId, req.params.id);
      if (detail.reconciliation.branchId) {
        assertBranchAccess(tenant, detail.reconciliation.branchId, 'bank reconciliation');
      }
      return detail;
    });
    res.json(data);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load bank reconciliation details.');
  }
});

router.post('/accounting/bank-reconciliations', requirePermission('accounting', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      bankAccountId: z.string().uuid(),
      branchId: z.string().uuid().optional().nullable(),
      statementDate: z.string().regex(DATE_RE),
      periodStart: z.string().regex(DATE_RE),
      periodEnd: z.string().regex(DATE_RE),
      statementOpeningBalance: z.coerce.number().default(0),
      statementClosingBalance: z.coerce.number(),
      notes: z.string().optional(),
      statementLines: z
        .array(
          z.object({
            txnDate: z.string().regex(DATE_RE),
            referenceNo: z.string().optional(),
            description: z.string().min(2),
            debitAmount: z.coerce.number().min(0).default(0),
            creditAmount: z.coerce.number().min(0).default(0),
          })
        )
        .optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;
    if (d.periodStart > d.periodEnd) {
      return res.status(400).json({ error: 'Reconciliation periodStart must precede periodEnd.' });
    }

    const detail = await withTenantTx(tenant, async (tx) => {
      const bankAcc = await assertCompanyRecord<any>(tx, accounts, d.bankAccountId, tenant.companyId, 'Bank account');
      if (bankAcc.subType !== 'BANK' && bankAcc.subType !== 'CASH') {
        throw new HttpError(400, 'Selected account must be a BANK or CASH account.');
      }
      if (d.branchId) {
        assertBranchAccess(tenant, d.branchId, 'bank reconciliation');
        await assertCompanyRecord(tx, branches, d.branchId, tenant.companyId, 'Branch');
      }

      const [rec] = await tx
        .insert(bankReconciliations)
        .values({
          companyId: tenant.companyId,
          branchId: d.branchId ?? tenant.branchId ?? null,
          bankAccountId: bankAcc.id,
          reconciliationNumber: `BRS-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`,
          statementDate: d.statementDate,
          periodStart: d.periodStart,
          periodEnd: d.periodEnd,
          statementOpeningBalance: round2(d.statementOpeningBalance).toFixed(2),
          statementClosingBalance: round2(d.statementClosingBalance).toFixed(2),
          notes: d.notes ?? null,
          createdBy: tenant.userId,
        })
        .returning();

      if (d.statementLines && d.statementLines.length > 0) {
        await tx.insert(bankStatementLines).values(
          d.statementLines.map((sl) => ({
            companyId: tenant.companyId,
            reconciliationId: rec.id,
            bankAccountId: bankAcc.id,
            txnDate: sl.txnDate,
            referenceNo: sl.referenceNo ?? null,
            description: sl.description,
            debitAmount: round2(sl.debitAmount).toFixed(2),
            creditAmount: round2(sl.creditAmount).toFixed(2),
          }))
        );
      }

      return await recalculateBankReconciliation(tx, tenant.companyId, rec.id);
    });

    await writeAuditLog({
      tenant,
      entityType: 'BANK_RECONCILIATION',
      entityId: detail.reconciliation.id,
      action: 'CREATE',
      newValues: detail.reconciliation,
    });
    res.status(201).json(detail);
  } catch (error) {
    sendRouteError(res, error, 'Failed to create bank reconciliation.');
  }
});

router.post('/accounting/bank-reconciliations/:id/statement-lines', requirePermission('accounting', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      txnDate: z.string().regex(DATE_RE),
      referenceNo: z.string().optional(),
      description: z.string().min(2),
      debitAmount: z.coerce.number().min(0).default(0),
      creditAmount: z.coerce.number().min(0).default(0),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;
    if (d.debitAmount === 0 && d.creditAmount === 0) {
      return res.status(400).json({ error: 'Statement line requires either a debit (withdrawal) or credit (deposit) amount.' });
    }

    const detail = await withTenantTx(tenant, async (tx) => {
      const rec = await assertCompanyRecord<any>(tx, bankReconciliations, req.params.id, tenant.companyId, 'Bank reconciliation');
      if (rec.branchId) assertBranchAccess(tenant, rec.branchId, 'bank reconciliation');
      if (rec.status === 'RECONCILED') {
        throw new HttpError(400, 'Cannot modify lines of a finalized bank reconciliation.');
      }
      await tx.insert(bankStatementLines).values({
        companyId: tenant.companyId,
        reconciliationId: rec.id,
        bankAccountId: rec.bankAccountId,
        txnDate: d.txnDate,
        referenceNo: d.referenceNo ?? null,
        description: d.description,
        debitAmount: round2(d.debitAmount).toFixed(2),
        creditAmount: round2(d.creditAmount).toFixed(2),
      });
      return await recalculateBankReconciliation(tx, tenant.companyId, rec.id);
    });
    res.status(201).json(detail);
  } catch (error) {
    sendRouteError(res, error, 'Failed to add bank statement line.');
  }
});

router.post('/accounting/bank-reconciliations/:id/match', requirePermission('accounting', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      statementLineId: z.string().uuid(),
      journalLineId: z.string().uuid().nullable(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const detail = await withTenantTx(tenant, async (tx) => {
      const rec = await assertCompanyRecord<any>(tx, bankReconciliations, req.params.id, tenant.companyId, 'Bank reconciliation');
      if (rec.branchId) assertBranchAccess(tenant, rec.branchId, 'bank reconciliation');
      if (rec.status === 'RECONCILED') {
        throw new HttpError(400, 'Reconciliation is already finalized.');
      }
      const sl = await assertCompanyRecord<any>(tx, bankStatementLines, parsed.data.statementLineId, tenant.companyId, 'Statement line');
      if (sl.reconciliationId !== rec.id) {
        throw new HttpError(400, 'Statement line does not belong to this reconciliation.');
      }

      if (parsed.data.journalLineId) {
        const jl = await assertCompanyRecord<any>(tx, journalEntryLines, parsed.data.journalLineId, tenant.companyId, 'Journal line');
        if (jl.accountId !== rec.bankAccountId) {
          throw new HttpError(400, 'Journal line belongs to a different account.');
        }
        await tx
          .update(bankStatementLines)
          .set({ matchStatus: 'MATCHED', matchedJournalLineId: jl.id })
          .where(eq(bankStatementLines.id, sl.id));
      } else {
        await tx
          .update(bankStatementLines)
          .set({ matchStatus: 'UNMATCHED', matchedJournalLineId: null })
          .where(eq(bankStatementLines.id, sl.id));
      }

      return await recalculateBankReconciliation(tx, tenant.companyId, rec.id);
    });
    res.json(detail);
  } catch (error) {
    sendRouteError(res, error, 'Failed to match statement line.');
  }
});

router.post('/accounting/bank-reconciliations/:id/adjustment', requirePermission('accounting', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      statementLineId: z.string().uuid(),
      counterAccountId: z.string().uuid().optional(),
      adjustmentType: z.enum(['BANK_CHARGES', 'INTEREST_EARNED', 'DIRECT_DEPOSIT', 'OTHER']).default('BANK_CHARGES'),
      description: z.string().min(3).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const detail = await withTenantTx(tenant, async (tx) => {
      const rec = await assertCompanyRecord<any>(tx, bankReconciliations, req.params.id, tenant.companyId, 'Bank reconciliation');
      if (rec.branchId) assertBranchAccess(tenant, rec.branchId, 'bank reconciliation');
      if (rec.status === 'RECONCILED') {
        throw new HttpError(400, 'Cannot post adjustments to a finalized reconciliation.');
      }
      const sl = await assertCompanyRecord<any>(tx, bankStatementLines, d.statementLineId, tenant.companyId, 'Statement line');
      if (sl.reconciliationId !== rec.id) {
        throw new HttpError(400, 'Statement line does not belong to this reconciliation.');
      }
      if (sl.adjustmentJournalEntryId) {
        throw new HttpError(400, 'Adjustment voucher has already been posted for this statement line.');
      }

      const debitAmt = Number(sl.debitAmount || 0); // Bank withdrawal -> Cr Bank, Dr Counter
      const creditAmt = Number(sl.creditAmount || 0); // Bank deposit -> Dr Bank, Cr Counter
      const amt = debitAmt > 0 ? debitAmt : creditAmt;
      if (amt <= 0) throw new HttpError(400, 'Statement line has zero amount.');

      let counterAcc: any = null;
      if (d.counterAccountId) {
        counterAcc = await assertCompanyRecord(tx, accounts, d.counterAccountId, tenant.companyId, 'Counter account');
      } else if (debitAmt > 0) {
        counterAcc = await ensureAccountByCode(tx, tenant.companyId, {
          accountCode: '6040',
          accountName: 'Bank Charges & Transaction Fees',
          accountType: 'EXPENSE',
          subType: 'GENERAL',
          statementGroup: 'OPERATING_EXPENSE',
          cashFlowCategory: 'OPERATING',
        });
      } else {
        counterAcc = await ensureAccountByCode(tx, tenant.companyId, {
          accountCode: '4030',
          accountName: 'Bank Profit & Other Income',
          accountType: 'INCOME',
          subType: 'GENERAL',
          statementGroup: 'REVENUE',
          cashFlowCategory: 'OPERATING',
        });
      }

      const narr = d.description || `${d.adjustmentType}: ${sl.description}`;
      const je = await postJournalEntry(tx, {
        companyId: tenant.companyId,
        branchId: rec.branchId,
        voucherType: 'ADJUSTMENT',
        entryDate: sl.txnDate,
        description: `Bank Rec ${rec.reconciliationNumber}: ${narr}`,
        referenceType: 'BANK_RECONCILIATION',
        referenceId: rec.id,
        createdBy: tenant.userId,
        lines:
          debitAmt > 0
            ? [
                { accountId: counterAcc.id, debit: amt, credit: 0, narration: narr },
                { accountId: rec.bankAccountId, debit: 0, credit: amt, narration: narr },
              ]
            : [
                { accountId: rec.bankAccountId, debit: amt, credit: 0, narration: narr },
                { accountId: counterAcc.id, debit: 0, credit: amt, narration: narr },
              ],
      });

      const [bankLine] = await tx
        .select()
        .from(journalEntryLines)
        .where(and(eq(journalEntryLines.journalEntryId, je.id), eq(journalEntryLines.accountId, rec.bankAccountId)))
        .limit(1);

      await tx
        .update(bankStatementLines)
        .set({
          matchStatus: 'ADJUSTED',
          matchedJournalLineId: bankLine?.id ?? null,
          adjustmentJournalEntryId: je.id,
        })
        .where(eq(bankStatementLines.id, sl.id));

      return await recalculateBankReconciliation(tx, tenant.companyId, rec.id);
    });

    res.status(201).json(detail);
  } catch (error) {
    sendRouteError(res, error, 'Failed to post bank reconciliation adjustment.');
  }
});

router.post('/accounting/bank-reconciliations/:id/finalize', requirePermission('accounting', 'approve'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const detail = await withTenantTx(tenant, async (tx) => {
      const [rec] = await tx
        .select()
        .from(bankReconciliations)
        .where(and(eq(bankReconciliations.id, req.params.id), eq(bankReconciliations.companyId, tenant.companyId)))
        .for('update');
      if (!rec) throw new HttpError(404, 'Bank reconciliation not found.');
      if (rec.branchId) assertBranchAccess(tenant, rec.branchId, 'bank reconciliation');
      if (rec.status === 'RECONCILED') {
        throw new HttpError(400, 'Bank reconciliation is already finalized.');
      }

      const calc = await recalculateBankReconciliation(tx, tenant.companyId, rec.id);
      if (Math.abs(calc.summary.differenceAmount) > 0.01) {
        throw new HttpError(
          400,
          `Cannot finalize reconciliation: Difference of Rs. ${calc.summary.differenceAmount.toFixed(2)} remains between Adjusted Bank Balance and Book Balance.`
        );
      }

      const matchedJlIds = calc.statementLines
        .map((s: any) => s.matchedJournalLineId)
        .filter((id: any): id is string => Boolean(id));

      if (matchedJlIds.length > 0) {
        await tx
          .update(journalEntryLines)
          .set({
            isReconciled: true,
            reconciledAt: new Date(),
            bankReconciliationId: rec.id,
          })
          .where(and(eq(journalEntryLines.companyId, tenant.companyId), inArray(journalEntryLines.id, matchedJlIds)));

        const matchedLines = await tx
          .select()
          .from(journalEntryLines)
          .where(inArray(journalEntryLines.id, matchedJlIds));
        const jeIds = Array.from(new Set<string>(matchedLines.map((l: any) => l.journalEntryId)));
        if (jeIds.length > 0) {
          await tx
            .update(payments)
            .set({ isReconciled: true })
            .where(and(eq(payments.companyId, tenant.companyId), inArray(payments.journalEntryId, jeIds)));
          await tx
            .update(receipts)
            .set({ isReconciled: true })
            .where(and(eq(receipts.companyId, tenant.companyId), inArray(receipts.journalEntryId, jeIds)));
        }
      }

      await tx
        .update(bankReconciliations)
        .set({
          status: 'RECONCILED',
          reconciledBy: tenant.userId,
          reconciledAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(bankReconciliations.id, rec.id));

      return await recalculateBankReconciliation(tx, tenant.companyId, rec.id);
    });

    await writeAuditLog({
      tenant,
      entityType: 'BANK_RECONCILIATION',
      entityId: detail.reconciliation.id,
      action: 'FINALIZE',
      newValues: detail.summary,
    });
    res.json(detail);
  } catch (error) {
    sendRouteError(res, error, 'Failed to finalize bank reconciliation.');
  }
});

export default router;
