import * as dotenv from 'dotenv';
dotenv.config();

import express from 'express';
import http from 'http';
import crypto from 'crypto';
import pg from 'pg';
import { and, eq } from 'drizzle-orm';
import { db, pool as appPool } from '../src/db/index.ts';
import {
  accounts,
  auditLogs,
  binInventory,
  branches,
  companies,
  financialYears,
  inventoryBalances,
  journalEntries,
  journalEntryLines,
  organizations,
  permissions,
  productCategories,
  products,
  productUnits,
  rolePermissions,
  roles,
  stockAdjustmentVoucherItems,
  stockAdjustmentVouchers,
  stockBatches,
  stockCountItems,
  stockCountPolicies,
  stockCountRecounts,
  stockCountSessions,
  stockMovements,
  users,
  warehouseBinMovements,
  warehouseBins,
  warehouses,
  warehouseZones,
} from '../src/db/schema.ts';
import { syncModulePermissions } from '../src/db/seed.ts';
import { AuthRequest, TenantContext } from '../src/middleware/auth.ts';
import stockCountRoutes from '../src/server/routes/stock-count.routes.ts';
import fieldPortalFinanceRoutes from '../src/server/routes/field-portal-finance.routes.ts';
import { deductStockFEFO, recordStockIn } from '../src/server/services/inventory.service.ts';
import { withTenantTx } from '../src/server/services/tenant-guard.ts';

const { Pool } = pg;
const adminPool = new Pool({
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
  headersOverride?: Record<string, string>
) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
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
  return { status: res.status, json };
}

async function seedAccountsForCompany(client: pg.PoolClient, companyId: string) {
  const defs = [
    { code: '1010', name: 'Cash in Hand', type: 'ASSET', sub: 'CASH', sg: 'CURRENT_ASSET', cf: 'CASH_EQUIVALENT' },
    { code: '1020', name: 'Bank Current Account', type: 'ASSET', sub: 'BANK', sg: 'CURRENT_ASSET', cf: 'CASH_EQUIVALENT' },
    { code: '1100', name: 'Accounts Receivable', type: 'ASSET', sub: 'AR', sg: 'CURRENT_ASSET', cf: 'OPERATING' },
    { code: '1200', name: 'Inventory Asset', type: 'ASSET', sub: 'INVENTORY', sg: 'CURRENT_ASSET', cf: 'OPERATING' },
    { code: '2010', name: 'Accounts Payable', type: 'LIABILITY', sub: 'AP', sg: 'CURRENT_LIABILITY', cf: 'OPERATING' },
    { code: '4010', name: 'Sales Revenue', type: 'INCOME', sub: 'SALES', sg: 'REVENUE', cf: 'OPERATING' },
    { code: '5010', name: 'COGS', type: 'EXPENSE', sub: 'COGS', sg: 'COGS', cf: 'OPERATING' },
  ];
  for (const d of defs) {
    await client.query(
      `INSERT INTO accounts (id, company_id, account_code, account_name, account_type, sub_type, statement_group, cash_flow_category, is_postable)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,true)`,
      [crypto.randomUUID(), companyId, d.code, d.name, d.type, d.sub, d.sg, d.cf]
    );
  }
}

async function main() {
  console.log('--- Testing Physical Stock Count & Reconciliation Module ---');
  await syncModulePermissions();

  const permRows = await db.select().from(permissions);
  const roleRows = await db.select().from(roles);
  const roleMap = new Map(roleRows.map((r) => [r.code, r.id]));
  const rpRows = await db.select().from(rolePermissions);
  const permById = new Map(permRows.map((p) => [p.id, `${p.moduleKey}:${p.actionKey}`]));

  const buildPermSet = (roleCode: string) => {
    const rId = roleMap.get(roleCode);
    if (!rId) return new Set<string>();
    const set = new Set<string>();
    for (const rp of rpRows) {
      if (rp.roleId === rId) {
        const key = permById.get(rp.permissionId);
        if (key) set.add(key);
      }
    }
    return set;
  };

  const uidWhMgr = crypto.randomUUID();
  const uidAccountant = crypto.randomUUID();
  const uidBranchMgr = crypto.randomUUID();
  const uidCompBAdmin = crypto.randomUUID();
  const orgId = crypto.randomUUID();
  const compAId = crypto.randomUUID();
  const compBId = crypto.randomUUID();
  const brA1Id = crypto.randomUUID();
  const brB1Id = crypto.randomUUID();
  const whA1Id = crypto.randomUUID();
  const whB1Id = crypto.randomUUID();
  const zoneA1Id = crypto.randomUUID();
  const binA1Id = crypto.randomUUID();
  const unitAId = crypto.randomUUID();
  const unitBId = crypto.randomUUID();
  const catAId = crypto.randomUUID();
  const catBId = crypto.randomUUID();
  const prodA1Id = crypto.randomUUID();
  const prodA2Id = crypto.randomUUID();
  const prodB1Id = crypto.randomUUID();

  let server: http.Server | null = null;
  const adminClient = await adminPool.connect();

  try {
    // Seed users, org, isolated Company A & Company B
    await adminClient.query('BEGIN');
    for (const [uid, email, name] of [
      [uidWhMgr, 'sc-whmgr@test.pk', 'Warehouse Manager Test'],
      [uidAccountant, 'sc-acc@test.pk', 'Accountant Reviewer Test'],
      [uidBranchMgr, 'sc-brmgr@test.pk', 'Branch Manager Test'],
      [uidCompBAdmin, 'sc-compb@test.pk', 'Company B Admin'],
    ]) {
      await adminClient.query(
        `INSERT INTO users (id, uid, email, full_name, is_super_admin, is_active) VALUES ($1,$2,$3,$4,false,true)`,
        [uid, `uid-${uid}`, email, name]
      );
    }

    await adminClient.query(`INSERT INTO organizations (id, name, code) VALUES ($1,$2,$3)`, [
      orgId,
      'SC Test Group',
      `ORG-${orgId.slice(0, 8)}`,
    ]);

    await adminClient.query(
      `INSERT INTO companies (id, organization_id, name, legal_name, code) VALUES ($1,$2,$3,$4,$5), ($6,$2,$7,$8,$9)`,
      [
        compAId,
        orgId,
        'SC Alpha Distribution',
        'SC Alpha Distribution (Pvt.) Ltd.',
        `CA-${compAId.slice(0, 6)}`,
        compBId,
        'SC Beta Pharma',
        'SC Beta Pharma (Pvt.) Ltd.',
        `CB-${compBId.slice(0, 6)}`,
      ]
    );

    await adminClient.query(
      `INSERT INTO branches (id, company_id, name, code, province, city) VALUES ($1,$2,'Lahore Hub','LHE-SC','Punjab','Lahore'), ($3,$4,'Karachi Hub','KHI-SC','Sindh','Karachi')`,
      [brA1Id, compAId, brB1Id, compBId]
    );

    const today = new Date().toISOString().slice(0, 10);
    const fyStart = `${today.slice(0, 4)}-01-01`;
    const fyEnd = `${today.slice(0, 4)}-12-31`;
    await adminClient.query(
      `INSERT INTO financial_years (id, company_id, label, start_date, end_date, is_closed) VALUES ($1,$2,'FY Current',$3,$4,false), ($5,$6,'FY Current',$3,$4,false)`,
      [crypto.randomUUID(), compAId, fyStart, fyEnd, crypto.randomUUID(), compBId]
    );

    await seedAccountsForCompany(adminClient, compAId);
    await seedAccountsForCompany(adminClient, compBId);

    await adminClient.query(
      `INSERT INTO warehouses (id, company_id, branch_id, name, code, warehouse_type) VALUES ($1,$2,$3,'Lahore Main WH','WH-SC-A1','MAIN'), ($4,$5,$6,'Beta WH','WH-SC-B1','MAIN')`,
      [whA1Id, compAId, brA1Id, whB1Id, compBId, brB1Id]
    );

    await adminClient.query(
      `INSERT INTO warehouse_zones (id, company_id, warehouse_id, zone_code, name, zone_type) VALUES ($1,$2,$3,'ZN-A','Ambient Rack Zone','BULK_STORAGE')`,
      [zoneA1Id, compAId, whA1Id]
    );
    await adminClient.query(
      `INSERT INTO warehouse_bins (id, company_id, warehouse_id, zone_id, bin_code, rack_code) VALUES ($1,$2,$3,$4,'R01-B01','R01')`,
      [binA1Id, compAId, whA1Id, zoneA1Id]
    );

    await adminClient.query(
      `INSERT INTO product_units (id, company_id, name, short_code, is_base_unit) VALUES ($1,$2,'Piece','PCS',true), ($3,$4,'Piece','PCS',true)`,
      [unitAId, compAId, unitBId, compBId]
    );
    await adminClient.query(
      `INSERT INTO product_categories (id, company_id, name, code) VALUES ($1,$2,'FMCG','CAT-A'), ($3,$4,'Pharma','CAT-B')`,
      [catAId, compAId, catBId, compBId]
    );
    await adminClient.query(
      `INSERT INTO products (id, company_id, category_id, base_unit_id, sku, name, purchase_price, trade_price, retail_price, mrp, min_selling_price)
       VALUES
       ($1,$2,$3,$4,'SC-TEA-500','Assam Tea 500g',500,600,650,700,550),
       ($5,$2,$3,$4,'SC-JUC-1L','Orange Juice 1L',200,250,280,300,220),
       ($6,$7,$8,$9,'SC-PH-01','Beta Med Pack',100,120,140,150,110)`,
      [prodA1Id, compAId, catAId, unitAId, prodA2Id, prodB1Id, compBId, catBId, unitBId]
    );

    await adminClient.query('COMMIT');

    // Tenant contexts
    const whMgrTenant: TenantContext = {
      userId: uidWhMgr,
      uid: `uid-${uidWhMgr}`,
      email: 'sc-whmgr@test.pk',
      fullName: 'Warehouse Manager Test',
      isSuperAdmin: false,
      roleCode: 'WAREHOUSE_MANAGER',
      roleName: 'Warehouse Manager',
      hierarchyLevel: 7,
      companyId: compAId,
      companyName: 'SC Alpha Distribution',
      branchId: brA1Id,
      distributorId: null,
      permissions: buildPermSet('WAREHOUSE_MANAGER'),
    };
    const accountantTenant: TenantContext = {
      userId: uidAccountant,
      uid: `uid-${uidAccountant}`,
      email: 'sc-acc@test.pk',
      fullName: 'Accountant Reviewer Test',
      isSuperAdmin: false,
      roleCode: 'ACCOUNTANT',
      roleName: 'Accountant',
      hierarchyLevel: 7,
      companyId: compAId,
      companyName: 'SC Alpha Distribution',
      branchId: null,
      distributorId: null,
      permissions: buildPermSet('ACCOUNTANT'),
    };
    const branchMgrTenant: TenantContext = {
      userId: uidBranchMgr,
      uid: `uid-${uidBranchMgr}`,
      email: 'sc-brmgr@test.pk',
      fullName: 'Branch Manager Test',
      isSuperAdmin: false,
      roleCode: 'BRANCH_MANAGER',
      roleName: 'Branch Manager',
      hierarchyLevel: 6,
      companyId: compAId,
      companyName: 'SC Alpha Distribution',
      branchId: brA1Id,
      distributorId: null,
      permissions: buildPermSet('BRANCH_MANAGER'),
    };
    const compBAdminTenant: TenantContext = {
      userId: uidCompBAdmin,
      uid: `uid-${uidCompBAdmin}`,
      email: 'sc-compb@test.pk',
      fullName: 'Company B Admin',
      isSuperAdmin: false,
      roleCode: 'COMPANY_ADMIN',
      roleName: 'Company Admin',
      hierarchyLevel: 3,
      companyId: compBId,
      companyName: 'SC Beta Pharma',
      branchId: brB1Id,
      distributorId: null,
      permissions: buildPermSet('COMPANY_ADMIN'),
    };

    const tenantByActor: Record<string, TenantContext> = {
      whmgr: whMgrTenant,
      accountant: accountantTenant,
      branchmgr: branchMgrTenant,
      compb: compBAdminTenant,
    };

    // Seed opening inventory via existing recordStockIn service (never manual SQL balances!)
    const seededBatches = await withTenantTx(whMgrTenant, async (tx) => {
      const in1 = await recordStockIn(tx, {
        companyId: compAId,
        warehouseId: whA1Id,
        productId: prodA1Id,
        batchNumber: 'BATCH-TEA-01',
        mfgDate: '2026-01-01',
        expiryDate: '2028-12-31',
        qtyBaseUnits: 100,
        unitCostBase: 500,
        movementType: 'PURCHASE_IN',
        referenceType: 'TEST_SEED',
        referenceId: prodA1Id,
        createdBy: uidWhMgr,
      });
      const in2 = await recordStockIn(tx, {
        companyId: compAId,
        warehouseId: whA1Id,
        productId: prodA2Id,
        batchNumber: 'BATCH-JUC-EXP',
        mfgDate: '2024-01-01',
        expiryDate: '2025-01-01', // Expired batch!
        qtyBaseUnits: 50,
        unitCostBase: 200,
        movementType: 'PURCHASE_IN',
        referenceType: 'TEST_SEED',
        referenceId: prodA2Id,
        createdBy: uidWhMgr,
      });
      await tx.insert(binInventory).values({
        companyId: compAId,
        warehouseId: whA1Id,
        binId: binA1Id,
        productId: prodA1Id,
        batchId: in1.batch.id,
        qtyBaseUnits: '100.000',
        reservedQtyBaseUnits: '0.000',
      });
      return { batch1Id: in1.batch.id, batch2Id: in2.batch.id };
    });

    // Spin up Express API test server
    const app = express();
    app.use(express.json());
    app.use((req: AuthRequest, _res, next) => {
      const actor = String(req.headers['x-test-actor'] || 'whmgr');
      req.tenant = tenantByActor[actor] || whMgrTenant;
      next();
    });
    app.use('/api/v1', stockCountRoutes);
    app.use('/api/v1', fieldPortalFinanceRoutes);

    server = http.createServer(app);
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as any).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. Update policy thresholds
    const polRes = await httpReq(
      baseUrl,
      'PUT',
      '/api/v1/stock-count/policy',
      {
        materialVarianceQtyThreshold: 5,
        materialVariancePctThreshold: 10,
        materialVarianceValueThreshold: 5000,
        requireDualApprovalForMaterial: true,
        defaultLockMode: 'LOCKED',
        autoPostAccounting: true,
      },
      { 'x-test-actor': 'whmgr' }
    );
    assert(polRes.status === 200, `Policy update expected 200, got ${polRes.status}`);
    console.log('✓ 1. Stock count materiality policy configured');

    // 2. Create & Start FULL_WAREHOUSE LOCKED session
    const createRes = await httpReq(
      baseUrl,
      'POST',
      '/api/v1/stock-count/sessions',
      {
        warehouseId: whA1Id,
        title: 'Audit Cycle Count WH-A1',
        countDate: today,
        countScope: 'FULL_WAREHOUSE',
        countLockMode: 'LOCKED',
        startImmediately: true,
      },
      { 'x-test-actor': 'whmgr' }
    );
    assert(createRes.status === 201, `Create session expected 201, got ${createRes.status}: ${JSON.stringify(createRes.json)}`);
    const session1Id = createRes.json.session.id;
    assert(createRes.json.session.isStockLocked === true, 'Session must lock stock immediately');
    assert(createRes.json.items.length === 2, 'Expected 2 batch lines in count sheet');
    const itemP1 = createRes.json.items.find((i: any) => i.productId === prodA1Id);
    const itemP2 = createRes.json.items.find((i: any) => i.productId === prodA2Id);
    assert(itemP2.isBatchExpired === true, 'Expired batch must be auto-flagged (isBatchExpired=true)');

    // Rule 5 Check: External movement must be blocked while warehouse is LOCKED
    let lockBlocked = false;
    let lockErrMsg = '';
    try {
      await withTenantTx(whMgrTenant, async (tx) => {
        await recordStockIn(tx, {
          companyId: compAId,
          warehouseId: whA1Id,
          productId: prodA1Id,
          batchNumber: 'BATCH-TEA-01',
          qtyBaseUnits: 5,
          unitCostBase: 500,
          movementType: 'PURCHASE_IN',
          referenceType: 'BLOCKED_TEST',
          referenceId: prodA1Id,
          createdBy: uidWhMgr,
        });
      });
    } catch (err: any) {
      lockErrMsg = err.message || '';
      lockBlocked = /locked during physical count/i.test(lockErrMsg);
    }
    assert(lockBlocked, `Rule 5 failed: external stock movement was not blocked while locked! Got: ${lockErrMsg}`);

    // Toggle to SAFE_RECONCILE and confirm movement works cleanly
    const toggleRes = await httpReq(
      baseUrl,
      'POST',
      `/api/v1/stock-count/sessions/${session1Id}/toggle-lock`,
      { lockStock: false, reason: 'Temporary safe reconcile window' },
      { 'x-test-actor': 'whmgr' }
    );
    assert(toggleRes.status === 200 && toggleRes.json.isStockLocked === false, 'Toggle to SAFE_RECONCILE failed');
    await withTenantTx(whMgrTenant, async (tx) => {
      await recordStockIn(tx, {
        companyId: compAId,
        warehouseId: whA1Id,
        productId: prodA1Id,
        batchNumber: 'BATCH-TEA-01',
        qtyBaseUnits: 1,
        unitCostBase: 500,
        movementType: 'PURCHASE_IN',
        referenceType: 'SAFE_TEST',
        referenceId: prodA1Id,
        createdBy: uidWhMgr,
      });
      // Revert 1 unit so snapshot baseline matches
      await deductStockFEFO(tx, {
        companyId: compAId,
        warehouseId: whA1Id,
        productId: prodA1Id,
        requiredBaseQty: 1,
        movementType: 'ADJUSTMENT',
        referenceType: 'SAFE_TEST_REV',
        referenceId: prodA1Id,
        createdBy: uidWhMgr,
      });
    });

    // Lock back
    await httpReq(
      baseUrl,
      'POST',
      `/api/v1/stock-count/sessions/${session1Id}/toggle-lock`,
      { lockStock: true, reason: 'Resume strict count lock' },
      { 'x-test-actor': 'whmgr' }
    );
    console.log('✓ 2. Lock enforcement & Safe Reconcile workflow verified (Rule 5)');

    // 3. Enter Physical Counts (Shortage, Excess, Damaged, Expired + Material Variance)
    const countRes = await httpReq(
      baseUrl,
      'POST',
      `/api/v1/stock-count/sessions/${session1Id}/counts`,
      {
        items: [
          { itemId: itemP1.id, physicalGoodQty: 92, damagedFoundQty: 3, expiredFoundQty: 0, notes: 'Shortage 5 + 3 damaged' },
          { itemId: itemP2.id, physicalGoodQty: 35, damagedFoundQty: 0, expiredFoundQty: 20, notes: 'Found 5 extra + 20 expired' },
        ],
      },
      { 'x-test-actor': 'whmgr' }
    );
    assert(countRes.status === 200, `Count entry failed: ${JSON.stringify(countRes.json)}`);
    assert(countRes.json.session.status === 'COUNTED', `Expected COUNTED, got ${countRes.json.session.status}`);
    assert(countRes.json.session.hasMaterialVariance === true, 'Expected hasMaterialVariance=true');

    // 4. Recount Workflow
    const recRes = await httpReq(
      baseUrl,
      'POST',
      `/api/v1/stock-count/sessions/${session1Id}/recount`,
      { itemIds: [itemP1.id], reason: 'Recount Tea batch cartons in Rack R01' },
      { 'x-test-actor': 'accountant' }
    );
    assert(recRes.status === 200 && recRes.json.session.status === 'RECOUNT_REQUIRED', 'Recount trigger failed');

    // Submitting before recount finishes must fail
    const badSubmit = await httpReq(
      baseUrl,
      'POST',
      `/api/v1/stock-count/sessions/${session1Id}/submit`,
      {},
      { 'x-test-actor': 'whmgr' }
    );
    assert(badSubmit.status === 400, 'Expected 400 submitting with open recount');

    // Re-enter updated physical count on itemP1 -> Shortage 6, Damaged 4 -> Available should drop by 10 total!
    const recountSave = await httpReq(
      baseUrl,
      'POST',
      `/api/v1/stock-count/sessions/${session1Id}/counts`,
      {
        items: [
          { itemId: itemP1.id, physicalGoodQty: 90, damagedFoundQty: 4, expiredFoundQty: 0, notes: 'Verified on recount' },
        ],
      },
      { 'x-test-actor': 'whmgr' }
    );
    assert(recountSave.status === 200 && recountSave.json.session.status === 'COUNTED', 'Recount completion failed');
    console.log('✓ 3. Physical counts, variance classification & recount workflow verified');

    // 5. Rule 2 & 4: Posting adjustment before APPROVAL must fail (409)
    const prePost = await httpReq(
      baseUrl,
      'POST',
      `/api/v1/stock-count/sessions/${session1Id}/post-adjustment`,
      {},
      { 'x-test-actor': 'whmgr' }
    );
    assert(prePost.status === 409, `Posting before APPROVAL should return 409, got ${prePost.status}`);

    // Submit by Branch Manager (to test Segregation of Duties on self-approval!)
    const submitRes = await httpReq(
      baseUrl,
      'POST',
      `/api/v1/stock-count/sessions/${session1Id}/submit`,
      { notes: 'Ready for audit review' },
      { 'x-test-actor': 'branchmgr' }
    );
    assert(submitRes.status === 200 && submitRes.json.status === 'PENDING_APPROVAL', 'Submit failed');

    // Unified approvals queue check
    const appQueueRes = await httpReq(baseUrl, 'GET', '/api/v1/approvals', undefined, { 'x-test-actor': 'branchmgr' });
    assert(
      appQueueRes.status === 200 &&
        appQueueRes.json.pendingStockCountSessions.some((s: any) => s.id === session1Id),
      `Session missing from unified /api/v1/approvals queue (status=${appQueueRes.status})`
    );

    // Warehouse Manager cannot approve (RBAC 403)
    const whApprove = await httpReq(
      baseUrl,
      'POST',
      `/api/v1/stock-count/sessions/${session1Id}/approve`,
      {},
      { 'x-test-actor': 'whmgr' }
    );
    assert(whApprove.status === 403, `WAREHOUSE_MANAGER approve expected 403, got ${whApprove.status}`);

    // Branch Manager who submitted cannot self-approve material variance (Segregation of Duties 403)
    const selfApprove = await httpReq(
      baseUrl,
      'POST',
      `/api/v1/stock-count/sessions/${session1Id}/approve`,
      {},
      { 'x-test-actor': 'branchmgr' }
    );
    assert(selfApprove.status === 403, `Self-approval on material variance expected 403, got ${selfApprove.status}`);

    // Accountant (different approver) approves cleanly
    const accApprove = await httpReq(
      baseUrl,
      'POST',
      `/api/v1/stock-count/sessions/${session1Id}/approve`,
      { approvalNotes: 'Verified physical variance & approved' },
      { 'x-test-actor': 'accountant' }
    );
    assert(accApprove.status === 200 && accApprove.json.status === 'APPROVED', 'Accountant approval failed');
    console.log('✓ 4. RBAC & Material Variance Dual-Approval Segregation verified (Rule 4)');

    // 6. Post Approved Stock Adjustment Voucher (Rules 1, 2, 3, GL, Bin, Lock Release)
    const postRes = await httpReq(
      baseUrl,
      'POST',
      `/api/v1/stock-count/sessions/${session1Id}/post-adjustment`,
      { voucherDate: today, idempotencyKey: `IDEM-${session1Id}` },
      { 'x-test-actor': 'whmgr' }
    );
    assert(postRes.status === 201, `Post adjustment expected 201, got ${postRes.status}: ${JSON.stringify(postRes.json)}`);
    const voucher = postRes.json.voucher;
    const vItems = postRes.json.items;
    assert(voucher.voucherNumber.startsWith('SAV-'), 'Missing SAV voucher number');
    assert(voucher.journalEntryId, 'Missing GL Journal Entry reference');
    assert(vItems.length === 4, `Expected 4 adjustment lines (Shortage, Damaged, Excess, Expired), got ${vItems.length}`);
    for (const vi of vItems) {
      assert(vi.stockMovementId, `Voucher item ${vi.adjustmentKind} missing stockMovementId`);
    }

    // Verify exact inventory balances updated via inventory.service
    const balancesAfter = await withTenantTx(whMgrTenant, async (tx) => {
      return await tx.select().from(inventoryBalances).where(eq(inventoryBalances.companyId, compAId));
    });
    const balP1 = balancesAfter.find((b: any) => b.productId === prodA1Id);
    const balP2 = balancesAfter.find((b: any) => b.productId === prodA2Id);
    assert(Number(balP1?.availableQty) === 90 && Number(balP1?.damagedQty) === 4, `P1 expected avail=90,dmg=4, got ${balP1?.availableQty}/${balP1?.damagedQty}`);
    assert(Number(balP2?.availableQty) === 35, `P2 expected avail=35 (50 + 5 excess - 20 expired), got ${balP2?.availableQty}`);

    // Verify bin inventory synchronized (100 - 6 shortage - 4 damaged = 90)
    const binAfter = await withTenantTx(whMgrTenant, async (tx) => {
      return await tx.select().from(binInventory).where(eq(binInventory.binId, binA1Id));
    });
    assert(Number(binAfter[0]?.qtyBaseUnits) === 90, `Bin inventory expected 90, got ${binAfter[0]?.qtyBaseUnits}`);

    // Verify GL Journal Entry balanced
    const glLines = await withTenantTx(whMgrTenant, async (tx) => {
      return await tx.select().from(journalEntryLines).where(eq(journalEntryLines.journalEntryId, voucher.journalEntryId));
    });
    const totDr = glLines.reduce((s: number, l: any) => s + Number(l.debit), 0);
    const totCr = glLines.reduce((s: number, l: any) => s + Number(l.credit), 0);
    assert(Math.abs(totDr - totCr) < 0.01 && totDr > 0, `GL Journal unbalanced or zero: Dr=${totDr}, Cr=${totCr}`);

    // Duplicate posting guard
    const dupIdem = await httpReq(
      baseUrl,
      'POST',
      `/api/v1/stock-count/sessions/${session1Id}/post-adjustment`,
      { voucherDate: today, idempotencyKey: `IDEM-${session1Id}` },
      { 'x-test-actor': 'whmgr' }
    );
    assert(dupIdem.status === 200 && dupIdem.json.deduplicated === true, 'Idempotent retry failed');

    const dupNew = await httpReq(
      baseUrl,
      'POST',
      `/api/v1/stock-count/sessions/${session1Id}/post-adjustment`,
      { voucherDate: today, idempotencyKey: `IDEM-NEW-${Date.now()}` },
      { 'x-test-actor': 'whmgr' }
    );
    assert(dupNew.status === 409, `Duplicate voucher on ADJUSTED session expected 409, got ${dupNew.status}`);

    // Verify lock released after adjustment
    assert(postRes.json.session.isStockLocked === false, 'Session must unlock warehouse after adjustment posting');
    console.log('✓ 5. Stock Adjustment Voucher, Stock Movements, Bin Sync, GL Entry & Lock Release verified (Rules 1-3)');

    // 7. Test Variance Report & Zone/Batch Scope Creation
    const varRep = await httpReq(baseUrl, 'GET', '/api/v1/stock-count/reports/variance?varianceType=ALL', undefined, {
      'x-test-actor': 'accountant',
    });
    assert(varRep.status === 200 && varRep.json.rows.length === 2, 'Variance report row count mismatch');

    const zoneSess = await httpReq(
      baseUrl,
      'POST',
      '/api/v1/stock-count/sessions',
      {
        warehouseId: whA1Id,
        title: 'Zone Rack Count',
        countDate: today,
        countScope: 'ZONE_BIN',
        selectedZoneId: zoneA1Id,
        countLockMode: 'SAFE_RECONCILE',
        startImmediately: true,
      },
      { 'x-test-actor': 'whmgr' }
    );
    assert(zoneSess.status === 201 && zoneSess.json.items.length === 1, 'Zone/Bin session scope failed');

    // 8. Rule 6 Audit Trail & Multi-Tenant RLS Isolation
    const auditCheck = await withTenantTx(whMgrTenant, async (tx) => {
      return await tx.select().from(auditLogs).where(eq(auditLogs.entityId, session1Id));
    });
    assert(auditCheck.length >= 6, `Expected full audit lifecycle logs (>=6), got ${auditCheck.length}`);

    // Cross-company API check
    const crossCompanyRes = await httpReq(
      baseUrl,
      'GET',
      `/api/v1/stock-count/sessions/${session1Id}`,
      undefined,
      { 'x-test-actor': 'compb' }
    );
    assert(crossCompanyRes.status === 404 || crossCompanyRes.status === 403, `Cross-company access expected 403/404, got ${crossCompanyRes.status}`);

    // Direct PostgreSQL RLS STRICT isolation check
    const rlsClient = await appPool.connect();
    try {
      await rlsClient.query('BEGIN');
      await rlsClient.query(`SELECT set_config('app.current_company_id', $1, true)`, [compBId]);
      const rlsSessions = await rlsClient.query(`SELECT id FROM stock_count_sessions WHERE id = $1`, [session1Id]);
      assert(rlsSessions.rows.length === 0, 'PostgreSQL RLS leaked Company A stock count session to Company B!');
      await rlsClient.query('COMMIT');
    } finally {
      rlsClient.release();
    }
    console.log('✓ 6. Variance reports, Zone/Bin scope, Audit Trail (Rule 6) & Multi-Tenant RLS Isolation verified');
    console.log('ALL STOCK COUNT & RECONCILIATION TESTS PASSED SUCCESSFULLY.');
  } finally {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    // Cleanup seeded test companies cleanly
    await adminClient.query('ROLLBACK').catch(() => {});
    try {
      await adminClient.query('BEGIN');
      for (const cid of [compAId, compBId]) {
        await adminClient.query(`DELETE FROM audit_logs WHERE company_id = $1`, [cid]);
        await adminClient.query(`DELETE FROM stock_adjustment_voucher_items WHERE company_id = $1`, [cid]);
        await adminClient.query(`DELETE FROM stock_adjustment_vouchers WHERE company_id = $1`, [cid]);
        await adminClient.query(`DELETE FROM stock_count_recounts WHERE company_id = $1`, [cid]);
        await adminClient.query(`DELETE FROM stock_count_items WHERE company_id = $1`, [cid]);
        await adminClient.query(`DELETE FROM stock_count_sessions WHERE company_id = $1`, [cid]);
        await adminClient.query(`DELETE FROM stock_count_policies WHERE company_id = $1`, [cid]);
        await adminClient.query(`DELETE FROM journal_entry_lines WHERE company_id = $1`, [cid]);
        await adminClient.query(`DELETE FROM journal_entries WHERE company_id = $1`, [cid]);
        await adminClient.query(`DELETE FROM warehouse_bin_movements WHERE company_id = $1`, [cid]);
        await adminClient.query(`DELETE FROM bin_inventory WHERE company_id = $1`, [cid]);
        await adminClient.query(`DELETE FROM warehouse_bins WHERE company_id = $1`, [cid]);
        await adminClient.query(`DELETE FROM warehouse_zones WHERE company_id = $1`, [cid]);
        await adminClient.query(`DELETE FROM stock_movements WHERE company_id = $1`, [cid]);
        await adminClient.query(`DELETE FROM inventory_balances WHERE company_id = $1`, [cid]);
        await adminClient.query(`DELETE FROM stock_batches WHERE company_id = $1`, [cid]);
        await adminClient.query(`DELETE FROM products WHERE company_id = $1`, [cid]);
        await adminClient.query(`DELETE FROM product_categories WHERE company_id = $1`, [cid]);
        await adminClient.query(`DELETE FROM product_units WHERE company_id = $1`, [cid]);
        await adminClient.query(`DELETE FROM warehouses WHERE company_id = $1`, [cid]);
        await adminClient.query(`DELETE FROM accounts WHERE company_id = $1`, [cid]);
        await adminClient.query(`DELETE FROM financial_years WHERE company_id = $1`, [cid]);
        await adminClient.query(`DELETE FROM branches WHERE company_id = $1`, [cid]);
        await adminClient.query(`DELETE FROM companies WHERE id = $1`, [cid]);
      }
      await adminClient.query(`DELETE FROM organizations WHERE id = $1`, [orgId]);
      await adminClient.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [
        [uidWhMgr, uidAccountant, uidBranchMgr, uidCompBAdmin],
      ]);
      await adminClient.query('COMMIT');
    } catch (cleanErr) {
      await adminClient.query('ROLLBACK').catch(() => {});
      console.error('Cleanup warning:', cleanErr);
    } finally {
      adminClient.release();
      await adminPool.end();
      await appPool.end();
    }
  }
}

main().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
