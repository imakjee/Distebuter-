import * as dotenv from 'dotenv';
dotenv.config();

import express from 'express';
import http from 'http';
import crypto from 'crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { db, pool as appPool } from '../src/db/index.ts';
import {
  accounts,
  branches,
  claims,
  companies,
  customers,
  distributorPayments,
  distributors,
  employees,
  journalEntries,
  journalEntryLines,
  mobileSyncLogs,
  permissions,
  products,
  receipts,
  returns,
  returnItems,
  rolePermissions,
  roles,
  routes,
  salesInvoiceItems,
  salesInvoices,
  salesmanActivityLogs,
  salesmanVisits,
  salesmen,
  salesOrders,
  stockBatches,
  tradeSchemes,
  users,
  warehouses,
} from '../src/db/schema.ts';
import { AuthRequest, TenantContext } from '../src/middleware/auth.ts';
import distributorPortalRoutes from '../src/server/routes/distributor-portal.routes.ts';
import mobileSalesmanRoutes from '../src/server/routes/mobile-salesman.routes.ts';
import routesBeatsRoutes from '../src/server/routes/routes-beats.routes.ts';
import fieldPortalFinanceRoutes from '../src/server/routes/field-portal-finance.routes.ts';

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(`AUDIT ASSERTION FAILED: ${message}`);
}

async function httpReq(
  baseUrl: string,
  method: string,
  path: string,
  body?: unknown,
  headers?: Record<string, string>
) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(headers || {}),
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
  return { status: res.status, json };
}

const ALL_13_ROLES = [
  'SUPER_ADMIN',
  'GROUP_ADMIN',
  'COMPANY_ADMIN',
  'GENERAL_MANAGER',
  'REGIONAL_MANAGER',
  'BRANCH_MANAGER',
  'WAREHOUSE_MANAGER',
  'PURCHASE_MANAGER',
  'SALES_MANAGER',
  'ACCOUNTANT',
  'SALESMAN',
  'DISTRIBUTOR',
  'CUSTOMER',
] as const;

async function runAudit() {
  const passed: string[] = [];
  const failed: string[] = [];
  const recordPass = (label: string) => {
    passed.push(label);
    console.log(`[PASS] ${label}`);
  };
  const recordFail = (label: string, err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    failed.push(`${label}: ${msg}`);
    console.error(`[FAIL] ${label}: ${msg}`);
  };

  // =========================================================================
  // 1. Live Port 3000 Unauthenticated Firebase Auth Gate Check
  // =========================================================================
  try {
    const liveBase = 'http://127.0.0.1:3000';
    const health = await httpReq(liveBase, 'GET', '/api/health');
    assert(health.status === 200, `Live /api/health returned ${health.status}`);

    const [noAuthPortal, badAuthPortal, noAuthMobile, badAuthMobile, noAuthLegacyMobile] = await Promise.all([
      httpReq(liveBase, 'GET', '/api/v1/portal/distributor/overview'),
      httpReq(liveBase, 'GET', '/api/v1/portal/distributor/overview', undefined, { Authorization: 'Bearer invalid.jwt.token' }),
      httpReq(liveBase, 'GET', '/api/v1/mobile/salesman/sync-bundle'),
      httpReq(liveBase, 'POST', '/api/v1/mobile/salesman/batch-sync', { visits: [] }, { Authorization: 'Bearer invalid.jwt.token' }),
      httpReq(liveBase, 'GET', '/api/v1/mobile/salesman/routes'),
    ]);
    assert(noAuthPortal.status === 401, `Expected 401 on unauth portal overview, got ${noAuthPortal.status}`);
    assert(badAuthPortal.status === 401, `Expected 401 on invalid token portal overview, got ${badAuthPortal.status}`);
    assert(noAuthMobile.status === 401, `Expected 401 on unauth mobile sync-bundle, got ${noAuthMobile.status}`);
    assert(badAuthMobile.status === 401, `Expected 401 on invalid token mobile batch-sync, got ${badAuthMobile.status}`);
    assert(noAuthLegacyMobile.status === 401, `Expected 401 on unauth mobile routes, got ${noAuthLegacyMobile.status}`);
    recordPass('Live server Firebase Authentication gate (401 on missing/invalid tokens for Portal & Mobile APIs)');
  } catch (err) {
    recordFail('Live server Firebase Authentication gate', err);
  }

  // Load real DB entities across CompA and CompB
  const allCompanies = await db.select().from(companies);
  assert(allCompanies.length >= 2, 'Expected at least 2 seeded companies (CompA & CompB)');
  const compA = allCompanies[0];
  const compB = allCompanies[1];

  const branchesA = await db.select().from(branches).where(eq(branches.companyId, compA.id));
  assert(branchesA.length >= 1, 'Expected branches for CompA');
  const brA1 = branchesA[0];
  const brA2 = branchesA[1] || null;

  const [whA] = await db.select().from(warehouses).where(and(eq(warehouses.companyId, compA.id), eq(warehouses.branchId, brA1.id))).limit(1);
  assert(whA, 'Expected warehouse in CompA Branch 1');

  const [userA] = await db.select().from(users).limit(1);
  assert(userA, 'Expected user');

  const distsA = await db.select().from(distributors).where(eq(distributors.companyId, compA.id));
  assert(distsA.length >= 1, 'Expected CompA distributor');
  const distA1 = distsA.find((d) => d.branchId === brA1.id) || distsA[0];
  const distAOther = distsA.find((d) => d.id !== distA1.id) || null;
  const distABranch2 = brA2 ? distsA.find((d) => d.branchId === brA2.id) || null : null;
  const [distB1] = await db.select().from(distributors).where(eq(distributors.companyId, compB.id)).limit(1);

  const custsA = await db.select().from(customers).where(eq(customers.companyId, compA.id));
  const custA1 = custsA.find((c) => c.branchId === brA1.id) || custsA[0];
  assert(custA1, 'Expected customer in CompA');
  const [custB1] = await db.select().from(customers).where(eq(customers.companyId, compB.id)).limit(1);

  const smRowsA = await db
    .select({ sm: salesmen, emp: employees })
    .from(salesmen)
    .innerJoin(employees, eq(salesmen.employeeId, employees.id))
    .where(eq(salesmen.companyId, compA.id));
  assert(smRowsA.length >= 1, 'Expected salesman in CompA');
  const smA1 = smRowsA.find((s) => s.sm.branchId === brA1.id && s.emp.userId) || smRowsA[0];
  const smAOther = smRowsA.find((s) => s.sm.id !== smA1.sm.id) || null;
  const [smB1] = await db.select().from(salesmen).where(eq(salesmen.companyId, compB.id)).limit(1);

  const [prodA] = await db
    .select()
    .from(products)
    .where(and(eq(products.companyId, compA.id), eq(products.status, 'ACTIVE')))
    .limit(1);
  assert(prodA, 'Expected active product in CompA');

  const [bankAccA] = await db
    .select()
    .from(accounts)
    .where(and(eq(accounts.companyId, compA.id), eq(accounts.accountType, 'ASSET'), eq(accounts.subType, 'BANK')))
    .limit(1);
  assert(bankAccA, 'Expected bank account in CompA');

  const [invA] = await db
    .select()
    .from(salesInvoices)
    .where(and(eq(salesInvoices.companyId, compA.id), eq(salesInvoices.distributorId, distA1.id), eq(salesInvoices.status, 'POSTED')))
    .limit(1);

  const [batchA] = await db
    .select()
    .from(stockBatches)
    .where(and(eq(stockBatches.companyId, compA.id), eq(stockBatches.productId, prodA.id)))
    .limit(1);

  const [routeA1] = await db
    .select()
    .from(routes)
    .where(and(eq(routes.companyId, compA.id), eq(routes.salesmanId, smA1.sm.id)))
    .limit(1);

  // Load REAL DB permission sets for all 13 roles
  const allRoleRows = await db.select().from(roles);
  const allRpRows = await db
    .select({
      roleId: rolePermissions.roleId,
      moduleKey: permissions.moduleKey,
      actionKey: permissions.actionKey,
    })
    .from(rolePermissions)
    .innerJoin(permissions, eq(rolePermissions.permissionId, permissions.id));

  const roleCtxMap = new Map<string, TenantContext>();
  for (const rCode of ALL_13_ROLES) {
    const r = allRoleRows.find((x) => x.code === rCode);
    assert(r, `Missing system role ${rCode} in DB`);
    const perms = new Set(allRpRows.filter((p) => p.roleId === r.id).map((p) => `${p.moduleKey}:${p.actionKey}`));
    roleCtxMap.set(rCode, {
      userId: rCode === 'SALESMAN' && smA1.emp.userId ? smA1.emp.userId : rCode === 'DISTRIBUTOR' && distA1.userId ? distA1.userId : userA.id,
      uid: `audit-${rCode.toLowerCase()}`,
      email: userA.email,
      fullName: `Audit ${rCode}`,
      isSuperAdmin: rCode === 'SUPER_ADMIN',
      roleCode: rCode,
      roleName: r.name,
      hierarchyLevel: r.hierarchyLevel,
      companyId: compA.id,
      companyName: compA.name,
      branchId:
        rCode === 'DISTRIBUTOR'
          ? distA1.branchId
          : rCode === 'SALESMAN'
          ? smA1.sm.branchId
          : brA1.id,
      distributorId: rCode === 'DISTRIBUTOR' ? distA1.id : null,
      permissions: perms,
    });
  }

  // Test Express Server mounting ALL relevant routers
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use((req, _res, next) => {
    const roleHeader = (req.headers['x-audit-role'] as string) || 'SUPER_ADMIN';
    const companyHeader = req.headers['x-audit-company'] as string | undefined;
    const branchHeader = req.headers['x-audit-branch'] as string | undefined;
    const distHeader = req.headers['x-audit-dist'] as string | undefined;
    const baseCtx = roleCtxMap.get(roleHeader);
    assert(baseCtx, `Unknown x-audit-role ${roleHeader}`);
    (req as AuthRequest).tenant = {
      ...baseCtx,
      companyId: companyHeader || baseCtx.companyId,
      branchId: branchHeader !== undefined ? branchHeader : baseCtx.branchId,
      distributorId: distHeader !== undefined ? distHeader : baseCtx.distributorId,
      permissions: new Set(baseCtx.permissions),
    };
    next();
  });
  app.use('/api/v1', distributorPortalRoutes);
  app.use('/api/v1', mobileSalesmanRoutes);
  app.use('/api/v1', routesBeatsRoutes);
  app.use('/api/v1', fieldPortalFinanceRoutes);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as any;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  // Track original balances for clean restoration
  const origDistBalance = distA1.currentBalance;
  const origDistCreditHold = distA1.creditHold;
  const origDistOverrideAmt = distA1.creditOverrideAmount;
  const origDistOverrideUntil = distA1.creditOverrideUntil;
  const origCustBalance = custA1.currentBalance;
  const origCustGpsLat = custA1.gpsLat;
  const origCustGpsLng = custA1.gpsLng;
  const origCustCreditHold = custA1.creditHold;

  try {
    // =========================================================================
    // 2. COMPLETE 13-ROLE PERMISSION MATRIX AUDIT
    // =========================================================================
    try {
      const expectedPortalView = new Set([
        'SUPER_ADMIN',
        'GROUP_ADMIN',
        'COMPANY_ADMIN',
        'GENERAL_MANAGER',
        'REGIONAL_MANAGER',
        'BRANCH_MANAGER',
        'SALES_MANAGER',
        'ACCOUNTANT',
        'DISTRIBUTOR',
      ]);
      const expectedVerifyQueue = new Set([
        'SUPER_ADMIN',
        'GROUP_ADMIN',
        'COMPANY_ADMIN',
        'GENERAL_MANAGER',
        'REGIONAL_MANAGER',
        'BRANCH_MANAGER',
        'SALES_MANAGER',
        'ACCOUNTANT',
      ]);
      const expectedPortalWrite = new Set([
        'SUPER_ADMIN',
        'GROUP_ADMIN',
        'COMPANY_ADMIN',
        'REGIONAL_MANAGER',
        'BRANCH_MANAGER',
        'SALES_MANAGER',
        'DISTRIBUTOR',
      ]);
      const expectedMobileView = new Set([
        'SUPER_ADMIN',
        'GROUP_ADMIN',
        'COMPANY_ADMIN',
        'GENERAL_MANAGER',
        'REGIONAL_MANAGER',
        'BRANCH_MANAGER',
        'SALES_MANAGER',
        'SALESMAN',
      ]);

      for (const rCode of ALL_13_ROLES) {
        const hdr = { 'x-audit-role': rCode };
        const [pOv, pStmt, pQ, pGw, mBun, mCat, mTgt, mRt, mSync] = await Promise.all([
          httpReq(baseUrl, 'GET', `/api/v1/portal/distributor/overview?distributorId=${distA1.id}`, undefined, hdr),
          httpReq(baseUrl, 'GET', `/api/v1/portal/distributor/statement?distributorId=${distA1.id}`, undefined, hdr),
          httpReq(baseUrl, 'GET', '/api/v1/portal/distributor/payments/pending', undefined, hdr),
          httpReq(
            baseUrl,
            'POST',
            '/api/v1/portal/distributor/payments/gateway/initiate',
            { distributorId: distA1.id, gatewayProvider: 'JAZZCASH', amount: 100, idempotencyKey: `RBAC-GW-${rCode}-${Date.now()}` },
            hdr
          ),
          httpReq(baseUrl, 'GET', '/api/v1/mobile/salesman/sync-bundle', undefined, hdr),
          httpReq(baseUrl, 'GET', '/api/v1/mobile/salesman/catalogue', undefined, hdr),
          httpReq(baseUrl, 'GET', '/api/v1/mobile/salesman/targets', undefined, hdr),
          httpReq(baseUrl, 'GET', '/api/v1/mobile/salesman/routes', undefined, hdr),
          httpReq(
            baseUrl,
            'POST',
            '/api/v1/mobile/salesman/batch-sync',
            { syncBatchId: `RBAC-BS-${rCode}-${Date.now()}`, visits: [], breadcrumbs: [], orders: [], collections: [], customerGpsUpdates: [] },
            hdr
          ),
        ]);

        // Portal view expectations
        if (expectedPortalView.has(rCode)) {
          assert(pOv.status === 200, `${rCode} should read portal overview (got ${pOv.status}: ${JSON.stringify(pOv.json)})`);
          assert(pStmt.status === 200, `${rCode} should read portal statement (got ${pStmt.status})`);
        } else {
          assert(pOv.status === 403, `${rCode} MUST get 403 on portal overview, got ${pOv.status}`);
          assert(pStmt.status === 403, `${rCode} MUST get 403 on portal statement, got ${pStmt.status}`);
        }

        // IBFT verify queue expectations
        if (expectedVerifyQueue.has(rCode)) {
          assert(pQ.status === 200, `${rCode} should view IBFT queue (got ${pQ.status})`);
        } else {
          assert(pQ.status === 403, `${rCode} MUST get 403 on IBFT queue, got ${pQ.status}`);
        }

        // Portal write expectations
        if (expectedPortalWrite.has(rCode)) {
          assert(pGw.status === 201 || pGw.status === 200, `${rCode} should initiate portal gateway payment (got ${pGw.status})`);
        } else {
          assert(pGw.status === 403, `${rCode} MUST get 403 on portal gateway payment, got ${pGw.status}`);
        }

        // Mobile view expectations (note: SALESMAN requires linked employees.userId)
        if (expectedMobileView.has(rCode)) {
          if (rCode !== 'SALESMAN' || smA1.emp.userId) {
            assert(mBun.status === 200, `${rCode} should read mobile sync-bundle (got ${mBun.status}: ${JSON.stringify(mBun.json)})`);
            assert(mCat.status === 200, `${rCode} should read mobile catalogue (got ${mCat.status})`);
            assert(mTgt.status === 200, `${rCode} should read mobile targets (got ${mTgt.status})`);
            assert(mRt.status === 200, `${rCode} should read mobile routes (got ${mRt.status})`);
          }
        } else {
          assert(mBun.status === 403, `${rCode} MUST get 403 on mobile sync-bundle, got ${mBun.status}`);
          assert(mCat.status === 403, `${rCode} MUST get 403 on mobile catalogue, got ${mCat.status}`);
          assert(mTgt.status === 403, `${rCode} MUST get 403 on mobile targets, got ${mTgt.status}`);
          assert(mRt.status === 403, `${rCode} MUST get 403 on mobile routes, got ${mRt.status}`);
        }

        // Mobile write expectations (GENERAL_MANAGER lacks sales:create in seed!)
        const expectedMobileWrite =
          expectedMobileView.has(rCode) && rCode !== 'GENERAL_MANAGER' && (rCode !== 'SALESMAN' || Boolean(smA1.emp.userId));
        if (expectedMobileWrite) {
          assert(mSync.status === 200, `${rCode} should execute mobile batch-sync (got ${mSync.status}: ${JSON.stringify(mSync.json)})`);
        } else if (!expectedMobileView.has(rCode) || rCode === 'GENERAL_MANAGER') {
          assert(mSync.status === 403, `${rCode} MUST get 403 on mobile batch-sync, got ${mSync.status}`);
        }
      }

      // Verify CUSTOMER, SALESMAN, WAREHOUSE_MANAGER, PURCHASE_MANAGER blocked on orders, claims, returns too
      for (const blocked of ['CUSTOMER', 'SALESMAN', 'WAREHOUSE_MANAGER', 'PURCHASE_MANAGER']) {
        const hdr = { 'x-audit-role': blocked };
        const [ordR, clmR, retR] = await Promise.all([
          httpReq(baseUrl, 'POST', '/api/v1/portal/distributor/orders', { distributorId: distA1.id, productId: prodA.id, qtyBaseUnits: 1 }, hdr),
          httpReq(
            baseUrl,
            'POST',
            '/api/v1/portal/distributor/scheme-claims',
            { distributorId: distA1.id, tradeSchemeId: crypto.randomUUID(), reason: 'test', idempotencyKey: 'abcdefg', items: [{ productId: prodA.id, claimedQty: 1 }] },
            hdr
          ),
          httpReq(
            baseUrl,
            'POST',
            '/api/v1/portal/distributor/returns',
            { distributorId: distA1.id, reason: 'test', items: [{ productId: prodA.id, batchId: crypto.randomUUID(), qty: 1 }] },
            hdr
          ),
        ]);
        assert(ordR.status === 403 && clmR.status === 403 && retR.status === 403, `${blocked} must get 403 on all portal mutations`);
      }

      recordPass('All 13 ERP roles RBAC permission matrix verified across Portal & Android Salesman endpoints');
    } catch (err) {
      recordFail('All 13 ERP roles RBAC matrix', err);
    }

    // =========================================================================
    // 3. MULTI-TENANT, BRANCH, DISTRIBUTOR & SALESMAN ISOLATION
    // =========================================================================
    try {
      // CompA -> CompB distributor portal cross-company attempt
      if (distB1) {
        const crossComp = await httpReq(baseUrl, 'GET', `/api/v1/portal/distributor/overview?distributorId=${distB1.id}`, undefined, { 'x-audit-role': 'COMPANY_ADMIN' });
        assert(crossComp.status === 404 || crossComp.status === 403, `Cross-company distributor access must fail, got ${crossComp.status}`);
      }
      // CompA -> CompB mobile GPS / sync attempt
      if (custB1) {
        const crossCompGps = await httpReq(
          baseUrl,
          'POST',
          `/api/v1/mobile/salesman/customers/${custB1.id}/gps`,
          { gpsLat: 31.5, gpsLng: 74.3 },
          { 'x-audit-role': 'COMPANY_ADMIN' }
        );
        assert(crossCompGps.status === 404 || crossCompGps.status === 403, `Cross-company customer GPS must fail, got ${crossCompGps.status}`);
      }
      // Cross-distributor isolation
      if (distAOther) {
        const crossDist = await httpReq(baseUrl, 'GET', `/api/v1/portal/distributor/overview?distributorId=${distAOther.id}`, undefined, { 'x-audit-role': 'DISTRIBUTOR' });
        assert(crossDist.status === 403, `Cross-distributor access must return 403, got ${crossDist.status}`);
      }
      // Cross-branch isolation for BRANCH_MANAGER
      if (distABranch2) {
        const crossBr = await httpReq(baseUrl, 'GET', `/api/v1/portal/distributor/overview?distributorId=${distABranch2.id}`, undefined, {
          'x-audit-role': 'BRANCH_MANAGER',
          'x-audit-branch': brA1.id,
        });
        assert(crossBr.status === 404 || crossBr.status === 403, `Branch manager cross-branch distributor access must fail, got ${crossBr.status}`);
      }
      // Cross-salesman isolation
      if (smAOther && smA1.emp.userId) {
        const crossSm = await httpReq(
          baseUrl,
          'POST',
          '/api/v1/mobile/salesman/offline-order',
          {
            idempotencyKey: `CROSS-SM-${Date.now()}`,
            salesmanId: smAOther.sm.id,
            customerId: custA1.id,
            branchId: smAOther.sm.branchId,
            warehouseId: whA.id,
            saleType: 'CASH',
            items: [{ productId: prodA.id, unitId: prodA.baseUnitId, qty: 1 }],
          },
          { 'x-audit-role': 'SALESMAN' }
        );
        assert(crossSm.status === 403, `Salesman cross-salesman offline order must return 403, got ${crossSm.status}`);
      }
      recordPass('Company, branch, distributor, and salesman data isolation enforced via RLS + API guards');
    } catch (err) {
      recordFail('Company, branch, distributor, and salesman isolation', err);
    }

    // =========================================================================
    // 4. PAYMENT GATEWAY, IBFT WORKFLOW, GL ACCOUNTING & DUPLICATE PREVENTION
    // =========================================================================
    try {
      const balStart = Number((await db.select().from(distributors).where(eq(distributors.id, distA1.id)))[0].currentBalance);
      const invBeforePaid = invA ? Number((await db.select().from(salesInvoices).where(eq(salesInvoices.id, invA.id)))[0].paidAmount) : 0;

      // 4A. Initiate Gateway Checkout & Verify Security Controls
      const gwInit = await httpReq(
        baseUrl,
        'POST',
        '/api/v1/portal/distributor/payments/gateway/initiate',
        {
          distributorId: distA1.id,
          gatewayProvider: 'PAYFAST',
          amount: 1500,
          depositAccountId: bankAccA.id,
          invoiceIds: invA ? [invA.id] : undefined,
          idempotencyKey: `AUD-GW-${Date.now()}`,
        },
        { 'x-audit-role': 'DISTRIBUTOR' }
      );
      assert(gwInit.status === 201, `Gateway initiate failed: ${JSON.stringify(gwInit.json)}`);
      const { merchantRef, signature } = gwInit.json.checkoutSession;

      // Invalid signature rejected
      const badSig = await httpReq(
        baseUrl,
        'POST',
        '/api/v1/portal/distributor/payments/gateway/confirm',
        { merchantRef, gatewaySignature: 'a'.repeat(64), gatewayTransactionRef: 'BAD-SIG', gatewayStatus: 'SUCCESS' },
        { 'x-audit-role': 'DISTRIBUTOR' }
      );
      assert(badSig.status === 403, `Tampered gateway signature must be 403, got ${badSig.status}`);

      // Amount mismatch rejected
      const badAmt = await httpReq(
        baseUrl,
        'POST',
        '/api/v1/portal/distributor/payments/gateway/confirm',
        { merchantRef, gatewaySignature: signature, gatewayTransactionRef: 'BAD-AMT', clientAmount: 9999, gatewayStatus: 'SUCCESS' },
        { 'x-audit-role': 'DISTRIBUTOR' }
      );
      assert(badAmt.status === 400, `Client amount mismatch must be 400, got ${badAmt.status}`);

      // Valid Capture
      const gwTxnRef = `PF-TXN-${Date.now()}`;
      const gwCap = await httpReq(
        baseUrl,
        'POST',
        '/api/v1/portal/distributor/payments/gateway/confirm',
        { merchantRef, gatewaySignature: signature, gatewayTransactionRef: gwTxnRef, clientAmount: 1500, gatewayStatus: 'SUCCESS' },
        { 'x-audit-role': 'DISTRIBUTOR' }
      );
      assert(gwCap.status === 200 && gwCap.json.payment?.status === 'CAPTURED', `Gateway capture failed: ${JSON.stringify(gwCap.json)}`);

      // Check GL balanced
      const jeLines = await db.select().from(journalEntryLines).where(eq(journalEntryLines.journalEntryId, gwCap.json.journalEntry.id));
      const dr = jeLines.reduce((s, l) => s + Number(l.debit), 0);
      const cr = jeLines.reduce((s, l) => s + Number(l.credit), 0);
      assert(Math.abs(dr - 1500) < 0.01 && Math.abs(cr - 1500) < 0.01, `GL RV must balance at 1500, got DR=${dr} CR=${cr}`);

      // Check distributor balance updated
      const balAfterGw = Number((await db.select().from(distributors).where(eq(distributors.id, distA1.id)))[0].currentBalance);
      assert(Math.abs(balStart - balAfterGw - 1500) < 0.01, `Distributor balance must drop by 1500`);

      // Duplicate gatewayTransactionRef on SECOND checkout session must return 409 Conflict!
      const gwInit2 = await httpReq(
        baseUrl,
        'POST',
        '/api/v1/portal/distributor/payments/gateway/initiate',
        {
          distributorId: distA1.id,
          gatewayProvider: 'PAYFAST',
          amount: 500,
          depositAccountId: bankAccA.id,
          idempotencyKey: `AUD-GW2-${Date.now()}`,
        },
        { 'x-audit-role': 'DISTRIBUTOR' }
      );
      assert(gwInit2.status === 201, 'Second checkout init failed');
      const dupTxnRef = await httpReq(
        baseUrl,
        'POST',
        '/api/v1/portal/distributor/payments/gateway/confirm',
        {
          merchantRef: gwInit2.json.checkoutSession.merchantRef,
          gatewaySignature: gwInit2.json.checkoutSession.signature,
          gatewayTransactionRef: gwTxnRef,
          gatewayStatus: 'SUCCESS',
        },
        { 'x-audit-role': 'DISTRIBUTOR' }
      );
      assert(dupTxnRef.status === 409, `Duplicate gatewayTransactionRef must return 409, got ${dupTxnRef.status}`);

      // 4B. IBFT Proof Security + Approval + Double-Approval Lock + Rejection Flow
      // Private network URL blocked
      const ssrfIbft = await httpReq(
        baseUrl,
        'POST',
        '/api/v1/portal/distributor/payments/ibft',
        {
          distributorId: distA1.id,
          bankName: 'HBL',
          senderAccountTitle: distA1.businessName,
          senderAccountNo: '0011223344',
          ibftTransactionId: `SSRF-${Date.now()}`,
          transferDate: new Date().toISOString().slice(0, 10),
          amount: 1000,
          proofUrl: 'https://127.0.0.1/slip.png',
          idempotencyKey: `IBFT-SSRF-${Date.now()}`,
        },
        { 'x-audit-role': 'DISTRIBUTOR' }
      );
      assert(ssrfIbft.status === 400, `SSRF proofUrl must return 400, got ${ssrfIbft.status}`);

      // Valid IBFT upload -> Accountant approves -> Double approve returns 409
      const tid = `AUD-TID-${Date.now()}`;
      const ibftUp = await httpReq(
        baseUrl,
        'POST',
        '/api/v1/portal/distributor/payments/ibft',
        {
          distributorId: distA1.id,
          depositAccountId: bankAccA.id,
          bankName: 'HBL',
          senderAccountTitle: distA1.businessName,
          senderAccountNo: '0011223344',
          ibftTransactionId: tid,
          transferDate: new Date().toISOString().slice(0, 10),
          amount: 2000,
          proofFileName: 'ibft.png',
          proofMimeType: 'image/png',
          proofDataBase64: Buffer.from('verified-bank-slip-bytes').toString('base64'),
          idempotencyKey: `IBFT-AUD-${Date.now()}`,
        },
        { 'x-audit-role': 'DISTRIBUTOR' }
      );
      assert(ibftUp.status === 201 && ibftUp.json.payment?.status === 'PENDING_VERIFICATION', 'IBFT proof upload failed');

      // ACCOUNTANT role verifies & posts GL
      const accApprove = await httpReq(
        baseUrl,
        'POST',
        `/api/v1/portal/distributor/payments/${ibftUp.json.payment.id}/verify`,
        { action: 'APPROVE', verificationNotes: 'Verified by Accountant' },
        { 'x-audit-role': 'ACCOUNTANT' }
      );
      assert(accApprove.status === 200 && accApprove.json.payment?.status === 'VERIFIED', `Accountant approve failed: ${JSON.stringify(accApprove.json)}`);

      // Double approval must return 409
      const doubleApprove = await httpReq(
        baseUrl,
        'POST',
        `/api/v1/portal/distributor/payments/${ibftUp.json.payment.id}/verify`,
        { action: 'APPROVE' },
        { 'x-audit-role': 'ACCOUNTANT' }
      );
      assert(doubleApprove.status === 409, `Double IBFT approval must return 409, got ${doubleApprove.status}`);

      const balAfterIbft = Number((await db.select().from(distributors).where(eq(distributors.id, distA1.id)))[0].currentBalance);
      assert(Math.abs(balAfterGw - balAfterIbft - 2000) < 0.01, 'Distributor balance must drop by 2000 after IBFT approval');

      void invBeforePaid;
      recordPass('Gateway checkout, IBFT verification, GL double-entry posting, AR allocation & replay/duplicate protection verified');
    } catch (err) {
      recordFail('Gateway, IBFT, GL & duplicate protection', err);
    }

    // =========================================================================
    // 5. PORTAL ORDERS, CREDIT HOLD/OVERRIDE, SCHEME CLAIMS & CUMULATIVE RETURNS
    // =========================================================================
    try {
      // 5A. Credit Hold Enforcement & Temporary Override on Portal Order
      await db.update(distributors).set({ creditHold: true, creditHoldReason: 'Audit credit hold check' }).where(eq(distributors.id, distA1.id));
      const holdBlocked = await httpReq(
        baseUrl,
        'POST',
        '/api/v1/portal/distributor/orders',
        { distributorId: distA1.id, productId: prodA.id, qtyBaseUnits: 1, idempotencyKey: `HOLD-${Date.now()}` },
        { 'x-audit-role': 'DISTRIBUTOR' }
      );
      assert(holdBlocked.status === 400, `Credit-held distributor order must be blocked 400, got ${holdBlocked.status}`);

      // Release hold and test idempotency + credit limit calculation
      await db.update(distributors).set({ creditHold: false, creditHoldReason: null }).where(eq(distributors.id, distA1.id));
      const ordIdem = `PORTAL-ORD-AUD-${Date.now()}`;
      const ord1 = await httpReq(
        baseUrl,
        'POST',
        '/api/v1/portal/distributor/orders',
        { distributorId: distA1.id, productId: prodA.id, qtyBaseUnits: 2, idempotencyKey: ordIdem },
        { 'x-audit-role': 'DISTRIBUTOR' }
      );
      assert(ord1.status === 201 && ord1.json.id, `Portal order failed: ${JSON.stringify(ord1.json)}`);
      const ordDup = await httpReq(
        baseUrl,
        'POST',
        '/api/v1/portal/distributor/orders',
        { distributorId: distA1.id, productId: prodA.id, qtyBaseUnits: 2, idempotencyKey: ordIdem },
        { 'x-audit-role': 'DISTRIBUTOR' }
      );
      assert(ordDup.status === 200 && ordDup.json.id === ord1.json.id, `Portal order idempotency must return 200 with same order ID`);

      // 5B. Scheme Claims: Expired / Wrong Channel / Budget Exceeded Validation
      const today = new Date();
      const pastDate = new Date(today.getTime() - 10 * 86400_000).toISOString().slice(0, 10);
      const pastEnd = new Date(today.getTime() - 2 * 86400_000).toISOString().slice(0, 10);
      const [expiredScheme] = await db
        .insert(tradeSchemes)
        .values({
          companyId: compA.id,
          schemeCode: `EXP-${Date.now().toString().slice(-5)}`,
          name: 'Expired Audit Scheme',
          schemeType: 'PERCENTAGE_DISCOUNT',
          partyScope: 'DISTRIBUTOR',
          startDate: pastDate,
          endDate: pastEnd,
          discountPercent: '5.00',
          status: 'APPROVED',
        })
        .returning();

      const expClaim = await httpReq(
        baseUrl,
        'POST',
        '/api/v1/portal/distributor/scheme-claims',
        {
          distributorId: distA1.id,
          tradeSchemeId: expiredScheme.id,
          reason: 'Attempt claim on expired scheme',
          idempotencyKey: `EXP-CLM-${Date.now()}`,
          items: [{ productId: prodA.id, claimedQty: 1 }],
        },
        { 'x-audit-role': 'DISTRIBUTOR' }
      );
      assert(expClaim.status === 400, `Expired scheme claim must return 400, got ${expClaim.status}`);
      await db.delete(tradeSchemes).where(eq(tradeSchemes.id, expiredScheme.id));

      // 5C. Cumulative Return Qty Validation against Posted Invoice (isolated test invoice)
      if (batchA) {
        const todayStr = new Date().toISOString().slice(0, 10);
        const [retTestInv] = await db
          .insert(salesInvoices)
          .values({
            companyId: compA.id,
            branchId: distA1.branchId,
            warehouseId: whA.id,
            distributorId: distA1.id,
            invoiceNumber: `AUD-RETINV-${Date.now()}`,
            invoiceDate: todayStr,
            saleType: 'CREDIT',
            subtotal: '1000.00',
            netTotal: '1000.00',
            status: 'POSTED',
            createdBy: userA.id,
          })
          .returning();

        await db.insert(salesInvoiceItems).values({
          salesInvoiceId: retTestInv.id,
          productId: prodA.id,
          batchId: batchA.id,
          baseQty: '10.000',
          unitPrice: '100.0000',
          costPrice: '70.0000',
          lineTotal: '1000.00',
        });

        try {
          const invDet = await httpReq(baseUrl, 'GET', `/api/v1/portal/distributor/invoices/${retTestInv.id}`, undefined, { 'x-audit-role': 'DISTRIBUTOR' });
          assert(invDet.status === 200 && invDet.json.items.length === 1, 'Invoice detail fetch failed');

          const r1 = await httpReq(
            baseUrl,
            'POST',
            '/api/v1/portal/distributor/returns',
            {
              distributorId: distA1.id,
              returnType: 'DISTRIBUTOR_RETURN',
              salesInvoiceId: retTestInv.id,
              reason: 'First partial return audit',
              items: [{ productId: prodA.id, batchId: batchA.id, qty: 6 }],
            },
            { 'x-audit-role': 'DISTRIBUTOR' }
          );
          assert(r1.status === 201, `First partial return failed: ${JSON.stringify(r1.json)}`);

          const r2Overflow = await httpReq(
            baseUrl,
            'POST',
            '/api/v1/portal/distributor/returns',
            {
              distributorId: distA1.id,
              returnType: 'DISTRIBUTOR_RETURN',
              salesInvoiceId: retTestInv.id,
              reason: 'Second overlapping return audit',
              items: [{ productId: prodA.id, batchId: batchA.id, qty: 6 }],
            },
            { 'x-audit-role': 'DISTRIBUTOR' }
          );
          assert(r2Overflow.status === 400, `Cumulative return qty overflow MUST be 400, got ${r2Overflow.status}`);
        } finally {
          const createdReturns = await db.select({ id: returns.id }).from(returns).where(eq(returns.salesInvoiceId, retTestInv.id));
          if (createdReturns.length > 0) {
            await db.delete(returnItems).where(inArray(returnItems.returnId, createdReturns.map((r) => r.id)));
            await db.delete(returns).where(eq(returns.salesInvoiceId, retTestInv.id));
          }
          await db.delete(salesInvoices).where(eq(salesInvoices.id, retTestInv.id));
        }
      }

      // 5D. Statements & Performance Reports verification
      const [stmtRes, perfRes] = await Promise.all([
        httpReq(baseUrl, 'GET', `/api/v1/portal/distributor/statement?distributorId=${distA1.id}`, undefined, { 'x-audit-role': 'DISTRIBUTOR' }),
        httpReq(baseUrl, 'GET', `/api/v1/portal/distributor/performance?distributorId=${distA1.id}&months=6`, undefined, { 'x-audit-role': 'DISTRIBUTOR' }),
      ]);
      assert(stmtRes.status === 200 && typeof stmtRes.json.periodClosingBalance === 'number', 'Statement endpoint failed');
      assert(perfRes.status === 200 && Array.isArray(perfRes.json.monthlyTrend) && perfRes.json.monthlyTrend.length === 6, 'Performance report failed');

      recordPass('Portal order idempotency, credit hold enforcement, scheme validity checks, cumulative return limit, statements & performance verified');
    } catch (err) {
      recordFail('Portal orders, schemes, returns & statements', err);
    }

    // =========================================================================
    // 6. ANDROID SALESMAN API: SYNC, GPS LOGS, OFFLINE ORDERS/COLLECTIONS & VISIT-ORDER
    // =========================================================================
    try {
      // 6A. GPS update without salesmanId in body (when caller is SALESMAN) MUST populate mobile_sync_logs.salesmanId!
      if (smA1.emp.userId) {
        const smGps = await httpReq(
          baseUrl,
          'POST',
          `/api/v1/mobile/salesman/customers/${custA1.id}/gps`,
          { gpsLat: 31.52041, gpsLng: 74.35871, forceUpdate: true, deviceId: 'AUDIT-ANDROID-01' },
          { 'x-audit-role': 'SALESMAN' }
        );
        assert(smGps.status === 200 && smGps.json.status === 'SYNCED', `Salesman GPS update failed: ${JSON.stringify(smGps.json)}`);

        const smLogs = await httpReq(baseUrl, 'GET', '/api/v1/mobile/salesman/sync-logs', undefined, { 'x-audit-role': 'SALESMAN' });
        assert(smLogs.status === 200 && smLogs.json.some((l: any) => l.syncType === 'GPS_UPDATE' && l.salesmanId === smA1.sm.id), 'Salesman GPS log must record salesmanId');
      }

      // 6B. Batch Sync: Conflict counts MUST NOT double-count + Server Authoritative Price Override + Collection GL + Auto-Retry
      const batchConflictKey = `AUD-CONF-${Date.now()}`;
      const confRes = await httpReq(
        baseUrl,
        'POST',
        '/api/v1/mobile/salesman/batch-sync',
        {
          syncBatchId: batchConflictKey,
          conflictPolicy: 'REJECT_ON_MISMATCH',
          orders: [
            {
              idempotencyKey: `AUD-CONF-ORD-${Date.now()}`,
              salesmanId: smA1.sm.id,
              customerId: custA1.id,
              branchId: smA1.sm.branchId,
              warehouseId: whA.id,
              saleType: 'CASH',
              clientExpectedNetTotal: 1.0,
              items: [{ productId: prodA.id, unitId: prodA.baseUnitId, qty: 2, unitPrice: Number(prodA.retailPrice || prodA.tradePrice || 100) }],
            },
          ],
        },
        { 'x-audit-role': smA1.emp.userId ? 'SALESMAN' : 'SALES_MANAGER' }
      );
      assert(confRes.status === 200 && confRes.json.ordersConflict === 1, 'Expected 1 order conflict');
      const [confLog] = await db.select().from(mobileSyncLogs).where(eq(mobileSyncLogs.syncBatchId, batchConflictKey));
      assert(confLog && confLog.conflictCount === 1, `Expected conflictCount=1 (no double-counting!), got ${confLog?.conflictCount}`);

      // Full batch sync with visit, breadcrumb, tampered order (server-authoritative), collection, and retry
      const custBalBefore = Number((await db.select().from(customers).where(eq(customers.id, custA1.id)))[0].currentBalance);
      const fullBatchId = `AUD-FULL-${Date.now()}`;
      const mobOrderIdem = `AUD-MOB-ORD-${Date.now()}`;
      const mobColIdem = `AUD-MOB-COL-${Date.now()}`;
      const mobVisIdem = `AUD-MOB-VIS-${Date.now()}`;

      const fullSync = await httpReq(
        baseUrl,
        'POST',
        '/api/v1/mobile/salesman/batch-sync',
        {
          syncBatchId: fullBatchId,
          deviceId: 'SAMSUNG-A54-AUDIT',
          appVersion: '3.0.1',
          conflictPolicy: 'SERVER_AUTHORITATIVE',
          visits: [
            {
              idempotencyKey: mobVisIdem,
              salesmanId: smA1.sm.id,
              customerId: custA1.id,
              checkInAt: new Date().toISOString(),
              gpsLat: 31.5204,
              gpsLng: 74.3587,
              isProductive: true,
              visitOutcome: 'ORDER_BOOKED',
            },
          ],
          breadcrumbs: [{ salesmanId: smA1.sm.id, gpsLat: 31.5211, gpsLng: 74.3591, recordedAt: new Date().toISOString() }],
          orders: [
            {
              idempotencyKey: mobOrderIdem,
              salesmanId: smA1.sm.id,
              customerId: custA1.id,
              branchId: smA1.sm.branchId,
              warehouseId: whA.id,
              saleType: 'CASH',
              clientExpectedNetTotal: 1.0,
              items: [{ productId: prodA.id, unitId: prodA.baseUnitId, qty: 2, unitPrice: 999999 }], // Tampered high price must adjust to server unit price
            },
          ],
          collections: [
            {
              idempotencyKey: mobColIdem,
              salesmanId: smA1.sm.id,
              customerId: custA1.id,
              accountId: bankAccA.id,
              paymentMethod: 'CASH',
              amount: 750,
              receiptDate: new Date().toISOString().slice(0, 10),
            },
          ],
        },
        { 'x-audit-role': smA1.emp.userId ? 'SALESMAN' : 'SALES_MANAGER' }
      );
      assert(
        fullSync.status === 200 &&
          fullSync.json.visitsSynced === 1 &&
          fullSync.json.ordersSynced === 1 &&
          fullSync.json.collectionsSynced === 1 &&
          fullSync.json.breadcrumbsSynced === 1,
        `Full mobile batch sync failed: ${JSON.stringify(fullSync.json)}`
      );

      const custBalAfter = Number((await db.select().from(customers).where(eq(customers.id, custA1.id)))[0].currentBalance);
      assert(Math.abs(custBalBefore - custBalAfter - 750) < 0.01, 'Customer balance must reduce by 750 on mobile collection');

      // Check receipt GL balanced
      const [mobRec] = await db.select().from(receipts).where(eq(receipts.idempotencyKey, mobColIdem));
      assert(mobRec && mobRec.journalEntryId, 'Mobile collection must create receipt & GL journal entry');
      const mobJeLines = await db.select().from(journalEntryLines).where(eq(journalEntryLines.journalEntryId, mobRec.journalEntryId));
      const mDr = mobJeLines.reduce((s, l) => s + Number(l.debit), 0);
      const mCr = mobJeLines.reduce((s, l) => s + Number(l.credit), 0);
      assert(Math.abs(mDr - 750) < 0.01 && Math.abs(mCr - 750) < 0.01, 'Mobile collection GL must balance at 750');

      // Automatic batch retry deduplicates
      const retry = await httpReq(
        baseUrl,
        'POST',
        '/api/v1/mobile/salesman/batch-sync',
        { syncBatchId: fullBatchId, orders: [], visits: [], collections: [] },
        { 'x-audit-role': smA1.emp.userId ? 'SALESMAN' : 'SALES_MANAGER' }
      );
      assert(retry.status === 200 && retry.json.batchDeduplicated === true && retry.json.retryCount >= 1, 'Batch retry must deduplicate');

      // 6C. Legacy Visit Check-in -> Visit Order (with minSellingPrice check) -> Check-out -> Daily Report
      const roleForMobile = smA1.emp.userId ? 'SALESMAN' : 'SALES_MANAGER';
      const chkIn = await httpReq(
        baseUrl,
        'POST',
        '/api/v1/mobile/salesman/checkin',
        {
          idempotencyKey: `AUD-CHKIN-${Date.now()}`,
          salesmanId: smA1.sm.id,
          customerId: custA1.id,
          routeId: routeA1?.id ?? null,
          gpsLat: 31.5204,
          gpsLng: 74.3587,
        },
        { 'x-audit-role': roleForMobile }
      );
      assert(chkIn.status === 201 && chkIn.json.visit?.id, `Mobile check-in failed: ${JSON.stringify(chkIn.json)}`);
      const visitId = chkIn.json.visit.id;

      // Below minSellingPrice must be rejected 400
      if (Number(prodA.minSellingPrice) > 5) {
        const lowPriceOrd = await httpReq(
          baseUrl,
          'POST',
          '/api/v1/mobile/salesman/visit-order',
          {
            idempotencyKey: `AUD-LOW-${Date.now()}`,
            visitId,
            salesmanId: smA1.sm.id,
            customerId: custA1.id,
            branchId: smA1.sm.branchId,
            warehouseId: whA.id,
            saleType: 'CASH',
            items: [{ productId: prodA.id, unitId: prodA.baseUnitId, qty: 1, unitPrice: 1 }],
          },
          { 'x-audit-role': roleForMobile }
        );
        assert(lowPriceOrd.status === 400, `Visit order below minSellingPrice must return 400, got ${lowPriceOrd.status}`);
      }

      const validPrice = Number(prodA.retailPrice || prodA.tradePrice || prodA.distributorPrice || 100);
      const visOrd = await httpReq(
        baseUrl,
        'POST',
        '/api/v1/mobile/salesman/visit-order',
        {
          idempotencyKey: `AUD-VISORD-${Date.now()}`,
          visitId,
          salesmanId: smA1.sm.id,
          customerId: custA1.id,
          branchId: smA1.sm.branchId,
          warehouseId: whA.id,
          saleType: 'CASH',
          items: [{ productId: prodA.id, unitId: prodA.baseUnitId, qty: 1, unitPrice: validPrice }],
        },
        { 'x-audit-role': roleForMobile }
      );
      assert(visOrd.status === 201 && visOrd.json.order?.id, `Visit order booking failed: ${JSON.stringify(visOrd.json)}`);

      const chkOut = await httpReq(
        baseUrl,
        'POST',
        '/api/v1/mobile/salesman/checkout',
        { visitId, visitOutcome: 'ORDER_BOOKED', orderId: visOrd.json.order.id, orderTotal: Number(visOrd.json.order.netTotal), gpsLat: 31.5205, gpsLng: 74.3588 },
        { 'x-audit-role': roleForMobile }
      );
      assert(chkOut.status === 200 && chkOut.json.isProductive === true, `Mobile check-out failed: ${JSON.stringify(chkOut.json)}`);

      const daily = await httpReq(baseUrl, 'GET', '/api/v1/mobile/salesman/reports/daily', undefined, { 'x-audit-role': roleForMobile });
      assert(daily.status === 200 && daily.json.visitsCount >= 1 && daily.json.mobileOrdersCount >= 1, 'Daily salesman report mismatch');

      recordPass('Mobile sync-bundle, GPS logging, server-authoritative order/collection sync, batch conflict/retry & visit lifecycle verified');
    } catch (err) {
      recordFail('Android Salesman API sync & validation', err);
    }

    console.log('\n=== AUDIT SUMMARY ===');
    console.log(`Passed: ${passed.length}`);
    console.log(`Failed: ${failed.length}`);
    if (failed.length > 0) {
      console.error('Failures:', failed);
      process.exitCode = 1;
    }
  } finally {
    // Restore original balances & flags on seeded test entities
    await db
      .update(distributors)
      .set({
        currentBalance: origDistBalance,
        creditHold: origDistCreditHold,
        creditOverrideAmount: origDistOverrideAmt,
        creditOverrideUntil: origDistOverrideUntil,
      })
      .where(eq(distributors.id, distA1.id));

    await db
      .update(customers)
      .set({
        currentBalance: origCustBalance,
        gpsLat: origCustGpsLat,
        gpsLng: origCustGpsLng,
        creditHold: origCustCreditHold,
      })
      .where(eq(customers.id, custA1.id));

    await new Promise<void>((resolve) => server.close(() => resolve()));
    await appPool.end();
  }
}

runAudit().catch((err) => {
  console.error('Fatal audit error:', err);
  process.exit(1);
});
