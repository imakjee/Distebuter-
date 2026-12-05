import crypto from 'crypto';
import { Router } from 'express';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import {
  claimHistory,
  claimItems,
  claims,
  distributorPayments,
  distributors,
  notifications,
  products,
  returnItems,
  returns,
  salesInvoiceItems,
  salesInvoices,
  stockBatches,
  tradeSchemes,
  warehouses,
} from '../../db/schema.ts';
import { AuthRequest, requirePermission, writeAuditLog } from '../../middleware/auth.ts';
import { round2 } from '../../lib/pk-validators.ts';
import { computePartyPostedLedgerAndAging, todayIsoPKT } from '../services/credit-control.service.ts';
import {
  applyDistributorPaymentReceipt,
  buildDistributorPerformanceReport,
  computeGatewaySignature,
  getDistributorInvoiceDownloadData,
  getDistributorPortalOverview,
  resolveDepositAccountForPortal,
  resolveScopedDistributor,
  sanitizeProofAttachment,
  verifyGatewaySignature,
} from '../services/distributor-portal.service.ts';
import { convertToBaseUnits } from '../services/inventory.service.ts';
import {
  assertBranchAccess,
  assertCompanyRecord,
  assertDistributorAccess,
  assertDistributorPortalRole,
  HttpError,
  isBranchScopedRole,
  sendRouteError,
  withTenantTx,
} from '../services/tenant-guard.ts';

const router = Router();

router.use('/portal/distributor', (req: AuthRequest, res, next) => {
  try {
    if (!req.tenant) return res.status(401).json({ error: 'Unauthorized' });
    assertDistributorPortalRole(req.tenant);
    next();
  } catch (err) {
    sendRouteError(res, err, 'Forbidden');
  }
});

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// ============================================================================
// 1. PORTAL OVERVIEW (Enriched while preserving existing response contract)
// ============================================================================
router.get('/portal/distributor/overview', requirePermission('sales', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const requestedDistId = req.query.distributorId as string | undefined;
    const overview = await withTenantTx(tenant, async (tx) => {
      return await getDistributorPortalOverview(tx, tenant, requestedDistId);
    });
    res.json(overview);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load distributor portal.');
  }
});

// ============================================================================
// 2. DISTRIBUTOR STATEMENT & AGING (Posted AR Ledger)
// ============================================================================
router.get('/portal/distributor/statement', requirePermission('sales', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const requestedDistId = req.query.distributorId as string | undefined;
    const fromDate = typeof req.query.fromDate === 'string' && DATE_RE.test(req.query.fromDate) ? req.query.fromDate : undefined;
    const toDate = typeof req.query.toDate === 'string' && DATE_RE.test(req.query.toDate) ? req.query.toDate : todayIsoPKT();

    const statement = await withTenantTx(tenant, async (tx) => {
      const { activeDist } = await resolveScopedDistributor(tx, tenant, requestedDistId);
      if (!activeDist) throw new HttpError(404, 'No active distributor found.');

      const ledger = await computePartyPostedLedgerAndAging(tx, tenant.companyId, 'DISTRIBUTOR', activeDist.id, toDate, 'DUE_DATE');

      const filteredEntries = fromDate
        ? ledger.ledgerEntries.filter((e) => e.entryDate >= fromDate && e.entryDate <= toDate)
        : ledger.ledgerEntries;

      const priorEntries = fromDate
        ? ledger.ledgerEntries.filter((e) => e.entryDate < fromDate)
        : [];
      const periodOpeningBalance =
        fromDate && priorEntries.length > 0
          ? priorEntries[priorEntries.length - 1].runningBalance
          : ledger.openingBalance;

      const periodDebits = round2(filteredEntries.reduce((s, e) => s + e.debit, 0));
      const periodCredits = round2(filteredEntries.reduce((s, e) => s + e.credit, 0));
      const periodClosingBalance =
        filteredEntries.length > 0
          ? filteredEntries[filteredEntries.length - 1].runningBalance
          : periodOpeningBalance;

      return {
        distributor: activeDist,
        fromDate: fromDate || null,
        toDate,
        periodOpeningBalance,
        periodDebits,
        periodCredits,
        periodClosingBalance,
        postedOutstanding: ledger.postedOutstanding,
        storedBalance: ledger.storedBalance,
        creditLimit: ledger.creditLimit,
        availableCredit: ledger.availableCredit,
        aging: ledger.aging,
        openDocuments: ledger.openDocuments,
        entries: filteredEntries,
      };
    });

    res.json(statement);
  } catch (error) {
    sendRouteError(res, error, 'Failed to generate distributor statement.');
  }
});

// ============================================================================
// 3. PRINTABLE / DOWNLOADABLE INVOICE DETAIL
// ============================================================================
router.get('/portal/distributor/invoices/:invoiceId', requirePermission('sales', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const data = await withTenantTx(tenant, async (tx) => {
      return await getDistributorInvoiceDownloadData(tx, tenant, String(req.params.invoiceId));
    });
    res.json(data);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load distributor invoice details.');
  }
});

// ============================================================================
// 4. DISTRIBUTOR PERFORMANCE REPORT
// ============================================================================
router.get('/portal/distributor/performance', requirePermission('sales', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const requestedDistId = req.query.distributorId as string | undefined;
    const months = Math.min(24, Math.max(1, Number(req.query.months || 6)));
    const report = await withTenantTx(tenant, async (tx) => {
      const { activeDist } = await resolveScopedDistributor(tx, tenant, requestedDistId);
      if (!activeDist) throw new HttpError(404, 'No active distributor found.');
      return await buildDistributorPerformanceReport(tx, tenant.companyId, activeDist.id, months);
    });
    res.json(report);
  } catch (error) {
    sendRouteError(res, error, 'Failed to generate distributor performance report.');
  }
});

// ============================================================================
// 5. ONLINE PAYMENT GATEWAY INTEGRATION (Server-Authoritative & Signed)
// ============================================================================
router.post('/portal/distributor/payments/gateway/initiate', requirePermission('sales', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      distributorId: z.string().uuid(),
      gatewayProvider: z.enum(['JAZZCASH', 'EASYPAISA', 'PAYFAST', '1LINK_CARD']),
      amount: z.coerce.number().positive(),
      depositAccountId: z.string().uuid().optional(),
      invoiceIds: z.array(z.string().uuid()).optional(),
      notes: z.string().max(400).optional(),
      idempotencyKey: z.string().min(6),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    assertDistributorAccess(tenant, d.distributorId);

    const result = await withTenantTx(tenant, async (tx) => {
      const existing = await tx
        .select()
        .from(distributorPayments)
        .where(and(eq(distributorPayments.companyId, tenant.companyId), eq(distributorPayments.idempotencyKey, d.idempotencyKey)))
        .limit(1);
      if (existing.length > 0) {
        const pay = existing[0];
        return {
          deduplicated: true,
          payment: pay,
          checkoutSession: {
            merchantRef: pay.gatewayMerchantRef,
            signature: pay.gatewaySignature,
            provider: pay.gatewayProvider,
            amount: pay.amount,
            currency: pay.currency,
          },
        };
      }

      const dist = await assertCompanyRecord<any>(tx, distributors, d.distributorId, tenant.companyId, 'Distributor');
      assertBranchAccess(tenant, dist.branchId, 'gateway payment initiation');

      if (d.invoiceIds && d.invoiceIds.length > 0) {
        const invRows = await tx
          .select()
          .from(salesInvoices)
          .where(and(eq(salesInvoices.companyId, tenant.companyId), inArray(salesInvoices.id, d.invoiceIds)));
        if (invRows.length !== d.invoiceIds.length || invRows.some((i: any) => i.distributorId !== dist.id)) {
          throw new HttpError(400, 'All selected invoices must belong to this distributor.');
        }
      }

      const depositAcc = await resolveDepositAccountForPortal(tx, tenant.companyId, d.depositAccountId);
      const amountFixed = round2(d.amount).toFixed(2);
      const merchantRef = `GW-${Date.now().toString().slice(-6)}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
      const signature = computeGatewaySignature({
        merchantRef,
        companyId: tenant.companyId,
        distributorId: dist.id,
        amount: amountFixed,
        currency: 'PKR',
        provider: d.gatewayProvider,
      });

      const [created] = await tx
        .insert(distributorPayments)
        .values({
          companyId: tenant.companyId,
          branchId: dist.branchId,
          distributorId: dist.id,
          paymentNumber: `PAY-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`,
          paymentChannel: 'GATEWAY',
          gatewayProvider: d.gatewayProvider,
          gatewayMerchantRef: merchantRef,
          gatewaySignature: signature,
          depositAccountId: depositAcc.id,
          transferDate: todayIsoPKT(),
          amount: amountFixed,
          currency: 'PKR',
          invoiceIds: d.invoiceIds ?? null,
          notes: d.notes ?? `Online gateway checkout via ${d.gatewayProvider}`,
          status: 'GATEWAY_PENDING',
          idempotencyKey: d.idempotencyKey,
          submittedBy: tenant.userId,
        })
        .returning();

      return {
        deduplicated: false,
        payment: created,
        checkoutSession: {
          merchantRef,
          signature,
          provider: d.gatewayProvider,
          amount: amountFixed,
          currency: 'PKR',
        },
      };
    });

    res.status(result.deduplicated ? 200 : 201).json(result);
  } catch (error) {
    sendRouteError(res, error, 'Failed to initiate gateway payment.');
  }
});

router.post('/portal/distributor/payments/gateway/confirm', requirePermission('sales', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      merchantRef: z.string().min(6),
      gatewaySignature: z.string().min(32),
      gatewayTransactionRef: z.string().min(4),
      gatewayStatus: z.enum(['SUCCESS', 'FAILED']).default('SUCCESS'),
      clientAmount: z.coerce.number().positive().optional(),
      failureReason: z.string().max(300).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    const result = await withTenantTx(tenant, async (tx) => {
      const [payment] = await tx
        .select()
        .from(distributorPayments)
        .where(and(eq(distributorPayments.companyId, tenant.companyId), eq(distributorPayments.gatewayMerchantRef, d.merchantRef)))
        .for('update');

      if (!payment) throw new HttpError(404, 'Gateway payment session not found.');
      if (payment.paymentChannel !== 'GATEWAY') throw new HttpError(400, 'Not a payment gateway transaction.');

      assertDistributorAccess(tenant, payment.distributorId);
      assertBranchAccess(tenant, payment.branchId, 'gateway payment confirmation');

      // Server-side HMAC signature verification against DB-persisted terms
      const expectedSig = computeGatewaySignature({
        merchantRef: payment.gatewayMerchantRef!,
        companyId: payment.companyId,
        distributorId: payment.distributorId,
        amount: Number(payment.amount).toFixed(2),
        currency: payment.currency,
        provider: payment.gatewayProvider || '',
      });
      if (!verifyGatewaySignature(expectedSig, d.gatewaySignature)) {
        throw new HttpError(403, 'Forbidden: Invalid gateway cryptographic signature.');
      }

      if (d.clientAmount !== undefined && Math.abs(d.clientAmount - Number(payment.amount)) > 0.01) {
        throw new HttpError(400, 'Payment amount mismatch against server checkout intent.');
      }

      if (payment.status === 'CAPTURED' || payment.status === 'VERIFIED') {
        return { deduplicated: true, payment };
      }
      if (payment.status !== 'GATEWAY_PENDING') {
        throw new HttpError(409, `Gateway payment is already in status ${payment.status}.`);
      }

      if (d.gatewayStatus === 'FAILED') {
        const [failed] = await tx
          .update(distributorPayments)
          .set({
            status: 'FAILED',
            gatewayTransactionRef: d.gatewayTransactionRef,
            rejectionReason: d.failureReason || 'Gateway transaction declined',
            updatedAt: new Date(),
          })
          .where(eq(distributorPayments.id, payment.id))
          .returning();
        return { deduplicated: false, payment: failed };
      }

      const [dupGwTxn] = await tx
        .select({ id: distributorPayments.id })
        .from(distributorPayments)
        .where(
          and(
            eq(distributorPayments.companyId, tenant.companyId),
            eq(distributorPayments.gatewayTransactionRef, d.gatewayTransactionRef.trim()),
            inArray(distributorPayments.status, ['CAPTURED', 'VERIFIED'])
          )
        )
        .limit(1);
      if (dupGwTxn && dupGwTxn.id !== payment.id) {
        throw new HttpError(409, `Duplicate gateway transaction reference "${d.gatewayTransactionRef}" has already been captured.`);
      }

      const [dist] = await tx
        .select()
        .from(distributors)
        .where(and(eq(distributors.id, payment.distributorId), eq(distributors.companyId, tenant.companyId)))
        .for('update');
      if (!dist) throw new HttpError(404, 'Distributor not found.');

      const settled = await applyDistributorPaymentReceipt(tx, {
        companyId: tenant.companyId,
        branchId: payment.branchId,
        distributor: dist,
        depositAccountId: payment.depositAccountId,
        amount: Number(payment.amount),
        paymentMethod: 'ONLINE',
        receiptDate: todayIsoPKT(),
        referenceNo: `${payment.gatewayProvider}:${d.gatewayTransactionRef}`,
        notes: `Online Gateway (${payment.gatewayProvider}) Ref ${d.gatewayTransactionRef}`,
        invoiceIds: payment.invoiceIds,
        idempotencyKey: `GW-CAPT-${payment.id}`,
        actorUserId: tenant.userId,
        actorName: tenant.fullName,
      });

      const [captured] = await tx
        .update(distributorPayments)
        .set({
          status: 'CAPTURED',
          gatewayTransactionRef: d.gatewayTransactionRef,
          receiptId: settled.receipt.id,
          journalEntryId: settled.journalEntry.id,
          verifiedBy: tenant.userId,
          verifiedAt: new Date(),
          verificationNotes: `Gateway signature verified (${payment.gatewayProvider})`,
          updatedAt: new Date(),
        })
        .where(eq(distributorPayments.id, payment.id))
        .returning();

      await tx.insert(notifications).values({
        companyId: tenant.companyId,
        category: 'PAYMENT',
        severity: 'INFO',
        title: `Online Payment Captured (${payment.paymentNumber})`,
        message: `${dist.businessName} paid Rs. ${Number(payment.amount).toLocaleString()} via ${payment.gatewayProvider} (Receipt ${settled.receipt.receiptNumber}).`,
        entityType: 'DISTRIBUTOR',
        entityId: dist.id,
      });

      return { deduplicated: false, payment: captured, receipt: settled.receipt, journalEntry: settled.journalEntry };
    });

    await writeAuditLog({
      tenant,
      entityType: 'DISTRIBUTOR_PAYMENT',
      entityId: result.payment.id,
      action: 'GATEWAY_CAPTURE',
      newValues: { status: result.payment.status, gatewayTransactionRef: d.gatewayTransactionRef },
    });

    res.json(result);
  } catch (error) {
    sendRouteError(res, error, 'Gateway payment confirmation failed.');
  }
});

// ============================================================================
// 6. IBFT PAYMENT PROOF UPLOAD & FINANCE VERIFICATION WORKFLOW
// ============================================================================
router.post('/portal/distributor/payments/ibft', requirePermission('sales', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      distributorId: z.string().uuid(),
      depositAccountId: z.string().uuid().optional(),
      bankName: z.string().min(2).max(120),
      senderAccountTitle: z.string().min(2).max(120),
      senderAccountNo: z.string().min(4).max(60),
      senderIban: z.string().max(40).optional(),
      ibftTransactionId: z.string().min(4).max(80),
      transferDate: z.string().regex(DATE_RE, 'Transfer date must be YYYY-MM-DD'),
      amount: z.coerce.number().positive(),
      invoiceIds: z.array(z.string().uuid()).optional(),
      proofFileName: z.string().optional(),
      proofMimeType: z.string().optional(),
      proofDataBase64: z.string().optional(),
      proofUrl: z.string().optional(),
      notes: z.string().max(500).optional(),
      idempotencyKey: z.string().min(6),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    assertDistributorAccess(tenant, d.distributorId);
    const proof = sanitizeProofAttachment({
      proofFileName: d.proofFileName,
      proofMimeType: d.proofMimeType,
      proofDataBase64: d.proofDataBase64,
      proofUrl: d.proofUrl,
    });

    const result = await withTenantTx(tenant, async (tx) => {
      const existingIdem = await tx
        .select()
        .from(distributorPayments)
        .where(and(eq(distributorPayments.companyId, tenant.companyId), eq(distributorPayments.idempotencyKey, d.idempotencyKey)))
        .limit(1);
      if (existingIdem.length > 0) {
        return { deduplicated: true, payment: existingIdem[0] };
      }

      const dupTid = await tx
        .select({ id: distributorPayments.id })
        .from(distributorPayments)
        .where(and(eq(distributorPayments.companyId, tenant.companyId), eq(distributorPayments.ibftTransactionId, d.ibftTransactionId.trim())))
        .limit(1);
      if (dupTid.length > 0) {
        throw new HttpError(409, `Duplicate IBFT Transaction ID "${d.ibftTransactionId}" has already been submitted.`);
      }

      const dist = await assertCompanyRecord<any>(tx, distributors, d.distributorId, tenant.companyId, 'Distributor');
      assertBranchAccess(tenant, dist.branchId, 'IBFT payment upload');
      if (d.invoiceIds && d.invoiceIds.length > 0) {
        const invRows = await tx
          .select()
          .from(salesInvoices)
          .where(and(eq(salesInvoices.companyId, tenant.companyId), inArray(salesInvoices.id, d.invoiceIds)));
        if (invRows.length !== d.invoiceIds.length || invRows.some((i: any) => i.distributorId !== dist.id)) {
          throw new HttpError(400, 'All selected invoices must belong to this distributor.');
        }
      }
      const depositAcc = await resolveDepositAccountForPortal(tx, tenant.companyId, d.depositAccountId);

      const [created] = await tx
        .insert(distributorPayments)
        .values({
          companyId: tenant.companyId,
          branchId: dist.branchId,
          distributorId: dist.id,
          paymentNumber: `IBFT-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`,
          paymentChannel: 'IBFT',
          depositAccountId: depositAcc.id,
          bankName: d.bankName.trim(),
          senderAccountTitle: d.senderAccountTitle.trim(),
          senderAccountNo: d.senderAccountNo.trim(),
          senderIban: d.senderIban?.trim() || null,
          ibftTransactionId: d.ibftTransactionId.trim(),
          transferDate: d.transferDate,
          amount: round2(d.amount).toFixed(2),
          currency: 'PKR',
          invoiceIds: d.invoiceIds ?? null,
          proofFileName: proof.cleanName,
          proofMimeType: proof.cleanMime,
          proofDataBase64: proof.cleanBase64,
          proofByteSize: proof.byteSize,
          proofUrl: proof.cleanUrl,
          notes: d.notes ?? null,
          status: 'PENDING_VERIFICATION',
          idempotencyKey: d.idempotencyKey,
          submittedBy: tenant.userId,
        })
        .returning();

      await tx.insert(notifications).values({
        companyId: tenant.companyId,
        category: 'PAYMENT',
        severity: 'INFO',
        title: `IBFT Proof Uploaded (${created.paymentNumber})`,
        message: `${dist.businessName} uploaded IBFT TID ${created.ibftTransactionId} for Rs. ${Number(created.amount).toLocaleString()} awaiting finance verification.`,
        entityType: 'DISTRIBUTOR',
        entityId: dist.id,
      });

      return { deduplicated: false, payment: created };
    });

    await writeAuditLog({
      tenant,
      entityType: 'DISTRIBUTOR_PAYMENT',
      entityId: result.payment.id,
      action: 'SUBMIT_IBFT_PROOF',
      newValues: { ibftTransactionId: d.ibftTransactionId, amount: d.amount },
    });

    res.status(result.deduplicated ? 200 : 201).json(result);
  } catch (error) {
    sendRouteError(res, error, 'Failed to submit IBFT payment proof.');
  }
});

router.get('/portal/distributor/payments/pending', requirePermission('recovery', 'approve'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    if (tenant.roleCode === 'DISTRIBUTOR' && !tenant.isSuperAdmin) {
      throw new HttpError(403, 'Forbidden: Finance authorization required to review payment verification queue.');
    }

    const rows = await withTenantTx(tenant, async (tx) => {
      const conds: any[] = [eq(distributorPayments.companyId, tenant.companyId)];
      if (isBranchScopedRole(tenant) && tenant.branchId) {
        conds.push(eq(distributorPayments.branchId, tenant.branchId));
      }
      const list = await tx
        .select({
          id: distributorPayments.id,
          paymentNumber: distributorPayments.paymentNumber,
          paymentChannel: distributorPayments.paymentChannel,
          gatewayProvider: distributorPayments.gatewayProvider,
          distributorId: distributorPayments.distributorId,
          distributorName: distributors.businessName,
          distributorCode: distributors.code,
          bankName: distributorPayments.bankName,
          senderAccountTitle: distributorPayments.senderAccountTitle,
          senderAccountNo: distributorPayments.senderAccountNo,
          ibftTransactionId: distributorPayments.ibftTransactionId,
          transferDate: distributorPayments.transferDate,
          amount: distributorPayments.amount,
          proofFileName: distributorPayments.proofFileName,
          proofMimeType: distributorPayments.proofMimeType,
          proofUrl: distributorPayments.proofUrl,
          status: distributorPayments.status,
          notes: distributorPayments.notes,
          receiptId: distributorPayments.receiptId,
          journalEntryId: distributorPayments.journalEntryId,
          verifiedAt: distributorPayments.verifiedAt,
          rejectionReason: distributorPayments.rejectionReason,
          createdAt: distributorPayments.createdAt,
        })
        .from(distributorPayments)
        .innerJoin(distributors, eq(distributorPayments.distributorId, distributors.id))
        .where(and(...conds))
        .orderBy(desc(distributorPayments.createdAt))
        .limit(100);
      return list;
    });

    res.json(rows);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load payment verification queue.');
  }
});

router.post('/portal/distributor/payments/:id/verify', requirePermission('recovery', 'approve'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    if (tenant.roleCode === 'DISTRIBUTOR' && !tenant.isSuperAdmin) {
      throw new HttpError(403, 'Forbidden: Distributors cannot verify or approve their own payments.');
    }

    const schema = z.object({
      action: z.enum(['APPROVE', 'REJECT']),
      verificationNotes: z.string().max(400).optional(),
      rejectionReason: z.string().max(400).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    if (d.action === 'REJECT' && (!d.rejectionReason || d.rejectionReason.trim().length < 3)) {
      return res.status(400).json({ error: 'Rejection reason is required when rejecting an IBFT proof.' });
    }

    const result = await withTenantTx(tenant, async (tx) => {
      const [payment] = await tx
        .select()
        .from(distributorPayments)
        .where(and(eq(distributorPayments.id, String(req.params.id)), eq(distributorPayments.companyId, tenant.companyId)))
        .for('update');
      if (!payment) throw new HttpError(404, 'Payment record not found.');
      assertBranchAccess(tenant, payment.branchId, 'payment verification');

      if (payment.status !== 'PENDING_VERIFICATION') {
        throw new HttpError(409, `Payment ${payment.paymentNumber} has already been processed (${payment.status}).`);
      }

      const [dist] = await tx
        .select()
        .from(distributors)
        .where(and(eq(distributors.id, payment.distributorId), eq(distributors.companyId, tenant.companyId)))
        .for('update');
      if (!dist) throw new HttpError(404, 'Distributor not found.');

      if (d.action === 'REJECT') {
        const [rejected] = await tx
          .update(distributorPayments)
          .set({
            status: 'REJECTED',
            verifiedBy: tenant.userId,
            verifiedAt: new Date(),
            rejectionReason: d.rejectionReason!.trim(),
            verificationNotes: d.verificationNotes?.trim() || null,
            updatedAt: new Date(),
          })
          .where(eq(distributorPayments.id, payment.id))
          .returning();

        await tx.insert(notifications).values({
          companyId: tenant.companyId,
          category: 'PAYMENT',
          severity: 'WARNING',
          title: `IBFT Proof Rejected (${payment.paymentNumber})`,
          message: `IBFT TID ${payment.ibftTransactionId} for Rs. ${Number(payment.amount).toLocaleString()} was rejected: ${d.rejectionReason}`,
          entityType: 'DISTRIBUTOR',
          entityId: dist.id,
        });

        return { payment: rejected };
      }

      const settled = await applyDistributorPaymentReceipt(tx, {
        companyId: tenant.companyId,
        branchId: payment.branchId,
        distributor: dist,
        depositAccountId: payment.depositAccountId,
        amount: Number(payment.amount),
        paymentMethod: 'BANK_TRANSFER',
        receiptDate: payment.transferDate,
        referenceNo: payment.ibftTransactionId || payment.paymentNumber,
        notes: `Verified IBFT (${payment.bankName || 'Bank'}) TID ${payment.ibftTransactionId}`,
        invoiceIds: payment.invoiceIds,
        idempotencyKey: `IBFT-VER-${payment.id}`,
        actorUserId: tenant.userId,
        actorName: tenant.fullName,
      });

      const [verified] = await tx
        .update(distributorPayments)
        .set({
          status: 'VERIFIED',
          receiptId: settled.receipt.id,
          journalEntryId: settled.journalEntry.id,
          verifiedBy: tenant.userId,
          verifiedAt: new Date(),
          verificationNotes: d.verificationNotes?.trim() || 'Bank statement matched and verified',
          updatedAt: new Date(),
        })
        .where(eq(distributorPayments.id, payment.id))
        .returning();

      await tx.insert(notifications).values({
        companyId: tenant.companyId,
        category: 'PAYMENT',
        severity: 'INFO',
        title: `IBFT Payment Verified (${payment.paymentNumber})`,
        message: `Rs. ${Number(payment.amount).toLocaleString()} credited to ${dist.businessName} (Receipt ${settled.receipt.receiptNumber}).`,
        entityType: 'DISTRIBUTOR',
        entityId: dist.id,
      });

      return { payment: verified, receipt: settled.receipt, journalEntry: settled.journalEntry, newBalance: settled.newBalance };
    });

    await writeAuditLog({
      tenant,
      entityType: 'DISTRIBUTOR_PAYMENT',
      entityId: result.payment.id,
      action: `VERIFY_IBFT_${d.action}`,
      newValues: { status: result.payment.status },
    });

    res.json(result);
  } catch (error) {
    sendRouteError(res, error, 'Failed to verify payment.');
  }
});

// ============================================================================
// 7. DISTRIBUTOR SCHEME CLAIMS
// ============================================================================
router.post('/portal/distributor/scheme-claims', requirePermission('claims', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      distributorId: z.string().uuid(),
      tradeSchemeId: z.string().uuid(),
      salesInvoiceId: z.string().uuid().optional().nullable(),
      preferredSettlementMode: z.enum(['CREDIT_NOTE', 'REPLACEMENT_GOODS', 'BANK_CASH_REFUND']).default('CREDIT_NOTE'),
      reason: z.string().min(4).max(500),
      description: z.string().max(1000).optional(),
      idempotencyKey: z.string().min(6),
      items: z
        .array(
          z.object({
            productId: z.string().uuid(),
            unitId: z.string().uuid().optional(),
            claimedQty: z.coerce.number().positive(),
            conditionNotes: z.string().max(250).optional(),
          })
        )
        .min(1),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    assertDistributorAccess(tenant, d.distributorId);

    const result = await withTenantTx(tenant, async (tx) => {
      const existing = await tx
        .select()
        .from(claims)
        .where(and(eq(claims.companyId, tenant.companyId), eq(claims.idempotencyKey, d.idempotencyKey)))
        .limit(1);
      if (existing.length > 0) return { deduplicated: true, claim: existing[0] };

      const dist = await assertCompanyRecord<any>(tx, distributors, d.distributorId, tenant.companyId, 'Distributor');
      assertBranchAccess(tenant, dist.branchId, 'distributor scheme claim');

      const claimDate = todayIsoPKT();
      const scheme = await assertCompanyRecord<any>(tx, tradeSchemes, d.tradeSchemeId, tenant.companyId, 'Trade scheme');
      if (scheme.status !== 'APPROVED') {
        throw new HttpError(400, 'Selected trade scheme is not active/approved.');
      }
      if (String(scheme.startDate) > claimDate || String(scheme.endDate) < claimDate) {
        throw new HttpError(400, `Trade scheme ${scheme.schemeCode} is outside its active validity window (${scheme.startDate} to ${scheme.endDate}).`);
      }
      if (scheme.partyScope && !['ALL', 'DISTRIBUTOR', 'TERRITORY'].includes(scheme.partyScope)) {
        throw new HttpError(403, `Trade scheme ${scheme.schemeCode} is not eligible for distributor claims.`);
      }
      if (scheme.branchId && scheme.branchId !== dist.branchId) {
        throw new HttpError(403, 'Selected scheme does not apply to this distributor branch.');
      }
      if (scheme.distributorId && scheme.distributorId !== dist.id) {
        throw new HttpError(403, 'Selected scheme is not eligible for this distributor.');
      }
      if (scheme.territoryId && dist.territoryId && scheme.territoryId !== dist.territoryId) {
        throw new HttpError(403, 'Selected scheme does not apply to this distributor territory.');
      }

      if (d.salesInvoiceId) {
        const inv = await assertCompanyRecord<any>(tx, salesInvoices, d.salesInvoiceId, tenant.companyId, 'Sales invoice');
        if (inv.distributorId !== dist.id) {
          throw new HttpError(403, 'Referenced invoice does not belong to this distributor.');
        }
      }

      let totalClaimQtyBase = 0;
      let totalClaimAmount = 0;
      const preparedItems: any[] = [];

      for (const item of d.items) {
        const prod = await assertCompanyRecord<any>(tx, products, item.productId, tenant.companyId, 'Product');
        const unitId = item.unitId || prod.baseUnitId;
        const qtyBase = await convertToBaseUnits(tx, tenant.companyId, prod.id, unitId, item.claimedQty);
        const unitPrice = Number(prod.distributorPrice);
        const lineAmount = round2(qtyBase * unitPrice);
        totalClaimQtyBase += qtyBase;
        totalClaimAmount = round2(totalClaimAmount + lineAmount);
        preparedItems.push({
          productId: prod.id,
          unitId,
          claimedQty: item.claimedQty,
          claimedQtyBase: qtyBase,
          unitPrice,
          claimedAmount: lineAmount,
          conditionNotes: item.conditionNotes || `Scheme ${scheme.schemeCode} claim`,
        });
      }

      if (scheme.budgetAmount && Number(scheme.budgetAmount) > 0) {
        const remainingBudget = round2(Math.max(0, Number(scheme.budgetAmount) - Number(scheme.utilizedBudget || 0)));
        if (totalClaimAmount > remainingBudget + 0.01) {
          throw new HttpError(
            400,
            `Claim amount Rs. ${totalClaimAmount.toLocaleString()} exceeds remaining scheme budget Rs. ${remainingBudget.toLocaleString()}.`
          );
        }
      }

      const [created] = await tx
        .insert(claims)
        .values({
          companyId: tenant.companyId,
          branchId: dist.branchId,
          claimNumber: `SCH-CLM-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`,
          claimType: 'PROMOTIONAL_SCHEME',
          partyType: 'DISTRIBUTOR',
          distributorId: dist.id,
          invoiceSource: d.salesInvoiceId ? 'PRIMARY_INVOICE' : 'NONE',
          salesInvoiceId: d.salesInvoiceId ?? null,
          tradeSchemeId: scheme.id,
          claimDate,
          reason: d.reason,
          description: d.description ?? `Distributor portal claim under scheme ${scheme.schemeCode} (${scheme.name})`,
          claimedQtyBase: totalClaimQtyBase.toFixed(3),
          claimedAmount: totalClaimAmount.toFixed(2),
          remainingAmount: totalClaimAmount.toFixed(2),
          status: 'REGISTERED',
          preferredSettlementMode: d.preferredSettlementMode,
          idempotencyKey: d.idempotencyKey,
          createdBy: tenant.userId,
        })
        .returning();

      for (const pi of preparedItems) {
        await tx.insert(claimItems).values({
          claimId: created.id,
          companyId: tenant.companyId,
          productId: pi.productId,
          unitId: pi.unitId,
          claimedQty: pi.claimedQty.toFixed(3),
          claimedQtyBase: pi.claimedQtyBase.toFixed(3),
          unitPrice: pi.unitPrice.toFixed(4),
          claimedAmount: pi.claimedAmount.toFixed(2),
          disposition: 'NO_STOCK_MOVEMENT',
          conditionNotes: pi.conditionNotes,
        });
      }

      await tx.insert(claimHistory).values({
        claimId: created.id,
        companyId: tenant.companyId,
        action: 'REGISTERED',
        fromStatus: null,
        toStatus: 'REGISTERED',
        notes: `Submitted via Distributor Portal for scheme ${scheme.schemeCode}`,
        actorId: tenant.userId,
        actorName: tenant.fullName,
      });

      return { deduplicated: false, claim: created };
    });

    await writeAuditLog({
      tenant,
      entityType: 'CLAIM',
      entityId: result.claim.id,
      action: 'PORTAL_SCHEME_CLAIM',
      newValues: { claimNumber: result.claim.claimNumber, claimedAmount: result.claim.claimedAmount },
    });

    res.status(result.deduplicated ? 200 : 201).json(result);
  } catch (error) {
    sendRouteError(res, error, 'Failed to submit distributor scheme claim.');
  }
});

// ============================================================================
// 8. DISTRIBUTOR RETURN REQUESTS (Pending Inspection — Never Self-Approved)
// ============================================================================
router.get('/portal/distributor/return-batches', requirePermission('returns', 'view'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const requestedDistId = req.query.distributorId as string | undefined;

    const batches = await withTenantTx(tenant, async (tx) => {
      const { activeDist } = await resolveScopedDistributor(tx, tenant, requestedDistId);
      if (!activeDist) return [];

      const invRows = await tx
        .select()
        .from(salesInvoices)
        .where(
          and(
            eq(salesInvoices.companyId, tenant.companyId),
            eq(salesInvoices.distributorId, activeDist.id),
            eq(salesInvoices.status, 'POSTED')
          )
        )
        .orderBy(desc(salesInvoices.invoiceDate));

      if (invRows.length === 0) return [];
      const invIds = invRows.map((i: any) => i.id);
      const invMap = new Map<string, any>(invRows.map((i: any) => [i.id, i]));

      const lines = await tx
        .select({
          salesInvoiceId: salesInvoiceItems.salesInvoiceId,
          productId: salesInvoiceItems.productId,
          sku: products.sku,
          productName: products.name,
          baseUnitId: products.baseUnitId,
          batchId: salesInvoiceItems.batchId,
          batchNumber: stockBatches.batchNumber,
          expiryDate: stockBatches.expiryDate,
          baseQty: salesInvoiceItems.baseQty,
          unitPrice: salesInvoiceItems.unitPrice,
        })
        .from(salesInvoiceItems)
        .innerJoin(products, eq(salesInvoiceItems.productId, products.id))
        .innerJoin(stockBatches, eq(salesInvoiceItems.batchId, stockBatches.id))
        .where(inArray(salesInvoiceItems.salesInvoiceId, invIds));

      return lines.map((l: any) => {
        const inv = invMap.get(l.salesInvoiceId);
        return {
          ...l,
          invoiceNumber: inv?.invoiceNumber || '',
          invoiceDate: inv?.invoiceDate || '',
          warehouseId: inv?.warehouseId || '',
        };
      });
    });

    res.json(batches);
  } catch (error) {
    sendRouteError(res, error, 'Failed to load eligible return batches.');
  }
});

router.post('/portal/distributor/returns', requirePermission('returns', 'create'), async (req: AuthRequest, res) => {
  try {
    const tenant = req.tenant!;
    const schema = z.object({
      distributorId: z.string().uuid(),
      returnType: z.enum(['DISTRIBUTOR_RETURN', 'DAMAGED_CLAIM', 'EXPIRED_CLAIM']).default('DISTRIBUTOR_RETURN'),
      salesInvoiceId: z.string().uuid().optional().nullable(),
      warehouseId: z.string().uuid().optional(),
      disposition: z.enum(['RESTOCK_AVAILABLE', 'QUARANTINE_DAMAGED', 'EXPIRED_SCRAP']).default('QUARANTINE_DAMAGED'),
      reason: z.string().min(4).max(500),
      items: z
        .array(
          z.object({
            productId: z.string().uuid(),
            batchId: z.string().uuid(),
            unitId: z.string().uuid().optional(),
            qty: z.coerce.number().positive(),
          })
        )
        .min(1),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message });
    const d = parsed.data;

    assertDistributorAccess(tenant, d.distributorId);

    const created = await withTenantTx(tenant, async (tx) => {
      const dist = await assertCompanyRecord<any>(tx, distributors, d.distributorId, tenant.companyId, 'Distributor');
      assertBranchAccess(tenant, dist.branchId, 'distributor return request');

      let warehouseId = d.warehouseId || '';
      const invoiceLinesMap = new Map<string, any>();
      const priorReturnedMap = new Map<string, number>();

      if (d.salesInvoiceId) {
        const inv = await assertCompanyRecord<any>(tx, salesInvoices, d.salesInvoiceId, tenant.companyId, 'Sales invoice');
        if (inv.distributorId !== dist.id) {
          throw new HttpError(403, 'Referenced sales invoice does not belong to this distributor.');
        }
        if (inv.status !== 'POSTED') {
          throw new HttpError(400, 'Returns can only reference posted invoices.');
        }
        if (!warehouseId) warehouseId = inv.warehouseId;

        const invItems = await tx
          .select()
          .from(salesInvoiceItems)
          .where(eq(salesInvoiceItems.salesInvoiceId, inv.id));
        for (const l of invItems) {
          invoiceLinesMap.set(`${l.productId}:${l.batchId}`, l);
        }

        const existingReturns = await tx
          .select({
            productId: returnItems.productId,
            batchId: returnItems.batchId,
            qtyBaseUnits: returnItems.qtyBaseUnits,
          })
          .from(returnItems)
          .innerJoin(returns, eq(returnItems.returnId, returns.id))
          .where(
            and(
              eq(returns.companyId, tenant.companyId),
              eq(returns.salesInvoiceId, inv.id),
              inArray(returns.status, ['PENDING', 'APPROVED'])
            )
          );
        for (const er of existingReturns) {
          const k = `${er.productId}:${er.batchId}`;
          priorReturnedMap.set(k, (priorReturnedMap.get(k) || 0) + Number(er.qtyBaseUnits || 0));
        }
      }

      if (!warehouseId) {
        const [wh] = await tx
          .select()
          .from(warehouses)
          .where(and(eq(warehouses.companyId, tenant.companyId), eq(warehouses.branchId, dist.branchId)))
          .limit(1);
        const [fallbackWh] = wh
          ? [wh]
          : await tx.select().from(warehouses).where(eq(warehouses.companyId, tenant.companyId)).limit(1);
        if (!fallbackWh) throw new HttpError(400, 'No receiving warehouse configured.');
        warehouseId = fallbackWh.id;
      } else {
        await assertCompanyRecord(tx, warehouses, warehouseId, tenant.companyId, 'Warehouse');
      }

      let totalAmount = 0;
      const prepared: any[] = [];
      const requestQtyTracker = new Map<string, number>();
      for (const item of d.items) {
        const prod = await assertCompanyRecord<any>(tx, products, item.productId, tenant.companyId, 'Product');
        const batch = await assertCompanyRecord<any>(tx, stockBatches, item.batchId, tenant.companyId, 'Batch');
        if (batch.productId !== prod.id) {
          throw new HttpError(400, `Batch ${batch.batchNumber} does not match SKU ${prod.sku}.`);
        }

        const unitId = item.unitId || prod.baseUnitId;
        const qtyBase = await convertToBaseUnits(tx, tenant.companyId, prod.id, unitId, item.qty);

        let unitAmount = Number(prod.distributorPrice);
        if (d.salesInvoiceId) {
          const key = `${prod.id}:${batch.id}`;
          const invLine = invoiceLinesMap.get(key);
          if (!invLine) {
            throw new HttpError(400, `SKU ${prod.sku} / batch ${batch.batchNumber} was not billed on the referenced invoice.`);
          }
          const alreadyReturned = priorReturnedMap.get(key) || 0;
          const inBatchSoFar = requestQtyTracker.get(key) || 0;
          const cumulativeQty = round2(alreadyReturned + inBatchSoFar + qtyBase);
          if (cumulativeQty > Number(invLine.baseQty) + 0.001) {
            throw new HttpError(
              400,
              `Cumulative return qty (${cumulativeQty}) exceeds invoiced qty (${invLine.baseQty}) for ${prod.sku} (previously claimed: ${alreadyReturned}).`
            );
          }
          requestQtyTracker.set(key, inBatchSoFar + qtyBase);
          unitAmount = Number(invLine.unitPrice);
        }

        const lineTotal = round2(qtyBase * unitAmount);
        totalAmount = round2(totalAmount + lineTotal);
        prepared.push({
          productId: prod.id,
          batchId: batch.id,
          qtyBaseUnits: qtyBase,
          unitAmount,
          lineTotal,
        });
      }

      const [ret] = await tx
        .insert(returns)
        .values({
          companyId: tenant.companyId,
          branchId: dist.branchId,
          warehouseId,
          returnNumber: `DPR-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`,
          returnType: d.returnType,
          salesInvoiceId: d.salesInvoiceId ?? null,
          distributorId: dist.id,
          disposition: d.disposition,
          reason: d.reason,
          totalAmount: totalAmount.toFixed(2),
          status: 'PENDING',
          createdBy: tenant.userId,
        })
        .returning();

      for (const item of prepared) {
        await tx.insert(returnItems).values({
          returnId: ret.id,
          productId: item.productId,
          batchId: item.batchId,
          qtyBaseUnits: item.qtyBaseUnits.toFixed(3),
          unitAmount: item.unitAmount.toFixed(4),
          lineTotal: item.lineTotal.toFixed(2),
        });
      }

      await tx.insert(notifications).values({
        companyId: tenant.companyId,
        category: 'APPROVAL',
        severity: 'INFO',
        title: `Distributor Return Request (${ret.returnNumber})`,
        message: `${dist.businessName} requested return (${d.returnType}) for Rs. ${totalAmount.toLocaleString()}.`,
        entityType: 'RETURN',
        entityId: ret.id,
      });

      return ret;
    });

    await writeAuditLog({
      tenant,
      entityType: 'RETURN',
      entityId: created.id,
      action: 'PORTAL_RETURN_REQUEST',
      newValues: { returnNumber: created.returnNumber, totalAmount: created.totalAmount },
    });

    res.status(201).json(created);
  } catch (error) {
    sendRouteError(res, error, 'Failed to submit distributor return request.');
  }
});

export default router;
