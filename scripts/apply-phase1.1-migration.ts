import * as dotenv from 'dotenv';
import * as fs from 'fs';
import * as path from 'path';
import pg from 'pg';

dotenv.config();

async function main() {
  const sqlPath = path.resolve(process.cwd(), 'drizzle/0002_phase1_1_rls_consistency_and_rbac_cleanup.sql');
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
    console.log('Migration 0002_phase1_1_rls_consistency_and_rbac_cleanup.sql applied successfully.');

    const policyConsistency = await client.query(`
      SELECT
        count(*) FILTER (
          WHERE qual LIKE '%current_setting(''app.company_id''::text, true), ''''::text), ''''::text) = ''''::text%'
            AND qual LIKE '%current_setting(''app.current_company_id''::text, true), ''''::text), ''''::text) = ''''::text%'
            AND with_check LIKE '%current_setting(''app.company_id''::text, true), ''''::text), ''''::text) = ''''::text%'
            AND with_check LIKE '%current_setting(''app.current_company_id''::text, true), ''''::text), ''''::text) = ''''::text%'
        )::int AS both_vars_fallback,
        count(*) FILTER (
          WHERE NOT (
            qual LIKE '%current_setting(''app.company_id''::text, true), ''''::text), ''''::text) = ''''::text%'
            AND qual LIKE '%current_setting(''app.current_company_id''::text, true), ''''::text), ''''::text) = ''''::text%'
          )
        )::int AS single_var_fallback,
        count(*)::int AS total_policies
      FROM pg_policies
      WHERE schemaname = 'public' AND policyname = 'tenant_isolation'
    `);
    console.log('RLS Policy Fallback Consistency:', policyConsistency.rows[0]);

    const rlsFlags = await client.query(`
      SELECT
        count(*) FILTER (WHERE c.relrowsecurity = true)::int AS enabled_count,
        count(*) FILTER (WHERE c.relforcerowsecurity = true)::int AS forced_count,
        count(*) FILTER (WHERE c.relrowsecurity = false AND c.relforcerowsecurity = true)::int AS disabled_but_forced_count
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r'
    `);
    console.log('RLS Class Flags:', rlsFlags.rows[0]);

    const compFlag = await client.query(`
      SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = 'companies'
    `);
    console.log('companies RLS flags:', compFlag.rows[0]);

    const roleCounts = await client.query(`
      SELECT r.code, count(rp.permission_id)::int AS perm_count
      FROM roles r
      LEFT JOIN role_permissions rp ON rp.role_id = r.id
      GROUP BY r.code
      ORDER BY r.code
    `);
    console.log('Updated role permission counts:');
    console.table(roleCounts.rows);

    const glCheck = await client.query(`
      SELECT
        COALESCE(SUM(debit - credit), 0)::numeric(18,2) AS gl_line_diff
      FROM journal_entry_lines
    `);
    const glHeader = await client.query(`
      SELECT
        COALESCE(SUM(total_debit - total_credit), 0)::numeric(18,2) AS gl_header_diff
      FROM journal_entries
    `);
    const negStock = await client.query(`
      SELECT count(*)::int AS neg_stock_rows FROM inventory_balances WHERE available_qty < 0
    `);
    const negDistStock = await client.query(`
      SELECT count(*)::int AS neg_dist_stock_rows FROM distributor_inventory_balances WHERE available_qty < 0
    `);
    console.log('Invariants:', {
      ...glCheck.rows[0],
      ...glHeader.rows[0],
      ...negStock.rows[0],
      ...negDistStock.rows[0],
    });

    if (policyConsistency.rows[0].single_var_fallback !== 0) {
      throw new Error(`Expected 0 single-var fallback policies, got ${policyConsistency.rows[0].single_var_fallback}`);
    }
    if (rlsFlags.rows[0].disabled_but_forced_count !== 0) {
      throw new Error(`Expected 0 disabled-but-forced tables, got ${rlsFlags.rows[0].disabled_but_forced_count}`);
    }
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
