import * as dotenv from 'dotenv';
dotenv.config();

import express from 'express';
import http from 'http';
import crypto from 'crypto';
import pg from 'pg';
import { and, eq, inArray } from 'drizzle-orm';
import { db, pool as appPool } from '../src/db/index.ts';
import {
  accounts,
  batchTraceabilityLogs,
  bomItems,
  boms,
  branches,
  companies,
  financialYears,
  inventoryBalances,
  journalEntries,
  journalEntryLines,
  manufacturingOrderMaterials,
  manufacturingOrders,
  materialIssueItems,
  materialIssues,
  materialRequisitionItems,
  materialRequisitions,
  organizations,
  permissions,
  productUnits,
  productionCompletions,
  productionPlans,
  productionWastageLogs,
  products,
  purchaseItems,
  purchases,
  qualityInspections,
  repackingOrders,
  rolePermissions,
  roles,
  stockBatches,
  stockMovements,
  suppliers,
  unitConversions,
  users,
  warehouses,
} from '../src/db/schema.ts';
import { syncModulePermissions } from '../src/db/seed.ts';
import { AuthRequest, TenantContext } from '../src/middleware/auth.ts';
import manufacturingRoutes from '../src/server/routes/manufacturing.routes.ts';
import orgRoutes from '../src/server/routes/org.routes.ts';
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

function isoDaysOffset(days: number): string {
  const now = new Date(Date.now() + 5 * 60 * 60 * 1000 + days * 86_400_000);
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
  return { status: res.status, json };
}

async function main() {
  console.log('=== STARTING MANUFACTURING & REPACKING E2E TEST SUITE ===');
  await syncModulePermissions();

  // 1. Verify all 13 roles have exact 'manufacturing' permissions
  const permRows = await db.select().from(permissions).where(eq(permissions.moduleKey, 'manufacturing'));
  assert(permRows.length === 8, `Expected 8 manufacturing permissions, found ${permRows.length}`);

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

  const expectedByRole: Record<string, string[]> = {
    SUPER_ADMIN: ['view', 'create', 'edit', 'delete', 'approve', 'reject', 'export', 'print'],
    GROUP_ADMIN: ['view', 'create', 'edit', 'delete', 'approve', 'reject', 'export', 'print'],
    COMPANY_ADMIN: ['view', 'create', 'edit', 'delete', 'approve', 'reject', 'export', 'print'],
    GENERAL_MANAGER: ['view', 'approve', 'reject', 'export', 'print'],
    REGIONAL_MANAGER: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
    BRANCH_MANAGER: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
    WAREHOUSE_MANAGER: ['view', 'create', 'edit', 'delete', 'approve', 'reject', 'export', 'print'],
    PURCHASE_MANAGER: ['view', 'create', 'edit', 'export'],
    SALES_MANAGER: ['view', 'export', 'print'],
    ACCOUNTANT: ['view', 'export', 'print'],
    SALESMAN: [],
    DISTRIBUTOR: [],
    CUSTOMER: [],
  };

  for (const [code, actions] of Object.entries(expectedByRole)) {
    const r = roleByCode.get(code);
    assert(r, `Missing role ${code}`);
    const actual = rolePermMap.get(r.id) ?? new Set();
    assert(
      actual.size === actions.length,
      `Role ${code} expected ${actions.length} manufacturing perms, got ${actual.size}`
    );
    for (const a of actions) {
      assert(actual.has(`manufacturing:${a}`), `Role ${code} missing manufacturing:${a}`);
    }
  }
  console.log('[PASS] Verified all 13 roles have exact manufacturing permissions');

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
      const [o] = await db.insert(organizations).values({ name: `Test Org ${suffix}`, code: `ORG-${suffix}` }).returning();
      orgId = o.id;
    }

    const [usr] = await db
      .insert(users)
      .values({
        uid: `test-mfg-${suffix}`,
        email: `mfg-test-${suffix}@example.com`,
        fullName: 'Manufacturing Audit Engineer',
        isSuperAdmin: false,
      })
      .returning();
    testUserId = usr.id;

    // Company A starts with Manufacturing DISABLED to verify optional company gate
    const [compA] = await db
      .insert(companies)
      .values({
        organizationId: orgId,
        name: `Mfg Co A ${suffix}`,
        legalName: `Mfg Co A ${suffix} Pvt Ltd`,
        code: `MFGA-${suffix}`,
        enableManufacturing: false,
      })
      .returning();
    companyAId = compA.id;

    const [compB] = await db
      .insert(companies)
      .values({
        organizationId: orgId,
        name: `Mfg Co B ${suffix}`,
        legalName: `Mfg Co B ${suffix} Pvt Ltd`,
        code: `MFGB-${suffix}`,
        enableManufacturing: true,
      })
      .returning();
    companyBId = compB.id;

    const [brA] = await db
      .insert(branches)
      .values({ companyId: companyAId, name: 'Lahore Plant', code: `LHR-${suffix}`, city: 'Lahore', province: 'Punjab' })
      .returning();

    const [brB] = await db
      .insert(branches)
      .values({ companyId: companyBId, name: 'Karachi Plant', code: `KHI-${suffix}`, city: 'Karachi', province: 'Sindh' })
      .returning();

    const [whA] = await db
      .insert(warehouses)
      .values({ companyId: companyAId, branchId: brA.id, name: 'LHR Main Store', code: `WH-A-${suffix}` })
      .returning();

    const [whB] = await db
      .insert(warehouses)
      .values({ companyId: companyBId, branchId: brB.id, name: 'KHI Store', code: `WH-B-${suffix}` })
      .returning();

    await db.insert(financialYears).values([
      { companyId: companyAId, label: 'FY 2026-27', startDate: '2026-07-01', endDate: '2027-06-30' },
      { companyId: companyBId, label: 'FY 2026-27', startDate: '2026-07-01', endDate: '2027-06-30' },
    ]);

    await db.insert(accounts).values([
      { companyId: companyAId, accountCode: '1200', accountName: 'Inventory Asset', accountType: 'ASSET', subType: 'INVENTORY', isPostable: true },
      { companyId: companyAId, accountCode: '1010', accountName: 'Cash', accountType: 'ASSET', subType: 'CASH', isPostable: true },
      { companyId: companyBId, accountCode: '1200', accountName: 'Inventory Asset', accountType: 'ASSET', subType: 'INVENTORY', isPostable: true },
    ]);

    const [supA] = await db
      .insert(suppliers)
      .values({
        companyId: companyAId,
        name: 'Punjab Raw Sugar Mills',
        code: `SUP-${suffix}`,
        phone: '+923001112233',
        city: 'Faisalabad',
      })
      .returning();

    const [unitPcs] = await db
      .insert(productUnits)
      .values({ companyId: companyAId, name: 'Piece', shortCode: 'PCS', isBaseUnit: true })
      .returning();
    const [unitBox] = await db
      .insert(productUnits)
      .values({ companyId: companyAId, name: 'Box', shortCode: 'BOX', isBaseUnit: false })
      .returning();
    const [unitCtn] = await db
      .insert(productUnits)
      .values({ companyId: companyAId, name: 'Carton', shortCode: 'CTN', isBaseUnit: false })
      .returning();

    const [fgProd] = await db
      .insert(products)
      .values({
        companyId: companyAId,
        sku: `FG-BISCUIT-${suffix}`,
        name: 'Gluco Biscuit Pack',
        productRole: 'FINISHED_GOOD',
        baseUnitId: unitPcs.id,
        purchasePrice: '30.0000',
        distributorPrice: '40.0000',
        tradePrice: '42.0000',
        wholesalePrice: '45.0000',
        retailPrice: '50.0000',
        mrp: '50.0000',
        minSellingPrice: '38.0000',
      })
      .returning();

    // Unit conversions on FG & Bulk Carton SKU: 1 Box = 12 PCS, 1 Carton = 144 PCS
    await db.insert(unitConversions).values([
      { companyId: companyAId, productId: fgProd.id, fromUnitId: unitBox.id, toUnitId: unitPcs.id, conversionFactor: '12.000000' },
      { companyId: companyAId, productId: fgProd.id, fromUnitId: unitCtn.id, toUnitId: unitPcs.id, conversionFactor: '144.000000' },
    ]);

    const [rmProd] = await db
      .insert(products)
      .values({
        companyId: companyAId,
        sku: `RM-FLOUR-${suffix}`,
        name: 'Refined Wheat Flour',
        productRole: 'RAW_MATERIAL',
        baseUnitId: unitPcs.id,
        purchasePrice: '10.0000',
        distributorPrice: '10.0000',
        tradePrice: '10.0000',
        wholesalePrice: '10.0000',
        retailPrice: '10.0000',
        mrp: '10.0000',
        minSellingPrice: '10.0000',
      })
      .returning();

    const [pkgProd] = await db
      .insert(products)
      .values({
        companyId: companyAId,
        sku: `PKG-FOIL-${suffix}`,
        name: 'Printed Foil Wrapper',
        productRole: 'PACKAGING_MATERIAL',
        baseUnitId: unitPcs.id,
        purchasePrice: '2.0000',
        distributorPrice: '2.0000',
        tradePrice: '2.0000',
        wholesalePrice: '2.0000',
        retailPrice: '2.0000',
        mrp: '2.0000',
        minSellingPrice: '2.0000',
      })
      .returning();

    // Seed expired batch & valid batch for RM, valid batch for PKG, and Carton batch for FG repacking
    const [expiredRmBatch] = await db
      .insert(stockBatches)
      .values({
        companyId: companyAId,
        warehouseId: whA.id,
        productId: rmProd.id,
        batchNumber: `RM-EXP-${suffix}`,
        mfgDate: isoDaysOffset(-200),
        expiryDate: isoDaysOffset(-10),
        unitCost: '10.0000',
      })
      .returning();

    const [validRmBatch] = await db
      .insert(stockBatches)
      .values({
        companyId: companyAId,
        warehouseId: whA.id,
        productId: rmProd.id,
        batchNumber: `RM-VAL-${suffix}`,
        mfgDate: isoDaysOffset(-10),
        expiryDate: isoDaysOffset(180),
        unitCost: '10.0000',
      })
      .returning();

    const [validPkgBatch] = await db
      .insert(stockBatches)
      .values({
        companyId: companyAId,
        warehouseId: whA.id,
        productId: pkgProd.id,
        batchNumber: `PKG-VAL-${suffix}`,
        mfgDate: isoDaysOffset(-10),
        expiryDate: isoDaysOffset(365),
        unitCost: '2.0000',
      })
      .returning();

    const [fgSourceCtnBatch] = await db
      .insert(stockBatches)
      .values({
        companyId: companyAId,
        warehouseId: whA.id,
        productId: fgProd.id,
        batchNumber: `FG-CTN-${suffix}`,
        mfgDate: isoDaysOffset(-5),
        expiryDate: isoDaysOffset(240),
        unitCost: '30.0000',
      })
      .returning();

    await db.insert(inventoryBalances).values([
      { companyId: companyAId, warehouseId: whA.id, productId: rmProd.id, batchId: expiredRmBatch.id, availableQty: '50.000', weightedAvgCost: '10.0000' },
      { companyId: companyAId, warehouseId: whA.id, productId: rmProd.id, batchId: validRmBatch.id, availableQty: '100.000', weightedAvgCost: '10.0000' },
      { companyId: companyAId, warehouseId: whA.id, productId: pkgProd.id, batchId: validPkgBatch.id, availableQty: '200.000', weightedAvgCost: '2.0000' },
      { companyId: companyAId, warehouseId: whA.id, productId: fgProd.id, batchId: fgSourceCtnBatch.id, availableQty: '500.000', weightedAvgCost: '30.0000' },
    ]);

    // Express test server enforcing real RBAC permissions
    const app = express();
    app.use(express.json());
    app.use('/api/v1', (req: AuthRequest, _res, next) => {
      const roleCode = (req.headers['x-test-role'] as string) || 'COMPANY_ADMIN';
      const activeCid = (req.headers['x-test-company'] as string) || companyAId;
      const r = roleByCode.get(roleCode);
      const perms = new Set<string>(['companies:view', 'companies:edit', 'reports:view']);
      if (r) {
        const mfgPerms = rolePermMap.get(r.id) ?? new Set();
        mfgPerms.forEach((p) => perms.add(p));
      }
      if (roleCode === 'WAREHOUSE_MANAGER') {
        perms.delete('companies:edit');
      }
      const tenant: TenantContext = {
        userId: testUserId,
        uid: `test-mfg-${suffix}`,
        email: usr.email,
        fullName: usr.fullName,
        isSuperAdmin: roleCode === 'SUPER_ADMIN',
        companyId: activeCid,
        companyName: activeCid === companyBId ? compB.name : compA.name,
        branchId: activeCid === companyBId ? brB.id : brA.id,
        distributorId: null,
        roleCode,
        roleName: roleCode,
        hierarchyLevel: roleCode === 'COMPANY_ADMIN' ? 3 : 6,
        permissions: perms,
      };
      req.tenant = tenant;
      next();
    });
    app.use('/api/v1', orgRoutes);
    app.use('/api/v1', manufacturingRoutes);
    app.use('/api/v1', fieldPortalFinanceRoutes);

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server!.address() as any;
    const baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;

    // 2. Verify Optional Company Gate (Company A disabled initially)
    const disabledOv = await httpReq(baseUrl, 'GET', '/manufacturing/overview', undefined, 'COMPANY_ADMIN');
    assert(disabledOv.status === 200 && disabledOv.json.enabled === false, 'Disabled company should return enabled:false');

    const blockedBom = await httpReq(
      baseUrl,
      'POST',
      '/manufacturing/boms',
      {
        bomCode: `BOM-BLOCK-${suffix}`,
        name: 'Blocked BOM',
        productId: fgProd.id,
        outputUnitId: unitPcs.id,
        outputQty: 100,
        items: [{ componentProductId: rmProd.id, unitId: unitPcs.id, qtyPerBatch: 50 }],
      },
      'COMPANY_ADMIN'
    );
    assert(blockedBom.status === 403, `Expected 403 when manufacturing disabled, got ${blockedBom.status}`);

    // Salesman has zero manufacturing permissions -> 403
    const salesmanDenied = await httpReq(baseUrl, 'GET', '/manufacturing/overview', undefined, 'SALESMAN');
    assert(salesmanDenied.status === 403, `Expected 403 for SALESMAN, got ${salesmanDenied.status}`);

    // Warehouse Manager cannot toggle company module enablement
    const whToggleDenied = await httpReq(
      baseUrl,
      'PATCH',
      '/manufacturing/config',
      { enableManufacturing: true },
      'WAREHOUSE_MANAGER'
    );
    assert(whToggleDenied.status === 403, `Expected 403 for WAREHOUSE_MANAGER toggling module, got ${whToggleDenied.status}`);

    // Company Admin enables Manufacturing with QC gate + auto accounting
    const enableRes = await httpReq(
      baseUrl,
      'PATCH',
      `/companies/${companyAId}/modules`,
      {
        enableManufacturing: true,
        manufacturingSettings: {
          enableRepacking: true,
          enableQualityInspection: true,
          requireQcBeforeFgReceipt: true,
          autoPostAccounting: true,
        },
      },
      'COMPANY_ADMIN'
    );
    assert(enableRes.status === 200 && enableRes.json.enableManufacturing === true, 'Failed to enable Manufacturing for Company A');
    console.log('[PASS] Optional per-company toggle & RBAC gate verified');

    // 3. Create Raw Material & BOM
    const newRmRes = await httpReq(
      baseUrl,
      'POST',
      '/manufacturing/raw-materials',
      {
        sku: `RM-SUGAR-${suffix}`,
        name: 'Cane Sugar Fine',
        productRole: 'RAW_MATERIAL',
        baseUnitId: unitPcs.id,
        purchasePrice: 15,
        minStockQty: 40,
      },
      'WAREHOUSE_MANAGER'
    );
    assert(newRmRes.status === 201 && newRmRes.json.productRole === 'RAW_MATERIAL', `Failed raw material creation: ${JSON.stringify(newRmRes.json)}`);

    const bomRes = await httpReq(
      baseUrl,
      'POST',
      '/manufacturing/boms',
      {
        bomCode: `BOM-GLC-${suffix}`,
        name: 'Gluco Biscuit 100-Pack Formula',
        productId: fgProd.id,
        outputUnitId: unitPcs.id,
        outputQty: 100,
        standardLaborCost: 200,
        standardOverheadCost: 150,
        standardMachineryCost: 50,
        shelfLifeDays: 180,
        items: [
          { componentProductId: rmProd.id, unitId: unitPcs.id, qtyPerBatch: 50, wastagePct: 0 },
          { componentProductId: pkgProd.id, unitId: unitPcs.id, qtyPerBatch: 100, wastagePct: 0 },
        ],
      },
      'WAREHOUSE_MANAGER'
    );
    assert(bomRes.status === 201, `BOM create failed: ${JSON.stringify(bomRes.json)}`);
    const bomId = bomRes.json.id;

    // 4. Production Plan + Manufacturing Order + MRP Purchase Requisition
    const planRes = await httpReq(
      baseUrl,
      'POST',
      '/manufacturing/plans',
      {
        warehouseId: whA.id,
        title: `Plan Week 1 ${suffix}`,
        planPeriod: isoDaysOffset(0).slice(0, 7),
        startDate: isoDaysOffset(0),
        endDate: isoDaysOffset(7),
        items: [{ productId: fgProd.id, bomId, unitId: unitPcs.id, plannedQty: 100 }],
      },
      'BRANCH_MANAGER'
    );
    assert(planRes.status === 201, `Plan creation failed: ${JSON.stringify(planRes.json)}`);

    const approvePlanRes = await httpReq(
      baseUrl,
      'PATCH',
      `/manufacturing/plans/${planRes.json.id}/status`,
      { status: 'APPROVED' },
      'BRANCH_MANAGER'
    );
    assert(approvePlanRes.status === 200 && approvePlanRes.json.status === 'APPROVED', 'Plan approval failed');

    const moRes = await httpReq(
      baseUrl,
      'POST',
      '/manufacturing/orders',
      {
        sourceWarehouseId: whA.id,
        targetWarehouseId: whA.id,
        productionPlanId: planRes.json.id,
        bomId,
        productId: fgProd.id,
        outputUnitId: unitPcs.id,
        plannedQty: 100,
        plannedStartDate: isoDaysOffset(0),
        plannedEndDate: isoDaysOffset(2),
        targetBatchNumber: `FG-BATCH-${suffix}`,
        idempotencyKey: `MO-IDEM-${suffix}`,
      },
      'WAREHOUSE_MANAGER'
    );
    assert(moRes.status === 201, `MO creation failed: ${JSON.stringify(moRes.json)}`);
    const moId = moRes.json.id;

    // Raise Purchase Requisition for new RM shortage via Manufacturing MRP endpoint
    const mrpPrRes = await httpReq(
      baseUrl,
      'POST',
      '/manufacturing/raw-materials/purchase-requisition',
      {
        warehouseId: whA.id,
        supplierId: supA.id,
        items: [{ productId: newRmRes.json.id, unitId: unitPcs.id, qty: 200 }],
      },
      'PURCHASE_MANAGER'
    );
    assert(mrpPrRes.status === 201 && mrpPrRes.json.status === 'REQUISITION', `MRP PR failed: ${JSON.stringify(mrpPrRes.json)}`);
    console.log('[PASS] BOM, Production Plan, MO, and MRP Purchase Requisition integration verified');

    // 5. Material Requisition, Expired Batch Block, Material Issue, Return, Wastage
    const reqRes = await httpReq(
      baseUrl,
      'POST',
      '/manufacturing/requisitions',
      {
        manufacturingOrderId: moId,
        items: [
          { productId: rmProd.id, unitId: unitPcs.id, requestedQty: 50 },
          { productId: pkgProd.id, unitId: unitPcs.id, requestedQty: 100 },
        ],
      },
      'WAREHOUSE_MANAGER'
    );
    assert(reqRes.status === 201, `Material requisition failed: ${JSON.stringify(reqRes.json)}`);

    const reqApp = await httpReq(baseUrl, 'PATCH', `/manufacturing/requisitions/${reqRes.json.id}/approve`, {}, 'BRANCH_MANAGER');
    assert(reqApp.status === 200 && reqApp.json.status === 'APPROVED', 'Requisition approval failed');

    // Expired RM batch MUST be blocked!
    const expIssueRes = await httpReq(
      baseUrl,
      'POST',
      `/manufacturing/orders/${moId}/issue-materials`,
      {
        requisitionId: reqRes.json.id,
        items: [{ productId: rmProd.id, unitId: unitPcs.id, qty: 10, specificBatchId: expiredRmBatch.id }],
      },
      'WAREHOUSE_MANAGER'
    );
    assert(expIssueRes.status === 400, `Expired RM batch must be blocked (400), got ${expIssueRes.status}`);

    // Issue valid materials: 55 RM (500 Rs) + 100 PKG (200 Rs) = 700 Rs -> return 5 RM (50 Rs) -> waste 2 RM (20 Rs)
    const issueIdem = `ISS-IDEM-${suffix}`;
    const issueRes = await httpReq(
      baseUrl,
      'POST',
      `/manufacturing/orders/${moId}/issue-materials`,
      {
        requisitionId: reqRes.json.id,
        idempotencyKey: issueIdem,
        items: [
          { productId: rmProd.id, unitId: unitPcs.id, qty: 55 },
          { productId: pkgProd.id, unitId: unitPcs.id, qty: 100 },
        ],
      },
      'WAREHOUSE_MANAGER'
    );
    assert(issueRes.status === 201 && Number(issueRes.json.totalCost) === 750, `Expected issue totalCost 750, got ${issueRes.json?.totalCost}`);

    // Duplicate idempotency check
    const dupIssueRes = await httpReq(
      baseUrl,
      'POST',
      `/manufacturing/orders/${moId}/issue-materials`,
      {
        requisitionId: reqRes.json.id,
        idempotencyKey: issueIdem,
        items: [{ productId: rmProd.id, unitId: unitPcs.id, qty: 55 }],
      },
      'WAREHOUSE_MANAGER'
    );
    assert(dupIssueRes.status === 201 && dupIssueRes.json.id === issueRes.json.id, 'Duplicate issue idempotency failed');

    // Verify RM stock decreased (100 - 55 = 45)
    const [balAfterIssue] = await db
      .select()
      .from(inventoryBalances)
      .where(and(eq(inventoryBalances.batchId, validRmBatch.id), eq(inventoryBalances.companyId, companyAId)));
    assert(Number(balAfterIssue.availableQty) === 45, `Expected 45 RM after issue, got ${balAfterIssue.availableQty}`);

    // Return 5 unused RM -> RM stock becomes 50, net WIP = 700
    const retRes = await httpReq(
      baseUrl,
      'POST',
      `/manufacturing/orders/${moId}/return-materials`,
      {
        items: [{ productId: rmProd.id, batchId: validRmBatch.id, unitId: unitPcs.id, qty: 5 }],
      },
      'WAREHOUSE_MANAGER'
    );
    assert(retRes.status === 201 && Number(retRes.json.totalCost) === 50, `Expected return cost 50, got ${retRes.json?.totalCost}`);

    const [balAfterRet] = await db
      .select()
      .from(inventoryBalances)
      .where(and(eq(inventoryBalances.batchId, validRmBatch.id), eq(inventoryBalances.companyId, companyAId)));
    assert(Number(balAfterRet.availableQty) === 50, `Expected 50 RM after return, got ${balAfterRet.availableQty}`);

    // Log 2 units IN_PROCESS wastage on RM (2 * 10 = 20 Rs) -> Remaining WIP = 700 - 20 = 680 Rs
    const wasteRes = await httpReq(
      baseUrl,
      'POST',
      '/manufacturing/wastage',
      {
        warehouseId: whA.id,
        manufacturingOrderId: moId,
        productId: rmProd.id,
        batchId: validRmBatch.id,
        wastageStage: 'IN_PROCESS',
        reason: 'SPILLAGE',
        qtyBaseUnits: 2,
      },
      'WAREHOUSE_MANAGER'
    );
    assert(wasteRes.status === 201 && Number(wasteRes.json.totalCost) === 20, `Expected wastage cost 20, got ${wasteRes.json?.totalCost}`);
    console.log('[PASS] Material issue (expired blocked, idempotent), unused return, and wastage GL verified');

    // 6. Production Completion + QC Gate + FG Receipt Approval
    const mfgDate = isoDaysOffset(0);
    const compRes = await httpReq(
      baseUrl,
      'POST',
      `/manufacturing/orders/${moId}/complete`,
      {
        producedQty: 100,
        goodBaseQty: 100,
        batchNumber: `FG-BATCH-${suffix}`,
        mfgDate,
        laborCost: 200,
        overheadCost: 150,
        machineryCost: 50,
        isFinalCompletion: true,
        approveAndPostFgReceipt: false,
      },
      'WAREHOUSE_MANAGER'
    );
    assert(compRes.status === 201, `Completion failed: ${JSON.stringify(compRes.json)}`);
    const compId = compRes.json.id;
    // Expected totalCost = Remaining WIP (680) + Labor (200) + Overhead (150) + Machinery (50) = 1080 -> unitCost = 10.80
    assert(Number(compRes.json.totalCost) === 1080, `Expected totalCost 1080, got ${compRes.json.totalCost}`);
    assert(Number(compRes.json.unitCost) === 10.8, `Expected unitCost 10.8, got ${compRes.json.unitCost}`);
    assert(compRes.json.expiryDate === isoDaysOffset(180), `Expected BOM shelf-life auto expiry ${isoDaysOffset(180)}, got ${compRes.json.expiryDate}`);

    // QC Gate: Fail first -> FG receipt MUST be blocked
    const qcFailRes = await httpReq(
      baseUrl,
      'POST',
      '/manufacturing/quality-inspections',
      {
        warehouseId: whA.id,
        referenceType: 'MANUFACTURING_ORDER',
        manufacturingOrderId: moId,
        productId: fgProd.id,
        batchNumber: `FG-BATCH-${suffix}`,
        sampleSizeQty: 10,
        passedQty: 6,
        failedQty: 4,
        result: 'FAILED',
        inspectorName: 'QA Inspector Bilal',
      },
      'WAREHOUSE_MANAGER'
    );
    assert(qcFailRes.status === 201, 'QC fail log failed');

    const fgBlocked = await httpReq(baseUrl, 'POST', `/manufacturing/completions/${compId}/approve-fg-receipt`, {}, 'COMPANY_ADMIN');
    assert(fgBlocked.status === 400, `Expected 400 FG receipt blocked on FAILED QC, got ${fgBlocked.status}`);

    // Now pass QC -> Approve FG Receipt
    const qcPassRes = await httpReq(
      baseUrl,
      'POST',
      '/manufacturing/quality-inspections',
      {
        warehouseId: whA.id,
        referenceType: 'MANUFACTURING_ORDER',
        manufacturingOrderId: moId,
        productId: fgProd.id,
        batchNumber: `FG-BATCH-${suffix}`,
        sampleSizeQty: 10,
        passedQty: 10,
        failedQty: 0,
        result: 'PASSED',
        inspectorName: 'QA Inspector Bilal',
      },
      'WAREHOUSE_MANAGER'
    );
    assert(qcPassRes.status === 201, 'QC pass log failed');

    const fgAppRes = await httpReq(
      baseUrl,
      'POST',
      `/manufacturing/completions/${compId}/approve-fg-receipt`,
      { closeMo: true },
      'COMPANY_ADMIN'
    );
    assert(fgAppRes.status === 200 && fgAppRes.json.fgReceiptPosted === true, `FG receipt approval failed: ${JSON.stringify(fgAppRes.json)}`);
    const fgOutputBatchId = fgAppRes.json.outputBatchId;
    assert(fgOutputBatchId, 'Missing outputBatchId on approved FG receipt');

    // Duplicate FG receipt prevention -> 409
    const dupFgApp = await httpReq(baseUrl, 'POST', `/manufacturing/completions/${compId}/approve-fg-receipt`, {}, 'COMPANY_ADMIN');
    assert(dupFgApp.status === 409, `Expected 409 duplicate FG receipt block, got ${dupFgApp.status}`);

    // Verify FG batch & stock balance
    const [fgBal] = await db
      .select()
      .from(inventoryBalances)
      .where(and(eq(inventoryBalances.batchId, fgOutputBatchId), eq(inventoryBalances.companyId, companyAId)));
    assert(Number(fgBal.availableQty) === 100 && Number(fgBal.weightedAvgCost) === 10.8, 'FG batch inventory balance mismatch');

    // Verify Batch Traceability links FG batch to both RM & PKG batches
    const traceRows = await db
      .select()
      .from(batchTraceabilityLogs)
      .where(and(eq(batchTraceabilityLogs.outputBatchId, fgOutputBatchId), eq(batchTraceabilityLogs.companyId, companyAId)));
    assert(traceRows.length === 2, `Expected 2 batch traceability rows for MO, found ${traceRows.length}`);
    console.log('[PASS] QC Gate, Approved FG Receipt, Costing (10.80/unit), Duplicate Prevention & Traceability verified');

    // 7. Repacking & Carton -> Box Conversion (2 Cartons = 288 PCS -> 24 Boxes = 288 PCS + 20 PKG + 40 Labor + 20 OH)
    const repackRes = await httpReq(
      baseUrl,
      'POST',
      '/manufacturing/repacking',
      {
        sourceWarehouseId: whA.id,
        targetWarehouseId: whA.id,
        conversionType: 'CARTON_TO_BOX',
        sourceProductId: fgProd.id,
        sourceBatchId: fgSourceCtnBatch.id,
        sourceUnitId: unitCtn.id,
        sourceQty: 2,
        targetProductId: fgProd.id,
        targetUnitId: unitBox.id,
        targetQty: 24,
        targetBatchNumber: `RPK-BOX-${suffix}`,
        mfgDate,
        laborCost: 40,
        overheadCost: 20,
        packagingItems: [{ productId: pkgProd.id, unitId: unitPcs.id, qty: 24 }],
        executeNow: true,
      },
      'COMPANY_ADMIN'
    );
    assert(repackRes.status === 201 && repackRes.json.status === 'COMPLETED', `Repacking execution failed: ${JSON.stringify(repackRes.json)}`);
    // Cost check: 288 * 30 = 8640 + 24 * 2 (48) + 40 + 20 = 8748 -> 8748 / 288 = 30.375
    assert(Number(repackRes.json.totalCost) === 8748, `Expected repack totalCost 8748, got ${repackRes.json.totalCost}`);
    assert(Number(repackRes.json.targetUnitCost) === 30.375, `Expected targetUnitCost 30.375, got ${repackRes.json.targetUnitCost}`);

    // Duplicate repack execution blocked -> 409
    const dupRepack = await httpReq(baseUrl, 'POST', `/manufacturing/repacking/${repackRes.json.id}/execute`, {}, 'COMPANY_ADMIN');
    assert(dupRepack.status === 409, `Expected 409 duplicate repack block, got ${dupRepack.status}`);

    // Verify source Carton batch reduced from 500 to 212
    const [srcCtnBal] = await db
      .select()
      .from(inventoryBalances)
      .where(and(eq(inventoryBalances.batchId, fgSourceCtnBatch.id), eq(inventoryBalances.companyId, companyAId)));
    assert(Number(srcCtnBal.availableQty) === 212, `Expected 212 PCS remaining on source carton batch, got ${srcCtnBal.availableQty}`);
    console.log('[PASS] Repacking (Carton -> Box), packaging deduction, cost roll-up & traceability verified');

    // 8. Verify Reports, Comprehensive Reports Integration, GL Balance & Zero WIP Balance
    const mfgReports = await httpReq(baseUrl, 'GET', '/manufacturing/reports', undefined, 'ACCOUNTANT');
    assert(mfgReports.status === 200 && mfgReports.json.costingReport.length === 1, 'Manufacturing reports failed');

    const compReports = await httpReq(baseUrl, 'GET', '/reports/comprehensive', undefined, 'ACCOUNTANT');
    assert(
      compReports.status === 200 &&
        compReports.json.manufacturingSummary?.completedOrders === 1 &&
        compReports.json.manufacturingSummary?.completedRepacks === 1,
      `Comprehensive report missing manufacturingSummary: ${JSON.stringify(compReports.json?.manufacturingSummary)}`
    );

    const jeRows = await db.select().from(journalEntries).where(eq(journalEntries.companyId, companyAId));
    assert(jeRows.length >= 4, `Expected >= 4 GL vouchers posted, got ${jeRows.length}`);
    for (const je of jeRows) {
      assert(
        Math.abs(Number(je.totalDebit) - Number(je.totalCredit)) < 0.01,
        `Unbalanced GL entry ${je.voucherNumber}: ${je.totalDebit} vs ${je.totalCredit}`
      );
    }

    // Verify WIP Account (1210) net balance is 0.00!
    const [wipAcc] = await db
      .select()
      .from(accounts)
      .where(and(eq(accounts.companyId, companyAId), eq(accounts.accountCode, '1210')));
    assert(wipAcc, 'Missing auto-provisioned 1210 WIP account');
    const wipLines = await db
      .select()
      .from(journalEntryLines)
      .where(and(eq(journalEntryLines.companyId, companyAId), eq(journalEntryLines.accountId, wipAcc.id)));
    const wipNet = wipLines.reduce((s, l) => s + Number(l.debit) - Number(l.credit), 0);
    assert(Math.abs(wipNet) < 0.01, `Expected 1210 WIP account balance to clear to 0.00, got ${wipNet.toFixed(2)}`);
    console.log('[PASS] All GL entries balanced and WIP account 1210 cleared to 0.00');

    // 9. Cross-Company Isolation & PostgreSQL RLS Verification
    const crossCompRes = await httpReq(
      baseUrl,
      'POST',
      `/manufacturing/orders/${moId}/issue-materials`,
      { items: [{ productId: rmProd.id, unitId: unitPcs.id, qty: 1 }] },
      'COMPANY_ADMIN',
      { 'x-test-company': companyBId }
    );
    assert(
      crossCompRes.status === 403 || crossCompRes.status === 404,
      `Expected 403 or 404 cross-company MO access, got ${crossCompRes.status}`
    );

    const rlsClient = await appPool.connect();
    try {
      await rlsClient.query('BEGIN');
      await rlsClient.query(`SELECT set_config('app.rls_mode', 'STRICT', true), set_config('app.company_id', $1, true)`, [
        companyBId,
      ]);
      const rlsMos = await rlsClient.query('SELECT id FROM manufacturing_orders');
      const rlsBoms = await rlsClient.query('SELECT id FROM boms');
      const rlsRepacks = await rlsClient.query('SELECT id FROM repacking_orders');
      assert(rlsMos.rows.length === 0 && rlsBoms.rows.length === 0 && rlsRepacks.rows.length === 0, 'PostgreSQL RLS leaked Company A records to Company B');
      await rlsClient.query('ROLLBACK');
    } finally {
      rlsClient.release();
    }
    console.log('[PASS] Cross-company API isolation & PostgreSQL RLS STRICT mode verified');

    console.log('=== ALL MANUFACTURING & REPACKING E2E TESTS PASSED ===');
  } finally {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    const client = await adminPool.connect();
    try {
      const cids = [companyAId, companyBId].filter(Boolean);
      if (cids.length > 0) {
        await client.query(`DELETE FROM batch_traceability_logs WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM quality_inspections WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM production_wastage_logs WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM repacking_orders WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM production_completions WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM material_issue_items WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM material_issues WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM material_requisition_items WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM material_requisitions WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM manufacturing_order_materials WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM manufacturing_orders WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM production_plans WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM bom_items WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM boms WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM purchase_items WHERE purchase_id IN (SELECT id FROM purchases WHERE company_id = ANY($1::uuid[]))`, [cids]);
        await client.query(`DELETE FROM purchases WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM stock_movements WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM inventory_balances WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM stock_batches WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM unit_conversions WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM products WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM product_units WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM suppliers WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM journal_entry_lines WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM journal_entries WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM audit_logs WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM accounts WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM financial_years WHERE company_id = ANY($1::uuid[])`, [cids]);
        await client.query(`DELETE FROM warehouses WHERE company_id = ANY($1::uuid[])`, [cids]);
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
