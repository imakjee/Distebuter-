import { and, desc, eq, gte, inArray, lte } from 'drizzle-orm';
import {
  accountingPeriods,
  accounts,
  costCenters,
  financialYears,
  journalEntries,
  journalEntryLines,
  profitCenters,
} from '../../db/schema.ts';
import { round2 } from '../../lib/pk-validators.ts';
import { HttpError } from './tenant-guard.ts';

export type VoucherType =
  | 'JV'
  | 'PV'
  | 'RV'
  | 'CV'
  | 'SALES'
  | 'PURCHASE'
  | 'RETURN'
  | 'PAYROLL'
  | 'REVERSAL'
  | 'OPENING'
  | 'CLOSING'
  | 'ADJUSTMENT';

export interface JournalLineInput {
  accountId: string;
  branchId?: string | null;
  costCenterId?: string | null;
  profitCenterId?: string | null;
  partyType?: 'NONE' | 'CUSTOMER' | 'DISTRIBUTOR' | 'SUPPLIER' | 'EMPLOYEE';
  partyId?: string | null;
  debit: number;
  credit: number;
  narration?: string;
}

export function todayIsoPKT(): string {
  const now = new Date(Date.now() + 5 * 60 * 60 * 1000);
  return now.toISOString().slice(0, 10);
}

export async function getControlAccount(
  tx: any,
  companyId: string,
  subType: 'CASH' | 'BANK' | 'AR' | 'AP' | 'INVENTORY' | 'SALES' | 'COGS' | 'TAX_PAYABLE' | 'PAYROLL'
) {
  const [acc] = await tx
    .select()
    .from(accounts)
    .where(and(eq(accounts.companyId, companyId), eq(accounts.subType, subType)))
    .limit(1);

  if (!acc) {
    throw new Error(`Chart of Accounts missing control account for subType: ${subType}`);
  }
  return acc;
}

export async function ensureAccountByCode(
  tx: any,
  companyId: string,
  spec: {
    accountCode: string;
    accountName: string;
    accountType: 'ASSET' | 'LIABILITY' | 'EQUITY' | 'INCOME' | 'EXPENSE';
    subType?: string;
    statementGroup?: string;
    cashFlowCategory?: string;
  }
) {
  const [existing] = await tx
    .select()
    .from(accounts)
    .where(and(eq(accounts.companyId, companyId), eq(accounts.accountCode, spec.accountCode)))
    .limit(1);
  if (existing) return existing;

  const [created] = await tx
    .insert(accounts)
    .values({
      companyId,
      accountCode: spec.accountCode,
      accountName: spec.accountName,
      accountType: spec.accountType,
      subType: spec.subType ?? 'GENERAL',
      statementGroup: spec.statementGroup ?? null,
      cashFlowCategory: spec.cashFlowCategory ?? null,
      isPostable: true,
      openingBalance: '0.00',
    })
    .returning();
  return created;
}

export async function postJournalEntry(
  tx: any,
  params: {
    companyId: string;
    branchId?: string | null;
    voucherType: VoucherType;
    entryDate: string;
    description: string;
    referenceType?: string;
    referenceId?: string;
    reversedEntryId?: string | null;
    createdBy: string;
    lines: JournalLineInput[];
    allowClosedPeriodBypass?: boolean;
    enforceFiscalYear?: boolean;
  }
) {
  if (!params.lines || params.lines.length < 2) {
    throw new HttpError(400, 'A journal voucher requires at least two balanced lines.');
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(params.entryDate)) {
    throw new HttpError(400, 'Invalid journal entry date. Expected YYYY-MM-DD.');
  }

  let totalDebit = 0;
  let totalCredit = 0;
  const accountIds = new Set<string>();
  const costCenterIds = new Set<string>();
  const profitCenterIds = new Set<string>();

  for (const line of params.lines) {
    const d = round2(line.debit);
    const c = round2(line.credit);
    if (d < 0 || c < 0) {
      throw new HttpError(400, 'Debit and credit amounts must be non-negative.');
    }
    if (d === 0 && c === 0) {
      throw new HttpError(400, 'Journal line cannot have both zero debit and zero credit.');
    }
    if (d > 0 && c > 0) {
      throw new HttpError(400, 'A single journal line cannot have both positive debit and credit.');
    }
    accountIds.add(line.accountId);
    if (line.costCenterId) costCenterIds.add(line.costCenterId);
    if (line.profitCenterId) profitCenterIds.add(line.profitCenterId);
    totalDebit = round2(totalDebit + d);
    totalCredit = round2(totalCredit + c);
  }

  if (Math.abs(totalDebit - totalCredit) > 0.009) {
    throw new HttpError(
      400,
      `Unbalanced double-entry voucher: Debits (${totalDebit.toFixed(2)}) must equal Credits (${totalCredit.toFixed(2)}).`
    );
  }

  // Enforce Chart of Accounts company isolation for every line
  const uniqueAccIds = Array.from(accountIds);
  const ownedAccounts = await tx
    .select({ id: accounts.id, isPostable: accounts.isPostable })
    .from(accounts)
    .where(and(eq(accounts.companyId, params.companyId), inArray(accounts.id, uniqueAccIds)));

  if (ownedAccounts.length !== uniqueAccIds.length) {
    throw new HttpError(403, 'Forbidden: One or more accounts do not belong to the active company.');
  }
  if (ownedAccounts.some((a: any) => !a.isPostable)) {
    throw new HttpError(400, 'Cannot post journal line to a non-postable summary account.');
  }

  // Enforce Cost Center & Profit Center company isolation if tagged
  if (costCenterIds.size > 0) {
    const ccIds = Array.from(costCenterIds);
    const ownedCcs = await tx
      .select({ id: costCenters.id, isActive: costCenters.isActive })
      .from(costCenters)
      .where(and(eq(costCenters.companyId, params.companyId), inArray(costCenters.id, ccIds)));
    if (ownedCcs.length !== ccIds.length) {
      throw new HttpError(403, 'Forbidden: One or more cost centers do not belong to the active company.');
    }
    if (ownedCcs.some((c: any) => !c.isActive)) {
      throw new HttpError(400, 'Cannot post to an inactive Cost Center.');
    }
  }

  if (profitCenterIds.size > 0) {
    const pcIds = Array.from(profitCenterIds);
    const ownedPcs = await tx
      .select({ id: profitCenters.id, isActive: profitCenters.isActive })
      .from(profitCenters)
      .where(and(eq(profitCenters.companyId, params.companyId), inArray(profitCenters.id, pcIds)));
    if (ownedPcs.length !== pcIds.length) {
      throw new HttpError(403, 'Forbidden: One or more profit centers do not belong to the active company.');
    }
    if (ownedPcs.some((p: any) => !p.isActive)) {
      throw new HttpError(400, 'Cannot post to an inactive Profit Center.');
    }
  }

  // Enforce Financial Year & Accounting Period Boundaries
  const [matchingFy] = await tx
    .select()
    .from(financialYears)
    .where(
      and(
        eq(financialYears.companyId, params.companyId),
        lte(financialYears.startDate, params.entryDate),
        gte(financialYears.endDate, params.entryDate)
      )
    )
    .orderBy(desc(financialYears.startDate))
    .limit(1);

  if (matchingFy) {
    if (matchingFy.isClosed && !params.allowClosedPeriodBypass) {
      throw new HttpError(
        400,
        `Financial Year "${matchingFy.label}" is CLOSED. Cannot post entries dated ${params.entryDate}.`
      );
    }
  } else if (params.enforceFiscalYear) {
    throw new HttpError(
      400,
      `Entry date ${params.entryDate} does not fall within any configured Financial Year.`
    );
  }

  const periodCode = params.entryDate.slice(0, 7);
  const [matchingPeriod] = await tx
    .select()
    .from(accountingPeriods)
    .where(and(eq(accountingPeriods.companyId, params.companyId), eq(accountingPeriods.periodCode, periodCode)))
    .limit(1);

  if (matchingPeriod && matchingPeriod.status === 'CLOSED' && !params.allowClosedPeriodBypass) {
    throw new HttpError(
      400,
      `Accounting period ${matchingPeriod.periodCode} (${matchingPeriod.periodName}) is CLOSED. Authorized reopening is required before posting.`
    );
  }

  let effectiveFyId: string | null = matchingFy?.id ?? null;
  if (!effectiveFyId) {
    const [openFy] = await tx
      .select()
      .from(financialYears)
      .where(and(eq(financialYears.companyId, params.companyId), eq(financialYears.isClosed, false)))
      .orderBy(desc(financialYears.startDate))
      .limit(1);
    effectiveFyId = openFy?.id ?? null;
  }

  const prefix = params.voucherType === 'ADJUSTMENT' ? 'ADJ' : params.voucherType;
  const uniqueSuffix = `${Date.now().toString().slice(-6)}-${Math.floor(1000 + Math.random() * 9000)}`;
  const voucherNumber = `${prefix}-${uniqueSuffix}`;

  const [je] = await tx
    .insert(journalEntries)
    .values({
      companyId: params.companyId,
      branchId: params.branchId ?? null,
      financialYearId: effectiveFyId,
      voucherNumber,
      voucherType: params.voucherType,
      entryDate: params.entryDate,
      description: params.description,
      referenceType: params.referenceType ?? null,
      referenceId: params.referenceId ?? null,
      reversedEntryId: params.reversedEntryId ?? null,
      status: 'POSTED',
      totalDebit: totalDebit.toFixed(2),
      totalCredit: totalCredit.toFixed(2),
      createdBy: params.createdBy,
    })
    .returning();

  await tx.insert(journalEntryLines).values(
    params.lines.map((l) => ({
      companyId: params.companyId,
      journalEntryId: je.id,
      accountId: l.accountId,
      branchId: l.branchId ?? params.branchId ?? null,
      costCenterId: l.costCenterId ?? null,
      profitCenterId: l.profitCenterId ?? null,
      partyType: l.partyType ?? 'NONE',
      partyId: l.partyId ?? null,
      debit: round2(l.debit).toFixed(2),
      credit: round2(l.credit).toFixed(2),
      narration: l.narration ?? params.description,
    }))
  );

  return je;
}

export async function reverseJournalEntry(
  tx: any,
  params: {
    companyId: string;
    entryId: string;
    createdBy: string;
    reason: string;
    reversalDate?: string;
  }
) {
  // Lock target entry to prevent concurrent duplicate reversal
  const [original] = await tx
    .select()
    .from(journalEntries)
    .where(and(eq(journalEntries.id, params.entryId), eq(journalEntries.companyId, params.companyId)))
    .for('update');

  if (!original) {
    throw new HttpError(404, 'Journal entry not found.');
  }
  if (original.voucherType === 'REVERSAL') {
    throw new HttpError(400, 'Cannot reverse a reversal voucher.');
  }
  if (original.voucherType === 'CLOSING') {
    throw new HttpError(400, 'Cannot reverse a Financial Year Closing voucher directly.');
  }
  if (original.status === 'REVERSED') {
    throw new HttpError(400, 'Journal entry has already been reversed.');
  }

  const origLines = await tx
    .select()
    .from(journalEntryLines)
    .where(eq(journalEntryLines.journalEntryId, original.id));

  const reversalDate =
    params.reversalDate && /^\d{4}-\d{2}-\d{2}$/.test(params.reversalDate)
      ? params.reversalDate
      : todayIsoPKT();

  const reversalJe = await postJournalEntry(tx, {
    companyId: params.companyId,
    branchId: original.branchId,
    voucherType: 'REVERSAL',
    entryDate: reversalDate,
    description: `REVERSAL of ${original.voucherNumber}: ${params.reason}`,
    referenceType: 'JOURNAL_REVERSAL',
    referenceId: original.id,
    reversedEntryId: original.id,
    createdBy: params.createdBy,
    lines: origLines.map((l: any) => ({
      accountId: l.accountId,
      branchId: l.branchId ?? original.branchId,
      costCenterId: l.costCenterId,
      profitCenterId: l.profitCenterId,
      partyType: l.partyType,
      partyId: l.partyId,
      debit: Number(l.credit),
      credit: Number(l.debit),
      narration: `Reversal of ${original.voucherNumber} (${params.reason})`,
    })),
  });

  await tx
    .update(journalEntries)
    .set({ status: 'REVERSED' })
    .where(eq(journalEntries.id, original.id));

  return reversalJe;
}
