import { Router } from 'express';
import { and, asc, desc, eq, gte, inArray, isNull, lte, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  beats,
  customers,
  employees,
  products,
  routeCustomers,
  routes,
  routeSchedules,
  salesmanActivityLogs,
  salesmanVisits,
  salesmen,
  salesOrderItems,
  salesOrders,
  territories,
  warehouses,
} from '../../db/schema.ts';
import { AuthRequest, requirePermission, writeAuditLog } from '../../middleware/auth.ts';
import { round2 } from '../../lib/pk-validators.ts';
import { convertToBaseUnits } from '../services/inventory.service.ts';
import { todayIsoPKT } from '../services/credit-control.service.ts';
import { resolveAuthoritativeBaseUnitPrice } from '../services/mobile-salesman-sync.service.ts';
import { evaluateAndCalculateSchemes } from '../services/scheme.service.ts';
import {
  assertBranchAccess,
  assertCompanyRecord,
  assertMobileSalesmanRole,
  assertSalesmanCustomerAccess,
  filterCustomersForSalesman,
  HttpError,
  isBranchScopedRole,
  resolveAuthenticatedSalesman,
  SalesmanScope,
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
// HAVERSINE DISTANCE HELPER (Kilometers & Meters)
// ============================================================================
export function calculateHaversineDistanceKm(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number {
  const R = 6371; // Earth's radius in km
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c * 100) / 100;
}

function rejectCustomerOnRoutes(tenant: NonNullable<AuthRequest['tenant']>) {
  if (!tenant.isSuperAdmin && tenant.roleCode === 'CUSTOMER') {
    throw new HttpError(403, 'Forbidden: Customers cannot access internal route and beat management.');
  }
}

interface RouteReaderScope {
  isSalesman: boolean;
  isDistributor: boolean;
  callerSm: SalesmanScope | null;
  allowedSalesmanIds: Set<string> | null;
}

async function resolveRouteReaderScope(
  tx: any,
  tenant: NonNullable<AuthRequest['tenant']>
): Promise<RouteReaderScope> {
  rejectCustomerOnRoutes(tenant);
  if (!tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN') {
    const callerSm = await resolveAuthenticatedSalesman(tx, tenant);
    return {
      isSalesman: true,
      isDistributor: false,
      callerSm,
      allowedSalesmanIds: new Set([callerSm.id]),
    };
  }
  if (!tenant.isSuperAdmin && tenant.roleCode === 'DISTRIBUTOR') {
    if (!tenant.distributorId) {
      throw new HttpError(403, 'Forbidden: No distributor account linked to your user.');
    }
    const distSmRows = await tx
      .select({ id: salesmen.id })
      .from(salesmen)
      .where(and(eq(salesmen.companyId, tenant.companyId), eq(salesmen.distributorId, tenant.distributorId)));
    return {
      isSalesman: false,
      isDistributor: true,
      callerSm: null,
      allowedSalesmanIds: new Set(distSmRows.map((s: any) => s.id)),
    };
  }
  return { isSalesman: false, isDistributor: false, callerSm: null, allowedSalesmanIds: null };
}

function assertRouteQuerySalesmanAllowed(scope: RouteReaderScope, requestedSalesmanId?: string) {
  if (!requestedSalesmanId || scope.allowedSalesmanIds === null) return;
  if (!scope.allowedSalesmanIds.has(requestedSalesmanId)) {
    throw new HttpError(403, 'Forbidden: You cannot query route records for another salesman.');
  }
}

async function assertRouteOwnershipAllowed(
  tx: any,
  companyId: string,
  scope: RouteReaderScope,
  routeId?: string
) {
  if (!routeId || scope.allowedSalesmanIds === null) return;
  const rt = await assertCompanyRecord<any>(tx, routes, routeId, companyId, 'Route');
  if (!rt.salesmanId || !scope.allowedSalesmanIds.has(rt.salesmanId)) {
    throw new HttpError(403, 'Forbidden: You do not have access to this route.');
  }
}

async function assertSalesmanAccess(tx: any, tenant: any, salesmanId: string) {
  rejectCustomerOnRoutes(tenant);
  if (!tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN') {
    const ownSm = await resolveAuthenticatedSalesman(tx, tenant);
    if (ownSm.id !== salesmanId) {
      throw new HttpError(403, 'Forbidden: Salesmen can only access their own assigned territories and routes.');
    }
  } else if (!tenant.isSuperAdmin && tenant.roleCode === 'DISTRIBUTOR') {
    if (!tenant.distributorId) {
      throw new HttpError(403, 'Forbidden: No distributor account linked to your user.');
    }
    const [sm] = await tx
      .select({ distributorId: salesmen.distributorId })
      .from(salesmen)
      .where(and(eq(salesmen.id, salesmanId), eq(salesmen.companyId, tenant.companyId)))
      .limit(1);
    if (!sm || sm.distributorId !== tenant.distributorId) {
      throw new HttpError(403, 'Forbidden: Distributors can only access routes assigned to their own salesmen.');
    }
  }
}

// ============================================================================
// 1. BEATS & TERRITORIES MANAGEMENT
// ============================================================================

// List Beats
router.get('/beats', requirePermission('routes', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const cid = tenant.companyId;

    const data = await withTenantTx(tenant, async (tx) => {
      const scope = await resolveRouteReaderScope(tx, tenant);
      const conds: any[] = [eq(beats.companyId, cid)];
      if (isBranchScopedRole(tenant) && tenant.branchId) {
        conds.push(eq(beats.branchId, tenant.branchId));
      }

      const rows = await tx
        .select({
          id: beats.id,
          code: beats.code,
          name: beats.name,
          description: beats.description,
          marketCluster: beats.marketCluster,
          status: beats.status,
          branchId: beats.branchId,
          territoryId: beats.territoryId,
          territoryName: territories.name,
          territoryCode: territories.code,
          city: territories.city,
          createdAt: beats.createdAt,
        })
        .from(beats)
        .innerJoin(territories, eq(beats.territoryId, territories.id))
        .where(and(...conds))
        .orderBy(asc(beats.name));

      // Fetch route count per beat (strictly scoped)
      const allRoutes = await tx
        .select({ id: routes.id, beatId: routes.beatId, salesmanId: routes.salesmanId })
        .from(routes)
        .where(eq(routes.companyId, cid));

      const scopedRoutes = scope.allowedSalesmanIds !== null
        ? allRoutes.filter((r: any) => r.salesmanId && scope.allowedSalesmanIds!.has(r.salesmanId))
        : allRoutes;

      const allowedBeatIds = new Set(scopedRoutes.map((r: any) => r.beatId).filter(Boolean));
      const routeCountMap = new Map<string, number>();
      for (const r of scopedRoutes) {
        if (r.beatId) {
          routeCountMap.set(r.beatId, (routeCountMap.get(r.beatId) || 0) + 1);
        }
      }

      const visibleBeats = scope.allowedSalesmanIds !== null
        ? rows.filter((b: any) => allowedBeatIds.has(b.id))
        : rows;

      return visibleBeats.map((b: any) => ({
        ...b,
        routeCount: routeCountMap.get(b.id) || 0,
      }));
    });

    res.json(data);
  } catch (error) {
    sendRouteError(res, error, 'Failed to fetch beats.');
  }
});

// Create Beat
router.post('/beats', requirePermission('routes', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      code: z.string().min(2).max(30),
      name: z.string().min(2).max(100),
      description: z.string().optional(),
      marketCluster: z.string().optional(),
      branchId: z.string().uuid().optional().nullable(),
      territoryId: z.string().uuid(),
    });

    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const created = await withTenantTx(tenant, async (tx) => {
      const terr = await assertCompanyRecord<any>(tx, territories, d.territoryId, tenant.companyId, 'Territory');
      const branchId = d.branchId || terr.branchId || tenant.branchId;
      if (branchId) {
        assertBranchAccess(tenant, branchId, 'beat creation');
      }

      const existing = await tx
        .select()
        .from(beats)
        .where(and(eq(beats.companyId, tenant.companyId), eq(beats.code, d.code.toUpperCase())));
      if (existing.length > 0) {
        throw new HttpError(409, `Beat code ${d.code} already exists in this company.`);
      }

      const [row] = await tx
        .insert(beats)
        .values({
          companyId: tenant.companyId,
          branchId: branchId ?? null,
          territoryId: d.territoryId,
          code: d.code.toUpperCase().trim(),
          name: d.name.trim(),
          description: d.description?.trim() ?? null,
          marketCluster: d.marketCluster?.trim() ?? null,
          status: 'ACTIVE',
        })
        .returning();

      await writeAuditLog({
        tenant,
        entityType: 'beats',
        entityId: row.id,
        action: 'CREATE',
        newValues: { code: row.code, name: row.name, territory: terr.name },
      });

      return row;
    });

    res.status(201).json(created);
  } catch (error) {
    sendRouteError(res, error, 'Failed to create beat.');
  }
});

// Update Beat
router.put('/beats/:id', requirePermission('routes', 'edit'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const beatId = req.params.id;
    const schema = z.object({
      name: z.string().min(2).max(100).optional(),
      description: z.string().optional().nullable(),
      marketCluster: z.string().optional().nullable(),
      status: z.enum(['ACTIVE', 'INACTIVE']).optional(),
      territoryId: z.string().uuid().optional(),
    });

    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const updated = await withTenantTx(tenant, async (tx) => {
      const existing = await assertCompanyRecord<any>(tx, beats, beatId, tenant.companyId, 'Beat');
      if (existing.branchId) {
        assertBranchAccess(tenant, existing.branchId, 'beat update');
      }
      if (d.territoryId) {
        await assertCompanyRecord(tx, territories, d.territoryId, tenant.companyId, 'Territory');
      }

      const [row] = await tx
        .update(beats)
        .set({
          ...(d.name ? { name: d.name.trim() } : {}),
          ...(d.description !== undefined ? { description: d.description?.trim() ?? null } : {}),
          ...(d.marketCluster !== undefined ? { marketCluster: d.marketCluster?.trim() ?? null } : {}),
          ...(d.status ? { status: d.status } : {}),
          ...(d.territoryId ? { territoryId: d.territoryId } : {}),
          updatedAt: new Date(),
        })
        .where(eq(beats.id, beatId))
        .returning();

      return row;
    });

    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Failed to update beat.');
  }
});

// Territories list with associated beats and routes summary
router.get('/territories-summary', requirePermission('routes', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const cid = tenant.companyId;

    const summary = await withTenantTx(tenant, async (tx) => {
      const scope = await resolveRouteReaderScope(tx, tenant);
      const conds: any[] = [eq(territories.companyId, cid)];
      if (isBranchScopedRole(tenant) && tenant.branchId) {
        conds.push(eq(territories.branchId, tenant.branchId));
      }

      const terrList = await tx.select().from(territories).where(and(...conds)).orderBy(asc(territories.name));
      const [allBeats, allRoutes, rawCusts] = await Promise.all([
        tx.select().from(beats).where(eq(beats.companyId, cid)),
        tx.select().from(routes).where(eq(routes.companyId, cid)),
        tx
          .select({
            id: customers.id,
            branchId: customers.branchId,
            distributorId: customers.distributorId,
            territoryId: customers.territoryId,
          })
          .from(customers)
          .where(eq(customers.companyId, cid)),
      ]);

      const scopedRoutes = scope.allowedSalesmanIds !== null
        ? allRoutes.filter((r: any) => r.salesmanId && scope.allowedSalesmanIds!.has(r.salesmanId))
        : allRoutes;
      const allowedBeatIds = new Set(scopedRoutes.map((r: any) => r.beatId).filter(Boolean));
      const scopedBeats = scope.allowedSalesmanIds !== null
        ? allBeats.filter((b: any) => allowedBeatIds.has(b.id))
        : allBeats;
      const scopedCusts = scope.callerSm
        ? await filterCustomersForSalesman(tx, cid, scope.callerSm, rawCusts)
        : scope.isDistributor
          ? rawCusts.filter((c: any) => c.distributorId === tenant.distributorId)
          : isBranchScopedRole(tenant) && tenant.branchId
            ? rawCusts.filter((c: any) => c.branchId === tenant.branchId)
            : rawCusts;

      const allowedTerrIds = scope.allowedSalesmanIds !== null
        ? new Set(
            [
              scope.callerSm?.territoryId,
              ...scopedRoutes.map((r: any) => r.territoryId),
              ...scopedCusts.map((c: any) => c.territoryId),
            ].filter(Boolean)
          )
        : null;
      const visibleTerrs = allowedTerrIds ? terrList.filter((t: any) => allowedTerrIds.has(t.id)) : terrList;

      return visibleTerrs.map((t: any) => {
        const terrBeats = scopedBeats.filter((b: any) => b.territoryId === t.id);
        const terrRoutes = scopedRoutes.filter((r: any) => r.territoryId === t.id);
        const custCount = scopedCusts.filter((c: any) => c.territoryId === t.id).length;
        return {
          ...t,
          beatsCount: terrBeats.length,
          routesCount: terrRoutes.length,
          customerCount: custCount,
        };
      });
    });

    res.json(summary);
  } catch (error) {
    sendRouteError(res, error, 'Failed to fetch territories summary.');
  }
});

// ============================================================================
// 2. ROUTE PLANNING & CUSTOMER SEQUENCING
// ============================================================================

// List Routes with Beat, Salesman & Customer Stop Counts
router.get('/routes', requirePermission('routes', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const cid = tenant.companyId;

    const reqSalesmanId = req.query.salesmanId as string | undefined;

    const data = await withTenantTx(tenant, async (tx) => {
      const scope = await resolveRouteReaderScope(tx, tenant);
      assertRouteQuerySalesmanAllowed(scope, reqSalesmanId);

      const [routeRows, smRows, beatRows, terrRows, routeCustRows] = await Promise.all([
        tx.select().from(routes).where(eq(routes.companyId, cid)).orderBy(asc(routes.routeName)),
        tx
          .select({
            id: salesmen.id,
            branchId: salesmen.branchId,
            distributorId: salesmen.distributorId,
            salesmanCode: salesmen.salesmanCode,
            fullName: employees.fullName,
            phone: employees.phone,
          })
          .from(salesmen)
          .innerJoin(employees, eq(salesmen.employeeId, employees.id))
          .where(eq(salesmen.companyId, cid)),
        tx.select().from(beats).where(eq(beats.companyId, cid)),
        tx.select().from(territories).where(eq(territories.companyId, cid)),
        tx
          .select({
            routeId: routeCustomers.routeId,
            count: sql<number>`count(*)::int`,
          })
          .from(routeCustomers)
          .where(and(eq(routeCustomers.companyId, cid), eq(routeCustomers.isActive, true)))
          .groupBy(routeCustomers.routeId),
      ]);

      const smMap = new Map<string, any>(smRows.map((s: any) => [s.id, s]));
      const beatMap = new Map<string, any>(beatRows.map((b: any) => [b.id, b]));
      const terrMap = new Map<string, any>(terrRows.map((t: any) => [t.id, t]));
      const stopCountMap = new Map<string, number>(routeCustRows.map((rc: any) => [rc.routeId, Number(rc.count)]));

      let filteredRoutes = routeRows as any[];
      if (scope.allowedSalesmanIds !== null) {
        filteredRoutes = filteredRoutes.filter((r: any) => r.salesmanId && scope.allowedSalesmanIds!.has(r.salesmanId));
      } else if (isBranchScopedRole(tenant) && tenant.branchId) {
        filteredRoutes = filteredRoutes.filter((r: any) => {
          const sm = smMap.get(r.salesmanId);
          return (r.branchId && r.branchId === tenant.branchId) || (sm && sm.branchId === tenant.branchId);
        });
      }
      if (reqSalesmanId) {
        filteredRoutes = filteredRoutes.filter((r: any) => r.salesmanId === reqSalesmanId);
      }

      return filteredRoutes.map((r: any) => {
        const sm = smMap.get(r.salesmanId);
        const beat = r.beatId ? beatMap.get(r.beatId) : null;
        const terr = r.territoryId ? terrMap.get(r.territoryId) : null;
        const relationalStopCount = stopCountMap.get(r.id) || 0;
        const fallbackStopCount = Array.isArray(r.customerIds) ? r.customerIds.length : 0;

        return {
          id: r.id,
          companyId: r.companyId,
          branchId: r.branchId,
          salesmanId: r.salesmanId,
          salesmanCode: sm?.salesmanCode ?? 'N/A',
          salesmanName: sm?.fullName ?? 'Unassigned',
          salesmanPhone: sm?.phone ?? 'N/A',
          territoryId: r.territoryId,
          territoryName: terr?.name ?? 'General',
          territoryCity: terr?.city ?? '',
          beatId: r.beatId,
          beatName: beat?.name ?? 'General Beat',
          beatCode: beat?.code ?? '',
          routeCode: r.routeCode ?? `RT-${r.id.slice(0, 6).toUpperCase()}`,
          routeName: r.routeName,
          visitDay: r.visitDay,
          targetCalls: r.targetCalls || Math.max(relationalStopCount, fallbackStopCount),
          customerStopCount: relationalStopCount || fallbackStopCount,
          estimatedDistanceKm: Number(r.estimatedDistanceKm || 0),
          estimatedDurationMinutes: Number(r.estimatedDurationMinutes || 0),
          isActive: r.isActive,
          createdAt: r.createdAt,
        };
      });
    });

    res.json(data);
  } catch (error) {
    sendRouteError(res, error, 'Failed to fetch routes.');
  }
});

// Create Route with customer stops
router.post('/routes', requirePermission('routes', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      salesmanId: z.string().uuid(),
      territoryId: z.string().uuid().optional().nullable(),
      beatId: z.string().uuid().optional().nullable(),
      routeCode: z.string().optional(),
      routeName: z.string().min(2).max(100),
      visitDay: z.enum(['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY']),
      targetCalls: z.number().int().min(0).optional(),
      estimatedDistanceKm: z.number().min(0).optional(),
      estimatedDurationMinutes: z.number().min(0).optional(),
      customerStops: z
        .array(
          z.object({
            customerId: z.string().uuid(),
            stopSequence: z.number().int().positive().optional(),
            expectedDurationMinutes: z.number().int().positive().optional(),
          })
        )
        .default([]),
    });

    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const result = await withTenantTx(tenant, async (tx) => {
      const scope = await resolveRouteReaderScope(tx, tenant);
      const sm = await assertCompanyRecord<any>(tx, salesmen, d.salesmanId, tenant.companyId, 'Salesman');
      assertBranchAccess(tenant, sm.branchId, 'salesman route assignment');
      assertRouteQuerySalesmanAllowed(scope, sm.id);

      let branchId = sm.branchId;
      if (d.beatId) {
        const beat = await assertCompanyRecord<any>(tx, beats, d.beatId, tenant.companyId, 'Beat');
        if (beat.branchId) branchId = beat.branchId;
      }

      const [newRoute] = await tx
        .insert(routes)
        .values({
          companyId: tenant.companyId,
          branchId,
          salesmanId: d.salesmanId,
          territoryId: d.territoryId ?? sm.territoryId ?? null,
          beatId: d.beatId ?? null,
          routeCode: d.routeCode?.trim() || `RT-${Date.now().toString().slice(-6)}`,
          routeName: d.routeName.trim(),
          visitDay: d.visitDay,
          targetCalls: d.targetCalls || d.customerStops.length,
          estimatedDistanceKm: (d.estimatedDistanceKm || 0).toString(),
          estimatedDurationMinutes: d.estimatedDurationMinutes || (d.customerStops.length * 15),
          customerIds: d.customerStops.map((c) => c.customerId),
          isActive: true,
        })
        .returning();

      // Insert customer stops into route_customers
      if (d.customerStops.length > 0) {
        for (let idx = 0; idx < d.customerStops.length; idx++) {
          const stop = d.customerStops[idx];
          await assertCompanyRecord(tx, customers, stop.customerId, tenant.companyId, 'Customer');
          await tx.insert(routeCustomers).values({
            companyId: tenant.companyId,
            routeId: newRoute.id,
            customerId: stop.customerId,
            stopSequence: stop.stopSequence ?? idx + 1,
            expectedDurationMinutes: stop.expectedDurationMinutes ?? 15,
            visitDay: d.visitDay,
            isActive: true,
          });
        }
      }

      await writeAuditLog({
        tenant,
        entityType: 'routes',
        entityId: newRoute.id,
        action: 'CREATE',
        newValues: { routeName: newRoute.routeName, visitDay: newRoute.visitDay, stops: d.customerStops.length, salesmanCode: sm.salesmanCode },
      });

      return newRoute;
    });

    res.status(201).json(result);
  } catch (error) {
    sendRouteError(res, error, 'Failed to create route.');
  }
});

// ============================================================================
// 3. WEEKLY & MONTHLY ROUTE SCHEDULES
// ============================================================================

// List Route Schedules with filters
router.get('/routes/schedules/list', requirePermission('routes', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const cid = tenant.companyId;

    const date = req.query.date as string | undefined;
    const month = req.query.month as string | undefined; // YYYY-MM
    const salesmanId = req.query.salesmanId as string | undefined;
    const routeId = req.query.routeId as string | undefined;
    const status = req.query.status as string | undefined;

    const data = await withTenantTx(tenant, async (tx) => {
      const scope = await resolveRouteReaderScope(tx, tenant);
      assertRouteQuerySalesmanAllowed(scope, salesmanId);
      await assertRouteOwnershipAllowed(tx, cid, scope, routeId);

      const conds: any[] = [eq(routeSchedules.companyId, cid)];
      if (scope.allowedSalesmanIds !== null) {
        const ids = Array.from(scope.allowedSalesmanIds);
        if (ids.length === 0) return [];
        conds.push(inArray(routeSchedules.salesmanId, ids));
      } else if (isBranchScopedRole(tenant) && tenant.branchId) {
        conds.push(eq(routeSchedules.branchId, tenant.branchId));
      }
      if (date) conds.push(eq(routeSchedules.scheduleDate, date));
      if (month) conds.push(eq(routeSchedules.periodMonth, month));
      if (salesmanId) conds.push(eq(routeSchedules.salesmanId, salesmanId));
      if (routeId) conds.push(eq(routeSchedules.routeId, routeId));
      if (status) conds.push(eq(routeSchedules.status, status));

      const rows = await tx
        .select({
          id: routeSchedules.id,
          companyId: routeSchedules.companyId,
          branchId: routeSchedules.branchId,
          routeId: routeSchedules.routeId,
          salesmanId: routeSchedules.salesmanId,
          beatId: routeSchedules.beatId,
          scheduleType: routeSchedules.scheduleType,
          scheduleDate: routeSchedules.scheduleDate,
          dayOfWeek: routeSchedules.dayOfWeek,
          periodMonth: routeSchedules.periodMonth,
          plannedCalls: routeSchedules.plannedCalls,
          status: routeSchedules.status,
          notes: routeSchedules.notes,
          routeName: routes.routeName,
          routeCode: routes.routeCode,
          salesmanCode: salesmen.salesmanCode,
          salesmanName: employees.fullName,
          beatName: beats.name,
        })
        .from(routeSchedules)
        .innerJoin(routes, eq(routeSchedules.routeId, routes.id))
        .innerJoin(salesmen, eq(routeSchedules.salesmanId, salesmen.id))
        .innerJoin(employees, eq(salesmen.employeeId, employees.id))
        .leftJoin(beats, eq(routeSchedules.beatId, beats.id))
        .where(and(...conds))
        .orderBy(desc(routeSchedules.scheduleDate), asc(routes.routeName))
        .limit(200);

      return rows;
    });

    res.json(data);
  } catch (error) {
    sendRouteError(res, error, 'Failed to fetch route schedules.');
  }
});

// Create Route Schedule (Single, Weekly or Monthly Batch)
router.post('/routes/schedules', requirePermission('routes', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      scheduleType: z.enum(['DAILY', 'WEEKLY', 'MONTHLY']).default('DAILY'),
      routeId: z.string().uuid(),
      salesmanId: z.string().uuid(),
      scheduleDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), // YYYY-MM-DD
      periodMonth: z.string().regex(/^\d{4}-\d{2}$/).optional(),
      notes: z.string().optional(),
    });

    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const created = await withTenantTx(tenant, async (tx) => {
      const route = await assertCompanyRecord<any>(tx, routes, d.routeId, tenant.companyId, 'Route');
      const sm = await assertCompanyRecord<any>(tx, salesmen, d.salesmanId, tenant.companyId, 'Salesman');
      assertBranchAccess(tenant, sm.branchId, 'schedule creation');

      // Count stops
      const [stopCount] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(routeCustomers)
        .where(and(eq(routeCustomers.routeId, d.routeId), eq(routeCustomers.isActive, true)));

      const plannedCalls = stopCount?.count || (Array.isArray(route.customerIds) ? route.customerIds.length : 0);

      // Determine day of week
      const dateObj = new Date(d.scheduleDate + 'T00:00:00Z');
      const days = ['SUNDAY', 'MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY'];
      const dayOfWeek = days[dateObj.getUTCDay()];

      const [row] = await tx
        .insert(routeSchedules)
        .values({
          companyId: tenant.companyId,
          branchId: sm.branchId,
          routeId: d.routeId,
          salesmanId: d.salesmanId,
          beatId: route.beatId ?? null,
          scheduleType: d.scheduleType,
          scheduleDate: d.scheduleDate,
          dayOfWeek,
          periodMonth: d.periodMonth || d.scheduleDate.slice(0, 7),
          plannedCalls,
          status: 'SCHEDULED',
          notes: d.notes ?? null,
        })
        .returning();

      return row;
    });

    res.status(201).json(created);
  } catch (error) {
    sendRouteError(res, error, 'Failed to create route schedule.');
  }
});

// Generate recurring monthly schedule matrix
router.post('/routes/schedules/generate-monthly', requirePermission('routes', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      periodMonth: z.string().regex(/^\d{4}-\d{2}$/), // e.g. 2026-12
      branchId: z.string().uuid().optional(),
    });

    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const { periodMonth, branchId } = parsed.data;

    const result = await withTenantTx(tenant, async (tx) => {
      const conds: any[] = [eq(routes.companyId, tenant.companyId), eq(routes.isActive, true)];
      if (branchId) {
        assertBranchAccess(tenant, branchId, 'monthly schedule generation');
        conds.push(eq(routes.branchId, branchId));
      } else if (isBranchScopedRole(tenant) && tenant.branchId) {
        conds.push(eq(routes.branchId, tenant.branchId));
      }

      const activeRoutes = await tx.select().from(routes).where(and(...conds));
      if (activeRoutes.length === 0) {
        return { message: 'No active routes found to schedule.', generatedCount: 0 };
      }

      // Generate all days in month
      const [yearStr, monthStr] = periodMonth.split('-');
      const year = parseInt(yearStr, 10);
      const month = parseInt(monthStr, 10); // 1-12
      const daysInMonth = new Date(year, month, 0).getDate();

      const daysOfWeekMap: Record<number, string> = {
        0: 'SUNDAY',
        1: 'MONDAY',
        2: 'TUESDAY',
        3: 'WEDNESDAY',
        4: 'THURSDAY',
        5: 'FRIDAY',
        6: 'SATURDAY',
      };

      let insertedCount = 0;
      for (let day = 1; day <= daysInMonth; day++) {
        const dayFormatted = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        const dt = new Date(`${dayFormatted}T00:00:00Z`);
        const dayName = daysOfWeekMap[dt.getUTCDay()];

        // Find routes scheduled for this visitDay
        const matchingRoutes = activeRoutes.filter((r: any) => r.visitDay === dayName);
        for (const r of matchingRoutes) {
          // Check if already scheduled for this date & route
          const existing = await tx
            .select()
            .from(routeSchedules)
            .where(
              and(
                eq(routeSchedules.companyId, tenant.companyId),
                eq(routeSchedules.routeId, r.id),
                eq(routeSchedules.scheduleDate, dayFormatted)
              )
            );

          if (existing.length === 0) {
            const stopCount = Array.isArray(r.customerIds) ? r.customerIds.length : (r.targetCalls || 0);
            await tx.insert(routeSchedules).values({
              companyId: tenant.companyId,
              branchId: r.branchId,
              routeId: r.id,
              salesmanId: r.salesmanId,
              beatId: r.beatId,
              scheduleType: 'MONTHLY',
              scheduleDate: dayFormatted,
              dayOfWeek: dayName,
              periodMonth,
              plannedCalls: stopCount,
              status: 'SCHEDULED',
            });
            insertedCount++;
          }
        }
      }

      return {
        message: `Successfully generated ${insertedCount} route schedules for ${periodMonth}.`,
        generatedCount: insertedCount,
      };
    });

    res.json(result);
  } catch (error) {
    sendRouteError(res, error, 'Failed to generate monthly route schedules.');
  }
});

// Update Route Schedule Status
router.put('/routes/schedules/:id', requirePermission('routes', 'edit'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const scheduleId = req.params.id;
    const schema = z.object({
      status: z.enum(['SCHEDULED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED']),
      notes: z.string().optional(),
    });

    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const { status, notes } = parsed.data;

    const updated = await withTenantTx(tenant, async (tx) => {
      const schedule = await assertCompanyRecord<any>(tx, routeSchedules, scheduleId, tenant.companyId, 'Route Schedule');
      if (schedule.branchId) {
        assertBranchAccess(tenant, schedule.branchId, 'schedule update');
      }

      const [row] = await tx
        .update(routeSchedules)
        .set({
          status,
          ...(notes !== undefined ? { notes } : {}),
        })
        .where(eq(routeSchedules.id, scheduleId))
        .returning();

      return row;
    });

    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Failed to update schedule status.');
  }
});

// ============================================================================
// 4. GPS VISITS, TRACKING & AUDIT TRAIL
// ============================================================================

// List Visits with comprehensive filters
router.get('/routes/visits/list', requirePermission('routes', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const cid = tenant.companyId;

    const date = req.query.date as string | undefined;
    const salesmanId = req.query.salesmanId as string | undefined;
    const routeId = req.query.routeId as string | undefined;
    const customerId = req.query.customerId as string | undefined;
    const outcome = req.query.outcome as string | undefined;
    const limit = Math.min(100, parseInt((req.query.limit as string) || '50', 10));

    const data = await withTenantTx(tenant, async (tx) => {
      const scope = await resolveRouteReaderScope(tx, tenant);
      assertRouteQuerySalesmanAllowed(scope, salesmanId);
      await assertRouteOwnershipAllowed(tx, cid, scope, routeId);
      if (customerId && scope.callerSm) {
        const custRec = await assertCompanyRecord<any>(tx, customers, customerId, cid, 'Customer');
        await assertSalesmanCustomerAccess(tx, tenant, scope.callerSm, custRec, 'visit customer');
      } else if (customerId && scope.isDistributor) {
        const custRec = await assertCompanyRecord<any>(tx, customers, customerId, cid, 'Customer');
        if (custRec.distributorId !== tenant.distributorId) {
          throw new HttpError(403, 'Forbidden: Customer does not belong to your distributor account.');
        }
      }

      const conds: any[] = [eq(salesmanVisits.companyId, cid)];
      if (scope.allowedSalesmanIds !== null) {
        const ids = Array.from(scope.allowedSalesmanIds);
        if (ids.length === 0) return [];
        conds.push(inArray(salesmanVisits.salesmanId, ids));
        if (scope.isDistributor) {
          conds.push(eq(customers.distributorId, tenant.distributorId!));
        } else if (scope.callerSm?.distributorId) {
          conds.push(eq(customers.distributorId, scope.callerSm.distributorId));
        }
      } else if (isBranchScopedRole(tenant) && tenant.branchId) {
        conds.push(eq(salesmen.branchId, tenant.branchId));
      }
      if (salesmanId) conds.push(eq(salesmanVisits.salesmanId, salesmanId));
      if (routeId) conds.push(eq(salesmanVisits.routeId, routeId));
      if (customerId) conds.push(eq(salesmanVisits.customerId, customerId));
      if (outcome) conds.push(eq(salesmanVisits.visitOutcome, outcome));

      if (date) {
        conds.push(
          sql`DATE(${salesmanVisits.checkInAt} AT TIME ZONE 'Asia/Karachi') = ${date}::date`
        );
      }

      const rows = await tx
        .select({
          id: salesmanVisits.id,
          companyId: salesmanVisits.companyId,
          salesmanId: salesmanVisits.salesmanId,
          salesmanCode: salesmen.salesmanCode,
          salesmanName: employees.fullName,
          customerId: salesmanVisits.customerId,
          shopName: customers.shopName,
          customerCategory: customers.customerCategory,
          customerAddress: customers.address,
          customerGpsLat: customers.gpsLat,
          customerGpsLng: customers.gpsLng,
          routeId: salesmanVisits.routeId,
          routeName: routes.routeName,
          beatId: salesmanVisits.beatId,
          beatName: beats.name,
          checkInAt: salesmanVisits.checkInAt,
          checkOutAt: salesmanVisits.checkOutAt,
          gpsLat: salesmanVisits.gpsLat,
          gpsLng: salesmanVisits.gpsLng,
          checkOutGpsLat: salesmanVisits.checkOutGpsLat,
          checkOutGpsLng: salesmanVisits.checkOutGpsLng,
          distanceMeters: salesmanVisits.distanceMeters,
          durationSeconds: salesmanVisits.durationSeconds,
          isProductive: salesmanVisits.isProductive,
          visitOutcome: salesmanVisits.visitOutcome,
          nonProductiveReason: salesmanVisits.nonProductiveReason,
          orderId: salesmanVisits.orderId,
          orderTotal: salesmanVisits.orderTotal,
          batteryLevel: salesmanVisits.batteryLevel,
          isMockGps: salesmanVisits.isMockGps,
          notes: salesmanVisits.notes,
        })
        .from(salesmanVisits)
        .innerJoin(salesmen, eq(salesmanVisits.salesmanId, salesmen.id))
        .innerJoin(employees, eq(salesmen.employeeId, employees.id))
        .innerJoin(customers, eq(salesmanVisits.customerId, customers.id))
        .leftJoin(routes, eq(salesmanVisits.routeId, routes.id))
        .leftJoin(beats, eq(salesmanVisits.beatId, beats.id))
        .where(and(...conds))
        .orderBy(desc(salesmanVisits.checkInAt))
        .limit(limit);

      return rows;
    });

    res.json(data);
  } catch (error) {
    sendRouteError(res, error, 'Failed to fetch visit history.');
  }
});

// Salesman Activity Logs & Breadcrumbs
router.get('/routes/activity-logs', requirePermission('routes', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const cid = tenant.companyId;

    const salesmanId = req.query.salesmanId as string | undefined;
    const date = (req.query.date as string) || new Date().toISOString().slice(0, 10);

    const data = await withTenantTx(tenant, async (tx) => {
      const scope = await resolveRouteReaderScope(tx, tenant);
      assertRouteQuerySalesmanAllowed(scope, salesmanId);

      const conds: any[] = [
        eq(salesmanActivityLogs.companyId, cid),
        sql`DATE(${salesmanActivityLogs.recordedAt} AT TIME ZONE 'Asia/Karachi') = ${date}::date`,
      ];
      if (scope.allowedSalesmanIds !== null) {
        const ids = Array.from(scope.allowedSalesmanIds);
        if (ids.length === 0) return [];
        conds.push(inArray(salesmanActivityLogs.salesmanId, ids));
      } else if (isBranchScopedRole(tenant) && tenant.branchId) {
        conds.push(eq(salesmen.branchId, tenant.branchId));
      }
      if (salesmanId) conds.push(eq(salesmanActivityLogs.salesmanId, salesmanId));

      return await tx
        .select({
          id: salesmanActivityLogs.id,
          salesmanId: salesmanActivityLogs.salesmanId,
          routeId: salesmanActivityLogs.routeId,
          visitId: salesmanActivityLogs.visitId,
          eventType: salesmanActivityLogs.eventType,
          gpsLat: salesmanActivityLogs.gpsLat,
          gpsLng: salesmanActivityLogs.gpsLng,
          accuracyMeters: salesmanActivityLogs.accuracyMeters,
          speedKmh: salesmanActivityLogs.speedKmh,
          batteryLevel: salesmanActivityLogs.batteryLevel,
          isMockGps: salesmanActivityLogs.isMockGps,
          notes: salesmanActivityLogs.notes,
          recordedAt: salesmanActivityLogs.recordedAt,
          salesmanCode: salesmen.salesmanCode,
          salesmanName: employees.fullName,
        })
        .from(salesmanActivityLogs)
        .innerJoin(salesmen, eq(salesmanActivityLogs.salesmanId, salesmen.id))
        .innerJoin(employees, eq(salesmen.employeeId, employees.id))
        .where(and(...conds))
        .orderBy(asc(salesmanActivityLogs.recordedAt))
        .limit(500);
    });

    res.json(data);
  } catch (error) {
    sendRouteError(res, error, 'Failed to fetch salesman activity logs.');
  }
});

// ============================================================================
// 5. PLANNED VS ACTUAL VISITS & ROUTE PERFORMANCE ANALYTICS
// ============================================================================

router.get('/routes/analytics/planned-vs-actual', requirePermission('routes', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const cid = tenant.companyId;

    const date = (req.query.date as string) || new Date().toISOString().slice(0, 10);
    const salesmanId = req.query.salesmanId as string | undefined;
    const branchId = req.query.branchId as string | undefined;

    const analytics = await withTenantTx(tenant, async (tx) => {
      const scope = await resolveRouteReaderScope(tx, tenant);
      assertRouteQuerySalesmanAllowed(scope, salesmanId);
      if (isBranchScopedRole(tenant) && tenant.branchId && branchId && branchId !== tenant.branchId) {
        throw new HttpError(403, 'Forbidden: Cross-branch route analytics access denied.');
      }
      const effectiveBranchId = branchId || (isBranchScopedRole(tenant) && tenant.branchId ? tenant.branchId : undefined);
      const scopedSmIds = scope.allowedSalesmanIds !== null ? Array.from(scope.allowedSalesmanIds) : null;

      // 1. Fetch scheduled routes for this date
      const schedConds: any[] = [
        eq(routeSchedules.companyId, cid),
        eq(routeSchedules.scheduleDate, date),
      ];
      if (scopedSmIds !== null) {
        if (scopedSmIds.length === 0) {
          return {
            date,
            totalPlannedCalls: 0,
            totalActualVisits: 0,
            productiveCalls: 0,
            nonProductiveCalls: 0,
            missedCallsCount: 0,
            strikeRatePercent: 0,
            coveragePercent: 0,
            totalBookedAmount: 0,
            nonProductiveBreakdown: {},
            missedCustomers: [],
            routeBreakdown: [],
          };
        }
        schedConds.push(inArray(routeSchedules.salesmanId, scopedSmIds));
      }
      if (salesmanId) schedConds.push(eq(routeSchedules.salesmanId, salesmanId));
      if (effectiveBranchId) schedConds.push(eq(routeSchedules.branchId, effectiveBranchId));

      const schedules = await tx
        .select({
          scheduleId: routeSchedules.id,
          routeId: routeSchedules.routeId,
          salesmanId: routeSchedules.salesmanId,
          plannedCalls: routeSchedules.plannedCalls,
          routeName: routes.routeName,
          salesmanCode: salesmen.salesmanCode,
          salesmanName: employees.fullName,
        })
        .from(routeSchedules)
        .innerJoin(routes, eq(routeSchedules.routeId, routes.id))
        .innerJoin(salesmen, eq(routeSchedules.salesmanId, salesmen.id))
        .innerJoin(employees, eq(salesmen.employeeId, employees.id))
        .where(and(...schedConds));

      // 2. Fetch all planned customers from route_customers
      const scheduledRouteIds: string[] = Array.from(new Set(schedules.map((s: any) => String(s.routeId))));
      let plannedCustomerRows: any[] = [];
      if (scheduledRouteIds.length > 0) {
        plannedCustomerRows = await tx
          .select({
            routeId: routeCustomers.routeId,
            customerId: routeCustomers.customerId,
            stopSequence: routeCustomers.stopSequence,
            shopName: customers.shopName,
            ownerName: customers.ownerName,
            phone: customers.phone,
            address: customers.address,
            gpsLat: customers.gpsLat,
            gpsLng: customers.gpsLng,
          })
          .from(routeCustomers)
          .innerJoin(customers, eq(routeCustomers.customerId, customers.id))
          .where(
            and(
              eq(routeCustomers.companyId, cid),
              inArray(routeCustomers.routeId, scheduledRouteIds),
              eq(routeCustomers.isActive, true)
            )
          );
      }

      // 3. Fetch actual visits on that date
      const visitConds: any[] = [
        eq(salesmanVisits.companyId, cid),
        sql`DATE(${salesmanVisits.checkInAt} AT TIME ZONE 'Asia/Karachi') = ${date}::date`,
      ];
      if (scopedSmIds !== null) {
        visitConds.push(inArray(salesmanVisits.salesmanId, scopedSmIds));
      } else if (effectiveBranchId) {
        visitConds.push(eq(salesmen.branchId, effectiveBranchId));
      }
      if (salesmanId) visitConds.push(eq(salesmanVisits.salesmanId, salesmanId));

      const actualVisits = await tx
        .select({
          id: salesmanVisits.id,
          salesmanId: salesmanVisits.salesmanId,
          routeId: salesmanVisits.routeId,
          customerId: salesmanVisits.customerId,
          checkInAt: salesmanVisits.checkInAt,
          checkOutAt: salesmanVisits.checkOutAt,
          durationSeconds: salesmanVisits.durationSeconds,
          isProductive: salesmanVisits.isProductive,
          visitOutcome: salesmanVisits.visitOutcome,
          nonProductiveReason: salesmanVisits.nonProductiveReason,
          orderTotal: salesmanVisits.orderTotal,
          distanceMeters: salesmanVisits.distanceMeters,
          shopName: customers.shopName,
        })
        .from(salesmanVisits)
        .innerJoin(salesmen, eq(salesmanVisits.salesmanId, salesmen.id))
        .innerJoin(customers, eq(salesmanVisits.customerId, customers.id))
        .where(and(...visitConds));

      const visitedCustomerIds = new Set(actualVisits.map((v: any) => v.customerId));

      // 4. Compute metrics
      const totalPlannedCalls = schedules.reduce((s: number, sch: any) => s + Number(sch.plannedCalls || 0), 0) || plannedCustomerRows.length;
      const totalActualVisits = actualVisits.length;
      const productiveVisits = actualVisits.filter(
        (v: any) => v.isProductive || v.visitOutcome === 'ORDER_BOOKED' || v.visitOutcome === 'PAYMENT_COLLECTED'
      );
      const nonProductiveVisits = actualVisits.filter(
        (v: any) => !v.isProductive && v.visitOutcome !== 'ORDER_BOOKED' && v.visitOutcome !== 'PAYMENT_COLLECTED'
      );

      const totalBookedAmount = round2(
        actualVisits.reduce((s: number, v: any) => s + Number(v.orderTotal || 0), 0)
      );

      const strikeRate = totalActualVisits > 0 ? round2((productiveVisits.length / totalActualVisits) * 100) : 0;
      const coverageRate = totalPlannedCalls > 0 ? round2((totalActualVisits / totalPlannedCalls) * 100) : 0;

      // 5. Non-productive breakdown
      const reasonsMap: Record<string, number> = {};
      for (const np of nonProductiveVisits) {
        const reason = np.nonProductiveReason || 'OTHER';
        reasonsMap[reason] = (reasonsMap[reason] || 0) + 1;
      }

      // 6. Missed visits (planned customers not yet visited)
      const missedCustomers = plannedCustomerRows.filter((p: any) => !visitedCustomerIds.has(p.customerId));

      // 7. Route summary breakdown
      const routeBreakdown = schedules.map((sch: any) => {
        const rPlannedCusts = plannedCustomerRows.filter((p: any) => p.routeId === sch.routeId);
        const rActualVisits = actualVisits.filter((v: any) => v.routeId === sch.routeId || v.salesmanId === sch.salesmanId);
        const rProductive = rActualVisits.filter(
          (v: any) => v.isProductive || v.visitOutcome === 'ORDER_BOOKED' || v.visitOutcome === 'PAYMENT_COLLECTED'
        );
        const rBooked = round2(rActualVisits.reduce((s: number, v: any) => s + Number(v.orderTotal || 0), 0));

        return {
          scheduleId: sch.scheduleId,
          routeId: sch.routeId,
          routeName: sch.routeName,
          salesmanCode: sch.salesmanCode,
          salesmanName: sch.salesmanName,
          plannedCalls: sch.plannedCalls || rPlannedCusts.length,
          actualCalls: rActualVisits.length,
          productiveCalls: rProductive.length,
          missedCalls: Math.max(0, (sch.plannedCalls || rPlannedCusts.length) - rActualVisits.length),
          strikeRate: rActualVisits.length > 0 ? round2((rProductive.length / rActualVisits.length) * 100) : 0,
          totalBookedAmount: rBooked,
        };
      });

      return {
        date,
        totalPlannedCalls,
        totalActualVisits,
        productiveCalls: productiveVisits.length,
        nonProductiveCalls: nonProductiveVisits.length,
        missedCallsCount: missedCustomers.length,
        strikeRatePercent: strikeRate,
        coveragePercent: coverageRate,
        totalBookedAmount,
        nonProductiveBreakdown: reasonsMap,
        missedCustomers: missedCustomers.slice(0, 50),
        routeBreakdown,
      };
    });

    res.json(analytics);
  } catch (error) {
    sendRouteError(res, error, 'Failed to compute planned vs actual analytics.');
  }
});

// Salesman Route Performance Leaderboard
router.get('/routes/analytics/salesman-performance', requirePermission('routes', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const cid = tenant.companyId;

    const startDate = (req.query.startDate as string) || new Date().toISOString().slice(0, 8) + '01';
    const endDate = (req.query.endDate as string) || new Date().toISOString().slice(0, 10);

    const leaderboard = await withTenantTx(tenant, async (tx) => {
      const scope = await resolveRouteReaderScope(tx, tenant);
      const conds: any[] = [eq(salesmen.companyId, cid)];
      if (scope.callerSm) {
        conds.push(eq(salesmen.id, scope.callerSm.id));
      } else if (scope.isDistributor) {
        conds.push(eq(salesmen.distributorId, tenant.distributorId!));
      } else if (isBranchScopedRole(tenant) && tenant.branchId) {
        conds.push(eq(salesmen.branchId, tenant.branchId));
      }

      const smList = await tx
        .select({
          id: salesmen.id,
          salesmanCode: salesmen.salesmanCode,
          fullName: employees.fullName,
          phone: employees.phone,
          dailyTarget: salesmen.dailySalesTarget,
          monthlyTarget: salesmen.monthlySalesTarget,
        })
        .from(salesmen)
        .innerJoin(employees, eq(salesmen.employeeId, employees.id))
        .where(and(...conds));

      const [visits, orders, logs] = await Promise.all([
        tx
          .select({
            salesmanId: salesmanVisits.salesmanId,
            isProductive: salesmanVisits.isProductive,
            visitOutcome: salesmanVisits.visitOutcome,
            durationSeconds: salesmanVisits.durationSeconds,
            orderTotal: salesmanVisits.orderTotal,
          })
          .from(salesmanVisits)
          .where(
            and(
              eq(salesmanVisits.companyId, cid),
              sql`DATE(${salesmanVisits.checkInAt} AT TIME ZONE 'Asia/Karachi') >= ${startDate}::date`,
              sql`DATE(${salesmanVisits.checkInAt} AT TIME ZONE 'Asia/Karachi') <= ${endDate}::date`
            )
          ),
        tx
          .select({
            salesmanId: salesOrders.salesmanId,
            netTotal: salesOrders.netTotal,
          })
          .from(salesOrders)
          .where(
            and(
              eq(salesOrders.companyId, cid),
              gte(salesOrders.orderDate, startDate),
              lte(salesOrders.orderDate, endDate)
            )
          ),
        tx
          .select({
            salesmanId: salesmanActivityLogs.salesmanId,
            gpsLat: salesmanActivityLogs.gpsLat,
            gpsLng: salesmanActivityLogs.gpsLng,
            recordedAt: salesmanActivityLogs.recordedAt,
          })
          .from(salesmanActivityLogs)
          .where(
            and(
              eq(salesmanActivityLogs.companyId, cid),
              sql`DATE(${salesmanActivityLogs.recordedAt} AT TIME ZONE 'Asia/Karachi') >= ${startDate}::date`,
              sql`DATE(${salesmanActivityLogs.recordedAt} AT TIME ZONE 'Asia/Karachi') <= ${endDate}::date`
            )
          )
          .orderBy(asc(salesmanActivityLogs.recordedAt)),
      ]);

      return smList.map((sm: any) => {
        const smVisits = visits.filter((v: any) => v.salesmanId === sm.id);
        const smOrders = orders.filter((o: any) => o.salesmanId === sm.id);
        const smLogs = logs.filter((l: any) => l.salesmanId === sm.id);

        const totalVisits = smVisits.length;
        const productiveVisits = smVisits.filter(
          (v: any) => v.isProductive || v.visitOutcome === 'ORDER_BOOKED' || v.visitOutcome === 'PAYMENT_COLLECTED'
        ).length;
        const totalDurationSec = smVisits.reduce((s: number, v: any) => s + (v.durationSeconds || 0), 0);
        const avgCallDurationMin = totalVisits > 0 ? round2(totalDurationSec / totalVisits / 60) : 0;
        const strikeRate = totalVisits > 0 ? round2((productiveVisits / totalVisits) * 100) : 0;
        const totalSalesBooked = round2(smOrders.reduce((s: number, o: any) => s + Number(o.netTotal), 0));

        // Calculate approximate distance traveled from consecutive GPS points
        let distanceKm = 0;
        for (let i = 1; i < smLogs.length; i++) {
          const lat1 = Number(smLogs[i - 1].gpsLat);
          const lon1 = Number(smLogs[i - 1].gpsLng);
          const lat2 = Number(smLogs[i].gpsLat);
          const lon2 = Number(smLogs[i].gpsLng);
          if (lat1 && lon1 && lat2 && lon2) {
            distanceKm += calculateHaversineDistanceKm(lat1, lon1, lat2, lon2);
          }
        }

        return {
          salesmanId: sm.id,
          salesmanCode: sm.salesmanCode,
          fullName: sm.fullName,
          phone: sm.phone,
          dailyTarget: Number(sm.dailyTarget),
          monthlyTarget: Number(sm.monthlyTarget),
          totalVisits,
          productiveVisits,
          strikeRatePercent: strikeRate,
          avgCallDurationMinutes: avgCallDurationMin,
          totalSalesBooked,
          estimatedDistanceKm: round2(distanceKm),
        };
      });
    });

    res.json(leaderboard);
  } catch (error) {
    sendRouteError(res, error, 'Failed to compute salesman performance.');
  }
});

// Get single Route details with ordered customer stops (placed after static /routes/* subpaths)
router.get('/routes/:id', requirePermission('routes', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const routeId = req.params.id;
    if (!z.string().uuid().safeParse(routeId).success) {
      return res.status(400).json({ error: 'Invalid route ID format.' });
    }

    const data = await withTenantTx(tenant, async (tx) => {
      const route = await assertCompanyRecord<any>(tx, routes, routeId, tenant.companyId, 'Route');
      if (route.branchId) {
        assertBranchAccess(tenant, route.branchId, 'route details');
      }
      await assertSalesmanAccess(tx, tenant, route.salesmanId);

      const [sm] = await tx
        .select({
          id: salesmen.id,
          salesmanCode: salesmen.salesmanCode,
          fullName: employees.fullName,
          phone: employees.phone,
        })
        .from(salesmen)
        .innerJoin(employees, eq(salesmen.employeeId, employees.id))
        .where(eq(salesmen.id, route.salesmanId))
        .limit(1);

      const stops = await tx
        .select({
          id: routeCustomers.id,
          customerId: customers.id,
          stopSequence: routeCustomers.stopSequence,
          expectedDurationMinutes: routeCustomers.expectedDurationMinutes,
          visitDay: routeCustomers.visitDay,
          isActive: routeCustomers.isActive,
          shopName: customers.shopName,
          ownerName: customers.ownerName,
          phone: customers.phone,
          customerCategory: customers.customerCategory,
          city: customers.city,
          address: customers.address,
          currentBalance: customers.currentBalance,
          creditLimit: customers.creditLimit,
          gpsLat: customers.gpsLat,
          gpsLng: customers.gpsLng,
        })
        .from(routeCustomers)
        .innerJoin(customers, eq(routeCustomers.customerId, customers.id))
        .where(and(eq(routeCustomers.routeId, routeId), eq(routeCustomers.companyId, tenant.companyId)))
        .orderBy(asc(routeCustomers.stopSequence));

      return {
        ...route,
        salesman: sm || null,
        stops,
      };
    });

    res.json(data);
  } catch (error) {
    sendRouteError(res, error, 'Failed to fetch route details.');
  }
});

// Update Route and Customer Stop Sequencing
router.put('/routes/:id', requirePermission('routes', 'edit'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const routeId = req.params.id;
    if (!z.string().uuid().safeParse(routeId).success) {
      return res.status(400).json({ error: 'Invalid route ID format.' });
    }

    const schema = z.object({
      routeName: z.string().min(2).max(100).optional(),
      salesmanId: z.string().uuid().optional(),
      beatId: z.string().uuid().optional().nullable(),
      territoryId: z.string().uuid().optional().nullable(),
      visitDay: z.enum(['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY']).optional(),
      targetCalls: z.number().int().min(0).optional(),
      estimatedDistanceKm: z.number().min(0).optional(),
      estimatedDurationMinutes: z.number().min(0).optional(),
      isActive: z.boolean().optional(),
      customerStops: z
        .array(
          z.object({
            customerId: z.string().uuid(),
            stopSequence: z.number().int().positive().optional(),
            expectedDurationMinutes: z.number().int().positive().optional(),
          })
        )
        .optional(),
    });

    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const updated = await withTenantTx(tenant, async (tx) => {
      const scope = await resolveRouteReaderScope(tx, tenant);
      const existing = await assertCompanyRecord<any>(tx, routes, routeId, tenant.companyId, 'Route');
      if (existing.branchId) {
        assertBranchAccess(tenant, existing.branchId, 'route modification');
      }
      await assertSalesmanAccess(tx, tenant, existing.salesmanId);

      if (d.salesmanId) {
        const sm = await assertCompanyRecord<any>(tx, salesmen, d.salesmanId, tenant.companyId, 'Salesman');
        assertBranchAccess(tenant, sm.branchId, 'salesman assignment');
        assertRouteQuerySalesmanAllowed(scope, sm.id);
      }

      const updateData: any = { updatedAt: new Date() };
      if (d.routeName) updateData.routeName = d.routeName.trim();
      if (d.salesmanId) updateData.salesmanId = d.salesmanId;
      if (d.beatId !== undefined) updateData.beatId = d.beatId;
      if (d.territoryId !== undefined) updateData.territoryId = d.territoryId;
      if (d.visitDay) updateData.visitDay = d.visitDay;
      if (d.targetCalls !== undefined) updateData.targetCalls = d.targetCalls;
      if (d.estimatedDistanceKm !== undefined) updateData.estimatedDistanceKm = d.estimatedDistanceKm.toString();
      if (d.estimatedDurationMinutes !== undefined) updateData.estimatedDurationMinutes = d.estimatedDurationMinutes;
      if (d.isActive !== undefined) updateData.isActive = d.isActive;

      if (d.customerStops) {
        updateData.customerIds = d.customerStops.map((s) => s.customerId);
        await tx.delete(routeCustomers).where(eq(routeCustomers.routeId, routeId));

        for (let idx = 0; idx < d.customerStops.length; idx++) {
          const stop = d.customerStops[idx];
          await assertCompanyRecord(tx, customers, stop.customerId, tenant.companyId, 'Customer');
          await tx.insert(routeCustomers).values({
            companyId: tenant.companyId,
            routeId,
            customerId: stop.customerId,
            stopSequence: stop.stopSequence ?? idx + 1,
            expectedDurationMinutes: stop.expectedDurationMinutes ?? 15,
            visitDay: d.visitDay || existing.visitDay,
            isActive: true,
          });
        }
      }

      const [row] = await tx.update(routes).set(updateData).where(eq(routes.id, routeId)).returning();
      return row;
    });

    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Failed to update route.');
  }
});

// Re-assign salesman to route
router.post('/routes/:id/assign-salesman', requirePermission('routes', 'edit'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const routeId = req.params.id;
    const schema = z.object({
      salesmanId: z.string().uuid(),
    });

    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const { salesmanId } = parsed.data;

    const updated = await withTenantTx(tenant, async (tx) => {
      const scope = await resolveRouteReaderScope(tx, tenant);
      const route = await assertCompanyRecord<any>(tx, routes, routeId, tenant.companyId, 'Route');
      await assertSalesmanAccess(tx, tenant, route.salesmanId);
      const sm = await assertCompanyRecord<any>(tx, salesmen, salesmanId, tenant.companyId, 'Salesman');
      assertBranchAccess(tenant, sm.branchId, 'salesman assignment');
      assertRouteQuerySalesmanAllowed(scope, sm.id);

      const [row] = await tx
        .update(routes)
        .set({
          salesmanId,
          branchId: sm.branchId,
          updatedAt: new Date(),
        })
        .where(eq(routes.id, routeId))
        .returning();

      await writeAuditLog({
        tenant,
        entityType: 'routes',
        entityId: routeId,
        action: 'EDIT',
        newValues: { routeName: route.routeName, assignedSalesmanCode: sm.salesmanCode },
      });

      return row;
    });

    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Failed to assign salesman to route.');
  }
});

// ============================================================================
// 6. ENHANCED MOBILE SALESMAN API SUITE (/api/v1/mobile/salesman/*)
// ============================================================================

// Fetch assigned routes for logged in salesman
router.get('/mobile/salesman/routes', requirePermission('sales', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const cid = tenant.companyId;

    const data = await withTenantTx(tenant, async (tx) => {
      let smList: any[] = [];
      const [sm] = await tx
        .select({
          id: salesmen.id,
          branchId: salesmen.branchId,
          territoryId: salesmen.territoryId,
          salesmanCode: salesmen.salesmanCode,
        })
        .from(salesmen)
        .innerJoin(employees, eq(salesmen.employeeId, employees.id))
        .where(and(eq(salesmen.companyId, cid), eq(employees.userId, tenant.userId)))
        .limit(1);

      if (sm) {
        smList = [sm];
      } else if (tenant.roleCode === 'SALESMAN') {
        // Strict rule: Salesman without linked employee/salesman mapping gets zero routes
        return [];
      } else {
        // Manager/Admin preview scoped to active branch if branch-scoped
        const smConds: any[] = [eq(salesmen.companyId, cid)];
        if (isBranchScopedRole(tenant) && tenant.branchId) {
          smConds.push(eq(salesmen.branchId, tenant.branchId));
        }
        smList = await tx.select().from(salesmen).where(and(...smConds)).limit(10);
      }

      const smIds = smList.map((s) => s.id);
      if (smIds.length === 0) return [];

      const routeRows = await tx
        .select({
          id: routes.id,
          routeName: routes.routeName,
          routeCode: routes.routeCode,
          visitDay: routes.visitDay,
          salesmanId: routes.salesmanId,
          territoryId: routes.territoryId,
          beatId: routes.beatId,
          targetCalls: routes.targetCalls,
          estimatedDistanceKm: routes.estimatedDistanceKm,
          estimatedDurationMinutes: routes.estimatedDurationMinutes,
          beatName: beats.name,
          territoryName: territories.name,
        })
        .from(routes)
        .leftJoin(beats, eq(routes.beatId, beats.id))
        .leftJoin(territories, eq(routes.territoryId, territories.id))
        .where(and(eq(routes.companyId, cid), inArray(routes.salesmanId, smIds), eq(routes.isActive, true)))
        .orderBy(asc(routes.visitDay), asc(routes.routeName));

      return routeRows;
    });

    res.json(data);
  } catch (error) {
    sendRouteError(res, error, 'Failed to fetch assigned mobile routes.');
  }
});

// Fetch assigned customers on route (with sequencing, balance & location)
router.get('/mobile/salesman/routes/:routeId/customers', requirePermission('sales', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const routeId = req.params.routeId;

    const data = await withTenantTx(tenant, async (tx) => {
      const route = await assertCompanyRecord<any>(tx, routes, routeId, tenant.companyId, 'Route');
      if (route.branchId) {
        assertBranchAccess(tenant, route.branchId, 'mobile route customers');
      }
      await assertSalesmanAccess(tx, tenant, route.salesmanId);

      const callerSm =
        !tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN'
          ? await resolveAuthenticatedSalesman(tx, tenant)
          : null;

      // 1. Fetch from route_customers
      const orderedStops = await tx
        .select({
          stopId: routeCustomers.id,
          stopSequence: routeCustomers.stopSequence,
          expectedDurationMinutes: routeCustomers.expectedDurationMinutes,
          customerId: customers.id,
          distributorId: customers.distributorId,
          shopName: customers.shopName,
          ownerName: customers.ownerName,
          phone: customers.phone,
          customerCategory: customers.customerCategory,
          address: customers.address,
          city: customers.city,
          creditLimit: customers.creditLimit,
          currentBalance: customers.currentBalance,
          gpsLat: customers.gpsLat,
          gpsLng: customers.gpsLng,
        })
        .from(routeCustomers)
        .innerJoin(customers, eq(routeCustomers.customerId, customers.id))
        .where(and(eq(routeCustomers.routeId, routeId), eq(routeCustomers.companyId, tenant.companyId)))
        .orderBy(asc(routeCustomers.stopSequence));

      if (orderedStops.length > 0) {
        return callerSm?.distributorId
          ? orderedStops.filter((s: any) => s.distributorId === callerSm.distributorId)
          : orderedStops;
      }

      // Fallback if route only has JSON array
      if (Array.isArray(route.customerIds) && route.customerIds.length > 0) {
        const custRows = await tx
          .select({
            customerId: customers.id,
            distributorId: customers.distributorId,
            shopName: customers.shopName,
            ownerName: customers.ownerName,
            phone: customers.phone,
            customerCategory: customers.customerCategory,
            address: customers.address,
            city: customers.city,
            creditLimit: customers.creditLimit,
            currentBalance: customers.currentBalance,
            gpsLat: customers.gpsLat,
            gpsLng: customers.gpsLng,
          })
          .from(customers)
          .where(and(eq(customers.companyId, tenant.companyId), inArray(customers.id, route.customerIds)));

        const filtered = callerSm?.distributorId
          ? custRows.filter((c: any) => c.distributorId === callerSm.distributorId)
          : custRows;

        return filtered.map((c: any, idx: number) => ({
          stopId: c.customerId,
          stopSequence: idx + 1,
          expectedDurationMinutes: 15,
          ...c,
        }));
      }

      return [];
    });

    res.json(data);
  } catch (error) {
    sendRouteError(res, error, 'Failed to fetch mobile route customers.');
  }
});

// GPS Check-in with active visit lock & mock location verification
router.post('/mobile/salesman/checkin', requirePermission('sales', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      idempotencyKey: z.string().min(6),
      salesmanId: z.string().uuid(),
      customerId: z.string().uuid(),
      routeId: z.string().uuid().optional().nullable(),
      beatId: z.string().uuid().optional().nullable(),
      scheduleId: z.string().uuid().optional().nullable(),
      gpsLat: z.coerce.number().min(-90).max(90),
      gpsLng: z.coerce.number().min(-180).max(180),
      batteryLevel: z.number().int().min(0).max(100).optional(),
      isMockGps: z.boolean().default(false),
      visitOutcome: z.string().default('ORDER_BOOKED'),
      notes: z.string().optional(),
      checkInTimestamp: z.string().optional(), // ISO string from mobile client
    });

    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    // Reject spoofed GPS if flagged by mobile OS security provider
    if (d.isMockGps) {
      return res.status(400).json({
        error: 'Security Violation: Mock GPS/Location spoofing detected. Check-in rejected.',
      });
    }

    // Validate timestamp (cannot be future or older than 7 days)
    const now = Date.now();
    let checkInDate = new Date();
    if (d.checkInTimestamp) {
      const clientTime = new Date(d.checkInTimestamp).getTime();
      if (!Number.isNaN(clientTime)) {
        if (clientTime > now + 300_000) {
          return res.status(400).json({ error: 'Check-in timestamp cannot be in the future.' });
        }
        if (clientTime < now - 7 * 86400 * 1000) {
          return res.status(400).json({ error: 'Check-in timestamp is older than 7 days limit.' });
        }
        checkInDate = new Date(clientTime);
      }
    }

    const result = await withTenantTx(tenant, async (tx) => {
      // 1. Check idempotency
      const existing = await tx
        .select()
        .from(salesmanVisits)
        .where(and(eq(salesmanVisits.companyId, tenant.companyId), eq(salesmanVisits.idempotencyKey, d.idempotencyKey)));
      if (existing.length > 0) {
        return { deduplicated: true, visit: existing[0] };
      }

      // 2. Validate tenant, salesman ownership, territory & branch permissions
      const sm = await assertCompanyRecord<any>(tx, salesmen, d.salesmanId, tenant.companyId, 'Salesman');
      assertBranchAccess(tenant, sm.branchId, 'salesman check-in');
      await assertSalesmanAccess(tx, tenant, sm.id);
      const cust = await assertCompanyRecord<any>(tx, customers, d.customerId, tenant.companyId, 'Customer');
      assertBranchAccess(tenant, cust.branchId, 'check-in customer');
      if (!tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN') {
        await assertSalesmanCustomerAccess(tx, tenant, sm, cust, 'check-in customer');
      }

      if (d.routeId) {
        const route = await assertCompanyRecord<any>(tx, routes, d.routeId, tenant.companyId, 'Route');
        if (tenant.roleCode === 'SALESMAN' && route.salesmanId !== sm.id) {
          throw new HttpError(403, 'Forbidden: Check-in route is not assigned to this salesman.');
        }
      }

      // 3. Active visit lock: Check if salesman has another un-checkout visit
      const activeVisits = await tx
        .select()
        .from(salesmanVisits)
        .where(
          and(
            eq(salesmanVisits.companyId, tenant.companyId),
            eq(salesmanVisits.salesmanId, d.salesmanId),
            isNull(salesmanVisits.checkOutAt)
          )
        )
        .orderBy(desc(salesmanVisits.checkInAt))
        .limit(1);

      if (activeVisits.length > 0 && activeVisits[0].customerId !== d.customerId) {
        // Auto-close stale active visit (> 2 hours) or require checkout
        const activeAgeMinutes = (now - new Date(activeVisits[0].checkInAt).getTime()) / 60000;
        if (activeAgeMinutes < 120) {
          throw new HttpError(
            409,
            `Salesman already has an active check-in at another customer. Please check out first.`
          );
        } else {
          // Auto-close stale checkin
          await tx
            .update(salesmanVisits)
            .set({
              checkOutAt: new Date(new Date(activeVisits[0].checkInAt).getTime() + 15 * 60000),
              durationSeconds: 900,
              notes: (activeVisits[0].notes || '') + ' [Auto-closed due to new check-in]',
            })
            .where(eq(salesmanVisits.id, activeVisits[0].id));
        }
      }

      // 4. Calculate distance to customer's registered shop GPS
      let distanceMeters = 0;
      if (cust.gpsLat && cust.gpsLng) {
        const distKm = calculateHaversineDistanceKm(
          d.gpsLat,
          d.gpsLng,
          Number(cust.gpsLat),
          Number(cust.gpsLng)
        );
        distanceMeters = Math.round(distKm * 1000);
      }

      // 5. Insert Visit
      const [visit] = await tx
        .insert(salesmanVisits)
        .values({
          companyId: tenant.companyId,
          salesmanId: d.salesmanId,
          customerId: d.customerId,
          routeId: d.routeId ?? null,
          beatId: d.beatId ?? null,
          scheduleId: d.scheduleId ?? null,
          checkInAt: checkInDate,
          gpsLat: d.gpsLat.toFixed(7),
          gpsLng: d.gpsLng.toFixed(7),
          distanceMeters: distanceMeters.toString(),
          batteryLevel: d.batteryLevel ?? null,
          isMockGps: d.isMockGps,
          visitOutcome: d.visitOutcome,
          notes: d.notes ?? null,
          idempotencyKey: d.idempotencyKey,
        })
        .returning();

      // 6. Record activity breadcrumb
      await tx.insert(salesmanActivityLogs).values({
        companyId: tenant.companyId,
        salesmanId: d.salesmanId,
        routeId: d.routeId ?? null,
        visitId: visit.id,
        eventType: 'CHECK_IN',
        gpsLat: d.gpsLat.toFixed(7),
        gpsLng: d.gpsLng.toFixed(7),
        batteryLevel: d.batteryLevel ?? null,
        isMockGps: d.isMockGps,
        notes: `Checked in at ${cust.shopName} (${distanceMeters}m from shop pin)`,
        recordedAt: checkInDate,
      });

      return { deduplicated: false, visit };
    });

    res.status(result.deduplicated ? 200 : 201).json(result);
  } catch (error) {
    sendRouteError(res, error, 'GPS check-in failed.');
  }
});

// GPS Check-out with visit duration, outcome & non-productive reasons
router.post('/mobile/salesman/checkout', requirePermission('sales', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      visitId: z.string().uuid(),
      gpsLat: z.coerce.number().min(-90).max(90).optional(),
      gpsLng: z.coerce.number().min(-180).max(180).optional(),
      visitOutcome: z
        .enum(['ORDER_BOOKED', 'PAYMENT_COLLECTED', 'NON_PRODUCTIVE', 'INQUIRY_ONLY'])
        .default('NON_PRODUCTIVE'),
      nonProductiveReason: z
        .enum([
          'SHOP_CLOSED',
          'OWNER_NOT_AVAILABLE',
          'STOCK_SUFFICIENT',
          'PAYMENT_DISPUTE',
          'NO_BUDGET',
          'COMPETITOR_BOUGHT',
          'OTHER',
        ])
        .optional()
        .nullable(),
      isProductive: z.boolean().optional(),
      orderId: z.string().uuid().optional().nullable(),
      orderTotal: z.number().min(0).optional(),
      notes: z.string().optional(),
      batteryLevel: z.number().int().min(0).max(100).optional(),
      checkOutTimestamp: z.string().optional(),
    });

    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const updated = await withTenantTx(tenant, async (tx) => {
      const visit = await assertCompanyRecord<any>(tx, salesmanVisits, d.visitId, tenant.companyId, 'Visit');
      const sm = await assertCompanyRecord<any>(tx, salesmen, visit.salesmanId, tenant.companyId, 'Salesman');
      assertBranchAccess(tenant, sm.branchId, 'salesman checkout');
      await assertSalesmanAccess(tx, tenant, sm.id);

      const checkOutDate = d.checkOutTimestamp ? new Date(d.checkOutTimestamp) : new Date();
      const checkInTime = new Date(visit.checkInAt).getTime();
      const checkOutTime = checkOutDate.getTime();
      const durationSeconds = Math.max(1, Math.round((checkOutTime - checkInTime) / 1000));

      const isProductive =
        d.isProductive ??
        (d.visitOutcome === 'ORDER_BOOKED' || d.visitOutcome === 'PAYMENT_COLLECTED' || Number(d.orderTotal || 0) > 0);

      const [row] = await tx
        .update(salesmanVisits)
        .set({
          checkOutAt: checkOutDate,
          durationSeconds,
          isProductive,
          visitOutcome: d.visitOutcome,
          nonProductiveReason: isProductive ? null : (d.nonProductiveReason ?? 'OTHER'),
          ...(d.gpsLat ? { checkOutGpsLat: d.gpsLat.toFixed(7) } : {}),
          ...(d.gpsLng ? { checkOutGpsLng: d.gpsLng.toFixed(7) } : {}),
          ...(d.orderId ? { orderId: d.orderId } : {}),
          ...(d.orderTotal !== undefined ? { orderTotal: d.orderTotal.toFixed(2) } : {}),
          ...(d.batteryLevel !== undefined ? { batteryLevel: d.batteryLevel } : {}),
          ...(d.notes ? { notes: (visit.notes ? `${visit.notes} | ` : '') + d.notes } : {}),
        })
        .where(eq(salesmanVisits.id, visit.id))
        .returning();

      // Activity log
      if (d.gpsLat && d.gpsLng) {
        await tx.insert(salesmanActivityLogs).values({
          companyId: tenant.companyId,
          salesmanId: visit.salesmanId,
          routeId: visit.routeId,
          visitId: visit.id,
          eventType: 'CHECK_OUT',
          gpsLat: d.gpsLat.toFixed(7),
          gpsLng: d.gpsLng.toFixed(7),
          batteryLevel: d.batteryLevel ?? null,
          notes: `Checked out (${durationSeconds}s, ${d.visitOutcome})`,
          recordedAt: checkOutDate,
        });
      }

      return row;
    });

    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Check-out failed.');
  }
});

// Append visit notes
router.post('/mobile/salesman/visit-notes', requirePermission('sales', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      visitId: z.string().uuid(),
      notes: z.string().min(1).max(1000),
    });

    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const { visitId, notes } = parsed.data;

    const updated = await withTenantTx(tenant, async (tx) => {
      const visit = await assertCompanyRecord<any>(tx, salesmanVisits, visitId, tenant.companyId, 'Visit');
      const sm = await assertCompanyRecord<any>(tx, salesmen, visit.salesmanId, tenant.companyId, 'Salesman');
      assertBranchAccess(tenant, sm.branchId, 'visit notes');
      await assertSalesmanAccess(tx, tenant, sm.id);

      const mergedNotes = visit.notes ? `${visit.notes}\n[Update]: ${notes}` : notes;
      const [row] = await tx
        .update(salesmanVisits)
        .set({ notes: mergedNotes })
        .where(eq(salesmanVisits.id, visitId))
        .returning();

      return row;
    });

    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Failed to append visit notes.');
  }
});

// Book order directly linked to customer visit
router.post('/mobile/salesman/visit-order', requirePermission('sales', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      idempotencyKey: z.string().min(6),
      visitId: z.string().uuid(),
      salesmanId: z.string().uuid(),
      customerId: z.string().uuid(),
      branchId: z.string().uuid(),
      warehouseId: z.string().uuid(),
      saleType: z.enum(['CASH', 'CREDIT']).default('CREDIT'),
      applyAutoSchemes: z.boolean().default(true),
      items: z
        .array(
          z.object({
            productId: z.string().uuid(),
            unitId: z.string().uuid(),
            qty: z.coerce.number().positive(),
            unitPrice: z.coerce.number().positive(),
          })
        )
        .min(1),
    });

    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    assertBranchAccess(tenant, d.branchId, 'visit order booking');

    const result = await withTenantTx(tenant, async (tx) => {
      // Check idempotency on salesOrders
      const existing = await tx
        .select()
        .from(salesOrders)
        .where(and(eq(salesOrders.companyId, tenant.companyId), eq(salesOrders.idempotencyKey, d.idempotencyKey)));
      if (existing.length > 0) {
        return { deduplicated: true, order: existing[0] };
      }

      const visit = await assertCompanyRecord<any>(tx, salesmanVisits, d.visitId, tenant.companyId, 'Visit');
      const sm = await assertCompanyRecord<any>(tx, salesmen, d.salesmanId, tenant.companyId, 'Salesman');
      assertBranchAccess(tenant, sm.branchId, 'visit order');
      await assertSalesmanAccess(tx, tenant, sm.id);
      if (visit.salesmanId !== sm.id || visit.customerId !== d.customerId) {
        throw new HttpError(403, 'Forbidden: Visit record does not match the specified salesman and customer.');
      }
      const cust = await assertCompanyRecord<any>(tx, customers, d.customerId, tenant.companyId, 'Customer');
      assertBranchAccess(tenant, cust.branchId, 'customer visit order');
      if (!tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN') {
        await assertSalesmanCustomerAccess(tx, tenant, sm, cust, 'visit order customer');
      }
      await assertCompanyRecord(tx, warehouses, d.warehouseId, tenant.companyId, 'Warehouse');

      const orderDate = todayIsoPKT();
      let subtotal = 0;
      const preScheme: any[] = [];

      for (let i = 0; i < d.items.length; i++) {
        const item = d.items[i];
        const prod = await assertCompanyRecord<any>(tx, products, item.productId, tenant.companyId, 'Product');
        if (prod.status !== 'ACTIVE') {
          throw new HttpError(400, `Product ${prod.sku} is inactive.`);
        }
        const baseQty = await convertToBaseUnits(tx, tenant.companyId, item.productId, item.unitId, item.qty);
        const factor = baseQty / (item.qty || 1);
        const serverBasePrice = resolveAuthoritativeBaseUnitPrice(prod, cust.customerCategory);
        const serverUnitPrice = round2(serverBasePrice * factor);
        const effectiveBaseFromClient = item.unitPrice / (factor || 1);
        if (Number(prod.minSellingPrice) > 0 && effectiveBaseFromClient + 0.01 < Number(prod.minSellingPrice)) {
          throw new HttpError(400, `Price below minimum selling price for ${prod.sku}.`);
        }
        const effectiveUnitPrice = Math.abs(item.unitPrice - serverUnitPrice) > 0.05 ? serverUnitPrice : item.unitPrice;
        const lineSub = round2(item.qty * effectiveUnitPrice);
        const gstRate = Number(prod.gstRate ?? 18);
        subtotal = round2(subtotal + lineSub);
        preScheme.push({ ...item, unitPrice: effectiveUnitPrice, lineIndex: i, baseQty, lineSub, gstRate });
      }

      // Evaluate trade schemes (preview first; reserve ONLY after credit validation passes)
      const schemeReq = {
        companyId: tenant.companyId,
        branchId: d.branchId,
        orderDate,
        customerId: d.customerId,
        lines: preScheme.map((p) => ({
          lineIndex: p.lineIndex,
          productId: p.productId,
          baseQty: p.baseQty,
          lineGrossBeforeDiscount: p.lineSub,
          manualDiscount: 0,
          gstRate: p.gstRate,
        })),
        applyAutoSchemes: d.applyAutoSchemes,
      };

      const computeLines = (evalRes: any) => {
        let disc = 0;
        let tax = 0;
        const rows: any[] = [];
        for (let i = 0; i < preScheme.length; i++) {
          const item = preScheme[i];
          const schLine = evalRes.lineResults[i];
          const lineNet = round2(Math.max(0, item.lineSub - schLine.schemeDiscountAmount));
          const lineTax = round2((lineNet * item.gstRate) / 100);
          disc = round2(disc + schLine.schemeDiscountAmount);
          tax = round2(tax + lineTax);
          rows.push({
            ...item,
            freeBaseQty: schLine.freeBaseQty,
            discountAmount: schLine.schemeDiscountAmount,
            appliedSchemeId: schLine.appliedSchemeId,
            appliedSchemeCode: schLine.appliedSchemeCode,
            lineTax,
            lineTotal: round2(lineNet + lineTax),
          });
        }
        return { discountTotal: disc, taxTotal: tax, netTotal: round2(subtotal - disc + tax), prepared: rows };
      };

      const previewEval = await evaluateAndCalculateSchemes(tx, { ...schemeReq, reserve: false });
      const previewTotals = computeLines(previewEval);

      let effectiveLimit = 0;
      if (d.saleType === 'CREDIT') {
        if (cust.creditHold) {
          throw new HttpError(400, `Customer ${cust.shopName} is on Credit Hold (${cust.creditHoldReason || 'Overdue balance'}).`);
        }
        const overrideAmt =
          cust.creditOverrideUntil && String(cust.creditOverrideUntil) >= orderDate ? Number(cust.creditOverrideAmount || 0) : 0;
        effectiveLimit = round2(Number(cust.creditLimit) + overrideAmt);
        const projected = round2(Number(cust.currentBalance) + previewTotals.netTotal);
        if (effectiveLimit > 0 && projected > effectiveLimit) {
          throw new HttpError(400, `Credit limit exceeded for ${cust.shopName}: projected Rs. ${projected.toLocaleString()} > limit Rs. ${effectiveLimit.toLocaleString()}.`);
        }
      }

      const schemeEval = await evaluateAndCalculateSchemes(tx, { ...schemeReq, reserve: true });
      const { discountTotal, taxTotal, netTotal, prepared } = computeLines(schemeEval);
      if (d.saleType === 'CREDIT' && effectiveLimit > 0) {
        const projectedAfter = round2(Number(cust.currentBalance) + netTotal);
        if (projectedAfter > effectiveLimit) {
          throw new HttpError(400, `Credit limit exceeded for ${cust.shopName}: projected Rs. ${projectedAfter.toLocaleString()} > limit Rs. ${effectiveLimit.toLocaleString()}.`);
        }
      }

      // Create Sales Order
      const [order] = await tx
        .insert(salesOrders)
        .values({
          companyId: tenant.companyId,
          branchId: d.branchId,
          warehouseId: d.warehouseId,
          orderNumber: `VIS-SO-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`,
          orderSource: 'ANDROID_APP',
          customerId: d.customerId,
          salesmanId: d.salesmanId,
          saleType: d.saleType,
          orderDate,
          status: 'PENDING_APPROVAL',
          subtotal: subtotal.toFixed(2),
          discountTotal: discountTotal.toFixed(2),
          taxTotal: taxTotal.toFixed(2),
          netTotal: netTotal.toFixed(2),
          schemeAppliedSummary: schemeEval.summary.length > 0 ? schemeEval.summary : null,
          idempotencyKey: d.idempotencyKey,
          createdBy: tenant.userId,
        })
        .returning();

      // Insert Order Items
      for (const item of prepared) {
        await tx.insert(salesOrderItems).values({
          salesOrderId: order.id,
          productId: item.productId,
          unitId: item.unitId,
          qty: item.qty.toFixed(3),
          baseQty: item.baseQty.toFixed(3),
          freeBaseQty: (item.freeBaseQty || 0).toFixed(3),
          unitPrice: item.unitPrice.toFixed(4),
          discountAmount: item.discountAmount.toFixed(2),
          taxAmount: item.lineTax.toFixed(2),
          lineTotal: item.lineTotal.toFixed(2),
          appliedSchemeId: item.appliedSchemeId ?? null,
          appliedSchemeCode: item.appliedSchemeCode ?? null,
        });
      }

      // Link order back to visit and mark visit as productive!
      await tx
        .update(salesmanVisits)
        .set({
          isProductive: true,
          visitOutcome: 'ORDER_BOOKED',
          orderId: order.id,
          orderTotal: netTotal.toFixed(2),
        })
        .where(eq(salesmanVisits.id, visit.id));

      // Record activity breadcrumb
      await tx.insert(salesmanActivityLogs).values({
        companyId: tenant.companyId,
        salesmanId: d.salesmanId,
        routeId: visit.routeId,
        visitId: visit.id,
        eventType: 'ORDER_BOOKED',
        gpsLat: visit.gpsLat,
        gpsLng: visit.gpsLng,
        notes: `Order ${order.orderNumber} booked during visit (Rs. ${netTotal})`,
        recordedAt: new Date(),
      });

      return { deduplicated: false, order };
    });

    res.status(result.deduplicated ? 200 : 201).json(result);
  } catch (error) {
    sendRouteError(res, error, 'Failed to book order from visit.');
  }
});

// Offline Synchronization Batch Endpoint
router.post('/mobile/salesman/offline-sync', requirePermission('sales', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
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
    });

    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const { visits, breadcrumbs } = parsed.data;

    const syncReport = await withTenantTx(tenant, async (tx) => {
      let visitsSynced = 0;
      let visitsDeduplicated = 0;
      let visitsRejected = 0;
      let breadcrumbsSynced = 0;

      // Sync visits with tenant/branch/salesman validation & idempotency
      for (const v of visits) {
        if (v.isMockGps) {
          visitsRejected++;
          continue; // Skip spoofed locations
        }
        const existing = await tx
          .select()
          .from(salesmanVisits)
          .where(and(eq(salesmanVisits.companyId, tenant.companyId), eq(salesmanVisits.idempotencyKey, v.idempotencyKey)));

        if (existing.length > 0) {
          visitsDeduplicated++;
          continue;
        }

        const sm = await assertCompanyRecord<any>(tx, salesmen, v.salesmanId, tenant.companyId, 'Salesman');
        assertBranchAccess(tenant, sm.branchId, 'offline visit sync');
        await assertSalesmanAccess(tx, tenant, sm.id);
        await assertCompanyRecord(tx, customers, v.customerId, tenant.companyId, 'Customer');
        if (v.routeId) {
          const route = await assertCompanyRecord<any>(tx, routes, v.routeId, tenant.companyId, 'Route');
          if (tenant.roleCode === 'SALESMAN' && route.salesmanId !== sm.id) {
            throw new HttpError(403, 'Forbidden: Offline visit route is not assigned to this salesman.');
          }
        }

        await tx
          .insert(salesmanVisits)
          .values({
            companyId: tenant.companyId,
            salesmanId: v.salesmanId,
            customerId: v.customerId,
            routeId: v.routeId ?? null,
            beatId: v.beatId ?? null,
            checkInAt: new Date(v.checkInAt),
            checkOutAt: v.checkOutAt ? new Date(v.checkOutAt) : null,
            gpsLat: v.gpsLat.toFixed(7),
            gpsLng: v.gpsLng.toFixed(7),
            checkOutGpsLat: v.checkOutGpsLat ? v.checkOutGpsLat.toFixed(7) : null,
            checkOutGpsLng: v.checkOutGpsLng ? v.checkOutGpsLng.toFixed(7) : null,
            durationSeconds: v.durationSeconds ?? 0,
            isProductive: v.isProductive,
            visitOutcome: v.visitOutcome,
            nonProductiveReason: v.nonProductiveReason ?? null,
            notes: v.notes ?? null,
            idempotencyKey: v.idempotencyKey,
          })
          .returning();

        visitsSynced++;
      }

      // Sync breadcrumbs with validation
      for (const b of breadcrumbs) {
        const sm = await assertCompanyRecord<any>(tx, salesmen, b.salesmanId, tenant.companyId, 'Salesman');
        assertBranchAccess(tenant, sm.branchId, 'offline breadcrumb sync');
        await assertSalesmanAccess(tx, tenant, sm.id);

        await tx.insert(salesmanActivityLogs).values({
          companyId: tenant.companyId,
          salesmanId: b.salesmanId,
          routeId: b.routeId ?? null,
          eventType: b.eventType,
          gpsLat: b.gpsLat.toFixed(7),
          gpsLng: b.gpsLng.toFixed(7),
          recordedAt: new Date(b.recordedAt),
        });
        breadcrumbsSynced++;
      }

      return {
        success: true,
        visitsSynced,
        visitsDeduplicated,
        visitsRejected,
        breadcrumbsSynced,
        serverTime: new Date().toISOString(),
      };
    });

    res.json(syncReport);
  } catch (error) {
    sendRouteError(res, error, 'Offline synchronization failed.');
  }
});

export default router;
