import * as dotenv from 'dotenv';
dotenv.config();

import express from 'express';
import http from 'http';
import crypto from 'crypto';
import pg from 'pg';
import { eq } from 'drizzle-orm';
import { db, pool as appPool } from '../src/db/index.ts';
import {
  barcodeRegistry,
  barcodeScanLogs,
  binInventory,
  branches,
  companies,
  employees,
  financialYears,
  inventoryBalances,
  organizations,
  permissions,
  pickListItems,
  pickLists,
  products,
  productUnits,
  purchaseItems,
  purchases,
  rolePermissions,
  roles,
  stockBatches,
  stockCountItems,
  stockCountSessions,
  suppliers,
  unitConversions,
  users,
  warehouseBins,
  warehouses,
  warehouseZones,
} from '../src/db/schema.ts';
import { syncModulePermissions } from '../src/db/seed.ts';
import {
  encodeLinearBarcode,
  generateCode128Value,
  generateEAN13,
  generateEAN8,
  isValidEAN13,
  isValidEAN8,
  parseStructuredScanCode,
  validateBarcodeValue,
} from '../src/lib/barcode-encoding.ts';
import { AuthRequest, TenantContext } from '../src/middleware/auth.ts';
import barcodeRoutes from '../src/server/routes/barcode.routes.ts';
import { recordStockIn } from '../src/server/services/inventory.service.ts';
import { createStockCountSession } from '../src/server/services/stock-count.service.ts';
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
    { code: '1100', name: 'Accounts Receivable', type: 'ASSET', sub: 'AR', sg: 'CURRENT_ASSET', cf: 'OPERATING' },
    { code: '1200', name: 'Inventory Asset', type: 'ASSET', sub: 'INVENTORY', sg: 'CURRENT_ASSET', cf: 'OPERATING' },
    { code: '2010', name: 'Accounts Payable', type: 'LIABILITY', sub: 'AP', sg: 'CURRENT_LIABILITY', cf: 'OPERATING' },
    { code: '2100', name: 'Sales Tax Payable / Input Credit', type: 'LIABILITY', sub: 'TAX_PAYABLE', sg: 'CURRENT_LIABILITY', cf: 'OPERATING' },
    { code: '4010', name: 'Sales Revenue', type: 'REVENUE', sub: 'SALES', sg: 'REVENUE', cf: 'OPERATING' },
    { code: '5010', name: 'Cost of Goods Sold', type: 'EXPENSE', sub: 'COGS', sg: 'COGS', cf: 'OPERATING' },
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
  console.log('--- Running Barcode & QR Code Management Automated Verification ---');

  // 1. Unit checks on GS1 EAN-13, EAN-8, Code 128 & QR Parsing
  const ean13 = generateEAN13(123456789, '896');
  assert(isValidEAN13(ean13), `Generated EAN-13 ${ean13} must be valid`);
  const badEan13 = `${ean13.slice(0, 12)}${ean13[12] === '0' ? '1' : '0'}`;
  assert(!isValidEAN13(badEan13), 'Corrupted EAN-13 check digit must fail');

  const ean8 = generateEAN8(45123, '89');
  assert(isValidEAN8(ean8), `Generated EAN-8 ${ean8} must be valid`);

  const c128 = generateCode128Value('SKU', 'TEA-500G');
  assert(validateBarcodeValue(c128, 'CODE128').valid, 'Code 128 validation must pass');

  const svgEnc13 = encodeLinearBarcode(ean13, 'EAN13');
  assert(svgEnc13.bits.length === 95, `EAN-13 bit stream must be 95 modules, got ${svgEnc13.bits.length}`);
  const svgEnc8 = encodeLinearBarcode(ean8, 'EAN8');
  assert(svgEnc8.bits.length === 67, `EAN-8 bit stream must be 67 modules, got ${svgEnc8.bits.length}`);

  const parsedBqr = parseStructuredScanCode('BQR:SKU-001:B-2026:2026-12-31:AB12CD');
  assert(parsedBqr.kind === 'BATCH_QR' && parsedBqr.sku === 'SKU-001' && parsedBqr.batchNumber === 'B-2026', 'Structured BQR parser failed');

  console.log('[PASS] 1. GS1 EAN-13, EAN-8, Code 128 bit encoding & check-digit validation');

  await syncModulePermissions();

  const client = await adminPool.connect();
  const suffix = Date.now().toString().slice(-6);
  const orgId = crypto.randomUUID();
  const compAId = crypto.randomUUID();
  const compBId = crypto.randomUUID();
  const branchAId = crypto.randomUUID();
  const branchBId = crypto.randomUUID();
  const whA1Id = crypto.randomUUID();
  const whA2Id = crypto.randomUUID();
  const whBId = crypto.randomUUID();
  const zoneA1Id = crypto.randomUUID();
  const binA1Id = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const salesmanUserId = crypto.randomUUID();
  const unitPcsId = crypto.randomUUID();
  const unitCtnId = crypto.randomUUID();
  const prodAId = crypto.randomUUID();
  const supplierId = crypto.randomUUID();
  const fyId = crypto.randomUUID();

  try {
    await client.query(`
      INSERT INTO organizations (id, name, code) VALUES ($1, $2, $3);
    `, [orgId, `Barcode Org ${suffix}`, `BORG-${suffix}`]);

    await client.query(`
      INSERT INTO companies (id, organization_id, name, legal_name, code, industry_type)
      VALUES
        ($1, $2, $3, $4, $5, 'FMCG'),
        ($6, $2, $7, $8, $9, 'Pharmaceuticals');
    `, [
      compAId, orgId, `Barcode Co A ${suffix}`, `Barcode Co A ${suffix} (Pvt.) Ltd.`, `BCA-${suffix}`,
      compBId, `Barcode Co B ${suffix}`, `Barcode Co B ${suffix} (Pvt.) Ltd.`, `BCB-${suffix}`,
    ]);

    await client.query(`
      INSERT INTO branches (id, company_id, name, code, city, province)
      VALUES ($1, $2, 'Lahore Main', $3, 'Lahore', 'Punjab'), ($4, $5, 'Karachi Hub', $6, 'Karachi', 'Sindh');
    `, [branchAId, compAId, `LHR-${suffix}`, branchBId, compBId, `KHI-${suffix}`]);

    await client.query(`
      INSERT INTO warehouses (id, company_id, branch_id, name, code, warehouse_type)
      VALUES
        ($1, $2, $3, 'Lahore Central WH', $4, 'MAIN'),
        ($5, $2, $3, 'Lahore Transit WH', $6, 'DISTRIBUTION'),
        ($7, $8, $9, 'Karachi Pharma WH', $10, 'MAIN');
    `, [
      whA1Id, compAId, branchAId, `WH-A1-${suffix}`,
      whA2Id, `WH-A2-${suffix}`,
      whBId, compBId, branchBId, `WH-B1-${suffix}`,
    ]);

    await client.query(`
      INSERT INTO users (id, uid, email, full_name, is_super_admin)
      VALUES
        ($1, $2, $3, 'Barcode Test Admin', true),
        ($4, $5, $6, 'Barcode Restricted Salesman', false);
    `, [
      userId, `uid-badmin-${suffix}`, `badmin-${suffix}@test.pk`,
      salesmanUserId, `uid-bsm-${suffix}`, `bsalesman-${suffix}@test.pk`,
    ]);

    await seedAccountsForCompany(client, compAId);

    const today = new Date().toISOString().slice(0, 10);
    const yr = new Date().getFullYear();
    await client.query(`
      INSERT INTO financial_years (id, company_id, label, start_date, end_date, is_closed)
      VALUES ($1, $2, $3, $4, $5, false);
    `, [fyId, compAId, `FY-${yr}`, `${yr}-01-01`, `${yr}-12-31`]);

    await client.query(`
      INSERT INTO product_units (id, company_id, name, short_code, is_base_unit)
      VALUES
        ($1, $2, 'Piece', 'PCS', true),
        ($3, $2, 'Carton', 'CTN', false);
    `, [unitPcsId, compAId, unitCtnId]);

    await client.query(`
      INSERT INTO products (id, company_id, sku, name, base_unit_id, purchase_price, trade_price, distributor_price, wholesale_price, retail_price, mrp, min_selling_price)
      VALUES ($1, $2, $3, 'Tapal Danedar 475g', $4, 300, 350, 340, 345, 390, 400, 330);
    `, [prodAId, compAId, `TAP-${suffix}`, unitPcsId]);

    await client.query(`
      INSERT INTO unit_conversions (id, company_id, product_id, from_unit_id, to_unit_id, conversion_factor)
      VALUES ($1, $2, $3, $4, $5, '12.000000');
    `, [crypto.randomUUID(), compAId, prodAId, unitCtnId, unitPcsId]);

    await client.query(`
      INSERT INTO warehouse_zones (id, company_id, warehouse_id, zone_code, name, zone_type)
      VALUES ($1, $2, $3, 'ZN-A', 'Dry Ambient Zone', 'BULK_STORAGE');
    `, [zoneA1Id, compAId, whA1Id]);

    await client.query(`
      INSERT INTO warehouse_bins (id, company_id, warehouse_id, zone_id, aisle_code, rack_code, shelf_level, bin_code, max_capacity_qty, is_pickable)
      VALUES ($1, $2, $3, $4, 'A1', 'R1', 'L1', $5, '1000.000', true);
    `, [binA1Id, compAId, whA1Id, zoneA1Id, `BIN-A1-${suffix}`]);

    await client.query(`
      INSERT INTO suppliers (id, company_id, name, code, phone, city, current_balance)
      VALUES ($1, $2, 'Tapal Tea Suppliers', $3, '03001234567', 'Lahore', '0.00');
    `, [supplierId, compAId, `SUP-${suffix}`]);

    // Seed active batch and expired batch in WH A1
    const tenantAdmin: TenantContext = {
      userId,
      uid: `uid-badmin-${suffix}`,
      email: `badmin-${suffix}@test.pk`,
      fullName: 'Barcode Test Admin',
      isSuperAdmin: true,
      roleCode: 'SUPER_ADMIN',
      roleName: 'Super Admin',
      hierarchyLevel: 1,
      companyId: compAId,
      companyName: `Barcode Co A ${suffix}`,
      branchId: branchAId,
      distributorId: null,
      permissions: new Set(['barcode:view', 'barcode:create', 'barcode:delete', 'barcode:print']),
    };

    const tenantRestrictedSalesman: TenantContext = {
      userId: salesmanUserId,
      uid: `uid-bsm-${suffix}`,
      email: `bsalesman-${suffix}@test.pk`,
      fullName: 'Barcode Restricted Salesman',
      isSuperAdmin: false,
      roleCode: 'SALESMAN',
      roleName: 'Salesman',
      hierarchyLevel: 6,
      companyId: compAId,
      companyName: `Barcode Co A ${suffix}`,
      branchId: branchAId,
      distributorId: null,
      // Explicitly ONLY barcode:view (no purchases:create, logistics:create, inventory:create, stock_count:edit!)
      permissions: new Set(['barcode:view']),
    };

    const tenantCompB: TenantContext = {
      ...tenantAdmin,
      companyId: compBId,
      companyName: `Barcode Co B ${suffix}`,
      branchId: branchBId,
    };

    let activeTenant: TenantContext = tenantAdmin;

    const app = express();
    app.use(express.json());
    app.use((req: AuthRequest, _res, next) => {
      req.tenant = activeTenant;
      next();
    });
    app.use('/api/v1', barcodeRoutes);

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr: any = server.address();
    const baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;

    try {
      // Seed batches via recordStockIn
      const futureExp = new Date(Date.now() + 180 * 86_400_000).toISOString().slice(0, 10);
      const pastExp = new Date(Date.now() - 15 * 86_400_000).toISOString().slice(0, 10);

      const { activeBatch, expiredBatch } = await withTenantTx(tenantAdmin, async (tx) => {
        const resA = await recordStockIn(tx, {
          companyId: compAId,
          warehouseId: whA1Id,
          productId: prodAId,
          batchNumber: `B-ACT-${suffix}`,
          expiryDate: futureExp,
          qtyBaseUnits: 50,
          unitCostBase: 300,
          movementType: 'OPENING',
          referenceType: 'TEST_SEED',
          referenceId: crypto.randomUUID(),
          createdBy: userId,
        });
        const resE = await recordStockIn(tx, {
          companyId: compAId,
          warehouseId: whA1Id,
          productId: prodAId,
          batchNumber: `B-EXP-${suffix}`,
          expiryDate: pastExp,
          qtyBaseUnits: 10,
          unitCostBase: 300,
          movementType: 'OPENING',
          referenceType: 'TEST_SEED',
          referenceId: crypto.randomUUID(),
          createdBy: userId,
        });
        return { activeBatch: resA.batch, expiredBatch: resE.batch };
      });

      // 2. Register SKU (EAN-13), Carton (12x), Active Batch QR, Expired Batch QR, Location QR + Duplicate Check
      const skuRes = await httpReq(baseUrl, 'POST', '/barcode/register', {
        entityType: 'SKU',
        barcodeFormat: 'EAN13',
        autoGenerate: true,
        productId: prodAId,
        unitId: unitPcsId,
        isPrimary: true,
      });
      assert(skuRes.status === 201 && isValidEAN13(skuRes.json.barcodeValue), 'Auto SKU EAN-13 generation failed');
      const skuCode = skuRes.json.barcodeValue;

      // Reject invalid check digit EAN-13
      const badSku = await httpReq(baseUrl, 'POST', '/barcode/register', {
        entityType: 'SKU',
        barcodeFormat: 'EAN13',
        barcodeValue: `${skuCode.slice(0, 12)}${skuCode[12] === '0' ? '1' : '0'}`,
        autoGenerate: false,
        productId: prodAId,
      });
      assert(badSku.status === 400, `Invalid check digit should return 400, got ${badSku.status}`);

      // Reject duplicate barcode
      const dupRes = await httpReq(baseUrl, 'POST', '/barcode/register', {
        entityType: 'CARTON',
        barcodeFormat: 'EAN13',
        barcodeValue: skuCode,
        autoGenerate: false,
        productId: prodAId,
        unitId: unitCtnId,
        unitsPerScan: 12,
      });
      assert(dupRes.status === 409, `Duplicate barcode must return 409, got ${dupRes.status}`);

      // Register valid Carton barcode (EAN-8, 12x unitsPerScan)
      const ctnRes = await httpReq(baseUrl, 'POST', '/barcode/register', {
        entityType: 'CARTON',
        barcodeFormat: 'EAN8',
        autoGenerate: true,
        productId: prodAId,
        unitId: unitCtnId,
        unitsPerScan: 12,
      });
      assert(ctnRes.status === 201 && isValidEAN8(ctnRes.json.barcodeValue), 'Carton EAN-8 registration failed');
      const cartonCode = ctnRes.json.barcodeValue;

      // Bulk generate Batch QRs and Location QRs
      const bulkBatch = await httpReq(baseUrl, 'POST', '/barcode/generate-bulk', {
        mode: 'BATCH_QR',
        warehouseId: whA1Id,
      });
      assert(bulkBatch.status === 201 && bulkBatch.json.createdCount >= 2, 'Bulk Batch QR generation failed');

      const bulkLoc = await httpReq(baseUrl, 'POST', '/barcode/generate-bulk', {
        mode: 'LOCATION_QR',
        warehouseId: whA1Id,
      });
      assert(bulkLoc.status === 201 && bulkLoc.json.createdCount >= 1, 'Bulk Location QR generation failed');

      const overviewRes = await httpReq(baseUrl, 'GET', '/barcode/overview');
      assert(overviewRes.status === 200, 'Overview load failed');
      const activeBqrRow = overviewRes.json.registry.find((r: any) => r.batchId === activeBatch.id);
      const expiredBqrRow = overviewRes.json.registry.find((r: any) => r.batchId === expiredBatch.id);
      const locQrRow = overviewRes.json.registry.find((r: any) => r.binId === binA1Id);
      assert(activeBqrRow && expiredBqrRow && locQrRow, 'Generated Batch QRs and Location QR must appear in registry');
      assert(activeBqrRow.qrPayload?.bno === activeBatch.batchNumber && activeBqrRow.qrPayload?.exp === futureExp, 'Batch QR payload must identify batch and expiry');

      console.log('[PASS] 2. SKU/Carton/BatchQR/LocationQR registration, check-digit & duplicate validation');

      // 3. Scan Resolution + Expiry Verification
      const lookupActive = await httpReq(baseUrl, 'POST', '/barcode/scan/resolve', {
        barcodeValue: activeBqrRow.barcodeValue,
        warehouseId: whA1Id,
      });
      assert(lookupActive.status === 200 && lookupActive.json.batch?.expiryStatus === 'ACTIVE', 'Active Batch QR lookup failed');

      const lookupExpired = await httpReq(baseUrl, 'POST', '/barcode/scan/resolve', {
        barcodeValue: expiredBqrRow.barcodeValue,
        warehouseId: whA1Id,
      });
      assert(lookupExpired.status === 200 && lookupExpired.json.batch?.isExpired === true && lookupExpired.json.batch?.expiryStatus === 'EXPIRED', 'Expired Batch QR verification failed');

      console.log('[PASS] 3. Universal scan resolution & Batch/Expiry verification');

      // 4. Purchase Receiving Scan (blocks over-receiving, commits valid carton scan -> GRN + Put-Away + GL)
      const poId = crypto.randomUUID();
      await client.query(`
        INSERT INTO purchases (id, company_id, branch_id, warehouse_id, supplier_id, po_number, status, order_date, subtotal, tax_total, net_total, created_by)
        VALUES ($1, $2, $3, $4, $5, $6, 'PO_ISSUED', $7, '3600.00', '0.00', '3600.00', $8);
      `, [poId, compAId, branchAId, whA1Id, supplierId, `PO-SC-${suffix}`, today, userId]);
      await client.query(`
        INSERT INTO purchase_items (id, purchase_id, product_id, unit_id, ordered_qty, base_qty, unit_price, tax_amount, line_total)
        VALUES ($1, $2, $3, $4, '1.000', '12.000', '3600.0000', '0.00', '3600.00');
      `, [crypto.randomUUID(), poId, prodAId, unitCtnId]);

      // Over-scan 2 cartons (24 base units > 12 PO qty) -> must reject 400
      const poOver = await httpReq(baseUrl, 'POST', '/barcode/scan/purchase-receive', {
        purchaseId: poId,
        supplierInvoiceNo: `INV-${suffix}`,
        receivedDate: today,
        scans: [{ barcodeValue: cartonCode, scanCount: 2 }],
      });
      assert(poOver.status === 400, `PO over-receiving scan must fail 400, got ${poOver.status}`);

      // Valid scan 1 carton (12 base units) + Location QR -> GRN + Auto Put-Away
      const poOk = await httpReq(baseUrl, 'POST', '/barcode/scan/purchase-receive', {
        purchaseId: poId,
        supplierInvoiceNo: `INV-${suffix}`,
        receivedDate: today,
        defaultBatchNumber: activeBatch.batchNumber,
        defaultExpiryDate: futureExp,
        targetBinId: binA1Id,
        autoCompletePutAway: true,
        scans: [{ barcodeValue: cartonCode, scanCount: 1 }],
      });
      assert(poOk.status === 201 && poOk.json.committed === true && poOk.json.poStatus === 'RECEIVED', 'PO scan receiving failed');

      console.log('[PASS] 4. Purchase Receiving Scan (quantity validation + GRN + GL + Put-Away)');

      // 5. Stock Transfer Scan (blocks expired batch QR, succeeds for active batch QR)
      const trExp = await httpReq(baseUrl, 'POST', '/barcode/scan/stock-transfer', {
        sourceWarehouseId: whA1Id,
        destWarehouseId: whA2Id,
        scans: [{ barcodeValue: expiredBqrRow.barcodeValue, scanCount: 2 }],
      });
      assert(trExp.status === 400, `Expired batch stock transfer scan must be blocked (400), got ${trExp.status}`);

      const trOk = await httpReq(baseUrl, 'POST', '/barcode/scan/stock-transfer', {
        sourceWarehouseId: whA1Id,
        destWarehouseId: whA2Id,
        sourceLocationCode: locQrRow.barcodeValue,
        scans: [{ barcodeValue: activeBqrRow.barcodeValue, scanCount: 5 }],
      });
      assert(trOk.status === 201 && trOk.json.movedItems?.[0]?.qtyBaseUnits === 5, 'Valid stock transfer scan failed');

      console.log('[PASS] 5. Stock Transfer Scan (blocks expired batch & executes FEFO transfer)');

      // 6. Sales Picking Scan (blocks expired batch & over-pick, succeeds on valid pick list)
      const pickId = crypto.randomUUID();
      await client.query(`
        INSERT INTO pick_lists (id, company_id, branch_id, warehouse_id, pick_number, picking_strategy, status, created_by)
        VALUES ($1, $2, $3, $4, $5, 'BATCH_WISE', 'IN_PROGRESS', $6);
      `, [pickId, compAId, branchAId, whA1Id, `PK-SC-${suffix}`, userId]);
      await client.query(`
        INSERT INTO pick_list_items (id, pick_list_id, product_id, batch_id, bin_id, requested_base_qty, picked_base_qty, short_picked_base_qty, status)
        VALUES ($1, $2, $3, $4, $5, '4.000', '0.000', '0.000', 'PENDING');
      `, [crypto.randomUUID(), pickId, prodAId, activeBatch.id, binA1Id]);

      const pickExp = await httpReq(baseUrl, 'POST', '/barcode/scan/sales-pick', {
        pickListId: pickId,
        scans: [{ barcodeValue: expiredBqrRow.barcodeValue, scanCount: 1 }],
      });
      assert(pickExp.status === 400, `Expired batch sales picking must fail 400, got ${pickExp.status}`);

      const pickOver = await httpReq(baseUrl, 'POST', '/barcode/scan/sales-pick', {
        pickListId: pickId,
        scans: [{ barcodeValue: activeBqrRow.barcodeValue, scanCount: 10 }],
      });
      assert(pickOver.status === 400, `Over-pick beyond requested qty must fail 400, got ${pickOver.status}`);

      const pickOk = await httpReq(baseUrl, 'POST', '/barcode/scan/sales-pick', {
        pickListId: pickId,
        finalizePick: true,
        scans: [
          { barcodeValue: locQrRow.barcodeValue, scanCount: 1 },
          { barcodeValue: activeBqrRow.barcodeValue, scanCount: 4 },
        ],
      });
      assert(pickOk.status === 200 && pickOk.json.pickList?.status === 'PICKED', 'Sales picking scan confirmation failed');

      console.log('[PASS] 6. Sales Picking Scan (expired batch & over-pick blocked; valid pick confirmed)');

      // 7. Physical Stock Count Scan (integrates with stockCountSessions & recordPhysicalCounts)
      const countSess = await withTenantTx(tenantAdmin, async (tx) => {
        return await createStockCountSession(tx, {
          companyId: compAId,
          warehouseId: whA1Id,
          title: `Barcode Count ${suffix}`,
          countDate: today,
          countScope: 'FULL_WAREHOUSE',
          countLockMode: 'SAFE_RECONCILE',
          startImmediately: true,
          userId,
          userEmail: tenantAdmin.email,
        });
      });

      const scOk = await httpReq(baseUrl, 'POST', '/barcode/scan/stock-count', {
        sessionId: countSess.session.id,
        scans: [
          { barcodeValue: activeBqrRow.barcodeValue, scanCount: 57, condition: 'GOOD', mode: 'SET' },
          { barcodeValue: expiredBqrRow.barcodeValue, scanCount: 10, condition: 'EXPIRED', mode: 'SET' },
        ],
      });
      assert(scOk.status === 200 && Number(scOk.json.session.countedLines) === 2, 'Stock count scan update failed');

      console.log('[PASS] 7. Physical Stock Count Scan (live integration with stock count sessions)');

      // 8. Business Rule 4: Scanning cannot bypass operational inventory/purchase/logistics/stock_count permissions
      activeTenant = tenantRestrictedSalesman;
      const smLookup = await httpReq(baseUrl, 'POST', '/barcode/scan/resolve', {
        barcodeValue: skuCode,
      });
      assert(smLookup.status === 200, 'User with barcode:view should be able to scan lookup');

      const smTransfer = await httpReq(baseUrl, 'POST', '/barcode/scan/stock-transfer', {
        sourceWarehouseId: whA1Id,
        destWarehouseId: whA2Id,
        scans: [{ barcodeValue: skuCode, scanCount: 1 }],
      });
      assert(smTransfer.status === 403, `Barcode scan must NOT bypass inventory:create permission, got ${smTransfer.status}`);

      const smPo = await httpReq(baseUrl, 'POST', '/barcode/scan/purchase-receive', {
        purchaseId: poId,
        supplierInvoiceNo: 'INV-X',
        receivedDate: today,
        scans: [{ barcodeValue: skuCode, scanCount: 1 }],
      });
      assert(smPo.status === 403, `Barcode scan must NOT bypass purchases:create permission, got ${smPo.status}`);

      const smPick = await httpReq(baseUrl, 'POST', '/barcode/scan/sales-pick', {
        pickListId: pickId,
        scans: [{ barcodeValue: skuCode, scanCount: 1 }],
      });
      assert(smPick.status === 403, `Barcode scan must NOT bypass logistics:create permission, got ${smPick.status}`);

      const smCount = await httpReq(baseUrl, 'POST', '/barcode/scan/stock-count', {
        sessionId: countSess.session.id,
        scans: [{ barcodeValue: activeBqrRow.barcodeValue, scanCount: 1 }],
      });
      assert(smCount.status === 403, `Barcode scan must NOT bypass stock_count:edit permission, got ${smCount.status}`);

      console.log('[PASS] 8. RBAC Permission Enforcement (scanning never bypasses operational permissions)');

      // 9. Multi-Tenant PostgreSQL RLS Isolation between Company A and Company B
      activeTenant = tenantCompB;
      const compBOverview = await httpReq(baseUrl, 'GET', '/barcode/overview');
      assert(compBOverview.status === 200 && compBOverview.json.registry.length === 0, 'Company B must not see Company A barcodes');
      const compBLookupA = await httpReq(baseUrl, 'POST', '/barcode/scan/resolve', {
        barcodeValue: skuCode,
      });
      assert(compBLookupA.status === 404, `Company B must not resolve Company A barcode, got ${compBLookupA.status}`);

      console.log('[PASS] 9. Multi-Tenant RLS Isolation verified');
      console.log('--- ALL 9 BARCODE & QR MODULE TESTS PASSED ---');
    } finally {
      server.close();
    }
  } finally {
    // Clean up test tenant data cleanly in reverse FK order
    const cleanupSql = [
      ['barcode_scan_logs', 'company_id'],
      ['barcode_registry', 'company_id'],
      ['stock_count_recounts', 'company_id'],
      ['stock_count_items', 'company_id'],
      ['stock_count_sessions', 'company_id'],
      ['stock_count_policies', 'company_id'],
      ['warehouse_bin_movements', 'company_id'],
      ['bin_inventory', 'company_id'],
      ['pick_lists', 'company_id'],
      ['put_away_tasks', 'company_id'],
      ['goods_receipts', 'company_id'],
      ['tax_records', 'company_id'],
      ['warehouse_transfers', 'company_id'],
      ['purchases', 'company_id'],
      ['suppliers', 'company_id'],
      ['stock_movements', 'company_id'],
      ['inventory_balances', 'company_id'],
      ['stock_batches', 'company_id'],
      ['unit_conversions', 'company_id'],
      ['products', 'company_id'],
      ['product_units', 'company_id'],
      ['warehouse_bins', 'company_id'],
      ['warehouse_zones', 'company_id'],
      ['journal_entry_lines', 'company_id'],
      ['journal_entries', 'company_id'],
      ['financial_years', 'company_id'],
      ['accounts', 'company_id'],
      ['audit_logs', 'company_id'],
      ['warehouses', 'company_id'],
      ['branches', 'company_id'],
    ] as const;

    for (const [tbl, col] of cleanupSql) {
      await client.query(`DELETE FROM "${tbl}" WHERE "${col}" IN ($1, $2)`, [compAId, compBId]);
    }
    await client.query(`DELETE FROM companies WHERE id IN ($1, $2)`, [compAId, compBId]);
    await client.query(`DELETE FROM organizations WHERE id = $1`, [orgId]);
    await client.query(`DELETE FROM users WHERE id IN ($1, $2)`, [userId, salesmanUserId]);

    client.release();
    await adminPool.end();
    await appPool.end();
  }
}

main().catch((err) => {
  console.error('BARCODE TEST FAILURE:', err);
  process.exit(1);
});
