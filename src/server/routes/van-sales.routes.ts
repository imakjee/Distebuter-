import { Router } from 'express';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  accounts,
  branches,
  customers,
  deliveryChallans,
  employees,
  expenses,
  inventoryBalances,
  products,
  productUnits,
  receipts,
  returnItems,
  returns,
  routes,
  salesInvoiceItems,
  salesInvoices,
  salesmen,
  salesOrderItems,
  salesOrders,
  schemeApplications,
  stockBatches,
  stockMovements,
  taxRecords,
  tradeSchemes,
  unitConversions,
  vanDailyRuns,
  vanExpenses,
  vanLoadingItems,
  vehicles,
  warehouseTransferItems,
  warehouseTransfers,
  warehouses,
} from '../../db/schema.ts';
import { AuthRequest, requirePermission, writeAuditLog } from '../../middleware/auth.ts';
import { round2 } from '../../lib/pk-validators.ts';
import { convertToBaseUnits, deductStockFEFO, recordStockIn } from '../services/inventory.service.ts';
import { getControlAccount, postJournalEntry } from '../services/accounting.service.ts';
import { enforceCreditControlBeforeSale } from '../services/credit-control.service.ts';
import { evaluateAndCalculateSchemes, getSchemeExpenseAccount } from '../services/scheme.service.ts';
import {
  assertBranchAccess,
  assertCompanyRecord,
  assertSalesmanCustomerAccess,
  canViewInternalCosts,
  filterCustomersForSalesman,
  HttpError,
  isBranchScopedRole,
  resolveAuthenticatedSalesman,
  sanitizeProductForTenant,
  sendRouteError,
  withTenantTx,
} from '../services/tenant-guard.ts';

const router = Router();

function assertVanSalesAccessRole(tenant: AuthRequest['tenant']) {
  if (!tenant || tenant.isSuperAdmin) return;
  if (tenant.roleCode === 'CUSTOMER' || tenant.roleCode === 'DISTRIBUTOR') {
    throw new HttpError(403, 'Forbidden: External roles cannot access internal Van Sales operations.');
  }
}

async function assertSalesmanOwnsVehicle(tx: any, tenant: NonNullable<AuthRequest['tenant']>, veh: any, label = 'vehicle') {
  if (tenant.isSuperAdmin || tenant.roleCode !== 'SALESMAN') return null;
  const callerSm = await resolveAuthenticatedSalesman(tx, tenant);
  if (veh.assignedSalesmanId === callerSm.id) return callerSm;
  const [ownRun] = await tx
    .select({ id: vanDailyRuns.id })
    .from(vanDailyRuns)
    .where(and(eq(vanDailyRuns.companyId, tenant.companyId), eq(vanDailyRuns.vehicleId, veh.id), eq(vanDailyRuns.salesmanId, callerSm.id)))
    .limit(1);
  if (!ownRun) {
    throw new HttpError(403, `Forbidden: Salesman cannot access ${label} not assigned to them.`);
  }
  return callerSm;
}

async function assertSalesmanOwnsRun(tx: any, tenant: NonNullable<AuthRequest['tenant']>, run: any, label = 'van run') {
  if (tenant.isSuperAdmin || tenant.roleCode !== 'SALESMAN') return null;
  const callerSm = await resolveAuthenticatedSalesman(tx, tenant);
  if (run.salesmanId !== callerSm.id) {
    throw new HttpError(403, `Forbidden: Salesman cannot access or modify another salesman's ${label}.`);
  }
  return callerSm;
}

// Helper: recalculate & persist vanDailyRuns cash metrics inside a transaction
async function refreshVanRunCashMetrics(tx: any, companyId: string, runId: string) {
  const [run] = await tx
    .select()
    .from(vanDailyRuns)
    .where(and(eq(vanDailyRuns.id, runId), eq(vanDailyRuns.companyId, companyId)))
    .for('update');
  if (!run) throw new HttpError(404, 'Van daily run not found.');

  const [invRows, recRows, retRows, expRows] = await Promise.all([
    tx
      .select()
      .from(salesInvoices)
      .where(and(eq(salesInvoices.companyId, companyId), eq(salesInvoices.vanRunId, runId), eq(salesInvoices.status, 'POSTED'))),
    tx
      .select()
      .from(receipts)
      .where(and(eq(receipts.companyId, companyId), eq(receipts.vanRunId, runId))),
    tx
      .select()
      .from(returns)
      .where(and(eq(returns.companyId, companyId), eq(returns.vanRunId, runId), eq(returns.status, 'APPROVED'))),
    tx
      .select()
      .from(vanExpenses)
      .where(and(eq(vanExpenses.companyId, companyId), eq(vanExpenses.vanRunId, runId))),
  ]);

  const expectedCashSales = round2(
    invRows.filter((i: any) => i.saleType === 'CASH').reduce((s: number, i: any) => s + Number(i.netTotal), 0)
  );
  const expectedCreditSales = round2(
    invRows.filter((i: any) => i.saleType === 'CREDIT').reduce((s: number, i: any) => s + Number(i.netTotal), 0)
  );
  const expectedCashCollections = round2(
    recRows.filter((r: any) => r.paymentMethod === 'CASH').reduce((s: number, r: any) => s + Number(r.amount), 0)
  );
  const totalSalesReturns = round2(retRows.reduce((s: number, r: any) => s + Number(r.totalAmount), 0));
  const totalExpenses = round2(expRows.reduce((s: number, e: any) => s + Number(e.amount), 0));
  const totalFuelExpense = round2(
    expRows.filter((e: any) => e.expenseCategory === 'FUEL').reduce((s: number, e: any) => s + Number(e.amount), 0)
  );
  const vanCashExpenses = round2(
    expRows.filter((e: any) => e.paidFromType === 'VAN_CASH').reduce((s: number, e: any) => s + Number(e.amount), 0)
  );
  const vanCashRefunds = round2(
    retRows.filter((r: any) => !r.customerId).reduce((s: number, r: any) => s + Number(r.totalAmount), 0)
  );

  const expectedNetCash = round2(expectedCashSales + expectedCashCollections - vanCashExpenses - vanCashRefunds);

  const [updated] = await tx
    .update(vanDailyRuns)
    .set({
      expectedCashSales: expectedCashSales.toFixed(2),
      expectedCreditSales: expectedCreditSales.toFixed(2),
      expectedCashCollections: expectedCashCollections.toFixed(2),
      totalSalesReturns: totalSalesReturns.toFixed(2),
      totalExpenses: totalExpenses.toFixed(2),
      totalFuelExpense: totalFuelExpense.toFixed(2),
      expectedNetCash: expectedNetCash.toFixed(2),
      updatedAt: new Date(),
    })
    .where(eq(vanDailyRuns.id, runId))
    .returning();

  return updated;
}

// Helper: compute live stock map in a van's warehouse by productId (separating sellable non-expired vs total available)
async function getWarehouseProductStockMap(tx: any, companyId: string, warehouseId: string) {
  const todayStr = new Date().toISOString().slice(0, 10);
  const rows = await tx
    .select({
      productId: inventoryBalances.productId,
      availableQty: inventoryBalances.availableQty,
      damagedQty: inventoryBalances.damagedQty,
      returnedQty: inventoryBalances.returnedQty,
      weightedAvgCost: inventoryBalances.weightedAvgCost,
      expiryDate: stockBatches.expiryDate,
    })
    .from(inventoryBalances)
    .innerJoin(stockBatches, eq(inventoryBalances.batchId, stockBatches.id))
    .where(and(eq(inventoryBalances.companyId, companyId), eq(inventoryBalances.warehouseId, warehouseId)));

  const map = new Map<string, { available: number; sellable: number; damaged: number; returned: number; avgCost: number }>();
  for (const r of rows) {
    const cur = map.get(r.productId) || { available: 0, sellable: 0, damaged: 0, returned: 0, avgCost: Number(r.weightedAvgCost) };
    const avail = Number(r.availableQty);
    const isExpired = Boolean(r.expiryDate && r.expiryDate < todayStr);
    cur.available = Number((cur.available + avail).toFixed(3));
    if (!isExpired) {
      cur.sellable = Number((cur.sellable + avail).toFixed(3));
    }
    cur.damaged = Number((cur.damaged + Number(r.damagedQty)).toFixed(3));
    cur.returned = Number((cur.returned + Number(r.returnedQty)).toFixed(3));
    if (Number(r.weightedAvgCost) > 0) cur.avgCost = Number(r.weightedAvgCost);
    map.set(r.productId, cur);
  }
  return map;
}

// ============================================================================
// 1. OVERVIEW & REFERENCE DATA
// ============================================================================

router.get('/van-sales/overview', requirePermission('van_sales', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    assertVanSalesAccessRole(tenant);
    const cid = tenant.companyId;
    const branchScoped = isBranchScopedRole(tenant);
    const isSalesman = !tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN';
    const showCosts = canViewInternalCosts(tenant);

    const data = await withTenantTx(tenant, async (tx) => {
      const callerSm = isSalesman ? await resolveAuthenticatedSalesman(tx, tenant) : null;
      const branchCond = branchScoped && tenant.branchId;

      const [
        rawVehRows,
        branchRows,
        whRows,
        rawEmpRows,
        rawSmRows,
        rawRouteRows,
        prodRows,
        unitRows,
        convRows,
        rawCustRows,
        rawAccRows,
        balRows,
        rawRunRows,
      ] = await Promise.all([
        tx
          .select()
          .from(vehicles)
          .where(branchCond ? and(eq(vehicles.companyId, cid), eq(vehicles.branchId, tenant.branchId!)) : eq(vehicles.companyId, cid))
          .orderBy(desc(vehicles.createdAt)),
        tx.select().from(branches).where(eq(branches.companyId, cid)),
        tx.select().from(warehouses).where(eq(warehouses.companyId, cid)),
        tx.select().from(employees).where(eq(employees.companyId, cid)),
        tx.select().from(salesmen).where(eq(salesmen.companyId, cid)),
        tx.select().from(routes).where(eq(routes.companyId, cid)),
        tx.select().from(products).where(eq(products.companyId, cid)),
        tx.select().from(productUnits).where(eq(productUnits.companyId, cid)),
        tx.select().from(unitConversions).where(eq(unitConversions.companyId, cid)),
        tx.select().from(customers).where(branchCond ? and(eq(customers.companyId, cid), eq(customers.branchId, tenant.branchId!)) : eq(customers.companyId, cid)),
        tx.select().from(accounts).where(eq(accounts.companyId, cid)),
        tx.select().from(inventoryBalances).where(eq(inventoryBalances.companyId, cid)),
        tx
          .select()
          .from(vanDailyRuns)
          .where(branchCond ? and(eq(vanDailyRuns.companyId, cid), eq(vanDailyRuns.branchId, tenant.branchId!)) : eq(vanDailyRuns.companyId, cid))
          .orderBy(desc(vanDailyRuns.runDate), desc(vanDailyRuns.createdAt))
          .limit(100),
      ]);

      const runRows = callerSm ? rawRunRows.filter((r: any) => r.salesmanId === callerSm.id) : rawRunRows;
      const ownRunVehIds = new Set(runRows.map((r: any) => r.vehicleId));
      const vehRows = callerSm
        ? rawVehRows.filter((v: any) => v.assignedSalesmanId === callerSm.id || ownRunVehIds.has(v.id))
        : rawVehRows;
      const ownVanWhIds = new Set(vehRows.map((v: any) => v.warehouseId));
      const custRows = callerSm ? await filterCustomersForSalesman(tx, cid, callerSm, rawCustRows) : rawCustRows;
      const smRows = callerSm ? rawSmRows.filter((s: any) => s.id === callerSm.id) : rawSmRows;
      const routeRows = callerSm ? rawRouteRows.filter((r: any) => r.salesmanId === callerSm.id) : rawRouteRows;
      const allowedEmpIds = callerSm
        ? new Set(
            [
              callerSm.employeeId,
              ...vehRows.map((v: any) => v.assignedDriverId),
              ...runRows.map((r: any) => r.driverId),
            ].filter(Boolean)
          )
        : null;
      const empRows = allowedEmpIds ? rawEmpRows.filter((e: any) => allowedEmpIds.has(e.id)) : rawEmpRows;
      const accRows = callerSm
        ? rawAccRows
            .filter((a: any) => a.isPostable && a.accountType === 'ASSET' && ['CASH', 'BANK'].includes(a.subType))
            .map((a: any) => ({ id: a.id, code: a.code, name: a.name, accountType: a.accountType, subType: a.subType, isPostable: a.isPostable }))
        : rawAccRows;

      const branchMap = new Map<string, any>(branchRows.map((b: any) => [b.id, b]));
      const whMap = new Map<string, any>(whRows.map((w: any) => [w.id, w]));
      const empMap = new Map<string, any>(empRows.map((e: any) => [e.id, e]));
      const smMap = new Map<string, any>(smRows.map((s: any) => [s.id, s]));
      const routeMap = new Map<string, any>(routeRows.map((r: any) => [r.id, r]));

      // Compute stock per warehouse
      const whStockSummary = new Map<string, { availableQty: number; damagedQty: number; stockValue: number }>();
      for (const b of balRows) {
        const cur = whStockSummary.get(b.warehouseId) || { availableQty: 0, damagedQty: 0, stockValue: 0 };
        const avail = Number(b.availableQty);
        const dmg = Number(b.damagedQty);
        cur.availableQty = Number((cur.availableQty + avail).toFixed(3));
        cur.damagedQty = Number((cur.damagedQty + dmg).toFixed(3));
        cur.stockValue = round2(cur.stockValue + avail * Number(b.weightedAvgCost));
        whStockSummary.set(b.warehouseId, cur);
      }

      const enrichedVehicles = vehRows.map((v: any) => {
        const driver = v.assignedDriverId ? empMap.get(v.assignedDriverId) : null;
        const sm = v.assignedSalesmanId ? smMap.get(v.assignedSalesmanId) : null;
        const smEmp = sm?.employeeId ? empMap.get(sm.employeeId) : null;
        const vanWh = whMap.get(v.warehouseId);
        const srcWh = v.defaultSourceWarehouseId ? whMap.get(v.defaultSourceWarehouseId) : null;
        const br = branchMap.get(v.branchId);
        const stk = whStockSummary.get(v.warehouseId) || { availableQty: 0, damagedQty: 0, stockValue: 0 };
        const activeRun = runRows.find((r: any) => r.vehicleId === v.id && r.status !== 'RECONCILED') || null;
        const vehObj: Record<string, any> = {
          ...v,
          branchName: br?.name || '',
          vanWarehouseCode: vanWh?.code || '',
          vanWarehouseName: vanWh?.name || '',
          sourceWarehouseName: srcWh?.name || '',
          driverName: driver?.fullName || null,
          driverPhone: driver?.phone || null,
          salesmanCode: sm?.salesmanCode || null,
          salesmanName: smEmp?.fullName || null,
          availableStockQty: stk.availableQty,
          damagedStockQty: stk.damagedQty,
          activeRunId: activeRun?.id || null,
          activeRunNumber: activeRun?.runNumber || null,
          activeRunStatus: activeRun?.status || null,
        };
        if (showCosts) {
          vehObj.stockValue = stk.stockValue;
        }
        return vehObj;
      });

      const vehMap = new Map<string, any>(enrichedVehicles.map((v: any) => [v.id, v]));

      const enrichedRuns = runRows.map((r: any) => {
        const v = vehMap.get(r.vehicleId);
        const driver = r.driverId ? empMap.get(r.driverId) : null;
        const sm = r.salesmanId ? smMap.get(r.salesmanId) : null;
        const smEmp = sm?.employeeId ? empMap.get(sm.employeeId) : null;
        const srcWh = whMap.get(r.sourceWarehouseId);
        const rt = r.routeId ? routeMap.get(r.routeId) : null;
        return {
          ...r,
          vehicleCode: v?.vehicleCode || '',
          registrationNo: v?.registrationNo || '',
          makeModel: v?.makeModel || '',
          driverName: driver?.fullName || v?.driverName || '',
          salesmanCode: sm?.salesmanCode || v?.salesmanCode || '',
          salesmanName: smEmp?.fullName || v?.salesmanName || '',
          sourceWarehouseName: srcWh?.name || '',
          routeName: rt?.routeName || null,
        };
      });

      const enrichedSalesmen = smRows.map((s: any) => {
        const emp = empMap.get(s.employeeId);
        return {
          ...s,
          fullName: emp?.fullName || s.salesmanCode,
          phone: emp?.phone || '',
        };
      });

      const visibleSourceWarehouses = callerSm
        ? callerSm.distributorId
          ? []
          : whRows.filter((w: any) => w.warehouseType !== 'VAN' && w.isActive && w.branchId === callerSm.branchId)
        : whRows.filter((w: any) => w.warehouseType !== 'VAN' && w.isActive && (!branchCond || w.branchId === tenant.branchId));
      const visibleVanWarehouses = callerSm
        ? whRows.filter((w: any) => w.warehouseType === 'VAN' && ownVanWhIds.has(w.id))
        : whRows.filter((w: any) => w.warehouseType === 'VAN' && (!branchCond || w.branchId === tenant.branchId));

      return {
        vehicles: enrichedVehicles,
        runs: enrichedRuns,
        branches: branchCond ? branchRows.filter((b: any) => b.id === tenant.branchId) : branchRows,
        sourceWarehouses: visibleSourceWarehouses,
        vanWarehouses: visibleVanWarehouses,
        employees: empRows,
        salesmen: enrichedSalesmen,
        routes: routeRows,
        products: prodRows.filter((p: any) => p.status === 'ACTIVE').map((p: any) => sanitizeProductForTenant(tenant, p)),
        units: unitRows,
        conversions: convRows,
        customers: custRows,
        accounts: accRows,
      };
    });

    res.json(data);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load Van Sales overview.');
  }
});

// ============================================================================
// 2. VEHICLE REGISTRATION, DRIVER/SALESMAN ASSIGNMENT & VAN STOCK
// ============================================================================

router.post('/van-sales/vehicles', requirePermission('van_sales', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    assertVanSalesAccessRole(tenant);
    if (!tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN') {
      throw new HttpError(403, 'Forbidden: Salesmen cannot register fleet vehicles.');
    }
    const schema = z.object({
      branchId: z.string().uuid(),
      vehicleCode: z.string().min(2),
      registrationNo: z.string().min(3),
      makeModel: z.string().min(2),
      vehicleType: z.enum(['DELIVERY_VAN', 'SHEHZORE', 'MINI_TRUCK', 'REFRIGERATED_VAN', 'MOTORBIKE']).default('DELIVERY_VAN'),
      capacityKg: z.coerce.number().positive().default(1500),
      assignedDriverId: z.string().uuid().optional().nullable(),
      assignedSalesmanId: z.string().uuid().optional().nullable(),
      defaultSourceWarehouseId: z.string().uuid().optional().nullable(),
      fuelType: z.enum(['DIESEL', 'PETROL', 'CNG', 'ELECTRIC']).default('DIESEL'),
      currentOdometerKm: z.coerce.number().min(0).default(0),
      insuranceExpiry: z.string().optional().nullable(),
      fitnessExpiry: z.string().optional().nullable(),
      notes: z.string().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    assertBranchAccess(tenant, d.branchId, 'vehicle registration');

    const created = await withTenantTx(tenant, async (tx) => {
      await assertCompanyRecord(tx, branches, d.branchId, tenant.companyId, 'Branch');
      if (d.assignedDriverId) {
        await assertCompanyRecord(tx, employees, d.assignedDriverId, tenant.companyId, 'Driver');
      }
      if (d.assignedSalesmanId) {
        await assertCompanyRecord(tx, salesmen, d.assignedSalesmanId, tenant.companyId, 'Salesman');
      }
      if (d.defaultSourceWarehouseId) {
        const srcWh = await assertCompanyRecord<any>(tx, warehouses, d.defaultSourceWarehouseId, tenant.companyId, 'Source warehouse');
        assertBranchAccess(tenant, srcWh.branchId, 'source warehouse');
        if (srcWh.warehouseType === 'VAN') {
          throw new HttpError(400, 'Default source warehouse cannot be another van warehouse.');
        }
      }

      const normCode = d.vehicleCode.trim().toUpperCase();
      const normReg = d.registrationNo.trim().toUpperCase();
      const vanWhCode = `VAN-${normCode}`;

      const dupVehicles = await tx
        .select({ id: vehicles.id, vehicleCode: vehicles.vehicleCode, registrationNo: vehicles.registrationNo })
        .from(vehicles)
        .where(eq(vehicles.companyId, tenant.companyId));
      if (dupVehicles.some((v: any) => v.vehicleCode === normCode)) {
        throw new HttpError(409, `Vehicle code ${normCode} is already registered in this company.`);
      }
      if (dupVehicles.some((v: any) => v.registrationNo === normReg)) {
        throw new HttpError(409, `Registration plate ${normReg} is already registered in this company.`);
      }

      // Business Rule 1: Dedicated separate inventory location (warehouseType = 'VAN')
      const [vanWh] = await tx
        .insert(warehouses)
        .values({
          companyId: tenant.companyId,
          branchId: d.branchId,
          name: `${normCode} (${normReg}) Mobile Van`,
          code: vanWhCode,
          warehouseType: 'VAN',
          address: `Mobile Fleet Unit ${normReg}`,
          allowNegativeStock: false,
          isActive: true,
        })
        .returning();

      const [veh] = await tx
        .insert(vehicles)
        .values({
          companyId: tenant.companyId,
          branchId: d.branchId,
          warehouseId: vanWh.id,
          vehicleCode: normCode,
          registrationNo: normReg,
          makeModel: d.makeModel.trim(),
          vehicleType: d.vehicleType,
          capacityKg: d.capacityKg.toFixed(2),
          assignedDriverId: d.assignedDriverId ?? null,
          assignedSalesmanId: d.assignedSalesmanId ?? null,
          defaultSourceWarehouseId: d.defaultSourceWarehouseId ?? null,
          fuelType: d.fuelType,
          currentOdometerKm: d.currentOdometerKm.toFixed(1),
          insuranceExpiry: d.insuranceExpiry || null,
          fitnessExpiry: d.fitnessExpiry || null,
          status: 'ACTIVE',
          notes: d.notes ?? null,
        })
        .returning();

      return { ...veh, vanWarehouseCode: vanWh.code, vanWarehouseName: vanWh.name };
    });

    await writeAuditLog({
      tenant,
      entityType: 'VEHICLE',
      entityId: created.id,
      action: 'REGISTER_VEHICLE',
      newValues: created,
    });

    res.status(201).json(created);
  } catch (error) {
    sendRouteError(res, error, 'Failed to register vehicle.');
  }
});

router.patch('/van-sales/vehicles/:id', requirePermission('van_sales', 'edit'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      makeModel: z.string().min(2).optional(),
      vehicleType: z.enum(['DELIVERY_VAN', 'SHEHZORE', 'MINI_TRUCK', 'REFRIGERATED_VAN', 'MOTORBIKE']).optional(),
      capacityKg: z.coerce.number().positive().optional(),
      assignedDriverId: z.string().uuid().optional().nullable(),
      assignedSalesmanId: z.string().uuid().optional().nullable(),
      defaultSourceWarehouseId: z.string().uuid().optional().nullable(),
      fuelType: z.enum(['DIESEL', 'PETROL', 'CNG', 'ELECTRIC']).optional(),
      currentOdometerKm: z.coerce.number().min(0).optional(),
      insuranceExpiry: z.string().optional().nullable(),
      fitnessExpiry: z.string().optional().nullable(),
      status: z.enum(['ACTIVE', 'MAINTENANCE', 'INACTIVE']).optional(),
      notes: z.string().optional().nullable(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const updated = await withTenantTx(tenant, async (tx) => {
      const existing = await assertCompanyRecord<any>(tx, vehicles, req.params.id, tenant.companyId, 'Vehicle');
      assertBranchAccess(tenant, existing.branchId, 'vehicle');

      if (d.assignedDriverId) {
        await assertCompanyRecord(tx, employees, d.assignedDriverId, tenant.companyId, 'Driver');
      }
      if (d.assignedSalesmanId) {
        await assertCompanyRecord(tx, salesmen, d.assignedSalesmanId, tenant.companyId, 'Salesman');
      }
      if (d.defaultSourceWarehouseId) {
        const srcWh = await assertCompanyRecord<any>(tx, warehouses, d.defaultSourceWarehouseId, tenant.companyId, 'Source warehouse');
        assertBranchAccess(tenant, srcWh.branchId, 'source warehouse');
        if (srcWh.warehouseType === 'VAN') throw new HttpError(400, 'Source warehouse cannot be a van warehouse.');
      }

      const [row] = await tx
        .update(vehicles)
        .set({
          ...(d.makeModel !== undefined ? { makeModel: d.makeModel } : {}),
          ...(d.vehicleType !== undefined ? { vehicleType: d.vehicleType } : {}),
          ...(d.capacityKg !== undefined ? { capacityKg: d.capacityKg.toFixed(2) } : {}),
          ...(d.assignedDriverId !== undefined ? { assignedDriverId: d.assignedDriverId } : {}),
          ...(d.assignedSalesmanId !== undefined ? { assignedSalesmanId: d.assignedSalesmanId } : {}),
          ...(d.defaultSourceWarehouseId !== undefined ? { defaultSourceWarehouseId: d.defaultSourceWarehouseId } : {}),
          ...(d.fuelType !== undefined ? { fuelType: d.fuelType } : {}),
          ...(d.currentOdometerKm !== undefined ? { currentOdometerKm: d.currentOdometerKm.toFixed(1) } : {}),
          ...(d.insuranceExpiry !== undefined ? { insuranceExpiry: d.insuranceExpiry || null } : {}),
          ...(d.fitnessExpiry !== undefined ? { fitnessExpiry: d.fitnessExpiry || null } : {}),
          ...(d.status !== undefined ? { status: d.status } : {}),
          ...(d.notes !== undefined ? { notes: d.notes } : {}),
          updatedAt: new Date(),
        })
        .where(eq(vehicles.id, existing.id))
        .returning();

      return row;
    });

    await writeAuditLog({
      tenant,
      entityType: 'VEHICLE',
      entityId: updated.id,
      action: 'UPDATE_VEHICLE',
      newValues: updated,
    });

    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Failed to update vehicle.');
  }
});

// Vehicle-wise Stock (Batch + Expiry + Movements)
router.get('/van-sales/vehicles/:id/stock', requirePermission('van_sales', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    assertVanSalesAccessRole(tenant);
    const showCosts = canViewInternalCosts(tenant);
    const todayStr = new Date().toISOString().slice(0, 10);

    const data = await withTenantTx(tenant, async (tx) => {
      const veh = await assertCompanyRecord<any>(tx, vehicles, req.params.id, tenant.companyId, 'Vehicle');
      assertBranchAccess(tenant, veh.branchId, 'vehicle stock');
      await assertSalesmanOwnsVehicle(tx, tenant, veh, 'vehicle stock');

      const [balances, movements] = await Promise.all([
        tx
          .select({
            balanceId: inventoryBalances.id,
            productId: products.id,
            sku: products.sku,
            productName: products.name,
            baseUnitId: products.baseUnitId,
            tradePrice: products.tradePrice,
            retailPrice: products.retailPrice,
            gstRate: products.gstRate,
            batchId: stockBatches.id,
            batchNumber: stockBatches.batchNumber,
            expiryDate: stockBatches.expiryDate,
            availableQty: inventoryBalances.availableQty,
            reservedQty: inventoryBalances.reservedQty,
            damagedQty: inventoryBalances.damagedQty,
            returnedQty: inventoryBalances.returnedQty,
            weightedAvgCost: inventoryBalances.weightedAvgCost,
          })
          .from(inventoryBalances)
          .innerJoin(products, eq(inventoryBalances.productId, products.id))
          .innerJoin(stockBatches, eq(inventoryBalances.batchId, stockBatches.id))
          .where(and(eq(inventoryBalances.companyId, tenant.companyId), eq(inventoryBalances.warehouseId, veh.warehouseId))),
        tx
          .select({
            id: stockMovements.id,
            movementType: stockMovements.movementType,
            qtyBaseUnits: stockMovements.qtyBaseUnits,
            unitCost: stockMovements.unitCost,
            balanceAfter: stockMovements.balanceAfter,
            referenceType: stockMovements.referenceType,
            referenceId: stockMovements.referenceId,
            notes: stockMovements.notes,
            createdAt: stockMovements.createdAt,
            sku: products.sku,
            productName: products.name,
            batchNumber: stockBatches.batchNumber,
          })
          .from(stockMovements)
          .innerJoin(products, eq(stockMovements.productId, products.id))
          .innerJoin(stockBatches, eq(stockMovements.batchId, stockBatches.id))
          .where(and(eq(stockMovements.companyId, tenant.companyId), eq(stockMovements.warehouseId, veh.warehouseId)))
          .orderBy(desc(stockMovements.createdAt))
          .limit(100),
      ]);

      const enrichedBalances = balances.map((b: any) => {
        const row: Record<string, any> = {
          ...b,
          isExpired: Boolean(b.expiryDate && b.expiryDate < todayStr),
        };
        if (showCosts) {
          row.stockValue = round2(Number(b.availableQty) * Number(b.weightedAvgCost));
        } else {
          delete row.weightedAvgCost;
        }
        return row;
      });

      const safeMovements = showCosts
        ? movements
        : movements.map((m: any) => {
            const copy = { ...m };
            delete copy.unitCost;
            return copy;
          });

      return { vehicle: veh, balances: enrichedBalances, movements: safeMovements };
    });

    res.json(data);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load vehicle stock.');
  }
});

// Opening Van Stock (into vehicle's dedicated van warehouse)
router.post('/van-sales/vehicles/:id/opening-stock', requirePermission('van_sales', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    assertVanSalesAccessRole(tenant);
    if (!tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN') {
      throw new HttpError(403, 'Forbidden: Salesmen cannot post opening van stock.');
    }
    const schema = z.object({
      productId: z.string().uuid(),
      unitId: z.string().uuid().optional(),
      qty: z.coerce.number().positive(),
      batchNumber: z.string().min(1),
      expiryDate: z.string().optional().nullable(),
      unitCostBase: z.coerce.number().min(0).default(0),
      notes: z.string().optional(),
      postToGl: z.boolean().default(true),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const result = await withTenantTx(tenant, async (tx) => {
      const veh = await assertCompanyRecord<any>(tx, vehicles, req.params.id, tenant.companyId, 'Vehicle');
      assertBranchAccess(tenant, veh.branchId, 'opening van stock');
      const prod = await assertCompanyRecord<any>(tx, products, d.productId, tenant.companyId, 'Product');

      const unitId = d.unitId || prod.baseUnitId;
      const qtyBaseUnits = await convertToBaseUnits(tx, tenant.companyId, prod.id, unitId, d.qty);
      const effectiveCost = d.unitCostBase > 0 ? d.unitCostBase : Number(prod.purchasePrice || 0);

      const stockRes = await recordStockIn(tx, {
        companyId: tenant.companyId,
        warehouseId: veh.warehouseId,
        productId: prod.id,
        batchNumber: d.batchNumber.trim(),
        expiryDate: d.expiryDate || null,
        qtyBaseUnits,
        unitCostBase: effectiveCost,
        movementType: 'OPENING',
        bucket: 'AVAILABLE',
        referenceType: 'VAN_OPENING_STOCK',
        referenceId: veh.id,
        notes: d.notes || `Opening stock on van ${veh.vehicleCode}`,
        createdBy: tenant.userId,
      });

      const openingVal = round2(qtyBaseUnits * effectiveCost);
      let journalEntryId: string | null = null;
      if (d.postToGl && openingVal > 0) {
        const invAccount = await getControlAccount(tx, tenant.companyId, 'INVENTORY');
        const [equityAccount] = await tx
          .select()
          .from(accounts)
          .where(and(eq(accounts.companyId, tenant.companyId), eq(accounts.accountType, 'EQUITY'), eq(accounts.isPostable, true)))
          .limit(1);
        if (equityAccount) {
          const je = await postJournalEntry(tx, {
            companyId: tenant.companyId,
            branchId: veh.branchId,
            voucherType: 'JV',
            entryDate: new Date().toISOString().slice(0, 10),
            description: `Opening van stock ${veh.vehicleCode} (${prod.sku} x ${qtyBaseUnits})`,
            referenceType: 'VAN_OPENING_STOCK',
            referenceId: veh.id,
            createdBy: tenant.userId,
            lines: [
              { accountId: invAccount.id, debit: openingVal, credit: 0, narration: `Van Opening Stock (${veh.vehicleCode})` },
              { accountId: equityAccount.id, debit: 0, credit: openingVal, narration: `Opening Inventory Balance (${veh.vehicleCode})` },
            ],
          });
          journalEntryId = je.id;
        }
      }

      return { ...stockRes, qtyBaseUnits, openingValue: openingVal, journalEntryId };
    });

    await writeAuditLog({
      tenant,
      entityType: 'VAN_OPENING_STOCK',
      entityId: req.params.id,
      action: 'RECORD_OPENING_STOCK',
      newValues: result,
    });

    res.status(201).json(result);
  } catch (error) {
    sendRouteError(res, error, 'Failed to record opening van stock.');
  }
});

// ============================================================================
// 3. VAN LOADING SHEETS, DAILY RUNS & WAREHOUSE -> VAN TRANSFERS
// ============================================================================

router.get('/van-sales/runs', requirePermission('van_sales', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    assertVanSalesAccessRole(tenant);
    const vehicleId = req.query.vehicleId as string | undefined;
    const status = req.query.status as string | undefined;
    const dateFrom = req.query.dateFrom as string | undefined;
    const dateTo = req.query.dateTo as string | undefined;

    const rows = await withTenantTx(tenant, async (tx) => {
      const conds: any[] = [eq(vanDailyRuns.companyId, tenant.companyId)];
      if (isBranchScopedRole(tenant) && tenant.branchId) {
        conds.push(eq(vanDailyRuns.branchId, tenant.branchId));
      }
      if (!tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN') {
        const callerSm = await resolveAuthenticatedSalesman(tx, tenant);
        conds.push(eq(vanDailyRuns.salesmanId, callerSm.id));
      }
      if (vehicleId) conds.push(eq(vanDailyRuns.vehicleId, vehicleId));
      if (status) conds.push(eq(vanDailyRuns.status, status));

      const allRuns = await tx
        .select()
        .from(vanDailyRuns)
        .where(and(...conds))
        .orderBy(desc(vanDailyRuns.runDate), desc(vanDailyRuns.createdAt));

      return allRuns.filter((r: any) => {
        if (dateFrom && r.runDate < dateFrom) return false;
        if (dateTo && r.runDate > dateTo) return false;
        return true;
      });
    });

    res.json(rows);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load van runs.');
  }
});

router.get('/van-sales/runs/:id', requirePermission('van_sales', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    assertVanSalesAccessRole(tenant);
    const showCosts = canViewInternalCosts(tenant);
    const detail = await withTenantTx(tenant, async (tx) => {
      const run = await assertCompanyRecord<any>(tx, vanDailyRuns, req.params.id, tenant.companyId, 'Van run');
      assertBranchAccess(tenant, run.branchId, 'van run');
      await assertSalesmanOwnsRun(tx, tenant, run, 'van run');

      const [veh, srcWh, vanWh, loadItems, orders, invoices, retRows, recRows, expRows, prodRows, unitRows, custRows] =
        await Promise.all([
          assertCompanyRecord<any>(tx, vehicles, run.vehicleId, tenant.companyId, 'Vehicle'),
          assertCompanyRecord<any>(tx, warehouses, run.sourceWarehouseId, tenant.companyId, 'Source warehouse'),
          assertCompanyRecord<any>(tx, warehouses, run.vanWarehouseId, tenant.companyId, 'Van warehouse'),
          tx.select().from(vanLoadingItems).where(eq(vanLoadingItems.vanRunId, run.id)),
          tx.select().from(salesOrders).where(and(eq(salesOrders.companyId, tenant.companyId), eq(salesOrders.vanRunId, run.id))).orderBy(desc(salesOrders.createdAt)),
          tx.select().from(salesInvoices).where(and(eq(salesInvoices.companyId, tenant.companyId), eq(salesInvoices.vanRunId, run.id))).orderBy(desc(salesInvoices.createdAt)),
          tx.select().from(returns).where(and(eq(returns.companyId, tenant.companyId), eq(returns.vanRunId, run.id))).orderBy(desc(returns.createdAt)),
          tx.select().from(receipts).where(and(eq(receipts.companyId, tenant.companyId), eq(receipts.vanRunId, run.id))).orderBy(desc(receipts.createdAt)),
          tx.select().from(vanExpenses).where(and(eq(vanExpenses.companyId, tenant.companyId), eq(vanExpenses.vanRunId, run.id))).orderBy(desc(vanExpenses.createdAt)),
          tx.select().from(products).where(eq(products.companyId, tenant.companyId)),
          tx.select().from(productUnits).where(eq(productUnits.companyId, tenant.companyId)),
          tx.select().from(customers).where(eq(customers.companyId, tenant.companyId)),
        ]);

      const prodMap = new Map<string, any>(prodRows.map((p: any) => [p.id, p]));
      const unitMap = new Map<string, any>(unitRows.map((u: any) => [u.id, u]));
      const custMap = new Map<string, any>(custRows.map((c: any) => [c.id, c]));
      const stockMap = await getWarehouseProductStockMap(tx, tenant.companyId, run.vanWarehouseId);

      // Include any product currently in vanWarehouse even if not yet on loading sheet
      const itemByProd = new Map<string, any>();
      for (const li of loadItems) {
        const prod = prodMap.get(li.productId);
        const unit = unitMap.get(li.unitId);
        const live = stockMap.get(li.productId) || { available: 0, sellable: 0, damaged: 0, returned: 0, avgCost: Number(li.unitCost) };
        const expectedRemaining = Number(
          (
            Number(li.openingQtyBase) +
            Number(li.loadedQtyBase) -
            Number(li.soldQtyBase) -
            Number(li.freeQtyBase) +
            Number(li.returnedSaleQtyBase) -
            Number(li.damagedQtyBase) -
            Number(li.unsoldReturnedQtyBase)
          ).toFixed(3)
        );
        itemByProd.set(li.productId, {
          ...li,
          sku: prod?.sku || '',
          productName: prod?.name || '',
          unitCode: unit?.shortCode || 'PCS',
          liveAvailableQty: live.available,
          liveSellableQty: live.sellable,
          liveDamagedQty: live.damaged,
          liveReturnedQty: live.returned,
          computedExpectedClosingQty: Math.max(0, expectedRemaining),
        });
      }

      for (const [prodId, stk] of stockMap.entries()) {
        if (!itemByProd.has(prodId) && (stk.available > 0 || stk.damaged > 0)) {
          const prod = prodMap.get(prodId);
          const unit = prod ? unitMap.get(prod.baseUnitId) : null;
          itemByProd.set(prodId, {
            id: null,
            vanRunId: run.id,
            productId: prodId,
            unitId: prod?.baseUnitId,
            sku: prod?.sku || '',
            productName: prod?.name || '',
            unitCode: unit?.shortCode || 'PCS',
            openingQtyBase: stk.available.toFixed(3),
            loadedQtyBase: '0.000',
            soldQtyBase: '0.000',
            freeQtyBase: '0.000',
            returnedSaleQtyBase: '0.000',
            damagedQtyBase: stk.damaged.toFixed(3),
            unsoldReturnedQtyBase: '0.000',
            closingExpectedQtyBase: stk.available.toFixed(3),
            physicalClosingQtyBase: stk.available.toFixed(3),
            varianceQtyBase: '0.000',
            unitCost: stk.avgCost.toFixed(4),
            unsoldReturnStatus: 'NONE',
            liveAvailableQty: stk.available,
            liveSellableQty: stk.sellable,
            liveDamagedQty: stk.damaged,
            liveReturnedQty: stk.returned,
            computedExpectedClosingQty: stk.available,
          });
        }
      }

      const enrichedOrders = orders.map((o: any) => ({
        ...o,
        customerName: o.customerId ? custMap.get(o.customerId)?.shopName || 'Customer' : 'Walk-in Cash Customer',
      }));
      const enrichedInvoices = invoices.map((i: any) => {
        const row: Record<string, any> = {
          ...i,
          customerName: i.customerId ? custMap.get(i.customerId)?.shopName || 'Customer' : 'Walk-in Cash Customer',
        };
        if (!showCosts) {
          delete row.cogsTotal;
        }
        return row;
      });
      const enrichedReceipts = recRows.map((r: any) => ({
        ...r,
        customerName: r.customerId ? custMap.get(r.customerId)?.shopName || 'Customer' : 'Customer',
      }));

      const safeItems = Array.from(itemByProd.values()).map((it: any) => {
        if (showCosts) return it;
        const copy = { ...it };
        delete copy.unitCost;
        return copy;
      });

      const vanCashExpenses = round2(
        expRows.filter((e: any) => e.paidFromType === 'VAN_CASH').reduce((s: number, e: any) => s + Number(e.amount), 0)
      );
      const vanCashRefunds = round2(
        retRows.filter((r: any) => !r.customerId && r.status === 'APPROVED').reduce((s: number, r: any) => s + Number(r.totalAmount), 0)
      );

      return {
        run,
        vehicle: veh,
        sourceWarehouse: srcWh,
        vanWarehouse: vanWh,
        items: safeItems,
        orders: enrichedOrders,
        invoices: enrichedInvoices,
        returns: retRows,
        receipts: enrichedReceipts,
        expenses: expRows,
        cashSummary: {
          expectedCashSales: Number(run.expectedCashSales),
          expectedCreditSales: Number(run.expectedCreditSales),
          expectedCashCollections: Number(run.expectedCashCollections),
          totalSalesReturns: Number(run.totalSalesReturns),
          totalExpenses: Number(run.totalExpenses),
          totalFuelExpense: Number(run.totalFuelExpense),
          vanCashExpenses,
          vanCashRefunds,
          expectedNetCash: Number(run.expectedNetCash),
          actualCashSubmitted: Number(run.actualCashSubmitted),
          cashVariance: Number(run.cashVariance),
        },
      };
    });

    res.json(detail);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load van run detail.');
  }
});

// Create Loading Sheet / Daily Van Run (Snapshots Opening Van Stock + Optionally Loads Warehouse -> Van Stock)
router.post('/van-sales/runs', requirePermission('van_sales', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    assertVanSalesAccessRole(tenant);
    const schema = z.object({
      vehicleId: z.string().uuid(),
      sourceWarehouseId: z.string().uuid().optional(),
      driverId: z.string().uuid().optional().nullable(),
      salesmanId: z.string().uuid().optional().nullable(),
      routeId: z.string().uuid().optional().nullable(),
      runDate: z.string(),
      openingOdometer: z.coerce.number().min(0).default(0),
      autoDispatch: z.boolean().default(false),
      notes: z.string().optional(),
      idempotencyKey: z.string().min(6).optional(),
      items: z
        .array(
          z.object({
            productId: z.string().uuid(),
            unitId: z.string().uuid().optional(),
            qty: z.coerce.number().positive(),
          })
        )
        .optional()
        .default([]),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const result = await withTenantTx(tenant, async (tx) => {
      if (d.idempotencyKey) {
        const existing = await tx
          .select()
          .from(vanDailyRuns)
          .where(and(eq(vanDailyRuns.companyId, tenant.companyId), eq(vanDailyRuns.idempotencyKey, d.idempotencyKey)));
        if (existing.length > 0) {
          return { deduplicated: true, run: existing[0] };
        }
      }

      const veh = await assertCompanyRecord<any>(tx, vehicles, d.vehicleId, tenant.companyId, 'Vehicle');
      assertBranchAccess(tenant, veh.branchId, 'van loading sheet');
      if (veh.status !== 'ACTIVE') {
        throw new HttpError(400, `Vehicle ${veh.vehicleCode} is currently ${veh.status} and cannot start a run.`);
      }

      // Ensure vehicle does not have another active unreconciled run
      const activeRuns = await tx
        .select()
        .from(vanDailyRuns)
        .where(and(eq(vanDailyRuns.companyId, tenant.companyId), eq(vanDailyRuns.vehicleId, veh.id)));
      const openRun = activeRuns.find((r: any) => r.status !== 'RECONCILED');
      if (openRun) {
        throw new HttpError(
          409,
          `Vehicle ${veh.vehicleCode} already has an open run (${openRun.runNumber}, status: ${openRun.status}). Please reconcile it before starting a new run.`
        );
      }

      const sourceWarehouseId = d.sourceWarehouseId || veh.defaultSourceWarehouseId;
      if (!sourceWarehouseId) {
        throw new HttpError(400, 'Source warehouse is required to create a van loading sheet.');
      }
      const srcWh = await assertCompanyRecord<any>(tx, warehouses, sourceWarehouseId, tenant.companyId, 'Source warehouse');
      assertBranchAccess(tenant, srcWh.branchId, 'source warehouse');
      if (srcWh.warehouseType === 'VAN') {
        throw new HttpError(400, 'Source warehouse cannot be a van warehouse.');
      }

      const callerSm =
        !tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN'
          ? await resolveAuthenticatedSalesman(tx, tenant)
          : null;
      if (callerSm) {
        if (callerSm.distributorId) {
          throw new HttpError(403, 'Forbidden: Distributor salesman cannot load stock from company warehouses.');
        }
        if (veh.assignedSalesmanId && veh.assignedSalesmanId !== callerSm.id) {
          throw new HttpError(403, 'Forbidden: Cannot start a van run for another salesman\'s vehicle.');
        }
        if (d.salesmanId && d.salesmanId !== callerSm.id) {
          throw new HttpError(403, 'Forbidden: Cannot start a van run on behalf of another salesman.');
        }
      }

      const driverId = d.driverId !== undefined ? d.driverId : veh.assignedDriverId;
      const salesmanId = callerSm ? callerSm.id : d.salesmanId !== undefined ? d.salesmanId : veh.assignedSalesmanId;
      if (driverId) await assertCompanyRecord(tx, employees, driverId, tenant.companyId, 'Driver');
      if (salesmanId) await assertCompanyRecord(tx, salesmen, salesmanId, tenant.companyId, 'Salesman');
      if (d.routeId) {
        const rt = await assertCompanyRecord<any>(tx, routes, d.routeId, tenant.companyId, 'Route');
        if (callerSm && rt.salesmanId && rt.salesmanId !== callerSm.id) {
          throw new HttpError(403, 'Forbidden: Cannot assign another salesman\'s route to this run.');
        }
      }

      const runNumber = `VAN-${veh.vehicleCode}-${Date.now().toString().slice(-6)}`;
      const initialStatus = d.items.length > 0 ? (d.autoDispatch ? 'DISPATCHED' : 'LOADED') : 'DRAFT';

      const [run] = await tx
        .insert(vanDailyRuns)
        .values({
          companyId: tenant.companyId,
          branchId: veh.branchId,
          vehicleId: veh.id,
          vanWarehouseId: veh.warehouseId,
          sourceWarehouseId,
          driverId: driverId ?? null,
          salesmanId: salesmanId ?? null,
          routeId: d.routeId ?? null,
          runNumber,
          runDate: d.runDate,
          status: initialStatus,
          openingOdometer: (d.openingOdometer || Number(veh.currentOdometerKm || 0)).toFixed(1),
          reconciliationNotes: d.notes ?? null,
          idempotencyKey: d.idempotencyKey ?? null,
          createdBy: tenant.userId,
        })
        .returning();

      // 1. Snapshot opening stock already on the van warehouse
      const existingStockMap = await getWarehouseProductStockMap(tx, tenant.companyId, veh.warehouseId);
      const loadingLineMap = new Map<string, any>();

      for (const [prodId, stk] of existingStockMap.entries()) {
        if (stk.available <= 0) continue;
        const prod = await assertCompanyRecord<any>(tx, products, prodId, tenant.companyId, 'Product');
        const [li] = await tx
          .insert(vanLoadingItems)
          .values({
            companyId: tenant.companyId,
            vanRunId: run.id,
            productId: prodId,
            unitId: prod.baseUnitId,
            openingQtyBase: stk.available.toFixed(3),
            loadedQtyBase: '0.000',
            closingExpectedQtyBase: stk.available.toFixed(3),
            unitCost: stk.avgCost.toFixed(4),
          })
          .returning();
        loadingLineMap.set(prodId, li);
      }

      // 2. Transfer requested stock from Source Warehouse -> Van Warehouse (Rule 2 + Rule 6)
      if (d.items.length > 0) {
        const transferNumber = `VLOAD-${Date.now().toString().slice(-6)}`;
        const [tr] = await tx
          .insert(warehouseTransfers)
          .values({
            companyId: tenant.companyId,
            transferNumber,
            sourceWarehouseId,
            destWarehouseId: veh.warehouseId,
            status: 'RECEIVED',
            notes: `Van Loading Sheet ${runNumber} (${veh.vehicleCode})`,
            receivedAt: new Date(),
            createdBy: tenant.userId,
          })
          .returning();

        for (const item of d.items) {
          const prod = await assertCompanyRecord<any>(tx, products, item.productId, tenant.companyId, 'Product');
          const unitId = item.unitId || prod.baseUnitId;
          const loadBaseQty = await convertToBaseUnits(tx, tenant.companyId, prod.id, unitId, item.qty);

          const outResult = await deductStockFEFO(tx, {
            companyId: tenant.companyId,
            warehouseId: sourceWarehouseId,
            productId: prod.id,
            requiredBaseQty: loadBaseQty,
            movementType: 'TRANSFER_OUT',
            referenceType: 'VAN_LOADING',
            referenceId: run.id,
            notes: `Loaded onto van ${veh.vehicleCode} (${runNumber})`,
            createdBy: tenant.userId,
          });

          for (const alloc of outResult.allocations) {
            await tx.insert(warehouseTransferItems).values({
              transferId: tr.id,
              productId: prod.id,
              batchId: alloc.batchId,
              qtyBaseUnits: alloc.qtyDeducted.toFixed(3),
            });

            await recordStockIn(tx, {
              companyId: tenant.companyId,
              warehouseId: veh.warehouseId,
              productId: prod.id,
              batchNumber: alloc.batchNumber,
              lotNumber: alloc.lotNumber,
              mfgDate: alloc.mfgDate,
              expiryDate: alloc.expiryDate,
              qtyBaseUnits: alloc.qtyDeducted,
              unitCostBase: alloc.costPrice,
              movementType: 'TRANSFER_IN',
              referenceType: 'VAN_LOADING',
              referenceId: run.id,
              notes: `Van loading from ${srcWh.code} (${runNumber})`,
              createdBy: tenant.userId,
            });
          }

          const avgLoadedCost = outResult.totalCogs / (loadBaseQty || 1);
          const existingLi = loadingLineMap.get(prod.id);
          if (existingLi) {
            const newLoaded = Number((Number(existingLi.loadedQtyBase) + loadBaseQty).toFixed(3));
            const newClosing = Number((Number(existingLi.openingQtyBase) + newLoaded).toFixed(3));
            const [updLi] = await tx
              .update(vanLoadingItems)
              .set({
                loadedQtyBase: newLoaded.toFixed(3),
                closingExpectedQtyBase: newClosing.toFixed(3),
                unitCost: avgLoadedCost.toFixed(4),
              })
              .where(eq(vanLoadingItems.id, existingLi.id))
              .returning();
            loadingLineMap.set(prod.id, updLi);
          } else {
            const [newLi] = await tx
              .insert(vanLoadingItems)
              .values({
                companyId: tenant.companyId,
                vanRunId: run.id,
                productId: prod.id,
                unitId: prod.baseUnitId,
                batchId: outResult.allocations[0]?.batchId ?? null,
                openingQtyBase: '0.000',
                loadedQtyBase: loadBaseQty.toFixed(3),
                closingExpectedQtyBase: loadBaseQty.toFixed(3),
                unitCost: avgLoadedCost.toFixed(4),
              })
              .returning();
            loadingLineMap.set(prod.id, newLi);
          }
        }
      }

      if (d.openingOdometer > Number(veh.currentOdometerKm || 0)) {
        await tx
          .update(vehicles)
          .set({ currentOdometerKm: d.openingOdometer.toFixed(1), updatedAt: new Date() })
          .where(eq(vehicles.id, veh.id));
      }

      return { deduplicated: false, run };
    });

    if (!result.deduplicated) {
      await writeAuditLog({
        tenant,
        entityType: 'VAN_DAILY_RUN',
        entityId: result.run.id,
        action: 'CREATE_LOADING_SHEET',
        newValues: result.run,
      });
    }

    res.status(result.deduplicated ? 200 : 201).json(result.run);
  } catch (error) {
    sendRouteError(res, error, 'Failed to create van loading sheet.');
  }
});

// Load additional stock onto an existing run (Warehouse -> Van)
router.post('/van-sales/runs/:id/load', requirePermission('van_sales', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      sourceWarehouseId: z.string().uuid().optional(),
      items: z
        .array(
          z.object({
            productId: z.string().uuid(),
            unitId: z.string().uuid().optional(),
            qty: z.coerce.number().positive(),
          })
        )
        .min(1),
      notes: z.string().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const updatedRun = await withTenantTx(tenant, async (tx) => {
      const [run] = await tx
        .select()
        .from(vanDailyRuns)
        .where(and(eq(vanDailyRuns.id, req.params.id), eq(vanDailyRuns.companyId, tenant.companyId)))
        .for('update');
      if (!run) throw new HttpError(404, 'Van run not found.');
      assertBranchAccess(tenant, run.branchId, 'van loading');
      assertVanSalesAccessRole(tenant);
      const loadCallerSm = await assertSalesmanOwnsRun(tx, tenant, run, 'van run');
      if (loadCallerSm?.distributorId) {
        throw new HttpError(403, 'Forbidden: Distributor salesman cannot load stock from company warehouses.');
      }

      if (run.status === 'RECONCILED') {
        throw new HttpError(409, 'Cannot load stock onto an already reconciled van run.');
      }

      const srcWhId = d.sourceWarehouseId || run.sourceWarehouseId;
      const srcWh = await assertCompanyRecord<any>(tx, warehouses, srcWhId, tenant.companyId, 'Source warehouse');
      assertBranchAccess(tenant, srcWh.branchId, 'source warehouse');
      if (srcWh.warehouseType === 'VAN') throw new HttpError(400, 'Source warehouse cannot be a van warehouse.');

      const veh = await assertCompanyRecord<any>(tx, vehicles, run.vehicleId, tenant.companyId, 'Vehicle');
      const transferNumber = `VLOAD-${Date.now().toString().slice(-6)}`;

      const [tr] = await tx
        .insert(warehouseTransfers)
        .values({
          companyId: tenant.companyId,
          transferNumber,
          sourceWarehouseId: srcWhId,
          destWarehouseId: run.vanWarehouseId,
          status: 'RECEIVED',
          notes: d.notes || `Additional load for ${run.runNumber}`,
          receivedAt: new Date(),
          createdBy: tenant.userId,
        })
        .returning();

      for (const item of d.items) {
        const prod = await assertCompanyRecord<any>(tx, products, item.productId, tenant.companyId, 'Product');
        const unitId = item.unitId || prod.baseUnitId;
        const loadBaseQty = await convertToBaseUnits(tx, tenant.companyId, prod.id, unitId, item.qty);

        const outResult = await deductStockFEFO(tx, {
          companyId: tenant.companyId,
          warehouseId: srcWhId,
          productId: prod.id,
          requiredBaseQty: loadBaseQty,
          movementType: 'TRANSFER_OUT',
          referenceType: 'VAN_LOADING',
          referenceId: run.id,
          notes: `Loaded onto van ${veh.vehicleCode} (${run.runNumber})`,
          createdBy: tenant.userId,
        });

        for (const alloc of outResult.allocations) {
          await tx.insert(warehouseTransferItems).values({
            transferId: tr.id,
            productId: prod.id,
            batchId: alloc.batchId,
            qtyBaseUnits: alloc.qtyDeducted.toFixed(3),
          });

          await recordStockIn(tx, {
            companyId: tenant.companyId,
            warehouseId: run.vanWarehouseId,
            productId: prod.id,
            batchNumber: alloc.batchNumber,
            lotNumber: alloc.lotNumber,
            mfgDate: alloc.mfgDate,
            expiryDate: alloc.expiryDate,
            qtyBaseUnits: alloc.qtyDeducted,
            unitCostBase: alloc.costPrice,
            movementType: 'TRANSFER_IN',
            referenceType: 'VAN_LOADING',
            referenceId: run.id,
            notes: `Van loading from ${srcWh.code} (${run.runNumber})`,
            createdBy: tenant.userId,
          });
        }

        const avgCost = outResult.totalCogs / (loadBaseQty || 1);
        const [existingLi] = await tx
          .select()
          .from(vanLoadingItems)
          .where(and(eq(vanLoadingItems.vanRunId, run.id), eq(vanLoadingItems.productId, prod.id)));

        if (existingLi) {
          const newLoaded = Number((Number(existingLi.loadedQtyBase) + loadBaseQty).toFixed(3));
          const expected = Number(
            (
              Number(existingLi.openingQtyBase) +
              newLoaded -
              Number(existingLi.soldQtyBase) -
              Number(existingLi.freeQtyBase) +
              Number(existingLi.returnedSaleQtyBase) -
              Number(existingLi.damagedQtyBase) -
              Number(existingLi.unsoldReturnedQtyBase)
            ).toFixed(3)
          );
          await tx
            .update(vanLoadingItems)
            .set({
              loadedQtyBase: newLoaded.toFixed(3),
              closingExpectedQtyBase: Math.max(0, expected).toFixed(3),
              unitCost: avgCost.toFixed(4),
            })
            .where(eq(vanLoadingItems.id, existingLi.id));
        } else {
          await tx.insert(vanLoadingItems).values({
            companyId: tenant.companyId,
            vanRunId: run.id,
            productId: prod.id,
            unitId: prod.baseUnitId,
            batchId: outResult.allocations[0]?.batchId ?? null,
            openingQtyBase: '0.000',
            loadedQtyBase: loadBaseQty.toFixed(3),
            closingExpectedQtyBase: loadBaseQty.toFixed(3),
            unitCost: avgCost.toFixed(4),
          });
        }
      }

      const nextStatus = run.status === 'DRAFT' ? 'LOADED' : run.status;
      const [upd] = await tx
        .update(vanDailyRuns)
        .set({ status: nextStatus, updatedAt: new Date() })
        .where(eq(vanDailyRuns.id, run.id))
        .returning();

      return upd;
    });

    await writeAuditLog({
      tenant,
      entityType: 'VAN_DAILY_RUN',
      entityId: updatedRun.id,
      action: 'LOAD_VAN_STOCK',
      newValues: d,
    });

    res.json(updatedRun);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load stock onto van.');
  }
});

// Dispatch Van Run
router.post('/van-sales/runs/:id/dispatch', requirePermission('van_sales', 'edit'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      openingOdometer: z.coerce.number().min(0).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const updated = await withTenantTx(tenant, async (tx) => {
      const [run] = await tx
        .select()
        .from(vanDailyRuns)
        .where(and(eq(vanDailyRuns.id, req.params.id), eq(vanDailyRuns.companyId, tenant.companyId)))
        .for('update');
      if (!run) throw new HttpError(404, 'Van run not found.');
      assertBranchAccess(tenant, run.branchId, 'van dispatch');

      if (run.status === 'RECONCILED') {
        throw new HttpError(409, 'Run is already reconciled.');
      }

      const [upd] = await tx
        .update(vanDailyRuns)
        .set({
          status: 'DISPATCHED',
          ...(parsed.data.openingOdometer !== undefined ? { openingOdometer: parsed.data.openingOdometer.toFixed(1) } : {}),
          updatedAt: new Date(),
        })
        .where(eq(vanDailyRuns.id, run.id))
        .returning();

      return upd;
    });

    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Failed to dispatch van run.');
  }
});

// ============================================================================
// 4. DIRECT VAN SALES (CASH & CREDIT), CUSTOMER ORDERS & INVOICES
// ============================================================================

async function executeVanDirectInvoice(
  tx: any,
  tenant: any,
  run: any,
  veh: any,
  params: {
    customerId: string | null;
    saleType: 'CASH' | 'CREDIT';
    saleDate: string;
    notes?: string;
    requestedSchemeIds?: string[];
    applyAutoSchemes?: boolean;
    idempotencyKey?: string;
    items: {
      productId: string;
      unitId: string;
      qty: number;
      unitPrice: number;
      discountAmount: number;
      gstRate: number;
    }[];
  }
) {
  let partyName = 'Walk-in Cash Customer';
  let partyNtn: string | null = null;
  let custRow: any = null;

  if (params.customerId) {
    const [cust] = await tx
      .select()
      .from(customers)
      .where(and(eq(customers.id, params.customerId), eq(customers.companyId, tenant.companyId)))
      .for('update');
    if (!cust) throw new HttpError(404, 'Customer not found in active company.');
    assertBranchAccess(tenant, cust.branchId, 'customer');
    custRow = cust;
    partyName = cust.shopName;
    partyNtn = cust.ntn;
  } else if (params.saleType === 'CREDIT') {
    throw new HttpError(400, 'Customer selection is mandatory for Credit van sales.');
  }

  let subtotal = 0;
  const preSchemeItems: any[] = [];
  for (let i = 0; i < params.items.length; i++) {
    const item = params.items[i];
    const prod = await assertCompanyRecord<any>(tx, products, item.productId, tenant.companyId, 'Product');
    if (prod.status !== 'ACTIVE') throw new HttpError(400, `Product ${prod.sku} is inactive.`);
    const baseQty = await convertToBaseUnits(tx, tenant.companyId, prod.id, item.unitId, item.qty);
    const lineGross = round2(item.qty * item.unitPrice);
    if (item.discountAmount > lineGross) throw new HttpError(400, `Discount exceeds line gross for ${prod.sku}.`);
    const effectiveBasePrice = (lineGross - item.discountAmount) / (baseQty || 1);
    if (Number(prod.minSellingPrice) > 0 && effectiveBasePrice + 0.01 < Number(prod.minSellingPrice)) {
      throw new HttpError(400, `Price violation for ${prod.sku}: below minimum selling price Rs. ${Number(prod.minSellingPrice).toFixed(2)}.`);
    }
    subtotal = round2(subtotal + lineGross);
    preSchemeItems.push({ ...item, prod, lineIndex: i, baseQty, lineGross });
  }

  const schemeEval = await evaluateAndCalculateSchemes(tx, {
    companyId: tenant.companyId,
    branchId: run.branchId,
    orderDate: params.saleDate,
    customerId: params.customerId,
    lines: preSchemeItems.map((p) => ({
      lineIndex: p.lineIndex,
      productId: p.productId,
      baseQty: p.baseQty,
      lineGrossBeforeDiscount: p.lineGross,
      manualDiscount: p.discountAmount,
      gstRate: p.gstRate,
    })),
    requestedSchemeIds: params.requestedSchemeIds,
    applyAutoSchemes: params.applyAutoSchemes ?? true,
    reserve: true,
  });

  let discountTotal = 0;
  let taxTotal = 0;
  const prepared: any[] = [];
  for (let i = 0; i < preSchemeItems.length; i++) {
    const item = preSchemeItems[i];
    const schLine = schemeEval.lineResults[i];
    const totalLineDiscount = round2(item.discountAmount + schLine.schemeDiscountAmount);
    const lineNetBeforeTax = round2(Math.max(0, item.lineGross - totalLineDiscount));
    const lineTax = round2((lineNetBeforeTax * item.gstRate) / 100);
    discountTotal = round2(discountTotal + totalLineDiscount);
    taxTotal = round2(taxTotal + lineTax);
    prepared.push({
      ...item,
      freeBaseQty: schLine.freeBaseQty,
      totalLineDiscount,
      appliedSchemeId: schLine.appliedSchemeId,
      appliedSchemeCode: schLine.appliedSchemeCode,
      taxAmount: lineTax,
      lineTotal: round2(lineNetBeforeTax + lineTax),
    });
  }
  const netTotal = round2(subtotal - discountTotal + taxTotal);

  let effectiveDueDate: string | null = params.saleType === 'CASH' ? params.saleDate : null;
  if (custRow && params.saleType === 'CREDIT') {
    const check = await enforceCreditControlBeforeSale(tx, {
      companyId: tenant.companyId,
      branchId: run.branchId,
      partyType: 'CUSTOMER',
      partyId: custRow.id,
      saleAmount: netTotal,
      orderDate: params.saleDate,
    });
    effectiveDueDate = check.effectiveDueDate;
  }

  const orderNumber = `VSO-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`;
  const invoiceNumber = `VINV-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`;

  const [so] = await tx
    .insert(salesOrders)
    .values({
      companyId: tenant.companyId,
      branchId: run.branchId,
      warehouseId: run.vanWarehouseId,
      orderNumber,
      orderSource: 'VAN_SALES',
      customerId: params.customerId,
      salesmanId: run.salesmanId,
      vehicleId: run.vehicleId,
      vanRunId: run.id,
      saleType: params.saleType,
      orderDate: params.saleDate,
      status: 'INVOICED',
      subtotal: subtotal.toFixed(2),
      discountTotal: discountTotal.toFixed(2),
      taxTotal: taxTotal.toFixed(2),
      netTotal: netTotal.toFixed(2),
      schemeAppliedSummary: schemeEval.summary.length > 0 ? schemeEval.summary : null,
      notes: params.notes ?? `Direct van sale (${veh.vehicleCode})`,
      idempotencyKey: params.idempotencyKey ?? null,
      approvedBy: tenant.userId,
      createdBy: tenant.userId,
    })
    .returning();

  const insertedOrderItemByIdx = new Map<number, string>();
  for (let i = 0; i < prepared.length; i++) {
    const item = prepared[i];
    const [soItem] = await tx
      .insert(salesOrderItems)
      .values({
        salesOrderId: so.id,
        productId: item.productId,
        unitId: item.unitId,
        qty: item.qty.toFixed(3),
        baseQty: item.baseQty.toFixed(3),
        freeBaseQty: item.freeBaseQty.toFixed(3),
        unitPrice: item.unitPrice.toFixed(4),
        discountAmount: item.totalLineDiscount.toFixed(2),
        taxAmount: item.taxAmount.toFixed(2),
        lineTotal: item.lineTotal.toFixed(2),
        appliedSchemeId: item.appliedSchemeId,
        appliedSchemeCode: item.appliedSchemeCode,
      })
      .returning();
    insertedOrderItemByIdx.set(i, soItem.id);
  }

  // Insert reserved scheme apps first
  const insertedApps: any[] = [];
  for (const app of schemeEval.applications) {
    const [sa] = await tx
      .insert(schemeApplications)
      .values({
        companyId: tenant.companyId,
        branchId: run.branchId,
        schemeId: app.schemeId,
        salesOrderId: so.id,
        salesOrderItemId: insertedOrderItemByIdx.get(app.lineIndex) ?? null,
        productId: app.productId,
        freeProductId: app.freeProductId,
        distributorId: app.distributorId,
        customerId: app.customerId,
        territoryId: app.territoryId,
        paidBaseQty: app.paidBaseQty.toFixed(3),
        freeBaseQty: app.freeBaseQty.toFixed(3),
        discountAmount: app.discountAmount.toFixed(2),
        freeGoodsCost: app.estimatedFreeGoodsCost.toFixed(2),
        totalExpenseValue: app.totalEstimatedExpense.toFixed(2),
        status: 'RESERVED',
        appliedDate: params.saleDate,
      })
      .returning();
    insertedApps.push(sa);
  }

  // Deduct exclusively from Van Warehouse via FEFO (Business Rule 3 & Rule 6: expired batches rejected)
  let paidCogs = 0;
  let freeCogs = 0;
  const invoiceLinesToInsert: any[] = [];
  const appFinalUpdates: { app: any; actualFreeCost: number; totalActualExpense: number; expenseAccountId: string }[] = [];
  const qtySoldByProduct = new Map<string, { paid: number; free: number }>();

  const trackSold = (pid: string, paid: number, free: number) => {
    const cur = qtySoldByProduct.get(pid) || { paid: 0, free: 0 };
    cur.paid = Number((cur.paid + paid).toFixed(3));
    cur.free = Number((cur.free + free).toFixed(3));
    qtySoldByProduct.set(pid, cur);
  };

  for (let i = 0; i < prepared.length; i++) {
    const item = prepared[i];
    const soItemId = insertedOrderItemByIdx.get(i)!;
    const paidBase = item.baseQty;

    if (paidBase > 0) {
      const fefoPaid = await deductStockFEFO(tx, {
        companyId: tenant.companyId,
        warehouseId: run.vanWarehouseId,
        productId: item.productId,
        requiredBaseQty: paidBase,
        movementType: 'SALE_OUT',
        referenceType: 'VAN_SALES_INVOICE',
        referenceId: invoiceNumber,
        notes: `Van sale ${invoiceNumber} (${veh.vehicleCode})`,
        createdBy: tenant.userId,
      });
      paidCogs = round2(paidCogs + fefoPaid.totalCogs);
      trackSold(item.productId, paidBase, 0);
      const paidUnitPriceBase = item.lineTotal / (paidBase || 1);

      for (const alloc of fefoPaid.allocations) {
        invoiceLinesToInsert.push({
          productId: item.productId,
          batchId: alloc.batchId,
          baseQty: alloc.qtyDeducted.toFixed(3),
          freeBaseQty: '0.000',
          isFreeItem: false,
          appliedSchemeId: item.appliedSchemeId ?? null,
          unitPrice: paidUnitPriceBase.toFixed(4),
          costPrice: alloc.costPrice.toFixed(4),
          taxAmount: ((item.taxAmount * alloc.qtyDeducted) / (paidBase || 1)).toFixed(2),
          lineTotal: (paidUnitPriceBase * alloc.qtyDeducted).toFixed(2),
        });
      }
    }

    const itemApps = insertedApps.filter((a: any) => a.salesOrderItemId === soItemId);
    for (const app of itemApps) {
      const freeQty = Number(app.freeBaseQty);
      let actualFreeCost = 0;
      if (freeQty > 0) {
        const freeTargetProdId = app.freeProductId || item.productId;
        const fefoFree = await deductStockFEFO(tx, {
          companyId: tenant.companyId,
          warehouseId: run.vanWarehouseId,
          productId: freeTargetProdId,
          requiredBaseQty: freeQty,
          movementType: 'SALE_OUT',
          referenceType: 'VAN_SALES_FREE_SCHEME',
          referenceId: invoiceNumber,
          notes: `Van promotional free goods (${invoiceNumber})`,
          createdBy: tenant.userId,
        });
        freeCogs = round2(freeCogs + fefoFree.totalCogs);
        actualFreeCost = fefoFree.totalCogs;
        trackSold(freeTargetProdId, 0, freeQty);

        for (const alloc of fefoFree.allocations) {
          invoiceLinesToInsert.push({
            productId: freeTargetProdId,
            batchId: alloc.batchId,
            baseQty: '0.000',
            freeBaseQty: alloc.qtyDeducted.toFixed(3),
            isFreeItem: true,
            appliedSchemeId: app.schemeId,
            unitPrice: '0.0000',
            costPrice: alloc.costPrice.toFixed(4),
            taxAmount: '0.00',
            lineTotal: '0.00',
          });
        }
      }

      const [schRow] = await tx
        .select()
        .from(tradeSchemes)
        .where(and(eq(tradeSchemes.id, app.schemeId), eq(tradeSchemes.companyId, tenant.companyId)));
      const expAcc = await getSchemeExpenseAccount(tx, tenant.companyId, schRow?.expenseAccountId);
      appFinalUpdates.push({
        app,
        actualFreeCost,
        totalActualExpense: round2(Number(app.discountAmount) + actualFreeCost),
        expenseAccountId: expAcc.id,
      });
    }
  }

  const totalCogs = round2(paidCogs + freeCogs);

  // Double-Entry GL (Rule 7)
  const debitAccount = await getControlAccount(tx, tenant.companyId, params.saleType === 'CASH' ? 'CASH' : 'AR');
  const salesAccount = await getControlAccount(tx, tenant.companyId, 'SALES');
  const taxAccount = await getControlAccount(tx, tenant.companyId, 'TAX_PAYABLE');
  const cogsAccount = await getControlAccount(tx, tenant.companyId, 'COGS');
  const invAccount = await getControlAccount(tx, tenant.companyId, 'INVENTORY');

  const totalSchemeDiscount = round2(appFinalUpdates.reduce((s, u) => s + Number(u.app.discountAmount), 0));
  const manualDiscountOnly = round2(Math.max(0, discountTotal - totalSchemeDiscount));
  const grossSalesCredit = round2(subtotal - manualDiscountOnly);
  const netSalesExclTax = round2(subtotal - discountTotal);
  const schemeExpenseTotal = round2(totalSchemeDiscount + freeCogs);

  const jeLines: any[] = [
    {
      accountId: debitAccount.id,
      partyType: params.customerId ? 'CUSTOMER' : 'NONE',
      partyId: params.customerId || null,
      debit: netTotal,
      credit: 0,
      narration: `${invoiceNumber} (${partyName} - Van ${veh.vehicleCode})`,
    },
    {
      accountId: salesAccount.id,
      debit: 0,
      credit: grossSalesCredit,
      narration: `Van Sales Revenue ${invoiceNumber}`,
    },
  ];

  const expenseByAccount = new Map<string, number>();
  for (const u of appFinalUpdates) {
    if (u.totalActualExpense > 0) {
      expenseByAccount.set(u.expenseAccountId, round2((expenseByAccount.get(u.expenseAccountId) || 0) + u.totalActualExpense));
    }
  }
  for (const [expAccId, expAmt] of expenseByAccount.entries()) {
    if (expAmt > 0) {
      jeLines.push({
        accountId: expAccId,
        debit: expAmt,
        credit: 0,
        narration: `Van Trade Scheme Expense (${invoiceNumber})`,
      });
    }
  }

  if (taxTotal > 0) {
    jeLines.push({ accountId: taxAccount.id, debit: 0, credit: taxTotal, narration: `GST Payable on ${invoiceNumber}` });
  }
  if (paidCogs > 0) {
    jeLines.push({ accountId: cogsAccount.id, debit: paidCogs, credit: 0, narration: `Van COGS ${invoiceNumber}` });
  }
  if (totalCogs > 0) {
    jeLines.push({ accountId: invAccount.id, debit: 0, credit: totalCogs, narration: `Van Inventory Deduction ${invoiceNumber}` });
  }

  const je = await postJournalEntry(tx, {
    companyId: tenant.companyId,
    branchId: run.branchId,
    voucherType: 'SALES',
    entryDate: params.saleDate,
    description: `Van Sale ${invoiceNumber} (${partyName} / ${veh.vehicleCode})`,
    referenceType: 'VAN_SALES_INVOICE',
    referenceId: so.id,
    createdBy: tenant.userId,
    lines: jeLines,
  });

  const [inv] = await tx
    .insert(salesInvoices)
    .values({
      companyId: tenant.companyId,
      branchId: run.branchId,
      warehouseId: run.vanWarehouseId,
      salesOrderId: so.id,
      customerId: params.customerId,
      salesmanId: run.salesmanId,
      vehicleId: run.vehicleId,
      vanRunId: run.id,
      invoiceNumber,
      fbrInvoiceNumber: `FBR-VAN-${Date.now().toString().slice(-8)}`,
      invoiceDate: params.saleDate,
      dueDate: effectiveDueDate,
      saleType: params.saleType,
      subtotal: subtotal.toFixed(2),
      discountTotal: discountTotal.toFixed(2),
      taxTotal: taxTotal.toFixed(2),
      netTotal: netTotal.toFixed(2),
      cogsTotal: totalCogs.toFixed(2),
      schemeExpenseTotal: schemeExpenseTotal.toFixed(2),
      paidAmount: params.saleType === 'CASH' ? netTotal.toFixed(2) : '0.00',
      paymentStatus: params.saleType === 'CASH' ? 'PAID' : 'UNPAID',
      journalEntryId: je.id,
      createdBy: tenant.userId,
    })
    .returning();

  for (const l of invoiceLinesToInsert) {
    await tx.insert(salesInvoiceItems).values({ salesInvoiceId: inv.id, ...l });
  }

  for (const u of appFinalUpdates) {
    await tx
      .update(schemeApplications)
      .set({
        status: 'POSTED',
        salesInvoiceId: inv.id,
        journalEntryId: je.id,
        freeGoodsCost: u.actualFreeCost.toFixed(2),
        totalExpenseValue: u.totalActualExpense.toFixed(2),
      })
      .where(eq(schemeApplications.id, u.app.id));
  }

  await tx.insert(deliveryChallans).values({
    companyId: tenant.companyId,
    branchId: run.branchId,
    warehouseId: run.vanWarehouseId,
    salesInvoiceId: inv.id,
    salesOrderId: so.id,
    vehicleId: run.vehicleId,
    driverId: run.driverId,
    challanNumber: `DC-VAN-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`,
    vehicleNo: veh.registrationNo,
    status: 'DELIVERED',
    stockDeducted: true,
    deliveredAt: new Date(),
    createdBy: tenant.userId,
    deliveredBy: tenant.userId,
  });

  await tx.insert(taxRecords).values({
    companyId: tenant.companyId,
    invoiceType: 'SALES',
    invoiceId: inv.id,
    invoiceNumber,
    partyName,
    ntn: partyNtn,
    taxableAmount: netSalesExclTax.toFixed(2),
    gstRate: '18.00',
    gstAmount: taxTotal.toFixed(2),
    periodMonth: params.saleDate.slice(0, 7),
  });

  // Update vanLoadingItems sold & free quantities
  for (const [prodId, sold] of qtySoldByProduct.entries()) {
    const [li] = await tx
      .select()
      .from(vanLoadingItems)
      .where(and(eq(vanLoadingItems.vanRunId, run.id), eq(vanLoadingItems.productId, prodId)));
    if (li) {
      const newSold = Number((Number(li.soldQtyBase) + sold.paid).toFixed(3));
      const newFree = Number((Number(li.freeQtyBase) + sold.free).toFixed(3));
      const expectedClosing = Number(
        (
          Number(li.openingQtyBase) +
          Number(li.loadedQtyBase) -
          newSold -
          newFree +
          Number(li.returnedSaleQtyBase) -
          Number(li.damagedQtyBase) -
          Number(li.unsoldReturnedQtyBase)
        ).toFixed(3)
      );
      await tx
        .update(vanLoadingItems)
        .set({
          soldQtyBase: newSold.toFixed(3),
          freeQtyBase: newFree.toFixed(3),
          closingExpectedQtyBase: Math.max(0, expectedClosing).toFixed(3),
        })
        .where(eq(vanLoadingItems.id, li.id));
    } else {
      const prod = await assertCompanyRecord<any>(tx, products, prodId, tenant.companyId, 'Product');
      await tx.insert(vanLoadingItems).values({
        companyId: tenant.companyId,
        vanRunId: run.id,
        productId: prodId,
        unitId: prod.baseUnitId,
        openingQtyBase: Number((sold.paid + sold.free).toFixed(3)).toFixed(3),
        soldQtyBase: sold.paid.toFixed(3),
        freeQtyBase: sold.free.toFixed(3),
        closingExpectedQtyBase: '0.000',
        unitCost: prod.purchasePrice || '0',
      });
    }
  }

  await refreshVanRunCashMetrics(tx, tenant.companyId, run.id);

  return { order: so, invoice: inv };
}

router.post('/van-sales/runs/:id/sales', requirePermission('van_sales', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      mode: z.enum(['DIRECT_INVOICE', 'BOOK_ORDER']).default('DIRECT_INVOICE'),
      customerId: z.string().uuid().optional().nullable(),
      saleType: z.enum(['CASH', 'CREDIT']).default('CASH'),
      saleDate: z.string().optional(),
      notes: z.string().optional(),
      requestedSchemeIds: z.array(z.string().uuid()).optional(),
      applyAutoSchemes: z.boolean().optional().default(true),
      idempotencyKey: z.string().min(6).optional(),
      items: z
        .array(
          z.object({
            productId: z.string().uuid(),
            unitId: z.string().uuid().optional(),
            qty: z.coerce.number().positive(),
            unitPrice: z.coerce.number().positive(),
            discountAmount: z.coerce.number().min(0).default(0),
            gstRate: z.coerce.number().min(0).max(100).default(18),
          })
        )
        .min(1),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const result = await withTenantTx(tenant, async (tx) => {
      if (d.idempotencyKey) {
        const existingSo = await tx
          .select()
          .from(salesOrders)
          .where(and(eq(salesOrders.companyId, tenant.companyId), eq(salesOrders.idempotencyKey, d.idempotencyKey)));
        if (existingSo.length > 0) {
          const [existingInv] = await tx
            .select()
            .from(salesInvoices)
            .where(eq(salesInvoices.salesOrderId, existingSo[0].id));
          return { deduplicated: true, order: existingSo[0], invoice: existingInv ?? null };
        }
      }

      const [run] = await tx
        .select()
        .from(vanDailyRuns)
        .where(and(eq(vanDailyRuns.id, req.params.id), eq(vanDailyRuns.companyId, tenant.companyId)))
        .for('update');
      if (!run) throw new HttpError(404, 'Van run not found.');
      assertVanSalesAccessRole(tenant);
      assertBranchAccess(tenant, run.branchId, 'van sale');
      const saleCallerSm = await assertSalesmanOwnsRun(tx, tenant, run, 'van run');
      if (saleCallerSm && d.customerId) {
        const custRec = await assertCompanyRecord<any>(tx, customers, d.customerId, tenant.companyId, 'Customer');
        await assertSalesmanCustomerAccess(tx, tenant, saleCallerSm, custRec, 'van sale customer');
      }

      if (run.status === 'RECONCILED') {
        throw new HttpError(409, 'Cannot record sales on a reconciled van run.');
      }

      const veh = await assertCompanyRecord<any>(tx, vehicles, run.vehicleId, tenant.companyId, 'Vehicle');
      const saleDate = d.saleDate || run.runDate;

      const resolvedItems = [];
      for (const it of d.items) {
        const prod = await assertCompanyRecord<any>(tx, products, it.productId, tenant.companyId, 'Product');
        resolvedItems.push({ ...it, unitId: it.unitId || prod.baseUnitId });
      }

      if (d.mode === 'DIRECT_INVOICE') {
        const invRes = await executeVanDirectInvoice(tx, tenant, run, veh, {
          customerId: d.customerId ?? null,
          saleType: d.saleType,
          saleDate,
          notes: d.notes,
          requestedSchemeIds: d.requestedSchemeIds,
          applyAutoSchemes: d.applyAutoSchemes,
          idempotencyKey: d.idempotencyKey,
          items: resolvedItems,
        });
        return { deduplicated: false, ...invRes };
      }

      // BOOK_ORDER mode (Pending Approval order linked to van warehouse)
      if (!d.customerId && d.saleType === 'CREDIT') {
        throw new HttpError(400, 'Customer is required for credit orders.');
      }
      if (d.customerId) {
        const custCheck = await assertCompanyRecord<any>(tx, customers, d.customerId, tenant.companyId, 'Customer');
        assertBranchAccess(tenant, custCheck.branchId, 'customer');
      }

      let subtotal = 0;
      const preScheme: any[] = [];
      for (let i = 0; i < resolvedItems.length; i++) {
        const item = resolvedItems[i];
        const prod = await assertCompanyRecord<any>(tx, products, item.productId, tenant.companyId, 'Product');
        if (prod.status !== 'ACTIVE') throw new HttpError(400, `Product ${prod.sku} is inactive.`);
        const baseQty = await convertToBaseUnits(tx, tenant.companyId, prod.id, item.unitId, item.qty);
        const lineGross = round2(item.qty * item.unitPrice);
        if (item.discountAmount > lineGross) throw new HttpError(400, `Discount exceeds line gross for ${prod.sku}.`);
        const effectiveBasePrice = (lineGross - item.discountAmount) / (baseQty || 1);
        if (Number(prod.minSellingPrice) > 0 && effectiveBasePrice + 0.01 < Number(prod.minSellingPrice)) {
          throw new HttpError(400, `Price violation for ${prod.sku}: below minimum selling price Rs. ${Number(prod.minSellingPrice).toFixed(2)}.`);
        }
        subtotal = round2(subtotal + lineGross);
        preScheme.push({ ...item, lineIndex: i, baseQty, lineGross });
      }

      const schemeEval = await evaluateAndCalculateSchemes(tx, {
        companyId: tenant.companyId,
        branchId: run.branchId,
        orderDate: saleDate,
        customerId: d.customerId ?? null,
        lines: preScheme.map((p) => ({
          lineIndex: p.lineIndex,
          productId: p.productId,
          baseQty: p.baseQty,
          lineGrossBeforeDiscount: p.lineGross,
          manualDiscount: p.discountAmount,
          gstRate: p.gstRate,
        })),
        requestedSchemeIds: d.requestedSchemeIds,
        applyAutoSchemes: d.applyAutoSchemes,
        reserve: true,
      });

      let discountTotal = 0;
      let taxTotal = 0;
      const prepared: any[] = [];
      for (let i = 0; i < preScheme.length; i++) {
        const item = preScheme[i];
        const sch = schemeEval.lineResults[i];
        const totalLineDisc = round2(item.discountAmount + sch.schemeDiscountAmount);
        const lineNet = round2(Math.max(0, item.lineGross - totalLineDisc));
        const lineTax = round2((lineNet * item.gstRate) / 100);
        discountTotal = round2(discountTotal + totalLineDisc);
        taxTotal = round2(taxTotal + lineTax);
        prepared.push({
          ...item,
          freeBaseQty: sch.freeBaseQty,
          totalLineDisc,
          appliedSchemeId: sch.appliedSchemeId,
          appliedSchemeCode: sch.appliedSchemeCode,
          lineTax,
          lineTotal: round2(lineNet + lineTax),
        });
      }

      const [so] = await tx
        .insert(salesOrders)
        .values({
          companyId: tenant.companyId,
          branchId: run.branchId,
          warehouseId: run.vanWarehouseId,
          orderNumber: `VSO-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`,
          orderSource: 'VAN_SALES',
          customerId: d.customerId ?? null,
          salesmanId: run.salesmanId,
          vehicleId: run.vehicleId,
          vanRunId: run.id,
          saleType: d.saleType,
          orderDate: saleDate,
          status: 'PENDING_APPROVAL',
          subtotal: subtotal.toFixed(2),
          discountTotal: discountTotal.toFixed(2),
          taxTotal: taxTotal.toFixed(2),
          netTotal: round2(subtotal - discountTotal + taxTotal).toFixed(2),
          schemeAppliedSummary: schemeEval.summary.length > 0 ? schemeEval.summary : null,
          notes: d.notes ?? `Van order (${veh.vehicleCode})`,
          idempotencyKey: d.idempotencyKey ?? null,
          createdBy: tenant.userId,
        })
        .returning();

      const itemByIdx = new Map<number, string>();
      for (let i = 0; i < prepared.length; i++) {
        const p = prepared[i];
        const [ci] = await tx
          .insert(salesOrderItems)
          .values({
            salesOrderId: so.id,
            productId: p.productId,
            unitId: p.unitId,
            qty: p.qty.toFixed(3),
            baseQty: p.baseQty.toFixed(3),
            freeBaseQty: p.freeBaseQty.toFixed(3),
            unitPrice: p.unitPrice.toFixed(4),
            discountAmount: p.totalLineDisc.toFixed(2),
            taxAmount: p.lineTax.toFixed(2),
            lineTotal: p.lineTotal.toFixed(2),
            appliedSchemeId: p.appliedSchemeId,
            appliedSchemeCode: p.appliedSchemeCode,
          })
          .returning();
        itemByIdx.set(i, ci.id);
      }

      for (const app of schemeEval.applications) {
        await tx.insert(schemeApplications).values({
          companyId: tenant.companyId,
          branchId: run.branchId,
          schemeId: app.schemeId,
          salesOrderId: so.id,
          salesOrderItemId: itemByIdx.get(app.lineIndex) ?? null,
          productId: app.productId,
          freeProductId: app.freeProductId,
          distributorId: app.distributorId,
          customerId: app.customerId,
          territoryId: app.territoryId,
          paidBaseQty: app.paidBaseQty.toFixed(3),
          freeBaseQty: app.freeBaseQty.toFixed(3),
          discountAmount: app.discountAmount.toFixed(2),
          freeGoodsCost: app.estimatedFreeGoodsCost.toFixed(2),
          totalExpenseValue: app.totalEstimatedExpense.toFixed(2),
          status: 'RESERVED',
          appliedDate: saleDate,
        });
      }

      return { deduplicated: false, order: so, invoice: null };
    });

    if (!result.deduplicated) {
      await writeAuditLog({
        tenant,
        entityType: result.invoice ? 'VAN_SALES_INVOICE' : 'VAN_SALES_ORDER',
        entityId: (result.invoice || result.order).id,
        action: d.mode,
        newValues: result,
      });
    }

    res.status(result.deduplicated ? 200 : 201).json(result);
  } catch (error) {
    sendRouteError(res, error, 'Van sale failed.');
  }
});

// Convert Van Customer Order -> Van Sales Invoice (deducts Van Warehouse FEFO + GL + updates run)
router.post('/van-sales/runs/:id/orders/:orderId/invoice', requirePermission('van_sales', 'approve'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const inv = await withTenantTx(tenant, async (tx) => {
      const [run] = await tx
        .select()
        .from(vanDailyRuns)
        .where(and(eq(vanDailyRuns.id, req.params.id), eq(vanDailyRuns.companyId, tenant.companyId)))
        .for('update');
      if (!run) throw new HttpError(404, 'Van run not found.');
      assertBranchAccess(tenant, run.branchId, 'van order invoice');
      if (run.status === 'RECONCILED') throw new HttpError(409, 'Run is already reconciled.');

      const [so] = await tx
        .select()
        .from(salesOrders)
        .where(and(eq(salesOrders.id, req.params.orderId), eq(salesOrders.companyId, tenant.companyId), eq(salesOrders.vanRunId, run.id)))
        .for('update');
      if (!so) throw new HttpError(404, 'Van sales order not found on this run.');
      if (so.status !== 'PENDING_APPROVAL' && so.status !== 'APPROVED') {
        throw new HttpError(409, `Order cannot be invoiced from status: ${so.status}`);
      }

      const veh = await assertCompanyRecord<any>(tx, vehicles, run.vehicleId, tenant.companyId, 'Vehicle');
      let partyName = 'Walk-in Cash Customer';
      let partyNtn: string | null = null;
      let effectiveDueDate: string | null = so.saleType === 'CASH' ? so.orderDate : null;
      if (so.customerId) {
        if (so.saleType === 'CREDIT') {
          const check = await enforceCreditControlBeforeSale(tx, {
            companyId: tenant.companyId,
            branchId: run.branchId,
            partyType: 'CUSTOMER',
            partyId: so.customerId,
            saleAmount: Number(so.netTotal),
            orderDate: so.orderDate,
          });
          partyName = check.partyName;
          partyNtn = check.party.ntn;
          effectiveDueDate = check.effectiveDueDate;
        } else {
          const [cust] = await tx
            .select()
            .from(customers)
            .where(and(eq(customers.id, so.customerId), eq(customers.companyId, tenant.companyId)))
            .for('update');
          if (!cust) throw new HttpError(404, 'Customer not found.');
          partyName = cust.shopName;
          partyNtn = cust.ntn;
        }
      }

      const orderItems = await tx.select().from(salesOrderItems).where(eq(salesOrderItems.salesOrderId, so.id));
      const reservedApps = await tx
        .select()
        .from(schemeApplications)
        .where(and(eq(schemeApplications.companyId, tenant.companyId), eq(schemeApplications.salesOrderId, so.id), eq(schemeApplications.status, 'RESERVED')))
        .for('update');

      let paidCogs = 0;
      let freeCogs = 0;
      const invoiceLinesToInsert: any[] = [];
      const appFinalUpdates: any[] = [];
      const qtySoldByProduct = new Map<string, { paid: number; free: number }>();
      const trackSold = (pid: string, paid: number, free: number) => {
        const cur = qtySoldByProduct.get(pid) || { paid: 0, free: 0 };
        cur.paid = Number((cur.paid + paid).toFixed(3));
        cur.free = Number((cur.free + free).toFixed(3));
        qtySoldByProduct.set(pid, cur);
      };

      const invoiceNumber = `VINV-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`;
      for (const item of orderItems) {
        const paidBase = Number(item.baseQty);
        if (paidBase > 0) {
          const fefoPaid = await deductStockFEFO(tx, {
            companyId: tenant.companyId,
            warehouseId: run.vanWarehouseId,
            productId: item.productId,
            requiredBaseQty: paidBase,
            movementType: 'SALE_OUT',
            referenceType: 'VAN_SALES_INVOICE',
            referenceId: invoiceNumber,
            notes: `Van order ${so.orderNumber} invoiced`,
            createdBy: tenant.userId,
          });
          paidCogs = round2(paidCogs + fefoPaid.totalCogs);
          trackSold(item.productId, paidBase, 0);
          const paidUnitPriceBase = Number(item.lineTotal) / (paidBase || 1);
          for (const alloc of fefoPaid.allocations) {
            invoiceLinesToInsert.push({
              productId: item.productId,
              batchId: alloc.batchId,
              baseQty: alloc.qtyDeducted.toFixed(3),
              freeBaseQty: '0.000',
              isFreeItem: false,
              appliedSchemeId: item.appliedSchemeId ?? null,
              unitPrice: paidUnitPriceBase.toFixed(4),
              costPrice: alloc.costPrice.toFixed(4),
              taxAmount: ((Number(item.taxAmount) * alloc.qtyDeducted) / (paidBase || 1)).toFixed(2),
              lineTotal: (paidUnitPriceBase * alloc.qtyDeducted).toFixed(2),
            });
          }
        }

        const itemApps = reservedApps.filter((a: any) => a.salesOrderItemId === item.id);
        for (const app of itemApps) {
          const freeQty = Number(app.freeBaseQty);
          let actualFreeCost = 0;
          if (freeQty > 0) {
            const freeTargetProdId = app.freeProductId || item.productId;
            const fefoFree = await deductStockFEFO(tx, {
              companyId: tenant.companyId,
              warehouseId: run.vanWarehouseId,
              productId: freeTargetProdId,
              requiredBaseQty: freeQty,
              movementType: 'SALE_OUT',
              referenceType: 'VAN_SALES_FREE_SCHEME',
              referenceId: invoiceNumber,
              notes: `Van free goods (${so.orderNumber})`,
              createdBy: tenant.userId,
            });
            freeCogs = round2(freeCogs + fefoFree.totalCogs);
            actualFreeCost = fefoFree.totalCogs;
            trackSold(freeTargetProdId, 0, freeQty);
            for (const alloc of fefoFree.allocations) {
              invoiceLinesToInsert.push({
                productId: freeTargetProdId,
                batchId: alloc.batchId,
                baseQty: '0.000',
                freeBaseQty: alloc.qtyDeducted.toFixed(3),
                isFreeItem: true,
                appliedSchemeId: app.schemeId,
                unitPrice: '0.0000',
                costPrice: alloc.costPrice.toFixed(4),
                taxAmount: '0.00',
                lineTotal: '0.00',
              });
            }
          }
          const [schRow] = await tx.select().from(tradeSchemes).where(and(eq(tradeSchemes.id, app.schemeId), eq(tradeSchemes.companyId, tenant.companyId)));
          const expAcc = await getSchemeExpenseAccount(tx, tenant.companyId, schRow?.expenseAccountId);
          appFinalUpdates.push({
            app,
            actualFreeCost,
            totalActualExpense: round2(Number(app.discountAmount) + actualFreeCost),
            expenseAccountId: expAcc.id,
          });
        }
      }

      const totalCogs = round2(paidCogs + freeCogs);
      const debitAccount = await getControlAccount(tx, tenant.companyId, so.saleType === 'CASH' ? 'CASH' : 'AR');
      const salesAccount = await getControlAccount(tx, tenant.companyId, 'SALES');
      const taxAccount = await getControlAccount(tx, tenant.companyId, 'TAX_PAYABLE');
      const cogsAccount = await getControlAccount(tx, tenant.companyId, 'COGS');
      const invAccount = await getControlAccount(tx, tenant.companyId, 'INVENTORY');

      const totalSchemeDiscount = round2(appFinalUpdates.reduce((s, u) => s + Number(u.app.discountAmount), 0));
      const manualDiscountOnly = round2(Math.max(0, Number(so.discountTotal) - totalSchemeDiscount));
      const grossSalesCredit = round2(Number(so.subtotal) - manualDiscountOnly);
      const schemeExpenseTotal = round2(totalSchemeDiscount + freeCogs);

      const jeLines: any[] = [
        { accountId: debitAccount.id, partyType: so.customerId ? 'CUSTOMER' : 'NONE', partyId: so.customerId || null, debit: Number(so.netTotal), credit: 0, narration: `${invoiceNumber} (${partyName})` },
        { accountId: salesAccount.id, debit: 0, credit: grossSalesCredit, narration: `Van Sales Revenue ${invoiceNumber}` },
      ];
      for (const u of appFinalUpdates) {
        if (u.totalActualExpense > 0) {
          jeLines.push({ accountId: u.expenseAccountId, debit: u.totalActualExpense, credit: 0, narration: `Van Scheme Expense (${invoiceNumber})` });
        }
      }
      if (Number(so.taxTotal) > 0) jeLines.push({ accountId: taxAccount.id, debit: 0, credit: Number(so.taxTotal), narration: `GST Payable ${invoiceNumber}` });
      if (paidCogs > 0) jeLines.push({ accountId: cogsAccount.id, debit: paidCogs, credit: 0, narration: `Van COGS ${invoiceNumber}` });
      if (totalCogs > 0) jeLines.push({ accountId: invAccount.id, debit: 0, credit: totalCogs, narration: `Van Inventory Deduction ${invoiceNumber}` });

      const je = await postJournalEntry(tx, {
        companyId: tenant.companyId,
        branchId: run.branchId,
        voucherType: 'SALES',
        entryDate: so.orderDate,
        description: `Van Invoice ${invoiceNumber} (${partyName} / ${veh.vehicleCode})`,
        referenceType: 'VAN_SALES_INVOICE',
        referenceId: so.id,
        createdBy: tenant.userId,
        lines: jeLines,
      });

      const [createdInv] = await tx
        .insert(salesInvoices)
        .values({
          companyId: tenant.companyId,
          branchId: run.branchId,
          warehouseId: run.vanWarehouseId,
          salesOrderId: so.id,
          customerId: so.customerId,
          salesmanId: so.salesmanId,
          vehicleId: run.vehicleId,
          vanRunId: run.id,
          invoiceNumber,
          fbrInvoiceNumber: `FBR-VAN-${Date.now().toString().slice(-8)}`,
          invoiceDate: so.orderDate,
          dueDate: effectiveDueDate,
          saleType: so.saleType,
          subtotal: so.subtotal,
          discountTotal: so.discountTotal,
          taxTotal: so.taxTotal,
          netTotal: so.netTotal,
          cogsTotal: totalCogs.toFixed(2),
          schemeExpenseTotal: schemeExpenseTotal.toFixed(2),
          paidAmount: so.saleType === 'CASH' ? so.netTotal : '0.00',
          paymentStatus: so.saleType === 'CASH' ? 'PAID' : 'UNPAID',
          journalEntryId: je.id,
          createdBy: tenant.userId,
        })
        .returning();

      for (const l of invoiceLinesToInsert) {
        await tx.insert(salesInvoiceItems).values({ salesInvoiceId: createdInv.id, ...l });
      }
      for (const u of appFinalUpdates) {
        await tx.update(schemeApplications).set({ status: 'POSTED', salesInvoiceId: createdInv.id, journalEntryId: je.id, freeGoodsCost: u.actualFreeCost.toFixed(2), totalExpenseValue: u.totalActualExpense.toFixed(2) }).where(eq(schemeApplications.id, u.app.id));
      }
      await tx.insert(deliveryChallans).values({
        companyId: tenant.companyId,
        branchId: run.branchId,
        warehouseId: run.vanWarehouseId,
        salesInvoiceId: createdInv.id,
        salesOrderId: so.id,
        vehicleId: run.vehicleId,
        driverId: run.driverId,
        challanNumber: `DC-VAN-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`,
        vehicleNo: veh.registrationNo,
        status: 'DELIVERED',
        stockDeducted: true,
        deliveredAt: new Date(),
        createdBy: tenant.userId,
        deliveredBy: tenant.userId,
      });
      await tx.insert(taxRecords).values({ companyId: tenant.companyId, invoiceType: 'SALES', invoiceId: createdInv.id, invoiceNumber, partyName, ntn: partyNtn, taxableAmount: round2(Number(so.subtotal) - Number(so.discountTotal)).toFixed(2), gstRate: '18.00', gstAmount: so.taxTotal, periodMonth: so.orderDate.slice(0, 7) });
      await tx.update(salesOrders).set({ status: 'INVOICED', approvedBy: tenant.userId, updatedAt: new Date() }).where(eq(salesOrders.id, so.id));

      for (const [prodId, sold] of qtySoldByProduct.entries()) {
        const [li] = await tx.select().from(vanLoadingItems).where(and(eq(vanLoadingItems.vanRunId, run.id), eq(vanLoadingItems.productId, prodId)));
        if (li) {
          const newSold = Number((Number(li.soldQtyBase) + sold.paid).toFixed(3));
          const newFree = Number((Number(li.freeQtyBase) + sold.free).toFixed(3));
          const expectedClosing = Number((Number(li.openingQtyBase) + Number(li.loadedQtyBase) - newSold - newFree + Number(li.returnedSaleQtyBase) - Number(li.damagedQtyBase) - Number(li.unsoldReturnedQtyBase)).toFixed(3));
          await tx.update(vanLoadingItems).set({ soldQtyBase: newSold.toFixed(3), freeQtyBase: newFree.toFixed(3), closingExpectedQtyBase: Math.max(0, expectedClosing).toFixed(3) }).where(eq(vanLoadingItems.id, li.id));
        }
      }

      await refreshVanRunCashMetrics(tx, tenant.companyId, run.id);
      return createdInv;
    });

    res.status(201).json(inv);
  } catch (error) {
    sendRouteError(res, error, 'Failed to invoice van order.');
  }
});

// ============================================================================
// 5. VAN SALES RETURNS & DAMAGED STOCK
// ============================================================================

router.post('/van-sales/runs/:id/returns', requirePermission('van_sales', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      actionType: z.enum(['CUSTOMER_RETURN', 'MARK_DAMAGED']).default('CUSTOMER_RETURN'),
      customerId: z.string().uuid().optional().nullable(),
      salesInvoiceId: z.string().uuid().optional().nullable(),
      productId: z.string().uuid(),
      batchId: z.string().uuid().optional().nullable(),
      qtyBaseUnits: z.coerce.number().positive(),
      unitAmount: z.coerce.number().min(0).default(0),
      disposition: z.enum(['RESTOCK_AVAILABLE', 'QUARANTINE_DAMAGED', 'EXPIRED_SCRAP']).default('RESTOCK_AVAILABLE'),
      reason: z.string().min(3),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const result = await withTenantTx(tenant, async (tx) => {
      const [run] = await tx
        .select()
        .from(vanDailyRuns)
        .where(and(eq(vanDailyRuns.id, req.params.id), eq(vanDailyRuns.companyId, tenant.companyId)))
        .for('update');
      if (!run) throw new HttpError(404, 'Van run not found.');
      assertVanSalesAccessRole(tenant);
      assertBranchAccess(tenant, run.branchId, 'van return');
      const retCallerSm = await assertSalesmanOwnsRun(tx, tenant, run, 'van run');
      if (retCallerSm && d.customerId) {
        const custRec = await assertCompanyRecord<any>(tx, customers, d.customerId, tenant.companyId, 'Customer');
        await assertSalesmanCustomerAccess(tx, tenant, retCallerSm, custRec, 'van return customer');
      }
      if (run.status === 'RECONCILED') throw new HttpError(409, 'Cannot record returns on a reconciled van run.');

      const prod = await assertCompanyRecord<any>(tx, products, d.productId, tenant.companyId, 'Product');

      if (d.actionType === 'MARK_DAMAGED') {
        // Move stock on the van from AVAILABLE -> DAMAGED bucket
        const deducted = await deductStockFEFO(tx, {
          companyId: tenant.companyId,
          warehouseId: run.vanWarehouseId,
          productId: prod.id,
          requiredBaseQty: d.qtyBaseUnits,
          movementType: 'DAMAGE',
          referenceType: 'VAN_DAMAGE',
          referenceId: run.id,
          notes: `Damaged on van (${run.runNumber}): ${d.reason}`,
          createdBy: tenant.userId,
          specificBatchId: d.batchId ?? undefined,
        });

        for (const alloc of deducted.allocations) {
          await recordStockIn(tx, {
            companyId: tenant.companyId,
            warehouseId: run.vanWarehouseId,
            productId: prod.id,
            batchNumber: alloc.batchNumber,
            lotNumber: alloc.lotNumber,
            mfgDate: alloc.mfgDate,
            expiryDate: alloc.expiryDate,
            qtyBaseUnits: alloc.qtyDeducted,
            unitCostBase: alloc.costPrice,
            movementType: 'ADJUSTMENT',
            bucket: 'DAMAGED',
            referenceType: 'VAN_DAMAGE_QUARANTINE',
            referenceId: run.id,
            notes: d.reason,
            createdBy: tenant.userId,
          });
        }

        const [li] = await tx
          .select()
          .from(vanLoadingItems)
          .where(and(eq(vanLoadingItems.vanRunId, run.id), eq(vanLoadingItems.productId, prod.id)));
        if (li) {
          const newDmg = Number((Number(li.damagedQtyBase) + d.qtyBaseUnits).toFixed(3));
          const expectedClosing = Number(
            (
              Number(li.openingQtyBase) +
              Number(li.loadedQtyBase) -
              Number(li.soldQtyBase) -
              Number(li.freeQtyBase) +
              Number(li.returnedSaleQtyBase) -
              newDmg -
              Number(li.unsoldReturnedQtyBase)
            ).toFixed(3)
          );
          await tx
            .update(vanLoadingItems)
            .set({
              damagedQtyBase: newDmg.toFixed(3),
              closingExpectedQtyBase: Math.max(0, expectedClosing).toFixed(3),
            })
            .where(eq(vanLoadingItems.id, li.id));
        }

        return { type: 'MARK_DAMAGED', totalCogs: deducted.totalCogs };
      }

      // CUSTOMER_RETURN onto van
      let targetBatch: any = null;
      if (d.batchId) {
        targetBatch = await assertCompanyRecord<any>(tx, stockBatches, d.batchId, tenant.companyId, 'Stock batch');
      } else {
        const [b] = await tx
          .select()
          .from(stockBatches)
          .where(
            and(
              eq(stockBatches.companyId, tenant.companyId),
              eq(stockBatches.warehouseId, run.vanWarehouseId),
              eq(stockBatches.productId, prod.id)
            )
          )
          .limit(1);
        targetBatch = b;
      }

      if (!targetBatch) {
        // Create a return batch record on van warehouse if none exists yet
        const [createdBatch] = await tx
          .insert(stockBatches)
          .values({
            companyId: tenant.companyId,
            warehouseId: run.vanWarehouseId,
            productId: prod.id,
            batchNumber: `RET-${Date.now().toString().slice(-6)}`,
            unitCost: prod.purchasePrice || '0',
          })
          .returning();
        targetBatch = createdBatch;
      }

      let custRow: any = null;
      if (d.customerId) {
        const [c] = await tx
          .select()
          .from(customers)
          .where(and(eq(customers.id, d.customerId), eq(customers.companyId, tenant.companyId)))
          .for('update');
        if (!c) throw new HttpError(404, 'Customer not found.');
        assertBranchAccess(tenant, c.branchId, 'customer');
        custRow = c;
      }

      if (d.salesInvoiceId) {
        const invRow = await assertCompanyRecord<any>(tx, salesInvoices, d.salesInvoiceId, tenant.companyId, 'Sales invoice');
        assertBranchAccess(tenant, invRow.branchId, 'sales invoice');
        if (d.customerId && invRow.customerId && invRow.customerId !== d.customerId) {
          throw new HttpError(400, 'Selected sales invoice does not belong to the specified customer.');
        }
      }

      const unitPrice = d.unitAmount > 0 ? d.unitAmount : Number(prod.tradePrice || prod.retailPrice || 0);
      const totalAmount = round2(d.qtyBaseUnits * unitPrice);
      const returnNumber = `VRET-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`;
      const bucket = d.disposition === 'RESTOCK_AVAILABLE' ? 'AVAILABLE' : 'DAMAGED';

      const [ret] = await tx
        .insert(returns)
        .values({
          companyId: tenant.companyId,
          branchId: run.branchId,
          warehouseId: run.vanWarehouseId,
          returnNumber,
          returnType: 'SALES_RETURN',
          salesInvoiceId: d.salesInvoiceId ?? null,
          customerId: d.customerId ?? null,
          vehicleId: run.vehicleId,
          vanRunId: run.id,
          disposition: d.disposition,
          noteNumber: `CN-${Date.now().toString().slice(-6)}`,
          reason: d.reason,
          totalAmount: totalAmount.toFixed(2),
          status: 'APPROVED',
          approvedBy: tenant.userId,
          createdBy: tenant.userId,
        })
        .returning();

      await tx.insert(returnItems).values({
        returnId: ret.id,
        productId: prod.id,
        batchId: targetBatch.id,
        qtyBaseUnits: d.qtyBaseUnits.toFixed(3),
        unitAmount: unitPrice.toFixed(4),
        lineTotal: totalAmount.toFixed(2),
      });

      const batchCost = Number(targetBatch.unitCost || prod.purchasePrice || 0);
      await recordStockIn(tx, {
        companyId: tenant.companyId,
        warehouseId: run.vanWarehouseId,
        productId: prod.id,
        batchNumber: targetBatch.batchNumber,
        lotNumber: targetBatch.lotNumber,
        mfgDate: targetBatch.mfgDate,
        expiryDate: targetBatch.expiryDate,
        qtyBaseUnits: d.qtyBaseUnits,
        unitCostBase: batchCost,
        movementType: 'RETURN_IN',
        bucket,
        referenceType: 'VAN_SALES_RETURN',
        referenceId: ret.id,
        notes: `${d.disposition}: ${d.reason}`,
        createdBy: tenant.userId,
      });

      // Balanced GL Credit Note + Inventory Restock Valuation
      const salesAccount = await getControlAccount(tx, tenant.companyId, 'SALES');
      const arOrCashAcc = await getControlAccount(tx, tenant.companyId, custRow ? 'AR' : 'CASH');
      const invAccount = await getControlAccount(tx, tenant.companyId, 'INVENTORY');
      const cogsAccount = await getControlAccount(tx, tenant.companyId, 'COGS');

      const jeLines: any[] = [
        { accountId: salesAccount.id, debit: totalAmount, credit: 0, narration: `Van Sales Return ${returnNumber}` },
        {
          accountId: arOrCashAcc.id,
          partyType: custRow ? 'CUSTOMER' : 'NONE',
          partyId: custRow?.id || null,
          debit: 0,
          credit: totalAmount,
          narration: `Credit Note ${returnNumber}`,
        },
      ];

      const restockCost = round2(d.qtyBaseUnits * batchCost);
      if (bucket === 'AVAILABLE' && restockCost > 0) {
        jeLines.push({ accountId: invAccount.id, debit: restockCost, credit: 0, narration: `Restock inventory (${returnNumber})` });
        jeLines.push({ accountId: cogsAccount.id, debit: 0, credit: restockCost, narration: `Reverse COGS (${returnNumber})` });
      }

      const je = await postJournalEntry(tx, {
        companyId: tenant.companyId,
        branchId: run.branchId,
        voucherType: 'RETURN',
        entryDate: run.runDate,
        description: `Van Return ${returnNumber} (${d.disposition})`,
        referenceType: 'VAN_RETURN',
        referenceId: ret.id,
        createdBy: tenant.userId,
        lines: jeLines,
      });

      await tx.update(returns).set({ journalEntryId: je.id }).where(eq(returns.id, ret.id));

      if (custRow) {
        const newBal = round2(Number(custRow.currentBalance) - totalAmount);
        await tx.update(customers).set({ currentBalance: newBal.toFixed(2), updatedAt: new Date() }).where(eq(customers.id, custRow.id));
      }

      const [li] = await tx
        .select()
        .from(vanLoadingItems)
        .where(and(eq(vanLoadingItems.vanRunId, run.id), eq(vanLoadingItems.productId, prod.id)));
      if (li) {
        const addRet = bucket === 'AVAILABLE' ? d.qtyBaseUnits : 0;
        const addDmg = bucket === 'DAMAGED' ? d.qtyBaseUnits : 0;
        const newRet = Number((Number(li.returnedSaleQtyBase) + addRet).toFixed(3));
        const newDmg = Number((Number(li.damagedQtyBase) + addDmg).toFixed(3));
        const expectedClosing = Number(
          (
            Number(li.openingQtyBase) +
            Number(li.loadedQtyBase) -
            Number(li.soldQtyBase) -
            Number(li.freeQtyBase) +
            newRet -
            newDmg -
            Number(li.unsoldReturnedQtyBase)
          ).toFixed(3)
        );
        await tx
          .update(vanLoadingItems)
          .set({
            returnedSaleQtyBase: newRet.toFixed(3),
            damagedQtyBase: newDmg.toFixed(3),
            closingExpectedQtyBase: Math.max(0, expectedClosing).toFixed(3),
          })
          .where(eq(vanLoadingItems.id, li.id));
      }

      await refreshVanRunCashMetrics(tx, tenant.companyId, run.id);
      return { type: 'CUSTOMER_RETURN', returnRecord: ret };
    });

    await writeAuditLog({
      tenant,
      entityType: 'VAN_RETURN',
      entityId: req.params.id,
      action: d.actionType,
      newValues: result,
    });

    res.status(201).json(result);
  } catch (error) {
    sendRouteError(res, error, 'Failed to process van return / damage.');
  }
});

// ============================================================================
// 6. UNSOLD STOCK RETURN REQUEST & APPROVED RETURN TO WAREHOUSE (RULE 4)
// ============================================================================

router.post('/van-sales/runs/:id/return-unsold', requirePermission('van_sales', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      items: z
        .array(
          z.object({
            productId: z.string().uuid(),
            returnQtyBase: z.coerce.number().min(0),
            physicalClosingQtyBase: z.coerce.number().min(0).optional(),
            notes: z.string().optional(),
          })
        )
        .optional(),
      notes: z.string().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const updated = await withTenantTx(tenant, async (tx) => {
      const [run] = await tx
        .select()
        .from(vanDailyRuns)
        .where(and(eq(vanDailyRuns.id, req.params.id), eq(vanDailyRuns.companyId, tenant.companyId)))
        .for('update');
      if (!run) throw new HttpError(404, 'Van run not found.');
      assertVanSalesAccessRole(tenant);
      assertBranchAccess(tenant, run.branchId, 'van unsold return');
      await assertSalesmanOwnsRun(tx, tenant, run, 'van run');

      if (run.status === 'RECONCILED') throw new HttpError(409, 'Run is already reconciled.');

      const stockMap = await getWarehouseProductStockMap(tx, tenant.companyId, run.vanWarehouseId);
      const liRows = await tx.select().from(vanLoadingItems).where(eq(vanLoadingItems.vanRunId, run.id));
      const liMap = new Map<string, any>(liRows.map((l: any) => [l.productId, l]));

      // Ensure every product currently holding available stock on the van is represented
      for (const [prodId, stk] of stockMap.entries()) {
        if (!liMap.has(prodId) && stk.available > 0) {
          const prod = await assertCompanyRecord<any>(tx, products, prodId, tenant.companyId, 'Product');
          const [createdLi] = await tx
            .insert(vanLoadingItems)
            .values({
              companyId: tenant.companyId,
              vanRunId: run.id,
              productId: prodId,
              unitId: prod.baseUnitId,
              openingQtyBase: stk.available.toFixed(3),
              closingExpectedQtyBase: stk.available.toFixed(3),
              unitCost: stk.avgCost.toFixed(4),
            })
            .returning();
          liMap.set(prodId, createdLi);
        }
      }

      const hasExplicitItems = Boolean(d.items && d.items.length > 0);
      const requestedMap = new Map<string, any>((d.items || []).map((i) => [i.productId, i]));

      for (const [prodId, li] of liMap.entries()) {
        const liveAvail = stockMap.get(prodId)?.available ?? 0;
        const liveSellable = stockMap.get(prodId)?.sellable ?? 0;
        const reqItem = requestedMap.get(prodId);
        const requestedReturn = reqItem ? reqItem.returnQtyBase : hasExplicitItems ? 0 : liveSellable;
        if (requestedReturn > liveSellable + 0.001) {
          throw new HttpError(400, `Requested return qty (${requestedReturn}) exceeds sellable (non-expired) van stock (${liveSellable}) for product ${prodId}.`);
        }

        const physClosing = reqItem?.physicalClosingQtyBase !== undefined ? reqItem.physicalClosingQtyBase : liveAvail;
        if (requestedReturn > 0) {
          await tx
            .update(vanLoadingItems)
            .set({
              unsoldReturnedQtyBase: requestedReturn.toFixed(3),
              physicalClosingQtyBase: physClosing.toFixed(3),
              unsoldReturnStatus: 'PENDING_APPROVAL',
              notes: reqItem?.notes ?? li.notes,
            })
            .where(eq(vanLoadingItems.id, li.id));
        } else {
          await tx
            .update(vanLoadingItems)
            .set({
              physicalClosingQtyBase: physClosing.toFixed(3),
            })
            .where(eq(vanLoadingItems.id, li.id));
        }
      }

      const [updRun] = await tx
        .update(vanDailyRuns)
        .set({
          status: 'RETURN_PENDING',
          reconciliationNotes: d.notes ?? run.reconciliationNotes,
          updatedAt: new Date(),
        })
        .where(eq(vanDailyRuns.id, run.id))
        .returning();

      return updRun;
    });

    await writeAuditLog({
      tenant,
      entityType: 'VAN_DAILY_RUN',
      entityId: updated.id,
      action: 'SUBMIT_UNSOLD_RETURN',
      newValues: d,
    });

    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Failed to submit unsold stock return.');
  }
});

router.post('/van-sales/runs/:id/approve-return-unsold', requirePermission('van_sales', 'approve'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      destWarehouseId: z.string().uuid().optional(),
      notes: z.string().optional(),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const result = await withTenantTx(tenant, async (tx) => {
      const [run] = await tx
        .select()
        .from(vanDailyRuns)
        .where(and(eq(vanDailyRuns.id, req.params.id), eq(vanDailyRuns.companyId, tenant.companyId)))
        .for('update');
      if (!run) throw new HttpError(404, 'Van run not found.');
      assertBranchAccess(tenant, run.branchId, 'approve van unsold return');

      if (run.status === 'RECONCILED') throw new HttpError(409, 'Run is already reconciled.');

      const destWhId = d.destWarehouseId || run.sourceWarehouseId;
      const destWh = await assertCompanyRecord<any>(tx, warehouses, destWhId, tenant.companyId, 'Destination warehouse');
      assertBranchAccess(tenant, destWh.branchId, 'destination warehouse');
      if (destWh.warehouseType === 'VAN') throw new HttpError(400, 'Unsold stock must return to a main/branch warehouse, not a van.');

      const pendingItems = await tx
        .select()
        .from(vanLoadingItems)
        .where(and(eq(vanLoadingItems.vanRunId, run.id), eq(vanLoadingItems.unsoldReturnStatus, 'PENDING_APPROVAL')));

      if (pendingItems.length === 0) {
        throw new HttpError(409, 'No pending unsold stock return items found to approve.');
      }

      const transferNumber = `VRET-WH-${Date.now().toString().slice(-6)}`;
      const [tr] = await tx
        .insert(warehouseTransfers)
        .values({
          companyId: tenant.companyId,
          transferNumber,
          sourceWarehouseId: run.vanWarehouseId,
          destWarehouseId: destWhId,
          status: 'RECEIVED',
          notes: d.notes || `Approved unsold stock return from ${run.runNumber}`,
          receivedAt: new Date(),
          createdBy: tenant.userId,
        })
        .returning();

      let totalReturnedQty = 0;
      for (const li of pendingItems) {
        const retQty = Number(li.unsoldReturnedQtyBase);
        if (retQty <= 0) continue;

        const outResult = await deductStockFEFO(tx, {
          companyId: tenant.companyId,
          warehouseId: run.vanWarehouseId,
          productId: li.productId,
          requiredBaseQty: retQty,
          movementType: 'TRANSFER_OUT',
          referenceType: 'VAN_UNSOLD_RETURN',
          referenceId: run.id,
          notes: `Approved unsold return from ${run.runNumber} to ${destWh.code}`,
          createdBy: tenant.userId,
        });

        for (const alloc of outResult.allocations) {
          await tx.insert(warehouseTransferItems).values({
            transferId: tr.id,
            productId: li.productId,
            batchId: alloc.batchId,
            qtyBaseUnits: alloc.qtyDeducted.toFixed(3),
          });

          await recordStockIn(tx, {
            companyId: tenant.companyId,
            warehouseId: destWhId,
            productId: li.productId,
            batchNumber: alloc.batchNumber,
            lotNumber: alloc.lotNumber,
            mfgDate: alloc.mfgDate,
            expiryDate: alloc.expiryDate,
            qtyBaseUnits: alloc.qtyDeducted,
            unitCostBase: alloc.costPrice,
            movementType: 'TRANSFER_IN',
            referenceType: 'VAN_UNSOLD_RETURN',
            referenceId: run.id,
            notes: `Approved unsold van return (${run.runNumber})`,
            createdBy: tenant.userId,
          });
        }

        totalReturnedQty = Number((totalReturnedQty + retQty).toFixed(3));
        const expectedClosing = Number(
          (
            Number(li.openingQtyBase) +
            Number(li.loadedQtyBase) -
            Number(li.soldQtyBase) -
            Number(li.freeQtyBase) +
            Number(li.returnedSaleQtyBase) -
            Number(li.damagedQtyBase) -
            retQty
          ).toFixed(3)
        );

        await tx
          .update(vanLoadingItems)
          .set({
            unsoldReturnStatus: 'APPROVED',
            closingExpectedQtyBase: Math.max(0, expectedClosing).toFixed(3),
            approvedBy: tenant.userId,
            approvedAt: new Date(),
          })
          .where(eq(vanLoadingItems.id, li.id));
      }

      const [updRun] = await tx
        .update(vanDailyRuns)
        .set({
          approvedUnsoldReturnBy: tenant.userId,
          approvedUnsoldReturnAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(vanDailyRuns.id, run.id))
        .returning();

      return { run: updRun, transfer: tr, totalReturnedQty };
    });

    await writeAuditLog({
      tenant,
      entityType: 'VAN_UNSOLD_RETURN',
      entityId: req.params.id,
      action: 'APPROVE_UNSOLD_RETURN',
      newValues: result,
    });

    res.json(result);
  } catch (error) {
    sendRouteError(res, error, 'Failed to approve unsold stock return.');
  }
});

// ============================================================================
// 7. VAN CASH COLLECTION & EXPENSES (FUEL / TOLL / MAINTENANCE)
// ============================================================================

router.post('/van-sales/runs/:id/collections', requirePermission('van_sales', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      customerId: z.string().uuid(),
      salesInvoiceId: z.string().uuid().optional().nullable(),
      accountId: z.string().uuid().optional(),
      paymentMethod: z.enum(['CASH', 'BANK_TRANSFER', 'CHEQUE', 'ONLINE']).default('CASH'),
      amount: z.coerce.number().positive(),
      receiptDate: z.string().optional(),
      referenceNo: z.string().optional(),
      idempotencyKey: z.string().min(6).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const result = await withTenantTx(tenant, async (tx) => {
      if (d.idempotencyKey) {
        const existing = await tx
          .select()
          .from(receipts)
          .where(and(eq(receipts.companyId, tenant.companyId), eq(receipts.idempotencyKey, d.idempotencyKey)));
        if (existing.length > 0) return { deduplicated: true, receipt: existing[0] };
      }

      const [run] = await tx
        .select()
        .from(vanDailyRuns)
        .where(and(eq(vanDailyRuns.id, req.params.id), eq(vanDailyRuns.companyId, tenant.companyId)))
        .for('update');
      if (!run) throw new HttpError(404, 'Van run not found.');
      assertVanSalesAccessRole(tenant);
      assertBranchAccess(tenant, run.branchId, 'van cash collection');
      const colCallerSm = await assertSalesmanOwnsRun(tx, tenant, run, 'van run');
      if (run.status === 'RECONCILED') throw new HttpError(409, 'Cannot record collections on a reconciled run.');

      const [cust] = await tx
        .select()
        .from(customers)
        .where(and(eq(customers.id, d.customerId), eq(customers.companyId, tenant.companyId)))
        .for('update');
      if (!cust) throw new HttpError(404, 'Customer not found.');
      assertBranchAccess(tenant, cust.branchId, 'customer');
      if (colCallerSm) {
        await assertSalesmanCustomerAccess(tx, tenant, colCallerSm, cust, 'van collection customer');
      }

      const depositAcc = d.accountId
        ? await assertCompanyRecord<any>(tx, accounts, d.accountId, tenant.companyId, 'Deposit account')
        : await getControlAccount(tx, tenant.companyId, d.paymentMethod === 'CASH' ? 'CASH' : 'BANK');
      if (!depositAcc.isPostable || depositAcc.accountType !== 'ASSET') {
        throw new HttpError(400, 'Deposit account must be a postable Cash or Bank asset account.');
      }
      const arAccount = await getControlAccount(tx, tenant.companyId, 'AR');

      if (d.salesInvoiceId) {
        const [inv] = await tx
          .select()
          .from(salesInvoices)
          .where(and(eq(salesInvoices.id, d.salesInvoiceId), eq(salesInvoices.companyId, tenant.companyId)))
          .for('update');
        if (!inv) throw new HttpError(404, 'Sales invoice not found.');
        if (inv.customerId !== cust.id) throw new HttpError(400, 'Invoice does not belong to selected customer.');
        const newPaid = round2(Number(inv.paidAmount) + d.amount);
        if (newPaid > Number(inv.netTotal) + 0.01) {
          throw new HttpError(400, `Collection exceeds remaining invoice balance (Due: Rs. ${(Number(inv.netTotal) - Number(inv.paidAmount)).toFixed(2)}).`);
        }
        await tx
          .update(salesInvoices)
          .set({ paidAmount: newPaid.toFixed(2), paymentStatus: newPaid >= Number(inv.netTotal) - 0.01 ? 'PAID' : 'PARTIAL' })
          .where(eq(salesInvoices.id, inv.id));
      }

      const receiptDate = d.receiptDate || run.runDate;
      const je = await postJournalEntry(tx, {
        companyId: tenant.companyId,
        branchId: run.branchId,
        voucherType: 'RV',
        entryDate: receiptDate,
        description: `Van cash collection from ${cust.shopName} (${run.runNumber})`,
        referenceType: 'VAN_COLLECTION',
        referenceId: run.id,
        createdBy: tenant.userId,
        lines: [
          { accountId: depositAcc.id, debit: d.amount, credit: 0, narration: `${d.paymentMethod} collection (${run.runNumber})` },
          { accountId: arAccount.id, partyType: 'CUSTOMER', partyId: cust.id, debit: 0, credit: d.amount, narration: `AR recovery (${cust.shopName})` },
        ],
      });

      const [rec] = await tx
        .insert(receipts)
        .values({
          companyId: tenant.companyId,
          branchId: run.branchId,
          receiptNumber: `VRV-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`,
          customerId: cust.id,
          salesmanId: run.salesmanId,
          salesInvoiceId: d.salesInvoiceId ?? null,
          vehicleId: run.vehicleId,
          vanRunId: run.id,
          accountId: depositAcc.id,
          paymentMethod: d.paymentMethod,
          amount: d.amount.toFixed(2),
          receiptDate,
          referenceNo: d.referenceNo ?? null,
          journalEntryId: je.id,
          idempotencyKey: d.idempotencyKey ?? null,
          createdBy: tenant.userId,
        })
        .returning();

      const newBal = round2(Number(cust.currentBalance) - d.amount);
      await tx.update(customers).set({ currentBalance: newBal.toFixed(2), updatedAt: new Date() }).where(eq(customers.id, cust.id));

      await refreshVanRunCashMetrics(tx, tenant.companyId, run.id);
      return { deduplicated: false, receipt: rec };
    });

    if (!result.deduplicated) {
      await writeAuditLog({
        tenant,
        entityType: 'VAN_COLLECTION',
        entityId: result.receipt.id,
        action: 'RECORD_COLLECTION',
        newValues: result.receipt,
      });
    }

    res.status(result.deduplicated ? 200 : 201).json(result.receipt);
  } catch (error) {
    sendRouteError(res, error, 'Failed to record van collection.');
  }
});

router.post('/van-sales/runs/:id/expenses', requirePermission('van_sales', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      expenseCategory: z.enum(['FUEL', 'TOLL', 'MAINTENANCE', 'DRIVER_ALLOWANCE', 'CHALLAN_FINE', 'OTHER']).default('FUEL'),
      expenseAccountId: z.string().uuid().optional(),
      paidFromAccountId: z.string().uuid().optional(),
      paidFromType: z.enum(['VAN_CASH', 'COMPANY_CASH', 'BANK']).default('VAN_CASH'),
      amount: z.coerce.number().positive(),
      fuelLiters: z.coerce.number().min(0).default(0),
      odometerKm: z.coerce.number().min(0).default(0),
      expenseDate: z.string().optional(),
      vendorName: z.string().optional(),
      receiptRef: z.string().optional(),
      description: z.string().min(3),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const created = await withTenantTx(tenant, async (tx) => {
      const [run] = await tx
        .select()
        .from(vanDailyRuns)
        .where(and(eq(vanDailyRuns.id, req.params.id), eq(vanDailyRuns.companyId, tenant.companyId)))
        .for('update');
      if (!run) throw new HttpError(404, 'Van run not found.');
      assertVanSalesAccessRole(tenant);
      assertBranchAccess(tenant, run.branchId, 'van expense');
      await assertSalesmanOwnsRun(tx, tenant, run, 'van run');
      if (run.status === 'RECONCILED') throw new HttpError(409, 'Cannot add expenses to a reconciled run.');

      const veh = await assertCompanyRecord<any>(tx, vehicles, run.vehicleId, tenant.companyId, 'Vehicle');

      let expAcc: any;
      if (d.expenseAccountId) {
        expAcc = await assertCompanyRecord<any>(tx, accounts, d.expenseAccountId, tenant.companyId, 'Expense account');
        if (expAcc.accountType !== 'EXPENSE') throw new HttpError(400, 'Expense account must be EXPENSE type.');
      } else {
        const [opExp] = await tx
          .select()
          .from(accounts)
          .where(and(eq(accounts.companyId, tenant.companyId), eq(accounts.accountType, 'EXPENSE'), eq(accounts.subType, 'GENERAL'), eq(accounts.isPostable, true)))
          .limit(1);
        if (!opExp) throw new HttpError(400, 'No postable Operating Expense account found in Chart of Accounts.');
        expAcc = opExp;
      }

      const paidFromAcc = d.paidFromAccountId
        ? await assertCompanyRecord<any>(tx, accounts, d.paidFromAccountId, tenant.companyId, 'Payment account')
        : await getControlAccount(tx, tenant.companyId, d.paidFromType === 'BANK' ? 'BANK' : 'CASH');

      const expenseDate = d.expenseDate || run.runDate;
      const je = await postJournalEntry(tx, {
        companyId: tenant.companyId,
        branchId: run.branchId,
        voucherType: 'PV',
        entryDate: expenseDate,
        description: `Van ${d.expenseCategory} (${veh.vehicleCode}): ${d.description}`,
        referenceType: 'VAN_EXPENSE',
        referenceId: run.id,
        createdBy: tenant.userId,
        lines: [
          { accountId: expAcc.id, debit: d.amount, credit: 0, narration: `${d.expenseCategory}: ${d.description}` },
          { accountId: paidFromAcc.id, debit: 0, credit: d.amount, narration: `Paid via ${d.paidFromType} (${veh.vehicleCode})` },
        ],
      });

      const [expRow] = await tx
        .insert(expenses)
        .values({
          companyId: tenant.companyId,
          branchId: run.branchId,
          expenseNumber: `VEXP-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`,
          expenseAccountId: expAcc.id,
          paidFromAccountId: paidFromAcc.id,
          amount: d.amount.toFixed(2),
          expenseDate,
          description: `[${veh.vehicleCode} · ${d.expenseCategory}] ${d.description}`,
          status: 'APPROVED',
          vehicleId: run.vehicleId,
          vanRunId: run.id,
          journalEntryId: je.id,
          createdBy: tenant.userId,
        })
        .returning();

      const [vanExp] = await tx
        .insert(vanExpenses)
        .values({
          companyId: tenant.companyId,
          branchId: run.branchId,
          vanRunId: run.id,
          vehicleId: run.vehicleId,
          expenseId: expRow.id,
          expenseCategory: d.expenseCategory,
          fuelLiters: d.fuelLiters.toFixed(2),
          odometerKm: d.odometerKm.toFixed(1),
          amount: d.amount.toFixed(2),
          expenseDate,
          paidFromType: d.paidFromType,
          vendorName: d.vendorName ?? null,
          receiptRef: d.receiptRef ?? null,
          description: d.description,
          journalEntryId: je.id,
          createdBy: tenant.userId,
        })
        .returning();

      if (d.odometerKm > Number(veh.currentOdometerKm || 0)) {
        await tx
          .update(vehicles)
          .set({ currentOdometerKm: d.odometerKm.toFixed(1), updatedAt: new Date() })
          .where(eq(vehicles.id, veh.id));
      }

      await refreshVanRunCashMetrics(tx, tenant.companyId, run.id);
      return vanExp;
    });

    await writeAuditLog({
      tenant,
      entityType: 'VAN_EXPENSE',
      entityId: created.id,
      action: 'RECORD_EXPENSE',
      newValues: created,
    });

    res.status(201).json(created);
  } catch (error) {
    sendRouteError(res, error, 'Failed to record van expense.');
  }
});

// ============================================================================
// 8. DAILY VEHICLE RECONCILIATION (STOCK + CASH + VARIANCE GL)
// ============================================================================

router.post('/van-sales/runs/:id/reconcile', requirePermission('van_sales', 'approve'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      actualCashSubmitted: z.coerce.number().min(0),
      closingOdometer: z.coerce.number().min(0).optional(),
      notes: z.string().optional(),
      physicalCounts: z
        .array(
          z.object({
            productId: z.string().uuid(),
            physicalClosingQtyBase: z.coerce.number().min(0),
          })
        )
        .optional()
        .default([]),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const reconciled = await withTenantTx(tenant, async (tx) => {
      const [run] = await tx
        .select()
        .from(vanDailyRuns)
        .where(and(eq(vanDailyRuns.id, req.params.id), eq(vanDailyRuns.companyId, tenant.companyId)))
        .for('update');
      if (!run) throw new HttpError(404, 'Van run not found.');
      assertBranchAccess(tenant, run.branchId, 'van reconciliation');

      if (run.status === 'RECONCILED') {
        throw new HttpError(409, 'This van run has already been reconciled.');
      }

      // Business Rule 4 check: Ensure no unapproved unsold return items remain
      const pendingReturns = await tx
        .select()
        .from(vanLoadingItems)
        .where(and(eq(vanLoadingItems.vanRunId, run.id), eq(vanLoadingItems.unsoldReturnStatus, 'PENDING_APPROVAL')));
      if (pendingReturns.length > 0) {
        throw new HttpError(
          409,
          'Unsold stock return is pending warehouse approval. Approve the unsold stock return before final daily reconciliation.'
        );
      }

      const refreshed = await refreshVanRunCashMetrics(tx, tenant.companyId, run.id);
      const expectedNetCash = Number(refreshed.expectedNetCash);
      const actualCash = round2(d.actualCashSubmitted);
      const cashVariance = round2(actualCash - expectedNetCash);

      // Reconcile stock lines against live van warehouse stock / submitted physical counts
      const stockMap = await getWarehouseProductStockMap(tx, tenant.companyId, run.vanWarehouseId);
      const liRows = await tx.select().from(vanLoadingItems).where(eq(vanLoadingItems.vanRunId, run.id));
      const physMap = new Map(d.physicalCounts.map((p) => [p.productId, p.physicalClosingQtyBase]));

      for (const li of liRows) {
        const expectedClosing = Number(
          (
            Number(li.openingQtyBase) +
            Number(li.loadedQtyBase) -
            Number(li.soldQtyBase) -
            Number(li.freeQtyBase) +
            Number(li.returnedSaleQtyBase) -
            Number(li.damagedQtyBase) -
            Number(li.unsoldReturnedQtyBase)
          ).toFixed(3)
        );
        const liveAvail = stockMap.get(li.productId)?.available ?? 0;
        const physical = physMap.has(li.productId) ? physMap.get(li.productId)! : liveAvail;
        const varianceQty = Number((physical - Math.max(0, expectedClosing)).toFixed(3));

        await tx
          .update(vanLoadingItems)
          .set({
            closingExpectedQtyBase: Math.max(0, expectedClosing).toFixed(3),
            physicalClosingQtyBase: physical.toFixed(3),
            varianceQtyBase: varianceQty.toFixed(3),
          })
          .where(eq(vanLoadingItems.id, li.id));
      }

      // Post balanced Cash Short/Over JV if cash variance != 0
      if (Math.abs(cashVariance) >= 0.01) {
        const cashAcc = await getControlAccount(tx, tenant.companyId, 'CASH');
        const [opExp] = await tx
          .select()
          .from(accounts)
          .where(and(eq(accounts.companyId, tenant.companyId), eq(accounts.accountType, 'EXPENSE'), eq(accounts.subType, 'GENERAL'), eq(accounts.isPostable, true)))
          .limit(1);
        const fallbackSales = await getControlAccount(tx, tenant.companyId, 'SALES');
        const offsetAcc = opExp || fallbackSales;

        const absVar = Math.abs(cashVariance);
        await postJournalEntry(tx, {
          companyId: tenant.companyId,
          branchId: run.branchId,
          voucherType: 'JV',
          entryDate: run.runDate,
          description: `Van Cash Reconciliation Variance (${run.runNumber}): ${cashVariance < 0 ? 'Shortage' : 'Overage'} Rs. ${absVar.toFixed(2)}`,
          referenceType: 'VAN_RECONCILIATION_VARIANCE',
          referenceId: run.id,
          createdBy: tenant.userId,
          lines:
            cashVariance < 0
              ? [
                  { accountId: offsetAcc.id, debit: absVar, credit: 0, narration: `Cash shortage on van run ${run.runNumber}` },
                  { accountId: cashAcc.id, debit: 0, credit: absVar, narration: `Adjust cash drawer to submitted amount` },
                ]
              : [
                  { accountId: cashAcc.id, debit: absVar, credit: 0, narration: `Cash overage deposited (${run.runNumber})` },
                  { accountId: offsetAcc.id, debit: 0, credit: absVar, narration: `Cash overage adjustment (${run.runNumber})` },
                ],
        });
      }

      const [veh] = await tx.select().from(vehicles).where(eq(vehicles.id, run.vehicleId));
      const finalOdometer = d.closingOdometer !== undefined ? d.closingOdometer : Number(veh?.currentOdometerKm || 0);
      if (veh && finalOdometer > Number(veh.currentOdometerKm || 0)) {
        await tx
          .update(vehicles)
          .set({ currentOdometerKm: finalOdometer.toFixed(1), updatedAt: new Date() })
          .where(eq(vehicles.id, veh.id));
      }

      const [finalRun] = await tx
        .update(vanDailyRuns)
        .set({
          status: 'RECONCILED',
          closingOdometer: finalOdometer.toFixed(1),
          actualCashSubmitted: actualCash.toFixed(2),
          cashVariance: cashVariance.toFixed(2),
          reconciledBy: tenant.userId,
          reconciledAt: new Date(),
          reconciliationNotes: d.notes ?? refreshed.reconciliationNotes,
          updatedAt: new Date(),
        })
        .where(eq(vanDailyRuns.id, run.id))
        .returning();

      return finalRun;
    });

    await writeAuditLog({
      tenant,
      entityType: 'VAN_DAILY_RUN',
      entityId: reconciled.id,
      action: 'RECONCILE_VAN_RUN',
      newValues: reconciled,
    });

    res.json(reconciled);
  } catch (error) {
    sendRouteError(res, error, 'Failed to reconcile van run.');
  }
});

// ============================================================================
// 9. VAN-WISE PROFIT & SALES REPORTS
// ============================================================================

router.get('/van-sales/reports/profitability', requirePermission('van_sales', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    if (!canViewInternalCosts(tenant)) {
      throw new HttpError(403, 'Forbidden: Internal van profitability and COGS reporting requires management permissions.');
    }
    const cid = tenant.companyId;
    const dateFrom = (req.query.dateFrom as string) || undefined;
    const dateTo = (req.query.dateTo as string) || undefined;
    const vehicleId = (req.query.vehicleId as string) || undefined;

    const report = await withTenantTx(tenant, async (tx) => {
      const branchCond = isBranchScopedRole(tenant) && tenant.branchId;

      const [vehRows, runRows, invRows, retRows, expRows, recRows, balRows, empRows, smRows] = await Promise.all([
        tx
          .select()
          .from(vehicles)
          .where(branchCond ? and(eq(vehicles.companyId, cid), eq(vehicles.branchId, tenant.branchId!)) : eq(vehicles.companyId, cid)),
        tx
          .select()
          .from(vanDailyRuns)
          .where(branchCond ? and(eq(vanDailyRuns.companyId, cid), eq(vanDailyRuns.branchId, tenant.branchId!)) : eq(vanDailyRuns.companyId, cid)),
        tx
          .select()
          .from(salesInvoices)
          .where(and(eq(salesInvoices.companyId, cid), eq(salesInvoices.status, 'POSTED'))),
        tx
          .select()
          .from(returns)
          .where(and(eq(returns.companyId, cid), eq(returns.status, 'APPROVED'))),
        tx.select().from(vanExpenses).where(eq(vanExpenses.companyId, cid)),
        tx.select().from(receipts).where(eq(receipts.companyId, cid)),
        tx.select().from(inventoryBalances).where(eq(inventoryBalances.companyId, cid)),
        tx.select().from(employees).where(eq(employees.companyId, cid)),
        tx.select().from(salesmen).where(eq(salesmen.companyId, cid)),
      ]);

      const empMap = new Map<string, any>(empRows.map((e: any) => [e.id, e]));
      const smMap = new Map<string, any>(smRows.map((s: any) => [s.id, s]));

      const targetVehicles = vehicleId ? vehRows.filter((v: any) => v.id === vehicleId) : vehRows;
      const inRange = (dt: string) => (!dateFrom || dt >= dateFrom) && (!dateTo || dt <= dateTo);

      const perVehicle = targetVehicles.map((v: any) => {
        const vRuns = runRows.filter((r: any) => r.vehicleId === v.id && inRange(r.runDate));
        const vInvoices = invRows.filter((i: any) => i.vehicleId === v.id && inRange(i.invoiceDate));
        const vReturns = retRows.filter((r: any) => r.vehicleId === v.id);
        const vExpenses = expRows.filter((e: any) => e.vehicleId === v.id && inRange(e.expenseDate));
        const vReceipts = recRows.filter((r: any) => r.vehicleId === v.id && inRange(r.receiptDate));

        const grossSales = round2(vInvoices.reduce((s: number, i: any) => s + Number(i.subtotal), 0));
        const discounts = round2(vInvoices.reduce((s: number, i: any) => s + Number(i.discountTotal), 0));
        const taxTotal = round2(vInvoices.reduce((s: number, i: any) => s + Number(i.taxTotal), 0));
        const netSales = round2(vInvoices.reduce((s: number, i: any) => s + Number(i.netTotal), 0));
        const cashSales = round2(vInvoices.filter((i: any) => i.saleType === 'CASH').reduce((s: number, i: any) => s + Number(i.netTotal), 0));
        const creditSales = round2(vInvoices.filter((i: any) => i.saleType === 'CREDIT').reduce((s: number, i: any) => s + Number(i.netTotal), 0));
        const cogs = round2(vInvoices.reduce((s: number, i: any) => s + Number(i.cogsTotal), 0));
        const schemeExpense = round2(vInvoices.reduce((s: number, i: any) => s + Number(i.schemeExpenseTotal), 0));
        const returnsAmount = round2(vReturns.reduce((s: number, r: any) => s + Number(r.totalAmount), 0));

        const netRevenueExclTax = round2(netSales - taxTotal - returnsAmount);
        const grossProfit = round2(netRevenueExclTax - cogs);
        const fuelCost = round2(vExpenses.filter((e: any) => e.expenseCategory === 'FUEL').reduce((s: number, e: any) => s + Number(e.amount), 0));
        const fuelLiters = round2(vExpenses.filter((e: any) => e.expenseCategory === 'FUEL').reduce((s: number, e: any) => s + Number(e.fuelLiters || 0), 0));
        const otherExpenses = round2(vExpenses.filter((e: any) => e.expenseCategory !== 'FUEL').reduce((s: number, e: any) => s + Number(e.amount), 0));
        const totalOperatingExpenses = round2(fuelCost + otherExpenses);
        const netProfit = round2(grossProfit - totalOperatingExpenses);
        const profitMarginPct = netRevenueExclTax > 0 ? round2((netProfit / netRevenueExclTax) * 100) : 0;

        const collections = round2(vReceipts.reduce((s: number, r: any) => s + Number(r.amount), 0));
        const cashVariance = round2(vRuns.reduce((s: number, r: any) => s + Number(r.cashVariance || 0), 0));
        const currentStockValue = round2(
          balRows.filter((b: any) => b.warehouseId === v.warehouseId).reduce((s: number, b: any) => s + Number(b.availableQty) * Number(b.weightedAvgCost), 0)
        );

        const driver = v.assignedDriverId ? empMap.get(v.assignedDriverId) : null;
        const sm = v.assignedSalesmanId ? smMap.get(v.assignedSalesmanId) : null;
        const smEmp = sm ? empMap.get(sm.employeeId) : null;

        return {
          vehicleId: v.id,
          vehicleCode: v.vehicleCode,
          registrationNo: v.registrationNo,
          makeModel: v.makeModel,
          driverName: driver?.fullName || 'Unassigned',
          salesmanName: smEmp?.fullName || sm?.salesmanCode || 'Unassigned',
          runsCount: vRuns.length,
          reconciledRunsCount: vRuns.filter((r: any) => r.status === 'RECONCILED').length,
          invoicesCount: vInvoices.length,
          grossSales,
          discounts,
          taxTotal,
          netSales,
          cashSales,
          creditSales,
          returnsAmount,
          cogs,
          schemeExpense,
          grossProfit,
          fuelCost,
          fuelLiters,
          otherExpenses,
          totalOperatingExpenses,
          netProfit,
          profitMarginPct,
          collections,
          cashVariance,
          currentStockValue,
        };
      });

      const totals = perVehicle.reduce(
        (acc: any, r: any) => ({
          netSales: round2(acc.netSales + r.netSales),
          cashSales: round2(acc.cashSales + r.cashSales),
          creditSales: round2(acc.creditSales + r.creditSales),
          cogs: round2(acc.cogs + r.cogs),
          grossProfit: round2(acc.grossProfit + r.grossProfit),
          fuelCost: round2(acc.fuelCost + r.fuelCost),
          totalOperatingExpenses: round2(acc.totalOperatingExpenses + r.totalOperatingExpenses),
          netProfit: round2(acc.netProfit + r.netProfit),
          collections: round2(acc.collections + r.collections),
          currentStockValue: round2(acc.currentStockValue + r.currentStockValue),
        }),
        {
          netSales: 0,
          cashSales: 0,
          creditSales: 0,
          cogs: 0,
          grossProfit: 0,
          fuelCost: 0,
          totalOperatingExpenses: 0,
          netProfit: 0,
          collections: 0,
          currentStockValue: 0,
        }
      );

      return { totals, vehicles: perVehicle };
    });

    res.json(report);
  } catch (error) {
    sendRouteError(res, error, 'Failed to generate van profitability report.');
  }
});

export default router;
