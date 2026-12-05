import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import {
  accounts,
  batchTraceabilityLogs,
  boms,
  companies,
  inventoryBalances,
  manufacturingOrderMaterials,
  manufacturingOrders,
  materialIssueItems,
  materialIssues,
  materialRequisitionItems,
  materialRequisitions,
  productionCompletions,
  productionWastageLogs,
  products,
  qualityInspections,
  repackingOrders,
  stockBatches,
} from '../../db/schema.ts';
import { round2, round4 } from '../../lib/pk-validators.ts';
import { postJournalEntry } from './accounting.service.ts';
import { convertToBaseUnits, deductStockFEFO, recordStockIn } from './inventory.service.ts';
import { HttpError } from './tenant-guard.ts';

export function todayIsoPKT(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Karachi' });
}

export function round3(val: number | string): number {
  const num = typeof val === 'string' ? parseFloat(val) : val;
  return Math.round((num + Number.EPSILON) * 1000) / 1000;
}

export function addDaysToIso(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + Math.max(0, Math.round(days)));
  return d.toISOString().slice(0, 10);
}

export interface ManufacturingSettings {
  enableRepacking?: boolean;
  enableQualityInspection?: boolean;
  requireQcBeforeFgReceipt?: boolean;
  autoPostAccounting?: boolean;
  defaultOverheadPct?: number;
}

export async function assertCompanyManufacturingEnabled(
  tx: any,
  companyId: string,
  options?: { requireRepacking?: boolean; requireQc?: boolean }
): Promise<{ company: any; settings: ManufacturingSettings }> {
  const [comp] = await tx.select().from(companies).where(eq(companies.id, companyId)).limit(1);
  if (!comp) {
    throw new HttpError(404, 'Company not found.');
  }
  if (!comp.enableManufacturing) {
    throw new HttpError(
      403,
      `Manufacturing & Repacking module is not enabled for ${comp.name}. Enable it in Company Settings to access production workflows.`
    );
  }
  const settings: ManufacturingSettings = (comp.manufacturingSettings as ManufacturingSettings) || {};
  if (options?.requireRepacking && settings.enableRepacking === false) {
    throw new HttpError(403, `Repacking is disabled in ${comp.name}'s manufacturing configuration.`);
  }
  if (options?.requireQc && settings.enableQualityInspection === false) {
    throw new HttpError(403, `Quality inspection is disabled in ${comp.name}'s manufacturing configuration.`);
  }
  return { company: comp, settings };
}

export async function ensureManufacturingAccounts(tx: any, companyId: string) {
  const required = [
    {
      code: '1200',
      name: 'Inventory Asset',
      type: 'ASSET',
      subType: 'INVENTORY',
    },
    {
      code: '1210',
      name: 'Work-in-Progress Inventory',
      type: 'ASSET',
      subType: 'WIP',
    },
    {
      code: '5020',
      name: 'Manufacturing Overhead & Conversion Absorbed',
      type: 'EXPENSE',
      subType: 'MFG_OVERHEAD',
    },
    {
      code: '5030',
      name: 'Production Wastage & Scrap Loss',
      type: 'EXPENSE',
      subType: 'MFG_WASTAGE',
    },
    {
      code: '5040',
      name: 'Direct Labor Applied',
      type: 'EXPENSE',
      subType: 'MFG_LABOR',
    },
  ];

  const existing = await tx
    .select()
    .from(accounts)
    .where(and(eq(accounts.companyId, companyId), inArray(accounts.accountCode, required.map((r) => r.code))));

  const byCode = new Map<string, any>(existing.map((a: any) => [a.accountCode, a]));

  for (const spec of required) {
    if (!byCode.has(spec.code)) {
      const [inserted] = await tx
        .insert(accounts)
        .values({
          companyId,
          accountCode: spec.code,
          accountName: spec.name,
          accountType: spec.type,
          subType: spec.subType,
          isPostable: true,
        })
        .returning();
      byCode.set(spec.code, inserted);
    }
  }

  return {
    inventory: byCode.get('1200'),
    wip: byCode.get('1210'),
    overhead: byCode.get('5020'),
    wastage: byCode.get('5030'),
    labor: byCode.get('5040'),
  };
}

async function computeRemainingMoWip(tx: any, companyId: string, mo: any): Promise<number> {
  const postedCompletions = await tx
    .select({
      materialCost: productionCompletions.materialCost,
      wastageCost: productionCompletions.wastageCost,
    })
    .from(productionCompletions)
    .where(
      and(
        eq(productionCompletions.companyId, companyId),
        eq(productionCompletions.manufacturingOrderId, mo.id),
        eq(productionCompletions.fgReceiptPosted, true)
      )
    );

  const absorbedFromCompletions = postedCompletions.reduce(
    (s: number, c: any) => s + Number(c.materialCost ?? 0) + Number(c.wastageCost ?? 0),
    0
  );

  const standaloneWastages = await tx
    .select({
      totalCost: productionWastageLogs.totalCost,
      wastageStage: productionWastageLogs.wastageStage,
      completionId: productionWastageLogs.completionId,
      journalEntryId: productionWastageLogs.journalEntryId,
    })
    .from(productionWastageLogs)
    .where(
      and(
        eq(productionWastageLogs.companyId, companyId),
        eq(productionWastageLogs.manufacturingOrderId, mo.id)
      )
    );

  const absorbedFromWastage = standaloneWastages
    .filter((w: any) => !w.completionId && w.journalEntryId && w.wastageStage !== 'WAREHOUSE_DAMAGE')
    .reduce((s: number, w: any) => s + Number(w.totalCost ?? 0), 0);

  return Math.max(0, round2(Number(mo.actualMaterialCost ?? 0) - absorbedFromCompletions - absorbedFromWastage));
}

export async function issueMaterialsToMo(
  tx: any,
  params: {
    companyId: string;
    moId: string;
    requisitionId?: string | null;
    warehouseId?: string | null;
    issueDate?: string;
    items: {
      productId: string;
      unitId: string;
      qty: number;
      specificBatchId?: string | null;
    }[];
    notes?: string;
    idempotencyKey?: string | null;
    issuedBy: string;
  }
) {
  const { settings } = await assertCompanyManufacturingEnabled(tx, params.companyId);

  if (params.idempotencyKey) {
    const [existing] = await tx
      .select()
      .from(materialIssues)
      .where(
        and(eq(materialIssues.companyId, params.companyId), eq(materialIssues.idempotencyKey, params.idempotencyKey))
      )
      .limit(1);
    if (existing) {
      return existing;
    }
  }

  const [mo] = await tx
    .select()
    .from(manufacturingOrders)
    .where(and(eq(manufacturingOrders.id, params.moId), eq(manufacturingOrders.companyId, params.companyId)))
    .for('update');

  if (!mo) {
    throw new HttpError(404, 'Manufacturing order not found.');
  }
  if (['CANCELLED', 'CLOSED', 'COMPLETED'].includes(mo.status)) {
    throw new HttpError(400, `Cannot issue materials to manufacturing order in ${mo.status} status.`);
  }
  if (!params.items || params.items.length === 0) {
    throw new HttpError(400, 'At least one material item is required for material issue.');
  }

  const effectiveWarehouseId = params.warehouseId || mo.sourceWarehouseId;
  const issueDate = params.issueDate || todayIsoPKT();

  let reqHeader: any = null;
  let reqItemsMap = new Map<string, any>();
  if (params.requisitionId) {
    const [reqRow] = await tx
      .select()
      .from(materialRequisitions)
      .where(
        and(eq(materialRequisitions.id, params.requisitionId), eq(materialRequisitions.companyId, params.companyId))
      )
      .for('update');
    if (!reqRow) {
      throw new HttpError(404, 'Material requisition not found.');
    }
    if (reqRow.manufacturingOrderId !== mo.id) {
      throw new HttpError(400, 'Material requisition does not belong to this manufacturing order.');
    }
    if (!['APPROVED', 'PARTIALLY_ISSUED'].includes(reqRow.status)) {
      throw new HttpError(400, `Requisition must be APPROVED before material issue (current: ${reqRow.status}).`);
    }
    reqHeader = reqRow;
    const rItems = await tx
      .select()
      .from(materialRequisitionItems)
      .where(eq(materialRequisitionItems.requisitionId, reqRow.id));
    reqItemsMap = new Map<string, any>(rItems.map((ri: any) => [ri.productId, ri]));
  }

  const moMaterials = await tx
    .select()
    .from(manufacturingOrderMaterials)
    .where(eq(manufacturingOrderMaterials.moId, mo.id));
  const moMatMap = new Map<string, any>(moMaterials.map((m: any) => [m.componentProductId, m]));

  const issueNumber = `MIS-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`;

  const [issueRow] = await tx
    .insert(materialIssues)
    .values({
      companyId: params.companyId,
      branchId: mo.branchId,
      warehouseId: effectiveWarehouseId,
      manufacturingOrderId: mo.id,
      requisitionId: reqHeader?.id ?? null,
      issueNumber,
      issueDate,
      issueType: 'ISSUE',
      totalCost: '0.00',
      notes: params.notes ?? null,
      idempotencyKey: params.idempotencyKey ?? null,
      issuedBy: params.issuedBy,
    })
    .returning();

  let totalIssueCost = 0;

  for (const item of params.items) {
    if (!item.qty || item.qty <= 0) {
      throw new HttpError(400, 'Material issue quantity must be greater than zero.');
    }
    const baseQty = await convertToBaseUnits(tx, params.companyId, item.productId, item.unitId, item.qty);

    const deducted = await deductStockFEFO(tx, {
      companyId: params.companyId,
      warehouseId: effectiveWarehouseId,
      productId: item.productId,
      requiredBaseQty: baseQty,
      movementType: 'PRODUCTION_OUT',
      referenceType: 'MATERIAL_ISSUE',
      referenceId: issueRow.id,
      notes: `Issued to ${mo.moNumber} (${issueNumber})`,
      createdBy: params.issuedBy,
      specificBatchId: item.specificBatchId || undefined,
    });

    for (const alloc of deducted.allocations) {
      const lineCost = round2(alloc.qtyDeducted * alloc.costPrice);
      await tx.insert(materialIssueItems).values({
        materialIssueId: issueRow.id,
        companyId: params.companyId,
        productId: item.productId,
        batchId: alloc.batchId,
        batchNumber: alloc.batchNumber,
        qtyBaseUnits: alloc.qtyDeducted.toFixed(4),
        unitCost: round4(alloc.costPrice).toFixed(4),
        lineCost: lineCost.toFixed(2),
      });
    }

    totalIssueCost = round2(totalIssueCost + deducted.totalCogs);

    const existingMoMat = moMatMap.get(item.productId);
    if (existingMoMat) {
      const newIssued = round3(Number(existingMoMat.issuedBaseQty) + baseQty);
      const newConsumed = round3(Number(existingMoMat.consumedBaseQty) + baseQty);
      const newCost = round2(Number(existingMoMat.totalActualCost) + deducted.totalCogs);
      const avgUnitCost = newConsumed > 0 ? round4(newCost / newConsumed) : 0;

      await tx
        .update(manufacturingOrderMaterials)
        .set({
          issuedBaseQty: newIssued.toFixed(4),
          consumedBaseQty: newConsumed.toFixed(4),
          unitCost: avgUnitCost.toFixed(4),
          totalActualCost: newCost.toFixed(2),
        })
        .where(eq(manufacturingOrderMaterials.id, existingMoMat.id));
    } else {
      const unitCostAvg = baseQty > 0 ? round4(deducted.totalCogs / baseQty) : 0;
      const [createdMat] = await tx
        .insert(manufacturingOrderMaterials)
        .values({
          moId: mo.id,
          companyId: params.companyId,
          componentProductId: item.productId,
          unitId: item.unitId,
          plannedQty: '0.0000',
          plannedBaseQty: '0.0000',
          wastageAllowancePct: '0.00',
          plannedWithWastageBaseQty: '0.0000',
          issuedBaseQty: baseQty.toFixed(4),
          consumedBaseQty: baseQty.toFixed(4),
          returnedBaseQty: '0.0000',
          wastageBaseQty: '0.0000',
          unitCost: unitCostAvg.toFixed(4),
          totalActualCost: deducted.totalCogs.toFixed(2),
        })
        .returning();
      moMatMap.set(item.productId, createdMat);
    }

    if (reqHeader && reqItemsMap.has(item.productId)) {
      const rItem = reqItemsMap.get(item.productId);
      const nextIssued = round3(Number(rItem.issuedBaseQty) + baseQty);
      await tx
        .update(materialRequisitionItems)
        .set({ issuedBaseQty: nextIssued.toFixed(4) })
        .where(eq(materialRequisitionItems.id, rItem.id));
      rItem.issuedBaseQty = nextIssued.toFixed(4);
    }
  }

  if (reqHeader) {
    const allReqItems = Array.from(reqItemsMap.values());
    const fullyIssued = allReqItems.every(
      (ri: any) => Number(ri.issuedBaseQty) >= Number(ri.requestedBaseQty) - 0.001
    );
    await tx
      .update(materialRequisitions)
      .set({
        status: fullyIssued ? 'ISSUED' : 'PARTIALLY_ISSUED',
        updatedAt: new Date(),
      })
      .where(eq(materialRequisitions.id, reqHeader.id));
  }

  let journalEntryId: string | null = null;
  if (settings.autoPostAccounting !== false && totalIssueCost > 0) {
    const accts = await ensureManufacturingAccounts(tx, params.companyId);
    const je = await postJournalEntry(tx, {
      companyId: params.companyId,
      branchId: mo.branchId,
      voucherType: 'JV',
      entryDate: issueDate,
      description: `Material Issue ${issueNumber} for MO ${mo.moNumber}`,
      referenceType: 'MATERIAL_ISSUE',
      referenceId: issueRow.id,
      createdBy: params.issuedBy,
      lines: [
        {
          accountId: accts.wip.id,
          debit: totalIssueCost,
          credit: 0,
          narration: `Raw materials issued to WIP (${mo.moNumber})`,
        },
        {
          accountId: accts.inventory.id,
          debit: 0,
          credit: totalIssueCost,
          narration: `Inventory deducted (${issueNumber})`,
        },
      ],
    });
    journalEntryId = je.id;
  }

  const [updatedIssue] = await tx
    .update(materialIssues)
    .set({
      totalCost: totalIssueCost.toFixed(2),
      journalEntryId,
    })
    .where(eq(materialIssues.id, issueRow.id))
    .returning();

  const nextMoStatus =
    mo.status === 'PLANNED' || mo.status === 'RELEASED' ? 'MATERIAL_ISSUED' : mo.status;

  await tx
    .update(manufacturingOrders)
    .set({
      actualMaterialCost: round2(Number(mo.actualMaterialCost) + totalIssueCost).toFixed(2),
      actualStartDate: mo.actualStartDate ?? issueDate,
      status: nextMoStatus,
      updatedAt: new Date(),
    })
    .where(eq(manufacturingOrders.id, mo.id));

  return updatedIssue;
}

export async function returnUnusedMaterialsFromMo(
  tx: any,
  params: {
    companyId: string;
    moId: string;
    warehouseId?: string | null;
    returnDate?: string;
    items: {
      productId: string;
      batchId: string;
      unitId: string;
      qty: number;
    }[];
    notes?: string;
    idempotencyKey?: string | null;
    returnedBy: string;
  }
) {
  const { settings } = await assertCompanyManufacturingEnabled(tx, params.companyId);

  if (params.idempotencyKey) {
    const [existing] = await tx
      .select()
      .from(materialIssues)
      .where(
        and(eq(materialIssues.companyId, params.companyId), eq(materialIssues.idempotencyKey, params.idempotencyKey))
      )
      .limit(1);
    if (existing) {
      return existing;
    }
  }

  const [mo] = await tx
    .select()
    .from(manufacturingOrders)
    .where(and(eq(manufacturingOrders.id, params.moId), eq(manufacturingOrders.companyId, params.companyId)))
    .for('update');

  if (!mo) {
    throw new HttpError(404, 'Manufacturing order not found.');
  }
  if (['CANCELLED', 'CLOSED'].includes(mo.status)) {
    throw new HttpError(400, `Cannot return materials for manufacturing order in ${mo.status} status.`);
  }
  if (!params.items || params.items.length === 0) {
    throw new HttpError(400, 'At least one item is required for material return.');
  }

  const effectiveWarehouseId = params.warehouseId || mo.sourceWarehouseId;
  const returnDate = params.returnDate || todayIsoPKT();

  const moMaterials = await tx
    .select()
    .from(manufacturingOrderMaterials)
    .where(eq(manufacturingOrderMaterials.moId, mo.id));
  const moMatMap = new Map<string, any>(moMaterials.map((m: any) => [m.componentProductId, m]));

  // Lookup original issued costs per batch for this MO
  const priorIssues = await tx
    .select()
    .from(materialIssues)
    .where(and(eq(materialIssues.companyId, params.companyId), eq(materialIssues.manufacturingOrderId, mo.id)));
  const issueIds = priorIssues.filter((i: any) => i.issueType === 'ISSUE').map((i: any) => i.id);
  const priorIssueItems =
    issueIds.length > 0
      ? await tx
          .select()
          .from(materialIssueItems)
          .where(inArray(materialIssueItems.materialIssueId, issueIds))
      : [];

  const returnNumber = `MRT-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`;

  const [returnRow] = await tx
    .insert(materialIssues)
    .values({
      companyId: params.companyId,
      branchId: mo.branchId,
      warehouseId: effectiveWarehouseId,
      manufacturingOrderId: mo.id,
      issueNumber: returnNumber,
      issueDate: returnDate,
      issueType: 'RETURN',
      totalCost: '0.00',
      notes: params.notes ?? null,
      idempotencyKey: params.idempotencyKey ?? null,
      issuedBy: params.returnedBy,
    })
    .returning();

  let totalReturnCost = 0;

  for (const item of params.items) {
    if (!item.qty || item.qty <= 0) {
      throw new HttpError(400, 'Return quantity must be greater than zero.');
    }
    const baseQty = await convertToBaseUnits(tx, params.companyId, item.productId, item.unitId, item.qty);

    const moMat = moMatMap.get(item.productId);
    if (!moMat) {
      throw new HttpError(400, 'Material was not issued to this manufacturing order.');
    }
    const netAvailableToReturn = round3(Number(moMat.consumedBaseQty) - Number(moMat.wastageBaseQty));
    if (baseQty > netAvailableToReturn + 0.001) {
      throw new HttpError(
        400,
        `Return quantity (${baseQty}) exceeds net unreturned material (${netAvailableToReturn.toFixed(3)}) on this MO.`
      );
    }

    const [batch] = await tx
      .select()
      .from(stockBatches)
      .where(and(eq(stockBatches.id, item.batchId), eq(stockBatches.companyId, params.companyId)));
    if (!batch || batch.productId !== item.productId) {
      throw new HttpError(404, 'Selected batch does not match returned material.');
    }

    const matchingIssuedLines = priorIssueItems.filter(
      (ii: any) => ii.productId === item.productId && ii.batchId === item.batchId
    );
    const issuedUnitCost =
      matchingIssuedLines.length > 0
        ? Number(matchingIssuedLines[0].unitCost)
        : Number(batch.unitCost || moMat.unitCost || 0);

    const lineCost = round2(baseQty * issuedUnitCost);

    await recordStockIn(tx, {
      companyId: params.companyId,
      warehouseId: effectiveWarehouseId,
      productId: item.productId,
      batchNumber: batch.batchNumber,
      lotNumber: batch.lotNumber,
      mfgDate: batch.mfgDate,
      expiryDate: batch.expiryDate,
      qtyBaseUnits: baseQty,
      unitCostBase: issuedUnitCost,
      movementType: 'PRODUCTION_RETURN',
      bucket: 'AVAILABLE',
      referenceType: 'MATERIAL_RETURN',
      referenceId: returnRow.id,
      notes: `Returned unused material from ${mo.moNumber} (${returnNumber})`,
      createdBy: params.returnedBy,
    });

    await tx.insert(materialIssueItems).values({
      materialIssueId: returnRow.id,
      companyId: params.companyId,
      productId: item.productId,
      batchId: batch.id,
      batchNumber: batch.batchNumber,
      qtyBaseUnits: baseQty.toFixed(4),
      unitCost: round4(issuedUnitCost).toFixed(4),
      lineCost: lineCost.toFixed(2),
    });

    totalReturnCost = round2(totalReturnCost + lineCost);

    const newReturned = round3(Number(moMat.returnedBaseQty) + baseQty);
    const newConsumed = Math.max(0, round3(Number(moMat.consumedBaseQty) - baseQty));
    const newCost = Math.max(0, round2(Number(moMat.totalActualCost) - lineCost));

    await tx
      .update(manufacturingOrderMaterials)
      .set({
        returnedBaseQty: newReturned.toFixed(4),
        consumedBaseQty: newConsumed.toFixed(4),
        totalActualCost: newCost.toFixed(2),
      })
      .where(eq(manufacturingOrderMaterials.id, moMat.id));
  }

  let journalEntryId: string | null = null;
  if (settings.autoPostAccounting !== false && totalReturnCost > 0) {
    const remainingWip = await computeRemainingMoWip(tx, params.companyId, mo);
    const glAmount = Math.min(totalReturnCost, remainingWip > 0 ? remainingWip : totalReturnCost);
    const accts = await ensureManufacturingAccounts(tx, params.companyId);
    const je = await postJournalEntry(tx, {
      companyId: params.companyId,
      branchId: mo.branchId,
      voucherType: 'JV',
      entryDate: returnDate,
      description: `Material Return ${returnNumber} from MO ${mo.moNumber}`,
      referenceType: 'MATERIAL_RETURN',
      referenceId: returnRow.id,
      createdBy: params.returnedBy,
      lines: [
        {
          accountId: accts.inventory.id,
          debit: glAmount,
          credit: 0,
          narration: `Unused materials returned to warehouse (${returnNumber})`,
        },
        {
          accountId: accts.wip.id,
          debit: 0,
          credit: glAmount,
          narration: `WIP credited for returned materials (${mo.moNumber})`,
        },
      ],
    });
    journalEntryId = je.id;
  }

  const [updatedReturn] = await tx
    .update(materialIssues)
    .set({
      totalCost: totalReturnCost.toFixed(2),
      journalEntryId,
    })
    .where(eq(materialIssues.id, returnRow.id))
    .returning();

  await tx
    .update(manufacturingOrders)
    .set({
      actualMaterialCost: Math.max(0, round2(Number(mo.actualMaterialCost) - totalReturnCost)).toFixed(2),
      updatedAt: new Date(),
    })
    .where(eq(manufacturingOrders.id, mo.id));

  return updatedReturn;
}

export async function recordProductionWastage(
  tx: any,
  params: {
    companyId: string;
    branchId: string;
    warehouseId: string;
    manufacturingOrderId?: string | null;
    repackingOrderId?: string | null;
    productId: string;
    batchId?: string | null;
    wastageDate?: string;
    wastageStage: 'MATERIAL_ISSUE' | 'IN_PROCESS' | 'COMPLETION' | 'QC_REJECT' | 'REPACKING';
    reason: 'SPILLAGE' | 'MACHINE_FAULT' | 'PACKAGING_DAMAGE' | 'QC_REJECT' | 'TRIMMING_LOSS' | 'EXPIRED' | 'OTHER';
    qtyBaseUnits: number;
    scrapRecoveredAmount?: number;
    deductFromWarehouse?: boolean;
    notes?: string;
    recordedBy: string;
  }
) {
  const { settings } = await assertCompanyManufacturingEnabled(tx, params.companyId);

  if (!params.qtyBaseUnits || params.qtyBaseUnits <= 0) {
    throw new HttpError(400, 'Wastage quantity must be greater than zero.');
  }

  const wastageDate = params.wastageDate || todayIsoPKT();
  let mo: any = null;
  if (params.manufacturingOrderId) {
    const [m] = await tx
      .select()
      .from(manufacturingOrders)
      .where(
        and(eq(manufacturingOrders.id, params.manufacturingOrderId), eq(manufacturingOrders.companyId, params.companyId))
      )
      .for('update');
    if (!m) throw new HttpError(404, 'Manufacturing order not found.');
    mo = m;
  }

  let unitCost = 0;
  let totalCost = 0;
  let journalEntryId: string | null = null;
  let resolvedBatchId = params.batchId ?? null;

  if (params.deductFromWarehouse) {
    const deducted = await deductStockFEFO(tx, {
      companyId: params.companyId,
      warehouseId: params.warehouseId,
      productId: params.productId,
      requiredBaseQty: params.qtyBaseUnits,
      movementType: 'DAMAGE',
      referenceType: 'PRODUCTION_WASTAGE',
      referenceId: mo?.id ?? params.repackingOrderId ?? params.productId,
      notes: `Production wastage (${params.reason})`,
      createdBy: params.recordedBy,
      specificBatchId: params.batchId || undefined,
    });
    totalCost = deducted.totalCogs;
    unitCost = params.qtyBaseUnits > 0 ? round4(totalCost / params.qtyBaseUnits) : 0;
    if (!resolvedBatchId && deducted.allocations[0]) {
      resolvedBatchId = deducted.allocations[0].batchId;
    }
  } else {
    if (resolvedBatchId) {
      const [b] = await tx
        .select()
        .from(stockBatches)
        .where(and(eq(stockBatches.id, resolvedBatchId), eq(stockBatches.companyId, params.companyId)));
      if (b) unitCost = Number(b.unitCost ?? 0);
    }
    if (unitCost === 0 && mo) {
      const [moMat] = await tx
        .select()
        .from(manufacturingOrderMaterials)
        .where(
          and(
            eq(manufacturingOrderMaterials.moId, mo.id),
            eq(manufacturingOrderMaterials.componentProductId, params.productId)
          )
        )
        .limit(1);
      if (moMat) unitCost = Number(moMat.unitCost ?? 0);
    }
    if (unitCost === 0) {
      const [bal] = await tx
        .select()
        .from(inventoryBalances)
        .where(
          and(
            eq(inventoryBalances.companyId, params.companyId),
            eq(inventoryBalances.warehouseId, params.warehouseId),
            eq(inventoryBalances.productId, params.productId)
          )
        )
        .limit(1);
      if (bal) unitCost = Number(bal.weightedAvgCost ?? 0);
    }
    if (unitCost === 0) {
      const [prod] = await tx
        .select()
        .from(products)
        .where(and(eq(products.id, params.productId), eq(products.companyId, params.companyId)));
      if (!prod) throw new HttpError(404, 'Product not found in active company.');
      unitCost = Number(prod.purchasePrice ?? 0);
    }
    totalCost = round2(params.qtyBaseUnits * unitCost);
  }

  if (settings.autoPostAccounting !== false && totalCost > 0) {
    const accts = await ensureManufacturingAccounts(tx, params.companyId);
    if (params.deductFromWarehouse) {
      const je = await postJournalEntry(tx, {
        companyId: params.companyId,
        branchId: params.branchId,
        voucherType: 'JV',
        entryDate: wastageDate,
        description: `Production Wastage (${params.reason}) - Warehouse Stock`,
        referenceType: 'PRODUCTION_WASTAGE',
        referenceId: mo?.id ?? params.repackingOrderId ?? params.productId,
        createdBy: params.recordedBy,
        lines: [
          {
            accountId: accts.wastage.id,
            debit: totalCost,
            credit: 0,
            narration: `Wastage & scrap loss (${params.wastageStage})`,
          },
          {
            accountId: accts.inventory.id,
            debit: 0,
            credit: totalCost,
            narration: `Inventory written off due to ${params.reason}`,
          },
        ],
      });
      journalEntryId = je.id;
    } else if (mo) {
      const remainingWip = await computeRemainingMoWip(tx, params.companyId, mo);
      const wipCredit = Math.min(totalCost, remainingWip);
      if (wipCredit > 0) {
        const je = await postJournalEntry(tx, {
          companyId: params.companyId,
          branchId: params.branchId,
          voucherType: 'JV',
          entryDate: wastageDate,
          description: `In-Process Wastage (${params.reason}) on MO ${mo.moNumber}`,
          referenceType: 'PRODUCTION_WASTAGE',
          referenceId: mo.id,
          createdBy: params.recordedBy,
          lines: [
            {
              accountId: accts.wastage.id,
              debit: wipCredit,
              credit: 0,
              narration: `In-process wastage loss on ${mo.moNumber}`,
            },
            {
              accountId: accts.wip.id,
              debit: 0,
              credit: wipCredit,
              narration: `WIP credited for wastage (${mo.moNumber})`,
            },
          ],
        });
        journalEntryId = je.id;
        totalCost = wipCredit;
      }
    }
  }

  const [log] = await tx
    .insert(productionWastageLogs)
    .values({
      companyId: params.companyId,
      branchId: params.branchId,
      warehouseId: params.warehouseId,
      manufacturingOrderId: params.manufacturingOrderId ?? null,
      repackingOrderId: params.repackingOrderId ?? null,
      productId: params.productId,
      batchId: resolvedBatchId,
      wastageDate,
      wastageStage: params.wastageStage,
      reason: params.reason,
      qtyBaseUnits: params.qtyBaseUnits.toFixed(3),
      unitCost: round4(unitCost).toFixed(4),
      totalCost: totalCost.toFixed(2),
      scrapRecoveredAmount: round2(params.scrapRecoveredAmount ?? 0).toFixed(2),
      journalEntryId,
      notes: params.notes ?? null,
      recordedBy: params.recordedBy,
    })
    .returning();

  if (mo) {
    const [moMat] = await tx
      .select()
      .from(manufacturingOrderMaterials)
      .where(
        and(
          eq(manufacturingOrderMaterials.moId, mo.id),
          eq(manufacturingOrderMaterials.componentProductId, params.productId)
        )
      )
      .limit(1);

    if (moMat) {
      await tx
        .update(manufacturingOrderMaterials)
        .set({
          wastageBaseQty: round3(Number(moMat.wastageBaseQty) + params.qtyBaseUnits).toFixed(4),
        })
        .where(eq(manufacturingOrderMaterials.id, moMat.id));
    }

    await tx
      .update(manufacturingOrders)
      .set({
        wastageBaseQty: round3(Number(mo.wastageBaseQty) + params.qtyBaseUnits).toFixed(3),
        wastageCost: round2(Number(mo.wastageCost) + totalCost).toFixed(2),
        updatedAt: new Date(),
      })
      .where(eq(manufacturingOrders.id, mo.id));
  }

  return log;
}

export async function recordQualityInspection(
  tx: any,
  params: {
    companyId: string;
    branchId: string;
    warehouseId: string;
    referenceType: 'MANUFACTURING_ORDER' | 'PRODUCTION_COMPLETION' | 'REPACKING_ORDER' | 'RAW_MATERIAL_BATCH';
    manufacturingOrderId?: string | null;
    completionId?: string | null;
    repackingOrderId?: string | null;
    productId: string;
    batchId?: string | null;
    batchNumber: string;
    inspectionDate?: string;
    sampleSizeQty: number;
    passedQty: number;
    failedQty: number;
    testParameters?: { parameter: string; standard: string; observed: string; passed: boolean }[];
    result: 'PENDING' | 'PASSED' | 'CONDITIONAL_PASS' | 'FAILED';
    inspectorName: string;
    notes?: string;
    inspectedBy: string;
  }
) {
  await assertCompanyManufacturingEnabled(tx, params.companyId, { requireQc: true });

  if (params.sampleSizeQty <= 0) {
    throw new HttpError(400, 'QC sample size must be greater than zero.');
  }

  const inspectionNumber = `QC-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`;

  const [qc] = await tx
    .insert(qualityInspections)
    .values({
      companyId: params.companyId,
      branchId: params.branchId,
      warehouseId: params.warehouseId,
      inspectionNumber,
      referenceType: params.referenceType,
      manufacturingOrderId: params.manufacturingOrderId ?? null,
      completionId: params.completionId ?? null,
      repackingOrderId: params.repackingOrderId ?? null,
      productId: params.productId,
      batchId: params.batchId ?? null,
      batchNumber: params.batchNumber,
      inspectionDate: params.inspectionDate || todayIsoPKT(),
      sampleSizeQty: params.sampleSizeQty.toFixed(3),
      passedQty: params.passedQty.toFixed(3),
      failedQty: params.failedQty.toFixed(3),
      testParametersJson: params.testParameters ?? [],
      result: params.result,
      inspectorName: params.inspectorName,
      notes: params.notes ?? null,
      inspectedBy: params.inspectedBy,
    })
    .returning();

  if (params.manufacturingOrderId) {
    await tx
      .update(manufacturingOrders)
      .set({
        qcStatus: params.result,
        updatedAt: new Date(),
      })
      .where(
        and(eq(manufacturingOrders.id, params.manufacturingOrderId), eq(manufacturingOrders.companyId, params.companyId))
      );
  }

  return qc;
}

export async function recordProductionCompletion(
  tx: any,
  params: {
    companyId: string;
    moId: string;
    completionDate?: string;
    producedQty: number;
    goodBaseQty?: number;
    rejectedBaseQty?: number;
    wastageBaseQty?: number;
    batchNumber: string;
    lotNumber?: string | null;
    mfgDate: string;
    expiryDate?: string | null;
    materialCost?: number;
    laborCost?: number;
    overheadCost?: number;
    machineryCost?: number;
    wastageCost?: number;
    isFinalCompletion?: boolean;
    notes?: string;
    idempotencyKey?: string | null;
    createdBy: string;
  }
) {
  const { settings } = await assertCompanyManufacturingEnabled(tx, params.companyId);

  if (params.idempotencyKey) {
    const [existing] = await tx
      .select()
      .from(productionCompletions)
      .where(
        and(
          eq(productionCompletions.companyId, params.companyId),
          eq(productionCompletions.idempotencyKey, params.idempotencyKey)
        )
      )
      .limit(1);
    if (existing) {
      return existing;
    }
  }

  const [mo] = await tx
    .select()
    .from(manufacturingOrders)
    .where(and(eq(manufacturingOrders.id, params.moId), eq(manufacturingOrders.companyId, params.companyId)))
    .for('update');

  if (!mo) {
    throw new HttpError(404, 'Manufacturing order not found.');
  }
  if (['CANCELLED', 'CLOSED', 'COMPLETED'].includes(mo.status)) {
    throw new HttpError(400, `Cannot record completion for manufacturing order in ${mo.status} status.`);
  }
  if (!params.producedQty || params.producedQty <= 0) {
    throw new HttpError(400, 'Produced quantity must be greater than zero.');
  }

  const completionDate = params.completionDate || todayIsoPKT();
  let resolvedExpiryDate = params.expiryDate || null;
  if (!resolvedExpiryDate && mo.bomId) {
    const [bom] = await tx.select().from(boms).where(eq(boms.id, mo.bomId)).limit(1);
    if (bom?.shelfLifeDays && Number(bom.shelfLifeDays) > 0) {
      resolvedExpiryDate = addDaysToIso(params.mfgDate, Number(bom.shelfLifeDays));
    }
  }
  if (resolvedExpiryDate && resolvedExpiryDate < params.mfgDate) {
    throw new HttpError(400, 'Expiry date cannot be earlier than manufacturing date.');
  }

  const producedBaseQty = await convertToBaseUnits(tx, params.companyId, mo.productId, mo.outputUnitId, params.producedQty);
  const rejectedBaseQty = round3(params.rejectedBaseQty ?? 0);
  const wastageBaseQty = round3(params.wastageBaseQty ?? 0);
  const goodBaseQty =
    params.goodBaseQty !== undefined
      ? round3(params.goodBaseQty)
      : round3(producedBaseQty - rejectedBaseQty - wastageBaseQty);

  if (goodBaseQty < 0 || goodBaseQty + rejectedBaseQty > producedBaseQty + 0.001) {
    throw new HttpError(400, 'Good + rejected quantities cannot exceed total produced quantity.');
  }
  if (goodBaseQty === 0 && rejectedBaseQty === 0) {
    throw new HttpError(400, 'Good output quantity must be greater than zero.');
  }

  const remainingWip = await computeRemainingMoWip(tx, params.companyId, mo);
  const plannedBase = Number(mo.plannedBaseQty);
  const projectedTotalDone = Number(mo.completedBaseQty) + producedBaseQty;
  const isFinal = Boolean(params.isFinalCompletion) || (plannedBase > 0 && projectedTotalDone >= plannedBase - 0.001);

  let materialCost = 0;
  const explicitWastageCost = round2(params.wastageCost ?? 0);
  if (params.materialCost !== undefined) {
    materialCost = round2(params.materialCost);
    if (Number(mo.actualMaterialCost) > 0 && materialCost + explicitWastageCost > remainingWip + 0.05) {
      throw new HttpError(
        400,
        `Completion material + wastage cost (${(materialCost + explicitWastageCost).toFixed(2)}) exceeds remaining WIP balance (${remainingWip.toFixed(2)}).`
      );
    }
  } else if (isFinal) {
    materialCost = Math.max(0, round2(remainingWip - explicitWastageCost));
  } else if (plannedBase > 0) {
    const ratio = Math.min(1, producedBaseQty / plannedBase);
    materialCost = Math.min(Math.max(0, round2(remainingWip - explicitWastageCost)), round2(Number(mo.actualMaterialCost) * ratio));
  } else {
    materialCost = Math.max(0, round2(remainingWip - explicitWastageCost));
  }

  const laborCost = round2(params.laborCost ?? 0);
  const overheadCost = round2(params.overheadCost ?? 0);
  const machineryCost = round2(params.machineryCost ?? 0);
  const totalCost = round2(materialCost + laborCost + overheadCost + machineryCost);
  const unitCost = goodBaseQty > 0 ? round4(totalCost / goodBaseQty) : 0;

  const completionNumber = `CMP-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`;

  const [comp] = await tx
    .insert(productionCompletions)
    .values({
      companyId: params.companyId,
      branchId: mo.branchId,
      warehouseId: mo.targetWarehouseId,
      manufacturingOrderId: mo.id,
      completionNumber,
      completionDate,
      outputProductId: mo.productId,
      outputUnitId: mo.outputUnitId,
      producedQty: params.producedQty.toFixed(3),
      producedBaseQty: producedBaseQty.toFixed(3),
      goodBaseQty: goodBaseQty.toFixed(3),
      rejectedBaseQty: rejectedBaseQty.toFixed(3),
      wastageBaseQty: wastageBaseQty.toFixed(3),
      batchNumber: params.batchNumber.trim(),
      lotNumber: params.lotNumber ?? null,
      mfgDate: params.mfgDate,
      expiryDate: resolvedExpiryDate,
      materialCost: materialCost.toFixed(2),
      laborCost: laborCost.toFixed(2),
      overheadCost: overheadCost.toFixed(2),
      machineryCost: machineryCost.toFixed(2),
      wastageCost: explicitWastageCost.toFixed(2),
      totalCost: totalCost.toFixed(2),
      unitCost: unitCost.toFixed(4),
      status: 'PENDING_APPROVAL',
      fgReceiptPosted: false,
      notes: params.notes ?? null,
      idempotencyKey: params.idempotencyKey ?? null,
      createdBy: params.createdBy,
    })
    .returning();

  if (wastageBaseQty > 0) {
    await tx.insert(productionWastageLogs).values({
      companyId: params.companyId,
      branchId: mo.branchId,
      warehouseId: mo.targetWarehouseId,
      manufacturingOrderId: mo.id,
      completionId: comp.id,
      productId: mo.productId,
      wastageDate: completionDate,
      wastageStage: 'COMPLETION',
      reason: 'OTHER',
      qtyBaseUnits: wastageBaseQty.toFixed(3),
      unitCost: wastageBaseQty > 0 ? round4(explicitWastageCost / wastageBaseQty).toFixed(4) : '0.0000',
      totalCost: explicitWastageCost.toFixed(2),
      scrapRecoveredAmount: '0.00',
      notes: `Recorded with completion ${completionNumber}`,
      recordedBy: params.createdBy,
    });
  }

  await tx
    .update(manufacturingOrders)
    .set({
      status: settings.requireQcBeforeFgReceipt ? 'QC_PENDING' : 'IN_PROGRESS',
      actualStartDate: mo.actualStartDate ?? completionDate,
      targetBatchNumber: params.batchNumber.trim(),
      lotNumber: params.lotNumber ?? mo.lotNumber,
      mfgDate: params.mfgDate,
      expiryDate: resolvedExpiryDate,
      updatedAt: new Date(),
    })
    .where(eq(manufacturingOrders.id, mo.id));

  return comp;
}

export async function approveAndPostFgReceipt(
  tx: any,
  params: {
    companyId: string;
    completionId: string;
    closeMo?: boolean;
    approvedBy: string;
  }
) {
  const { settings } = await assertCompanyManufacturingEnabled(tx, params.companyId);

  const [comp] = await tx
    .select()
    .from(productionCompletions)
    .where(and(eq(productionCompletions.id, params.completionId), eq(productionCompletions.companyId, params.companyId)))
    .for('update');

  if (!comp) {
    throw new HttpError(404, 'Production completion record not found.');
  }
  if (comp.fgReceiptPosted || comp.status === 'APPROVED') {
    throw new HttpError(409, 'Finished goods receipt has already been posted for this completion.');
  }
  if (comp.status === 'REJECTED') {
    throw new HttpError(400, 'Cannot post finished goods receipt for a rejected completion.');
  }

  const [mo] = await tx
    .select()
    .from(manufacturingOrders)
    .where(and(eq(manufacturingOrders.id, comp.manufacturingOrderId), eq(manufacturingOrders.companyId, params.companyId)))
    .for('update');
  if (!mo) {
    throw new HttpError(404, 'Parent manufacturing order not found.');
  }

  if (settings.requireQcBeforeFgReceipt) {
    const qcs = await tx
      .select()
      .from(qualityInspections)
      .where(
        and(
          eq(qualityInspections.companyId, params.companyId),
          eq(qualityInspections.manufacturingOrderId, mo.id)
        )
      )
      .orderBy(desc(qualityInspections.createdAt));

    const latestQc = qcs[0];
    if (!latestQc || !['PASSED', 'CONDITIONAL_PASS'].includes(latestQc.result)) {
      throw new HttpError(
        400,
        'Quality Inspection PASSED (or CONDITIONAL_PASS) is required before posting Finished Goods Receipt.'
      );
    }
  }

  const goodBaseQty = Number(comp.goodBaseQty);
  const materialCost = Number(comp.materialCost);
  const laborCost = Number(comp.laborCost);
  const overheadCost = Number(comp.overheadCost);
  const machineryCost = Number(comp.machineryCost);
  const wastageCost = Number(comp.wastageCost);
  const totalCost = Number(comp.totalCost);
  const unitCost = Number(comp.unitCost);

  let outputBatchId: string | null = null;
  if (goodBaseQty > 0) {
    const stockInRes = await recordStockIn(tx, {
      companyId: params.companyId,
      warehouseId: comp.warehouseId,
      productId: comp.outputProductId,
      batchNumber: comp.batchNumber,
      lotNumber: comp.lotNumber,
      mfgDate: comp.mfgDate,
      expiryDate: comp.expiryDate,
      qtyBaseUnits: goodBaseQty,
      unitCostBase: unitCost,
      movementType: 'PRODUCTION_IN',
      bucket: 'AVAILABLE',
      referenceType: 'PRODUCTION_COMPLETION',
      referenceId: comp.id,
      notes: `Approved FG Receipt ${comp.completionNumber} for MO ${mo.moNumber}`,
      createdBy: params.approvedBy,
    });
    outputBatchId = stockInRes.batch.id;

    // Build Batch Traceability from all raw material batches issued to this MO
    const moIssues = await tx
      .select()
      .from(materialIssues)
      .where(and(eq(materialIssues.companyId, params.companyId), eq(materialIssues.manufacturingOrderId, mo.id)));
    const issueIds = moIssues.filter((i: any) => i.issueType === 'ISSUE').map((i: any) => i.id);
    if (issueIds.length > 0) {
      const issuedItems = await tx
        .select()
        .from(materialIssueItems)
        .where(inArray(materialIssueItems.materialIssueId, issueIds));

      const aggInputs = new Map<
        string,
        { productId: string; batchId: string; batchNumber: string; qty: number }
      >();
      for (const ii of issuedItems) {
        const key = `${ii.productId}::${ii.batchId}`;
        const prev = aggInputs.get(key) ?? {
          productId: ii.productId,
          batchId: ii.batchId,
          batchNumber: ii.batchNumber,
          qty: 0,
        };
        prev.qty = round3(prev.qty + Number(ii.qtyBaseUnits));
        aggInputs.set(key, prev);
      }

      if (aggInputs.size > 0) {
        await tx.insert(batchTraceabilityLogs).values(
          Array.from(aggInputs.values()).map((inp) => ({
            companyId: params.companyId,
            eventType: 'MANUFACTURING_COMPLETION',
            referenceId: comp.id,
            referenceNumber: comp.completionNumber,
            outputProductId: comp.outputProductId,
            outputBatchId: outputBatchId!,
            outputBatchNumber: comp.batchNumber,
            outputMfgDate: comp.mfgDate,
            outputExpiryDate: comp.expiryDate ?? null,
            outputQtyBase: goodBaseQty.toFixed(3),
            inputProductId: inp.productId,
            inputBatchId: inp.batchId,
            inputBatchNumber: inp.batchNumber,
            inputQtyBase: inp.qty.toFixed(4),
          }))
        );
      }
    }
  }

  let journalEntryId: string | null = null;
  if (settings.autoPostAccounting !== false) {
    const accts = await ensureManufacturingAccounts(tx, params.companyId);
    const lines: any[] = [];

    if (totalCost > 0) {
      lines.push({
        accountId: accts.inventory.id,
        debit: totalCost,
        credit: 0,
        narration: `Finished goods inventory received (${comp.completionNumber})`,
      });
    }
    if (wastageCost > 0) {
      lines.push({
        accountId: accts.wastage.id,
        debit: wastageCost,
        credit: 0,
        narration: `Completion wastage & scrap (${comp.completionNumber})`,
      });
    }

    const wipTotal = round2(materialCost + wastageCost);
    if (wipTotal > 0) {
      const remainingWip = await computeRemainingMoWip(tx, params.companyId, mo);
      const wipCred = Math.min(wipTotal, remainingWip);
      const varianceCred = round2(wipTotal - wipCred);
      if (wipCred > 0) {
        lines.push({
          accountId: accts.wip.id,
          debit: 0,
          credit: wipCred,
          narration: `WIP absorbed into FG (${mo.moNumber})`,
        });
      }
      if (varianceCred > 0) {
        lines.push({
          accountId: accts.overhead.id,
          debit: 0,
          credit: varianceCred,
          narration: `Unissued material absorption variance (${mo.moNumber})`,
        });
      }
    }

    if (laborCost > 0) {
      lines.push({
        accountId: accts.labor.id,
        debit: 0,
        credit: laborCost,
        narration: `Direct labor applied (${comp.completionNumber})`,
      });
    }
    const totalOh = round2(overheadCost + machineryCost);
    if (totalOh > 0) {
      lines.push({
        accountId: accts.overhead.id,
        debit: 0,
        credit: totalOh,
        narration: `Overhead & machinery absorbed (${comp.completionNumber})`,
      });
    }

    if (lines.length >= 2) {
      const je = await postJournalEntry(tx, {
        companyId: params.companyId,
        branchId: comp.branchId,
        voucherType: 'JV',
        entryDate: comp.completionDate,
        description: `FG Receipt ${comp.completionNumber} (MO ${mo.moNumber})`,
        referenceType: 'PRODUCTION_COMPLETION',
        referenceId: comp.id,
        createdBy: params.approvedBy,
        lines,
      });
      journalEntryId = je.id;
    }
  }

  const [updatedComp] = await tx
    .update(productionCompletions)
    .set({
      status: 'APPROVED',
      fgReceiptPosted: true,
      outputBatchId,
      journalEntryId,
      approvedBy: params.approvedBy,
      approvedAt: new Date(),
    })
    .where(eq(productionCompletions.id, comp.id))
    .returning();

  const newCompleted = round3(Number(mo.completedBaseQty) + goodBaseQty);
  const newRejected = round3(Number(mo.rejectedBaseQty) + Number(comp.rejectedBaseQty));
  const newWastage = round3(Number(mo.wastageBaseQty) + Number(comp.wastageBaseQty));
  const newTotalCost = round2(Number(mo.totalProductionCost) + totalCost);
  const newUnitFinishedCost = newCompleted > 0 ? round4(newTotalCost / newCompleted) : 0;

  const isFullyDone =
    Boolean(params.closeMo) || newCompleted + newRejected >= Number(mo.plannedBaseQty) - 0.001;

  await tx
    .update(manufacturingOrders)
    .set({
      completedBaseQty: newCompleted.toFixed(3),
      rejectedBaseQty: newRejected.toFixed(3),
      wastageBaseQty: newWastage.toFixed(3),
      laborCost: round2(Number(mo.laborCost) + laborCost).toFixed(2),
      overheadCost: round2(Number(mo.overheadCost) + overheadCost).toFixed(2),
      machineryCost: round2(Number(mo.machineryCost) + machineryCost).toFixed(2),
      wastageCost: round2(Number(mo.wastageCost) + wastageCost).toFixed(2),
      totalProductionCost: newTotalCost.toFixed(2),
      unitFinishedCost: newUnitFinishedCost.toFixed(4),
      fgReceiptPosted: true,
      actualEndDate: isFullyDone ? comp.completionDate : mo.actualEndDate,
      status: isFullyDone ? 'COMPLETED' : 'IN_PROGRESS',
      approvedBy: params.approvedBy,
      updatedAt: new Date(),
    })
    .where(eq(manufacturingOrders.id, mo.id));

  return updatedComp;
}

export async function executeRepackingOrder(
  tx: any,
  params: {
    companyId: string;
    repackId: string;
    approvedBy: string;
  }
) {
  const { settings } = await assertCompanyManufacturingEnabled(tx, params.companyId, {
    requireRepacking: true,
  });

  const [order] = await tx
    .select()
    .from(repackingOrders)
    .where(and(eq(repackingOrders.id, params.repackId), eq(repackingOrders.companyId, params.companyId)))
    .for('update');

  if (!order) {
    throw new HttpError(404, 'Repacking order not found.');
  }
  if (order.status === 'COMPLETED' || order.outputBatchId) {
    throw new HttpError(409, 'Repacking order has already been completed.');
  }
  if (order.status === 'CANCELLED') {
    throw new HttpError(400, 'Cannot execute a cancelled repacking order.');
  }

  let resolvedExpiry = order.expiryDate;
  if (order.sourceBatchId) {
    const [srcBatch] = await tx
      .select()
      .from(stockBatches)
      .where(and(eq(stockBatches.id, order.sourceBatchId), eq(stockBatches.companyId, params.companyId)));
    if (!srcBatch) {
      throw new HttpError(404, 'Selected source batch not found.');
    }
    if (srcBatch.expiryDate && srcBatch.expiryDate < todayIsoPKT()) {
      throw new HttpError(400, `Cannot repack expired source batch ${srcBatch.batchNumber} (Expired: ${srcBatch.expiryDate}).`);
    }
    if (!resolvedExpiry && srcBatch.expiryDate) {
      resolvedExpiry = srcBatch.expiryDate;
    }
  }
  if (resolvedExpiry && resolvedExpiry < order.mfgDate) {
    throw new HttpError(400, 'Target expiry date cannot be earlier than manufacturing date.');
  }

  const sourceDeduct = await deductStockFEFO(tx, {
    companyId: params.companyId,
    warehouseId: order.sourceWarehouseId,
    productId: order.sourceProductId,
    requiredBaseQty: Number(order.sourceBaseQty),
    movementType: 'REPACK_OUT',
    referenceType: 'REPACKING_ORDER',
    referenceId: order.id,
    notes: `Source stock consumed for repacking ${order.repackNumber} (${order.conversionType})`,
    createdBy: params.approvedBy,
    specificBatchId: order.sourceBatchId || undefined,
  });

  let packagingCost = 0;
  const pkgTraceItems: { productId: string; batchId: string; batchNumber: string; qty: number }[] = [];
  const pkgItems = (order.packagingItemsJson as any[]) || [];

  for (const pkg of pkgItems) {
    if (!pkg.qty || Number(pkg.qty) <= 0) continue;
    const pkgBaseQty = pkg.baseQty
      ? Number(pkg.baseQty)
      : await convertToBaseUnits(tx, params.companyId, pkg.productId, pkg.unitId, Number(pkg.qty));
    const pkgDeduct = await deductStockFEFO(tx, {
      companyId: params.companyId,
      warehouseId: order.sourceWarehouseId,
      productId: pkg.productId,
      requiredBaseQty: pkgBaseQty,
      movementType: 'REPACK_OUT',
      referenceType: 'REPACKING_ORDER',
      referenceId: order.id,
      notes: `Packaging consumed for repacking ${order.repackNumber}`,
      createdBy: params.approvedBy,
      specificBatchId: pkg.batchId || undefined,
    });
    packagingCost = round2(packagingCost + pkgDeduct.totalCogs);
    for (const alloc of pkgDeduct.allocations) {
      pkgTraceItems.push({
        productId: pkg.productId,
        batchId: alloc.batchId,
        batchNumber: alloc.batchNumber,
        qty: alloc.qtyDeducted,
      });
    }
  }

  const sourceMaterialCost = sourceDeduct.totalCogs;
  const laborCost = round2(Number(order.laborCost ?? 0));
  const overheadCost = round2(Number(order.overheadCost ?? 0));
  const totalCost = round2(sourceMaterialCost + packagingCost + laborCost + overheadCost);
  const targetBaseQty = Number(order.targetBaseQty);
  if (targetBaseQty <= 0) {
    throw new HttpError(400, 'Target repacking quantity must be greater than zero.');
  }
  const targetUnitCost = round4(totalCost / targetBaseQty);

  const stockInRes = await recordStockIn(tx, {
    companyId: params.companyId,
    warehouseId: order.targetWarehouseId,
    productId: order.targetProductId,
    batchNumber: order.targetBatchNumber,
    lotNumber: order.lotNumber,
    mfgDate: order.mfgDate,
    expiryDate: resolvedExpiry,
    qtyBaseUnits: targetBaseQty,
    unitCostBase: targetUnitCost,
    movementType: 'REPACK_IN',
    bucket: 'AVAILABLE',
    referenceType: 'REPACKING_ORDER',
    referenceId: order.id,
    notes: `Repacked output ${order.repackNumber} (${order.conversionType})`,
    createdBy: params.approvedBy,
  });

  const traceRows = [
    ...sourceDeduct.allocations.map((alloc) => ({
      companyId: params.companyId,
      eventType: 'REPACKING',
      referenceId: order.id,
      referenceNumber: order.repackNumber,
      outputProductId: order.targetProductId,
      outputBatchId: stockInRes.batch.id,
      outputBatchNumber: order.targetBatchNumber,
      outputMfgDate: order.mfgDate,
      outputExpiryDate: resolvedExpiry ?? null,
      outputQtyBase: targetBaseQty.toFixed(3),
      inputProductId: order.sourceProductId,
      inputBatchId: alloc.batchId,
      inputBatchNumber: alloc.batchNumber,
      inputQtyBase: alloc.qtyDeducted.toFixed(4),
    })),
    ...pkgTraceItems.map((p) => ({
      companyId: params.companyId,
      eventType: 'REPACKING',
      referenceId: order.id,
      referenceNumber: order.repackNumber,
      outputProductId: order.targetProductId,
      outputBatchId: stockInRes.batch.id,
      outputBatchNumber: order.targetBatchNumber,
      outputMfgDate: order.mfgDate,
      outputExpiryDate: resolvedExpiry ?? null,
      outputQtyBase: targetBaseQty.toFixed(3),
      inputProductId: p.productId,
      inputBatchId: p.batchId,
      inputBatchNumber: p.batchNumber,
      inputQtyBase: p.qty.toFixed(4),
    })),
  ];

  if (traceRows.length > 0) {
    await tx.insert(batchTraceabilityLogs).values(traceRows);
  }

  const wastageBaseQty = Number(order.wastageBaseQty ?? 0);
  if (wastageBaseQty > 0) {
    const firstSrcBatchId = sourceDeduct.allocations[0]?.batchId ?? order.sourceBatchId ?? null;
    await tx.insert(productionWastageLogs).values({
      companyId: params.companyId,
      branchId: order.branchId,
      warehouseId: order.sourceWarehouseId,
      repackingOrderId: order.id,
      productId: order.sourceProductId,
      batchId: firstSrcBatchId,
      wastageDate: order.repackDate,
      wastageStage: 'REPACKING',
      reason: 'PACKAGING_DAMAGE',
      qtyBaseUnits: wastageBaseQty.toFixed(3),
      unitCost: sourceDeduct.allocations[0] ? round4(sourceDeduct.allocations[0].costPrice).toFixed(4) : '0.0000',
      totalCost: round2(Number(order.wastageCost ?? 0)).toFixed(2),
      scrapRecoveredAmount: '0.00',
      notes: `Repacking wastage on ${order.repackNumber}`,
      recordedBy: params.approvedBy,
    });
  }

  let journalEntryId: string | null = null;
  const materialTotal = round2(sourceMaterialCost + packagingCost);
  if (settings.autoPostAccounting !== false && totalCost > 0) {
    const accts = await ensureManufacturingAccounts(tx, params.companyId);
    const lines: any[] = [
      {
        accountId: accts.inventory.id,
        debit: totalCost,
        credit: 0,
        narration: `Repacked inventory received (${order.repackNumber})`,
      },
    ];
    if (materialTotal > 0) {
      lines.push({
        accountId: accts.inventory.id,
        debit: 0,
        credit: materialTotal,
        narration: `Source & packaging inventory consumed (${order.repackNumber})`,
      });
    }
    if (laborCost > 0) {
      lines.push({
        accountId: accts.labor.id,
        debit: 0,
        credit: laborCost,
        narration: `Repacking labor applied (${order.repackNumber})`,
      });
    }
    if (overheadCost > 0) {
      lines.push({
        accountId: accts.overhead.id,
        debit: 0,
        credit: overheadCost,
        narration: `Repacking overhead absorbed (${order.repackNumber})`,
      });
    }

    if (lines.length >= 2) {
      const je = await postJournalEntry(tx, {
        companyId: params.companyId,
        branchId: order.branchId,
        voucherType: 'JV',
        entryDate: order.repackDate,
        description: `Repacking Execution ${order.repackNumber} (${order.conversionType})`,
        referenceType: 'REPACKING_ORDER',
        referenceId: order.id,
        createdBy: params.approvedBy,
        lines,
      });
      journalEntryId = je.id;
    }
  }

  const [completedOrder] = await tx
    .update(repackingOrders)
    .set({
      sourceMaterialCost: sourceMaterialCost.toFixed(2),
      packagingCost: packagingCost.toFixed(2),
      totalCost: totalCost.toFixed(2),
      targetUnitCost: targetUnitCost.toFixed(4),
      expiryDate: resolvedExpiry,
      outputBatchId: stockInRes.batch.id,
      journalEntryId,
      status: 'COMPLETED',
      approvedBy: params.approvedBy,
      updatedAt: new Date(),
    })
    .where(eq(repackingOrders.id, order.id))
    .returning();

  return completedOrder;
}
