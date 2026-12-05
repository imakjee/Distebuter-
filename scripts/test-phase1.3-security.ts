import * as dotenv from 'dotenv';
dotenv.config();

import express from 'express';
import http from 'http';
import crypto from 'crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db, pool as appPool } from '../src/db/index.ts';
import {
  auditLogs,
  branches,
  companies,
  customers,
  distributorInventoryBalances,
  distributors,
  employees,
  notifications,
  permissions,
  products,
  rolePermissions,
  roles,
  salesInvoices,
  salesmen,
  salesOrders,
  secondaryInvoices,
  userRoles,
  users,
} from '../src/db/schema.ts';
import {
  AuthRequest,
  AuthResolutionError,
  mapFirebaseAuthError,
  resolveTenantContext,
  TenantContext,
} from '../src/middleware/auth.ts';
import {
  HttpError,
  resolveAuthenticatedSalesman,
  sendRouteError,
  withTenantTx,
} from '../src/server/services/tenant-guard.ts';
import { escapeCsvCell } from '../src/lib/api.ts';
import orgRoutes from '../src/server/routes/org.routes.ts';
import claimsRoutes from '../src/server/routes/claims.routes.ts';
import tradeRoutes from '../src/server/routes/trade.routes.ts';
import salesChannelsRoutes from '../src/server/routes/sales-channels.routes.ts';
import distributorPortalRoutes from '../src/server/routes/distributor-portal.routes.ts';
import commissionsRoutes from '../src/server/routes/commissions.routes.ts';
import biAnalyticsRoutes from '../src/server/routes/bi-analytics.routes.ts';

interface CheckResult {
  id: string;
  label: string;
  status: 'PASS' | 'FAIL';
  detail?: string;
}

const results: CheckResult[] = [];

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

async function runCheck(id: string, label: string, fn: () => Promise<void>) {
  try {
    await fn();
    results.push({ id, label, status: 'PASS' });
    console.log(`  [PASS] ${id}: ${label}`);
  } catch (err: any) {
    results.push({ id, label, status: 'FAIL', detail: err?.message || String(err) });
    console.error(`  [FAIL] ${id}: ${label} -> ${err?.message || err}`);
  }
}

async function httpReq(
  baseUrl: string,
  method: string,
  path: string,
  actorKey: string,
  body?: unknown
) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'x-test-actor': actorKey,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, headers: res.headers, body: json };
}

async function loadRolePermissions(roleCode: string): Promise<{ role: any; permSet: Set<string>; permIds: string[] }> {
  const [role] = await db.select().from(roles).where(eq(roles.code, roleCode)).limit(1);
  assert(role, `Role ${roleCode} must exist`);
  const rows = await db
    .select({
      id: permissions.id,
      moduleKey: permissions.moduleKey,
      actionKey: permissions.actionKey,
    })
    .from(rolePermissions)
    .innerJoin(permissions, eq(rolePermissions.permissionId, permissions.id))
    .where(eq(rolePermissions.roleId, role.id));
  return {
    role,
    permSet: new Set(rows.map((r) => `${r.moduleKey}:${r.actionKey}`)),
    permIds: rows.map((r) => r.id),
  };
}

async function main() {
  const tag = `p13_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
  console.log(`\n=== PHASE 1.3 TARGETED SECURITY HARDENING SUITE (${tag}) ===\n`);

  const createdUserIds: string[] = [];
  const createdNotifIdsByCompany: Array<{ companyId: string; ids: string[] }> = [];
  const createdEmployeeIdsByCompany: Array<{ companyId: string; id: string }> = [];
  const createdSalesmanIdsByCompany: Array<{ companyId: string; id: string }> = [];
  const createdAuditLogCutoff = new Date();
  let originalCustomerPermIds: string[] = [];
  let customerRoleId = '';
  let server: http.Server | null = null;

  try {
    // Load existing companies (prefer company with invoices/distributors/branches)
    const allCompanies = await db.select().from(companies);
    assert(allCompanies.length >= 2, 'At least 2 companies required in DB for cross-company tests');

    let companyA = allCompanies[0];
    let companyB = allCompanies[1];
    let compABranches: any[] = [];
    let compADists: any[] = [];
    let compACusts: any[] = [];
    let compAInvoices: any[] = [];
    let compASecInvoices: any[] = [];
    let compADistInv: any[] = [];
    let compBBranches: any[] = [];
    let compBDists: any[] = [];
    let compBCusts: any[] = [];

    for (const c of allCompanies) {
      const snap = await withTenantTx({ companyId: c.id }, async (tx) => {
        const [br, di, cu, inv, sinv, dinv] = await Promise.all([
          tx.select().from(branches).where(eq(branches.companyId, c.id)),
          tx.select().from(distributors).where(eq(distributors.companyId, c.id)),
          tx.select().from(customers).where(eq(customers.companyId, c.id)),
          tx.select().from(salesInvoices).where(eq(salesInvoices.companyId, c.id)),
          tx.select().from(secondaryInvoices).where(eq(secondaryInvoices.companyId, c.id)),
          tx.select().from(distributorInventoryBalances).where(eq(distributorInventoryBalances.companyId, c.id)),
        ]);
        return { br, di, cu, inv, sinv, dinv };
      });
      if (snap.inv.length > 0 && snap.di.length > 0 && snap.cu.length > 0) {
        companyA = c;
        compABranches = snap.br;
        compADists = snap.di;
        compACusts = snap.cu;
        compAInvoices = snap.inv;
        compASecInvoices = snap.sinv;
        compADistInv = snap.dinv;
        break;
      }
    }
    const otherComp = allCompanies.find((c) => c.id !== companyA.id)!;
    companyB = otherComp;
    const snapB = await withTenantTx({ companyId: companyB.id }, async (tx) => {
      const [br, di, cu] = await Promise.all([
        tx.select().from(branches).where(eq(branches.companyId, companyB.id)),
        tx.select().from(distributors).where(eq(distributors.companyId, companyB.id)),
        tx.select().from(customers).where(eq(customers.companyId, companyB.id)),
      ]);
      return { br, di, cu };
    });
    compBBranches = snapB.br;
    compBDists = snapB.di;
    compBCusts = snapB.cu;

    assert(compABranches.length >= 1, 'Company A needs at least 1 branch');
    assert(compADists.length >= 1, 'Company A needs at least 1 distributor');
    assert(compACusts.length >= 1, 'Company A needs at least 1 customer');

    // Pick a distributor in Company A that actually has a primary invoice + distributor stock if possible
    const distWithInv =
      compADists.find((d) => compAInvoices.some((i) => i.distributorId === d.id)) || compADists[0];
    const distInvoice = compAInvoices.find((i) => i.distributorId === distWithInv.id) || compAInvoices[0];
    const distBranchId = distWithInv.branchId || compABranches[0].id;
    const altBranchA = compABranches.find((b) => b.id !== distBranchId) || null;
    const custInDist =
      compACusts.find((c) => c.distributorId === distWithInv.id) || compACusts[0];
    const altDistA = compADists.find((d) => d.id !== distWithInv.id) || null;

    const [saMeta, gaMeta, caMeta, distMeta, smMeta, custMeta] = await Promise.all([
      loadRolePermissions('SUPER_ADMIN'),
      loadRolePermissions('GROUP_ADMIN'),
      loadRolePermissions('COMPANY_ADMIN'),
      loadRolePermissions('DISTRIBUTOR'),
      loadRolePermissions('SALESMAN'),
      loadRolePermissions('CUSTOMER'),
    ]);
    customerRoleId = custMeta.role.id;
    originalCustomerPermIds = [...custMeta.permIds];

    // Load live Super Admin email so we can test COMPANY_ADMIN cannot overwrite SUPER_ADMIN
    const [liveSuperAdmin] = await db.select().from(users).where(eq(users.isSuperAdmin, true)).limit(1);
    assert(liveSuperAdmin, 'Live SUPER_ADMIN user must exist');

    // Helper to create isolated test users
    const createTestUser = async (
      suffix: string,
      opts: {
        uid?: string;
        isActive?: boolean;
        isSuperAdmin?: boolean;
        roleId?: string;
        companyId?: string;
        branchId?: string | null;
        distributorId?: string | null;
        customerId?: string | null;
        lastLoginAt?: Date | null;
      }
    ) => {
      const email = `${tag}_${suffix}@test.pk`;
      const [u] = await db
        .insert(users)
        .values({
          uid: opts.uid || `fb-${tag}-${suffix}`,
          email,
          fullName: `Phase13 ${suffix}`,
          isActive: opts.isActive ?? true,
          isSuperAdmin: opts.isSuperAdmin ?? false,
          lastLoginAt: opts.lastLoginAt ?? null,
        })
        .returning();
      createdUserIds.push(u.id);
      if (opts.roleId && opts.companyId) {
        await db.insert(userRoles).values({
          userId: u.id,
          roleId: opts.roleId,
          companyId: opts.companyId,
          branchId: opts.branchId ?? null,
          distributorId: opts.distributorId ?? null,
          customerId: opts.customerId ?? null,
          isDefault: true,
        });
      }
      return u;
    };

    const uCompAdminA = await createTestUser('ca_a', {
      roleId: caMeta.role.id,
      companyId: companyA.id,
      branchId: null,
    });
    const uGroupAdminA = await createTestUser('ga_a', {
      roleId: gaMeta.role.id,
      companyId: companyA.id,
      branchId: null,
    });
    const uCompAdminB = await createTestUser('ca_b', {
      roleId: caMeta.role.id,
      companyId: companyB.id,
      branchId: compBBranches[0]?.id ?? null,
    });
    const uDistLinked = await createTestUser('dist_linked', {
      roleId: distMeta.role.id,
      companyId: companyA.id,
      branchId: distBranchId,
      distributorId: distWithInv.id,
    });
    const uDistUnlinked = await createTestUser('dist_unlinked', {
      roleId: distMeta.role.id,
      companyId: companyA.id,
      branchId: distBranchId,
      distributorId: null,
    });
    const uCustLinked = await createTestUser('cust_linked', {
      roleId: custMeta.role.id,
      companyId: companyA.id,
      branchId: custInDist.branchId || distBranchId,
      customerId: custInDist.id,
    });
    const uCustUnlinked = await createTestUser('cust_unlinked', {
      roleId: custMeta.role.id,
      companyId: companyA.id,
      branchId: distBranchId,
      customerId: null,
    });
    const uSmLinked = await createTestUser('sm_linked', {
      roleId: smMeta.role.id,
      companyId: companyA.id,
      branchId: distBranchId,
      distributorId: distWithInv.id,
    });
    const uSmUnlinked = await createTestUser('sm_unlinked', {
      roleId: smMeta.role.id,
      companyId: companyA.id,
      branchId: distBranchId,
    });
    const uSmAltBranch = altBranchA
      ? await createTestUser('sm_altbr', {
          roleId: smMeta.role.id,
          companyId: companyA.id,
          branchId: altBranchA.id,
        })
      : null;
    const uSmAltDist = altDistA
      ? await createTestUser('sm_altdist', {
          roleId: smMeta.role.id,
          companyId: companyA.id,
          branchId: distBranchId,
          distributorId: altDistA.id,
        })
      : null;

    // Create isolated test employee + salesman records (never mutating live SM-LHE-01 / SM-KHI-01!)
    const { emp1, emp2, sm1 } = await withTenantTx({ companyId: companyA.id }, async (tx) => {
      const rand4 = String(Math.floor(1000 + Math.random() * 8999));
      const [e1] = await tx
        .insert(employees)
        .values({
          companyId: companyA.id,
          branchId: distBranchId,
          userId: uSmLinked.id,
          empCode: `EMP-${tag.slice(-6)}-1`,
          fullName: `Test Salesman 1 ${tag}`,
          cnic: `35202-111${rand4}-1`,
          phone: `0300111${rand4}`,
          department: 'Sales',
          designation: 'Salesman',
          joiningDate: '2026-01-01',
          status: 'ACTIVE',
        })
        .returning();
      createdEmployeeIdsByCompany.push({ companyId: companyA.id, id: e1.id });

      const [e2] = await tx
        .insert(employees)
        .values({
          companyId: companyA.id,
          branchId: distBranchId,
          userId: null,
          empCode: `EMP-${tag.slice(-6)}-2`,
          fullName: `Test Salesman 2 ${tag}`,
          cnic: `35202-222${rand4}-3`,
          phone: `0300222${rand4}`,
          department: 'Sales',
          designation: 'Salesman',
          joiningDate: '2026-01-01',
          status: 'ACTIVE',
        })
        .returning();
      createdEmployeeIdsByCompany.push({ companyId: companyA.id, id: e2.id });

      const [s1] = await tx
        .insert(salesmen)
        .values({
          companyId: companyA.id,
          branchId: distBranchId,
          distributorId: distWithInv.id,
          employeeId: e1.id,
          salesmanCode: `SM-${tag.slice(-6)}-1`,
          status: 'ACTIVE',
        })
        .returning();
      createdSalesmanIdsByCompany.push({ companyId: companyA.id, id: s1.id });

      const [s2] = await tx
        .insert(salesmen)
        .values({
          companyId: companyA.id,
          branchId: distBranchId,
          distributorId: distWithInv.id,
          employeeId: e2.id,
          salesmanCode: `SM-${tag.slice(-6)}-2`,
          status: 'ACTIVE',
        })
        .returning();
      createdSalesmanIdsByCompany.push({ companyId: companyA.id, id: s2.id });

      return { emp1: e1, emp2: e2, sm1: s1 };
    });

    // Seed isolated notifications for F-03
    const notifIdsA: string[] = [];
    const { nDistPrivate, nSmPrivate, nAdminPrivate, nBroadcast } = await withTenantTx(
      { companyId: companyA.id },
      async (tx) => {
        const [dPriv] = await tx
          .insert(notifications)
          .values({
            companyId: companyA.id,
            userId: uDistLinked.id,
            category: 'PAYMENT',
            severity: 'INFO',
            title: `${tag} Dist Private`,
            message: 'Private payment alert for Dist A',
            isRead: false,
          })
          .returning();
        const [sPriv] = await tx
          .insert(notifications)
          .values({
            companyId: companyA.id,
            userId: uSmLinked.id,
            category: 'PAYMENT',
            severity: 'WARNING',
            title: `${tag} Salesman Private`,
            message: 'Private alert for Salesman B',
            isRead: false,
          })
          .returning();
        const [aPriv] = await tx
          .insert(notifications)
          .values({
            companyId: companyA.id,
            userId: uCompAdminA.id,
            category: 'APPROVAL',
            severity: 'INFO',
            title: `${tag} Admin Private`,
            message: 'Private approval alert for Company Admin',
            isRead: false,
          })
          .returning();
        const [bcast] = await tx
          .insert(notifications)
          .values({
            companyId: companyA.id,
            userId: null,
            category: 'PAYMENT',
            severity: 'CRITICAL',
            title: `${tag} Other Party Broadcast`,
            message: 'Internal company-wide payment broadcast',
            entityId: altDistA?.id ?? null,
            isRead: false,
          })
          .returning();
        notifIdsA.push(dPriv.id, sPriv.id, aPriv.id, bcast.id);
        return { nDistPrivate: dPriv, nSmPrivate: sPriv, nAdminPrivate: aPriv, nBroadcast: bcast };
      }
    );
    createdNotifIdsByCompany.push({ companyId: companyA.id, ids: notifIdsA });

    const nCompB = await withTenantTx({ companyId: companyB.id }, async (tx) => {
      const [row] = await tx
        .insert(notifications)
        .values({
          companyId: companyB.id,
          userId: null,
          category: 'APPROVAL',
          severity: 'INFO',
          title: `${tag} Company B Broadcast`,
          message: 'Cross-company secret notification',
          isRead: false,
        })
        .returning();
      return row;
    });
    createdNotifIdsByCompany.push({ companyId: companyB.id, ids: [nCompB.id] });

    // Build tenant actor map
    const actors: Record<string, TenantContext> = {
      superAdmin: {
        userId: liveSuperAdmin.id,
        uid: liveSuperAdmin.uid,
        email: liveSuperAdmin.email,
        fullName: liveSuperAdmin.fullName,
        isSuperAdmin: true,
        roleCode: 'SUPER_ADMIN',
        roleName: 'Super Admin',
        hierarchyLevel: saMeta.role.hierarchyLevel,
        companyId: companyA.id,
        companyName: companyA.name,
        branchId: null,
        distributorId: null,
        customerId: null,
        permissions: saMeta.permSet,
      },
      groupAdminA: {
        userId: uGroupAdminA.id,
        uid: uGroupAdminA.uid,
        email: uGroupAdminA.email,
        fullName: uGroupAdminA.fullName,
        isSuperAdmin: false,
        roleCode: 'GROUP_ADMIN',
        roleName: 'Group Admin',
        hierarchyLevel: gaMeta.role.hierarchyLevel,
        companyId: companyA.id,
        companyName: companyA.name,
        branchId: null,
        distributorId: null,
        customerId: null,
        permissions: gaMeta.permSet,
      },
      compAdminA: {
        userId: uCompAdminA.id,
        uid: uCompAdminA.uid,
        email: uCompAdminA.email,
        fullName: uCompAdminA.fullName,
        isSuperAdmin: false,
        roleCode: 'COMPANY_ADMIN',
        roleName: 'Company Admin',
        hierarchyLevel: caMeta.role.hierarchyLevel,
        companyId: companyA.id,
        companyName: companyA.name,
        branchId: null,
        distributorId: null,
        customerId: null,
        permissions: caMeta.permSet,
      },
      distLinked: {
        userId: uDistLinked.id,
        uid: uDistLinked.uid,
        email: uDistLinked.email,
        fullName: uDistLinked.fullName,
        isSuperAdmin: false,
        roleCode: 'DISTRIBUTOR',
        roleName: 'Distributor',
        hierarchyLevel: distMeta.role.hierarchyLevel,
        companyId: companyA.id,
        companyName: companyA.name,
        branchId: distBranchId,
        distributorId: distWithInv.id,
        customerId: null,
        permissions: distMeta.permSet,
      },
      distUnlinked: {
        userId: uDistUnlinked.id,
        uid: uDistUnlinked.uid,
        email: uDistUnlinked.email,
        fullName: uDistUnlinked.fullName,
        isSuperAdmin: false,
        roleCode: 'DISTRIBUTOR',
        roleName: 'Distributor',
        hierarchyLevel: distMeta.role.hierarchyLevel,
        companyId: companyA.id,
        companyName: companyA.name,
        branchId: distBranchId,
        distributorId: null,
        customerId: null,
        permissions: distMeta.permSet,
      },
      custLinked: {
        userId: uCustLinked.id,
        uid: uCustLinked.uid,
        email: uCustLinked.email,
        fullName: uCustLinked.fullName,
        isSuperAdmin: false,
        roleCode: 'CUSTOMER',
        roleName: 'Customer',
        hierarchyLevel: custMeta.role.hierarchyLevel,
        companyId: companyA.id,
        companyName: companyA.name,
        branchId: custInDist.branchId || distBranchId,
        distributorId: null,
        customerId: custInDist.id,
        permissions: custMeta.permSet,
      },
      custUnlinked: {
        userId: uCustUnlinked.id,
        uid: uCustUnlinked.uid,
        email: uCustUnlinked.email,
        fullName: uCustUnlinked.fullName,
        isSuperAdmin: false,
        roleCode: 'CUSTOMER',
        roleName: 'Customer',
        hierarchyLevel: custMeta.role.hierarchyLevel,
        companyId: companyA.id,
        companyName: companyA.name,
        branchId: distBranchId,
        distributorId: null,
        customerId: null,
        permissions: custMeta.permSet,
      },
      smLinked: {
        userId: uSmLinked.id,
        uid: uSmLinked.uid,
        email: uSmLinked.email,
        fullName: uSmLinked.fullName,
        isSuperAdmin: false,
        roleCode: 'SALESMAN',
        roleName: 'Salesman',
        hierarchyLevel: smMeta.role.hierarchyLevel,
        companyId: companyA.id,
        companyName: companyA.name,
        branchId: distBranchId,
        distributorId: distWithInv.id,
        customerId: null,
        permissions: smMeta.permSet,
      },
      smUnlinked: {
        userId: uSmUnlinked.id,
        uid: uSmUnlinked.uid,
        email: uSmUnlinked.email,
        fullName: uSmUnlinked.fullName,
        isSuperAdmin: false,
        roleCode: 'SALESMAN',
        roleName: 'Salesman',
        hierarchyLevel: smMeta.role.hierarchyLevel,
        companyId: companyA.id,
        companyName: companyA.name,
        branchId: distBranchId,
        distributorId: null,
        customerId: null,
        permissions: smMeta.permSet,
      },
    };

    // Start local Express harness with exact real routers
    const app = express();
    app.use(express.json());
    app.use((req: AuthRequest, res, next) => {
      const key = String(req.headers['x-test-actor'] || '');
      if (!actors[key]) return res.status(401).json({ error: 'Unknown test actor' });
      req.tenant = actors[key];
      next();
    });
    app.use('/api/v1', orgRoutes);
    app.use('/api/v1', claimsRoutes);
    app.use('/api/v1', tradeRoutes);
    app.use('/api/v1', salesChannelsRoutes);
    app.use('/api/v1', distributorPortalRoutes);
    app.use('/api/v1', commissionsRoutes);
    app.use('/api/v1', biAnalyticsRoutes);

    // Ephemeral synthetic test route strictly for F-06 sendRouteError verification
    app.get('/api/v1/_p13_sql_error', (_req, res) => {
      const fakeDrizzleErr = new Error(
        'Failed query: select password_hash, secret_token from users where id = $1 params: 12345'
      );
      (fakeDrizzleErr as any).code = '42P01';
      sendRouteError(res, fakeDrizzleErr, 'Safe generic database error.');
    });
    app.get('/api/v1/_p13_type_error', (_req, res) => {
      sendRouteError(
        res,
        new TypeError("Cannot read properties of undefined (reading 'internalSecretKey')"),
        'Safe generic unexpected error.'
      );
    });
    app.get('/api/v1/_p13_http_error', (_req, res) => {
      sendRouteError(res, new HttpError(422, 'Credit limit exceeded.'), 'Safe generic error.');
    });

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server!.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // =========================================================================
    // F-01: Global Role Permission Modification
    // =========================================================================
    console.log('--- F-01: Global Role Permission Escalation ---');
    await runCheck('F01-01', 'COMPANY_ADMIN cannot modify global role permissions (403)', async () => {
      const r = await httpReq(baseUrl, 'PUT', `/api/v1/roles/${customerRoleId}/permissions`, 'compAdminA', {
        permissionIds: originalCustomerPermIds.slice(0, 2),
      });
      assert(r.status === 403, `Expected 403, got ${r.status}`);
      const after = await loadRolePermissions('CUSTOMER');
      assert(after.permIds.length === originalCustomerPermIds.length, 'CUSTOMER permission count must remain unchanged');
    });

    await runCheck('F01-02', 'GROUP_ADMIN cannot modify global role permissions (403)', async () => {
      const r = await httpReq(baseUrl, 'PUT', `/api/v1/roles/${customerRoleId}/permissions`, 'groupAdminA', {
        permissionIds: [],
      });
      assert(r.status === 403, `Expected 403, got ${r.status}`);
    });

    await runCheck('F01-03', 'SUPER_ADMIN role permissions cannot be altered even by SUPER_ADMIN (403)', async () => {
      const r = await httpReq(baseUrl, 'PUT', `/api/v1/roles/${saMeta.role.id}/permissions`, 'superAdmin', {
        permissionIds: saMeta.permIds.slice(0, 10),
      });
      assert(r.status === 403, `Expected 403, got ${r.status}`);
    });

    await runCheck('F01-04', 'Invalid role UUID returns 400 and unknown permission UUID returns 400', async () => {
      const r1 = await httpReq(baseUrl, 'PUT', '/api/v1/roles/not-a-uuid/permissions', 'superAdmin', {
        permissionIds: [],
      });
      assert(r1.status === 400, `Expected 400 for invalid role UUID, got ${r1.status}`);
      const r2 = await httpReq(baseUrl, 'PUT', `/api/v1/roles/${customerRoleId}/permissions`, 'superAdmin', {
        permissionIds: ['00000000-0000-4000-8000-000000000099'],
      });
      assert(r2.status === 400, `Expected 400 for nonexistent permission ID, got ${r2.status}`);
      const after = await loadRolePermissions('CUSTOMER');
      assert(after.permIds.length === originalCustomerPermIds.length, 'DB must stay intact after invalid perm ID');
    });

    await runCheck('F01-05', 'SUPER_ADMIN can update non-SUPER_ADMIN role permissions and restore them', async () => {
      const subset = originalCustomerPermIds.slice(0, originalCustomerPermIds.length - 1);
      const r1 = await httpReq(baseUrl, 'PUT', `/api/v1/roles/${customerRoleId}/permissions`, 'superAdmin', {
        permissionIds: [...subset, subset[0]], // include duplicate to test dedup
      });
      assert(r1.status === 200, `Expected 200, got ${r1.status}: ${JSON.stringify(r1.body)}`);
      assert(r1.body.permissionCount === subset.length, `Expected deduped count ${subset.length}, got ${r1.body.permissionCount}`);

      const r2 = await httpReq(baseUrl, 'PUT', `/api/v1/roles/${customerRoleId}/permissions`, 'superAdmin', {
        permissionIds: originalCustomerPermIds,
      });
      assert(r2.status === 200 && r2.body.permissionCount === originalCustomerPermIds.length, 'Restore failed');
    });

    // =========================================================================
    // F-02: GET /api/v1/claims/overview & lookup-invoices Sanitization
    // =========================================================================
    console.log('\n--- F-02: Claims Overview Sensitive Cost & Warehouse Isolation ---');
    await runCheck('F02-01', 'DISTRIBUTOR claims/overview strips purchasePrice, minSellingPrice, warehouses, batches, accounts', async () => {
      const r = await httpReq(baseUrl, 'GET', '/api/v1/claims/overview', 'distLinked');
      assert(r.status === 200, `Expected 200, got ${r.status}`);
      assert(Array.isArray(r.body.warehouses) && r.body.warehouses.length === 0, 'DISTRIBUTOR must not see company warehouses');
      assert(Array.isArray(r.body.batches) && r.body.batches.length === 0, 'DISTRIBUTOR must not see company stock batches/unitCost');
      assert(Array.isArray(r.body.accounts) && r.body.accounts.length === 0, 'DISTRIBUTOR must not see internal COA accounts');
      assert(r.body.products.length > 0, 'Active products should be returned');
      for (const p of r.body.products) {
        assert(!('purchasePrice' in p), 'purchasePrice leaked to DISTRIBUTOR');
        assert(!('minSellingPrice' in p), 'minSellingPrice leaked to DISTRIBUTOR');
      }
    });

    await runCheck('F02-02', 'CUSTOMER claims/overview strips all cost & wholesale/distributor pricing tiers', async () => {
      const r = await httpReq(baseUrl, 'GET', '/api/v1/claims/overview', 'custLinked');
      assert(r.status === 200, `Expected 200, got ${r.status}`);
      assert(r.body.warehouses.length === 0, 'CUSTOMER warehouses must be []');
      assert(r.body.batches.length === 0, 'CUSTOMER batches must be []');
      assert(r.body.accounts.length === 0, 'CUSTOMER accounts must be []');
      for (const p of r.body.products) {
        assert(!('purchasePrice' in p), 'purchasePrice leaked to CUSTOMER');
        assert(!('minSellingPrice' in p), 'minSellingPrice leaked to CUSTOMER');
        assert(!('distributorPrice' in p), 'distributorPrice leaked to CUSTOMER');
        assert(!('wholesalePrice' in p), 'wholesalePrice leaked to CUSTOMER');
        assert(!('tradePrice' in p), 'tradePrice leaked to CUSTOMER');
      }
    });

    await runCheck('F02-03', 'SALESMAN claims/overview strips purchasePrice, minSellingPrice, distributorPrice, warehouses, batches', async () => {
      const r = await httpReq(baseUrl, 'GET', '/api/v1/claims/overview', 'smLinked');
      assert(r.status === 200, `Expected 200, got ${r.status}`);
      assert(r.body.warehouses.length === 0, 'SALESMAN warehouses must be []');
      assert(r.body.batches.length === 0, 'SALESMAN batches must be []');
      for (const p of r.body.products) {
        assert(!('purchasePrice' in p), 'purchasePrice leaked to SALESMAN');
        assert(!('minSellingPrice' in p), 'minSellingPrice leaked to SALESMAN');
        assert(!('distributorPrice' in p), 'distributorPrice leaked to SALESMAN');
      }
    });

    await runCheck('F02-04', 'COMPANY_ADMIN retains full claims/overview cost, warehouse, batch, and account fields', async () => {
      const r = await httpReq(baseUrl, 'GET', '/api/v1/claims/overview', 'compAdminA');
      assert(r.status === 200, `Expected 200, got ${r.status}`);
      assert(r.body.products.some((p: any) => 'purchasePrice' in p), 'COMPANY_ADMIN should retain purchasePrice');
      assert(r.body.warehouses.length > 0, 'COMPANY_ADMIN should retain company warehouses');
      assert(r.body.accounts.length > 0, 'COMPANY_ADMIN should retain COA accounts');
      if (r.body.batches.length > 0) {
        assert('unitCost' in r.body.batches[0], 'COMPANY_ADMIN should retain batch unitCost');
      }
    });

    await runCheck('F02-05', 'claims/lookup-invoices strips cogsTotal & items[].costPrice for DISTRIBUTOR', async () => {
      const r = await httpReq(baseUrl, 'GET', '/api/v1/claims/lookup-invoices?invoiceSource=PRIMARY_INVOICE', 'distLinked');
      assert(r.status === 200, `Expected 200, got ${r.status}`);
      for (const inv of r.body) {
        assert(!('cogsTotal' in inv), 'cogsTotal leaked in claims/lookup-invoices');
        for (const it of inv.items || []) {
          assert(!('costPrice' in it), 'items[].costPrice leaked in claims/lookup-invoices');
        }
      }
    });

    // =========================================================================
    // F-03: Notifications Leakage & IDOR
    // =========================================================================
    console.log('\n--- F-03: Notification Isolation & IDOR ---');
    await runCheck('F03-01', 'Unlinked DISTRIBUTOR, SALESMAN, and CUSTOMER receive 403 on GET & PATCH /notifications', async () => {
      for (const actor of ['distUnlinked', 'smUnlinked', 'custUnlinked']) {
        const g = await httpReq(baseUrl, 'GET', '/api/v1/notifications', actor);
        assert(g.status === 403, `${actor} GET /notifications expected 403, got ${g.status}`);
        const p = await httpReq(baseUrl, 'PATCH', `/api/v1/notifications/${nBroadcast.id}/read`, actor);
        assert(p.status === 403, `${actor} PATCH /notifications expected 403, got ${p.status}`);
      }
    });

    await runCheck('F03-02', 'DISTRIBUTOR sees ONLY own private notifications (no broadcasts, no other users, no cross-company)', async () => {
      const r = await httpReq(baseUrl, 'GET', '/api/v1/notifications', 'distLinked');
      assert(r.status === 200, `Expected 200, got ${r.status}`);
      const ids = new Set(r.body.map((x: any) => x.id));
      assert(ids.has(nDistPrivate.id), 'DISTRIBUTOR should see own private notification');
      assert(!ids.has(nSmPrivate.id), 'DISTRIBUTOR saw SALESMAN private notification');
      assert(!ids.has(nAdminPrivate.id), 'DISTRIBUTOR saw ADMIN private notification');
      assert(!ids.has(nBroadcast.id), 'DISTRIBUTOR saw company-wide broadcast notification');
      assert(!ids.has(nCompB.id), 'DISTRIBUTOR saw Company B notification');
      assert(r.body.every((x: any) => x.userId === uDistLinked.id), 'Every row must belong to distLinked');
    });

    await runCheck('F03-03', 'DISTRIBUTOR cannot mark another user, broadcast, or cross-company notification read; can mark own', async () => {
      const rOther = await httpReq(baseUrl, 'PATCH', `/api/v1/notifications/${nSmPrivate.id}/read`, 'distLinked');
      assert(rOther.status === 403, `Expected 403 on other user's notif, got ${rOther.status}`);
      const rBcast = await httpReq(baseUrl, 'PATCH', `/api/v1/notifications/${nBroadcast.id}/read`, 'distLinked');
      assert(rBcast.status === 403, `Expected 403 on broadcast notif, got ${rBcast.status}`);
      const rCross = await httpReq(baseUrl, 'PATCH', `/api/v1/notifications/${nCompB.id}/read`, 'distLinked');
      assert(rCross.status === 403 || rCross.status === 404, `Expected 403/404 on Company B notif, got ${rCross.status}`);
      const rBad = await httpReq(baseUrl, 'PATCH', '/api/v1/notifications/bad-uuid/read', 'distLinked');
      assert(rBad.status === 400, `Expected 400 on invalid UUID, got ${rBad.status}`);
      const rOwn = await httpReq(baseUrl, 'PATCH', `/api/v1/notifications/${nDistPrivate.id}/read`, 'distLinked');
      assert(rOwn.status === 200, `Expected 200 on own notif, got ${rOwn.status}`);

      // Verify DB state directly
      await withTenantTx({ companyId: companyA.id }, async (tx) => {
        const [smRow] = await tx.select().from(notifications).where(eq(notifications.id, nSmPrivate.id));
        const [bcRow] = await tx.select().from(notifications).where(eq(notifications.id, nBroadcast.id));
        const [owRow] = await tx.select().from(notifications).where(eq(notifications.id, nDistPrivate.id));
        assert(smRow.isRead === false, 'Salesman notif must stay unread');
        assert(bcRow.isRead === false, 'Broadcast notif must stay unread');
        assert(owRow.isRead === true, 'Own notif should now be read');
      });
    });

    await runCheck('F03-04', 'COMPANY_ADMIN sees own + company broadcasts (never other users private) and cannot PATCH user private notif', async () => {
      const r = await httpReq(baseUrl, 'GET', '/api/v1/notifications', 'compAdminA');
      assert(r.status === 200, `Expected 200, got ${r.status}`);
      const ids = new Set(r.body.map((x: any) => x.id));
      assert(ids.has(nAdminPrivate.id), 'Admin should see own private notif');
      assert(ids.has(nBroadcast.id), 'Admin should see company broadcast notif');
      assert(!ids.has(nDistPrivate.id), 'Admin must NOT see distributor private notif');
      assert(!ids.has(nSmPrivate.id), 'Admin must NOT see salesman private notif');

      const rOther = await httpReq(baseUrl, 'PATCH', `/api/v1/notifications/${nSmPrivate.id}/read`, 'compAdminA');
      assert(rOther.status === 403, `Admin PATCH on other user private notif expected 403, got ${rOther.status}`);
      const rBcast = await httpReq(baseUrl, 'PATCH', `/api/v1/notifications/${nBroadcast.id}/read`, 'compAdminA');
      assert(rBcast.status === 200, `Admin PATCH on broadcast expected 200, got ${rBcast.status}`);
    });

    await runCheck('F03-05', 'Distributor portal overview does not leak another party PAYMENT broadcast or salesman private alert', async () => {
      // Reset broadcast back to unread for this check
      await withTenantTx({ companyId: companyA.id }, async (tx) => {
        await tx.update(notifications).set({ isRead: false }).where(eq(notifications.id, nBroadcast.id));
      });
      const r = await httpReq(baseUrl, 'GET', '/api/v1/portal/distributor/overview', 'distLinked');
      assert(r.status === 200, `Expected 200, got ${r.status}`);
      const titles = (r.body.outstandingAlerts || []).map((a: any) => a.title);
      assert(!titles.includes(nBroadcast.title), 'Distributor portal leaked other-party PAYMENT broadcast');
      assert(!titles.includes(nSmPrivate.title), 'Distributor portal leaked salesman private PAYMENT alert');
    });

    // =========================================================================
    // F-04: Invoice cogsTotal & Distributor Inventory weightedAvgCost Leakage
    // =========================================================================
    console.log('\n--- F-04: Invoice cogsTotal & Distributor Inventory Cost Sanitization ---');
    await runCheck('F04-01', 'GET /api/v1/sales hides cogsTotal from DISTRIBUTOR, SALESMAN, CUSTOMER; retains for COMPANY_ADMIN', async () => {
      for (const actor of ['distLinked', 'smLinked', 'custLinked']) {
        const r = await httpReq(baseUrl, 'GET', '/api/v1/sales', actor);
        assert(r.status === 200, `${actor} /sales expected 200, got ${r.status}`);
        for (const inv of r.body.invoices || []) {
          assert(!('cogsTotal' in inv), `cogsTotal leaked in /sales for ${actor}`);
        }
      }
      const adminR = await httpReq(baseUrl, 'GET', '/api/v1/sales', 'compAdminA');
      assert(adminR.status === 200, `admin /sales expected 200, got ${adminR.status}`);
      if (adminR.body.invoices.length > 0) {
        assert('cogsTotal' in adminR.body.invoices[0], 'COMPANY_ADMIN should retain cogsTotal on /sales');
      }
    });

    await runCheck('F04-02', 'GET /api/v1/sales-orders/:id hides invoice.cogsTotal from DISTRIBUTOR; retains for COMPANY_ADMIN', async () => {
      if (distInvoice?.salesOrderId) {
        const rDist = await httpReq(baseUrl, 'GET', `/api/v1/sales-orders/${distInvoice.salesOrderId}`, 'distLinked');
        assert(rDist.status === 200, `Expected 200, got ${rDist.status}`);
        if (rDist.body.invoice) {
          assert(!('cogsTotal' in rDist.body.invoice), 'invoice.cogsTotal leaked in /sales-orders/:id');
        }
        const rAdmin = await httpReq(baseUrl, 'GET', `/api/v1/sales-orders/${distInvoice.salesOrderId}`, 'compAdminA');
        assert(rAdmin.status === 200 && rAdmin.body.invoice && 'cogsTotal' in rAdmin.body.invoice, 'Admin must retain cogsTotal');
      }
    });

    await runCheck('F04-03', 'GET /api/v1/channels/primary/overview hides cogsTotal from DISTRIBUTOR; retains for COMPANY_ADMIN', async () => {
      const rDist = await httpReq(baseUrl, 'GET', '/api/v1/channels/primary/overview', 'distLinked');
      assert(rDist.status === 200, `Expected 200, got ${rDist.status}`);
      for (const inv of [...(rDist.body.invoices || []), ...(rDist.body.pendingReceipts || [])]) {
        assert(!('cogsTotal' in inv), 'cogsTotal leaked in /channels/primary/overview');
      }
      for (const s of rDist.body.distributorInventory || []) {
        assert(!('weightedAvgCost' in s), 'weightedAvgCost leaked in /channels/primary/overview');
      }
      const rAdmin = await httpReq(baseUrl, 'GET', '/api/v1/channels/primary/overview', 'compAdminA');
      assert(rAdmin.status === 200, `Expected 200, got ${rAdmin.status}`);
      if (rAdmin.body.invoices.length > 0) {
        assert('cogsTotal' in rAdmin.body.invoices[0], 'Admin should retain cogsTotal on primary overview');
      }
    });

    await runCheck('F04-04', 'GET /api/v1/channels/secondary/overview hides cogsTotal & weightedAvgCost from DISTRIBUTOR & SALESMAN', async () => {
      for (const actor of ['distLinked', 'smLinked']) {
        const r = await httpReq(baseUrl, 'GET', '/api/v1/channels/secondary/overview', actor);
        assert(r.status === 200, `${actor} secondary overview expected 200, got ${r.status}`);
        for (const inv of r.body.invoices || []) {
          assert(!('cogsTotal' in inv), `cogsTotal leaked in secondary overview for ${actor}`);
        }
        for (const s of r.body.distributorStock || []) {
          assert(!('weightedAvgCost' in s), `weightedAvgCost leaked in secondary overview for ${actor}`);
        }
      }
      const rAdmin = await httpReq(baseUrl, 'GET', '/api/v1/channels/secondary/overview', 'compAdminA');
      assert(rAdmin.status === 200, `Expected 200, got ${rAdmin.status}`);
      if (compASecInvoices.length > 0 && rAdmin.body.invoices.length > 0) {
        assert('cogsTotal' in rAdmin.body.invoices[0], 'Admin should retain cogsTotal on secondary overview');
      }
    });

    await runCheck('F04-05', 'GET /api/v1/portal/distributor/overview & invoice download hide cogsTotal & weightedAvgCost', async () => {
      const r = await httpReq(baseUrl, 'GET', '/api/v1/portal/distributor/overview', 'distLinked');
      assert(r.status === 200, `Expected 200, got ${r.status}`);
      assert((r.body.invoices || []).length > 0, 'Expected at least 1 distributor invoice in overview');
      for (const inv of [...(r.body.invoices || []), ...(r.body.pendingPrimaryReceipts || [])]) {
        assert(!('cogsTotal' in inv), 'cogsTotal leaked in portal distributor overview');
      }
      for (const s of r.body.distributorInventory || []) {
        assert(!('weightedAvgCost' in s), 'weightedAvgCost leaked in portal distributor overview');
        assert(!('stockValue' in s), 'stockValue (derived from WAC) leaked in portal distributor overview');
      }
      if (distInvoice && distInvoice.distributorId === distWithInv.id) {
        const rDl = await httpReq(baseUrl, 'GET', `/api/v1/portal/distributor/invoices/${distInvoice.id}`, 'distLinked');
        assert(rDl.status === 200, `Invoice download expected 200, got ${rDl.status}`);
        assert(!('cogsTotal' in rDl.body.invoice), 'cogsTotal leaked in distributor invoice download');
      }
      const rAdmin = await httpReq(
        baseUrl,
        'GET',
        `/api/v1/portal/distributor/overview?distributorId=${distWithInv.id}`,
        'compAdminA'
      );
      assert(rAdmin.status === 200, `Admin portal overview expected 200, got ${rAdmin.status}`);
      if (rAdmin.body.invoices.length > 0) {
        assert('cogsTotal' in rAdmin.body.invoices[0], 'Admin should retain cogsTotal in portal overview');
      }
      if (compADistInv.some((x) => x.distributorId === distWithInv.id) && rAdmin.body.distributorInventory.length > 0) {
        assert('weightedAvgCost' in rAdmin.body.distributorInventory[0], 'Admin should retain weightedAvgCost');
      }
    });

    // =========================================================================
    // F-05: Distributor, Customer & Salesman Account Linking
    // =========================================================================
    console.log('\n--- F-05: Distributor, Customer & Salesman Account Linking ---');
    await runCheck('F05-01', 'assign-role rejects DISTRIBUTOR without distributorId and CUSTOMER without customerId (400)', async () => {
      const r1 = await httpReq(baseUrl, 'POST', '/api/v1/users/assign-role', 'compAdminA', {
        email: `${tag}_nodist@test.pk`,
        fullName: 'No Dist',
        roleId: distMeta.role.id,
      });
      assert(r1.status === 400, `Expected 400 for DISTRIBUTOR missing distributorId, got ${r1.status}`);
      const r2 = await httpReq(baseUrl, 'POST', '/api/v1/users/assign-role', 'compAdminA', {
        email: `${tag}_nocust@test.pk`,
        fullName: 'No Cust',
        roleId: custMeta.role.id,
      });
      assert(r2.status === 400, `Expected 400 for CUSTOMER missing customerId, got ${r2.status}`);
    });

    await runCheck('F05-02', 'assign-role rejects cross-company distributorId / customerId and mismatched branchId', async () => {
      if (compBDists[0]) {
        const r = await httpReq(baseUrl, 'POST', '/api/v1/users/assign-role', 'compAdminA', {
          email: `${tag}_xdist@test.pk`,
          fullName: 'Cross Dist',
          roleId: distMeta.role.id,
          distributorId: compBDists[0].id,
        });
        assert(r.status === 403 || r.status === 404, `Expected 403/404 for cross-company dist, got ${r.status}`);
      }
      if (compBCusts[0]) {
        const r = await httpReq(baseUrl, 'POST', '/api/v1/users/assign-role', 'compAdminA', {
          email: `${tag}_xcust@test.pk`,
          fullName: 'Cross Cust',
          roleId: custMeta.role.id,
          customerId: compBCusts[0].id,
        });
        assert(r.status === 403 || r.status === 404, `Expected 403/404 for cross-company cust, got ${r.status}`);
      }
      if (altBranchA) {
        const r = await httpReq(baseUrl, 'POST', '/api/v1/users/assign-role', 'compAdminA', {
          email: `${tag}_badbr@test.pk`,
          fullName: 'Bad Branch Dist',
          roleId: distMeta.role.id,
          branchId: altBranchA.id,
          distributorId: distWithInv.id,
        });
        assert(r.status === 400, `Expected 400 for branch mismatch, got ${r.status}`);
      }
    });

    await runCheck('F05-03', 'assign-role links valid DISTRIBUTOR & CUSTOMER and GET /users returns customerId scoped to active company', async () => {
      const rd = await httpReq(baseUrl, 'POST', '/api/v1/users/assign-role', 'compAdminA', {
        email: `${tag}_okdist@test.pk`,
        fullName: 'OK Dist',
        roleId: distMeta.role.id,
        distributorId: distWithInv.id,
      });
      assert(rd.status === 201, `Expected 201, got ${rd.status}: ${JSON.stringify(rd.body)}`);
      createdUserIds.push(rd.body.user.id);
      assert(rd.body.assignment.distributorId === distWithInv.id, 'distributorId must persist');
      assert(rd.body.assignment.branchId === distBranchId, 'branchId should default from distributor');

      const rc = await httpReq(baseUrl, 'POST', '/api/v1/users/assign-role', 'compAdminA', {
        email: `${tag}_okcust@test.pk`,
        fullName: 'OK Cust',
        roleId: custMeta.role.id,
        customerId: custInDist.id,
      });
      assert(rc.status === 201, `Expected 201, got ${rc.status}: ${JSON.stringify(rc.body)}`);
      createdUserIds.push(rc.body.user.id);
      assert(rc.body.assignment.customerId === custInDist.id, 'customerId must persist');

      const ru = await httpReq(baseUrl, 'GET', '/api/v1/users', 'compAdminA');
      assert(ru.status === 200, `Expected 200, got ${ru.status}`);
      const custRow = ru.body.find((u: any) => u.id === rc.body.user.id);
      assert(custRow && custRow.customerId === custInDist.id, 'GET /users must return customerId');
      assert(!ru.body.some((u: any) => u.id === uCompAdminB.id), 'GET /users leaked Company B user to COMPANY_ADMIN');

      const ro = await httpReq(baseUrl, 'GET', '/api/v1/users/linking-options', 'compAdminA');
      assert(ro.status === 200, `GET /users/linking-options expected 200, got ${ro.status}`);
      assert(Array.isArray(ro.body.distributors) && Array.isArray(ro.body.customers) && Array.isArray(ro.body.employees), 'linking-options shape invalid');
    });

    await runCheck('F05-04', 'COMPANY_ADMIN cannot overwrite SUPER_ADMIN account via assign-role (403)', async () => {
      const r = await httpReq(baseUrl, 'POST', '/api/v1/users/assign-role', 'compAdminA', {
        email: liveSuperAdmin.email,
        fullName: 'Hijacked Admin',
        roleId: custMeta.role.id,
        customerId: custInDist.id,
      });
      assert(r.status === 403, `Expected 403 when COMPANY_ADMIN targets SUPER_ADMIN, got ${r.status}`);
    });

    await runCheck('F05-05', 'PATCH /employees/:id/link-user links/unlinks salesman, rejects duplicates (409), cross-company (403), mismatches (400)', async () => {
      // Count salesmen before
      const countBefore = await withTenantTx({ companyId: companyA.id }, async (tx) => {
        const rows = await tx.select().from(salesmen).where(eq(salesmen.companyId, companyA.id));
        return rows.length;
      });

      // Duplicate: emp1 is already linked to uSmLinked -> cannot assign uSmUnlinked without unlink
      const rDupEmp = await httpReq(baseUrl, 'PATCH', `/api/v1/employees/${emp1.id}/link-user`, 'compAdminA', {
        userId: uSmUnlinked.id,
      });
      assert(rDupEmp.status === 409, `Expected 409 for already-linked employee, got ${rDupEmp.status}`);

      // Duplicate: uSmLinked is already linked to emp1 -> cannot assign to emp2
      const rDupUser = await httpReq(baseUrl, 'PATCH', `/api/v1/employees/${emp2.id}/link-user`, 'compAdminA', {
        userId: uSmLinked.id,
      });
      assert(rDupUser.status === 409, `Expected 409 for already-linked user, got ${rDupUser.status}`);

      // Cross-company user
      const rCross = await httpReq(baseUrl, 'PATCH', `/api/v1/employees/${emp2.id}/link-user`, 'compAdminA', {
        userId: uCompAdminB.id,
      });
      assert(rCross.status === 403, `Expected 403 for cross-company user link, got ${rCross.status}`);

      // Branch mismatch
      if (uSmAltBranch) {
        const rBr = await httpReq(baseUrl, 'PATCH', `/api/v1/employees/${emp2.id}/link-user`, 'compAdminA', {
          userId: uSmAltBranch.id,
        });
        assert(rBr.status === 400, `Expected 400 for branch mismatch, got ${rBr.status}`);
      }

      // Distributor mismatch
      if (uSmAltDist) {
        const rDi = await httpReq(baseUrl, 'PATCH', `/api/v1/employees/${emp2.id}/link-user`, 'compAdminA', {
          userId: uSmAltDist.id,
        });
        assert(rDi.status === 400, `Expected 400 for distributor mismatch, got ${rDi.status}`);
      }

      // Valid link emp2 -> uSmUnlinked
      const rLink = await httpReq(baseUrl, 'PATCH', `/api/v1/employees/${emp2.id}/link-user`, 'compAdminA', {
        userId: uSmUnlinked.id,
      });
      assert(rLink.status === 200, `Expected 200 for valid link, got ${rLink.status}: ${JSON.stringify(rLink.body)}`);
      await withTenantTx({ companyId: companyA.id }, async (tx) => {
        const resolved = await resolveAuthenticatedSalesman(tx, actors.smUnlinked);
        assert(resolved.employeeId === emp2.id, 'resolveAuthenticatedSalesman must resolve newly linked employee');
        const rows = await tx.select().from(salesmen).where(eq(salesmen.companyId, companyA.id));
        assert(rows.length === countBefore, 'Linking must NOT create duplicate salesman rows');
      });

      // Unlink emp2 -> null (restoring smUnlinked for F-07 checks)
      const rUnlink = await httpReq(baseUrl, 'PATCH', `/api/v1/employees/${emp2.id}/link-user`, 'compAdminA', {
        userId: null,
      });
      assert(rUnlink.status === 200 && rUnlink.body.employee.userId === null, 'Unlink failed');
    });

    // =========================================================================
    // F-06: Safe Error Handling (sendRouteError)
    // =========================================================================
    console.log('\n--- F-06: Safe Error Handling ---');
    await runCheck('F06-01', 'sendRouteError hides SQL/Drizzle & TypeError messages with HTTP 500, preserves HttpError', async () => {
      const rSql = await httpReq(baseUrl, 'GET', '/api/v1/_p13_sql_error', 'compAdminA');
      assert(rSql.status === 500, `Expected 500 for SQL error, got ${rSql.status}`);
      assert(rSql.body.error === 'Safe generic database error.', `Unexpected SQL error body: ${JSON.stringify(rSql.body)}`);
      assert(!JSON.stringify(rSql.body).includes('password_hash'), 'SQL internals leaked');
      assert(!JSON.stringify(rSql.body).includes('Failed query'), 'Drizzle Failed query leaked');

      const rType = await httpReq(baseUrl, 'GET', '/api/v1/_p13_type_error', 'compAdminA');
      assert(rType.status === 500, `Expected 500 for TypeError, got ${rType.status}`);
      assert(rType.body.error === 'Safe generic unexpected error.', 'Unexpected TypeError body');
      assert(!JSON.stringify(rType.body).includes('internalSecretKey'), 'Internal property name leaked');

      const rHttp = await httpReq(baseUrl, 'GET', '/api/v1/_p13_http_error', 'compAdminA');
      assert(rHttp.status === 422 && rHttp.body.error === 'Credit limit exceeded.', 'HttpError must be preserved');
    });

    // =========================================================================
    // F-07: Unlinked SALESMAN Fail-Closed 403
    // =========================================================================
    console.log('\n--- F-07: Unlinked SALESMAN Fail-Closed Consistency ---');
    await runCheck('F07-01', 'Unlinked SALESMAN receives HTTP 403 on warehouses, commissions, bi/overview, bi/forecasting', async () => {
      for (const path of [
        '/api/v1/warehouses',
        '/api/v1/commissions/overview',
        '/api/v1/commissions/ranking',
        '/api/v1/bi/overview',
        '/api/v1/bi/forecasting',
      ]) {
        const r = await httpReq(baseUrl, 'GET', path, 'smUnlinked');
        assert(r.status === 403, `Unlinked SALESMAN GET ${path} expected 403, got ${r.status}`);
      }
    });

    await runCheck('F07-02', 'Linked SALESMAN receives scoped HTTP 200 on warehouses, commissions, bi/overview, bi/forecasting', async () => {
      const rw = await httpReq(baseUrl, 'GET', '/api/v1/warehouses', 'smLinked');
      assert(rw.status === 200 && Array.isArray(rw.body), `Expected 200 on /warehouses, got ${rw.status}`);
      assert(rw.body.length === 0, 'Distributor-linked salesman must not receive company warehouses');

      const rc = await httpReq(baseUrl, 'GET', '/api/v1/commissions/overview', 'smLinked');
      assert(rc.status === 200, `Expected 200 on /commissions/overview, got ${rc.status}`);
      assert(rc.body.lookups.salesmen.length === 1 && rc.body.lookups.salesmen[0].id === sm1.id, 'commissions lookups.salesmen must be scoped to self');
      assert(rc.body.lookups.branches.every((b: any) => b.id === distBranchId), 'commissions lookups.branches must be scoped to own branch');
      assert(rc.body.lookups.cashBankAccounts.length === 0, 'commissions cashBankAccounts must be hidden from salesman');

      const rbo = await httpReq(baseUrl, 'GET', '/api/v1/bi/overview', 'smLinked');
      assert(rbo.status === 200, `Expected 200 on /bi/overview, got ${rbo.status}`);

      const rbf = await httpReq(baseUrl, 'GET', '/api/v1/bi/forecasting', 'smLinked');
      assert(rbf.status === 200, `Expected 200 on /bi/forecasting, got ${rbf.status}`);
    });

    // =========================================================================
    // Auth Hardening
    // =========================================================================
    console.log('\n--- AUTH: Reconciliation, Deactivated Account & Revocation Mapping ---');
    await runCheck('AUTH-01', 'Deactivated user fails with 403 WITHOUT updating lastLoginAt', async () => {
      const fixedDate = new Date('2025-01-15T10:00:00.000Z');
      const inactive = await createTestUser('inactive', {
        isActive: false,
        roleId: custMeta.role.id,
        companyId: companyA.id,
        customerId: custInDist.id,
        lastLoginAt: fixedDate,
      });
      let threw = false;
      try {
        await resolveTenantContext({
          uid: inactive.uid,
          email: inactive.email,
          email_verified: true,
          name: 'Inactive User',
        });
      } catch (err: any) {
        threw = err instanceof AuthResolutionError && err.status === 403;
      }
      assert(threw, 'Expected AuthResolutionError(403) for deactivated user');
      const [reloaded] = await db.select().from(users).where(eq(users.id, inactive.id));
      assert(
        reloaded.lastLoginAt?.toISOString() === fixedDate.toISOString(),
        `lastLoginAt must NOT mutate for inactive user (got ${reloaded.lastLoginAt?.toISOString()})`
      );
    });

    await runCheck('AUTH-02', 'Pre-assigned pending-* user reconciles UID on first verified sign-in', async () => {
      const pending = await createTestUser('pending_ok', {
        uid: `pending-${tag}-1`,
        roleId: distMeta.role.id,
        companyId: companyA.id,
        branchId: distBranchId,
        distributorId: distWithInv.id,
      });
      const realUid = `fb-real-${tag}-1`;
      const ctx = await resolveTenantContext({
        uid: realUid,
        email: pending.email,
        email_verified: true,
        name: 'Pending Reconciled',
      });
      assert(ctx.uid === realUid && ctx.distributorId === distWithInv.id, 'Pending user should reconcile cleanly');
    });

    await runCheck('AUTH-03', 'Active non-pending user UID CANNOT be overwritten by a different Firebase UID with same email (403)', async () => {
      const originalUid = `fb-owner-${tag}`;
      const existing = await createTestUser('active_owner', {
        uid: originalUid,
        roleId: custMeta.role.id,
        companyId: companyA.id,
        customerId: custInDist.id,
      });
      let threw403 = false;
      try {
        await resolveTenantContext({
          uid: `fb-attacker-${tag}`,
          email: existing.email,
          email_verified: true,
          name: 'Attacker',
        });
      } catch (err: any) {
        threw403 = err instanceof AuthResolutionError && err.status === 403;
      }
      assert(threw403, 'Expected AuthResolutionError(403) on active UID email collision');
      const [reloaded] = await db.select().from(users).where(eq(users.id, existing.id));
      assert(reloaded.uid === originalUid, 'Existing Firebase UID must NOT be overwritten');
    });

    await runCheck('AUTH-04', 'Unverified email is rejected (403) and revoked/expired/disabled token codes map safely to 401', async () => {
      let threw403 = false;
      try {
        await resolveTenantContext({
          uid: `fb-unv-${tag}`,
          email: `${tag}_unv@test.pk`,
          email_verified: false,
        });
      } catch (err: any) {
        threw403 = err instanceof AuthResolutionError && err.status === 403;
      }
      assert(threw403, 'Expected 403 for unverified email');

      for (const code of ['auth/id-token-revoked', 'auth/id-token-expired', 'auth/user-disabled', 'auth/internal-error']) {
        const mapped = mapFirebaseAuthError({ code, message: 'internal stack firebase-secret' });
        assert(mapped.status === 401, `Expected 401 for ${code}`);
        assert(!mapped.message.includes('firebase-secret'), 'Internal Firebase message leaked');
      }
    });

    // =========================================================================
    // CSV Formula Injection Protection
    // =========================================================================
    console.log('\n--- CSV: Formula Injection Protection ---');
    await runCheck('CSV-01', 'escapeCsvCell neutralizes dangerous formula prefixes including leading whitespace/control chars', async () => {
      const payloads = [
        '=1+1',
        "=CMD|' /C calc'!A0",
        '+1+1',
        '-1+1',
        '-SUM(A1:A2)',
        '@SUM(1,2)',
        '  =1+1',
        '\t=1+1',
        '\r=1+1',
        '\u0000+2+2',
      ];
      for (const p of payloads) {
        const out = escapeCsvCell(p);
        const unwrapped = out.startsWith('"') && out.endsWith('"') ? out.slice(1, -1).replace(/""/g, '"') : out;
        assert(unwrapped.startsWith("'"), `Payload ${JSON.stringify(p)} was NOT neutralized (got ${JSON.stringify(out)})`);
      }
    });

    await runCheck('CSV-02', 'escapeCsvCell preserves finite numbers, negative amounts, dates, commas, quotes, and Urdu text', async () => {
      assert(escapeCsvCell(1250.5) === '1250.5', 'Positive number altered');
      assert(escapeCsvCell(-37.0) === '-37', 'Negative number altered');
      assert(escapeCsvCell('-1250.50') === '-1250.50', 'Plain negative decimal string altered');
      assert(escapeCsvCell('2026-12-05') === '2026-12-05', 'ISO date altered');
      assert(escapeCsvCell('Rs. 15,200') === '"Rs. 15,200"', 'Comma quoting broken');
      assert(escapeCsvCell('Al-"Noor" Traders') === '"Al-""Noor"" Traders"', 'Quote escaping broken');
      assert(escapeCsvCell('لاہور ڈسٹری بیوشن') === 'لاہور ڈسٹری بیوشن', 'Urdu text altered');
      assert(escapeCsvCell(null) === '' && escapeCsvCell(undefined) === '', 'Null/undefined handling broken');
    });
  } finally {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }

    // Deterministic cleanup: restore CUSTOMER permissions if altered
    if (customerRoleId && originalCustomerPermIds.length > 0) {
      await db.transaction(async (tx) => {
        await tx.delete(rolePermissions).where(eq(rolePermissions.roleId, customerRoleId));
        await tx.insert(rolePermissions).values(
          originalCustomerPermIds.map((pid) => ({ roleId: customerRoleId, permissionId: pid }))
        );
      });
    }

    // Delete created notifications inside each company's RLS transaction
    for (const grp of createdNotifIdsByCompany) {
      if (grp.ids.length === 0) continue;
      await withTenantTx({ companyId: grp.companyId }, async (tx) => {
        await tx.delete(notifications).where(inArray(notifications.id, grp.ids));
      });
    }

    // Delete created salesmen & employees inside RLS transaction
    for (const s of createdSalesmanIdsByCompany) {
      await withTenantTx({ companyId: s.companyId }, async (tx) => {
        await tx.delete(salesmen).where(eq(salesmen.id, s.id));
      });
    }
    for (const e of createdEmployeeIdsByCompany) {
      await withTenantTx({ companyId: e.companyId }, async (tx) => {
        await tx.delete(employees).where(eq(employees.id, e.id));
      });
    }

    // Delete audit logs emitted by this test run
    const allComps = await db.select({ id: companies.id }).from(companies);
    for (const c of allComps) {
      await withTenantTx({ companyId: c.id }, async (tx) => {
        await tx
          .delete(auditLogs)
          .where(and(eq(auditLogs.companyId, c.id), sql`${auditLogs.createdAt} >= ${createdAuditLogCutoff}`));
      });
    }

    // Delete created user_roles & users (global non-RLS tables)
    if (createdUserIds.length > 0) {
      await db.delete(userRoles).where(inArray(userRoles.userId, createdUserIds));
      await db.delete(users).where(inArray(users.id, createdUserIds));
    }

    await appPool.end();
  }

  const passed = results.filter((r) => r.status === 'PASS').length;
  const failed = results.filter((r) => r.status === 'FAIL').length;
  console.log(`\n=== SUMMARY: ${passed}/${results.length} PASSED, ${failed} FAILED ===\n`);
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Fatal error in Phase 1.3 security suite:', err);
  process.exit(1);
});
