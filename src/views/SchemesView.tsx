import React, { useEffect, useState } from 'react';
import { apiFetch } from '../lib/api.ts';
import { formatPKR, formatPKTDate } from '../lib/pk-validators.ts';
import { useAuth } from '../context/AuthContext.tsx';
import { DataTable, FeedbackBanner, Modal, PageHeader, StatTile, StatusText } from '../components/ErpUi.tsx';

interface SlabInput {
  minQty: string;
  maxQty: string;
  discountPercent: string;
  discountFixed: string;
  freeQty: string;
}

export function SchemesView() {
  const { erpUser, companyBranches, can } = useAuth();
  const [tab, setTab] = useState<'schemes' | 'analytics' | 'ledger'>('schemes');
  const [schemes, setSchemes] = useState<any[]>([]);
  const [analytics, setAnalytics] = useState<any>(null);
  const [meta, setMeta] = useState<{ brands: any[]; categories: any[]; territories: any[]; expenseAccounts: any[] }>({
    brands: [],
    categories: [],
    territories: [],
    expenseAccounts: [],
  });
  const [products, setProducts] = useState<any[]>([]);
  const [distributors, setDistributors] = useState<any[]>([]);
  const [customers, setCustomers] = useState<any[]>([]);
  const [openCreate, setOpenCreate] = useState(false);
  const [msg, setMsg] = useState<{ text: string; type: 'error' | 'success' } | null>(null);

  const today = new Date().toISOString().slice(0, 10);
  const nextMonth = new Date(Date.now() + 30 * 86400_000).toISOString().slice(0, 10);

  const [form, setForm] = useState({
    branchId: '',
    schemeCode: '',
    name: '',
    description: '',
    schemeType: 'BUY_X_GET_Y',
    campaignPeriod: 'DATE_RANGE',
    seasonTag: '',
    startDate: today,
    endDate: nextMonth,
    targetScope: 'ALL',
    productId: '',
    brandId: '',
    categoryId: '',
    partyScope: 'ALL',
    distributorId: '',
    customerId: '',
    customerCategory: '',
    territoryId: '',
    minQtyBase: '1',
    minOrderAmount: '0',
    buyQty: '10',
    freeQty: '1',
    freeProductId: '',
    discountPercent: '0',
    discountFixed: '0',
    maxFreeQtyPerOrder: '',
    maxSchemeQty: '',
    budgetAmount: '',
    stackable: false,
    exclusivityGroup: 'DEFAULT',
    priority: '10',
    expenseAccountId: '',
  });
  const [slabs, setSlabs] = useState<SlabInput[]>([
    { minQty: '10', maxQty: '49', discountPercent: '3', discountFixed: '0', freeQty: '0' },
    { minQty: '50', maxQty: '', discountPercent: '7', discountFixed: '0', freeQty: '0' },
  ]);

  const load = async () => {
    try {
      const [sRows, aData, mData, pRows, dRows, cRows] = await Promise.all([
        apiFetch<any[]>('/api/v1/schemes'),
        apiFetch<any>('/api/v1/schemes/analytics'),
        apiFetch<any>('/api/v1/schemes/meta'),
        apiFetch<any[]>('/api/v1/products'),
        apiFetch<any[]>('/api/v1/distributors'),
        apiFetch<any[]>('/api/v1/customers'),
      ]);
      setSchemes(sRows);
      setAnalytics(aData);
      setMeta(mData);
      setProducts(pRows);
      setDistributors(dRows);
      setCustomers(cRows);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  useEffect(() => {
    load();
  }, [erpUser?.companyId]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const payload: any = {
        branchId: form.branchId || null,
        schemeCode: form.schemeCode,
        name: form.name,
        description: form.description || null,
        schemeType: form.schemeType,
        campaignPeriod: form.campaignPeriod,
        seasonTag: form.seasonTag || null,
        startDate: form.startDate,
        endDate: form.endDate,
        targetScope: form.targetScope,
        productId: form.targetScope === 'PRODUCT' ? form.productId || null : null,
        brandId: form.targetScope === 'BRAND' ? form.brandId || null : null,
        categoryId: form.targetScope === 'CATEGORY' ? form.categoryId || null : null,
        partyScope: form.partyScope,
        distributorId: form.partyScope === 'DISTRIBUTOR' ? form.distributorId || null : null,
        customerId: form.partyScope === 'RETAILER' ? form.customerId || null : null,
        customerCategory: form.partyScope === 'RETAILER' && form.customerCategory ? form.customerCategory : null,
        territoryId: form.partyScope === 'TERRITORY' ? form.territoryId || null : null,
        minQtyBase: Number(form.minQtyBase || 1),
        minOrderAmount: Number(form.minOrderAmount || 0),
        buyQty: form.schemeType === 'BUY_X_GET_Y' ? Number(form.buyQty || 0) : 0,
        freeQty: form.schemeType === 'BUY_X_GET_Y' ? Number(form.freeQty || 0) : 0,
        freeProductId: form.schemeType === 'BUY_X_GET_Y' && form.freeProductId ? form.freeProductId : null,
        discountPercent: form.schemeType === 'PERCENTAGE_DISCOUNT' ? Number(form.discountPercent || 0) : 0,
        discountFixed: form.schemeType === 'FIXED_DISCOUNT' ? Number(form.discountFixed || 0) : 0,
        quantitySlabs:
          form.schemeType === 'QUANTITY_DISCOUNT'
            ? slabs
                .filter((s) => Number(s.minQty) > 0)
                .map((s) => ({
                  minQty: Number(s.minQty),
                  maxQty: s.maxQty ? Number(s.maxQty) : null,
                  discountPercent: Number(s.discountPercent || 0),
                  discountFixed: Number(s.discountFixed || 0),
                  freeQty: Number(s.freeQty || 0),
                }))
            : [],
        maxFreeQtyPerOrder: form.maxFreeQtyPerOrder ? Number(form.maxFreeQtyPerOrder) : null,
        maxSchemeQty: form.maxSchemeQty ? Number(form.maxSchemeQty) : null,
        budgetAmount: form.budgetAmount ? Number(form.budgetAmount) : null,
        stackable: form.stackable,
        exclusivityGroup: form.exclusivityGroup || 'DEFAULT',
        priority: Number(form.priority || 10),
        expenseAccountId: form.expenseAccountId || null,
      };

      await apiFetch('/api/v1/schemes', { method: 'POST', body: JSON.stringify(payload) });
      setOpenCreate(false);
      setMsg({ text: 'Trade Scheme created and submitted for management approval.', type: 'success' });
      load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleApprove = async (id: string) => {
    try {
      await apiFetch(`/api/v1/schemes/${id}/approve`, { method: 'POST' });
      setMsg({ text: 'Trade scheme approved and activated for order & invoice calculation.', type: 'success' });
      load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleReject = async (id: string) => {
    try {
      await apiFetch(`/api/v1/schemes/${id}/reject`, { method: 'POST', body: JSON.stringify({ reason: 'Rejected from Schemes console' }) });
      setMsg({ text: 'Trade scheme rejected.', type: 'success' });
      load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleToggleStatus = async (s: any) => {
    const nextStatus = s.status === 'APPROVED' ? 'PAUSED' : 'APPROVED';
    try {
      await apiFetch(`/api/v1/schemes/${s.id}/status`, { method: 'PATCH', body: JSON.stringify({ status: nextStatus }) });
      setMsg({ text: `Scheme ${s.schemeCode} updated to ${nextStatus}.`, type: 'success' });
      load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const prodMap = new Map(products.map((p) => [p.id, `${p.sku} — ${p.name}`]));
  const schemeMap = new Map(schemes.map((s) => [s.id, `${s.schemeCode} — ${s.name}`]));
  const kpis = analytics?.kpis || {};

  const renderBenefit = (s: any) => {
    if (s.schemeType === 'BUY_X_GET_Y') {
      return `Buy ${Number(s.buyQty)} Get ${Number(s.freeQty)} Free`;
    }
    if (s.schemeType === 'PERCENTAGE_DISCOUNT') {
      return `${Number(s.discountPercent)}% Off`;
    }
    if (s.schemeType === 'FIXED_DISCOUNT') {
      return `${formatPKR(s.discountFixed)} Flat Off`;
    }
    if (s.schemeType === 'QUANTITY_DISCOUNT') {
      const cnt = Array.isArray(s.quantitySlabs) ? s.quantitySlabs.length : 0;
      return `${cnt} Qty Tier Slab(s)`;
    }
    return s.schemeType;
  };

  return (
    <div>
      <PageHeader
        title="Trade Schemes & Promotions"
        subtitle="Buy X Get Y free goods, quantity slabs, channel/territory targeting, budgets & accounting integration"
        exportData={tab === 'analytics' ? analytics?.breakdown || [] : tab === 'ledger' ? analytics?.applications || [] : schemes}
        exportFilename={`trade_schemes_${tab}`}
        primaryAction={can('schemes', 'create') ? { label: 'Create Trade Scheme', onClick: () => setOpenCreate(true) } : undefined}
      />
      {msg && <FeedbackBanner message={msg.text} type={msg.type} onDismiss={() => setMsg(null)} />}

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 mb-5">
        <StatTile
          label="Active Approved Schemes"
          value={String(kpis.activeApprovedSchemes ?? 0)}
          meta={`${kpis.pendingApprovalSchemes ?? 0} pending approval`}
          tone="emerald"
        />
        <StatTile
          label="Total Scheme Expense"
          value={formatPKR(kpis.totalSchemeExpense ?? 0)}
          meta={`Posted GL: ${formatPKR(kpis.postedSchemeExpense ?? 0)}`}
          tone="amber"
        />
        <StatTile
          label="Free Goods Issued"
          value={`${Number(kpis.totalFreeQty ?? 0).toLocaleString()} Units`}
          meta={`Free COGS: ${formatPKR(kpis.totalFreeGoodsCost ?? 0)}`}
        />
        <StatTile
          label="Schemed Revenue & ROI"
          value={formatPKR(kpis.totalSchemedSalesRevenue ?? 0)}
          meta={`${kpis.totalSchemedOrders ?? 0} orders · ROI ${kpis.overallRoiMultiple ?? 0}x`}
          tone="emerald"
        />
      </div>

      <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-md w-fit mb-4 no-print">
        <button
          type="button"
          onClick={() => setTab('schemes')}
          className={`px-3 py-1.5 text-xs font-medium rounded ${tab === 'schemes' ? 'bg-[#14532D] text-white' : 'text-slate-600'}`}
        >
          Campaigns & Rules ({schemes.length})
        </button>
        <button
          type="button"
          onClick={() => setTab('analytics')}
          className={`px-3 py-1.5 text-xs font-medium rounded ${tab === 'analytics' ? 'bg-[#14532D] text-white' : 'text-slate-600'}`}
        >
          Utilization & ROI Report
        </button>
        <button
          type="button"
          onClick={() => setTab('ledger')}
          className={`px-3 py-1.5 text-xs font-medium rounded ${tab === 'ledger' ? 'bg-[#14532D] text-white' : 'text-slate-600'}`}
        >
          Applications Audit Ledger
        </button>
      </div>

      {tab === 'schemes' && (
        <DataTable
          rows={schemes}
          searchPlaceholder="Search scheme code, name, season..."
          searchFilter={(r, q) =>
            r.schemeCode.toLowerCase().includes(q) ||
            r.name.toLowerCase().includes(q) ||
            (r.seasonTag || '').toLowerCase().includes(q)
          }
          columns={[
            {
              key: 'code',
              header: 'Code & Name',
              render: (r) => (
                <div>
                  <div className="font-mono-num font-semibold text-slate-900">{r.schemeCode}</div>
                  <div className="text-[11px] text-slate-600">{r.name}</div>
                </div>
              ),
            },
            {
              key: 'type',
              header: 'Type & Benefit',
              render: (r) => (
                <div>
                  <div className="font-medium text-slate-800">{r.schemeType.replace(/_/g, ' ')}</div>
                  <div className="text-[11px] text-[#059669] font-medium">{renderBenefit(r)}</div>
                </div>
              ),
            },
            {
              key: 'scope',
              header: 'Targeting',
              render: (r) => (
                <div className="text-[11px]">
                  <div>Item: {r.targetScope}</div>
                  <div className="text-slate-500">Party: {r.partyScope}</div>
                </div>
              ),
            },
            {
              key: 'window',
              header: 'Campaign Window',
              render: (r) => (
                <div className="text-[11px]">
                  <div>{formatPKTDate(r.startDate)} to {formatPKTDate(r.endDate)}</div>
                  <div className="text-slate-500">
                    {r.campaignPeriod} {r.seasonTag ? `· ${r.seasonTag}` : ''}
                  </div>
                </div>
              ),
            },
            {
              key: 'budget',
              header: 'Budget / Qty Used',
              align: 'right',
              render: (r) => (
                <div className="text-[11px]">
                  <div>{r.budgetAmount ? `${formatPKR(r.utilizedBudget)} / ${formatPKR(r.budgetAmount)}` : `${formatPKR(r.utilizedBudget)} spent`}</div>
                  <div className="text-slate-500">{r.maxSchemeQty ? `${Number(r.usedSchemeQty)} / ${Number(r.maxSchemeQty)} qty` : `${Number(r.usedSchemeQty)} qty`}</div>
                </div>
              ),
            },
            {
              key: 'stack',
              header: 'Stacking',
              render: (r) => (
                <div className="text-[11px]">
                  <div>{r.stackable ? 'Stackable' : 'Exclusive'}</div>
                  <div className="text-slate-500">Grp: {r.exclusivityGroup} · P{r.priority}</div>
                </div>
              ),
            },
            { key: 'status', header: 'Status', render: (r) => <StatusText status={r.status} /> },
            {
              key: 'act',
              header: 'Workflow',
              render: (r) => (
                <div className="flex flex-wrap gap-2 text-xs">
                  {r.status === 'PENDING_APPROVAL' && can('schemes', 'approve') && (
                    <button type="button" onClick={() => handleApprove(r.id)} className="text-[#14532D] font-semibold hover:underline">
                      Approve
                    </button>
                  )}
                  {r.status === 'PENDING_APPROVAL' && can('schemes', 'reject') && (
                    <button type="button" onClick={() => handleReject(r.id)} className="text-red-700 font-semibold hover:underline">
                      Reject
                    </button>
                  )}
                  {(r.status === 'APPROVED' || r.status === 'PAUSED') && can('schemes', 'edit') && (
                    <button type="button" onClick={() => handleToggleStatus(r)} className="text-slate-700 font-medium hover:underline">
                      {r.status === 'APPROVED' ? 'Pause' : 'Resume'}
                    </button>
                  )}
                </div>
              ),
            },
          ]}
        />
      )}

      {tab === 'analytics' && (
        <DataTable
          rows={analytics?.breakdown || []}
          searchPlaceholder="Filter scheme utilization..."
          searchFilter={(r: any, q) => r.schemeCode.toLowerCase().includes(q) || r.name.toLowerCase().includes(q)}
          columns={[
            { key: 'code', header: 'Scheme', render: (r: any) => <div><div className="font-mono-num font-semibold">{r.schemeCode}</div><div className="text-[11px] text-slate-500">{r.name}</div></div> },
            { key: 'ord', header: 'Orders', align: 'right', render: (r: any) => r.ordersCount },
            { key: 'disc', header: 'Discount Given', align: 'right', render: (r: any) => formatPKR(r.discountAmount) },
            { key: 'free', header: 'Free Qty', align: 'right', render: (r: any) => Number(r.freeBaseQty).toLocaleString() },
            { key: 'fcost', header: 'Free Goods Cost', align: 'right', render: (r: any) => formatPKR(r.freeGoodsCost) },
            { key: 'tot', header: 'Total Expense', align: 'right', render: (r: any) => <span className="font-semibold text-amber-800">{formatPKR(r.totalExpenseValue)}</span> },
            { key: 'rev', header: 'Schemed Revenue', align: 'right', render: (r: any) => <span className="font-semibold text-[#059669]">{formatPKR(r.generatedRevenue)}</span> },
            { key: 'roi', header: 'ROI', align: 'right', render: (r: any) => (r.roiMultiple != null ? `${r.roiMultiple}x` : '—') },
            {
              key: 'butil',
              header: 'Budget Util %',
              align: 'right',
              render: (r: any) => (r.budgetUtilizationPct != null ? `${r.budgetUtilizationPct}%` : 'Uncapped'),
            },
          ]}
        />
      )}

      {tab === 'ledger' && (
        <DataTable
          rows={analytics?.applications || []}
          emptyMessage="No trade scheme applications recorded yet."
          columns={[
            { key: 'dt', header: 'Date', render: (r: any) => formatPKTDate(r.appliedDate) },
            { key: 'sch', header: 'Scheme', render: (r: any) => schemeMap.get(r.schemeId) || r.schemeId },
            { key: 'ord', header: 'Order / Invoice', render: (r: any) => <span className="font-mono-num">{r.orderNumber || '—'}{r.invoiceNumber ? ` -> ${r.invoiceNumber}` : ''}</span> },
            { key: 'prod', header: 'Ordered SKU', render: (r: any) => prodMap.get(r.productId) || 'Product' },
            { key: 'paid', header: 'Paid Qty', align: 'right', render: (r: any) => Number(r.paidBaseQty) },
            { key: 'free', header: 'Free Qty', align: 'right', render: (r: any) => <span className="text-[#059669] font-semibold">{Number(r.freeBaseQty)}</span> },
            { key: 'disc', header: 'Discount', align: 'right', render: (r: any) => formatPKR(r.discountAmount) },
            { key: 'exp', header: 'Total Expense', align: 'right', render: (r: any) => formatPKR(r.totalExpenseValue) },
            { key: 'st', header: 'Status', render: (r: any) => <StatusText status={r.status} /> },
          ]}
        />
      )}

      <Modal open={openCreate} title="Configure New Trade Scheme & Promotion" onClose={() => setOpenCreate(false)}>
        <form onSubmit={handleCreate} className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <input required placeholder="Scheme Code (e.g. SCH-RAMZAN-26)" value={form.schemeCode} onChange={(e) => setForm({ ...form, schemeCode: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md uppercase" />
          <input required placeholder="Campaign Name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />

          <select value={form.schemeType} onChange={(e) => setForm({ ...form, schemeType: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="BUY_X_GET_Y">Buy X Get Y Free</option>
            <option value="QUANTITY_DISCOUNT">Quantity-Based Tiered Slabs</option>
            <option value="PERCENTAGE_DISCOUNT">Percentage Discount (%)</option>
            <option value="FIXED_DISCOUNT">Fixed Discount (Rs.)</option>
          </select>

          <select value={form.campaignPeriod} onChange={(e) => setForm({ ...form, campaignPeriod: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="DATE_RANGE">Date-Based Campaign</option>
            <option value="MONTHLY">Monthly Trade Scheme</option>
            <option value="SEASONAL">Seasonal Scheme (Ramzan / Eid / Summer)</option>
          </select>

          <input placeholder="Season / Monthly Tag (e.g. RAMZAN, DEC-2026)" value={form.seasonTag} onChange={(e) => setForm({ ...form, seasonTag: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <select value={form.branchId} onChange={(e) => setForm({ ...form, branchId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">All Branches (Company-Wide)</option>
            {companyBranches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>

          <div>
            <label className="block text-[11px] text-slate-500 mb-1">Start Date</label>
            <input required type="date" value={form.startDate} onChange={(e) => setForm({ ...form, startDate: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md" />
          </div>
          <div>
            <label className="block text-[11px] text-slate-500 mb-1">End Date</label>
            <input required type="date" value={form.endDate} onChange={(e) => setForm({ ...form, endDate: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md" />
          </div>

          <select value={form.targetScope} onChange={(e) => setForm({ ...form, targetScope: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="ALL">All Products</option>
            <option value="PRODUCT">Product-Wise</option>
            <option value="BRAND">Brand-Wise</option>
            <option value="CATEGORY">Category-Wise</option>
          </select>

          {form.targetScope === 'PRODUCT' && (
            <select required value={form.productId} onChange={(e) => setForm({ ...form, productId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
              <option value="">Select Product</option>
              {products.map((p) => <option key={p.id} value={p.id}>{p.sku} — {p.name}</option>)}
            </select>
          )}
          {form.targetScope === 'BRAND' && (
            <select required value={form.brandId} onChange={(e) => setForm({ ...form, brandId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
              <option value="">Select Brand</option>
              {meta.brands.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          )}
          {form.targetScope === 'CATEGORY' && (
            <select required value={form.categoryId} onChange={(e) => setForm({ ...form, categoryId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
              <option value="">Select Category</option>
              {meta.categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          )}
          {form.targetScope === 'ALL' && <div className="px-3 py-2 bg-slate-50 border border-slate-200 rounded-md text-slate-500">Applies across all active SKUs</div>}

          <select value={form.partyScope} onChange={(e) => setForm({ ...form, partyScope: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="ALL">All Trade Channels</option>
            <option value="DISTRIBUTOR">Distributor-Specific / Channel</option>
            <option value="RETAILER">Retailer-Specific / Category</option>
            <option value="TERRITORY">Territory-Based</option>
          </select>

          {form.partyScope === 'DISTRIBUTOR' && (
            <select value={form.distributorId} onChange={(e) => setForm({ ...form, distributorId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
              <option value="">All Distributors</option>
              {distributors.map((d) => <option key={d.id} value={d.id}>{d.businessName}</option>)}
            </select>
          )}
          {form.partyScope === 'RETAILER' && (
            <select value={form.customerId} onChange={(e) => setForm({ ...form, customerId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
              <option value="">All Retailers (or filter by Category)</option>
              {customers.map((c) => <option key={c.id} value={c.id}>{c.shopName}</option>)}
            </select>
          )}
          {form.partyScope === 'TERRITORY' && (
            <select required value={form.territoryId} onChange={(e) => setForm({ ...form, territoryId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
              <option value="">Select Territory</option>
              {meta.territories.map((t) => <option key={t.id} value={t.id}>{t.code} — {t.name}</option>)}
            </select>
          )}
          {form.partyScope === 'ALL' && <div className="px-3 py-2 bg-slate-50 border border-slate-200 rounded-md text-slate-500">Eligible for all distributors & retailers</div>}

          {form.schemeType === 'BUY_X_GET_Y' && (
            <>
              <input required type="number" min="1" placeholder="Buy Qty (Base Units)" value={form.buyQty} onChange={(e) => setForm({ ...form, buyQty: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
              <input required type="number" min="1" placeholder="Free Qty (Base Units)" value={form.freeQty} onChange={(e) => setForm({ ...form, freeQty: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
              <select value={form.freeProductId} onChange={(e) => setForm({ ...form, freeProductId: e.target.value })} className="sm:col-span-2 px-3 py-2 border border-slate-300 rounded-md">
                <option value="">Free Product = Same as Ordered Product (or select cross-SKU gift)</option>
                {products.map((p) => <option key={p.id} value={p.id}>Gift: {p.sku} — {p.name}</option>)}
              </select>
            </>
          )}

          {form.schemeType === 'PERCENTAGE_DISCOUNT' && (
            <input required type="number" step="0.01" min="0.01" max="100" placeholder="Discount Percentage (%)" value={form.discountPercent} onChange={(e) => setForm({ ...form, discountPercent: e.target.value })} className="sm:col-span-2 px-3 py-2 border border-slate-300 rounded-md" />
          )}

          {form.schemeType === 'FIXED_DISCOUNT' && (
            <input required type="number" step="0.01" min="1" placeholder="Fixed Discount per Line (Rs.)" value={form.discountFixed} onChange={(e) => setForm({ ...form, discountFixed: e.target.value })} className="sm:col-span-2 px-3 py-2 border border-slate-300 rounded-md" />
          )}

          {form.schemeType === 'QUANTITY_DISCOUNT' && (
            <div className="sm:col-span-2 p-3 bg-slate-50 border border-slate-200 rounded-md space-y-2">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-slate-800">Quantity Discount Slabs (Base Units)</span>
                <button
                  type="button"
                  onClick={() => setSlabs([...slabs, { minQty: '', maxQty: '', discountPercent: '0', discountFixed: '0', freeQty: '0' }])}
                  className="text-[#14532D] font-semibold hover:underline"
                >
                  + Add Slab
                </button>
              </div>
              {slabs.map((slab, idx) => (
                <div key={idx} className="grid grid-cols-5 gap-2">
                  <input type="number" placeholder="Min Qty" value={slab.minQty} onChange={(e) => setSlabs(slabs.map((s, i) => (i === idx ? { ...s, minQty: e.target.value } : s)))} className="px-2 py-1.5 bg-white border border-slate-300 rounded" />
                  <input type="number" placeholder="Max Qty" value={slab.maxQty} onChange={(e) => setSlabs(slabs.map((s, i) => (i === idx ? { ...s, maxQty: e.target.value } : s)))} className="px-2 py-1.5 bg-white border border-slate-300 rounded" />
                  <input type="number" step="0.01" placeholder="Disc %" value={slab.discountPercent} onChange={(e) => setSlabs(slabs.map((s, i) => (i === idx ? { ...s, discountPercent: e.target.value } : s)))} className="px-2 py-1.5 bg-white border border-slate-300 rounded" />
                  <input type="number" step="0.01" placeholder="Flat Rs." value={slab.discountFixed} onChange={(e) => setSlabs(slabs.map((s, i) => (i === idx ? { ...s, discountFixed: e.target.value } : s)))} className="px-2 py-1.5 bg-white border border-slate-300 rounded" />
                  <input type="number" placeholder="Free Qty" value={slab.freeQty} onChange={(e) => setSlabs(slabs.map((s, i) => (i === idx ? { ...s, freeQty: e.target.value } : s)))} className="px-2 py-1.5 bg-white border border-slate-300 rounded" />
                </div>
              ))}
            </div>
          )}

          <input type="number" min="1" placeholder="Min Line Qty (Base Units)" value={form.minQtyBase} onChange={(e) => setForm({ ...form, minQtyBase: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input type="number" min="0" placeholder="Min Order Amount (Rs.)" value={form.minOrderAmount} onChange={(e) => setForm({ ...form, minOrderAmount: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input type="number" placeholder="Max Free Qty Per Order (Optional)" value={form.maxFreeQtyPerOrder} onChange={(e) => setForm({ ...form, maxFreeQtyPerOrder: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input type="number" placeholder="Max Campaign Scheme Qty (Optional)" value={form.maxSchemeQty} onChange={(e) => setForm({ ...form, maxSchemeQty: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input type="number" step="0.01" placeholder="Campaign Budget Cap (Rs. Optional)" value={form.budgetAmount} onChange={(e) => setForm({ ...form, budgetAmount: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />

          <select value={form.expenseAccountId} onChange={(e) => setForm({ ...form, expenseAccountId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Default: 6030 Trade Schemes Expense</option>
            {meta.expenseAccounts.map((a) => <option key={a.id} value={a.id}>{a.accountCode} — {a.accountName}</option>)}
          </select>

          <input placeholder="Exclusivity Group (e.g. DEFAULT, RAMZAN)" value={form.exclusivityGroup} onChange={(e) => setForm({ ...form, exclusivityGroup: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md uppercase" />
          <div className="flex items-center gap-4 px-3 py-2 border border-slate-300 rounded-md">
            <label className="flex items-center gap-2 cursor-pointer">
              <input type="checkbox" checked={form.stackable} onChange={(e) => setForm({ ...form, stackable: e.target.checked })} />
              <span>Allow Stacking</span>
            </label>
            <input type="number" min="1" max="999" title="Priority (lower = higher precedence)" placeholder="Priority" value={form.priority} onChange={(e) => setForm({ ...form, priority: e.target.value })} className="w-16 px-2 py-1 border border-slate-200 rounded" />
          </div>

          <div className="sm:col-span-2 flex justify-end gap-2 mt-2">
            <button type="button" onClick={() => setOpenCreate(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Submit Scheme for Approval</button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
