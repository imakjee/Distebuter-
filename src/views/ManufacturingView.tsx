import React, { useEffect, useMemo, useState } from 'react';
import { apiFetch } from '../lib/api.ts';
import { formatNumber, formatPKR, formatPKTDate } from '../lib/pk-validators.ts';
import { useAuth } from '../context/AuthContext.tsx';
import { DataTable, FeedbackBanner, Modal, PageHeader, StatTile, StatusText } from '../components/ErpUi.tsx';

type MfgTab =
  | 'raw_bom'
  | 'planning_orders'
  | 'req_issues'
  | 'completion_qc'
  | 'repacking'
  | 'reports_trace';

export function ManufacturingView({ onNavigate }: { onNavigate?: (tab: string) => void }) {
  const { erpUser, can, refreshSession } = useAuth();
  const [tab, setTab] = useState<MfgTab>('raw_bom');
  const [data, setData] = useState<any>(null);
  const [reports, setReports] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState<{ text: string; type: 'error' | 'success' } | null>(null);

  // Modals
  const [openConfig, setOpenConfig] = useState(false);
  const [openRm, setOpenRm] = useState(false);
  const [openMrpPr, setOpenMrpPr] = useState(false);
  const [openBom, setOpenBom] = useState(false);
  const [openPlan, setOpenPlan] = useState(false);
  const [openMo, setOpenMo] = useState(false);
  const [openReq, setOpenReq] = useState(false);
  const [openIssue, setOpenIssue] = useState(false);
  const [openReturn, setOpenReturn] = useState(false);
  const [openWastage, setOpenWastage] = useState(false);
  const [openQc, setOpenQc] = useState(false);
  const [openComplete, setOpenComplete] = useState(false);
  const [openRepack, setOpenRepack] = useState(false);

  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Karachi' });

  // Forms
  const [cfgForm, setCfgForm] = useState({
    enableRepacking: true,
    enableQualityInspection: true,
    requireQcBeforeFgReceipt: false,
    autoPostAccounting: true,
  });

  const [rmForm, setRmForm] = useState({
    sku: '',
    name: '',
    productRole: 'RAW_MATERIAL',
    baseUnitId: '',
    purchasePrice: '',
    minStockQty: '50',
  });

  const [mrpForm, setMrpForm] = useState({
    warehouseId: '',
    supplierId: '',
    productId: '',
    unitId: '',
    qty: '',
    unitPrice: '',
    notes: 'MRP Raw Material Shortage Requisition',
  });

  const [bomForm, setBomForm] = useState({
    bomCode: '',
    name: '',
    version: '1.0',
    bomType: 'PRODUCTION',
    productId: '',
    outputUnitId: '',
    outputQty: '100',
    standardLaborCost: '0',
    standardOverheadCost: '0',
    standardMachineryCost: '0',
    standardScrapPct: '0',
    shelfLifeDays: '365',
    items: [{ componentProductId: '', unitId: '', qtyPerBatch: '', wastagePct: '2' }],
  });

  const [planForm, setPlanForm] = useState({
    warehouseId: '',
    title: '',
    planPeriod: today.slice(0, 7),
    startDate: today,
    endDate: today,
    productId: '',
    bomId: '',
    unitId: '',
    plannedQty: '100',
    notes: '',
  });

  const [moForm, setMoForm] = useState({
    sourceWarehouseId: '',
    targetWarehouseId: '',
    productionPlanId: '',
    bomId: '',
    productId: '',
    outputUnitId: '',
    plannedQty: '100',
    plannedStartDate: today,
    plannedEndDate: today,
    targetBatchNumber: '',
    notes: '',
  });

  const [reqForm, setReqForm] = useState({
    manufacturingOrderId: '',
    requiredDate: today,
    productId: '',
    unitId: '',
    requestedQty: '',
    notes: '',
  });

  const [issueForm, setIssueForm] = useState({
    moId: '',
    requisitionId: '',
    issueDate: today,
    items: [{ productId: '', unitId: '', qty: '', specificBatchId: '' }],
    notes: '',
  });

  const [retForm, setRetForm] = useState({
    moId: '',
    returnDate: today,
    productId: '',
    batchId: '',
    unitId: '',
    qty: '',
    notes: '',
  });

  const [wasteForm, setWasteForm] = useState({
    warehouseId: '',
    manufacturingOrderId: '',
    productId: '',
    batchId: '',
    wastageDate: today,
    wastageStage: 'IN_PROCESS',
    reason: 'SPILLAGE',
    qtyBaseUnits: '',
    scrapRecoveredAmount: '0',
    deductFromWarehouse: false,
    notes: '',
  });

  const [qcForm, setQcForm] = useState({
    warehouseId: '',
    referenceType: 'MANUFACTURING_ORDER',
    manufacturingOrderId: '',
    productId: '',
    batchNumber: '',
    inspectionDate: today,
    sampleSizeQty: '10',
    passedQty: '10',
    failedQty: '0',
    result: 'PASSED',
    inspectorName: erpUser?.fullName || 'QA Officer',
    paramName: 'Moisture & Sealing Integrity',
    paramStandard: 'Within Spec (< 5%)',
    paramObserved: '3.2% Pass',
    notes: '',
  });

  const [compForm, setCompForm] = useState({
    moId: '',
    completionDate: today,
    producedQty: '',
    rejectedBaseQty: '0',
    wastageBaseQty: '0',
    batchNumber: '',
    lotNumber: '',
    mfgDate: today,
    expiryDate: '',
    laborCost: '0',
    overheadCost: '0',
    machineryCost: '0',
    wastageCost: '0',
    isFinalCompletion: true,
    approveAndPostFgReceipt: true,
    notes: '',
  });

  const [repackForm, setRepackForm] = useState({
    sourceWarehouseId: '',
    targetWarehouseId: '',
    repackDate: today,
    conversionType: 'CARTON_TO_BOX',
    sourceProductId: '',
    sourceBatchId: '',
    sourceUnitId: '',
    sourceQty: '1',
    targetProductId: '',
    targetUnitId: '',
    targetQty: '12',
    wastageBaseQty: '0',
    targetBatchNumber: `RPK-${Date.now().toString().slice(-6)}`,
    mfgDate: today,
    expiryDate: '',
    laborCost: '0',
    overheadCost: '0',
    pkgProductId: '',
    pkgUnitId: '',
    pkgQty: '',
    executeNow: true,
    notes: '',
  });

  const load = async () => {
    setLoading(true);
    try {
      const ov = await apiFetch<any>('/api/v1/manufacturing/overview');
      setData(ov);
      if (ov?.settings) {
        setCfgForm({
          enableRepacking: ov.settings.enableRepacking !== false,
          enableQualityInspection: ov.settings.enableQualityInspection !== false,
          requireQcBeforeFgReceipt: Boolean(ov.settings.requireQcBeforeFgReceipt),
          autoPostAccounting: ov.settings.autoPostAccounting !== false,
        });
      }
      if (ov?.enabled) {
        const rep = await apiFetch<any>('/api/v1/manufacturing/reports');
        setReports(rep);
        const firstWh = ov.warehouses?.[0]?.id || '';
        const firstUnit = ov.units?.[0]?.id || '';
        const firstSup = ov.suppliers?.[0]?.id || '';
        setRmForm((f) => ({ ...f, baseUnitId: f.baseUnitId || firstUnit }));
        setMrpForm((f) => ({ ...f, warehouseId: f.warehouseId || firstWh, supplierId: f.supplierId || firstSup, unitId: f.unitId || firstUnit }));
        setPlanForm((f) => ({ ...f, warehouseId: f.warehouseId || firstWh, unitId: f.unitId || firstUnit }));
        setMoForm((f) => ({ ...f, sourceWarehouseId: f.sourceWarehouseId || firstWh, targetWarehouseId: f.targetWarehouseId || firstWh, outputUnitId: f.outputUnitId || firstUnit }));
        setWasteForm((f) => ({ ...f, warehouseId: f.warehouseId || firstWh }));
        setQcForm((f) => ({ ...f, warehouseId: f.warehouseId || firstWh }));
        setRepackForm((f) => ({ ...f, sourceWarehouseId: f.sourceWarehouseId || firstWh, targetWarehouseId: f.targetWarehouseId || firstWh }));
      }
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, [erpUser?.companyId]);

  const prodMap = useMemo(() => new Map<string, any>((data?.products || []).map((p: any) => [p.id, p])), [data]);
  const unitMap = useMemo(() => new Map<string, any>((data?.units || []).map((u: any) => [u.id, u])), [data]);
  const whMap = useMemo(() => new Map<string, any>((data?.warehouses || []).map((w: any) => [w.id, w])), [data]);
  const moMap = useMemo(() => new Map<string, any>((data?.manufacturingOrders || []).map((m: any) => [m.id, m])), [data]);

  const canEnableModule = Boolean(
    erpUser?.isSuperAdmin ||
    erpUser?.roleCode === 'COMPANY_ADMIN' ||
    erpUser?.roleCode === 'GROUP_ADMIN' ||
    can('companies', 'edit')
  );

  const handleEnableModule = async () => {
    try {
      await apiFetch('/api/v1/manufacturing/config', {
        method: 'PATCH',
        body: JSON.stringify({ enableManufacturing: true }),
      });
      await refreshSession();
      setMsg({ text: 'Manufacturing & Repacking enabled for active company.', type: 'success' });
      await load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  if (loading && !data) {
    return <div className="p-8 text-xs text-slate-500">Loading Manufacturing &amp; Repacking workspace...</div>;
  }

  if (data && !data.enabled) {
    return (
      <div>
        <PageHeader
          title="Manufacturing & Repacking"
          subtitle={`Optional production module for ${data.companyName || erpUser?.companyName}`}
        />
        {msg && <FeedbackBanner message={msg.text} type={msg.type} onDismiss={() => setMsg(null)} />}
        <div className="bg-white border border-slate-200 rounded-lg p-6 max-w-2xl">
          <h3 className="text-base font-semibold text-slate-900">Manufacturing Module is Disabled for This Company</h3>
          <p className="text-xs text-slate-600 mt-2 leading-relaxed">
            This company currently operates in distribution-only mode. Enabling Manufacturing &amp; Repacking unlocks Bills of
            Materials (BOM), Production Planning &amp; MRP, Material Requisitions &amp; Issues, Carton/Box/Piece Repacking, Quality
            Inspections, Wastage Tracking, WIP Accounting, and Batch Traceability.
          </p>
          <div className="flex flex-wrap gap-3 mt-5">
            {canEnableModule && (
              <button
                type="button"
                onClick={handleEnableModule}
                className="px-4 py-2 text-xs font-semibold text-white bg-[#14532D] hover:bg-[#0F3F22] rounded-md"
              >
                Enable Manufacturing &amp; Repacking
              </button>
            )}
            {onNavigate && (
              <button
                type="button"
                onClick={() => onNavigate('settings')}
                className="px-4 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-md hover:bg-slate-50"
              >
                Open Company Settings
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  // Action Handlers
  const saveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/manufacturing/config', {
        method: 'PATCH',
        body: JSON.stringify({ settings: cfgForm }),
      });
      setOpenConfig(false);
      await refreshSession();
      setMsg({ text: 'Manufacturing module configuration saved.', type: 'success' });
      await load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const submitRawMaterial = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/manufacturing/raw-materials', { method: 'POST', body: JSON.stringify(rmForm) });
      setOpenRm(false);
      setRmForm({ sku: '', name: '', productRole: 'RAW_MATERIAL', baseUnitId: data?.units?.[0]?.id || '', purchasePrice: '', minStockQty: '50' });
      setMsg({ text: 'Material SKU created in Product Master.', type: 'success' });
      await load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const submitMrpPr = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/manufacturing/raw-materials/purchase-requisition', {
        method: 'POST',
        body: JSON.stringify({
          warehouseId: mrpForm.warehouseId,
          supplierId: mrpForm.supplierId,
          notes: mrpForm.notes,
          items: [
            {
              productId: mrpForm.productId,
              unitId: mrpForm.unitId,
              qty: Number(mrpForm.qty),
              unitPrice: mrpForm.unitPrice ? Number(mrpForm.unitPrice) : undefined,
            },
          ],
        }),
      });
      setOpenMrpPr(false);
      setMsg({ text: 'Purchase Requisition created from MRP shortfall and routed to Purchases & Approvals.', type: 'success' });
      await load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const submitBom = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/manufacturing/boms', { method: 'POST', body: JSON.stringify(bomForm) });
      setOpenBom(false);
      setMsg({ text: 'Bill of Materials created.', type: 'success' });
      await load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const submitPlan = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/manufacturing/plans', {
        method: 'POST',
        body: JSON.stringify({
          warehouseId: planForm.warehouseId,
          title: planForm.title,
          planPeriod: planForm.planPeriod,
          startDate: planForm.startDate,
          endDate: planForm.endDate,
          notes: planForm.notes,
          items: [
            {
              productId: planForm.productId,
              bomId: planForm.bomId || null,
              unitId: planForm.unitId,
              plannedQty: Number(planForm.plannedQty),
            },
          ],
        }),
      });
      setOpenPlan(false);
      setMsg({ text: 'Production plan saved.', type: 'success' });
      await load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const submitMo = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/manufacturing/orders', {
        method: 'POST',
        body: JSON.stringify({
          ...moForm,
          productionPlanId: moForm.productionPlanId || null,
          bomId: moForm.bomId || null,
          targetBatchNumber: moForm.targetBatchNumber || null,
          idempotencyKey: `MO-${Date.now()}`,
        }),
      });
      setOpenMo(false);
      setMsg({ text: 'Manufacturing Order created with planned BOM material allocations.', type: 'success' });
      await load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const submitReq = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/manufacturing/requisitions', {
        method: 'POST',
        body: JSON.stringify({
          manufacturingOrderId: reqForm.manufacturingOrderId,
          requiredDate: reqForm.requiredDate,
          notes: reqForm.notes,
          items: [{ productId: reqForm.productId, unitId: reqForm.unitId, requestedQty: Number(reqForm.requestedQty) }],
        }),
      });
      setOpenReq(false);
      setMsg({ text: 'Material requisition submitted.', type: 'success' });
      await load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const submitIssue = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch(`/api/v1/manufacturing/orders/${issueForm.moId}/issue-materials`, {
        method: 'POST',
        body: JSON.stringify({
          requisitionId: issueForm.requisitionId || null,
          issueDate: issueForm.issueDate,
          notes: issueForm.notes,
          idempotencyKey: `ISS-${Date.now()}`,
          items: issueForm.items.map((it) => ({
            productId: it.productId,
            unitId: it.unitId,
            qty: Number(it.qty),
            specificBatchId: it.specificBatchId || null,
          })),
        }),
      });
      setOpenIssue(false);
      setMsg({ text: 'Raw materials issued (FEFO), stock deducted, and WIP journal entry posted.', type: 'success' });
      await load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const submitReturn = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch(`/api/v1/manufacturing/orders/${retForm.moId}/return-materials`, {
        method: 'POST',
        body: JSON.stringify({
          returnDate: retForm.returnDate,
          notes: retForm.notes,
          idempotencyKey: `RET-${Date.now()}`,
          items: [{ productId: retForm.productId, batchId: retForm.batchId, unitId: retForm.unitId, qty: Number(retForm.qty) }],
        }),
      });
      setOpenReturn(false);
      setMsg({ text: 'Unused materials returned to warehouse and WIP reversed.', type: 'success' });
      await load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const submitWastage = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/manufacturing/wastage', {
        method: 'POST',
        body: JSON.stringify({
          ...wasteForm,
          manufacturingOrderId: wasteForm.manufacturingOrderId || null,
          batchId: wasteForm.batchId || null,
        }),
      });
      setOpenWastage(false);
      setMsg({ text: 'Production wastage recorded and accounted.', type: 'success' });
      await load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const submitQc = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/manufacturing/quality-inspections', {
        method: 'POST',
        body: JSON.stringify({
          warehouseId: qcForm.warehouseId,
          referenceType: qcForm.referenceType,
          manufacturingOrderId: qcForm.manufacturingOrderId || null,
          productId: qcForm.productId,
          batchNumber: qcForm.batchNumber,
          inspectionDate: qcForm.inspectionDate,
          sampleSizeQty: Number(qcForm.sampleSizeQty),
          passedQty: Number(qcForm.passedQty),
          failedQty: Number(qcForm.failedQty),
          result: qcForm.result,
          inspectorName: qcForm.inspectorName,
          notes: qcForm.notes,
          testParameters: [
            {
              parameter: qcForm.paramName,
              standard: qcForm.paramStandard,
              observed: qcForm.paramObserved,
              passed: qcForm.result !== 'FAILED',
            },
          ],
        }),
      });
      setOpenQc(false);
      setMsg({ text: 'Quality inspection recorded.', type: 'success' });
      await load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const submitComplete = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch(`/api/v1/manufacturing/orders/${compForm.moId}/complete`, {
        method: 'POST',
        body: JSON.stringify({
          ...compForm,
          expiryDate: compForm.expiryDate || null,
          lotNumber: compForm.lotNumber || null,
          idempotencyKey: `CMP-${Date.now()}`,
        }),
      });
      setOpenComplete(false);
      setMsg({
        text: compForm.approveAndPostFgReceipt
          ? 'Production completed, finished goods received into inventory, and GL posted.'
          : 'Production completion logged for FG receipt approval.',
        type: 'success',
      });
      await load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const submitRepack = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/manufacturing/repacking', {
        method: 'POST',
        body: JSON.stringify({
          sourceWarehouseId: repackForm.sourceWarehouseId,
          targetWarehouseId: repackForm.targetWarehouseId,
          repackDate: repackForm.repackDate,
          conversionType: repackForm.conversionType,
          sourceProductId: repackForm.sourceProductId,
          sourceBatchId: repackForm.sourceBatchId || null,
          sourceUnitId: repackForm.sourceUnitId,
          sourceQty: Number(repackForm.sourceQty),
          targetProductId: repackForm.targetProductId,
          targetUnitId: repackForm.targetUnitId,
          targetQty: Number(repackForm.targetQty),
          wastageBaseQty: Number(repackForm.wastageBaseQty || 0),
          targetBatchNumber: repackForm.targetBatchNumber,
          mfgDate: repackForm.mfgDate,
          expiryDate: repackForm.expiryDate || null,
          laborCost: Number(repackForm.laborCost || 0),
          overheadCost: Number(repackForm.overheadCost || 0),
          packagingItems:
            repackForm.pkgProductId && repackForm.pkgUnitId && Number(repackForm.pkgQty) > 0
              ? [{ productId: repackForm.pkgProductId, unitId: repackForm.pkgUnitId, qty: Number(repackForm.pkgQty) }]
              : [],
          executeNow: repackForm.executeNow,
          notes: repackForm.notes,
          idempotencyKey: `RPK-${Date.now()}`,
        }),
      });
      setOpenRepack(false);
      setMsg({
        text: repackForm.executeNow
          ? 'Repacking conversion executed and target batch created.'
          : 'Repacking order saved as draft.',
        type: 'success',
      });
      await load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const openIssueModalForMo = (mo: any) => {
    const plannedLines = (data?.moMaterials || []).filter((mm: any) => mm.moId === mo.id);
    setIssueForm({
      moId: mo.id,
      requisitionId: '',
      issueDate: today,
      items:
        plannedLines.length > 0
          ? plannedLines.map((pl: any) => ({
              productId: pl.componentProductId,
              unitId: pl.unitId,
              qty: String(Math.max(0.001, Number(pl.plannedWithWastageBaseQty) - Number(pl.issuedBaseQty))),
              specificBatchId: '',
            }))
          : [{ productId: '', unitId: data?.units?.[0]?.id || '', qty: '', specificBatchId: '' }],
      notes: `Material issue for ${mo.moNumber}`,
    });
    setOpenIssue(true);
  };

  const openCompleteModalForMo = (mo: any) => {
    setCompForm({
      moId: mo.id,
      completionDate: today,
      producedQty: String(Math.max(1, Number(mo.plannedQty))),
      rejectedBaseQty: '0',
      wastageBaseQty: '0',
      batchNumber: mo.targetBatchNumber || `FG-${mo.moNumber}`,
      lotNumber: mo.lotNumber || '',
      mfgDate: today,
      expiryDate: '',
      laborCost: String(Number(mo.laborCost || 0)),
      overheadCost: String(Number(mo.overheadCost || 0)),
      machineryCost: String(Number(mo.machineryCost || 0)),
      wastageCost: '0',
      isFinalCompletion: true,
      approveAndPostFgReceipt: can('manufacturing', 'approve') && !data?.settings?.requireQcBeforeFgReceipt,
      notes: '',
    });
    setOpenComplete(true);
  };

  const an = data?.analytics || {};

  return (
    <div>
      <PageHeader
        title="Manufacturing & Repacking"
        subtitle="BOMs, Production Planning & MRP, Material Issue, Repacking Conversions, QC, Wastage & WIP Costing"
        exportData={data?.manufacturingOrders || []}
        exportFilename="manufacturing_orders"
        primaryAction={can('manufacturing', 'create') ? { label: 'New Manufacturing Order', onClick: () => setOpenMo(true) } : undefined}
      />

      {msg && <FeedbackBanner message={msg.text} type={msg.type} onDismiss={() => setMsg(null)} />}

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 mb-4">
        <StatTile
          label="Active Manufacturing Orders"
          value={String(an.activeMos ?? 0)}
          meta={`${an.completedMos ?? 0} completed · ${an.shortageCount ?? 0} MRP shortages`}
          tone="emerald"
        />
        <StatTile
          label="Finished Goods Produced"
          value={`${formatNumber(an.totalFgProduced ?? 0, 1)} Units`}
          meta={`Open WIP Balance: ${formatPKR(an.openWipValue ?? 0)}`}
        />
        <StatTile
          label="Total Production Cost"
          value={formatPKR(an.totalProductionCost ?? 0)}
          meta={`Wastage: ${formatPKR(an.totalWastageCost ?? 0)} (${an.wastageRatePct ?? 0}%)`}
          tone={Number(an.totalWastageCost ?? 0) > 0 ? 'amber' : 'neutral'}
        />
        <StatTile
          label="QC Pass Rate & Repacks"
          value={`${an.qcPassRate ?? 100}%`}
          meta={`${an.completedRepacks ?? 0} repacking conversions completed`}
          tone="emerald"
        />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
        <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-md">
          {[
            { k: 'raw_bom', label: 'Raw Materials & BOM' },
            { k: 'planning_orders', label: 'Planning, MRP & Orders' },
            { k: 'req_issues', label: 'Requisitions & Material Issue' },
            { k: 'completion_qc', label: 'Completion, QC & Wastage' },
            { k: 'repacking', label: 'Repacking & Unit Conversion' },
            { k: 'reports_trace', label: 'Reports & Batch Traceability' },
          ].map((t) => (
            <button
              key={t.k}
              type="button"
              onClick={() => setTab(t.k as MfgTab)}
              className={`px-3 py-1.5 text-xs font-medium rounded transition-colors ${
                tab === t.k ? 'bg-[#14532D] text-white' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        {can('manufacturing', 'edit') && (
          <button
            type="button"
            onClick={() => setOpenConfig(true)}
            className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50"
          >
            Module Rules
          </button>
        )}
      </div>

      {/* TAB 1: RAW MATERIALS & BOM */}
      {tab === 'raw_bom' && (
        <div className="space-y-6">
          <div>
            <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
              <h3 className="text-xs font-semibold text-slate-800">
                Raw Materials, Packaging &amp; Semi-Finished Stock ({(data?.rawMaterials || []).length})
              </h3>
              <div className="flex gap-2">
                {can('manufacturing', 'create') && (
                  <>
                    <button
                      type="button"
                      onClick={() => setOpenMrpPr(true)}
                      className="px-3 py-1.5 text-xs font-medium border border-slate-300 bg-white rounded-md hover:bg-slate-50"
                    >
                      Purchase Requisition
                    </button>
                    <button
                      type="button"
                      onClick={() => setOpenRm(true)}
                      className="px-3 py-1.5 text-xs font-semibold text-white bg-[#059669] rounded-md"
                    >
                      + Raw / Packaging Material
                    </button>
                  </>
                )}
              </div>
            </div>
            <DataTable<any>
              rows={data?.rawMaterials || []}
              searchPlaceholder="Search raw material SKU or name..."
              searchFilter={(r, q) => r.sku.toLowerCase().includes(q) || r.name.toLowerCase().includes(q)}
              emptyMessage="No raw or packaging materials created yet. Add one or mark existing SKUs as Raw Material."
              columns={[
                { key: 'sku', header: 'SKU', render: (r) => <span className="font-mono-num font-medium">{r.sku}</span> },
                { key: 'name', header: 'Material Name', render: (r) => <span className="font-medium text-slate-900">{r.name}</span> },
                { key: 'role', header: 'Role', render: (r) => (r.productRole || '').replace(/_/g, ' ') },
                {
                  key: 'stock',
                  header: 'Available Stock',
                  align: 'right',
                  render: (r) => (
                    <span className={Number(r.availableBaseStock) <= Number(r.minStockQty) ? 'text-red-700 font-semibold' : 'text-[#059669] font-medium'}>
                      {formatNumber(r.availableBaseStock, 2)} {unitMap.get(r.baseUnitId)?.shortCode || ''}
                    </span>
                  ),
                },
                { key: 'min', header: 'Min Stock', align: 'right', render: (r) => formatNumber(r.minStockQty, 0) },
                { key: 'cost', header: 'Avg Base Cost', align: 'right', render: (r) => formatPKR(r.avgBaseCost) },
              ]}
            />
          </div>

          <div>
            <div className="flex items-center justify-between mb-2">
              <h3 className="text-xs font-semibold text-slate-800">Bills of Materials (BOM) ({(data?.boms || []).length})</h3>
              {can('manufacturing', 'create') && (
                <button
                  type="button"
                  onClick={() => setOpenBom(true)}
                  className="px-3 py-1.5 text-xs font-semibold text-white bg-[#14532D] rounded-md"
                >
                  + Create BOM
                </button>
              )}
            </div>
            <DataTable<any>
              rows={data?.boms || []}
              searchPlaceholder="Search BOM code or name..."
              searchFilter={(r, q) => r.bomCode.toLowerCase().includes(q) || r.name.toLowerCase().includes(q)}
              columns={[
                { key: 'code', header: 'BOM Code', render: (r) => <span className="font-mono-num font-medium">{r.bomCode}</span> },
                { key: 'name', header: 'Formula Name', render: (r) => `${r.name} (v${r.version})` },
                { key: 'prod', header: 'Output SKU', render: (r) => prodMap.get(r.productId)?.name || '—' },
                { key: 'out', header: 'Batch Output', align: 'right', render: (r) => `${Number(r.outputQty)} ${unitMap.get(r.outputUnitId)?.shortCode || ''}` },
                {
                  key: 'comp',
                  header: 'Components',
                  render: (r) => {
                    const lines = (data?.bomItems || []).filter((bi: any) => bi.bomId === r.id);
                    return `${lines.length} materials`;
                  },
                },
                {
                  key: 'conv',
                  header: 'Std Labor+OH+Mach',
                  align: 'right',
                  render: (r) => formatPKR(Number(r.standardLaborCost) + Number(r.standardOverheadCost) + Number(r.standardMachineryCost)),
                },
                { key: 'life', header: 'Shelf Life', align: 'right', render: (r) => (r.shelfLifeDays ? `${r.shelfLifeDays} d` : '—') },
                { key: 'st', header: 'Status', render: (r) => <StatusText status={r.status} /> },
              ]}
            />
          </div>
        </div>
      )}

      {/* TAB 2: PLANNING, MRP & MANUFACTURING ORDERS */}
      {tab === 'planning_orders' && (
        <div className="space-y-6">
          <div>
            <div className="flex items-center justify-between mb-2">
              <h3 className="text-xs font-semibold text-slate-800">MRP Raw Material Shortages &amp; Requirements</h3>
            </div>
            <DataTable<any>
              rows={data?.mrpRequirements || []}
              emptyMessage="No open production material requirements."
              columns={[
                { key: 'sku', header: 'SKU', render: (r) => <span className="font-mono-num">{r.sku}</span> },
                { key: 'name', header: 'Material', render: (r) => r.name },
                { key: 'req', header: 'Total Planned', align: 'right', render: (r) => formatNumber(r.requiredBaseQty, 2) },
                { key: 'iss', header: 'Already Issued', align: 'right', render: (r) => formatNumber(r.issuedBaseQty, 2) },
                { key: 'av', header: 'Available Whse', align: 'right', render: (r) => formatNumber(r.availableBaseQty, 2) },
                {
                  key: 'sh',
                  header: 'Shortfall',
                  align: 'right',
                  render: (r) => (
                    <span className={r.shortfallBaseQty > 0 ? 'text-red-700 font-semibold' : 'text-[#059669]'}>
                      {formatNumber(r.shortfallBaseQty, 2)}
                    </span>
                  ),
                },
                {
                  key: 'act',
                  header: 'Action',
                  render: (r) =>
                    r.shortfallBaseQty > 0 && can('manufacturing', 'create') ? (
                      <button
                        type="button"
                        onClick={() => {
                          setMrpForm((f) => ({
                            ...f,
                            productId: r.productId,
                            unitId: r.baseUnitId || f.unitId,
                            qty: String(r.shortfallBaseQty),
                          }));
                          setOpenMrpPr(true);
                        }}
                        className="text-[#14532D] font-semibold hover:underline"
                      >
                        Create PO Requisition
                      </button>
                    ) : (
                      <span className="text-slate-400">Covered</span>
                    ),
                },
              ]}
            />
          </div>

          <div>
            <div className="flex items-center justify-between mb-2">
              <h3 className="text-xs font-semibold text-slate-800">Production Plans ({(data?.productionPlans || []).length})</h3>
              {can('manufacturing', 'create') && (
                <button type="button" onClick={() => setOpenPlan(true)} className="px-3 py-1.5 text-xs font-medium border border-slate-300 bg-white rounded-md">
                  + New Production Plan
                </button>
              )}
            </div>
            <DataTable<any>
              rows={data?.productionPlans || []}
              columns={[
                { key: 'num', header: 'Plan #', render: (r) => <span className="font-mono-num font-medium">{r.planNumber}</span> },
                { key: 'tit', header: 'Title', render: (r) => r.title },
                { key: 'per', header: 'Period', render: (r) => r.planPeriod },
                { key: 'wh', header: 'Warehouse', render: (r) => whMap.get(r.warehouseId)?.name || '—' },
                { key: 'st', header: 'Status', render: (r) => <StatusText status={r.status} /> },
                {
                  key: 'act',
                  header: 'Action',
                  render: (r) =>
                    r.status === 'DRAFT' && can('manufacturing', 'approve') ? (
                      <button
                        type="button"
                        onClick={async () => {
                          await apiFetch(`/api/v1/manufacturing/plans/${r.id}/status`, {
                            method: 'PATCH',
                            body: JSON.stringify({ status: 'APPROVED' }),
                          });
                          load();
                        }}
                        className="text-[#14532D] font-semibold hover:underline"
                      >
                        Approve Plan
                      </button>
                    ) : (
                      '—'
                    ),
                },
              ]}
            />
          </div>

          <div>
            <h3 className="text-xs font-semibold text-slate-800 mb-2">Manufacturing Orders ({(data?.manufacturingOrders || []).length})</h3>
            <DataTable<any>
              rows={data?.manufacturingOrders || []}
              searchPlaceholder="Search MO # or batch..."
              searchFilter={(r, q) => r.moNumber.toLowerCase().includes(q) || (r.targetBatchNumber || '').toLowerCase().includes(q)}
              columns={[
                { key: 'mo', header: 'MO #', render: (r) => <span className="font-mono-num font-medium">{r.moNumber}</span> },
                { key: 'prod', header: 'Finished Product', render: (r) => prodMap.get(r.productId)?.name || '—' },
                { key: 'plan', header: 'Planned', align: 'right', render: (r) => formatNumber(r.plannedBaseQty, 1) },
                { key: 'comp', header: 'Completed FG', align: 'right', render: (r) => formatNumber(r.completedBaseQty, 1) },
                { key: 'mat', header: 'Actual Mat Cost', align: 'right', render: (r) => formatPKR(r.actualMaterialCost) },
                { key: 'uc', header: 'Unit Cost', align: 'right', render: (r) => (Number(r.unitFinishedCost) > 0 ? formatPKR(r.unitFinishedCost) : '—') },
                { key: 'qc', header: 'QC', render: (r) => <StatusText status={r.qcStatus} /> },
                { key: 'st', header: 'Status', render: (r) => <StatusText status={r.status} /> },
                {
                  key: 'act',
                  header: 'Workflow',
                  render: (r) => (
                    <div className="flex flex-wrap gap-2">
                      {r.status === 'PLANNED' && can('manufacturing', 'edit') && (
                        <button
                          type="button"
                          onClick={async () => {
                            await apiFetch(`/api/v1/manufacturing/orders/${r.id}/status`, {
                              method: 'PATCH',
                              body: JSON.stringify({ status: 'RELEASED' }),
                            });
                            load();
                          }}
                          className="text-[#14532D] font-semibold hover:underline"
                        >
                          Release
                        </button>
                      )}
                      {['PLANNED', 'RELEASED', 'MATERIAL_ISSUED', 'IN_PROGRESS'].includes(r.status) && can('manufacturing', 'create') && (
                        <>
                          <button type="button" onClick={() => openIssueModalForMo(r)} className="text-emerald-700 font-semibold hover:underline">
                            Issue RM
                          </button>
                          <button type="button" onClick={() => openCompleteModalForMo(r)} className="text-amber-700 font-semibold hover:underline">
                            Complete
                          </button>
                        </>
                      )}
                    </div>
                  ),
                },
              ]}
            />
          </div>
        </div>
      )}

      {/* TAB 3: REQUISITIONS & MATERIAL ISSUE */}
      {tab === 'req_issues' && (
        <div className="space-y-6">
          <div className="flex flex-wrap gap-2 justify-end">
            {can('manufacturing', 'create') && (
              <>
                <button type="button" onClick={() => setOpenReq(true)} className="px-3 py-1.5 text-xs font-medium border border-slate-300 bg-white rounded-md">
                  + Material Requisition
                </button>
                <button type="button" onClick={() => setOpenIssue(true)} className="px-3 py-1.5 text-xs font-semibold text-white bg-[#14532D] rounded-md">
                  + Issue Raw Materials
                </button>
              </>
            )}
            {can('manufacturing', 'edit') && (
              <button type="button" onClick={() => setOpenReturn(true)} className="px-3 py-1.5 text-xs font-medium border border-slate-300 bg-white rounded-md">
                Return Unused Material
              </button>
            )}
          </div>

          <div>
            <h3 className="text-xs font-semibold text-slate-800 mb-2">Material Requisitions ({(data?.materialRequisitions || []).length})</h3>
            <DataTable<any>
              rows={data?.materialRequisitions || []}
              columns={[
                { key: 'num', header: 'Req #', render: (r) => <span className="font-mono-num font-medium">{r.requisitionNumber}</span> },
                { key: 'mo', header: 'MO #', render: (r) => moMap.get(r.manufacturingOrderId)?.moNumber || '—' },
                { key: 'dt', header: 'Required Date', render: (r) => formatPKTDate(r.requiredDate) },
                { key: 'st', header: 'Status', render: (r) => <StatusText status={r.status} /> },
                {
                  key: 'act',
                  header: 'Action',
                  render: (r) =>
                    r.status === 'DRAFT' && can('manufacturing', 'approve') ? (
                      <button
                        type="button"
                        onClick={async () => {
                          await apiFetch(`/api/v1/manufacturing/requisitions/${r.id}/approve`, { method: 'PATCH' });
                          setMsg({ text: 'Requisition approved.', type: 'success' });
                          load();
                        }}
                        className="text-[#14532D] font-semibold hover:underline"
                      >
                        Approve
                      </button>
                    ) : (
                      '—'
                    ),
                },
              ]}
            />
          </div>

          <div>
            <h3 className="text-xs font-semibold text-slate-800 mb-2">Material Issues &amp; Unused Returns ({(data?.materialIssues || []).length})</h3>
            <DataTable<any>
              rows={data?.materialIssues || []}
              columns={[
                { key: 'num', header: 'Voucher #', render: (r) => <span className="font-mono-num font-medium">{r.issueNumber}</span> },
                { key: 'typ', header: 'Type', render: (r) => <StatusText status={r.issueType} /> },
                { key: 'mo', header: 'MO #', render: (r) => moMap.get(r.manufacturingOrderId)?.moNumber || '—' },
                { key: 'dt', header: 'Date', render: (r) => formatPKTDate(r.issueDate) },
                { key: 'cost', header: 'WIP Value', align: 'right', render: (r) => formatPKR(r.totalCost) },
              ]}
            />
          </div>

          <div>
            <h3 className="text-xs font-semibold text-slate-800 mb-2">Planned vs Actual MO Material Consumption</h3>
            <DataTable<any>
              rows={data?.moMaterials || []}
              columns={[
                { key: 'mo', header: 'MO #', render: (r) => moMap.get(r.moId)?.moNumber || '—' },
                { key: 'mat', header: 'Material', render: (r) => prodMap.get(r.componentProductId)?.name || '—' },
                { key: 'pl', header: 'Planned Base', align: 'right', render: (r) => formatNumber(r.plannedBaseQty, 2) },
                { key: 'iss', header: 'Issued', align: 'right', render: (r) => formatNumber(r.issuedBaseQty, 2) },
                { key: 'ret', header: 'Returned', align: 'right', render: (r) => formatNumber(r.returnedBaseQty, 2) },
                { key: 'con', header: 'Net Consumed', align: 'right', render: (r) => formatNumber(r.consumedBaseQty, 2) },
                { key: 'wst', header: 'Wastage', align: 'right', render: (r) => formatNumber(r.wastageBaseQty, 2) },
                { key: 'cost', header: 'Actual Cost', align: 'right', render: (r) => formatPKR(r.totalActualCost) },
              ]}
            />
          </div>
        </div>
      )}

      {/* TAB 4: COMPLETION, QC & WASTAGE */}
      {tab === 'completion_qc' && (
        <div className="space-y-6">
          <div className="flex flex-wrap gap-2 justify-end">
            {can('manufacturing', 'create') && (
              <>
                <button type="button" onClick={() => setOpenWastage(true)} className="px-3 py-1.5 text-xs font-medium border border-slate-300 bg-white rounded-md">
                  + Log Wastage
                </button>
                <button type="button" onClick={() => setOpenQc(true)} className="px-3 py-1.5 text-xs font-medium border border-slate-300 bg-white rounded-md">
                  + Quality Inspection
                </button>
                <button type="button" onClick={() => setOpenComplete(true)} className="px-3 py-1.5 text-xs font-semibold text-white bg-[#14532D] rounded-md">
                  + Production Completion
                </button>
              </>
            )}
          </div>

          <div>
            <h3 className="text-xs font-semibold text-slate-800 mb-2">Production Completions &amp; FG Receipts ({(data?.productionCompletions || []).length})</h3>
            <DataTable<any>
              rows={data?.productionCompletions || []}
              columns={[
                { key: 'num', header: 'Completion #', render: (r) => <span className="font-mono-num font-medium">{r.completionNumber}</span> },
                { key: 'mo', header: 'MO #', render: (r) => moMap.get(r.manufacturingOrderId)?.moNumber || '—' },
                { key: 'prod', header: 'Finished Product', render: (r) => prodMap.get(r.outputProductId)?.name || '—' },
                {
                  key: 'batch',
                  header: 'Batch / Mfg-Exp',
                  render: (r) => (
                    <div className="font-mono-num">
                      <div>{r.batchNumber}</div>
                      <div className="text-[11px] text-slate-500">{r.mfgDate} → {r.expiryDate || 'No Exp'}</div>
                    </div>
                  ),
                },
                { key: 'good', header: 'Good FG', align: 'right', render: (r) => formatNumber(r.goodBaseQty, 1) },
                { key: 'uc', header: 'Unit Cost', align: 'right', render: (r) => formatPKR(r.unitCost) },
                { key: 'tot', header: 'Total Cost', align: 'right', render: (r) => formatPKR(r.totalCost) },
                { key: 'st', header: 'Status', render: (r) => <StatusText status={r.status} /> },
                {
                  key: 'act',
                  header: 'FG Receipt',
                  render: (r) =>
                    !r.fgReceiptPosted && r.status === 'PENDING_APPROVAL' ? (
                      <div className="flex gap-2">
                        {can('manufacturing', 'approve') && (
                          <button
                            type="button"
                            onClick={async () => {
                              try {
                                await apiFetch(`/api/v1/manufacturing/completions/${r.id}/approve-fg-receipt`, {
                                  method: 'POST',
                                  body: JSON.stringify({ closeMo: true }),
                                });
                                setMsg({ text: 'FG Receipt approved, stock increased, and GL posted.', type: 'success' });
                                load();
                              } catch (err: any) {
                                setMsg({ text: err.message, type: 'error' });
                              }
                            }}
                            className="text-[#14532D] font-semibold hover:underline"
                          >
                            Approve FG Receipt
                          </button>
                        )}
                        {can('manufacturing', 'reject') && (
                          <button
                            type="button"
                            onClick={async () => {
                              await apiFetch(`/api/v1/manufacturing/completions/${r.id}/reject`, { method: 'POST' });
                              load();
                            }}
                            className="text-red-700 font-semibold hover:underline"
                          >
                            Reject
                          </button>
                        )}
                      </div>
                    ) : (
                      <span className="text-slate-500">{r.fgReceiptPosted ? 'Posted' : '—'}</span>
                    ),
                },
              ]}
            />
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div>
              <h3 className="text-xs font-semibold text-slate-800 mb-2">Quality Inspections ({(data?.qualityInspections || []).length})</h3>
              <DataTable<any>
                rows={data?.qualityInspections || []}
                columns={[
                  { key: 'num', header: 'QC #', render: (r) => <span className="font-mono-num">{r.inspectionNumber}</span> },
                  { key: 'batch', header: 'Batch', render: (r) => <span className="font-mono-num">{r.batchNumber}</span> },
                  { key: 'insp', header: 'Inspector', render: (r) => r.inspectorName },
                  { key: 'pass', header: 'Pass / Fail', align: 'right', render: (r) => `${Number(r.passedQty)} / ${Number(r.failedQty)}` },
                  { key: 'res', header: 'Result', render: (r) => <StatusText status={r.result} /> },
                ]}
              />
            </div>

            <div>
              <h3 className="text-xs font-semibold text-slate-800 mb-2">Production Wastage Logs ({(data?.wastageLogs || []).length})</h3>
              <DataTable<any>
                rows={data?.wastageLogs || []}
                columns={[
                  { key: 'dt', header: 'Date', render: (r) => formatPKTDate(r.wastageDate) },
                  { key: 'prod', header: 'Product', render: (r) => prodMap.get(r.productId)?.name || '—' },
                  { key: 'rsn', header: 'Stage · Reason', render: (r) => `${r.wastageStage} · ${r.reason}` },
                  { key: 'qty', header: 'Qty', align: 'right', render: (r) => formatNumber(r.qtyBaseUnits, 2) },
                  { key: 'cost', header: 'Loss', align: 'right', render: (r) => formatPKR(r.totalCost) },
                ]}
              />
            </div>
          </div>
        </div>
      )}

      {/* TAB 5: REPACKING & UNIT CONVERSIONS */}
      {tab === 'repacking' && (
        <div>
          <div className="flex items-center justify-between mb-3">
            <h3 className="text-xs font-semibold text-slate-800">
              Carton / Box / Piece Repacking &amp; SKU Conversion Orders ({(data?.repackingOrders || []).length})
            </h3>
            {can('manufacturing', 'create') && data?.settings?.enableRepacking !== false && (
              <button
                type="button"
                onClick={() => setOpenRepack(true)}
                className="px-3.5 py-2 text-xs font-semibold text-white bg-[#14532D] rounded-md"
              >
                + New Repacking Conversion
              </button>
            )}
          </div>
          {data?.settings?.enableRepacking === false && (
            <div className="mb-3 p-3 rounded-md bg-amber-50 border border-amber-200 text-xs text-amber-800">
              Repacking is disabled in this company&apos;s module settings.
            </div>
          )}
          <DataTable<any>
            rows={data?.repackingOrders || []}
            searchPlaceholder="Search repack # or batch..."
            searchFilter={(r, q) => r.repackNumber.toLowerCase().includes(q) || r.targetBatchNumber.toLowerCase().includes(q)}
            columns={[
              { key: 'num', header: 'Repack #', render: (r) => <span className="font-mono-num font-medium">{r.repackNumber}</span> },
              { key: 'typ', header: 'Conversion', render: (r) => r.conversionType.replace(/_/g, ' ') },
              {
                key: 'src',
                header: 'Source → Target',
                render: (r) => (
                  <div>
                    <div className="font-medium text-slate-900">
                      {prodMap.get(r.sourceProductId)?.name || '—'} → {prodMap.get(r.targetProductId)?.name || '—'}
                    </div>
                    <div className="text-[11px] text-slate-500 font-mono-num">
                      {Number(r.sourceQty)} {unitMap.get(r.sourceUnitId)?.shortCode || ''} → {Number(r.targetQty)} {unitMap.get(r.targetUnitId)?.shortCode || ''} · Batch {r.targetBatchNumber}
                    </div>
                  </div>
                ),
              },
              { key: 'cost', header: 'Total Cost', align: 'right', render: (r) => formatPKR(r.totalCost) },
              { key: 'uc', header: 'Target Unit Cost', align: 'right', render: (r) => formatPKR(r.targetUnitCost) },
              { key: 'st', header: 'Status', render: (r) => <StatusText status={r.status} /> },
              {
                key: 'act',
                header: 'Action',
                render: (r) =>
                  r.status === 'DRAFT' && can('manufacturing', 'approve') ? (
                    <button
                      type="button"
                      onClick={async () => {
                        try {
                          await apiFetch(`/api/v1/manufacturing/repacking/${r.id}/execute`, { method: 'POST' });
                          setMsg({ text: 'Repacking conversion executed and batch traceability recorded.', type: 'success' });
                          load();
                        } catch (err: any) {
                          setMsg({ text: err.message, type: 'error' });
                        }
                      }}
                      className="text-[#14532D] font-semibold hover:underline"
                    >
                      Execute Repack
                    </button>
                  ) : (
                    '—'
                  ),
              },
            ]}
          />
        </div>
      )}

      {/* TAB 6: REPORTS & BATCH TRACEABILITY */}
      {tab === 'reports_trace' && (
        <div className="space-y-6">
          <div>
            <h3 className="text-xs font-semibold text-slate-800 mb-2">Production Costing Report</h3>
            <DataTable<any>
              rows={reports?.costingReport || []}
              columns={[
                { key: 'mo', header: 'MO #', render: (r) => <span className="font-mono-num font-medium">{r.moNumber}</span> },
                { key: 'prod', header: 'Product', render: (r) => `${r.sku} · ${r.productName}` },
                { key: 'qty', header: 'Completed Qty', align: 'right', render: (r) => formatNumber(r.completedBaseQty, 1) },
                { key: 'pmat', header: 'Planned Mat', align: 'right', render: (r) => formatPKR(r.plannedMaterialCost) },
                { key: 'amat', header: 'Actual Mat', align: 'right', render: (r) => formatPKR(r.actualMaterialCost) },
                { key: 'conv', header: 'Labor + OH + Mach', align: 'right', render: (r) => formatPKR(r.laborCost + r.overheadCost + r.machineryCost) },
                { key: 'wst', header: 'Wastage', align: 'right', render: (r) => formatPKR(r.wastageCost) },
                { key: 'tot', header: 'Total Cost', align: 'right', render: (r) => <span className="font-semibold">{formatPKR(r.totalProductionCost)}</span> },
                { key: 'uc', header: 'FG Unit Cost', align: 'right', render: (r) => <span className="font-semibold text-[#059669]">{formatPKR(r.unitFinishedCost)}</span> },
              ]}
            />
          </div>

          <div>
            <h3 className="text-xs font-semibold text-slate-800 mb-2">Material Consumption Variance (Planned vs Actual)</h3>
            <DataTable<any>
              rows={reports?.materialVariance || []}
              columns={[
                { key: 'mo', header: 'MO #', render: (r) => <span className="font-mono-num">{r.moNumber}</span> },
                { key: 'comp', header: 'Component', render: (r) => `${r.componentSku} · ${r.componentName}` },
                { key: 'pl', header: 'Planned', align: 'right', render: (r) => formatNumber(r.plannedBaseQty, 2) },
                { key: 'con', header: 'Net Consumed', align: 'right', render: (r) => formatNumber(r.consumedBaseQty, 2) },
                {
                  key: 'var',
                  header: 'Variance',
                  align: 'right',
                  render: (r) => (
                    <span className={r.varianceQty > 0 ? 'text-red-700 font-medium' : 'text-[#059669] font-medium'}>
                      {r.varianceQty > 0 ? '+' : ''}{formatNumber(r.varianceQty, 2)} ({r.variancePct}%)
                    </span>
                  ),
                },
                { key: 'cost', header: 'Actual Cost', align: 'right', render: (r) => formatPKR(r.actualCost) },
              ]}
            />
          </div>

          <div>
            <h3 className="text-xs font-semibold text-slate-800 mb-2">Forward &amp; Backward Batch Traceability Genealogy</h3>
            <DataTable<any>
              rows={reports?.batchTraceability || []}
              searchPlaceholder="Search output batch, input batch, or product..."
              searchFilter={(r, q) =>
                r.outputBatchNumber.toLowerCase().includes(q) ||
                r.inputBatchNumber.toLowerCase().includes(q) ||
                r.outputProductName.toLowerCase().includes(q) ||
                r.inputProductName.toLowerCase().includes(q)
              }
              columns={[
                { key: 'ev', header: 'Event', render: (r) => r.eventType.replace(/_/g, ' ') },
                { key: 'ref', header: 'Reference #', render: (r) => <span className="font-mono-num">{r.referenceNumber}</span> },
                {
                  key: 'out',
                  header: 'Output FG / Repacked Batch',
                  render: (r) => (
                    <div>
                      <div className="font-medium text-slate-900">{r.outputProductName}</div>
                      <div className="text-[11px] font-mono-num text-[#059669]">
                        Batch {r.outputBatchNumber} · Mfg {r.outputMfgDate || '—'} · Exp {r.outputExpiryDate || '—'}
                      </div>
                    </div>
                  ),
                },
                {
                  key: 'inp',
                  header: 'Input Raw Material / Source Batch',
                  render: (r) => (
                    <div>
                      <div className="font-medium text-slate-800">{r.inputProductName}</div>
                      <div className="text-[11px] font-mono-num text-slate-500">Batch {r.inputBatchNumber}</div>
                    </div>
                  ),
                },
                { key: 'iqty', header: 'Input Qty', align: 'right', render: (r) => formatNumber(r.inputQtyBase, 2) },
                { key: 'oqty', header: 'Output Qty', align: 'right', render: (r) => formatNumber(r.outputQtyBase, 2) },
              ]}
            />
          </div>
        </div>
      )}

      {/* MODALS */}
      <Modal open={openConfig} title="Manufacturing Rules & Gates" onClose={() => setOpenConfig(false)}>
        <form onSubmit={saveConfig} className="space-y-3 text-xs">
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={cfgForm.enableRepacking} onChange={(e) => setCfgForm({ ...cfgForm, enableRepacking: e.target.checked })} />
            <span>Allow Carton / Box / Piece Repacking &amp; Unit Conversions</span>
          </label>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={cfgForm.enableQualityInspection} onChange={(e) => setCfgForm({ ...cfgForm, enableQualityInspection: e.target.checked })} />
            <span>Enable Quality Control (QC) Inspections</span>
          </label>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={cfgForm.requireQcBeforeFgReceipt} onChange={(e) => setCfgForm({ ...cfgForm, requireQcBeforeFgReceipt: e.target.checked })} />
            <span>Block Finished Goods Receipt unless QC Inspection is PASSED</span>
          </label>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={cfgForm.autoPostAccounting} onChange={(e) => setCfgForm({ ...cfgForm, autoPostAccounting: e.target.checked })} />
            <span>Auto-post WIP (1210), Inventory (1200), Labor (5040), Overhead (5020) &amp; Wastage (5030) GL vouchers</span>
          </label>
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setOpenConfig(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Save Rules</button>
          </div>
        </form>
      </Modal>

      <Modal open={openRm} title="Create Raw / Packaging Material" onClose={() => setOpenRm(false)}>
        <form onSubmit={submitRawMaterial} className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <input required placeholder="Material SKU (e.g. RM-SUGAR-KG)" value={rmForm.sku} onChange={(e) => setRmForm({ ...rmForm, sku: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required placeholder="Material Name" value={rmForm.name} onChange={(e) => setRmForm({ ...rmForm, name: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <select value={rmForm.productRole} onChange={(e) => setRmForm({ ...rmForm, productRole: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="RAW_MATERIAL">Raw Material</option>
            <option value="PACKAGING_MATERIAL">Packaging Material</option>
            <option value="SEMI_FINISHED">Semi-Finished</option>
            <option value="CONSUMABLE">Consumable</option>
          </select>
          <select required value={rmForm.baseUnitId} onChange={(e) => setRmForm({ ...rmForm, baseUnitId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Base Unit</option>
            {(data?.units || []).map((u: any) => <option key={u.id} value={u.id}>{u.name} ({u.shortCode})</option>)}
          </select>
          <input required type="number" step="0.01" placeholder="Standard Purchase Cost (Rs.)" value={rmForm.purchasePrice} onChange={(e) => setRmForm({ ...rmForm, purchasePrice: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input type="number" placeholder="Min Stock Level" value={rmForm.minStockQty} onChange={(e) => setRmForm({ ...rmForm, minStockQty: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <div className="sm:col-span-2 flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setOpenRm(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Save Material</button>
          </div>
        </form>
      </Modal>

      <Modal open={openMrpPr} title="Raise Purchase Requisition (MRP Integration)" onClose={() => setOpenMrpPr(false)}>
        <form onSubmit={submitMrpPr} className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <select required value={mrpForm.warehouseId} onChange={(e) => setMrpForm({ ...mrpForm, warehouseId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Receiving Warehouse</option>
            {(data?.warehouses || []).map((w: any) => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
          <select required value={mrpForm.supplierId} onChange={(e) => setMrpForm({ ...mrpForm, supplierId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Supplier</option>
            {(data?.suppliers || []).map((s: any) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
          <select required value={mrpForm.productId} onChange={(e) => setMrpForm({ ...mrpForm, productId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Material</option>
            {(data?.products || []).map((p: any) => <option key={p.id} value={p.id}>{p.sku} — {p.name}</option>)}
          </select>
          <select required value={mrpForm.unitId} onChange={(e) => setMrpForm({ ...mrpForm, unitId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Unit</option>
            {(data?.units || []).map((u: any) => <option key={u.id} value={u.id}>{u.name} ({u.shortCode})</option>)}
          </select>
          <input required type="number" step="0.001" placeholder="Quantity" value={mrpForm.qty} onChange={(e) => setMrpForm({ ...mrpForm, qty: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input type="number" step="0.01" placeholder="Unit Price Override (Optional)" value={mrpForm.unitPrice} onChange={(e) => setMrpForm({ ...mrpForm, unitPrice: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input placeholder="Notes" value={mrpForm.notes} onChange={(e) => setMrpForm({ ...mrpForm, notes: e.target.value })} className="sm:col-span-2 px-3 py-2 border border-slate-300 rounded-md" />
          <div className="sm:col-span-2 flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setOpenMrpPr(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Create Purchase Requisition</button>
          </div>
        </form>
      </Modal>

      <Modal open={openBom} title="Create Bill of Materials (BOM)" onClose={() => setOpenBom(false)}>
        <form onSubmit={submitBom} className="space-y-3 text-xs">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <input required placeholder="BOM Code (BOM-FG-01)" value={bomForm.bomCode} onChange={(e) => setBomForm({ ...bomForm, bomCode: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
            <input required placeholder="BOM Formula Name" value={bomForm.name} onChange={(e) => setBomForm({ ...bomForm, name: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
            <select required value={bomForm.productId} onChange={(e) => setBomForm({ ...bomForm, productId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
              <option value="">Output Finished Good</option>
              {(data?.products || []).map((p: any) => <option key={p.id} value={p.id}>{p.sku} — {p.name}</option>)}
            </select>
            <div className="grid grid-cols-2 gap-2">
              <input required type="number" step="0.001" placeholder="Batch Output Qty" value={bomForm.outputQty} onChange={(e) => setBomForm({ ...bomForm, outputQty: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
              <select required value={bomForm.outputUnitId} onChange={(e) => setBomForm({ ...bomForm, outputUnitId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
                <option value="">Unit</option>
                {(data?.units || []).map((u: any) => <option key={u.id} value={u.id}>{u.shortCode}</option>)}
              </select>
            </div>
            <input type="number" step="0.01" placeholder="Std Labor Cost (Rs.)" value={bomForm.standardLaborCost} onChange={(e) => setBomForm({ ...bomForm, standardLaborCost: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
            <input type="number" step="0.01" placeholder="Std Overhead Cost (Rs.)" value={bomForm.standardOverheadCost} onChange={(e) => setBomForm({ ...bomForm, standardOverheadCost: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
            <input type="number" step="0.01" placeholder="Std Machinery Cost (Rs.)" value={bomForm.standardMachineryCost} onChange={(e) => setBomForm({ ...bomForm, standardMachineryCost: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
            <input type="number" placeholder="Shelf Life (Days)" value={bomForm.shelfLifeDays} onChange={(e) => setBomForm({ ...bomForm, shelfLifeDays: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          </div>

          <div className="border-t border-slate-200 pt-2">
            <div className="flex justify-between items-center mb-2">
              <span className="font-semibold text-slate-800">Raw Material &amp; Packaging Components</span>
              <button
                type="button"
                onClick={() => setBomForm({ ...bomForm, items: [...bomForm.items, { componentProductId: '', unitId: '', qtyPerBatch: '', wastagePct: '0' }] })}
                className="text-[#14532D] font-semibold hover:underline"
              >
                + Add Component
              </button>
            </div>
            <div className="space-y-2">
              {bomForm.items.map((it, idx) => (
                <div key={idx} className="grid grid-cols-12 gap-2">
                  <select
                    required
                    value={it.componentProductId}
                    onChange={(e) => {
                      const next = [...bomForm.items];
                      next[idx].componentProductId = e.target.value;
                      const prod = prodMap.get(e.target.value);
                      if (prod && !next[idx].unitId) next[idx].unitId = prod.baseUnitId;
                      setBomForm({ ...bomForm, items: next });
                    }}
                    className="col-span-5 px-2 py-1.5 border border-slate-300 rounded-md"
                  >
                    <option value="">Component Material</option>
                    {(data?.products || []).map((p: any) => <option key={p.id} value={p.id}>{p.sku} — {p.name}</option>)}
                  </select>
                  <select
                    required
                    value={it.unitId}
                    onChange={(e) => {
                      const next = [...bomForm.items];
                      next[idx].unitId = e.target.value;
                      setBomForm({ ...bomForm, items: next });
                    }}
                    className="col-span-3 px-2 py-1.5 border border-slate-300 rounded-md"
                  >
                    <option value="">Unit</option>
                    {(data?.units || []).map((u: any) => <option key={u.id} value={u.id}>{u.shortCode}</option>)}
                  </select>
                  <input
                    required
                    type="number"
                    step="0.0001"
                    placeholder="Qty"
                    value={it.qtyPerBatch}
                    onChange={(e) => {
                      const next = [...bomForm.items];
                      next[idx].qtyPerBatch = e.target.value;
                      setBomForm({ ...bomForm, items: next });
                    }}
                    className="col-span-2 px-2 py-1.5 border border-slate-300 rounded-md"
                  />
                  <input
                    type="number"
                    step="0.1"
                    placeholder="Waste %"
                    value={it.wastagePct}
                    onChange={(e) => {
                      const next = [...bomForm.items];
                      next[idx].wastagePct = e.target.value;
                      setBomForm({ ...bomForm, items: next });
                    }}
                    className="col-span-2 px-2 py-1.5 border border-slate-300 rounded-md"
                  />
                </div>
              ))}
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setOpenBom(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Save BOM</button>
          </div>
        </form>
      </Modal>

      <Modal open={openPlan} title="New Production Plan" onClose={() => setOpenPlan(false)}>
        <form onSubmit={submitPlan} className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <input required placeholder="Plan Title" value={planForm.title} onChange={(e) => setPlanForm({ ...planForm, title: e.target.value })} className="sm:col-span-2 px-3 py-2 border border-slate-300 rounded-md" />
          <select required value={planForm.warehouseId} onChange={(e) => setPlanForm({ ...planForm, warehouseId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Target Warehouse</option>
            {(data?.warehouses || []).map((w: any) => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
          <input required type="month" value={planForm.planPeriod} onChange={(e) => setPlanForm({ ...planForm, planPeriod: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required type="date" value={planForm.startDate} onChange={(e) => setPlanForm({ ...planForm, startDate: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required type="date" value={planForm.endDate} onChange={(e) => setPlanForm({ ...planForm, endDate: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <select required value={planForm.productId} onChange={(e) => setPlanForm({ ...planForm, productId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Finished Product</option>
            {(data?.products || []).map((p: any) => <option key={p.id} value={p.id}>{p.sku} — {p.name}</option>)}
          </select>
          <select value={planForm.bomId} onChange={(e) => setPlanForm({ ...planForm, bomId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">BOM (Optional)</option>
            {(data?.boms || []).map((b: any) => <option key={b.id} value={b.id}>{b.bomCode} — {b.name}</option>)}
          </select>
          <select required value={planForm.unitId} onChange={(e) => setPlanForm({ ...planForm, unitId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Unit</option>
            {(data?.units || []).map((u: any) => <option key={u.id} value={u.id}>{u.shortCode}</option>)}
          </select>
          <input required type="number" step="0.001" placeholder="Planned Qty" value={planForm.plannedQty} onChange={(e) => setPlanForm({ ...planForm, plannedQty: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <div className="sm:col-span-2 flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setOpenPlan(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Create Plan</button>
          </div>
        </form>
      </Modal>

      <Modal open={openMo} title="Create Manufacturing Order" onClose={() => setOpenMo(false)}>
        <form onSubmit={submitMo} className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <select required value={moForm.sourceWarehouseId} onChange={(e) => setMoForm({ ...moForm, sourceWarehouseId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Raw Material Source Warehouse</option>
            {(data?.warehouses || []).map((w: any) => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
          <select required value={moForm.targetWarehouseId} onChange={(e) => setMoForm({ ...moForm, targetWarehouseId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Finished Goods Target Warehouse</option>
            {(data?.warehouses || []).map((w: any) => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
          <select
            value={moForm.bomId}
            onChange={(e) => {
              const b = (data?.boms || []).find((x: any) => x.id === e.target.value);
              setMoForm({
                ...moForm,
                bomId: e.target.value,
                productId: b ? b.productId : moForm.productId,
                outputUnitId: b ? b.outputUnitId : moForm.outputUnitId,
                plannedQty: b ? String(Number(b.outputQty)) : moForm.plannedQty,
              });
            }}
            className="px-3 py-2 border border-slate-300 rounded-md"
          >
            <option value="">Select BOM (Auto-fills materials)</option>
            {(data?.boms || []).map((b: any) => <option key={b.id} value={b.id}>{b.bomCode} — {b.name}</option>)}
          </select>
          <select required value={moForm.productId} onChange={(e) => setMoForm({ ...moForm, productId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Finished Product</option>
            {(data?.products || []).map((p: any) => <option key={p.id} value={p.id}>{p.sku} — {p.name}</option>)}
          </select>
          <select required value={moForm.outputUnitId} onChange={(e) => setMoForm({ ...moForm, outputUnitId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Output Unit</option>
            {(data?.units || []).map((u: any) => <option key={u.id} value={u.id}>{u.name} ({u.shortCode})</option>)}
          </select>
          <input required type="number" step="0.001" placeholder="Planned Output Qty" value={moForm.plannedQty} onChange={(e) => setMoForm({ ...moForm, plannedQty: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required type="date" value={moForm.plannedStartDate} onChange={(e) => setMoForm({ ...moForm, plannedStartDate: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required type="date" value={moForm.plannedEndDate} onChange={(e) => setMoForm({ ...moForm, plannedEndDate: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input placeholder="Target Batch Number (Auto if blank)" value={moForm.targetBatchNumber} onChange={(e) => setMoForm({ ...moForm, targetBatchNumber: e.target.value })} className="sm:col-span-2 px-3 py-2 border border-slate-300 rounded-md" />
          <div className="sm:col-span-2 flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setOpenMo(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Create MO</button>
          </div>
        </form>
      </Modal>

      <Modal open={openReq} title="New Material Requisition" onClose={() => setOpenReq(false)}>
        <form onSubmit={submitReq} className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <select required value={reqForm.manufacturingOrderId} onChange={(e) => setReqForm({ ...reqForm, manufacturingOrderId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Manufacturing Order</option>
            {(data?.manufacturingOrders || []).map((m: any) => <option key={m.id} value={m.id}>{m.moNumber}</option>)}
          </select>
          <input required type="date" value={reqForm.requiredDate} onChange={(e) => setReqForm({ ...reqForm, requiredDate: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <select required value={reqForm.productId} onChange={(e) => setReqForm({ ...reqForm, productId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Raw Material</option>
            {(data?.products || []).map((p: any) => <option key={p.id} value={p.id}>{p.sku} — {p.name}</option>)}
          </select>
          <div className="grid grid-cols-2 gap-2">
            <input required type="number" step="0.001" placeholder="Requested Qty" value={reqForm.requestedQty} onChange={(e) => setReqForm({ ...reqForm, requestedQty: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
            <select required value={reqForm.unitId} onChange={(e) => setReqForm({ ...reqForm, unitId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
              <option value="">Unit</option>
              {(data?.units || []).map((u: any) => <option key={u.id} value={u.id}>{u.shortCode}</option>)}
            </select>
          </div>
          <div className="sm:col-span-2 flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setOpenReq(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Submit Requisition</button>
          </div>
        </form>
      </Modal>

      <Modal open={openIssue} title="Issue Raw Materials to Production (FEFO)" onClose={() => setOpenIssue(false)}>
        <form onSubmit={submitIssue} className="space-y-3 text-xs">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <select required value={issueForm.moId} onChange={(e) => setIssueForm({ ...issueForm, moId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
              <option value="">Manufacturing Order</option>
              {(data?.manufacturingOrders || []).map((m: any) => <option key={m.id} value={m.id}>{m.moNumber} ({m.status})</option>)}
            </select>
            <input required type="date" value={issueForm.issueDate} onChange={(e) => setIssueForm({ ...issueForm, issueDate: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          </div>
          <div className="space-y-2">
            {issueForm.items.map((it, idx) => (
              <div key={idx} className="grid grid-cols-12 gap-2">
                <select
                  required
                  value={it.productId}
                  onChange={(e) => {
                    const next = [...issueForm.items];
                    next[idx].productId = e.target.value;
                    const p = prodMap.get(e.target.value);
                    if (p && !next[idx].unitId) next[idx].unitId = p.baseUnitId;
                    setIssueForm({ ...issueForm, items: next });
                  }}
                  className="col-span-5 px-2 py-1.5 border border-slate-300 rounded-md"
                >
                  <option value="">Material</option>
                  {(data?.products || []).map((p: any) => <option key={p.id} value={p.id}>{p.sku} — {p.name}</option>)}
                </select>
                <select
                  required
                  value={it.unitId}
                  onChange={(e) => {
                    const next = [...issueForm.items];
                    next[idx].unitId = e.target.value;
                    setIssueForm({ ...issueForm, items: next });
                  }}
                  className="col-span-3 px-2 py-1.5 border border-slate-300 rounded-md"
                >
                  <option value="">Unit</option>
                  {(data?.units || []).map((u: any) => <option key={u.id} value={u.id}>{u.shortCode}</option>)}
                </select>
                <input
                  required
                  type="number"
                  step="0.001"
                  placeholder="Qty"
                  value={it.qty}
                  onChange={(e) => {
                    const next = [...issueForm.items];
                    next[idx].qty = e.target.value;
                    setIssueForm({ ...issueForm, items: next });
                  }}
                  className="col-span-4 px-2 py-1.5 border border-slate-300 rounded-md"
                />
              </div>
            ))}
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setOpenIssue(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Issue Materials &amp; Post WIP</button>
          </div>
        </form>
      </Modal>

      <Modal open={openReturn} title="Return Unused Material to Warehouse" onClose={() => setOpenReturn(false)}>
        <form onSubmit={submitReturn} className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <select required value={retForm.moId} onChange={(e) => setRetForm({ ...retForm, moId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Manufacturing Order</option>
            {(data?.manufacturingOrders || []).map((m: any) => <option key={m.id} value={m.id}>{m.moNumber}</option>)}
          </select>
          <select required value={retForm.productId} onChange={(e) => setRetForm({ ...retForm, productId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Material</option>
            {(data?.products || []).map((p: any) => <option key={p.id} value={p.id}>{p.sku} — {p.name}</option>)}
          </select>
          <select required value={retForm.batchId} onChange={(e) => setRetForm({ ...retForm, batchId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Original Issued Batch</option>
            {(data?.stockBatches || [])
              .filter((b: any) => !retForm.productId || b.productId === retForm.productId)
              .map((b: any) => (
                <option key={b.batchId} value={b.batchId}>{b.batchNumber}</option>
              ))}
          </select>
          <div className="grid grid-cols-2 gap-2">
            <input required type="number" step="0.001" placeholder="Return Qty" value={retForm.qty} onChange={(e) => setRetForm({ ...retForm, qty: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
            <select required value={retForm.unitId} onChange={(e) => setRetForm({ ...retForm, unitId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
              <option value="">Unit</option>
              {(data?.units || []).map((u: any) => <option key={u.id} value={u.id}>{u.shortCode}</option>)}
            </select>
          </div>
          <div className="sm:col-span-2 flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setOpenReturn(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Return Stock &amp; Reverse WIP</button>
          </div>
        </form>
      </Modal>

      <Modal open={openWastage} title="Record Production Wastage" onClose={() => setOpenWastage(false)}>
        <form onSubmit={submitWastage} className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <select required value={wasteForm.warehouseId} onChange={(e) => setWasteForm({ ...wasteForm, warehouseId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Warehouse</option>
            {(data?.warehouses || []).map((w: any) => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
          <select value={wasteForm.manufacturingOrderId} onChange={(e) => setWasteForm({ ...wasteForm, manufacturingOrderId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Manufacturing Order (Optional)</option>
            {(data?.manufacturingOrders || []).map((m: any) => <option key={m.id} value={m.id}>{m.moNumber}</option>)}
          </select>
          <select required value={wasteForm.productId} onChange={(e) => setWasteForm({ ...wasteForm, productId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Wasted Material / Product</option>
            {(data?.products || []).map((p: any) => <option key={p.id} value={p.id}>{p.sku} — {p.name}</option>)}
          </select>
          <input required type="number" step="0.001" placeholder="Wastage Qty (Base Units)" value={wasteForm.qtyBaseUnits} onChange={(e) => setWasteForm({ ...wasteForm, qtyBaseUnits: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <select value={wasteForm.wastageStage} onChange={(e) => setWasteForm({ ...wasteForm, wastageStage: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="IN_PROCESS">In Process</option>
            <option value="MATERIAL_ISSUE">Material Issue</option>
            <option value="COMPLETION">Completion</option>
            <option value="QC_REJECT">QC Reject</option>
          </select>
          <select value={wasteForm.reason} onChange={(e) => setWasteForm({ ...wasteForm, reason: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="SPILLAGE">Spillage</option>
            <option value="MACHINE_FAULT">Machine Fault</option>
            <option value="PACKAGING_DAMAGE">Packaging Damage</option>
            <option value="QC_REJECT">QC Reject</option>
            <option value="TRIMMING_LOSS">Trimming Loss</option>
            <option value="OTHER">Other</option>
          </select>
          <label className="sm:col-span-2 flex items-center gap-2">
            <input type="checkbox" checked={wasteForm.deductFromWarehouse} onChange={(e) => setWasteForm({ ...wasteForm, deductFromWarehouse: e.target.checked })} />
            <span>Deduct directly from warehouse inventory (un-issued / stored stock)</span>
          </label>
          <div className="sm:col-span-2 flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setOpenWastage(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Record Wastage</button>
          </div>
        </form>
      </Modal>

      <Modal open={openQc} title="Quality Inspection (QC)" onClose={() => setOpenQc(false)}>
        <form onSubmit={submitQc} className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <select required value={qcForm.warehouseId} onChange={(e) => setQcForm({ ...qcForm, warehouseId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Warehouse</option>
            {(data?.warehouses || []).map((w: any) => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
          <select
            value={qcForm.manufacturingOrderId}
            onChange={(e) => {
              const m = moMap.get(e.target.value);
              setQcForm({
                ...qcForm,
                manufacturingOrderId: e.target.value,
                productId: m ? m.productId : qcForm.productId,
                batchNumber: m ? m.targetBatchNumber || m.moNumber : qcForm.batchNumber,
              });
            }}
            className="px-3 py-2 border border-slate-300 rounded-md"
          >
            <option value="">Manufacturing Order</option>
            {(data?.manufacturingOrders || []).map((m: any) => <option key={m.id} value={m.id}>{m.moNumber}</option>)}
          </select>
          <select required value={qcForm.productId} onChange={(e) => setQcForm({ ...qcForm, productId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Product</option>
            {(data?.products || []).map((p: any) => <option key={p.id} value={p.id}>{p.sku} — {p.name}</option>)}
          </select>
          <input required placeholder="Batch Number" value={qcForm.batchNumber} onChange={(e) => setQcForm({ ...qcForm, batchNumber: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required type="number" step="0.001" placeholder="Sample Qty" value={qcForm.sampleSizeQty} onChange={(e) => setQcForm({ ...qcForm, sampleSizeQty: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <div className="grid grid-cols-2 gap-2">
            <input required type="number" step="0.001" placeholder="Passed" value={qcForm.passedQty} onChange={(e) => setQcForm({ ...qcForm, passedQty: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
            <input required type="number" step="0.001" placeholder="Failed" value={qcForm.failedQty} onChange={(e) => setQcForm({ ...qcForm, failedQty: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          </div>
          <select value={qcForm.result} onChange={(e) => setQcForm({ ...qcForm, result: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="PASSED">PASSED</option>
            <option value="CONDITIONAL_PASS">CONDITIONAL PASS</option>
            <option value="FAILED">FAILED</option>
          </select>
          <input required placeholder="Inspector Name" value={qcForm.inspectorName} onChange={(e) => setQcForm({ ...qcForm, inspectorName: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <div className="sm:col-span-2 flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setOpenQc(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Save QC Result</button>
          </div>
        </form>
      </Modal>

      <Modal open={openComplete} title="Record Production Completion & Costing" onClose={() => setOpenComplete(false)}>
        <form onSubmit={submitComplete} className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <select required value={compForm.moId} onChange={(e) => setCompForm({ ...compForm, moId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Manufacturing Order</option>
            {(data?.manufacturingOrders || []).map((m: any) => <option key={m.id} value={m.id}>{m.moNumber}</option>)}
          </select>
          <input required type="number" step="0.001" placeholder="Produced Qty" value={compForm.producedQty} onChange={(e) => setCompForm({ ...compForm, producedQty: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required placeholder="Finished Batch #" value={compForm.batchNumber} onChange={(e) => setCompForm({ ...compForm, batchNumber: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input placeholder="Lot # (Optional)" value={compForm.lotNumber} onChange={(e) => setCompForm({ ...compForm, lotNumber: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <div>
            <label className="text-[11px] text-slate-500">Manufacturing Date</label>
            <input required type="date" value={compForm.mfgDate} onChange={(e) => setCompForm({ ...compForm, mfgDate: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md" />
          </div>
          <div>
            <label className="text-[11px] text-slate-500">Expiry Date (Auto from BOM if blank)</label>
            <input type="date" value={compForm.expiryDate} onChange={(e) => setCompForm({ ...compForm, expiryDate: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md" />
          </div>
          <input type="number" step="0.01" placeholder="Direct Labor Cost (Rs.)" value={compForm.laborCost} onChange={(e) => setCompForm({ ...compForm, laborCost: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input type="number" step="0.01" placeholder="Overhead Cost (Rs.)" value={compForm.overheadCost} onChange={(e) => setCompForm({ ...compForm, overheadCost: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input type="number" step="0.01" placeholder="Machinery Cost (Rs.)" value={compForm.machineryCost} onChange={(e) => setCompForm({ ...compForm, machineryCost: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input type="number" step="0.001" placeholder="Completion Wastage Qty" value={compForm.wastageBaseQty} onChange={(e) => setCompForm({ ...compForm, wastageBaseQty: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          {can('manufacturing', 'approve') && (
            <label className="sm:col-span-2 flex items-center gap-2">
              <input type="checkbox" checked={compForm.approveAndPostFgReceipt} onChange={(e) => setCompForm({ ...compForm, approveAndPostFgReceipt: e.target.checked })} />
              <span>Approve &amp; Post Finished Goods Receipt immediately</span>
            </label>
          )}
          <div className="sm:col-span-2 flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setOpenComplete(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Submit Completion</button>
          </div>
        </form>
      </Modal>

      <Modal open={openRepack} title="Repacking & Carton / Box / Piece Conversion" onClose={() => setOpenRepack(false)}>
        <form onSubmit={submitRepack} className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <select value={repackForm.conversionType} onChange={(e) => setRepackForm({ ...repackForm, conversionType: e.target.value })} className="sm:col-span-2 px-3 py-2 border border-slate-300 rounded-md">
            <option value="CARTON_TO_BOX">Carton → Box Conversion</option>
            <option value="CARTON_TO_PIECE">Carton → Piece Conversion</option>
            <option value="BOX_TO_PIECE">Box → Piece Conversion</option>
            <option value="PIECE_TO_BOX">Piece → Box Repacking</option>
            <option value="PIECE_TO_CARTON">Piece → Carton Repacking</option>
            <option value="BOX_TO_CARTON">Box → Carton Repacking</option>
            <option value="SKU_REPACK">Cross-SKU Repacking</option>
          </select>
          <select required value={repackForm.sourceWarehouseId} onChange={(e) => setRepackForm({ ...repackForm, sourceWarehouseId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Source Warehouse</option>
            {(data?.warehouses || []).map((w: any) => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
          <select required value={repackForm.targetWarehouseId} onChange={(e) => setRepackForm({ ...repackForm, targetWarehouseId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Target Warehouse</option>
            {(data?.warehouses || []).map((w: any) => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
          <select
            required
            value={repackForm.sourceProductId}
            onChange={(e) => {
              const p = prodMap.get(e.target.value);
              setRepackForm({
                ...repackForm,
                sourceProductId: e.target.value,
                sourceUnitId: p?.baseUnitId || repackForm.sourceUnitId,
                targetProductId: repackForm.targetProductId || e.target.value,
                targetUnitId: repackForm.targetUnitId || p?.baseUnitId || '',
              });
            }}
            className="px-3 py-2 border border-slate-300 rounded-md"
          >
            <option value="">Source Product</option>
            {(data?.products || []).map((p: any) => <option key={p.id} value={p.id}>{p.sku} — {p.name}</option>)}
          </select>
          <select value={repackForm.sourceBatchId} onChange={(e) => setRepackForm({ ...repackForm, sourceBatchId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Source Batch (FEFO if blank)</option>
            {(data?.stockBatches || [])
              .filter((b: any) => Number(b.availableQty) > 0 && (!repackForm.sourceProductId || b.productId === repackForm.sourceProductId))
              .map((b: any) => (
                <option key={b.batchId} value={b.batchId}>{b.batchNumber} (Avail: {Number(b.availableQty)})</option>
              ))}
          </select>
          <div className="grid grid-cols-2 gap-2">
            <input required type="number" step="0.001" placeholder="Source Qty" value={repackForm.sourceQty} onChange={(e) => setRepackForm({ ...repackForm, sourceQty: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
            <select required value={repackForm.sourceUnitId} onChange={(e) => setRepackForm({ ...repackForm, sourceUnitId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
              <option value="">Source Unit</option>
              {(data?.units || []).map((u: any) => <option key={u.id} value={u.id}>{u.shortCode}</option>)}
            </select>
          </div>
          <select required value={repackForm.targetProductId} onChange={(e) => setRepackForm({ ...repackForm, targetProductId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Target Product</option>
            {(data?.products || []).map((p: any) => <option key={p.id} value={p.id}>{p.sku} — {p.name}</option>)}
          </select>
          <div className="grid grid-cols-2 gap-2">
            <input required type="number" step="0.001" placeholder="Target Qty" value={repackForm.targetQty} onChange={(e) => setRepackForm({ ...repackForm, targetQty: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
            <select required value={repackForm.targetUnitId} onChange={(e) => setRepackForm({ ...repackForm, targetUnitId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
              <option value="">Target Unit</option>
              {(data?.units || []).map((u: any) => <option key={u.id} value={u.id}>{u.shortCode}</option>)}
            </select>
          </div>
          <input required placeholder="Target Batch #" value={repackForm.targetBatchNumber} onChange={(e) => setRepackForm({ ...repackForm, targetBatchNumber: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required type="date" value={repackForm.mfgDate} onChange={(e) => setRepackForm({ ...repackForm, mfgDate: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input type="date" value={repackForm.expiryDate} onChange={(e) => setRepackForm({ ...repackForm, expiryDate: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input type="number" step="0.01" placeholder="Repacking Labor Cost" value={repackForm.laborCost} onChange={(e) => setRepackForm({ ...repackForm, laborCost: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input type="number" step="0.01" placeholder="Overhead Cost" value={repackForm.overheadCost} onChange={(e) => setRepackForm({ ...repackForm, overheadCost: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          {can('manufacturing', 'approve') && (
            <label className="sm:col-span-2 flex items-center gap-2">
              <input type="checkbox" checked={repackForm.executeNow} onChange={(e) => setRepackForm({ ...repackForm, executeNow: e.target.checked })} />
              <span>Execute repacking conversion &amp; post inventory/GL immediately</span>
            </label>
          )}
          <div className="sm:col-span-2 flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setOpenRepack(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Submit Repack</button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
