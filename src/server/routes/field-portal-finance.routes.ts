import { Router } from 'express';
import { and, desc, eq, gte, inArray, isNull, lte, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  accounts,
  attendanceLogs,
  branches,
  commissionRuns,
  commissionStatements,
  companies,
  customers,
  distributorGoodsReceipts,
  distributorInventoryBalances,
  distributors,
  employees,
  inventoryBalances,
  manufacturingOrders,
  payrollItems,
  payrollRuns,
  productionWastageLogs,
  products,
  purchases,
  qualityInspections,
  receipts,
  repackingOrders,
  returns,
  routes,
  salesInvoices,
  salesOrderItems,
  salesOrders,
  salesmanVisits,
  salesmen,
  schemeApplications,
  secondaryInvoices,
  secondaryOrders,
  secondaryReturns,
  stockCountSessions,
  taxRecords,
  tertiarySalesReports,
  tradeSchemes,
  warehouses,
} from '../../db/schema.ts';
import { AuthRequest, requirePermission, writeAuditLog } from '../../middleware/auth.ts';
import { PK_CNIC_REGEX, PK_MOBILE_REGEX, round2 } from '../../lib/pk-validators.ts';
import { getControlAccount, postJournalEntry } from '../services/accounting.service.ts';
import { executePayrollRunWithCommissions } from '../services/commission.service.ts';
import { convertToBaseUnits } from '../services/inventory.service.ts';
import { evaluateAndCalculateSchemes } from '../services/scheme.service.ts';
import {
  assertBranchAccess,
  assertCompanyRecord,
  assertDistributorAccess,
  assertDistributorPortalRole,
  HttpError,
  isBranchScopedRole,
  resolveAuthenticatedSalesman,
  resolveEffectiveBranchId,
  sanitizeProductForTenant,
  sendRouteError,
  withTenantTx,
} from '../services/tenant-guard.ts';

const router = Router();

// ============================================================================
// 1. SALESMEN, ROUTES & VISITS
// ============================================================================

router.get('/salesmen', requirePermission('salesmen', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const cid = tenant.companyId;
    const rows = await withTenantTx(tenant, async (tx) => {
      const conds: any[] = [eq(salesmen.companyId, cid)];
      if (!tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN') {
        const sm = await resolveAuthenticatedSalesman(tx, tenant);
        conds.push(eq(salesmen.id, sm.id));
      } else if (!tenant.isSuperAdmin && tenant.roleCode === 'DISTRIBUTOR') {
        if (!tenant.distributorId) return [];
        conds.push(eq(salesmen.distributorId, tenant.distributorId));
      } else if (isBranchScopedRole(tenant) && tenant.branchId) {
        conds.push(eq(salesmen.branchId, tenant.branchId));
      }
      return await tx
        .select({
          id: salesmen.id,
          salesmanCode: salesmen.salesmanCode,
          branchId: salesmen.branchId,
          distributorId: salesmen.distributorId,
          dailySalesTarget: salesmen.dailySalesTarget,
          monthlySalesTarget: salesmen.monthlySalesTarget,
          monthlyRecoveryTarget: salesmen.monthlyRecoveryTarget,
          commissionRate: salesmen.commissionRate,
          status: salesmen.status,
          fullName: employees.fullName,
          phone: employees.phone,
          designation: employees.designation,
        })
        .from(salesmen)
        .innerJoin(employees, eq(salesmen.employeeId, employees.id))
        .where(and(...conds));
    });
    res.json(rows);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load salesmen.', 500);
  }
});

// ============================================================================
// 2. ANDROID SALESMAN MOBILE API (/api/v1/mobile/salesman/*)
// ============================================================================

router.get('/mobile/salesman/sync-bundle', requirePermission('sales', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const cid = tenant.companyId;
    const branchScoped = isBranchScopedRole(tenant);

    const bundle = await withTenantTx(tenant, async (tx) => {
      const custConds: any[] = [eq(customers.companyId, cid)];
      if (branchScoped && tenant.branchId) custConds.push(eq(customers.branchId, tenant.branchId));

      const todayStr = new Date().toISOString().slice(0, 10);
      const [custRows, prodRows, routeRows, stockRows, smRows, activeSchemes] = await Promise.all([
        tx.select().from(customers).where(and(...custConds)),
        tx.select().from(products).where(eq(products.companyId, cid)),
        tx.select().from(routes).where(eq(routes.companyId, cid)),
        tx
          .select({
            productId: inventoryBalances.productId,
            warehouseId: inventoryBalances.warehouseId,
            totalAvailable: sql<string>`SUM(${inventoryBalances.availableQty})`,
          })
          .from(inventoryBalances)
          .innerJoin(warehouses, eq(inventoryBalances.warehouseId, warehouses.id))
          .where(
            branchScoped && tenant.branchId
              ? and(eq(inventoryBalances.companyId, cid), eq(warehouses.branchId, tenant.branchId))
              : eq(inventoryBalances.companyId, cid)
          )
          .groupBy(inventoryBalances.productId, inventoryBalances.warehouseId),
        tx.select({ id: salesmen.id, branchId: salesmen.branchId }).from(salesmen).where(eq(salesmen.companyId, cid)),
        tx
          .select()
          .from(tradeSchemes)
          .where(
            and(
              eq(tradeSchemes.companyId, cid),
              eq(tradeSchemes.status, 'APPROVED'),
              lte(tradeSchemes.startDate, todayStr),
              gte(tradeSchemes.endDate, todayStr)
            )
          ),
      ]);

      const scopedRoutes =
        branchScoped && tenant.branchId
          ? routeRows.filter((r: any) =>
              smRows.some((s: any) => s.id === r.salesmanId && s.branchId === tenant.branchId)
            )
          : routeRows;

      return {
        serverTimePKT: new Date().toLocaleString('en-PK', { timeZone: 'Asia/Karachi' }),
        customers: custRows,
        products: prodRows.map((p: any) => sanitizeProductForTenant(tenant, p)),
        routes: scopedRoutes,
        stockSummary: stockRows,
        activeSchemes: branchScoped && tenant.branchId
          ? activeSchemes.filter((s: any) => !s.branchId || s.branchId === tenant.branchId)
          : activeSchemes,
      };
    });

    res.json(bundle);
  } catch {
    res.status(500).json({ error: 'Failed to sync mobile salesman bundle.' });
  }
});

router.post('/mobile/salesman/offline-order', requirePermission('sales', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      idempotencyKey: z.string().min(6),
      salesmanId: z.string().uuid(),
      customerId: z.string().uuid(),
      branchId: z.string().uuid(),
      warehouseId: z.string().uuid(),
      saleType: z.enum(['CASH', 'CREDIT']).default('CREDIT'),
      requestedSchemeIds: z.array(z.string().uuid()).optional(),
      applyAutoSchemes: z.boolean().optional().default(true),
      items: z
        .array(
          z.object({
            productId: z.string().uuid(),
            unitId: z.string().uuid(),
            qty: z.coerce.number().positive(),
            unitPrice: z.coerce.number().positive(),
          })
        )
        .min(1),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    assertBranchAccess(tenant, d.branchId, 'offline mobile order');

    const result = await withTenantTx(tenant, async (tx) => {
      const existing = await tx
        .select()
        .from(salesOrders)
        .where(and(eq(salesOrders.companyId, tenant.companyId), eq(salesOrders.idempotencyKey, d.idempotencyKey)));
      if (existing.length > 0) {
        return { deduplicated: true, order: existing[0] };
      }

      const sm = await assertCompanyRecord<any>(tx, salesmen, d.salesmanId, tenant.companyId, 'Salesman');
      assertBranchAccess(tenant, sm.branchId, 'salesman');
      await assertCompanyRecord(tx, customers, d.customerId, tenant.companyId, 'Customer');
      await assertCompanyRecord(tx, branches, d.branchId, tenant.companyId, 'Branch');
      await assertCompanyRecord(tx, warehouses, d.warehouseId, tenant.companyId, 'Warehouse');

      const orderDate = new Date().toISOString().slice(0, 10);
      let subtotal = 0;
      const preScheme: any[] = [];
      for (let i = 0; i < d.items.length; i++) {
        const item = d.items[i];
        const prod = await assertCompanyRecord<any>(tx, products, item.productId, tenant.companyId, 'Product');
        if (prod.status !== 'ACTIVE') {
          throw new HttpError(400, `Product ${prod.sku} is inactive.`);
        }
        const baseQty = await convertToBaseUnits(tx, tenant.companyId, item.productId, item.unitId, item.qty);
        const lineSub = round2(item.qty * item.unitPrice);
        const effectiveBasePrice = lineSub / (baseQty || 1);
        if (Number(prod.minSellingPrice) > 0 && effectiveBasePrice + 0.01 < Number(prod.minSellingPrice)) {
          throw new HttpError(400, `Price below minimum selling price for ${prod.sku}.`);
        }
        const gstRate = Number(prod.gstRate ?? 18);
        subtotal = round2(subtotal + lineSub);
        preScheme.push({ ...item, lineIndex: i, baseQty, lineSub, gstRate });
      }

      const schemeEval = await evaluateAndCalculateSchemes(tx, {
        companyId: tenant.companyId,
        branchId: d.branchId,
        orderDate,
        customerId: d.customerId,
        lines: preScheme.map((p) => ({
          lineIndex: p.lineIndex,
          productId: p.productId,
          baseQty: p.baseQty,
          lineGrossBeforeDiscount: p.lineSub,
          manualDiscount: 0,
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
        const schLine = schemeEval.lineResults[i];
        const lineNet = round2(Math.max(0, item.lineSub - schLine.schemeDiscountAmount));
        const lineTax = round2((lineNet * item.gstRate) / 100);
        discountTotal = round2(discountTotal + schLine.schemeDiscountAmount);
        taxTotal = round2(taxTotal + lineTax);
        prepared.push({
          ...item,
          freeBaseQty: schLine.freeBaseQty,
          discountAmount: schLine.schemeDiscountAmount,
          appliedSchemeId: schLine.appliedSchemeId,
          appliedSchemeCode: schLine.appliedSchemeCode,
          lineTax,
          lineTotal: round2(lineNet + lineTax),
        });
      }
      const netTotal = round2(subtotal - discountTotal + taxTotal);

      const [so] = await tx
        .insert(salesOrders)
        .values({
          companyId: tenant.companyId,
          branchId: d.branchId,
          warehouseId: d.warehouseId,
          orderNumber: `MOB-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`,
          orderSource: 'ANDROID_APP',
          customerId: d.customerId,
          salesmanId: d.salesmanId,
          saleType: d.saleType,
          orderDate,
          status: 'PENDING_APPROVAL',
          subtotal: subtotal.toFixed(2),
          discountTotal: discountTotal.toFixed(2),
          taxTotal: taxTotal.toFixed(2),
          netTotal: netTotal.toFixed(2),
          schemeAppliedSummary: schemeEval.summary.length > 0 ? schemeEval.summary : null,
          idempotencyKey: d.idempotencyKey,
          createdBy: tenant.userId,
        })
        .returning();

      const itemByIdx = new Map<number, string>();
      for (let i = 0; i < prepared.length; i++) {
        const item = prepared[i];
        const [createdItem] = await tx
          .insert(salesOrderItems)
          .values({
            salesOrderId: so.id,
            productId: item.productId,
            unitId: item.unitId,
            qty: item.qty.toFixed(3),
            baseQty: item.baseQty.toFixed(3),
            freeBaseQty: item.freeBaseQty.toFixed(3),
            unitPrice: item.unitPrice.toFixed(4),
            discountAmount: item.discountAmount.toFixed(2),
            taxAmount: item.lineTax.toFixed(2),
            lineTotal: item.lineTotal.toFixed(2),
            appliedSchemeId: item.appliedSchemeId,
            appliedSchemeCode: item.appliedSchemeCode,
          })
          .returning();
        itemByIdx.set(i, createdItem.id);
      }

      for (const app of schemeEval.applications) {
        await tx.insert(schemeApplications).values({
          companyId: tenant.companyId,
          branchId: d.branchId,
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
          appliedDate: orderDate,
        });
      }

      return { deduplicated: false, order: so };
    });

    res.status(result.deduplicated ? 200 : 201).json(result);
  } catch (error) {
    sendRouteError(res, error, 'Offline order sync failed.');
  }
});

router.post('/mobile/salesman/collections', requirePermission('sales', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      idempotencyKey: z.string().min(6),
      salesmanId: z.string().uuid(),
      customerId: z.string().uuid(),
      accountId: z.string().uuid(),
      paymentMethod: z.enum(['CASH', 'BANK_TRANSFER', 'CHEQUE', 'ONLINE']).default('CASH'),
      amount: z.coerce.number().positive(),
      receiptDate: z.string(),
      referenceNo: z.string().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const result = await withTenantTx(tenant, async (tx) => {
      const existing = await tx
        .select()
        .from(receipts)
        .where(and(eq(receipts.companyId, tenant.companyId), eq(receipts.idempotencyKey, d.idempotencyKey)));
      if (existing.length > 0) {
        return { deduplicated: true, receipt: existing[0] };
      }

      const sm = await assertCompanyRecord<any>(tx, salesmen, d.salesmanId, tenant.companyId, 'Salesman');
      assertBranchAccess(tenant, sm.branchId, 'salesman collection');
      const [cust] = await tx
        .select()
        .from(customers)
        .where(and(eq(customers.id, d.customerId), eq(customers.companyId, tenant.companyId)))
        .for('update');
      if (!cust) throw new HttpError(404, 'Customer not found in active company.');
      await assertCompanyRecord(tx, accounts, d.accountId, tenant.companyId, 'Deposit account');

      const arAccount = await getControlAccount(tx, tenant.companyId, 'AR');
      const branchId = await resolveEffectiveBranchId(tx, tenant, cust.branchId);
      const je = await postJournalEntry(tx, {
        companyId: tenant.companyId,
        branchId,
        voucherType: 'RV',
        entryDate: d.receiptDate,
        description: `Field collection from ${cust.shopName} (${sm.salesmanCode})`,
        referenceType: 'MOBILE_COLLECTION',
        referenceId: cust.id,
        createdBy: tenant.userId,
        lines: [
          { accountId: d.accountId, debit: d.amount, credit: 0, narration: `Field collection (${d.paymentMethod})` },
          { accountId: arAccount.id, partyType: 'CUSTOMER', partyId: cust.id, debit: 0, credit: d.amount, narration: `AR credit (${cust.shopName})` },
        ],
      });

      const [rec] = await tx
        .insert(receipts)
        .values({
          companyId: tenant.companyId,
          branchId,
          receiptNumber: `MOB-RV-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`,
          customerId: cust.id,
          salesmanId: sm.id,
          accountId: d.accountId,
          paymentMethod: d.paymentMethod,
          amount: d.amount.toFixed(2),
          receiptDate: d.receiptDate,
          referenceNo: d.referenceNo ?? null,
          journalEntryId: je.id,
          idempotencyKey: d.idempotencyKey,
          createdBy: tenant.userId,
        })
        .returning();

      const newBal = round2(Number(cust.currentBalance) - d.amount);
      await tx.update(customers).set({ currentBalance: newBal.toFixed(2) }).where(eq(customers.id, cust.id));

      return { deduplicated: false, receipt: rec };
    });

    res.status(result.deduplicated ? 200 : 201).json(result);
  } catch (error) {
    sendRouteError(res, error, 'Field collection sync failed.');
  }
});

router.get('/mobile/salesman/targets', requirePermission('sales', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const data = await withTenantTx(tenant, async (tx) => {
      const conds: any[] = [eq(salesmen.companyId, tenant.companyId)];
      if (isBranchScopedRole(tenant) && tenant.branchId) {
        conds.push(eq(salesmen.branchId, tenant.branchId));
      }
      const smList = await tx.select().from(salesmen).where(and(...conds));
      const monthPrefix = new Date().toISOString().slice(0, 7);
      const [invRows, recRows] = await Promise.all([
        tx.select().from(salesInvoices).where(eq(salesInvoices.companyId, tenant.companyId)),
        tx.select().from(receipts).where(eq(receipts.companyId, tenant.companyId)),
      ]);
      return smList.map((s: any) => {
        const monthlyAchievedSales = invRows
          .filter((i: any) => i.salesmanId === s.id && i.invoiceDate.startsWith(monthPrefix))
          .reduce((sum: number, i: any) => sum + Number(i.netTotal), 0);
        const monthlyAchievedRecovery = recRows
          .filter((r: any) => r.salesmanId === s.id && r.receiptDate.startsWith(monthPrefix))
          .reduce((sum: number, r: any) => sum + Number(r.amount), 0);
        return {
          salesmanId: s.id,
          salesmanCode: s.salesmanCode,
          dailySalesTarget: Number(s.dailySalesTarget),
          monthlySalesTarget: Number(s.monthlySalesTarget),
          monthlyRecoveryTarget: Number(s.monthlyRecoveryTarget),
          monthlyAchievedSales: round2(monthlyAchievedSales),
          monthlyAchievedRecovery: round2(monthlyAchievedRecovery),
        };
      });
    });
    res.json(data);
  } catch {
    res.status(500).json({ error: 'Failed to load salesman targets.' });
  }
});

router.get('/mobile/salesman/reports/daily', requirePermission('sales', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const dateStr = (req.query.date as string) || new Date().toISOString().slice(0, 10);
    const data = await withTenantTx(tenant, async (tx) => {
      const [visits, orders, recs] = await Promise.all([
        tx.select().from(salesmanVisits).where(eq(salesmanVisits.companyId, tenant.companyId)),
        tx.select().from(salesOrders).where(and(eq(salesOrders.companyId, tenant.companyId), eq(salesOrders.orderDate, dateStr))),
        tx.select().from(receipts).where(and(eq(receipts.companyId, tenant.companyId), eq(receipts.receiptDate, dateStr))),
      ]);
      const dayVisits = visits.filter((v: any) => new Date(v.checkInAt).toISOString().slice(0, 10) === dateStr);
      return {
        date: dateStr,
        visitsCount: dayVisits.length,
        mobileOrdersCount: orders.filter((o: any) => o.orderSource === 'ANDROID_APP').length,
        totalOrderValue: round2(orders.reduce((s: number, o: any) => s + Number(o.netTotal), 0)),
        collectionsCount: recs.length,
        totalCollections: round2(recs.reduce((s: number, r: any) => s + Number(r.amount), 0)),
      };
    });
    res.json(data);
  } catch {
    res.status(500).json({ error: 'Failed to load daily salesman report.' });
  }
});

// ============================================================================
// 3. DISTRIBUTOR PORTAL (/api/v1/portal/distributor/*)
// ============================================================================

router.get('/portal/distributor/overview', requirePermission('sales', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const requestedDistId = req.query.distributorId as string | undefined;

    if (!tenant.isSuperAdmin && tenant.roleCode === 'DISTRIBUTOR') {
      if (!tenant.distributorId) {
        return res.status(403).json({ error: 'Forbidden: No distributor account linked to your user.' });
      }
      if (requestedDistId && requestedDistId !== tenant.distributorId) {
        return res.status(403).json({ error: 'Forbidden: You can only view your own distributor portal.' });
      }
    }

    const distId = tenant.roleCode === 'DISTRIBUTOR' && !tenant.isSuperAdmin
      ? tenant.distributorId
      : requestedDistId || tenant.distributorId;

    const overview = await withTenantTx(tenant, async (tx) => {
      let distList = await tx.select().from(distributors).where(eq(distributors.companyId, tenant.companyId));
      if (isBranchScopedRole(tenant) && tenant.branchId) {
        distList = distList.filter((d: any) => d.branchId === tenant.branchId);
      }

      const activeDist =
        tenant.roleCode === 'DISTRIBUTOR' && !tenant.isSuperAdmin
          ? distList.find((d: any) => d.id === tenant.distributorId)
          : distList.find((d: any) => d.id === distId) || distList[0];

      if (!activeDist) {
        return {
          distributor: null,
          allDistributors: [],
          orders: [],
          invoices: [],
          receipts: [],
          catalogue: [],
          distributorInventory: [],
          pendingPrimaryReceipts: [],
          secondarySummary: { ordersCount: 0, invoicesCount: 0, netSales: 0, retailerOutstanding: 0 },
        };
      }

      const [orders, invoices, recs, prods, stockRows, distInvRows, distGrnRows, secOrdersRows, secInvRows, distCustRows] = await Promise.all([
        tx.select().from(salesOrders).where(and(eq(salesOrders.companyId, tenant.companyId), eq(salesOrders.distributorId, activeDist.id))).orderBy(desc(salesOrders.createdAt)),
        tx.select().from(salesInvoices).where(and(eq(salesInvoices.companyId, tenant.companyId), eq(salesInvoices.distributorId, activeDist.id))).orderBy(desc(salesInvoices.createdAt)),
        tx.select().from(receipts).where(and(eq(receipts.companyId, tenant.companyId), eq(receipts.distributorId, activeDist.id))).orderBy(desc(receipts.createdAt)),
        tx.select({
          id: products.id,
          sku: products.sku,
          name: products.name,
          baseUnitId: products.baseUnitId,
          distributorPrice: products.distributorPrice,
          mrp: products.mrp,
          gstRate: products.gstRate,
        }).from(products).where(eq(products.companyId, tenant.companyId)),
        tx
          .select({
            productId: inventoryBalances.productId,
            availableQty: sql<string>`SUM(${inventoryBalances.availableQty})`,
          })
          .from(inventoryBalances)
          .where(eq(inventoryBalances.companyId, tenant.companyId))
          .groupBy(inventoryBalances.productId),
        tx
          .select()
          .from(distributorInventoryBalances)
          .where(and(eq(distributorInventoryBalances.companyId, tenant.companyId), eq(distributorInventoryBalances.distributorId, activeDist.id))),
        tx
          .select({ salesInvoiceId: distributorGoodsReceipts.salesInvoiceId })
          .from(distributorGoodsReceipts)
          .where(and(eq(distributorGoodsReceipts.companyId, tenant.companyId), eq(distributorGoodsReceipts.distributorId, activeDist.id))),
        tx
          .select()
          .from(secondaryOrders)
          .where(and(eq(secondaryOrders.companyId, tenant.companyId), eq(secondaryOrders.distributorId, activeDist.id))),
        tx
          .select()
          .from(secondaryInvoices)
          .where(and(eq(secondaryInvoices.companyId, tenant.companyId), eq(secondaryInvoices.distributorId, activeDist.id))),
        tx
          .select({ secondaryBalance: customers.secondaryBalance })
          .from(customers)
          .where(and(eq(customers.companyId, tenant.companyId), eq(customers.distributorId, activeDist.id))),
      ]);

      const stockMap = new Map<string, any>(stockRows.map((s: any) => [s.productId, Number(s.availableQty)]));
      const prodMap = new Map<string, any>(prods.map((p: any) => [p.id, p]));
      const receivedInvIds = new Set(distGrnRows.map((g: any) => g.salesInvoiceId));
      const pendingPrimaryReceipts = invoices.filter((i: any) => i.status === 'POSTED' && !receivedInvIds.has(i.id));
      const distributorInventory = distInvRows.map((b: any) => {
        const p = prodMap.get(b.productId);
        return {
          ...b,
          sku: p?.sku || '',
          productName: p?.name || '',
          stockValue: round2(Number(b.availableQty) * Number(b.weightedAvgCost)),
        };
      });

      const catalogue = prods.map((p: any) => ({
        ...p,
        availableQty: stockMap.get(p.id) ?? 0,
      }));

      return {
        distributor: activeDist,
        allDistributors: tenant.roleCode === 'DISTRIBUTOR' ? [activeDist] : distList,
        orders,
        invoices,
        receipts: recs,
        catalogue,
        distributorInventory,
        pendingPrimaryReceipts,
        secondarySummary: {
          ordersCount: secOrdersRows.length,
          invoicesCount: secInvRows.length,
          netSales: round2(secInvRows.reduce((s: number, i: any) => s + Number(i.netTotal), 0)),
          retailerOutstanding: round2(distCustRows.reduce((s: number, c: any) => s + Number(c.secondaryBalance || 0), 0)),
        },
      };
    });

    res.json(overview);
  } catch (error) {
    console.error('Distributor portal error:', error);
    res.status(500).json({ error: 'Failed to load distributor portal.' });
  }
});

router.post('/portal/distributor/orders', requirePermission('sales', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    assertDistributorPortalRole(tenant);

    const schema = z.object({
      distributorId: z.string().uuid(),
      productId: z.string().uuid().optional(),
      qtyBaseUnits: z.coerce.number().positive().optional(),
      requestedSchemeIds: z.array(z.string().uuid()).optional(),
      applyAutoSchemes: z.boolean().optional().default(true),
      idempotencyKey: z.string().min(6).optional(),
      items: z
        .array(
          z.object({
            productId: z.string().uuid(),
            unitId: z.string().uuid().optional(),
            qty: z.coerce.number().positive(),
          })
        )
        .optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    assertDistributorAccess(tenant, d.distributorId);

    const lineInputs =
      d.items && d.items.length > 0
        ? d.items
        : d.productId && d.qtyBaseUnits
        ? [{ productId: d.productId, qty: d.qtyBaseUnits }]
        : [];
    if (lineInputs.length === 0) {
      return res.status(400).json({ error: 'Order items are required.' });
    }

    const result = await withTenantTx(tenant, async (tx) => {
      if (d.idempotencyKey) {
        const existing = await tx
          .select()
          .from(salesOrders)
          .where(and(eq(salesOrders.companyId, tenant.companyId), eq(salesOrders.idempotencyKey, d.idempotencyKey)))
          .limit(1);
        if (existing.length > 0) {
          return { deduplicated: true, order: existing[0] };
        }
      }

      const dist = await assertCompanyRecord<any>(tx, distributors, d.distributorId, tenant.companyId, 'Distributor');
      assertBranchAccess(tenant, dist.branchId, 'distributor order');

      // Prefer warehouse in the distributor's own branch
      let [wh] = await tx
        .select()
        .from(warehouses)
        .where(and(eq(warehouses.companyId, tenant.companyId), eq(warehouses.branchId, dist.branchId)))
        .limit(1);
      if (!wh) {
        [wh] = await tx.select().from(warehouses).where(eq(warehouses.companyId, tenant.companyId)).limit(1);
      }
      if (!wh) throw new HttpError(400, 'No active warehouse configured.');

      const orderDate = new Date().toISOString().slice(0, 10);
      let subtotal = 0;
      const preScheme: any[] = [];

      for (let i = 0; i < lineInputs.length; i++) {
        const item = lineInputs[i];
        const prod = await assertCompanyRecord<any>(tx, products, item.productId, tenant.companyId, 'Product');
        if (prod.status !== 'ACTIVE') {
          throw new HttpError(400, `Product ${prod.sku} is inactive.`);
        }
        const unitId = item.unitId || prod.baseUnitId;
        const baseQty = await convertToBaseUnits(tx, tenant.companyId, prod.id, unitId, item.qty);
        const unitPriceBase = Number(prod.distributorPrice);
        const lineSub = round2(baseQty * unitPriceBase);
        const gstRate = Number(prod.gstRate ?? 18);
        subtotal = round2(subtotal + lineSub);
        preScheme.push({
          lineIndex: i,
          productId: prod.id,
          unitId,
          qty: item.qty,
          baseQty,
          unitPrice: round2(lineSub / item.qty),
          lineSub,
          gstRate,
        });
      }

      const schemeEval = await evaluateAndCalculateSchemes(tx, {
        companyId: tenant.companyId,
        branchId: dist.branchId,
        orderDate,
        distributorId: dist.id,
        lines: preScheme.map((p) => ({
          lineIndex: p.lineIndex,
          productId: p.productId,
          baseQty: p.baseQty,
          lineGrossBeforeDiscount: p.lineSub,
          manualDiscount: 0,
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
        const p = preScheme[i];
        const schLine = schemeEval.lineResults[i];
        const lineNet = round2(Math.max(0, p.lineSub - schLine.schemeDiscountAmount));
        const lineTax = round2((lineNet * p.gstRate) / 100);
        discountTotal = round2(discountTotal + schLine.schemeDiscountAmount);
        taxTotal = round2(taxTotal + lineTax);
        prepared.push({
          ...p,
          freeBaseQty: schLine.freeBaseQty,
          discountAmount: schLine.schemeDiscountAmount,
          appliedSchemeId: schLine.appliedSchemeId,
          appliedSchemeCode: schLine.appliedSchemeCode,
          lineTax,
          lineTotal: round2(lineNet + lineTax),
        });
      }

      const netTotal = round2(subtotal - discountTotal + taxTotal);
      if (dist.creditHold) {
        throw new HttpError(400, `Credit hold active for ${dist.businessName}: ${dist.creditHoldReason || 'Clear overdue invoices first.'}`);
      }
      const todayPKT = new Date(Date.now() + 5 * 60 * 60 * 1000).toISOString().slice(0, 10);
      const overrideAmt =
        dist.creditOverrideUntil && String(dist.creditOverrideUntil) >= todayPKT
          ? Number(dist.creditOverrideAmount || 0)
          : 0;
      const effectiveLimit = round2(Number(dist.creditLimit) + overrideAmt);
      const projected = round2(Number(dist.currentBalance) + netTotal);
      if (projected > effectiveLimit) {
        throw new HttpError(
          400,
          `Credit limit exceeded for ${dist.businessName}: Projected Rs. ${projected.toLocaleString()} > Effective Limit Rs. ${effectiveLimit.toLocaleString()}`
        );
      }

      const [so] = await tx
        .insert(salesOrders)
        .values({
          companyId: tenant.companyId,
          branchId: dist.branchId,
          warehouseId: wh.id,
          orderNumber: `DP-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`,
          orderSource: 'DISTRIBUTOR_PORTAL',
          distributorId: dist.id,
          saleType: 'CREDIT',
          orderDate,
          status: 'PENDING_APPROVAL',
          subtotal: subtotal.toFixed(2),
          discountTotal: discountTotal.toFixed(2),
          taxTotal: taxTotal.toFixed(2),
          netTotal: netTotal.toFixed(2),
          schemeAppliedSummary: schemeEval.summary.length > 0 ? schemeEval.summary : null,
          idempotencyKey: d.idempotencyKey ?? null,
          createdBy: tenant.userId,
        })
        .returning();

      const itemByIdx = new Map<number, string>();
      for (let i = 0; i < prepared.length; i++) {
        const p = prepared[i];
        const [createdItem] = await tx
          .insert(salesOrderItems)
          .values({
            salesOrderId: so.id,
            productId: p.productId,
            unitId: p.unitId,
            qty: p.qty.toFixed(3),
            baseQty: p.baseQty.toFixed(3),
            freeBaseQty: p.freeBaseQty.toFixed(3),
            unitPrice: p.unitPrice.toFixed(4),
            discountAmount: p.discountAmount.toFixed(2),
            taxAmount: p.lineTax.toFixed(2),
            lineTotal: p.lineTotal.toFixed(2),
            appliedSchemeId: p.appliedSchemeId,
            appliedSchemeCode: p.appliedSchemeCode,
          })
          .returning();
        itemByIdx.set(i, createdItem.id);
      }

      for (const app of schemeEval.applications) {
        await tx.insert(schemeApplications).values({
          companyId: tenant.companyId,
          branchId: dist.branchId,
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
          appliedDate: orderDate,
        });
      }

      return { deduplicated: false, order: so };
    });

    if (!result.deduplicated) {
      await writeAuditLog({
        tenant,
        entityType: 'SALES_ORDER',
        entityId: result.order.id,
        action: 'PORTAL_ORDER_CREATE',
        newValues: { orderNumber: result.order.orderNumber, netTotal: result.order.netTotal },
      });
    }

    res.status(result.deduplicated ? 200 : 201).json(result.order);
  } catch (error) {
    sendRouteError(res, error, 'Portal order submission failed.');
  }
});

// Accounting routes moved to src/server/routes/accounting.routes.ts

// ============================================================================
// 5. HR & PAYROLL
// ============================================================================

router.get('/hr/overview', requirePermission('hr', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const cid = tenant.companyId;
    const data = await withTenantTx(tenant, async (tx) => {
      const empConds: any[] = [eq(employees.companyId, cid)];
      if (isBranchScopedRole(tenant) && tenant.branchId) {
        empConds.push(eq(employees.branchId, tenant.branchId));
      }
      const empRows = await tx.select().from(employees).where(and(...empConds));
      const attRows = await tx
        .select()
        .from(attendanceLogs)
        .where(eq(attendanceLogs.companyId, cid))
        .orderBy(desc(attendanceLogs.attendanceDate))
        .limit(100);
      const payRows = await tx
        .select()
        .from(payrollRuns)
        .where(eq(payrollRuns.companyId, cid))
        .orderBy(desc(payrollRuns.createdAt));

      const scopedPayRuns =
        isBranchScopedRole(tenant) && tenant.branchId
          ? payRows.filter((p: any) => !p.branchId || p.branchId === tenant.branchId)
          : payRows;

      const scopedRunIds = scopedPayRuns.map((p: any) => p.id);
      const payItemsAll =
        scopedRunIds.length > 0
          ? await tx
              .select({
                payrollRunId: payrollItems.payrollRunId,
                incentives: payrollItems.incentives,
              })
              .from(payrollItems)
              .innerJoin(payrollRuns, eq(payrollItems.payrollRunId, payrollRuns.id))
              .where(and(eq(payrollRuns.companyId, cid), inArray(payrollItems.payrollRunId, scopedRunIds)))
          : [];
      const incByRunId = new Map<string, number>();
      for (const pi of payItemsAll) {
        incByRunId.set(pi.payrollRunId, round2((incByRunId.get(pi.payrollRunId) || 0) + Number(pi.incentives || 0)));
      }

      const approvedUnpostedStmts = await tx
        .select()
        .from(commissionStatements)
        .where(
          and(
            eq(commissionStatements.companyId, cid),
            eq(commissionStatements.status, 'APPROVED'),
            isNull(commissionStatements.payrollRunId)
          )
        );

      const empIds = new Set(empRows.map((e: any) => e.id));
      return {
        employees: empRows,
        attendance: attRows.filter((a: any) => empIds.has(a.employeeId)),
        payrollRuns: scopedPayRuns.map((p: any) => ({
          ...p,
          totalIncentives: incByRunId.get(p.id) || 0,
        })),
        approvedUnpostedCommissions: approvedUnpostedStmts.filter((s: any) =>
          !isBranchScopedRole(tenant) || !tenant.branchId || s.branchId === tenant.branchId
        ),
      };
    });
    res.json(data);
  } catch {
    res.status(500).json({ error: 'Failed to load HR & Payroll records.' });
  }
});

router.post('/hr/employees', requirePermission('hr', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      branchId: z.string().uuid(),
      empCode: z.string().min(2),
      fullName: z.string().min(2),
      cnic: z.string().regex(PK_CNIC_REGEX, 'Invalid CNIC (XXXXX-XXXXXXX-X)'),
      phone: z.string().regex(PK_MOBILE_REGEX, 'Invalid Pakistan mobile (+923XXXXXXXXX)'),
      department: z.string().min(2),
      designation: z.string().min(2),
      joiningDate: z.string(),
      basicSalary: z.coerce.number().min(0),
      allowances: z.coerce.number().min(0).default(0),
      bankAccount: z.string().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;
    assertBranchAccess(tenant, d.branchId, 'employee');

    const created = await withTenantTx(tenant, async (tx) => {
      await assertCompanyRecord(tx, branches, d.branchId, tenant.companyId, 'Branch');
      const [row] = await tx
        .insert(employees)
        .values({
          companyId: tenant.companyId,
          branchId: d.branchId,
          empCode: d.empCode,
          fullName: d.fullName,
          cnic: d.cnic,
          phone: d.phone,
          department: d.department,
          designation: d.designation,
          joiningDate: d.joiningDate,
          basicSalary: d.basicSalary.toFixed(2),
          allowances: d.allowances.toFixed(2),
          bankAccount: d.bankAccount ?? null,
        })
        .returning();
      return row;
    });

    res.status(201).json(created);
  } catch (error) {
    sendRouteError(res, error, 'Failed to add employee.');
  }
});

router.post('/hr/attendance', requirePermission('hr', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      employeeId: z.string().uuid(),
      attendanceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      status: z.enum(['PRESENT', 'ABSENT', 'LEAVE', 'HALF_DAY']).default('PRESENT'),
      checkInTime: z.string().optional(),
      checkOutTime: z.string().optional(),
      notes: z.string().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const record = await withTenantTx(tenant, async (tx) => {
      const emp = await assertCompanyRecord<any>(tx, employees, d.employeeId, tenant.companyId, 'Employee');
      assertBranchAccess(tenant, emp.branchId, 'employee attendance');

      const [existing] = await tx
        .select()
        .from(attendanceLogs)
        .where(and(eq(attendanceLogs.employeeId, emp.id), eq(attendanceLogs.attendanceDate, d.attendanceDate)));

      if (existing) {
        const [updated] = await tx
          .update(attendanceLogs)
          .set({
            status: d.status,
            checkInTime: d.checkInTime ?? existing.checkInTime,
            checkOutTime: d.checkOutTime ?? existing.checkOutTime,
            notes: d.notes ?? existing.notes,
          })
          .where(eq(attendanceLogs.id, existing.id))
          .returning();
        return updated;
      }

      const [inserted] = await tx
        .insert(attendanceLogs)
        .values({
          companyId: tenant.companyId,
          employeeId: emp.id,
          attendanceDate: d.attendanceDate,
          status: d.status,
          checkInTime: d.checkInTime ?? null,
          checkOutTime: d.checkOutTime ?? null,
          notes: d.notes ?? null,
        })
        .returning();
      return inserted;
    });

    res.status(201).json(record);
  } catch (error) {
    sendRouteError(res, error, 'Failed to record attendance.');
  }
});

router.post('/hr/payroll/run', requirePermission('hr', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      periodMonth: z.string().regex(/^\d{4}-\d{2}$/, 'Period format YYYY-MM'),
      paidFromAccountId: z.string().uuid(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const { periodMonth, paidFromAccountId } = parsed.data;

    const result = await withTenantTx(tenant, async (tx) => {
      await assertCompanyRecord(tx, accounts, paidFromAccountId, tenant.companyId, 'Disbursement account');
      return await executePayrollRunWithCommissions(tx, {
        companyId: tenant.companyId,
        branchId: isBranchScopedRole(tenant) ? tenant.branchId : null,
        periodMonth,
        paidFromAccountId,
        userId: tenant.userId,
      });
    });

    await writeAuditLog({
      tenant,
      entityType: 'PAYROLL_RUN',
      entityId: result.payrollRun.id,
      action: 'POST_PAYROLL',
      newValues: result,
    });
    res.status(201).json({ ...result.payrollRun, incentivesIncluded: result.incentivesIncluded, statementsPosted: result.statementsPosted });
  } catch (error) {
    sendRouteError(res, error, 'Payroll run failed.');
  }
});

// ============================================================================
// 6. UNIFIED APPROVALS QUEUE & REPORTS
// ============================================================================

router.get('/approvals', requirePermission('approvals', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const cid = tenant.companyId;
    const branchScoped = isBranchScopedRole(tenant);

    const data = await withTenantTx(tenant, async (tx) => {
      const soConds: any[] = [eq(salesOrders.companyId, cid), eq(salesOrders.status, 'PENDING_APPROVAL')];
      const poConds: any[] = [eq(purchases.companyId, cid), eq(purchases.status, 'REQUISITION')];
      const retConds: any[] = [eq(returns.companyId, cid), eq(returns.status, 'PENDING')];

      if (branchScoped && tenant.branchId) {
        soConds.push(eq(salesOrders.branchId, tenant.branchId));
        poConds.push(eq(purchases.branchId, tenant.branchId));
        retConds.push(eq(returns.branchId, tenant.branchId));
      }

      const pendingSales = await tx.select().from(salesOrders).where(and(...soConds));
      const pendingPOs = await tx.select().from(purchases).where(and(...poConds));
      const pendingReturns = await tx.select().from(returns).where(and(...retConds));
      const pendingSchemes = await tx.select().from(tradeSchemes).where(and(eq(tradeSchemes.companyId, cid), eq(tradeSchemes.status, 'PENDING_APPROVAL')));
      const pendingSecOrders = await tx.select().from(secondaryOrders).where(and(eq(secondaryOrders.companyId, cid), eq(secondaryOrders.status, 'PENDING_APPROVAL')));
      const pendingSecReturns = await tx.select().from(secondaryReturns).where(and(eq(secondaryReturns.companyId, cid), eq(secondaryReturns.status, 'PENDING')));
      const pendingCommissionRuns = await tx.select().from(commissionRuns).where(and(eq(commissionRuns.companyId, cid), eq(commissionRuns.status, 'PENDING_APPROVAL')));
      const scConds: any[] = [eq(stockCountSessions.companyId, cid), eq(stockCountSessions.status, 'PENDING_APPROVAL')];
      if (branchScoped && tenant.branchId) {
        scConds.push(eq(stockCountSessions.branchId, tenant.branchId));
      }
      const pendingStockCountSessions = await tx.select().from(stockCountSessions).where(and(...scConds));
      const scopedPendingSchemes = branchScoped && tenant.branchId
        ? pendingSchemes.filter((s: any) => !s.branchId || s.branchId === tenant.branchId)
        : pendingSchemes;
      const scopedSecOrders = branchScoped && tenant.branchId
        ? pendingSecOrders.filter((o: any) => o.branchId === tenant.branchId)
        : pendingSecOrders;
      const scopedSecReturns = branchScoped && tenant.branchId
        ? pendingSecReturns.filter((r: any) => r.branchId === tenant.branchId)
        : pendingSecReturns;
      const scopedPendingCommRuns = branchScoped && tenant.branchId
        ? pendingCommissionRuns.filter((c: any) => !c.branchId || c.branchId === tenant.branchId)
        : pendingCommissionRuns;
      return {
        pendingSales,
        pendingPOs,
        pendingReturns,
        pendingSchemes: scopedPendingSchemes,
        pendingSecondaryOrders: scopedSecOrders,
        pendingSecondaryReturns: scopedSecReturns,
        pendingCommissionRuns: scopedPendingCommRuns,
        pendingStockCountSessions,
      };
    });

    res.json(data);
  } catch {
    res.status(500).json({ error: 'Failed to load approvals queue.' });
  }
});

router.get('/reports/comprehensive', requirePermission('reports', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const cid = tenant.companyId;
    const branchScoped = isBranchScopedRole(tenant);
    const branchFilter = (req.query.branchId as string | undefined) || (branchScoped ? tenant.branchId : undefined);

    if (branchScoped && branchFilter && branchFilter !== tenant.branchId) {
      return res.status(403).json({ error: 'Forbidden: Cross-branch report access denied.' });
    }

    const report = await withTenantTx(tenant, async (tx) => {
      const [invoices, purchaseRows, branchRows, distRows, custRows, stockRows, taxRows, schemeRows, schemeAppRows, secInvRows, secRetRows, terRepRows] = await Promise.all([
        tx.select().from(salesInvoices).where(eq(salesInvoices.companyId, cid)),
        tx.select().from(purchases).where(eq(purchases.companyId, cid)),
        tx.select().from(branches).where(eq(branches.companyId, cid)),
        tx.select().from(distributors).where(eq(distributors.companyId, cid)),
        tx.select().from(customers).where(eq(customers.companyId, cid)),
        tx
          .select({
            sku: products.sku,
            name: products.name,
            branchId: warehouses.branchId,
            availableQty: inventoryBalances.availableQty,
            weightedAvgCost: inventoryBalances.weightedAvgCost,
          })
          .from(inventoryBalances)
          .innerJoin(products, eq(inventoryBalances.productId, products.id))
          .innerJoin(warehouses, eq(inventoryBalances.warehouseId, warehouses.id))
          .where(eq(inventoryBalances.companyId, cid)),
        tx.select().from(taxRecords).where(eq(taxRecords.companyId, cid)),
        tx.select().from(tradeSchemes).where(eq(tradeSchemes.companyId, cid)),
        tx.select().from(schemeApplications).where(eq(schemeApplications.companyId, cid)),
        tx.select().from(secondaryInvoices).where(eq(secondaryInvoices.companyId, cid)),
        tx.select().from(secondaryReturns).where(and(eq(secondaryReturns.companyId, cid), eq(secondaryReturns.status, 'APPROVED'))),
        tx.select().from(tertiarySalesReports).where(eq(tertiarySalesReports.companyId, cid)),
      ]);

      const scopedInvoices = branchFilter ? invoices.filter((i: any) => i.branchId === branchFilter) : invoices;
      const scopedPurchases = branchFilter ? purchaseRows.filter((p: any) => p.branchId === branchFilter) : purchaseRows;
      const scopedDists = branchFilter ? distRows.filter((d: any) => d.branchId === branchFilter) : distRows;
      const scopedCusts = branchFilter ? custRows.filter((c: any) => c.branchId === branchFilter) : custRows;
      const scopedStock = branchFilter ? stockRows.filter((s: any) => s.branchId === branchFilter) : stockRows;
      const scopedSchemeApps = (branchFilter ? schemeAppRows.filter((a: any) => a.branchId === branchFilter) : schemeAppRows)
        .filter((a: any) => a.status !== 'CANCELLED');

      // Strictly separated channel metrics (Primary = Company -> Distributor; Secondary = Distributor -> Retailer; Tertiary = Retailer -> Consumer)
      const primaryInvs = scopedInvoices.filter((i: any) => Boolean(i.distributorId));
      const directRetailInvs = scopedInvoices.filter((i: any) => !i.distributorId);
      const scopedSecInvs = branchFilter ? secInvRows.filter((i: any) => i.branchId === branchFilter) : secInvRows;
      const scopedSecRets = branchFilter ? secRetRows.filter((r: any) => r.branchId === branchFilter) : secRetRows;
      const scopedTerReps = branchFilter ? terRepRows.filter((t: any) => t.branchId === branchFilter) : terRepRows;
      const secGross = round2(scopedSecInvs.reduce((s: number, i: any) => s + Number(i.netTotal), 0));
      const secRet = round2(scopedSecRets.reduce((s: number, r: any) => s + Number(r.totalAmount), 0));

      const [comp] = await tx.select().from(companies).where(eq(companies.id, cid)).limit(1);
      let manufacturingSummary: any = null;
      if (comp?.enableManufacturing) {
        const moRows = await tx.select().from(manufacturingOrders).where(eq(manufacturingOrders.companyId, cid));
        const wasteRows = await tx.select().from(productionWastageLogs).where(eq(productionWastageLogs.companyId, cid));
        const qcRows = await tx.select().from(qualityInspections).where(eq(qualityInspections.companyId, cid));
        const rpkRows = await tx.select().from(repackingOrders).where(eq(repackingOrders.companyId, cid));

        const scopedMos = branchFilter ? moRows.filter((m: any) => m.branchId === branchFilter) : moRows;
        const scopedWastage = branchFilter ? wasteRows.filter((w: any) => w.branchId === branchFilter) : wasteRows;
        const scopedQc = branchFilter ? qcRows.filter((q: any) => q.branchId === branchFilter) : qcRows;
        const scopedRepacks = branchFilter ? rpkRows.filter((r: any) => r.branchId === branchFilter) : rpkRows;

        const qcDone = scopedQc.filter((q: any) => q.result !== 'PENDING');
        const qcPassed = qcDone.filter((q: any) => ['PASSED', 'CONDITIONAL_PASS'].includes(q.result)).length;

        manufacturingSummary = {
          totalOrders: scopedMos.length,
          completedOrders: scopedMos.filter((m: any) => ['COMPLETED', 'CLOSED'].includes(m.status)).length,
          totalFgProduced: Number(
            scopedMos.reduce((s: number, m: any) => s + Number(m.completedBaseQty ?? 0), 0).toFixed(3)
          ),
          totalProductionCost: round2(
            scopedMos.reduce((s: number, m: any) => s + Number(m.totalProductionCost ?? 0), 0)
          ),
          totalWastageCost: round2(
            scopedWastage.reduce((s: number, w: any) => s + Number(w.totalCost ?? 0), 0)
          ),
          completedRepacks: scopedRepacks.filter((r: any) => r.status === 'COMPLETED').length,
          qcPassRate: qcDone.length > 0 ? round2((qcPassed / qcDone.length) * 100) : 100,
        };
      }

      return {
        salesSummary: {
          count: scopedInvoices.length,
          totalNet: round2(scopedInvoices.reduce((s: number, i: any) => s + Number(i.netTotal), 0)),
          totalTax: round2(scopedInvoices.reduce((s: number, i: any) => s + Number(i.taxTotal), 0)),
          totalCogs: round2(scopedInvoices.reduce((s: number, i: any) => s + Number(i.cogsTotal), 0)),
          totalSchemeExpense: round2(scopedInvoices.reduce((s: number, i: any) => s + Number(i.schemeExpenseTotal || 0), 0)),
        },
        channelSalesBreakdown: {
          primary: {
            invoiceCount: primaryInvs.length,
            netSales: round2(primaryInvs.reduce((s: number, i: any) => s + Number(i.netTotal), 0)),
            outstanding: round2(scopedDists.reduce((s: number, d: any) => s + Number(d.currentBalance), 0)),
          },
          directCompanyRetail: {
            invoiceCount: directRetailInvs.length,
            netSales: round2(directRetailInvs.reduce((s: number, i: any) => s + Number(i.netTotal), 0)),
          },
          secondary: {
            invoiceCount: scopedSecInvs.length,
            grossSales: secGross,
            returnsTotal: secRet,
            netSales: round2(secGross - secRet),
            retailerOutstanding: round2(scopedCusts.reduce((s: number, c: any) => s + Number(c.secondaryBalance || 0), 0)),
          },
          tertiary: {
            reportCount: scopedTerReps.length,
            consumerQty: Number(scopedTerReps.reduce((s: number, t: any) => s + Number(t.totalQtyBase), 0).toFixed(3)),
            consumerSalesValue: round2(scopedTerReps.reduce((s: number, t: any) => s + Number(t.totalAmount), 0)),
          },
        },
        purchaseSummary: {
          count: scopedPurchases.length,
          totalNet: round2(scopedPurchases.reduce((s: number, p: any) => s + Number(p.netTotal), 0)),
        },
        schemeUtilization: {
          activeSchemes: schemeRows.filter((s: any) => s.status === 'APPROVED').length,
          totalApplications: scopedSchemeApps.length,
          totalDiscountGiven: round2(scopedSchemeApps.reduce((s: number, a: any) => s + Number(a.discountAmount), 0)),
          totalFreeQtyIssued: Number(scopedSchemeApps.reduce((s: number, a: any) => s + Number(a.freeBaseQty), 0).toFixed(3)),
          totalFreeGoodsCost: round2(scopedSchemeApps.reduce((s: number, a: any) => s + Number(a.freeGoodsCost), 0)),
          totalSchemeExpense: round2(scopedSchemeApps.reduce((s: number, a: any) => s + Number(a.totalExpenseValue), 0)),
        },
        manufacturingSummary,
        branchCount: branchFilter ? 1 : branchRows.length,
        distributorOutstanding: scopedDists.map((d: any) => ({
          code: d.code,
          name: d.businessName,
          city: d.city,
          creditLimit: Number(d.creditLimit),
          currentBalance: Number(d.currentBalance),
        })),
        customerOutstanding: scopedCusts.map((c: any) => ({
          code: c.code,
          name: c.shopName,
          city: c.city,
          creditLimit: Number(c.creditLimit),
          currentBalance: Number(c.currentBalance),
          secondaryBalance: Number(c.secondaryBalance || 0),
        })),
        stockValuation: scopedStock.map((s: any) => ({
          sku: s.sku,
          name: s.name,
          qty: Number(s.availableQty),
          unitCost: Number(s.weightedAvgCost),
          totalValue: round2(Number(s.availableQty) * Number(s.weightedAvgCost)),
        })),
        taxRegister: taxRows,
      };
    });

    res.json(report);
  } catch {
    res.status(500).json({ error: 'Failed to generate comprehensive report.' });
  }
});

export default router;
