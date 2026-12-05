import * as dotenv from 'dotenv';
dotenv.config();

import express from 'express';
import http from 'http';
import crypto from 'crypto';
import pg from 'pg';
import { and, eq } from 'drizzle-orm';
import { db } from '../src/db/index.ts';
import {
  accounts,
  branches,
  companies,
  customers,
  distributors,
  inventoryBalances,
  permissions,
  productUnits,
  products,
  rolePermissions,
  roles,
  salesInvoices,
  secondaryInvoices,
  stockBatches,
  tradeSchemes,
  users,
  warehouses,
} from '../src/db/schema.ts';
import { syncModulePermissions } from '../src/db/seed.ts';
import { AuthRequest, TenantContext } from '../src/middleware/auth.ts';
import claimsRoutes from '../src/server/routes/claims.routes.ts';

const { Pool } = pg;
const pool = new Pool({
  host: process.env.SQL_HOST,
  user: process.env.SQL_ADMIN_USER,
  password: process.env.SQL_ADMIN_PASSWORD,
  database: process.env.SQL_DB_NAME,
  ssl: false,
});

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(`ASSERTION FAILED: ${message}`);
}

async function httpReq(
  baseUrl: string,
  method: string,
  path: string,
  body?: any,
  roleOverride?: string,
  headersOverride?: Record<string, string>
) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(roleOverride ? { 'x-test-role': roleOverride } : {}),
      ...(headersOverride || {}),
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
  return { status: res.status, json, headers: res.headers, rawText: text };
}

async function main() {
  console.log('=== STARTING ENTERPRISE CLAIMS & SETTLEMENT END-TO-END TEST SUITE ===');

  // 1. Sync RBAC Permissions & Verify All 13 Roles
  await syncModulePermissions();

  const permRows = await db.select().from(permissions).where(eq(permissions.moduleKey, 'claims'));
  assert(permRows.length === 8, `Expected 8 claims permissions, found ${permRows.length}`);

  const roleRows = await db.select().from(roles);
  const roleByCode = new Map(roleRows.map((r) => [r.code, r]));
  const rpRows = await db.select().from(rolePermissions);

  const permById = new Map(permRows.map((p) => [p.id, `${p.moduleKey}:${p.actionKey}`]));
  const rolePermMap = new Map<string, Set<string>>();
  for (const rp of rpRows) {
    const key = permById.get(rp.permissionId);
    if (!key) continue;
    if (!rolePermMap.has(rp.roleId)) rolePermMap.set(rp.roleId, new Set());
    rolePermMap.get(rp.roleId)!.add(key);
  }

  const expectedMatrix: Record<string, string[]> = {
    SUPER_ADMIN: ['view', 'create', 'edit', 'delete', 'approve', 'reject', 'export', 'print'],
    GROUP_ADMIN: ['view', 'create', 'edit', 'delete', 'approve', 'reject', 'export', 'print'],
    COMPANY_ADMIN: ['view', 'create', 'edit', 'delete', 'approve', 'reject', 'export', 'print'],
    GENERAL_MANAGER: ['view', 'approve', 'reject', 'export', 'print'],
    REGIONAL_MANAGER: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
    BRANCH_MANAGER: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
    WAREHOUSE_MANAGER: ['view', 'edit', 'export'],
    SALES_MANAGER: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
    PURCHASE_MANAGER: [],
    ACCOUNTANT: ['view', 'edit', 'approve', 'export', 'print'],
    SALESMAN: ['view', 'create'],
    DISTRIBUTOR: ['view', 'create'],
    CUSTOMER: ['view', 'create'],
  };

  for (const [roleCode, actions] of Object.entries(expectedMatrix)) {
    const r = roleByCode.get(roleCode);
    assert(r, `Role ${roleCode} missing`);
    const actual = rolePermMap.get(r.id) || new Set<string>();
    assert(actual.size === actions.length, `${roleCode} expected ${actions.length} claims perms, got ${actual.size}`);
    for (const a of actions) {
      assert(actual.has(`claims:${a}`), `${roleCode} missing claims:${a}`);
    }
  }
  console.log('[PASS] RBAC claims permissions verified across all 13 ERP roles');

  // Load seed baseline entities
  const [comp] = await db.select().from(companies).where(eq(companies.code, 'CRESCENT-FMCG')).limit(1);
  assert(comp, 'CRESCENT-FMCG company missing');
  const [branch] = await db.select().from(branches).where(eq(branches.companyId, comp.id)).limit(1);
  assert(branch, 'Branch missing');
  const [user] = await db.select().from(users).limit(1);
  assert(user, 'User missing');
  const [unitPcs] = await db.select().from(productUnits).where(and(eq(productUnits.companyId, comp.id), eq(productUnits.isBaseUnit, true))).limit(1);
  assert(unitPcs, 'Base unit missing');
  const [cashBankAcc] = await db.select().from(accounts).where(and(eq(accounts.companyId, comp.id), eq(accounts.accountType, 'ASSET'), eq(accounts.isPostable, true))).limit(1);
  assert(cashBankAcc, 'Postable ASSET account missing');

  const suffix = Date.now().toString().slice(-6);
  const createdClaimIds: string[] = [];
  const createdBatchIds: string[] = [];
  let testWhId: string | null = null;
  let testProdId: string | null = null;
  let testExpProdId: string | null = null;
  let testDist1Id: string | null = null;
  let testDist2Id: string | null = null;
  let testCust1Id: string | null = null;
  let testPrimaryInvId: string | null = null;
  let testSecondaryInvId: string | null = null;
  let testSchemeId: string | null = null;
  let siblingBranchId: string | null = null;
  let alienCompanyId: string | null = null;
  let alienBranchId: string | null = null;
  let server: http.Server | null = null;

  try {
    // Seed isolated test records inside CRESCENT-FMCG
    const [wh] = await db
      .insert(warehouses)
      .values({
        companyId: comp.id,
        branchId: branch.id,
        name: `Test Claims WH ${suffix}`,
        code: `WH-CLM-${suffix}`,
        warehouseType: 'MAIN',
        address: 'Claims Test Block',
      })
      .returning();
    testWhId = wh.id;

    const [prod] = await db
      .insert(products)
      .values({
        companyId: comp.id,
        baseUnitId: unitPcs.id,
        sku: `CLM-SKU-${suffix}`,
        name: `Claims Test Juice Pack ${suffix}`,
        purchasePrice: '100.0000',
        tradePrice: '150.0000',
        distributorPrice: '140.0000',
        wholesalePrice: '155.0000',
        retailPrice: '170.0000',
        mrp: '180.0000',
        minSellingPrice: '120.0000',
        gstRate: '18.00',
        createdBy: user.id,
      })
      .returning();
    testProdId = prod.id;

    const [expProd] = await db
      .insert(products)
      .values({
        companyId: comp.id,
        baseUnitId: unitPcs.id,
        sku: `CLM-EXP-${suffix}`,
        name: `Claims Expired Stock SKU ${suffix}`,
        purchasePrice: '50.0000',
        tradePrice: '80.0000',
        distributorPrice: '75.0000',
        wholesalePrice: '85.0000',
        retailPrice: '90.0000',
        mrp: '100.0000',
        minSellingPrice: '60.0000',
        gstRate: '18.00',
        createdBy: user.id,
      })
      .returning();
    testExpProdId = expProd.id;

    // Seed non-expired FEFO batch for prod (100 units @ Rs.100 cost)
    const [validBatch] = await db
      .insert(stockBatches)
      .values({
        companyId: comp.id,
        warehouseId: wh.id,
        productId: prod.id,
        batchNumber: `BATCH-VAL-${suffix}`,
        expiryDate: '2029-12-31',
        unitCost: '100.0000',
      })
      .returning();
    createdBatchIds.push(validBatch.id);

    await db.insert(inventoryBalances).values({
      companyId: comp.id,
      warehouseId: wh.id,
      productId: prod.id,
      batchId: validBatch.id,
      availableQty: '100.000',
      reservedQty: '0.000',
      damagedQty: '0.000',
      weightedAvgCost: '100.0000',
    });

    // Seed ONLY expired batch for expProd (50 units expired in 2023)
    const [expBatch] = await db
      .insert(stockBatches)
      .values({
        companyId: comp.id,
        warehouseId: wh.id,
        productId: expProd.id,
        batchNumber: `BATCH-EXP-${suffix}`,
        expiryDate: '2023-01-15',
        unitCost: '50.0000',
      })
      .returning();
    createdBatchIds.push(expBatch.id);

    await db.insert(inventoryBalances).values({
      companyId: comp.id,
      warehouseId: wh.id,
      productId: expProd.id,
      batchId: expBatch.id,
      availableQty: '50.000',
      reservedQty: '0.000',
      damagedQty: '0.000',
      weightedAvgCost: '50.0000',
    });

    const [dist1] = await db
      .insert(distributors)
      .values({
        companyId: comp.id,
        branchId: branch.id,
        code: `DIST-CLM1-${suffix}`,
        businessName: `Test Claims Dist 1 ${suffix}`,
        ownerName: 'Tariq Mahmood',
        cnic: '35202-1234567-1',
        phone: '+923001112233',
        city: 'Lahore',
        currentBalance: '50000.00',
        creditLimit: '500000.00',
      })
      .returning();
    testDist1Id = dist1.id;

    const [dist2] = await db
      .insert(distributors)
      .values({
        companyId: comp.id,
        branchId: branch.id,
        code: `DIST-CLM2-${suffix}`,
        businessName: `Test Claims Dist 2 ${suffix}`,
        ownerName: 'Kamran Ali',
        cnic: '42101-7654321-1',
        phone: '+923004445566',
        city: 'Karachi',
        currentBalance: '20000.00',
        creditLimit: '500000.00',
      })
      .returning();
    testDist2Id = dist2.id;

    const [cust1] = await db
      .insert(customers)
      .values({
        companyId: comp.id,
        branchId: branch.id,
        distributorId: dist1.id,
        code: `CUST-CLM-${suffix}`,
        shopName: `Test Retailer Kiryana ${suffix}`,
        ownerName: 'Haji Akram',
        phone: '+923007778899',
        city: 'Lahore',
        province: 'Punjab',
        currentBalance: '12000.00',
        secondaryBalance: '8000.00',
      })
      .returning();
    testCust1Id = cust1.id;

    const [pInv] = await db
      .insert(salesInvoices)
      .values({
        companyId: comp.id,
        branchId: branch.id,
        warehouseId: wh.id,
        invoiceNumber: `PINV-CLM-${suffix}`,
        invoiceDate: new Date().toISOString().slice(0, 10),
        distributorId: dist1.id,
        subtotal: '10000.00',
        netTotal: '10000.00',
        paidAmount: '0.00',
        status: 'POSTED',
        createdBy: user.id,
      })
      .returning();
    testPrimaryInvId = pInv.id;

    const [sInv] = await db
      .insert(secondaryInvoices)
      .values({
        companyId: comp.id,
        branchId: branch.id,
        invoiceNumber: `SINV-CLM-${suffix}`,
        invoiceDate: new Date().toISOString().slice(0, 10),
        distributorId: dist1.id,
        customerId: cust1.id,
        subtotal: '5000.00',
        netTotal: '5000.00',
        paidAmount: '0.00',
        status: 'POSTED',
        createdBy: user.id,
      })
      .returning();
    testSecondaryInvId = sInv.id;

    const [sch] = await db
      .insert(tradeSchemes)
      .values({
        companyId: comp.id,
        schemeCode: `SCH-CLM-${suffix}`,
        name: `Test Eid Promo Scheme ${suffix}`,
        schemeType: 'PERCENTAGE_DISCOUNT',
        discountPercent: '5.00',
        startDate: '2025-01-01',
        endDate: '2030-12-31',
        status: 'APPROVED',
        createdBy: user.id,
      })
      .returning();
    testSchemeId = sch.id;

    // Sibling branch and alien company for tenant/branch isolation tests
    const [sibBr] = await db
      .insert(branches)
      .values({
        companyId: comp.id,
        code: `SIB-CLM-${suffix}`,
        name: `Sibling Branch ${suffix}`,
        city: 'Multan',
        province: 'Punjab',
      })
      .returning();
    siblingBranchId = sibBr.id;

    const [alienCo] = await db
      .insert(companies)
      .values({
        organizationId: comp.organizationId,
        code: `ALIEN-CLM-${suffix}`,
        name: `Alien Corp ${suffix}`,
        legalName: `Alien Corp (Pvt) Ltd ${suffix}`,
      })
      .returning();
    alienCompanyId = alienCo.id;

    const [alienBr] = await db
      .insert(branches)
      .values({
        companyId: alienCo.id,
        code: `ALIEN-BR-${suffix}`,
        name: `Alien Branch ${suffix}`,
        city: 'Quetta',
        province: 'Balochistan',
      })
      .returning();
    alienBranchId = alienBr.id;

    // Spin up in-process Express server injecting real DB role permissions
    const app = express();
    app.use(express.json({ limit: '2mb' }));
    app.use((req: AuthRequest, _res, next) => {
      const roleCode = String(req.headers['x-test-role'] || 'COMPANY_ADMIN');
      const rObj = roleByCode.get(roleCode);
      const perms = rObj ? rolePermMap.get(rObj.id) || new Set<string>() : new Set<string>();
      const scopeCompany = String(req.headers['x-test-company'] || comp.id);
      const scopeBranch = req.headers['x-test-branch'] ? String(req.headers['x-test-branch']) : branch.id;
      const scopeDist = req.headers['x-test-distributor'] ? String(req.headers['x-test-distributor']) : null;

      req.tenant = {
        userId: user.id,
        uid: user.uid,
        email: user.email,
        fullName: user.fullName,
        companyId: scopeCompany,
        companyName: comp.name,
        branchId: scopeBranch,
        distributorId: scopeDist,
        roleId: rObj?.id || '',
        roleCode,
        roleName: roleCode,
        hierarchyLevel: rObj?.hierarchyLevel ?? 2,
        isSuperAdmin: roleCode === 'SUPER_ADMIN',
        permissions: perms,
      } as TenantContext;
      next();
    });
    app.use('/api/v1', claimsRoutes);

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server!.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;

    // -------------------------------------------------------------------------
    // TEST A: Register primary claim with attachment & verify all 9 claim types
    // -------------------------------------------------------------------------
    const samplePngB64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const customRef = `CLM-TST-${suffix}-1`;

    const c1Res = await httpReq(baseUrl, 'POST', '/claims', {
      claimNumber: customRef,
      claimType: 'DAMAGED_GOODS',
      partyType: 'DISTRIBUTOR',
      distributorId: testDist1Id,
      branchId: branch.id,
      warehouseId: testWhId,
      invoiceSource: 'PRIMARY_INVOICE',
      salesInvoiceId: testPrimaryInvId,
      claimDate: '2026-10-01', // 60+ day aging check depending on today
      preferredSettlementMode: 'CREDIT_NOTE',
      reason: 'Cartons damaged by transit rain leak',
      idempotencyKey: `idem-reg-1-${suffix}`,
      items: [
        {
          productId: testProdId,
          unitId: unitPcs.id,
          batchId: validBatch.id,
          claimedQty: 10,
          unitPrice: 1000, // Rs. 10,000 total
          disposition: 'QUARANTINE_DAMAGED',
        },
      ],
      attachments: [
        {
          fileName: 'damaged_box.png',
          mimeType: 'image/png',
          attachmentCategory: 'PHOTO_EVIDENCE',
          dataBase64: samplePngB64,
        },
      ],
    });
    assert(c1Res.status === 201, `Claim 1 registration failed (${c1Res.status}): ${JSON.stringify(c1Res.json)}`);
    createdClaimIds.push(c1Res.json.id);
    assert(c1Res.json.claimNumber === customRef, 'Custom claim number mismatch');
    assert(Number(c1Res.json.claimedAmount) === 10000, 'Claimed amount mismatch');

    // Business Rule 1: Duplicate claimNumber must return 409 Conflict
    const dupRefRes = await httpReq(baseUrl, 'POST', '/claims', {
      claimNumber: customRef,
      claimType: 'DAMAGED_GOODS',
      partyType: 'DISTRIBUTOR',
      distributorId: testDist1Id,
      branchId: branch.id,
      reason: 'Duplicate ref number attempt',
      items: [{ productId: testProdId, unitId: unitPcs.id, claimedQty: 1, unitPrice: 100 }],
    });
    assert(dupRefRes.status === 409, `Expected 409 on duplicate claimNumber, got ${dupRefRes.status}`);

    // Idempotency replay on claim registration returns 200 without new row
    const idemRegRes = await httpReq(baseUrl, 'POST', '/claims', {
      claimType: 'DAMAGED_GOODS',
      partyType: 'DISTRIBUTOR',
      distributorId: testDist1Id,
      branchId: branch.id,
      reason: 'Replay',
      idempotencyKey: `idem-reg-1-${suffix}`,
      items: [{ productId: testProdId, unitId: unitPcs.id, claimedQty: 1, unitPrice: 100 }],
    });
    assert(idemRegRes.status === 200 && idemRegRes.json.id === c1Res.json.id, 'Claim registration idempotency failed');
    console.log('[PASS] Rule 1 unique reference number (409 duplicate) & registration idempotency verified');

    // -------------------------------------------------------------------------
    // TEST B: Business Rule 2 (Invoice Linkage) & All 9 Claim Types
    // -------------------------------------------------------------------------
    for (const mandatoryType of ['SHORT_SUPPLY', 'SALES_RETURN', 'PRICING_DIFFERENCE'] as const) {
      const noInvRes = await httpReq(baseUrl, 'POST', '/claims', {
        claimType: mandatoryType,
        partyType: 'DISTRIBUTOR',
        distributorId: testDist1Id,
        branchId: branch.id,
        reason: `Missing invoice for ${mandatoryType}`,
        items: [{ productId: testProdId, unitId: unitPcs.id, claimedQty: 1, unitPrice: 150 }],
      });
      assert(noInvRes.status === 400, `Expected 400 for ${mandatoryType} without invoice, got ${noInvRes.status}`);
    }

    // Wrong party invoice must be rejected 400
    const wrongPartyInvRes = await httpReq(baseUrl, 'POST', '/claims', {
      claimType: 'SHORT_SUPPLY',
      partyType: 'DISTRIBUTOR',
      distributorId: testDist2Id, // dist1's invoice passed for dist2!
      branchId: branch.id,
      salesInvoiceId: testPrimaryInvId,
      reason: 'Cross distributor invoice attempt',
      items: [{ productId: testProdId, unitId: unitPcs.id, claimedQty: 1, unitPrice: 150 }],
    });
    assert(wrongPartyInvRes.status === 400, `Expected 400 for wrong party invoice, got ${wrongPartyInvRes.status}`);

    // Register remaining 8 claim types cleanly (all 9 types covered!)
    const extraTypePayloads = [
      { claimType: 'EXPIRY', partyType: 'DISTRIBUTOR', distributorId: testDist1Id, reason: 'Expired stock claim' },
      { claimType: 'SHORT_SUPPLY', partyType: 'DISTRIBUTOR', distributorId: testDist1Id, salesInvoiceId: testPrimaryInvId, reason: 'Short 2 units' },
      { claimType: 'QUALITY_COMPLAINT', partyType: 'DISTRIBUTOR', distributorId: testDist1Id, reason: 'Seal defect complaint' },
      { claimType: 'DISTRIBUTOR_CLAIM', partyType: 'DISTRIBUTOR', distributorId: testDist1Id, reason: 'Distributor freight claim' },
      { claimType: 'RETAILER_CLAIM', partyType: 'CUSTOMER', customerId: testCust1Id, secondaryInvoiceId: testSecondaryInvId, invoiceSource: 'SECONDARY_INVOICE', reason: 'Retailer secondary claim' },
      { claimType: 'PROMOTIONAL_SCHEME', partyType: 'DISTRIBUTOR', distributorId: testDist1Id, tradeSchemeId: testSchemeId, reason: 'Promo scheme 5% claim' },
      { claimType: 'PRICING_DIFFERENCE', partyType: 'DISTRIBUTOR', distributorId: testDist1Id, salesInvoiceId: testPrimaryInvId, reason: 'Rate difference vs price list' },
      { claimType: 'SALES_RETURN', partyType: 'DISTRIBUTOR', distributorId: testDist1Id, salesInvoiceId: testPrimaryInvId, reason: 'Approved sales return' },
    ];

    const claimByType = new Map<string, any>();
    claimByType.set('DAMAGED_GOODS', c1Res.json);
    for (const p of extraTypePayloads) {
      const res = await httpReq(baseUrl, 'POST', '/claims', {
        ...p,
        branchId: branch.id,
        warehouseId: testWhId,
        items: [{ productId: testProdId, unitId: unitPcs.id, claimedQty: 5, unitPrice: 200 }], // Rs. 1,000 each
      });
      assert(res.status === 201, `Failed registering ${p.claimType} (${res.status}): ${JSON.stringify(res.json)}`);
      createdClaimIds.push(res.json.id);
      claimByType.set(p.claimType, res.json);
    }
    assert(claimByType.size === 9, 'All 9 claim types must be registered');
    console.log('[PASS] Rule 2 invoice linkage validation & all 9 claim types verified');

    // -------------------------------------------------------------------------
    // TEST C: Attachment Binary Fetching & SSRF/XSS Blocking
    // -------------------------------------------------------------------------
    const detail1 = await httpReq(baseUrl, 'GET', `/claims/${c1Res.json.id}`);
    assert(detail1.status === 200 && detail1.json.attachments.length === 1, 'Expected 1 attachment on Claim 1');
    const attFileRes = await fetch(`${baseUrl}/claims/${c1Res.json.id}/attachments/${detail1.json.attachments[0].id}/file`);
    assert(attFileRes.status === 200, `Expected 200 fetching attachment binary, got ${attFileRes.status}`);
    assert(attFileRes.headers.get('content-type') === 'image/png', 'Expected image/png content-type');
    assert(attFileRes.headers.get('x-content-type-options') === 'nosniff', 'Missing nosniff header');
    assert(attFileRes.headers.get('content-security-policy') === 'sandbox', 'Missing CSP sandbox header');

    const badUrlAtt = await httpReq(baseUrl, 'POST', `/claims/${c1Res.json.id}/attachments`, {
      fileName: 'xss.pdf',
      mimeType: 'application/pdf',
      storageUrl: 'javascript:alert(1)',
    });
    assert(badUrlAtt.status === 400, `Expected 400 for javascript: URL, got ${badUrlAtt.status}`);

    const ssrfUrlAtt = await httpReq(baseUrl, 'POST', `/claims/${c1Res.json.id}/attachments`, {
      fileName: 'internal.pdf',
      mimeType: 'application/pdf',
      storageUrl: 'https://localhost:3000/internal',
    });
    assert(ssrfUrlAtt.status === 400, `Expected 400 for localhost URL, got ${ssrfUrlAtt.status}`);

    const svgAtt = await httpReq(baseUrl, 'POST', `/claims/${c1Res.json.id}/attachments`, {
      fileName: 'evil.svg',
      mimeType: 'image/svg+xml',
      dataBase64: Buffer.from('<svg></svg>').toString('base64'),
    });
    assert(svgAtt.status === 400, `Expected 400 for disallowed image/svg+xml MIME, got ${svgAtt.status}`);

    const safeHttpsAtt = await httpReq(baseUrl, 'POST', `/claims/${c1Res.json.id}/attachments`, {
      fileName: 'qc_certificate.pdf',
      mimeType: 'application/pdf',
      attachmentCategory: 'LAB_QC',
      storageUrl: 'https://example.com/qc-report.pdf',
    });
    assert(safeHttpsAtt.status === 201, `Expected 201 for valid HTTPS document link, got ${safeHttpsAtt.status}`);
    console.log('[PASS] Attachment binary serving, headers, MIME allowlist & SSRF/XSS URL guard verified');

    // -------------------------------------------------------------------------
    // TEST D: Rule 3 RBAC Workflow Enforcement & Tenant/Branch/Distributor Isolation
    // -------------------------------------------------------------------------
    const pmOverview = await httpReq(baseUrl, 'GET', '/claims/overview', undefined, 'PURCHASE_MANAGER');
    assert(pmOverview.status === 403, `Expected 403 for PURCHASE_MANAGER, got ${pmOverview.status}`);

    const salesmanVerify = await httpReq(
      baseUrl,
      'POST',
      `/claims/${c1Res.json.id}/verify`,
      { verificationNotes: 'Unauthorized verify' },
      'SALESMAN'
    );
    assert(salesmanVerify.status === 403, `Expected 403 for SALESMAN verify, got ${salesmanVerify.status}`);

    // WAREHOUSE_MANAGER CAN verify physical condition, CANNOT financially approve
    const whVerify = await httpReq(
      baseUrl,
      'POST',
      `/claims/${c1Res.json.id}/verify`,
      { verificationNotes: 'Warehouse QC verified 10 damaged units' },
      'WAREHOUSE_MANAGER'
    );
    assert(whVerify.status === 200 && whVerify.json.status === 'VERIFIED', `WAREHOUSE_MANAGER verify failed: ${whVerify.status}`);

    const whApprove = await httpReq(
      baseUrl,
      'POST',
      `/claims/${c1Res.json.id}/approve`,
      { approvedAmount: 10000 },
      'WAREHOUSE_MANAGER'
    );
    assert(whApprove.status === 403, `Expected 403 for WAREHOUSE_MANAGER approve, got ${whApprove.status}`);

    // Distributor 2 isolation check on Distributor 1's claim
    const dist2Spy = await httpReq(baseUrl, 'GET', `/claims/${c1Res.json.id}`, undefined, 'DISTRIBUTOR', {
      'x-test-distributor': testDist2Id,
    });
    assert(dist2Spy.status === 403, `Expected 403 for cross-distributor spy, got ${dist2Spy.status}`);

    // Sibling branch manager isolation check
    const sibBranchSpy = await httpReq(baseUrl, 'GET', `/claims/${c1Res.json.id}`, undefined, 'BRANCH_MANAGER', {
      'x-test-branch': siblingBranchId,
    });
    assert(sibBranchSpy.status === 403, `Expected 403 for cross-branch spy, got ${sibBranchSpy.status}`);

    // Alien company isolation check
    const alienSpy = await httpReq(baseUrl, 'GET', `/claims/${c1Res.json.id}`, undefined, 'COMPANY_ADMIN', {
      'x-test-company': alienCompanyId,
      'x-test-branch': alienBranchId,
    });
    assert(alienSpy.status === 404, `Expected 404 for cross-company spy, got ${alienSpy.status}`);

    // Reject workflow test on QUALITY_COMPLAINT claim
    const qualClaim = claimByType.get('QUALITY_COMPLAINT');
    const rejRes = await httpReq(
      baseUrl,
      'POST',
      `/claims/${qualClaim.id}/reject`,
      { rejectedReason: 'Batch seal intact; storage temperature exceeded by party' },
      'BRANCH_MANAGER'
    );
    assert(rejRes.status === 200 && rejRes.json.status === 'REJECTED', `Claim rejection failed: ${rejRes.status}`);

    const settleRejRes = await httpReq(
      baseUrl,
      'POST',
      `/claims/${qualClaim.id}/settle`,
      { settlementType: 'CREDIT_NOTE', settledAmount: 1000 },
      'ACCOUNTANT'
    );
    assert(settleRejRes.status === 409, `Expected 409 settling REJECTED claim, got ${settleRejRes.status}`);

    // Approve Claim 1 by ACCOUNTANT
    const appRes = await httpReq(
      baseUrl,
      'POST',
      `/claims/${c1Res.json.id}/approve`,
      { approvedAmount: 10000, approvalNotes: 'Approved full Rs. 10,000' },
      'ACCOUNTANT'
    );
    assert(
      appRes.status === 200 && appRes.json.status === 'APPROVED' && Number(appRes.json.remainingAmount) === 10000,
      `Approval mismatch: ${JSON.stringify(appRes.json)}`
    );
    console.log('[PASS] Rule 3 RBAC, rejection block & multi-tenant/branch/distributor isolation verified');

    // -------------------------------------------------------------------------
    // TEST E: Rule 4 & 5 Partial Settlement (Credit Note) + Idempotency + Replacement Stock + Return Intake
    // -------------------------------------------------------------------------
    // Partial Settlement 1: Rs. 4,000 CREDIT_NOTE
    const settleIdemKey = `settle-cn-1-${suffix}`;
    const part1 = await httpReq(
      baseUrl,
      'POST',
      `/claims/${c1Res.json.id}/settle`,
      {
        settlementType: 'CREDIT_NOTE',
        settledAmount: 4000,
        notes: 'First partial installment via Credit Note',
        idempotencyKey: settleIdemKey,
      },
      'ACCOUNTANT'
    );
    assert(
      part1.status === 201 &&
        part1.json.claim.status === 'PARTIALLY_SETTLED' &&
        Number(part1.json.claim.remainingAmount) === 6000 &&
        part1.json.settlement.creditNoteNumber?.startsWith('CN-CLM-'),
      `Partial settlement 1 failed: ${JSON.stringify(part1.json)}`
    );

    // Check Distributor 1 AR balance dropped from 50,000 -> 46,000
    const [distAfter1] = await db.select().from(distributors).where(eq(distributors.id, testDist1Id));
    assert(Number(distAfter1.currentBalance) === 46000, `Expected dist1 balance 46000, got ${distAfter1.currentBalance}`);

    // Idempotency replay returns 200 and does NOT double-credit
    const part1Replay = await httpReq(
      baseUrl,
      'POST',
      `/claims/${c1Res.json.id}/settle`,
      {
        settlementType: 'CREDIT_NOTE',
        settledAmount: 4000,
        idempotencyKey: settleIdemKey,
      },
      'ACCOUNTANT'
    );
    assert(part1Replay.status === 200 && part1Replay.json.deduplicated === true, 'Settlement idempotency replay failed');
    const [distAfterReplay] = await db.select().from(distributors).where(eq(distributors.id, testDist1Id));
    assert(Number(distAfterReplay.currentBalance) === 46000, 'Balance mutated on idempotency replay!');

    // Over-settlement blocked (remaining = 6000, try 6500 -> 400)
    const overSettle = await httpReq(
      baseUrl,
      'POST',
      `/claims/${c1Res.json.id}/settle`,
      { settlementType: 'CREDIT_NOTE', settledAmount: 6500 },
      'ACCOUNTANT'
    );
    assert(overSettle.status === 400, `Expected 400 on over-settlement, got ${overSettle.status}`);

    // Expired-only product replacement blocked!
    const expClaim = claimByType.get('EXPIRY');
    await httpReq(baseUrl, 'POST', `/claims/${expClaim.id}/approve`, { approvedAmount: 1000 }, 'BRANCH_MANAGER');
    const expReplAttempt = await httpReq(
      baseUrl,
      'POST',
      `/claims/${expClaim.id}/settle`,
      {
        settlementType: 'REPLACEMENT_GOODS',
        settledAmount: 1000,
        replacementWarehouseId: testWhId,
        replacementItems: [{ productId: testExpProdId, unitId: unitPcs.id, qty: 2 }],
      },
      'BRANCH_MANAGER'
    );
    assert(expReplAttempt.status === 400, `Expected 400 when replacing from expired-only batch, got ${expReplAttempt.status}`);

    // Partial/Final Settlement 2 on Claim 1: Rs. 6,000 REPLACEMENT_GOODS (5 units from valid FEFO batch) + receive 4 damaged stock
    const part2 = await httpReq(
      baseUrl,
      'POST',
      `/claims/${c1Res.json.id}/settle`,
      {
        settlementType: 'REPLACEMENT_GOODS',
        settledAmount: 6000,
        replacementWarehouseId: testWhId,
        replacementItems: [{ productId: testProdId, unitId: unitPcs.id, qty: 5 }],
        receiveReturnedStock: true,
        returnWarehouseId: testWhId,
        returnStockItems: [
          {
            productId: testProdId,
            batchNumber: `DMG-IN-${suffix}`,
            qtyBaseUnits: 4,
            disposition: 'QUARANTINE_DAMAGED',
          },
        ],
        notes: 'Final replacement dispatch + damaged stock quarantine',
      },
      'BRANCH_MANAGER'
    );
    assert(
      part2.status === 201 &&
        part2.json.claim.status === 'SETTLED' &&
        Number(part2.json.claim.remainingAmount) === 0 &&
        Number(part2.json.settlement.replacementQtyBase) === 5 &&
        Number(part2.json.settlement.replacementCogs) === 500 &&
        Boolean(part2.json.settlement.returnId),
      `Partial/final replacement settlement failed: ${JSON.stringify(part2.json)}`
    );

    // Check FEFO stock deduction on validBatch: 100 - 5 = 95
    const [balAfterRepl] = await db
      .select()
      .from(inventoryBalances)
      .where(and(eq(inventoryBalances.warehouseId, testWhId), eq(inventoryBalances.batchId, validBatch.id)));
    assert(Number(balAfterRepl.availableQty) === 95, `Expected 95 available after FEFO replacement, got ${balAfterRepl.availableQty}`);

    // Check damaged bucket stock intake = 4
    const dmgRes = await pool.query(
      `SELECT COALESCE(SUM(damaged_qty), 0) AS dmg FROM inventory_balances WHERE warehouse_id = $1 AND product_id = $2`,
      [testWhId, testProdId]
    );
    assert(Number(dmgRes.rows[0].dmg) === 4, `Expected 4 damaged units quarantined, got ${dmgRes.rows[0].dmg}`);

    // Extra settlement on SETTLED claim -> 409
    const afterSettled = await httpReq(
      baseUrl,
      'POST',
      `/claims/${c1Res.json.id}/settle`,
      { settlementType: 'CREDIT_NOTE', settledAmount: 100 },
      'ACCOUNTANT'
    );
    assert(afterSettled.status === 409, `Expected 409 settling SETTLED claim, got ${afterSettled.status}`);
    console.log('[PASS] Partial/final settlement, FEFO replacement, expired-batch block & damaged stock quarantine verified');

    // -------------------------------------------------------------------------
    // TEST F: Secondary Invoice Retailer Claim & Concurrent Double-Settle Race
    // -------------------------------------------------------------------------
    const retClaim = claimByType.get('RETAILER_CLAIM');
    await httpReq(baseUrl, 'POST', `/claims/${retClaim.id}/approve`, { approvedAmount: 1000 }, 'BRANCH_MANAGER');
    const retSettle = await httpReq(
      baseUrl,
      'POST',
      `/claims/${retClaim.id}/settle`,
      { settlementType: 'CREDIT_NOTE', settledAmount: 1000 },
      'BRANCH_MANAGER'
    );
    assert(retSettle.status === 201 && retSettle.json.claim.status === 'SETTLED', 'Secondary retailer claim settlement failed');
    const [custAfterSec] = await db.select().from(customers).where(eq(customers.id, testCust1Id));
    assert(Number(custAfterSec.secondaryBalance) === 7000, `Expected secondaryBalance 7000, got ${custAfterSec.secondaryBalance}`);
    assert(Number(custAfterSec.currentBalance) === 12000, 'Primary customer balance must NOT change on secondary claim!');

    // Concurrent race test on DISTRIBUTOR_CLAIM using BANK_CASH_REFUND
    const distClaim = claimByType.get('DISTRIBUTOR_CLAIM');
    await httpReq(baseUrl, 'POST', `/claims/${distClaim.id}/approve`, { approvedAmount: 1000 }, 'ACCOUNTANT');
    const [race1, race2] = await Promise.all([
      httpReq(
        baseUrl,
        'POST',
        `/claims/${distClaim.id}/settle`,
        {
          settlementType: 'BANK_CASH_REFUND',
          settledAmount: 1000,
          paymentAccountId: cashBankAcc.id,
          idempotencyKey: `race-1-${suffix}`,
        },
        'ACCOUNTANT'
      ),
      httpReq(
        baseUrl,
        'POST',
        `/claims/${distClaim.id}/settle`,
        {
          settlementType: 'BANK_CASH_REFUND',
          settledAmount: 1000,
          paymentAccountId: cashBankAcc.id,
          idempotencyKey: `race-2-${suffix}`,
        },
        'ACCOUNTANT'
      ),
    ]);
    const raceStatuses = [race1.status, race2.status].sort();
    assert(
      raceStatuses[0] === 201 && raceStatuses[1] === 409,
      `Concurrent double-settle race must yield [201, 409], got [${raceStatuses.join(', ')}]`
    );
    console.log('[PASS] Secondary ledger isolation & concurrent double-settlement row-lock race protection verified');

    // -------------------------------------------------------------------------
    // TEST G: Audit History, Notifications, Aging & Settlement Reports, RLS, GL=0
    // -------------------------------------------------------------------------
    const finalDetail = await httpReq(baseUrl, 'GET', `/claims/${c1Res.json.id}`);
    const histActions = finalDetail.json.history.map((h: any) => h.action);
    for (const reqAct of ['REGISTERED', 'ATTACHMENT_ADDED', 'VERIFIED', 'APPROVED', 'PARTIAL_SETTLEMENT', 'FULL_SETTLEMENT']) {
      assert(histActions.includes(reqAct), `Missing claim_history action ${reqAct}`);
    }

    const notifRes = await pool.query(`SELECT COUNT(*)::int AS cnt FROM notifications WHERE entity_type IN ('CLAIM', 'CLAIM_SETTLEMENT') AND company_id = $1`, [comp.id]);
    assert(notifRes.rows[0].cnt >= 5, `Expected >= 5 claim notifications, found ${notifRes.rows[0].cnt}`);

    const repRes = await httpReq(baseUrl, 'GET', '/claims/reports/aging-settlement');
    assert(
      repRes.status === 200 &&
        repRes.json.totals.settledCount >= 4 &&
        Number(repRes.json.totals.totalSettledValue) >= 12000,
      `Settlement report totals mismatch: ${JSON.stringify(repRes.json?.totals)}`
    );

    const ovRes = await httpReq(baseUrl, 'GET', '/claims/overview');
    assert(ovRes.status === 200 && ovRes.json.agingBuckets.length === 5, 'Overview aging buckets missing');

    // PostgreSQL RLS verification across all 5 Claims tables
    const rlsRes = await pool.query(`
      SELECT relname, relrowsecurity, relforcerowsecurity
      FROM pg_class
      WHERE relname IN ('claims', 'claim_items', 'claim_attachments', 'claim_settlements', 'claim_history')
    `);
    assert(rlsRes.rows.length === 5, 'Expected 5 claims tables in pg_class');
    for (const r of rlsRes.rows) {
      assert(r.relrowsecurity && r.relforcerowsecurity, `RLS not strictly forced on ${r.relname}`);
    }

    const glRes = await pool.query(`SELECT COALESCE(SUM(debit - credit), 0) AS diff FROM journal_entry_lines`);
    assert(Number(glRes.rows[0].diff) === 0, `GL unbalanced: ${glRes.rows[0].diff}`);

    const negStock = await pool.query(`SELECT COUNT(*)::int AS cnt FROM inventory_balances WHERE available_qty < 0`);
    assert(negStock.rows[0].cnt === 0, `Negative inventory balance detected: ${negStock.rows[0].cnt}`);

    console.log('[PASS] Audit history, notifications, aging/settlement reports, RLS (5/5), GL=0.00 & non-negative stock verified');
  } finally {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }

    // Deterministic DB cleanup leaving Cloud SQL pristine
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (createdClaimIds.length > 0) {
        await client.query(`DELETE FROM claim_history WHERE claim_id = ANY($1::uuid[])`, [createdClaimIds]);
        await client.query(`DELETE FROM claim_settlements WHERE claim_id = ANY($1::uuid[])`, [createdClaimIds]);
        await client.query(`DELETE FROM claim_attachments WHERE claim_id = ANY($1::uuid[])`, [createdClaimIds]);
        await client.query(`DELETE FROM claim_items WHERE claim_id = ANY($1::uuid[])`, [createdClaimIds]);
        await client.query(
          `DELETE FROM notifications WHERE entity_type = 'CLAIM' AND entity_id = ANY($1::text[])`,
          [createdClaimIds]
        );
        await client.query(
          `DELETE FROM notifications WHERE entity_type = 'CLAIM_SETTLEMENT' AND company_id = $1 AND created_at > NOW() - INTERVAL '10 minutes'`,
          [comp.id]
        );
        const jeRes = await client.query(`SELECT id FROM journal_entries WHERE reference_id = ANY($1::text[])`, [createdClaimIds]);
        const jeIds = jeRes.rows.map((r: any) => r.id);
        if (jeIds.length > 0) {
          await client.query(`DELETE FROM journal_entry_lines WHERE journal_entry_id = ANY($1::uuid[])`, [jeIds]);
          await client.query(`DELETE FROM journal_entries WHERE id = ANY($1::uuid[])`, [jeIds]);
        }
        await client.query(`DELETE FROM secondary_ledger_entries WHERE reference_id = ANY($1::text[])`, [createdClaimIds]);
        await client.query(`DELETE FROM returns WHERE company_id = $1 AND return_number LIKE 'RET-CLM-%' AND created_at > NOW() - INTERVAL '10 minutes'`, [comp.id]);
        await client.query(`DELETE FROM claims WHERE id = ANY($1::uuid[])`, [createdClaimIds]);
      }

      if (testSecondaryInvId) {
        await client.query(`DELETE FROM secondary_invoices WHERE id = $1`, [testSecondaryInvId]);
      }
      if (testPrimaryInvId) {
        await client.query(`DELETE FROM sales_invoices WHERE id = $1`, [testPrimaryInvId]);
      }
      if (testSchemeId) {
        await client.query(`DELETE FROM trade_schemes WHERE id = $1`, [testSchemeId]);
      }
      if (testWhId) {
        await client.query(`DELETE FROM stock_movements WHERE warehouse_id = $1`, [testWhId]);
        await client.query(`DELETE FROM inventory_balances WHERE warehouse_id = $1`, [testWhId]);
        await client.query(`DELETE FROM stock_batches WHERE warehouse_id = $1`, [testWhId]);
        await client.query(`DELETE FROM warehouses WHERE id = $1`, [testWhId]);
      }
      if (createdBatchIds.length > 0) {
        await client.query(`DELETE FROM inventory_balances WHERE batch_id = ANY($1::uuid[])`, [createdBatchIds]);
        await client.query(`DELETE FROM stock_batches WHERE id = ANY($1::uuid[])`, [createdBatchIds]);
      }
      if (testCust1Id) {
        await client.query(`DELETE FROM customers WHERE id = $1`, [testCust1Id]);
      }
      const distList = [testDist1Id, testDist2Id].filter(Boolean) as string[];
      if (distList.length > 0) {
        await client.query(`DELETE FROM distributors WHERE id = ANY($1::uuid[])`, [distList]);
      }
      const prodList = [testProdId, testExpProdId].filter(Boolean) as string[];
      if (prodList.length > 0) {
        await client.query(`DELETE FROM products WHERE id = ANY($1::uuid[])`, [prodList]);
      }
      const branchList = [siblingBranchId, alienBranchId].filter(Boolean) as string[];
      if (branchList.length > 0) {
        await client.query(`DELETE FROM branches WHERE id = ANY($1::uuid[])`, [branchList]);
      }
      if (alienCompanyId) {
        await client.query(`DELETE FROM companies WHERE id = $1`, [alienCompanyId]);
      }
      await client.query(
        `DELETE FROM audit_logs WHERE entity_type IN ('CLAIM', 'CLAIM_ATTACHMENT', 'CLAIM_SETTLEMENT') AND created_at > NOW() - INTERVAL '10 minutes'`
      );

      const finalGl = await client.query(`SELECT COALESCE(SUM(debit - credit), 0) AS gl_diff FROM journal_entry_lines`);
      assert(Number(finalGl.rows[0].gl_diff) === 0, `Post-cleanup GL diff non-zero: ${finalGl.rows[0].gl_diff}`);
      const remClaims = await client.query(`SELECT COUNT(*)::int AS cnt FROM claims`);
      assert(remClaims.rows[0].cnt === 0, `Remaining test claims after cleanup: ${remClaims.rows[0].cnt}`);
      await client.query('COMMIT');
      console.log('[PASS] Deterministic cleanup completed cleanly; claims=0, post-cleanup gl_diff=0.00');
    } catch (cleanErr) {
      await client.query('ROLLBACK');
      console.error('Cleanup failed:', cleanErr);
    } finally {
      client.release();
    }
    await pool.end();
  }

  console.log('=== ALL ENTERPRISE CLAIMS & SETTLEMENT TESTS PASSED 100% ===');
}

main().catch((err) => {
  console.error('CLAIMS TEST SUITE FAILED:', err);
  process.exit(1);
});
