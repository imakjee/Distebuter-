import { Router } from 'express';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../db/index.ts';
import {
  branches,
  companies,
  customers,
  distributorGoodsReceipts,
  distributorGrnItems,
  distributorInventoryBalances,
  distributorStockMovements,
  distributors,
  employees,
  productBrands,
  products,
  productUnits,
  salesChannelTargets,
  salesInvoiceItems,
  salesInvoices,
  salesmen,
  salesOrders,
  secondaryInvoiceItems,
  secondaryInvoices,
  secondaryLedgerEntries,
  secondaryOrderItems,
  secondaryOrders,
  secondaryReceipts,
  secondaryReturnItems,
  secondaryReturns,
  stockBatches,
  territories,
  tertiarySalesItems,
  tertiarySalesReports,
  userRoles,
} from '../../db/schema.ts';
import { AuthRequest, requirePermission, writeAuditLog } from '../../middleware/auth.ts';
import { round2 } from '../../lib/pk-validators.ts';
import { convertToBaseUnits } from '../services/inventory.service.ts';
import {
  appendRetailerSecondaryLedger,
  deductDistributorStockFEFO,
  recordDistributorStockIn,
} from '../services/sales-channels.service.ts';
import {
  assertBranchAccess,
  assertCompanyRecord,
  assertCustomerAccess,
  assertDistributorAccess,
  assertSalesmanCustomerAccess,
  assertSalesmanDistributorAccess,
  filterCustomersForSalesman,
  HttpError,
  isBranchScopedRole,
  resolveAuthenticatedSalesman,
  sanitizeInvoiceForTenant,
  sanitizeProductForTenant,
  sendRouteError,
  withTenantTx,
} from '../services/tenant-guard.ts';

const router = Router();

function getDefaultPeriodDates(periodMonth?: string, from?: string, to?: string) {
  const now = new Date();
  const curMonth = periodMonth && /^\d{4}-\d{2}$/.test(periodMonth)
    ? periodMonth
    : now.toISOString().slice(0, 7);
  const [yr, mo] = curMonth.split('-').map(Number);
  const start = from && /^\d{4}-\d{2}-\d{2}$/.test(from) ? from : `${curMonth}-01`;
  const lastDay = new Date(yr, mo, 0).getDate();
  const end = to && /^\d{4}-\d{2}-\d{2}$/.test(to) ? to : `${curMonth}-${String(lastDay).padStart(2, '0')}`;

  // Previous month window for growth calculation
  const prevDate = new Date(yr, mo - 2, 1);
  const prevMonth = `${prevDate.getFullYear()}-${String(prevDate.getMonth() + 1).padStart(2, '0')}`;
  const prevLastDay = new Date(prevDate.getFullYear(), prevDate.getMonth() + 1, 0).getDate();
  const prevStart = `${prevMonth}-01`;
  const prevEnd = `${prevMonth}-${String(prevLastDay).padStart(2, '0')}`;

  return { curMonth, start, end, prevMonth, prevStart, prevEnd };
}

// ============================================================================
// 1. PRIMARY SALES (COMPANY -> DISTRIBUTOR) & DISTRIBUTOR STOCK RECEIVING
// ============================================================================

router.get('/channels/primary/overview', requirePermission('sales_channels', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const cid = tenant.companyId;
    const from = typeof req.query.from === 'string' ? req.query.from : undefined;
    const to = typeof req.query.to === 'string' ? req.query.to : undefined;
    const distributorIdFilter = typeof req.query.distributorId === 'string' && req.query.distributorId ? req.query.distributorId : undefined;
    const territoryIdFilter = typeof req.query.territoryId === 'string' && req.query.territoryId ? req.query.territoryId : undefined;
    const periodMonth = typeof req.query.periodMonth === 'string' ? req.query.periodMonth : new Date().toISOString().slice(0, 7);

    const branchScoped = isBranchScopedRole(tenant);
    const distScoped = !tenant.isSuperAdmin && tenant.roleCode === 'DISTRIBUTOR';
    const smScoped = !tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN';
    const hideCostFields = !tenant.isSuperAdmin && ['DISTRIBUTOR', 'SALESMAN', 'CUSTOMER'].includes(tenant.roleCode);
    if (!tenant.isSuperAdmin && tenant.roleCode === 'CUSTOMER') {
      return res.status(403).json({ error: 'Forbidden: Customer role cannot access company primary sales overview.' });
    }
    if (distScoped && !tenant.distributorId) {
      return res.status(403).json({ error: 'Forbidden: No distributor account linked to your user.' });
    }
    if (distScoped && distributorIdFilter && distributorIdFilter !== tenant.distributorId) {
      return res.status(403).json({ error: 'Forbidden: Cannot view another distributor primary ledger.' });
    }

    const data = await withTenantTx(tenant, async (tx) => {
      const callerSm = smScoped ? await resolveAuthenticatedSalesman(tx, tenant) : null;
      if (callerSm?.distributorId && distributorIdFilter && distributorIdFilter !== callerSm.distributorId) {
        throw new HttpError(403, 'Forbidden: Salesman cannot view another distributor primary ledger.');
      }

      const [allDists, allOrders, allInvoices, allGrns, allDistInv, allTargets, allProds, allTerritories] = await Promise.all([
        tx.select().from(distributors).where(eq(distributors.companyId, cid)),
        tx.select().from(salesOrders).where(eq(salesOrders.companyId, cid)).orderBy(desc(salesOrders.createdAt)),
        tx.select().from(salesInvoices).where(eq(salesInvoices.companyId, cid)).orderBy(desc(salesInvoices.createdAt)),
        tx.select().from(distributorGoodsReceipts).where(eq(distributorGoodsReceipts.companyId, cid)).orderBy(desc(distributorGoodsReceipts.createdAt)),
        tx.select().from(distributorInventoryBalances).where(eq(distributorInventoryBalances.companyId, cid)),
        tx.select().from(salesChannelTargets).where(and(eq(salesChannelTargets.companyId, cid), eq(salesChannelTargets.channel, 'PRIMARY'))),
        tx.select().from(products).where(eq(products.companyId, cid)),
        tx.select().from(territories).where(eq(territories.companyId, cid)),
      ]);

      let scopedDists = allDists;
      if (branchScoped && tenant.branchId) scopedDists = scopedDists.filter((d: any) => d.branchId === tenant.branchId);
      if (distScoped && tenant.distributorId) scopedDists = scopedDists.filter((d: any) => d.id === tenant.distributorId);
      if (callerSm?.distributorId) scopedDists = scopedDists.filter((d: any) => d.id === callerSm.distributorId);
      if (distributorIdFilter) scopedDists = scopedDists.filter((d: any) => d.id === distributorIdFilter);
      if (territoryIdFilter) scopedDists = scopedDists.filter((d: any) => d.territoryId === territoryIdFilter);

      const allowedDistIds = new Set<string>(scopedDists.map((d: any) => String(d.id)));
      const distMap = new Map<string, any>(allDists.map((d: any) => [d.id, d]));
      const prodMap = new Map<string, any>(allProds.map((p: any) => [p.id, p]));
      const terMap = new Map<string, any>(allTerritories.map((t: any) => [t.id, t]));

      // Strictly Primary Sales = Company -> Distributor (distributorId IS NOT NULL)
      const primaryOrders = allOrders.filter((o: any) => {
        if (!o.distributorId || !allowedDistIds.has(o.distributorId)) return false;
        if (from && o.orderDate < from) return false;
        if (to && o.orderDate > to) return false;
        return true;
      });

      const primaryInvoices = allInvoices.filter((inv: any) => {
        if (!inv.distributorId || !allowedDistIds.has(inv.distributorId) || inv.status !== 'POSTED') return false;
        if (from && inv.invoiceDate < from) return false;
        if (to && inv.invoiceDate > to) return false;
        return true;
      });

      const receivedInvoiceIds = new Set(allGrns.map((g: any) => g.salesInvoiceId));
      const pendingReceipts = allInvoices
        .filter((inv: any) => inv.distributorId && allowedDistIds.has(inv.distributorId) && inv.status === 'POSTED' && !receivedInvoiceIds.has(inv.id))
        .map((inv: any) =>
          sanitizeInvoiceForTenant(tenant, {
            ...inv,
            distributorName: distMap.get(inv.distributorId)?.businessName || 'Distributor',
          })
        );

      const scopedGrns = allGrns
        .filter((g: any) => allowedDistIds.has(g.distributorId))
        .map((g: any) => ({
          ...g,
          distributorName: distMap.get(g.distributorId)?.businessName || 'Distributor',
        }));

      const distributorOwnedStock = allDistInv
        .filter((s: any) => allowedDistIds.has(s.distributorId))
        .map((s: any) => {
          const p = prodMap.get(s.productId);
          if (hideCostFields) {
            const { weightedAvgCost: _omitted, ...safeStock } = s;
            return {
              ...safeStock,
              distributorName: distMap.get(s.distributorId)?.businessName || 'Distributor',
              sku: p?.sku || '',
              productName: p?.name || '',
            };
          }
          return {
            ...s,
            distributorName: distMap.get(s.distributorId)?.businessName || 'Distributor',
            sku: p?.sku || '',
            productName: p?.name || '',
            stockValue: round2(Number(s.availableQty) * Number(s.weightedAvgCost)),
          };
        });

      const monthTargets = allTargets.filter((t: any) => {
        if (t.periodMonth !== periodMonth) return false;
        if (t.distributorId && !allowedDistIds.has(t.distributorId)) return false;
        return true;
      });

      const totalPrimarySales = round2(primaryInvoices.reduce((s: number, i: any) => s + Number(i.netTotal), 0));
      const totalPrimaryTarget = round2(monthTargets.reduce((s: number, t: any) => s + Number(t.targetAmount), 0));
      const totalOutstanding = round2(scopedDists.reduce((s: number, d: any) => s + Number(d.currentBalance), 0));
      const totalDistOwnedStockQty = Number(distributorOwnedStock.reduce((s: number, s2: any) => s + Number(s2.availableQty), 0).toFixed(3));
      const totalDistOwnedStockValue = hideCostFields
        ? 0
        : round2(distributorOwnedStock.reduce((s: number, s2: any) => s + Number(s2.stockValue || 0), 0));

      return {
        kpis: {
          totalPrimarySales,
          invoiceCount: primaryInvoices.length,
          orderCount: primaryOrders.length,
          pendingReceiptCount: pendingReceipts.length,
          totalDistributorOutstanding: totalOutstanding,
          totalDistOwnedStockQty,
          totalDistOwnedStockValue,
          primaryTargetAmount: totalPrimaryTarget,
          primaryAchievementPct: totalPrimaryTarget > 0 ? round2((totalPrimarySales / totalPrimaryTarget) * 100) : 0,
        },
        orders: primaryOrders.map((o: any) => ({ ...o, distributorName: distMap.get(o.distributorId)?.businessName || '' })),
        invoices: primaryInvoices.map((i: any) =>
          sanitizeInvoiceForTenant(tenant, {
            ...i,
            distributorName: distMap.get(i.distributorId)?.businessName || '',
            isReceivedByDistributor: receivedInvoiceIds.has(i.id),
          })
        ),
        pendingReceipts,
        goodsReceipts: scopedGrns,
        distributorInventory: distributorOwnedStock,
        distributorOutstanding: scopedDists.map((d: any) => ({
          ...d,
          territoryName: d.territoryId ? terMap.get(d.territoryId)?.name || '' : '',
          utilizationPct: Number(d.creditLimit) > 0 ? round2((Number(d.currentBalance) / Number(d.creditLimit)) * 100) : 0,
        })),
        targets: monthTargets,
      };
    });

    res.json(data);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load Primary Sales overview.');
  }
});

// Receive Company Sales Invoice into Distributor's OWN Stock Ledger (Duplicate-Protected)
router.post('/channels/primary/receive-stock', requirePermission('sales_channels', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      salesInvoiceId: z.string().uuid(),
      receivedDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      notes: z.string().optional(),
      idempotencyKey: z.string().min(6).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const result = await withTenantTx(tenant, async (tx) => {
      if (d.idempotencyKey) {
        const [existingIdem] = await tx
          .select()
          .from(distributorGoodsReceipts)
          .where(and(eq(distributorGoodsReceipts.companyId, tenant.companyId), eq(distributorGoodsReceipts.idempotencyKey, d.idempotencyKey)));
        if (existingIdem) {
          return { deduplicated: true, receipt: existingIdem };
        }
      }

      const [inv] = await tx
        .select()
        .from(salesInvoices)
        .where(and(eq(salesInvoices.id, d.salesInvoiceId), eq(salesInvoices.companyId, tenant.companyId)))
        .for('update');
      if (!inv) throw new HttpError(404, 'Company sales invoice not found.');
      if (!inv.distributorId) {
        throw new HttpError(400, 'Only Primary (Company-to-Distributor) invoices can be received into distributor inventory.');
      }
      if (inv.status !== 'POSTED') {
        throw new HttpError(400, `Invoice status '${inv.status}' cannot be received.`);
      }

      if (!tenant.isSuperAdmin && tenant.roleCode === 'CUSTOMER') {
        throw new HttpError(403, 'Forbidden: Customer role cannot receive primary distributor stock.');
      }
      assertBranchAccess(tenant, inv.branchId, 'primary stock receipt');
      assertDistributorAccess(tenant, inv.distributorId);
      if (!tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN') {
        const callerSm = await resolveAuthenticatedSalesman(tx, tenant);
        assertSalesmanDistributorAccess(callerSm, inv.distributorId, 'primary stock receipt');
      }

      const [alreadyReceived] = await tx
        .select()
        .from(distributorGoodsReceipts)
        .where(and(eq(distributorGoodsReceipts.companyId, tenant.companyId), eq(distributorGoodsReceipts.salesInvoiceId, inv.id)));
      if (alreadyReceived) {
        throw new HttpError(409, `Duplicate receiving blocked: Invoice ${inv.invoiceNumber} was already received (${alreadyReceived.grnNumber}).`);
      }

      const invItems = await tx.select().from(salesInvoiceItems).where(eq(salesInvoiceItems.salesInvoiceId, inv.id));
      if (invItems.length === 0) throw new HttpError(400, 'Invoice has no line items.');

      const batchIds: string[] = Array.from(new Set<string>(invItems.map((i: any) => String(i.batchId))));
      const batchRows = await tx
        .select()
        .from(stockBatches)
        .where(and(eq(stockBatches.companyId, tenant.companyId), inArray(stockBatches.id, batchIds)));
      const batchMap = new Map<string, any>(batchRows.map((b: any) => [b.id, b]));

      const grnNumber = `DGRN-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`;
      const [grn] = await tx
        .insert(distributorGoodsReceipts)
        .values({
          companyId: tenant.companyId,
          branchId: inv.branchId,
          distributorId: inv.distributorId,
          salesInvoiceId: inv.id,
          grnNumber,
          receivedDate: d.receivedDate,
          notes: d.notes ?? null,
          idempotencyKey: d.idempotencyKey ?? null,
          receivedBy: tenant.userId,
        })
        .returning();

      for (const item of invItems) {
        const batch = batchMap.get(item.batchId);
        const batchNumber = batch?.batchNumber || `BATCH-${inv.invoiceNumber}`;
        const expiryDate = batch?.expiryDate ?? null;
        const paidQty = Number(item.baseQty || 0);
        const freeQty = Number(item.freeBaseQty || 0);
        const totalReceived = Number((paidQty + freeQty).toFixed(3));
        if (totalReceived <= 0) continue;

        const effectiveUnitCost = totalReceived > 0 ? Number(item.lineTotal) / totalReceived : 0;

        await tx.insert(distributorGrnItems).values({
          distributorGrnId: grn.id,
          productId: item.productId,
          batchNumber,
          expiryDate,
          receivedBaseQty: paidQty.toFixed(3),
          freeBaseQty: freeQty.toFixed(3),
          unitCostBase: effectiveUnitCost.toFixed(4),
        });

        await recordDistributorStockIn(tx, {
          companyId: tenant.companyId,
          distributorId: inv.distributorId,
          productId: item.productId,
          batchNumber,
          expiryDate,
          qtyBaseUnits: totalReceived,
          unitCostBase: effectiveUnitCost,
          movementType: 'PRIMARY_RECEIPT_IN',
          bucket: 'AVAILABLE',
          referenceType: 'DISTRIBUTOR_GRN',
          referenceId: grn.id,
          notes: `Received from Company Invoice ${inv.invoiceNumber}`,
          createdBy: tenant.userId,
        });
      }

      return { deduplicated: false, receipt: grn };
    });

    if (!result.deduplicated) {
      await writeAuditLog({
        tenant,
        entityType: 'DISTRIBUTOR_GRN',
        entityId: result.receipt.id,
        action: 'RECEIVE_PRIMARY_STOCK',
        newValues: result.receipt,
      });
    }

    res.status(result.deduplicated ? 200 : 201).json(result.receipt);
  } catch (error) {
    sendRouteError(res, error, 'Failed to receive primary stock into distributor inventory.');
  }
});

// ============================================================================
// 2. SECONDARY SALES (DISTRIBUTOR -> RETAILER) - SEPARATE LEDGER & INVENTORY
// ============================================================================

router.get('/channels/secondary/overview', requirePermission('sales_channels', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const cid = tenant.companyId;
    const from = typeof req.query.from === 'string' ? req.query.from : undefined;
    const to = typeof req.query.to === 'string' ? req.query.to : undefined;
    const distributorIdFilter = typeof req.query.distributorId === 'string' && req.query.distributorId ? req.query.distributorId : undefined;
    const customerIdFilter = typeof req.query.customerId === 'string' && req.query.customerId ? req.query.customerId : undefined;
    const salesmanIdFilter = typeof req.query.salesmanId === 'string' && req.query.salesmanId ? req.query.salesmanId : undefined;
    const territoryIdFilter = typeof req.query.territoryId === 'string' && req.query.territoryId ? req.query.territoryId : undefined;

    const branchScoped = isBranchScopedRole(tenant);
    const distScoped = !tenant.isSuperAdmin && tenant.roleCode === 'DISTRIBUTOR';
    const custScoped = !tenant.isSuperAdmin && tenant.roleCode === 'CUSTOMER';
    const smScoped = !tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN';
    const hideCostFields = !tenant.isSuperAdmin && ['DISTRIBUTOR', 'SALESMAN', 'CUSTOMER'].includes(tenant.roleCode);
    if (distScoped && !tenant.distributorId) {
      return res.status(403).json({ error: 'Forbidden: No distributor account linked to your user.' });
    }
    if (distScoped && distributorIdFilter && distributorIdFilter !== tenant.distributorId) {
      return res.status(403).json({ error: 'Forbidden: Cannot view another distributor secondary sales.' });
    }
    if (custScoped && !tenant.customerId) {
      return res.status(403).json({ error: 'Forbidden: No customer account linked to your user.' });
    }
    if (custScoped && customerIdFilter && customerIdFilter !== tenant.customerId) {
      return res.status(403).json({ error: 'Forbidden: Cannot view another customer secondary sales.' });
    }

    const data = await withTenantTx(tenant, async (tx) => {
      const callerSm = smScoped ? await resolveAuthenticatedSalesman(tx, tenant) : null;
      if (callerSm?.distributorId && distributorIdFilter && distributorIdFilter !== callerSm.distributorId) {
        throw new HttpError(403, 'Forbidden: Salesman cannot view another distributor secondary sales.');
      }

      const [
        allOrders,
        allInvoices,
        allInvItems,
        allReturns,
        allReceipts,
        allLedger,
        allDistStock,
        allDists,
        allCusts,
        allSalesmen,
        allEmps,
        allProds,
        allBrands,
        allTerritories,
      ] = await Promise.all([
        tx.select().from(secondaryOrders).where(eq(secondaryOrders.companyId, cid)).orderBy(desc(secondaryOrders.createdAt)),
        tx.select().from(secondaryInvoices).where(eq(secondaryInvoices.companyId, cid)).orderBy(desc(secondaryInvoices.createdAt)),
        tx
          .select({
            id: secondaryInvoiceItems.id,
            secondaryInvoiceId: secondaryInvoiceItems.secondaryInvoiceId,
            productId: secondaryInvoiceItems.productId,
            batchNumber: secondaryInvoiceItems.batchNumber,
            baseQty: secondaryInvoiceItems.baseQty,
            freeBaseQty: secondaryInvoiceItems.freeBaseQty,
            unitPrice: secondaryInvoiceItems.unitPrice,
            costPrice: secondaryInvoiceItems.costPrice,
            taxAmount: secondaryInvoiceItems.taxAmount,
            lineTotal: secondaryInvoiceItems.lineTotal,
          })
          .from(secondaryInvoiceItems)
          .innerJoin(secondaryInvoices, eq(secondaryInvoiceItems.secondaryInvoiceId, secondaryInvoices.id))
          .where(eq(secondaryInvoices.companyId, cid)),
        tx.select().from(secondaryReturns).where(eq(secondaryReturns.companyId, cid)).orderBy(desc(secondaryReturns.createdAt)),
        tx.select().from(secondaryReceipts).where(eq(secondaryReceipts.companyId, cid)).orderBy(desc(secondaryReceipts.createdAt)),
        tx.select().from(secondaryLedgerEntries).where(eq(secondaryLedgerEntries.companyId, cid)).orderBy(desc(secondaryLedgerEntries.createdAt)),
        tx.select().from(distributorInventoryBalances).where(eq(distributorInventoryBalances.companyId, cid)),
        tx.select().from(distributors).where(eq(distributors.companyId, cid)),
        tx.select().from(customers).where(eq(customers.companyId, cid)),
        tx.select().from(salesmen).where(eq(salesmen.companyId, cid)),
        tx.select().from(employees).where(eq(employees.companyId, cid)),
        tx.select().from(products).where(eq(products.companyId, cid)),
        tx.select().from(productBrands).where(eq(productBrands.companyId, cid)),
        tx.select().from(territories).where(eq(territories.companyId, cid)),
      ]);

      const permittedSmCustIds = callerSm
        ? new Set((await filterCustomersForSalesman(tx, cid, callerSm, allCusts)).map((c: any) => c.id))
        : null;
      if (callerSm && customerIdFilter && !permittedSmCustIds!.has(customerIdFilter)) {
        throw new HttpError(403, 'Forbidden: Salesman cannot view records for a customer outside their distributor/route.');
      }

      const distMap = new Map<string, any>(allDists.map((d: any) => [d.id, d]));
      const custMap = new Map<string, any>(allCusts.map((c: any) => [c.id, c]));
      const empMap = new Map<string, any>(allEmps.map((e: any) => [e.id, e]));
      const smMap = new Map<string, any>(
        allSalesmen.map((s: any) => [s.id, { ...s, fullName: empMap.get(s.employeeId)?.fullName || s.salesmanCode }])
      );
      const prodMap = new Map<string, any>(allProds.map((p: any) => [p.id, p]));
      const brandMap = new Map<string, any>(allBrands.map((b: any) => [b.id, b]));
      const terMap = new Map<string, any>(allTerritories.map((t: any) => [t.id, t]));

      const filterCommon = (row: any, dateField: string) => {
        if (branchScoped && tenant.branchId && row.branchId !== tenant.branchId) return false;
        if (distScoped && tenant.distributorId && row.distributorId !== tenant.distributorId) return false;
        if (custScoped && tenant.customerId && row.customerId !== tenant.customerId) return false;
        if (callerSm) {
          if (callerSm.distributorId && row.distributorId !== callerSm.distributorId) return false;
          if (row.customerId && !permittedSmCustIds!.has(row.customerId)) return false;
        }
        if (distributorIdFilter && row.distributorId !== distributorIdFilter) return false;
        if (customerIdFilter && row.customerId !== customerIdFilter) return false;
        if (salesmanIdFilter && row.salesmanId !== salesmanIdFilter) return false;
        if (territoryIdFilter && row.territoryId !== territoryIdFilter) return false;
        const dt = row[dateField];
        if (from && dt < from) return false;
        if (to && dt > to) return false;
        return true;
      };

      const orders = allOrders.filter((o: any) => filterCommon(o, 'orderDate'));
      const invoices = allInvoices.filter((i: any) => filterCommon(i, 'invoiceDate'));
      const returnsList = allReturns.filter((r: any) => filterCommon(r, 'returnDate'));
      const receiptsList = allReceipts.filter((r: any) => filterCommon(r, 'receiptDate'));

      const invIds = new Set(invoices.map((i: any) => i.id));
      const scopedInvItems = allInvItems.filter((it: any) => invIds.has(it.secondaryInvoiceId));

      // Salesman-wise Secondary Sales
      const bySalesman = new Map<string, any>();
      for (const inv of invoices) {
        const key = inv.salesmanId || 'DIRECT';
        const sm = inv.salesmanId ? smMap.get(inv.salesmanId) : null;
        const entry = bySalesman.get(key) || {
          salesmanId: inv.salesmanId,
          salesmanCode: sm?.salesmanCode || 'DIRECT',
          salesmanName: sm?.fullName || 'Distributor Direct',
          invoiceCount: 0,
          grossSales: 0,
          returnsAmount: 0,
          netSales: 0,
        };
        entry.invoiceCount += 1;
        entry.grossSales = round2(entry.grossSales + Number(inv.netTotal));
        entry.netSales = round2(entry.grossSales - entry.returnsAmount);
        bySalesman.set(key, entry);
      }
      for (const ret of returnsList.filter((r: any) => r.status === 'APPROVED')) {
        const key = ret.salesmanId || 'DIRECT';
        const sm = ret.salesmanId ? smMap.get(ret.salesmanId) : null;
        const entry = bySalesman.get(key) || {
          salesmanId: ret.salesmanId,
          salesmanCode: sm?.salesmanCode || 'DIRECT',
          salesmanName: sm?.fullName || 'Distributor Direct',
          invoiceCount: 0,
          grossSales: 0,
          returnsAmount: 0,
          netSales: 0,
        };
        entry.returnsAmount = round2(entry.returnsAmount + Number(ret.totalAmount));
        entry.netSales = round2(entry.grossSales - entry.returnsAmount);
        bySalesman.set(key, entry);
      }

      // Product-wise Secondary Sales
      const byProduct = new Map<string, any>();
      for (const item of scopedInvItems) {
        const p = prodMap.get(item.productId);
        const brand = p?.brandId ? brandMap.get(p.brandId) : null;
        const entry = byProduct.get(item.productId) || {
          productId: item.productId,
          sku: p?.sku || '',
          productName: p?.name || '',
          brandName: brand?.name || 'General',
          paidQty: 0,
          freeQty: 0,
          netSales: 0,
        };
        entry.paidQty = Number((entry.paidQty + Number(item.baseQty)).toFixed(3));
        entry.freeQty = Number((entry.freeQty + Number(item.freeBaseQty || 0)).toFixed(3));
        entry.netSales = round2(entry.netSales + Number(item.lineTotal));
        byProduct.set(item.productId, entry);
      }

      // Retailer Secondary Outstanding (strictly separate from Company AR currentBalance)
      const scopedRetailers = allCusts
        .filter((c: any) => {
          if (branchScoped && tenant.branchId && c.branchId !== tenant.branchId) return false;
          if (distScoped && tenant.distributorId && c.distributorId !== tenant.distributorId) return false;
          if (custScoped && tenant.customerId && c.id !== tenant.customerId) return false;
          if (callerSm && !permittedSmCustIds!.has(c.id)) return false;
          if (distributorIdFilter && c.distributorId !== distributorIdFilter) return false;
          if (customerIdFilter && c.id !== customerIdFilter) return false;
          if (territoryIdFilter && c.territoryId !== territoryIdFilter) return false;
          return true;
        })
        .map((c: any) => ({
          id: c.id,
          code: c.code,
          shopName: c.shopName,
          city: c.city,
          distributorId: c.distributorId,
          distributorName: c.distributorId ? distMap.get(c.distributorId)?.businessName || 'Unassigned' : 'Unassigned',
          territoryName: c.territoryId ? terMap.get(c.territoryId)?.name || '' : '',
          secondaryBalance: Number(c.secondaryBalance || 0),
          companyDirectBalance: Number(c.currentBalance || 0),
        }));

      const scopedLedger = allLedger
        .filter((l: any) => {
          if (distScoped && tenant.distributorId && l.distributorId !== tenant.distributorId) return false;
          if (custScoped && tenant.customerId && l.customerId !== tenant.customerId) return false;
          if (callerSm) {
            if (callerSm.distributorId && l.distributorId !== callerSm.distributorId) return false;
            if (l.customerId && !permittedSmCustIds!.has(l.customerId)) return false;
          }
          if (distributorIdFilter && l.distributorId !== distributorIdFilter) return false;
          if (customerIdFilter && l.customerId !== customerIdFilter) return false;
          return true;
        })
        .slice(0, 100)
        .map((l: any) => ({
          ...l,
          distributorName: distMap.get(l.distributorId)?.businessName || '',
          shopName: custMap.get(l.customerId)?.shopName || '',
        }));

      const scopedStock = custScoped
        ? []
        : allDistStock
            .filter((s: any) => {
              if (branchScoped && tenant.branchId && distMap.get(s.distributorId)?.branchId !== tenant.branchId) return false;
              if (distScoped && tenant.distributorId && s.distributorId !== tenant.distributorId) return false;
              if (callerSm?.distributorId && s.distributorId !== callerSm.distributorId) return false;
              if (distributorIdFilter && s.distributorId !== distributorIdFilter) return false;
              return true;
            })
            .map((s: any) => {
              const p = prodMap.get(s.productId);
              if (hideCostFields) {
                const { weightedAvgCost: _omitted, ...safeStock } = s;
                return {
                  ...safeStock,
                  distributorName: distMap.get(s.distributorId)?.businessName || '',
                  sku: p?.sku || '',
                  productName: p?.name || '',
                };
              }
              return {
                ...s,
                distributorName: distMap.get(s.distributorId)?.businessName || '',
                sku: p?.sku || '',
                productName: p?.name || '',
              };
            });

      const grossSecondarySales = round2(invoices.reduce((s: number, i: any) => s + Number(i.netTotal), 0));
      const approvedReturnsTotal = round2(
        returnsList.filter((r: any) => r.status === 'APPROVED').reduce((s: number, r: any) => s + Number(r.totalAmount), 0)
      );
      const totalSecondaryOutstanding = round2(
        scopedRetailers.reduce((s: number, r: any) => s + Number(r.secondaryBalance), 0)
      );

      return {
        kpis: {
          grossSecondarySales,
          approvedReturnsTotal,
          netSecondarySales: round2(grossSecondarySales - approvedReturnsTotal),
          orderCount: orders.length,
          invoiceCount: invoices.length,
          returnCount: returnsList.length,
          totalRetailerSecondaryOutstanding: totalSecondaryOutstanding,
        },
        orders: orders.map((o: any) => ({
          ...o,
          distributorName: distMap.get(o.distributorId)?.businessName || '',
          shopName: custMap.get(o.customerId)?.shopName || '',
          salesmanName: o.salesmanId ? smMap.get(o.salesmanId)?.fullName || '' : 'Direct',
        })),
        invoices: invoices.map((i: any) =>
          sanitizeInvoiceForTenant(tenant, {
            ...i,
            distributorName: distMap.get(i.distributorId)?.businessName || '',
            shopName: custMap.get(i.customerId)?.shopName || '',
            salesmanName: i.salesmanId ? smMap.get(i.salesmanId)?.fullName || '' : 'Direct',
          })
        ),
        returns: returnsList.map((r: any) => ({
          ...r,
          distributorName: distMap.get(r.distributorId)?.businessName || '',
          shopName: custMap.get(r.customerId)?.shopName || '',
        })),
        receipts: receiptsList.map((r: any) => ({
          ...r,
          distributorName: distMap.get(r.distributorId)?.businessName || '',
          shopName: custMap.get(r.customerId)?.shopName || '',
        })),
        retailerOutstanding: scopedRetailers,
        ledgerEntries: scopedLedger,
        distributorStock: scopedStock,
        salesmanBreakdown: Array.from(bySalesman.values()).sort((a, b) => b.netSales - a.netSales),
        productBreakdown: Array.from(byProduct.values()).sort((a, b) => b.netSales - a.netSales),
      };
    });

    res.json(data);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load Secondary Sales overview.');
  }
});

// Retailer Order Booking (Distributor -> Retailer)
router.post('/channels/secondary/orders', requirePermission('sales_channels', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      distributorId: z.string().uuid(),
      customerId: z.string().uuid(),
      salesmanId: z.string().uuid().optional().nullable(),
      orderSource: z.enum(['ERP', 'DISTRIBUTOR_PORTAL', 'ANDROID_APP']).default('ERP'),
      saleType: z.enum(['CASH', 'CREDIT']).default('CREDIT'),
      orderDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      notes: z.string().optional(),
      idempotencyKey: z.string().min(6).optional(),
      items: z
        .array(
          z.object({
            productId: z.string().uuid(),
            unitId: z.string().uuid().optional(),
            qty: z.coerce.number().positive(),
            unitPrice: z.coerce.number().positive(),
            discountAmount: z.coerce.number().min(0).default(0),
            freeQty: z.coerce.number().min(0).default(0),
            gstRate: z.coerce.number().min(0).max(100).default(18),
          })
        )
        .min(1),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    assertDistributorAccess(tenant, d.distributorId);
    assertCustomerAccess(tenant, d.customerId, 'secondary order');

    const result = await withTenantTx(tenant, async (tx) => {
      if (d.idempotencyKey) {
        const [existingIdem] = await tx
          .select()
          .from(secondaryOrders)
          .where(and(eq(secondaryOrders.companyId, tenant.companyId), eq(secondaryOrders.idempotencyKey, d.idempotencyKey)));
        if (existingIdem) return { deduplicated: true, order: existingIdem };
      }

      const dist = await assertCompanyRecord<any>(tx, distributors, d.distributorId, tenant.companyId, 'Distributor');
      assertBranchAccess(tenant, dist.branchId, 'secondary order');

      const cust = await assertCompanyRecord<any>(tx, customers, d.customerId, tenant.companyId, 'Retailer');
      if (cust.distributorId && cust.distributorId !== dist.id) {
        throw new HttpError(400, `Retailer '${cust.shopName}' is assigned to a different distributor.`);
      }
      let effectiveSalesmanId = d.salesmanId ?? null;
      if (!tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN') {
        const callerSm = await resolveAuthenticatedSalesman(tx, tenant);
        assertSalesmanDistributorAccess(callerSm, dist.id, 'secondary order');
        await assertSalesmanCustomerAccess(tx, tenant, callerSm, cust, 'secondary order retailer');
        if (d.salesmanId && d.salesmanId !== callerSm.id) {
          throw new HttpError(403, 'Forbidden: Salesman cannot book secondary orders under another salesman ID.');
        }
        effectiveSalesmanId = callerSm.id;
      } else if (d.salesmanId) {
        await assertCompanyRecord(tx, salesmen, d.salesmanId, tenant.companyId, 'Salesman');
      }

      let subtotal = 0;
      let discountTotal = 0;
      let taxTotal = 0;
      const prepared: any[] = [];

      for (const item of d.items) {
        const prod = await assertCompanyRecord<any>(tx, products, item.productId, tenant.companyId, 'Product');
        if (prod.status !== 'ACTIVE') throw new HttpError(400, `Product ${prod.sku} is inactive.`);
        const unitId = item.unitId || prod.baseUnitId;
        const baseQty = await convertToBaseUnits(tx, tenant.companyId, prod.id, unitId, item.qty);
        const freeBaseQty = item.freeQty > 0 ? await convertToBaseUnits(tx, tenant.companyId, prod.id, unitId, item.freeQty) : 0;

        const lineGross = round2(item.qty * item.unitPrice);
        if (item.discountAmount > lineGross) throw new HttpError(400, `Discount exceeds gross amount for ${prod.sku}.`);
        const lineNet = round2(lineGross - item.discountAmount);
        const lineTax = round2((lineNet * item.gstRate) / 100);
        const lineTotal = round2(lineNet + lineTax);

        subtotal = round2(subtotal + lineGross);
        discountTotal = round2(discountTotal + item.discountAmount);
        taxTotal = round2(taxTotal + lineTax);

        prepared.push({
          productId: prod.id,
          unitId,
          qty: item.qty,
          baseQty,
          freeBaseQty,
          unitPrice: item.unitPrice,
          discountAmount: item.discountAmount,
          taxAmount: lineTax,
          lineTotal,
        });
      }

      const netTotal = round2(subtotal - discountTotal + taxTotal);
      const orderNumber = `SEC-SO-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`;

      const [so] = await tx
        .insert(secondaryOrders)
        .values({
          companyId: tenant.companyId,
          branchId: dist.branchId,
          distributorId: dist.id,
          customerId: cust.id,
          salesmanId: effectiveSalesmanId,
          territoryId: cust.territoryId ?? dist.territoryId ?? null,
          orderNumber,
          orderSource: d.orderSource,
          saleType: d.saleType,
          orderDate: d.orderDate,
          status: 'PENDING_APPROVAL',
          subtotal: subtotal.toFixed(2),
          discountTotal: discountTotal.toFixed(2),
          taxTotal: taxTotal.toFixed(2),
          netTotal: netTotal.toFixed(2),
          notes: d.notes ?? null,
          idempotencyKey: d.idempotencyKey ?? null,
          createdBy: tenant.userId,
        })
        .returning();

      for (const p of prepared) {
        await tx.insert(secondaryOrderItems).values({
          secondaryOrderId: so.id,
          productId: p.productId,
          unitId: p.unitId,
          qty: p.qty.toFixed(3),
          baseQty: p.baseQty.toFixed(3),
          freeBaseQty: p.freeBaseQty.toFixed(3),
          unitPrice: p.unitPrice.toFixed(4),
          discountAmount: p.discountAmount.toFixed(2),
          taxAmount: p.taxAmount.toFixed(2),
          lineTotal: p.lineTotal.toFixed(2),
        });
      }

      return { deduplicated: false, order: so };
    });

    if (!result.deduplicated) {
      await writeAuditLog({
        tenant,
        entityType: 'SECONDARY_ORDER',
        entityId: result.order.id,
        action: 'CREATE',
        newValues: result.order,
      });
    }

    res.status(result.deduplicated ? 200 : 201).json(result.order);
  } catch (error) {
    sendRouteError(res, error, 'Failed to book secondary retailer order.');
  }
});

// Post Distributor Sales Invoice (Deducts ONLY Distributor Stock + Debits Retailer Secondary Ledger)
router.post('/channels/secondary/orders/:id/invoice', requirePermission('sales_channels', 'approve'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const idempotencyKey = typeof req.body?.idempotencyKey === 'string' && req.body.idempotencyKey.length >= 6 ? req.body.idempotencyKey : undefined;

    const result = await withTenantTx(tenant, async (tx) => {
      if (idempotencyKey) {
        const [existingIdem] = await tx
          .select()
          .from(secondaryInvoices)
          .where(and(eq(secondaryInvoices.companyId, tenant.companyId), eq(secondaryInvoices.idempotencyKey, idempotencyKey)));
        if (existingIdem) return { deduplicated: true, invoice: existingIdem };
      }

      const [so] = await tx
        .select()
        .from(secondaryOrders)
        .where(and(eq(secondaryOrders.id, req.params.id), eq(secondaryOrders.companyId, tenant.companyId)))
        .for('update');
      if (!so) throw new HttpError(404, 'Secondary order not found.');

      if (!tenant.isSuperAdmin && tenant.roleCode === 'CUSTOMER') {
        throw new HttpError(403, 'Forbidden: Customer role cannot approve or post secondary invoices.');
      }
      assertBranchAccess(tenant, so.branchId, 'secondary invoice');
      assertDistributorAccess(tenant, so.distributorId);
      if (!tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN') {
        const callerSm = await resolveAuthenticatedSalesman(tx, tenant);
        assertSalesmanDistributorAccess(callerSm, so.distributorId, 'secondary invoice');
      }

      if (so.status !== 'PENDING_APPROVAL') {
        throw new HttpError(409, `Duplicate or invalid secondary invoicing blocked: order is already '${so.status}'.`);
      }

      const [existingForOrder] = await tx
        .select()
        .from(secondaryInvoices)
        .where(eq(secondaryInvoices.secondaryOrderId, so.id));
      if (existingForOrder) {
        throw new HttpError(409, `Secondary invoice ${existingForOrder.invoiceNumber} already posted for this order.`);
      }

      const items = await tx.select().from(secondaryOrderItems).where(eq(secondaryOrderItems.secondaryOrderId, so.id));
      const invoiceNumber = `SEC-INV-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`;

      let totalCogs = 0;
      const invoiceLinesToInsert: any[] = [];

      for (const item of items) {
        const paidBase = Number(item.baseQty);
        const freeBase = Number(item.freeBaseQty || 0);
        const totalNeeded = Number((paidBase + freeBase).toFixed(3));
        if (totalNeeded <= 0) continue;

        const fefo = await deductDistributorStockFEFO(tx, {
          companyId: tenant.companyId,
          distributorId: so.distributorId,
          productId: item.productId,
          requiredBaseQty: totalNeeded,
          movementType: 'SECONDARY_SALE_OUT',
          referenceType: 'SECONDARY_INVOICE',
          referenceId: invoiceNumber,
          notes: `Secondary sale from ${so.orderNumber}`,
          createdBy: tenant.userId,
        });
        totalCogs = round2(totalCogs + fefo.totalCogs);

        const unitPriceBase = paidBase > 0 ? Number(item.lineTotal) / paidBase : 0;
        let remPaid = paidBase;
        for (const alloc of fefo.allocations) {
          const paidPortion = Math.min(remPaid, alloc.qtyDeducted);
          const freePortion = Math.max(0, Number((alloc.qtyDeducted - paidPortion).toFixed(3)));
          remPaid = Math.max(0, Number((remPaid - paidPortion).toFixed(3)));

          invoiceLinesToInsert.push({
            productId: item.productId,
            batchNumber: alloc.batchNumber,
            baseQty: paidPortion.toFixed(3),
            freeBaseQty: freePortion.toFixed(3),
            unitPrice: unitPriceBase.toFixed(4),
            costPrice: alloc.costPrice.toFixed(4),
            taxAmount: paidBase > 0 ? ((Number(item.taxAmount) * paidPortion) / paidBase).toFixed(2) : '0.00',
            lineTotal: (unitPriceBase * paidPortion).toFixed(2),
          });
        }
      }

      const [inv] = await tx
        .insert(secondaryInvoices)
        .values({
          companyId: tenant.companyId,
          branchId: so.branchId,
          distributorId: so.distributorId,
          customerId: so.customerId,
          salesmanId: so.salesmanId,
          territoryId: so.territoryId,
          secondaryOrderId: so.id,
          invoiceNumber,
          invoiceDate: so.orderDate,
          saleType: so.saleType,
          subtotal: so.subtotal,
          discountTotal: so.discountTotal,
          taxTotal: so.taxTotal,
          netTotal: so.netTotal,
          cogsTotal: totalCogs.toFixed(2),
          paidAmount: so.saleType === 'CASH' ? so.netTotal : '0.00',
          paymentStatus: so.saleType === 'CASH' ? 'PAID' : 'UNPAID',
          status: 'POSTED',
          idempotencyKey: idempotencyKey ?? null,
          createdBy: tenant.userId,
        })
        .returning();

      for (const l of invoiceLinesToInsert) {
        await tx.insert(secondaryInvoiceItems).values({
          secondaryInvoiceId: inv.id,
          ...l,
        });
      }

      if (so.saleType === 'CREDIT') {
        await appendRetailerSecondaryLedger(tx, {
          companyId: tenant.companyId,
          distributorId: so.distributorId,
          customerId: so.customerId,
          entryDate: so.orderDate,
          entryType: 'INVOICE',
          referenceType: 'SECONDARY_INVOICE',
          referenceId: inv.id,
          referenceNumber: invoiceNumber,
          debit: Number(so.netTotal),
          credit: 0,
          narration: `Distributor Credit Invoice ${invoiceNumber}`,
          createdBy: tenant.userId,
        });
      }

      await tx
        .update(secondaryOrders)
        .set({ status: 'INVOICED', approvedBy: tenant.userId, updatedAt: new Date() })
        .where(eq(secondaryOrders.id, so.id));

      return { deduplicated: false, invoice: inv };
    });

    if (!result.deduplicated) {
      await writeAuditLog({
        tenant,
        entityType: 'SECONDARY_INVOICE',
        entityId: result.invoice.id,
        action: 'POST_SECONDARY_INVOICE',
        newValues: result.invoice,
      });
    }

    res.status(result.deduplicated ? 200 : 201).json(result.invoice);
  } catch (error) {
    sendRouteError(res, error, 'Failed to post secondary sales invoice.');
  }
});

router.post('/channels/secondary/orders/:id/reject', requirePermission('sales_channels', 'reject'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const rejected = await withTenantTx(tenant, async (tx) => {
      const existing = await assertCompanyRecord<any>(tx, secondaryOrders, req.params.id, tenant.companyId, 'Secondary order');
      if (!tenant.isSuperAdmin && tenant.roleCode === 'CUSTOMER') {
        throw new HttpError(403, 'Forbidden: Customer role cannot reject secondary orders.');
      }
      assertBranchAccess(tenant, existing.branchId, 'secondary order');
      assertDistributorAccess(tenant, existing.distributorId);
      if (!tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN') {
        const callerSm = await resolveAuthenticatedSalesman(tx, tenant);
        assertSalesmanDistributorAccess(callerSm, existing.distributorId, 'secondary order');
      }

      const [updated] = await tx
        .update(secondaryOrders)
        .set({ status: 'REJECTED', approvedBy: tenant.userId, updatedAt: new Date() })
        .where(
          and(
            eq(secondaryOrders.id, req.params.id),
            eq(secondaryOrders.companyId, tenant.companyId),
            eq(secondaryOrders.status, 'PENDING_APPROVAL')
          )
        )
        .returning();
      if (!updated) throw new HttpError(409, `Secondary order cannot be rejected from status '${existing.status}'.`);
      return updated;
    });
    res.json(rejected);
  } catch (error) {
    sendRouteError(res, error, 'Failed to reject secondary order.');
  }
});

// Retailer Receipt Collection for Distributor (Separate Retailer Secondary Ledger)
router.post('/channels/secondary/receipts', requirePermission('sales_channels', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      distributorId: z.string().uuid(),
      customerId: z.string().uuid(),
      secondaryInvoiceId: z.string().uuid().optional().nullable(),
      paymentMethod: z.enum(['CASH', 'BANK_TRANSFER', 'CHEQUE', 'ONLINE']).default('CASH'),
      amount: z.coerce.number().positive(),
      receiptDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      referenceNo: z.string().optional(),
      idempotencyKey: z.string().min(6).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    if (!tenant.isSuperAdmin && tenant.roleCode === 'CUSTOMER') {
      return res.status(403).json({ error: 'Forbidden: Customer role cannot directly record secondary payment receipts.' });
    }
    assertDistributorAccess(tenant, d.distributorId);

    const result = await withTenantTx(tenant, async (tx) => {
      if (d.idempotencyKey) {
        const [existingIdem] = await tx
          .select()
          .from(secondaryReceipts)
          .where(and(eq(secondaryReceipts.companyId, tenant.companyId), eq(secondaryReceipts.idempotencyKey, d.idempotencyKey)));
        if (existingIdem) return { deduplicated: true, receipt: existingIdem };
      }

      const dist = await assertCompanyRecord<any>(tx, distributors, d.distributorId, tenant.companyId, 'Distributor');
      assertBranchAccess(tenant, dist.branchId, 'secondary receipt');
      const cust = await assertCompanyRecord<any>(tx, customers, d.customerId, tenant.companyId, 'Retailer');
      if (cust.distributorId && cust.distributorId !== dist.id) {
        throw new HttpError(403, `Forbidden: Retailer '${cust.shopName}' belongs to a different distributor.`);
      }
      if (!tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN') {
        const callerSm = await resolveAuthenticatedSalesman(tx, tenant);
        assertSalesmanDistributorAccess(callerSm, dist.id, 'secondary receipt');
        await assertSalesmanCustomerAccess(tx, tenant, callerSm, cust, 'secondary receipt retailer');
      }

      if (d.secondaryInvoiceId) {
        const [inv] = await tx
          .select()
          .from(secondaryInvoices)
          .where(and(eq(secondaryInvoices.id, d.secondaryInvoiceId), eq(secondaryInvoices.companyId, tenant.companyId)))
          .for('update');
        if (!inv) throw new HttpError(404, 'Secondary invoice not found.');
        if (inv.distributorId !== dist.id || inv.customerId !== d.customerId) {
          throw new HttpError(400, 'Invoice does not belong to selected distributor and retailer.');
        }
        const paid = round2(Number(inv.paidAmount) + d.amount);
        if (paid > Number(inv.netTotal) + 0.01) {
          throw new HttpError(400, 'Receipt amount exceeds remaining secondary invoice balance.');
        }
        const status = paid >= Number(inv.netTotal) - 0.01 ? 'PAID' : 'PARTIAL';
        await tx
          .update(secondaryInvoices)
          .set({ paidAmount: paid.toFixed(2), paymentStatus: status })
          .where(eq(secondaryInvoices.id, inv.id));
      }

      const receiptNumber = `SEC-RV-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`;
      const [rec] = await tx
        .insert(secondaryReceipts)
        .values({
          companyId: tenant.companyId,
          branchId: dist.branchId,
          distributorId: dist.id,
          customerId: d.customerId,
          secondaryInvoiceId: d.secondaryInvoiceId ?? null,
          receiptNumber,
          paymentMethod: d.paymentMethod,
          amount: d.amount.toFixed(2),
          receiptDate: d.receiptDate,
          referenceNo: d.referenceNo ?? null,
          idempotencyKey: d.idempotencyKey ?? null,
          createdBy: tenant.userId,
        })
        .returning();

      await appendRetailerSecondaryLedger(tx, {
        companyId: tenant.companyId,
        distributorId: dist.id,
        customerId: d.customerId,
        entryDate: d.receiptDate,
        entryType: 'RECEIPT',
        referenceType: 'SECONDARY_RECEIPT',
        referenceId: rec.id,
        referenceNumber: receiptNumber,
        debit: 0,
        credit: d.amount,
        narration: `Secondary Receipt ${receiptNumber} (${d.paymentMethod})`,
        createdBy: tenant.userId,
      });

      return { deduplicated: false, receipt: rec };
    });

    res.status(result.deduplicated ? 200 : 201).json(result.receipt);
  } catch (error) {
    sendRouteError(res, error, 'Failed to record secondary receipt.');
  }
});

// Retailer Return to Distributor
router.post('/channels/secondary/returns', requirePermission('sales_channels', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      distributorId: z.string().uuid(),
      customerId: z.string().uuid(),
      salesmanId: z.string().uuid().optional().nullable(),
      secondaryInvoiceId: z.string().uuid().optional().nullable(),
      returnDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      disposition: z.enum(['RESTOCK_AVAILABLE', 'QUARANTINE_DAMAGED']).default('RESTOCK_AVAILABLE'),
      productId: z.string().uuid(),
      batchNumber: z.string().min(1),
      qtyBaseUnits: z.coerce.number().positive(),
      unitAmount: z.coerce.number().positive(),
      reason: z.string().min(3),
      idempotencyKey: z.string().min(6).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    assertDistributorAccess(tenant, d.distributorId);
    assertCustomerAccess(tenant, d.customerId, 'secondary return');

    const result = await withTenantTx(tenant, async (tx) => {
      if (d.idempotencyKey) {
        const [existingIdem] = await tx
          .select()
          .from(secondaryReturns)
          .where(and(eq(secondaryReturns.companyId, tenant.companyId), eq(secondaryReturns.idempotencyKey, d.idempotencyKey)));
        if (existingIdem) return { deduplicated: true, ret: existingIdem };
      }

      const dist = await assertCompanyRecord<any>(tx, distributors, d.distributorId, tenant.companyId, 'Distributor');
      assertBranchAccess(tenant, dist.branchId, 'secondary return');
      const cust = await assertCompanyRecord<any>(tx, customers, d.customerId, tenant.companyId, 'Retailer');
      if (cust.distributorId && cust.distributorId !== dist.id) {
        throw new HttpError(400, `Retailer '${cust.shopName}' belongs to a different distributor.`);
      }
      let effectiveSalesmanId = d.salesmanId ?? null;
      if (!tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN') {
        const callerSm = await resolveAuthenticatedSalesman(tx, tenant);
        assertSalesmanDistributorAccess(callerSm, dist.id, 'secondary return');
        await assertSalesmanCustomerAccess(tx, tenant, callerSm, cust, 'secondary return retailer');
        if (d.salesmanId && d.salesmanId !== callerSm.id) {
          throw new HttpError(403, 'Forbidden: Salesman cannot submit secondary returns under another salesman ID.');
        }
        effectiveSalesmanId = callerSm.id;
      }
      await assertCompanyRecord(tx, products, d.productId, tenant.companyId, 'Product');

      const totalAmount = round2(d.qtyBaseUnits * d.unitAmount);
      const [ret] = await tx
        .insert(secondaryReturns)
        .values({
          companyId: tenant.companyId,
          branchId: dist.branchId,
          distributorId: dist.id,
          customerId: cust.id,
          salesmanId: effectiveSalesmanId,
          secondaryInvoiceId: d.secondaryInvoiceId ?? null,
          returnNumber: `SEC-RET-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`,
          returnDate: d.returnDate,
          disposition: d.disposition,
          reason: d.reason,
          totalAmount: totalAmount.toFixed(2),
          status: 'PENDING',
          idempotencyKey: d.idempotencyKey ?? null,
          createdBy: tenant.userId,
        })
        .returning();

      await tx.insert(secondaryReturnItems).values({
        secondaryReturnId: ret.id,
        productId: d.productId,
        batchNumber: d.batchNumber,
        qtyBaseUnits: d.qtyBaseUnits.toFixed(3),
        unitAmount: d.unitAmount.toFixed(4),
        lineTotal: totalAmount.toFixed(2),
      });

      return { deduplicated: false, ret };
    });

    res.status(result.deduplicated ? 200 : 201).json(result.ret);
  } catch (error) {
    sendRouteError(res, error, 'Failed to submit retailer return.');
  }
});

router.post('/channels/secondary/returns/:id/approve', requirePermission('sales_channels', 'approve'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const approved = await withTenantTx(tenant, async (tx) => {
      const [ret] = await tx
        .select()
        .from(secondaryReturns)
        .where(and(eq(secondaryReturns.id, req.params.id), eq(secondaryReturns.companyId, tenant.companyId)))
        .for('update');
      if (!ret) throw new HttpError(404, 'Secondary return not found.');

      assertBranchAccess(tenant, ret.branchId, 'secondary return');
      assertDistributorAccess(tenant, ret.distributorId);

      if (ret.status !== 'PENDING') {
        throw new HttpError(409, `Duplicate approval blocked: Secondary return is already '${ret.status}'.`);
      }

      const items = await tx.select().from(secondaryReturnItems).where(eq(secondaryReturnItems.secondaryReturnId, ret.id));
      for (const item of items) {
        const bucket = ret.disposition === 'RESTOCK_AVAILABLE' ? 'AVAILABLE' : 'DAMAGED';
        await recordDistributorStockIn(tx, {
          companyId: tenant.companyId,
          distributorId: ret.distributorId,
          productId: item.productId,
          batchNumber: item.batchNumber,
          qtyBaseUnits: Number(item.qtyBaseUnits),
          unitCostBase: Number(item.unitAmount),
          movementType: bucket === 'AVAILABLE' ? 'SECONDARY_RETURN_IN' : 'SECONDARY_RETURN_DAMAGED',
          bucket,
          referenceType: 'SECONDARY_RETURN',
          referenceId: ret.id,
          notes: `Retailer Return ${ret.returnNumber}: ${ret.reason}`,
          createdBy: tenant.userId,
        });
      }

      await appendRetailerSecondaryLedger(tx, {
        companyId: tenant.companyId,
        distributorId: ret.distributorId,
        customerId: ret.customerId,
        entryDate: ret.returnDate,
        entryType: 'RETURN_CREDIT',
        referenceType: 'SECONDARY_RETURN',
        referenceId: ret.id,
        referenceNumber: ret.returnNumber,
        debit: 0,
        credit: Number(ret.totalAmount),
        narration: `Retailer Return Credit Note ${ret.returnNumber}`,
        createdBy: tenant.userId,
      });

      const [updated] = await tx
        .update(secondaryReturns)
        .set({ status: 'APPROVED', approvedBy: tenant.userId })
        .where(eq(secondaryReturns.id, ret.id))
        .returning();
      return updated;
    });

    await writeAuditLog({
      tenant,
      entityType: 'SECONDARY_RETURN',
      entityId: approved.id,
      action: 'APPROVE_SECONDARY_RETURN',
      newValues: approved,
    });
    res.json(approved);
  } catch (error) {
    sendRouteError(res, error, 'Failed to approve retailer return.');
  }
});

router.post('/channels/secondary/returns/:id/reject', requirePermission('sales_channels', 'reject'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const rejected = await withTenantTx(tenant, async (tx) => {
      const existing = await assertCompanyRecord<any>(tx, secondaryReturns, req.params.id, tenant.companyId, 'Secondary return');
      assertBranchAccess(tenant, existing.branchId, 'secondary return');
      assertDistributorAccess(tenant, existing.distributorId);

      const [updated] = await tx
        .update(secondaryReturns)
        .set({ status: 'REJECTED', approvedBy: tenant.userId })
        .where(
          and(
            eq(secondaryReturns.id, req.params.id),
            eq(secondaryReturns.companyId, tenant.companyId),
            eq(secondaryReturns.status, 'PENDING')
          )
        )
        .returning();
      if (!updated) throw new HttpError(409, `Secondary return cannot be rejected from status '${existing.status}'.`);
      return updated;
    });
    await writeAuditLog({
      tenant,
      entityType: 'SECONDARY_RETURN',
      entityId: rejected.id,
      action: 'REJECT_SECONDARY_RETURN',
      newValues: rejected,
    });
    res.json(rejected);
  } catch (error) {
    sendRouteError(res, error, 'Failed to reject retailer return.');
  }
});

// ============================================================================
// 3. TERTIARY SALES (RETAILER -> CONSUMER REPORTING & POS INTEGRATION)
// ============================================================================

router.get('/channels/tertiary/overview', requirePermission('sales_channels', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const cid = tenant.companyId;
    const from = typeof req.query.from === 'string' ? req.query.from : undefined;
    const to = typeof req.query.to === 'string' ? req.query.to : undefined;
    const distributorIdFilter = typeof req.query.distributorId === 'string' && req.query.distributorId ? req.query.distributorId : undefined;
    const customerIdFilter = typeof req.query.customerId === 'string' && req.query.customerId ? req.query.customerId : undefined;
    const territoryIdFilter = typeof req.query.territoryId === 'string' && req.query.territoryId ? req.query.territoryId : undefined;

    const branchScoped = isBranchScopedRole(tenant);
    const distScoped = !tenant.isSuperAdmin && tenant.roleCode === 'DISTRIBUTOR';
    const custScoped = !tenant.isSuperAdmin && tenant.roleCode === 'CUSTOMER';
    const smScoped = !tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN';

    if (distScoped && !tenant.distributorId) {
      return res.status(403).json({ error: 'Forbidden: No distributor account linked to your user.' });
    }
    if (distScoped && distributorIdFilter && distributorIdFilter !== tenant.distributorId) {
      return res.status(403).json({ error: 'Forbidden: Cannot view another distributor tertiary sales.' });
    }
    if (custScoped && !tenant.customerId) {
      return res.status(403).json({ error: 'Forbidden: No customer account linked to your user.' });
    }
    if (custScoped && customerIdFilter && customerIdFilter !== tenant.customerId) {
      return res.status(403).json({ error: 'Forbidden: Cannot view another customer tertiary sales.' });
    }

    const data = await withTenantTx(tenant, async (tx) => {
      const callerSm = smScoped ? await resolveAuthenticatedSalesman(tx, tenant) : null;
      if (callerSm?.distributorId && distributorIdFilter && distributorIdFilter !== callerSm.distributorId) {
        throw new HttpError(403, 'Forbidden: Salesman cannot view another distributor tertiary sales.');
      }

      const [reports, repItems, primGrnItems, secInvItems, allCusts, allDists, allProds, allBrands, allTerritories] = await Promise.all([
        tx.select().from(tertiarySalesReports).where(eq(tertiarySalesReports.companyId, cid)).orderBy(desc(tertiarySalesReports.saleDate)),
        tx
          .select({
            id: tertiarySalesItems.id,
            tertiaryReportId: tertiarySalesItems.tertiaryReportId,
            productId: tertiarySalesItems.productId,
            unitId: tertiarySalesItems.unitId,
            qty: tertiarySalesItems.qty,
            baseQty: tertiarySalesItems.baseQty,
            unitRetailPrice: tertiarySalesItems.unitRetailPrice,
            lineTotal: tertiarySalesItems.lineTotal,
          })
          .from(tertiarySalesItems)
          .innerJoin(tertiarySalesReports, eq(tertiarySalesItems.tertiaryReportId, tertiarySalesReports.id))
          .where(eq(tertiarySalesReports.companyId, cid)),
        tx.select({
          productId: distributorGrnItems.productId,
          qty: distributorGrnItems.receivedBaseQty,
          freeQty: distributorGrnItems.freeBaseQty,
          distributorId: distributorGoodsReceipts.distributorId,
          receivedDate: distributorGoodsReceipts.receivedDate,
        }).from(distributorGrnItems).innerJoin(distributorGoodsReceipts, eq(distributorGrnItems.distributorGrnId, distributorGoodsReceipts.id)).where(eq(distributorGoodsReceipts.companyId, cid)),
        tx.select({
          productId: secondaryInvoiceItems.productId,
          qty: secondaryInvoiceItems.baseQty,
          freeQty: secondaryInvoiceItems.freeBaseQty,
          distributorId: secondaryInvoices.distributorId,
          customerId: secondaryInvoices.customerId,
          territoryId: secondaryInvoices.territoryId,
          invoiceDate: secondaryInvoices.invoiceDate,
        }).from(secondaryInvoiceItems).innerJoin(secondaryInvoices, eq(secondaryInvoiceItems.secondaryInvoiceId, secondaryInvoices.id)).where(eq(secondaryInvoices.companyId, cid)),
        tx.select().from(customers).where(eq(customers.companyId, cid)),
        tx.select().from(distributors).where(eq(distributors.companyId, cid)),
        tx.select().from(products).where(eq(products.companyId, cid)),
        tx.select().from(productBrands).where(eq(productBrands.companyId, cid)),
        tx.select().from(territories).where(eq(territories.companyId, cid)),
      ]);

      const permittedSmCustIds = callerSm
        ? new Set((await filterCustomersForSalesman(tx, cid, callerSm, allCusts)).map((c: any) => c.id))
        : null;

      const custMap = new Map<string, any>(allCusts.map((c: any) => [c.id, c]));
      const distMap = new Map<string, any>(allDists.map((d: any) => [d.id, d]));
      const prodMap = new Map<string, any>(allProds.map((p: any) => [p.id, p]));
      const brandMap = new Map<string, any>(allBrands.map((b: any) => [b.id, b]));
      const terMap = new Map<string, any>(allTerritories.map((t: any) => [t.id, t]));

      const scopedReports = reports.filter((r: any) => {
        if (branchScoped && tenant.branchId && r.branchId !== tenant.branchId) return false;
        if (distScoped && tenant.distributorId && r.distributorId !== tenant.distributorId) return false;
        if (custScoped && tenant.customerId && r.customerId !== tenant.customerId) return false;
        if (callerSm) {
          if (callerSm.distributorId && r.distributorId !== callerSm.distributorId) return false;
          if (r.customerId && !permittedSmCustIds!.has(r.customerId)) return false;
        }
        if (distributorIdFilter && r.distributorId !== distributorIdFilter) return false;
        if (customerIdFilter && r.customerId !== customerIdFilter) return false;
        if (territoryIdFilter && r.territoryId !== territoryIdFilter) return false;
        if (from && r.saleDate < from) return false;
        if (to && r.saleDate > to) return false;
        return true;
      });

      const repIds = new Set(scopedReports.map((r: any) => r.id));
      const scopedItems = repItems.filter((it: any) => repIds.has(it.tertiaryReportId));

      // Product movement pipeline (Primary Received -> Secondary Sold -> Tertiary Consumer Sold)
      const movementMap = new Map<string, any>();
      const ensureProd = (productId: string) => {
        if (!movementMap.has(productId)) {
          const p = prodMap.get(productId);
          const br = p?.brandId ? brandMap.get(p.brandId) : null;
          movementMap.set(productId, {
            productId,
            sku: p?.sku || '',
            productName: p?.name || '',
            brandName: br?.name || 'General',
            primaryReceivedQty: 0,
            secondarySoldQty: 0,
            tertiaryConsumerQty: 0,
            tertiaryConsumerValue: 0,
            sellThroughPct: 0,
          });
        }
        return movementMap.get(productId);
      };

      for (const g of primGrnItems) {
        if (custScoped) continue;
        if (distScoped && tenant.distributorId && g.distributorId !== tenant.distributorId) continue;
        if (callerSm?.distributorId && g.distributorId !== callerSm.distributorId) continue;
        if (distributorIdFilter && g.distributorId !== distributorIdFilter) continue;
        if (from && g.receivedDate < from) continue;
        if (to && g.receivedDate > to) continue;
        const m = ensureProd(g.productId);
        m.primaryReceivedQty = Number((m.primaryReceivedQty + Number(g.qty) + Number(g.freeQty || 0)).toFixed(3));
      }

      for (const s of secInvItems) {
        if (distScoped && tenant.distributorId && s.distributorId !== tenant.distributorId) continue;
        if (custScoped && tenant.customerId && s.customerId !== tenant.customerId) continue;
        if (callerSm?.distributorId && s.distributorId !== callerSm.distributorId) continue;
        if (callerSm && s.customerId && !permittedSmCustIds!.has(s.customerId)) continue;
        if (distributorIdFilter && s.distributorId !== distributorIdFilter) continue;
        if (territoryIdFilter && s.territoryId !== territoryIdFilter) continue;
        if (from && s.invoiceDate < from) continue;
        if (to && s.invoiceDate > to) continue;
        const m = ensureProd(s.productId);
        m.secondarySoldQty = Number((m.secondarySoldQty + Number(s.qty) + Number(s.freeQty || 0)).toFixed(3));
      }

      for (const t of scopedItems) {
        const m = ensureProd(t.productId);
        m.tertiaryConsumerQty = Number((m.tertiaryConsumerQty + Number(t.baseQty)).toFixed(3));
        m.tertiaryConsumerValue = round2(m.tertiaryConsumerValue + Number(t.lineTotal));
      }

      for (const m of movementMap.values()) {
        m.sellThroughPct = m.secondarySoldQty > 0 ? round2((m.tertiaryConsumerQty / m.secondarySoldQty) * 100) : 0;
      }

      const totalConsumerQty = Number(scopedReports.reduce((s: number, r: any) => s + Number(r.totalQtyBase), 0).toFixed(3));
      const totalConsumerValue = round2(scopedReports.reduce((s: number, r: any) => s + Number(r.totalAmount), 0));
      const posCount = scopedReports.filter((r: any) => r.reportingSource === 'POS_API').length;

      return {
        kpis: {
          reportCount: scopedReports.length,
          totalConsumerQty,
          totalConsumerValue,
          posIntegratedReports: posCount,
          manualReports: scopedReports.length - posCount,
        },
        reports: scopedReports.map((r: any) => ({
          ...r,
          shopName: custMap.get(r.customerId)?.shopName || '',
          distributorName: r.distributorId ? distMap.get(r.distributorId)?.businessName || '' : '',
          territoryName: r.territoryId ? terMap.get(r.territoryId)?.name || '' : '',
        })),
        productMovement: Array.from(movementMap.values()).sort((a, b) => b.tertiaryConsumerValue - a.tertiaryConsumerValue),
      };
    });

    res.json(data);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load Tertiary Sales overview.');
  }
});

router.post('/channels/tertiary/reports', requirePermission('sales_channels', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      customerId: z.string().uuid(),
      saleDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      reportingSource: z.enum(['MANUAL_REPORT', 'POS_API', 'CSV_IMPORT']).default('MANUAL_REPORT'),
      posTerminalId: z.string().optional().nullable(),
      posReceiptRef: z.string().optional().nullable(),
      notes: z.string().optional(),
      idempotencyKey: z.string().min(6).optional(),
      items: z
        .array(
          z.object({
            productId: z.string().uuid(),
            unitId: z.string().uuid().optional(),
            qty: z.coerce.number().positive(),
            unitRetailPrice: z.coerce.number().positive(),
          })
        )
        .min(1),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const result = await withTenantTx(tenant, async (tx) => {
      if (d.idempotencyKey) {
        const [existingIdem] = await tx
          .select()
          .from(tertiarySalesReports)
          .where(and(eq(tertiarySalesReports.companyId, tenant.companyId), eq(tertiarySalesReports.idempotencyKey, d.idempotencyKey)));
        if (existingIdem) return { deduplicated: true, report: existingIdem };
      }

      const cust = await assertCompanyRecord<any>(tx, customers, d.customerId, tenant.companyId, 'Retailer');
      assertBranchAccess(tenant, cust.branchId, 'tertiary sales report');
      assertCustomerAccess(tenant, cust.id, 'tertiary sales report');
      if (tenant.roleCode === 'DISTRIBUTOR' && !tenant.isSuperAdmin && (!tenant.distributorId || cust.distributorId !== tenant.distributorId)) {
        throw new HttpError(403, 'Forbidden: Cannot report tertiary sales for another distributor retailer.');
      }
      if (tenant.roleCode === 'SALESMAN' && !tenant.isSuperAdmin) {
        const callerSm = await resolveAuthenticatedSalesman(tx, tenant);
        await assertSalesmanCustomerAccess(tx, tenant, callerSm, cust, 'tertiary sales report retailer');
      }

      let totalQtyBase = 0;
      let totalAmount = 0;
      const prepared: any[] = [];

      for (const item of d.items) {
        const prod = await assertCompanyRecord<any>(tx, products, item.productId, tenant.companyId, 'Product');
        const unitId = item.unitId || prod.baseUnitId;
        const baseQty = await convertToBaseUnits(tx, tenant.companyId, prod.id, unitId, item.qty);
        const lineTotal = round2(item.qty * item.unitRetailPrice);
        totalQtyBase = Number((totalQtyBase + baseQty).toFixed(3));
        totalAmount = round2(totalAmount + lineTotal);
        prepared.push({
          productId: prod.id,
          unitId,
          qty: item.qty,
          baseQty,
          unitRetailPrice: item.unitRetailPrice,
          lineTotal,
        });
      }

      const [rep] = await tx
        .insert(tertiarySalesReports)
        .values({
          companyId: tenant.companyId,
          branchId: cust.branchId,
          customerId: cust.id,
          distributorId: cust.distributorId ?? null,
          territoryId: cust.territoryId ?? null,
          reportNumber: `TER-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`,
          saleDate: d.saleDate,
          reportingSource: d.reportingSource,
          posTerminalId: d.posTerminalId ?? null,
          posReceiptRef: d.posReceiptRef ?? null,
          totalQtyBase: totalQtyBase.toFixed(3),
          totalAmount: totalAmount.toFixed(2),
          notes: d.notes ?? null,
          idempotencyKey: d.idempotencyKey ?? null,
          createdBy: tenant.userId,
        })
        .returning();

      for (const p of prepared) {
        await tx.insert(tertiarySalesItems).values({
          tertiaryReportId: rep.id,
          productId: p.productId,
          unitId: p.unitId,
          qty: p.qty.toFixed(3),
          baseQty: p.baseQty.toFixed(3),
          unitRetailPrice: p.unitRetailPrice.toFixed(4),
          lineTotal: p.lineTotal.toFixed(2),
        });
      }

      return { deduplicated: false, report: rep };
    });

    res.status(result.deduplicated ? 200 : 201).json(result.report);
  } catch (error) {
    sendRouteError(res, error, 'Failed to record tertiary consumer sales report.');
  }
});

// Optional POS Integration Batch Sync (Idempotent per receipt)
router.post('/channels/tertiary/pos-sync', requirePermission('sales_channels', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      posTerminalId: z.string().min(2),
      customerId: z.string().uuid(),
      transactions: z
        .array(
          z.object({
            posReceiptRef: z.string().min(2),
            saleDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
            idempotencyKey: z.string().min(6),
            items: z
              .array(
                z.object({
                  productId: z.string().uuid(),
                  unitId: z.string().uuid().optional(),
                  qty: z.coerce.number().positive(),
                  unitRetailPrice: z.coerce.number().positive(),
                })
              )
              .min(1),
          })
        )
        .min(1),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const results = await withTenantTx(tenant, async (tx) => {
      const cust = await assertCompanyRecord<any>(tx, customers, d.customerId, tenant.companyId, 'Retailer');
      assertBranchAccess(tenant, cust.branchId, 'POS tertiary sync');
      assertCustomerAccess(tenant, cust.id, 'POS tertiary sync');
      if (tenant.roleCode === 'DISTRIBUTOR' && !tenant.isSuperAdmin && (!tenant.distributorId || cust.distributorId !== tenant.distributorId)) {
        throw new HttpError(403, 'Forbidden: Cannot sync POS tertiary sales for another distributor retailer.');
      }
      if (tenant.roleCode === 'SALESMAN' && !tenant.isSuperAdmin) {
        const callerSm = await resolveAuthenticatedSalesman(tx, tenant);
        await assertSalesmanCustomerAccess(tx, tenant, callerSm, cust, 'POS tertiary sync retailer');
      }

      let inserted = 0;
      let deduplicated = 0;
      const reportsCreated: any[] = [];

      for (const txn of d.transactions) {
        const [existing] = await tx
          .select()
          .from(tertiarySalesReports)
          .where(and(eq(tertiarySalesReports.companyId, tenant.companyId), eq(tertiarySalesReports.idempotencyKey, txn.idempotencyKey)));
        if (existing) {
          deduplicated += 1;
          continue;
        }

        let totalQtyBase = 0;
        let totalAmount = 0;
        const prepared: any[] = [];
        for (const item of txn.items) {
          const prod = await assertCompanyRecord<any>(tx, products, item.productId, tenant.companyId, 'Product');
          const unitId = item.unitId || prod.baseUnitId;
          const baseQty = await convertToBaseUnits(tx, tenant.companyId, prod.id, unitId, item.qty);
          const lineTotal = round2(item.qty * item.unitRetailPrice);
          totalQtyBase = Number((totalQtyBase + baseQty).toFixed(3));
          totalAmount = round2(totalAmount + lineTotal);
          prepared.push({
            productId: prod.id,
            unitId,
            qty: item.qty,
            baseQty,
            unitRetailPrice: item.unitRetailPrice,
            lineTotal,
          });
        }

        const [rep] = await tx
          .insert(tertiarySalesReports)
          .values({
            companyId: tenant.companyId,
            branchId: cust.branchId,
            customerId: cust.id,
            distributorId: cust.distributorId ?? null,
            territoryId: cust.territoryId ?? null,
            reportNumber: `POS-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`,
            saleDate: txn.saleDate,
            reportingSource: 'POS_API',
            posTerminalId: d.posTerminalId,
            posReceiptRef: txn.posReceiptRef,
            totalQtyBase: totalQtyBase.toFixed(3),
            totalAmount: totalAmount.toFixed(2),
            idempotencyKey: txn.idempotencyKey,
            createdBy: tenant.userId,
          })
          .returning();

        for (const p of prepared) {
          await tx.insert(tertiarySalesItems).values({
            tertiaryReportId: rep.id,
            productId: p.productId,
            unitId: p.unitId,
            qty: p.qty.toFixed(3),
            baseQty: p.baseQty.toFixed(3),
            unitRetailPrice: p.unitRetailPrice.toFixed(4),
            lineTotal: p.lineTotal.toFixed(2),
          });
        }
        inserted += 1;
        reportsCreated.push(rep);
      }

      return { inserted, deduplicated, reports: reportsCreated };
    });

    res.status(201).json(results);
  } catch (error) {
    sendRouteError(res, error, 'POS sync failed.');
  }
});

// ============================================================================
// 4. MONTHLY TARGETS (PRIMARY, SECONDARY, TERTIARY)
// ============================================================================

router.get('/channels/targets', requirePermission('sales_channels', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const periodMonth = typeof req.query.periodMonth === 'string' ? req.query.periodMonth : undefined;
    const channel = typeof req.query.channel === 'string' ? req.query.channel : undefined;

    const rows = await withTenantTx(tenant, async (tx) => {
      const all = await tx
        .select()
        .from(salesChannelTargets)
        .where(eq(salesChannelTargets.companyId, tenant.companyId))
        .orderBy(desc(salesChannelTargets.createdAt));

      return all.filter((t: any) => {
        if (periodMonth && t.periodMonth !== periodMonth) return false;
        if (channel && t.channel !== channel) return false;
        if (!tenant.isSuperAdmin && tenant.roleCode === 'DISTRIBUTOR' && tenant.distributorId && t.distributorId && t.distributorId !== tenant.distributorId) {
          return false;
        }
        return true;
      });
    });

    res.json(rows);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load channel targets.');
  }
});

router.post('/channels/targets', requirePermission('sales_channels', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      channel: z.enum(['PRIMARY', 'SECONDARY', 'TERTIARY']),
      periodMonth: z.string().regex(/^\d{4}-\d{2}$/),
      branchId: z.string().uuid().optional().nullable(),
      distributorId: z.string().uuid().optional().nullable(),
      salesmanId: z.string().uuid().optional().nullable(),
      territoryId: z.string().uuid().optional().nullable(),
      brandId: z.string().uuid().optional().nullable(),
      productId: z.string().uuid().optional().nullable(),
      targetQty: z.coerce.number().min(0).default(0),
      targetAmount: z.coerce.number().positive(),
      notes: z.string().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    if (d.branchId) assertBranchAccess(tenant, d.branchId, 'channel target');
    if (d.distributorId) assertDistributorAccess(tenant, d.distributorId);

    const created = await withTenantTx(tenant, async (tx) => {
      if (d.branchId) await assertCompanyRecord(tx, branches, d.branchId, tenant.companyId, 'Branch');
      if (d.distributorId) await assertCompanyRecord(tx, distributors, d.distributorId, tenant.companyId, 'Distributor');
      if (d.salesmanId) await assertCompanyRecord(tx, salesmen, d.salesmanId, tenant.companyId, 'Salesman');
      if (d.territoryId) await assertCompanyRecord(tx, territories, d.territoryId, tenant.companyId, 'Territory');
      if (d.brandId) await assertCompanyRecord(tx, productBrands, d.brandId, tenant.companyId, 'Brand');
      if (d.productId) await assertCompanyRecord(tx, products, d.productId, tenant.companyId, 'Product');

      const [row] = await tx
        .insert(salesChannelTargets)
        .values({
          companyId: tenant.companyId,
          branchId: d.branchId ?? null,
          channel: d.channel,
          periodMonth: d.periodMonth,
          distributorId: d.distributorId ?? null,
          salesmanId: d.salesmanId ?? null,
          territoryId: d.territoryId ?? null,
          brandId: d.brandId ?? null,
          productId: d.productId ?? null,
          targetQty: d.targetQty.toFixed(3),
          targetAmount: d.targetAmount.toFixed(2),
          notes: d.notes ?? null,
          createdBy: tenant.userId,
        })
        .returning();
      return row;
    });

    res.status(201).json(created);
  } catch (error) {
    sendRouteError(res, error, 'Failed to save monthly channel target.');
  }
});

// ============================================================================
// 5. CONSOLIDATED NATIONAL & CHANNEL ANALYTICS (NEVER MIXES PRIMARY & SECONDARY)
// ============================================================================

router.get('/channels/analytics', requirePermission('sales_channels', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const { curMonth, start, end, prevStart, prevEnd } = getDefaultPeriodDates(
      typeof req.query.periodMonth === 'string' ? req.query.periodMonth : undefined,
      typeof req.query.from === 'string' ? req.query.from : undefined,
      typeof req.query.to === 'string' ? req.query.to : undefined
    );

    const companyScope = req.query.companyScope === 'ALL' ? 'ALL' : 'ACTIVE';
    const companyFilter = typeof req.query.companyId === 'string' && req.query.companyId ? req.query.companyId : undefined;
    const distributorFilter = typeof req.query.distributorId === 'string' && req.query.distributorId ? req.query.distributorId : undefined;
    const territoryFilter = typeof req.query.territoryId === 'string' && req.query.territoryId ? req.query.territoryId : undefined;
    const brandFilter = typeof req.query.brandId === 'string' && req.query.brandId ? req.query.brandId : undefined;
    const productFilter = typeof req.query.productId === 'string' && req.query.productId ? req.query.productId : undefined;
    const salesmanFilter = typeof req.query.salesmanId === 'string' && req.query.salesmanId ? req.query.salesmanId : undefined;

    const branchScoped = isBranchScopedRole(tenant);
    const distScoped = !tenant.isSuperAdmin && tenant.roleCode === 'DISTRIBUTOR';
    const smScoped = !tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN';

    if (!tenant.isSuperAdmin && tenant.roleCode === 'CUSTOMER') {
      return res.status(403).json({ error: 'Forbidden: Customer role cannot access consolidated channel analytics.' });
    }
    if (distScoped && !tenant.distributorId) {
      return res.status(403).json({ error: 'Forbidden: No distributor account linked to your user.' });
    }
    if (distScoped && distributorFilter && distributorFilter !== tenant.distributorId) {
      return res.status(403).json({ error: 'Forbidden: Cannot view analytics for another distributor.' });
    }

    let effectiveDistributorFilter = distributorFilter;
    if (smScoped) {
      const callerSm = await withTenantTx(tenant, (tx) => resolveAuthenticatedSalesman(tx, tenant));
      if (callerSm.distributorId) {
        if (distributorFilter && distributorFilter !== callerSm.distributorId) {
          return res.status(403).json({ error: 'Forbidden: Salesman cannot view analytics for another distributor.' });
        }
        effectiveDistributorFilter = callerSm.distributorId;
      }
    }

    // Determine companies eligible for Consolidated National Sales Reporting
    let targetCompanies: { id: string; name: string }[] = [];
    if (companyScope === 'ALL' || companyFilter) {
      if (tenant.isSuperAdmin) {
        const allComps = await db.select({ id: companies.id, name: companies.name }).from(companies);
        targetCompanies = companyFilter ? allComps.filter((c) => c.id === companyFilter) : allComps;
      } else {
        const roleComps = await db
          .select({ id: companies.id, name: companies.name })
          .from(userRoles)
          .innerJoin(companies, eq(userRoles.companyId, companies.id))
          .where(eq(userRoles.userId, tenant.userId));
        const dedup = new Map(roleComps.map((c) => [c.id, c]));
        const list = Array.from(dedup.values());
        targetCompanies = companyFilter
          ? list.filter((c) => c.id === companyFilter)
          : list.length > 0
          ? list
          : [{ id: tenant.companyId, name: tenant.companyName }];
        if (companyFilter && targetCompanies.length === 0) {
          return res.status(403).json({ error: 'Forbidden: Cross-company analytics access denied.' });
        }
      }
    } else {
      targetCompanies = [{ id: tenant.companyId, name: tenant.companyName }];
    }

    // Aggregate per company via strict PostgreSQL RLS (withTenantTx)
    let primarySales = 0;
    let primaryPrevSales = 0;
    let primaryQty = 0;
    let primaryInvoiceCount = 0;
    let primaryOutstanding = 0;
    let primaryTargetAmt = 0;

    let secondaryGrossSales = 0;
    let secondaryReturnsAmt = 0;
    let secondaryPrevSales = 0;
    let secondaryQty = 0;
    let secondaryInvoiceCount = 0;
    let secondaryRetailerOutstanding = 0;
    let secondaryTargetAmt = 0;

    let tertiarySalesValue = 0;
    let tertiaryPrevValue = 0;
    let tertiaryQty = 0;
    let tertiaryReportCount = 0;
    let tertiaryPosCount = 0;
    let tertiaryTargetAmt = 0;

    const companyWise: any[] = [];
    const distributorWise: any[] = [];
    const territoryMap = new Map<string, any>();
    const brandMapAgg = new Map<string, any>();
    const productMapAgg = new Map<string, any>();
    const salesmanWiseAgg = new Map<string, any>();

    // Last 6 months trend (strictly separated channels)
    const monthsList: string[] = [];
    const [yr, mo] = curMonth.split('-').map(Number);
    for (let offset = 5; offset >= 0; offset--) {
      const dt = new Date(yr, mo - 1 - offset, 1);
      monthsList.push(`${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`);
    }
    const trendMap = new Map<string, { month: string; primarySales: number; secondarySales: number; tertiarySales: number }>(
      monthsList.map((m) => [m, { month: m, primarySales: 0, secondarySales: 0, tertiarySales: 0 }])
    );

    for (const comp of targetCompanies) {
      await withTenantTx({ companyId: comp.id }, async (tx) => {
        const [
          dists,
          custs,
          ters,
          prods,
          brands,
          sms,
          emps,
          pInvoices,
          pInvItems,
          sInvoices,
          sInvItems,
          sReturns,
          tReports,
          tRepItems,
          targets,
          distStock,
        ] = await Promise.all([
          tx.select().from(distributors).where(eq(distributors.companyId, comp.id)),
          tx.select().from(customers).where(eq(customers.companyId, comp.id)),
          tx.select().from(territories).where(eq(territories.companyId, comp.id)),
          tx.select().from(products).where(eq(products.companyId, comp.id)),
          tx.select().from(productBrands).where(eq(productBrands.companyId, comp.id)),
          tx.select().from(salesmen).where(eq(salesmen.companyId, comp.id)),
          tx.select().from(employees).where(eq(employees.companyId, comp.id)),
          tx.select().from(salesInvoices).where(and(eq(salesInvoices.companyId, comp.id), eq(salesInvoices.status, 'POSTED'))),
          tx
            .select({
              id: salesInvoiceItems.id,
              salesInvoiceId: salesInvoiceItems.salesInvoiceId,
              productId: salesInvoiceItems.productId,
              batchId: salesInvoiceItems.batchId,
              baseQty: salesInvoiceItems.baseQty,
              freeBaseQty: salesInvoiceItems.freeBaseQty,
              isFreeItem: salesInvoiceItems.isFreeItem,
              appliedSchemeId: salesInvoiceItems.appliedSchemeId,
              unitPrice: salesInvoiceItems.unitPrice,
              costPrice: salesInvoiceItems.costPrice,
              taxAmount: salesInvoiceItems.taxAmount,
              lineTotal: salesInvoiceItems.lineTotal,
            })
            .from(salesInvoiceItems)
            .innerJoin(salesInvoices, eq(salesInvoiceItems.salesInvoiceId, salesInvoices.id))
            .where(and(eq(salesInvoices.companyId, comp.id), eq(salesInvoices.status, 'POSTED'))),
          tx.select().from(secondaryInvoices).where(eq(secondaryInvoices.companyId, comp.id)),
          tx
            .select({
              id: secondaryInvoiceItems.id,
              secondaryInvoiceId: secondaryInvoiceItems.secondaryInvoiceId,
              productId: secondaryInvoiceItems.productId,
              batchNumber: secondaryInvoiceItems.batchNumber,
              baseQty: secondaryInvoiceItems.baseQty,
              freeBaseQty: secondaryInvoiceItems.freeBaseQty,
              unitPrice: secondaryInvoiceItems.unitPrice,
              costPrice: secondaryInvoiceItems.costPrice,
              taxAmount: secondaryInvoiceItems.taxAmount,
              lineTotal: secondaryInvoiceItems.lineTotal,
            })
            .from(secondaryInvoiceItems)
            .innerJoin(secondaryInvoices, eq(secondaryInvoiceItems.secondaryInvoiceId, secondaryInvoices.id))
            .where(eq(secondaryInvoices.companyId, comp.id)),
          tx.select().from(secondaryReturns).where(and(eq(secondaryReturns.companyId, comp.id), eq(secondaryReturns.status, 'APPROVED'))),
          tx.select().from(tertiarySalesReports).where(eq(tertiarySalesReports.companyId, comp.id)),
          tx
            .select({
              id: tertiarySalesItems.id,
              tertiaryReportId: tertiarySalesItems.tertiaryReportId,
              productId: tertiarySalesItems.productId,
              unitId: tertiarySalesItems.unitId,
              qty: tertiarySalesItems.qty,
              baseQty: tertiarySalesItems.baseQty,
              unitRetailPrice: tertiarySalesItems.unitRetailPrice,
              lineTotal: tertiarySalesItems.lineTotal,
            })
            .from(tertiarySalesItems)
            .innerJoin(tertiarySalesReports, eq(tertiarySalesItems.tertiaryReportId, tertiarySalesReports.id))
            .where(eq(tertiarySalesReports.companyId, comp.id)),
          tx.select().from(salesChannelTargets).where(and(eq(salesChannelTargets.companyId, comp.id), eq(salesChannelTargets.periodMonth, curMonth))),
          tx.select().from(distributorInventoryBalances).where(eq(distributorInventoryBalances.companyId, comp.id)),
        ]);

        const distById = new Map<string, any>(dists.map((d: any) => [d.id, d]));
        const custById = new Map<string, any>(custs.map((c: any) => [c.id, c]));
        const terById = new Map<string, any>(ters.map((t: any) => [t.id, t]));
        const prodById = new Map<string, any>(prods.map((p: any) => [p.id, p]));
        const brandById = new Map<string, any>(brands.map((b: any) => [b.id, b]));
        const empById = new Map<string, any>(emps.map((e: any) => [e.id, e]));
        const smById = new Map<string, any>(sms.map((s: any) => [s.id, { ...s, fullName: empById.get(s.employeeId)?.fullName || s.salesmanCode }]));

        const matchProductFilter = (pid: string) => {
          if (productFilter && pid !== productFilter) return false;
          if (brandFilter && prodById.get(pid)?.brandId !== brandFilter) return false;
          return true;
        };

        const pItemsByInv = new Map<string, any[]>();
        for (const it of pInvItems) {
          if (!pItemsByInv.has(it.salesInvoiceId)) pItemsByInv.set(it.salesInvoiceId, []);
          pItemsByInv.get(it.salesInvoiceId)!.push(it);
        }

        const sItemsByInv = new Map<string, any[]>();
        for (const it of sInvItems) {
          if (!sItemsByInv.has(it.secondaryInvoiceId)) sItemsByInv.set(it.secondaryInvoiceId, []);
          sItemsByInv.get(it.secondaryInvoiceId)!.push(it);
        }

        const tItemsByRep = new Map<string, any[]>();
        for (const it of tRepItems) {
          if (!tItemsByRep.has(it.tertiaryReportId)) tItemsByRep.set(it.tertiaryReportId, []);
          tItemsByRep.get(it.tertiaryReportId)!.push(it);
        }

        const ensureTer = (tid: string | null | undefined) => {
          const key = tid || 'UNASSIGNED';
          if (!territoryMap.has(key)) {
            const t = tid ? terById.get(tid) : null;
            territoryMap.set(key, {
              territoryId: tid || null,
              code: t?.code || 'UNASSIGNED',
              name: t?.name || 'Unassigned Territory',
              primarySales: 0,
              secondarySales: 0,
              tertiarySales: 0,
            });
          }
          return territoryMap.get(key);
        };

        const ensureBrand = (bid: string | null | undefined) => {
          const key = bid || 'GENERAL';
          if (!brandMapAgg.has(key)) {
            const b = bid ? brandById.get(bid) : null;
            brandMapAgg.set(key, {
              brandId: bid || null,
              name: b?.name || 'General',
              primarySales: 0,
              primaryQty: 0,
              secondarySales: 0,
              secondaryQty: 0,
              tertiarySales: 0,
              tertiaryQty: 0,
            });
          }
          return brandMapAgg.get(key);
        };

        const ensureProdAgg = (pid: string) => {
          if (!productMapAgg.has(pid)) {
            const p = prodById.get(pid);
            const br = p?.brandId ? brandById.get(p.brandId) : null;
            productMapAgg.set(pid, {
              productId: pid,
              sku: p?.sku || '',
              name: p?.name || '',
              brandName: br?.name || 'General',
              primaryQty: 0,
              primarySales: 0,
              secondaryQty: 0,
              secondarySales: 0,
              tertiaryQty: 0,
              tertiarySales: 0,
              sellThroughRatePct: 0,
            });
          }
          return productMapAgg.get(pid);
        };

        let compPrim = 0;
        let compSec = 0;
        let compTer = 0;

        // 1. Primary Invoices (Company -> Distributor ONLY)
        const distPrimMap = new Map<string, number>();
        for (const inv of pInvoices) {
          if (!inv.distributorId) continue;
          const dist = distById.get(inv.distributorId);
          if (branchScoped && tenant.branchId && comp.id === tenant.companyId && inv.branchId !== tenant.branchId) continue;
          if (distScoped && tenant.distributorId && inv.distributorId !== tenant.distributorId) continue;
          if (effectiveDistributorFilter && inv.distributorId !== effectiveDistributorFilter) continue;
          if (territoryFilter && dist?.territoryId !== territoryFilter) continue;
          if (salesmanFilter && inv.salesmanId !== salesmanFilter) continue;

          const items = (pItemsByInv.get(inv.id) || []).filter((it) => matchProductFilter(it.productId));
          if ((brandFilter || productFilter) && items.length === 0) continue;

          const amt = (brandFilter || productFilter)
            ? round2(items.reduce((s, it) => s + Number(it.lineTotal), 0))
            : Number(inv.netTotal);
          const qty = items.reduce((s, it) => s + Number(it.baseQty) + Number(it.freeBaseQty || 0), 0);

          const mKey = inv.invoiceDate.slice(0, 7);
          if (trendMap.has(mKey)) {
            trendMap.get(mKey)!.primarySales = round2(trendMap.get(mKey)!.primarySales + amt);
          }

          if (inv.invoiceDate >= prevStart && inv.invoiceDate <= prevEnd) {
            primaryPrevSales = round2(primaryPrevSales + amt);
          }
          if (inv.invoiceDate < start || inv.invoiceDate > end) continue;

          primarySales = round2(primarySales + amt);
          primaryQty = Number((primaryQty + qty).toFixed(3));
          primaryInvoiceCount += 1;
          compPrim = round2(compPrim + amt);
          distPrimMap.set(inv.distributorId, round2((distPrimMap.get(inv.distributorId) || 0) + amt));

          const terAgg = ensureTer(dist?.territoryId);
          terAgg.primarySales = round2(terAgg.primarySales + amt);

          for (const it of items) {
            const p = prodById.get(it.productId);
            const itQty = Number(it.baseQty) + Number(it.freeBaseQty || 0);
            const itAmt = Number(it.lineTotal);
            const brAgg = ensureBrand(p?.brandId);
            brAgg.primarySales = round2(brAgg.primarySales + itAmt);
            brAgg.primaryQty = Number((brAgg.primaryQty + itQty).toFixed(3));
            const pAgg = ensureProdAgg(it.productId);
            pAgg.primaryQty = Number((pAgg.primaryQty + itQty).toFixed(3));
            pAgg.primarySales = round2(pAgg.primarySales + itAmt);
          }
        }

        // 2. Secondary Invoices (Distributor -> Retailer ONLY)
        const distSecMap = new Map<string, number>();
        for (const inv of sInvoices) {
          const dist = distById.get(inv.distributorId);
          const terId = inv.territoryId || dist?.territoryId;
          if (branchScoped && tenant.branchId && comp.id === tenant.companyId && inv.branchId !== tenant.branchId) continue;
          if (distScoped && tenant.distributorId && inv.distributorId !== tenant.distributorId) continue;
          if (effectiveDistributorFilter && inv.distributorId !== effectiveDistributorFilter) continue;
          if (territoryFilter && terId !== territoryFilter) continue;
          if (salesmanFilter && inv.salesmanId !== salesmanFilter) continue;

          const items = (sItemsByInv.get(inv.id) || []).filter((it) => matchProductFilter(it.productId));
          if ((brandFilter || productFilter) && items.length === 0) continue;

          const amt = (brandFilter || productFilter)
            ? round2(items.reduce((s, it) => s + Number(it.lineTotal), 0))
            : Number(inv.netTotal);
          const qty = items.reduce((s, it) => s + Number(it.baseQty) + Number(it.freeBaseQty || 0), 0);

          const mKey = inv.invoiceDate.slice(0, 7);
          if (trendMap.has(mKey)) {
            trendMap.get(mKey)!.secondarySales = round2(trendMap.get(mKey)!.secondarySales + amt);
          }

          if (inv.invoiceDate >= prevStart && inv.invoiceDate <= prevEnd) {
            secondaryPrevSales = round2(secondaryPrevSales + amt);
          }
          if (inv.invoiceDate < start || inv.invoiceDate > end) continue;

          secondaryGrossSales = round2(secondaryGrossSales + amt);
          secondaryQty = Number((secondaryQty + qty).toFixed(3));
          secondaryInvoiceCount += 1;
          compSec = round2(compSec + amt);
          distSecMap.set(inv.distributorId, round2((distSecMap.get(inv.distributorId) || 0) + amt));

          const terAgg = ensureTer(terId);
          terAgg.secondarySales = round2(terAgg.secondarySales + amt);

          const smKey = inv.salesmanId || `DIRECT-${inv.distributorId}`;
          const smInfo = inv.salesmanId ? smById.get(inv.salesmanId) : null;
          if (!salesmanWiseAgg.has(smKey)) {
            salesmanWiseAgg.set(smKey, {
              companyId: comp.id,
              salesmanId: inv.salesmanId || null,
              salesmanCode: smInfo?.salesmanCode || 'DIRECT',
              name: smInfo?.fullName || `${dist?.businessName || 'Distributor'} Direct`,
              distributorName: dist?.businessName || '',
              invoiceCount: 0,
              qty: 0,
              secondarySales: 0,
              targetAmount: 0,
              achievementPct: 0,
            });
          }
          const smAgg = salesmanWiseAgg.get(smKey);
          smAgg.invoiceCount += 1;
          smAgg.qty = Number((smAgg.qty + qty).toFixed(3));
          smAgg.secondarySales = round2(smAgg.secondarySales + amt);

          for (const it of items) {
            const p = prodById.get(it.productId);
            const itQty = Number(it.baseQty) + Number(it.freeBaseQty || 0);
            const itAmt = Number(it.lineTotal);
            const brAgg = ensureBrand(p?.brandId);
            brAgg.secondarySales = round2(brAgg.secondarySales + itAmt);
            brAgg.secondaryQty = Number((brAgg.secondaryQty + itQty).toFixed(3));
            const pAgg = ensureProdAgg(it.productId);
            pAgg.secondaryQty = Number((pAgg.secondaryQty + itQty).toFixed(3));
            pAgg.secondarySales = round2(pAgg.secondarySales + itAmt);
          }
        }

        // Secondary Returns
        for (const ret of sReturns) {
          const dist = distById.get(ret.distributorId);
          const cust = custById.get(ret.customerId);
          const terId = cust?.territoryId || dist?.territoryId;
          if (branchScoped && tenant.branchId && comp.id === tenant.companyId && ret.branchId !== tenant.branchId) continue;
          if (distScoped && tenant.distributorId && ret.distributorId !== tenant.distributorId) continue;
          if (effectiveDistributorFilter && ret.distributorId !== effectiveDistributorFilter) continue;
          if (territoryFilter && terId !== territoryFilter) continue;
          if (salesmanFilter && ret.salesmanId !== salesmanFilter) continue;

          const retAmt = Number(ret.totalAmount);
          const mKey = ret.returnDate.slice(0, 7);
          if (trendMap.has(mKey)) {
            trendMap.get(mKey)!.secondarySales = round2(trendMap.get(mKey)!.secondarySales - retAmt);
          }
          if (ret.returnDate < start || ret.returnDate > end) continue;
          secondaryReturnsAmt = round2(secondaryReturnsAmt + retAmt);
        }

        // 3. Tertiary Sales (Retailer -> Consumer ONLY)
        for (const rep of tReports) {
          const cust = custById.get(rep.customerId);
          const terId = rep.territoryId || cust?.territoryId;
          if (branchScoped && tenant.branchId && comp.id === tenant.companyId && rep.branchId !== tenant.branchId) continue;
          if (distScoped && tenant.distributorId && rep.distributorId !== tenant.distributorId) continue;
          if (effectiveDistributorFilter && rep.distributorId !== effectiveDistributorFilter) continue;
          if (territoryFilter && terId !== territoryFilter) continue;

          const items = (tItemsByRep.get(rep.id) || []).filter((it) => matchProductFilter(it.productId));
          if ((brandFilter || productFilter) && items.length === 0) continue;

          const amt = (brandFilter || productFilter)
            ? round2(items.reduce((s, it) => s + Number(it.lineTotal), 0))
            : Number(rep.totalAmount);
          const qty = items.reduce((s, it) => s + Number(it.baseQty), 0);

          const mKey = rep.saleDate.slice(0, 7);
          if (trendMap.has(mKey)) {
            trendMap.get(mKey)!.tertiarySales = round2(trendMap.get(mKey)!.tertiarySales + amt);
          }

          if (rep.saleDate >= prevStart && rep.saleDate <= prevEnd) {
            tertiaryPrevValue = round2(tertiaryPrevValue + amt);
          }
          if (rep.saleDate < start || rep.saleDate > end) continue;

          tertiarySalesValue = round2(tertiarySalesValue + amt);
          tertiaryQty = Number((tertiaryQty + qty).toFixed(3));
          tertiaryReportCount += 1;
          if (rep.reportingSource === 'POS_API') tertiaryPosCount += 1;
          compTer = round2(compTer + amt);

          const terAgg = ensureTer(terId);
          terAgg.tertiarySales = round2(terAgg.tertiarySales + amt);

          for (const it of items) {
            const p = prodById.get(it.productId);
            const itQty = Number(it.baseQty);
            const itAmt = Number(it.lineTotal);
            const brAgg = ensureBrand(p?.brandId);
            brAgg.tertiarySales = round2(brAgg.tertiarySales + itAmt);
            brAgg.tertiaryQty = Number((brAgg.tertiaryQty + itQty).toFixed(3));
            const pAgg = ensureProdAgg(it.productId);
            pAgg.tertiaryQty = Number((pAgg.tertiaryQty + itQty).toFixed(3));
            pAgg.tertiarySales = round2(pAgg.tertiarySales + itAmt);
          }
        }

        // Targets & Outstanding
        for (const t of targets) {
          if (effectiveDistributorFilter && t.distributorId && t.distributorId !== effectiveDistributorFilter) continue;
          if (territoryFilter && t.territoryId && t.territoryId !== territoryFilter) continue;
          if (brandFilter && t.brandId && t.brandId !== brandFilter) continue;
          if (productFilter && t.productId && t.productId !== productFilter) continue;
          if (t.channel === 'PRIMARY') primaryTargetAmt = round2(primaryTargetAmt + Number(t.targetAmount));
          if (t.channel === 'SECONDARY') secondaryTargetAmt = round2(secondaryTargetAmt + Number(t.targetAmount));
          if (t.channel === 'TERTIARY') tertiaryTargetAmt = round2(tertiaryTargetAmt + Number(t.targetAmount));
        }

        for (const d of dists) {
          if (branchScoped && tenant.branchId && comp.id === tenant.companyId && d.branchId !== tenant.branchId) continue;
          if (distScoped && tenant.distributorId && d.id !== tenant.distributorId) continue;
          if (effectiveDistributorFilter && d.id !== effectiveDistributorFilter) continue;
          if (territoryFilter && d.territoryId !== territoryFilter) continue;

          primaryOutstanding = round2(primaryOutstanding + Number(d.currentBalance));
          const pSales = distPrimMap.get(d.id) || 0;
          const sSales = distSecMap.get(d.id) || 0;
          const pTgt = round2(targets.filter((t: any) => t.channel === 'PRIMARY' && t.distributorId === d.id).reduce((s: number, t: any) => s + Number(t.targetAmount), 0));
          const sTgt = round2(targets.filter((t: any) => t.channel === 'SECONDARY' && t.distributorId === d.id).reduce((s: number, t: any) => s + Number(t.targetAmount), 0));
          const stockQty = Number(distStock.filter((s: any) => s.distributorId === d.id).reduce((sum: number, s: any) => sum + Number(s.availableQty), 0).toFixed(3));

          distributorWise.push({
            companyName: comp.name,
            distributorId: d.id,
            code: d.code,
            businessName: d.businessName,
            territoryName: d.territoryId ? terById.get(d.territoryId)?.name || '' : '',
            primarySales: pSales,
            primaryTarget: pTgt,
            primaryAchievementPct: pTgt > 0 ? round2((pSales / pTgt) * 100) : 0,
            primaryOutstanding: Number(d.currentBalance),
            secondarySales: sSales,
            secondaryTarget: sTgt,
            secondaryAchievementPct: sTgt > 0 ? round2((sSales / sTgt) * 100) : 0,
            distributorStockQty: stockQty,
          });
        }

        for (const c of custs) {
          if (branchScoped && tenant.branchId && comp.id === tenant.companyId && c.branchId !== tenant.branchId) continue;
          if (distScoped && tenant.distributorId && c.distributorId !== tenant.distributorId) continue;
          if (effectiveDistributorFilter && c.distributorId !== effectiveDistributorFilter) continue;
          if (territoryFilter && c.territoryId !== territoryFilter) continue;
          secondaryRetailerOutstanding = round2(secondaryRetailerOutstanding + Number(c.secondaryBalance || 0));
        }

        for (const smAgg of salesmanWiseAgg.values()) {
          if (smAgg.companyId === comp.id && smAgg.salesmanId) {
            const smTgt = round2(targets.filter((t: any) => t.channel === 'SECONDARY' && t.salesmanId === smAgg.salesmanId).reduce((s: number, t: any) => s + Number(t.targetAmount), 0));
            smAgg.targetAmount = smTgt;
            smAgg.achievementPct = smTgt > 0 ? round2((smAgg.secondarySales / smTgt) * 100) : 0;
          }
        }

        companyWise.push({
          companyId: comp.id,
          companyName: comp.name,
          primarySales: compPrim,
          secondarySales: compSec,
          tertiarySales: compTer,
        });
      });
    }

    for (const pAgg of productMapAgg.values()) {
      pAgg.sellThroughRatePct = pAgg.secondaryQty > 0 ? round2((pAgg.tertiaryQty / pAgg.secondaryQty) * 100) : 0;
    }

    const secondaryNetSales = round2(secondaryGrossSales - secondaryReturnsAmt);
    const calcGrowth = (cur: number, prev: number) => (prev > 0 ? round2(((cur - prev) / prev) * 100) : cur > 0 ? 100 : 0);

    res.json({
      period: { periodMonth: curMonth, start, end, prevStart, prevEnd },
      companyScope,
      channels: {
        primary: {
          netSales: primarySales,
          qty: primaryQty,
          invoiceCount: primaryInvoiceCount,
          outstanding: primaryOutstanding,
          targetAmount: primaryTargetAmt,
          achievementPct: primaryTargetAmt > 0 ? round2((primarySales / primaryTargetAmt) * 100) : 0,
          prevNetSales: primaryPrevSales,
          growthPct: calcGrowth(primarySales, primaryPrevSales),
        },
        secondary: {
          grossSales: secondaryGrossSales,
          returnsTotal: secondaryReturnsAmt,
          netSales: secondaryNetSales,
          qty: secondaryQty,
          invoiceCount: secondaryInvoiceCount,
          retailerOutstanding: secondaryRetailerOutstanding,
          targetAmount: secondaryTargetAmt,
          achievementPct: secondaryTargetAmt > 0 ? round2((secondaryNetSales / secondaryTargetAmt) * 100) : 0,
          prevNetSales: secondaryPrevSales,
          growthPct: calcGrowth(secondaryNetSales, secondaryPrevSales),
        },
        tertiary: {
          consumerSalesValue: tertiarySalesValue,
          consumerQty: tertiaryQty,
          reportCount: tertiaryReportCount,
          posReportCount: tertiaryPosCount,
          manualReportCount: tertiaryReportCount - tertiaryPosCount,
          targetAmount: tertiaryTargetAmt,
          achievementPct: tertiaryTargetAmt > 0 ? round2((tertiarySalesValue / tertiaryTargetAmt) * 100) : 0,
          prevSalesValue: tertiaryPrevValue,
          growthPct: calcGrowth(tertiarySalesValue, tertiaryPrevValue),
        },
      },
      breakdowns: {
        companyWise,
        distributorWise: distributorWise.sort((a, b) => b.primarySales - a.primarySales),
        territoryWise: Array.from(territoryMap.values()).sort((a, b) => b.primarySales + b.secondarySales - (a.primarySales + a.secondarySales)),
        brandWise: Array.from(brandMapAgg.values()).sort((a, b) => b.primarySales + b.secondarySales - (a.primarySales + a.secondarySales)),
        productWise: Array.from(productMapAgg.values()).sort((a, b) => b.primarySales + b.secondarySales - (a.primarySales + a.secondarySales)),
        salesmanWiseSecondary: Array.from(salesmanWiseAgg.values()).sort((a, b) => b.secondarySales - a.secondarySales),
        monthlyTrend: Array.from(trendMap.values()),
      },
    });
  } catch (error) {
    sendRouteError(res, error, 'Failed to generate consolidated channel sales analytics.');
  }
});

// Helper metadata for Channels UI filters
router.get('/channels/meta', requirePermission('sales_channels', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const cid = tenant.companyId;
    const branchScoped = isBranchScopedRole(tenant);
    const meta = await withTenantTx(tenant, async (tx) => {
      const [distRows, custRows, terRows, brandRows, prodRows, unitRows, smRows, empRows] = await Promise.all([
        tx.select().from(distributors).where(eq(distributors.companyId, cid)),
        tx.select().from(customers).where(eq(customers.companyId, cid)),
        tx.select().from(territories).where(eq(territories.companyId, cid)),
        tx.select().from(productBrands).where(eq(productBrands.companyId, cid)),
        tx.select().from(products).where(eq(products.companyId, cid)),
        tx.select().from(productUnits).where(eq(productUnits.companyId, cid)),
        tx.select().from(salesmen).where(eq(salesmen.companyId, cid)),
        tx.select().from(employees).where(eq(employees.companyId, cid)),
      ]);
      const empMap = new Map<string, any>(empRows.map((e: any) => [e.id, e]));

      let scopedDists = distRows;
      let scopedCusts = custRows;
      let scopedSalesmen = smRows;

      if (!tenant.isSuperAdmin && tenant.roleCode === 'CUSTOMER') {
        if (!tenant.customerId) {
          throw new HttpError(403, 'Forbidden: No customer account linked to your user.');
        }
        scopedCusts = custRows.filter((c: any) => c.id === tenant.customerId);
        const ownDistIds = new Set(scopedCusts.map((c: any) => c.distributorId).filter(Boolean));
        scopedDists = distRows.filter((d: any) => ownDistIds.has(d.id));
        scopedSalesmen = [];
      } else if (!tenant.isSuperAdmin && tenant.roleCode === 'DISTRIBUTOR') {
        if (!tenant.distributorId) {
          throw new HttpError(403, 'Forbidden: No distributor account linked to your user.');
        }
        scopedDists = distRows.filter((d: any) => d.id === tenant.distributorId);
        scopedCusts = custRows.filter((c: any) => c.distributorId === tenant.distributorId);
        scopedSalesmen = smRows.filter((s: any) => s.distributorId === tenant.distributorId);
      } else if (!tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN') {
        const callerSm = await resolveAuthenticatedSalesman(tx, tenant);
        scopedDists = callerSm.distributorId
          ? distRows.filter((d: any) => d.id === callerSm.distributorId)
          : distRows.filter((d: any) => d.branchId === callerSm.branchId);
        scopedCusts = await filterCustomersForSalesman(tx, cid, callerSm, custRows);
        scopedSalesmen = smRows.filter((s: any) => s.id === callerSm.id);
      } else if (branchScoped && tenant.branchId) {
        scopedDists = distRows.filter((d: any) => d.branchId === tenant.branchId);
        scopedCusts = custRows.filter((c: any) => c.branchId === tenant.branchId);
        scopedSalesmen = smRows.filter((s: any) => s.branchId === tenant.branchId);
      }

      return {
        distributors: scopedDists,
        customers: scopedCusts,
        territories: terRows,
        brands: brandRows,
        products: prodRows.map((p: any) => sanitizeProductForTenant(tenant, p)),
        units: unitRows,
        salesmen: scopedSalesmen.map((s: any) => ({ ...s, fullName: empMap.get(s.employeeId)?.fullName || s.salesmanCode })),
      };
    });
    res.json(meta);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load sales channel metadata.');
  }
});

export default router;
