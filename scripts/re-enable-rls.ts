import * as dotenv from 'dotenv';
import pg from 'pg';

dotenv.config();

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
    // 1. Get all tables in public schema
    const tablesRes = await client.query(`
      SELECT table_name 
      FROM information_schema.tables 
      WHERE table_schema = 'public' 
        AND table_type = 'BASE TABLE'
        AND table_name NOT IN ('users', 'organizations', 'roles', 'permissions', 'role_permissions', 'user_roles')
      ORDER BY table_name;
    `);

    console.log(`Found ${tablesRes.rows.length} tenant-scoped tables to protect with RLS.`);

    for (const row of tablesRes.rows) {
      const table = row.table_name;

      // Check if table has company_id
      const colRes = await client.query(`
        SELECT column_name 
        FROM information_schema.columns 
        WHERE table_schema = 'public' AND table_name = $1 AND column_name = 'company_id';
      `, [table]);

      if (colRes.rows.length > 0) {
        // Enable and Force RLS on company-scoped tables
        await client.query(`ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY;`);
        await client.query(`ALTER TABLE "${table}" FORCE ROW LEVEL SECURITY;`);

        // Drop existing policy if any
        await client.query(`DROP POLICY IF EXISTS "tenant_isolation" ON "${table}";`);
        // Create tenant_isolation policy compatible with withTenantTx (app.rls_mode + app.company_id) and app.current_company_id
        await client.query(`
          CREATE POLICY "tenant_isolation" ON "${table}"
          FOR ALL
          USING (
            (
              COALESCE(NULLIF(current_setting('app.rls_mode', true), ''), 'PERMISSIVE') <> 'STRICT'
              AND COALESCE(NULLIF(current_setting('app.company_id', true), ''), '') = ''
              AND COALESCE(NULLIF(current_setting('app.current_company_id', true), ''), '') = ''
            )
            OR company_id::text = NULLIF(current_setting('app.company_id', true), '')
            OR company_id::text = NULLIF(current_setting('app.current_company_id', true), '')
          )
          WITH CHECK (
            (
              COALESCE(NULLIF(current_setting('app.rls_mode', true), ''), 'PERMISSIVE') <> 'STRICT'
              AND COALESCE(NULLIF(current_setting('app.company_id', true), ''), '') = ''
              AND COALESCE(NULLIF(current_setting('app.current_company_id', true), ''), '') = ''
            )
            OR company_id::text = NULLIF(current_setting('app.company_id', true), '')
            OR company_id::text = NULLIF(current_setting('app.current_company_id', true), '')
          );
        `);
      } else {
        const CHILD_PARENT_MAP: Record<string, { parent: string; fk: string }> = {
          distributor_grn_items: { parent: 'distributor_goods_receipts', fk: 'distributor_grn_id' },
          goods_receipt_items: { parent: 'goods_receipts', fk: 'goods_receipt_id' },
          packing_carton_items: { parent: 'packing_cartons', fk: 'carton_id' },
          payroll_items: { parent: 'payroll_runs', fk: 'payroll_run_id' },
          pick_list_items: { parent: 'pick_lists', fk: 'pick_list_id' },
          purchase_items: { parent: 'purchases', fk: 'purchase_id' },
          return_items: { parent: 'returns', fk: 'return_id' },
          sales_invoice_items: { parent: 'sales_invoices', fk: 'sales_invoice_id' },
          sales_order_items: { parent: 'sales_orders', fk: 'sales_order_id' },
          secondary_invoice_items: { parent: 'secondary_invoices', fk: 'secondary_invoice_id' },
          secondary_order_items: { parent: 'secondary_orders', fk: 'secondary_order_id' },
          secondary_return_items: { parent: 'secondary_returns', fk: 'secondary_return_id' },
          tertiary_sales_items: { parent: 'tertiary_sales_reports', fk: 'tertiary_report_id' },
          warehouse_transfer_items: { parent: 'warehouse_transfers', fk: 'transfer_id' },
        };
        const childSpec = CHILD_PARENT_MAP[table];
        if (childSpec) {
          await client.query(`ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY;`);
          await client.query(`ALTER TABLE "${table}" FORCE ROW LEVEL SECURITY;`);
          await client.query(`DROP POLICY IF EXISTS "tenant_isolation" ON "${table}";`);
          await client.query(`
            CREATE POLICY "tenant_isolation" ON "${table}"
            FOR ALL
            USING (
              EXISTS (
                SELECT 1 FROM "${childSpec.parent}" p
                WHERE p.id = "${table}"."${childSpec.fk}"
                  AND (
                    (
                      COALESCE(NULLIF(current_setting('app.rls_mode', true), ''), 'PERMISSIVE') <> 'STRICT'
                      AND COALESCE(NULLIF(current_setting('app.company_id', true), ''), '') = ''
                      AND COALESCE(NULLIF(current_setting('app.current_company_id', true), ''), '') = ''
                    )
                    OR p.company_id::text = NULLIF(current_setting('app.company_id', true), '')
                    OR p.company_id::text = NULLIF(current_setting('app.current_company_id', true), '')
                  )
              )
            )
            WITH CHECK (
              EXISTS (
                SELECT 1 FROM "${childSpec.parent}" p
                WHERE p.id = "${table}"."${childSpec.fk}"
                  AND (
                    (
                      COALESCE(NULLIF(current_setting('app.rls_mode', true), ''), 'PERMISSIVE') <> 'STRICT'
                      AND COALESCE(NULLIF(current_setting('app.company_id', true), ''), '') = ''
                      AND COALESCE(NULLIF(current_setting('app.current_company_id', true), ''), '') = ''
                    )
                    OR p.company_id::text = NULLIF(current_setting('app.company_id', true), '')
                    OR p.company_id::text = NULLIF(current_setting('app.current_company_id', true), '')
                  )
              )
            );
          `);
        } else {
          // Global non-tenant table (e.g., companies)
          await client.query(`ALTER TABLE "${table}" NO FORCE ROW LEVEL SECURITY;`);
          await client.query(`ALTER TABLE "${table}" DISABLE ROW LEVEL SECURITY;`);
        }
      }
    }

    // Verify RLS status
    const rlsCount = await client.query(`
      SELECT count(*) as count 
      FROM pg_tables 
      WHERE schemaname = 'public' AND rowsecurity = true;
    `);

    console.log(`Successfully verified: ${rlsCount.rows[0].count} tables have Row-Level Security enabled!`);
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error('Error enabling RLS:', err);
  process.exit(1);
});
