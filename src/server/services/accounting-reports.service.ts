import { and, asc, desc, eq, gte, inArray, lte } from 'drizzle-orm';
import {
  accountingPeriods,
  accounts,
  bankReconciliations,
  bankStatementLines,
  branches,
  companies,
  costCenters,
  customers,
  distributors,
  expenses,
  financialYearOpeningBalances,
  financialYears,
  journalEntries,
  journalEntryLines,
  payments,
  profitCenters,
  receipts,
  suppliers,
  taxRecords,
} from '../../db/schema.ts';
import { round2 } from '../../lib/pk-validators.ts';
import { TenantContext } from '../../middleware/auth.ts';
import { ensureAccountByCode, postJournalEntry, todayIsoPKT } from './accounting.service.ts';
import { computePartyPostedLedgerAndAging } from './credit-control.service.ts';
import { HttpError, isBranchScopedRole, withTenantTx } from './tenant-guard.ts';

export interface StatementFilters {
  financialYearId?: string;
  fromDate?: string;
  toDate?: string;
  asOfDate?: string;
  branchId?: string;
  costCenterId?: string;
  profitCenterId?: string;
  includeClosingEntries?: boolean;
}

function isDebitNormalAccount(accountType: string): boolean {
  return accountType === 'ASSET' || accountType === 'EXPENSE';
}

function inferStatementGroup(acc: any): string {
  if (acc.statementGroup) return acc.statementGroup;
  if (acc.accountType === 'INCOME') return 'REVENUE';
  if (acc.accountType === 'EQUITY') return 'EQUITY';
  if (acc.accountType === 'EXPENSE') {
    if (acc.subType === 'COGS' || acc.accountCode === '5010') return 'COGS';
    if (acc.subType === 'TAX_EXPENSE') return 'TAX_EXPENSE';
    return 'OPERATING_EXPENSE';
  }
  if (acc.accountType === 'LIABILITY') {
    if (acc.accountCode.startsWith('25') || acc.accountCode.startsWith('26')) return 'LONG_TERM_LIABILITY';
    return 'CURRENT_LIABILITY';
  }
  if (acc.accountCode.startsWith('15') || acc.accountCode.startsWith('16')) return 'FIXED_ASSET';
  return 'CURRENT_ASSET';
}

function inferCashFlowCategory(acc: any): 'CASH_EQUIVALENT' | 'OPERATING' | 'INVESTING' | 'FINANCING' {
  if (acc.cashFlowCategory) return acc.cashFlowCategory;
  if (acc.subType === 'CASH' || acc.subType === 'BANK') return 'CASH_EQUIVALENT';
  if (acc.statementGroup === 'FIXED_ASSET' || acc.accountCode.startsWith('15') || acc.accountCode.startsWith('16')) {
    return 'INVESTING';
  }
  if (
    acc.accountType === 'EQUITY' ||
    acc.accountCode.startsWith('3') ||
    acc.statementGroup === 'LONG_TERM_LIABILITY' ||
    acc.accountCode.startsWith('25')
  ) {
    return 'FINANCING';
  }
  return 'OPERATING';
}

function addDays(dateStr: string, delta: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return dateStr;
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function monthName(yyyyMm: string): string {
  const [y, m] = yyyyMm.split('-').map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 1, 1));
  return dt.toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

function monthEndDate(yyyyMm: string): string {
  const [y, m] = yyyyMm.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m, 0));
  return dt.toISOString().slice(0, 10);
}

export async function generatePeriodsForFinancialYear(tx: any, companyId: string, financialYearId: string) {
  const [fy] = await tx
    .select()
    .from(financialYears)
    .where(and(eq(financialYears.id, financialYearId), eq(financialYears.companyId, companyId)))
    .limit(1);
  if (!fy) throw new HttpError(404, 'Financial Year not found.');

  const existing = await tx
    .select()
    .from(accountingPeriods)
    .where(and(eq(accountingPeriods.companyId, companyId), eq(accountingPeriods.financialYearId, fy.id)));
  const existingCodes = new Set(existing.map((p: any) => p.periodCode));

  let curY = Number(fy.startDate.slice(0, 4));
  let curM = Number(fy.startDate.slice(5, 7));
  const endCode = fy.endDate.slice(0, 7);

  const toInsert: any[] = [];
  let seq = existing.length;
  for (let guard = 0; guard < 36; guard++) {
    const code = `${curY}-${String(curM).padStart(2, '0')}`;
    if (code > endCode) break;
    if (!existingCodes.has(code)) {
      seq += 1;
      const pStart = guard === 0 && fy.startDate.slice(0, 7) === code ? fy.startDate : `${code}-01`;
      const rawEnd = monthEndDate(code);
      const pEnd = rawEnd > fy.endDate ? fy.endDate : rawEnd;
      toInsert.push({
        companyId,
        financialYearId: fy.id,
        periodCode: code,
        periodName: monthName(code),
        periodNumber: seq,
        startDate: pStart,
        endDate: pEnd,
        status: fy.isClosed ? 'CLOSED' : 'OPEN',
      });
    }
    curM += 1;
    if (curM > 12) {
      curM = 1;
      curY += 1;
    }
  }

  if (toInsert.length > 0) {
    await tx.insert(accountingPeriods).values(toInsert).onConflictDoNothing();
  }

  return await tx
    .select()
    .from(accountingPeriods)
    .where(and(eq(accountingPeriods.companyId, companyId), eq(accountingPeriods.financialYearId, fy.id)))
    .orderBy(asc(accountingPeriods.periodCode));
}

export async function computeTrialBalance(tx: any, companyId: string, filters: StatementFilters = {}) {
  const coa = await tx.select().from(accounts).where(eq(accounts.companyId, companyId)).orderBy(asc(accounts.accountCode));
  const entries = await tx
    .select()
    .from(journalEntries)
    .where(and(eq(journalEntries.companyId, companyId), inArray(journalEntries.status, ['POSTED', 'REVERSED'])))
    .orderBy(asc(journalEntries.entryDate), asc(journalEntries.createdAt));

  const entryMap = new Map<string, any>(entries.map((e: any) => [e.id, e]));
  const lines = await tx.select().from(journalEntryLines).where(eq(journalEntryLines.companyId, companyId));

  let fy: any = null;
  if (filters.financialYearId) {
    const [found] = await tx
      .select()
      .from(financialYears)
      .where(and(eq(financialYears.id, filters.financialYearId), eq(financialYears.companyId, companyId)))
      .limit(1);
    if (!found) throw new HttpError(404, 'Financial Year not found.');
    fy = found;
  }

  const fyOpenRows = fy
    ? await tx
        .select()
        .from(financialYearOpeningBalances)
        .where(and(eq(financialYearOpeningBalances.companyId, companyId), eq(financialYearOpeningBalances.financialYearId, fy.id)))
    : [];
  const fyOpenMap = new Map<string, any>(fyOpenRows.map((r: any) => [r.accountId, r]));

  const hasDimensionFilter = Boolean(filters.branchId || filters.costCenterId || filters.profitCenterId);
  const includeClosing = filters.includeClosingEntries ?? true;

  const effectiveFrom = fy
    ? filters.fromDate && filters.fromDate > fy.startDate
      ? filters.fromDate
      : fy.startDate
    : filters.fromDate || null;

  const effectiveTo = fy
    ? filters.toDate && filters.toDate < fy.endDate
      ? filters.toDate
      : filters.asOfDate && filters.asOfDate < fy.endDate
        ? filters.asOfDate
        : fy.endDate
    : filters.toDate || filters.asOfDate || null;

  const openingMap = new Map<string, { debit: number; credit: number }>();
  const periodMap = new Map<string, { debit: number; credit: number }>();

  for (const acc of coa) {
    let openDr = 0;
    let openCr = 0;
    if (!hasDimensionFilter) {
      if (fy && fyOpenRows.length > 0) {
        const snap = fyOpenMap.get(acc.id);
        if (snap) {
          openDr = Number(snap.openingDebit || 0);
          openCr = Number(snap.openingCredit || 0);
        }
      } else {
        const baseOpen = Number(acc.openingBalance || 0);
        if (isDebitNormalAccount(acc.accountType)) {
          openDr = baseOpen >= 0 ? baseOpen : 0;
          openCr = baseOpen < 0 ? Math.abs(baseOpen) : 0;
        } else {
          openCr = baseOpen >= 0 ? baseOpen : 0;
          openDr = baseOpen < 0 ? Math.abs(baseOpen) : 0;
        }
      }
    }
    openingMap.set(acc.id, { debit: round2(openDr), credit: round2(openCr) });
    periodMap.set(acc.id, { debit: 0, credit: 0 });
  }

  for (const line of lines) {
    const je = entryMap.get(line.journalEntryId);
    if (!je) continue;
    if (!includeClosing && je.voucherType === 'CLOSING') continue;

    if (filters.branchId && (line.branchId || je.branchId) !== filters.branchId) continue;
    if (filters.costCenterId && line.costCenterId !== filters.costCenterId) continue;
    if (filters.profitCenterId && line.profitCenterId !== filters.profitCenterId) continue;

    const d = Number(line.debit || 0);
    const c = Number(line.credit || 0);

    if (effectiveTo && je.entryDate > effectiveTo) continue;

    if (effectiveFrom && je.entryDate < effectiveFrom) {
      // If FY has an explicit opening snapshot and entry is prior to FY startDate, it's already in the snapshot
      if (fy && fyOpenRows.length > 0 && je.entryDate < fy.startDate) {
        continue;
      }
      const cur = openingMap.get(line.accountId);
      if (cur) {
        cur.debit = round2(cur.debit + d);
        cur.credit = round2(cur.credit + c);
      }
      continue;
    }

    const pCur = periodMap.get(line.accountId);
    if (pCur) {
      pCur.debit = round2(pCur.debit + d);
      pCur.credit = round2(pCur.credit + c);
    }
  }

  let totalOpeningDebit = 0;
  let totalOpeningCredit = 0;
  let totalPeriodDebit = 0;
  let totalPeriodCredit = 0;
  let totalClosingDebit = 0;
  let totalClosingCredit = 0;

  const rows = coa.map((acc: any) => {
    const op = openingMap.get(acc.id) || { debit: 0, credit: 0 };
    const pr = periodMap.get(acc.id) || { debit: 0, credit: 0 };

    const opNet = round2(op.debit - op.credit);
    const openingDebit = opNet > 0 ? opNet : 0;
    const openingCredit = opNet < 0 ? Math.abs(opNet) : 0;

    const grossDebit = round2(openingDebit + pr.debit);
    const grossCredit = round2(openingCredit + pr.credit);
    const netDrMinusCr = round2(grossDebit - grossCredit);

    const closingDebit = netDrMinusCr > 0 ? netDrMinusCr : 0;
    const closingCredit = netDrMinusCr < 0 ? Math.abs(netDrMinusCr) : 0;

    totalOpeningDebit = round2(totalOpeningDebit + openingDebit);
    totalOpeningCredit = round2(totalOpeningCredit + openingCredit);
    totalPeriodDebit = round2(totalPeriodDebit + pr.debit);
    totalPeriodCredit = round2(totalPeriodCredit + pr.credit);
    totalClosingDebit = round2(totalClosingDebit + closingDebit);
    totalClosingCredit = round2(totalClosingCredit + closingCredit);

    const naturalBalance = isDebitNormalAccount(acc.accountType) ? netDrMinusCr : round2(-netDrMinusCr);

    return {
      ...acc,
      statementGroup: inferStatementGroup(acc),
      cashFlowCategory: inferCashFlowCategory(acc),
      openingDebit,
      openingCredit,
      periodDebit: pr.debit,
      periodCredit: pr.credit,
      closingDebit,
      closingCredit,
      totalDebit: grossDebit,
      totalCredit: grossCredit,
      netBalance: netDrMinusCr,
      naturalBalance,
    };
  });

  return {
    scope: 'COMPANY',
    financialYear: fy,
    effectiveFrom,
    effectiveTo,
    rows,
    totals: {
      openingDebit: totalOpeningDebit,
      openingCredit: totalOpeningCredit,
      periodDebit: totalPeriodDebit,
      periodCredit: totalPeriodCredit,
      closingDebit: totalClosingDebit,
      closingCredit: totalClosingCredit,
      totalDebit: round2(totalOpeningDebit + totalPeriodDebit),
      totalCredit: round2(totalOpeningCredit + totalPeriodCredit),
      difference: round2(totalClosingDebit - totalClosingCredit),
      isBalanced: Math.abs(totalClosingDebit - totalClosingCredit) < 0.01,
    },
  };
}

export async function computeProfitAndLoss(tx: any, companyId: string, filters: StatementFilters = {}) {
  // P&L reports period activity excluding year-end CLOSING vouchers so closed years preserve revenue/expense reporting
  const tb = await computeTrialBalance(tx, companyId, { ...filters, includeClosingEntries: false });

  const revenueItems: any[] = [];
  const cogsItems: any[] = [];
  const operatingExpenseItems: any[] = [];
  const taxExpenseItems: any[] = [];

  for (const r of tb.rows) {
    if (r.accountType !== 'INCOME' && r.accountType !== 'EXPENSE') continue;
    // When scoped to a FY or date range, P&L measures period activity (not prior carried-forward balances)
    const usePeriodOnly = Boolean(filters.financialYearId || filters.fromDate || filters.toDate || filters.branchId || filters.costCenterId || filters.profitCenterId);
    const amount = usePeriodOnly
      ? isDebitNormalAccount(r.accountType)
        ? round2(r.periodDebit - r.periodCredit)
        : round2(r.periodCredit - r.periodDebit)
      : r.naturalBalance;

    const item = {
      accountId: r.id,
      accountCode: r.accountCode,
      accountName: r.accountName,
      accountType: r.accountType,
      subType: r.subType,
      statementGroup: r.statementGroup,
      debit: usePeriodOnly ? r.periodDebit : r.totalDebit,
      credit: usePeriodOnly ? r.periodCredit : r.totalCredit,
      amount,
    };

    if (r.accountType === 'INCOME') {
      revenueItems.push(item);
    } else if (r.statementGroup === 'COGS') {
      cogsItems.push(item);
    } else if (r.statementGroup === 'TAX_EXPENSE') {
      taxExpenseItems.push(item);
    } else {
      operatingExpenseItems.push(item);
    }
  }

  const totalRevenue = round2(revenueItems.reduce((s, i) => s + i.amount, 0));
  const totalCogs = round2(cogsItems.reduce((s, i) => s + i.amount, 0));
  const grossProfit = round2(totalRevenue - totalCogs);
  const grossMarginPct = totalRevenue > 0 ? round2((grossProfit / totalRevenue) * 100) : 0;
  const totalOperatingExpenses = round2(operatingExpenseItems.reduce((s, i) => s + i.amount, 0));
  const operatingProfit = round2(grossProfit - totalOperatingExpenses);
  const totalTaxExpense = round2(taxExpenseItems.reduce((s, i) => s + i.amount, 0));
  const netProfit = round2(operatingProfit - totalTaxExpense);
  const netMarginPct = totalRevenue > 0 ? round2((netProfit / totalRevenue) * 100) : 0;

  return {
    scope: 'COMPANY',
    financialYear: tb.financialYear,
    effectiveFrom: tb.effectiveFrom,
    effectiveTo: tb.effectiveTo,
    revenueItems,
    cogsItems,
    operatingExpenseItems,
    taxExpenseItems,
    summary: {
      totalRevenue,
      totalCogs,
      grossProfit,
      grossMarginPct,
      totalOperatingExpenses,
      operatingProfit,
      totalTaxExpense,
      netProfit,
      netMarginPct,
    },
  };
}

export async function computeBalanceSheet(tx: any, companyId: string, filters: StatementFilters = {}) {
  // Balance Sheet includes CLOSING entries up to asOfDate so Retained Earnings absorbs closed years cleanly
  const tb = await computeTrialBalance(tx, companyId, { ...filters, includeClosingEntries: true });

  const currentAssets: any[] = [];
  const fixedAssets: any[] = [];
  const currentLiabilities: any[] = [];
  const longTermLiabilities: any[] = [];
  const equityItems: any[] = [];

  let unclosedIncome = 0;
  let unclosedExpense = 0;

  for (const r of tb.rows) {
    if (r.accountType === 'INCOME') {
      unclosedIncome = round2(unclosedIncome + (r.closingCredit - r.closingDebit));
      continue;
    }
    if (r.accountType === 'EXPENSE') {
      unclosedExpense = round2(unclosedExpense + (r.closingDebit - r.closingCredit));
      continue;
    }

    const item = {
      accountId: r.id,
      accountCode: r.accountCode,
      accountName: r.accountName,
      accountType: r.accountType,
      subType: r.subType,
      statementGroup: r.statementGroup,
      balance: r.naturalBalance,
    };

    if (r.accountType === 'ASSET') {
      if (r.statementGroup === 'FIXED_ASSET') fixedAssets.push(item);
      else currentAssets.push(item);
    } else if (r.accountType === 'LIABILITY') {
      if (r.statementGroup === 'LONG_TERM_LIABILITY') longTermLiabilities.push(item);
      else currentLiabilities.push(item);
    } else if (r.accountType === 'EQUITY') {
      equityItems.push(item);
    }
  }

  const currentPeriodEarnings = round2(unclosedIncome - unclosedExpense);
  const totalCurrentAssets = round2(currentAssets.reduce((s, i) => s + i.balance, 0));
  const totalFixedAssets = round2(fixedAssets.reduce((s, i) => s + i.balance, 0));
  const totalAssets = round2(totalCurrentAssets + totalFixedAssets);

  const totalCurrentLiabilities = round2(currentLiabilities.reduce((s, i) => s + i.balance, 0));
  const totalLongTermLiabilities = round2(longTermLiabilities.reduce((s, i) => s + i.balance, 0));
  const totalLiabilities = round2(totalCurrentLiabilities + totalLongTermLiabilities);

  const totalPostedEquity = round2(equityItems.reduce((s, i) => s + i.balance, 0));
  const totalEquity = round2(totalPostedEquity + currentPeriodEarnings);
  const totalLiabilitiesAndEquity = round2(totalLiabilities + totalEquity);

  return {
    scope: 'COMPANY',
    financialYear: tb.financialYear,
    asOfDate: tb.effectiveTo || todayIsoPKT(),
    currentAssets,
    fixedAssets,
    currentLiabilities,
    longTermLiabilities,
    equityItems,
    currentPeriodEarnings,
    summary: {
      totalCurrentAssets,
      totalFixedAssets,
      totalAssets,
      totalCurrentLiabilities,
      totalLongTermLiabilities,
      totalLiabilities,
      totalPostedEquity,
      currentPeriodEarnings,
      totalEquity,
      totalLiabilitiesAndEquity,
      difference: round2(totalAssets - totalLiabilitiesAndEquity),
      isBalanced: Math.abs(totalAssets - totalLiabilitiesAndEquity) < 0.01,
    },
  };
}

export async function computeCashFlowStatement(tx: any, companyId: string, filters: StatementFilters = {}) {
  const coa = await tx.select().from(accounts).where(eq(accounts.companyId, companyId));
  const accMap = new Map<string, any>(coa.map((a: any) => [a.id, a]));
  const cashAccIds = new Set<string>(
    coa.filter((a: any) => a.subType === 'CASH' || a.subType === 'BANK').map((a: any) => a.id)
  );

  let fy: any = null;
  if (filters.financialYearId) {
    const [found] = await tx
      .select()
      .from(financialYears)
      .where(and(eq(financialYears.id, filters.financialYearId), eq(financialYears.companyId, companyId)))
      .limit(1);
    if (!found) throw new HttpError(404, 'Financial Year not found.');
    fy = found;
  }

  const fromDate = filters.fromDate || fy?.startDate || null;
  const toDate = filters.toDate || filters.asOfDate || fy?.endDate || null;

  // Compute exact Opening Cash & Bank balance via Trial Balance up to day before fromDate
  let openingCashBalance = 0;
  if (fromDate) {
    const preTb = await computeTrialBalance(tx, companyId, {
      financialYearId: fy?.id,
      toDate: addDays(fromDate, -1),
      branchId: filters.branchId,
      costCenterId: filters.costCenterId,
      profitCenterId: filters.profitCenterId,
    });
    // If fromDate === fy.startDate, preTb.toDate < fy.startDate gives opening snapshot balances
    if (fy && fromDate <= fy.startDate) {
      const fyOpenTb = await computeTrialBalance(tx, companyId, {
        financialYearId: fy.id,
        fromDate: fy.startDate,
        toDate: fy.endDate,
        branchId: filters.branchId,
        costCenterId: filters.costCenterId,
        profitCenterId: filters.profitCenterId,
      });
      openingCashBalance = round2(
        fyOpenTb.rows
          .filter((r: any) => r.subType === 'CASH' || r.subType === 'BANK')
          .reduce((s: number, r: any) => s + (r.openingDebit - r.openingCredit), 0)
      );
    } else {
      openingCashBalance = round2(
        preTb.rows
          .filter((r: any) => r.subType === 'CASH' || r.subType === 'BANK')
          .reduce((s: number, r: any) => s + r.naturalBalance, 0)
      );
    }
  } else if (!filters.branchId && !filters.costCenterId && !filters.profitCenterId) {
    openingCashBalance = round2(
      coa
        .filter((a: any) => a.subType === 'CASH' || a.subType === 'BANK')
        .reduce((s: number, a: any) => s + Number(a.openingBalance || 0), 0)
    );
  }

  const entries = await tx
    .select()
    .from(journalEntries)
    .where(and(eq(journalEntries.companyId, companyId), inArray(journalEntries.status, ['POSTED', 'REVERSED'])))
    .orderBy(asc(journalEntries.entryDate), asc(journalEntries.createdAt));

  const lines = await tx.select().from(journalEntryLines).where(eq(journalEntryLines.companyId, companyId));
  const linesByEntry = new Map<string, any[]>();
  for (const l of lines) {
    const arr = linesByEntry.get(l.journalEntryId) || [];
    arr.push(l);
    linesByEntry.set(l.journalEntryId, arr);
  }

  const operatingBuckets = new Map<string, { label: string; amount: number; count: number }>();
  const investingBuckets = new Map<string, { label: string; amount: number; count: number }>();
  const financingBuckets = new Map<string, { label: string; amount: number; count: number }>();
  let internalContraVolume = 0;

  const addBucket = (map: Map<string, any>, key: string, label: string, amt: number) => {
    const cur = map.get(key) || { label, amount: 0, count: 0 };
    cur.amount = round2(cur.amount + amt);
    cur.count += 1;
    map.set(key, cur);
  };

  for (const je of entries) {
    if (fromDate && je.entryDate < fromDate) continue;
    if (toDate && je.entryDate > toDate) continue;

    const jeLines = (linesByEntry.get(je.id) || []).filter((l) => {
      if (filters.branchId && (l.branchId || je.branchId) !== filters.branchId) return false;
      if (filters.costCenterId && l.costCenterId !== filters.costCenterId) return false;
      if (filters.profitCenterId && l.profitCenterId !== filters.profitCenterId) return false;
      return true;
    });

    const cashLines = jeLines.filter((l) => cashAccIds.has(l.accountId));
    if (cashLines.length === 0) continue;

    const cashDelta = round2(
      cashLines.reduce((s, l) => s + Number(l.debit || 0) - Number(l.credit || 0), 0)
    );
    if (Math.abs(cashDelta) < 0.01) {
      const moved = round2(cashLines.reduce((s, l) => s + Number(l.debit || 0), 0));
      internalContraVolume = round2(internalContraVolume + moved);
      continue;
    }

    const counterpartLines = jeLines.filter((l) => !cashAccIds.has(l.accountId));
    if (counterpartLines.length === 0) continue;

    // Classify cash flow proportionally across counterpart accounts
    const totalCounterWeight = counterpartLines.reduce(
      (s, l) => s + Math.abs(Number(l.debit || 0) - Number(l.credit || 0)),
      0
    );

    for (const cp of counterpartLines) {
      const acc = accMap.get(cp.accountId);
      if (!acc) continue;
      const weight =
        totalCounterWeight > 0
          ? Math.abs(Number(cp.debit || 0) - Number(cp.credit || 0)) / totalCounterWeight
          : 1 / counterpartLines.length;
      const share = round2(cashDelta * weight);
      if (Math.abs(share) < 0.005) continue;

      const cfCat = inferCashFlowCategory(acc);
      const bucketKey = `${acc.accountCode}-${acc.accountName}`;
      const bucketLabel = `${acc.accountCode} · ${acc.accountName}`;

      if (cfCat === 'INVESTING') {
        addBucket(investingBuckets, bucketKey, bucketLabel, share);
      } else if (cfCat === 'FINANCING') {
        addBucket(financingBuckets, bucketKey, bucketLabel, share);
      } else {
        addBucket(operatingBuckets, bucketKey, bucketLabel, share);
      }
    }
  }

  const operatingItems = Array.from(operatingBuckets.values());
  const investingItems = Array.from(investingBuckets.values());
  const financingItems = Array.from(financingBuckets.values());

  const netOperatingCash = round2(operatingItems.reduce((s, i) => s + i.amount, 0));
  const netInvestingCash = round2(investingItems.reduce((s, i) => s + i.amount, 0));
  const netFinancingCash = round2(financingItems.reduce((s, i) => s + i.amount, 0));
  const netCashChange = round2(netOperatingCash + netInvestingCash + netFinancingCash);

  const closingTb = await computeTrialBalance(tx, companyId, {
    financialYearId: fy?.id,
    fromDate: fy?.startDate,
    toDate: toDate || fy?.endDate,
    branchId: filters.branchId,
    costCenterId: filters.costCenterId,
    profitCenterId: filters.profitCenterId,
  });
  const closingCashBalance = round2(
    closingTb.rows
      .filter((r: any) => r.subType === 'CASH' || r.subType === 'BANK')
      .reduce((s: number, r: any) => s + r.naturalBalance, 0)
  );
  const reconciledClosingCash = round2(openingCashBalance + netCashChange);

  return {
    scope: 'COMPANY',
    financialYear: fy,
    fromDate,
    toDate,
    operatingItems,
    investingItems,
    financingItems,
    summary: {
      openingCashBalance,
      netOperatingCash,
      netInvestingCash,
      netFinancingCash,
      netCashChange,
      reconciledClosingCash,
      closingCashBalance,
      internalContraVolume,
      cashVariance: round2(closingCashBalance - reconciledClosingCash),
    },
  };
}

export async function computeGeneralLedger(
  tx: any,
  companyId: string,
  filters: StatementFilters & { accountId?: string; voucherType?: string; search?: string }
) {
  const coa = await tx.select().from(accounts).where(eq(accounts.companyId, companyId)).orderBy(asc(accounts.accountCode));
  const accMap = new Map<string, any>(coa.map((a: any) => [a.id, a]));
  const branchRows = await tx.select().from(branches).where(eq(branches.companyId, companyId));
  const branchMap = new Map<string, any>(branchRows.map((b: any) => [b.id, b.name]));
  const ccRows = await tx.select().from(costCenters).where(eq(costCenters.companyId, companyId));
  const ccMap = new Map<string, any>(ccRows.map((c: any) => [c.id, `${c.code} · ${c.name}`]));
  const pcRows = await tx.select().from(profitCenters).where(eq(profitCenters.companyId, companyId));
  const pcMap = new Map<string, any>(pcRows.map((p: any) => [p.id, `${p.code} · ${p.name}`]));

  const tbPre = await computeTrialBalance(tx, companyId, {
    financialYearId: filters.financialYearId,
    fromDate: filters.fromDate,
    toDate: filters.toDate,
    branchId: filters.branchId,
    costCenterId: filters.costCenterId,
    profitCenterId: filters.profitCenterId,
  });

  const openingByAcc = new Map<string, number>();
  for (const r of tbPre.rows) {
    openingByAcc.set(r.id, round2(r.openingDebit - r.openingCredit));
  }

  const entries = await tx
    .select()
    .from(journalEntries)
    .where(and(eq(journalEntries.companyId, companyId), inArray(journalEntries.status, ['POSTED', 'REVERSED'])))
    .orderBy(asc(journalEntries.entryDate), asc(journalEntries.createdAt));
  const entryMap = new Map<string, any>(entries.map((e: any) => [e.id, e]));

  const lines = await tx.select().from(journalEntryLines).where(eq(journalEntryLines.companyId, companyId));

  const targetAcc = filters.accountId ? accMap.get(filters.accountId) : null;
  if (filters.accountId && !targetAcc) {
    throw new HttpError(404, 'Ledger account not found.');
  }

  const openingSigned = filters.accountId
    ? openingByAcc.get(filters.accountId) || 0
    : round2(Array.from(openingByAcc.values()).reduce((s, v) => s + v, 0));

  const runningByAccount = new Map<string, number>(openingByAcc);
  let singleRunning = openingSigned;

  const matchedLines: any[] = [];
  for (const l of lines) {
    const je = entryMap.get(l.journalEntryId);
    if (!je) continue;
    if (filters.accountId && l.accountId !== filters.accountId) continue;
    if (tbPre.effectiveFrom && je.entryDate < tbPre.effectiveFrom) continue;
    if (tbPre.effectiveTo && je.entryDate > tbPre.effectiveTo) continue;
    if (filters.branchId && (l.branchId || je.branchId) !== filters.branchId) continue;
    if (filters.costCenterId && l.costCenterId !== filters.costCenterId) continue;
    if (filters.profitCenterId && l.profitCenterId !== filters.profitCenterId) continue;
    if (filters.voucherType && je.voucherType !== filters.voucherType) continue;

    const acc = accMap.get(l.accountId);
    if (!acc) continue;

    if (filters.search) {
      const q = filters.search.trim().toLowerCase();
      const hay = `${je.voucherNumber} ${je.description} ${l.narration || ''} ${acc.accountCode} ${acc.accountName}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }

    matchedLines.push({ line: l, je, acc });
  }

  matchedLines.sort((a, b) => {
    if (a.je.entryDate !== b.je.entryDate) return a.je.entryDate < b.je.entryDate ? -1 : 1;
    return new Date(a.je.createdAt).getTime() - new Date(b.je.createdAt).getTime();
  });

  let totalDebit = 0;
  let totalCredit = 0;

  const ledgerRows = matchedLines.map(({ line, je, acc }) => {
    const debit = round2(Number(line.debit || 0));
    const credit = round2(Number(line.credit || 0));
    totalDebit = round2(totalDebit + debit);
    totalCredit = round2(totalCredit + credit);

    const delta = round2(debit - credit);
    let runningBalance: number;
    if (filters.accountId) {
      singleRunning = round2(singleRunning + delta);
      runningBalance = isDebitNormalAccount(acc.accountType) ? singleRunning : round2(-singleRunning);
    } else {
      const prev = runningByAccount.get(acc.id) || 0;
      const next = round2(prev + delta);
      runningByAccount.set(acc.id, next);
      runningBalance = isDebitNormalAccount(acc.accountType) ? next : round2(-next);
    }

    const effBranchId = line.branchId || je.branchId;
    return {
      lineId: line.id,
      journalEntryId: je.id,
      entryDate: je.entryDate,
      voucherNumber: je.voucherNumber,
      voucherType: je.voucherType,
      status: je.status,
      reversedEntryId: je.reversedEntryId,
      accountId: acc.id,
      accountCode: acc.accountCode,
      accountName: acc.accountName,
      accountType: acc.accountType,
      branchId: effBranchId,
      branchName: effBranchId ? branchMap.get(effBranchId) || '—' : 'Head Office / Shared',
      costCenterId: line.costCenterId,
      costCenterName: line.costCenterId ? ccMap.get(line.costCenterId) || '—' : '—',
      profitCenterId: line.profitCenterId,
      profitCenterName: line.profitCenterId ? pcMap.get(line.profitCenterId) || '—' : '—',
      partyType: line.partyType,
      narration: line.narration || je.description,
      debit,
      credit,
      runningBalance,
      isReconciled: Boolean(line.isReconciled),
    };
  });

  const displayOpening =
    targetAcc && !isDebitNormalAccount(targetAcc.accountType) ? round2(-openingSigned) : openingSigned;
  const closingBalance = filters.accountId
    ? targetAcc && !isDebitNormalAccount(targetAcc.accountType)
      ? round2(-singleRunning)
      : singleRunning
    : round2(openingSigned + totalDebit - totalCredit);

  return {
    account: targetAcc,
    effectiveFrom: tbPre.effectiveFrom,
    effectiveTo: tbPre.effectiveTo,
    openingBalance: displayOpening,
    totalDebit,
    totalCredit,
    closingBalance,
    rows: ledgerRows,
  };
}

export async function closeFinancialYearAndCarryForward(
  tx: any,
  params: {
    companyId: string;
    financialYearId: string;
    userId: string;
    retainedEarningsAccountId?: string;
    notes?: string;
    carryForward?: boolean;
    targetFinancialYearId?: string;
    nextFyLabel?: string;
    nextStartDate?: string;
    nextEndDate?: string;
  }
) {
  const [fy] = await tx
    .select()
    .from(financialYears)
    .where(and(eq(financialYears.id, params.financialYearId), eq(financialYears.companyId, params.companyId)))
    .for('update');

  if (!fy) throw new HttpError(404, 'Financial Year not found.');
  if (fy.isClosed) {
    throw new HttpError(400, `Financial Year "${fy.label}" is already closed.`);
  }

  // Ensure all periods for this FY are generated & closed atomically
  await generatePeriodsForFinancialYear(tx, params.companyId, fy.id);
  await tx
    .update(accountingPeriods)
    .set({
      status: 'CLOSED',
      closedBy: params.userId,
      closedAt: new Date(),
      closingNotes: params.notes || `Auto-closed with Financial Year ${fy.label}`,
      updatedAt: new Date(),
    })
    .where(and(eq(accountingPeriods.companyId, params.companyId), eq(accountingPeriods.financialYearId, fy.id)));

  // Compute P&L account balances for the closing year
  const pnlTb = await computeTrialBalance(tx, params.companyId, {
    financialYearId: fy.id,
    includeClosingEntries: false,
  });

  let retainedAcc: any = null;
  if (params.retainedEarningsAccountId) {
    const [foundAcc] = await tx
      .select()
      .from(accounts)
      .where(and(eq(accounts.id, params.retainedEarningsAccountId), eq(accounts.companyId, params.companyId)))
      .limit(1);
    if (!foundAcc || foundAcc.accountType !== 'EQUITY') {
      throw new HttpError(400, 'Retained Earnings account must be a valid EQUITY account of the active company.');
    }
    retainedAcc = foundAcc;
  } else {
    retainedAcc = await ensureAccountByCode(tx, params.companyId, {
      accountCode: '3020',
      accountName: 'Retained Earnings',
      accountType: 'EQUITY',
      subType: 'GENERAL',
      statementGroup: 'EQUITY',
      cashFlowCategory: 'FINANCING',
    });
  }

  const closingLines: any[] = [];
  let totalIncomeClosed = 0;
  let totalExpenseClosed = 0;

  for (const row of pnlTb.rows) {
    if (row.accountType === 'INCOME') {
      const creditBal = round2(row.periodCredit - row.periodDebit);
      if (Math.abs(creditBal) >= 0.01) {
        totalIncomeClosed = round2(totalIncomeClosed + creditBal);
        closingLines.push({
          accountId: row.id,
          debit: creditBal > 0 ? creditBal : 0,
          credit: creditBal < 0 ? Math.abs(creditBal) : 0,
          narration: `Year-end close ${fy.label}: ${row.accountCode} ${row.accountName}`,
        });
      }
    } else if (row.accountType === 'EXPENSE') {
      const debitBal = round2(row.periodDebit - row.periodCredit);
      if (Math.abs(debitBal) >= 0.01) {
        totalExpenseClosed = round2(totalExpenseClosed + debitBal);
        closingLines.push({
          accountId: row.id,
          debit: debitBal < 0 ? Math.abs(debitBal) : 0,
          credit: debitBal > 0 ? debitBal : 0,
          narration: `Year-end close ${fy.label}: ${row.accountCode} ${row.accountName}`,
        });
      }
    }
  }

  const netProfit = round2(totalIncomeClosed - totalExpenseClosed);
  let closingJe: any = null;

  if (closingLines.length > 0 && Math.abs(netProfit) >= 0.01) {
    closingLines.push({
      accountId: retainedAcc.id,
      debit: netProfit < 0 ? Math.abs(netProfit) : 0,
      credit: netProfit > 0 ? netProfit : 0,
      narration: `Net ${netProfit >= 0 ? 'Profit' : 'Loss'} transferred to ${retainedAcc.accountName} for ${fy.label}`,
    });

    closingJe = await postJournalEntry(tx, {
      companyId: params.companyId,
      voucherType: 'CLOSING',
      entryDate: fy.endDate,
      description: `Financial Year Closing Entry (${fy.label}) — Net Profit Rs. ${netProfit.toFixed(2)}`,
      referenceType: 'FINANCIAL_YEAR_CLOSING',
      referenceId: fy.id,
      createdBy: params.userId,
      lines: closingLines,
      allowClosedPeriodBypass: true,
    });
  } else if (closingLines.length >= 2) {
    // Income === Expense exactly -> still zero out both sides cleanly
    closingJe = await postJournalEntry(tx, {
      companyId: params.companyId,
      voucherType: 'CLOSING',
      entryDate: fy.endDate,
      description: `Financial Year Closing Entry (${fy.label}) — Breakeven`,
      referenceType: 'FINANCIAL_YEAR_CLOSING',
      referenceId: fy.id,
      createdBy: params.userId,
      lines: closingLines,
      allowClosedPeriodBypass: true,
    });
  }

  const [closedFy] = await tx
    .update(financialYears)
    .set({
      isClosed: true,
      closedAt: new Date(),
      closedBy: params.userId,
      closingJournalEntryId: closingJe?.id ?? null,
      closingNetProfit: netProfit.toFixed(2),
      notes: params.notes ?? fy.notes,
    })
    .where(eq(financialYears.id, fy.id))
    .returning();

  let carryForwardResult: any = null;
  if (params.carryForward) {
    carryForwardResult = await carryForwardOpeningBalances(tx, {
      companyId: params.companyId,
      sourceFinancialYearId: fy.id,
      targetFinancialYearId: params.targetFinancialYearId,
      nextFyLabel: params.nextFyLabel,
      nextStartDate: params.nextStartDate,
      nextEndDate: params.nextEndDate,
      userId: params.userId,
    });
  }

  return {
    financialYear: carryForwardResult?.sourceFinancialYear ?? closedFy,
    closingJournalEntry: closingJe,
    netProfit,
    carryForward: carryForwardResult,
  };
}

export async function carryForwardOpeningBalances(
  tx: any,
  params: {
    companyId: string;
    sourceFinancialYearId: string;
    targetFinancialYearId?: string;
    nextFyLabel?: string;
    nextStartDate?: string;
    nextEndDate?: string;
    userId: string;
  }
) {
  const [sourceFy] = await tx
    .select()
    .from(financialYears)
    .where(and(eq(financialYears.id, params.sourceFinancialYearId), eq(financialYears.companyId, params.companyId)))
    .for('update');

  if (!sourceFy) throw new HttpError(404, 'Source Financial Year not found.');
  if (!sourceFy.isClosed) {
    throw new HttpError(400, 'Financial Year must be closed before carrying forward opening balances.');
  }

  let targetFy: any = null;
  if (params.targetFinancialYearId) {
    const [found] = await tx
      .select()
      .from(financialYears)
      .where(and(eq(financialYears.id, params.targetFinancialYearId), eq(financialYears.companyId, params.companyId)))
      .limit(1);
    if (!found) throw new HttpError(404, 'Target Financial Year not found.');
    if (found.id === sourceFy.id) {
      throw new HttpError(400, 'Target Financial Year must differ from the closed Financial Year.');
    }
    if (found.isClosed) {
      throw new HttpError(400, 'Cannot carry forward opening balances into an already closed Financial Year.');
    }
    targetFy = found;
  } else {
    const defaultStart = addDays(sourceFy.endDate, 1);
    const startYear = Number(defaultStart.slice(0, 4));
    const endYear = startYear + 1;
    const defaultEnd = `${endYear}-${sourceFy.endDate.slice(5)}`;
    const nextStart = params.nextStartDate || defaultStart;
    const nextEnd = params.nextEndDate || defaultEnd;
    const nextLabel = params.nextFyLabel || `FY ${startYear}-${String(endYear).slice(-2)}`;

    const [existingNext] = await tx
      .select()
      .from(financialYears)
      .where(and(eq(financialYears.companyId, params.companyId), eq(financialYears.label, nextLabel)))
      .limit(1);

    if (existingNext) {
      targetFy = existingNext;
    } else {
      const [created] = await tx
        .insert(financialYears)
        .values({
          companyId: params.companyId,
          label: nextLabel,
          startDate: nextStart,
          endDate: nextEnd,
          isClosed: false,
        })
        .returning();
      targetFy = created;
    }
  }

  await generatePeriodsForFinancialYear(tx, params.companyId, targetFy.id);

  // Compute post-closing ending Trial Balance of sourceFy
  const endTb = await computeTrialBalance(tx, params.companyId, {
    financialYearId: sourceFy.id,
    includeClosingEntries: true,
  });

  const carriedRows: any[] = [];
  let totalOpeningDebit = 0;
  let totalOpeningCredit = 0;

  for (const row of endTb.rows) {
    const isBalanceSheetAccount =
      row.accountType === 'ASSET' || row.accountType === 'LIABILITY' || row.accountType === 'EQUITY';
    const openDr = isBalanceSheetAccount ? row.closingDebit : 0;
    const openCr = isBalanceSheetAccount ? row.closingCredit : 0;

    totalOpeningDebit = round2(totalOpeningDebit + openDr);
    totalOpeningCredit = round2(totalOpeningCredit + openCr);

    await tx
      .insert(financialYearOpeningBalances)
      .values({
        companyId: params.companyId,
        financialYearId: targetFy.id,
        accountId: row.id,
        sourceFinancialYearId: sourceFy.id,
        openingDebit: openDr.toFixed(2),
        openingCredit: openCr.toFixed(2),
        isCarriedForward: true,
        carriedForwardAt: new Date(),
        createdBy: params.userId,
      })
      .onConflictDoUpdate({
        target: [financialYearOpeningBalances.financialYearId, financialYearOpeningBalances.accountId],
        set: {
          sourceFinancialYearId: sourceFy.id,
          openingDebit: openDr.toFixed(2),
          openingCredit: openCr.toFixed(2),
          isCarriedForward: true,
          carriedForwardAt: new Date(),
          createdBy: params.userId,
        },
      });

    if (openDr > 0 || openCr > 0) {
      carriedRows.push({
        accountId: row.id,
        accountCode: row.accountCode,
        accountName: row.accountName,
        accountType: row.accountType,
        openingDebit: openDr,
        openingCredit: openCr,
      });
    }
  }

  const [updatedSource] = await tx
    .update(financialYears)
    .set({
      carryForwardCompleted: true,
      carriedForwardToFyId: targetFy.id,
    })
    .where(eq(financialYears.id, sourceFy.id))
    .returning();

  return {
    sourceFinancialYear: updatedSource,
    targetFinancialYear: targetFy,
    accountsCarriedCount: carriedRows.length,
    totalOpeningDebit,
    totalOpeningCredit,
    isBalanced: Math.abs(totalOpeningDebit - totalOpeningCredit) < 0.01,
    carriedRows,
  };
}

export async function computeBranchWiseFinancialReport(
  tx: any,
  tenant: TenantContext,
  filters: StatementFilters = {}
) {
  const cid = tenant.companyId;
  const branchScoped = isBranchScopedRole(tenant);
  if (branchScoped && filters.branchId && tenant.branchId && filters.branchId !== tenant.branchId) {
    throw new HttpError(403, 'Forbidden: Cross-branch financial report access denied.');
  }

  const allBranches = await tx.select().from(branches).where(eq(branches.companyId, cid)).orderBy(asc(branches.name));
  const scopedBranches =
    branchScoped && tenant.branchId
      ? allBranches.filter((b: any) => b.id === tenant.branchId)
      : filters.branchId
        ? allBranches.filter((b: any) => b.id === filters.branchId)
        : allBranches;

  const branchReports: any[] = [];
  for (const br of scopedBranches) {
    const pnl = await computeProfitAndLoss(tx, cid, {
      ...filters,
      branchId: br.id,
    });
    const tb = await computeTrialBalance(tx, cid, {
      ...filters,
      branchId: br.id,
      includeClosingEntries: false,
    });
    const cashNetFlow = round2(
      tb.rows
        .filter((r: any) => r.subType === 'CASH' || r.subType === 'BANK')
        .reduce((s: number, r: any) => s + r.periodDebit - r.periodCredit, 0)
    );
    const arActivity = round2(
      tb.rows.filter((r: any) => r.subType === 'AR').reduce((s: number, r: any) => s + r.periodDebit - r.periodCredit, 0)
    );
    const apActivity = round2(
      tb.rows.filter((r: any) => r.subType === 'AP').reduce((s: number, r: any) => s + r.periodCredit - r.periodDebit, 0)
    );

    branchReports.push({
      branchId: br.id,
      branchCode: br.code,
      branchName: br.name,
      city: br.city,
      revenue: pnl.summary.totalRevenue,
      cogs: pnl.summary.totalCogs,
      grossProfit: pnl.summary.grossProfit,
      operatingExpenses: pnl.summary.totalOperatingExpenses,
      netProfit: pnl.summary.netProfit,
      cashNetFlow,
      arActivity,
      apActivity,
      totalDebits: tb.totals.periodDebit,
      totalCredits: tb.totals.periodCredit,
    });
  }

  return {
    scope: 'COMPANY_BRANCHES',
    effectiveFrom: filters.fromDate || null,
    effectiveTo: filters.toDate || filters.asOfDate || null,
    branches: branchReports,
    totals: {
      revenue: round2(branchReports.reduce((s, b) => s + b.revenue, 0)),
      cogs: round2(branchReports.reduce((s, b) => s + b.cogs, 0)),
      grossProfit: round2(branchReports.reduce((s, b) => s + b.grossProfit, 0)),
      operatingExpenses: round2(branchReports.reduce((s, b) => s + b.operatingExpenses, 0)),
      netProfit: round2(branchReports.reduce((s, b) => s + b.netProfit, 0)),
      cashNetFlow: round2(branchReports.reduce((s, b) => s + b.cashNetFlow, 0)),
    },
  };
}

export async function computeConsolidatedFinancialStatements(
  tenant: TenantContext,
  allCompaniesInOrg: any[],
  filters: StatementFilters & { companyIds?: string[] }
) {
  if (!tenant.isSuperAdmin && tenant.roleCode !== 'GROUP_ADMIN') {
    throw new HttpError(
      403,
      'Forbidden: Consolidated multi-company financial statements require Super Admin or Group Admin authorization.'
    );
  }

  const authorizedIds = new Set(allCompaniesInOrg.map((c) => c.id));
  let targetCompanies = allCompaniesInOrg;
  if (filters.companyIds && filters.companyIds.length > 0) {
    for (const reqId of filters.companyIds) {
      if (!authorizedIds.has(reqId)) {
        throw new HttpError(403, 'Forbidden: Requested company is outside your organization scope.');
      }
    }
    const reqSet = new Set(filters.companyIds);
    targetCompanies = allCompaniesInOrg.filter((c) => reqSet.has(c.id));
  }

  const companySnapshots: any[] = [];
  const consolidatedCoaMap = new Map<string, any>();

  let consRevenue = 0;
  let consCogs = 0;
  let consOpex = 0;
  let consTaxExp = 0;
  let consAssets = 0;
  let consCurrentAssets = 0;
  let consFixedAssets = 0;
  let consLiabilities = 0;
  let consCurrentLiab = 0;
  let consLongTermLiab = 0;
  let consEquity = 0;
  let consOpeningCash = 0;
  let consOpCash = 0;
  let consInvCash = 0;
  let consFinCash = 0;
  let consClosingCash = 0;

  // Execute each company's statements inside its own strict RLS transaction
  for (const comp of targetCompanies) {
    const snap = await withTenantTx({ companyId: comp.id }, async (tx) => {
      const tb = await computeTrialBalance(tx, comp.id, {
        fromDate: filters.fromDate,
        toDate: filters.toDate,
        asOfDate: filters.asOfDate,
      });
      const pnl = await computeProfitAndLoss(tx, comp.id, {
        fromDate: filters.fromDate,
        toDate: filters.toDate,
      });
      const bs = await computeBalanceSheet(tx, comp.id, {
        asOfDate: filters.asOfDate || filters.toDate,
      });
      const cf = await computeCashFlowStatement(tx, comp.id, {
        fromDate: filters.fromDate,
        toDate: filters.toDate,
      });
      return { tb, pnl, bs, cf };
    });

    consRevenue = round2(consRevenue + snap.pnl.summary.totalRevenue);
    consCogs = round2(consCogs + snap.pnl.summary.totalCogs);
    consOpex = round2(consOpex + snap.pnl.summary.totalOperatingExpenses);
    consTaxExp = round2(consTaxExp + snap.pnl.summary.totalTaxExpense);
    consCurrentAssets = round2(consCurrentAssets + snap.bs.summary.totalCurrentAssets);
    consFixedAssets = round2(consFixedAssets + snap.bs.summary.totalFixedAssets);
    consAssets = round2(consAssets + snap.bs.summary.totalAssets);
    consCurrentLiab = round2(consCurrentLiab + snap.bs.summary.totalCurrentLiabilities);
    consLongTermLiab = round2(consLongTermLiab + snap.bs.summary.totalLongTermLiabilities);
    consLiabilities = round2(consLiabilities + snap.bs.summary.totalLiabilities);
    consEquity = round2(consEquity + snap.bs.summary.totalEquity);
    consOpeningCash = round2(consOpeningCash + snap.cf.summary.openingCashBalance);
    consOpCash = round2(consOpCash + snap.cf.summary.netOperatingCash);
    consInvCash = round2(consInvCash + snap.cf.summary.netInvestingCash);
    consFinCash = round2(consFinCash + snap.cf.summary.netFinancingCash);
    consClosingCash = round2(consClosingCash + snap.cf.summary.closingCashBalance);

    for (const row of snap.tb.rows) {
      const key = `${row.accountCode}::${row.accountType}`;
      const cur = consolidatedCoaMap.get(key) || {
        accountCode: row.accountCode,
        accountName: row.accountName,
        accountType: row.accountType,
        subType: row.subType,
        openingDebit: 0,
        openingCredit: 0,
        periodDebit: 0,
        periodCredit: 0,
        closingDebit: 0,
        closingCredit: 0,
        netBalance: 0,
        byCompany: {} as Record<string, number>,
      };
      cur.openingDebit = round2(cur.openingDebit + row.openingDebit);
      cur.openingCredit = round2(cur.openingCredit + row.openingCredit);
      cur.periodDebit = round2(cur.periodDebit + row.periodDebit);
      cur.periodCredit = round2(cur.periodCredit + row.periodCredit);
      const net = round2(cur.closingDebit - cur.closingCredit + (row.closingDebit - row.closingCredit));
      cur.closingDebit = net > 0 ? net : 0;
      cur.closingCredit = net < 0 ? Math.abs(net) : 0;
      cur.netBalance = net;
      cur.byCompany[comp.code] = row.naturalBalance;
      consolidatedCoaMap.set(key, cur);
    }

    companySnapshots.push({
      companyId: comp.id,
      companyCode: comp.code,
      companyName: comp.name,
      industryType: comp.industryType,
      pnl: snap.pnl.summary,
      balanceSheet: snap.bs.summary,
      cashFlow: snap.cf.summary,
      trialBalanceBalanced: snap.tb.totals.isBalanced,
    });
  }

  const consGrossProfit = round2(consRevenue - consCogs);
  const consNetProfit = round2(consGrossProfit - consOpex - consTaxExp);
  const consolidatedAccounts = Array.from(consolidatedCoaMap.values()).sort((a, b) =>
    a.accountCode.localeCompare(b.accountCode)
  );
  const totalClosingDebit = round2(consolidatedAccounts.reduce((s, r) => s + r.closingDebit, 0));
  const totalClosingCredit = round2(consolidatedAccounts.reduce((s, r) => s + r.closingCredit, 0));

  return {
    scope: 'CONSOLIDATED',
    reportType: 'MULTI_COMPANY_CONSOLIDATED',
    companyCount: targetCompanies.length,
    companies: companySnapshots,
    consolidatedPnl: {
      totalRevenue: consRevenue,
      totalCogs: consCogs,
      grossProfit: consGrossProfit,
      totalOperatingExpenses: consOpex,
      totalTaxExpense: consTaxExp,
      netProfit: consNetProfit,
    },
    consolidatedBalanceSheet: {
      totalCurrentAssets: consCurrentAssets,
      totalFixedAssets: consFixedAssets,
      totalAssets: consAssets,
      totalCurrentLiabilities: consCurrentLiab,
      totalLongTermLiabilities: consLongTermLiab,
      totalLiabilities: consLiabilities,
      totalEquity: consEquity,
      totalLiabilitiesAndEquity: round2(consLiabilities + consEquity),
      isBalanced: Math.abs(consAssets - (consLiabilities + consEquity)) < 0.01,
    },
    consolidatedCashFlow: {
      openingCashBalance: consOpeningCash,
      netOperatingCash: consOpCash,
      netInvestingCash: consInvCash,
      netFinancingCash: consFinCash,
      netCashChange: round2(consOpCash + consInvCash + consFinCash),
      closingCashBalance: consClosingCash,
    },
    consolidatedTrialBalance: {
      rows: consolidatedAccounts,
      totalClosingDebit,
      totalClosingCredit,
      isBalanced: Math.abs(totalClosingDebit - totalClosingCredit) < 0.01,
    },
  };
}

export async function recalculateBankReconciliation(tx: any, companyId: string, reconciliationId: string) {
  const [rec] = await tx
    .select()
    .from(bankReconciliations)
    .where(and(eq(bankReconciliations.id, reconciliationId), eq(bankReconciliations.companyId, companyId)))
    .limit(1);
  if (!rec) throw new HttpError(404, 'Bank reconciliation session not found.');

  const stmtLines = await tx
    .select()
    .from(bankStatementLines)
    .where(and(eq(bankStatementLines.companyId, companyId), eq(bankStatementLines.reconciliationId, rec.id)))
    .orderBy(asc(bankStatementLines.txnDate));

  const tb = await computeTrialBalance(tx, companyId, { toDate: rec.periodEnd });
  const bankAccTb = tb.rows.find((r: any) => r.id === rec.bankAccountId);
  const bookClosingBalance = bankAccTb ? bankAccTb.naturalBalance : 0;

  const bookEntries = await tx
    .select()
    .from(journalEntries)
    .where(
      and(
        eq(journalEntries.companyId, companyId),
        inArray(journalEntries.status, ['POSTED', 'REVERSED']),
        lte(journalEntries.entryDate, rec.periodEnd)
      )
    );
  const bookEntryMap = new Map<string, any>(bookEntries.map((e: any) => [e.id, e]));

  const bookLines = await tx
    .select()
    .from(journalEntryLines)
    .where(and(eq(journalEntryLines.companyId, companyId), eq(journalEntryLines.accountId, rec.bankAccountId)));

  const matchedBookLineIds = new Set<string>(
    stmtLines.filter((s: any) => s.matchedJournalLineId).map((s: any) => s.matchedJournalLineId)
  );

  let unreconciledDeposits = 0; // Book Dr not yet cleared on bank statement
  let unreconciledPayments = 0; // Book Cr not yet cleared on bank statement
  let bankChargesPosted = 0;
  let interestEarnedPosted = 0;

  const enrichedBookLines: any[] = [];
  for (const bl of bookLines) {
    const je = bookEntryMap.get(bl.journalEntryId);
    if (!je) continue;
    const isMatchedHere = matchedBookLineIds.has(bl.id);
    const isCleared = Boolean(bl.isReconciled) || isMatchedHere;
    const dr = Number(bl.debit || 0);
    const cr = Number(bl.credit || 0);
    if (!isCleared) {
      unreconciledDeposits = round2(unreconciledDeposits + dr);
      unreconciledPayments = round2(unreconciledPayments + cr);
    }
    enrichedBookLines.push({
      lineId: bl.id,
      journalEntryId: je.id,
      voucherNumber: je.voucherNumber,
      voucherType: je.voucherType,
      entryDate: je.entryDate,
      narration: bl.narration || je.description,
      debit: dr,
      credit: cr,
      isReconciled: Boolean(bl.isReconciled),
      isMatchedInSession: isMatchedHere,
      bankReconciliationId: bl.bankReconciliationId,
    });
  }

  for (const sl of stmtLines) {
    if (sl.adjustmentJournalEntryId) {
      bankChargesPosted = round2(bankChargesPosted + Number(sl.debitAmount || 0));
      interestEarnedPosted = round2(interestEarnedPosted + Number(sl.creditAmount || 0));
    }
  }

  // Standard Bank Reconciliation Formula:
  // Reconciled / Adjusted Bank Balance = Statement Closing + Deposits in Transit - Unpresented Cheques
  // Reconciled / Adjusted Book Balance = Book Closing Balance (already includes adjusted charges/interest)
  // Difference = (Statement Closing + Unreconciled Deposits - Unreconciled Payments) - Book Closing Balance
  const clearedBookBalance = round2(bookClosingBalance - unreconciledDeposits + unreconciledPayments);
  const adjustedBankBalance = round2(
    Number(rec.statementClosingBalance || 0) + unreconciledDeposits - unreconciledPayments
  );
  const differenceAmount = round2(adjustedBankBalance - bookClosingBalance);

  const [updated] = await tx
    .update(bankReconciliations)
    .set({
      bookClosingBalance: bookClosingBalance.toFixed(2),
      clearedBookBalance: clearedBookBalance.toFixed(2),
      unreconciledDeposits: unreconciledDeposits.toFixed(2),
      unreconciledPayments: unreconciledPayments.toFixed(2),
      bankChargesPosted: bankChargesPosted.toFixed(2),
      interestEarnedPosted: interestEarnedPosted.toFixed(2),
      differenceAmount: differenceAmount.toFixed(2),
      updatedAt: new Date(),
    })
    .where(eq(bankReconciliations.id, rec.id))
    .returning();

  return {
    reconciliation: updated,
    statementLines: stmtLines,
    bookLines: enrichedBookLines.sort((a, b) => (a.entryDate > b.entryDate ? -1 : 1)),
    summary: {
      statementClosingBalance: Number(updated.statementClosingBalance),
      bookClosingBalance,
      clearedBookBalance,
      unreconciledDeposits,
      unreconciledPayments,
      adjustedBankBalance,
      differenceAmount,
    },
  };
}

export async function computeAccountingAgingReports(
  tx: any,
  companyId: string,
  asOfDate = todayIsoPKT(),
  branchId?: string
) {
  const distRows = await tx.select().from(distributors).where(eq(distributors.companyId, companyId));
  const custRows = await tx.select().from(customers).where(eq(customers.companyId, companyId));
  const supRows = await tx.select().from(suppliers).where(eq(suppliers.companyId, companyId));

  const scopedDists = branchId ? distRows.filter((d: any) => d.branchId === branchId) : distRows;
  const scopedCusts = branchId ? custRows.filter((c: any) => c.branchId === branchId) : custRows;

  const receivableParties: any[] = [];
  const recBuckets = { d0_30: 0, d31_60: 0, d61_90: 0, d90Plus: 0, total: 0 };

  for (const d of scopedDists) {
    const res = await computePartyPostedLedgerAndAging(tx, companyId, 'DISTRIBUTOR', d.id, asOfDate, 'INVOICE_DATE');
    if (res.postedOutstanding > 0.01 || res.openDocuments.length > 0) {
      receivableParties.push({
        partyType: 'DISTRIBUTOR',
        partyId: d.id,
        partyCode: d.code,
        partyName: d.businessName,
        creditLimit: res.creditLimit,
        outstanding: res.postedOutstanding,
        d0_30: res.aging.d0_30,
        d31_60: res.aging.d31_60,
        d61_90: res.aging.d61_90,
        d90Plus: res.aging.d90Plus,
        totalOverdue: res.aging.totalOverdue,
        maxOverdueDays: res.aging.maxOverdueDays,
      });
    }
    recBuckets.d0_30 = round2(recBuckets.d0_30 + res.aging.d0_30);
    recBuckets.d31_60 = round2(recBuckets.d31_60 + res.aging.d31_60);
    recBuckets.d61_90 = round2(recBuckets.d61_90 + res.aging.d61_90);
    recBuckets.d90Plus = round2(recBuckets.d90Plus + res.aging.d90Plus);
    recBuckets.total = round2(recBuckets.total + res.postedOutstanding);
  }

  for (const c of scopedCusts) {
    const res = await computePartyPostedLedgerAndAging(tx, companyId, 'CUSTOMER', c.id, asOfDate, 'INVOICE_DATE');
    if (res.postedOutstanding > 0.01 || res.openDocuments.length > 0) {
      receivableParties.push({
        partyType: 'CUSTOMER',
        partyId: c.id,
        partyCode: c.code,
        partyName: c.shopName,
        creditLimit: res.creditLimit,
        outstanding: res.postedOutstanding,
        d0_30: res.aging.d0_30,
        d31_60: res.aging.d31_60,
        d61_90: res.aging.d61_90,
        d90Plus: res.aging.d90Plus,
        totalOverdue: res.aging.totalOverdue,
        maxOverdueDays: res.aging.maxOverdueDays,
      });
    }
    recBuckets.d0_30 = round2(recBuckets.d0_30 + res.aging.d0_30);
    recBuckets.d31_60 = round2(recBuckets.d31_60 + res.aging.d31_60);
    recBuckets.d61_90 = round2(recBuckets.d61_90 + res.aging.d61_90);
    recBuckets.d90Plus = round2(recBuckets.d90Plus + res.aging.d90Plus);
    recBuckets.total = round2(recBuckets.total + res.postedOutstanding);
  }

  const payableParties: any[] = [];
  const payBuckets = { d0_30: 0, d31_60: 0, d61_90: 0, d90Plus: 0, total: 0 };

  for (const s of supRows) {
    const res = await computePartyPostedLedgerAndAging(tx, companyId, 'SUPPLIER', s.id, asOfDate, 'INVOICE_DATE');
    if (res.postedOutstanding > 0.01 || res.openDocuments.length > 0) {
      payableParties.push({
        partyType: 'SUPPLIER',
        partyId: s.id,
        partyCode: s.code,
        partyName: s.name,
        creditLimit: res.creditLimit,
        outstanding: res.postedOutstanding,
        d0_30: res.aging.d0_30,
        d31_60: res.aging.d31_60,
        d61_90: res.aging.d61_90,
        d90Plus: res.aging.d90Plus,
        totalOverdue: res.aging.totalOverdue,
        maxOverdueDays: res.aging.maxOverdueDays,
      });
    }
    payBuckets.d0_30 = round2(payBuckets.d0_30 + res.aging.d0_30);
    payBuckets.d31_60 = round2(payBuckets.d31_60 + res.aging.d31_60);
    payBuckets.d61_90 = round2(payBuckets.d61_90 + res.aging.d61_90);
    payBuckets.d90Plus = round2(payBuckets.d90Plus + res.aging.d90Plus);
    payBuckets.total = round2(payBuckets.total + res.postedOutstanding);
  }

  const tb = await computeTrialBalance(tx, companyId, { asOfDate, branchId });
  const glArBalance = round2(tb.rows.filter((r: any) => r.subType === 'AR').reduce((s: number, r: any) => s + r.naturalBalance, 0));
  const glApBalance = round2(tb.rows.filter((r: any) => r.subType === 'AP').reduce((s: number, r: any) => s + r.naturalBalance, 0));

  return {
    asOfDate,
    receivables: {
      summary: { ...recBuckets, glControlBalance: glArBalance, variance: round2(recBuckets.total - glArBalance) },
      parties: receivableParties.sort((a, b) => b.outstanding - a.outstanding),
    },
    payables: {
      summary: { ...payBuckets, glControlBalance: glApBalance, variance: round2(payBuckets.total - glApBalance) },
      parties: payableParties.sort((a, b) => b.outstanding - a.outstanding),
    },
  };
}

export async function computeTaxReport(tx: any, companyId: string, periodMonth?: string) {
  const rows = await tx
    .select()
    .from(taxRecords)
    .where(
      periodMonth
        ? and(eq(taxRecords.companyId, companyId), eq(taxRecords.periodMonth, periodMonth))
        : eq(taxRecords.companyId, companyId)
    )
    .orderBy(desc(taxRecords.periodMonth), desc(taxRecords.createdAt));

  const tb = await computeTrialBalance(tx, companyId, {});
  const glTaxPayable = round2(
    tb.rows.filter((r: any) => r.subType === 'TAX_PAYABLE').reduce((s: number, r: any) => s + r.naturalBalance, 0)
  );

  let outputTaxable = 0;
  let outputGst = 0;
  let inputTaxable = 0;
  let inputGst = 0;
  let missingNtnCount = 0;
  const byPeriodMap = new Map<string, any>();

  for (const r of rows) {
    const taxable = Number(r.taxableAmount || 0);
    const gst = Number(r.gstAmount || 0);
    const p = byPeriodMap.get(r.periodMonth) || {
      periodMonth: r.periodMonth,
      outputTaxable: 0,
      outputGst: 0,
      inputTaxable: 0,
      inputGst: 0,
      netGstPayable: 0,
      recordsCount: 0,
    };

    if (r.invoiceType === 'SALES') {
      outputTaxable = round2(outputTaxable + taxable);
      outputGst = round2(outputGst + gst);
      p.outputTaxable = round2(p.outputTaxable + taxable);
      p.outputGst = round2(p.outputGst + gst);
    } else {
      inputTaxable = round2(inputTaxable + taxable);
      inputGst = round2(inputGst + gst);
      p.inputTaxable = round2(p.inputTaxable + taxable);
      p.inputGst = round2(p.inputGst + gst);
    }
    p.netGstPayable = round2(p.outputGst - p.inputGst);
    p.recordsCount += 1;
    byPeriodMap.set(r.periodMonth, p);
    if (!r.ntn && !r.strn) missingNtnCount += 1;
  }

  return {
    periodMonth: periodMonth || 'ALL',
    summary: {
      outputTaxable,
      outputGst,
      inputTaxable,
      inputGst,
      netGstPayable: round2(outputGst - inputGst),
      glTaxPayableBalance: glTaxPayable,
      missingNtnCount,
      totalRecords: rows.length,
    },
    byPeriod: Array.from(byPeriodMap.values()).sort((a, b) => (a.periodMonth > b.periodMonth ? -1 : 1)),
    records: rows,
  };
}

export async function computeExpenseAnalysis(tx: any, companyId: string, filters: StatementFilters = {}) {
  const coa = await tx.select().from(accounts).where(eq(accounts.companyId, companyId));
  const accMap = new Map<string, any>(coa.map((a: any) => [a.id, a]));
  const branchRows = await tx.select().from(branches).where(eq(branches.companyId, companyId));
  const branchMap = new Map<string, string>(branchRows.map((b: any) => [b.id, b.name]));
  const ccRows = await tx.select().from(costCenters).where(eq(costCenters.companyId, companyId));
  const ccMap = new Map<string, any>(ccRows.map((c: any) => [c.id, c]));
  const pcRows = await tx.select().from(profitCenters).where(eq(profitCenters.companyId, companyId));
  const pcMap = new Map<string, any>(pcRows.map((p: any) => [p.id, p]));

  const entries = await tx
    .select()
    .from(journalEntries)
    .where(and(eq(journalEntries.companyId, companyId), inArray(journalEntries.status, ['POSTED', 'REVERSED'])));
  const entryMap = new Map<string, any>(entries.map((e: any) => [e.id, e]));
  const lines = await tx.select().from(journalEntryLines).where(eq(journalEntryLines.companyId, companyId));
  const expRows = await tx.select().from(expenses).where(eq(expenses.companyId, companyId));

  let fy: any = null;
  if (filters.financialYearId) {
    const [found] = await tx
      .select()
      .from(financialYears)
      .where(and(eq(financialYears.id, filters.financialYearId), eq(financialYears.companyId, companyId)))
      .limit(1);
    fy = found ?? null;
  }
  const fromDate = filters.fromDate || fy?.startDate || null;
  const toDate = filters.toDate || filters.asOfDate || fy?.endDate || null;

  const byAccount = new Map<string, any>();
  const byBranch = new Map<string, any>();
  const byCostCenter = new Map<string, any>();
  const byProfitCenter = new Map<string, any>();
  const byMonth = new Map<string, any>();

  let totalPostedExpenses = 0;
  let totalCogs = 0;
  let totalOperatingExpenses = 0;

  for (const l of lines) {
    const je = entryMap.get(l.journalEntryId);
    if (!je || je.voucherType === 'CLOSING') continue;
    if (fromDate && je.entryDate < fromDate) continue;
    if (toDate && je.entryDate > toDate) continue;
    if (filters.branchId && (l.branchId || je.branchId) !== filters.branchId) continue;
    if (filters.costCenterId && l.costCenterId !== filters.costCenterId) continue;
    if (filters.profitCenterId && l.profitCenterId !== filters.profitCenterId) continue;

    const acc = accMap.get(l.accountId);
    if (!acc || acc.accountType !== 'EXPENSE') continue;

    const netAmt = round2(Number(l.debit || 0) - Number(l.credit || 0));
    if (Math.abs(netAmt) < 0.005) continue;

    totalPostedExpenses = round2(totalPostedExpenses + netAmt);
    const grp = inferStatementGroup(acc);
    if (grp === 'COGS') totalCogs = round2(totalCogs + netAmt);
    else totalOperatingExpenses = round2(totalOperatingExpenses + netAmt);

    const aRec = byAccount.get(acc.id) || {
      accountId: acc.id,
      accountCode: acc.accountCode,
      accountName: acc.accountName,
      group: grp,
      amount: 0,
      txCount: 0,
    };
    aRec.amount = round2(aRec.amount + netAmt);
    aRec.txCount += 1;
    byAccount.set(acc.id, aRec);

    const effBrId = l.branchId || je.branchId || 'UNASSIGNED';
    const bRec = byBranch.get(effBrId) || {
      branchId: effBrId,
      branchName: effBrId === 'UNASSIGNED' ? 'Shared / Head Office' : branchMap.get(effBrId) || 'Branch',
      amount: 0,
    };
    bRec.amount = round2(bRec.amount + netAmt);
    byBranch.set(effBrId, bRec);

    if (l.costCenterId) {
      const cc = ccMap.get(l.costCenterId);
      if (cc) {
        const cRec = byCostCenter.get(cc.id) || {
          costCenterId: cc.id,
          code: cc.code,
          name: cc.name,
          budgetAmount: Number(cc.budgetAmount || 0),
          actualAmount: 0,
          variance: Number(cc.budgetAmount || 0),
        };
        cRec.actualAmount = round2(cRec.actualAmount + netAmt);
        cRec.variance = round2(cRec.budgetAmount - cRec.actualAmount);
        byCostCenter.set(cc.id, cRec);
      }
    }

    if (l.profitCenterId) {
      const pc = pcMap.get(l.profitCenterId);
      if (pc) {
        const pRec = byProfitCenter.get(pc.id) || {
          profitCenterId: pc.id,
          code: pc.code,
          name: pc.name,
          amount: 0,
        };
        pRec.amount = round2(pRec.amount + netAmt);
        byProfitCenter.set(pc.id, pRec);
      }
    }

    const ym = je.entryDate.slice(0, 7);
    const mRec = byMonth.get(ym) || { periodMonth: ym, cogs: 0, operating: 0, total: 0 };
    if (grp === 'COGS') mRec.cogs = round2(mRec.cogs + netAmt);
    else mRec.operating = round2(mRec.operating + netAmt);
    mRec.total = round2(mRec.total + netAmt);
    byMonth.set(ym, mRec);
  }

  const byCategoryMap = new Map<string, { category: string; amount: number; count: number }>();
  for (const e of expRows) {
    if (fromDate && e.expenseDate < fromDate) continue;
    if (toDate && e.expenseDate > toDate) continue;
    if (filters.branchId && e.branchId !== filters.branchId) continue;
    if (filters.costCenterId && e.costCenterId !== filters.costCenterId) continue;
    if (filters.profitCenterId && e.profitCenterId !== filters.profitCenterId) continue;
    const cat = e.expenseCategory || 'OPERATING';
    const cur = byCategoryMap.get(cat) || { category: cat, amount: 0, count: 0 };
    cur.amount = round2(cur.amount + Number(e.amount || 0));
    cur.count += 1;
    byCategoryMap.set(cat, cur);
  }

  return {
    summary: {
      totalPostedExpenses,
      totalCogs,
      totalOperatingExpenses,
      expenseVoucherCount: expRows.length,
    },
    byAccount: Array.from(byAccount.values()).sort((a, b) => b.amount - a.amount),
    byBranch: Array.from(byBranch.values()).sort((a, b) => b.amount - a.amount),
    byCostCenter: Array.from(byCostCenter.values()).sort((a, b) => b.actualAmount - a.actualAmount),
    byProfitCenter: Array.from(byProfitCenter.values()).sort((a, b) => b.amount - a.amount),
    byCategory: Array.from(byCategoryMap.values()).sort((a, b) => b.amount - a.amount),
    byMonth: Array.from(byMonth.values()).sort((a, b) => a.periodMonth.localeCompare(b.periodMonth)),
  };
}
