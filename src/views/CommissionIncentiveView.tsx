import React, { useEffect, useMemo, useState } from 'react';
import { Plus, Printer } from 'lucide-react';
import { apiFetch } from '../lib/api.ts';
import { formatPKR } from '../lib/pk-validators.ts';
import { useAuth } from '../context/AuthContext.tsx';
import { DataTable, FeedbackBanner, Modal, PageHeader, StatTile, StatusText } from '../components/ErpUi.tsx';

type SubTab = 'runs' | 'statements' | 'ranking' | 'rules' | 'slabs_policy';

export function CommissionIncentiveView() {
  const { erpUser, can } = useAuth();
  const [periodMonth, setPeriodMonth] = useState(() => new Date().toISOString().slice(0, 7));
  const [branchFilter, setBranchFilter] = useState('');
  const [subTab, setSubTab] = useState<SubTab>('runs');
  const [showHistoricalVersions, setShowHistoricalVersions] = useState(true);

  const [data, setData] = useState<{
    policy: any;
    kpis: Record<string, any>;
    rules: any[];
    slabs: any[];
    runs: any[];
    statements: any[];
    ranking: any[];
    lookups: {
      branches: any[];
      territories: any[];
      brands: any[];
      products: any[];
      salesmen: any[];
      cashBankAccounts: any[];
    };
    isSalesmanSelfView: boolean;
  }>({
    policy: null,
    kpis: {},
    rules: [],
    slabs: [],
    runs: [],
    statements: [],
    ranking: [],
    lookups: { branches: [], territories: [], brands: [], products: [], salesmen: [], cashBankAccounts: [] },
    isSalesmanSelfView: false,
  });

  const [msg, setMsg] = useState<{ text: string; type: 'error' | 'success' } | null>(null);

  // Modals
  const [openCalc, setOpenCalc] = useState(false);
  const [calcForm, setCalcForm] = useState({
    periodMonth: new Date().toISOString().slice(0, 7),
    branchId: '',
    autoSubmitForApproval: true,
    notes: '',
  });

  const [openRule, setOpenRule] = useState(false);
  const [editingRule, setEditingRule] = useState<any | null>(null);
  const [ruleForm, setRuleForm] = useState({
    ruleCode: '',
    ruleName: '',
    ruleScope: 'GLOBAL',
    calcBasis: 'SALES',
    commissionMode: 'PERCENTAGE',
    ratePercent: '2.00',
    fixedAmount: '0',
    branchId: '',
    territoryId: '',
    brandId: '',
    productId: '',
    salesmanId: '',
    priority: '100',
    effectiveFrom: new Date().toISOString().slice(0, 10),
    effectiveTo: '',
    notes: '',
  });

  const [openSlab, setOpenSlab] = useState(false);
  const [editingSlab, setEditingSlab] = useState<any | null>(null);
  const [slabForm, setSlabForm] = useState({
    planCode: '',
    planName: '',
    incentiveType: 'SALES_TARGET',
    branchId: '',
    territoryId: '',
    minAchievementPct: '100',
    maxAchievementPct: '119.99',
    rewardMode: 'FIXED_BONUS',
    rewardValue: '15000',
    effectiveFrom: new Date().toISOString().slice(0, 10),
    effectiveTo: '',
    notes: '',
  });

  const [openPayrollPost, setOpenPayrollPost] = useState<any | null>(null);
  const [payrollAccountId, setPayrollAccountId] = useState('');

  const [openReject, setOpenReject] = useState<{ kind: 'run' | 'statement'; id: string; label: string } | null>(null);
  const [rejectReason, setRejectReason] = useState('');

  const [statementDetail, setStatementDetail] = useState<any | null>(null);

  const [policyForm, setPolicyForm] = useState({
    eligibleBasis: 'HYBRID',
    taxBasis: 'NET_OF_TAX',
    deductReturns: true,
    deductCreditNotes: true,
    excludeFreeItems: true,
    requireManagementApproval: true,
    applyDefaultSalesmanRateFallback: true,
  });

  const load = async () => {
    try {
      const qs = new URLSearchParams({ periodMonth });
      if (branchFilter) qs.set('branchId', branchFilter);
      const res = await apiFetch<any>(`/api/v1/commissions/overview?${qs.toString()}`);
      setData(res);
      if (res.policy) {
        setPolicyForm({
          eligibleBasis: res.policy.eligibleBasis || 'HYBRID',
          taxBasis: res.policy.taxBasis || 'NET_OF_TAX',
          deductReturns: Boolean(res.policy.deductReturns),
          deductCreditNotes: Boolean(res.policy.deductCreditNotes),
          excludeFreeItems: Boolean(res.policy.excludeFreeItems),
          requireManagementApproval: Boolean(res.policy.requireManagementApproval),
          applyDefaultSalesmanRateFallback: Boolean(res.policy.applyDefaultSalesmanRateFallback),
        });
      }
      if (!payrollAccountId && res.lookups?.cashBankAccounts?.length > 0) {
        setPayrollAccountId(res.lookups.cashBankAccounts[0].id);
      }
    } catch (err: any) {
      setMsg({ text: err.message || 'Failed to load commissions module.', type: 'error' });
    }
  };

  useEffect(() => {
    load();
  }, [erpUser?.companyId, periodMonth, branchFilter]);

  const visibleRules = useMemo(() => {
    const rows = data.rules || [];
    return showHistoricalVersions ? rows : rows.filter((r: any) => r.isActive);
  }, [data.rules, showHistoricalVersions]);

  const visibleSlabs = useMemo(() => {
    const rows = data.slabs || [];
    return showHistoricalVersions ? rows : rows.filter((s: any) => s.isActive);
  }, [data.slabs, showHistoricalVersions]);

  const openNewRuleModal = () => {
    setEditingRule(null);
    setRuleForm({
      ruleCode: `RULE-${String((data.rules || []).length + 1).padStart(3, '0')}`,
      ruleName: '',
      ruleScope: 'GLOBAL',
      calcBasis: 'SALES',
      commissionMode: 'PERCENTAGE',
      ratePercent: '2.00',
      fixedAmount: '0',
      branchId: '',
      territoryId: '',
      brandId: '',
      productId: '',
      salesmanId: '',
      priority: '100',
      effectiveFrom: `${periodMonth}-01`,
      effectiveTo: '',
      notes: '',
    });
    setOpenRule(true);
  };

  const openVersionRuleModal = (r: any) => {
    setEditingRule(r);
    setRuleForm({
      ruleCode: r.ruleCode,
      ruleName: r.ruleName,
      ruleScope: r.ruleScope,
      calcBasis: r.calcBasis,
      commissionMode: r.commissionMode,
      ratePercent: String(Number(r.ratePercent || 0)),
      fixedAmount: String(Number(r.fixedAmount || 0)),
      branchId: r.branchId || '',
      territoryId: r.territoryId || '',
      brandId: r.brandId || '',
      productId: r.productId || '',
      salesmanId: r.salesmanId || '',
      priority: String(r.priority || 100),
      effectiveFrom: new Date().toISOString().slice(0, 10),
      effectiveTo: '',
      notes: r.notes || '',
    });
    setOpenRule(true);
  };

  const handleSaveRule = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const payload = {
        ...ruleForm,
        ratePercent: Number(ruleForm.ratePercent || 0),
        fixedAmount: Number(ruleForm.fixedAmount || 0),
        priority: Number(ruleForm.priority || 100),
        branchId: ruleForm.branchId || null,
        territoryId: ruleForm.territoryId || null,
        brandId: ruleForm.brandId || null,
        productId: ruleForm.productId || null,
        salesmanId: ruleForm.salesmanId || null,
        effectiveTo: ruleForm.effectiveTo || null,
      };
      if (editingRule) {
        await apiFetch(`/api/v1/commissions/rules/${editingRule.id}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        setMsg({ text: `Created version v${Number(editingRule.versionNo) + 1} for ${editingRule.ruleCode}; historical version preserved.`, type: 'success' });
      } else {
        await apiFetch('/api/v1/commissions/rules', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        setMsg({ text: 'Commission rule created.', type: 'success' });
      }
      setOpenRule(false);
      load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleDeactivateRule = async (id: string) => {
    try {
      await apiFetch(`/api/v1/commissions/rules/${id}/deactivate`, { method: 'POST', body: JSON.stringify({}) });
      setMsg({ text: 'Rule deactivated; historical records retained.', type: 'success' });
      load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const openNewSlabModal = () => {
    setEditingSlab(null);
    setSlabForm({
      planCode: `SLAB-${String((data.slabs || []).length + 1).padStart(3, '0')}`,
      planName: '',
      incentiveType: 'SALES_TARGET',
      branchId: '',
      territoryId: '',
      minAchievementPct: '100',
      maxAchievementPct: '119.99',
      rewardMode: 'FIXED_BONUS',
      rewardValue: '15000',
      effectiveFrom: `${periodMonth}-01`,
      effectiveTo: '',
      notes: '',
    });
    setOpenSlab(true);
  };

  const openVersionSlabModal = (s: any) => {
    setEditingSlab(s);
    setSlabForm({
      planCode: s.planCode,
      planName: s.planName,
      incentiveType: s.incentiveType,
      branchId: s.branchId || '',
      territoryId: s.territoryId || '',
      minAchievementPct: String(Number(s.minAchievementPct)),
      maxAchievementPct: s.maxAchievementPct !== null ? String(Number(s.maxAchievementPct)) : '',
      rewardMode: s.rewardMode,
      rewardValue: String(Number(s.rewardValue)),
      effectiveFrom: new Date().toISOString().slice(0, 10),
      effectiveTo: '',
      notes: s.notes || '',
    });
    setOpenSlab(true);
  };

  const handleSaveSlab = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const payload = {
        ...slabForm,
        minAchievementPct: Number(slabForm.minAchievementPct),
        maxAchievementPct: slabForm.maxAchievementPct ? Number(slabForm.maxAchievementPct) : null,
        rewardValue: Number(slabForm.rewardValue),
        branchId: slabForm.branchId || null,
        territoryId: slabForm.territoryId || null,
        effectiveTo: slabForm.effectiveTo || null,
      };
      if (editingSlab) {
        await apiFetch(`/api/v1/commissions/slabs/${editingSlab.id}`, { method: 'PUT', body: JSON.stringify(payload) });
        setMsg({ text: `Created slab version v${Number(editingSlab.versionNo) + 1} for ${editingSlab.planCode}.`, type: 'success' });
      } else {
        await apiFetch('/api/v1/commissions/slabs', { method: 'POST', body: JSON.stringify(payload) });
        setMsg({ text: 'Incentive achievement slab saved.', type: 'success' });
      }
      setOpenSlab(false);
      load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleSavePolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/commissions/policy', { method: 'PUT', body: JSON.stringify(policyForm) });
      setMsg({ text: 'Company commission policy updated.', type: 'success' });
      load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleCalculate = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await apiFetch<any>('/api/v1/commissions/calculate', {
        method: 'POST',
        body: JSON.stringify({
          periodMonth: calcForm.periodMonth,
          branchId: calcForm.branchId || null,
          autoSubmitForApproval: calcForm.autoSubmitForApproval,
          notes: calcForm.notes || undefined,
          idempotencyKey: `COMM-${calcForm.periodMonth}-${calcForm.branchId || 'ALL'}-${Date.now()}`,
        }),
      });
      setOpenCalc(false);
      setPeriodMonth(calcForm.periodMonth);
      setMsg({
        text: `Calculated commissions for ${res.statements?.length || 0} salesman statements (${formatPKR(res.run?.totalPayableAmount || 0)}).`,
        type: 'success',
      });
      load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleApproveRun = async (id: string) => {
    try {
      await apiFetch(`/api/v1/commissions/runs/${id}/approve`, { method: 'POST' });
      setMsg({ text: 'Commission run approved and unlocked for payroll posting.', type: 'success' });
      load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleSubmitRun = async (id: string) => {
    try {
      await apiFetch(`/api/v1/commissions/runs/${id}/submit`, { method: 'POST' });
      setMsg({ text: 'Commission run submitted for management approval.', type: 'success' });
      load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleApproveStatement = async (id: string) => {
    try {
      await apiFetch(`/api/v1/commissions/statements/${id}/approve`, { method: 'POST' });
      setMsg({ text: 'Salesman incentive statement approved.', type: 'success' });
      load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleConfirmReject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!openReject) return;
    try {
      const url =
        openReject.kind === 'run'
          ? `/api/v1/commissions/runs/${openReject.id}/reject`
          : `/api/v1/commissions/statements/${openReject.id}/reject`;
      await apiFetch(url, { method: 'POST', body: JSON.stringify({ reason: rejectReason || 'Rejected by management' }) });
      setOpenReject(null);
      setRejectReason('');
      setMsg({ text: 'Commission record rejected. Duplicate lock released for recalculation.', type: 'success' });
      load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handlePostToPayroll = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!openPayrollPost) return;
    try {
      const res = await apiFetch<any>(`/api/v1/commissions/runs/${openPayrollPost.id}/post-to-payroll`, {
        method: 'POST',
        body: JSON.stringify({ paidFromAccountId: payrollAccountId }),
      });
      setOpenPayrollPost(null);
      setMsg({
        text: `Posted ${res.statementsPosted} approved statements (${formatPKR(res.incentivesIncluded)}) to HR Payroll & GL.`,
        type: 'success',
      });
      load();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const openStatementModal = async (id: string) => {
    try {
      const detail = await apiFetch<any>(`/api/v1/commissions/statements/${id}`);
      setStatementDetail(detail);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const tabs: { key: SubTab; label: string; hideForSelf?: boolean }[] = [
    { key: 'runs', label: 'Monthly Runs & Approvals' },
    { key: 'statements', label: 'Incentive Statements' },
    { key: 'ranking', label: 'Performance Ranking' },
    { key: 'rules', label: 'Commission Rules & History', hideForSelf: true },
    { key: 'slabs_policy', label: 'Achievement Slabs & Policy', hideForSelf: true },
  ];

  return (
    <div>
      <PageHeader
        title="Salesman Commission & Incentive Management"
        subtitle={
          data.isSalesmanSelfView
            ? 'Personal monthly incentive statements, achievement tracking, and performance leaderboard'
            : 'Versioned product/brand/territory rules, recovery slabs, approval workflow, and GL-integrated Payroll payouts'
        }
        exportData={data.statements || []}
        exportFilename={`commissions_${periodMonth}`}
        onPrint
        primaryAction={
          !data.isSalesmanSelfView && can('commissions', 'create')
            ? {
                label: 'Calculate Monthly Run',
                onClick: () => {
                  setCalcForm({ ...calcForm, periodMonth, branchId: branchFilter });
                  setOpenCalc(true);
                },
              }
            : undefined
        }
      />

      {msg && <FeedbackBanner message={msg.text} type={msg.type} onDismiss={() => setMsg(null)} />}

      {/* Period & Branch Filter Bar */}
      <div className="bg-white border border-slate-200 rounded-lg p-3 mb-4 flex flex-wrap items-center justify-between gap-3 no-print">
        <div className="flex flex-wrap items-center gap-3 text-xs">
          <label className="flex items-center gap-2 font-medium text-slate-700">
            <span>Period</span>
            <input
              type="month"
              value={periodMonth}
              onChange={(e) => setPeriodMonth(e.target.value)}
              className="px-2.5 py-1.5 border border-slate-300 rounded-md font-mono-num"
            />
          </label>
          {!data.isSalesmanSelfView && (
            <label className="flex items-center gap-2 font-medium text-slate-700">
              <span>Branch</span>
              <select
                value={branchFilter}
                onChange={(e) => setBranchFilter(e.target.value)}
                className="px-2.5 py-1.5 border border-slate-300 rounded-md"
              >
                <option value="">All Branches</option>
                {(data.lookups?.branches || []).map((b: any) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
        {data.policy && (
          <div className="text-[11px] text-slate-600 font-mono-num">
            Policy: <span className="font-semibold text-slate-900">{data.policy.eligibleBasis.replace(/_/g, ' ')}</span> ·{' '}
            {data.policy.taxBasis.replace(/_/g, ' ')} · Returns {data.policy.deductReturns ? 'Deducted' : 'Ignored'} · Credit Notes{' '}
            {data.policy.deductCreditNotes ? 'Deducted' : 'Ignored'}
          </div>
        )}
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 mb-5">
        <StatTile label={`Payable (${periodMonth})`} value={formatPKR(data.kpis?.totalPayable || 0)} tone="emerald" />
        <StatTile label="Approved / Payroll Posted" value={formatPKR(data.kpis?.approvedPayable || 0)} meta={`${data.kpis?.postedToPayrollCount || 0} posted to payroll`} />
        <StatTile
          label="Pending Management Approval"
          value={String(data.kpis?.pendingApprovalCount || 0)}
          meta="Statements awaiting review"
          tone={(data.kpis?.pendingApprovalCount || 0) > 0 ? 'amber' : 'neutral'}
        />
        <StatTile
          label="Active Rules & Slabs"
          value={`${data.kpis?.activeRulesCount || 0} Rules · ${data.kpis?.activeSlabsCount || 0} Slabs`}
          meta="Historical versions retained"
        />
      </div>

      {/* Sub-Tabs */}
      <div className="border-b border-slate-200 mb-4 flex flex-wrap gap-1 no-print">
        {tabs
          .filter((t) => !(data.isSalesmanSelfView && t.hideForSelf))
          .map((t) => (
            <button
              key={t.key}
              type="button"
              onClick={() => setSubTab(t.key)}
              className={`px-3.5 py-2 text-xs font-semibold border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                subTab === t.key
                  ? 'border-[#14532D] text-[#14532D] bg-white'
                  : 'border-transparent text-slate-500 hover:text-slate-800'
              }`}
            >
              {t.label}
            </button>
          ))}
      </div>

      {/* TAB 1: Monthly Runs & Approvals */}
      {subTab === 'runs' && (
        <DataTable
          rows={data.runs || []}
          emptyMessage="No monthly commission runs calculated yet. Click 'Calculate Monthly Run' to compute commissions."
          searchPlaceholder="Search run # or period..."
          searchFilter={(r, q) =>
            (r.runNumber || '').toLowerCase().includes(q) || (r.periodMonth || '').toLowerCase().includes(q)
          }
          columns={[
            {
              key: 'run',
              header: 'Run #',
              render: (r) => (
                <div>
                  <div className="font-mono-num font-semibold text-slate-900">{r.runNumber}</div>
                  <div className="text-[11px] text-slate-500">{r.branchName} · {r.salesmenCount} salesmen</div>
                </div>
              ),
            },
            { key: 'per', header: 'Period', render: (r) => <span className="font-mono-num font-medium">{r.periodMonth}</span> },
            { key: 'netSales', header: 'Net Eligible Sales', align: 'right', render: (r) => formatPKR(r.totalNetSales) },
            { key: 'ret', header: 'Returns + CN Ded.', align: 'right', render: (r) => formatPKR(Number(r.totalReturnsDeducted) + Number(r.totalCreditNotesDeducted)) },
            { key: 'coll', header: 'Collections', align: 'right', render: (r) => formatPKR(r.totalCollections) },
            {
              key: 'pay',
              header: 'Total Payable',
              align: 'right',
              render: (r) => <span className="font-semibold text-[#059669]">{formatPKR(r.totalPayableAmount)}</span>,
            },
            { key: 'st', header: 'Status', render: (r) => <StatusText status={r.status} /> },
            {
              key: 'act',
              header: 'Workflow',
              render: (r) => (
                <div className="flex flex-wrap items-center gap-2 whitespace-nowrap">
                  {r.status === 'CALCULATED' && can('commissions', 'edit') && (
                    <button type="button" onClick={() => handleSubmitRun(r.id)} className="text-amber-700 font-semibold hover:underline">
                      Submit
                    </button>
                  )}
                  {(r.status === 'CALCULATED' || r.status === 'PENDING_APPROVAL') && can('commissions', 'approve') && (
                    <button type="button" onClick={() => handleApproveRun(r.id)} className="text-[#14532D] font-semibold hover:underline">
                      Approve
                    </button>
                  )}
                  {r.status === 'APPROVED' && can('commissions', 'approve') && (
                    <button
                      type="button"
                      onClick={() => setOpenPayrollPost(r)}
                      className="px-2 py-1 bg-[#14532D] text-white rounded text-[11px] font-semibold hover:bg-[#0F3F22]"
                    >
                      Post to Payroll
                    </button>
                  )}
                  {r.status !== 'POSTED_TO_PAYROLL' && r.status !== 'REJECTED' && can('commissions', 'reject') && (
                    <button
                      type="button"
                      onClick={() => setOpenReject({ kind: 'run', id: r.id, label: r.runNumber })}
                      className="text-red-700 font-semibold hover:underline"
                    >
                      Reject
                    </button>
                  )}
                </div>
              ),
            },
          ]}
        />
      )}

      {/* TAB 2: Incentive Statements */}
      {subTab === 'statements' && (
        <DataTable
          rows={data.statements || []}
          emptyMessage="No salesman incentive statements generated yet."
          searchPlaceholder="Search salesman, code, or statement #..."
          searchFilter={(s, q) =>
            (s.salesmanName || '').toLowerCase().includes(q) ||
            (s.salesmanCode || '').toLowerCase().includes(q) ||
            (s.statementNumber || '').toLowerCase().includes(q)
          }
          columns={[
            {
              key: 'rank',
              header: 'Rank',
              render: (s) => <span className="font-mono-num font-bold text-slate-800">#{s.performanceRank}</span>,
            },
            {
              key: 'sm',
              header: 'Salesman',
              render: (s) => (
                <div>
                  <div className="font-medium text-slate-900">{s.salesmanName}</div>
                  <div className="text-[11px] text-slate-500 font-mono-num">
                    {s.salesmanCode} · {s.periodMonth} · {s.territoryName}
                  </div>
                </div>
              ),
            },
            {
              key: 'sales',
              header: 'Net Sales (Ach%)',
              align: 'right',
              render: (s) => (
                <div>
                  <div>{formatPKR(s.netEligibleSales)}</div>
                  <div className="text-[11px] text-slate-500">{Number(s.salesAchievementPct).toFixed(1)}% of target</div>
                </div>
              ),
            },
            {
              key: 'rec',
              header: 'Recovered (Ach%)',
              align: 'right',
              render: (s) => (
                <div>
                  <div>{formatPKR(s.recoveredAmount)}</div>
                  <div className="text-[11px] text-slate-500">{Number(s.recoveryAchievementPct).toFixed(1)}% of target</div>
                </div>
              ),
            },
            {
              key: 'comm',
              header: 'Base + Prod/Brand',
              align: 'right',
              render: (s) =>
                formatPKR(
                  Number(s.salesCommissionAmount) +
                    Number(s.productBrandCommissionAmount) +
                    Number(s.fixedMonthlyCommissionAmount)
                ),
            },
            {
              key: 'inc',
              header: 'Target + Recov + Coll Slabs',
              align: 'right',
              render: (s) =>
                formatPKR(
                  Number(s.targetIncentiveAmount) +
                    Number(s.recoveryIncentiveAmount) +
                    Number(s.collectionIncentiveAmount)
                ),
            },
            {
              key: 'tot',
              header: 'Total Payable',
              align: 'right',
              render: (s) => <span className="font-semibold text-[#059669]">{formatPKR(s.totalCommissionPayable)}</span>,
            },
            { key: 'st', header: 'Status', render: (s) => <StatusText status={s.status} /> },
            {
              key: 'act',
              header: 'Actions',
              render: (s) => (
                <div className="flex items-center gap-2 whitespace-nowrap">
                  <button
                    type="button"
                    onClick={() => openStatementModal(s.id)}
                    className="text-[#14532D] font-semibold hover:underline"
                  >
                    Statement
                  </button>
                  {(s.status === 'CALCULATED' || s.status === 'PENDING_APPROVAL') && can('commissions', 'approve') && (
                    <button
                      type="button"
                      onClick={() => handleApproveStatement(s.id)}
                      className="text-emerald-700 font-semibold hover:underline"
                    >
                      Approve
                    </button>
                  )}
                  {s.status !== 'POSTED_TO_PAYROLL' && s.status !== 'REJECTED' && can('commissions', 'reject') && (
                    <button
                      type="button"
                      onClick={() => setOpenReject({ kind: 'statement', id: s.id, label: s.statementNumber })}
                      className="text-red-700 font-semibold hover:underline"
                    >
                      Reject
                    </button>
                  )}
                </div>
              ),
            },
          ]}
        />
      )}

      {/* TAB 3: Salesman Performance Ranking */}
      {subTab === 'ranking' && (
        <DataTable
          rows={data.ranking || []}
          emptyMessage={`No active commission calculation found for ${periodMonth}.`}
          columns={[
            {
              key: 'rank',
              header: 'Rank',
              render: (r) => (
                <span className={`font-mono-num font-bold ${r.performanceRank <= 3 ? 'text-[#14532D]' : 'text-slate-700'}`}>
                  #{r.performanceRank}
                </span>
              ),
            },
            {
              key: 'name',
              header: 'Salesman',
              render: (r) => (
                <div>
                  <div className="font-medium text-slate-900">
                    {r.salesmanName} {r.isSelf ? '(You)' : ''}
                  </div>
                  <div className="text-[11px] text-slate-500 font-mono-num">
                    {r.salesmanCode} · {r.branchName} · {r.territoryName}
                  </div>
                </div>
              ),
            },
            { key: 'sales', header: 'Net Eligible Sales', align: 'right', render: (r) => formatPKR(r.netEligibleSales) },
            { key: 'sach', header: 'Sales Target %', align: 'right', render: (r) => `${Number(r.salesAchievementPct).toFixed(1)}%` },
            { key: 'rec', header: 'Recovered Amount', align: 'right', render: (r) => formatPKR(r.recoveredAmount) },
            { key: 'rach', header: 'Recovery Target %', align: 'right', render: (r) => `${Number(r.recoveryAchievementPct).toFixed(1)}%` },
            {
              key: 'score',
              header: 'Score',
              align: 'right',
              render: (r) => <span className="font-semibold text-slate-900">{Number(r.performanceScore).toFixed(1)}</span>,
            },
            {
              key: 'earned',
              header: 'Incentive Earned',
              align: 'right',
              render: (r) => (r.totalCommissionPayable !== null ? formatPKR(r.totalCommissionPayable) : 'Confidential'),
            },
          ]}
        />
      )}

      {/* TAB 4: Commission Rules & Historical Versions */}
      {subTab === 'rules' && (
        <div>
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <label className="flex items-center gap-2 text-xs text-slate-700">
              <input
                type="checkbox"
                checked={showHistoricalVersions}
                onChange={(e) => setShowHistoricalVersions(e.target.checked)}
              />
              Show historical rule versions (immutable audit trail)
            </label>
            {can('commissions', 'create') && (
              <button
                type="button"
                onClick={openNewRuleModal}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-[#14532D] text-white text-xs font-semibold rounded-md hover:bg-[#0F3F22]"
              >
                <Plus className="w-3.5 h-3.5" />
                Add Commission Rule
              </button>
            )}
          </div>

          <DataTable
            rows={visibleRules}
            emptyMessage="No commission rules configured yet."
            searchPlaceholder="Search rule code, name, or scope..."
            searchFilter={(r, q) =>
              (r.ruleCode || '').toLowerCase().includes(q) ||
              (r.ruleName || '').toLowerCase().includes(q) ||
              (r.ruleScope || '').toLowerCase().includes(q)
            }
            columns={[
              {
                key: 'code',
                header: 'Rule & Version',
                render: (r) => (
                  <div>
                    <div className="font-mono-num font-semibold text-slate-900">
                      {r.ruleCode} · v{r.versionNo}
                    </div>
                    <div className="text-[11px] text-slate-500">{r.ruleName}</div>
                  </div>
                ),
              },
              {
                key: 'scope',
                header: 'Scope & Target',
                render: (r) => (
                  <div>
                    <div className="font-medium text-slate-800">{r.ruleScope} ({r.calcBasis})</div>
                    <div className="text-[11px] text-slate-500">
                      {r.productName || r.brandName || r.territoryName || r.salesmanName || 'Company-Wide'}
                    </div>
                  </div>
                ),
              },
              {
                key: 'rate',
                header: 'Mode & Rate',
                align: 'right',
                render: (r) =>
                  r.commissionMode === 'PERCENTAGE'
                    ? `${Number(r.ratePercent).toFixed(2)}%`
                    : `${formatPKR(r.fixedAmount)} (${r.commissionMode.replace(/_/g, ' ')})`,
              },
              {
                key: 'eff',
                header: 'Effective Dates',
                render: (r) => (
                  <span className="font-mono-num">
                    {r.effectiveFrom} → {r.effectiveTo || 'Open'}
                  </span>
                ),
              },
              { key: 'st', header: 'Version Status', render: (r) => <StatusText status={r.isActive ? 'ACTIVE' : 'HISTORICAL'} /> },
              {
                key: 'act',
                header: 'Actions',
                render: (r) =>
                  r.isActive && can('commissions', 'edit') ? (
                    <div className="flex items-center gap-2 whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => openVersionRuleModal(r)}
                        className="text-[#14532D] font-semibold hover:underline"
                      >
                        New Version
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDeactivateRule(r.id)}
                        className="text-red-700 font-semibold hover:underline"
                      >
                        Retire
                      </button>
                    </div>
                  ) : (
                    <span className="text-slate-400">Immutable</span>
                  ),
              },
            ]}
          />
        </div>
      )}

      {/* TAB 5: Achievement Slabs & Policy */}
      {subTab === 'slabs_policy' && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
          <div className="lg:col-span-2">
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-xs font-semibold text-slate-800">Sales Target, Recovery & Collection Achievement Slabs</h3>
              {can('commissions', 'create') && (
                <button
                  type="button"
                  onClick={openNewSlabModal}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-[#14532D] text-white text-xs font-semibold rounded-md hover:bg-[#0F3F22]"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Add Achievement Slab
                </button>
              )}
            </div>
            <DataTable
              rows={visibleSlabs}
              emptyMessage="No target/recovery/collection achievement slabs configured."
              columns={[
                {
                  key: 'plan',
                  header: 'Plan & Version',
                  render: (s) => (
                    <div>
                      <div className="font-mono-num font-semibold text-slate-900">
                        {s.planCode} · v{s.versionNo}
                      </div>
                      <div className="text-[11px] text-slate-500">{s.planName}</div>
                    </div>
                  ),
                },
                { key: 'type', header: 'Type', render: (s) => s.incentiveType.replace(/_/g, ' ') },
                {
                  key: 'range',
                  header: 'Achievement %',
                  align: 'right',
                  render: (s) =>
                    `${Number(s.minAchievementPct).toFixed(0)}% – ${s.maxAchievementPct !== null ? `${Number(s.maxAchievementPct).toFixed(0)}%` : '∞'}`,
                },
                {
                  key: 'rew',
                  header: 'Reward',
                  align: 'right',
                  render: (s) =>
                    s.rewardMode === 'FIXED_BONUS'
                      ? formatPKR(s.rewardValue)
                      : `${Number(s.rewardValue).toFixed(2)}% (${s.rewardMode.replace(/_/g, ' ')})`,
                },
                { key: 'st', header: 'Status', render: (s) => <StatusText status={s.isActive ? 'ACTIVE' : 'HISTORICAL'} /> },
                {
                  key: 'act',
                  header: 'Actions',
                  render: (s) =>
                    s.isActive && can('commissions', 'edit') ? (
                      <button type="button" onClick={() => openVersionSlabModal(s)} className="text-[#14532D] font-semibold hover:underline">
                        New Version
                      </button>
                    ) : (
                      <span className="text-slate-400">Locked</span>
                    ),
                },
              ]}
            />
          </div>

          {/* Company Commission Policy Card */}
          <div className="bg-white border border-slate-200 rounded-lg p-4">
            <h3 className="text-xs font-semibold text-slate-900 mb-3">Company Commission Policy</h3>
            <form onSubmit={handleSavePolicy} className="space-y-3 text-xs">
              <div>
                <label className="block font-medium text-slate-700 mb-1">Eligible Commission Basis</label>
                <select
                  value={policyForm.eligibleBasis}
                  onChange={(e) => setPolicyForm({ ...policyForm, eligibleBasis: e.target.value })}
                  className="w-full px-3 py-2 border border-slate-300 rounded-md"
                >
                  <option value="HYBRID">Hybrid (Posted Sales + Collections)</option>
                  <option value="POSTED_SALES">Posted Eligible Sales Only</option>
                  <option value="COLLECTED_AMOUNTS">Collected Amounts Only</option>
                </select>
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">Tax Valuation Mode</label>
                <select
                  value={policyForm.taxBasis}
                  onChange={(e) => setPolicyForm({ ...policyForm, taxBasis: e.target.value })}
                  className="w-full px-3 py-2 border border-slate-300 rounded-md"
                >
                  <option value="NET_OF_TAX">Net of GST / Sales Tax</option>
                  <option value="GROSS_TOTAL">Gross Invoice Total (incl. GST)</option>
                </select>
              </div>
              <label className="flex items-center gap-2 text-slate-700">
                <input
                  type="checkbox"
                  checked={policyForm.deductReturns}
                  onChange={(e) => setPolicyForm({ ...policyForm, deductReturns: e.target.checked })}
                />
                Deduct approved sales returns from commission
              </label>
              <label className="flex items-center gap-2 text-slate-700">
                <input
                  type="checkbox"
                  checked={policyForm.deductCreditNotes}
                  onChange={(e) => setPolicyForm({ ...policyForm, deductCreditNotes: e.target.checked })}
                />
                Deduct settled claim credit notes
              </label>
              <label className="flex items-center gap-2 text-slate-700">
                <input
                  type="checkbox"
                  checked={policyForm.excludeFreeItems}
                  onChange={(e) => setPolicyForm({ ...policyForm, excludeFreeItems: e.target.checked })}
                />
                Exclude promotional free scheme units
              </label>
              <label className="flex items-center gap-2 text-slate-700">
                <input
                  type="checkbox"
                  checked={policyForm.requireManagementApproval}
                  onChange={(e) => setPolicyForm({ ...policyForm, requireManagementApproval: e.target.checked })}
                />
                Require management approval before Payroll
              </label>
              <label className="flex items-center gap-2 text-slate-700">
                <input
                  type="checkbox"
                  checked={policyForm.applyDefaultSalesmanRateFallback}
                  onChange={(e) => setPolicyForm({ ...policyForm, applyDefaultSalesmanRateFallback: e.target.checked })}
                />
                Fallback to salesman base rate when no rule matches
              </label>
              {can('commissions', 'edit') && (
                <button
                  type="submit"
                  className="w-full py-2 bg-[#14532D] text-white font-semibold rounded-md hover:bg-[#0F3F22]"
                >
                  Save Commission Policy
                </button>
              )}
            </form>
          </div>
        </div>
      )}

      {/* Modal: Calculate Monthly Run */}
      <Modal open={openCalc} title="Calculate Monthly Commissions & Incentives" onClose={() => setOpenCalc(false)}>
        <form onSubmit={handleCalculate} className="space-y-3 text-xs">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block font-medium text-slate-700 mb-1">Period Month</label>
              <input
                required
                type="month"
                value={calcForm.periodMonth}
                onChange={(e) => setCalcForm({ ...calcForm, periodMonth: e.target.value })}
                className="w-full px-3 py-2 border border-slate-300 rounded-md"
              />
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">Branch Scope (Optional)</label>
              <select
                value={calcForm.branchId}
                onChange={(e) => setCalcForm({ ...calcForm, branchId: e.target.value })}
                className="w-full px-3 py-2 border border-slate-300 rounded-md"
              >
                <option value="">All Branches</option>
                {(data.lookups?.branches || []).map((b: any) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <label className="flex items-center gap-2 text-slate-700">
            <input
              type="checkbox"
              checked={calcForm.autoSubmitForApproval}
              onChange={(e) => setCalcForm({ ...calcForm, autoSubmitForApproval: e.target.checked })}
            />
            Submit run immediately for management approval
          </label>
          <input
            placeholder="Run Notes (Optional)"
            value={calcForm.notes}
            onChange={(e) => setCalcForm({ ...calcForm, notes: e.target.value })}
            className="w-full px-3 py-2 border border-slate-300 rounded-md"
          />
          <div className="p-2.5 bg-slate-50 border border-slate-200 rounded text-[11px] text-slate-600">
            Cancelled/reversed invoices are automatically excluded, approved returns & credit notes are netted, and duplicate calculations for the same salesman & period are blocked.
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setOpenCalc(false)} className="px-4 py-2 border border-slate-300 rounded-md">
              Cancel
            </button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">
              Run Calculation
            </button>
          </div>
        </form>
      </Modal>

      {/* Modal: Create / Version Rule */}
      <Modal
        open={openRule}
        title={editingRule ? `Create New Version for ${editingRule.ruleCode} (v${Number(editingRule.versionNo) + 1})` : 'New Commission Rule'}
        onClose={() => setOpenRule(false)}
      >
        <form onSubmit={handleSaveRule} className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <input
            required
            disabled={Boolean(editingRule)}
            placeholder="Rule Code (RULE-001)"
            value={ruleForm.ruleCode}
            onChange={(e) => setRuleForm({ ...ruleForm, ruleCode: e.target.value })}
            className="px-3 py-2 border border-slate-300 rounded-md disabled:bg-slate-100"
          />
          <input
            required
            placeholder="Rule Name"
            value={ruleForm.ruleName}
            onChange={(e) => setRuleForm({ ...ruleForm, ruleName: e.target.value })}
            className="px-3 py-2 border border-slate-300 rounded-md"
          />
          <select
            value={ruleForm.ruleScope}
            onChange={(e) => setRuleForm({ ...ruleForm, ruleScope: e.target.value })}
            className="px-3 py-2 border border-slate-300 rounded-md"
          >
            <option value="GLOBAL">Global (All Sales)</option>
            <option value="TERRITORY">Territory-Wise</option>
            <option value="BRAND">Brand-Wise</option>
            <option value="PRODUCT">Product-Wise</option>
            <option value="SALESMAN">Salesman-Specific</option>
          </select>
          <select
            value={ruleForm.calcBasis}
            onChange={(e) => setRuleForm({ ...ruleForm, calcBasis: e.target.value })}
            className="px-3 py-2 border border-slate-300 rounded-md"
          >
            <option value="SALES">Posted Sales Basis</option>
            <option value="COLLECTION">Collection Receipts Basis</option>
            <option value="RECOVERY">Recovery Target Basis</option>
          </select>
          <select
            value={ruleForm.commissionMode}
            onChange={(e) => setRuleForm({ ...ruleForm, commissionMode: e.target.value })}
            className="px-3 py-2 border border-slate-300 rounded-md"
          >
            <option value="PERCENTAGE">Percentage (%)</option>
            <option value="FIXED_PER_INVOICE">Fixed Per Invoice (Rs.)</option>
            <option value="FIXED_PER_UNIT">Fixed Per Unit Sold (Rs.)</option>
            <option value="FIXED_MONTHLY">Fixed Monthly Stipend (Rs.)</option>
          </select>
          {ruleForm.commissionMode === 'PERCENTAGE' ? (
            <input
              required
              type="number"
              step="0.01"
              placeholder="Rate (%)"
              value={ruleForm.ratePercent}
              onChange={(e) => setRuleForm({ ...ruleForm, ratePercent: e.target.value })}
              className="px-3 py-2 border border-slate-300 rounded-md"
            />
          ) : (
            <input
              required
              type="number"
              step="0.01"
              placeholder="Fixed Amount (Rs.)"
              value={ruleForm.fixedAmount}
              onChange={(e) => setRuleForm({ ...ruleForm, fixedAmount: e.target.value })}
              className="px-3 py-2 border border-slate-300 rounded-md"
            />
          )}

          {ruleForm.ruleScope === 'TERRITORY' && (
            <select
              required
              value={ruleForm.territoryId}
              onChange={(e) => setRuleForm({ ...ruleForm, territoryId: e.target.value })}
              className="sm:col-span-2 px-3 py-2 border border-slate-300 rounded-md"
            >
              <option value="">Select Territory</option>
              {(data.lookups?.territories || []).map((t: any) => (
                <option key={t.id} value={t.id}>{t.name}</option>
              ))}
            </select>
          )}
          {ruleForm.ruleScope === 'BRAND' && (
            <select
              required
              value={ruleForm.brandId}
              onChange={(e) => setRuleForm({ ...ruleForm, brandId: e.target.value })}
              className="sm:col-span-2 px-3 py-2 border border-slate-300 rounded-md"
            >
              <option value="">Select Brand</option>
              {(data.lookups?.brands || []).map((b: any) => (
                <option key={b.id} value={b.id}>{b.name}</option>
              ))}
            </select>
          )}
          {ruleForm.ruleScope === 'PRODUCT' && (
            <select
              required
              value={ruleForm.productId}
              onChange={(e) => setRuleForm({ ...ruleForm, productId: e.target.value })}
              className="sm:col-span-2 px-3 py-2 border border-slate-300 rounded-md"
            >
              <option value="">Select Product</option>
              {(data.lookups?.products || []).map((p: any) => (
                <option key={p.id} value={p.id}>{p.sku} — {p.name}</option>
              ))}
            </select>
          )}
          {ruleForm.ruleScope === 'SALESMAN' && (
            <select
              required
              value={ruleForm.salesmanId}
              onChange={(e) => setRuleForm({ ...ruleForm, salesmanId: e.target.value })}
              className="sm:col-span-2 px-3 py-2 border border-slate-300 rounded-md"
            >
              <option value="">Select Salesman</option>
              {(data.lookups?.salesmen || []).map((s: any) => (
                <option key={s.id} value={s.id}>{s.fullName} ({s.salesmanCode})</option>
              ))}
            </select>
          )}

          <div>
            <label className="block text-[11px] text-slate-600 mb-1">Effective From</label>
            <input
              required
              type="date"
              value={ruleForm.effectiveFrom}
              onChange={(e) => setRuleForm({ ...ruleForm, effectiveFrom: e.target.value })}
              className="w-full px-3 py-2 border border-slate-300 rounded-md"
            />
          </div>
          <div>
            <label className="block text-[11px] text-slate-600 mb-1">Priority (Lower Wins)</label>
            <input
              type="number"
              value={ruleForm.priority}
              onChange={(e) => setRuleForm({ ...ruleForm, priority: e.target.value })}
              className="w-full px-3 py-2 border border-slate-300 rounded-md"
            />
          </div>
          <div className="sm:col-span-2 flex justify-end gap-2 mt-2">
            <button type="button" onClick={() => setOpenRule(false)} className="px-4 py-2 border border-slate-300 rounded-md">
              Cancel
            </button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">
              {editingRule ? 'Publish New Version' : 'Save Rule'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Modal: Create / Version Achievement Slab */}
      <Modal
        open={openSlab}
        title={editingSlab ? `New Slab Version: ${editingSlab.planCode}` : 'New Achievement Incentive Slab'}
        onClose={() => setOpenSlab(false)}
      >
        <form onSubmit={handleSaveSlab} className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <input
            required
            disabled={Boolean(editingSlab)}
            placeholder="Plan Code (SLAB-001)"
            value={slabForm.planCode}
            onChange={(e) => setSlabForm({ ...slabForm, planCode: e.target.value })}
            className="px-3 py-2 border border-slate-300 rounded-md disabled:bg-slate-100"
          />
          <input
            required
            placeholder="Plan Name"
            value={slabForm.planName}
            onChange={(e) => setSlabForm({ ...slabForm, planName: e.target.value })}
            className="px-3 py-2 border border-slate-300 rounded-md"
          />
          <select
            value={slabForm.incentiveType}
            onChange={(e) => setSlabForm({ ...slabForm, incentiveType: e.target.value })}
            className="px-3 py-2 border border-slate-300 rounded-md"
          >
            <option value="SALES_TARGET">Sales Target Achievement</option>
            <option value="RECOVERY_TARGET">Recovery Target Achievement</option>
            <option value="COLLECTION_BASED">Collection Ratio Incentive</option>
          </select>
          <select
            value={slabForm.rewardMode}
            onChange={(e) => setSlabForm({ ...slabForm, rewardMode: e.target.value })}
            className="px-3 py-2 border border-slate-300 rounded-md"
          >
            <option value="FIXED_BONUS">Fixed Bonus (Rs.)</option>
            <option value="PERCENT_OF_ACHIEVED">% of Achieved Value</option>
            <option value="PERCENT_OF_SURPLUS">% of Target Surplus</option>
          </select>
          <input
            required
            type="number"
            step="0.01"
            placeholder="Min Achievement (%)"
            value={slabForm.minAchievementPct}
            onChange={(e) => setSlabForm({ ...slabForm, minAchievementPct: e.target.value })}
            className="px-3 py-2 border border-slate-300 rounded-md"
          />
          <input
            type="number"
            step="0.01"
            placeholder="Max Achievement (%) (blank = ∞)"
            value={slabForm.maxAchievementPct}
            onChange={(e) => setSlabForm({ ...slabForm, maxAchievementPct: e.target.value })}
            className="px-3 py-2 border border-slate-300 rounded-md"
          />
          <input
            required
            type="number"
            step="0.01"
            placeholder="Reward Value (Rs. or %)"
            value={slabForm.rewardValue}
            onChange={(e) => setSlabForm({ ...slabForm, rewardValue: e.target.value })}
            className="px-3 py-2 border border-slate-300 rounded-md"
          />
          <input
            required
            type="date"
            value={slabForm.effectiveFrom}
            onChange={(e) => setSlabForm({ ...slabForm, effectiveFrom: e.target.value })}
            className="px-3 py-2 border border-slate-300 rounded-md"
          />
          <div className="sm:col-span-2 flex justify-end gap-2 mt-2">
            <button type="button" onClick={() => setOpenSlab(false)} className="px-4 py-2 border border-slate-300 rounded-md">
              Cancel
            </button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">
              Save Slab
            </button>
          </div>
        </form>
      </Modal>

      {/* Modal: Post Approved Commission Run to Payroll */}
      <Modal
        open={Boolean(openPayrollPost)}
        title={`Post Approved Incentives to Payroll (${openPayrollPost?.periodMonth || ''})`}
        onClose={() => setOpenPayrollPost(null)}
      >
        <form onSubmit={handlePostToPayroll} className="space-y-3 text-xs">
          <div className="p-3 bg-emerald-50 border border-emerald-200 rounded text-emerald-900">
            Approved Payable: <span className="font-mono-num font-bold">{formatPKR(openPayrollPost?.totalPayableAmount || 0)}</span> across{' '}
            {openPayrollPost?.salesmenCount || 0} salesmen. This will integrate incentives into HR Payroll items and post balanced Double-Entry Accounting entries.
          </div>
          <div>
            <label className="block font-medium text-slate-700 mb-1">Disbursement Bank / Cash Account</label>
            <select
              required
              value={payrollAccountId}
              onChange={(e) => setPayrollAccountId(e.target.value)}
              className="w-full px-3 py-2 border border-slate-300 rounded-md"
            >
              <option value="">Select Bank / Cash Account</option>
              {(data.lookups?.cashBankAccounts || []).map((a: any) => (
                <option key={a.id} value={a.id}>
                  {a.accountCode} — {a.accountName}
                </option>
              ))}
            </select>
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setOpenPayrollPost(null)} className="px-4 py-2 border border-slate-300 rounded-md">
              Cancel
            </button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">
              Confirm & Post to Payroll
            </button>
          </div>
        </form>
      </Modal>

      {/* Modal: Reject Run or Statement */}
      <Modal
        open={Boolean(openReject)}
        title={`Reject ${openReject?.label || ''}`}
        onClose={() => setOpenReject(null)}
      >
        <form onSubmit={handleConfirmReject} className="space-y-3 text-xs">
          <input
            required
            placeholder="Reason for rejection"
            value={rejectReason}
            onChange={(e) => setRejectReason(e.target.value)}
            className="w-full px-3 py-2 border border-slate-300 rounded-md"
          />
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setOpenReject(null)} className="px-4 py-2 border border-slate-300 rounded-md">
              Cancel
            </button>
            <button type="submit" className="px-4 py-2 bg-red-700 text-white font-semibold rounded-md">
              Reject & Release Period Lock
            </button>
          </div>
        </form>
      </Modal>

      {/* Modal: Detailed Printable Incentive Statement */}
      <Modal
        open={Boolean(statementDetail)}
        title={`Incentive Statement · ${statementDetail?.statement?.statementNumber || ''}`}
        onClose={() => setStatementDetail(null)}
      >
        {statementDetail && (
          <div className="space-y-4 text-xs">
            <div className="flex items-start justify-between border-b border-slate-200 pb-3">
              <div>
                <div className="text-sm font-bold text-slate-900">
                  {statementDetail.salesman?.fullName} ({statementDetail.salesman?.salesmanCode})
                </div>
                <div className="text-slate-500">
                  {statementDetail.branchName} · {statementDetail.territoryName} · Period {statementDetail.statement.periodMonth}
                </div>
              </div>
              <div className="text-right">
                <StatusText status={statementDetail.statement.status} />
                <div className="text-[11px] text-slate-500 mt-0.5">Rank #{statementDetail.statement.performanceRank}</div>
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              <div className="p-2.5 bg-slate-50 border border-slate-200 rounded">
                <div className="text-[11px] text-slate-500">Gross Eligible Sales</div>
                <div className="font-mono-num font-semibold">{formatPKR(statementDetail.statement.eligibleGrossSales)}</div>
              </div>
              <div className="p-2.5 bg-slate-50 border border-slate-200 rounded">
                <div className="text-[11px] text-slate-500">Returns + CN Deducted</div>
                <div className="font-mono-num font-semibold text-red-700">
                  -{formatPKR(Number(statementDetail.statement.returnsDeducted) + Number(statementDetail.statement.creditNotesDeducted))}
                </div>
              </div>
              <div className="p-2.5 bg-slate-50 border border-slate-200 rounded">
                <div className="text-[11px] text-slate-500">Net Sales ({Number(statementDetail.statement.salesAchievementPct).toFixed(1)}%)</div>
                <div className="font-mono-num font-semibold">{formatPKR(statementDetail.statement.netEligibleSales)}</div>
              </div>
              <div className="p-2.5 bg-emerald-50 border border-emerald-200 rounded">
                <div className="text-[11px] text-emerald-800">Total Payable</div>
                <div className="font-mono-num font-bold text-[#059669]">{formatPKR(statementDetail.statement.totalCommissionPayable)}</div>
              </div>
            </div>

            <div>
              <h4 className="font-semibold text-slate-800 mb-1.5">Commission & Incentive Line Breakdown</h4>
              <div className="border border-slate-200 rounded overflow-hidden max-h-64 overflow-y-auto">
                <table className="w-full text-left border-collapse text-[11px]">
                  <thead className="bg-slate-50 border-b border-slate-200">
                    <tr>
                      <th className="py-2 px-2.5">Source</th>
                      <th className="py-2 px-2.5">Rule / Slab Applied</th>
                      <th className="py-2 px-2.5 text-right">Base</th>
                      <th className="py-2 px-2.5 text-right">Rate</th>
                      <th className="py-2 px-2.5 text-right">Amount</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {(statementDetail.lines || []).map((l: any) => (
                      <tr key={l.id}>
                        <td className="py-1.5 px-2.5 font-mono-num">
                          <div>{l.sourceNumber || l.sourceType}</div>
                          <div className="text-[10px] text-slate-400">{l.sourceDate || ''}</div>
                        </td>
                        <td className="py-1.5 px-2.5">{l.ruleSummary}</td>
                        <td className="py-1.5 px-2.5 text-right font-mono-num">{formatPKR(l.baseAmount)}</td>
                        <td className="py-1.5 px-2.5 text-right font-mono-num">
                          {l.commissionMode === 'PERCENTAGE' || String(l.commissionMode).startsWith('PERCENT')
                            ? `${Number(l.rateApplied).toFixed(2)}%`
                            : formatPKR(l.rateApplied)}
                        </td>
                        <td className={`py-1.5 px-2.5 text-right font-mono-num font-semibold ${Number(l.commissionAmount) < 0 ? 'text-red-700' : 'text-slate-900'}`}>
                          {formatPKR(l.commissionAmount)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2 border-t border-slate-200 no-print">
              <button
                type="button"
                onClick={() => window.print()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 border border-slate-300 rounded-md font-medium"
              >
                <Printer className="w-3.5 h-3.5" />
                Print Statement
              </button>
              <button
                type="button"
                onClick={() => setStatementDetail(null)}
                className="px-4 py-1.5 bg-[#14532D] text-white font-semibold rounded-md"
              >
                Close
              </button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
