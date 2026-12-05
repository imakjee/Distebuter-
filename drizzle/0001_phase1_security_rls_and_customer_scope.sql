-- Migration: 0001_phase1_security_rls_and_customer_scope.sql
-- Phase 1 Critical Security & Data Isolation Fixes (Pakistan National Multi-Company Distribution ERP)
-- Additive & idempotent. Preserves all existing tables, columns, and records.
--
-- Changes:
--   1. Adds nullable user_roles.customer_id FK -> customers(id) + index for strict CUSTOMER role ownership.
--   2. Enables & forces PostgreSQL Row-Level Security (RLS) with parent-join tenant_isolation
--      policies (SELECT, INSERT, UPDATE, DELETE) on all 14 child-item tables.

-- 1. CUSTOMER role ownership linkage (nullable, mirrors user_roles.distributor_id)
ALTER TABLE "user_roles"
  ADD COLUMN IF NOT EXISTS "customer_id" uuid REFERENCES "customers"("id");

CREATE INDEX IF NOT EXISTS "idx_user_roles_customer"
  ON "user_roles" ("customer_id");

-- 2. Enable & force RLS + parent-join tenant_isolation policies on all 14 child-item tables

-- 2.1 distributor_grn_items -> distributor_goods_receipts
ALTER TABLE "distributor_grn_items" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "distributor_grn_items" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "distributor_grn_items";
CREATE POLICY "tenant_isolation" ON "distributor_grn_items"
FOR ALL
USING (
  EXISTS (
    SELECT 1 FROM "distributor_goods_receipts" p
    WHERE p.id = "distributor_grn_items"."distributor_grn_id"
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
    SELECT 1 FROM "distributor_goods_receipts" p
    WHERE p.id = "distributor_grn_items"."distributor_grn_id"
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

-- 2.2 goods_receipt_items -> goods_receipts
ALTER TABLE "goods_receipt_items" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "goods_receipt_items" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "goods_receipt_items";
CREATE POLICY "tenant_isolation" ON "goods_receipt_items"
FOR ALL
USING (
  EXISTS (
    SELECT 1 FROM "goods_receipts" p
    WHERE p.id = "goods_receipt_items"."goods_receipt_id"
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
    SELECT 1 FROM "goods_receipts" p
    WHERE p.id = "goods_receipt_items"."goods_receipt_id"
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

-- 2.3 packing_carton_items -> packing_cartons
ALTER TABLE "packing_carton_items" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "packing_carton_items" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "packing_carton_items";
CREATE POLICY "tenant_isolation" ON "packing_carton_items"
FOR ALL
USING (
  EXISTS (
    SELECT 1 FROM "packing_cartons" p
    WHERE p.id = "packing_carton_items"."carton_id"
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
    SELECT 1 FROM "packing_cartons" p
    WHERE p.id = "packing_carton_items"."carton_id"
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

-- 2.4 payroll_items -> payroll_runs
ALTER TABLE "payroll_items" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "payroll_items" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "payroll_items";
CREATE POLICY "tenant_isolation" ON "payroll_items"
FOR ALL
USING (
  EXISTS (
    SELECT 1 FROM "payroll_runs" p
    WHERE p.id = "payroll_items"."payroll_run_id"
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
    SELECT 1 FROM "payroll_runs" p
    WHERE p.id = "payroll_items"."payroll_run_id"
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

-- 2.5 pick_list_items -> pick_lists
ALTER TABLE "pick_list_items" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "pick_list_items" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "pick_list_items";
CREATE POLICY "tenant_isolation" ON "pick_list_items"
FOR ALL
USING (
  EXISTS (
    SELECT 1 FROM "pick_lists" p
    WHERE p.id = "pick_list_items"."pick_list_id"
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
    SELECT 1 FROM "pick_lists" p
    WHERE p.id = "pick_list_items"."pick_list_id"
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

-- 2.6 purchase_items -> purchases
ALTER TABLE "purchase_items" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "purchase_items" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "purchase_items";
CREATE POLICY "tenant_isolation" ON "purchase_items"
FOR ALL
USING (
  EXISTS (
    SELECT 1 FROM "purchases" p
    WHERE p.id = "purchase_items"."purchase_id"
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
    SELECT 1 FROM "purchases" p
    WHERE p.id = "purchase_items"."purchase_id"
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

-- 2.7 return_items -> returns
ALTER TABLE "return_items" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "return_items" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "return_items";
CREATE POLICY "tenant_isolation" ON "return_items"
FOR ALL
USING (
  EXISTS (
    SELECT 1 FROM "returns" p
    WHERE p.id = "return_items"."return_id"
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
    SELECT 1 FROM "returns" p
    WHERE p.id = "return_items"."return_id"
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

-- 2.8 sales_invoice_items -> sales_invoices
ALTER TABLE "sales_invoice_items" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "sales_invoice_items" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "sales_invoice_items";
CREATE POLICY "tenant_isolation" ON "sales_invoice_items"
FOR ALL
USING (
  EXISTS (
    SELECT 1 FROM "sales_invoices" p
    WHERE p.id = "sales_invoice_items"."sales_invoice_id"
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
    SELECT 1 FROM "sales_invoices" p
    WHERE p.id = "sales_invoice_items"."sales_invoice_id"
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

-- 2.9 sales_order_items -> sales_orders
ALTER TABLE "sales_order_items" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "sales_order_items" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "sales_order_items";
CREATE POLICY "tenant_isolation" ON "sales_order_items"
FOR ALL
USING (
  EXISTS (
    SELECT 1 FROM "sales_orders" p
    WHERE p.id = "sales_order_items"."sales_order_id"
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
    SELECT 1 FROM "sales_orders" p
    WHERE p.id = "sales_order_items"."sales_order_id"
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

-- 2.10 secondary_invoice_items -> secondary_invoices
ALTER TABLE "secondary_invoice_items" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "secondary_invoice_items" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "secondary_invoice_items";
CREATE POLICY "tenant_isolation" ON "secondary_invoice_items"
FOR ALL
USING (
  EXISTS (
    SELECT 1 FROM "secondary_invoices" p
    WHERE p.id = "secondary_invoice_items"."secondary_invoice_id"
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
    SELECT 1 FROM "secondary_invoices" p
    WHERE p.id = "secondary_invoice_items"."secondary_invoice_id"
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

-- 2.11 secondary_order_items -> secondary_orders
ALTER TABLE "secondary_order_items" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "secondary_order_items" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "secondary_order_items";
CREATE POLICY "tenant_isolation" ON "secondary_order_items"
FOR ALL
USING (
  EXISTS (
    SELECT 1 FROM "secondary_orders" p
    WHERE p.id = "secondary_order_items"."secondary_order_id"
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
    SELECT 1 FROM "secondary_orders" p
    WHERE p.id = "secondary_order_items"."secondary_order_id"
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

-- 2.12 secondary_return_items -> secondary_returns
ALTER TABLE "secondary_return_items" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "secondary_return_items" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "secondary_return_items";
CREATE POLICY "tenant_isolation" ON "secondary_return_items"
FOR ALL
USING (
  EXISTS (
    SELECT 1 FROM "secondary_returns" p
    WHERE p.id = "secondary_return_items"."secondary_return_id"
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
    SELECT 1 FROM "secondary_returns" p
    WHERE p.id = "secondary_return_items"."secondary_return_id"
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

-- 2.13 tertiary_sales_items -> tertiary_sales_reports
ALTER TABLE "tertiary_sales_items" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "tertiary_sales_items" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "tertiary_sales_items";
CREATE POLICY "tenant_isolation" ON "tertiary_sales_items"
FOR ALL
USING (
  EXISTS (
    SELECT 1 FROM "tertiary_sales_reports" p
    WHERE p.id = "tertiary_sales_items"."tertiary_report_id"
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
    SELECT 1 FROM "tertiary_sales_reports" p
    WHERE p.id = "tertiary_sales_items"."tertiary_report_id"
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

-- 2.14 warehouse_transfer_items -> warehouse_transfers
ALTER TABLE "warehouse_transfer_items" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "warehouse_transfer_items" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "warehouse_transfer_items";
CREATE POLICY "tenant_isolation" ON "warehouse_transfer_items"
FOR ALL
USING (
  EXISTS (
    SELECT 1 FROM "warehouse_transfers" p
    WHERE p.id = "warehouse_transfer_items"."transfer_id"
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
    SELECT 1 FROM "warehouse_transfers" p
    WHERE p.id = "warehouse_transfer_items"."transfer_id"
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
