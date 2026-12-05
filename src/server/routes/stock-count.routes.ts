import { Router } from 'express';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import {
  auditLogs,
  branches,
  inventoryBalances,
  journalEntries,
  products,
  productUnits,
  stockAdjustmentVoucherItems,
  stockAdjustmentVouchers,
  stockBatches,
  stockCountItems,
  stockCountRecounts,
  stockCountSessions,
  warehouseBins,
  warehouses,
  warehouseZones,
} from '../../db/schema.ts';
import { AuthRequest, requirePermission } from '../../middleware/auth.ts';
import { round2 } from '../../lib/pk-validators.ts';
import {
  approveStockCountSession,
  cancelStockCountSession,
  createStockCountSession,
  getOrCreateStockCountPolicy,
  postStockAdjustmentVoucher,
  recordPhysicalCounts,
  rejectStockCountSession,
  requestStockRecount,
  round3,
  startStockCountSession,
  submitSessionForApproval,
  todayIsoPKT,
  toggleStockCountLock,
  updateStockCountPolicy,
} from '../services/stock-count.service.ts';
import {
  assertBranchAccess,
  assertCompanyRecord,
  HttpError,
  isBranchScopedRole,
  sendRouteError,
  withTenantTx,
} from '../services/tenant-guard.ts';

const router = Router();
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function requireAnyPermission(moduleKey: string, actionKeys: string[]) {
  return (req: AuthRequest, res: any, next: any) => {
    const tenant = req.tenant;
    if (!tenant) return res.status(401).json({ error: 'Unauthorized' });
    if (tenant.isSuperAdmin) return next();
    if (actionKeys.some((a) => tenant.permissions.has(`${moduleKey}:${a}`))) {
      return next();
    }
    return res.status(403).json({
      error: `Forbidden: Missing required permission (${actionKeys.join(' or ')}) on '${moduleKey}' module.`,
    });
  };
}

// 1. Overview (policy, lookups, sessions, vouchers, recounts, auditTrail, summary)
router.get('/stock-count/overview', requirePermission('stock_count', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const cid = tenant.companyId;
    const branchScoped = isBranchScopedRole(tenant);
    const requestedBranchId = typeof req.query.branchId === 'string' && req.query.branchId ? req.query.branchId : undefined;
    if (branchScoped && requestedBranchId && tenant.branchId && requestedBranchId !== tenant.branchId) {
      throw new HttpError(403, 'Forbidden: Cross-branch stock count access denied.');
    }
    const effectiveBranchId = requestedBranchId || (branchScoped ? tenant.branchId || undefined : undefined);

    const payload = await withTenantTx(tenant, async (tx) => {
      const policy = await getOrCreateStockCountPolicy(tx, cid);

      const whConds: any[] = [eq(warehouses.companyId, cid)];
      if (effectiveBranchId) whConds.push(eq(warehouses.branchId, effectiveBranchId));

      const [
        whRows,
        branchRows,
        zoneRows,
        binRows,
        prodRows,
        unitRows,
        batchRows,
        balRows,
        sessionRowsAll,
        voucherRowsAll,
        recountRowsAll,
        jeRows,
        auditRowsAll,
      ] = await Promise.all([
        tx.select().from(warehouses).where(and(...whConds)).orderBy(asc(warehouses.name)),
        tx.select().from(branches).where(eq(branches.companyId, cid)),
        tx.select().from(warehouseZones).where(eq(warehouseZones.companyId, cid)),
        tx.select().from(warehouseBins).where(eq(warehouseBins.companyId, cid)),
        tx.select().from(products).where(eq(products.companyId, cid)).orderBy(asc(products.sku)),
        tx.select().from(productUnits).where(eq(productUnits.companyId, cid)),
        tx.select().from(stockBatches).where(eq(stockBatches.companyId, cid)).orderBy(asc(stockBatches.expiryDate)),
        tx.select().from(inventoryBalances).where(eq(inventoryBalances.companyId, cid)),
        tx
          .select()
          .from(stockCountSessions)
          .where(eq(stockCountSessions.companyId, cid))
          .orderBy(desc(stockCountSessions.createdAt)),
        tx
          .select()
          .from(stockAdjustmentVouchers)
          .where(eq(stockAdjustmentVouchers.companyId, cid))
          .orderBy(desc(stockAdjustmentVouchers.createdAt)),
        tx
          .select()
          .from(stockCountRecounts)
          .where(eq(stockCountRecounts.companyId, cid))
          .orderBy(desc(stockCountRecounts.requestedAt))
          .limit(100),
        tx.select({ id: journalEntries.id, voucherNumber: journalEntries.voucherNumber }).from(journalEntries).where(eq(journalEntries.companyId, cid)),
        tx
          .select()
          .from(auditLogs)
          .where(
            and(
              eq(auditLogs.companyId, cid),
              inArray(auditLogs.entityType, ['STOCK_COUNT_POLICY', 'STOCK_COUNT_SESSION', 'STOCK_ADJUSTMENT_VOUCHER'])
            )
          )
          .orderBy(desc(auditLogs.createdAt))
          .limit(80),
      ]);

      const whIds = new Set(whRows.map((w: any) => w.id));
      const whMap = new Map<string, any>(whRows.map((w: any) => [w.id, w]));
      const branchMap = new Map<string, any>(branchRows.map((b: any) => [b.id, b]));
      const zoneMap = new Map<string, any>(zoneRows.map((z: any) => [z.id, z]));
      const prodMap = new Map<string, any>(prodRows.map((p: any) => [p.id, p]));
      const unitMap = new Map<string, any>(unitRows.map((u: any) => [u.id, u]));
      const batchMap = new Map<string, any>(batchRows.map((b: any) => [b.id, b]));
      const jeMap = new Map<string, string>(jeRows.map((j: any) => [j.id, j.voucherNumber]));

      const sessions = effectiveBranchId
        ? sessionRowsAll.filter((s: any) => s.branchId === effectiveBranchId)
        : sessionRowsAll;
      const vouchers = effectiveBranchId
        ? voucherRowsAll.filter((v: any) => v.branchId === effectiveBranchId)
        : voucherRowsAll;

      const voucherBySession = new Map<string, any>(vouchers.map((v: any) => [v.sessionId, v]));

      const enrichedSessions = sessions.map((s: any) => {
        const v = voucherBySession.get(s.id);
        return {
          ...s,
          warehouseName: whMap.get(s.warehouseId)?.name || 'Warehouse',
          warehouseCode: whMap.get(s.warehouseId)?.code || '',
          branchName: branchMap.get(s.branchId)?.name || 'Branch',
          zoneName: s.selectedZoneId ? zoneMap.get(s.selectedZoneId)?.name || '' : '',
          voucherId: v?.id || null,
          voucherNumber: v?.voucherNumber || null,
        };
      });

      const sessionMap = new Map<string, any>(sessions.map((s: any) => [s.id, s]));

      const enrichedVouchers = vouchers.map((v: any) => ({
        ...v,
        sessionNumber: sessionMap.get(v.sessionId)?.sessionNumber || '',
        warehouseName: whMap.get(v.warehouseId)?.name || 'Warehouse',
        branchName: branchMap.get(v.branchId)?.name || 'Branch',
        journalVoucherNumber: v.journalEntryId ? jeMap.get(v.journalEntryId) || null : null,
      }));

      const scopedSessionIds = new Set(sessions.map((s: any) => s.id));
      const scopedRecounts = recountRowsAll.filter((r: any) => scopedSessionIds.has(r.sessionId));
      const countItemIds = scopedRecounts.map((r: any) => r.sessionItemId);
      const recountItems =
        countItemIds.length > 0
          ? await tx.select().from(stockCountItems).where(inArray(stockCountItems.id, countItemIds))
          : [];
      const countItemMap = new Map<string, any>(recountItems.map((i: any) => [i.id, i]));

      const enrichedRecounts = scopedRecounts.map((r: any) => {
        const ci = countItemMap.get(r.sessionItemId);
        const prod = ci ? prodMap.get(ci.productId) : null;
        const batch = ci ? batchMap.get(ci.batchId) : null;
        return {
          ...r,
          sessionNumber: sessionMap.get(r.sessionId)?.sessionNumber || '',
          sku: prod?.sku || '',
          productName: prod?.name || '',
          batchNumber: batch?.batchNumber || '',
        };
      });

      // Live batch stock matrix for session builder (batch selection)
      const balByBatch = new Map<string, any>();
      for (const bal of balRows) {
        balByBatch.set(`${bal.warehouseId}:${bal.batchId}`, bal);
      }
      const today = todayIsoPKT();
      const enrichedBatches = batchRows
        .filter((b: any) => whIds.has(b.warehouseId))
        .map((b: any) => {
          const prod = prodMap.get(b.productId);
          const bal = balByBatch.get(`${b.warehouseId}:${b.id}`);
          return {
            id: b.id,
            warehouseId: b.warehouseId,
            productId: b.productId,
            sku: prod?.sku || '',
            productName: prod?.name || '',
            batchNumber: b.batchNumber,
            expiryDate: b.expiryDate,
            isExpired: Boolean(b.expiryDate && String(b.expiryDate).slice(0, 10) < today),
            availableQty: Number(bal?.availableQty || 0),
            reservedQty: Number(bal?.reservedQty || 0),
            damagedQty: Number(bal?.damagedQty || 0),
          };
        });

      const activeLockedCount = sessions.filter((s: any) => s.isStockLocked).length;
      const pendingApprovalCount = sessions.filter((s: any) => s.status === 'PENDING_APPROVAL').length;
      const totalShortageQty = round3(sessions.reduce((s: number, x: any) => s + Number(x.shortageQtyTotal || 0), 0));
      const totalExcessQty = round3(sessions.reduce((s: number, x: any) => s + Number(x.excessQtyTotal || 0), 0));
      const totalDamagedQty = round3(sessions.reduce((s: number, x: any) => s + Number(x.damagedQtyTotal || 0), 0));
      const totalExpiredQty = round3(sessions.reduce((s: number, x: any) => s + Number(x.expiredQtyTotal || 0), 0));
      const netVarianceValue = round2(sessions.reduce((s: number, x: any) => s + Number(x.netVarianceValue || 0), 0));

      return {
        policy,
        warehouses: whRows,
        zones: zoneRows.filter((z: any) => whIds.has(z.warehouseId)),
        bins: binRows.filter((b: any) => whIds.has(b.warehouseId)),
        products: prodRows.map((p: any) => ({
          id: p.id,
          sku: p.sku,
          name: p.name,
          unitName: unitMap.get(p.baseUnitId)?.shortCode || 'PCS',
          purchasePrice: Number(p.purchasePrice || 0),
        })),
        batches: enrichedBatches,
        sessions: enrichedSessions,
        vouchers: enrichedVouchers,
        recounts: enrichedRecounts,
        auditTrail: auditRowsAll.filter((a: any) => !effectiveBranchId || !a.branchId || a.branchId === effectiveBranchId),
        summary: {
          totalSessions: sessions.length,
          activeLockedCount,
          pendingApprovalCount,
          adjustedVouchersCount: vouchers.length,
          totalShortageQty,
          totalExcessQty,
          totalDamagedQty,
          totalExpiredQty,
          netVarianceValue,
        },
      };
    });

    res.json(payload);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load stock count overview.');
  }
});

// 2. Update Stock Count Policy & Material Variance Thresholds
router.put('/stock-count/policy', requirePermission('stock_count', 'edit'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      materialVarianceQtyThreshold: z.coerce.number().min(0),
      materialVariancePctThreshold: z.coerce.number().min(0).max(100),
      materialVarianceValueThreshold: z.coerce.number().min(0),
      requireDualApprovalForMaterial: z.boolean(),
      defaultLockMode: z.enum(['LOCKED', 'SAFE_RECONCILE']),
      autoPostAccounting: z.boolean(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const updated = await withTenantTx(tenant, async (tx) => {
      return await updateStockCountPolicy(tx, {
        companyId: tenant.companyId,
        userId: tenant.userId,
        userEmail: tenant.email,
        ...parsed.data,
      });
    });
    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Failed to update stock count policy.');
  }
});

// 3. Variance & Exception Report (Shortage, Excess, Damaged, Expired)
router.get('/stock-count/reports/variance', requirePermission('stock_count', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const cid = tenant.companyId;
    const branchScoped = isBranchScopedRole(tenant);
    const warehouseFilter = typeof req.query.warehouseId === 'string' && req.query.warehouseId ? req.query.warehouseId : undefined;
    const varianceFilter = typeof req.query.varianceType === 'string' && req.query.varianceType ? req.query.varianceType : undefined;

    const report = await withTenantTx(tenant, async (tx) => {
      const [sessions, items, prodRows, batchRows, whRows, voucherRows] = await Promise.all([
        tx.select().from(stockCountSessions).where(eq(stockCountSessions.companyId, cid)).orderBy(desc(stockCountSessions.countDate)),
        tx.select().from(stockCountItems).where(eq(stockCountItems.companyId, cid)),
        tx.select().from(products).where(eq(products.companyId, cid)),
        tx.select().from(stockBatches).where(eq(stockBatches.companyId, cid)),
        tx.select().from(warehouses).where(eq(warehouses.companyId, cid)),
        tx.select().from(stockAdjustmentVouchers).where(eq(stockAdjustmentVouchers.companyId, cid)),
      ]);

      const scopedSessions = sessions.filter((s: any) => {
        if (branchScoped && tenant.branchId && s.branchId !== tenant.branchId) return false;
        if (warehouseFilter && s.warehouseId !== warehouseFilter) return false;
        return true;
      });
      const sessionMap = new Map<string, any>(scopedSessions.map((s: any) => [s.id, s]));
      const prodMap = new Map<string, any>(prodRows.map((p: any) => [p.id, p]));
      const batchMap = new Map<string, any>(batchRows.map((b: any) => [b.id, b]));
      const whMap = new Map<string, any>(whRows.map((w: any) => [w.id, w]));
      const voucherBySession = new Map<string, any>(voucherRows.map((v: any) => [v.sessionId, v]));

      const countedItems = items.filter((i: any) => sessionMap.has(i.sessionId) && i.physicalGoodQty !== null);
      const exceptionRows = countedItems
        .filter((i: any) => {
          const hasVar =
            Number(i.shortageQty) > 0 ||
            Number(i.excessQty) > 0 ||
            Number(i.damagedFoundQty) > 0 ||
            Number(i.expiredFoundQty) > 0;
          if (!hasVar) return false;
          if (!varianceFilter || varianceFilter === 'ALL') return true;
          if (varianceFilter === 'SHORTAGE') return Number(i.shortageQty) > 0;
          if (varianceFilter === 'EXCESS') return Number(i.excessQty) > 0;
          if (varianceFilter === 'DAMAGED') return Number(i.damagedFoundQty) > 0;
          if (varianceFilter === 'EXPIRED') return Number(i.expiredFoundQty) > 0;
          if (varianceFilter === 'MATERIAL') return Boolean(i.isMaterialVariance);
          return true;
        })
        .map((i: any) => {
          const sess = sessionMap.get(i.sessionId);
          const prod = prodMap.get(i.productId);
          const batch = batchMap.get(i.batchId);
          const wh = whMap.get(i.warehouseId);
          const v = voucherBySession.get(i.sessionId);
          return {
            itemId: i.id,
            sessionId: i.sessionId,
            sessionNumber: sess?.sessionNumber || '',
            sessionStatus: sess?.status || '',
            countDate: sess?.countDate || '',
            warehouseId: i.warehouseId,
            warehouseName: wh?.name || '',
            productId: i.productId,
            sku: prod?.sku || '',
            productName: prod?.name || '',
            batchId: i.batchId,
            batchNumber: batch?.batchNumber || '',
            expiryDate: batch?.expiryDate || null,
            isBatchExpired: Boolean(i.isBatchExpired),
            systemQty: Number(i.systemQty),
            physicalGoodQty: Number(i.physicalGoodQty || 0),
            damagedFoundQty: Number(i.damagedFoundQty || 0),
            expiredFoundQty: Number(i.expiredFoundQty || 0),
            shortageQty: Number(i.shortageQty || 0),
            excessQty: Number(i.excessQty || 0),
            shortageValue: Number(i.shortageValue || 0),
            excessValue: Number(i.excessValue || 0),
            damagedValue: Number(i.damagedValue || 0),
            expiredValue: Number(i.expiredValue || 0),
            netVarianceValue: Number(i.netVarianceValue || 0),
            varianceType: i.varianceType,
            isMaterialVariance: Boolean(i.isMaterialVariance),
            voucherNumber: v?.voucherNumber || null,
          };
        });

      const matchedLines = countedItems.filter((i: any) => i.varianceType === 'MATCHED').length;
      const accuracyPct = countedItems.length > 0 ? round2((matchedLines / countedItems.length) * 100) : 100;

      return {
        totalCountedLines: countedItems.length,
        matchedLines,
        varianceLines: exceptionRows.length,
        accuracyPct,
        shortageQty: round3(exceptionRows.reduce((s: number, r: any) => s + r.shortageQty, 0)),
        excessQty: round3(exceptionRows.reduce((s: number, r: any) => s + r.excessQty, 0)),
        damagedQty: round3(exceptionRows.reduce((s: number, r: any) => s + r.damagedFoundQty, 0)),
        expiredQty: round3(exceptionRows.reduce((s: number, r: any) => s + r.expiredFoundQty, 0)),
        shortageValue: round2(exceptionRows.reduce((s: number, r: any) => s + r.shortageValue, 0)),
        excessValue: round2(exceptionRows.reduce((s: number, r: any) => s + r.excessValue, 0)),
        damagedValue: round2(exceptionRows.reduce((s: number, r: any) => s + r.damagedValue, 0)),
        expiredValue: round2(exceptionRows.reduce((s: number, r: any) => s + r.expiredValue, 0)),
        netVarianceValue: round2(exceptionRows.reduce((s: number, r: any) => s + r.netVarianceValue, 0)),
        rows: exceptionRows,
      };
    });

    res.json(report);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load stock variance report.');
  }
});

// 4. Full Session Detail (Count Sheet, Recounts, Voucher & Items, Audit Trail)
router.get('/stock-count/sessions/:id', requirePermission('stock_count', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const sessionId = req.params.id;
    const cid = tenant.companyId;

    const detail = await withTenantTx(tenant, async (tx) => {
      const session = await assertCompanyRecord<any>(tx, stockCountSessions, sessionId, cid, 'Stock count session');
      assertBranchAccess(tenant, session.branchId, 'stock count session');

      const [wh, branch, items, prodRows, unitRows, batchRows, binRows, zoneRows, recounts, voucherRows, auditRows] =
        await Promise.all([
          tx.select().from(warehouses).where(eq(warehouses.id, session.warehouseId)).limit(1),
          tx.select().from(branches).where(eq(branches.id, session.branchId)).limit(1),
          tx
            .select()
            .from(stockCountItems)
            .where(and(eq(stockCountItems.sessionId, session.id), eq(stockCountItems.companyId, cid)))
            .orderBy(asc(stockCountItems.lineNumber)),
          tx.select().from(products).where(eq(products.companyId, cid)),
          tx.select().from(productUnits).where(eq(productUnits.companyId, cid)),
          tx.select().from(stockBatches).where(and(eq(stockBatches.companyId, cid), eq(stockBatches.warehouseId, session.warehouseId))),
          tx.select().from(warehouseBins).where(and(eq(warehouseBins.companyId, cid), eq(warehouseBins.warehouseId, session.warehouseId))),
          tx.select().from(warehouseZones).where(and(eq(warehouseZones.companyId, cid), eq(warehouseZones.warehouseId, session.warehouseId))),
          tx
            .select()
            .from(stockCountRecounts)
            .where(and(eq(stockCountRecounts.companyId, cid), eq(stockCountRecounts.sessionId, session.id)))
            .orderBy(desc(stockCountRecounts.roundNo), desc(stockCountRecounts.requestedAt)),
          tx
            .select()
            .from(stockAdjustmentVouchers)
            .where(and(eq(stockAdjustmentVouchers.companyId, cid), eq(stockAdjustmentVouchers.sessionId, session.id)))
            .limit(1),
          tx
            .select()
            .from(auditLogs)
            .where(and(eq(auditLogs.companyId, cid), eq(auditLogs.entityId, session.id)))
            .orderBy(desc(auditLogs.createdAt)),
        ]);

      const prodMap = new Map<string, any>(prodRows.map((p: any) => [p.id, p]));
      const unitMap = new Map<string, any>(unitRows.map((u: any) => [u.id, u]));
      const batchMap = new Map<string, any>(batchRows.map((b: any) => [b.id, b]));
      const binMap = new Map<string, any>(binRows.map((b: any) => [b.id, b]));
      const zoneMap = new Map<string, any>(zoneRows.map((z: any) => [z.id, z]));

      const enrichedItems = items.map((item: any) => {
        const prod = prodMap.get(item.productId);
        const batch = batchMap.get(item.batchId);
        const bin = item.binId ? binMap.get(item.binId) : null;
        const zone = bin ? zoneMap.get(bin.zoneId) : null;
        return {
          ...item,
          sku: prod?.sku || '',
          productName: prod?.name || '',
          unitCode: unitMap.get(prod?.baseUnitId)?.shortCode || 'PCS',
          batchNumber: batch?.batchNumber || '',
          mfgDate: batch?.mfgDate || null,
          expiryDate: batch?.expiryDate || null,
          binCode: bin?.binCode || null,
          zoneName: zone?.name || null,
        };
      });

      const voucher = voucherRows[0] || null;
      let voucherItems: any[] = [];
      let journalVoucherNumber: string | null = null;
      if (voucher) {
        const rawVItems = await tx
          .select()
          .from(stockAdjustmentVoucherItems)
          .where(and(eq(stockAdjustmentVoucherItems.companyId, cid), eq(stockAdjustmentVoucherItems.voucherId, voucher.id)));
        voucherItems = rawVItems.map((vi: any) => {
          const prod = prodMap.get(vi.productId);
          const batch = batchMap.get(vi.batchId);
          return {
            ...vi,
            sku: prod?.sku || '',
            productName: prod?.name || '',
            batchNumber: batch?.batchNumber || '',
          };
        });
        if (voucher.journalEntryId) {
          const [je] = await tx
            .select({ voucherNumber: journalEntries.voucherNumber })
            .from(journalEntries)
            .where(eq(journalEntries.id, voucher.journalEntryId))
            .limit(1);
          journalVoucherNumber = je?.voucherNumber || null;
        }
      }

      const itemById = new Map<string, any>(enrichedItems.map((i: any) => [i.id, i]));
      const enrichedRecounts = recounts.map((r: any) => ({
        ...r,
        sku: itemById.get(r.sessionItemId)?.sku || '',
        productName: itemById.get(r.sessionItemId)?.productName || '',
        batchNumber: itemById.get(r.sessionItemId)?.batchNumber || '',
      }));

      return {
        session: {
          ...session,
          warehouseName: wh[0]?.name || '',
          warehouseCode: wh[0]?.code || '',
          branchName: branch[0]?.name || '',
        },
        items: enrichedItems,
        recounts: enrichedRecounts,
        voucher: voucher ? { ...voucher, journalVoucherNumber } : null,
        voucherItems,
        auditLogs: auditRows,
      };
    });

    res.json(detail);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load stock count session detail.');
  }
});

// 5. Create Stock Count Session
router.post('/stock-count/sessions', requirePermission('stock_count', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      warehouseId: z.string().uuid(),
      title: z.string().min(3).max(160),
      countDate: z.string().regex(DATE_RE, 'Count date must be YYYY-MM-DD').default(todayIsoPKT()),
      countScope: z.enum(['FULL_WAREHOUSE', 'PRODUCT_SELECTION', 'BATCH_SELECTION', 'ZONE_BIN']).default('FULL_WAREHOUSE'),
      countLockMode: z.enum(['LOCKED', 'SAFE_RECONCILE']).optional(),
      selectedProductIds: z.array(z.string().uuid()).optional(),
      selectedBatchIds: z.array(z.string().uuid()).optional(),
      selectedZoneId: z.string().uuid().optional().nullable(),
      startImmediately: z.boolean().optional().default(true),
      notes: z.string().max(500).optional().nullable(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const result = await withTenantTx(tenant, async (tx) => {
      const wh = await assertCompanyRecord<any>(tx, warehouses, d.warehouseId, tenant.companyId, 'Warehouse');
      assertBranchAccess(tenant, wh.branchId, 'stock count session');
      return await createStockCountSession(tx, {
        companyId: tenant.companyId,
        warehouseId: d.warehouseId,
        title: d.title,
        countDate: d.countDate,
        countScope: d.countScope,
        countLockMode: d.countLockMode,
        selectedProductIds: d.selectedProductIds,
        selectedBatchIds: d.selectedBatchIds,
        selectedZoneId: d.selectedZoneId,
        startImmediately: d.startImmediately,
        notes: d.notes,
        userId: tenant.userId,
        userEmail: tenant.email,
      });
    });

    res.status(201).json(result);
  } catch (error) {
    sendRouteError(res, error, 'Failed to create stock count session.');
  }
});

// 6. Start Session (DRAFT -> IN_PROGRESS + Refresh System Snapshot + Activate Lock Mode)
router.post('/stock-count/sessions/:id/start', requirePermission('stock_count', 'edit'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      countLockMode: z.enum(['LOCKED', 'SAFE_RECONCILE']).optional(),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const updated = await withTenantTx(tenant, async (tx) => {
      const existing = await assertCompanyRecord<any>(tx, stockCountSessions, req.params.id, tenant.companyId, 'Stock count session');
      assertBranchAccess(tenant, existing.branchId, 'stock count session');
      return await startStockCountSession(tx, {
        companyId: tenant.companyId,
        sessionId: existing.id,
        countLockMode: parsed.data.countLockMode,
        userId: tenant.userId,
        userEmail: tenant.email,
      });
    });

    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Failed to start stock count session.');
  }
});

// 7. Toggle Stock Lock / Safe Reconcile Mode
router.post('/stock-count/sessions/:id/toggle-lock', requireAnyPermission('stock_count', ['edit', 'approve']), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      lockStock: z.boolean(),
      reason: z.string().min(3).max(300),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const updated = await withTenantTx(tenant, async (tx) => {
      const existing = await assertCompanyRecord<any>(tx, stockCountSessions, req.params.id, tenant.companyId, 'Stock count session');
      assertBranchAccess(tenant, existing.branchId, 'stock count session');
      return await toggleStockCountLock(tx, {
        companyId: tenant.companyId,
        sessionId: existing.id,
        lockStock: parsed.data.lockStock,
        reason: parsed.data.reason,
        userId: tenant.userId,
        userEmail: tenant.email,
      });
    });

    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Failed to update stock count lock state.');
  }
});

// 8. Record Physical Counts (Good, Damaged, Expired Qty -> Variance & Material Check)
router.post('/stock-count/sessions/:id/counts', requireAnyPermission('stock_count', ['create', 'edit']), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      items: z
        .array(
          z.object({
            itemId: z.string().uuid(),
            physicalGoodQty: z.coerce.number().min(0),
            damagedFoundQty: z.coerce.number().min(0).optional().default(0),
            expiredFoundQty: z.coerce.number().min(0).optional().default(0),
            notes: z.string().max(300).optional().nullable(),
          })
        )
        .min(1),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const result = await withTenantTx(tenant, async (tx) => {
      const existing = await assertCompanyRecord<any>(tx, stockCountSessions, req.params.id, tenant.companyId, 'Stock count session');
      assertBranchAccess(tenant, existing.branchId, 'stock count session');
      return await recordPhysicalCounts(tx, {
        companyId: tenant.companyId,
        sessionId: existing.id,
        items: parsed.data.items,
        userId: tenant.userId,
        userEmail: tenant.email,
      });
    });

    res.json(result);
  } catch (error) {
    sendRouteError(res, error, 'Failed to save physical count quantities.');
  }
});

// 9. Request Recount (Line-specific or all variance lines)
router.post('/stock-count/sessions/:id/recount', requireAnyPermission('stock_count', ['edit', 'approve']), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      itemIds: z.array(z.string().uuid()).optional(),
      reason: z.string().min(3).max(400),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const result = await withTenantTx(tenant, async (tx) => {
      const existing = await assertCompanyRecord<any>(tx, stockCountSessions, req.params.id, tenant.companyId, 'Stock count session');
      assertBranchAccess(tenant, existing.branchId, 'stock count session');
      return await requestStockRecount(tx, {
        companyId: tenant.companyId,
        sessionId: existing.id,
        itemIds: parsed.data.itemIds,
        reason: parsed.data.reason,
        userId: tenant.userId,
        userEmail: tenant.email,
      });
    });

    res.json(result);
  } catch (error) {
    sendRouteError(res, error, 'Failed to trigger stock recount.');
  }
});

// 10. Submit Count Sheet for Authorization
router.post('/stock-count/sessions/:id/submit', requireAnyPermission('stock_count', ['create', 'edit']), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      notes: z.string().max(400).optional().nullable(),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const updated = await withTenantTx(tenant, async (tx) => {
      const existing = await assertCompanyRecord<any>(tx, stockCountSessions, req.params.id, tenant.companyId, 'Stock count session');
      assertBranchAccess(tenant, existing.branchId, 'stock count session');
      return await submitSessionForApproval(tx, {
        companyId: tenant.companyId,
        sessionId: existing.id,
        notes: parsed.data.notes,
        userId: tenant.userId,
        userEmail: tenant.email,
      });
    });

    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Failed to submit stock count session for approval.');
  }
});

// 11. Authorize / Approve Stock Count Session (Enforces Dual-Approval on Material Variance)
router.post('/stock-count/sessions/:id/approve', requirePermission('stock_count', 'approve'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      approvalNotes: z.string().max(400).optional().nullable(),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const updated = await withTenantTx(tenant, async (tx) => {
      const existing = await assertCompanyRecord<any>(tx, stockCountSessions, req.params.id, tenant.companyId, 'Stock count session');
      assertBranchAccess(tenant, existing.branchId, 'stock count session');
      return await approveStockCountSession(tx, {
        companyId: tenant.companyId,
        sessionId: existing.id,
        approvalNotes: parsed.data.approvalNotes,
        userId: tenant.userId,
        userEmail: tenant.email,
        isSuperAdmin: tenant.isSuperAdmin,
      });
    });

    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Failed to approve stock count session.');
  }
});

// 12. Reject Stock Count Session & Release Lock
router.post('/stock-count/sessions/:id/reject', requirePermission('stock_count', 'reject'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      reason: z.string().min(3).max(400).default('Rejected during variance verification'),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const updated = await withTenantTx(tenant, async (tx) => {
      const existing = await assertCompanyRecord<any>(tx, stockCountSessions, req.params.id, tenant.companyId, 'Stock count session');
      assertBranchAccess(tenant, existing.branchId, 'stock count session');
      return await rejectStockCountSession(tx, {
        companyId: tenant.companyId,
        sessionId: existing.id,
        reason: parsed.data.reason,
        userId: tenant.userId,
        userEmail: tenant.email,
      });
    });

    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Failed to reject stock count session.');
  }
});

// 13. Cancel Session & Release Lock
router.post('/stock-count/sessions/:id/cancel', requirePermission('stock_count', 'edit'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      reason: z.string().min(3).max(400).default('Cancelled by warehouse operator'),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const updated = await withTenantTx(tenant, async (tx) => {
      const existing = await assertCompanyRecord<any>(tx, stockCountSessions, req.params.id, tenant.companyId, 'Stock count session');
      assertBranchAccess(tenant, existing.branchId, 'stock count session');
      return await cancelStockCountSession(tx, {
        companyId: tenant.companyId,
        sessionId: existing.id,
        reason: parsed.data.reason,
        userId: tenant.userId,
        userEmail: tenant.email,
      });
    });

    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Failed to cancel stock count session.');
  }
});

// 14. Post Approved Stock Adjustment Voucher (Creates Stock Movements + GL Entry + Releases Lock)
router.post('/stock-count/sessions/:id/post-adjustment', requireAnyPermission('stock_count', ['edit', 'approve']), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      voucherDate: z.string().regex(DATE_RE).optional(),
      notes: z.string().max(400).optional().nullable(),
      idempotencyKey: z.string().min(4).max(120).optional().nullable(),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const result = await withTenantTx(tenant, async (tx) => {
      const existing = await assertCompanyRecord<any>(tx, stockCountSessions, req.params.id, tenant.companyId, 'Stock count session');
      assertBranchAccess(tenant, existing.branchId, 'stock count session');
      return await postStockAdjustmentVoucher(tx, {
        companyId: tenant.companyId,
        sessionId: existing.id,
        voucherDate: parsed.data.voucherDate,
        notes: parsed.data.notes,
        idempotencyKey: parsed.data.idempotencyKey,
        userId: tenant.userId,
        userEmail: tenant.email,
      });
    });

    res.status(result.deduplicated ? 200 : 201).json(result);
  } catch (error) {
    sendRouteError(res, error, 'Failed to post stock adjustment voucher.');
  }
});

export default router;
