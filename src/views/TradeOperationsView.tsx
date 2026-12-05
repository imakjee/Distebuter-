import React, { useEffect, useState } from 'react';
import { apiFetch } from '../lib/api.ts';
import { formatPKR, formatPKTDate } from '../lib/pk-validators.ts';
import { useAuth } from '../context/AuthContext.tsx';
import { DataTable, FeedbackBanner, Modal, PageHeader, StatusText } from '../components/ErpUi.tsx';
import { DistributorPortalView } from './DistributorPortalView.tsx';

export function PurchasesView() {
  const { erpUser, companyBranches, can } = useAuth();
  const [data, setData] = useState<{ purchases: any[]; goodsReceipts: any[] }>({ purchases: [], goodsReceipts: [] });
  const [suppliers, setSuppliers] = useState<any[]>([]);
  const [warehouses, setWarehouses] = useState<any[]>([]);
  const [products, setProducts] = useState<any[]>([]);
  const [units, setUnits] = useState<any[]>([]);
  const [openPo, setOpenPo] = useState(false);
  const [openSup, setOpenSup] = useState(false);
  const [grnTarget, setGrnTarget] = useState<any>(null);
  const [msg, setMsg] = useState<{ text: string; type: 'error' | 'success' } | null>(null);

  const [poForm, setPoForm] = useState({
    branchId: '',
    warehouseId: '',
    supplierId: '',
    orderDate: new Date().toISOString().slice(0, 10),
    productId: '',
    unitId: '',
    qty: '10',
    unitPrice: '',
  });
  const [supForm, setSupForm] = useState({ name: '', code: '', contactPerson: '', phone: '+92300', ntn: '', city: '' });
  const [grnForm, setGrnForm] = useState({
    supplierInvoiceNo: '',
    receivedDate: new Date().toISOString().slice(0, 10),
    batchNumber: '',
    expiryDate: '',
  });

  const load = async () => {
    try {
      const [pRes, supRes, whRes, prodRes, metaRes] = await Promise.all([
        apiFetch<any>('/api/v1/purchases'),
        apiFetch<any[]>('/api/v1/suppliers'),
        apiFetch<any[]>('/api/v1/warehouses'),
        apiFetch<any[]>('/api/v1/products'),
        apiFetch<any>('/api/v1/products/meta'),
      ]);
      setData(pRes);
      setSuppliers(supRes);
      setWarehouses(whRes);
      setProducts(prodRes);
      setUnits(metaRes.units || []);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };
  useEffect(() => { load(); }, [erpUser?.companyId]);

  const handleCreatePo = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/purchases', {
        method: 'POST',
        body: JSON.stringify({
          branchId: poForm.branchId,
          warehouseId: poForm.warehouseId,
          supplierId: poForm.supplierId,
          orderDate: poForm.orderDate,
          items: [{ productId: poForm.productId, unitId: poForm.unitId, qty: Number(poForm.qty), unitPrice: Number(poForm.unitPrice), gstRate: 18 }],
        }),
      });
      setOpenPo(false);
      setMsg({ text: 'Purchase Requisition created. Approve PO to proceed to GRN.', type: 'success' });
      load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleApprove = async (id: string) => {
    try {
      await apiFetch(`/api/v1/purchases/${id}/approve`, { method: 'POST' });
      setMsg({ text: 'Purchase Order approved and issued.', type: 'success' });
      load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleReceiveGrn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!grnTarget) return;
    try {
      await apiFetch(`/api/v1/purchases/${grnTarget.id}/receive`, {
        method: 'POST',
        body: JSON.stringify({ ...grnForm, expiryDate: grnForm.expiryDate || null }),
      });
      setGrnTarget(null);
      setMsg({ text: 'GRN posted: Batch stock added, ledger updated, and AP journal entry posted.', type: 'success' });
      load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleCreateSup = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/suppliers', { method: 'POST', body: JSON.stringify(supForm) });
      setOpenSup(false);
      setMsg({ text: 'Supplier registered.', type: 'success' });
      load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const supMap = new Map(suppliers.map((s) => [s.id, s.name]));

  return (
    <div>
      <PageHeader
        title="Procurement, Suppliers & Goods Receiving (GRN)"
        subtitle="Workflow: Purchase Requisition -> Approval -> PO -> Atomic GRN Stock-In -> AP Ledger"
        exportData={data.purchases}
        exportFilename="purchases"
        primaryAction={can('purchases', 'create') ? { label: 'New Purchase Requisition', onClick: () => setOpenPo(true) } : undefined}
      />
      {msg && <FeedbackBanner message={msg.text} type={msg.type} onDismiss={() => setMsg(null)} />}

      <div className="flex justify-end mb-3">
        {can('purchases', 'create') && (
          <button type="button" onClick={() => setOpenSup(true)} className="px-3 py-1.5 text-xs font-medium border border-slate-300 bg-white rounded-md hover:bg-slate-50">
            Register Supplier
          </button>
        )}
      </div>

      <div className="mb-6">
        <h3 className="text-xs font-semibold text-slate-800 mb-2">Purchase Orders & Requisitions</h3>
        <DataTable
          rows={data.purchases}
          searchPlaceholder="Search PO number..."
          searchFilter={(r, q) => r.poNumber.toLowerCase().includes(q)}
          columns={[
            { key: 'po', header: 'PO #', render: (r) => <span className="font-mono-num font-medium">{r.poNumber}</span> },
            { key: 'sup', header: 'Supplier', render: (r) => supMap.get(r.supplierId) || 'Supplier' },
            { key: 'dt', header: 'Order Date', render: (r) => formatPKTDate(r.orderDate) },
            { key: 'net', header: 'Net Total', align: 'right', render: (r) => formatPKR(r.netTotal) },
            { key: 'st', header: 'Status', render: (r) => <StatusText status={r.status} /> },
            {
              key: 'act',
              header: 'Workflow Action',
              render: (r) => (
                <div className="flex gap-2">
                  {r.status === 'REQUISITION' && can('purchases', 'approve') && (
                    <button type="button" onClick={() => handleApprove(r.id)} className="text-[#14532D] font-semibold hover:underline">
                      Approve PO
                    </button>
                  )}
                  {r.status === 'PO_ISSUED' && can('purchases', 'create') && (
                    <button type="button" onClick={() => setGrnTarget(r)} className="text-[#059669] font-semibold hover:underline">
                      Post GRN
                    </button>
                  )}
                </div>
              ),
            },
          ]}
        />
      </div>

      <h3 className="text-xs font-semibold text-slate-800 mb-2">Suppliers & Payables</h3>
      <DataTable
        rows={suppliers}
        columns={[
          { key: 'code', header: 'Code', render: (r) => <span className="font-mono-num">{r.code}</span> },
          { key: 'name', header: 'Supplier Name', render: (r) => <span className="font-medium">{r.name}</span> },
          { key: 'city', header: 'City', render: (r) => r.city },
          { key: 'phone', header: 'Phone', render: (r) => <span className="font-mono-num">{r.phone}</span> },
          { key: 'bal', header: 'Payable Balance', align: 'right', render: (r) => formatPKR(r.currentBalance) },
        ]}
      />

      <Modal open={openPo} title="Create Purchase Requisition" onClose={() => setOpenPo(false)}>
        <form onSubmit={handleCreatePo} className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <select required value={poForm.branchId} onChange={(e) => setPoForm({ ...poForm, branchId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Select Branch</option>
            {companyBranches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
          <select required value={poForm.warehouseId} onChange={(e) => setPoForm({ ...poForm, warehouseId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Destination Warehouse</option>
            {warehouses.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
          <select required value={poForm.supplierId} onChange={(e) => setPoForm({ ...poForm, supplierId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Select Supplier</option>
            {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
          <input required type="date" value={poForm.orderDate} onChange={(e) => setPoForm({ ...poForm, orderDate: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <select required value={poForm.productId} onChange={(e) => setPoForm({ ...poForm, productId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Select Product</option>
            {products.map((p) => <option key={p.id} value={p.id}>{p.sku} — {p.name}</option>)}
          </select>
          <select required value={poForm.unitId} onChange={(e) => setPoForm({ ...poForm, unitId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Order Unit</option>
            {units.map((u) => <option key={u.id} value={u.id}>{u.name} ({u.shortCode})</option>)}
          </select>
          <input required type="number" step="1" placeholder="Order Quantity" value={poForm.qty} onChange={(e) => setPoForm({ ...poForm, qty: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required type="number" step="0.01" placeholder="Unit Price (Rs.)" value={poForm.unitPrice} onChange={(e) => setPoForm({ ...poForm, unitPrice: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <div className="sm:col-span-2 flex justify-end gap-2 mt-2">
            <button type="button" onClick={() => setOpenPo(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Create Requisition</button>
          </div>
        </form>
      </Modal>

      <Modal open={!!grnTarget} title={`Post Goods Receiving Note (${grnTarget?.poNumber || ''})`} onClose={() => setGrnTarget(null)}>
        <form onSubmit={handleReceiveGrn} className="space-y-3 text-xs">
          <input required placeholder="Supplier Invoice No." value={grnForm.supplierInvoiceNo} onChange={(e) => setGrnForm({ ...grnForm, supplierInvoiceNo: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md" />
          <input required type="date" value={grnForm.receivedDate} onChange={(e) => setGrnForm({ ...grnForm, receivedDate: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md" />
          <input required placeholder="Batch / Lot Number (e.g. BATCH-2612)" value={grnForm.batchNumber} onChange={(e) => setGrnForm({ ...grnForm, batchNumber: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md" />
          <input type="date" placeholder="Batch Expiry Date" value={grnForm.expiryDate} onChange={(e) => setGrnForm({ ...grnForm, expiryDate: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md" />
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setGrnTarget(null)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Receive Goods & Update Stock</button>
          </div>
        </form>
      </Modal>

      <Modal open={openSup} title="Register Supplier" onClose={() => setOpenSup(false)}>
        <form onSubmit={handleCreateSup} className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <input required placeholder="Supplier Business Name" value={supForm.name} onChange={(e) => setSupForm({ ...supForm, name: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required placeholder="Code (e.g. SUP-003)" value={supForm.code} onChange={(e) => setSupForm({ ...supForm, code: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input placeholder="Contact Person" value={supForm.contactPerson} onChange={(e) => setSupForm({ ...supForm, contactPerson: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required placeholder="Phone (+923XXXXXXXXX)" value={supForm.phone} onChange={(e) => setSupForm({ ...supForm, phone: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input placeholder="NTN (1234567-8)" value={supForm.ntn} onChange={(e) => setSupForm({ ...supForm, ntn: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required placeholder="City" value={supForm.city} onChange={(e) => setSupForm({ ...supForm, city: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <div className="sm:col-span-2 flex justify-end gap-2">
            <button type="button" onClick={() => setOpenSup(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Save Supplier</button>
          </div>
        </form>
      </Modal>
    </div>
  );
}

export function DistributorsView() {
  const { erpUser, companyBranches, can } = useAuth();
  const [tab, setTab] = useState<'directory' | 'portal'>('directory');
  const [rows, setRows] = useState<any[]>([]);
  const [selectedDistId, setSelectedDistId] = useState('');
  const [open, setOpen] = useState(false);
  const [msg, setMsg] = useState<{ text: string; type: 'error' | 'success' } | null>(null);
  const [form, setForm] = useState({
    branchId: '',
    code: '',
    businessName: '',
    ownerName: '',
    distributorType: 'REGIONAL',
    cnic: '',
    ntn: '',
    phone: '',
    city: '',
    creditLimit: '500000',
    openingBalance: '0',
  });

  const load = async () => {
    try {
      const d = await apiFetch<any[]>('/api/v1/distributors');
      setRows(d);
      if (d.length > 0 && !selectedDistId) setSelectedDistId(d[0].id);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };
  useEffect(() => { load(); }, [erpUser?.companyId]);

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/distributors', { method: 'POST', body: JSON.stringify(form) });
      setOpen(false);
      setMsg({ text: 'Distributor registered successfully.', type: 'success' });
      load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  return (
    <div>
      <PageHeader
        title="Distributors & Self-Service Portal"
        subtitle="CNIC/NTN compliance, credit limits, account ledgers, and scoped Distributor Portal"
        exportData={rows}
        exportFilename="distributors"
        primaryAction={can('distributors', 'create') ? { label: 'Register Distributor', onClick: () => setOpen(true) } : undefined}
      />
      {msg && <FeedbackBanner message={msg.text} type={msg.type} onDismiss={() => setMsg(null)} />}

      <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-md w-fit mb-4">
        <button type="button" onClick={() => setTab('directory')} className={`px-3 py-1.5 text-xs font-medium rounded ${tab === 'directory' ? 'bg-[#14532D] text-white' : 'text-slate-600'}`}>
          Distributor Directory
        </button>
        <button type="button" onClick={() => setTab('portal')} className={`px-3 py-1.5 text-xs font-medium rounded ${tab === 'portal' ? 'bg-[#14532D] text-white' : 'text-slate-600'}`}>
          Distributor Portal Workspace
        </button>
      </div>

      {tab === 'directory' ? (
        <DataTable
          rows={rows}
          searchPlaceholder="Search distributor, CNIC, city..."
          searchFilter={(r, q) => r.businessName.toLowerCase().includes(q) || r.city.toLowerCase().includes(q) || r.cnic.includes(q)}
          columns={[
            { key: 'code', header: 'Code', render: (r) => <span className="font-mono-num">{r.code}</span> },
            { key: 'name', header: 'Business & Owner', render: (r) => <div><div className="font-medium text-slate-900">{r.businessName}</div><div className="text-[11px] text-slate-500">{r.ownerName} · {r.city}</div></div> },
            { key: 'cnic', header: 'CNIC / NTN', render: (r) => <span className="font-mono-num">{r.cnic} · {r.ntn || '—'}</span> },
            { key: 'limit', header: 'Credit Limit', align: 'right', render: (r) => formatPKR(r.creditLimit) },
            {
              key: 'bal',
              header: 'Outstanding',
              align: 'right',
              render: (r) => {
                const over = Number(r.currentBalance) >= Number(r.creditLimit) * 0.85;
                return <span className={over ? 'text-red-700 font-semibold' : 'font-semibold'}>{formatPKR(r.currentBalance)}</span>;
              },
            },
            { key: 'st', header: 'Status', render: (r) => <StatusText status={r.status} /> },
          ]}
        />
      ) : (
        <DistributorPortalView initialDistributorId={selectedDistId} embedded />
      )}

      <Modal open={open} title="Register Distributor" onClose={() => setOpen(false)}>
        <form onSubmit={handleRegister} className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <select required value={form.branchId} onChange={(e) => setForm({ ...form, branchId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Assigned Branch</option>
            {companyBranches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
          <input required placeholder="Code (e.g. DST-FSD-01)" value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required placeholder="Business Name" value={form.businessName} onChange={(e) => setForm({ ...form, businessName: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required placeholder="Owner Name" value={form.ownerName} onChange={(e) => setForm({ ...form, ownerName: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required placeholder="CNIC (35202-1234567-1)" value={form.cnic} onChange={(e) => setForm({ ...form, cnic: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input placeholder="NTN (1234567-8)" value={form.ntn} onChange={(e) => setForm({ ...form, ntn: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required placeholder="Mobile (+923001234567)" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required placeholder="City" value={form.city} onChange={(e) => setForm({ ...form, city: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required type="number" placeholder="Credit Limit (Rs.)" value={form.creditLimit} onChange={(e) => setForm({ ...form, creditLimit: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input type="number" placeholder="Opening Balance (Rs.)" value={form.openingBalance} onChange={(e) => setForm({ ...form, openingBalance: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <div className="sm:col-span-2 flex justify-end gap-2 mt-2">
            <button type="button" onClick={() => setOpen(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Save Distributor</button>
          </div>
        </form>
      </Modal>
    </div>
  );
}

export function CustomersView() {
  const { erpUser, companyBranches, can } = useAuth();
  const [rows, setRows] = useState<any[]>([]);
  const [open, setOpen] = useState(false);
  const [msg, setMsg] = useState<{ text: string; type: 'error' | 'success' } | null>(null);
  const [form, setForm] = useState({
    branchId: '',
    code: '',
    shopName: '',
    ownerName: '',
    phone: '',
    customerCategory: 'RETAILER',
    city: '',
    creditLimit: '100000',
  });

  const load = () => apiFetch<any[]>('/api/v1/customers').then(setRows).catch((e) => setMsg({ text: e.message, type: 'error' }));
  useEffect(() => { load(); }, [erpUser?.companyId]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/customers', { method: 'POST', body: JSON.stringify(form) });
      setOpen(false);
      setMsg({ text: 'Customer / Retailer registered.', type: 'success' });
      load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  return (
    <div>
      <PageHeader
        title="Customers & Retailers"
        subtitle="Shop directory, classifications, credit limits, and outstanding balances"
        exportData={rows}
        exportFilename="customers"
        primaryAction={can('customers', 'create') ? { label: 'Register Customer', onClick: () => setOpen(true) } : undefined}
      />
      {msg && <FeedbackBanner message={msg.text} type={msg.type} onDismiss={() => setMsg(null)} />}
      <DataTable
        rows={rows}
        searchPlaceholder="Search shop, owner, city..."
        searchFilter={(r, q) => r.shopName.toLowerCase().includes(q) || r.city.toLowerCase().includes(q)}
        columns={[
          { key: 'code', header: 'Code', render: (r) => <span className="font-mono-num">{r.code}</span> },
          { key: 'shop', header: 'Shop & Owner', render: (r) => <div><div className="font-medium text-slate-900">{r.shopName}</div><div className="text-[11px] text-slate-500">{r.ownerName}</div></div> },
          { key: 'cat', header: 'Category', render: (r) => r.customerCategory },
          { key: 'loc', header: 'City', render: (r) => r.city },
          { key: 'phone', header: 'Mobile', render: (r) => <span className="font-mono-num">{r.phone}</span> },
          { key: 'limit', header: 'Credit Limit', align: 'right', render: (r) => formatPKR(r.creditLimit) },
          { key: 'bal', header: 'Outstanding', align: 'right', render: (r) => formatPKR(r.currentBalance) },
        ]}
      />
      <Modal open={open} title="Register Customer / Retailer" onClose={() => setOpen(false)}>
        <form onSubmit={handleCreate} className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <select required value={form.branchId} onChange={(e) => setForm({ ...form, branchId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Assigned Branch</option>
            {companyBranches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
          <input required placeholder="Code (e.g. RET-LHE-105)" value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required placeholder="Shop Name" value={form.shopName} onChange={(e) => setForm({ ...form, shopName: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required placeholder="Owner Name" value={form.ownerName} onChange={(e) => setForm({ ...form, ownerName: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required placeholder="Mobile (+923XXXXXXXXX)" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <select value={form.customerCategory} onChange={(e) => setForm({ ...form, customerCategory: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="RETAILER">Retailer</option>
            <option value="WHOLESALER">Wholesaler</option>
            <option value="PHARMACY">Pharmacy</option>
            <option value="SUPERMARKET">Supermarket</option>
            <option value="KEY_ACCOUNT">Key Account</option>
          </select>
          <input required placeholder="City" value={form.city} onChange={(e) => setForm({ ...form, city: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required type="number" placeholder="Credit Limit (Rs.)" value={form.creditLimit} onChange={(e) => setForm({ ...form, creditLimit: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <div className="sm:col-span-2 flex justify-end gap-2 mt-2">
            <button type="button" onClick={() => setOpen(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Save Customer</button>
          </div>
        </form>
      </Modal>
    </div>
  );
}

export function SalesView() {
  const { erpUser, companyBranches, can } = useAuth();
  const [data, setData] = useState<{ orders: any[]; invoices: any[]; challans: any[]; receipts: any[] }>({ orders: [], invoices: [], challans: [], receipts: [] });
  const [distributors, setDistributors] = useState<any[]>([]);
  const [customers, setCustomers] = useState<any[]>([]);
  const [warehouses, setWarehouses] = useState<any[]>([]);
  const [products, setProducts] = useState<any[]>([]);
  const [units, setUnits] = useState<any[]>([]);
  const [accounts, setAccounts] = useState<any[]>([]);
  const [tab, setTab] = useState<'orders' | 'invoices' | 'receipts'>('orders');
  const [openOrder, setOpenOrder] = useState(false);
  const [openRec, setOpenRec] = useState(false);
  const [schemePreview, setSchemePreview] = useState<any>(null);
  const [msg, setMsg] = useState<{ text: string; type: 'error' | 'success' } | null>(null);

  const [orderForm, setOrderForm] = useState({
    branchId: '',
    warehouseId: '',
    partyType: 'DISTRIBUTOR',
    distributorId: '',
    customerId: '',
    saleType: 'CREDIT',
    orderDate: new Date().toISOString().slice(0, 10),
    productId: '',
    unitId: '',
    qty: '1',
    unitPrice: '',
  });
  const [recForm, setRecForm] = useState({
    distributorId: '',
    customerId: '',
    salesInvoiceId: '',
    accountId: '',
    paymentMethod: 'BANK_TRANSFER',
    amount: '',
    receiptDate: new Date().toISOString().slice(0, 10),
    referenceNo: '',
  });

  const load = async () => {
    try {
      const [sRes, dRes, cRes, wRes, pRes, mRes, accRes] = await Promise.all([
        apiFetch<any>('/api/v1/sales'),
        apiFetch<any[]>('/api/v1/distributors'),
        apiFetch<any[]>('/api/v1/customers'),
        apiFetch<any[]>('/api/v1/warehouses'),
        apiFetch<any[]>('/api/v1/products'),
        apiFetch<any>('/api/v1/products/meta'),
        apiFetch<any>('/api/v1/accounting/overview'),
      ]);
      setData(sRes);
      setDistributors(dRes);
      setCustomers(cRes);
      setWarehouses(wRes);
      setProducts(pRes);
      setUnits(mRes.units || []);
      setAccounts((accRes.accounts || []).filter((a: any) => a.subType === 'CASH' || a.subType === 'BANK'));
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };
  useEffect(() => { load(); }, [erpUser?.companyId]);

  const handlePreviewSchemes = async () => {
    if (!orderForm.branchId || !orderForm.productId || !orderForm.unitId || !orderForm.qty || !orderForm.unitPrice) {
      setMsg({ text: 'Select branch, product, unit, quantity, and price to preview eligible schemes.', type: 'error' });
      return;
    }
    try {
      const preview = await apiFetch('/api/v1/schemes/preview', {
        method: 'POST',
        body: JSON.stringify({
          branchId: orderForm.branchId,
          distributorId: orderForm.partyType === 'DISTRIBUTOR' ? orderForm.distributorId || null : null,
          customerId: orderForm.partyType === 'CUSTOMER' ? orderForm.customerId || null : null,
          orderDate: orderForm.orderDate,
          items: [{ productId: orderForm.productId, unitId: orderForm.unitId, qty: Number(orderForm.qty), unitPrice: Number(orderForm.unitPrice), gstRate: 18 }],
        }),
      });
      setSchemePreview(preview);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleCreateOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/sales-orders', {
        method: 'POST',
        body: JSON.stringify({
          branchId: orderForm.branchId,
          warehouseId: orderForm.warehouseId,
          distributorId: orderForm.partyType === 'DISTRIBUTOR' ? orderForm.distributorId : null,
          customerId: orderForm.partyType === 'CUSTOMER' ? orderForm.customerId : null,
          saleType: orderForm.saleType,
          orderDate: orderForm.orderDate,
          items: [{ productId: orderForm.productId, unitId: orderForm.unitId, qty: Number(orderForm.qty), unitPrice: Number(orderForm.unitPrice), gstRate: 18 }],
        }),
      });
      setOpenOrder(false);
      setSchemePreview(null);
      setMsg({ text: 'Sales Order created with automatic Trade Schemes & queued for Approval.', type: 'success' });
      load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleApproveInvoice = async (orderId: string) => {
    try {
      await apiFetch(`/api/v1/sales-orders/${orderId}/approve-invoice`, { method: 'POST' });
      setMsg({ text: 'Order approved: Credit limit verified, FEFO batch stock deducted, Invoice & Challan generated, and Double-Entry GL posted.', type: 'success' });
      load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleReceipt = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/receipts', {
        method: 'POST',
        body: JSON.stringify({
          ...recForm,
          distributorId: recForm.distributorId || null,
          customerId: recForm.customerId || null,
          salesInvoiceId: recForm.salesInvoiceId || null,
        }),
      });
      setOpenRec(false);
      setMsg({ text: 'Recovery receipt posted: Party balance reduced and Cash/Bank AR journal entry recorded.', type: 'success' });
      load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const distMap = new Map(distributors.map((d) => [d.id, d.businessName]));
  const custMap = new Map(customers.map((c) => [c.id, c.shopName]));

  return (
    <div>
      <PageHeader
        title="Sales Orders, Invoices & Recovery"
        subtitle="Credit-limit validated order-to-cash flow with FEFO stock deduction and FBR-ready invoicing"
        exportData={tab === 'orders' ? data.orders : tab === 'invoices' ? data.invoices : data.receipts}
        exportFilename={`sales_${tab}`}
        onPrint
        primaryAction={can('sales', 'create') ? { label: 'Create Sales Order', onClick: () => setOpenOrder(true) } : undefined}
      />
      {msg && <FeedbackBanner message={msg.text} type={msg.type} onDismiss={() => setMsg(null)} />}

      <div className="flex flex-wrap items-center justify-between gap-3 mb-4 no-print">
        <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-md">
          <button type="button" onClick={() => setTab('orders')} className={`px-3 py-1.5 text-xs font-medium rounded ${tab === 'orders' ? 'bg-[#14532D] text-white' : 'text-slate-600'}`}>Sales Orders ({data.orders.length})</button>
          <button type="button" onClick={() => setTab('invoices')} className={`px-3 py-1.5 text-xs font-medium rounded ${tab === 'invoices' ? 'bg-[#14532D] text-white' : 'text-slate-600'}`}>Posted Invoices ({data.invoices.length})</button>
          <button type="button" onClick={() => setTab('receipts')} className={`px-3 py-1.5 text-xs font-medium rounded ${tab === 'receipts' ? 'bg-[#14532D] text-white' : 'text-slate-600'}`}>Receipts ({data.receipts.length})</button>
        </div>
        {can('sales', 'create') && (
          <button type="button" onClick={() => setOpenRec(true)} className="px-3.5 py-2 text-xs font-semibold text-white bg-[#059669] rounded-md hover:bg-[#047857]">
            Record Payment Recovery
          </button>
        )}
      </div>

      {tab === 'orders' && (
        <DataTable
          rows={data.orders}
          columns={[
            { key: 'num', header: 'Order #', render: (r) => <span className="font-mono-num font-medium">{r.orderNumber}</span> },
            { key: 'src', header: 'Source', render: (r) => r.orderSource.replace(/_/g, ' ') },
            { key: 'party', header: 'Distributor / Customer', render: (r) => (r.distributorId ? distMap.get(r.distributorId) : custMap.get(r.customerId)) || '—' },
            { key: 'dt', header: 'Date', render: (r) => formatPKTDate(r.orderDate) },
            {
              key: 'sch',
              header: 'Scheme Benefit',
              render: (r) =>
                Array.isArray(r.schemeAppliedSummary) && r.schemeAppliedSummary.length > 0 ? (
                  <div className="text-[11px] text-[#059669]">
                    {r.schemeAppliedSummary.map((s: any) => `${s.schemeCode}${s.freeQty > 0 ? ` (+${s.freeQty} free)` : ''}`).join(', ')}
                  </div>
                ) : (
                  <span className="text-slate-400">—</span>
                ),
            },
            { key: 'net', header: 'Net Total', align: 'right', render: (r) => formatPKR(r.netTotal) },
            { key: 'st', header: 'Status', render: (r) => <StatusText status={r.status} /> },
            {
              key: 'act',
              header: 'Action',
              render: (r) =>
                r.status === 'PENDING_APPROVAL' && can('sales', 'approve') ? (
                  <button type="button" onClick={() => handleApproveInvoice(r.id)} className="text-[#14532D] font-semibold hover:underline">
                    Approve & Invoice
                  </button>
                ) : (
                  <span className="text-slate-400">—</span>
                ),
            },
          ]}
        />
      )}

      {tab === 'invoices' && (
        <DataTable
          rows={data.invoices}
          columns={[
            { key: 'num', header: 'Invoice #', render: (r) => <span className="font-mono-num font-medium">{r.invoiceNumber}</span> },
            { key: 'fbr', header: 'FBR Ref', render: (r) => <span className="font-mono-num text-slate-600">{r.fbrInvoiceNumber || '—'}</span> },
            { key: 'party', header: 'Party', render: (r) => (r.distributorId ? distMap.get(r.distributorId) : custMap.get(r.customerId)) || '—' },
            { key: 'sch', header: 'Scheme Exp.', align: 'right', render: (r) => Number(r.schemeExpenseTotal || 0) > 0 ? <span className="text-amber-700">{formatPKR(r.schemeExpenseTotal)}</span> : '—' },
            { key: 'net', header: 'Invoice Total', align: 'right', render: (r) => formatPKR(r.netTotal) },
            { key: 'paid', header: 'Paid', align: 'right', render: (r) => formatPKR(r.paidAmount) },
            { key: 'pst', header: 'Payment', render: (r) => <StatusText status={r.paymentStatus} /> },
          ]}
        />
      )}

      {tab === 'receipts' && (
        <DataTable
          rows={data.receipts}
          columns={[
            { key: 'num', header: 'Receipt #', render: (r) => <span className="font-mono-num font-medium">{r.receiptNumber}</span> },
            { key: 'party', header: 'Received From', render: (r) => (r.distributorId ? distMap.get(r.distributorId) : custMap.get(r.customerId)) || '—' },
            { key: 'mth', header: 'Method', render: (r) => r.paymentMethod },
            { key: 'dt', header: 'Date', render: (r) => formatPKTDate(r.receiptDate) },
            { key: 'amt', header: 'Amount', align: 'right', render: (r) => <span className="text-[#059669] font-semibold">{formatPKR(r.amount)}</span> },
          ]}
        />
      )}

      <Modal open={openOrder} title="Create Sales Order" onClose={() => setOpenOrder(false)}>
        <form onSubmit={handleCreateOrder} className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <select required value={orderForm.branchId} onChange={(e) => setOrderForm({ ...orderForm, branchId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Select Branch</option>
            {companyBranches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
          <select required value={orderForm.warehouseId} onChange={(e) => setOrderForm({ ...orderForm, warehouseId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Dispatch Warehouse</option>
            {warehouses.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
          <select value={orderForm.partyType} onChange={(e) => setOrderForm({ ...orderForm, partyType: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="DISTRIBUTOR">Distributor</option>
            <option value="CUSTOMER">Retailer / Customer</option>
          </select>
          {orderForm.partyType === 'DISTRIBUTOR' ? (
            <select required value={orderForm.distributorId} onChange={(e) => setOrderForm({ ...orderForm, distributorId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
              <option value="">Select Distributor</option>
              {distributors.map((d) => <option key={d.id} value={d.id}>{d.businessName}</option>)}
            </select>
          ) : (
            <select required value={orderForm.customerId} onChange={(e) => setOrderForm({ ...orderForm, customerId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
              <option value="">Select Customer</option>
              {customers.map((c) => <option key={c.id} value={c.id}>{c.shopName}</option>)}
            </select>
          )}
          <select value={orderForm.saleType} onChange={(e) => setOrderForm({ ...orderForm, saleType: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="CREDIT">Credit Sale (Checks Limit)</option>
            <option value="CASH">Cash Sale</option>
          </select>
          <input required type="date" value={orderForm.orderDate} onChange={(e) => setOrderForm({ ...orderForm, orderDate: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <select required value={orderForm.productId} onChange={(e) => setOrderForm({ ...orderForm, productId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Select Product</option>
            {products.map((p) => <option key={p.id} value={p.id}>{p.sku} — {p.name}</option>)}
          </select>
          <select required value={orderForm.unitId} onChange={(e) => setOrderForm({ ...orderForm, unitId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Unit</option>
            {units.map((u) => <option key={u.id} value={u.id}>{u.name} ({u.shortCode})</option>)}
          </select>
          <input required type="number" step="1" placeholder="Qty" value={orderForm.qty} onChange={(e) => { setOrderForm({ ...orderForm, qty: e.target.value }); setSchemePreview(null); }} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required type="number" step="0.01" placeholder="Unit Price (Rs.)" value={orderForm.unitPrice} onChange={(e) => { setOrderForm({ ...orderForm, unitPrice: e.target.value }); setSchemePreview(null); }} className="px-3 py-2 border border-slate-300 rounded-md" />
          {schemePreview && (
            <div className="sm:col-span-2 p-3 bg-emerald-50 border border-emerald-200 rounded-md text-xs space-y-1">
              <div className="font-semibold text-emerald-900">
                Auto-Scheme Preview: {schemePreview.summary?.length ? schemePreview.summary.map((s: any) => s.schemeCode).join(', ') : 'No eligible active schemes'}
              </div>
              <div className="flex flex-wrap gap-4 text-emerald-800">
                <span>Scheme Discount: <strong>{formatPKR(schemePreview.schemeDiscountTotal)}</strong></span>
                <span>Free Goods: <strong>{schemePreview.totalFreeQty} Base Units</strong></span>
                <span>Projected Net Total: <strong>{formatPKR(schemePreview.netTotal)}</strong></span>
              </div>
            </div>
          )}
          <div className="sm:col-span-2 flex justify-between items-center gap-2 mt-2">
            <button type="button" onClick={handlePreviewSchemes} className="px-3 py-2 border border-[#059669] text-[#059669] font-medium rounded-md hover:bg-emerald-50">
              Preview Eligible Schemes
            </button>
            <div className="flex gap-2">
              <button type="button" onClick={() => { setOpenOrder(false); setSchemePreview(null); }} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
              <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Submit Sales Order</button>
            </div>
          </div>
        </form>
      </Modal>

      <Modal open={openRec} title="Record Payment Recovery (Receipt Voucher)" onClose={() => setOpenRec(false)}>
        <form onSubmit={handleReceipt} className="space-y-3 text-xs">
          <select value={recForm.distributorId} onChange={(e) => setRecForm({ ...recForm, distributorId: e.target.value, customerId: '' })} className="w-full px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Select Distributor (or leave blank for Customer)</option>
            {distributors.map((d) => <option key={d.id} value={d.id}>{d.businessName} (Bal: {formatPKR(d.currentBalance)})</option>)}
          </select>
          <select value={recForm.customerId} onChange={(e) => setRecForm({ ...recForm, customerId: e.target.value, distributorId: '' })} className="w-full px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Or Select Customer</option>
            {customers.map((c) => <option key={c.id} value={c.id}>{c.shopName} (Bal: {formatPKR(c.currentBalance)})</option>)}
          </select>
          <select required value={recForm.accountId} onChange={(e) => setRecForm({ ...recForm, accountId: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Deposit To Cash / Bank Account</option>
            {accounts.map((a) => <option key={a.id} value={a.id}>{a.accountCode} — {a.accountName}</option>)}
          </select>
          <input required type="number" step="0.01" placeholder="Amount (Rs.)" value={recForm.amount} onChange={(e) => setRecForm({ ...recForm, amount: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md" />
          <input required type="date" value={recForm.receiptDate} onChange={(e) => setRecForm({ ...recForm, receiptDate: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md" />
          <input placeholder="Cheque / IBFT Reference" value={recForm.referenceNo} onChange={(e) => setRecForm({ ...recForm, referenceNo: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md" />
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setOpenRec(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Post Receipt</button>
          </div>
        </form>
      </Modal>
    </div>
  );
}

export function ReturnsView() {
  const { erpUser, companyBranches, can } = useAuth();
  const [rows, setRows] = useState<any[]>([]);
  const [balances, setBalances] = useState<any[]>([]);
  const [distributors, setDistributors] = useState<any[]>([]);
  const [open, setOpen] = useState(false);
  const [msg, setMsg] = useState<{ text: string; type: 'error' | 'success' } | null>(null);
  const [form, setForm] = useState({
    branchId: '',
    warehouseId: '',
    returnType: 'SALES_RETURN',
    disposition: 'RESTOCK_AVAILABLE',
    distributorId: '',
    productId: '',
    batchId: '',
    qtyBaseUnits: '10',
    unitAmount: '650',
    reason: '',
  });

  const load = async () => {
    try {
      const [r, b, d] = await Promise.all([
        apiFetch<any[]>('/api/v1/returns'),
        apiFetch<any[]>('/api/v1/inventory/balances'),
        apiFetch<any[]>('/api/v1/distributors'),
      ]);
      setRows(r);
      setBalances(b);
      setDistributors(d);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };
  useEffect(() => { load(); }, [erpUser?.companyId]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const matchedBal = balances.find((b) => b.batchId === form.batchId);
      await apiFetch('/api/v1/returns', {
        method: 'POST',
        body: JSON.stringify({
          ...form,
          warehouseId: matchedBal?.warehouseId || form.warehouseId,
          productId: matchedBal?.productId || form.productId,
          distributorId: form.distributorId || null,
        }),
      });
      setOpen(false);
      setMsg({ text: 'Return claim submitted for approval.', type: 'success' });
      load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleApprove = async (id: string) => {
    try {
      await apiFetch(`/api/v1/returns/${id}/approve`, { method: 'POST' });
      setMsg({ text: 'Return approved: Stock routed per disposition, Credit/Debit Note issued, and GL adjusted.', type: 'success' });
      load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  return (
    <div>
      <PageHeader
        title="Returns & Claims Management"
        subtitle="Sales returns, purchase returns, damaged/expired claims with Credit/Debit Notes & quarantine routing"
        exportData={rows}
        exportFilename="returns"
        primaryAction={can('returns', 'create') ? { label: 'Log Return / Claim', onClick: () => setOpen(true) } : undefined}
      />
      {msg && <FeedbackBanner message={msg.text} type={msg.type} onDismiss={() => setMsg(null)} />}
      <DataTable
        rows={rows}
        columns={[
          { key: 'num', header: 'Return #', render: (r) => <span className="font-mono-num font-medium">{r.returnNumber}</span> },
          { key: 'type', header: 'Type', render: (r) => r.returnType.replace(/_/g, ' ') },
          { key: 'disp', header: 'Disposition', render: (r) => r.disposition.replace(/_/g, ' ') },
          { key: 'note', header: 'CN/DN #', render: (r) => <span className="font-mono-num">{r.noteNumber || 'Pending'}</span> },
          { key: 'tot', header: 'Amount', align: 'right', render: (r) => formatPKR(r.totalAmount) },
          { key: 'st', header: 'Status', render: (r) => <StatusText status={r.status} /> },
          {
            key: 'act',
            header: 'Action',
            render: (r) =>
              r.status === 'PENDING' && can('returns', 'approve') ? (
                <button type="button" onClick={() => handleApprove(r.id)} className="text-[#14532D] font-semibold hover:underline">
                  Approve & Post
                </button>
              ) : (
                <span className="text-slate-400">—</span>
              ),
          },
        ]}
      />
      <Modal open={open} title="Submit Return / Damage Claim" onClose={() => setOpen(false)}>
        <form onSubmit={handleSubmit} className="space-y-3 text-xs">
          <select required value={form.branchId} onChange={(e) => setForm({ ...form, branchId: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Select Branch</option>
            {companyBranches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
          <select value={form.returnType} onChange={(e) => setForm({ ...form, returnType: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md">
            <option value="SALES_RETURN">Sales Return</option>
            <option value="DISTRIBUTOR_RETURN">Distributor Return</option>
            <option value="DAMAGED_CLAIM">Damaged Goods Claim</option>
            <option value="EXPIRED_CLAIM">Expired Goods Claim</option>
            <option value="SHORT_SUPPLY">Short Supply Claim</option>
          </select>
          <select value={form.disposition} onChange={(e) => setForm({ ...form, disposition: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md">
            <option value="RESTOCK_AVAILABLE">Restock as Sellable Inventory</option>
            <option value="QUARANTINE_DAMAGED">Route to Damaged Quarantine</option>
            <option value="EXPIRED_SCRAP">Route to Expired Scrap</option>
          </select>
          <select value={form.distributorId} onChange={(e) => setForm({ ...form, distributorId: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Select Distributor (Optional)</option>
            {distributors.map((d) => <option key={d.id} value={d.id}>{d.businessName}</option>)}
          </select>
          <select required value={form.batchId} onChange={(e) => setForm({ ...form, batchId: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Select Product & Batch</option>
            {balances.map((b) => <option key={b.batchId} value={b.batchId}>{b.sku} — {b.productName} ({b.batchNumber})</option>)}
          </select>
          <div className="grid grid-cols-2 gap-3">
            <input required type="number" placeholder="Qty (Base Units)" value={form.qtyBaseUnits} onChange={(e) => setForm({ ...form, qtyBaseUnits: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
            <input required type="number" step="0.01" placeholder="Unit Value (Rs.)" value={form.unitAmount} onChange={(e) => setForm({ ...form, unitAmount: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          </div>
          <input required placeholder="Claim / Return Reason" value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md" />
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setOpen(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Submit Claim</button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
