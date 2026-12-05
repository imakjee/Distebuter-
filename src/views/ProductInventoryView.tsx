import React, { useEffect, useState } from 'react';
import { apiFetch } from '../lib/api.ts';
import { formatNumber, formatPKR, formatPKTDate } from '../lib/pk-validators.ts';
import { useAuth } from '../context/AuthContext.tsx';
import { DataTable, FeedbackBanner, Modal, PageHeader, StatTile, StatusText } from '../components/ErpUi.tsx';

export function ProductsView() {
  const { erpUser, can } = useAuth();
  const [products, setProducts] = useState<any[]>([]);
  const [meta, setMeta] = useState<{ categories: any[]; brands: any[]; units: any[]; conversions: any[] }>({
    categories: [],
    brands: [],
    units: [],
    conversions: [],
  });
  const [open, setOpen] = useState(false);
  const [msg, setMsg] = useState<{ text: string; type: 'error' | 'success' } | null>(null);
  const [form, setForm] = useState({
    sku: '',
    barcode: '',
    name: '',
    urduName: '',
    categoryId: '',
    brandId: '',
    baseUnitId: '',
    purchasePrice: '',
    tradePrice: '',
    distributorPrice: '',
    wholesalePrice: '',
    retailPrice: '',
    mrp: '',
    minSellingPrice: '',
    gstRate: '18',
    minStockQty: '50',
    productRole: 'FINISHED_GOOD',
    conversionUnitId: '',
    conversionFactor: '',
  });

  const load = async () => {
    try {
      const [p, m] = await Promise.all([apiFetch<any[]>('/api/v1/products'), apiFetch<any>('/api/v1/products/meta')]);
      setProducts(p);
      setMeta(m);
      if (!form.baseUnitId && m.units.length > 0) {
        const base = m.units.find((u: any) => u.isBaseUnit) || m.units[0];
        setForm((prev) => ({ ...prev, baseUnitId: base.id }));
      }
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };
  useEffect(() => { load(); }, [erpUser?.companyId]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/products', {
        method: 'POST',
        body: JSON.stringify({
          ...form,
          categoryId: form.categoryId || null,
          brandId: form.brandId || null,
          conversionUnitId: form.conversionUnitId || undefined,
          conversionFactor: form.conversionFactor ? Number(form.conversionFactor) : undefined,
        }),
      });
      setOpen(false);
      setMsg({ text: 'Product created with multi-tier pricing and unit conversion.', type: 'success' });
      await load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const unitMap = new Map(meta.units.map((u) => [u.id, u.shortCode]));

  return (
    <div>
      <PageHeader
        title="Product Master & Unit Conversions"
        subtitle="SKUs, multi-tier Pakistani trade pricing, GST config, and Carton/Box/Piece ratios"
        exportData={products}
        exportFilename="products"
        primaryAction={can('products', 'create') ? { label: 'Add Product', onClick: () => setOpen(true) } : undefined}
      />
      {msg && <FeedbackBanner message={msg.text} type={msg.type} onDismiss={() => setMsg(null)} />}

      <DataTable
        rows={products}
        searchPlaceholder="Search SKU, product name, barcode..."
        searchFilter={(r, q) =>
          r.sku.toLowerCase().includes(q) ||
          r.name.toLowerCase().includes(q) ||
          (r.barcode || '').includes(q)
        }
        columns={[
          { key: 'sku', header: 'SKU', render: (r) => <span className="font-mono-num font-medium">{r.sku}</span> },
          {
            key: 'name',
            header: 'Product Name',
            render: (r) => (
              <div>
                <div className="font-medium text-slate-900">{r.name}</div>
                <div className="text-[11px] text-slate-500">
                  {(r.productRole || 'FINISHED_GOOD').replace(/_/g, ' ')}
                  {r.urduName ? ` · ${r.urduName}` : ''}
                </div>
              </div>
            ),
          },
          {
            key: 'conv',
            header: 'Unit Conversions',
            render: (r) => {
              const convs = meta.conversions.filter((c) => c.productId === r.id);
              const baseCode = unitMap.get(r.baseUnitId) || 'PCS';
              if (!convs.length) return <span className="text-slate-500">1 {baseCode}</span>;
              return (
                <span className="font-mono-num text-[11px] text-slate-700">
                  {convs.map((c) => `1 ${unitMap.get(c.fromUnitId)} = ${Number(c.conversionFactor)} ${baseCode}`).join(' · ')}
                </span>
              );
            },
          },
          { key: 'pur', header: 'Purchase', align: 'right', render: (r) => formatPKR(r.purchasePrice) },
          { key: 'dist', header: 'Distributor', align: 'right', render: (r) => formatPKR(r.distributorPrice) },
          { key: 'mrp', header: 'MRP', align: 'right', render: (r) => formatPKR(r.mrp) },
          { key: 'gst', header: 'GST %', align: 'right', render: (r) => `${Number(r.gstRate)}%` },
          { key: 'status', header: 'Status', render: (r) => <StatusText status={r.status} /> },
        ]}
      />

      <Modal open={open} title="Add New Product & Conversion" onClose={() => setOpen(false)}>
        <form onSubmit={handleSubmit} className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <input required placeholder="SKU (e.g. TPL-GRN-200)" value={form.sku} onChange={(e) => setForm({ ...form, sku: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input placeholder="Barcode (EAN-13)" value={form.barcode} onChange={(e) => setForm({ ...form, barcode: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required placeholder="Product Name (English)" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input placeholder="Urdu Name (اردو نام)" value={form.urduName} onChange={(e) => setForm({ ...form, urduName: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <select value={form.categoryId} onChange={(e) => setForm({ ...form, categoryId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Category</option>
            {meta.categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
          <select value={form.brandId} onChange={(e) => setForm({ ...form, brandId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Brand</option>
            {meta.brands.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
          <select required value={form.baseUnitId} onChange={(e) => setForm({ ...form, baseUnitId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Base Unit</option>
            {meta.units.map((u) => <option key={u.id} value={u.id}>{u.name} ({u.shortCode})</option>)}
          </select>
          <input required type="number" step="0.01" placeholder="Purchase Price (Rs.)" value={form.purchasePrice} onChange={(e) => setForm({ ...form, purchasePrice: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required type="number" step="0.01" placeholder="Distributor Price (Rs.)" value={form.distributorPrice} onChange={(e) => setForm({ ...form, distributorPrice: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required type="number" step="0.01" placeholder="Trade Price (Rs.)" value={form.tradePrice} onChange={(e) => setForm({ ...form, tradePrice: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required type="number" step="0.01" placeholder="Wholesale Price (Rs.)" value={form.wholesalePrice} onChange={(e) => setForm({ ...form, wholesalePrice: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required type="number" step="0.01" placeholder="Retail Price (Rs.)" value={form.retailPrice} onChange={(e) => setForm({ ...form, retailPrice: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required type="number" step="0.01" placeholder="MRP (Rs.)" value={form.mrp} onChange={(e) => setForm({ ...form, mrp: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required type="number" step="0.01" placeholder="Min Selling Price (Rs.)" value={form.minSellingPrice} onChange={(e) => setForm({ ...form, minSellingPrice: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input type="number" step="0.01" placeholder="GST % (18)" value={form.gstRate} onChange={(e) => setForm({ ...form, gstRate: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input type="number" placeholder="Min Stock Alert Qty" value={form.minStockQty} onChange={(e) => setForm({ ...form, minStockQty: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <select value={form.productRole} onChange={(e) => setForm({ ...form, productRole: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="FINISHED_GOOD">Finished Good</option>
            <option value="RAW_MATERIAL">Raw Material</option>
            <option value="PACKAGING_MATERIAL">Packaging Material</option>
            <option value="SEMI_FINISHED">Semi-Finished</option>
            <option value="CONSUMABLE">Consumable</option>
          </select>
          <select value={form.conversionUnitId} onChange={(e) => setForm({ ...form, conversionUnitId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Conversion Unit (e.g. Carton)</option>
            {meta.units.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
          </select>
          <input type="number" placeholder="Pieces per Carton/Box" value={form.conversionFactor} onChange={(e) => setForm({ ...form, conversionFactor: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <div className="sm:col-span-2 flex justify-end gap-2 mt-2">
            <button type="button" onClick={() => setOpen(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Save Product</button>
          </div>
        </form>
      </Modal>
    </div>
  );
}

export function InventoryView() {
  const { erpUser, can } = useAuth();
  const [tab, setTab] = useState<'balances' | 'ledger'>('balances');
  const [balances, setBalances] = useState<any[]>([]);
  const [ledger, setLedger] = useState<any[]>([]);
  const [warehouses, setWarehouses] = useState<any[]>([]);
  const [products, setProducts] = useState<any[]>([]);
  const [openAdj, setOpenAdj] = useState(false);
  const [msg, setMsg] = useState<{ text: string; type: 'error' | 'success' } | null>(null);
  const [form, setForm] = useState({
    warehouseId: '',
    productId: '',
    batchNumber: '',
    expiryDate: '',
    adjustmentType: 'ADJUST_IN',
    qtyBaseUnits: '',
    unitCostBase: '',
    notes: '',
  });

  const load = async () => {
    try {
      const [b, l, w, p] = await Promise.all([
        apiFetch<any[]>('/api/v1/inventory/balances'),
        apiFetch<any[]>('/api/v1/inventory/ledger'),
        apiFetch<any[]>('/api/v1/warehouses'),
        apiFetch<any[]>('/api/v1/products'),
      ]);
      setBalances(b);
      setLedger(l);
      setWarehouses(w);
      setProducts(p);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };
  useEffect(() => { load(); }, [erpUser?.companyId]);

  const handleAdjust = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/inventory/adjust', {
        method: 'POST',
        body: JSON.stringify({ ...form, expiryDate: form.expiryDate || null }),
      });
      setOpenAdj(false);
      setMsg({ text: 'Inventory balance & stock ledger updated atomically.', type: 'success' });
      await load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const showCostMetrics =
    Boolean(erpUser?.isSuperAdmin) ||
    !['DISTRIBUTOR', 'SALESMAN', 'CUSTOMER'].includes(erpUser?.roleCode || '');
  const totalAvail = balances.reduce((s, b) => s + Number(b.availableQty), 0);
  const totalDamaged = balances.reduce((s, b) => s + Number(b.damagedQty), 0);
  const totalVal = showCostMetrics
    ? balances.reduce((s, b) => s + Number(b.availableQty) * Number(b.weightedAvgCost ?? 0), 0)
    : 0;

  return (
    <div>
      <PageHeader
        title="Inventory, Batches & Stock Ledger"
        subtitle={
          showCostMetrics
            ? 'Batch-level available, reserved, damaged, and returned stock with weighted-average valuation'
            : 'Batch-level available and damaged stock for your assigned distributor'
        }
        exportData={tab === 'balances' ? balances : ledger}
        exportFilename={`inventory_${tab}`}
        primaryAction={can('inventory', 'create') ? { label: 'Stock Adjustment / Opening', onClick: () => setOpenAdj(true) } : undefined}
      />
      {msg && <FeedbackBanner message={msg.text} type={msg.type} onDismiss={() => setMsg(null)} />}

      <div className={`grid grid-cols-1 ${showCostMetrics ? 'sm:grid-cols-3' : 'sm:grid-cols-2'} gap-3 mb-4`}>
        <StatTile label="Total Sellable Units" value={formatNumber(totalAvail)} tone="emerald" />
        <StatTile label="Damaged / Quarantined Units" value={formatNumber(totalDamaged)} tone={totalDamaged > 0 ? 'crimson' : 'neutral'} />
        {showCostMetrics && <StatTile label="Total Inventory Valuation" value={formatPKR(totalVal)} />}
      </div>

      <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-md w-fit mb-4">
        <button type="button" onClick={() => setTab('balances')} className={`px-3 py-1.5 text-xs font-medium rounded ${tab === 'balances' ? 'bg-[#14532D] text-white' : 'text-slate-600'}`}>
          Batch Stock Balances
        </button>
        <button type="button" onClick={() => setTab('ledger')} className={`px-3 py-1.5 text-xs font-medium rounded ${tab === 'ledger' ? 'bg-[#14532D] text-white' : 'text-slate-600'}`}>
          Immutable Stock Movement Ledger
        </button>
      </div>

      {tab === 'balances' ? (
        <DataTable
          rows={balances}
          searchPlaceholder="Search SKU, batch, warehouse..."
          searchFilter={(r, q) =>
            r.sku.toLowerCase().includes(q) ||
            r.productName.toLowerCase().includes(q) ||
            r.batchNumber.toLowerCase().includes(q) ||
            r.warehouseName.toLowerCase().includes(q)
          }
          columns={[
            { key: 'wh', header: 'Warehouse', render: (r) => r.warehouseName },
            { key: 'sku', header: 'SKU', render: (r) => <span className="font-mono-num">{r.sku}</span> },
            { key: 'prod', header: 'Product', render: (r) => <span className="font-medium text-slate-900">{r.productName}</span> },
            { key: 'batch', header: 'Batch / Expiry', render: (r) => <span className="font-mono-num">{r.batchNumber} · {formatPKTDate(r.expiryDate)}</span> },
            { key: 'avail', header: 'Available', align: 'right', render: (r) => <span className="text-[#059669] font-semibold">{formatNumber(r.availableQty)}</span> },
            { key: 'dmg', header: 'Damaged', align: 'right', render: (r) => <span className={Number(r.damagedQty) > 0 ? 'text-red-700 font-semibold' : ''}>{formatNumber(r.damagedQty)}</span> },
            ...(showCostMetrics
              ? [
                  { key: 'cost', header: 'Avg Cost', align: 'right' as const, render: (r: any) => formatPKR(r.weightedAvgCost) },
                  { key: 'val', header: 'Stock Value', align: 'right' as const, render: (r: any) => formatPKR(Number(r.availableQty) * Number(r.weightedAvgCost)) },
                ]
              : []),
          ]}
        />
      ) : (
        <DataTable
          rows={ledger}
          searchPlaceholder="Search movement, SKU, batch..."
          searchFilter={(r, q) => r.sku.toLowerCase().includes(q) || r.movementType.toLowerCase().includes(q) || r.batchNumber.toLowerCase().includes(q)}
          columns={[
            { key: 'dt', header: 'Timestamp (PKT)', render: (r) => <span className="font-mono-num">{new Date(r.createdAt).toLocaleString('en-PK', { timeZone: 'Asia/Karachi' })}</span> },
            { key: 'type', header: 'Movement', render: (r) => <span className="font-semibold text-slate-800">{r.movementType}</span> },
            { key: 'wh', header: 'Warehouse', render: (r) => r.warehouseName },
            { key: 'prod', header: 'Product', render: (r) => `${r.sku} · ${r.productName}` },
            { key: 'batch', header: 'Batch', render: (r) => <span className="font-mono-num">{r.batchNumber}</span> },
            { key: 'qty', header: 'Qty (+/-)', align: 'right', render: (r) => <span className={Number(r.qtyBaseUnits) >= 0 ? 'text-[#059669]' : 'text-red-700'}>{Number(r.qtyBaseUnits) >= 0 ? `+${formatNumber(r.qtyBaseUnits)}` : formatNumber(r.qtyBaseUnits)}</span> },
            { key: 'bal', header: 'Balance After', align: 'right', render: (r) => formatNumber(r.balanceAfter) },
          ]}
        />
      )}

      <Modal open={openAdj} title="Opening Stock / Inventory Adjustment" onClose={() => setOpenAdj(false)}>
        <form onSubmit={handleAdjust} className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <select required value={form.warehouseId} onChange={(e) => setForm({ ...form, warehouseId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Select Warehouse</option>
            {warehouses.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
          <select required value={form.productId} onChange={(e) => setForm({ ...form, productId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Select Product</option>
            {products.map((p) => <option key={p.id} value={p.id}>{p.sku} — {p.name}</option>)}
          </select>
          <select value={form.adjustmentType} onChange={(e) => setForm({ ...form, adjustmentType: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="OPENING">Opening Stock (+)</option>
            <option value="ADJUST_IN">Positive Adjustment (+)</option>
            <option value="ADJUST_OUT">Negative Adjustment (-)</option>
            <option value="MARK_DAMAGED">Move to Damaged Quarantine</option>
          </select>
          <input required placeholder="Batch Number" value={form.batchNumber} onChange={(e) => setForm({ ...form, batchNumber: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required type="number" step="1" placeholder="Quantity (Base Units)" value={form.qtyBaseUnits} onChange={(e) => setForm({ ...form, qtyBaseUnits: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input type="number" step="0.01" placeholder="Unit Cost (Rs.)" value={form.unitCostBase} onChange={(e) => setForm({ ...form, unitCostBase: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input type="date" placeholder="Expiry Date" value={form.expiryDate} onChange={(e) => setForm({ ...form, expiryDate: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required placeholder="Reason / Reconciliation Notes" value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <div className="sm:col-span-2 flex justify-end gap-2 mt-2">
            <button type="button" onClick={() => setOpenAdj(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Post Stock Entry</button>
          </div>
        </form>
      </Modal>
    </div>
  );
}

export function WarehousesView() {
  const { erpUser, companyBranches, can } = useAuth();
  const [warehouses, setWarehouses] = useState<any[]>([]);
  const [transfers, setTransfers] = useState<any[]>([]);
  const [products, setProducts] = useState<any[]>([]);
  const [openWh, setOpenWh] = useState(false);
  const [openTrf, setOpenTrf] = useState(false);
  const [msg, setMsg] = useState<{ text: string; type: 'error' | 'success' } | null>(null);
  const [whForm, setWhForm] = useState({ branchId: '', name: '', code: '', warehouseType: 'MAIN', address: '' });
  const [trfForm, setTrfForm] = useState({ sourceWarehouseId: '', destWarehouseId: '', productId: '', qtyBaseUnits: '', notes: '' });

  const load = async () => {
    try {
      const [w, t, p] = await Promise.all([
        apiFetch<any[]>('/api/v1/warehouses'),
        apiFetch<any[]>('/api/v1/inventory/transfers'),
        apiFetch<any[]>('/api/v1/products'),
      ]);
      setWarehouses(w);
      setTransfers(t);
      setProducts(p);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };
  useEffect(() => { load(); }, [erpUser?.companyId]);

  const handleCreateWh = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/warehouses', { method: 'POST', body: JSON.stringify(whForm) });
      setOpenWh(false);
      setMsg({ text: 'Warehouse created.', type: 'success' });
      load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleTransfer = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/inventory/transfers', { method: 'POST', body: JSON.stringify(trfForm) });
      setOpenTrf(false);
      setMsg({ text: 'Atomic inter-warehouse stock transfer completed.', type: 'success' });
      load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const whMap = new Map(warehouses.map((w) => [w.id, w.name]));

  return (
    <div>
      <PageHeader
        title="Warehouses & Inter-Warehouse Transfers"
        subtitle="Manage Main, Cold-Chain, Transit, and Quarantine warehouses with atomic stock transfers"
        primaryAction={can('warehouses', 'create') ? { label: 'New Warehouse', onClick: () => setOpenWh(true) } : undefined}
      />
      {msg && <FeedbackBanner message={msg.text} type={msg.type} onDismiss={() => setMsg(null)} />}

      <div className="flex justify-end mb-3">
        {can('inventory', 'create') && (
          <button type="button" onClick={() => setOpenTrf(true)} className="px-3.5 py-2 text-xs font-semibold text-white bg-[#059669] rounded-md hover:bg-[#047857]">
            Execute Stock Transfer
          </button>
        )}
      </div>

      <div className="mb-6">
        <DataTable
          rows={warehouses}
          columns={[
            { key: 'code', header: 'Code', render: (r) => <span className="font-mono-num">{r.code}</span> },
            { key: 'name', header: 'Warehouse Name', render: (r) => <span className="font-medium text-slate-900">{r.name}</span> },
            { key: 'type', header: 'Type', render: (r) => r.warehouseType },
            { key: 'addr', header: 'Address', render: (r) => r.address || '—' },
            { key: 'status', header: 'Status', render: (r) => <StatusText status={r.isActive ? 'ACTIVE' : 'INACTIVE'} /> },
          ]}
        />
      </div>

      <h3 className="text-xs font-semibold text-slate-800 mb-2">Warehouse Transfer History</h3>
      <DataTable
        rows={transfers}
        emptyMessage="No inter-warehouse transfers recorded yet."
        columns={[
          { key: 'num', header: 'Transfer #', render: (r) => <span className="font-mono-num font-medium">{r.transferNumber}</span> },
          { key: 'src', header: 'Source Warehouse', render: (r) => whMap.get(r.sourceWarehouseId) || r.sourceWarehouseId },
          { key: 'dst', header: 'Destination Warehouse', render: (r) => whMap.get(r.destWarehouseId) || r.destWarehouseId },
          { key: 'dt', header: 'Date', render: (r) => formatPKTDate(r.dispatchedAt) },
          { key: 'status', header: 'Status', render: (r) => <StatusText status={r.status} /> },
        ]}
      />

      <Modal open={openWh} title="Add Warehouse" onClose={() => setOpenWh(false)}>
        <form onSubmit={handleCreateWh} className="space-y-3 text-xs">
          <select required value={whForm.branchId} onChange={(e) => setWhForm({ ...whForm, branchId: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Select Branch</option>
            {companyBranches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
          <input required placeholder="Warehouse Name" value={whForm.name} onChange={(e) => setWhForm({ ...whForm, name: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md" />
          <input required placeholder="Code (e.g. WH-ISB-01)" value={whForm.code} onChange={(e) => setWhForm({ ...whForm, code: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md" />
          <select value={whForm.warehouseType} onChange={(e) => setWhForm({ ...whForm, warehouseType: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md">
            <option value="MAIN">Main Warehouse</option>
            <option value="COLD_CHAIN">Cold Chain</option>
            <option value="TRANSIT">Transit Hub</option>
            <option value="QUARANTINE">Quarantine / Returns</option>
          </select>
          <input placeholder="Address" value={whForm.address} onChange={(e) => setWhForm({ ...whForm, address: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md" />
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setOpenWh(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Create Warehouse</button>
          </div>
        </form>
      </Modal>

      <Modal open={openTrf} title="Execute Atomic Warehouse Transfer" onClose={() => setOpenTrf(false)}>
        <form onSubmit={handleTransfer} className="space-y-3 text-xs">
          <select required value={trfForm.sourceWarehouseId} onChange={(e) => setTrfForm({ ...trfForm, sourceWarehouseId: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Source Warehouse</option>
            {warehouses.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
          <select required value={trfForm.destWarehouseId} onChange={(e) => setTrfForm({ ...trfForm, destWarehouseId: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Destination Warehouse</option>
            {warehouses.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
          <select required value={trfForm.productId} onChange={(e) => setTrfForm({ ...trfForm, productId: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Select Product</option>
            {products.map((p) => <option key={p.id} value={p.id}>{p.sku} — {p.name}</option>)}
          </select>
          <input required type="number" placeholder="Quantity (Base Units)" value={trfForm.qtyBaseUnits} onChange={(e) => setTrfForm({ ...trfForm, qtyBaseUnits: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md" />
          <input placeholder="Transfer Notes" value={trfForm.notes} onChange={(e) => setTrfForm({ ...trfForm, notes: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md" />
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setOpenTrf(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Transfer Stock</button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
