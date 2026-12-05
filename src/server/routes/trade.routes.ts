import { Router } from 'express';
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  accounts,
  branches,
  customers,
  deliveryChallanItems,
  deliveryChallans,
  distributors,
  goodsReceiptItems,
  goodsReceipts,
  payments,
  products,
  purchaseItems,
  purchases,
  receipts,
  returnItems,
  returns,
  salesInvoiceItems,
  salesInvoices,
  salesOrderItems,
  salesOrders,
  salesmen,
  schemeApplications,
  stockBatches,
  suppliers,
  taxRecords,
  tradeSchemes,
  warehouses,
} from '../../db/schema.ts';
import { AuthRequest, requirePermission, writeAuditLog } from '../../middleware/auth.ts';
import { PK_CNIC_REGEX, PK_MOBILE_REGEX, PK_NTN_REGEX, round2 } from '../../lib/pk-validators.ts';
import { convertToBaseUnits, deductStockFEFO, recordStockIn } from '../services/inventory.service.ts';
import { getControlAccount, postJournalEntry } from '../services/accounting.service.ts';
import { enforceCreditControlBeforeSale } from '../services/credit-control.service.ts';
import { releaseOrderReservations } from '../services/warehouse-logistics.service.ts';
import {
  evaluateAndCalculateSchemes,
  getSchemeExpenseAccount,
  releaseSchemeReservationsOnReject,
} from '../services/scheme.service.ts';
import {
  assertBranchAccess,
  assertCompanyRecord,
  assertCustomerAccess,
  assertDistributorAccess,
  assertSalesmanCustomerAccess,
  assertSalesmanDistributorAccess,
  filterCustomersForSalesman,
  HttpError,
  isBranchScopedRole,
  resolveAuthenticatedSalesman,
  resolveEffectiveBranchId,
  sanitizeInvoiceForTenant,
  sendRouteError,
  withTenantTx,
} from '../services/tenant-guard.ts';

const router = Router();

// ============================================================================
// SUPPLIERS & PROCUREMENT (PR -> PO -> GRN -> PAYMENT)
// ============================================================================

router.get('/suppliers', requirePermission('purchases', 'view'), async (req: AuthRequest, res) => {
  try {
    const rows = await withTenantTx(req.tenant!, (tx) =>
      tx.select().from(suppliers).where(eq(suppliers.companyId, req.tenant!.companyId))
    );
    res.json(rows);
  } catch {
    res.status(500).json({ error: 'Failed to load suppliers.' });
  }
});

router.get('/suppliers/:id/ledger', requirePermission('purchases', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const data = await withTenantTx(tenant, async (tx) => {
      const sup = await assertCompanyRecord<any>(tx, suppliers, req.params.id, tenant.companyId, 'Supplier');
      const [poRows, pmtRows, retRows] = await Promise.all([
        tx.select().from(purchases).where(and(eq(purchases.companyId, tenant.companyId), eq(purchases.supplierId, sup.id))).orderBy(desc(purchases.createdAt)),
        tx.select().from(payments).where(and(eq(payments.companyId, tenant.companyId), eq(payments.supplierId, sup.id))).orderBy(desc(payments.createdAt)),
        tx.select().from(returns).where(and(eq(returns.companyId, tenant.companyId), eq(returns.supplierId, sup.id))).orderBy(desc(returns.createdAt)),
      ]);
      return { supplier: sup, purchases: poRows, payments: pmtRows, returns: retRows };
    });
    res.json(data);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load supplier ledger.');
  }
});

router.post('/suppliers', requirePermission('purchases', 'create'), async (req: AuthRequest, res) => {
  try {
    const schema = z.object({
      name: z.string().min(2),
      code: z.string().min(2),
      contactPerson: z.string().optional(),
      phone: z.string().regex(PK_MOBILE_REGEX, 'Invalid Pakistan mobile (+923XXXXXXXXX or 03XXXXXXXXX)'),
      ntn: z.string().regex(PK_NTN_REGEX, 'Invalid NTN (1234567-8)').optional().or(z.literal('')),
      strn: z.string().optional(),
      city: z.string().min(2),
      address: z.string().optional(),
      creditDays: z.coerce.number().int().min(0).default(30),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const created = await withTenantTx(req.tenant!, async (tx) => {
      const [row] = await tx
        .insert(suppliers)
        .values({ companyId: req.tenant!.companyId, ...parsed.data })
        .returning();
      return row;
    });
    res.status(201).json(created);
  } catch (error) {
    sendRouteError(res, error, 'Failed to create supplier.');
  }
});

router.get('/purchases', requirePermission('purchases', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const cid = tenant.companyId;
    const data = await withTenantTx(tenant, async (tx) => {
      const poConds: any[] = [eq(purchases.companyId, cid)];
      const grnConds: any[] = [eq(goodsReceipts.companyId, cid)];
      if (isBranchScopedRole(tenant) && tenant.branchId) {
        poConds.push(eq(purchases.branchId, tenant.branchId));
        grnConds.push(eq(goodsReceipts.branchId, tenant.branchId));
      }
      const [poRows, grnRows] = await Promise.all([
        tx.select().from(purchases).where(and(...poConds)).orderBy(desc(purchases.createdAt)),
        tx.select().from(goodsReceipts).where(and(...grnConds)).orderBy(desc(goodsReceipts.createdAt)),
      ]);
      return { purchases: poRows, goodsReceipts: grnRows };
    });
    res.json(data);
  } catch {
    res.status(500).json({ error: 'Failed to load purchases.' });
  }
});

router.post('/purchases', requirePermission('purchases', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      branchId: z.string().uuid(),
      warehouseId: z.string().uuid(),
      supplierId: z.string().uuid(),
      orderDate: z.string(),
      expectedDate: z.string().optional(),
      notes: z.string().optional(),
      items: z
        .array(
          z.object({
            productId: z.string().uuid(),
            unitId: z.string().uuid(),
            qty: z.coerce.number().positive(),
            unitPrice: z.coerce.number().positive(),
            gstRate: z.coerce.number().min(0).max(100).default(18),
          })
        )
        .min(1),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const d = parsed.data;
    assertBranchAccess(tenant, d.branchId, 'purchase order');

    const po = await withTenantTx(tenant, async (tx) => {
      await assertCompanyRecord(tx, branches, d.branchId, tenant.companyId, 'Branch');
      await assertCompanyRecord(tx, warehouses, d.warehouseId, tenant.companyId, 'Warehouse');
      await assertCompanyRecord(tx, suppliers, d.supplierId, tenant.companyId, 'Supplier');

      let subtotal = 0;
      let taxTotal = 0;
      const preparedItems: any[] = [];

      for (const item of d.items) {
        const baseQty = await convertToBaseUnits(tx, tenant.companyId, item.productId, item.unitId, item.qty);
        const lineSub = round2(item.qty * item.unitPrice);
        const lineTax = round2((lineSub * item.gstRate) / 100);
        subtotal = round2(subtotal + lineSub);
        taxTotal = round2(taxTotal + lineTax);
        preparedItems.push({
          ...item,
          baseQty,
          taxAmount: lineTax,
          lineTotal: round2(lineSub + lineTax),
        });
      }

      const netTotal = round2(subtotal + taxTotal);
      const poNumber = `PO-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`;

      const [createdPo] = await tx
        .insert(purchases)
        .values({
          companyId: tenant.companyId,
          branchId: d.branchId,
          warehouseId: d.warehouseId,
          supplierId: d.supplierId,
          poNumber,
          orderDate: d.orderDate,
          expectedDate: d.expectedDate ?? null,
          status: 'REQUISITION',
          subtotal: subtotal.toFixed(2),
          taxTotal: taxTotal.toFixed(2),
          netTotal: netTotal.toFixed(2),
          notes: d.notes ?? null,
          createdBy: tenant.userId,
        })
        .returning();

      for (const pi of preparedItems) {
        await tx.insert(purchaseItems).values({
          purchaseId: createdPo.id,
          productId: pi.productId,
          unitId: pi.unitId,
          orderedQty: pi.qty.toFixed(3),
          baseQty: pi.baseQty.toFixed(3),
          unitPrice: pi.unitPrice.toFixed(4),
          taxAmount: pi.taxAmount.toFixed(2),
          lineTotal: pi.lineTotal.toFixed(2),
        });
      }

      return createdPo;
    });

    await writeAuditLog({
      tenant,
      entityType: 'PURCHASE_ORDER',
      entityId: po.id,
      action: 'CREATE_REQUISITION',
      newValues: po,
    });
    res.status(201).json(po);
  } catch (error) {
    sendRouteError(res, error, 'Failed to create purchase requisition.');
  }
});

router.post('/purchases/:id/approve', requirePermission('purchases', 'approve'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const po = await withTenantTx(tenant, async (tx) => {
      const existing = await assertCompanyRecord<any>(tx, purchases, req.params.id, tenant.companyId, 'Purchase order');
      assertBranchAccess(tenant, existing.branchId, 'purchase order');

      // Atomic status claim to prevent reverting RECEIVED / CANCELLED orders
      const [updated] = await tx
        .update(purchases)
        .set({ status: 'PO_ISSUED', approvedBy: tenant.userId, updatedAt: new Date() })
        .where(
          and(
            eq(purchases.id, req.params.id),
            eq(purchases.companyId, tenant.companyId),
            eq(purchases.status, 'REQUISITION')
          )
        )
        .returning();

      if (!updated) {
        throw new HttpError(409, `Purchase order cannot be approved from status: ${existing.status}`);
      }
      return updated;
    });

    await writeAuditLog({
      tenant,
      entityType: 'PURCHASE_ORDER',
      entityId: po.id,
      action: 'APPROVE_PO',
    });
    res.json(po);
  } catch (error) {
    sendRouteError(res, error, 'Failed to approve purchase order.');
  }
});

router.post('/purchases/:id/reject', requirePermission('purchases', 'reject'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const po = await withTenantTx(tenant, async (tx) => {
      const existing = await assertCompanyRecord<any>(tx, purchases, req.params.id, tenant.companyId, 'Purchase order');
      assertBranchAccess(tenant, existing.branchId, 'purchase order');

      const [updated] = await tx
        .update(purchases)
        .set({ status: 'REJECTED', approvedBy: tenant.userId, updatedAt: new Date() })
        .where(
          and(
            eq(purchases.id, req.params.id),
            eq(purchases.companyId, tenant.companyId),
            eq(purchases.status, 'REQUISITION')
          )
        )
        .returning();

      if (!updated) {
        throw new HttpError(409, `Purchase order cannot be rejected from status: ${existing.status}`);
      }
      return updated;
    });

    await writeAuditLog({
      tenant,
      entityType: 'PURCHASE_ORDER',
      entityId: po.id,
      action: 'REJECT_PO',
    });
    res.json(po);
  } catch (error) {
    sendRouteError(res, error, 'Failed to reject purchase order.');
  }
});

// Atomic Goods Receiving Note (GRN): Updates Batch Inventory + Stock Ledger + Supplier Balance + GL
router.post('/purchases/:id/receive', requirePermission('purchases', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      supplierInvoiceNo: z.string().min(2),
      receivedDate: z.string(),
      batchNumber: z.string().min(2),
      expiryDate: z.string().optional().nullable(),
      itemBatches: z
        .array(
          z.object({
            productId: z.string().uuid(),
            batchNumber: z.string().min(2),
            expiryDate: z.string().optional().nullable(),
          })
        )
        .optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const grn = await withTenantTx(tenant, async (tx) => {
      // Lock PO row to prevent concurrent duplicate GRN posting
      const [po] = await tx
        .select()
        .from(purchases)
        .where(and(eq(purchases.id, req.params.id), eq(purchases.companyId, tenant.companyId)))
        .for('update');

      if (!po) throw new HttpError(404, 'Purchase order not found.');
      assertBranchAccess(tenant, po.branchId, 'purchase order');

      if (po.status === 'RECEIVED') throw new HttpError(409, 'Purchase order already received.');
      if (po.status !== 'PO_ISSUED' && po.status !== 'APPROVED') {
        throw new HttpError(400, `Purchase order must be approved before receiving goods (current: ${po.status}).`);
      }

      const items = await tx.select().from(purchaseItems).where(eq(purchaseItems.purchaseId, po.id));
      const [sup] = await tx
        .select()
        .from(suppliers)
        .where(and(eq(suppliers.id, po.supplierId), eq(suppliers.companyId, tenant.companyId)))
        .for('update');

      const invAccount = await getControlAccount(tx, tenant.companyId, 'INVENTORY');
      const taxAccount = await getControlAccount(tx, tenant.companyId, 'TAX_PAYABLE');
      const apAccount = await getControlAccount(tx, tenant.companyId, 'AP');

      const subtotalAmt = Number(po.subtotal);
      const taxAmt = Number(po.taxTotal);
      const netAmt = Number(po.netTotal);

      const jeLines: any[] = [
        {
          accountId: invAccount.id,
          debit: subtotalAmt,
          credit: 0,
          narration: `Inventory received (excl. GST) on ${po.poNumber}`,
        },
      ];
      if (taxAmt > 0) {
        jeLines.push({
          accountId: taxAccount.id,
          debit: taxAmt,
          credit: 0,
          narration: `Input GST Credit on ${po.poNumber}`,
        });
      }
      jeLines.push({
        accountId: apAccount.id,
        partyType: 'SUPPLIER',
        partyId: po.supplierId,
        debit: 0,
        credit: netAmt,
        narration: `Payable to ${sup?.name || 'Supplier'}`,
      });

      const je = await postJournalEntry(tx, {
        companyId: tenant.companyId,
        branchId: po.branchId,
        voucherType: 'PURCHASE',
        entryDate: d.receivedDate,
        description: `GRN for ${po.poNumber} (${sup?.name || 'Supplier'})`,
        referenceType: 'GOODS_RECEIPT',
        referenceId: po.id,
        createdBy: tenant.userId,
        lines: jeLines,
      });

      const grnNumber = `GRN-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`;
      const [createdGrn] = await tx
        .insert(goodsReceipts)
        .values({
          companyId: tenant.companyId,
          branchId: po.branchId,
          purchaseId: po.id,
          warehouseId: po.warehouseId,
          grnNumber,
          receivedDate: d.receivedDate,
          supplierInvoiceNo: d.supplierInvoiceNo,
          totalAmount: po.netTotal,
          journalEntryId: je.id,
          createdBy: tenant.userId,
        })
        .returning();

      const itemBatchMap = new Map((d.itemBatches || []).map((ib) => [ib.productId, ib]));

      for (const item of items) {
        const baseQty = Number(item.baseQty);
        const preTaxLine = round2(Number(item.lineTotal) - Number(item.taxAmount));
        const unitCostBase = preTaxLine / (baseQty || 1);
        const override = itemBatchMap.get(item.productId);
        const batchNumber = override?.batchNumber || d.batchNumber;
        const expiryDate = override?.expiryDate !== undefined ? override.expiryDate : d.expiryDate ?? null;

        await tx.insert(goodsReceiptItems).values({
          goodsReceiptId: createdGrn.id,
          productId: item.productId,
          batchNumber,
          expiryDate,
          receivedBaseQty: baseQty.toFixed(3),
          unitCostBase: unitCostBase.toFixed(4),
        });

        await tx
          .update(purchaseItems)
          .set({ receivedBaseQty: baseQty.toFixed(3) })
          .where(eq(purchaseItems.id, item.id));

        await recordStockIn(tx, {
          companyId: tenant.companyId,
          warehouseId: po.warehouseId,
          productId: item.productId,
          batchNumber,
          expiryDate,
          qtyBaseUnits: baseQty,
          unitCostBase,
          movementType: 'PURCHASE_IN',
          referenceType: 'GRN',
          referenceId: createdGrn.id,
          notes: `Received against ${po.poNumber}`,
          createdBy: tenant.userId,
        });
      }

      await tx.update(purchases).set({ status: 'RECEIVED', updatedAt: new Date() }).where(eq(purchases.id, po.id));

      if (sup) {
        const newBal = round2(Number(sup.currentBalance) + netAmt);
        await tx
          .update(suppliers)
          .set({ currentBalance: newBal.toFixed(2), updatedAt: new Date() })
          .where(eq(suppliers.id, sup.id));
      }

      await tx.insert(taxRecords).values({
        companyId: tenant.companyId,
        invoiceType: 'PURCHASE',
        invoiceId: createdGrn.id,
        invoiceNumber: d.supplierInvoiceNo,
        partyName: sup?.name || 'Supplier',
        ntn: sup?.ntn ?? null,
        strn: sup?.strn ?? null,
        taxableAmount: po.subtotal,
        gstRate: '18.00',
        gstAmount: po.taxTotal,
        periodMonth: d.receivedDate.slice(0, 7),
      });

      return createdGrn;
    });

    await writeAuditLog({
      tenant,
      entityType: 'GOODS_RECEIPT',
      entityId: grn.id,
      action: 'POST_GRN',
      newValues: grn,
    });
    res.status(201).json(grn);
  } catch (error) {
    sendRouteError(res, error, 'Failed to receive goods.');
  }
});

// Supplier Payment
router.post('/supplier-payments', requirePermission('accounting', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      supplierId: z.string().uuid(),
      purchaseId: z.string().uuid().optional().nullable(),
      accountId: z.string().uuid(),
      amount: z.coerce.number().positive(),
      paymentMethod: z.enum(['CASH', 'BANK_TRANSFER', 'CHEQUE', 'ONLINE']).default('BANK_TRANSFER'),
      paymentDate: z.string(),
      referenceNo: z.string().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const payment = await withTenantTx(tenant, async (tx) => {
      const [sup] = await tx
        .select()
        .from(suppliers)
        .where(and(eq(suppliers.id, d.supplierId), eq(suppliers.companyId, tenant.companyId)))
        .for('update');
      if (!sup) throw new HttpError(404, 'Supplier not found in active company.');

      await assertCompanyRecord(tx, accounts, d.accountId, tenant.companyId, 'Payment account');

      let effectiveBranchId = tenant.branchId;
      if (d.purchaseId) {
        const po = await assertCompanyRecord<any>(tx, purchases, d.purchaseId, tenant.companyId, 'Purchase order');
        if (po.supplierId !== sup.id) {
          throw new HttpError(400, 'Purchase order does not belong to selected supplier.');
        }
        assertBranchAccess(tenant, po.branchId, 'purchase payment');
        const newPaid = round2(Number(po.paidAmount) + d.amount);
        if (newPaid > Number(po.netTotal)) {
          throw new HttpError(400, 'Payment amount exceeds remaining Purchase Order balance.');
        }
        await tx
          .update(purchases)
          .set({ paidAmount: newPaid.toFixed(2), updatedAt: new Date() })
          .where(eq(purchases.id, po.id));
        effectiveBranchId = po.branchId;
      }

      const branchId = await resolveEffectiveBranchId(tx, tenant, effectiveBranchId);
      const apAccount = await getControlAccount(tx, tenant.companyId, 'AP');
      const je = await postJournalEntry(tx, {
        companyId: tenant.companyId,
        branchId,
        voucherType: 'PV',
        entryDate: d.paymentDate,
        description: `Supplier payment to ${sup.name}`,
        referenceType: 'SUPPLIER_PAYMENT',
        referenceId: sup.id,
        createdBy: tenant.userId,
        lines: [
          {
            accountId: apAccount.id,
            partyType: 'SUPPLIER',
            partyId: sup.id,
            debit: d.amount,
            credit: 0,
            narration: `AP settled for ${sup.name}`,
          },
          {
            accountId: d.accountId,
            debit: 0,
            credit: d.amount,
            narration: `${d.paymentMethod} Ref: ${d.referenceNo || 'N/A'}`,
          },
        ],
      });

      const [pmt] = await tx
        .insert(payments)
        .values({
          companyId: tenant.companyId,
          branchId,
          paymentNumber: `PV-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`,
          supplierId: sup.id,
          accountId: d.accountId,
          paymentMethod: d.paymentMethod,
          amount: d.amount.toFixed(2),
          paymentDate: d.paymentDate,
          referenceNo: d.referenceNo ?? null,
          journalEntryId: je.id,
          createdBy: tenant.userId,
        })
        .returning();

      const newBal = round2(Number(sup.currentBalance) - d.amount);
      await tx
        .update(suppliers)
        .set({ currentBalance: newBal.toFixed(2), updatedAt: new Date() })
        .where(eq(suppliers.id, sup.id));

      return pmt;
    });

    res.status(201).json(payment);
  } catch (error) {
    sendRouteError(res, error, 'Failed to record supplier payment.');
  }
});

// ============================================================================
// DISTRIBUTORS & CUSTOMERS (WITH LIVE LEDGERS)
// ============================================================================

router.get('/distributors', requirePermission('distributors', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    if (!tenant.isSuperAdmin && tenant.roleCode === 'CUSTOMER') {
      return res.status(403).json({ error: 'Forbidden: Customer role cannot access distributor directory.' });
    }
    const rows = await withTenantTx(tenant, async (tx) => {
      const allRows = await tx.select().from(distributors).where(eq(distributors.companyId, tenant.companyId));
      if (!tenant.isSuperAdmin && tenant.roleCode === 'DISTRIBUTOR') {
        if (!tenant.distributorId) {
          throw new HttpError(403, 'Forbidden: No distributor account linked to your user.');
        }
        return allRows.filter((d: any) => d.id === tenant.distributorId);
      }
      if (!tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN') {
        const sm = await resolveAuthenticatedSalesman(tx, tenant);
        if (sm.distributorId) {
          return allRows.filter((d: any) => d.id === sm.distributorId);
        }
        return allRows.filter((d: any) => d.branchId === sm.branchId);
      }
      if (isBranchScopedRole(tenant) && tenant.branchId) {
        return allRows.filter((d: any) => d.branchId === tenant.branchId);
      }
      return allRows;
    });
    res.json(rows);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load distributors.', 500);
  }
});

router.get('/distributors/:id/ledger', requirePermission('distributors', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    if (!tenant.isSuperAdmin && tenant.roleCode === 'CUSTOMER') {
      return res.status(403).json({ error: 'Forbidden: Customer role cannot access distributor ledgers.' });
    }
    const data = await withTenantTx(tenant, async (tx) => {
      const dist = await assertCompanyRecord<any>(tx, distributors, req.params.id, tenant.companyId, 'Distributor');
      assertBranchAccess(tenant, dist.branchId, 'distributor ledger');
      assertDistributorAccess(tenant, dist.id);
      if (!tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN') {
        const sm = await resolveAuthenticatedSalesman(tx, tenant);
        assertSalesmanDistributorAccess(sm, dist.id, 'distributor ledger');
      }

      const [invRows, recRows, retRows] = await Promise.all([
        tx.select().from(salesInvoices).where(and(eq(salesInvoices.companyId, tenant.companyId), eq(salesInvoices.distributorId, dist.id))).orderBy(desc(salesInvoices.createdAt)),
        tx.select().from(receipts).where(and(eq(receipts.companyId, tenant.companyId), eq(receipts.distributorId, dist.id))).orderBy(desc(receipts.createdAt)),
        tx.select().from(returns).where(and(eq(returns.companyId, tenant.companyId), eq(returns.distributorId, dist.id))).orderBy(desc(returns.createdAt)),
      ]);
      return { distributor: dist, invoices: invRows, receipts: recRows, returns: retRows };
    });
    res.json(data);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load distributor ledger.');
  }
});

router.post('/distributors', requirePermission('distributors', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      branchId: z.string().uuid(),
      code: z.string().min(2),
      businessName: z.string().min(2),
      ownerName: z.string().min(2),
      distributorType: z.enum(['NATIONAL', 'REGIONAL', 'SUB_DISTRIBUTOR']).default('REGIONAL'),
      cnic: z.string().regex(PK_CNIC_REGEX, 'Invalid CNIC format (XXXXX-XXXXXXX-X)'),
      ntn: z.string().regex(PK_NTN_REGEX, 'Invalid NTN format (XXXXXXX-X)').optional().or(z.literal('')),
      strn: z.string().optional(),
      phone: z.string().regex(PK_MOBILE_REGEX, 'Invalid Pakistan mobile (+923XXXXXXXXX)'),
      city: z.string().min(2),
      address: z.string().optional(),
      creditLimit: z.coerce.number().min(0).default(500000),
      openingBalance: z.coerce.number().min(0).default(0),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });

    const d = parsed.data;
    assertBranchAccess(tenant, d.branchId, 'distributor');

    const created = await withTenantTx(tenant, async (tx) => {
      await assertCompanyRecord(tx, branches, d.branchId, tenant.companyId, 'Branch');
      const [row] = await tx
        .insert(distributors)
        .values({
          companyId: tenant.companyId,
          branchId: d.branchId,
          code: d.code,
          businessName: d.businessName,
          ownerName: d.ownerName,
          distributorType: d.distributorType,
          cnic: d.cnic,
          ntn: d.ntn || null,
          strn: d.strn || null,
          phone: d.phone,
          city: d.city,
          address: d.address || null,
          creditLimit: d.creditLimit.toFixed(2),
          openingBalance: d.openingBalance.toFixed(2),
          currentBalance: d.openingBalance.toFixed(2),
        })
        .returning();
      return row;
    });

    res.status(201).json(created);
  } catch (error) {
    sendRouteError(res, error, 'Failed to register distributor.');
  }
});

router.get('/customers', requirePermission('customers', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const rows = await withTenantTx(tenant, async (tx) => {
      const allRows = await tx.select().from(customers).where(eq(customers.companyId, tenant.companyId));
      if (!tenant.isSuperAdmin && tenant.roleCode === 'CUSTOMER') {
        if (!tenant.customerId) {
          throw new HttpError(403, 'Forbidden: No customer account linked to your user.');
        }
        return allRows.filter((c: any) => c.id === tenant.customerId);
      }
      if (!tenant.isSuperAdmin && tenant.roleCode === 'DISTRIBUTOR') {
        if (!tenant.distributorId) {
          throw new HttpError(403, 'Forbidden: No distributor account linked to your user.');
        }
        return allRows.filter((c: any) => c.distributorId === tenant.distributorId);
      }
      if (!tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN') {
        const sm = await resolveAuthenticatedSalesman(tx, tenant);
        return await filterCustomersForSalesman(tx, tenant.companyId, sm, allRows);
      }
      if (isBranchScopedRole(tenant) && tenant.branchId) {
        return allRows.filter((c: any) => c.branchId === tenant.branchId);
      }
      return allRows;
    });
    res.json(rows);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load customers.', 500);
  }
});

router.get('/customers/:id/ledger', requirePermission('customers', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const data = await withTenantTx(tenant, async (tx) => {
      const cust = await assertCompanyRecord<any>(tx, customers, req.params.id, tenant.companyId, 'Customer');
      assertBranchAccess(tenant, cust.branchId, 'customer ledger');
      assertCustomerAccess(tenant, cust.id, 'customer ledger');
      if (!tenant.isSuperAdmin && tenant.roleCode === 'DISTRIBUTOR') {
        if (!tenant.distributorId || cust.distributorId !== tenant.distributorId) {
          throw new HttpError(403, 'Forbidden: You can only view ledgers for customers assigned to your distributor.');
        }
      }
      if (!tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN') {
        const sm = await resolveAuthenticatedSalesman(tx, tenant);
        await assertSalesmanCustomerAccess(tx, tenant, sm, cust, 'customer ledger');
      }

      const [invRows, recRows, retRows] = await Promise.all([
        tx.select().from(salesInvoices).where(and(eq(salesInvoices.companyId, tenant.companyId), eq(salesInvoices.customerId, cust.id))).orderBy(desc(salesInvoices.createdAt)),
        tx.select().from(receipts).where(and(eq(receipts.companyId, tenant.companyId), eq(receipts.customerId, cust.id))).orderBy(desc(receipts.createdAt)),
        tx.select().from(returns).where(and(eq(returns.companyId, tenant.companyId), eq(returns.customerId, cust.id))).orderBy(desc(returns.createdAt)),
      ]);
      return { customer: cust, invoices: invRows, receipts: recRows, returns: retRows };
    });
    res.json(data);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load customer ledger.');
  }
});

router.post('/customers', requirePermission('customers', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    if (!tenant.isSuperAdmin && tenant.roleCode === 'CUSTOMER') {
      return res.status(403).json({ error: 'Forbidden: Customer role cannot register new customers.' });
    }
    const schema = z.object({
      branchId: z.string().uuid(),
      distributorId: z.string().uuid().optional().nullable(),
      code: z.string().min(2),
      shopName: z.string().min(2),
      ownerName: z.string().min(2),
      phone: z.string().regex(PK_MOBILE_REGEX, 'Invalid Pakistan mobile (+923XXXXXXXXX)'),
      customerCategory: z.enum(['RETAILER', 'WHOLESALER', 'PHARMACY', 'SUPERMARKET', 'KEY_ACCOUNT']).default('RETAILER'),
      cnic: z.string().regex(PK_CNIC_REGEX, 'Invalid CNIC').optional().or(z.literal('')),
      city: z.string().min(2),
      district: z.string().optional(),
      address: z.string().optional(),
      creditLimit: z.coerce.number().min(0).default(100000),
      openingBalance: z.coerce.number().min(0).default(0),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;
    assertBranchAccess(tenant, d.branchId, 'customer');

    const created = await withTenantTx(tenant, async (tx) => {
      await assertCompanyRecord(tx, branches, d.branchId, tenant.companyId, 'Branch');
      let effectiveDistributorId = d.distributorId ?? null;

      if (!tenant.isSuperAdmin && tenant.roleCode === 'DISTRIBUTOR') {
        if (!tenant.distributorId) {
          throw new HttpError(403, 'Forbidden: No distributor account linked to your user.');
        }
        if (d.distributorId && d.distributorId !== tenant.distributorId) {
          throw new HttpError(403, 'Forbidden: Distributor cannot register customers under another distributor.');
        }
        effectiveDistributorId = tenant.distributorId;
      }

      if (!tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN') {
        const sm = await resolveAuthenticatedSalesman(tx, tenant);
        if (sm.branchId && d.branchId !== sm.branchId) {
          throw new HttpError(403, 'Forbidden: Salesman cannot register customers outside their assigned branch.');
        }
        if (sm.distributorId) {
          if (d.distributorId && d.distributorId !== sm.distributorId) {
            throw new HttpError(403, 'Forbidden: Salesman cannot register customers under another distributor.');
          }
          effectiveDistributorId = sm.distributorId;
        }
      }

      if (effectiveDistributorId) {
        await assertCompanyRecord(tx, distributors, effectiveDistributorId, tenant.companyId, 'Distributor');
      }
      const [row] = await tx
        .insert(customers)
        .values({
          companyId: tenant.companyId,
          branchId: d.branchId,
          distributorId: effectiveDistributorId,
          code: d.code,
          shopName: d.shopName,
          ownerName: d.ownerName,
          phone: d.phone,
          customerCategory: d.customerCategory,
          cnic: d.cnic || null,
          city: d.city,
          district: d.district || null,
          address: d.address || null,
          creditLimit: d.creditLimit.toFixed(2),
          openingBalance: d.openingBalance.toFixed(2),
          currentBalance: d.openingBalance.toFixed(2),
        })
        .returning();
      return row;
    });

    res.status(201).json(created);
  } catch (error) {
    sendRouteError(res, error, 'Failed to register customer.');
  }
});

// ============================================================================
// SALES ORDERS -> APPROVAL -> ATOMIC INVOICE -> DELIVERY CHALLAN -> RECEIPTS
// ============================================================================

router.get('/sales', requirePermission('sales', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const cid = tenant.companyId;
    const branchScoped = isBranchScopedRole(tenant);
    const distScoped = !tenant.isSuperAdmin && tenant.roleCode === 'DISTRIBUTOR';
    const custScoped = !tenant.isSuperAdmin && tenant.roleCode === 'CUSTOMER';
    const smScoped = !tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN';

    if (distScoped && !tenant.distributorId) {
      return res.status(403).json({ error: 'Forbidden: No distributor account linked to your user.' });
    }
    if (custScoped && !tenant.customerId) {
      return res.status(403).json({ error: 'Forbidden: No customer account linked to your user.' });
    }

    const data = await withTenantTx(tenant, async (tx) => {
      const sm = smScoped ? await resolveAuthenticatedSalesman(tx, tenant) : null;
      const soConds: any[] = [eq(salesOrders.companyId, cid)];
      const invConds: any[] = [eq(salesInvoices.companyId, cid)];
      const recConds: any[] = [eq(receipts.companyId, cid)];

      if (branchScoped && tenant.branchId) {
        soConds.push(eq(salesOrders.branchId, tenant.branchId));
        invConds.push(eq(salesInvoices.branchId, tenant.branchId));
        recConds.push(eq(receipts.branchId, tenant.branchId));
      }
      if (distScoped && tenant.distributorId) {
        soConds.push(eq(salesOrders.distributorId, tenant.distributorId));
        invConds.push(eq(salesInvoices.distributorId, tenant.distributorId));
        recConds.push(eq(receipts.distributorId, tenant.distributorId));
      }
      if (custScoped && tenant.customerId) {
        soConds.push(eq(salesOrders.customerId, tenant.customerId));
        invConds.push(eq(salesInvoices.customerId, tenant.customerId));
        recConds.push(eq(receipts.customerId, tenant.customerId));
      }

      const [rawOrders, rawInvoices, challans, rawRecs] = await Promise.all([
        tx.select().from(salesOrders).where(and(...soConds)).orderBy(desc(salesOrders.createdAt)),
        tx.select().from(salesInvoices).where(and(...invConds)).orderBy(desc(salesInvoices.createdAt)),
        tx.select().from(deliveryChallans).where(eq(deliveryChallans.companyId, cid)),
        tx.select().from(receipts).where(and(...recConds)).orderBy(desc(receipts.createdAt)),
      ]);

      let orders = rawOrders;
      let invoices = rawInvoices;
      let recs = rawRecs;

      if (sm) {
        const companyCusts = await tx.select().from(customers).where(eq(customers.companyId, cid));
        const permittedCusts = await filterCustomersForSalesman(tx, cid, sm, companyCusts);
        const allowedCustIds = new Set(permittedCusts.map((c: any) => c.id));

        const allowRow = (r: any) => {
          if (r.distributorId && sm.distributorId && r.distributorId !== sm.distributorId) return false;
          if (r.customerId) return allowedCustIds.has(r.customerId);
          return r.salesmanId === sm.id;
        };

        orders = rawOrders.filter(allowRow);
        invoices = rawInvoices.filter(allowRow);
        recs = rawRecs.filter(allowRow);
      }

      const invIds = new Set(invoices.map((i: any) => i.id));
      const orderIds = new Set(orders.map((o: any) => o.id));
      const scopedChallans = challans.filter(
        (c: any) =>
          (c.salesInvoiceId && invIds.has(c.salesInvoiceId)) ||
          (c.salesOrderId && orderIds.has(c.salesOrderId))
      );
      return {
        orders,
        invoices: invoices.map((inv: any) => sanitizeInvoiceForTenant(tenant, inv)),
        challans: scopedChallans,
        receipts: recs,
      };
    });

    res.json(data);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load sales records.', 500);
  }
});

router.get('/sales-orders/:id', requirePermission('sales', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const detail = await withTenantTx(tenant, async (tx) => {
      const so = await assertCompanyRecord<any>(tx, salesOrders, req.params.id, tenant.companyId, 'Sales order');
      assertBranchAccess(tenant, so.branchId, 'sales order');
      assertDistributorAccess(tenant, so.distributorId);
      assertCustomerAccess(tenant, so.customerId, 'sales order');

      if (!tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN') {
        const sm = await resolveAuthenticatedSalesman(tx, tenant);
        if (so.distributorId) {
          assertSalesmanDistributorAccess(sm, so.distributorId, 'sales order');
        }
        if (so.customerId) {
          const cust = await assertCompanyRecord<any>(tx, customers, so.customerId, tenant.companyId, 'Customer');
          await assertSalesmanCustomerAccess(tx, tenant, sm, cust, 'sales order customer');
        } else if (so.salesmanId !== sm.id) {
          throw new HttpError(403, 'Forbidden: Salesman can only view their own sales orders.');
        }
      }

      const [items, [invoice]] = await Promise.all([
        tx.select().from(salesOrderItems).where(eq(salesOrderItems.salesOrderId, so.id)),
        tx.select().from(salesInvoices).where(eq(salesInvoices.salesOrderId, so.id)),
      ]);
      const challan = invoice
        ? (await tx.select().from(deliveryChallans).where(eq(deliveryChallans.salesInvoiceId, invoice.id)))[0] ?? null
        : null;
      return {
        order: so,
        items,
        invoice: invoice ? sanitizeInvoiceForTenant(tenant, invoice) : null,
        challan,
      };
    });
    res.json(detail);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load sales order details.');
  }
});

router.post('/sales-orders', requirePermission('sales', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      branchId: z.string().uuid(),
      warehouseId: z.string().uuid(),
      distributorId: z.string().uuid().optional().nullable(),
      customerId: z.string().uuid().optional().nullable(),
      salesmanId: z.string().uuid().optional().nullable(),
      saleType: z.enum(['CASH', 'CREDIT']).default('CREDIT'),
      orderDate: z.string(),
      notes: z.string().optional(),
      requestedSchemeIds: z.array(z.string().uuid()).optional(),
      applyAutoSchemes: z.boolean().optional().default(true),
      items: z
        .array(
          z.object({
            productId: z.string().uuid(),
            unitId: z.string().uuid(),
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

    if (!d.distributorId && !d.customerId) {
      return res.status(400).json({ error: 'Either a Distributor or a Customer/Retailer must be selected.' });
    }
    assertBranchAccess(tenant, d.branchId, 'sales order');
    assertDistributorAccess(tenant, d.distributorId);
    if (!tenant.isSuperAdmin && tenant.roleCode === 'CUSTOMER') {
      if (d.distributorId) {
        return res.status(403).json({ error: 'Forbidden: Customer role cannot create distributor orders.' });
      }
      assertCustomerAccess(tenant, d.customerId, 'sales order');
    }

    const order = await withTenantTx(tenant, async (tx) => {
      await assertCompanyRecord(tx, branches, d.branchId, tenant.companyId, 'Branch');
      await assertCompanyRecord(tx, warehouses, d.warehouseId, tenant.companyId, 'Warehouse');
      if (d.distributorId) {
        await assertCompanyRecord(tx, distributors, d.distributorId, tenant.companyId, 'Distributor');
      }
      const targetCust = d.customerId
        ? await assertCompanyRecord<any>(tx, customers, d.customerId, tenant.companyId, 'Customer')
        : null;
      let effectiveSalesmanId = d.salesmanId ?? null;
      if (!tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN') {
        const sm = await resolveAuthenticatedSalesman(tx, tenant);
        if (d.salesmanId && d.salesmanId !== sm.id) {
          throw new HttpError(403, 'Forbidden: Salesman cannot create orders under another salesman ID.');
        }
        if (d.distributorId) {
          assertSalesmanDistributorAccess(sm, d.distributorId, 'sales order');
        }
        if (targetCust) {
          await assertSalesmanCustomerAccess(tx, tenant, sm, targetCust, 'sales order customer');
        }
        effectiveSalesmanId = sm.id;
      } else if (d.salesmanId) {
        await assertCompanyRecord(tx, salesmen, d.salesmanId, tenant.companyId, 'Salesman');
      }

      let subtotal = 0;
      const preSchemeItems: any[] = [];

      for (let i = 0; i < d.items.length; i++) {
        const item = d.items[i];
        const prod = await assertCompanyRecord<any>(tx, products, item.productId, tenant.companyId, 'Product');
        if (prod.status !== 'ACTIVE') {
          throw new HttpError(400, `Product ${prod.sku} is inactive and cannot be ordered.`);
        }
        const baseQty = await convertToBaseUnits(tx, tenant.companyId, item.productId, item.unitId, item.qty);
        const lineGross = round2(item.qty * item.unitPrice);
        if (item.discountAmount > lineGross) {
          throw new HttpError(400, `Discount exceeds line gross amount for ${prod.sku}.`);
        }
        const lineNetBeforeScheme = round2(lineGross - item.discountAmount);
        const effectiveBasePrice = lineNetBeforeScheme / (baseQty || 1);
        if (Number(prod.minSellingPrice) > 0 && effectiveBasePrice + 0.01 < Number(prod.minSellingPrice)) {
          throw new HttpError(400, 
            `Price violation for ${prod.sku}: Effective unit price Rs. ${effectiveBasePrice.toFixed(2)} is below minimum selling price Rs. ${Number(prod.minSellingPrice).toFixed(2)}.`
          );
        }

        subtotal = round2(subtotal + lineGross);
        preSchemeItems.push({
          ...item,
          lineIndex: i,
          baseQty,
          lineGross,
        });
      }

      const schemeEval = await evaluateAndCalculateSchemes(tx, {
        companyId: tenant.companyId,
        branchId: d.branchId,
        orderDate: d.orderDate,
        distributorId: d.distributorId ?? null,
        customerId: d.customerId ?? null,
        lines: preSchemeItems.map((p) => ({
          lineIndex: p.lineIndex,
          productId: p.productId,
          baseQty: p.baseQty,
          lineGrossBeforeDiscount: p.lineGross,
          manualDiscount: p.discountAmount,
          gstRate: p.gstRate,
        })),
        requestedSchemeIds: d.requestedSchemeIds,
        applyAutoSchemes: d.applyAutoSchemes,
        reserve: true,
      });

      let discountTotal = 0;
      let taxTotal = 0;
      const prepared: any[] = [];

      for (let i = 0; i < preSchemeItems.length; i++) {
        const item = preSchemeItems[i];
        const schLine = schemeEval.lineResults[i];
        const totalLineDiscount = round2(item.discountAmount + schLine.schemeDiscountAmount);
        const lineNetBeforeTax = round2(Math.max(0, item.lineGross - totalLineDiscount));
        const lineTax = round2((lineNetBeforeTax * item.gstRate) / 100);
        discountTotal = round2(discountTotal + totalLineDiscount);
        taxTotal = round2(taxTotal + lineTax);
        prepared.push({
          ...item,
          freeBaseQty: schLine.freeBaseQty,
          totalLineDiscount,
          appliedSchemeId: schLine.appliedSchemeId,
          appliedSchemeCode: schLine.appliedSchemeCode,
          taxAmount: lineTax,
          lineTotal: round2(lineNetBeforeTax + lineTax),
        });
      }

      const netTotal = round2(subtotal - discountTotal + taxTotal);
      const orderNumber = `SO-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`;

      const [so] = await tx
        .insert(salesOrders)
        .values({
          companyId: tenant.companyId,
          branchId: d.branchId,
          warehouseId: d.warehouseId,
          orderNumber,
          orderSource: 'ERP',
          distributorId: d.distributorId ?? null,
          customerId: d.customerId ?? null,
          salesmanId: effectiveSalesmanId,
          saleType: d.saleType,
          orderDate: d.orderDate,
          status: 'PENDING_APPROVAL',
          subtotal: subtotal.toFixed(2),
          discountTotal: discountTotal.toFixed(2),
          taxTotal: taxTotal.toFixed(2),
          netTotal: netTotal.toFixed(2),
          schemeAppliedSummary: schemeEval.summary.length > 0 ? schemeEval.summary : null,
          notes: d.notes ?? null,
          createdBy: tenant.userId,
        })
        .returning();

      const insertedItemsByIdx = new Map<number, string>();
      for (let i = 0; i < prepared.length; i++) {
        const item = prepared[i];
        const [createdItem] = await tx
          .insert(salesOrderItems)
          .values({
            salesOrderId: so.id,
            productId: item.productId,
            unitId: item.unitId,
            qty: item.qty.toFixed(3),
            baseQty: item.baseQty.toFixed(3),
            freeBaseQty: item.freeBaseQty.toFixed(3),
            unitPrice: item.unitPrice.toFixed(4),
            discountAmount: item.totalLineDiscount.toFixed(2),
            taxAmount: item.taxAmount.toFixed(2),
            lineTotal: item.lineTotal.toFixed(2),
            appliedSchemeId: item.appliedSchemeId,
            appliedSchemeCode: item.appliedSchemeCode,
          })
          .returning();
        insertedItemsByIdx.set(i, createdItem.id);
      }

      for (const app of schemeEval.applications) {
        await tx.insert(schemeApplications).values({
          companyId: tenant.companyId,
          branchId: d.branchId,
          schemeId: app.schemeId,
          salesOrderId: so.id,
          salesOrderItemId: insertedItemsByIdx.get(app.lineIndex) ?? null,
          productId: app.productId,
          freeProductId: app.freeProductId,
          distributorId: app.distributorId,
          customerId: app.customerId,
          territoryId: app.territoryId,
          paidBaseQty: app.paidBaseQty.toFixed(3),
          freeBaseQty: app.freeBaseQty.toFixed(3),
          discountAmount: app.discountAmount.toFixed(2),
          freeGoodsCost: app.estimatedFreeGoodsCost.toFixed(2),
          totalExpenseValue: app.totalEstimatedExpense.toFixed(2),
          status: 'RESERVED',
          appliedDate: d.orderDate,
        });
      }

      return so;
    });

    await writeAuditLog({
      tenant,
      entityType: 'SALES_ORDER',
      entityId: order.id,
      action: 'CREATE',
      newValues: order,
    });
    res.status(201).json(order);
  } catch (error) {
    sendRouteError(res, error, 'Failed to create sales order.');
  }
});

// Approve Sales Order -> Credit Limit Check -> Atomic FEFO Stock Deduction -> Invoice + Challan + Balanced GL
router.post('/sales-orders/:id/approve-invoice', requirePermission('sales', 'approve'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const result = await withTenantTx(tenant, async (tx) => {
      // Lock sales order row to prevent concurrent duplicate invoicing
      const [so] = await tx
        .select()
        .from(salesOrders)
        .where(and(eq(salesOrders.id, req.params.id), eq(salesOrders.companyId, tenant.companyId)))
        .for('update');

      if (!so) throw new HttpError(404, 'Sales order not found.');
      assertBranchAccess(tenant, so.branchId, 'sales order');

      if (!['PENDING_APPROVAL', 'APPROVED', 'PARTIALLY_DISPATCHED', 'DISPATCHED'].includes(so.status)) {
        throw new HttpError(409, `Order cannot be invoiced from status: ${so.status}`);
      }

      // 1. Advanced Credit Control Enforcement for CREDIT sales (Rule 1, 2 & 6)
      let partyName = 'Walk-in Cash Customer';
      let partyNtn: string | null = null;
      let partyStrn: string | null = null;
      let effectiveDueDate: string | null = so.saleType === 'CASH' ? so.orderDate : null;

      if (so.distributorId) {
        if (so.saleType === 'CREDIT') {
          const check = await enforceCreditControlBeforeSale(tx, {
            companyId: tenant.companyId,
            branchId: so.branchId,
            partyType: 'DISTRIBUTOR',
            partyId: so.distributorId,
            saleAmount: Number(so.netTotal),
            orderDate: so.orderDate,
          });
          partyName = check.partyName;
          partyNtn = check.party.ntn;
          partyStrn = check.party.strn;
          effectiveDueDate = check.effectiveDueDate;
        } else {
          const dist = await assertCompanyRecord<any>(tx, distributors, so.distributorId, tenant.companyId, 'Distributor');
          partyName = dist.businessName;
          partyNtn = dist.ntn;
          partyStrn = dist.strn;
        }
      } else if (so.customerId) {
        if (so.saleType === 'CREDIT') {
          const check = await enforceCreditControlBeforeSale(tx, {
            companyId: tenant.companyId,
            branchId: so.branchId,
            partyType: 'CUSTOMER',
            partyId: so.customerId,
            saleAmount: Number(so.netTotal),
            orderDate: so.orderDate,
          });
          partyName = check.partyName;
          partyNtn = check.party.ntn;
          effectiveDueDate = check.effectiveDueDate;
        } else {
          const cust = await assertCompanyRecord<any>(tx, customers, so.customerId, tenant.companyId, 'Customer');
          partyName = cust.shopName;
          partyNtn = cust.ntn;
        }
      } else if (so.saleType === 'CREDIT') {
        throw new HttpError(400, 'Distributor or Customer selection is mandatory for credit sales.');
      }

      // 2. Release active stock reservations for this order right before FEFO deduction (Rules 3 & 6)
      await releaseOrderReservations(tx, {
        companyId: tenant.companyId,
        salesOrderId: so.id,
        mode: 'CONSUME_FOR_DISPATCH',
      });

      // Check prior logistics challan items that already deducted stock (prevent duplicate deduction - Rule 6)
      const priorChallans = await tx
        .select()
        .from(deliveryChallans)
        .where(and(eq(deliveryChallans.companyId, tenant.companyId), eq(deliveryChallans.salesOrderId, so.id)));
      const priorDeductedChallanIds = priorChallans.filter((c: any) => c.stockDeducted).map((c: any) => c.id);
      const priorDispatchedLines = priorDeductedChallanIds.length > 0
        ? await tx
            .select()
            .from(deliveryChallanItems)
            .where(eq(deliveryChallanItems.companyId, tenant.companyId))
        : [];
      const priorLinesForSo = priorDispatchedLines.filter((dci: any) =>
        priorDeductedChallanIds.includes(dci.deliveryChallanId)
      );

      // Atomic FEFO Non-Expired Stock Deduction (Paid + Free Goods Tracked Separately)
      const orderItems = await tx.select().from(salesOrderItems).where(eq(salesOrderItems.salesOrderId, so.id));
      const reservedApps = await tx
        .select()
        .from(schemeApplications)
        .where(
          and(
            eq(schemeApplications.companyId, tenant.companyId),
            eq(schemeApplications.salesOrderId, so.id),
            eq(schemeApplications.status, 'RESERVED')
          )
        )
        .for('update');

      let paidCogs = 0;
      let freeCogs = 0;
      let totalInvoicedBaseQty = 0;
      const invoiceLinesToInsert: any[] = [];
      const appFinalUpdates: {
        app: any;
        actualFreeCost: number;
        totalActualExpense: number;
        expenseAccountId: string;
      }[] = [];

      const invoiceNumber = `INV-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`;
      for (const item of orderItems) {
        const paidBase = Number(item.baseQty);
        totalInvoicedBaseQty = Number((totalInvoicedBaseQty + paidBase + Number(item.freeBaseQty || 0)).toFixed(3));
        if (paidBase > 0) {
          const paidUnitPriceBase = Number(item.lineTotal) / (paidBase || 1);
          const priorItemLines = priorLinesForSo.filter((pl: any) => pl.salesOrderItemId === item.id);
          let coveredByPrior = 0;
          for (const pl of priorItemLines) {
            if (coveredByPrior >= paidBase - 0.001) break;
            const takeFromPrior = Number(Math.min(paidBase - coveredByPrior, Number(pl.dispatchedQty || 0)).toFixed(3));
            if (takeFromPrior <= 0) continue;
            const unitC = Number(pl.unitCost || 0);
            paidCogs = round2(paidCogs + takeFromPrior * unitC);
            coveredByPrior = Number((coveredByPrior + takeFromPrior).toFixed(3));
            invoiceLinesToInsert.push({
              productId: item.productId,
              batchId: pl.batchId,
              baseQty: takeFromPrior.toFixed(3),
              freeBaseQty: '0.000',
              isFreeItem: false,
              appliedSchemeId: item.appliedSchemeId ?? null,
              unitPrice: paidUnitPriceBase.toFixed(4),
              costPrice: unitC.toFixed(4),
              taxAmount: ((Number(item.taxAmount) * takeFromPrior) / (paidBase || 1)).toFixed(2),
              lineTotal: (paidUnitPriceBase * takeFromPrior).toFixed(2),
            });
          }

          const remainingPaid = Number(Math.max(0, paidBase - coveredByPrior).toFixed(3));
          if (remainingPaid > 0.001) {
            const fefoPaid = await deductStockFEFO(tx, {
              companyId: tenant.companyId,
              warehouseId: so.warehouseId,
              productId: item.productId,
              requiredBaseQty: remainingPaid,
              movementType: 'SALE_OUT',
              referenceType: 'SALES_INVOICE',
              referenceId: invoiceNumber,
              notes: `Paid qty invoiced from ${so.orderNumber}`,
              createdBy: tenant.userId,
            });
            paidCogs = round2(paidCogs + fefoPaid.totalCogs);
            for (const alloc of fefoPaid.allocations) {
              invoiceLinesToInsert.push({
                productId: item.productId,
                batchId: alloc.batchId,
                baseQty: alloc.qtyDeducted.toFixed(3),
                freeBaseQty: '0.000',
                isFreeItem: false,
                appliedSchemeId: item.appliedSchemeId ?? null,
                unitPrice: paidUnitPriceBase.toFixed(4),
                costPrice: alloc.costPrice.toFixed(4),
                taxAmount: ((Number(item.taxAmount) * alloc.qtyDeducted) / (paidBase || 1)).toFixed(2),
                lineTotal: (paidUnitPriceBase * alloc.qtyDeducted).toFixed(2),
              });
            }
          }
        }

        // Deduct free promotional goods separately (supports same-SKU and cross-SKU free goods)
        const itemFreeApps = reservedApps.filter(
          (a: any) => a.salesOrderItemId === item.id && Number(a.freeBaseQty) > 0
        );
        let freeQtyCoveredByApps = 0;

        for (const app of itemFreeApps) {
          const freeQty = Number(app.freeBaseQty);
          if (freeQty <= 0) continue;
          const freeTargetProdId = app.freeProductId || item.productId;
          const fefoFree = await deductStockFEFO(tx, {
            companyId: tenant.companyId,
            warehouseId: so.warehouseId,
            productId: freeTargetProdId,
            requiredBaseQty: freeQty,
            movementType: 'SALE_OUT',
            referenceType: 'SALES_INVOICE_FREE_SCHEME',
            referenceId: invoiceNumber,
            notes: `Promotional free goods (${so.orderNumber})`,
            createdBy: tenant.userId,
          });
          freeCogs = round2(freeCogs + fefoFree.totalCogs);
          freeQtyCoveredByApps = Number((freeQtyCoveredByApps + freeQty).toFixed(3));

          for (const alloc of fefoFree.allocations) {
            invoiceLinesToInsert.push({
              productId: freeTargetProdId,
              batchId: alloc.batchId,
              baseQty: '0.000',
              freeBaseQty: alloc.qtyDeducted.toFixed(3),
              isFreeItem: true,
              appliedSchemeId: app.schemeId,
              unitPrice: '0.0000',
              costPrice: alloc.costPrice.toFixed(4),
              taxAmount: '0.00',
              lineTotal: '0.00',
            });
          }

          const [schRow] = await tx
            .select()
            .from(tradeSchemes)
            .where(and(eq(tradeSchemes.id, app.schemeId), eq(tradeSchemes.companyId, tenant.companyId)))
            .for('update');
          const expAcc = await getSchemeExpenseAccount(tx, tenant.companyId, schRow?.expenseAccountId);
          const actualFreeCost = fefoFree.totalCogs;
          const totalActualExp = round2(Number(app.discountAmount) + actualFreeCost);
          appFinalUpdates.push({
            app,
            actualFreeCost,
            totalActualExpense: totalActualExp,
            expenseAccountId: expAcc.id,
          });
        }

        // Discount-only scheme applications (no free qty) also need expense account resolution
        const itemDiscountApps = reservedApps.filter(
          (a: any) => a.salesOrderItemId === item.id && Number(a.freeBaseQty) <= 0
        );
        for (const app of itemDiscountApps) {
          const [schRow] = await tx
            .select()
            .from(tradeSchemes)
            .where(and(eq(tradeSchemes.id, app.schemeId), eq(tradeSchemes.companyId, tenant.companyId)));
          const expAcc = await getSchemeExpenseAccount(tx, tenant.companyId, schRow?.expenseAccountId);
          appFinalUpdates.push({
            app,
            actualFreeCost: 0,
            totalActualExpense: round2(Number(app.discountAmount)),
            expenseAccountId: expAcc.id,
          });
        }

        // Fallback if an order line has freeBaseQty without a linked scheme_application row
        const unlinkedFree = Number((Number(item.freeBaseQty) - freeQtyCoveredByApps).toFixed(3));
        if (unlinkedFree > 0.001) {
          const fefoExtraFree = await deductStockFEFO(tx, {
            companyId: tenant.companyId,
            warehouseId: so.warehouseId,
            productId: item.productId,
            requiredBaseQty: unlinkedFree,
            movementType: 'SALE_OUT',
            referenceType: 'SALES_INVOICE_FREE',
            referenceId: invoiceNumber,
            notes: `Free qty invoiced from ${so.orderNumber}`,
            createdBy: tenant.userId,
          });
          paidCogs = round2(paidCogs + fefoExtraFree.totalCogs);
          for (const alloc of fefoExtraFree.allocations) {
            invoiceLinesToInsert.push({
              productId: item.productId,
              batchId: alloc.batchId,
              baseQty: '0.000',
              freeBaseQty: alloc.qtyDeducted.toFixed(3),
              isFreeItem: true,
              appliedSchemeId: item.appliedSchemeId ?? null,
              unitPrice: '0.0000',
              costPrice: alloc.costPrice.toFixed(4),
              taxAmount: '0.00',
              lineTotal: '0.00',
            });
          }
        }
      }

      const totalCogs = round2(paidCogs + freeCogs);

      // 3. Double-Entry Accounting Posting (Including Trade Scheme Discounts & Free Goods Expense)
      const debitAccount = await getControlAccount(tx, tenant.companyId, so.saleType === 'CASH' ? 'CASH' : 'AR');
      const salesAccount = await getControlAccount(tx, tenant.companyId, 'SALES');
      const taxAccount = await getControlAccount(tx, tenant.companyId, 'TAX_PAYABLE');
      const cogsAccount = await getControlAccount(tx, tenant.companyId, 'COGS');
      const invAccount = await getControlAccount(tx, tenant.companyId, 'INVENTORY');

      const totalSchemeDiscount = round2(
        appFinalUpdates.reduce((s, u) => s + Number(u.app.discountAmount), 0)
      );
      const manualDiscountOnly = round2(Math.max(0, Number(so.discountTotal) - totalSchemeDiscount));
      const grossSalesCredit = round2(Number(so.subtotal) - manualDiscountOnly);
      const netSalesExclTax = round2(Number(so.subtotal) - Number(so.discountTotal));
      const schemeExpenseTotal = round2(totalSchemeDiscount + freeCogs);

      const jeLines: any[] = [
        {
          accountId: debitAccount.id,
          partyType: so.distributorId ? 'DISTRIBUTOR' : so.customerId ? 'CUSTOMER' : 'NONE',
          partyId: so.distributorId || so.customerId || null,
          debit: Number(so.netTotal),
          credit: 0,
          narration: `${invoiceNumber} (${partyName})`,
        },
        {
          accountId: salesAccount.id,
          debit: 0,
          credit: grossSalesCredit,
          narration: `Sales Revenue for ${invoiceNumber}`,
        },
      ];

      // Group scheme expense debits by target EXPENSE account
      const expenseByAccount = new Map<string, number>();
      for (const u of appFinalUpdates) {
        if (u.totalActualExpense > 0) {
          expenseByAccount.set(
            u.expenseAccountId,
            round2((expenseByAccount.get(u.expenseAccountId) || 0) + u.totalActualExpense)
          );
        }
      }
      for (const [expAccId, expAmt] of expenseByAccount.entries()) {
        if (expAmt > 0) {
          jeLines.push({
            accountId: expAccId,
            debit: expAmt,
            credit: 0,
            narration: `Trade Scheme & Promotional Expense (${invoiceNumber})`,
          });
        }
      }

      if (Number(so.taxTotal) > 0) {
        jeLines.push({
          accountId: taxAccount.id,
          debit: 0,
          credit: Number(so.taxTotal),
          narration: `GST Payable on ${invoiceNumber}`,
        });
      }
      if (paidCogs > 0) {
        jeLines.push({
          accountId: cogsAccount.id,
          debit: paidCogs,
          credit: 0,
          narration: `COGS (Paid Units) for ${invoiceNumber}`,
        });
      }
      if (totalCogs > 0) {
        jeLines.push({
          accountId: invAccount.id,
          debit: 0,
          credit: totalCogs,
          narration: `Inventory Cost Deduction (Paid + Free Goods) ${invoiceNumber}`,
        });
      }

      const je = await postJournalEntry(tx, {
        companyId: tenant.companyId,
        branchId: so.branchId,
        voucherType: 'SALES',
        entryDate: so.orderDate,
        description: `Sales Invoice ${invoiceNumber} (${partyName})`,
        referenceType: 'SALES_INVOICE',
        referenceId: so.id,
        createdBy: tenant.userId,
        lines: jeLines,
      });

      const [inv] = await tx
        .insert(salesInvoices)
        .values({
          companyId: tenant.companyId,
          branchId: so.branchId,
          warehouseId: so.warehouseId,
          salesOrderId: so.id,
          distributorId: so.distributorId,
          customerId: so.customerId,
          salesmanId: so.salesmanId,
          invoiceNumber,
          fbrInvoiceNumber: `FBR-${Date.now().toString().slice(-8)}`,
          invoiceDate: so.orderDate,
          dueDate: effectiveDueDate,
          saleType: so.saleType,
          subtotal: so.subtotal,
          discountTotal: so.discountTotal,
          taxTotal: so.taxTotal,
          netTotal: so.netTotal,
          cogsTotal: totalCogs.toFixed(2),
          schemeExpenseTotal: schemeExpenseTotal.toFixed(2),
          paidAmount: so.saleType === 'CASH' ? so.netTotal : '0.00',
          paymentStatus: so.saleType === 'CASH' ? 'PAID' : 'UNPAID',
          journalEntryId: je.id,
          createdBy: tenant.userId,
        })
        .returning();

      for (const l of invoiceLinesToInsert) {
        await tx.insert(salesInvoiceItems).values({
          salesInvoiceId: inv.id,
          ...l,
        });
      }

      // Finalize scheme applications & reconcile actual FEFO free-goods cost into scheme utilizedBudget
      const budgetAdjByScheme = new Map<string, number>();
      for (const u of appFinalUpdates) {
        await tx
          .update(schemeApplications)
          .set({
            status: 'POSTED',
            salesInvoiceId: inv.id,
            journalEntryId: je.id,
            freeGoodsCost: u.actualFreeCost.toFixed(2),
            totalExpenseValue: u.totalActualExpense.toFixed(2),
          })
          .where(eq(schemeApplications.id, u.app.id));

        const diff = round2(u.totalActualExpense - Number(u.app.totalExpenseValue));
        if (Math.abs(diff) > 0.005) {
          budgetAdjByScheme.set(u.app.schemeId, round2((budgetAdjByScheme.get(u.app.schemeId) || 0) + diff));
        }
      }
      for (const [schId, diff] of budgetAdjByScheme.entries()) {
        const [sch] = await tx
          .select()
          .from(tradeSchemes)
          .where(and(eq(tradeSchemes.id, schId), eq(tradeSchemes.companyId, tenant.companyId)))
          .for('update');
        if (sch) {
          const adjBudget = Math.max(0, round2(Number(sch.utilizedBudget || 0) + diff));
          await tx
            .update(tradeSchemes)
            .set({ utilizedBudget: adjBudget.toFixed(2), updatedAt: new Date() })
            .where(eq(tradeSchemes.id, sch.id));
        }
      }

      if (priorChallans.length > 0) {
        for (const pc of priorChallans) {
          if (!pc.salesInvoiceId) {
            await tx
              .update(deliveryChallans)
              .set({ salesInvoiceId: inv.id })
              .where(eq(deliveryChallans.id, pc.id));
          }
        }
      } else {
        await tx.insert(deliveryChallans).values({
          companyId: tenant.companyId,
          branchId: so.branchId,
          warehouseId: so.warehouseId,
          salesInvoiceId: inv.id,
          salesOrderId: so.id,
          challanNumber: `DC-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`,
          status: 'DISPATCHED',
          dispatchedQtyTotal: totalInvoicedBaseQty.toFixed(3),
          stockDeducted: true,
          createdBy: tenant.userId,
        });
      }

      await tx.insert(taxRecords).values({
        companyId: tenant.companyId,
        invoiceType: 'SALES',
        invoiceId: inv.id,
        invoiceNumber,
        partyName,
        ntn: partyNtn,
        strn: partyStrn,
        taxableAmount: netSalesExclTax.toFixed(2),
        gstRate: '18.00',
        gstAmount: so.taxTotal,
        periodMonth: so.orderDate.slice(0, 7),
      });

      await tx
        .update(salesOrders)
        .set({ status: 'INVOICED', approvedBy: tenant.userId, updatedAt: new Date() })
        .where(eq(salesOrders.id, so.id));

      return inv;
    });

    await writeAuditLog({
      tenant,
      entityType: 'SALES_INVOICE',
      entityId: result.id,
      action: 'APPROVE_AND_INVOICE',
      newValues: result,
    });
    res.status(201).json(result);
  } catch (error) {
    sendRouteError(res, error, 'Failed to approve & invoice order.');
  }
});

router.post('/sales-orders/:id/reject', requirePermission('sales', 'reject'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const rejected = await withTenantTx(tenant, async (tx) => {
      const existing = await assertCompanyRecord<any>(tx, salesOrders, req.params.id, tenant.companyId, 'Sales order');
      assertBranchAccess(tenant, existing.branchId, 'sales order');

      const [updated] = await tx
        .update(salesOrders)
        .set({ status: 'REJECTED', approvedBy: tenant.userId, updatedAt: new Date() })
        .where(
          and(
            eq(salesOrders.id, req.params.id),
            eq(salesOrders.companyId, tenant.companyId),
            eq(salesOrders.status, 'PENDING_APPROVAL')
          )
        )
        .returning();
      if (!updated) {
        throw new HttpError(409, `Order cannot be rejected from status: ${existing.status}`);
      }
      await releaseSchemeReservationsOnReject(tx, tenant.companyId, updated.id);
      await releaseOrderReservations(tx, {
        companyId: tenant.companyId,
        salesOrderId: updated.id,
        mode: 'RELEASE_CANCEL',
      });
      return updated;
    });

    await writeAuditLog({
      tenant,
      entityType: 'SALES_ORDER',
      entityId: rejected.id,
      action: 'REJECT',
    });
    res.json(rejected);
  } catch (error) {
    sendRouteError(res, error, 'Failed to reject sales order.');
  }
});

// Customer / Distributor Receipt Recovery
router.post('/receipts', requirePermission('sales', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      distributorId: z.string().uuid().optional().nullable(),
      customerId: z.string().uuid().optional().nullable(),
      salesInvoiceId: z.string().uuid().optional().nullable(),
      accountId: z.string().uuid(),
      paymentMethod: z.enum(['CASH', 'BANK_TRANSFER', 'CHEQUE', 'ONLINE']).default('CASH'),
      amount: z.coerce.number().positive(),
      receiptDate: z.string(),
      referenceNo: z.string().optional(),
      idempotencyKey: z.string().min(6).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;
    if (!tenant.isSuperAdmin && tenant.roleCode === 'CUSTOMER') {
      return res.status(403).json({ error: 'Forbidden: Customer role cannot post direct AR receipt vouchers.' });
    }
    if (!tenant.isSuperAdmin && tenant.roleCode === 'DISTRIBUTOR') {
      assertDistributorAccess(tenant, d.distributorId);
    }

    const result = await withTenantTx(tenant, async (tx) => {
      const callerSm =
        !tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN'
          ? await resolveAuthenticatedSalesman(tx, tenant)
          : null;

      if (d.idempotencyKey) {
        const existing = await tx
          .select()
          .from(receipts)
          .where(and(eq(receipts.companyId, tenant.companyId), eq(receipts.idempotencyKey, d.idempotencyKey)));
        if (existing.length > 0) {
          return { deduplicated: true, receipt: existing[0] };
        }
      }

      await assertCompanyRecord(tx, accounts, d.accountId, tenant.companyId, 'Deposit account');
      const arAccount = await getControlAccount(tx, tenant.companyId, 'AR');

      let partyName = 'Customer';
      let partyBranchId: string | null = null;

      if (d.distributorId) {
        const [dist] = await tx
          .select()
          .from(distributors)
          .where(and(eq(distributors.id, d.distributorId), eq(distributors.companyId, tenant.companyId)))
          .for('update');
        if (!dist) throw new HttpError(404, 'Distributor not found in active company.');
        assertBranchAccess(tenant, dist.branchId, 'distributor receipt');
        assertDistributorAccess(tenant, dist.id);
        if (callerSm) {
          assertSalesmanDistributorAccess(callerSm, dist.id, 'distributor receipt');
        }
        partyName = dist.businessName;
        partyBranchId = dist.branchId;
        const newBal = round2(Number(dist.currentBalance) - d.amount);
        await tx.update(distributors).set({ currentBalance: newBal.toFixed(2) }).where(eq(distributors.id, dist.id));
      } else if (d.customerId) {
        const [cust] = await tx
          .select()
          .from(customers)
          .where(and(eq(customers.id, d.customerId), eq(customers.companyId, tenant.companyId)))
          .for('update');
        if (!cust) throw new HttpError(404, 'Customer not found in active company.');
        assertBranchAccess(tenant, cust.branchId, 'customer receipt');
        if (callerSm) {
          await assertSalesmanCustomerAccess(tx, tenant, callerSm, cust, 'customer receipt');
        }
        partyName = cust.shopName;
        partyBranchId = cust.branchId;
        const newBal = round2(Number(cust.currentBalance) - d.amount);
        await tx.update(customers).set({ currentBalance: newBal.toFixed(2) }).where(eq(customers.id, cust.id));
      } else {
        throw new HttpError(400, 'Select a distributor or customer.');
      }

      if (d.salesInvoiceId) {
        const [inv] = await tx
          .select()
          .from(salesInvoices)
          .where(and(eq(salesInvoices.id, d.salesInvoiceId), eq(salesInvoices.companyId, tenant.companyId)))
          .for('update');
        if (!inv) throw new HttpError(404, 'Sales invoice not found in active company.');
        if (d.distributorId && inv.distributorId !== d.distributorId) {
          throw new HttpError(400, 'Invoice does not belong to selected distributor.');
        }
        if (d.customerId && inv.customerId !== d.customerId) {
          throw new HttpError(400, 'Invoice does not belong to selected customer.');
        }
        const paid = round2(Number(inv.paidAmount) + d.amount);
        if (paid > Number(inv.netTotal) + 0.01) {
          throw new HttpError(400, 
            `Receipt amount exceeds remaining invoice balance (Due: Rs. ${(Number(inv.netTotal) - Number(inv.paidAmount)).toFixed(2)}).`
          );
        }
        const status = paid >= Number(inv.netTotal) - 0.01 ? 'PAID' : 'PARTIAL';
        await tx
          .update(salesInvoices)
          .set({ paidAmount: paid.toFixed(2), paymentStatus: status })
          .where(eq(salesInvoices.id, inv.id));
      }

      const branchId = await resolveEffectiveBranchId(tx, tenant, partyBranchId);
      const je = await postJournalEntry(tx, {
        companyId: tenant.companyId,
        branchId,
        voucherType: 'RV',
        entryDate: d.receiptDate,
        description: `Payment recovery from ${partyName}`,
        referenceType: 'RECEIPT',
        referenceId: d.distributorId || d.customerId || '',
        createdBy: tenant.userId,
        lines: [
          { accountId: d.accountId, debit: d.amount, credit: 0, narration: `${d.paymentMethod} received from ${partyName}` },
          {
            accountId: arAccount.id,
            partyType: d.distributorId ? 'DISTRIBUTOR' : 'CUSTOMER',
            partyId: d.distributorId || d.customerId || null,
            debit: 0,
            credit: d.amount,
            narration: `AR settlement (${partyName})`,
          },
        ],
      });

      const [rec] = await tx
        .insert(receipts)
        .values({
          companyId: tenant.companyId,
          branchId,
          receiptNumber: `RV-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`,
          distributorId: d.distributorId ?? null,
          customerId: d.customerId ?? null,
          salesmanId: callerSm?.id ?? null,
          salesInvoiceId: d.salesInvoiceId ?? null,
          accountId: d.accountId,
          paymentMethod: d.paymentMethod,
          amount: d.amount.toFixed(2),
          receiptDate: d.receiptDate,
          referenceNo: d.referenceNo ?? null,
          journalEntryId: je.id,
          idempotencyKey: d.idempotencyKey ?? null,
          createdBy: tenant.userId,
        })
        .returning();

      return { deduplicated: false, receipt: rec };
    });

    if (!result.deduplicated) {
      await writeAuditLog({
        tenant,
        entityType: 'RECEIPT',
        entityId: result.receipt.id,
        action: 'CREATE',
        newValues: result.receipt,
      });
    }
    res.status(result.deduplicated ? 200 : 201).json(result.receipt);
  } catch (error) {
    sendRouteError(res, error, 'Failed to post receipt.');
  }
});

// ============================================================================
// RETURNS & CLAIMS (SALES / PURCHASE / DAMAGED / EXPIRED)
// ============================================================================

router.get('/returns', requirePermission('returns', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    if (!tenant.isSuperAdmin && tenant.roleCode === 'DISTRIBUTOR' && !tenant.distributorId) {
      return res.status(403).json({ error: 'Forbidden: No distributor account linked to your user.' });
    }
    if (!tenant.isSuperAdmin && tenant.roleCode === 'CUSTOMER' && !tenant.customerId) {
      return res.status(403).json({ error: 'Forbidden: No customer account linked to your user.' });
    }
    const rows = await withTenantTx(tenant, async (tx) => {
      const conds: any[] = [eq(returns.companyId, tenant.companyId)];
      if (isBranchScopedRole(tenant) && tenant.branchId) {
        conds.push(eq(returns.branchId, tenant.branchId));
      }
      if (!tenant.isSuperAdmin && tenant.roleCode === 'DISTRIBUTOR' && tenant.distributorId) {
        conds.push(eq(returns.distributorId, tenant.distributorId));
      }
      if (!tenant.isSuperAdmin && tenant.roleCode === 'CUSTOMER' && tenant.customerId) {
        conds.push(eq(returns.customerId, tenant.customerId));
      }
      const list = await tx.select().from(returns).where(and(...conds)).orderBy(desc(returns.createdAt));
      if (!tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN') {
        const sm = await resolveAuthenticatedSalesman(tx, tenant);
        const companyCusts = await tx.select().from(customers).where(eq(customers.companyId, tenant.companyId));
        const permittedCusts = await filterCustomersForSalesman(tx, tenant.companyId, sm, companyCusts);
        const allowedCustIds = new Set(permittedCusts.map((c: any) => c.id));
        return list.filter((r: any) => {
          if (r.distributorId && sm.distributorId && r.distributorId !== sm.distributorId) return false;
          if (r.customerId) return allowedCustIds.has(r.customerId);
          return r.createdBy === tenant.userId && (!sm.distributorId || r.distributorId === sm.distributorId);
        });
      }
      return list;
    });
    res.json(rows);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load returns.', 500);
  }
});

router.post('/returns', requirePermission('returns', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      branchId: z.string().uuid(),
      warehouseId: z.string().uuid(),
      returnType: z.enum(['SALES_RETURN', 'PURCHASE_RETURN', 'DISTRIBUTOR_RETURN', 'DAMAGED_CLAIM', 'EXPIRED_CLAIM', 'SHORT_SUPPLY']),
      disposition: z.enum(['RESTOCK_AVAILABLE', 'QUARANTINE_DAMAGED', 'EXPIRED_SCRAP']).default('RESTOCK_AVAILABLE'),
      distributorId: z.string().uuid().optional().nullable(),
      customerId: z.string().uuid().optional().nullable(),
      supplierId: z.string().uuid().optional().nullable(),
      productId: z.string().uuid(),
      batchId: z.string().uuid(),
      qtyBaseUnits: z.coerce.number().positive(),
      unitAmount: z.coerce.number().positive(),
      reason: z.string().min(3),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    assertBranchAccess(tenant, d.branchId, 'return claim');
    assertDistributorAccess(tenant, d.distributorId);
    if (!tenant.isSuperAdmin && tenant.roleCode === 'CUSTOMER') {
      if (d.distributorId || d.supplierId || d.returnType === 'PURCHASE_RETURN' || d.returnType === 'DISTRIBUTOR_RETURN') {
        return res.status(403).json({ error: 'Forbidden: Customer role can only submit own sales/damaged/expired returns.' });
      }
      assertCustomerAccess(tenant, d.customerId, 'return claim');
    }

    const created = await withTenantTx(tenant, async (tx) => {
      await assertCompanyRecord(tx, branches, d.branchId, tenant.companyId, 'Branch');
      await assertCompanyRecord(tx, warehouses, d.warehouseId, tenant.companyId, 'Warehouse');
      await assertCompanyRecord(tx, products, d.productId, tenant.companyId, 'Product');
      await assertCompanyRecord(tx, stockBatches, d.batchId, tenant.companyId, 'Stock batch');
      if (d.distributorId) await assertCompanyRecord(tx, distributors, d.distributorId, tenant.companyId, 'Distributor');
      const targetCust = d.customerId
        ? await assertCompanyRecord<any>(tx, customers, d.customerId, tenant.companyId, 'Customer')
        : null;
      if (d.supplierId) await assertCompanyRecord(tx, suppliers, d.supplierId, tenant.companyId, 'Supplier');

      if (!tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN') {
        if (d.supplierId || d.returnType === 'PURCHASE_RETURN') {
          throw new HttpError(403, 'Forbidden: Salesman cannot submit supplier purchase returns.');
        }
        const sm = await resolveAuthenticatedSalesman(tx, tenant);
        if (d.distributorId) {
          assertSalesmanDistributorAccess(sm, d.distributorId, 'return claim');
        }
        if (targetCust) {
          await assertSalesmanCustomerAccess(tx, tenant, sm, targetCust, 'return claim customer');
        } else if (!d.distributorId) {
          throw new HttpError(400, 'Customer or distributor is required for return claim.');
        }
      }

      const totalAmount = round2(d.qtyBaseUnits * d.unitAmount);
      const [ret] = await tx
        .insert(returns)
        .values({
          companyId: tenant.companyId,
          branchId: d.branchId,
          warehouseId: d.warehouseId,
          returnNumber: `RET-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`,
          returnType: d.returnType,
          disposition: d.disposition,
          distributorId: d.distributorId ?? null,
          customerId: d.customerId ?? null,
          supplierId: d.supplierId ?? null,
          reason: d.reason,
          totalAmount: totalAmount.toFixed(2),
          status: 'PENDING',
          createdBy: tenant.userId,
        })
        .returning();

      await tx.insert(returnItems).values({
        returnId: ret.id,
        productId: d.productId,
        batchId: d.batchId,
        qtyBaseUnits: d.qtyBaseUnits.toFixed(3),
        unitAmount: d.unitAmount.toFixed(4),
        lineTotal: totalAmount.toFixed(2),
      });

      return ret;
    });

    res.status(201).json(created);
  } catch (error) {
    sendRouteError(res, error, 'Failed to submit return.');
  }
});

router.post('/returns/:id/approve', requirePermission('returns', 'approve'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const approved = await withTenantTx(tenant, async (tx) => {
      const [ret] = await tx
        .select()
        .from(returns)
        .where(and(eq(returns.id, req.params.id), eq(returns.companyId, tenant.companyId)))
        .for('update');
      if (!ret) throw new HttpError(404, 'Return record not found.');
      assertBranchAccess(tenant, ret.branchId, 'return claim');

      if (ret.status !== 'PENDING') throw new HttpError(409, 'Return already processed.');

      const items = await tx.select().from(returnItems).where(eq(returnItems.returnId, ret.id));

      for (const item of items) {
        const [batch] = await tx
          .select()
          .from(stockBatches)
          .where(and(eq(stockBatches.id, item.batchId), eq(stockBatches.companyId, tenant.companyId)));
        if (!batch) continue;

        if (ret.returnType === 'PURCHASE_RETURN') {
          await deductStockFEFO(tx, {
            companyId: tenant.companyId,
            warehouseId: ret.warehouseId,
            productId: item.productId,
            requiredBaseQty: Number(item.qtyBaseUnits),
            movementType: 'RETURN_OUT',
            referenceType: 'PURCHASE_RETURN',
            referenceId: ret.id,
            notes: ret.reason,
            createdBy: tenant.userId,
            specificBatchId: batch.id,
          });
        } else {
          const bucket = ret.disposition === 'RESTOCK_AVAILABLE' ? 'AVAILABLE' : 'DAMAGED';
          await recordStockIn(tx, {
            companyId: tenant.companyId,
            warehouseId: ret.warehouseId,
            productId: item.productId,
            batchNumber: batch.batchNumber,
            lotNumber: batch.lotNumber,
            mfgDate: batch.mfgDate,
            expiryDate: batch.expiryDate,
            qtyBaseUnits: Number(item.qtyBaseUnits),
            unitCostBase: Number(batch.unitCost),
            movementType: 'RETURN_IN',
            bucket,
            referenceType: ret.returnType,
            referenceId: ret.id,
            notes: `${ret.disposition}: ${ret.reason}`,
            createdBy: tenant.userId,
          });
        }
      }

      const arAccount = await getControlAccount(tx, tenant.companyId, 'AR');
      const salesAccount = await getControlAccount(tx, tenant.companyId, 'SALES');
      const apAccount = await getControlAccount(tx, tenant.companyId, 'AP');
      const invAccount = await getControlAccount(tx, tenant.companyId, 'INVENTORY');
      const amt = Number(ret.totalAmount);

      const jeLines =
        ret.returnType === 'PURCHASE_RETURN'
          ? [
              { accountId: apAccount.id, partyType: 'SUPPLIER' as const, partyId: ret.supplierId, debit: amt, credit: 0, narration: `Debit Note for ${ret.returnNumber}` },
              { accountId: invAccount.id, debit: 0, credit: amt, narration: `Purchase Return Stock Out` },
            ]
          : [
              { accountId: salesAccount.id, debit: amt, credit: 0, narration: `Credit Note for ${ret.returnNumber}` },
              {
                accountId: arAccount.id,
                partyType: (ret.distributorId ? 'DISTRIBUTOR' : 'CUSTOMER') as 'DISTRIBUTOR' | 'CUSTOMER',
                partyId: ret.distributorId || ret.customerId,
                debit: 0,
                credit: amt,
                narration: `AR Credit Note ${ret.returnNumber}`,
              },
            ];

      const je = await postJournalEntry(tx, {
        companyId: tenant.companyId,
        branchId: ret.branchId,
        voucherType: 'RETURN',
        entryDate: new Date().toISOString().slice(0, 10),
        description: `${ret.returnType} Approved (${ret.returnNumber})`,
        referenceType: 'RETURN',
        referenceId: ret.id,
        createdBy: tenant.userId,
        lines: jeLines,
      });

      if (ret.distributorId) {
        const [d] = await tx
          .select()
          .from(distributors)
          .where(and(eq(distributors.id, ret.distributorId), eq(distributors.companyId, tenant.companyId)))
          .for('update');
        if (d) {
          await tx
            .update(distributors)
            .set({ currentBalance: round2(Number(d.currentBalance) - amt).toFixed(2) })
            .where(eq(distributors.id, d.id));
        }
      } else if (ret.customerId) {
        const [c] = await tx
          .select()
          .from(customers)
          .where(and(eq(customers.id, ret.customerId), eq(customers.companyId, tenant.companyId)))
          .for('update');
        if (c) {
          await tx
            .update(customers)
            .set({ currentBalance: round2(Number(c.currentBalance) - amt).toFixed(2) })
            .where(eq(customers.id, c.id));
        }
      } else if (ret.supplierId && ret.returnType === 'PURCHASE_RETURN') {
        const [s] = await tx
          .select()
          .from(suppliers)
          .where(and(eq(suppliers.id, ret.supplierId), eq(suppliers.companyId, tenant.companyId)))
          .for('update');
        if (s) {
          await tx
            .update(suppliers)
            .set({ currentBalance: round2(Number(s.currentBalance) - amt).toFixed(2) })
            .where(eq(suppliers.id, s.id));
        }
      }

      const notePrefix = ret.returnType === 'PURCHASE_RETURN' ? 'DN' : 'CN';
      const [updated] = await tx
        .update(returns)
        .set({
          status: 'APPROVED',
          noteNumber: `${notePrefix}-${Date.now().toString().slice(-6)}`,
          journalEntryId: je.id,
          approvedBy: tenant.userId,
        })
        .where(eq(returns.id, ret.id))
        .returning();

      return updated;
    });

    await writeAuditLog({
      tenant,
      entityType: 'RETURN',
      entityId: approved.id,
      action: 'APPROVE_RETURN',
      newValues: approved,
    });
    res.json(approved);
  } catch (error) {
    sendRouteError(res, error, 'Failed to approve return.');
  }
});

router.post('/returns/:id/reject', requirePermission('returns', 'reject'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const rejected = await withTenantTx(tenant, async (tx) => {
      const existing = await assertCompanyRecord<any>(tx, returns, req.params.id, tenant.companyId, 'Return');
      assertBranchAccess(tenant, existing.branchId, 'return claim');

      const [updated] = await tx
        .update(returns)
        .set({ status: 'REJECTED', approvedBy: tenant.userId })
        .where(
          and(
            eq(returns.id, req.params.id),
            eq(returns.companyId, tenant.companyId),
            eq(returns.status, 'PENDING')
          )
        )
        .returning();
      if (!updated) throw new HttpError(409, `Return cannot be rejected from status: ${existing.status}`);
      return updated;
    });
    res.json(rejected);
  } catch (error) {
    sendRouteError(res, error, 'Failed to reject return.');
  }
});

export default router;
