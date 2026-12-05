import { Router } from 'express';
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  accounts,
  branches,
  customers,
  distributors,
  productBrands,
  productCategories,
  products,
  salesInvoices,
  salesOrders,
  schemeApplications,
  territories,
  tradeSchemes,
} from '../../db/schema.ts';
import { AuthRequest, requirePermission, writeAuditLog } from '../../middleware/auth.ts';
import { round2 } from '../../lib/pk-validators.ts';
import { evaluateAndCalculateSchemes } from '../services/scheme.service.ts';
import { convertToBaseUnits } from '../services/inventory.service.ts';
import {
  assertBranchAccess,
  assertCompanyRecord,
  HttpError,
  isBranchScopedRole,
  sendRouteError,
  withTenantTx,
} from '../services/tenant-guard.ts';

const router = Router();

const slabSchema = z.object({
  minQty: z.coerce.number().positive(),
  maxQty: z.coerce.number().positive().optional().nullable(),
  discountPercent: z.coerce.number().min(0).max(100).optional(),
  discountFixed: z.coerce.number().min(0).optional(),
  freeQty: z.coerce.number().min(0).optional(),
});

// List Trade Schemes & Reference Catalog
router.get('/schemes', requirePermission('schemes', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const cid = tenant.companyId;
    const rows = await withTenantTx(tenant, async (tx) => {
      const all = await tx
        .select()
        .from(tradeSchemes)
        .where(eq(tradeSchemes.companyId, cid))
        .orderBy(desc(tradeSchemes.createdAt));

      if (isBranchScopedRole(tenant) && tenant.branchId) {
        return all.filter((s: any) => !s.branchId || s.branchId === tenant.branchId);
      }
      return all;
    });
    res.json(rows);
  } catch {
    res.status(500).json({ error: 'Failed to load trade schemes.' });
  }
});

// Create Trade Scheme (starts in PENDING_APPROVAL workflow)
router.post('/schemes', requirePermission('schemes', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      branchId: z.string().uuid().optional().nullable(),
      schemeCode: z.string().min(2),
      name: z.string().min(2),
      description: z.string().optional().nullable(),
      schemeType: z.enum(['BUY_X_GET_Y', 'QUANTITY_DISCOUNT', 'PERCENTAGE_DISCOUNT', 'FIXED_DISCOUNT']),
      campaignPeriod: z.enum(['DATE_RANGE', 'MONTHLY', 'SEASONAL']).default('DATE_RANGE'),
      seasonTag: z.string().optional().nullable(),
      startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      targetScope: z.enum(['ALL', 'PRODUCT', 'BRAND', 'CATEGORY']).default('ALL'),
      productId: z.string().uuid().optional().nullable(),
      brandId: z.string().uuid().optional().nullable(),
      categoryId: z.string().uuid().optional().nullable(),
      partyScope: z.enum(['ALL', 'DISTRIBUTOR', 'RETAILER', 'TERRITORY']).default('ALL'),
      distributorId: z.string().uuid().optional().nullable(),
      customerId: z.string().uuid().optional().nullable(),
      customerCategory: z.string().optional().nullable(),
      territoryId: z.string().uuid().optional().nullable(),
      minQtyBase: z.coerce.number().min(1).default(1),
      minOrderAmount: z.coerce.number().min(0).default(0),
      buyQty: z.coerce.number().min(0).default(0),
      freeQty: z.coerce.number().min(0).default(0),
      freeProductId: z.string().uuid().optional().nullable(),
      discountPercent: z.coerce.number().min(0).max(100).default(0),
      discountFixed: z.coerce.number().min(0).default(0),
      quantitySlabs: z.array(slabSchema).default([]),
      maxFreeQtyPerOrder: z.coerce.number().positive().optional().nullable(),
      maxSchemeQty: z.coerce.number().positive().optional().nullable(),
      budgetAmount: z.coerce.number().positive().optional().nullable(),
      stackable: z.boolean().default(false),
      exclusivityGroup: z.string().min(1).default('DEFAULT'),
      priority: z.coerce.number().int().min(1).max(999).default(10),
      expenseAccountId: z.string().uuid().optional().nullable(),
    });

    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    if (d.endDate < d.startDate) {
      return res.status(400).json({ error: 'End date must be on or after start date.' });
    }
    if (d.branchId) {
      assertBranchAccess(tenant, d.branchId, 'trade scheme branch');
    }

    if (d.schemeType === 'BUY_X_GET_Y' && (d.buyQty <= 0 || d.freeQty <= 0)) {
      return res.status(400).json({ error: 'Buy X Get Y scheme requires positive Buy Qty and Free Qty.' });
    }
    if (d.schemeType === 'QUANTITY_DISCOUNT' && d.quantitySlabs.length === 0) {
      return res.status(400).json({ error: 'Quantity Discount scheme requires at least one quantity slab.' });
    }
    if (d.schemeType === 'PERCENTAGE_DISCOUNT' && d.discountPercent <= 0) {
      return res.status(400).json({ error: 'Percentage Discount scheme requires discountPercent > 0.' });
    }
    if (d.schemeType === 'FIXED_DISCOUNT' && d.discountFixed <= 0) {
      return res.status(400).json({ error: 'Fixed Discount scheme requires discountFixed > 0.' });
    }

    if (d.targetScope === 'PRODUCT' && !d.productId) {
      return res.status(400).json({ error: 'Product-wise scheme requires a productId.' });
    }
    if (d.targetScope === 'BRAND' && !d.brandId) {
      return res.status(400).json({ error: 'Brand-wise scheme requires a brandId.' });
    }
    if (d.targetScope === 'CATEGORY' && !d.categoryId) {
      return res.status(400).json({ error: 'Category-wise scheme requires a categoryId.' });
    }
    if (d.partyScope === 'TERRITORY' && !d.territoryId) {
      return res.status(400).json({ error: 'Territory-based scheme requires a territoryId.' });
    }

    const created = await withTenantTx(tenant, async (tx) => {
      if (d.branchId) await assertCompanyRecord(tx, branches, d.branchId, tenant.companyId, 'Branch');
      if (d.productId) await assertCompanyRecord(tx, products, d.productId, tenant.companyId, 'Product');
      if (d.freeProductId) await assertCompanyRecord(tx, products, d.freeProductId, tenant.companyId, 'Free product');
      if (d.brandId) await assertCompanyRecord(tx, productBrands, d.brandId, tenant.companyId, 'Brand');
      if (d.categoryId) await assertCompanyRecord(tx, productCategories, d.categoryId, tenant.companyId, 'Category');
      if (d.distributorId) await assertCompanyRecord(tx, distributors, d.distributorId, tenant.companyId, 'Distributor');
      if (d.customerId) await assertCompanyRecord(tx, customers, d.customerId, tenant.companyId, 'Customer');
      if (d.territoryId) await assertCompanyRecord(tx, territories, d.territoryId, tenant.companyId, 'Territory');

      if (d.expenseAccountId) {
        const acc = await assertCompanyRecord<any>(tx, accounts, d.expenseAccountId, tenant.companyId, 'Expense Account');
        if (acc.accountType !== 'EXPENSE' || !acc.isPostable) {
          throw new HttpError(400, 'Scheme expense account must be a postable EXPENSE account.');
        }
      }

      const [row] = await tx
        .insert(tradeSchemes)
        .values({
          companyId: tenant.companyId,
          branchId: d.branchId ?? null,
          schemeCode: d.schemeCode.trim().toUpperCase(),
          name: d.name.trim(),
          description: d.description ?? null,
          schemeType: d.schemeType,
          campaignPeriod: d.campaignPeriod,
          seasonTag: d.seasonTag ?? null,
          startDate: d.startDate,
          endDate: d.endDate,
          targetScope: d.targetScope,
          productId: d.productId ?? null,
          brandId: d.brandId ?? null,
          categoryId: d.categoryId ?? null,
          partyScope: d.partyScope,
          distributorId: d.distributorId ?? null,
          customerId: d.customerId ?? null,
          customerCategory: d.customerCategory ?? null,
          territoryId: d.territoryId ?? null,
          minQtyBase: d.minQtyBase.toFixed(3),
          minOrderAmount: d.minOrderAmount.toFixed(2),
          buyQty: d.buyQty.toFixed(3),
          freeQty: d.freeQty.toFixed(3),
          freeProductId: d.freeProductId ?? null,
          discountPercent: d.discountPercent.toFixed(2),
          discountFixed: d.discountFixed.toFixed(2),
          quantitySlabs: d.quantitySlabs,
          maxFreeQtyPerOrder: d.maxFreeQtyPerOrder != null ? d.maxFreeQtyPerOrder.toFixed(3) : null,
          maxSchemeQty: d.maxSchemeQty != null ? d.maxSchemeQty.toFixed(3) : null,
          budgetAmount: d.budgetAmount != null ? d.budgetAmount.toFixed(2) : null,
          stackable: d.stackable,
          exclusivityGroup: d.exclusivityGroup.trim().toUpperCase(),
          priority: d.priority,
          expenseAccountId: d.expenseAccountId ?? null,
          status: 'PENDING_APPROVAL',
          createdBy: tenant.userId,
        })
        .returning();
      return row;
    });

    await writeAuditLog({
      tenant,
      entityType: 'TRADE_SCHEME',
      entityId: created.id,
      action: 'CREATE',
      newValues: created,
    });
    res.status(201).json(created);
  } catch (error) {
    sendRouteError(res, error, 'Failed to create trade scheme.');
  }
});

// Approve Trade Scheme
router.post('/schemes/:id/approve', requirePermission('schemes', 'approve'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const approved = await withTenantTx(tenant, async (tx) => {
      const existing = await assertCompanyRecord<any>(tx, tradeSchemes, req.params.id, tenant.companyId, 'Trade scheme');
      if (existing.branchId) assertBranchAccess(tenant, existing.branchId, 'trade scheme');

      const [updated] = await tx
        .update(tradeSchemes)
        .set({
          status: 'APPROVED',
          approvedBy: tenant.userId,
          approvedAt: new Date(),
          rejectionReason: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(tradeSchemes.id, req.params.id),
            eq(tradeSchemes.companyId, tenant.companyId),
            eq(tradeSchemes.status, 'PENDING_APPROVAL')
          )
        )
        .returning();

      if (!updated) {
        throw new HttpError(409, `Trade scheme cannot be approved from status: ${existing.status}`);
      }
      return updated;
    });

    await writeAuditLog({
      tenant,
      entityType: 'TRADE_SCHEME',
      entityId: approved.id,
      action: 'APPROVE',
      newValues: { status: approved.status, approvedBy: approved.approvedBy },
    });
    res.json(approved);
  } catch (error) {
    sendRouteError(res, error, 'Failed to approve trade scheme.');
  }
});

// Reject Trade Scheme
router.post('/schemes/:id/reject', requirePermission('schemes', 'reject'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const reason = typeof req.body?.reason === 'string' && req.body.reason.trim() ? req.body.reason.trim() : 'Rejected by management';
    const rejected = await withTenantTx(tenant, async (tx) => {
      const existing = await assertCompanyRecord<any>(tx, tradeSchemes, req.params.id, tenant.companyId, 'Trade scheme');
      if (existing.branchId) assertBranchAccess(tenant, existing.branchId, 'trade scheme');

      const [updated] = await tx
        .update(tradeSchemes)
        .set({
          status: 'REJECTED',
          approvedBy: tenant.userId,
          approvedAt: new Date(),
          rejectionReason: reason,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(tradeSchemes.id, req.params.id),
            eq(tradeSchemes.companyId, tenant.companyId),
            eq(tradeSchemes.status, 'PENDING_APPROVAL')
          )
        )
        .returning();

      if (!updated) {
        throw new HttpError(409, `Trade scheme cannot be rejected from status: ${existing.status}`);
      }
      return updated;
    });

    await writeAuditLog({
      tenant,
      entityType: 'TRADE_SCHEME',
      entityId: rejected.id,
      action: 'REJECT',
      newValues: { status: rejected.status, reason },
    });
    res.json(rejected);
  } catch (error) {
    sendRouteError(res, error, 'Failed to reject trade scheme.');
  }
});

// Pause / Reactivate Trade Scheme
router.patch('/schemes/:id/status', requirePermission('schemes', 'edit'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const parsed = z.object({ status: z.enum(['APPROVED', 'PAUSED']) }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const updated = await withTenantTx(tenant, async (tx) => {
      const existing = await assertCompanyRecord<any>(tx, tradeSchemes, req.params.id, tenant.companyId, 'Trade scheme');
      if (existing.branchId) assertBranchAccess(tenant, existing.branchId, 'trade scheme');
      if (existing.status !== 'APPROVED' && existing.status !== 'PAUSED') {
        throw new HttpError(409, `Only APPROVED or PAUSED schemes can be toggled (current: ${existing.status}).`);
      }

      const [row] = await tx
        .update(tradeSchemes)
        .set({ status: parsed.data.status, updatedAt: new Date() })
        .where(and(eq(tradeSchemes.id, existing.id), eq(tradeSchemes.companyId, tenant.companyId)))
        .returning();
      return row;
    });

    await writeAuditLog({
      tenant,
      entityType: 'TRADE_SCHEME',
      entityId: updated.id,
      action: 'TOGGLE_STATUS',
      newValues: { status: updated.status },
    });
    res.json(updated);
  } catch (error) {
    sendRouteError(res, error, 'Failed to update trade scheme status.');
  }
});

// Dry-run Preview Schemes on a draft Sales Order
router.post('/schemes/preview', requirePermission('sales', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      branchId: z.string().uuid(),
      distributorId: z.string().uuid().optional().nullable(),
      customerId: z.string().uuid().optional().nullable(),
      orderDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      requestedSchemeIds: z.array(z.string().uuid()).optional(),
      applyAutoSchemes: z.boolean().optional().default(true),
      items: z
        .array(
          z.object({
            productId: z.string().uuid(),
            unitId: z.string().uuid().optional(),
            qty: z.coerce.number().positive(),
            unitPrice: z.coerce.number().positive(),
            discountAmount: z.coerce.number().min(0).default(0),
            gstRate: z.coerce.number().min(0).max(100).default(18),
          })
        )
        .min(1),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const preview = await withTenantTx(tenant, async (tx) => {
      const preparedLines = [];
      let subtotal = 0;
      for (let i = 0; i < d.items.length; i++) {
        const item = d.items[i];
        const prod = await assertCompanyRecord<any>(tx, products, item.productId, tenant.companyId, 'Product');
        const unitId = item.unitId || prod.baseUnitId;
        const baseQty = await convertToBaseUnits(tx, tenant.companyId, item.productId, unitId, item.qty);
        const lineGross = round2(item.qty * item.unitPrice);
        subtotal = round2(subtotal + lineGross);
        preparedLines.push({
          lineIndex: i,
          productId: item.productId,
          baseQty,
          lineGrossBeforeDiscount: lineGross,
          manualDiscount: item.discountAmount,
          gstRate: item.gstRate,
        });
      }

      const evalResult = await evaluateAndCalculateSchemes(tx, {
        companyId: tenant.companyId,
        branchId: d.branchId,
        orderDate: d.orderDate,
        distributorId: d.distributorId,
        customerId: d.customerId,
        lines: preparedLines,
        requestedSchemeIds: d.requestedSchemeIds,
        applyAutoSchemes: d.applyAutoSchemes,
        reserve: false,
      });

      let manualDiscountTotal = 0;
      let taxTotal = 0;
      for (let i = 0; i < preparedLines.length; i++) {
        const l = preparedLines[i];
        const s = evalResult.lineResults[i];
        const totalLineDisc = round2((l.manualDiscount || 0) + s.schemeDiscountAmount);
        const netBeforeTax = round2(Math.max(0, l.lineGrossBeforeDiscount - totalLineDisc));
        manualDiscountTotal = round2(manualDiscountTotal + (l.manualDiscount || 0));
        taxTotal = round2(taxTotal + round2((netBeforeTax * l.gstRate) / 100));
      }

      const discountTotal = round2(manualDiscountTotal + evalResult.totalSchemeDiscount);
      const netTotal = round2(subtotal - discountTotal + taxTotal);

      return {
        subtotal,
        manualDiscountTotal,
        schemeDiscountTotal: evalResult.totalSchemeDiscount,
        discountTotal,
        taxTotal,
        netTotal,
        totalFreeQty: evalResult.totalFreeQty,
        estimatedFreeGoodsCost: evalResult.totalEstimatedFreeGoodsCost,
        summary: evalResult.summary,
        lineResults: evalResult.lineResults,
      };
    });

    res.json(preview);
  } catch (error) {
    sendRouteError(res, error, 'Failed to preview trade schemes.');
  }
});

// Scheme Utilization Reports & Performance Analytics
router.get('/schemes/analytics', requirePermission('schemes', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const cid = tenant.companyId;
    const branchScoped = isBranchScopedRole(tenant);

    const analytics = await withTenantTx(tenant, async (tx) => {
      const [schemes, apps, orders, invoices] = await Promise.all([
        tx.select().from(tradeSchemes).where(eq(tradeSchemes.companyId, cid)).orderBy(desc(tradeSchemes.createdAt)),
        tx.select().from(schemeApplications).where(eq(schemeApplications.companyId, cid)).orderBy(desc(schemeApplications.createdAt)),
        tx.select().from(salesOrders).where(eq(salesOrders.companyId, cid)),
        tx.select().from(salesInvoices).where(eq(salesInvoices.companyId, cid)),
      ]);

      const scopedSchemes = branchScoped && tenant.branchId
        ? schemes.filter((s: any) => !s.branchId || s.branchId === tenant.branchId)
        : schemes;
      const scopedApps = branchScoped && tenant.branchId
        ? apps.filter((a: any) => a.branchId === tenant.branchId)
        : apps;

      const orderMap = new Map<string, any>(orders.map((o: any) => [o.id, o]));
      const invoiceMap = new Map<string, any>(invoices.map((i: any) => [i.id, i]));

      const activeApps = scopedApps.filter((a: any) => a.status !== 'CANCELLED');
      const postedApps = scopedApps.filter((a: any) => a.status === 'POSTED');

      const totalDiscountGiven = round2(activeApps.reduce((s: number, a: any) => s + Number(a.discountAmount), 0));
      const totalFreeQty = Number(activeApps.reduce((s: number, a: any) => s + Number(a.freeBaseQty), 0).toFixed(3));
      const totalFreeGoodsCost = round2(activeApps.reduce((s: number, a: any) => s + Number(a.freeGoodsCost), 0));
      const totalSchemeExpense = round2(activeApps.reduce((s: number, a: any) => s + Number(a.totalExpenseValue), 0));
      const postedSchemeExpense = round2(postedApps.reduce((s: number, a: any) => s + Number(a.totalExpenseValue), 0));

      const schemedOrderIds = new Set<string>(activeApps.map((a: any) => String(a.salesOrderId)));
      const totalSchemedSalesRevenue = round2(
        Array.from(schemedOrderIds).reduce((s: number, oid: string) => s + Number(orderMap.get(oid)?.netTotal || 0), 0)
      );

      const perSchemeBreakdown = scopedSchemes.map((s: any) => {
        const sApps = activeApps.filter((a: any) => a.schemeId === s.id);
        const sOrderIds = new Set<string>(sApps.map((a: any) => String(a.salesOrderId)));
        const generatedRevenue = round2(
          Array.from(sOrderIds).reduce((acc: number, oid: string) => acc + Number(orderMap.get(oid)?.netTotal || 0), 0)
        );
        const discountAmt = round2(sApps.reduce((acc: number, a: any) => acc + Number(a.discountAmount), 0));
        const freeQty = Number(sApps.reduce((acc: number, a: any) => acc + Number(a.freeBaseQty), 0).toFixed(3));
        const freeCost = round2(sApps.reduce((acc: number, a: any) => acc + Number(a.freeGoodsCost), 0));
        const expenseTotal = round2(sApps.reduce((acc: number, a: any) => acc + Number(a.totalExpenseValue), 0));
        const budget = s.budgetAmount != null ? Number(s.budgetAmount) : null;
        const utilizedBudget = Number(s.utilizedBudget || 0);
        const budgetUtilPct = budget && budget > 0 ? round2((utilizedBudget / budget) * 100) : null;
        const maxQty = s.maxSchemeQty != null ? Number(s.maxSchemeQty) : null;
        const usedQty = Number(s.usedSchemeQty || 0);
        const qtyUtilPct = maxQty && maxQty > 0 ? round2((usedQty / maxQty) * 100) : null;
        const roiMultiple = expenseTotal > 0 ? round2(generatedRevenue / expenseTotal) : null;

        return {
          schemeId: s.id,
          schemeCode: s.schemeCode,
          name: s.name,
          schemeType: s.schemeType,
          campaignPeriod: s.campaignPeriod,
          seasonTag: s.seasonTag,
          status: s.status,
          startDate: s.startDate,
          endDate: s.endDate,
          ordersCount: sOrderIds.size,
          applicationsCount: sApps.length,
          discountAmount: discountAmt,
          freeBaseQty: freeQty,
          freeGoodsCost: freeCost,
          totalExpenseValue: expenseTotal,
          generatedRevenue,
          roiMultiple,
          budgetAmount: budget,
          utilizedBudget,
          budgetRemaining: budget != null ? round2(Math.max(0, budget - utilizedBudget)) : null,
          budgetUtilizationPct: budgetUtilPct,
          maxSchemeQty: maxQty,
          usedSchemeQty: usedQty,
          qtyUtilizationPct: qtyUtilPct,
        };
      });

      return {
        kpis: {
          totalSchemes: scopedSchemes.length,
          activeApprovedSchemes: scopedSchemes.filter((s: any) => s.status === 'APPROVED').length,
          pendingApprovalSchemes: scopedSchemes.filter((s: any) => s.status === 'PENDING_APPROVAL').length,
          totalDiscountGiven,
          totalFreeQty,
          totalFreeGoodsCost,
          totalSchemeExpense,
          postedSchemeExpense,
          totalSchemedOrders: schemedOrderIds.size,
          totalSchemedSalesRevenue,
          overallRoiMultiple: totalSchemeExpense > 0 ? round2(totalSchemedSalesRevenue / totalSchemeExpense) : 0,
        },
        breakdown: perSchemeBreakdown,
        applications: scopedApps.slice(0, 100).map((a: any) => ({
          ...a,
          orderNumber: orderMap.get(a.salesOrderId)?.orderNumber || null,
          invoiceNumber: a.salesInvoiceId ? invoiceMap.get(a.salesInvoiceId)?.invoiceNumber || null : null,
        })),
      };
    });

    res.json(analytics);
  } catch {
    res.status(500).json({ error: 'Failed to load trade scheme analytics.' });
  }
});

// Lookup metadata helper for Scheme setup UI (brands, categories, territories)
router.get('/schemes/meta', requirePermission('schemes', 'view'), async (req: AuthRequest, res) => {
  try {
    const cid = req.tenant!.companyId;
    const meta = await withTenantTx(req.tenant!, async (tx) => {
      const [brands, categories, territoryRows, expenseAccounts] = await Promise.all([
        tx.select().from(productBrands).where(eq(productBrands.companyId, cid)),
        tx.select().from(productCategories).where(eq(productCategories.companyId, cid)),
        tx.select().from(territories).where(eq(territories.companyId, cid)),
        tx.select().from(accounts).where(and(eq(accounts.companyId, cid), eq(accounts.accountType, 'EXPENSE'))),
      ]);
      return { brands, categories, territories: territoryRows, expenseAccounts };
    });
    res.json(meta);
  } catch {
    res.status(500).json({ error: 'Failed to load trade scheme metadata.' });
  }
});

export default router;
