-- Rollback for Phase 1.1 Security Gap Remediation Migration
-- Restores prior single-variable PERMISSIVE fallback on parent tables and re-inserts the 5 role_permissions.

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
    EXECUTE format('DROP POLICY IF EXISTS "tenant_isolation" ON public.%I;', rec.table_name);
    EXECUTE format($pol$
      CREATE POLICY "tenant_isolation" ON public.%I
      FOR ALL
      USING (
        (
          COALESCE(NULLIF(current_setting('app.rls_mode', true), ''), 'PERMISSIVE') <> 'STRICT'
          AND COALESCE(NULLIF(current_setting('app.current_company_id', true), ''), '') = ''
        )
        OR company_id::text = NULLIF(current_setting('app.company_id', true), '')
        OR company_id::text = NULLIF(current_setting('app.current_company_id', true), '')
      )
      WITH CHECK (
        (
          COALESCE(NULLIF(current_setting('app.rls_mode', true), ''), 'PERMISSIVE') <> 'STRICT'
          AND COALESCE(NULLIF(current_setting('app.current_company_id', true), ''), '') = ''
        )
        OR company_id::text = NULLIF(current_setting('app.company_id', true), '')
        OR company_id::text = NULLIF(current_setting('app.current_company_id', true), '')
      );
    $pol$, rec.table_name);
  END LOOP;
END $$;

INSERT INTO public.role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM public.roles r
JOIN public.permissions p ON (
  (r.code = 'DISTRIBUTOR' AND p.module_key = 'accounting' AND p.action_key IN ('view', 'print'))
  OR (r.code = 'SALESMAN' AND p.module_key = 'logistics' AND p.action_key IN ('view', 'print'))
  OR (r.code = 'SALESMAN' AND p.module_key = 'barcode' AND p.action_key = 'view')
)
ON CONFLICT DO NOTHING;
