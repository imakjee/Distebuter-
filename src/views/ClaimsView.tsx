import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ClipboardCheck,
  Clock,
  Download,
  ExternalLink,
  Eye,
  FileCheck2,
  FileText,
  Filter,
  Package,
  Paperclip,
  Plus,
  RefreshCw,
  Trash2,
  Upload,
  XCircle,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext.tsx';
import { auth } from '../lib/firebase.ts';
import { apiFetch, exportToCsv } from '../lib/api.ts';
import { formatNumber, formatPKR, formatPKTDate } from '../lib/pk-validators.ts';
import { DataTable, FeedbackBanner, Modal, PageHeader, StatTile, StatusText } from '../components/ErpUi.tsx';

type ClaimsTab = 'register' | 'detail' | 'aging' | 'reports';

const CLAIM_TYPES = [
  { value: 'EXPIRY', label: 'Expiry Claim' },
  { value: 'DAMAGED_GOODS', label: 'Damaged Goods Claim' },
  { value: 'SHORT_SUPPLY', label: 'Short Supply Claim' },
  { value: 'QUALITY_COMPLAINT', label: 'Quality Complaint' },
  { value: 'DISTRIBUTOR_CLAIM', label: 'Distributor Claim' },
  { value: 'RETAILER_CLAIM', label: 'Retailer Claim' },
  { value: 'PROMOTIONAL_SCHEME', label: 'Promotional Scheme Claim' },
  { value: 'PRICING_DIFFERENCE', label: 'Pricing Difference Claim' },
  { value: 'SALES_RETURN', label: 'Sales Return Claim' },
] as const;

const CLAIM_STATUSES = [
  'REGISTERED',
  'VERIFIED',
  'APPROVED',
  'PARTIALLY_SETTLED',
  'SETTLED',
  'REJECTED',
] as const;

const SETTLEMENT_MODES = [
  { value: 'CREDIT_NOTE', label: 'Credit Note (AR / Secondary Ledger)' },
  { value: 'REPLACEMENT_GOODS', label: 'Replacement Goods (FEFO Stock)' },
  { value: 'BANK_CASH_REFUND', label: 'Bank / Cash Refund' },
] as const;

const DISPOSITIONS = [
  { value: 'NO_STOCK_MOVEMENT', label: 'No Physical Stock Return' },
  { value: 'RESTOCK_AVAILABLE', label: 'Restock Available' },
  { value: 'QUARANTINE_DAMAGED', label: 'Quarantine Damaged' },
  { value: 'EXPIRED_SCRAP', label: 'Expired / Scrap' },
] as const;

const ATTACHMENT_CATEGORIES = [
  { value: 'PHOTO_EVIDENCE', label: 'Photo Evidence' },
  { value: 'INVOICE_SCAN', label: 'Invoice Scan' },
  { value: 'DAMAGE_REPORT', label: 'Damage Report' },
  { value: 'LAB_QC', label: 'Lab / QC Report' },
  { value: 'OTHER', label: 'Other Document' },
] as const;

const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'application/pdf', 'text/plain']);

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!ALLOWED_MIME_TYPES.has(file.type.toLowerCase())) {
      reject(new Error('Unsupported file type. Allowed: JPEG, PNG, WebP, PDF, or TXT.'));
      return;
    }
    if (file.size > 1_500_000) {
      reject(new Error(`File "${file.name}" exceeds the 1.5 MB limit.`));
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new Error(`Failed to read file "${file.name}".`));
    reader.readAsDataURL(file);
  });
}

function claimTypeLabel(code: string): string {
  return CLAIM_TYPES.find((t) => t.value === code)?.label || code.replace(/_/g, ' ');
}

export function ClaimsView() {
  const { erpUser, can } = useAuth();

  const [activeTab, setActiveTab] = useState<ClaimsTab>('register');
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; type: 'success' | 'error' } | null>(null);

  // Overview state
  const [overview, setOverview] = useState<any>({
    kpis: {
      totalClaims: 0,
      registeredCount: 0,
      verifiedCount: 0,
      approvedPendingSettleCount: 0,
      settledCount: 0,
      rejectedCount: 0,
      totalClaimedAmount: 0,
      totalApprovedAmount: 0,
      totalSettledAmount: 0,
      totalPendingLiability: 0,
    },
    claims: [],
    agingBuckets: [],
    settlementByMode: [],
    byClaimType: [],
    recentSettlements: [],
    branches: [],
    warehouses: [],
    distributors: [],
    customers: [],
    products: [],
    units: [],
    conversions: [],
    batches: [],
    tradeSchemes: [],
    accounts: [],
  });

  // Filters
  const [filters, setFilters] = useState({
    search: '',
    claimType: '',
    status: '',
    partyType: '',
    from: '',
    to: '',
  });

  // Selected claim detail
  const [selectedClaimId, setSelectedClaimId] = useState<string>('');
  const [claimDetail, setClaimDetail] = useState<any>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);

  // Settlement report state
  const [reportData, setReportData] = useState<any>(null);
  const [loadingReport, setLoadingReport] = useState(false);

  // Attachment preview modal (authenticated Blob URL)
  const [previewFile, setPreviewFile] = useState<{
    url: string;
    mimeType: string;
    fileName: string;
  } | null>(null);

  // Clean up object URL on change/unmount
  useEffect(() => {
    return () => {
      if (previewFile?.url) {
        URL.revokeObjectURL(previewFile.url);
      }
    };
  }, [previewFile]);

  // Register Claim modal state
  const [openRegisterModal, setOpenRegisterModal] = useState(false);
  const [regForm, setRegForm] = useState({
    claimNumber: '',
    claimType: 'DAMAGED_GOODS' as (typeof CLAIM_TYPES)[number]['value'],
    partyType: 'DISTRIBUTOR' as 'DISTRIBUTOR' | 'CUSTOMER',
    distributorId: '',
    customerId: '',
    branchId: '',
    warehouseId: '',
    invoiceSource: 'NONE' as 'PRIMARY_INVOICE' | 'SECONDARY_INVOICE' | 'NONE',
    salesInvoiceId: '',
    secondaryInvoiceId: '',
    tradeSchemeId: '',
    claimDate: new Date().toISOString().slice(0, 10),
    incidentDate: '',
    preferredSettlementMode: 'CREDIT_NOTE' as 'CREDIT_NOTE' | 'REPLACEMENT_GOODS' | 'BANK_CASH_REFUND',
    reason: '',
    description: '',
  });
  const [regItems, setRegItems] = useState<
    Array<{
      productId: string;
      unitId: string;
      batchId: string;
      batchNumber: string;
      expiryDate: string;
      invoicedQtyBase: string;
      claimedQty: string;
      unitPrice: string;
      disposition: string;
      conditionNotes: string;
    }>
  >([
    {
      productId: '',
      unitId: '',
      batchId: '',
      batchNumber: '',
      expiryDate: '',
      invoicedQtyBase: '0',
      claimedQty: '',
      unitPrice: '',
      disposition: 'NO_STOCK_MOVEMENT',
      conditionNotes: '',
    },
  ]);
  const [regAttachments, setRegAttachments] = useState<
    Array<{
      fileName: string;
      mimeType: string;
      attachmentCategory: string;
      dataBase64?: string;
      storageUrl?: string;
      byteSize?: number;
    }>
  >([]);
  const [invoiceCandidates, setInvoiceCandidates] = useState<any[]>([]);
  const [loadingInvoices, setLoadingInvoices] = useState(false);

  // Add attachment form inside detail tab
  const [attForm, setAttForm] = useState({
    attachmentCategory: 'PHOTO_EVIDENCE',
    storageUrl: '',
  });

  // Verify Modal
  const [openVerifyModal, setOpenVerifyModal] = useState(false);
  const [verifyNotes, setVerifyNotes] = useState('');
  const [verifyItems, setVerifyItems] = useState<
    Array<{ claimItemId: string; label: string; claimedQtyBase: number; verifiedQtyBase: string; disposition: string }>
  >([]);

  // Approve Modal
  const [openApproveModal, setOpenApproveModal] = useState(false);
  const [approveNotes, setApproveNotes] = useState('');
  const [approveTotalOverride, setApproveTotalOverride] = useState('');
  const [approveItems, setApproveItems] = useState<
    Array<{
      claimItemId: string;
      label: string;
      claimedAmount: number;
      approvedQtyBase: string;
      approvedAmount: string;
      disposition: string;
    }>
  >([]);

  // Reject Modal
  const [openRejectModal, setOpenRejectModal] = useState(false);
  const [rejectReason, setRejectReason] = useState('');

  // Settle Modal
  const [openSettleModal, setOpenSettleModal] = useState(false);
  const [settleForm, setSettleForm] = useState({
    settlementType: 'CREDIT_NOTE' as 'CREDIT_NOTE' | 'REPLACEMENT_GOODS' | 'BANK_CASH_REFUND',
    settlementDate: new Date().toISOString().slice(0, 10),
    settledAmount: '',
    expenseAccountId: '',
    paymentAccountId: '',
    replacementWarehouseId: '',
    receiveReturnedStock: false,
    returnWarehouseId: '',
    notes: '',
  });
  const [replacementItems, setReplacementItems] = useState<Array<{ productId: string; unitId: string; qty: string }>>([]);
  const [returnStockItems, setReturnStockItems] = useState<
    Array<{ productId: string; batchNumber: string; expiryDate: string; qtyBaseUnits: string; disposition: string }>
  >([]);

  const loadOverview = useCallback(async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams();
      if (filters.claimType) qs.set('claimType', filters.claimType);
      if (filters.status) qs.set('status', filters.status);
      if (filters.partyType) qs.set('partyType', filters.partyType);
      if (filters.from) qs.set('from', filters.from);
      if (filters.to) qs.set('to', filters.to);
      if (filters.search.trim()) qs.set('search', filters.search.trim());
      const res = await apiFetch(`/api/v1/claims/overview?${qs.toString()}`);
      setOverview(res);
    } catch (err: any) {
      setFeedback({ text: err.message || 'Failed to load claims overview.', type: 'error' });
    } finally {
      setLoading(false);
    }
  }, [filters]);

  const loadClaimDetail = useCallback(async (id: string) => {
    if (!id) return;
    setLoadingDetail(true);
    try {
      const data = await apiFetch(`/api/v1/claims/${id}`);
      setClaimDetail(data);
    } catch (err: any) {
      setFeedback({ text: err.message || 'Failed to load claim detail.', type: 'error' });
    } finally {
      setLoadingDetail(false);
    }
  }, []);

  const loadSettlementReport = useCallback(async () => {
    setLoadingReport(true);
    try {
      const qs = new URLSearchParams();
      if (filters.from) qs.set('from', filters.from);
      if (filters.to) qs.set('to', filters.to);
      if (filters.claimType) qs.set('claimType', filters.claimType);
      const data = await apiFetch(`/api/v1/claims/reports/aging-settlement?${qs.toString()}`);
      setReportData(data);
    } catch (err: any) {
      setFeedback({ text: err.message || 'Failed to load settlement report.', type: 'error' });
    } finally {
      setLoadingReport(false);
    }
  }, [filters.from, filters.to, filters.claimType]);

  useEffect(() => {
    loadOverview();
  }, [loadOverview]);

  useEffect(() => {
    if (selectedClaimId) {
      loadClaimDetail(selectedClaimId);
    }
  }, [selectedClaimId, loadClaimDetail]);

  useEffect(() => {
    if (activeTab === 'reports' || activeTab === 'aging') {
      loadSettlementReport();
    }
  }, [activeTab, loadSettlementReport]);

  // Invoice lookup when modal opens or party / invoice source changes
  useEffect(() => {
    if (!openRegisterModal || regForm.invoiceSource === 'NONE') {
      setInvoiceCandidates([]);
      return;
    }
    let cancelled = false;
    (async () => {
      setLoadingInvoices(true);
      try {
        const qs = new URLSearchParams({
          partyType: regForm.partyType,
          invoiceSource: regForm.invoiceSource,
        });
        if (regForm.distributorId) qs.set('distributorId', regForm.distributorId);
        if (regForm.customerId) qs.set('customerId', regForm.customerId);
        const rows = await apiFetch(`/api/v1/claims/lookup-invoices?${qs.toString()}`);
        if (!cancelled) setInvoiceCandidates(rows || []);
      } catch {
        if (!cancelled) setInvoiceCandidates([]);
      } finally {
        if (!cancelled) setLoadingInvoices(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [openRegisterModal, regForm.invoiceSource, regForm.partyType, regForm.distributorId, regForm.customerId]);

  const productUnitsMap = useMemo(() => {
    const map = new Map<string, any[]>();
    const unitMap = new Map<string, any>((overview.units || []).map((u: any) => [u.id, u]));
    for (const p of overview.products || []) {
      const list: any[] = [];
      const base = unitMap.get(p.baseUnitId);
      if (base) list.push(base);
      for (const c of (overview.conversions || []).filter((x: any) => x.productId === p.id)) {
        const u = unitMap.get(c.fromUnitId);
        if (u && !list.some((existing) => existing.id === u.id)) list.push(u);
      }
      map.set(p.id, list);
    }
    return map;
  }, [overview.products, overview.units, overview.conversions]);

  const openClaimInspect = (id: string) => {
    setSelectedClaimId(id);
    setActiveTab('detail');
  };

  const resetAndOpenRegister = () => {
    const defaultDist = erpUser?.distributorId || overview.distributors?.[0]?.id || '';
    const defaultBr = erpUser?.branchId || overview.branches?.[0]?.id || '';
    const defaultWh = overview.warehouses?.[0]?.id || '';
    setRegForm({
      claimNumber: '',
      claimType: 'DAMAGED_GOODS',
      partyType: 'DISTRIBUTOR',
      distributorId: defaultDist,
      customerId: overview.customers?.[0]?.id || '',
      branchId: defaultBr,
      warehouseId: defaultWh,
      invoiceSource: 'NONE',
      salesInvoiceId: '',
      secondaryInvoiceId: '',
      tradeSchemeId: '',
      claimDate: new Date().toISOString().slice(0, 10),
      incidentDate: '',
      preferredSettlementMode: 'CREDIT_NOTE',
      reason: '',
      description: '',
    });
    setRegItems([
      {
        productId: overview.products?.[0]?.id || '',
        unitId: overview.products?.[0]?.baseUnitId || '',
        batchId: '',
        batchNumber: '',
        expiryDate: '',
        invoicedQtyBase: '0',
        claimedQty: '',
        unitPrice: String(overview.products?.[0]?.tradePrice || ''),
        disposition: 'NO_STOCK_MOVEMENT',
        conditionNotes: '',
      },
    ]);
    setRegAttachments([]);
    setOpenRegisterModal(true);
  };

  const applyInvoiceToItems = (invoiceId: string) => {
    const inv = invoiceCandidates.find((x) => x.id === invoiceId);
    if (!inv || !inv.items || inv.items.length === 0) return;
    const mapped = inv.items.map((it: any) => {
      const prod = (overview.products || []).find((p: any) => p.id === it.productId);
      const qtyVal = Number(it.quantity || it.qty || 1);
      const baseVal = Number(it.baseUnitsQty || qtyVal);
      const price = Number(it.unitPrice || prod?.tradePrice || 0);
      return {
        productId: it.productId,
        unitId: it.unitId || prod?.baseUnitId || '',
        batchId: it.batchId || '',
        batchNumber: it.batchNumber || '',
        expiryDate: it.expiryDate || '',
        invoicedQtyBase: String(baseVal),
        claimedQty: String(qtyVal),
        unitPrice: String(price),
        disposition:
          regForm.claimType === 'EXPIRY'
            ? 'EXPIRED_SCRAP'
            : regForm.claimType === 'DAMAGED_GOODS'
              ? 'QUARANTINE_DAMAGED'
              : regForm.claimType === 'SALES_RETURN'
                ? 'RESTOCK_AVAILABLE'
                : 'NO_STOCK_MOVEMENT',
        conditionNotes: '',
      };
    });
    setRegItems(mapped);
  };

  const handleRegFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    if (files.length === 0) return;
    try {
      const added: typeof regAttachments = [];
      for (const f of files.slice(0, 5 - regAttachments.length)) {
        const b64 = await readFileAsBase64(f);
        added.push({
          fileName: f.name,
          mimeType: f.type.toLowerCase(),
          attachmentCategory: 'PHOTO_EVIDENCE',
          dataBase64: b64,
          byteSize: f.size,
        });
      }
      setRegAttachments((prev) => [...prev, ...added].slice(0, 5));
    } catch (err: any) {
      setFeedback({ text: err.message || 'Invalid attachment selected.', type: 'error' });
    } finally {
      e.target.value = '';
    }
  };

  const handleRegisterSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setFeedback(null);
    try {
      const payload: any = {
        claimType: regForm.claimType,
        partyType: regForm.partyType,
        branchId: regForm.branchId || undefined,
        warehouseId: regForm.warehouseId || undefined,
        invoiceSource: regForm.invoiceSource,
        claimDate: regForm.claimDate,
        incidentDate: regForm.incidentDate || undefined,
        preferredSettlementMode: regForm.preferredSettlementMode,
        reason: regForm.reason.trim(),
        description: regForm.description.trim() || undefined,
        idempotencyKey: crypto.randomUUID(),
        items: regItems
          .filter((it) => it.productId && Number(it.claimedQty) > 0 && Number(it.unitPrice) > 0)
          .map((it) => ({
            productId: it.productId,
            unitId: it.unitId || undefined,
            batchId: it.batchId || undefined,
            batchNumber: it.batchNumber.trim() || undefined,
            expiryDate: it.expiryDate || undefined,
            invoicedQtyBase: Number(it.invoicedQtyBase || 0),
            claimedQty: Number(it.claimedQty),
            unitPrice: Number(it.unitPrice),
            disposition: it.disposition,
            conditionNotes: it.conditionNotes.trim() || undefined,
          })),
        attachments: regAttachments.map((a) => ({
          fileName: a.fileName,
          mimeType: a.mimeType,
          attachmentCategory: a.attachmentCategory,
          dataBase64: a.dataBase64,
          storageUrl: a.storageUrl,
        })),
      };

      if (regForm.claimNumber.trim()) payload.claimNumber = regForm.claimNumber.trim().toUpperCase();
      if (regForm.partyType === 'DISTRIBUTOR') {
        payload.distributorId = regForm.distributorId;
      } else {
        payload.customerId = regForm.customerId;
      }
      if (regForm.invoiceSource === 'PRIMARY_INVOICE' && regForm.salesInvoiceId) {
        payload.salesInvoiceId = regForm.salesInvoiceId;
      }
      if (regForm.invoiceSource === 'SECONDARY_INVOICE' && regForm.secondaryInvoiceId) {
        payload.secondaryInvoiceId = regForm.secondaryInvoiceId;
      }
      if (regForm.tradeSchemeId) {
        payload.tradeSchemeId = regForm.tradeSchemeId;
      }

      if (payload.items.length === 0) {
        throw new Error('Add at least one valid product line with quantity and unit price.');
      }

      const created = await apiFetch('/api/v1/claims', {
        method: 'POST',
        body: JSON.stringify(payload),
      });

      setOpenRegisterModal(false);
      setFeedback({ text: `Claim ${created.claimNumber} registered successfully.`, type: 'success' });
      await loadOverview();
      setSelectedClaimId(created.id);
      setActiveTab('detail');
    } catch (err: any) {
      setFeedback({ text: err.message || 'Failed to register claim.', type: 'error' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleUploadAttachment = async (file: File) => {
    if (!claimDetail?.claim?.id || submitting) return;
    setSubmitting(true);
    setFeedback(null);
    try {
      const b64 = await readFileAsBase64(file);
      await apiFetch(`/api/v1/claims/${claimDetail.claim.id}/attachments`, {
        method: 'POST',
        body: JSON.stringify({
          fileName: file.name,
          mimeType: file.type.toLowerCase(),
          attachmentCategory: attForm.attachmentCategory,
          dataBase64: b64,
        }),
      });
      setFeedback({ text: `Attachment "${file.name}" uploaded.`, type: 'success' });
      await loadClaimDetail(claimDetail.claim.id);
      await loadOverview();
    } catch (err: any) {
      setFeedback({ text: err.message || 'Attachment upload failed.', type: 'error' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleAttachUrl = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!claimDetail?.claim?.id || submitting || !attForm.storageUrl.trim()) return;
    setSubmitting(true);
    setFeedback(null);
    try {
      await apiFetch(`/api/v1/claims/${claimDetail.claim.id}/attachments`, {
        method: 'POST',
        body: JSON.stringify({
          fileName: 'external_document_link',
          mimeType: 'application/pdf',
          attachmentCategory: attForm.attachmentCategory,
          storageUrl: attForm.storageUrl.trim(),
        }),
      });
      setAttForm((prev) => ({ ...prev, storageUrl: '' }));
      setFeedback({ text: 'Document link attached to claim.', type: 'success' });
      await loadClaimDetail(claimDetail.claim.id);
    } catch (err: any) {
      setFeedback({ text: err.message || 'Failed to attach document link.', type: 'error' });
    } finally {
      setSubmitting(false);
    }
  };

  const openAuthenticatedAttachment = async (att: any, downloadOnly: boolean) => {
    try {
      if (att.storageUrl && !att.downloadPath?.startsWith('/api/')) {
        window.open(att.storageUrl, '_blank', 'noopener,noreferrer');
        return;
      }
      const user = auth.currentUser;
      if (!user) throw new Error('Please sign in first.');
      const token = await user.getIdToken();
      const headers = new Headers();
      headers.set('Authorization', `Bearer ${token}`);
      if (erpUser?.companyId) headers.set('x-company-id', erpUser.companyId);
      if (erpUser?.branchId) headers.set('x-branch-id', erpUser.branchId);
      const res = await fetch(att.downloadPath, { headers });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || 'Failed to load attachment.');
      }
      const cType = res.headers.get('content-type') || '';
      if (cType.includes('application/json')) {
        const json = await res.json();
        if (json.url) window.open(json.url, '_blank', 'noopener,noreferrer');
        return;
      }
      const blob = await res.blob();
      const blobUrl = URL.createObjectURL(blob);
      if (downloadOnly || att.mimeType === 'text/plain' || att.mimeType === 'application/pdf') {
        const a = document.createElement('a');
        a.href = blobUrl;
        a.download = att.fileName;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(blobUrl), 5000);
      } else {
        if (previewFile?.url) URL.revokeObjectURL(previewFile.url);
        setPreviewFile({ url: blobUrl, mimeType: att.mimeType, fileName: att.fileName });
      }
    } catch (err: any) {
      setFeedback({ text: err.message || 'Unable to open attachment.', type: 'error' });
    }
  };

  const startVerifyModal = () => {
    if (!claimDetail?.claim) return;
    setVerifyNotes('Physical inspection & invoice verification completed.');
    setVerifyItems(
      (claimDetail.items || []).map((it: any) => ({
        claimItemId: it.id,
        label: `${it.sku} — ${it.productName}`,
        claimedQtyBase: Number(it.claimedQtyBase),
        verifiedQtyBase: String(it.claimedQtyBase),
        disposition: it.disposition || 'NO_STOCK_MOVEMENT',
      }))
    );
    setOpenVerifyModal(true);
  };

  const handleVerifySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!claimDetail?.claim?.id || submitting) return;
    setSubmitting(true);
    setFeedback(null);
    try {
      await apiFetch(`/api/v1/claims/${claimDetail.claim.id}/verify`, {
        method: 'POST',
        body: JSON.stringify({
          verificationNotes: verifyNotes.trim(),
          items: verifyItems.map((it) => ({
            claimItemId: it.claimItemId,
            verifiedQtyBase: Number(it.verifiedQtyBase),
            disposition: it.disposition,
          })),
        }),
      });
      setOpenVerifyModal(false);
      setFeedback({ text: `Claim ${claimDetail.claim.claimNumber} verified.`, type: 'success' });
      await Promise.all([loadClaimDetail(claimDetail.claim.id), loadOverview()]);
    } catch (err: any) {
      setFeedback({ text: err.message || 'Claim verification failed.', type: 'error' });
    } finally {
      setSubmitting(false);
    }
  };

  const startApproveModal = () => {
    if (!claimDetail?.claim) return;
    setApproveNotes('Approved per policy & verified evidence.');
    setApproveTotalOverride('');
    setApproveItems(
      (claimDetail.items || []).map((it: any) => {
        const baseQ = Number(it.verifiedQtyBase) > 0 ? Number(it.verifiedQtyBase) : Number(it.claimedQtyBase);
        const ratio = Number(it.claimedQtyBase) > 0 ? baseQ / Number(it.claimedQtyBase) : 1;
        const estAmt = Math.round(Number(it.claimedAmount) * ratio * 100) / 100;
        return {
          claimItemId: it.id,
          label: `${it.sku} — ${it.productName}`,
          claimedAmount: Number(it.claimedAmount),
          approvedQtyBase: String(baseQ),
          approvedAmount: String(estAmt),
          disposition: it.disposition || 'NO_STOCK_MOVEMENT',
        };
      })
    );
    setOpenApproveModal(true);
  };

  const handleApproveSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!claimDetail?.claim?.id || submitting) return;
    setSubmitting(true);
    setFeedback(null);
    try {
      const payload: any = {
        approvalNotes: approveNotes.trim() || undefined,
        items: approveItems.map((it) => ({
          claimItemId: it.claimItemId,
          approvedQtyBase: Number(it.approvedQtyBase),
          approvedAmount: Number(it.approvedAmount),
          disposition: it.disposition,
        })),
      };
      if (approveTotalOverride.trim()) {
        payload.approvedAmount = Number(approveTotalOverride);
      }
      await apiFetch(`/api/v1/claims/${claimDetail.claim.id}/approve`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      setOpenApproveModal(false);
      setFeedback({ text: `Claim ${claimDetail.claim.claimNumber} approved for settlement.`, type: 'success' });
      await Promise.all([loadClaimDetail(claimDetail.claim.id), loadOverview()]);
    } catch (err: any) {
      setFeedback({ text: err.message || 'Claim approval failed.', type: 'error' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleRejectSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!claimDetail?.claim?.id || submitting) return;
    setSubmitting(true);
    setFeedback(null);
    try {
      await apiFetch(`/api/v1/claims/${claimDetail.claim.id}/reject`, {
        method: 'POST',
        body: JSON.stringify({ rejectedReason: rejectReason.trim() }),
      });
      setOpenRejectModal(false);
      setRejectReason('');
      setFeedback({ text: `Claim ${claimDetail.claim.claimNumber} rejected.`, type: 'success' });
      await Promise.all([loadClaimDetail(claimDetail.claim.id), loadOverview()]);
    } catch (err: any) {
      setFeedback({ text: err.message || 'Claim rejection failed.', type: 'error' });
    } finally {
      setSubmitting(false);
    }
  };

  const startSettleModal = () => {
    if (!claimDetail?.claim) return;
    const c = claimDetail.claim;
    const rem = Number(c.remainingAmount || 0);
    const defaultWh = c.warehouseId || overview.warehouses?.[0]?.id || '';
    const defaultPayAcc = (overview.accounts || []).find((a: any) => a.accountType === 'ASSET')?.id || '';
    setSettleForm({
      settlementType: c.preferredSettlementMode || 'CREDIT_NOTE',
      settlementDate: new Date().toISOString().slice(0, 10),
      settledAmount: rem.toFixed(2),
      expenseAccountId: '',
      paymentAccountId: defaultPayAcc,
      replacementWarehouseId: defaultWh,
      receiveReturnedStock: false,
      returnWarehouseId: defaultWh,
      notes: '',
    });
    setReplacementItems(
      (claimDetail.items || []).map((it: any) => ({
        productId: it.productId,
        unitId: it.unitId,
        qty: String(Number(it.approvedQtyBase) > 0 ? Number(it.approvedQtyBase) : Number(it.claimedQty)),
      }))
    );
    setReturnStockItems(
      (claimDetail.items || []).map((it: any) => ({
        productId: it.productId,
        batchNumber: it.batchNumber || `CLM-RET-${c.claimNumber.slice(-4)}`,
        expiryDate: it.expiryDate || '',
        qtyBaseUnits: String(Number(it.approvedQtyBase) > 0 ? Number(it.approvedQtyBase) : Number(it.claimedQtyBase)),
        disposition:
          it.disposition && it.disposition !== 'NO_STOCK_MOVEMENT' ? it.disposition : 'QUARANTINE_DAMAGED',
      }))
    );
    setOpenSettleModal(true);
  };

  const handleSettleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!claimDetail?.claim?.id || submitting) return;
    setSubmitting(true);
    setFeedback(null);
    try {
      const payload: any = {
        settlementType: settleForm.settlementType,
        settlementDate: settleForm.settlementDate,
        settledAmount: Number(settleForm.settledAmount),
        expenseAccountId: settleForm.expenseAccountId || undefined,
        notes: settleForm.notes.trim() || undefined,
        idempotencyKey: crypto.randomUUID(),
      };
      if (settleForm.settlementType === 'BANK_CASH_REFUND') {
        payload.paymentAccountId = settleForm.paymentAccountId || undefined;
      }
      if (settleForm.settlementType === 'REPLACEMENT_GOODS') {
        payload.replacementWarehouseId = settleForm.replacementWarehouseId;
        payload.replacementItems = replacementItems
          .filter((r) => r.productId && Number(r.qty) > 0)
          .map((r) => ({ productId: r.productId, unitId: r.unitId || undefined, qty: Number(r.qty) }));
      }
      if (settleForm.receiveReturnedStock) {
        payload.receiveReturnedStock = true;
        payload.returnWarehouseId = settleForm.returnWarehouseId;
        payload.returnStockItems = returnStockItems
          .filter((r) => r.productId && r.batchNumber.trim() && Number(r.qtyBaseUnits) > 0)
          .map((r) => ({
            productId: r.productId,
            batchNumber: r.batchNumber.trim(),
            expiryDate: r.expiryDate || undefined,
            qtyBaseUnits: Number(r.qtyBaseUnits),
            disposition: r.disposition,
          }));
      }

      const res = await apiFetch(`/api/v1/claims/${claimDetail.claim.id}/settle`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });

      setOpenSettleModal(false);
      const cnPart = res.settlement?.creditNoteNumber ? ` (${res.settlement.creditNoteNumber})` : '';
      setFeedback({
        text: `Settlement ${res.settlement?.settlementNumber || ''}${cnPart} posted. Claim status: ${res.claim?.status}.`,
        type: 'success',
      });
      await Promise.all([loadClaimDetail(claimDetail.claim.id), loadOverview()]);
    } catch (err: any) {
      setFeedback({ text: err.message || 'Claim settlement failed.', type: 'error' });
    } finally {
      setSubmitting(false);
    }
  };

  const kpis = overview.kpis || {};
  const canCreate = can('claims', 'create');
  const canVerify = can('claims', 'edit');
  const canApprove = can('claims', 'approve');
  const canReject = can('claims', 'reject');
  const canExport = can('claims', 'export');

  const claimRows = overview.claims || [];

  return (
    <div className="space-y-5">
      <PageHeader
        title="Enterprise Claims & Settlement Management"
        subtitle="Expiry, damage, short-supply, promotional scheme & return claims with FEFO replacement stock, credit notes & GL posting"
        primaryAction={canCreate ? { label: 'Register Claim', onClick: resetAndOpenRegister } : undefined}
        exportData={
          canExport && claimRows.length > 0
            ? claimRows.map((c: any) => ({
                ClaimNumber: c.claimNumber,
                ClaimType: c.claimType,
                PartyType: c.partyType,
                PartyName: c.partyName,
                InvoiceNumber: c.invoiceNumber || '',
                ClaimDate: c.claimDate,
                Status: c.status,
                AgingBucket: c.agingBucket,
                ClaimedAmount: c.claimedAmount,
                ApprovedAmount: c.approvedAmount,
                SettledAmount: c.settledAmount,
                RemainingAmount: c.remainingAmount,
              }))
            : undefined
        }
        exportFilename="claims_register"
        onPrint
      />

      <FeedbackBanner
        message={feedback?.text || null}
        type={feedback?.type || 'success'}
        onDismiss={() => setFeedback(null)}
      />

      {/* KPI Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <StatTile
          label="Total Claims Filed"
          value={formatNumber(kpis.totalClaims || 0)}
          meta={`${kpis.registeredCount || 0} registered · ${kpis.verifiedCount || 0} verified`}
        />
        <StatTile
          label="Ready for Settlement"
          value={formatNumber(kpis.approvedPendingSettleCount || 0)}
          meta={`Approved value ${formatPKR(kpis.totalApprovedAmount || 0)}`}
          tone="amber"
        />
        <StatTile
          label="Open Claim Exposure"
          value={formatPKR(kpis.totalPendingLiability || 0)}
          meta={`Claimed total ${formatPKR(kpis.totalClaimedAmount || 0)}`}
          tone="crimson"
        />
        <StatTile
          label="Total Settled Value"
          value={formatPKR(kpis.totalSettledAmount || 0)}
          meta={`${kpis.settledCount || 0} settled · ${kpis.rejectedCount || 0} rejected`}
          tone="emerald"
        />
      </div>

      {/* Navigation Tabs */}
      <div className="border-b border-slate-200 flex items-center gap-1 overflow-x-auto no-print">
        {(
          [
            { key: 'register', label: 'Claims Register' },
            { key: 'detail', label: claimDetail?.claim ? `Claim Detail (${claimDetail.claim.claimNumber})` : 'Claim Detail & Settlement' },
            { key: 'aging', label: 'Claim Aging & Exposure' },
            { key: 'reports', label: 'Settlement Reports' },
          ] as { key: ClaimsTab; label: string }[]
        ).map((t) => (
          <button
            key={t.key}
            type="button"
            onClick={() => setActiveTab(t.key)}
            className={`px-4 py-2.5 text-xs font-medium border-b-2 transition-colors whitespace-nowrap shrink-0 ${
              activeTab === t.key
                ? 'border-[#14532D] text-[#14532D] font-semibold'
                : 'border-transparent text-slate-600 hover:text-slate-900'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* TAB 1: CLAIMS REGISTER */}
      {activeTab === 'register' && (
        <div className="space-y-4">
          {/* Filter Bar */}
          <div className="bg-white border border-slate-200 rounded-lg p-3.5 flex flex-wrap items-end gap-3 no-print">
            <div className="flex-1 min-w-[180px]">
              <label className="block text-[11px] font-medium text-slate-600 mb-1">Search Claim / Party / Invoice</label>
              <input
                type="text"
                value={filters.search}
                onChange={(e) => setFilters((f) => ({ ...f, search: e.target.value }))}
                placeholder="CLM-..., distributor, invoice #..."
                className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-md"
              />
            </div>
            <div className="w-44">
              <label className="block text-[11px] font-medium text-slate-600 mb-1">Claim Type</label>
              <select
                value={filters.claimType}
                onChange={(e) => setFilters((f) => ({ ...f, claimType: e.target.value }))}
                className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-md bg-white"
              >
                <option value="">All Claim Types</option>
                {CLAIM_TYPES.map((t) => (
                  <option key={t.value} value={t.value}>
                    {t.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="w-40">
              <label className="block text-[11px] font-medium text-slate-600 mb-1">Status</label>
              <select
                value={filters.status}
                onChange={(e) => setFilters((f) => ({ ...f, status: e.target.value }))}
                className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-md bg-white"
              >
                <option value="">All Statuses</option>
                {CLAIM_STATUSES.map((s) => (
                  <option key={s} value={s}>
                    {s.replace(/_/g, ' ')}
                  </option>
                ))}
              </select>
            </div>
            <div className="w-36">
              <label className="block text-[11px] font-medium text-slate-600 mb-1">Party Type</label>
              <select
                value={filters.partyType}
                onChange={(e) => setFilters((f) => ({ ...f, partyType: e.target.value }))}
                className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-md bg-white"
              >
                <option value="">All Parties</option>
                <option value="DISTRIBUTOR">Distributor</option>
                <option value="CUSTOMER">Customer / Retailer</option>
              </select>
            </div>
            <div className="w-36">
              <label className="block text-[11px] font-medium text-slate-600 mb-1">From</label>
              <input
                type="date"
                value={filters.from}
                onChange={(e) => setFilters((f) => ({ ...f, from: e.target.value }))}
                className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-md"
              />
            </div>
            <div className="w-36">
              <label className="block text-[11px] font-medium text-slate-600 mb-1">To</label>
              <input
                type="date"
                value={filters.to}
                onChange={(e) => setFilters((f) => ({ ...f, to: e.target.value }))}
                className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-md"
              />
            </div>
            <button
              type="button"
              onClick={() => setFilters({ search: '', claimType: '', status: '', partyType: '', from: '', to: '' })}
              className="px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-300 rounded-md hover:bg-slate-50 whitespace-nowrap shrink-0"
            >
              Reset
            </button>
            <button
              type="button"
              onClick={loadOverview}
              className="px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-300 rounded-md hover:bg-slate-50 inline-flex items-center gap-1 whitespace-nowrap shrink-0"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Refresh
            </button>
          </div>

          {loading ? (
            <div className="bg-white border border-slate-200 rounded-lg p-10 text-center text-xs text-slate-500">
              Loading claims register...
            </div>
          ) : (
            <DataTable
              rows={claimRows}
              pageSize={12}
              emptyMessage="No claims match the current filters. Register a new claim to get started."
              columns={[
                {
                  key: 'claimNumber',
                  header: 'Claim Ref #',
                  render: (r: any) => (
                    <div>
                      <button
                        type="button"
                        onClick={() => openClaimInspect(r.id)}
                        className="font-semibold text-[#14532D] hover:underline font-mono-num"
                      >
                        {r.claimNumber}
                      </button>
                      <div className="text-[11px] text-slate-500">{formatPKTDate(r.claimDate)}</div>
                    </div>
                  ),
                },
                {
                  key: 'claimType',
                  header: 'Type & Source',
                  render: (r: any) => (
                    <div>
                      <div className="font-medium text-slate-900">{claimTypeLabel(r.claimType)}</div>
                      <div className="text-[11px] text-slate-500">
                        {r.invoiceNumber ? `Inv: ${r.invoiceNumber}` : r.schemeName || 'Standalone claim'}
                      </div>
                    </div>
                  ),
                },
                {
                  key: 'partyName',
                  header: 'Party & Branch',
                  render: (r: any) => (
                    <div>
                      <div className="font-medium text-slate-900">{r.partyName}</div>
                      <div className="text-[11px] text-slate-500">
                        {r.partyType} · {r.branchName}
                      </div>
                    </div>
                  ),
                },
                {
                  key: 'agingBucket',
                  header: 'Age',
                  render: (r: any) => (
                    <span className="tabular-nums text-slate-700">
                      {r.agingBucket === 'Closed' ? 'Closed' : `${r.ageDays}d (${r.agingBucket})`}
                    </span>
                  ),
                },
                {
                  key: 'claimedAmount',
                  header: 'Claimed',
                  align: 'right',
                  render: (r: any) => <span className="tabular-nums">{formatPKR(r.claimedAmount)}</span>,
                },
                {
                  key: 'approvedAmount',
                  header: 'Approved',
                  align: 'right',
                  render: (r: any) => (
                    <span className="tabular-nums">
                      {Number(r.approvedAmount) > 0 ? formatPKR(r.approvedAmount) : '—'}
                    </span>
                  ),
                },
                {
                  key: 'remainingAmount',
                  header: 'Remaining',
                  align: 'right',
                  render: (r: any) => (
                    <span className="tabular-nums font-medium">
                      {r.status === 'APPROVED' || r.status === 'PARTIALLY_SETTLED'
                        ? formatPKR(r.remainingAmount)
                        : r.status === 'SETTLED'
                          ? formatPKR(0)
                          : '—'}
                    </span>
                  ),
                },
                {
                  key: 'status',
                  header: 'Status',
                  render: (r: any) => <StatusText status={r.status} />,
                },
                {
                  key: 'actions',
                  header: 'Action',
                  align: 'right',
                  render: (r: any) => (
                    <button
                      type="button"
                      onClick={() => openClaimInspect(r.id)}
                      className="px-2.5 py-1 text-[11px] font-medium text-[#14532D] border border-[#14532D]/30 rounded hover:bg-[#14532D]/5 whitespace-nowrap shrink-0"
                    >
                      Inspect ({r.attachmentCount || 0} files)
                    </button>
                  ),
                },
              ]}
            />
          )}
        </div>
      )}

      {/* TAB 2: CLAIM DETAIL, ATTACHMENTS, HISTORY & SETTLEMENT */}
      {activeTab === 'detail' && (
        <div className="space-y-5">
          {!selectedClaimId ? (
            <div className="bg-white border border-slate-200 rounded-lg p-10 text-center text-xs text-slate-500">
              Select a claim from the Claims Register tab to inspect line items, attachments, audit history, and settlements.
            </div>
          ) : loadingDetail ? (
            <div className="bg-white border border-slate-200 rounded-lg p-10 text-center text-xs text-slate-500">
              Loading claim detail...
            </div>
          ) : claimDetail?.claim ? (
            <>
              {/* Claim Summary Card & Workflow Buttons */}
              <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
                <div className="flex flex-col lg:flex-row lg:items-start lg:justify-between gap-4 border-b border-slate-200 pb-4">
                  <div>
                    <div className="text-xs font-medium text-slate-500">
                      {claimTypeLabel(claimDetail.claim.claimType)} · {claimDetail.claim.partyType}
                    </div>
                    <h2 className="text-lg font-semibold text-slate-900 mt-0.5 font-mono-num">
                      {claimDetail.claim.claimNumber}
                    </h2>
                    <div className="text-xs text-slate-600 mt-1">
                      Party: <span className="font-medium text-slate-900">{claimDetail.claim.partyName}</span>
                      {claimDetail.claim.invoiceNumber && (
                        <>
                          {' · '}Original Invoice:{' '}
                          <span className="font-medium text-slate-900">
                            {claimDetail.claim.invoiceNumber} ({claimDetail.claim.invoiceSource.replace(/_/g, ' ')})
                          </span>
                        </>
                      )}
                      {claimDetail.claim.schemeName && (
                        <>
                          {' · '}Scheme: <span className="font-medium text-slate-900">{claimDetail.claim.schemeName}</span>
                        </>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 no-print">
                    <span className="px-2.5 py-1 text-xs border border-slate-200 rounded-md bg-slate-50">
                      Status: <StatusText status={claimDetail.claim.status} />
                    </span>

                    {canVerify && claimDetail.claim.status === 'REGISTERED' && (
                      <button
                        type="button"
                        onClick={startVerifyModal}
                        disabled={submitting}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-amber-800 bg-amber-50 border border-amber-300 rounded-md hover:bg-amber-100 whitespace-nowrap shrink-0"
                      >
                        <ClipboardCheck className="w-3.5 h-3.5" />
                        Verify Claim
                      </button>
                    )}

                    {canApprove &&
                      (claimDetail.claim.status === 'REGISTERED' || claimDetail.claim.status === 'VERIFIED') && (
                        <button
                          type="button"
                          onClick={startApproveModal}
                          disabled={submitting}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-[#14532D] rounded-md hover:bg-[#0F3F22] whitespace-nowrap shrink-0"
                        >
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          Approve Claim
                        </button>
                      )}

                    {canReject &&
                      (claimDetail.claim.status === 'REGISTERED' || claimDetail.claim.status === 'VERIFIED') && (
                        <button
                          type="button"
                          onClick={() => setOpenRejectModal(true)}
                          disabled={submitting}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-red-700 bg-red-50 border border-red-200 rounded-md hover:bg-red-100 whitespace-nowrap shrink-0"
                        >
                          <XCircle className="w-3.5 h-3.5" />
                          Reject
                        </button>
                      )}

                    {canApprove &&
                      (claimDetail.claim.status === 'APPROVED' || claimDetail.claim.status === 'PARTIALLY_SETTLED') && (
                        <button
                          type="button"
                          onClick={startSettleModal}
                          disabled={submitting}
                          className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-white bg-[#059669] rounded-md hover:bg-[#047857] whitespace-nowrap shrink-0"
                        >
                          <FileCheck2 className="w-3.5 h-3.5" />
                          Settle Claim
                        </button>
                      )}
                  </div>
                </div>

                {/* Amounts & Reason Grid */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 text-xs">
                  <div>
                    <div className="text-slate-500">Claimed Amount</div>
                    <div className="font-semibold text-slate-900 font-mono-num mt-0.5">
                      {formatPKR(claimDetail.claim.claimedAmount)}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">Verified Amount</div>
                    <div className="font-semibold text-slate-900 font-mono-num mt-0.5">
                      {Number(claimDetail.claim.verifiedAmount) > 0
                        ? formatPKR(claimDetail.claim.verifiedAmount)
                        : 'Pending verification'}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">Approved Amount</div>
                    <div className="font-semibold text-slate-900 font-mono-num mt-0.5">
                      {formatPKR(claimDetail.claim.approvedAmount)}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">Settled / Remaining</div>
                    <div className="font-semibold text-[#059669] font-mono-num mt-0.5">
                      {formatPKR(claimDetail.claim.settledAmount)} /{' '}
                      <span className="text-amber-700">{formatPKR(claimDetail.claim.remainingAmount)}</span>
                    </div>
                  </div>
                </div>

                <div className="text-xs text-slate-700 bg-slate-50 border border-slate-200 rounded-md p-3 space-y-1">
                  <div>
                    <span className="font-semibold text-slate-900">Reason: </span>
                    {claimDetail.claim.reason}
                  </div>
                  {claimDetail.claim.description && (
                    <div className="text-slate-600">{claimDetail.claim.description}</div>
                  )}
                  {claimDetail.claim.rejectedReason && (
                    <div className="text-red-700 font-medium">Rejection Reason: {claimDetail.claim.rejectedReason}</div>
                  )}
                </div>
              </div>

              {/* Claim Items Table */}
              <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between">
                  <h3 className="text-xs font-semibold text-slate-900">Product & Batch Claim Lines</h3>
                  <span className="text-[11px] text-slate-500 tabular-nums">
                    {(claimDetail.items || []).length} line items
                  </span>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold text-slate-600">
                        <th className="py-2.5 px-3">Product</th>
                        <th className="py-2.5 px-3">Batch / Expiry</th>
                        <th className="py-2.5 px-3 text-right">Claimed Qty</th>
                        <th className="py-2.5 px-3 text-right">Verified Base</th>
                        <th className="py-2.5 px-3 text-right">Approved Base</th>
                        <th className="py-2.5 px-3 text-right">Claimed (PKR)</th>
                        <th className="py-2.5 px-3 text-right">Settled (PKR)</th>
                        <th className="py-2.5 px-3">Disposition</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {(claimDetail.items || []).map((it: any) => (
                        <tr key={it.id}>
                          <td className="py-2.5 px-3">
                            <div className="font-medium text-slate-900">{it.productName}</div>
                            <div className="text-[11px] text-slate-500">{it.sku}</div>
                          </td>
                          <td className="py-2.5 px-3">
                            <div className="font-mono-num">{it.batchNumber || '—'}</div>
                            <div className="text-[11px] text-slate-500">
                              {it.expiryDate ? `Exp: ${formatPKTDate(it.expiryDate)}` : 'No expiry'}
                            </div>
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono-num">
                            {formatNumber(it.claimedQty, 2)} {it.unitCode}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono-num">
                            {formatNumber(it.verifiedQtyBase, 2)}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono-num">
                            {formatNumber(it.approvedQtyBase, 2)}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono-num">{formatPKR(it.claimedAmount)}</td>
                          <td className="py-2.5 px-3 text-right font-mono-num">{formatPKR(it.settledAmount)}</td>
                          <td className="py-2.5 px-3 text-slate-700">{it.disposition.replace(/_/g, ' ')}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Evidence Attachments & Settlements Grid */}
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
                {/* Attachments */}
                <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-3">
                  <div className="flex items-center justify-between border-b border-slate-200 pb-2.5">
                    <h3 className="text-xs font-semibold text-slate-900 flex items-center gap-1.5">
                      <Paperclip className="w-3.5 h-3.5 text-slate-500" />
                      Photo & Document Attachments
                    </h3>
                    <span className="text-[11px] text-slate-500 tabular-nums">
                      {(claimDetail.attachments || []).length} files
                    </span>
                  </div>

                  {canCreate && claimDetail.claim.status !== 'REJECTED' && (
                    <div className="space-y-2 pb-2 border-b border-slate-100 no-print">
                      <div className="flex flex-wrap items-center gap-2">
                        <select
                          value={attForm.attachmentCategory}
                          onChange={(e) => setAttForm((f) => ({ ...f, attachmentCategory: e.target.value }))}
                          className="px-2 py-1.5 text-xs border border-slate-300 rounded-md bg-white"
                        >
                          {ATTACHMENT_CATEGORIES.map((c) => (
                            <option key={c.value} value={c.value}>
                              {c.label}
                            </option>
                          ))}
                        </select>
                        <label className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#14532D] border border-[#14532D]/40 rounded-md hover:bg-[#14532D]/5 cursor-pointer whitespace-nowrap shrink-0">
                          <Upload className="w-3.5 h-3.5" />
                          Upload File (1.5MB max)
                          <input
                            type="file"
                            accept="image/jpeg,image/png,image/webp,application/pdf,text/plain"
                            className="hidden"
                            disabled={submitting}
                            onChange={(e) => {
                              const f = e.target.files?.[0];
                              if (f) handleUploadAttachment(f);
                              e.target.value = '';
                            }}
                          />
                        </label>
                      </div>
                      <form onSubmit={handleAttachUrl} className="flex items-center gap-2">
                        <input
                          type="url"
                          value={attForm.storageUrl}
                          onChange={(e) => setAttForm((f) => ({ ...f, storageUrl: e.target.value }))}
                          placeholder="Or attach https:// document link..."
                          className="flex-1 px-2.5 py-1.5 text-xs border border-slate-300 rounded-md"
                        />
                        <button
                          type="submit"
                          disabled={submitting || !attForm.storageUrl.trim()}
                          className="px-3 py-1.5 text-xs font-medium bg-slate-900 text-white rounded-md disabled:opacity-40 whitespace-nowrap shrink-0"
                        >
                          Attach URL
                        </button>
                      </form>
                    </div>
                  )}

                  {(claimDetail.attachments || []).length === 0 ? (
                    <div className="text-xs text-slate-500 py-4 text-center">No evidence attachments uploaded yet.</div>
                  ) : (
                    <div className="divide-y divide-slate-100">
                      {(claimDetail.attachments || []).map((a: any) => (
                        <div key={a.id} className="py-2 flex items-center justify-between gap-2 text-xs">
                          <div className="min-w-0">
                            <div className="font-medium text-slate-900 truncate">{a.fileName}</div>
                            <div className="text-[11px] text-slate-500">
                              {a.attachmentCategory.replace(/_/g, ' ')} · {a.mimeType}
                              {a.fileSizeBytes ? ` · ${Math.round(a.fileSizeBytes / 1024)} KB` : ''}
                            </div>
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0 no-print">
                            {a.mimeType?.startsWith('image/') && (
                              <button
                                type="button"
                                onClick={() => openAuthenticatedAttachment(a, false)}
                                className="px-2 py-1 text-[11px] border border-slate-200 rounded hover:bg-slate-50 inline-flex items-center gap-1"
                              >
                                <Eye className="w-3 h-3" />
                                View
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => openAuthenticatedAttachment(a, true)}
                              className="px-2 py-1 text-[11px] border border-slate-200 rounded hover:bg-slate-50 inline-flex items-center gap-1"
                            >
                              {a.storageUrl ? <ExternalLink className="w-3 h-3" /> : <Download className="w-3 h-3" />}
                              {a.storageUrl ? 'Open' : 'Download'}
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Settlement Ledger */}
                <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-3">
                  <div className="flex items-center justify-between border-b border-slate-200 pb-2.5">
                    <h3 className="text-xs font-semibold text-slate-900 flex items-center gap-1.5">
                      <FileCheck2 className="w-3.5 h-3.5 text-[#059669]" />
                      Settlement Transactions
                    </h3>
                    <span className="text-[11px] text-slate-500 tabular-nums">
                      {(claimDetail.settlements || []).length} posted
                    </span>
                  </div>

                  {(claimDetail.settlements || []).length === 0 ? (
                    <div className="text-xs text-slate-500 py-4 text-center">
                      No settlements posted yet. Approve claim to settle via Credit Note, Replacement Goods, or Refund.
                    </div>
                  ) : (
                    <div className="divide-y divide-slate-100">
                      {(claimDetail.settlements || []).map((s: any) => (
                        <div key={s.id} className="py-2.5 text-xs space-y-1">
                          <div className="flex items-center justify-between">
                            <span className="font-semibold text-slate-900 font-mono-num">{s.settlementNumber}</span>
                            <span className="font-semibold text-[#059669] font-mono-num">{formatPKR(s.settledAmount)}</span>
                          </div>
                          <div className="text-[11px] text-slate-600">
                            {s.settlementType.replace(/_/g, ' ')} · {formatPKTDate(s.settlementDate)}
                            {s.creditNoteNumber && ` · Credit Note: ${s.creditNoteNumber}`}
                            {Number(s.replacementQtyBase) > 0 &&
                              ` · Replacement Qty: ${formatNumber(s.replacementQtyBase, 2)} (COGS ${formatPKR(s.replacementCogs)})`}
                          </div>
                          {s.notes && <div className="text-[11px] text-slate-500">{s.notes}</div>}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* Chronological Audit History */}
              <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-3">
                <div className="flex items-center justify-between border-b border-slate-200 pb-2.5">
                  <h3 className="text-xs font-semibold text-slate-900 flex items-center gap-1.5">
                    <Clock className="w-3.5 h-3.5 text-slate-500" />
                    Claim Audit Trail & History
                  </h3>
                  <span className="text-[11px] text-slate-500 tabular-nums">
                    {(claimDetail.history || []).length} events
                  </span>
                </div>
                <div className="divide-y divide-slate-100 text-xs">
                  {(claimDetail.history || []).map((h: any) => (
                    <div key={h.id} className="py-2 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1">
                      <div>
                        <span className="font-semibold text-slate-900">{h.action.replace(/_/g, ' ')}</span>
                        {h.fromStatus && h.toStatus && h.fromStatus !== h.toStatus && (
                          <span className="text-slate-500">
                            {' '}
                            ({h.fromStatus} → {h.toStatus})
                          </span>
                        )}
                        <div className="text-slate-600 mt-0.5">{h.notes}</div>
                      </div>
                      <div className="text-[11px] text-slate-500 text-right shrink-0">
                        <div>{h.actorName || 'System'}</div>
                        <div>{formatPKTDate(h.createdAt)}</div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </>
          ) : null}
        </div>
      )}

      {/* TAB 3: CLAIM AGING & EXPOSURE ANALYTICS */}
      {activeTab === 'aging' && (
        <div className="space-y-5">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-200">
                <h3 className="text-xs font-semibold text-slate-900">Open Claim Aging Buckets</h3>
              </div>
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold text-slate-600">
                    <th className="py-2.5 px-3">Aging Window</th>
                    <th className="py-2.5 px-3 text-right">Open Claims</th>
                    <th className="py-2.5 px-3 text-right">Exposure (PKR)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {(overview.agingBuckets || []).map((b: any) => (
                    <tr key={b.bucket}>
                      <td className="py-2.5 px-3 font-medium text-slate-900">{b.bucket}</td>
                      <td className="py-2.5 px-3 text-right font-mono-num">{formatNumber(b.count)}</td>
                      <td className="py-2.5 px-3 text-right font-mono-num font-medium">{formatPKR(b.exposureAmount)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-200">
                <h3 className="text-xs font-semibold text-slate-900">Exposure by Claim Type</h3>
              </div>
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold text-slate-600">
                    <th className="py-2.5 px-3">Claim Type</th>
                    <th className="py-2.5 px-3 text-right">Count</th>
                    <th className="py-2.5 px-3 text-right">Claimed</th>
                    <th className="py-2.5 px-3 text-right">Settled</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {(overview.byClaimType || []).length === 0 ? (
                    <tr>
                      <td colSpan={4} className="py-6 text-center text-slate-500">
                        No claim activity recorded.
                      </td>
                    </tr>
                  ) : (
                    (overview.byClaimType || []).map((t: any) => (
                      <tr key={t.claimType}>
                        <td className="py-2.5 px-3 font-medium text-slate-900">{claimTypeLabel(t.claimType)}</td>
                        <td className="py-2.5 px-3 text-right font-mono-num">{formatNumber(t.count)}</td>
                        <td className="py-2.5 px-3 text-right font-mono-num">{formatPKR(t.claimed)}</td>
                        <td className="py-2.5 px-3 text-right font-mono-num">{formatPKR(t.settled)}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          <DataTable
            rows={reportData?.openClaims || []}
            pageSize={10}
            emptyMessage="No open claims currently pending verification, approval, or settlement."
            columns={[
              {
                key: 'claimNumber',
                header: 'Claim #',
                render: (r: any) => (
                  <button
                    type="button"
                    onClick={() => openClaimInspect(r.id)}
                    className="font-semibold text-[#14532D] hover:underline font-mono-num"
                  >
                    {r.claimNumber}
                  </button>
                ),
              },
              { key: 'claimType', header: 'Type', render: (r: any) => claimTypeLabel(r.claimType) },
              { key: 'partyName', header: 'Party', render: (r: any) => r.partyName },
              { key: 'agingBucket', header: 'Aging', render: (r: any) => `${r.ageDays}d (${r.agingBucket})` },
              { key: 'status', header: 'Status', render: (r: any) => <StatusText status={r.status} /> },
              {
                key: 'exposureAmount',
                header: 'Exposure (PKR)',
                align: 'right',
                render: (r: any) => <span className="font-semibold tabular-nums">{formatPKR(r.exposureAmount)}</span>,
              },
            ]}
          />
        </div>
      )}

      {/* TAB 4: SETTLEMENT REPORTS */}
      {activeTab === 'reports' && (
        <div className="space-y-5">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {(overview.settlementByMode || []).map((m: any) => (
              <StatTile
                key={m.mode}
                label={m.mode.replace(/_/g, ' ')}
                value={formatPKR(m.totalAmount)}
                meta={`${m.count} settlements${
                  Number(m.totalReplacementQty) > 0 ? ` · ${formatNumber(m.totalReplacementQty, 2)} base units` : ''
                }`}
              />
            ))}
          </div>

          <div className="flex items-center justify-between">
            <div className="text-xs text-slate-600">
              {reportData?.totals
                ? `${reportData.totals.settledCount} settlements · Total settled ${formatPKR(reportData.totals.totalSettledValue)} · Replacement COGS ${formatPKR(reportData.totals.totalReplacementCogs)}`
                : 'Settlement Transaction Register'}
            </div>
            {canExport && (reportData?.settlements || []).length > 0 && (
              <button
                type="button"
                onClick={() =>
                  exportToCsv(
                    'claim_settlements_report',
                    (reportData?.settlements || []).map((s: any) => ({
                      SettlementNumber: s.settlementNumber,
                      ClaimNumber: s.claimNumber,
                      ClaimType: s.claimType,
                      PartyName: s.partyName,
                      SettlementType: s.settlementType,
                      SettlementDate: s.settlementDate,
                      CreditNoteNumber: s.creditNoteNumber || '',
                      SettledAmount: s.settledAmount,
                      ReplacementQtyBase: s.replacementQtyBase,
                      ReplacementCogs: s.replacementCogs,
                    }))
                  )
                }
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 whitespace-nowrap shrink-0"
              >
                <Download className="w-3.5 h-3.5" />
                Export Settlement CSV
              </button>
            )}
          </div>

          {loadingReport ? (
            <div className="bg-white border border-slate-200 rounded-lg p-10 text-center text-xs text-slate-500">
              Generating settlement report...
            </div>
          ) : (
            <DataTable
              rows={reportData?.settlements || []}
              pageSize={12}
              emptyMessage="No claim settlements posted for the selected criteria."
              columns={[
                {
                  key: 'settlementNumber',
                  header: 'Settlement #',
                  render: (r: any) => <span className="font-semibold font-mono-num">{r.settlementNumber}</span>,
                },
                {
                  key: 'claimNumber',
                  header: 'Claim #',
                  render: (r: any) => (
                    <button
                      type="button"
                      onClick={() => openClaimInspect(r.claimId)}
                      className="font-medium text-[#14532D] hover:underline font-mono-num"
                    >
                      {r.claimNumber}
                    </button>
                  ),
                },
                { key: 'partyName', header: 'Party', render: (r: any) => r.partyName },
                {
                  key: 'settlementType',
                  header: 'Mode / Ref',
                  render: (r: any) => (
                    <div>
                      <div>{r.settlementType.replace(/_/g, ' ')}</div>
                      {r.creditNoteNumber && <div className="text-[11px] text-slate-500">{r.creditNoteNumber}</div>}
                    </div>
                  ),
                },
                {
                  key: 'settlementDate',
                  header: 'Date',
                  render: (r: any) => formatPKTDate(r.settlementDate),
                },
                {
                  key: 'replacementQtyBase',
                  header: 'Rep. Qty',
                  align: 'right',
                  render: (r: any) =>
                    Number(r.replacementQtyBase) > 0 ? formatNumber(r.replacementQtyBase, 2) : '—',
                },
                {
                  key: 'settledAmount',
                  header: 'Settled (PKR)',
                  align: 'right',
                  render: (r: any) => <span className="font-semibold text-[#059669]">{formatPKR(r.settledAmount)}</span>,
                },
              ]}
            />
          )}
        </div>
      )}

      {/* MODAL 1: REGISTER NEW CLAIM */}
      <Modal open={openRegisterModal} title="Register New Claim" onClose={() => setOpenRegisterModal(false)}>
        <form onSubmit={handleRegisterSubmit} className="space-y-4 text-xs">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block font-medium text-slate-700 mb-1">Claim Type *</label>
              <select
                value={regForm.claimType}
                onChange={(e) => {
                  const val = e.target.value as any;
                  setRegForm((f) => ({
                    ...f,
                    claimType: val,
                    partyType: val === 'RETAILER_CLAIM' ? 'CUSTOMER' : val === 'DISTRIBUTOR_CLAIM' ? 'DISTRIBUTOR' : f.partyType,
                    invoiceSource:
                      val === 'SALES_RETURN' || val === 'SHORT_SUPPLY' || val === 'PRICING_DIFFERENCE'
                        ? f.invoiceSource === 'NONE'
                          ? 'PRIMARY_INVOICE'
                          : f.invoiceSource
                        : f.invoiceSource,
                  }));
                }}
                className="w-full px-2.5 py-2 border border-slate-300 rounded-md bg-white"
              >
                {CLAIM_TYPES.map((t) => (
                  <option key={t.value} value={t.value}>
                    {t.label}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">Claim Ref # (Optional Auto-Generated)</label>
              <input
                type="text"
                value={regForm.claimNumber}
                onChange={(e) => setRegForm((f) => ({ ...f, claimNumber: e.target.value }))}
                placeholder="Auto-generated if blank"
                className="w-full px-2.5 py-2 border border-slate-300 rounded-md"
              />
            </div>

            <div>
              <label className="block font-medium text-slate-700 mb-1">Party Type *</label>
              <select
                value={regForm.partyType}
                onChange={(e) =>
                  setRegForm((f) => ({
                    ...f,
                    partyType: e.target.value as any,
                    salesInvoiceId: '',
                    secondaryInvoiceId: '',
                  }))
                }
                className="w-full px-2.5 py-2 border border-slate-300 rounded-md bg-white"
              >
                <option value="DISTRIBUTOR">Distributor</option>
                <option value="CUSTOMER">Retailer / Customer</option>
              </select>
            </div>

            {regForm.partyType === 'DISTRIBUTOR' ? (
              <div>
                <label className="block font-medium text-slate-700 mb-1">Distributor *</label>
                <select
                  required
                  value={regForm.distributorId}
                  onChange={(e) => setRegForm((f) => ({ ...f, distributorId: e.target.value, salesInvoiceId: '' }))}
                  className="w-full px-2.5 py-2 border border-slate-300 rounded-md bg-white"
                >
                  <option value="">Select Distributor...</option>
                  {(overview.distributors || []).map((d: any) => (
                    <option key={d.id} value={d.id}>
                      {d.code} — {d.businessName}
                    </option>
                  ))}
                </select>
              </div>
            ) : (
              <div>
                <label className="block font-medium text-slate-700 mb-1">Customer / Retailer *</label>
                <select
                  required
                  value={regForm.customerId}
                  onChange={(e) => setRegForm((f) => ({ ...f, customerId: e.target.value, salesInvoiceId: '', secondaryInvoiceId: '' }))}
                  className="w-full px-2.5 py-2 border border-slate-300 rounded-md bg-white"
                >
                  <option value="">Select Customer / Retailer...</option>
                  {(overview.customers || []).map((c: any) => (
                    <option key={c.id} value={c.id}>
                      {c.code} — {c.shopName}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div>
              <label className="block font-medium text-slate-700 mb-1">Branch *</label>
              <select
                required
                value={regForm.branchId}
                onChange={(e) => setRegForm((f) => ({ ...f, branchId: e.target.value }))}
                className="w-full px-2.5 py-2 border border-slate-300 rounded-md bg-white"
              >
                <option value="">Select Branch...</option>
                {(overview.branches || []).map((b: any) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block font-medium text-slate-700 mb-1">Preferred Settlement Mode</label>
              <select
                value={regForm.preferredSettlementMode}
                onChange={(e) => setRegForm((f) => ({ ...f, preferredSettlementMode: e.target.value as any }))}
                className="w-full px-2.5 py-2 border border-slate-300 rounded-md bg-white"
              >
                {SETTLEMENT_MODES.map((m) => (
                  <option key={m.value} value={m.value}>
                    {m.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Original Invoice Linkage */}
          <div className="border border-slate-200 rounded-md p-3 bg-slate-50/70 space-y-2.5">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block font-medium text-slate-700 mb-1">
                  Original Invoice Source
                  {(regForm.claimType === 'SALES_RETURN' ||
                    regForm.claimType === 'SHORT_SUPPLY' ||
                    regForm.claimType === 'PRICING_DIFFERENCE') && <span className="text-red-600"> (Required)</span>}
                </label>
                <select
                  value={regForm.invoiceSource}
                  onChange={(e) =>
                    setRegForm((f) => ({
                      ...f,
                      invoiceSource: e.target.value as any,
                      salesInvoiceId: '',
                      secondaryInvoiceId: '',
                    }))
                  }
                  className="w-full px-2.5 py-2 border border-slate-300 rounded-md bg-white"
                >
                  <option value="NONE">No Linked Invoice</option>
                  <option value="PRIMARY_INVOICE">Company Primary Invoice</option>
                  <option value="SECONDARY_INVOICE">Distributor Secondary Invoice</option>
                </select>
              </div>

              {regForm.invoiceSource !== 'NONE' && (
                <div>
                  <label className="block font-medium text-slate-700 mb-1">
                    Select Original Invoice {loadingInvoices ? '(Loading...)' : ''}
                  </label>
                  <select
                    value={
                      regForm.invoiceSource === 'PRIMARY_INVOICE' ? regForm.salesInvoiceId : regForm.secondaryInvoiceId
                    }
                    onChange={(e) => {
                      const val = e.target.value;
                      setRegForm((f) =>
                        f.invoiceSource === 'PRIMARY_INVOICE'
                          ? { ...f, salesInvoiceId: val }
                          : { ...f, secondaryInvoiceId: val }
                      );
                      if (val) applyInvoiceToItems(val);
                    }}
                    className="w-full px-2.5 py-2 border border-slate-300 rounded-md bg-white"
                  >
                    <option value="">Choose invoice to link & auto-fill...</option>
                    {invoiceCandidates.map((inv: any) => (
                      <option key={inv.id} value={inv.id}>
                        {inv.invoiceNumber} — {formatPKTDate(inv.invoiceDate)} ({formatPKR(inv.netTotal)})
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </div>

            {regForm.claimType === 'PROMOTIONAL_SCHEME' && (
              <div>
                <label className="block font-medium text-slate-700 mb-1">Promotional Trade Scheme *</label>
                <select
                  required
                  value={regForm.tradeSchemeId}
                  onChange={(e) => setRegForm((f) => ({ ...f, tradeSchemeId: e.target.value }))}
                  className="w-full px-2.5 py-2 border border-slate-300 rounded-md bg-white"
                >
                  <option value="">Select Trade Scheme...</option>
                  {(overview.tradeSchemes || []).map((s: any) => (
                    <option key={s.id} value={s.id}>
                      {s.schemeCode} — {s.name}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="block font-medium text-slate-700 mb-1">Claim Date *</label>
              <input
                type="date"
                required
                value={regForm.claimDate}
                onChange={(e) => setRegForm((f) => ({ ...f, claimDate: e.target.value }))}
                className="w-full px-2.5 py-2 border border-slate-300 rounded-md"
              />
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">Incident Date</label>
              <input
                type="date"
                value={regForm.incidentDate}
                onChange={(e) => setRegForm((f) => ({ ...f, incidentDate: e.target.value }))}
                className="w-full px-2.5 py-2 border border-slate-300 rounded-md"
              />
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">Default Warehouse</label>
              <select
                value={regForm.warehouseId}
                onChange={(e) => setRegForm((f) => ({ ...f, warehouseId: e.target.value }))}
                className="w-full px-2.5 py-2 border border-slate-300 rounded-md bg-white"
              >
                <option value="">Optional...</option>
                {(overview.warehouses || []).map((w: any) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Line Items */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-slate-800">Product & Batch Lines *</span>
              <button
                type="button"
                onClick={() =>
                  setRegItems((prev) => [
                    ...prev,
                    {
                      productId: overview.products?.[0]?.id || '',
                      unitId: overview.products?.[0]?.baseUnitId || '',
                      batchId: '',
                      batchNumber: '',
                      expiryDate: '',
                      invoicedQtyBase: '0',
                      claimedQty: '',
                      unitPrice: String(overview.products?.[0]?.tradePrice || ''),
                      disposition: 'NO_STOCK_MOVEMENT',
                      conditionNotes: '',
                    },
                  ])
                }
                className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium text-[#14532D] border border-[#14532D]/30 rounded hover:bg-[#14532D]/5"
              >
                <Plus className="w-3 h-3" />
                Add Line
              </button>
            </div>

            {regItems.map((it, idx) => {
              const pUnits = productUnitsMap.get(it.productId) || overview.units || [];
              const pBatches = (overview.batches || []).filter((b: any) => b.productId === it.productId);
              return (
                <div key={idx} className="border border-slate-200 rounded-md p-2.5 space-y-2">
                  <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
                    <div className="sm:col-span-2">
                      <select
                        required
                        value={it.productId}
                        onChange={(e) => {
                          const pid = e.target.value;
                          const prod = (overview.products || []).find((p: any) => p.id === pid);
                          setRegItems((prev) =>
                            prev.map((row, i) =>
                              i === idx
                                ? {
                                    ...row,
                                    productId: pid,
                                    unitId: prod?.baseUnitId || '',
                                    unitPrice: String(prod?.tradePrice || ''),
                                    batchId: '',
                                  }
                                : row
                            )
                          );
                        }}
                        className="w-full px-2 py-1.5 border border-slate-300 rounded bg-white"
                      >
                        <option value="">Select Product...</option>
                        {(overview.products || []).map((p: any) => (
                          <option key={p.id} value={p.id}>
                            {p.sku} — {p.name}
                          </option>
                        ))}
                      </select>
                    </div>
                    <select
                      value={it.unitId}
                      onChange={(e) =>
                        setRegItems((prev) => prev.map((row, i) => (i === idx ? { ...row, unitId: e.target.value } : row)))
                      }
                      className="w-full px-2 py-1.5 border border-slate-300 rounded bg-white"
                    >
                      {pUnits.map((u: any) => (
                        <option key={u.id} value={u.id}>
                          {u.shortCode}
                        </option>
                      ))}
                    </select>
                    <select
                      value={it.disposition}
                      onChange={(e) =>
                        setRegItems((prev) =>
                          prev.map((row, i) => (i === idx ? { ...row, disposition: e.target.value } : row))
                        )
                      }
                      className="w-full px-2 py-1.5 border border-slate-300 rounded bg-white"
                    >
                      {DISPOSITIONS.map((d) => (
                        <option key={d.value} value={d.value}>
                          {d.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 items-center">
                    <select
                      value={it.batchId}
                      onChange={(e) => {
                        const bid = e.target.value;
                        const b = pBatches.find((x: any) => x.id === bid);
                        setRegItems((prev) =>
                          prev.map((row, i) =>
                            i === idx
                              ? {
                                  ...row,
                                  batchId: bid,
                                  batchNumber: b?.batchNumber || row.batchNumber,
                                  expiryDate: b?.expiryDate || row.expiryDate,
                                }
                              : row
                          )
                        );
                      }}
                      className="w-full px-2 py-1.5 border border-slate-300 rounded bg-white"
                    >
                      <option value="">Batch (Select or type)</option>
                      {pBatches.map((b: any) => (
                        <option key={b.id} value={b.id}>
                          {b.batchNumber} {b.expiryDate ? `(Exp ${b.expiryDate})` : ''}
                        </option>
                      ))}
                    </select>
                    <input
                      type="text"
                      value={it.batchNumber}
                      onChange={(e) =>
                        setRegItems((prev) =>
                          prev.map((row, i) => (i === idx ? { ...row, batchNumber: e.target.value } : row))
                        )
                      }
                      placeholder="Batch #"
                      className="w-full px-2 py-1.5 border border-slate-300 rounded"
                    />
                    <input
                      type="number"
                      step="0.001"
                      min="0.001"
                      required
                      value={it.claimedQty}
                      onChange={(e) =>
                        setRegItems((prev) =>
                          prev.map((row, i) => (i === idx ? { ...row, claimedQty: e.target.value } : row))
                        )
                      }
                      placeholder="Qty *"
                      className="w-full px-2 py-1.5 border border-slate-300 rounded"
                    />
                    <input
                      type="number"
                      step="0.01"
                      min="0.01"
                      required
                      value={it.unitPrice}
                      onChange={(e) =>
                        setRegItems((prev) =>
                          prev.map((row, i) => (i === idx ? { ...row, unitPrice: e.target.value } : row))
                        )
                      }
                      placeholder="Rate (PKR) *"
                      className="w-full px-2 py-1.5 border border-slate-300 rounded"
                    />
                    <div className="flex items-center justify-between gap-1">
                      <span className="font-mono-num text-[11px] font-medium text-slate-700 truncate">
                        {formatPKR((Number(it.claimedQty) || 0) * (Number(it.unitPrice) || 0))}
                      </span>
                      {regItems.length > 1 && (
                        <button
                          type="button"
                          onClick={() => setRegItems((prev) => prev.filter((_, i) => i !== idx))}
                          className="p-1 text-red-600 hover:bg-red-50 rounded"
                          aria-label="Remove line"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          <div>
            <label className="block font-medium text-slate-700 mb-1">Claim Reason *</label>
            <input
              type="text"
              required
              minLength={3}
              value={regForm.reason}
              onChange={(e) => setRegForm((f) => ({ ...f, reason: e.target.value }))}
              placeholder="e.g., Transit moisture damage on 12 cartons of SKU..."
              className="w-full px-2.5 py-2 border border-slate-300 rounded-md"
            />
          </div>

          {/* Evidence Files */}
          <div className="border border-slate-200 rounded-md p-3 space-y-2">
            <div className="flex items-center justify-between">
              <span className="font-medium text-slate-700">Photo / Document Evidence (Up to 5 files, 1.5MB each)</span>
              <label className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium text-[#14532D] border border-[#14532D]/40 rounded cursor-pointer hover:bg-[#14532D]/5">
                <Upload className="w-3 h-3" />
                Attach Files
                <input
                  type="file"
                  multiple
                  accept="image/jpeg,image/png,image/webp,application/pdf,text/plain"
                  className="hidden"
                  onChange={handleRegFileSelect}
                />
              </label>
            </div>
            {regAttachments.length > 0 && (
              <div className="space-y-1">
                {regAttachments.map((a, idx) => (
                  <div key={idx} className="flex items-center justify-between text-[11px] bg-slate-50 px-2 py-1 rounded">
                    <span className="truncate">{a.fileName}</span>
                    <button
                      type="button"
                      onClick={() => setRegAttachments((prev) => prev.filter((_, i) => i !== idx))}
                      className="text-red-600 hover:underline ml-2"
                    >
                      Remove
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="flex justify-end gap-2 pt-2 border-t border-slate-200">
            <button
              type="button"
              onClick={() => setOpenRegisterModal(false)}
              className="px-4 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-md hover:bg-slate-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="px-4 py-2 text-xs font-semibold text-white bg-[#14532D] rounded-md hover:bg-[#0F3F22] disabled:opacity-50"
            >
              {submitting ? 'Submitting...' : 'Register Claim'}
            </button>
          </div>
        </form>
      </Modal>

      {/* MODAL 2: VERIFY CLAIM */}
      <Modal open={openVerifyModal} title="Verify Claim Quantities & Evidence" onClose={() => setOpenVerifyModal(false)}>
        <form onSubmit={handleVerifySubmit} className="space-y-4 text-xs">
          <div className="space-y-2">
            {verifyItems.map((it, idx) => (
              <div key={it.claimItemId} className="border border-slate-200 rounded-md p-2.5 grid grid-cols-1 sm:grid-cols-3 gap-2 items-center">
                <div>
                  <div className="font-medium text-slate-900">{it.label}</div>
                  <div className="text-[11px] text-slate-500">Claimed Base Qty: {formatNumber(it.claimedQtyBase, 2)}</div>
                </div>
                <div>
                  <label className="block text-[11px] text-slate-500 mb-0.5">Verified Base Qty</label>
                  <input
                    type="number"
                    step="0.001"
                    min="0"
                    required
                    value={it.verifiedQtyBase}
                    onChange={(e) =>
                      setVerifyItems((prev) =>
                        prev.map((row, i) => (i === idx ? { ...row, verifiedQtyBase: e.target.value } : row))
                      )
                    }
                    className="w-full px-2 py-1.5 border border-slate-300 rounded"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-slate-500 mb-0.5">Disposition</label>
                  <select
                    value={it.disposition}
                    onChange={(e) =>
                      setVerifyItems((prev) =>
                        prev.map((row, i) => (i === idx ? { ...row, disposition: e.target.value } : row))
                      )
                    }
                    className="w-full px-2 py-1.5 border border-slate-300 rounded bg-white"
                  >
                    {DISPOSITIONS.map((d) => (
                      <option key={d.value} value={d.value}>
                        {d.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            ))}
          </div>

          <div>
            <label className="block font-medium text-slate-700 mb-1">Verification Notes *</label>
            <textarea
              required
              rows={3}
              value={verifyNotes}
              onChange={(e) => setVerifyNotes(e.target.value)}
              className="w-full px-2.5 py-2 border border-slate-300 rounded-md"
            />
          </div>

          <div className="flex justify-end gap-2 pt-2 border-t border-slate-200">
            <button
              type="button"
              onClick={() => setOpenVerifyModal(false)}
              className="px-4 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-md"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="px-4 py-2 text-xs font-semibold text-white bg-amber-600 rounded-md hover:bg-amber-700 disabled:opacity-50"
            >
              {submitting ? 'Verifying...' : 'Confirm Verification'}
            </button>
          </div>
        </form>
      </Modal>

      {/* MODAL 3: APPROVE CLAIM */}
      <Modal open={openApproveModal} title="Approve Claim for Settlement" onClose={() => setOpenApproveModal(false)}>
        <form onSubmit={handleApproveSubmit} className="space-y-4 text-xs">
          <div className="space-y-2">
            {approveItems.map((it, idx) => (
              <div key={it.claimItemId} className="border border-slate-200 rounded-md p-2.5 grid grid-cols-1 sm:grid-cols-3 gap-2 items-center">
                <div>
                  <div className="font-medium text-slate-900">{it.label}</div>
                  <div className="text-[11px] text-slate-500">Claimed: {formatPKR(it.claimedAmount)}</div>
                </div>
                <div>
                  <label className="block text-[11px] text-slate-500 mb-0.5">Approved Base Qty</label>
                  <input
                    type="number"
                    step="0.001"
                    min="0"
                    required
                    value={it.approvedQtyBase}
                    onChange={(e) =>
                      setApproveItems((prev) =>
                        prev.map((row, i) => (i === idx ? { ...row, approvedQtyBase: e.target.value } : row))
                      )
                    }
                    className="w-full px-2 py-1.5 border border-slate-300 rounded"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-slate-500 mb-0.5">Approved Amount (PKR)</label>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    required
                    value={it.approvedAmount}
                    onChange={(e) =>
                      setApproveItems((prev) =>
                        prev.map((row, i) => (i === idx ? { ...row, approvedAmount: e.target.value } : row))
                      )
                    }
                    className="w-full px-2 py-1.5 border border-slate-300 rounded"
                  />
                </div>
              </div>
            ))}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block font-medium text-slate-700 mb-1">Total Override (Optional PKR)</label>
              <input
                type="number"
                step="0.01"
                min="0.01"
                value={approveTotalOverride}
                onChange={(e) => setApproveTotalOverride(e.target.value)}
                placeholder="Auto-summed from line items if blank"
                className="w-full px-2.5 py-2 border border-slate-300 rounded-md"
              />
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">Approval Notes</label>
              <input
                type="text"
                value={approveNotes}
                onChange={(e) => setApproveNotes(e.target.value)}
                className="w-full px-2.5 py-2 border border-slate-300 rounded-md"
              />
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-2 border-t border-slate-200">
            <button
              type="button"
              onClick={() => setOpenApproveModal(false)}
              className="px-4 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-md"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="px-4 py-2 text-xs font-semibold text-white bg-[#14532D] rounded-md hover:bg-[#0F3F22] disabled:opacity-50"
            >
              {submitting ? 'Approving...' : 'Approve Claim'}
            </button>
          </div>
        </form>
      </Modal>

      {/* MODAL 4: REJECT CLAIM */}
      <Modal open={openRejectModal} title="Reject Claim" onClose={() => setOpenRejectModal(false)}>
        <form onSubmit={handleRejectSubmit} className="space-y-4 text-xs">
          <div>
            <label className="block font-medium text-slate-700 mb-1">Rejection Reason *</label>
            <textarea
              required
              minLength={3}
              rows={3}
              value={rejectReason}
              onChange={(e) => setRejectReason(e.target.value)}
              placeholder="Explain why claim is invalid or ineligible..."
              className="w-full px-2.5 py-2 border border-slate-300 rounded-md"
            />
          </div>
          <div className="flex justify-end gap-2 pt-2 border-t border-slate-200">
            <button
              type="button"
              onClick={() => setOpenRejectModal(false)}
              className="px-4 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-md"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="px-4 py-2 text-xs font-semibold text-white bg-red-700 rounded-md hover:bg-red-800 disabled:opacity-50"
            >
              {submitting ? 'Rejecting...' : 'Confirm Rejection'}
            </button>
          </div>
        </form>
      </Modal>

      {/* MODAL 5: PARTIAL / FULL SETTLEMENT */}
      <Modal open={openSettleModal} title="Post Claim Settlement" onClose={() => setOpenSettleModal(false)}>
        <form onSubmit={handleSettleSubmit} className="space-y-4 text-xs">
          <div className="bg-slate-50 border border-slate-200 rounded-md p-3 flex items-center justify-between">
            <div>
              <div className="text-slate-500">Remaining Approved Balance</div>
              <div className="text-sm font-semibold text-slate-900 font-mono-num">
                {formatPKR(claimDetail?.claim?.remainingAmount || 0)}
              </div>
            </div>
            <button
              type="button"
              onClick={() =>
                setSettleForm((f) => ({
                  ...f,
                  settledAmount: Number(claimDetail?.claim?.remainingAmount || 0).toFixed(2),
                }))
              }
              className="px-2.5 py-1 text-[11px] font-medium text-[#14532D] border border-[#14532D]/30 rounded hover:bg-[#14532D]/5"
            >
              Fill Full Balance
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block font-medium text-slate-700 mb-1">Settlement Mode *</label>
              <select
                value={settleForm.settlementType}
                onChange={(e) => setSettleForm((f) => ({ ...f, settlementType: e.target.value as any }))}
                className="w-full px-2.5 py-2 border border-slate-300 rounded-md bg-white"
              >
                {SETTLEMENT_MODES.map((m) => (
                  <option key={m.value} value={m.value}>
                    {m.label}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">Settlement Amount (PKR) *</label>
              <input
                type="number"
                step="0.01"
                min="0.01"
                required
                value={settleForm.settledAmount}
                onChange={(e) => setSettleForm((f) => ({ ...f, settledAmount: e.target.value }))}
                className="w-full px-2.5 py-2 border border-slate-300 rounded-md font-mono-num"
              />
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">Settlement Date *</label>
              <input
                type="date"
                required
                value={settleForm.settlementDate}
                onChange={(e) => setSettleForm((f) => ({ ...f, settlementDate: e.target.value }))}
                className="w-full px-2.5 py-2 border border-slate-300 rounded-md"
              />
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">Expense / Allowance GL Account</label>
              <select
                value={settleForm.expenseAccountId}
                onChange={(e) => setSettleForm((f) => ({ ...f, expenseAccountId: e.target.value }))}
                className="w-full px-2.5 py-2 border border-slate-300 rounded-md bg-white"
              >
                <option value="">Default Policy Control Account</option>
                {(overview.accounts || [])
                  .filter((a: any) => a.accountType === 'EXPENSE')
                  .map((a: any) => (
                    <option key={a.id} value={a.id}>
                      {a.code} — {a.name}
                    </option>
                  ))}
              </select>
            </div>
          </div>

          {settleForm.settlementType === 'BANK_CASH_REFUND' && (
            <div>
              <label className="block font-medium text-slate-700 mb-1">Cash / Bank Payment Account *</label>
              <select
                required
                value={settleForm.paymentAccountId}
                onChange={(e) => setSettleForm((f) => ({ ...f, paymentAccountId: e.target.value }))}
                className="w-full px-2.5 py-2 border border-slate-300 rounded-md bg-white"
              >
                <option value="">Select Asset Account...</option>
                {(overview.accounts || [])
                  .filter((a: any) => a.accountType === 'ASSET')
                  .map((a: any) => (
                    <option key={a.id} value={a.id}>
                      {a.code} — {a.name}
                    </option>
                  ))}
              </select>
            </div>
          )}

          {settleForm.settlementType === 'REPLACEMENT_GOODS' && (
            <div className="border border-slate-200 rounded-md p-3 space-y-2.5">
              <div>
                <label className="block font-medium text-slate-700 mb-1">Dispatch Warehouse (FEFO Non-Expired) *</label>
                <select
                  required
                  value={settleForm.replacementWarehouseId}
                  onChange={(e) => setSettleForm((f) => ({ ...f, replacementWarehouseId: e.target.value }))}
                  className="w-full px-2.5 py-2 border border-slate-300 rounded-md bg-white"
                >
                  <option value="">Select Warehouse...</option>
                  {(overview.warehouses || []).map((w: any) => (
                    <option key={w.id} value={w.id}>
                      {w.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="font-medium text-slate-700">Replacement Items</div>
              {replacementItems.map((r, idx) => (
                <div key={idx} className="grid grid-cols-3 gap-2">
                  <select
                    value={r.productId}
                    onChange={(e) =>
                      setReplacementItems((prev) =>
                        prev.map((row, i) => (i === idx ? { ...row, productId: e.target.value } : row))
                      )
                    }
                    className="col-span-2 px-2 py-1.5 border border-slate-300 rounded bg-white"
                  >
                    {(overview.products || []).map((p: any) => (
                      <option key={p.id} value={p.id}>
                        {p.sku} — {p.name}
                      </option>
                    ))}
                  </select>
                  <input
                    type="number"
                    step="0.001"
                    min="0.001"
                    required
                    value={r.qty}
                    onChange={(e) =>
                      setReplacementItems((prev) =>
                        prev.map((row, i) => (i === idx ? { ...row, qty: e.target.value } : row))
                      )
                    }
                    className="px-2 py-1.5 border border-slate-300 rounded"
                  />
                </div>
              ))}
            </div>
          )}

          {/* Optional physical return stock intake */}
          <div className="border border-slate-200 rounded-md p-3 space-y-2.5">
            <label className="flex items-center gap-2 font-medium text-slate-800 cursor-pointer">
              <input
                type="checkbox"
                checked={settleForm.receiveReturnedStock}
                onChange={(e) => setSettleForm((f) => ({ ...f, receiveReturnedStock: e.target.checked }))}
              />
              Receive Physical Claimed/Damaged Stock into Warehouse
            </label>

            {settleForm.receiveReturnedStock && (
              <div className="space-y-2 pt-1">
                <select
                  required
                  value={settleForm.returnWarehouseId}
                  onChange={(e) => setSettleForm((f) => ({ ...f, returnWarehouseId: e.target.value }))}
                  className="w-full px-2 py-1.5 border border-slate-300 rounded bg-white"
                >
                  <option value="">Select Return Intake Warehouse...</option>
                  {(overview.warehouses || []).map((w: any) => (
                    <option key={w.id} value={w.id}>
                      {w.name}
                    </option>
                  ))}
                </select>
                {returnStockItems.map((r, idx) => (
                  <div key={idx} className="grid grid-cols-3 gap-2">
                    <input
                      type="text"
                      value={r.batchNumber}
                      onChange={(e) =>
                        setReturnStockItems((prev) =>
                          prev.map((row, i) => (i === idx ? { ...row, batchNumber: e.target.value } : row))
                        )
                      }
                      placeholder="Batch #"
                      className="px-2 py-1.5 border border-slate-300 rounded"
                    />
                    <input
                      type="number"
                      step="0.001"
                      min="0.001"
                      value={r.qtyBaseUnits}
                      onChange={(e) =>
                        setReturnStockItems((prev) =>
                          prev.map((row, i) => (i === idx ? { ...row, qtyBaseUnits: e.target.value } : row))
                        )
                      }
                      placeholder="Base Qty"
                      className="px-2 py-1.5 border border-slate-300 rounded"
                    />
                    <select
                      value={r.disposition}
                      onChange={(e) =>
                        setReturnStockItems((prev) =>
                          prev.map((row, i) => (i === idx ? { ...row, disposition: e.target.value } : row))
                        )
                      }
                      className="px-2 py-1.5 border border-slate-300 rounded bg-white"
                    >
                      <option value="QUARANTINE_DAMAGED">Quarantine Damaged</option>
                      <option value="EXPIRED_SCRAP">Expired / Scrap</option>
                      <option value="RESTOCK_AVAILABLE">Restock Available</option>
                    </select>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div>
            <label className="block font-medium text-slate-700 mb-1">Settlement Notes</label>
            <input
              type="text"
              value={settleForm.notes}
              onChange={(e) => setSettleForm((f) => ({ ...f, notes: e.target.value }))}
              placeholder="Optional credit note / dispatch notes"
              className="w-full px-2.5 py-2 border border-slate-300 rounded-md"
            />
          </div>

          <div className="flex justify-end gap-2 pt-2 border-t border-slate-200">
            <button
              type="button"
              onClick={() => setOpenSettleModal(false)}
              className="px-4 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-md"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="px-4 py-2 text-xs font-semibold text-white bg-[#059669] rounded-md hover:bg-[#047857] disabled:opacity-50"
            >
              {submitting ? 'Posting...' : 'Post Settlement'}
            </button>
          </div>
        </form>
      </Modal>

      {/* MODAL 6: IMAGE ATTACHMENT PREVIEW */}
      <Modal
        open={Boolean(previewFile)}
        title={previewFile?.fileName || 'Attachment Preview'}
        onClose={() => {
          if (previewFile?.url) URL.revokeObjectURL(previewFile.url);
          setPreviewFile(null);
        }}
      >
        {previewFile && (
          <div className="space-y-3">
            <img src={previewFile.url} alt={previewFile.fileName} className="max-h-[65vh] mx-auto rounded border border-slate-200" />
            <div className="flex justify-end">
              <a
                href={previewFile.url}
                download={previewFile.fileName}
                className="px-3 py-1.5 text-xs font-medium text-white bg-[#14532D] rounded-md"
              >
                Download File
              </a>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
