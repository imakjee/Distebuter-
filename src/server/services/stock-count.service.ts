import { and, asc, eq, gte, inArray, ne } from 'drizzle-orm';
import {
  auditLogs,
  binInventory,
  inventoryBalances,
  products,
  stockAdjustmentVoucherItems,
  stockAdjustmentVouchers,
  stockBatches,
  stockCountItems,
  stockCountPolicies,
  stockCountRecounts,
  stockCountSessions,
  stockMovements,
  warehouseBinMovements,
  warehouseBins,
  warehouseZones,
  warehouses,
} from '../../db/schema.ts';
import { round2 } from '../../lib/pk-validators.ts';
import { ensureAccountByCode, getControlAccount, JournalLineInput, postJournalEntry } from './accounting.service.ts';
import { deductStockFEFO, recordStockIn } from './inventory.service.ts';
import { HttpError } from './tenant-guard.ts';

export function round3(val: number | string): number {
  const num = typeof val === 'string' ? parseFloat(val) : val;
  return Math.round((num + Number.EPSILON) * 1000) / 1000;
}

export function todayIsoPKT(): string {
  const now = new Date(Date.now() + 5 * 60 * 60 * 1000);
  return now.toISOString().slice(0, 10);
}

async function writeSessionAudit(
  tx: any,
  params: {
    companyId: string;
    branchId?: string | null;
    userId: string;
    userEmail?: string | null;
    entityType: string;
    entityId: string;
    action: string;
    oldValues?: unknown;
    newValues?: unknown;
  }
) {
  await tx.insert(auditLogs).values({
    companyId: params.companyId,
    branchId: params.branchId ?? null,
    userId: params.userId,
    userEmail: params.userEmail ?? null,
    entityType: params.entityType,
    entityId: params.entityId,
    action: params.action,
    oldValues: params.oldValues ?? null,
    newValues: params.newValues ?? null,
  });
}

export async function getOrCreateStockCountPolicy(tx: any, companyId: string) {
  const [existing] = await tx
    .select()
    .from(stockCountPolicies)
    .where(eq(stockCountPolicies.companyId, companyId))
    .limit(1);
  if (existing) return existing;

  const [created] = await tx
    .insert(stockCountPolicies)
    .values({
      companyId,
      materialVarianceQtyThreshold: '10.000',
      materialVariancePctThreshold: '5.00',
      materialVarianceValueThreshold: '10000.00',
      requireDualApprovalForMaterial: true,
      defaultLockMode: 'LOCKED',
      autoPostAccounting: true,
    })
    .returning();
  return created;
}

export async function updateStockCountPolicy(
  tx: any,
  params: {
    companyId: string;
    userId: string;
    userEmail?: string | null;
    materialVarianceQtyThreshold: number;
    materialVariancePctThreshold: number;
    materialVarianceValueThreshold: number;
    requireDualApprovalForMaterial: boolean;
    defaultLockMode: 'LOCKED' | 'SAFE_RECONCILE';
    autoPostAccounting: boolean;
  }
) {
  const existing = await getOrCreateStockCountPolicy(tx, params.companyId);
  const [updated] = await tx
    .update(stockCountPolicies)
    .set({
      materialVarianceQtyThreshold: round3(params.materialVarianceQtyThreshold).toFixed(3),
      materialVariancePctThreshold: round2(params.materialVariancePctThreshold).toFixed(2),
      materialVarianceValueThreshold: round2(params.materialVarianceValueThreshold).toFixed(2),
      requireDualApprovalForMaterial: params.requireDualApprovalForMaterial,
      defaultLockMode: params.defaultLockMode,
      autoPostAccounting: params.autoPostAccounting,
      updatedBy: params.userId,
      updatedAt: new Date(),
    })
    .where(eq(stockCountPolicies.id, existing.id))
    .returning();

  await writeSessionAudit(tx, {
    companyId: params.companyId,
    userId: params.userId,
    userEmail: params.userEmail,
    entityType: 'STOCK_COUNT_POLICY',
    entityId: updated.id,
    action: 'UPDATE_POLICY',
    oldValues: existing,
    newValues: updated,
  });

  return updated;
}

async function assertNoConflictingLockedSession(
  tx: any,
  params: {
    companyId: string;
    warehouseId: string;
    excludeSessionId?: string;
    countScope: string;
    selectedProductIds?: string[];
    selectedBatchIds?: string[];
  }
) {
  const activeLocked = await tx
    .select()
    .from(stockCountSessions)
    .where(
      and(
        eq(stockCountSessions.companyId, params.companyId),
        eq(stockCountSessions.warehouseId, params.warehouseId),
        eq(stockCountSessions.isStockLocked, true),
        inArray(stockCountSessions.status, ['IN_PROGRESS', 'COUNTED', 'RECOUNT_REQUIRED', 'PENDING_APPROVAL', 'APPROVED'])
      )
    );

  for (const s of activeLocked) {
    if (params.excludeSessionId && s.id === params.excludeSessionId) continue;
    if (s.countScope === 'FULL_WAREHOUSE' || params.countScope === 'FULL_WAREHOUSE') {
      throw new HttpError(
        409,
        `Warehouse already has an active locked stock count session (${s.sessionNumber}). Finalize or unlock it first.`
      );
    }
    if (
      s.countScope === 'PRODUCT_SELECTION' &&
      params.countScope === 'PRODUCT_SELECTION' &&
      (params.selectedProductIds || []).some((p) => (s.selectedProductIds || []).includes(p))
    ) {
      throw new HttpError(
        409,
        `Selected product(s) are already locked by active stock count session ${s.sessionNumber}.`
      );
    }
    if (
      s.countScope === 'BATCH_SELECTION' &&
      params.countScope === 'BATCH_SELECTION' &&
      (params.selectedBatchIds || []).some((b) => (s.selectedBatchIds || []).includes(b))
    ) {
      throw new HttpError(
        409,
        `Selected batch(es) are already locked by active stock count session ${s.sessionNumber}.`
      );
    }
  }
}

export async function createStockCountSession(
  tx: any,
  params: {
    companyId: string;
    warehouseId: string;
    title: string;
    countDate: string;
    countScope: 'FULL_WAREHOUSE' | 'PRODUCT_SELECTION' | 'BATCH_SELECTION' | 'ZONE_BIN';
    countLockMode?: 'LOCKED' | 'SAFE_RECONCILE';
    selectedProductIds?: string[];
    selectedBatchIds?: string[];
    selectedZoneId?: string | null;
    startImmediately?: boolean;
    notes?: string | null;
    userId: string;
    userEmail?: string | null;
  }
) {
  const [wh] = await tx
    .select()
    .from(warehouses)
    .where(and(eq(warehouses.id, params.warehouseId), eq(warehouses.companyId, params.companyId)));
  if (!wh) throw new HttpError(404, 'Warehouse not found in active company.');

  const policy = await getOrCreateStockCountPolicy(tx, params.companyId);
  const countLockMode = params.countLockMode || (policy.defaultLockMode as 'LOCKED' | 'SAFE_RECONCILE') || 'LOCKED';

  const selectedProductIds = Array.from(new Set(params.selectedProductIds || []));
  const selectedBatchIds = Array.from(new Set(params.selectedBatchIds || []));

  if (params.countScope === 'PRODUCT_SELECTION' && selectedProductIds.length === 0) {
    throw new HttpError(400, 'Select at least one product for Product Selection count.');
  }
  if (params.countScope === 'BATCH_SELECTION' && selectedBatchIds.length === 0) {
    throw new HttpError(400, 'Select at least one batch for Batch Selection count.');
  }
  if (params.countScope === 'ZONE_BIN' && !params.selectedZoneId) {
    throw new HttpError(400, 'Select a warehouse zone for Zone/Bin stock count.');
  }
  if (params.selectedZoneId) {
    const [zone] = await tx
      .select()
      .from(warehouseZones)
      .where(
        and(
          eq(warehouseZones.id, params.selectedZoneId),
          eq(warehouseZones.warehouseId, wh.id),
          eq(warehouseZones.companyId, params.companyId)
        )
      );
    if (!zone) throw new HttpError(404, 'Selected warehouse zone does not belong to this warehouse.');
  }

  if (params.startImmediately && countLockMode === 'LOCKED') {
    await assertNoConflictingLockedSession(tx, {
      companyId: params.companyId,
      warehouseId: wh.id,
      countScope: params.countScope,
      selectedProductIds,
      selectedBatchIds,
    });
  }

  // Load candidate batches + balances in warehouse
  const batchRows = await tx
    .select({
      batchId: stockBatches.id,
      productId: stockBatches.productId,
      batchNumber: stockBatches.batchNumber,
      expiryDate: stockBatches.expiryDate,
      batchUnitCost: stockBatches.unitCost,
      sku: products.sku,
      productName: products.name,
      productPurchasePrice: products.purchasePrice,
      balanceId: inventoryBalances.id,
      availableQty: inventoryBalances.availableQty,
      reservedQty: inventoryBalances.reservedQty,
      damagedQty: inventoryBalances.damagedQty,
      weightedAvgCost: inventoryBalances.weightedAvgCost,
    })
    .from(stockBatches)
    .innerJoin(products, eq(stockBatches.productId, products.id))
    .leftJoin(
      inventoryBalances,
      and(
        eq(inventoryBalances.batchId, stockBatches.id),
        eq(inventoryBalances.warehouseId, wh.id),
        eq(inventoryBalances.companyId, params.companyId)
      )
    )
    .where(and(eq(stockBatches.companyId, params.companyId), eq(stockBatches.warehouseId, wh.id)))
    .orderBy(asc(products.sku), asc(stockBatches.expiryDate), asc(stockBatches.batchNumber));

  let candidateRows = batchRows;
  const binByBatch = new Map<string, string>();

  if (params.countScope === 'FULL_WAREHOUSE') {
    const nonZero = batchRows.filter(
      (r: any) => Number(r.availableQty || 0) > 0 || Number(r.reservedQty || 0) > 0 || Number(r.damagedQty || 0) > 0
    );
    candidateRows = nonZero.length > 0 ? nonZero : batchRows;
  } else if (params.countScope === 'PRODUCT_SELECTION') {
    candidateRows = batchRows.filter((r: any) => selectedProductIds.includes(r.productId));
  } else if (params.countScope === 'BATCH_SELECTION') {
    candidateRows = batchRows.filter((r: any) => selectedBatchIds.includes(r.batchId));
  } else if (params.countScope === 'ZONE_BIN' && params.selectedZoneId) {
    const zoneBinRows = await tx
      .select({
        binId: binInventory.binId,
        batchId: binInventory.batchId,
        qtyBaseUnits: binInventory.qtyBaseUnits,
      })
      .from(binInventory)
      .innerJoin(warehouseBins, eq(binInventory.binId, warehouseBins.id))
      .where(
        and(
          eq(binInventory.companyId, params.companyId),
          eq(binInventory.warehouseId, wh.id),
          eq(warehouseBins.zoneId, params.selectedZoneId)
        )
      );
    const zoneBatchSet = new Set(zoneBinRows.filter((zb: any) => Number(zb.qtyBaseUnits) > 0).map((zb: any) => zb.batchId));
    for (const zb of zoneBinRows) {
      if (!binByBatch.has(zb.batchId)) binByBatch.set(zb.batchId, zb.binId);
    }
    candidateRows = batchRows.filter((r: any) => zoneBatchSet.has(r.batchId));
  }

  if (candidateRows.length === 0) {
    throw new HttpError(400, 'No matching product batches found in the selected warehouse/scope to build a count sheet.');
  }

  // Also map single-bin locations when available for traceability
  if (params.countScope !== 'ZONE_BIN') {
    const allWhBins = await tx
      .select({ batchId: binInventory.batchId, binId: binInventory.binId, qtyBaseUnits: binInventory.qtyBaseUnits })
      .from(binInventory)
      .where(and(eq(binInventory.companyId, params.companyId), eq(binInventory.warehouseId, wh.id)));
    for (const b of allWhBins) {
      if (Number(b.qtyBaseUnits) > 0 && !binByBatch.has(b.batchId)) {
        binByBatch.set(b.batchId, b.binId);
      }
    }
  }

  const ym = params.countDate.slice(0, 7).replace('-', '');
  const sessionNumber = `SC-${ym}-${Math.floor(1000 + Math.random() * 9000)}`;
  const startNow = Boolean(params.startImmediately);
  const lockNow = startNow && countLockMode === 'LOCKED';

  const [session] = await tx
    .insert(stockCountSessions)
    .values({
      companyId: params.companyId,
      branchId: wh.branchId,
      warehouseId: wh.id,
      sessionNumber,
      title: params.title.trim(),
      countScope: params.countScope,
      countLockMode,
      isStockLocked: lockNow,
      selectedProductIds,
      selectedBatchIds,
      selectedZoneId: params.selectedZoneId ?? null,
      countDate: params.countDate,
      status: startNow ? 'IN_PROGRESS' : 'DRAFT',
      totalLines: candidateRows.length,
      countedLines: 0,
      startedAt: startNow ? new Date() : null,
      startedBy: startNow ? params.userId : null,
      notes: params.notes ?? null,
      createdBy: params.userId,
    })
    .returning();

  const itemValues = candidateRows.map((r: any, idx: number) => {
    const sysAvail = round3(Number(r.availableQty || 0));
    const sysRes = round3(Number(r.reservedQty || 0));
    const sysDmg = round3(Number(r.damagedQty || 0));
    const sysQty = round3(sysAvail + sysRes);
    const unitCost = Number(r.weightedAvgCost || r.batchUnitCost || r.productPurchasePrice || 0);
    const isExpired = Boolean(r.expiryDate && String(r.expiryDate).slice(0, 10) < params.countDate);
    return {
      sessionId: session.id,
      companyId: params.companyId,
      warehouseId: wh.id,
      productId: r.productId,
      batchId: r.batchId,
      binId: binByBatch.get(r.batchId) ?? null,
      lineNumber: idx + 1,
      systemAvailableQty: sysAvail.toFixed(3),
      systemReservedQty: sysRes.toFixed(3),
      systemDamagedQty: sysDmg.toFixed(3),
      systemQty: sysQty.toFixed(3),
      isBatchExpired: isExpired,
      unitCost: unitCost.toFixed(4),
      varianceType: 'PENDING',
    };
  });

  const insertedItems = await tx.insert(stockCountItems).values(itemValues).returning();

  await writeSessionAudit(tx, {
    companyId: params.companyId,
    branchId: wh.branchId,
    userId: params.userId,
    userEmail: params.userEmail,
    entityType: 'STOCK_COUNT_SESSION',
    entityId: session.id,
    action: startNow ? 'CREATE_AND_START_SESSION' : 'CREATE_SESSION',
    newValues: {
      sessionNumber: session.sessionNumber,
      warehouseId: wh.id,
      countScope: params.countScope,
      countLockMode,
      isStockLocked: lockNow,
      totalLines: insertedItems.length,
    },
  });

  return { session, items: insertedItems };
}

export async function startStockCountSession(
  tx: any,
  params: {
    companyId: string;
    sessionId: string;
    countLockMode?: 'LOCKED' | 'SAFE_RECONCILE';
    userId: string;
    userEmail?: string | null;
  }
) {
  const [session] = await tx
    .select()
    .from(stockCountSessions)
    .where(and(eq(stockCountSessions.id, params.sessionId), eq(stockCountSessions.companyId, params.companyId)))
    .for('update');
  if (!session) throw new HttpError(404, 'Stock count session not found.');
  if (session.status !== 'DRAFT') {
    throw new HttpError(409, `Session ${session.sessionNumber} is already ${session.status}.`);
  }

  const nextLockMode = params.countLockMode || (session.countLockMode as 'LOCKED' | 'SAFE_RECONCILE');
  const shouldLock = nextLockMode === 'LOCKED';
  if (shouldLock) {
    await assertNoConflictingLockedSession(tx, {
      companyId: params.companyId,
      warehouseId: session.warehouseId,
      excludeSessionId: session.id,
      countScope: session.countScope,
      selectedProductIds: session.selectedProductIds || [],
      selectedBatchIds: session.selectedBatchIds || [],
    });
  }

  // Refresh live system quantities right when count starts/locks
  const items = await tx
    .select()
    .from(stockCountItems)
    .where(eq(stockCountItems.sessionId, session.id))
    .for('update');

  for (const item of items) {
    const [bal] = await tx
      .select()
      .from(inventoryBalances)
      .where(
        and(
          eq(inventoryBalances.companyId, params.companyId),
          eq(inventoryBalances.warehouseId, item.warehouseId),
          eq(inventoryBalances.productId, item.productId),
          eq(inventoryBalances.batchId, item.batchId)
        )
      )
      .for('update');

    const sysAvail = round3(Number(bal?.availableQty || 0));
    const sysRes = round3(Number(bal?.reservedQty || 0));
    const sysDmg = round3(Number(bal?.damagedQty || 0));
    const sysQty = round3(sysAvail + sysRes);
    const unitCost = Number(bal?.weightedAvgCost || item.unitCost || 0);

    await tx
      .update(stockCountItems)
      .set({
        systemAvailableQty: sysAvail.toFixed(3),
        systemReservedQty: sysRes.toFixed(3),
        systemDamagedQty: sysDmg.toFixed(3),
        systemQty: sysQty.toFixed(3),
        unitCost: unitCost.toFixed(4),
        updatedAt: new Date(),
      })
      .where(eq(stockCountItems.id, item.id));
  }

  const [updated] = await tx
    .update(stockCountSessions)
    .set({
      status: 'IN_PROGRESS',
      countLockMode: nextLockMode,
      isStockLocked: shouldLock,
      startedAt: new Date(),
      startedBy: params.userId,
      updatedAt: new Date(),
    })
    .where(eq(stockCountSessions.id, session.id))
    .returning();

  await writeSessionAudit(tx, {
    companyId: params.companyId,
    branchId: session.branchId,
    userId: params.userId,
    userEmail: params.userEmail,
    entityType: 'STOCK_COUNT_SESSION',
    entityId: session.id,
    action: shouldLock ? 'START_AND_LOCK_STOCK' : 'START_SAFE_RECONCILE',
    oldValues: { status: session.status, isStockLocked: session.isStockLocked },
    newValues: { status: updated.status, countLockMode: updated.countLockMode, isStockLocked: updated.isStockLocked },
  });

  return updated;
}

export async function toggleStockCountLock(
  tx: any,
  params: {
    companyId: string;
    sessionId: string;
    lockStock: boolean;
    reason: string;
    userId: string;
    userEmail?: string | null;
  }
) {
  const [session] = await tx
    .select()
    .from(stockCountSessions)
    .where(and(eq(stockCountSessions.id, params.sessionId), eq(stockCountSessions.companyId, params.companyId)))
    .for('update');
  if (!session) throw new HttpError(404, 'Stock count session not found.');
  if (['ADJUSTED', 'CANCELLED', 'REJECTED'].includes(session.status)) {
    throw new HttpError(409, `Cannot toggle lock on finalized session (${session.status}).`);
  }

  if (params.lockStock) {
    await assertNoConflictingLockedSession(tx, {
      companyId: params.companyId,
      warehouseId: session.warehouseId,
      excludeSessionId: session.id,
      countScope: session.countScope,
      selectedProductIds: session.selectedProductIds || [],
      selectedBatchIds: session.selectedBatchIds || [],
    });
  }

  const [updated] = await tx
    .update(stockCountSessions)
    .set({
      isStockLocked: params.lockStock,
      countLockMode: params.lockStock ? 'LOCKED' : 'SAFE_RECONCILE',
      updatedAt: new Date(),
    })
    .where(eq(stockCountSessions.id, session.id))
    .returning();

  await writeSessionAudit(tx, {
    companyId: params.companyId,
    branchId: session.branchId,
    userId: params.userId,
    userEmail: params.userEmail,
    entityType: 'STOCK_COUNT_SESSION',
    entityId: session.id,
    action: params.lockStock ? 'LOCK_STOCK' : 'UNLOCK_STOCK',
    oldValues: { isStockLocked: session.isStockLocked },
    newValues: { isStockLocked: params.lockStock, reason: params.reason },
  });

  return updated;
}

export async function recordPhysicalCounts(
  tx: any,
  params: {
    companyId: string;
    sessionId: string;
    items: Array<{
      itemId: string;
      physicalGoodQty: number;
      damagedFoundQty?: number;
      expiredFoundQty?: number;
      notes?: string | null;
    }>;
    userId: string;
    userEmail?: string | null;
  }
) {
  const [session] = await tx
    .select()
    .from(stockCountSessions)
    .where(and(eq(stockCountSessions.id, params.sessionId), eq(stockCountSessions.companyId, params.companyId)))
    .for('update');
  if (!session) throw new HttpError(404, 'Stock count session not found.');

  if (['APPROVED', 'ADJUSTED', 'CANCELLED', 'REJECTED'].includes(session.status)) {
    throw new HttpError(409, `Cannot enter counts while session is in status: ${session.status}.`);
  }

  if (session.status === 'DRAFT') {
    await startStockCountSession(tx, {
      companyId: params.companyId,
      sessionId: session.id,
      userId: params.userId,
      userEmail: params.userEmail,
    });
  }

  const policy = await getOrCreateStockCountPolicy(tx, params.companyId);
  const qtyThresh = Number(policy.materialVarianceQtyThreshold || 0);
  const pctThresh = Number(policy.materialVariancePctThreshold || 0);
  const valThresh = Number(policy.materialVarianceValueThreshold || 0);

  const allItems = await tx
    .select()
    .from(stockCountItems)
    .where(eq(stockCountItems.sessionId, session.id))
    .for('update');

  const itemMap = new Map<string, any>(allItems.map((i: any) => [i.id, i]));
  const auditChanges: any[] = [];

  for (const input of params.items) {
    const row = itemMap.get(input.itemId);
    if (!row) throw new HttpError(404, `Count sheet item ${input.itemId} not found in session.`);

    const goodQty = round3(input.physicalGoodQty);
    const dmgQty = round3(input.damagedFoundQty ?? 0);
    const expQty = round3(input.expiredFoundQty ?? 0);
    if (goodQty < 0 || dmgQty < 0 || expQty < 0) {
      throw new HttpError(400, 'Counted quantities (Good, Damaged, Expired) cannot be negative.');
    }

    const physicalTotal = round3(goodQty + dmgQty + expQty);
    const systemQty = round3(Number(row.systemQty || 0));
    const varianceQty = round3(physicalTotal - systemQty);
    const shortageQty = varianceQty < 0 ? round3(Math.abs(varianceQty)) : 0;
    const excessQty = varianceQty > 0 ? round3(varianceQty) : 0;

    const unitCost = Number(row.unitCost || 0);
    const shortageValue = round2(shortageQty * unitCost);
    const excessValue = round2(excessQty * unitCost);
    const damagedValue = round2(dmgQty * unitCost);
    const expiredValue = round2(expQty * unitCost);
    const netVarianceValue = round2(excessValue - shortageValue - damagedValue - expiredValue);

    const flags = [
      shortageQty > 0 ? 'SHORTAGE' : null,
      excessQty > 0 ? 'EXCESS' : null,
      dmgQty > 0 ? 'DAMAGED' : null,
      expQty > 0 ? 'EXPIRED' : null,
    ].filter(Boolean) as string[];

    const varianceType = flags.length === 0 ? 'MATCHED' : flags.length === 1 ? flags[0] : 'MIXED';

    const impactedQty = Math.max(shortageQty, excessQty, round3(dmgQty + expQty));
    const impactedVal = Math.max(shortageValue, excessValue, round2(damagedValue + expiredValue));
    const impactedPct = systemQty > 0 ? (impactedQty / systemQty) * 100 : impactedQty > 0 ? 100 : 0;
    const isMaterial =
      impactedQty > 0 &&
      (impactedQty >= qtyThresh || impactedVal >= valThresh || impactedPct >= pctThresh);

    const prevPhys = row.physicalTotalQty !== null && row.physicalTotalQty !== undefined ? Number(row.physicalTotalQty) : null;

    // Complete open recount ticket if this line was flagged for recount
    if (row.recountRequired) {
      await tx
        .update(stockCountRecounts)
        .set({
          recountedGoodQty: goodQty.toFixed(3),
          recountedDamagedQty: dmgQty.toFixed(3),
          recountedExpiredQty: expQty.toFixed(3),
          status: 'COMPLETED',
          completedBy: params.userId,
          completedAt: new Date(),
          notes: input.notes ?? null,
        })
        .where(
          and(
            eq(stockCountRecounts.sessionItemId, row.id),
            eq(stockCountRecounts.status, 'REQUESTED')
          )
        );
    }

    const [updatedItem] = await tx
      .update(stockCountItems)
      .set({
        physicalGoodQty: goodQty.toFixed(3),
        damagedFoundQty: dmgQty.toFixed(3),
        expiredFoundQty: expQty.toFixed(3),
        physicalTotalQty: physicalTotal.toFixed(3),
        varianceQty: varianceQty.toFixed(3),
        shortageQty: shortageQty.toFixed(3),
        excessQty: excessQty.toFixed(3),
        shortageValue: shortageValue.toFixed(2),
        excessValue: excessValue.toFixed(2),
        damagedValue: damagedValue.toFixed(2),
        expiredValue: expiredValue.toFixed(2),
        netVarianceValue: netVarianceValue.toFixed(2),
        varianceType,
        isMaterialVariance: isMaterial,
        recountRequired: false,
        previousPhysicalQty: prevPhys !== null ? prevPhys.toFixed(3) : null,
        countedBy: params.userId,
        countedAt: new Date(),
        notes: input.notes ?? row.notes,
        updatedAt: new Date(),
      })
      .where(eq(stockCountItems.id, row.id))
      .returning();

    itemMap.set(row.id, updatedItem);
    auditChanges.push({
      itemId: row.id,
      productId: row.productId,
      batchId: row.batchId,
      beforePhysicalTotal: prevPhys,
      afterPhysicalTotal: physicalTotal,
      goodQty,
      dmgQty,
      expQty,
      varianceType,
      isMaterialVariance: isMaterial,
    });
  }

  // Recompute session summary totals from all lines
  const refreshedItems = Array.from(itemMap.values());
  const countedLines = refreshedItems.filter((i: any) => i.physicalGoodQty !== null).length;
  const anyRecountPending = refreshedItems.some((i: any) => i.recountRequired);
  const shortageQtyTotal = round3(refreshedItems.reduce((s: number, i: any) => s + Number(i.shortageQty || 0), 0));
  const excessQtyTotal = round3(refreshedItems.reduce((s: number, i: any) => s + Number(i.excessQty || 0), 0));
  const damagedQtyTotal = round3(refreshedItems.reduce((s: number, i: any) => s + Number(i.damagedFoundQty || 0), 0));
  const expiredQtyTotal = round3(refreshedItems.reduce((s: number, i: any) => s + Number(i.expiredFoundQty || 0), 0));
  const shortageValueTotal = round2(refreshedItems.reduce((s: number, i: any) => s + Number(i.shortageValue || 0), 0));
  const excessValueTotal = round2(refreshedItems.reduce((s: number, i: any) => s + Number(i.excessValue || 0), 0));
  const damagedValueTotal = round2(refreshedItems.reduce((s: number, i: any) => s + Number(i.damagedValue || 0), 0));
  const expiredValueTotal = round2(refreshedItems.reduce((s: number, i: any) => s + Number(i.expiredValue || 0), 0));
  const netVarianceValue = round2(
    excessValueTotal - shortageValueTotal - damagedValueTotal - expiredValueTotal
  );

  const anyItemMaterial = refreshedItems.some((i: any) => i.isMaterialVariance);
  const sessionImpactVal = Math.max(shortageValueTotal, excessValueTotal, round2(damagedValueTotal + expiredValueTotal));
  const sessionMaterial = anyItemMaterial || sessionImpactVal >= valThresh;
  const materialReason = sessionMaterial
    ? `Exceeded material threshold (Qty >= ${qtyThresh}, Pct >= ${pctThresh}%, or Value >= Rs. ${valThresh.toLocaleString()})`
    : null;

  const nextStatus = anyRecountPending
    ? 'RECOUNT_REQUIRED'
    : countedLines === refreshedItems.length
      ? 'COUNTED'
      : 'IN_PROGRESS';

  const [updatedSession] = await tx
    .update(stockCountSessions)
    .set({
      status: nextStatus,
      countedLines,
      shortageQtyTotal: shortageQtyTotal.toFixed(3),
      excessQtyTotal: excessQtyTotal.toFixed(3),
      damagedQtyTotal: damagedQtyTotal.toFixed(3),
      expiredQtyTotal: expiredQtyTotal.toFixed(3),
      shortageValueTotal: shortageValueTotal.toFixed(2),
      excessValueTotal: excessValueTotal.toFixed(2),
      damagedValueTotal: damagedValueTotal.toFixed(2),
      expiredValueTotal: expiredValueTotal.toFixed(2),
      netVarianceValue: netVarianceValue.toFixed(2),
      hasMaterialVariance: sessionMaterial,
      materialVarianceReason: materialReason,
      updatedAt: new Date(),
    })
    .where(eq(stockCountSessions.id, session.id))
    .returning();

  await writeSessionAudit(tx, {
    companyId: params.companyId,
    branchId: session.branchId,
    userId: params.userId,
    userEmail: params.userEmail,
    entityType: 'STOCK_COUNT_SESSION',
    entityId: session.id,
    action: 'RECORD_COUNTS',
    newValues: {
      linesUpdated: auditChanges.length,
      countedLines,
      totalLines: refreshedItems.length,
      nextStatus,
      hasMaterialVariance: sessionMaterial,
      netVarianceValue,
      changes: auditChanges,
    },
  });

  return { session: updatedSession, items: refreshedItems };
}

export async function requestStockRecount(
  tx: any,
  params: {
    companyId: string;
    sessionId: string;
    itemIds?: string[];
    reason: string;
    userId: string;
    userEmail?: string | null;
  }
) {
  const [session] = await tx
    .select()
    .from(stockCountSessions)
    .where(and(eq(stockCountSessions.id, params.sessionId), eq(stockCountSessions.companyId, params.companyId)))
    .for('update');
  if (!session) throw new HttpError(404, 'Stock count session not found.');

  if (['APPROVED', 'ADJUSTED', 'CANCELLED'].includes(session.status)) {
    throw new HttpError(409, `Cannot request recount when session status is ${session.status}.`);
  }

  const allItems = await tx
    .select()
    .from(stockCountItems)
    .where(eq(stockCountItems.sessionId, session.id))
    .for('update');

  const targets =
    params.itemIds && params.itemIds.length > 0
      ? allItems.filter((i: any) => params.itemIds!.includes(i.id))
      : allItems.filter((i: any) => i.varianceType !== 'MATCHED' && i.varianceType !== 'PENDING');

  if (targets.length === 0) {
    throw new HttpError(400, 'No count lines selected or eligible with variances for recount.');
  }

  const nextRound = Number(session.recountRound || 0) + 1;
  const recountRows: any[] = [];

  for (const item of targets) {
    await tx
      .update(stockCountItems)
      .set({
        recountRequired: true,
        recountCount: Number(item.recountCount || 0) + 1,
        recountReason: params.reason,
        previousPhysicalQty: item.physicalTotalQty ?? null,
        updatedAt: new Date(),
      })
      .where(eq(stockCountItems.id, item.id));

    const [rec] = await tx
      .insert(stockCountRecounts)
      .values({
        companyId: params.companyId,
        sessionId: session.id,
        sessionItemId: item.id,
        roundNo: nextRound,
        previousGoodQty: item.physicalGoodQty ?? null,
        previousDamagedQty: item.damagedFoundQty ?? null,
        previousExpiredQty: item.expiredFoundQty ?? null,
        reason: params.reason,
        status: 'REQUESTED',
        requestedBy: params.userId,
      })
      .returning();
    recountRows.push(rec);
  }

  const [updatedSession] = await tx
    .update(stockCountSessions)
    .set({
      status: 'RECOUNT_REQUIRED',
      recountRound: nextRound,
      updatedAt: new Date(),
    })
    .where(eq(stockCountSessions.id, session.id))
    .returning();

  await writeSessionAudit(tx, {
    companyId: params.companyId,
    branchId: session.branchId,
    userId: params.userId,
    userEmail: params.userEmail,
    entityType: 'STOCK_COUNT_SESSION',
    entityId: session.id,
    action: 'REQUEST_RECOUNT',
    oldValues: { status: session.status, recountRound: session.recountRound },
    newValues: { status: 'RECOUNT_REQUIRED', roundNo: nextRound, itemIds: targets.map((t: any) => t.id), reason: params.reason },
  });

  return { session: updatedSession, recounts: recountRows };
}

export async function submitSessionForApproval(
  tx: any,
  params: {
    companyId: string;
    sessionId: string;
    notes?: string | null;
    userId: string;
    userEmail?: string | null;
  }
) {
  const [session] = await tx
    .select()
    .from(stockCountSessions)
    .where(and(eq(stockCountSessions.id, params.sessionId), eq(stockCountSessions.companyId, params.companyId)))
    .for('update');
  if (!session) throw new HttpError(404, 'Stock count session not found.');

  if (!['IN_PROGRESS', 'COUNTED', 'RECOUNT_REQUIRED', 'REJECTED'].includes(session.status)) {
    throw new HttpError(409, `Cannot submit session from status ${session.status}.`);
  }

  const items = await tx.select().from(stockCountItems).where(eq(stockCountItems.sessionId, session.id));
  const uncounted = items.filter((i: any) => i.physicalGoodQty === null).length;
  if (uncounted > 0) {
    throw new HttpError(400, `${uncounted} count sheet line(s) have not been counted yet.`);
  }
  const openRecounts = items.filter((i: any) => i.recountRequired).length;
  if (openRecounts > 0) {
    throw new HttpError(400, `${openRecounts} line(s) still require recounting before submission.`);
  }

  const [updated] = await tx
    .update(stockCountSessions)
    .set({
      status: 'PENDING_APPROVAL',
      submittedBy: params.userId,
      submittedAt: new Date(),
      notes: params.notes ?? session.notes,
      updatedAt: new Date(),
    })
    .where(eq(stockCountSessions.id, session.id))
    .returning();

  await writeSessionAudit(tx, {
    companyId: params.companyId,
    branchId: session.branchId,
    userId: params.userId,
    userEmail: params.userEmail,
    entityType: 'STOCK_COUNT_SESSION',
    entityId: session.id,
    action: 'SUBMIT_FOR_APPROVAL',
    oldValues: { status: session.status },
    newValues: { status: 'PENDING_APPROVAL', hasMaterialVariance: updated.hasMaterialVariance },
  });

  return updated;
}

export async function approveStockCountSession(
  tx: any,
  params: {
    companyId: string;
    sessionId: string;
    approvalNotes?: string | null;
    userId: string;
    userEmail?: string | null;
    isSuperAdmin?: boolean;
  }
) {
  const [session] = await tx
    .select()
    .from(stockCountSessions)
    .where(and(eq(stockCountSessions.id, params.sessionId), eq(stockCountSessions.companyId, params.companyId)))
    .for('update');
  if (!session) throw new HttpError(404, 'Stock count session not found.');

  if (!['PENDING_APPROVAL', 'COUNTED'].includes(session.status)) {
    throw new HttpError(409, `Session ${session.sessionNumber} cannot be approved from status ${session.status}.`);
  }

  const items = await tx.select().from(stockCountItems).where(eq(stockCountItems.sessionId, session.id));
  if (items.some((i: any) => i.physicalGoodQty === null || i.recountRequired)) {
    throw new HttpError(400, 'All lines must be counted and recounts completed prior to approval.');
  }

  const policy = await getOrCreateStockCountPolicy(tx, params.companyId);
  if (
    session.hasMaterialVariance &&
    policy.requireDualApprovalForMaterial &&
    !params.isSuperAdmin &&
    session.submittedBy &&
    session.submittedBy === params.userId
  ) {
    throw new HttpError(
      403,
      'Material variance authorization requires segregation of duties: the approver must be different from the user who submitted the count.'
    );
  }

  const [updated] = await tx
    .update(stockCountSessions)
    .set({
      status: 'APPROVED',
      approvedBy: params.userId,
      approvedAt: new Date(),
      approvalNotes: params.approvalNotes ?? null,
      updatedAt: new Date(),
    })
    .where(eq(stockCountSessions.id, session.id))
    .returning();

  await writeSessionAudit(tx, {
    companyId: params.companyId,
    branchId: session.branchId,
    userId: params.userId,
    userEmail: params.userEmail,
    entityType: 'STOCK_COUNT_SESSION',
    entityId: session.id,
    action: 'APPROVE_SESSION',
    oldValues: { status: session.status },
    newValues: {
      status: 'APPROVED',
      hasMaterialVariance: updated.hasMaterialVariance,
      approvalNotes: params.approvalNotes ?? null,
    },
  });

  return updated;
}

export async function rejectStockCountSession(
  tx: any,
  params: {
    companyId: string;
    sessionId: string;
    reason: string;
    userId: string;
    userEmail?: string | null;
  }
) {
  const [session] = await tx
    .select()
    .from(stockCountSessions)
    .where(and(eq(stockCountSessions.id, params.sessionId), eq(stockCountSessions.companyId, params.companyId)))
    .for('update');
  if (!session) throw new HttpError(404, 'Stock count session not found.');
  if (session.status === 'ADJUSTED' || session.status === 'CANCELLED') {
    throw new HttpError(409, `Cannot reject finalized session (${session.status}).`);
  }

  const [updated] = await tx
    .update(stockCountSessions)
    .set({
      status: 'REJECTED',
      isStockLocked: false,
      rejectedBy: params.userId,
      rejectedAt: new Date(),
      rejectionReason: params.reason,
      updatedAt: new Date(),
    })
    .where(eq(stockCountSessions.id, session.id))
    .returning();

  await writeSessionAudit(tx, {
    companyId: params.companyId,
    branchId: session.branchId,
    userId: params.userId,
    userEmail: params.userEmail,
    entityType: 'STOCK_COUNT_SESSION',
    entityId: session.id,
    action: 'REJECT_SESSION',
    oldValues: { status: session.status, isStockLocked: session.isStockLocked },
    newValues: { status: 'REJECTED', isStockLocked: false, reason: params.reason },
  });

  return updated;
}

export async function cancelStockCountSession(
  tx: any,
  params: {
    companyId: string;
    sessionId: string;
    reason: string;
    userId: string;
    userEmail?: string | null;
  }
) {
  const [session] = await tx
    .select()
    .from(stockCountSessions)
    .where(and(eq(stockCountSessions.id, params.sessionId), eq(stockCountSessions.companyId, params.companyId)))
    .for('update');
  if (!session) throw new HttpError(404, 'Stock count session not found.');
  if (session.status === 'ADJUSTED') {
    throw new HttpError(409, 'Cannot cancel a session that has already posted a Stock Adjustment Voucher.');
  }

  const [updated] = await tx
    .update(stockCountSessions)
    .set({
      status: 'CANCELLED',
      isStockLocked: false,
      notes: `${session.notes ? session.notes + ' | ' : ''}Cancelled: ${params.reason}`,
      updatedAt: new Date(),
    })
    .where(eq(stockCountSessions.id, session.id))
    .returning();

  await writeSessionAudit(tx, {
    companyId: params.companyId,
    branchId: session.branchId,
    userId: params.userId,
    userEmail: params.userEmail,
    entityType: 'STOCK_COUNT_SESSION',
    entityId: session.id,
    action: 'CANCEL_SESSION',
    oldValues: { status: session.status, isStockLocked: session.isStockLocked },
    newValues: { status: 'CANCELLED', isStockLocked: false, reason: params.reason },
  });

  return updated;
}

async function syncBinInventoryDelta(
  tx: any,
  params: {
    companyId: string;
    warehouseId: string;
    binId?: string | null;
    productId: string;
    batchId: string;
    deltaQty: number;
    voucherId: string;
    voucherNumber: string;
    actorId: string;
  }
) {
  if (Math.abs(params.deltaQty) < 0.001) return;
  const conds: any[] = [
    eq(binInventory.companyId, params.companyId),
    eq(binInventory.warehouseId, params.warehouseId),
    eq(binInventory.productId, params.productId),
    eq(binInventory.batchId, params.batchId),
  ];
  if (params.binId) conds.push(eq(binInventory.binId, params.binId));

  const rows = await tx.select().from(binInventory).where(and(...conds)).for('update');
  if (rows.length === 0) return;

  if (params.deltaQty > 0) {
    const target = rows[0];
    const nextQty = round3(Number(target.qtyBaseUnits) + params.deltaQty);
    await tx
      .update(binInventory)
      .set({ qtyBaseUnits: nextQty.toFixed(3), updatedAt: new Date() })
      .where(eq(binInventory.id, target.id));
    await tx.insert(warehouseBinMovements).values({
      companyId: params.companyId,
      warehouseId: params.warehouseId,
      fromBinId: null,
      toBinId: target.binId,
      productId: params.productId,
      batchId: params.batchId,
      movementType: 'ADJUSTMENT',
      qtyBaseUnits: params.deltaQty.toFixed(3),
      referenceType: 'STOCK_ADJUSTMENT_VOUCHER',
      referenceId: params.voucherId,
      notes: `Stock count excess adjustment (${params.voucherNumber})`,
      createdBy: params.actorId,
    });
  } else {
    let rem = Math.abs(params.deltaQty);
    for (const r of rows) {
      if (rem <= 0.001) break;
      const free = Math.max(0, round3(Number(r.qtyBaseUnits) - Number(r.reservedQtyBaseUnits)));
      const take = Math.min(free, rem);
      if (take <= 0) continue;
      const nextQty = round3(Number(r.qtyBaseUnits) - take);
      await tx
        .update(binInventory)
        .set({ qtyBaseUnits: nextQty.toFixed(3), updatedAt: new Date() })
        .where(eq(binInventory.id, r.id));
      await tx.insert(warehouseBinMovements).values({
        companyId: params.companyId,
        warehouseId: params.warehouseId,
        fromBinId: r.binId,
        toBinId: null,
        productId: params.productId,
        batchId: params.batchId,
        movementType: 'ADJUSTMENT',
        qtyBaseUnits: (-take).toFixed(3),
        referenceType: 'STOCK_ADJUSTMENT_VOUCHER',
        referenceId: params.voucherId,
        notes: `Stock count adjustment (${params.voucherNumber})`,
        createdBy: params.actorId,
      });
      rem = round3(rem - take);
    }
  }
}

export async function postStockAdjustmentVoucher(
  tx: any,
  params: {
    companyId: string;
    sessionId: string;
    voucherDate?: string;
    notes?: string | null;
    idempotencyKey?: string | null;
    userId: string;
    userEmail?: string | null;
  }
) {
  if (params.idempotencyKey) {
    const [existingIdem] = await tx
      .select()
      .from(stockAdjustmentVouchers)
      .where(
        and(
          eq(stockAdjustmentVouchers.companyId, params.companyId),
          eq(stockAdjustmentVouchers.idempotencyKey, params.idempotencyKey)
        )
      )
      .limit(1);
    if (existingIdem) {
      const existingItems = await tx
        .select()
        .from(stockAdjustmentVoucherItems)
        .where(eq(stockAdjustmentVoucherItems.voucherId, existingIdem.id));
      return { deduplicated: true, voucher: existingIdem, items: existingItems };
    }
  }

  const [session] = await tx
    .select()
    .from(stockCountSessions)
    .where(and(eq(stockCountSessions.id, params.sessionId), eq(stockCountSessions.companyId, params.companyId)))
    .for('update');
  if (!session) throw new HttpError(404, 'Stock count session not found.');

  // Rule 2 & 4: Must be explicitly APPROVED before posting adjustment voucher & stock movements
  if (session.status !== 'APPROVED') {
    throw new HttpError(
      409,
      `Stock adjustment voucher requires an APPROVED stock count session (current status: ${session.status}).`
    );
  }

  const [existingVoucher] = await tx
    .select()
    .from(stockAdjustmentVouchers)
    .where(
      and(
        eq(stockAdjustmentVouchers.companyId, params.companyId),
        eq(stockAdjustmentVouchers.sessionId, session.id)
      )
    )
    .limit(1);
  if (existingVoucher) {
    throw new HttpError(
      409,
      `Stock adjustment voucher ${existingVoucher.voucherNumber} already exists for session ${session.sessionNumber}.`
    );
  }

  const policy = await getOrCreateStockCountPolicy(tx, params.companyId);
  const items = await tx
    .select()
    .from(stockCountItems)
    .where(eq(stockCountItems.sessionId, session.id))
    .orderBy(asc(stockCountItems.lineNumber))
    .for('update');

  const voucherDate = params.voucherDate && /^\d{4}-\d{2}-\d{2}$/.test(params.voucherDate) ? params.voucherDate : todayIsoPKT();
  const ym = voucherDate.slice(0, 7).replace('-', '');
  const voucherNumber = `SAV-${ym}-${Math.floor(1000 + Math.random() * 9000)}`;

  // Create header first so voucher.id can be referenced by stock_movements
  const [voucher] = await tx
    .insert(stockAdjustmentVouchers)
    .values({
      companyId: params.companyId,
      branchId: session.branchId,
      warehouseId: session.warehouseId,
      sessionId: session.id,
      voucherNumber,
      voucherDate,
      status: 'POSTED',
      approvedBy: session.approvedBy || params.userId,
      postedBy: params.userId,
      idempotencyKey: params.idempotencyKey ?? null,
      notes: params.notes ?? `Reconciliation adjustment for ${session.sessionNumber}`,
    })
    .returning();

  let totalShortageQty = 0;
  let totalExcessQty = 0;
  let totalDamagedQty = 0;
  let totalExpiredQty = 0;
  let totalShortageValue = 0;
  let totalExcessValue = 0;
  let totalDamagedValue = 0;
  let totalExpiredValue = 0;

  const voucherItemsCreated: any[] = [];

  for (const item of items) {
    const excessQty = round3(Number(item.excessQty || 0));
    const shortageQty = round3(Number(item.shortageQty || 0));
    const damagedQty = round3(Number(item.damagedFoundQty || 0));
    const expiredQty = round3(Number(item.expiredFoundQty || 0));

    if (excessQty <= 0 && shortageQty <= 0 && damagedQty <= 0 && expiredQty <= 0) {
      continue;
    }

    const [batch] = await tx
      .select()
      .from(stockBatches)
      .where(and(eq(stockBatches.id, item.batchId), eq(stockBatches.companyId, params.companyId)));
    if (!batch) throw new HttpError(404, 'Batch missing during stock reconciliation posting.');

    // Lock current inventory balance row
    const [bal] = await tx
      .select()
      .from(inventoryBalances)
      .where(
        and(
          eq(inventoryBalances.companyId, params.companyId),
          eq(inventoryBalances.warehouseId, item.warehouseId),
          eq(inventoryBalances.productId, item.productId),
          eq(inventoryBalances.batchId, item.batchId)
        )
      )
      .for('update');

    let curAvail = round3(Number(bal?.availableQty || 0));
    let curDmg = round3(Number(bal?.damagedQty || 0));
    const unitCost = Number(bal?.weightedAvgCost || item.unitCost || batch.unitCost || 0);

    // Safe live reconciliation check: verify live available stock can absorb net outward adjustment
    const netOutward = round3(shortageQty + damagedQty + expiredQty - excessQty);
    if (netOutward > 0 && curAvail + 0.001 < netOutward) {
      let interimInfo = '';
      if (session.countLockMode === 'SAFE_RECONCILE' && session.startedAt) {
        const interimRows = await tx
          .select({ qty: stockMovements.qtyBaseUnits })
          .from(stockMovements)
          .where(
            and(
              eq(stockMovements.companyId, params.companyId),
              eq(stockMovements.warehouseId, item.warehouseId),
              eq(stockMovements.productId, item.productId),
              eq(stockMovements.batchId, item.batchId),
              gte(stockMovements.createdAt, session.startedAt),
              ne(stockMovements.referenceType, 'STOCK_COUNT_ADJUSTMENT')
            )
          );
        const interimNet = round3(interimRows.reduce((s: number, r: any) => s + Number(r.qty || 0), 0));
        interimInfo = ` (Interim movements since count start: ${interimNet})`;
      }
      throw new HttpError(
        409,
        `Cannot apply net outward adjustment of ${netOutward} units on batch ${batch.batchNumber}: current available stock is ${curAvail}${interimInfo}. Release reservations or recount before posting.`
      );
    }

    // 1. Excess Stock In (via inventory.service.recordStockIn — Rule 1 & 2)
    if (excessQty > 0) {
      const beforeAvail = curAvail;
      const beforeDmg = curDmg;
      const inRes = await recordStockIn(tx, {
        companyId: params.companyId,
        warehouseId: item.warehouseId,
        productId: item.productId,
        batchNumber: batch.batchNumber,
        lotNumber: batch.lotNumber,
        mfgDate: batch.mfgDate,
        expiryDate: batch.expiryDate,
        qtyBaseUnits: excessQty,
        unitCostBase: unitCost,
        movementType: 'ADJUSTMENT',
        bucket: 'AVAILABLE',
        referenceType: 'STOCK_COUNT_ADJUSTMENT',
        referenceId: voucher.id,
        notes: `${voucherNumber}: Excess found in ${session.sessionNumber}`,
        createdBy: params.userId,
      });
      curAvail = round3(inRes.balanceAfter);
      const val = round2(excessQty * unitCost);
      totalExcessQty = round3(totalExcessQty + excessQty);
      totalExcessValue = round2(totalExcessValue + val);

      const [vi] = await tx
        .insert(stockAdjustmentVoucherItems)
        .values({
          voucherId: voucher.id,
          companyId: params.companyId,
          sessionItemId: item.id,
          productId: item.productId,
          batchId: item.batchId,
          adjustmentKind: 'EXCESS_IN',
          beforeAvailableQty: beforeAvail.toFixed(3),
          afterAvailableQty: curAvail.toFixed(3),
          beforeDamagedQty: beforeDmg.toFixed(3),
          afterDamagedQty: curDmg.toFixed(3),
          adjustmentQty: excessQty.toFixed(3),
          unitCost: unitCost.toFixed(4),
          totalValue: val.toFixed(2),
          stockMovementId: inRes.movementId,
          notes: item.notes || 'Physical count excess',
        })
        .returning();
      voucherItemsCreated.push(vi);

      await syncBinInventoryDelta(tx, {
        companyId: params.companyId,
        warehouseId: item.warehouseId,
        binId: item.binId,
        productId: item.productId,
        batchId: item.batchId,
        deltaQty: excessQty,
        voucherId: voucher.id,
        voucherNumber,
        actorId: params.userId,
      });
    }

    // 2. Shortage Stock Out (via inventory.service.deductStockFEFO — Rule 1 & 2)
    if (shortageQty > 0) {
      const beforeAvail = curAvail;
      const beforeDmg = curDmg;
      const outRes = await deductStockFEFO(tx, {
        companyId: params.companyId,
        warehouseId: item.warehouseId,
        productId: item.productId,
        requiredBaseQty: shortageQty,
        movementType: 'ADJUSTMENT',
        referenceType: 'STOCK_COUNT_ADJUSTMENT',
        referenceId: voucher.id,
        notes: `${voucherNumber}: Shortage written off from ${session.sessionNumber}`,
        createdBy: params.userId,
        specificBatchId: item.batchId,
      });
      curAvail = round3(beforeAvail - shortageQty);
      const val = round2(outRes.totalCogs || shortageQty * unitCost);
      totalShortageQty = round3(totalShortageQty + shortageQty);
      totalShortageValue = round2(totalShortageValue + val);

      const [vi] = await tx
        .insert(stockAdjustmentVoucherItems)
        .values({
          voucherId: voucher.id,
          companyId: params.companyId,
          sessionItemId: item.id,
          productId: item.productId,
          batchId: item.batchId,
          adjustmentKind: 'SHORTAGE_OUT',
          beforeAvailableQty: beforeAvail.toFixed(3),
          afterAvailableQty: curAvail.toFixed(3),
          beforeDamagedQty: beforeDmg.toFixed(3),
          afterDamagedQty: curDmg.toFixed(3),
          adjustmentQty: (-shortageQty).toFixed(3),
          unitCost: unitCost.toFixed(4),
          totalValue: val.toFixed(2),
          stockMovementId: outRes.allocations[0]?.movementId ?? null,
          notes: item.notes || 'Physical count shortage',
        })
        .returning();
      voucherItemsCreated.push(vi);

      await syncBinInventoryDelta(tx, {
        companyId: params.companyId,
        warehouseId: item.warehouseId,
        binId: item.binId,
        productId: item.productId,
        batchId: item.batchId,
        deltaQty: -shortageQty,
        voucherId: voucher.id,
        voucherNumber,
        actorId: params.userId,
      });
    }

    // 3. Damaged Stock Quarantine (Deduct sellable -> Move to DAMAGED bucket)
    if (damagedQty > 0) {
      const beforeAvail = curAvail;
      const beforeDmg = curDmg;
      const outRes = await deductStockFEFO(tx, {
        companyId: params.companyId,
        warehouseId: item.warehouseId,
        productId: item.productId,
        requiredBaseQty: damagedQty,
        movementType: 'DAMAGE',
        referenceType: 'STOCK_COUNT_ADJUSTMENT',
        referenceId: voucher.id,
        notes: `${voucherNumber}: Damaged stock identified in ${session.sessionNumber}`,
        createdBy: params.userId,
        specificBatchId: item.batchId,
      });
      await recordStockIn(tx, {
        companyId: params.companyId,
        warehouseId: item.warehouseId,
        productId: item.productId,
        batchNumber: batch.batchNumber,
        lotNumber: batch.lotNumber,
        mfgDate: batch.mfgDate,
        expiryDate: batch.expiryDate,
        qtyBaseUnits: damagedQty,
        unitCostBase: unitCost,
        movementType: 'ADJUSTMENT',
        bucket: 'DAMAGED',
        referenceType: 'STOCK_COUNT_ADJUSTMENT',
        referenceId: voucher.id,
        notes: `${voucherNumber}: Quarantined damaged units from ${session.sessionNumber}`,
        createdBy: params.userId,
      });
      curAvail = round3(beforeAvail - damagedQty);
      curDmg = round3(beforeDmg + damagedQty);
      const val = round2(outRes.totalCogs || damagedQty * unitCost);
      totalDamagedQty = round3(totalDamagedQty + damagedQty);
      totalDamagedValue = round2(totalDamagedValue + val);

      const [vi] = await tx
        .insert(stockAdjustmentVoucherItems)
        .values({
          voucherId: voucher.id,
          companyId: params.companyId,
          sessionItemId: item.id,
          productId: item.productId,
          batchId: item.batchId,
          adjustmentKind: 'DAMAGED_QUARANTINE',
          beforeAvailableQty: beforeAvail.toFixed(3),
          afterAvailableQty: curAvail.toFixed(3),
          beforeDamagedQty: beforeDmg.toFixed(3),
          afterDamagedQty: curDmg.toFixed(3),
          adjustmentQty: (-damagedQty).toFixed(3),
          unitCost: unitCost.toFixed(4),
          totalValue: val.toFixed(2),
          stockMovementId: outRes.allocations[0]?.movementId ?? null,
          notes: item.notes || 'Damaged stock quarantined during physical count',
        })
        .returning();
      voucherItemsCreated.push(vi);

      await syncBinInventoryDelta(tx, {
        companyId: params.companyId,
        warehouseId: item.warehouseId,
        binId: item.binId,
        productId: item.productId,
        batchId: item.batchId,
        deltaQty: -damagedQty,
        voucherId: voucher.id,
        voucherNumber,
        actorId: params.userId,
      });
    }

    // 4. Expired Stock Write-Off (Deduct sellable -> Expense GL write-off)
    if (expiredQty > 0) {
      const beforeAvail = curAvail;
      const beforeDmg = curDmg;
      const outRes = await deductStockFEFO(tx, {
        companyId: params.companyId,
        warehouseId: item.warehouseId,
        productId: item.productId,
        requiredBaseQty: expiredQty,
        movementType: 'DAMAGE',
        referenceType: 'STOCK_COUNT_ADJUSTMENT',
        referenceId: voucher.id,
        notes: `${voucherNumber}: Expired stock write-off from ${session.sessionNumber}`,
        createdBy: params.userId,
        specificBatchId: item.batchId,
      });
      curAvail = round3(beforeAvail - expiredQty);
      const val = round2(outRes.totalCogs || expiredQty * unitCost);
      totalExpiredQty = round3(totalExpiredQty + expiredQty);
      totalExpiredValue = round2(totalExpiredValue + val);

      const [vi] = await tx
        .insert(stockAdjustmentVoucherItems)
        .values({
          voucherId: voucher.id,
          companyId: params.companyId,
          sessionItemId: item.id,
          productId: item.productId,
          batchId: item.batchId,
          adjustmentKind: 'EXPIRED_WRITEOFF',
          beforeAvailableQty: beforeAvail.toFixed(3),
          afterAvailableQty: curAvail.toFixed(3),
          beforeDamagedQty: beforeDmg.toFixed(3),
          afterDamagedQty: curDmg.toFixed(3),
          adjustmentQty: (-expiredQty).toFixed(3),
          unitCost: unitCost.toFixed(4),
          totalValue: val.toFixed(2),
          stockMovementId: outRes.allocations[0]?.movementId ?? null,
          notes: item.notes || 'Expired stock written off during physical count',
        })
        .returning();
      voucherItemsCreated.push(vi);

      await syncBinInventoryDelta(tx, {
        companyId: params.companyId,
        warehouseId: item.warehouseId,
        binId: item.binId,
        productId: item.productId,
        batchId: item.batchId,
        deltaQty: -expiredQty,
        voucherId: voucher.id,
        voucherNumber,
        actorId: params.userId,
      });
    }
  }

  // Post Double-Entry Accounting Entry via existing accounting service
  let journalEntryId: string | null = null;
  if (
    policy.autoPostAccounting &&
    (totalExcessValue > 0 || totalShortageValue > 0 || totalDamagedValue > 0 || totalExpiredValue > 0)
  ) {
    const invAccount = await getControlAccount(tx, params.companyId, 'INVENTORY');
    const shortageAcc = await ensureAccountByCode(tx, params.companyId, {
      accountCode: '5210',
      accountName: 'Inventory Shortage & Shrinkage Loss',
      accountType: 'EXPENSE',
      subType: 'GENERAL',
      statementGroup: 'OPERATING_EXPENSE',
      cashFlowCategory: 'OPERATING',
    });
    const damageExpiryAcc = await ensureAccountByCode(tx, params.companyId, {
      accountCode: '5220',
      accountName: 'Inventory Damage & Expiry Write-Off',
      accountType: 'EXPENSE',
      subType: 'GENERAL',
      statementGroup: 'OPERATING_EXPENSE',
      cashFlowCategory: 'OPERATING',
    });
    const gainAcc = await ensureAccountByCode(tx, params.companyId, {
      accountCode: '4210',
      accountName: 'Inventory Excess / Count Gain',
      accountType: 'INCOME',
      subType: 'GENERAL',
      statementGroup: 'REVENUE',
      cashFlowCategory: 'OPERATING',
    });

    const jeLines: JournalLineInput[] = [];
    if (totalExcessValue > 0) {
      jeLines.push({
        accountId: invAccount.id,
        branchId: session.branchId,
        debit: totalExcessValue,
        credit: 0,
        narration: `Physical count excess stock (${voucherNumber})`,
      });
      jeLines.push({
        accountId: gainAcc.id,
        branchId: session.branchId,
        debit: 0,
        credit: totalExcessValue,
        narration: `Inventory excess gain (${session.sessionNumber})`,
      });
    }
    if (totalShortageValue > 0) {
      jeLines.push({
        accountId: shortageAcc.id,
        branchId: session.branchId,
        debit: totalShortageValue,
        credit: 0,
        narration: `Physical count shortage loss (${voucherNumber})`,
      });
      jeLines.push({
        accountId: invAccount.id,
        branchId: session.branchId,
        debit: 0,
        credit: totalShortageValue,
        narration: `Inventory reduction for shortage (${session.sessionNumber})`,
      });
    }
    const dmgExpVal = round2(totalDamagedValue + totalExpiredValue);
    if (dmgExpVal > 0) {
      jeLines.push({
        accountId: damageExpiryAcc.id,
        branchId: session.branchId,
        debit: dmgExpVal,
        credit: 0,
        narration: `Damaged & expired stock write-off/quarantine (${voucherNumber})`,
      });
      jeLines.push({
        accountId: invAccount.id,
        branchId: session.branchId,
        debit: 0,
        credit: dmgExpVal,
        narration: `Sellable inventory reduced for damaged/expired stock (${session.sessionNumber})`,
      });
    }

    if (jeLines.length >= 2) {
      const je = await postJournalEntry(tx, {
        companyId: params.companyId,
        branchId: session.branchId,
        voucherType: 'ADJUSTMENT',
        entryDate: voucherDate,
        description: `Stock Adjustment Voucher ${voucherNumber} (${session.sessionNumber})`,
        referenceType: 'STOCK_ADJUSTMENT_VOUCHER',
        referenceId: voucher.id,
        createdBy: params.userId,
        lines: jeLines,
      });
      journalEntryId = je.id;
    }
  }

  const netAdjustmentValue = round2(
    totalExcessValue - totalShortageValue - totalDamagedValue - totalExpiredValue
  );

  const [updatedVoucher] = await tx
    .update(stockAdjustmentVouchers)
    .set({
      totalShortageQty: totalShortageQty.toFixed(3),
      totalExcessQty: totalExcessQty.toFixed(3),
      totalDamagedQty: totalDamagedQty.toFixed(3),
      totalExpiredQty: totalExpiredQty.toFixed(3),
      totalShortageValue: totalShortageValue.toFixed(2),
      totalExcessValue: totalExcessValue.toFixed(2),
      totalDamagedValue: totalDamagedValue.toFixed(2),
      totalExpiredValue: totalExpiredValue.toFixed(2),
      netAdjustmentValue: netAdjustmentValue.toFixed(2),
      journalEntryId,
    })
    .where(eq(stockAdjustmentVouchers.id, voucher.id))
    .returning();

  const [updatedSession] = await tx
    .update(stockCountSessions)
    .set({
      status: 'ADJUSTED',
      isStockLocked: false,
      adjustedBy: params.userId,
      adjustedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(stockCountSessions.id, session.id))
    .returning();

  await writeSessionAudit(tx, {
    companyId: params.companyId,
    branchId: session.branchId,
    userId: params.userId,
    userEmail: params.userEmail,
    entityType: 'STOCK_ADJUSTMENT_VOUCHER',
    entityId: updatedVoucher.id,
    action: 'POST_ADJUSTMENT_VOUCHER',
    newValues: {
      voucherNumber: updatedVoucher.voucherNumber,
      sessionNumber: session.sessionNumber,
      journalEntryId,
      totalShortageQty,
      totalExcessQty,
      totalDamagedQty,
      totalExpiredQty,
      netAdjustmentValue,
      adjustmentLineCount: voucherItemsCreated.length,
    },
  });

  return {
    deduplicated: false,
    voucher: updatedVoucher,
    session: updatedSession,
    items: voucherItemsCreated,
  };
}
