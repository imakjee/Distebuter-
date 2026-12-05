import * as dotenv from 'dotenv';
dotenv.config();

import pg from 'pg';

const { Pool } = pg;
const pool = new Pool({
  host: process.env.SQL_HOST,
  user: process.env.SQL_ADMIN_USER,
  password: process.env.SQL_ADMIN_PASSWORD,
  database: process.env.SQL_DB_NAME,
  ssl: false,
});

async function main() {
  const client = await pool.connect();
  try {
    console.log('Seeding demonstration Claims & Settlements data for Crescent FMCG...');
    await client.query('BEGIN');

    const compRes = await client.query("SELECT id FROM companies WHERE code = 'CRESCENT-FMCG'");
    if (compRes.rows.length === 0) {
      console.log('Crescent FMCG company not found, skipping claims seed.');
      await client.query('ROLLBACK');
      return;
    }
    const companyId = compRes.rows[0].id;

    // Check if claims already exist
    const countRes = await client.query('SELECT count(*)::int as count FROM claims WHERE company_id = $1', [companyId]);
    if (countRes.rows[0].count > 0) {
      console.log(`Claims already exist (${countRes.rows[0].count} records). Skipping demo seed.`);
      await client.query('ROLLBACK');
      return;
    }

    const branchRes = await client.query('SELECT id FROM branches WHERE company_id = $1 ORDER BY created_at ASC', [companyId]);
    const brLhe = branchRes.rows[0]?.id;
    const brKhi = branchRes.rows[1]?.id || brLhe;

    const distRes = await client.query('SELECT id, business_name FROM distributors WHERE company_id = $1 ORDER BY created_at ASC', [companyId]);
    const distMehran = distRes.rows[0]?.id;
    const distAlfatah = distRes.rows[1]?.id || distMehran;

    const custRes = await client.query('SELECT id, shop_name FROM customers WHERE company_id = $1 ORDER BY created_at ASC', [companyId]);
    const custMadina = custRes.rows[1]?.id || custRes.rows[0]?.id;

    const prodRes = await client.query('SELECT id, sku, name, trade_price, base_unit_id FROM products WHERE company_id = $1 ORDER BY created_at ASC', [companyId]);
    const prodTea = prodRes.rows[0]; // Danedar Leaf Tea
    const prodJuice = prodRes.rows[1]; // Mango Nectar Tetra 1000ml
    const prodSoap = prodRes.rows[2]; // Herbal Soap

    const whRes = await client.query("SELECT id FROM warehouses WHERE company_id = $1 AND warehouse_type != 'VAN' ORDER BY created_at ASC", [companyId]);
    const whLhe = whRes.rows[0]?.id;
    const whKhi = whRes.rows[1]?.id || whLhe;

    const invRes = await client.query('SELECT id, invoice_number FROM sales_invoices WHERE company_id = $1 LIMIT 1', [companyId]);
    const primaryInvoice = invRes.rows[0];

    const userRes = await client.query('SELECT id, full_name FROM users LIMIT 1');
    const actorId = userRes.rows[0]?.id;
    const actorName = userRes.rows[0]?.full_name || 'Sidra Ismail';

    const samplePngB64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

    // -------------------------------------------------------------------------
    // 1. CLAIM 1: REGISTERED (Transit Moisture Damage, pending verification)
    // -------------------------------------------------------------------------
    const claim1Res = await client.query(
      `INSERT INTO claims (
        company_id, branch_id, claim_number, claim_type, party_type, distributor_id,
        invoice_source, sales_invoice_id, warehouse_id, claim_date, preferred_settlement_mode,
        reason, description, claimed_qty_base, claimed_amount, status, created_by
      ) VALUES (
        $1, $2, 'CLM-202612-0001', 'DAMAGED_GOODS', 'DISTRIBUTOR', $3,
        $4, $5, $6, '2026-12-01', 'REPLACEMENT_GOODS',
        'Rain moisture transit damage on Mango Nectar cartons',
        'Consignment received with 12 soaked cartons during monsoon transport from Lahore depot.',
        12.000, 2580.00, 'REGISTERED', $7
      ) RETURNING id`,
      [
        companyId,
        brLhe,
        distAlfatah,
        primaryInvoice ? 'PRIMARY_INVOICE' : 'NONE',
        primaryInvoice ? primaryInvoice.id : null,
        whLhe,
        actorId,
      ]
    );
    const c1Id = claim1Res.rows[0].id;

    await client.query(
      `INSERT INTO claim_items (
        claim_id, company_id, product_id, unit_id, claimed_qty, claimed_qty_base,
        unit_price, claimed_amount, disposition, condition_notes
      ) VALUES ($1, $2, $3, $4, 12.000, 12.000, 215.0000, 2580.00, 'QUARANTINE_DAMAGED', 'Damp packaging with crushed tetra seals')`,
      [c1Id, companyId, prodJuice.id, prodJuice.base_unit_id]
    );

    await client.query(
      `INSERT INTO claim_attachments (
        claim_id, company_id, file_name, mime_type, file_size_bytes, attachment_category,
        data_base64, uploaded_by
      ) VALUES ($1, $2, 'damaged_carton_inspection.png', 'image/png', 68, 'PHOTO_EVIDENCE', $3, $4)`,
      [c1Id, companyId, samplePngB64, actorId]
    );

    await client.query(
      `INSERT INTO claim_history (
        claim_id, company_id, action, from_status, to_status, notes, actor_id, actor_name
      ) VALUES ($1, $2, 'REGISTERED', NULL, 'REGISTERED', 'Registered DAMAGED GOODS claim for Al-Fatah Enterprises Lahore (12.000 base units, Rs. 2,580.00)', $3, $4)`,
      [c1Id, companyId, actorId, actorName]
    );

    // -------------------------------------------------------------------------
    // 2. CLAIM 2: VERIFIED (Expiry Claim, verified by QC, awaiting approval)
    // -------------------------------------------------------------------------
    const claim2Res = await client.query(
      `INSERT INTO claims (
        company_id, branch_id, claim_number, claim_type, party_type, distributor_id,
        warehouse_id, claim_date, preferred_settlement_mode,
        reason, description, claimed_qty_base, claimed_amount,
        verified_amount, verification_notes, verified_by, verified_at,
        status, created_by
      ) VALUES (
        $1, $2, 'CLM-202611-0002', 'EXPIRY', 'DISTRIBUTOR', $3,
        $4, '2026-11-14', 'CREDIT_NOTE',
        'Batch near expiry recall from distributor retail outlets',
        '6 pouches of Danedar Leaf Tea 450g returned by retailers past 30-day freshness window.',
        6.000, 4050.00,
        4050.00, 'Physical seals and lot codes verified at Karachi Port WH. Eligible for expiry credit note.', $5, NOW() - INTERVAL '2 days',
        'VERIFIED', $5
      ) RETURNING id`,
      [companyId, brKhi, distMehran, whKhi, actorId]
    );
    const c2Id = claim2Res.rows[0].id;

    await client.query(
      `INSERT INTO claim_items (
        claim_id, company_id, product_id, unit_id, claimed_qty, claimed_qty_base,
        verified_qty_base, unit_price, claimed_amount, disposition, condition_notes
      ) VALUES ($1, $2, $3, $4, 6.000, 6.000, 6.000, 675.0000, 4050.00, 'EXPIRED_SCRAP', 'Expired batch confirmed by warehouse inspector')`,
      [c2Id, companyId, prodTea.id, prodTea.base_unit_id]
    );

    await client.query(
      `INSERT INTO claim_history (
        claim_id, company_id, action, from_status, to_status, notes, actor_id, actor_name
      ) VALUES
      ($1, $2, 'REGISTERED', NULL, 'REGISTERED', 'Registered EXPIRY claim for Mehran Trading Syndicate (Rs. 4,050.00)', $3, $4),
      ($1, $2, 'VERIFIED', 'REGISTERED', 'VERIFIED', 'Physical seals and lot codes verified at Karachi Port WH. Verified Rs. 4,050.00', $3, $4)`,
      [c2Id, companyId, actorId, actorName]
    );

    // -------------------------------------------------------------------------
    // 3. CLAIM 3: APPROVED (Short Supply Claim, approved, ready for settlement)
    // -------------------------------------------------------------------------
    const claim3Res = await client.query(
      `INSERT INTO claims (
        company_id, branch_id, claim_number, claim_type, party_type, distributor_id,
        invoice_source, sales_invoice_id, warehouse_id, claim_date, preferred_settlement_mode,
        reason, description, claimed_qty_base, claimed_amount,
        verified_amount,
        approved_qty_base, approved_amount, remaining_amount, approval_notes, approved_by, approved_at,
        status, created_by
      ) VALUES (
        $1, $2, 'CLM-202611-0003', 'SHORT_SUPPLY', 'DISTRIBUTOR', $3,
        $4, $5, $6, '2026-11-06', 'CREDIT_NOTE',
        'Short delivery of 8 units on primary delivery challan',
        'Physical count at un-stuffing revealed carton shortage against invoice challan tally.',
        8.000, 5400.00,
        5400.00,
        8.000, 5400.00, 5400.00, 'Approved short supply credit note per signed carrier delivery discrepancy note.', $7, NOW() - INTERVAL '1 day',
        'APPROVED', $7
      ) RETURNING id`,
      [
        companyId,
        brLhe,
        distAlfatah,
        primaryInvoice ? 'PRIMARY_INVOICE' : 'NONE',
        primaryInvoice ? primaryInvoice.id : null,
        whLhe,
        actorId,
      ]
    );
    const c3Id = claim3Res.rows[0].id;

    await client.query(
      `INSERT INTO claim_items (
        claim_id, company_id, product_id, unit_id, claimed_qty, claimed_qty_base,
        verified_qty_base, approved_qty_base, unit_price, claimed_amount, approved_amount, disposition
      ) VALUES ($1, $2, $3, $4, 8.000, 8.000, 8.000, 8.000, 675.0000, 5400.00, 5400.00, 'NO_STOCK_MOVEMENT')`,
      [c3Id, companyId, prodTea.id, prodTea.base_unit_id]
    );

    await client.query(
      `INSERT INTO claim_history (
        claim_id, company_id, action, from_status, to_status, notes, actor_id, actor_name
      ) VALUES
      ($1, $2, 'REGISTERED', NULL, 'REGISTERED', 'Registered SHORT SUPPLY claim (Rs. 5,400.00)', $3, $4),
      ($1, $2, 'VERIFIED', 'REGISTERED', 'VERIFIED', 'Challan tally cross-verified with carrier', $3, $4),
      ($1, $2, 'APPROVED', 'VERIFIED', 'APPROVED', 'Approved for credit note settlement — Approved Rs. 5,400.00', $3, $4)`,
      [c3Id, companyId, actorId, actorName]
    );

    // -------------------------------------------------------------------------
    // 4. CLAIM 4: SETTLED (Sales Return Claim, fully settled via Credit Note)
    // -------------------------------------------------------------------------
    const claim4Res = await client.query(
      `INSERT INTO claims (
        company_id, branch_id, claim_number, claim_type, party_type, distributor_id,
        invoice_source, sales_invoice_id, warehouse_id, claim_date, preferred_settlement_mode,
        reason, description, claimed_qty_base, claimed_amount,
        verified_amount,
        approved_qty_base, approved_amount, settled_amount, remaining_amount,
        status, created_by
      ) VALUES (
        $1, $2, 'CLM-202610-0004', 'SALES_RETURN', 'DISTRIBUTOR', $3,
        $4, $5, $6, '2026-10-18', 'CREDIT_NOTE',
        'Seasonal overstock return per distributor trade agreement',
        'Authorised return of slow-moving inventory from Q3 trade promotion campaign.',
        10.000, 6750.00,
        6750.00,
        10.000, 6750.00, 6750.00, 0.00,
        'SETTLED', $7
      ) RETURNING id`,
      [
        companyId,
        brLhe,
        distAlfatah,
        primaryInvoice ? 'PRIMARY_INVOICE' : 'NONE',
        primaryInvoice ? primaryInvoice.id : null,
        whLhe,
        actorId,
      ]
    );
    const c4Id = claim4Res.rows[0].id;

    await client.query(
      `INSERT INTO claim_items (
        claim_id, company_id, product_id, unit_id, claimed_qty, claimed_qty_base,
        verified_qty_base, approved_qty_base, unit_price, claimed_amount, approved_amount, settled_amount, disposition
      ) VALUES ($1, $2, $3, $4, 10.000, 10.000, 10.000, 10.000, 675.0000, 6750.00, 6750.00, 6750.00, 'RESTOCK_AVAILABLE')`,
      [c4Id, companyId, prodTea.id, prodTea.base_unit_id]
    );

    await client.query(
      `INSERT INTO claim_settlements (
        claim_id, company_id, branch_id, settlement_number, settlement_type,
        settlement_date, settled_amount, credit_note_number, notes, settled_by
      ) VALUES ($1, $2, $3, 'CLMS-261018-88', 'CREDIT_NOTE', '2026-10-22', 6750.00, 'CN-CLM-261018-42', 'Credit note posted to distributor AR balance', $4)`,
      [c4Id, companyId, brLhe, actorId]
    );

    await client.query(
      `INSERT INTO claim_history (
        claim_id, company_id, action, from_status, to_status, notes, actor_id, actor_name
      ) VALUES
      ($1, $2, 'REGISTERED', NULL, 'REGISTERED', 'Registered SALES RETURN claim (Rs. 6,750.00)', $3, $4),
      ($1, $2, 'VERIFIED', 'REGISTERED', 'VERIFIED', 'Inventory inspected and confirmed restockable', $3, $4),
      ($1, $2, 'APPROVED', 'VERIFIED', 'APPROVED', 'Approved for credit note issuance', $3, $4),
      ($1, $2, 'FULL_SETTLEMENT', 'APPROVED', 'SETTLED', 'CREDIT NOTE (CLMS-261018-88 / CN-CLM-261018-42) settled Rs. 6,750.00. Remaining: Rs. 0.00', $3, $4)`,
      [c4Id, companyId, actorId, actorName]
    );

    await client.query('COMMIT');
    console.log('Successfully seeded 4 demonstration claims (REGISTERED, VERIFIED, APPROVED, SETTLED) with aging history.');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Failed to seed sample claims:', err);
  } finally {
    client.release();
    await pool.end();
  }
}

main();
