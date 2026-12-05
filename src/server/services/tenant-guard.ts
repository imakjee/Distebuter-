import { Response } from 'express';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import { branches, employees, routeCustomers, routes, salesmen } from '../../db/schema.ts';
import { TenantContext } from '../../middleware/auth.ts';

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function isBranchScopedRole(tenant: TenantContext): boolean {
  if (tenant.isSuperAdmin) return false;
  return Boolean(tenant.branchId) && ['BRANCH_MANAGER', 'WAREHOUSE_MANAGER', 'SALESMAN'].includes(tenant.roleCode);
}

export function assertBranchAccess(
  tenant: TenantContext,
  targetBranchId: string | null | undefined,
  resourceLabel = 'record'
) {
  if (!isBranchScopedRole(tenant)) return;
  if (!targetBranchId || targetBranchId !== tenant.branchId) {
    throw new HttpError(
      403,
      `Forbidden: ${tenant.roleCode} cannot access or modify ${resourceLabel} outside assigned branch.`
    );
  }
}

export function assertDistributorAccess(
  tenant: TenantContext,
  targetDistributorId: string | null | undefined
) {
  if (tenant.isSuperAdmin) return;
  if (tenant.roleCode === 'DISTRIBUTOR') {
    if (!tenant.distributorId || targetDistributorId !== tenant.distributorId) {
      throw new HttpError(403, 'Forbidden: You can only access records for your assigned distributor account.');
    }
  }
}

export function assertCustomerAccess(
  tenant: TenantContext,
  targetCustomerId: string | null | undefined,
  resourceLabel = 'records'
) {
  if (tenant.isSuperAdmin) return;
  if (tenant.roleCode === 'CUSTOMER') {
    if (!tenant.customerId) {
      throw new HttpError(403, 'Forbidden: No customer account linked to your user.');
    }
    if (!targetCustomerId || targetCustomerId !== tenant.customerId) {
      throw new HttpError(403, `Forbidden: You can only access ${resourceLabel} for your own customer account.`);
    }
  }
}

export interface SalesmanScope {
  id: string;
  companyId: string;
  branchId: string;
  distributorId: string | null;
  territoryId: string | null;
  employeeId: string;
  salesmanCode: string;
  status: string;
}

/**
 * Resolves the authenticated SALESMAN user's own salesman record from the database
 * via Firebase-verified tenant.userId -> employees.userId -> salesmen.employeeId.
 * Never trusts client-supplied salesmanId or distributorId.
 */
export async function resolveAuthenticatedSalesman(
  tx: any,
  tenant: TenantContext
): Promise<SalesmanScope> {
  const rows = await tx
    .select({
      id: salesmen.id,
      companyId: salesmen.companyId,
      branchId: salesmen.branchId,
      distributorId: salesmen.distributorId,
      territoryId: salesmen.territoryId,
      employeeId: salesmen.employeeId,
      salesmanCode: salesmen.salesmanCode,
      status: salesmen.status,
    })
    .from(salesmen)
    .innerJoin(employees, eq(salesmen.employeeId, employees.id))
    .where(and(eq(salesmen.companyId, tenant.companyId), eq(employees.userId, tenant.userId)))
    .limit(1);

  if (rows.length === 0) {
    throw new HttpError(403, 'Forbidden: Your user account is not linked to an active salesman profile.');
  }
  return rows[0] as SalesmanScope;
}

export function assertSalesmanDistributorAccess(
  sm: Pick<SalesmanScope, 'distributorId'>,
  targetDistributorId: string | null | undefined,
  resourceLabel = 'record'
) {
  if (!sm.distributorId) return;
  if (!targetDistributorId || targetDistributorId !== sm.distributorId) {
    throw new HttpError(
      403,
      `Forbidden: Salesman cannot access or modify ${resourceLabel} belonging to another distributor.`
    );
  }
}

/**
 * Enforces company, branch, distributor, and route ownership for a SALESMAN accessing a customer.
 */
export async function assertSalesmanCustomerAccess(
  tx: any,
  tenant: TenantContext,
  sm: Pick<SalesmanScope, 'id' | 'branchId' | 'distributorId'>,
  cust: { id: string; companyId: string; branchId: string | null; distributorId?: string | null },
  resourceLabel = 'customer record'
) {
  if (cust.companyId !== tenant.companyId) {
    throw new HttpError(403, `Forbidden: ${resourceLabel} does not belong to the active company.`);
  }
  if (sm.branchId && cust.branchId && cust.branchId !== sm.branchId) {
    throw new HttpError(403, `Forbidden: Salesman cannot access ${resourceLabel} outside assigned branch.`);
  }
  assertBranchAccess(tenant, cust.branchId, resourceLabel);
  if (sm.distributorId) {
    if (!cust.distributorId || cust.distributorId !== sm.distributorId) {
      throw new HttpError(
        403,
        `Forbidden: Salesman cannot access or modify ${resourceLabel} belonging to another distributor.`
      );
    }
  }
  // Route boundary check: if customer is explicitly assigned to route(s) owned by salesmen,
  // ensure at least one assigned route belongs to this salesman.
  const assignedRoutes = await tx
    .select({ salesmanId: routes.salesmanId })
    .from(routeCustomers)
    .innerJoin(routes, eq(routeCustomers.routeId, routes.id))
    .where(and(eq(routeCustomers.companyId, tenant.companyId), eq(routeCustomers.customerId, cust.id)));

  const ownerSalesmen = assignedRoutes
    .map((r: any) => r.salesmanId)
    .filter((sid: any): sid is string => Boolean(sid));
  if (ownerSalesmen.length > 0 && !ownerSalesmen.includes(sm.id)) {
    throw new HttpError(403, `Forbidden: Customer is assigned to another salesman's route.`);
  }
}

/**
 * Filters a list of customers down to those strictly permitted for the given salesman:
 * same branch, same distributor (when sm.distributorId is set), and not exclusively routed to another salesman.
 */
export async function filterCustomersForSalesman<
  T extends { id: string; branchId?: string | null; distributorId?: string | null }
>(tx: any, companyId: string, sm: Pick<SalesmanScope, 'id' | 'branchId' | 'distributorId'>, list: T[]): Promise<T[]> {
  const prelim = list.filter((c) => {
    if (sm.branchId && c.branchId && c.branchId !== sm.branchId) return false;
    if (sm.distributorId && c.distributorId !== sm.distributorId) return false;
    return true;
  });
  if (prelim.length === 0) return [];

  const custIds = prelim.map((c) => c.id);
  const rcRows = await tx
    .select({ customerId: routeCustomers.customerId, salesmanId: routes.salesmanId })
    .from(routeCustomers)
    .innerJoin(routes, eq(routeCustomers.routeId, routes.id))
    .where(and(eq(routeCustomers.companyId, companyId), inArray(routeCustomers.customerId, custIds)));

  const routeOwnersByCust = new Map<string, Set<string>>();
  for (const r of rcRows) {
    if (!r.salesmanId) continue;
    const set = routeOwnersByCust.get(r.customerId) || new Set<string>();
    set.add(r.salesmanId);
    routeOwnersByCust.set(r.customerId, set);
  }

  return prelim.filter((c) => {
    const owners = routeOwnersByCust.get(c.id);
    if (!owners || owners.size === 0) return true;
    return owners.has(sm.id);
  });
}

export function assertDistributorPortalRole(tenant: TenantContext) {
  if (tenant.isSuperAdmin) return;
  if (
    ['CUSTOMER', 'SALESMAN', 'WAREHOUSE_MANAGER', 'PURCHASE_MANAGER'].includes(tenant.roleCode) ||
    !tenant.permissions.has('distributors:view')
  ) {
    throw new HttpError(403, 'Forbidden: Access to Distributor Portal requires distributor or authorized sales/finance permissions.');
  }
}

export function assertMobileSalesmanRole(tenant: TenantContext) {
  if (tenant.isSuperAdmin) return;
  if (
    ['DISTRIBUTOR', 'CUSTOMER', 'WAREHOUSE_MANAGER', 'PURCHASE_MANAGER', 'ACCOUNTANT'].includes(tenant.roleCode) ||
    !tenant.permissions.has('salesmen:view')
  ) {
    throw new HttpError(403, 'Forbidden: Access to Mobile Salesman APIs requires salesman or sales management permissions.');
  }
}

const NON_COST_ROLES = new Set(['DISTRIBUTOR', 'SALESMAN', 'CUSTOMER']);

/**
 * Returns true only for roles authorized to inspect internal company costs
 * (purchasePrice, weightedAvgCost, unitCost, COGS, internal margin floors).
 */
export function canViewInternalCosts(tenant: Pick<TenantContext, 'isSuperAdmin' | 'roleCode'>): boolean {
  if (tenant.isSuperAdmin) return true;
  return !NON_COST_ROLES.has(tenant.roleCode);
}

/**
 * Strips confidential cost & unauthorized pricing tier fields from a product row
 * based on the authenticated tenant's role. Preserves full fields for management,
 * accounting, purchase, and warehouse roles.
 */
export function sanitizeProductForTenant<T extends Record<string, any>>(
  tenant: Pick<TenantContext, 'isSuperAdmin' | 'roleCode'>,
  product: T
): Partial<T> {
  if (!product || canViewInternalCosts(tenant)) return product;
  const copy: Record<string, any> = { ...product };
  // Never expose company purchase cost or internal minimum selling floor to external/field roles
  delete copy.purchasePrice;
  delete copy.minSellingPrice;
  if (tenant.roleCode === 'SALESMAN') {
    // Salesman receives selling prices (tradePrice, wholesalePrice, retailPrice, mrp), never distributor cost tier
    delete copy.distributorPrice;
  } else if (tenant.roleCode === 'CUSTOMER') {
    // Customer receives customer-facing retail/MRP pricing only
    delete copy.distributorPrice;
    delete copy.wholesalePrice;
    delete copy.tradePrice;
  }
  return copy as Partial<T>;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value);
}

/**
 * Strips confidential COGS / unit cost fields from an invoice row (and nested items if present)
 * when the caller's role is not permitted to inspect internal company costs.
 */
export function sanitizeInvoiceForTenant<T extends Record<string, any>>(
  tenant: Pick<TenantContext, 'isSuperAdmin' | 'roleCode'>,
  invoice: T
): T {
  if (!invoice || canViewInternalCosts(tenant)) return invoice;
  const copy: Record<string, any> = { ...invoice };
  delete copy.cogsTotal;
  delete copy.unitCost;
  delete copy.costPrice;
  delete copy.weightedAvgCost;
  delete copy.freeGoodsCost;
  if (Array.isArray(copy.items)) {
    copy.items = copy.items.map((item: any) => {
      if (!item || typeof item !== 'object') return item;
      const itemCopy: Record<string, any> = { ...item };
      delete itemCopy.costPrice;
      delete itemCopy.unitCost;
      delete itemCopy.weightedAvgCost;
      delete itemCopy.cogsTotal;
      delete itemCopy.freeGoodsCost;
      return itemCopy;
    });
  }
  return copy as T;
}

/**
 * Strips confidential weighted average / unit cost valuation fields from distributor
 * inventory balance rows for roles without internal cost visibility.
 */
export function sanitizeDistributorInventoryForTenant<T extends Record<string, any>>(
  tenant: Pick<TenantContext, 'isSuperAdmin' | 'roleCode'>,
  row: T
): T {
  if (!row || canViewInternalCosts(tenant)) return row;
  const copy: Record<string, any> = { ...row };
  delete copy.weightedAvgCost;
  delete copy.unitCost;
  delete copy.costPrice;
  delete copy.stockValue;
  return copy as T;
}

/**
 * Strips internal batch unit cost fields for roles without internal cost visibility.
 */
export function sanitizeBatchForTenant<T extends Record<string, any>>(
  tenant: Pick<TenantContext, 'isSuperAdmin' | 'roleCode'>,
  batch: T
): T {
  if (!batch || canViewInternalCosts(tenant)) return batch;
  const copy: Record<string, any> = { ...batch };
  delete copy.unitCost;
  delete copy.costPrice;
  delete copy.weightedAvgCost;
  return copy as T;
}

export async function withTenantTx<T>(
  tenant: Pick<TenantContext, 'companyId'>,
  fn: (tx: any) => Promise<T>
): Promise<T> {
  return await db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT set_config('app.rls_mode', 'STRICT', true), set_config('app.company_id', ${tenant.companyId}, true), set_config('app.current_company_id', ${tenant.companyId}, true)`
    );
    return await fn(tx);
  });
}

export async function assertCompanyRecord<T extends Record<string, any>>(
  tx: any,
  table: any,
  id: string,
  companyId: string,
  label: string,
  expectedBranchId?: string | null
): Promise<T> {
  if (!isValidUuid(id)) {
    throw new HttpError(400, `Invalid ${label.toLowerCase()} identifier.`);
  }
  const [row] = await tx.select().from(table).where(eq(table.id, id)).limit(1);
  if (!row) {
    throw new HttpError(404, `${label} not found.`);
  }
  if (row.companyId !== companyId) {
    throw new HttpError(403, `Forbidden: ${label} does not belong to the active company.`);
  }
  if (expectedBranchId && 'branchId' in row && row.branchId && row.branchId !== expectedBranchId) {
    throw new HttpError(403, `Forbidden: ${label} belongs to a different branch.`);
  }
  return row as T;
}

export async function resolveEffectiveBranchId(
  tx: any,
  tenant: TenantContext,
  explicitBranchId?: string | null
): Promise<string> {
  if (explicitBranchId) {
    await assertCompanyRecord(tx, branches, explicitBranchId, tenant.companyId, 'Branch');
    assertBranchAccess(tenant, explicitBranchId, 'branch');
    return explicitBranchId;
  }
  if (tenant.branchId) {
    await assertCompanyRecord(tx, branches, tenant.branchId, tenant.companyId, 'Branch');
    return tenant.branchId;
  }
  const [firstBranch] = await tx
    .select()
    .from(branches)
    .where(eq(branches.companyId, tenant.companyId))
    .limit(1);
  if (!firstBranch) {
    throw new HttpError(400, 'No branch configured for active company.');
  }
  return firstBranch.id;
}

export function sendRouteError(res: Response, error: unknown, fallbackMessage: string, _defaultStatus = 500) {
  if (error instanceof HttpError) {
    return res.status(error.status).json({ error: error.message });
  }
  // Never expose raw database, Drizzle, SQL, credential, or unexpected internal error messages to clients.
  console.error('[API Route Error]', error);
  return res.status(500).json({ error: fallbackMessage });
}
