import * as dotenv from 'dotenv';
dotenv.config();

import express from 'express';
import http from 'http';
import crypto from 'crypto';
import pg from 'pg';
import { and, eq } from 'drizzle-orm';
import { db, pool as appPool } from '../src/db/index.ts';
import {
  accounts,
  branches,
  companies,
  costCenters,
  distributors,
  financialYears,
  journalEntries,
  journalEntryLines,
  notifications,
  organizations,
  permissions,
  profitCenters,
  purchases,
  rolePermissions,
  roles,
  salesInvoices,
  suppliers,
  taxRecords,
  users,
  warehouses,
} from '../src/db/schema.ts';
import { syncModulePermissions } from '../src/db/seed.ts';
import { AuthRequest, TenantContext } from '../src/middleware/auth.ts';
import accountingRoutes from '../src/server/routes/accounting.routes.ts';

const { Pool } = pg;
const adminPool = new Pool({
  host: process.env.SQL_HOST,
  user: process.env.SQL_ADMIN_USER,
  password: process.env.SQL_ADMIN_PASSWORD,
  database: process.env.SQL_DB_NAME,
  ssl: false,
});

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(`ASSERTION FAILED: ${message}`);
}

async function httpReq(
  baseUrl: string,
  method: string,
  path: string,
  body?: any,
  roleOverride?: string,
  headersOverride?: Record<string, string>
) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(roleOverride ? { 'x-test-role': roleOverride } : {}),
      ...(headersOverride || {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

async function seedCompanyChartOfAccounts(companyId: string) {
  const defs = [
    { accountCode: '1000', accountName: 'Assets Header', accountType: 'ASSET', subType: 'GENERAL', statementGroup: 'CURRENT_ASSET', cashFlowCategory: 'OPERATING', isPostable: false },
    { accountCode: '1010', accountName: 'Cash in Hand (PKR)', accountType: 'ASSET', subType: 'CASH', statementGroup: 'CURRENT_ASSET', cashFlowCategory: 'CASH_EQUIVALENT', isPostable: true },
    { accountCode: '1020', accountName: 'HBL Main Bank Account', accountType: 'ASSET', subType: 'BANK', statementGroup: 'CURRENT_ASSET', cashFlowCategory: 'CASH_EQUIVALENT', isPostable: true },
    { accountCode: '1100', accountName: 'Accounts Receivable Control', accountType: 'ASSET', subType: 'AR', statementGroup: 'CURRENT_ASSET', cashFlowCategory: 'OPERATING', isPostable: true },
    { accountCode: '1500', accountName: 'Delivery Fleet & Cold Vehicles', accountType: 'ASSET', subType: 'GENERAL', statementGroup: 'FIXED_ASSET', cashFlowCategory: 'INVESTING', isPostable: true },
    { accountCode: '2010', accountName: 'Accounts Payable Control', accountType: 'LIABILITY', subType: 'AP', statementGroup: 'CURRENT_LIABILITY', cashFlowCategory: 'OPERATING', isPostable: true },
    { accountCode: '2200', accountName: 'FBR GST Output Tax Payable', accountType: 'LIABILITY', subType: 'TAX_PAYABLE', statementGroup: 'CURRENT_LIABILITY', cashFlowCategory: 'OPERATING', isPostable: true },
    { accountCode: '3010', accountName: 'Share Capital', accountType: 'EQUITY', subType: 'GENERAL', statementGroup: 'EQUITY', cashFlowCategory: 'FINANCING', isPostable: true },
    { accountCode: '3020', accountName: 'Retained Earnings', accountType: 'EQUITY', subType: 'GENERAL', statementGroup: 'EQUITY', cashFlowCategory: 'FINANCING', isPostable: true },
    { accountCode: '4010', accountName: 'Primary & Wholesale Sales Revenue', accountType: 'INCOME', subType: 'SALES', statementGroup: 'REVENUE', cashFlowCategory: 'OPERATING', isPostable: true },
    { accountCode: '5010', accountName: 'Cost of Goods Sold (COGS)', accountType: 'EXPENSE', subType: 'COGS', statementGroup: 'COGS', cashFlowCategory: 'OPERATING', isPostable: true },
    { accountCode: '6010', accountName: 'Fleet Diesel & Logistics Expense', accountType: 'EXPENSE', subType: 'GENERAL', statementGroup: 'OPERATING_EXPENSE', cashFlowCategory: 'OPERATING', isPostable: true },
    { accountCode: '6040', accountName: 'Bank Charges & Transaction Fees', accountType: 'EXPENSE', subType: 'GENERAL', statementGroup: 'OPERATING_EXPENSE', cashFlowCategory: 'OPERATING', isPostable: true },
  ] as const;

  const map: Record<string, any> = {};
  for (const d of defs) {
    const [row] = await db
      .insert(accounts)
      .values({
        companyId,
        accountCode: d.accountCode,
        accountName: d.accountName,
        accountType: d.accountType,
        subType: d.subType,
        statementGroup: d.statementGroup,
        cashFlowCategory: d.cashFlowCategory,
        isPostable: d.isPostable,
        openingBalance: '0.00',
      })
      .returning();
    map[d.accountCode] = row;
  }
  return map;
}

async function main() {
  console.log('=== STARTING ENHANCED DOUBLE-ENTRY ACCOUNTING E2E TEST SUITE ===');
  await syncModulePermissions();

  // Verify accounting RBAC permissions in DB
  const roleRows = await db.select().from(roles);
  const roleByCode = new Map(roleRows.map((r) => [r.code, r]));
  const permRows = await db.select().from(permissions);
  const rpRows = await db.select().from(rolePermissions);

  const permsByRole = new Map<string, Set<string>>();
  const permKeyById = new Map(permRows.map((p) => [p.id, `${p.moduleKey}:${p.actionKey}`]));
  for (const rp of rpRows) {
    const k = permKeyById.get(rp.permissionId);
    if (!k) continue;
    if (!permsByRole.has(rp.roleId)) permsByRole.set(rp.roleId, new Set());
    permsByRole.get(rp.roleId)!.add(k);
  }

  let orgId = '';
  let companyAId = '';
  let companyBId = '';
  let testUserId = '';
  let server: http.Server | null = null;

  try {
    const suffix = crypto.randomBytes(3).toString('hex').toUpperCase();
    const [existingOrg] = await db.select().from(organizations).limit(1);
    if (existingOrg) {
      orgId = existingOrg.id;
    } else {
      const [o] = await db.insert(organizations).values({ name: `Acc Org ${suffix}`, code: `AORG-${suffix}` }).returning();
      orgId = o.id;
    }

    const [usr] = await db
      .insert(users)
      .values({
        uid: `test-acc-${suffix}`,
        email: `acc-test-${suffix}@example.com`,
        fullName: 'Chief Financial Controller',
        isSuperAdmin: false,
      })
      .returning();
    testUserId = usr.id;

    const [compA] = await db
      .insert(companies)
      .values({
        organizationId: orgId,
        name: `Crescent Foods A ${suffix}`,
        legalName: `Crescent Foods A ${suffix} Pvt Ltd`,
        code: `ACCA-${suffix}`,
      })
      .returning();
    companyAId = compA.id;

    const [compB] = await db
      .insert(companies)
      .values({
        organizationId: orgId,
        name: `Crescent Pharma B ${suffix}`,
        legalName: `Crescent Pharma B ${suffix} Pvt Ltd`,
        code: `ACCB-${suffix}`,
      })
      .returning();
    companyBId = compB.id;

    const [brA1] = await db
      .insert(branches)
      .values({ companyId: companyAId, name: 'Lahore Hub', code: `LHR-${suffix}`, city: 'Lahore', province: 'Punjab' })
      .returning();
    const [brA2] = await db
      .insert(branches)
      .values({ companyId: companyAId, name: 'Karachi Hub', code: `KHI-${suffix}`, city: 'Karachi', province: 'Sindh' })
      .returning();
    const [brB1] = await db
      .insert(branches)
      .values({ companyId: companyBId, name: 'Islamabad Hub', code: `ISB-${suffix}`, city: 'Islamabad', province: 'ICT' })
      .returning();

    const coaA = await seedCompanyChartOfAccounts(companyAId);
    const coaB = await seedCompanyChartOfAccounts(companyBId);

    // Express harness mounting actual accounting routes
    const app = express();
    app.use(express.json());
    app.use((req: AuthRequest, _res, next) => {
      const roleCode = String(req.headers['x-test-role'] || 'ACCOUNTANT');
      const role = roleByCode.get(roleCode) || roleByCode.get('ACCOUNTANT')!;
      const companyId = String(req.headers['x-test-company'] || companyAId);
      const branchIdHeader = req.headers['x-test-branch'];
      const branchId =
        branchIdHeader !== undefined
          ? String(branchIdHeader || '') || null
          : companyId === companyAId
            ? brA1.id
            : brB1.id;

      const perms = new Set<string>(permsByRole.get(role.id) ?? []);
      const isSuperAdmin = roleCode === 'SUPER_ADMIN';
      const tenant: TenantContext = {
        userId: testUserId,
        uid: usr.uid,
        email: usr.email,
        fullName: usr.fullName,
        isSuperAdmin,
        roleCode,
        roleName: role.name,
        hierarchyLevel: role.hierarchyLevel ?? 5,
        companyId,
        companyName: companyId === companyAId ? compA.name : compB.name,
        branchId,
        distributorId: roleCode === 'DISTRIBUTOR' ? '00000000-0000-4000-8000-000000000099' : null,
        permissions: perms,
      };
      req.tenant = tenant;
      next();
    });
    app.use('/api/v1', accountingRoutes);

    server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;

    // ------------------------------------------------------------------------
    // 1. RBAC & Partner Isolation Verification
    // ------------------------------------------------------------------------
    const distBlocked = await httpReq(baseUrl, 'GET', '/accounting/statements/profit-loss', undefined, 'DISTRIBUTOR');
    assert(distBlocked.status === 403, `Expected 403 for DISTRIBUTOR on P&L, got ${distBlocked.status}`);

    const salesmanBlocked = await httpReq(baseUrl, 'GET', '/accounting/overview', undefined, 'SALESMAN');
    assert(salesmanBlocked.status === 403, `Expected 403 for SALESMAN on overview, got ${salesmanBlocked.status}`);

    const bmApproveBlocked = await httpReq(
      baseUrl,
      'POST',
      '/accounting/financial-years',
      { label: 'FY 2026-27', startDate: '2026-07-01', endDate: '2027-06-30', autoGeneratePeriods: true },
      'ACCOUNTANT'
    );
    assert(bmApproveBlocked.status === 201, `Expected 201 creating FY 2026-27, got ${bmApproveBlocked.status}: ${JSON.stringify(bmApproveBlocked.json)}`);
    const fy26Id = bmApproveBlocked.json.financialYear.id;
    const periods26: any[] = bmApproveBlocked.json.periods;
    assert(periods26.length === 12, `Expected 12 monthly periods for FY 2026-27, got ${periods26.length}`);
    assert(periods26[0].periodCode === '2026-07' && periods26[11].periodCode === '2027-06', 'Period boundaries mismatch');
    console.log('[PASS] RBAC checks, partner role guard, and 12-period FY generation verified');

    // ------------------------------------------------------------------------
    // 2. Cost Centers & Profit Centers + Validation Guards
    // ------------------------------------------------------------------------
    const ccRes = await httpReq(
      baseUrl,
      'POST',
      '/accounting/cost-centers',
      { code: 'CC-LHR-FLEET', name: 'Lahore Distribution Fleet', branchId: brA1.id, centerType: 'FLEET', budgetAmount: 100000 },
      'ACCOUNTANT'
    );
    assert(ccRes.status === 201, `Create cost center failed: ${JSON.stringify(ccRes.json)}`);
    const ccId = ccRes.json.id;

    const pcRes = await httpReq(
      baseUrl,
      'POST',
      '/accounting/profit-centers',
      { code: 'PC-PRIMARY', name: 'Primary Wholesale Channel', branchId: brA1.id, segment: 'PRIMARY_DISTRIBUTION', targetRevenue: 500000, targetProfit: 150000 },
      'ACCOUNTANT'
    );
    assert(pcRes.status === 201, `Create profit center failed: ${JSON.stringify(pcRes.json)}`);
    const pcId = pcRes.json.id;

    // Cross-company cost center in JV must fail 403
    const [ccCompB] = await db
      .insert(costCenters)
      .values({ companyId: companyBId, branchId: brB1.id, code: 'CC-B', name: 'B Fleet', budgetAmount: '10000.00' })
      .returning();

    const crossCcJv = await httpReq(
      baseUrl,
      'POST',
      '/accounting/journal-entries',
      {
        voucherType: 'JV',
        entryDate: '2026-08-10',
        branchId: brA1.id,
        description: 'Cross-company CC attempt',
        lines: [
          { accountId: coaA['6010'].id, debit: 1000, credit: 0, costCenterId: ccCompB.id },
          { accountId: coaA['1010'].id, debit: 0, credit: 1000 },
        ],
      },
      'ACCOUNTANT'
    );
    assert(crossCcJv.status === 403, `Expected 403 for cross-company costCenterId, got ${crossCcJv.status}`);

    // Unbalanced JV must fail 400
    const unbalJv = await httpReq(
      baseUrl,
      'POST',
      '/accounting/journal-entries',
      {
        voucherType: 'JV',
        entryDate: '2026-08-10',
        description: 'Unbalanced test',
        lines: [
          { accountId: coaA['1010'].id, debit: 500, credit: 0 },
          { accountId: coaA['3010'].id, debit: 0, credit: 499 },
        ],
      },
      'ACCOUNTANT'
    );
    assert(unbalJv.status === 400, `Expected 400 for unbalanced JV, got ${unbalJv.status}`);

    // Non-postable header account must fail 400
    const headerJv = await httpReq(
      baseUrl,
      'POST',
      '/accounting/journal-entries',
      {
        voucherType: 'JV',
        entryDate: '2026-08-10',
        description: 'Header account test',
        lines: [
          { accountId: coaA['1000'].id, debit: 100, credit: 0 },
          { accountId: coaA['3010'].id, debit: 0, credit: 100 },
        ],
      },
      'ACCOUNTANT'
    );
    assert(headerJv.status === 400, `Expected 400 for non-postable account, got ${headerJv.status}`);
    console.log('[PASS] Cost/Profit Centers & double-entry / cross-company / non-postable guards verified');

    // ------------------------------------------------------------------------
    // 3. Post Double-Entry Ledger Activity in FY 2026-27 (plus a DRAFT exclusion check)
    // ------------------------------------------------------------------------
    // A. Equity Capital Injection: Dr Bank 500,000 / Cr Share Capital 500,000 on 2026-07-05
    const capJv = await httpReq(
      baseUrl,
      'POST',
      '/accounting/journal-entries',
      {
        voucherType: 'RV',
        entryDate: '2026-07-05',
        branchId: brA1.id,
        description: 'Initial equity injection in HBL Bank',
        lines: [
          { accountId: coaA['1020'].id, branchId: brA1.id, debit: 500000, credit: 0 },
          { accountId: coaA['3010'].id, branchId: brA1.id, debit: 0, credit: 500000 },
        ],
      },
      'ACCOUNTANT'
    );
    assert(capJv.status === 201, `Capital JV failed: ${JSON.stringify(capJv.json)}`);

    // B. Investing Activity: Buy Vehicle: Dr Fleet Asset 100,000 / Cr Bank 100,000 on 2026-07-15
    const capexJv = await httpReq(
      baseUrl,
      'POST',
      '/accounting/journal-entries',
      {
        voucherType: 'PV',
        entryDate: '2026-07-15',
        branchId: brA1.id,
        description: 'Purchase refrigerated delivery van',
        lines: [
          { accountId: coaA['1500'].id, branchId: brA1.id, debit: 100000, credit: 0 },
          { accountId: coaA['1020'].id, branchId: brA1.id, debit: 0, credit: 100000 },
        ],
      },
      'ACCOUNTANT'
    );
    assert(capexJv.status === 201, `Capex JV failed: ${JSON.stringify(capexJv.json)}`);

    // C. Lahore Sales + COGS: Dr AR 236,000 / Cr Sales 200,000 / Cr GST Payable 36,000 + Dr COGS 120,000 / Cr Cash 120,000 (simplified cash procurement)
    const saleLhrJv = await httpReq(
      baseUrl,
      'POST',
      '/accounting/journal-entries',
      {
        voucherType: 'JV',
        entryDate: '2026-08-12',
        branchId: brA1.id,
        description: 'Lahore wholesale dispatch revenue & COGS',
        lines: [
          { accountId: coaA['1100'].id, branchId: brA1.id, profitCenterId: pcId, debit: 236000, credit: 0 },
          { accountId: coaA['4010'].id, branchId: brA1.id, profitCenterId: pcId, debit: 0, credit: 200000 },
          { accountId: coaA['2200'].id, branchId: brA1.id, debit: 0, credit: 36000 },
          { accountId: coaA['5010'].id, branchId: brA1.id, profitCenterId: pcId, debit: 120000, credit: 0 },
          { accountId: coaA['1020'].id, branchId: brA1.id, debit: 0, credit: 120000 },
        ],
      },
      'ACCOUNTANT'
    );
    assert(saleLhrJv.status === 201, `Lahore Sales JV failed: ${JSON.stringify(saleLhrJv.json)}`);

    // D. Karachi Sales on Branch 2: Dr Bank 80,000 / Cr Sales 80,000
    const saleKhiJv = await httpReq(
      baseUrl,
      'POST',
      '/accounting/journal-entries',
      {
        voucherType: 'RV',
        entryDate: '2026-08-18',
        branchId: brA2.id,
        description: 'Karachi direct cash sales',
        lines: [
          { accountId: coaA['1020'].id, branchId: brA2.id, debit: 80000, credit: 0 },
          { accountId: coaA['4010'].id, branchId: brA2.id, debit: 0, credit: 80000 },
        ],
      },
      'ACCOUNTANT'
    );
    assert(saleKhiJv.status === 201, `Karachi Sales JV failed: ${JSON.stringify(saleKhiJv.json)}`);

    // E. Operating Expense tagged to Cost Center & Profit Center: Rs. 25,000 via Bank
    const expRes = await httpReq(
      baseUrl,
      'POST',
      '/accounting/expenses',
      {
        branchId: brA1.id,
        expenseAccountId: coaA['6010'].id,
        paidFromAccountId: coaA['1020'].id,
        costCenterId: ccId,
        profitCenterId: pcId,
        expenseCategory: 'FUEL_FLEET',
        amount: 25000,
        expenseDate: '2026-08-20',
        description: 'Lahore fleet diesel August run',
      },
      'ACCOUNTANT'
    );
    assert(expRes.status === 201, `Expense post failed: ${JSON.stringify(expRes.json)}`);

    // Insert an unposted DRAFT entry in DB directly to ensure Rule 1 ("All reports derive from posted entries only") ignores DRAFT
    const [draftJe] = await db
      .insert(journalEntries)
      .values({
        companyId: companyAId,
        branchId: brA1.id,
        financialYearId: fy26Id,
        voucherNumber: `DRAFT-${suffix}`,
        voucherType: 'JV',
        entryDate: '2026-08-22',
        description: 'Unposted draft must not appear in reports',
        status: 'DRAFT',
        totalDebit: '999999.00',
        totalCredit: '999999.00',
        createdBy: testUserId,
      })
      .returning();
    await db.insert(journalEntryLines).values([
      { companyId: companyAId, journalEntryId: draftJe.id, accountId: coaA['1010'].id, debit: '999999.00', credit: '0.00' },
      { companyId: companyAId, journalEntryId: draftJe.id, accountId: coaA['4010'].id, debit: '0.00', credit: '999999.00' },
    ]);

    // Verify Financial Statements!
    const tbRes = await httpReq(baseUrl, 'GET', `/accounting/statements/trial-balance?financialYearId=${fy26Id}`, undefined, 'ACCOUNTANT');
    assert(tbRes.status === 200 && tbRes.json.totals.isBalanced, 'Trial Balance must be balanced');
    assert(Math.abs(tbRes.json.totals.closingDebit - tbRes.json.totals.closingCredit) < 0.01, 'TB Dr != Cr');

    const pnlRes = await httpReq(baseUrl, 'GET', `/accounting/statements/profit-loss?financialYearId=${fy26Id}`, undefined, 'ACCOUNTANT');
    assert(pnlRes.status === 200, 'P&L failed');
    // Revenue = 200,000 + 80,000 = 280,000 (DRAFT 999,999 must be ignored!), COGS = 120,000, OpEx = 25,000 => Net Profit = 135,000
    assert(pnlRes.json.summary.totalRevenue === 280000, `Expected P&L revenue 280000, got ${pnlRes.json.summary.totalRevenue}`);
    assert(pnlRes.json.summary.totalCogs === 120000, `Expected COGS 120000, got ${pnlRes.json.summary.totalCogs}`);
    assert(pnlRes.json.summary.totalOperatingExpenses === 25000, `Expected OpEx 25000, got ${pnlRes.json.summary.totalOperatingExpenses}`);
    assert(pnlRes.json.summary.netProfit === 135000, `Expected Net Profit 135000, got ${pnlRes.json.summary.netProfit}`);

    const bsRes = await httpReq(baseUrl, 'GET', `/accounting/statements/balance-sheet?financialYearId=${fy26Id}`, undefined, 'ACCOUNTANT');
    assert(bsRes.status === 200 && bsRes.json.summary.isBalanced, `Balance Sheet unbalanced: ${JSON.stringify(bsRes.json.summary)}`);
    // Bank = 500k - 100k - 120k + 80k - 25k = 335,000; AR = 236,000; Fleet = 100,000 => Total Assets = 671,000
    // Liabilities = GST 36,000; Equity = Share Capital 500,000 + Current Earnings 135,000 = 635,000 => L+E = 671,000
    assert(bsRes.json.summary.totalAssets === 671000, `Expected Assets 671000, got ${bsRes.json.summary.totalAssets}`);
    assert(bsRes.json.summary.totalLiabilitiesAndEquity === 671000, `Expected L+E 671000, got ${bsRes.json.summary.totalLiabilitiesAndEquity}`);

    const cfRes = await httpReq(baseUrl, 'GET', `/accounting/statements/cash-flow?financialYearId=${fy26Id}`, undefined, 'ACCOUNTANT');
    assert(cfRes.status === 200 && Math.abs(cfRes.json.summary.cashVariance) < 0.01, `Cash Flow unreconciled: ${JSON.stringify(cfRes.json.summary)}`);
    // Operating Cash Flow = -65,000 (-120k COGS + 80k cash sales - 25k expense), Investing = -100,000, Financing = +500,000 => Net Change = 335,000
    assert(cfRes.json.summary.netOperatingCash === -65000, `Expected Operating CF -65000, got ${cfRes.json.summary.netOperatingCash}`);
    assert(cfRes.json.summary.netInvestingCash === -100000, `Expected Investing CF -100000, got ${cfRes.json.summary.netInvestingCash}`);
    assert(cfRes.json.summary.netFinancingCash === 500000, `Expected Financing CF 500000, got ${cfRes.json.summary.netFinancingCash}`);
    assert(cfRes.json.summary.closingCashBalance === 335000, `Expected Closing Cash 335000, got ${cfRes.json.summary.closingCashBalance}`);

    const glRes = await httpReq(baseUrl, 'GET', `/accounting/ledger?accountId=${coaA['1020'].id}&financialYearId=${fy26Id}`, undefined, 'ACCOUNTANT');
    assert(glRes.status === 200 && glRes.json.closingBalance === 335000, `GL Bank closing balance expected 335000, got ${glRes.json?.closingBalance}`);
    console.log('[PASS] Trial Balance, P&L (DRAFT excluded), Balance Sheet, Cash Flow & General Ledger verified');

    // ------------------------------------------------------------------------
    // 4. Period Closing Lock & Authorized Reopening
    // ------------------------------------------------------------------------
    const augPeriod = periods26.find((p) => p.periodCode === '2026-08')!;
    const closeAugRes = await httpReq(baseUrl, 'POST', `/accounting/periods/${augPeriod.id}/close`, { notes: 'August monthly close' }, 'ACCOUNTANT');
    assert(closeAugRes.status === 200 && closeAugRes.json.status === 'CLOSED', `Close period failed: ${JSON.stringify(closeAugRes.json)}`);

    // Attempt to post JV & operational Expense into closed period 2026-08 -> MUST FAIL 400
    const blockedJv = await httpReq(
      baseUrl,
      'POST',
      '/accounting/journal-entries',
      {
        voucherType: 'JV',
        entryDate: '2026-08-25',
        description: 'Should be blocked in closed Aug period',
        lines: [
          { accountId: coaA['6010'].id, debit: 500, credit: 0 },
          { accountId: coaA['1020'].id, debit: 0, credit: 500 },
        ],
      },
      'ACCOUNTANT'
    );
    assert(blockedJv.status === 400 && blockedJv.json.error.includes('CLOSED'), `Expected closed period block, got ${blockedJv.status}`);

    const blockedExp = await httpReq(
      baseUrl,
      'POST',
      '/accounting/expenses',
      {
        branchId: brA1.id,
        expenseAccountId: coaA['6010'].id,
        paidFromAccountId: coaA['1020'].id,
        amount: 500,
        expenseDate: '2026-08-26',
        description: 'Blocked closed period expense',
      },
      'ACCOUNTANT'
    );
    assert(blockedExp.status === 400, `Expected closed period block on expense, got ${blockedExp.status}`);

    // Unauthorized role (BRANCH_MANAGER) cannot reopen period -> 403
    const unauthReopen = await httpReq(
      baseUrl,
      'POST',
      `/accounting/periods/${augPeriod.id}/reopen`,
      { reason: 'Unauthorized attempt' },
      'BRANCH_MANAGER'
    );
    assert(unauthReopen.status === 403, `Expected 403 for BRANCH_MANAGER reopen, got ${unauthReopen.status}`);

    // Authorized reopen with reason -> 200 + audit log + notification
    const authReopen = await httpReq(
      baseUrl,
      'POST',
      `/accounting/periods/${augPeriod.id}/reopen`,
      { reason: 'Late August courier bill adjustment approved by CFO' },
      'ACCOUNTANT'
    );
    assert(authReopen.status === 200 && authReopen.json.status === 'REOPENED', 'Authorized reopen failed');
    const reopenNotifs = await db
      .select()
      .from(notifications)
      .where(and(eq(notifications.companyId, companyAId), eq(notifications.entityId, augPeriod.id)));
    assert(reopenNotifs.length >= 1, 'Expected audit notification on period reopen');
    console.log('[PASS] Closed-period posting lock & authorized reopen with audit trail verified');

    // ------------------------------------------------------------------------
    // 5. Immutable Reversal Entries
    // ------------------------------------------------------------------------
    const tempJv = await httpReq(
      baseUrl,
      'POST',
      '/accounting/journal-entries',
      {
        voucherType: 'JV',
        entryDate: '2026-08-28',
        branchId: brA1.id,
        description: 'Accidental duplicate bank fee to reverse',
        lines: [
          { accountId: coaA['6040'].id, branchId: brA1.id, costCenterId: ccId, debit: 4500, credit: 0 },
          { accountId: coaA['1020'].id, branchId: brA1.id, debit: 0, credit: 4500 },
        ],
      },
      'ACCOUNTANT'
    );
    assert(tempJv.status === 201, `Temp JV post failed: ${JSON.stringify(tempJv.json)}`);

    const revRes = await httpReq(
      baseUrl,
      'POST',
      `/accounting/journal-entries/${tempJv.json.id}/reverse`,
      { reason: 'Duplicate entry reversal', reversalDate: '2026-08-28' },
      'ACCOUNTANT'
    );
    assert(revRes.status === 201 && revRes.json.voucherType === 'REVERSAL', `Reversal failed: ${JSON.stringify(revRes.json)}`);

    // Cannot reverse twice or reverse a REVERSAL voucher
    const doubleRev = await httpReq(
      baseUrl,
      'POST',
      `/accounting/journal-entries/${tempJv.json.id}/reverse`,
      { reason: 'Double reverse attempt', reversalDate: '2026-08-28' },
      'ACCOUNTANT'
    );
    assert(doubleRev.status === 400, `Expected 400 on double reversal, got ${doubleRev.status}`);

    const revOfRev = await httpReq(
      baseUrl,
      'POST',
      `/accounting/journal-entries/${revRes.json.id}/reverse`,
      { reason: 'Reverse reversal attempt', reversalDate: '2026-08-28' },
      'ACCOUNTANT'
    );
    assert(revOfRev.status === 400, `Expected 400 reversing a REVERSAL voucher, got ${revOfRev.status}`);

    // Verify P&L Net Profit remained untouched at 135,000 after reversal!
    const pnlAfterRev = await httpReq(baseUrl, 'GET', `/accounting/statements/profit-loss?financialYearId=${fy26Id}`, undefined, 'ACCOUNTANT');
    assert(pnlAfterRev.json.summary.netProfit === 135000, `Net Profit should remain 135000 after reversal, got ${pnlAfterRev.json.summary.netProfit}`);
    console.log('[PASS] Immutable journal reversal & net-zero ledger impact verified');

    // ------------------------------------------------------------------------
    // 6. Bank Reconciliation Workflow (Match + Adjustment JV + Finalize = 0.00 diff)
    // ------------------------------------------------------------------------
    // Book Bank balance at 2026-08-31 = 335,000 (from Capital +500k, Fleet -100k, COGS -120k, Khi +80k, Diesel -25k, reversed 4.5k).
    // Suppose on Bank Statement (2026-08-31):
    //   Cleared Capital +500,000
    //   Cleared Fleet -100,000
    //   Cleared COGS -120,000
    //   Cleared Diesel -25,000
    //   Unrecorded Bank Fee -1,500 (on statement, NOT yet in books!)
    //   Deposit in Transit: Karachi Sale +80,000 is in books, NOT yet on statement!
    //   Statement Closing Balance = 500,000 - 100,000 - 120,000 - 25,000 - 1,500 = 253,500!
    const brsCreate = await httpReq(
      baseUrl,
      'POST',
      '/accounting/bank-reconciliations',
      {
        bankAccountId: coaA['1020'].id,
        branchId: brA1.id,
        statementDate: '2026-08-31',
        periodStart: '2026-07-01',
        periodEnd: '2026-08-31',
        statementOpeningBalance: 0,
        statementClosingBalance: 253500,
        statementLines: [
          { txnDate: '2026-07-05', referenceNo: 'CHQ-001', description: 'Equity deposit', debitAmount: 0, creditAmount: 500000 },
          { txnDate: '2026-07-15', referenceNo: 'IBFT-02', description: 'Fleet vehicle vendor', debitAmount: 100000, creditAmount: 0 },
          { txnDate: '2026-08-12', referenceNo: 'IBFT-03', description: 'Stock procurement', debitAmount: 120000, creditAmount: 0 },
          { txnDate: '2026-08-20', referenceNo: 'POS-04', description: 'Diesel payment', debitAmount: 25000, creditAmount: 0 },
          { txnDate: '2026-08-31', referenceNo: 'FEE-05', description: 'Monthly SMS & IBFT charges', debitAmount: 1500, creditAmount: 0 },
        ],
      },
      'ACCOUNTANT'
    );
    assert(brsCreate.status === 201, `Create BRS failed: ${JSON.stringify(brsCreate.json)}`);
    const brsId = brsCreate.json.reconciliation.id;
    const stmtLines: any[] = brsCreate.json.statementLines;
    const bookLines: any[] = brsCreate.json.bookLines;

    // Match the 4 cleared lines + match the reversed pair so only KHI +80,000 remains Deposit in Transit
    const matchByDescAndAmt = async (stmtDesc: string, amt: number, isDebitBook: boolean) => {
      const sl = stmtLines.find((s) => s.description === stmtDesc)!;
      const bl = bookLines.find((b) => (isDebitBook ? b.debit === amt : b.credit === amt) && !b.isMatchedInSession)!;
      assert(sl && bl, `Missing match pair for ${stmtDesc}`);
      const mRes = await httpReq(
        baseUrl,
        'POST',
        `/accounting/bank-reconciliations/${brsId}/match`,
        { statementLineId: sl.id, journalLineId: bl.lineId },
        'ACCOUNTANT'
      );
      assert(mRes.status === 200, `Match failed: ${JSON.stringify(mRes.json)}`);
    };

    await matchByDescAndAmt('Equity deposit', 500000, true);
    await matchByDescAndAmt('Fleet vehicle vendor', 100000, false);
    await matchByDescAndAmt('Stock procurement', 120000, false);
    await matchByDescAndAmt('Diesel payment', 25000, false);

    // Finalizing before bank fee adjustment must fail with difference = -1500 (plus reversed pair nets to 0)
    const preAdjFinalize = await httpReq(baseUrl, 'POST', `/accounting/bank-reconciliations/${brsId}/finalize`, {}, 'ACCOUNTANT');
    assert(preAdjFinalize.status === 400, `Expected finalize block when diff != 0, got ${preAdjFinalize.status}`);

    // Post Bank Fee Adjustment JV for Rs. 1,500
    const feeStmt = stmtLines.find((s) => s.description === 'Monthly SMS & IBFT charges')!;
    const adjRes = await httpReq(
      baseUrl,
      'POST',
      `/accounting/bank-reconciliations/${brsId}/adjustment`,
      { statementLineId: feeStmt.id, adjustmentType: 'BANK_CHARGES', description: 'August bank SMS charges' },
      'ACCOUNTANT'
    );
    assert(adjRes.status === 201, `BRS adjustment failed: ${JSON.stringify(adjRes.json)}`);
    assert(
      Math.abs(adjRes.json.summary.differenceAmount) < 0.01,
      `Expected 0.00 BRS difference after adjustment, got ${adjRes.json.summary.differenceAmount}`
    );

    const finRes = await httpReq(baseUrl, 'POST', `/accounting/bank-reconciliations/${brsId}/finalize`, {}, 'ACCOUNTANT');
    assert(finRes.status === 200 && finRes.json.reconciliation.status === 'RECONCILED', `BRS finalize failed: ${JSON.stringify(finRes.json)}`);

    const clearedCount = finRes.json.bookLines.filter((b: any) => b.isReconciled).length;
    assert(clearedCount >= 5, `Expected >= 5 book lines marked isReconciled=true, got ${clearedCount}`);
    console.log('[PASS] Bank Reconciliation matching, adjustment JV, zero-difference validation & locking verified');

    // ------------------------------------------------------------------------
    // 7. Cost Centers, Profit Centers, Branch-Wise & Consolidated Statements
    // ------------------------------------------------------------------------
    const centerPerf = await httpReq(baseUrl, 'GET', `/accounting/centers/performance?financialYearId=${fy26Id}`, undefined, 'ACCOUNTANT');
    assert(centerPerf.status === 200, 'Center performance failed');
    const lhrCc = centerPerf.json.costCenters.find((c: any) => c.id === ccId);
    assert(lhrCc.actualCost === 25000 && lhrCc.variance === 75000, `Cost center actual/variance mismatch: ${JSON.stringify(lhrCc)}`);
    const primaryPc = centerPerf.json.profitCenters.find((p: any) => p.id === pcId);
    assert(
      primaryPc.actualRevenue === 200000 && primaryPc.actualCogs === 120000 && primaryPc.actualExpenses === 25000 && primaryPc.actualNetProfit === 55000,
      `Profit center P&L mismatch: ${JSON.stringify(primaryPc)}`
    );

    // Branch-wise financial report
    const branchWise = await httpReq(baseUrl, 'GET', `/accounting/reports/branch-wise?financialYearId=${fy26Id}`, undefined, 'ACCOUNTANT');
    assert(branchWise.status === 200 && branchWise.json.branches.length === 2, 'Branch-wise report failed');
    const lhrBranch = branchWise.json.branches.find((b: any) => b.branchId === brA1.id);
    const khiBranch = branchWise.json.branches.find((b: any) => b.branchId === brA2.id);
    // LHR: Rev 200k - COGS 120k - Diesel 25k - BankCharges 1.5k = 53,500
    assert(lhrBranch.netProfit === 53500, `Expected LHR netProfit 53500, got ${lhrBranch.netProfit}`);
    assert(khiBranch.netProfit === 80000, `Expected KHI netProfit 80000, got ${khiBranch.netProfit}`);

    // Branch manager cross-branch isolation check
    const bmCross = await httpReq(
      baseUrl,
      'GET',
      `/accounting/statements/profit-loss?branchId=${brA2.id}`,
      undefined,
      'BRANCH_MANAGER',
      { 'x-test-branch': brA1.id }
    );
    assert(bmCross.status === 403, `Expected 403 cross-branch P&L access for BRANCH_MANAGER, got ${bmCross.status}`);

    // Seed an entry in Company B to verify Consolidated Statements vs Company Isolation
    await db.insert(financialYears).values({
      companyId: companyBId,
      label: 'FY 2026-27',
      startDate: '2026-07-01',
      endDate: '2027-06-30',
      isClosed: false,
    });
    const bJv = await httpReq(
      baseUrl,
      'POST',
      '/accounting/journal-entries',
      {
        voucherType: 'RV',
        entryDate: '2026-08-15',
        branchId: brB1.id,
        description: 'Company B pharma sales',
        lines: [
          { accountId: coaB['1020'].id, branchId: brB1.id, debit: 150000, credit: 0 },
          { accountId: coaB['4010'].id, branchId: brB1.id, debit: 0, credit: 150000 },
        ],
      },
      'ACCOUNTANT',
      { 'x-test-company': companyBId, 'x-test-branch': brB1.id }
    );
    assert(bJv.status === 201, `Company B JV failed: ${JSON.stringify(bJv.json)}`);

    // Company Admin / Accountant CANNOT access consolidated endpoint -> 403
    const consDenied = await httpReq(baseUrl, 'GET', '/accounting/reports/consolidated', undefined, 'COMPANY_ADMIN');
    assert(consDenied.status === 403, `Expected 403 for COMPANY_ADMIN on consolidated, got ${consDenied.status}`);

    // GROUP_ADMIN can access consolidated across Company A + Company B
    const consOk = await httpReq(
      baseUrl,
      'GET',
      `/accounting/reports/consolidated?companyIds=${companyAId},${companyBId}`,
      undefined,
      'GROUP_ADMIN'
    );
    assert(consOk.status === 200 && consOk.json.companyCount === 2, `Consolidated failed: ${JSON.stringify(consOk.json)}`);
    // Company A Rev 280,000 + Company B Rev 150,000 = 430,000
    assert(consOk.json.consolidatedPnl.totalRevenue === 430000, `Expected consolidated rev 430000, got ${consOk.json.consolidatedPnl.totalRevenue}`);
    // Company A Net Profit 133,500 + Company B 150,000 = 283,500
    assert(consOk.json.consolidatedPnl.netProfit === 283500, `Expected consolidated netProfit 283500, got ${consOk.json.consolidatedPnl.netProfit}`);
    console.log('[PASS] Cost/Profit centers, Branch-wise isolation & Group Consolidated Statements verified');

    // ------------------------------------------------------------------------
    // 8. Financial Year Closing & Opening Balance Carry Forward
    // ------------------------------------------------------------------------
    const closeFyRes = await httpReq(
      baseUrl,
      'POST',
      `/accounting/financial-years/${fy26Id}/close`,
      {
        notes: 'FY 2026-27 statutory closing',
        carryForward: true,
        nextFyLabel: 'FY 2027-28',
        nextStartDate: '2027-07-01',
        nextEndDate: '2028-06-30',
      },
      'ACCOUNTANT'
    );
    assert(closeFyRes.status === 200, `FY Close failed: ${JSON.stringify(closeFyRes.json)}`);
    assert(closeFyRes.json.netProfit === 133500, `Expected closing netProfit 133500, got ${closeFyRes.json.netProfit}`);
    const fy27Id = closeFyRes.json.carryForward.targetFinancialYear.id;

    // Historical P&L for closed FY 2026-27 MUST still report Revenue 280,000 & Net Profit 133,500
    const closedPnl = await httpReq(baseUrl, 'GET', `/accounting/statements/profit-loss?financialYearId=${fy26Id}`, undefined, 'ACCOUNTANT');
    assert(closedPnl.json.summary.netProfit === 133500, `Closed FY P&L corrupted: ${closedPnl.json.summary.netProfit}`);

    // Balance Sheet for FY 2026-27 after closing entry remains balanced
    const closedBs = await httpReq(baseUrl, 'GET', `/accounting/statements/balance-sheet?financialYearId=${fy26Id}`, undefined, 'ACCOUNTANT');
    assert(closedBs.json.summary.isBalanced, 'Closed FY Balance Sheet out of balance');

    // Posting into closed FY 2026-27 MUST BE BLOCKED
    const postClosedFy = await httpReq(
      baseUrl,
      'POST',
      '/accounting/journal-entries',
      {
        voucherType: 'JV',
        entryDate: '2026-09-05',
        description: 'Should fail on closed FY',
        lines: [
          { accountId: coaA['1010'].id, debit: 100, credit: 0 },
          { accountId: coaA['3010'].id, debit: 0, credit: 100 },
        ],
      },
      'ACCOUNTANT'
    );
    assert(postClosedFy.status === 400 && postClosedFy.json.error.includes('CLOSED'), `Expected closed FY rejection, got ${postClosedFy.status}`);

    // Verify Carried-Forward FY 2027-28 Trial Balance & Balance Sheet!
    const fy27Tb = await httpReq(baseUrl, 'GET', `/accounting/statements/trial-balance?financialYearId=${fy27Id}`, undefined, 'ACCOUNTANT');
    assert(fy27Tb.status === 200 && fy27Tb.json.totals.isBalanced, 'FY 2027-28 carried-forward TB unbalanced');
    const retainedRow = fy27Tb.json.rows.find((r: any) => r.accountCode === '3020');
    assert(retainedRow.openingCredit === 133500, `Expected Retained Earnings carry-forward 133500, got ${retainedRow?.openingCredit}`);
    const salesFy27 = fy27Tb.json.rows.find((r: any) => r.accountCode === '4010');
    assert(salesFy27.openingDebit === 0 && salesFy27.openingCredit === 0, 'Income account 4010 must reset to 0 on carry forward');
    console.log('[PASS] Financial Year Closing, Closed-FY lock, Retained Earnings transfer & Opening Balance Carry Forward verified');

    // ------------------------------------------------------------------------
    // 9. Receivables Aging, Payables Aging, FBR Tax Reporting & Expense Analysis
    // ------------------------------------------------------------------------
    const [distA] = await db
      .insert(distributors)
      .values({
        companyId: companyAId,
        branchId: brA1.id,
        code: `DST-${suffix}`,
        businessName: 'Lahore Dist Co',
        ownerName: 'Tariq Mahmood',
        cnic: '35202-1234567-1',
        phone: '+923001234567',
        city: 'Lahore',
        creditLimit: '1000000.00',
        creditDays: 30,
      })
      .returning();
    const [whA] = await db
      .insert(warehouses)
      .values({ companyId: companyAId, branchId: brA1.id, name: 'LHR Aging Store', code: `WH-${suffix}` })
      .returning();

    const [invAging] = await db
      .insert(salesInvoices)
      .values({
        companyId: companyAId,
        branchId: brA1.id,
        warehouseId: whA.id,
        invoiceNumber: `INV-AGING-${suffix}`,
        distributorId: distA.id,
        invoiceDate: '2026-07-01',
        dueDate: '2026-07-31',
        subtotal: '50000.00',
        taxTotal: '9000.00',
        netTotal: '59000.00',
        paidAmount: '0.00',
        paymentStatus: 'UNPAID',
        status: 'POSTED',
      })
      .returning();

    const [supA] = await db
      .insert(suppliers)
      .values({
        companyId: companyAId,
        code: `SUP-${suffix}`,
        name: 'National Packaging Mill',
        phone: '+923007654321',
        city: 'Lahore',
        creditDays: 30,
      })
      .returning();
    await db.insert(purchases).values({
      companyId: companyAId,
      branchId: brA1.id,
      warehouseId: whA.id,
      supplierId: supA.id,
      poNumber: `PO-AGING-${suffix}`,
      orderDate: '2026-09-01',
      status: 'RECEIVED',
      subtotal: '40000.00',
      taxTotal: '7200.00',
      netTotal: '47200.00',
      paidAmount: '0.00',
    });

    await db.insert(taxRecords).values({
      companyId: companyAId,
      invoiceType: 'SALES',
      invoiceId: invAging.id,
      periodMonth: '2026-08',
      invoiceNumber: `INV-TAX-${suffix}`,
      partyName: 'Lahore Dist Co',
      ntn: '1234567-8',
      taxableAmount: '200000.00',
      gstRate: '18.00',
      gstAmount: '36000.00',
      fbrStatus: 'PENDING',
    });

    const agingRes = await httpReq(baseUrl, 'GET', '/accounting/reports/aging?asOfDate=2026-10-15', undefined, 'ACCOUNTANT');
    assert(agingRes.status === 200 && agingRes.json.receivables.summary.total === 59000, `Receivables aging mismatch: ${JSON.stringify(agingRes.json?.receivables?.summary)}`);
    assert(agingRes.json.receivables.summary.d90Plus === 59000, 'Expected AR invoice dated 2026-07-01 asOf 2026-10-15 (106 days) in 90+ bucket');
    assert(agingRes.json.payables.summary.total === 47200, `Payables aging mismatch: ${JSON.stringify(agingRes.json?.payables?.summary)}`);
    assert(agingRes.json.payables.summary.d31_60 === 47200, 'Expected AP bill dated 2026-09-01 asOf 2026-10-15 (44 days) in 31-60 bucket');

    const taxRes = await httpReq(baseUrl, 'GET', '/accounting/reports/tax?periodMonth=2026-08', undefined, 'ACCOUNTANT');
    assert(taxRes.status === 200 && taxRes.json.summary.outputGst === 36000, 'Tax report output GST mismatch');

    const taxExportRes = await httpReq(baseUrl, 'POST', '/accounting/tax-records/export', { periodMonth: '2026-08' }, 'ACCOUNTANT');
    assert(taxExportRes.status === 200 && taxExportRes.json.exportedCount === 1, 'Tax export count mismatch');

    const expRep = await httpReq(baseUrl, 'GET', `/accounting/reports/expenses?financialYearId=${fy26Id}`, undefined, 'ACCOUNTANT');
    assert(
      expRep.status === 200 &&
        expRep.json.summary.totalCogs === 120000 &&
        expRep.json.summary.totalOperatingExpenses === 26500 &&
        expRep.json.byCostCenter.length === 1 &&
        expRep.json.byProfitCenter.length === 1,
      `Expense analysis mismatch: ${JSON.stringify(expRep.json?.summary)}`
    );
    console.log('[PASS] Receivables/Payables Aging, FBR Tax Reporting/Export & Multi-dimensional Expense Analysis verified');

    // ------------------------------------------------------------------------
    // 10. PostgreSQL FORCE RLS Isolation across all 6 new accounting tables
    // ------------------------------------------------------------------------
    const rlsClient = await appPool.connect();
    try {
      await rlsClient.query('BEGIN');
      await rlsClient.query(`SELECT set_config('app.rls_mode', 'STRICT', true), set_config('app.company_id', $1, true)`, [
        companyBId,
      ]);
      const checks = [
        await rlsClient.query('SELECT id FROM accounting_periods'),
        await rlsClient.query('SELECT id FROM financial_year_opening_balances'),
        await rlsClient.query('SELECT id FROM cost_centers'),
        await rlsClient.query('SELECT id FROM profit_centers'),
        await rlsClient.query('SELECT id FROM bank_reconciliations'),
        await rlsClient.query('SELECT id FROM bank_statement_lines'),
      ];
      // Company B has only 1 cost center (`ccCompB`) and 0 in the other 5 tables; none of Company A's rows should leak!
      assert(
        checks[0].rows.length === 0 &&
          checks[1].rows.length === 0 &&
          checks[2].rows.length === 1 &&
          checks[3].rows.length === 0 &&
          checks[4].rows.length === 0 &&
          checks[5].rows.length === 0,
        `RLS leak detected between companies: ${checks.map((c) => c.rows.length).join(',')}`
      );
      await rlsClient.query('ROLLBACK');
    } finally {
      rlsClient.release();
    }
    console.log('[PASS] PostgreSQL FORCE ROW LEVEL SECURITY STRICT mode verified across all 6 new accounting tables');
    console.log('=== ALL ENHANCED DOUBLE-ENTRY ACCOUNTING E2E TESTS PASSED ===');
  } finally {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    const client = await adminPool.connect();
    try {
      const cids = [companyAId, companyBId].filter(Boolean);
      if (cids.length > 0) {
        await client.query(`DELETE FROM bank_statement_lines WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM bank_reconciliations WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM financial_year_opening_balances WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM accounting_periods WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM expenses WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM tax_records WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM sales_invoices WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM purchases WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM suppliers WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM warehouses WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM distributors WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM credit_control_policies WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM notifications WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM audit_logs WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM journal_entry_lines WHERE company_id = ANY($1::uuid[])`, [cids]);
        // Clear self-referencing reversed_entry_id & FY closing links before deleting JEs/FYs
        await client.query(`UPDATE financial_years SET closing_journal_entry_id = NULL, carried_forward_to_fy_id = NULL WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`UPDATE journal_entries SET reversed_entry_id = NULL WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM journal_entries WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM financial_years WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM cost_centers WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM profit_centers WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM accounts WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM branches WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM companies WHERE id = ANY($1::uuid[])`, [cids]);
      }
      if (testUserId) {
        await client.query(`DELETE FROM users WHERE id = $1`, [testUserId]);
      }
    } finally {
      client.release();
      await adminPool.end();
      await appPool.end();
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
