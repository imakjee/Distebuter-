import { Router } from 'express';
import { and, desc, eq, inArray, isNull, ne, or } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../db/index.ts';
import {
  accounts,
  auditLogs,
  branches,
  companies,
  customers,
  distributors,
  employees,
  financialYears,
  notifications,
  organizations,
  permissions,
  regions,
  rolePermissions,
  roles,
  salesmen,
  userRoles,
  users,
  warehouses,
} from '../../db/schema.ts';
import { AuthRequest, requirePermission, writeAuditLog } from '../../middleware/auth.ts';
import { PK_MOBILE_REGEX, PK_NTN_REGEX } from '../../lib/pk-validators.ts';
import {
  assertBranchAccess,
  assertCompanyRecord,
  HttpError,
  isBranchScopedRole,
  isValidUuid,
  resolveAuthenticatedSalesman,
  sendRouteError,
  withTenantTx,
} from '../services/tenant-guard.ts';
import { generatePeriodsForFinancialYear } from '../services/accounting-reports.service.ts';

const router = Router();

// Active User & Accessible Companies
router.get('/auth/me', async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    let accessibleCompanies;
    if (tenant.isSuperAdmin) {
      accessibleCompanies = await db.select().from(companies);
    } else {
      const assigned = await db
        .select({ company: companies })
        .from(userRoles)
        .innerJoin(companies, eq(userRoles.companyId, companies.id))
        .where(eq(userRoles.userId, tenant.userId));
      accessibleCompanies = assigned.map((a) => a.company);
    }

    const companyBranches = await withTenantTx(tenant, async (tx) => {
      const allBr = await tx.select().from(branches).where(eq(branches.companyId, tenant.companyId));
      return isBranchScopedRole(tenant) ? allBr.filter((b: any) => b.id === tenant.branchId) : allBr;
    });

    const companyRegions = await withTenantTx(tenant, async (tx) => {
      return await tx.select().from(regions).where(eq(regions.companyId, tenant.companyId));
    });

    const activeCompany = accessibleCompanies.find((c: any) => c.id === tenant.companyId);

    res.json({
      user: {
        id: tenant.userId,
        email: tenant.email,
        fullName: tenant.fullName,
        isSuperAdmin: tenant.isSuperAdmin,
        roleCode: tenant.roleCode,
        roleName: tenant.roleName,
        companyId: tenant.companyId,
        companyName: tenant.companyName,
        branchId: tenant.branchId,
        distributorId: tenant.distributorId,
        customerId: tenant.customerId ?? null,
        enableManufacturing: Boolean(activeCompany?.enableManufacturing),
        manufacturingSettings: activeCompany?.manufacturingSettings ?? null,
        permissions: Array.from(tenant.permissions),
      },
      accessibleCompanies,
      companyBranches,
      companyRegions,
    });
  } catch (error) {
    console.error('Error loading user profile:', error);
    res.status(500).json({ error: 'Failed to load user profile.' });
  }
});

// Companies
router.get('/companies', requirePermission('companies', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const rows = tenant.isSuperAdmin
      ? await db.select().from(companies)
      : await db.select().from(companies).where(eq(companies.id, tenant.companyId));
    res.json(rows);
  } catch {
    res.status(500).json({ error: 'Failed to load companies.' });
  }
});

router.post('/companies', requirePermission('companies', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    if (!tenant.isSuperAdmin) {
      return res.status(403).json({ error: 'Only Super Admin can register new independent companies.' });
    }
    const schema = z.object({
      name: z.string().min(2),
      legalName: z.string().min(2),
      code: z.string().min(2),
      industryType: z.string().default('FMCG'),
      ntn: z.string().regex(PK_NTN_REGEX, 'Invalid NTN format (e.g. 1234567-8)').optional().or(z.literal('')),
      strn: z.string().optional(),
      costingMethod: z.enum(['FIFO', 'WEIGHTED_AVG']).default('WEIGHTED_AVG'),
      phone: z.string().regex(PK_MOBILE_REGEX, 'Invalid Pakistan mobile').optional().or(z.literal('')),
      headOfficeAddress: z.string().optional(),
      enableManufacturing: z.boolean().optional().default(false),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Validation failed' });
    }

    const [org] = await db.select().from(organizations).limit(1);
    const created = await db.transaction(async (tx) => {
      const [comp] = await tx
        .insert(companies)
        .values({
          organizationId: org.id,
          ...parsed.data,
        })
        .returning();

      const [fy] = await tx
        .insert(financialYears)
        .values({
          companyId: comp.id,
          label: 'FY 2026-27',
          startDate: '2026-07-01',
          endDate: '2027-06-30',
        })
        .returning();
      await generatePeriodsForFinancialYear(tx, comp.id, fy.id);

      await tx.insert(accounts).values([
        { companyId: comp.id, accountCode: '1010', accountName: 'Cash in Hand (PKR)', accountType: 'ASSET', subType: 'CASH' },
        { companyId: comp.id, accountCode: '1020', accountName: 'Bank Current Account', accountType: 'ASSET', subType: 'BANK' },
        { companyId: comp.id, accountCode: '1100', accountName: 'Accounts Receivable', accountType: 'ASSET', subType: 'AR' },
        { companyId: comp.id, accountCode: '1200', accountName: 'Inventory Asset', accountType: 'ASSET', subType: 'INVENTORY' },
        { companyId: comp.id, accountCode: '2010', accountName: 'Accounts Payable', accountType: 'LIABILITY', subType: 'AP' },
        { companyId: comp.id, accountCode: '2100', accountName: 'Output GST Payable', accountType: 'LIABILITY', subType: 'TAX_PAYABLE' },
        { companyId: comp.id, accountCode: '3010', accountName: 'Owner Equity', accountType: 'EQUITY', subType: 'GENERAL' },
        { companyId: comp.id, accountCode: '4010', accountName: 'Sales Revenue', accountType: 'INCOME', subType: 'SALES' },
        { companyId: comp.id, accountCode: '5010', accountName: 'Cost of Goods Sold', accountType: 'EXPENSE', subType: 'COGS' },
        { companyId: comp.id, accountCode: '6010', accountName: 'Operating Expenses', accountType: 'EXPENSE', subType: 'GENERAL' },
        { companyId: comp.id, accountCode: '6020', accountName: 'Payroll Expenses', accountType: 'EXPENSE', subType: 'PAYROLL' },
        { companyId: comp.id, accountCode: '6030', accountName: 'Trade Schemes & Promotional Expense', accountType: 'EXPENSE', subType: 'GENERAL' },
      ]);
      return comp;
    });

    await writeAuditLog({
      tenant,
      entityType: 'COMPANY',
      entityId: created.id,
      action: 'CREATE',
      newValues: created,
    });
    res.status(201).json(created);
  } catch (error: any) {
    sendRouteError(res, error, 'Failed to create company.');
  }
});

router.patch('/companies/:id/modules', requirePermission('companies', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const canAdminModules =
      tenant.isSuperAdmin ||
      tenant.roleCode === 'COMPANY_ADMIN' ||
      tenant.roleCode === 'GROUP_ADMIN' ||
      tenant.permissions.has('companies:edit');

    if (!canAdminModules) {
      return res.status(403).json({ error: 'Forbidden: Only Company Admin or Super Admin can configure optional modules.' });
    }
    if (!tenant.isSuperAdmin && req.params.id !== tenant.companyId) {
      return res.status(403).json({ error: 'Forbidden: Cannot modify module settings for another company.' });
    }

    const schema = z.object({
      enableManufacturing: z.boolean().optional(),
      manufacturingSettings: z
        .object({
          enableRepacking: z.boolean().optional(),
          enableQualityInspection: z.boolean().optional(),
          requireQcBeforeFgReceipt: z.boolean().optional(),
          autoPostAccounting: z.boolean().optional(),
          defaultOverheadPct: z.coerce.number().min(0).max(500).optional(),
        })
        .optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Validation failed' });
    }

    const [existing] = await db.select().from(companies).where(eq(companies.id, req.params.id)).limit(1);
    if (!existing) {
      return res.status(404).json({ error: 'Company not found.' });
    }

    const mergedSettings = {
      enableRepacking: true,
      enableQualityInspection: true,
      requireQcBeforeFgReceipt: false,
      autoPostAccounting: true,
      defaultOverheadPct: 0,
      ...((existing.manufacturingSettings as any) ?? {}),
      ...(parsed.data.manufacturingSettings ?? {}),
    };

    const [updated] = await db
      .update(companies)
      .set({
        enableManufacturing:
          parsed.data.enableManufacturing !== undefined
            ? parsed.data.enableManufacturing
            : existing.enableManufacturing,
        manufacturingSettings: mergedSettings,
        updatedAt: new Date(),
      })
      .where(eq(companies.id, req.params.id))
      .returning();

    await writeAuditLog({
      tenant,
      entityType: 'COMPANY_MODULES',
      entityId: updated.id,
      action: 'UPDATE',
      newValues: {
        enableManufacturing: updated.enableManufacturing,
        manufacturingSettings: updated.manufacturingSettings,
      },
    });
    res.json(updated);
  } catch (error: any) {
    sendRouteError(res, error, 'Failed to update company modules.');
  }
});

// Regions & Branches
router.get('/regions', requirePermission('branches', 'view'), async (req: AuthRequest, res) => {
  try {
    const rows = await withTenantTx(req.tenant!, (tx) =>
      tx.select().from(regions).where(eq(regions.companyId, req.tenant!.companyId))
    );
    res.json(rows);
  } catch {
    res.status(500).json({ error: 'Failed to load regions.' });
  }
});

router.post('/regions', requirePermission('branches', 'create'), async (req: AuthRequest, res) => {
  try {
    const schema = z.object({
      name: z.string().min(2),
      code: z.string().min(2),
      province: z.string().min(2),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const created = await withTenantTx(req.tenant!, async (tx) => {
      const [row] = await tx
        .insert(regions)
        .values({ companyId: req.tenant!.companyId, ...parsed.data })
        .returning();
      return row;
    });
    res.status(201).json(created);
  } catch (error) {
    sendRouteError(res, error, 'Failed to create region.');
  }
});

router.get('/branches', requirePermission('branches', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const rows = await withTenantTx(tenant, async (tx) => {
      const allRows = await tx.select().from(branches).where(eq(branches.companyId, tenant.companyId));
      return isBranchScopedRole(tenant) ? allRows.filter((b: any) => b.id === tenant.branchId) : allRows;
    });
    res.json(rows);
  } catch {
    res.status(500).json({ error: 'Failed to load branches.' });
  }
});

router.post('/branches', requirePermission('branches', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      name: z.string().min(2),
      code: z.string().min(2),
      regionId: z.string().uuid().optional().nullable(),
      branchType: z.enum(['HEAD_OFFICE', 'REGIONAL_OFFICE', 'BRANCH']).default('BRANCH'),
      province: z.string().min(2),
      city: z.string().min(2),
      district: z.string().optional(),
      tehsil: z.string().optional(),
      address: z.string().optional(),
      phone: z.string().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const created = await withTenantTx(tenant, async (tx) => {
      if (parsed.data.regionId) {
        await assertCompanyRecord(tx, regions, parsed.data.regionId, tenant.companyId, 'Region');
      }
      const [row] = await tx
        .insert(branches)
        .values({ companyId: tenant.companyId, ...parsed.data })
        .returning();
      return row;
    });

    await writeAuditLog({
      tenant,
      entityType: 'BRANCH',
      entityId: created.id,
      action: 'CREATE',
      newValues: created,
    });
    res.status(201).json(created);
  } catch (error) {
    sendRouteError(res, error, 'Failed to create branch.');
  }
});

// Warehouses
router.get('/warehouses', requirePermission('warehouses', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const rows = await withTenantTx(tenant, async (tx) => {
      if (!tenant.isSuperAdmin && tenant.roleCode === 'DISTRIBUTOR') {
        if (!tenant.distributorId) {
          throw new HttpError(403, 'Forbidden: Your user account is not linked to a distributor profile.');
        }
        return [];
      }
      if (!tenant.isSuperAdmin && tenant.roleCode === 'CUSTOMER') {
        if (!tenant.customerId) {
          throw new HttpError(403, 'Forbidden: Your user account is not linked to a customer profile.');
        }
        return [];
      }
      let callerSm: any = null;
      if (!tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN') {
        callerSm = await resolveAuthenticatedSalesman(tx, tenant);
      }
      const allRows = await tx.select().from(warehouses).where(eq(warehouses.companyId, tenant.companyId));
      if (callerSm) {
        // Distributor-linked salesmen operate from distributor stock, not company-wide warehouses
        if (callerSm.distributorId) {
          return [];
        }
        return allRows.filter((w: any) => !callerSm.branchId || w.branchId === callerSm.branchId);
      }
      return isBranchScopedRole(tenant) ? allRows.filter((w: any) => w.branchId === tenant.branchId) : allRows;
    });
    res.json(rows);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load warehouses.');
  }
});

router.post('/warehouses', requirePermission('warehouses', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      branchId: z.string().uuid(),
      name: z.string().min(2),
      code: z.string().min(2),
      warehouseType: z.enum(['MAIN', 'COLD_CHAIN', 'TRANSIT', 'QUARANTINE']).default('MAIN'),
      address: z.string().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    assertBranchAccess(tenant, parsed.data.branchId, 'warehouse branch');

    const created = await withTenantTx(tenant, async (tx) => {
      await assertCompanyRecord(tx, branches, parsed.data.branchId, tenant.companyId, 'Branch');
      const [row] = await tx
        .insert(warehouses)
        .values({ companyId: tenant.companyId, ...parsed.data })
        .returning();
      return row;
    });
    res.status(201).json(created);
  } catch (error) {
    sendRouteError(res, error, 'Failed to create warehouse.');
  }
});

// Users & RBAC
router.get('/users', requirePermission('users', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const enriched = await withTenantTx(tenant, async (tx) => {
      const [rows, compDists, compCusts, compEmps] = await Promise.all([
        tx
          .select({
            id: users.id,
            email: users.email,
            fullName: users.fullName,
            phone: users.phone,
            cnic: users.cnic,
            isSuperAdmin: users.isSuperAdmin,
            isActive: users.isActive,
            lastLoginAt: users.lastLoginAt,
            roleId: roles.id,
            roleCode: roles.code,
            roleName: roles.name,
            companyId: userRoles.companyId,
            branchId: userRoles.branchId,
            distributorId: userRoles.distributorId,
            customerId: userRoles.customerId,
          })
          .from(users)
          .leftJoin(userRoles, eq(users.id, userRoles.userId))
          .leftJoin(roles, eq(userRoles.roleId, roles.id)),
        tx
          .select({ id: distributors.id, code: distributors.code, businessName: distributors.businessName })
          .from(distributors)
          .where(eq(distributors.companyId, tenant.companyId)),
        tx
          .select({ id: customers.id, code: customers.code, shopName: customers.shopName })
          .from(customers)
          .where(eq(customers.companyId, tenant.companyId)),
        tx
          .select({
            employeeId: employees.id,
            userId: employees.userId,
            empCode: employees.empCode,
            fullName: employees.fullName,
            salesmanId: salesmen.id,
            salesmanCode: salesmen.salesmanCode,
            salesmanDistributorId: salesmen.distributorId,
          })
          .from(employees)
          .leftJoin(salesmen, and(eq(salesmen.employeeId, employees.id), eq(salesmen.companyId, tenant.companyId)))
          .where(eq(employees.companyId, tenant.companyId)),
      ]);

      const distMap = new Map(compDists.map((d: any) => [d.id, `${d.code} — ${d.businessName}`]));
      const custMap = new Map(compCusts.map((c: any) => [c.id, `${c.code} — ${c.shopName}`]));
      const empByUser = new Map<string, any>();
      for (const emp of compEmps) {
        if (emp.userId) empByUser.set(emp.userId, emp);
      }

      const filtered = tenant.isSuperAdmin
        ? rows
        : rows.filter((r: any) => r.companyId === tenant.companyId);

      return filtered.map((r: any) => {
        const linkedEmp = empByUser.get(r.id);
        return {
          ...r,
          distributorName: r.distributorId ? distMap.get(r.distributorId) ?? null : null,
          customerName: r.customerId ? custMap.get(r.customerId) ?? null : null,
          linkedEmployeeId: linkedEmp?.employeeId ?? null,
          linkedEmpCode: linkedEmp?.empCode ?? null,
          linkedSalesmanId: linkedEmp?.salesmanId ?? null,
          linkedSalesmanCode: linkedEmp?.salesmanCode ?? null,
        };
      });
    });

    res.json(enriched);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load users.');
  }
});

router.get('/users/linking-options', requirePermission('users', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const branchScoped = isBranchScopedRole(tenant);
    const data = await withTenantTx(tenant, async (tx) => {
      const [distRows, custRows, empRows] = await Promise.all([
        tx
          .select({
            id: distributors.id,
            code: distributors.code,
            businessName: distributors.businessName,
            branchId: distributors.branchId,
            status: distributors.status,
          })
          .from(distributors)
          .where(eq(distributors.companyId, tenant.companyId)),
        tx
          .select({
            id: customers.id,
            code: customers.code,
            shopName: customers.shopName,
            branchId: customers.branchId,
            distributorId: customers.distributorId,
            status: customers.status,
          })
          .from(customers)
          .where(eq(customers.companyId, tenant.companyId)),
        tx
          .select({
            id: employees.id,
            empCode: employees.empCode,
            fullName: employees.fullName,
            designation: employees.designation,
            branchId: employees.branchId,
            userId: employees.userId,
            status: employees.status,
            salesmanId: salesmen.id,
            salesmanCode: salesmen.salesmanCode,
            salesmanDistributorId: salesmen.distributorId,
          })
          .from(employees)
          .leftJoin(salesmen, and(eq(salesmen.employeeId, employees.id), eq(salesmen.companyId, tenant.companyId)))
          .where(eq(employees.companyId, tenant.companyId)),
      ]);

      return {
        distributors:
          branchScoped && tenant.branchId
            ? distRows.filter((d: any) => d.branchId === tenant.branchId)
            : distRows,
        customers:
          branchScoped && tenant.branchId
            ? custRows.filter((c: any) => c.branchId === tenant.branchId)
            : custRows,
        employees:
          branchScoped && tenant.branchId
            ? empRows.filter((e: any) => e.branchId === tenant.branchId)
            : empRows,
      };
    });
    res.json(data);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load account linking options.');
  }
});

router.get('/roles', requirePermission('users', 'view'), async (_req: AuthRequest, res) => {
  try {
    const [allRoles, allPerms, mappings] = await Promise.all([
      db.select().from(roles),
      db.select().from(permissions),
      db.select().from(rolePermissions),
    ]);
    res.json({ roles: allRoles, permissions: allPerms, mappings });
  } catch (error) {
    sendRouteError(res, error, 'Failed to load roles and permission matrix.');
  }
});

router.put('/roles/:id/permissions', requirePermission('users', 'edit'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    // Role permissions are global across all companies; only SUPER_ADMIN may modify them.
    if (!tenant.isSuperAdmin) {
      return res.status(403).json({
        error: 'Forbidden: Only Super Admin can modify global role permissions.',
      });
    }
    if (!isValidUuid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid role identifier.' });
    }
    const schema = z.object({
      permissionIds: z.array(z.string().uuid()),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const uniquePermissionIds = Array.from(new Set(parsed.data.permissionIds));

    const updated = await db.transaction(async (tx) => {
      const [targetRole] = await tx.select().from(roles).where(eq(roles.id, req.params.id)).limit(1);
      if (!targetRole) throw new HttpError(404, 'Role not found.');
      if (targetRole.code === 'SUPER_ADMIN') {
        throw new HttpError(403, 'Forbidden: SUPER_ADMIN role permissions cannot be modified.');
      }

      if (uniquePermissionIds.length > 0) {
        const existingPerms = await tx
          .select({ id: permissions.id })
          .from(permissions)
          .where(inArray(permissions.id, uniquePermissionIds));
        if (existingPerms.length !== uniquePermissionIds.length) {
          throw new HttpError(400, 'One or more supplied permission IDs do not exist.');
        }
      }

      await tx.delete(rolePermissions).where(eq(rolePermissions.roleId, targetRole.id));
      if (uniquePermissionIds.length > 0) {
        await tx.insert(rolePermissions).values(
          uniquePermissionIds.map((pid) => ({ roleId: targetRole.id, permissionId: pid }))
        );
      }
      return { roleId: targetRole.id, permissionCount: uniquePermissionIds.length };
    });

    await writeAuditLog({
      tenant,
      entityType: 'ROLE_PERMISSIONS',
      entityId: req.params.id,
      action: 'UPDATE_MATRIX',
      newValues: updated,
    });
    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Failed to update role permissions.');
  }
});

router.post('/users/assign-role', requirePermission('users', 'edit'), async (req: AuthRequest, res) => {
  try {
    const schema = z.object({
      email: z.string().email(),
      fullName: z.string().min(2),
      roleId: z.string().uuid(),
      branchId: z.string().uuid().optional().nullable(),
      distributorId: z.string().uuid().optional().nullable(),
      customerId: z.string().uuid().optional().nullable(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const email = parsed.data.email.trim().toLowerCase();
    const tenant = req.tenant!;

    const result = await withTenantTx(tenant, async (tx) => {
      const [targetRole] = await tx.select().from(roles).where(eq(roles.id, parsed.data.roleId)).limit(1);
      if (!targetRole) {
        throw new HttpError(404, 'Selected role not found.');
      }
      // Prevent privilege escalation: non-Super-Admin cannot assign SUPER_ADMIN or higher-level roles
      if (!tenant.isSuperAdmin) {
        if (targetRole.code === 'SUPER_ADMIN' || targetRole.hierarchyLevel < tenant.hierarchyLevel) {
          throw new HttpError(403, `Forbidden: You cannot assign the privileged role '${targetRole.name}'.`);
        }
      }

      let effectiveBranchId: string | null = parsed.data.branchId ?? null;
      let effectiveDistributorId: string | null = parsed.data.distributorId ?? null;
      let effectiveCustomerId: string | null = parsed.data.customerId ?? null;

      if (effectiveBranchId) {
        await assertCompanyRecord(tx, branches, effectiveBranchId, tenant.companyId, 'Branch');
        assertBranchAccess(tenant, effectiveBranchId, 'user branch assignment');
      }

      if (targetRole.code === 'DISTRIBUTOR') {
        if (!effectiveDistributorId) {
          throw new HttpError(400, 'Distributor role assignment requires a linked distributorId.');
        }
        if (effectiveCustomerId) {
          throw new HttpError(400, 'Distributor role assignment cannot simultaneously link a customerId.');
        }
        const dist = await assertCompanyRecord<any>(
          tx,
          distributors,
          effectiveDistributorId,
          tenant.companyId,
          'Distributor'
        );
        if (effectiveBranchId && dist.branchId && dist.branchId !== effectiveBranchId) {
          throw new HttpError(400, 'Selected distributor belongs to a different branch than branchId.');
        }
        if (!effectiveBranchId && dist.branchId) {
          effectiveBranchId = dist.branchId;
        }
        assertBranchAccess(tenant, effectiveBranchId, 'distributor branch assignment');
      } else if (targetRole.code === 'CUSTOMER') {
        if (!effectiveCustomerId) {
          throw new HttpError(400, 'Customer role assignment requires a linked customerId.');
        }
        const cust = await assertCompanyRecord<any>(
          tx,
          customers,
          effectiveCustomerId,
          tenant.companyId,
          'Customer'
        );
        if (effectiveBranchId && cust.branchId && cust.branchId !== effectiveBranchId) {
          throw new HttpError(400, 'Selected customer belongs to a different branch than branchId.');
        }
        if (effectiveDistributorId && cust.distributorId && cust.distributorId !== effectiveDistributorId) {
          throw new HttpError(400, 'Selected customer belongs to a different distributor than distributorId.');
        }
        if (!effectiveBranchId && cust.branchId) {
          effectiveBranchId = cust.branchId;
        }
        effectiveDistributorId = null;
        assertBranchAccess(tenant, effectiveBranchId, 'customer branch assignment');
      } else {
        if (effectiveDistributorId) {
          const dist = await assertCompanyRecord<any>(
            tx,
            distributors,
            effectiveDistributorId,
            tenant.companyId,
            'Distributor'
          );
          if (effectiveBranchId && dist.branchId && dist.branchId !== effectiveBranchId) {
            throw new HttpError(400, 'Selected distributor belongs to a different branch than branchId.');
          }
        }
        if (effectiveCustomerId) {
          const cust = await assertCompanyRecord<any>(
            tx,
            customers,
            effectiveCustomerId,
            tenant.companyId,
            'Customer'
          );
          if (effectiveBranchId && cust.branchId && cust.branchId !== effectiveBranchId) {
            throw new HttpError(400, 'Selected customer belongs to a different branch than branchId.');
          }
        }
      }

      let [user] = await tx.select().from(users).where(eq(users.email, email)).limit(1);
      if (user && !tenant.isSuperAdmin) {
        if (user.isSuperAdmin) {
          throw new HttpError(403, 'Forbidden: Cannot modify or overwrite a Super Admin account.');
        }
        const existingPrivileged = await tx
          .select({ roleCode: roles.code, hierarchyLevel: roles.hierarchyLevel })
          .from(userRoles)
          .innerJoin(roles, eq(userRoles.roleId, roles.id))
          .where(and(eq(userRoles.userId, user.id), eq(userRoles.companyId, tenant.companyId)));
        if (
          existingPrivileged.some(
            (r: any) => r.roleCode === 'SUPER_ADMIN' || r.hierarchyLevel < tenant.hierarchyLevel
          )
        ) {
          throw new HttpError(403, 'Forbidden: Cannot modify a user holding a higher-privileged role.');
        }
      }

      if (!user) {
        [user] = await tx
          .insert(users)
          .values({
            uid: `pending-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            email,
            fullName: parsed.data.fullName,
          })
          .returning();
      }
      await tx.delete(userRoles).where(and(eq(userRoles.userId, user.id), eq(userRoles.companyId, tenant.companyId)));
      const [ur] = await tx
        .insert(userRoles)
        .values({
          userId: user.id,
          roleId: parsed.data.roleId,
          companyId: tenant.companyId,
          branchId: effectiveBranchId,
          distributorId: effectiveDistributorId,
          customerId: effectiveCustomerId,
          isDefault: true,
        })
        .returning();
      return { user, assignment: ur };
    });

    await writeAuditLog({
      tenant,
      entityType: 'USER_ROLE',
      entityId: result.user.id,
      action: 'ASSIGN_ROLE',
      newValues: {
        email,
        roleId: parsed.data.roleId,
        branchId: result.assignment.branchId,
        distributorId: result.assignment.distributorId,
        customerId: result.assignment.customerId,
      },
    });
    res.status(201).json(result);
  } catch (error) {
    sendRouteError(res, error, 'Failed to assign user role.');
  }
});

router.patch('/employees/:id/link-user', requirePermission('users', 'edit'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    if (!isValidUuid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid employee identifier.' });
    }
    const schema = z.object({
      userId: z.string().uuid().nullable(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const { userId } = parsed.data;

    const result = await withTenantTx(tenant, async (tx) => {
      const emp = await assertCompanyRecord<any>(tx, employees, req.params.id, tenant.companyId, 'Employee');
      if (isBranchScopedRole(tenant)) {
        assertBranchAccess(tenant, emp.branchId, 'employee');
      }

      if (userId === null) {
        const [unlinked] = await tx
          .update(employees)
          .set({ userId: null })
          .where(and(eq(employees.id, emp.id), eq(employees.companyId, tenant.companyId)))
          .returning();
        return { employee: unlinked, previousUserId: emp.userId ?? null, action: 'UNLINK' as const };
      }

      const [targetUser] = await tx.select().from(users).where(eq(users.id, userId)).limit(1);
      if (!targetUser) {
        throw new HttpError(404, 'Target user account not found.');
      }
      if (!tenant.isSuperAdmin && targetUser.isSuperAdmin) {
        throw new HttpError(403, 'Forbidden: Cannot link a Super Admin account.');
      }

      const [targetRoleAssignment] = await tx
        .select({
          id: userRoles.id,
          companyId: userRoles.companyId,
          branchId: userRoles.branchId,
          distributorId: userRoles.distributorId,
          roleCode: roles.code,
          hierarchyLevel: roles.hierarchyLevel,
        })
        .from(userRoles)
        .innerJoin(roles, eq(userRoles.roleId, roles.id))
        .where(and(eq(userRoles.userId, userId), eq(userRoles.companyId, tenant.companyId)))
        .limit(1);

      if (!targetRoleAssignment) {
        throw new HttpError(403, 'Forbidden: User account does not belong to the active company.');
      }
      if (!tenant.isSuperAdmin && targetRoleAssignment.hierarchyLevel < tenant.hierarchyLevel) {
        throw new HttpError(403, 'Forbidden: Cannot link an employee to a higher-privileged user account.');
      }

      if (emp.userId && emp.userId !== userId) {
        throw new HttpError(409, 'Employee is already linked to a different user account. Unlink it first.');
      }

      // Check across the current company first (RLS-scoped) for duplicate user link
      const [otherCompanyEmp] = await tx
        .select({ id: employees.id, empCode: employees.empCode })
        .from(employees)
        .where(and(eq(employees.companyId, tenant.companyId), eq(employees.userId, userId), ne(employees.id, emp.id)))
        .limit(1);
      if (otherCompanyEmp) {
        throw new HttpError(
          409,
          `User account is already linked to employee ${otherCompanyEmp.empCode}. Unlink that employee first.`
        );
      }

      // Validate branch & distributor consistency when linking a salesman employee
      const [sm] = await tx
        .select()
        .from(salesmen)
        .where(and(eq(salesmen.companyId, tenant.companyId), eq(salesmen.employeeId, emp.id)))
        .limit(1);

      if (targetRoleAssignment.branchId && emp.branchId && targetRoleAssignment.branchId !== emp.branchId) {
        throw new HttpError(400, 'Employee branch does not match the user account branch assignment.');
      }
      if (sm && sm.distributorId && targetRoleAssignment.distributorId && sm.distributorId !== targetRoleAssignment.distributorId) {
        throw new HttpError(400, 'Salesman distributor does not match the user account distributor assignment.');
      }

      const [linked] = await tx
        .update(employees)
        .set({ userId })
        .where(and(eq(employees.id, emp.id), eq(employees.companyId, tenant.companyId)))
        .returning();

      return {
        employee: linked,
        salesmanId: sm?.id ?? null,
        salesmanCode: sm?.salesmanCode ?? null,
        previousUserId: emp.userId ?? null,
        action: 'LINK' as const,
      };
    });

    await writeAuditLog({
      tenant,
      entityType: 'EMPLOYEE_USER_LINK',
      entityId: result.employee.id,
      action: result.action,
      oldValues: { userId: result.previousUserId },
      newValues: { userId: result.employee.userId, salesmanCode: result.salesmanCode ?? null },
    });
    res.json(result);
  } catch (error) {
    sendRouteError(res, error, 'Failed to update employee user account link.');
  }
});

// Audit Logs & Notifications
router.get('/audit-logs', requirePermission('audit_logs', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const rows = await withTenantTx(tenant, async (tx) => {
      const all = await tx
        .select()
        .from(auditLogs)
        .where(eq(auditLogs.companyId, tenant.companyId))
        .orderBy(desc(auditLogs.createdAt))
        .limit(100);
      return isBranchScopedRole(tenant) ? all.filter((a: any) => !a.branchId || a.branchId === tenant.branchId) : all;
    });
    res.json(rows);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load audit logs.');
  }
});

const EXTERNAL_NOTIFICATION_ROLES = new Set(['DISTRIBUTOR', 'SALESMAN', 'CUSTOMER']);

async function assertNotificationCallerLinked(tx: any, tenant: AuthRequest['tenant']) {
  if (!tenant || tenant.isSuperAdmin) return;
  if (tenant.roleCode === 'DISTRIBUTOR' && !tenant.distributorId) {
    throw new HttpError(403, 'Forbidden: Your user account is not linked to a distributor profile.');
  }
  if (tenant.roleCode === 'CUSTOMER' && !tenant.customerId) {
    throw new HttpError(403, 'Forbidden: Your user account is not linked to a customer profile.');
  }
  if (tenant.roleCode === 'SALESMAN') {
    await resolveAuthenticatedSalesman(tx, tenant);
  }
}

router.get('/notifications', requirePermission('notifications', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const isExternal = !tenant.isSuperAdmin && EXTERNAL_NOTIFICATION_ROLES.has(tenant.roleCode);
    const rows = await withTenantTx(tenant, async (tx) => {
      await assertNotificationCallerLinked(tx, tenant);
      const visibilityCond = isExternal
        ? eq(notifications.userId, tenant.userId)
        : or(eq(notifications.userId, tenant.userId), isNull(notifications.userId));
      return tx
        .select()
        .from(notifications)
        .where(and(eq(notifications.companyId, tenant.companyId), visibilityCond))
        .orderBy(desc(notifications.createdAt))
        .limit(50);
    });
    res.json(rows);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load notifications.');
  }
});

router.patch('/notifications/:id/read', requirePermission('notifications', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    if (!isValidUuid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid notification identifier.' });
    }
    const isExternal = !tenant.isSuperAdmin && EXTERNAL_NOTIFICATION_ROLES.has(tenant.roleCode);
    await withTenantTx(tenant, async (tx) => {
      await assertNotificationCallerLinked(tx, tenant);
      const [row] = await tx
        .select()
        .from(notifications)
        .where(eq(notifications.id, req.params.id))
        .limit(1);
      if (!row) {
        throw new HttpError(404, 'Notification not found.');
      }
      if (row.companyId !== tenant.companyId) {
        throw new HttpError(403, 'Forbidden: Notification belongs to another company.');
      }
      const allowed = isExternal
        ? row.userId === tenant.userId
        : row.userId === tenant.userId || row.userId === null;
      if (!allowed) {
        throw new HttpError(403, 'Forbidden: You are not authorized to modify this notification.');
      }
      await tx
        .update(notifications)
        .set({ isRead: true })
        .where(and(eq(notifications.id, row.id), eq(notifications.companyId, tenant.companyId)));
    });
    res.json({ ok: true, id: req.params.id });
  } catch (error) {
    sendRouteError(res, error, 'Failed to mark notification read.');
  }
});

export default router;
