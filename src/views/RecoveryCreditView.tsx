import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  CalendarClock,
  CheckCircle2,
  CreditCard,
  Download,
  PhoneCall,
  Plus,
  RefreshCw,
  ShieldAlert,
  SlidersHorizontal,
  Target,
  XCircle,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext.tsx';
import { apiFetch, exportToCsv } from '../lib/api.ts';
import { formatNumber, formatPKR, formatPKTDate } from '../lib/pk-validators.ts';
import { ColumnDef, DataTable, FeedbackBanner, Modal, PageHeader, StatTile, StatusText } from '../components/ErpUi.tsx';

type RecoveryTab = 'overview' | 'releases' | 'followups' | 'payables_reports';

function todayPKT(): string {
  const now = new Date(Date.now() + 5 * 60 * 60 * 1000);
  return now.toISOString().slice(0, 10);
}

function addDays(dateStr: string, days: number): string {
  const ms = new Date(`${dateStr}T00:00:00Z`).getTime();
  if (Number.isNaN(ms)) return dateStr;
  return new Date(ms + days * 86_400_000).toISOString().slice(0, 10);
}

function riskColorClass(category: string): string {
  switch (String(category || '').toUpperCase()) {
    case 'CRITICAL':
      return 'text-red-700 font-semibold';
    case 'HIGH':
      return 'text-amber-700 font-semibold';
    case 'MEDIUM':
      return 'text-slate-700 font-medium';
    default:
      return 'text-[#059669] font-medium';
  }
}

export function RecoveryCreditView() {
  const { can } = useAuth();
  const [activeTab, setActiveTab] = useState<RecoveryTab>('overview');
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; type: 'success' | 'error' } | null>(null);

  // Overview Filters
  const [partyTypeFilter, setPartyTypeFilter] = useState<'ALL' | 'DISTRIBUTOR' | 'CUSTOMER'>('ALL');
  const [riskFilter, setRiskFilter] = useState<'ALL' | 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL'>('ALL');
  const [overdueOnly, setOverdueOnly] = useState(false);
  const [holdOnly, setHoldOnly] = useState(false);
  const [agingBasis, setAgingBasis] = useState<'INVOICE_DATE' | 'DUE_DATE'>('INVOICE_DATE');
  const [periodMonth, setPeriodMonth] = useState(todayPKT().slice(0, 7));

  const [overview, setOverview] = useState<any>({
    policy: null,
    kpis: {
      totalReceivablesPosted: 0,
      totalOverdue: 0,
      totalPayablesPosted: 0,
      totalPayablesOverdue: 0,
      accountsOnHold: 0,
      overdueAccountsCount: 0,
      highCriticalRiskCount: 0,
      pendingReleasesCount: 0,
      dailyCollectionsToday: 0,
      monthlyCollected: 0,
      monthlyRecoveryTarget: 0,
      collectionEfficiencyPct: 0,
    },
    receivableAgingSummary: { d0_30: 0, d31_60: 0, d61_90: 0, d90Plus: 0, notYetDue: 0, totalOpenInvoices: 0, totalOverdue: 0 },
    payableAgingSummary: { d0_30: 0, d31_60: 0, d61_90: 0, d90Plus: 0, notYetDue: 0, totalOpenInvoices: 0, totalOverdue: 0 },
    parties: [],
    suppliersPayableAging: [],
    creditReleases: [],
    followups: [],
    overdueAlerts: [],
    recoveryHistory: [],
    targets: [],
    salesmanPerformance: [],
    lookups: { branches: [], accounts: [], salesmen: [] },
  });

  // Daily collections report state
  const [reportFrom, setReportFrom] = useState(todayPKT());
  const [reportTo, setReportTo] = useState(todayPKT());
  const [reportSalesmanId, setReportSalesmanId] = useState('');
  const [reportMethod, setReportMethod] = useState('ALL');
  const [dailyReport, setDailyReport] = useState<any>({
    fromDate: todayPKT(),
    toDate: todayPKT(),
    totalReceiptsCount: 0,
    totalCollectedAmount: 0,
    proratedTargetAmount: 0,
    collectionEfficiencyPct: 0,
    byMethod: {},
    bySalesman: [],
    items: [],
  });

  // Policy editable state
  const [policyForm, setPolicyForm] = useState({
    defaultCustomerCreditDays: 30,
    defaultDistributorCreditDays: 30,
    defaultSupplierCreditDays: 30,
    graceDays: 0,
    blockSalesOnCreditHold: true,
    blockSalesOnOverdue: true,
    autoHoldDaysOverdue: 60,
    autoHoldOnLimitBreach: false,
    tier1ReleaseLimit: 50000,
    tier2ReleaseLimit: 200000,
    tier1LimitIncrease: 100000,
    tier2LimitIncrease: 500000,
  });

  // Modals
  const [ledgerModalOpen, setLedgerModalOpen] = useState(false);
  const [ledgerLoading, setLedgerLoading] = useState(false);
  const [ledgerData, setLedgerData] = useState<any>(null);

  const [receiptModalOpen, setReceiptModalOpen] = useState(false);
  const [receiptForm, setReceiptForm] = useState({
    partyType: 'DISTRIBUTOR' as 'DISTRIBUTOR' | 'CUSTOMER',
    partyId: '',
    partyName: '',
    accountId: '',
    salesmanId: '',
    paymentMethod: 'CASH' as 'CASH' | 'BANK_TRANSFER' | 'CHEQUE' | 'ONLINE',
    amount: '',
    receiptDate: todayPKT(),
    referenceNo: '',
    notes: '',
    autoAllocateFifo: true,
    idempotencyKey: '',
    openInvoices: [] as any[],
    manualAllocations: {} as Record<string, string>,
  });

  const [followupModalOpen, setFollowupModalOpen] = useState(false);
  const [followupForm, setFollowupForm] = useState({
    partyType: 'DISTRIBUTOR' as 'DISTRIBUTOR' | 'CUSTOMER',
    partyId: '',
    partyName: '',
    salesmanId: '',
    followupDate: todayPKT(),
    channel: 'PHONE_CALL',
    outcome: 'PROMISED_TO_PAY',
    commitmentDate: addDays(todayPKT(), 5),
    commitmentAmount: '',
    nextFollowupDate: addDays(todayPKT(), 6),
    notes: '',
  });

  const [profileModalOpen, setProfileModalOpen] = useState(false);
  const [profileForm, setProfileForm] = useState({
    partyType: 'DISTRIBUTOR' as 'DISTRIBUTOR' | 'CUSTOMER',
    partyId: '',
    partyName: '',
    creditLimit: '',
    creditDays: '30',
    creditHold: false,
    creditHoldReason: '',
    riskCategory: 'LOW',
    notes: '',
  });

  const [releaseModalOpen, setReleaseModalOpen] = useState(false);
  const [releaseForm, setReleaseForm] = useState({
    partyType: 'DISTRIBUTOR' as 'DISTRIBUTOR' | 'CUSTOMER',
    partyId: '',
    requestType: 'RELEASE_HOLD' as 'RELEASE_HOLD' | 'TEMP_LIMIT_OVERRIDE' | 'PERMANENT_LIMIT_CHANGE',
    requestedExtraLimit: '0',
    newCreditLimit: '',
    validUntilDate: addDays(todayPKT(), 7),
    reason: '',
  });

  const [targetModalOpen, setTargetModalOpen] = useState(false);
  const [targetForm, setTargetForm] = useState({
    periodMonth: todayPKT().slice(0, 7),
    targetScope: 'SALESMAN' as 'COMPANY' | 'BRANCH' | 'SALESMAN' | 'DISTRIBUTOR' | 'CUSTOMER',
    branchId: '',
    salesmanId: '',
    distributorId: '',
    customerId: '',
    targetAmount: '',
    notes: '',
  });

  const loadOverview = useCallback(async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams({
        partyType: partyTypeFilter,
        riskCategory: riskFilter,
        overdueOnly: String(overdueOnly),
        holdOnly: String(holdOnly),
        agingBasis,
        periodMonth,
      });
      const data = await apiFetch(`/api/v1/recovery/overview?${qs.toString()}`);
      setOverview(data);
      if (data.policy) {
        setPolicyForm({
          defaultCustomerCreditDays: Number(data.policy.defaultCustomerCreditDays ?? 30),
          defaultDistributorCreditDays: Number(data.policy.defaultDistributorCreditDays ?? 30),
          defaultSupplierCreditDays: Number(data.policy.defaultSupplierCreditDays ?? 30),
          graceDays: Number(data.policy.graceDays ?? 0),
          blockSalesOnCreditHold: Boolean(data.policy.blockSalesOnCreditHold),
          blockSalesOnOverdue: Boolean(data.policy.blockSalesOnOverdue),
          autoHoldDaysOverdue: Number(data.policy.autoHoldDaysOverdue ?? 60),
          autoHoldOnLimitBreach: Boolean(data.policy.autoHoldOnLimitBreach),
          tier1ReleaseLimit: Number(data.policy.tier1ReleaseLimit ?? 50000),
          tier2ReleaseLimit: Number(data.policy.tier2ReleaseLimit ?? 200000),
          tier1LimitIncrease: Number(data.policy.tier1LimitIncrease ?? 100000),
          tier2LimitIncrease: Number(data.policy.tier2LimitIncrease ?? 500000),
        });
      }
    } catch (err: any) {
      setFeedback({ text: err.message || 'Failed to load recovery data.', type: 'error' });
    } finally {
      setLoading(false);
    }
  }, [partyTypeFilter, riskFilter, overdueOnly, holdOnly, agingBasis, periodMonth]);

  const loadDailyReport = useCallback(async () => {
    try {
      const qs = new URLSearchParams({
        from: reportFrom,
        to: reportTo,
        paymentMethod: reportMethod,
      });
      if (reportSalesmanId) qs.set('salesmanId', reportSalesmanId);
      const data = await apiFetch(`/api/v1/recovery/reports/daily-collections?${qs.toString()}`);
      setDailyReport(data);
    } catch (err: any) {
      setFeedback({ text: err.message || 'Failed to load daily collection report.', type: 'error' });
    }
  }, [reportFrom, reportTo, reportSalesmanId, reportMethod]);

  useEffect(() => {
    loadOverview();
  }, [loadOverview]);

  useEffect(() => {
    if (activeTab === 'payables_reports') {
      loadDailyReport();
    }
  }, [activeTab, loadDailyReport]);

  const openLedgerModal = async (partyType: 'DISTRIBUTOR' | 'CUSTOMER' | 'SUPPLIER', partyId: string) => {
    setLedgerModalOpen(true);
    setLedgerLoading(true);
    setLedgerData(null);
    try {
      const data = await apiFetch(
        `/api/v1/recovery/ledger?partyType=${partyType}&partyId=${partyId}&agingBasis=${agingBasis}`
      );
      setLedgerData(data);
    } catch (err: any) {
      setFeedback({ text: err.message || 'Failed to load party ledger.', type: 'error' });
      setLedgerModalOpen(false);
    } finally {
      setLedgerLoading(false);
    }
  };

  const openReceiptModal = async (party: any) => {
    const defaultAcc = overview.lookups?.accounts?.[0]?.id || '';
    setReceiptForm({
      partyType: party.partyType,
      partyId: party.id,
      partyName: party.name,
      accountId: defaultAcc,
      salesmanId: '',
      paymentMethod: 'CASH',
      amount: party.overdueAmount > 0 ? String(party.overdueAmount) : String(Math.max(0, party.postedOutstanding)),
      receiptDate: todayPKT(),
      referenceNo: '',
      notes: '',
      autoAllocateFifo: true,
      idempotencyKey: crypto.randomUUID(),
      openInvoices: [],
      manualAllocations: {},
    });
    setReceiptModalOpen(true);
    try {
      const ledger = await apiFetch(`/api/v1/recovery/ledger?partyType=${party.partyType}&partyId=${party.id}`);
      setReceiptForm((prev) => ({
        ...prev,
        openInvoices: ledger.openDocuments || [],
      }));
    } catch {
      // keep modal usable even if open invoice prefetch fails
    }
  };

  const handleSubmitReceipt = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    try {
      const manualAllocs = Object.entries(receiptForm.manualAllocations)
        .map(([salesInvoiceId, val]) => ({ salesInvoiceId, amount: Number(val) }))
        .filter((x) => !Number.isNaN(x.amount) && x.amount > 0);

      const payload: any = {
        partyType: receiptForm.partyType,
        distributorId: receiptForm.partyType === 'DISTRIBUTOR' ? receiptForm.partyId : null,
        customerId: receiptForm.partyType === 'CUSTOMER' ? receiptForm.partyId : null,
        salesmanId: receiptForm.salesmanId || null,
        accountId: receiptForm.accountId,
        paymentMethod: receiptForm.paymentMethod,
        amount: Number(receiptForm.amount),
        receiptDate: receiptForm.receiptDate,
        referenceNo: receiptForm.referenceNo || null,
        notes: receiptForm.notes || null,
        autoAllocateFifo: manualAllocs.length > 0 ? false : receiptForm.autoAllocateFifo,
        allocations: manualAllocs.length > 0 ? manualAllocs : undefined,
        idempotencyKey: receiptForm.idempotencyKey || crypto.randomUUID(),
      };

      const res = await apiFetch('/api/v1/recovery/receipts', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      setReceiptModalOpen(false);
      setFeedback({
        text: res.deduplicated
          ? `Receipt ${res.receipt?.receiptNumber} already recorded (duplicate prevented).`
          : `Recovery receipt ${res.receipt?.receiptNumber} posted (${formatPKR(res.receipt?.amount)}). New balance: ${formatPKR(res.balanceAfter)}.`,
        type: 'success',
      });
      await loadOverview();
      if (activeTab === 'payables_reports') await loadDailyReport();
    } catch (err: any) {
      setFeedback({ text: err.message || 'Failed to record receipt.', type: 'error' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleScanOverdue = async () => {
    if (submitting) return;
    setSubmitting(true);
    try {
      const res = await apiFetch('/api/v1/recovery/scan-overdue', {
        method: 'POST',
        body: JSON.stringify({ createAlerts: true }),
      });
      setFeedback({
        text: `Overdue evaluation completed: ${res.flaggedOverdueCount} overdue accounts flagged, ${res.autoHoldCount} auto credit holds applied, ${res.brokenMarkedCount} missed commitments marked broken.`,
        type: 'success',
      });
      await loadOverview();
    } catch (err: any) {
      setFeedback({ text: err.message || 'Overdue scan failed.', type: 'error' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleSavePolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    try {
      await apiFetch('/api/v1/recovery/policy', {
        method: 'PUT',
        body: JSON.stringify(policyForm),
      });
      setFeedback({ text: 'Credit control policy and approval thresholds saved.', type: 'success' });
      await loadOverview();
    } catch (err: any) {
      setFeedback({ text: err.message || 'Failed to update policy.', type: 'error' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmitProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    try {
      await apiFetch(`/api/v1/recovery/parties/${profileForm.partyType}/${profileForm.partyId}/credit-profile`, {
        method: 'PUT',
        body: JSON.stringify({
          creditLimit: Number(profileForm.creditLimit),
          creditDays: Number(profileForm.creditDays),
          creditHold: profileForm.creditHold,
          creditHoldReason: profileForm.creditHold ? profileForm.creditHoldReason || 'Manual credit hold' : null,
          riskCategory: profileForm.riskCategory,
          notes: profileForm.notes || undefined,
        }),
      });
      setProfileModalOpen(false);
      setFeedback({ text: `Credit profile updated for ${profileForm.partyName}.`, type: 'success' });
      await loadOverview();
    } catch (err: any) {
      setFeedback({ text: err.message || 'Failed to update credit profile.', type: 'error' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmitReleaseRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    try {
      const created = await apiFetch('/api/v1/recovery/credit-releases', {
        method: 'POST',
        body: JSON.stringify({
          partyType: releaseForm.partyType,
          distributorId: releaseForm.partyType === 'DISTRIBUTOR' ? releaseForm.partyId : null,
          customerId: releaseForm.partyType === 'CUSTOMER' ? releaseForm.partyId : null,
          requestType: releaseForm.requestType,
          requestedExtraLimit: Number(releaseForm.requestedExtraLimit || 0),
          newCreditLimit: releaseForm.newCreditLimit ? Number(releaseForm.newCreditLimit) : null,
          validUntilDate: releaseForm.validUntilDate || null,
          reason: releaseForm.reason,
        }),
      });
      setReleaseModalOpen(false);
      setFeedback({
        text: `Credit release request ${created.requestNumber} submitted (${created.requiredApprovalLevel} approval required).`,
        type: 'success',
      });
      await loadOverview();
    } catch (err: any) {
      setFeedback({ text: err.message || 'Failed to submit credit release request.', type: 'error' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleDecideRelease = async (id: string, decision: 'APPROVED' | 'REJECTED') => {
    if (submitting) return;
    setSubmitting(true);
    try {
      const updated = await apiFetch(`/api/v1/recovery/credit-releases/${id}/decide`, {
        method: 'POST',
        body: JSON.stringify({ decision, reviewNotes: `${decision} via Credit Control Desk` }),
      });
      setFeedback({
        text: `Credit release ${updated.requestNumber} marked ${decision}.`,
        type: 'success',
      });
      await loadOverview();
    } catch (err: any) {
      setFeedback({ text: err.message || `Failed to ${decision.toLowerCase()} request.`, type: 'error' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmitFollowup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    try {
      await apiFetch('/api/v1/recovery/followups', {
        method: 'POST',
        body: JSON.stringify({
          partyType: followupForm.partyType,
          distributorId: followupForm.partyType === 'DISTRIBUTOR' ? followupForm.partyId : null,
          customerId: followupForm.partyType === 'CUSTOMER' ? followupForm.partyId : null,
          salesmanId: followupForm.salesmanId || null,
          followupDate: followupForm.followupDate,
          channel: followupForm.channel,
          outcome: followupForm.outcome,
          commitmentDate: followupForm.commitmentDate || null,
          commitmentAmount: followupForm.commitmentAmount ? Number(followupForm.commitmentAmount) : null,
          nextFollowupDate: followupForm.nextFollowupDate || null,
          notes: followupForm.notes || null,
        }),
      });
      setFollowupModalOpen(false);
      setFeedback({ text: `Payment follow-up logged for ${followupForm.partyName}.`, type: 'success' });
      await loadOverview();
    } catch (err: any) {
      setFeedback({ text: err.message || 'Failed to log payment follow-up.', type: 'error' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleCommitmentStatus = async (id: string, commitmentStatus: 'FULFILLED' | 'BROKEN') => {
    if (submitting) return;
    setSubmitting(true);
    try {
      await apiFetch(`/api/v1/recovery/followups/${id}/commitment`, {
        method: 'PATCH',
        body: JSON.stringify({ commitmentStatus }),
      });
      setFeedback({ text: `Payment commitment marked ${commitmentStatus}.`, type: 'success' });
      await loadOverview();
    } catch (err: any) {
      setFeedback({ text: err.message || 'Failed to update commitment.', type: 'error' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleSaveTarget = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    try {
      await apiFetch('/api/v1/recovery/targets', {
        method: 'POST',
        body: JSON.stringify({
          periodMonth: targetForm.periodMonth,
          targetScope: targetForm.targetScope,
          branchId: targetForm.branchId || null,
          salesmanId: targetForm.salesmanId || null,
          distributorId: targetForm.distributorId || null,
          customerId: targetForm.customerId || null,
          targetAmount: Number(targetForm.targetAmount),
          notes: targetForm.notes || null,
        }),
      });
      setTargetModalOpen(false);
      setFeedback({ text: 'Recovery collection target saved.', type: 'success' });
      await loadOverview();
    } catch (err: any) {
      setFeedback({ text: err.message || 'Failed to save recovery target.', type: 'error' });
    } finally {
      setSubmitting(false);
    }
  };

  const partyColumns: ColumnDef<any>[] = useMemo(
    () => [
      {
        key: 'party',
        header: 'Account',
        render: (r) => (
          <div>
            <div className="font-medium text-slate-900">{r.name}</div>
            <div className="text-[11px] text-slate-500">
              {r.partyType} · {r.code} · {r.branchName}
            </div>
          </div>
        ),
      },
      {
        key: 'terms',
        header: 'Limit / Days',
        align: 'right',
        render: (r) => (
          <div>
            <div className="text-slate-900">{formatPKR(r.creditLimit)}</div>
            <div className="text-[11px] text-slate-500">{r.creditDays} days term</div>
          </div>
        ),
      },
      {
        key: 'outstanding',
        header: 'Posted Outstanding',
        align: 'right',
        render: (r) => (
          <div>
            <div className="font-semibold text-slate-900">{formatPKR(r.postedOutstanding)}</div>
            <div className="text-[11px] text-slate-500">
              Avail: {formatPKR(r.availableCredit)} ({r.utilizationPct}%)
            </div>
          </div>
        ),
      },
      {
        key: 'agingBuckets',
        header: 'Aging (0-30 / 31-60 / 61-90 / 90+)',
        align: 'right',
        render: (r) => (
          <div className="text-[11px] space-y-0.5">
            <div className="text-slate-700">
              {formatNumber(r.aging.d0_30)} / {formatNumber(r.aging.d31_60)}
            </div>
            <div className={r.aging.d61_90 + r.aging.d90Plus > 0 ? 'text-red-700 font-medium' : 'text-slate-500'}>
              {formatNumber(r.aging.d61_90)} / {formatNumber(r.aging.d90Plus)}
            </div>
          </div>
        ),
      },
      {
        key: 'overdue',
        header: 'Overdue & Hold',
        render: (r) => (
          <div className="space-y-0.5 text-xs">
            <div className={r.isOverdue ? 'text-red-700 font-semibold font-mono-num' : 'text-slate-500'}>
              {r.isOverdue ? `${formatPKR(r.overdueAmount)} (${r.maxOverdueDays}d)` : 'Current'}
            </div>
            {r.creditHold ? (
              <div className="text-red-700 font-medium">CREDIT HOLD</div>
            ) : r.hasActiveOverride ? (
              <div className="text-amber-700 font-medium">Override until {r.creditOverrideUntil}</div>
            ) : (
              <div className="text-[#059669]">Active</div>
            )}
          </div>
        ),
      },
      {
        key: 'risk',
        header: 'Risk',
        render: (r) => (
          <div>
            <span className={riskColorClass(r.riskCategory)}>{r.riskCategory}</span>
            <div className="text-[11px] text-slate-500 tabular-nums">Score {r.riskScore}/100</div>
          </div>
        ),
      },
      {
        key: 'actions',
        header: 'Actions',
        align: 'right',
        render: (r) => (
          <div className="flex items-center justify-end gap-1.5 flex-wrap">
            <button
              type="button"
              onClick={() => openLedgerModal(r.partyType, r.id)}
              className="px-2 py-1 text-[11px] font-medium border border-slate-300 rounded bg-white hover:bg-slate-50 text-slate-700 whitespace-nowrap shrink-0"
            >
              Ledger
            </button>
            {can('recovery', 'create') && (
              <button
                type="button"
                onClick={() => openReceiptModal(r)}
                className="px-2 py-1 text-[11px] font-medium border border-[#14532D] rounded bg-[#14532D] hover:bg-[#0F3F22] text-white whitespace-nowrap shrink-0"
              >
                Collect
              </button>
            )}
            {can('recovery', 'create') && (
              <button
                type="button"
                onClick={() => {
                  setFollowupForm({
                    partyType: r.partyType,
                    partyId: r.id,
                    partyName: r.name,
                    salesmanId: '',
                    followupDate: todayPKT(),
                    channel: 'PHONE_CALL',
                    outcome: 'PROMISED_TO_PAY',
                    commitmentDate: addDays(todayPKT(), 5),
                    commitmentAmount: r.overdueAmount > 0 ? String(r.overdueAmount) : '',
                    nextFollowupDate: addDays(todayPKT(), 6),
                    notes: '',
                  });
                  setFollowupModalOpen(true);
                }}
                className="px-2 py-1 text-[11px] font-medium border border-slate-300 rounded bg-white hover:bg-slate-50 text-slate-700 whitespace-nowrap shrink-0"
              >
                Follow-Up
              </button>
            )}
            {can('recovery', 'edit') ? (
              <button
                type="button"
                onClick={() => {
                  setProfileForm({
                    partyType: r.partyType,
                    partyId: r.id,
                    partyName: r.name,
                    creditLimit: String(r.creditLimit),
                    creditDays: String(r.creditDays),
                    creditHold: Boolean(r.creditHold),
                    creditHoldReason: r.creditHoldReason || '',
                    riskCategory: r.riskCategory || 'LOW',
                    notes: '',
                  });
                  setProfileModalOpen(true);
                }}
                className="px-2 py-1 text-[11px] font-medium border border-slate-300 rounded bg-white hover:bg-slate-50 text-slate-700 whitespace-nowrap shrink-0"
              >
                Terms / Hold
              </button>
            ) : (
              can('recovery', 'create') && (
                <button
                  type="button"
                  onClick={() => {
                    setReleaseForm({
                      partyType: r.partyType,
                      partyId: r.id,
                      requestType: 'RELEASE_HOLD',
                      requestedExtraLimit: '0',
                      newCreditLimit: '',
                      validUntilDate: addDays(todayPKT(), 7),
                      reason: '',
                    });
                    setReleaseModalOpen(true);
                  }}
                  className="px-2 py-1 text-[11px] font-medium border border-amber-300 rounded bg-amber-50 text-amber-800 whitespace-nowrap shrink-0"
                >
                  Request Release
                </button>
              )
            )}
          </div>
        ),
      },
    ],
    [can, agingBasis]
  );

  const exportPartiesData = useMemo(
    () =>
      (overview.parties || []).map((p: any) => ({
        PartyType: p.partyType,
        Code: p.code,
        Name: p.name,
        Branch: p.branchName,
        CreditLimit: p.creditLimit,
        CreditDays: p.creditDays,
        PostedOutstanding: p.postedOutstanding,
        AvailableCredit: p.availableCredit,
        Bucket_0_30: p.aging.d0_30,
        Bucket_31_60: p.aging.d31_60,
        Bucket_61_90: p.aging.d61_90,
        Bucket_90_Plus: p.aging.d90Plus,
        OverdueAmount: p.overdueAmount,
        MaxOverdueDays: p.maxOverdueDays,
        CreditHold: p.creditHold ? 'YES' : 'NO',
        RiskCategory: p.riskCategory,
        RiskScore: p.riskScore,
      })),
    [overview.parties]
  );

  const releaseColumns: ColumnDef<any>[] = [
    {
      key: 'req',
      header: 'Request',
      render: (r) => (
        <div>
          <div className="font-semibold text-slate-900 font-mono-num">{r.requestNumber}</div>
          <div className="text-[11px] text-slate-500">{r.requestType.replace(/_/g, ' ')}</div>
        </div>
      ),
    },
    {
      key: 'party',
      header: 'Account',
      render: (r) => (
        <div>
          <div className="font-medium text-slate-900">{r.partyName}</div>
          <div className="text-[11px] text-slate-500">
            {r.partyType} · {r.partyCode}
          </div>
        </div>
      ),
    },
    {
      key: 'exposure',
      header: 'Balance / Requested',
      align: 'right',
      render: (r) => (
        <div>
          <div>Bal: {formatPKR(r.currentBalance)} / Lim: {formatPKR(r.creditLimit)}</div>
          <div className="text-[11px] text-slate-500">
            {r.requestType === 'PERMANENT_LIMIT_CHANGE'
              ? `New Limit: ${formatPKR(r.newCreditLimit)}`
              : `Extra Override: ${formatPKR(r.requestedExtraLimit)}`}
          </div>
        </div>
      ),
    },
    {
      key: 'tier',
      header: 'Required Tier & Status',
      render: (r) => (
        <div>
          <div className="text-[11px] font-semibold text-slate-700">{r.requiredApprovalLevel}</div>
          <StatusText status={r.status} />
        </div>
      ),
    },
    {
      key: 'reason',
      header: 'Justification',
      render: (r) => (
        <div className="max-w-xs">
          <div className="text-slate-700 truncate">{r.reason}</div>
          <div className="text-[11px] text-slate-400">By {r.requestedByName}</div>
        </div>
      ),
    },
    {
      key: 'actions',
      header: 'Decision',
      align: 'right',
      render: (r) =>
        r.status === 'PENDING' && can('recovery', 'approve') ? (
          <div className="flex items-center justify-end gap-1.5">
            <button
              type="button"
              disabled={submitting}
              onClick={() => handleDecideRelease(r.id, 'APPROVED')}
              className="px-2.5 py-1 text-[11px] font-semibold bg-[#14532D] hover:bg-[#0F3F22] text-white rounded disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              Approve
            </button>
            {can('recovery', 'reject') && (
              <button
                type="button"
                disabled={submitting}
                onClick={() => handleDecideRelease(r.id, 'REJECTED')}
                className="px-2.5 py-1 text-[11px] font-medium border border-red-300 text-red-700 hover:bg-red-50 rounded disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                Reject
              </button>
            )}
          </div>
        ) : (
          <span className="text-[11px] text-slate-500">{r.reviewedByName ? `By ${r.reviewedByName}` : '—'}</span>
        ),
    },
  ];

  const followupColumns: ColumnDef<any>[] = [
    {
      key: 'date',
      header: 'Follow-Up Date',
      render: (f) => (
        <div>
          <div className="font-medium text-slate-900">{formatPKTDate(f.followupDate)}</div>
          <div className="text-[11px] text-slate-500">{f.channel.replace(/_/g, ' ')}</div>
        </div>
      ),
    },
    {
      key: 'party',
      header: 'Account',
      render: (f) => (
        <div>
          <div className="font-medium text-slate-900">{f.partyName}</div>
          <div className="text-[11px] text-slate-500">{f.outcome.replace(/_/g, ' ')}</div>
        </div>
      ),
    },
    {
      key: 'commitment',
      header: 'Payment Commitment',
      align: 'right',
      render: (f) =>
        f.commitmentDate ? (
          <div>
            <div className="font-semibold text-slate-900">{formatPKR(f.commitmentAmount)}</div>
            <div className="text-[11px] text-slate-500">Due {formatPKTDate(f.commitmentDate)}</div>
          </div>
        ) : (
          <span className="text-slate-400">No commitment</span>
        ),
    },
    {
      key: 'status',
      header: 'Status & Notes',
      render: (f) => (
        <div className="max-w-xs">
          <StatusText status={f.commitmentStatus} />
          {f.notes && <div className="text-[11px] text-slate-500 truncate">{f.notes}</div>}
        </div>
      ),
    },
    {
      key: 'actions',
      header: 'Update',
      align: 'right',
      render: (f) =>
        f.commitmentStatus === 'PENDING' && can('recovery', 'edit') ? (
          <div className="flex items-center justify-end gap-1.5">
            <button
              type="button"
              disabled={submitting}
              onClick={() => handleCommitmentStatus(f.id, 'FULFILLED')}
              className="px-2 py-1 text-[11px] font-medium border border-emerald-300 text-emerald-800 bg-emerald-50 rounded whitespace-nowrap shrink-0"
            >
              Fulfilled
            </button>
            <button
              type="button"
              disabled={submitting}
              onClick={() => handleCommitmentStatus(f.id, 'BROKEN')}
              className="px-2 py-1 text-[11px] font-medium border border-red-300 text-red-700 bg-red-50 rounded whitespace-nowrap shrink-0"
            >
              Broken
            </button>
          </div>
        ) : (
          <span className="text-[11px] text-slate-400">{f.loggedByName}</span>
        ),
    },
  ];

  const supplierColumns: ColumnDef<any>[] = [
    {
      key: 'sup',
      header: 'Supplier',
      render: (s) => (
        <div>
          <div className="font-medium text-slate-900">{s.name}</div>
          <div className="text-[11px] text-slate-500">
            {s.code} · {s.city} · {s.creditDays}d terms
          </div>
        </div>
      ),
    },
    {
      key: 'bal',
      header: 'Posted Payable',
      align: 'right',
      render: (s) => <span className="font-semibold text-slate-900">{formatPKR(s.postedOutstanding)}</span>,
    },
    { key: 'b1', header: '0-30 Days', align: 'right', render: (s) => formatPKR(s.aging.d0_30) },
    { key: 'b2', header: '31-60 Days', align: 'right', render: (s) => formatPKR(s.aging.d31_60) },
    { key: 'b3', header: '61-90 Days', align: 'right', render: (s) => formatPKR(s.aging.d61_90) },
    {
      key: 'b4',
      header: '90+ Days',
      align: 'right',
      render: (s) => (
        <span className={s.aging.d90Plus > 0 ? 'text-red-700 font-semibold' : ''}>{formatPKR(s.aging.d90Plus)}</span>
      ),
    },
    {
      key: 'ov',
      header: 'Overdue',
      align: 'right',
      render: (s) => (
        <span className={s.aging.totalOverdue > 0 ? 'text-red-700 font-semibold' : 'text-slate-500'}>
          {formatPKR(s.aging.totalOverdue)}
        </span>
      ),
    },
    {
      key: 'act',
      header: 'Ledger',
      align: 'right',
      render: (s) => (
        <button
          type="button"
          onClick={() => openLedgerModal('SUPPLIER', s.id)}
          className="px-2.5 py-1 text-[11px] font-medium border border-slate-300 rounded bg-white hover:bg-slate-50 text-slate-700 whitespace-nowrap shrink-0"
        >
          AP Ledger
        </button>
      ),
    },
  ];

  const allSelectableParties = useMemo(
    () => overview.parties || [],
    [overview.parties]
  );

  return (
    <div>
      <PageHeader
        title="Recovery & Credit Control"
        subtitle="Receivable & payable aging, automated overdue risk scoring, credit holds & multi-tier releases, and salesman recovery tracking"
        exportData={exportPartiesData}
        exportFilename="credit_control_aging"
        onPrint
        primaryAction={
          can('recovery', 'create')
            ? {
                label: 'New Credit Release Request',
                onClick: () => {
                  const first = allSelectableParties[0];
                  setReleaseForm({
                    partyType: first?.partyType || 'DISTRIBUTOR',
                    partyId: first?.id || '',
                    requestType: 'RELEASE_HOLD',
                    requestedExtraLimit: '0',
                    newCreditLimit: '',
                    validUntilDate: addDays(todayPKT(), 7),
                    reason: '',
                  });
                  setReleaseModalOpen(true);
                },
              }
            : undefined
        }
      />

      <FeedbackBanner message={feedback?.text ?? null} type={feedback?.type ?? 'success'} onDismiss={() => setFeedback(null)} />

      {/* Navigation Tabs */}
      <div className="flex items-center gap-2 border-b border-slate-200 mb-5 overflow-x-auto no-print">
        {[
          { id: 'overview', label: 'Credit Control & AR Aging', icon: ShieldAlert },
          { id: 'releases', label: `Credit Releases & Policy (${overview.kpis?.pendingReleasesCount ?? 0})`, icon: SlidersHorizontal },
          { id: 'followups', label: 'Follow-Ups, Commitments & Targets', icon: Target },
          { id: 'payables_reports', label: 'Payable Aging & Daily Collections', icon: CalendarClock },
        ].map((t) => {
          const Icon = t.icon;
          const active = activeTab === t.id;
          return (
            <button
              key={t.id}
              type="button"
              onClick={() => setActiveTab(t.id as RecoveryTab)}
              className={`inline-flex items-center gap-2 px-3.5 py-2.5 text-xs font-medium border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                active
                  ? 'border-[#14532D] text-[#14532D] font-semibold'
                  : 'border-transparent text-slate-600 hover:text-slate-900'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              {t.label}
            </button>
          );
        })}
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-5 gap-3 mb-5">
        <StatTile
          label="Posted Receivables"
          value={formatPKR(overview.kpis?.totalReceivablesPosted)}
          meta={`Overdue: ${formatPKR(overview.kpis?.totalOverdue)}`}
          tone={overview.kpis?.totalOverdue > 0 ? 'amber' : 'neutral'}
        />
        <StatTile
          label="Overdue & Held Accounts"
          value={`${overview.kpis?.overdueAccountsCount ?? 0} Overdue / ${overview.kpis?.accountsOnHold ?? 0} Hold`}
          meta={`${overview.kpis?.highCriticalRiskCount ?? 0} High/Critical Risk`}
          tone={overview.kpis?.accountsOnHold > 0 ? 'crimson' : 'neutral'}
        />
        <StatTile
          label="Daily Collections (Today)"
          value={formatPKR(overview.kpis?.dailyCollectionsToday)}
          meta={`Month Collected: ${formatPKR(overview.kpis?.monthlyCollected)}`}
          tone="emerald"
        />
        <StatTile
          label={`Collection Efficiency (${periodMonth})`}
          value={`${overview.kpis?.collectionEfficiencyPct ?? 0}%`}
          meta={`Target: ${formatPKR(overview.kpis?.monthlyRecoveryTarget)}`}
          tone={(overview.kpis?.collectionEfficiencyPct ?? 0) >= 80 ? 'emerald' : 'amber'}
        />
        <StatTile
          label="Posted Payables (AP)"
          value={formatPKR(overview.kpis?.totalPayablesPosted)}
          meta={`AP Overdue: ${formatPKR(overview.kpis?.totalPayablesOverdue)}`}
          tone={overview.kpis?.totalPayablesOverdue > 0 ? 'crimson' : 'neutral'}
        />
      </div>

      {/* TAB 1: CREDIT CONTROL & AR AGING */}
      {activeTab === 'overview' && (
        <div className="space-y-5">
          {/* 4-Bucket Receivable Aging Bar + Overdue Actions */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            <div className="lg:col-span-2 bg-white border border-slate-200 rounded-lg p-4">
              <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                <div>
                  <h2 className="text-sm font-semibold text-slate-900">Receivable Aging Summary (PKR)</h2>
                  <p className="text-xs text-slate-500">
                    Computed from posted credit invoices, receipts, returns & credit notes
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <select
                    value={agingBasis}
                    onChange={(e) => setAgingBasis(e.target.value as 'INVOICE_DATE' | 'DUE_DATE')}
                    className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-md bg-white text-slate-700"
                  >
                    <option value="INVOICE_DATE">Basis: Invoice Date</option>
                    <option value="DUE_DATE">Basis: Due Date (Past Due)</option>
                  </select>
                  {can('recovery', 'edit') && (
                    <button
                      type="button"
                      disabled={submitting}
                      onClick={handleScanOverdue}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold bg-[#14532D] hover:bg-[#0F3F22] text-white rounded-md disabled:opacity-50 whitespace-nowrap shrink-0"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      Run Overdue & Risk Scan
                    </button>
                  )}
                </div>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div className="border border-slate-200 rounded-md p-3">
                  <div className="text-[11px] font-medium text-slate-500">0 - 30 Days</div>
                  <div className="text-base font-semibold text-slate-900 font-mono-num mt-1">
                    {formatPKR(overview.receivableAgingSummary?.d0_30)}
                  </div>
                </div>
                <div className="border border-slate-200 rounded-md p-3">
                  <div className="text-[11px] font-medium text-slate-500">31 - 60 Days</div>
                  <div className="text-base font-semibold text-amber-700 font-mono-num mt-1">
                    {formatPKR(overview.receivableAgingSummary?.d31_60)}
                  </div>
                </div>
                <div className="border border-slate-200 rounded-md p-3">
                  <div className="text-[11px] font-medium text-slate-500">61 - 90 Days</div>
                  <div className="text-base font-semibold text-amber-700 font-mono-num mt-1">
                    {formatPKR(overview.receivableAgingSummary?.d61_90)}
                  </div>
                </div>
                <div className="border border-slate-200 rounded-md p-3">
                  <div className="text-[11px] font-medium text-slate-500">90+ Days</div>
                  <div className="text-base font-semibold text-red-700 font-mono-num mt-1">
                    {formatPKR(overview.receivableAgingSummary?.d90Plus)}
                  </div>
                </div>
              </div>
            </div>

            {/* Overdue Alerts Box */}
            <div className="bg-white border border-slate-200 rounded-lg p-4">
              <div className="flex items-center justify-between mb-2">
                <h2 className="text-sm font-semibold text-slate-900 flex items-center gap-1.5">
                  <AlertTriangle className="w-4 h-4 text-amber-600" />
                  Overdue Alerts
                </h2>
                <span className="text-[11px] text-slate-500 tabular-nums">
                  {overview.overdueAlerts?.length ?? 0} alerts
                </span>
              </div>
              <div className="space-y-2 max-h-36 overflow-y-auto pr-1">
                {(overview.overdueAlerts || []).length === 0 ? (
                  <p className="text-xs text-slate-500 py-4 text-center">No overdue credit alerts flagged.</p>
                ) : (
                  (overview.overdueAlerts || []).slice(0, 6).map((a: any) => (
                    <div key={a.id} className="text-xs border-b border-slate-100 pb-2 last:border-b-0">
                      <div className="font-medium text-slate-800">{a.title}</div>
                      <div className="text-[11px] text-slate-500">{a.message}</div>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>

          {/* Filter Strip */}
          <div className="bg-white border border-slate-200 rounded-lg p-3 flex flex-wrap items-center gap-3">
            <select
              value={partyTypeFilter}
              onChange={(e) => setPartyTypeFilter(e.target.value as any)}
              className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-md bg-white"
            >
              <option value="ALL">All Parties (Distributors & Customers)</option>
              <option value="DISTRIBUTOR">Distributors Only</option>
              <option value="CUSTOMER">Customers Only</option>
            </select>
            <select
              value={riskFilter}
              onChange={(e) => setRiskFilter(e.target.value as any)}
              className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-md bg-white"
            >
              <option value="ALL">All Risk Classes</option>
              <option value="LOW">LOW Risk</option>
              <option value="MEDIUM">MEDIUM Risk</option>
              <option value="HIGH">HIGH Risk</option>
              <option value="CRITICAL">CRITICAL Risk</option>
            </select>
            <label className="inline-flex items-center gap-1.5 text-xs text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={overdueOnly}
                onChange={(e) => setOverdueOnly(e.target.checked)}
                className="rounded border-slate-300"
              />
              Overdue Only
            </label>
            <label className="inline-flex items-center gap-1.5 text-xs text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={holdOnly}
                onChange={(e) => setHoldOnly(e.target.checked)}
                className="rounded border-slate-300"
              />
              Credit Hold Only
            </label>
            <button
              type="button"
              onClick={loadOverview}
              className="ml-auto px-3 py-1.5 text-xs font-medium border border-slate-300 rounded-md bg-white hover:bg-slate-50"
            >
              {loading ? 'Refreshing...' : 'Refresh'}
            </button>
          </div>

          {/* Party Credit & Aging Table */}
          <DataTable
            rows={overview.parties || []}
            columns={partyColumns}
            searchPlaceholder="Search distributor or customer by name, code, city..."
            searchFilter={(r, q) =>
              `${r.name} ${r.code} ${r.city} ${r.phone}`.toLowerCase().includes(q)
            }
            pageSize={12}
            emptyMessage={loading ? 'Loading credit accounts...' : 'No accounts match active filters.'}
          />
        </div>
      )}

      {/* TAB 2: CREDIT RELEASES & CONFIGURABLE POLICY */}
      {activeTab === 'releases' && (
        <div className="grid grid-cols-1 xl:grid-cols-3 gap-5">
          <div className="xl:col-span-2 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-900">Credit Release & Override Queue</h2>
              {can('recovery', 'create') && (
                <button
                  type="button"
                  onClick={() => {
                    const first = allSelectableParties[0];
                    setReleaseForm({
                      partyType: first?.partyType || 'DISTRIBUTOR',
                      partyId: first?.id || '',
                      requestType: 'RELEASE_HOLD',
                      requestedExtraLimit: '0',
                      newCreditLimit: '',
                      validUntilDate: addDays(todayPKT(), 7),
                      reason: '',
                    });
                    setReleaseModalOpen(true);
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold bg-[#14532D] hover:bg-[#0F3F22] text-white rounded-md whitespace-nowrap shrink-0"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Submit Release Request
                </button>
              )}
            </div>
            <DataTable
              rows={overview.creditReleases || []}
              columns={releaseColumns}
              searchPlaceholder="Search release request # or account..."
              searchFilter={(r, q) => `${r.requestNumber} ${r.partyName} ${r.reason}`.toLowerCase().includes(q)}
              pageSize={10}
              emptyMessage="No credit release requests recorded."
            />
          </div>

          <div className="bg-white border border-slate-200 rounded-lg p-4">
            <h2 className="text-sm font-semibold text-slate-900 mb-1">Credit Policy & Approval Thresholds</h2>
            <p className="text-xs text-slate-500 mb-4">
              Configure credit periods, automatic overdue hold triggers, and Tier 1/2/3 approval limits.
            </p>
            <form onSubmit={handleSavePolicy} className="space-y-3 text-xs">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Customer Credit Days</label>
                  <input
                    type="number"
                    min={0}
                    max={365}
                    value={policyForm.defaultCustomerCreditDays}
                    onChange={(e) => setPolicyForm({ ...policyForm, defaultCustomerCreditDays: Number(e.target.value) })}
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md font-mono-num"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Distributor Credit Days</label>
                  <input
                    type="number"
                    min={0}
                    max={365}
                    value={policyForm.defaultDistributorCreditDays}
                    onChange={(e) =>
                      setPolicyForm({ ...policyForm, defaultDistributorCreditDays: Number(e.target.value) })
                    }
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md font-mono-num"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Supplier Credit Days</label>
                  <input
                    type="number"
                    min={0}
                    max={365}
                    value={policyForm.defaultSupplierCreditDays}
                    onChange={(e) =>
                      setPolicyForm({ ...policyForm, defaultSupplierCreditDays: Number(e.target.value) })
                    }
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md font-mono-num"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Grace Period (Days)</label>
                  <input
                    type="number"
                    min={0}
                    max={90}
                    value={policyForm.graceDays}
                    onChange={(e) => setPolicyForm({ ...policyForm, graceDays: Number(e.target.value) })}
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md font-mono-num"
                  />
                </div>
              </div>

              <div>
                <label className="block font-medium text-slate-700 mb-1">Auto-Hold Overdue Threshold (Days)</label>
                <input
                  type="number"
                  min={0}
                  max={365}
                  value={policyForm.autoHoldDaysOverdue}
                  onChange={(e) => setPolicyForm({ ...policyForm, autoHoldDaysOverdue: Number(e.target.value) })}
                  className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md font-mono-num"
                />
              </div>

              <div className="grid grid-cols-2 gap-3 pt-1">
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Tier 1 Release Max (PKR)</label>
                  <input
                    type="number"
                    min={0}
                    value={policyForm.tier1ReleaseLimit}
                    onChange={(e) => setPolicyForm({ ...policyForm, tier1ReleaseLimit: Number(e.target.value) })}
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md font-mono-num"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Tier 2 Release Max (PKR)</label>
                  <input
                    type="number"
                    min={0}
                    value={policyForm.tier2ReleaseLimit}
                    onChange={(e) => setPolicyForm({ ...policyForm, tier2ReleaseLimit: Number(e.target.value) })}
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md font-mono-num"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Tier 1 Limit Increase Max</label>
                  <input
                    type="number"
                    min={0}
                    value={policyForm.tier1LimitIncrease}
                    onChange={(e) => setPolicyForm({ ...policyForm, tier1LimitIncrease: Number(e.target.value) })}
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md font-mono-num"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Tier 2 Limit Increase Max</label>
                  <input
                    type="number"
                    min={0}
                    value={policyForm.tier2LimitIncrease}
                    onChange={(e) => setPolicyForm({ ...policyForm, tier2LimitIncrease: Number(e.target.value) })}
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md font-mono-num"
                  />
                </div>
              </div>

              <div className="space-y-2 pt-2 border-t border-slate-100">
                <label className="flex items-center gap-2 text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={policyForm.blockSalesOnCreditHold}
                    onChange={(e) => setPolicyForm({ ...policyForm, blockSalesOnCreditHold: e.target.checked })}
                  />
                  Block credit sales when account is on Credit Hold
                </label>
                <label className="flex items-center gap-2 text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={policyForm.blockSalesOnOverdue}
                    onChange={(e) => setPolicyForm({ ...policyForm, blockSalesOnOverdue: e.target.checked })}
                  />
                  Block credit sales when account has overdue invoices
                </label>
                <label className="flex items-center gap-2 text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={policyForm.autoHoldOnLimitBreach}
                    onChange={(e) => setPolicyForm({ ...policyForm, autoHoldOnLimitBreach: e.target.checked })}
                  />
                  Auto-place hold on credit limit breach
                </label>
              </div>

              {can('recovery', 'approve') && (
                <button
                  type="submit"
                  disabled={submitting}
                  className="w-full py-2 px-4 bg-[#14532D] hover:bg-[#0F3F22] text-white font-semibold rounded-md disabled:opacity-50"
                >
                  {submitting ? 'Saving...' : 'Save Policy & Thresholds'}
                </button>
              )}
            </form>
          </div>
        </div>
      )}

      {/* TAB 3: FOLLOW-UPS, COMMITMENTS & RECOVERY TARGETS */}
      {activeTab === 'followups' && (
        <div className="space-y-6">
          {/* Salesman Collection Targets & Efficiency */}
          <div className="bg-white border border-slate-200 rounded-lg p-4">
            <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
              <div>
                <h2 className="text-sm font-semibold text-slate-900">
                  Salesman Collection Targets & Efficiency ({periodMonth})
                </h2>
                <p className="text-xs text-slate-500">
                  Real monthly collections vs assigned recovery targets
                </p>
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="month"
                  value={periodMonth}
                  onChange={(e) => setPeriodMonth(e.target.value)}
                  className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-md"
                />
                {can('recovery', 'edit') && (
                  <button
                    type="button"
                    onClick={() => {
                      setTargetForm({
                        periodMonth,
                        targetScope: 'SALESMAN',
                        branchId: overview.lookups?.branches?.[0]?.id || '',
                        salesmanId: overview.lookups?.salesmen?.[0]?.id || '',
                        distributorId: '',
                        customerId: '',
                        targetAmount: '',
                        notes: '',
                      });
                      setTargetModalOpen(true);
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold bg-[#14532D] hover:bg-[#0F3F22] text-white rounded-md whitespace-nowrap shrink-0"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    Set Recovery Target
                  </button>
                )}
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold text-slate-600">
                    <th className="py-2 px-3">Salesman</th>
                    <th className="py-2 px-3 text-right">Monthly Target</th>
                    <th className="py-2 px-3 text-right">Month Collected</th>
                    <th className="py-2 px-3 text-right">Daily Collected</th>
                    <th className="py-2 px-3 text-right">Efficiency %</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {(overview.salesmanPerformance || []).length === 0 ? (
                    <tr>
                      <td colSpan={5} className="py-6 text-center text-slate-500">
                        No salesmen configured for this scope.
                      </td>
                    </tr>
                  ) : (
                    (overview.salesmanPerformance || []).map((sm: any) => (
                      <tr key={sm.salesmanId} className="hover:bg-slate-50/70">
                        <td className="py-2 px-3">
                          <div className="font-medium text-slate-900">{sm.fullName}</div>
                          <div className="text-[11px] text-slate-500">{sm.salesmanCode}</div>
                        </td>
                        <td className="py-2 px-3 text-right font-mono-num">{formatPKR(sm.targetAmount)}</td>
                        <td className="py-2 px-3 text-right font-mono-num font-semibold text-slate-900">
                          {formatPKR(sm.collectedAmount)}
                        </td>
                        <td className="py-2 px-3 text-right font-mono-num">{formatPKR(sm.dailyCollected)}</td>
                        <td
                          className={`py-2 px-3 text-right font-mono-num font-semibold ${
                            sm.efficiencyPct >= 100
                              ? 'text-[#059669]'
                              : sm.efficiencyPct >= 60
                                ? 'text-amber-700'
                                : 'text-red-700'
                          }`}
                        >
                          {sm.efficiencyPct}%
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Payment Follow-Ups & Commitment Register */}
          <div>
            <div className="flex items-center justify-between mb-3">
              <h2 className="text-sm font-semibold text-slate-900">Payment Follow-Ups & Commitments</h2>
              {can('recovery', 'create') && allSelectableParties.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    const p = allSelectableParties[0];
                    setFollowupForm({
                      partyType: p.partyType,
                      partyId: p.id,
                      partyName: p.name,
                      salesmanId: '',
                      followupDate: todayPKT(),
                      channel: 'PHONE_CALL',
                      outcome: 'PROMISED_TO_PAY',
                      commitmentDate: addDays(todayPKT(), 5),
                      commitmentAmount: '',
                      nextFollowupDate: addDays(todayPKT(), 6),
                      notes: '',
                    });
                    setFollowupModalOpen(true);
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold bg-[#14532D] hover:bg-[#0F3F22] text-white rounded-md whitespace-nowrap shrink-0"
                >
                  <PhoneCall className="w-3.5 h-3.5" />
                  Log Follow-Up
                </button>
              )}
            </div>
            <DataTable
              rows={overview.followups || []}
              columns={followupColumns}
              searchPlaceholder="Search follow-ups by party or notes..."
              searchFilter={(f, q) => `${f.partyName} ${f.notes || ''} ${f.outcome}`.toLowerCase().includes(q)}
              pageSize={10}
              emptyMessage="No payment follow-ups logged yet."
            />
          </div>
        </div>
      )}

      {/* TAB 4: PAYABLE AGING & DAILY COLLECTION REPORTS */}
      {activeTab === 'payables_reports' && (
        <div className="space-y-6">
          {/* Supplier Payable Aging */}
          <div className="space-y-3">
            <div className="bg-white border border-slate-200 rounded-lg p-4">
              <h2 className="text-sm font-semibold text-slate-900 mb-3">Supplier Payable Aging (AP Summary)</h2>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div className="border border-slate-200 rounded-md p-3">
                  <div className="text-[11px] font-medium text-slate-500">0 - 30 Days</div>
                  <div className="text-base font-semibold text-slate-900 font-mono-num mt-1">
                    {formatPKR(overview.payableAgingSummary?.d0_30)}
                  </div>
                </div>
                <div className="border border-slate-200 rounded-md p-3">
                  <div className="text-[11px] font-medium text-slate-500">31 - 60 Days</div>
                  <div className="text-base font-semibold text-amber-700 font-mono-num mt-1">
                    {formatPKR(overview.payableAgingSummary?.d31_60)}
                  </div>
                </div>
                <div className="border border-slate-200 rounded-md p-3">
                  <div className="text-[11px] font-medium text-slate-500">61 - 90 Days</div>
                  <div className="text-base font-semibold text-amber-700 font-mono-num mt-1">
                    {formatPKR(overview.payableAgingSummary?.d61_90)}
                  </div>
                </div>
                <div className="border border-slate-200 rounded-md p-3">
                  <div className="text-[11px] font-medium text-slate-500">90+ Days</div>
                  <div className="text-base font-semibold text-red-700 font-mono-num mt-1">
                    {formatPKR(overview.payableAgingSummary?.d90Plus)}
                  </div>
                </div>
              </div>
            </div>

            <DataTable
              rows={overview.suppliersPayableAging || []}
              columns={supplierColumns}
              searchPlaceholder="Search supplier by name or code..."
              searchFilter={(s, q) => `${s.name} ${s.code} ${s.city}`.toLowerCase().includes(q)}
              pageSize={8}
              emptyMessage="No supplier payable records."
            />
          </div>

          {/* Daily Collection Report */}
          <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-slate-900">Daily Collection Report</h2>
                <p className="text-xs text-slate-500">
                  Total Collected: <strong className="text-slate-900 font-mono-num">{formatPKR(dailyReport.totalCollectedAmount)}</strong>{' '}
                  · Receipts: <strong className="font-mono-num">{dailyReport.totalReceiptsCount}</strong> · Efficiency vs Prorated Target:{' '}
                  <strong className="font-mono-num text-[#059669]">{dailyReport.collectionEfficiencyPct}%</strong>
                </p>
              </div>
              <button
                type="button"
                onClick={() =>
                  exportToCsv(
                    'daily_collection_report',
                    (dailyReport.items || []).map((i: any) => ({
                      ReceiptNumber: i.receiptNumber,
                      Date: i.receiptDate,
                      PartyType: i.partyType,
                      Party: i.partyName,
                      Branch: i.branchName,
                      Salesman: i.salesmanName,
                      PaymentMethod: i.paymentMethod,
                      DepositAccount: i.depositAccountName,
                      ReferenceNo: i.referenceNo || '',
                      Amount: i.amount,
                    }))
                  )
                }
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-slate-300 rounded-md bg-white hover:bg-slate-50 whitespace-nowrap shrink-0"
              >
                <Download className="w-3.5 h-3.5" />
                Export Collections CSV
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-3 text-xs">
              <div className="flex items-center gap-1.5">
                <span className="text-slate-500">From</span>
                <input
                  type="date"
                  value={reportFrom}
                  onChange={(e) => setReportFrom(e.target.value)}
                  className="px-2.5 py-1.5 border border-slate-300 rounded-md"
                />
              </div>
              <div className="flex items-center gap-1.5">
                <span className="text-slate-500">To</span>
                <input
                  type="date"
                  value={reportTo}
                  onChange={(e) => setReportTo(e.target.value)}
                  className="px-2.5 py-1.5 border border-slate-300 rounded-md"
                />
              </div>
              <select
                value={reportMethod}
                onChange={(e) => setReportMethod(e.target.value)}
                className="px-2.5 py-1.5 border border-slate-300 rounded-md bg-white"
              >
                <option value="ALL">All Payment Methods</option>
                <option value="CASH">Cash</option>
                <option value="BANK_TRANSFER">Bank Transfer</option>
                <option value="CHEQUE">Cheque</option>
                <option value="ONLINE">Online</option>
              </select>
              <select
                value={reportSalesmanId}
                onChange={(e) => setReportSalesmanId(e.target.value)}
                className="px-2.5 py-1.5 border border-slate-300 rounded-md bg-white"
              >
                <option value="">All Salesmen / Office</option>
                {(overview.lookups?.salesmen || []).map((sm: any) => (
                  <option key={sm.id} value={sm.id}>
                    {sm.fullName} ({sm.salesmanCode})
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={loadDailyReport}
                className="px-3 py-1.5 font-semibold bg-[#14532D] hover:bg-[#0F3F22] text-white rounded-md whitespace-nowrap shrink-0"
              >
                Apply Filter
              </button>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              {['CASH', 'BANK_TRANSFER', 'CHEQUE', 'ONLINE'].map((m) => (
                <div key={m} className="border border-slate-200 rounded-md p-3">
                  <div className="text-[11px] text-slate-500">{m.replace(/_/g, ' ')}</div>
                  <div className="text-sm font-semibold text-slate-900 font-mono-num mt-1">
                    {formatPKR(dailyReport.byMethod?.[m]?.amount || 0)}
                  </div>
                  <div className="text-[11px] text-slate-400">
                    {dailyReport.byMethod?.[m]?.count || 0} receipts
                  </div>
                </div>
              ))}
            </div>

            <DataTable
              rows={dailyReport.items || []}
              columns={[
                {
                  key: 'num',
                  header: 'Receipt #',
                  render: (i: any) => (
                    <div>
                      <div className="font-semibold text-slate-900 font-mono-num">{i.receiptNumber}</div>
                      <div className="text-[11px] text-slate-500">{formatPKTDate(i.receiptDate)}</div>
                    </div>
                  ),
                },
                {
                  key: 'party',
                  header: 'Account',
                  render: (i: any) => (
                    <div>
                      <div className="font-medium text-slate-900">{i.partyName}</div>
                      <div className="text-[11px] text-slate-500">
                        {i.partyType} · {i.branchName}
                      </div>
                    </div>
                  ),
                },
                {
                  key: 'sm',
                  header: 'Salesman / Collector',
                  render: (i: any) => i.salesmanName,
                },
                {
                  key: 'method',
                  header: 'Method & Account',
                  render: (i: any) => (
                    <div>
                      <div className="font-medium text-slate-800">{i.paymentMethod.replace(/_/g, ' ')}</div>
                      <div className="text-[11px] text-slate-500">
                        {i.depositAccountName}
                        {i.referenceNo ? ` · Ref: ${i.referenceNo}` : ''}
                      </div>
                    </div>
                  ),
                },
                {
                  key: 'amount',
                  header: 'Amount',
                  align: 'right',
                  render: (i: any) => <span className="font-semibold text-[#059669]">{formatPKR(i.amount)}</span>,
                },
              ]}
              pageSize={10}
              emptyMessage="No collection receipts in selected range."
            />
          </div>
        </div>
      )}

      {/* MODAL 1: PARTY LEDGER & RECOVERY HISTORY */}
      <Modal
        open={ledgerModalOpen}
        title={ledgerData ? `${ledgerData.partyName} (${ledgerData.partyCode}) — Statement & History` : 'Loading Statement...'}
        onClose={() => setLedgerModalOpen(false)}
      >
        {ledgerLoading || !ledgerData ? (
          <div className="py-10 text-center text-xs text-slate-500">Computing actual posted ledger & aging...</div>
        ) : (
          <div className="space-y-4 text-xs">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
              <div className="border border-slate-200 rounded p-2.5">
                <div className="text-[11px] text-slate-500">Posted Balance</div>
                <div className="text-sm font-semibold text-slate-900 font-mono-num">
                  {formatPKR(ledgerData.postedOutstanding)}
                </div>
              </div>
              <div className="border border-slate-200 rounded p-2.5">
                <div className="text-[11px] text-slate-500">Total Overdue</div>
                <div className="text-sm font-semibold text-red-700 font-mono-num">
                  {formatPKR(ledgerData.aging?.totalOverdue)}
                </div>
              </div>
              <div className="border border-slate-200 rounded p-2.5">
                <div className="text-[11px] text-slate-500">Credit Limit / Term</div>
                <div className="text-sm font-semibold text-slate-900 font-mono-num">
                  {ledgerData.partyType === 'SUPPLIER' ? `${ledgerData.creditDays}d` : `${formatPKR(ledgerData.creditLimit)} (${ledgerData.creditDays}d)`}
                </div>
              </div>
              <div className="border border-slate-200 rounded p-2.5">
                <div className="text-[11px] text-slate-500">90+ Days Bucket</div>
                <div className="text-sm font-semibold text-red-700 font-mono-num">
                  {formatPKR(ledgerData.aging?.d90Plus)}
                </div>
              </div>
            </div>

            {/* Open Documents Aging */}
            <div>
              <h4 className="font-semibold text-slate-900 mb-1.5">Open Documents ({ledgerData.openDocuments?.length || 0})</h4>
              <div className="border border-slate-200 rounded overflow-x-auto max-h-44 overflow-y-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="bg-slate-50 border-b border-slate-200 text-[11px] text-slate-600">
                      <th className="py-1.5 px-2">Doc #</th>
                      <th className="py-1.5 px-2">Date / Due</th>
                      <th className="py-1.5 px-2 text-right">Remaining</th>
                      <th className="py-1.5 px-2 text-right">Bucket / DPD</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {(ledgerData.openDocuments || []).length === 0 ? (
                      <tr>
                        <td colSpan={4} className="py-4 text-center text-slate-500">
                          No unpaid invoices/bills.
                        </td>
                      </tr>
                    ) : (
                      (ledgerData.openDocuments || []).map((doc: any) => (
                        <tr key={doc.id}>
                          <td className="py-1.5 px-2 font-mono-num font-medium">{doc.docNumber}</td>
                          <td className="py-1.5 px-2 text-slate-600">
                            {doc.docDate} → {doc.dueDate}
                          </td>
                          <td className="py-1.5 px-2 text-right font-mono-num font-semibold">
                            {formatPKR(doc.remainingAmount)}
                          </td>
                          <td className="py-1.5 px-2 text-right">
                            <span className={doc.isOverdue ? 'text-red-700 font-semibold' : 'text-slate-600'}>
                              {doc.bucket} {doc.isOverdue ? `(${doc.daysPastDue}d past due)` : '(Current)'}
                            </span>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Chronological Ledger */}
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <h4 className="font-semibold text-slate-900">Complete Chronological Ledger</h4>
                <button
                  type="button"
                  onClick={() => exportToCsv(`ledger_${ledgerData.partyCode}`, ledgerData.ledgerEntries || [])}
                  className="text-[11px] font-medium text-[#14532D] hover:underline"
                >
                  Export Ledger CSV
                </button>
              </div>
              <div className="border border-slate-200 rounded overflow-x-auto max-h-56 overflow-y-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="bg-slate-50 border-b border-slate-200 text-[11px] text-slate-600">
                      <th className="py-1.5 px-2">Date</th>
                      <th className="py-1.5 px-2">Document</th>
                      <th className="py-1.5 px-2 text-right">Debit</th>
                      <th className="py-1.5 px-2 text-right">Credit</th>
                      <th className="py-1.5 px-2 text-right">Balance</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {(ledgerData.ledgerEntries || []).map((e: any) => (
                      <tr key={e.id}>
                        <td className="py-1.5 px-2 whitespace-nowrap">{e.entryDate}</td>
                        <td className="py-1.5 px-2">
                          <div className="font-medium text-slate-900">{e.docNumber}</div>
                          <div className="text-[10px] text-slate-500">{e.narration}</div>
                        </td>
                        <td className="py-1.5 px-2 text-right font-mono-num">{e.debit > 0 ? formatPKR(e.debit) : '—'}</td>
                        <td className="py-1.5 px-2 text-right font-mono-num text-[#059669]">
                          {e.credit > 0 ? formatPKR(e.credit) : '—'}
                        </td>
                        <td className="py-1.5 px-2 text-right font-mono-num font-semibold">
                          {formatPKR(e.runningBalance)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Recovery History Timeline */}
            <div>
              <h4 className="font-semibold text-slate-900 mb-1.5">Recovery & Credit Control History</h4>
              <div className="border border-slate-200 rounded p-2.5 max-h-40 overflow-y-auto space-y-1.5">
                {(ledgerData.recoveryHistory || []).length === 0 ? (
                  <div className="text-slate-500 text-center py-2">No credit control events recorded yet.</div>
                ) : (
                  (ledgerData.recoveryHistory || []).map((ev: any) => (
                    <div key={ev.id} className="border-b border-slate-100 pb-1.5 last:border-b-0">
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="font-semibold text-slate-800">{ev.eventType.replace(/_/g, ' ')}</span>
                        <span className="text-slate-400">
                          {formatPKTDate(ev.createdAt)} · {ev.actorName || 'System'}
                        </span>
                      </div>
                      {ev.notes && <div className="text-[11px] text-slate-600">{ev.notes}</div>}
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        )}
      </Modal>

      {/* MODAL 2: PARTIAL / MULTI-INVOICE RECEIPT */}
      <Modal
        open={receiptModalOpen}
        title={`Record Recovery Receipt — ${receiptForm.partyName}`}
        onClose={() => setReceiptModalOpen(false)}
      >
        <form onSubmit={handleSubmitReceipt} className="space-y-3 text-xs">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block font-medium text-slate-700 mb-1">Amount (PKR)</label>
              <input
                type="number"
                step="0.01"
                min="0.01"
                required
                value={receiptForm.amount}
                onChange={(e) => setReceiptForm({ ...receiptForm, amount: e.target.value })}
                className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md font-mono-num"
              />
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">Receipt Date</label>
              <input
                type="date"
                required
                value={receiptForm.receiptDate}
                onChange={(e) => setReceiptForm({ ...receiptForm, receiptDate: e.target.value })}
                className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md"
              />
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">Deposit Account</label>
              <select
                required
                value={receiptForm.accountId}
                onChange={(e) => setReceiptForm({ ...receiptForm, accountId: e.target.value })}
                className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md bg-white"
              >
                {(overview.lookups?.accounts || []).map((a: any) => (
                  <option key={a.id} value={a.id}>
                    {a.accountCode || a.code} · {a.accountName || a.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">Payment Method</label>
              <select
                value={receiptForm.paymentMethod}
                onChange={(e) => setReceiptForm({ ...receiptForm, paymentMethod: e.target.value as any })}
                className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md bg-white"
              >
                <option value="CASH">Cash</option>
                <option value="BANK_TRANSFER">Bank Transfer</option>
                <option value="CHEQUE">Cheque</option>
                <option value="ONLINE">Online</option>
              </select>
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">Collected By Salesman (Optional)</label>
              <select
                value={receiptForm.salesmanId}
                onChange={(e) => setReceiptForm({ ...receiptForm, salesmanId: e.target.value })}
                className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md bg-white"
              >
                <option value="">Direct Office / Bank Deposit</option>
                {(overview.lookups?.salesmen || []).map((sm: any) => (
                  <option key={sm.id} value={sm.id}>
                    {sm.fullName} ({sm.salesmanCode})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">Reference / Cheque #</label>
              <input
                type="text"
                value={receiptForm.referenceNo}
                onChange={(e) => setReceiptForm({ ...receiptForm, referenceNo: e.target.value })}
                placeholder="e.g., CHQ-881209"
                className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md"
              />
            </div>
          </div>

          {receiptForm.openInvoices.length > 0 && (
            <div>
              <div className="flex items-center justify-between mb-1">
                <span className="font-medium text-slate-700">Invoice Allocation (Leave blank for automatic FIFO)</span>
                <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-600">
                  <input
                    type="checkbox"
                    checked={receiptForm.autoAllocateFifo}
                    onChange={(e) => setReceiptForm({ ...receiptForm, autoAllocateFifo: e.target.checked })}
                  />
                  Auto-Allocate FIFO
                </label>
              </div>
              <div className="border border-slate-200 rounded max-h-36 overflow-y-auto divide-y divide-slate-100">
                {receiptForm.openInvoices.map((inv) => (
                  <div key={inv.id} className="flex items-center justify-between px-2.5 py-1.5 gap-2">
                    <div>
                      <span className="font-mono-num font-medium">{inv.docNumber}</span>
                      <span className="text-slate-500 ml-2">Due: {formatPKR(inv.remainingAmount)}</span>
                    </div>
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      max={inv.remainingAmount}
                      placeholder="Auto"
                      value={receiptForm.manualAllocations[inv.id] || ''}
                      onChange={(e) =>
                        setReceiptForm({
                          ...receiptForm,
                          manualAllocations: {
                            ...receiptForm.manualAllocations,
                            [inv.id]: e.target.value,
                          },
                        })
                      }
                      className="w-28 px-2 py-1 border border-slate-300 rounded text-right font-mono-num"
                    />
                  </div>
                ))}
              </div>
            </div>
          )}

          <div>
            <label className="block font-medium text-slate-700 mb-1">Notes</label>
            <input
              type="text"
              value={receiptForm.notes}
              onChange={(e) => setReceiptForm({ ...receiptForm, notes: e.target.value })}
              placeholder="Recovery remarks..."
              className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md"
            />
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => setReceiptModalOpen(false)}
              className="px-3 py-1.5 border border-slate-300 rounded-md bg-white text-slate-700"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="px-4 py-1.5 bg-[#14532D] hover:bg-[#0F3F22] text-white font-semibold rounded-md disabled:opacity-50"
            >
              {submitting ? 'Posting...' : 'Post Recovery Receipt'}
            </button>
          </div>
        </form>
      </Modal>

      {/* MODAL 3: LOG FOLLOW-UP & COMMITMENT */}
      <Modal
        open={followupModalOpen}
        title={`Log Payment Follow-Up — ${followupForm.partyName}`}
        onClose={() => setFollowupModalOpen(false)}
      >
        <form onSubmit={handleSubmitFollowup} className="space-y-3 text-xs">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block font-medium text-slate-700 mb-1">Account</label>
              <select
                value={`${followupForm.partyType}:${followupForm.partyId}`}
                onChange={(e) => {
                  const [pType, pId] = e.target.value.split(':');
                  const match = allSelectableParties.find((x: any) => x.id === pId && x.partyType === pType);
                  setFollowupForm({
                    ...followupForm,
                    partyType: pType as any,
                    partyId: pId,
                    partyName: match?.name || '',
                  });
                }}
                className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md bg-white"
              >
                {allSelectableParties.map((p: any) => (
                  <option key={`${p.partyType}:${p.id}`} value={`${p.partyType}:${p.id}`}>
                    {p.name} ({p.partyType})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">Follow-Up Date</label>
              <input
                type="date"
                required
                value={followupForm.followupDate}
                onChange={(e) => setFollowupForm({ ...followupForm, followupDate: e.target.value })}
                className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md"
              />
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">Channel</label>
              <select
                value={followupForm.channel}
                onChange={(e) => setFollowupForm({ ...followupForm, channel: e.target.value })}
                className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md bg-white"
              >
                <option value="PHONE_CALL">Phone Call</option>
                <option value="IN_PERSON_VISIT">In-Person Visit</option>
                <option value="WHATSAPP">WhatsApp</option>
                <option value="EMAIL">Email</option>
                <option value="LEGAL_NOTICE">Legal Notice</option>
              </select>
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">Outcome</label>
              <select
                value={followupForm.outcome}
                onChange={(e) => setFollowupForm({ ...followupForm, outcome: e.target.value })}
                className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md bg-white"
              >
                <option value="PROMISED_TO_PAY">Promised to Pay</option>
                <option value="PARTIAL_PAID">Partial Payment Committed</option>
                <option value="REQUESTED_EXTENSION">Requested Extension</option>
                <option value="DISPUTED">Disputed Balance</option>
                <option value="NO_RESPONSE">No Response</option>
              </select>
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">Payment Commitment Date</label>
              <input
                type="date"
                value={followupForm.commitmentDate}
                onChange={(e) => setFollowupForm({ ...followupForm, commitmentDate: e.target.value })}
                className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md"
              />
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">Committed Amount (PKR)</label>
              <input
                type="number"
                step="0.01"
                min="0"
                value={followupForm.commitmentAmount}
                onChange={(e) => setFollowupForm({ ...followupForm, commitmentAmount: e.target.value })}
                className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md font-mono-num"
              />
            </div>
          </div>
          <div>
            <label className="block font-medium text-slate-700 mb-1">Notes</label>
            <textarea
              rows={2}
              value={followupForm.notes}
              onChange={(e) => setFollowupForm({ ...followupForm, notes: e.target.value })}
              className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md"
              placeholder="Summary of call/visit..."
            />
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => setFollowupModalOpen(false)}
              className="px-3 py-1.5 border border-slate-300 rounded-md bg-white"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="px-4 py-1.5 bg-[#14532D] hover:bg-[#0F3F22] text-white font-semibold rounded-md disabled:opacity-50"
            >
              {submitting ? 'Saving...' : 'Save Follow-Up'}
            </button>
          </div>
        </form>
      </Modal>

      {/* MODAL 4: EDIT PARTY CREDIT TERMS / HOLD / RISK */}
      <Modal
        open={profileModalOpen}
        title={`Credit Terms & Hold — ${profileForm.partyName}`}
        onClose={() => setProfileModalOpen(false)}
      >
        <form onSubmit={handleSubmitProfile} className="space-y-3 text-xs">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block font-medium text-slate-700 mb-1">Credit Limit (PKR)</label>
              <input
                type="number"
                step="0.01"
                min="0"
                required
                value={profileForm.creditLimit}
                onChange={(e) => setProfileForm({ ...profileForm, creditLimit: e.target.value })}
                className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md font-mono-num"
              />
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">Credit Period (Days)</label>
              <input
                type="number"
                min="0"
                max="365"
                required
                value={profileForm.creditDays}
                onChange={(e) => setProfileForm({ ...profileForm, creditDays: e.target.value })}
                className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md font-mono-num"
              />
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">Risk Classification</label>
              <select
                value={profileForm.riskCategory}
                onChange={(e) => setProfileForm({ ...profileForm, riskCategory: e.target.value })}
                className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md bg-white"
              >
                <option value="LOW">LOW</option>
                <option value="MEDIUM">MEDIUM</option>
                <option value="HIGH">HIGH</option>
                <option value="CRITICAL">CRITICAL</option>
              </select>
            </div>
            <div className="flex items-center pt-4">
              <label className="inline-flex items-center gap-2 font-medium text-slate-800 cursor-pointer">
                <input
                  type="checkbox"
                  checked={profileForm.creditHold}
                  onChange={(e) => setProfileForm({ ...profileForm, creditHold: e.target.checked })}
                />
                Place Account on Credit Hold
              </label>
            </div>
          </div>

          {profileForm.creditHold && (
            <div>
              <label className="block font-medium text-slate-700 mb-1">Credit Hold Reason</label>
              <input
                type="text"
                value={profileForm.creditHoldReason}
                onChange={(e) => setProfileForm({ ...profileForm, creditHoldReason: e.target.value })}
                placeholder="Reason for placing hold..."
                className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md"
              />
            </div>
          )}

          <div>
            <label className="block font-medium text-slate-700 mb-1">Audit Notes</label>
            <input
              type="text"
              value={profileForm.notes}
              onChange={(e) => setProfileForm({ ...profileForm, notes: e.target.value })}
              placeholder="Optional change remarks..."
              className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md"
            />
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => setProfileModalOpen(false)}
              className="px-3 py-1.5 border border-slate-300 rounded-md bg-white"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="px-4 py-1.5 bg-[#14532D] hover:bg-[#0F3F22] text-white font-semibold rounded-md disabled:opacity-50"
            >
              {submitting ? 'Saving...' : 'Update Credit Profile'}
            </button>
          </div>
        </form>
      </Modal>

      {/* MODAL 5: CREDIT RELEASE REQUEST */}
      <Modal
        open={releaseModalOpen}
        title="Submit Credit Release / Override Request"
        onClose={() => setReleaseModalOpen(false)}
      >
        <form onSubmit={handleSubmitReleaseRequest} className="space-y-3 text-xs">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block font-medium text-slate-700 mb-1">Account</label>
              <select
                required
                value={`${releaseForm.partyType}:${releaseForm.partyId}`}
                onChange={(e) => {
                  const [pType, pId] = e.target.value.split(':');
                  setReleaseForm({ ...releaseForm, partyType: pType as any, partyId: pId });
                }}
                className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md bg-white"
              >
                {allSelectableParties.map((p: any) => (
                  <option key={`${p.partyType}:${p.id}`} value={`${p.partyType}:${p.id}`}>
                    {p.name} ({p.partyType})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">Request Type</label>
              <select
                value={releaseForm.requestType}
                onChange={(e) => setReleaseForm({ ...releaseForm, requestType: e.target.value as any })}
                className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md bg-white"
              >
                <option value="RELEASE_HOLD">Release Credit Hold</option>
                <option value="TEMP_LIMIT_OVERRIDE">Temporary Limit Override</option>
                <option value="PERMANENT_LIMIT_CHANGE">Permanent Credit Limit Increase</option>
              </select>
            </div>
            {releaseForm.requestType === 'PERMANENT_LIMIT_CHANGE' ? (
              <div>
                <label className="block font-medium text-slate-700 mb-1">Proposed New Credit Limit (PKR)</label>
                <input
                  type="number"
                  min="1"
                  required
                  value={releaseForm.newCreditLimit}
                  onChange={(e) => setReleaseForm({ ...releaseForm, newCreditLimit: e.target.value })}
                  className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md font-mono-num"
                />
              </div>
            ) : (
              <div>
                <label className="block font-medium text-slate-700 mb-1">Extra Temporary Limit (PKR)</label>
                <input
                  type="number"
                  min="0"
                  value={releaseForm.requestedExtraLimit}
                  onChange={(e) => setReleaseForm({ ...releaseForm, requestedExtraLimit: e.target.value })}
                  className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md font-mono-num"
                />
              </div>
            )}
            <div>
              <label className="block font-medium text-slate-700 mb-1">Valid Until Date</label>
              <input
                type="date"
                value={releaseForm.validUntilDate}
                onChange={(e) => setReleaseForm({ ...releaseForm, validUntilDate: e.target.value })}
                className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md"
              />
            </div>
          </div>
          <div>
            <label className="block font-medium text-slate-700 mb-1">Business Justification</label>
            <textarea
              rows={2}
              required
              minLength={3}
              value={releaseForm.reason}
              onChange={(e) => setReleaseForm({ ...releaseForm, reason: e.target.value })}
              placeholder="Explain payment guarantee or dispatch urgency..."
              className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md"
            />
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => setReleaseModalOpen(false)}
              className="px-3 py-1.5 border border-slate-300 rounded-md bg-white"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="px-4 py-1.5 bg-[#14532D] hover:bg-[#0F3F22] text-white font-semibold rounded-md disabled:opacity-50"
            >
              {submitting ? 'Submitting...' : 'Submit for Approval'}
            </button>
          </div>
        </form>
      </Modal>

      {/* MODAL 6: SET RECOVERY TARGET */}
      <Modal open={targetModalOpen} title="Configure Recovery Target" onClose={() => setTargetModalOpen(false)}>
        <form onSubmit={handleSaveTarget} className="space-y-3 text-xs">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block font-medium text-slate-700 mb-1">Period Month</label>
              <input
                type="month"
                required
                value={targetForm.periodMonth}
                onChange={(e) => setTargetForm({ ...targetForm, periodMonth: e.target.value })}
                className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md"
              />
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">Target Scope</label>
              <select
                value={targetForm.targetScope}
                onChange={(e) => setTargetForm({ ...targetForm, targetScope: e.target.value as any })}
                className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md bg-white"
              >
                <option value="SALESMAN">Salesman Collection Target</option>
                <option value="COMPANY">Company Overall Target</option>
                <option value="BRANCH">Branch Target</option>
              </select>
            </div>
            {targetForm.targetScope === 'SALESMAN' && (
              <div>
                <label className="block font-medium text-slate-700 mb-1">Salesman</label>
                <select
                  required
                  value={targetForm.salesmanId}
                  onChange={(e) => setTargetForm({ ...targetForm, salesmanId: e.target.value })}
                  className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md bg-white"
                >
                  {(overview.lookups?.salesmen || []).map((sm: any) => (
                    <option key={sm.id} value={sm.id}>
                      {sm.fullName} ({sm.salesmanCode})
                    </option>
                  ))}
                </select>
              </div>
            )}
            {targetForm.targetScope === 'BRANCH' && (
              <div>
                <label className="block font-medium text-slate-700 mb-1">Branch</label>
                <select
                  required
                  value={targetForm.branchId}
                  onChange={(e) => setTargetForm({ ...targetForm, branchId: e.target.value })}
                  className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md bg-white"
                >
                  {(overview.lookups?.branches || []).map((b: any) => (
                    <option key={b.id} value={b.id}>
                      {b.name}
                    </option>
                  ))}
                </select>
              </div>
            )}
            <div>
              <label className="block font-medium text-slate-700 mb-1">Target Amount (PKR)</label>
              <input
                type="number"
                step="0.01"
                min="1"
                required
                value={targetForm.targetAmount}
                onChange={(e) => setTargetForm({ ...targetForm, targetAmount: e.target.value })}
                className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md font-mono-num"
              />
            </div>
          </div>
          <div>
            <label className="block font-medium text-slate-700 mb-1">Notes</label>
            <input
              type="text"
              value={targetForm.notes}
              onChange={(e) => setTargetForm({ ...targetForm, notes: e.target.value })}
              className="w-full px-2.5 py-1.5 border border-slate-300 rounded-md"
            />
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => setTargetModalOpen(false)}
              className="px-3 py-1.5 border border-slate-300 rounded-md bg-white"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="px-4 py-1.5 bg-[#14532D] hover:bg-[#0F3F22] text-white font-semibold rounded-md disabled:opacity-50"
            >
              {submitting ? 'Saving...' : 'Save Target'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
