import React, { useEffect, useState } from 'react';
import { apiFetch, exportToCsv } from '../lib/api.ts';
import { formatPKR, formatPKTDate } from '../lib/pk-validators.ts';
import { useAuth } from '../context/AuthContext.tsx';
import { DataTable, FeedbackBanner, Modal, PageHeader, StatTile, StatusText } from '../components/ErpUi.tsx';

type PortalSection = 'overview' | 'tracking' | 'payments' | 'schemes' | 'statement' | 'returns' | 'performance';

export function DistributorPortalView({
  initialDistributorId = '',
  embedded = false,
}: {
  initialDistributorId?: string;
  embedded?: boolean;
}) {
  const { erpUser, can } = useAuth();
  const [selectedDistId, setSelectedDistId] = useState(initialDistributorId);
  const [section, setSection] = useState<PortalSection>('overview');
  const [portalData, setPortalData] = useState<any>(null);
  const [pendingQueue, setPendingQueue] = useState<any[]>([]);
  const [returnBatches, setReturnBatches] = useState<any[]>([]);
  const [statementData, setStatementData] = useState<any>(null);
  const [stmtRange, setStmtRange] = useState({ fromDate: '', toDate: new Date().toISOString().slice(0, 10) });
  const [invoiceModal, setInvoiceModal] = useState<any>(null);
  const [msg, setMsg] = useState<{ text: string; type: 'error' | 'success' } | null>(null);

  // Order form
  const [portalOrder, setPortalOrder] = useState({ productId: '', qtyBaseUnits: '50' });

  // Online Gateway Checkout state
  const [gwForm, setGwForm] = useState({
    gatewayProvider: 'JAZZCASH',
    amount: '',
    depositAccountId: '',
    notes: '',
  });
  const [activeCheckout, setActiveCheckout] = useState<any>(null);

  // IBFT Upload form
  const [ibftForm, setIbftForm] = useState({
    bankName: 'Meezan Bank',
    senderAccountTitle: '',
    senderAccountNo: '',
    senderIban: '',
    ibftTransactionId: '',
    transferDate: new Date().toISOString().slice(0, 10),
    amount: '',
    depositAccountId: '',
    proofUrl: '',
    proofFileName: '',
    proofMimeType: '',
    proofDataBase64: '',
    notes: '',
  });

  // Scheme Claim form
  const [claimForm, setClaimForm] = useState({
    tradeSchemeId: '',
    productId: '',
    claimedQty: '10',
    preferredSettlementMode: 'CREDIT_NOTE',
    reason: '',
  });

  // Return Request form
  const [returnForm, setReturnForm] = useState({
    returnType: 'DISTRIBUTOR_RETURN',
    batchKey: '',
    qty: '5',
    disposition: 'QUARANTINE_DAMAGED',
    reason: '',
  });

  const canVerifyPayments = can('recovery', 'approve') && erpUser?.roleCode !== 'DISTRIBUTOR';

  const loadPortal = async (distIdOverride?: string) => {
    try {
      const targetId = distIdOverride ?? selectedDistId;
      const qs = targetId ? `?distributorId=${targetId}` : '';
      const data = await apiFetch<any>(`/api/v1/portal/distributor/overview${qs}`);
      setPortalData(data);
      if (data?.distributor?.id && !selectedDistId) {
        setSelectedDistId(data.distributor.id);
      }
      if (data?.depositAccounts?.[0]?.id && !gwForm.depositAccountId) {
        setGwForm((f) => ({ ...f, depositAccountId: data.depositAccounts[0].id }));
        setIbftForm((f) => ({ ...f, depositAccountId: data.depositAccounts[0].id }));
      }
      if (canVerifyPayments) {
        apiFetch<any[]>('/api/v1/portal/distributor/payments/pending').then(setPendingQueue).catch(() => {});
      }
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const loadStatement = async (distIdOverride?: string) => {
    const id = distIdOverride || portalData?.distributor?.id || selectedDistId;
    if (!id) return;
    try {
      const params = new URLSearchParams({ distributorId: id });
      if (stmtRange.fromDate) params.set('fromDate', stmtRange.fromDate);
      if (stmtRange.toDate) params.set('toDate', stmtRange.toDate);
      const data = await apiFetch<any>(`/api/v1/portal/distributor/statement?${params.toString()}`);
      setStatementData(data);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const loadReturnBatches = async (distIdOverride?: string) => {
    if (!can('returns', 'view')) return;
    const id = distIdOverride || portalData?.distributor?.id || selectedDistId;
    if (!id) return;
    try {
      const data = await apiFetch<any[]>(`/api/v1/portal/distributor/return-batches?distributorId=${id}`);
      setReturnBatches(data);
    } catch (err: any) {
      setMsg({ text: err.message || 'Failed to load invoiced batches for returns.', type: 'error' });
    }
  };

  useEffect(() => {
    loadPortal();
  }, [erpUser?.companyId, selectedDistId]);

  useEffect(() => {
    if (section === 'statement' && portalData?.distributor?.id) loadStatement();
    if (section === 'returns' && portalData?.distributor?.id) loadReturnBatches();
  }, [section, portalData?.distributor?.id]);

  const handlePortalOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const created = await apiFetch<any>('/api/v1/portal/distributor/orders', {
        method: 'POST',
        body: JSON.stringify({
          distributorId: portalData.distributor.id,
          productId: portalOrder.productId,
          qtyBaseUnits: Number(portalOrder.qtyBaseUnits),
          idempotencyKey: `PORTAL-ORD-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        }),
      });
      setMsg({ text: `Order ${created?.orderNumber || ''} submitted via Distributor Portal (Pending Sales Approval).`, type: 'success' });
      loadPortal();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handlePortalReceiveStock = async (salesInvoiceId: string) => {
    try {
      await apiFetch('/api/v1/channels/primary/receive-stock', {
        method: 'POST',
        body: JSON.stringify({
          salesInvoiceId,
          receivedDate: new Date().toISOString().slice(0, 10),
          idempotencyKey: `PORTAL-GRN-${salesInvoiceId.slice(0, 8)}`,
        }),
      });
      setMsg({ text: 'Primary stock received into Distributor-owned inventory.', type: 'success' });
      loadPortal();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleInitiateGateway = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await apiFetch<any>('/api/v1/portal/distributor/payments/gateway/initiate', {
        method: 'POST',
        body: JSON.stringify({
          distributorId: portalData.distributor.id,
          gatewayProvider: gwForm.gatewayProvider,
          amount: Number(gwForm.amount),
          depositAccountId: gwForm.depositAccountId || undefined,
          notes: gwForm.notes || undefined,
          idempotencyKey: `GW-INIT-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        }),
      });
      setActiveCheckout(res.checkoutSession);
      setMsg({ text: `Gateway checkout session ${res.checkoutSession.merchantRef} created. Confirm capture below.`, type: 'success' });
      loadPortal();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleConfirmGateway = async (status: 'SUCCESS' | 'FAILED') => {
    if (!activeCheckout) return;
    try {
      await apiFetch('/api/v1/portal/distributor/payments/gateway/confirm', {
        method: 'POST',
        body: JSON.stringify({
          merchantRef: activeCheckout.merchantRef,
          gatewaySignature: activeCheckout.signature,
          gatewayTransactionRef: `TXN-${Date.now().toString().slice(-8)}`,
          gatewayStatus: status,
        }),
      });
      setActiveCheckout(null);
      setGwForm((f) => ({ ...f, amount: '', notes: '' }));
      setMsg({
        text: status === 'SUCCESS' ? 'Gateway payment verified & Receipt Voucher posted to GL.' : 'Gateway transaction marked FAILED.',
        type: status === 'SUCCESS' ? 'success' : 'error',
      });
      loadPortal();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleFileUpload = (file: File | null) => {
    if (!file) return;
    if (file.size > 1_500_000) {
      setMsg({ text: 'Proof file must be 1.5 MB or smaller.', type: 'error' });
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      setIbftForm((f) => ({
        ...f,
        proofFileName: file.name,
        proofMimeType: file.type || 'image/png',
        proofDataBase64: result,
      }));
    };
    reader.readAsDataURL(file);
  };

  const handleSubmitIbft = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/portal/distributor/payments/ibft', {
        method: 'POST',
        body: JSON.stringify({
          distributorId: portalData.distributor.id,
          depositAccountId: ibftForm.depositAccountId || undefined,
          bankName: ibftForm.bankName,
          senderAccountTitle: ibftForm.senderAccountTitle,
          senderAccountNo: ibftForm.senderAccountNo,
          senderIban: ibftForm.senderIban || undefined,
          ibftTransactionId: ibftForm.ibftTransactionId,
          transferDate: ibftForm.transferDate,
          amount: Number(ibftForm.amount),
          proofFileName: ibftForm.proofFileName || undefined,
          proofMimeType: ibftForm.proofMimeType || undefined,
          proofDataBase64: ibftForm.proofDataBase64 || undefined,
          proofUrl: ibftForm.proofUrl || undefined,
          notes: ibftForm.notes || undefined,
          idempotencyKey: `IBFT-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        }),
      });
      setIbftForm((f) => ({
        ...f,
        ibftTransactionId: '',
        amount: '',
        proofFileName: '',
        proofMimeType: '',
        proofDataBase64: '',
        proofUrl: '',
        notes: '',
      }));
      setMsg({ text: 'IBFT proof uploaded successfully (Awaiting Finance Verification).', type: 'success' });
      loadPortal();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleVerifyIbft = async (paymentId: string, action: 'APPROVE' | 'REJECT') => {
    try {
      await apiFetch(`/api/v1/portal/distributor/payments/${paymentId}/verify`, {
        method: 'POST',
        body: JSON.stringify({
          action,
          verificationNotes: action === 'APPROVE' ? 'Verified via bank reconciliation' : undefined,
          rejectionReason: action === 'REJECT' ? 'Transaction reference not matched in bank statement' : undefined,
        }),
      });
      setMsg({
        text: action === 'APPROVE' ? 'IBFT verified & Receipt Voucher posted to AR/GL.' : 'IBFT proof rejected.',
        type: action === 'APPROVE' ? 'success' : 'error',
      });
      loadPortal();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleOpenInvoice = async (invoiceId: string) => {
    try {
      const data = await apiFetch<any>(`/api/v1/portal/distributor/invoices/${invoiceId}`);
      setInvoiceModal(data);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleSubmitSchemeClaim = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/portal/distributor/scheme-claims', {
        method: 'POST',
        body: JSON.stringify({
          distributorId: portalData.distributor.id,
          tradeSchemeId: claimForm.tradeSchemeId,
          preferredSettlementMode: claimForm.preferredSettlementMode,
          reason: claimForm.reason,
          idempotencyKey: `SCH-CLM-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          items: [{ productId: claimForm.productId, claimedQty: Number(claimForm.claimedQty) }],
        }),
      });
      setClaimForm((f) => ({ ...f, reason: '' }));
      setMsg({ text: 'Scheme claim registered for verification & settlement.', type: 'success' });
      loadPortal();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleSubmitReturn = async (e: React.FormEvent) => {
    e.preventDefault();
    const chosen = returnBatches.find((b) => `${b.salesInvoiceId}:${b.productId}:${b.batchId}` === returnForm.batchKey);
    if (!chosen) {
      setMsg({ text: 'Please select an invoiced product batch.', type: 'error' });
      return;
    }
    try {
      await apiFetch('/api/v1/portal/distributor/returns', {
        method: 'POST',
        body: JSON.stringify({
          distributorId: portalData.distributor.id,
          returnType: returnForm.returnType,
          salesInvoiceId: chosen.salesInvoiceId,
          warehouseId: chosen.warehouseId || undefined,
          disposition: returnForm.disposition,
          reason: returnForm.reason,
          items: [{ productId: chosen.productId, batchId: chosen.batchId, qty: Number(returnForm.qty) }],
        }),
      });
      setReturnForm((f) => ({ ...f, reason: '' }));
      setMsg({ text: 'Distributor return request submitted (Pending Warehouse Inspection).', type: 'success' });
      loadPortal();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const dist = portalData?.distributor;
  const credit = portalData?.creditSummary;
  const alerts: any[] = portalData?.outstandingAlerts || [];
  const perf = portalData?.performanceReport;

  const tabs: { key: PortalSection; label: string }[] = [
    { key: 'overview', label: 'Overview & Orders' },
    { key: 'tracking', label: 'Tracking & Invoices' },
    { key: 'payments', label: 'Payments (Gateway / IBFT)' },
    { key: 'schemes', label: 'Schemes & Claims' },
    { key: 'statement', label: 'AR Statement' },
    { key: 'returns', label: 'Return Requests' },
    { key: 'performance', label: 'Performance' },
  ];

  return (
    <div className="space-y-4">
      {!embedded && (
        <PageHeader
          title="Distributor Self-Service Portal"
          subtitle="Online & IBFT settlements, credit visibility, order/delivery tracking, FBR invoices, scheme claims, statements, and return requests"
        />
      )}

      {msg && <FeedbackBanner message={msg.text} type={msg.type} onDismiss={() => setMsg(null)} />}

      <div className="flex flex-wrap items-center justify-between gap-3">
        {portalData?.allDistributors?.length > 1 && (
          <div className="flex items-center gap-2 text-xs">
            <span className="text-slate-600 font-medium">Distributor Account:</span>
            <select
              value={selectedDistId}
              onChange={(e) => setSelectedDistId(e.target.value)}
              className="px-3 py-1.5 bg-white border border-slate-300 rounded-md"
            >
              {portalData.allDistributors.map((d: any) => (
                <option key={d.id} value={d.id}>
                  {d.businessName} ({d.code})
                </option>
              ))}
            </select>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-md">
          {tabs.map((t) => (
            <button
              key={t.key}
              type="button"
              onClick={() => setSection(t.key)}
              className={`px-3 py-1.5 text-xs font-medium rounded transition-colors ${
                section === t.key ? 'bg-[#14532D] text-white' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      {!dist ? (
        <div className="bg-white border border-slate-200 rounded-lg p-6 text-xs text-slate-500">
          No active distributor profile available for the selected scope.
        </div>
      ) : (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <StatTile
              label="Primary Balance Due"
              value={formatPKR(credit?.currentBalance ?? dist.currentBalance)}
              tone={credit?.isOverdue ? 'crimson' : 'amber'}
              meta={credit?.overdueAmount > 0 ? `Overdue: ${formatPKR(credit.overdueAmount)} (${credit.maxOverdueDays}d)` : 'Current on dues'}
            />
            <StatTile
              label="Approved Credit Limit"
              value={formatPKR(credit?.effectiveLimit ?? dist.creditLimit)}
              meta={
                credit?.overrideAmount > 0
                  ? `Includes Rs. ${Number(credit.overrideAmount).toLocaleString()} override until ${credit.creditOverrideUntil}`
                  : `Credit Terms: ${dist.creditDays} days`
              }
            />
            <StatTile
              label="Available Credit"
              value={formatPKR(credit?.availableCredit ?? 0)}
              tone={credit?.utilizationPct >= 85 ? 'crimson' : 'emerald'}
              meta={`Utilization: ${credit?.utilizationPct ?? 0}% · Risk: ${credit?.riskCategory ?? 'LOW'}`}
            />
            <StatTile
              label="Secondary Sell-Through"
              value={formatPKR(portalData.secondarySummary?.netSales ?? 0)}
              meta={`Retailer AR: ${formatPKR(portalData.secondarySummary?.retailerOutstanding ?? 0)}`}
            />
          </div>

          {alerts.length > 0 && (
            <div className="bg-white border border-slate-200 rounded-lg divide-y divide-slate-200">
              {alerts.map((a, idx) => (
                <div key={idx} className="px-4 py-2.5 flex items-start justify-between gap-4 text-xs">
                  <div>
                    <span
                      className={`font-semibold mr-2 ${
                        a.severity === 'CRITICAL'
                          ? 'text-red-700'
                          : a.severity === 'WARNING'
                          ? 'text-amber-700'
                          : 'text-slate-800'
                      }`}
                    >
                      [{a.severity}] {a.title}
                    </span>
                    <span className="text-slate-600">{a.message}</span>
                  </div>
                  <span className="font-mono-num text-[11px] text-slate-400 shrink-0">{a.code}</span>
                </div>
              ))}
            </div>
          )}

          {section === 'overview' && (
            <div className="space-y-4">
              {(portalData.pendingPrimaryReceipts || []).length > 0 && (
                <div>
                  <h3 className="text-xs font-semibold text-slate-800 mb-2">
                    Pending Primary Stock Receipts ({portalData.pendingPrimaryReceipts.length})
                  </h3>
                  <DataTable
                    rows={portalData.pendingPrimaryReceipts}
                    columns={[
                      { key: 'inv', header: 'Invoice #', render: (r: any) => <span className="font-mono-num">{r.invoiceNumber}</span> },
                      { key: 'dt', header: 'Invoice Date', render: (r: any) => formatPKTDate(r.invoiceDate) },
                      { key: 'tot', header: 'Amount', align: 'right', render: (r: any) => formatPKR(r.netTotal) },
                      {
                        key: 'act',
                        header: 'Action',
                        render: (r: any) =>
                          can('sales_channels', 'create') ? (
                            <button type="button" onClick={() => handlePortalReceiveStock(r.id)} className="text-[#14532D] font-semibold hover:underline">
                              Receive Into Own Stock
                            </button>
                          ) : (
                            <span className="text-slate-400">View Only</span>
                          ),
                      },
                    ]}
                  />
                </div>
              )}

              {can('sales', 'create') && (
                <div className="bg-white border border-slate-200 rounded-lg p-4">
                  <h3 className="text-xs font-semibold text-slate-900 mb-3">Quick Portal Order Placement</h3>
                  <form onSubmit={handlePortalOrder} className="flex flex-wrap gap-2 text-xs">
                    <select
                      required
                      value={portalOrder.productId}
                      onChange={(e) => setPortalOrder({ ...portalOrder, productId: e.target.value })}
                      className="px-3 py-2 border border-slate-300 rounded-md min-w-[260px]"
                    >
                      <option value="">Select Product from Live Catalogue</option>
                      {(portalData.catalogue || []).map((c: any) => (
                        <option key={c.id} value={c.id}>
                          {c.name} (Avail: {c.availableQty} · {formatPKR(c.distributorPrice)})
                        </option>
                      ))}
                    </select>
                    <input
                      required
                      type="number"
                      min="1"
                      value={portalOrder.qtyBaseUnits}
                      onChange={(e) => setPortalOrder({ ...portalOrder, qtyBaseUnits: e.target.value })}
                      className="px-3 py-2 border border-slate-300 rounded-md w-32 font-mono-num"
                      placeholder="Qty"
                    />
                    <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">
                      Place Order
                    </button>
                  </form>
                </div>
              )}

              <div>
                <h3 className="text-xs font-semibold text-slate-800 mb-2">Distributor-Owned Stock Balances</h3>
                <DataTable
                  rows={portalData.distributorInventory || []}
                  emptyMessage="No distributor-owned inventory received yet."
                  columns={[
                    { key: 'sku', header: 'SKU', render: (r: any) => <span className="font-mono-num">{r.sku}</span> },
                    { key: 'prod', header: 'Product', render: (r: any) => r.productName },
                    { key: 'batch', header: 'Batch', render: (r: any) => <span className="font-mono-num">{r.batchNumber}</span> },
                    { key: 'avail', header: 'Available', align: 'right', render: (r: any) => r.availableQty },
                    { key: 'dmg', header: 'Damaged', align: 'right', render: (r: any) => r.damagedQty },
                    { key: 'val', header: 'Stock Value', align: 'right', render: (r: any) => formatPKR(r.stockValue) },
                  ]}
                />
              </div>
            </div>
          )}

          {section === 'tracking' && (
            <div className="space-y-4">
              <div>
                <h3 className="text-xs font-semibold text-slate-800 mb-2">Order & Delivery Tracking</h3>
                <DataTable
                  rows={portalData.orderTracking || []}
                  emptyMessage="No orders placed yet."
                  columns={[
                    { key: 'ord', header: 'Order #', render: (r: any) => <span className="font-mono-num">{r.orderNumber}</span> },
                    { key: 'dt', header: 'Date', render: (r: any) => formatPKTDate(r.orderDate) },
                    { key: 'tot', header: 'Net Total', align: 'right', render: (r: any) => formatPKR(r.netTotal) },
                    { key: 'stg', header: 'Tracking Stage', render: (r: any) => <StatusText status={r.trackingStage} /> },
                    { key: 'ch', header: 'Challan / Vehicle', render: (r: any) => r.challanNumber ? <span className="font-mono-num">{r.challanNumber} · {r.vehicleNo || 'Fleet'}</span> : 'Pending Dispatch' },
                    { key: 'pod', header: 'POD / Receiver', render: (r: any) => r.podReceiverName || (r.deliveredAt ? formatPKTDate(r.deliveredAt) : '—') },
                  ]}
                />
              </div>

              <div>
                <h3 className="text-xs font-semibold text-slate-800 mb-2">Sales Invoices (Download & Print)</h3>
                <DataTable
                  rows={portalData.invoices || []}
                  emptyMessage="No posted invoices found."
                  columns={[
                    { key: 'num', header: 'Invoice #', render: (r: any) => <span className="font-mono-num">{r.invoiceNumber}</span> },
                    { key: 'fbr', header: 'FBR #', render: (r: any) => <span className="font-mono-num">{r.fbrInvoiceNumber || '—'}</span> },
                    { key: 'dt', header: 'Date', render: (r: any) => formatPKTDate(r.invoiceDate) },
                    { key: 'tot', header: 'Net Total', align: 'right', render: (r: any) => formatPKR(r.netTotal) },
                    { key: 'paid', header: 'Paid', align: 'right', render: (r: any) => formatPKR(r.paidAmount) },
                    { key: 'pay', header: 'Status', render: (r: any) => <StatusText status={r.paymentStatus} /> },
                    {
                      key: 'dl',
                      header: 'Invoice',
                      render: (r: any) => (
                        <button type="button" onClick={() => handleOpenInvoice(r.id)} className="text-[#14532D] font-semibold hover:underline">
                          View / Print
                        </button>
                      ),
                    },
                  ]}
                />
              </div>
            </div>
          )}

          {section === 'payments' && (
            <div className="space-y-4">
              {can('sales', 'create') && (
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <div className="bg-white border border-slate-200 rounded-lg p-4">
                  <h3 className="text-xs font-semibold text-slate-900 mb-3">Online Payment Gateway Checkout</h3>
                  <form onSubmit={handleInitiateGateway} className="space-y-2.5 text-xs">
                    <div className="grid grid-cols-2 gap-2">
                      <select
                        value={gwForm.gatewayProvider}
                        onChange={(e) => setGwForm({ ...gwForm, gatewayProvider: e.target.value })}
                        className="px-3 py-2 border border-slate-300 rounded-md"
                      >
                        <option value="JAZZCASH">JazzCash Business</option>
                        <option value="EASYPAISA">Easypaisa Merchant</option>
                        <option value="PAYFAST">PayFast PK</option>
                        <option value="1LINK_CARD">1LINK / Card</option>
                      </select>
                      <input
                        required
                        type="number"
                        min="1"
                        step="0.01"
                        placeholder="Amount (Rs.)"
                        value={gwForm.amount}
                        onChange={(e) => setGwForm({ ...gwForm, amount: e.target.value })}
                        className="px-3 py-2 border border-slate-300 rounded-md font-mono-num"
                      />
                    </div>
                    <select
                      value={gwForm.depositAccountId}
                      onChange={(e) => setGwForm({ ...gwForm, depositAccountId: e.target.value })}
                      className="w-full px-3 py-2 border border-slate-300 rounded-md"
                    >
                      {(portalData.depositAccounts || []).map((a: any) => (
                        <option key={a.id} value={a.id}>
                          {a.accountCode} — {a.accountName}
                        </option>
                      ))}
                    </select>
                    <input
                      placeholder="Payment note (optional)"
                      value={gwForm.notes}
                      onChange={(e) => setGwForm({ ...gwForm, notes: e.target.value })}
                      className="w-full px-3 py-2 border border-slate-300 rounded-md"
                    />
                    <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">
                      Initiate Gateway Payment
                    </button>
                  </form>

                  {activeCheckout && (
                    <div className="mt-4 pt-3 border-t border-slate-200 text-xs space-y-2">
                      <div className="font-semibold text-slate-900">
                        Signed Checkout Ready: <span className="font-mono-num">{activeCheckout.merchantRef}</span>
                      </div>
                      <div className="text-slate-600 font-mono-num">
                        {activeCheckout.provider} · {formatPKR(activeCheckout.amount)} · HMAC verified session
                      </div>
                      <div className="flex gap-2">
                        <button
                          type="button"
                          onClick={() => handleConfirmGateway('SUCCESS')}
                          className="px-3 py-1.5 bg-[#059669] text-white font-semibold rounded-md"
                        >
                          Confirm & Capture Payment
                        </button>
                        <button
                          type="button"
                          onClick={() => handleConfirmGateway('FAILED')}
                          className="px-3 py-1.5 border border-slate-300 text-slate-700 rounded-md"
                        >
                          Cancel / Fail
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                <div className="bg-white border border-slate-200 rounded-lg p-4">
                  <h3 className="text-xs font-semibold text-slate-900 mb-3">IBFT Bank Transfer Proof Upload</h3>
                  <form onSubmit={handleSubmitIbft} className="space-y-2.5 text-xs">
                    <div className="grid grid-cols-2 gap-2">
                      <input
                        required
                        placeholder="Sender Bank Name"
                        value={ibftForm.bankName}
                        onChange={(e) => setIbftForm({ ...ibftForm, bankName: e.target.value })}
                        className="px-3 py-2 border border-slate-300 rounded-md"
                      />
                      <input
                        required
                        placeholder="Sender Account Title"
                        value={ibftForm.senderAccountTitle}
                        onChange={(e) => setIbftForm({ ...ibftForm, senderAccountTitle: e.target.value })}
                        className="px-3 py-2 border border-slate-300 rounded-md"
                      />
                      <input
                        required
                        placeholder="Sender Account No."
                        value={ibftForm.senderAccountNo}
                        onChange={(e) => setIbftForm({ ...ibftForm, senderAccountNo: e.target.value })}
                        className="px-3 py-2 border border-slate-300 rounded-md font-mono-num"
                      />
                      <input
                        required
                        placeholder="IBFT TID / Reference #"
                        value={ibftForm.ibftTransactionId}
                        onChange={(e) => setIbftForm({ ...ibftForm, ibftTransactionId: e.target.value })}
                        className="px-3 py-2 border border-slate-300 rounded-md font-mono-num"
                      />
                      <input
                        required
                        type="date"
                        value={ibftForm.transferDate}
                        onChange={(e) => setIbftForm({ ...ibftForm, transferDate: e.target.value })}
                        className="px-3 py-2 border border-slate-300 rounded-md"
                      />
                      <input
                        required
                        type="number"
                        min="1"
                        step="0.01"
                        placeholder="Transfer Amount (Rs.)"
                        value={ibftForm.amount}
                        onChange={(e) => setIbftForm({ ...ibftForm, amount: e.target.value })}
                        className="px-3 py-2 border border-slate-300 rounded-md font-mono-num"
                      />
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <input
                        type="file"
                        accept="image/png,image/jpeg,image/webp,application/pdf"
                        onChange={(e) => handleFileUpload(e.target.files?.[0] || null)}
                        className="px-2 py-1.5 border border-slate-300 rounded-md text-[11px]"
                      />
                      <input
                        placeholder="Or https:// receipt proof URL"
                        value={ibftForm.proofUrl}
                        onChange={(e) => setIbftForm({ ...ibftForm, proofUrl: e.target.value })}
                        className="px-3 py-2 border border-slate-300 rounded-md"
                      />
                    </div>
                    <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">
                      Upload IBFT Proof
                    </button>
                  </form>
                </div>
              </div>
              )}

              <div>
                <h3 className="text-xs font-semibold text-slate-800 mb-2">Portal Payment & Settlement History</h3>
                <DataTable
                  rows={portalData.payments || []}
                  emptyMessage="No online or IBFT portal payments submitted yet."
                  columns={[
                    { key: 'num', header: 'Payment #', render: (r: any) => <span className="font-mono-num">{r.paymentNumber}</span> },
                    { key: 'ch', header: 'Channel', render: (r: any) => `${r.paymentChannel}${r.gatewayProvider ? ` (${r.gatewayProvider})` : ''}` },
                    { key: 'ref', header: 'TID / Ref', render: (r: any) => <span className="font-mono-num">{r.ibftTransactionId || r.gatewayTransactionRef || r.gatewayMerchantRef || '—'}</span> },
                    { key: 'dt', header: 'Date', render: (r: any) => formatPKTDate(r.transferDate) },
                    { key: 'amt', header: 'Amount', align: 'right', render: (r: any) => formatPKR(r.amount) },
                    { key: 'st', header: 'Status', render: (r: any) => <StatusText status={r.status} /> },
                  ]}
                />
              </div>

              {canVerifyPayments && (
                <div>
                  <h3 className="text-xs font-semibold text-slate-800 mb-2">Finance IBFT Verification Queue</h3>
                  <DataTable
                    rows={pendingQueue}
                    emptyMessage="No IBFT proofs pending finance verification."
                    columns={[
                      { key: 'num', header: 'Payment #', render: (r: any) => <span className="font-mono-num">{r.paymentNumber}</span> },
                      { key: 'dist', header: 'Distributor', render: (r: any) => r.distributorName },
                      { key: 'tid', header: 'Bank & TID', render: (r: any) => <span className="font-mono-num">{r.bankName} · {r.ibftTransactionId || '—'}</span> },
                      { key: 'amt', header: 'Amount', align: 'right', render: (r: any) => formatPKR(r.amount) },
                      { key: 'st', header: 'Status', render: (r: any) => <StatusText status={r.status} /> },
                      {
                        key: 'act',
                        header: 'Verify',
                        render: (r: any) =>
                          r.status === 'PENDING_VERIFICATION' ? (
                            <div className="flex gap-2">
                              <button type="button" onClick={() => handleVerifyIbft(r.id, 'APPROVE')} className="text-[#059669] font-semibold hover:underline">
                                Approve & Post RV
                              </button>
                              <button type="button" onClick={() => handleVerifyIbft(r.id, 'REJECT')} className="text-red-700 font-semibold hover:underline">
                                Reject
                              </button>
                            </div>
                          ) : (
                            <span className="text-slate-400">Processed</span>
                          ),
                      },
                    ]}
                  />
                </div>
              )}
            </div>
          )}

          {section === 'schemes' && (
            <div className="space-y-4">
              <div>
                <h3 className="text-xs font-semibold text-slate-800 mb-2">Eligible Active Trade Schemes</h3>
                <DataTable
                  rows={portalData.eligibleSchemes || []}
                  emptyMessage="No active trade schemes currently eligible."
                  columns={[
                    { key: 'code', header: 'Code', render: (r: any) => <span className="font-mono-num">{r.schemeCode}</span> },
                    { key: 'name', header: 'Scheme Name', render: (r: any) => r.name || r.schemeName },
                    { key: 'type', header: 'Rule', render: (r: any) => r.schemeType },
                    { key: 'dates', header: 'Validity', render: (r: any) => `${formatPKTDate(r.startDate)} – ${formatPKTDate(r.endDate)}` },
                    { key: 'bud', header: 'Remaining Budget', align: 'right', render: (r: any) => (r.remainingBudget !== null ? formatPKR(r.remainingBudget) : 'Unlimited') },
                  ]}
                />
              </div>

              {can('claims', 'create') && (
                <div className="bg-white border border-slate-200 rounded-lg p-4">
                  <h3 className="text-xs font-semibold text-slate-900 mb-3">Submit Promotional Scheme Claim</h3>
                  <form onSubmit={handleSubmitSchemeClaim} className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-xs">
                    <select
                      required
                      value={claimForm.tradeSchemeId}
                      onChange={(e) => setClaimForm({ ...claimForm, tradeSchemeId: e.target.value })}
                      className="px-3 py-2 border border-slate-300 rounded-md"
                    >
                      <option value="">Select Eligible Scheme</option>
                      {(portalData.eligibleSchemes || []).map((s: any) => (
                        <option key={s.id} value={s.id}>
                          {s.schemeCode} — {s.name || s.schemeName}
                        </option>
                      ))}
                    </select>
                    <select
                      required
                      value={claimForm.productId}
                      onChange={(e) => setClaimForm({ ...claimForm, productId: e.target.value })}
                      className="px-3 py-2 border border-slate-300 rounded-md"
                    >
                      <option value="">Select Product</option>
                      {(portalData.catalogue || []).map((p: any) => (
                        <option key={p.id} value={p.id}>
                          {p.sku} — {p.name}
                        </option>
                      ))}
                    </select>
                    <input
                      required
                      type="number"
                      min="1"
                      placeholder="Claimed Qty"
                      value={claimForm.claimedQty}
                      onChange={(e) => setClaimForm({ ...claimForm, claimedQty: e.target.value })}
                      className="px-3 py-2 border border-slate-300 rounded-md font-mono-num"
                    />
                    <select
                      value={claimForm.preferredSettlementMode}
                      onChange={(e) => setClaimForm({ ...claimForm, preferredSettlementMode: e.target.value })}
                      className="px-3 py-2 border border-slate-300 rounded-md"
                    >
                      <option value="CREDIT_NOTE">Credit Note</option>
                      <option value="REPLACEMENT_GOODS">Replacement Goods</option>
                      <option value="BANK_CASH_REFUND">Bank / Cash Refund</option>
                    </select>
                    <input
                      required
                      placeholder="Claim Justification / Period"
                      value={claimForm.reason}
                      onChange={(e) => setClaimForm({ ...claimForm, reason: e.target.value })}
                      className="px-3 py-2 border border-slate-300 rounded-md sm:col-span-2"
                    />
                    <div>
                      <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">
                        Submit Scheme Claim
                      </button>
                    </div>
                  </form>
                </div>
              )}

              <div>
                <h3 className="text-xs font-semibold text-slate-800 mb-2">Submitted Claims</h3>
                <DataTable
                  rows={portalData.schemeClaims || []}
                  emptyMessage="No claims submitted yet."
                  columns={[
                    { key: 'num', header: 'Claim #', render: (r: any) => <span className="font-mono-num">{r.claimNumber}</span> },
                    { key: 'type', header: 'Type', render: (r: any) => r.claimType },
                    { key: 'dt', header: 'Date', render: (r: any) => formatPKTDate(r.claimDate) },
                    { key: 'amt', header: 'Claimed', align: 'right', render: (r: any) => formatPKR(r.claimedAmount) },
                    { key: 'set', header: 'Settled', align: 'right', render: (r: any) => formatPKR(r.settledAmount) },
                    { key: 'st', header: 'Status', render: (r: any) => <StatusText status={r.status} /> },
                  ]}
                />
              </div>
            </div>
          )}

          {section === 'statement' && (
            <div className="space-y-4">
              <div className="bg-white border border-slate-200 rounded-lg p-4 flex flex-wrap items-center justify-between gap-3 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="date"
                    value={stmtRange.fromDate}
                    onChange={(e) => setStmtRange({ ...stmtRange, fromDate: e.target.value })}
                    className="px-3 py-1.5 border border-slate-300 rounded-md"
                  />
                  <span className="text-slate-400">to</span>
                  <input
                    type="date"
                    value={stmtRange.toDate}
                    onChange={(e) => setStmtRange({ ...stmtRange, toDate: e.target.value })}
                    className="px-3 py-1.5 border border-slate-300 rounded-md"
                  />
                  <button
                    type="button"
                    onClick={() => loadStatement()}
                    className="px-3 py-1.5 bg-[#14532D] text-white font-semibold rounded-md"
                  >
                    Refresh Statement
                  </button>
                </div>
                {statementData?.entries && (
                  <button
                    type="button"
                    onClick={() => exportToCsv(`statement_${dist.code}`, statementData.entries)}
                    className="px-3 py-1.5 border border-slate-300 rounded-md font-medium text-slate-700 hover:bg-slate-50"
                  >
                    Export Statement CSV
                  </button>
                )}
              </div>

              {statementData && (
                <>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                    <StatTile label="Period Opening" value={formatPKR(statementData.periodOpeningBalance)} />
                    <StatTile label="Period Debits" value={formatPKR(statementData.periodDebits)} />
                    <StatTile label="Period Credits" value={formatPKR(statementData.periodCredits)} tone="emerald" />
                    <StatTile label="Closing Balance" value={formatPKR(statementData.periodClosingBalance)} tone="amber" />
                  </div>
                  <DataTable
                    rows={statementData.entries || []}
                    emptyMessage="No ledger entries in selected date range."
                    columns={[
                      { key: 'dt', header: 'Date', render: (r: any) => formatPKTDate(r.entryDate) },
                      { key: 'doc', header: 'Doc #', render: (r: any) => <span className="font-mono-num">{r.docNumber}</span> },
                      { key: 'typ', header: 'Type', render: (r: any) => r.docType },
                      { key: 'nar', header: 'Narration', render: (r: any) => r.narration },
                      { key: 'dr', header: 'Debit', align: 'right', render: (r: any) => (r.debit > 0 ? formatPKR(r.debit) : '—') },
                      { key: 'cr', header: 'Credit', align: 'right', render: (r: any) => (r.credit > 0 ? formatPKR(r.credit) : '—') },
                      { key: 'bal', header: 'Running Balance', align: 'right', render: (r: any) => formatPKR(r.runningBalance) },
                    ]}
                  />
                </>
              )}
            </div>
          )}

          {section === 'returns' && (
            <div className="space-y-4">
              {can('returns', 'create') && (
                <div className="bg-white border border-slate-200 rounded-lg p-4">
                  <h3 className="text-xs font-semibold text-slate-900 mb-3">Submit Distributor Return Request</h3>
                  <form onSubmit={handleSubmitReturn} className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-xs">
                    <select
                      value={returnForm.returnType}
                      onChange={(e) => setReturnForm({ ...returnForm, returnType: e.target.value })}
                      className="px-3 py-2 border border-slate-300 rounded-md"
                    >
                      <option value="DISTRIBUTOR_RETURN">Distributor Return</option>
                      <option value="DAMAGED_CLAIM">Damaged Stock Return</option>
                      <option value="EXPIRED_CLAIM">Expired Stock Return</option>
                    </select>
                    <select
                      required
                      value={returnForm.batchKey}
                      onChange={(e) => setReturnForm({ ...returnForm, batchKey: e.target.value })}
                      className="px-3 py-2 border border-slate-300 rounded-md sm:col-span-2"
                    >
                      <option value="">Select Invoiced Product & Batch</option>
                      {returnBatches.map((b: any) => {
                        const k = `${b.salesInvoiceId}:${b.productId}:${b.batchId}`;
                        return (
                          <option key={k} value={k}>
                            {b.invoiceNumber} · {b.sku} {b.productName} · Batch {b.batchNumber} (Billed: {b.baseQty})
                          </option>
                        );
                      })}
                    </select>
                    <input
                      required
                      type="number"
                      min="0.001"
                      step="0.001"
                      placeholder="Return Qty"
                      value={returnForm.qty}
                      onChange={(e) => setReturnForm({ ...returnForm, qty: e.target.value })}
                      className="px-3 py-2 border border-slate-300 rounded-md font-mono-num"
                    />
                    <select
                      value={returnForm.disposition}
                      onChange={(e) => setReturnForm({ ...returnForm, disposition: e.target.value })}
                      className="px-3 py-2 border border-slate-300 rounded-md"
                    >
                      <option value="QUARANTINE_DAMAGED">Quarantine Damaged</option>
                      <option value="RESTOCK_AVAILABLE">Restock Available</option>
                      <option value="EXPIRED_SCRAP">Expired Scrap</option>
                    </select>
                    <input
                      required
                      placeholder="Return Reason (e.g. transit damage)"
                      value={returnForm.reason}
                      onChange={(e) => setReturnForm({ ...returnForm, reason: e.target.value })}
                      className="px-3 py-2 border border-slate-300 rounded-md"
                    />
                    <div>
                      <button type="submit" className="px-4 py-2 bg-[#14532D] text-white font-semibold rounded-md">
                        Submit Return Request
                      </button>
                    </div>
                  </form>
                </div>
              )}

              <div>
                <h3 className="text-xs font-semibold text-slate-800 mb-2">Return Requests History</h3>
                <DataTable
                  rows={portalData.returnRequests || []}
                  emptyMessage="No return requests submitted yet."
                  columns={[
                    { key: 'num', header: 'Return #', render: (r: any) => <span className="font-mono-num">{r.returnNumber}</span> },
                    { key: 'type', header: 'Type', render: (r: any) => r.returnType },
                    { key: 'disp', header: 'Disposition', render: (r: any) => r.disposition },
                    { key: 'amt', header: 'Amount', align: 'right', render: (r: any) => formatPKR(r.totalAmount) },
                    { key: 'st', header: 'Status', render: (r: any) => <StatusText status={r.status} /> },
                  ]}
                />
              </div>
            </div>
          )}

          {section === 'performance' && perf && (
            <div className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                <StatTile label="Net Primary Intake" value={formatPKR(perf.summary.netPrimaryIntake)} meta={`${perf.summary.invoiceCount} posted invoices`} />
                <StatTile label="Secondary Sell-Through" value={`${perf.summary.sellThroughPct}%`} tone="emerald" meta={`Secondary: ${formatPKR(perf.summary.secondarySales)}`} />
                <StatTile label="Collection Rate" value={`${perf.summary.collectionRatePct}%`} meta={`Collected: ${formatPKR(perf.summary.totalCollected)}`} />
                <StatTile
                  label="Month Primary Achievement"
                  value={perf.summary.targetAchievementPct !== null ? `${perf.summary.targetAchievementPct}%` : formatPKR(perf.summary.currentMonthPrimary)}
                  meta={perf.summary.currentMonthTarget > 0 ? `Target: ${formatPKR(perf.summary.currentMonthTarget)}` : 'No target configured'}
                />
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <div>
                  <h3 className="text-xs font-semibold text-slate-800 mb-2">Monthly Primary vs Secondary & Collections</h3>
                  <DataTable
                    rows={perf.monthlyTrend || []}
                    columns={[
                      { key: 'm', header: 'Month', render: (r: any) => <span className="font-mono-num">{r.month}</span> },
                      { key: 'p', header: 'Primary Intake', align: 'right', render: (r: any) => formatPKR(r.primaryIntake) },
                      { key: 's', header: 'Secondary Sales', align: 'right', render: (r: any) => formatPKR(r.secondarySales) },
                      { key: 'c', header: 'Collections', align: 'right', render: (r: any) => formatPKR(r.collections) },
                    ]}
                  />
                </div>
                <div>
                  <h3 className="text-xs font-semibold text-slate-800 mb-2">Top Purchased SKUs</h3>
                  <DataTable
                    rows={perf.topSkus || []}
                    emptyMessage="No SKU purchase history yet."
                    columns={[
                      { key: 'sku', header: 'SKU', render: (r: any) => <span className="font-mono-num">{r.sku}</span> },
                      { key: 'name', header: 'Product', render: (r: any) => r.name },
                      { key: 'qty', header: 'Base Qty', align: 'right', render: (r: any) => r.totalQtyBase },
                      { key: 'val', header: 'Value', align: 'right', render: (r: any) => formatPKR(r.totalValue) },
                    ]}
                  />
                </div>
              </div>
            </div>
          )}
        </>
      )}

      <Modal
        open={Boolean(invoiceModal)}
        title={`Tax Invoice ${invoiceModal?.invoice?.invoiceNumber || ''}`}
        onClose={() => setInvoiceModal(null)}
      >
        {invoiceModal && (
          <div className="space-y-3 text-xs">
            <div className="flex justify-between border-b border-slate-200 pb-2">
              <div>
                <div className="font-bold text-slate-900">{invoiceModal.company?.name}</div>
                <div className="text-slate-500">NTN: {invoiceModal.company?.ntn || '—'} · STRN: {invoiceModal.company?.strn || '—'}</div>
              </div>
              <div className="text-right font-mono-num">
                <div>Inv: {invoiceModal.invoice.invoiceNumber}</div>
                <div>Date: {formatPKTDate(invoiceModal.invoice.invoiceDate)}</div>
                <div>FBR #: {invoiceModal.invoice.fbrInvoiceNumber || 'N/A'}</div>
              </div>
            </div>

            <div className="border-b border-slate-200 pb-2">
              <div className="font-semibold text-slate-800">Bill To: {invoiceModal.distributor?.businessName}</div>
              <div className="text-slate-500">
                CNIC: {invoiceModal.distributor?.cnic} · NTN: {invoiceModal.distributor?.ntn || '—'} · {invoiceModal.distributor?.city}
              </div>
            </div>

            <DataTable
              rows={invoiceModal.items || []}
              columns={[
                { key: 'sku', header: 'SKU', render: (r: any) => <span className="font-mono-num">{r.sku}</span> },
                { key: 'name', header: 'Product', render: (r: any) => r.productName },
                { key: 'b', header: 'Batch', render: (r: any) => <span className="font-mono-num">{r.batchNumber}</span> },
                { key: 'q', header: 'Qty', align: 'right', render: (r: any) => r.baseQty },
                { key: 'tot', header: 'Total', align: 'right', render: (r: any) => formatPKR(r.lineTotal) },
              ]}
            />

            <div className="flex flex-wrap justify-between gap-2 pt-2 border-t border-slate-200 text-xs">
              <div className="text-slate-600">
                Subtotal: {formatPKR(invoiceModal.invoice.subtotal)} · Discount: {formatPKR(invoiceModal.invoice.discountTotal)} · GST: {formatPKR(invoiceModal.invoice.taxTotal)}
              </div>
              <div className="font-semibold flex gap-4">
                <span>Paid: {formatPKR(invoiceModal.invoice.paidAmount)} ({invoiceModal.invoice.paymentStatus})</span>
                <span className="font-mono-num">Net Total: {formatPKR(invoiceModal.invoice.netTotal)}</span>
              </div>
            </div>

            <div className="flex justify-end gap-2 no-print pt-2">
              <button
                type="button"
                onClick={() => exportToCsv(`invoice_${invoiceModal.invoice.invoiceNumber}`, invoiceModal.items || [])}
                className="px-3 py-1.5 border border-slate-300 rounded-md font-medium"
              >
                Download CSV
              </button>
              <button
                type="button"
                onClick={() => window.print()}
                className="px-4 py-1.5 bg-[#14532D] text-white font-semibold rounded-md"
              >
                Print Invoice
              </button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
