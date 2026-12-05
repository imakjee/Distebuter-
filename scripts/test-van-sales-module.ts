import * as dotenv from 'dotenv';
dotenv.config();

import express from 'express';
import http from 'http';
import crypto from 'crypto';
import pg from 'pg';
import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import { db } from '../src/db/index.ts';
import {
  accounts,
  auditLogs,
  branches,
  companies,
  customers,
  deliveryChallans,
  employees,
  expenses,
  inventoryBalances,
  journalEntries,
  journalEntryLines,
  permissions,
  productUnits,
  products,
  receipts,
  returnItems,
  returns,
  rolePermissions,
  roles,
  salesInvoiceItems,
  salesInvoices,
  salesOrderItems,
  salesOrders,
  salesmen,
  stockBatches,
  stockMovements,
  taxRecords,
  unitConversions,
  users,
  vanDailyRuns,
  vanExpenses,
  vanLoadingItems,
  vehicles,
  warehouseTransferItems,
  warehouseTransfers,
  warehouses,
} from '../src/db/schema.ts';
import { syncModulePermissions } from '../src/db/seed.ts';
import { AuthRequest, TenantContext } from '../src/middleware/auth.ts';
import vanSalesRoutes from '../src/server/routes/van-sales.routes.ts';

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

async function httpJson(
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
  console.log('=== STARTING ENTERPRISE VAN SALES END-TO-END TEST SUITE ===');

  // Ensure new van_sales permissions are synced in Cloud SQL
  await syncModulePermissions();

  // Verify RBAC permission matrix in DB
  const permRows = await db.select().from(permissions).where(eq(permissions.moduleKey, 'van_sales'));
  assert(permRows.length >= 7, `Expected >= 7 van_sales permissions, found ${permRows.length}`);

  const roleRows = await db.select().from(roles);
  const roleByCode = new Map(roleRows.map((r) => [r.code, r]));
  const rpRows = await db.select().from(rolePermissions);

  const rolePermMap = new Map<string, Set<string>>();
  const permById = new Map(permRows.map((p) => [p.id, `${p.moduleKey}:${p.actionKey}`]));
  for (const rp of rpRows) {
    const key = permById.get(rp.permissionId);
    if (!key) continue;
    if (!rolePermMap.has(rp.roleId)) rolePermMap.set(rp.roleId, new Set());
    rolePermMap.get(rp.roleId)!.add(key);
  }

  const all13Roles = [
    'SUPER_ADMIN',
    'GROUP_ADMIN',
    'COMPANY_ADMIN',
    'GENERAL_MANAGER',
    'REGIONAL_MANAGER',
    'BRANCH_MANAGER',
    'WAREHOUSE_MANAGER',
    'SALES_MANAGER',
    'PURCHASE_MANAGER',
    'ACCOUNTANT',
    'SALESMAN',
    'DISTRIBUTOR',
    'CUSTOMER',
  ];
  const expectedVanViewRoles = new Set([
    'SUPER_ADMIN',
    'GROUP_ADMIN',
    'COMPANY_ADMIN',
    'GENERAL_MANAGER',
    'REGIONAL_MANAGER',
    'BRANCH_MANAGER',
    'WAREHOUSE_MANAGER',
    'SALES_MANAGER',
    'ACCOUNTANT',
    'SALESMAN',
  ]);
  for (const code of all13Roles) {
    const r = roleByCode.get(code);
    assert(r, `Role ${code} missing`);
    const perms = rolePermMap.get(r.id) || new Set();
    if (expectedVanViewRoles.has(code)) {
      assert(perms.has('van_sales:view'), `${code} missing van_sales:view`);
    } else {
      assert(!perms.has('van_sales:view'), `${code} must NOT have van_sales:view`);
    }
  }
  assert(!(rolePermMap.get(roleByCode.get('SALESMAN')!.id)?.has('van_sales:approve')), 'SALESMAN must NOT have van_sales:approve');
  assert(!(rolePermMap.get(roleByCode.get('ACCOUNTANT')!.id)?.has('van_sales:create')), 'ACCOUNTANT must NOT have van_sales:create');
  console.log('[PASS] RBAC van_sales permissions verified across all 13 ERP roles');

  // Load baseline company, branch, user, employee, salesman, base unit
  const [comp] = await db.select().from(companies).where(eq(companies.code, 'CRESCENT-FMCG')).limit(1);
  assert(comp, 'CRESCENT-FMCG seed company missing');
  const [branch] = await db.select().from(branches).where(eq(branches.companyId, comp.id)).limit(1);
  assert(branch, 'Branch missing');
  const [user] = await db.select().from(users).limit(1);
  assert(user, 'User missing');
  const [emp] = await db.select().from(employees).where(eq(employees.companyId, comp.id)).limit(1);
  assert(emp, 'Employee missing');
  const [sm] = await db.select().from(salesmen).where(eq(salesmen.companyId, comp.id)).limit(1);
  assert(sm, 'Salesman missing');
  const [unitPcs] = await db.select().from(productUnits).where(and(eq(productUnits.companyId, comp.id), eq(productUnits.isBaseUnit, true))).limit(1);
  assert(unitPcs, 'Base unit missing');
  const [expenseAcc] = await db.select().from(accounts).where(and(eq(accounts.companyId, comp.id), eq(accounts.accountType, 'EXPENSE'), eq(accounts.isPostable, true))).limit(1);
  assert(expenseAcc, 'Expense account missing');

  // Track temporary fixtures created during test for deterministic cleanup
  const suffix = Date.now().toString().slice(-6);
  let testMainWhId: string | null = null;
  let testCartonUnitId: string | null = null;
  let testProductId: string | null = null;
  let testExpiredProductId: string | null = null;
  let testCustomerId: string | null = null;
  let testCustomer2Id: string | null = null;
  let siblingBranchId: string | null = null;
  let siblingWhId: string | null = null;
  let siblingCustId: string | null = null;
  let alienCompanyId: string | null = null;
  let alienBranchId: string | null = null;
  let alienWhId: string | null = null;
  let alienCustId: string | null = null;
  let createdVehicleId: string | null = null;
  let createdVanWhId: string | null = null;
  const createdRunIds: string[] = [];
  const createdBatchIds: string[] = [];
  let server: http.Server | null = null;

  try {
    // Seed isolated test main warehouse, products (normal + expired-only), batches, and customer inside comp
    const [mainWh] = await db
      .insert(warehouses)
      .values({
        companyId: comp.id,
        branchId: branch.id,
        name: `Test Van Source WH ${suffix}`,
        code: `WH-VTST-${suffix}`,
        warehouseType: 'MAIN',
        address: 'Test Industrial Plot',
      })
      .returning();
    testMainWhId = mainWh.id;

    const [prod] = await db
      .insert(products)
      .values({
        companyId: comp.id,
        baseUnitId: unitPcs.id,
        sku: `VTST-SKU-${suffix}`,
        name: `Van Test Biscuit Pack ${suffix}`,
        purchasePrice: '100.0000',
        tradePrice: '120.0000',
        distributorPrice: '115.0000',
        wholesalePrice: '125.0000',
        retailPrice: '140.0000',
        mrp: '150.0000',
        minSellingPrice: '110.0000',
        gstRate: '18.00',
        createdBy: user.id,
      })
      .returning();
    testProductId = prod.id;

    const [expProd] = await db
      .insert(products)
      .values({
        companyId: comp.id,
        baseUnitId: unitPcs.id,
        sku: `VTST-EXP-${suffix}`,
        name: `Van Expired Test SKU ${suffix}`,
        purchasePrice: '50.0000',
        tradePrice: '60.0000',
        distributorPrice: '58.0000',
        wholesalePrice: '62.0000',
        retailPrice: '70.0000',
        mrp: '75.0000',
        minSellingPrice: '55.0000',
        gstRate: '18.00',
        createdBy: user.id,
      })
      .returning();
    testExpiredProductId = expProd.id;

    const [cust] = await db
      .insert(customers)
      .values({
        companyId: comp.id,
        branchId: branch.id,
        code: `VRET-${suffix}`,
        shopName: `Test Van Kiryana ${suffix}`,
        ownerName: 'Test Owner',
        phone: '+923001112233',
        city: 'Lahore',
        address: 'Test Market, Lahore',
        creditLimit: '10000.00',
        currentBalance: '0.00',
      })
      .returning();
    testCustomerId = cust.id;

    const [cust2] = await db
      .insert(customers)
      .values({
        companyId: comp.id,
        branchId: branch.id,
        code: `VRET2-${suffix}`,
        shopName: `Test Van Mart 2 ${suffix}`,
        ownerName: 'Test Owner 2',
        phone: '+923001112244',
        city: 'Lahore',
        address: 'Second Test Market, Lahore',
        creditLimit: '10000.00',
        currentBalance: '0.00',
      })
      .returning();
    testCustomer2Id = cust2.id;

    // Unit conversion fixture (1 Test Carton = 12 Base Pcs)
    const [cartonUnit] = await db
      .insert(productUnits)
      .values({
        companyId: comp.id,
        name: `Test Carton ${suffix}`,
        shortCode: `CTNT-${suffix}`,
        isBaseUnit: false,
      })
      .returning();
    testCartonUnitId = cartonUnit.id;
    await db.insert(unitConversions).values({
      companyId: comp.id,
      productId: prod.id,
      fromUnitId: cartonUnit.id,
      toUnitId: unitPcs.id,
      conversionFactor: '12.000000',
    });

    // Sibling branch in same company + alien company fixtures for isolation tests
    const [sibBr] = await db
      .insert(branches)
      .values({
        companyId: comp.id,
        name: `Sibling Test Branch ${suffix}`,
        code: `SIBBR-${suffix}`,
        branchType: 'BRANCH',
        province: 'Sindh',
        city: 'Karachi',
      })
      .returning();
    siblingBranchId = sibBr.id;

    const [sibWh] = await db
      .insert(warehouses)
      .values({
        companyId: comp.id,
        branchId: sibBr.id,
        name: `Sibling WH ${suffix}`,
        code: `SIBWH-${suffix}`,
        warehouseType: 'MAIN',
      })
      .returning();
    siblingWhId = sibWh.id;

    const [sibCust] = await db
      .insert(customers)
      .values({
        companyId: comp.id,
        branchId: sibBr.id,
        code: `SIBCUST-${suffix}`,
        shopName: `Sibling Branch Shop ${suffix}`,
        ownerName: 'Sibling Owner',
        phone: '+923009998877',
        city: 'Karachi',
        address: 'Clifton, Karachi',
      })
      .returning();
    siblingCustId = sibCust.id;

    const [alComp] = await db
      .insert(companies)
      .values({
        organizationId: comp.organizationId,
        name: `Alien Isolation Co ${suffix}`,
        legalName: `Alien Isolation Pvt Ltd ${suffix}`,
        code: `ALCO-${suffix}`,
      })
      .returning();
    alienCompanyId = alComp.id;

    const [alBr] = await db
      .insert(branches)
      .values({
        companyId: alComp.id,
        name: `Alien Branch ${suffix}`,
        code: `ALBR-${suffix}`,
        branchType: 'BRANCH',
        province: 'Punjab',
        city: 'Multan',
      })
      .returning();
    alienBranchId = alBr.id;

    const [alWh] = await db
      .insert(warehouses)
      .values({
        companyId: alComp.id,
        branchId: alBr.id,
        name: `Alien WH ${suffix}`,
        code: `ALWH-${suffix}`,
        warehouseType: 'MAIN',
      })
      .returning();
    alienWhId = alWh.id;

    const [alCust] = await db
      .insert(customers)
      .values({
        companyId: alComp.id,
        branchId: alBr.id,
        code: `ALCUST-${suffix}`,
        shopName: `Alien Shop ${suffix}`,
        ownerName: 'Alien Owner',
        phone: '+923007776655',
        city: 'Multan',
        address: 'Multan Cantt',
      })
      .returning();
    alienCustId = alCust.id;

    const [goodBatch] = await db
      .insert(stockBatches)
      .values({
        companyId: comp.id,
        warehouseId: mainWh.id,
        productId: prod.id,
        batchNumber: `VT-GOOD-${suffix}`,
        expiryDate: '2028-12-31',
        unitCost: '100.0000',
      })
      .returning();
    createdBatchIds.push(goodBatch.id);

    const [expiredBatch] = await db
      .insert(stockBatches)
      .values({
        companyId: comp.id,
        warehouseId: mainWh.id,
        productId: expProd.id,
        batchNumber: `VT-EXP-${suffix}`,
        expiryDate: '2020-01-01',
        unitCost: '50.0000',
      })
      .returning();
    createdBatchIds.push(expiredBatch.id);

    await db.insert(inventoryBalances).values([
      {
        companyId: comp.id,
        warehouseId: mainWh.id,
        productId: prod.id,
        batchId: goodBatch.id,
        availableQty: '100.000',
        weightedAvgCost: '100.0000',
      },
      {
        companyId: comp.id,
        warehouseId: mainWh.id,
        productId: expProd.id,
        batchId: expiredBatch.id,
        availableQty: '50.000',
        weightedAvgCost: '50.0000',
      },
    ]);

    // Mount real Express vanSalesRoutes with role-aware TenantContext injector
    const app = express();
    app.use(express.json());
    app.use((req: AuthRequest, _res, next) => {
      const requestedRole = (req.headers['x-test-role'] as string) || 'SUPER_ADMIN';
      const roleObj = roleByCode.get(requestedRole) || roleByCode.get('SUPER_ADMIN')!;
      const perms = rolePermMap.get(roleObj.id) || new Set<string>();
      const tenant: TenantContext = {
        userId: user.id,
        uid: user.uid,
        email: user.email,
        fullName: user.fullName,
        isSuperAdmin: requestedRole === 'SUPER_ADMIN',
        roleCode: requestedRole,
        roleName: roleObj.name,
        hierarchyLevel: roleObj.hierarchyLevel,
        companyId: comp.id,
        companyName: comp.name,
        branchId: branch.id,
        distributorId: requestedRole === 'DISTRIBUTOR' ? '00000000-0000-0000-0000-000000000099' : null,
        permissions: new Set([
          ...perms,
          ...Array.from(rolePermMap.get(roleByCode.get('SUPER_ADMIN')!.id) || []).filter(() => requestedRole === 'SUPER_ADMIN'),
        ]),
      };
      req.tenant = tenant;
      next();
    });
    app.use('/api/v1', vanSalesRoutes);

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server!.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;

    // 0. Runtime HTTP RBAC test across excluded and restricted roles
    for (const deniedRole of ['PURCHASE_MANAGER', 'DISTRIBUTOR', 'CUSTOMER']) {
      const r = await httpJson(baseUrl, 'GET', '/van-sales/overview', undefined, deniedRole);
      assert(r.status === 403, `Expected 403 on GET /van-sales/overview for ${deniedRole}, got ${r.status}`);
    }
    const accView = await httpJson(baseUrl, 'GET', '/van-sales/overview', undefined, 'ACCOUNTANT');
    assert(accView.status === 200, `Expected 200 on overview for ACCOUNTANT, got ${accView.status}`);
    const accCreate = await httpJson(baseUrl, 'POST', '/van-sales/vehicles', {}, 'ACCOUNTANT');
    assert(accCreate.status === 403, `Expected 403 on vehicle create for ACCOUNTANT, got ${accCreate.status}`);
    console.log('[PASS] Express RBAC HTTP enforcement verified across restricted & excluded roles');

    // 1. Register Vehicle -> Auto-creates dedicated VAN warehouse (Business Rule 1)
    const vehRes = await httpJson(baseUrl, 'POST', '/van-sales/vehicles', {
      branchId: branch.id,
      vehicleCode: `VAN-T-${suffix}`,
      registrationNo: `LEA-99-${suffix}`,
      makeModel: 'Suzuki Mega Carry',
      vehicleType: 'DELIVERY_VAN',
      fuelType: 'PETROL',
      capacityKg: 1000,
      assignedDriverId: emp.id,
      assignedSalesmanId: sm.id,
      currentOdometerKm: 12000,
    });
    assert(vehRes.status === 201, `Vehicle create failed: ${vehRes.status} ${JSON.stringify(vehRes.json)}`);
    createdVehicleId = vehRes.json.id;
    createdVanWhId = vehRes.json.warehouseId;
    assert(createdVanWhId && createdVanWhId !== testMainWhId, 'Vehicle must have its own dedicated VAN warehouse');

    const [vanWh] = await db.select().from(warehouses).where(eq(warehouses.id, createdVanWhId));
    assert(vanWh?.warehouseType === 'VAN', `Expected warehouseType='VAN', got ${vanWh?.warehouseType}`);

    // Duplicate vehicleCode & registrationNo must return 409 Conflict
    const dupCodeRes = await httpJson(baseUrl, 'POST', '/van-sales/vehicles', {
      branchId: branch.id,
      vehicleCode: `VAN-T-${suffix}`,
      registrationNo: `LEA-NEW-${suffix}`,
      makeModel: 'Dup Test',
    });
    assert(dupCodeRes.status === 409, `Expected 409 on duplicate vehicleCode, got ${dupCodeRes.status}`);

    const dupRegRes = await httpJson(baseUrl, 'POST', '/van-sales/vehicles', {
      branchId: branch.id,
      vehicleCode: `VAN-NEW-${suffix}`,
      registrationNo: `LEA-99-${suffix}`,
      makeModel: 'Dup Reg Test',
    });
    assert(dupRegRes.status === 409, `Expected 409 on duplicate registrationNo, got ${dupRegRes.status}`);

    // Cross-company & cross-branch vehicle creation isolation
    const crossCompVeh = await httpJson(baseUrl, 'POST', '/van-sales/vehicles', {
      branchId: alBr.id,
      vehicleCode: `ALV-${suffix}`,
      registrationNo: `AL-REG-${suffix}`,
      makeModel: 'Cross Company Test',
    });
    assert(crossCompVeh.status === 404 || crossCompVeh.status === 403, `Expected 403/404 on cross-company branchId, got ${crossCompVeh.status}`);

    const crossBrVeh = await httpJson(
      baseUrl,
      'POST',
      '/van-sales/vehicles',
      {
        branchId: sibBr.id,
        vehicleCode: `SIBV-${suffix}`,
        registrationNo: `SIB-REG-${suffix}`,
        makeModel: 'Cross Branch Test',
      },
      'BRANCH_MANAGER'
    );
    assert(crossBrVeh.status === 403, `Expected 403 on sibling branch vehicle creation, got ${crossBrVeh.status}`);
    console.log(`[PASS] Rule 1 & Isolation: Registered ${vehRes.json.vehicleCode} with VAN warehouse ${vanWh.code}; verified duplicate 409 & cross-company/cross-branch guards`);

    // 2. Add Opening Van Stock (5 pcs @ Rs.100) + Expired Van Batch (10 pcs) to test Rule 6 on direct van sales
    const openRes = await httpJson(baseUrl, 'POST', `/van-sales/vehicles/${createdVehicleId}/opening-stock`, {
      productId: prod.id,
      batchNumber: `VAN-OPN-${suffix}`,
      expiryDate: '2028-06-30',
      qty: 5,
      unitCostBase: 100,
      notes: 'Test opening van stock',
    });
    assert(openRes.status === 201, `Opening stock failed: ${openRes.status} ${JSON.stringify(openRes.json)}`);

    // Seed an expired batch directly into van warehouse for expired-only SKU
    const [vanExpBatch] = await db
      .insert(stockBatches)
      .values({
        companyId: comp.id,
        warehouseId: createdVanWhId,
        productId: expProd.id,
        batchNumber: `VAN-EXP-${suffix}`,
        expiryDate: '2021-05-01',
        unitCost: '50.0000',
      })
      .returning();
    createdBatchIds.push(vanExpBatch.id);
    await db.insert(inventoryBalances).values({
      companyId: comp.id,
      warehouseId: createdVanWhId,
      productId: expProd.id,
      batchId: vanExpBatch.id,
      availableQty: '10.000',
      weightedAvgCost: '50.0000',
    });
    console.log('[PASS] Opening stock recorded exclusively in VAN warehouse');

    // 3. Rule 6: Attempt loading EXPIRED batch from main warehouse -> MUST BE REJECTED
    const expLoadRes = await httpJson(baseUrl, 'POST', '/van-sales/runs', {
      vehicleId: createdVehicleId,
      sourceWarehouseId: mainWh.id,
      runDate: '2026-12-02',
      openingOdometer: 12000,
      items: [{ productId: expProd.id, unitId: unitPcs.id, qty: 5 }],
    });
    assert(expLoadRes.status >= 400, `Expected expired batch loading rejection, got ${expLoadRes.status}`);
    console.log(`[PASS] Rule 6 (Loading): Expired batch rejected (${expLoadRes.status}: ${expLoadRes.json?.error})`);

    // 4. Rule 2: Create Loading Sheet with idempotencyKey & Transfer 30 pcs from Main WH -> Van WH
    const runIdemKey = `run-idem-${suffix}`;
    const runRes = await httpJson(baseUrl, 'POST', '/van-sales/runs', {
      vehicleId: createdVehicleId,
      sourceWarehouseId: mainWh.id,
      runDate: '2026-12-02',
      openingOdometer: 12000,
      autoDispatch: false,
      idempotencyKey: runIdemKey,
      items: [{ productId: prod.id, unitId: unitPcs.id, qty: 30 }],
    });
    assert(runRes.status === 201, `Create run failed: ${runRes.status} ${JSON.stringify(runRes.json)}`);
    const runId = runRes.json.id;
    createdRunIds.push(runId);

    // Replay same run idempotencyKey -> deduplicated without double transfer
    const runReplay = await httpJson(baseUrl, 'POST', '/van-sales/runs', {
      vehicleId: createdVehicleId,
      sourceWarehouseId: mainWh.id,
      runDate: '2026-12-02',
      openingOdometer: 12000,
      autoDispatch: false,
      idempotencyKey: runIdemKey,
      items: [{ productId: prod.id, unitId: unitPcs.id, qty: 30 }],
    });
    assert(runReplay.status === 200 && runReplay.json.id === runId, `Run idempotency replay failed: ${JSON.stringify(runReplay)}`);
    const runRowsForVeh = await db.select().from(vanDailyRuns).where(eq(vanDailyRuns.vehicleId, createdVehicleId!));
    assert(runRowsForVeh.length === 1, `Expected 1 run for vehicle after idempotency replay, got ${runRowsForVeh.length}`);

    // Cross-company and cross-branch sourceWarehouse rejection on load
    const alienLoad = await httpJson(baseUrl, 'POST', `/van-sales/runs/${runId}/load`, {
      sourceWarehouseId: alWh.id,
      items: [{ productId: prod.id, unitId: unitPcs.id, qty: 1 }],
    });
    assert(alienLoad.status === 404 || alienLoad.status === 403, `Expected 403/404 for alien warehouse load, got ${alienLoad.status}`);

    const sibLoad = await httpJson(
      baseUrl,
      'POST',
      `/van-sales/runs/${runId}/load`,
      {
        sourceWarehouseId: sibWh.id,
        items: [{ productId: prod.id, unitId: unitPcs.id, qty: 1 }],
      },
      'BRANCH_MANAGER'
    );
    assert(sibLoad.status === 403, `Expected 403 for sibling branch warehouse load, got ${sibLoad.status}`);

    // Load additional 20 pcs via /load endpoint (total on van = 5 opening + 30 + 20 = 55; main = 100 - 50 = 50)
    const addLoadRes = await httpJson(baseUrl, 'POST', `/van-sales/runs/${runId}/load`, {
      sourceWarehouseId: mainWh.id,
      items: [{ productId: prod.id, unitId: unitPcs.id, qty: 20 }],
    });
    assert(addLoadRes.status === 200, `Additional load failed: ${addLoadRes.status} ${JSON.stringify(addLoadRes.json)}`);

    const [mainBalAfterLoad] = await db
      .select()
      .from(inventoryBalances)
      .where(and(eq(inventoryBalances.warehouseId, mainWh.id), eq(inventoryBalances.productId, prod.id)));
    assert(Number(mainBalAfterLoad.availableQty) === 50, `Expected Main WH qty 50, got ${mainBalAfterLoad.availableQty}`);

    const vanStockRes = await httpJson(baseUrl, 'GET', `/van-sales/vehicles/${createdVehicleId}/stock`);
    assert(vanStockRes.status === 200, 'Get van stock failed');
    const vanGoodQty = vanStockRes.json.balances
      .filter((b: any) => b.productId === prod.id)
      .reduce((s: number, b: any) => s + Number(b.availableQty), 0);
    assert(vanGoodQty === 55, `Expected Van WH qty 55, got ${vanGoodQty}`);

    const dispatchRes = await httpJson(baseUrl, 'POST', `/van-sales/runs/${runId}/dispatch`, { notes: 'Departed Lahore Hub' });
    assert(dispatchRes.status === 200 && dispatchRes.json.status === 'DISPATCHED', 'Dispatch failed');
    console.log('[PASS] Rule 2 & Idempotency: WH -> Van loading (Main 100->50, Van 5->55), run idempotency replay, cross-tenant load guards verified');

    // 5. Rule 6 (Sale): Attempt selling EXPIRED SKU from van -> MUST BE REJECTED
    const expSaleRes = await httpJson(baseUrl, 'POST', `/van-sales/runs/${runId}/sales`, {
      mode: 'DIRECT_INVOICE',
      customerId: cust.id,
      saleType: 'CASH',
      items: [{ productId: expProd.id, unitId: unitPcs.id, qty: 1, unitPrice: 70, gstRate: 18 }],
    });
    assert(expSaleRes.status >= 400, `Expected expired batch sale rejection, got ${expSaleRes.status}`);
    console.log(`[PASS] Rule 6 (Sale): Selling expired van batch rejected (${expSaleRes.status}: ${expSaleRes.json?.error})`);

    // 6. Negative Stock Prevention & Customer Branch/Min-Price Guards
    const negSaleRes = await httpJson(baseUrl, 'POST', `/van-sales/runs/${runId}/sales`, {
      mode: 'DIRECT_INVOICE',
      customerId: cust.id,
      saleType: 'CASH',
      items: [{ productId: prod.id, unitId: unitPcs.id, qty: 100, unitPrice: 120, gstRate: 18 }],
    });
    assert(negSaleRes.status >= 400, `Expected oversell rejection, got ${negSaleRes.status}`);

    const sibCustSale = await httpJson(
      baseUrl,
      'POST',
      `/van-sales/runs/${runId}/sales`,
      {
        mode: 'DIRECT_INVOICE',
        customerId: sibCust.id,
        saleType: 'CASH',
        items: [{ productId: prod.id, unitId: unitPcs.id, qty: 1, unitPrice: 120, gstRate: 18 }],
      },
      'SALESMAN'
    );
    assert(sibCustSale.status === 403, `Expected 403 on cross-branch customer sale, got ${sibCustSale.status}`);

    const lowPriceOrder = await httpJson(baseUrl, 'POST', `/van-sales/runs/${runId}/sales`, {
      mode: 'BOOK_ORDER',
      customerId: cust.id,
      saleType: 'CREDIT',
      applyAutoSchemes: false,
      items: [{ productId: prod.id, unitId: unitPcs.id, qty: 1, unitPrice: 80, gstRate: 18 }],
    });
    assert(lowPriceOrder.status === 400, `Expected 400 on BOOK_ORDER below minSellingPrice, got ${lowPriceOrder.status}`);
    console.log('[PASS] Negative stock, sibling-branch customer isolation (403), and BOOK_ORDER minSellingPrice guard (400) verified');

    // 7. Rule 3: Direct Cash Sale (10 pcs @ Rs. 120 + 18% GST = Rs. 1,416.00) + Idempotency Replay
    const saleIdemKey = `sale-idem-${suffix}`;
    const cashSaleRes = await httpJson(baseUrl, 'POST', `/van-sales/runs/${runId}/sales`, {
      mode: 'DIRECT_INVOICE',
      customerId: cust.id,
      saleType: 'CASH',
      applyAutoSchemes: false,
      idempotencyKey: saleIdemKey,
      items: [{ productId: prod.id, unitId: unitPcs.id, qty: 10, unitPrice: 120, gstRate: 18 }],
    });
    assert(cashSaleRes.status === 201, `Cash sale failed: ${cashSaleRes.status} ${JSON.stringify(cashSaleRes.json)}`);
    assert(Number(cashSaleRes.json.invoice.netTotal) === 1416, `Expected cash invoice netTotal 1416, got ${cashSaleRes.json.invoice.netTotal}`);

    const saleReplay = await httpJson(baseUrl, 'POST', `/van-sales/runs/${runId}/sales`, {
      mode: 'DIRECT_INVOICE',
      customerId: cust.id,
      saleType: 'CASH',
      applyAutoSchemes: false,
      idempotencyKey: saleIdemKey,
      items: [{ productId: prod.id, unitId: unitPcs.id, qty: 10, unitPrice: 120, gstRate: 18 }],
    });
    assert(saleReplay.status === 200 && saleReplay.json.deduplicated === true, `Sale idempotency replay failed: ${JSON.stringify(saleReplay)}`);

    // 7b. Unit conversion sale: 1 Carton (12 pcs) @ Rs. 1440 + 18% GST = Rs. 1,699.20 WALK-IN CASH
    const ctnSaleRes = await httpJson(baseUrl, 'POST', `/van-sales/runs/${runId}/sales`, {
      mode: 'DIRECT_INVOICE',
      customerId: null,
      saleType: 'CASH',
      applyAutoSchemes: false,
      items: [{ productId: prod.id, unitId: cartonUnit.id, qty: 1, unitPrice: 1440, gstRate: 18 }],
    });
    assert(ctnSaleRes.status === 201, `Carton unit conversion sale failed: ${ctnSaleRes.status} ${JSON.stringify(ctnSaleRes.json)}`);
    assert(Number(ctnSaleRes.json.invoice.netTotal) === 1699.2, `Expected carton sale netTotal 1699.20, got ${ctnSaleRes.json.invoice.netTotal}`);

    // 8. Customer Order Booking (5 pcs @ Rs. 120 + 18% GST = Rs. 708.00 CREDIT) -> Concurrent Order->Invoice race test
    const bookOrderRes = await httpJson(baseUrl, 'POST', `/van-sales/runs/${runId}/sales`, {
      mode: 'BOOK_ORDER',
      customerId: cust.id,
      saleType: 'CREDIT',
      applyAutoSchemes: false,
      items: [{ productId: prod.id, unitId: unitPcs.id, qty: 5, unitPrice: 120, gstRate: 18 }],
    });
    assert(bookOrderRes.status === 201 && bookOrderRes.json.order?.id, `Book order failed: ${JSON.stringify(bookOrderRes.json)}`);
    const orderId = bookOrderRes.json.order.id;

    const [conv1, conv2] = await Promise.all([
      httpJson(baseUrl, 'POST', `/van-sales/runs/${runId}/orders/${orderId}/invoice`, {}),
      httpJson(baseUrl, 'POST', `/van-sales/runs/${runId}/orders/${orderId}/invoice`, {}),
    ]);
    const convStatuses = [conv1.status, conv2.status].sort((a, b) => a - b);
    assert(convStatuses[0] === 201 && convStatuses[1] === 409, `Expected [201, 409] on concurrent order->invoice, got ${JSON.stringify(convStatuses)}`);
    const convSuccess = conv1.status === 201 ? conv1 : conv2;
    const creditInvId = convSuccess.json?.invoice?.id || convSuccess.json?.id;
    assert(creditInvId, 'Credit invoice ID missing');

    const [custAfterCredit] = await db.select().from(customers).where(eq(customers.id, cust.id));
    assert(Number(custAfterCredit.currentBalance) === 708, `Expected customer AR 708, got ${custAfterCredit.currentBalance}`);

    // Remaining good stock on van should be 55 - 10 - 12 (1 CTN) - 5 = 28 pcs
    const vanStockAfterSales = await httpJson(baseUrl, 'GET', `/van-sales/vehicles/${createdVehicleId}/stock`);
    const remAfterSales = vanStockAfterSales.json.balances
      .filter((b: any) => b.productId === prod.id)
      .reduce((s: number, b: any) => s + Number(b.availableQty), 0);
    assert(remAfterSales === 28, `Expected 28 pcs left on van, got ${remAfterSales}`);
    console.log('[PASS] Rule 3, Unit Conversion & Concurrency: Cash Pcs + Carton (12 pcs) + Concurrent Order->Invoice ([201,409]) left 28 pcs on van');

    // 9. Sales Returns & Damaged Stock:
    // 9a. Cross-customer invoice reference on return must be rejected (400)
    const mismatchRet = await httpJson(baseUrl, 'POST', `/van-sales/runs/${runId}/returns`, {
      actionType: 'CUSTOMER_RETURN',
      customerId: cust2.id,
      salesInvoiceId: creditInvId,
      productId: prod.id,
      qtyBaseUnits: 1,
      unitAmount: 100,
      disposition: 'RESTOCK_AVAILABLE',
    });
    assert(mismatchRet.status === 400, `Expected 400 on customer/invoice mismatch return, got ${mismatchRet.status}`);

    // 9b. Customer Credit Return (2 pcs @ Rs.100 restocked -> van available becomes 30)
    const custRetRes = await httpJson(baseUrl, 'POST', `/van-sales/runs/${runId}/returns`, {
      actionType: 'CUSTOMER_RETURN',
      customerId: cust.id,
      salesInvoiceId: creditInvId,
      productId: prod.id,
      qtyBaseUnits: 2,
      unitAmount: 100,
      disposition: 'RESTOCK_AVAILABLE',
      reason: 'Customer shelf overstock return',
    });
    assert(custRetRes.status === 201, `Customer return failed: ${custRetRes.status} ${JSON.stringify(custRetRes.json)}`);

    // 9c. Walk-in Cash Return (1 pc @ Rs.120 restocked -> van available becomes 31, vanCashRefunds = 120)
    const walkinRetRes = await httpJson(baseUrl, 'POST', `/van-sales/runs/${runId}/returns`, {
      actionType: 'CUSTOMER_RETURN',
      customerId: null,
      productId: prod.id,
      qtyBaseUnits: 1,
      unitAmount: 120,
      disposition: 'RESTOCK_AVAILABLE',
      reason: 'Walk-in cash customer bottle exchange refund',
    });
    assert(walkinRetRes.status === 201, `Walk-in return failed: ${walkinRetRes.status} ${JSON.stringify(walkinRetRes.json)}`);

    // 9d. Damaged Stock (1 pc moved to damaged -> van available becomes 30)
    const dmgRes = await httpJson(baseUrl, 'POST', `/van-sales/runs/${runId}/returns`, {
      actionType: 'MARK_DAMAGED',
      productId: prod.id,
      qtyBaseUnits: 1,
      disposition: 'QUARANTINE_DAMAGED',
      reason: 'Transit carton crushed',
    });
    assert(dmgRes.status === 201, `Mark damaged failed: ${dmgRes.status} ${JSON.stringify(dmgRes.json)}`);
    console.log('[PASS] Customer Return (+2 AR), Walk-in Cash Return (+1, Rs.120 cash refund), Damaged (-1), & invoice-customer mismatch guard (400) verified');

    // 10. Rule 4: Submit Unsold Stock Return (30 pcs) -> Verify PENDING_APPROVAL blocks reconciliation & concurrent approve is guarded
    const submitUnsoldRes = await httpJson(baseUrl, 'POST', `/van-sales/runs/${runId}/return-unsold`, {
      items: [{ productId: prod.id, returnQtyBase: 30, physicalClosingQtyBase: 30 }],
      notes: 'End of route unsold stock check-in',
    });
    assert(submitUnsoldRes.status === 200, `Submit unsold return failed: ${submitUnsoldRes.status} ${JSON.stringify(submitUnsoldRes.json)}`);

    // Attempt reconcile BEFORE approval -> MUST BE 409
    const prematureRec = await httpJson(baseUrl, 'POST', `/van-sales/runs/${runId}/reconcile`, {
      actualCashSubmitted: 0,
    });
    assert(prematureRec.status === 409, `Expected 409 before unsold return approval, got ${prematureRec.status}`);

    // Attempt approve as SALESMAN -> MUST BE 403
    const smApprove = await httpJson(baseUrl, 'POST', `/van-sales/runs/${runId}/approve-return-unsold`, { destWarehouseId: mainWh.id }, 'SALESMAN');
    assert(smApprove.status === 403, `Expected 403 for SALESMAN approval attempt, got ${smApprove.status}`);

    // Approve as WAREHOUSE_MANAGER -> transfers 30 pcs back to mainWh (50 + 30 = 80) and Van good available becomes 0
    const whApprove = await httpJson(
      baseUrl,
      'POST',
      `/van-sales/runs/${runId}/approve-return-unsold`,
      { destWarehouseId: mainWh.id, notes: 'Verified physically at main dock' },
      'WAREHOUSE_MANAGER'
    );
    assert(whApprove.status === 200, `Warehouse manager approval failed: ${whApprove.status} ${JSON.stringify(whApprove.json)}`);

    // Second approval attempt -> MUST BE 409
    const dupApprove = await httpJson(
      baseUrl,
      'POST',
      `/van-sales/runs/${runId}/approve-return-unsold`,
      { destWarehouseId: mainWh.id },
      'WAREHOUSE_MANAGER'
    );
    assert(dupApprove.status === 409, `Expected 409 on duplicate unsold return approval, got ${dupApprove.status}`);

    const mainBalsAfterRet = await db
      .select()
      .from(inventoryBalances)
      .where(and(eq(inventoryBalances.warehouseId, mainWh.id), eq(inventoryBalances.productId, prod.id)));
    const mainTotalAfterRet = mainBalsAfterRet.reduce((s, b) => s + Number(b.availableQty), 0);
    assert(mainTotalAfterRet === 80, `Expected Main WH 80 pcs after approved unsold return, got ${mainTotalAfterRet}`);
    console.log('[PASS] Rule 4: Unsold return blocked premature reconcile (409), blocked SALESMAN (403), transferred 30 pcs back (Main WH=80), & blocked duplicate approve (409)');

    // 11. Cash Collection (Rs. 300) + Idempotency + Invalid Account Type Guard + Fuel Expense (Rs. 250 from VAN_CASH)
    const badAccCol = await httpJson(baseUrl, 'POST', `/van-sales/runs/${runId}/collections`, {
      customerId: cust.id,
      salesInvoiceId: creditInvId,
      accountId: expenseAcc.id,
      paymentMethod: 'CASH',
      amount: 100,
    });
    assert(badAccCol.status === 400, `Expected 400 for non-ASSET deposit account, got ${badAccCol.status}`);

    const colIdemKey = `col-idem-${suffix}`;
    const colRes = await httpJson(baseUrl, 'POST', `/van-sales/runs/${runId}/collections`, {
      customerId: cust.id,
      salesInvoiceId: creditInvId,
      paymentMethod: 'CASH',
      amount: 300,
      referenceNo: `COL-${suffix}`,
      idempotencyKey: colIdemKey,
    });
    assert(colRes.status === 201, `Collection failed: ${colRes.status} ${JSON.stringify(colRes.json)}`);

    const colReplay = await httpJson(baseUrl, 'POST', `/van-sales/runs/${runId}/collections`, {
      customerId: cust.id,
      salesInvoiceId: creditInvId,
      paymentMethod: 'CASH',
      amount: 300,
      referenceNo: `COL-${suffix}`,
      idempotencyKey: colIdemKey,
    });
    assert(colReplay.status === 200 && colReplay.json.id === colRes.json.id, `Collection idempotency replay failed: ${JSON.stringify(colReplay)}`);
    const recRowsForRun = await db.select().from(receipts).where(eq(receipts.vanRunId, runId));
    assert(recRowsForRun.length === 1, `Expected 1 receipt after idempotency replay, got ${recRowsForRun.length}`);

    const expRes = await httpJson(baseUrl, 'POST', `/van-sales/runs/${runId}/expenses`, {
      expenseCategory: 'FUEL',
      paidFromType: 'VAN_CASH',
      amount: 250,
      fuelLiters: 1.0,
      odometerKm: 12085,
      vendorName: 'PSO Gulberg Station',
      description: 'Petrol refill during route',
    });
    assert(expRes.status === 201, `Fuel expense failed: ${expRes.status} ${JSON.stringify(expRes.json)}`);

    // Expected Net Cash = Cash Sales (1416 + 1699.20 = 3115.20) + Cash Collections (300) - Van Cash Expenses (250) - Walk-in Cash Refunds (120) = 3045.20
    const runDetailBeforeRec = await httpJson(baseUrl, 'GET', `/van-sales/runs/${runId}`);
    assert(Number(runDetailBeforeRec.json.cashSummary?.vanCashRefunds) === 120, `Expected vanCashRefunds 120, got ${runDetailBeforeRec.json.cashSummary?.vanCashRefunds}`);
    assert(Math.abs(Number(runDetailBeforeRec.json.run.expectedNetCash) - 3045.2) < 0.01, `Expected net cash 3045.20, got ${runDetailBeforeRec.json.run.expectedNetCash}`);

    // Concurrent reconciliation race check -> exactly 1 succeeds (200) and 1 gets 409
    const [rec1, rec2] = await Promise.all([
      httpJson(baseUrl, 'POST', `/van-sales/runs/${runId}/reconcile`, {
        actualCashSubmitted: 2995.2,
        closingOdometer: 12085,
        notes: 'Rs. 50 shortage recorded for driver settlement',
      }),
      httpJson(baseUrl, 'POST', `/van-sales/runs/${runId}/reconcile`, {
        actualCashSubmitted: 2995.2,
        closingOdometer: 12085,
        notes: 'Duplicate concurrent reconcile attempt',
      }),
    ]);
    const recStatuses = [rec1.status, rec2.status].sort((a, b) => a - b);
    assert(recStatuses[0] === 200 && recStatuses[1] === 409, `Expected [200, 409] on concurrent reconcile, got ${JSON.stringify(recStatuses)}`);
    const recOk = rec1.status === 200 ? rec1 : rec2;
    assert(recOk.json.status === 'RECONCILED', 'Expected RECONCILED status');
    assert(Math.abs(Number(recOk.json.cashVariance) + 50) < 0.01, `Expected -50 cashVariance, got ${recOk.json.cashVariance}`);
    console.log('[PASS] Rule 5 & Concurrency: Collections idempotency, deposit account guard, Walk-in refund (-120), & concurrent reconcile ([200,409]) verified (Net=3045.20, Submitted=2995.20, Var=-50)');

    // 12. Verify Overview & Van Profitability Reports
    const ovRes = await httpJson(baseUrl, 'GET', '/van-sales/overview');
    assert(ovRes.status === 200 && Array.isArray(ovRes.json.vehicles), 'Overview failed');
    const profRes = await httpJson(baseUrl, 'GET', `/van-sales/reports/profitability?vehicleId=${createdVehicleId}`);
    assert(profRes.status === 200 && profRes.json.vehicles.length === 1, 'Profitability report failed');
    const vProf = profRes.json.vehicles[0];
    assert(Number(vProf.fuelCost) === 250 && Number(vProf.collections) === 300, `Unexpected profitability metrics: ${JSON.stringify(vProf)}`);
    console.log(`[PASS] Profitability report verified: NetSales=${vProf.netSales}, Fuel=${vProf.fuelCost}, Collections=${vProf.collections}, NetProfit=${vProf.netProfit}`);

    // 13. Rule 7 & Integrity: Global GL Balance + Zero Negative Stock + RLS Check on New Tables
    const client = await pool.connect();
    try {
      const glRes = await client.query(`SELECT COALESCE(SUM(debit - credit), 0) AS gl_diff FROM journal_entry_lines;`);
      assert(Number(glRes.rows[0].gl_diff) === 0, `GL out of balance! gl_diff = ${glRes.rows[0].gl_diff}`);

      const negRes = await client.query(`SELECT count(*) AS c FROM inventory_balances WHERE available_qty < 0 OR reserved_qty < 0;`);
      assert(Number(negRes.rows[0].c) === 0, `Negative stock detected! count=${negRes.rows[0].c}`);

      // Verify RLS blocks alien company on all 4 new tables
      await client.query('BEGIN');
      const alienCid = crypto.randomUUID();
      await client.query(`SELECT set_config('app.rls_mode', 'STRICT', true), set_config('app.company_id', '${alienCid}', true);`);
      for (const tbl of ['vehicles', 'van_daily_runs', 'van_loading_items', 'van_expenses']) {
        const r = await client.query(`SELECT count(*) AS c FROM ${tbl};`);
        assert(Number(r.rows[0].c) === 0, `RLS breach on ${tbl}: alien saw ${r.rows[0].c} rows`);
      }
      await client.query('ROLLBACK');
      console.log('[PASS] Rule 7 & Security: GL diff = 0.00, Negative Stock = 0, Strict RLS enforced on all 4 new Van Sales tables');
    } finally {
      client.release();
    }
  } finally {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }

    // Deterministic cleanup of all temporary test records so Cloud SQL DB returns to pristine seeded state
    console.log('Cleaning up temporary test records...');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const whList = [testMainWhId, createdVanWhId, siblingWhId, alienWhId].filter(Boolean) as string[];
      let invIds: string[] = [];
      let retIds: string[] = [];
      let directJeIds: string[] = [];

      if (createdRunIds.length > 0) {
        const invRows = await db.select({ id: salesInvoices.id, jeId: salesInvoices.journalEntryId }).from(salesInvoices).where(inArray(salesInvoices.vanRunId, createdRunIds));
        invIds = invRows.map((i) => i.id);
        const soRows = await db.select({ id: salesOrders.id }).from(salesOrders).where(inArray(salesOrders.vanRunId, createdRunIds));
        const soIds = soRows.map((o) => o.id);
        const recRows = await db.select({ id: receipts.id, jeId: receipts.journalEntryId }).from(receipts).where(inArray(receipts.vanRunId, createdRunIds));
        const retRows = await db.select({ id: returns.id, jeId: returns.journalEntryId }).from(returns).where(inArray(returns.vanRunId, createdRunIds));
        retIds = retRows.map((r) => r.id);
        const vanExpRows = await db.select({ id: vanExpenses.id, expId: vanExpenses.expenseId, jeId: vanExpenses.journalEntryId }).from(vanExpenses).where(inArray(vanExpenses.vanRunId, createdRunIds));
        const expIds = vanExpRows.map((e) => e.expId).filter(Boolean) as string[];

        directJeIds = [
          ...invRows.map((i) => i.jeId).filter(Boolean) as string[],
          ...recRows.map((r) => r.jeId).filter(Boolean) as string[],
          ...retRows.map((r) => r.jeId).filter(Boolean) as string[],
          ...vanExpRows.map((e) => e.jeId).filter(Boolean) as string[],
        ];

        if (invIds.length > 0) {
          await client.query(`DELETE FROM tax_records WHERE invoice_id = ANY($1::uuid[])`, [invIds]);
          await client.query(`DELETE FROM delivery_challans WHERE sales_invoice_id = ANY($1::uuid[])`, [invIds]);
          await client.query(`DELETE FROM scheme_applications WHERE sales_invoice_id = ANY($1::uuid[])`, [invIds]);
        }
        if (retIds.length > 0) {
          await client.query(`DELETE FROM return_items WHERE return_id = ANY($1::uuid[])`, [retIds]);
          await client.query(`DELETE FROM returns WHERE id = ANY($1::uuid[])`, [retIds]);
        }
        await client.query(`DELETE FROM receipts WHERE van_run_id = ANY($1::uuid[])`, [createdRunIds]);
        await client.query(`DELETE FROM van_expenses WHERE van_run_id = ANY($1::uuid[])`, [createdRunIds]);
        if (expIds.length > 0) {
          await client.query(`DELETE FROM expenses WHERE id = ANY($1::uuid[])`, [expIds]);
        }
        if (invIds.length > 0) {
          await client.query(`DELETE FROM sales_invoice_items WHERE sales_invoice_id = ANY($1::uuid[])`, [invIds]);
          await client.query(`DELETE FROM sales_invoices WHERE id = ANY($1::uuid[])`, [invIds]);
        }
        if (soIds.length > 0) {
          await client.query(`DELETE FROM sales_order_items WHERE sales_order_id = ANY($1::uuid[])`, [soIds]);
          await client.query(`DELETE FROM sales_orders WHERE id = ANY($1::uuid[])`, [soIds]);
        }

        await client.query(`DELETE FROM van_loading_items WHERE van_run_id = ANY($1::uuid[])`, [createdRunIds]);
        await client.query(`DELETE FROM van_daily_runs WHERE id = ANY($1::uuid[])`, [createdRunIds]);
      }

      const refIds = [...createdRunIds, ...invIds, ...retIds, ...(createdVehicleId ? [createdVehicleId] : [])];
      if (refIds.length > 0 || directJeIds.length > 0) {
        const jeRes = await client.query(
          `SELECT id FROM journal_entries WHERE reference_id = ANY($1::text[]) OR id = ANY($2::uuid[])`,
          [refIds, directJeIds]
        );
        const jeIds = jeRes.rows.map((r: any) => r.id);
        if (jeIds.length > 0) {
          await client.query(`DELETE FROM journal_entry_lines WHERE journal_entry_id = ANY($1::uuid[])`, [jeIds]);
          await client.query(`DELETE FROM journal_entries WHERE id = ANY($1::uuid[])`, [jeIds]);
        }
      }

      if (whList.length > 0) {
        const wtRes = await client.query(
          `SELECT id FROM warehouse_transfers WHERE source_warehouse_id = ANY($1::uuid[]) OR dest_warehouse_id = ANY($1::uuid[])`,
          [whList]
        );
        const wtIds = wtRes.rows.map((r: any) => r.id);
        if (wtIds.length > 0) {
          await client.query(`DELETE FROM warehouse_transfer_items WHERE transfer_id = ANY($1::uuid[])`, [wtIds]);
          await client.query(`DELETE FROM warehouse_transfers WHERE id = ANY($1::uuid[])`, [wtIds]);
        }
        await client.query(`DELETE FROM stock_movements WHERE warehouse_id = ANY($1::uuid[])`, [whList]);
        await client.query(`DELETE FROM inventory_balances WHERE warehouse_id = ANY($1::uuid[])`, [whList]);
        await client.query(`DELETE FROM stock_batches WHERE warehouse_id = ANY($1::uuid[])`, [whList]);
      }
      if (createdBatchIds.length > 0) {
        await client.query(`DELETE FROM inventory_balances WHERE batch_id = ANY($1::uuid[])`, [createdBatchIds]);
        await client.query(`DELETE FROM stock_batches WHERE id = ANY($1::uuid[])`, [createdBatchIds]);
      }
      if (createdVehicleId) {
        await client.query(`DELETE FROM vehicles WHERE id = $1`, [createdVehicleId]);
      }
      if (whList.length > 0) {
        await client.query(`DELETE FROM warehouses WHERE id = ANY($1::uuid[])`, [whList]);
      }
      const custList = [testCustomerId, testCustomer2Id, siblingCustId, alienCustId].filter(Boolean) as string[];
      if (custList.length > 0) {
        await client.query(`DELETE FROM customers WHERE id = ANY($1::uuid[])`, [custList]);
      }
      const prodList = [testProductId, testExpiredProductId].filter(Boolean) as string[];
      if (prodList.length > 0) {
        await client.query(`DELETE FROM unit_conversions WHERE product_id = ANY($1::uuid[])`, [prodList]);
        await client.query(`DELETE FROM products WHERE id = ANY($1::uuid[])`, [prodList]);
      }
      if (testCartonUnitId) {
        await client.query(`DELETE FROM product_units WHERE id = $1`, [testCartonUnitId]);
      }
      const branchList = [siblingBranchId, alienBranchId].filter(Boolean) as string[];
      if (branchList.length > 0) {
        await client.query(`DELETE FROM branches WHERE id = ANY($1::uuid[])`, [branchList]);
      }
      if (alienCompanyId) {
        await client.query(`DELETE FROM companies WHERE id = $1`, [alienCompanyId]);
      }
      await client.query(`DELETE FROM audit_logs WHERE entity_type IN ('VEHICLE','VAN_OPENING_STOCK','VAN_DAILY_RUN','VAN_SALE','VAN_RETURN','VAN_DAMAGE','VAN_UNSOLD_RETURN','VAN_COLLECTION','VAN_EXPENSE') AND created_at > NOW() - INTERVAL '5 minutes'`);

      const finalGl = await client.query(`SELECT COALESCE(SUM(debit - credit), 0) AS gl_diff FROM journal_entry_lines;`);
      assert(Number(finalGl.rows[0].gl_diff) === 0, `Post-cleanup GL diff not 0: ${finalGl.rows[0].gl_diff}`);
      await client.query('COMMIT');
      console.log('[PASS] Cleanup completed cleanly; post-cleanup GL diff = 0.00');
    } catch (cleanErr) {
      await client.query('ROLLBACK');
      console.error('Cleanup error:', cleanErr);
    } finally {
      client.release();
    }
    await pool.end();
  }

  console.log('=== ALL VAN SALES MANAGEMENT TESTS PASSED 100% ===');
}

main().catch((err) => {
  console.error('VAN SALES TEST SUITE FAILED:', err);
  process.exit(1);
});
