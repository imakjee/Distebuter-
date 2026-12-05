import crypto from 'crypto';
import { Router } from 'express';
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  mobileSyncLogs,
  receipts,
  recoveryTargets,
  salesChannelTargets,
  salesInvoices,
  salesmanActivityLogs,
  salesmanVisits,
  salesmen,
  salesOrders,
} from '../../db/schema.ts';
import { AuthRequest, requirePermission, writeAuditLog } from '../../middleware/auth.ts';
import { round2 } from '../../lib/pk-validators.ts';
import { todayIsoPKT } from '../services/credit-control.service.ts';
import {
  getEnrichedMobileSyncBundle,
  getMobileCatalogueSync,
  getMobilePricesSync,
  getMobileSchemesSync,
  processCustomerGpsUpdate,
  processOfflineCollectionWithValidation,
  processOfflineOrderWithValidation,
  processUnifiedBatchSync,
  resolveCallerSalesman,
} from '../services/mobile-salesman-sync.service.ts';
import {
  assertMobileSalesmanRole,
  HttpError,
  isBranchScopedRole,
  sendRouteError,
  withTenantTx,
} from '../services/tenant-guard.ts';

const router = Router();

router.use('/mobile/salesman', (req: AuthRequest, res, next) => {
  try {
    if (!req.tenant) return res.status(401).json({ error: 'Unauthorized' });
    assertMobileSalesmanRole(req.tenant);
    next();
  } catch (err) {
    sendRouteError(res, err, 'Forbidden');
  }
});

// ============================================================================
// 1. CATALOGUE, PRICES, SCHEMES & UNIFIED SYNC BUNDLE
// ============================================================================

router.get('/mobile/salesman/sync-bundle', requirePermission('sales', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const updatedSince = req.query.updatedSince as string | undefined;
    const deviceId = req.query.deviceId as string | undefined;
    const appVersion = req.query.appVersion as string | undefined;

    const bundle = await withTenantTx(tenant, async (tx) => {
      return await getEnrichedMobileSyncBundle(tx, tenant, { updatedSince, deviceId, appVersion });
    });
    res.json(bundle);
  } catch (error) {
    sendRouteError(res, error, 'Failed to sync mobile salesman bundle.');
  }
});

router.get('/mobile/salesman/catalogue', requirePermission('sales', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const updatedSince = req.query.updatedSince as string | undefined;
    const data = await withTenantTx(tenant, async (tx) => {
      await resolveCallerSalesman(tx, tenant);
      return await getMobileCatalogueSync(tx, tenant, updatedSince);
    });
    res.json(data);
  } catch (error) {
    sendRouteError(res, error, 'Failed to synchronize mobile catalogue.');
  }
});

router.get('/mobile/salesman/prices', requirePermission('sales', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const data = await withTenantTx(tenant, async (tx) => {
      await resolveCallerSalesman(tx, tenant);
      return await getMobilePricesSync(tx, tenant);
    });
    res.json(data);
  } catch (error) {
    sendRouteError(res, error, 'Failed to synchronize mobile price lists.');
  }
});

router.get('/mobile/salesman/schemes', requirePermission('sales', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const data = await withTenantTx(tenant, async (tx) => {
      await resolveCallerSalesman(tx, tenant);
      return await getMobileSchemesSync(tx, tenant);
    });
    res.json(data);
  } catch (error) {
    sendRouteError(res, error, 'Failed to synchronize mobile schemes.');
  }
});

// ============================================================================
// 2. CUSTOMER GPS RECORDS
// ============================================================================

router.post('/mobile/salesman/customers/:customerId/gps', requirePermission('customers', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      salesmanId: z.string().uuid().optional(),
      gpsLat: z.coerce.number().min(-90).max(90),
      gpsLng: z.coerce.number().min(-180).max(180),
      isMockGps: z.boolean().default(false),
      forceUpdate: z.boolean().default(false),
      recordedAt: z.string().optional(),
      deviceId: z.string().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const result = await withTenantTx(tenant, async (tx) => {
      const gpsRes = await processCustomerGpsUpdate(tx, tenant, {
        customerId: String(req.params.customerId),
        salesmanId: d.salesmanId,
        gpsLat: d.gpsLat,
        gpsLng: d.gpsLng,
        isMockGps: d.isMockGps,
        forceUpdate: d.forceUpdate,
        recordedAt: d.recordedAt,
      });

      await tx.insert(mobileSyncLogs).values({
        companyId: tenant.companyId,
        branchId: gpsRes.branchId ?? tenant.branchId ?? null,
        salesmanId: gpsRes.salesmanId ?? d.salesmanId ?? null,
        userId: tenant.userId,
        syncBatchId: `GPS-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
        deviceId: d.deviceId ?? null,
        syncType: 'GPS_UPDATE',
        status: gpsRes.status === 'SYNCED' ? 'COMPLETED' : 'PARTIAL_CONFLICT',
        totalItems: 1,
        syncedCount: gpsRes.status === 'SYNCED' ? 1 : 0,
        conflictCount: gpsRes.status === 'CONFLICT' ? 1 : 0,
        rejectedCount: gpsRes.status === 'REJECTED' ? 1 : 0,
        itemResults: [{ entity: 'CUSTOMER_GPS', customerId: req.params.customerId, ...gpsRes }],
      });

      return gpsRes;
    });

    if (result.status === 'REJECTED') {
      return res.status(400).json({ error: result.conflictReason, ...result });
    }
    if (result.status === 'CONFLICT') {
      return res.status(409).json({ error: result.conflictReason, conflict: true, ...result });
    }

    await writeAuditLog({
      tenant,
      entityType: 'CUSTOMER_GPS',
      entityId: String(req.params.customerId),
      action: 'UPDATE_GPS',
      newValues: { gpsLat: d.gpsLat, gpsLng: d.gpsLng },
    });

    res.json(result);
  } catch (error) {
    sendRouteError(res, error, 'Failed to update customer GPS coordinates.');
  }
});

// ============================================================================
// 3. SINGLE OFFLINE ORDER & OFFLINE COLLECTION (Backwards-Compatible + Validated)
// ============================================================================

router.post('/mobile/salesman/offline-order', requirePermission('sales', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      idempotencyKey: z.string().min(6),
      salesmanId: z.string().uuid(),
      customerId: z.string().uuid(),
      branchId: z.string().uuid(),
      warehouseId: z.string().uuid(),
      saleType: z.enum(['CASH', 'CREDIT']).default('CREDIT'),
      requestedSchemeIds: z.array(z.string().uuid()).optional(),
      applyAutoSchemes: z.boolean().optional().default(true),
      clientExpectedNetTotal: z.coerce.number().optional(),
      conflictPolicy: z.enum(['SERVER_AUTHORITATIVE', 'REJECT_ON_MISMATCH']).default('SERVER_AUTHORITATIVE'),
      useServerPricing: z.boolean().default(false),
      deviceId: z.string().optional(),
      items: z
        .array(
          z.object({
            productId: z.string().uuid(),
            unitId: z.string().uuid(),
            qty: z.coerce.number().positive(),
            unitPrice: z.coerce.number().positive().optional(),
          })
        )
        .min(1),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const result = await withTenantTx(tenant, async (tx) => {
      const resOrd = await processOfflineOrderWithValidation(tx, tenant, d);

      await tx
        .insert(mobileSyncLogs)
        .values({
          companyId: tenant.companyId,
          branchId: d.branchId,
          salesmanId: d.salesmanId,
          userId: tenant.userId,
          syncBatchId: `ORD-${d.idempotencyKey}`,
          deviceId: d.deviceId ?? null,
          syncType: 'OFFLINE_ORDER',
          status: resOrd.status === 'CONFLICT' ? 'PARTIAL_CONFLICT' : 'COMPLETED',
          totalItems: 1,
          syncedCount: resOrd.status === 'SYNCED' ? 1 : 0,
          deduplicatedCount: resOrd.status === 'DEDUPLICATED' ? 1 : 0,
          conflictCount: resOrd.status === 'CONFLICT' ? 1 : 0,
          itemResults: [{ entity: 'ORDER', idempotencyKey: d.idempotencyKey, status: resOrd.status }],
        })
        .onConflictDoNothing();

      return resOrd;
    });

    if (result.status === 'CONFLICT') {
      return res.status(409).json({ error: result.conflictReason, conflict: true, ...result });
    }
    res.status(result.deduplicated ? 200 : 201).json(result);
  } catch (error) {
    sendRouteError(res, error, 'Offline order sync failed.');
  }
});

router.post('/mobile/salesman/collections', requirePermission('sales', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      idempotencyKey: z.string().min(6),
      salesmanId: z.string().uuid(),
      customerId: z.string().uuid(),
      accountId: z.string().uuid(),
      paymentMethod: z.enum(['CASH', 'BANK_TRANSFER', 'CHEQUE', 'ONLINE']).default('CASH'),
      amount: z.coerce.number().positive(),
      receiptDate: z.string(),
      referenceNo: z.string().optional(),
      salesInvoiceId: z.string().uuid().optional(),
      deviceId: z.string().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const result = await withTenantTx(tenant, async (tx) => {
      const colRes = await processOfflineCollectionWithValidation(tx, tenant, d);

      await tx
        .insert(mobileSyncLogs)
        .values({
          companyId: tenant.companyId,
          branchId: tenant.branchId ?? null,
          salesmanId: d.salesmanId,
          userId: tenant.userId,
          syncBatchId: `COL-${d.idempotencyKey}`,
          deviceId: d.deviceId ?? null,
          syncType: 'OFFLINE_COLLECTION',
          status: 'COMPLETED',
          totalItems: 1,
          syncedCount: colRes.status === 'SYNCED' ? 1 : 0,
          deduplicatedCount: colRes.status === 'DEDUPLICATED' ? 1 : 0,
          itemResults: [{ entity: 'COLLECTION', idempotencyKey: d.idempotencyKey, status: colRes.status }],
        })
        .onConflictDoNothing();

      return colRes;
    });

    res.status(result.deduplicated ? 200 : 201).json(result);
  } catch (error) {
    sendRouteError(res, error, 'Field collection sync failed.');
  }
});

// ============================================================================
// 4. UNIFIED BATCH OFFLINE SYNC ENDPOINT (Backwards-Compatible + Retry/Conflict)
// ============================================================================

const batchSyncSchema = z.object({
  syncBatchId: z.string().min(4).optional(),
  deviceId: z.string().optional(),
  appVersion: z.string().optional(),
  clientSyncedAt: z.string().optional(),
  conflictPolicy: z.enum(['SERVER_AUTHORITATIVE', 'REJECT_ON_MISMATCH']).default('SERVER_AUTHORITATIVE'),
  visits: z
    .array(
      z.object({
        idempotencyKey: z.string().min(6),
        salesmanId: z.string().uuid(),
        customerId: z.string().uuid(),
        routeId: z.string().uuid().optional().nullable(),
        beatId: z.string().uuid().optional().nullable(),
        checkInAt: z.string(),
        checkOutAt: z.string().optional().nullable(),
        gpsLat: z.coerce.number().min(-90).max(90),
        gpsLng: z.coerce.number().min(-180).max(180),
        checkOutGpsLat: z.coerce.number().min(-90).max(90).optional().nullable(),
        checkOutGpsLng: z.coerce.number().min(-180).max(180).optional().nullable(),
        durationSeconds: z.number().int().min(0).optional(),
        isProductive: z.boolean().default(false),
        visitOutcome: z.string().default('ORDER_BOOKED'),
        nonProductiveReason: z.string().optional().nullable(),
        notes: z.string().optional().nullable(),
        isMockGps: z.boolean().default(false),
      })
    )
    .default([]),
  breadcrumbs: z
    .array(
      z.object({
        salesmanId: z.string().uuid(),
        routeId: z.string().uuid().optional().nullable(),
        eventType: z.string().default('BREADCRUMB'),
        gpsLat: z.coerce.number().min(-90).max(90),
        gpsLng: z.coerce.number().min(-180).max(180),
        recordedAt: z.string(),
      })
    )
    .default([]),
  orders: z
    .array(
      z.object({
        idempotencyKey: z.string().min(6),
        salesmanId: z.string().uuid(),
        customerId: z.string().uuid(),
        branchId: z.string().uuid(),
        warehouseId: z.string().uuid(),
        saleType: z.enum(['CASH', 'CREDIT']).default('CREDIT'),
        requestedSchemeIds: z.array(z.string().uuid()).optional(),
        applyAutoSchemes: z.boolean().optional().default(true),
        clientExpectedNetTotal: z.coerce.number().optional(),
        conflictPolicy: z.enum(['SERVER_AUTHORITATIVE', 'REJECT_ON_MISMATCH']).optional(),
        useServerPricing: z.boolean().optional().default(false),
        orderDate: z.string().optional(),
        items: z
          .array(
            z.object({
              productId: z.string().uuid(),
              unitId: z.string().uuid(),
              qty: z.coerce.number().positive(),
              unitPrice: z.coerce.number().positive().optional(),
            })
          )
          .min(1),
      })
    )
    .default([]),
  collections: z
    .array(
      z.object({
        idempotencyKey: z.string().min(6),
        salesmanId: z.string().uuid(),
        customerId: z.string().uuid(),
        accountId: z.string().uuid(),
        paymentMethod: z.enum(['CASH', 'BANK_TRANSFER', 'CHEQUE', 'ONLINE']).default('CASH'),
        amount: z.coerce.number().positive(),
        receiptDate: z.string(),
        referenceNo: z.string().optional(),
        salesInvoiceId: z.string().uuid().optional(),
      })
    )
    .default([]),
  customerGpsUpdates: z
    .array(
      z.object({
        customerId: z.string().uuid(),
        salesmanId: z.string().uuid().optional(),
        gpsLat: z.coerce.number().min(-90).max(90),
        gpsLng: z.coerce.number().min(-180).max(180),
        isMockGps: z.boolean().default(false),
        forceUpdate: z.boolean().default(false),
        recordedAt: z.string().optional(),
      })
    )
    .default([]),
});

async function handleBatchSync(req: AuthRequest, res: any) {
  try {
    const tenant = req.tenant!;
    const parsed = batchSyncSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const syncReport = await withTenantTx(tenant, async (tx) => {
      return await processUnifiedBatchSync(tx, tenant, parsed.data);
    });

    await writeAuditLog({
      tenant,
      entityType: 'MOBILE_SYNC_BATCH',
      entityId: syncReport.syncLogId,
      action: 'BATCH_SYNC',
      newValues: {
        syncBatchId: syncReport.syncBatchId,
        ordersSynced: syncReport.ordersSynced,
        collectionsSynced: syncReport.collectionsSynced,
        visitsSynced: syncReport.visitsSynced,
        conflictsCount: syncReport.conflicts.length,
      },
    });

    res.json(syncReport);
  } catch (error) {
    sendRouteError(res, error, 'Offline synchronization failed.');
  }
}

router.post('/mobile/salesman/offline-sync', requirePermission('sales', 'create'), handleBatchSync);
router.post('/mobile/salesman/batch-sync', requirePermission('sales', 'create'), handleBatchSync);

router.get('/mobile/salesman/sync-logs', requirePermission('sales', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const logs = await withTenantTx(tenant, async (tx) => {
      const callerSm = await resolveCallerSalesman(tx, tenant);
      const conds: any[] = [eq(mobileSyncLogs.companyId, tenant.companyId)];
      if (callerSm) {
        conds.push(eq(mobileSyncLogs.salesmanId, callerSm.id));
      } else if (isBranchScopedRole(tenant) && tenant.branchId) {
        conds.push(eq(mobileSyncLogs.branchId, tenant.branchId));
      }
      return await tx
        .select()
        .from(mobileSyncLogs)
        .where(and(...conds))
        .orderBy(desc(mobileSyncLogs.createdAt))
        .limit(50);
    });
    res.json(logs);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load mobile sync logs.');
  }
});

// ============================================================================
// 5. SALESMAN TARGETS & DAILY ACTIVITY REPORTS (Scoped + Enriched)
// ============================================================================

router.get('/mobile/salesman/targets', requirePermission('sales', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const data = await withTenantTx(tenant, async (tx) => {
      const callerSm = await resolveCallerSalesman(tx, tenant);
      const conds: any[] = [eq(salesmen.companyId, tenant.companyId)];
      if (callerSm) {
        conds.push(eq(salesmen.id, callerSm.id));
      } else if (isBranchScopedRole(tenant) && tenant.branchId) {
        conds.push(eq(salesmen.branchId, tenant.branchId));
      }
      const smList = await tx.select().from(salesmen).where(and(...conds));
      const monthPrefix = todayIsoPKT().slice(0, 7);
      const todayStr = todayIsoPKT();

      const [invRows, recRows, visitRows, channelTargetRows, recTargetRows] = await Promise.all([
        tx.select().from(salesInvoices).where(eq(salesInvoices.companyId, tenant.companyId)),
        tx.select().from(receipts).where(eq(receipts.companyId, tenant.companyId)),
        tx.select().from(salesmanVisits).where(eq(salesmanVisits.companyId, tenant.companyId)),
        tx
          .select()
          .from(salesChannelTargets)
          .where(and(eq(salesChannelTargets.companyId, tenant.companyId), eq(salesChannelTargets.periodMonth, monthPrefix))),
        tx
          .select()
          .from(recoveryTargets)
          .where(and(eq(recoveryTargets.companyId, tenant.companyId), eq(recoveryTargets.periodMonth, monthPrefix))),
      ]);

      return smList.map((s: any) => {
        const monthlyAchievedSales = round2(
          invRows
            .filter((i: any) => i.salesmanId === s.id && i.status === 'POSTED' && String(i.invoiceDate).startsWith(monthPrefix))
            .reduce((sum: number, i: any) => sum + Number(i.netTotal), 0)
        );
        const monthlyAchievedRecovery = round2(
          recRows
            .filter((r: any) => r.salesmanId === s.id && String(r.receiptDate).startsWith(monthPrefix))
            .reduce((sum: number, r: any) => sum + Number(r.amount), 0)
        );
        const smMonthVisits = visitRows.filter(
          (v: any) => v.salesmanId === s.id && new Date(v.checkInAt).toISOString().slice(0, 7) === monthPrefix
        );
        const smTodayVisits = smMonthVisits.filter((v: any) => new Date(v.checkInAt).toISOString().slice(0, 10) === todayStr);
        const productiveMonth = smMonthVisits.filter((v: any) => v.isProductive).length;
        const smChannelTarget = round2(
          channelTargetRows.filter((t: any) => t.salesmanId === s.id).reduce((sum: number, t: any) => sum + Number(t.targetAmount), 0)
        );
        const smRecTarget = round2(
          recTargetRows.filter((t: any) => t.salesmanId === s.id).reduce((sum: number, t: any) => sum + Number(t.targetAmount), 0)
        );
        const effectiveSalesTarget = smChannelTarget > 0 ? smChannelTarget : Number(s.monthlySalesTarget);
        const effectiveRecTarget = smRecTarget > 0 ? smRecTarget : Number(s.monthlyRecoveryTarget);

        return {
          salesmanId: s.id,
          salesmanCode: s.salesmanCode,
          dailySalesTarget: Number(s.dailySalesTarget),
          monthlySalesTarget: Number(s.monthlySalesTarget),
          monthlyRecoveryTarget: Number(s.monthlyRecoveryTarget),
          effectiveSalesTarget,
          effectiveRecoveryTarget: effectiveRecTarget,
          monthlyAchievedSales,
          monthlyAchievedRecovery,
          salesAchievementPct: effectiveSalesTarget > 0 ? round2((monthlyAchievedSales / effectiveSalesTarget) * 100) : 0,
          recoveryAchievementPct: effectiveRecTarget > 0 ? round2((monthlyAchievedRecovery / effectiveRecTarget) * 100) : 0,
          visitMetrics: {
            todayVisits: smTodayVisits.length,
            monthVisits: smMonthVisits.length,
            productiveMonthVisits: productiveMonth,
            strikeRatePct: smMonthVisits.length > 0 ? round2((productiveMonth / smMonthVisits.length) * 100) : 0,
          },
        };
      });
    });
    res.json(data);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load salesman targets.');
  }
});

router.get('/mobile/salesman/reports/daily', requirePermission('sales', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const dateStr = (req.query.date as string) || todayIsoPKT();
    const data = await withTenantTx(tenant, async (tx) => {
      const callerSm = await resolveCallerSalesman(tx, tenant);
      const branchScoped = isBranchScopedRole(tenant);

      const smConds: any[] = [eq(salesmen.companyId, tenant.companyId)];
      if (callerSm) smConds.push(eq(salesmen.id, callerSm.id));
      else if (branchScoped && tenant.branchId) smConds.push(eq(salesmen.branchId, tenant.branchId));

      const [smRows, visits, orders, recs, activityRows, syncRows] = await Promise.all([
        tx.select().from(salesmen).where(and(...smConds)),
        tx.select().from(salesmanVisits).where(eq(salesmanVisits.companyId, tenant.companyId)),
        tx.select().from(salesOrders).where(and(eq(salesOrders.companyId, tenant.companyId), eq(salesOrders.orderDate, dateStr))),
        tx.select().from(receipts).where(and(eq(receipts.companyId, tenant.companyId), eq(receipts.receiptDate, dateStr))),
        tx.select().from(salesmanActivityLogs).where(eq(salesmanActivityLogs.companyId, tenant.companyId)),
        tx.select().from(mobileSyncLogs).where(eq(mobileSyncLogs.companyId, tenant.companyId)),
      ]);

      const allowedSmIds = new Set(smRows.map((s: any) => s.id));
      const dayVisits = visits.filter(
        (v: any) => allowedSmIds.has(v.salesmanId) && new Date(v.checkInAt).toISOString().slice(0, 10) === dateStr
      );
      const dayOrders = orders.filter((o: any) => (o.salesmanId ? allowedSmIds.has(o.salesmanId) : !callerSm));
      const dayRecs = recs.filter((r: any) => (r.salesmanId ? allowedSmIds.has(r.salesmanId) : !callerSm));
      const dayActivities = activityRows.filter(
        (a: any) => allowedSmIds.has(a.salesmanId) && new Date(a.recordedAt).toISOString().slice(0, 10) === dateStr
      );
      const daySyncs = syncRows.filter(
        (s: any) => (!s.salesmanId || allowedSmIds.has(s.salesmanId)) && new Date(s.createdAt).toISOString().slice(0, 10) === dateStr
      );

      const productiveVisitsCount = dayVisits.filter((v: any) => v.isProductive).length;
      const nonProductiveVisitsCount = dayVisits.length - productiveVisitsCount;

      return {
        date: dateStr,
        visitsCount: dayVisits.length,
        productiveVisitsCount,
        nonProductiveVisitsCount,
        strikeRatePct: dayVisits.length > 0 ? round2((productiveVisitsCount / dayVisits.length) * 100) : 0,
        mobileOrdersCount: dayOrders.filter((o: any) => o.orderSource === 'ANDROID_APP').length,
        totalOrderValue: round2(dayOrders.reduce((s: number, o: any) => s + Number(o.netTotal), 0)),
        collectionsCount: dayRecs.length,
        totalCollections: round2(dayRecs.reduce((s: number, r: any) => s + Number(r.amount), 0)),
        breadcrumbsCount: dayActivities.filter((a: any) => a.eventType === 'BREADCRUMB').length,
        gpsUpdatesCount: dayActivities.filter((a: any) => a.eventType === 'CUSTOMER_GPS_CAPTURED').length,
        syncBatchesCount: daySyncs.length,
        syncConflictsCount: daySyncs.reduce((s: number, l: any) => s + Number(l.conflictCount || 0), 0),
        salesmanBreakdown: smRows.map((sm: any) => {
          const smV = dayVisits.filter((v: any) => v.salesmanId === sm.id);
          const smO = dayOrders.filter((o: any) => o.salesmanId === sm.id);
          const smR = dayRecs.filter((r: any) => r.salesmanId === sm.id);
          return {
            salesmanId: sm.id,
            salesmanCode: sm.salesmanCode,
            visits: smV.length,
            productiveVisits: smV.filter((v: any) => v.isProductive).length,
            ordersCount: smO.length,
            orderValue: round2(smO.reduce((s: number, o: any) => s + Number(o.netTotal), 0)),
            collectionsCount: smR.length,
            collectionsValue: round2(smR.reduce((s: number, r: any) => s + Number(r.amount), 0)),
          };
        }),
      };
    });
    res.json(data);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load daily salesman report.');
  }
});

export default router;
