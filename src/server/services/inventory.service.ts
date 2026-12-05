import { and, asc, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import {
  inventoryBalances,
  products,
  stockBatches,
  stockCountItems,
  stockCountSessions,
  stockMovements,
  unitConversions,
} from '../../db/schema.ts';
import { round2, round4 } from '../../lib/pk-validators.ts';
import { HttpError } from './tenant-guard.ts';

async function assertNotLockedByStockCount(
  tx: any,
  params: {
    companyId: string;
    warehouseId: string;
    productId: string;
    batchId?: string | null;
    referenceType: string;
  }
) {
  if (params.referenceType === 'STOCK_COUNT_ADJUSTMENT') return;

  const lockedSessions = await tx
    .select()
    .from(stockCountSessions)
    .where(
      and(
        eq(stockCountSessions.companyId, params.companyId),
        eq(stockCountSessions.warehouseId, params.warehouseId),
        eq(stockCountSessions.isStockLocked, true),
        inArray(stockCountSessions.status, [
          'IN_PROGRESS',
          'COUNTED',
          'RECOUNT_REQUIRED',
          'PENDING_APPROVAL',
          'APPROVED',
        ])
      )
    );

  for (const s of lockedSessions) {
    if (s.countScope === 'FULL_WAREHOUSE') {
      throw new HttpError(400, 
        `Warehouse stock is locked during physical count session ${s.sessionNumber} (${s.status}). Complete or unlock the session before moving stock.`
      );
    }
    if (
      s.countScope === 'PRODUCT_SELECTION' &&
      Array.isArray(s.selectedProductIds) &&
      s.selectedProductIds.includes(params.productId)
    ) {
      throw new HttpError(400, 
        `Product stock is locked during physical count session ${s.sessionNumber} (${s.status}). Complete or unlock the session before moving stock.`
      );
    }
    if (s.countScope === 'BATCH_SELECTION') {
      if (params.batchId && Array.isArray(s.selectedBatchIds) && s.selectedBatchIds.includes(params.batchId)) {
        throw new HttpError(400, 
          `Batch stock is locked during physical count session ${s.sessionNumber} (${s.status}). Complete or unlock the session before moving stock.`
        );
      }
      if (!params.batchId && Array.isArray(s.selectedBatchIds) && s.selectedBatchIds.length > 0) {
        const matchedItems = await tx
          .select({ id: stockCountItems.id })
          .from(stockCountItems)
          .where(
            and(
              eq(stockCountItems.sessionId, s.id),
              eq(stockCountItems.productId, params.productId)
            )
          )
          .limit(1);
        if (matchedItems.length > 0) {
          throw new HttpError(400, 
            `Product batch is locked during physical count session ${s.sessionNumber} (${s.status}).`
          );
        }
      }
    }
    if (s.countScope === 'ZONE_BIN') {
      const conds: any[] = [eq(stockCountItems.sessionId, s.id), eq(stockCountItems.productId, params.productId)];
      if (params.batchId) conds.push(eq(stockCountItems.batchId, params.batchId));
      const matchedItems = await tx
        .select({ id: stockCountItems.id })
        .from(stockCountItems)
        .where(and(...conds))
        .limit(1);
      if (matchedItems.length > 0) {
        throw new HttpError(400, 
          `Warehouse zone/bin stock is locked during physical count session ${s.sessionNumber} (${s.status}).`
        );
      }
    }
  }
}

export async function convertToBaseUnits(
  tx: any,
  companyId: string,
  productId: string,
  unitId: string,
  qty: number
): Promise<number> {
  if (qty <= 0) {
    throw new HttpError(400, 'Quantity must be greater than zero.');
  }
  const [prod] = await tx
    .select()
    .from(products)
    .where(and(eq(products.id, productId), eq(products.companyId, companyId)));

  if (!prod) {
    throw new HttpError(400, 'Product not found in active company.');
  }
  if (prod.baseUnitId === unitId) {
    return Number(qty.toFixed(3));
  }

  const [conv] = await tx
    .select()
    .from(unitConversions)
    .where(
      and(
        eq(unitConversions.companyId, companyId),
        eq(unitConversions.productId, productId),
        eq(unitConversions.fromUnitId, unitId),
        eq(unitConversions.toUnitId, prod.baseUnitId)
      )
    );

  if (!conv) {
    throw new HttpError(400, `Unit conversion not configured for product ${prod.sku}.`);
  }

  return Number((qty * Number(conv.conversionFactor)).toFixed(3));
}

export async function recordStockIn(
  tx: any,
  params: {
    companyId: string;
    warehouseId: string;
    productId: string;
    batchNumber: string;
    lotNumber?: string | null;
    mfgDate?: string | null;
    expiryDate?: string | null;
    qtyBaseUnits: number;
    unitCostBase: number;
    movementType:
      | 'OPENING'
      | 'PURCHASE_IN'
      | 'TRANSFER_IN'
      | 'RETURN_IN'
      | 'ADJUSTMENT'
      | 'PRODUCTION_IN'
      | 'PRODUCTION_RETURN'
      | 'REPACK_IN';
    bucket?: 'AVAILABLE' | 'DAMAGED' | 'RETURNED';
    referenceType: string;
    referenceId: string;
    notes?: string;
    createdBy: string;
  }
) {
  if (params.qtyBaseUnits <= 0) {
    throw new HttpError(400, 'Stock-in quantity must be positive.');
  }
  if (params.unitCostBase < 0) {
    throw new HttpError(400, 'Unit cost cannot be negative.');
  }

  // Upsert batch safely
  let [batch] = await tx
    .select()
    .from(stockBatches)
    .where(
      and(
        eq(stockBatches.companyId, params.companyId),
        eq(stockBatches.warehouseId, params.warehouseId),
        eq(stockBatches.productId, params.productId),
        eq(stockBatches.batchNumber, params.batchNumber)
      )
    );

  if (!batch) {
    [batch] = await tx
      .insert(stockBatches)
      .values({
        companyId: params.companyId,
        warehouseId: params.warehouseId,
        productId: params.productId,
        batchNumber: params.batchNumber,
        lotNumber: params.lotNumber ?? null,
        mfgDate: params.mfgDate ?? null,
        expiryDate: params.expiryDate ?? null,
        unitCost: round4(params.unitCostBase).toFixed(4),
      })
      .returning();
  }

  await assertNotLockedByStockCount(tx, {
    companyId: params.companyId,
    warehouseId: params.warehouseId,
    productId: params.productId,
    batchId: batch.id,
    referenceType: params.referenceType,
  });

  const [existingBal] = await tx
    .select()
    .from(inventoryBalances)
    .where(
      and(
        eq(inventoryBalances.companyId, params.companyId),
        eq(inventoryBalances.warehouseId, params.warehouseId),
        eq(inventoryBalances.productId, params.productId),
        eq(inventoryBalances.batchId, batch.id)
      )
    )
    .for('update');

  const bucket = params.bucket ?? 'AVAILABLE';
  const prevAvail = Number(existingBal?.availableQty ?? 0);
  const prevDmg = Number(existingBal?.damagedQty ?? 0);
  const prevRet = Number(existingBal?.returnedQty ?? 0);
  const prevCost = Number(existingBal?.weightedAvgCost ?? params.unitCostBase);

  let newAvail = prevAvail;
  let newDmg = prevDmg;
  let newRet = prevRet;

  if (bucket === 'AVAILABLE') {
    newAvail = Number((prevAvail + params.qtyBaseUnits).toFixed(3));
  } else if (bucket === 'DAMAGED') {
    newDmg = Number((prevDmg + params.qtyBaseUnits).toFixed(3));
  } else {
    newRet = Number((prevRet + params.qtyBaseUnits).toFixed(3));
  }

  // Weighted average cost recalculation on AVAILABLE receipts
  const newWeightedCost =
    bucket === 'AVAILABLE' && newAvail > 0
      ? (prevAvail * prevCost + params.qtyBaseUnits * params.unitCostBase) / newAvail
      : prevCost;

  if (existingBal) {
    await tx
      .update(inventoryBalances)
      .set({
        availableQty: newAvail.toFixed(3),
        damagedQty: newDmg.toFixed(3),
        returnedQty: newRet.toFixed(3),
        weightedAvgCost: round4(newWeightedCost).toFixed(4),
        updatedAt: new Date(),
      })
      .where(eq(inventoryBalances.id, existingBal.id));
  } else {
    await tx.insert(inventoryBalances).values({
      companyId: params.companyId,
      warehouseId: params.warehouseId,
      productId: params.productId,
      batchId: batch.id,
      availableQty: newAvail.toFixed(3),
      damagedQty: newDmg.toFixed(3),
      returnedQty: newRet.toFixed(3),
      weightedAvgCost: round4(newWeightedCost).toFixed(4),
    });
  }

  const [mov] = await tx
    .insert(stockMovements)
    .values({
      companyId: params.companyId,
      warehouseId: params.warehouseId,
      productId: params.productId,
      batchId: batch.id,
      movementType: params.movementType,
      qtyBaseUnits: params.qtyBaseUnits.toFixed(3),
      unitCost: round4(params.unitCostBase).toFixed(4),
      balanceAfter: (bucket === 'AVAILABLE' ? newAvail : bucket === 'DAMAGED' ? newDmg : newRet).toFixed(3),
      referenceType: params.referenceType,
      referenceId: params.referenceId,
      notes: params.notes ?? null,
      createdBy: params.createdBy,
    })
    .returning({ id: stockMovements.id });

  return { batch, balanceAfter: newAvail, movementId: mov.id };
}

export async function deductStockFEFO(
  tx: any,
  params: {
    companyId: string;
    warehouseId: string;
    productId: string;
    requiredBaseQty: number;
    movementType:
      | 'SALE_OUT'
      | 'TRANSFER_OUT'
      | 'RETURN_OUT'
      | 'DAMAGE'
      | 'ADJUSTMENT'
      | 'PRODUCTION_OUT'
      | 'REPACK_OUT';
    referenceType: string;
    referenceId: string;
    notes?: string;
    createdBy: string;
    specificBatchId?: string;
  }
) {
  if (params.requiredBaseQty <= 0) {
    throw new HttpError(400, 'Deduction quantity must be positive.');
  }

  const todayStr = new Date().toISOString().slice(0, 10);

  // Only non-expired, available sellable stock is eligible for SALE_OUT, TRANSFER_OUT, PRODUCTION_OUT, and REPACK_OUT (even with specificBatchId!)
  // DAMAGE, ADJUSTMENT, and RETURN_OUT (to supplier) may target an expired batch explicitly if needed.
  const blockExpired =
    params.movementType === 'SALE_OUT' ||
    params.movementType === 'TRANSFER_OUT' ||
    params.movementType === 'PRODUCTION_OUT' ||
    params.movementType === 'REPACK_OUT';

  const conditions = [
    eq(inventoryBalances.companyId, params.companyId),
    eq(inventoryBalances.warehouseId, params.warehouseId),
    eq(inventoryBalances.productId, params.productId),
    gt(inventoryBalances.availableQty, '0'),
  ];

  if (params.specificBatchId) {
    conditions.push(eq(inventoryBalances.batchId, params.specificBatchId));
  }
  if (blockExpired || !params.specificBatchId) {
    conditions.push(or(isNull(stockBatches.expiryDate), sql`${stockBatches.expiryDate} >= ${todayStr}`)!);
  }

  const eligibleBatches = await tx
    .select({
      balanceId: inventoryBalances.id,
      batchId: stockBatches.id,
      batchNumber: stockBatches.batchNumber,
      lotNumber: stockBatches.lotNumber,
      mfgDate: stockBatches.mfgDate,
      expiryDate: stockBatches.expiryDate,
      availableQty: inventoryBalances.availableQty,
      weightedAvgCost: inventoryBalances.weightedAvgCost,
    })
    .from(inventoryBalances)
    .innerJoin(stockBatches, eq(inventoryBalances.batchId, stockBatches.id))
    .where(and(...conditions))
    .orderBy(asc(stockBatches.expiryDate), asc(stockBatches.createdAt))
    .for('update');

  const totalSellable = eligibleBatches.reduce((sum: number, b: any) => sum + Number(b.availableQty), 0);
  if (totalSellable < params.requiredBaseQty) {
    throw new HttpError(400, 
      `Insufficient sellable (non-expired) stock. Required: ${params.requiredBaseQty}, Available: ${totalSellable.toFixed(3)}`
    );
  }

  let remaining = params.requiredBaseQty;
  const allocations: {
    batchId: string;
    batchNumber: string;
    lotNumber: string | null;
    mfgDate: string | null;
    expiryDate: string | null;
    qtyDeducted: number;
    costPrice: number;
    movementId: string;
  }[] = [];

  for (const row of eligibleBatches) {
    if (remaining <= 0) break;
    await assertNotLockedByStockCount(tx, {
      companyId: params.companyId,
      warehouseId: params.warehouseId,
      productId: params.productId,
      batchId: row.batchId,
      referenceType: params.referenceType,
    });
    const avail = Number(row.availableQty);
    const take = Math.min(avail, remaining);
    const newAvail = Number((avail - take).toFixed(3));
    if (newAvail < 0) {
      throw new HttpError(400, 'Negative stock prevented.');
    }

    await tx
      .update(inventoryBalances)
      .set({
        availableQty: newAvail.toFixed(3),
        updatedAt: new Date(),
      })
      .where(eq(inventoryBalances.id, row.balanceId));

    const costPrice = Number(row.weightedAvgCost);
    const [mov] = await tx
      .insert(stockMovements)
      .values({
        companyId: params.companyId,
        warehouseId: params.warehouseId,
        productId: params.productId,
        batchId: row.batchId,
        movementType: params.movementType,
        qtyBaseUnits: (-take).toFixed(3),
        unitCost: round4(costPrice).toFixed(4),
        balanceAfter: newAvail.toFixed(3),
        referenceType: params.referenceType,
        referenceId: params.referenceId,
        notes: params.notes ?? null,
        createdBy: params.createdBy,
      })
      .returning({ id: stockMovements.id });

    allocations.push({
      batchId: row.batchId,
      batchNumber: row.batchNumber,
      lotNumber: row.lotNumber,
      mfgDate: row.mfgDate,
      expiryDate: row.expiryDate,
      qtyDeducted: take,
      costPrice,
      movementId: mov.id,
    });

    remaining = Number((remaining - take).toFixed(3));
  }

  const totalCogs = round2(allocations.reduce((s, a) => s + a.qtyDeducted * a.costPrice, 0));
  return { allocations, totalCogs };
}
