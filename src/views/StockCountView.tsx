import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Lock,
  Plus,
  Printer,
  RefreshCw,
  ShieldAlert,
  Unlock,
} from 'lucide-react';
import { apiFetch } from '../lib/api.ts';
import { formatPKR, formatPKTDate } from '../lib/pk-validators.ts';
import { useAuth } from '../context/AuthContext.tsx';
import {
  DataTable,
  FeedbackBanner,
  Modal,
  PageHeader,
  StatTile,
  StatusText,
} from '../components/ErpUi.tsx';

type SubTab = 'sessions' | 'reports' | 'vouchers' | 'recounts_audit' | 'policy';

interface DraftLineEdit {
  physicalGoodQty: string;
  damagedFoundQty: string;
  expiredFoundQty: string;
  notes: string;
}

export function StockCountView() {
  const { erpUser, can } = useAuth();
  const [subTab, setSubTab] = useState<SubTab>('sessions');
  const [msg, setMsg] = useState<{ text: string; type: 'error' | 'success' } | null>(null);
  const [loading, setLoading] = useState(false);

  const [overview, setOverview] = useState<{
    policy: any;
    warehouses: any[];
    zones: any[];
    bins: any[];
    products: any[];
    batches: any[];
    sessions: any[];
    vouchers: any[];
    recounts: any[];
    auditTrail: any[];
    summary: Record<string, any>;
  }>({
    policy: null,
    warehouses: [],
    zones: [],
    bins: [],
    products: [],
    batches: [],
    sessions: [],
    vouchers: [],
    recounts: [],
    auditTrail: [],
    summary: {},
  });

  // Active session detail workspace
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [sessionDetail, setSessionDetail] = useState<{
    session: any;
    items: any[];
    recounts: any[];
    voucher: any;
    voucherItems: any[];
    auditLogs: any[];
  } | null>(null);
  const [lineEdits, setLineEdits] = useState<Record<string, DraftLineEdit>>({});
  const [recountSelection, setRecountSelection] = useState<string[]>([]);

  // Create session modal
  const [openCreate, setOpenCreate] = useState(false);
  const [createForm, setCreateForm] = useState({
    warehouseId: '',
    title: '',
    countDate: new Date().toISOString().slice(0, 10),
    countScope: 'FULL_WAREHOUSE' as 'FULL_WAREHOUSE' | 'PRODUCT_SELECTION' | 'BATCH_SELECTION' | 'ZONE_BIN',
    countLockMode: 'LOCKED' as 'LOCKED' | 'SAFE_RECONCILE',
    selectedProductIds: [] as string[],
    selectedBatchIds: [] as string[],
    selectedZoneId: '',
    startImmediately: true,
    notes: '',
  });

  // Action modals
  const [openRecountModal, setOpenRecountModal] = useState(false);
  const [recountReason, setRecountReason] = useState('');
  const [openLockModal, setOpenLockModal] = useState<{ lockStock: boolean } | null>(null);
  const [lockReason, setLockReason] = useState('');
  const [openRejectModal, setOpenRejectModal] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [openPostModal, setOpenPostModal] = useState<string | null>(null);
  const [postForm, setPostForm] = useState({
    voucherDate: new Date().toISOString().slice(0, 10),
    notes: '',
  });
  const [openPrintSheet, setOpenPrintSheet] = useState(false);
  const [blindPrint, setBlindPrint] = useState(true);
  const [voucherDetailModal, setVoucherDetailModal] = useState<any | null>(null);

  // Variance report filters
  const [reportWarehouseId, setReportWarehouseId] = useState('');
  const [reportVarianceFilter, setReportVarianceFilter] = useState('ALL');
  const [varianceReport, setVarianceReport] = useState<any | null>(null);

  // Policy form
  const [policyForm, setPolicyForm] = useState({
    materialVarianceQtyThreshold: '10.000',
    materialVariancePctThreshold: '5.00',
    materialVarianceValueThreshold: '10000.00',
    requireDualApprovalForMaterial: true,
    defaultLockMode: 'LOCKED' as 'LOCKED' | 'SAFE_RECONCILE',
    autoPostAccounting: true,
  });

  const loadOverview = async () => {
    setLoading(true);
    try {
      const data = await apiFetch<any>('/api/v1/stock-count/overview');
      setOverview(data);
      if (data.policy) {
        setPolicyForm({
          materialVarianceQtyThreshold: String(data.policy.materialVarianceQtyThreshold ?? '10.000'),
          materialVariancePctThreshold: String(data.policy.materialVariancePctThreshold ?? '5.00'),
          materialVarianceValueThreshold: String(data.policy.materialVarianceValueThreshold ?? '10000.00'),
          requireDualApprovalForMaterial: Boolean(data.policy.requireDualApprovalForMaterial),
          defaultLockMode: data.policy.defaultLockMode === 'SAFE_RECONCILE' ? 'SAFE_RECONCILE' : 'LOCKED',
          autoPostAccounting: Boolean(data.policy.autoPostAccounting),
        });
      }
      if (!createForm.warehouseId && data.warehouses?.length > 0) {
        setCreateForm((prev) => ({
          ...prev,
          warehouseId: data.warehouses[0].id,
          countLockMode: data.policy?.defaultLockMode === 'SAFE_RECONCILE' ? 'SAFE_RECONCILE' : 'LOCKED',
        }));
      }
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    } finally {
      setLoading(false);
    }
  };

  const loadSessionDetail = async (id: string) => {
    try {
      const detail = await apiFetch<any>(`/api/v1/stock-count/sessions/${id}`);
      setSessionDetail(detail);
      setSelectedSessionId(id);
      const nextEdits: Record<string, DraftLineEdit> = {};
      for (const item of detail.items || []) {
        nextEdits[item.id] = {
          physicalGoodQty: item.physicalGoodQty !== null && item.physicalGoodQty !== undefined ? String(item.physicalGoodQty) : '',
          damagedFoundQty: String(item.damagedFoundQty ?? '0'),
          expiredFoundQty: String(item.expiredFoundQty ?? '0'),
          notes: item.notes || '',
        };
      }
      setLineEdits(nextEdits);
      setRecountSelection([]);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const loadVarianceReport = async () => {
    try {
      const qs = new URLSearchParams();
      if (reportWarehouseId) qs.set('warehouseId', reportWarehouseId);
      if (reportVarianceFilter) qs.set('varianceType', reportVarianceFilter);
      const rep = await apiFetch<any>(`/api/v1/stock-count/reports/variance?${qs.toString()}`);
      setVarianceReport(rep);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  useEffect(() => {
    loadOverview();
  }, [erpUser?.companyId]);

  useEffect(() => {
    if (subTab === 'reports') {
      loadVarianceReport();
    }
  }, [subTab, reportWarehouseId, reportVarianceFilter, erpUser?.companyId]);

  const warehouseBatches = useMemo(() => {
    if (!createForm.warehouseId) return [];
    return overview.batches.filter((b: any) => b.warehouseId === createForm.warehouseId);
  }, [overview.batches, createForm.warehouseId]);

  const warehouseZones = useMemo(() => {
    if (!createForm.warehouseId) return [];
    return overview.zones.filter((z: any) => z.warehouseId === createForm.warehouseId);
  }, [overview.zones, createForm.warehouseId]);

  const handleCreateSession = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await apiFetch<any>('/api/v1/stock-count/sessions', {
        method: 'POST',
        body: JSON.stringify({
          warehouseId: createForm.warehouseId,
          title: createForm.title.trim(),
          countDate: createForm.countDate,
          countScope: createForm.countScope,
          countLockMode: createForm.countLockMode,
          selectedProductIds: createForm.countScope === 'PRODUCT_SELECTION' ? createForm.selectedProductIds : [],
          selectedBatchIds: createForm.countScope === 'BATCH_SELECTION' ? createForm.selectedBatchIds : [],
          selectedZoneId: createForm.countScope === 'ZONE_BIN' ? createForm.selectedZoneId || null : null,
          startImmediately: createForm.startImmediately,
          notes: createForm.notes || null,
        }),
      });
      setOpenCreate(false);
      setCreateForm((prev) => ({
        ...prev,
        title: '',
        selectedProductIds: [],
        selectedBatchIds: [],
        selectedZoneId: '',
        notes: '',
      }));
      setMsg({ text: `Stock count session ${res.session.sessionNumber} created.`, type: 'success' });
      await loadOverview();
      await loadSessionDetail(res.session.id);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleStartSession = async (id: string) => {
    try {
      await apiFetch(`/api/v1/stock-count/sessions/${id}/start`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      setMsg({ text: 'Count session started and live system stock snapshot refreshed.', type: 'success' });
      await loadOverview();
      await loadSessionDetail(id);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleToggleLock = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedSessionId || !openLockModal) return;
    try {
      await apiFetch(`/api/v1/stock-count/sessions/${selectedSessionId}/toggle-lock`, {
        method: 'POST',
        body: JSON.stringify({ lockStock: openLockModal.lockStock, reason: lockReason }),
      });
      setOpenLockModal(null);
      setLockReason('');
      setMsg({
        text: openLockModal.lockStock ? 'Stock movements locked for count scope.' : 'Stock switched to Safe Reconcile mode.',
        type: 'success',
      });
      await loadOverview();
      await loadSessionDetail(selectedSessionId);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleSaveCounts = async () => {
    if (!sessionDetail) return;
    const payloadItems = sessionDetail.items
      .map((item) => {
        const edit = lineEdits[item.id];
        if (!edit || edit.physicalGoodQty === '') return null;
        return {
          itemId: item.id,
          physicalGoodQty: Number(edit.physicalGoodQty),
          damagedFoundQty: Number(edit.damagedFoundQty || 0),
          expiredFoundQty: Number(edit.expiredFoundQty || 0),
          notes: edit.notes || null,
        };
      })
      .filter(Boolean);

    if (payloadItems.length === 0) {
      setMsg({ text: 'Enter physical count quantities on at least one line before saving.', type: 'error' });
      return;
    }

    try {
      await apiFetch(`/api/v1/stock-count/sessions/${sessionDetail.session.id}/counts`, {
        method: 'POST',
        body: JSON.stringify({ items: payloadItems }),
      });
      setMsg({ text: `Saved physical count quantities for ${payloadItems.length} item line(s).`, type: 'success' });
      await loadOverview();
      await loadSessionDetail(sessionDetail.session.id);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleCopySystemToUncounted = () => {
    if (!sessionDetail) return;
    setLineEdits((prev) => {
      const copy = { ...prev };
      for (const item of sessionDetail.items) {
        const existing = copy[item.id] || { physicalGoodQty: '', damagedFoundQty: '0', expiredFoundQty: '0', notes: '' };
        if (existing.physicalGoodQty === '') {
          copy[item.id] = {
            ...existing,
            physicalGoodQty: String(item.systemQty),
            damagedFoundQty: '0',
            expiredFoundQty: item.isBatchExpired ? String(item.systemQty) : '0',
          };
          if (item.isBatchExpired) {
            copy[item.id].physicalGoodQty = '0';
          }
        }
      }
      return copy;
    });
  };

  const handleRequestRecount = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!sessionDetail) return;
    try {
      await apiFetch(`/api/v1/stock-count/sessions/${sessionDetail.session.id}/recount`, {
        method: 'POST',
        body: JSON.stringify({
          itemIds: recountSelection.length > 0 ? recountSelection : undefined,
          reason: recountReason,
        }),
      });
      setOpenRecountModal(false);
      setRecountReason('');
      setRecountSelection([]);
      setMsg({ text: 'Recount requested. Selected lines marked for physical verification.', type: 'success' });
      await loadOverview();
      await loadSessionDetail(sessionDetail.session.id);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleSubmitForApproval = async (id: string) => {
    try {
      await apiFetch(`/api/v1/stock-count/sessions/${id}/submit`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      setMsg({ text: 'Count session submitted for management variance authorization.', type: 'success' });
      await loadOverview();
      await loadSessionDetail(id);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleApproveSession = async (id: string) => {
    try {
      await apiFetch(`/api/v1/stock-count/sessions/${id}/approve`, {
        method: 'POST',
        body: JSON.stringify({ approvalNotes: 'Authorized for Stock Adjustment Voucher posting' }),
      });
      setMsg({ text: 'Stock count session approved. Ready to post Stock Adjustment Voucher.', type: 'success' });
      await loadOverview();
      await loadSessionDetail(id);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleRejectSession = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!openRejectModal) return;
    try {
      await apiFetch(`/api/v1/stock-count/sessions/${openRejectModal}/reject`, {
        method: 'POST',
        body: JSON.stringify({ reason: rejectReason }),
      });
      const id = openRejectModal;
      setOpenRejectModal(null);
      setRejectReason('');
      setMsg({ text: 'Stock count session rejected and stock lock released.', type: 'success' });
      await loadOverview();
      await loadSessionDetail(id);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleCancelSession = async (id: string) => {
    try {
      await apiFetch(`/api/v1/stock-count/sessions/${id}/cancel`, {
        method: 'POST',
        body: JSON.stringify({ reason: 'Cancelled by operator' }),
      });
      setMsg({ text: 'Session cancelled and warehouse lock released.', type: 'success' });
      await loadOverview();
      await loadSessionDetail(id);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handlePostAdjustment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!openPostModal) return;
    try {
      const id = openPostModal;
      const res = await apiFetch<any>(`/api/v1/stock-count/sessions/${id}/post-adjustment`, {
        method: 'POST',
        body: JSON.stringify({
          voucherDate: postForm.voucherDate,
          notes: postForm.notes || null,
          idempotencyKey: `SAV-${id}`,
        }),
      });
      setOpenPostModal(null);
      setPostForm({ voucherDate: new Date().toISOString().slice(0, 10), notes: '' });
      setMsg({
        text: `Stock Adjustment Voucher ${res.voucher.voucherNumber} posted to Inventory, Bin Ledger & GL. Stock lock released.`,
        type: 'success',
      });
      await loadOverview();
      await loadSessionDetail(id);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleSavePolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/stock-count/policy', {
        method: 'PUT',
        body: JSON.stringify({
          materialVarianceQtyThreshold: Number(policyForm.materialVarianceQtyThreshold),
          materialVariancePctThreshold: Number(policyForm.materialVariancePctThreshold),
          materialVarianceValueThreshold: Number(policyForm.materialVarianceValueThreshold),
          requireDualApprovalForMaterial: policyForm.requireDualApprovalForMaterial,
          defaultLockMode: policyForm.defaultLockMode,
          autoPostAccounting: policyForm.autoPostAccounting,
        }),
      });
      setMsg({ text: 'Stock count governance & variance thresholds updated.', type: 'success' });
      await loadOverview();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const activeSession = sessionDetail?.session || null;
  const isSessionEditable =
    activeSession && ['DRAFT', 'IN_PROGRESS', 'COUNTED', 'RECOUNT_REQUIRED', 'REJECTED'].includes(activeSession.status);

  return (
    <div>
      <PageHeader
        title="Physical Stock Count & Reconciliation"
        subtitle="Cycle counts, batch/bin verification, variance authorization, recount workflows, and GL-linked stock adjustment vouchers"
        exportData={
          subTab === 'reports' && varianceReport?.rows
            ? varianceReport.rows
            : subTab === 'vouchers'
              ? overview.vouchers
              : overview.sessions
        }
        exportFilename={`stock_count_${subTab}`}
        onPrint={subTab === 'reports'}
        primaryAction={
          can('stock_count', 'create')
            ? {
                label: 'New Stock Count Session',
                onClick: () => setOpenCreate(true),
              }
            : undefined
        }
      />

      {msg && <FeedbackBanner message={msg.text} type={msg.type} onDismiss={() => setMsg(null)} />}

      {/* KPI Summary Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 mb-5">
        <StatTile
          label="Count Sessions"
          value={String(overview.summary.totalSessions || 0)}
          meta={`${overview.summary.activeLockedCount || 0} locked · ${overview.summary.pendingApprovalCount || 0} pending approval`}
          tone="neutral"
        />
        <StatTile
          label="Net Variance Value"
          value={formatPKR(overview.summary.netVarianceValue || 0)}
          meta="Excess minus shortage, damaged & expired"
          tone={Number(overview.summary.netVarianceValue || 0) < 0 ? 'crimson' : 'emerald'}
        />
        <StatTile
          label="Variance Units (Short / Excess)"
          value={`-${overview.summary.totalShortageQty || 0} / +${overview.summary.totalExcessQty || 0}`}
          meta={`${overview.summary.totalDamagedQty || 0} damaged · ${overview.summary.totalExpiredQty || 0} expired`}
          tone="amber"
        />
        <StatTile
          label="Adjustment Vouchers"
          value={String(overview.summary.adjustedVouchersCount || 0)}
          meta="Posted via stock movements & GL"
          tone="emerald"
        />
      </div>

      {/* Sub-Tabs */}
      <div className="flex flex-wrap items-center gap-1 border-b border-slate-200 mb-5 no-print">
        {(
          [
            ['sessions', 'Count Sessions & Sheets'],
            ['reports', 'Variance & Exception Reports'],
            ['vouchers', 'Adjustment Vouchers'],
            ['recounts_audit', 'Recounts & Audit Trail'],
            ['policy', 'Governance & Thresholds'],
          ] as [SubTab, string][]
        ).map(([k, label]) => (
          <button
            key={k}
            type="button"
            onClick={() => setSubTab(k)}
            className={`px-3.5 py-2 text-xs font-medium border-b-2 transition-colors whitespace-nowrap ${
              subTab === k
                ? 'border-[#14532D] text-[#14532D] bg-white'
                : 'border-transparent text-slate-600 hover:text-slate-900'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {/* TAB 1: COUNT SESSIONS & SHEET ENTRY */}
      {subTab === 'sessions' && (
        <div className="space-y-5">
          <DataTable
            rows={overview.sessions}
            pageSize={8}
            searchPlaceholder="Search session #, warehouse, or title..."
            searchFilter={(r, q) =>
              `${r.sessionNumber} ${r.title} ${r.warehouseName} ${r.status}`.toLowerCase().includes(q)
            }
            emptyMessage={loading ? 'Loading stock count sessions...' : 'No stock count sessions created yet.'}
            columns={[
              {
                key: 'num',
                header: 'Session #',
                render: (r) => (
                  <button
                    type="button"
                    onClick={() => loadSessionDetail(r.id)}
                    className="font-mono-num font-semibold text-[#14532D] hover:underline"
                  >
                    {r.sessionNumber}
                  </button>
                ),
              },
              { key: 'title', header: 'Title', render: (r) => r.title },
              { key: 'wh', header: 'Warehouse', render: (r) => r.warehouseName },
              {
                key: 'scope',
                header: 'Scope & Mode',
                render: (r) => (
                  <div className="text-[11px]">
                    <span className="font-medium text-slate-800">{r.countScope.replace(/_/g, ' ')}</span>
                    <div className="text-slate-500 flex items-center gap-1 mt-0.5">
                      {r.isStockLocked ? (
                        <span className="text-amber-700 font-medium inline-flex items-center gap-1">
                          <Lock className="w-3 h-3" /> Stock Locked
                        </span>
                      ) : (
                        <span>{r.countLockMode.replace(/_/g, ' ')}</span>
                      )}
                    </div>
                  </div>
                ),
              },
              { key: 'dt', header: 'Count Date', render: (r) => <span className="font-mono-num">{formatPKTDate(r.countDate)}</span> },
              {
                key: 'prog',
                header: 'Counted',
                align: 'right',
                render: (r) => `${r.countedLines}/${r.totalLines}`,
              },
              {
                key: 'net',
                header: 'Net Variance',
                align: 'right',
                render: (r) => (
                  <span className={Number(r.netVarianceValue) < 0 ? 'text-red-700 font-semibold' : 'text-slate-800'}>
                    {formatPKR(r.netVarianceValue)}
                  </span>
                ),
              },
              {
                key: 'stat',
                header: 'Status',
                render: (r) => (
                  <div>
                    <StatusText status={r.status} />
                    {r.hasMaterialVariance && (
                      <div className="text-[10px] text-red-700 font-medium">Material Variance</div>
                    )}
                  </div>
                ),
              },
              {
                key: 'act',
                header: 'Action',
                render: (r) => (
                  <button
                    type="button"
                    onClick={() => loadSessionDetail(r.id)}
                    className="text-xs font-semibold text-[#14532D] hover:underline whitespace-nowrap"
                  >
                    Open Sheet
                  </button>
                ),
              },
            ]}
          />

          {/* ACTIVE SESSION WORKSPACE */}
          {sessionDetail && activeSession && (
            <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
              <div className="p-4 border-b border-slate-200 bg-slate-50/70 flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono-num text-sm font-bold text-slate-900">
                      {activeSession.sessionNumber}
                    </span>
                    <span className="text-slate-300">·</span>
                    <span className="text-sm font-semibold text-slate-800">{activeSession.title}</span>
                    <span className="text-slate-300">·</span>
                    <StatusText status={activeSession.status} />
                    {activeSession.isStockLocked && (
                      <span className="inline-flex items-center gap-1 text-xs font-semibold text-amber-800 ml-1">
                        <Lock className="w-3.5 h-3.5" /> Warehouse Scope Locked
                      </span>
                    )}
                    {activeSession.hasMaterialVariance && (
                      <span className="inline-flex items-center gap-1 text-xs font-semibold text-red-700 ml-1">
                        <ShieldAlert className="w-3.5 h-3.5" /> Material Variance Authorization Required
                      </span>
                    )}
                  </div>
                  <div className="text-xs text-slate-500 mt-1">
                    {activeSession.warehouseName} ({activeSession.warehouseCode}) · {activeSession.branchName} · Scope:{' '}
                    {activeSession.countScope.replace(/_/g, ' ')} · Recount Round: {activeSession.recountRound}
                    {sessionDetail.voucher && (
                      <span className="text-[#059669] font-medium ml-2">
                        · Adjustment Voucher: {sessionDetail.voucher.voucherNumber}
                        {sessionDetail.voucher.journalVoucherNumber
                          ? ` (GL: ${sessionDetail.voucher.journalVoucherNumber})`
                          : ''}
                      </span>
                    )}
                  </div>
                </div>

                {/* Action Controls */}
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setOpenPrintSheet(true)}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50"
                  >
                    <Printer className="w-3.5 h-3.5" /> Print Count Sheet
                  </button>

                  {activeSession.status === 'DRAFT' && can('stock_count', 'edit') && (
                    <button
                      type="button"
                      onClick={() => handleStartSession(activeSession.id)}
                      className="px-3 py-1.5 text-xs font-semibold text-white bg-[#14532D] rounded-md hover:bg-[#0F3F22]"
                    >
                      Start Count & Snapshot
                    </button>
                  )}

                  {!['DRAFT', 'ADJUSTED', 'CANCELLED', 'REJECTED'].includes(activeSession.status) &&
                    (can('stock_count', 'edit') || can('stock_count', 'approve')) && (
                      <button
                        type="button"
                        onClick={() => setOpenLockModal({ lockStock: !activeSession.isStockLocked })}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50"
                      >
                        {activeSession.isStockLocked ? (
                          <>
                            <Unlock className="w-3.5 h-3.5" /> Switch to Safe Reconcile
                          </>
                        ) : (
                          <>
                            <Lock className="w-3.5 h-3.5" /> Lock Stock
                          </>
                        )}
                      </button>
                    )}

                  {isSessionEditable && activeSession.status !== 'DRAFT' && (can('stock_count', 'create') || can('stock_count', 'edit')) && (
                    <>
                      <button
                        type="button"
                        onClick={handleCopySystemToUncounted}
                        className="px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50"
                      >
                        Fill Uncounted = System
                      </button>
                      <button
                        type="button"
                        onClick={handleSaveCounts}
                        className="px-3 py-1.5 text-xs font-semibold text-white bg-[#14532D] rounded-md hover:bg-[#0F3F22]"
                      >
                        Save Count Sheet
                      </button>
                      <button
                        type="button"
                        onClick={() => handleSubmitForApproval(activeSession.id)}
                        className="px-3 py-1.5 text-xs font-semibold text-white bg-emerald-700 rounded-md hover:bg-emerald-800"
                      >
                        Submit for Approval
                      </button>
                    </>
                  )}

                  {['COUNTED', 'IN_PROGRESS', 'PENDING_APPROVAL'].includes(activeSession.status) &&
                    (can('stock_count', 'edit') || can('stock_count', 'approve')) && (
                      <button
                        type="button"
                        onClick={() => setOpenRecountModal(true)}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-amber-800 bg-amber-50 border border-amber-300 rounded-md hover:bg-amber-100"
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                        Request Recount {recountSelection.length > 0 ? `(${recountSelection.length})` : ''}
                      </button>
                    )}

                  {activeSession.status === 'PENDING_APPROVAL' && can('stock_count', 'approve') && (
                    <button
                      type="button"
                      onClick={() => handleApproveSession(activeSession.id)}
                      className="px-3 py-1.5 text-xs font-semibold text-white bg-[#14532D] rounded-md hover:bg-[#0F3F22]"
                    >
                      Approve Session
                    </button>
                  )}

                  {activeSession.status === 'PENDING_APPROVAL' && can('stock_count', 'reject') && (
                    <button
                      type="button"
                      onClick={() => setOpenRejectModal(activeSession.id)}
                      className="px-3 py-1.5 text-xs font-semibold text-red-700 bg-red-50 border border-red-200 rounded-md hover:bg-red-100"
                    >
                      Reject
                    </button>
                  )}

                  {activeSession.status === 'APPROVED' && (can('stock_count', 'edit') || can('stock_count', 'approve')) && (
                    <button
                      type="button"
                      onClick={() => setOpenPostModal(activeSession.id)}
                      className="px-3 py-1.5 text-xs font-semibold text-white bg-[#14532D] rounded-md hover:bg-[#0F3F22]"
                    >
                      Post Stock Adjustment Voucher
                    </button>
                  )}

                  {!['ADJUSTED', 'CANCELLED'].includes(activeSession.status) && can('stock_count', 'edit') && (
                    <button
                      type="button"
                      onClick={() => handleCancelSession(activeSession.id)}
                      className="px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:text-red-700"
                    >
                      Cancel
                    </button>
                  )}
                </div>
              </div>

              {activeSession.hasMaterialVariance && activeSession.materialVarianceReason && (
                <div className="px-4 py-2 bg-amber-50 border-b border-amber-200 text-xs text-amber-900 flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0 text-amber-700" />
                  <span>
                    <strong>Material Variance Policy Alert:</strong> {activeSession.materialVarianceReason}. Separate reviewer authorization required before adjustment posting.
                  </span>
                </div>
              )}

              {/* Count Sheet Grid */}
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold text-slate-600">
                      <th className="py-2.5 px-3 w-8">
                        <input
                          type="checkbox"
                          aria-label="Select all lines"
                          checked={
                            sessionDetail.items.length > 0 &&
                            recountSelection.length === sessionDetail.items.length
                          }
                          onChange={(e) =>
                            setRecountSelection(
                              e.target.checked ? sessionDetail.items.map((i) => i.id) : []
                            )
                          }
                        />
                      </th>
                      <th className="py-2.5 px-3">#</th>
                      <th className="py-2.5 px-3">SKU & Product</th>
                      <th className="py-2.5 px-3">Batch & Expiry</th>
                      <th className="py-2.5 px-3">Zone / Bin</th>
                      <th className="py-2.5 px-3 text-right">System Qty</th>
                      <th className="py-2.5 px-3 text-right">Physical Good</th>
                      <th className="py-2.5 px-3 text-right">Damaged</th>
                      <th className="py-2.5 px-3 text-right">Expired</th>
                      <th className="py-2.5 px-3 text-right">Variance (+/-)</th>
                      <th className="py-2.5 px-3">Classification</th>
                      <th className="py-2.5 px-3">Notes</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 text-xs">
                    {sessionDetail.items.map((item) => {
                      const edit = lineEdits[item.id] || {
                        physicalGoodQty: '',
                        damagedFoundQty: '0',
                        expiredFoundQty: '0',
                        notes: '',
                      };
                      const goodNum = edit.physicalGoodQty === '' ? null : Number(edit.physicalGoodQty);
                      const dmgNum = Number(edit.damagedFoundQty || 0);
                      const expNum = Number(edit.expiredFoundQty || 0);
                      const sysNum = Number(item.systemQty || 0);
                      const liveVar = goodNum === null ? null : Math.round((goodNum + dmgNum + expNum - sysNum) * 1000) / 1000;

                      return (
                        <tr
                          key={item.id}
                          className={
                            item.recountRequired
                              ? 'bg-amber-50/60'
                              : item.isMaterialVariance
                                ? 'bg-red-50/30'
                                : 'hover:bg-slate-50/70'
                          }
                        >
                          <td className="py-2 px-3">
                            <input
                              type="checkbox"
                              checked={recountSelection.includes(item.id)}
                              onChange={(e) => {
                                setRecountSelection((prev) =>
                                  e.target.checked ? [...prev, item.id] : prev.filter((x) => x !== item.id)
                                );
                              }}
                            />
                          </td>
                          <td className="py-2 px-3 font-mono-num text-slate-500">{item.lineNumber}</td>
                          <td className="py-2 px-3">
                            <div className="font-semibold text-slate-900">{item.sku}</div>
                            <div className="text-[11px] text-slate-500">{item.productName}</div>
                          </td>
                          <td className="py-2 px-3">
                            <div className="font-mono-num font-medium text-slate-800">{item.batchNumber}</div>
                            <div className={`text-[11px] font-mono-num ${item.isBatchExpired ? 'text-red-700 font-semibold' : 'text-slate-500'}`}>
                              {item.expiryDate ? `Exp: ${formatPKTDate(item.expiryDate)}` : 'No Expiry'}
                              {item.isBatchExpired ? ' (EXPIRED)' : ''}
                            </div>
                          </td>
                          <td className="py-2 px-3 text-[11px] text-slate-600">
                            {item.binCode ? `${item.zoneName || 'Zone'} / ${item.binCode}` : 'General WH'}
                          </td>
                          <td className="py-2 px-3 text-right font-mono-num">
                            <div className="font-semibold text-slate-900">{Number(item.systemQty).toFixed(3)}</div>
                            {Number(item.systemReservedQty) > 0 && (
                              <div className="text-[10px] text-slate-500">Res: {Number(item.systemReservedQty).toFixed(1)}</div>
                            )}
                          </td>
                          <td className="py-2 px-3 text-right">
                            <input
                              type="number"
                              step="0.001"
                              min="0"
                              disabled={!isSessionEditable || activeSession.status === 'DRAFT'}
                              value={edit.physicalGoodQty}
                              onChange={(e) =>
                                setLineEdits((prev) => ({
                                  ...prev,
                                  [item.id]: { ...edit, physicalGoodQty: e.target.value },
                                }))
                              }
                              placeholder="0.000"
                              className="w-24 px-2 py-1 text-right font-mono-num text-xs bg-white border border-slate-300 rounded focus:outline-none focus:border-[#14532D] disabled:bg-slate-100"
                            />
                          </td>
                          <td className="py-2 px-3 text-right">
                            <input
                              type="number"
                              step="0.001"
                              min="0"
                              disabled={!isSessionEditable || activeSession.status === 'DRAFT'}
                              value={edit.damagedFoundQty}
                              onChange={(e) =>
                                setLineEdits((prev) => ({
                                  ...prev,
                                  [item.id]: { ...edit, damagedFoundQty: e.target.value },
                                }))
                              }
                              className="w-20 px-2 py-1 text-right font-mono-num text-xs bg-white border border-slate-300 rounded focus:outline-none focus:border-[#14532D] disabled:bg-slate-100"
                            />
                          </td>
                          <td className="py-2 px-3 text-right">
                            <input
                              type="number"
                              step="0.001"
                              min="0"
                              disabled={!isSessionEditable || activeSession.status === 'DRAFT'}
                              value={edit.expiredFoundQty}
                              onChange={(e) =>
                                setLineEdits((prev) => ({
                                  ...prev,
                                  [item.id]: { ...edit, expiredFoundQty: e.target.value },
                                }))
                              }
                              className="w-20 px-2 py-1 text-right font-mono-num text-xs bg-white border border-slate-300 rounded focus:outline-none focus:border-[#14532D] disabled:bg-slate-100"
                            />
                          </td>
                          <td className="py-2 px-3 text-right font-mono-num">
                            {liveVar === null ? (
                              <span className="text-slate-400">—</span>
                            ) : (
                              <span
                                className={
                                  liveVar < 0
                                    ? 'text-red-700 font-semibold'
                                    : liveVar > 0
                                      ? 'text-[#059669] font-semibold'
                                      : 'text-slate-700'
                                }
                              >
                                {liveVar > 0 ? `+${liveVar.toFixed(3)}` : liveVar.toFixed(3)}
                              </span>
                            )}
                          </td>
                          <td className="py-2 px-3">
                            <div className="font-medium">
                              <StatusText status={item.recountRequired ? 'RECOUNT_REQUIRED' : item.varianceType} />
                            </div>
                            {item.isMaterialVariance && (
                              <div className="text-[10px] text-red-700 font-semibold">Material</div>
                            )}
                            {item.recountCount > 0 && (
                              <div className="text-[10px] text-slate-500">Recounts: {item.recountCount}</div>
                            )}
                          </td>
                          <td className="py-2 px-3">
                            <input
                              type="text"
                              disabled={!isSessionEditable || activeSession.status === 'DRAFT'}
                              value={edit.notes}
                              onChange={(e) =>
                                setLineEdits((prev) => ({
                                  ...prev,
                                  [item.id]: { ...edit, notes: e.target.value },
                                }))
                              }
                              placeholder="Remark..."
                              className="w-32 px-2 py-1 text-xs bg-white border border-slate-300 rounded focus:outline-none focus:border-[#14532D] disabled:bg-slate-100"
                            />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* TAB 2: VARIANCE & EXCEPTION REPORTS */}
      {subTab === 'reports' && (
        <div className="space-y-4">
          <div className="bg-white border border-slate-200 rounded-lg p-3.5 flex flex-wrap items-center justify-between gap-3 no-print">
            <div className="flex flex-wrap items-center gap-3">
              <div>
                <label className="block text-[11px] font-medium text-slate-500 mb-1">Warehouse Filter</label>
                <select
                  value={reportWarehouseId}
                  onChange={(e) => setReportWarehouseId(e.target.value)}
                  className="px-2.5 py-1.5 text-xs bg-white border border-slate-300 rounded-md"
                >
                  <option value="">All Warehouses</option>
                  {overview.warehouses.map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-500 mb-1">Exception Category</label>
                <select
                  value={reportVarianceFilter}
                  onChange={(e) => setReportVarianceFilter(e.target.value)}
                  className="px-2.5 py-1.5 text-xs bg-white border border-slate-300 rounded-md"
                >
                  <option value="ALL">All Exceptions (Shortage, Excess, Damaged, Expired)</option>
                  <option value="SHORTAGE">Shortages Only</option>
                  <option value="EXCESS">Excess Stock Only</option>
                  <option value="DAMAGED">Damaged Stock Only</option>
                  <option value="EXPIRED">Expired Stock Only</option>
                  <option value="MATERIAL">Material Variances Only</option>
                </select>
              </div>
            </div>
            {varianceReport && (
              <div className="flex items-center gap-5 text-xs">
                <div>
                  <span className="text-slate-500">Inventory Accuracy:</span>{' '}
                  <strong className="font-mono-num text-[#059669]">{varianceReport.accuracyPct}%</strong>
                </div>
                <div>
                  <span className="text-slate-500">Shortage Loss:</span>{' '}
                  <strong className="font-mono-num text-red-700">{formatPKR(varianceReport.shortageValue)}</strong>
                </div>
                <div>
                  <span className="text-slate-500">Excess Gain:</span>{' '}
                  <strong className="font-mono-num text-[#059669]">{formatPKR(varianceReport.excessValue)}</strong>
                </div>
                <div>
                  <span className="text-slate-500">Dmg / Exp Write-Off:</span>{' '}
                  <strong className="font-mono-num text-amber-700">
                    {formatPKR((varianceReport.damagedValue || 0) + (varianceReport.expiredValue || 0))}
                  </strong>
                </div>
              </div>
            )}
          </div>

          <DataTable<any>
            rows={varianceReport?.rows || []}
            pageSize={12}
            searchPlaceholder="Search SKU, batch, warehouse, or session #..."
            searchFilter={(r, q) =>
              `${r.sessionNumber} ${r.sku} ${r.productName} ${r.batchNumber} ${r.warehouseName}`.toLowerCase().includes(q)
            }
            emptyMessage="No variance exceptions match the selected filter."
            columns={[
              { key: 'sess', header: 'Session #', render: (r) => <span className="font-mono-num font-medium">{r.sessionNumber}</span> },
              { key: 'wh', header: 'Warehouse', render: (r) => r.warehouseName },
              {
                key: 'prod',
                header: 'Product & Batch',
                render: (r) => (
                  <div>
                    <div className="font-semibold text-slate-900">{r.sku} · {r.productName}</div>
                    <div className="text-[11px] font-mono-num text-slate-500">Batch: {r.batchNumber}</div>
                  </div>
                ),
              },
              { key: 'sys', header: 'System', align: 'right', render: (r) => Number(r.systemQty).toFixed(3) },
              { key: 'short', header: 'Shortage', align: 'right', render: (r) => r.shortageQty > 0 ? <span className="text-red-700 font-semibold">-{r.shortageQty}</span> : '—' },
              { key: 'exc', header: 'Excess', align: 'right', render: (r) => r.excessQty > 0 ? <span className="text-[#059669] font-semibold">+{r.excessQty}</span> : '—' },
              { key: 'dmg', header: 'Damaged', align: 'right', render: (r) => r.damagedFoundQty > 0 ? <span className="text-amber-700 font-semibold">{r.damagedFoundQty}</span> : '—' },
              { key: 'exp', header: 'Expired', align: 'right', render: (r) => r.expiredFoundQty > 0 ? <span className="text-red-700 font-semibold">{r.expiredFoundQty}</span> : '—' },
              { key: 'net', header: 'Net Impact', align: 'right', render: (r) => formatPKR(r.netVarianceValue) },
              {
                key: 'vouch',
                header: 'Adjustment Voucher',
                render: (r) => (
                  <span className="font-mono-num text-xs">
                    {r.voucherNumber || <StatusText status={r.sessionStatus} />}
                  </span>
                ),
              },
            ]}
          />
        </div>
      )}

      {/* TAB 3: STOCK ADJUSTMENT VOUCHERS */}
      {subTab === 'vouchers' && (
        <DataTable
          rows={overview.vouchers}
          pageSize={10}
          searchPlaceholder="Search SAV #, session #, or warehouse..."
          searchFilter={(r, q) =>
            `${r.voucherNumber} ${r.sessionNumber} ${r.warehouseName}`.toLowerCase().includes(q)
          }
          emptyMessage="No stock adjustment vouchers posted yet."
          columns={[
            { key: 'vno', header: 'Voucher #', render: (r) => <span className="font-mono-num font-semibold text-[#14532D]">{r.voucherNumber}</span> },
            { key: 'sno', header: 'Count Session', render: (r) => <span className="font-mono-num">{r.sessionNumber}</span> },
            { key: 'wh', header: 'Warehouse', render: (r) => r.warehouseName },
            { key: 'dt', header: 'Voucher Date', render: (r) => <span className="font-mono-num">{formatPKTDate(r.voucherDate)}</span> },
            { key: 'sh', header: 'Short / Exc Qty', align: 'right', render: (r) => `-${r.totalShortageQty} / +${r.totalExcessQty}` },
            { key: 'de', header: 'Dmg / Exp Qty', align: 'right', render: (r) => `${r.totalDamagedQty} / ${r.totalExpiredQty}` },
            { key: 'net', header: 'Net GL Impact', align: 'right', render: (r) => formatPKR(r.netAdjustmentValue) },
            { key: 'je', header: 'GL Voucher', render: (r) => <span className="font-mono-num">{r.journalVoucherNumber || 'N/A'}</span> },
            { key: 'st', header: 'Status', render: (r) => <StatusText status={r.status} /> },
            {
              key: 'act',
              header: 'Audit',
              render: (r) => (
                <button
                  type="button"
                  onClick={async () => {
                    const detail = await apiFetch<any>(`/api/v1/stock-count/sessions/${r.sessionId}`);
                    setVoucherDetailModal(detail);
                  }}
                  className="text-xs font-semibold text-[#14532D] hover:underline whitespace-nowrap"
                >
                  View Lines
                </button>
              ),
            },
          ]}
        />
      )}

      {/* TAB 4: RECOUNTS & AUDIT TRAIL */}
      {subTab === 'recounts_audit' && (
        <div className="space-y-6">
          <div>
            <h3 className="text-xs font-semibold text-slate-800 mb-2">Recount Requests & Verifications ({overview.recounts.length})</h3>
            <DataTable
              rows={overview.recounts}
              pageSize={8}
              emptyMessage="No recount requests logged."
              columns={[
                { key: 's', header: 'Session #', render: (r) => <span className="font-mono-num font-medium">{r.sessionNumber}</span> },
                { key: 'rnd', header: 'Round', align: 'right', render: (r) => `#${r.roundNo}` },
                { key: 'prod', header: 'SKU / Batch', render: (r) => `${r.sku} (${r.batchNumber})` },
                { key: 'prev', header: 'Prev Good/Dmg/Exp', render: (r) => `${r.previousGoodQty ?? '—'} / ${r.previousDamagedQty ?? '—'} / ${r.previousExpiredQty ?? '—'}` },
                { key: 'rec', header: 'Recounted Good/Dmg/Exp', render: (r) => `${r.recountedGoodQty ?? 'Pending'} / ${r.recountedDamagedQty ?? '—'} / ${r.recountedExpiredQty ?? '—'}` },
                { key: 'rsn', header: 'Reason', render: (r) => r.reason },
                { key: 'st', header: 'Status', render: (r) => <StatusText status={r.status} /> },
              ]}
            />
          </div>

          <div>
            <h3 className="text-xs font-semibold text-slate-800 mb-2">Stock Count & Reconciliation Audit Log ({overview.auditTrail.length})</h3>
            <DataTable
              rows={overview.auditTrail}
              pageSize={10}
              emptyMessage="No stock count audit records logged."
              columns={[
                { key: 'ts', header: 'Timestamp', render: (r) => <span className="font-mono-num text-[11px]">{new Date(r.createdAt).toLocaleString()}</span> },
                { key: 'act', header: 'Action', render: (r) => <span className="font-semibold text-slate-800">{r.action.replace(/_/g, ' ')}</span> },
                { key: 'ent', header: 'Entity', render: (r) => r.entityType.replace(/_/g, ' ') },
                { key: 'usr', header: 'Actor', render: (r) => r.userEmail || r.userId },
                {
                  key: 'det',
                  header: 'Details',
                  render: (r) => (
                    <span className="text-[11px] text-slate-600 font-mono-num">
                      {r.newValues ? JSON.stringify(r.newValues).slice(0, 95) : '—'}
                    </span>
                  ),
                },
              ]}
            />
          </div>
        </div>
      )}

      {/* TAB 5: GOVERNANCE & THRESHOLDS */}
      {subTab === 'policy' && (
        <form onSubmit={handleSavePolicy} className="bg-white border border-slate-200 rounded-lg p-5 max-w-2xl space-y-4">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">Material Variance & Control Policy</h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Define materiality thresholds requiring management authorization and segregation of duties before inventory adjustments can be posted.
            </p>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Material Qty Threshold (Units)</label>
              <input
                type="number"
                step="0.001"
                min="0"
                value={policyForm.materialVarianceQtyThreshold}
                onChange={(e) => setPolicyForm({ ...policyForm, materialVarianceQtyThreshold: e.target.value })}
                className="w-full px-3 py-1.5 text-xs border border-slate-300 rounded-md font-mono-num"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Material % Threshold</label>
              <input
                type="number"
                step="0.01"
                min="0"
                max="100"
                value={policyForm.materialVariancePctThreshold}
                onChange={(e) => setPolicyForm({ ...policyForm, materialVariancePctThreshold: e.target.value })}
                className="w-full px-3 py-1.5 text-xs border border-slate-300 rounded-md font-mono-num"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Material Value (PKR)</label>
              <input
                type="number"
                step="0.01"
                min="0"
                value={policyForm.materialVarianceValueThreshold}
                onChange={(e) => setPolicyForm({ ...policyForm, materialVarianceValueThreshold: e.target.value })}
                className="w-full px-3 py-1.5 text-xs border border-slate-300 rounded-md font-mono-num"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Default Stock Lock Mode</label>
              <select
                value={policyForm.defaultLockMode}
                onChange={(e) =>
                  setPolicyForm({
                    ...policyForm,
                    defaultLockMode: e.target.value === 'SAFE_RECONCILE' ? 'SAFE_RECONCILE' : 'LOCKED',
                  })
                }
                className="w-full px-3 py-1.5 text-xs border border-slate-300 rounded-md bg-white"
              >
                <option value="LOCKED">Locked (Block Stock Movements During Count)</option>
                <option value="SAFE_RECONCILE">Safe Reconcile (Allow Movements & Validate)</option>
              </select>
            </div>
          </div>

          <div className="space-y-2 pt-1">
            <label className="flex items-center gap-2 text-xs text-slate-700">
              <input
                type="checkbox"
                checked={policyForm.requireDualApprovalForMaterial}
                onChange={(e) =>
                  setPolicyForm({ ...policyForm, requireDualApprovalForMaterial: e.target.checked })
                }
              />
              Enforce Segregation of Duties (Approver must differ from Submitter on material variances)
            </label>
            <label className="flex items-center gap-2 text-xs text-slate-700">
              <input
                type="checkbox"
                checked={policyForm.autoPostAccounting}
                onChange={(e) => setPolicyForm({ ...policyForm, autoPostAccounting: e.target.checked })}
              />
              Auto-post Double-Entry Accounting journal entries when Adjustment Vouchers are posted
            </label>
          </div>

          {can('stock_count', 'edit') && (
            <div className="pt-2">
              <button
                type="submit"
                className="px-4 py-2 text-xs font-semibold text-white bg-[#14532D] rounded-md hover:bg-[#0F3F22]"
              >
                Save Governance Policy
              </button>
            </div>
          )}
        </form>
      )}

      {/* CREATE STOCK COUNT SESSION MODAL */}
      <Modal open={openCreate} title="Create Physical Stock Count Session" onClose={() => setOpenCreate(false)}>
        <form onSubmit={handleCreateSession} className="space-y-3.5 text-xs">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block font-medium text-slate-700 mb-1">Warehouse</label>
              <select
                required
                value={createForm.warehouseId}
                onChange={(e) =>
                  setCreateForm({
                    ...createForm,
                    warehouseId: e.target.value,
                    selectedBatchIds: [],
                    selectedZoneId: '',
                  })
                }
                className="w-full px-3 py-1.5 border border-slate-300 rounded-md bg-white"
              >
                <option value="">Select warehouse...</option>
                {overview.warehouses.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name} ({w.code})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">Count Date</label>
              <input
                type="date"
                required
                value={createForm.countDate}
                onChange={(e) => setCreateForm({ ...createForm, countDate: e.target.value })}
                className="w-full px-3 py-1.5 border border-slate-300 rounded-md font-mono-num"
              />
            </div>
          </div>

          <div>
            <label className="block font-medium text-slate-700 mb-1">Session Title</label>
            <input
              type="text"
              required
              placeholder="e.g., Monthly Cycle Count - Beverages & Tea Batches"
              value={createForm.title}
              onChange={(e) => setCreateForm({ ...createForm, title: e.target.value })}
              className="w-full px-3 py-1.5 border border-slate-300 rounded-md"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block font-medium text-slate-700 mb-1">Count Scope</label>
              <select
                value={createForm.countScope}
                onChange={(e) =>
                  setCreateForm({
                    ...createForm,
                    countScope: e.target.value as any,
                    selectedProductIds: [],
                    selectedBatchIds: [],
                    selectedZoneId: '',
                  })
                }
                className="w-full px-3 py-1.5 border border-slate-300 rounded-md bg-white"
              >
                <option value="FULL_WAREHOUSE">Full Warehouse</option>
                <option value="PRODUCT_SELECTION">Product Selection</option>
                <option value="BATCH_SELECTION">Batch Selection</option>
                <option value="ZONE_BIN">Warehouse Zone / Rack Bins</option>
              </select>
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">Stock Movement Control</label>
              <select
                value={createForm.countLockMode}
                onChange={(e) =>
                  setCreateForm({
                    ...createForm,
                    countLockMode: e.target.value as any,
                  })
                }
                className="w-full px-3 py-1.5 border border-slate-300 rounded-md bg-white"
              >
                <option value="LOCKED">Locked (Freeze Movements During Count)</option>
                <option value="SAFE_RECONCILE">Safe Reconcile (Allow Live Movements)</option>
              </select>
            </div>
          </div>

          {createForm.countScope === 'PRODUCT_SELECTION' && (
            <div className="border border-slate-200 rounded-md p-2.5 max-h-40 overflow-y-auto space-y-1.5">
              <div className="font-medium text-slate-700">Select Products ({createForm.selectedProductIds.length})</div>
              {overview.products.map((p) => (
                <label key={p.id} className="flex items-center gap-2 text-xs text-slate-700">
                  <input
                    type="checkbox"
                    checked={createForm.selectedProductIds.includes(p.id)}
                    onChange={(e) =>
                      setCreateForm((prev) => ({
                        ...prev,
                        selectedProductIds: e.target.checked
                          ? [...prev.selectedProductIds, p.id]
                          : prev.selectedProductIds.filter((x) => x !== p.id),
                      }))
                    }
                  />
                  <span>
                    <strong className="font-mono-num">{p.sku}</strong> — {p.name}
                  </span>
                </label>
              ))}
            </div>
          )}

          {createForm.countScope === 'BATCH_SELECTION' && (
            <div className="border border-slate-200 rounded-md p-2.5 max-h-44 overflow-y-auto space-y-1.5">
              <div className="font-medium text-slate-700">
                Select Batches in Warehouse ({createForm.selectedBatchIds.length})
              </div>
              {warehouseBatches.length === 0 ? (
                <div className="text-slate-500">No batches found for selected warehouse.</div>
              ) : (
                warehouseBatches.map((b) => (
                  <label key={b.id} className="flex items-center justify-between gap-2 text-xs text-slate-700">
                    <span className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={createForm.selectedBatchIds.includes(b.id)}
                        onChange={(e) =>
                          setCreateForm((prev) => ({
                            ...prev,
                            selectedBatchIds: e.target.checked
                              ? [...prev.selectedBatchIds, b.id]
                              : prev.selectedBatchIds.filter((x) => x !== b.id),
                          }))
                        }
                      />
                      <span className="font-mono-num font-medium">{b.batchNumber}</span> — {b.sku}
                    </span>
                    <span className="font-mono-num text-slate-500">
                      Avail: {b.availableQty} {b.isExpired ? '(EXPIRED)' : ''}
                    </span>
                  </label>
                ))
              )}
            </div>
          )}

          {createForm.countScope === 'ZONE_BIN' && (
            <div>
              <label className="block font-medium text-slate-700 mb-1">Warehouse Zone</label>
              <select
                required
                value={createForm.selectedZoneId}
                onChange={(e) => setCreateForm({ ...createForm, selectedZoneId: e.target.value })}
                className="w-full px-3 py-1.5 border border-slate-300 rounded-md bg-white"
              >
                <option value="">Select zone...</option>
                {warehouseZones.map((z) => (
                  <option key={z.id} value={z.id}>
                    {z.name} ({z.zoneCode})
                  </option>
                ))}
              </select>
            </div>
          )}

          <label className="flex items-center gap-2 text-slate-700">
            <input
              type="checkbox"
              checked={createForm.startImmediately}
              onChange={(e) => setCreateForm({ ...createForm, startImmediately: e.target.checked })}
            />
            Start count immediately (snapshot balances and activate lock/control mode)
          </label>

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => setOpenCreate(false)}
              className="px-3 py-1.5 border border-slate-300 rounded-md text-slate-700"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="inline-flex items-center gap-1 px-4 py-1.5 bg-[#14532D] text-white font-semibold rounded-md hover:bg-[#0F3F22]"
            >
              <Plus className="w-3.5 h-3.5" /> Create Count Sheet
            </button>
          </div>
        </form>
      </Modal>

      {/* REQUEST RECOUNT MODAL */}
      <Modal
        open={openRecountModal}
        title="Trigger Physical Recount Workflow"
        onClose={() => setOpenRecountModal(false)}
      >
        <form onSubmit={handleRequestRecount} className="space-y-3 text-xs">
          <p className="text-slate-600">
            {recountSelection.length > 0
              ? `Flagging ${recountSelection.length} selected line(s) for physical recount verification.`
              : 'No specific lines checked — all lines currently showing variances will be flagged for recount.'}
          </p>
          <div>
            <label className="block font-medium text-slate-700 mb-1">Recount Reason / Instructions</label>
            <textarea
              required
              rows={3}
              value={recountReason}
              onChange={(e) => setRecountReason(e.target.value)}
              placeholder="e.g., Verify top-shelf cartons on Rack B-04 and recheck expired pouch dates"
              className="w-full px-3 py-2 border border-slate-300 rounded-md"
            />
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setOpenRecountModal(false)} className="px-3 py-1.5 border border-slate-300 rounded-md">
              Cancel
            </button>
            <button type="submit" className="px-4 py-1.5 bg-amber-700 text-white font-semibold rounded-md">
              Confirm Recount Request
            </button>
          </div>
        </form>
      </Modal>

      {/* TOGGLE LOCK MODAL */}
      <Modal
        open={Boolean(openLockModal)}
        title={openLockModal?.lockStock ? 'Lock Warehouse Scope' : 'Switch to Safe Reconcile Mode'}
        onClose={() => setOpenLockModal(null)}
      >
        <form onSubmit={handleToggleLock} className="space-y-3 text-xs">
          <p className="text-slate-600">
            {openLockModal?.lockStock
              ? 'Locking prevents external dispatches, receipts, or transfers on the counted scope until reconciliation finishes.'
              : 'Safe Reconcile permits live warehouse operations while reconciling interim stock movements at adjustment posting.'}
          </p>
          <div>
            <label className="block font-medium text-slate-700 mb-1">Audit Reason</label>
            <input
              type="text"
              required
              value={lockReason}
              onChange={(e) => setLockReason(e.target.value)}
              placeholder="Reason for changing stock control mode..."
              className="w-full px-3 py-1.5 border border-slate-300 rounded-md"
            />
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setOpenLockModal(null)} className="px-3 py-1.5 border border-slate-300 rounded-md">
              Cancel
            </button>
            <button type="submit" className="px-4 py-1.5 bg-[#14532D] text-white font-semibold rounded-md">
              Update Stock Control
            </button>
          </div>
        </form>
      </Modal>

      {/* REJECT MODAL */}
      <Modal open={Boolean(openRejectModal)} title="Reject Stock Count Session" onClose={() => setOpenRejectModal(null)}>
        <form onSubmit={handleRejectSession} className="space-y-3 text-xs">
          <div>
            <label className="block font-medium text-slate-700 mb-1">Rejection Reason</label>
            <textarea
              required
              rows={3}
              value={rejectReason}
              onChange={(e) => setRejectReason(e.target.value)}
              placeholder="Explain discrepancy or audit rejection reason..."
              className="w-full px-3 py-2 border border-slate-300 rounded-md"
            />
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setOpenRejectModal(null)} className="px-3 py-1.5 border border-slate-300 rounded-md">
              Cancel
            </button>
            <button type="submit" className="px-4 py-1.5 bg-red-700 text-white font-semibold rounded-md">
              Reject & Release Lock
            </button>
          </div>
        </form>
      </Modal>

      {/* POST ADJUSTMENT VOUCHER MODAL */}
      <Modal
        open={Boolean(openPostModal)}
        title="Post Approved Stock Adjustment Voucher"
        onClose={() => setOpenPostModal(null)}
      >
        <form onSubmit={handlePostAdjustment} className="space-y-3 text-xs">
          <p className="text-slate-600">
            Posting executes approved stock movements via FEFO/Stock-In services, records before/after batch & bin balances, posts Double-Entry GL adjustments, and releases any stock lock.
          </p>
          <div>
            <label className="block font-medium text-slate-700 mb-1">Adjustment Voucher Date</label>
            <input
              type="date"
              required
              value={postForm.voucherDate}
              onChange={(e) => setPostForm({ ...postForm, voucherDate: e.target.value })}
              className="w-full px-3 py-1.5 border border-slate-300 rounded-md font-mono-num"
            />
          </div>
          <div>
            <label className="block font-medium text-slate-700 mb-1">Posting Remarks</label>
            <input
              type="text"
              value={postForm.notes}
              onChange={(e) => setPostForm({ ...postForm, notes: e.target.value })}
              placeholder="Optional voucher narration..."
              className="w-full px-3 py-1.5 border border-slate-300 rounded-md"
            />
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setOpenPostModal(null)} className="px-3 py-1.5 border border-slate-300 rounded-md">
              Cancel
            </button>
            <button type="submit" className="px-4 py-1.5 bg-[#14532D] text-white font-semibold rounded-md">
              Confirm & Post Adjustment Voucher
            </button>
          </div>
        </form>
      </Modal>

      {/* PRINTABLE COUNT SHEET MODAL */}
      <Modal
        open={openPrintSheet && Boolean(sessionDetail)}
        title={`Count Sheet — ${activeSession?.sessionNumber || ''}`}
        onClose={() => setOpenPrintSheet(false)}
      >
        {sessionDetail && activeSession && (
          <div className="space-y-4 text-xs">
            <div className="flex items-center justify-between border-b border-slate-200 pb-3 no-print">
              <label className="flex items-center gap-2 text-slate-700 font-medium">
                <input
                  type="checkbox"
                  checked={blindPrint}
                  onChange={(e) => setBlindPrint(e.target.checked)}
                />
                Blind Count Sheet (Hide System Quantities)
              </label>
              <button
                type="button"
                onClick={() => window.print()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-[#14532D] text-white font-semibold rounded-md"
              >
                <Printer className="w-3.5 h-3.5" /> Print Sheet
              </button>
            </div>

            <div className="border border-slate-200 rounded p-4 space-y-3">
              <div className="flex justify-between items-start border-b border-slate-200 pb-2">
                <div>
                  <div className="text-sm font-bold text-slate-900">PHYSICAL STOCK COUNT SHEET</div>
                  <div className="text-slate-600">{activeSession.title}</div>
                </div>
                <div className="text-right font-mono-num">
                  <div className="font-bold">{activeSession.sessionNumber}</div>
                  <div>Date: {formatPKTDate(activeSession.countDate)}</div>
                </div>
              </div>
              <div className="text-[11px] text-slate-600">
                Warehouse: <strong>{activeSession.warehouseName}</strong> · Branch: <strong>{activeSession.branchName}</strong> · Mode: {activeSession.countLockMode}
              </div>

              <table className="w-full border-collapse text-[11px]">
                <thead>
                  <tr className="border-b border-slate-300 bg-slate-50">
                    <th className="py-1.5 px-2 text-left">#</th>
                    <th className="py-1.5 px-2 text-left">SKU & Product</th>
                    <th className="py-1.5 px-2 text-left">Batch / Expiry</th>
                    <th className="py-1.5 px-2 text-left">Bin</th>
                    {!blindPrint && <th className="py-1.5 px-2 text-right">System Qty</th>}
                    <th className="py-1.5 px-2 text-right">Good Qty</th>
                    <th className="py-1.5 px-2 text-right">Damaged</th>
                    <th className="py-1.5 px-2 text-right">Expired</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {sessionDetail.items.map((item) => (
                    <tr key={item.id}>
                      <td className="py-1.5 px-2 font-mono-num">{item.lineNumber}</td>
                      <td className="py-1.5 px-2">{item.sku} — {item.productName}</td>
                      <td className="py-1.5 px-2 font-mono-num">
                        {item.batchNumber} {item.expiryDate ? `(${item.expiryDate})` : ''}
                      </td>
                      <td className="py-1.5 px-2">{item.binCode || '—'}</td>
                      {!blindPrint && (
                        <td className="py-1.5 px-2 text-right font-mono-num">{Number(item.systemQty).toFixed(3)}</td>
                      )}
                      <td className="py-1.5 px-2 text-right font-mono-num">
                        {item.physicalGoodQty !== null ? Number(item.physicalGoodQty).toFixed(3) : '________'}
                      </td>
                      <td className="py-1.5 px-2 text-right font-mono-num">
                        {Number(item.damagedFoundQty) > 0 ? Number(item.damagedFoundQty).toFixed(3) : '______'}
                      </td>
                      <td className="py-1.5 px-2 text-right font-mono-num">
                        {Number(item.expiredFoundQty) > 0 ? Number(item.expiredFoundQty).toFixed(3) : '______'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>

              <div className="grid grid-cols-3 gap-4 pt-6 text-[11px] text-slate-600">
                <div className="border-t border-slate-400 pt-1">Counted By (Signature & Date)</div>
                <div className="border-t border-slate-400 pt-1">Verified By (Warehouse Lead)</div>
                <div className="border-t border-slate-400 pt-1">Approved By (Manager / Audit)</div>
              </div>
            </div>
          </div>
        )}
      </Modal>

      {/* VOUCHER LINES MODAL */}
      <Modal
        open={Boolean(voucherDetailModal)}
        title={`Adjustment Voucher — ${voucherDetailModal?.voucher?.voucherNumber || ''}`}
        onClose={() => setVoucherDetailModal(null)}
      >
        {voucherDetailModal?.voucher && (
          <div className="space-y-3 text-xs">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 bg-slate-50 border border-slate-200 rounded p-3">
              <div>
                <div className="text-slate-500">Voucher #</div>
                <div className="font-mono-num font-bold">{voucherDetailModal.voucher.voucherNumber}</div>
              </div>
              <div>
                <div className="text-slate-500">Session #</div>
                <div className="font-mono-num font-semibold">{voucherDetailModal.session.sessionNumber}</div>
              </div>
              <div>
                <div className="text-slate-500">GL Entry</div>
                <div className="font-mono-num font-semibold">{voucherDetailModal.voucher.journalVoucherNumber || 'N/A'}</div>
              </div>
              <div>
                <div className="text-slate-500">Net Adjustment</div>
                <div className="font-mono-num font-bold">{formatPKR(voucherDetailModal.voucher.netAdjustmentValue)}</div>
              </div>
            </div>

            <div className="overflow-x-auto border border-slate-200 rounded">
              <table className="w-full text-left border-collapse text-[11px]">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <th className="py-2 px-2.5">SKU & Batch</th>
                    <th className="py-2 px-2.5">Adjustment Kind</th>
                    <th className="py-2 px-2.5 text-right">Before Avail</th>
                    <th className="py-2 px-2.5 text-right">After Avail</th>
                    <th className="py-2 px-2.5 text-right">Before Dmg</th>
                    <th className="py-2 px-2.5 text-right">After Dmg</th>
                    <th className="py-2 px-2.5 text-right">Delta Qty</th>
                    <th className="py-2 px-2.5 text-right">Value</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {(voucherDetailModal.voucherItems || []).length === 0 ? (
                    <tr>
                      <td colSpan={8} className="py-4 text-center text-slate-500">
                        Zero-variance count verification voucher (all physical balances matched system).
                      </td>
                    </tr>
                  ) : (
                    voucherDetailModal.voucherItems.map((vi: any) => (
                      <tr key={vi.id}>
                        <td className="py-2 px-2.5">
                          <div className="font-semibold">{vi.sku}</div>
                          <div className="text-slate-500 font-mono-num">{vi.batchNumber}</div>
                        </td>
                        <td className="py-2 px-2.5">{vi.adjustmentKind.replace(/_/g, ' ')}</td>
                        <td className="py-2 px-2.5 text-right font-mono-num">{vi.beforeAvailableQty}</td>
                        <td className="py-2 px-2.5 text-right font-mono-num font-semibold">{vi.afterAvailableQty}</td>
                        <td className="py-2 px-2.5 text-right font-mono-num">{vi.beforeDamagedQty}</td>
                        <td className="py-2 px-2.5 text-right font-mono-num">{vi.afterDamagedQty}</td>
                        <td className="py-2 px-2.5 text-right font-mono-num font-semibold">{vi.adjustmentQty}</td>
                        <td className="py-2 px-2.5 text-right font-mono-num">{formatPKR(vi.totalValue)}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
