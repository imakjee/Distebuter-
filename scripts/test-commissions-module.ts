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
  claims,
  claimSettlements,
  commissionLineItems,
  commissionPolicies,
  commissionRules,
  commissionRuns,
  commissionStatements,
  companies,
  customers,
  employees,
  financialYears,
  incentiveSlabs,
  journalEntries,
  journalEntryLines,
  organizations,
  payrollItems,
  payrollRuns,
  permissions,
  productBrands,
  productCategories,
  products,
  productUnits,
  receipts,
  returns,
  returnItems,
  rolePermissions,
  roles,
  salesInvoiceItems,
  salesInvoices,
  salesmen,
  stockBatches,
  territories,
  users,
  warehouses,
} from '../src/db/schema.ts';
import { syncModulePermissions } from '../src/db/seed.ts';
import { AuthRequest, TenantContext } from '../src/middleware/auth.ts';
import commissionsRoutes from '../src/server/routes/commissions.routes.ts';
import fieldPortalFinanceRoutes from '../src/server/routes/field-portal-finance.routes.ts';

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
  headersOverride?: Record<string, string>
) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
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

async function seedAccountsForCompany(companyId: string) {
  const defs = [
    { accountCode: '1010', accountName: 'Cash in Hand', accountType: 'ASSET', subType: 'CASH', statementGroup: 'CURRENT_ASSET', cashFlowCategory: 'CASH_EQUIVALENT', isPostable: true },
    { accountCode: '1020', accountName: 'HBL Bank Main', accountType: 'ASSET', subType: 'BANK', statementGroup: 'CURRENT_ASSET', cashFlowCategory: 'CASH_EQUIVALENT', isPostable: true },
    { accountCode: '1200', accountName: 'Accounts Receivable', accountType: 'ASSET', subType: 'AR', statementGroup: 'CURRENT_ASSET', cashFlowCategory: 'OPERATING', isPostable: true },
    { accountCode: '2200', accountName: 'GST & Withholding Tax Payable', accountType: 'LIABILITY', subType: 'TAX_PAYABLE', statementGroup: 'CURRENT_LIABILITY', cashFlowCategory: 'OPERATING', isPostable: true },
    { accountCode: '4100', accountName: 'Gross Sales Revenue', accountType: 'REVENUE', subType: 'SALES', statementGroup: 'REVENUE', cashFlowCategory: 'OPERATING', isPostable: true },
    { accountCode: '5200', accountName: 'Salaries & Commissions Expense', accountType: 'EXPENSE', subType: 'PAYROLL', statementGroup: 'OPERATING_EXPENSE', cashFlowCategory: 'OPERATING', isPostable: true },
  ];
  const map: Record<string, string> = {};
  for (const d of defs) {
    const [row] = await db.insert(accounts).values({ companyId, ...d }).returning();
    map[d.subType] = row.id;
  }
  return map;
}

async function main() {
  console.log('--- Testing Salesman Commission & Incentive Management Module ---');
  await syncModulePermissions();

  const permRows = await db.select().from(permissions);
  const roleRows = await db.select().from(roles);
  const roleMap = new Map(roleRows.map((r) => [r.code, r.id]));
  const rpRows = await db.select().from(rolePermissions);
  const permById = new Map(permRows.map((p) => [p.id, `${p.moduleKey}:${p.actionKey}`]));

  const buildPermSet = (roleCode: string) => {
    const rId = roleMap.get(roleCode);
    if (!rId) return new Set<string>();
    const set = new Set<string>();
    for (const rp of rpRows) {
      if (rp.roleId === rId) {
        const key = permById.get(rp.permissionId);
        if (key) set.add(key);
      }
    }
    return set;
  };

  const uidAdmin = crypto.randomUUID();
  const uidSm1 = crypto.randomUUID();
  const uidSm2 = crypto.randomUUID();
  const orgId = crypto.randomUUID();
  const compAId = crypto.randomUUID();
  const compBId = crypto.randomUUID();

  let server: http.Server | null = null;
  try {
    // Seed users, org, two isolated companies
    await db.insert(users).values([
      { id: uidAdmin, uid: `fb-comm-adm-${uidAdmin.slice(0, 8)}`, email: `adm-${uidAdmin.slice(0, 6)}@test.pk`, fullName: 'Commission Admin' },
      { id: uidSm1, uid: `fb-comm-sm1-${uidSm1.slice(0, 8)}`, email: `sm1-${uidSm1.slice(0, 6)}@test.pk`, fullName: 'Bilal Tariq' },
      { id: uidSm2, uid: `fb-comm-sm2-${uidSm2.slice(0, 8)}`, email: `sm2-${uidSm2.slice(0, 6)}@test.pk`, fullName: 'Usman Raza' },
    ]);

    await db.insert(organizations).values({
      id: orgId,
      name: `Comm Test Group ${orgId.slice(0, 6)}`,
      code: `CTG-${orgId.slice(0, 6)}`,
    });

    await db.insert(companies).values([
      {
        id: compAId,
        organizationId: orgId,
        name: 'Lahore Distribution Alpha',
        legalName: 'Lahore Distribution Alpha Pvt Ltd',
        code: `LDA-${compAId.slice(0, 6)}`,
      },
      {
        id: compBId,
        organizationId: orgId,
        name: 'Karachi Distribution Beta',
        legalName: 'Karachi Distribution Beta Pvt Ltd',
        code: `KDB-${compBId.slice(0, 6)}`,
      },
    ]);

    const [branchA] = await db
      .insert(branches)
      .values({ companyId: compAId, name: 'Lahore Central', code: 'LHR-C', city: 'Lahore', province: 'Punjab' })
      .returning();
    const [whA] = await db
      .insert(warehouses)
      .values({ companyId: compAId, branchId: branchA.id, name: 'LHR Main WH', code: 'WH-LHR' })
      .returning();
    const [terr1] = await db
      .insert(territories)
      .values({ companyId: compAId, branchId: branchA.id, code: 'TR-GUL', name: 'Gulberg Zone', city: 'Lahore' })
      .returning();
    const [terr2] = await db
      .insert(territories)
      .values({ companyId: compAId, branchId: branchA.id, code: 'TR-DHA', name: 'DHA Zone', city: 'Lahore' })
      .returning();

    await db.insert(financialYears).values({
      companyId: compAId,
      label: 'FY 2026-27',
      startDate: '2026-07-01',
      endDate: '2027-06-30',
      isClosed: false,
    });
    const accMapA = await seedAccountsForCompany(compAId);

    // Brands, Categories, Units, Products
    const [brandA] = await db.insert(productBrands).values({ companyId: compAId, name: 'NutraCare', code: 'BR-NC' }).returning();
    const [brandB] = await db.insert(productBrands).values({ companyId: compAId, name: 'VitaMax', code: 'BR-VM' }).returning();
    const [catA] = await db.insert(productCategories).values({ companyId: compAId, name: 'Beverages', code: 'CAT-BEV' }).returning();
    const [unitA] = await db.insert(productUnits).values({ companyId: compAId, name: 'Piece', shortCode: 'PCS', isBaseUnit: true }).returning();

    const [prod1] = await db
      .insert(products)
      .values({
        companyId: compAId,
        brandId: brandA.id,
        categoryId: catA.id,
        baseUnitId: unitA.id,
        sku: 'SKU-NC-01',
        name: 'NutraCare Elixir 500ml',
        purchasePrice: '350.0000',
        tradePrice: '500.0000',
        retailPrice: '600.0000',
      })
      .returning();

    const [prod2] = await db
      .insert(products)
      .values({
        companyId: compAId,
        brandId: brandB.id,
        categoryId: catA.id,
        baseUnitId: unitA.id,
        sku: 'SKU-VM-02',
        name: 'VitaMax Tonic 250ml',
        purchasePrice: '140.0000',
        tradePrice: '200.0000',
        retailPrice: '250.0000',
      })
      .returning();

    const [batch1] = await db
      .insert(stockBatches)
      .values({
        companyId: compAId,
        warehouseId: whA.id,
        productId: prod1.id,
        batchNumber: 'B-COMM-1',
        mfgDate: '2026-08-01',
        expiryDate: '2028-08-01',
        unitCost: '350.0000',
      })
      .returning();

    // Employees & Salesmen
    const [emp1] = await db
      .insert(employees)
      .values({
        companyId: compAId,
        branchId: branchA.id,
        userId: uidSm1,
        empCode: 'EMP-SM1',
        fullName: 'Bilal Tariq',
        cnic: '35202-1111111-1',
        phone: '+923001112233',
        department: 'Sales',
        designation: 'Senior Sales Officer',
        joiningDate: '2025-01-01',
        basicSalary: '60000.00',
        allowances: '10000.00',
      })
      .returning();

    const [emp2] = await db
      .insert(employees)
      .values({
        companyId: compAId,
        branchId: branchA.id,
        userId: uidSm2,
        empCode: 'EMP-SM2',
        fullName: 'Usman Raza',
        cnic: '35202-2222222-3',
        phone: '+923004445566',
        department: 'Sales',
        designation: 'Territory Sales Officer',
        joiningDate: '2025-02-01',
        basicSalary: '40000.00',
        allowances: '5000.00',
      })
      .returning();

    const [sm1] = await db
      .insert(salesmen)
      .values({
        companyId: compAId,
        branchId: branchA.id,
        employeeId: emp1.id,
        territoryId: terr1.id,
        salesmanCode: 'SM-001',
        monthlySalesTarget: '100000.00',
        monthlyRecoveryTarget: '80000.00',
        commissionRate: '1.50',
      })
      .returning();

    const [sm2] = await db
      .insert(salesmen)
      .values({
        companyId: compAId,
        branchId: branchA.id,
        employeeId: emp2.id,
        territoryId: terr2.id,
        salesmanCode: 'SM-002',
        monthlySalesTarget: '100000.00',
        monthlyRecoveryTarget: '80000.00',
        commissionRate: '1.50',
      })
      .returning();

    const [cust1] = await db
      .insert(customers)
      .values({
        companyId: compAId,
        branchId: branchA.id,
        territoryId: terr1.id,
        code: 'CUST-GUL-1',
        shopName: 'Al-Madina Pharmacy',
        ownerName: 'Haji Akram',
        phone: '+923011234567',
        city: 'Lahore',
      })
      .returning();

    const [cust2] = await db
      .insert(customers)
      .values({
        companyId: compAId,
        branchId: branchA.id,
        territoryId: terr2.id,
        code: 'CUST-DHA-1',
        shopName: 'DHA Super Store',
        ownerName: 'Kamran Malik',
        phone: '+923021234567',
        city: 'Lahore',
      })
      .returning();

    // Seed Invoices across 2026-10 (historical) & 2026-11 (current test period)
    const [jeOct] = await db
      .insert(journalEntries)
      .values({
        companyId: compAId,
        branchId: branchA.id,
        voucherNumber: `JV-OCT-${Date.now()}`,
        voucherType: 'SALES',
        entryDate: '2026-10-15',
        description: 'Oct Sale',
        status: 'POSTED',
        totalDebit: '50000.00',
        totalCredit: '50000.00',
      })
      .returning();

    const [invOct] = await db
      .insert(salesInvoices)
      .values({
        companyId: compAId,
        branchId: branchA.id,
        warehouseId: whA.id,
        customerId: cust1.id,
        salesmanId: sm1.id,
        invoiceNumber: 'INV-OCT-001',
        invoiceDate: '2026-10-15',
        subtotal: '50000.00',
        discountTotal: '0.00',
        taxTotal: '0.00',
        netTotal: '50000.00',
        status: 'POSTED',
        journalEntryId: jeOct.id,
      })
      .returning();
    await db.insert(salesInvoiceItems).values({
      salesInvoiceId: invOct.id,
      productId: prod2.id, // VitaMax (will use GLOBAL rule!)
      batchId: batch1.id,
      baseQty: '250.000',
      unitPrice: '200.0000',
      taxAmount: '0.00',
      costPrice: '140.0000',
      lineTotal: '50000.00',
    });

    // 2026-11 Invoices for SM1:
    // 1) Eligible POSTED invoice: Prod1 (100,000 net of tax) + Prod2 (20,000 net of tax) = 120,000
    const [jeNov1] = await db
      .insert(journalEntries)
      .values({
        companyId: compAId,
        branchId: branchA.id,
        voucherNumber: `JV-NOV1-${Date.now()}`,
        voucherType: 'SALES',
        entryDate: '2026-11-10',
        description: 'Nov Sale 1',
        status: 'POSTED',
        totalDebit: '120000.00',
        totalCredit: '120000.00',
      })
      .returning();

    const [invNov1] = await db
      .insert(salesInvoices)
      .values({
        companyId: compAId,
        branchId: branchA.id,
        warehouseId: whA.id,
        customerId: cust1.id,
        salesmanId: sm1.id,
        invoiceNumber: 'INV-NOV-001',
        invoiceDate: '2026-11-10',
        subtotal: '120000.00',
        discountTotal: '0.00',
        taxTotal: '0.00',
        netTotal: '120000.00',
        status: 'POSTED',
        journalEntryId: jeNov1.id,
      })
      .returning();
    await db.insert(salesInvoiceItems).values([
      {
        salesInvoiceId: invNov1.id,
        productId: prod1.id, // Product rule 5% -> 5,000
        batchId: batch1.id,
        baseQty: '200.000',
        unitPrice: '500.0000',
        taxAmount: '0.00',
        costPrice: '350.0000',
        lineTotal: '100000.00',
      },
      {
        salesInvoiceId: invNov1.id,
        productId: prod2.id, // Territory/Global rule
        batchId: batch1.id,
        baseQty: '100.000',
        unitPrice: '200.0000',
        taxAmount: '0.00',
        costPrice: '140.0000',
        lineTotal: '20000.00',
      },
    ]);

    // 2) Cancelled invoice for SM1 (MUST BE EXCLUDED!)
    await db.insert(salesInvoices).values({
      companyId: compAId,
      branchId: branchA.id,
      warehouseId: whA.id,
      customerId: cust1.id,
      salesmanId: sm1.id,
      invoiceNumber: 'INV-NOV-CANCEL',
      invoiceDate: '2026-11-12',
      subtotal: '99999.00',
      netTotal: '99999.00',
      status: 'CANCELLED',
    });

    // 3) Reversed JE invoice for SM1 (MUST BE EXCLUDED even if status wasn't updated!)
    const [jeNovRev] = await db
      .insert(journalEntries)
      .values({
        companyId: compAId,
        branchId: branchA.id,
        voucherNumber: `JV-NOV-REV-${Date.now()}`,
        voucherType: 'SALES',
        entryDate: '2026-11-13',
        description: 'Reversed Sale',
        status: 'REVERSED',
        totalDebit: '88888.00',
        totalCredit: '88888.00',
      })
      .returning();
    await db.insert(salesInvoices).values({
      companyId: compAId,
      branchId: branchA.id,
      warehouseId: whA.id,
      customerId: cust1.id,
      salesmanId: sm1.id,
      invoiceNumber: 'INV-NOV-REVJE',
      invoiceDate: '2026-11-13',
      subtotal: '88888.00',
      netTotal: '88888.00',
      status: 'POSTED',
      journalEntryId: jeNovRev.id,
    });

    // 4) Approved Return of Rs. 10,000 on Prod1 for INV-NOV-001 (MUST BE DEDUCTED: Rs 10,000 sales & 5% = Rs 500 commission!)
    const [retNov] = await db
      .insert(returns)
      .values({
        companyId: compAId,
        branchId: branchA.id,
        warehouseId: whA.id,
        returnNumber: 'RET-NOV-001',
        returnType: 'SALES_RETURN',
        salesInvoiceId: invNov1.id,
        customerId: cust1.id,
        reason: 'Damaged cartons',
        totalAmount: '10000.00',
        status: 'APPROVED',
        createdAt: new Date('2026-11-18T10:00:00Z'),
      })
      .returning();
    await db.insert(returnItems).values({
      returnId: retNov.id,
      productId: prod1.id,
      batchId: batch1.id,
      qtyBaseUnits: '20.000',
      unitAmount: '500.0000',
      lineTotal: '10000.00',
    });

    // 5) Credit Note Claim Settlement of Rs. 5,000 on INV-NOV-001
    const [claimNov] = await db
      .insert(claims)
      .values({
        companyId: compAId,
        branchId: branchA.id,
        claimNumber: 'CLM-NOV-001',
        claimType: 'PRICING_DIFFERENCE',
        partyType: 'CUSTOMER',
        customerId: cust1.id,
        invoiceSource: 'PRIMARY_INVOICE',
        salesInvoiceId: invNov1.id,
        claimDate: '2026-11-19',
        reason: 'Price diff credit note',
        claimedAmount: '5000.00',
        approvedAmount: '5000.00',
        status: 'SETTLED',
      })
      .returning();
    await db.insert(claimSettlements).values({
      claimId: claimNov.id,
      companyId: compAId,
      branchId: branchA.id,
      settlementNumber: 'CSET-NOV-001',
      settlementType: 'CREDIT_NOTE',
      settlementDate: '2026-11-20',
      settledAmount: '5000.00',
      creditNoteNumber: 'CN-CLM-001',
    });

    // Net Eligible Sales for SM1 = 120,000 - 10,000 - 5,000 = 105,000 (105% of 100,000 target!)
    // Receipt for SM1 = 96,000 (120% of 80,000 recovery target!)
    await db.insert(receipts).values({
      companyId: compAId,
      branchId: branchA.id,
      receiptNumber: 'RV-NOV-SM1',
      customerId: cust1.id,
      salesmanId: sm1.id,
      salesInvoiceId: invNov1.id,
      accountId: accMapA['BANK'],
      paymentMethod: 'BANK_TRANSFER',
      amount: '96000.00',
      receiptDate: '2026-11-22',
    });

    // SM2 Invoice: 40,000 (40% of 100k target) & Receipt: 30,000 (37.5% of 80k recovery) -> SM1 ranks #1, SM2 ranks #2!
    const [invNov2] = await db
      .insert(salesInvoices)
      .values({
        companyId: compAId,
        branchId: branchA.id,
        warehouseId: whA.id,
        customerId: cust2.id,
        salesmanId: sm2.id,
        invoiceNumber: 'INV-NOV-002',
        invoiceDate: '2026-11-15',
        subtotal: '40000.00',
        netTotal: '40000.00',
        status: 'POSTED',
      })
      .returning();
    await db.insert(salesInvoiceItems).values({
      salesInvoiceId: invNov2.id,
      productId: prod2.id,
      batchId: batch1.id,
      baseQty: '200.000',
      unitPrice: '200.0000',
      taxAmount: '0.00',
      costPrice: '140.0000',
      lineTotal: '40000.00',
    });
    await db.insert(receipts).values({
      companyId: compAId,
      branchId: branchA.id,
      receiptNumber: 'RV-NOV-SM2',
      customerId: cust2.id,
      salesmanId: sm2.id,
      salesInvoiceId: invNov2.id,
      accountId: accMapA['CASH'],
      paymentMethod: 'CASH',
      amount: '30000.00',
      receiptDate: '2026-11-24',
    });

    // Start test HTTP server with test tenant injection
    const app = express();
    app.use(express.json());
    app.use((req: AuthRequest, _res, next) => {
      const roleHeader = (req.headers['x-test-role'] as string) || 'COMPANY_ADMIN';
      const compHeader = (req.headers['x-test-company'] as string) || compAId;
      const userIdHeader =
        roleHeader === 'SALESMAN'
          ? (req.headers['x-test-uid'] as string) || uidSm1
          : uidAdmin;
      const tenant: TenantContext = {
        userId: userIdHeader,
        uid: `fb-${roleHeader}`,
        email: `${roleHeader.toLowerCase()}@test.pk`,
        fullName: roleHeader,
        companyId: compHeader,
        companyName: 'Test Company',
        branchId: branchA.id,
        distributorId: null,
        roleCode: roleHeader,
        roleName: roleHeader,
        hierarchyLevel: roleHeader === 'SUPER_ADMIN' ? 0 : 1,
        isSuperAdmin: roleHeader === 'SUPER_ADMIN',
        permissions: buildPermSet(roleHeader),
      };
      req.tenant = tenant;
      next();
    });
    app.use('/api/v1', commissionsRoutes);
    app.use('/api/v1', fieldPortalFinanceRoutes);

    server = app.listen(0);
    const port = (server.address() as any).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // TEST 1: Create rules (Global 2%, Product-wise 5%, Fixed Per Invoice Rs. 500, Collection 1%) + Historical Rule Versioning
    console.log('1. Testing rule creation & immutable historical rule versioning...');
    const rGlob = await httpReq(baseUrl, 'POST', '/api/v1/commissions/rules', {
      ruleCode: 'GLOB-SALES',
      ruleName: 'Standard Global Sales Commission',
      ruleScope: 'GLOBAL',
      calcBasis: 'SALES',
      commissionMode: 'PERCENTAGE',
      ratePercent: 2.0,
      effectiveFrom: '2026-10-01',
    });
    assert(rGlob.status === 201, `Create global rule failed: ${JSON.stringify(rGlob.json)}`);

    // Update GLOB-SALES effective 2026-11-01 to 3.0% -> creates v2, preserves v1 (effectiveTo 2026-10-31)
    const rGlobV2 = await httpReq(baseUrl, 'PUT', `/api/v1/commissions/rules/${rGlob.json.id}`, {
      ruleName: 'Standard Global Sales Commission (Nov Rate)',
      ratePercent: 3.0,
      effectiveFrom: '2026-11-01',
    });
    assert(rGlobV2.status === 200 && rGlobV2.json.versionNo === 2, 'Historical rule v2 creation failed');

    const [v1Check] = await db.select().from(commissionRules).where(eq(commissionRules.id, rGlob.json.id));
    assert(!v1Check.isActive && v1Check.effectiveTo === '2026-10-31', `Expected v1 closed on 2026-10-31, got ${v1Check.effectiveTo}`);

    // Product-wise 5% on prod1
    const rProd = await httpReq(baseUrl, 'POST', '/api/v1/commissions/rules', {
      ruleCode: 'PROD-NC01',
      ruleName: 'NutraCare Focus SKU Bonus',
      ruleScope: 'PRODUCT',
      calcBasis: 'SALES',
      commissionMode: 'PERCENTAGE',
      ratePercent: 5.0,
      productId: prod1.id,
      effectiveFrom: '2026-10-01',
    });
    assert(rProd.status === 201, 'Create product rule failed');

    // Fixed per invoice Rs. 500
    const rFixedInv = await httpReq(baseUrl, 'POST', '/api/v1/commissions/rules', {
      ruleCode: 'FIX-INV',
      ruleName: 'Per-Invoice Dispatch Stipend',
      ruleScope: 'GLOBAL',
      calcBasis: 'SALES',
      commissionMode: 'FIXED_PER_INVOICE',
      fixedAmount: 500,
      effectiveFrom: '2026-11-01',
    });
    assert(rFixedInv.status === 201, 'Create fixed per-invoice rule failed');

    // Collection 1% on receipts
    const rColl = await httpReq(baseUrl, 'POST', '/api/v1/commissions/rules', {
      ruleCode: 'COLL-1PCT',
      ruleName: 'Cash Recovery Commission',
      ruleScope: 'GLOBAL',
      calcBasis: 'COLLECTION',
      commissionMode: 'PERCENTAGE',
      ratePercent: 1.0,
      effectiveFrom: '2026-11-01',
    });
    assert(rColl.status === 201, 'Create collection rule failed');

    // TEST 2: Create Sales Target, Recovery Target & Collection Slabs
    console.log('2. Creating achievement slabs (Sales Target, Recovery Target, Collection Ratio)...');
    const sSales = await httpReq(baseUrl, 'POST', '/api/v1/commissions/slabs', {
      planCode: 'SLAB-SLS-100',
      planName: '100%+ Sales Target Bonus',
      incentiveType: 'SALES_TARGET',
      minAchievementPct: 100,
      maxAchievementPct: 149.99,
      rewardMode: 'FIXED_BONUS',
      rewardValue: 8000,
      effectiveFrom: '2026-10-01',
    });
    assert(sSales.status === 201, 'Create sales slab failed');

    const sRecov = await httpReq(baseUrl, 'POST', '/api/v1/commissions/slabs', {
      planCode: 'SLAB-REC-110',
      planName: '110%+ Recovery Achiever Bonus',
      incentiveType: 'RECOVERY_TARGET',
      minAchievementPct: 110,
      rewardMode: 'FIXED_BONUS',
      rewardValue: 4000,
      effectiveFrom: '2026-10-01',
    });
    assert(sRecov.status === 201, 'Create recovery slab failed');

    // TEST 3: Calculate October 2026 (should apply v1 2% on Rs. 50,000 = Rs. 1,000!)
    console.log('3. Testing historical October calculation (uses v1 2% rule)...');
    const calcOct = await httpReq(baseUrl, 'POST', '/api/v1/commissions/calculate', {
      periodMonth: '2026-10',
      autoSubmitForApproval: false,
    });
    assert(calcOct.status === 201, `Oct calculation failed: ${JSON.stringify(calcOct.json)}`);
    const octSm1Stmt = calcOct.json.statements.find((s: any) => s.salesmanId === sm1.id);
    assert(Number(octSm1Stmt.salesCommissionAmount) === 1000, `Expected Oct v1 2% = 1000, got ${octSm1Stmt.salesCommissionAmount}`);

    // TEST 4: Calculate November 2026 & verify exclusions, deductions, slabs, ranking, duplicate guard
    console.log('4. Testing November calculation, exclusions, deductions, slabs, ranking & duplicate lock...');
    const calcNov = await httpReq(baseUrl, 'POST', '/api/v1/commissions/calculate', {
      periodMonth: '2026-11',
      autoSubmitForApproval: true,
    });
    assert(calcNov.status === 201, `Nov calculation failed: ${JSON.stringify(calcNov.json)}`);

    const novSm1 = calcNov.json.statements.find((s: any) => s.salesmanId === sm1.id);
    const novSm2 = calcNov.json.statements.find((s: any) => s.salesmanId === sm2.id);

    // SM1 verification:
    // Gross eligible = 120,000 (cancelled 99,999 & reversed JE 88,888 excluded!)
    // Returns deducted = 10,000; Credit notes = 5,000 -> Net Eligible Sales = 105,000
    assert(Number(novSm1.eligibleGrossSales) === 120000, `Expected gross 120000, got ${novSm1.eligibleGrossSales}`);
    assert(Number(novSm1.returnsDeducted) === 10000, `Expected returns 10000, got ${novSm1.returnsDeducted}`);
    assert(Number(novSm1.creditNotesDeducted) === 5000, `Expected CN 5000, got ${novSm1.creditNotesDeducted}`);
    assert(Number(novSm1.netEligibleSales) === 105000, `Expected net 105000, got ${novSm1.netEligibleSales}`);
    // Product/Brand comm: Prod1 (100k * 5% = 5,000) - Return Prod1 (10k * 5% = 500) = 4,500
    assert(Number(novSm1.productBrandCommissionAmount) === 4500, `Expected prod comm 4500, got ${novSm1.productBrandCommissionAmount}`);
    // Sales comm: Prod2 (20k * 3% v2 = 600) + Fixed per invoice (500) - Credit Note (5k * 3% = 150) = 950
    assert(Number(novSm1.salesCommissionAmount) === 950, `Expected sales comm 950, got ${novSm1.salesCommissionAmount}`);
    // Collection incentive: 96k * 1% = 960
    assert(Number(novSm1.collectionIncentiveAmount) === 960, `Expected coll incentive 960, got ${novSm1.collectionIncentiveAmount}`);
    // Slabs: Sales 105% -> 8,000; Recovery 120% -> 4,000
    assert(Number(novSm1.targetIncentiveAmount) === 8000, `Expected target bonus 8000, got ${novSm1.targetIncentiveAmount}`);
    assert(Number(novSm1.recoveryIncentiveAmount) === 4000, `Expected recovery bonus 4000, got ${novSm1.recoveryIncentiveAmount}`);
    // Total = 4500 + 950 + 960 + 8000 + 4000 = 18,410
    assert(Number(novSm1.totalCommissionPayable) === 18410, `Expected total 18410, got ${novSm1.totalCommissionPayable}`);
    // Ranking: SM1 rank 1, SM2 rank 2
    assert(novSm1.performanceRank === 1 && novSm2.performanceRank === 2, 'Expected SM1 rank 1 and SM2 rank 2');

    // Duplicate prevention test
    const dupCalc = await httpReq(baseUrl, 'POST', '/api/v1/commissions/calculate', {
      periodMonth: '2026-11',
      autoSubmitForApproval: true,
    });
    assert(dupCalc.status === 409, `Expected 409 duplicate calculation lock, got ${dupCalc.status}`);

    // TEST 5: Reject unblocks recalculation, & Approval gate blocks payroll before approval
    console.log('5. Testing payroll approval gate, reject-to-recalculate, and HR Payroll + GL integration...');
    const preApprovePay = await httpReq(baseUrl, 'POST', `/api/v1/commissions/runs/${calcNov.json.run.id}/post-to-payroll`, {
      paidFromAccountId: accMapA['BANK'],
    });
    assert(preApprovePay.status === 409, `Expected 409 before approval, got ${preApprovePay.status}`);

    // Reject & recalculate
    const rejRes = await httpReq(baseUrl, 'POST', `/api/v1/commissions/runs/${calcNov.json.run.id}/reject`, {
      reason: 'Testing recalculation flow',
    });
    assert(rejRes.status === 200 && rejRes.json.status === 'REJECTED', 'Reject run failed');

    const recalcNov = await httpReq(baseUrl, 'POST', '/api/v1/commissions/calculate', {
      periodMonth: '2026-11',
      autoSubmitForApproval: true,
    });
    assert(recalcNov.status === 201, 'Recalculation after rejection failed');

    // Approve run
    const appRes = await httpReq(baseUrl, 'POST', `/api/v1/commissions/runs/${recalcNov.json.run.id}/approve`);
    assert(appRes.status === 200 && appRes.json.status === 'APPROVED', 'Approve run failed');

    // Run HR Payroll for 2026-11 -> automatically pulls approved commissions!
    const payRes = await httpReq(baseUrl, 'POST', '/api/v1/hr/payroll/run', {
      periodMonth: '2026-11',
      paidFromAccountId: accMapA['BANK'],
    });
    assert(payRes.status === 201, `HR Payroll run failed: ${JSON.stringify(payRes.json)}`);

    // Check SM1 payrollItem incentives = 18,410 & run status POSTED_TO_PAYROLL
    const payItemsCheck = await db.select().from(payrollItems).where(eq(payrollItems.payrollRunId, payRes.json.id));
    const sm1PayItem = payItemsCheck.find((pi) => pi.employeeId === emp1.id);
    assert(sm1PayItem && Number(sm1PayItem.incentives) === 18410, `Expected payrollItem.incentives = 18410, got ${sm1PayItem?.incentives}`);

    const [runAfterPay] = await db.select().from(commissionRuns).where(eq(commissionRuns.id, recalcNov.json.run.id));
    assert(runAfterPay.status === 'POSTED_TO_PAYROLL', `Expected POSTED_TO_PAYROLL, got ${runAfterPay.status}`);

    // TEST 6: RBAC & SALESMAN Self-Isolation
    console.log('6. Testing RBAC & SALESMAN self-isolation...');
    const sm1ApprovedStmt = recalcNov.json.statements.find((s: any) => s.salesmanId === sm1.id);
    const sm2ApprovedStmt = recalcNov.json.statements.find((s: any) => s.salesmanId === sm2.id);

    const sm1OwnStmt = await httpReq(baseUrl, 'GET', `/api/v1/commissions/statements/${sm1ApprovedStmt.id}`, undefined, {
      'x-test-role': 'SALESMAN',
      'x-test-uid': uidSm1,
    });
    assert(sm1OwnStmt.status === 200, 'Salesman should be able to view own statement');

    const sm1OtherStmt = await httpReq(baseUrl, 'GET', `/api/v1/commissions/statements/${sm2ApprovedStmt.id}`, undefined, {
      'x-test-role': 'SALESMAN',
      'x-test-uid': uidSm1,
    });
    assert(sm1OtherStmt.status === 403, `Expected 403 cross-salesman statement denial, got ${sm1OtherStmt.status}`);

    const smCreateRule = await httpReq(
      baseUrl,
      'POST',
      '/api/v1/commissions/rules',
      { ruleCode: 'HACK', ruleName: 'Hack', ruleScope: 'GLOBAL', ratePercent: 50, effectiveFrom: '2026-11-01' },
      { 'x-test-role': 'SALESMAN', 'x-test-uid': uidSm1 }
    );
    assert(smCreateRule.status === 403, `Expected 403 for salesman creating rule, got ${smCreateRule.status}`);

    const distOverview = await httpReq(baseUrl, 'GET', '/api/v1/commissions/overview', undefined, {
      'x-test-role': 'DISTRIBUTOR',
    });
    assert(distOverview.status === 403, `Expected 403 for DISTRIBUTOR role, got ${distOverview.status}`);

    // TEST 7: Cross-Company Isolation & PostgreSQL FORCE ROW LEVEL SECURITY
    console.log('7. Testing cross-company isolation & PostgreSQL RLS enforcement...');
    const compBOverview = await httpReq(baseUrl, 'GET', '/api/v1/commissions/overview?periodMonth=2026-11', undefined, {
      'x-test-company': compBId,
    });
    assert(
      compBOverview.status === 200 && compBOverview.json.runs?.length === 0 && compBOverview.json.statements?.length === 0,
      `Cross-company check failed: status=${compBOverview.status} body=${JSON.stringify(compBOverview.json)}`
    );

    const client = await appPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL app.rls_mode = 'STRICT'`);
      await client.query(`SET LOCAL app.company_id = '${compBId}'`);
      const rlsRuns = await client.query(`SELECT id FROM commission_runs WHERE company_id = $1`, [compAId]);
      assert(rlsRuns.rows.length === 0, 'RLS failed to block cross-company commission_runs query');
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    console.log('ALL SALESMAN COMMISSION & INCENTIVE TESTS PASSED!');
  } finally {
    if (server) server.close();
    console.log('Cleaning up test records...');
    const adminClient = await adminPool.connect();
    try {
      await adminClient.query(`DELETE FROM commission_line_items WHERE company_id IN ($1, $2)`, [compAId, compBId]);
      await adminClient.query(`DELETE FROM commission_statements WHERE company_id IN ($1, $2)`, [compAId, compBId]);
      await adminClient.query(`DELETE FROM commission_runs WHERE company_id IN ($1, $2)`, [compAId, compBId]);
      await adminClient.query(`DELETE FROM commission_rules WHERE company_id IN ($1, $2)`, [compAId, compBId]);
      await adminClient.query(`DELETE FROM incentive_slabs WHERE company_id IN ($1, $2)`, [compAId, compBId]);
      await adminClient.query(`DELETE FROM commission_policies WHERE company_id IN ($1, $2)`, [compAId, compBId]);
      await adminClient.query(`DELETE FROM payroll_items WHERE payroll_run_id IN (SELECT id FROM payroll_runs WHERE company_id IN ($1, $2))`, [compAId, compBId]);
      await adminClient.query(`DELETE FROM payroll_runs WHERE company_id IN ($1, $2)`, [compAId, compBId]);
      await adminClient.query(`DELETE FROM claim_settlements WHERE company_id IN ($1, $2)`, [compAId, compBId]);
      await adminClient.query(`DELETE FROM claims WHERE company_id IN ($1, $2)`, [compAId, compBId]);
      await adminClient.query(`DELETE FROM return_items WHERE return_id IN (SELECT id FROM returns WHERE company_id IN ($1, $2))`, [compAId, compBId]);
      await adminClient.query(`DELETE FROM returns WHERE company_id IN ($1, $2)`, [compAId, compBId]);
      await adminClient.query(`DELETE FROM receipts WHERE company_id IN ($1, $2)`, [compAId, compBId]);
      await adminClient.query(`DELETE FROM sales_invoice_items WHERE sales_invoice_id IN (SELECT id FROM sales_invoices WHERE company_id IN ($1, $2))`, [compAId, compBId]);
      await adminClient.query(`DELETE FROM sales_invoices WHERE company_id IN ($1, $2)`, [compAId, compBId]);
      await adminClient.query(`DELETE FROM journal_entry_lines WHERE company_id IN ($1, $2)`, [compAId, compBId]);
      await adminClient.query(`DELETE FROM journal_entries WHERE company_id IN ($1, $2)`, [compAId, compBId]);
      await adminClient.query(`DELETE FROM audit_logs WHERE company_id IN ($1, $2)`, [compAId, compBId]);
      await adminClient.query(`DELETE FROM salesmen WHERE company_id IN ($1, $2)`, [compAId, compBId]);
      await adminClient.query(`DELETE FROM employees WHERE company_id IN ($1, $2)`, [compAId, compBId]);
      await adminClient.query(`DELETE FROM customers WHERE company_id IN ($1, $2)`, [compAId, compBId]);
      await adminClient.query(`DELETE FROM stock_batches WHERE company_id IN ($1, $2)`, [compAId, compBId]);
      await adminClient.query(`DELETE FROM products WHERE company_id IN ($1, $2)`, [compAId, compBId]);
      await adminClient.query(`DELETE FROM product_units WHERE company_id IN ($1, $2)`, [compAId, compBId]);
      await adminClient.query(`DELETE FROM product_categories WHERE company_id IN ($1, $2)`, [compAId, compBId]);
      await adminClient.query(`DELETE FROM product_brands WHERE company_id IN ($1, $2)`, [compAId, compBId]);
      await adminClient.query(`DELETE FROM territories WHERE company_id IN ($1, $2)`, [compAId, compBId]);
      await adminClient.query(`DELETE FROM warehouses WHERE company_id IN ($1, $2)`, [compAId, compBId]);
      await adminClient.query(`DELETE FROM financial_years WHERE company_id IN ($1, $2)`, [compAId, compBId]);
      await adminClient.query(`DELETE FROM accounts WHERE company_id IN ($1, $2)`, [compAId, compBId]);
      await adminClient.query(`DELETE FROM branches WHERE company_id IN ($1, $2)`, [compAId, compBId]);
      await adminClient.query(`DELETE FROM companies WHERE id IN ($1, $2)`, [compAId, compBId]);
      await adminClient.query(`DELETE FROM organizations WHERE id = $1`, [orgId]);
      await adminClient.query(`DELETE FROM users WHERE id IN ($1, $2, $3)`, [uidAdmin, uidSm1, uidSm2]);
    } finally {
      adminClient.release();
    }
    await adminPool.end();
    await appPool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
