import { Router } from 'express';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  barcodeRegistry,
  barcodeScanLogs,
  packingCartons,
  packingSlips,
  pickListItems,
  pickLists,
  productUnits,
  products,
  purchaseItems,
  purchases,
  stockBatches,
  stockCountItems,
  stockCountSessions,
  suppliers,
  unitConversions,
  userRoles,
  users,
  vehicles,
  warehouseBins,
  warehouseZones,
  warehouses,
} from '../../db/schema.ts';
import {
  AuthRequest,
  requireAnyPermission,
  requirePermission,
  writeAuditLog,
} from '../../middleware/auth.ts';
import {
  bulkGenerateBarcodes,
  evaluateBatchExpiry,
  persistRejectedScanLogOutsideTx,
  processPurchaseReceivingScan,
  processSalesPickingScan,
  processStockCountScan,
  processStockTransferScan,
  recordBarcodeScanLog,
  registerOrGenerateBarcode,
  resolveScannedBarcode,
  ScanValidationError,
} from '../services/barcode.service.ts';
import {
  assertBranchAccess,
  assertCompanyRecord,
  canViewInternalCosts,
  HttpError,
  isBranchScopedRole,
  resolveAuthenticatedSalesman,
  sanitizeProductForTenant,
  sendRouteError,
  withTenantTx,
} from '../services/tenant-guard.ts';
import { todayIsoPKT } from '../services/warehouse-logistics.service.ts';

const router = Router();

function hasAny(tenant: AuthRequest['tenant'], checks: Array<[string, string]>): boolean {
  if (!tenant) return false;
  if (tenant.isSuperAdmin) return true;
  return checks.some(([m, a]) => tenant.permissions.has(`${m}:${a}`));
}

// ============================================================================
// 1. OVERVIEW & REGISTRY
// ============================================================================

router.get('/barcode/overview', requirePermission('barcode', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    if (!tenant.isSuperAdmin && tenant.roleCode === 'CUSTOMER') {
      throw new HttpError(403, 'Forbidden: Customers cannot access internal barcode operations.');
    }
    const isDist = !tenant.isSuperAdmin && tenant.roleCode === 'DISTRIBUTOR';
    const isSm = !tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN';
    if (isDist && !tenant.distributorId) {
      throw new HttpError(403, 'Forbidden: No distributor account linked to your user.');
    }
    const isExternalOrField = isDist || isSm;
    const showCosts = canViewInternalCosts(tenant);

    const cid = tenant.companyId;
    const branchScoped = isBranchScopedRole(tenant) && Boolean(tenant.branchId);
    const today = todayIsoPKT();

    const canReceivePo = !isExternalOrField && hasAny(tenant, [
      ['purchases', 'create'],
      ['logistics', 'create'],
    ]);
    const canPickSales = !isExternalOrField && hasAny(tenant, [
      ['logistics', 'create'],
      ['sales', 'edit'],
    ]);
    const canCountStock = !isExternalOrField && hasAny(tenant, [
      ['stock_count', 'create'],
      ['stock_count', 'edit'],
    ]);
    const canTransferStock = !isExternalOrField && hasAny(tenant, [['inventory', 'create']]);

    const payload = await withTenantTx(tenant, async (tx) => {
      const callerSm = isSm ? await resolveAuthenticatedSalesman(tx, tenant) : null;
      const ownVanWhIds = callerSm
        ? new Set(
            (
              await tx
                .select({ warehouseId: vehicles.warehouseId })
                .from(vehicles)
                .where(and(eq(vehicles.companyId, cid), eq(vehicles.assignedSalesmanId, callerSm.id)))
            ).map((v: any) => v.warehouseId)
          )
        : null;

      const [
        regRows,
        scanRows,
        prodRows,
        unitRows,
        convRows,
        batchRows,
        whRows,
        zoneRows,
        binRows,
        cartonRows,
        userRows,
      ] = await Promise.all([
        tx.select().from(barcodeRegistry).where(and(eq(barcodeRegistry.companyId, cid), eq(barcodeRegistry.isActive, true))).orderBy(desc(barcodeRegistry.createdAt)),
        tx.select().from(barcodeScanLogs).where(eq(barcodeScanLogs.companyId, cid)).orderBy(desc(barcodeScanLogs.scannedAt)).limit(150),
        tx.select().from(products).where(eq(products.companyId, cid)),
        tx.select().from(productUnits).where(eq(productUnits.companyId, cid)),
        tx.select().from(unitConversions).where(eq(unitConversions.companyId, cid)),
        tx.select().from(stockBatches).where(eq(stockBatches.companyId, cid)).orderBy(desc(stockBatches.createdAt)),
        tx.select().from(warehouses).where(eq(warehouses.companyId, cid)),
        isDist ? Promise.resolve([]) : tx.select().from(warehouseZones).where(eq(warehouseZones.companyId, cid)),
        isDist ? Promise.resolve([]) : tx.select().from(warehouseBins).where(and(eq(warehouseBins.companyId, cid), eq(warehouseBins.isActive, true))),
        isExternalOrField
          ? Promise.resolve([])
          : tx
              .select({
                carton: packingCartons,
                warehouseId: packingSlips.warehouseId,
              })
              .from(packingCartons)
              .innerJoin(packingSlips, eq(packingCartons.packingSlipId, packingSlips.id))
              .where(eq(packingCartons.companyId, cid))
              .limit(100),
        // Strictly scope user lookup to members of the active company (never dump global users table)
        tx
          .select({
            id: users.id,
            fullName: users.fullName,
            email: users.email,
          })
          .from(users)
          .innerJoin(userRoles, eq(userRoles.userId, users.id))
          .where(eq(userRoles.companyId, cid)),
      ]);

      const visibleWhs = isDist
        ? []
        : callerSm
          ? whRows.filter((w: any) => ownVanWhIds!.has(w.id))
          : branchScoped
            ? whRows.filter((w: any) => w.branchId === tenant.branchId)
            : whRows;
      const allowedWhIds = new Set(visibleWhs.map((w: any) => w.id));

      const prodMap = new Map<string, any>(prodRows.map((p: any) => [p.id, p]));
      const unitMap = new Map<string, any>(unitRows.map((u: any) => [u.id, u]));
      const batchMap = new Map<string, any>(batchRows.map((b: any) => [b.id, b]));
      const whMap = new Map<string, any>(whRows.map((w: any) => [w.id, w]));
      const zoneMap = new Map<string, any>(zoneRows.map((z: any) => [z.id, z]));
      const binMap = new Map<string, any>(binRows.map((b: any) => [b.id, b]));
      const userMap = new Map<string, any>(userRows.map((u: any) => [u.id, u]));

      const scopedRegistry = regRows
        .filter((r: any) => {
          if (isDist) return r.entityType === 'SKU' && !r.warehouseId;
          if (callerSm) {
            return (r.entityType === 'SKU' && !r.warehouseId) || Boolean(r.warehouseId && allowedWhIds.has(r.warehouseId));
          }
          return !r.warehouseId || allowedWhIds.has(r.warehouseId);
        })
        .map((r: any) => {
          const prod = r.productId ? prodMap.get(r.productId) : null;
          const unit = r.unitId ? unitMap.get(r.unitId) : null;
          const batch = r.batchId ? batchMap.get(r.batchId) : null;
          const wh = r.warehouseId ? whMap.get(r.warehouseId) : null;
          const zone = r.zoneId ? zoneMap.get(r.zoneId) : null;
          const bin = r.binId ? binMap.get(r.binId) : null;
          const expiryInfo = batch ? evaluateBatchExpiry(batch.expiryDate) : null;
          return {
            ...r,
            unitsPerScan: Number(r.unitsPerScan || 1),
            productName: prod?.name || null,
            sku: prod?.sku || null,
            unitCode: unit?.shortCode || null,
            unitName: unit?.name || null,
            batchNumber: batch?.batchNumber || null,
            mfgDate: batch?.mfgDate || null,
            expiryDate: batch?.expiryDate || null,
            expiryStatus: expiryInfo?.expiryStatus || null,
            daysToExpiry: expiryInfo?.daysToExpiry ?? null,
            warehouseName: wh?.name || null,
            warehouseCode: wh?.code || null,
            zoneCode: zone?.zoneCode || null,
            binCode: bin?.binCode || null,
            rackCode: bin?.rackCode || null,
          };
        });

      const scopedScans = scanRows
        .filter((s: any) => {
          if (isExternalOrField) return s.scannedBy === tenant.userId;
          return !branchScoped || !s.branchId || s.branchId === tenant.branchId;
        })
        .map((s: any) => {
          const prod = s.productId ? prodMap.get(s.productId) : null;
          const batch = s.batchId ? batchMap.get(s.batchId) : null;
          const wh = s.warehouseId ? whMap.get(s.warehouseId) : null;
          const bin = s.binId ? binMap.get(s.binId) : null;
          const actor = userMap.get(s.scannedBy);
          return {
            ...s,
            scannedQty: Number(s.scannedQty || 0),
            productName: prod?.name || null,
            sku: prod?.sku || null,
            batchNumber: batch?.batchNumber || null,
            warehouseName: wh?.name || null,
            binCode: bin?.binCode || null,
            scannedByName: showCosts ? actor?.fullName || actor?.email || 'User' : actor?.fullName || 'User',
          };
        });

      const skuProdSet = new Set(
        scopedRegistry.filter((r: any) => r.entityType === 'SKU' && r.productId).map((r: any) => r.productId)
      );

      let pendingPurchaseOrders: any[] = [];
      if (canReceivePo) {
        const poRows = await tx
          .select()
          .from(purchases)
          .where(and(eq(purchases.companyId, cid), inArray(purchases.status, ['PO_ISSUED', 'APPROVED', 'PARTIAL_RECEIVED'])))
          .orderBy(desc(purchases.createdAt));
        const scopedPos = poRows.filter((p: any) => allowedWhIds.has(p.warehouseId));
        if (scopedPos.length > 0) {
          const [poItemRows, supRows] = await Promise.all([
            tx.select().from(purchaseItems).where(inArray(purchaseItems.purchaseId, scopedPos.map((p: any) => p.id))),
            tx.select().from(suppliers).where(eq(suppliers.companyId, cid)),
          ]);
          const supMap = new Map<string, any>(supRows.map((s: any) => [s.id, s]));
          pendingPurchaseOrders = scopedPos.map((po: any) => ({
            ...po,
            supplierName: supMap.get(po.supplierId)?.name || 'Supplier',
            warehouseName: whMap.get(po.warehouseId)?.name || '',
            items: poItemRows
              .filter((i: any) => i.purchaseId === po.id)
              .map((i: any) => ({
                ...i,
                sku: prodMap.get(i.productId)?.sku || '',
                productName: prodMap.get(i.productId)?.name || '',
                orderedBaseQty: Number(i.baseQty),
                receivedBaseQty: Number(i.receivedBaseQty || 0),
                remainingBaseQty: Math.max(0, Number(i.baseQty) - Number(i.receivedBaseQty || 0)),
              })),
          }));
        }
      }

      let openPickLists: any[] = [];
      if (canPickSales) {
        const plRows = await tx
          .select()
          .from(pickLists)
          .where(and(eq(pickLists.companyId, cid), inArray(pickLists.status, ['DRAFT', 'IN_PROGRESS', 'PARTIAL_PICKED'])))
          .orderBy(desc(pickLists.createdAt));
        const scopedPls = plRows.filter((p: any) => allowedWhIds.has(p.warehouseId));
        if (scopedPls.length > 0) {
          const plItemRows = await tx
            .select()
            .from(pickListItems)
            .where(inArray(pickListItems.pickListId, scopedPls.map((p: any) => p.id)));
          openPickLists = scopedPls.map((pl: any) => ({
            ...pl,
            warehouseName: whMap.get(pl.warehouseId)?.name || '',
            items: plItemRows
              .filter((i: any) => i.pickListId === pl.id)
              .map((i: any) => {
                const b = batchMap.get(i.batchId);
                return {
                  ...i,
                  sku: prodMap.get(i.productId)?.sku || '',
                  productName: prodMap.get(i.productId)?.name || '',
                  batchNumber: b?.batchNumber || '',
                  expiryDate: b?.expiryDate || null,
                  binCode: i.binId ? binMap.get(i.binId)?.binCode || '' : '',
                  requestedBaseQty: Number(i.requestedBaseQty),
                  pickedBaseQty: Number(i.pickedBaseQty || 0),
                };
              }),
          }));
        }
      }

      let activeCountSessions: any[] = [];
      if (canCountStock) {
        const sessRows = await tx
          .select()
          .from(stockCountSessions)
          .where(
            and(
              eq(stockCountSessions.companyId, cid),
              inArray(stockCountSessions.status, ['DRAFT', 'IN_PROGRESS', 'COUNTED', 'RECOUNT_REQUIRED'])
            )
          )
          .orderBy(desc(stockCountSessions.createdAt));
        const scopedSessions = sessRows.filter((s: any) => allowedWhIds.has(s.warehouseId));
        if (scopedSessions.length > 0) {
          const scItemRows = await tx
            .select()
            .from(stockCountItems)
            .where(inArray(stockCountItems.sessionId, scopedSessions.map((s: any) => s.id)));
          activeCountSessions = scopedSessions.map((s: any) => ({
            ...s,
            warehouseName: whMap.get(s.warehouseId)?.name || '',
            items: scItemRows
              .filter((i: any) => i.sessionId === s.id)
              .map((i: any) => {
                const b = batchMap.get(i.batchId);
                return {
                  ...i,
                  sku: prodMap.get(i.productId)?.sku || '',
                  productName: prodMap.get(i.productId)?.name || '',
                  batchNumber: b?.batchNumber || '',
                  expiryDate: b?.expiryDate || null,
                  systemQty: Number(i.systemQty),
                  physicalGoodQty: i.physicalGoodQty !== null ? Number(i.physicalGoodQty) : null,
                  damagedFoundQty: Number(i.damagedFoundQty || 0),
                  expiredFoundQty: Number(i.expiredFoundQty || 0),
                };
              }),
          }));
        }
      }

      const summary = {
        totalCodes: scopedRegistry.length,
        skuCodes: scopedRegistry.filter((r: any) => r.entityType === 'SKU').length,
        cartonCodes: scopedRegistry.filter((r: any) => r.entityType === 'CARTON').length,
        batchQrCodes: scopedRegistry.filter((r: any) => r.entityType === 'BATCH_QR').length,
        locationQrCodes: scopedRegistry.filter((r: any) => r.entityType === 'LOCATION_QR').length,
        totalPrints: scopedRegistry.reduce((s: number, r: any) => s + Number(r.printCount || 0), 0),
        scansToday: scopedScans.filter((s: any) => String(s.scannedAt).slice(0, 10) === today).length,
        rejectedScansToday: scopedScans.filter(
          (s: any) => String(s.scannedAt).slice(0, 10) === today && s.validationStatus === 'REJECTED'
        ).length,
        missingSkuProducts: prodRows.filter((p: any) => !skuProdSet.has(p.id)).length,
        expiredBatchQrs: scopedRegistry.filter((r: any) => r.entityType === 'BATCH_QR' && r.expiryStatus === 'EXPIRED').length,
      };

      return {
        summary,
        permissions: {
          canCreate: hasAny(tenant, [['barcode', 'create']]),
          canDelete: hasAny(tenant, [['barcode', 'delete']]),
          canPrint: hasAny(tenant, [['barcode', 'print']]),
          canReceivePo,
          canTransferStock,
          canPickSales,
          canCountStock,
        },
        registry: scopedRegistry,
        scanLogs: scopedScans,
        lookups: {
          products: prodRows.map((p: any) => sanitizeProductForTenant(tenant, p)),
          units: unitRows,
          conversions: convRows,
          batches: batchRows
            .filter((b: any) => allowedWhIds.has(b.warehouseId))
            .map((b: any) => {
              const row: Record<string, any> = {
                ...b,
                productName: prodMap.get(b.productId)?.name || '',
                sku: prodMap.get(b.productId)?.sku || '',
                warehouseName: whMap.get(b.warehouseId)?.name || '',
                ...evaluateBatchExpiry(b.expiryDate),
              };
              if (!showCosts) {
                delete row.unitCost;
                delete row.costPrice;
              }
              return row;
            }),
          warehouses: visibleWhs,
          allWarehouses: isExternalOrField ? visibleWhs : branchScoped ? visibleWhs : whRows,
          zones: zoneRows.filter((z: any) => allowedWhIds.has(z.warehouseId)),
          bins: binRows
            .filter((b: any) => allowedWhIds.has(b.warehouseId))
            .map((b: any) => ({
              ...b,
              warehouseName: whMap.get(b.warehouseId)?.name || '',
              zoneCode: zoneMap.get(b.zoneId)?.zoneCode || '',
            })),
          cartons: isExternalOrField
            ? []
            : cartonRows
                .filter((c: any) => allowedWhIds.has(c.warehouseId))
                .map((c: any) => c.carton),
          pendingPurchaseOrders,
          openPickLists,
          activeCountSessions,
        },
      };
    });

    res.json(payload);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load Barcode & QR module overview.');
  }
});

// ============================================================================
// 2. BARCODE & QR GENERATION, REGISTRATION & PRINTING
// ============================================================================

router.post('/barcode/register', requirePermission('barcode', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      entityType: z.enum(['SKU', 'CARTON', 'BATCH_QR', 'LOCATION_QR']),
      barcodeFormat: z.enum(['EAN13', 'EAN8', 'CODE128', 'QR']),
      barcodeValue: z.string().optional().nullable(),
      autoGenerate: z.boolean().default(false),
      productId: z.string().uuid().optional().nullable(),
      unitId: z.string().uuid().optional().nullable(),
      unitsPerScan: z.coerce.number().positive().optional().nullable(),
      batchId: z.string().uuid().optional().nullable(),
      warehouseId: z.string().uuid().optional().nullable(),
      zoneId: z.string().uuid().optional().nullable(),
      binId: z.string().uuid().optional().nullable(),
      packingCartonId: z.string().uuid().optional().nullable(),
      labelTitle: z.string().optional().nullable(),
      isPrimary: z.boolean().default(false),
      syncEntityBarcode: z.boolean().default(true),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const created = await withTenantTx(tenant, async (tx) => {
      if (d.warehouseId) {
        const wh = await assertCompanyRecord<any>(tx, warehouses, d.warehouseId, tenant.companyId, 'Warehouse');
        assertBranchAccess(tenant, wh.branchId, 'warehouse barcode');
      }
      return await registerOrGenerateBarcode(tx, {
        companyId: tenant.companyId,
        userId: tenant.userId,
        ...d,
      });
    });

    await writeAuditLog({
      tenant,
      entityType: 'BARCODE_REGISTRY',
      entityId: created.id,
      action: 'REGISTER_BARCODE',
      newValues: created,
    });
    res.status(201).json(created);
  } catch (error) {
    sendRouteError(res, error, 'Failed to register barcode/QR.');
  }
});

router.post('/barcode/generate-bulk', requirePermission('barcode', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      mode: z.enum(['MISSING_SKU', 'CARTONS', 'BATCH_QR', 'LOCATION_QR']),
      format: z.enum(['EAN13', 'EAN8', 'CODE128']).default('EAN13'),
      warehouseId: z.string().uuid().optional().nullable(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const result = await withTenantTx(tenant, async (tx) => {
      if (d.warehouseId) {
        const wh = await assertCompanyRecord<any>(tx, warehouses, d.warehouseId, tenant.companyId, 'Warehouse');
        assertBranchAccess(tenant, wh.branchId, 'warehouse bulk barcode generation');
      }
      return await bulkGenerateBarcodes(tx, {
        companyId: tenant.companyId,
        userId: tenant.userId,
        mode: d.mode,
        format: d.format,
        warehouseId: d.warehouseId ?? (isBranchScopedRole(tenant) ? undefined : null),
      });
    });

    await writeAuditLog({
      tenant,
      entityType: 'BARCODE_REGISTRY',
      entityId: tenant.companyId,
      action: 'BULK_GENERATE_BARCODES',
      newValues: { mode: d.mode, format: d.format, createdCount: result.createdCount, skippedCount: result.skippedCount },
    });
    res.status(201).json(result);
  } catch (error) {
    sendRouteError(res, error, 'Failed to bulk generate barcodes.');
  }
});

router.delete('/barcode/:id', requirePermission('barcode', 'delete'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const updated = await withTenantTx(tenant, async (tx) => {
      const existing = await assertCompanyRecord<any>(tx, barcodeRegistry, req.params.id, tenant.companyId, 'Barcode');
      if (existing.warehouseId) {
        const wh = await assertCompanyRecord<any>(tx, warehouses, existing.warehouseId, tenant.companyId, 'Warehouse');
        assertBranchAccess(tenant, wh.branchId, 'barcode');
      }
      const [row] = await tx
        .update(barcodeRegistry)
        .set({ isActive: false, updatedAt: new Date() })
        .where(eq(barcodeRegistry.id, existing.id))
        .returning();
      return row;
    });

    await writeAuditLog({
      tenant,
      entityType: 'BARCODE_REGISTRY',
      entityId: updated.id,
      action: 'DEACTIVATE_BARCODE',
      oldValues: updated,
    });
    res.json({ deleted: true, id: updated.id });
  } catch (error) {
    sendRouteError(res, error, 'Failed to deactivate barcode.');
  }
});

router.post('/barcode/print-log', requirePermission('barcode', 'print'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      items: z.array(z.object({ id: z.string().uuid(), copies: z.coerce.number().int().positive().max(500) })).min(1),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const totalCopies = await withTenantTx(tenant, async (tx) => {
      let sum = 0;
      for (const item of parsed.data.items) {
        const reg = await assertCompanyRecord<any>(tx, barcodeRegistry, item.id, tenant.companyId, 'Barcode label');
        await tx
          .update(barcodeRegistry)
          .set({
            printCount: sql`${barcodeRegistry.printCount} + ${item.copies}`,
            lastPrintedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(barcodeRegistry.id, reg.id));
        sum += item.copies;
      }
      return sum;
    });

    await writeAuditLog({
      tenant,
      entityType: 'BARCODE_LABEL_PRINT',
      entityId: tenant.companyId,
      action: 'PRINT_LABELS',
      newValues: { labelCount: parsed.data.items.length, totalCopies },
    });
    res.json({ logged: true, totalCopies });
  } catch (error) {
    sendRouteError(res, error, 'Failed to record label print.');
  }
});

// ============================================================================
// 3. UNIVERSAL SCAN RESOLUTION & OPERATIONAL SCAN EXECUTION
// ============================================================================

router.post('/barcode/scan/resolve', requirePermission('barcode', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    if (!tenant.isSuperAdmin && tenant.roleCode === 'CUSTOMER') {
      throw new HttpError(403, 'Forbidden: Customers cannot resolve internal barcode scans.');
    }
    const isDist = !tenant.isSuperAdmin && tenant.roleCode === 'DISTRIBUTOR';
    const isSm = !tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN';
    const isExternalOrField = isDist || isSm;
    const showCosts = canViewInternalCosts(tenant);

    const schema = z.object({
      barcodeValue: z.string().min(1),
      warehouseId: z.string().uuid().optional().nullable(),
      scanContext: z
        .enum(['LOOKUP', 'PURCHASE_RECEIVING', 'STOCK_TRANSFER', 'SALES_PICKING', 'STOCK_COUNT'])
        .default('LOOKUP'),
      logScan: z.boolean().default(true),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    // External/field roles never receive internal company warehouse stock balances from scan resolve
    const includeStockBalances =
      !isExternalOrField && (tenant.isSuperAdmin || tenant.permissions.has('inventory:view'));

    const result = await withTenantTx(tenant, async (tx) => {
      let ownVanWhIds: Set<string> | null = null;
      const ensureOwnVanWarehouses = async () => {
        if (ownVanWhIds) return ownVanWhIds;
        const callerSm = await resolveAuthenticatedSalesman(tx, tenant);
        const smVehs = await tx
          .select({ warehouseId: vehicles.warehouseId })
          .from(vehicles)
          .where(and(eq(vehicles.companyId, tenant.companyId), eq(vehicles.assignedSalesmanId, callerSm.id)));
        ownVanWhIds = new Set(smVehs.map((v: any) => v.warehouseId));
        return ownVanWhIds;
      };

      if (d.warehouseId) {
        if (isDist) {
          throw new HttpError(403, 'Forbidden: Distributors cannot query internal company warehouse barcodes.');
        }
        const wh = await assertCompanyRecord<any>(tx, warehouses, d.warehouseId, tenant.companyId, 'Warehouse');
        assertBranchAccess(tenant, wh.branchId, 'warehouse');
        if (isSm) {
          const allowedVans = await ensureOwnVanWarehouses();
          if (!allowedVans.has(d.warehouseId)) {
            throw new HttpError(403, 'Forbidden: Salesmen can only resolve warehouse scans for their assigned van.');
          }
        }
      }

      const resolved = await resolveScannedBarcode(tx, {
        companyId: tenant.companyId,
        rawCode: d.barcodeValue,
        warehouseId: d.warehouseId ?? null,
        includeStockBalances,
      });

      if (resolved.found && isExternalOrField && resolved.entityType !== 'SKU') {
        if (isDist) {
          throw new HttpError(403, 'Forbidden: Distributors can only resolve product SKU barcodes.');
        }
        if (isSm) {
          const allowedVans = await ensureOwnVanWarehouses();
          const resWhId = resolved.warehouse?.id ?? resolved.registry?.warehouseId ?? null;
          if (!resWhId || !allowedVans.has(resWhId)) {
            throw new HttpError(403, 'Forbidden: Salesmen cannot resolve internal company warehouse bin/batch/carton codes.');
          }
        }
      }

      if (resolved.found && resolved.product && !showCosts) {
        resolved.product = sanitizeProductForTenant(tenant, resolved.product) as any;
      }
      if (resolved.found && resolved.batch && !showCosts) {
        const safeBatch = { ...(resolved.batch as Record<string, any>) };
        delete safeBatch.unitCost;
        delete safeBatch.costPrice;
        resolved.batch = safeBatch as any;
      }

      if (d.logScan) {
        await recordBarcodeScanLog(tx, {
          companyId: tenant.companyId,
          branchId: tenant.branchId,
          barcodeId: resolved.found ? resolved.registry?.id ?? null : null,
          rawScanCode: d.barcodeValue,
          scanContext: d.scanContext,
          warehouseId: d.warehouseId ?? (resolved.found ? resolved.warehouse?.id ?? null : null),
          productId: resolved.found ? resolved.product?.id ?? null : null,
          batchId: resolved.found ? resolved.batch?.id ?? null : null,
          binId: resolved.found ? resolved.bin?.id ?? null : null,
          scannedQty: resolved.found ? resolved.unitsPerScan : 0,
          validationStatus: resolved.found ? 'VALID' : 'REJECTED',
          validationMessage: resolved.found
            ? `Resolved ${resolved.entityType}${resolved.product ? ` -> ${resolved.product.sku}` : ''}${resolved.batch ? ` (Batch ${resolved.batch.batchNumber}, ${resolved.batch.expiryStatus})` : ''}${resolved.bin ? ` (Bin ${resolved.bin.binCode})` : ''}`
            : resolved.validationMessage,
          scannedBy: tenant.userId,
        });
      }

      return resolved;
    });

    if (!result.found) {
      return res.status(404).json({ error: result.validationMessage, ...result });
    }
    res.json(result);
  } catch (error) {
    sendRouteError(res, error, 'Failed to resolve scanned barcode.');
  }
});

// Rule 4: Must hold BOTH barcode:view AND purchases:create or logistics:create
router.post(
  '/barcode/scan/purchase-receive',
  requirePermission('barcode', 'view'),
  requireAnyPermission([
    ['purchases', 'create'],
    ['logistics', 'create'],
  ]),
  async (req: AuthRequest, res) => {
    const tenant = req.tenant!;
    try {
      const schema = z.object({
        purchaseId: z.string().uuid(),
        supplierInvoiceNo: z.string().min(2),
        receivedDate: z.string().min(8),
        defaultBatchNumber: z.string().optional().nullable(),
        defaultExpiryDate: z.string().optional().nullable(),
        targetZoneId: z.string().uuid().optional().nullable(),
        targetBinId: z.string().uuid().optional().nullable(),
        autoCompletePutAway: z.boolean().default(false),
        verifyOnly: z.boolean().default(false),
        scans: z
          .array(
            z.object({
              barcodeValue: z.string().min(1),
              scanCount: z.coerce.number().positive(),
              batchNumber: z.string().optional().nullable(),
              expiryDate: z.string().optional().nullable(),
              mfgDate: z.string().optional().nullable(),
            })
          )
          .min(1),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

      const result = await withTenantTx(tenant, async (tx) => {
        return await processPurchaseReceivingScan(tx, { tenant, ...parsed.data });
      });

      if (result.committed) {
        await writeAuditLog({
          tenant,
          entityType: 'GOODS_RECEIPT',
          entityId: result.grn.id,
          action: 'BARCODE_PO_RECEIVING',
          newValues: { poStatus: result.poStatus, grnNumber: result.grn.grnNumber, lines: result.verificationLines },
        });
      }
      res.status(result.committed ? 201 : 200).json(result);
    } catch (error) {
      if (error instanceof ScanValidationError) {
        await persistRejectedScanLogOutsideTx(tenant, error, 'PURCHASE_RECEIVING');
      }
      sendRouteError(res, error, 'Purchase receiving barcode scan failed.');
    }
  }
);

// Rule 4: Must hold BOTH barcode:view AND inventory:create
router.post(
  '/barcode/scan/stock-transfer',
  requirePermission('barcode', 'view'),
  requirePermission('inventory', 'create'),
  async (req: AuthRequest, res) => {
    const tenant = req.tenant!;
    try {
      const schema = z.object({
        sourceWarehouseId: z.string().uuid(),
        destWarehouseId: z.string().uuid(),
        sourceLocationCode: z.string().optional().nullable(),
        destLocationCode: z.string().optional().nullable(),
        notes: z.string().optional().nullable(),
        scans: z
          .array(
            z.object({
              barcodeValue: z.string().min(1),
              scanCount: z.coerce.number().positive(),
              batchId: z.string().uuid().optional().nullable(),
            })
          )
          .min(1),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

      const result = await withTenantTx(tenant, async (tx) => {
        return await processStockTransferScan(tx, { tenant, ...parsed.data });
      });

      await writeAuditLog({
        tenant,
        entityType: 'WAREHOUSE_TRANSFER',
        entityId: result.transfer.id,
        action: 'BARCODE_STOCK_TRANSFER',
        newValues: result,
      });
      res.status(201).json(result);
    } catch (error) {
      if (error instanceof ScanValidationError) {
        await persistRejectedScanLogOutsideTx(tenant, error, 'STOCK_TRANSFER');
      }
      sendRouteError(res, error, 'Stock transfer barcode scan failed.');
    }
  }
);

// Rule 4: Must hold BOTH barcode:view AND (logistics:create OR sales:edit)
router.post(
  '/barcode/scan/sales-pick',
  requirePermission('barcode', 'view'),
  requireAnyPermission([
    ['logistics', 'create'],
    ['sales', 'edit'],
  ]),
  async (req: AuthRequest, res) => {
    const tenant = req.tenant!;
    try {
      const schema = z.object({
        pickListId: z.string().uuid(),
        finalizePick: z.boolean().default(true),
        scans: z
          .array(
            z.object({
              barcodeValue: z.string().min(1),
              scanCount: z.coerce.number().positive(),
              binId: z.string().uuid().optional().nullable(),
              notes: z.string().optional().nullable(),
            })
          )
          .min(1),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

      const result = await withTenantTx(tenant, async (tx) => {
        return await processSalesPickingScan(tx, { tenant, ...parsed.data });
      });

      await writeAuditLog({
        tenant,
        entityType: 'PICK_LIST',
        entityId: result.pickList.id,
        action: 'BARCODE_SALES_PICK',
        newValues: { status: result.pickList.status, totalPickedBaseQty: result.totalPickedBaseQty },
      });
      res.json(result);
    } catch (error) {
      if (error instanceof ScanValidationError) {
        await persistRejectedScanLogOutsideTx(tenant, error, 'SALES_PICKING');
      }
      sendRouteError(res, error, 'Sales picking barcode scan failed.');
    }
  }
);

// Rule 4: Must hold BOTH barcode:view AND (stock_count:create OR stock_count:edit)
router.post(
  '/barcode/scan/stock-count',
  requirePermission('barcode', 'view'),
  requireAnyPermission([
    ['stock_count', 'create'],
    ['stock_count', 'edit'],
  ]),
  async (req: AuthRequest, res) => {
    const tenant = req.tenant!;
    try {
      const schema = z.object({
        sessionId: z.string().uuid(),
        scans: z
          .array(
            z.object({
              barcodeValue: z.string().min(1),
              scanCount: z.coerce.number().min(0),
              condition: z.enum(['GOOD', 'DAMAGED', 'EXPIRED']).optional(),
              mode: z.enum(['ADD', 'SET']).default('ADD'),
              batchId: z.string().uuid().optional().nullable(),
              notes: z.string().optional().nullable(),
            })
          )
          .min(1),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

      const result = await withTenantTx(tenant, async (tx) => {
        return await processStockCountScan(tx, { tenant, ...parsed.data });
      });

      res.json(result);
    } catch (error) {
      if (error instanceof ScanValidationError) {
        await persistRejectedScanLogOutsideTx(tenant, error, 'STOCK_COUNT');
      }
      sendRouteError(res, error, 'Physical stock count scan failed.');
    }
  }
);

export default router;
