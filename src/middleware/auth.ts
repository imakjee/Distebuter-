import { NextFunction, Request, Response } from 'express';
import { DecodedIdToken } from 'firebase-admin/auth';
import { and, eq, sql } from 'drizzle-orm';
import { adminAuth } from '../lib/firebase-admin.ts';
import { db } from '../db/index.ts';
import {
  auditLogs,
  branches,
  companies,
  permissions,
  rolePermissions,
  roles,
  userRoles,
  users,
} from '../db/schema.ts';
import { ensureSeedData } from '../db/seed.ts';

export interface TenantContext {
  userId: string;
  uid: string;
  email: string;
  fullName: string;
  isSuperAdmin: boolean;
  roleCode: string;
  roleName: string;
  hierarchyLevel: number;
  companyId: string;
  companyName: string;
  branchId: string | null;
  distributorId: string | null;
  customerId?: string | null;
  permissions: Set<string>;
}

export interface AuthRequest extends Request {
  firebaseUser?: DecodedIdToken;
  tenant?: TenantContext;
}

const DEFAULT_AUTHORIZED_ADMIN_EMAIL = 'sideaismail828@gmail.com';

export function getAuthorizedSuperAdminEmail(): string {
  return (process.env.ERP_SUPER_ADMIN_EMAIL || DEFAULT_AUTHORIZED_ADMIN_EMAIL).trim().toLowerCase();
}

export class AuthResolutionError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function resolveTenantContext(
  decoded: { uid: string; email?: string; email_verified?: boolean; name?: string },
  requestedCompanyId?: string,
  requestedBranchId?: string
): Promise<TenantContext> {
  const email = (decoded.email || '').trim().toLowerCase();
  if (!email || decoded.email_verified !== true) {
    throw new AuthResolutionError(403, 'Forbidden: Verified Google email is required to access the ERP.');
  }

  const fullName = decoded.name || email.split('@')[0] || 'ERP User';
  const authorizedAdminEmail = getAuthorizedSuperAdminEmail();

  // Strictly restrict Super Admin bootstrap to the explicitly authorized administrator email.
  // Arbitrary users can never claim Super Admin even if no Super Admin row exists yet.
  const isAuthorizedSuperAdminEmail = email === authorizedAdminEmail;

  const dbUser = await db.transaction(async (tx) => {
    const [byUid] = await tx.select().from(users).where(eq(users.uid, decoded.uid)).limit(1);
    if (byUid) {
      if (!byUid.isActive) {
        throw new AuthResolutionError(403, 'Account is deactivated. Contact your Company Administrator.');
      }
      const [updated] = await tx
        .update(users)
        .set({
          email,
          lastLoginAt: new Date(),
          updatedAt: new Date(),
          ...(isAuthorizedSuperAdminEmail && !byUid.isSuperAdmin ? { isSuperAdmin: true } : {}),
        })
        .where(eq(users.id, byUid.id))
        .returning();
      return updated;
    }

    // Reconcile pre-assigned pending users (uid = "pending-...") by verified email only.
    // Never overwrite an already-active Firebase UID belonging to another identity.
    const emailMatches = await tx.select().from(users).where(eq(users.email, email)).limit(2);
    if (emailMatches.length > 1) {
      throw new AuthResolutionError(409, 'Ambiguous user account mapping for email. Contact your administrator.');
    }
    const byEmail = emailMatches[0];
    if (byEmail) {
      if (!byEmail.isActive) {
        throw new AuthResolutionError(403, 'Account is deactivated. Contact your Company Administrator.');
      }
      if (!byEmail.uid.startsWith('pending-')) {
        throw new AuthResolutionError(
          403,
          'Forbidden: This email is already linked to a different active Firebase identity. Contact your administrator.'
        );
      }
      const [linked] = await tx
        .update(users)
        .set({
          uid: decoded.uid,
          fullName: byEmail.fullName || fullName,
          lastLoginAt: new Date(),
          updatedAt: new Date(),
          ...(isAuthorizedSuperAdminEmail ? { isSuperAdmin: true } : {}),
        })
        .where(eq(users.id, byEmail.id))
        .returning();
      return linked;
    }

    const [created] = await tx
      .insert(users)
      .values({
        uid: decoded.uid,
        email,
        fullName,
        isSuperAdmin: isAuthorizedSuperAdminEmail,
        lastLoginAt: new Date(),
      })
      .returning();
    return created;
  });

  // Bootstrap idempotent seed data on initial login if database is empty
  await ensureSeedData(dbUser.id, dbUser.email);

  // Load assigned user roles
  let assignedRoles = await db
    .select({
      userRoleId: userRoles.id,
      roleId: roles.id,
      roleCode: roles.code,
      roleName: roles.name,
      hierarchyLevel: roles.hierarchyLevel,
      companyId: userRoles.companyId,
      branchId: userRoles.branchId,
      distributorId: userRoles.distributorId,
      customerId: userRoles.customerId,
      isDefault: userRoles.isDefault,
    })
    .from(userRoles)
    .innerJoin(roles, eq(userRoles.roleId, roles.id))
    .where(eq(userRoles.userId, dbUser.id));

  // Ensure authorized Super Admin always has a role mapping
  if (assignedRoles.length === 0 && dbUser.isSuperAdmin) {
    const [saRole] = await db.select().from(roles).where(eq(roles.code, 'SUPER_ADMIN'));
    const [firstCompany] = await db.select().from(companies).limit(1);
    if (saRole && firstCompany) {
      const [firstBranch] = await db
        .select()
        .from(branches)
        .where(eq(branches.companyId, firstCompany.id))
        .limit(1);
      await db.insert(userRoles).values({
        userId: dbUser.id,
        roleId: saRole.id,
        companyId: firstCompany.id,
        branchId: firstBranch?.id ?? null,
        isDefault: true,
      });
      assignedRoles = [
        {
          userRoleId: 'auto',
          roleId: saRole.id,
          roleCode: saRole.code,
          roleName: saRole.name,
          hierarchyLevel: saRole.hierarchyLevel,
          companyId: firstCompany.id,
          branchId: firstBranch?.id ?? null,
          distributorId: null,
          customerId: null,
          isDefault: true,
        },
      ];
    }
  }

  if (assignedRoles.length === 0) {
    throw new AuthResolutionError(
      403,
      'No company role assigned to your account. Please ask a Company Admin to grant access.'
    );
  }

  let activeAssignment = assignedRoles.find((r) => r.isDefault) || assignedRoles[0];
  let activeCompanyId = activeAssignment.companyId;
  let activeBranchId = activeAssignment.branchId;

  if (dbUser.isSuperAdmin) {
    if (requestedCompanyId) {
      const [targetComp] = await db
        .select()
        .from(companies)
        .where(eq(companies.id, requestedCompanyId));
      if (!targetComp) {
        throw new AuthResolutionError(404, 'Requested company not found.');
      }
      activeCompanyId = targetComp.id;
      if (requestedBranchId) {
        const [targetBr] = await db
          .select()
          .from(branches)
          .where(and(eq(branches.id, requestedBranchId), eq(branches.companyId, targetComp.id)));
        activeBranchId = targetBr ? targetBr.id : null;
      } else {
        const [defaultBr] = await db
          .select()
          .from(branches)
          .where(eq(branches.companyId, targetComp.id))
          .limit(1);
        activeBranchId = defaultBr?.id ?? null;
      }
    }
  } else {
    if (requestedCompanyId) {
      // Non-Super-Admin can ONLY switch to companies explicitly assigned to them
      const matching = assignedRoles.find((r) => r.companyId === requestedCompanyId);
      if (!matching) {
        throw new AuthResolutionError(403, 'Forbidden: Cross-company access denied.');
      }
      activeAssignment = matching;
      activeCompanyId = matching.companyId;
      activeBranchId = matching.branchId;
    }

    // Non-Super-Admin assigned to a specific branch CANNOT switch to another branch via header
    if (requestedBranchId) {
      if (activeAssignment.branchId && requestedBranchId !== activeAssignment.branchId) {
        throw new AuthResolutionError(403, 'Forbidden: Cross-branch access denied.');
      }
      if (!activeAssignment.branchId && activeCompanyId) {
        const [targetBr] = await db
          .select()
          .from(branches)
          .where(and(eq(branches.id, requestedBranchId), eq(branches.companyId, activeCompanyId)));
        if (!targetBr) {
          throw new AuthResolutionError(403, 'Forbidden: Branch does not belong to your active company.');
        }
        activeBranchId = targetBr.id;
      }
    }
  }

  if (!activeCompanyId) {
    throw new AuthResolutionError(403, 'No active company assigned to your role.');
  }

  const [activeCompany] = await db
    .select()
    .from(companies)
    .where(eq(companies.id, activeCompanyId));

  // Load role permissions
  const permRows = await db
    .select({
      moduleKey: permissions.moduleKey,
      actionKey: permissions.actionKey,
    })
    .from(rolePermissions)
    .innerJoin(permissions, eq(rolePermissions.permissionId, permissions.id))
    .where(eq(rolePermissions.roleId, activeAssignment.roleId));

  const permSet = new Set(permRows.map((p) => `${p.moduleKey}:${p.actionKey}`));

  return {
    userId: dbUser.id,
    uid: dbUser.uid,
    email: dbUser.email,
    fullName: dbUser.fullName,
    isSuperAdmin: dbUser.isSuperAdmin,
    roleCode: activeAssignment.roleCode,
    roleName: activeAssignment.roleName,
    hierarchyLevel: activeAssignment.hierarchyLevel,
    companyId: activeCompanyId,
    companyName: activeCompany?.name ?? 'Distribution Company',
    branchId: activeBranchId ?? null,
    distributorId: activeAssignment.distributorId ?? null,
    customerId: activeAssignment.customerId ?? null,
    permissions: permSet,
  };
}

export function shouldCheckTokenRevocation(): boolean {
  if (process.env.FIREBASE_CHECK_REVOKED === 'true') return true;
  if (process.env.FIREBASE_CHECK_REVOKED === 'false') return false;
  // Automatically enforce revocation lookup when explicit Firebase Admin credentials are mounted
  return Boolean(process.env.GOOGLE_APPLICATION_CREDENTIALS);
}

export function mapFirebaseAuthError(err: any): { status: number; message: string } {
  const code = typeof err?.code === 'string' ? err.code : '';
  if (code === 'auth/id-token-revoked') {
    return { status: 401, message: 'Unauthorized: Session token has been revoked. Please sign in again.' };
  }
  if (code === 'auth/id-token-expired') {
    return { status: 401, message: 'Unauthorized: Session token has expired. Please sign in again.' };
  }
  if (code === 'auth/user-disabled') {
    return { status: 401, message: 'Unauthorized: User account has been disabled.' };
  }
  return { status: 401, message: 'Unauthorized: Invalid or expired session token' };
}

export async function requireAuth(req: AuthRequest, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized: Missing Bearer token' });
  }

  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) {
    return res.status(401).json({ error: 'Unauthorized: Missing Bearer token' });
  }
  try {
    const decoded = await adminAuth.verifyIdToken(token, shouldCheckTokenRevocation());
    req.firebaseUser = decoded;

    const requestedCompanyId = req.headers['x-company-id'] as string | undefined;
    const requestedBranchId = req.headers['x-branch-id'] as string | undefined;

    req.tenant = await resolveTenantContext(decoded, requestedCompanyId, requestedBranchId);
    next();
  } catch (err) {
    if (err instanceof AuthResolutionError) {
      return res.status(err.status).json({ error: err.message });
    }
    console.error('Auth verification failed:', err);
    const mapped = mapFirebaseAuthError(err);
    return res.status(mapped.status).json({ error: mapped.message });
  }
}

export function requirePermission(moduleKey: string, actionKey: string) {
  return (req: AuthRequest, res: Response, next: NextFunction) => {
    const tenant = req.tenant;
    if (!tenant) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    if (tenant.isSuperAdmin) {
      return next();
    }
    if (!tenant.permissions.has(`${moduleKey}:${actionKey}`)) {
      return res.status(403).json({
        error: `Forbidden: Missing '${actionKey}' permission on '${moduleKey}' module.`,
      });
    }
    next();
  };
}

export function requireAnyPermission(checks: Array<[string, string]>) {
  return (req: AuthRequest, res: Response, next: NextFunction) => {
    const tenant = req.tenant;
    if (!tenant) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    if (tenant.isSuperAdmin) {
      return next();
    }
    const ok = checks.some(([mod, act]) => tenant.permissions.has(`${mod}:${act}`));
    if (!ok) {
      const label = checks.map(([m, a]) => `${m}:${a}`).join(' or ');
      return res.status(403).json({
        error: `Forbidden: Missing required operational permission (${label}).`,
      });
    }
    next();
  };
}

export async function writeAuditLog(params: {
  tenant: TenantContext;
  entityType: string;
  entityId: string;
  action: string;
  oldValues?: unknown;
  newValues?: unknown;
  ipAddress?: string;
}) {
  try {
    await db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT set_config('app.rls_mode', 'STRICT', true), set_config('app.company_id', ${params.tenant.companyId}, true), set_config('app.current_company_id', ${params.tenant.companyId}, true)`
      );
      await tx.insert(auditLogs).values({
        companyId: params.tenant.companyId,
        branchId: params.tenant.branchId,
        userId: params.tenant.userId,
        userEmail: params.tenant.email,
        entityType: params.entityType,
        entityId: params.entityId,
        action: params.action,
        oldValues: params.oldValues ?? null,
        newValues: params.newValues ?? null,
        ipAddress: params.ipAddress ?? null,
      });
    });
  } catch (error) {
    console.error('Failed to record audit log:', error);
  }
}
