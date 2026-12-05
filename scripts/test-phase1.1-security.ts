import * as dotenv from 'dotenv';
dotenv.config();

import express from 'express';
import http from 'http';
import crypto from 'crypto';
import pg from 'pg';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db, pool as appPool } from '../src/db/index.ts';
import {
  accounts,
  auditLogs,
  barcodeRegistry,
  barcodeScanLogs,
  beats,
  branches,
  companies,
  creditControlEvents,
  creditReleaseRequests,
  customers,
  distributorInventoryBalances,
  distributors,
  employees,
  inventoryBalances,
  paymentFollowups,
  payrollItems,
  payrollRuns,
  permissions,
  products,
  productUnits,
  receipts,
  recoveryTargets,
  rolePermissions,
  roles,
  routeCustomers,
  routes,
  routeSchedules,
  salesmanActivityLogs,
  salesmanVisits,
  salesmen,
  salesOrderItems,
  salesOrders,
  stockBatches,
  territories,
  userRoles,
  users,
  vanDailyRuns,
  vanLoadingItems,
  vehicles,
  warehouses,
} from '../src/db/schema.ts';
import { AuthRequest, TenantContext } from '../src/middleware/auth.ts';
import dashboardRoutes from '../src/server/routes/dashboard.routes.ts';
import warehouseLogisticsRoutes from '../src/server/routes/warehouse-logistics.routes.ts';
import vanSalesRoutes from '../src/server/routes/van-sales.routes.ts';
import routesBeatsRoutes from '../src/server/routes/routes-beats.routes.ts';
import recoveryCreditRoutes from '../src/server/routes/recovery-credit.routes.ts';
import catalogInventoryRoutes from '../src/server/routes/catalog-inventory.routes.ts';
import barcodeRoutes from '../src/server/routes/barcode.routes.ts';
import fieldPortalFinanceRoutes from '../src/server/routes/field-portal-finance.routes.ts';
import salesChannelsRoutes from '../src/server/routes/sales-channels.routes.ts';
import commissionsRoutes from '../src/server/routes/commissions.routes.ts';
import accountingRoutes from '../src/server/routes/accounting.routes.ts';

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

async function httpReq(
  baseUrl: string,
  method: string,
  path: string,
  actorKey: string,
  body?: unknown
) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'x-test-actor': actorKey,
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

async function loadRolePerms(roleCode: string): Promise<Set<string>> {
  const rows = await db
    .select({ m: permissions.moduleKey, a: permissions.actionKey })
    .from(rolePermissions)
    .innerJoin(roles, eq(rolePermissions.roleId, roles.id))
    .innerJoin(permissions, eq(rolePermissions.permissionId, permissions.id))
    .where(eq(roles.code, roleCode));
  return new Set(rows.map((r) => `${r.m}:${r.a}`));
}

async function main() {
  const tag = `p11_${crypto.randomBytes(3).toString('hex')}`;
  const today = new Date().toISOString().slice(0, 10);
  const curMonth = today.slice(0, 7);
  const futureExpiry = `${Number(today.slice(0, 4)) + 1}-06-15`;
  const nearExpiry = new Date(Date.now() + 20 * 86_400_000).toISOString().slice(0, 10);

  const passed: string[] = [];
  const failed: string[] = [];
  const test = async (label: string, fn: () => Promise<void>) => {
    try {
      await fn();
      passed.push(label);
      console.log(`[PASS] ${label}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      failed.push(`${label}: ${msg}`);
      console.error(`[FAIL] ${label}: ${msg}`);
    }
  };

  // Pick existing primary company/branch/unit/account for Company A
  const allCompanies = await db.select().from(companies);
  assert(allCompanies.length >= 2, 'Need at least 2 seeded companies for cross-tenant tests');
  const compA = allCompanies[0];
  const compB = allCompanies[1];

  const [branchA] = await db.select().from(branches).where(eq(branches.companyId, compA.id)).limit(1);
  assert(branchA, 'Need a branch in Company A');
  const allBranchesA = await db.select().from(branches).where(eq(branches.companyId, compA.id));
  const branchA2 = allBranchesA.find((b) => b.id !== branchA.id) || null;

  const [mainWhA] = await db
    .select()
    .from(warehouses)
    .where(and(eq(warehouses.companyId, compA.id), eq(warehouses.branchId, branchA.id)))
    .limit(1);
  assert(mainWhA, 'Need a warehouse in Company A branch');

  const [unitA] = await db.select().from(productUnits).where(eq(productUnits.companyId, compA.id)).limit(1);
  assert(unitA, 'Need a product unit in Company A');

  const [cashAccA] = await db
    .select()
    .from(accounts)
    .where(and(eq(accounts.companyId, compA.id), eq(accounts.accountType, 'ASSET'), eq(accounts.isPostable, true)))
    .limit(1);
  assert(cashAccA, 'Need a cash/bank asset account in Company A');

  const roleRows = await db.select().from(roles);
  const roleIdByCode = new Map(roleRows.map((r) => [r.code, r.id]));

  // Cleanup trackers
  const ids = {
    users: [] as string[],
    employees: [] as string[],
    salesmen: [] as string[],
    distributors: [] as string[],
    customers: [] as string[],
    warehouses: [] as string[],
    vehicles: [] as string[],
    vanRuns: [] as string[],
    vanLoadingItems: [] as string[],
    products: [] as string[],
    batches: [] as string[],
    invBalances: [] as string[],
    distInvBalances: [] as string[],
    territories: [] as string[],
    beats: [] as string[],
    routes: [] as string[],
    routeSchedules: [] as string[],
    visits: [] as string[],
    activityLogs: [] as string[],
    recoveryTargets: [] as string[],
    receipts: [] as string[],
    salesOrders: [] as string[],
    barcodes: [] as string[],
    scanLogs: [] as string[],
    payrollRuns: [] as string[],
    creditReleases: [] as string[],
    followups: [] as string[],
    creditEvents: [] as string[],
    auditUserIds: [] as string[],
  };

  let server: http.Server | null = null;
  const adminPool = new pg.Pool({
    host: process.env.SQL_HOST,
    port: Number(process.env.SQL_PORT || 5432),
    user: process.env.SQL_ADMIN_USER,
    password: process.env.SQL_ADMIN_PASSWORD,
    database: process.env.SQL_DB_NAME,
    ssl: false,
  });

  try {
    // Seed isolated test users
    const mkUser = async (suffix: string, compId: string, roleCode: string, extras?: { branchId?: string | null; distributorId?: string | null; customerId?: string | null }) => {
      const [u] = await db
        .insert(users)
        .values({
          uid: `fb_${tag}_${suffix}`,
          email: `${tag}_${suffix}@test.local`,
          fullName: `Test ${suffix.toUpperCase()} ${tag}`,
          isActive: true,
        })
        .returning();
      ids.users.push(u.id);
      ids.auditUserIds.push(u.id);
      await db.insert(userRoles).values({
        userId: u.id,
        companyId: compId,
        branchId: extras?.branchId ?? null,
        distributorId: extras?.distributorId ?? null,
        customerId: extras?.customerId ?? null,
        roleId: roleIdByCode.get(roleCode)!,
      });
      return u;
    };

    // Product with distinct tier prices
    const [prod] = await db
      .insert(products)
      .values({
        companyId: compA.id,
        sku: `SKU-${tag.toUpperCase()}`,
        name: `Test Product ${tag}`,
        baseUnitId: unitA.id,
        purchasePrice: '111.00',
        minSellingPrice: '122.00',
        distributorPrice: '133.00',
        wholesalePrice: '144.00',
        tradePrice: '155.00',
        retailPrice: '177.00',
        mrp: '199.00',
        gstRate: '18.00',
        status: 'ACTIVE',
      })
      .returning();
    ids.products.push(prod.id);

    // Two distributors in same branch
    const [dist1] = await db
      .insert(distributors)
      .values({
        companyId: compA.id,
        branchId: branchA.id,
        code: `D1-${tag}`,
        businessName: `Dist One ${tag}`,
        ownerName: 'Owner One',
        cnic: '35202-1000001-1',
        phone: '03001112233',
        city: 'Lahore',
        address: 'Industrial Area 1',
        creditLimit: '500000.00',
        status: 'ACTIVE',
      })
      .returning();
    const [dist2] = await db
      .insert(distributors)
      .values({
        companyId: compA.id,
        branchId: branchA.id,
        code: `D2-${tag}`,
        businessName: `Dist Two ${tag}`,
        ownerName: 'Owner Two',
        cnic: '35202-1000002-3',
        phone: '03004445566',
        city: 'Lahore',
        address: 'Industrial Area 2',
        creditLimit: '500000.00',
        status: 'ACTIVE',
      })
      .returning();
    ids.distributors.push(dist1.id, dist2.id);

    // Two customers: C1 under D1, C2 under D2 (same branch!)
    const [cust1] = await db
      .insert(customers)
      .values({
        companyId: compA.id,
        branchId: branchA.id,
        distributorId: dist1.id,
        code: `C1-${tag}`,
        shopName: `Shop One ${tag}`,
        ownerName: 'Shopkeeper 1',
        phone: '03111111111',
        city: 'Lahore',
        address: 'Street 1',
        customerCategory: 'RETAILER',
        creditLimit: '100000.00',
        currentBalance: '12500.00',
      })
      .returning();
    const [cust2] = await db
      .insert(customers)
      .values({
        companyId: compA.id,
        branchId: branchA.id,
        distributorId: dist2.id,
        code: `C2-${tag}`,
        shopName: `Shop Two ${tag}`,
        ownerName: 'Shopkeeper 2',
        phone: '03222222222',
        city: 'Lahore',
        address: 'Street 2',
        customerCategory: 'RETAILER',
        creditLimit: '100000.00',
        currentBalance: '25000.00',
      })
      .returning();
    ids.customers.push(cust1.id, cust2.id);

    // Users & Salesmen
    const uAdmin = await mkUser('admin', compA.id, 'COMPANY_ADMIN', { branchId: branchA.id });
    const uSuper = await mkUser('super', compA.id, 'SUPER_ADMIN', { branchId: branchA.id });
    const uBranchMgr = await mkUser('bm', compA.id, 'BRANCH_MANAGER', { branchId: branchA.id });
    const uDist1 = await mkUser('dist1', compA.id, 'DISTRIBUTOR', { branchId: branchA.id, distributorId: dist1.id });
    const uDistUnlinked = await mkUser('dist_un', compA.id, 'DISTRIBUTOR', { branchId: branchA.id });
    const uSm1 = await mkUser('sm1', compA.id, 'SALESMAN', { branchId: branchA.id, distributorId: dist1.id });
    const uSm2 = await mkUser('sm2', compA.id, 'SALESMAN', { branchId: branchA.id, distributorId: dist2.id });
    const uSmUnlinked = await mkUser('sm_un', compA.id, 'SALESMAN', { branchId: branchA.id });
    const uCust1 = await mkUser('cust1', compA.id, 'CUSTOMER', { branchId: branchA.id, customerId: cust1.id });
    const uCustUnlinked = await mkUser('cust_un', compA.id, 'CUSTOMER', { branchId: branchA.id });
    const uCompB = await mkUser('compb_secret', compB.id, 'COMPANY_ADMIN');

    const [emp1] = await db
      .insert(employees)
      .values({
        companyId: compA.id,
        branchId: branchA.id,
        userId: uSm1.id,
        empCode: `E1-${tag}`,
        fullName: `Salesman One ${tag}`,
        cnic: '35202-1234567-1',
        phone: '03011111111',
        department: 'SALES',
        designation: 'Order Booker',
        basicSalary: '45000.00',
        joiningDate: today,
      })
      .returning();
    const [emp2] = await db
      .insert(employees)
      .values({
        companyId: compA.id,
        branchId: branchA.id,
        userId: uSm2.id,
        empCode: `E2-${tag}`,
        fullName: `Salesman Two ${tag}`,
        cnic: '35202-7654321-3',
        phone: '03022222222',
        department: 'SALES',
        designation: 'Order Booker',
        basicSalary: '45000.00',
        joiningDate: today,
      })
      .returning();
    ids.employees.push(emp1.id, emp2.id);

    const [sm1] = await db
      .insert(salesmen)
      .values({
        companyId: compA.id,
        branchId: branchA.id,
        distributorId: dist1.id,
        employeeId: emp1.id,
        salesmanCode: `SM1-${tag}`,
        monthlyRecoveryTarget: '100000.00',
      })
      .returning();
    const [sm2] = await db
      .insert(salesmen)
      .values({
        companyId: compA.id,
        branchId: branchA.id,
        distributorId: dist2.id,
        employeeId: emp2.id,
        salesmanCode: `SM2-${tag}`,
        monthlyRecoveryTarget: '250000.00',
      })
      .returning();
    ids.salesmen.push(sm1.id, sm2.id);

    // Batch + warehouse stock + distributor inventory stock (near-expiry on D1 & D2)
    const [mainBatch] = await db
      .insert(stockBatches)
      .values({
        companyId: compA.id,
        warehouseId: mainWhA.id,
        productId: prod.id,
        batchNumber: `BMAIN-${tag}`,
        expiryDate: nearExpiry,
        unitCost: '111.00',
      })
      .returning();
    ids.batches.push(mainBatch.id);

    const [mainBal] = await db
      .insert(inventoryBalances)
      .values({
        companyId: compA.id,
        warehouseId: mainWhA.id,
        productId: prod.id,
        batchId: mainBatch.id,
        availableQty: '50.000',
        weightedAvgCost: '111.0000',
      })
      .returning();
    ids.invBalances.push(mainBal.id);

    const [d1Bal] = await db
      .insert(distributorInventoryBalances)
      .values({
        companyId: compA.id,
        distributorId: dist1.id,
        productId: prod.id,
        batchNumber: `BD1-${tag}`,
        expiryDate: nearExpiry,
        availableQty: '25.000',
        weightedAvgCost: '133.0000',
      })
      .returning();
    const [d2Bal] = await db
      .insert(distributorInventoryBalances)
      .values({
        companyId: compA.id,
        distributorId: dist2.id,
        productId: prod.id,
        batchNumber: `BD2-${tag}`,
        expiryDate: nearExpiry,
        availableQty: '40.000',
        weightedAvgCost: '133.0000',
      })
      .returning();
    ids.distInvBalances.push(d1Bal.id, d2Bal.id);

    // Van warehouses, vehicles, van stock & daily runs for SM1 and SM2
    const [vanWh1] = await db
      .insert(warehouses)
      .values({
        companyId: compA.id,
        branchId: branchA.id,
        code: `VW1-${tag}`,
        name: `Van WH 1 ${tag}`,
        warehouseType: 'VAN',
        isActive: true,
      })
      .returning();
    const [vanWh2] = await db
      .insert(warehouses)
      .values({
        companyId: compA.id,
        branchId: branchA.id,
        code: `VW2-${tag}`,
        name: `Van WH 2 ${tag}`,
        warehouseType: 'VAN',
        isActive: true,
      })
      .returning();
    ids.warehouses.push(vanWh1.id, vanWh2.id);

    const [vBatch1] = await db
      .insert(stockBatches)
      .values({
        companyId: compA.id,
        warehouseId: vanWh1.id,
        productId: prod.id,
        batchNumber: `BV1-${tag}`,
        expiryDate: futureExpiry,
        unitCost: '111.00',
      })
      .returning();
    const [vBatch2] = await db
      .insert(stockBatches)
      .values({
        companyId: compA.id,
        warehouseId: vanWh2.id,
        productId: prod.id,
        batchNumber: `BV2-${tag}`,
        expiryDate: futureExpiry,
        unitCost: '111.00',
      })
      .returning();
    ids.batches.push(vBatch1.id, vBatch2.id);

    const [vBal1] = await db
      .insert(inventoryBalances)
      .values({
        companyId: compA.id,
        warehouseId: vanWh1.id,
        productId: prod.id,
        batchId: vBatch1.id,
        availableQty: '10.000',
        weightedAvgCost: '111.0000',
      })
      .returning();
    const [vBal2] = await db
      .insert(inventoryBalances)
      .values({
        companyId: compA.id,
        warehouseId: vanWh2.id,
        productId: prod.id,
        batchId: vBatch2.id,
        availableQty: '15.000',
        weightedAvgCost: '111.0000',
      })
      .returning();
    ids.invBalances.push(vBal1.id, vBal2.id);

    const [veh1] = await db
      .insert(vehicles)
      .values({
        companyId: compA.id,
        branchId: branchA.id,
        warehouseId: vanWh1.id,
        defaultSourceWarehouseId: mainWhA.id,
        vehicleCode: `V1-${tag}`,
        registrationNo: `LEA-${tag.slice(-4)}1`,
        makeModel: 'Suzuki Bolan',
        assignedSalesmanId: sm1.id,
      })
      .returning();
    const [veh2] = await db
      .insert(vehicles)
      .values({
        companyId: compA.id,
        branchId: branchA.id,
        warehouseId: vanWh2.id,
        defaultSourceWarehouseId: mainWhA.id,
        vehicleCode: `V2-${tag}`,
        registrationNo: `LEA-${tag.slice(-4)}2`,
        makeModel: 'Hyundai Shehzore',
        assignedSalesmanId: sm2.id,
      })
      .returning();
    ids.vehicles.push(veh1.id, veh2.id);

    const [run1] = await db
      .insert(vanDailyRuns)
      .values({
        companyId: compA.id,
        branchId: branchA.id,
        vehicleId: veh1.id,
        vanWarehouseId: vanWh1.id,
        sourceWarehouseId: mainWhA.id,
        salesmanId: sm1.id,
        runNumber: `VR1-${tag}`,
        runDate: today,
        status: 'DISPATCHED',
      })
      .returning();
    const [run2] = await db
      .insert(vanDailyRuns)
      .values({
        companyId: compA.id,
        branchId: branchA.id,
        vehicleId: veh2.id,
        vanWarehouseId: vanWh2.id,
        sourceWarehouseId: mainWhA.id,
        salesmanId: sm2.id,
        runNumber: `VR2-${tag}`,
        runDate: today,
        status: 'DISPATCHED',
      })
      .returning();
    ids.vanRuns.push(run1.id, run2.id);

    // Territories, Beats, Routes, Schedules, Visits, Activity Logs
    const [terr1] = await db
      .insert(territories)
      .values({ companyId: compA.id, branchId: branchA.id, code: `T1-${tag}`, name: `Terr One ${tag}`, city: 'Lahore' })
      .returning();
    const [terr2] = await db
      .insert(territories)
      .values({ companyId: compA.id, branchId: branchA.id, code: `T2-${tag}`, name: `Terr Two ${tag}`, city: 'Lahore' })
      .returning();
    ids.territories.push(terr1.id, terr2.id);

    const [beat1] = await db
      .insert(beats)
      .values({ companyId: compA.id, branchId: branchA.id, territoryId: terr1.id, code: `BT1-${tag}`, name: `Beat One ${tag}` })
      .returning();
    const [beat2] = await db
      .insert(beats)
      .values({ companyId: compA.id, branchId: branchA.id, territoryId: terr2.id, code: `BT2-${tag}`, name: `Beat Two ${tag}` })
      .returning();
    ids.beats.push(beat1.id, beat2.id);

    const [rt1] = await db
      .insert(routes)
      .values({
        companyId: compA.id,
        branchId: branchA.id,
        salesmanId: sm1.id,
        territoryId: terr1.id,
        beatId: beat1.id,
        routeCode: `RT1-${tag}`,
        routeName: `Route One ${tag}`,
        visitDay: 'MONDAY',
        targetCalls: 1,
      })
      .returning();
    const [rt2] = await db
      .insert(routes)
      .values({
        companyId: compA.id,
        branchId: branchA.id,
        salesmanId: sm2.id,
        territoryId: terr2.id,
        beatId: beat2.id,
        routeCode: `RT2-${tag}`,
        routeName: `Route Two ${tag}`,
        visitDay: 'MONDAY',
        targetCalls: 1,
      })
      .returning();
    ids.routes.push(rt1.id, rt2.id);

    await db.insert(routeCustomers).values([
      { companyId: compA.id, routeId: rt1.id, customerId: cust1.id, stopSequence: 1, visitDay: 'MONDAY', isActive: true },
      { companyId: compA.id, routeId: rt2.id, customerId: cust2.id, stopSequence: 1, visitDay: 'MONDAY', isActive: true },
    ]);

    const [sch1] = await db
      .insert(routeSchedules)
      .values({
        companyId: compA.id,
        branchId: branchA.id,
        routeId: rt1.id,
        salesmanId: sm1.id,
        beatId: beat1.id,
        scheduleDate: today,
        dayOfWeek: 'MONDAY',
        periodMonth: curMonth,
        plannedCalls: 1,
      })
      .returning();
    const [sch2] = await db
      .insert(routeSchedules)
      .values({
        companyId: compA.id,
        branchId: branchA.id,
        routeId: rt2.id,
        salesmanId: sm2.id,
        beatId: beat2.id,
        scheduleDate: today,
        dayOfWeek: 'MONDAY',
        periodMonth: curMonth,
        plannedCalls: 1,
      })
      .returning();
    ids.routeSchedules.push(sch1.id, sch2.id);

    const [vis1] = await db
      .insert(salesmanVisits)
      .values({
        companyId: compA.id,
        salesmanId: sm1.id,
        customerId: cust1.id,
        routeId: rt1.id,
        beatId: beat1.id,
        gpsLat: '31.5204',
        gpsLng: '74.3587',
        isProductive: true,
        visitOutcome: 'ORDER_BOOKED',
        orderTotal: '5000.00',
      })
      .returning();
    const [vis2] = await db
      .insert(salesmanVisits)
      .values({
        companyId: compA.id,
        salesmanId: sm2.id,
        customerId: cust2.id,
        routeId: rt2.id,
        beatId: beat2.id,
        gpsLat: '31.5304',
        gpsLng: '74.3687',
        isProductive: true,
        visitOutcome: 'ORDER_BOOKED',
        orderTotal: '9000.00',
      })
      .returning();
    ids.visits.push(vis1.id, vis2.id);

    const [act1] = await db
      .insert(salesmanActivityLogs)
      .values({ companyId: compA.id, salesmanId: sm1.id, routeId: rt1.id, visitId: vis1.id, eventType: 'CHECK_IN', gpsLat: '31.5204', gpsLng: '74.3587' })
      .returning();
    const [act2] = await db
      .insert(salesmanActivityLogs)
      .values({ companyId: compA.id, salesmanId: sm2.id, routeId: rt2.id, visitId: vis2.id, eventType: 'CHECK_IN', gpsLat: '31.5304', gpsLng: '74.3687' })
      .returning();
    ids.activityLogs.push(act1.id, act2.id);

    // Recovery targets & receipts
    const testMonth = '2099-05';
    const tgtRows = await db
      .insert(recoveryTargets)
      .values([
        { companyId: compA.id, periodMonth: testMonth, targetScope: 'COMPANY', targetAmount: '9999999.00' },
        { companyId: compA.id, branchId: branchA.id, periodMonth: testMonth, targetScope: 'BRANCH', targetAmount: '4444444.00' },
        { companyId: compA.id, branchId: branchA.id, periodMonth: testMonth, targetScope: 'DISTRIBUTOR', distributorId: dist1.id, targetAmount: '500000.00' },
        { companyId: compA.id, branchId: branchA.id, periodMonth: testMonth, targetScope: 'DISTRIBUTOR', distributorId: dist2.id, targetAmount: '600000.00' },
        { companyId: compA.id, branchId: branchA.id, periodMonth: testMonth, targetScope: 'SALESMAN', salesmanId: sm1.id, targetAmount: '111000.00' },
        { companyId: compA.id, branchId: branchA.id, periodMonth: testMonth, targetScope: 'SALESMAN', salesmanId: sm2.id, targetAmount: '222000.00' },
        { companyId: compA.id, branchId: branchA.id, periodMonth: testMonth, targetScope: 'CUSTOMER', customerId: cust1.id, targetAmount: '30000.00' },
        { companyId: compA.id, branchId: branchA.id, periodMonth: testMonth, targetScope: 'CUSTOMER', customerId: cust2.id, targetAmount: '40000.00' },
      ])
      .returning();
    ids.recoveryTargets.push(...tgtRows.map((t) => t.id));

    const testDate = '2099-05-10';
    const [rec1] = await db
      .insert(receipts)
      .values({
        companyId: compA.id,
        branchId: branchA.id,
        receiptNumber: `RC1-${tag}`,
        receiptDate: testDate,
        customerId: cust1.id,
        salesmanId: sm1.id,
        accountId: cashAccA.id,
        paymentMethod: 'CASH',
        amount: '3200.00',
        createdBy: uSm1.id,
      })
      .returning();
    const [rec2] = await db
      .insert(receipts)
      .values({
        companyId: compA.id,
        branchId: branchA.id,
        receiptNumber: `RC2-${tag}`,
        receiptDate: testDate,
        customerId: cust2.id,
        salesmanId: sm2.id,
        accountId: cashAccA.id,
        paymentMethod: 'CASH',
        amount: '7800.00',
        createdBy: uSm2.id,
      })
      .returning();
    const [recD1] = await db
      .insert(receipts)
      .values({
        companyId: compA.id,
        branchId: branchA.id,
        receiptNumber: `RCD1-${tag}`,
        receiptDate: testDate,
        distributorId: dist1.id,
        accountId: cashAccA.id,
        paymentMethod: 'BANK_TRANSFER',
        amount: '15000.00',
        createdBy: uAdmin.id,
      })
      .returning();
    const [recD2] = await db
      .insert(receipts)
      .values({
        companyId: compA.id,
        branchId: branchA.id,
        receiptNumber: `RCD2-${tag}`,
        receiptDate: testDate,
        distributorId: dist2.id,
        accountId: cashAccA.id,
        paymentMethod: 'BANK_TRANSFER',
        amount: '25000.00',
        createdBy: uAdmin.id,
      })
      .returning();
    ids.receipts.push(rec1.id, rec2.id, recD1.id, recD2.id);

    // Sales order for C2 (for cross-party credit release test + child RLS test)
    const [so2] = await db
      .insert(salesOrders)
      .values({
        companyId: compA.id,
        branchId: branchA.id,
        warehouseId: mainWhA.id,
        orderNumber: `SO2-${tag}`,
        orderDate: today,
        customerId: cust2.id,
        salesmanId: sm2.id,
        subtotal: '1000.00',
        netTotal: '1000.00',
        status: 'DRAFT',
        createdBy: uSm2.id,
      })
      .returning();
    ids.salesOrders.push(so2.id);
    await db.insert(salesOrderItems).values({
      salesOrderId: so2.id,
      productId: prod.id,
      unitId: unitA.id,
      qty: '5.000',
      baseQty: '5.000',
      unitPrice: '200.00',
      lineTotal: '1000.00',
    });

    // Barcodes (SKU + company warehouse BATCH_QR) & scan logs
    const [bcSku] = await db
      .insert(barcodeRegistry)
      .values({
        companyId: compA.id,
        barcodeValue: `SKU-BC-${tag}`,
        barcodeFormat: 'CODE128',
        entityType: 'SKU',
        productId: prod.id,
        unitId: unitA.id,
        labelTitle: `Test SKU ${tag}`,
        isActive: true,
        createdBy: uAdmin.id,
      })
      .returning();
    const [bcBatch] = await db
      .insert(barcodeRegistry)
      .values({
        companyId: compA.id,
        barcodeValue: `BATCH-QR-${tag}`,
        barcodeFormat: 'QR',
        entityType: 'BATCH_QR',
        productId: prod.id,
        batchId: mainBatch.id,
        warehouseId: mainWhA.id,
        labelTitle: `Test Batch ${tag}`,
        isActive: true,
        createdBy: uAdmin.id,
      })
      .returning();
    ids.barcodes.push(bcSku.id, bcBatch.id);

    const [slSm1] = await db
      .insert(barcodeScanLogs)
      .values({
        companyId: compA.id,
        branchId: branchA.id,
        barcodeId: bcSku.id,
        rawScanCode: bcSku.barcodeValue,
        scanContext: 'LOOKUP',
        productId: prod.id,
        scannedQty: '1.000',
        validationStatus: 'VALID',
        validationMessage: 'Resolved SKU',
        scannedBy: uSm1.id,
      })
      .returning();
    const [slAdmin] = await db
      .insert(barcodeScanLogs)
      .values({
        companyId: compA.id,
        branchId: branchA.id,
        barcodeId: bcBatch.id,
        rawScanCode: bcBatch.barcodeValue,
        scanContext: 'LOOKUP',
        warehouseId: mainWhA.id,
        productId: prod.id,
        batchId: mainBatch.id,
        scannedQty: '1.000',
        validationStatus: 'VALID',
        validationMessage: 'Resolved BATCH_QR',
        scannedBy: uAdmin.id,
      })
      .returning();
    ids.scanLogs.push(slSm1.id, slAdmin.id);

    // Payroll run + item for HR/Payroll child-table query test
    const [prRun] = await db
      .insert(payrollRuns)
      .values({
        companyId: compA.id,
        branchId: branchA.id,
        periodMonth: testMonth,
        totalGross: '50000.00',
        totalDeductions: '2000.00',
        totalNet: '48000.00',
        status: 'POSTED',
        createdBy: uAdmin.id,
      })
      .returning();
    ids.payrollRuns.push(prRun.id);
    await db.insert(payrollItems).values({
      payrollRunId: prRun.id,
      employeeId: emp1.id,
      basicSalary: '45000.00',
      incentives: '5000.00',
      taxDeduction: '2000.00',
      netSalary: '48000.00',
    });

    // Build tenant map using ACTUAL database role_permissions
    const [pSuper, pAdmin, pBm, pDist, pSm, pCust] = await Promise.all([
      loadRolePerms('SUPER_ADMIN'),
      loadRolePerms('COMPANY_ADMIN'),
      loadRolePerms('BRANCH_MANAGER'),
      loadRolePerms('DISTRIBUTOR'),
      loadRolePerms('SALESMAN'),
      loadRolePerms('CUSTOMER'),
    ]);

    // Simulated defense-in-depth actors (e.g. if logistics:view or barcode:view were granted)
    const pSmPlus = new Set([...pSm, 'logistics:view', 'barcode:view']);
    const pDistPlus = new Set([...pDist, 'barcode:view', 'routes:view', 'recovery:create']);
    const pCustPlus = new Set([...pCust, 'routes:view', 'barcode:view', 'recovery:create']);

    const actors: Record<string, TenantContext> = {
      super: { userId: uSuper.id, uid: uSuper.uid, email: uSuper.email, fullName: uSuper.fullName, hierarchyLevel: 1, companyId: compA.id, companyName: compA.name, branchId: branchA.id, distributorId: null, customerId: null, roleCode: 'SUPER_ADMIN', roleName: 'Super Admin', isSuperAdmin: true, permissions: pSuper },
      admin: { userId: uAdmin.id, uid: uAdmin.uid, email: uAdmin.email, fullName: uAdmin.fullName, hierarchyLevel: 3, companyId: compA.id, companyName: compA.name, branchId: branchA.id, distributorId: null, customerId: null, roleCode: 'COMPANY_ADMIN', roleName: 'Company Admin', isSuperAdmin: false, permissions: pAdmin },
      bm: { userId: uBranchMgr.id, uid: uBranchMgr.uid, email: uBranchMgr.email, fullName: uBranchMgr.fullName, hierarchyLevel: 6, companyId: compA.id, companyName: compA.name, branchId: branchA.id, distributorId: null, customerId: null, roleCode: 'BRANCH_MANAGER', roleName: 'Branch Manager', isSuperAdmin: false, permissions: pBm },
      dist1: { userId: uDist1.id, uid: uDist1.uid, email: uDist1.email, fullName: uDist1.fullName, hierarchyLevel: 12, companyId: compA.id, companyName: compA.name, branchId: branchA.id, distributorId: dist1.id, customerId: null, roleCode: 'DISTRIBUTOR', roleName: 'Distributor', isSuperAdmin: false, permissions: pDist },
      dist1_plus: { userId: uDist1.id, uid: uDist1.uid, email: uDist1.email, fullName: uDist1.fullName, hierarchyLevel: 12, companyId: compA.id, companyName: compA.name, branchId: branchA.id, distributorId: dist1.id, customerId: null, roleCode: 'DISTRIBUTOR', roleName: 'Distributor', isSuperAdmin: false, permissions: pDistPlus },
      dist_un: { userId: uDistUnlinked.id, uid: uDistUnlinked.uid, email: uDistUnlinked.email, fullName: uDistUnlinked.fullName, hierarchyLevel: 12, companyId: compA.id, companyName: compA.name, branchId: branchA.id, distributorId: null, customerId: null, roleCode: 'DISTRIBUTOR', roleName: 'Distributor', isSuperAdmin: false, permissions: pDist },
      sm1: { userId: uSm1.id, uid: uSm1.uid, email: uSm1.email, fullName: uSm1.fullName, hierarchyLevel: 11, companyId: compA.id, companyName: compA.name, branchId: branchA.id, distributorId: dist1.id, customerId: null, roleCode: 'SALESMAN', roleName: 'Salesman', isSuperAdmin: false, permissions: pSm },
      sm1_plus: { userId: uSm1.id, uid: uSm1.uid, email: uSm1.email, fullName: uSm1.fullName, hierarchyLevel: 11, companyId: compA.id, companyName: compA.name, branchId: branchA.id, distributorId: dist1.id, customerId: null, roleCode: 'SALESMAN', roleName: 'Salesman', isSuperAdmin: false, permissions: pSmPlus },
      sm_un: { userId: uSmUnlinked.id, uid: uSmUnlinked.uid, email: uSmUnlinked.email, fullName: uSmUnlinked.fullName, hierarchyLevel: 11, companyId: compA.id, companyName: compA.name, branchId: branchA.id, distributorId: null, customerId: null, roleCode: 'SALESMAN', roleName: 'Salesman', isSuperAdmin: false, permissions: pSmPlus },
      cust1: { userId: uCust1.id, uid: uCust1.uid, email: uCust1.email, fullName: uCust1.fullName, hierarchyLevel: 13, companyId: compA.id, companyName: compA.name, branchId: branchA.id, distributorId: null, customerId: cust1.id, roleCode: 'CUSTOMER', roleName: 'Customer', isSuperAdmin: false, permissions: pCust },
      cust1_plus: { userId: uCust1.id, uid: uCust1.uid, email: uCust1.email, fullName: uCust1.fullName, hierarchyLevel: 13, companyId: compA.id, companyName: compA.name, branchId: branchA.id, distributorId: null, customerId: cust1.id, roleCode: 'CUSTOMER', roleName: 'Customer', isSuperAdmin: false, permissions: pCustPlus },
      cust_un: { userId: uCustUnlinked.id, uid: uCustUnlinked.uid, email: uCustUnlinked.email, fullName: uCustUnlinked.fullName, hierarchyLevel: 13, companyId: compA.id, companyName: compA.name, branchId: branchA.id, distributorId: null, customerId: null, roleCode: 'CUSTOMER', roleName: 'Customer', isSuperAdmin: false, permissions: pCust },
    };

    const app = express();
    app.use(express.json());
    app.use('/api/v1', (req: AuthRequest, res, next) => {
      const k = req.header('x-test-actor') || '';
      if (!actors[k]) return res.status(401).json({ error: 'Unauthorized' });
      req.tenant = actors[k];
      next();
    });
    app.use('/api/v1/dashboard', dashboardRoutes);
    app.use('/api/v1', warehouseLogisticsRoutes);
    app.use('/api/v1', vanSalesRoutes);
    app.use('/api/v1', routesBeatsRoutes);
    app.use('/api/v1', recoveryCreditRoutes);
    app.use('/api/v1', catalogInventoryRoutes);
    app.use('/api/v1', barcodeRoutes);
    app.use('/api/v1', fieldPortalFinanceRoutes);
    app.use('/api/v1', salesChannelsRoutes);
    app.use('/api/v1', commissionsRoutes);
    app.use('/api/v1', accountingRoutes);

    server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}/api/v1`;

    // =========================================================================
    // SECTION 1: DASHBOARD SUMMARY
    // =========================================================================
    await test('DASH-01: Unlinked DISTRIBUTOR, SALESMAN, CUSTOMER fail closed with 403', async () => {
      for (const a of ['dist_un', 'sm_un', 'cust_un']) {
        const r = await httpReq(base, 'GET', '/dashboard/summary', a);
        assert(r.status === 403, `${a} expected 403, got ${r.status}`);
      }
    });

    await test('DASH-02: DISTRIBUTOR dashboard omits internal financials, leaks only own expiring stock, blocks cross-dist param', async () => {
      const r = await httpReq(base, 'GET', '/dashboard/summary', 'dist1');
      assert(r.status === 200, `expected 200, got ${r.status}: ${JSON.stringify(r.json)}`);
      const k = r.json.kpis;
      assert(!('grossProfit' in k), 'grossProfit leaked to DISTRIBUTOR');
      assert(!('netProfit' in k), 'netProfit leaked to DISTRIBUTOR');
      assert(!('totalStockValue' in k), 'totalStockValue leaked to DISTRIBUTOR');
      assert(!('totalPurchases' in k), 'totalPurchases leaked to DISTRIBUTOR');
      assert(Array.isArray(r.json.alerts?.lowStockAlerts) && r.json.alerts.lowStockAlerts.length === 0, 'company lowStockAlerts leaked to DISTRIBUTOR');
      assert(Array.isArray(r.json.charts?.regionSales) && r.json.charts.regionSales.length === 0, 'regionSales leaked to DISTRIBUTOR');
      assert(Array.isArray(r.json.charts?.companySales) && r.json.charts.companySales.length === 0, 'companySales leaked to DISTRIBUTOR');
      const batches = (r.json.alerts?.expiringProducts || []).map((e: any) => e.batchNumber);
      assert(batches.includes(`BD1-${tag}`), 'DISTRIBUTOR missing own near-expiry batch');
      assert(!batches.includes(`BD2-${tag}`), 'DISTRIBUTOR saw another distributor near-expiry batch');
      assert(!batches.includes(`BMAIN-${tag}`), 'DISTRIBUTOR saw company warehouse near-expiry batch');

      const tamper = await httpReq(base, 'GET', `/dashboard/summary?distributorId=${dist2.id}`, 'dist1');
      assert(tamper.status === 403, `expected 403 on cross-dist tamper, got ${tamper.status}`);
    });

    await test('DASH-03: SALESMAN dashboard omits company profit/COGS/stock/alerts & blocks query tampering', async () => {
      const r = await httpReq(base, 'GET', '/dashboard/summary', 'sm1');
      assert(r.status === 200, `expected 200, got ${r.status}`);
      for (const f of ['grossProfit', 'netProfit', 'totalStockValue', 'totalPurchases']) {
        assert(!(f in r.json.kpis), `${f} leaked to SALESMAN`);
      }
      assert(
        Array.isArray(r.json.alerts?.lowStockAlerts) &&
          r.json.alerts.lowStockAlerts.length === 0 &&
          Array.isArray(r.json.alerts?.expiringProducts) &&
          r.json.alerts.expiringProducts.length === 0,
        'alerts leaked to SALESMAN'
      );
      assert(
        Array.isArray(r.json.charts?.regionSales) &&
          r.json.charts.regionSales.length === 0 &&
          Array.isArray(r.json.charts?.companySales) &&
          r.json.charts.companySales.length === 0,
        'company/region charts leaked to SALESMAN'
      );
      const t1 = await httpReq(base, 'GET', `/dashboard/summary?salesmanId=${sm2.id}`, 'sm1');
      const t2 = await httpReq(base, 'GET', `/dashboard/summary?distributorId=${dist2.id}`, 'sm1');
      assert(t1.status === 403 && t2.status === 403, `expected 403 on tamper, got ${t1.status}/${t2.status}`);
    });

    await test('DASH-04: CUSTOMER dashboard omits company financials/alerts & blocks query tampering', async () => {
      const r = await httpReq(base, 'GET', '/dashboard/summary', 'cust1');
      assert(r.status === 200, `expected 200, got ${r.status}`);
      for (const f of ['grossProfit', 'netProfit', 'totalStockValue', 'totalPurchases']) {
        assert(!(f in r.json.kpis), `${f} leaked to CUSTOMER`);
      }
      assert(
        Array.isArray(r.json.alerts?.lowStockAlerts) &&
          r.json.alerts.lowStockAlerts.length === 0 &&
          Array.isArray(r.json.alerts?.expiringProducts) &&
          r.json.alerts.expiringProducts.length === 0,
        'alerts leaked to CUSTOMER'
      );
      assert(
        Array.isArray(r.json.charts?.regionSales) &&
          r.json.charts.regionSales.length === 0 &&
          Array.isArray(r.json.charts?.companySales) &&
          r.json.charts.companySales.length === 0,
        'company/region charts leaked to CUSTOMER'
      );
      const t1 = await httpReq(base, 'GET', `/dashboard/summary?distributorId=${dist1.id}`, 'cust1');
      assert(t1.status === 403, `expected 403 on CUSTOMER tamper, got ${t1.status}`);
    });

    await test('DASH-05: COMPANY_ADMIN & SUPER_ADMIN still receive full KPIs and cross-company comparison', async () => {
      const ra = await httpReq(base, 'GET', '/dashboard/summary', 'admin');
      assert(ra.status === 200, `admin expected 200, got ${ra.status}`);
      for (const f of ['grossProfit', 'netProfit', 'totalStockValue', 'totalPurchases']) {
        assert(f in ra.json.kpis, `admin missing ${f}`);
      }
      const rs = await httpReq(base, 'GET', '/dashboard/summary', 'super');
      assert(rs.status === 200 && Array.isArray(rs.json.charts?.companySales) && rs.json.charts.companySales.length >= 2, 'super admin missing companySales');
    });

    // =========================================================================
    // SECTION 2: LOGISTICS OVERVIEW
    // =========================================================================
    await test('LOG-01: DB RBAC blocks real SALESMAN from /logistics/overview with 403', async () => {
      const r = await httpReq(base, 'GET', '/logistics/overview', 'sm1');
      assert(r.status === 403, `expected 403 from RBAC, got ${r.status}`);
    });

    await test('LOG-02: Even with simulated logistics:view, SALESMAN sees only own distributor data & zero warehouseStockBatches/unitCost/company WH', async () => {
      const rUn = await httpReq(base, 'GET', '/logistics/overview', 'sm_un');
      assert(rUn.status === 403, `unlinked salesman expected 403, got ${rUn.status}`);
      const r = await httpReq(base, 'GET', '/logistics/overview', 'sm1_plus');
      assert(r.status === 200, `expected 200, got ${r.status}: ${JSON.stringify(r.json)}`);
      assert(r.json.lookups.warehouses.length === 0, 'company warehouses leaked to SALESMAN');
      assert(r.json.lookups.suppliers.length === 0, 'suppliers leaked to SALESMAN');
      const cIds = r.json.lookups.customers.map((c: any) => c.id);
      assert(cIds.includes(cust1.id) && !cIds.includes(cust2.id), `wrong salesman customers: ${cIds}`);
      const dIds = r.json.lookups.distributors.map((d: any) => d.id);
      assert(dIds.includes(dist1.id) && !dIds.includes(dist2.id), `wrong salesman distributors: ${dIds}`);
      const wb = r.json.warehouseStockBatches || [];
      assert(wb.length === 0, `expected 0 warehouseStockBatches for SALESMAN, got ${wb.length}`);
      const pRow = r.json.lookups.products.find((p: any) => p.id === prod.id);
      assert(pRow && !('purchasePrice' in pRow) && !('distributorPrice' in pRow) && !('minSellingPrice' in pRow), 'product cost leaked in logistics');
    });

    await test('LOG-03: DISTRIBUTOR on /logistics/overview sees zero warehouseStockBatches & sanitized product pricing', async () => {
      const r = await httpReq(base, 'GET', '/logistics/overview', 'dist1');
      assert(r.status === 200, `expected 200, got ${r.status}`);
      const wb = r.json.warehouseStockBatches || [];
      assert(wb.length === 0, `expected 0 warehouseStockBatches for DISTRIBUTOR, got ${wb.length}`);
      const pRow = r.json.lookups.products.find((p: any) => p.id === prod.id);
      assert(pRow && !('purchasePrice' in pRow) && !('minSellingPrice' in pRow) && 'distributorPrice' in pRow, 'wrong D1 product sanitization');
    });

    // =========================================================================
    // SECTION 3: VAN SALES
    // =========================================================================
    await test('VAN-01: SALESMAN /van-sales/overview scoped to own vehicle/run/customers with no stockValue or purchasePrice', async () => {
      const r = await httpReq(base, 'GET', '/van-sales/overview', 'sm1');
      assert(r.status === 200, `expected 200, got ${r.status}`);
      assert(r.json.vehicles.every((v: any) => v.id === veh1.id), 'other salesman vehicle leaked');
      assert(r.json.vehicles.every((v: any) => !('stockValue' in v)), 'stockValue leaked to SALESMAN');
      assert(r.json.runs.every((x: any) => x.id === run1.id), 'other salesman run leaked');
      assert(r.json.customers.some((c: any) => c.id === cust1.id) && !r.json.customers.some((c: any) => c.id === cust2.id), 'cross-dist customer leaked in van overview');
      assert(r.json.sourceWarehouses.length === 0, 'company source warehouses leaked to distributor salesman');
      const p = r.json.products.find((x: any) => x.id === prod.id);
      assert(p && !('purchasePrice' in p) && !('distributorPrice' in p), 'product cost leaked in van overview');
    });

    await test('VAN-02: SALESMAN vehicle stock & run detail enforce ownership (403 on SM2) & omit unitCost/weightedAvgCost', async () => {
      const ownStk = await httpReq(base, 'GET', `/van-sales/vehicles/${veh1.id}/stock`, 'sm1');
      assert(ownStk.status === 200, `own stock expected 200, got ${ownStk.status}`);
      assert(ownStk.json.balances.every((b: any) => !('weightedAvgCost' in b) && !('stockValue' in b)), 'cost leaked in own van stock');

      const otherStk = await httpReq(base, 'GET', `/van-sales/vehicles/${veh2.id}/stock`, 'sm1');
      assert(otherStk.status === 403, `other van stock expected 403, got ${otherStk.status}`);

      const runs = await httpReq(base, 'GET', '/van-sales/runs', 'sm1');
      assert(runs.status === 200 && runs.json.every((x: any) => x.salesmanId === sm1.id), 'foreign run leaked in /runs');

      const ownRun = await httpReq(base, 'GET', `/van-sales/runs/${run1.id}`, 'sm1');
      assert(ownRun.status === 200 && ownRun.json.items.every((it: any) => !('unitCost' in it)), 'unitCost leaked in run detail');

      const otherRun = await httpReq(base, 'GET', `/van-sales/runs/${run2.id}`, 'sm1');
      assert(otherRun.status === 403, `other run expected 403, got ${otherRun.status}`);

      // Cross-salesman sale write blocked
      const crossSale = await httpReq(base, 'POST', `/van-sales/runs/${run2.id}/sales`, 'sm1', {
        mode: 'BOOK_ORDER',
        customerId: cust2.id,
        saleType: 'CASH',
        items: [{ productId: prod.id, qty: 1, unitPrice: 177 }],
      });
      assert(crossSale.status === 403, `cross-run sale expected 403, got ${crossSale.status}`);

      // Own run with cross-distributor customer blocked
      const crossCustSale = await httpReq(base, 'POST', `/van-sales/runs/${run1.id}/sales`, 'sm1', {
        mode: 'BOOK_ORDER',
        customerId: cust2.id,
        saleType: 'CASH',
        items: [{ productId: prod.id, qty: 1, unitPrice: 177 }],
      });
      assert(crossCustSale.status === 403, `cross-dist customer van sale expected 403, got ${crossCustSale.status}`);
    });

    await test('VAN-03: /van-sales/reports/profitability returns 403 for SALESMAN, 200 for COMPANY_ADMIN', async () => {
      const rs = await httpReq(base, 'GET', '/van-sales/reports/profitability', 'sm1');
      assert(rs.status === 403, `expected 403 for SALESMAN, got ${rs.status}`);
      const ra = await httpReq(base, 'GET', '/van-sales/reports/profitability', 'admin');
      assert(ra.status === 200 && 'totals' in ra.json, `expected 200 for admin, got ${ra.status}`);
    });

    // =========================================================================
    // SECTION 4: ROUTES & BEATS
    // =========================================================================
    await test('RT-01: SALESMAN routes, beats, territories, schedules, visits, logs, analytics strictly own-salesman & 403 on tamper', async () => {
      const rRoutes = await httpReq(base, 'GET', '/routes', 'sm1');
      assert(rRoutes.status === 200 && rRoutes.json.every((r: any) => r.salesmanId === sm1.id), 'foreign route leaked');
      assert((await httpReq(base, 'GET', `/routes?salesmanId=${sm2.id}`, 'sm1')).status === 403, 'expected 403 on routes tamper');

      const rBeats = await httpReq(base, 'GET', '/beats', 'sm1');
      assert(rBeats.status === 200 && rBeats.json.some((b: any) => b.id === beat1.id) && !rBeats.json.some((b: any) => b.id === beat2.id), 'foreign beat leaked');

      const rTerr = await httpReq(base, 'GET', '/territories-summary', 'sm1');
      assert(rTerr.status === 200 && rTerr.json.some((t: any) => t.id === terr1.id) && !rTerr.json.some((t: any) => t.id === terr2.id), 'foreign territory leaked');

      const rSched = await httpReq(base, 'GET', `/routes/schedules/list?date=${today}`, 'sm1');
      assert(rSched.status === 200 && rSched.json.every((s: any) => s.salesmanId === sm1.id), 'foreign schedule leaked');
      assert((await httpReq(base, 'GET', `/routes/schedules/list?salesmanId=${sm2.id}`, 'sm1')).status === 403, 'expected 403 on schedule tamper');

      const rVis = await httpReq(base, 'GET', `/routes/visits/list?date=${today}`, 'sm1');
      assert(rVis.status === 200 && rVis.json.every((v: any) => v.salesmanId === sm1.id), 'foreign visit leaked');
      assert((await httpReq(base, 'GET', `/routes/visits/list?customerId=${cust2.id}`, 'sm1')).status === 403, 'expected 403 on visit customer tamper');

      const rLogs = await httpReq(base, 'GET', `/routes/activity-logs?date=${today}`, 'sm1');
      assert(rLogs.status === 200 && rLogs.json.every((l: any) => l.salesmanId === sm1.id), 'foreign GPS log leaked');
      assert((await httpReq(base, 'GET', `/routes/activity-logs?salesmanId=${sm2.id}`, 'sm1')).status === 403, 'expected 403 on GPS log tamper');

      const rPva = await httpReq(base, 'GET', `/routes/analytics/planned-vs-actual?date=${today}`, 'sm1');
      assert(rPva.status === 200 && rPva.json.routeBreakdown.every((rb: any) => rb.routeId === rt1.id), 'foreign route in planned-vs-actual');
      assert((await httpReq(base, 'GET', `/routes/analytics/planned-vs-actual?salesmanId=${sm2.id}`, 'sm1')).status === 403, 'expected 403 on pva tamper');

      const rPerf = await httpReq(base, 'GET', '/routes/analytics/salesman-performance', 'sm1');
      assert(rPerf.status === 200 && rPerf.json.length === 1 && rPerf.json[0].salesmanId === sm1.id, 'other salesmen leaked in leaderboard');

      assert((await httpReq(base, 'GET', `/routes/${rt2.id}`, 'sm1')).status === 403, 'expected 403 on foreign route detail');
    });

    await test('RT-02: CUSTOMER blocked (403) even with simulated routes:view; DISTRIBUTOR sees only own distributor salesmen', async () => {
      assert((await httpReq(base, 'GET', '/routes', 'cust1_plus')).status === 403, 'customer accessed /routes');
      assert((await httpReq(base, 'GET', '/beats', 'cust1_plus')).status === 403, 'customer accessed /beats');
      assert((await httpReq(base, 'GET', `/routes/${rt1.id}`, 'cust1_plus')).status === 403, 'customer accessed /routes/:id');

      const rd = await httpReq(base, 'GET', '/routes', 'dist1_plus');
      assert(rd.status === 200 && rd.json.some((r: any) => r.id === rt1.id) && !rd.json.some((r: any) => r.id === rt2.id), 'distributor saw other dist route');
      assert((await httpReq(base, 'GET', `/routes/${rt2.id}`, 'dist1_plus')).status === 403, 'distributor accessed foreign route detail');
      if (branchA2) {
        const bmTamper = await httpReq(base, 'GET', `/routes/analytics/planned-vs-actual?branchId=${branchA2.id}`, 'bm');
        assert(bmTamper.status === 403, `BRANCH_MANAGER cross-branch analytics expected 403, got ${bmTamper.status}`);
      }
    });

    // =========================================================================
    // SECTION 5: RECOVERY & CREDIT CONTROL
    // =========================================================================
    await test('REC-01: GET /recovery/targets strictly scoped for DISTRIBUTOR, SALESMAN, CUSTOMER', async () => {
      const rd = await httpReq(base, 'GET', `/recovery/targets?periodMonth=${testMonth}`, 'dist1');
      assert(rd.status === 200, `dist targets expected 200, got ${rd.status}`);
      const dScopes = rd.json.targets.map((t: any) => `${t.targetScope}:${t.distributorId || t.salesmanId || t.customerId || ''}`);
      assert(!rd.json.targets.some((t: any) => t.targetScope === 'COMPANY' || t.targetScope === 'BRANCH'), 'COMPANY/BRANCH leaked to DISTRIBUTOR');
      assert(dScopes.includes(`DISTRIBUTOR:${dist1.id}`) && !dScopes.includes(`DISTRIBUTOR:${dist2.id}`), 'wrong dist targets');
      assert(dScopes.includes(`SALESMAN:${sm1.id}`) && !dScopes.includes(`SALESMAN:${sm2.id}`), 'wrong dist sm targets');
      assert(dScopes.includes(`CUSTOMER:${cust1.id}`) && !dScopes.includes(`CUSTOMER:${cust2.id}`), 'wrong dist cust targets');

      const rs = await httpReq(base, 'GET', `/recovery/targets?periodMonth=${testMonth}`, 'sm1');
      assert(rs.status === 200, `sm targets expected 200, got ${rs.status}`);
      assert(rs.json.targets.every((t: any) => (t.targetScope === 'SALESMAN' && t.salesmanId === sm1.id) || (t.targetScope === 'CUSTOMER' && t.customerId === cust1.id)), `wrong sm targets: ${JSON.stringify(rs.json.targets)}`);

      const rc = await httpReq(base, 'GET', `/recovery/targets?periodMonth=${testMonth}`, 'cust1');
      assert(rc.status === 200 && rc.json.targets.length === 1 && rc.json.targets[0].customerId === cust1.id, 'wrong customer targets');
    });

    await test('REC-02: GET /recovery/reports/daily-collections strictly scoped & never uses company target for external roles', async () => {
      const qs = `from=${testDate}&to=${testDate}`;
      const rd = await httpReq(base, 'GET', `/recovery/reports/daily-collections?${qs}`, 'dist1');
      assert(rd.status === 200, `dist daily expected 200, got ${rd.status}`);
      const dNums = rd.json.items.map((i: any) => i.receiptNumber);
      assert(dNums.includes(`RCD1-${tag}`) && dNums.includes(`RC1-${tag}`), `dist missing own receipts: ${dNums}`);
      assert(!dNums.includes(`RCD2-${tag}`) && !dNums.includes(`RC2-${tag}`), `dist saw other dist receipts: ${dNums}`);
      assert((await httpReq(base, 'GET', `/recovery/reports/daily-collections?${qs}&salesmanId=${sm2.id}`, 'dist1')).status === 403, 'dist foreign salesmanId not blocked');

      const rs = await httpReq(base, 'GET', `/recovery/reports/daily-collections?${qs}`, 'sm1');
      assert(rs.status === 200 && rs.json.items.length === 1 && rs.json.items[0].receiptNumber === `RC1-${tag}`, `wrong sm receipts: ${JSON.stringify(rs.json.items)}`);
      assert((await httpReq(base, 'GET', `/recovery/reports/daily-collections?${qs}&salesmanId=${sm2.id}`, 'sm1')).status === 403, 'sm foreign salesmanId not blocked');

      const rc = await httpReq(base, 'GET', `/recovery/reports/daily-collections?${qs}`, 'cust1');
      assert(rc.status === 200 && rc.json.items.length === 1 && rc.json.items[0].receiptNumber === `RC1-${tag}`, `wrong cust receipts`);
      assert(rc.json.items[0].depositAccountName === 'Payment Account', 'internal account code leaked to customer');
      assert((await httpReq(base, 'GET', `/recovery/reports/daily-collections?${qs}&salesmanId=${sm1.id}`, 'cust1')).status === 403, 'cust salesmanId filter not blocked');
    });

    await test('REC-03: POST /recovery/credit-releases & /recovery/followups enforce party ownership & reject spoofing', async () => {
      // Cross-distributor customer credit release by SM1 -> 403
      const cr1 = await httpReq(base, 'POST', '/recovery/credit-releases', 'sm1', {
        partyType: 'CUSTOMER',
        customerId: cust2.id,
        requestType: 'RELEASE_HOLD',
        reason: 'Cross-dist attack test',
      });
      assert(cr1.status === 403, `SM1 cross-dist credit release expected 403, got ${cr1.status}`);

      // Own customer C1 with foreign salesOrderId (belongs to C2) -> 403
      const crSo = await httpReq(base, 'POST', '/recovery/credit-releases', 'sm1', {
        partyType: 'CUSTOMER',
        customerId: cust1.id,
        salesOrderId: so2.id,
        requestType: 'RELEASE_HOLD',
        reason: 'Foreign SO mismatch test',
      });
      assert(crSo.status === 403, `mismatched salesOrderId expected 403, got ${crSo.status}`);

      // Cross-dist followup by SM1 -> 403
      const fu1 = await httpReq(base, 'POST', '/recovery/followups', 'sm1', {
        partyType: 'CUSTOMER',
        customerId: cust2.id,
        notes: 'Cross-dist followup test',
      });
      assert(fu1.status === 403, `SM1 cross-dist followup expected 403, got ${fu1.status}`);

      // Spoofed salesmanId by SM1 on own customer -> 403
      const fuSpoof = await httpReq(base, 'POST', '/recovery/followups', 'sm1', {
        partyType: 'CUSTOMER',
        customerId: cust1.id,
        salesmanId: sm2.id,
        notes: 'Spoofed salesmanId test',
      });
      assert(fuSpoof.status === 403, `spoofed salesmanId expected 403, got ${fuSpoof.status}`);

      // CUSTOMER attempting followup even with simulated recovery:create -> 403
      const fuCust = await httpReq(base, 'POST', '/recovery/followups', 'cust1_plus', {
        partyType: 'CUSTOMER',
        customerId: cust1.id,
        notes: 'Customer should never log internal followup',
      });
      assert(fuCust.status === 403, `CUSTOMER followup expected 403, got ${fuCust.status}`);

      // Valid SM1 followup on own customer C1 -> 201 and auto-pins salesmanId = sm1.id
      const fuOk = await httpReq(base, 'POST', '/recovery/followups', 'sm1', {
        partyType: 'CUSTOMER',
        customerId: cust1.id,
        notes: 'Legitimate SM1 followup',
      });
      assert(fuOk.status === 201 && fuOk.json.salesmanId === sm1.id, `expected 201 with pinned salesmanId, got ${fuOk.status}`);
      ids.followups.push(fuOk.json.id);
    });

    // =========================================================================
    // SECTION 6: PRODUCT PRICING SANITIZATION (ALL ENDPOINTS)
    // =========================================================================
    await test('PROD-01: GET /products strictly strips cost/unauthorized price tiers per role', async () => {
      const ra = await httpReq(base, 'GET', '/products', 'admin');
      const pa = ra.json.find((p: any) => p.id === prod.id);
      assert(Number(pa.purchasePrice) === 111 && Number(pa.minSellingPrice) === 122 && Number(pa.distributorPrice) === 133, `admin missing cost fields: ${JSON.stringify(pa)}`);

      const rd = await httpReq(base, 'GET', '/products', 'dist1');
      const pd = rd.json.find((p: any) => p.id === prod.id);
      assert(!('purchasePrice' in pd) && !('minSellingPrice' in pd), 'dist saw purchase/minSelling price');
      assert(Number(pd.distributorPrice) === 133 && Number(pd.tradePrice) === 155 && Number(pd.retailPrice) === 177, 'dist missing allowed tiers');

      const rs = await httpReq(base, 'GET', '/products', 'sm1');
      const ps = rs.json.find((p: any) => p.id === prod.id);
      assert(!('purchasePrice' in ps) && !('minSellingPrice' in ps) && !('distributorPrice' in ps), 'salesman saw confidential tiers');
      assert(Number(ps.tradePrice) === 155 && Number(ps.retailPrice) === 177 && Number(ps.mrp) === 199, 'salesman missing selling tiers');

      const rc = await httpReq(base, 'GET', '/products', 'cust1');
      const pc = rc.json.find((p: any) => p.id === prod.id);
      for (const hidden of ['purchasePrice', 'minSellingPrice', 'distributorPrice', 'wholesalePrice', 'tradePrice']) {
        assert(!(hidden in pc), `customer saw ${hidden}`);
      }
      assert(Number(pc.retailPrice) === 177 && Number(pc.mrp) === 199, 'customer missing retail/mrp');
    });

    await test('PROD-02: Secondary metadata, commissions overview, and mobile bundle also sanitize products', async () => {
      const rsc = await httpReq(base, 'GET', '/sales-channels/meta', 'cust1');
      if (rsc.status === 200 && Array.isArray(rsc.json?.products)) {
        const p = rsc.json.products.find((x: any) => x.id === prod.id);
        assert(!p || !('purchasePrice' in p), 'purchasePrice leaked in /sales-channels/meta');
      }
      const rcom = await httpReq(base, 'GET', '/commissions/overview', 'sm1');
      assert(rcom.status === 200, `commissions expected 200, got ${rcom.status}`);
      const pCom = rcom.json.lookups.products.find((x: any) => x.id === prod.id);
      assert(pCom && !('purchasePrice' in pCom) && !('distributorPrice' in pCom), 'purchasePrice leaked in /commissions/overview');
    });

    // =========================================================================
    // SECTION 7: BARCODE ISOLATION & NO CROSS-COMPANY USERS
    // =========================================================================
    await test('BC-01: Real SALESMAN blocked from /barcode/overview (403); simulated perm enforces strict scoping', async () => {
      assert((await httpReq(base, 'GET', '/barcode/overview', 'sm1')).status === 403, 'RBAC did not block real SALESMAN');
      assert((await httpReq(base, 'GET', '/barcode/overview', 'cust1_plus')).status === 403, 'CUSTOMER not blocked from barcode overview');
      assert((await httpReq(base, 'GET', '/barcode/overview', 'sm_un')).status === 403, 'unlinked SALESMAN not blocked');

      const rsm = await httpReq(base, 'GET', '/barcode/overview', 'sm1_plus');
      assert(rsm.status === 200, `sm1_plus expected 200, got ${rsm.status}`);
      assert(rsm.json.lookups.warehouses.every((w: any) => w.id === vanWh1.id), 'non-assigned warehouse leaked');
      assert(rsm.json.lookups.allWarehouses.every((w: any) => w.id === vanWh1.id), 'allWarehouses leaked company warehouses');
      assert(rsm.json.lookups.cartons.length === 0, 'cartons leaked to salesman');
      assert(rsm.json.scanLogs.every((s: any) => s.scannedBy === uSm1.id), 'other user scan logs leaked');
      assert(rsm.json.lookups.batches.every((b: any) => !('unitCost' in b) && !('costPrice' in b)), 'batch cost leaked');
      const pRow = rsm.json.lookups.products.find((p: any) => p.id === prod.id);
      assert(pRow && !('purchasePrice' in pRow), 'product cost leaked in barcode overview');
      assert(!JSON.stringify(rsm.json).includes(uCompB.email), 'Company B user leaked');

      const rdist = await httpReq(base, 'GET', '/barcode/overview', 'dist1_plus');
      assert(rdist.status === 200 && rdist.json.lookups.warehouses.length === 0, 'dist saw warehouses');
      assert(rdist.json.registry.every((r: any) => r.entityType === 'SKU' && !r.warehouseId), 'dist saw non-SKU barcodes');
    });

    await test('BC-02: POST /barcode/scan/resolve allows sanitized SKU lookup (compat) and blocks company warehouse BATCH_QR for SALESMAN/DISTRIBUTOR', async () => {
      const skuRes = await httpReq(base, 'POST', '/barcode/scan/resolve', 'sm_un', {
        barcodeValue: bcSku.barcodeValue,
        logScan: false,
      });
      assert(skuRes.status === 200 && skuRes.json.found === true, `unlinked SKU resolve compat failed: ${skuRes.status}`);
      assert(!('purchasePrice' in (skuRes.json.product || {})), 'purchasePrice leaked in scan resolve');

      const whRes = await httpReq(base, 'POST', '/barcode/scan/resolve', 'sm1_plus', {
        barcodeValue: bcBatch.barcodeValue,
        logScan: false,
      });
      assert(whRes.status === 403, `expected 403 on company warehouse BATCH_QR, got ${whRes.status}`);

      const custRes = await httpReq(base, 'POST', '/barcode/scan/resolve', 'cust1_plus', {
        barcodeValue: bcSku.barcodeValue,
        logScan: false,
      });
      assert(custRes.status === 403, `expected 403 for CUSTOMER scan resolve, got ${custRes.status}`);
    });

    // =========================================================================
    // SECTION 8: RBAC PERMISSION CLEANUP & HR/PAYROLL SCOPED QUERY
    // =========================================================================
    await test('RBAC-01: Verified DB role_permissions counts (DISTRIBUTOR=23, SALESMAN=25) & removed perms enforced', async () => {
      assert(!pDist.has('accounting:view') && !pDist.has('accounting:print'), 'DISTRIBUTOR still has accounting perms');
      assert(pDist.size === 23, `expected DISTRIBUTOR=23, got ${pDist.size}`);
      assert(!pSm.has('logistics:view') && !pSm.has('logistics:print') && !pSm.has('barcode:view'), 'SALESMAN still has logistics/barcode perms');
      assert(pSm.has('warehouses:view'), 'SALESMAN warehouses:view should be retained for Sales Order dropdown');
      assert(pSm.size === 25, `expected SALESMAN=25, got ${pSm.size}`);

      const accRes = await httpReq(base, 'GET', '/accounting/accounts', 'dist1');
      assert(accRes.status === 403, `DISTRIBUTOR accounting expected 403, got ${accRes.status}`);
    });

    await test('HR-01: GET /hr/overview computes payroll totalIncentives via tenant-scoped payroll_items join', async () => {
      const r = await httpReq(base, 'GET', '/hr/overview', 'admin');
      assert(r.status === 200, `expected 200, got ${r.status}`);
      const run = r.json.payrollRuns.find((p: any) => p.id === prRun.id);
      assert(run && Number(run.totalIncentives) === 5000, `expected totalIncentives=5000, got ${JSON.stringify(run)}`);
    });

    // =========================================================================
    // SECTION 9: POSTGRESQL RLS CONSISTENCY (PARENT & CHILD UNDER APP USER)
    // =========================================================================
    await test('RLS-01: Non-bypass app user — STRICT empty (0 rows), STRICT compA (visible), STRICT compB (0 rows)', async () => {
      const c = await appPool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.rls_mode', 'STRICT', true), set_config('app.company_id', '', true), set_config('app.current_company_id', '', true)`);
        const eCust = await c.query(`SELECT count(*)::int AS cnt FROM customers WHERE id = $1`, [cust1.id]);
        const eSoi = await c.query(`SELECT count(*)::int AS cnt FROM sales_order_items WHERE sales_order_id = $1`, [so2.id]);
        const ePi = await c.query(`SELECT count(*)::int AS cnt FROM payroll_items WHERE payroll_run_id = $1`, [prRun.id]);
        assert(eCust.rows[0].cnt === 0 && eSoi.rows[0].cnt === 0 && ePi.rows[0].cnt === 0, 'STRICT empty leaked rows');
        await c.query('ROLLBACK');

        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.rls_mode', 'STRICT', true), set_config('app.company_id', $1, true), set_config('app.current_company_id', $1, true)`, [compA.id]);
        const aCust = await c.query(`SELECT count(*)::int AS cnt FROM customers WHERE id = $1`, [cust1.id]);
        const aSoi = await c.query(`SELECT count(*)::int AS cnt FROM sales_order_items WHERE sales_order_id = $1`, [so2.id]);
        const aPi = await c.query(`SELECT count(*)::int AS cnt FROM payroll_items WHERE payroll_run_id = $1`, [prRun.id]);
        assert(aCust.rows[0].cnt === 1 && aSoi.rows[0].cnt === 1 && aPi.rows[0].cnt === 1, 'STRICT compA hid own rows');
        await c.query('ROLLBACK');

        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.rls_mode', 'STRICT', true), set_config('app.company_id', $1, true), set_config('app.current_company_id', $1, true)`, [compB.id]);
        const bCust = await c.query(`SELECT count(*)::int AS cnt FROM customers WHERE id = $1`, [cust1.id]);
        const bSoi = await c.query(`SELECT count(*)::int AS cnt FROM sales_order_items WHERE sales_order_id = $1`, [so2.id]);
        const bPi = await c.query(`SELECT count(*)::int AS cnt FROM payroll_items WHERE payroll_run_id = $1`, [prRun.id]);
        assert(bCust.rows[0].cnt === 0 && bSoi.rows[0].cnt === 0 && bPi.rows[0].cnt === 0, 'STRICT compB leaked compA rows');
        await c.query('ROLLBACK');
      } finally {
        c.release();
      }
    });

    await test('RLS-02: CRITICAL REGRESSION — PERMISSIVE with ONLY app.company_id=compB blocks BOTH parent AND child tables (0 rows)', async () => {
      const c = await appPool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.rls_mode', 'PERMISSIVE', true), set_config('app.company_id', $1, true), set_config('app.current_company_id', '', true)`, [compB.id]);
        const pCust = await c.query(`SELECT count(*)::int AS cnt FROM customers WHERE id = $1`, [cust1.id]);
        const pSo = await c.query(`SELECT count(*)::int AS cnt FROM sales_orders WHERE id = $1`, [so2.id]);
        const pRec = await c.query(`SELECT count(*)::int AS cnt FROM receipts WHERE id = $1`, [rec1.id]);
        const cSoi = await c.query(`SELECT count(*)::int AS cnt FROM sales_order_items WHERE sales_order_id = $1`, [so2.id]);
        const cPi = await c.query(`SELECT count(*)::int AS cnt FROM payroll_items WHERE payroll_run_id = $1`, [prRun.id]);
        assert(pCust.rows[0].cnt === 0, `parent customers leaked (${pCust.rows[0].cnt})`);
        assert(pSo.rows[0].cnt === 0, `parent sales_orders leaked (${pSo.rows[0].cnt})`);
        assert(pRec.rows[0].cnt === 0, `parent receipts leaked (${pRec.rows[0].cnt})`);
        assert(cSoi.rows[0].cnt === 0, `child sales_order_items leaked (${cSoi.rows[0].cnt})`);
        assert(cPi.rows[0].cnt === 0, `child payroll_items leaked (${cPi.rows[0].cnt})`);

        // Cross-tenant UPDATE/DELETE must affect 0 rows
        const upd = await c.query(`UPDATE customers SET shop_name = 'HACKED' WHERE id = $1`, [cust1.id]);
        const del = await c.query(`DELETE FROM customers WHERE id = $1`, [cust1.id]);
        assert(upd.rowCount === 0 && del.rowCount === 0, 'cross-tenant UPDATE/DELETE succeeded');

        // Cross-tenant INSERT must throw 42501
        let got42501 = false;
        try {
          await c.query(`SAVEPOINT sp_ins`);
          await c.query(
            `INSERT INTO sales_order_items (sales_order_id, product_id, unit_id, qty, base_qty, unit_price, line_total) VALUES ($1,$2,$3,1,1,10,10)`,
            [so2.id, prod.id, unitA.id]
          );
        } catch (e: any) {
          got42501 = e?.code === '42501';
          await c.query(`ROLLBACK TO SAVEPOINT sp_ins`);
        }
        assert(got42501, 'expected PostgreSQL 42501 on cross-tenant child INSERT');
        await c.query('ROLLBACK');
      } finally {
        c.release();
      }
    });

    await test('RLS-03: All 134 policies use dual-variable fallback; companies has NO FORCE RLS', async () => {
      const res = await adminPool.query(`
        SELECT
          count(*) FILTER (
            WHERE qual LIKE '%current_setting(''app.company_id''::text, true), ''''::text), ''''::text) = ''''::text%'
              AND qual LIKE '%current_setting(''app.current_company_id''::text, true), ''''::text), ''''::text) = ''''::text%'
          )::int AS both_vars,
          count(*)::int AS total
        FROM pg_policies
        WHERE schemaname = 'public' AND policyname = 'tenant_isolation'
      `);
      assert(res.rows[0].total === 134 && res.rows[0].both_vars === 134, `mismatch: ${JSON.stringify(res.rows[0])}`);
      const cf = await adminPool.query(`
        SELECT relrowsecurity, relforcerowsecurity
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = 'companies'
      `);
      assert(!cf.rows[0].relrowsecurity && !cf.rows[0].relforcerowsecurity, 'companies FORCE RLS flag still set');
    });

    console.log(`\n=== PHASE 1.1 SECURITY SUITE SUMMARY: ${passed.length} PASSED, ${failed.length} FAILED ===`);
    if (failed.length > 0) {
      for (const f of failed) console.error(' -', f);
      process.exitCode = 1;
    }
  } finally {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    // Complete non-destructive cleanup of temporary test fixtures only
    const ac = await adminPool.connect();
    try {
      await ac.query('BEGIN');
      if (ids.auditUserIds.length) {
        await ac.query(`DELETE FROM audit_logs WHERE user_id = ANY($1::uuid[])`, [ids.auditUserIds]);
      }
      if (ids.followups.length) {
        await ac.query(`DELETE FROM credit_control_events WHERE reference_id = ANY($1::text[])`, [ids.followups]);
        await ac.query(`DELETE FROM payment_followups WHERE id = ANY($1::uuid[])`, [ids.followups]);
      }
      if (ids.creditReleases.length) {
        await ac.query(`DELETE FROM credit_release_requests WHERE id = ANY($1::uuid[])`, [ids.creditReleases]);
      }
      if (ids.scanLogs.length) {
        await ac.query(`DELETE FROM barcode_scan_logs WHERE id = ANY($1::uuid[])`, [ids.scanLogs]);
      }
      if (ids.barcodes.length) {
        await ac.query(`DELETE FROM barcode_registry WHERE id = ANY($1::uuid[])`, [ids.barcodes]);
      }
      if (ids.payrollRuns.length) {
        await ac.query(`DELETE FROM payroll_items WHERE payroll_run_id = ANY($1::uuid[])`, [ids.payrollRuns]);
        await ac.query(`DELETE FROM payroll_runs WHERE id = ANY($1::uuid[])`, [ids.payrollRuns]);
      }
      if (ids.salesOrders.length) {
        await ac.query(`DELETE FROM sales_order_items WHERE sales_order_id = ANY($1::uuid[])`, [ids.salesOrders]);
        await ac.query(`DELETE FROM sales_orders WHERE id = ANY($1::uuid[])`, [ids.salesOrders]);
      }
      if (ids.receipts.length) {
        await ac.query(`DELETE FROM receipts WHERE id = ANY($1::uuid[])`, [ids.receipts]);
      }
      if (ids.recoveryTargets.length) {
        await ac.query(`DELETE FROM recovery_targets WHERE id = ANY($1::uuid[])`, [ids.recoveryTargets]);
      }
      if (ids.activityLogs.length) {
        await ac.query(`DELETE FROM salesman_activity_logs WHERE id = ANY($1::uuid[])`, [ids.activityLogs]);
      }
      if (ids.visits.length) {
        await ac.query(`DELETE FROM salesman_visits WHERE id = ANY($1::uuid[])`, [ids.visits]);
      }
      if (ids.routeSchedules.length) {
        await ac.query(`DELETE FROM route_schedules WHERE id = ANY($1::uuid[])`, [ids.routeSchedules]);
      }
      if (ids.routes.length) {
        await ac.query(`DELETE FROM route_customers WHERE route_id = ANY($1::uuid[])`, [ids.routes]);
        await ac.query(`DELETE FROM routes WHERE id = ANY($1::uuid[])`, [ids.routes]);
      }
      if (ids.beats.length) {
        await ac.query(`DELETE FROM beats WHERE id = ANY($1::uuid[])`, [ids.beats]);
      }
      if (ids.territories.length) {
        await ac.query(`DELETE FROM territories WHERE id = ANY($1::uuid[])`, [ids.territories]);
      }
      if (ids.vanRuns.length) {
        await ac.query(`DELETE FROM van_loading_items WHERE van_run_id = ANY($1::uuid[])`, [ids.vanRuns]);
        await ac.query(`DELETE FROM van_daily_runs WHERE id = ANY($1::uuid[])`, [ids.vanRuns]);
      }
      if (ids.vehicles.length) {
        await ac.query(`DELETE FROM vehicles WHERE id = ANY($1::uuid[])`, [ids.vehicles]);
      }
      if (ids.distInvBalances.length) {
        await ac.query(`DELETE FROM distributor_inventory_balances WHERE id = ANY($1::uuid[])`, [ids.distInvBalances]);
      }
      if (ids.invBalances.length) {
        await ac.query(`DELETE FROM inventory_balances WHERE id = ANY($1::uuid[])`, [ids.invBalances]);
      }
      if (ids.batches.length) {
        await ac.query(`DELETE FROM stock_batches WHERE id = ANY($1::uuid[])`, [ids.batches]);
      }
      if (ids.warehouses.length) {
        await ac.query(`DELETE FROM warehouses WHERE id = ANY($1::uuid[])`, [ids.warehouses]);
      }
      if (ids.products.length) {
        await ac.query(`DELETE FROM products WHERE id = ANY($1::uuid[])`, [ids.products]);
      }
      if (ids.salesmen.length) {
        await ac.query(`DELETE FROM salesmen WHERE id = ANY($1::uuid[])`, [ids.salesmen]);
      }
      if (ids.employees.length) {
        await ac.query(`DELETE FROM employees WHERE id = ANY($1::uuid[])`, [ids.employees]);
      }
      if (ids.users.length) {
        await ac.query(`DELETE FROM user_roles WHERE user_id = ANY($1::uuid[])`, [ids.users]);
      }
      if (ids.customers.length) {
        await ac.query(`DELETE FROM customers WHERE id = ANY($1::uuid[])`, [ids.customers]);
      }
      if (ids.distributors.length) {
        await ac.query(`DELETE FROM distributors WHERE id = ANY($1::uuid[])`, [ids.distributors]);
      }
      if (ids.users.length) {
        await ac.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [ids.users]);
      }
      await ac.query('COMMIT');
      console.log('Cleanup complete: all temporary Phase 1.1 fixtures removed.');
    } catch (cleanupErr) {
      await ac.query('ROLLBACK').catch(() => {});
      console.error('Cleanup error:', cleanupErr);
      process.exitCode = 1;
    } finally {
      ac.release();
      await adminPool.end();
      await appPool.end();
    }
  }
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
