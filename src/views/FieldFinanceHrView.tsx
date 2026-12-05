import React, { useEffect, useState } from 'react';
import { apiFetch } from '../lib/api.ts';
import { formatPKR, formatPKTDate } from '../lib/pk-validators.ts';
import { useAuth } from '../context/AuthContext.tsx';
import { DataTable, FeedbackBanner, Modal, PageHeader, StatTile, StatusText } from '../components/ErpUi.tsx';

export function SalesmenRoutesView({ mode }: { mode: 'salesmen' | 'routes' }) {
  const { erpUser, companyBranches, can } = useAuth();
  const [salesmen, setSalesmen] = useState<any[]>([]);
  const [routesData, setRoutesData] = useState<{ routes: any[]; visits: any[] }>({ routes: [], visits: [] });
  const [customers, setCustomers] = useState<any[]>([]);
  const [syncPreview, setSyncPreview] = useState<any>(null);
  const [syncLogs, setSyncLogs] = useState<any[]>([]);
  const [openRoute, setOpenRoute] = useState(false);
  const [msg, setMsg] = useState<{ text: string; type: 'error' | 'success' } | null>(null);
  const [routeForm, setRouteForm] = useState({ salesmanId: '', routeName: '', visitDay: 'MONDAY' });

  const load = async () => {
    try {
      const [s, r, c, logs] = await Promise.all([
        apiFetch<any[]>('/api/v1/salesmen'),
        apiFetch<any>('/api/v1/routes'),
        apiFetch<any[]>('/api/v1/customers'),
        apiFetch<any[]>('/api/v1/mobile/salesman/sync-logs').catch(() => []),
      ]);
      setSalesmen(s);
      setRoutesData(Array.isArray(r) ? { routes: r, visits: [] } : r);
      setCustomers(c);
      setSyncLogs(logs);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };
  useEffect(() => { load(); }, [erpUser?.companyId]);

  const testMobileSync = async () => {
    try {
      const bundle = await apiFetch('/api/v1/mobile/salesman/sync-bundle');
      setSyncPreview(bundle);
      setMsg({ text: 'Android Salesman API sync bundle verified cleanly.', type: 'success' });
      load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const testGpsCheckin = async () => {
    if (!salesmen[0] || !customers[0]) {
      setMsg({ text: 'At least one active salesman and customer are required to record a field check-in.', type: 'error' });
      return;
    }
    try {
      await apiFetch('/api/v1/mobile/salesman/checkin', {
        method: 'POST',
        body: JSON.stringify({
          salesmanId: salesmen[0].id,
          customerId: customers[0].id,
          gpsLat: Number(customers[0].gpsLat) || 31.5204,
          gpsLng: Number(customers[0].gpsLng) || 74.3587,
          visitOutcome: 'ORDER_BOOKED',
          notes: `Field visit verified for ${customers[0].shopName || 'outlet'}`,
          idempotencyKey: `checkin-${Date.now()}`,
        }),
      });
      setMsg({ text: 'GPS Check-in logged via /api/v1/mobile/salesman/checkin.', type: 'success' });
      load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleCreateRoute = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/routes', { method: 'POST', body: JSON.stringify(routeForm) });
      setOpenRoute(false);
      setMsg({ text: 'Beat route created.', type: 'success' });
      load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  void companyBranches;

  if (mode === 'salesmen') {
    return (
      <div className="space-y-6">
        <PageHeader
          title="Salesmen & Android Mobile API"
          subtitle="Field force daily/monthly targets, recovery tracking, and offline-capable Android Sync API"
          exportData={salesmen}
          exportFilename="salesmen"
          primaryAction={{ label: 'Test Android Sync Bundle', onClick: testMobileSync }}
        />
        {msg && <FeedbackBanner message={msg.text} type={msg.type} onDismiss={() => setMsg(null)} />}

        <DataTable
          rows={salesmen}
          columns={[
            { key: 'code', header: 'Code', render: (r) => <span className="font-mono-num">{r.salesmanCode}</span> },
            { key: 'name', header: 'Salesman', render: (r) => <span className="font-medium text-slate-900">{r.fullName}</span> },
            { key: 'phone', header: 'Mobile', render: (r) => <span className="font-mono-num">{r.phone}</span> },
            { key: 'daily', header: 'Daily Target', align: 'right', render: (r) => formatPKR(r.dailySalesTarget) },
            { key: 'monthly', header: 'Monthly Sales Target', align: 'right', render: (r) => formatPKR(r.monthlySalesTarget) },
            { key: 'rec', header: 'Recovery Target', align: 'right', render: (r) => formatPKR(r.monthlyRecoveryTarget) },
            { key: 'comm', header: 'Commission', align: 'right', render: (r) => `${r.commissionRate}%` },
          ]}
        />

        <div className="bg-white border border-slate-200 rounded-lg p-4 text-xs">
          <div className="flex items-center justify-between mb-2">
            <h3 className="font-semibold text-slate-900">Android Salesman API Endpoints (Idempotent & Server-Validated)</h3>
            {can('sales', 'create') && (
              <button type="button" onClick={testGpsCheckin} className="px-3 py-1.5 bg-[#059669] text-white font-medium rounded-md">
                Record Field Check-in
              </button>
            )}
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-2 text-slate-600 font-mono-num">
            <div className="p-2.5 bg-slate-50 border border-slate-200 rounded">GET /api/v1/mobile/salesman/sync-bundle</div>
            <div className="p-2.5 bg-slate-50 border border-slate-200 rounded">GET /api/v1/mobile/salesman/catalogue</div>
            <div className="p-2.5 bg-slate-50 border border-slate-200 rounded">GET /api/v1/mobile/salesman/prices</div>
            <div className="p-2.5 bg-slate-50 border border-slate-200 rounded">GET /api/v1/mobile/salesman/schemes</div>
            <div className="p-2.5 bg-slate-50 border border-slate-200 rounded">POST /api/v1/mobile/salesman/batch-sync</div>
            <div className="p-2.5 bg-slate-50 border border-slate-200 rounded">POST /api/v1/mobile/salesman/offline-sync</div>
            <div className="p-2.5 bg-slate-50 border border-slate-200 rounded">POST /api/v1/mobile/salesman/offline-order</div>
            <div className="p-2.5 bg-slate-50 border border-slate-200 rounded">POST /api/v1/mobile/salesman/collections</div>
            <div className="p-2.5 bg-slate-50 border border-slate-200 rounded">POST /api/v1/mobile/salesman/customers/:id/gps</div>
            <div className="p-2.5 bg-slate-50 border border-slate-200 rounded">GET /api/v1/mobile/salesman/targets</div>
            <div className="p-2.5 bg-slate-50 border border-slate-200 rounded">GET /api/v1/mobile/salesman/reports/daily</div>
            <div className="p-2.5 bg-slate-50 border border-slate-200 rounded">GET /api/v1/mobile/salesman/sync-logs</div>
          </div>
          {syncPreview && (
            <div className="mt-3 p-3 bg-slate-50 border border-slate-200 rounded font-mono-num text-[11px] text-slate-700">
              Server PKT: {syncPreview.serverTimePKT} · Version {syncPreview.catalogueVersion} · Synced {syncPreview.customers?.length} customers, {syncPreview.products?.length} products, {syncPreview.priceLists?.length} price lists, {syncPreview.activeSchemes?.length} schemes
            </div>
          )}
        </div>

        <div>
          <h3 className="text-xs font-semibold text-slate-800 mb-2">Mobile Synchronization & Conflict Audit Logs</h3>
          <DataTable
            rows={syncLogs}
            emptyMessage="No mobile synchronization batches recorded yet."
            columns={[
              { key: 'dt', header: 'Timestamp', render: (r) => <span className="font-mono-num">{new Date(r.createdAt).toLocaleString('en-PK', { timeZone: 'Asia/Karachi' })}</span> },
              { key: 'batch', header: 'Batch ID', render: (r) => <span className="font-mono-num">{r.syncBatchId}</span> },
              { key: 'typ', header: 'Sync Type', render: (r) => r.syncType },
              { key: 'tot', header: 'Synced / Dedup / Conflict', align: 'right', render: (r) => <span className="font-mono-num">{r.syncedCount} / {r.deduplicatedCount} / {r.conflictCount}</span> },
              { key: 'ret', header: 'Retries', align: 'right', render: (r) => <span className="font-mono-num">{r.retryCount}</span> },
              { key: 'st', header: 'Status', render: (r) => <StatusText status={r.status} /> },
            ]}
          />
        </div>
      </div>
    );
  }

  return (
    <div>
      <PageHeader
        title="Route Planning & GPS Check-ins"
        subtitle="Weekly beat schedules and field visit check-in telemetry"
        primaryAction={can('routes', 'create') ? { label: 'Add Route Beat', onClick: () => setOpenRoute(true) } : undefined}
      />
      {msg && <FeedbackBanner message={msg.text} type={msg.type} onDismiss={() => setMsg(null)} />}

      <div className="mb-6">
        <h3 className="text-xs font-semibold text-slate-800 mb-2">Assigned Beat Routes</h3>
        <DataTable
          rows={routesData.routes}
          columns={[
            { key: 'name', header: 'Route Name', render: (r) => <span className="font-medium text-slate-900">{r.routeName}</span> },
            { key: 'day', header: 'Visit Day', render: (r) => r.visitDay },
            { key: 'cust', header: 'Shops Assigned', align: 'right', render: (r) => (r.customerIds || []).length },
            { key: 'st', header: 'Status', render: (r) => <StatusText status={r.isActive ? 'ACTIVE' : 'INACTIVE'} /> },
          ]}
        />
      </div>

      <h3 className="text-xs font-semibold text-slate-800 mb-2">Recent GPS Check-in Logs</h3>
      <DataTable
        rows={routesData.visits}
        emptyMessage="No GPS check-ins recorded yet."
        columns={[
          { key: 'dt', header: 'Check-in (PKT)', render: (r) => <span className="font-mono-num">{new Date(r.checkInAt).toLocaleString('en-PK', { timeZone: 'Asia/Karachi' })}</span> },
          { key: 'gps', header: 'Coordinates', render: (r) => <span className="font-mono-num">{r.gpsLat}, {r.gpsLng}</span> },
          { key: 'out', header: 'Outcome', render: (r) => <StatusText status={r.visitOutcome} /> },
          { key: 'notes', header: 'Notes', render: (r) => r.notes || '—' },
        ]}
      />

      <Modal open={openRoute} title="Create Salesman Route" onClose={() => setOpenRoute(false)}>
        <form onSubmit={handleCreateRoute} className="space-y-3 text-xs">
          <select required value={routeForm.salesmanId} onChange={(e) => setRouteForm({ ...routeForm, salesmanId: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Select Salesman</option>
            {salesmen.map((s) => <option key={s.id} value={s.id}>{s.fullName} ({s.salesmanCode})</option>)}
          </select>
          <input required placeholder="Route Name" value={routeForm.routeName} onChange={(e) => setRouteForm({ ...routeForm, routeName: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md" />
          <select value={routeForm.visitDay} onChange={(e) => setRouteForm({ ...routeForm, visitDay: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md">
            {['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'].map((d) => <option key={d} value={d}>{d}</option>)}
          </select>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setOpenRoute(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Save Route</button>
          </div>
        </form>
      </Modal>
    </div>
  );
}

export function HrPayrollView() {
  const { erpUser, companyBranches, can } = useAuth();
  const [data, setData] = useState<{ employees: any[]; attendance: any[]; payrollRuns: any[]; approvedUnpostedCommissions?: any[] }>({
    employees: [],
    attendance: [],
    payrollRuns: [],
    approvedUnpostedCommissions: [],
  });
  const [accounts, setAccounts] = useState<any[]>([]);
  const [openEmp, setOpenEmp] = useState(false);
  const [openPay, setOpenPay] = useState(false);
  const [msg, setMsg] = useState<{ text: string; type: 'error' | 'success' } | null>(null);
  const [empForm, setEmpForm] = useState({
    branchId: '',
    empCode: '',
    fullName: '',
    cnic: '',
    phone: '',
    department: 'Warehouse & Logistics',
    designation: 'Logistics Officer',
    joiningDate: new Date().toISOString().slice(0, 10),
    basicSalary: '45000',
    allowances: '8000',
  });
  const [payForm, setPayForm] = useState({ periodMonth: new Date().toISOString().slice(0, 7), paidFromAccountId: '' });

  const load = async () => {
    try {
      const [hr, acc] = await Promise.all([apiFetch<any>('/api/v1/hr/overview'), apiFetch<any>('/api/v1/accounting/overview')]);
      setData(hr);
      setAccounts((acc.accounts || []).filter((a: any) => a.subType === 'CASH' || a.subType === 'BANK'));
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };
  useEffect(() => { load(); }, [erpUser?.companyId]);

  const handleEmp = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/hr/employees', { method: 'POST', body: JSON.stringify(empForm) });
      setOpenEmp(false);
      setMsg({ text: 'Employee added.', type: 'success' });
      load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handlePayroll = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/hr/payroll/run', { method: 'POST', body: JSON.stringify(payForm) });
      setOpenPay(false);
      setMsg({ text: 'Monthly payroll processed and posted to General Ledger.', type: 'success' });
      load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  return (
    <div>
      <PageHeader
        title="HR, Employees & Payroll"
        subtitle="Employee profiles, CNIC compliance, salary packages, and GL-integrated monthly payroll runs"
        exportData={data.employees}
        exportFilename="employees"
        primaryAction={can('hr', 'create') ? { label: 'Add Employee', onClick: () => setOpenEmp(true) } : undefined}
      />
      {msg && <FeedbackBanner message={msg.text} type={msg.type} onDismiss={() => setMsg(null)} />}

      <div className="flex justify-end mb-3">
        {can('hr', 'create') && (
          <button type="button" onClick={() => setOpenPay(true)} className="px-3.5 py-2 text-xs font-semibold text-white bg-[#059669] rounded-md">
            Run Monthly Payroll
          </button>
        )}
      </div>

      <div className="mb-6">
        <DataTable
          rows={data.employees}
          columns={[
            { key: 'code', header: 'Emp #', render: (r) => <span className="font-mono-num">{r.empCode}</span> },
            { key: 'name', header: 'Employee', render: (r) => <div><div className="font-medium text-slate-900">{r.fullName}</div><div className="text-[11px] text-slate-500">{r.designation} · {r.department}</div></div> },
            { key: 'cnic', header: 'CNIC', render: (r) => <span className="font-mono-num">{r.cnic}</span> },
            { key: 'sal', header: 'Basic + Allow.', align: 'right', render: (r) => formatPKR(Number(r.basicSalary) + Number(r.allowances)) },
            { key: 'st', header: 'Status', render: (r) => <StatusText status={r.status} /> },
          ]}
        />
      </div>

      <h3 className="text-xs font-semibold text-slate-800 mb-2">Payroll Runs (Salaries + Approved Salesman Incentives)</h3>
      <DataTable
        rows={data.payrollRuns}
        emptyMessage="No monthly payroll runs posted yet."
        columns={[
          { key: 'per', header: 'Period', render: (r) => <span className="font-mono-num font-medium">{r.periodMonth}</span> },
          { key: 'inc', header: 'Incentives Incl.', align: 'right', render: (r) => formatPKR(r.totalIncentives || 0) },
          { key: 'gross', header: 'Gross Payroll', align: 'right', render: (r) => formatPKR(r.totalGross) },
          { key: 'ded', header: 'Tax Deductions', align: 'right', render: (r) => formatPKR(r.totalDeductions) },
          { key: 'net', header: 'Net Disbursed', align: 'right', render: (r) => <span className="font-semibold text-[#059669]">{formatPKR(r.totalNet)}</span> },
          { key: 'st', header: 'Status', render: (r) => <StatusText status={r.status} /> },
        ]}
      />

      <Modal open={openEmp} title="Add Employee Profile" onClose={() => setOpenEmp(false)}>
        <form onSubmit={handleEmp} className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <select required value={empForm.branchId} onChange={(e) => setEmpForm({ ...empForm, branchId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Assigned Branch</option>
            {companyBranches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
          <input required placeholder="Employee Code (EMP-003)" value={empForm.empCode} onChange={(e) => setEmpForm({ ...empForm, empCode: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required placeholder="Full Name" value={empForm.fullName} onChange={(e) => setEmpForm({ ...empForm, fullName: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required placeholder="CNIC (35202-1234567-1)" value={empForm.cnic} onChange={(e) => setEmpForm({ ...empForm, cnic: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required placeholder="Phone (+923XXXXXXXXX)" value={empForm.phone} onChange={(e) => setEmpForm({ ...empForm, phone: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required placeholder="Department" value={empForm.department} onChange={(e) => setEmpForm({ ...empForm, department: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required placeholder="Designation" value={empForm.designation} onChange={(e) => setEmpForm({ ...empForm, designation: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required type="number" placeholder="Basic Salary (Rs.)" value={empForm.basicSalary} onChange={(e) => setEmpForm({ ...empForm, basicSalary: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <div className="sm:col-span-2 flex justify-end gap-2 mt-2">
            <button type="button" onClick={() => setOpenEmp(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Save Employee</button>
          </div>
        </form>
      </Modal>

      <Modal open={openPay} title="Execute Monthly Payroll Run" onClose={() => setOpenPay(false)}>
        <form onSubmit={handlePayroll} className="space-y-3 text-xs">
          {(() => {
            const matching = (data.approvedUnpostedCommissions || []).filter((c: any) => c.periodMonth === payForm.periodMonth);
            const totalInc = matching.reduce((s: number, c: any) => s + Number(c.totalCommissionPayable || 0), 0);
            return matching.length > 0 ? (
              <div className="p-2.5 bg-emerald-50 border border-emerald-200 rounded text-emerald-900">
                {matching.length} approved salesman commission statement(s) totaling{' '}
                <span className="font-mono-num font-semibold">{formatPKR(totalInc)}</span> for {payForm.periodMonth} will be automatically included in this payroll run & GL entry.
              </div>
            ) : null;
          })()}
          <input required type="month" value={payForm.periodMonth} onChange={(e) => setPayForm({ ...payForm, periodMonth: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md" />
          <select required value={payForm.paidFromAccountId} onChange={(e) => setPayForm({ ...payForm, paidFromAccountId: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Disbursement Bank / Cash Account</option>
            {accounts.map((a) => <option key={a.id} value={a.id}>{a.accountCode} — {a.accountName}</option>)}
          </select>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setOpenPay(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Post Payroll & GL</button>
          </div>
        </form>
      </Modal>
    </div>
  );
}

export function ApprovalsAndReportsView({ mode }: { mode: 'approvals' | 'reports' }) {
  const { erpUser, can } = useAuth();
  const [approvals, setApprovals] = useState<{
    pendingSales: any[];
    pendingPOs: any[];
    pendingReturns: any[];
    pendingSchemes?: any[];
    pendingSecondaryOrders?: any[];
    pendingSecondaryReturns?: any[];
    pendingCommissionRuns?: any[];
    pendingStockCountSessions?: any[];
  }>({
    pendingSales: [],
    pendingPOs: [],
    pendingReturns: [],
    pendingSchemes: [],
    pendingSecondaryOrders: [],
    pendingSecondaryReturns: [],
    pendingCommissionRuns: [],
    pendingStockCountSessions: [],
  });
  const [rep, setRep] = useState<any>(null);
  const [msg, setMsg] = useState<{ text: string; type: 'error' | 'success' } | null>(null);

  const load = async () => {
    try {
      if (mode === 'approvals') setApprovals(await apiFetch('/api/v1/approvals'));
      if (mode === 'reports') setRep(await apiFetch('/api/v1/reports/comprehensive'));
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };
  useEffect(() => { load(); }, [mode, erpUser?.companyId]);

  if (mode === 'approvals') {
    const approveSale = async (id: string) => {
      try {
        await apiFetch(`/api/v1/sales-orders/${id}/approve-invoice`, { method: 'POST' });
        setMsg({ text: 'Sales order approved & invoiced.', type: 'success' });
        load();
      } catch (err: any) {
        setMsg({ text: err.message, type: 'error' });
      }
    };
    const approvePo = async (id: string) => {
      try {
        await apiFetch(`/api/v1/purchases/${id}/approve`, { method: 'POST' });
        setMsg({ text: 'Purchase requisition approved.', type: 'success' });
        load();
      } catch (err: any) {
        setMsg({ text: err.message, type: 'error' });
      }
    };
    const approveRet = async (id: string) => {
      try {
        await apiFetch(`/api/v1/returns/${id}/approve`, { method: 'POST' });
        setMsg({ text: 'Return claim approved.', type: 'success' });
        load();
      } catch (err: any) {
        setMsg({ text: err.message, type: 'error' });
      }
    };
    const approveScheme = async (id: string) => {
      try {
        await apiFetch(`/api/v1/schemes/${id}/approve`, { method: 'POST' });
        setMsg({ text: 'Trade scheme approved and activated.', type: 'success' });
        load();
      } catch (err: any) {
        setMsg({ text: err.message, type: 'error' });
      }
    };
    const rejectScheme = async (id: string) => {
      try {
        await apiFetch(`/api/v1/schemes/${id}/reject`, { method: 'POST', body: JSON.stringify({ reason: 'Rejected in Approvals queue' }) });
        setMsg({ text: 'Trade scheme rejected.', type: 'success' });
        load();
      } catch (err: any) {
        setMsg({ text: err.message, type: 'error' });
      }
    };
    const approveSecondaryOrder = async (id: string) => {
      try {
        await apiFetch(`/api/v1/channels/secondary/orders/${id}/invoice`, {
          method: 'POST',
          body: JSON.stringify({ idempotencyKey: `APP-SEC-${id.slice(0, 8)}-${Date.now()}` }),
        });
        setMsg({ text: 'Secondary order invoiced from distributor stock.', type: 'success' });
        load();
      } catch (err: any) {
        setMsg({ text: err.message, type: 'error' });
      }
    };
    const approveSecondaryReturn = async (id: string) => {
      try {
        await apiFetch(`/api/v1/channels/secondary/returns/${id}/approve`, { method: 'POST' });
        setMsg({ text: 'Retailer return approved and credited in secondary ledger.', type: 'success' });
        load();
      } catch (err: any) {
        setMsg({ text: err.message, type: 'error' });
      }
    };
    const approveCommissionRun = async (id: string) => {
      try {
        await apiFetch(`/api/v1/commissions/runs/${id}/approve`, { method: 'POST' });
        setMsg({ text: 'Commission run approved for Payroll disbursement.', type: 'success' });
        load();
      } catch (err: any) {
        setMsg({ text: err.message, type: 'error' });
      }
    };
    const rejectCommissionRun = async (id: string) => {
      try {
        await apiFetch(`/api/v1/commissions/runs/${id}/reject`, {
          method: 'POST',
          body: JSON.stringify({ reason: 'Rejected in Approvals queue' }),
        });
        setMsg({ text: 'Commission run rejected.', type: 'success' });
        load();
      } catch (err: any) {
        setMsg({ text: err.message, type: 'error' });
      }
    };
    const approveStockCount = async (id: string) => {
      try {
        await apiFetch(`/api/v1/stock-count/sessions/${id}/approve`, {
          method: 'POST',
          body: JSON.stringify({ approvalNotes: 'Approved from Unified Approvals Queue' }),
        });
        setMsg({ text: 'Stock count session approved for adjustment voucher posting.', type: 'success' });
        load();
      } catch (err: any) {
        setMsg({ text: err.message, type: 'error' });
      }
    };
    const rejectStockCount = async (id: string) => {
      try {
        await apiFetch(`/api/v1/stock-count/sessions/${id}/reject`, {
          method: 'POST',
          body: JSON.stringify({ reason: 'Rejected in Unified Approvals Queue' }),
        });
        setMsg({ text: 'Stock count session rejected and stock lock released.', type: 'success' });
        load();
      } catch (err: any) {
        setMsg({ text: err.message, type: 'error' });
      }
    };

    return (
      <div>
        <PageHeader title="Unified Approvals Queue" subtitle="Pending Sales Orders, Purchase Requisitions, Return Claims, and Trade Schemes" />
        {msg && <FeedbackBanner message={msg.text} type={msg.type} onDismiss={() => setMsg(null)} />}

        <div className="space-y-6">
          <div>
            <h3 className="text-xs font-semibold text-slate-800 mb-2">Pending Sales Orders ({approvals.pendingSales.length})</h3>
            <DataTable
              rows={approvals.pendingSales}
              emptyMessage="No sales orders awaiting approval."
              columns={[
                { key: 'num', header: 'Order #', render: (r) => <span className="font-mono-num">{r.orderNumber}</span> },
                { key: 'src', header: 'Source', render: (r) => r.orderSource },
                { key: 'net', header: 'Net Total', align: 'right', render: (r) => formatPKR(r.netTotal) },
                {
                  key: 'act',
                  header: 'Decision',
                  render: (r) => can('sales', 'approve') && (
                    <button type="button" onClick={() => approveSale(r.id)} className="text-[#14532D] font-semibold hover:underline">
                      Approve & Invoice
                    </button>
                  ),
                },
              ]}
            />
          </div>

          <div>
            <h3 className="text-xs font-semibold text-slate-800 mb-2">Pending Trade Schemes ({(approvals.pendingSchemes || []).length})</h3>
            <DataTable
              rows={approvals.pendingSchemes || []}
              emptyMessage="No trade schemes awaiting approval."
              columns={[
                { key: 'code', header: 'Scheme Code', render: (r: any) => <span className="font-mono-num font-medium">{r.schemeCode}</span> },
                { key: 'name', header: 'Campaign', render: (r: any) => r.name },
                { key: 'type', header: 'Type', render: (r: any) => r.schemeType.replace(/_/g, ' ') },
                { key: 'bud', header: 'Budget Cap', align: 'right', render: (r: any) => (r.budgetAmount ? formatPKR(r.budgetAmount) : 'Uncapped') },
                {
                  key: 'act',
                  header: 'Decision',
                  render: (r: any) => (
                    <div className="flex gap-3">
                      {can('schemes', 'approve') && (
                        <button type="button" onClick={() => approveScheme(r.id)} className="text-[#14532D] font-semibold hover:underline">
                          Approve
                        </button>
                      )}
                      {can('schemes', 'reject') && (
                        <button type="button" onClick={() => rejectScheme(r.id)} className="text-red-700 font-semibold hover:underline">
                          Reject
                        </button>
                      )}
                    </div>
                  ),
                },
              ]}
            />
          </div>

          <div>
            <h3 className="text-xs font-semibold text-slate-800 mb-2">Pending Purchase Requisitions ({approvals.pendingPOs.length})</h3>
            <DataTable
              rows={approvals.pendingPOs}
              emptyMessage="No purchase requisitions awaiting approval."
              columns={[
                { key: 'po', header: 'PO #', render: (r) => <span className="font-mono-num">{r.poNumber}</span> },
                { key: 'net', header: 'Net Total', align: 'right', render: (r) => formatPKR(r.netTotal) },
                {
                  key: 'act',
                  header: 'Decision',
                  render: (r) => can('purchases', 'approve') && (
                    <button type="button" onClick={() => approvePo(r.id)} className="text-[#14532D] font-semibold hover:underline">
                      Approve PO
                    </button>
                  ),
                },
              ]}
            />
          </div>

          <div>
            <h3 className="text-xs font-semibold text-slate-800 mb-2">Pending Return Claims ({approvals.pendingReturns.length})</h3>
            <DataTable
              rows={approvals.pendingReturns}
              emptyMessage="No return claims awaiting approval."
              columns={[
                { key: 'ret', header: 'Return #', render: (r) => <span className="font-mono-num">{r.returnNumber}</span> },
                { key: 'type', header: 'Type', render: (r) => r.returnType },
                { key: 'tot', header: 'Amount', align: 'right', render: (r) => formatPKR(r.totalAmount) },
                {
                  key: 'act',
                  header: 'Decision',
                  render: (r) => can('returns', 'approve') && (
                    <button type="button" onClick={() => approveRet(r.id)} className="text-[#14532D] font-semibold hover:underline">
                      Approve Return
                    </button>
                  ),
                },
              ]}
            />
          </div>

          <div>
            <h3 className="text-xs font-semibold text-slate-800 mb-2">Pending Secondary Orders ({(approvals.pendingSecondaryOrders || []).length})</h3>
            <DataTable
              rows={approvals.pendingSecondaryOrders || []}
              emptyMessage="No secondary retailer orders awaiting approval."
              columns={[
                { key: 'num', header: 'Order #', render: (r: any) => <span className="font-mono-num">{r.orderNumber}</span> },
                { key: 'dt', header: 'Date', render: (r: any) => formatPKTDate(r.orderDate) },
                { key: 'net', header: 'Net Total', align: 'right', render: (r: any) => formatPKR(r.netTotal) },
                {
                  key: 'act',
                  header: 'Decision',
                  render: (r: any) => can('sales_channels', 'approve') && (
                    <button type="button" onClick={() => approveSecondaryOrder(r.id)} className="text-[#14532D] font-semibold hover:underline">
                      Post Secondary Invoice
                    </button>
                  ),
                },
              ]}
            />
          </div>

          <div>
            <h3 className="text-xs font-semibold text-slate-800 mb-2">Pending Retailer Returns ({(approvals.pendingSecondaryReturns || []).length})</h3>
            <DataTable
              rows={approvals.pendingSecondaryReturns || []}
              emptyMessage="No retailer returns awaiting approval."
              columns={[
                { key: 'num', header: 'Return #', render: (r: any) => <span className="font-mono-num">{r.returnNumber}</span> },
                { key: 'disp', header: 'Disposition', render: (r: any) => r.disposition.replace(/_/g, ' ') },
                { key: 'tot', header: 'Amount', align: 'right', render: (r: any) => formatPKR(r.totalAmount) },
                {
                  key: 'act',
                  header: 'Decision',
                  render: (r: any) => can('sales_channels', 'approve') && (
                    <button type="button" onClick={() => approveSecondaryReturn(r.id)} className="text-[#14532D] font-semibold hover:underline">
                      Approve Retailer Return
                    </button>
                  ),
                },
              ]}
            />
          </div>

          <div>
            <h3 className="text-xs font-semibold text-slate-800 mb-2">Pending Salesman Commission Runs ({(approvals.pendingCommissionRuns || []).length})</h3>
            <DataTable
              rows={approvals.pendingCommissionRuns || []}
              emptyMessage="No salesman commission runs awaiting approval."
              columns={[
                { key: 'num', header: 'Run #', render: (r: any) => <span className="font-mono-num">{r.runNumber}</span> },
                { key: 'per', header: 'Period', render: (r: any) => <span className="font-mono-num">{r.periodMonth}</span> },
                { key: 'cnt', header: 'Salesmen', align: 'right', render: (r: any) => r.salesmenCount },
                { key: 'tot', header: 'Total Payable', align: 'right', render: (r: any) => formatPKR(r.totalPayableAmount) },
                {
                  key: 'act',
                  header: 'Decision',
                  render: (r: any) => (
                    <div className="flex gap-3">
                      {can('commissions', 'approve') && (
                        <button type="button" onClick={() => approveCommissionRun(r.id)} className="text-[#14532D] font-semibold hover:underline">
                          Approve
                        </button>
                      )}
                      {can('commissions', 'reject') && (
                        <button type="button" onClick={() => rejectCommissionRun(r.id)} className="text-red-700 font-semibold hover:underline">
                          Reject
                        </button>
                      )}
                    </div>
                  ),
                },
              ]}
            />
          </div>

          <div>
            <h3 className="text-xs font-semibold text-slate-800 mb-2">Pending Physical Stock Count Sessions ({(approvals.pendingStockCountSessions || []).length})</h3>
            <DataTable
              rows={approvals.pendingStockCountSessions || []}
              emptyMessage="No stock count sessions awaiting approval."
              columns={[
                { key: 'num', header: 'Session #', render: (r: any) => <span className="font-mono-num font-medium">{r.sessionNumber}</span> },
                { key: 'ttl', header: 'Title', render: (r: any) => r.title },
                { key: 'mat', header: 'Materiality', render: (r: any) => r.hasMaterialVariance ? <span className="text-red-700 font-semibold">Material Variance</span> : 'Within Threshold' },
                { key: 'net', header: 'Net Impact', align: 'right', render: (r: any) => formatPKR(r.netVarianceValue) },
                {
                  key: 'act',
                  header: 'Decision',
                  render: (r: any) => (
                    <div className="flex gap-3">
                      {can('stock_count', 'approve') && (
                        <button type="button" onClick={() => approveStockCount(r.id)} className="text-[#14532D] font-semibold hover:underline">
                          Approve
                        </button>
                      )}
                      {can('stock_count', 'reject') && (
                        <button type="button" onClick={() => rejectStockCount(r.id)} className="text-red-700 font-semibold hover:underline">
                          Reject
                        </button>
                      )}
                    </div>
                  ),
                },
              ]}
            />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div>
      <PageHeader
        title="Enterprise Reports & Analytics"
        subtitle="Sales, Trade Schemes, Inventory Valuation, Distributor/Customer Outstanding, and FBR GST Statements"
        exportData={rep?.stockValuation || []}
        exportFilename="stock_valuation_report"
        onPrint
      />
      {msg && <FeedbackBanner message={msg.text} type={msg.type} onDismiss={() => setMsg(null)} />}

      <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 mb-4">
        <StatTile label="Total Invoiced Sales" value={formatPKR(rep?.salesSummary?.totalNet)} />
        <StatTile label="Output GST Collected" value={formatPKR(rep?.salesSummary?.totalTax)} />
        <StatTile label="Total COGS" value={formatPKR(rep?.salesSummary?.totalCogs)} />
        <StatTile label="Total Purchases" value={formatPKR(rep?.purchaseSummary?.totalNet)} />
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 mb-4">
        <StatTile label="Active Trade Schemes" value={String(rep?.schemeUtilization?.activeSchemes ?? 0)} tone="emerald" />
        <StatTile label="Scheme Discounts" value={formatPKR(rep?.schemeUtilization?.totalDiscountGiven ?? 0)} />
        <StatTile label="Free Qty Issued" value={`${Number(rep?.schemeUtilization?.totalFreeQtyIssued ?? 0).toLocaleString()} Units`} />
        <StatTile label="Total Scheme Expense" value={formatPKR(rep?.schemeUtilization?.totalSchemeExpense ?? 0)} tone="amber" />
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 mb-5">
        <StatTile label="Primary Sales (Co → Dist)" value={formatPKR(rep?.channelSalesBreakdown?.primary?.netSales ?? 0)} meta={`${rep?.channelSalesBreakdown?.primary?.invoiceCount ?? 0} invoices`} />
        <StatTile label="Direct Company Retail" value={formatPKR(rep?.channelSalesBreakdown?.directCompanyRetail?.netSales ?? 0)} meta={`${rep?.channelSalesBreakdown?.directCompanyRetail?.invoiceCount ?? 0} invoices`} />
        <StatTile label="Secondary Sales (Dist → Ret)" value={formatPKR(rep?.channelSalesBreakdown?.secondary?.netSales ?? 0)} meta={`Ret. Sec. AR: ${formatPKR(rep?.channelSalesBreakdown?.secondary?.retailerOutstanding ?? 0)}`} tone="emerald" />
        <StatTile label="Tertiary Offtake (Consumer)" value={formatPKR(rep?.channelSalesBreakdown?.tertiary?.consumerSalesValue ?? 0)} meta={`${rep?.channelSalesBreakdown?.tertiary?.consumerQty ?? 0} units`} />
      </div>

      {rep?.manufacturingSummary && (
        <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 mb-5">
          <StatTile
            label="Manufacturing Orders"
            value={`${rep.manufacturingSummary.completedOrders} / ${rep.manufacturingSummary.totalOrders}`}
            meta={`${rep.manufacturingSummary.completedRepacks} repacking runs`}
            tone="emerald"
          />
          <StatTile
            label="Finished Goods Produced"
            value={`${Number(rep.manufacturingSummary.totalFgProduced ?? 0).toLocaleString()} Units`}
          />
          <StatTile
            label="Total Production Cost"
            value={formatPKR(rep.manufacturingSummary.totalProductionCost ?? 0)}
          />
          <StatTile
            label="Production Wastage Loss"
            value={formatPKR(rep.manufacturingSummary.totalWastageCost ?? 0)}
            meta={`QC Pass Rate: ${rep.manufacturingSummary.qcPassRate ?? 100}%`}
            tone={Number(rep.manufacturingSummary.totalWastageCost ?? 0) > 0 ? 'amber' : 'neutral'}
          />
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div>
          <h3 className="text-xs font-semibold text-slate-800 mb-2">Distributor Outstanding & Credit Utilization</h3>
          <DataTable
            rows={rep?.distributorOutstanding || []}
            columns={[
              { key: 'code', header: 'Code', render: (r: any) => <span className="font-mono-num">{r.code}</span> },
              { key: 'name', header: 'Distributor', render: (r: any) => r.name },
              { key: 'lim', header: 'Limit', align: 'right', render: (r: any) => formatPKR(r.creditLimit) },
              { key: 'bal', header: 'Balance', align: 'right', render: (r: any) => formatPKR(r.currentBalance) },
            ]}
          />
        </div>
        <div>
          <h3 className="text-xs font-semibold text-slate-800 mb-2">Stock Valuation Summary</h3>
          <DataTable
            rows={rep?.stockValuation || []}
            columns={[
              { key: 'sku', header: 'SKU', render: (r: any) => <span className="font-mono-num">{r.sku}</span> },
              { key: 'name', header: 'Product', render: (r: any) => r.name },
              { key: 'qty', header: 'Qty', align: 'right', render: (r: any) => r.qty },
              { key: 'val', header: 'Value', align: 'right', render: (r: any) => formatPKR(r.totalValue) },
            ]}
          />
        </div>
      </div>
    </div>
  );
}
