import { and, asc, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import {
  backorders,
  binInventory,
  deliveryChallanItems,
  deliveryChallans,
  employees,
  inventoryBalances,
  logisticsLoadingSheets,
  orderStockReservations,
  packingCartons,
  packingSlips,
  pickListItems,
  pickLists,
  products,
  putAwayTasks,
  salesOrderItems,
  salesOrders,
  shortDeliveryReports,
  stockBatches,
  vehicles,
  warehouseBinMovements,
  warehouseBins,
  warehouseZones,
  warehouses,
} from '../../db/schema.ts';
import { deductStockFEFO, recordStockIn } from './inventory.service.ts';
import { HttpError } from './tenant-guard.ts';

export function todayIsoPKT(): string {
  const now = new Date(Date.now() + 5 * 60 * 60 * 1000);
  return now.toISOString().slice(0, 10);
}

export function round3(val: number | string): number {
  const num = typeof val === 'string' ? parseFloat(val) : val;
  return Math.round((num + Number.EPSILON) * 1000) / 1000;
}

export function isBatchExpired(expiryDate: string | null | undefined, asOfDate = todayIsoPKT()): boolean {
  if (!expiryDate) return false;
  return String(expiryDate).slice(0, 10) < asOfDate;
}

export function assertBatchNotExpired(
  batch: { batchNumber?: string; expiryDate?: string | null },
  contextLabel = 'dispatch'
) {
  if (isBatchExpired(batch.expiryDate)) {
    throw new HttpError(
      400,
      `Expired batch blocked for ${contextLabel}: Batch ${batch.batchNumber || 'N/A'} expired on ${batch.expiryDate}.`
    );
  }
}

export async function recordBinMovement(
  tx: any,
  params: {
    companyId: string;
    warehouseId: string;
    fromBinId?: string | null;
    toBinId?: string | null;
    productId: string;
    batchId: string;
    movementType: 'PUT_AWAY' | 'BIN_TRANSFER' | 'PICK' | 'RETURN_PUTAWAY' | 'ADJUSTMENT';
    qtyBaseUnits: number;
    referenceType: string;
    referenceId: string;
    notes?: string | null;
    createdBy?: string | null;
  }
) {
  await tx.insert(warehouseBinMovements).values({
    companyId: params.companyId,
    warehouseId: params.warehouseId,
    fromBinId: params.fromBinId ?? null,
    toBinId: params.toBinId ?? null,
    productId: params.productId,
    batchId: params.batchId,
    movementType: params.movementType,
    qtyBaseUnits: round3(params.qtyBaseUnits).toFixed(3),
    referenceType: params.referenceType,
    referenceId: params.referenceId,
    notes: params.notes ?? null,
    createdBy: params.createdBy ?? null,
  });
}

export async function confirmPutAwayTask(
  tx: any,
  params: {
    companyId: string;
    taskId: string;
    targetBinId: string;
    putAwayQty: number;
    notes?: string | null;
    actorId: string;
    idempotencyKey?: string | null;
  }
) {
  if (params.putAwayQty <= 0) {
    throw new HttpError(400, 'Put-away quantity must be positive.');
  }

  if (params.idempotencyKey) {
    const [idem] = await tx
      .select()
      .from(putAwayTasks)
      .where(and(eq(putAwayTasks.companyId, params.companyId), eq(putAwayTasks.idempotencyKey, params.idempotencyKey)))
      .limit(1);
    if (idem && idem.id !== params.taskId) {
      return { deduplicated: true, task: idem };
    }
  }

  const [task] = await tx
    .select()
    .from(putAwayTasks)
    .where(and(eq(putAwayTasks.id, params.taskId), eq(putAwayTasks.companyId, params.companyId)))
    .for('update');

  if (!task) throw new HttpError(404, 'Put-away task not found.');
  if (task.status === 'COMPLETED' || task.status === 'CANCELLED') {
    throw new HttpError(409, `Put-away task already finalized (${task.status}). Duplicate put-away blocked.`);
  }

  const pending = round3(Number(task.pendingQty || 0));
  const qty = round3(params.putAwayQty);
  if (qty > pending + 0.001) {
    throw new HttpError(
      400,
      `Put-away quantity (${qty}) exceeds pending quantity (${pending}) on task ${task.taskNumber}.`
    );
  }

  const [bin] = await tx
    .select()
    .from(warehouseBins)
    .where(and(eq(warehouseBins.id, params.targetBinId), eq(warehouseBins.companyId, params.companyId)));
  if (!bin) throw new HttpError(404, 'Target bin location not found.');
  if (bin.warehouseId !== task.warehouseId) {
    throw new HttpError(400, 'Target bin must belong to the same warehouse as the put-away task.');
  }
  if (!bin.isActive) {
    throw new HttpError(400, `Bin ${bin.binCode} is inactive.`);
  }

  // Verify batch still exists and belongs to this warehouse
  const [batch] = await tx
    .select()
    .from(stockBatches)
    .where(and(eq(stockBatches.id, task.batchId), eq(stockBatches.companyId, params.companyId)));
  if (!batch) throw new HttpError(404, 'Batch not found for put-away.');

  // Upsert bin_inventory row with lock
  const [existingBinInv] = await tx
    .select()
    .from(binInventory)
    .where(
      and(
        eq(binInventory.binId, bin.id),
        eq(binInventory.productId, task.productId),
        eq(binInventory.batchId, task.batchId)
      )
    )
    .for('update');

  // Check total bin occupancy vs maxCapacityQty
  const currentBinRows = await tx
    .select({ qty: binInventory.qtyBaseUnits })
    .from(binInventory)
    .where(eq(binInventory.binId, bin.id));
  const currentOccupied = currentBinRows.reduce((s: number, r: any) => s + Number(r.qty || 0), 0);
  const maxCap = Number(bin.maxCapacityQty || 0);
  if (maxCap > 0 && currentOccupied + qty > maxCap + 0.001) {
    throw new HttpError(
      400,
      `Bin ${bin.binCode} capacity exceeded (Current: ${currentOccupied}, Adding: ${qty}, Max: ${maxCap}).`
    );
  }

  if (existingBinInv) {
    const nextQty = round3(Number(existingBinInv.qtyBaseUnits) + qty);
    await tx
      .update(binInventory)
      .set({ qtyBaseUnits: nextQty.toFixed(3), updatedAt: new Date() })
      .where(eq(binInventory.id, existingBinInv.id));
  } else {
    await tx.insert(binInventory).values({
      companyId: params.companyId,
      warehouseId: task.warehouseId,
      binId: bin.id,
      productId: task.productId,
      batchId: task.batchId,
      qtyBaseUnits: qty.toFixed(3),
      reservedQtyBaseUnits: '0.000',
    });
  }

  const movementType = task.sourceType === 'RETURN' ? 'RETURN_PUTAWAY' : 'PUT_AWAY';
  await recordBinMovement(tx, {
    companyId: params.companyId,
    warehouseId: task.warehouseId,
    fromBinId: null,
    toBinId: bin.id,
    productId: task.productId,
    batchId: task.batchId,
    movementType,
    qtyBaseUnits: qty,
    referenceType: 'PUT_AWAY_TASK',
    referenceId: task.id,
    notes: params.notes || `Put away ${qty} units into ${bin.binCode}`,
    createdBy: params.actorId,
  });

  const newPutAwayQty = round3(Number(task.putAwayQty || 0) + qty);
  const newPending = Math.max(0, round3(Number(task.totalReceivedQty) - newPutAwayQty));
  const nextStatus = newPending <= 0.001 ? 'COMPLETED' : 'PARTIAL';

  const [updated] = await tx
    .update(putAwayTasks)
    .set({
      putAwayQty: newPutAwayQty.toFixed(3),
      pendingQty: newPending.toFixed(3),
      targetZoneId: bin.zoneId,
      targetBinId: bin.id,
      status: nextStatus,
      notes: params.notes ?? task.notes,
      idempotencyKey: params.idempotencyKey ?? task.idempotencyKey,
      completedBy: nextStatus === 'COMPLETED' ? params.actorId : task.completedBy,
      completedAt: nextStatus === 'COMPLETED' ? new Date() : task.completedAt,
      updatedAt: new Date(),
    })
    .where(eq(putAwayTasks.id, task.id))
    .returning();

  return { deduplicated: false, task: updated, binCode: bin.binCode };
}

export async function reserveOrderStockFEFO(
  tx: any,
  params: {
    companyId: string;
    salesOrderId: string;
    actorId: string;
    approveIfPending?: boolean;
  }
) {
  const [so] = await tx
    .select()
    .from(salesOrders)
    .where(and(eq(salesOrders.id, params.salesOrderId), eq(salesOrders.companyId, params.companyId)))
    .for('update');

  if (!so) throw new HttpError(404, 'Sales order not found.');
  if (so.status === 'REJECTED' || so.status === 'INVOICED' || so.status === 'DISPATCHED' || so.status === 'DELIVERED') {
    throw new HttpError(409, `Cannot reserve stock for sales order in status: ${so.status}`);
  }

  if (params.approveIfPending && so.status === 'PENDING_APPROVAL') {
    await tx
      .update(salesOrders)
      .set({ status: 'APPROVED', approvedBy: params.actorId, updatedAt: new Date() })
      .where(eq(salesOrders.id, so.id));
  } else if (so.status === 'PENDING_APPROVAL') {
    throw new HttpError(400, 'Sales order must be approved before reserving warehouse stock (Rule 3).');
  }

  const orderItems = await tx.select().from(salesOrderItems).where(eq(salesOrderItems.salesOrderId, so.id));
  if (orderItems.length === 0) throw new HttpError(400, 'Sales order has no items to reserve.');

  // Check existing reservations & dispatches so we never double-reserve
  const existingRes = await tx
    .select()
    .from(orderStockReservations)
    .where(
      and(
        eq(orderStockReservations.companyId, params.companyId),
        eq(orderStockReservations.salesOrderId, so.id),
        inArray(orderStockReservations.status, ['ACTIVE', 'PARTIAL', 'FULFILLED'])
      )
    )
    .for('update');
  const existingDispatches = await tx
    .select({
      salesOrderItemId: deliveryChallanItems.salesOrderItemId,
      dispatchedQty: deliveryChallanItems.dispatchedQty,
    })
    .from(deliveryChallanItems)
    .innerJoin(deliveryChallans, eq(deliveryChallanItems.deliveryChallanId, deliveryChallans.id))
    .where(and(eq(deliveryChallans.companyId, params.companyId), eq(deliveryChallans.salesOrderId, so.id)));

  const activeReservedByItem = new Map<string, number>();
  for (const r of existingRes) {
    const netRes = round3(Number(r.reservedBaseQty) - Number(r.releasedBaseQty) - Number(r.fulfilledBaseQty));
    if (netRes > 0) {
      activeReservedByItem.set(r.salesOrderItemId, round3((activeReservedByItem.get(r.salesOrderItemId) || 0) + netRes));
    }
  }
  const dispatchedByItem = new Map<string, number>();
  for (const d of existingDispatches) {
    if (d.salesOrderItemId) {
      dispatchedByItem.set(
        d.salesOrderItemId,
        round3((dispatchedByItem.get(d.salesOrderItemId) || 0) + Number(d.dispatchedQty || 0))
      );
    }
  }

  const today = todayIsoPKT();
  const createdReservations: any[] = [];

  for (const item of orderItems) {
    const totalOrdered = round3(Number(item.baseQty || 0) + Number(item.freeBaseQty || 0));
    const alreadyCovered = round3((activeReservedByItem.get(item.id) || 0) + (dispatchedByItem.get(item.id) || 0));
    let needed = round3(totalOrdered - alreadyCovered);
    if (needed <= 0.001) continue;

    // Fetch non-expired FEFO batches in order warehouse
    const fefoBatches = await tx
      .select({
        balanceId: inventoryBalances.id,
        batchId: stockBatches.id,
        batchNumber: stockBatches.batchNumber,
        expiryDate: stockBatches.expiryDate,
        availableQty: inventoryBalances.availableQty,
        reservedQty: inventoryBalances.reservedQty,
      })
      .from(inventoryBalances)
      .innerJoin(stockBatches, eq(inventoryBalances.batchId, stockBatches.id))
      .where(
        and(
          eq(inventoryBalances.companyId, params.companyId),
          eq(inventoryBalances.warehouseId, so.warehouseId),
          eq(inventoryBalances.productId, item.productId),
          gt(inventoryBalances.availableQty, '0'),
          or(isNull(stockBatches.expiryDate), sql`${stockBatches.expiryDate} >= ${today}`)!
        )
      )
      .orderBy(asc(stockBatches.expiryDate), asc(stockBatches.createdAt))
      .for('update');

    const totalAvail = fefoBatches.reduce((s: number, b: any) => s + Number(b.availableQty || 0), 0);
    if (totalAvail + 0.001 < needed) {
      throw new HttpError(
        400,
        `Insufficient non-expired stock in warehouse to reserve item. Needed: ${needed}, Available: ${totalAvail.toFixed(3)}.`
      );
    }

    for (const b of fefoBatches) {
      if (needed <= 0.001) break;
      const take = round3(Math.min(Number(b.availableQty), needed));
      if (take <= 0) continue;

      const nextAvail = round3(Number(b.availableQty) - take);
      const nextRes = round3(Number(b.reservedQty) + take);
      await tx
        .update(inventoryBalances)
        .set({
          availableQty: nextAvail.toFixed(3),
          reservedQty: nextRes.toFixed(3),
          updatedAt: new Date(),
        })
        .where(eq(inventoryBalances.id, b.balanceId));

      // Optionally reserve matching pickable bin inventory if present
      let assignedBinId: string | null = null;
      const binRows = await tx
        .select({
          id: binInventory.id,
          binId: binInventory.binId,
          qtyBaseUnits: binInventory.qtyBaseUnits,
          reservedQtyBaseUnits: binInventory.reservedQtyBaseUnits,
        })
        .from(binInventory)
        .innerJoin(warehouseBins, eq(binInventory.binId, warehouseBins.id))
        .where(
          and(
            eq(binInventory.companyId, params.companyId),
            eq(binInventory.warehouseId, so.warehouseId),
            eq(binInventory.productId, item.productId),
            eq(binInventory.batchId, b.batchId),
            eq(warehouseBins.isPickable, true)
          )
        )
        .for('update');

      let binNeed = take;
      for (const br of binRows) {
        if (binNeed <= 0.001) break;
        const binFree = round3(Number(br.qtyBaseUnits) - Number(br.reservedQtyBaseUnits));
        if (binFree <= 0.001) continue;
        const binTake = round3(Math.min(binFree, binNeed));
        if (!assignedBinId) assignedBinId = br.binId;
        await tx
          .update(binInventory)
          .set({
            reservedQtyBaseUnits: round3(Number(br.reservedQtyBaseUnits) + binTake).toFixed(3),
            updatedAt: new Date(),
          })
          .where(eq(binInventory.id, br.id));
        binNeed = round3(binNeed - binTake);
      }

      const [resRow] = await tx
        .insert(orderStockReservations)
        .values({
          companyId: params.companyId,
          branchId: so.branchId,
          warehouseId: so.warehouseId,
          salesOrderId: so.id,
          salesOrderItemId: item.id,
          productId: item.productId,
          batchId: b.batchId,
          binId: assignedBinId,
          reservedBaseQty: take.toFixed(3),
          fulfilledBaseQty: '0.000',
          releasedBaseQty: '0.000',
          status: 'ACTIVE',
          reservedBy: params.actorId,
        })
        .returning();

      createdReservations.push(resRow);
      needed = round3(needed - take);
    }
  }

  return {
    salesOrderId: so.id,
    orderNumber: so.orderNumber,
    reservationsCreated: createdReservations.length,
    reservations: createdReservations,
  };
}

/**
 * Releases unfulfilled stock reservations back to availableQty for a Sales Order
 * (or specific item+batch amount before invoking deductStockFEFO).
 */
export async function releaseOrderReservations(
  tx: any,
  params: {
    companyId: string;
    salesOrderId: string;
    productId?: string;
    batchId?: string;
    qtyToConsume?: number;
    mode?: 'CONSUME_FOR_DISPATCH' | 'RELEASE_CANCEL';
  }
): Promise<number> {
  const mode = params.mode || 'RELEASE_CANCEL';
  const conds: any[] = [
    eq(orderStockReservations.companyId, params.companyId),
    eq(orderStockReservations.salesOrderId, params.salesOrderId),
    inArray(orderStockReservations.status, ['ACTIVE', 'PARTIAL']),
  ];
  if (params.productId) conds.push(eq(orderStockReservations.productId, params.productId));
  if (params.batchId) conds.push(eq(orderStockReservations.batchId, params.batchId));

  const rows = await tx
    .select()
    .from(orderStockReservations)
    .where(and(...conds))
    .orderBy(asc(orderStockReservations.createdAt))
    .for('update');

  let remainingTarget = params.qtyToConsume !== undefined ? round3(params.qtyToConsume) : Infinity;
  let releasedTotal = 0;

  for (const r of rows) {
    if (remainingTarget <= 0.001) break;
    const unfulfilled = round3(
      Number(r.reservedBaseQty) - Number(r.fulfilledBaseQty) - Number(r.releasedBaseQty)
    );
    if (unfulfilled <= 0.001) continue;
    const delta = round3(Math.min(unfulfilled, remainingTarget));

    const [bal] = await tx
      .select()
      .from(inventoryBalances)
      .where(
        and(
          eq(inventoryBalances.companyId, params.companyId),
          eq(inventoryBalances.warehouseId, r.warehouseId),
          eq(inventoryBalances.productId, r.productId),
          eq(inventoryBalances.batchId, r.batchId)
        )
      )
      .for('update');

    if (bal) {
      const actualMove = round3(Math.min(delta, Number(bal.reservedQty)));
      if (actualMove > 0) {
        await tx
          .update(inventoryBalances)
          .set({
            availableQty: round3(Number(bal.availableQty) + actualMove).toFixed(3),
            reservedQty: Math.max(0, round3(Number(bal.reservedQty) - actualMove)).toFixed(3),
            updatedAt: new Date(),
          })
          .where(eq(inventoryBalances.id, bal.id));
      }
    }

    if (r.binId) {
      const [binInv] = await tx
        .select()
        .from(binInventory)
        .where(
          and(
            eq(binInventory.binId, r.binId),
            eq(binInventory.productId, r.productId),
            eq(binInventory.batchId, r.batchId)
          )
        )
        .for('update');
      if (binInv) {
        const nextBinRes = Math.max(0, round3(Number(binInv.reservedQtyBaseUnits) - delta));
        await tx
          .update(binInventory)
          .set({ reservedQtyBaseUnits: nextBinRes.toFixed(3), updatedAt: new Date() })
          .where(eq(binInventory.id, binInv.id));
      }
    }

    const nextFulfilled =
      mode === 'CONSUME_FOR_DISPATCH' ? round3(Number(r.fulfilledBaseQty) + delta) : Number(r.fulfilledBaseQty);
    const nextReleased =
      mode === 'RELEASE_CANCEL' ? round3(Number(r.releasedBaseQty) + delta) : Number(r.releasedBaseQty);
    const left = round3(Number(r.reservedBaseQty) - nextFulfilled - nextReleased);
    const nextStatus =
      left <= 0.001 ? (mode === 'CONSUME_FOR_DISPATCH' ? 'FULFILLED' : 'RELEASED') : 'PARTIAL';

    await tx
      .update(orderStockReservations)
      .set({
        fulfilledBaseQty: nextFulfilled.toFixed(3),
        releasedBaseQty: nextReleased.toFixed(3),
        status: nextStatus,
        updatedAt: new Date(),
      })
      .where(eq(orderStockReservations.id, r.id));

    releasedTotal = round3(releasedTotal + delta);
    if (Number.isFinite(remainingTarget)) {
      remainingTarget = round3(remainingTarget - delta);
    }
  }

  return releasedTotal;
}

export async function dispatchLogisticsShipment(
  tx: any,
  params: {
    companyId: string;
    branchId: string;
    warehouseId: string;
    salesOrderId?: string | null;
    salesInvoiceId?: string | null;
    packingSlipId?: string | null;
    loadingSheetId?: string | null;
    vehicleId?: string | null;
    driverId?: string | null;
    driverName?: string | null;
    vehicleNo?: string | null;
    scheduledDeliveryDate?: string | null;
    notes?: string | null;
    idempotencyKey?: string | null;
    actorId: string;
    items?: Array<{
      salesOrderItemId?: string | null;
      productId: string;
      batchId: string;
      binId?: string | null;
      cartonId?: string | null;
      dispatchedQty: number;
    }>;
  }
) {
  // 1. Idempotency guard (Rule 6)
  if (params.idempotencyKey) {
    const [existing] = await tx
      .select()
      .from(deliveryChallans)
      .where(and(eq(deliveryChallans.companyId, params.companyId), eq(deliveryChallans.idempotencyKey, params.idempotencyKey)))
      .limit(1);
    if (existing) {
      const existingItems = await tx
        .select()
        .from(deliveryChallanItems)
        .where(eq(deliveryChallanItems.deliveryChallanId, existing.id));
      return { deduplicated: true, challan: existing, items: existingItems, backordersCreated: [] };
    }
  }

  // Resolve vehicle/driver names if IDs supplied
  let resolvedVehicleNo = params.vehicleNo ?? null;
  let resolvedDriverName = params.driverName ?? null;
  if (params.vehicleId) {
    const [veh] = await tx
      .select()
      .from(vehicles)
      .where(and(eq(vehicles.id, params.vehicleId), eq(vehicles.companyId, params.companyId)));
    if (!veh) throw new HttpError(404, 'Assigned vehicle not found.');
    resolvedVehicleNo = resolvedVehicleNo || veh.registrationNo;
  }
  if (params.driverId) {
    const [drv] = await tx
      .select()
      .from(employees)
      .where(and(eq(employees.id, params.driverId), eq(employees.companyId, params.companyId)));
    if (!drv) throw new HttpError(404, 'Assigned driver not found.');
    resolvedDriverName = resolvedDriverName || drv.fullName;
  }

  // Resolve items from packing slip if items array omitted
  let dispatchLines = params.items ? [...params.items] : [];
  let resolvedSalesOrderId = params.salesOrderId ?? null;
  if (dispatchLines.length === 0 && params.packingSlipId) {
    const [slip] = await tx
      .select()
      .from(packingSlips)
      .where(and(eq(packingSlips.id, params.packingSlipId), eq(packingSlips.companyId, params.companyId)))
      .for('update');
    if (!slip) throw new HttpError(404, 'Packing slip not found.');
    if (slip.status === 'DISPATCHED') {
      throw new HttpError(409, `Packing slip ${slip.packingNumber} has already been dispatched.`);
    }
    resolvedSalesOrderId = resolvedSalesOrderId || slip.salesOrderId;

    const [pickList] = await tx.select().from(pickLists).where(eq(pickLists.id, slip.pickListId));
    const pickItems = pickList
      ? await tx.select().from(pickListItems).where(eq(pickListItems.pickListId, pickList.id))
      : [];
    const cartonRows = await tx.select().from(packingCartons).where(eq(packingCartons.packingSlipId, slip.id));
    const cartonIds = cartonRows.map((c: any) => c.id);

    if (pickItems.length > 0) {
      dispatchLines = pickItems
        .filter((pi: any) => Number(pi.pickedBaseQty) > 0)
        .map((pi: any) => ({
          salesOrderItemId: pi.salesOrderItemId,
          productId: pi.productId,
          batchId: pi.batchId,
          binId: pi.binId,
          cartonId: cartonIds[0] ?? null,
          dispatchedQty: Number(pi.pickedBaseQty),
        }));
    }
  }

  if (dispatchLines.length === 0) {
    throw new HttpError(400, 'At least one dispatch item with positive quantity is required.');
  }

  // Determine whether stock was ALREADY deducted on an existing invoice challan (Rule 6)
  let existingInvoiceChallan: any = null;
  let alreadyStockDeducted = false;
  if (params.salesInvoiceId) {
    const [dc] = await tx
      .select()
      .from(deliveryChallans)
      .where(and(eq(deliveryChallans.companyId, params.companyId), eq(deliveryChallans.salesInvoiceId, params.salesInvoiceId)))
      .for('update');
    if (dc) {
      existingInvoiceChallan = dc;
      alreadyStockDeducted = true; // Invoice posting already executed deductStockFEFO
    }
  }

  // Validate sales order status and cumulative dispatch caps (Rule 4)
  let lockedSo: any = null;
  let soItems: any[] = [];
  if (resolvedSalesOrderId) {
    const [so] = await tx
      .select()
      .from(salesOrders)
      .where(and(eq(salesOrders.id, resolvedSalesOrderId), eq(salesOrders.companyId, params.companyId)))
      .for('update');
    if (!so) throw new HttpError(404, 'Sales order not found.');
    if (so.status === 'PENDING_APPROVAL' || so.status === 'REJECTED') {
      throw new HttpError(400, `Sales order ${so.orderNumber} cannot be dispatched from status: ${so.status}`);
    }
    if (so.status === 'INVOICED' && !params.salesInvoiceId) {
      alreadyStockDeducted = true;
    }
    lockedSo = so;
    soItems = await tx.select().from(salesOrderItems).where(eq(salesOrderItems.salesOrderId, so.id));
  }

  // Verify every batch is non-expired (Rule 2) and prevent duplicate/over-dispatch
  const priorDispatchedRows = resolvedSalesOrderId
    ? await tx
        .select({
          salesOrderItemId: deliveryChallanItems.salesOrderItemId,
          productId: deliveryChallanItems.productId,
          dispatchedQty: deliveryChallanItems.dispatchedQty,
        })
        .from(deliveryChallanItems)
        .innerJoin(deliveryChallans, eq(deliveryChallanItems.deliveryChallanId, deliveryChallans.id))
        .where(
          and(
            eq(deliveryChallans.companyId, params.companyId),
            eq(deliveryChallans.salesOrderId, resolvedSalesOrderId)
          )
        )
    : [];

  const priorBySoItem = new Map<string, number>();
  for (const r of priorDispatchedRows) {
    if (r.salesOrderItemId) {
      priorBySoItem.set(
        r.salesOrderItemId,
        round3((priorBySoItem.get(r.salesOrderItemId) || 0) + Number(r.dispatchedQty || 0))
      );
    }
  }

  if (lockedSo && soItems.length > 0) {
    const reqBySoItem = new Map<string, number>();
    for (const line of dispatchLines) {
      const targetSoItem = line.salesOrderItemId
        ? soItems.find((si: any) => si.id === line.salesOrderItemId)
        : soItems.find((si: any) => si.productId === line.productId);
      if (targetSoItem) {
        line.salesOrderItemId = targetSoItem.id;
        reqBySoItem.set(
          targetSoItem.id,
          round3((reqBySoItem.get(targetSoItem.id) || 0) + Number(line.dispatchedQty))
        );
      }
    }
    for (const [soItemId, addQty] of reqBySoItem.entries()) {
      const si = soItems.find((x: any) => x.id === soItemId);
      const maxAllowed = round3(Number(si.baseQty || 0) + Number(si.freeBaseQty || 0));
      const prior = priorBySoItem.get(soItemId) || 0;
      if (prior + addQty > maxAllowed + 0.001) {
        throw new HttpError(
          400,
          `Dispatch quantity (${prior + addQty}) exceeds ordered quantity (${maxAllowed}) for order ${lockedSo.orderNumber}.`
        );
      }
    }
  }

  const challanNumber =
    existingInvoiceChallan?.challanNumber ||
    `DC-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`;
  const totalDispatchedQty = round3(dispatchLines.reduce((s, l) => s + Number(l.dispatchedQty), 0));

  const preparedItems: any[] = [];
  for (const line of dispatchLines) {
    const qty = round3(line.dispatchedQty);
    if (qty <= 0) throw new HttpError(400, 'Dispatched item quantity must be positive.');

    const [batch] = await tx
      .select()
      .from(stockBatches)
      .where(and(eq(stockBatches.id, line.batchId), eq(stockBatches.companyId, params.companyId)));
    if (!batch) throw new HttpError(404, 'Batch not found.');
    // Rule 2: Never allow dispatch of expired batches!
    assertBatchNotExpired(batch, 'dispatch');

    let unitCost = Number(batch.unitCost || 0);
    if (!alreadyStockDeducted) {
      // Release any matching order reservation right before calling deductStockFEFO (Rules 1, 2, 3, 6)
      if (resolvedSalesOrderId) {
        await releaseOrderReservations(tx, {
          companyId: params.companyId,
          salesOrderId: resolvedSalesOrderId,
          productId: line.productId,
          batchId: line.batchId,
          qtyToConsume: qty,
          mode: 'CONSUME_FOR_DISPATCH',
        });
      }

      const fefoOut = await deductStockFEFO(tx, {
        companyId: params.companyId,
        warehouseId: params.warehouseId,
        productId: line.productId,
        requiredBaseQty: qty,
        movementType: 'SALE_OUT',
        referenceType: 'DELIVERY_CHALLAN',
        referenceId: challanNumber,
        notes: `Warehouse dispatch (${challanNumber})`,
        createdBy: params.actorId,
        specificBatchId: line.batchId,
      });
      unitCost = fefoOut.allocations[0]?.costPrice ?? unitCost;

      // Deduct bin inventory if binId provided (and not already deducted during pick confirmation)
      if (line.binId && !params.packingSlipId) {
        const [binInv] = await tx
          .select()
          .from(binInventory)
          .where(
            and(
              eq(binInventory.binId, line.binId),
              eq(binInventory.productId, line.productId),
              eq(binInventory.batchId, line.batchId)
            )
          )
          .for('update');
        if (binInv && Number(binInv.qtyBaseUnits) >= qty - 0.001) {
          const nextBinQty = Math.max(0, round3(Number(binInv.qtyBaseUnits) - qty));
          const nextBinRes = Math.min(nextBinQty, Number(binInv.reservedQtyBaseUnits));
          await tx
            .update(binInventory)
            .set({
              qtyBaseUnits: nextBinQty.toFixed(3),
              reservedQtyBaseUnits: nextBinRes.toFixed(3),
              updatedAt: new Date(),
            })
            .where(eq(binInventory.id, binInv.id));

          await recordBinMovement(tx, {
            companyId: params.companyId,
            warehouseId: params.warehouseId,
            fromBinId: line.binId,
            toBinId: null,
            productId: line.productId,
            batchId: line.batchId,
            movementType: 'PICK',
            qtyBaseUnits: qty,
            referenceType: 'DELIVERY_CHALLAN',
            referenceId: challanNumber,
            notes: `Dispatched from bin on ${challanNumber}`,
            createdBy: params.actorId,
          });
        }
      }
    }

    preparedItems.push({
      companyId: params.companyId,
      salesOrderItemId: line.salesOrderItemId ?? null,
      productId: line.productId,
      batchId: line.batchId,
      binId: line.binId ?? null,
      cartonId: line.cartonId ?? null,
      dispatchedQty: qty.toFixed(3),
      deliveredQty: '0.000',
      shortQty: '0.000',
      unitCost: unitCost.toFixed(4),
    });
  }

  let savedChallan: any;
  if (existingInvoiceChallan) {
    const [upd] = await tx
      .update(deliveryChallans)
      .set({
        branchId: params.branchId,
        warehouseId: params.warehouseId,
        salesOrderId: resolvedSalesOrderId ?? existingInvoiceChallan.salesOrderId,
        loadingSheetId: params.loadingSheetId ?? existingInvoiceChallan.loadingSheetId,
        packingSlipId: params.packingSlipId ?? existingInvoiceChallan.packingSlipId,
        vehicleId: params.vehicleId ?? existingInvoiceChallan.vehicleId,
        driverId: params.driverId ?? existingInvoiceChallan.driverId,
        vehicleNo: resolvedVehicleNo ?? existingInvoiceChallan.vehicleNo,
        driverName: resolvedDriverName ?? existingInvoiceChallan.driverName,
        scheduledDeliveryDate: params.scheduledDeliveryDate ?? existingInvoiceChallan.scheduledDeliveryDate,
        dispatchedQtyTotal: totalDispatchedQty.toFixed(3),
        stockDeducted: true,
        idempotencyKey: params.idempotencyKey ?? existingInvoiceChallan.idempotencyKey,
      })
      .where(eq(deliveryChallans.id, existingInvoiceChallan.id))
      .returning();
    savedChallan = upd;
  } else {
    const [ins] = await tx
      .insert(deliveryChallans)
      .values({
        companyId: params.companyId,
        branchId: params.branchId,
        warehouseId: params.warehouseId,
        salesInvoiceId: params.salesInvoiceId ?? null,
        salesOrderId: resolvedSalesOrderId,
        loadingSheetId: params.loadingSheetId ?? null,
        packingSlipId: params.packingSlipId ?? null,
        vehicleId: params.vehicleId ?? null,
        driverId: params.driverId ?? null,
        challanNumber,
        driverName: resolvedDriverName,
        vehicleNo: resolvedVehicleNo,
        scheduledDeliveryDate: params.scheduledDeliveryDate ?? todayIsoPKT(),
        status: 'DISPATCHED',
        dispatchedQtyTotal: totalDispatchedQty.toFixed(3),
        deliveredQtyTotal: '0.000',
        shortQtyTotal: '0.000',
        stockDeducted: true,
        podNotes: params.notes ?? null,
        idempotencyKey: params.idempotencyKey ?? null,
        createdBy: params.actorId,
      })
      .returning();
    savedChallan = ins;
  }

  const insertedItems: any[] = [];
  for (const item of preparedItems) {
    const [row] = await tx
      .insert(deliveryChallanItems)
      .values({
        ...item,
        deliveryChallanId: savedChallan.id,
      })
      .returning();
    insertedItems.push(row);
  }

  // Update Packing Slip & Loading Sheet statuses if linked
  if (params.packingSlipId) {
    await tx
      .update(packingSlips)
      .set({ status: 'DISPATCHED' })
      .where(eq(packingSlips.id, params.packingSlipId));
  }
  if (params.loadingSheetId) {
    await tx
      .update(logisticsLoadingSheets)
      .set({
        status: 'DISPATCHED',
        dispatchedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(logisticsLoadingSheets.id, params.loadingSheetId));
  }

  // Rule 4: Partial dispatch & automatic backorder management
  const backordersCreated: any[] = [];
  if (lockedSo && soItems.length > 0) {
    let anyPending = false;
    for (const si of soItems) {
      const ordered = round3(Number(si.baseQty || 0) + Number(si.freeBaseQty || 0));
      const addedNow = preparedItems
        .filter((pi) => pi.salesOrderItemId === si.id)
        .reduce((s, pi) => s + Number(pi.dispatchedQty), 0);
      const totalDisp = round3((priorBySoItem.get(si.id) || 0) + addedNow);
      const pending = Math.max(0, round3(ordered - totalDisp));

      const [existingBo] = await tx
        .select()
        .from(backorders)
        .where(
          and(
            eq(backorders.companyId, params.companyId),
            eq(backorders.salesOrderId, lockedSo.id),
            eq(backorders.salesOrderItemId, si.id)
          )
        )
        .for('update');

      if (pending > 0.001) {
        anyPending = true;
        if (existingBo) {
          const [updBo] = await tx
            .update(backorders)
            .set({
              dispatchedQty: totalDisp.toFixed(3),
              pendingQty: pending.toFixed(3),
              status: totalDisp > 0 ? 'PARTIAL' : 'OPEN',
              updatedAt: new Date(),
            })
            .where(eq(backorders.id, existingBo.id))
            .returning();
          backordersCreated.push(updBo);
        } else {
          const [newBo] = await tx
            .insert(backorders)
            .values({
              companyId: params.companyId,
              branchId: lockedSo.branchId,
              warehouseId: lockedSo.warehouseId,
              backorderNumber: `BO-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`,
              salesOrderId: lockedSo.id,
              salesOrderItemId: si.id,
              productId: si.productId,
              orderedQty: ordered.toFixed(3),
              dispatchedQty: totalDisp.toFixed(3),
              pendingQty: pending.toFixed(3),
              status: totalDisp > 0 ? 'PARTIAL' : 'OPEN',
              notes: `Auto-generated backorder after partial dispatch ${savedChallan.challanNumber}`,
            })
            .returning();
          backordersCreated.push(newBo);
        }
      } else if (existingBo && existingBo.status !== 'FULFILLED') {
        await tx
          .update(backorders)
          .set({
            dispatchedQty: totalDisp.toFixed(3),
            pendingQty: '0.000',
            status: 'FULFILLED',
            updatedAt: new Date(),
          })
          .where(eq(backorders.id, existingBo.id));
      }
    }

    if (lockedSo.status !== 'INVOICED' && lockedSo.status !== 'DELIVERED') {
      await tx
        .update(salesOrders)
        .set({
          status: anyPending ? 'PARTIALLY_DISPATCHED' : 'DISPATCHED',
          updatedAt: new Date(),
        })
        .where(eq(salesOrders.id, lockedSo.id));
    }
  }

  return {
    deduplicated: false,
    challan: savedChallan,
    items: insertedItems,
    backordersCreated,
  };
}

export async function confirmChallanDeliveryAndPOD(
  tx: any,
  params: {
    companyId: string;
    challanId: string;
    actorId: string;
    podReceiverName: string;
    podReceiverPhone?: string | null;
    podSignatureRef?: string | null;
    podPhotoUrl?: string | null;
    podLatitude?: number | null;
    podLongitude?: number | null;
    podNotes?: string | null;
    shortageReason?: string | null;
    returnShortStockToWarehouse?: boolean;
    items?: Array<{
      challanItemId: string;
      deliveredQty: number;
      shortQty: number;
      shortageReason?: string | null;
    }>;
  }
) {
  const [challan] = await tx
    .select()
    .from(deliveryChallans)
    .where(and(eq(deliveryChallans.id, params.challanId), eq(deliveryChallans.companyId, params.companyId)))
    .for('update');

  if (!challan) throw new HttpError(404, 'Delivery challan not found.');
  if (
    challan.status === 'DELIVERED' ||
    challan.status === 'PARTIAL_DELIVERED' ||
    challan.status === 'SHORT_DELIVERED'
  ) {
    throw new HttpError(409, `Challan ${challan.challanNumber} already finalized (${challan.status}).`);
  }

  const dcItems = await tx
    .select()
    .from(deliveryChallanItems)
    .where(eq(deliveryChallanItems.deliveryChallanId, challan.id))
    .for('update');

  let totalDispatched = 0;
  let totalDelivered = 0;
  let totalShort = 0;

  if (dcItems.length > 0) {
    const itemMap = new Map((params.items || []).map((x) => [x.challanItemId, x]));
    for (const dci of dcItems) {
      const disp = round3(Number(dci.dispatchedQty));
      const spec = itemMap.get(dci.id);
      const deliv = spec ? round3(spec.deliveredQty) : disp;
      const shrt = spec ? round3(spec.shortQty) : 0;

      if (deliv < 0 || shrt < 0) {
        throw new HttpError(400, 'Delivered and short quantities cannot be negative.');
      }
      // Rule 5: Reconcile dispatched and delivered quantities strictly
      if (Math.abs(deliv + shrt - disp) > 0.005) {
        throw new HttpError(
          400,
          `Reconciliation mismatch on challan ${challan.challanNumber}: Delivered (${deliv}) + Short (${shrt}) must equal Dispatched (${disp}).`
        );
      }

      await tx
        .update(deliveryChallanItems)
        .set({
          deliveredQty: deliv.toFixed(3),
          shortQty: shrt.toFixed(3),
          shortageReason: shrt > 0 ? spec?.shortageReason || params.shortageReason || 'SHORT_DELIVERY' : null,
        })
        .where(eq(deliveryChallanItems.id, dci.id));

      totalDispatched = round3(totalDispatched + disp);
      totalDelivered = round3(totalDelivered + deliv);
      totalShort = round3(totalShort + shrt);

      // Optional warehouse return/quarantine recovery for physically returned short goods (preventing duplicates)
      if (shrt > 0.001 && params.returnShortStockToWarehouse && challan.warehouseId) {
        const [batch] = await tx.select().from(stockBatches).where(eq(stockBatches.id, dci.batchId));
        if (batch) {
          const reason = (spec?.shortageReason || params.shortageReason || '').toUpperCase();
          const bucket =
            reason.includes('DAMAGE') || reason.includes('EXPIRED') ? 'DAMAGED' : 'AVAILABLE';
          await recordStockIn(tx, {
            companyId: params.companyId,
            warehouseId: challan.warehouseId,
            productId: dci.productId,
            batchNumber: batch.batchNumber,
            lotNumber: batch.lotNumber,
            mfgDate: batch.mfgDate,
            expiryDate: batch.expiryDate,
            qtyBaseUnits: shrt,
            unitCostBase: Number(dci.unitCost || batch.unitCost || 0),
            movementType: 'RETURN_IN',
            bucket,
            referenceType: 'SHORT_DELIVERY_RETURN',
            referenceId: challan.id,
            notes: `Short/Refused delivery returned from ${challan.challanNumber} (${reason || 'RETURNED'})`,
            createdBy: params.actorId,
          });
        }
      }
    }
  } else {
    // Legacy invoice-linked challan without deliveryChallanItems
    totalDispatched = round3(Number(challan.dispatchedQtyTotal || 0));
    totalDelivered = totalDispatched;
    totalShort = 0;
  }

  const nextStatus =
    totalShort <= 0.001 ? 'DELIVERED' : totalDelivered > 0.001 ? 'PARTIAL_DELIVERED' : 'SHORT_DELIVERED';

  const [updatedChallan] = await tx
    .update(deliveryChallans)
    .set({
      status: nextStatus,
      deliveredAt: new Date(),
      dispatchedQtyTotal: totalDispatched.toFixed(3),
      deliveredQtyTotal: totalDelivered.toFixed(3),
      shortQtyTotal: totalShort.toFixed(3),
      podReceiverName: params.podReceiverName,
      podReceiverPhone: params.podReceiverPhone ?? null,
      podSignatureRef: params.podSignatureRef ?? null,
      podPhotoUrl: params.podPhotoUrl ?? null,
      podLatitude: params.podLatitude !== undefined && params.podLatitude !== null ? params.podLatitude.toFixed(7) : null,
      podLongitude: params.podLongitude !== undefined && params.podLongitude !== null ? params.podLongitude.toFixed(7) : null,
      podNotes: params.podNotes ?? null,
      shortageReason: totalShort > 0 ? params.shortageReason || 'SHORT_DELIVERY' : null,
      deliveredBy: params.actorId,
    })
    .where(eq(deliveryChallans.id, challan.id))
    .returning();

  // Update linked packing cartons to DELIVERED
  if (challan.packingSlipId) {
    await tx
      .update(packingCartons)
      .set({ status: 'DELIVERED' })
      .where(eq(packingCartons.packingSlipId, challan.packingSlipId));
  }

  // Create Short Delivery Report automatically whenever shortQty > 0
  let shortReport: any = null;
  if (totalShort > 0.001) {
    const branchId = challan.branchId || (await tx.select().from(warehouses).where(eq(warehouses.id, challan.warehouseId!)))[0]?.branchId;
    if (branchId) {
      const [rep] = await tx
        .insert(shortDeliveryReports)
        .values({
          companyId: params.companyId,
          branchId,
          warehouseId: challan.warehouseId ?? null,
          reportNumber: `SDR-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`,
          deliveryChallanId: challan.id,
          salesOrderId: challan.salesOrderId ?? null,
          salesInvoiceId: challan.salesInvoiceId ?? null,
          vehicleId: challan.vehicleId ?? null,
          driverId: challan.driverId ?? null,
          totalDispatchedQty: totalDispatched.toFixed(3),
          totalDeliveredQty: totalDelivered.toFixed(3),
          totalShortQty: totalShort.toFixed(3),
          shortageReason: params.shortageReason || 'SHORT_DELIVERY',
          resolutionStatus: 'OPEN',
          stockReturnedToWarehouse: Boolean(params.returnShortStockToWarehouse),
          notes: params.podNotes ?? null,
          reportedBy: params.actorId,
        })
        .returning();
      shortReport = rep;
    }
  }

  return { challan: updatedChallan, shortReport };
}
