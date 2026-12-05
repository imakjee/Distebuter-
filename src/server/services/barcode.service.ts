import { and, asc, desc, eq, gt, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import {
  barcodeRegistry,
  barcodeScanLogs,
  binInventory,
  goodsReceiptItems,
  goodsReceipts,
  inventoryBalances,
  packingCartons,
  pickListItems,
  pickLists,
  products,
  productUnits,
  purchaseItems,
  purchases,
  putAwayTasks,
  stockBatches,
  stockCountItems,
  stockCountSessions,
  suppliers,
  taxRecords,
  unitConversions,
  warehouseBins,
  warehouseTransferItems,
  warehouseTransfers,
  warehouseZones,
  warehouses,
} from '../../db/schema.ts';
import {
  BarcodeEntityType,
  BarcodeFormat,
  buildBatchQrData,
  buildLocationQrData,
  generateCode128Value,
  generateEAN13,
  generateEAN8,
  parseStructuredScanCode,
  validateBarcodeValue,
} from '../../lib/barcode-encoding.ts';
import { round2 } from '../../lib/pk-validators.ts';
import { getControlAccount, postJournalEntry } from './accounting.service.ts';
import { deductStockFEFO, recordStockIn } from './inventory.service.ts';
import { recordPhysicalCounts } from './stock-count.service.ts';
import { assertBranchAccess, assertCompanyRecord, HttpError } from './tenant-guard.ts';
import {
  assertBatchNotExpired,
  confirmPutAwayTask,
  recordBinMovement,
  round3,
  todayIsoPKT,
} from './warehouse-logistics.service.ts';
import { db } from '../../db/index.ts';
import type { TenantContext } from '../../middleware/auth.ts';

export class ScanValidationError extends HttpError {
  scanLogMeta?: {
    barcodeId?: string | null;
    rawScanCode: string;
    scanContext: string;
    referenceType?: string | null;
    referenceId?: string | null;
    warehouseId?: string | null;
    productId?: string | null;
    batchId?: string | null;
    binId?: string | null;
    scannedQty?: number;
  };

  constructor(
    status: number,
    message: string,
    scanLogMeta?: ScanValidationError['scanLogMeta']
  ) {
    super(status, message);
    this.scanLogMeta = scanLogMeta;
  }
}

export async function recordBarcodeScanLog(
  txOrDb: any,
  params: {
    companyId: string;
    branchId?: string | null;
    barcodeId?: string | null;
    rawScanCode: string;
    scanContext: 'LOOKUP' | 'PURCHASE_RECEIVING' | 'STOCK_TRANSFER' | 'SALES_PICKING' | 'STOCK_COUNT';
    referenceType?: string | null;
    referenceId?: string | null;
    warehouseId?: string | null;
    productId?: string | null;
    batchId?: string | null;
    binId?: string | null;
    scannedQty?: number;
    validationStatus: 'VALID' | 'REJECTED';
    validationMessage: string;
    scannedBy: string;
  }
) {
  await txOrDb.insert(barcodeScanLogs).values({
    companyId: params.companyId,
    branchId: params.branchId ?? null,
    barcodeId: params.barcodeId ?? null,
    rawScanCode: params.rawScanCode.slice(0, 512),
    scanContext: params.scanContext,
    referenceType: params.referenceType ?? null,
    referenceId: params.referenceId ?? null,
    warehouseId: params.warehouseId ?? null,
    productId: params.productId ?? null,
    batchId: params.batchId ?? null,
    binId: params.binId ?? null,
    scannedQty: round3(params.scannedQty ?? 1).toFixed(3),
    validationStatus: params.validationStatus,
    validationMessage: params.validationMessage,
    scannedBy: params.scannedBy,
  });
}

/**
 * Persists a rejected scan log outside a rolled-back business transaction using tenant-scoped RLS.
 */
export async function persistRejectedScanLogOutsideTx(
  tenant: TenantContext,
  err: ScanValidationError,
  fallbackContext: 'LOOKUP' | 'PURCHASE_RECEIVING' | 'STOCK_TRANSFER' | 'SALES_PICKING' | 'STOCK_COUNT'
) {
  if (!err.scanLogMeta) return;
  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.rls_mode', 'STRICT', true)`);
      await tx.execute(sql`SELECT set_config('app.company_id', ${tenant.companyId}, true)`);
      await recordBarcodeScanLog(tx, {
        companyId: tenant.companyId,
        branchId: tenant.branchId,
        barcodeId: err.scanLogMeta?.barcodeId ?? null,
        rawScanCode: err.scanLogMeta?.rawScanCode || 'N/A',
        scanContext: (err.scanLogMeta?.scanContext as any) || fallbackContext,
        referenceType: err.scanLogMeta?.referenceType ?? null,
        referenceId: err.scanLogMeta?.referenceId ?? null,
        warehouseId: err.scanLogMeta?.warehouseId ?? null,
        productId: err.scanLogMeta?.productId ?? null,
        batchId: err.scanLogMeta?.batchId ?? null,
        binId: err.scanLogMeta?.binId ?? null,
        scannedQty: err.scanLogMeta?.scannedQty ?? 0,
        validationStatus: 'REJECTED',
        validationMessage: err.message,
        scannedBy: tenant.userId,
      });
    });
  } catch (logErr) {
    console.error('Failed to persist rejected barcode scan log:', logErr);
  }
}

export function evaluateBatchExpiry(expiryDate: string | null | undefined) {
  if (!expiryDate) {
    return {
      expiryStatus: 'NO_EXPIRY' as const,
      isExpired: false,
      isNearExpiry: false,
      daysToExpiry: null as number | null,
    };
  }
  const todayStr = todayIsoPKT();
  const expStr = String(expiryDate).slice(0, 10);
  const tMs = new Date(`${todayStr}T00:00:00Z`).getTime();
  const eMs = new Date(`${expStr}T00:00:00Z`).getTime();
  const daysToExpiry = Math.round((eMs - tMs) / 86_400_000);
  const isExpired = daysToExpiry < 0;
  const isNearExpiry = !isExpired && daysToExpiry <= 30;
  return {
    expiryStatus: isExpired ? ('EXPIRED' as const) : isNearExpiry ? ('NEAR_EXPIRY' as const) : ('ACTIVE' as const),
    isExpired,
    isNearExpiry,
    daysToExpiry,
  };
}

export async function assertBarcodeNotDuplicate(
  tx: any,
  params: {
    companyId: string;
    barcodeValue: string;
    excludeRegistryId?: string;
    excludeProductId?: string;
    excludeBinId?: string;
  }
) {
  const val = params.barcodeValue.trim();

  const regConds = [
    eq(barcodeRegistry.companyId, params.companyId),
    eq(barcodeRegistry.barcodeValue, val),
  ];
  if (params.excludeRegistryId) {
    regConds.push(ne(barcodeRegistry.id, params.excludeRegistryId));
  }
  const [dupReg] = await tx.select({ id: barcodeRegistry.id, entityType: barcodeRegistry.entityType }).from(barcodeRegistry).where(and(...regConds)).limit(1);
  if (dupReg) {
    throw new HttpError(409, `Duplicate barcode '${val}' is already registered (${dupReg.entityType}).`);
  }

  const prodConds = [eq(products.companyId, params.companyId), eq(products.barcode, val)];
  if (params.excludeProductId) {
    prodConds.push(ne(products.id, params.excludeProductId));
  }
  const [dupProd] = await tx.select({ id: products.id, name: products.name, sku: products.sku }).from(products).where(and(...prodConds)).limit(1);
  if (dupProd) {
    throw new HttpError(409, `Barcode '${val}' is already assigned to product ${dupProd.name} (${dupProd.sku}).`);
  }

  const binConds = [eq(warehouseBins.companyId, params.companyId), eq(warehouseBins.locationBarcode, val)];
  if (params.excludeBinId) {
    binConds.push(ne(warehouseBins.id, params.excludeBinId));
  }
  const [dupBin] = await tx.select({ id: warehouseBins.id, binCode: warehouseBins.binCode }).from(warehouseBins).where(and(...binConds)).limit(1);
  if (dupBin) {
    throw new HttpError(409, `Barcode '${val}' is already assigned to bin location ${dupBin.binCode}.`);
  }
}

async function generateUniqueAutoValue(
  tx: any,
  params: {
    companyId: string;
    format: BarcodeFormat;
    prefix?: string;
    seedHint?: string;
  }
): Promise<string> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const randSeed = Math.floor(100_000_000 + Math.random() * 899_999_999) + attempt * 17;
    let candidate = '';
    if (params.format === 'EAN13') {
      candidate = generateEAN13(randSeed, params.prefix || '896');
    } else if (params.format === 'EAN8') {
      candidate = generateEAN8(randSeed, params.prefix || '89');
    } else {
      const suffix = attempt === 0 ? '' : `-${attempt}`;
      candidate = generateCode128Value(params.prefix || 'PK', `${params.seedHint || randSeed}${suffix}`);
    }
    try {
      await assertBarcodeNotDuplicate(tx, { companyId: params.companyId, barcodeValue: candidate });
      return candidate;
    } catch {
      // retry on collision
    }
  }
  throw new HttpError(409, 'Could not generate a unique non-duplicate barcode. Please provide a custom code.');
}

export async function registerOrGenerateBarcode(
  tx: any,
  params: {
    companyId: string;
    userId: string;
    entityType: BarcodeEntityType;
    barcodeFormat: BarcodeFormat;
    barcodeValue?: string | null;
    autoGenerate?: boolean;
    productId?: string | null;
    unitId?: string | null;
    unitsPerScan?: number | null;
    batchId?: string | null;
    warehouseId?: string | null;
    zoneId?: string | null;
    binId?: string | null;
    packingCartonId?: string | null;
    labelTitle?: string | null;
    isPrimary?: boolean;
    syncEntityBarcode?: boolean;
  }
) {
  let effectiveFormat: BarcodeFormat = params.barcodeFormat;
  if (params.entityType === 'BATCH_QR' || params.entityType === 'LOCATION_QR') {
    effectiveFormat = 'QR';
  }

  let prod: any = null;
  let unitRow: any = null;
  let batchRow: any = null;
  let whRow: any = null;
  let zoneRow: any = null;
  let binRow: any = null;
  let unitsPerScan = Number(params.unitsPerScan ?? 1);
  let qrPayload: Record<string, unknown> | null = null;
  let defaultLabelTitle = params.labelTitle?.trim() || '';
  let resolvedValue = params.barcodeValue?.trim() || '';

  if (params.entityType === 'SKU' || params.entityType === 'CARTON' || params.entityType === 'BATCH_QR') {
    if (!params.productId) {
      throw new HttpError(400, `Product selection is required for ${params.entityType} barcode mapping.`);
    }
    prod = await assertCompanyRecord<any>(tx, products, params.productId, params.companyId, 'Product');
    if (params.unitId) {
      unitRow = await assertCompanyRecord<any>(tx, productUnits, params.unitId, params.companyId, 'Product unit');
    } else {
      unitRow = await assertCompanyRecord<any>(tx, productUnits, prod.baseUnitId, params.companyId, 'Base unit');
    }
  }

  if (params.entityType === 'SKU') {
    unitsPerScan = 1;
    if (!defaultLabelTitle) defaultLabelTitle = `${prod.name} (${prod.sku})`;
    if (params.autoGenerate || !resolvedValue) {
      resolvedValue = await generateUniqueAutoValue(tx, {
        companyId: params.companyId,
        format: effectiveFormat,
        prefix: effectiveFormat === 'CODE128' ? 'SKU' : effectiveFormat === 'EAN8' ? '89' : '896',
        seedHint: prod.sku,
      });
    }
  } else if (params.entityType === 'CARTON') {
    if (params.packingCartonId) {
      await assertCompanyRecord(tx, packingCartons, params.packingCartonId, params.companyId, 'Packing carton');
    }
    if (!params.unitsPerScan && unitRow && unitRow.id !== prod.baseUnitId) {
      const [conv] = await tx
        .select()
        .from(unitConversions)
        .where(
          and(
            eq(unitConversions.companyId, params.companyId),
            eq(unitConversions.productId, prod.id),
            eq(unitConversions.fromUnitId, unitRow.id),
            eq(unitConversions.toUnitId, prod.baseUnitId)
          )
        )
        .limit(1);
      if (conv) {
        unitsPerScan = Number(conv.conversionFactor);
      }
    }
    if (!Number.isFinite(unitsPerScan) || unitsPerScan <= 0) {
      throw new HttpError(400, 'Carton barcode must specify positive units per carton/scan.');
    }
    if (!defaultLabelTitle) {
      defaultLabelTitle = `${prod.name} - ${unitRow?.shortCode || 'CTN'} (${unitsPerScan}x)`;
    }
    if (params.autoGenerate || !resolvedValue) {
      resolvedValue = await generateUniqueAutoValue(tx, {
        companyId: params.companyId,
        format: effectiveFormat,
        prefix: effectiveFormat === 'CODE128' ? 'CTN' : effectiveFormat === 'EAN8' ? '88' : '8961',
        seedHint: `${prod.sku}-${unitRow?.shortCode || 'CTN'}`,
      });
    }
  } else if (params.entityType === 'BATCH_QR') {
    if (!params.batchId) {
      throw new HttpError(400, 'Batch selection is required to generate a Batch QR code.');
    }
    batchRow = await assertCompanyRecord<any>(tx, stockBatches, params.batchId, params.companyId, 'Stock batch');
    if (batchRow.productId !== prod.id) {
      throw new HttpError(400, `Batch ${batchRow.batchNumber} does not belong to product ${prod.sku}.`);
    }
    whRow = await assertCompanyRecord<any>(tx, warehouses, batchRow.warehouseId, params.companyId, 'Warehouse');
    const built = buildBatchQrData({
      companyId: params.companyId,
      productId: prod.id,
      sku: prod.sku,
      productName: prod.name,
      batchId: batchRow.id,
      batchNumber: batchRow.batchNumber,
      mfgDate: batchRow.mfgDate,
      expiryDate: batchRow.expiryDate,
      warehouseId: batchRow.warehouseId,
    });
    qrPayload = built.qrPayload as unknown as Record<string, unknown>;
    if (params.autoGenerate || !resolvedValue) {
      resolvedValue = built.barcodeValue;
    }
    if (!defaultLabelTitle) {
      defaultLabelTitle = `${prod.name} | Batch ${batchRow.batchNumber}`;
    }
  } else if (params.entityType === 'LOCATION_QR') {
    if (!params.warehouseId) {
      throw new HttpError(400, 'Warehouse is required for Warehouse Location QR.');
    }
    whRow = await assertCompanyRecord<any>(tx, warehouses, params.warehouseId, params.companyId, 'Warehouse');
    if (params.binId) {
      binRow = await assertCompanyRecord<any>(tx, warehouseBins, params.binId, params.companyId, 'Warehouse bin');
      if (binRow.warehouseId !== whRow.id) {
        throw new HttpError(400, 'Selected bin does not belong to the selected warehouse.');
      }
      zoneRow = await assertCompanyRecord<any>(tx, warehouseZones, binRow.zoneId, params.companyId, 'Warehouse zone');
    } else if (params.zoneId) {
      zoneRow = await assertCompanyRecord<any>(tx, warehouseZones, params.zoneId, params.companyId, 'Warehouse zone');
      if (zoneRow.warehouseId !== whRow.id) {
        throw new HttpError(400, 'Selected zone does not belong to the selected warehouse.');
      }
    } else {
      throw new HttpError(400, 'Select a warehouse zone or rack/bin location for Location QR.');
    }

    const built = buildLocationQrData({
      companyId: params.companyId,
      warehouseId: whRow.id,
      warehouseCode: whRow.code,
      zoneId: zoneRow?.id ?? null,
      zoneCode: zoneRow?.zoneCode ?? null,
      binId: binRow?.id ?? null,
      binCode: binRow?.binCode ?? null,
    });
    qrPayload = built.qrPayload as unknown as Record<string, unknown>;
    if (params.autoGenerate || !resolvedValue) {
      resolvedValue = built.barcodeValue;
    }
    if (!defaultLabelTitle) {
      defaultLabelTitle = binRow
        ? `${whRow.code} / ${zoneRow?.zoneCode || ''} / ${binRow.binCode}`
        : `${whRow.code} / ${zoneRow?.zoneCode || ''}`;
    }
  }

  const fmtValidation = validateBarcodeValue(resolvedValue, effectiveFormat);
  if (!fmtValidation.valid) {
    throw new HttpError(400, fmtValidation.error || 'Invalid barcode value.');
  }

  await assertBarcodeNotDuplicate(tx, {
    companyId: params.companyId,
    barcodeValue: resolvedValue,
    excludeProductId: params.isPrimary && prod ? prod.id : undefined,
    excludeBinId: binRow ? binRow.id : undefined,
  });

  if (params.isPrimary && params.entityType === 'SKU' && prod) {
    await tx
      .update(barcodeRegistry)
      .set({ isPrimary: false, updatedAt: new Date() })
      .where(
        and(
          eq(barcodeRegistry.companyId, params.companyId),
          eq(barcodeRegistry.productId, prod.id),
          eq(barcodeRegistry.entityType, 'SKU')
        )
      );
    await tx
      .update(products)
      .set({ barcode: resolvedValue, updatedAt: new Date() })
      .where(eq(products.id, prod.id));
  }

  if (params.syncEntityBarcode !== false && params.entityType === 'LOCATION_QR' && binRow) {
    await tx
      .update(warehouseBins)
      .set({ locationBarcode: resolvedValue, updatedAt: new Date() })
      .where(eq(warehouseBins.id, binRow.id));
  }

  const [created] = await tx
    .insert(barcodeRegistry)
    .values({
      companyId: params.companyId,
      barcodeValue: resolvedValue,
      barcodeFormat: effectiveFormat,
      entityType: params.entityType,
      productId: prod?.id ?? null,
      unitId: unitRow?.id ?? null,
      unitsPerScan: round3(unitsPerScan).toFixed(3),
      batchId: batchRow?.id ?? null,
      warehouseId: whRow?.id ?? params.warehouseId ?? null,
      zoneId: zoneRow?.id ?? params.zoneId ?? null,
      binId: binRow?.id ?? params.binId ?? null,
      packingCartonId: params.packingCartonId ?? null,
      qrPayload,
      labelTitle: defaultLabelTitle,
      isPrimary: Boolean(params.isPrimary),
      isActive: true,
      createdBy: params.userId,
    })
    .returning();

  return created;
}

export async function bulkGenerateBarcodes(
  tx: any,
  params: {
    companyId: string;
    userId: string;
    mode: 'MISSING_SKU' | 'CARTONS' | 'BATCH_QR' | 'LOCATION_QR';
    format?: 'EAN13' | 'EAN8' | 'CODE128';
    warehouseId?: string | null;
  }
) {
  const linearFmt: BarcodeFormat = params.format || 'EAN13';
  const created: any[] = [];
  let skippedCount = 0;

  if (params.mode === 'MISSING_SKU') {
    const allProds = await tx.select().from(products).where(eq(products.companyId, params.companyId));
    const existingRegs = await tx
      .select({ productId: barcodeRegistry.productId })
      .from(barcodeRegistry)
      .where(
        and(
          eq(barcodeRegistry.companyId, params.companyId),
          eq(barcodeRegistry.entityType, 'SKU'),
          eq(barcodeRegistry.isActive, true)
        )
      );
    const covered = new Set(existingRegs.map((r: any) => r.productId).filter(Boolean));
    for (const p of allProds) {
      if (covered.has(p.id)) {
        skippedCount += 1;
        continue;
      }
      // If product.barcode already has a valid format-matching code not yet in registry, adopt it; else generate
      let candidateVal: string | null = null;
      if (p.barcode && validateBarcodeValue(p.barcode, linearFmt).valid) {
        try {
          await assertBarcodeNotDuplicate(tx, {
            companyId: params.companyId,
            barcodeValue: p.barcode,
            excludeProductId: p.id,
          });
          candidateVal = p.barcode;
        } catch {
          candidateVal = null;
        }
      }
      const row = await registerOrGenerateBarcode(tx, {
        companyId: params.companyId,
        userId: params.userId,
        entityType: 'SKU',
        barcodeFormat: linearFmt,
        barcodeValue: candidateVal,
        autoGenerate: !candidateVal,
        productId: p.id,
        unitId: p.baseUnitId,
        unitsPerScan: 1,
        isPrimary: true,
      });
      created.push(row);
    }
  } else if (params.mode === 'CARTONS') {
    const convs = await tx
      .select()
      .from(unitConversions)
      .where(eq(unitConversions.companyId, params.companyId));
    const existingCartons = await tx
      .select({ productId: barcodeRegistry.productId, unitId: barcodeRegistry.unitId })
      .from(barcodeRegistry)
      .where(
        and(
          eq(barcodeRegistry.companyId, params.companyId),
          eq(barcodeRegistry.entityType, 'CARTON'),
          eq(barcodeRegistry.isActive, true)
        )
      );
    const covered = new Set(existingCartons.map((r: any) => `${r.productId}:${r.unitId}`));
    for (const c of convs) {
      const k = `${c.productId}:${c.fromUnitId}`;
      if (covered.has(k)) {
        skippedCount += 1;
        continue;
      }
      const row = await registerOrGenerateBarcode(tx, {
        companyId: params.companyId,
        userId: params.userId,
        entityType: 'CARTON',
        barcodeFormat: linearFmt,
        autoGenerate: true,
        productId: c.productId,
        unitId: c.fromUnitId,
        unitsPerScan: Number(c.conversionFactor),
      });
      created.push(row);
    }
  } else if (params.mode === 'BATCH_QR') {
    const conds = [eq(stockBatches.companyId, params.companyId)];
    if (params.warehouseId) conds.push(eq(stockBatches.warehouseId, params.warehouseId));
    const batches = await tx.select().from(stockBatches).where(and(...conds));
    const existing = await tx
      .select({ batchId: barcodeRegistry.batchId })
      .from(barcodeRegistry)
      .where(
        and(
          eq(barcodeRegistry.companyId, params.companyId),
          eq(barcodeRegistry.entityType, 'BATCH_QR'),
          eq(barcodeRegistry.isActive, true)
        )
      );
    const covered = new Set(existing.map((r: any) => r.batchId).filter(Boolean));
    for (const b of batches) {
      if (covered.has(b.id)) {
        skippedCount += 1;
        continue;
      }
      const row = await registerOrGenerateBarcode(tx, {
        companyId: params.companyId,
        userId: params.userId,
        entityType: 'BATCH_QR',
        barcodeFormat: 'QR',
        autoGenerate: true,
        productId: b.productId,
        batchId: b.id,
      });
      created.push(row);
    }
  } else if (params.mode === 'LOCATION_QR') {
    const conds = [eq(warehouseBins.companyId, params.companyId), eq(warehouseBins.isActive, true)];
    if (params.warehouseId) conds.push(eq(warehouseBins.warehouseId, params.warehouseId));
    const bins = await tx.select().from(warehouseBins).where(and(...conds));
    const existing = await tx
      .select({ binId: barcodeRegistry.binId })
      .from(barcodeRegistry)
      .where(
        and(
          eq(barcodeRegistry.companyId, params.companyId),
          eq(barcodeRegistry.entityType, 'LOCATION_QR'),
          eq(barcodeRegistry.isActive, true)
        )
      );
    const covered = new Set(existing.map((r: any) => r.binId).filter(Boolean));
    for (const bin of bins) {
      if (covered.has(bin.id)) {
        skippedCount += 1;
        continue;
      }
      const row = await registerOrGenerateBarcode(tx, {
        companyId: params.companyId,
        userId: params.userId,
        entityType: 'LOCATION_QR',
        barcodeFormat: 'QR',
        autoGenerate: true,
        warehouseId: bin.warehouseId,
        zoneId: bin.zoneId,
        binId: bin.id,
      });
      created.push(row);
    }
  }

  return { createdCount: created.length, skippedCount, created };
}

export async function resolveScannedBarcode(
  tx: any,
  params: {
    companyId: string;
    rawCode: string;
    warehouseId?: string | null;
    includeStockBalances?: boolean;
  }
) {
  const trimmed = params.rawCode.trim();
  if (!trimmed) {
    throw new HttpError(400, 'Scanned barcode value cannot be empty.');
  }

  let reg: any = null;
  let entityType: BarcodeEntityType | null = null;
  let productRow: any = null;
  let unitRow: any = null;
  let batchRow: any = null;
  let warehouseRow: any = null;
  let zoneRow: any = null;
  let binRow: any = null;
  let unitsPerScan = 1;

  // 1. Direct lookup in barcodeRegistry
  const [matchedReg] = await tx
    .select()
    .from(barcodeRegistry)
    .where(
      and(
        eq(barcodeRegistry.companyId, params.companyId),
        eq(barcodeRegistry.barcodeValue, trimmed),
        eq(barcodeRegistry.isActive, true)
      )
    )
    .limit(1);

  if (matchedReg) {
    reg = matchedReg;
    entityType = matchedReg.entityType as BarcodeEntityType;
    unitsPerScan = Number(matchedReg.unitsPerScan || 1);
    if (matchedReg.productId) {
      [productRow] = await tx.select().from(products).where(eq(products.id, matchedReg.productId)).limit(1);
    }
    if (matchedReg.unitId) {
      [unitRow] = await tx.select().from(productUnits).where(eq(productUnits.id, matchedReg.unitId)).limit(1);
    }
    if (matchedReg.batchId) {
      [batchRow] = await tx.select().from(stockBatches).where(eq(stockBatches.id, matchedReg.batchId)).limit(1);
    }
    if (matchedReg.warehouseId) {
      [warehouseRow] = await tx.select().from(warehouses).where(eq(warehouses.id, matchedReg.warehouseId)).limit(1);
    }
    if (matchedReg.zoneId) {
      [zoneRow] = await tx.select().from(warehouseZones).where(eq(warehouseZones.id, matchedReg.zoneId)).limit(1);
    }
    if (matchedReg.binId) {
      [binRow] = await tx.select().from(warehouseBins).where(eq(warehouseBins.id, matchedReg.binId)).limit(1);
    }
  } else {
    // 2. Fallback: structured Batch/Location QR or legacy products.barcode / products.sku / warehouseBins.locationBarcode
    const parsed = parseStructuredScanCode(trimmed);
    if (parsed.kind === 'BATCH_QR') {
      if (parsed.batchId) {
        [batchRow] = await tx
          .select()
          .from(stockBatches)
          .where(and(eq(stockBatches.id, parsed.batchId), eq(stockBatches.companyId, params.companyId)))
          .limit(1);
      } else if (parsed.sku && parsed.batchNumber) {
        const [pMatch] = await tx
          .select()
          .from(products)
          .where(and(eq(products.companyId, params.companyId), sql`UPPER(${products.sku}) = UPPER(${parsed.sku})`))
          .limit(1);
        if (pMatch) {
          productRow = pMatch;
          const bConds = [
            eq(stockBatches.companyId, params.companyId),
            eq(stockBatches.productId, pMatch.id),
            sql`UPPER(${stockBatches.batchNumber}) = UPPER(${parsed.batchNumber})`,
          ];
          if (params.warehouseId) bConds.push(eq(stockBatches.warehouseId, params.warehouseId));
          [batchRow] = await tx.select().from(stockBatches).where(and(...bConds)).limit(1);
        }
      }
      if (batchRow) {
        entityType = 'BATCH_QR';
        if (!productRow) {
          [productRow] = await tx.select().from(products).where(eq(products.id, batchRow.productId)).limit(1);
        }
        [warehouseRow] = await tx.select().from(warehouses).where(eq(warehouses.id, batchRow.warehouseId)).limit(1);
      }
    } else if (parsed.kind === 'LOCATION_QR') {
      if (parsed.binId) {
        [binRow] = await tx
          .select()
          .from(warehouseBins)
          .where(and(eq(warehouseBins.id, parsed.binId), eq(warehouseBins.companyId, params.companyId)))
          .limit(1);
      } else if (parsed.warehouseCode && parsed.binCode) {
        const [whMatch] = await tx
          .select()
          .from(warehouses)
          .where(and(eq(warehouses.companyId, params.companyId), sql`UPPER(${warehouses.code}) = UPPER(${parsed.warehouseCode})`))
          .limit(1);
        if (whMatch) {
          warehouseRow = whMatch;
          [binRow] = await tx
            .select()
            .from(warehouseBins)
            .where(
              and(
                eq(warehouseBins.companyId, params.companyId),
                eq(warehouseBins.warehouseId, whMatch.id),
                sql`UPPER(${warehouseBins.binCode}) = UPPER(${parsed.binCode})`
              )
            )
            .limit(1);
        }
      }
      if (binRow) {
        entityType = 'LOCATION_QR';
        if (!warehouseRow) [warehouseRow] = await tx.select().from(warehouses).where(eq(warehouses.id, binRow.warehouseId)).limit(1);
        [zoneRow] = await tx.select().from(warehouseZones).where(eq(warehouseZones.id, binRow.zoneId)).limit(1);
      }
    }

    if (!entityType) {
      const [prodMatch] = await tx
        .select()
        .from(products)
        .where(
          and(
            eq(products.companyId, params.companyId),
            or(eq(products.barcode, trimmed), eq(products.sku, trimmed))
          )
        )
        .limit(1);
      if (prodMatch) {
        entityType = 'SKU';
        productRow = prodMatch;
        [unitRow] = await tx.select().from(productUnits).where(eq(productUnits.id, prodMatch.baseUnitId)).limit(1);
      }
    }

    if (!entityType) {
      const [binMatch] = await tx
        .select()
        .from(warehouseBins)
        .where(and(eq(warehouseBins.companyId, params.companyId), eq(warehouseBins.locationBarcode, trimmed)))
        .limit(1);
      if (binMatch) {
        entityType = 'LOCATION_QR';
        binRow = binMatch;
        [warehouseRow] = await tx.select().from(warehouses).where(eq(warehouses.id, binMatch.warehouseId)).limit(1);
        [zoneRow] = await tx.select().from(warehouseZones).where(eq(warehouseZones.id, binMatch.zoneId)).limit(1);
      }
    }
  }

  if (!entityType || (!productRow && !binRow && !zoneRow)) {
    return {
      found: false as const,
      rawCode: trimmed,
      validationMessage: `Unrecognized barcode/QR '${trimmed}' or not mapped to an active product, batch, or location.`,
    };
  }

  const expiryInfo = batchRow ? evaluateBatchExpiry(batchRow.expiryDate) : null;

  let warehouseStockSummary: any[] = [];
  let binStockSummary: any[] = [];
  if (params.includeStockBalances !== false && productRow) {
    const balConds = [
      eq(inventoryBalances.companyId, params.companyId),
      eq(inventoryBalances.productId, productRow.id),
      gt(inventoryBalances.availableQty, '0'),
    ];
    if (params.warehouseId) balConds.push(eq(inventoryBalances.warehouseId, params.warehouseId));
    if (batchRow) balConds.push(eq(inventoryBalances.batchId, batchRow.id));

    const balRows = await tx
      .select({
        warehouseId: warehouses.id,
        warehouseName: warehouses.name,
        batchId: stockBatches.id,
        batchNumber: stockBatches.batchNumber,
        expiryDate: stockBatches.expiryDate,
        availableQty: inventoryBalances.availableQty,
        reservedQty: inventoryBalances.reservedQty,
        damagedQty: inventoryBalances.damagedQty,
      })
      .from(inventoryBalances)
      .innerJoin(warehouses, eq(inventoryBalances.warehouseId, warehouses.id))
      .innerJoin(stockBatches, eq(inventoryBalances.batchId, stockBatches.id))
      .where(and(...balConds))
      .orderBy(asc(stockBatches.expiryDate));

    warehouseStockSummary = balRows.map((b: any) => ({
      ...b,
      availableQty: Number(b.availableQty),
      reservedQty: Number(b.reservedQty),
      damagedQty: Number(b.damagedQty),
      ...evaluateBatchExpiry(b.expiryDate),
    }));
  }

  if (params.includeStockBalances !== false && binRow) {
    const biRows = await tx
      .select({
        productId: products.id,
        sku: products.sku,
        productName: products.name,
        batchId: stockBatches.id,
        batchNumber: stockBatches.batchNumber,
        expiryDate: stockBatches.expiryDate,
        qtyBaseUnits: binInventory.qtyBaseUnits,
        reservedQtyBaseUnits: binInventory.reservedQtyBaseUnits,
      })
      .from(binInventory)
      .innerJoin(products, eq(binInventory.productId, products.id))
      .innerJoin(stockBatches, eq(binInventory.batchId, stockBatches.id))
      .where(and(eq(binInventory.binId, binRow.id), gt(binInventory.qtyBaseUnits, '0')));
    binStockSummary = biRows.map((r: any) => ({
      ...r,
      qtyBaseUnits: Number(r.qtyBaseUnits),
      reservedQtyBaseUnits: Number(r.reservedQtyBaseUnits),
      ...evaluateBatchExpiry(r.expiryDate),
    }));
  }

  return {
    found: true as const,
    rawCode: trimmed,
    registry: reg,
    entityType,
    unitsPerScan,
    product: productRow,
    unit: unitRow,
    batch: batchRow
      ? {
          ...batchRow,
          ...expiryInfo,
        }
      : null,
    warehouse: warehouseRow,
    zone: zoneRow,
    bin: binRow,
    warehouseStockSummary,
    binStockSummary,
  };
}

// ============================================================================
// OPERATIONAL BARCODE SCANNING WORKFLOWS
// ============================================================================

export async function processPurchaseReceivingScan(
  tx: any,
  params: {
    tenant: TenantContext;
    purchaseId: string;
    supplierInvoiceNo: string;
    receivedDate: string;
    defaultBatchNumber?: string | null;
    defaultExpiryDate?: string | null;
    targetZoneId?: string | null;
    targetBinId?: string | null;
    autoCompletePutAway?: boolean;
    verifyOnly?: boolean;
    scans: Array<{
      barcodeValue: string;
      scanCount: number;
      batchNumber?: string | null;
      expiryDate?: string | null;
      mfgDate?: string | null;
    }>;
  }
) {
  const [po] = await tx
    .select()
    .from(purchases)
    .where(and(eq(purchases.id, params.purchaseId), eq(purchases.companyId, params.tenant.companyId)))
    .for('update');
  if (!po) throw new HttpError(404, 'Purchase order not found.');
  assertBranchAccess(params.tenant, po.branchId, 'purchase receiving scan');
  if (po.status === 'RECEIVED') {
    throw new ScanValidationError(409, `Purchase order ${po.poNumber} has already been fully received.`);
  }
  if (!['PO_ISSUED', 'APPROVED', 'PARTIAL_RECEIVED'].includes(po.status)) {
    throw new ScanValidationError(
      400,
      `Purchase order ${po.poNumber} must be approved/issued before receiving (current: ${po.status}).`
    );
  }

  const poItems = await tx.select().from(purchaseItems).where(eq(purchaseItems.purchaseId, po.id)).for('update');
  const poItemByProd = new Map<string, any>(poItems.map((i: any) => [i.productId, i]));

  let resolvedTargetBinId = params.targetBinId ?? null;
  let resolvedTargetZoneId = params.targetZoneId ?? null;
  if (resolvedTargetBinId) {
    const bin = await assertCompanyRecord<any>(tx, warehouseBins, resolvedTargetBinId, params.tenant.companyId, 'Target bin');
    if (bin.warehouseId !== po.warehouseId) {
      throw new ScanValidationError(400, 'Target put-away bin must belong to the PO warehouse.');
    }
    resolvedTargetZoneId = bin.zoneId;
  }

  const aggregatedByProduct = new Map<
    string,
    {
      product: any;
      totalScannedBaseQty: number;
      batchNumber: string;
      expiryDate: string | null;
      mfgDate: string | null;
      barcodeIds: string[];
      rawCodes: string[];
    }
  >();

  for (const sc of params.scans) {
    const resolved = await resolveScannedBarcode(tx, {
      companyId: params.tenant.companyId,
      rawCode: sc.barcodeValue,
      warehouseId: po.warehouseId,
      includeStockBalances: false,
    });
    if (!resolved.found) {
      throw new ScanValidationError(404, resolved.validationMessage, {
        rawScanCode: sc.barcodeValue,
        scanContext: 'PURCHASE_RECEIVING',
        referenceType: 'PURCHASE_ORDER',
        referenceId: po.id,
        warehouseId: po.warehouseId,
        scannedQty: sc.scanCount,
      });
    }
    if (resolved.entityType === 'LOCATION_QR' || !resolved.product) {
      if (resolved.entityType === 'LOCATION_QR' && resolved.bin && resolved.bin.warehouseId === po.warehouseId) {
        resolvedTargetBinId = resolved.bin.id;
        resolvedTargetZoneId = resolved.bin.zoneId;
        continue;
      }
      throw new ScanValidationError(
        400,
        `Scanned code '${sc.barcodeValue}' is not a product/carton/batch barcode.`,
        {
          barcodeId: resolved.registry?.id ?? null,
          rawScanCode: sc.barcodeValue,
          scanContext: 'PURCHASE_RECEIVING',
          referenceType: 'PURCHASE_ORDER',
          referenceId: po.id,
          warehouseId: po.warehouseId,
          binId: resolved.bin?.id ?? null,
          scannedQty: sc.scanCount,
        }
      );
    }

    const poLine = poItemByProd.get(resolved.product.id);
    if (!poLine) {
      throw new ScanValidationError(
        400,
        `Product ${resolved.product.name} (${resolved.product.sku}) is NOT on Purchase Order ${po.poNumber}.`,
        {
          barcodeId: resolved.registry?.id ?? null,
          rawScanCode: sc.barcodeValue,
          scanContext: 'PURCHASE_RECEIVING',
          referenceType: 'PURCHASE_ORDER',
          referenceId: po.id,
          warehouseId: po.warehouseId,
          productId: resolved.product.id,
          scannedQty: sc.scanCount,
        }
      );
    }

    const baseQty = round3(sc.scanCount * resolved.unitsPerScan);
    const prev = aggregatedByProduct.get(resolved.product.id);
    const batchNum =
      sc.batchNumber?.trim() ||
      resolved.batch?.batchNumber ||
      params.defaultBatchNumber?.trim() ||
      `GRN-${po.poNumber.slice(-5)}`;
    const expDate = sc.expiryDate ?? resolved.batch?.expiryDate ?? params.defaultExpiryDate ?? null;
    const mfgDate = sc.mfgDate ?? resolved.batch?.mfgDate ?? null;

    if (prev) {
      prev.totalScannedBaseQty = round3(prev.totalScannedBaseQty + baseQty);
      if (resolved.registry?.id) prev.barcodeIds.push(resolved.registry.id);
      prev.rawCodes.push(sc.barcodeValue);
    } else {
      aggregatedByProduct.set(resolved.product.id, {
        product: resolved.product,
        totalScannedBaseQty: baseQty,
        batchNumber: batchNum,
        expiryDate: expDate,
        mfgDate,
        barcodeIds: resolved.registry?.id ? [resolved.registry.id] : [],
        rawCodes: [sc.barcodeValue],
      });
    }
  }

  if (aggregatedByProduct.size === 0) {
    throw new ScanValidationError(400, 'Scan at least one product or carton barcode to receive against the PO.');
  }

  // Business Rule 3: Validate scanned quantities against remaining PO quantities
  const verificationLines: any[] = [];
  for (const [productId, agg] of aggregatedByProduct.entries()) {
    const poLine = poItemByProd.get(productId);
    const ordered = round3(Number(poLine.baseQty));
    const alreadyReceived = round3(Number(poLine.receivedBaseQty || 0));
    const remaining = round3(ordered - alreadyReceived);

    if (agg.totalScannedBaseQty > remaining + 0.001) {
      throw new ScanValidationError(
        400,
        `Scanned qty (${agg.totalScannedBaseQty}) for ${agg.product.name} exceeds PO remaining qty (${remaining}).`,
        {
          barcodeId: agg.barcodeIds[0] ?? null,
          rawScanCode: agg.rawCodes[0] || 'SCAN',
          scanContext: 'PURCHASE_RECEIVING',
          referenceType: 'PURCHASE_ORDER',
          referenceId: po.id,
          warehouseId: po.warehouseId,
          productId,
          scannedQty: agg.totalScannedBaseQty,
        }
      );
    }
    verificationLines.push({
      productId,
      sku: agg.product.sku,
      productName: agg.product.name,
      orderedBaseQty: ordered,
      alreadyReceivedBaseQty: alreadyReceived,
      remainingBeforeScan: remaining,
      scannedBaseQty: agg.totalScannedBaseQty,
      remainingAfterScan: round3(remaining - agg.totalScannedBaseQty),
      batchNumber: agg.batchNumber,
      expiryDate: agg.expiryDate,
    });
  }

  if (params.verifyOnly) {
    return {
      verified: true,
      committed: false,
      purchaseOrder: { id: po.id, poNumber: po.poNumber },
      verificationLines,
    };
  }

  const [sup] = await tx
    .select()
    .from(suppliers)
    .where(and(eq(suppliers.id, po.supplierId), eq(suppliers.companyId, params.tenant.companyId)))
    .for('update');

  // Compute proportional pre-tax & GST totals for the scanned lines
  let grnSubtotal = 0;
  let grnTax = 0;
  let grnNet = 0;
  const lineCalcs: any[] = [];

  for (const [productId, agg] of aggregatedByProduct.entries()) {
    const poLine = poItemByProd.get(productId);
    const ordered = Math.max(0.001, Number(poLine.baseQty));
    const ratio = Math.min(1, agg.totalScannedBaseQty / ordered);
    const lineNet = round2(Number(poLine.lineTotal) * ratio);
    const lineTax = round2(Number(poLine.taxAmount) * ratio);
    const lineSub = round2(lineNet - lineTax);
    const unitCostBase = lineSub / (agg.totalScannedBaseQty || 1);

    grnSubtotal = round2(grnSubtotal + lineSub);
    grnTax = round2(grnTax + lineTax);
    grnNet = round2(grnNet + lineNet);

    lineCalcs.push({ poLine, agg, lineSub, lineTax, lineNet, unitCostBase });
  }

  const invAccount = await getControlAccount(tx, params.tenant.companyId, 'INVENTORY');
  const taxAccount = await getControlAccount(tx, params.tenant.companyId, 'TAX_PAYABLE');
  const apAccount = await getControlAccount(tx, params.tenant.companyId, 'AP');

  const jeLines: any[] = [
    { accountId: invAccount.id, debit: grnSubtotal, credit: 0, narration: `Barcode GRN inventory (excl. GST) on ${po.poNumber}` },
  ];
  if (grnTax > 0) {
    jeLines.push({ accountId: taxAccount.id, debit: grnTax, credit: 0, narration: `Input GST Credit on ${po.poNumber}` });
  }
  jeLines.push({
    accountId: apAccount.id,
    partyType: 'SUPPLIER',
    partyId: po.supplierId,
    debit: 0,
    credit: grnNet,
    narration: `Payable to ${sup?.name || 'Supplier'} (${po.poNumber})`,
  });

  const je = await postJournalEntry(tx, {
    companyId: params.tenant.companyId,
    branchId: po.branchId,
    voucherType: 'PURCHASE',
    entryDate: params.receivedDate,
    description: `Barcode Scan GRN for ${po.poNumber} (${sup?.name || 'Supplier'})`,
    referenceType: 'GOODS_RECEIPT',
    referenceId: po.id,
    createdBy: params.tenant.userId,
    lines: jeLines,
  });

  const grnNumber = `GRN-SC-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`;
  const [createdGrn] = await tx
    .insert(goodsReceipts)
    .values({
      companyId: params.tenant.companyId,
      branchId: po.branchId,
      purchaseId: po.id,
      warehouseId: po.warehouseId,
      grnNumber,
      receivedDate: params.receivedDate,
      supplierInvoiceNo: params.supplierInvoiceNo,
      totalAmount: grnNet.toFixed(2),
      journalEntryId: je.id,
      createdBy: params.tenant.userId,
    })
    .returning();

  const tasksCreated: any[] = [];
  for (const lc of lineCalcs) {
    const { poLine, agg, unitCostBase } = lc;
    const newRecQty = round3(Number(poLine.receivedBaseQty || 0) + agg.totalScannedBaseQty);
    await tx.update(purchaseItems).set({ receivedBaseQty: newRecQty.toFixed(3) }).where(eq(purchaseItems.id, poLine.id));
    poLine.receivedBaseQty = newRecQty.toFixed(3);

    await tx.insert(goodsReceiptItems).values({
      goodsReceiptId: createdGrn.id,
      productId: agg.product.id,
      batchNumber: agg.batchNumber,
      expiryDate: agg.expiryDate,
      receivedBaseQty: agg.totalScannedBaseQty.toFixed(3),
      unitCostBase: unitCostBase.toFixed(4),
    });

    const stockRes = await recordStockIn(tx, {
      companyId: params.tenant.companyId,
      warehouseId: po.warehouseId,
      productId: agg.product.id,
      batchNumber: agg.batchNumber,
      mfgDate: agg.mfgDate,
      expiryDate: agg.expiryDate,
      qtyBaseUnits: agg.totalScannedBaseQty,
      unitCostBase,
      movementType: 'PURCHASE_IN',
      referenceType: 'GRN',
      referenceId: createdGrn.id,
      notes: `Barcode Scan GRN ${grnNumber} against ${po.poNumber}`,
      createdBy: params.tenant.userId,
    });

    const [paTask] = await tx
      .insert(putAwayTasks)
      .values({
        companyId: params.tenant.companyId,
        branchId: po.branchId,
        warehouseId: po.warehouseId,
        taskNumber: `PA-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`,
        sourceType: 'GRN',
        goodsReceiptId: createdGrn.id,
        productId: agg.product.id,
        batchId: stockRes.batch.id,
        totalReceivedQty: agg.totalScannedBaseQty.toFixed(3),
        putAwayQty: '0.000',
        pendingQty: agg.totalScannedBaseQty.toFixed(3),
        targetZoneId: resolvedTargetZoneId,
        targetBinId: resolvedTargetBinId,
        status: 'PENDING',
        notes: `Barcode receiving from ${grnNumber}`,
        createdBy: params.tenant.userId,
      })
      .returning();

    if (params.autoCompletePutAway && resolvedTargetBinId) {
      const confirmed = await confirmPutAwayTask(tx, {
        companyId: params.tenant.companyId,
        taskId: paTask.id,
        targetBinId: resolvedTargetBinId,
        putAwayQty: agg.totalScannedBaseQty,
        actorId: params.tenant.userId,
      });
      tasksCreated.push(confirmed.task);
    } else {
      tasksCreated.push(paTask);
    }

    await recordBarcodeScanLog(tx, {
      companyId: params.tenant.companyId,
      branchId: po.branchId,
      barcodeId: agg.barcodeIds[0] ?? null,
      rawScanCode: agg.rawCodes.join(', '),
      scanContext: 'PURCHASE_RECEIVING',
      referenceType: 'GOODS_RECEIPT',
      referenceId: createdGrn.id,
      warehouseId: po.warehouseId,
      productId: agg.product.id,
      batchId: stockRes.batch.id,
      binId: resolvedTargetBinId,
      scannedQty: agg.totalScannedBaseQty,
      validationStatus: 'VALID',
      validationMessage: `Verified and received ${agg.totalScannedBaseQty} base units on ${grnNumber}`,
      scannedBy: params.tenant.userId,
    });
  }

  const allFulfilled = poItems.every((i: any) => round3(Number(i.receivedBaseQty || 0)) >= round3(Number(i.baseQty)) - 0.001);
  await tx
    .update(purchases)
    .set({ status: allFulfilled ? 'RECEIVED' : 'PARTIAL_RECEIVED', updatedAt: new Date() })
    .where(eq(purchases.id, po.id));

  if (sup) {
    await tx
      .update(suppliers)
      .set({ currentBalance: round2(Number(sup.currentBalance) + grnNet).toFixed(2), updatedAt: new Date() })
      .where(eq(suppliers.id, sup.id));
  }

  await tx.insert(taxRecords).values({
    companyId: params.tenant.companyId,
    invoiceType: 'PURCHASE',
    invoiceId: createdGrn.id,
    invoiceNumber: params.supplierInvoiceNo,
    partyName: sup?.name || 'Supplier',
    ntn: sup?.ntn ?? null,
    strn: sup?.strn ?? null,
    taxableAmount: grnSubtotal.toFixed(2),
    gstRate: '18.00',
    gstAmount: grnTax.toFixed(2),
    periodMonth: params.receivedDate.slice(0, 7),
  });

  return {
    verified: true,
    committed: true,
    poStatus: allFulfilled ? 'RECEIVED' : 'PARTIAL_RECEIVED',
    grn: createdGrn,
    putAwayTasks: tasksCreated,
    verificationLines,
  };
}

export async function processStockTransferScan(
  tx: any,
  params: {
    tenant: TenantContext;
    sourceWarehouseId: string;
    destWarehouseId: string;
    sourceLocationCode?: string | null;
    destLocationCode?: string | null;
    notes?: string | null;
    scans: Array<{
      barcodeValue: string;
      scanCount: number;
      batchId?: string | null;
    }>;
  }
) {
  if (params.sourceWarehouseId === params.destWarehouseId) {
    throw new ScanValidationError(400, 'Source and destination warehouses must be different.');
  }
  const srcWh = await assertCompanyRecord<any>(tx, warehouses, params.sourceWarehouseId, params.tenant.companyId, 'Source warehouse');
  assertBranchAccess(params.tenant, srcWh.branchId, 'source warehouse');
  const dstWh = await assertCompanyRecord<any>(tx, warehouses, params.destWarehouseId, params.tenant.companyId, 'Destination warehouse');

  let sourceBinId: string | null = null;
  let destBinId: string | null = null;
  if (params.sourceLocationCode?.trim()) {
    const loc = await resolveScannedBarcode(tx, {
      companyId: params.tenant.companyId,
      rawCode: params.sourceLocationCode,
      includeStockBalances: false,
    });
    if (!loc.found || loc.entityType !== 'LOCATION_QR' || !loc.bin) {
      throw new ScanValidationError(400, `Invalid source location QR '${params.sourceLocationCode}'.`, {
        rawScanCode: params.sourceLocationCode,
        scanContext: 'STOCK_TRANSFER',
        warehouseId: srcWh.id,
      });
    }
    if (loc.bin.warehouseId !== srcWh.id) {
      throw new ScanValidationError(400, `Scanned source bin ${loc.bin.binCode} belongs to a different warehouse.`);
    }
    sourceBinId = loc.bin.id;
  }

  if (params.destLocationCode?.trim()) {
    const loc = await resolveScannedBarcode(tx, {
      companyId: params.tenant.companyId,
      rawCode: params.destLocationCode,
      includeStockBalances: false,
    });
    if (!loc.found || loc.entityType !== 'LOCATION_QR' || !loc.bin) {
      throw new ScanValidationError(400, `Invalid destination location QR '${params.destLocationCode}'.`, {
        rawScanCode: params.destLocationCode,
        scanContext: 'STOCK_TRANSFER',
        warehouseId: dstWh.id,
      });
    }
    if (loc.bin.warehouseId !== dstWh.id) {
      throw new ScanValidationError(400, `Scanned destination bin ${loc.bin.binCode} belongs to a different warehouse.`);
    }
    destBinId = loc.bin.id;
  }

  const transferNumber = `TRF-SC-${Date.now().toString().slice(-6)}`;
  const [tr] = await tx
    .insert(warehouseTransfers)
    .values({
      companyId: params.tenant.companyId,
      transferNumber,
      sourceWarehouseId: srcWh.id,
      destWarehouseId: dstWh.id,
      status: 'RECEIVED',
      notes: params.notes || 'Executed via Barcode/QR Scan',
      receivedAt: new Date(),
      createdBy: params.tenant.userId,
    })
    .returning();

  const movedItems: any[] = [];
  for (const sc of params.scans) {
    const resolved = await resolveScannedBarcode(tx, {
      companyId: params.tenant.companyId,
      rawCode: sc.barcodeValue,
      warehouseId: srcWh.id,
      includeStockBalances: false,
    });
    if (!resolved.found || !resolved.product || resolved.entityType === 'LOCATION_QR') {
      throw new ScanValidationError(
        400,
        resolved.found ? `Code '${sc.barcodeValue}' is a location code, not a product/batch barcode.` : resolved.validationMessage,
        {
          barcodeId: resolved.found ? resolved.registry?.id : null,
          rawScanCode: sc.barcodeValue,
          scanContext: 'STOCK_TRANSFER',
          warehouseId: srcWh.id,
          scannedQty: sc.scanCount,
        }
      );
    }

    const specificBatchId = sc.batchId || resolved.batch?.id || undefined;
    if (specificBatchId) {
      const bRow = await assertCompanyRecord<any>(tx, stockBatches, specificBatchId, params.tenant.companyId, 'Batch');
      if (bRow.warehouseId !== srcWh.id) {
        throw new ScanValidationError(
          400,
          `Scanned batch ${bRow.batchNumber} belongs to a different warehouse, not ${srcWh.name}.`,
          {
            barcodeId: resolved.registry?.id ?? null,
            rawScanCode: sc.barcodeValue,
            scanContext: 'STOCK_TRANSFER',
            warehouseId: srcWh.id,
            productId: resolved.product.id,
            batchId: bRow.id,
            scannedQty: sc.scanCount,
          }
        );
      }
      if (evaluateBatchExpiry(bRow.expiryDate).isExpired) {
        throw new ScanValidationError(
          400,
          `Expired batch blocked for transfer: Batch ${bRow.batchNumber} expired on ${bRow.expiryDate}.`,
          {
            barcodeId: resolved.registry?.id ?? null,
            rawScanCode: sc.barcodeValue,
            scanContext: 'STOCK_TRANSFER',
            warehouseId: srcWh.id,
            productId: resolved.product.id,
            batchId: bRow.id,
            scannedQty: sc.scanCount,
          }
        );
      }
    }

    const baseQty = round3(sc.scanCount * resolved.unitsPerScan);
    let outResult: any;
    try {
      outResult = await deductStockFEFO(tx, {
        companyId: params.tenant.companyId,
        warehouseId: srcWh.id,
        productId: resolved.product.id,
        requiredBaseQty: baseQty,
        movementType: 'TRANSFER_OUT',
        referenceType: 'WAREHOUSE_TRANSFER',
        referenceId: tr.id,
        notes: `Barcode transfer to ${dstWh.name}`,
        createdBy: params.tenant.userId,
        specificBatchId,
      });
    } catch (e: any) {
      throw new ScanValidationError(400, e?.message || 'Transfer deduction failed.', {
        barcodeId: resolved.registry?.id ?? null,
        rawScanCode: sc.barcodeValue,
        scanContext: 'STOCK_TRANSFER',
        warehouseId: srcWh.id,
        productId: resolved.product.id,
        batchId: specificBatchId ?? null,
        scannedQty: baseQty,
      });
    }

    for (const alloc of outResult.allocations) {
      await tx.insert(warehouseTransferItems).values({
        transferId: tr.id,
        productId: resolved.product.id,
        batchId: alloc.batchId,
        qtyBaseUnits: alloc.qtyDeducted.toFixed(3),
      });

      const inRes = await recordStockIn(tx, {
        companyId: params.tenant.companyId,
        warehouseId: dstWh.id,
        productId: resolved.product.id,
        batchNumber: alloc.batchNumber,
        lotNumber: alloc.lotNumber,
        mfgDate: alloc.mfgDate,
        expiryDate: alloc.expiryDate,
        qtyBaseUnits: alloc.qtyDeducted,
        unitCostBase: alloc.costPrice,
        movementType: 'TRANSFER_IN',
        referenceType: 'WAREHOUSE_TRANSFER',
        referenceId: tr.id,
        notes: `Received via barcode transfer ${transferNumber}`,
        createdBy: params.tenant.userId,
      });

      if (sourceBinId) {
        const [srcBinInv] = await tx
          .select()
          .from(binInventory)
          .where(and(eq(binInventory.binId, sourceBinId), eq(binInventory.productId, resolved.product.id), eq(binInventory.batchId, alloc.batchId)))
          .for('update');
        if (srcBinInv && Number(srcBinInv.qtyBaseUnits) >= alloc.qtyDeducted - 0.001) {
          await tx
            .update(binInventory)
            .set({ qtyBaseUnits: Math.max(0, round3(Number(srcBinInv.qtyBaseUnits) - alloc.qtyDeducted)).toFixed(3), updatedAt: new Date() })
            .where(eq(binInventory.id, srcBinInv.id));
          await recordBinMovement(tx, {
            companyId: params.tenant.companyId,
            warehouseId: srcWh.id,
            fromBinId: sourceBinId,
            toBinId: null,
            productId: resolved.product.id,
            batchId: alloc.batchId,
            movementType: 'PICK',
            qtyBaseUnits: alloc.qtyDeducted,
            referenceType: 'WAREHOUSE_TRANSFER',
            referenceId: tr.id,
            notes: `Transferred out on ${transferNumber}`,
            createdBy: params.tenant.userId,
          });
        }
      }

      if (destBinId) {
        const [dstBinInv] = await tx
          .select()
          .from(binInventory)
          .where(and(eq(binInventory.binId, destBinId), eq(binInventory.productId, resolved.product.id), eq(binInventory.batchId, inRes.batch.id)))
          .for('update');
        if (dstBinInv) {
          await tx
            .update(binInventory)
            .set({ qtyBaseUnits: round3(Number(dstBinInv.qtyBaseUnits) + alloc.qtyDeducted).toFixed(3), updatedAt: new Date() })
            .where(eq(binInventory.id, dstBinInv.id));
        } else {
          await tx.insert(binInventory).values({
            companyId: params.tenant.companyId,
            warehouseId: dstWh.id,
            binId: destBinId,
            productId: resolved.product.id,
            batchId: inRes.batch.id,
            qtyBaseUnits: alloc.qtyDeducted.toFixed(3),
            reservedQtyBaseUnits: '0.000',
          });
        }
        await recordBinMovement(tx, {
          companyId: params.tenant.companyId,
          warehouseId: dstWh.id,
          fromBinId: null,
          toBinId: destBinId,
          productId: resolved.product.id,
          batchId: inRes.batch.id,
          movementType: 'PUT_AWAY',
          qtyBaseUnits: alloc.qtyDeducted,
          referenceType: 'WAREHOUSE_TRANSFER',
          referenceId: tr.id,
          notes: `Put away on ${transferNumber}`,
          createdBy: params.tenant.userId,
        });
      }

      movedItems.push({
        productId: resolved.product.id,
        sku: resolved.product.sku,
        productName: resolved.product.name,
        batchNumber: alloc.batchNumber,
        qtyBaseUnits: alloc.qtyDeducted,
      });
    }

    await recordBarcodeScanLog(tx, {
      companyId: params.tenant.companyId,
      branchId: srcWh.branchId,
      barcodeId: resolved.registry?.id ?? null,
      rawScanCode: sc.barcodeValue,
      scanContext: 'STOCK_TRANSFER',
      referenceType: 'WAREHOUSE_TRANSFER',
      referenceId: tr.id,
      warehouseId: srcWh.id,
      productId: resolved.product.id,
      batchId: specificBatchId ?? outResult.allocations[0]?.batchId ?? null,
      binId: sourceBinId,
      scannedQty: baseQty,
      validationStatus: 'VALID',
      validationMessage: `Transferred ${baseQty} base units from ${srcWh.code} to ${dstWh.code}`,
      scannedBy: params.tenant.userId,
    });
  }

  return { transfer: tr, movedItems };
}

export async function processSalesPickingScan(
  tx: any,
  params: {
    tenant: TenantContext;
    pickListId: string;
    finalizePick?: boolean;
    scans: Array<{
      barcodeValue: string;
      scanCount: number;
      binId?: string | null;
      notes?: string | null;
    }>;
  }
) {
  const [pl] = await tx
    .select()
    .from(pickLists)
    .where(and(eq(pickLists.id, params.pickListId), eq(pickLists.companyId, params.tenant.companyId)))
    .for('update');
  if (!pl) throw new HttpError(404, 'Pick list not found.');
  assertBranchAccess(params.tenant, pl.branchId, 'sales picking scan');
  if (['PICKED', 'PACKED', 'CANCELLED'].includes(pl.status)) {
    throw new ScanValidationError(409, `Pick list ${pl.pickNumber} is already finalized (${pl.status}).`);
  }

  const items = await tx.select().from(pickListItems).where(eq(pickListItems.pickListId, pl.id)).for('update');
  let activeBinId: string | null = null;
  const linePickedMap = new Map<string, number>();
  for (const it of items) {
    linePickedMap.set(it.id, round3(Number(it.pickedBaseQty || 0)));
  }

  for (const sc of params.scans) {
    const resolved = await resolveScannedBarcode(tx, {
      companyId: params.tenant.companyId,
      rawCode: sc.barcodeValue,
      warehouseId: pl.warehouseId,
      includeStockBalances: false,
    });
    if (!resolved.found) {
      throw new ScanValidationError(404, resolved.validationMessage, {
        rawScanCode: sc.barcodeValue,
        scanContext: 'SALES_PICKING',
        referenceType: 'PICK_LIST',
        referenceId: pl.id,
        warehouseId: pl.warehouseId,
        scannedQty: sc.scanCount,
      });
    }

    if (resolved.entityType === 'LOCATION_QR' && resolved.bin) {
      if (resolved.bin.warehouseId !== pl.warehouseId) {
        throw new ScanValidationError(400, `Scanned bin ${resolved.bin.binCode} belongs to a different warehouse.`, {
          barcodeId: resolved.registry?.id ?? null,
          rawScanCode: sc.barcodeValue,
          scanContext: 'SALES_PICKING',
          referenceType: 'PICK_LIST',
          referenceId: pl.id,
          warehouseId: pl.warehouseId,
          binId: resolved.bin.id,
        });
      }
      activeBinId = resolved.bin.id;
      await recordBarcodeScanLog(tx, {
        companyId: params.tenant.companyId,
        branchId: pl.branchId,
        barcodeId: resolved.registry?.id ?? null,
        rawScanCode: sc.barcodeValue,
        scanContext: 'SALES_PICKING',
        referenceType: 'PICK_LIST',
        referenceId: pl.id,
        warehouseId: pl.warehouseId,
        binId: resolved.bin.id,
        scannedQty: 1,
        validationStatus: 'VALID',
        validationMessage: `Confirmed pick bin ${resolved.bin.binCode}`,
        scannedBy: params.tenant.userId,
      });
      continue;
    }

    if (!resolved.product) {
      throw new ScanValidationError(400, `Scanned code '${sc.barcodeValue}' does not map to a pickable product.`);
    }

    // Batch & Expiry verification on BATCH_QR
    if (resolved.batch && evaluateBatchExpiry(resolved.batch.expiryDate).isExpired) {
      throw new ScanValidationError(
        400,
        `Expired batch blocked for sales picking: Batch ${resolved.batch.batchNumber} expired on ${resolved.batch.expiryDate}.`,
        {
          barcodeId: resolved.registry?.id ?? null,
          rawScanCode: sc.barcodeValue,
          scanContext: 'SALES_PICKING',
          referenceType: 'PICK_LIST',
          referenceId: pl.id,
          warehouseId: pl.warehouseId,
          productId: resolved.product.id,
          batchId: resolved.batch.id,
          scannedQty: sc.scanCount,
        }
      );
    }

    const baseQty = round3(sc.scanCount * resolved.unitsPerScan);
    let candidateLines = items.filter((i: any) => i.productId === resolved.product.id);
    if (resolved.batch) {
      const exactBatchLines = candidateLines.filter((i: any) => i.batchId === resolved.batch.id);
      if (exactBatchLines.length > 0) {
        candidateLines = exactBatchLines;
      } else if (pl.pickingStrategy === 'BATCH_WISE') {
        throw new ScanValidationError(
          400,
          `Batch mismatch: Batch-wise pick list ${pl.pickNumber} requires designated batch, not ${resolved.batch.batchNumber}.`,
          {
            barcodeId: resolved.registry?.id ?? null,
            rawScanCode: sc.barcodeValue,
            scanContext: 'SALES_PICKING',
            referenceType: 'PICK_LIST',
            referenceId: pl.id,
            warehouseId: pl.warehouseId,
            productId: resolved.product.id,
            batchId: resolved.batch.id,
            scannedQty: baseQty,
          }
        );
      }
    }

    if (candidateLines.length === 0) {
      throw new ScanValidationError(
        400,
        `Product ${resolved.product.name} (${resolved.product.sku}) is NOT on Pick List ${pl.pickNumber}.`,
        {
          barcodeId: resolved.registry?.id ?? null,
          rawScanCode: sc.barcodeValue,
          scanContext: 'SALES_PICKING',
          referenceType: 'PICK_LIST',
          referenceId: pl.id,
          warehouseId: pl.warehouseId,
          productId: resolved.product.id,
          scannedQty: baseQty,
        }
      );
    }

    // Allocate across matching lines up to requestedBaseQty
    let remainingToAssign = baseQty;
    for (const line of candidateLines) {
      if (remainingToAssign <= 0.001) break;
      const [lineBatch] = await tx.select().from(stockBatches).where(eq(stockBatches.id, line.batchId));
      if (lineBatch) assertBatchNotExpired(lineBatch, 'sales picking scan');

      const already = linePickedMap.get(line.id) || 0;
      const cap = round3(Number(line.requestedBaseQty) - already);
      if (cap <= 0.001) continue;
      const take = round3(Math.min(cap, remainingToAssign));
      linePickedMap.set(line.id, round3(already + take));
      remainingToAssign = round3(remainingToAssign - take);
      if (!line.binId && (sc.binId || activeBinId)) {
        line.binId = sc.binId || activeBinId;
      }
    }

    if (remainingToAssign > 0.001) {
      throw new ScanValidationError(
        400,
        `Scanned quantity (${baseQty}) for ${resolved.product.name} exceeds remaining pick list requirement.`,
        {
          barcodeId: resolved.registry?.id ?? null,
          rawScanCode: sc.barcodeValue,
          scanContext: 'SALES_PICKING',
          referenceType: 'PICK_LIST',
          referenceId: pl.id,
          warehouseId: pl.warehouseId,
          productId: resolved.product.id,
          batchId: resolved.batch?.id ?? null,
          scannedQty: baseQty,
        }
      );
    }

    await recordBarcodeScanLog(tx, {
      companyId: params.tenant.companyId,
      branchId: pl.branchId,
      barcodeId: resolved.registry?.id ?? null,
      rawScanCode: sc.barcodeValue,
      scanContext: 'SALES_PICKING',
      referenceType: 'PICK_LIST',
      referenceId: pl.id,
      warehouseId: pl.warehouseId,
      productId: resolved.product.id,
      batchId: resolved.batch?.id ?? candidateLines[0]?.batchId ?? null,
      binId: sc.binId ?? activeBinId ?? candidateLines[0]?.binId ?? null,
      scannedQty: baseQty,
      validationStatus: 'VALID',
      validationMessage: `Picked ${baseQty} base units of ${resolved.product.sku} on ${pl.pickNumber}`,
      scannedBy: params.tenant.userId,
    });
  }

  let anyShort = false;
  let totalPickedAll = 0;
  for (const item of items) {
    const newPicked = linePickedMap.get(item.id) || 0;
    const prevPicked = round3(Number(item.pickedBaseQty || 0));
    const deltaPicked = round3(newPicked - prevPicked);
    const reqQty = round3(Number(item.requestedBaseQty));
    const short = Math.max(0, round3(reqQty - newPicked));
    if (short > 0.001) anyShort = true;
    totalPickedAll = round3(totalPickedAll + newPicked);

    if (deltaPicked > 0.001 && item.binId) {
      const [binInv] = await tx
        .select()
        .from(binInventory)
        .where(and(eq(binInventory.binId, item.binId), eq(binInventory.productId, item.productId), eq(binInventory.batchId, item.batchId)))
        .for('update');
      if (binInv && Number(binInv.qtyBaseUnits) >= deltaPicked - 0.001) {
        const nextQty = Math.max(0, round3(Number(binInv.qtyBaseUnits) - deltaPicked));
        const nextRes = Math.min(nextQty, Number(binInv.reservedQtyBaseUnits));
        await tx
          .update(binInventory)
          .set({ qtyBaseUnits: nextQty.toFixed(3), reservedQtyBaseUnits: nextRes.toFixed(3), updatedAt: new Date() })
          .where(eq(binInventory.id, binInv.id));
        await recordBinMovement(tx, {
          companyId: params.tenant.companyId,
          warehouseId: pl.warehouseId,
          fromBinId: item.binId,
          toBinId: null,
          productId: item.productId,
          batchId: item.batchId,
          movementType: 'PICK',
          qtyBaseUnits: deltaPicked,
          referenceType: 'PICK_LIST',
          referenceId: pl.id,
          notes: `Barcode Pick on ${pl.pickNumber}`,
          createdBy: params.tenant.userId,
        });
      }
    }

    await tx
      .update(pickListItems)
      .set({
        binId: item.binId ?? null,
        pickedBaseQty: newPicked.toFixed(3),
        shortPickedBaseQty: short.toFixed(3),
        status: short <= 0.001 ? 'PICKED' : newPicked > 0.001 ? 'PARTIAL' : 'PENDING',
      })
      .where(eq(pickListItems.id, item.id));
  }

  const nextStatus = params.finalizePick !== false ? (anyShort ? 'PARTIAL_PICKED' : 'PICKED') : 'IN_PROGRESS';
  const [updatedPl] = await tx
    .update(pickLists)
    .set({
      status: nextStatus,
      pickedBy: params.tenant.userId,
      pickedAt: params.finalizePick !== false ? new Date() : pl.pickedAt,
      updatedAt: new Date(),
    })
    .where(eq(pickLists.id, pl.id))
    .returning();

  const updatedItems = await tx.select().from(pickListItems).where(eq(pickListItems.pickListId, pl.id));
  return { pickList: updatedPl, items: updatedItems, totalPickedBaseQty: totalPickedAll };
}

export async function processStockCountScan(
  tx: any,
  params: {
    tenant: TenantContext;
    sessionId: string;
    scans: Array<{
      barcodeValue: string;
      scanCount: number;
      condition?: 'GOOD' | 'DAMAGED' | 'EXPIRED';
      mode?: 'ADD' | 'SET';
      batchId?: string | null;
      notes?: string | null;
    }>;
  }
) {
  const [session] = await tx
    .select()
    .from(stockCountSessions)
    .where(and(eq(stockCountSessions.id, params.sessionId), eq(stockCountSessions.companyId, params.tenant.companyId)))
    .for('update');
  if (!session) throw new HttpError(404, 'Stock count session not found.');
  assertBranchAccess(params.tenant, session.branchId, 'stock count scan');

  if (['APPROVED', 'ADJUSTED', 'CANCELLED', 'REJECTED'].includes(session.status)) {
    throw new ScanValidationError(409, `Cannot scan into stock count session ${session.sessionNumber} (${session.status}).`);
  }

  const sheetItems = await tx
    .select()
    .from(stockCountItems)
    .where(eq(stockCountItems.sessionId, session.id))
    .for('update');

  const workingCounts = new Map<
    string,
    { itemId: string; physicalGoodQty: number; damagedFoundQty: number; expiredFoundQty: number; notes?: string | null }
  >();
  for (const it of sheetItems) {
    workingCounts.set(it.id, {
      itemId: it.id,
      physicalGoodQty: Number(it.physicalGoodQty ?? 0),
      damagedFoundQty: Number(it.damagedFoundQty ?? 0),
      expiredFoundQty: Number(it.expiredFoundQty ?? 0),
      notes: it.notes,
    });
  }

  const touchedItemIds = new Set<string>();
  const logEntries: any[] = [];

  for (const sc of params.scans) {
    const resolved = await resolveScannedBarcode(tx, {
      companyId: params.tenant.companyId,
      rawCode: sc.barcodeValue,
      warehouseId: session.warehouseId,
      includeStockBalances: false,
    });
    if (!resolved.found || !resolved.product || resolved.entityType === 'LOCATION_QR') {
      throw new ScanValidationError(
        400,
        resolved.found ? `Code '${sc.barcodeValue}' is a location code, not a product/batch barcode.` : resolved.validationMessage,
        {
          barcodeId: resolved.found ? resolved.registry?.id : null,
          rawScanCode: sc.barcodeValue,
          scanContext: 'STOCK_COUNT',
          referenceType: 'STOCK_COUNT_SESSION',
          referenceId: session.id,
          warehouseId: session.warehouseId,
          scannedQty: sc.scanCount,
        }
      );
    }

    const baseQty = round3(sc.scanCount * resolved.unitsPerScan);
    const targetBatchId = sc.batchId || resolved.batch?.id || null;
    const candidates = sheetItems.filter(
      (it: any) => it.productId === resolved.product.id && (!targetBatchId || it.batchId === targetBatchId)
    );

    if (candidates.length === 0) {
      throw new ScanValidationError(
        400,
        `Scanned product/batch (${resolved.product.sku}) is not included in count sheet ${session.sessionNumber}.`,
        {
          barcodeId: resolved.registry?.id ?? null,
          rawScanCode: sc.barcodeValue,
          scanContext: 'STOCK_COUNT',
          referenceType: 'STOCK_COUNT_SESSION',
          referenceId: session.id,
          warehouseId: session.warehouseId,
          productId: resolved.product.id,
          batchId: targetBatchId,
          scannedQty: baseQty,
        }
      );
    }
    if (!targetBatchId && candidates.length > 1) {
      throw new ScanValidationError(
        400,
        `Product ${resolved.product.sku} has ${candidates.length} batches on count sheet ${session.sessionNumber}. Scan its Batch QR or specify batch.`,
        {
          barcodeId: resolved.registry?.id ?? null,
          rawScanCode: sc.barcodeValue,
          scanContext: 'STOCK_COUNT',
          referenceType: 'STOCK_COUNT_SESSION',
          referenceId: session.id,
          warehouseId: session.warehouseId,
          productId: resolved.product.id,
          scannedQty: baseQty,
        }
      );
    }

    const targetItem = candidates[0];
    const current = workingCounts.get(targetItem.id)!;
    const isBatchExp = targetItem.isBatchExpired || Boolean(resolved.batch && evaluateBatchExpiry(resolved.batch.expiryDate).isExpired);
    const condition = sc.condition || (isBatchExp ? 'EXPIRED' : 'GOOD');
    const mode = sc.mode || 'ADD';

    if (condition === 'GOOD') {
      current.physicalGoodQty = mode === 'SET' ? baseQty : round3(current.physicalGoodQty + baseQty);
    } else if (condition === 'DAMAGED') {
      current.damagedFoundQty = mode === 'SET' ? baseQty : round3(current.damagedFoundQty + baseQty);
    } else {
      current.expiredFoundQty = mode === 'SET' ? baseQty : round3(current.expiredFoundQty + baseQty);
    }
    if (sc.notes) current.notes = sc.notes;
    touchedItemIds.add(targetItem.id);

    logEntries.push({
      companyId: params.tenant.companyId,
      branchId: session.branchId,
      barcodeId: resolved.registry?.id ?? null,
      rawScanCode: sc.barcodeValue,
      scanContext: 'STOCK_COUNT' as const,
      referenceType: 'STOCK_COUNT_SESSION',
      referenceId: session.id,
      warehouseId: session.warehouseId,
      productId: resolved.product.id,
      batchId: targetItem.batchId,
      scannedQty: baseQty,
      validationStatus: 'VALID' as const,
      validationMessage: `Counted ${baseQty} ${condition} base units on ${session.sessionNumber}`,
      scannedBy: params.tenant.userId,
    });
  }

  const countUpdates = Array.from(touchedItemIds).map((id) => workingCounts.get(id)!);
  const countResult = await recordPhysicalCounts(tx, {
    companyId: params.tenant.companyId,
    sessionId: session.id,
    items: countUpdates,
    userId: params.tenant.userId,
    userEmail: params.tenant.email,
  });

  for (const l of logEntries) {
    await recordBarcodeScanLog(tx, l);
  }

  return countResult;
}
