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
  backorders,
  binInventory,
  branches,
  companies,
  customers,
  deliveryChallans,
  distributors,
  employees,
  inventoryBalances,
  journalEntries,
  journalEntryLines,
  logisticsLoadingSheets,
  orderStockReservations,
  organizations,
  packingCartons,
  packingSlips,
  permissions,
  pickLists,
  productBrands,
  productCategories,
  productUnits,
  products,
  purchases,
  putAwayTasks,
  rolePermissions,
  roles,
  salesInvoices,
  salesOrders,
  shortDeliveryReports,
  stockBatches,
  stockMovements,
  suppliers,
  users,
  vehicles,
  warehouseBinMovements,
  warehouseBins,
  warehouseZones,
  warehouses,
} from '../src/db/schema.ts';
import { syncModulePermissions } from '../src/db/seed.ts';
import { AuthRequest, TenantContext } from '../src/middleware/auth.ts';
import warehouseLogisticsRoutes from '../src/server/routes/warehouse-logistics.routes.ts';
import tradeRoutes from '../src/server/routes/trade.routes.ts';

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
  console.log('=== STARTING WAREHOUSE & LOGISTICS E2E TEST SUITE ===');
  await syncModulePermissions();

  // 1. Verify all 13 roles have exact 'logistics' permissions
  const permRows = await db.select().from(permissions).where(eq(permissions.moduleKey, 'logistics'));
  assert(permRows.length === 8, `Expected 8 logistics permissions, found ${permRows.length}`);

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
    WAREHOUSE_MANAGER: ['view', 'create', 'edit', 'delete', 'approve', 'reject', 'export', 'print'],
    BRANCH_MANAGER: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
    REGIONAL_MANAGER: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
    GENERAL_MANAGER: ['view', 'approve', 'reject', 'export', 'print'],
    SALES_MANAGER: ['view', 'create', 'edit', 'approve', 'export', 'print'],
    PURCHASE_MANAGER: ['view', 'create', 'export'],
    ACCOUNTANT: ['view', 'export', 'print'],
    SALESMAN: [],
    DISTRIBUTOR: ['view', 'print'],
    CUSTOMER: ['view'],
  };

  for (const [rCode, actions] of Object.entries(expectedMatrix)) {
    const r = roleByCode.get(rCode);
    assert(r, `Role ${rCode} missing in DB`);
    const perms = rolePermMap.get(r.id) || new Set<string>();
    assert(
      perms.size === actions.length,
      `Role ${rCode} expected ${actions.length} logistics perms, got ${perms.size} (${Array.from(perms).join(',')})`
    );
    for (const a of actions) {
      assert(perms.has(`logistics:${a}`), `Role ${rCode} missing logistics:${a}`);
    }
  }
  console.log('[PASS] 13-role RBAC permission matrix verified for logistics.');

  const tag = `WLOG${Date.now().toString().slice(-6)}`;
  let orgId = '';
  let compAId = '';
  let compBId = '';
  let server: http.Server | null = null;

  let usrAId = '';
  let usrBId = '';

  try {
    // 2. Setup Test Companies, Branches, Warehouses, COA, Products, Supplier, Customer, Vehicle, Driver
    const [org] = await db.insert(organizations).values({ name: `${tag} Org`, code: `${tag}ORG` }).returning();
    orgId = org.id;

    const [compA] = await db.insert(companies).values({ organizationId: orgId, name: `${tag} Logistics A`, legalName: `${tag} Logistics A (Pvt) Ltd`, code: `${tag}A` }).returning();
    const [compB] = await db.insert(companies).values({ organizationId: orgId, name: `${tag} Logistics B`, legalName: `${tag} Logistics B (Pvt) Ltd`, code: `${tag}B` }).returning();
    compAId = compA.id;
    compBId = compB.id;

    const [brA1] = await db.insert(branches).values({ companyId: compAId, name: `${tag} Branch 1`, code: `${tag}B1`, city: 'Lahore', province: 'Punjab' }).returning();
    const [brA2] = await db.insert(branches).values({ companyId: compAId, name: `${tag} Branch 2`, code: `${tag}B2`, city: 'Multan', province: 'Punjab' }).returning();
    const [brB1] = await db.insert(branches).values({ companyId: compBId, name: `${tag} CompB Br`, code: `${tag}BB1`, city: 'Karachi', province: 'Sindh' }).returning();

    const [whA1] = await db.insert(warehouses).values({ companyId: compAId, branchId: brA1.id, code: `${tag}WH1`, name: `${tag} Central WH`, warehouseType: 'MAIN' }).returning();
    const [whA2] = await db.insert(warehouses).values({ companyId: compAId, branchId: brA2.id, code: `${tag}WH2`, name: `${tag} Multan WH`, warehouseType: 'BRANCH' }).returning();
    const [whB1] = await db.insert(warehouses).values({ companyId: compBId, branchId: brB1.id, code: `${tag}WHB`, name: `${tag} CompB WH`, warehouseType: 'MAIN' }).returning();
    const [whVan] = await db.insert(warehouses).values({ companyId: compAId, branchId: brA1.id, code: `${tag}VAN`, name: `${tag} Van WH`, warehouseType: 'VAN' }).returning();

    const [usrA] = await db.insert(users).values({ uid: `uid-${tag}-a`, fullName: 'WH Mgr A', email: `${tag.toLowerCase()}a@test.pk` }).returning();
    const [usrB] = await db.insert(users).values({ uid: `uid-${tag}-b`, fullName: 'WH Mgr B', email: `${tag.toLowerCase()}b@test.pk` }).returning();
    usrAId = usrA.id;
    usrBId = usrB.id;

    // Seed Chart of Accounts for Company A
    await db.insert(accounts).values([
      { companyId: compAId, accountCode: '1101', accountName: 'Cash in Hand', accountType: 'ASSET', subType: 'CASH', isPostable: true },
      { companyId: compAId, accountCode: '1201', accountName: 'Accounts Receivable', accountType: 'ASSET', subType: 'AR', isPostable: true },
      { companyId: compAId, accountCode: '1301', accountName: 'Inventory Asset', accountType: 'ASSET', subType: 'INVENTORY', isPostable: true },
      { companyId: compAId, accountCode: '2101', accountName: 'Accounts Payable', accountType: 'LIABILITY', subType: 'AP', isPostable: true },
      { companyId: compAId, accountCode: '2201', accountName: 'GST Payable/Input', accountType: 'LIABILITY', subType: 'TAX_PAYABLE', isPostable: true },
      { companyId: compAId, accountCode: '4101', accountName: 'Sales Revenue', accountType: 'INCOME', subType: 'SALES', isPostable: true },
      { companyId: compAId, accountCode: '5101', accountName: 'COGS', accountType: 'EXPENSE', subType: 'COGS', isPostable: true },
      { companyId: compAId, accountCode: '5201', accountName: 'Scheme Expense', accountType: 'EXPENSE', subType: 'SCHEME_EXPENSE', isPostable: true },
    ]);

    const [cat] = await db.insert(productCategories).values({ companyId: compAId, name: 'Beverages', code: `${tag}CAT` }).returning();
    const [brand] = await db.insert(productBrands).values({ companyId: compAId, name: 'TestBrand', code: `${tag}BRD` }).returning();
    const [unit] = await db.insert(productUnits).values({ companyId: compAId, name: 'Piece', shortCode: `${tag}PCS`, isBaseUnit: true }).returning();
    const [prod] = await db.insert(products).values({
      companyId: compAId,
      sku: `${tag}-SKU1`,
      name: `${tag} Mineral Water 1.5L`,
      categoryId: cat.id,
      brandId: brand.id,
      baseUnitId: unit.id,
      purchasePrice: '100.00',
      tradePrice: '140.00',
      retailPrice: '160.00',
      minSellingPrice: '120.00',
      gstRate: '18.00',
    }).returning();

    const [sup] = await db.insert(suppliers).values({ companyId: compAId, name: `${tag} Supplier`, code: `${tag}SUP`, phone: '+923001112233', city: 'Lahore' }).returning();
    const [distA1] = await db.insert(distributors).values({ companyId: compAId, branchId: brA1.id, code: `${tag}D1`, businessName: `${tag} Dist 1`, ownerName: 'Ali', cnic: '35202-1234567-1', phone: '+923001119988', city: 'Lahore', creditLimit: '1000000.00' }).returning();
    const [custA1] = await db.insert(customers).values({ companyId: compAId, branchId: brA1.id, distributorId: distA1.id, code: `${tag}C1`, shopName: `${tag} Mart`, ownerName: 'Tariq', phone: '+923002223344', city: 'Lahore', creditLimit: '500000.00' }).returning();
    const [driver] = await db.insert(employees).values({ companyId: compAId, branchId: brA1.id, empCode: `${tag}DRV`, fullName: 'Imran Driver', department: 'Logistics', designation: 'Delivery Driver', phone: '+923004445566', cnic: '35202-9876543-1', joiningDate: isoDaysOffset(-30) }).returning();
    const [veh] = await db.insert(vehicles).values({ companyId: compAId, branchId: brA1.id, warehouseId: whVan.id, vehicleCode: `${tag}V1`, registrationNo: 'LEA-9988', makeModel: 'Suzuki Shehzore', vehicleType: 'SHEHZORE', capacityKg: '2000.00', assignedDriverId: driver.id, defaultSourceWarehouseId: whA1.id }).returning();

    // Express test harness injecting simulated Firebase-authenticated tenant context
    const app = express();
    app.use(express.json());
    app.use('/api/v1', (req: AuthRequest, _res, next) => {
      const overrideRole = (req.headers['x-test-role'] as string) || 'COMPANY_ADMIN';
      const overrideBranch = (req.headers['x-test-branch'] as string) || brA1.id;
      const overrideCompany = (req.headers['x-test-company'] as string) || compAId;
      const overrideDist = (req.headers['x-test-distributor'] as string) || undefined;
      const rRow = roleByCode.get(overrideRole)!;
      const perms = Array.from(rolePermMap.get(rRow.id) || []);
      // also add sales/purchases perms for tradeRoutes calls
      const tenant: TenantContext = {
        userId: overrideCompany === compBId ? usrB.id : usrA.id,
        uid: `uid-${tag}`,
        email: usrA.email,
        fullName: usrA.fullName,
        companyId: overrideCompany,
        companyName: overrideCompany === compBId ? `Co B ${tag}` : `Co A ${tag}`,
        branchId: overrideBranch,
        distributorId: overrideDist || null,
        roleCode: overrideRole,
        roleName: rRow.name,
        hierarchyLevel: rRow.hierarchyLevel,
        isSuperAdmin: overrideRole === 'SUPER_ADMIN',
        permissions: new Set([...perms, 'sales:view', 'sales:create', 'sales:approve', 'purchases:view', 'purchases:create', 'purchases:approve']),
      };
      req.tenant = tenant;
      next();
    });
    app.use('/api/v1', warehouseLogisticsRoutes);
    app.use('/api/v1', tradeRoutes);

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', resolve);
    });
    const port = (server!.address() as any).port;
    const baseUrl = `http://127.0.0.1:${port}/api/v1`;

    // 3. RBAC & Branch/Company/Distributor Isolation Tests
    const custCreateRes = await httpReq(baseUrl, 'POST', '/logistics/zones', { warehouseId: whA1.id, zoneCode: 'Z-X', name: 'NoPerm' }, 'CUSTOMER');
    assert(custCreateRes.status === 403, `Expected CUSTOMER POST /logistics/zones -> 403, got ${custCreateRes.status}`);

    const accRes = await httpReq(baseUrl, 'POST', '/logistics/zones', { warehouseId: whA1.id, zoneCode: 'Z-A', name: 'NoPerm' }, 'ACCOUNTANT');
    assert(accRes.status === 403, `Expected ACCOUNTANT POST /logistics/zones -> 403, got ${accRes.status}`);

    const wh2ZoneDenied = await httpReq(baseUrl, 'POST', '/logistics/zones', { warehouseId: whA2.id, zoneCode: 'Z-B2', name: 'OtherBranch' }, 'WAREHOUSE_MANAGER', { 'x-test-branch': brA1.id });
    assert(wh2ZoneDenied.status === 403, `Expected branch-scoped WAREHOUSE_MANAGER on whA2 -> 403, got ${wh2ZoneDenied.status}`);

    const compBOverview = await httpReq(baseUrl, 'GET', '/logistics/overview', undefined, 'COMPANY_ADMIN', { 'x-test-company': compBId, 'x-test-branch': brB1.id });
    assert(compBOverview.status === 200 && compBOverview.json.salesOrders.length === 0, 'Company B must not see Company A orders');
    console.log('[PASS] RBAC enforcement & company/branch isolation verified.');

    // 4. Create Zones & Rack/Bin Locations + Capacity Guard
    const z1 = await httpReq(baseUrl, 'POST', '/logistics/zones', { warehouseId: whA1.id, zoneCode: 'Z-PICK', name: 'Pick Face Zone', zoneType: 'PICK_FACE' }, 'WAREHOUSE_MANAGER');
    assert(z1.status === 201, `Zone 1 create failed: ${JSON.stringify(z1.json)}`);

    const bin1 = await httpReq(baseUrl, 'POST', '/logistics/bins', { warehouseId: whA1.id, zoneId: z1.json.id, aisleCode: 'A1', rackCode: 'R1', shelfLevel: 'L1', binCode: 'A1-R1-L1', maxCapacityQty: 150, isPickable: true }, 'WAREHOUSE_MANAGER');
    const bin2 = await httpReq(baseUrl, 'POST', '/logistics/bins', { warehouseId: whA1.id, zoneId: z1.json.id, aisleCode: 'A1', rackCode: 'R2', shelfLevel: 'L1', binCode: 'A1-R2-L1', maxCapacityQty: 200, isPickable: true }, 'WAREHOUSE_MANAGER');
    assert(bin1.status === 201 && bin2.status === 201, 'Bins creation failed');

    // 5. Create PO -> Approve -> Receive via Logistics GRN -> Auto Put-Away Task -> Confirm Partial + Full Put-Away -> Duplicate Guard
    const poRes = await httpReq(baseUrl, 'POST', '/purchases', {
      branchId: brA1.id,
      warehouseId: whA1.id,
      supplierId: sup.id,
      orderDate: isoDaysOffset(0),
      items: [{ productId: prod.id, unitId: unit.id, qty: 120, unitPrice: 100, gstRate: 18 }],
    }, 'PURCHASE_MANAGER');
    assert(poRes.status === 201, `PO create failed: ${JSON.stringify(poRes.json)}`);

    const poApp = await httpReq(baseUrl, 'POST', `/purchases/${poRes.json.id}/approve`, {}, 'COMPANY_ADMIN');
    assert(poApp.status === 200, 'PO approve failed');

    const grnRes = await httpReq(baseUrl, 'POST', '/logistics/receiving/grn', {
      purchaseId: poRes.json.id,
      supplierInvoiceNo: `SUP-${tag}`,
      receivedDate: isoDaysOffset(0),
      batchNumber: `BATCH-FEFO-1`,
      expiryDate: isoDaysOffset(60),
    }, 'WAREHOUSE_MANAGER');
    assert(grnRes.status === 201, `GRN receive failed: ${JSON.stringify(grnRes.json)}`);
    assert(grnRes.json.putAwayTasks.length === 1, 'Expected auto put-away task on GRN');
    const paTaskId = grnRes.json.putAwayTasks[0].id;

    // Partial Put-Away (80 into bin1), then remaining (40 into bin2)
    const pa1 = await httpReq(baseUrl, 'POST', `/logistics/put-away-tasks/${paTaskId}/confirm`, { targetBinId: bin1.json.id, putAwayQty: 80 }, 'WAREHOUSE_MANAGER');
    assert(pa1.status === 200 && pa1.json.task.status === 'PARTIAL', `Expected PARTIAL put-away, got ${JSON.stringify(pa1.json)}`);

    const pa2 = await httpReq(baseUrl, 'POST', `/logistics/put-away-tasks/${paTaskId}/confirm`, { targetBinId: bin2.json.id, putAwayQty: 40 }, 'WAREHOUSE_MANAGER');
    assert(pa2.status === 200 && pa2.json.task.status === 'COMPLETED', `Expected COMPLETED put-away, got ${JSON.stringify(pa2.json)}`);

    // Duplicate put-away must fail with 409
    const paDup = await httpReq(baseUrl, 'POST', `/logistics/put-away-tasks/${paTaskId}/confirm`, { targetBinId: bin2.json.id, putAwayQty: 1 }, 'WAREHOUSE_MANAGER');
    assert(paDup.status === 409, `Duplicate put-away expected 409, got ${paDup.status}`);

    // Bin-to-bin transfer (20 from bin1 to bin2)
    const batch1 = await db.select().from(stockBatches).where(and(eq(stockBatches.companyId, compAId), eq(stockBatches.batchNumber, 'BATCH-FEFO-1')));
    assert(batch1.length === 1, 'Batch 1 not found');
    const bTrans = await httpReq(baseUrl, 'POST', '/logistics/bin-transfers', {
      fromBinId: bin1.json.id,
      toBinId: bin2.json.id,
      productId: prod.id,
      batchId: batch1[0].id,
      qtyBaseUnits: 20,
    }, 'WAREHOUSE_MANAGER');
    assert(bTrans.status === 201, `Bin transfer failed: ${JSON.stringify(bTrans.json)}`);
    console.log('[PASS] GRN receiving, partial/full put-away, duplicate prevention & bin-to-bin transfer verified.');

    // 6. Expired Batch Guard Test (Rule 2): Create an expired batch and prove BATCH_WISE pick & dispatch block it
    const [expBatch] = await db.insert(stockBatches).values({
      companyId: compAId,
      warehouseId: whA1.id,
      productId: prod.id,
      batchNumber: `BATCH-EXP-${tag}`,
      expiryDate: isoDaysOffset(-5),
      unitCost: '100.0000',
    }).returning();
    await db.insert(inventoryBalances).values({
      companyId: compAId,
      warehouseId: whA1.id,
      productId: prod.id,
      batchId: expBatch.id,
      availableQty: '50.000',
      reservedQty: '0.000',
      damagedQty: '0.000',
      weightedAvgCost: '100.0000',
    });

    const expPickRes = await httpReq(baseUrl, 'POST', '/logistics/pick-lists', {
      warehouseId: whA1.id,
      sourceType: 'MANUAL',
      pickingStrategy: 'BATCH_WISE',
      items: [{ productId: prod.id, batchId: expBatch.id, requestedBaseQty: 5 }],
    }, 'WAREHOUSE_MANAGER');
    assert(expPickRes.status === 400, `Expected expired batch pick blocked (400), got ${expPickRes.status}`);

    const expDispRes = await httpReq(baseUrl, 'POST', '/logistics/dispatch', {
      warehouseId: whA1.id,
      items: [{ productId: prod.id, batchId: expBatch.id, dispatchedQty: 5 }],
    }, 'WAREHOUSE_MANAGER');
    assert(expDispRes.status === 400, `Expected expired batch dispatch blocked (400), got ${expDispRes.status}`);
    console.log('[PASS] Expired batch pick & dispatch strictly blocked (Rule 2).');

    // 7. Order Stock Reservation -> Release -> Re-reserve -> FEFO Pick -> Pack Cartons -> Loading Sheet -> Partial Dispatch + Backorder -> Second Dispatch -> Invoice
    const soRes = await httpReq(baseUrl, 'POST', '/sales-orders', {
      branchId: brA1.id,
      warehouseId: whA1.id,
      customerId: custA1.id,
      distributorId: distA1.id,
      saleType: 'CREDIT',
      orderDate: isoDaysOffset(0),
      applyAutoSchemes: false,
      items: [{ productId: prod.id, unitId: unit.id, qty: 100, unitPrice: 150, gstRate: 18 }],
    }, 'SALES_MANAGER');
    assert(soRes.status === 201, `Sales order create failed: ${JSON.stringify(soRes.json)}`);

    // Approve & Reserve 100 units
    const res1 = await httpReq(baseUrl, 'POST', `/logistics/orders/${soRes.json.id}/reserve`, { approveIfPending: true }, 'COMPANY_ADMIN');
    assert(res1.status === 201 && res1.json.reservationsCreated >= 1, `Order reservation failed: ${JSON.stringify(res1.json)}`);

    const [balAfterRes] = await db.select().from(inventoryBalances).where(and(eq(inventoryBalances.warehouseId, whA1.id), eq(inventoryBalances.batchId, batch1[0].id)));
    assert(Number(balAfterRes.availableQty) === 20 && Number(balAfterRes.reservedQty) === 100, `Expected avail=20, reserved=100, got avail=${balAfterRes.availableQty}, res=${balAfterRes.reservedQty}`);

    // Release and Re-reserve check
    const relRes = await httpReq(baseUrl, 'POST', `/logistics/orders/${soRes.json.id}/release-reservation`, {}, 'COMPANY_ADMIN');
    assert(relRes.status === 200 && Number(relRes.json.releasedQty) === 100, 'Reservation release mismatch');
    const res2 = await httpReq(baseUrl, 'POST', `/logistics/orders/${soRes.json.id}/reserve`, {}, 'COMPANY_ADMIN');
    assert(res2.status === 201, 'Re-reserve failed');

    // FEFO Pick List -> Partial Pick (60 units picked) -> Pack into 2 Cartons -> Loading Sheet
    const pickRes = await httpReq(baseUrl, 'POST', '/logistics/pick-lists', {
      warehouseId: whA1.id,
      sourceType: 'SALES_ORDER',
      salesOrderId: soRes.json.id,
      pickingStrategy: 'FEFO',
    }, 'WAREHOUSE_MANAGER');
    assert(pickRes.status === 201 && pickRes.json.items.length === 1, `FEFO pick list create failed: ${JSON.stringify(pickRes.json)}`);

    const confirmPick = await httpReq(baseUrl, 'POST', `/logistics/pick-lists/${pickRes.json.pickList.id}/confirm-pick`, {
      items: [{ pickListItemId: pickRes.json.items[0].id, pickedBaseQty: 60, binId: bin1.json.id }],
    }, 'WAREHOUSE_MANAGER');
    assert(confirmPick.status === 200 && confirmPick.json.status === 'PARTIAL_PICKED', `Expected PARTIAL_PICKED, got ${JSON.stringify(confirmPick.json)}`);

    const packRes = await httpReq(baseUrl, 'POST', '/logistics/packing-slips', {
      pickListId: pickRes.json.pickList.id,
      cartonType: 'MASTER_CARTON',
      cartonCount: 2,
      grossWeightKg: 90,
      sealNumber: 'SL-01',
    }, 'WAREHOUSE_MANAGER');
    assert(packRes.status === 201 && packRes.json.cartons.length === 2, `Packing slip failed: ${JSON.stringify(packRes.json)}`);
    assert(packRes.json.cartons[0].barcodeTag.startsWith('PKT-CTN-'), 'Missing carton barcode tag');

    // Duplicate pack blocked
    const dupPack = await httpReq(baseUrl, 'POST', '/logistics/packing-slips', { pickListId: pickRes.json.pickList.id, cartonCount: 1, grossWeightKg: 10 }, 'WAREHOUSE_MANAGER');
    assert(dupPack.status === 409, `Duplicate pack expected 409, got ${dupPack.status}`);

    const lsRes = await httpReq(baseUrl, 'POST', '/logistics/loading-sheets', {
      warehouseId: whA1.id,
      scheduledDate: isoDaysOffset(1),
      vehicleId: veh.id,
      driverId: driver.id,
      packingSlipIds: [packRes.json.packingSlip.id],
    }, 'WAREHOUSE_MANAGER');
    assert(lsRes.status === 201 && lsRes.json.totalCartons === 2, `Loading sheet failed: ${JSON.stringify(lsRes.json)}`);

    // Partial Dispatch 1 (60 units from packing slip) with idempotency key
    const dispIdemKey = `DISP-1-${tag}`;
    const disp1 = await httpReq(baseUrl, 'POST', '/logistics/dispatch', {
      warehouseId: whA1.id,
      salesOrderId: soRes.json.id,
      packingSlipId: packRes.json.packingSlip.id,
      loadingSheetId: lsRes.json.id,
      vehicleId: veh.id,
      driverId: driver.id,
      scheduledDeliveryDate: isoDaysOffset(1),
      idempotencyKey: dispIdemKey,
    }, 'WAREHOUSE_MANAGER');
    assert(disp1.status === 201 && disp1.json.backordersCreated.length === 1, `Partial dispatch 1 failed: ${JSON.stringify(disp1.json)}`);
    assert(Number(disp1.json.backordersCreated[0].pendingQty) === 40, `Expected backorder pending=40, got ${disp1.json.backordersCreated[0].pendingQty}`);

    // Duplicate dispatch with same idempotencyKey returns deduplicated without deducting again
    const disp1Dup = await httpReq(baseUrl, 'POST', '/logistics/dispatch', {
      warehouseId: whA1.id,
      salesOrderId: soRes.json.id,
      packingSlipId: packRes.json.packingSlip.id,
      idempotencyKey: dispIdemKey,
    }, 'WAREHOUSE_MANAGER');
    assert(disp1Dup.status === 200 && disp1Dup.json.deduplicated === true, 'Idempotent dispatch failed');

    // Second Dispatch for remaining 40 backorder units
    const disp2 = await httpReq(baseUrl, 'POST', '/logistics/dispatch', {
      warehouseId: whA1.id,
      salesOrderId: soRes.json.id,
      vehicleId: veh.id,
      driverId: driver.id,
      items: [{ productId: prod.id, batchId: batch1[0].id, binId: bin2.json.id, dispatchedQty: 40 }],
    }, 'WAREHOUSE_MANAGER');
    assert(disp2.status === 201, `Second dispatch failed: ${JSON.stringify(disp2.json)}`);

    const [boFinal] = await db.select().from(backorders).where(eq(backorders.salesOrderId, soRes.json.id));
    assert(boFinal.status === 'FULFILLED' && Number(boFinal.pendingQty) === 0, `Expected backorder FULFILLED, got ${boFinal.status}`);

    // Approve & Invoice the already-dispatched Sales Order (Rule 6: MUST NOT double-deduct stock!)
    const invRes = await httpReq(baseUrl, 'POST', `/sales-orders/${soRes.json.id}/approve-invoice`, {}, 'COMPANY_ADMIN');
    assert(invRes.status === 201, `Approve & invoice after logistics dispatch failed: ${JSON.stringify(invRes.json)}`);

    const [balAfterInv] = await db.select().from(inventoryBalances).where(and(eq(inventoryBalances.warehouseId, whA1.id), eq(inventoryBalances.batchId, batch1[0].id)));
    assert(Number(balAfterInv.availableQty) === 20 && Number(balAfterInv.reservedQty) === 0, `Rule 6 failed! Stock was double-deducted or reservation unconsumed: avail=${balAfterInv.availableQty}, res=${balAfterInv.reservedQty}`);
    console.log('[PASS] Reservation, FEFO picking, carton packing, loading sheet, partial dispatch -> backorder -> invoice without duplicate deduction verified.');

    // 8. Delivery Confirmation, Short Delivery Reconciliation & POD (Rule 5)
    const badPod = await httpReq(baseUrl, 'POST', `/logistics/challans/${disp1.json.challan.id}/deliver`, {
      podReceiverName: 'Tariq Bhai',
      items: [{ challanItemId: disp1.json.items[0].id, deliveredQty: 50, shortQty: 5 }],
    }, 'WAREHOUSE_MANAGER');
    assert(badPod.status === 400, `Expected reconciliation mismatch 400, got ${badPod.status}`);

    const goodPod = await httpReq(baseUrl, 'POST', `/logistics/challans/${disp1.json.challan.id}/deliver`, {
      podReceiverName: 'Tariq Bhai',
      podReceiverPhone: '+923002223344',
      podSignatureRef: 'POD-SIGN-778',
      shortageReason: 'DAMAGED_IN_TRANSIT',
      returnShortStockToWarehouse: true,
      items: [{ challanItemId: disp1.json.items[0].id, deliveredQty: 50, shortQty: 10, shortageReason: 'DAMAGED_IN_TRANSIT' }],
    }, 'WAREHOUSE_MANAGER');
    assert(goodPod.status === 200 && goodPod.json.challan.status === 'PARTIAL_DELIVERED', `Expected PARTIAL_DELIVERED, got ${JSON.stringify(goodPod.json)}`);
    assert(goodPod.json.shortReport && Number(goodPod.json.shortReport.totalShortQty) === 10, 'Expected short delivery report for 10 units');

    const resShort = await httpReq(baseUrl, 'PATCH', `/logistics/short-delivery-reports/${goodPod.json.shortReport.id}/resolve`, {
      resolutionStatus: 'CREDIT_NOTE_ISSUED',
      notes: 'Credit note settled via claims',
    }, 'BRANCH_MANAGER');
    assert(resShort.status === 200 && resShort.json.resolutionStatus === 'CREDIT_NOTE_ISSUED', 'Resolve short delivery failed');
    console.log('[PASS] Delivery reconciliation (delivered+short=dispatched), POD capture, short delivery report & warehouse return verified.');

    // 9. Verify GL Accounting Balance across all JEs created for Company A
    const jeRows = await db.select().from(journalEntries).where(eq(journalEntries.companyId, compAId));
    for (const je of jeRows) {
      const lines = await db.select().from(journalEntryLines).where(eq(journalEntryLines.journalEntryId, je.id));
      const dr = lines.reduce((s, l) => s + Number(l.debit), 0);
      const cr = lines.reduce((s, l) => s + Number(l.credit), 0);
      assert(Math.abs(dr - cr) < 0.01, `GL imbalance on JE ${je.voucherNumber}: DR=${dr} CR=${cr}`);
    }
    console.log(`[PASS] All ${jeRows.length} journal entries balanced (gl_diff === 0.00).`);

    // 10. Verify Analytics Overview Endpoint
    const ov = await httpReq(baseUrl, 'GET', '/logistics/overview', undefined, 'COMPANY_ADMIN');
    assert(ov.status === 200, 'Overview GET failed');
    assert(ov.json.analytics.totalZones === 1 && ov.json.analytics.totalBins === 2, 'Analytics zones/bins count mismatch');
    assert(ov.json.analytics.expiredBlockedBatchCount >= 1, 'Analytics must report expired blocked batch');
    console.log('[PASS] Warehouse & Logistics analytics overview verified.');

    // 11. Verify PostgreSQL RLS Isolation on All Section 15 Tables using runtime appPool (SQL_USER)
    const client = await appPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.rls_mode', 'STRICT', true), set_config('app.company_id', $1, true)`, [compBId]);
      const rlsTables = [
        'warehouse_zones',
        'warehouse_bins',
        'bin_inventory',
        'warehouse_bin_movements',
        'put_away_tasks',
        'order_stock_reservations',
        'pick_lists',
        'packing_slips',
        'packing_cartons',
        'logistics_loading_sheets',
        'delivery_challans',
        'delivery_challan_items',
        'backorders',
        'short_delivery_reports',
      ];
      for (const tbl of rlsTables) {
        const qRes = await client.query(`SELECT count(*)::int AS cnt FROM ${tbl}`);
        assert(qRes.rows[0].cnt === 0, `RLS leak on table ${tbl} for Company B: saw ${qRes.rows[0].cnt} rows`);
      }
      const pgCls = await adminPool.query(
        `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = ANY($1::text[])`,
        [rlsTables]
      );
      assert(pgCls.rows.length === rlsTables.length, 'Missing pg_class RLS rows');
      for (const r of pgCls.rows) {
        assert(r.relrowsecurity && r.relforcerowsecurity, `RLS not forced on ${r.relname}`);
      }
      await client.query('COMMIT');
    } catch (rlsErr) {
      await client.query('ROLLBACK').catch(() => {});
      throw rlsErr;
    } finally {
      client.release();
    }
    console.log('[PASS] PostgreSQL RLS strict multi-tenant isolation verified across all 14 Section 15 tables.');
    console.log('=== ALL WAREHOUSE & LOGISTICS E2E TESTS PASSED ===');
  } finally {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    // Deterministic cleanup of test companies (including any prior aborted WLOG% runs)
    const existingWlog = await adminPool.query(`SELECT id FROM companies WHERE code LIKE 'WLOG%'`);
    const cIds = Array.from(new Set([compAId, compBId, ...existingWlog.rows.map((r: any) => r.id)].filter(Boolean)));
    if (cIds.length > 0) {
      const c = await adminPool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`DELETE FROM short_delivery_reports WHERE company_id = ANY($1::uuid[])`, [cIds]);
        await c.query(`DELETE FROM backorders WHERE company_id = ANY($1::uuid[])`, [cIds]);
        await c.query(`DELETE FROM delivery_challan_items WHERE company_id = ANY($1::uuid[])`, [cIds]);
        await c.query(`DELETE FROM delivery_challans WHERE company_id = ANY($1::uuid[])`, [cIds]);
        await c.query(`DELETE FROM logistics_loading_sheets WHERE company_id = ANY($1::uuid[])`, [cIds]);
        await c.query(`DELETE FROM packing_cartons WHERE company_id = ANY($1::uuid[])`, [cIds]);
        await c.query(`DELETE FROM packing_slips WHERE company_id = ANY($1::uuid[])`, [cIds]);
        await c.query(`DELETE FROM pick_lists WHERE company_id = ANY($1::uuid[])`, [cIds]);
        await c.query(`DELETE FROM order_stock_reservations WHERE company_id = ANY($1::uuid[])`, [cIds]);
        await c.query(`DELETE FROM put_away_tasks WHERE company_id = ANY($1::uuid[])`, [cIds]);
        await c.query(`DELETE FROM warehouse_bin_movements WHERE company_id = ANY($1::uuid[])`, [cIds]);
        await c.query(`DELETE FROM bin_inventory WHERE company_id = ANY($1::uuid[])`, [cIds]);
        await c.query(`DELETE FROM warehouse_bins WHERE company_id = ANY($1::uuid[])`, [cIds]);
        await c.query(`DELETE FROM warehouse_zones WHERE company_id = ANY($1::uuid[])`, [cIds]);
        await c.query(`DELETE FROM tax_records WHERE company_id = ANY($1::uuid[])`, [cIds]);
        await c.query(`DELETE FROM sales_invoice_items WHERE sales_invoice_id IN (SELECT id FROM sales_invoices WHERE company_id = ANY($1::uuid[]))`, [cIds]);
        await c.query(`DELETE FROM sales_invoices WHERE company_id = ANY($1::uuid[])`, [cIds]);
        await c.query(`DELETE FROM sales_order_items WHERE sales_order_id IN (SELECT id FROM sales_orders WHERE company_id = ANY($1::uuid[]))`, [cIds]);
        await c.query(`DELETE FROM sales_orders WHERE company_id = ANY($1::uuid[])`, [cIds]);
        await c.query(`DELETE FROM goods_receipt_items WHERE goods_receipt_id IN (SELECT id FROM goods_receipts WHERE company_id = ANY($1::uuid[]))`, [cIds]);
        await c.query(`DELETE FROM goods_receipts WHERE company_id = ANY($1::uuid[])`, [cIds]);
        await c.query(`DELETE FROM purchase_items WHERE purchase_id IN (SELECT id FROM purchases WHERE company_id = ANY($1::uuid[]))`, [cIds]);
        await c.query(`DELETE FROM purchases WHERE company_id = ANY($1::uuid[])`, [cIds]);
        await c.query(`DELETE FROM stock_movements WHERE company_id = ANY($1::uuid[])`, [cIds]);
        await c.query(`DELETE FROM inventory_balances WHERE company_id = ANY($1::uuid[])`, [cIds]);
        await c.query(`DELETE FROM stock_batches WHERE company_id = ANY($1::uuid[])`, [cIds]);
        await c.query(`DELETE FROM journal_entry_lines WHERE journal_entry_id IN (SELECT id FROM journal_entries WHERE company_id = ANY($1::uuid[]))`, [cIds]);
        await c.query(`DELETE FROM journal_entries WHERE company_id = ANY($1::uuid[])`, [cIds]);
        await c.query(`DELETE FROM vehicles WHERE company_id = ANY($1::uuid[])`, [cIds]);
        await c.query(`DELETE FROM employees WHERE company_id = ANY($1::uuid[])`, [cIds]);
        await c.query(`DELETE FROM customers WHERE company_id = ANY($1::uuid[])`, [cIds]);
        await c.query(`DELETE FROM distributors WHERE company_id = ANY($1::uuid[])`, [cIds]);
        await c.query(`DELETE FROM suppliers WHERE company_id = ANY($1::uuid[])`, [cIds]);
        await c.query(`DELETE FROM products WHERE company_id = ANY($1::uuid[])`, [cIds]);
        await c.query(`DELETE FROM product_units WHERE company_id = ANY($1::uuid[])`, [cIds]);
        await c.query(`DELETE FROM product_brands WHERE company_id = ANY($1::uuid[])`, [cIds]);
        await c.query(`DELETE FROM product_categories WHERE company_id = ANY($1::uuid[])`, [cIds]);
        await c.query(`DELETE FROM accounts WHERE company_id = ANY($1::uuid[])`, [cIds]);
        await c.query(`DELETE FROM audit_logs WHERE company_id = ANY($1::uuid[])`, [cIds]);
        await c.query(`DELETE FROM credit_control_events WHERE company_id = ANY($1::uuid[])`, [cIds]);
        await c.query(`DELETE FROM credit_control_policies WHERE company_id = ANY($1::uuid[])`, [cIds]);
        await c.query(`DELETE FROM warehouses WHERE company_id = ANY($1::uuid[])`, [cIds]);
        await c.query(`DELETE FROM branches WHERE company_id = ANY($1::uuid[])`, [cIds]);
        await c.query(`DELETE FROM companies WHERE id = ANY($1::uuid[])`, [cIds]);
        await c.query(`DELETE FROM users WHERE uid LIKE 'uid-WLOG%'`);
        await c.query(`DELETE FROM organizations WHERE code LIKE 'WLOG%'`);
        await c.query('COMMIT');
        console.log('[CLEANUP] All Warehouse & Logistics test records cleaned cleanly.');
      } catch (cleanupErr) {
        await c.query('ROLLBACK');
        console.error('[CLEANUP ERROR]', cleanupErr);
      } finally {
        c.release();
      }
    }
    await adminPool.end();
    await appPool.end();
  }
}

main().catch((err) => {
  console.error('TEST SUITE FAILED:', err);
  process.exit(1);
});
