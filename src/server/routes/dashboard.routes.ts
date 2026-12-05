import { Router } from 'express';
import { and, eq, gte, lte, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../db/index.ts';
import {
  branches,
  companies,
  customers,
  distributorInventoryBalances,
  distributors,
  expenses,
  inventoryBalances,
  products,
  purchases,
  regions,
  salesInvoices,
  salesOrders,
  salesmen,
  stockBatches,
  warehouses,
} from '../../db/schema.ts';
import { AuthRequest, requirePermission } from '../../middleware/auth.ts';
import {
  canViewInternalCosts,
  filterCustomersForSalesman,
  HttpError,
  isBranchScopedRole,
  resolveAuthenticatedSalesman,
  sendRouteError,
  withTenantTx,
} from '../services/tenant-guard.ts';

const router = Router();

function resolveDateRange(range?: string, from?: string, to?: string) {
  const now = new Date();
  const todayStr = now.toISOString().slice(0, 10);

  if (from && to) {
    return { start: from, end: to };
  }

  switch (range) {
    case 'today':
      return { start: todayStr, end: todayStr };
    case 'yesterday': {
      const y = new Date(now);
      y.setDate(y.getDate() - 1);
      const ys = y.toISOString().slice(0, 10);
      return { start: ys, end: ys };
    }
    case 'week': {
      const w = new Date(now);
      w.setDate(w.getDate() - 7);
      return { start: w.toISOString().slice(0, 10), end: todayStr };
    }
    case 'last_month': {
      const first = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      const last = new Date(now.getFullYear(), now.getMonth(), 0);
      return { start: first.toISOString().slice(0, 10), end: last.toISOString().slice(0, 10) };
    }
    case 'year': {
      return { start: `${now.getFullYear()}-01-01`, end: todayStr };
    }
    case 'month':
    default: {
      const first = new Date(now.getFullYear(), now.getMonth(), 1);
      return { start: first.toISOString().slice(0, 10), end: todayStr };
    }
  }
}

router.get('/summary', requirePermission('dashboard', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const querySchema = z.object({
      range: z.string().optional(),
      from: z.string().optional(),
      to: z.string().optional(),
      regionId: z.string().uuid().optional(),
      distributorId: z.string().uuid().optional(),
      salesmanId: z.string().uuid().optional(),
    });
    const parsed = querySchema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid dashboard filter parameters.' });
    }

    const { range, from, to, regionId, distributorId, salesmanId } = parsed.data;
    const { start, end } = resolveDateRange(range, from, to);
    const todayStr = new Date().toISOString().slice(0, 10);
    const monthStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1).toISOString().slice(0, 10);
    const yearStart = `${new Date().getFullYear()}-01-01`;

    const isDistRole = !tenant.isSuperAdmin && tenant.roleCode === 'DISTRIBUTOR';
    const isSmRole = !tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN';
    const isCustRole = !tenant.isSuperAdmin && tenant.roleCode === 'CUSTOMER';
    const allowInternalFinancials = canViewInternalCosts(tenant);
    const branchScoped = isBranchScopedRole(tenant);

    // Fail closed for unlinked external accounts — never widen to company-wide data
    if (isDistRole && !tenant.distributorId) {
      throw new HttpError(403, 'Forbidden: No distributor account linked to your user.');
    }
    if (isCustRole && !tenant.customerId) {
      throw new HttpError(403, 'Forbidden: No customer account linked to your user.');
    }

    // Reject explicit cross-scope query parameter tampering
    if (isDistRole && distributorId && distributorId !== tenant.distributorId) {
      throw new HttpError(403, 'Forbidden: Distributor cannot query dashboard data for another distributor.');
    }
    if (isCustRole && (distributorId || salesmanId)) {
      throw new HttpError(403, 'Forbidden: Customer cannot query distributor or salesman dashboard filters.');
    }

    const summary = await withTenantTx(tenant, async (tx) => {
      const callerSm = isSmRole ? await resolveAuthenticatedSalesman(tx, tenant) : null;
      if (callerSm) {
        if (salesmanId && salesmanId !== callerSm.id) {
          throw new HttpError(403, 'Forbidden: Salesman cannot query dashboard data for another salesman.');
        }
        if (distributorId && callerSm.distributorId && distributorId !== callerSm.distributorId) {
          throw new HttpError(403, 'Forbidden: Salesman cannot query dashboard data for another distributor.');
        }
      }

      const [allDistRows, allCustRows, allSalesmanRows, prodRows] = await Promise.all([
        tx.select().from(distributors).where(eq(distributors.companyId, tenant.companyId)),
        tx.select().from(customers).where(eq(customers.companyId, tenant.companyId)),
        tx.select().from(salesmen).where(eq(salesmen.companyId, tenant.companyId)),
        tx.select().from(products).where(eq(products.companyId, tenant.companyId)),
      ]);

      let distRows = allDistRows as any[];
      let custRows = allCustRows as any[];
      let salesmanRows = allSalesmanRows as any[];

      if (isDistRole) {
        distRows = distRows.filter((d) => d.id === tenant.distributorId);
        custRows = custRows.filter((c) => c.distributorId === tenant.distributorId);
        salesmanRows = salesmanRows.filter((s) => s.distributorId === tenant.distributorId);
        if (salesmanId && !salesmanRows.some((s) => s.id === salesmanId)) {
          throw new HttpError(403, 'Forbidden: Salesman does not belong to your distributor account.');
        }
      } else if (callerSm) {
        distRows = callerSm.distributorId ? distRows.filter((d) => d.id === callerSm.distributorId) : [];
        custRows = await filterCustomersForSalesman(tx, tenant.companyId, callerSm, custRows);
        salesmanRows = salesmanRows.filter((s) => s.id === callerSm.id);
      } else if (isCustRole) {
        distRows = [];
        salesmanRows = [];
        custRows = custRows.filter((c) => c.id === tenant.customerId);
      } else if (branchScoped && tenant.branchId) {
        distRows = distRows.filter((d) => d.branchId === tenant.branchId);
        custRows = custRows.filter((c) => c.branchId === tenant.branchId);
        salesmanRows = salesmanRows.filter((s) => s.branchId === tenant.branchId);
      }

      const allowedCustIds = new Set(custRows.map((c) => c.id));

      // Invoices strictly scoped to authorized boundary
      const invConditions: any[] = [eq(salesInvoices.companyId, tenant.companyId), eq(salesInvoices.status, 'POSTED')];
      if (isDistRole) {
        invConditions.push(eq(salesInvoices.distributorId, tenant.distributorId!));
        if (salesmanId) invConditions.push(eq(salesInvoices.salesmanId, salesmanId));
      } else if (callerSm) {
        invConditions.push(eq(salesInvoices.salesmanId, callerSm.id));
        if (callerSm.branchId) invConditions.push(eq(salesInvoices.branchId, callerSm.branchId));
      } else if (isCustRole) {
        invConditions.push(eq(salesInvoices.customerId, tenant.customerId!));
      } else {
        if (distributorId) invConditions.push(eq(salesInvoices.distributorId, distributorId));
        if (salesmanId) invConditions.push(eq(salesInvoices.salesmanId, salesmanId));
        if (branchScoped && tenant.branchId) invConditions.push(eq(salesInvoices.branchId, tenant.branchId));
      }

      let regionBranchIds: string[] | null = null;
      if (regionId && allowInternalFinancials) {
        const brRows = await tx
          .select({ id: branches.id })
          .from(branches)
          .where(and(eq(branches.companyId, tenant.companyId), eq(branches.regionId, regionId)));
        regionBranchIds = brRows.map((b: any) => b.id);
      }

      let scopedInvoices = await tx.select().from(salesInvoices).where(and(...invConditions));
      if (callerSm) {
        scopedInvoices = scopedInvoices.filter((inv: any) => {
          if (callerSm.distributorId && inv.distributorId && inv.distributorId !== callerSm.distributorId) return false;
          if (inv.customerId && !allowedCustIds.has(inv.customerId)) return false;
          return true;
        });
      }
      if (regionBranchIds) {
        scopedInvoices = scopedInvoices.filter((i: any) => regionBranchIds!.includes(i.branchId));
      }

      const sumNet = (rows: any[]) => rows.reduce((s, r) => s + Number(r.netTotal), 0);
      const sumSub = (rows: any[]) => rows.reduce((s, r) => s + Number(r.subtotal), 0);
      const sumCogs = (rows: any[]) => rows.reduce((s, r) => s + Number(r.cogsTotal), 0);

      const salesToday = sumNet(scopedInvoices.filter((i: any) => i.invoiceDate === todayStr));
      const monthlySales = sumNet(scopedInvoices.filter((i: any) => i.invoiceDate >= monthStart && i.invoiceDate <= todayStr));
      const yearlySales = sumNet(scopedInvoices.filter((i: any) => i.invoiceDate >= yearStart && i.invoiceDate <= todayStr));

      const rangeInvoices = scopedInvoices.filter((i: any) => i.invoiceDate >= start && i.invoiceDate <= end);
      const totalRevenue = sumSub(rangeInvoices);

      // Internal company financials (COGS, Gross Profit, Expenses, Net Profit, Purchases, Stock Value)
      // are strictly withheld from DISTRIBUTOR, SALESMAN, and CUSTOMER roles.
      let grossProfit: number | null = null;
      let netProfit: number | null = null;
      let totalPurchases: number | null = null;
      let totalStockValue: number | null = null;
      let lowStockAlerts: Array<{
        productId: string;
        sku: string;
        name: string;
        availableQty: number;
        minStockQty: number;
      }> = [];
      let expiringProducts: Array<{
        productId: string;
        sku: string;
        name: string;
        batchNumber: string;
        expiryDate: string | null;
        availableQty: number;
      }> = [];

      const horizonDate = new Date();
      horizonDate.setDate(horizonDate.getDate() + 45);
      const horizonStr = horizonDate.toISOString().slice(0, 10);
      const prodMap = new Map<string, any>(prodRows.map((p: any) => [p.id, p]));

      if (allowInternalFinancials) {
        const totalCogs = sumCogs(rangeInvoices);
        grossProfit = totalRevenue - totalCogs;

        const expConditions: any[] = [
          eq(expenses.companyId, tenant.companyId),
          eq(expenses.status, 'APPROVED'),
          gte(expenses.expenseDate, start),
          lte(expenses.expenseDate, end),
        ];
        if (branchScoped && tenant.branchId) expConditions.push(eq(expenses.branchId, tenant.branchId));

        let expenseRows = await tx.select().from(expenses).where(and(...expConditions));
        if (regionBranchIds) {
          expenseRows = expenseRows.filter((e: any) => regionBranchIds!.includes(e.branchId));
        }
        const totalExpenses = expenseRows.reduce((s: number, e: any) => s + Number(e.amount), 0);
        netProfit = grossProfit - totalExpenses;

        const purConditions: any[] = [
          eq(purchases.companyId, tenant.companyId),
          gte(purchases.orderDate, start),
          lte(purchases.orderDate, end),
        ];
        if (branchScoped && tenant.branchId) purConditions.push(eq(purchases.branchId, tenant.branchId));
        const purchaseRows = await tx.select().from(purchases).where(and(...purConditions));
        totalPurchases = purchaseRows.reduce((s: number, p: any) => s + Number(p.netTotal), 0);

        const invBalConds: any[] = [eq(inventoryBalances.companyId, tenant.companyId)];
        if (branchScoped && tenant.branchId) {
          invBalConds.push(eq(warehouses.branchId, tenant.branchId));
        }
        const invRows = await tx
          .select({
            productId: inventoryBalances.productId,
            availableQty: inventoryBalances.availableQty,
            weightedAvgCost: inventoryBalances.weightedAvgCost,
            expiryDate: stockBatches.expiryDate,
            batchNumber: stockBatches.batchNumber,
          })
          .from(inventoryBalances)
          .innerJoin(stockBatches, eq(inventoryBalances.batchId, stockBatches.id))
          .innerJoin(warehouses, eq(inventoryBalances.warehouseId, warehouses.id))
          .where(and(...invBalConds));

        totalStockValue = invRows.reduce(
          (s: number, r: any) => s + Number(r.availableQty) * Number(r.weightedAvgCost),
          0
        );

        const qtyByProduct = new Map<string, number>();
        for (const r of invRows) {
          qtyByProduct.set(r.productId, (qtyByProduct.get(r.productId) ?? 0) + Number(r.availableQty));
        }

        lowStockAlerts = prodRows
          .filter((p: any) => (qtyByProduct.get(p.id) ?? 0) < Number(p.minStockQty))
          .map((p: any) => ({
            productId: p.id,
            sku: p.sku,
            name: p.name,
            availableQty: qtyByProduct.get(p.id) ?? 0,
            minStockQty: Number(p.minStockQty),
          }));

        expiringProducts = invRows
          .filter((r: any) => r.expiryDate && r.expiryDate <= horizonStr && Number(r.availableQty) > 0)
          .map((r: any) => ({
            productId: r.productId,
            sku: prodMap.get(r.productId)?.sku ?? '',
            name: prodMap.get(r.productId)?.name ?? '',
            batchNumber: r.batchNumber,
            expiryDate: r.expiryDate,
            availableQty: Number(r.availableQty),
          }));
      } else if (isDistRole) {
        // Distributor only sees expiring batches from its OWN distributor inventory (no company warehouse stock or WAC)
        const ownDistBalances = await tx
          .select({
            productId: distributorInventoryBalances.productId,
            batchNumber: distributorInventoryBalances.batchNumber,
            expiryDate: distributorInventoryBalances.expiryDate,
            availableQty: distributorInventoryBalances.availableQty,
          })
          .from(distributorInventoryBalances)
          .where(
            and(
              eq(distributorInventoryBalances.companyId, tenant.companyId),
              eq(distributorInventoryBalances.distributorId, tenant.distributorId!)
            )
          );

        expiringProducts = ownDistBalances
          .filter((r: any) => r.expiryDate && r.expiryDate <= horizonStr && Number(r.availableQty) > 0)
          .map((r: any) => ({
            productId: r.productId,
            sku: prodMap.get(r.productId)?.sku ?? '',
            name: prodMap.get(r.productId)?.name ?? '',
            batchNumber: r.batchNumber,
            expiryDate: r.expiryDate,
            availableQty: Number(r.availableQty),
          }));
      }

      const totalOutstanding = isDistRole
        ? distRows.reduce((s: number, d: any) => s + Number(d.currentBalance), 0)
        : isCustRole || callerSm
          ? custRows.reduce((s: number, c: any) => s + Number(c.currentBalance), 0)
          : distRows.reduce((s: number, d: any) => s + Number(d.currentBalance), 0) +
            custRows.reduce((s: number, c: any) => s + Number(c.currentBalance), 0);

      const soConds: any[] = [eq(salesOrders.companyId, tenant.companyId), eq(salesOrders.status, 'PENDING_APPROVAL')];
      if (isDistRole) {
        soConds.push(eq(salesOrders.distributorId, tenant.distributorId!));
      } else if (callerSm) {
        soConds.push(eq(salesOrders.salesmanId, callerSm.id));
        if (callerSm.branchId) soConds.push(eq(salesOrders.branchId, callerSm.branchId));
      } else if (isCustRole) {
        soConds.push(eq(salesOrders.customerId, tenant.customerId!));
      } else if (branchScoped && tenant.branchId) {
        soConds.push(eq(salesOrders.branchId, tenant.branchId));
      }
      let pendingOrderRows = await tx
        .select({ id: salesOrders.id, distributorId: salesOrders.distributorId, customerId: salesOrders.customerId })
        .from(salesOrders)
        .where(and(...soConds));
      if (callerSm) {
        pendingOrderRows = pendingOrderRows.filter((o: any) => {
          if (callerSm.distributorId && o.distributorId && o.distributorId !== callerSm.distributorId) return false;
          if (o.customerId && !allowedCustIds.has(o.customerId)) return false;
          return true;
        });
      }

      const pendingPaymentsCount = scopedInvoices.filter((i: any) => i.paymentStatus !== 'PAID').length;

      let regionSales: Array<{ region: string; total: number }> = [];
      if (allowInternalFinancials) {
        const branchList = await tx.select().from(branches).where(eq(branches.companyId, tenant.companyId));
        const regionList = await tx.select().from(regions).where(eq(regions.companyId, tenant.companyId));
        const branchToRegion = new Map<string, string | null>(branchList.map((b: any) => [b.id, b.regionId]));
        const regionNameMap = new Map<string, string>(regionList.map((r: any) => [r.id, r.name]));

        const regionSalesMap = new Map<string, number>();
        for (const inv of rangeInvoices) {
          const rId = branchToRegion.get(inv.branchId) || 'unassigned';
          const rName = regionNameMap.get(rId) || 'Head Office';
          regionSalesMap.set(rName, (regionSalesMap.get(rName) ?? 0) + Number(inv.netTotal));
        }
        regionSales = Array.from(regionSalesMap.entries()).map(([region, total]) => ({ region, total }));
      }

      const dateTrendMap = new Map<string, number>();
      for (const inv of scopedInvoices) {
        dateTrendMap.set(inv.invoiceDate, (dateTrendMap.get(inv.invoiceDate) ?? 0) + Number(inv.netTotal));
      }
      const salesTrend = Array.from(dateTrendMap.entries())
        .sort((a, b) => a[0].localeCompare(b[0]))
        .slice(-10)
        .map(([date, amount]) => ({ date, amount }));

      const kpis: Record<string, any> = {
        salesToday,
        monthlySales,
        yearlySales,
        totalRevenue,
        totalOutstanding,
        totalCustomers: custRows.length,
        activeDistributors: distRows.filter((d: any) => d.status === 'ACTIVE').length,
        totalSalesmen: salesmanRows.length,
        totalProducts: prodRows.filter((p: any) => p.status === 'ACTIVE').length,
        lowStockAlertsCount: lowStockAlerts.length,
        expiringProductsCount: expiringProducts.length,
        pendingOrdersCount: pendingOrderRows.length,
        pendingPaymentsCount,
        scope: isDistRole ? 'DISTRIBUTOR' : callerSm ? 'SALESMAN' : isCustRole ? 'CUSTOMER' : branchScoped ? 'BRANCH' : 'COMPANY',
      };

      if (allowInternalFinancials) {
        kpis.totalPurchases = totalPurchases;
        kpis.grossProfit = grossProfit;
        kpis.netProfit = netProfit;
        kpis.totalStockValue = totalStockValue;
        kpis.totalProducts = prodRows.length;
      }

      return {
        kpis,
        alerts: { lowStockAlerts, expiringProducts },
        salesTrend,
        regionSales,
        yearlySales,
      };
    });

    const companySales: { companyName: string; total: number }[] = [];
    if (tenant.isSuperAdmin) {
      const compRows = await db.select().from(companies);
      for (const c of compRows) {
        const compTotal = await withTenantTx({ companyId: c.id }, async (tx) => {
          const [row] = await tx
            .select({ total: sql<string>`COALESCE(SUM(${salesInvoices.netTotal}), 0)` })
            .from(salesInvoices)
            .where(and(eq(salesInvoices.companyId, c.id), eq(salesInvoices.status, 'POSTED')));
          return Number(row?.total ?? 0);
        });
        companySales.push({ companyName: c.name, total: compTotal });
      }
    } else if (allowInternalFinancials) {
      companySales.push({ companyName: tenant.companyName, total: summary.yearlySales });
    }

    res.json({
      period: { start, end },
      kpis: summary.kpis,
      alerts: summary.alerts,
      charts: {
        salesTrend: summary.salesTrend,
        regionSales: summary.regionSales,
        companySales,
      },
    });
  } catch (error) {
    sendRouteError(res, error, 'Failed to load executive dashboard summary.', 500);
  }
});

export default router;
