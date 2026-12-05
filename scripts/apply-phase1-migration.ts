import * as dotenv from 'dotenv';
import * as fs from 'fs';
import * as path from 'path';
import pg from 'pg';

dotenv.config();

const CHILD_TABLES = [
  'distributor_grn_items',
  'goods_receipt_items',
  'packing_carton_items',
  'payroll_items',
  'pick_list_items',
  'purchase_items',
  'return_items',
  'sales_invoice_items',
  'sales_order_items',
  'secondary_invoice_items',
  'secondary_order_items',
  'secondary_return_items',
  'tertiary_sales_items',
  'warehouse_transfer_items',
];

async function main() {
  const sqlPath = path.resolve(process.cwd(), 'drizzle/0001_phase1_security_rls_and_customer_scope.sql');
  const migrationSql = fs.readFileSync(sqlPath, 'utf8');

  const pool = new pg.Pool({
    host: process.env.SQL_HOST,
    port: Number(process.env.SQL_PORT || 5432),
    user: process.env.SQL_ADMIN_USER,
    password: process.env.SQL_ADMIN_PASSWORD,
    database: process.env.SQL_DB_NAME,
    ssl: false,
  });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(migrationSql);
    await client.query('COMMIT');
    console.log('Migration 0001_phase1_security_rls_and_customer_scope.sql applied successfully.');

    const colCheck = await client.query(`
      SELECT column_name, data_type, is_nullable
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'user_roles' AND column_name = 'customer_id'
    `);
    console.log('user_roles.customer_id:', colCheck.rows[0]);

    const rlsCheck = await client.query(
      `
      SELECT
        c.relname AS table_name,
        c.relrowsecurity AS rls_enabled,
        c.relforcerowsecurity AS rls_forced,
        (SELECT count(*)::int FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname) AS policy_count
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = ANY($1::text[])
      ORDER BY c.relname
      `,
      [CHILD_TABLES]
    );

    console.table(rlsCheck.rows);

    for (const t of CHILD_TABLES) {
      const row = rlsCheck.rows.find((r) => r.table_name === t);
      if (!row || !row.rls_enabled || !row.rls_forced || row.policy_count < 1) {
        throw new Error(`RLS verification failed for table ${t}: ${JSON.stringify(row)}`);
      }
    }

    const totalRls = await client.query(`
      SELECT
        count(*) FILTER (WHERE rowsecurity = true)::int AS rls_enabled_count,
        count(*) FILTER (WHERE rowsecurity = false)::int AS rls_disabled_count,
        count(*)::int AS total_tables
      FROM pg_tables
      WHERE schemaname = 'public'
    `);
    console.log('Public schema RLS totals:', totalRls.rows[0]);

    const glCheck = await client.query(`
      SELECT
        COALESCE(SUM(debit - credit), 0)::numeric(18,2) AS gl_line_diff
      FROM journal_entry_lines
    `);
    const negStock = await client.query(`
      SELECT count(*)::int AS neg_stock_rows
      FROM inventory_balances
      WHERE available_qty < 0
    `);
    console.log('Invariants:', { ...glCheck.rows[0], ...negStock.rows[0] });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
