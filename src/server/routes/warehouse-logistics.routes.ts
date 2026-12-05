import { Router } from 'express';
import { and, asc, desc, eq, gt, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  backorders,
  binInventory,
  branches,
  customers,
  deliveryChallanItems,
  deliveryChallans,
  distributors,
  employees,
  goodsReceiptItems,
  goodsReceipts,
  inventoryBalances,
  logisticsLoadingSheets,
  orderStockReservations,
  packingCartonItems,
  packingCartons,
  packingSlips,
  pickListItems,
  pickLists,
  products,
  purchaseItems,
  purchases,
  putAwayTasks,
  returnItems,
  returns,
  routes,
  salesInvoices,
  salesOrderItems,
  salesOrders,
  shortDeliveryReports,
  stockBatches,
  suppliers,
  taxRecords,
  vanDailyRuns,
  vehicles,
  warehouseBinMovements,
  warehouseBins,
  warehouseZones,
  warehouses,
} from '../../db/schema.ts';
import { AuthRequest, requirePermission, writeAuditLog } from '../../middleware/auth.ts';
import { round2 } from '../../lib/pk-validators.ts';
import { getControlAccount, postJournalEntry } from '../services/accounting.service.ts';
import { recordStockIn } from '../services/inventory.service.ts';
import {
  assertBranchAccess,
  assertCompanyRecord,
  canViewInternalCosts,
  filterCustomersForSalesman,
  HttpError,
  isBranchScopedRole,
  resolveAuthenticatedSalesman,
  sanitizeProductForTenant,
  sendRouteError,
  withTenantTx,
} from '../services/tenant-guard.ts';
import {
  assertBatchNotExpired,
  confirmChallanDeliveryAndPOD,
  confirmPutAwayTask,
  dispatchLogisticsShipment,
  isBatchExpired,
  recordBinMovement,
  releaseOrderReservations,
  reserveOrderStockFEFO,
  round3,
  todayIsoPKT,
} from '../services/warehouse-logistics.service.ts';

const router = Router();

// ============================================================================
// 1. LOGISTICS OVERVIEW & WAREHOUSE PERFORMANCE ANALYTICS
// ============================================================================

router.get('/logistics/overview', requirePermission('logistics', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const cid = tenant.companyId;
    const branchScoped = isBranchScopedRole(tenant) && Boolean(tenant.branchId);
    const distScoped = !tenant.isSuperAdmin && tenant.roleCode === 'DISTRIBUTOR';
    const custScoped = !tenant.isSuperAdmin && tenant.roleCode === 'CUSTOMER';
    const smScoped = !tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN';
    const showCosts = canViewInternalCosts(tenant);

    if (distScoped && !tenant.distributorId) {
      return res.status(403).json({ error: 'Forbidden: No distributor account linked to your user.' });
    }
    if (custScoped && !tenant.customerId) {
      return res.status(403).json({ error: 'Forbidden: No customer account linked to your user.' });
    }

    const filterWarehouseId = typeof req.query.warehouseId === 'string' && req.query.warehouseId ? req.query.warehouseId : null;

    const payload = await withTenantTx(tenant, async (tx) => {
      const callerSm = smScoped ? await resolveAuthenticatedSalesman(tx, tenant) : null;
      const branchRows = await tx.select().from(branches).where(eq(branches.companyId, cid));
      const whRows = await tx.select().from(warehouses).where(eq(warehouses.companyId, cid));
      const zoneRows = await tx.select().from(warehouseZones).where(eq(warehouseZones.companyId, cid)).orderBy(asc(warehouseZones.zoneCode));
      const binRows = await tx.select().from(warehouseBins).where(eq(warehouseBins.companyId, cid)).orderBy(asc(warehouseBins.binCode));
      const binInvRows = await tx.select().from(binInventory).where(eq(binInventory.companyId, cid));
      const binMovRows = await tx.select().from(warehouseBinMovements).where(eq(warehouseBinMovements.companyId, cid)).orderBy(desc(warehouseBinMovements.createdAt)).limit(150);
      const putAwayRows = await tx.select().from(putAwayTasks).where(eq(putAwayTasks.companyId, cid)).orderBy(desc(putAwayTasks.createdAt));
      const reservationRows = await tx.select().from(orderStockReservations).where(eq(orderStockReservations.companyId, cid)).orderBy(desc(orderStockReservations.createdAt));
      const pickListRows = await tx.select().from(pickLists).where(eq(pickLists.companyId, cid)).orderBy(desc(pickLists.createdAt));
      const pickItemRows = await tx.select().from(pickListItems).innerJoin(pickLists, eq(pickListItems.pickListId, pickLists.id)).where(eq(pickLists.companyId, cid));
      const packingSlipRows = await tx.select().from(packingSlips).where(eq(packingSlips.companyId, cid)).orderBy(desc(packingSlips.createdAt));
      const cartonRows = await tx.select().from(packingCartons).where(eq(packingCartons.companyId, cid)).orderBy(desc(packingCartons.createdAt));
      const cartonItemRows = await tx.select().from(packingCartonItems).innerJoin(packingCartons, eq(packingCartonItems.cartonId, packingCartons.id)).where(eq(packingCartons.companyId, cid));
      const loadingSheetRows = await tx.select().from(logisticsLoadingSheets).where(eq(logisticsLoadingSheets.companyId, cid)).orderBy(desc(logisticsLoadingSheets.createdAt));
      const challanRows = await tx.select().from(deliveryChallans).where(eq(deliveryChallans.companyId, cid)).orderBy(desc(deliveryChallans.dispatchAt));
      const challanItemRows = await tx.select().from(deliveryChallanItems).where(eq(deliveryChallanItems.companyId, cid));
      const backorderRows = await tx.select().from(backorders).where(eq(backorders.companyId, cid)).orderBy(desc(backorders.createdAt));
      const shortReportRows = await tx.select().from(shortDeliveryReports).where(eq(shortDeliveryReports.companyId, cid)).orderBy(desc(shortDeliveryReports.createdAt));
      const soRows = await tx.select().from(salesOrders).where(eq(salesOrders.companyId, cid)).orderBy(desc(salesOrders.createdAt));
      const soItemRows = await tx.select().from(salesOrderItems).innerJoin(salesOrders, eq(salesOrderItems.salesOrderId, salesOrders.id)).where(eq(salesOrders.companyId, cid));
      const invRows = await tx.select().from(salesInvoices).where(eq(salesInvoices.companyId, cid)).orderBy(desc(salesInvoices.createdAt));
      const poRows = await tx.select().from(purchases).where(eq(purchases.companyId, cid)).orderBy(desc(purchases.createdAt));
      const grnRows = await tx.select().from(goodsReceipts).where(eq(goodsReceipts.companyId, cid)).orderBy(desc(goodsReceipts.createdAt));
      const grnItemRows = await tx.select().from(goodsReceiptItems).innerJoin(goodsReceipts, eq(goodsReceiptItems.goodsReceiptId, goodsReceipts.id)).where(eq(goodsReceipts.companyId, cid));
      const returnRows = await tx.select().from(returns).where(eq(returns.companyId, cid)).orderBy(desc(returns.createdAt));
      const returnItemRows = await tx.select().from(returnItems).innerJoin(returns, eq(returnItems.returnId, returns.id)).where(eq(returns.companyId, cid));
      const balRows = await tx.select().from(inventoryBalances).where(eq(inventoryBalances.companyId, cid));
      const batchRows = await tx.select().from(stockBatches).where(eq(stockBatches.companyId, cid));
      const productRows = await tx.select().from(products).where(eq(products.companyId, cid));
      const vehicleRows = await tx.select().from(vehicles).where(eq(vehicles.companyId, cid));
      const employeeRows = await tx.select().from(employees).where(eq(employees.companyId, cid));
      const routeRows = await tx.select().from(routes).where(eq(routes.companyId, cid));
      const vanRunRows = await tx.select().from(vanDailyRuns).where(eq(vanDailyRuns.companyId, cid)).orderBy(desc(vanDailyRuns.runDate)).limit(60);
      const supplierRows = await tx.select().from(suppliers).where(eq(suppliers.companyId, cid));
      const customerRows = await tx.select().from(customers).where(eq(customers.companyId, cid));
      const distributorRows = await tx.select().from(distributors).where(eq(distributors.companyId, cid));

      // Enforce branch / distributor / salesman / customer isolation cleanly
      const visibleWarehouses = whRows.filter((w: any) => (!branchScoped || w.branchId === tenant.branchId));
      const allowedWhIds = new Set(
        visibleWarehouses
          .filter((w: any) => !filterWarehouseId || w.id === filterWarehouseId)
          .map((w: any) => w.id)
      );

      const permittedSmCustomers = callerSm
        ? await filterCustomersForSalesman(tx, cid, callerSm, customerRows)
        : [];
      const permittedSmCustIds = new Set(permittedSmCustomers.map((c: any) => c.id));

      let scopedOrders = soRows.filter((o: any) => (!branchScoped || o.branchId === tenant.branchId));
      if (distScoped) scopedOrders = scopedOrders.filter((o: any) => o.distributorId === tenant.distributorId);
      if (custScoped) scopedOrders = scopedOrders.filter((o: any) => o.customerId === tenant.customerId);
      if (callerSm) {
        scopedOrders = scopedOrders.filter((o: any) => {
          if (callerSm.distributorId && o.distributorId && o.distributorId !== callerSm.distributorId) return false;
          if (o.salesmanId === callerSm.id) {
            return !o.customerId || permittedSmCustIds.has(o.customerId);
          }
          return Boolean(o.customerId && permittedSmCustIds.has(o.customerId));
        });
      }
      const allowedSoIds = new Set(scopedOrders.map((o: any) => o.id));

      let scopedInvoices = invRows.filter((i: any) => (!branchScoped || i.branchId === tenant.branchId));
      if (distScoped) scopedInvoices = scopedInvoices.filter((i: any) => i.distributorId === tenant.distributorId);
      if (custScoped) scopedInvoices = scopedInvoices.filter((i: any) => i.customerId === tenant.customerId);
      if (callerSm) {
        scopedInvoices = scopedInvoices.filter((i: any) => {
          if (callerSm.distributorId && i.distributorId && i.distributorId !== callerSm.distributorId) return false;
          if (i.salesmanId === callerSm.id) {
            return !i.customerId || permittedSmCustIds.has(i.customerId);
          }
          return Boolean(i.customerId && permittedSmCustIds.has(i.customerId));
        });
      }
      const allowedInvIds = new Set(scopedInvoices.map((i: any) => i.id));

      const isExternalParty = distScoped || custScoped || smScoped;
      const scopedZones = isExternalParty ? [] : zoneRows.filter((z: any) => allowedWhIds.has(z.warehouseId));
      const scopedBins = isExternalParty ? [] : binRows.filter((b: any) => allowedWhIds.has(b.warehouseId));
      const scopedBinInv = isExternalParty ? [] : binInvRows.filter((bi: any) => allowedWhIds.has(bi.warehouseId));
      const scopedBinMovs = isExternalParty ? [] : binMovRows.filter((m: any) => allowedWhIds.has(m.warehouseId));
      const scopedPutAways = isExternalParty ? [] : putAwayRows.filter((p: any) => allowedWhIds.has(p.warehouseId));
      const scopedReservations = reservationRows.filter(
        (r: any) => allowedWhIds.has(r.warehouseId) && (!isExternalParty ? true : allowedSoIds.has(r.salesOrderId))
      );
      const scopedPickLists = pickListRows.filter((pl: any) => {
        if (!allowedWhIds.has(pl.warehouseId)) return false;
        if (isExternalParty) return pl.salesOrderId && allowedSoIds.has(pl.salesOrderId);
        return true;
      });
      const scopedPickIds = new Set(scopedPickLists.map((p: any) => p.id));
      const scopedPickItems = pickItemRows
        .filter((x: any) => scopedPickIds.has(x.pick_list_items.pickListId))
        .map((x: any) => x.pick_list_items);

      const scopedPackingSlips = packingSlipRows.filter((ps: any) => {
        if (!allowedWhIds.has(ps.warehouseId)) return false;
        if (isExternalParty) return ps.salesOrderId && allowedSoIds.has(ps.salesOrderId);
        return true;
      });
      const scopedSlipIds = new Set(scopedPackingSlips.map((s: any) => s.id));
      const scopedCartons = cartonRows.filter((c: any) => scopedSlipIds.has(c.packingSlipId));
      const scopedCartonIds = new Set(scopedCartons.map((c: any) => c.id));
      const scopedCartonItems = cartonItemRows
        .filter((x: any) => scopedCartonIds.has(x.packing_carton_items.cartonId))
        .map((x: any) => x.packing_carton_items);

      const scopedLoadingSheets = isExternalParty ? [] : loadingSheetRows.filter((ls: any) => allowedWhIds.has(ls.warehouseId));
      const scopedChallans = challanRows.filter((dc: any) => {
        if (!isExternalParty && dc.warehouseId && !allowedWhIds.has(dc.warehouseId)) return false;
        if (branchScoped && dc.branchId && dc.branchId !== tenant.branchId) return false;
        if (isExternalParty) {
          return (
            (dc.salesOrderId && allowedSoIds.has(dc.salesOrderId)) ||
            (dc.salesInvoiceId && allowedInvIds.has(dc.salesInvoiceId))
          );
        }
        return true;
      });
      const scopedChallanIds = new Set(scopedChallans.map((c: any) => c.id));
      const scopedChallanItems = challanItemRows.filter((ci: any) => scopedChallanIds.has(ci.deliveryChallanId));

      const scopedBackorders = backorderRows.filter((bo: any) => {
        if (!isExternalParty && !allowedWhIds.has(bo.warehouseId)) return false;
        if (isExternalParty) return allowedSoIds.has(bo.salesOrderId);
        return true;
      });
      const scopedShortReports = shortReportRows.filter((sr: any) => {
        if (!isExternalParty && sr.warehouseId && !allowedWhIds.has(sr.warehouseId)) return false;
        if (branchScoped && sr.branchId !== tenant.branchId) return false;
        if (isExternalParty) {
          return (sr.salesOrderId && allowedSoIds.has(sr.salesOrderId)) || (sr.salesInvoiceId && allowedInvIds.has(sr.salesInvoiceId));
        }
        return true;
      });

      const scopedBalances = isExternalParty ? [] : balRows.filter((b: any) => allowedWhIds.has(b.warehouseId));
      const batchMap = new Map<string, any>(batchRows.map((b: any) => [b.id, b]));
      const prodMap = new Map<string, any>(productRows.map((p: any) => [p.id, p]));
      const whMap = new Map<string, any>(whRows.map((w: any) => [w.id, w]));
      const zoneMap = new Map<string, any>(zoneRows.map((z: any) => [z.id, z]));
      const binMap = new Map<string, any>(binRows.map((b: any) => [b.id, b]));
      const distMap = new Map<string, any>(distributorRows.map((d: any) => [d.id, d]));

      const today = todayIsoPKT();
      const nearCutoff = new Date(Date.now() + 5 * 60 * 60 * 1000 + 30 * 86_400_000).toISOString().slice(0, 10);

      // Enriched warehouse batch stock for FEFO / Batch picking UI
      let warehouseStockBatches: any[] = [];
      if (!isExternalParty) {
        warehouseStockBatches = scopedBalances
          .filter((b: any) => Number(b.availableQty) > 0 || Number(b.reservedQty) > 0)
          .map((bal: any) => {
            const batch: any = batchMap.get(bal.batchId);
            const prod: any = prodMap.get(bal.productId);
            const wh: any = whMap.get(bal.warehouseId);
            const expired = isBatchExpired(batch?.expiryDate, today);
            const nearExpiry = Boolean(batch?.expiryDate && !expired && String(batch.expiryDate).slice(0, 10) <= nearCutoff);
            const entry: any = {
              balanceId: bal.id,
              warehouseId: bal.warehouseId,
              warehouseName: wh?.name || 'Warehouse',
              productId: bal.productId,
              productName: prod?.name || 'Product',
              sku: prod?.sku || '',
              batchId: bal.batchId,
              batchNumber: batch?.batchNumber || 'N/A',
              expiryDate: batch?.expiryDate || null,
              availableQty: Number(bal.availableQty || 0),
              reservedQty: Number(bal.reservedQty || 0),
              damagedQty: Number(bal.damagedQty || 0),
              isExpired: expired,
              isNearExpiry: nearExpiry,
            };
            if (showCosts) entry.unitCost = Number(batch?.unitCost || 0);
            return entry;
          })
          .sort((a: any, b: any) => String(a.expiryDate || '9999-12-31').localeCompare(String(b.expiryDate || '9999-12-31')));
      }

      // Un-put-away GRNs & Approved Returns queue
      const putAwayByGrnProdBatch = new Map<string, number>();
      const putAwayByRetProdBatch = new Map<string, number>();
      for (const t of scopedPutAways) {
        if (t.status === 'CANCELLED') continue;
        if (t.goodsReceiptId) {
          const k = `${t.goodsReceiptId}:${t.productId}:${t.batchId}`;
          putAwayByGrnProdBatch.set(k, round3((putAwayByGrnProdBatch.get(k) || 0) + Number(t.totalReceivedQty || 0)));
        }
        if (t.returnId) {
          const k = `${t.returnId}:${t.productId}:${t.batchId}`;
          putAwayByRetProdBatch.set(k, round3((putAwayByRetProdBatch.get(k) || 0) + Number(t.totalReceivedQty || 0)));
        }
      }

      const grnReceivingQueue: any[] = [];
      for (const gi of grnItemRows) {
        const grn = gi.goods_receipts;
        const item = gi.goods_receipt_items;
        if (!allowedWhIds.has(grn.warehouseId)) continue;
        const matchedBatch = batchRows.find(
          (b: any) => b.productId === item.productId && b.batchNumber === item.batchNumber
        );
        if (!matchedBatch) continue;
        const tasked = putAwayByGrnProdBatch.get(`${grn.id}:${item.productId}:${matchedBatch.id}`) || 0;
        const remainingForTask = round3(Number(item.receivedBaseQty || 0) - tasked);
        if (remainingForTask > 0.001) {
          grnReceivingQueue.push({
            sourceType: 'GRN',
            sourceId: grn.id,
            sourceNumber: grn.grnNumber,
            sourceDate: grn.receivedDate,
            warehouseId: grn.warehouseId,
            branchId: grn.branchId,
            productId: item.productId,
            productName: prodMap.get(item.productId)?.name || 'Product',
            batchId: matchedBatch.id,
            batchNumber: matchedBatch.batchNumber,
            expiryDate: matchedBatch.expiryDate,
            receivedQty: Number(item.receivedBaseQty),
            unassignedQty: remainingForTask,
          });
        }
      }

      const returnReceivingQueue: any[] = [];
      for (const ri of returnItemRows) {
        const ret = ri.returns;
        const item = ri.return_items;
        if (!allowedWhIds.has(ret.warehouseId) || ret.status !== 'APPROVED' || ret.returnType === 'PURCHASE_RETURN') continue;
        const tasked = putAwayByRetProdBatch.get(`${ret.id}:${item.productId}:${item.batchId}`) || 0;
        const remainingForTask = round3(Number(item.qtyBaseUnits || 0) - tasked);
        if (remainingForTask > 0.001) {
          const b: any = batchMap.get(item.batchId);
          returnReceivingQueue.push({
            sourceType: 'RETURN',
            sourceId: ret.id,
            sourceNumber: ret.returnNumber,
            sourceDate: ret.createdAt,
            warehouseId: ret.warehouseId,
            branchId: ret.branchId,
            productId: item.productId,
            productName: prodMap.get(item.productId)?.name || 'Product',
            batchId: item.batchId,
            batchNumber: b?.batchNumber || 'N/A',
            expiryDate: b?.expiryDate || null,
            receivedQty: Number(item.qtyBaseUnits),
            unassignedQty: remainingForTask,
          });
        }
      }

      // Bin occupancy enrichment
      const binOccupiedMap = new Map<string, number>();
      for (const bi of scopedBinInv) {
        binOccupiedMap.set(bi.binId, round3((binOccupiedMap.get(bi.binId) || 0) + Number(bi.qtyBaseUnits || 0)));
      }
      const enrichedBins = scopedBins.map((b: any) => {
        const occ = binOccupiedMap.get(b.id) || 0;
        const maxC = Number(b.maxCapacityQty || 0);
        return {
          ...b,
          zoneName: zoneMap.get(b.zoneId)?.name || '',
          zoneCode: zoneMap.get(b.zoneId)?.zoneCode || '',
          warehouseName: whMap.get(b.warehouseId)?.name || '',
          occupiedQty: occ,
          utilizationPct: maxC > 0 ? round2((occ / maxC) * 100) : 0,
        };
      });

      const enrichedBinInventory = scopedBinInv
        .filter((bi: any) => Number(bi.qtyBaseUnits) > 0 || Number(bi.reservedQtyBaseUnits) > 0)
        .map((bi: any) => {
          const b: any = binMap.get(bi.binId);
          const batch: any = batchMap.get(bi.batchId);
          const prod: any = prodMap.get(bi.productId);
          return {
            ...bi,
            binCode: b?.binCode || '',
            rackCode: b?.rackCode || '',
            zoneCode: b ? zoneMap.get(b.zoneId)?.zoneCode || '' : '',
            warehouseName: whMap.get(bi.warehouseId)?.name || '',
            productName: prod?.name || '',
            sku: prod?.sku || '',
            batchNumber: batch?.batchNumber || '',
            expiryDate: batch?.expiryDate || null,
            isExpired: isBatchExpired(batch?.expiryDate, today),
          };
        });

      // Performance Analytics
      const totalCapacity = scopedBins.filter((b: any) => b.isActive).reduce((s: number, b: any) => s + Number(b.maxCapacityQty || 0), 0);
      const totalBinUnits = scopedBinInv.reduce((s: number, bi: any) => s + Number(bi.qtyBaseUnits || 0), 0);
      const binUtilizationPct = totalCapacity > 0 ? round2((totalBinUnits / totalCapacity) * 100) : 0;

      const pendingPutAways = scopedPutAways.filter((t: any) => t.status === 'PENDING' || t.status === 'PARTIAL');
      const activeRes = scopedReservations.filter((r: any) => r.status === 'ACTIVE' || r.status === 'PARTIAL');
      const totalReservedUnits = activeRes.reduce(
        (s: number, r: any) => s + Math.max(0, Number(r.reservedBaseQty) - Number(r.fulfilledBaseQty) - Number(r.releasedBaseQty)),
        0
      );

      const finalizedChallans = scopedChallans.filter((c: any) =>
        ['DELIVERED', 'PARTIAL_DELIVERED', 'SHORT_DELIVERED'].includes(c.status)
      );
      const fullDeliveredChallans = scopedChallans.filter((c: any) => c.status === 'DELIVERED');
      const totalDispQty = finalizedChallans.reduce((s: number, c: any) => s + Number(c.dispatchedQtyTotal || 0), 0);
      const totalShortQty = finalizedChallans.reduce((s: number, c: any) => s + Number(c.shortQtyTotal || 0), 0);

      const orderFulfillmentRatePct =
        scopedOrders.length > 0
          ? round2(
              (scopedOrders.filter((o: any) => ['DISPATCHED', 'DELIVERED', 'INVOICED'].includes(o.status)).length /
                scopedOrders.length) *
                100
            )
          : 0;
      const onTimeDeliveryRatePct =
        finalizedChallans.length > 0 ? round2((fullDeliveredChallans.length / finalizedChallans.length) * 100) : 0;
      const shortDeliveryRatePct = totalDispQty > 0 ? round2((totalShortQty / totalDispQty) * 100) : 0;

      const analytics = {
        totalZones: scopedZones.length,
        totalBins: scopedBins.length,
        activeBins: scopedBins.filter((b: any) => b.isActive).length,
        totalBinUnits: round3(totalBinUnits),
        binUtilizationPct,
        pendingPutAwayCount: pendingPutAways.length,
        pendingPutAwayQty: round3(pendingPutAways.reduce((s: number, t: any) => s + Number(t.pendingQty || 0), 0)),
        unputawayReceivingCount: isExternalParty ? 0 : grnReceivingQueue.length + returnReceivingQueue.length,
        activeReservationsCount: activeRes.length,
        totalReservedUnits: round3(totalReservedUnits),
        openPickListsCount: scopedPickLists.filter((p: any) => ['DRAFT', 'IN_PROGRESS', 'PARTIAL_PICKED'].includes(p.status)).length,
        packedSlipsCount: scopedPackingSlips.filter((p: any) => p.status === 'PACKED' || p.status === 'LOADED').length,
        activeLoadingSheetsCount: scopedLoadingSheets.filter((l: any) => l.status !== 'COMPLETED' && l.status !== 'CANCELLED').length,
        openBackordersCount: scopedBackorders.filter((b: any) => b.status === 'OPEN' || b.status === 'PARTIAL').length,
        openBackorderQty: round3(
          scopedBackorders
            .filter((b: any) => b.status === 'OPEN' || b.status === 'PARTIAL')
            .reduce((s: number, b: any) => s + Number(b.pendingQty || 0), 0)
        ),
        totalChallansCount: scopedChallans.length,
        deliveredChallansCount: fullDeliveredChallans.length,
        partialShortChallansCount: scopedChallans.filter((c: any) =>
          ['PARTIAL_DELIVERED', 'SHORT_DELIVERED'].includes(c.status)
        ).length,
        openShortReportsCount: scopedShortReports.filter((r: any) => r.resolutionStatus === 'OPEN').length,
        orderFulfillmentRatePct,
        onTimeDeliveryRatePct,
        shortDeliveryRatePct,
        nearExpiryBatchCount: warehouseStockBatches.filter((b: any) => b.isNearExpiry && b.availableQty > 0).length,
        expiredBlockedBatchCount: warehouseStockBatches.filter((b: any) => b.isExpired && b.availableQty > 0).length,
      };

      const pendingPurchaseOrders = poRows.filter(
        (p: any) =>
          ['PO_ISSUED', 'APPROVED'].includes(p.status) &&
          allowedWhIds.has(p.warehouseId) &&
          (!branchScoped || p.branchId === tenant.branchId)
      );

      const scopedSoItems = soItemRows
        .filter((x: any) => allowedSoIds.has(x.sales_orders.id))
        .map((x: any) => x.sales_order_items);

      return {
        analytics,
        zones: scopedZones,
        bins: enrichedBins,
        binInventory: enrichedBinInventory,
        binMovements: scopedBinMovs,
        putAwayTasks: scopedPutAways,
        receivingQueue: isExternalParty ? [] : [...grnReceivingQueue, ...returnReceivingQueue],
        pendingPurchaseOrders: isExternalParty ? [] : pendingPurchaseOrders,
        reservations: scopedReservations,
        pickLists: scopedPickLists,
        pickListItems: scopedPickItems,
        packingSlips: scopedPackingSlips,
        cartons: scopedCartons,
        cartonItems: scopedCartonItems,
        loadingSheets: isExternalParty ? [] : scopedLoadingSheets,
        challans: scopedChallans,
        challanItems: scopedChallanItems,
        backorders: scopedBackorders,
        shortDeliveryReports: scopedShortReports,
        warehouseStockBatches,
        salesOrders: scopedOrders,
        salesOrderItems: scopedSoItems,
        salesInvoices: showCosts
          ? scopedInvoices
          : scopedInvoices.map(({ cogsTotal: _c, ...rest }: any) => rest),
        lookups: {
          branches: branchRows.filter((b: any) => !branchScoped || b.id === tenant.branchId),
          warehouses: isExternalParty ? [] : visibleWarehouses,
          products: productRows.map((p: any) => sanitizeProductForTenant(tenant, p)),
          vehicles: callerSm
            ? vehicleRows.filter((v: any) => v.assignedSalesmanId === callerSm.id)
            : isExternalParty
              ? []
              : vehicleRows.filter((v: any) => !branchScoped || v.branchId === tenant.branchId),
          drivers: isExternalParty ? [] : employeeRows.filter((e: any) => !branchScoped || e.branchId === tenant.branchId),
          routes: callerSm
            ? routeRows.filter((r: any) => r.salesmanId === callerSm.id)
            : isExternalParty
              ? []
              : routeRows.filter((r: any) => !branchScoped || r.branchId === tenant.branchId),
          vanRuns: callerSm
            ? vanRunRows.filter((vr: any) => vr.salesmanId === callerSm.id)
            : isExternalParty
              ? []
              : vanRunRows.filter((vr: any) => !branchScoped || vr.branchId === tenant.branchId),
          suppliers: isExternalParty ? [] : supplierRows,
          customers: custScoped
            ? customerRows.filter((c: any) => c.id === tenant.customerId)
            : distScoped
              ? customerRows.filter((c: any) => c.distributorId === tenant.distributorId)
              : callerSm
                ? permittedSmCustomers
                : customerRows.filter((c: any) => !branchScoped || c.branchId === tenant.branchId),
          distributors: custScoped
            ? []
            : distScoped
              ? distributorRows.filter((d: any) => d.id === tenant.distributorId)
              : callerSm
                ? callerSm.distributorId
                  ? distributorRows.filter((d: any) => d.id === callerSm.distributorId)
                  : []
                : distributorRows.filter((d: any) => !branchScoped || d.branchId === tenant.branchId),
        },
      };
    });

    res.json(payload);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load warehouse and logistics overview.');
  }
});

// ============================================================================
// 2. WAREHOUSE ZONES, RACKS, BINS & BIN TRANSFERS
// ============================================================================

router.post('/logistics/zones', requirePermission('logistics', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      warehouseId: z.string().uuid(),
      zoneCode: z.string().min(2).max(24),
      name: z.string().min(2),
      zoneType: z
        .enum(['RECEIVING', 'BULK_STORAGE', 'PICK_FACE', 'COLD_CHAIN', 'QUARANTINE', 'DISPATCH_STAGING'])
        .default('BULK_STORAGE'),
      temperatureMinC: z.coerce.number().optional().nullable(),
      temperatureMaxC: z.coerce.number().optional().nullable(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const created = await withTenantTx(tenant, async (tx) => {
      const wh = await assertCompanyRecord<any>(tx, warehouses, d.warehouseId, tenant.companyId, 'Warehouse');
      assertBranchAccess(tenant, wh.branchId, 'warehouse zone');

      const [zone] = await tx
        .insert(warehouseZones)
        .values({
          companyId: tenant.companyId,
          warehouseId: wh.id,
          zoneCode: d.zoneCode.trim().toUpperCase(),
          name: d.name.trim(),
          zoneType: d.zoneType,
          temperatureMinC: d.temperatureMinC !== undefined && d.temperatureMinC !== null ? d.temperatureMinC.toFixed(1) : null,
          temperatureMaxC: d.temperatureMaxC !== undefined && d.temperatureMaxC !== null ? d.temperatureMaxC.toFixed(1) : null,
        })
        .returning();
      return zone;
    });

    await writeAuditLog({ tenant, entityType: 'WAREHOUSE_ZONE', entityId: created.id, action: 'CREATE', newValues: created });
    res.status(201).json(created);
  } catch (error) {
    sendRouteError(res, error, 'Failed to create warehouse zone.');
  }
});

router.patch('/logistics/zones/:id', requirePermission('logistics', 'edit'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      name: z.string().min(2).optional(),
      zoneType: z.enum(['RECEIVING', 'BULK_STORAGE', 'PICK_FACE', 'COLD_CHAIN', 'QUARANTINE', 'DISPATCH_STAGING']).optional(),
      isActive: z.boolean().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const updated = await withTenantTx(tenant, async (tx) => {
      const zone = await assertCompanyRecord<any>(tx, warehouseZones, req.params.id, tenant.companyId, 'Warehouse zone');
      const wh = await assertCompanyRecord<any>(tx, warehouses, zone.warehouseId, tenant.companyId, 'Warehouse');
      assertBranchAccess(tenant, wh.branchId, 'warehouse zone');

      const [row] = await tx
        .update(warehouseZones)
        .set({ ...parsed.data, updatedAt: new Date() })
        .where(eq(warehouseZones.id, zone.id))
        .returning();
      return row;
    });

    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Failed to update warehouse zone.');
  }
});

router.post('/logistics/bins', requirePermission('logistics', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      warehouseId: z.string().uuid(),
      zoneId: z.string().uuid(),
      aisleCode: z.string().min(1).default('A1'),
      rackCode: z.string().min(1),
      shelfLevel: z.string().min(1).default('L1'),
      binCode: z.string().min(2).max(32),
      locationBarcode: z.string().optional().nullable(),
      binType: z.enum(['PALLET', 'SHELF', 'FLOOR', 'COLD_BOX', 'QUARANTINE']).default('PALLET'),
      maxCapacityQty: z.coerce.number().positive().default(1000),
      maxWeightKg: z.coerce.number().positive().default(1500),
      isPickable: z.boolean().default(true),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const created = await withTenantTx(tenant, async (tx) => {
      const wh = await assertCompanyRecord<any>(tx, warehouses, d.warehouseId, tenant.companyId, 'Warehouse');
      assertBranchAccess(tenant, wh.branchId, 'warehouse bin');
      const zone = await assertCompanyRecord<any>(tx, warehouseZones, d.zoneId, tenant.companyId, 'Warehouse zone');
      if (zone.warehouseId !== wh.id) {
        throw new HttpError(400, 'Selected zone does not belong to selected warehouse.');
      }

      const binCodeNorm = d.binCode.trim().toUpperCase();
      const [bin] = await tx
        .insert(warehouseBins)
        .values({
          companyId: tenant.companyId,
          warehouseId: wh.id,
          zoneId: zone.id,
          aisleCode: d.aisleCode.trim().toUpperCase(),
          rackCode: d.rackCode.trim().toUpperCase(),
          shelfLevel: d.shelfLevel.trim().toUpperCase(),
          binCode: binCodeNorm,
          locationBarcode: d.locationBarcode?.trim() || `${wh.code}-${binCodeNorm}`,
          binType: d.binType,
          maxCapacityQty: d.maxCapacityQty.toFixed(3),
          maxWeightKg: d.maxWeightKg.toFixed(2),
          isPickable: d.isPickable,
        })
        .returning();
      return bin;
    });

    await writeAuditLog({ tenant, entityType: 'WAREHOUSE_BIN', entityId: created.id, action: 'CREATE', newValues: created });
    res.status(201).json(created);
  } catch (error) {
    sendRouteError(res, error, 'Failed to create rack/bin location.');
  }
});

router.patch('/logistics/bins/:id', requirePermission('logistics', 'edit'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      maxCapacityQty: z.coerce.number().positive().optional(),
      maxWeightKg: z.coerce.number().positive().optional(),
      isPickable: z.boolean().optional(),
      isActive: z.boolean().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const updated = await withTenantTx(tenant, async (tx) => {
      const bin = await assertCompanyRecord<any>(tx, warehouseBins, req.params.id, tenant.companyId, 'Warehouse bin');
      const wh = await assertCompanyRecord<any>(tx, warehouses, bin.warehouseId, tenant.companyId, 'Warehouse');
      assertBranchAccess(tenant, wh.branchId, 'warehouse bin');

      const patch: any = { updatedAt: new Date() };
      if (parsed.data.maxCapacityQty !== undefined) patch.maxCapacityQty = parsed.data.maxCapacityQty.toFixed(3);
      if (parsed.data.maxWeightKg !== undefined) patch.maxWeightKg = parsed.data.maxWeightKg.toFixed(2);
      if (parsed.data.isPickable !== undefined) patch.isPickable = parsed.data.isPickable;
      if (parsed.data.isActive !== undefined) patch.isActive = parsed.data.isActive;

      const [row] = await tx.update(warehouseBins).set(patch).where(eq(warehouseBins.id, bin.id)).returning();
      return row;
    });
    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Failed to update bin location.');
  }
});

router.post('/logistics/bin-transfers', requirePermission('logistics', 'edit'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      fromBinId: z.string().uuid(),
      toBinId: z.string().uuid(),
      productId: z.string().uuid(),
      batchId: z.string().uuid(),
      qtyBaseUnits: z.coerce.number().positive(),
      notes: z.string().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    if (d.fromBinId === d.toBinId) {
      return res.status(400).json({ error: 'Source and destination bins must be different.' });
    }

    const result = await withTenantTx(tenant, async (tx) => {
      const fromBin = await assertCompanyRecord<any>(tx, warehouseBins, d.fromBinId, tenant.companyId, 'Source bin');
      const toBin = await assertCompanyRecord<any>(tx, warehouseBins, d.toBinId, tenant.companyId, 'Target bin');
      if (fromBin.warehouseId !== toBin.warehouseId) {
        throw new HttpError(400, 'Bin-to-bin transfer must happen within the same warehouse.');
      }
      const wh = await assertCompanyRecord<any>(tx, warehouses, fromBin.warehouseId, tenant.companyId, 'Warehouse');
      assertBranchAccess(tenant, wh.branchId, 'bin transfer');
      if (!toBin.isActive) throw new HttpError(400, `Target bin ${toBin.binCode} is inactive.`);

      const [srcInv] = await tx
        .select()
        .from(binInventory)
        .where(and(eq(binInventory.binId, fromBin.id), eq(binInventory.productId, d.productId), eq(binInventory.batchId, d.batchId)))
        .for('update');
      if (!srcInv) throw new HttpError(404, 'Stock batch not found in source bin.');

      const freeSrc = round3(Number(srcInv.qtyBaseUnits) - Number(srcInv.reservedQtyBaseUnits));
      const qty = round3(d.qtyBaseUnits);
      if (qty > freeSrc + 0.001) {
        throw new HttpError(400, `Insufficient unreserved bin stock in ${fromBin.binCode}. Available: ${freeSrc}`);
      }

      // Capacity check on target bin
      const targetRows = await tx.select({ q: binInventory.qtyBaseUnits }).from(binInventory).where(eq(binInventory.binId, toBin.id));
      const targetOcc = targetRows.reduce((s: number, r: any) => s + Number(r.q || 0), 0);
      const maxCap = Number(toBin.maxCapacityQty || 0);
      if (maxCap > 0 && targetOcc + qty > maxCap + 0.001) {
        throw new HttpError(400, `Target bin ${toBin.binCode} capacity exceeded.`);
      }

      await tx
        .update(binInventory)
        .set({ qtyBaseUnits: round3(Number(srcInv.qtyBaseUnits) - qty).toFixed(3), updatedAt: new Date() })
        .where(eq(binInventory.id, srcInv.id));

      const [dstInv] = await tx
        .select()
        .from(binInventory)
        .where(and(eq(binInventory.binId, toBin.id), eq(binInventory.productId, d.productId), eq(binInventory.batchId, d.batchId)))
        .for('update');

      if (dstInv) {
        await tx
          .update(binInventory)
          .set({ qtyBaseUnits: round3(Number(dstInv.qtyBaseUnits) + qty).toFixed(3), updatedAt: new Date() })
          .where(eq(binInventory.id, dstInv.id));
      } else {
        await tx.insert(binInventory).values({
          companyId: tenant.companyId,
          warehouseId: fromBin.warehouseId,
          binId: toBin.id,
          productId: d.productId,
          batchId: d.batchId,
          qtyBaseUnits: qty.toFixed(3),
          reservedQtyBaseUnits: '0.000',
        });
      }

      await recordBinMovement(tx, {
        companyId: tenant.companyId,
        warehouseId: fromBin.warehouseId,
        fromBinId: fromBin.id,
        toBinId: toBin.id,
        productId: d.productId,
        batchId: d.batchId,
        movementType: 'BIN_TRANSFER',
        qtyBaseUnits: qty,
        referenceType: 'BIN_TRANSFER',
        referenceId: `${fromBin.binCode}->${toBin.binCode}`,
        notes: d.notes || `Moved ${qty} units from ${fromBin.binCode} to ${toBin.binCode}`,
        createdBy: tenant.userId,
      });

      return { fromBinCode: fromBin.binCode, toBinCode: toBin.binCode, movedQty: qty };
    });

    res.status(201).json(result);
  } catch (error) {
    sendRouteError(res, error, 'Failed to transfer stock between bins.');
  }
});

// ============================================================================
// 3. GOODS RECEIVING & PUT-AWAY MANAGEMENT
// ============================================================================

router.post('/logistics/receiving/grn', requirePermission('logistics', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      purchaseId: z.string().uuid(),
      supplierInvoiceNo: z.string().min(2),
      receivedDate: z.string(),
      batchNumber: z.string().min(2),
      expiryDate: z.string().optional().nullable(),
      targetZoneId: z.string().uuid().optional().nullable(),
      targetBinId: z.string().uuid().optional().nullable(),
      autoCompletePutAway: z.boolean().default(false),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const result = await withTenantTx(tenant, async (tx) => {
      const [po] = await tx
        .select()
        .from(purchases)
        .where(and(eq(purchases.id, d.purchaseId), eq(purchases.companyId, tenant.companyId)))
        .for('update');
      if (!po) throw new HttpError(404, 'Purchase order not found.');
      assertBranchAccess(tenant, po.branchId, 'goods receiving');
      if (po.status === 'RECEIVED') throw new HttpError(409, 'Purchase order has already been received.');
      if (!['PO_ISSUED', 'APPROVED'].includes(po.status)) {
        throw new HttpError(400, `Purchase order must be approved/issued before receiving (current: ${po.status}).`);
      }

      const items = await tx.select().from(purchaseItems).where(eq(purchaseItems.purchaseId, po.id));
      const [sup] = await tx
        .select()
        .from(suppliers)
        .where(and(eq(suppliers.id, po.supplierId), eq(suppliers.companyId, tenant.companyId)))
        .for('update');

      const invAccount = await getControlAccount(tx, tenant.companyId, 'INVENTORY');
      const taxAccount = await getControlAccount(tx, tenant.companyId, 'TAX_PAYABLE');
      const apAccount = await getControlAccount(tx, tenant.companyId, 'AP');

      const subtotalAmt = Number(po.subtotal);
      const taxAmt = Number(po.taxTotal);
      const netAmt = Number(po.netTotal);

      const jeLines: any[] = [
        { accountId: invAccount.id, debit: subtotalAmt, credit: 0, narration: `Inventory received (excl. GST) on ${po.poNumber}` },
      ];
      if (taxAmt > 0) {
        jeLines.push({ accountId: taxAccount.id, debit: taxAmt, credit: 0, narration: `Input GST Credit on ${po.poNumber}` });
      }
      jeLines.push({
        accountId: apAccount.id,
        partyType: 'SUPPLIER',
        partyId: po.supplierId,
        debit: 0,
        credit: netAmt,
        narration: `Payable to ${sup?.name || 'Supplier'}`,
      });

      const je = await postJournalEntry(tx, {
        companyId: tenant.companyId,
        branchId: po.branchId,
        voucherType: 'PURCHASE',
        entryDate: d.receivedDate,
        description: `Warehouse GRN for ${po.poNumber} (${sup?.name || 'Supplier'})`,
        referenceType: 'GOODS_RECEIPT',
        referenceId: po.id,
        createdBy: tenant.userId,
        lines: jeLines,
      });

      const grnNumber = `GRN-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`;
      const [createdGrn] = await tx
        .insert(goodsReceipts)
        .values({
          companyId: tenant.companyId,
          branchId: po.branchId,
          purchaseId: po.id,
          warehouseId: po.warehouseId,
          grnNumber,
          receivedDate: d.receivedDate,
          supplierInvoiceNo: d.supplierInvoiceNo,
          totalAmount: po.netTotal,
          journalEntryId: je.id,
          createdBy: tenant.userId,
        })
        .returning();

      const tasksCreated: any[] = [];
      for (const item of items) {
        const baseQty = Number(item.baseQty);
        const preTaxLine = round2(Number(item.lineTotal) - Number(item.taxAmount));
        const unitCostBase = preTaxLine / (baseQty || 1);

        await tx.insert(goodsReceiptItems).values({
          goodsReceiptId: createdGrn.id,
          productId: item.productId,
          batchNumber: d.batchNumber,
          expiryDate: d.expiryDate ?? null,
          receivedBaseQty: baseQty.toFixed(3),
          unitCostBase: unitCostBase.toFixed(4),
        });

        await tx.update(purchaseItems).set({ receivedBaseQty: baseQty.toFixed(3) }).where(eq(purchaseItems.id, item.id));

        const stockRes = await recordStockIn(tx, {
          companyId: tenant.companyId,
          warehouseId: po.warehouseId,
          productId: item.productId,
          batchNumber: d.batchNumber,
          expiryDate: d.expiryDate ?? null,
          qtyBaseUnits: baseQty,
          unitCostBase,
          movementType: 'PURCHASE_IN',
          referenceType: 'GRN',
          referenceId: createdGrn.id,
          notes: `Warehouse GRN against ${po.poNumber}`,
          createdBy: tenant.userId,
        });

        const [paTask] = await tx
          .insert(putAwayTasks)
          .values({
            companyId: tenant.companyId,
            branchId: po.branchId,
            warehouseId: po.warehouseId,
            taskNumber: `PA-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`,
            sourceType: 'GRN',
            goodsReceiptId: createdGrn.id,
            productId: item.productId,
            batchId: stockRes.batch.id,
            totalReceivedQty: baseQty.toFixed(3),
            putAwayQty: '0.000',
            pendingQty: baseQty.toFixed(3),
            targetZoneId: d.targetZoneId ?? null,
            targetBinId: d.targetBinId ?? null,
            status: 'PENDING',
            notes: `Inbound receiving from ${grnNumber}`,
            createdBy: tenant.userId,
          })
          .returning();

        if (d.autoCompletePutAway && d.targetBinId) {
          const confirmed = await confirmPutAwayTask(tx, {
            companyId: tenant.companyId,
            taskId: paTask.id,
            targetBinId: d.targetBinId,
            putAwayQty: baseQty,
            actorId: tenant.userId,
          });
          tasksCreated.push(confirmed.task);
        } else {
          tasksCreated.push(paTask);
        }
      }

      await tx.update(purchases).set({ status: 'RECEIVED', updatedAt: new Date() }).where(eq(purchases.id, po.id));

      if (sup) {
        await tx
          .update(suppliers)
          .set({ currentBalance: round2(Number(sup.currentBalance) + netAmt).toFixed(2), updatedAt: new Date() })
          .where(eq(suppliers.id, sup.id));
      }

      await tx.insert(taxRecords).values({
        companyId: tenant.companyId,
        invoiceType: 'PURCHASE',
        invoiceId: createdGrn.id,
        invoiceNumber: d.supplierInvoiceNo,
        partyName: sup?.name || 'Supplier',
        ntn: sup?.ntn ?? null,
        strn: sup?.strn ?? null,
        taxableAmount: po.subtotal,
        gstRate: '18.00',
        gstAmount: po.taxTotal,
        periodMonth: d.receivedDate.slice(0, 7),
      });

      return { grn: createdGrn, putAwayTasks: tasksCreated };
    });

    await writeAuditLog({ tenant, entityType: 'GOODS_RECEIPT', entityId: result.grn.id, action: 'LOGISTICS_GRN', newValues: result });
    res.status(201).json(result);
  } catch (error) {
    sendRouteError(res, error, 'Failed to receive goods into warehouse.');
  }
});

router.post('/logistics/put-away-tasks', requirePermission('logistics', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      warehouseId: z.string().uuid(),
      sourceType: z.enum(['GRN', 'RETURN', 'MANUAL_RECEIVING', 'TRANSFER_IN']).default('GRN'),
      goodsReceiptId: z.string().uuid().optional().nullable(),
      returnId: z.string().uuid().optional().nullable(),
      productId: z.string().uuid(),
      batchId: z.string().uuid(),
      totalReceivedQty: z.coerce.number().positive(),
      targetZoneId: z.string().uuid().optional().nullable(),
      targetBinId: z.string().uuid().optional().nullable(),
      notes: z.string().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const created = await withTenantTx(tenant, async (tx) => {
      const wh = await assertCompanyRecord<any>(tx, warehouses, d.warehouseId, tenant.companyId, 'Warehouse');
      assertBranchAccess(tenant, wh.branchId, 'put-away task');
      await assertCompanyRecord(tx, products, d.productId, tenant.companyId, 'Product');
      await assertCompanyRecord(tx, stockBatches, d.batchId, tenant.companyId, 'Batch');

      if (d.goodsReceiptId) {
        await assertCompanyRecord(tx, goodsReceipts, d.goodsReceiptId, tenant.companyId, 'Goods receipt');
      }
      if (d.returnId) {
        await assertCompanyRecord(tx, returns, d.returnId, tenant.companyId, 'Return');
      }

      const [task] = await tx
        .insert(putAwayTasks)
        .values({
          companyId: tenant.companyId,
          branchId: wh.branchId,
          warehouseId: wh.id,
          taskNumber: `PA-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`,
          sourceType: d.sourceType,
          goodsReceiptId: d.goodsReceiptId ?? null,
          returnId: d.returnId ?? null,
          productId: d.productId,
          batchId: d.batchId,
          totalReceivedQty: d.totalReceivedQty.toFixed(3),
          putAwayQty: '0.000',
          pendingQty: d.totalReceivedQty.toFixed(3),
          targetZoneId: d.targetZoneId ?? null,
          targetBinId: d.targetBinId ?? null,
          status: 'PENDING',
          notes: d.notes ?? null,
          createdBy: tenant.userId,
        })
        .returning();
      return task;
    });

    res.status(201).json(created);
  } catch (error) {
    sendRouteError(res, error, 'Failed to create put-away task.');
  }
});

router.post('/logistics/put-away-tasks/:id/confirm', requirePermission('logistics', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      targetBinId: z.string().uuid(),
      putAwayQty: z.coerce.number().positive(),
      notes: z.string().optional(),
      idempotencyKey: z.string().min(4).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const result = await withTenantTx(tenant, async (tx) => {
      const existingTask = await assertCompanyRecord<any>(tx, putAwayTasks, req.params.id, tenant.companyId, 'Put-away task');
      assertBranchAccess(tenant, existingTask.branchId, 'put-away task');
      return await confirmPutAwayTask(tx, {
        companyId: tenant.companyId,
        taskId: existingTask.id,
        targetBinId: d.targetBinId,
        putAwayQty: d.putAwayQty,
        notes: d.notes ?? null,
        actorId: tenant.userId,
        idempotencyKey: d.idempotencyKey ?? null,
      });
    });

    if (!result.deduplicated) {
      await writeAuditLog({
        tenant,
        entityType: 'PUT_AWAY_TASK',
        entityId: result.task.id,
        action: 'CONFIRM_PUTAWAY',
        newValues: result.task,
      });
    }
    res.json(result);
  } catch (error) {
    sendRouteError(res, error, 'Failed to confirm put-away.');
  }
});

// ============================================================================
// 4. ORDER STOCK RESERVATION (APPROVED ORDERS)
// ============================================================================

router.post('/logistics/orders/:id/reserve', requirePermission('logistics', 'approve'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const approveIfPending = Boolean(req.body?.approveIfPending);

    const result = await withTenantTx(tenant, async (tx) => {
      const so = await assertCompanyRecord<any>(tx, salesOrders, req.params.id, tenant.companyId, 'Sales order');
      assertBranchAccess(tenant, so.branchId, 'order stock reservation');
      return await reserveOrderStockFEFO(tx, {
        companyId: tenant.companyId,
        salesOrderId: so.id,
        actorId: tenant.userId,
        approveIfPending,
      });
    });

    await writeAuditLog({ tenant, entityType: 'SALES_ORDER', entityId: req.params.id, action: 'RESERVE_STOCK_FEFO', newValues: result });
    res.status(201).json(result);
  } catch (error) {
    sendRouteError(res, error, 'Failed to reserve order stock.');
  }
});

router.post('/logistics/orders/:id/release-reservation', requirePermission('logistics', 'approve'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const releasedQty = await withTenantTx(tenant, async (tx) => {
      const so = await assertCompanyRecord<any>(tx, salesOrders, req.params.id, tenant.companyId, 'Sales order');
      assertBranchAccess(tenant, so.branchId, 'release stock reservation');
      return await releaseOrderReservations(tx, {
        companyId: tenant.companyId,
        salesOrderId: so.id,
        mode: 'RELEASE_CANCEL',
      });
    });

    await writeAuditLog({ tenant, entityType: 'SALES_ORDER', entityId: req.params.id, action: 'RELEASE_RESERVATION', newValues: { releasedQty } });
    res.json({ salesOrderId: req.params.id, releasedQty });
  } catch (error) {
    sendRouteError(res, error, 'Failed to release order reservation.');
  }
});

// ============================================================================
// 5. PICKING LISTS (FEFO & BATCH-WISE) + PICK CONFIRMATION
// ============================================================================

router.post('/logistics/pick-lists', requirePermission('logistics', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      warehouseId: z.string().uuid(),
      sourceType: z.enum(['SALES_ORDER', 'BACKORDER', 'VAN_RUN', 'MANUAL']).default('SALES_ORDER'),
      salesOrderId: z.string().uuid().optional().nullable(),
      vanRunId: z.string().uuid().optional().nullable(),
      pickingStrategy: z.enum(['FEFO', 'BATCH_WISE']).default('FEFO'),
      assignedTo: z.string().uuid().optional().nullable(),
      notes: z.string().optional(),
      idempotencyKey: z.string().min(4).optional(),
      items: z
        .array(
          z.object({
            salesOrderItemId: z.string().uuid().optional().nullable(),
            productId: z.string().uuid(),
            batchId: z.string().uuid().optional().nullable(),
            binId: z.string().uuid().optional().nullable(),
            requestedBaseQty: z.coerce.number().positive(),
          })
        )
        .optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const result = await withTenantTx(tenant, async (tx) => {
      if (d.idempotencyKey) {
        const [dup] = await tx
          .select()
          .from(pickLists)
          .where(and(eq(pickLists.companyId, tenant.companyId), eq(pickLists.idempotencyKey, d.idempotencyKey)))
          .limit(1);
        if (dup) {
          const dupItems = await tx.select().from(pickListItems).where(eq(pickListItems.pickListId, dup.id));
          return { deduplicated: true, pickList: dup, items: dupItems };
        }
      }

      const wh = await assertCompanyRecord<any>(tx, warehouses, d.warehouseId, tenant.companyId, 'Warehouse');
      assertBranchAccess(tenant, wh.branchId, 'pick list');

      if (d.assignedTo) {
        await assertCompanyRecord(tx, employees, d.assignedTo, tenant.companyId, 'Assigned picker');
      }
      if (d.vanRunId) {
        await assertCompanyRecord(tx, vanDailyRuns, d.vanRunId, tenant.companyId, 'Van run');
      }

      let requestedLines = d.items ? [...d.items] : [];
      if (requestedLines.length === 0 && d.salesOrderId) {
        const so = await assertCompanyRecord<any>(tx, salesOrders, d.salesOrderId, tenant.companyId, 'Sales order');
        if (so.status === 'REJECTED') throw new HttpError(400, 'Cannot create pick list for rejected order.');
        const soItems = await tx.select().from(salesOrderItems).where(eq(salesOrderItems.salesOrderId, so.id));
        const priorChallanItems = await tx
          .select({ salesOrderItemId: deliveryChallanItems.salesOrderItemId, dispatchedQty: deliveryChallanItems.dispatchedQty })
          .from(deliveryChallanItems)
          .innerJoin(deliveryChallans, eq(deliveryChallanItems.deliveryChallanId, deliveryChallans.id))
          .where(and(eq(deliveryChallans.companyId, tenant.companyId), eq(deliveryChallans.salesOrderId, so.id)));
        const dispMap = new Map<string, number>();
        for (const p of priorChallanItems) {
          if (p.salesOrderItemId) dispMap.set(p.salesOrderItemId, round3((dispMap.get(p.salesOrderItemId) || 0) + Number(p.dispatchedQty)));
        }
        requestedLines = soItems
          .map((si: any) => {
            const ordered = round3(Number(si.baseQty || 0) + Number(si.freeBaseQty || 0));
            const rem = round3(ordered - (dispMap.get(si.id) || 0));
            return { salesOrderItemId: si.id, productId: si.productId, batchId: null, binId: null, requestedBaseQty: rem };
          })
          .filter((x: any) => x.requestedBaseQty > 0.001);
      }

      if (requestedLines.length === 0) {
        throw new HttpError(400, 'No pending items found to include in pick list.');
      }

      const today = todayIsoPKT();
      const plannedPickItems: any[] = [];

      for (const reqLine of requestedLines) {
        const qtyNeeded = round3(reqLine.requestedBaseQty);
        if (d.pickingStrategy === 'BATCH_WISE') {
          if (!reqLine.batchId) {
            throw new HttpError(400, 'Batch selection is required when picking strategy is BATCH_WISE.');
          }
          const batch = await assertCompanyRecord<any>(tx, stockBatches, reqLine.batchId, tenant.companyId, 'Stock batch');
          // Rule 2: Never pick/dispatch expired batches
          assertBatchNotExpired(batch, 'batch-wise picking');

          const [bal] = await tx
            .select()
            .from(inventoryBalances)
            .where(
              and(
                eq(inventoryBalances.companyId, tenant.companyId),
                eq(inventoryBalances.warehouseId, wh.id),
                eq(inventoryBalances.productId, reqLine.productId),
                eq(inventoryBalances.batchId, batch.id)
              )
            );
          const totalBal = round3(Number(bal?.availableQty || 0) + Number(bal?.reservedQty || 0));
          if (totalBal + 0.001 < qtyNeeded) {
            throw new HttpError(400, `Insufficient stock in batch ${batch.batchNumber}. Available+Reserved: ${totalBal}, Requested: ${qtyNeeded}`);
          }

          let chosenBinId = reqLine.binId ?? null;
          if (!chosenBinId) {
            const [bestBin] = await tx
              .select({ binId: binInventory.binId })
              .from(binInventory)
              .innerJoin(warehouseBins, eq(binInventory.binId, warehouseBins.id))
              .where(
                and(
                  eq(binInventory.warehouseId, wh.id),
                  eq(binInventory.productId, reqLine.productId),
                  eq(binInventory.batchId, batch.id),
                  gt(binInventory.qtyBaseUnits, '0'),
                  eq(warehouseBins.isPickable, true)
                )
              )
              .limit(1);
            chosenBinId = bestBin?.binId ?? null;
          }

          plannedPickItems.push({
            salesOrderItemId: reqLine.salesOrderItemId ?? null,
            productId: reqLine.productId,
            batchId: batch.id,
            binId: chosenBinId,
            requestedBaseQty: qtyNeeded.toFixed(3),
            expiryDate: batch.expiryDate ?? null,
          });
        } else {
          // FEFO Strategy: prioritize existing active reservations for this SO, then earliest-expiry non-expired warehouse batches
          let remaining = qtyNeeded;
          if (d.salesOrderId) {
            const activeRes = await tx
              .select({
                batchId: orderStockReservations.batchId,
                binId: orderStockReservations.binId,
                reservedBaseQty: orderStockReservations.reservedBaseQty,
                fulfilledBaseQty: orderStockReservations.fulfilledBaseQty,
                releasedBaseQty: orderStockReservations.releasedBaseQty,
                expiryDate: stockBatches.expiryDate,
                batchNumber: stockBatches.batchNumber,
              })
              .from(orderStockReservations)
              .innerJoin(stockBatches, eq(orderStockReservations.batchId, stockBatches.id))
              .where(
                and(
                  eq(orderStockReservations.companyId, tenant.companyId),
                  eq(orderStockReservations.salesOrderId, d.salesOrderId),
                  eq(orderStockReservations.productId, reqLine.productId),
                  inArray(orderStockReservations.status, ['ACTIVE', 'PARTIAL'])
                )
              )
              .orderBy(asc(stockBatches.expiryDate));

            for (const r of activeRes) {
              if (remaining <= 0.001) break;
              assertBatchNotExpired({ batchNumber: r.batchNumber, expiryDate: r.expiryDate }, 'FEFO picking');
              const remRes = round3(Number(r.reservedBaseQty) - Number(r.fulfilledBaseQty) - Number(r.releasedBaseQty));
              if (remRes <= 0.001) continue;
              const take = round3(Math.min(remRes, remaining));
              plannedPickItems.push({
                salesOrderItemId: reqLine.salesOrderItemId ?? null,
                productId: reqLine.productId,
                batchId: r.batchId,
                binId: r.binId ?? reqLine.binId ?? null,
                requestedBaseQty: take.toFixed(3),
                expiryDate: r.expiryDate ?? null,
              });
              remaining = round3(remaining - take);
            }
          }

          if (remaining > 0.001) {
            const batches = await tx
              .select({
                batchId: stockBatches.id,
                batchNumber: stockBatches.batchNumber,
                expiryDate: stockBatches.expiryDate,
                availableQty: inventoryBalances.availableQty,
              })
              .from(inventoryBalances)
              .innerJoin(stockBatches, eq(inventoryBalances.batchId, stockBatches.id))
              .where(
                and(
                  eq(inventoryBalances.companyId, tenant.companyId),
                  eq(inventoryBalances.warehouseId, wh.id),
                  eq(inventoryBalances.productId, reqLine.productId),
                  gt(inventoryBalances.availableQty, '0'),
                  or(isNull(stockBatches.expiryDate), sql`${stockBatches.expiryDate} >= ${today}`)!
                )
              )
              .orderBy(asc(stockBatches.expiryDate), asc(stockBatches.createdAt));

            for (const b of batches) {
              if (remaining <= 0.001) break;
              const avail = Number(b.availableQty || 0);
              if (avail <= 0.001) continue;
              const take = round3(Math.min(avail, remaining));
              const [bestBin] = await tx
                .select({ binId: binInventory.binId })
                .from(binInventory)
                .innerJoin(warehouseBins, eq(binInventory.binId, warehouseBins.id))
                .where(
                  and(
                    eq(binInventory.warehouseId, wh.id),
                    eq(binInventory.productId, reqLine.productId),
                    eq(binInventory.batchId, b.batchId),
                    gt(binInventory.qtyBaseUnits, '0'),
                    eq(warehouseBins.isPickable, true)
                  )
                )
                .limit(1);

              plannedPickItems.push({
                salesOrderItemId: reqLine.salesOrderItemId ?? null,
                productId: reqLine.productId,
                batchId: b.batchId,
                binId: bestBin?.binId ?? reqLine.binId ?? null,
                requestedBaseQty: take.toFixed(3),
                expiryDate: b.expiryDate ?? null,
              });
              remaining = round3(remaining - take);
            }
          }

          if (remaining > 0.001) {
            throw new HttpError(
              400,
              `Insufficient non-expired FEFO stock in warehouse ${wh.name} to pick product. Unallocated qty: ${remaining}`
            );
          }
        }
      }

      const [createdList] = await tx
        .insert(pickLists)
        .values({
          companyId: tenant.companyId,
          branchId: wh.branchId,
          warehouseId: wh.id,
          pickNumber: `PKL-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`,
          sourceType: d.sourceType,
          salesOrderId: d.salesOrderId ?? null,
          vanRunId: d.vanRunId ?? null,
          pickingStrategy: d.pickingStrategy,
          status: 'IN_PROGRESS',
          assignedTo: d.assignedTo ?? null,
          notes: d.notes ?? null,
          idempotencyKey: d.idempotencyKey ?? null,
          createdBy: tenant.userId,
        })
        .returning();

      const insertedItems: any[] = [];
      for (const pi of plannedPickItems) {
        const [row] = await tx
          .insert(pickListItems)
          .values({
            pickListId: createdList.id,
            ...pi,
            pickedBaseQty: '0.000',
            shortPickedBaseQty: '0.000',
            status: 'PENDING',
          })
          .returning();
        insertedItems.push(row);
      }

      return { deduplicated: false, pickList: createdList, items: insertedItems };
    });

    if (!result.deduplicated) {
      await writeAuditLog({ tenant, entityType: 'PICK_LIST', entityId: result.pickList.id, action: 'CREATE', newValues: result.pickList });
    }
    res.status(result.deduplicated ? 200 : 201).json(result);
  } catch (error) {
    sendRouteError(res, error, 'Failed to generate pick list.');
  }
});

router.post('/logistics/pick-lists/:id/confirm-pick', requirePermission('logistics', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      items: z
        .array(
          z.object({
            pickListItemId: z.string().uuid(),
            pickedBaseQty: z.coerce.number().min(0),
            binId: z.string().uuid().optional().nullable(),
            notes: z.string().optional(),
          })
        )
        .optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const updated = await withTenantTx(tenant, async (tx) => {
      const [pl] = await tx
        .select()
        .from(pickLists)
        .where(and(eq(pickLists.id, req.params.id), eq(pickLists.companyId, tenant.companyId)))
        .for('update');
      if (!pl) throw new HttpError(404, 'Pick list not found.');
      assertBranchAccess(tenant, pl.branchId, 'pick list confirmation');
      if (['PICKED', 'PARTIAL_PICKED', 'PACKED', 'CANCELLED'].includes(pl.status)) {
        throw new HttpError(409, `Pick list ${pl.pickNumber} is already finalized (${pl.status}).`);
      }

      const items = await tx.select().from(pickListItems).where(eq(pickListItems.pickListId, pl.id)).for('update');
      const specMap = new Map((d.items || []).map((x) => [x.pickListItemId, x]));
      let anyShort = false;

      for (const item of items) {
        const [batch] = await tx.select().from(stockBatches).where(eq(stockBatches.id, item.batchId));
        if (batch) assertBatchNotExpired(batch, 'pick confirmation');

        const spec = specMap.get(item.id);
        const reqQty = round3(Number(item.requestedBaseQty));
        const picked = spec ? round3(spec.pickedBaseQty) : reqQty;
        if (picked > reqQty + 0.001) {
          throw new HttpError(400, `Picked qty (${picked}) exceeds requested qty (${reqQty}).`);
        }
        const short = Math.max(0, round3(reqQty - picked));
        if (short > 0.001) anyShort = true;

        const effectiveBinId = spec?.binId !== undefined ? spec.binId : item.binId;
        if (effectiveBinId && picked > 0.001) {
          const [binInv] = await tx
            .select()
            .from(binInventory)
            .where(
              and(
                eq(binInventory.binId, effectiveBinId),
                eq(binInventory.productId, item.productId),
                eq(binInventory.batchId, item.batchId)
              )
            )
            .for('update');

          if (binInv && Number(binInv.qtyBaseUnits) >= picked - 0.001) {
            const nextBinQty = Math.max(0, round3(Number(binInv.qtyBaseUnits) - picked));
            const nextResQty = Math.min(nextBinQty, Number(binInv.reservedQtyBaseUnits));
            await tx
              .update(binInventory)
              .set({
                qtyBaseUnits: nextBinQty.toFixed(3),
                reservedQtyBaseUnits: nextResQty.toFixed(3),
                updatedAt: new Date(),
              })
              .where(eq(binInventory.id, binInv.id));

            await recordBinMovement(tx, {
              companyId: tenant.companyId,
              warehouseId: pl.warehouseId,
              fromBinId: effectiveBinId,
              toBinId: null,
              productId: item.productId,
              batchId: item.batchId,
              movementType: 'PICK',
              qtyBaseUnits: picked,
              referenceType: 'PICK_LIST',
              referenceId: pl.id,
              notes: `Picked on ${pl.pickNumber}`,
              createdBy: tenant.userId,
            });
          }
        }

        await tx
          .update(pickListItems)
          .set({
            binId: effectiveBinId ?? null,
            pickedBaseQty: picked.toFixed(3),
            shortPickedBaseQty: short.toFixed(3),
            status: short > 0.001 ? 'SHORT_PICKED' : 'PICKED',
            notes: spec?.notes ?? item.notes,
          })
          .where(eq(pickListItems.id, item.id));
      }

      const [updPl] = await tx
        .update(pickLists)
        .set({
          status: anyShort ? 'PARTIAL_PICKED' : 'PICKED',
          pickedBy: tenant.userId,
          pickedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(pickLists.id, pl.id))
        .returning();

      return updPl;
    });

    await writeAuditLog({ tenant, entityType: 'PICK_LIST', entityId: updated.id, action: 'CONFIRM_PICK', newValues: updated });
    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Failed to confirm pick list.');
  }
});

// ============================================================================
// 6. PACKING MANAGEMENT & CARTON IDENTIFICATION
// ============================================================================

router.post('/logistics/packing-slips', requirePermission('logistics', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      pickListId: z.string().uuid(),
      cartonType: z.enum(['MASTER_CARTON', 'CORRUGATED_BOX', 'INSULATED_COOLER', 'PALLET']).default('MASTER_CARTON'),
      cartonCount: z.coerce.number().int().min(1).max(100).default(1),
      grossWeightKg: z.coerce.number().min(0).default(10),
      sealNumber: z.string().optional().nullable(),
      notes: z.string().optional(),
      idempotencyKey: z.string().min(4).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const result = await withTenantTx(tenant, async (tx) => {
      if (d.idempotencyKey) {
        const [dup] = await tx
          .select()
          .from(packingSlips)
          .where(and(eq(packingSlips.companyId, tenant.companyId), eq(packingSlips.idempotencyKey, d.idempotencyKey)))
          .limit(1);
        if (dup) {
          const cartons = await tx.select().from(packingCartons).where(eq(packingCartons.packingSlipId, dup.id));
          return { deduplicated: true, packingSlip: dup, cartons };
        }
      }

      const [pl] = await tx
        .select()
        .from(pickLists)
        .where(and(eq(pickLists.id, d.pickListId), eq(pickLists.companyId, tenant.companyId)))
        .for('update');
      if (!pl) throw new HttpError(404, 'Pick list not found.');
      assertBranchAccess(tenant, pl.branchId, 'packing slip');

      if (pl.status === 'PACKED') {
        throw new HttpError(409, `Pick list ${pl.pickNumber} has already been packed.`);
      }
      if (!['PICKED', 'PARTIAL_PICKED'].includes(pl.status)) {
        throw new HttpError(400, `Pick list must be picked before packing (current: ${pl.status}).`);
      }

      const pickedItems = (await tx.select().from(pickListItems).where(eq(pickListItems.pickListId, pl.id))).filter(
        (pi: any) => Number(pi.pickedBaseQty) > 0.001
      );
      if (pickedItems.length === 0) {
        throw new HttpError(400, 'No picked items available to pack.');
      }

      const [slip] = await tx
        .insert(packingSlips)
        .values({
          companyId: tenant.companyId,
          branchId: pl.branchId,
          warehouseId: pl.warehouseId,
          packingNumber: `PACK-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`,
          pickListId: pl.id,
          salesOrderId: pl.salesOrderId,
          totalCartons: d.cartonCount,
          totalWeightKg: d.grossWeightKg.toFixed(2),
          status: 'PACKED',
          packedBy: tenant.userId,
          notes: d.notes ?? null,
          idempotencyKey: d.idempotencyKey ?? null,
        })
        .returning();

      const perCartonWeight = round2(d.grossWeightKg / d.cartonCount);
      const createdCartons: any[] = [];
      const stamp = Date.now().toString().slice(-6);
      const rand = Math.floor(100 + Math.random() * 900);

      for (let i = 0; i < d.cartonCount; i++) {
        const seq = String(i + 1).padStart(2, '0');
        const cartonCode = `CTN-${stamp}-${rand}-${seq}`;
        const [ctn] = await tx
          .insert(packingCartons)
          .values({
            companyId: tenant.companyId,
            packingSlipId: slip.id,
            cartonCode,
            barcodeTag: `PKT-${cartonCode}`,
            cartonType: d.cartonType,
            grossWeightKg: perCartonWeight.toFixed(2),
            sealNumber: d.sealNumber ? `${d.sealNumber}-${seq}` : `SEAL-${stamp}-${seq}`,
            status: 'SEALED',
          })
          .returning();
        createdCartons.push(ctn);
      }

      // Split picked quantities across cartons cleanly
      for (const pi of pickedItems) {
        const totalQty = round3(Number(pi.pickedBaseQty));
        const eachQty = round3(totalQty / d.cartonCount);
        let assigned = 0;
        for (let i = 0; i < createdCartons.length; i++) {
          const qtyForCarton = i === createdCartons.length - 1 ? round3(totalQty - assigned) : eachQty;
          if (qtyForCarton <= 0.001) continue;
          assigned = round3(assigned + qtyForCarton);
          await tx.insert(packingCartonItems).values({
            cartonId: createdCartons[i].id,
            productId: pi.productId,
            batchId: pi.batchId,
            qtyBaseUnits: qtyForCarton.toFixed(3),
            expiryDate: pi.expiryDate ?? null,
          });
        }
      }

      await tx.update(pickLists).set({ status: 'PACKED', updatedAt: new Date() }).where(eq(pickLists.id, pl.id));

      return { deduplicated: false, packingSlip: slip, cartons: createdCartons };
    });

    if (!result.deduplicated) {
      await writeAuditLog({ tenant, entityType: 'PACKING_SLIP', entityId: result.packingSlip.id, action: 'CREATE', newValues: result.packingSlip });
    }
    res.status(result.deduplicated ? 200 : 201).json(result);
  } catch (error) {
    sendRouteError(res, error, 'Failed to pack items into cartons.');
  }
});

// ============================================================================
// 7. LOADING SHEETS, VEHICLE/DRIVER ASSIGNMENT & SCHEDULING
// ============================================================================

router.post('/logistics/loading-sheets', requirePermission('logistics', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      warehouseId: z.string().uuid(),
      scheduledDate: z.string(),
      vehicleId: z.string().uuid().optional().nullable(),
      driverId: z.string().uuid().optional().nullable(),
      vanRunId: z.string().uuid().optional().nullable(),
      routeId: z.string().uuid().optional().nullable(),
      vehicleNo: z.string().optional().nullable(),
      driverName: z.string().optional().nullable(),
      packingSlipIds: z.array(z.string().uuid()).optional(),
      notes: z.string().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const created = await withTenantTx(tenant, async (tx) => {
      const wh = await assertCompanyRecord<any>(tx, warehouses, d.warehouseId, tenant.companyId, 'Warehouse');
      assertBranchAccess(tenant, wh.branchId, 'loading sheet');

      let vehicleNo = d.vehicleNo ?? null;
      let driverName = d.driverName ?? null;
      let vehicleCapKg = 0;

      if (d.vehicleId) {
        const veh = await assertCompanyRecord<any>(tx, vehicles, d.vehicleId, tenant.companyId, 'Vehicle');
        vehicleNo = vehicleNo || veh.registrationNo;
        vehicleCapKg = Number(veh.capacityKg || 0);
      }
      if (d.driverId) {
        const drv = await assertCompanyRecord<any>(tx, employees, d.driverId, tenant.companyId, 'Driver');
        driverName = driverName || drv.fullName;
      }
      if (d.vanRunId) await assertCompanyRecord(tx, vanDailyRuns, d.vanRunId, tenant.companyId, 'Van run');
      if (d.routeId) await assertCompanyRecord(tx, routes, d.routeId, tenant.companyId, 'Route');

      let totalCartons = 0;
      let totalWeightKg = 0;
      if (d.packingSlipIds && d.packingSlipIds.length > 0) {
        const slips = await tx
          .select()
          .from(packingSlips)
          .where(and(eq(packingSlips.companyId, tenant.companyId), inArray(packingSlips.id, d.packingSlipIds)))
          .for('update');
        for (const s of slips) {
          totalCartons += Number(s.totalCartons || 0);
          totalWeightKg = round2(totalWeightKg + Number(s.totalWeightKg || 0));
        }
        if (vehicleCapKg > 0 && totalWeightKg > vehicleCapKg + 0.01) {
          throw new HttpError(
            400,
            `Total packed weight (${totalWeightKg} kg) exceeds vehicle capacity (${vehicleCapKg} kg).`
          );
        }

        await tx
          .update(packingSlips)
          .set({ status: 'LOADED' })
          .where(and(eq(packingSlips.companyId, tenant.companyId), inArray(packingSlips.id, d.packingSlipIds)));
        await tx
          .update(packingCartons)
          .set({ status: 'LOADED' })
          .where(and(eq(packingCartons.companyId, tenant.companyId), inArray(packingCartons.packingSlipId, d.packingSlipIds)));
      }

      const [sheet] = await tx
        .insert(logisticsLoadingSheets)
        .values({
          companyId: tenant.companyId,
          branchId: wh.branchId,
          warehouseId: wh.id,
          loadingNumber: `LS-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`,
          scheduledDate: d.scheduledDate,
          vehicleId: d.vehicleId ?? null,
          driverId: d.driverId ?? null,
          vanRunId: d.vanRunId ?? null,
          routeId: d.routeId ?? null,
          vehicleNo,
          driverName,
          totalCartons,
          totalWeightKg: totalWeightKg.toFixed(2),
          status: 'READY_FOR_DISPATCH',
          notes: d.notes ?? null,
          createdBy: tenant.userId,
        })
        .returning();
      return sheet;
    });

    await writeAuditLog({ tenant, entityType: 'LOADING_SHEET', entityId: created.id, action: 'CREATE', newValues: created });
    res.status(201).json(created);
  } catch (error) {
    sendRouteError(res, error, 'Failed to create loading sheet.');
  }
});

router.patch('/logistics/loading-sheets/:id/status', requirePermission('logistics', 'edit'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      status: z.enum(['DRAFT', 'LOADING', 'READY_FOR_DISPATCH', 'DISPATCHED', 'COMPLETED', 'CANCELLED']),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const updated = await withTenantTx(tenant, async (tx) => {
      const sheet = await assertCompanyRecord<any>(tx, logisticsLoadingSheets, req.params.id, tenant.companyId, 'Loading sheet');
      assertBranchAccess(tenant, sheet.branchId, 'loading sheet');
      const [row] = await tx
        .update(logisticsLoadingSheets)
        .set({
          status: parsed.data.status,
          dispatchedAt: parsed.data.status === 'DISPATCHED' ? new Date() : sheet.dispatchedAt,
          updatedAt: new Date(),
        })
        .where(eq(logisticsLoadingSheets.id, sheet.id))
        .returning();
      return row;
    });
    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Failed to update loading sheet status.');
  }
});

// ============================================================================
// 8. DISPATCH MANAGEMENT, DELIVERY CHALLANS & BACKORDERS
// ============================================================================

router.post('/logistics/dispatch', requirePermission('logistics', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      warehouseId: z.string().uuid(),
      salesOrderId: z.string().uuid().optional().nullable(),
      salesInvoiceId: z.string().uuid().optional().nullable(),
      packingSlipId: z.string().uuid().optional().nullable(),
      loadingSheetId: z.string().uuid().optional().nullable(),
      vehicleId: z.string().uuid().optional().nullable(),
      driverId: z.string().uuid().optional().nullable(),
      vehicleNo: z.string().optional().nullable(),
      driverName: z.string().optional().nullable(),
      scheduledDeliveryDate: z.string().optional().nullable(),
      notes: z.string().optional().nullable(),
      idempotencyKey: z.string().min(4).optional().nullable(),
      items: z
        .array(
          z.object({
            salesOrderItemId: z.string().uuid().optional().nullable(),
            productId: z.string().uuid(),
            batchId: z.string().uuid(),
            binId: z.string().uuid().optional().nullable(),
            cartonId: z.string().uuid().optional().nullable(),
            dispatchedQty: z.coerce.number().positive(),
          })
        )
        .optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const result = await withTenantTx(tenant, async (tx) => {
      const wh = await assertCompanyRecord<any>(tx, warehouses, d.warehouseId, tenant.companyId, 'Warehouse');
      assertBranchAccess(tenant, wh.branchId, 'dispatch');

      if (d.salesOrderId) {
        const so = await assertCompanyRecord<any>(tx, salesOrders, d.salesOrderId, tenant.companyId, 'Sales order');
        assertBranchAccess(tenant, so.branchId, 'sales order dispatch');
      }

      return await dispatchLogisticsShipment(tx, {
        companyId: tenant.companyId,
        branchId: wh.branchId,
        warehouseId: wh.id,
        salesOrderId: d.salesOrderId ?? null,
        salesInvoiceId: d.salesInvoiceId ?? null,
        packingSlipId: d.packingSlipId ?? null,
        loadingSheetId: d.loadingSheetId ?? null,
        vehicleId: d.vehicleId ?? null,
        driverId: d.driverId ?? null,
        vehicleNo: d.vehicleNo ?? null,
        driverName: d.driverName ?? null,
        scheduledDeliveryDate: d.scheduledDeliveryDate ?? null,
        notes: d.notes ?? null,
        idempotencyKey: d.idempotencyKey ?? null,
        actorId: tenant.userId,
        items: d.items,
      });
    });

    if (!result.deduplicated) {
      await writeAuditLog({
        tenant,
        entityType: 'DELIVERY_CHALLAN',
        entityId: result.challan.id,
        action: 'DISPATCH',
        newValues: result,
      });
    }
    res.status(result.deduplicated ? 200 : 201).json(result);
  } catch (error) {
    sendRouteError(res, error, 'Failed to dispatch shipment.');
  }
});

// ============================================================================
// 9. DELIVERY CONFIRMATION, PARTIAL / SHORT DELIVERY & PROOF OF DELIVERY (POD)
// ============================================================================

router.post('/logistics/challans/:id/deliver', requirePermission('logistics', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      podReceiverName: z.string().min(2),
      podReceiverPhone: z.string().optional().nullable(),
      podSignatureRef: z.string().optional().nullable(),
      podPhotoUrl: z.string().optional().nullable(),
      podLatitude: z.coerce.number().optional().nullable(),
      podLongitude: z.coerce.number().optional().nullable(),
      podNotes: z.string().optional().nullable(),
      shortageReason: z.string().optional().nullable(),
      returnShortStockToWarehouse: z.boolean().default(false),
      items: z
        .array(
          z.object({
            challanItemId: z.string().uuid(),
            deliveredQty: z.coerce.number().min(0),
            shortQty: z.coerce.number().min(0),
            shortageReason: z.string().optional().nullable(),
          })
        )
        .optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const result = await withTenantTx(tenant, async (tx) => {
      const challan = await assertCompanyRecord<any>(tx, deliveryChallans, req.params.id, tenant.companyId, 'Delivery challan');
      if (challan.branchId) assertBranchAccess(tenant, challan.branchId, 'delivery confirmation');
      return await confirmChallanDeliveryAndPOD(tx, {
        companyId: tenant.companyId,
        challanId: challan.id,
        actorId: tenant.userId,
        podReceiverName: d.podReceiverName,
        podReceiverPhone: d.podReceiverPhone ?? null,
        podSignatureRef: d.podSignatureRef ?? null,
        podPhotoUrl: d.podPhotoUrl ?? null,
        podLatitude: d.podLatitude ?? null,
        podLongitude: d.podLongitude ?? null,
        podNotes: d.podNotes ?? null,
        shortageReason: d.shortageReason ?? null,
        returnShortStockToWarehouse: d.returnShortStockToWarehouse,
        items: d.items,
      });
    });

    await writeAuditLog({
      tenant,
      entityType: 'DELIVERY_CHALLAN',
      entityId: result.challan.id,
      action: 'DELIVERY_POD',
      newValues: result,
    });
    res.json(result);
  } catch (error) {
    sendRouteError(res, error, 'Failed to confirm delivery & POD.');
  }
});

router.patch('/logistics/short-delivery-reports/:id/resolve', requirePermission('logistics', 'edit'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      resolutionStatus: z.enum(['OPEN', 'CREDIT_NOTE_ISSUED', 'REDELIVERY_SCHEDULED', 'RESOLVED']),
      notes: z.string().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const updated = await withTenantTx(tenant, async (tx) => {
      const rep = await assertCompanyRecord<any>(tx, shortDeliveryReports, req.params.id, tenant.companyId, 'Short delivery report');
      assertBranchAccess(tenant, rep.branchId, 'short delivery report');
      const [row] = await tx
        .update(shortDeliveryReports)
        .set({
          resolutionStatus: parsed.data.resolutionStatus,
          notes: parsed.data.notes ?? rep.notes,
        })
        .where(eq(shortDeliveryReports.id, rep.id))
        .returning();
      return row;
    });

    await writeAuditLog({
      tenant,
      entityType: 'SHORT_DELIVERY_REPORT',
      entityId: updated.id,
      action: 'RESOLVE',
      newValues: updated,
    });
    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Failed to resolve short delivery report.');
  }
});

export default router;
