import { Router } from 'express';
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  distributorInventoryBalances,
  distributorStockMovements,
  distributors,
  inventoryBalances,
  productBrands,
  productCategories,
  productUnits,
  products,
  stockBatches,
  stockMovements,
  unitConversions,
  warehouseTransferItems,
  warehouseTransfers,
  warehouses,
} from '../../db/schema.ts';
import { AuthRequest, requirePermission, writeAuditLog } from '../../middleware/auth.ts';
import { deductStockFEFO, recordStockIn } from '../services/inventory.service.ts';
import { isValidEAN13, isValidEAN8 } from '../../lib/barcode-encoding.ts';
import { assertBarcodeNotDuplicate, registerOrGenerateBarcode } from '../services/barcode.service.ts';
import {
  assertBranchAccess,
  assertCompanyRecord,
  HttpError,
  isBranchScopedRole,
  resolveAuthenticatedSalesman,
  sanitizeProductForTenant,
  sendRouteError,
  withTenantTx,
} from '../services/tenant-guard.ts';

const router = Router();

// Meta: Categories, Brands, Units
router.get('/products/meta', requirePermission('products', 'view'), async (req: AuthRequest, res) => {
  try {
    const cid = req.tenant!.companyId;
    const result = await withTenantTx(req.tenant!, async (tx) => {
      const [categories, brands, units, conversions] = await Promise.all([
        tx.select().from(productCategories).where(eq(productCategories.companyId, cid)),
        tx.select().from(productBrands).where(eq(productBrands.companyId, cid)),
        tx.select().from(productUnits).where(eq(productUnits.companyId, cid)),
        tx.select().from(unitConversions).where(eq(unitConversions.companyId, cid)),
      ]);
      return { categories, brands, units, conversions };
    });
    res.json(result);
  } catch {
    res.status(500).json({ error: 'Failed to load product metadata.' });
  }
});

router.get('/products', requirePermission('products', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const cid = tenant.companyId;
    const rows = await withTenantTx(tenant, async (tx) =>
      tx.select().from(products).where(eq(products.companyId, cid)).orderBy(desc(products.createdAt))
    );
    res.json((rows as any[]).map((r: any) => sanitizeProductForTenant(tenant, r)));
  } catch {
    res.status(500).json({ error: 'Failed to load products.' });
  }
});

router.post('/products', requirePermission('products', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      sku: z.string().min(2),
      barcode: z.string().optional(),
      name: z.string().min(2),
      urduName: z.string().optional(),
      variantName: z.string().optional(),
      categoryId: z.string().uuid().optional().nullable(),
      brandId: z.string().uuid().optional().nullable(),
      baseUnitId: z.string().uuid(),
      purchasePrice: z.coerce.number().min(0),
      tradePrice: z.coerce.number().min(0),
      distributorPrice: z.coerce.number().min(0),
      wholesalePrice: z.coerce.number().min(0),
      retailPrice: z.coerce.number().min(0),
      mrp: z.coerce.number().min(0),
      minSellingPrice: z.coerce.number().min(0),
      gstRate: z.coerce.number().min(0).max(100).default(18),
      minStockQty: z.coerce.number().min(0).default(50),
      maxStockQty: z.coerce.number().min(0).default(5000),
      productRole: z
        .enum(['FINISHED_GOOD', 'RAW_MATERIAL', 'SEMI_FINISHED', 'PACKAGING_MATERIAL', 'CONSUMABLE'])
        .default('FINISHED_GOOD'),
      conversionUnitId: z.string().uuid().optional(),
      conversionFactor: z.coerce.number().positive().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const d = parsed.data;
    const created = await withTenantTx(tenant, async (tx) => {
      if (d.categoryId) {
        await assertCompanyRecord(tx, productCategories, d.categoryId, tenant.companyId, 'Category');
      }
      if (d.brandId) {
        await assertCompanyRecord(tx, productBrands, d.brandId, tenant.companyId, 'Brand');
      }
      await assertCompanyRecord(tx, productUnits, d.baseUnitId, tenant.companyId, 'Base unit');
      if (d.conversionUnitId) {
        await assertCompanyRecord(tx, productUnits, d.conversionUnitId, tenant.companyId, 'Conversion unit');
      }

      const cleanBarcode = d.barcode?.trim() || null;
      if (cleanBarcode) {
        await assertBarcodeNotDuplicate(tx, {
          companyId: tenant.companyId,
          barcodeValue: cleanBarcode,
        });
      }

      const [prod] = await tx
        .insert(products)
        .values({
          companyId: tenant.companyId,
          sku: d.sku,
          barcode: cleanBarcode,
          name: d.name,
          urduName: d.urduName ?? null,
          variantName: d.variantName ?? null,
          categoryId: d.categoryId ?? null,
          brandId: d.brandId ?? null,
          baseUnitId: d.baseUnitId,
          purchasePrice: d.purchasePrice.toFixed(4),
          tradePrice: d.tradePrice.toFixed(4),
          distributorPrice: d.distributorPrice.toFixed(4),
          wholesalePrice: d.wholesalePrice.toFixed(4),
          retailPrice: d.retailPrice.toFixed(4),
          mrp: d.mrp.toFixed(4),
          minSellingPrice: d.minSellingPrice.toFixed(4),
          gstRate: d.gstRate.toFixed(2),
          minStockQty: d.minStockQty.toFixed(3),
          maxStockQty: d.maxStockQty.toFixed(3),
          productRole: d.productRole,
          createdBy: tenant.userId,
        })
        .returning();

      if (cleanBarcode) {
        const fmt = isValidEAN13(cleanBarcode)
          ? 'EAN13'
          : isValidEAN8(cleanBarcode)
            ? 'EAN8'
            : 'CODE128';
        await registerOrGenerateBarcode(tx, {
          companyId: tenant.companyId,
          userId: tenant.userId,
          entityType: 'SKU',
          barcodeFormat: fmt,
          barcodeValue: cleanBarcode,
          autoGenerate: false,
          productId: prod.id,
          unitId: prod.baseUnitId,
          unitsPerScan: 1,
          isPrimary: true,
        });
      }

      if (d.conversionUnitId && d.conversionFactor && d.conversionUnitId !== d.baseUnitId) {
        await tx.insert(unitConversions).values({
          companyId: tenant.companyId,
          productId: prod.id,
          fromUnitId: d.conversionUnitId,
          toUnitId: d.baseUnitId,
          conversionFactor: d.conversionFactor.toFixed(6),
        });
      }
      return prod;
    });

    await writeAuditLog({
      tenant,
      entityType: 'PRODUCT',
      entityId: created.id,
      action: 'CREATE',
      newValues: created,
    });
    res.status(201).json(created);
  } catch (error) {
    sendRouteError(res, error, 'Failed to create product.');
  }
});

// Inventory Balances & Batch Details
router.get('/inventory/balances', requirePermission('inventory', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    if (!tenant.isSuperAdmin && tenant.roleCode === 'CUSTOMER') {
      return res.status(403).json({ error: 'Forbidden: Customer role cannot access company inventory balances.' });
    }
    const rows = await withTenantTx(tenant, async (tx) => {
      // DISTRIBUTOR role: strictly own distributor_inventory_balances, NEVER company stock or weightedAvgCost
      if (!tenant.isSuperAdmin && tenant.roleCode === 'DISTRIBUTOR') {
        if (!tenant.distributorId) {
          throw new HttpError(403, 'Forbidden: No distributor account linked to your user.');
        }
        const distRows = await tx
          .select({
            balanceId: distributorInventoryBalances.id,
            distributorId: distributorInventoryBalances.distributorId,
            warehouseId: distributors.id,
            warehouseName: distributors.businessName,
            branchId: distributors.branchId,
            productId: products.id,
            sku: products.sku,
            productName: products.name,
            minStockQty: products.minStockQty,
            batchId: distributorInventoryBalances.id,
            batchNumber: distributorInventoryBalances.batchNumber,
            expiryDate: distributorInventoryBalances.expiryDate,
            availableQty: distributorInventoryBalances.availableQty,
            damagedQty: distributorInventoryBalances.damagedQty,
          })
          .from(distributorInventoryBalances)
          .innerJoin(distributors, eq(distributorInventoryBalances.distributorId, distributors.id))
          .innerJoin(products, eq(distributorInventoryBalances.productId, products.id))
          .where(
            and(
              eq(distributorInventoryBalances.companyId, tenant.companyId),
              eq(distributorInventoryBalances.distributorId, tenant.distributorId)
            )
          );
        return distRows.map((r: any) => ({
          ...r,
          warehouseName: `${r.warehouseName} (Distributor Stock)`,
          warehouseType: 'DISTRIBUTOR',
          lotNumber: null,
          mfgDate: null,
          reservedQty: '0.000',
          returnedQty: '0.000',
        }));
      }

      // SALESMAN role: if assigned to a distributor, strictly own distributor stock without weightedAvgCost;
      // otherwise branch-scoped company stock without weightedAvgCost
      if (!tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN') {
        const sm = await resolveAuthenticatedSalesman(tx, tenant);
        if (sm.distributorId) {
          const distRows = await tx
            .select({
              balanceId: distributorInventoryBalances.id,
              distributorId: distributorInventoryBalances.distributorId,
              warehouseId: distributors.id,
              warehouseName: distributors.businessName,
              branchId: distributors.branchId,
              productId: products.id,
              sku: products.sku,
              productName: products.name,
              minStockQty: products.minStockQty,
              batchId: distributorInventoryBalances.id,
              batchNumber: distributorInventoryBalances.batchNumber,
              expiryDate: distributorInventoryBalances.expiryDate,
              availableQty: distributorInventoryBalances.availableQty,
              damagedQty: distributorInventoryBalances.damagedQty,
            })
            .from(distributorInventoryBalances)
            .innerJoin(distributors, eq(distributorInventoryBalances.distributorId, distributors.id))
            .innerJoin(products, eq(distributorInventoryBalances.productId, products.id))
            .where(
              and(
                eq(distributorInventoryBalances.companyId, tenant.companyId),
                eq(distributorInventoryBalances.distributorId, sm.distributorId)
              )
            );
          return distRows.map((r: any) => ({
            ...r,
            warehouseName: `${r.warehouseName} (Distributor Stock)`,
            warehouseType: 'DISTRIBUTOR',
            lotNumber: null,
            mfgDate: null,
            reservedQty: '0.000',
            returnedQty: '0.000',
          }));
        }
        return await tx
          .select({
            balanceId: inventoryBalances.id,
            warehouseId: warehouses.id,
            warehouseName: warehouses.name,
            warehouseType: warehouses.warehouseType,
            branchId: warehouses.branchId,
            productId: products.id,
            sku: products.sku,
            productName: products.name,
            minStockQty: products.minStockQty,
            batchId: stockBatches.id,
            batchNumber: stockBatches.batchNumber,
            lotNumber: stockBatches.lotNumber,
            mfgDate: stockBatches.mfgDate,
            expiryDate: stockBatches.expiryDate,
            availableQty: inventoryBalances.availableQty,
            reservedQty: inventoryBalances.reservedQty,
            damagedQty: inventoryBalances.damagedQty,
            returnedQty: inventoryBalances.returnedQty,
          })
          .from(inventoryBalances)
          .innerJoin(warehouses, eq(inventoryBalances.warehouseId, warehouses.id))
          .innerJoin(products, eq(inventoryBalances.productId, products.id))
          .innerJoin(stockBatches, eq(inventoryBalances.batchId, stockBatches.id))
          .where(and(eq(inventoryBalances.companyId, tenant.companyId), eq(warehouses.branchId, sm.branchId)));
      }

      const conds: any[] = [eq(inventoryBalances.companyId, tenant.companyId)];
      if (isBranchScopedRole(tenant) && tenant.branchId) {
        conds.push(eq(warehouses.branchId, tenant.branchId));
      }
      return await tx
        .select({
          balanceId: inventoryBalances.id,
          warehouseId: warehouses.id,
          warehouseName: warehouses.name,
          warehouseType: warehouses.warehouseType,
          branchId: warehouses.branchId,
          productId: products.id,
          sku: products.sku,
          productName: products.name,
          minStockQty: products.minStockQty,
          batchId: stockBatches.id,
          batchNumber: stockBatches.batchNumber,
          lotNumber: stockBatches.lotNumber,
          mfgDate: stockBatches.mfgDate,
          expiryDate: stockBatches.expiryDate,
          availableQty: inventoryBalances.availableQty,
          reservedQty: inventoryBalances.reservedQty,
          damagedQty: inventoryBalances.damagedQty,
          returnedQty: inventoryBalances.returnedQty,
          weightedAvgCost: inventoryBalances.weightedAvgCost,
        })
        .from(inventoryBalances)
        .innerJoin(warehouses, eq(inventoryBalances.warehouseId, warehouses.id))
        .innerJoin(products, eq(inventoryBalances.productId, products.id))
        .innerJoin(stockBatches, eq(inventoryBalances.batchId, stockBatches.id))
        .where(and(...conds));
    });

    res.json(rows);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load inventory balances.', 500);
  }
});

// Immutable Stock Movement Ledger
router.get('/inventory/ledger', requirePermission('inventory', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    if (!tenant.isSuperAdmin && tenant.roleCode === 'CUSTOMER') {
      return res.status(403).json({ error: 'Forbidden: Customer role cannot access company inventory ledger.' });
    }
    const rows = await withTenantTx(tenant, async (tx) => {
      // DISTRIBUTOR role: strictly own distributor_stock_movements, NEVER company ledger or unitCost
      if (!tenant.isSuperAdmin && tenant.roleCode === 'DISTRIBUTOR') {
        if (!tenant.distributorId) {
          throw new HttpError(403, 'Forbidden: No distributor account linked to your user.');
        }
        const distMoves = await tx
          .select({
            id: distributorStockMovements.id,
            distributorId: distributorStockMovements.distributorId,
            movementType: distributorStockMovements.movementType,
            qtyBaseUnits: distributorStockMovements.qtyDelta,
            balanceAfter: distributorStockMovements.balanceAfter,
            referenceType: distributorStockMovements.referenceType,
            referenceId: distributorStockMovements.referenceId,
            notes: distributorStockMovements.notes,
            createdAt: distributorStockMovements.createdAt,
            warehouseName: distributors.businessName,
            sku: products.sku,
            productName: products.name,
            batchNumber: distributorStockMovements.batchNumber,
          })
          .from(distributorStockMovements)
          .innerJoin(distributors, eq(distributorStockMovements.distributorId, distributors.id))
          .innerJoin(products, eq(distributorStockMovements.productId, products.id))
          .where(
            and(
              eq(distributorStockMovements.companyId, tenant.companyId),
              eq(distributorStockMovements.distributorId, tenant.distributorId)
            )
          )
          .orderBy(desc(distributorStockMovements.createdAt))
          .limit(200);
        return distMoves.map((m: any) => ({
          ...m,
          warehouseName: `${m.warehouseName} (Distributor Stock)`,
        }));
      }

      // SALESMAN role: if assigned to a distributor, strictly own distributor movements without unitCost
      if (!tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN') {
        const sm = await resolveAuthenticatedSalesman(tx, tenant);
        if (sm.distributorId) {
          const distMoves = await tx
            .select({
              id: distributorStockMovements.id,
              distributorId: distributorStockMovements.distributorId,
              movementType: distributorStockMovements.movementType,
              qtyBaseUnits: distributorStockMovements.qtyDelta,
              balanceAfter: distributorStockMovements.balanceAfter,
              referenceType: distributorStockMovements.referenceType,
              referenceId: distributorStockMovements.referenceId,
              notes: distributorStockMovements.notes,
              createdAt: distributorStockMovements.createdAt,
              warehouseName: distributors.businessName,
              sku: products.sku,
              productName: products.name,
              batchNumber: distributorStockMovements.batchNumber,
            })
            .from(distributorStockMovements)
            .innerJoin(distributors, eq(distributorStockMovements.distributorId, distributors.id))
            .innerJoin(products, eq(distributorStockMovements.productId, products.id))
            .where(
              and(
                eq(distributorStockMovements.companyId, tenant.companyId),
                eq(distributorStockMovements.distributorId, sm.distributorId)
              )
            )
            .orderBy(desc(distributorStockMovements.createdAt))
            .limit(200);
          return distMoves.map((m: any) => ({
            ...m,
            warehouseName: `${m.warehouseName} (Distributor Stock)`,
          }));
        }
        return await tx
          .select({
            id: stockMovements.id,
            movementType: stockMovements.movementType,
            qtyBaseUnits: stockMovements.qtyBaseUnits,
            balanceAfter: stockMovements.balanceAfter,
            referenceType: stockMovements.referenceType,
            referenceId: stockMovements.referenceId,
            notes: stockMovements.notes,
            createdAt: stockMovements.createdAt,
            warehouseName: warehouses.name,
            sku: products.sku,
            productName: products.name,
            batchNumber: stockBatches.batchNumber,
          })
          .from(stockMovements)
          .innerJoin(warehouses, eq(stockMovements.warehouseId, warehouses.id))
          .innerJoin(products, eq(stockMovements.productId, products.id))
          .innerJoin(stockBatches, eq(stockMovements.batchId, stockBatches.id))
          .where(and(eq(stockMovements.companyId, tenant.companyId), eq(warehouses.branchId, sm.branchId)))
          .orderBy(desc(stockMovements.createdAt))
          .limit(200);
      }

      const conds: any[] = [eq(stockMovements.companyId, tenant.companyId)];
      if (isBranchScopedRole(tenant) && tenant.branchId) {
        conds.push(eq(warehouses.branchId, tenant.branchId));
      }
      return await tx
        .select({
          id: stockMovements.id,
          movementType: stockMovements.movementType,
          qtyBaseUnits: stockMovements.qtyBaseUnits,
          unitCost: stockMovements.unitCost,
          balanceAfter: stockMovements.balanceAfter,
          referenceType: stockMovements.referenceType,
          referenceId: stockMovements.referenceId,
          notes: stockMovements.notes,
          createdAt: stockMovements.createdAt,
          warehouseName: warehouses.name,
          sku: products.sku,
          productName: products.name,
          batchNumber: stockBatches.batchNumber,
        })
        .from(stockMovements)
        .innerJoin(warehouses, eq(stockMovements.warehouseId, warehouses.id))
        .innerJoin(products, eq(stockMovements.productId, products.id))
        .innerJoin(stockBatches, eq(stockMovements.batchId, stockBatches.id))
        .where(and(...conds))
        .orderBy(desc(stockMovements.createdAt))
        .limit(200);
    });

    res.json(rows);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load stock movement ledger.', 500);
  }
});

// Opening Stock or Positive/Negative Adjustment
router.post('/inventory/adjust', requirePermission('inventory', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    if (!tenant.isSuperAdmin && ['DISTRIBUTOR', 'CUSTOMER', 'SALESMAN'].includes(tenant.roleCode)) {
      return res.status(403).json({ error: 'Forbidden: Your role cannot adjust company warehouse inventory.' });
    }
    const schema = z.object({
      warehouseId: z.string().uuid(),
      productId: z.string().uuid(),
      batchNumber: z.string().min(1),
      expiryDate: z.string().optional().nullable(),
      adjustmentType: z.enum(['OPENING', 'ADJUST_IN', 'ADJUST_OUT', 'MARK_DAMAGED']),
      qtyBaseUnits: z.coerce.number().positive(),
      unitCostBase: z.coerce.number().min(0).default(0),
      notes: z.string().min(2),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const d = parsed.data;
    const result = await withTenantTx(tenant, async (tx) => {
      const wh = await assertCompanyRecord<any>(tx, warehouses, d.warehouseId, tenant.companyId, 'Warehouse');
      assertBranchAccess(tenant, wh.branchId, 'warehouse inventory');
      await assertCompanyRecord(tx, products, d.productId, tenant.companyId, 'Product');

      if (d.adjustmentType === 'OPENING' || d.adjustmentType === 'ADJUST_IN') {
        return await recordStockIn(tx, {
          companyId: tenant.companyId,
          warehouseId: d.warehouseId,
          productId: d.productId,
          batchNumber: d.batchNumber,
          expiryDate: d.expiryDate ?? null,
          qtyBaseUnits: d.qtyBaseUnits,
          unitCostBase: d.unitCostBase,
          movementType: d.adjustmentType === 'OPENING' ? 'OPENING' : 'ADJUSTMENT',
          referenceType: 'STOCK_ADJUSTMENT',
          referenceId: `ADJ-${Date.now()}`,
          notes: d.notes,
          createdBy: tenant.userId,
        });
      } else {
        const [targetBatch] = await tx
          .select()
          .from(stockBatches)
          .where(
            and(
              eq(stockBatches.companyId, tenant.companyId),
              eq(stockBatches.warehouseId, d.warehouseId),
              eq(stockBatches.productId, d.productId),
              eq(stockBatches.batchNumber, d.batchNumber)
            )
          );

        const deducted = await deductStockFEFO(tx, {
          companyId: tenant.companyId,
          warehouseId: d.warehouseId,
          productId: d.productId,
          requiredBaseQty: d.qtyBaseUnits,
          movementType: d.adjustmentType === 'MARK_DAMAGED' ? 'DAMAGE' : 'ADJUSTMENT',
          referenceType: 'STOCK_ADJUSTMENT',
          referenceId: `ADJ-${Date.now()}`,
          notes: d.notes,
          createdBy: tenant.userId,
          specificBatchId: targetBatch?.id,
        });

        if (d.adjustmentType === 'MARK_DAMAGED') {
          for (const alloc of deducted.allocations) {
            await recordStockIn(tx, {
              companyId: tenant.companyId,
              warehouseId: d.warehouseId,
              productId: d.productId,
              batchNumber: alloc.batchNumber,
              lotNumber: alloc.lotNumber,
              mfgDate: alloc.mfgDate,
              expiryDate: alloc.expiryDate,
              qtyBaseUnits: alloc.qtyDeducted,
              unitCostBase: alloc.costPrice,
              movementType: 'ADJUSTMENT',
              bucket: 'DAMAGED',
              referenceType: 'DAMAGE_QUARANTINE',
              referenceId: `DMG-${Date.now()}`,
              notes: d.notes,
              createdBy: tenant.userId,
            });
          }
        }
        return deducted;
      }
    });

    await writeAuditLog({
      tenant,
      entityType: 'INVENTORY_ADJUSTMENT',
      entityId: d.productId,
      action: d.adjustmentType,
      newValues: d,
    });

    res.status(201).json(result);
  } catch (error) {
    sendRouteError(res, error, 'Stock adjustment failed.');
  }
});

// Atomic Warehouse Transfer (Source Out -> Destination In)
router.get('/inventory/transfers', requirePermission('inventory', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    if (!tenant.isSuperAdmin && (tenant.roleCode === 'DISTRIBUTOR' || tenant.roleCode === 'CUSTOMER')) {
      return res.status(403).json({ error: 'Forbidden: External distributor/customer roles cannot view internal company warehouse transfers.' });
    }
    const rows = await withTenantTx(tenant, async (tx) => {
      if (!tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN') {
        const sm = await resolveAuthenticatedSalesman(tx, tenant);
        if (sm.distributorId) {
          throw new HttpError(403, 'Forbidden: Distributor salesman cannot view internal company warehouse transfers.');
        }
      }
      const allTransfers = await tx
        .select()
        .from(warehouseTransfers)
        .where(eq(warehouseTransfers.companyId, tenant.companyId))
        .orderBy(desc(warehouseTransfers.createdAt));

      if (!isBranchScopedRole(tenant) || !tenant.branchId) return allTransfers;

      const branchWhs = await tx
        .select({ id: warehouses.id })
        .from(warehouses)
        .where(and(eq(warehouses.companyId, tenant.companyId), eq(warehouses.branchId, tenant.branchId)));
      const whIds = new Set(branchWhs.map((w: any) => w.id));
      return allTransfers.filter((t: any) => whIds.has(t.sourceWarehouseId) || whIds.has(t.destWarehouseId));
    });
    res.json(rows);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load warehouse transfers.', 500);
  }
});

router.post('/inventory/transfers', requirePermission('inventory', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    if (!tenant.isSuperAdmin && ['DISTRIBUTOR', 'CUSTOMER', 'SALESMAN'].includes(tenant.roleCode)) {
      return res.status(403).json({ error: 'Forbidden: Your role cannot perform internal company warehouse transfers.' });
    }
    const schema = z.object({
      sourceWarehouseId: z.string().uuid(),
      destWarehouseId: z.string().uuid(),
      productId: z.string().uuid(),
      qtyBaseUnits: z.coerce.number().positive(),
      notes: z.string().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    if (d.sourceWarehouseId === d.destWarehouseId) {
      return res.status(400).json({ error: 'Source and destination warehouses must be different.' });
    }

    const transfer = await withTenantTx(tenant, async (tx) => {
      const srcWh = await assertCompanyRecord<any>(tx, warehouses, d.sourceWarehouseId, tenant.companyId, 'Source warehouse');
      assertBranchAccess(tenant, srcWh.branchId, 'source warehouse');
      await assertCompanyRecord(tx, warehouses, d.destWarehouseId, tenant.companyId, 'Destination warehouse');
      await assertCompanyRecord(tx, products, d.productId, tenant.companyId, 'Product');

      const transferNumber = `TRF-${Date.now().toString().slice(-6)}`;
      const [tr] = await tx
        .insert(warehouseTransfers)
        .values({
          companyId: tenant.companyId,
          transferNumber,
          sourceWarehouseId: d.sourceWarehouseId,
          destWarehouseId: d.destWarehouseId,
          status: 'RECEIVED',
          notes: d.notes ?? null,
          receivedAt: new Date(),
          createdBy: tenant.userId,
        })
        .returning();

      const outResult = await deductStockFEFO(tx, {
        companyId: tenant.companyId,
        warehouseId: d.sourceWarehouseId,
        productId: d.productId,
        requiredBaseQty: d.qtyBaseUnits,
        movementType: 'TRANSFER_OUT',
        referenceType: 'WAREHOUSE_TRANSFER',
        referenceId: tr.id,
        notes: `Transferred to warehouse ${d.destWarehouseId}`,
        createdBy: tenant.userId,
      });

      for (const alloc of outResult.allocations) {
        await tx.insert(warehouseTransferItems).values({
          transferId: tr.id,
          productId: d.productId,
          batchId: alloc.batchId,
          qtyBaseUnits: alloc.qtyDeducted.toFixed(3),
        });

        await recordStockIn(tx, {
          companyId: tenant.companyId,
          warehouseId: d.destWarehouseId,
          productId: d.productId,
          batchNumber: alloc.batchNumber,
          lotNumber: alloc.lotNumber,
          mfgDate: alloc.mfgDate,
          expiryDate: alloc.expiryDate,
          qtyBaseUnits: alloc.qtyDeducted,
          unitCostBase: alloc.costPrice,
          movementType: 'TRANSFER_IN',
          referenceType: 'WAREHOUSE_TRANSFER',
          referenceId: tr.id,
          notes: `Received from transfer ${transferNumber}`,
          createdBy: tenant.userId,
        });
      }

      return tr;
    });

    await writeAuditLog({
      tenant,
      entityType: 'WAREHOUSE_TRANSFER',
      entityId: transfer.id,
      action: 'EXECUTE_TRANSFER',
      newValues: d,
    });

    res.status(201).json(transfer);
  } catch (error) {
    sendRouteError(res, error, 'Warehouse transfer failed.');
  }
});

export default router;
