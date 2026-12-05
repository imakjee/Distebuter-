import * as dotenv from 'dotenv';
dotenv.config();

import express from 'express';
import http from 'http';
import crypto from 'crypto';
import { and, eq } from 'drizzle-orm';
import { db, pool as appPool } from '../src/db/index.ts';
import {
  accounts,
  branches,
  companies,
  customers,
  distributorPayments,
  distributors,
  employees,
  journalEntryLines,
  mobileSyncLogs,
  products,
  salesInvoices,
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

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(`ASSERTION FAILED: ${message}`);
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

async function run() {
  const [comp] = await db.select().from(companies).limit(1);
  assert(comp, 'Expected seeded company');
  const [branch] = await db.select().from(branches).where(eq(branches.companyId, comp.id)).limit(1);
  assert(branch, 'Expected branch');
  const [wh] = await db.select().from(warehouses).where(eq(warehouses.companyId, comp.id)).limit(1);
  assert(wh, 'Expected warehouse');
  const [user] = await db.select().from(users).limit(1);
  assert(user, 'Expected user');

  const distList = await db.select().from(distributors).where(eq(distributors.companyId, comp.id)).limit(2);
  assert(distList.length >= 1, 'Expected at least 1 distributor');
  const dist1 = distList[0];
  const otherDist = distList[1] || null;

  const [cust] = await db.select().from(customers).where(eq(customers.companyId, comp.id)).limit(1);
  assert(cust, 'Expected customer');

  const smRows = await db
    .select({ sm: salesmen, emp: employees })
    .from(salesmen)
    .innerJoin(employees, eq(salesmen.employeeId, employees.id))
    .where(eq(salesmen.companyId, comp.id))
    .limit(2);
  assert(smRows.length >= 1, 'Expected salesman');
  const sm1 = smRows[0];
  const otherSm = smRows[1] || null;

  const [prod] = await db
    .select()
    .from(products)
    .where(and(eq(products.companyId, comp.id), eq(products.status, 'ACTIVE')))
    .limit(1);
  assert(prod, 'Expected active product');

  const [bankAcc] = await db
    .select()
    .from(accounts)
    .where(and(eq(accounts.companyId, comp.id), eq(accounts.accountType, 'ASSET'), eq(accounts.subType, 'BANK')))
    .limit(1);
  assert(bankAcc, 'Expected bank account');

  const [inv] = await db
    .select()
    .from(salesInvoices)
    .where(and(eq(salesInvoices.companyId, comp.id), eq(salesInvoices.distributorId, dist1.id), eq(salesInvoices.status, 'POSTED')))
    .limit(1);

  const [scheme] = await db
    .select()
    .from(tradeSchemes)
    .where(and(eq(tradeSchemes.companyId, comp.id), eq(tradeSchemes.status, 'APPROVED')))
    .limit(1);

  const [batch] = await db
    .select()
    .from(stockBatches)
    .where(and(eq(stockBatches.companyId, comp.id), eq(stockBatches.productId, prod.id)))
    .limit(1);

  const adminCtx: TenantContext = {
    userId: user.id,
    uid: 'test-admin',
    email: user.email,
    fullName: user.fullName,
    companyId: comp.id,
    companyName: comp.name,
    branchId: branch.id,
    distributorId: null,
    roleCode: 'SUPER_ADMIN',
    roleName: 'Super Admin',
    hierarchyLevel: 1,
    isSuperAdmin: true,
    permissions: new Set(['*:*']),
  };

  const distCtx: TenantContext = {
    ...adminCtx,
    userId: dist1.userId || user.id,
    isSuperAdmin: false,
    roleCode: 'DISTRIBUTOR',
    roleName: 'Distributor',
    hierarchyLevel: 10,
    distributorId: dist1.id,
    branchId: dist1.branchId,
    permissions: new Set([
      'distributors:view',
      'sales:view',
      'sales:create',
      'sales:print',
      'claims:view',
      'claims:create',
      'returns:view',
      'returns:create',
      'recovery:view',
      'accounting:view',
    ]),
  };

  const salesmanCtx: TenantContext = {
    ...adminCtx,
    userId: sm1.emp.userId || user.id,
    isSuperAdmin: false,
    roleCode: 'SALESMAN',
    roleName: 'Salesman',
    hierarchyLevel: 9,
    distributorId: null,
    branchId: sm1.sm.branchId,
    permissions: new Set(['salesmen:view', 'sales:view', 'sales:create', 'customers:view', 'customers:create', 'recovery:view', 'recovery:create']),
  };

  let activeCtx: TenantContext = adminCtx;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const mode = (req.headers['x-test-role'] as string) || 'ADMIN';
    if (mode === 'DISTRIBUTOR') activeCtx = distCtx;
    else if (mode === 'SALESMAN') activeCtx = salesmanCtx;
    else activeCtx = adminCtx;
    (req as AuthRequest).tenant = activeCtx;
    next();
  });
  app.use('/api/v1', distributorPortalRoutes);
  app.use('/api/v1', mobileSalesmanRoutes);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as any;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    console.log('1. Testing Distributor Portal Overview, Statement, Invoice & Performance...');
    const ov = await httpReq(baseUrl, 'GET', `/api/v1/portal/distributor/overview?distributorId=${dist1.id}`, undefined, { 'x-test-role': 'DISTRIBUTOR' });
    assert(ov.status === 200, `Portal overview failed: ${JSON.stringify(ov.json)}`);
    assert(ov.json.distributor?.id === dist1.id, 'Expected active distributor');
    assert(ov.json.creditSummary && typeof ov.json.creditSummary.availableCredit === 'number', 'Expected creditSummary');
    assert(Array.isArray(ov.json.outstandingAlerts), 'Expected outstandingAlerts');
    assert(Array.isArray(ov.json.orderTracking), 'Expected orderTracking');
    assert(Array.isArray(ov.json.eligibleSchemes), 'Expected eligibleSchemes');
    assert(ov.json.performanceReport?.summary, 'Expected performanceReport');

    if (otherDist) {
      const crossDist = await httpReq(baseUrl, 'GET', `/api/v1/portal/distributor/overview?distributorId=${otherDist.id}`, undefined, { 'x-test-role': 'DISTRIBUTOR' });
      assert(crossDist.status === 403, `Expected 403 for cross-distributor overview, got ${crossDist.status}`);
    }

    const stmt = await httpReq(baseUrl, 'GET', `/api/v1/portal/distributor/statement?distributorId=${dist1.id}`, undefined, { 'x-test-role': 'DISTRIBUTOR' });
    assert(stmt.status === 200 && Array.isArray(stmt.json.entries), 'Expected AR statement');

    if (inv) {
      const invDet = await httpReq(baseUrl, 'GET', `/api/v1/portal/distributor/invoices/${inv.id}`, undefined, { 'x-test-role': 'DISTRIBUTOR' });
      assert(invDet.status === 200 && invDet.json.invoice?.id === inv.id && Array.isArray(invDet.json.items), 'Expected downloadable invoice detail');
    }

    console.log('2. Testing Online Payment Gateway Initiate, Tamper Rejection, Capture & Replay...');
    const balBeforeGw = Number((await db.select().from(distributors).where(eq(distributors.id, dist1.id)))[0].currentBalance);
    const gwIdem = `TEST-GW-${Date.now()}`;
    const initRes = await httpReq(
      baseUrl,
      'POST',
      '/api/v1/portal/distributor/payments/gateway/initiate',
      {
        distributorId: dist1.id,
        gatewayProvider: 'JAZZCASH',
        amount: 2500,
        depositAccountId: bankAcc.id,
        idempotencyKey: gwIdem,
      },
      { 'x-test-role': 'DISTRIBUTOR' }
    );
    assert(initRes.status === 201, `Gateway initiate failed: ${JSON.stringify(initRes.json)}`);
    const { merchantRef, signature } = initRes.json.checkoutSession;

    // Tampered signature must be 403
    const badSigRes = await httpReq(
      baseUrl,
      'POST',
      '/api/v1/portal/distributor/payments/gateway/confirm',
      {
        merchantRef,
        gatewaySignature: '0'.repeat(64),
        gatewayTransactionRef: 'TXN-FAKE',
        gatewayStatus: 'SUCCESS',
      },
      { 'x-test-role': 'DISTRIBUTOR' }
    );
    assert(badSigRes.status === 403, `Expected 403 for invalid gateway signature, got ${badSigRes.status}`);

    // Valid capture
    const capRes = await httpReq(
      baseUrl,
      'POST',
      '/api/v1/portal/distributor/payments/gateway/confirm',
      {
        merchantRef,
        gatewaySignature: signature,
        gatewayTransactionRef: `JC-${Date.now()}`,
        gatewayStatus: 'SUCCESS',
      },
      { 'x-test-role': 'DISTRIBUTOR' }
    );
    assert(capRes.status === 200 && capRes.json.payment?.status === 'CAPTURED', `Capture failed: ${JSON.stringify(capRes.json)}`);
    const jeLinesGw = await db.select().from(journalEntryLines).where(eq(journalEntryLines.journalEntryId, capRes.json.journalEntry.id));
    const drSum = jeLinesGw.reduce((s, l) => s + Number(l.debit), 0);
    const crSum = jeLinesGw.reduce((s, l) => s + Number(l.credit), 0);
    assert(Math.abs(drSum - 2500) < 0.01 && Math.abs(crSum - 2500) < 0.01, 'Gateway GL RV entry must balance at 2500');

    const balAfterGw = Number((await db.select().from(distributors).where(eq(distributors.id, dist1.id)))[0].currentBalance);
    assert(Math.abs((balBeforeGw - balAfterGw) - 2500) < 0.01, 'Distributor balance must drop by 2500 after gateway capture');

    // Replay must deduplicate without double-posting
    const replayRes = await httpReq(
      baseUrl,
      'POST',
      '/api/v1/portal/distributor/payments/gateway/confirm',
      {
        merchantRef,
        gatewaySignature: signature,
        gatewayTransactionRef: `JC-REPLAY`,
        gatewayStatus: 'SUCCESS',
      },
      { 'x-test-role': 'DISTRIBUTOR' }
    );
    assert(replayRes.status === 200 && replayRes.json.deduplicated === true, 'Replay capture must deduplicate');

    console.log('3. Testing IBFT Proof Upload, Self-Verify Block & Finance Verification...');
    const ibftTid = `TID-${Date.now()}`;
    const ibftRes = await httpReq(
      baseUrl,
      'POST',
      '/api/v1/portal/distributor/payments/ibft',
      {
        distributorId: dist1.id,
        depositAccountId: bankAcc.id,
        bankName: 'Meezan Bank',
        senderAccountTitle: dist1.businessName,
        senderAccountNo: '010203040506',
        ibftTransactionId: ibftTid,
        transferDate: new Date().toISOString().slice(0, 10),
        amount: 3500,
        proofFileName: 'slip.png',
        proofMimeType: 'image/png',
        proofDataBase64: Buffer.from('fake-png-receipt-bytes').toString('base64'),
        idempotencyKey: `IBFT-IDEM-${Date.now()}`,
      },
      { 'x-test-role': 'DISTRIBUTOR' }
    );
    assert(ibftRes.status === 201 && ibftRes.json.payment?.status === 'PENDING_VERIFICATION', `IBFT upload failed: ${JSON.stringify(ibftRes.json)}`);
    const ibftPayId = ibftRes.json.payment.id;

    // Duplicate TID rejected
    const dupTidRes = await httpReq(
      baseUrl,
      'POST',
      '/api/v1/portal/distributor/payments/ibft',
      {
        distributorId: dist1.id,
        bankName: 'Meezan Bank',
        senderAccountTitle: dist1.businessName,
        senderAccountNo: '010203040506',
        ibftTransactionId: ibftTid,
        transferDate: new Date().toISOString().slice(0, 10),
        amount: 3500,
        proofUrl: 'https://example.com/receipt.png',
        idempotencyKey: `IBFT-IDEM-2-${Date.now()}`,
      },
      { 'x-test-role': 'DISTRIBUTOR' }
    );
    assert(dupTidRes.status === 409, `Expected 409 for duplicate IBFT TID, got ${dupTidRes.status}`);

    // Distributor cannot self-verify
    const selfVerify = await httpReq(
      baseUrl,
      'POST',
      `/api/v1/portal/distributor/payments/${ibftPayId}/verify`,
      { action: 'APPROVE' },
      { 'x-test-role': 'DISTRIBUTOR' }
    );
    assert(selfVerify.status === 403, `Expected 403 when distributor tries to verify IBFT, got ${selfVerify.status}`);

    // Finance approves IBFT
    const finVerify = await httpReq(
      baseUrl,
      'POST',
      `/api/v1/portal/distributor/payments/${ibftPayId}/verify`,
      { action: 'APPROVE', verificationNotes: 'Cleared in Meezan statement' },
      { 'x-test-role': 'ADMIN' }
    );
    assert(finVerify.status === 200 && finVerify.json.payment?.status === 'VERIFIED', `Finance IBFT verify failed: ${JSON.stringify(finVerify.json)}`);

    console.log('4. Testing Portal Scheme Claim & Return Request...');
    if (scheme) {
      const schClaim = await httpReq(
        baseUrl,
        'POST',
        '/api/v1/portal/distributor/scheme-claims',
        {
          distributorId: dist1.id,
          tradeSchemeId: scheme.id,
          preferredSettlementMode: 'CREDIT_NOTE',
          reason: 'Quarterly Q4 volume bonus claim',
          idempotencyKey: `CLM-${Date.now()}`,
          items: [{ productId: prod.id, claimedQty: 2 }],
        },
        { 'x-test-role': 'DISTRIBUTOR' }
      );
      assert(schClaim.status === 201 && schClaim.json.claim?.status === 'REGISTERED', `Scheme claim failed: ${JSON.stringify(schClaim.json)}`);
    }

    if (batch) {
      const retReq = await httpReq(
        baseUrl,
        'POST',
        '/api/v1/portal/distributor/returns',
        {
          distributorId: dist1.id,
          returnType: 'DAMAGED_CLAIM',
          warehouseId: wh.id,
          disposition: 'QUARANTINE_DAMAGED',
          reason: 'Transit carton crushing detected',
          items: [{ productId: prod.id, batchId: batch.id, qty: 1 }],
        },
        { 'x-test-role': 'DISTRIBUTOR' }
      );
      assert(retReq.status === 201 && retReq.json.status === 'PENDING', `Return request failed: ${JSON.stringify(retReq.json)}`);
    }

    console.log('5. Testing Android Salesman Sync Bundle, Catalogue/Prices/Schemes & GPS...');
    const bundle = await httpReq(baseUrl, 'GET', '/api/v1/mobile/salesman/sync-bundle', undefined, { 'x-test-role': 'ADMIN' });
    assert(bundle.status === 200 && bundle.json.catalogueVersion && Array.isArray(bundle.json.priceLists), 'Expected enriched mobile sync-bundle');

    const [catRes, prcRes, schRes] = await Promise.all([
      httpReq(baseUrl, 'GET', '/api/v1/mobile/salesman/catalogue', undefined, { 'x-test-role': 'ADMIN' }),
      httpReq(baseUrl, 'GET', '/api/v1/mobile/salesman/prices', undefined, { 'x-test-role': 'ADMIN' }),
      httpReq(baseUrl, 'GET', '/api/v1/mobile/salesman/schemes', undefined, { 'x-test-role': 'ADMIN' }),
    ]);
    assert(catRes.status === 200 && prcRes.status === 200 && schRes.status === 200, 'Expected catalogue, prices, schemes endpoints to return 200');

    // Mock GPS rejected
    const mockGps = await httpReq(
      baseUrl,
      'POST',
      `/api/v1/mobile/salesman/customers/${cust.id}/gps`,
      { salesmanId: sm1.sm.id, gpsLat: 31.5204, gpsLng: 74.3587, isMockGps: true },
      { 'x-test-role': 'ADMIN' }
    );
    assert(mockGps.status === 400, `Expected 400 for mock GPS, got ${mockGps.status}`);

    // Real GPS capture
    const validGps = await httpReq(
      baseUrl,
      'POST',
      `/api/v1/mobile/salesman/customers/${cust.id}/gps`,
      { salesmanId: sm1.sm.id, gpsLat: 31.5204, gpsLng: 74.3587, forceUpdate: true },
      { 'x-test-role': 'ADMIN' }
    );
    assert(validGps.status === 200 && validGps.json.status === 'SYNCED', `Valid GPS failed: ${JSON.stringify(validGps.json)}`);

    if (otherSm && sm1.emp.userId) {
      const crossSm = await httpReq(
        baseUrl,
        'POST',
        '/api/v1/mobile/salesman/batch-sync',
        { syncBatchId: `CROSS-${Date.now()}`, visits: [], breadcrumbs: [], orders: [], collections: [], customerGpsUpdates: [{ customerId: cust.id, salesmanId: otherSm.sm.id, gpsLat: 31.5, gpsLng: 74.3 }] },
        { 'x-test-role': 'SALESMAN' }
      );
      assert(crossSm.status === 403, `Expected 403 when salesman submits for another salesman, got ${crossSm.status}`);
    }

    console.log('6. Testing Unified Batch Sync: Tampered Calculation Override, Conflict Handling & Automatic Retry...');
    const batchId = `BATCH-E2E-${Date.now()}`;
    const orderIdem = `MOB-ORD-${Date.now()}`;
    const colIdem = `MOB-COL-${Date.now()}`;
    const visitIdem = `MOB-VIS-${Date.now()}`;

    // Conflict when REJECT_ON_MISMATCH detects client expected total tampered to Rs. 5
    const conflictBatch = await httpReq(
      baseUrl,
      'POST',
      '/api/v1/mobile/salesman/batch-sync',
      {
        syncBatchId: `CONF-${Date.now()}`,
        conflictPolicy: 'REJECT_ON_MISMATCH',
        orders: [
          {
            idempotencyKey: `CONF-ORD-${Date.now()}`,
            salesmanId: sm1.sm.id,
            customerId: cust.id,
            branchId: sm1.sm.branchId,
            warehouseId: wh.id,
            saleType: 'CASH',
            clientExpectedNetTotal: 5.0,
            items: [{ productId: prod.id, unitId: prod.baseUnitId, qty: 2, unitPrice: Number(prod.retailPrice || prod.tradePrice || 100) }],
          },
        ],
      },
      { 'x-test-role': 'ADMIN' }
    );
    assert(conflictBatch.status === 200 && conflictBatch.json.ordersConflict === 1, `Expected price/total conflict detection, got ${JSON.stringify(conflictBatch.json)}`);

    // Full multi-entity batch sync (visit + breadcrumb + server-authoritative order + collection)
    const batchRes = await httpReq(
      baseUrl,
      'POST',
      '/api/v1/mobile/salesman/batch-sync',
      {
        syncBatchId: batchId,
        deviceId: 'PIXEL-9-TEST',
        appVersion: '2.4.0',
        conflictPolicy: 'SERVER_AUTHORITATIVE',
        visits: [
          {
            idempotencyKey: visitIdem,
            salesmanId: sm1.sm.id,
            customerId: cust.id,
            checkInAt: new Date().toISOString(),
            gpsLat: 31.5204,
            gpsLng: 74.3587,
            isProductive: true,
            visitOutcome: 'ORDER_BOOKED',
          },
        ],
        breadcrumbs: [
          { salesmanId: sm1.sm.id, gpsLat: 31.521, gpsLng: 74.359, recordedAt: new Date().toISOString() },
        ],
        orders: [
          {
            idempotencyKey: orderIdem,
            salesmanId: sm1.sm.id,
            customerId: cust.id,
            branchId: sm1.sm.branchId,
            warehouseId: wh.id,
            saleType: 'CASH',
            clientExpectedNetTotal: 1.0, // Tampered client total must be ignored by server!
            items: [{ productId: prod.id, unitId: prod.baseUnitId, qty: 2 }],
          },
        ],
        collections: [
          {
            idempotencyKey: colIdem,
            salesmanId: sm1.sm.id,
            customerId: cust.id,
            accountId: bankAcc.id,
            paymentMethod: 'CASH',
            amount: 1200,
            receiptDate: new Date().toISOString().slice(0, 10),
          },
        ],
      },
      { 'x-test-role': 'ADMIN' }
    );
    assert(
      batchRes.status === 200 &&
        batchRes.json.visitsSynced === 1 &&
        batchRes.json.ordersSynced === 1 &&
        batchRes.json.collectionsSynced === 1,
      `Unified batch sync failed: ${JSON.stringify(batchRes.json)}`
    );

    const [syncedOrder] = await db.select().from(salesOrders).where(eq(salesOrders.idempotencyKey, orderIdem));
    assert(syncedOrder && Number(syncedOrder.netTotal) > 10, `Server must calculate true netTotal, got ${syncedOrder?.netTotal}`);

    // Automatic retry with same syncBatchId must deduplicate safely & increment retryCount
    const retryRes = await httpReq(
      baseUrl,
      'POST',
      '/api/v1/mobile/salesman/batch-sync',
      {
        syncBatchId: batchId,
        orders: [{ idempotencyKey: orderIdem, salesmanId: sm1.sm.id, customerId: cust.id, branchId: sm1.sm.branchId, warehouseId: wh.id, saleType: 'CASH', items: [{ productId: prod.id, unitId: prod.baseUnitId, qty: 2 }] }],
      },
      { 'x-test-role': 'ADMIN' }
    );
    assert(retryRes.status === 200 && retryRes.json.batchDeduplicated === true && retryRes.json.retryCount >= 1, `Expected idempotent batch retry handling: ${JSON.stringify(retryRes.json)}`);

    const logsRes = await httpReq(baseUrl, 'GET', '/api/v1/mobile/salesman/sync-logs', undefined, { 'x-test-role': 'ADMIN' });
    assert(logsRes.status === 200 && Array.isArray(logsRes.json) && logsRes.json.some((l: any) => l.syncBatchId === batchId), 'Expected persistent sync log in DB');

    const [targetsRes, dailyRes] = await Promise.all([
      httpReq(baseUrl, 'GET', '/api/v1/mobile/salesman/targets', undefined, { 'x-test-role': 'ADMIN' }),
      httpReq(baseUrl, 'GET', '/api/v1/mobile/salesman/reports/daily', undefined, { 'x-test-role': 'ADMIN' }),
    ]);
    assert(targetsRes.status === 200 && Array.isArray(targetsRes.json), 'Expected targets array');
    assert(dailyRes.status === 200 && typeof dailyRes.json.breadcrumbsCount === 'number', 'Expected enriched daily report');

    console.log('ALL DISTRIBUTOR PORTAL & ANDROID SALESMAN API E2E CHECKS PASSED!');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await appPool.end();
  }
}

run().catch((err) => {
  console.error('E2E Test failed:', err);
  process.exit(1);
});
