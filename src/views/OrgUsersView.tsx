import React, { useEffect, useState } from 'react';
import { apiFetch } from '../lib/api.ts';
import { PAKISTAN_PROVINCES, formatPKTDate } from '../lib/pk-validators.ts';
import { useAuth } from '../context/AuthContext.tsx';
import { DataTable, FeedbackBanner, Modal, PageHeader, StatusText } from '../components/ErpUi.tsx';

export function CompaniesView() {
  const { erpUser, refreshSession, can } = useAuth();
  const [rows, setRows] = useState<any[]>([]);
  const [open, setOpen] = useState(false);
  const [msg, setMsg] = useState<{ text: string; type: 'error' | 'success' } | null>(null);
  const [form, setForm] = useState({
    name: '',
    legalName: '',
    code: '',
    industryType: 'FMCG',
    ntn: '',
    strn: '',
    costingMethod: 'WEIGHTED_AVG',
    phone: '',
    headOfficeAddress: '',
    enableManufacturing: false,
  });

  const load = () => apiFetch<any[]>('/api/v1/companies').then(setRows).catch((e) => setMsg({ text: e.message, type: 'error' }));
  useEffect(() => { load(); }, [erpUser?.companyId]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/companies', { method: 'POST', body: JSON.stringify(form) });
      setOpen(false);
      setMsg({ text: 'Company registered with default Financial Year and Chart of Accounts.', type: 'success' });
      await load();
      await refreshSession();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const toggleManufacturing = async (company: any) => {
    try {
      const nextState = !company.enableManufacturing;
      await apiFetch(`/api/v1/companies/${company.id}/modules`, {
        method: 'PATCH',
        body: JSON.stringify({ enableManufacturing: nextState }),
      });
      setMsg({
        text: `Manufacturing & Repacking ${nextState ? 'enabled' : 'disabled'} for ${company.name}.`,
        type: 'success',
      });
      await load();
      await refreshSession();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  return (
    <div>
      <PageHeader
        title="Companies & Legal Entities"
        subtitle="Multi-tenant company registry with NTN, STRN, stock costing, and optional module configuration"
        exportData={rows}
        exportFilename="companies"
        primaryAction={erpUser?.isSuperAdmin && can('companies', 'create') ? { label: 'Register Company', onClick: () => setOpen(true) } : undefined}
      />
      {msg && <FeedbackBanner message={msg.text} type={msg.type} onDismiss={() => setMsg(null)} />}
      <DataTable
        rows={rows}
        searchPlaceholder="Search companies..."
        searchFilter={(r, q) => r.name.toLowerCase().includes(q) || r.code.toLowerCase().includes(q)}
        columns={[
          { key: 'code', header: 'Code', render: (r) => <span className="font-mono-num font-medium">{r.code}</span> },
          { key: 'name', header: 'Company Name', render: (r) => <span className="font-medium text-slate-900">{r.name}</span> },
          { key: 'ind', header: 'Industry', render: (r) => r.industryType },
          { key: 'ntn', header: 'NTN / STRN', render: (r) => <span className="font-mono-num text-slate-600">{r.ntn || '—'} · {r.strn || '—'}</span> },
          { key: 'cost', header: 'Costing', render: (r) => r.costingMethod },
          {
            key: 'mfg',
            header: 'Manufacturing',
            render: (r) => (
              <div className="flex items-center gap-2">
                <span className={r.enableManufacturing ? 'text-[#059669] font-semibold' : 'text-slate-400'}>
                  {r.enableManufacturing ? 'Enabled' : 'Off'}
                </span>
                {(erpUser?.isSuperAdmin || can('companies', 'edit')) && (
                  <button
                    type="button"
                    onClick={() => toggleManufacturing(r)}
                    className="text-xs font-medium text-[#14532D] hover:underline"
                  >
                    {r.enableManufacturing ? 'Disable' : 'Enable'}
                  </button>
                )}
              </div>
            ),
          },
          { key: 'status', header: 'Status', render: (r) => <StatusText status={r.status} /> },
        ]}
      />
      <Modal open={open} title="Register New Distribution Company" onClose={() => setOpen(false)}>
        <form onSubmit={handleSubmit} className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <input required placeholder="Display Name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required placeholder="Legal Registered Name" value={form.legalName} onChange={(e) => setForm({ ...form, legalName: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required placeholder="Company Code (e.g. INDUS-FOOD)" value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <select value={form.industryType} onChange={(e) => setForm({ ...form, industryType: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="FMCG">FMCG</option>
            <option value="Pharmaceuticals">Pharmaceuticals</option>
            <option value="Food & Beverages">Food & Beverages</option>
            <option value="Cosmetics">Cosmetics</option>
            <option value="Electronics">Electronics</option>
          </select>
          <input placeholder="NTN (1234567-8)" value={form.ntn} onChange={(e) => setForm({ ...form, ntn: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input placeholder="STRN" value={form.strn} onChange={(e) => setForm({ ...form, strn: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <select value={form.costingMethod} onChange={(e) => setForm({ ...form, costingMethod: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="WEIGHTED_AVG">Weighted Average Costing</option>
            <option value="FIFO">FIFO Costing</option>
          </select>
          <input placeholder="Phone (+923XXXXXXXXX)" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input placeholder="Head Office Address" value={form.headOfficeAddress} onChange={(e) => setForm({ ...form, headOfficeAddress: e.target.value })} className="sm:col-span-2 px-3 py-2 border border-slate-300 rounded-md" />
          <label className="sm:col-span-2 flex items-center gap-2 text-slate-700 pt-1">
            <input
              type="checkbox"
              checked={form.enableManufacturing}
              onChange={(e) => setForm({ ...form, enableManufacturing: e.target.checked })}
            />
            <span>Enable Optional Manufacturing &amp; Repacking Module for this company</span>
          </label>
          <div className="sm:col-span-2 flex justify-end gap-2 mt-2">
            <button type="button" onClick={() => setOpen(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Create Company</button>
          </div>
        </form>
      </Modal>
    </div>
  );
}

export function BranchesView() {
  const { erpUser, companyRegions, refreshSession, can } = useAuth();
  const [branches, setBranches] = useState<any[]>([]);
  const [open, setOpen] = useState(false);
  const [msg, setMsg] = useState<{ text: string; type: 'error' | 'success' } | null>(null);
  const [form, setForm] = useState({
    name: '',
    code: '',
    regionId: '',
    branchType: 'BRANCH',
    province: 'Punjab',
    city: '',
    district: '',
    tehsil: '',
    address: '',
  });

  const load = () => apiFetch<any[]>('/api/v1/branches').then(setBranches).catch((e) => setMsg({ text: e.message, type: 'error' }));
  useEffect(() => { load(); }, [erpUser?.companyId]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/branches', {
        method: 'POST',
        body: JSON.stringify({ ...form, regionId: form.regionId || null }),
      });
      setOpen(false);
      setMsg({ text: 'Branch added successfully.', type: 'success' });
      await load();
      await refreshSession();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  return (
    <div>
      <PageHeader
        title="Regional Offices & Branches"
        subtitle="Head office, regional offices, and district/tehsil distribution branches"
        exportData={branches}
        exportFilename="branches"
        primaryAction={can('branches', 'create') ? { label: 'Add Branch', onClick: () => setOpen(true) } : undefined}
      />
      {msg && <FeedbackBanner message={msg.text} type={msg.type} onDismiss={() => setMsg(null)} />}
      <DataTable
        rows={branches}
        searchPlaceholder="Search branches or cities..."
        searchFilter={(r, q) => r.name.toLowerCase().includes(q) || r.city.toLowerCase().includes(q)}
        columns={[
          { key: 'code', header: 'Code', render: (r) => <span className="font-mono-num font-medium">{r.code}</span> },
          { key: 'name', header: 'Branch Name', render: (r) => <span className="font-medium text-slate-900">{r.name}</span> },
          { key: 'type', header: 'Type', render: (r) => r.branchType.replace(/_/g, ' ') },
          { key: 'loc', header: 'Province / City', render: (r) => `${r.province} · ${r.city}` },
          { key: 'dist', header: 'District / Tehsil', render: (r) => `${r.district || '—'} / ${r.tehsil || '—'}` },
          { key: 'active', header: 'Status', render: (r) => <StatusText status={r.isActive ? 'ACTIVE' : 'INACTIVE'} /> },
        ]}
      />
      <Modal open={open} title="Add Branch / Regional Office" onClose={() => setOpen(false)}>
        <form onSubmit={handleSubmit} className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <input required placeholder="Branch Name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input required placeholder="Branch Code (e.g. FSD-BR)" value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <select value={form.branchType} onChange={(e) => setForm({ ...form, branchType: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="HEAD_OFFICE">Head Office</option>
            <option value="REGIONAL_OFFICE">Regional Office</option>
            <option value="BRANCH">Branch</option>
          </select>
          <select value={form.regionId} onChange={(e) => setForm({ ...form, regionId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Select Region (Optional)</option>
            {companyRegions.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
          </select>
          <select value={form.province} onChange={(e) => setForm({ ...form, province: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
            {PAKISTAN_PROVINCES.map((p) => <option key={p} value={p}>{p}</option>)}
          </select>
          <input required placeholder="City (e.g. Faisalabad)" value={form.city} onChange={(e) => setForm({ ...form, city: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input placeholder="District" value={form.district} onChange={(e) => setForm({ ...form, district: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input placeholder="Tehsil" value={form.tehsil} onChange={(e) => setForm({ ...form, tehsil: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          <input placeholder="Street Address" value={form.address} onChange={(e) => setForm({ ...form, address: e.target.value })} className="sm:col-span-2 px-3 py-2 border border-slate-300 rounded-md" />
          <div className="sm:col-span-2 flex justify-end gap-2 mt-2">
            <button type="button" onClick={() => setOpen(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Save Branch</button>
          </div>
        </form>
      </Modal>
    </div>
  );
}

export function UsersRbacView() {
  const { erpUser, companyBranches, can } = useAuth();
  const [usersList, setUsersList] = useState<any[]>([]);
  const [rolesData, setRolesData] = useState<{ roles: any[]; permissions: any[]; mappings: any[] }>({ roles: [], permissions: [], mappings: [] });
  const [linkingOpts, setLinkingOpts] = useState<{ distributors: any[]; customers: any[]; employees: any[] }>({
    distributors: [],
    customers: [],
    employees: [],
  });
  const [open, setOpen] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  const [msg, setMsg] = useState<{ text: string; type: 'error' | 'success' } | null>(null);
  const [form, setForm] = useState({
    email: '',
    fullName: '',
    roleId: '',
    branchId: '',
    distributorId: '',
    customerId: '',
  });
  const [linkForm, setLinkForm] = useState({ employeeId: '', userId: '' });

  const load = async () => {
    try {
      const [u, r, opts] = await Promise.all([
        apiFetch<any[]>('/api/v1/users'),
        apiFetch<any>('/api/v1/roles'),
        apiFetch<{ distributors: any[]; customers: any[]; employees: any[] }>('/api/v1/users/linking-options'),
      ]);
      setUsersList(u);
      setRolesData(r);
      setLinkingOpts(opts);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };
  useEffect(() => { load(); }, [erpUser?.companyId]);

  const selectedRole = rolesData.roles.find((r) => r.id === form.roleId);
  const selectedRoleCode = selectedRole?.code || '';
  const filteredDistributors = form.branchId
    ? linkingOpts.distributors.filter((d) => !d.branchId || d.branchId === form.branchId)
    : linkingOpts.distributors;
  const filteredCustomers = form.branchId
    ? linkingOpts.customers.filter((c) => !c.branchId || c.branchId === form.branchId)
    : linkingOpts.customers;

  const handleAssign = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/users/assign-role', {
        method: 'POST',
        body: JSON.stringify({
          email: form.email,
          fullName: form.fullName,
          roleId: form.roleId,
          branchId: form.branchId || null,
          distributorId: selectedRoleCode === 'DISTRIBUTOR' ? form.distributorId || null : null,
          customerId: selectedRoleCode === 'CUSTOMER' ? form.customerId || null : null,
        }),
      });
      setOpen(false);
      setForm({ email: '', fullName: '', roleId: '', branchId: '', distributorId: '', customerId: '' });
      setMsg({ text: 'User role assigned for active company.', type: 'success' });
      await load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleLinkEmployee = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!linkForm.employeeId) return;
    try {
      await apiFetch(`/api/v1/employees/${linkForm.employeeId}/link-user`, {
        method: 'PATCH',
        body: JSON.stringify({ userId: linkForm.userId || null }),
      });
      setLinkOpen(false);
      setLinkForm({ employeeId: '', userId: '' });
      setMsg({
        text: linkForm.userId ? 'Employee / salesman linked to user account.' : 'Employee / salesman unlinked from user account.',
        type: 'success',
      });
      await load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const activeCompanyUsers = Array.from(
    new Map(
      usersList
        .filter((u) => !erpUser?.companyId || u.companyId === erpUser.companyId)
        .map((u) => [u.id, u])
    ).values()
  );

  return (
    <div>
      <PageHeader
        title="User Management & 13-Role RBAC Matrix"
        subtitle="Role-based access control scoped by company, branch, and ERP module permissions"
        primaryAction={can('users', 'edit') ? { label: 'Assign User Role', onClick: () => setOpen(true) } : undefined}
      />
      {msg && <FeedbackBanner message={msg.text} type={msg.type} onDismiss={() => setMsg(null)} />}

      <div className="mb-6">
        <div className="flex items-center justify-between mb-2">
          <h3 className="text-xs font-semibold text-slate-800">Active Company Users</h3>
          {can('users', 'edit') && (
            <button
              type="button"
              onClick={() => setLinkOpen(true)}
              className="px-3 py-1.5 text-xs font-medium border border-slate-300 rounded-md bg-white text-slate-700 hover:bg-slate-50"
            >
              Link Salesman / Employee
            </button>
          )}
        </div>
        <DataTable
          rows={usersList}
          searchPlaceholder="Search by name or email..."
          searchFilter={(r, q) => (r.email || '').toLowerCase().includes(q) || (r.fullName || '').toLowerCase().includes(q)}
          columns={[
            { key: 'name', header: 'Full Name', render: (r) => <span className="font-medium text-slate-900">{r.fullName}</span> },
            { key: 'email', header: 'Email', render: (r) => r.email },
            { key: 'role', header: 'Assigned Role', render: (r) => <span className="font-medium text-[#14532D]">{r.roleName || (r.isSuperAdmin ? 'Super Admin' : 'Unassigned')}</span> },
            {
              key: 'linked',
              header: 'Linked Profile',
              render: (r) => {
                if (r.distributorName) return <span className="text-slate-700">{r.distributorName}</span>;
                if (r.customerName) return <span className="text-slate-700">{r.customerName}</span>;
                if (r.linkedSalesmanCode) return <span className="font-mono-num text-slate-700">{r.linkedSalesmanCode}</span>;
                if (r.linkedEmpCode) return <span className="font-mono-num text-slate-700">{r.linkedEmpCode}</span>;
                return <span className="text-slate-400">—</span>;
              },
            },
            { key: 'status', header: 'Account', render: (r) => <StatusText status={r.isActive ? 'ACTIVE' : 'INACTIVE'} /> },
            { key: 'login', header: 'Last Login', render: (r) => formatPKTDate(r.lastLoginAt) },
          ]}
        />
      </div>

      <div>
        <h3 className="text-xs font-semibold text-slate-800 mb-2">System Roles ({rolesData.roles.length})</h3>
        <DataTable
          rows={rolesData.roles}
          pageSize={15}
          columns={[
            { key: 'lvl', header: 'Level', render: (r) => <span className="font-mono-num">L{r.hierarchyLevel}</span> },
            { key: 'code', header: 'Role Code', render: (r) => <span className="font-mono-num">{r.code}</span> },
            { key: 'name', header: 'Role Name', render: (r) => <span className="font-medium">{r.name}</span> },
            {
              key: 'perms',
              header: 'Granted Permissions',
              align: 'right',
              render: (r) => rolesData.mappings.filter((m) => m.roleId === r.id).length,
            },
          ]}
        />
      </div>

      <Modal open={open} title="Assign Role to User" onClose={() => setOpen(false)}>
        <form onSubmit={handleAssign} className="space-y-3 text-xs">
          <input required type="email" placeholder="User Google Email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md" />
          <input required placeholder="Full Name" value={form.fullName} onChange={(e) => setForm({ ...form, fullName: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md" />
          <select
            required
            value={form.roleId}
            onChange={(e) => setForm({ ...form, roleId: e.target.value, distributorId: '', customerId: '' })}
            className="w-full px-3 py-2 border border-slate-300 rounded-md"
          >
            <option value="">Select Role</option>
            {rolesData.roles.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
          </select>
          <select
            value={form.branchId}
            onChange={(e) => setForm({ ...form, branchId: e.target.value, distributorId: '', customerId: '' })}
            className="w-full px-3 py-2 border border-slate-300 rounded-md"
          >
            <option value="">All Branches in Company</option>
            {companyBranches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
          {selectedRoleCode === 'DISTRIBUTOR' && (
            <select
              required
              value={form.distributorId}
              onChange={(e) => {
                const dist = linkingOpts.distributors.find((d) => d.id === e.target.value);
                setForm({ ...form, distributorId: e.target.value, branchId: form.branchId || dist?.branchId || '' });
              }}
              className="w-full px-3 py-2 border border-slate-300 rounded-md"
            >
              <option value="">Select Linked Distributor (Required)</option>
              {filteredDistributors.map((d) => (
                <option key={d.id} value={d.id}>{d.code} — {d.businessName}</option>
              ))}
            </select>
          )}
          {selectedRoleCode === 'CUSTOMER' && (
            <select
              required
              value={form.customerId}
              onChange={(e) => {
                const cust = linkingOpts.customers.find((c) => c.id === e.target.value);
                setForm({ ...form, customerId: e.target.value, branchId: form.branchId || cust?.branchId || '' });
              }}
              className="w-full px-3 py-2 border border-slate-300 rounded-md"
            >
              <option value="">Select Linked Customer / Retailer (Required)</option>
              {filteredCustomers.map((c) => (
                <option key={c.id} value={c.id}>{c.code} — {c.shopName}</option>
              ))}
            </select>
          )}
          {selectedRoleCode === 'SALESMAN' && (
            <p className="text-[11px] text-slate-500">
              After assigning the Salesman role, use “Link Salesman / Employee” to bind this account to their employee/salesman record.
            </p>
          )}
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setOpen(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Assign Role</button>
          </div>
        </form>
      </Modal>

      <Modal open={linkOpen} title="Link Salesman / Employee to User Account" onClose={() => setLinkOpen(false)}>
        <form onSubmit={handleLinkEmployee} className="space-y-3 text-xs">
          <select
            required
            value={linkForm.employeeId}
            onChange={(e) => {
              const emp = linkingOpts.employees.find((x) => x.id === e.target.value);
              setLinkForm({ employeeId: e.target.value, userId: emp?.userId || '' });
            }}
            className="w-full px-3 py-2 border border-slate-300 rounded-md"
          >
            <option value="">Select Employee / Salesman</option>
            {linkingOpts.employees.map((emp) => (
              <option key={emp.id} value={emp.id}>
                {emp.salesmanCode ? `${emp.salesmanCode} (${emp.empCode})` : emp.empCode} — {emp.fullName}
                {emp.userId ? ' [Linked]' : ' [Unlinked]'}
              </option>
            ))}
          </select>
          <select
            value={linkForm.userId}
            onChange={(e) => setLinkForm({ ...linkForm, userId: e.target.value })}
            className="w-full px-3 py-2 border border-slate-300 rounded-md"
          >
            <option value="">Unlink (No User Account)</option>
            {activeCompanyUsers.map((u) => (
              <option key={u.id} value={u.id}>
                {u.fullName} ({u.email}){u.roleCode ? ` · ${u.roleCode}` : ''}
              </option>
            ))}
          </select>
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setLinkOpen(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Save Link</button>
          </div>
        </form>
      </Modal>
    </div>
  );
}

export function GovernanceViews({ mode }: { mode: 'notifications' | 'audit_logs' | 'settings' }) {
  const { erpUser, accessibleCompanies, refreshSession, can } = useAuth();
  const [items, setItems] = useState<any[]>([]);
  const [msg, setMsg] = useState<string | null>(null);
  const [saveFeedback, setSaveFeedback] = useState<{ text: string; type: 'error' | 'success' } | null>(null);

  const activeCompany = accessibleCompanies.find((c) => c.id === erpUser?.companyId);
  const [mfgEnabled, setMfgEnabled] = useState(Boolean(activeCompany?.enableManufacturing));
  const [mfgSettings, setMfgSettings] = useState({
    enableRepacking: activeCompany?.manufacturingSettings?.enableRepacking !== false,
    enableQualityInspection: activeCompany?.manufacturingSettings?.enableQualityInspection !== false,
    requireQcBeforeFgReceipt: Boolean(activeCompany?.manufacturingSettings?.requireQcBeforeFgReceipt),
    autoPostAccounting: activeCompany?.manufacturingSettings?.autoPostAccounting !== false,
  });

  useEffect(() => {
    setMfgEnabled(Boolean(activeCompany?.enableManufacturing));
    setMfgSettings({
      enableRepacking: activeCompany?.manufacturingSettings?.enableRepacking !== false,
      enableQualityInspection: activeCompany?.manufacturingSettings?.enableQualityInspection !== false,
      requireQcBeforeFgReceipt: Boolean(activeCompany?.manufacturingSettings?.requireQcBeforeFgReceipt),
      autoPostAccounting: activeCompany?.manufacturingSettings?.autoPostAccounting !== false,
    });
  }, [activeCompany?.id, activeCompany?.enableManufacturing]);

  const load = async () => {
    try {
      if (mode === 'notifications') setItems(await apiFetch('/api/v1/notifications'));
      if (mode === 'audit_logs') setItems(await apiFetch('/api/v1/audit-logs'));
    } catch (err: any) {
      setMsg(err.message);
    }
  };
  useEffect(() => { load(); }, [mode, erpUser?.companyId]);

  const saveModuleConfig = async () => {
    if (!activeCompany) return;
    try {
      await apiFetch(`/api/v1/companies/${activeCompany.id}/modules`, {
        method: 'PATCH',
        body: JSON.stringify({
          enableManufacturing: mfgEnabled,
          manufacturingSettings: mfgSettings,
        }),
      });
      await refreshSession();
      setSaveFeedback({
        text: `Manufacturing & Repacking configuration updated for ${activeCompany.name}.`,
        type: 'success',
      });
    } catch (err: any) {
      setSaveFeedback({ text: err.message, type: 'error' });
    }
  };

  if (mode === 'settings') {
    const canEditModules = Boolean(
      erpUser?.isSuperAdmin ||
      erpUser?.roleCode === 'COMPANY_ADMIN' ||
      erpUser?.roleCode === 'GROUP_ADMIN' ||
      can('companies', 'edit')
    );

    return (
      <div>
        <PageHeader title="Pakistan Localization & ERP Settings" subtitle="Fiscal year, currency, tax, optional modules, and tenant security parameters" />
        {saveFeedback && (
          <FeedbackBanner message={saveFeedback.text} type={saveFeedback.type} onDismiss={() => setSaveFeedback(null)} />
        )}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs mb-4">
          <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-2.5">
            <h3 className="font-semibold text-sm text-slate-900">Active Company Compliance</h3>
            <div className="flex justify-between py-1.5 border-b border-slate-100"><span className="text-slate-500">Company</span><span className="font-medium">{activeCompany?.legalName || erpUser?.companyName}</span></div>
            <div className="flex justify-between py-1.5 border-b border-slate-100"><span className="text-slate-500">NTN / STRN</span><span className="font-mono-num">{activeCompany?.ntn || 'Not configured'} · {activeCompany?.strn || '—'}</span></div>
            <div className="flex justify-between py-1.5 border-b border-slate-100"><span className="text-slate-500">Stock Costing Engine</span><span className="font-medium">{activeCompany?.costingMethod || 'WEIGHTED_AVG'}</span></div>
            <div className="flex justify-between py-1.5"><span className="text-slate-500">Default GST Rate</span><span className="font-mono-num">{activeCompany?.defaultGstRate || '18.00'}%</span></div>
          </div>
          <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-2.5">
            <h3 className="font-semibold text-sm text-slate-900">Pakistan Localization & FBR Architecture</h3>
            <div className="flex justify-between py-1.5 border-b border-slate-100"><span className="text-slate-500">Currency & Formatting</span><span className="font-mono-num">PKR (Rs.)</span></div>
            <div className="flex justify-between py-1.5 border-b border-slate-100"><span className="text-slate-500">Timezone</span><span>Asia/Karachi (PKT, UTC+5)</span></div>
            <div className="flex justify-between py-1.5 border-b border-slate-100"><span className="text-slate-500">Financial Year Cycle</span><span>July 1 – June 30</span></div>
            <div className="flex justify-between py-1.5"><span className="text-slate-500">FBR Digital Invoicing</span><span className="text-amber-700 font-medium">Integration-Ready (Awaiting Live FBR Credentials)</span></div>
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-4 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-3 mb-3 border-b border-slate-100">
            <div>
              <h3 className="font-semibold text-sm text-slate-900">Optional Modules — Manufacturing &amp; Repacking</h3>
              <p className="text-slate-500">Configure production, BOM, repacking conversions, quality gates, and WIP accounting per company</p>
            </div>
            <span className={mfgEnabled ? 'font-semibold text-[#059669]' : 'font-medium text-slate-500'}>
              {mfgEnabled ? 'Enabled for Active Company' : 'Disabled (Distribution-Only Mode)'}
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 mb-4">
            <label className="flex items-center gap-2 p-2.5 border border-slate-200 rounded-md">
              <input
                type="checkbox"
                disabled={!canEditModules}
                checked={mfgEnabled}
                onChange={(e) => setMfgEnabled(e.target.checked)}
              />
              <span className="font-medium text-slate-900">Enable Manufacturing Module</span>
            </label>
            <label className="flex items-center gap-2 p-2.5 border border-slate-200 rounded-md">
              <input
                type="checkbox"
                disabled={!canEditModules || !mfgEnabled}
                checked={mfgSettings.enableRepacking}
                onChange={(e) => setMfgSettings({ ...mfgSettings, enableRepacking: e.target.checked })}
              />
              <span>Enable Repacking &amp; Unit Conversions</span>
            </label>
            <label className="flex items-center gap-2 p-2.5 border border-slate-200 rounded-md">
              <input
                type="checkbox"
                disabled={!canEditModules || !mfgEnabled}
                checked={mfgSettings.enableQualityInspection}
                onChange={(e) => setMfgSettings({ ...mfgSettings, enableQualityInspection: e.target.checked })}
              />
              <span>Enable Quality Inspection (QC)</span>
            </label>
            <label className="flex items-center gap-2 p-2.5 border border-slate-200 rounded-md">
              <input
                type="checkbox"
                disabled={!canEditModules || !mfgEnabled}
                checked={mfgSettings.requireQcBeforeFgReceipt}
                onChange={(e) => setMfgSettings({ ...mfgSettings, requireQcBeforeFgReceipt: e.target.checked })}
              />
              <span>Require QC Pass Before FG Receipt</span>
            </label>
            <label className="flex items-center gap-2 p-2.5 border border-slate-200 rounded-md">
              <input
                type="checkbox"
                disabled={!canEditModules || !mfgEnabled}
                checked={mfgSettings.autoPostAccounting}
                onChange={(e) => setMfgSettings({ ...mfgSettings, autoPostAccounting: e.target.checked })}
              />
              <span>Auto-Post WIP &amp; Costing GL Entries</span>
            </label>
          </div>

          {canEditModules && (
            <div className="flex justify-end">
              <button
                type="button"
                onClick={saveModuleConfig}
                className="px-4 py-2 bg-[#14532D] hover:bg-[#0F3F22] text-white font-semibold rounded-md"
              >
                Save Company Module Configuration
              </button>
            </div>
          )}
        </div>
      </div>
    );
  }

  if (mode === 'notifications') {
    return (
      <div>
        <PageHeader title="System Alerts & Notifications" subtitle="Low stock, near-expiry batches, pending approvals, and credit alerts" />
        <FeedbackBanner message={msg} type="error" onDismiss={() => setMsg(null)} />
        <DataTable
          rows={items}
          columns={[
            { key: 'cat', header: 'Category', render: (r) => <span className="font-medium">{r.category}</span> },
            { key: 'sev', header: 'Severity', render: (r) => <StatusText status={r.severity} /> },
            { key: 'title', header: 'Alert', render: (r) => <span className="font-medium text-slate-900">{r.title}</span> },
            { key: 'msg', header: 'Details', render: (r) => <span className="text-slate-600">{r.message}</span> },
            {
              key: 'act',
              header: 'Action',
              render: (r) =>
                r.isRead ? (
                  <span className="text-slate-400">Read</span>
                ) : (
                  <button
                    type="button"
                    onClick={async () => {
                      await apiFetch(`/api/v1/notifications/${r.id}/read`, { method: 'PATCH' });
                      load();
                    }}
                    className="text-[#14532D] font-semibold hover:underline"
                  >
                    Mark Read
                  </button>
                ),
            },
          ]}
        />
      </div>
    );
  }

  return (
    <div>
      <PageHeader title="Immutable Audit Logs" subtitle="Complete server-verified trail of financial, inventory, and administrative actions" exportData={items} exportFilename="audit_logs" />
      <FeedbackBanner message={msg} type="error" onDismiss={() => setMsg(null)} />
      <DataTable
        rows={items}
        searchPlaceholder="Search entity or user..."
        searchFilter={(r, q) => (r.entityType || '').toLowerCase().includes(q) || (r.userEmail || '').toLowerCase().includes(q)}
        columns={[
          { key: 'time', header: 'Timestamp (PKT)', render: (r) => <span className="font-mono-num">{new Date(r.createdAt).toLocaleString('en-PK', { timeZone: 'Asia/Karachi' })}</span> },
          { key: 'user', header: 'User', render: (r) => r.userEmail || 'System' },
          { key: 'entity', header: 'Entity', render: (r) => <span className="font-mono-num">{r.entityType}</span> },
          { key: 'action', header: 'Action', render: (r) => <span className="font-semibold text-[#14532D]">{r.action}</span> },
          { key: 'id', header: 'Reference ID', render: (r) => <span className="font-mono-num text-slate-500">{String(r.entityId).slice(0, 12)}</span> },
        ]}
      />
    </div>
  );
}
