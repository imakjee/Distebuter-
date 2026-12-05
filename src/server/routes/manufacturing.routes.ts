import { Router } from 'express';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  batchTraceabilityLogs,
  bomItems,
  boms,
  branches,
  companies,
  inventoryBalances,
  manufacturingOrderMaterials,
  manufacturingOrders,
  materialIssueItems,
  materialIssues,
  materialRequisitionItems,
  materialRequisitions,
  productUnits,
  productionCompletions,
  productionPlans,
  productionWastageLogs,
  products,
  purchaseItems,
  purchases,
  qualityInspections,
  repackingOrders,
  stockBatches,
  suppliers,
  unitConversions,
  warehouses,
} from '../../db/schema.ts';
import { AuthRequest, requirePermission, writeAuditLog } from '../../middleware/auth.ts';
import { round2, round4 } from '../../lib/pk-validators.ts';
import { convertToBaseUnits } from '../services/inventory.service.ts';
import {
  approveAndPostFgReceipt,
  assertCompanyManufacturingEnabled,
  executeRepackingOrder,
  issueMaterialsToMo,
  recordProductionCompletion,
  recordProductionWastage,
  recordQualityInspection,
  returnUnusedMaterialsFromMo,
  round3,
  todayIsoPKT,
} from '../services/manufacturing.service.ts';
import {
  assertBranchAccess,
  assertCompanyRecord,
  HttpError,
  isBranchScopedRole,
  resolveEffectiveBranchId,
  sendRouteError,
  withTenantTx,
} from '../services/tenant-guard.ts';

const router = Router();

// 1. Company-level Manufacturing & Repacking Configuration
router.get('/manufacturing/config', requirePermission('manufacturing', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const data = await withTenantTx(tenant, async (tx) => {
      const [comp] = await tx.select().from(companies).where(eq(companies.id, tenant.companyId)).limit(1);
      if (!comp) throw new HttpError(404, 'Company not found.');
      return {
        companyId: comp.id,
        companyName: comp.name,
        enabled: Boolean(comp.enableManufacturing),
        settings: comp.manufacturingSettings ?? {
          enableRepacking: true,
          enableQualityInspection: true,
          requireQcBeforeFgReceipt: false,
          autoPostAccounting: true,
          defaultOverheadPct: 0,
        },
      };
    });
    res.json(data);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load manufacturing configuration.');
  }
});

router.patch('/manufacturing/config', requirePermission('manufacturing', 'edit'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      enableManufacturing: z.boolean().optional(),
      settings: z
        .object({
          enableRepacking: z.boolean().optional(),
          enableQualityInspection: z.boolean().optional(),
          requireQcBeforeFgReceipt: z.boolean().optional(),
          autoPostAccounting: z.boolean().optional(),
          defaultOverheadPct: z.coerce.number().min(0).max(500).optional(),
        })
        .optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    if (parsed.data.enableManufacturing !== undefined) {
      const canToggleCompanyModule =
        tenant.isSuperAdmin ||
        tenant.roleCode === 'COMPANY_ADMIN' ||
        tenant.roleCode === 'GROUP_ADMIN' ||
        tenant.permissions.has('companies:edit');
      if (!canToggleCompanyModule) {
        return res.status(403).json({
          error: 'Forbidden: Only Company Admin or Super Admin can enable/disable the Manufacturing module.',
        });
      }
    }

    const updated = await withTenantTx(tenant, async (tx) => {
      const [comp] = await tx.select().from(companies).where(eq(companies.id, tenant.companyId)).limit(1);
      if (!comp) throw new HttpError(404, 'Company not found.');

      const mergedSettings = {
        enableRepacking: true,
        enableQualityInspection: true,
        requireQcBeforeFgReceipt: false,
        autoPostAccounting: true,
        defaultOverheadPct: 0,
        ...((comp.manufacturingSettings as any) ?? {}),
        ...(parsed.data.settings ?? {}),
      };

      const [saved] = await tx
        .update(companies)
        .set({
          enableManufacturing:
            parsed.data.enableManufacturing !== undefined
              ? parsed.data.enableManufacturing
              : comp.enableManufacturing,
          manufacturingSettings: mergedSettings,
          updatedAt: new Date(),
        })
        .where(eq(companies.id, tenant.companyId))
        .returning();
      return saved;
    });

    await writeAuditLog({
      tenant,
      entityType: 'COMPANY_MANUFACTURING_CONFIG',
      entityId: tenant.companyId,
      action: 'UPDATE',
      newValues: {
        enableManufacturing: updated.enableManufacturing,
        manufacturingSettings: updated.manufacturingSettings,
      },
    });

    res.json({
      companyId: updated.id,
      companyName: updated.name,
      enabled: Boolean(updated.enableManufacturing),
      settings: updated.manufacturingSettings ?? {},
    });
  } catch (error) {
    sendRouteError(res, error, 'Failed to update manufacturing configuration.');
  }
});

// 2. Comprehensive Overview (Sequential tenant tx queries)
router.get('/manufacturing/overview', requirePermission('manufacturing', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const payload = await withTenantTx(tenant, async (tx) => {
      const [comp] = await tx.select().from(companies).where(eq(companies.id, tenant.companyId)).limit(1);
      if (!comp) throw new HttpError(404, 'Company not found.');

      const settings = (comp.manufacturingSettings as any) ?? {
        enableRepacking: true,
        enableQualityInspection: true,
        requireQcBeforeFgReceipt: false,
        autoPostAccounting: true,
        defaultOverheadPct: 0,
      };

      if (!comp.enableManufacturing) {
        return {
          enabled: false,
          companyName: comp.name,
          settings,
          branches: [],
          warehouses: [],
          suppliers: [],
          units: [],
          conversions: [],
          products: [],
          rawMaterials: [],
          finishedProducts: [],
          boms: [],
          bomItems: [],
          productionPlans: [],
          mrpRequirements: [],
          manufacturingOrders: [],
          moMaterials: [],
          materialRequisitions: [],
          materialRequisitionItems: [],
          materialIssues: [],
          materialIssueItems: [],
          productionCompletions: [],
          wastageLogs: [],
          qualityInspections: [],
          repackingOrders: [],
          batchTraceability: [],
          stockBatches: [],
          analytics: {
            activeMos: 0,
            completedMos: 0,
            totalFgProduced: 0,
            totalProductionCost: 0,
            totalWastageCost: 0,
            wastageRatePct: 0,
            qcPassRate: 100,
            completedRepacks: 0,
            openWipValue: 0,
            shortageCount: 0,
          },
        };
      }

      const cid = tenant.companyId;
      const allBranches = await tx.select().from(branches).where(eq(branches.companyId, cid));
      const allWarehouses = await tx.select().from(warehouses).where(eq(warehouses.companyId, cid));
      const scopedWarehouses = isBranchScopedRole(tenant)
        ? allWarehouses.filter((w: any) => w.branchId === tenant.branchId)
        : allWarehouses;

      const allSuppliers = await tx.select().from(suppliers).where(eq(suppliers.companyId, cid));
      const allUnits = await tx.select().from(productUnits).where(eq(productUnits.companyId, cid));
      const allConversions = await tx.select().from(unitConversions).where(eq(unitConversions.companyId, cid));
      const allProducts = await tx
        .select()
        .from(products)
        .where(eq(products.companyId, cid))
        .orderBy(desc(products.createdAt));

      const balRows = await tx
        .select({
          balanceId: inventoryBalances.id,
          warehouseId: inventoryBalances.warehouseId,
          productId: inventoryBalances.productId,
          batchId: inventoryBalances.batchId,
          availableQty: inventoryBalances.availableQty,
          damagedQty: inventoryBalances.damagedQty,
          weightedAvgCost: inventoryBalances.weightedAvgCost,
          batchNumber: stockBatches.batchNumber,
          lotNumber: stockBatches.lotNumber,
          mfgDate: stockBatches.mfgDate,
          expiryDate: stockBatches.expiryDate,
          unitCost: stockBatches.unitCost,
        })
        .from(inventoryBalances)
        .innerJoin(stockBatches, eq(inventoryBalances.batchId, stockBatches.id))
        .where(eq(inventoryBalances.companyId, cid));

      const today = todayIsoPKT();
      const stockByProduct = new Map<string, number>();
      const avgCostByProduct = new Map<string, { totalVal: number; totalQty: number }>();
      for (const b of balRows) {
        const q = Number(b.availableQty ?? 0);
        const notExpired = !b.expiryDate || b.expiryDate >= today;
        if (q > 0 && notExpired) {
          stockByProduct.set(b.productId, round3((stockByProduct.get(b.productId) ?? 0) + q));
          const acc = avgCostByProduct.get(b.productId) ?? { totalVal: 0, totalQty: 0 };
          acc.totalVal += q * Number(b.weightedAvgCost ?? 0);
          acc.totalQty += q;
          avgCostByProduct.set(b.productId, acc);
        }
      }

      const enrichedProducts = allProducts.map((p: any) => {
        const acc = avgCostByProduct.get(p.id);
        return {
          ...p,
          availableBaseStock: stockByProduct.get(p.id) ?? 0,
          avgBaseCost:
            acc && acc.totalQty > 0
              ? round4(acc.totalVal / acc.totalQty)
              : Number(p.purchasePrice || 0),
        };
      });

      const allBoms = await tx.select().from(boms).where(eq(boms.companyId, cid)).orderBy(desc(boms.createdAt));
      const allBomItems = await tx.select().from(bomItems).where(eq(bomItems.companyId, cid));

      const allPlans = await tx
        .select()
        .from(productionPlans)
        .where(eq(productionPlans.companyId, cid))
        .orderBy(desc(productionPlans.createdAt));

      const allMos = await tx
        .select()
        .from(manufacturingOrders)
        .where(eq(manufacturingOrders.companyId, cid))
        .orderBy(desc(manufacturingOrders.createdAt));

      const scopedMos = isBranchScopedRole(tenant)
        ? allMos.filter((m: any) => m.branchId === tenant.branchId)
        : allMos;

      const allMoMaterials = await tx
        .select()
        .from(manufacturingOrderMaterials)
        .where(eq(manufacturingOrderMaterials.companyId, cid));

      const allReqs = await tx
        .select()
        .from(materialRequisitions)
        .where(eq(materialRequisitions.companyId, cid))
        .orderBy(desc(materialRequisitions.createdAt));

      const allReqItems = await tx
        .select()
        .from(materialRequisitionItems)
        .where(eq(materialRequisitionItems.companyId, cid));

      const allIssues = await tx
        .select()
        .from(materialIssues)
        .where(eq(materialIssues.companyId, cid))
        .orderBy(desc(materialIssues.createdAt));

      const allIssueItems = await tx.select().from(materialIssueItems).where(eq(materialIssueItems.companyId, cid));

      const allCompletions = await tx
        .select()
        .from(productionCompletions)
        .where(eq(productionCompletions.companyId, cid))
        .orderBy(desc(productionCompletions.createdAt));

      const allWastage = await tx
        .select()
        .from(productionWastageLogs)
        .where(eq(productionWastageLogs.companyId, cid))
        .orderBy(desc(productionWastageLogs.createdAt));

      const allQc = await tx
        .select()
        .from(qualityInspections)
        .where(eq(qualityInspections.companyId, cid))
        .orderBy(desc(qualityInspections.createdAt));

      const allRepacks = await tx
        .select()
        .from(repackingOrders)
        .where(eq(repackingOrders.companyId, cid))
        .orderBy(desc(repackingOrders.createdAt));

      const scopedRepacks = isBranchScopedRole(tenant)
        ? allRepacks.filter((r: any) => r.branchId === tenant.branchId)
        : allRepacks;

      const allTraceability = await tx
        .select()
        .from(batchTraceabilityLogs)
        .where(eq(batchTraceabilityLogs.companyId, cid))
        .orderBy(desc(batchTraceabilityLogs.createdAt))
        .limit(200);

      // MRP Calculation from Open MOs (PLANNED | RELEASED | MATERIAL_ISSUED | IN_PROGRESS)
      const openMoIds = new Set(
        scopedMos
          .filter((m: any) => ['PLANNED', 'RELEASED', 'MATERIAL_ISSUED', 'IN_PROGRESS'].includes(m.status))
          .map((m: any) => m.id)
      );
      const mrpMap = new Map<
        string,
        {
          productId: string;
          requiredBaseQty: number;
          issuedBaseQty: number;
          remainingNeedBaseQty: number;
        }
      >();
      for (const mm of allMoMaterials) {
        if (!openMoIds.has(mm.moId)) continue;
        const planned = Number(mm.plannedWithWastageBaseQty ?? mm.plannedBaseQty ?? 0);
        const issued = Number(mm.issuedBaseQty ?? 0);
        const remaining = Math.max(0, round3(planned - issued));
        const cur = mrpMap.get(mm.componentProductId) ?? {
          productId: mm.componentProductId,
          requiredBaseQty: 0,
          issuedBaseQty: 0,
          remainingNeedBaseQty: 0,
        };
        cur.requiredBaseQty = round3(cur.requiredBaseQty + planned);
        cur.issuedBaseQty = round3(cur.issuedBaseQty + issued);
        cur.remainingNeedBaseQty = round3(cur.remainingNeedBaseQty + remaining);
        mrpMap.set(mm.componentProductId, cur);
      }

      const prodLookup = new Map<string, any>(enrichedProducts.map((p: any) => [p.id, p]));
      const mrpRequirements = Array.from(mrpMap.values()).map((r) => {
        const prod = prodLookup.get(r.productId);
        const avail = Number(prod?.availableBaseStock ?? 0);
        const shortfall = Math.max(0, round3(r.remainingNeedBaseQty - avail));
        return {
          productId: r.productId,
          sku: prod?.sku ?? '—',
          name: prod?.name ?? 'Unknown',
          productRole: prod?.productRole ?? 'RAW_MATERIAL',
          baseUnitId: prod?.baseUnitId ?? null,
          requiredBaseQty: r.requiredBaseQty,
          issuedBaseQty: r.issuedBaseQty,
          remainingNeedBaseQty: r.remainingNeedBaseQty,
          availableBaseQty: avail,
          shortfallBaseQty: shortfall,
          estimatedPurchaseCost: round2(shortfall * Number(prod?.purchasePrice ?? 0)),
        };
      });

      const activeMos = scopedMos.filter((m: any) =>
        ['PLANNED', 'RELEASED', 'MATERIAL_ISSUED', 'IN_PROGRESS', 'QC_PENDING'].includes(m.status)
      ).length;
      const completedMosList = scopedMos.filter((m: any) => ['COMPLETED', 'CLOSED'].includes(m.status));
      const totalFgProduced = round3(scopedMos.reduce((s: number, m: any) => s + Number(m.completedBaseQty ?? 0), 0));
      const totalProductionCost = round2(
        scopedMos.reduce((s: number, m: any) => s + Number(m.totalProductionCost ?? 0), 0)
      );
      const totalWastageCost = round2(allWastage.reduce((s: number, w: any) => s + Number(w.totalCost ?? 0), 0));
      const totalIssuedCost = round2(
        scopedMos.reduce((s: number, m: any) => s + Number(m.actualMaterialCost ?? 0), 0)
      );
      const totalAbsorbedMatCost = round2(
        allCompletions
          .filter((c: any) => c.fgReceiptPosted)
          .reduce((s: number, c: any) => s + Number(c.materialCost ?? 0) + Number(c.wastageCost ?? 0), 0)
      );
      const openWipValue = Math.max(0, round2(totalIssuedCost - totalAbsorbedMatCost - totalWastageCost));

      const qcDone = allQc.filter((q: any) => q.result !== 'PENDING');
      const qcPassed = qcDone.filter((q: any) => ['PASSED', 'CONDITIONAL_PASS'].includes(q.result)).length;
      const qcPassRate = qcDone.length > 0 ? round2((qcPassed / qcDone.length) * 100) : 100;

      const totalWastageUnits = round3(allWastage.reduce((s: number, w: any) => s + Number(w.qtyBaseUnits ?? 0), 0));
      const wastageRatePct =
        totalFgProduced + totalWastageUnits > 0
          ? round2((totalWastageUnits / (totalFgProduced + totalWastageUnits)) * 100)
          : 0;

      return {
        enabled: true,
        companyName: comp.name,
        settings,
        branches: allBranches,
        warehouses: scopedWarehouses,
        suppliers: allSuppliers,
        units: allUnits,
        conversions: allConversions,
        products: enrichedProducts,
        rawMaterials: enrichedProducts.filter((p: any) =>
          ['RAW_MATERIAL', 'PACKAGING_MATERIAL', 'SEMI_FINISHED', 'CONSUMABLE'].includes(p.productRole)
        ),
        finishedProducts: enrichedProducts.filter((p: any) =>
          ['FINISHED_GOOD', 'SEMI_FINISHED'].includes(p.productRole)
        ),
        boms: allBoms,
        bomItems: allBomItems,
        productionPlans: allPlans,
        mrpRequirements,
        manufacturingOrders: scopedMos,
        moMaterials: allMoMaterials,
        materialRequisitions: allReqs,
        materialRequisitionItems: allReqItems,
        materialIssues: allIssues,
        materialIssueItems: allIssueItems,
        productionCompletions: allCompletions,
        wastageLogs: allWastage,
        qualityInspections: allQc,
        repackingOrders: scopedRepacks,
        batchTraceability: allTraceability,
        stockBatches: balRows,
        analytics: {
          activeMos,
          completedMos: completedMosList.length,
          totalFgProduced,
          totalProductionCost,
          totalWastageCost,
          wastageRatePct,
          qcPassRate,
          completedRepacks: scopedRepacks.filter((r: any) => r.status === 'COMPLETED').length,
          openWipValue,
          shortageCount: mrpRequirements.filter((m) => m.shortfallBaseQty > 0).length,
        },
      };
    });
    res.json(payload);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load manufacturing overview.');
  }
});

// 3. Raw Material & Packaging Creation / Product Role Update
router.post('/manufacturing/raw-materials', requirePermission('manufacturing', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      sku: z.string().min(2),
      name: z.string().min(2),
      productRole: z.enum(['RAW_MATERIAL', 'PACKAGING_MATERIAL', 'SEMI_FINISHED', 'CONSUMABLE', 'FINISHED_GOOD']),
      baseUnitId: z.string().uuid(),
      purchasePrice: z.coerce.number().min(0),
      minStockQty: z.coerce.number().min(0).default(50),
      maxStockQty: z.coerce.number().min(0).default(5000),
      gstRate: z.coerce.number().min(0).max(100).default(18),
      conversionUnitId: z.string().uuid().optional().nullable(),
      conversionFactor: z.coerce.number().positive().optional().nullable(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const d = parsed.data;
    const created = await withTenantTx(tenant, async (tx) => {
      await assertCompanyManufacturingEnabled(tx, tenant.companyId);
      await assertCompanyRecord(tx, productUnits, d.baseUnitId, tenant.companyId, 'Base unit');
      if (d.conversionUnitId) {
        await assertCompanyRecord(tx, productUnits, d.conversionUnitId, tenant.companyId, 'Conversion unit');
      }

      const [prod] = await tx
        .insert(products)
        .values({
          companyId: tenant.companyId,
          sku: d.sku.trim(),
          name: d.name.trim(),
          productRole: d.productRole,
          baseUnitId: d.baseUnitId,
          purchasePrice: d.purchasePrice.toFixed(4),
          tradePrice: d.purchasePrice.toFixed(4),
          distributorPrice: d.purchasePrice.toFixed(4),
          wholesalePrice: d.purchasePrice.toFixed(4),
          retailPrice: d.purchasePrice.toFixed(4),
          mrp: d.purchasePrice.toFixed(4),
          minSellingPrice: d.purchasePrice.toFixed(4),
          gstRate: d.gstRate.toFixed(2),
          minStockQty: d.minStockQty.toFixed(3),
          maxStockQty: d.maxStockQty.toFixed(3),
          createdBy: tenant.userId,
        })
        .returning();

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
      entityType: 'RAW_MATERIAL_PRODUCT',
      entityId: created.id,
      action: 'CREATE',
      newValues: created,
    });
    res.status(201).json(created);
  } catch (error) {
    sendRouteError(res, error, 'Failed to create raw material.');
  }
});

router.patch(
  '/manufacturing/products/:id/role',
  requirePermission('manufacturing', 'edit'),
  async (req: AuthRequest, res) => {
    try {
      const tenant = req.tenant!;
      const schema = z.object({
        productRole: z.enum(['FINISHED_GOOD', 'RAW_MATERIAL', 'SEMI_FINISHED', 'PACKAGING_MATERIAL', 'CONSUMABLE']),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

      const updated = await withTenantTx(tenant, async (tx) => {
        await assertCompanyManufacturingEnabled(tx, tenant.companyId);
        await assertCompanyRecord(tx, products, req.params.id, tenant.companyId, 'Product');
        const [row] = await tx
          .update(products)
          .set({ productRole: parsed.data.productRole, updatedAt: new Date() })
          .where(and(eq(products.id, req.params.id), eq(products.companyId, tenant.companyId)))
          .returning();
        return row;
      });
      res.json(updated);
    } catch (error) {
      sendRouteError(res, error, 'Failed to update product role.');
    }
  }
);

// 4. Purchase Requisition from MRP Shortages (Integration with Purchase Module)
router.post(
  '/manufacturing/raw-materials/purchase-requisition',
  requirePermission('manufacturing', 'create'),
  async (req: AuthRequest, res) => {
    try {
      const tenant = req.tenant!;
      const schema = z.object({
        branchId: z.string().uuid().optional().nullable(),
        warehouseId: z.string().uuid(),
        supplierId: z.string().uuid(),
        expectedDate: z.string().optional(),
        notes: z.string().optional(),
        items: z
          .array(
            z.object({
              productId: z.string().uuid(),
              unitId: z.string().uuid(),
              qty: z.coerce.number().positive(),
              unitPrice: z.coerce.number().min(0).optional(),
            })
          )
          .min(1),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

      const d = parsed.data;
      const created = await withTenantTx(tenant, async (tx) => {
        await assertCompanyManufacturingEnabled(tx, tenant.companyId);
        const effBranch = await resolveEffectiveBranchId(tx, tenant, d.branchId);
        await assertCompanyRecord(tx, warehouses, d.warehouseId, tenant.companyId, 'Warehouse', isBranchScopedRole(tenant) ? tenant.branchId : undefined);
        await assertCompanyRecord(tx, suppliers, d.supplierId, tenant.companyId, 'Supplier');

        let subtotal = 0;
        let taxTotal = 0;
        const preparedLines: any[] = [];

        for (const item of d.items) {
          const prod = await assertCompanyRecord(tx, products, item.productId, tenant.companyId, 'Material');
          await assertCompanyRecord(tx, productUnits, item.unitId, tenant.companyId, 'Unit');
          const baseQty = await convertToBaseUnits(tx, tenant.companyId, item.productId, item.unitId, item.qty);
          const price = item.unitPrice !== undefined ? item.unitPrice : Number(prod.purchasePrice ?? 0);
          const lineSub = round2(item.qty * price);
          const gstPct = Number(prod.gstRate ?? 0);
          const taxAmt = round2((lineSub * gstPct) / 100);
          const lineTotal = round2(lineSub + taxAmt);
          subtotal = round2(subtotal + lineSub);
          taxTotal = round2(taxTotal + taxAmt);
          preparedLines.push({
            productId: item.productId,
            unitId: item.unitId,
            orderedQty: item.qty.toFixed(3),
            baseQty: baseQty.toFixed(3),
            unitPrice: round4(price).toFixed(4),
            taxAmount: taxAmt.toFixed(2),
            lineTotal: lineTotal.toFixed(2),
          });
        }

        const poNumber = `PO-MRP-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`;
        const [po] = await tx
          .insert(purchases)
          .values({
            companyId: tenant.companyId,
            branchId: effBranch,
            warehouseId: d.warehouseId,
            supplierId: d.supplierId,
            poNumber,
            orderDate: todayIsoPKT(),
            expectedDate: d.expectedDate || todayIsoPKT(),
            status: 'REQUISITION',
            subtotal: subtotal.toFixed(2),
            taxTotal: taxTotal.toFixed(2),
            netTotal: round2(subtotal + taxTotal).toFixed(2),
            notes: d.notes || 'Generated from Manufacturing MRP Material Shortage',
            createdBy: tenant.userId,
          })
          .returning();

        await tx.insert(purchaseItems).values(
          preparedLines.map((pl) => ({
            purchaseId: po.id,
            ...pl,
          }))
        );
        return po;
      });

      await writeAuditLog({
        tenant,
        entityType: 'PURCHASE_REQUISITION_FROM_MRP',
        entityId: created.id,
        action: 'CREATE',
        newValues: created,
      });
      res.status(201).json(created);
    } catch (error) {
      sendRouteError(res, error, 'Failed to create MRP purchase requisition.');
    }
  }
);

// 5. Bills of Materials (BOM)
router.post('/manufacturing/boms', requirePermission('manufacturing', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      bomCode: z.string().min(2),
      name: z.string().min(2),
      version: z.string().default('1.0'),
      bomType: z.enum(['PRODUCTION', 'REPACKING']).default('PRODUCTION'),
      productId: z.string().uuid(),
      outputUnitId: z.string().uuid(),
      outputQty: z.coerce.number().positive(),
      standardLaborCost: z.coerce.number().min(0).default(0),
      standardOverheadCost: z.coerce.number().min(0).default(0),
      standardMachineryCost: z.coerce.number().min(0).default(0),
      standardScrapPct: z.coerce.number().min(0).max(100).default(0),
      shelfLifeDays: z.coerce.number().int().positive().optional().nullable(),
      isDefault: z.boolean().default(true),
      notes: z.string().optional(),
      items: z
        .array(
          z.object({
            componentProductId: z.string().uuid(),
            unitId: z.string().uuid(),
            qtyPerBatch: z.coerce.number().positive(),
            wastagePct: z.coerce.number().min(0).max(100).default(0),
            isCritical: z.boolean().default(true),
            notes: z.string().optional(),
          })
        )
        .min(1),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const d = parsed.data;
    const created = await withTenantTx(tenant, async (tx) => {
      await assertCompanyManufacturingEnabled(tx, tenant.companyId);
      await assertCompanyRecord(tx, products, d.productId, tenant.companyId, 'Finished Product');
      await assertCompanyRecord(tx, productUnits, d.outputUnitId, tenant.companyId, 'Output Unit');

      const outputBaseQty = await convertToBaseUnits(tx, tenant.companyId, d.productId, d.outputUnitId, d.outputQty);

      const preparedItems: any[] = [];
      for (const item of d.items) {
        if (d.bomType === 'PRODUCTION' && item.componentProductId === d.productId) {
          throw new HttpError(400, 'BOM cannot reference the finished product as its own raw material component.');
        }
        await assertCompanyRecord(tx, products, item.componentProductId, tenant.companyId, 'Component Product');
        await assertCompanyRecord(tx, productUnits, item.unitId, tenant.companyId, 'Component Unit');
        const baseQtyPerBatch = await convertToBaseUnits(
          tx,
          tenant.companyId,
          item.componentProductId,
          item.unitId,
          item.qtyPerBatch
        );
        preparedItems.push({
          companyId: tenant.companyId,
          componentProductId: item.componentProductId,
          unitId: item.unitId,
          qtyPerBatch: item.qtyPerBatch.toFixed(4),
          baseQtyPerBatch: baseQtyPerBatch.toFixed(4),
          wastagePct: item.wastagePct.toFixed(2),
          isCritical: item.isCritical,
          notes: item.notes ?? null,
        });
      }

      if (d.isDefault) {
        await tx
          .update(boms)
          .set({ isDefault: false, updatedAt: new Date() })
          .where(and(eq(boms.companyId, tenant.companyId), eq(boms.productId, d.productId)));
      }

      const [bom] = await tx
        .insert(boms)
        .values({
          companyId: tenant.companyId,
          productId: d.productId,
          bomCode: d.bomCode.trim(),
          name: d.name.trim(),
          version: d.version,
          bomType: d.bomType,
          outputUnitId: d.outputUnitId,
          outputQty: d.outputQty.toFixed(3),
          outputBaseQty: outputBaseQty.toFixed(3),
          standardLaborCost: d.standardLaborCost.toFixed(2),
          standardOverheadCost: d.standardOverheadCost.toFixed(2),
          standardMachineryCost: d.standardMachineryCost.toFixed(2),
          standardScrapPct: d.standardScrapPct.toFixed(2),
          shelfLifeDays: d.shelfLifeDays ?? null,
          isDefault: d.isDefault,
          status: 'ACTIVE',
          notes: d.notes ?? null,
          createdBy: tenant.userId,
        })
        .returning();

      await tx.insert(bomItems).values(preparedItems.map((pi) => ({ bomId: bom.id, ...pi })));
      return bom;
    });

    await writeAuditLog({
      tenant,
      entityType: 'BOM',
      entityId: created.id,
      action: 'CREATE',
      newValues: created,
    });
    res.status(201).json(created);
  } catch (error) {
    sendRouteError(res, error, 'Failed to create BOM.');
  }
});

router.patch('/manufacturing/boms/:id/status', requirePermission('manufacturing', 'edit'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({ status: z.enum(['DRAFT', 'ACTIVE', 'ARCHIVED']) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const updated = await withTenantTx(tenant, async (tx) => {
      await assertCompanyManufacturingEnabled(tx, tenant.companyId);
      await assertCompanyRecord(tx, boms, req.params.id, tenant.companyId, 'BOM');
      const [row] = await tx
        .update(boms)
        .set({ status: parsed.data.status, updatedAt: new Date() })
        .where(and(eq(boms.id, req.params.id), eq(boms.companyId, tenant.companyId)))
        .returning();
      return row;
    });
    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Failed to update BOM status.');
  }
});

// 6. Production Planning
router.post('/manufacturing/plans', requirePermission('manufacturing', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      branchId: z.string().uuid().optional().nullable(),
      warehouseId: z.string().uuid(),
      title: z.string().min(2),
      planPeriod: z.string().min(4),
      startDate: z.string().min(8),
      endDate: z.string().min(8),
      notes: z.string().optional(),
      items: z
        .array(
          z.object({
            productId: z.string().uuid(),
            bomId: z.string().uuid().optional().nullable(),
            unitId: z.string().uuid(),
            plannedQty: z.coerce.number().positive(),
          })
        )
        .min(1),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const d = parsed.data;
    if (d.endDate < d.startDate) {
      return res.status(400).json({ error: 'Plan end date cannot be earlier than start date.' });
    }

    const created = await withTenantTx(tenant, async (tx) => {
      await assertCompanyManufacturingEnabled(tx, tenant.companyId);
      const effBranch = await resolveEffectiveBranchId(tx, tenant, d.branchId);
      await assertCompanyRecord(tx, warehouses, d.warehouseId, tenant.companyId, 'Warehouse', isBranchScopedRole(tenant) ? tenant.branchId : undefined);

      const plannedItems: any[] = [];
      for (const item of d.items) {
        await assertCompanyRecord(tx, products, item.productId, tenant.companyId, 'Product');
        await assertCompanyRecord(tx, productUnits, item.unitId, tenant.companyId, 'Unit');
        if (item.bomId) {
          await assertCompanyRecord(tx, boms, item.bomId, tenant.companyId, 'BOM');
        }
        const plannedBaseQty = await convertToBaseUnits(tx, tenant.companyId, item.productId, item.unitId, item.plannedQty);
        plannedItems.push({
          productId: item.productId,
          bomId: item.bomId ?? null,
          unitId: item.unitId,
          plannedQty: item.plannedQty,
          plannedBaseQty,
        });
      }

      const planNumber = `PLN-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`;
      const [plan] = await tx
        .insert(productionPlans)
        .values({
          companyId: tenant.companyId,
          branchId: effBranch,
          warehouseId: d.warehouseId,
          planNumber,
          title: d.title.trim(),
          planPeriod: d.planPeriod,
          startDate: d.startDate,
          endDate: d.endDate,
          status: 'DRAFT',
          plannedItemsJson: plannedItems,
          notes: d.notes ?? null,
          createdBy: tenant.userId,
        })
        .returning();
      return plan;
    });

    await writeAuditLog({
      tenant,
      entityType: 'PRODUCTION_PLAN',
      entityId: created.id,
      action: 'CREATE',
      newValues: created,
    });
    res.status(201).json(created);
  } catch (error) {
    sendRouteError(res, error, 'Failed to create production plan.');
  }
});

router.patch('/manufacturing/plans/:id/status', requirePermission('manufacturing', 'edit'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({ status: z.enum(['DRAFT', 'APPROVED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED']) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    if (parsed.data.status === 'APPROVED' && !tenant.isSuperAdmin && !tenant.permissions.has('manufacturing:approve')) {
      return res.status(403).json({ error: 'Forbidden: Approve permission required to approve production plans.' });
    }

    const updated = await withTenantTx(tenant, async (tx) => {
      await assertCompanyManufacturingEnabled(tx, tenant.companyId);
      const plan = await assertCompanyRecord(tx, productionPlans, req.params.id, tenant.companyId, 'Production Plan');
      assertBranchAccess(tenant, plan.branchId, 'production plan');
      const [row] = await tx
        .update(productionPlans)
        .set({
          status: parsed.data.status,
          approvedBy: parsed.data.status === 'APPROVED' ? tenant.userId : plan.approvedBy,
          updatedAt: new Date(),
        })
        .where(and(eq(productionPlans.id, req.params.id), eq(productionPlans.companyId, tenant.companyId)))
        .returning();
      return row;
    });
    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Failed to update production plan status.');
  }
});

// 7. Manufacturing Orders
router.post('/manufacturing/orders', requirePermission('manufacturing', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      branchId: z.string().uuid().optional().nullable(),
      sourceWarehouseId: z.string().uuid(),
      targetWarehouseId: z.string().uuid(),
      productionPlanId: z.string().uuid().optional().nullable(),
      bomId: z.string().uuid().optional().nullable(),
      orderType: z.enum(['MANUFACTURING', 'REPACKING']).default('MANUFACTURING'),
      productId: z.string().uuid(),
      outputUnitId: z.string().uuid(),
      plannedQty: z.coerce.number().positive(),
      plannedStartDate: z.string().min(8),
      plannedEndDate: z.string().min(8),
      targetBatchNumber: z.string().optional().nullable(),
      lotNumber: z.string().optional().nullable(),
      notes: z.string().optional(),
      idempotencyKey: z.string().optional().nullable(),
      customMaterials: z
        .array(
          z.object({
            componentProductId: z.string().uuid(),
            unitId: z.string().uuid(),
            plannedQty: z.coerce.number().positive(),
            wastageAllowancePct: z.coerce.number().min(0).max(100).default(0),
          })
        )
        .optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const d = parsed.data;
    if (d.plannedEndDate < d.plannedStartDate) {
      return res.status(400).json({ error: 'Planned end date cannot precede start date.' });
    }

    const created = await withTenantTx(tenant, async (tx) => {
      const { settings } = await assertCompanyManufacturingEnabled(tx, tenant.companyId);

      if (d.idempotencyKey) {
        const [existing] = await tx
          .select()
          .from(manufacturingOrders)
          .where(
            and(
              eq(manufacturingOrders.companyId, tenant.companyId),
              eq(manufacturingOrders.idempotencyKey, d.idempotencyKey)
            )
          )
          .limit(1);
        if (existing) return existing;
      }

      const effBranch = await resolveEffectiveBranchId(tx, tenant, d.branchId);
      await assertCompanyRecord(
        tx,
        warehouses,
        d.sourceWarehouseId,
        tenant.companyId,
        'Source Warehouse',
        isBranchScopedRole(tenant) ? tenant.branchId : undefined
      );
      await assertCompanyRecord(
        tx,
        warehouses,
        d.targetWarehouseId,
        tenant.companyId,
        'Target Warehouse',
        isBranchScopedRole(tenant) ? tenant.branchId : undefined
      );
      await assertCompanyRecord(tx, products, d.productId, tenant.companyId, 'Output Product');
      await assertCompanyRecord(tx, productUnits, d.outputUnitId, tenant.companyId, 'Output Unit');

      if (d.productionPlanId) {
        await assertCompanyRecord(tx, productionPlans, d.productionPlanId, tenant.companyId, 'Production Plan');
      }

      const plannedBaseQty = await convertToBaseUnits(
        tx,
        tenant.companyId,
        d.productId,
        d.outputUnitId,
        d.plannedQty
      );

      let bomRow: any = null;
      let bomLines: any[] = [];
      if (d.bomId) {
        bomRow = await assertCompanyRecord(tx, boms, d.bomId, tenant.companyId, 'BOM');
        if (bomRow.productId !== d.productId) {
          throw new HttpError(400, 'Selected BOM does not match the finished product.');
        }
        bomLines = await tx.select().from(bomItems).where(eq(bomItems.bomId, bomRow.id));
      }

      const moMaterialsToInsert: any[] = [];
      let plannedMaterialCost = 0;

      const resolveUnitCostEstimate = async (compProdId: string) => {
        const [bal] = await tx
          .select()
          .from(inventoryBalances)
          .where(
            and(
              eq(inventoryBalances.companyId, tenant.companyId),
              eq(inventoryBalances.warehouseId, d.sourceWarehouseId),
              eq(inventoryBalances.productId, compProdId)
            )
          )
          .limit(1);
        if (bal && Number(bal.weightedAvgCost) > 0) return Number(bal.weightedAvgCost);
        const [prod] = await tx.select().from(products).where(eq(products.id, compProdId)).limit(1);
        return Number(prod?.purchasePrice || 0);
      };

      if (d.customMaterials && d.customMaterials.length > 0) {
        for (const cm of d.customMaterials) {
          await assertCompanyRecord(tx, products, cm.componentProductId, tenant.companyId, 'Material');
          await assertCompanyRecord(tx, productUnits, cm.unitId, tenant.companyId, 'Material Unit');
          const baseQ = await convertToBaseUnits(tx, tenant.companyId, cm.componentProductId, cm.unitId, cm.plannedQty);
          const withWastage = round3(baseQ * (1 + cm.wastageAllowancePct / 100));
          const uCost = await resolveUnitCostEstimate(cm.componentProductId);
          plannedMaterialCost = round2(plannedMaterialCost + withWastage * uCost);
          moMaterialsToInsert.push({
            companyId: tenant.companyId,
            componentProductId: cm.componentProductId,
            unitId: cm.unitId,
            plannedQty: cm.plannedQty.toFixed(4),
            plannedBaseQty: baseQ.toFixed(4),
            wastageAllowancePct: cm.wastageAllowancePct.toFixed(2),
            plannedWithWastageBaseQty: withWastage.toFixed(4),
            unitCost: round4(uCost).toFixed(4),
          });
        }
      } else if (bomRow && bomLines.length > 0) {
        const scale = Number(bomRow.outputBaseQty) > 0 ? plannedBaseQty / Number(bomRow.outputBaseQty) : 1;
        for (const bl of bomLines) {
          const pQty = Number(bl.qtyPerBatch) * scale;
          const pBaseQty = Number(bl.baseQtyPerBatch) * scale;
          const wastePct = Number(bl.wastagePct ?? 0);
          const withWastage = pBaseQty * (1 + wastePct / 100);
          const uCost = await resolveUnitCostEstimate(bl.componentProductId);
          plannedMaterialCost = round2(plannedMaterialCost + withWastage * uCost);
          moMaterialsToInsert.push({
            companyId: tenant.companyId,
            componentProductId: bl.componentProductId,
            unitId: bl.unitId,
            plannedQty: pQty.toFixed(4),
            plannedBaseQty: pBaseQty.toFixed(4),
            wastageAllowancePct: wastePct.toFixed(2),
            plannedWithWastageBaseQty: withWastage.toFixed(4),
            unitCost: round4(uCost).toFixed(4),
          });
        }
      }

      const scaleBomCost =
        bomRow && Number(bomRow.outputBaseQty) > 0 ? plannedBaseQty / Number(bomRow.outputBaseQty) : 0;

      const moNumber = `MO-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`;
      const [mo] = await tx
        .insert(manufacturingOrders)
        .values({
          companyId: tenant.companyId,
          branchId: effBranch,
          sourceWarehouseId: d.sourceWarehouseId,
          targetWarehouseId: d.targetWarehouseId,
          productionPlanId: d.productionPlanId ?? null,
          bomId: d.bomId ?? null,
          moNumber,
          orderType: d.orderType,
          productId: d.productId,
          outputUnitId: d.outputUnitId,
          plannedQty: d.plannedQty.toFixed(3),
          plannedBaseQty: plannedBaseQty.toFixed(3),
          plannedStartDate: d.plannedStartDate,
          plannedEndDate: d.plannedEndDate,
          status: 'PLANNED',
          plannedMaterialCost: plannedMaterialCost.toFixed(2),
          laborCost: bomRow ? round2(Number(bomRow.standardLaborCost) * scaleBomCost).toFixed(2) : '0.00',
          overheadCost: bomRow ? round2(Number(bomRow.standardOverheadCost) * scaleBomCost).toFixed(2) : '0.00',
          machineryCost: bomRow ? round2(Number(bomRow.standardMachineryCost) * scaleBomCost).toFixed(2) : '0.00',
          targetBatchNumber: d.targetBatchNumber || `FG-${moNumber}`,
          lotNumber: d.lotNumber ?? null,
          qcStatus: settings.enableQualityInspection === false ? 'NOT_REQUIRED' : 'PENDING',
          notes: d.notes ?? null,
          idempotencyKey: d.idempotencyKey ?? null,
          createdBy: tenant.userId,
        })
        .returning();

      if (moMaterialsToInsert.length > 0) {
        await tx
          .insert(manufacturingOrderMaterials)
          .values(moMaterialsToInsert.map((m) => ({ moId: mo.id, ...m })));
      }

      return mo;
    });

    await writeAuditLog({
      tenant,
      entityType: 'MANUFACTURING_ORDER',
      entityId: created.id,
      action: 'CREATE',
      newValues: created,
    });
    res.status(201).json(created);
  } catch (error) {
    sendRouteError(res, error, 'Failed to create manufacturing order.');
  }
});

router.patch(
  '/manufacturing/orders/:id/status',
  requirePermission('manufacturing', 'edit'),
  async (req: AuthRequest, res) => {
    try {
      const tenant = req.tenant!;
      const schema = z.object({
        status: z.enum(['RELEASED', 'IN_PROGRESS', 'CLOSED', 'CANCELLED']),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

      const updated = await withTenantTx(tenant, async (tx) => {
        await assertCompanyManufacturingEnabled(tx, tenant.companyId);
        const mo = await assertCompanyRecord(
          tx,
          manufacturingOrders,
          req.params.id,
          tenant.companyId,
          'Manufacturing Order'
        );
        assertBranchAccess(tenant, mo.branchId, 'manufacturing order');

        if (parsed.data.status === 'CANCELLED') {
          if (mo.fgReceiptPosted) {
            throw new HttpError(400, 'Cannot cancel manufacturing order after finished goods have been received.');
          }
          if (Number(mo.actualMaterialCost) > 0.01) {
            throw new HttpError(400, 'Return unconsumed materials back to warehouse before cancelling this MO.');
          }
        }

        const [row] = await tx
          .update(manufacturingOrders)
          .set({
            status: parsed.data.status,
            approvedBy: parsed.data.status === 'RELEASED' ? tenant.userId : mo.approvedBy,
            updatedAt: new Date(),
          })
          .where(and(eq(manufacturingOrders.id, mo.id), eq(manufacturingOrders.companyId, tenant.companyId)))
          .returning();
        return row;
      });
      res.json(updated);
    } catch (error) {
      sendRouteError(res, error, 'Failed to update manufacturing order status.');
    }
  }
);

// 8. Material Requisitions
router.post('/manufacturing/requisitions', requirePermission('manufacturing', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      manufacturingOrderId: z.string().uuid(),
      warehouseId: z.string().uuid().optional().nullable(),
      requestDate: z.string().optional(),
      requiredDate: z.string().optional(),
      notes: z.string().optional(),
      items: z
        .array(
          z.object({
            productId: z.string().uuid(),
            unitId: z.string().uuid(),
            requestedQty: z.coerce.number().positive(),
          })
        )
        .min(1),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const d = parsed.data;
    const created = await withTenantTx(tenant, async (tx) => {
      await assertCompanyManufacturingEnabled(tx, tenant.companyId);
      const mo = await assertCompanyRecord(
        tx,
        manufacturingOrders,
        d.manufacturingOrderId,
        tenant.companyId,
        'Manufacturing Order'
      );
      assertBranchAccess(tenant, mo.branchId, 'manufacturing order');

      const whId = d.warehouseId || mo.sourceWarehouseId;
      await assertCompanyRecord(tx, warehouses, whId, tenant.companyId, 'Warehouse');

      const preparedItems: any[] = [];
      for (const item of d.items) {
        await assertCompanyRecord(tx, products, item.productId, tenant.companyId, 'Material');
        await assertCompanyRecord(tx, productUnits, item.unitId, tenant.companyId, 'Unit');
        const reqBaseQty = await convertToBaseUnits(tx, tenant.companyId, item.productId, item.unitId, item.requestedQty);
        preparedItems.push({
          companyId: tenant.companyId,
          productId: item.productId,
          unitId: item.unitId,
          requestedQty: item.requestedQty.toFixed(4),
          requestedBaseQty: reqBaseQty.toFixed(4),
        });
      }

      const requisitionNumber = `MRQ-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`;
      const [reqRow] = await tx
        .insert(materialRequisitions)
        .values({
          companyId: tenant.companyId,
          branchId: mo.branchId,
          warehouseId: whId,
          manufacturingOrderId: mo.id,
          requisitionNumber,
          requestDate: d.requestDate || todayIsoPKT(),
          requiredDate: d.requiredDate || mo.plannedStartDate,
          status: 'DRAFT',
          notes: d.notes ?? null,
          createdBy: tenant.userId,
        })
        .returning();

      await tx
        .insert(materialRequisitionItems)
        .values(preparedItems.map((pi) => ({ requisitionId: reqRow.id, ...pi })));
      return reqRow;
    });

    res.status(201).json(created);
  } catch (error) {
    sendRouteError(res, error, 'Failed to create material requisition.');
  }
});

router.patch(
  '/manufacturing/requisitions/:id/approve',
  requirePermission('manufacturing', 'approve'),
  async (req: AuthRequest, res) => {
    try {
      const tenant = req.tenant!;
      const updated = await withTenantTx(tenant, async (tx) => {
        await assertCompanyManufacturingEnabled(tx, tenant.companyId);
        const reqRow = await assertCompanyRecord(
          tx,
          materialRequisitions,
          req.params.id,
          tenant.companyId,
          'Material Requisition'
        );
        assertBranchAccess(tenant, reqRow.branchId, 'material requisition');
        if (reqRow.status !== 'DRAFT') {
          throw new HttpError(400, `Only DRAFT requisitions can be approved (current: ${reqRow.status}).`);
        }
        const [saved] = await tx
          .update(materialRequisitions)
          .set({ status: 'APPROVED', approvedBy: tenant.userId, updatedAt: new Date() })
          .where(and(eq(materialRequisitions.id, reqRow.id), eq(materialRequisitions.companyId, tenant.companyId)))
          .returning();
        return saved;
      });
      res.json(updated);
    } catch (error) {
      sendRouteError(res, error, 'Failed to approve material requisition.');
    }
  }
);

// 9. Material Issue & Unused Material Return
router.post(
  '/manufacturing/orders/:id/issue-materials',
  requirePermission('manufacturing', 'create'),
  async (req: AuthRequest, res) => {
    try {
      const tenant = req.tenant!;
      const schema = z.object({
        requisitionId: z.string().uuid().optional().nullable(),
        warehouseId: z.string().uuid().optional().nullable(),
        issueDate: z.string().optional(),
        notes: z.string().optional(),
        idempotencyKey: z.string().optional().nullable(),
        items: z
          .array(
            z.object({
              productId: z.string().uuid(),
              unitId: z.string().uuid(),
              qty: z.coerce.number().positive(),
              specificBatchId: z.string().uuid().optional().nullable(),
            })
          )
          .min(1),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

      const result = await withTenantTx(tenant, async (tx) => {
        const mo = await assertCompanyRecord(
          tx,
          manufacturingOrders,
          req.params.id,
          tenant.companyId,
          'Manufacturing Order'
        );
        assertBranchAccess(tenant, mo.branchId, 'manufacturing order');
        return await issueMaterialsToMo(tx, {
          companyId: tenant.companyId,
          moId: req.params.id,
          requisitionId: parsed.data.requisitionId,
          warehouseId: parsed.data.warehouseId,
          issueDate: parsed.data.issueDate,
          items: parsed.data.items,
          notes: parsed.data.notes,
          idempotencyKey: parsed.data.idempotencyKey,
          issuedBy: tenant.userId,
        });
      });

      await writeAuditLog({
        tenant,
        entityType: 'MATERIAL_ISSUE',
        entityId: result.id,
        action: 'ISSUE',
        newValues: result,
      });
      res.status(201).json(result);
    } catch (error) {
      sendRouteError(res, error, 'Failed to issue materials to manufacturing order.');
    }
  }
);

router.post(
  '/manufacturing/orders/:id/return-materials',
  requirePermission('manufacturing', 'edit'),
  async (req: AuthRequest, res) => {
    try {
      const tenant = req.tenant!;
      const schema = z.object({
        warehouseId: z.string().uuid().optional().nullable(),
        returnDate: z.string().optional(),
        notes: z.string().optional(),
        idempotencyKey: z.string().optional().nullable(),
        items: z
          .array(
            z.object({
              productId: z.string().uuid(),
              batchId: z.string().uuid(),
              unitId: z.string().uuid(),
              qty: z.coerce.number().positive(),
            })
          )
          .min(1),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

      const result = await withTenantTx(tenant, async (tx) => {
        const mo = await assertCompanyRecord(
          tx,
          manufacturingOrders,
          req.params.id,
          tenant.companyId,
          'Manufacturing Order'
        );
        assertBranchAccess(tenant, mo.branchId, 'manufacturing order');
        return await returnUnusedMaterialsFromMo(tx, {
          companyId: tenant.companyId,
          moId: req.params.id,
          warehouseId: parsed.data.warehouseId,
          returnDate: parsed.data.returnDate,
          items: parsed.data.items,
          notes: parsed.data.notes,
          idempotencyKey: parsed.data.idempotencyKey,
          returnedBy: tenant.userId,
        });
      });

      await writeAuditLog({
        tenant,
        entityType: 'MATERIAL_RETURN',
        entityId: result.id,
        action: 'RETURN',
        newValues: result,
      });
      res.status(201).json(result);
    } catch (error) {
      sendRouteError(res, error, 'Failed to return materials from manufacturing order.');
    }
  }
);

// 10. Production Wastage
router.post('/manufacturing/wastage', requirePermission('manufacturing', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      branchId: z.string().uuid().optional().nullable(),
      warehouseId: z.string().uuid(),
      manufacturingOrderId: z.string().uuid().optional().nullable(),
      repackingOrderId: z.string().uuid().optional().nullable(),
      productId: z.string().uuid(),
      batchId: z.string().uuid().optional().nullable(),
      wastageDate: z.string().optional(),
      wastageStage: z.enum(['MATERIAL_ISSUE', 'IN_PROCESS', 'COMPLETION', 'QC_REJECT', 'REPACKING']),
      reason: z.enum([
        'SPILLAGE',
        'MACHINE_FAULT',
        'PACKAGING_DAMAGE',
        'QC_REJECT',
        'TRIMMING_LOSS',
        'EXPIRED',
        'OTHER',
      ]),
      qtyBaseUnits: z.coerce.number().positive(),
      scrapRecoveredAmount: z.coerce.number().min(0).default(0),
      deductFromWarehouse: z.boolean().default(false),
      notes: z.string().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const d = parsed.data;
    const created = await withTenantTx(tenant, async (tx) => {
      const effBranch = await resolveEffectiveBranchId(tx, tenant, d.branchId);
      await assertCompanyRecord(tx, warehouses, d.warehouseId, tenant.companyId, 'Warehouse', isBranchScopedRole(tenant) ? tenant.branchId : undefined);
      await assertCompanyRecord(tx, products, d.productId, tenant.companyId, 'Product');

      return await recordProductionWastage(tx, {
        companyId: tenant.companyId,
        branchId: effBranch,
        warehouseId: d.warehouseId,
        manufacturingOrderId: d.manufacturingOrderId,
        repackingOrderId: d.repackingOrderId,
        productId: d.productId,
        batchId: d.batchId,
        wastageDate: d.wastageDate,
        wastageStage: d.wastageStage,
        reason: d.reason,
        qtyBaseUnits: d.qtyBaseUnits,
        scrapRecoveredAmount: d.scrapRecoveredAmount,
        deductFromWarehouse: d.deductFromWarehouse,
        notes: d.notes,
        recordedBy: tenant.userId,
      });
    });

    await writeAuditLog({
      tenant,
      entityType: 'PRODUCTION_WASTAGE',
      entityId: created.id,
      action: 'CREATE',
      newValues: created,
    });
    res.status(201).json(created);
  } catch (error) {
    sendRouteError(res, error, 'Failed to record production wastage.');
  }
});

// 11. Quality Inspection
router.post(
  '/manufacturing/quality-inspections',
  requirePermission('manufacturing', 'create'),
  async (req: AuthRequest, res) => {
    try {
      const tenant = req.tenant!;
      const schema = z.object({
        branchId: z.string().uuid().optional().nullable(),
        warehouseId: z.string().uuid(),
        referenceType: z
          .enum(['MANUFACTURING_ORDER', 'PRODUCTION_COMPLETION', 'REPACKING_ORDER', 'RAW_MATERIAL_BATCH'])
          .default('MANUFACTURING_ORDER'),
        manufacturingOrderId: z.string().uuid().optional().nullable(),
        completionId: z.string().uuid().optional().nullable(),
        repackingOrderId: z.string().uuid().optional().nullable(),
        productId: z.string().uuid(),
        batchId: z.string().uuid().optional().nullable(),
        batchNumber: z.string().min(1),
        inspectionDate: z.string().optional(),
        sampleSizeQty: z.coerce.number().positive(),
        passedQty: z.coerce.number().min(0),
        failedQty: z.coerce.number().min(0),
        testParameters: z
          .array(
            z.object({
              parameter: z.string(),
              standard: z.string(),
              observed: z.string(),
              passed: z.boolean(),
            })
          )
          .optional(),
        result: z.enum(['PENDING', 'PASSED', 'CONDITIONAL_PASS', 'FAILED']),
        inspectorName: z.string().min(2),
        notes: z.string().optional(),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

      const d = parsed.data;
      const created = await withTenantTx(tenant, async (tx) => {
        const effBranch = await resolveEffectiveBranchId(tx, tenant, d.branchId);
        await assertCompanyRecord(tx, warehouses, d.warehouseId, tenant.companyId, 'Warehouse', isBranchScopedRole(tenant) ? tenant.branchId : undefined);
        await assertCompanyRecord(tx, products, d.productId, tenant.companyId, 'Product');
        if (d.manufacturingOrderId) {
          await assertCompanyRecord(tx, manufacturingOrders, d.manufacturingOrderId, tenant.companyId, 'Manufacturing Order');
        }
        return await recordQualityInspection(tx, {
          companyId: tenant.companyId,
          branchId: effBranch,
          warehouseId: d.warehouseId,
          referenceType: d.referenceType,
          manufacturingOrderId: d.manufacturingOrderId,
          completionId: d.completionId,
          repackingOrderId: d.repackingOrderId,
          productId: d.productId,
          batchId: d.batchId,
          batchNumber: d.batchNumber,
          inspectionDate: d.inspectionDate,
          sampleSizeQty: d.sampleSizeQty,
          passedQty: d.passedQty,
          failedQty: d.failedQty,
          testParameters: d.testParameters,
          result: d.result,
          inspectorName: d.inspectorName,
          notes: d.notes,
          inspectedBy: tenant.userId,
        });
      });

      await writeAuditLog({
        tenant,
        entityType: 'QUALITY_INSPECTION',
        entityId: created.id,
        action: 'CREATE',
        newValues: created,
      });
      res.status(201).json(created);
    } catch (error) {
      sendRouteError(res, error, 'Failed to record quality inspection.');
    }
  }
);

// 12. Production Completion & Finished Goods Receipt Approval
router.post('/manufacturing/orders/:id/complete', requirePermission('manufacturing', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      completionDate: z.string().optional(),
      producedQty: z.coerce.number().positive(),
      goodBaseQty: z.coerce.number().min(0).optional(),
      rejectedBaseQty: z.coerce.number().min(0).default(0),
      wastageBaseQty: z.coerce.number().min(0).default(0),
      batchNumber: z.string().min(2),
      lotNumber: z.string().optional().nullable(),
      mfgDate: z.string().min(8),
      expiryDate: z.string().optional().nullable(),
      materialCost: z.coerce.number().min(0).optional(),
      laborCost: z.coerce.number().min(0).default(0),
      overheadCost: z.coerce.number().min(0).default(0),
      machineryCost: z.coerce.number().min(0).default(0),
      wastageCost: z.coerce.number().min(0).default(0),
      isFinalCompletion: z.boolean().optional(),
      approveAndPostFgReceipt: z.boolean().default(false),
      notes: z.string().optional(),
      idempotencyKey: z.string().optional().nullable(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const d = parsed.data;
    if (d.approveAndPostFgReceipt && !tenant.isSuperAdmin && !tenant.permissions.has('manufacturing:approve')) {
      return res.status(403).json({
        error: 'Forbidden: manufacturing:approve permission required to approve and post FG receipt immediately.',
      });
    }

    const result = await withTenantTx(tenant, async (tx) => {
      const mo = await assertCompanyRecord(
        tx,
        manufacturingOrders,
        req.params.id,
        tenant.companyId,
        'Manufacturing Order'
      );
      assertBranchAccess(tenant, mo.branchId, 'manufacturing order');

      const comp = await recordProductionCompletion(tx, {
        companyId: tenant.companyId,
        moId: mo.id,
        completionDate: d.completionDate,
        producedQty: d.producedQty,
        goodBaseQty: d.goodBaseQty,
        rejectedBaseQty: d.rejectedBaseQty,
        wastageBaseQty: d.wastageBaseQty,
        batchNumber: d.batchNumber,
        lotNumber: d.lotNumber,
        mfgDate: d.mfgDate,
        expiryDate: d.expiryDate,
        materialCost: d.materialCost,
        laborCost: d.laborCost,
        overheadCost: d.overheadCost,
        machineryCost: d.machineryCost,
        wastageCost: d.wastageCost,
        isFinalCompletion: d.isFinalCompletion,
        notes: d.notes,
        idempotencyKey: d.idempotencyKey,
        createdBy: tenant.userId,
      });

      if (d.approveAndPostFgReceipt && !comp.fgReceiptPosted) {
        return await approveAndPostFgReceipt(tx, {
          companyId: tenant.companyId,
          completionId: comp.id,
          closeMo: d.isFinalCompletion,
          approvedBy: tenant.userId,
        });
      }
      return comp;
    });

    await writeAuditLog({
      tenant,
      entityType: 'PRODUCTION_COMPLETION',
      entityId: result.id,
      action: d.approveAndPostFgReceipt ? 'COMPLETE_AND_POST_FG' : 'CREATE',
      newValues: result,
    });
    res.status(201).json(result);
  } catch (error) {
    sendRouteError(res, error, 'Failed to record production completion.');
  }
});

router.post(
  '/manufacturing/completions/:id/approve-fg-receipt',
  requirePermission('manufacturing', 'approve'),
  async (req: AuthRequest, res) => {
    try {
      const tenant = req.tenant!;
      const schema = z.object({ closeMo: z.boolean().optional() });
      const parsed = schema.safeParse(req.body ?? {});
      if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

      const result = await withTenantTx(tenant, async (tx) => {
        const comp = await assertCompanyRecord(
          tx,
          productionCompletions,
          req.params.id,
          tenant.companyId,
          'Production Completion'
        );
        assertBranchAccess(tenant, comp.branchId, 'production completion');
        return await approveAndPostFgReceipt(tx, {
          companyId: tenant.companyId,
          completionId: comp.id,
          closeMo: parsed.data.closeMo,
          approvedBy: tenant.userId,
        });
      });

      await writeAuditLog({
        tenant,
        entityType: 'PRODUCTION_COMPLETION',
        entityId: result.id,
        action: 'APPROVE_FG_RECEIPT',
        newValues: result,
      });
      res.json(result);
    } catch (error) {
      sendRouteError(res, error, 'Failed to approve finished goods receipt.');
    }
  }
);

router.post(
  '/manufacturing/completions/:id/reject',
  requirePermission('manufacturing', 'reject'),
  async (req: AuthRequest, res) => {
    try {
      const tenant = req.tenant!;
      const updated = await withTenantTx(tenant, async (tx) => {
        await assertCompanyManufacturingEnabled(tx, tenant.companyId);
        const [comp] = await tx
          .select()
          .from(productionCompletions)
          .where(and(eq(productionCompletions.id, req.params.id), eq(productionCompletions.companyId, tenant.companyId)))
          .for('update');
        if (!comp) throw new HttpError(404, 'Production completion not found.');
        assertBranchAccess(tenant, comp.branchId, 'production completion');
        if (comp.fgReceiptPosted || comp.status === 'APPROVED') {
          throw new HttpError(409, 'Cannot reject a completion whose finished goods receipt has already posted.');
        }
        const [saved] = await tx
          .update(productionCompletions)
          .set({ status: 'REJECTED', approvedBy: tenant.userId, approvedAt: new Date() })
          .where(eq(productionCompletions.id, comp.id))
          .returning();
        return saved;
      });
      res.json(updated);
    } catch (error) {
      sendRouteError(res, error, 'Failed to reject production completion.');
    }
  }
);

// 13. Repacking & Carton/Box/Piece Conversions
router.post('/manufacturing/repacking', requirePermission('manufacturing', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      branchId: z.string().uuid().optional().nullable(),
      sourceWarehouseId: z.string().uuid(),
      targetWarehouseId: z.string().uuid(),
      repackDate: z.string().optional(),
      conversionType: z.enum([
        'CARTON_TO_BOX',
        'CARTON_TO_PIECE',
        'BOX_TO_PIECE',
        'PIECE_TO_BOX',
        'PIECE_TO_CARTON',
        'BOX_TO_CARTON',
        'SKU_REPACK',
      ]),
      sourceProductId: z.string().uuid(),
      sourceBatchId: z.string().uuid().optional().nullable(),
      sourceUnitId: z.string().uuid(),
      sourceQty: z.coerce.number().positive(),
      targetProductId: z.string().uuid(),
      targetUnitId: z.string().uuid(),
      targetQty: z.coerce.number().positive(),
      wastageBaseQty: z.coerce.number().min(0).default(0),
      targetBatchNumber: z.string().min(2),
      lotNumber: z.string().optional().nullable(),
      mfgDate: z.string().min(8),
      expiryDate: z.string().optional().nullable(),
      laborCost: z.coerce.number().min(0).default(0),
      overheadCost: z.coerce.number().min(0).default(0),
      wastageCost: z.coerce.number().min(0).default(0),
      packagingItems: z
        .array(
          z.object({
            productId: z.string().uuid(),
            unitId: z.string().uuid(),
            qty: z.coerce.number().positive(),
            batchId: z.string().uuid().optional().nullable(),
          })
        )
        .optional(),
      notes: z.string().optional(),
      idempotencyKey: z.string().optional().nullable(),
      executeNow: z.boolean().default(false),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const d = parsed.data;
    if (d.executeNow && !tenant.isSuperAdmin && !tenant.permissions.has('manufacturing:approve')) {
      return res.status(403).json({
        error: 'Forbidden: manufacturing:approve permission required to execute repacking stock conversion immediately.',
      });
    }

    const result = await withTenantTx(tenant, async (tx) => {
      await assertCompanyManufacturingEnabled(tx, tenant.companyId, { requireRepacking: true });

      if (d.idempotencyKey) {
        const [existing] = await tx
          .select()
          .from(repackingOrders)
          .where(
            and(eq(repackingOrders.companyId, tenant.companyId), eq(repackingOrders.idempotencyKey, d.idempotencyKey))
          )
          .limit(1);
        if (existing) return existing;
      }

      const effBranch = await resolveEffectiveBranchId(tx, tenant, d.branchId);
      await assertCompanyRecord(
        tx,
        warehouses,
        d.sourceWarehouseId,
        tenant.companyId,
        'Source Warehouse',
        isBranchScopedRole(tenant) ? tenant.branchId : undefined
      );
      await assertCompanyRecord(
        tx,
        warehouses,
        d.targetWarehouseId,
        tenant.companyId,
        'Target Warehouse',
        isBranchScopedRole(tenant) ? tenant.branchId : undefined
      );
      await assertCompanyRecord(tx, products, d.sourceProductId, tenant.companyId, 'Source Product');
      await assertCompanyRecord(tx, products, d.targetProductId, tenant.companyId, 'Target Product');
      await assertCompanyRecord(tx, productUnits, d.sourceUnitId, tenant.companyId, 'Source Unit');
      await assertCompanyRecord(tx, productUnits, d.targetUnitId, tenant.companyId, 'Target Unit');

      const sourceBaseQty = await convertToBaseUnits(tx, tenant.companyId, d.sourceProductId, d.sourceUnitId, d.sourceQty);
      const targetBaseQty = await convertToBaseUnits(tx, tenant.companyId, d.targetProductId, d.targetUnitId, d.targetQty);

      if (d.sourceBatchId) {
        const srcBatch = await assertCompanyRecord(tx, stockBatches, d.sourceBatchId, tenant.companyId, 'Source Batch');
        if (srcBatch.expiryDate && srcBatch.expiryDate < todayIsoPKT()) {
          throw new HttpError(400, `Source batch ${srcBatch.batchNumber} is expired (${srcBatch.expiryDate}).`);
        }
      }

      const pkgItemsPrepared: any[] = [];
      for (const pkg of d.packagingItems ?? []) {
        await assertCompanyRecord(tx, products, pkg.productId, tenant.companyId, 'Packaging Material');
        await assertCompanyRecord(tx, productUnits, pkg.unitId, tenant.companyId, 'Packaging Unit');
        const pkgBase = await convertToBaseUnits(tx, tenant.companyId, pkg.productId, pkg.unitId, pkg.qty);
        pkgItemsPrepared.push({
          productId: pkg.productId,
          unitId: pkg.unitId,
          qty: pkg.qty,
          baseQty: pkgBase,
          batchId: pkg.batchId ?? null,
        });
      }

      const ratio = sourceBaseQty > 0 ? targetBaseQty / sourceBaseQty : 1;
      const repackNumber = `RPK-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`;

      const [order] = await tx
        .insert(repackingOrders)
        .values({
          companyId: tenant.companyId,
          branchId: effBranch,
          sourceWarehouseId: d.sourceWarehouseId,
          targetWarehouseId: d.targetWarehouseId,
          repackNumber,
          repackDate: d.repackDate || todayIsoPKT(),
          conversionType: d.conversionType,
          sourceProductId: d.sourceProductId,
          sourceBatchId: d.sourceBatchId ?? null,
          sourceUnitId: d.sourceUnitId,
          sourceQty: d.sourceQty.toFixed(3),
          sourceBaseQty: sourceBaseQty.toFixed(3),
          targetProductId: d.targetProductId,
          targetUnitId: d.targetUnitId,
          targetQty: d.targetQty.toFixed(3),
          targetBaseQty: targetBaseQty.toFixed(3),
          conversionRatio: ratio.toFixed(6),
          wastageBaseQty: d.wastageBaseQty.toFixed(3),
          targetBatchNumber: d.targetBatchNumber.trim(),
          lotNumber: d.lotNumber ?? null,
          mfgDate: d.mfgDate,
          expiryDate: d.expiryDate ?? null,
          laborCost: d.laborCost.toFixed(2),
          overheadCost: d.overheadCost.toFixed(2),
          wastageCost: d.wastageCost.toFixed(2),
          status: 'DRAFT',
          packagingItemsJson: pkgItemsPrepared,
          notes: d.notes ?? null,
          idempotencyKey: d.idempotencyKey ?? null,
          createdBy: tenant.userId,
        })
        .returning();

      if (d.executeNow) {
        return await executeRepackingOrder(tx, {
          companyId: tenant.companyId,
          repackId: order.id,
          approvedBy: tenant.userId,
        });
      }
      return order;
    });

    await writeAuditLog({
      tenant,
      entityType: 'REPACKING_ORDER',
      entityId: result.id,
      action: d.executeNow ? 'CREATE_AND_EXECUTE' : 'CREATE',
      newValues: result,
    });
    res.status(201).json(result);
  } catch (error) {
    sendRouteError(res, error, 'Failed to create repacking order.');
  }
});

router.post(
  '/manufacturing/repacking/:id/execute',
  requirePermission('manufacturing', 'approve'),
  async (req: AuthRequest, res) => {
    try {
      const tenant = req.tenant!;
      const result = await withTenantTx(tenant, async (tx) => {
        const order = await assertCompanyRecord(
          tx,
          repackingOrders,
          req.params.id,
          tenant.companyId,
          'Repacking Order'
        );
        assertBranchAccess(tenant, order.branchId, 'repacking order');
        return await executeRepackingOrder(tx, {
          companyId: tenant.companyId,
          repackId: order.id,
          approvedBy: tenant.userId,
        });
      });

      await writeAuditLog({
        tenant,
        entityType: 'REPACKING_ORDER',
        entityId: result.id,
        action: 'EXECUTE',
        newValues: result,
      });
      res.json(result);
    } catch (error) {
      sendRouteError(res, error, 'Failed to execute repacking order.');
    }
  }
);

// 14. Manufacturing & Repacking Reports + Batch Genealogy Traceability
router.get('/manufacturing/reports', requirePermission('manufacturing', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const report = await withTenantTx(tenant, async (tx) => {
      await assertCompanyManufacturingEnabled(tx, tenant.companyId);
      const cid = tenant.companyId;
      const allProducts = await tx.select().from(products).where(eq(products.companyId, cid));
      const prodMap = new Map<string, any>(allProducts.map((p: any) => [p.id, p]));

      const allMos = await tx
        .select()
        .from(manufacturingOrders)
        .where(eq(manufacturingOrders.companyId, cid))
        .orderBy(desc(manufacturingOrders.createdAt));
      const scopedMos = isBranchScopedRole(tenant)
        ? allMos.filter((m: any) => m.branchId === tenant.branchId)
        : allMos;
      const moMap = new Map<string, any>(scopedMos.map((m: any) => [m.id, m]));

      const allMoMats = await tx
        .select()
        .from(manufacturingOrderMaterials)
        .where(eq(manufacturingOrderMaterials.companyId, cid));

      const materialVariance = allMoMats
        .filter((mm: any) => moMap.has(mm.moId))
        .map((mm: any) => {
          const mo = moMap.get(mm.moId);
          const prod = prodMap.get(mm.componentProductId);
          const planned = Number(mm.plannedBaseQty ?? 0);
          const consumed = Number(mm.consumedBaseQty ?? 0);
          const varianceQty = round3(consumed - planned);
          const variancePct = planned > 0 ? round2((varianceQty / planned) * 100) : 0;
          return {
            id: mm.id,
            moNumber: mo?.moNumber ?? '—',
            outputProductName: prodMap.get(mo?.productId)?.name ?? '—',
            componentSku: prod?.sku ?? '—',
            componentName: prod?.name ?? '—',
            plannedBaseQty: planned,
            issuedBaseQty: Number(mm.issuedBaseQty ?? 0),
            returnedBaseQty: Number(mm.returnedBaseQty ?? 0),
            consumedBaseQty: consumed,
            wastageBaseQty: Number(mm.wastageBaseQty ?? 0),
            varianceQty,
            variancePct,
            actualCost: Number(mm.totalActualCost ?? 0),
          };
        });

      const costingReport = scopedMos.map((mo: any) => {
        const prod = prodMap.get(mo.productId);
        return {
          id: mo.id,
          moNumber: mo.moNumber,
          productName: prod?.name ?? '—',
          sku: prod?.sku ?? '—',
          status: mo.status,
          plannedBaseQty: Number(mo.plannedBaseQty ?? 0),
          completedBaseQty: Number(mo.completedBaseQty ?? 0),
          plannedMaterialCost: Number(mo.plannedMaterialCost ?? 0),
          actualMaterialCost: Number(mo.actualMaterialCost ?? 0),
          laborCost: Number(mo.laborCost ?? 0),
          overheadCost: Number(mo.overheadCost ?? 0),
          machineryCost: Number(mo.machineryCost ?? 0),
          wastageCost: Number(mo.wastageCost ?? 0),
          totalProductionCost: Number(mo.totalProductionCost ?? 0),
          unitFinishedCost: Number(mo.unitFinishedCost ?? 0),
          fgReceiptPosted: Boolean(mo.fgReceiptPosted),
        };
      });

      const allWastage = await tx
        .select()
        .from(productionWastageLogs)
        .where(eq(productionWastageLogs.companyId, cid))
        .orderBy(desc(productionWastageLogs.wastageDate));

      const wastageReport = allWastage.map((w: any) => ({
        ...w,
        productName: prodMap.get(w.productId)?.name ?? '—',
        moNumber: w.manufacturingOrderId ? moMap.get(w.manufacturingOrderId)?.moNumber ?? '—' : '—',
      }));

      const allQc = await tx
        .select()
        .from(qualityInspections)
        .where(eq(qualityInspections.companyId, cid))
        .orderBy(desc(qualityInspections.inspectionDate));

      const qcSummary = {
        total: allQc.length,
        passed: allQc.filter((q: any) => q.result === 'PASSED').length,
        conditionalPass: allQc.filter((q: any) => q.result === 'CONDITIONAL_PASS').length,
        failed: allQc.filter((q: any) => q.result === 'FAILED').length,
        pending: allQc.filter((q: any) => q.result === 'PENDING').length,
      };

      const allRepacks = await tx
        .select()
        .from(repackingOrders)
        .where(eq(repackingOrders.companyId, cid))
        .orderBy(desc(repackingOrders.repackDate));

      const repackingSummary = allRepacks.map((r: any) => ({
        ...r,
        sourceProductName: prodMap.get(r.sourceProductId)?.name ?? '—',
        targetProductName: prodMap.get(r.targetProductId)?.name ?? '—',
      }));

      const traces = await tx
        .select()
        .from(batchTraceabilityLogs)
        .where(eq(batchTraceabilityLogs.companyId, cid))
        .orderBy(desc(batchTraceabilityLogs.createdAt))
        .limit(300);

      const batchTraceability = traces.map((t: any) => ({
        ...t,
        outputProductName: prodMap.get(t.outputProductId)?.name ?? '—',
        inputProductName: prodMap.get(t.inputProductId)?.name ?? '—',
      }));

      return {
        materialVariance,
        costingReport,
        wastageReport,
        qcSummary,
        repackingSummary,
        batchTraceability,
      };
    });
    res.json(report);
  } catch (error) {
    sendRouteError(res, error, 'Failed to generate manufacturing reports.');
  }
});

export default router;
