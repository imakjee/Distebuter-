import React, { useEffect, useMemo, useState } from 'react';
import { apiFetch } from '../lib/api.ts';
import { formatNumber, formatPKR, formatPKTDate } from '../lib/pk-validators.ts';
import { useAuth } from '../context/AuthContext.tsx';
import { DataTable, FeedbackBanner, Modal, PageHeader, StatTile, StatusText } from '../components/ErpUi.tsx';

type ChannelTab = 'analytics' | 'primary' | 'secondary' | 'tertiary';
type AnalyticsBreakdownTab = 'overview' | 'distributors' | 'territories' | 'brands' | 'products' | 'salesmen' | 'targets';

export function SalesChannelsView() {
  const { erpUser, accessibleCompanies, companyBranches, can } = useAuth();
  const [tab, setTab] = useState<ChannelTab>('analytics');
  const [breakdownTab, setBreakdownTab] = useState<AnalyticsBreakdownTab>('overview');
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState<{ text: string; type: 'error' | 'success' } | null>(null);

  const today = new Date().toISOString().slice(0, 10);
  const currentMonth = today.slice(0, 7);

  const [filters, setFilters] = useState({
    periodMonth: currentMonth,
    from: '',
    to: '',
    companyScope: 'ACTIVE' as 'ACTIVE' | 'ALL',
    distributorId: '',
    territoryId: '',
    brandId: '',
    productId: '',
    salesmanId: '',
  });

  const [meta, setMeta] = useState<{
    distributors: any[];
    customers: any[];
    territories: any[];
    brands: any[];
    products: any[];
    units: any[];
    salesmen: any[];
  }>({
    distributors: [],
    customers: [],
    territories: [],
    brands: [],
    products: [],
    units: [],
    salesmen: [],
  });

  const [analytics, setAnalytics] = useState<any>(null);
  const [targets, setTargets] = useState<any[]>([]);
  const [primaryData, setPrimaryData] = useState<any>(null);
  const [secondaryData, setSecondaryData] = useState<any>(null);
  const [tertiaryData, setTertiaryData] = useState<any>(null);

  // Modals
  const [openTargetModal, setOpenTargetModal] = useState(false);
  const [receiveTarget, setReceiveTarget] = useState<any>(null);
  const [openSecOrderModal, setOpenSecOrderModal] = useState(false);
  const [openSecReceiptModal, setOpenSecReceiptModal] = useState(false);
  const [openSecReturnModal, setOpenSecReturnModal] = useState(false);
  const [openTerReportModal, setOpenTerReportModal] = useState(false);
  const [openPosSyncModal, setOpenPosSyncModal] = useState(false);

  const [targetForm, setTargetForm] = useState({
    channel: 'PRIMARY',
    periodMonth: currentMonth,
    branchId: '',
    distributorId: '',
    salesmanId: '',
    territoryId: '',
    brandId: '',
    productId: '',
    targetQty: '0',
    targetAmount: '',
    notes: '',
  });

  const [receiveForm, setReceiveForm] = useState({
    receivedDate: today,
    notes: '',
  });

  const [secOrderForm, setSecOrderForm] = useState({
    distributorId: '',
    customerId: '',
    salesmanId: '',
    saleType: 'CREDIT',
    orderDate: today,
    productId: '',
    unitId: '',
    qty: '10',
    unitPrice: '',
    discountAmount: '0',
    freeQty: '0',
    gstRate: '18',
    notes: '',
  });

  const [secReceiptForm, setSecReceiptForm] = useState({
    distributorId: '',
    customerId: '',
    secondaryInvoiceId: '',
    paymentMethod: 'CASH',
    amount: '',
    receiptDate: today,
    referenceNo: '',
  });

  const [secReturnForm, setSecReturnForm] = useState({
    distributorId: '',
    customerId: '',
    salesmanId: '',
    returnDate: today,
    disposition: 'RESTOCK_AVAILABLE',
    productId: '',
    batchNumber: '',
    qtyBaseUnits: '1',
    unitAmount: '',
    reason: '',
  });

  const [terReportForm, setTerReportForm] = useState({
    customerId: '',
    saleDate: today,
    reportingSource: 'MANUAL_REPORT',
    posTerminalId: '',
    posReceiptRef: '',
    productId: '',
    unitId: '',
    qty: '1',
    unitRetailPrice: '',
    notes: '',
  });

  const [posSyncForm, setPosSyncForm] = useState({
    posTerminalId: 'POS-TERM-01',
    customerId: '',
    posReceiptRef: `POS-RCP-${Date.now().toString().slice(-4)}`,
    saleDate: today,
    productId: '',
    unitId: '',
    qty: '2',
    unitRetailPrice: '',
  });

  const queryStr = useMemo(() => {
    const p = new URLSearchParams();
    if (filters.periodMonth) p.set('periodMonth', filters.periodMonth);
    if (filters.from) p.set('from', filters.from);
    if (filters.to) p.set('to', filters.to);
    if (filters.companyScope === 'ALL') p.set('companyScope', 'ALL');
    if (filters.distributorId) p.set('distributorId', filters.distributorId);
    if (filters.territoryId) p.set('territoryId', filters.territoryId);
    if (filters.brandId) p.set('brandId', filters.brandId);
    if (filters.productId) p.set('productId', filters.productId);
    if (filters.salesmanId) p.set('salesmanId', filters.salesmanId);
    return p.toString();
  }, [filters]);

  const loadAll = async () => {
    setLoading(true);
    try {
      const [mRes, aRes, tRes, pRes, sRes, terRes] = await Promise.all([
        apiFetch<any>('/api/v1/channels/meta'),
        apiFetch<any>(`/api/v1/channels/analytics?${queryStr}`),
        apiFetch<any[]>(`/api/v1/channels/targets?periodMonth=${encodeURIComponent(filters.periodMonth)}`),
        apiFetch<any>(`/api/v1/channels/primary/overview?${queryStr}`),
        apiFetch<any>(`/api/v1/channels/secondary/overview?${queryStr}`),
        apiFetch<any>(`/api/v1/channels/tertiary/overview?${queryStr}`),
      ]);
      setMeta(mRes);
      setAnalytics(aRes);
      setTargets(tRes);
      setPrimaryData(pRes);
      setSecondaryData(sRes);
      setTertiaryData(terRes);
    } catch (err: any) {
      setMsg({ text: err.message || 'Failed to load sales channel data.', type: 'error' });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadAll();
  }, [erpUser?.companyId, queryStr]);

  const makeIdem = (prefix: string) => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  const handleSaveTarget = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/channels/targets', {
        method: 'POST',
        body: JSON.stringify({
          channel: targetForm.channel,
          periodMonth: targetForm.periodMonth,
          branchId: targetForm.branchId || null,
          distributorId: targetForm.distributorId || null,
          salesmanId: targetForm.salesmanId || null,
          territoryId: targetForm.territoryId || null,
          brandId: targetForm.brandId || null,
          productId: targetForm.productId || null,
          targetQty: Number(targetForm.targetQty || 0),
          targetAmount: Number(targetForm.targetAmount),
          notes: targetForm.notes || undefined,
        }),
      });
      setOpenTargetModal(false);
      setMsg({ text: 'Monthly channel target saved.', type: 'success' });
      loadAll();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleReceivePrimaryStock = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!receiveTarget) return;
    try {
      await apiFetch('/api/v1/channels/primary/receive-stock', {
        method: 'POST',
        body: JSON.stringify({
          salesInvoiceId: receiveTarget.id,
          receivedDate: receiveForm.receivedDate,
          notes: receiveForm.notes || undefined,
          idempotencyKey: makeIdem('DGRN'),
        }),
      });
      setReceiveTarget(null);
      setMsg({ text: `Invoice ${receiveTarget.invoiceNumber} received into distributor-owned stock.`, type: 'success' });
      loadAll();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleBookSecondaryOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/channels/secondary/orders', {
        method: 'POST',
        body: JSON.stringify({
          distributorId: secOrderForm.distributorId,
          customerId: secOrderForm.customerId,
          salesmanId: secOrderForm.salesmanId || null,
          orderSource: 'ERP',
          saleType: secOrderForm.saleType,
          orderDate: secOrderForm.orderDate,
          notes: secOrderForm.notes || undefined,
          idempotencyKey: makeIdem('SECSO'),
          items: [
            {
              productId: secOrderForm.productId,
              unitId: secOrderForm.unitId || undefined,
              qty: Number(secOrderForm.qty),
              unitPrice: Number(secOrderForm.unitPrice),
              discountAmount: Number(secOrderForm.discountAmount || 0),
              freeQty: Number(secOrderForm.freeQty || 0),
              gstRate: Number(secOrderForm.gstRate || 18),
            },
          ],
        }),
      });
      setOpenSecOrderModal(false);
      setMsg({ text: 'Secondary retailer order booked (Pending Distributor Invoicing).', type: 'success' });
      loadAll();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleInvoiceSecondaryOrder = async (orderId: string) => {
    try {
      await apiFetch(`/api/v1/channels/secondary/orders/${orderId}/invoice`, {
        method: 'POST',
        body: JSON.stringify({ idempotencyKey: makeIdem('SECINV') }),
      });
      setMsg({ text: 'Distributor invoice posted: Distributor stock deducted (FEFO) and Retailer Secondary Ledger updated.', type: 'success' });
      loadAll();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleRejectSecondaryOrder = async (orderId: string) => {
    try {
      await apiFetch(`/api/v1/channels/secondary/orders/${orderId}/reject`, { method: 'POST' });
      setMsg({ text: 'Secondary order rejected.', type: 'success' });
      loadAll();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleCreateSecondaryReceipt = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/channels/secondary/receipts', {
        method: 'POST',
        body: JSON.stringify({
          distributorId: secReceiptForm.distributorId,
          customerId: secReceiptForm.customerId,
          secondaryInvoiceId: secReceiptForm.secondaryInvoiceId || null,
          paymentMethod: secReceiptForm.paymentMethod,
          amount: Number(secReceiptForm.amount),
          receiptDate: secReceiptForm.receiptDate,
          referenceNo: secReceiptForm.referenceNo || undefined,
          idempotencyKey: makeIdem('SECRV'),
        }),
      });
      setOpenSecReceiptModal(false);
      setMsg({ text: 'Retailer secondary collection recorded in separate distributor-retailer ledger.', type: 'success' });
      loadAll();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleSubmitSecondaryReturn = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/channels/secondary/returns', {
        method: 'POST',
        body: JSON.stringify({
          distributorId: secReturnForm.distributorId,
          customerId: secReturnForm.customerId,
          salesmanId: secReturnForm.salesmanId || null,
          returnDate: secReturnForm.returnDate,
          disposition: secReturnForm.disposition,
          productId: secReturnForm.productId,
          batchNumber: secReturnForm.batchNumber,
          qtyBaseUnits: Number(secReturnForm.qtyBaseUnits),
          unitAmount: Number(secReturnForm.unitAmount),
          reason: secReturnForm.reason,
          idempotencyKey: makeIdem('SECRET'),
        }),
      });
      setOpenSecReturnModal(false);
      setMsg({ text: 'Retailer return logged for approval.', type: 'success' });
      loadAll();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleApproveSecondaryReturn = async (retId: string) => {
    try {
      await apiFetch(`/api/v1/channels/secondary/returns/${retId}/approve`, { method: 'POST' });
      setMsg({ text: 'Retailer return approved: Distributor stock adjusted and Retailer Secondary Ledger credited.', type: 'success' });
      loadAll();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleRejectSecondaryReturn = async (retId: string) => {
    try {
      await apiFetch(`/api/v1/channels/secondary/returns/${retId}/reject`, { method: 'POST' });
      setMsg({ text: 'Retailer return rejected.', type: 'success' });
      loadAll();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleCreateTertiaryReport = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/channels/tertiary/reports', {
        method: 'POST',
        body: JSON.stringify({
          customerId: terReportForm.customerId,
          saleDate: terReportForm.saleDate,
          reportingSource: terReportForm.reportingSource,
          posTerminalId: terReportForm.posTerminalId || null,
          posReceiptRef: terReportForm.posReceiptRef || null,
          notes: terReportForm.notes || undefined,
          idempotencyKey: makeIdem('TER'),
          items: [
            {
              productId: terReportForm.productId,
              unitId: terReportForm.unitId || undefined,
              qty: Number(terReportForm.qty),
              unitRetailPrice: Number(terReportForm.unitRetailPrice),
            },
          ],
        }),
      });
      setOpenTerReportModal(false);
      setMsg({ text: 'Consumer tertiary sales report recorded.', type: 'success' });
      loadAll();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handlePosBatchSync = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await apiFetch<{ inserted: number; deduplicated: number }>('/api/v1/channels/tertiary/pos-sync', {
        method: 'POST',
        body: JSON.stringify({
          posTerminalId: posSyncForm.posTerminalId,
          customerId: posSyncForm.customerId,
          transactions: [
            {
              posReceiptRef: posSyncForm.posReceiptRef,
              saleDate: posSyncForm.saleDate,
              idempotencyKey: `POS-${posSyncForm.posTerminalId}-${posSyncForm.posReceiptRef}`,
              items: [
                {
                  productId: posSyncForm.productId,
                  unitId: posSyncForm.unitId || undefined,
                  qty: Number(posSyncForm.qty),
                  unitRetailPrice: Number(posSyncForm.unitRetailPrice),
                },
              ],
            },
          ],
        }),
      });
      setOpenPosSyncModal(false);
      setMsg({
        text: `POS Sync complete: ${res.inserted} inserted, ${res.deduplicated} deduplicated.`,
        type: 'success',
      });
      loadAll();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const distMap = useMemo(() => new Map((meta.distributors || []).map((d: any) => [d.id, d.businessName])), [meta.distributors]);
  const custMap = useMemo(() => new Map((meta.customers || []).map((c: any) => [c.id, c.shopName])), [meta.customers]);
  const terMap = useMemo(() => new Map((meta.territories || []).map((t: any) => [t.id, t.name])), [meta.territories]);
  const brandMap = useMemo(() => new Map((meta.brands || []).map((b: any) => [b.id, b.name])), [meta.brands]);
  const prodMap = useMemo(() => new Map((meta.products || []).map((p: any) => [p.id, `${p.sku} — ${p.name}`])), [meta.products]);
  const smMap = useMemo(() => new Map((meta.salesmen || []).map((s: any) => [s.id, s.fullName])), [meta.salesmen]);

  const exportRows = useMemo(() => {
    if (tab === 'primary') return primaryData?.invoices || [];
    if (tab === 'secondary') return secondaryData?.invoices || [];
    if (tab === 'tertiary') return tertiaryData?.productMovement || [];
    return analytics?.breakdowns?.distributorWise || [];
  }, [tab, primaryData, secondaryData, tertiaryData, analytics]);

  const canNationalScope = Boolean(erpUser?.isSuperAdmin || accessibleCompanies.length > 1);
  const pChannel = analytics?.channels?.primary || {};
  const sChannel = analytics?.channels?.secondary || {};
  const tChannel = analytics?.channels?.tertiary || {};
  const monthlyTrend = analytics?.breakdowns?.monthlyTrend || [];
  const maxTrendVal = Math.max(
    1,
    ...monthlyTrend.map((m: any) => Math.max(m.primarySales || 0, m.secondarySales || 0, m.tertiarySales || 0))
  );

  return (
    <div>
      <PageHeader
        title="Primary, Secondary & Tertiary Sales Channels"
        subtitle="Separated channel governance: Company-to-Distributor primary sales, Distributor-to-Retailer secondary sales & stock, and consumer sell-through"
        exportData={exportRows}
        exportFilename={`sales_channels_${tab}`}
        onPrint
        primaryAction={can('sales_channels', 'create') ? { label: 'Set Monthly Target', onClick: () => setOpenTargetModal(true) } : undefined}
      />

      {msg && <FeedbackBanner message={msg.text} type={msg.type} onDismiss={() => setMsg(null)} />}

      {/* Channel Workspace Tabs */}
      <div className="flex flex-wrap items-center justify-between gap-3 mb-4 no-print">
        <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-md">
          <button
            type="button"
            onClick={() => setTab('analytics')}
            className={`px-3 py-1.5 text-xs font-medium rounded whitespace-nowrap transition-colors ${
              tab === 'analytics' ? 'bg-[#14532D] text-white' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Channel Analytics & Targets
          </button>
          <button
            type="button"
            onClick={() => setTab('primary')}
            className={`px-3 py-1.5 text-xs font-medium rounded whitespace-nowrap transition-colors ${
              tab === 'primary' ? 'bg-[#14532D] text-white' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Primary (Company → Distributor)
          </button>
          <button
            type="button"
            onClick={() => setTab('secondary')}
            className={`px-3 py-1.5 text-xs font-medium rounded whitespace-nowrap transition-colors ${
              tab === 'secondary' ? 'bg-[#14532D] text-white' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Secondary (Distributor → Retailer)
          </button>
          <button
            type="button"
            onClick={() => setTab('tertiary')}
            className={`px-3 py-1.5 text-xs font-medium rounded whitespace-nowrap transition-colors ${
              tab === 'tertiary' ? 'bg-[#14532D] text-white' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Tertiary & POS (Retailer → Consumer)
          </button>
        </div>

        {canNationalScope && tab === 'analytics' && (
          <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-md">
            <button
              type="button"
              onClick={() => setFilters((f) => ({ ...f, companyScope: 'ACTIVE' }))}
              className={`px-3 py-1.5 text-xs font-medium rounded whitespace-nowrap ${
                filters.companyScope === 'ACTIVE' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
              }`}
            >
              Active Company
            </button>
            <button
              type="button"
              onClick={() => setFilters((f) => ({ ...f, companyScope: 'ALL' }))}
              className={`px-3 py-1.5 text-xs font-medium rounded whitespace-nowrap ${
                filters.companyScope === 'ALL' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
              }`}
            >
              Consolidated National (All Companies)
            </button>
          </div>
        )}
      </div>

      {/* Filters Toolbar */}
      <div className="bg-white border border-slate-200 rounded-lg p-3 mb-5 grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-2 text-xs no-print">
        <div>
          <label className="block text-[11px] text-slate-500 mb-1">Month</label>
          <input
            type="month"
            value={filters.periodMonth}
            onChange={(e) => setFilters((f) => ({ ...f, periodMonth: e.target.value, from: '', to: '' }))}
            className="w-full px-2 py-1.5 border border-slate-300 rounded bg-white"
          />
        </div>
        <div>
          <label className="block text-[11px] text-slate-500 mb-1">From Date</label>
          <input
            type="date"
            value={filters.from}
            onChange={(e) => setFilters((f) => ({ ...f, from: e.target.value }))}
            className="w-full px-2 py-1.5 border border-slate-300 rounded bg-white"
          />
        </div>
        <div>
          <label className="block text-[11px] text-slate-500 mb-1">To Date</label>
          <input
            type="date"
            value={filters.to}
            onChange={(e) => setFilters((f) => ({ ...f, to: e.target.value }))}
            className="w-full px-2 py-1.5 border border-slate-300 rounded bg-white"
          />
        </div>
        <div>
          <label className="block text-[11px] text-slate-500 mb-1">Distributor</label>
          <select
            value={filters.distributorId}
            onChange={(e) => setFilters((f) => ({ ...f, distributorId: e.target.value }))}
            className="w-full px-2 py-1.5 border border-slate-300 rounded bg-white"
          >
            <option value="">All Distributors</option>
            {meta.distributors.map((d: any) => (
              <option key={d.id} value={d.id}>{d.businessName}</option>
            ))}
          </select>
        </div>
        <div>
          <label className="block text-[11px] text-slate-500 mb-1">Territory</label>
          <select
            value={filters.territoryId}
            onChange={(e) => setFilters((f) => ({ ...f, territoryId: e.target.value }))}
            className="w-full px-2 py-1.5 border border-slate-300 rounded bg-white"
          >
            <option value="">All Territories</option>
            {meta.territories.map((t: any) => (
              <option key={t.id} value={t.id}>{t.name}</option>
            ))}
          </select>
        </div>
        <div>
          <label className="block text-[11px] text-slate-500 mb-1">Brand</label>
          <select
            value={filters.brandId}
            onChange={(e) => setFilters((f) => ({ ...f, brandId: e.target.value }))}
            className="w-full px-2 py-1.5 border border-slate-300 rounded bg-white"
          >
            <option value="">All Brands</option>
            {meta.brands.map((b: any) => (
              <option key={b.id} value={b.id}>{b.name}</option>
            ))}
          </select>
        </div>
        <div>
          <label className="block text-[11px] text-slate-500 mb-1">Product / Salesman</label>
          <select
            value={filters.productId}
            onChange={(e) => setFilters((f) => ({ ...f, productId: e.target.value }))}
            className="w-full px-2 py-1.5 border border-slate-300 rounded bg-white"
          >
            <option value="">All Products</option>
            {meta.products.map((p: any) => (
              <option key={p.id} value={p.id}>{p.sku} · {p.name}</option>
            ))}
          </select>
        </div>
        <div className="flex items-end gap-1">
          <select
            aria-label="Filter by Salesman"
            value={filters.salesmanId}
            onChange={(e) => setFilters((f) => ({ ...f, salesmanId: e.target.value }))}
            className="w-full px-2 py-1.5 border border-slate-300 rounded bg-white"
          >
            <option value="">All Salesmen</option>
            {meta.salesmen.map((s: any) => (
              <option key={s.id} value={s.id}>{s.fullName}</option>
            ))}
          </select>
          <button
            type="button"
            onClick={() =>
              setFilters({
                periodMonth: currentMonth,
                from: '',
                to: '',
                companyScope: 'ACTIVE',
                distributorId: '',
                territoryId: '',
                brandId: '',
                productId: '',
                salesmanId: '',
              })
            }
            className="px-2.5 py-1.5 border border-slate-300 rounded text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
          >
            Reset
          </button>
        </div>
      </div>

      {loading && !analytics ? (
        <div className="bg-white border border-slate-200 rounded-lg p-8 text-center text-xs text-slate-500">
          Loading channel analytics and ledgers...
        </div>
      ) : null}

      {/* ===================================================================== */}
      {/* TAB 1: CONSOLIDATED ANALYTICS & TARGETS (STRICTLY SEPARATED CHANNELS) */}
      {/* ===================================================================== */}
      {tab === 'analytics' && analytics && (
        <div className="space-y-5">
          {/* Strictly Separated Channel Panels (Never Mixed) */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            <div className="bg-white border border-slate-200 rounded-lg p-4">
              <div className="flex items-center justify-between border-b border-slate-100 pb-2 mb-3">
                <div>
                  <div className="text-xs font-semibold text-slate-900">Primary Channel</div>
                  <div className="text-[11px] text-slate-500">Company → Distributor · Company Ledger</div>
                </div>
                <span className="text-xs font-mono-num font-medium text-[#059669]">
                  {Number(pChannel.growthPct || 0) >= 0 ? `+${pChannel.growthPct || 0}%` : `${pChannel.growthPct || 0}%`} MoM
                </span>
              </div>
              <div className="text-xl font-semibold text-slate-900 font-mono-num">{formatPKR(pChannel.netSales)}</div>
              <div className="mt-3 grid grid-cols-2 gap-2 text-xs border-t border-slate-100 pt-2.5">
                <div>
                  <div className="text-[11px] text-slate-500">Monthly Target</div>
                  <div className="font-mono-num font-medium">{formatPKR(pChannel.targetAmount)}</div>
                </div>
                <div>
                  <div className="text-[11px] text-slate-500">Achievement</div>
                  <div className="font-mono-num font-semibold text-[#14532D]">{pChannel.achievementPct || 0}%</div>
                </div>
                <div>
                  <div className="text-[11px] text-slate-500">Invoices / Qty</div>
                  <div className="font-mono-num">{pChannel.invoiceCount || 0} · {formatNumber(pChannel.qty)} units</div>
                </div>
                <div>
                  <div className="text-[11px] text-slate-500">Dist. Outstanding</div>
                  <div className="font-mono-num text-amber-700">{formatPKR(pChannel.outstanding)}</div>
                </div>
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-lg p-4">
              <div className="flex items-center justify-between border-b border-slate-100 pb-2 mb-3">
                <div>
                  <div className="text-xs font-semibold text-slate-900">Secondary Channel</div>
                  <div className="text-[11px] text-slate-500">Distributor → Retailer · Separate Ledger</div>
                </div>
                <span className="text-xs font-mono-num font-medium text-[#059669]">
                  {Number(sChannel.growthPct || 0) >= 0 ? `+${sChannel.growthPct || 0}%` : `${sChannel.growthPct || 0}%`} MoM
                </span>
              </div>
              <div className="text-xl font-semibold text-slate-900 font-mono-num">{formatPKR(sChannel.netSales)}</div>
              <div className="mt-3 grid grid-cols-2 gap-2 text-xs border-t border-slate-100 pt-2.5">
                <div>
                  <div className="text-[11px] text-slate-500">Monthly Target</div>
                  <div className="font-mono-num font-medium">{formatPKR(sChannel.targetAmount)}</div>
                </div>
                <div>
                  <div className="text-[11px] text-slate-500">Achievement</div>
                  <div className="font-mono-num font-semibold text-[#14532D]">{sChannel.achievementPct || 0}%</div>
                </div>
                <div>
                  <div className="text-[11px] text-slate-500">Gross / Returns</div>
                  <div className="font-mono-num">{formatPKR(sChannel.grossSales)} · -{formatPKR(sChannel.returnsTotal)}</div>
                </div>
                <div>
                  <div className="text-[11px] text-slate-500">Retailer Sec. AR</div>
                  <div className="font-mono-num text-amber-700">{formatPKR(sChannel.retailerOutstanding)}</div>
                </div>
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-lg p-4">
              <div className="flex items-center justify-between border-b border-slate-100 pb-2 mb-3">
                <div>
                  <div className="text-xs font-semibold text-slate-900">Tertiary Channel</div>
                  <div className="text-[11px] text-slate-500">Retailer → Consumer · POS & Manual Offtake</div>
                </div>
                <span className="text-xs font-mono-num font-medium text-[#059669]">
                  {Number(tChannel.growthPct || 0) >= 0 ? `+${tChannel.growthPct || 0}%` : `${tChannel.growthPct || 0}%`} MoM
                </span>
              </div>
              <div className="text-xl font-semibold text-slate-900 font-mono-num">{formatPKR(tChannel.consumerSalesValue)}</div>
              <div className="mt-3 grid grid-cols-2 gap-2 text-xs border-t border-slate-100 pt-2.5">
                <div>
                  <div className="text-[11px] text-slate-500">Monthly Target</div>
                  <div className="font-mono-num font-medium">{formatPKR(tChannel.targetAmount)}</div>
                </div>
                <div>
                  <div className="text-[11px] text-slate-500">Achievement</div>
                  <div className="font-mono-num font-semibold text-[#14532D]">{tChannel.achievementPct || 0}%</div>
                </div>
                <div>
                  <div className="text-[11px] text-slate-500">Consumer Qty</div>
                  <div className="font-mono-num">{formatNumber(tChannel.consumerQty)} units</div>
                </div>
                <div>
                  <div className="text-[11px] text-slate-500">POS / Manual Reports</div>
                  <div className="font-mono-num">{tChannel.posReportCount || 0} POS · {tChannel.manualReportCount || 0} Manual</div>
                </div>
              </div>
            </div>
          </div>

          {/* 6-Month Separated Channel Trend */}
          <div className="bg-white border border-slate-200 rounded-lg p-4">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
              <div>
                <h3 className="text-xs font-semibold text-slate-900">6-Month Channel Growth Trajectory</h3>
                <p className="text-[11px] text-slate-500">Primary, Secondary, and Tertiary figures displayed independently per period</p>
              </div>
              <div className="flex items-center gap-4 text-[11px] text-slate-600">
                <span className="inline-flex items-center gap-1.5"><span className="w-2.5 h-2.5 bg-[#14532D] inline-block rounded-xs" /> Primary</span>
                <span className="inline-flex items-center gap-1.5"><span className="w-2.5 h-2.5 bg-[#059669] inline-block rounded-xs" /> Secondary</span>
                <span className="inline-flex items-center gap-1.5"><span className="w-2.5 h-2.5 bg-amber-500 inline-block rounded-xs" /> Tertiary</span>
              </div>
            </div>
            <div className="space-y-2.5">
              {monthlyTrend.map((m: any) => (
                <div key={m.month} className="grid grid-cols-12 items-center gap-3 text-xs">
                  <div className="col-span-2 sm:col-span-1 font-mono-num text-slate-700 font-medium">{m.month}</div>
                  <div className="col-span-10 sm:col-span-7 space-y-1">
                    <div className="h-2 bg-slate-100 rounded overflow-hidden">
                      <div className="h-full bg-[#14532D]" style={{ width: `${Math.min(100, (m.primarySales / maxTrendVal) * 100)}%` }} />
                    </div>
                    <div className="h-2 bg-slate-100 rounded overflow-hidden">
                      <div className="h-full bg-[#059669]" style={{ width: `${Math.min(100, (m.secondarySales / maxTrendVal) * 100)}%` }} />
                    </div>
                    <div className="h-2 bg-slate-100 rounded overflow-hidden">
                      <div className="h-full bg-amber-500" style={{ width: `${Math.min(100, (m.tertiarySales / maxTrendVal) * 100)}%` }} />
                    </div>
                  </div>
                  <div className="col-span-12 sm:col-span-4 grid grid-cols-3 gap-2 text-right font-mono-num text-[11px]">
                    <span className="text-[#14532D]">{formatPKR(m.primarySales)}</span>
                    <span className="text-[#059669]">{formatPKR(m.secondarySales)}</span>
                    <span className="text-amber-700">{formatPKR(m.tertiarySales)}</span>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Analytics Dimension Switcher */}
          <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-md w-fit">
            {[
              { id: 'overview', label: 'Company-Wise' },
              { id: 'distributors', label: 'Distributor-Wise' },
              { id: 'territories', label: 'Territory-Wise' },
              { id: 'brands', label: 'Brand-Wise' },
              { id: 'products', label: 'Product Movement' },
              { id: 'salesmen', label: 'Salesman Secondary' },
              { id: 'targets', label: `Monthly Targets (${targets.length})` },
            ].map((b) => (
              <button
                key={b.id}
                type="button"
                onClick={() => setBreakdownTab(b.id as AnalyticsBreakdownTab)}
                className={`px-3 py-1.5 text-xs font-medium rounded whitespace-nowrap ${
                  breakdownTab === b.id ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {b.label}
              </button>
            ))}
          </div>

          {breakdownTab === 'overview' && (
            <DataTable
              rows={analytics.breakdowns?.companyWise || []}
              emptyMessage="No company sales activity for the selected period."
              columns={[
                { key: 'comp', header: 'Company', render: (r: any) => <span className="font-medium text-slate-900">{r.companyName}</span> },
                { key: 'prim', header: 'Primary Sales (Co → Dist)', align: 'right', render: (r: any) => formatPKR(r.primarySales) },
                { key: 'sec', header: 'Secondary Sales (Dist → Ret)', align: 'right', render: (r: any) => formatPKR(r.secondarySales) },
                { key: 'ter', header: 'Tertiary Sales (Consumer)', align: 'right', render: (r: any) => formatPKR(r.tertiarySales) },
              ]}
            />
          )}

          {breakdownTab === 'distributors' && (
            <DataTable
              rows={analytics.breakdowns?.distributorWise || []}
              searchPlaceholder="Search distributor or territory..."
              searchFilter={(r, q) => r.businessName.toLowerCase().includes(q) || (r.territoryName || '').toLowerCase().includes(q)}
              columns={[
                { key: 'comp', header: 'Company', render: (r: any) => r.companyName },
                { key: 'dist', header: 'Distributor', render: (r: any) => <div><div className="font-medium text-slate-900">{r.businessName}</div><div className="text-[11px] text-slate-500">{r.code} · {r.territoryName || 'No Territory'}</div></div> },
                { key: 'ps', header: 'Primary Sales', align: 'right', render: (r: any) => formatPKR(r.primarySales) },
                { key: 'pa', header: 'Prim. Ach %', align: 'right', render: (r: any) => `${r.primaryAchievementPct}%` },
                { key: 'ss', header: 'Secondary Sales', align: 'right', render: (r: any) => formatPKR(r.secondarySales) },
                { key: 'sa', header: 'Sec. Ach %', align: 'right', render: (r: any) => `${r.secondaryAchievementPct}%` },
                { key: 'stk', header: 'Own Stock (Units)', align: 'right', render: (r: any) => formatNumber(r.distributorStockQty) },
                { key: 'out', header: 'Primary Bal.', align: 'right', render: (r: any) => formatPKR(r.primaryOutstanding) },
              ]}
            />
          )}

          {breakdownTab === 'territories' && (
            <DataTable
              rows={analytics.breakdowns?.territoryWise || []}
              columns={[
                { key: 'code', header: 'Code', render: (r: any) => <span className="font-mono-num">{r.code}</span> },
                { key: 'name', header: 'Territory', render: (r: any) => <span className="font-medium">{r.name}</span> },
                { key: 'prim', header: 'Primary Sales', align: 'right', render: (r: any) => formatPKR(r.primarySales) },
                { key: 'sec', header: 'Secondary Sales', align: 'right', render: (r: any) => formatPKR(r.secondarySales) },
                { key: 'ter', header: 'Tertiary Sales', align: 'right', render: (r: any) => formatPKR(r.tertiarySales) },
              ]}
            />
          )}

          {breakdownTab === 'brands' && (
            <DataTable
              rows={analytics.breakdowns?.brandWise || []}
              columns={[
                { key: 'name', header: 'Brand', render: (r: any) => <span className="font-medium">{r.name}</span> },
                { key: 'pq', header: 'Primary Qty', align: 'right', render: (r: any) => formatNumber(r.primaryQty) },
                { key: 'ps', header: 'Primary Sales', align: 'right', render: (r: any) => formatPKR(r.primarySales) },
                { key: 'sq', header: 'Secondary Qty', align: 'right', render: (r: any) => formatNumber(r.secondaryQty) },
                { key: 'ss', header: 'Secondary Sales', align: 'right', render: (r: any) => formatPKR(r.secondarySales) },
                { key: 'tq', header: 'Tertiary Qty', align: 'right', render: (r: any) => formatNumber(r.tertiaryQty) },
                { key: 'ts', header: 'Tertiary Sales', align: 'right', render: (r: any) => formatPKR(r.tertiarySales) },
              ]}
            />
          )}

          {breakdownTab === 'products' && (
            <DataTable
              rows={analytics.breakdowns?.productWise || []}
              searchPlaceholder="Search SKU or product..."
              searchFilter={(r, q) => r.sku.toLowerCase().includes(q) || r.name.toLowerCase().includes(q)}
              columns={[
                { key: 'sku', header: 'SKU', render: (r: any) => <span className="font-mono-num">{r.sku}</span> },
                { key: 'name', header: 'Product', render: (r: any) => <div><div className="font-medium">{r.name}</div><div className="text-[11px] text-slate-500">{r.brandName}</div></div> },
                { key: 'pq', header: 'Primary Qty', align: 'right', render: (r: any) => formatNumber(r.primaryQty) },
                { key: 'sq', header: 'Secondary Qty', align: 'right', render: (r: any) => formatNumber(r.secondaryQty) },
                { key: 'tq', header: 'Tertiary Qty', align: 'right', render: (r: any) => formatNumber(r.tertiaryQty) },
                { key: 'st', header: 'Sell-Through %', align: 'right', render: (r: any) => <span className="font-semibold text-[#059669]">{r.sellThroughRatePct}%</span> },
              ]}
            />
          )}

          {breakdownTab === 'salesmen' && (
            <DataTable
              rows={analytics.breakdowns?.salesmanWiseSecondary || []}
              emptyMessage="No salesman-attributed secondary invoices in selected period."
              columns={[
                { key: 'code', header: 'Code', render: (r: any) => <span className="font-mono-num">{r.salesmanCode}</span> },
                { key: 'name', header: 'Salesman', render: (r: any) => <span className="font-medium">{r.name}</span> },
                { key: 'dist', header: 'Distributor', render: (r: any) => r.distributorName },
                { key: 'inv', header: 'Invoices', align: 'right', render: (r: any) => r.invoiceCount },
                { key: 'qty', header: 'Units', align: 'right', render: (r: any) => formatNumber(r.qty) },
                { key: 'sec', header: 'Secondary Sales', align: 'right', render: (r: any) => formatPKR(r.secondarySales) },
                { key: 'tgt', header: 'Target', align: 'right', render: (r: any) => formatPKR(r.targetAmount) },
                { key: 'ach', header: 'Ach %', align: 'right', render: (r: any) => `${r.achievementPct}%` },
              ]}
            />
          )}

          {breakdownTab === 'targets' && (
            <DataTable
              rows={targets}
              emptyMessage="No channel targets defined for this month."
              columns={[
                { key: 'ch', header: 'Channel', render: (r: any) => <span className="font-semibold">{r.channel}</span> },
                { key: 'pm', header: 'Month', render: (r: any) => <span className="font-mono-num">{r.periodMonth}</span> },
                {
                  key: 'scope',
                  header: 'Scope',
                  render: (r: any) => {
                    const parts: string[] = [];
                    if (r.distributorId) parts.push(`Dist: ${distMap.get(r.distributorId) || '—'}`);
                    if (r.salesmanId) parts.push(`SM: ${smMap.get(r.salesmanId) || '—'}`);
                    if (r.territoryId) parts.push(`Terr: ${terMap.get(r.territoryId) || '—'}`);
                    if (r.brandId) parts.push(`Brand: ${brandMap.get(r.brandId) || '—'}`);
                    if (r.productId) parts.push(`SKU: ${prodMap.get(r.productId) || '—'}`);
                    return parts.length > 0 ? parts.join(' · ') : 'Company-Wide';
                  },
                },
                { key: 'qty', header: 'Target Qty', align: 'right', render: (r: any) => formatNumber(r.targetQty) },
                { key: 'amt', header: 'Target Amount', align: 'right', render: (r: any) => formatPKR(r.targetAmount) },
              ]}
            />
          )}
        </div>
      )}

      {/* ===================================================================== */}
      {/* TAB 2: PRIMARY SALES (COMPANY -> DISTRIBUTOR & STOCK RECEIVING)       */}
      {/* ===================================================================== */}
      {tab === 'primary' && primaryData && (
        <div className="space-y-5">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
            <StatTile label="Primary Sales (Co → Dist)" value={formatPKR(primaryData.kpis?.totalPrimarySales)} meta={`${primaryData.kpis?.invoiceCount || 0} posted invoices`} />
            <StatTile label="Primary Achievement" value={`${primaryData.kpis?.primaryAchievementPct || 0}%`} meta={`Target: ${formatPKR(primaryData.kpis?.primaryTargetAmount)}`} tone="emerald" />
            <StatTile label="Pending Dist. Receipts" value={String(primaryData.kpis?.pendingReceiptCount || 0)} meta="Awaiting GRN into dist. stock" tone={primaryData.kpis?.pendingReceiptCount > 0 ? 'amber' : 'neutral'} />
            <StatTile label="Distributor-Owned Stock" value={formatPKR(primaryData.kpis?.totalDistOwnedStockValue)} meta={`${formatNumber(primaryData.kpis?.totalDistOwnedStockQty)} base units`} />
            <StatTile label="Distributor Outstanding" value={formatPKR(primaryData.kpis?.totalDistributorOutstanding)} tone="amber" />
          </div>

          <div>
            <h3 className="text-xs font-semibold text-slate-800 mb-2">
              Pending Distributor Stock Receiving ({primaryData.pendingReceipts?.length || 0})
            </h3>
            <DataTable
              rows={primaryData.pendingReceipts || []}
              emptyMessage="All posted primary invoices have been received into distributor-owned stock."
              columns={[
                { key: 'inv', header: 'Invoice #', render: (r: any) => <span className="font-mono-num font-medium">{r.invoiceNumber}</span> },
                { key: 'dist', header: 'Distributor', render: (r: any) => r.distributorName },
                { key: 'dt', header: 'Invoice Date', render: (r: any) => formatPKTDate(r.invoiceDate) },
                { key: 'net', header: 'Net Total', align: 'right', render: (r: any) => formatPKR(r.netTotal) },
                {
                  key: 'act',
                  header: 'Action',
                  render: (r: any) =>
                    can('sales_channels', 'create') ? (
                      <button
                        type="button"
                        onClick={() => {
                          setReceiveTarget(r);
                          setReceiveForm({ receivedDate: today, notes: '' });
                        }}
                        className="text-[#14532D] font-semibold hover:underline"
                      >
                        Receive Into Distributor Stock
                      </button>
                    ) : (
                      <span className="text-slate-400">—</span>
                    ),
                },
              ]}
            />
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div>
              <h3 className="text-xs font-semibold text-slate-800 mb-2">Distributor-Owned Inventory (Separate Stock Ledger)</h3>
              <DataTable
                rows={primaryData.distributorInventory || []}
                emptyMessage="No distributor-owned stock recorded yet. Receive a primary invoice to populate distributor inventory."
                searchPlaceholder="Search SKU, batch or distributor..."
                searchFilter={(r, q) =>
                  r.sku.toLowerCase().includes(q) ||
                  r.productName.toLowerCase().includes(q) ||
                  r.batchNumber.toLowerCase().includes(q) ||
                  r.distributorName.toLowerCase().includes(q)
                }
                columns={[
                  { key: 'dist', header: 'Distributor', render: (r: any) => r.distributorName },
                  { key: 'prod', header: 'Product & Batch', render: (r: any) => <div><div className="font-medium">{r.sku} · {r.productName}</div><div className="text-[11px] text-slate-500">Batch: {r.batchNumber}{r.expiryDate ? ` · Exp: ${r.expiryDate}` : ''}</div></div> },
                  { key: 'avail', header: 'Avail. Qty', align: 'right', render: (r: any) => formatNumber(r.availableQty) },
                  { key: 'dmg', header: 'Damaged', align: 'right', render: (r: any) => formatNumber(r.damagedQty) },
                  { key: 'val', header: 'Value', align: 'right', render: (r: any) => formatPKR(r.stockValue) },
                ]}
              />
            </div>
            <div>
              <h3 className="text-xs font-semibold text-slate-800 mb-2">Distributor Goods Receipts (GRN)</h3>
              <DataTable
                rows={primaryData.goodsReceipts || []}
                emptyMessage="No distributor stock receipts recorded yet."
                columns={[
                  { key: 'grn', header: 'D-GRN #', render: (r: any) => <span className="font-mono-num font-medium">{r.grnNumber}</span> },
                  { key: 'dist', header: 'Distributor', render: (r: any) => r.distributorName },
                  { key: 'dt', header: 'Received Date', render: (r: any) => formatPKTDate(r.receivedDate) },
                  { key: 'notes', header: 'Notes', render: (r: any) => r.notes || '—' },
                ]}
              />
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div>
              <h3 className="text-xs font-semibold text-slate-800 mb-2">Primary Sales Invoices (Company → Distributor)</h3>
              <DataTable
                rows={primaryData.invoices || []}
                columns={[
                  { key: 'inv', header: 'Invoice #', render: (r: any) => <span className="font-mono-num">{r.invoiceNumber}</span> },
                  { key: 'dist', header: 'Distributor', render: (r: any) => r.distributorName },
                  { key: 'dt', header: 'Date', render: (r: any) => formatPKTDate(r.invoiceDate) },
                  { key: 'net', header: 'Net Total', align: 'right', render: (r: any) => formatPKR(r.netTotal) },
                  { key: 'rc', header: 'Stock Receipt', render: (r: any) => <StatusText status={r.isReceivedByDistributor ? 'RECEIVED' : 'PENDING'} /> },
                ]}
              />
            </div>
            <div>
              <h3 className="text-xs font-semibold text-slate-800 mb-2">Distributor Outstanding & Credit Utilization</h3>
              <DataTable
                rows={primaryData.distributorOutstanding || []}
                columns={[
                  { key: 'dist', header: 'Distributor', render: (r: any) => <div><div className="font-medium">{r.businessName}</div><div className="text-[11px] text-slate-500">{r.code} · {r.territoryName || r.city}</div></div> },
                  { key: 'lim', header: 'Credit Limit', align: 'right', render: (r: any) => formatPKR(r.creditLimit) },
                  { key: 'bal', header: 'Outstanding', align: 'right', render: (r: any) => formatPKR(r.currentBalance) },
                  { key: 'ut', header: 'Util %', align: 'right', render: (r: any) => `${r.utilizationPct}%` },
                ]}
              />
            </div>
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* TAB 3: SECONDARY SALES (DISTRIBUTOR -> RETAILER)                      */}
      {/* ===================================================================== */}
      {tab === 'secondary' && secondaryData && (
        <div className="space-y-5">
          {can('sales_channels', 'create') && (
            <div className="flex flex-wrap items-center justify-end gap-2 no-print">
              <button
                type="button"
                onClick={() => setOpenSecOrderModal(true)}
                className="px-3.5 py-2 text-xs font-semibold text-white bg-[#14532D] rounded-md hover:bg-[#0F3F22]"
              >
                Book Retailer Order
              </button>
              <button
                type="button"
                onClick={() => setOpenSecReceiptModal(true)}
                className="px-3.5 py-2 text-xs font-semibold text-white bg-[#059669] rounded-md hover:bg-[#047857]"
              >
                Record Secondary Receipt
              </button>
              <button
                type="button"
                onClick={() => setOpenSecReturnModal(true)}
                className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50"
              >
                Log Retailer Return
              </button>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <StatTile label="Net Secondary Sales" value={formatPKR(secondaryData.kpis?.netSecondarySales)} meta={`${secondaryData.kpis?.invoiceCount || 0} distributor invoices`} />
            <StatTile label="Gross Secondary Sales" value={formatPKR(secondaryData.kpis?.grossSecondarySales)} meta={`${secondaryData.kpis?.orderCount || 0} retailer orders`} />
            <StatTile label="Approved Retailer Returns" value={formatPKR(secondaryData.kpis?.approvedReturnsTotal)} meta={`${secondaryData.kpis?.returnCount || 0} return claims`} tone="amber" />
            <StatTile label="Retailer Secondary AR" value={formatPKR(secondaryData.kpis?.totalRetailerSecondaryOutstanding)} meta="Separate from Company GL AR" tone="emerald" />
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div>
              <h3 className="text-xs font-semibold text-slate-800 mb-2">Retailer Orders (Secondary Booking)</h3>
              <DataTable
                rows={secondaryData.orders || []}
                emptyMessage="No secondary retailer orders booked yet."
                columns={[
                  { key: 'num', header: 'Order #', render: (r: any) => <span className="font-mono-num font-medium">{r.orderNumber}</span> },
                  { key: 'party', header: 'Distributor → Retailer', render: (r: any) => <div><div className="font-medium">{r.shopName}</div><div className="text-[11px] text-slate-500">via {r.distributorName} · {r.salesmanName}</div></div> },
                  { key: 'net', header: 'Net Total', align: 'right', render: (r: any) => formatPKR(r.netTotal) },
                  { key: 'st', header: 'Status', render: (r: any) => <StatusText status={r.status} /> },
                  {
                    key: 'act',
                    header: 'Action',
                    render: (r: any) =>
                      r.status === 'PENDING_APPROVAL' ? (
                        <div className="flex gap-2">
                          {can('sales_channels', 'approve') && (
                            <button type="button" onClick={() => handleInvoiceSecondaryOrder(r.id)} className="text-[#14532D] font-semibold hover:underline">
                              Post Invoice
                            </button>
                          )}
                          {can('sales_channels', 'reject') && (
                            <button type="button" onClick={() => handleRejectSecondaryOrder(r.id)} className="text-red-700 font-semibold hover:underline">
                              Reject
                            </button>
                          )}
                        </div>
                      ) : (
                        <span className="text-slate-400">—</span>
                      ),
                  },
                ]}
              />
            </div>

            <div>
              <h3 className="text-xs font-semibold text-slate-800 mb-2">Retailer Returns & Disposition</h3>
              <DataTable
                rows={secondaryData.returns || []}
                emptyMessage="No retailer returns recorded."
                columns={[
                  { key: 'num', header: 'Return #', render: (r: any) => <span className="font-mono-num font-medium">{r.returnNumber}</span> },
                  { key: 'party', header: 'Retailer / Dist.', render: (r: any) => <div><div className="font-medium">{r.shopName}</div><div className="text-[11px] text-slate-500">{r.distributorName} · {r.disposition.replace(/_/g, ' ')}</div></div> },
                  { key: 'amt', header: 'Amount', align: 'right', render: (r: any) => formatPKR(r.totalAmount) },
                  { key: 'st', header: 'Status', render: (r: any) => <StatusText status={r.status} /> },
                  {
                    key: 'act',
                    header: 'Action',
                    render: (r: any) =>
                      r.status === 'PENDING' ? (
                        <div className="flex gap-2">
                          {can('sales_channels', 'approve') && (
                            <button type="button" onClick={() => handleApproveSecondaryReturn(r.id)} className="text-[#14532D] font-semibold hover:underline">
                              Approve
                            </button>
                          )}
                          {can('sales_channels', 'reject') && (
                            <button type="button" onClick={() => handleRejectSecondaryReturn(r.id)} className="text-red-700 font-semibold hover:underline">
                              Reject
                            </button>
                          )}
                        </div>
                      ) : (
                        <span className="text-slate-400">—</span>
                      ),
                  },
                ]}
              />
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div>
              <h3 className="text-xs font-semibold text-slate-800 mb-2">Distributor Secondary Invoices</h3>
              <DataTable
                rows={secondaryData.invoices || []}
                emptyMessage="No secondary invoices posted yet."
                columns={[
                  { key: 'inv', header: 'Invoice #', render: (r: any) => <span className="font-mono-num font-medium">{r.invoiceNumber}</span> },
                  { key: 'party', header: 'Distributor → Retailer', render: (r: any) => <div><div className="font-medium">{r.shopName}</div><div className="text-[11px] text-slate-500">{r.distributorName} · {r.salesmanName}</div></div> },
                  { key: 'dt', header: 'Date', render: (r: any) => formatPKTDate(r.invoiceDate) },
                  { key: 'net', header: 'Net Total', align: 'right', render: (r: any) => formatPKR(r.netTotal) },
                  { key: 'pst', header: 'Payment', render: (r: any) => <StatusText status={r.paymentStatus} /> },
                ]}
              />
            </div>
            <div>
              <h3 className="text-xs font-semibold text-slate-800 mb-2">Retailer Secondary Outstanding (Separate from Company Direct AR)</h3>
              <DataTable
                rows={secondaryData.retailerOutstanding || []}
                searchPlaceholder="Search retailer or distributor..."
                searchFilter={(r, q) => r.shopName.toLowerCase().includes(q) || r.distributorName.toLowerCase().includes(q)}
                columns={[
                  { key: 'shop', header: 'Retailer', render: (r: any) => <div><div className="font-medium">{r.shopName}</div><div className="text-[11px] text-slate-500">{r.code} · {r.distributorName}</div></div> },
                  { key: 'sec', header: 'Dist. Secondary Bal', align: 'right', render: (r: any) => <span className="font-semibold text-[#14532D]">{formatPKR(r.secondaryBalance)}</span> },
                  { key: 'comp', header: 'Company Direct AR', align: 'right', render: (r: any) => <span className="text-slate-500">{formatPKR(r.companyDirectBalance)}</span> },
                ]}
              />
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div>
              <h3 className="text-xs font-semibold text-slate-800 mb-2">Salesman-Wise Secondary Sales</h3>
              <DataTable
                rows={secondaryData.salesmanBreakdown || []}
                emptyMessage="No salesman secondary breakdown yet."
                columns={[
                  { key: 'sm', header: 'Salesman', render: (r: any) => <div><div className="font-medium">{r.salesmanName}</div><div className="text-[11px] text-slate-500">{r.salesmanCode}</div></div> },
                  { key: 'inv', header: 'Invoices', align: 'right', render: (r: any) => r.invoiceCount },
                  { key: 'gross', header: 'Gross', align: 'right', render: (r: any) => formatPKR(r.grossSales) },
                  { key: 'ret', header: 'Returns', align: 'right', render: (r: any) => formatPKR(r.returnsAmount) },
                  { key: 'net', header: 'Net Sales', align: 'right', render: (r: any) => <span className="font-semibold text-[#059669]">{formatPKR(r.netSales)}</span> },
                ]}
              />
            </div>
            <div>
              <h3 className="text-xs font-semibold text-slate-800 mb-2">Product-Wise Secondary Sales</h3>
              <DataTable
                rows={secondaryData.productBreakdown || []}
                emptyMessage="No product secondary sales yet."
                columns={[
                  { key: 'prod', header: 'Product', render: (r: any) => <div><div className="font-medium">{r.sku} · {r.productName}</div><div className="text-[11px] text-slate-500">{r.brandName}</div></div> },
                  { key: 'pq', header: 'Paid Qty', align: 'right', render: (r: any) => formatNumber(r.paidQty) },
                  { key: 'fq', header: 'Free Qty', align: 'right', render: (r: any) => formatNumber(r.freeQty) },
                  { key: 'net', header: 'Net Sales', align: 'right', render: (r: any) => formatPKR(r.netSales) },
                ]}
              />
            </div>
          </div>

          <div>
            <h3 className="text-xs font-semibold text-slate-800 mb-2">Retailer Secondary Ledger Audit Trail</h3>
            <DataTable
              rows={secondaryData.ledgerEntries || []}
              emptyMessage="No secondary ledger postings recorded yet."
              columns={[
                { key: 'dt', header: 'Date', render: (r: any) => formatPKTDate(r.entryDate) },
                { key: 'ref', header: 'Ref #', render: (r: any) => <span className="font-mono-num">{r.referenceNumber}</span> },
                { key: 'type', header: 'Type', render: (r: any) => r.entryType.replace(/_/g, ' ') },
                { key: 'party', header: 'Retailer (Distributor)', render: (r: any) => `${r.shopName} (${r.distributorName})` },
                { key: 'dr', header: 'Debit', align: 'right', render: (r: any) => formatPKR(r.debit) },
                { key: 'cr', header: 'Credit', align: 'right', render: (r: any) => formatPKR(r.credit) },
                { key: 'bal', header: 'Balance After', align: 'right', render: (r: any) => <span className="font-semibold">{formatPKR(r.balanceAfter)}</span> },
              ]}
            />
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* TAB 4: TERTIARY SALES (RETAILER -> CONSUMER & POS INTEGRATION)        */}
      {/* ===================================================================== */}
      {tab === 'tertiary' && tertiaryData && (
        <div className="space-y-5">
          {can('sales_channels', 'create') && (
            <div className="flex flex-wrap items-center justify-end gap-2 no-print">
              <button
                type="button"
                onClick={() => setOpenTerReportModal(true)}
                className="px-3.5 py-2 text-xs font-semibold text-white bg-[#14532D] rounded-md hover:bg-[#0F3F22]"
              >
                Record Consumer Sales Report
              </button>
              <button
                type="button"
                onClick={() => setOpenPosSyncModal(true)}
                className="px-3.5 py-2 text-xs font-semibold text-white bg-[#059669] rounded-md hover:bg-[#047857]"
              >
                POS Integration Sync
              </button>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <StatTile label="Consumer Sales Value" value={formatPKR(tertiaryData.kpis?.totalConsumerValue)} meta={`${tertiaryData.kpis?.reportCount || 0} reports`} />
            <StatTile label="Consumer Qty Offtake" value={`${formatNumber(tertiaryData.kpis?.totalConsumerQty)} Units`} tone="emerald" />
            <StatTile label="POS API Reports" value={String(tertiaryData.kpis?.posIntegratedReports || 0)} meta="Automated terminal sync" />
            <StatTile label="Manual Store Reports" value={String(tertiaryData.kpis?.manualReports || 0)} meta="Field / retailer reported" />
          </div>

          <div>
            <h3 className="text-xs font-semibold text-slate-800 mb-2">
              Product Movement & Sell-Through Pipeline (Primary Received → Secondary Sold → Consumer Tertiary)
            </h3>
            <DataTable
              rows={tertiaryData.productMovement || []}
              emptyMessage="No product movement data recorded yet."
              searchPlaceholder="Search SKU or product..."
              searchFilter={(r, q) => r.sku.toLowerCase().includes(q) || r.productName.toLowerCase().includes(q)}
              columns={[
                { key: 'prod', header: 'Product', render: (r: any) => <div><div className="font-medium">{r.sku} · {r.productName}</div><div className="text-[11px] text-slate-500">{r.brandName}</div></div> },
                { key: 'pr', header: 'Primary Received', align: 'right', render: (r: any) => formatNumber(r.primaryReceivedQty) },
                { key: 'ss', header: 'Secondary Sold', align: 'right', render: (r: any) => formatNumber(r.secondarySoldQty) },
                { key: 'tq', header: 'Consumer Offtake', align: 'right', render: (r: any) => formatNumber(r.tertiaryConsumerQty) },
                { key: 'st', header: 'Sell-Through %', align: 'right', render: (r: any) => <span className="font-semibold text-[#059669]">{r.sellThroughPct}%</span> },
                { key: 'tv', header: 'Consumer Value', align: 'right', render: (r: any) => formatPKR(r.tertiaryConsumerValue) },
              ]}
            />
          </div>

          <div>
            <h3 className="text-xs font-semibold text-slate-800 mb-2">Consumer Tertiary & POS Reports</h3>
            <DataTable
              rows={tertiaryData.reports || []}
              emptyMessage="No consumer tertiary reports logged yet."
              columns={[
                { key: 'num', header: 'Report #', render: (r: any) => <span className="font-mono-num font-medium">{r.reportNumber}</span> },
                { key: 'dt', header: 'Sale Date', render: (r: any) => formatPKTDate(r.saleDate) },
                { key: 'shop', header: 'Retailer (Distributor)', render: (r: any) => <div><div className="font-medium">{r.shopName}</div><div className="text-[11px] text-slate-500">{r.distributorName || 'Direct'} · {r.territoryName || '—'}</div></div> },
                { key: 'src', header: 'Source / POS Ref', render: (r: any) => <div><StatusText status={r.reportingSource} />{r.posTerminalId ? <div className="text-[11px] text-slate-500 font-mono-num">{r.posTerminalId} · {r.posReceiptRef}</div> : null}</div> },
                { key: 'qty', header: 'Qty (Base)', align: 'right', render: (r: any) => formatNumber(r.totalQtyBase) },
                { key: 'amt', header: 'Consumer Value', align: 'right', render: (r: any) => formatPKR(r.totalAmount) },
              ]}
            />
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* MODALS                                                                */}
      {/* ===================================================================== */}

      <Modal open={openTargetModal} title="Set Monthly Sales Channel Target" onClose={() => setOpenTargetModal(false)}>
        <form onSubmit={handleSaveTarget} className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <select value={targetForm.channel} onChange={(e) => setTargetForm({ ...targetForm, channel: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="PRIMARY">Primary Channel (Company → Distributor)</option>
            <option value="SECONDARY">Secondary Channel (Distributor → Retailer)</option>
            <option value="TERTIARY">Tertiary Channel (Retailer → Consumer)</option>
          </select>
          <input required type="month" value={targetForm.periodMonth} onChange={(e) => setTargetForm({ ...targetForm, periodMonth: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <select value={targetForm.branchId} onChange={(e) => setTargetForm({ ...targetForm, branchId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">All Branches</option>
            {companyBranches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
          <select value={targetForm.distributorId} onChange={(e) => setTargetForm({ ...targetForm, distributorId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">All Distributors (Optional)</option>
            {meta.distributors.map((d: any) => <option key={d.id} value={d.id}>{d.businessName}</option>)}
          </select>
          <select value={targetForm.salesmanId} onChange={(e) => setTargetForm({ ...targetForm, salesmanId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Salesman (Optional)</option>
            {meta.salesmen.map((s: any) => <option key={s.id} value={s.id}>{s.fullName}</option>)}
          </select>
          <select value={targetForm.territoryId} onChange={(e) => setTargetForm({ ...targetForm, territoryId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Territory (Optional)</option>
            {meta.territories.map((t: any) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
          <select value={targetForm.brandId} onChange={(e) => setTargetForm({ ...targetForm, brandId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Brand (Optional)</option>
            {meta.brands.map((b: any) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
          <select value={targetForm.productId} onChange={(e) => setTargetForm({ ...targetForm, productId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Product (Optional)</option>
            {meta.products.map((p: any) => <option key={p.id} value={p.id}>{p.sku} — {p.name}</option>)}
          </select>
          <input type="number" step="1" placeholder="Target Qty (Base Units)" value={targetForm.targetQty} onChange={(e) => setTargetForm({ ...targetForm, targetQty: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required type="number" step="0.01" placeholder="Target Amount (Rs.)" value={targetForm.targetAmount} onChange={(e) => setTargetForm({ ...targetForm, targetAmount: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input placeholder="Notes" value={targetForm.notes} onChange={(e) => setTargetForm({ ...targetForm, notes: e.target.value })} className="sm:col-span-2 px-3 py-2 border border-slate-300 rounded-md" />
          <div className="sm:col-span-2 flex justify-end gap-2 mt-2">
            <button type="button" onClick={() => setOpenTargetModal(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Save Target</button>
          </div>
        </form>
      </Modal>

      <Modal open={!!receiveTarget} title={`Receive Primary Invoice Into Distributor Stock (${receiveTarget?.invoiceNumber || ''})`} onClose={() => setReceiveTarget(null)}>
        <form onSubmit={handleReceivePrimaryStock} className="space-y-3 text-xs">
          <div className="p-3 bg-slate-50 border border-slate-200 rounded text-slate-700">
            Distributor: <strong>{receiveTarget?.distributorName}</strong> · Invoice Total: <strong>{formatPKR(receiveTarget?.netTotal)}</strong>
          </div>
          <input required type="date" value={receiveForm.receivedDate} onChange={(e) => setReceiveForm({ ...receiveForm, receivedDate: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md" />
          <input placeholder="Receiving / Inspection Notes" value={receiveForm.notes} onChange={(e) => setReceiveForm({ ...receiveForm, notes: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md" />
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setReceiveTarget(null)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Confirm Distributor Stock Receipt</button>
          </div>
        </form>
      </Modal>

      <Modal open={openSecOrderModal} title="Book Secondary Order (Distributor → Retailer)" onClose={() => setOpenSecOrderModal(false)}>
        <form onSubmit={handleBookSecondaryOrder} className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <select required value={secOrderForm.distributorId} onChange={(e) => setSecOrderForm({ ...secOrderForm, distributorId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Select Distributor (Stock Owner)</option>
            {meta.distributors.map((d: any) => <option key={d.id} value={d.id}>{d.businessName}</option>)}
          </select>
          <select required value={secOrderForm.customerId} onChange={(e) => setSecOrderForm({ ...secOrderForm, customerId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Select Retailer</option>
            {meta.customers.map((c: any) => <option key={c.id} value={c.id}>{c.shopName} ({c.city})</option>)}
          </select>
          <select value={secOrderForm.salesmanId} onChange={(e) => setSecOrderForm({ ...secOrderForm, salesmanId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Distributor Direct (No Salesman)</option>
            {meta.salesmen.map((s: any) => <option key={s.id} value={s.id}>{s.fullName}</option>)}
          </select>
          <select value={secOrderForm.saleType} onChange={(e) => setSecOrderForm({ ...secOrderForm, saleType: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="CREDIT">Credit (Retailer Secondary Ledger)</option>
            <option value="CASH">Cash</option>
          </select>
          <input required type="date" value={secOrderForm.orderDate} onChange={(e) => setSecOrderForm({ ...secOrderForm, orderDate: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <select required value={secOrderForm.productId} onChange={(e) => {
            const p = meta.products.find((pr: any) => pr.id === e.target.value);
            setSecOrderForm({
              ...secOrderForm,
              productId: e.target.value,
              unitId: p?.baseUnitId || '',
              unitPrice: p?.tradePrice || p?.retailPrice || '',
            });
          }} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Select Product</option>
            {meta.products.map((p: any) => <option key={p.id} value={p.id}>{p.sku} — {p.name}</option>)}
          </select>
          <select required value={secOrderForm.unitId} onChange={(e) => setSecOrderForm({ ...secOrderForm, unitId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Unit</option>
            {meta.units.map((u: any) => <option key={u.id} value={u.id}>{u.name} ({u.shortCode})</option>)}
          </select>
          <input required type="number" step="1" placeholder="Paid Qty" value={secOrderForm.qty} onChange={(e) => setSecOrderForm({ ...secOrderForm, qty: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required type="number" step="0.01" placeholder="Unit Price (Rs.)" value={secOrderForm.unitPrice} onChange={(e) => setSecOrderForm({ ...secOrderForm, unitPrice: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input type="number" step="0.01" placeholder="Discount (Rs.)" value={secOrderForm.discountAmount} onChange={(e) => setSecOrderForm({ ...secOrderForm, discountAmount: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input type="number" step="1" placeholder="Free Qty (Trade Promo)" value={secOrderForm.freeQty} onChange={(e) => setSecOrderForm({ ...secOrderForm, freeQty: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input type="number" step="0.1" placeholder="GST %" value={secOrderForm.gstRate} onChange={(e) => setSecOrderForm({ ...secOrderForm, gstRate: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <div className="sm:col-span-2 flex justify-end gap-2 mt-2">
            <button type="button" onClick={() => setOpenSecOrderModal(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Book Order</button>
          </div>
        </form>
      </Modal>

      <Modal open={openSecReceiptModal} title="Record Secondary Collection (Retailer → Distributor)" onClose={() => setOpenSecReceiptModal(false)}>
        <form onSubmit={handleCreateSecondaryReceipt} className="space-y-3 text-xs">
          <select required value={secReceiptForm.distributorId} onChange={(e) => setSecReceiptForm({ ...secReceiptForm, distributorId: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Select Distributor</option>
            {meta.distributors.map((d: any) => <option key={d.id} value={d.id}>{d.businessName}</option>)}
          </select>
          <select required value={secReceiptForm.customerId} onChange={(e) => setSecReceiptForm({ ...secReceiptForm, customerId: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Select Retailer</option>
            {meta.customers.map((c: any) => <option key={c.id} value={c.id}>{c.shopName} (Sec Bal: {formatPKR(c.secondaryBalance || 0)})</option>)}
          </select>
          <select value={secReceiptForm.secondaryInvoiceId} onChange={(e) => setSecReceiptForm({ ...secReceiptForm, secondaryInvoiceId: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Optional: Link to Secondary Invoice</option>
            {(secondaryData?.invoices || [])
              .filter((i: any) => i.paymentStatus !== 'PAID')
              .map((i: any) => (
                <option key={i.id} value={i.id}>{i.invoiceNumber} — {i.shopName} ({formatPKR(Number(i.netTotal) - Number(i.paidAmount))} due)</option>
              ))}
          </select>
          <div className="grid grid-cols-2 gap-3">
            <select value={secReceiptForm.paymentMethod} onChange={(e) => setSecReceiptForm({ ...secReceiptForm, paymentMethod: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
              <option value="CASH">Cash</option>
              <option value="BANK_TRANSFER">Bank Transfer</option>
              <option value="CHEQUE">Cheque</option>
              <option value="ONLINE">Online / Raast</option>
            </select>
            <input required type="number" step="0.01" placeholder="Amount (Rs.)" value={secReceiptForm.amount} onChange={(e) => setSecReceiptForm({ ...secReceiptForm, amount: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          </div>
          <input required type="date" value={secReceiptForm.receiptDate} onChange={(e) => setSecReceiptForm({ ...secReceiptForm, receiptDate: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md" />
          <input placeholder="Reference / Slip #" value={secReceiptForm.referenceNo} onChange={(e) => setSecReceiptForm({ ...secReceiptForm, referenceNo: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md" />
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setOpenSecReceiptModal(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#059669] text-white font-semibold rounded-md">Post Secondary Receipt</button>
          </div>
        </form>
      </Modal>

      <Modal open={openSecReturnModal} title="Log Retailer Return (Retailer → Distributor)" onClose={() => setOpenSecReturnModal(false)}>
        <form onSubmit={handleSubmitSecondaryReturn} className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <select required value={secReturnForm.distributorId} onChange={(e) => setSecReturnForm({ ...secReturnForm, distributorId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Select Distributor</option>
            {meta.distributors.map((d: any) => <option key={d.id} value={d.id}>{d.businessName}</option>)}
          </select>
          <select required value={secReturnForm.customerId} onChange={(e) => setSecReturnForm({ ...secReturnForm, customerId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Select Retailer</option>
            {meta.customers.map((c: any) => <option key={c.id} value={c.id}>{c.shopName}</option>)}
          </select>
          <select value={secReturnForm.disposition} onChange={(e) => setSecReturnForm({ ...secReturnForm, disposition: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="RESTOCK_AVAILABLE">Restock Into Distributor Available</option>
            <option value="QUARANTINE_DAMAGED">Quarantine Into Distributor Damaged</option>
          </select>
          <input required type="date" value={secReturnForm.returnDate} onChange={(e) => setSecReturnForm({ ...secReturnForm, returnDate: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <select required value={secReturnForm.productId} onChange={(e) => {
            const p = meta.products.find((pr: any) => pr.id === e.target.value);
            setSecReturnForm({ ...secReturnForm, productId: e.target.value, unitAmount: p?.tradePrice || '' });
          }} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Select Product</option>
            {meta.products.map((p: any) => <option key={p.id} value={p.id}>{p.sku} — {p.name}</option>)}
          </select>
          <input required placeholder="Batch Number" value={secReturnForm.batchNumber} onChange={(e) => setSecReturnForm({ ...secReturnForm, batchNumber: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required type="number" step="1" placeholder="Qty (Base Units)" value={secReturnForm.qtyBaseUnits} onChange={(e) => setSecReturnForm({ ...secReturnForm, qtyBaseUnits: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required type="number" step="0.01" placeholder="Unit Credit Amount (Rs.)" value={secReturnForm.unitAmount} onChange={(e) => setSecReturnForm({ ...secReturnForm, unitAmount: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required placeholder="Return Reason" value={secReturnForm.reason} onChange={(e) => setSecReturnForm({ ...secReturnForm, reason: e.target.value })} className="sm:col-span-2 px-3 py-2 border border-slate-300 rounded-md" />
          <div className="sm:col-span-2 flex justify-end gap-2 mt-2">
            <button type="button" onClick={() => setOpenSecReturnModal(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Submit Return</button>
          </div>
        </form>
      </Modal>

      <Modal open={openTerReportModal} title="Record Consumer Tertiary Sales Report" onClose={() => setOpenTerReportModal(false)}>
        <form onSubmit={handleCreateTertiaryReport} className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <select required value={terReportForm.customerId} onChange={(e) => setTerReportForm({ ...terReportForm, customerId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Select Retailer</option>
            {meta.customers.map((c: any) => <option key={c.id} value={c.id}>{c.shopName} ({c.city})</option>)}
          </select>
          <input required type="date" value={terReportForm.saleDate} onChange={(e) => setTerReportForm({ ...terReportForm, saleDate: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <select value={terReportForm.reportingSource} onChange={(e) => setTerReportForm({ ...terReportForm, reportingSource: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="MANUAL_REPORT">Manual Retailer Report</option>
            <option value="CSV_IMPORT">Store Sheet Import</option>
            <option value="POS_API">POS Terminal Report</option>
          </select>
          <select required value={terReportForm.productId} onChange={(e) => {
            const p = meta.products.find((pr: any) => pr.id === e.target.value);
            setTerReportForm({ ...terReportForm, productId: e.target.value, unitId: p?.baseUnitId || '', unitRetailPrice: p?.mrp || p?.retailPrice || '' });
          }} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Select Product</option>
            {meta.products.map((p: any) => <option key={p.id} value={p.id}>{p.sku} — {p.name}</option>)}
          </select>
          <input required type="number" step="1" placeholder="Consumer Qty Sold" value={terReportForm.qty} onChange={(e) => setTerReportForm({ ...terReportForm, qty: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required type="number" step="0.01" placeholder="Consumer Retail Price (Rs.)" value={terReportForm.unitRetailPrice} onChange={(e) => setTerReportForm({ ...terReportForm, unitRetailPrice: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input placeholder="Notes" value={terReportForm.notes} onChange={(e) => setTerReportForm({ ...terReportForm, notes: e.target.value })} className="sm:col-span-2 px-3 py-2 border border-slate-300 rounded-md" />
          <div className="sm:col-span-2 flex justify-end gap-2 mt-2">
            <button type="button" onClick={() => setOpenTerReportModal(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Save Tertiary Report</button>
          </div>
        </form>
      </Modal>

      <Modal open={openPosSyncModal} title="POS Integration Batch Sync (Idempotent)" onClose={() => setOpenPosSyncModal(false)}>
        <form onSubmit={handlePosBatchSync} className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <input required placeholder="POS Terminal ID (e.g. POS-LHR-01)" value={posSyncForm.posTerminalId} onChange={(e) => setPosSyncForm({ ...posSyncForm, posTerminalId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <select required value={posSyncForm.customerId} onChange={(e) => setPosSyncForm({ ...posSyncForm, customerId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Select Retailer Outlet</option>
            {meta.customers.map((c: any) => <option key={c.id} value={c.id}>{c.shopName}</option>)}
          </select>
          <input required placeholder="POS Receipt Ref #" value={posSyncForm.posReceiptRef} onChange={(e) => setPosSyncForm({ ...posSyncForm, posReceiptRef: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required type="date" value={posSyncForm.saleDate} onChange={(e) => setPosSyncForm({ ...posSyncForm, saleDate: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <select required value={posSyncForm.productId} onChange={(e) => {
            const p = meta.products.find((pr: any) => pr.id === e.target.value);
            setPosSyncForm({ ...posSyncForm, productId: e.target.value, unitId: p?.baseUnitId || '', unitRetailPrice: p?.mrp || p?.retailPrice || '' });
          }} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Select Product</option>
            {meta.products.map((p: any) => <option key={p.id} value={p.id}>{p.sku} — {p.name}</option>)}
          </select>
          <div className="grid grid-cols-2 gap-2">
            <input required type="number" step="1" placeholder="Qty" value={posSyncForm.qty} onChange={(e) => setPosSyncForm({ ...posSyncForm, qty: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
            <input required type="number" step="0.01" placeholder="Retail Price" value={posSyncForm.unitRetailPrice} onChange={(e) => setPosSyncForm({ ...posSyncForm, unitRetailPrice: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          </div>
          <div className="sm:col-span-2 flex justify-end gap-2 mt-2">
            <button type="button" onClick={() => setOpenPosSyncModal(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#059669] text-white font-semibold rounded-md">Sync POS Receipt</button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
