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
  branches,
  companies,
  customers,
  distributorInventoryBalances,
  distributorStockMovements,
  distributors,
  employees,
  mobileSyncLogs,
  products,
  productUnits,
  roles,
  routeCustomers,
  routes,
  salesInvoiceItems,
  salesInvoices,
  salesmanActivityLogs,
  salesmanVisits,
  salesmen,
  salesOrderItems,
  salesOrders,
  schemeApplications,
  secondaryInvoiceItems,
  secondaryInvoices,
  secondaryOrderItems,
  secondaryOrders,
  stockBatches,
  tradeSchemes,
  userRoles,
  users,
  warehouses,
} from '../src/db/schema.ts';
import { AuthRequest, resolveTenantContext, TenantContext } from '../src/middleware/auth.ts';
import orgRoutes from '../src/server/routes/org.routes.ts';
import catalogInventoryRoutes from '../src/server/routes/catalog-inventory.routes.ts';
import tradeRoutes from '../src/server/routes/trade.routes.ts';
import distributorPortalRoutes from '../src/server/routes/distributor-portal.routes.ts';
import mobileSalesmanRoutes from '../src/server/routes/mobile-salesman.routes.ts';
import routesBeatsRoutes from '../src/server/routes/routes-beats.routes.ts';
import claimsRoutes from '../src/server/routes/claims.routes.ts';
import recoveryCreditRoutes from '../src/server/routes/recovery-credit.routes.ts';
import warehouseLogisticsRoutes from '../src/server/routes/warehouse-logistics.routes.ts';
import fieldPortalFinanceRoutes from '../src/server/routes/field-portal-finance.routes.ts';
import salesChannelsRoutes from '../src/server/routes/sales-channels.routes.ts';
import biAnalyticsRoutes from '../src/server/routes/bi-analytics.routes.ts';

const CHILD_RLS_TABLES = [
  'distributor_grn_items',
  'goods_receipt_items',
  'packing_carton_items',
  'payroll_items',
  'pick_list_items',
  'purchase_items',
  'return_items',
  'sales_invoice_items',
  'sales_order_items',
  'secondary_invoice_items',
  'secondary_order_items',
  'secondary_return_items',
  'tertiary_sales_items',
  'warehouse_transfer_items',
] as const;

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

async function httpReq(
  baseUrl: string,
  method: string,
  path: string,
  body?: unknown,
  headers?: Record<string, string>
) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(headers || {}),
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
  const tag = `p1sec_${crypto.randomBytes(3).toString('hex')}`;
  const today = new Date().toISOString().slice(0, 10);
  const passed: string[] = [];
  const failed: string[] = [];

  const pass = (label: string) => {
    passed.push(label);
    console.log(`[PASS] ${label}`);
  };
  const fail = (label: string, err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    failed.push(`${label}: ${msg}`);
    console.error(`[FAIL] ${label}: ${msg}`);
  };
  const test = async (label: string, fn: () => Promise<void>) => {
    try {
      await fn();
      pass(label);
    } catch (err) {
      fail(label, err);
    }
  };

  // Track created IDs for complete cleanup in finally
  const createdUserIds: string[] = [];
  const createdEmployeeIds: string[] = [];
  const createdSalesmanIds: string[] = [];
  const createdRouteIds: string[] = [];
  const createdCustomerIds: string[] = [];
  const createdDistBalIds: string[] = [];
  const createdDistMovIds: string[] = [];
  const createdSalesOrderIds: string[] = [];
  const createdSecOrderIds: string[] = [];
  const createdSecInvIds: string[] = [];
  const createdSchemeIds: string[] = [];
  const createdSyncLogIds: string[] = [];
  let createdDistB: string | null = null;

  const tenantByHeader = new Map<string, TenantContext>();
  let server: http.Server | null = null;

  try {
    // -----------------------------------------------------------------------
    // 0. Live port 3000 Firebase auth gate sanity check
    // -----------------------------------------------------------------------
    await test('Live server enforces Firebase Auth (401 without/invalid Bearer token)', async () => {
      const live = 'http://127.0.0.1:3000';
      const health = await httpReq(live, 'GET', '/api/health');
      assert(health.status === 200, `/api/health expected 200 got ${health.status}`);
      const checks = await Promise.all([
        httpReq(live, 'GET', '/api/v1/inventory/balances'),
        httpReq(live, 'GET', '/api/v1/inventory/balances', undefined, { Authorization: 'Bearer bad.token.value' }),
        httpReq(live, 'GET', '/api/v1/customers'),
        httpReq(live, 'GET', '/api/v1/channels/secondary/overview'),
        httpReq(live, 'GET', '/api/v1/mobile/salesman/sync-bundle'),
        httpReq(live, 'GET', '/api/v1/sales'),
      ]);
      for (const r of checks) {
        assert(r.status === 401, `Expected 401 on live server, got ${r.status}`);
      }
    });

    // -----------------------------------------------------------------------
    // Setup real DB fixtures (2 distributors in SAME branch Lahore of CompA)
    // -----------------------------------------------------------------------
    const allCompanies = await db.select().from(companies);
    assert(allCompanies.length >= 2, 'Need at least 2 seeded companies');
    const compA = allCompanies[0];
    const compB = allCompanies[1];

    const branchesA = await db.select().from(branches).where(eq(branches.companyId, compA.id));
    assert(branchesA.length >= 1, 'Need at least 1 branch in CompA');
    const brLhe = branchesA.find((b) => b.name.toLowerCase().includes('lahore')) || branchesA[0];

    const [whLhe] = await db
      .select()
      .from(warehouses)
      .where(and(eq(warehouses.companyId, compA.id), eq(warehouses.branchId, brLhe.id)))
      .limit(1);
    assert(whLhe, 'Need warehouse in Lahore branch');

    const distsLhe = await db
      .select()
      .from(distributors)
      .where(and(eq(distributors.companyId, compA.id), eq(distributors.branchId, brLhe.id)));
    assert(distsLhe.length >= 1, 'Need at least 1 distributor in Lahore branch');
    const distA = distsLhe[0];
    let distB = distsLhe.find((d) => d.id !== distA.id);
    if (!distB) {
      const [insertedDistB] = await db
        .insert(distributors)
        .values({
          companyId: compA.id,
          branchId: brLhe.id,
          code: `DIST-B-${tag}`,
          businessName: `Temp Dist B ${tag}`,
          ownerName: 'Test Owner B',
          phone: '03001234567',
          address: 'Lahore Test',
          creditLimit: '500000.00',
          creditDays: 30,
          status: 'ACTIVE',
        } as any)
        .returning();
      distB = insertedDistB;
      createdDistB = insertedDistB.id;
    }

    const [prodA] = await db
      .select()
      .from(products)
      .where(and(eq(products.companyId, compA.id), eq(products.status, 'ACTIVE')))
      .limit(1);
    assert(prodA, 'Need active product in CompA');

    const [unitA] = await db
      .select()
      .from(productUnits)
      .where(eq(productUnits.id, prodA.baseUnitId))
      .limit(1);
    assert(unitA, 'Need base unit for product');

    const [cashAcc] = await db
      .select()
      .from(accounts)
      .where(and(eq(accounts.companyId, compA.id), eq(accounts.accountType, 'ASSET'), eq(accounts.isPostable, true)))
      .limit(1);
    assert(cashAcc, 'Need postable asset account');

    const [batchReal] = await db
      .select()
      .from(stockBatches)
      .where(and(eq(stockBatches.companyId, compA.id), eq(stockBatches.productId, prodA.id)))
      .limit(1);
    const anyBatchId = batchReal?.id ?? (await db.select().from(stockBatches).where(eq(stockBatches.companyId, compA.id)).limit(1))[0]?.id;
    assert(anyBatchId, 'Need at least one stock batch in CompA');

    const allRoles = await db.select().from(roles);
    const roleId = (code: string) => {
      const r = allRoles.find((x) => x.code === code);
      assert(r, `Role ${code} missing`);
      return r.id;
    };

    // Create 3 temp customers in SAME Lahore branch:
    // - custA1 -> distA (no exclusive other route, assigned to smA1's route)
    // - custA2 -> distA (assigned EXCLUSIVELY to smA2's route -> tests route isolation!)
    // - custB1 -> distB (different distributor, SAME branch!)
    const [custA1] = await db
      .insert(customers)
      .values({
        companyId: compA.id,
        branchId: brLhe.id,
        distributorId: distA.id,
        code: `CA1-${tag}`,
        shopName: `Shop A1 ${tag}`,
        ownerName: 'Owner A1',
        phone: '03011111111',
        province: 'Punjab',
        city: 'Lahore',
        address: 'Model Town Lahore',
        creditLimit: '250000.00',
        creditDays: 30,
        creditHold: false,
        status: 'ACTIVE',
      } as any)
      .returning();
    createdCustomerIds.push(custA1.id);

    const [custA2] = await db
      .insert(customers)
      .values({
        companyId: compA.id,
        branchId: brLhe.id,
        distributorId: distA.id,
        code: `CA2-${tag}`,
        shopName: `Shop A2 OtherRoute ${tag}`,
        ownerName: 'Owner A2',
        phone: '03012222222',
        province: 'Punjab',
        city: 'Lahore',
        address: 'Gulberg Lahore',
        creditLimit: '250000.00',
        creditDays: 30,
        creditHold: false,
        status: 'ACTIVE',
      } as any)
      .returning();
    createdCustomerIds.push(custA2.id);

    const [custB1] = await db
      .insert(customers)
      .values({
        companyId: compA.id,
        branchId: brLhe.id,
        distributorId: distB.id,
        code: `CB1-${tag}`,
        shopName: `Shop B1 ${tag}`,
        ownerName: 'Owner B1',
        phone: '03013333333',
        province: 'Punjab',
        city: 'Lahore',
        address: 'DHA Lahore',
        creditLimit: '250000.00',
        creditDays: 30,
        creditHold: false,
        status: 'ACTIVE',
      } as any)
      .returning();
    createdCustomerIds.push(custB1.id);

    // Helper to create real user + user_role in DB and resolve TenantContext via real resolveTenantContext()
    async function makeTempUser(opts: {
      key: string;
      roleCode: string;
      companyId: string;
      branchId?: string | null;
      distributorId?: string | null;
      customerId?: string | null;
    }) {
      const uid = `uid-${opts.key}-${tag}`;
      const email = `${opts.key}.${tag}@test.local`;
      const [u] = await db
        .insert(users)
        .values({
          uid,
          email,
          fullName: `Temp ${opts.key} ${tag}`,
          isSuperAdmin: false,
          isActive: true,
        })
        .returning();
      createdUserIds.push(u.id);
      await db.insert(userRoles).values({
        userId: u.id,
        roleId: roleId(opts.roleCode),
        companyId: opts.companyId,
        branchId: opts.branchId ?? null,
        distributorId: opts.distributorId ?? null,
        customerId: opts.customerId ?? null,
      });
      const tenant = await resolveTenantContext(
        { uid, email, email_verified: true, name: u.fullName },
        opts.companyId,
        opts.branchId ?? undefined
      );
      tenantByHeader.set(opts.key, tenant);
      return { user: u, tenant };
    }

    const adminCtx = await makeTempUser({ key: 'admin', roleCode: 'COMPANY_ADMIN', companyId: compA.id });
    const smA1User = await makeTempUser({ key: 'smA1', roleCode: 'SALESMAN', companyId: compA.id, branchId: brLhe.id });
    const smA2User = await makeTempUser({ key: 'smA2', roleCode: 'SALESMAN', companyId: compA.id, branchId: brLhe.id });
    const smB1User = await makeTempUser({ key: 'smB1', roleCode: 'SALESMAN', companyId: compA.id, branchId: brLhe.id });
    const distAUser = await makeTempUser({ key: 'distA', roleCode: 'DISTRIBUTOR', companyId: compA.id, branchId: brLhe.id, distributorId: distA.id });
    const distUnlinkedUser = await makeTempUser({ key: 'distUnlinked', roleCode: 'DISTRIBUTOR', companyId: compA.id, branchId: brLhe.id, distributorId: null });
    const custA1User = await makeTempUser({ key: 'custA1', roleCode: 'CUSTOMER', companyId: compA.id, branchId: brLhe.id, customerId: custA1.id });
    const custUnlinkedUser = await makeTempUser({ key: 'custUnlinked', roleCode: 'CUSTOMER', companyId: compA.id, branchId: brLhe.id, customerId: null });

    // Create employees + salesmen linked to users
    async function makeSalesman(key: string, userId: string, distId: string) {
      const [emp] = await db
        .insert(employees)
        .values({
          companyId: compA.id,
          branchId: brLhe.id,
          userId,
          empCode: `EMP-${key}-${tag}`,
          fullName: `Emp ${key} ${tag}`,
          cnic: `35202-${Math.floor(1000000 + Math.random() * 8999999)}-1`,
          phone: '03001112233',
          department: 'Sales',
          designation: 'Salesman',
          joiningDate: today,
          status: 'ACTIVE',
        } as any)
        .returning();
      createdEmployeeIds.push(emp.id);
      const [sm] = await db
        .insert(salesmen)
        .values({
          companyId: compA.id,
          branchId: brLhe.id,
          employeeId: emp.id,
          distributorId: distId,
          salesmanCode: `SM-${key}-${tag}`,
          dailySalesTarget: '25000.00',
          monthlySalesTarget: '500000.00',
          monthlyRecoveryTarget: '400000.00',
          isActive: true,
        } as any)
        .returning();
      createdSalesmanIds.push(sm.id);
      return sm;
    }

    const smA1 = await makeSalesman('A1', smA1User.user.id, distA.id);
    const smA2 = await makeSalesman('A2', smA2User.user.id, distA.id);
    const smB1 = await makeSalesman('B1', smB1User.user.id, distB.id);

    // Create routes: routeA1 (smA1 -> custA1), routeA2 (smA2 -> custA2), routeB1 (smB1 -> custB1)
    const [routeA1] = await db
      .insert(routes)
      .values({
        companyId: compA.id,
        branchId: brLhe.id,
        salesmanId: smA1.id,
        routeCode: `RT-A1-${tag}`,
        routeName: `Route A1 ${tag}`,
        visitDay: 'MONDAY',
        isActive: true,
      } as any)
      .returning();
    createdRouteIds.push(routeA1.id);

    const [routeA2] = await db
      .insert(routes)
      .values({
        companyId: compA.id,
        branchId: brLhe.id,
        salesmanId: smA2.id,
        routeCode: `RT-A2-${tag}`,
        routeName: `Route A2 ${tag}`,
        visitDay: 'TUESDAY',
        isActive: true,
      } as any)
      .returning();
    createdRouteIds.push(routeA2.id);

    const [routeB1] = await db
      .insert(routes)
      .values({
        companyId: compA.id,
        branchId: brLhe.id,
        salesmanId: smB1.id,
        routeCode: `RT-B1-${tag}`,
        routeName: `Route B1 ${tag}`,
        visitDay: 'WEDNESDAY',
        isActive: true,
      } as any)
      .returning();
    createdRouteIds.push(routeB1.id);

    await db.insert(routeCustomers).values([
      { companyId: compA.id, routeId: routeA1.id, customerId: custA1.id, stopSequence: 1 } as any,
      { companyId: compA.id, routeId: routeA2.id, customerId: custA2.id, stopSequence: 1 } as any,
      { companyId: compA.id, routeId: routeB1.id, customerId: custB1.id, stopSequence: 1 } as any,
    ]);

    // Seed temporary distributor inventory balance + movement for BOTH distA and distB
    const batchTagA = `B-DA-${tag}`;
    const batchTagB = `B-DB-${tag}`;
    const [balA] = await db
      .insert(distributorInventoryBalances)
      .values({
        companyId: compA.id,
        distributorId: distA.id,
        productId: prodA.id,
        batchNumber: batchTagA,
        availableQty: '100.000',
        reservedQty: '0.000',
        damagedQty: '0.000',
        weightedAvgCost: '123.4500',
      } as any)
      .returning();
    createdDistBalIds.push(balA.id);

    const [balB] = await db
      .insert(distributorInventoryBalances)
      .values({
        companyId: compA.id,
        distributorId: distB.id,
        productId: prodA.id,
        batchNumber: batchTagB,
        availableQty: '200.000',
        reservedQty: '0.000',
        damagedQty: '0.000',
        weightedAvgCost: '99.9900',
      } as any)
      .returning();
    createdDistBalIds.push(balB.id);

    const [movA] = await db
      .insert(distributorStockMovements)
      .values({
        companyId: compA.id,
        distributorId: distA.id,
        productId: prodA.id,
        batchNumber: batchTagA,
        movementType: 'PRIMARY_RECEIPT_IN',
        qtyDelta: '100.000',
        balanceAfter: '100.000',
        referenceType: 'TEST',
        referenceId: `REF-A-${tag}`,
      })
      .returning();
    createdDistMovIds.push(movA.id);

    const [movB] = await db
      .insert(distributorStockMovements)
      .values({
        companyId: compA.id,
        distributorId: distB.id,
        productId: prodA.id,
        batchNumber: batchTagB,
        movementType: 'PRIMARY_RECEIPT_IN',
        qtyDelta: '200.000',
        balanceAfter: '200.000',
        referenceType: 'TEST',
        referenceId: `REF-B-${tag}`,
      })
      .returning();
    createdDistMovIds.push(movB.id);

    // Seed temp sales orders for custA1 and custB1
    const [soA1] = await db
      .insert(salesOrders)
      .values({
        companyId: compA.id,
        branchId: brLhe.id,
        warehouseId: whLhe.id,
        orderNumber: `SO-A1-${tag}`,
        orderSource: 'ERP',
        customerId: custA1.id,
        distributorId: distA.id,
        salesmanId: smA1.id,
        saleType: 'CREDIT',
        orderDate: today,
        status: 'DRAFT',
        subtotal: '1000.00',
        discountTotal: '0.00',
        taxTotal: '0.00',
        netTotal: '1000.00',
        createdBy: adminCtx.user.id,
      } as any)
      .returning();
    createdSalesOrderIds.push(soA1.id);

    const [soB1] = await db
      .insert(salesOrders)
      .values({
        companyId: compA.id,
        branchId: brLhe.id,
        warehouseId: whLhe.id,
        orderNumber: `SO-B1-${tag}`,
        orderSource: 'ERP',
        customerId: custB1.id,
        distributorId: distB.id,
        salesmanId: smB1.id,
        saleType: 'CREDIT',
        orderDate: today,
        status: 'DRAFT',
        subtotal: '2000.00',
        discountTotal: '0.00',
        taxTotal: '0.00',
        netTotal: '2000.00',
        createdBy: adminCtx.user.id,
      } as any)
      .returning();
    createdSalesOrderIds.push(soB1.id);

    await db.insert(salesOrderItems).values([
      {
        salesOrderId: soA1.id,
        productId: prodA.id,
        unitId: unitA.id,
        qty: '2.000',
        baseQty: '2.000',
        unitPrice: '500.0000',
        lineTotal: '1000.00',
      },
      {
        salesOrderId: soB1.id,
        productId: prodA.id,
        unitId: unitA.id,
        qty: '4.000',
        baseQty: '4.000',
        unitPrice: '500.0000',
        lineTotal: '2000.00',
      },
    ]);

    // Seed temp secondary orders + invoices + items for distA/custA1 & distB/custB1
    const [secOrdA] = await db
      .insert(secondaryOrders)
      .values({
        companyId: compA.id,
        branchId: brLhe.id,
        distributorId: distA.id,
        customerId: custA1.id,
        salesmanId: smA1.id,
        orderNumber: `SEC-OA-${tag}`,
        orderSource: 'ERP',
        saleType: 'CREDIT',
        orderDate: today,
        status: 'PENDING',
        subtotal: '500.00',
        discountTotal: '0.00',
        taxTotal: '0.00',
        netTotal: '500.00',
      } as any)
      .returning();
    createdSecOrderIds.push(secOrdA.id);

    const [secOrdB] = await db
      .insert(secondaryOrders)
      .values({
        companyId: compA.id,
        branchId: brLhe.id,
        distributorId: distB.id,
        customerId: custB1.id,
        salesmanId: smB1.id,
        orderNumber: `SEC-OB-${tag}`,
        orderSource: 'ERP',
        saleType: 'CREDIT',
        orderDate: today,
        status: 'PENDING',
        subtotal: '750.00',
        discountTotal: '0.00',
        taxTotal: '0.00',
        netTotal: '750.00',
      } as any)
      .returning();
    createdSecOrderIds.push(secOrdB.id);

    const [secInvA] = await db
      .insert(secondaryInvoices)
      .values({
        companyId: compA.id,
        branchId: brLhe.id,
        distributorId: distA.id,
        customerId: custA1.id,
        salesmanId: smA1.id,
        secondaryOrderId: secOrdA.id,
        invoiceNumber: `SINV-A-${tag}`,
        invoiceDate: today,
        saleType: 'CREDIT',
        subtotal: '500.00',
        discountTotal: '0.00',
        taxTotal: '0.00',
        netTotal: '500.00',
        paidAmount: '0.00',
        paymentStatus: 'UNPAID',
        status: 'POSTED',
      } as any)
      .returning();
    createdSecInvIds.push(secInvA.id);

    const [secInvB] = await db
      .insert(secondaryInvoices)
      .values({
        companyId: compA.id,
        branchId: brLhe.id,
        distributorId: distB.id,
        customerId: custB1.id,
        salesmanId: smB1.id,
        secondaryOrderId: secOrdB.id,
        invoiceNumber: `SINV-B-${tag}`,
        invoiceDate: today,
        saleType: 'CREDIT',
        subtotal: '750.00',
        discountTotal: '0.00',
        taxTotal: '0.00',
        netTotal: '750.00',
        paidAmount: '0.00',
        paymentStatus: 'UNPAID',
        status: 'POSTED',
      } as any)
      .returning();
    createdSecInvIds.push(secInvB.id);

    await db.insert(secondaryInvoiceItems).values([
      {
        secondaryInvoiceId: secInvA.id,
        productId: prodA.id,
        batchNumber: batchTagA,
        baseQty: '1.000',
        unitPrice: '500.0000',
        costPrice: '123.4500',
        lineTotal: '500.00',
      },
      {
        secondaryInvoiceId: secInvB.id,
        productId: prodA.id,
        batchNumber: batchTagB,
        baseQty: '1.500',
        unitPrice: '500.0000',
        costPrice: '99.9900',
        lineTotal: '750.00',
      },
    ]);

    // Mount exact Express production routers on ephemeral localhost port
    const app = express();
    app.use(express.json({ limit: '2mb' }));
    const injectResolvedTenant = (req: AuthRequest, res: any, next: any) => {
      const key = String(req.header('x-test-actor') || '');
      const t = tenantByHeader.get(key);
      if (!t) return res.status(401).json({ error: 'Unauthorized' });
      req.tenant = t;
      next();
    };
    app.use('/api/v1', injectResolvedTenant, orgRoutes);
    app.use('/api/v1', injectResolvedTenant, catalogInventoryRoutes);
    app.use('/api/v1', injectResolvedTenant, tradeRoutes);
    app.use('/api/v1', injectResolvedTenant, distributorPortalRoutes);
    app.use('/api/v1', injectResolvedTenant, mobileSalesmanRoutes);
    app.use('/api/v1', injectResolvedTenant, routesBeatsRoutes);
    app.use('/api/v1', injectResolvedTenant, claimsRoutes);
    app.use('/api/v1', injectResolvedTenant, recoveryCreditRoutes);
    app.use('/api/v1', injectResolvedTenant, warehouseLogisticsRoutes);
    app.use('/api/v1', injectResolvedTenant, fieldPortalFinanceRoutes);
    app.use('/api/v1', injectResolvedTenant, salesChannelsRoutes);
    app.use('/api/v1', injectResolvedTenant, biAnalyticsRoutes);

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    const port = (server!.address() as any).port;
    const base = `http://127.0.0.1:${port}`;
    const as = (key: string) => ({ 'x-test-actor': key });

    // =======================================================================
    // ISSUE A — SAME-BRANCH CROSS-DISTRIBUTOR SALESMAN ISOLATION
    // =======================================================================
    await test('Issue A1: GET /customers isolates salesman to own distributor AND permitted routes', async () => {
      const r = await httpReq(base, 'GET', '/api/v1/customers', undefined, as('smA1'));
      assert(r.status === 200, `Expected 200 got ${r.status}: ${JSON.stringify(r.json)}`);
      const ids = new Set((r.json as any[]).map((c: any) => c.id));
      assert(ids.has(custA1.id), 'smA1 must see own routed custA1');
      assert(!ids.has(custB1.id), 'smA1 MUST NOT see other distributor custB1 in same branch');
      assert(!ids.has(custA2.id), 'smA1 MUST NOT see custA2 exclusively routed to smA2');
      for (const c of r.json as any[]) {
        assert(c.distributorId === distA.id, `Leaked customer from distributor ${c.distributorId}`);
      }
      // COMPANY_ADMIN still sees all 3
      const rAdm = await httpReq(base, 'GET', '/api/v1/customers', undefined, as('admin'));
      assert(rAdm.status === 200, 'admin GET /customers');
      const admIds = new Set((rAdm.json as any[]).map((c: any) => c.id));
      assert(admIds.has(custA1.id) && admIds.has(custA2.id) && admIds.has(custB1.id), 'COMPANY_ADMIN retains full customer access');
    });

    await test('Issue A2: Salesman blocked (403) on other distributor & other route customer ledger/create', async () => {
      const rOk = await httpReq(base, 'GET', `/api/v1/customers/${custA1.id}/ledger`, undefined, as('smA1'));
      assert(rOk.status === 200, `smA1 own customer ledger expected 200 got ${rOk.status}`);

      const rB = await httpReq(base, 'GET', `/api/v1/customers/${custB1.id}/ledger`, undefined, as('smA1'));
      assert(rB.status === 403, `smA1 cross-distributor customer ledger expected 403 got ${rB.status}`);

      const rA2 = await httpReq(base, 'GET', `/api/v1/customers/${custA2.id}/ledger`, undefined, as('smA1'));
      assert(rA2.status === 403, `smA1 other-route customer ledger expected 403 got ${rA2.status}`);

      const rPost = await httpReq(
        base,
        'POST',
        '/api/v1/customers',
        {
          branchId: brLhe.id,
          distributorId: distB.id,
          code: `FORGE-${tag}`,
          shopName: 'Forged Shop',
          ownerName: 'Forged Owner',
          phone: '+923009998888',
          city: 'Lahore',
        },
        as('smA1')
      );
      assert(rPost.status === 403, `smA1 forged distributorId POST /customers expected 403 got ${rPost.status}`);
    });

    await test('Issue A3: Salesman isolated on /sales, /sales-orders/:id, POST /sales-orders, POST /receipts, /returns', async () => {
      const rList = await httpReq(base, 'GET', '/api/v1/sales', undefined, as('smA1'));
      assert(rList.status === 200, `GET /sales expected 200 got ${rList.status}`);
      const ordIds = new Set((rList.json.orders || []).map((o: any) => o.id));
      assert(ordIds.has(soA1.id), 'smA1 should see own soA1');
      assert(!ordIds.has(soB1.id), 'smA1 MUST NOT see distB soB1');

      const rOwn = await httpReq(base, 'GET', `/api/v1/sales-orders/${soA1.id}`, undefined, as('smA1'));
      assert(rOwn.status === 200, `smA1 own SO expected 200 got ${rOwn.status}`);
      const rOther = await httpReq(base, 'GET', `/api/v1/sales-orders/${soB1.id}`, undefined, as('smA1'));
      assert(rOther.status === 403, `smA1 distB SO expected 403 got ${rOther.status}`);

      const rPostSo = await httpReq(
        base,
        'POST',
        '/api/v1/sales-orders',
        {
          branchId: brLhe.id,
          warehouseId: whLhe.id,
          customerId: custB1.id,
          distributorId: distB.id,
          saleType: 'CREDIT',
          orderDate: today,
          items: [{ productId: prodA.id, unitId: unitA.id, qty: 1, unitPrice: 100 }],
        },
        as('smA1')
      );
      assert(rPostSo.status === 403, `smA1 POST /sales-orders for custB1 expected 403 got ${rPostSo.status}`);

      const rPostRec = await httpReq(
        base,
        'POST',
        '/api/v1/receipts',
        {
          customerId: custB1.id,
          accountId: cashAcc.id,
          paymentMethod: 'CASH',
          amount: 100,
          receiptDate: today,
          idempotencyKey: `rec-forge-${tag}`,
        },
        as('smA1')
      );
      assert(rPostRec.status === 403, `smA1 POST /receipts for custB1 expected 403 got ${rPostRec.status}`);

      const rPostRet = await httpReq(
        base,
        'POST',
        '/api/v1/returns',
        {
          branchId: brLhe.id,
          warehouseId: whLhe.id,
          returnType: 'SALES_RETURN',
          disposition: 'QUARANTINE_DAMAGED',
          customerId: custB1.id,
          productId: prodA.id,
          batchId: anyBatchId,
          qtyBaseUnits: 1,
          unitAmount: 100,
          reason: 'Cross distributor return test',
        },
        as('smA1')
      );
      assert(rPostRet.status === 403, `smA1 POST /returns for custB1 expected 403 got ${rPostRet.status}`);
    });

    await test('Issue A4: Secondary channels overview, orders, receipts, returns, analytics, meta enforce distributor ownership', async () => {
      const rSec = await httpReq(base, 'GET', '/api/v1/channels/secondary/overview', undefined, as('smA1'));
      assert(rSec.status === 200, `secondary overview expected 200 got ${rSec.status}: ${JSON.stringify(rSec.json)}`);
      const sOrdIds = new Set((rSec.json.orders || []).map((o: any) => o.id));
      const sInvIds = new Set((rSec.json.invoices || []).map((i: any) => i.id));
      assert(sOrdIds.has(secOrdA.id), 'smA1 should see secOrdA');
      assert(!sOrdIds.has(secOrdB.id), 'smA1 MUST NOT see distB secOrdB');
      assert(sInvIds.has(secInvA.id), 'smA1 should see secInvA');
      assert(!sInvIds.has(secInvB.id), 'smA1 MUST NOT see distB secInvB');
      for (const st of (rSec.json.distributorStock || []) as any[]) {
        assert(st.distributorId === distA.id, 'smA1 stock row leaked another distributor');
        assert(!('weightedAvgCost' in st), 'smA1 stock row leaked weightedAvgCost');
      }

      const rSecForge = await httpReq(base, 'GET', `/api/v1/channels/secondary/overview?distributorId=${distB.id}`, undefined, as('smA1'));
      assert(rSecForge.status === 403, `secondary overview ?distributorId=distB expected 403 got ${rSecForge.status}`);

      const rSecOrd = await httpReq(
        base,
        'POST',
        '/api/v1/channels/secondary/orders',
        {
          branchId: brLhe.id,
          distributorId: distB.id,
          customerId: custB1.id,
          saleType: 'CREDIT',
          orderDate: today,
          items: [{ productId: prodA.id, unitId: unitA.id, qty: 1, unitPrice: 100 }],
        },
        as('smA1')
      );
      assert(rSecOrd.status === 403, `POST secondary/orders for distB expected 403 got ${rSecOrd.status}`);

      const rSecRec = await httpReq(
        base,
        'POST',
        '/api/v1/channels/secondary/receipts',
        {
          distributorId: distB.id,
          customerId: custB1.id,
          amount: 100,
          paymentMethod: 'CASH',
          receiptDate: today,
          idempotencyKey: `srec-forge-${tag}`,
        },
        as('smA1')
      );
      assert(rSecRec.status === 403, `POST secondary/receipts for distB expected 403 got ${rSecRec.status}`);

      const rSecRet = await httpReq(
        base,
        'POST',
        '/api/v1/channels/secondary/returns',
        {
          distributorId: distB.id,
          customerId: custB1.id,
          returnDate: today,
          disposition: 'QUARANTINE_DAMAGED',
          productId: prodA.id,
          batchNumber: batchTagB,
          qtyBaseUnits: 1,
          unitAmount: 100,
          reason: 'Expired stock test',
        },
        as('smA1')
      );
      assert(rSecRet.status === 403, `POST secondary/returns for distB expected 403 got ${rSecRet.status}`);

      const rAnaForge = await httpReq(base, 'GET', `/api/v1/channels/analytics?distributorId=${distB.id}`, undefined, as('smA1'));
      assert(rAnaForge.status === 403, `channels/analytics ?distributorId=distB expected 403 got ${rAnaForge.status}`);

      const rMeta = await httpReq(base, 'GET', '/api/v1/channels/meta', undefined, as('smA1'));
      assert(rMeta.status === 200, `channels/meta expected 200 got ${rMeta.status}`);
      for (const d of (rMeta.json.distributors || []) as any[]) {
        assert(d.id === distA.id, 'channels/meta leaked another distributor to smA1');
      }
      for (const c of (rMeta.json.customers || []) as any[]) {
        assert(c.distributorId === distA.id, 'channels/meta leaked another distributor customer to smA1');
      }
    });

    await test('Issue A5: Mobile salesman APIs (sync-bundle, catalogue, offline-order, collections, gps, batch-sync, checkin, routes, salesmen) isolated', async () => {
      const rBundle = await httpReq(base, 'GET', '/api/v1/mobile/salesman/sync-bundle', undefined, as('smA1'));
      assert(rBundle.status === 200, `sync-bundle expected 200 got ${rBundle.status}: ${JSON.stringify(rBundle.json)}`);
      const bCustIds = new Set((rBundle.json.customers || []).map((c: any) => c.id));
      assert(bCustIds.has(custA1.id), 'sync-bundle should include custA1');
      assert(!bCustIds.has(custB1.id), 'sync-bundle MUST NOT include custB1');
      assert(!bCustIds.has(custA2.id), 'sync-bundle MUST NOT include custA2 (other route)');

      const rCat = await httpReq(base, 'GET', '/api/v1/mobile/salesman/catalogue', undefined, as('smA1'));
      assert(rCat.status === 200, `mobile catalogue expected 200 got ${rCat.status}`);
      const pStock = (rCat.json.stockSummary || []).find((s: any) => s.productId === prodA.id);
      assert(pStock && Number(pStock.totalAvailable) >= 100, `mobile catalogue stockSummary should include distA stock: ${JSON.stringify(pStock)}`);
      for (const s of (rCat.json.stockSummary || []) as any[]) {
        assert(s.warehouseId === distA.id, `mobile catalogue stockSummary leaked non-distA warehouse/dist: ${s.warehouseId}`);
      }

      const rOrdForge = await httpReq(
        base,
        'POST',
        '/api/v1/mobile/salesman/offline-order',
        {
          idempotencyKey: `mob-forge-ord-${tag}`,
          salesmanId: smA1.id,
          customerId: custB1.id,
          branchId: brLhe.id,
          warehouseId: whLhe.id,
          saleType: 'CREDIT',
          items: [{ productId: prodA.id, unitId: unitA.id, qty: 1, unitPrice: 100 }],
        },
        as('smA1')
      );
      assert(rOrdForge.status === 403, `mobile offline-order for custB1 expected 403 got ${rOrdForge.status}`);

      const rOrdSmForge = await httpReq(
        base,
        'POST',
        '/api/v1/mobile/salesman/offline-order',
        {
          idempotencyKey: `mob-forge-sm-${tag}`,
          salesmanId: smB1.id,
          customerId: custA1.id,
          branchId: brLhe.id,
          warehouseId: whLhe.id,
          saleType: 'CREDIT',
          items: [{ productId: prodA.id, unitId: unitA.id, qty: 1, unitPrice: 100 }],
        },
        as('smA1')
      );
      assert(rOrdSmForge.status === 403, `mobile offline-order forged salesmanId expected 403 got ${rOrdSmForge.status}`);

      const rColForge = await httpReq(
        base,
        'POST',
        '/api/v1/mobile/salesman/collections',
        {
          idempotencyKey: `mob-forge-col-${tag}`,
          salesmanId: smA1.id,
          customerId: custB1.id,
          accountId: cashAcc.id,
          paymentMethod: 'CASH',
          amount: 100,
          receiptDate: today,
        },
        as('smA1')
      );
      assert(rColForge.status === 403, `mobile collection for custB1 expected 403 got ${rColForge.status}`);

      const rGpsForge = await httpReq(
        base,
        'POST',
        `/api/v1/mobile/salesman/customers/${custB1.id}/gps`,
        { gpsLat: 31.5204, gpsLng: 74.3587 },
        as('smA1')
      );
      assert(rGpsForge.status === 403, `mobile GPS for custB1 expected 403 got ${rGpsForge.status}`);

      const rCheckinForge = await httpReq(
        base,
        'POST',
        '/api/v1/mobile/salesman/checkin',
        { idempotencyKey: `chk-forge-${tag}`, salesmanId: smA1.id, customerId: custB1.id, gpsLat: 31.5204, gpsLng: 74.3587 },
        as('smA1')
      );
      assert(rCheckinForge.status === 403, `mobile checkin for custB1 expected 403 got ${rCheckinForge.status}`);

      const rRtCusts = await httpReq(base, 'GET', `/api/v1/mobile/salesman/routes/${routeB1.id}/customers`, undefined, as('smA1'));
      assert(rRtCusts.status === 403 || (rRtCusts.status === 200 && (rRtCusts.json || []).length === 0), `routeB1 customers leak: ${rRtCusts.status}`);

      const rSms = await httpReq(base, 'GET', '/api/v1/salesmen', undefined, as('smA1'));
      assert(rSms.status === 200, `GET /salesmen expected 200 got ${rSms.status}`);
      assert((rSms.json as any[]).length === 1 && rSms.json[0].id === smA1.id, 'smA1 should only see own salesman record');

      // Recovery & Claims & BI isolation for smA1
      const rRecLed = await httpReq(base, 'GET', `/api/v1/recovery/ledger?partyType=CUSTOMER&partyId=${custB1.id}`, undefined, as('smA1'));
      assert(rRecLed.status === 403, `recovery ledger custB1 for smA1 expected 403 got ${rRecLed.status}`);
      const rRecDist = await httpReq(base, 'GET', `/api/v1/recovery/ledger?partyType=DISTRIBUTOR&partyId=${distB.id}`, undefined, as('smA1'));
      assert(rRecDist.status === 403, `recovery ledger distB for smA1 expected 403 got ${rRecDist.status}`);
      const rBiForge = await httpReq(base, 'GET', `/api/v1/bi/overview?distributorId=${distB.id}`, undefined, as('smA1'));
      assert(rBiForge.status === 403, `BI overview ?distributorId=distB for smA1 expected 403 got ${rBiForge.status}`);
    });

    // =======================================================================
    // ISSUE B — DISTRIBUTOR INVENTORY & COST ISOLATION
    // =======================================================================
    await test('Issue B1: DISTRIBUTOR /inventory/balances & /ledger strictly own distributor stock, zero cost fields', async () => {
      const rBal = await httpReq(base, 'GET', '/api/v1/inventory/balances', undefined, as('distA'));
      assert(rBal.status === 200, `distA balances expected 200 got ${rBal.status}: ${JSON.stringify(rBal.json)}`);
      const rows = rBal.json as any[];
      assert(rows.some((r) => r.batchNumber === batchTagA), 'distA must see own batchTagA');
      assert(!rows.some((r) => r.batchNumber === batchTagB), 'distA MUST NOT see distB batchTagB');
      for (const row of rows) {
        assert(row.distributorId === distA.id, `Leaked balance row for distributor=${row.distributorId}`);
        assert(!('weightedAvgCost' in row), 'DISTRIBUTOR balance row leaked weightedAvgCost');
        assert(!('unitCost' in row), 'DISTRIBUTOR balance row leaked unitCost');
      }

      const rLed = await httpReq(base, 'GET', '/api/v1/inventory/ledger', undefined, as('distA'));
      assert(rLed.status === 200, `distA ledger expected 200 got ${rLed.status}`);
      const lRows = rLed.json as any[];
      assert(lRows.some((r) => r.batchNumber === batchTagA), 'distA must see own movement');
      assert(!lRows.some((r) => r.batchNumber === batchTagB), 'distA MUST NOT see distB movement');
      for (const row of lRows) {
        assert(!('unitCost' in row), 'DISTRIBUTOR ledger leaked unitCost');
        assert(!('weightedAvgCost' in row), 'DISTRIBUTOR ledger leaked weightedAvgCost');
      }

      // COMPANY_ADMIN still gets company warehouse balances WITH weightedAvgCost
      const rAdmBal = await httpReq(base, 'GET', '/api/v1/inventory/balances', undefined, as('admin'));
      assert(rAdmBal.status === 200, 'admin balances expected 200');
      assert((rAdmBal.json as any[]).length > 0 && 'weightedAvgCost' in rAdmBal.json[0], 'COMPANY_ADMIN must still see weightedAvgCost');
    });

    await test('Issue B2: DISTRIBUTOR blocked (403) on /inventory/transfers, adjust; unlinked DISTRIBUTOR gets 403', async () => {
      const rTr = await httpReq(base, 'GET', '/api/v1/inventory/transfers', undefined, as('distA'));
      assert(rTr.status === 403, `distA GET /inventory/transfers expected 403 got ${rTr.status}`);
      const rSmTr = await httpReq(base, 'GET', '/api/v1/inventory/transfers', undefined, as('smA1'));
      assert(rSmTr.status === 403, `smA1 GET /inventory/transfers expected 403 got ${rSmTr.status}`);

      for (const p of ['/api/v1/inventory/balances', '/api/v1/inventory/ledger', '/api/v1/claims/overview', '/api/v1/recovery/overview', '/api/v1/logistics/overview']) {
        const r = await httpReq(base, 'GET', p, undefined, as('distUnlinked'));
        assert(r.status === 403, `unlinked DISTRIBUTOR GET ${p} expected 403 got ${r.status}`);
      }

      // Primary & secondary channel overviews omit weightedAvgCost for DISTRIBUTOR
      const rPrim = await httpReq(base, 'GET', '/api/v1/channels/primary/overview', undefined, as('distA'));
      assert(rPrim.status === 200, `distA primary overview expected 200 got ${rPrim.status}`);
      for (const st of (rPrim.json.distributorStock || []) as any[]) {
        assert(st.distributorId === distA.id, 'primary overview leaked other distributor stock');
        assert(!('weightedAvgCost' in st), 'primary overview leaked weightedAvgCost to DISTRIBUTOR');
      }

      // Logistics overview hides company stock, bins, receivingQueue, POs, other distributors
      const rLog = await httpReq(base, 'GET', '/api/v1/logistics/overview', undefined, as('distA'));
      assert(rLog.status === 200, `distA logistics overview expected 200 got ${rLog.status}`);
      assert((rLog.json.warehouseStockBatches || []).length === 0, 'distA logistics leaked warehouseStockBatches');
      assert((rLog.json.binInventory || []).length === 0, 'distA logistics leaked binInventory');
      assert((rLog.json.pendingPurchaseOrders || []).length === 0, 'distA logistics leaked pendingPurchaseOrders');
      assert((rLog.json.lookups?.suppliers || []).length === 0, 'distA logistics leaked suppliers');
    });

    // =======================================================================
    // ISSUE C — CUSTOMER ROLE DATA ISOLATION
    // =======================================================================
    await test('Issue C1: resolveTenantContext populates user_roles.customer_id and GET /auth/me exposes it', async () => {
      assert(custA1User.tenant.customerId === custA1.id, `Expected customerId=${custA1.id}, got ${custA1User.tenant.customerId}`);
      assert(!custUnlinkedUser.tenant.customerId, 'Unlinked customer must have null customerId');
      const rMe = await httpReq(base, 'GET', '/api/v1/auth/me', undefined, as('custA1'));
      assert(rMe.status === 200, `GET /auth/me expected 200 got ${rMe.status}`);
      assert(rMe.json.user?.customerId === custA1.id, `GET /auth/me user.customerId mismatch: ${JSON.stringify(rMe.json.user)}`);
    });

    await test('Issue C2: Unlinked CUSTOMER gets 403 across all operational endpoints', async () => {
      for (const p of [
        '/api/v1/sales',
        '/api/v1/returns',
        '/api/v1/channels/secondary/overview',
        '/api/v1/channels/tertiary/overview',
        '/api/v1/channels/meta',
        '/api/v1/claims/overview',
        '/api/v1/claims/lookup-invoices',
        '/api/v1/recovery/overview',
        '/api/v1/logistics/overview',
      ]) {
        const r = await httpReq(base, 'GET', p, undefined, as('custUnlinked'));
        assert(r.status === 403, `unlinked CUSTOMER GET ${p} expected 403 got ${r.status}`);
      }
    });

    await test('Issue C3: Linked CUSTOMER strictly isolated to own records and blocked (403) on others', async () => {
      // Allowed own reads
      const rSales = await httpReq(base, 'GET', '/api/v1/sales', undefined, as('custA1'));
      assert(rSales.status === 200, `custA1 /sales expected 200 got ${rSales.status}`);
      const sIds = new Set((rSales.json.orders || []).map((o: any) => o.id));
      assert(sIds.has(soA1.id) && !sIds.has(soB1.id), 'custA1 /sales must contain ONLY own soA1');

      const rSoOwn = await httpReq(base, 'GET', `/api/v1/sales-orders/${soA1.id}`, undefined, as('custA1'));
      assert(rSoOwn.status === 200, `custA1 own SO expected 200 got ${rSoOwn.status}`);

      const rSecOwn = await httpReq(base, 'GET', '/api/v1/channels/secondary/overview', undefined, as('custA1'));
      assert(rSecOwn.status === 200, `custA1 secondary overview expected 200 got ${rSecOwn.status}`);
      for (const o of (rSecOwn.json.orders || []) as any[]) {
        assert(o.customerId === custA1.id, 'custA1 secondary orders leaked another customer');
      }
      for (const i of (rSecOwn.json.invoices || []) as any[]) {
        assert(i.customerId === custA1.id, 'custA1 secondary invoices leaked another customer');
      }

      const rRecOwn = await httpReq(base, 'GET', `/api/v1/recovery/ledger?partyType=CUSTOMER&partyId=${custA1.id}`, undefined, as('custA1'));
      assert(rRecOwn.status === 200, `custA1 own recovery ledger expected 200 got ${rRecOwn.status}`);

      const rLogOwn = await httpReq(base, 'GET', '/api/v1/logistics/overview', undefined, as('custA1'));
      assert(rLogOwn.status === 200, `custA1 logistics overview expected 200 got ${rLogOwn.status}`);
      assert((rLogOwn.json.salesOrders || []).every((o: any) => o.customerId === custA1.id), 'custA1 logistics leaked other customer order');
      assert((rLogOwn.json.warehouseStockBatches || []).length === 0, 'custA1 logistics leaked company stock');

      // Forbidden cross-customer / restricted endpoints
      const forbiddenChecks: Array<[string, string, unknown?]> = [
        ['GET', `/api/v1/sales-orders/${soB1.id}`],
        ['POST', '/api/v1/sales-orders', { branchId: brLhe.id, warehouseId: whLhe.id, customerId: custB1.id, saleType: 'CREDIT', orderDate: today, items: [{ productId: prodA.id, unitId: unitA.id, qty: 1, unitPrice: 100 }] }],
        ['POST', '/api/v1/receipts', { customerId: custA1.id, accountId: cashAcc.id, paymentMethod: 'CASH', amount: 100, receiptDate: today, idempotencyKey: `c-rec-${tag}` }],
        ['POST', '/api/v1/returns', { branchId: brLhe.id, warehouseId: whLhe.id, returnType: 'SALES_RETURN', disposition: 'QUARANTINE_DAMAGED', customerId: custB1.id, productId: prodA.id, batchId: crypto.randomUUID(), qtyBaseUnits: 1, unitAmount: 100, reason: 'Cross customer return' }],
        ['GET', '/api/v1/channels/primary/overview'],
        ['GET', '/api/v1/channels/analytics'],
        ['GET', `/api/v1/channels/secondary/overview?customerId=${custB1.id}`],
        ['GET', '/api/v1/inventory/balances'],
        ['GET', '/api/v1/inventory/ledger'],
        ['GET', `/api/v1/recovery/ledger?partyType=CUSTOMER&partyId=${custB1.id}`],
        ['GET', `/api/v1/recovery/ledger?partyType=DISTRIBUTOR&partyId=${distA.id}`],
        ['GET', `/api/v1/claims/lookup-invoices?customerId=${custB1.id}`],
        ['POST', '/api/v1/claims', { claimType: 'DAMAGED_GOODS', partyType: 'CUSTOMER', customerId: custB1.id, reason: 'Cross customer claim', items: [{ productId: prodA.id, claimedQty: 1, unitPrice: 100 }] }],
        ['GET', '/api/v1/bi/overview'],
      ];
      for (const [m, p, b] of forbiddenChecks) {
        const r = await httpReq(base, m, p, b, as('custA1'));
        assert(r.status === 403, `custA1 ${m} ${p} expected 403 got ${r.status}: ${JSON.stringify(r.json)}`);
      }
    });

    // =======================================================================
    // ISSUE D — POSTGRESQL RLS ON ALL 14 CHILD TABLES (AS NON-SUPERUSER)
    // =======================================================================
    await test('Issue D1: All 14 child tables have ENABLE + FORCE RLS + parent-join tenant_isolation policy (134/141 total)', async () => {
      const c = await appPool.connect();
      try {
        const who = await c.query(`SELECT current_user, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`);
        assert(who.rows[0].rolsuper === false && who.rows[0].rolbypassrls === false, `Expected non-superuser app role without bypassrls, got ${JSON.stringify(who.rows[0])}`);

        const r14 = await c.query(
          `SELECT cl.relname AS tbl, cl.relrowsecurity AS rls_enabled, cl.relforcerowsecurity AS rls_forced,
                  (SELECT count(*)::int FROM pg_policies p WHERE p.schemaname='public' AND p.tablename=cl.relname) AS pol_count
             FROM pg_class cl
             JOIN pg_namespace n ON n.oid = cl.relnamespace
            WHERE n.nspname = 'public' AND cl.relkind = 'r' AND cl.relname = ANY($1::text[])
            ORDER BY cl.relname`,
          [Array.from(CHILD_RLS_TABLES)]
        );
        assert(r14.rows.length === 14, `Expected 14 child tables, found ${r14.rows.length}`);
        for (const row of r14.rows) {
          assert(row.rls_enabled === true, `${row.tbl} relrowsecurity is false`);
          assert(row.rls_forced === true, `${row.tbl} relforcerowsecurity is false`);
          assert(row.pol_count === 1, `${row.tbl} expected 1 policy, got ${row.pol_count}`);
        }

        const tot = await c.query(
          `SELECT count(*) FILTER (WHERE relrowsecurity)::int AS enabled,
                  count(*) FILTER (WHERE NOT relrowsecurity)::int AS disabled,
                  count(*)::int AS total
             FROM pg_class cl JOIN pg_namespace n ON n.oid = cl.relnamespace
            WHERE n.nspname = 'public' AND cl.relkind = 'r'`
        );
        assert(tot.rows[0].enabled === 134 && tot.rows[0].disabled === 7 && tot.rows[0].total === 141, `Unexpected RLS totals: ${JSON.stringify(tot.rows[0])}`);
      } finally {
        c.release();
      }
    });

    await test('Issue D2: STRICT RLS blocks cross-tenant SELECT, INSERT, UPDATE, DELETE and empty company_id on child tables', async () => {
      const c = await appPool.connect();
      try {
        // 1) Empty company_id under STRICT -> 0 rows
        await c.query('BEGIN');
        await c.query(`SET LOCAL app.rls_mode = 'STRICT'`);
        await c.query(`SET LOCAL app.company_id = ''`);
        await c.query(`SET LOCAL app.current_company_id = ''`);
        const emptyCheck = await c.query(`SELECT count(*)::int AS cnt FROM secondary_invoice_items`);
        assert(emptyCheck.rows[0].cnt === 0, `Empty company_id under STRICT returned ${emptyCheck.rows[0].cnt} rows`);
        const emptySo = await c.query(`SELECT count(*)::int AS cnt FROM sales_order_items`);
        assert(emptySo.rows[0].cnt === 0, `Empty company_id on sales_order_items returned ${emptySo.rows[0].cnt} rows`);
        await c.query('ROLLBACK');

        // 2) Company B context under STRICT -> cannot SELECT / UPDATE / DELETE / INSERT CompA child items
        await c.query('BEGIN');
        await c.query(`SET LOCAL app.rls_mode = 'STRICT'`);
        await c.query(`SELECT set_config('app.company_id', $1, true)`, [compB.id]);
        await c.query(`SELECT set_config('app.current_company_id', $1, true)`, [compB.id]);

        const selSec = await c.query(`SELECT id FROM secondary_invoice_items WHERE secondary_invoice_id = $1`, [secInvA.id]);
        assert(selSec.rows.length === 0, 'CompB leaked CompA secondary_invoice_items via SELECT');

        const selSo = await c.query(`SELECT id FROM sales_order_items WHERE sales_order_id = $1`, [soA1.id]);
        assert(selSo.rows.length === 0, 'CompB leaked CompA sales_order_items via SELECT');

        const updSec = await c.query(`UPDATE secondary_invoice_items SET line_total = 1 WHERE secondary_invoice_id = $1 RETURNING id`, [secInvA.id]);
        assert(updSec.rows.length === 0, 'CompB updated CompA secondary_invoice_items!');

        const delSec = await c.query(`DELETE FROM secondary_invoice_items WHERE secondary_invoice_id = $1 RETURNING id`, [secInvA.id]);
        assert(delSec.rows.length === 0, 'CompB deleted CompA secondary_invoice_items!');

        let insertBlocked = false;
        try {
          await c.query(`SAVEPOINT rls_ins`);
          await c.query(
            `INSERT INTO secondary_invoice_items (secondary_invoice_id, product_id, batch_number, base_qty, unit_price, cost_price, line_total)
             VALUES ($1, $2, 'FORGED', 1, 10, 5, 10)`,
            [secInvA.id, prodA.id]
          );
          await c.query(`RELEASE SAVEPOINT rls_ins`);
        } catch (err: any) {
          await c.query(`ROLLBACK TO SAVEPOINT rls_ins`);
          insertBlocked = err?.code === '42501';
        }
        assert(insertBlocked, 'CompB INSERT into CompA secondary_invoice_items MUST fail with RLS 42501');

        let insertSoBlocked = false;
        try {
          await c.query(`SAVEPOINT rls_ins_so`);
          await c.query(
            `INSERT INTO sales_order_items (sales_order_id, product_id, unit_id, qty, base_qty, unit_price, line_total)
             VALUES ($1, $2, $3, 1, 1, 10, 10)`,
            [soA1.id, prodA.id, unitA.id]
          );
          await c.query(`RELEASE SAVEPOINT rls_ins_so`);
        } catch (err: any) {
          await c.query(`ROLLBACK TO SAVEPOINT rls_ins_so`);
          insertSoBlocked = err?.code === '42501';
        }
        assert(insertSoBlocked, 'CompB INSERT into CompA sales_order_items MUST fail with RLS 42501');
        await c.query('ROLLBACK');

        // 3) Company A context under STRICT -> CAN read own child rows
        await c.query('BEGIN');
        await c.query(`SET LOCAL app.rls_mode = 'STRICT'`);
        await c.query(`SELECT set_config('app.company_id', $1, true)`, [compA.id]);
        await c.query(`SELECT set_config('app.current_company_id', $1, true)`, [compA.id]);
        const ownSec = await c.query(`SELECT id FROM secondary_invoice_items WHERE secondary_invoice_id = $1`, [secInvA.id]);
        assert(ownSec.rows.length === 1, 'CompA must see its own secondary_invoice_items row');
        await c.query('ROLLBACK');
      } finally {
        c.release();
      }
    });

    // =======================================================================
    // ISSUE E — SCHEME RESERVATION TRANSACTION ATOMICITY
    // =======================================================================
    await test('Issue E: Scheme budget NOT consumed on price mismatch, credit hold, credit limit, or batch-sync failure; consumed ONCE on valid sync & deduped on retries', async () => {
      const [scheme] = await db
        .insert(tradeSchemes)
        .values({
          companyId: compA.id,
          branchId: brLhe.id,
          schemeCode: `SCH-${tag}`,
          name: `Phase1 Atomicity Scheme ${tag}`,
          schemeType: 'PERCENTAGE_DISCOUNT',
          campaignPeriod: 'DATE_RANGE',
          startDate: '2025-01-01',
          endDate: '2028-12-31',
          targetScope: 'PRODUCT',
          productId: prodA.id,
          partyScope: 'ALL',
          discountPercent: '10.00',
          minQtyBase: '1.000',
          minOrderAmount: '0.00',
          budgetAmount: '50000.00',
          utilizedBudget: '0.00',
          maxSchemeQty: '500.000',
          usedSchemeQty: '0.000',
          priority: 1,
          status: 'APPROVED',
        } as any)
        .returning();
      createdSchemeIds.push(scheme.id);

      const readScheme = async () => {
        const [s] = await db.select().from(tradeSchemes).where(eq(tradeSchemes.id, scheme.id));
        const appRows = await db.select().from(schemeApplications).where(eq(schemeApplications.schemeId, scheme.id));
        return {
          used: Number(s.utilizedBudget || 0),
          usedQty: Number(s.usedSchemeQty || 0),
          count: appRows.length,
        };
      };

      const basePrice = Math.max(100, Number((prodA as any).retailPrice || (prodA as any).tradePrice || 200));

      // 1) REJECT_ON_MISMATCH price conflict -> 409, scheme untouched
      const rMismatch = await httpReq(
        base,
        'POST',
        '/api/v1/mobile/salesman/offline-order',
        {
          idempotencyKey: `sch-mismatch-${tag}`,
          salesmanId: smA1.id,
          customerId: custA1.id,
          branchId: brLhe.id,
          warehouseId: whLhe.id,
          saleType: 'CREDIT',
          requestedSchemeIds: [scheme.id],
          applyAutoSchemes: false,
          clientExpectedNetTotal: 1.0,
          conflictPolicy: 'REJECT_ON_MISMATCH',
          items: [{ productId: prodA.id, unitId: unitA.id, qty: 2, unitPrice: basePrice }],
        },
        as('smA1')
      );
      assert(rMismatch.status === 409, `Expected 409 on price mismatch, got ${rMismatch.status}: ${JSON.stringify(rMismatch.json)}`);
      let st = await readScheme();
      assert(st.used === 0 && st.count === 0, `Scheme leaked on price mismatch: ${JSON.stringify(st)}`);

      // 2) Credit HOLD conflict -> 409, scheme untouched
      await db.update(customers).set({ creditHold: true }).where(eq(customers.id, custA1.id));
      const rHold = await httpReq(
        base,
        'POST',
        '/api/v1/mobile/salesman/offline-order',
        {
          idempotencyKey: `sch-hold-${tag}`,
          salesmanId: smA1.id,
          customerId: custA1.id,
          branchId: brLhe.id,
          warehouseId: whLhe.id,
          saleType: 'CREDIT',
          requestedSchemeIds: [scheme.id],
          applyAutoSchemes: false,
          items: [{ productId: prodA.id, unitId: unitA.id, qty: 2, unitPrice: basePrice }],
        },
        as('smA1')
      );
      assert(rHold.status === 409, `Expected 409 on credit hold, got ${rHold.status}: ${JSON.stringify(rHold.json)}`);
      st = await readScheme();
      assert(st.used === 0 && st.count === 0, `Scheme leaked on credit hold: ${JSON.stringify(st)}`);

      // 3) Credit LIMIT exceeded -> 409, scheme untouched
      await db.update(customers).set({ creditHold: false, creditLimit: '10.00' }).where(eq(customers.id, custA1.id));
      const rLimit = await httpReq(
        base,
        'POST',
        '/api/v1/mobile/salesman/offline-order',
        {
          idempotencyKey: `sch-limit-${tag}`,
          salesmanId: smA1.id,
          customerId: custA1.id,
          branchId: brLhe.id,
          warehouseId: whLhe.id,
          saleType: 'CREDIT',
          requestedSchemeIds: [scheme.id],
          applyAutoSchemes: false,
          items: [{ productId: prodA.id, unitId: unitA.id, qty: 5, unitPrice: basePrice }],
        },
        as('smA1')
      );
      assert(rLimit.status === 409, `Expected 409 on credit limit exceeded, got ${rLimit.status}: ${JSON.stringify(rLimit.json)}`);
      st = await readScheme();
      assert(st.used === 0 && st.count === 0, `Scheme leaked on credit limit: ${JSON.stringify(st)}`);

      // Restore generous credit limit for valid sync + mixed batch test
      await db.update(customers).set({ creditHold: false, creditLimit: '250000.00' }).where(eq(customers.id, custA1.id));

      // 4) Valid single offline order -> 201, scheme reserved ONCE
      const validKey = `sch-valid-${tag}`;
      const rOk = await httpReq(
        base,
        'POST',
        '/api/v1/mobile/salesman/offline-order',
        {
          idempotencyKey: validKey,
          salesmanId: smA1.id,
          customerId: custA1.id,
          branchId: brLhe.id,
          warehouseId: whLhe.id,
          saleType: 'CREDIT',
          requestedSchemeIds: [scheme.id],
          applyAutoSchemes: false,
          items: [{ productId: prodA.id, unitId: unitA.id, qty: 2, unitPrice: basePrice }],
        },
        as('smA1')
      );
      assert(rOk.status === 201, `Expected 201 on valid offline order, got ${rOk.status}: ${JSON.stringify(rOk.json)}`);
      if (rOk.json?.order?.id) createdSalesOrderIds.push(rOk.json.order.id);
      const afterFirst = await readScheme();
      assert(afterFirst.count === 1 && afterFirst.used > 0, `Expected scheme count=1 & used>0 after valid order, got ${JSON.stringify(afterFirst)}`);

      // 5) Duplicate idempotencyKey retry -> 200 DEDUPLICATED, NOT double-incremented
      const rDup = await httpReq(
        base,
        'POST',
        '/api/v1/mobile/salesman/offline-order',
        {
          idempotencyKey: validKey,
          salesmanId: smA1.id,
          customerId: custA1.id,
          branchId: brLhe.id,
          warehouseId: whLhe.id,
          saleType: 'CREDIT',
          requestedSchemeIds: [scheme.id],
          applyAutoSchemes: false,
          items: [{ productId: prodA.id, unitId: unitA.id, qty: 2, unitPrice: basePrice }],
        },
        as('smA1')
      );
      assert(rDup.status === 200 && rDup.json?.deduplicated === true, `Expected 200 deduplicated on retry, got ${rDup.status}`);
      const afterDup = await readScheme();
      assert(afterDup.count === afterFirst.count && afterDup.used === afterFirst.used, `Duplicate retry double-consumed scheme: ${JSON.stringify(afterDup)}`);

      // 6a) Batch containing an unauthorized custB1 order -> 403 AND rolls back earlier valid order's scheme reservation!
      const rForbidBatch = await httpReq(
        base,
        'POST',
        '/api/v1/mobile/salesman/batch-sync',
        {
          syncBatchId: `BATCH-FORBID-${tag}`,
          orders: [
            {
              idempotencyKey: `sch-batch-rollback-${tag}`,
              salesmanId: smA1.id,
              customerId: custA1.id,
              branchId: brLhe.id,
              warehouseId: whLhe.id,
              saleType: 'CREDIT',
              requestedSchemeIds: [scheme.id],
              applyAutoSchemes: false,
              items: [{ productId: prodA.id, unitId: unitA.id, qty: 2, unitPrice: basePrice }],
            },
            {
              idempotencyKey: `sch-batch-forbid-${tag}`,
              salesmanId: smA1.id,
              customerId: custB1.id,
              branchId: brLhe.id,
              warehouseId: whLhe.id,
              saleType: 'CREDIT',
              requestedSchemeIds: [scheme.id],
              applyAutoSchemes: false,
              items: [{ productId: prodA.id, unitId: unitA.id, qty: 2, unitPrice: basePrice }],
            },
          ],
        },
        as('smA1')
      );
      assert(rForbidBatch.status === 403, `Expected 403 on unauthorized custB1 in batch-sync, got ${rForbidBatch.status}`);
      const afterRollback = await readScheme();
      assert(
        afterRollback.count === afterFirst.count && afterRollback.used === afterFirst.used,
        `Aborted batch leaked scheme reservation! Expected ${JSON.stringify(afterFirst)}, got ${JSON.stringify(afterRollback)}`
      );

      // 6b) Mixed batch-sync (1 valid + 1 mismatch conflict for own custA1) -> SAVEPOINT isolates conflict!
      const batchId = `BATCH-${tag}`;
      const batchPayload = {
        syncBatchId: batchId,
        orders: [
          {
            idempotencyKey: `sch-batch-ok-${tag}`,
            salesmanId: smA1.id,
            customerId: custA1.id,
            branchId: brLhe.id,
            warehouseId: whLhe.id,
            saleType: 'CREDIT',
            requestedSchemeIds: [scheme.id],
            applyAutoSchemes: false,
            items: [{ productId: prodA.id, unitId: unitA.id, qty: 2, unitPrice: basePrice }],
          },
          {
            idempotencyKey: `sch-batch-bad-${tag}`,
            salesmanId: smA1.id,
            customerId: custA1.id,
            branchId: brLhe.id,
            warehouseId: whLhe.id,
            saleType: 'CREDIT',
            requestedSchemeIds: [scheme.id],
            applyAutoSchemes: false,
            clientExpectedNetTotal: 1.0,
            conflictPolicy: 'REJECT_ON_MISMATCH',
            items: [{ productId: prodA.id, unitId: unitA.id, qty: 2, unitPrice: basePrice }],
          },
        ],
      };
      const rBatch = await httpReq(base, 'POST', '/api/v1/mobile/salesman/batch-sync', batchPayload, as('smA1'));
      assert(rBatch.status === 200, `Expected 200 on mixed batch-sync, got ${rBatch.status}: ${JSON.stringify(rBatch.json)}`);
      assert(rBatch.json.ordersSynced === 1, `Expected ordersSynced=1 in mixed batch, got ${rBatch.json.ordersSynced}`);
      assert((rBatch.json.conflicts || []).length === 1, `Expected 1 conflict in mixed batch, got ${(rBatch.json.conflicts || []).length}`);
      if (rBatch.json.syncLogId) createdSyncLogIds.push(rBatch.json.syncLogId);
      const batchOrds = await db.select().from(salesOrders).where(eq(salesOrders.idempotencyKey, `sch-batch-ok-${tag}`));
      for (const o of batchOrds) createdSalesOrderIds.push(o.id);

      const afterBatch = await readScheme();
      assert(
        afterBatch.count === 2 && Math.abs(afterBatch.used - afterFirst.used * 2) < 0.05,
        `Expected scheme count=2 & used=${afterFirst.used * 2}, got ${JSON.stringify(afterBatch)}`
      );

      // 7) Duplicate batch-sync retry -> NOT double-incremented
      const rBatchRetry = await httpReq(base, 'POST', '/api/v1/mobile/salesman/batch-sync', batchPayload, as('smA1'));
      assert(rBatchRetry.status === 200, `Batch retry expected 200 got ${rBatchRetry.status}`);
      const afterBatchRetry = await readScheme();
      assert(
        afterBatchRetry.count === 2 && afterBatchRetry.used === afterBatch.used,
        `Batch retry double-consumed scheme: ${JSON.stringify(afterBatchRetry)}`
      );
    });

    // =======================================================================
    // DB INVARIANTS CHECK
    // =======================================================================
    await test('Live DB invariants intact (balanced GL lines & headers, zero negative stock)', async () => {
      const c = await appPool.connect();
      try {
        const gl = await c.query(`
          SELECT
            COALESCE(SUM(debit) - SUM(credit), 0)::numeric(18,2) AS gl_line_diff,
            (SELECT COALESCE(SUM(total_debit) - SUM(total_credit), 0)::numeric(18,2) FROM journal_entries) AS gl_header_diff,
            (SELECT count(*)::int FROM inventory_balances WHERE available_qty < 0 OR reserved_qty < 0) AS neg_stock_rows,
            (SELECT count(*)::int FROM distributor_inventory_balances WHERE available_qty < 0 OR damaged_qty < 0) AS neg_dist_stock
          FROM journal_entry_lines
        `);
        const row = gl.rows[0];
        assert(row.gl_line_diff === '0.00', `gl_line_diff=${row.gl_line_diff}`);
        assert(row.gl_header_diff === '0.00', `gl_header_diff=${row.gl_header_diff}`);
        assert(row.neg_stock_rows === 0, `neg_stock_rows=${row.neg_stock_rows}`);
        assert(row.neg_dist_stock === 0, `neg_dist_stock=${row.neg_dist_stock}`);
      } finally {
        c.release();
      }
    });
  } finally {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    // Clean up ONLY temporary records created by this test run
    try {
      const cleanupPool = new pg.Pool({
        host: process.env.SQL_HOST,
        database: process.env.SQL_DB_NAME,
        user: process.env.SQL_ADMIN_USER || process.env.SQL_USER,
        password: process.env.SQL_ADMIN_PASSWORD || process.env.SQL_PASSWORD,
      });
      const cc = await cleanupPool.connect();
      try {
        await cc.query('BEGIN');
        if (createdUserIds.length > 0) {
          await cc.query(`DELETE FROM audit_logs WHERE user_id = ANY($1::uuid[])`, [createdUserIds]);
          await cc.query(`DELETE FROM mobile_sync_logs WHERE user_id = ANY($1::uuid[])`, [createdUserIds]);
        }
        if (createdSyncLogIds.length > 0) {
          await cc.query(`DELETE FROM mobile_sync_logs WHERE id = ANY($1::uuid[])`, [createdSyncLogIds]);
        }
        if (createdSalesmanIds.length > 0) {
          await cc.query(`DELETE FROM salesman_activity_logs WHERE salesman_id = ANY($1::uuid[])`, [createdSalesmanIds]);
          await cc.query(`DELETE FROM salesman_visits WHERE salesman_id = ANY($1::uuid[])`, [createdSalesmanIds]);
        }
        if (createdSalesOrderIds.length > 0) {
          await cc.query(`DELETE FROM scheme_applications WHERE sales_order_id = ANY($1::uuid[])`, [createdSalesOrderIds]);
          await cc.query(`DELETE FROM sales_order_items WHERE sales_order_id = ANY($1::uuid[])`, [createdSalesOrderIds]);
          await cc.query(`DELETE FROM sales_orders WHERE id = ANY($1::uuid[])`, [createdSalesOrderIds]);
        }
        if (createdSchemeIds.length > 0) {
          await cc.query(`DELETE FROM trade_schemes WHERE id = ANY($1::uuid[])`, [createdSchemeIds]);
        }
        if (createdSecInvIds.length > 0) {
          await cc.query(`DELETE FROM secondary_invoice_items WHERE secondary_invoice_id = ANY($1::uuid[])`, [createdSecInvIds]);
          await cc.query(`DELETE FROM secondary_invoices WHERE id = ANY($1::uuid[])`, [createdSecInvIds]);
        }
        if (createdSecOrderIds.length > 0) {
          await cc.query(`DELETE FROM secondary_order_items WHERE secondary_order_id = ANY($1::uuid[])`, [createdSecOrderIds]);
          await cc.query(`DELETE FROM secondary_orders WHERE id = ANY($1::uuid[])`, [createdSecOrderIds]);
        }
        if (createdDistMovIds.length > 0) {
          await cc.query(`DELETE FROM distributor_stock_movements WHERE id = ANY($1::uuid[])`, [createdDistMovIds]);
        }
        if (createdDistBalIds.length > 0) {
          await cc.query(`DELETE FROM distributor_inventory_balances WHERE id = ANY($1::uuid[])`, [createdDistBalIds]);
        }
        if (createdRouteIds.length > 0) {
          await cc.query(`DELETE FROM route_customers WHERE route_id = ANY($1::uuid[])`, [createdRouteIds]);
          await cc.query(`DELETE FROM routes WHERE id = ANY($1::uuid[])`, [createdRouteIds]);
        }
        if (createdUserIds.length > 0) {
          await cc.query(`DELETE FROM user_roles WHERE user_id = ANY($1::uuid[])`, [createdUserIds]);
        }
        if (createdSalesmanIds.length > 0) {
          await cc.query(`DELETE FROM salesmen WHERE id = ANY($1::uuid[])`, [createdSalesmanIds]);
        }
        if (createdEmployeeIds.length > 0) {
          await cc.query(`DELETE FROM employees WHERE id = ANY($1::uuid[])`, [createdEmployeeIds]);
        }
        if (createdCustomerIds.length > 0) {
          await cc.query(`DELETE FROM customers WHERE id = ANY($1::uuid[])`, [createdCustomerIds]);
        }
        if (createdDistB) {
          await cc.query(`DELETE FROM distributors WHERE id = $1`, [createdDistB]);
        }
        if (createdUserIds.length > 0) {
          await cc.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [createdUserIds]);
        }
        await cc.query('COMMIT');
        console.log(`[CLEANUP] Removed all temporary test records (${tag}).`);
      } catch (e) {
        await cc.query('ROLLBACK');
        console.error('[CLEANUP ERROR]', e);
      } finally {
        cc.release();
        await cleanupPool.end();
      }
    } catch (e) {
      console.error('[CLEANUP POOL ERROR]', e);
    }
    await appPool.end();
  }

  console.log(`\n=== PHASE 1 SECURITY SUITE SUMMARY: ${passed.length} PASSED, ${failed.length} FAILED ===`);
  if (failed.length > 0) {
    for (const f of failed) console.error(' -', f);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('FATAL:', err);
  process.exit(1);
});
