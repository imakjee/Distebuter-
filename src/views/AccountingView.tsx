import React, { useEffect, useMemo, useState } from 'react';
import { apiFetch } from '../lib/api.ts';
import { formatPKR, formatPKTDate } from '../lib/pk-validators.ts';
import { useAuth } from '../context/AuthContext.tsx';
import { DataTable, FeedbackBanner, Modal, PageHeader, StatTile, StatusText } from '../components/ErpUi.tsx';

type MainTab =
  | 'statements'
  | 'ledger'
  | 'closing'
  | 'bank_rec'
  | 'centers'
  | 'branch_cons'
  | 'aging_tax_exp';

type StatementSubTab = 'pnl' | 'bs' | 'cf' | 'tb' | 'coa';

export function AccountingView() {
  const { erpUser, companyBranches, accessibleCompanies, can } = useAuth();
  const [mainTab, setMainTab] = useState<MainTab>('statements');
  const [stmtTab, setStmtTab] = useState<StatementSubTab>('pnl');
  const [msg, setMsg] = useState<{ text: string; type: 'error' | 'success' } | null>(null);
  const [loading, setLoading] = useState(false);

  const [overview, setOverview] = useState<any>({
    accounts: [],
    entries: [],
    expenses: [],
    taxRecords: [],
    trialBalance: [],
    trialBalanceTotals: {},
    financialYears: [],
    accountingPeriods: [],
    costCenters: [],
    profitCenters: [],
    bankReconciliations: [],
    openingBalances: [],
  });

  // Shared statement filters
  const [filters, setFilters] = useState({
    financialYearId: '',
    fromDate: '',
    toDate: '',
    branchId: '',
    costCenterId: '',
    profitCenterId: '',
  });

  // Statement payloads
  const [pnlData, setPnlData] = useState<any>(null);
  const [bsData, setBsData] = useState<any>(null);
  const [cfData, setCfData] = useState<any>(null);
  const [tbData, setTbData] = useState<any>(null);

  // General Ledger state
  const [glFilter, setGlFilter] = useState({ accountId: '', voucherType: '', search: '' });
  const [glData, setGlData] = useState<any>(null);

  // Branch & Consolidated state
  const [branchReport, setBranchReport] = useState<any>(null);
  const [consolidatedReport, setConsolidatedReport] = useState<any>(null);
  const [selectedConsCompanies, setSelectedConsCompanies] = useState<string[]>([]);

  // Centers performance
  const [centersPerf, setCentersPerf] = useState<any>({ costCenters: [], profitCenters: [] });

  // Aging, Tax, Expenses
  const [agingData, setAgingData] = useState<any>(null);
  const [taxData, setTaxData] = useState<any>(null);
  const [taxPeriodFilter, setTaxPeriodFilter] = useState('');
  const [expenseAnalysis, setExpenseAnalysis] = useState<any>(null);

  // Bank reconciliation workspace
  const [selectedRecId, setSelectedRecId] = useState('');
  const [recDetail, setRecDetail] = useState<any>(null);
  const [selectedStmtLineId, setSelectedStmtLineId] = useState('');

  // Modals
  const [openAccountModal, setOpenAccountModal] = useState(false);
  const [openJvModal, setOpenJvModal] = useState(false);
  const [reverseTarget, setReverseTarget] = useState<any>(null);
  const [reverseForm, setReverseForm] = useState({
    reason: '',
    reversalDate: new Date().toISOString().slice(0, 10),
  });
  const [openExpModal, setOpenExpModal] = useState(false);
  const [openFyModal, setOpenFyModal] = useState(false);
  const [closeFyTarget, setCloseFyTarget] = useState<any>(null);
  const [carryFwdTarget, setCarryFwdTarget] = useState<any>(null);
  const [reopenTarget, setReopenTarget] = useState<any>(null);
  const [reopenReason, setReopenReason] = useState('');
  const [openCcModal, setOpenCcModal] = useState(false);
  const [openPcModal, setOpenPcModal] = useState(false);
  const [openRecModal, setOpenRecModal] = useState(false);
  const [openStmtLineModal, setOpenStmtLineModal] = useState(false);

  // Forms
  const [accForm, setAccForm] = useState({
    accountCode: '',
    accountName: '',
    accountType: 'EXPENSE',
    subType: 'GENERAL',
    cashFlowCategory: 'OPERATING',
    openingBalance: '0',
  });

  const [jvHeader, setJvHeader] = useState({
    voucherType: 'JV',
    entryDate: new Date().toISOString().slice(0, 10),
    branchId: '',
    description: '',
  });
  const [jvLines, setJvLines] = useState<
    { accountId: string; debit: string; credit: string; costCenterId: string; profitCenterId: string; narration: string }[]
  >([
    { accountId: '', debit: '', credit: '0', costCenterId: '', profitCenterId: '', narration: '' },
    { accountId: '', debit: '0', credit: '', costCenterId: '', profitCenterId: '', narration: '' },
  ]);

  const [expForm, setExpForm] = useState({
    branchId: '',
    expenseAccountId: '',
    paidFromAccountId: '',
    costCenterId: '',
    profitCenterId: '',
    expenseCategory: 'OPERATING',
    amount: '',
    expenseDate: new Date().toISOString().slice(0, 10),
    description: '',
  });

  const [fyForm, setFyForm] = useState({
    label: 'FY 2027-28',
    startDate: '2027-07-01',
    endDate: '2028-06-30',
    autoGeneratePeriods: true,
  });
  const [closeFyForm, setCloseFyForm] = useState({
    retainedEarningsAccountId: '',
    notes: 'Year-end statutory closing',
    carryForward: true,
    nextFyLabel: '',
    nextStartDate: '',
    nextEndDate: '',
  });
  const [cfForm, setCfForm] = useState({
    targetFinancialYearId: '',
    nextFyLabel: '',
    nextStartDate: '',
    nextEndDate: '',
  });

  const [ccForm, setCcForm] = useState({
    code: '',
    name: '',
    branchId: '',
    centerType: 'DEPARTMENT',
    managerName: '',
    budgetAmount: '0',
  });
  const [pcForm, setPcForm] = useState({
    code: '',
    name: '',
    branchId: '',
    segment: 'PRIMARY_DISTRIBUTION',
    targetRevenue: '0',
    targetProfit: '0',
  });

  const [recForm, setRecForm] = useState({
    bankAccountId: '',
    branchId: '',
    statementDate: new Date().toISOString().slice(0, 10),
    periodStart: new Date(new Date().getFullYear(), new Date().getMonth(), 1).toISOString().slice(0, 10),
    periodEnd: new Date().toISOString().slice(0, 10),
    statementOpeningBalance: '0',
    statementClosingBalance: '0',
    notes: '',
  });
  const [stmtLineForm, setStmtLineForm] = useState({
    txnDate: new Date().toISOString().slice(0, 10),
    referenceNo: '',
    description: '',
    debitAmount: '0',
    creditAmount: '0',
  });

  const canConsolidated = Boolean(erpUser?.isSuperAdmin || erpUser?.roleCode === 'GROUP_ADMIN');

  const queryQS = useMemo(() => {
    const sp = new URLSearchParams();
    if (filters.financialYearId) sp.set('financialYearId', filters.financialYearId);
    if (filters.fromDate) sp.set('fromDate', filters.fromDate);
    if (filters.toDate) sp.set('toDate', filters.toDate);
    if (filters.branchId) sp.set('branchId', filters.branchId);
    if (filters.costCenterId) sp.set('costCenterId', filters.costCenterId);
    if (filters.profitCenterId) sp.set('profitCenterId', filters.profitCenterId);
    return sp.toString();
  }, [filters]);

  const loadCore = async () => {
    setLoading(true);
    try {
      const qs = queryQS ? `?${queryQS}` : '';
      const ov = await apiFetch<any>(`/api/v1/accounting/overview${qs}`);
      setOverview(ov);

      const [pnl, bs, cf, tb] = await Promise.all([
        apiFetch<any>(`/api/v1/accounting/statements/profit-loss${qs}`),
        apiFetch<any>(`/api/v1/accounting/statements/balance-sheet${qs}`),
        apiFetch<any>(`/api/v1/accounting/statements/cash-flow${qs}`),
        apiFetch<any>(`/api/v1/accounting/statements/trial-balance${qs}`),
      ]);
      setPnlData(pnl);
      setBsData(bs);
      setCfData(cf);
      setTbData(tb);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    } finally {
      setLoading(false);
    }
  };

  const loadLedger = async () => {
    try {
      const sp = new URLSearchParams(queryQS);
      if (glFilter.accountId) sp.set('accountId', glFilter.accountId);
      if (glFilter.voucherType) sp.set('voucherType', glFilter.voucherType);
      if (glFilter.search) sp.set('search', glFilter.search);
      const data = await apiFetch<any>(`/api/v1/accounting/ledger?${sp.toString()}`);
      setGlData(data);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const loadCentersPerf = async () => {
    try {
      const qs = queryQS ? `?${queryQS}` : '';
      setCentersPerf(await apiFetch<any>(`/api/v1/accounting/centers/performance${qs}`));
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const loadBranchAndConsolidated = async () => {
    try {
      const qs = queryQS ? `?${queryQS}` : '';
      setBranchReport(await apiFetch<any>(`/api/v1/accounting/reports/branch-wise${qs}`));
      if (canConsolidated) {
        const sp = new URLSearchParams(queryQS);
        if (selectedConsCompanies.length > 0) sp.set('companyIds', selectedConsCompanies.join(','));
        setConsolidatedReport(await apiFetch<any>(`/api/v1/accounting/reports/consolidated?${sp.toString()}`));
      }
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const loadAgingTaxExpenses = async () => {
    try {
      const qs = queryQS ? `?${queryQS}` : '';
      const taxQs = taxPeriodFilter ? `?periodMonth=${taxPeriodFilter}` : '';
      const [ag, tx, ex] = await Promise.all([
        apiFetch<any>(`/api/v1/accounting/reports/aging${qs}`),
        apiFetch<any>(`/api/v1/accounting/reports/tax${taxQs}`),
        apiFetch<any>(`/api/v1/accounting/reports/expenses${qs}`),
      ]);
      setAgingData(ag);
      setTaxData(tx);
      setExpenseAnalysis(ex);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const loadBankRecDetail = async (recId: string) => {
    if (!recId) return;
    try {
      setRecDetail(await apiFetch<any>(`/api/v1/accounting/bank-reconciliations/${recId}`));
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  useEffect(() => {
    loadCore();
  }, [erpUser?.companyId, queryQS]);

  useEffect(() => {
    if (mainTab === 'ledger') loadLedger();
    if (mainTab === 'centers') loadCentersPerf();
    if (mainTab === 'branch_cons') loadBranchAndConsolidated();
    if (mainTab === 'aging_tax_exp') loadAgingTaxExpenses();
    if (mainTab === 'bank_rec' && selectedRecId) loadBankRecDetail(selectedRecId);
  }, [mainTab, queryQS, erpUser?.companyId, selectedConsCompanies.join(','), taxPeriodFilter]);

  // Actions
  const handleCreateAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/accounting/accounts', { method: 'POST', body: JSON.stringify(accForm) });
      setOpenAccountModal(false);
      setAccForm({ accountCode: '', accountName: '', accountType: 'EXPENSE', subType: 'GENERAL', cashFlowCategory: 'OPERATING', openingBalance: '0' });
      setMsg({ text: 'Chart of Accounts head added.', type: 'success' });
      loadCore();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const jvTotals = useMemo(() => {
    const dr = jvLines.reduce((s, l) => s + (Number(l.debit) || 0), 0);
    const cr = jvLines.reduce((s, l) => s + (Number(l.credit) || 0), 0);
    return { dr, cr, diff: dr - cr };
  }, [jvLines]);

  const handlePostJv = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/accounting/journal-entries', {
        method: 'POST',
        body: JSON.stringify({
          voucherType: jvHeader.voucherType,
          entryDate: jvHeader.entryDate,
          branchId: jvHeader.branchId || null,
          description: jvHeader.description,
          lines: jvLines.map((l) => ({
            accountId: l.accountId,
            debit: Number(l.debit) || 0,
            credit: Number(l.credit) || 0,
            costCenterId: l.costCenterId || null,
            profitCenterId: l.profitCenterId || null,
            narration: l.narration || undefined,
          })),
        }),
      });
      setOpenJvModal(false);
      setMsg({ text: 'Balanced double-entry journal voucher posted.', type: 'success' });
      loadCore();
      loadLedger();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleReverse = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reverseTarget) return;
    try {
      await apiFetch(`/api/v1/accounting/journal-entries/${reverseTarget.id}/reverse`, {
        method: 'POST',
        body: JSON.stringify(reverseForm),
      });
      setReverseTarget(null);
      setMsg({ text: 'Immutable reversal voucher posted cleanly.', type: 'success' });
      loadCore();
      loadLedger();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handlePostExpense = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/accounting/expenses', {
        method: 'POST',
        body: JSON.stringify({
          ...expForm,
          costCenterId: expForm.costCenterId || null,
          profitCenterId: expForm.profitCenterId || null,
        }),
      });
      setOpenExpModal(false);
      setMsg({ text: 'Expense posted to General Ledger and Cost/Profit Center.', type: 'success' });
      loadCore();
      if (mainTab === 'aging_tax_exp') loadAgingTaxExpenses();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleCreateFy = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/accounting/financial-years', { method: 'POST', body: JSON.stringify(fyForm) });
      setOpenFyModal(false);
      setMsg({ text: 'Financial Year and monthly accounting periods created.', type: 'success' });
      loadCore();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleGeneratePeriods = async (fyId: string) => {
    try {
      await apiFetch(`/api/v1/accounting/financial-years/${fyId}/generate-periods`, { method: 'POST' });
      setMsg({ text: 'Monthly accounting periods generated.', type: 'success' });
      loadCore();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleClosePeriod = async (periodId: string) => {
    try {
      await apiFetch(`/api/v1/accounting/periods/${periodId}/close`, { method: 'POST', body: JSON.stringify({}) });
      setMsg({ text: 'Accounting period closed. Future postings to this month are now blocked.', type: 'success' });
      loadCore();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleReopenPeriod = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reopenTarget) return;
    try {
      await apiFetch(`/api/v1/accounting/periods/${reopenTarget.id}/reopen`, {
        method: 'POST',
        body: JSON.stringify({ reason: reopenReason }),
      });
      setReopenTarget(null);
      setReopenReason('');
      setMsg({ text: 'Accounting period reopened with audit log.', type: 'success' });
      loadCore();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleCloseFy = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!closeFyTarget) return;
    try {
      await apiFetch(`/api/v1/accounting/financial-years/${closeFyTarget.id}/close`, {
        method: 'POST',
        body: JSON.stringify({
          retainedEarningsAccountId: closeFyForm.retainedEarningsAccountId || undefined,
          notes: closeFyForm.notes,
          carryForward: closeFyForm.carryForward,
          nextFyLabel: closeFyForm.nextFyLabel || undefined,
          nextStartDate: closeFyForm.nextStartDate || undefined,
          nextEndDate: closeFyForm.nextEndDate || undefined,
        }),
      });
      setCloseFyTarget(null);
      setMsg({ text: 'Financial Year closed cleanly with P&L transfer and opening balance carry forward.', type: 'success' });
      loadCore();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleCarryForward = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!carryFwdTarget) return;
    try {
      await apiFetch(`/api/v1/accounting/financial-years/${carryFwdTarget.id}/carry-forward`, {
        method: 'POST',
        body: JSON.stringify({
          targetFinancialYearId: cfForm.targetFinancialYearId || undefined,
          nextFyLabel: cfForm.nextFyLabel || undefined,
          nextStartDate: cfForm.nextStartDate || undefined,
          nextEndDate: cfForm.nextEndDate || undefined,
        }),
      });
      setCarryFwdTarget(null);
      setMsg({ text: 'Opening balances carried forward to next Financial Year.', type: 'success' });
      loadCore();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleCreateCostCenter = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/accounting/cost-centers', {
        method: 'POST',
        body: JSON.stringify({ ...ccForm, branchId: ccForm.branchId || null }),
      });
      setOpenCcModal(false);
      setCcForm({ code: '', name: '', branchId: '', centerType: 'DEPARTMENT', managerName: '', budgetAmount: '0' });
      setMsg({ text: 'Cost Center created.', type: 'success' });
      loadCore();
      loadCentersPerf();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleCreateProfitCenter = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/accounting/profit-centers', {
        method: 'POST',
        body: JSON.stringify({ ...pcForm, branchId: pcForm.branchId || null }),
      });
      setOpenPcModal(false);
      setPcForm({ code: '', name: '', branchId: '', segment: 'PRIMARY_DISTRIBUTION', targetRevenue: '0', targetProfit: '0' });
      setMsg({ text: 'Profit Center created.', type: 'success' });
      loadCore();
      loadCentersPerf();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleCreateBankRec = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const detail = await apiFetch<any>('/api/v1/accounting/bank-reconciliations', {
        method: 'POST',
        body: JSON.stringify({ ...recForm, branchId: recForm.branchId || null }),
      });
      setOpenRecModal(false);
      setSelectedRecId(detail.reconciliation.id);
      setRecDetail(detail);
      setMsg({ text: `Bank Reconciliation ${detail.reconciliation.reconciliationNumber} started.`, type: 'success' });
      loadCore();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleAddStmtLine = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedRecId) return;
    try {
      const detail = await apiFetch<any>(`/api/v1/accounting/bank-reconciliations/${selectedRecId}/statement-lines`, {
        method: 'POST',
        body: JSON.stringify(stmtLineForm),
      });
      setRecDetail(detail);
      setOpenStmtLineModal(false);
      setStmtLineForm({ txnDate: new Date().toISOString().slice(0, 10), referenceNo: '', description: '', debitAmount: '0', creditAmount: '0' });
      setMsg({ text: 'Bank statement line added.', type: 'success' });
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleMatchBookLine = async (journalLineId: string | null, stmtIdOverride?: string) => {
    const stmtId = stmtIdOverride || selectedStmtLineId;
    if (!selectedRecId || !stmtId) {
      setMsg({ text: 'Select an unmatched bank statement line first.', type: 'error' });
      return;
    }
    try {
      const detail = await apiFetch<any>(`/api/v1/accounting/bank-reconciliations/${selectedRecId}/match`, {
        method: 'POST',
        body: JSON.stringify({ statementLineId: stmtId, journalLineId }),
      });
      setRecDetail(detail);
      setSelectedStmtLineId('');
      setMsg({ text: journalLineId ? 'Statement line matched to book transaction.' : 'Line unmatched.', type: 'success' });
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handlePostBankAdjustment = async (sl: any) => {
    if (!selectedRecId) return;
    try {
      const adjType = Number(sl.debitAmount) > 0 ? 'BANK_CHARGES' : 'INTEREST_EARNED';
      const detail = await apiFetch<any>(`/api/v1/accounting/bank-reconciliations/${selectedRecId}/adjustment`, {
        method: 'POST',
        body: JSON.stringify({ statementLineId: sl.id, adjustmentType: adjType }),
      });
      setRecDetail(detail);
      setMsg({ text: 'Adjustment voucher posted to GL and matched cleanly.', type: 'success' });
      loadCore();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleFinalizeRec = async () => {
    if (!selectedRecId) return;
    try {
      const detail = await apiFetch<any>(`/api/v1/accounting/bank-reconciliations/${selectedRecId}/finalize`, {
        method: 'POST',
      });
      setRecDetail(detail);
      setMsg({ text: 'Bank Reconciliation finalized and book transactions marked reconciled.', type: 'success' });
      loadCore();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleMarkTaxExported = async () => {
    try {
      const res = await apiFetch<any>('/api/v1/accounting/tax-records/export', {
        method: 'POST',
        body: JSON.stringify({ periodMonth: taxPeriodFilter || undefined }),
      });
      setMsg({ text: `Marked ${res.exportedCount} FBR tax records as EXPORTED.`, type: 'success' });
      loadAgingTaxExpenses();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const bankCashAccounts = useMemo(
    () => (overview.accounts || []).filter((a: any) => a.subType === 'BANK' || a.subType === 'CASH'),
    [overview.accounts]
  );

  return (
    <div>
      <PageHeader
        title="Double-Entry Accounting & Financial Control"
        subtitle="Financial Statements, General Ledger, Period & Year Closing, Cost/Profit Centers, Bank Reconciliation, Aging, and FBR Tax Register"
        exportData={tbData?.rows || overview.trialBalance}
        exportFilename="accounting_trial_balance"
        onPrint
        primaryAction={
          can('accounting', 'create')
            ? { label: 'Post Journal Voucher', onClick: () => setOpenJvModal(true) }
            : undefined
        }
      />
      {msg && <FeedbackBanner message={msg.text} type={msg.type} onDismiss={() => setMsg(null)} />}

      {/* Top KPI Summary */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 mb-4">
        <StatTile
          label="Revenue (Posted)"
          value={formatPKR(pnlData?.summary?.totalRevenue ?? 0)}
          meta={`Gross Margin ${pnlData?.summary?.grossMarginPct ?? 0}%`}
          tone="emerald"
        />
        <StatTile
          label="Net Profit / (Loss)"
          value={formatPKR(pnlData?.summary?.netProfit ?? 0)}
          meta={`Net Margin ${pnlData?.summary?.netMarginPct ?? 0}%`}
          tone={(pnlData?.summary?.netProfit ?? 0) >= 0 ? 'emerald' : 'crimson'}
        />
        <StatTile
          label="Total Assets"
          value={formatPKR(bsData?.summary?.totalAssets ?? 0)}
          meta={bsData?.summary?.isBalanced ? 'Assets = Liabilities + Equity' : 'Check Balance Sheet'}
        />
        <StatTile
          label="Cash & Bank Closing"
          value={formatPKR(cfData?.summary?.closingCashBalance ?? 0)}
          meta={`Trial Balance ${tbData?.totals?.isBalanced ? 'Balanced' : 'Variance'}`}
        />
      </div>

      {/* Main Module Navigation Tabs */}
      <div className="flex flex-wrap items-center justify-between gap-2 mb-4 no-print">
        <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-md">
          {(
            [
              ['statements', 'Financial Statements'],
              ['ledger', 'General Ledger & Vouchers'],
              ['closing', 'Periods & Year Closing'],
              ['bank_rec', 'Bank Reconciliation'],
              ['centers', 'Cost & Profit Centers'],
              ['branch_cons', 'Branch & Consolidated'],
              ['aging_tax_exp', 'Aging, Tax & Expenses'],
            ] as const
          ).map(([k, lbl]) => (
            <button
              key={k}
              type="button"
              onClick={() => setMainTab(k)}
              className={`px-3 py-1.5 text-xs font-medium rounded whitespace-nowrap shrink-0 transition-colors ${
                mainTab === k ? 'bg-[#14532D] text-white' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {lbl}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {can('accounting', 'create') && (
            <button
              type="button"
              onClick={() => setOpenExpModal(true)}
              className="px-3.5 py-2 text-xs font-medium border border-slate-300 bg-white rounded-md hover:bg-slate-50 whitespace-nowrap"
            >
              Record Expense
            </button>
          )}
        </div>
      </div>

      {/* Shared Statement Filter Bar */}
      <div className="bg-white border border-slate-200 rounded-lg p-3 mb-4 grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-7 gap-2 text-xs no-print">
        <select
          value={filters.financialYearId}
          onChange={(e) => setFilters({ ...filters, financialYearId: e.target.value })}
          className="px-2.5 py-1.5 border border-slate-300 rounded-md bg-white"
        >
          <option value="">All Financial Years</option>
          {(overview.financialYears || []).map((fy: any) => (
            <option key={fy.id} value={fy.id}>
              {fy.label} ({fy.isClosed ? 'Closed' : 'Open'})
            </option>
          ))}
        </select>
        <input
          type="date"
          value={filters.fromDate}
          onChange={(e) => setFilters({ ...filters, fromDate: e.target.value })}
          aria-label="From Date"
          className="px-2.5 py-1.5 border border-slate-300 rounded-md"
        />
        <input
          type="date"
          value={filters.toDate}
          onChange={(e) => setFilters({ ...filters, toDate: e.target.value })}
          aria-label="To Date"
          className="px-2.5 py-1.5 border border-slate-300 rounded-md"
        />
        <select
          value={filters.branchId}
          onChange={(e) => setFilters({ ...filters, branchId: e.target.value })}
          className="px-2.5 py-1.5 border border-slate-300 rounded-md bg-white"
        >
          <option value="">All Branches</option>
          {companyBranches.map((b) => (
            <option key={b.id} value={b.id}>
              {b.name}
            </option>
          ))}
        </select>
        <select
          value={filters.costCenterId}
          onChange={(e) => setFilters({ ...filters, costCenterId: e.target.value })}
          className="px-2.5 py-1.5 border border-slate-300 rounded-md bg-white"
        >
          <option value="">All Cost Centers</option>
          {(overview.costCenters || []).map((c: any) => (
            <option key={c.id} value={c.id}>
              {c.code} · {c.name}
            </option>
          ))}
        </select>
        <select
          value={filters.profitCenterId}
          onChange={(e) => setFilters({ ...filters, profitCenterId: e.target.value })}
          className="px-2.5 py-1.5 border border-slate-300 rounded-md bg-white"
        >
          <option value="">All Profit Centers</option>
          {(overview.profitCenters || []).map((p: any) => (
            <option key={p.id} value={p.id}>
              {p.code} · {p.name}
            </option>
          ))}
        </select>
        <button
          type="button"
          onClick={() =>
            setFilters({ financialYearId: '', fromDate: '', toDate: '', branchId: '', costCenterId: '', profitCenterId: '' })
          }
          className="px-3 py-1.5 border border-slate-300 rounded-md hover:bg-slate-50 font-medium text-slate-700"
        >
          Reset Filters
        </button>
      </div>

      {/* TAB 1: FINANCIAL STATEMENTS */}
      {mainTab === 'statements' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 no-print">
            <div className="flex flex-wrap items-center gap-1 p-1 bg-white border border-slate-200 rounded-md">
              {(
                [
                  ['pnl', 'Profit & Loss'],
                  ['bs', 'Balance Sheet'],
                  ['cf', 'Cash Flow Statement'],
                  ['tb', 'Trial Balance'],
                  ['coa', 'Chart of Accounts'],
                ] as const
              ).map(([k, lbl]) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setStmtTab(k)}
                  className={`px-3 py-1.5 text-xs font-medium rounded whitespace-nowrap ${
                    stmtTab === k ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {lbl}
                </button>
              ))}
            </div>
            {stmtTab === 'coa' && can('accounting', 'create') && (
              <button
                type="button"
                onClick={() => setOpenAccountModal(true)}
                className="px-3.5 py-2 text-xs font-semibold text-white bg-[#14532D] rounded-md"
              >
                Add Account Head
              </button>
            )}
          </div>

          {loading && !pnlData ? (
            <div className="bg-white border border-slate-200 rounded-lg p-6 text-xs text-slate-500">
              Computing financial statements from posted ledger entries...
            </div>
          ) : (
            <>
              {stmtTab === 'pnl' && pnlData && (
                <div className="bg-white border border-slate-200 rounded-lg p-5 text-xs space-y-5">
                  <div className="flex flex-wrap items-center justify-between border-b border-slate-200 pb-3">
                    <div>
                      <h2 className="text-sm font-semibold text-slate-900">Profit & Loss Statement (Income Statement)</h2>
                      <div className="text-slate-500 mt-0.5">
                        Company Scope · Derived strictly from posted GL entries
                        {pnlData.effectiveFrom ? ` · ${pnlData.effectiveFrom} to ${pnlData.effectiveTo}` : ''}
                      </div>
                    </div>
                    <div className="font-mono-num text-sm font-semibold text-slate-900">
                      Net Profit: {formatPKR(pnlData.summary.netProfit)}
                    </div>
                  </div>

                  <div>
                    <div className="font-semibold text-slate-800 mb-2">Revenue & Sales Income</div>
                    {pnlData.revenueItems.map((i: any) => (
                      <div key={i.accountId} className="flex justify-between py-1.5 border-b border-slate-100">
                        <span>{i.accountCode} · {i.accountName}</span>
                        <span className="font-mono-num">{formatPKR(i.amount)}</span>
                      </div>
                    ))}
                    <div className="flex justify-between py-2 font-semibold text-slate-900">
                      <span>Total Revenue</span>
                      <span className="font-mono-num">{formatPKR(pnlData.summary.totalRevenue)}</span>
                    </div>
                  </div>

                  <div>
                    <div className="font-semibold text-slate-800 mb-2">Cost of Goods Sold (COGS)</div>
                    {pnlData.cogsItems.map((i: any) => (
                      <div key={i.accountId} className="flex justify-between py-1.5 border-b border-slate-100">
                        <span>{i.accountCode} · {i.accountName}</span>
                        <span className="font-mono-num">{formatPKR(i.amount)}</span>
                      </div>
                    ))}
                    <div className="flex justify-between py-2 font-semibold text-slate-900">
                      <span>Gross Profit ({pnlData.summary.grossMarginPct}%)</span>
                      <span className="font-mono-num text-[#059669]">{formatPKR(pnlData.summary.grossProfit)}</span>
                    </div>
                  </div>

                  <div>
                    <div className="font-semibold text-slate-800 mb-2">Operating & Administrative Expenses</div>
                    {pnlData.operatingExpenseItems.map((i: any) => (
                      <div key={i.accountId} className="flex justify-between py-1.5 border-b border-slate-100">
                        <span>{i.accountCode} · {i.accountName}</span>
                        <span className="font-mono-num">{formatPKR(i.amount)}</span>
                      </div>
                    ))}
                    <div className="flex justify-between py-2 font-semibold text-slate-900 border-b border-slate-200">
                      <span>Total Operating Expenses</span>
                      <span className="font-mono-num">{formatPKR(pnlData.summary.totalOperatingExpenses)}</span>
                    </div>
                    <div className="flex justify-between py-3 text-sm font-semibold">
                      <span>Net Profit / (Loss)</span>
                      <span className={`font-mono-num ${pnlData.summary.netProfit >= 0 ? 'text-[#059669]' : 'text-red-700'}`}>
                        {formatPKR(pnlData.summary.netProfit)}
                      </span>
                    </div>
                  </div>
                </div>
              )}

              {stmtTab === 'bs' && bsData && (
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 text-xs">
                  <div className="bg-white border border-slate-200 rounded-lg p-5">
                    <div className="flex justify-between items-center border-b border-slate-200 pb-3 mb-3">
                      <h2 className="text-sm font-semibold text-slate-900">Assets (As of {bsData.asOfDate})</h2>
                      <span className="font-mono-num font-semibold text-slate-900">{formatPKR(bsData.summary.totalAssets)}</span>
                    </div>
                    <div className="font-semibold text-slate-700 mb-1.5">Current Assets</div>
                    {bsData.currentAssets.map((a: any) => (
                      <div key={a.accountId} className="flex justify-between py-1.5 border-b border-slate-100">
                        <span>{a.accountCode} · {a.accountName}</span>
                        <span className="font-mono-num">{formatPKR(a.balance)}</span>
                      </div>
                    ))}
                    {bsData.fixedAssets.length > 0 && (
                      <>
                        <div className="font-semibold text-slate-700 mt-4 mb-1.5">Fixed & Non-Current Assets</div>
                        {bsData.fixedAssets.map((a: any) => (
                          <div key={a.accountId} className="flex justify-between py-1.5 border-b border-slate-100">
                            <span>{a.accountCode} · {a.accountName}</span>
                            <span className="font-mono-num">{formatPKR(a.balance)}</span>
                          </div>
                        ))}
                      </>
                    )}
                    <div className="flex justify-between pt-3 font-semibold text-sm text-slate-900">
                      <span>Total Assets</span>
                      <span className="font-mono-num">{formatPKR(bsData.summary.totalAssets)}</span>
                    </div>
                  </div>

                  <div className="bg-white border border-slate-200 rounded-lg p-5">
                    <div className="flex justify-between items-center border-b border-slate-200 pb-3 mb-3">
                      <h2 className="text-sm font-semibold text-slate-900">Liabilities & Equity</h2>
                      <span className={`font-semibold ${bsData.summary.isBalanced ? 'text-[#059669]' : 'text-red-700'}`}>
                        {bsData.summary.isBalanced ? 'Balanced' : `Diff ${formatPKR(bsData.summary.difference)}`}
                      </span>
                    </div>
                    <div className="font-semibold text-slate-700 mb-1.5">Current Liabilities</div>
                    {bsData.currentLiabilities.map((l: any) => (
                      <div key={l.accountId} className="flex justify-between py-1.5 border-b border-slate-100">
                        <span>{l.accountCode} · {l.accountName}</span>
                        <span className="font-mono-num">{formatPKR(l.balance)}</span>
                      </div>
                    ))}
                    {bsData.longTermLiabilities.map((l: any) => (
                      <div key={l.accountId} className="flex justify-between py-1.5 border-b border-slate-100">
                        <span>{l.accountCode} · {l.accountName}</span>
                        <span className="font-mono-num">{formatPKR(l.balance)}</span>
                      </div>
                    ))}
                    <div className="flex justify-between py-2 font-semibold text-slate-900 border-b border-slate-200">
                      <span>Total Liabilities</span>
                      <span className="font-mono-num">{formatPKR(bsData.summary.totalLiabilities)}</span>
                    </div>

                    <div className="font-semibold text-slate-700 mt-4 mb-1.5">Equity & Retained Earnings</div>
                    {bsData.equityItems.map((eqItem: any) => (
                      <div key={eqItem.accountId} className="flex justify-between py-1.5 border-b border-slate-100">
                        <span>{eqItem.accountCode} · {eqItem.accountName}</span>
                        <span className="font-mono-num">{formatPKR(eqItem.balance)}</span>
                      </div>
                    ))}
                    <div className="flex justify-between py-1.5 border-b border-slate-100">
                      <span>Current Period Unclosed Profit / (Loss)</span>
                      <span className="font-mono-num font-medium">{formatPKR(bsData.currentPeriodEarnings)}</span>
                    </div>
                    <div className="flex justify-between pt-3 font-semibold text-sm text-slate-900">
                      <span>Total Liabilities & Equity</span>
                      <span className="font-mono-num">{formatPKR(bsData.summary.totalLiabilitiesAndEquity)}</span>
                    </div>
                  </div>
                </div>
              )}

              {stmtTab === 'cf' && cfData && (
                <div className="bg-white border border-slate-200 rounded-lg p-5 text-xs space-y-5">
                  <div className="flex flex-wrap items-center justify-between border-b border-slate-200 pb-3">
                    <div>
                      <h2 className="text-sm font-semibold text-slate-900">Cash Flow Statement (Cash & Bank Movement)</h2>
                      <div className="text-slate-500 mt-0.5">
                        Operating, Investing & Financing Cash Flows · Internal Cash/Bank Transfers: {formatPKR(cfData.summary.internalContraVolume)}
                      </div>
                    </div>
                    <div className="font-mono-num font-semibold text-sm">
                      Closing Cash: {formatPKR(cfData.summary.closingCashBalance)}
                    </div>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                    <div>
                      <div className="font-semibold text-slate-800 mb-2">Operating Activities</div>
                      {cfData.operatingItems.length === 0 ? (
                        <div className="text-slate-400">No operating cash movements in period.</div>
                      ) : (
                        cfData.operatingItems.map((i: any, idx: number) => (
                          <div key={idx} className="flex justify-between py-1.5 border-b border-slate-100">
                            <span className="truncate pr-2">{i.label}</span>
                            <span className="font-mono-num">{formatPKR(i.amount)}</span>
                          </div>
                        ))
                      )}
                      <div className="flex justify-between pt-2 font-semibold">
                        <span>Net Operating Cash</span>
                        <span className="font-mono-num">{formatPKR(cfData.summary.netOperatingCash)}</span>
                      </div>
                    </div>

                    <div>
                      <div className="font-semibold text-slate-800 mb-2">Investing Activities</div>
                      {cfData.investingItems.length === 0 ? (
                        <div className="text-slate-400">No investing cash movements in period.</div>
                      ) : (
                        cfData.investingItems.map((i: any, idx: number) => (
                          <div key={idx} className="flex justify-between py-1.5 border-b border-slate-100">
                            <span className="truncate pr-2">{i.label}</span>
                            <span className="font-mono-num">{formatPKR(i.amount)}</span>
                          </div>
                        ))
                      )}
                      <div className="flex justify-between pt-2 font-semibold">
                        <span>Net Investing Cash</span>
                        <span className="font-mono-num">{formatPKR(cfData.summary.netInvestingCash)}</span>
                      </div>
                    </div>

                    <div>
                      <div className="font-semibold text-slate-800 mb-2">Financing Activities</div>
                      {cfData.financingItems.length === 0 ? (
                        <div className="text-slate-400">No financing cash movements in period.</div>
                      ) : (
                        cfData.financingItems.map((i: any, idx: number) => (
                          <div key={idx} className="flex justify-between py-1.5 border-b border-slate-100">
                            <span className="truncate pr-2">{i.label}</span>
                            <span className="font-mono-num">{formatPKR(i.amount)}</span>
                          </div>
                        ))
                      )}
                      <div className="flex justify-between pt-2 font-semibold">
                        <span>Net Financing Cash</span>
                        <span className="font-mono-num">{formatPKR(cfData.summary.netFinancingCash)}</span>
                      </div>
                    </div>
                  </div>

                  <div className="border-t border-slate-200 pt-3 grid grid-cols-1 sm:grid-cols-4 gap-3 font-mono-num">
                    <div>Opening Cash: <strong>{formatPKR(cfData.summary.openingCashBalance)}</strong></div>
                    <div>Net Cash Change: <strong>{formatPKR(cfData.summary.netCashChange)}</strong></div>
                    <div>Reconciled Closing: <strong>{formatPKR(cfData.summary.reconciledClosingCash)}</strong></div>
                    <div>Ledger Cash Balance: <strong>{formatPKR(cfData.summary.closingCashBalance)}</strong></div>
                  </div>
                </div>
              )}

              {stmtTab === 'tb' && tbData && (
                <div>
                  <div className="mb-2 flex justify-between items-center text-xs text-slate-600">
                    <span>
                      Trial Balance Totals · Closing Debits {formatPKR(tbData.totals.closingDebit)} = Closing Credits {formatPKR(tbData.totals.closingCredit)}
                    </span>
                    <span className={`font-semibold ${tbData.totals.isBalanced ? 'text-[#059669]' : 'text-red-700'}`}>
                      {tbData.totals.isBalanced ? 'Balanced (0.00 variance)' : `Out of balance by ${formatPKR(tbData.totals.difference)}`}
                    </span>
                  </div>
                  <DataTable<any>
                    rows={tbData.rows}
                    pageSize={25}
                    columns={[
                      { key: 'code', header: 'Code', render: (r) => <span className="font-mono-num">{r.accountCode}</span> },
                      { key: 'name', header: 'Account Name', render: (r) => <span className="font-medium text-slate-900">{r.accountName}</span> },
                      { key: 'cls', header: 'Class', render: (r) => r.accountType },
                      { key: 'opDr', header: 'Open Dr', align: 'right', render: (r) => formatPKR(r.openingDebit) },
                      { key: 'opCr', header: 'Open Cr', align: 'right', render: (r) => formatPKR(r.openingCredit) },
                      { key: 'prDr', header: 'Period Dr', align: 'right', render: (r) => formatPKR(r.periodDebit) },
                      { key: 'prCr', header: 'Period Cr', align: 'right', render: (r) => formatPKR(r.periodCredit) },
                      { key: 'clDr', header: 'Close Dr', align: 'right', render: (r) => <span className="font-semibold">{formatPKR(r.closingDebit)}</span> },
                      { key: 'clCr', header: 'Close Cr', align: 'right', render: (r) => <span className="font-semibold">{formatPKR(r.closingCredit)}</span> },
                    ]}
                  />
                </div>
              )}

              {stmtTab === 'coa' && (
                <DataTable<any>
                  rows={overview.accounts}
                  pageSize={25}
                  searchPlaceholder="Search account code or name..."
                  searchFilter={(r, q) => `${r.accountCode} ${r.accountName} ${r.accountType}`.toLowerCase().includes(q)}
                  columns={[
                    { key: 'code', header: 'Code', render: (r) => <span className="font-mono-num font-medium">{r.accountCode}</span> },
                    { key: 'name', header: 'Account Name', render: (r) => r.accountName },
                    { key: 'type', header: 'Class', render: (r) => r.accountType },
                    { key: 'sub', header: 'Sub-Type', render: (r) => r.subType },
                    { key: 'open', header: 'Base Opening', align: 'right', render: (r) => formatPKR(r.openingBalance) },
                    { key: 'post', header: 'Postable', render: (r) => (r.isPostable ? 'Yes' : 'Group Header') },
                  ]}
                />
              )}
            </>
          )}
        </div>
      )}

      {/* TAB 2: GENERAL LEDGER & JOURNAL VOUCHERS */}
      {mainTab === 'ledger' && (
        <div className="space-y-5">
          <div className="bg-white border border-slate-200 rounded-lg p-3 grid grid-cols-1 sm:grid-cols-4 gap-2 text-xs no-print">
            <select
              value={glFilter.accountId}
              onChange={(e) => setGlFilter({ ...glFilter, accountId: e.target.value })}
              className="px-2.5 py-1.5 border border-slate-300 rounded-md"
            >
              <option value="">All Ledger Accounts</option>
              {(overview.accounts || []).map((a: any) => (
                <option key={a.id} value={a.id}>
                  {a.accountCode} · {a.accountName}
                </option>
              ))}
            </select>
            <select
              value={glFilter.voucherType}
              onChange={(e) => setGlFilter({ ...glFilter, voucherType: e.target.value })}
              className="px-2.5 py-1.5 border border-slate-300 rounded-md"
            >
              <option value="">All Voucher Types</option>
              {['JV', 'PV', 'RV', 'CV', 'SALES', 'PURCHASE', 'RETURN', 'PAYROLL', 'REVERSAL', 'ADJUSTMENT', 'CLOSING'].map((vt) => (
                <option key={vt} value={vt}>{vt}</option>
              ))}
            </select>
            <input
              placeholder="Search voucher # or narration..."
              value={glFilter.search}
              onChange={(e) => setGlFilter({ ...glFilter, search: e.target.value })}
              className="px-2.5 py-1.5 border border-slate-300 rounded-md"
            />
            <button
              type="button"
              onClick={loadLedger}
              className="px-3 py-1.5 bg-[#14532D] text-white font-semibold rounded-md"
            >
              Query General Ledger
            </button>
          </div>

          {glData && (
            <div>
              <div className="flex flex-wrap justify-between items-center text-xs text-slate-600 mb-2">
                <span>
                  General Ledger {glData.account ? `— ${glData.account.accountCode} ${glData.account.accountName}` : '(All Accounts)'}
                </span>
                <span className="font-mono-num">
                  Opening: {formatPKR(glData.openingBalance)} · Dr: {formatPKR(glData.totalDebit)} · Cr: {formatPKR(glData.totalCredit)} · Closing: <strong>{formatPKR(glData.closingBalance)}</strong>
                </span>
              </div>
              <DataTable<any>
                rows={glData.rows}
                pageSize={20}
                columns={[
                  { key: 'dt', header: 'Date', render: (r) => <span className="font-mono-num">{r.entryDate}</span> },
                  { key: 'vnum', header: 'Voucher #', render: (r) => <span className="font-mono-num font-medium">{r.voucherNumber}</span> },
                  { key: 'vt', header: 'Type', render: (r) => r.voucherType },
                  { key: 'acc', header: 'Account', render: (r) => `${r.accountCode} · ${r.accountName}` },
                  { key: 'dim', header: 'Branch / Centers', render: (r) => `${r.branchName}${r.costCenterName !== '—' ? ` · CC:${r.costCenterName}` : ''}${r.profitCenterName !== '—' ? ` · PC:${r.profitCenterName}` : ''}` },
                  { key: 'narr', header: 'Narration', render: (r) => r.narration },
                  { key: 'dr', header: 'Debit', align: 'right', render: (r) => formatPKR(r.debit) },
                  { key: 'cr', header: 'Credit', align: 'right', render: (r) => formatPKR(r.credit) },
                  { key: 'bal', header: 'Running Bal.', align: 'right', render: (r) => <span className="font-semibold">{formatPKR(r.runningBalance)}</span> },
                  { key: 'rec', header: 'Rec.', render: (r) => (r.isReconciled ? 'Cleared' : '—') },
                ]}
              />
            </div>
          )}

          <div>
            <h3 className="text-xs font-semibold text-slate-800 mb-2">Posted Journal Vouchers (Immutable Audit Trail & Reversals)</h3>
            <DataTable<any>
              rows={overview.entries}
              pageSize={12}
              searchPlaceholder="Search voucher # or description..."
              searchFilter={(r, q) => `${r.voucherNumber} ${r.description} ${r.voucherType}`.toLowerCase().includes(q)}
              columns={[
                { key: 'vnum', header: 'Voucher #', render: (r) => <span className="font-mono-num font-medium">{r.voucherNumber}</span> },
                { key: 'vt', header: 'Type', render: (r) => r.voucherType },
                { key: 'dt', header: 'Entry Date', render: (r) => formatPKTDate(r.entryDate) },
                { key: 'desc', header: 'Description', render: (r) => r.description },
                { key: 'dr', header: 'Debit', align: 'right', render: (r) => formatPKR(r.totalDebit) },
                { key: 'cr', header: 'Credit', align: 'right', render: (r) => formatPKR(r.totalCredit) },
                { key: 'st', header: 'Status', render: (r) => <StatusText status={r.status} /> },
                {
                  key: 'act',
                  header: 'Reversal',
                  render: (r) =>
                    r.status === 'POSTED' && r.voucherType !== 'REVERSAL' && r.voucherType !== 'CLOSING' && can('accounting', 'approve') ? (
                      <button
                        type="button"
                        onClick={() => {
                          setReverseTarget(r);
                          setReverseForm({ reason: '', reversalDate: new Date().toISOString().slice(0, 10) });
                        }}
                        className="text-red-700 font-semibold hover:underline"
                      >
                        Reverse Entry
                      </button>
                    ) : (
                      <span className="text-slate-400">—</span>
                    ),
                },
              ]}
            />
          </div>
        </div>
      )}

      {/* TAB 3: PERIODS, FINANCIAL YEAR CLOSING & CARRY FORWARD */}
      {mainTab === 'closing' && (
        <div className="space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-slate-900">Financial Years & Closing Control</h3>
            {can('accounting', 'create') && (
              <button
                type="button"
                onClick={() => setOpenFyModal(true)}
                className="px-3.5 py-2 text-xs font-semibold text-white bg-[#14532D] rounded-md"
              >
                New Financial Year
              </button>
            )}
          </div>

          <DataTable<any>
            rows={overview.financialYears}
            columns={[
              { key: 'lbl', header: 'Financial Year', render: (r) => <span className="font-semibold text-slate-900">{r.label}</span> },
              { key: 'stDt', header: 'Start Date', render: (r) => <span className="font-mono-num">{r.startDate}</span> },
              { key: 'enDt', header: 'End Date', render: (r) => <span className="font-mono-num">{r.endDate}</span> },
              { key: 'st', header: 'Status', render: (r) => <StatusText status={r.isClosed ? 'CLOSED' : 'OPEN'} /> },
              { key: 'np', header: 'Closing Net Profit', align: 'right', render: (r) => (r.closingNetProfit != null ? formatPKR(r.closingNetProfit) : '—') },
              { key: 'cf', header: 'Carry Forward', render: (r) => (r.carryForwardCompleted ? 'Completed' : 'Pending') },
              {
                key: 'act',
                header: 'Actions',
                render: (r) => (
                  <div className="flex items-center gap-2 whitespace-nowrap">
                    {can('accounting', 'create') && (
                      <button type="button" onClick={() => handleGeneratePeriods(r.id)} className="text-slate-700 underline">
                        Periods
                      </button>
                    )}
                    {!r.isClosed && can('accounting', 'approve') && (
                      <button
                        type="button"
                        onClick={() => {
                          setCloseFyTarget(r);
                          setCloseFyForm({
                            retainedEarningsAccountId: '',
                            notes: `Year-end statutory closing (${r.label})`,
                            carryForward: true,
                            nextFyLabel: '',
                            nextStartDate: '',
                            nextEndDate: '',
                          });
                        }}
                        className="text-red-700 font-semibold underline"
                      >
                        Close FY
                      </button>
                    )}
                    {r.isClosed && can('accounting', 'approve') && (
                      <button
                        type="button"
                        onClick={() => setCarryFwdTarget(r)}
                        className="text-[#059669] font-semibold underline"
                      >
                        Carry Forward
                      </button>
                    )}
                  </div>
                ),
              },
            ]}
          />

          <div>
            <h3 className="text-sm font-semibold text-slate-900 mb-2">Monthly Accounting Periods (Posting Lock Enforcement)</h3>
            <DataTable<any>
              rows={overview.accountingPeriods}
              pageSize={12}
              emptyMessage="No accounting periods generated yet. Click 'Periods' on a Financial Year above."
              columns={[
                { key: 'code', header: 'Period', render: (r) => <span className="font-mono-num font-medium">{r.periodCode}</span> },
                { key: 'name', header: 'Month', render: (r) => r.periodName },
                { key: 'range', header: 'Boundaries', render: (r) => <span className="font-mono-num">{r.startDate} → {r.endDate}</span> },
                { key: 'st', header: 'Status', render: (r) => <StatusText status={r.status} /> },
                { key: 'notes', header: 'Audit Notes', render: (r) => r.reopenReason || r.closingNotes || '—' },
                {
                  key: 'act',
                  header: 'Control',
                  render: (r) =>
                    can('accounting', 'approve') ? (
                      r.status !== 'CLOSED' ? (
                        <button type="button" onClick={() => handleClosePeriod(r.id)} className="text-red-700 font-semibold underline">
                          Close Period
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            setReopenTarget(r);
                            setReopenReason('');
                          }}
                          className="text-amber-700 font-semibold underline"
                        >
                          Authorized Reopen
                        </button>
                      )
                    ) : (
                      '—'
                    ),
                },
              ]}
            />
          </div>

          {overview.openingBalances?.length > 0 && (
            <div>
              <h3 className="text-sm font-semibold text-slate-900 mb-2">Carried-Forward Opening Balance Snapshots</h3>
              <DataTable<any>
                rows={overview.openingBalances.filter((b: any) => Number(b.openingDebit) > 0 || Number(b.openingCredit) > 0)}
                pageSize={12}
                columns={[
                  {
                    key: 'fy',
                    header: 'Target FY',
                    render: (r) => overview.financialYears.find((f: any) => f.id === r.financialYearId)?.label || r.financialYearId,
                  },
                  {
                    key: 'acc',
                    header: 'Account',
                    render: (r) => {
                      const a = overview.accounts.find((x: any) => x.id === r.accountId);
                      return a ? `${a.accountCode} · ${a.accountName}` : r.accountId;
                    },
                  },
                  { key: 'dr', header: 'Opening Debit', align: 'right', render: (r) => formatPKR(r.openingDebit) },
                  { key: 'cr', header: 'Opening Credit', align: 'right', render: (r) => formatPKR(r.openingCredit) },
                  { key: 'dt', header: 'Carried At', render: (r) => (r.carriedForwardAt ? formatPKTDate(r.carriedForwardAt) : '—') },
                ]}
              />
            </div>
          )}
        </div>
      )}

      {/* TAB 4: BANK RECONCILIATION */}
      {mainTab === 'bank_rec' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-slate-900">Bank Reconciliation Sessions</h3>
            {can('accounting', 'create') && (
              <button
                type="button"
                onClick={() => setOpenRecModal(true)}
                className="px-3.5 py-2 text-xs font-semibold text-white bg-[#14532D] rounded-md"
              >
                New Bank Reconciliation
              </button>
            )}
          </div>

          <DataTable<any>
            rows={overview.bankReconciliations}
            pageSize={6}
            emptyMessage="No bank reconciliation sessions created yet."
            columns={[
              { key: 'num', header: 'Session #', render: (r) => <span className="font-mono-num font-medium">{r.reconciliationNumber}</span> },
              {
                key: 'acc',
                header: 'Bank Account',
                render: (r) => overview.accounts.find((a: any) => a.id === r.bankAccountId)?.accountName || 'Bank',
              },
              { key: 'per', header: 'Statement Period', render: (r) => `${r.periodStart} → ${r.periodEnd}` },
              { key: 'stmt', header: 'Statement Bal.', align: 'right', render: (r) => formatPKR(r.statementClosingBalance) },
              { key: 'book', header: 'Book Bal.', align: 'right', render: (r) => formatPKR(r.bookClosingBalance) },
              { key: 'diff', header: 'Difference', align: 'right', render: (r) => formatPKR(r.differenceAmount) },
              { key: 'st', header: 'Status', render: (r) => <StatusText status={r.status} /> },
              {
                key: 'act',
                header: 'Open',
                render: (r) => (
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedRecId(r.id);
                      loadBankRecDetail(r.id);
                    }}
                    className="text-[#14532D] font-semibold underline"
                  >
                    Open Workspace
                  </button>
                ),
              },
            ]}
          />

          {recDetail && (
            <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-3">
                <div>
                  <h4 className="text-sm font-semibold text-slate-900">
                    {recDetail.reconciliation.reconciliationNumber} · <StatusText status={recDetail.reconciliation.status} />
                  </h4>
                  <div className="text-xs text-slate-500 mt-0.5 font-mono-num">
                    Statement Closing: {formatPKR(recDetail.summary.statementClosingBalance)} · Unreconciled Deposits: {formatPKR(recDetail.summary.unreconciledDeposits)} · Unreconciled Payments: {formatPKR(recDetail.summary.unreconciledPayments)} · Book Closing: {formatPKR(recDetail.summary.bookClosingBalance)} · Difference: <strong>{formatPKR(recDetail.summary.differenceAmount)}</strong>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  {recDetail.reconciliation.status !== 'RECONCILED' && can('accounting', 'create') && (
                    <button
                      type="button"
                      onClick={() => setOpenStmtLineModal(true)}
                      className="px-3 py-1.5 text-xs font-medium border border-slate-300 rounded-md hover:bg-slate-50"
                    >
                      Add Statement Line
                    </button>
                  )}
                  {recDetail.reconciliation.status !== 'RECONCILED' && can('accounting', 'approve') && (
                    <button
                      type="button"
                      onClick={handleFinalizeRec}
                      className="px-3.5 py-1.5 text-xs font-semibold text-white bg-[#059669] rounded-md"
                    >
                      Finalize & Lock Reconciliation
                    </button>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <div>
                  <div className="text-xs font-semibold text-slate-800 mb-2">
                    1. Bank Statement Lines (Click an unmatched line, then select matching Book line →)
                  </div>
                  <DataTable<any>
                    rows={recDetail.statementLines}
                    pageSize={10}
                    columns={[
                      { key: 'dt', header: 'Date', render: (s) => <span className="font-mono-num">{s.txnDate}</span> },
                      { key: 'desc', header: 'Description', render: (s) => s.description },
                      { key: 'dr', header: 'Bank Dr', align: 'right', render: (s) => formatPKR(s.debitAmount) },
                      { key: 'cr', header: 'Bank Cr', align: 'right', render: (s) => formatPKR(s.creditAmount) },
                      { key: 'st', header: 'Match', render: (s) => <StatusText status={s.matchStatus} /> },
                      {
                        key: 'act',
                        header: 'Action',
                        render: (s) =>
                          recDetail.reconciliation.status === 'RECONCILED' ? (
                            'Locked'
                          ) : s.matchStatus === 'UNMATCHED' ? (
                            <div className="flex gap-2 whitespace-nowrap">
                              <button
                                type="button"
                                onClick={() => setSelectedStmtLineId(s.id)}
                                className={`font-semibold underline ${selectedStmtLineId === s.id ? 'text-[#059669]' : 'text-slate-700'}`}
                              >
                                {selectedStmtLineId === s.id ? 'Selected' : 'Select'}
                              </button>
                              <button
                                type="button"
                                onClick={() => handlePostBankAdjustment(s)}
                                className="text-[#14532D] font-semibold underline"
                              >
                                Post Adj. JV
                              </button>
                            </div>
                          ) : s.matchStatus === 'MATCHED' ? (
                            <button
                              type="button"
                              onClick={() => handleMatchBookLine(null, s.id)}
                              className="text-amber-700 underline"
                            >
                              Unmatch
                            </button>
                          ) : (
                            'Adjusted'
                          ),
                      },
                    ]}
                  />
                </div>

                <div>
                  <div className="text-xs font-semibold text-slate-800 mb-2">
                    2. Book GL Bank Transactions ({selectedStmtLineId ? 'Click Match on a Book line' : 'Select a statement line on left to match'})
                  </div>
                  <DataTable<any>
                    rows={recDetail.bookLines}
                    pageSize={10}
                    columns={[
                      { key: 'dt', header: 'Date', render: (b) => <span className="font-mono-num">{b.entryDate}</span> },
                      { key: 'vnum', header: 'Voucher', render: (b) => <span className="font-mono-num">{b.voucherNumber}</span> },
                      { key: 'dr', header: 'Book Dr', align: 'right', render: (b) => formatPKR(b.debit) },
                      { key: 'cr', header: 'Book Cr', align: 'right', render: (b) => formatPKR(b.credit) },
                      { key: 'st', header: 'Cleared', render: (b) => (b.isReconciled || b.isMatchedInSession ? 'Matched' : 'Open') },
                      {
                        key: 'act',
                        header: 'Match',
                        render: (b) =>
                          recDetail.reconciliation.status !== 'RECONCILED' && selectedStmtLineId && !b.isMatchedInSession && !b.isReconciled ? (
                            <button
                              type="button"
                              onClick={() => handleMatchBookLine(b.lineId)}
                              className="text-[#059669] font-semibold underline"
                            >
                              Match
                            </button>
                          ) : (
                            '—'
                          ),
                      },
                    ]}
                  />
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* TAB 5: COST & PROFIT CENTERS */}
      {mainTab === 'centers' && (
        <div className="space-y-6">
          <div>
            <div className="flex items-center justify-between mb-2">
              <h3 className="text-sm font-semibold text-slate-900">Cost Centers (Budget vs Posted Ledger Cost)</h3>
              {can('accounting', 'create') && (
                <button type="button" onClick={() => setOpenCcModal(true)} className="px-3.5 py-2 text-xs font-semibold text-white bg-[#14532D] rounded-md">
                  Add Cost Center
                </button>
              )}
            </div>
            <DataTable<any>
              rows={centersPerf.costCenters}
              emptyMessage="No cost centers configured yet."
              columns={[
                { key: 'code', header: 'Code', render: (r) => <span className="font-mono-num font-medium">{r.code}</span> },
                { key: 'name', header: 'Cost Center', render: (r) => r.name },
                { key: 'type', header: 'Type', render: (r) => r.centerType },
                { key: 'bgt', header: 'Budget', align: 'right', render: (r) => formatPKR(r.budgetAmount) },
                { key: 'act', header: 'Posted Cost', align: 'right', render: (r) => formatPKR(r.actualCost) },
                { key: 'var', header: 'Variance', align: 'right', render: (r) => <span className={r.variance >= 0 ? 'text-[#059669] font-semibold' : 'text-red-700 font-semibold'}>{formatPKR(r.variance)}</span> },
                { key: 'st', header: 'Status', render: (r) => <StatusText status={r.isActive ? 'ACTIVE' : 'INACTIVE'} /> },
              ]}
            />
          </div>

          <div>
            <div className="flex items-center justify-between mb-2">
              <h3 className="text-sm font-semibold text-slate-900">Profit Centers (Revenue, COGS, Expenses & Net Profit)</h3>
              {can('accounting', 'create') && (
                <button type="button" onClick={() => setOpenPcModal(true)} className="px-3.5 py-2 text-xs font-semibold text-white bg-[#059669] rounded-md">
                  Add Profit Center
                </button>
              )}
            </div>
            <DataTable<any>
              rows={centersPerf.profitCenters}
              emptyMessage="No profit centers configured yet."
              columns={[
                { key: 'code', header: 'Code', render: (r) => <span className="font-mono-num font-medium">{r.code}</span> },
                { key: 'name', header: 'Profit Center', render: (r) => r.name },
                { key: 'seg', header: 'Segment', render: (r) => r.segment },
                { key: 'rev', header: 'Posted Revenue', align: 'right', render: (r) => formatPKR(r.actualRevenue) },
                { key: 'exp', header: 'COGS + Expenses', align: 'right', render: (r) => formatPKR(r.actualCogs + r.actualExpenses) },
                { key: 'prof', header: 'Net Profit', align: 'right', render: (r) => <span className="font-semibold text-[#059669]">{formatPKR(r.actualNetProfit)}</span> },
                { key: 'tgt', header: 'Target Profit', align: 'right', render: (r) => formatPKR(r.targetProfit) },
              ]}
            />
          </div>
        </div>
      )}

      {/* TAB 6: BRANCH-WISE & COMPANY CONSOLIDATED STATEMENTS */}
      {mainTab === 'branch_cons' && (
        <div className="space-y-6">
          <div>
            <div className="flex items-center justify-between mb-2">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">Company-Level · Branch-Wise Financial Report</h3>
                <p className="text-xs text-slate-500">Scoped strictly to {erpUser?.companyName}</p>
              </div>
            </div>
            <DataTable<any>
              rows={branchReport?.branches || []}
              columns={[
                { key: 'code', header: 'Code', render: (r) => <span className="font-mono-num">{r.branchCode}</span> },
                { key: 'name', header: 'Branch', render: (r) => <span className="font-medium text-slate-900">{r.branchName} ({r.city})</span> },
                { key: 'rev', header: 'Revenue', align: 'right', render: (r) => formatPKR(r.revenue) },
                { key: 'cogs', header: 'COGS', align: 'right', render: (r) => formatPKR(r.cogs) },
                { key: 'gp', header: 'Gross Profit', align: 'right', render: (r) => formatPKR(r.grossProfit) },
                { key: 'opex', header: 'Op. Expenses', align: 'right', render: (r) => formatPKR(r.operatingExpenses) },
                { key: 'np', header: 'Net Profit', align: 'right', render: (r) => <span className="font-semibold">{formatPKR(r.netProfit)}</span> },
                { key: 'cf', header: 'Net Cash Flow', align: 'right', render: (r) => formatPKR(r.cashNetFlow) },
              ]}
            />
          </div>

          {canConsolidated ? (
            <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-3">
                <div>
                  <h3 className="text-sm font-semibold text-slate-900">Group Consolidated Financial Statements</h3>
                  <p className="text-xs text-slate-500">
                    Separated Multi-Company Consolidation across {consolidatedReport?.companyCount ?? 0} companies
                  </p>
                </div>
                <div className="flex flex-wrap gap-2 text-xs">
                  {accessibleCompanies.map((c) => {
                    const checked = selectedConsCompanies.length === 0 || selectedConsCompanies.includes(c.id);
                    return (
                      <label key={c.id} className="inline-flex items-center gap-1.5 px-2 py-1 border border-slate-200 rounded cursor-pointer">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) => {
                            const base = selectedConsCompanies.length === 0 ? accessibleCompanies.map((x) => x.id) : selectedConsCompanies;
                            if (e.target.checked) setSelectedConsCompanies(Array.from(new Set([...base, c.id])));
                            else setSelectedConsCompanies(base.filter((id) => id !== c.id));
                          }}
                        />
                        <span>{c.name}</span>
                      </label>
                    );
                  })}
                </div>
              </div>

              {consolidatedReport && (
                <>
                  <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                    <StatTile label="Consolidated Revenue" value={formatPKR(consolidatedReport.consolidatedPnl.totalRevenue)} />
                    <StatTile label="Consolidated Net Profit" value={formatPKR(consolidatedReport.consolidatedPnl.netProfit)} tone="emerald" />
                    <StatTile
                      label="Consolidated Assets"
                      value={formatPKR(consolidatedReport.consolidatedBalanceSheet.totalAssets)}
                      meta={consolidatedReport.consolidatedBalanceSheet.isBalanced ? 'Balanced' : 'Variance'}
                    />
                    <StatTile
                      label="Consolidated Closing Cash"
                      value={formatPKR(consolidatedReport.consolidatedCashFlow.closingCashBalance)}
                    />
                  </div>

                  <DataTable<any>
                    rows={consolidatedReport.companies}
                    columns={[
                      { key: 'comp', header: 'Company', render: (r) => <span className="font-medium text-slate-900">{r.companyName}</span> },
                      { key: 'rev', header: 'Revenue', align: 'right', render: (r) => formatPKR(r.pnl.totalRevenue) },
                      { key: 'np', header: 'Net Profit', align: 'right', render: (r) => formatPKR(r.pnl.netProfit) },
                      { key: 'ast', header: 'Total Assets', align: 'right', render: (r) => formatPKR(r.balanceSheet.totalAssets) },
                      { key: 'liab', header: 'Liabilities', align: 'right', render: (r) => formatPKR(r.balanceSheet.totalLiabilities) },
                      { key: 'eq', header: 'Equity', align: 'right', render: (r) => formatPKR(r.balanceSheet.totalEquity) },
                      { key: 'cash', header: 'Closing Cash', align: 'right', render: (r) => formatPKR(r.cashFlow.closingCashBalance) },
                    ]}
                  />
                </>
              )}
            </div>
          ) : (
            <div className="bg-white border border-slate-200 rounded-lg p-4 text-xs text-slate-600">
              Consolidated multi-company financial statements are restricted to Group Admin or Super Admin roles. Company-level statements above remain strictly isolated to {erpUser?.companyName}.
            </div>
          )}
        </div>
      )}

      {/* TAB 7: RECEIVABLES/PAYABLES AGING, FBR TAX REPORTING & EXPENSE ANALYSIS */}
      {mainTab === 'aging_tax_exp' && (
        <div className="space-y-6">
          {agingData && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div className="space-y-2">
                <div className="flex justify-between items-center text-xs">
                  <span className="font-semibold text-slate-900 text-sm">Receivables Aging (GL 1100 Control: {formatPKR(agingData.receivables.summary.glControlBalance)})</span>
                  <span className="font-mono-num">Total AR: {formatPKR(agingData.receivables.summary.total)}</span>
                </div>
                <div className="grid grid-cols-4 gap-2 text-xs">
                  <StatTile label="0–30 Days" value={formatPKR(agingData.receivables.summary.d0_30)} />
                  <StatTile label="31–60 Days" value={formatPKR(agingData.receivables.summary.d31_60)} />
                  <StatTile label="61–90 Days" value={formatPKR(agingData.receivables.summary.d61_90)} tone="amber" />
                  <StatTile label="90+ Days" value={formatPKR(agingData.receivables.summary.d90Plus)} tone="crimson" />
                </div>
                <DataTable<any>
                  rows={agingData.receivables.parties}
                  pageSize={6}
                  emptyMessage="No outstanding receivables."
                  columns={[
                    { key: 'p', header: 'Party', render: (r) => `${r.partyName} (${r.partyType})` },
                    { key: 'out', header: 'Balance', align: 'right', render: (r) => formatPKR(r.outstanding) },
                    { key: 'd30', header: '0-30', align: 'right', render: (r) => formatPKR(r.d0_30) },
                    { key: 'd90p', header: '90+', align: 'right', render: (r) => formatPKR(r.d90Plus) },
                  ]}
                />
              </div>

              <div className="space-y-2">
                <div className="flex justify-between items-center text-xs">
                  <span className="font-semibold text-slate-900 text-sm">Payables Aging (GL 2010 Control: {formatPKR(agingData.payables.summary.glControlBalance)})</span>
                  <span className="font-mono-num">Total AP: {formatPKR(agingData.payables.summary.total)}</span>
                </div>
                <div className="grid grid-cols-4 gap-2 text-xs">
                  <StatTile label="0–30 Days" value={formatPKR(agingData.payables.summary.d0_30)} />
                  <StatTile label="31–60 Days" value={formatPKR(agingData.payables.summary.d31_60)} />
                  <StatTile label="61–90 Days" value={formatPKR(agingData.payables.summary.d61_90)} tone="amber" />
                  <StatTile label="90+ Days" value={formatPKR(agingData.payables.summary.d90Plus)} tone="crimson" />
                </div>
                <DataTable<any>
                  rows={agingData.payables.parties}
                  pageSize={6}
                  emptyMessage="No outstanding supplier payables."
                  columns={[
                    { key: 'p', header: 'Supplier', render: (r) => r.partyName },
                    { key: 'out', header: 'Balance', align: 'right', render: (r) => formatPKR(r.outstanding) },
                    { key: 'd30', header: '0-30', align: 'right', render: (r) => formatPKR(r.d0_30) },
                    { key: 'd90p', header: '90+', align: 'right', render: (r) => formatPKR(r.d90Plus) },
                  ]}
                />
              </div>
            </div>
          )}

          {taxData && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-slate-900">FBR GST Tax Reporting</h3>
                  <p className="text-xs text-slate-500 font-mono-num">
                    Output GST: {formatPKR(taxData.summary.outputGst)} · Input GST: {formatPKR(taxData.summary.inputGst)} · Net GST Payable: {formatPKR(taxData.summary.netGstPayable)} · GL Tax Liability: {formatPKR(taxData.summary.glTaxPayableBalance)}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <input
                    type="month"
                    value={taxPeriodFilter}
                    onChange={(e) => setTaxPeriodFilter(e.target.value)}
                    className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-md"
                  />
                  {can('accounting', 'export') && (
                    <button type="button" onClick={handleMarkTaxExported} className="px-3 py-1.5 text-xs font-semibold bg-[#14532D] text-white rounded-md">
                      Mark FBR Exported
                    </button>
                  )}
                </div>
              </div>
              <DataTable<any>
                rows={taxData.records}
                pageSize={8}
                columns={[
                  { key: 'per', header: 'Period', render: (r) => <span className="font-mono-num">{r.periodMonth}</span> },
                  { key: 'typ', header: 'Type', render: (r) => r.invoiceType },
                  { key: 'inv', header: 'Invoice #', render: (r) => <span className="font-mono-num">{r.invoiceNumber}</span> },
                  { key: 'pty', header: 'Party (NTN/STRN)', render: (r) => `${r.partyName} (${r.ntn || 'Missing NTN'})` },
                  { key: 'txb', header: 'Taxable', align: 'right', render: (r) => formatPKR(r.taxableAmount) },
                  { key: 'gst', header: 'GST', align: 'right', render: (r) => formatPKR(r.gstAmount) },
                  { key: 'st', header: 'FBR Status', render: (r) => <StatusText status={r.fbrStatus} /> },
                ]}
              />
            </div>
          )}

          {expenseAnalysis && (
            <div className="space-y-3">
              <h3 className="text-sm font-semibold text-slate-900">
                Expense Analysis (Total Posted: {formatPKR(expenseAnalysis.summary.totalPostedExpenses)} · COGS: {formatPKR(expenseAnalysis.summary.totalCogs)} · Operating: {formatPKR(expenseAnalysis.summary.totalOperatingExpenses)})
              </h3>
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <DataTable<any>
                  rows={expenseAnalysis.byAccount}
                  pageSize={8}
                  columns={[
                    { key: 'code', header: 'Code', render: (r) => <span className="font-mono-num">{r.accountCode}</span> },
                    { key: 'name', header: 'Expense Account', render: (r) => r.accountName },
                    { key: 'grp', header: 'Group', render: (r) => r.group },
                    { key: 'amt', header: 'Posted Amount', align: 'right', render: (r) => formatPKR(r.amount) },
                  ]}
                />
                <DataTable<any>
                  rows={overview.expenses}
                  pageSize={8}
                  columns={[
                    { key: 'num', header: 'Expense #', render: (r) => <span className="font-mono-num">{r.expenseNumber}</span> },
                    { key: 'dt', header: 'Date', render: (r) => formatPKTDate(r.expenseDate) },
                    { key: 'cat', header: 'Category', render: (r) => r.expenseCategory || 'OPERATING' },
                    { key: 'desc', header: 'Description', render: (r) => r.description },
                    { key: 'amt', header: 'Amount', align: 'right', render: (r) => formatPKR(r.amount) },
                  ]}
                />
              </div>
            </div>
          )}
        </div>
      )}

      {/* MODAL: ADD ACCOUNT */}
      <Modal open={openAccountModal} title="Add Chart of Accounts Head" onClose={() => setOpenAccountModal(false)}>
        <form onSubmit={handleCreateAccount} className="space-y-3 text-xs">
          <div className="grid grid-cols-2 gap-3">
            <input required placeholder="Code (e.g. 6050)" value={accForm.accountCode} onChange={(e) => setAccForm({ ...accForm, accountCode: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
            <select value={accForm.accountType} onChange={(e) => setAccForm({ ...accForm, accountType: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
              {['ASSET', 'LIABILITY', 'EQUITY', 'INCOME', 'EXPENSE'].map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
          </div>
          <input required placeholder="Account Name" value={accForm.accountName} onChange={(e) => setAccForm({ ...accForm, accountName: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md" />
          <div className="grid grid-cols-3 gap-3">
            <select value={accForm.subType} onChange={(e) => setAccForm({ ...accForm, subType: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
              {['GENERAL', 'CASH', 'BANK', 'AR', 'AP', 'INVENTORY', 'SALES', 'COGS', 'TAX_PAYABLE', 'PAYROLL'].map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
            <select value={accForm.cashFlowCategory} onChange={(e) => setAccForm({ ...accForm, cashFlowCategory: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
              {['OPERATING', 'INVESTING', 'FINANCING', 'CASH_EQUIVALENT'].map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
            <input type="number" step="0.01" placeholder="Opening Bal." value={accForm.openingBalance} onChange={(e) => setAccForm({ ...accForm, openingBalance: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setOpenAccountModal(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Save Account</button>
          </div>
        </form>
      </Modal>

      {/* MODAL: MULTI-LINE JOURNAL VOUCHER */}
      <Modal open={openJvModal} title="Post Multi-Line Balanced Journal Voucher" onClose={() => setOpenJvModal(false)}>
        <form onSubmit={handlePostJv} className="space-y-3 text-xs">
          <div className="grid grid-cols-3 gap-2">
            <select value={jvHeader.voucherType} onChange={(e) => setJvHeader({ ...jvHeader, voucherType: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
              <option value="JV">Journal Voucher (JV)</option>
              <option value="CV">Contra Voucher (CV)</option>
              <option value="PV">Payment Voucher (PV)</option>
              <option value="RV">Receipt Voucher (RV)</option>
              <option value="ADJUSTMENT">Adjustment (ADJ)</option>
            </select>
            <input required type="date" value={jvHeader.entryDate} onChange={(e) => setJvHeader({ ...jvHeader, entryDate: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
            <select value={jvHeader.branchId} onChange={(e) => setJvHeader({ ...jvHeader, branchId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
              <option value="">Default Branch</option>
              {companyBranches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          </div>
          <input required placeholder="Voucher Narration" value={jvHeader.description} onChange={(e) => setJvHeader({ ...jvHeader, description: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md" />

          <div className="space-y-2 max-h-60 overflow-y-auto border border-slate-200 rounded p-2">
            {jvLines.map((line, idx) => (
              <div key={idx} className="grid grid-cols-12 gap-1.5 items-center">
                <select
                  required
                  value={line.accountId}
                  onChange={(e) => {
                    const next = [...jvLines];
                    next[idx].accountId = e.target.value;
                    setJvLines(next);
                  }}
                  className="col-span-4 px-2 py-1.5 border border-slate-300 rounded"
                >
                  <option value="">Account</option>
                  {overview.accounts.map((a: any) => <option key={a.id} value={a.id}>{a.accountCode} · {a.accountName}</option>)}
                </select>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  placeholder="Debit"
                  value={line.debit}
                  onChange={(e) => {
                    const next = [...jvLines];
                    next[idx].debit = e.target.value;
                    setJvLines(next);
                  }}
                  className="col-span-2 px-2 py-1.5 border border-slate-300 rounded font-mono-num"
                />
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  placeholder="Credit"
                  value={line.credit}
                  onChange={(e) => {
                    const next = [...jvLines];
                    next[idx].credit = e.target.value;
                    setJvLines(next);
                  }}
                  className="col-span-2 px-2 py-1.5 border border-slate-300 rounded font-mono-num"
                />
                <select
                  value={line.costCenterId}
                  onChange={(e) => {
                    const next = [...jvLines];
                    next[idx].costCenterId = e.target.value;
                    setJvLines(next);
                  }}
                  className="col-span-2 px-1.5 py-1.5 border border-slate-300 rounded"
                >
                  <option value="">CC</option>
                  {overview.costCenters.map((c: any) => <option key={c.id} value={c.id}>{c.code}</option>)}
                </select>
                <select
                  value={line.profitCenterId}
                  onChange={(e) => {
                    const next = [...jvLines];
                    next[idx].profitCenterId = e.target.value;
                    setJvLines(next);
                  }}
                  className="col-span-2 px-1.5 py-1.5 border border-slate-300 rounded"
                >
                  <option value="">PC</option>
                  {overview.profitCenters.map((p: any) => <option key={p.id} value={p.id}>{p.code}</option>)}
                </select>
              </div>
            ))}
          </div>

          <div className="flex items-center justify-between font-mono-num">
            <button
              type="button"
              onClick={() => setJvLines([...jvLines, { accountId: '', debit: '0', credit: '0', costCenterId: '', profitCenterId: '', narration: '' }])}
              className="px-2.5 py-1 border border-slate-300 rounded hover:bg-slate-50"
            >
              + Add Line
            </button>
            <span className={Math.abs(jvTotals.diff) < 0.01 && jvTotals.dr > 0 ? 'text-[#059669] font-semibold' : 'text-red-700 font-semibold'}>
              Dr {formatPKR(jvTotals.dr)} · Cr {formatPKR(jvTotals.cr)} (Diff {formatPKR(jvTotals.diff)})
            </span>
          </div>

          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setOpenJvModal(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Post Voucher</button>
          </div>
        </form>
      </Modal>

      {/* MODAL: IMMUTABLE REVERSAL */}
      <Modal open={Boolean(reverseTarget)} title={`Reverse Voucher ${reverseTarget?.voucherNumber || ''}`} onClose={() => setReverseTarget(null)}>
        <form onSubmit={handleReverse} className="space-y-3 text-xs">
          <div className="text-slate-600">
            Creates an immutable opposing reversal voucher without silently editing the posted transaction.
          </div>
          <input required type="date" value={reverseForm.reversalDate} onChange={(e) => setReverseForm({ ...reverseForm, reversalDate: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md" />
          <input required placeholder="Mandatory audit reason for reversal..." value={reverseForm.reason} onChange={(e) => setReverseForm({ ...reverseForm, reason: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md" />
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setReverseTarget(null)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-red-700 text-white font-semibold rounded-md">Post Reversal Voucher</button>
          </div>
        </form>
      </Modal>

      {/* MODAL: EXPENSE */}
      <Modal open={openExpModal} title="Record Operating Expense" onClose={() => setOpenExpModal(false)}>
        <form onSubmit={handlePostExpense} className="space-y-3 text-xs">
          <div className="grid grid-cols-2 gap-2">
            <select required value={expForm.branchId} onChange={(e) => setExpForm({ ...expForm, branchId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
              <option value="">Select Branch</option>
              {companyBranches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
            <select value={expForm.expenseCategory} onChange={(e) => setExpForm({ ...expForm, expenseCategory: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
              {['OPERATING', 'FUEL_FLEET', 'WAREHOUSE_RENT', 'UTILITIES', 'SALARIES', 'MARKETING_SCHEME', 'ADMIN', 'MAINTENANCE'].map((c) => (
                <option key={c} value={c}>{c}</option>
              ))}
            </select>
          </div>
          <select required value={expForm.expenseAccountId} onChange={(e) => setExpForm({ ...expForm, expenseAccountId: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Expense Account</option>
            {overview.accounts.filter((a: any) => a.accountType === 'EXPENSE').map((a: any) => (
              <option key={a.id} value={a.id}>{a.accountCode} — {a.accountName}</option>
            ))}
          </select>
          <select required value={expForm.paidFromAccountId} onChange={(e) => setExpForm({ ...expForm, paidFromAccountId: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Paid From (Cash / Bank)</option>
            {bankCashAccounts.map((a: any) => <option key={a.id} value={a.id}>{a.accountCode} — {a.accountName}</option>)}
          </select>
          <div className="grid grid-cols-2 gap-2">
            <select value={expForm.costCenterId} onChange={(e) => setExpForm({ ...expForm, costCenterId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
              <option value="">Cost Center (Optional)</option>
              {overview.costCenters.map((c: any) => <option key={c.id} value={c.id}>{c.code} · {c.name}</option>)}
            </select>
            <select value={expForm.profitCenterId} onChange={(e) => setExpForm({ ...expForm, profitCenterId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
              <option value="">Profit Center (Optional)</option>
              {overview.profitCenters.map((p: any) => <option key={p.id} value={p.id}>{p.code} · {p.name}</option>)}
            </select>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <input required type="number" step="0.01" placeholder="Amount (Rs.)" value={expForm.amount} onChange={(e) => setExpForm({ ...expForm, amount: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
            <input required type="date" value={expForm.expenseDate} onChange={(e) => setExpForm({ ...expForm, expenseDate: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          </div>
          <input required placeholder="Expense Description" value={expForm.description} onChange={(e) => setExpForm({ ...expForm, description: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md" />
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setOpenExpModal(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Post Expense</button>
          </div>
        </form>
      </Modal>

      {/* MODAL: NEW FINANCIAL YEAR */}
      <Modal open={openFyModal} title="Create Financial Year" onClose={() => setOpenFyModal(false)}>
        <form onSubmit={handleCreateFy} className="space-y-3 text-xs">
          <input required placeholder="Label (e.g. FY 2027-28)" value={fyForm.label} onChange={(e) => setFyForm({ ...fyForm, label: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md" />
          <div className="grid grid-cols-2 gap-2">
            <input required type="date" value={fyForm.startDate} onChange={(e) => setFyForm({ ...fyForm, startDate: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
            <input required type="date" value={fyForm.endDate} onChange={(e) => setFyForm({ ...fyForm, endDate: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          </div>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={fyForm.autoGeneratePeriods} onChange={(e) => setFyForm({ ...fyForm, autoGeneratePeriods: e.target.checked })} />
            <span>Auto-generate monthly accounting periods</span>
          </label>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setOpenFyModal(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Create Financial Year</button>
          </div>
        </form>
      </Modal>

      {/* MODAL: CLOSE FINANCIAL YEAR */}
      <Modal open={Boolean(closeFyTarget)} title={`Close Financial Year ${closeFyTarget?.label || ''}`} onClose={() => setCloseFyTarget(null)}>
        <form onSubmit={handleCloseFy} className="space-y-3 text-xs">
          <div className="text-slate-600">
            Closing transfers all Income and Expense balances to Retained Earnings, locks all periods in this Financial Year, and optionally carries forward Asset/Liability/Equity opening balances.
          </div>
          <select value={closeFyForm.retainedEarningsAccountId} onChange={(e) => setCloseFyForm({ ...closeFyForm, retainedEarningsAccountId: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Auto-use / Provision 3020 Retained Earnings</option>
            {overview.accounts.filter((a: any) => a.accountType === 'EQUITY').map((a: any) => (
              <option key={a.id} value={a.id}>{a.accountCode} · {a.accountName}</option>
            ))}
          </select>
          <input placeholder="Closing Notes" value={closeFyForm.notes} onChange={(e) => setCloseFyForm({ ...closeFyForm, notes: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md" />
          <label className="flex items-center gap-2 font-medium">
            <input type="checkbox" checked={closeFyForm.carryForward} onChange={(e) => setCloseFyForm({ ...closeFyForm, carryForward: e.target.checked })} />
            <span>Immediately carry forward ending balances to next Financial Year</span>
          </label>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setCloseFyTarget(null)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-red-700 text-white font-semibold rounded-md">Execute Year-End Close</button>
          </div>
        </form>
      </Modal>

      {/* MODAL: CARRY FORWARD */}
      <Modal open={Boolean(carryFwdTarget)} title={`Carry Forward Opening Balances (${carryFwdTarget?.label || ''})`} onClose={() => setCarryFwdTarget(null)}>
        <form onSubmit={handleCarryForward} className="space-y-3 text-xs">
          <select value={cfForm.targetFinancialYearId} onChange={(e) => setCfForm({ ...cfForm, targetFinancialYearId: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Auto-create Next Financial Year</option>
            {overview.financialYears.filter((f: any) => !f.isClosed && f.id !== carryFwdTarget?.id).map((f: any) => (
              <option key={f.id} value={f.id}>{f.label} ({f.startDate} → {f.endDate})</option>
            ))}
          </select>
          <input placeholder="Optional Next FY Label (if auto-creating)" value={cfForm.nextFyLabel} onChange={(e) => setCfForm({ ...cfForm, nextFyLabel: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md" />
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setCarryFwdTarget(null)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#059669] text-white font-semibold rounded-md">Carry Forward Balances</button>
          </div>
        </form>
      </Modal>

      {/* MODAL: AUTHORIZED PERIOD REOPEN */}
      <Modal open={Boolean(reopenTarget)} title={`Reopen Closed Period ${reopenTarget?.periodCode || ''}`} onClose={() => setReopenTarget(null)}>
        <form onSubmit={handleReopenPeriod} className="space-y-3 text-xs">
          <div className="text-slate-600">
            Authorized reopening is logged to the company Audit Trail and sends a control alert.
          </div>
          <input required minLength={5} placeholder="Mandatory reason for reopening period..." value={reopenReason} onChange={(e) => setReopenReason(e.target.value)} className="w-full px-3 py-2 border border-slate-300 rounded-md" />
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setReopenTarget(null)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-amber-700 text-white font-semibold rounded-md">Confirm Authorized Reopen</button>
          </div>
        </form>
      </Modal>

      {/* MODAL: COST CENTER */}
      <Modal open={openCcModal} title="Add Cost Center" onClose={() => setOpenCcModal(false)}>
        <form onSubmit={handleCreateCostCenter} className="space-y-3 text-xs">
          <div className="grid grid-cols-2 gap-2">
            <input required placeholder="Code (CC-LHR-WH)" value={ccForm.code} onChange={(e) => setCcForm({ ...ccForm, code: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
            <select value={ccForm.centerType} onChange={(e) => setCcForm({ ...ccForm, centerType: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
              {['DEPARTMENT', 'WAREHOUSE', 'FLEET', 'PRODUCTION', 'ADMIN', 'BRANCH'].map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
          </div>
          <input required placeholder="Cost Center Name" value={ccForm.name} onChange={(e) => setCcForm({ ...ccForm, name: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md" />
          <div className="grid grid-cols-2 gap-2">
            <select value={ccForm.branchId} onChange={(e) => setCcForm({ ...ccForm, branchId: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
              <option value="">Company-wide / Shared</option>
              {companyBranches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
            <input type="number" step="0.01" placeholder="Budget (Rs.)" value={ccForm.budgetAmount} onChange={(e) => setCcForm({ ...ccForm, budgetAmount: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setOpenCcModal(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Create Cost Center</button>
          </div>
        </form>
      </Modal>

      {/* MODAL: PROFIT CENTER */}
      <Modal open={openPcModal} title="Add Profit Center" onClose={() => setOpenPcModal(false)}>
        <form onSubmit={handleCreateProfitCenter} className="space-y-3 text-xs">
          <div className="grid grid-cols-2 gap-2">
            <input required placeholder="Code (PC-VAN-LHE)" value={pcForm.code} onChange={(e) => setPcForm({ ...pcForm, code: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
            <select value={pcForm.segment} onChange={(e) => setPcForm({ ...pcForm, segment: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md">
              {['PRIMARY_DISTRIBUTION', 'SECONDARY_RETAIL', 'VAN_SALES', 'PHARMA_COLD', 'MANUFACTURING', 'GENERAL'].map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
          </div>
          <input required placeholder="Profit Center Name" value={pcForm.name} onChange={(e) => setPcForm({ ...pcForm, name: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md" />
          <div className="grid grid-cols-2 gap-2">
            <input type="number" step="0.01" placeholder="Target Revenue (Rs.)" value={pcForm.targetRevenue} onChange={(e) => setPcForm({ ...pcForm, targetRevenue: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
            <input type="number" step="0.01" placeholder="Target Profit (Rs.)" value={pcForm.targetProfit} onChange={(e) => setPcForm({ ...pcForm, targetProfit: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setOpenPcModal(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#059669] text-white font-semibold rounded-md">Create Profit Center</button>
          </div>
        </form>
      </Modal>

      {/* MODAL: NEW BANK RECONCILIATION */}
      <Modal open={openRecModal} title="Start Bank Reconciliation Session" onClose={() => setOpenRecModal(false)}>
        <form onSubmit={handleCreateBankRec} className="space-y-3 text-xs">
          <select required value={recForm.bankAccountId} onChange={(e) => setRecForm({ ...recForm, bankAccountId: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md">
            <option value="">Select Bank / Cash Account</option>
            {bankCashAccounts.map((a: any) => <option key={a.id} value={a.id}>{a.accountCode} — {a.accountName}</option>)}
          </select>
          <div className="grid grid-cols-3 gap-2">
            <input required type="date" value={recForm.statementDate} onChange={(e) => setRecForm({ ...recForm, statementDate: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
            <input required type="date" value={recForm.periodStart} onChange={(e) => setRecForm({ ...recForm, periodStart: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
            <input required type="date" value={recForm.periodEnd} onChange={(e) => setRecForm({ ...recForm, periodEnd: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <input required type="number" step="0.01" placeholder="Statement Opening Balance" value={recForm.statementOpeningBalance} onChange={(e) => setRecForm({ ...recForm, statementOpeningBalance: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
            <input required type="number" step="0.01" placeholder="Statement Closing Balance" value={recForm.statementClosingBalance} onChange={(e) => setRecForm({ ...recForm, statementClosingBalance: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setOpenRecModal(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Start Session</button>
          </div>
        </form>
      </Modal>

      {/* MODAL: ADD BANK STATEMENT LINE */}
      <Modal open={openStmtLineModal} title="Add Bank Statement Line" onClose={() => setOpenStmtLineModal(false)}>
        <form onSubmit={handleAddStmtLine} className="space-y-3 text-xs">
          <div className="grid grid-cols-2 gap-2">
            <input required type="date" value={stmtLineForm.txnDate} onChange={(e) => setStmtLineForm({ ...stmtLineForm, txnDate: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
            <input placeholder="Bank Ref / Cheque #" value={stmtLineForm.referenceNo} onChange={(e) => setStmtLineForm({ ...stmtLineForm, referenceNo: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          </div>
          <input required placeholder="Statement Narration" value={stmtLineForm.description} onChange={(e) => setStmtLineForm({ ...stmtLineForm, description: e.target.value })} className="w-full px-3 py-2 border border-slate-300 rounded-md" />
          <div className="grid grid-cols-2 gap-2">
            <input type="number" step="0.01" min="0" placeholder="Withdrawal / Debit" value={stmtLineForm.debitAmount} onChange={(e) => setStmtLineForm({ ...stmtLineForm, debitAmount: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
            <input type="number" step="0.01" min="0" placeholder="Deposit / Credit" value={stmtLineForm.creditAmount} onChange={(e) => setStmtLineForm({ ...stmtLineForm, creditAmount: e.target.value })} className="px-3 py-2 border border-slate-300 rounded-md" />
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setOpenStmtLineModal(false)} className="px-4 py-2 border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">Add Line</button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
