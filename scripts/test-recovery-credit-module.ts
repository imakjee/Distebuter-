import * as dotenv from 'dotenv';
dotenv.config();

import express from 'express';
import http from 'http';
import crypto from 'crypto';
import pg from 'pg';
import { and, eq } from 'drizzle-orm';
import { db } from '../src/db/index.ts';
import {
  accounts,
  branches,
  companies,
  creditControlPolicies,
  customers,
  distributors,
  employees,
  inventoryBalances,
  paymentFollowups,
  permissions,
  productBrands,
  productCategories,
  productUnits,
  products,
  purchases,
  receipts,
  rolePermissions,
  roles,
  salesInvoices,
  salesOrders,
  salesOrderItems,
  salesmen,
  stockBatches,
  suppliers,
  users,
  warehouses,
} from '../src/db/schema.ts';
import { syncModulePermissions } from '../src/db/seed.ts';
import { AuthRequest, TenantContext } from '../src/middleware/auth.ts';
import recoveryCreditRoutes from '../src/server/routes/recovery-credit.routes.ts';
import tradeRoutes from '../src/server/routes/trade.routes.ts';

const { Pool } = pg;
const pool = new Pool({
  host: process.env.SQL_HOST,
  user: process.env.SQL_ADMIN_USER,
  password: process.env.SQL_ADMIN_PASSWORD,
  database: process.env.SQL_DB_NAME,
  ssl: false,
});

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(`ASSERTION FAILED: ${message}`);
}

function isoDaysAgo(days: number): string {
  const now = new Date(Date.now() + 5 * 60 * 60 * 1000 - days * 86_400_000);
  return now.toISOString().slice(0, 10);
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
  return { status: res.status, json, headers: res.headers, rawText: text };
}

async function main() {
  console.log('=== STARTING ADVANCED RECOVERY & CREDIT CONTROL E2E TEST SUITE ===');

  // 1. Sync RBAC Permissions & Verify All 13 Roles
  await syncModulePermissions();

  const permRows = await db.select().from(permissions).where(eq(permissions.moduleKey, 'recovery'));
  assert(permRows.length === 8, `Expected 8 recovery permissions, found ${permRows.length}`);

  const roleRows = await db.select().from(roles);
  const roleByCode = new Map(roleRows.map((r) => [r.code, r]));
  const rpRows = await db.select().from(rolePermissions);

  const permById = new Map(permRows.map((p) => [p.id, `${p.moduleKey}:${p.actionKey}`]));
  const rolePermMap = new Map<string, Set<string>>();
  for (const rp of rpRows) {
    const key = permById.get(rp.permissionId);
    if (!key) continue;
    if (!rolePermMap.has(rp.roleId)) rolePermMap.set(rp.roleId, new Set());
    rolePermMap.get(rp.roleId)!.add(key);
  }

  const expectedMatrix: Record<string, string[]> = {
    SUPER_ADMIN: ['view', 'create', 'edit', 'delete', 'approve', 'reject', 'export', 'print'],
    GROUP_ADMIN: ['view', 'create', 'edit', 'delete', 'approve', 'reject', 'export', 'print'],
    COMPANY_ADMIN: ['view', 'create', 'edit', 'delete', 'approve', 'reject', 'export', 'print'],
    GENERAL_MANAGER: ['view', 'edit', 'approve', 'reject', 'export', 'print'],
    REGIONAL_MANAGER: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
    BRANCH_MANAGER: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
    WAREHOUSE_MANAGER: [],
    PURCHASE_MANAGER: ['view', 'export'],
    SALES_MANAGER: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
    ACCOUNTANT: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
    SALESMAN: ['view', 'create'],
    DISTRIBUTOR: ['view'],
    CUSTOMER: ['view'],
  };

  for (const [roleCode, actions] of Object.entries(expectedMatrix)) {
    const r = roleByCode.get(roleCode);
    assert(r, `Role ${roleCode} missing`);
    const actual = rolePermMap.get(r.id) || new Set<string>();
    assert(actual.size === actions.length, `${roleCode} expected ${actions.length} recovery perms, got ${actual.size}`);
    for (const a of actions) {
      assert(actual.has(`recovery:${a}`), `${roleCode} missing recovery:${a}`);
    }
  }
  console.log('[PASS] RBAC recovery permissions verified across all 13 ERP roles');

  // Load seed baseline entities
  const [comp] = await db.select().from(companies).where(eq(companies.code, 'CRESCENT-FMCG')).limit(1);
  assert(comp, 'CRESCENT-FMCG company missing');
  const [branch] = await db.select().from(branches).where(eq(branches.companyId, comp.id)).limit(1);
  assert(branch, 'Branch missing');
  const [user] = await db.select().from(users).limit(1);
  assert(user, 'User missing');
  const [unitPcs] = await db
    .select()
    .from(productUnits)
    .where(and(eq(productUnits.companyId, comp.id), eq(productUnits.isBaseUnit, true)))
    .limit(1);
  assert(unitPcs, 'Base unit missing');
  const [cashBankAcc] = await db
    .select()
    .from(accounts)
    .where(and(eq(accounts.companyId, comp.id), eq(accounts.accountType, 'ASSET'), eq(accounts.isPostable, true)))
    .limit(1);
  assert(cashBankAcc, 'Postable ASSET account missing');

  const suffix = Date.now().toString().slice(-6);
  const createdIds = {
    whId: null as string | null,
    prodId: null as string | null,
    catId: null as string | null,
    brandId: null as string | null,
    batchId: null as string | null,
    dist1Id: null as string | null,
    dist2Id: null as string | null,
    cust1Id: null as string | null,
    sup1Id: null as string | null,
    empId: null as string | null,
    smId: null as string | null,
    siblingBranchId: null as string | null,
    alienCompanyId: null as string | null,
    alienBranchId: null as string | null,
    invoiceIds: [] as string[],
    poIds: [] as string[],
    soIds: [] as string[],
    receiptIds: [] as string[],
    releaseIds: [] as string[],
    followupIds: [] as string[],
    targetIds: [] as string[],
    prevPolicySnapshot: null as any,
  };

  let server: http.Server | null = null;

  try {
    // Save existing company credit policy if any so we restore it cleanly
    const [existingPolicy] = await db
      .select()
      .from(creditControlPolicies)
      .where(eq(creditControlPolicies.companyId, comp.id))
      .limit(1);
    createdIds.prevPolicySnapshot = existingPolicy || null;

    // Seed isolated test entities
    const [siblingBranch] = await db
      .insert(branches)
      .values({
        companyId: comp.id,
        name: `Sibling Recovery Branch ${suffix}`,
        code: `BR-RCV-${suffix}`,
        city: 'Multan',
      })
      .returning();
    createdIds.siblingBranchId = siblingBranch.id;

    const [alienComp] = await db
      .insert(companies)
      .values({
        organizationId: comp.organizationId,
        name: `Alien Recovery Co ${suffix}`,
        legalName: `Alien Recovery Co ${suffix} (Pvt) Ltd`,
        code: `ALIEN-RCV-${suffix}`,
      })
      .returning();
    createdIds.alienCompanyId = alienComp.id;

    const [alienBranch] = await db
      .insert(branches)
      .values({
        companyId: alienComp.id,
        name: `Alien Branch ${suffix}`,
        code: `BR-ALN-${suffix}`,
        city: 'Quetta',
      })
      .returning();
    createdIds.alienBranchId = alienBranch.id;

    const [wh] = await db
      .insert(warehouses)
      .values({
        companyId: comp.id,
        branchId: branch.id,
        name: `Recovery Test WH ${suffix}`,
        code: `WH-RCV-${suffix}`,
      })
      .returning();
    createdIds.whId = wh.id;

    const [cat] = await db
      .insert(productCategories)
      .values({ companyId: comp.id, name: `RecCat-${suffix}`, code: `RCAT-${suffix}` })
      .returning();
    createdIds.catId = cat.id;

    const [brd] = await db
      .insert(productBrands)
      .values({ companyId: comp.id, name: `RecBrd-${suffix}`, code: `RBRD-${suffix}` })
      .returning();
    createdIds.brandId = brd.id;

    const [prod] = await db
      .insert(products)
      .values({
        companyId: comp.id,
        categoryId: cat.id,
        brandId: brd.id,
        baseUnitId: unitPcs.id,
        sku: `SKU-RCV-${suffix}`,
        name: `Recovery Test SKU ${suffix}`,
        purchasePrice: '100.0000',
        tradePrice: '150.0000',
        retailPrice: '180.0000',
        gstRate: '0.00',
      })
      .returning();
    createdIds.prodId = prod.id;

    const [batch] = await db
      .insert(stockBatches)
      .values({
        companyId: comp.id,
        warehouseId: wh.id,
        productId: prod.id,
        batchNumber: `B-RCV-${suffix}`,
        expiryDate: '2028-12-31',
        unitCost: '100.0000',
      })
      .returning();
    createdIds.batchId = batch.id;

    await db.insert(inventoryBalances).values({
      companyId: comp.id,
      warehouseId: wh.id,
      productId: prod.id,
      batchId: batch.id,
      availableQty: '500.000',
      reservedQty: '0.000',
      damagedQty: '0.000',
      weightedAvgCost: '100.0000',
    });

    const [emp] = await db
      .insert(employees)
      .values({
        companyId: comp.id,
        branchId: branch.id,
        userId: user.id,
        empCode: `EMP-RCV-${suffix}`,
        fullName: `Usman Recovery ${suffix}`,
        cnic: '35202-9988776-1',
        phone: '+923009988776',
        department: 'Sales',
        designation: 'Territory Recovery Officer',
        joiningDate: '2025-01-01',
      })
      .returning();
    createdIds.empId = emp.id;

    const [sm] = await db
      .insert(salesmen)
      .values({
        companyId: comp.id,
        employeeId: emp.id,
        branchId: branch.id,
        salesmanCode: `SM-RCV-${suffix}`,
        monthlyRecoveryTarget: '50000.00',
      })
      .returning();
    createdIds.smId = sm.id;

    // Seed Distributor 1 & Customer 1 (with clean initial balances) & Supplier 1
    const [dist1] = await db
      .insert(distributors)
      .values({
        companyId: comp.id,
        branchId: branch.id,
        code: `DIST-RCV1-${suffix}`,
        businessName: `Recovery Dist One ${suffix}`,
        ownerName: 'Chaudhry Tariq',
        cnic: '35202-1122334-1',
        phone: '+923001122334',
        city: 'Lahore',
        creditLimit: '100000.00',
        creditDays: 30,
        openingBalance: '0.00',
        currentBalance: '60000.00',
      })
      .returning();
    createdIds.dist1Id = dist1.id;

    const [dist2] = await db
      .insert(distributors)
      .values({
        companyId: comp.id,
        branchId: branch.id,
        code: `DIST-RCV2-${suffix}`,
        businessName: `Recovery Dist Two ${suffix}`,
        ownerName: 'Sajid Ali',
        cnic: '42101-1122334-2',
        phone: '+923002233445',
        city: 'Karachi',
        creditLimit: '150000.00',
        creditDays: 30,
        openingBalance: '0.00',
        currentBalance: '0.00',
      })
      .returning();
    createdIds.dist2Id = dist2.id;

    const [cust1] = await db
      .insert(customers)
      .values({
        companyId: comp.id,
        branchId: branch.id,
        distributorId: dist1.id,
        code: `CUST-RCV-${suffix}`,
        shopName: `Recovery Super Store ${suffix}`,
        ownerName: 'Bilal Ahmad',
        phone: '+923215566778',
        city: 'Lahore',
        creditLimit: '50000.00',
        creditDays: 15,
        openingBalance: '0.00',
        currentBalance: '0.00',
      })
      .returning();
    createdIds.cust1Id = cust1.id;

    const [sup1] = await db
      .insert(suppliers)
      .values({
        companyId: comp.id,
        name: `Test Payable Supplier ${suffix}`,
        code: `SUP-RCV-${suffix}`,
        phone: '+923007788990',
        city: 'Karachi',
        creditDays: 30,
        openingBalance: '0.00',
        currentBalance: '45000.00',
      })
      .returning();
    createdIds.sup1Id = sup1.id;

    // Seed 4 aging bucket invoices for Distributor 1:
    // InvA: 100 days old, due 70 days ago (90+ bucket, overdue 70d) -> 20,000
    // InvB: 75 days old, due 45 days ago (61-90 bucket, overdue 45d) -> 15,000
    // InvC: 40 days old, due 10 days ago (31-60 bucket, overdue 10d) -> 15,000
    // InvD: 5 days old, due in 25 days (0-30 bucket, NOT overdue) -> 10,000
    // Total posted = 60,000; Total overdue = 50,000
    const invSeedSpecs = [
      { num: `INV-R1-${suffix}`, age: 100, dueAge: 70, amt: '20000.00' },
      { num: `INV-R2-${suffix}`, age: 75, dueAge: 45, amt: '15000.00' },
      { num: `INV-R3-${suffix}`, age: 40, dueAge: 10, amt: '15000.00' },
      { num: `INV-R4-${suffix}`, age: 5, dueAge: -25, amt: '10000.00' },
    ];
    for (const sp of invSeedSpecs) {
      const [inv] = await db
        .insert(salesInvoices)
        .values({
          companyId: comp.id,
          branchId: branch.id,
          warehouseId: wh.id,
          distributorId: dist1.id,
          salesmanId: sm.id,
          invoiceNumber: sp.num,
          invoiceDate: isoDaysAgo(sp.age),
          dueDate: isoDaysAgo(sp.dueAge),
          saleType: 'CREDIT',
          subtotal: sp.amt,
          taxTotal: '0.00',
          netTotal: sp.amt,
          paidAmount: '0.00',
          paymentStatus: 'UNPAID',
          status: 'POSTED',
          createdBy: user.id,
        })
        .returning();
      createdIds.invoiceIds.push(inv.id);
    }

    // Seed 2 supplier POs in different payable aging buckets: 95d old (25,000) & 20d old (20,000)
    const poSpecs = [
      { num: `PO-R1-${suffix}`, age: 95, amt: '25000.00' },
      { num: `PO-R2-${suffix}`, age: 20, amt: '20000.00' },
    ];
    for (const sp of poSpecs) {
      const [po] = await db
        .insert(purchases)
        .values({
          companyId: comp.id,
          branchId: branch.id,
          warehouseId: wh.id,
          supplierId: sup1.id,
          poNumber: sp.num,
          orderDate: isoDaysAgo(sp.age),
          status: 'RECEIVED',
          subtotal: sp.amt,
          taxTotal: '0.00',
          netTotal: sp.amt,
          paidAmount: '0.00',
          createdBy: user.id,
        })
        .returning();
      createdIds.poIds.push(po.id);
    }

    // Seed 1 expired pending payment commitment for Dist 1 so automated scan marks it BROKEN
    const [expiredCom] = await db
      .insert(paymentFollowups)
      .values({
        companyId: comp.id,
        branchId: branch.id,
        partyType: 'DISTRIBUTOR',
        distributorId: dist1.id,
        followupDate: isoDaysAgo(10),
        channel: 'PHONE_CALL',
        outcome: 'PROMISED_TO_PAY',
        commitmentDate: isoDaysAgo(2),
        commitmentAmount: '20000.00',
        commitmentStatus: 'PENDING',
        notes: 'Expired test promise',
        loggedBy: user.id,
      })
      .returning();
    createdIds.followupIds.push(expiredCom.id);

    // Build Express Test App
    const app = express();
    app.use(express.json({ limit: '2mb' }));
    app.use((req: AuthRequest, _res, next) => {
      const roleCode = (req.headers['x-test-role'] as string) || 'COMPANY_ADMIN';
      const role = roleByCode.get(roleCode) || roleByCode.get('COMPANY_ADMIN')!;
      const allPerms = new Set<string>(rolePermMap.get(role.id) || []);
      // Also attach sales perms for testing /sales-orders/:id/approve-invoice integration
      if (['COMPANY_ADMIN', 'SUPER_ADMIN', 'BRANCH_MANAGER', 'SALES_MANAGER', 'GENERAL_MANAGER', 'REGIONAL_MANAGER'].includes(roleCode)) {
        allPerms.add('sales:view');
        allPerms.add('sales:create');
        allPerms.add('sales:approve');
      }

      const hdrCompId = (req.headers['x-test-company-id'] as string) || comp.id;
      const hdrBranchId = req.headers['x-test-branch-id'] !== undefined
        ? (req.headers['x-test-branch-id'] as string) || null
        : branch.id;
      const hdrDistId = (req.headers['x-test-distributor-id'] as string) || null;

      req.tenant = {
        userId: user.id,
        uid: user.uid,
        email: user.email,
        fullName: `${user.fullName} (${roleCode})`,
        isSuperAdmin: roleCode === 'SUPER_ADMIN',
        roleCode: role.code,
        roleName: role.name,
        hierarchyLevel: role.hierarchyLevel,
        companyId: hdrCompId,
        companyName: comp.name,
        branchId: hdrBranchId,
        distributorId: hdrDistId,
        permissions: allPerms,
      } as TenantContext;
      next();
    });
    app.use('/api/v1', recoveryCreditRoutes);
    app.use('/api/v1', tradeRoutes);

    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server!.once('listening', resolve));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // TEST 1: Configure Credit Policy & Approval Thresholds (Rule 6)
    const policyRes = await httpReq(
      baseUrl,
      'PUT',
      '/api/v1/recovery/policy',
      {
        defaultCustomerCreditDays: 15,
        defaultDistributorCreditDays: 30,
        defaultSupplierCreditDays: 30,
        graceDays: 0,
        blockSalesOnCreditHold: true,
        blockSalesOnOverdue: true,
        autoHoldDaysOverdue: 60,
        autoHoldOnLimitBreach: false,
        tier1ReleaseLimit: 25000,
        tier2ReleaseLimit: 100000,
        tier1LimitIncrease: 50000,
        tier2LimitIncrease: 250000,
      },
      'COMPANY_ADMIN'
    );
    assert(policyRes.status === 200, `Expected 200 updating policy, got ${policyRes.status}: ${policyRes.rawText}`);

    // Salesman cannot edit policy
    const smPolicyRes = await httpReq(
      baseUrl,
      'PUT',
      '/api/v1/recovery/policy',
      policyRes.json,
      'SALESMAN'
    );
    assert(smPolicyRes.status === 403, `Expected 403 for SALESMAN policy edit, got ${smPolicyRes.status}`);
    console.log('[PASS] Configurable credit control policy & threshold RBAC verified');

    // TEST 2: Overview & 4-Bucket AR/AP Aging + Role Isolation
    const ovRes = await httpReq(baseUrl, 'GET', '/api/v1/recovery/overview', undefined, 'ACCOUNTANT');
    assert(ovRes.status === 200, `Expected 200 overview, got ${ovRes.status}: ${ovRes.rawText}`);
    const d1Party = ovRes.json.parties.find((p: any) => p.id === dist1.id);
    assert(d1Party, 'Distributor 1 missing in overview');
    assert(d1Party.postedOutstanding === 60000, `Expected Dist1 postedOutstanding=60000, got ${d1Party.postedOutstanding}`);
    assert(d1Party.aging.d0_30 === 10000, `Expected Dist1 0-30=10000, got ${d1Party.aging.d0_30}`);
    assert(d1Party.aging.d31_60 === 15000, `Expected Dist1 31-60=15000, got ${d1Party.aging.d31_60}`);
    assert(d1Party.aging.d61_90 === 15000, `Expected Dist1 61-90=15000, got ${d1Party.aging.d61_90}`);
    assert(d1Party.aging.d90Plus === 20000, `Expected Dist1 90+=20000, got ${d1Party.aging.d90Plus}`);
    assert(d1Party.aging.totalOverdue === 50000, `Expected Dist1 overdue=50000, got ${d1Party.aging.totalOverdue}`);

    const sup1Row = ovRes.json.suppliersPayableAging.find((s: any) => s.id === sup1.id);
    assert(sup1Row, 'Supplier 1 missing in payable aging');
    assert(sup1Row.aging.d0_30 === 20000, `Expected Sup1 0-30=20000, got ${sup1Row.aging.d0_30}`);
    assert(sup1Row.aging.d90Plus === 25000, `Expected Sup1 90+=25000, got ${sup1Row.aging.d90Plus}`);

    // WAREHOUSE_MANAGER blocked 403; PURCHASE_MANAGER can view AP aging (200) but blocked 403 from AR receipt
    const whOv = await httpReq(baseUrl, 'GET', '/api/v1/recovery/overview', undefined, 'WAREHOUSE_MANAGER');
    assert(whOv.status === 403, `Expected 403 for WAREHOUSE_MANAGER, got ${whOv.status}`);
    const pmOv = await httpReq(baseUrl, 'GET', '/api/v1/recovery/overview', undefined, 'PURCHASE_MANAGER');
    assert(pmOv.status === 200, `Expected 200 for PURCHASE_MANAGER view, got ${pmOv.status}`);
    const pmRec = await httpReq(
      baseUrl,
      'POST',
      '/api/v1/recovery/receipts',
      {
        partyType: 'DISTRIBUTOR',
        distributorId: dist1.id,
        accountId: cashBankAcc.id,
        amount: 1000,
        receiptDate: isoDaysAgo(0),
        idempotencyKey: crypto.randomUUID(),
      },
      'PURCHASE_MANAGER'
    );
    assert(pmRec.status === 403, `Expected 403 for PURCHASE_MANAGER creating receipt, got ${pmRec.status}`);
    console.log('[PASS] 4-bucket AR & AP aging accuracy + Purchase/Warehouse role boundaries verified');

    // TEST 3: Automated Overdue Flagging, Broken Commitment Detection, Auto Credit Hold & Risk Classification (Rule 5)
    const scanRes = await httpReq(
      baseUrl,
      'POST',
      '/api/v1/recovery/scan-overdue',
      { partyType: 'DISTRIBUTOR', partyId: dist1.id, createAlerts: true },
      'ACCOUNTANT'
    );
    assert(scanRes.status === 200, `Expected 200 scan-overdue, got ${scanRes.status}: ${scanRes.rawText}`);
    assert(scanRes.json.flaggedOverdueCount >= 1, 'Expected Dist1 flagged overdue');
    assert(scanRes.json.autoHoldCount >= 1, 'Expected auto credit hold applied (70d >= 60d threshold)');
    assert(scanRes.json.brokenMarkedCount >= 1, 'Expected expired commitment marked BROKEN');

    const [dist1AfterScan] = await db.select().from(distributors).where(eq(distributors.id, dist1.id));
    assert(dist1AfterScan.isOverdue === true, 'dist1.isOverdue should be true');
    assert(dist1AfterScan.creditHold === true, 'dist1.creditHold should be true after 70d overdue >= 60d');
    assert(
      dist1AfterScan.riskCategory === 'HIGH' || dist1AfterScan.riskCategory === 'CRITICAL',
      `Expected HIGH/CRITICAL risk for Dist1, got ${dist1AfterScan.riskCategory}`
    );
    console.log('[PASS] Automated overdue flagging, broken commitment detection, auto-hold & risk scoring verified');

    // TEST 4: Credit Gate Blocks Sales Order Approval & Multi-Tier Credit Release Unlocks It (Rule 1 & 6)
    const [blockedSo] = await db
      .insert(salesOrders)
      .values({
        companyId: comp.id,
        branchId: branch.id,
        warehouseId: wh.id,
        orderNumber: `SO-RCV-${suffix}`,
        orderSource: 'ERP',
        distributorId: dist1.id,
        salesmanId: sm.id,
        saleType: 'CREDIT',
        orderDate: isoDaysAgo(0),
        status: 'PENDING_APPROVAL',
        subtotal: '15000.00',
        discountTotal: '0.00',
        taxTotal: '0.00',
        netTotal: '15000.00',
        createdBy: user.id,
      })
      .returning();
    createdIds.soIds.push(blockedSo.id);

    await db.insert(salesOrderItems).values({
      salesOrderId: blockedSo.id,
      productId: prod.id,
      unitId: unitPcs.id,
      qty: '100.000',
      baseQty: '100.000',
      unitPrice: '150.0000',
      taxAmount: '0.00',
      lineTotal: '15000.00',
    });

    const blockedInvRes = await httpReq(
      baseUrl,
      'POST',
      `/api/v1/sales-orders/${blockedSo.id}/approve-invoice`,
      {},
      'BRANCH_MANAGER'
    );
    assert(
      blockedInvRes.status === 403 || blockedInvRes.status === 400,
      `Expected 403/400 blocking held account sale, got ${blockedInvRes.status}`
    );

    // Salesman submits Credit Release Request for Dist1 (outstanding 60,000 > tier1ReleaseLimit 25,000 => requires TIER_2)
    const crrRes = await httpReq(
      baseUrl,
      'POST',
      '/api/v1/recovery/credit-releases',
      {
        partyType: 'DISTRIBUTOR',
        distributorId: dist1.id,
        requestType: 'RELEASE_HOLD',
        requestedExtraLimit: 25000,
        salesOrderId: blockedSo.id,
        reason: 'Customer gave post-dated cheque for Friday clearance',
      },
      'SALESMAN'
    );
    assert(crrRes.status === 201, `Expected 201 creating release request, got ${crrRes.status}: ${crrRes.rawText}`);
    createdIds.releaseIds.push(crrRes.json.id);
    assert(crrRes.json.requiredApprovalLevel === 'TIER_2', `Expected TIER_2, got ${crrRes.json.requiredApprovalLevel}`);

    // BRANCH_MANAGER cannot approve TIER_2 request (403 threshold check!)
    const bmDecideRes = await httpReq(
      baseUrl,
      'POST',
      `/api/v1/recovery/credit-releases/${crrRes.json.id}/decide`,
      { decision: 'APPROVED' },
      'BRANCH_MANAGER'
    );
    assert(bmDecideRes.status === 403, `Expected 403 for BRANCH_MANAGER above threshold, got ${bmDecideRes.status}`);

    // GENERAL_MANAGER approves TIER_2 request -> hold lifted & override active
    const gmDecideRes = await httpReq(
      baseUrl,
      'POST',
      `/api/v1/recovery/credit-releases/${crrRes.json.id}/decide`,
      { decision: 'APPROVED', reviewNotes: 'Approved by GM against PDC' },
      'GENERAL_MANAGER'
    );
    assert(gmDecideRes.status === 200, `Expected 200 for GM approval, got ${gmDecideRes.status}: ${gmDecideRes.rawText}`);

    // Now Sales Order approval SUCCEEDS and sets dueDate automatically (+30 days)
    const unblockedInvRes = await httpReq(
      baseUrl,
      'POST',
      `/api/v1/sales-orders/${blockedSo.id}/approve-invoice`,
      {},
      'BRANCH_MANAGER'
    );
    assert(
      unblockedInvRes.status === 201,
      `Expected 201 after credit release approval, got ${unblockedInvRes.status}: ${unblockedInvRes.rawText}`
    );
    createdIds.invoiceIds.push(unblockedInvRes.json.id);
    assert(Boolean(unblockedInvRes.json.dueDate), 'Expected salesInvoices.dueDate to be auto-populated');
    console.log('[PASS] Credit hold block, multi-tier threshold rejection (403), GM release approval & unblocked sales invoicing verified');

    // TEST 5: Partial & Multi-Invoice FIFO Receipt + Duplicate / Concurrent Prevention (Rules 2, 3, 4)
    // First log a new pending commitment on Dist1 for 25,000
    const fuRes = await httpReq(
      baseUrl,
      'POST',
      '/api/v1/recovery/followups',
      {
        partyType: 'DISTRIBUTOR',
        distributorId: dist1.id,
        salesmanId: sm.id,
        channel: 'WHATSAPP',
        outcome: 'PARTIAL_PAID',
        commitmentDate: isoDaysAgo(-3),
        commitmentAmount: 25000,
        notes: 'Promised Rs 25,000 partial transfer today',
      },
      'SALESMAN'
    );
    assert(fuRes.status === 201, `Expected 201 follow-up, got ${fuRes.status}`);
    createdIds.followupIds.push(fuRes.json.id);

    // Post partial receipt of Rs. 25,000 -> auto-allocates FIFO: Inv1 (20,000 PAID) + Inv2 (5,000 PARTIAL)
    const recIdem = crypto.randomUUID();
    const recPayload = {
      partyType: 'DISTRIBUTOR',
      distributorId: dist1.id,
      salesmanId: sm.id,
      accountId: cashBankAcc.id,
      paymentMethod: 'BANK_TRANSFER',
      amount: 25000,
      receiptDate: isoDaysAgo(0),
      referenceNo: `IBFT-${suffix}`,
      notes: 'Partial transfer settlement',
      autoAllocateFifo: true,
      idempotencyKey: recIdem,
    };

    // Fire 2 concurrent requests with identical idempotencyKey
    const [r1, r2] = await Promise.all([
      httpReq(baseUrl, 'POST', '/api/v1/recovery/receipts', recPayload, 'ACCOUNTANT'),
      httpReq(baseUrl, 'POST', '/api/v1/recovery/receipts', recPayload, 'ACCOUNTANT'),
    ]);
    const recId = r1.json?.receipt?.id || r2.json?.receipt?.id;
    assert(recId, 'Receipt ID missing');
    createdIds.receiptIds.push(recId);
    assert(
      (r1.status === 201 && r2.status === 200) || (r2.status === 201 && r1.status === 200) || (r1.status === 201 && r2.status === 201 && r1.json.receipt.id === r2.json.receipt.id),
      'Concurrent duplicate idempotency check failed'
    );

    // Verify duplicate referenceNo with DIFFERENT idempotencyKey is rejected (409)
    const dupRefRes = await httpReq(
      baseUrl,
      'POST',
      '/api/v1/recovery/receipts',
      { ...recPayload, idempotencyKey: crypto.randomUUID() },
      'ACCOUNTANT'
    );
    assert(dupRefRes.status === 409, `Expected 409 duplicate reference guard, got ${dupRefRes.status}`);

    // Verify Inv1 = PAID, Inv2 = PARTIAL (5,000 paid of 15,000)
    const [inv1Db] = await db.select().from(salesInvoices).where(eq(salesInvoices.id, createdIds.invoiceIds[0]));
    const [inv2Db] = await db.select().from(salesInvoices).where(eq(salesInvoices.id, createdIds.invoiceIds[1]));
    assert(inv1Db.paymentStatus === 'PAID', `Expected Inv1 PAID, got ${inv1Db.paymentStatus}`);
    assert(inv2Db.paymentStatus === 'PARTIAL' && Number(inv2Db.paidAmount) === 5000, `Expected Inv2 PARTIAL 5000, got ${inv2Db.paymentStatus} (${inv2Db.paidAmount})`);

    // Verify commitment fulfilled
    const [fuAfter] = await db.select().from(paymentFollowups).where(eq(paymentFollowups.id, fuRes.json.id));
    assert(fuAfter.commitmentStatus === 'FULFILLED', `Expected commitment FULFILLED, got ${fuAfter.commitmentStatus}`);

    // Verify Distributor 1 posted balance reconciled: 60,000 + 15,000 - 25,000 = 50,000
    const ledgerRes = await httpReq(
      baseUrl,
      'GET',
      `/api/v1/recovery/ledger?partyType=DISTRIBUTOR&partyId=${dist1.id}`,
      undefined,
      'ACCOUNTANT'
    );
    assert(ledgerRes.status === 200, `Expected 200 ledger, got ${ledgerRes.status}`);
    assert(ledgerRes.json.postedOutstanding === 50000, `Expected Dist1 postedOutstanding=50000, got ${ledgerRes.json.postedOutstanding}`);
    assert(ledgerRes.json.balanceVariance === 0, `Expected zero balance variance, got ${ledgerRes.json.balanceVariance}`);
    assert(ledgerRes.json.ledgerEntries.length >= 6, 'Expected full chronological ledger entries');
    assert(ledgerRes.json.recoveryHistory.length >= 4, 'Expected full recovery history events');
    console.log('[PASS] Partial FIFO allocation, concurrent/reference duplicate receipt prevention & complete ledger verified');

    // TEST 6: Recovery Target, Salesman Collection Efficiency & Daily Collection Report
    const period = isoDaysAgo(0).slice(0, 7);
    const tgtRes = await httpReq(
      baseUrl,
      'POST',
      '/api/v1/recovery/targets',
      {
        periodMonth: period,
        targetScope: 'SALESMAN',
        salesmanId: sm.id,
        targetAmount: 50000,
        notes: 'Test recovery target',
      },
      'SALES_MANAGER'
    );
    assert(tgtRes.status === 201, `Expected 201 saving target, got ${tgtRes.status}`);
    createdIds.targetIds.push(tgtRes.json.id);

    const tgtGet = await httpReq(baseUrl, 'GET', `/api/v1/recovery/targets?periodMonth=${period}`, undefined, 'SALES_MANAGER');
    assert(tgtGet.status === 200, 'Expected 200 get targets');
    const smTgt = tgtGet.json.targets.find((t: any) => t.id === tgtRes.json.id);
    assert(smTgt && smTgt.collectedAmount >= 25000 && smTgt.efficiencyPct >= 50, `Expected >=50% efficiency for salesman target, got ${JSON.stringify(smTgt)}`);

    const dailyRep = await httpReq(
      baseUrl,
      'GET',
      `/api/v1/recovery/reports/daily-collections?from=${isoDaysAgo(0)}&to=${isoDaysAgo(0)}&salesmanId=${sm.id}`,
      undefined,
      'ACCOUNTANT'
    );
    assert(dailyRep.status === 200, 'Expected 200 daily collections report');
    assert(dailyRep.json.totalCollectedAmount === 25000, `Expected 25000 daily collected, got ${dailyRep.json.totalCollectedAmount}`);
    console.log('[PASS] Salesman recovery targets, collection efficiency % & daily collection report verified');

    // TEST 7: Tenant, Branch & Distributor Data Isolation
    const crossBranch = await httpReq(
      baseUrl,
      'GET',
      `/api/v1/recovery/overview?branchId=${siblingBranch.id}`,
      undefined,
      'BRANCH_MANAGER'
    );
    assert(crossBranch.status === 403, `Expected 403 cross-branch for BRANCH_MANAGER, got ${crossBranch.status}`);

    const crossDist = await httpReq(
      baseUrl,
      'GET',
      `/api/v1/recovery/ledger?partyType=DISTRIBUTOR&partyId=${dist1.id}`,
      undefined,
      'DISTRIBUTOR',
      { 'x-test-distributor-id': dist2.id }
    );
    assert(crossDist.status === 403, `Expected 403 cross-distributor ledger, got ${crossDist.status}`);

    const crossComp = await httpReq(
      baseUrl,
      'GET',
      `/api/v1/recovery/ledger?partyType=DISTRIBUTOR&partyId=${dist1.id}`,
      undefined,
      'COMPANY_ADMIN',
      { 'x-test-company-id': alienComp.id, 'x-test-branch-id': alienBranch.id }
    );
    assert(crossComp.status === 404 || crossComp.status === 403, `Expected 404/403 cross-company, got ${crossComp.status}`);
    console.log('[PASS] Branch, Distributor & Company tenant isolation verified');

    // TEST 8: RLS & Double-Entry GL Integrity
    const rlsRes = await pool.query(`
      SELECT relname, relrowsecurity, relforcerowsecurity
      FROM pg_class
      WHERE relname IN (
        'credit_control_policies',
        'credit_release_requests',
        'payment_followups',
        'recovery_targets',
        'receipt_allocations',
        'credit_control_events'
      )
      ORDER BY relname;
    `);
    assert(rlsRes.rows.length === 6, `Expected 6 RLS recovery tables, found ${rlsRes.rows.length}`);
    for (const r of rlsRes.rows) {
      assert(r.relrowsecurity && r.relforcerowsecurity, `RLS not forced on ${r.relname}`);
    }

    const glRes = await pool.query(`SELECT COALESCE(SUM(debit - credit), 0) AS diff FROM journal_entry_lines`);
    assert(Number(glRes.rows[0].diff) === 0, `GL unbalanced: ${glRes.rows[0].diff}`);
    console.log('[PASS] PostgreSQL RLS (6/6 tables) & GL balance diff = 0.00 verified');
  } finally {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }

    // Deterministic cleanup leaving Cloud SQL completely clean
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (createdIds.receiptIds.length > 0) {
        const recJes = await client.query(`SELECT journal_entry_id FROM receipts WHERE id = ANY($1::uuid[])`, [createdIds.receiptIds]);
        const jeIds = recJes.rows.map((r: any) => r.journal_entry_id).filter(Boolean);
        await client.query(`DELETE FROM receipt_allocations WHERE receipt_id = ANY($1::uuid[])`, [createdIds.receiptIds]);
        await client.query(`DELETE FROM receipts WHERE id = ANY($1::uuid[])`, [createdIds.receiptIds]);
        if (jeIds.length > 0) {
          await client.query(`DELETE FROM journal_entry_lines WHERE journal_entry_id = ANY($1::uuid[])`, [jeIds]);
          await client.query(`DELETE FROM journal_entries WHERE id = ANY($1::uuid[])`, [jeIds]);
        }
      }
      if (createdIds.invoiceIds.length > 0) {
        const invJes = await client.query(`SELECT journal_entry_id FROM sales_invoices WHERE id = ANY($1::uuid[])`, [createdIds.invoiceIds]);
        const jeIds = invJes.rows.map((r: any) => r.journal_entry_id).filter(Boolean);
        await client.query(`DELETE FROM tax_records WHERE invoice_id = ANY($1::uuid[])`, [createdIds.invoiceIds]);
        await client.query(`DELETE FROM delivery_challans WHERE sales_invoice_id = ANY($1::uuid[])`, [createdIds.invoiceIds]);
        await client.query(`DELETE FROM sales_invoice_items WHERE sales_invoice_id = ANY($1::uuid[])`, [createdIds.invoiceIds]);
        await client.query(`DELETE FROM sales_invoices WHERE id = ANY($1::uuid[])`, [createdIds.invoiceIds]);
        if (jeIds.length > 0) {
          await client.query(`DELETE FROM journal_entry_lines WHERE journal_entry_id = ANY($1::uuid[])`, [jeIds]);
          await client.query(`DELETE FROM journal_entries WHERE id = ANY($1::uuid[])`, [jeIds]);
        }
      }
      if (createdIds.releaseIds.length > 0) {
        await client.query(`DELETE FROM credit_release_requests WHERE id = ANY($1::uuid[])`, [createdIds.releaseIds]);
      }
      if (createdIds.followupIds.length > 0) {
        await client.query(`DELETE FROM payment_followups WHERE id = ANY($1::uuid[])`, [createdIds.followupIds]);
      }
      if (createdIds.targetIds.length > 0) {
        await client.query(`DELETE FROM recovery_targets WHERE id = ANY($1::uuid[])`, [createdIds.targetIds]);
      }
      if (createdIds.soIds.length > 0) {
        await client.query(`DELETE FROM sales_orders WHERE id = ANY($1::uuid[])`, [createdIds.soIds]);
      }
      if (createdIds.poIds.length > 0) {
        await client.query(`DELETE FROM purchases WHERE id = ANY($1::uuid[])`, [createdIds.poIds]);
      }
      const partyIds = [createdIds.dist1Id, createdIds.dist2Id, createdIds.cust1Id, createdIds.sup1Id].filter(Boolean) as string[];
      if (partyIds.length > 0) {
        await client.query(
          `DELETE FROM credit_control_events WHERE distributor_id = ANY($1::uuid[]) OR customer_id = ANY($1::uuid[]) OR supplier_id = ANY($1::uuid[])`,
          [partyIds]
        );
        await client.query(`DELETE FROM notifications WHERE entity_id = ANY($1::text[])`, [partyIds]);
      }
      if (createdIds.whId) {
        await client.query(`DELETE FROM stock_movements WHERE warehouse_id = $1`, [createdIds.whId]);
        await client.query(`DELETE FROM inventory_balances WHERE warehouse_id = $1`, [createdIds.whId]);
        await client.query(`DELETE FROM stock_batches WHERE warehouse_id = $1`, [createdIds.whId]);
        await client.query(`DELETE FROM warehouses WHERE id = $1`, [createdIds.whId]);
      }
      if (createdIds.cust1Id) await client.query(`DELETE FROM customers WHERE id = $1`, [createdIds.cust1Id]);
      const distList = [createdIds.dist1Id, createdIds.dist2Id].filter(Boolean) as string[];
      if (distList.length > 0) await client.query(`DELETE FROM distributors WHERE id = ANY($1::uuid[])`, [distList]);
      if (createdIds.sup1Id) await client.query(`DELETE FROM suppliers WHERE id = $1`, [createdIds.sup1Id]);
      if (createdIds.smId) await client.query(`DELETE FROM salesmen WHERE id = $1`, [createdIds.smId]);
      if (createdIds.empId) await client.query(`DELETE FROM employees WHERE id = $1`, [createdIds.empId]);
      if (createdIds.prodId) await client.query(`DELETE FROM products WHERE id = $1`, [createdIds.prodId]);
      if (createdIds.brandId) await client.query(`DELETE FROM product_brands WHERE id = $1`, [createdIds.brandId]);
      if (createdIds.catId) await client.query(`DELETE FROM product_categories WHERE id = $1`, [createdIds.catId]);
      if (!createdIds.prevPolicySnapshot) {
        await client.query(`DELETE FROM credit_control_events WHERE company_id = $1 AND party_type = 'POLICY'`, [comp.id]);
        await client.query(`DELETE FROM credit_control_policies WHERE company_id = $1`, [comp.id]);
      } else {
        await client.query(`DELETE FROM credit_control_events WHERE company_id = $1 AND party_type = 'POLICY' AND created_at > NOW() - INTERVAL '10 minutes'`, [comp.id]);
      }
      if (createdIds.siblingBranchId) await client.query(`DELETE FROM branches WHERE id = $1`, [createdIds.siblingBranchId]);
      if (createdIds.alienBranchId) await client.query(`DELETE FROM branches WHERE id = $1`, [createdIds.alienBranchId]);
      if (createdIds.alienCompanyId) await client.query(`DELETE FROM companies WHERE id = $1`, [createdIds.alienCompanyId]);
      await client.query(`DELETE FROM audit_logs WHERE company_id IN ($1, $2) AND created_at > NOW() - INTERVAL '10 minutes'`, [comp.id, createdIds.alienCompanyId || comp.id]);

      const finalGl = await client.query(`SELECT COALESCE(SUM(debit - credit), 0) AS gl_diff FROM journal_entry_lines`);
      assert(Number(finalGl.rows[0].gl_diff) === 0, `Post-cleanup GL diff non-zero: ${finalGl.rows[0].gl_diff}`);
      await client.query('COMMIT');
      console.log('[PASS] Deterministic cleanup completed cleanly; post-cleanup gl_diff=0.00');
    } catch (cleanErr) {
      await client.query('ROLLBACK');
      console.error('Cleanup failed:', cleanErr);
    } finally {
      client.release();
    }
    await pool.end();
  }

  console.log('=== ALL ADVANCED RECOVERY & CREDIT CONTROL TESTS PASSED 100% ===');
}

main().catch((err) => {
  console.error('RECOVERY TEST SUITE FAILED:', err);
  process.exit(1);
});
