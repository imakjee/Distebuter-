import { Router } from 'express';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import {
  accounts,
  branches,
  claimAttachments,
  claimHistory,
  claimItems,
  claims,
  claimSettlements,
  customers,
  distributors,
  notifications,
  products,
  productUnits,
  returns,
  salesInvoiceItems,
  salesInvoices,
  secondaryInvoiceItems,
  secondaryInvoices,
  secondaryLedgerEntries,
  stockBatches,
  tradeSchemes,
  unitConversions,
  warehouses,
} from '../../db/schema.ts';
import { AuthRequest, requirePermission, writeAuditLog } from '../../middleware/auth.ts';
import { round2 } from '../../lib/pk-validators.ts';
import { convertToBaseUnits, deductStockFEFO, recordStockIn } from '../services/inventory.service.ts';
import { getControlAccount, postJournalEntry } from '../services/accounting.service.ts';
import { getSchemeExpenseAccount } from '../services/scheme.service.ts';
import {
  assertBranchAccess,
  assertCompanyRecord,
  assertCustomerAccess,
  assertDistributorAccess,
  assertSalesmanCustomerAccess,
  canViewInternalCosts,
  filterCustomersForSalesman,
  HttpError,
  isBranchScopedRole,
  resolveAuthenticatedSalesman,
  sanitizeBatchForTenant,
  sanitizeInvoiceForTenant,
  sanitizeProductForTenant,
  sendRouteError,
  withTenantTx,
} from '../services/tenant-guard.ts';

const router = Router();

const CLAIM_TYPES = [
  'EXPIRY',
  'DAMAGED_GOODS',
  'SHORT_SUPPLY',
  'QUALITY_COMPLAINT',
  'DISTRIBUTOR_CLAIM',
  'RETAILER_CLAIM',
  'PROMOTIONAL_SCHEME',
  'PRICING_DIFFERENCE',
  'SALES_RETURN',
] as const;

const DISPOSITIONS = ['NO_STOCK_MOVEMENT', 'RESTOCK_AVAILABLE', 'QUARANTINE_DAMAGED', 'EXPIRED_SCRAP'] as const;
const SETTLEMENT_MODES = ['CREDIT_NOTE', 'REPLACEMENT_GOODS', 'BANK_CASH_REFUND'] as const;
const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'application/pdf', 'text/plain']);
const MAX_ATTACHMENT_BYTES = 1_500_000; // 1.5 MB safety limit per uploaded file

function computeAgingBucket(days: number): string {
  if (days <= 7) return '0-7 Days';
  if (days <= 15) return '8-15 Days';
  if (days <= 30) return '16-30 Days';
  if (days <= 60) return '31-60 Days';
  return '60+ Days';
}

function daysBetween(fromDateStr: string, toDateStr: string): number {
  const fromMs = new Date(`${fromDateStr}T00:00:00Z`).getTime();
  const toMs = new Date(`${toDateStr}T00:00:00Z`).getTime();
  if (Number.isNaN(fromMs) || Number.isNaN(toMs)) return 0;
  return Math.max(0, Math.floor((toMs - fromMs) / 86_400_000));
}

function validateSafeHttpsUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new HttpError(400, 'Attachment URL must be a valid https:// URL.');
  }
  if (parsed.protocol !== 'https:') {
    throw new HttpError(400, 'Only https:// URLs are permitted for external attachments.');
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '0.0.0.0' ||
    host.startsWith('169.254.') ||
    host.startsWith('10.') ||
    host.startsWith('192.168.')
  ) {
    throw new HttpError(400, 'Private or local network URLs are not permitted.');
  }
  return parsed.toString();
}

function sanitizeBase64Payload(raw: string, mimeType: string): { cleanBase64: string; byteSize: number } {
  let clean = raw.trim();
  const prefixMatch = /^data:([^;]+);base64,(.*)$/s.exec(clean);
  if (prefixMatch) {
    if (prefixMatch[1].toLowerCase() !== mimeType.toLowerCase()) {
      throw new HttpError(400, 'Data URL MIME type does not match declared file MIME type.');
    }
    clean = prefixMatch[2];
  }
  if (!/^[A-Za-z0-9+/=\r\n]+$/.test(clean)) {
    throw new HttpError(400, 'Invalid base64 attachment encoding.');
  }
  const stripped = clean.replace(/[\r\n]/g, '');
  const buf = Buffer.from(stripped, 'base64');
  if (buf.length === 0) {
    throw new HttpError(400, 'Attachment file is empty.');
  }
  if (buf.length > MAX_ATTACHMENT_BYTES) {
    throw new HttpError(400, 'Attachment exceeds 1.5 MB maximum file size.');
  }
  return { cleanBase64: stripped, byteSize: buf.length };
}

function sanitizeFileName(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'evidence_file';
}

function generateUniqueClaimNumber(): string {
  const ym = new Date().toISOString().slice(0, 7).replace('-', '');
  const rand = Math.floor(1000 + Math.random() * 9000);
  return `CLM-${ym}-${Date.now().toString().slice(-5)}-${rand}`;
}

// ============================================================================
// 1. OVERVIEW, AGING METRICS & CATALOG LOOKUPS
// ============================================================================

router.get('/claims/overview', requirePermission('claims', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const qClaimType = req.query.claimType ? String(req.query.claimType) : '';
    const qStatus = req.query.status ? String(req.query.status) : '';
    const qPartyType = req.query.partyType ? String(req.query.partyType) : '';
    const qBranchId = req.query.branchId ? String(req.query.branchId) : '';
    const qFrom = req.query.from ? String(req.query.from) : '';
    const qTo = req.query.to ? String(req.query.to) : '';
    const qSearch = req.query.search ? String(req.query.search).trim().toLowerCase() : '';

    const data = await withTenantTx(tenant, async (tx) => {
      const cid = tenant.companyId;
      const conds: any[] = [eq(claims.companyId, cid)];
      if (isBranchScopedRole(tenant) && tenant.branchId) {
        conds.push(eq(claims.branchId, tenant.branchId));
      } else if (qBranchId) {
        conds.push(eq(claims.branchId, qBranchId));
      }
      const isDistRole = !tenant.isSuperAdmin && tenant.roleCode === 'DISTRIBUTOR';
      const isCustRole = !tenant.isSuperAdmin && tenant.roleCode === 'CUSTOMER';
      const isSmRole = !tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN';
      if (isDistRole) {
        if (!tenant.distributorId) {
          throw new HttpError(403, 'Forbidden: Your user account is not linked to a distributor profile.');
        }
        conds.push(eq(claims.distributorId, tenant.distributorId));
      }
      if (isCustRole) {
        if (!tenant.customerId) {
          throw new HttpError(403, 'Forbidden: Your user account is not linked to a customer profile.');
        }
        conds.push(eq(claims.customerId, tenant.customerId));
      }
      const callerSm = isSmRole ? await resolveAuthenticatedSalesman(tx, tenant) : null;
      if (callerSm && callerSm.distributorId) {
        conds.push(eq(claims.distributorId, callerSm.distributorId));
      }
      if (qClaimType) conds.push(eq(claims.claimType, qClaimType));
      if (qStatus) conds.push(eq(claims.status, qStatus));
      if (qPartyType) conds.push(eq(claims.partyType, qPartyType));

      const [
        claimRows,
        allBranches,
        allDistributors,
        allCustomers,
        allWarehouses,
        allProducts,
        allUnits,
        allConversions,
        allBatches,
        allSchemes,
        allAccounts,
        allAttachments,
        allSettlements,
        primaryInvs,
        secInvs,
      ] = await Promise.all([
        tx.select().from(claims).where(and(...conds)).orderBy(desc(claims.createdAt)),
        tx.select().from(branches).where(eq(branches.companyId, cid)),
        tx.select().from(distributors).where(eq(distributors.companyId, cid)),
        tx.select().from(customers).where(eq(customers.companyId, cid)),
        tx.select().from(warehouses).where(eq(warehouses.companyId, cid)),
        tx.select().from(products).where(eq(products.companyId, cid)),
        tx.select().from(productUnits).where(eq(productUnits.companyId, cid)),
        tx.select().from(unitConversions).where(eq(unitConversions.companyId, cid)),
        tx.select().from(stockBatches).where(eq(stockBatches.companyId, cid)),
        tx.select().from(tradeSchemes).where(eq(tradeSchemes.companyId, cid)),
        tx.select().from(accounts).where(eq(accounts.companyId, cid)),
        tx.select({ id: claimAttachments.id, claimId: claimAttachments.claimId }).from(claimAttachments).where(eq(claimAttachments.companyId, cid)),
        tx.select().from(claimSettlements).where(eq(claimSettlements.companyId, cid)).orderBy(desc(claimSettlements.createdAt)),
        tx.select({ id: salesInvoices.id, invoiceNumber: salesInvoices.invoiceNumber, distributorId: salesInvoices.distributorId, customerId: salesInvoices.customerId, netTotal: salesInvoices.netTotal, invoiceDate: salesInvoices.invoiceDate }).from(salesInvoices).where(eq(salesInvoices.companyId, cid)),
        tx.select({ id: secondaryInvoices.id, invoiceNumber: secondaryInvoices.invoiceNumber, distributorId: secondaryInvoices.distributorId, customerId: secondaryInvoices.customerId, netTotal: secondaryInvoices.netTotal, invoiceDate: secondaryInvoices.invoiceDate }).from(secondaryInvoices).where(eq(secondaryInvoices.companyId, cid)),
      ]);

      const brMap = new Map<string, any>(allBranches.map((b: any) => [b.id, b]));
      const distMap = new Map<string, any>(allDistributors.map((d: any) => [d.id, d]));
      const custMap = new Map<string, any>(allCustomers.map((c: any) => [c.id, c]));
      const schMap = new Map<string, any>(allSchemes.map((s: any) => [s.id, s]));
      const pInvMap = new Map<string, any>(primaryInvs.map((i: any) => [i.id, i]));
      const sInvMap = new Map<string, any>(secInvs.map((i: any) => [i.id, i]));

      const attCountMap = new Map<string, number>();
      for (const a of allAttachments) {
        attCountMap.set(a.claimId, (attCountMap.get(a.claimId) || 0) + 1);
      }

      const todayStr = new Date().toISOString().slice(0, 10);

      let filtered = claimRows.map((c: any) => {
        const dist = c.distributorId ? distMap.get(c.distributorId) : null;
        const cust = c.customerId ? custMap.get(c.customerId) : null;
        const pInv = c.salesInvoiceId ? pInvMap.get(c.salesInvoiceId) : null;
        const sInv = c.secondaryInvoiceId ? sInvMap.get(c.secondaryInvoiceId) : null;
        const sch = c.tradeSchemeId ? schMap.get(c.tradeSchemeId) : null;
        const ageDays = daysBetween(c.claimDate, todayStr);
        const isOpen = c.status !== 'SETTLED' && c.status !== 'REJECTED';
        return {
          ...c,
          branchName: brMap.get(c.branchId)?.name || '',
          partyName: dist?.businessName || cust?.shopName || 'Unknown Party',
          partyCode: dist?.code || cust?.code || '',
          invoiceNumber: pInv?.invoiceNumber || sInv?.invoiceNumber || null,
          schemeName: sch ? `${sch.schemeCode} — ${sch.name}` : null,
          attachmentCount: attCountMap.get(c.id) || 0,
          ageDays: isOpen ? ageDays : 0,
          agingBucket: isOpen ? computeAgingBucket(ageDays) : 'Closed',
        };
      });

      if (qFrom) filtered = filtered.filter((c: any) => c.claimDate >= qFrom);
      if (qTo) filtered = filtered.filter((c: any) => c.claimDate <= qTo);
      if (qSearch) {
        filtered = filtered.filter(
          (c: any) =>
            c.claimNumber.toLowerCase().includes(qSearch) ||
            c.partyName.toLowerCase().includes(qSearch) ||
            (c.invoiceNumber || '').toLowerCase().includes(qSearch) ||
            c.reason.toLowerCase().includes(qSearch)
        );
      }

      const claimIdSet = new Set(filtered.map((c: any) => c.id));
      const scopedSettlements = allSettlements.filter((s: any) => claimIdSet.has(s.claimId));

      const kpis = {
        totalClaims: filtered.length,
        registeredCount: filtered.filter((c: any) => c.status === 'REGISTERED').length,
        verifiedCount: filtered.filter((c: any) => c.status === 'VERIFIED').length,
        approvedPendingSettleCount: filtered.filter((c: any) => c.status === 'APPROVED' || c.status === 'PARTIALLY_SETTLED').length,
        settledCount: filtered.filter((c: any) => c.status === 'SETTLED').length,
        rejectedCount: filtered.filter((c: any) => c.status === 'REJECTED').length,
        totalClaimedAmount: round2(filtered.reduce((s: number, c: any) => s + Number(c.claimedAmount || 0), 0)),
        totalApprovedAmount: round2(filtered.reduce((s: number, c: any) => s + Number(c.approvedAmount || 0), 0)),
        totalSettledAmount: round2(filtered.reduce((s: number, c: any) => s + Number(c.settledAmount || 0), 0)),
        totalPendingLiability: round2(
          filtered
            .filter((c: any) => c.status !== 'REJECTED' && c.status !== 'SETTLED')
            .reduce((s: number, c: any) => {
              const exposure = c.status === 'APPROVED' || c.status === 'PARTIALLY_SETTLED' ? Number(c.remainingAmount || 0) : Number(c.claimedAmount || 0);
              return s + exposure;
            }, 0)
        ),
      };

      const agingBucketOrder = ['0-7 Days', '8-15 Days', '16-30 Days', '31-60 Days', '60+ Days'];
      const agingMap = new Map(agingBucketOrder.map((b) => [b, { bucket: b, count: 0, exposureAmount: 0 }]));
      for (const c of filtered) {
        if (c.status === 'SETTLED' || c.status === 'REJECTED') continue;
        const entry = agingMap.get(c.agingBucket);
        if (!entry) continue;
        entry.count += 1;
        const exp = c.status === 'APPROVED' || c.status === 'PARTIALLY_SETTLED' ? Number(c.remainingAmount || 0) : Number(c.claimedAmount || 0);
        entry.exposureAmount = round2(entry.exposureAmount + exp);
      }

      const modeMap = new Map<string, { mode: string; count: number; totalAmount: number; totalReplacementQty: number }>();
      for (const m of SETTLEMENT_MODES) {
        modeMap.set(m, { mode: m, count: 0, totalAmount: 0, totalReplacementQty: 0 });
      }
      for (const s of scopedSettlements) {
        const m = modeMap.get(s.settlementType);
        if (!m) continue;
        m.count += 1;
        m.totalAmount = round2(m.totalAmount + Number(s.settledAmount || 0));
        m.totalReplacementQty = Number((m.totalReplacementQty + Number(s.replacementQtyBase || 0)).toFixed(3));
      }

      const typeSummaryMap = new Map<string, { claimType: string; count: number; claimed: number; approved: number; settled: number }>();
      for (const t of CLAIM_TYPES) {
        typeSummaryMap.set(t, { claimType: t, count: 0, claimed: 0, approved: 0, settled: 0 });
      }
      for (const c of filtered) {
        const ts = typeSummaryMap.get(c.claimType);
        if (!ts) continue;
        ts.count += 1;
        ts.claimed = round2(ts.claimed + Number(c.claimedAmount || 0));
        ts.approved = round2(ts.approved + Number(c.approvedAmount || 0));
        ts.settled = round2(ts.settled + Number(c.settledAmount || 0));
      }

      const showCosts = canViewInternalCosts(tenant);
      const isExternalOrField = isDistRole || isCustRole || Boolean(callerSm);
      const visibleBranches =
        (isBranchScopedRole(tenant) || isExternalOrField) && tenant.branchId
          ? allBranches.filter((b: any) => b.id === tenant.branchId)
          : allBranches;
      const visibleWarehouses = isExternalOrField
        ? []
        : allWarehouses.filter(
            (w: any) =>
              w.warehouseType !== 'VAN' &&
              w.isActive &&
              (!isBranchScopedRole(tenant) || !tenant.branchId || w.branchId === tenant.branchId)
          );
      const visibleBatches = isExternalOrField
        ? []
        : allBatches.map((b: any) => sanitizeBatchForTenant(tenant, b));
      const visibleProducts = allProducts
        .filter((p: any) => p.status === 'ACTIVE')
        .map((p: any) => sanitizeProductForTenant(tenant, p));
      const visibleAccounts = showCosts
        ? allAccounts.filter((a: any) => a.isPostable && (a.accountType === 'ASSET' || a.accountType === 'EXPENSE'))
        : [];
      const visibleDistributors = isCustRole
        ? []
        : isDistRole
        ? allDistributors.filter((d: any) => d.id === tenant.distributorId)
        : callerSm?.distributorId
        ? allDistributors.filter((d: any) => d.id === callerSm.distributorId)
        : isBranchScopedRole(tenant) && tenant.branchId
        ? allDistributors.filter((d: any) => d.branchId === tenant.branchId)
        : allDistributors;
      const visibleCustomers = isCustRole
        ? allCustomers.filter((c: any) => c.id === tenant.customerId)
        : isDistRole
        ? allCustomers.filter((c: any) => c.distributorId === tenant.distributorId)
        : callerSm
        ? await filterCustomersForSalesman(tx, tenant.companyId, callerSm, allCustomers)
        : isBranchScopedRole(tenant) && tenant.branchId
        ? allCustomers.filter((c: any) => c.branchId === tenant.branchId)
        : allCustomers;

      return {
        kpis,
        claims: filtered,
        agingBuckets: Array.from(agingMap.values()),
        settlementByMode: Array.from(modeMap.values()),
        byClaimType: Array.from(typeSummaryMap.values()).filter((x) => x.count > 0),
        recentSettlements: scopedSettlements.slice(0, 50),
        branches: visibleBranches,
        warehouses: visibleWarehouses,
        distributors: visibleDistributors,
        customers: visibleCustomers,
        products: visibleProducts,
        units: allUnits,
        conversions: allConversions,
        batches: visibleBatches,
        tradeSchemes: allSchemes,
        accounts: visibleAccounts,
      };
    });

    res.json(data);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load Claims & Settlement overview.');
  }
});

// ============================================================================
// 2. INVOICE LOOKUP FOR CLAIM REGISTRATION (PRIMARY & SECONDARY INVOICES)
// ============================================================================

router.get('/claims/lookup-invoices', requirePermission('claims', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const partyType = String(req.query.partyType || 'DISTRIBUTOR');
    const distributorId = req.query.distributorId ? String(req.query.distributorId) : '';
    const customerId = req.query.customerId ? String(req.query.customerId) : '';
    const invoiceSource = String(req.query.invoiceSource || (partyType === 'DISTRIBUTOR' ? 'PRIMARY_INVOICE' : 'PRIMARY_INVOICE'));

    const rows = await withTenantTx(tenant, async (tx) => {
      const cid = tenant.companyId;
      const isDistRole = !tenant.isSuperAdmin && tenant.roleCode === 'DISTRIBUTOR';
      const isCustRole = !tenant.isSuperAdmin && tenant.roleCode === 'CUSTOMER';
      const isSmRole = !tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN';

      if (isDistRole) {
        if (!tenant.distributorId) {
          throw new HttpError(403, 'Forbidden: Your user account is not linked to a distributor profile.');
        }
        if (distributorId && distributorId !== tenant.distributorId) {
          throw new HttpError(403, 'Forbidden: Cannot inspect invoices for another distributor.');
        }
      }
      if (isCustRole) {
        if (!tenant.customerId) {
          throw new HttpError(403, 'Forbidden: Your user account is not linked to a customer profile.');
        }
        if (distributorId) {
          throw new HttpError(403, 'Forbidden: Customers cannot inspect distributor invoices.');
        }
        if (customerId && customerId !== tenant.customerId) {
          throw new HttpError(403, 'Forbidden: Cannot inspect invoices for another customer.');
        }
      }
      const callerSm = isSmRole ? await resolveAuthenticatedSalesman(tx, tenant) : null;
      if (callerSm?.distributorId && distributorId && distributorId !== callerSm.distributorId) {
        throw new HttpError(403, 'Forbidden: Cannot inspect invoices for another distributor.');
      }
      if (callerSm && customerId) {
        const cust = await assertCompanyRecord<any>(tx, customers, customerId, cid, 'Customer');
        await assertSalesmanCustomerAccess(tx, tenant, callerSm, cust, 'invoice lookup');
      }

      const effectiveDistId = isDistRole
        ? tenant.distributorId!
        : callerSm?.distributorId
        ? callerSm.distributorId
        : distributorId;
      const effectiveCustId = isCustRole ? tenant.customerId! : customerId;

      if (invoiceSource === 'SECONDARY_INVOICE') {
        const conds: any[] = [eq(secondaryInvoices.companyId, cid)];
        if (isBranchScopedRole(tenant) && tenant.branchId) conds.push(eq(secondaryInvoices.branchId, tenant.branchId));
        if (effectiveDistId) conds.push(eq(secondaryInvoices.distributorId, effectiveDistId));
        if (effectiveCustId) conds.push(eq(secondaryInvoices.customerId, effectiveCustId));

        let invs = await tx.select().from(secondaryInvoices).where(and(...conds)).orderBy(desc(secondaryInvoices.invoiceDate)).limit(30);
        if (callerSm && !effectiveCustId) {
          const allCusts = await tx.select().from(customers).where(eq(customers.companyId, cid));
          const allowedCustIds = new Set((await filterCustomersForSalesman(tx, cid, callerSm, allCusts)).map((c: any) => c.id));
          invs = invs.filter((i: any) => !i.customerId || allowedCustIds.has(i.customerId));
        }
        const invIds = invs.map((i: any) => i.id);
        const items = invIds.length > 0 ? await tx.select().from(secondaryInvoiceItems).where(inArray(secondaryInvoiceItems.secondaryInvoiceId, invIds)) : [];
        return invs.map((inv: any) =>
          sanitizeInvoiceForTenant(tenant, {
            ...inv,
            invoiceSource: 'SECONDARY_INVOICE',
            items: items.filter((it: any) => it.secondaryInvoiceId === inv.id),
          })
        );
      }

      const conds: any[] = [eq(salesInvoices.companyId, cid), eq(salesInvoices.status, 'POSTED')];
      if (isBranchScopedRole(tenant) && tenant.branchId) conds.push(eq(salesInvoices.branchId, tenant.branchId));
      if (effectiveDistId) conds.push(eq(salesInvoices.distributorId, effectiveDistId));
      if (effectiveCustId) conds.push(eq(salesInvoices.customerId, effectiveCustId));

      let invs = await tx.select().from(salesInvoices).where(and(...conds)).orderBy(desc(salesInvoices.invoiceDate)).limit(30);
      if (callerSm && !effectiveCustId) {
        const allCusts = await tx.select().from(customers).where(eq(customers.companyId, cid));
        const allowedCustIds = new Set((await filterCustomersForSalesman(tx, cid, callerSm, allCusts)).map((c: any) => c.id));
        invs = invs.filter((i: any) => !i.customerId || allowedCustIds.has(i.customerId));
      }
      const invIds = invs.map((i: any) => i.id);
      const items = invIds.length > 0 ? await tx.select().from(salesInvoiceItems).where(inArray(salesInvoiceItems.salesInvoiceId, invIds)) : [];
      return invs.map((inv: any) =>
        sanitizeInvoiceForTenant(tenant, {
          ...inv,
          invoiceSource: 'PRIMARY_INVOICE',
          items: items.filter((it: any) => it.salesInvoiceId === inv.id),
        })
      );
    });

    res.json(rows);
  } catch (error) {
    sendRouteError(res, error, 'Failed to look up invoices.');
  }
});

// ============================================================================
// 3. AGING & SETTLEMENT REPORTS
// ============================================================================

router.get('/claims/reports/aging-settlement', requirePermission('claims', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const from = req.query.from ? String(req.query.from) : '';
    const to = req.query.to ? String(req.query.to) : '';
    const claimType = req.query.claimType ? String(req.query.claimType) : '';

    const report = await withTenantTx(tenant, async (tx) => {
      const cid = tenant.companyId;
      const conds: any[] = [eq(claims.companyId, cid)];
      if (isBranchScopedRole(tenant) && tenant.branchId) conds.push(eq(claims.branchId, tenant.branchId));
      if (!tenant.isSuperAdmin && tenant.roleCode === 'DISTRIBUTOR') {
        if (!tenant.distributorId) {
          throw new HttpError(403, 'Forbidden: Your user account is not linked to a distributor profile.');
        }
        conds.push(eq(claims.distributorId, tenant.distributorId));
      }
      if (!tenant.isSuperAdmin && tenant.roleCode === 'CUSTOMER') {
        if (!tenant.customerId) {
          throw new HttpError(403, 'Forbidden: Your user account is not linked to a customer profile.');
        }
        conds.push(eq(claims.customerId, tenant.customerId));
      }
      if (!tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN') {
        const callerSm = await resolveAuthenticatedSalesman(tx, tenant);
        if (callerSm.distributorId) conds.push(eq(claims.distributorId, callerSm.distributorId));
      }
      if (claimType) conds.push(eq(claims.claimType, claimType));

      const [claimRows, settleRows, distRows, custRows] = await Promise.all([
        tx.select().from(claims).where(and(...conds)).orderBy(desc(claims.claimDate)),
        tx.select().from(claimSettlements).where(eq(claimSettlements.companyId, cid)).orderBy(desc(claimSettlements.settlementDate)),
        tx.select().from(distributors).where(eq(distributors.companyId, cid)),
        tx.select().from(customers).where(eq(customers.companyId, cid)),
      ]);

      const scopedClaims = claimRows.filter((c: any) => {
        if (from && c.claimDate < from) return false;
        if (to && c.claimDate > to) return false;
        return true;
      });
      const claimMap = new Map<string, any>(scopedClaims.map((c: any) => [c.id, c]));
      const distMap = new Map<string, string>(distRows.map((d: any) => [d.id, d.businessName]));
      const custMap = new Map<string, string>(custRows.map((c: any) => [c.id, c.shopName]));
      const todayStr = new Date().toISOString().slice(0, 10);

      const openClaims = scopedClaims
        .filter((c: any) => c.status !== 'SETTLED' && c.status !== 'REJECTED')
        .map((c: any) => {
          const ageDays = daysBetween(c.claimDate, todayStr);
          const exposure =
            c.status === 'APPROVED' || c.status === 'PARTIALLY_SETTLED' ? Number(c.remainingAmount || 0) : Number(c.claimedAmount || 0);
          return {
            id: c.id,
            claimNumber: c.claimNumber,
            claimType: c.claimType,
            partyType: c.partyType,
            partyName: c.distributorId ? distMap.get(c.distributorId) || 'Distributor' : custMap.get(c.customerId || '') || 'Customer',
            claimDate: c.claimDate,
            status: c.status,
            ageDays,
            agingBucket: computeAgingBucket(ageDays),
            claimedAmount: Number(c.claimedAmount),
            approvedAmount: Number(c.approvedAmount),
            settledAmount: Number(c.settledAmount),
            exposureAmount: round2(exposure),
          };
        });

      const scopedSettlements = settleRows
        .filter((s: any) => claimMap.has(s.claimId))
        .map((s: any) => {
          const c = claimMap.get(s.claimId)!;
          return {
            ...s,
            claimNumber: c.claimNumber,
            claimType: c.claimType,
            partyName: c.distributorId ? distMap.get(c.distributorId) || 'Distributor' : custMap.get(c.customerId || '') || 'Customer',
          };
        });

      return {
        openClaims,
        settlements: scopedSettlements,
        totals: {
          openCount: openClaims.length,
          openExposure: round2(openClaims.reduce((s: number, r: any) => s + r.exposureAmount, 0)),
          settledCount: scopedSettlements.length,
          totalSettledValue: round2(scopedSettlements.reduce((s: number, r: any) => s + Number(r.settledAmount || 0), 0)),
          totalReplacementCogs: round2(scopedSettlements.reduce((s: number, r: any) => s + Number(r.replacementCogs || 0), 0)),
        },
      };
    });

    res.json(report);
  } catch (error) {
    sendRouteError(res, error, 'Failed to generate aging and settlement report.');
  }
});

// ============================================================================
// 4. CLAIM DETAIL & ATTACHMENT SERVING
// ============================================================================

router.get('/claims/:id', requirePermission('claims', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const detail = await withTenantTx(tenant, async (tx) => {
      const claim = await assertCompanyRecord<any>(tx, claims, req.params.id, tenant.companyId, 'Claim');
      assertBranchAccess(tenant, claim.branchId, 'claim');
      if (!tenant.isSuperAdmin && tenant.roleCode === 'DISTRIBUTOR') {
        if (!tenant.distributorId || claim.distributorId !== tenant.distributorId) {
          throw new HttpError(403, 'Forbidden: Cannot view another distributor claim.');
        }
      }
      if (!tenant.isSuperAdmin && tenant.roleCode === 'CUSTOMER') {
        assertCustomerAccess(tenant, claim.customerId, 'claim');
      }
      if (!tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN') {
        const callerSm = await resolveAuthenticatedSalesman(tx, tenant);
        if (callerSm.distributorId && claim.distributorId !== callerSm.distributorId) {
          throw new HttpError(403, 'Forbidden: Cannot view another distributor claim.');
        }
      }

      const [items, atts, settles, hist, allProds, allUnits, distRow, custRow, pInv, sInv, schRow] = await Promise.all([
        tx.select().from(claimItems).where(eq(claimItems.claimId, claim.id)),
        tx
          .select({
            id: claimAttachments.id,
            claimId: claimAttachments.claimId,
            fileName: claimAttachments.fileName,
            mimeType: claimAttachments.mimeType,
            fileSizeBytes: claimAttachments.fileSizeBytes,
            attachmentCategory: claimAttachments.attachmentCategory,
            storageUrl: claimAttachments.storageUrl,
            uploadedBy: claimAttachments.uploadedBy,
            createdAt: claimAttachments.createdAt,
            hasData: claimAttachments.dataBase64,
          })
          .from(claimAttachments)
          .where(eq(claimAttachments.claimId, claim.id))
          .orderBy(desc(claimAttachments.createdAt)),
        tx.select().from(claimSettlements).where(eq(claimSettlements.claimId, claim.id)).orderBy(desc(claimSettlements.createdAt)),
        tx.select().from(claimHistory).where(eq(claimHistory.claimId, claim.id)).orderBy(desc(claimHistory.createdAt)),
        tx.select().from(products).where(eq(products.companyId, tenant.companyId)),
        tx.select().from(productUnits).where(eq(productUnits.companyId, tenant.companyId)),
        claim.distributorId ? tx.select().from(distributors).where(eq(distributors.id, claim.distributorId)).limit(1) : Promise.resolve([]),
        claim.customerId ? tx.select().from(customers).where(eq(customers.id, claim.customerId)).limit(1) : Promise.resolve([]),
        claim.salesInvoiceId ? tx.select().from(salesInvoices).where(eq(salesInvoices.id, claim.salesInvoiceId)).limit(1) : Promise.resolve([]),
        claim.secondaryInvoiceId ? tx.select().from(secondaryInvoices).where(eq(secondaryInvoices.id, claim.secondaryInvoiceId)).limit(1) : Promise.resolve([]),
        claim.tradeSchemeId ? tx.select().from(tradeSchemes).where(eq(tradeSchemes.id, claim.tradeSchemeId)).limit(1) : Promise.resolve([]),
      ]);

      const prodMap = new Map<string, any>(allProds.map((p: any) => [p.id, p]));
      const unitMap = new Map<string, any>(allUnits.map((u: any) => [u.id, u]));

      return {
        claim: {
          ...claim,
          partyName: distRow[0]?.businessName || custRow[0]?.shopName || '',
          partyCode: distRow[0]?.code || custRow[0]?.code || '',
          invoiceNumber: pInv[0]?.invoiceNumber || sInv[0]?.invoiceNumber || null,
          schemeName: schRow[0] ? `${schRow[0].schemeCode} — ${schRow[0].name}` : null,
        },
        items: items.map((it: any) => {
          const p = prodMap.get(it.productId);
          const u = unitMap.get(it.unitId);
          return {
            ...it,
            sku: p?.sku || '',
            productName: p?.name || '',
            unitCode: u?.shortCode || '',
          };
        }),
        attachments: atts.map((a: any) => ({
          id: a.id,
          claimId: a.claimId,
          fileName: a.fileName,
          mimeType: a.mimeType,
          fileSizeBytes: a.fileSizeBytes,
          attachmentCategory: a.attachmentCategory,
          storageUrl: a.storageUrl,
          downloadPath: a.hasData ? `/api/v1/claims/${claim.id}/attachments/${a.id}/file` : a.storageUrl,
          createdAt: a.createdAt,
        })),
        settlements: settles,
        history: hist,
      };
    });

    res.json(detail);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load claim detail.');
  }
});

router.get('/claims/:id/attachments/:attId/file', requirePermission('claims', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const att = await withTenantTx(tenant, async (tx) => {
      const claim = await assertCompanyRecord<any>(tx, claims, req.params.id, tenant.companyId, 'Claim');
      assertBranchAccess(tenant, claim.branchId, 'claim attachment');
      if (!tenant.isSuperAdmin && tenant.roleCode === 'DISTRIBUTOR') {
        if (!tenant.distributorId || claim.distributorId !== tenant.distributorId) {
          throw new HttpError(403, 'Forbidden: Cannot access attachment for another distributor.');
        }
      }
      if (!tenant.isSuperAdmin && tenant.roleCode === 'CUSTOMER') {
        assertCustomerAccess(tenant, claim.customerId, 'claim attachment');
      }
      if (!tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN') {
        const callerSm = await resolveAuthenticatedSalesman(tx, tenant);
        if (callerSm.distributorId && claim.distributorId !== callerSm.distributorId) {
          throw new HttpError(403, 'Forbidden: Cannot access attachment for another distributor.');
        }
      }
      const [row] = await tx
        .select()
        .from(claimAttachments)
        .where(
          and(
            eq(claimAttachments.id, req.params.attId),
            eq(claimAttachments.claimId, claim.id),
            eq(claimAttachments.companyId, tenant.companyId)
          )
        );
      if (!row) throw new HttpError(404, 'Attachment not found.');
      return row;
    });

    if (att.dataBase64) {
      if (!ALLOWED_MIME_TYPES.has(att.mimeType)) {
        return res.status(400).json({ error: 'Unsupported file MIME type.' });
      }
      const buf = Buffer.from(att.dataBase64, 'base64');
      res.setHeader('Content-Type', att.mimeType);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', 'sandbox');
      const disp = att.mimeType.startsWith('image/') || att.mimeType === 'application/pdf' ? 'inline' : 'attachment';
      res.setHeader('Content-Disposition', `${disp}; filename="${sanitizeFileName(att.fileName)}"`);
      return res.send(buf);
    }

    if (att.storageUrl) {
      const safe = validateSafeHttpsUrl(att.storageUrl);
      return res.json({ url: safe, fileName: att.fileName, mimeType: att.mimeType });
    }

    res.status(404).json({ error: 'No attachment content available.' });
  } catch (error) {
    sendRouteError(res, error, 'Failed to fetch attachment.');
  }
});

// ============================================================================
// 5. REGISTER CLAIM & UPLOAD EVIDENCE ATTACHMENTS
// ============================================================================

const attachmentInputSchema = z.object({
  fileName: z.string().min(1).max(120),
  mimeType: z.string().refine((m) => ALLOWED_MIME_TYPES.has(m.toLowerCase()), 'Unsupported attachment file type (JPEG, PNG, WebP, PDF, TXT only).'),
  attachmentCategory: z.enum(['PHOTO_EVIDENCE', 'INVOICE_SCAN', 'DAMAGE_REPORT', 'LAB_QC', 'OTHER']).default('PHOTO_EVIDENCE'),
  dataBase64: z.string().optional().nullable(),
  storageUrl: z.string().optional().nullable(),
});

router.post('/claims', requirePermission('claims', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      branchId: z.string().uuid().optional(),
      claimNumber: z.string().min(3).max(40).optional(),
      claimType: z.enum(CLAIM_TYPES),
      partyType: z.enum(['DISTRIBUTOR', 'CUSTOMER']),
      distributorId: z.string().uuid().optional().nullable(),
      customerId: z.string().uuid().optional().nullable(),
      invoiceSource: z.enum(['PRIMARY_INVOICE', 'SECONDARY_INVOICE', 'NONE']).default('NONE'),
      salesInvoiceId: z.string().uuid().optional().nullable(),
      secondaryInvoiceId: z.string().uuid().optional().nullable(),
      tradeSchemeId: z.string().uuid().optional().nullable(),
      warehouseId: z.string().uuid().optional().nullable(),
      claimDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      incidentDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
      preferredSettlementMode: z.enum(SETTLEMENT_MODES).default('CREDIT_NOTE'),
      reason: z.string().min(3).max(500),
      description: z.string().max(2000).optional().nullable(),
      idempotencyKey: z.string().min(6).optional(),
      items: z
        .array(
          z.object({
            productId: z.string().uuid(),
            unitId: z.string().uuid().optional(),
            batchId: z.string().uuid().optional().nullable(),
            batchNumber: z.string().max(60).optional().nullable(),
            expiryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
            invoicedQtyBase: z.coerce.number().min(0).default(0),
            claimedQty: z.coerce.number().positive(),
            unitPrice: z.coerce.number().positive(),
            disposition: z.enum(DISPOSITIONS).default('NO_STOCK_MOVEMENT'),
            conditionNotes: z.string().max(500).optional().nullable(),
          })
        )
        .min(1),
      attachments: z.array(attachmentInputSchema).max(5).optional().default([]),
    });

    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const result = await withTenantTx(tenant, async (tx) => {
      if (d.idempotencyKey) {
        const existingIdem = await tx
          .select()
          .from(claims)
          .where(and(eq(claims.companyId, tenant.companyId), eq(claims.idempotencyKey, d.idempotencyKey)));
        if (existingIdem.length > 0) {
          return { deduplicated: true, claim: existingIdem[0] };
        }
      }

      // Resolve party & branch boundaries
      let resolvedBranchId = d.branchId || tenant.branchId || '';
      let resolvedDistributorId: string | null = d.distributorId ?? null;
      let partyName = '';

      if (d.partyType === 'DISTRIBUTOR') {
        if (!tenant.isSuperAdmin && tenant.roleCode === 'CUSTOMER') {
          throw new HttpError(403, 'Forbidden: Customers cannot file distributor claims.');
        }
        if (!d.distributorId) throw new HttpError(400, 'Distributor selection is required for distributor claims.');
        assertDistributorAccess(tenant, d.distributorId);
        if (!tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN') {
          const callerSm = await resolveAuthenticatedSalesman(tx, tenant);
          if (callerSm.distributorId && d.distributorId !== callerSm.distributorId) {
            throw new HttpError(403, 'Forbidden: Cannot file claim for another distributor.');
          }
        }
        const dist = await assertCompanyRecord<any>(tx, distributors, d.distributorId, tenant.companyId, 'Distributor');
        assertBranchAccess(tenant, dist.branchId, 'distributor claim');
        if (!resolvedBranchId) resolvedBranchId = dist.branchId;
        partyName = dist.businessName;
      } else {
        if (!d.customerId) throw new HttpError(400, 'Customer/Retailer selection is required for customer/retailer claims.');
        assertCustomerAccess(tenant, d.customerId, 'customer claim');
        const cust = await assertCompanyRecord<any>(tx, customers, d.customerId, tenant.companyId, 'Customer');
        if (!tenant.isSuperAdmin && tenant.roleCode === 'DISTRIBUTOR') {
          if (!tenant.distributorId || cust.distributorId !== tenant.distributorId) {
            throw new HttpError(403, 'Forbidden: Customer is not assigned to your distributorship.');
          }
        }
        if (!tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN') {
          const callerSm = await resolveAuthenticatedSalesman(tx, tenant);
          await assertSalesmanCustomerAccess(tx, tenant, callerSm, cust, 'customer claim');
        }
        assertBranchAccess(tenant, cust.branchId, 'customer claim');
        if (!resolvedBranchId) resolvedBranchId = cust.branchId;
        if (!resolvedDistributorId && cust.distributorId) resolvedDistributorId = cust.distributorId;
        partyName = cust.shopName;
      }

      if (!resolvedBranchId) throw new HttpError(400, 'Branch selection is required.');
      await assertCompanyRecord(tx, branches, resolvedBranchId, tenant.companyId, 'Branch');
      assertBranchAccess(tenant, resolvedBranchId, 'claim branch');

      if (d.warehouseId) {
        const wh = await assertCompanyRecord<any>(tx, warehouses, d.warehouseId, tenant.companyId, 'Warehouse');
        assertBranchAccess(tenant, wh.branchId, 'claim warehouse');
        if (wh.warehouseType === 'VAN') throw new HttpError(400, 'Claim intake/replacement warehouse cannot be a mobile van.');
      }

      // Business Rule 2: Link & validate original invoice wherever applicable
      let finalInvoiceSource: 'PRIMARY_INVOICE' | 'SECONDARY_INVOICE' | 'NONE' = d.invoiceSource;
      if (d.salesInvoiceId) {
        const inv = await assertCompanyRecord<any>(tx, salesInvoices, d.salesInvoiceId, tenant.companyId, 'Primary sales invoice');
        assertBranchAccess(tenant, inv.branchId, 'sales invoice');
        if (d.distributorId && inv.distributorId && inv.distributorId !== d.distributorId) {
          throw new HttpError(400, 'Linked primary invoice does not belong to the selected distributor.');
        }
        if (d.customerId && inv.customerId && inv.customerId !== d.customerId) {
          throw new HttpError(400, 'Linked primary invoice does not belong to the selected customer.');
        }
        if (!resolvedDistributorId && inv.distributorId) resolvedDistributorId = inv.distributorId;
        finalInvoiceSource = 'PRIMARY_INVOICE';
      } else if (d.secondaryInvoiceId) {
        const secInv = await assertCompanyRecord<any>(tx, secondaryInvoices, d.secondaryInvoiceId, tenant.companyId, 'Secondary sales invoice');
        assertBranchAccess(tenant, secInv.branchId, 'secondary invoice');
        if (d.distributorId && secInv.distributorId !== d.distributorId) {
          throw new HttpError(400, 'Linked secondary invoice does not belong to the selected distributor.');
        }
        if (d.customerId && secInv.customerId !== d.customerId) {
          throw new HttpError(400, 'Linked secondary invoice does not belong to the selected retailer.');
        }
        resolvedDistributorId = secInv.distributorId;
        finalInvoiceSource = 'SECONDARY_INVOICE';
      } else if (d.claimType === 'SALES_RETURN' || d.claimType === 'SHORT_SUPPLY' || d.claimType === 'PRICING_DIFFERENCE') {
        throw new HttpError(400, `Original invoice reference is mandatory for ${d.claimType.replace(/_/g, ' ')} claims.`);
      }

      if (d.tradeSchemeId) {
        await assertCompanyRecord(tx, tradeSchemes, d.tradeSchemeId, tenant.companyId, 'Trade scheme');
      } else if (d.claimType === 'PROMOTIONAL_SCHEME') {
        throw new HttpError(400, 'Promotional scheme selection is required for promotional scheme claims.');
      }

      // Business Rule 1: Unique claim reference number
      const claimNumber = (d.claimNumber ? d.claimNumber.trim().toUpperCase() : generateUniqueClaimNumber());
      const existingNum = await tx
        .select({ id: claims.id })
        .from(claims)
        .where(and(eq(claims.companyId, tenant.companyId), eq(claims.claimNumber, claimNumber)));
      if (existingNum.length > 0) {
        throw new HttpError(409, `Claim reference number ${claimNumber} already exists in this company.`);
      }

      let totalClaimedQtyBase = 0;
      let totalClaimedAmount = 0;
      const preparedItems: any[] = [];

      for (const it of d.items) {
        const prod = await assertCompanyRecord<any>(tx, products, it.productId, tenant.companyId, 'Product');
        const unitId = it.unitId || prod.baseUnitId;
        const baseQty = await convertToBaseUnits(tx, tenant.companyId, prod.id, unitId, it.claimedQty);
        let batchRow: any = null;
        if (it.batchId) {
          batchRow = await assertCompanyRecord<any>(tx, stockBatches, it.batchId, tenant.companyId, 'Stock batch');
          if (batchRow.productId !== prod.id) {
            throw new HttpError(400, `Selected batch ${batchRow.batchNumber} does not match product ${prod.sku}.`);
          }
        }
        const lineAmt = round2(it.claimedQty * it.unitPrice);
        totalClaimedQtyBase = Number((totalClaimedQtyBase + baseQty).toFixed(3));
        totalClaimedAmount = round2(totalClaimedAmount + lineAmt);
        preparedItems.push({
          productId: prod.id,
          unitId,
          batchId: batchRow?.id ?? null,
          batchNumber: it.batchNumber?.trim() || batchRow?.batchNumber || null,
          expiryDate: it.expiryDate || batchRow?.expiryDate || null,
          invoicedQtyBase: it.invoicedQtyBase.toFixed(3),
          claimedQty: it.claimedQty.toFixed(3),
          claimedQtyBase: baseQty.toFixed(3),
          unitPrice: it.unitPrice.toFixed(4),
          claimedAmount: lineAmt.toFixed(2),
          disposition: it.disposition,
          conditionNotes: it.conditionNotes ?? null,
        });
      }

      const claimDate = d.claimDate || new Date().toISOString().slice(0, 10);

      const [claim] = await tx
        .insert(claims)
        .values({
          companyId: tenant.companyId,
          branchId: resolvedBranchId,
          claimNumber,
          claimType: d.claimType,
          partyType: d.partyType,
          distributorId: resolvedDistributorId,
          customerId: d.customerId ?? null,
          invoiceSource: finalInvoiceSource,
          salesInvoiceId: d.salesInvoiceId ?? null,
          secondaryInvoiceId: d.secondaryInvoiceId ?? null,
          tradeSchemeId: d.tradeSchemeId ?? null,
          warehouseId: d.warehouseId ?? null,
          claimDate,
          incidentDate: d.incidentDate ?? null,
          reason: d.reason.trim(),
          description: d.description?.trim() ?? null,
          claimedQtyBase: totalClaimedQtyBase.toFixed(3),
          claimedAmount: totalClaimedAmount.toFixed(2),
          status: 'REGISTERED',
          preferredSettlementMode: d.preferredSettlementMode,
          idempotencyKey: d.idempotencyKey ?? null,
          createdBy: tenant.userId,
        })
        .returning();

      for (const p of preparedItems) {
        await tx.insert(claimItems).values({
          claimId: claim.id,
          companyId: tenant.companyId,
          ...p,
        });
      }

      for (const att of d.attachments || []) {
        const mime = att.mimeType.toLowerCase();
        let cleanBase64: string | null = null;
        let storageUrl: string | null = null;
        let byteSize = 0;

        if (att.dataBase64) {
          const parsedB64 = sanitizeBase64Payload(att.dataBase64, mime);
          cleanBase64 = parsedB64.cleanBase64;
          byteSize = parsedB64.byteSize;
        } else if (att.storageUrl) {
          storageUrl = validateSafeHttpsUrl(att.storageUrl);
        } else {
          throw new HttpError(400, 'Each attachment must supply file data or a valid https:// document link.');
        }

        await tx.insert(claimAttachments).values({
          claimId: claim.id,
          companyId: tenant.companyId,
          fileName: sanitizeFileName(att.fileName),
          mimeType: mime,
          fileSizeBytes: byteSize,
          attachmentCategory: att.attachmentCategory,
          storageUrl,
          dataBase64: cleanBase64,
          uploadedBy: tenant.userId,
        });
      }

      await tx.insert(claimHistory).values({
        claimId: claim.id,
        companyId: tenant.companyId,
        action: 'REGISTERED',
        fromStatus: null,
        toStatus: 'REGISTERED',
        notes: `Registered ${d.claimType.replace(/_/g, ' ')} claim for ${partyName} (${totalClaimedQtyBase} base units, Rs. ${totalClaimedAmount.toFixed(2)})`,
        metadata: { claimType: d.claimType, invoiceSource: finalInvoiceSource, itemCount: preparedItems.length },
        actorId: tenant.userId,
        actorName: tenant.fullName,
      });

      await tx.insert(notifications).values({
        companyId: tenant.companyId,
        category: 'APPROVAL',
        severity: d.claimType === 'EXPIRY' || d.claimType === 'QUALITY_COMPLAINT' ? 'WARNING' : 'INFO',
        title: `New Claim Registered: ${claimNumber}`,
        message: `${partyName} filed ${d.claimType.replace(/_/g, ' ')} claim for Rs. ${totalClaimedAmount.toLocaleString('en-PK')}. Verification required.`,
        entityType: 'CLAIM',
        entityId: claim.id,
      });

      return { deduplicated: false, claim };
    });

    if (!result.deduplicated) {
      await writeAuditLog({
        tenant,
        entityType: 'CLAIM',
        entityId: result.claim.id,
        action: 'REGISTER_CLAIM',
        newValues: result.claim,
      });
    }

    res.status(result.deduplicated ? 200 : 201).json(result.claim);
  } catch (error) {
    sendRouteError(res, error, 'Failed to register claim.');
  }
});

router.post('/claims/:id/attachments', requirePermission('claims', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const parsed = attachmentInputSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const inserted = await withTenantTx(tenant, async (tx) => {
      const [claim] = await tx
        .select()
        .from(claims)
        .where(and(eq(claims.id, req.params.id), eq(claims.companyId, tenant.companyId)))
        .for('update');
      if (!claim) throw new HttpError(404, 'Claim not found.');
      assertBranchAccess(tenant, claim.branchId, 'claim attachment');
      if (!tenant.isSuperAdmin && tenant.roleCode === 'DISTRIBUTOR' && tenant.distributorId) {
        if (claim.distributorId !== tenant.distributorId) {
          throw new HttpError(403, 'Forbidden: Cannot attach files to another distributor claim.');
        }
      }
      if (claim.status === 'REJECTED') {
        throw new HttpError(409, 'Cannot add attachments to a rejected claim.');
      }

      const mime = d.mimeType.toLowerCase();
      let cleanBase64: string | null = null;
      let storageUrl: string | null = null;
      let byteSize = 0;

      if (d.dataBase64) {
        const resB64 = sanitizeBase64Payload(d.dataBase64, mime);
        cleanBase64 = resB64.cleanBase64;
        byteSize = resB64.byteSize;
      } else if (d.storageUrl) {
        storageUrl = validateSafeHttpsUrl(d.storageUrl);
      } else {
        throw new HttpError(400, 'Provide uploaded file bytes or an https:// document link.');
      }

      const [att] = await tx
        .insert(claimAttachments)
        .values({
          claimId: claim.id,
          companyId: tenant.companyId,
          fileName: sanitizeFileName(d.fileName),
          mimeType: mime,
          fileSizeBytes: byteSize,
          attachmentCategory: d.attachmentCategory,
          storageUrl,
          dataBase64: cleanBase64,
          uploadedBy: tenant.userId,
        })
        .returning();

      await tx.insert(claimHistory).values({
        claimId: claim.id,
        companyId: tenant.companyId,
        action: 'ATTACHMENT_ADDED',
        fromStatus: claim.status,
        toStatus: claim.status,
        notes: `Uploaded ${att.attachmentCategory.replace(/_/g, ' ')}: ${att.fileName}`,
        actorId: tenant.userId,
        actorName: tenant.fullName,
      });

      return {
        id: att.id,
        claimId: att.claimId,
        fileName: att.fileName,
        mimeType: att.mimeType,
        fileSizeBytes: att.fileSizeBytes,
        attachmentCategory: att.attachmentCategory,
        storageUrl: att.storageUrl,
        createdAt: att.createdAt,
      };
    });

    await writeAuditLog({
      tenant,
      entityType: 'CLAIM_ATTACHMENT',
      entityId: inserted.id,
      action: 'UPLOAD_ATTACHMENT',
      newValues: inserted,
    });

    res.status(201).json(inserted);
  } catch (error) {
    sendRouteError(res, error, 'Failed to upload claim attachment.');
  }
});

// ============================================================================
// 6. VERIFY, APPROVE & REJECT WORKFLOW (RBAC ENFORCED)
// ============================================================================

router.post('/claims/:id/verify', requirePermission('claims', 'edit'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      verificationNotes: z.string().min(2).max(1000),
      verifiedAmount: z.coerce.number().min(0).optional(),
      items: z
        .array(
          z.object({
            claimItemId: z.string().uuid(),
            verifiedQtyBase: z.coerce.number().min(0),
            disposition: z.enum(DISPOSITIONS).optional(),
            conditionNotes: z.string().max(500).optional(),
          })
        )
        .optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const updated = await withTenantTx(tenant, async (tx) => {
      const [claim] = await tx
        .select()
        .from(claims)
        .where(and(eq(claims.id, req.params.id), eq(claims.companyId, tenant.companyId)))
        .for('update');
      if (!claim) throw new HttpError(404, 'Claim not found.');
      assertBranchAccess(tenant, claim.branchId, 'claim verification');

      if (claim.status !== 'REGISTERED') {
        throw new HttpError(409, `Claim cannot be verified from status ${claim.status}.`);
      }

      const cItems = await tx.select().from(claimItems).where(eq(claimItems.claimId, claim.id));
      let verifiedAmt = 0;

      if (d.items && d.items.length > 0) {
        const overrideMap = new Map(d.items.map((x) => [x.claimItemId, x]));
        for (const it of cItems) {
          const ov = overrideMap.get(it.id);
          const vQty = ov ? ov.verifiedQtyBase : Number(it.claimedQtyBase);
          const baseUnitRate = Number(it.claimedAmount) / (Number(it.claimedQtyBase) || 1);
          const vLineAmt = round2(vQty * baseUnitRate);
          verifiedAmt = round2(verifiedAmt + vLineAmt);
          await tx
            .update(claimItems)
            .set({
              verifiedQtyBase: vQty.toFixed(3),
              ...(ov?.disposition ? { disposition: ov.disposition } : {}),
              ...(ov?.conditionNotes !== undefined ? { conditionNotes: ov.conditionNotes } : {}),
            })
            .where(eq(claimItems.id, it.id));
        }
      } else {
        for (const it of cItems) {
          await tx.update(claimItems).set({ verifiedQtyBase: it.claimedQtyBase }).where(eq(claimItems.id, it.id));
        }
        verifiedAmt = d.verifiedAmount !== undefined ? round2(d.verifiedAmount) : Number(claim.claimedAmount);
      }

      if (d.verifiedAmount !== undefined) verifiedAmt = round2(d.verifiedAmount);

      const [upd] = await tx
        .update(claims)
        .set({
          status: 'VERIFIED',
          verifiedAmount: verifiedAmt.toFixed(2),
          verificationNotes: d.verificationNotes.trim(),
          verifiedBy: tenant.userId,
          verifiedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(claims.id, claim.id))
        .returning();

      await tx.insert(claimHistory).values({
        claimId: claim.id,
        companyId: tenant.companyId,
        action: 'VERIFIED',
        fromStatus: 'REGISTERED',
        toStatus: 'VERIFIED',
        notes: `${d.verificationNotes.trim()} (Verified Rs. ${verifiedAmt.toFixed(2)})`,
        actorId: tenant.userId,
        actorName: tenant.fullName,
      });

      await tx.insert(notifications).values({
        companyId: tenant.companyId,
        userId: claim.createdBy ?? null,
        category: 'APPROVAL',
        severity: 'INFO',
        title: `Claim Verified: ${claim.claimNumber}`,
        message: `Claim ${claim.claimNumber} verified at Rs. ${verifiedAmt.toLocaleString('en-PK')} and queued for approval.`,
        entityType: 'CLAIM',
        entityId: claim.id,
      });

      return upd;
    });

    await writeAuditLog({
      tenant,
      entityType: 'CLAIM',
      entityId: updated.id,
      action: 'VERIFY_CLAIM',
      newValues: updated,
    });

    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Failed to verify claim.');
  }
});

router.post('/claims/:id/approve', requirePermission('claims', 'approve'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      approvedAmount: z.coerce.number().positive().optional(),
      approvalNotes: z.string().max(1000).optional(),
      items: z
        .array(
          z.object({
            claimItemId: z.string().uuid(),
            approvedQtyBase: z.coerce.number().min(0),
            approvedAmount: z.coerce.number().min(0),
            disposition: z.enum(DISPOSITIONS).optional(),
          })
        )
        .optional(),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const updated = await withTenantTx(tenant, async (tx) => {
      const [claim] = await tx
        .select()
        .from(claims)
        .where(and(eq(claims.id, req.params.id), eq(claims.companyId, tenant.companyId)))
        .for('update');
      if (!claim) throw new HttpError(404, 'Claim not found.');
      assertBranchAccess(tenant, claim.branchId, 'claim approval');

      if (claim.status !== 'REGISTERED' && claim.status !== 'VERIFIED') {
        throw new HttpError(409, `Claim cannot be approved from status ${claim.status}.`);
      }

      const cItems = await tx.select().from(claimItems).where(eq(claimItems.claimId, claim.id));
      let totalAppQty = 0;
      let totalAppAmt = 0;

      if (d.items && d.items.length > 0) {
        const map = new Map(d.items.map((x) => [x.claimItemId, x]));
        for (const it of cItems) {
          const ov = map.get(it.id);
          const aq = ov ? ov.approvedQtyBase : Number(it.verifiedQtyBase) > 0 ? Number(it.verifiedQtyBase) : Number(it.claimedQtyBase);
          const aa = ov ? round2(ov.approvedAmount) : round2((aq / (Number(it.claimedQtyBase) || 1)) * Number(it.claimedAmount));
          totalAppQty = Number((totalAppQty + aq).toFixed(3));
          totalAppAmt = round2(totalAppAmt + aa);
          await tx
            .update(claimItems)
            .set({
              approvedQtyBase: aq.toFixed(3),
              approvedAmount: aa.toFixed(2),
              ...(ov?.disposition ? { disposition: ov.disposition } : {}),
            })
            .where(eq(claimItems.id, it.id));
        }
      } else {
        const defaultAmt =
          d.approvedAmount !== undefined
            ? round2(d.approvedAmount)
            : Number(claim.verifiedAmount) > 0
            ? Number(claim.verifiedAmount)
            : Number(claim.claimedAmount);
        const ratio = Number(claim.claimedAmount) > 0 ? defaultAmt / Number(claim.claimedAmount) : 1;

        for (const it of cItems) {
          const baseQ = Number(it.verifiedQtyBase) > 0 ? Number(it.verifiedQtyBase) : Number(it.claimedQtyBase);
          const lineA = round2(Number(it.claimedAmount) * ratio);
          totalAppQty = Number((totalAppQty + baseQ).toFixed(3));
          await tx
            .update(claimItems)
            .set({
              approvedQtyBase: baseQ.toFixed(3),
              approvedAmount: lineA.toFixed(2),
            })
            .where(eq(claimItems.id, it.id));
        }
        totalAppAmt = defaultAmt;
      }

      if (d.approvedAmount !== undefined) totalAppAmt = round2(d.approvedAmount);
      if (totalAppAmt <= 0) {
        throw new HttpError(400, 'Approved claim amount must be greater than zero.');
      }

      const [upd] = await tx
        .update(claims)
        .set({
          status: 'APPROVED',
          approvedQtyBase: totalAppQty.toFixed(3),
          approvedAmount: totalAppAmt.toFixed(2),
          remainingAmount: totalAppAmt.toFixed(2),
          approvalNotes: d.approvalNotes?.trim() || 'Approved for settlement',
          approvedBy: tenant.userId,
          approvedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(claims.id, claim.id))
        .returning();

      await tx.insert(claimHistory).values({
        claimId: claim.id,
        companyId: tenant.companyId,
        action: 'APPROVED',
        fromStatus: claim.status,
        toStatus: 'APPROVED',
        notes: `${d.approvalNotes?.trim() || 'Claim approved'} — Approved Rs. ${totalAppAmt.toFixed(2)}`,
        actorId: tenant.userId,
        actorName: tenant.fullName,
      });

      await tx.insert(notifications).values({
        companyId: tenant.companyId,
        userId: claim.createdBy ?? null,
        category: 'APPROVAL',
        severity: 'INFO',
        title: `Claim Approved: ${claim.claimNumber}`,
        message: `Claim ${claim.claimNumber} approved for Rs. ${totalAppAmt.toLocaleString('en-PK')} and ready for settlement.`,
        entityType: 'CLAIM',
        entityId: claim.id,
      });

      return upd;
    });

    await writeAuditLog({
      tenant,
      entityType: 'CLAIM',
      entityId: updated.id,
      action: 'APPROVE_CLAIM',
      newValues: updated,
    });

    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Failed to approve claim.');
  }
});

router.post('/claims/:id/reject', requirePermission('claims', 'reject'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({ rejectedReason: z.string().min(3).max(1000) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const updated = await withTenantTx(tenant, async (tx) => {
      const [claim] = await tx
        .select()
        .from(claims)
        .where(and(eq(claims.id, req.params.id), eq(claims.companyId, tenant.companyId)))
        .for('update');
      if (!claim) throw new HttpError(404, 'Claim not found.');
      assertBranchAccess(tenant, claim.branchId, 'claim rejection');

      if (claim.status !== 'REGISTERED' && claim.status !== 'VERIFIED') {
        throw new HttpError(409, `Claim cannot be rejected from status ${claim.status}.`);
      }

      const [upd] = await tx
        .update(claims)
        .set({
          status: 'REJECTED',
          approvedAmount: '0.00',
          remainingAmount: '0.00',
          rejectedReason: d.rejectedReason.trim(),
          rejectedBy: tenant.userId,
          rejectedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(claims.id, claim.id))
        .returning();

      await tx.insert(claimHistory).values({
        claimId: claim.id,
        companyId: tenant.companyId,
        action: 'REJECTED',
        fromStatus: claim.status,
        toStatus: 'REJECTED',
        notes: d.rejectedReason.trim(),
        actorId: tenant.userId,
        actorName: tenant.fullName,
      });

      await tx.insert(notifications).values({
        companyId: tenant.companyId,
        userId: claim.createdBy ?? null,
        category: 'APPROVAL',
        severity: 'WARNING',
        title: `Claim Rejected: ${claim.claimNumber}`,
        message: `Claim ${claim.claimNumber} was rejected: ${d.rejectedReason.trim()}`,
        entityType: 'CLAIM',
        entityId: claim.id,
      });

      return upd;
    });

    await writeAuditLog({
      tenant,
      entityType: 'CLAIM',
      entityId: updated.id,
      action: 'REJECT_CLAIM',
      newValues: updated,
    });

    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Failed to reject claim.');
  }
});

// ============================================================================
// 7. PARTIAL & FULL SETTLEMENT (CREDIT NOTE | REPLACEMENT GOODS | CASH/BANK)
// ============================================================================

router.post('/claims/:id/settle', requirePermission('claims', 'approve'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      settlementType: z.enum(SETTLEMENT_MODES),
      settlementDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      settledAmount: z.coerce.number().positive(),
      expenseAccountId: z.string().uuid().optional().nullable(),
      paymentAccountId: z.string().uuid().optional().nullable(),
      replacementWarehouseId: z.string().uuid().optional().nullable(),
      replacementItems: z
        .array(
          z.object({
            claimItemId: z.string().uuid().optional().nullable(),
            productId: z.string().uuid(),
            unitId: z.string().uuid().optional(),
            qty: z.coerce.number().positive(),
          })
        )
        .optional()
        .default([]),
      receiveReturnedStock: z.boolean().default(false),
      returnWarehouseId: z.string().uuid().optional().nullable(),
      returnStockItems: z
        .array(
          z.object({
            claimItemId: z.string().uuid().optional().nullable(),
            productId: z.string().uuid(),
            batchNumber: z.string().min(1),
            expiryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
            qtyBaseUnits: z.coerce.number().positive(),
            disposition: z.enum(['RESTOCK_AVAILABLE', 'QUARANTINE_DAMAGED', 'EXPIRED_SCRAP']),
          })
        )
        .optional()
        .default([]),
      notes: z.string().max(1000).optional(),
      idempotencyKey: z.string().min(6).optional(),
    });

    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const result = await withTenantTx(tenant, async (tx) => {
      // Business Rule 5: Prevent duplicate settlements via idempotency key
      if (d.idempotencyKey) {
        const existingSettle = await tx
          .select()
          .from(claimSettlements)
          .where(and(eq(claimSettlements.companyId, tenant.companyId), eq(claimSettlements.idempotencyKey, d.idempotencyKey)));
        if (existingSettle.length > 0) {
          const [c] = await tx.select().from(claims).where(eq(claims.id, existingSettle[0].claimId));
          return { deduplicated: true, settlement: existingSettle[0], claim: c };
        }
      }

      // Lock claim row atomically
      const [claim] = await tx
        .select()
        .from(claims)
        .where(and(eq(claims.id, req.params.id), eq(claims.companyId, tenant.companyId)))
        .for('update');
      if (!claim) throw new HttpError(404, 'Claim not found.');
      assertBranchAccess(tenant, claim.branchId, 'claim settlement');

      if (claim.status !== 'APPROVED' && claim.status !== 'PARTIALLY_SETTLED') {
        throw new HttpError(409, `Claim cannot be settled from status ${claim.status}.`);
      }

      const prevSettledAmt = Number(claim.settledAmount || 0);
      const approvedAmt = Number(claim.approvedAmount || 0);
      const remainingAmt = round2(
        claim.remainingAmount !== null && claim.remainingAmount !== undefined
          ? Number(claim.remainingAmount)
          : approvedAmt - prevSettledAmt
      );

      if (remainingAmt <= 0.009) {
        throw new HttpError(409, 'Claim is already fully settled.');
      }

      const settleAmt = round2(d.settledAmount);
      if (settleAmt > remainingAmt + 0.01) {
        throw new HttpError(
          400,
          `Settlement amount Rs. ${settleAmt.toFixed(2)} exceeds remaining approved claim balance (Rs. ${remainingAmt.toFixed(2)}).`
        );
      }

      const settlementDate = d.settlementDate || new Date().toISOString().slice(0, 10);
      const settlementNumber = `CLMS-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`;

      // Resolve expense / allowance account
      let debitExpenseAcc: any;
      if (d.expenseAccountId) {
        debitExpenseAcc = await assertCompanyRecord<any>(tx, accounts, d.expenseAccountId, tenant.companyId, 'Claim expense account');
        if (!debitExpenseAcc.isPostable || (debitExpenseAcc.accountType !== 'EXPENSE' && debitExpenseAcc.accountType !== 'INCOME')) {
          throw new HttpError(400, 'Selected claim expense account must be a postable EXPENSE or INCOME contra account.');
        }
      } else if (claim.tradeSchemeId) {
        const [sch] = await tx.select().from(tradeSchemes).where(eq(tradeSchemes.id, claim.tradeSchemeId));
        debitExpenseAcc = await getSchemeExpenseAccount(tx, tenant.companyId, sch?.expenseAccountId);
      } else if (d.settlementType === 'REPLACEMENT_GOODS') {
        const [expAcc] = await tx
          .select()
          .from(accounts)
          .where(and(eq(accounts.companyId, tenant.companyId), eq(accounts.accountType, 'EXPENSE'), eq(accounts.isPostable, true)))
          .limit(1);
        debitExpenseAcc = expAcc || (await getControlAccount(tx, tenant.companyId, 'COGS'));
      } else {
        debitExpenseAcc = await getControlAccount(tx, tenant.companyId, 'SALES');
      }

      // Optional returned stock intake (expired / damaged / restockable return)
      let createdReturnId: string | null = null;
      if (d.receiveReturnedStock && d.returnStockItems.length > 0) {
        const retWhId = d.returnWarehouseId || claim.warehouseId;
        if (!retWhId) throw new HttpError(400, 'Return intake warehouse is required when receiving physical claim stock.');
        const retWh = await assertCompanyRecord<any>(tx, warehouses, retWhId, tenant.companyId, 'Return warehouse');
        assertBranchAccess(tenant, retWh.branchId, 'return warehouse');
        if (retWh.warehouseType === 'VAN') throw new HttpError(400, 'Return stock cannot be received directly into a mobile van.');

        let restockCostTotal = 0;
        for (const rItem of d.returnStockItems) {
          const prod = await assertCompanyRecord<any>(tx, products, rItem.productId, tenant.companyId, 'Product');
          const unitCost = Number(prod.purchasePrice || prod.tradePrice || 0);
          const bucket = rItem.disposition === 'RESTOCK_AVAILABLE' ? 'AVAILABLE' : 'DAMAGED';

          await recordStockIn(tx, {
            companyId: tenant.companyId,
            warehouseId: retWh.id,
            productId: prod.id,
            batchNumber: rItem.batchNumber,
            expiryDate: rItem.expiryDate ?? null,
            qtyBaseUnits: rItem.qtyBaseUnits,
            unitCostBase: unitCost,
            movementType: 'RETURN_IN',
            bucket,
            referenceType: 'CLAIM_RETURN_INTAKE',
            referenceId: settlementNumber,
            notes: `Claim ${claim.claimNumber} (${rItem.disposition})`,
            createdBy: tenant.userId,
          });

          if (bucket === 'AVAILABLE') {
            restockCostTotal = round2(restockCostTotal + rItem.qtyBaseUnits * unitCost);
          }
        }

        if (restockCostTotal > 0) {
          const invAcc = await getControlAccount(tx, tenant.companyId, 'INVENTORY');
          const cogsAcc = await getControlAccount(tx, tenant.companyId, 'COGS');
          await postJournalEntry(tx, {
            companyId: tenant.companyId,
            branchId: claim.branchId,
            voucherType: 'RETURN',
            entryDate: settlementDate,
            description: `Claim restocked inventory intake (${claim.claimNumber} / ${settlementNumber})`,
            referenceType: 'CLAIM_RESTOCK',
            referenceId: claim.id,
            createdBy: tenant.userId,
            lines: [
              { accountId: invAcc.id, debit: restockCostTotal, credit: 0, narration: `Inventory restock from ${claim.claimNumber}` },
              { accountId: cogsAcc.id, debit: 0, credit: restockCostTotal, narration: `COGS reversal for restocked claim ${claim.claimNumber}` },
            ],
          });
        }

        const [retRec] = await tx
          .insert(returns)
          .values({
            companyId: tenant.companyId,
            branchId: claim.branchId,
            warehouseId: retWh.id,
            returnNumber: `RET-CLM-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`,
            returnType: claim.claimType === 'EXPIRY' ? 'EXPIRED_CLAIM' : claim.claimType === 'DAMAGED_GOODS' ? 'DAMAGED_CLAIM' : 'SALES_RETURN',
            salesInvoiceId: claim.salesInvoiceId,
            customerId: claim.customerId,
            distributorId: claim.distributorId,
            disposition: d.returnStockItems[0].disposition,
            noteNumber: settlementNumber,
            reason: `Linked to Claim ${claim.claimNumber}: ${claim.reason}`,
            totalAmount: settleAmt.toFixed(2),
            status: 'APPROVED',
            approvedBy: tenant.userId,
            createdBy: tenant.userId,
          })
          .returning();
        createdReturnId = retRec.id;
      }

      let creditNoteNumber: string | null = null;
      let journalEntryId: string | null = null;
      let paymentAccountId: string | null = null;
      let replacementWarehouseId: string | null = null;
      let replacementQtyBase = 0;
      let replacementCogs = 0;
      let replacementItemsJson: any = null;

      if (d.settlementType === 'CREDIT_NOTE') {
        creditNoteNumber = `CN-CLM-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`;

        // Secondary invoice retailer credit stays strictly on Distributor->Retailer secondary ledger
        if (claim.invoiceSource === 'SECONDARY_INVOICE' && claim.customerId && claim.distributorId) {
          const [cust] = await tx
            .select()
            .from(customers)
            .where(and(eq(customers.id, claim.customerId), eq(customers.companyId, tenant.companyId)))
            .for('update');
          if (!cust) throw new HttpError(404, 'Customer not found.');
          const newSecBal = round2(Number(cust.secondaryBalance) - settleAmt);
          await tx
            .update(customers)
            .set({ secondaryBalance: newSecBal.toFixed(2), updatedAt: new Date() })
            .where(eq(customers.id, cust.id));

          await tx.insert(secondaryLedgerEntries).values({
            companyId: tenant.companyId,
            distributorId: claim.distributorId,
            customerId: cust.id,
            entryDate: settlementDate,
            entryType: 'RETURN_CREDIT',
            referenceType: 'CLAIM_CREDIT_NOTE',
            referenceId: claim.id,
            referenceNumber: creditNoteNumber,
            debit: '0.00',
            credit: settleAmt.toFixed(2),
            balanceAfter: newSecBal.toFixed(2),
            narration: `Secondary Claim Credit Note ${creditNoteNumber} (${claim.claimNumber})`,
            createdBy: tenant.userId,
          });
        } else {
          // Company-owned party AR adjustment & Double-Entry GL
          const arAcc = await getControlAccount(tx, tenant.companyId, 'AR');
          let partyType: 'DISTRIBUTOR' | 'CUSTOMER' = 'DISTRIBUTOR';
          let partyId: string | null = null;
          let partyLabel = 'Party';

          if (claim.distributorId) {
            const [dist] = await tx
              .select()
              .from(distributors)
              .where(and(eq(distributors.id, claim.distributorId), eq(distributors.companyId, tenant.companyId)))
              .for('update');
            if (!dist) throw new HttpError(404, 'Distributor not found.');
            partyType = 'DISTRIBUTOR';
            partyId = dist.id;
            partyLabel = dist.businessName;
            await tx
              .update(distributors)
              .set({ currentBalance: round2(Number(dist.currentBalance) - settleAmt).toFixed(2), updatedAt: new Date() })
              .where(eq(distributors.id, dist.id));
          } else if (claim.customerId) {
            const [cust] = await tx
              .select()
              .from(customers)
              .where(and(eq(customers.id, claim.customerId), eq(customers.companyId, tenant.companyId)))
              .for('update');
            if (!cust) throw new HttpError(404, 'Customer not found.');
            partyType = 'CUSTOMER';
            partyId = cust.id;
            partyLabel = cust.shopName;
            await tx
              .update(customers)
              .set({ currentBalance: round2(Number(cust.currentBalance) - settleAmt).toFixed(2), updatedAt: new Date() })
              .where(eq(customers.id, cust.id));
          }

          const je = await postJournalEntry(tx, {
            companyId: tenant.companyId,
            branchId: claim.branchId,
            voucherType: 'RETURN',
            entryDate: settlementDate,
            description: `Claim Credit Note ${creditNoteNumber} for ${claim.claimNumber} (${partyLabel})`,
            referenceType: 'CLAIM_CREDIT_NOTE',
            referenceId: claim.id,
            createdBy: tenant.userId,
            lines: [
              {
                accountId: debitExpenseAcc.id,
                debit: settleAmt,
                credit: 0,
                narration: `${claim.claimType.replace(/_/g, ' ')} settlement (${claim.claimNumber})`,
              },
              {
                accountId: arAcc.id,
                partyType,
                partyId,
                debit: 0,
                credit: settleAmt,
                narration: `AR Credit Note ${creditNoteNumber} (${partyLabel})`,
              },
            ],
          });
          journalEntryId = je.id;
        }
      } else if (d.settlementType === 'REPLACEMENT_GOODS') {
        const repWhId = d.replacementWarehouseId || claim.warehouseId;
        if (!repWhId) throw new HttpError(400, 'Replacement dispatch warehouse is required.');
        const repWh = await assertCompanyRecord<any>(tx, warehouses, repWhId, tenant.companyId, 'Replacement warehouse');
        assertBranchAccess(tenant, repWh.branchId, 'replacement warehouse');
        if (repWh.warehouseType === 'VAN') throw new HttpError(400, 'Replacement goods must be dispatched from a non-van warehouse.');
        replacementWarehouseId = repWh.id;

        if (!d.replacementItems || d.replacementItems.length === 0) {
          throw new HttpError(400, 'Select at least one replacement product & quantity to dispatch.');
        }

        const allocationsList: any[] = [];
        for (const rItem of d.replacementItems) {
          const prod = await assertCompanyRecord<any>(tx, products, rItem.productId, tenant.companyId, 'Product');
          const unitId = rItem.unitId || prod.baseUnitId;
          const baseQty = await convertToBaseUnits(tx, tenant.companyId, prod.id, unitId, rItem.qty);

          const fefo = await deductStockFEFO(tx, {
            companyId: tenant.companyId,
            warehouseId: repWh.id,
            productId: prod.id,
            requiredBaseQty: baseQty,
            movementType: 'SALE_OUT',
            referenceType: 'CLAIM_REPLACEMENT',
            referenceId: settlementNumber,
            notes: `Replacement dispatch for Claim ${claim.claimNumber}`,
            createdBy: tenant.userId,
          });

          replacementQtyBase = Number((replacementQtyBase + baseQty).toFixed(3));
          replacementCogs = round2(replacementCogs + fefo.totalCogs);
          allocationsList.push({
            productId: prod.id,
            sku: prod.sku,
            baseQty,
            totalCogs: fefo.totalCogs,
            allocations: fefo.allocations,
          });
        }
        replacementItemsJson = allocationsList;

        if (replacementCogs > 0) {
          const invAcc = await getControlAccount(tx, tenant.companyId, 'INVENTORY');
          const je = await postJournalEntry(tx, {
            companyId: tenant.companyId,
            branchId: claim.branchId,
            voucherType: 'JV',
            entryDate: settlementDate,
            description: `Claim Replacement Goods Dispatch ${settlementNumber} (${claim.claimNumber})`,
            referenceType: 'CLAIM_REPLACEMENT',
            referenceId: claim.id,
            createdBy: tenant.userId,
            lines: [
              {
                accountId: debitExpenseAcc.id,
                debit: replacementCogs,
                credit: 0,
                narration: `Replacement cost for ${claim.claimNumber}`,
              },
              {
                accountId: invAcc.id,
                debit: 0,
                credit: replacementCogs,
                narration: `Inventory issued (${settlementNumber})`,
              },
            ],
          });
          journalEntryId = je.id;
        }
      } else {
        // BANK_CASH_REFUND
        const payAcc = d.paymentAccountId
          ? await assertCompanyRecord<any>(tx, accounts, d.paymentAccountId, tenant.companyId, 'Payment account')
          : await getControlAccount(tx, tenant.companyId, 'BANK');
        if (!payAcc.isPostable || payAcc.accountType !== 'ASSET') {
          throw new HttpError(400, 'Payment account must be a postable Cash or Bank ASSET account.');
        }
        paymentAccountId = payAcc.id;

        const je = await postJournalEntry(tx, {
          companyId: tenant.companyId,
          branchId: claim.branchId,
          voucherType: 'PV',
          entryDate: settlementDate,
          description: `Claim Refund Payment ${settlementNumber} (${claim.claimNumber})`,
          referenceType: 'CLAIM_REFUND',
          referenceId: claim.id,
          createdBy: tenant.userId,
          lines: [
            {
              accountId: debitExpenseAcc.id,
              debit: settleAmt,
              credit: 0,
              narration: `${claim.claimType.replace(/_/g, ' ')} refund (${claim.claimNumber})`,
            },
            {
              accountId: payAcc.id,
              debit: 0,
              credit: settleAmt,
              narration: `Cash/Bank payout (${settlementNumber})`,
            },
          ],
        });
        journalEntryId = je.id;
      }

      const newSettledAmt = round2(prevSettledAmt + settleAmt);
      const newRemainingAmt = round2(Math.max(0, approvedAmt - newSettledAmt));
      const newSettledQty = Number((Number(claim.settledQtyBase || 0) + replacementQtyBase).toFixed(3));
      const nextStatus = newRemainingAmt <= 0.009 ? 'SETTLED' : 'PARTIALLY_SETTLED';

      const [settlement] = await tx
        .insert(claimSettlements)
        .values({
          claimId: claim.id,
          companyId: tenant.companyId,
          branchId: claim.branchId,
          settlementNumber,
          settlementType: d.settlementType,
          settlementDate,
          settledAmount: settleAmt.toFixed(2),
          replacementWarehouseId,
          replacementQtyBase: replacementQtyBase.toFixed(3),
          replacementCogs: replacementCogs.toFixed(2),
          creditNoteNumber,
          expenseAccountId: debitExpenseAcc.id,
          paymentAccountId,
          journalEntryId,
          returnId: createdReturnId,
          replacementItemsJson,
          notes: d.notes ?? null,
          idempotencyKey: d.idempotencyKey ?? null,
          settledBy: tenant.userId,
        })
        .returning();

      const [updClaim] = await tx
        .update(claims)
        .set({
          settledAmount: newSettledAmt.toFixed(2),
          settledQtyBase: newSettledQty.toFixed(3),
          remainingAmount: newRemainingAmt.toFixed(2),
          status: nextStatus,
          updatedAt: new Date(),
        })
        .where(eq(claims.id, claim.id))
        .returning();

      // Distribute settled amount across claim line items proportionally for reporting accuracy
      const cItems = await tx.select().from(claimItems).where(eq(claimItems.claimId, claim.id));
      const totalItemApproved = cItems.reduce((s: number, it: any) => s + Number(it.approvedAmount || 0), 0);
      if (totalItemApproved > 0) {
        for (const it of cItems) {
          const share = round2((Number(it.approvedAmount || 0) / totalItemApproved) * settleAmt);
          const nextItSettled = round2(Math.min(Number(it.approvedAmount || 0), Number(it.settledAmount || 0) + share));
          await tx
            .update(claimItems)
            .set({ settledAmount: nextItSettled.toFixed(2) })
            .where(eq(claimItems.id, it.id));
        }
      }

      const histAction = nextStatus === 'SETTLED' ? 'FULL_SETTLEMENT' : 'PARTIAL_SETTLEMENT';
      await tx.insert(claimHistory).values({
        claimId: claim.id,
        companyId: tenant.companyId,
        action: histAction,
        fromStatus: claim.status,
        toStatus: nextStatus,
        notes: `${d.settlementType.replace(/_/g, ' ')} (${settlementNumber}${creditNoteNumber ? ` / ${creditNoteNumber}` : ''}) settled Rs. ${settleAmt.toFixed(2)}. Remaining: Rs. ${newRemainingAmt.toFixed(2)}`,
        metadata: { settlementNumber, creditNoteNumber, replacementQtyBase, replacementCogs },
        actorId: tenant.userId,
        actorName: tenant.fullName,
      });

      await tx.insert(notifications).values({
        companyId: tenant.companyId,
        userId: claim.createdBy ?? null,
        category: 'PAYMENT',
        severity: 'INFO',
        title: `Claim ${nextStatus === 'SETTLED' ? 'Settled' : 'Partially Settled'}: ${claim.claimNumber}`,
        message: `${d.settlementType.replace(/_/g, ' ')} of Rs. ${settleAmt.toLocaleString('en-PK')} posted (${settlementNumber}). Remaining balance: Rs. ${newRemainingAmt.toLocaleString('en-PK')}.`,
        entityType: 'CLAIM_SETTLEMENT',
        entityId: settlement.id,
      });

      return { deduplicated: false, settlement, claim: updClaim };
    });

    if (!result.deduplicated) {
      await writeAuditLog({
        tenant,
        entityType: 'CLAIM_SETTLEMENT',
        entityId: result.settlement.id,
        action: result.claim.status === 'SETTLED' ? 'FULL_SETTLEMENT' : 'PARTIAL_SETTLEMENT',
        newValues: result.settlement,
      });
    }

    res.status(result.deduplicated ? 200 : 201).json(result);
  } catch (error) {
    sendRouteError(res, error, 'Failed to settle claim.');
  }
});

export default router;
