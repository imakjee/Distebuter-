-- Phase 1.1 Security Gap Remediation Migration
-- 1. Align all company_id-bearing parent-table RLS policies (120 tables) with
--    the stricter 14 child-table RLS policies by requiring BOTH app.company_id
--    AND app.current_company_id to be empty before permitting PERMISSIVE CLI fallback.
-- 2. Clear residual FORCE ROW LEVEL SECURITY flag on global table public.companies.
-- 3. Remove 5 confirmed unnecessary role_permissions rows:
--    - DISTRIBUTOR: accounting:view, accounting:print (route already enforces 403)
--    - SALESMAN: logistics:view, logistics:print, barcode:view (internal WMS modules)
--    (SALESMAN warehouses:view is intentionally retained: required by Sales Order UI dropdown.)

DO $$
DECLARE
  rec RECORD;
BEGIN
  FOR rec IN
    SELECT t.table_name
    FROM information_schema.tables t
    INNER JOIN information_schema.columns c
      ON c.table_schema = t.table_schema
     AND c.table_name = t.table_name
     AND c.column_name = 'company_id'
    WHERE t.table_schema = 'public'
      AND t.table_type = 'BASE TABLE'
      AND t.table_name NOT IN (
        'users',
        'organizations',
        'roles',
        'permissions',
        'role_permissions',
        'user_roles'
      )
    ORDER BY t.table_name
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', rec.table_name);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY;', rec.table_name);
    EXECUTE format('DROP POLICY IF EXISTS "tenant_isolation" ON public.%I;', rec.table_name);
    EXECUTE format($pol$
      CREATE POLICY "tenant_isolation" ON public.%I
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
    $pol$, rec.table_name);
  END LOOP;
END $$;

-- Clean global non-tenant table metadata flag (companies has RLS disabled)
ALTER TABLE public.companies NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.companies DISABLE ROW LEVEL SECURITY;

-- Remove confirmed unnecessary external/field role permissions
DELETE FROM public.role_permissions rp
USING public.roles r, public.permissions p
WHERE rp.role_id = r.id
  AND rp.permission_id = p.id
  AND (
    (r.code = 'DISTRIBUTOR' AND p.module_key = 'accounting' AND p.action_key IN ('view', 'print'))
    OR (r.code = 'SALESMAN' AND p.module_key = 'logistics' AND p.action_key IN ('view', 'print'))
    OR (r.code = 'SALESMAN' AND p.module_key = 'barcode' AND p.action_key = 'view')
  );
