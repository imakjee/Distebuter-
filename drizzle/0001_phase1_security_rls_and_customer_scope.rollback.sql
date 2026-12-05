-- Rollback for: 0001_phase1_security_rls_and_customer_scope.sql
-- WARNING: Executing this rollback removes RLS protection from the 14 child-item tables
-- and drops user_roles.customer_id linkage. Use ONLY in an emergency.

DROP POLICY IF EXISTS "tenant_isolation" ON "distributor_grn_items";
ALTER TABLE "distributor_grn_items" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "distributor_grn_items" DISABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "tenant_isolation" ON "goods_receipt_items";
ALTER TABLE "goods_receipt_items" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "goods_receipt_items" DISABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "tenant_isolation" ON "packing_carton_items";
ALTER TABLE "packing_carton_items" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "packing_carton_items" DISABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "tenant_isolation" ON "payroll_items";
ALTER TABLE "payroll_items" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "payroll_items" DISABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "tenant_isolation" ON "pick_list_items";
ALTER TABLE "pick_list_items" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "pick_list_items" DISABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "tenant_isolation" ON "purchase_items";
ALTER TABLE "purchase_items" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "purchase_items" DISABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "tenant_isolation" ON "return_items";
ALTER TABLE "return_items" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "return_items" DISABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "tenant_isolation" ON "sales_invoice_items";
ALTER TABLE "sales_invoice_items" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "sales_invoice_items" DISABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "tenant_isolation" ON "sales_order_items";
ALTER TABLE "sales_order_items" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "sales_order_items" DISABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "tenant_isolation" ON "secondary_invoice_items";
ALTER TABLE "secondary_invoice_items" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "secondary_invoice_items" DISABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "tenant_isolation" ON "secondary_order_items";
ALTER TABLE "secondary_order_items" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "secondary_order_items" DISABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "tenant_isolation" ON "secondary_return_items";
ALTER TABLE "secondary_return_items" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "secondary_return_items" DISABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "tenant_isolation" ON "tertiary_sales_items";
ALTER TABLE "tertiary_sales_items" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "tertiary_sales_items" DISABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "tenant_isolation" ON "warehouse_transfer_items";
ALTER TABLE "warehouse_transfer_items" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "warehouse_transfer_items" DISABLE ROW LEVEL SECURITY;

DROP INDEX IF EXISTS "idx_user_roles_customer";
ALTER TABLE "user_roles" DROP COLUMN IF EXISTS "customer_id";
