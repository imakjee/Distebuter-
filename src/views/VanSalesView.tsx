import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardCheck,
  DollarSign,
  Fuel,
  Package,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShoppingCart,
  TrendingUp,
  Truck,
  X,
} from 'lucide-react';
import { apiFetch } from '../lib/api.ts';
import { useAuth } from '../context/AuthContext.tsx';
import { formatNumber, formatPKR, formatPKTDate } from '../lib/pk-validators.ts';

type TabKey = 'fleet' | 'loading' | 'pos' | 'cash_fuel' | 'reconcile_reports';

function StatusLabel({ status }: { status: string }) {
  const s = (status || '').toUpperCase();
  let cls = 'text-slate-600';
  if (['ACTIVE', 'RECONCILED', 'APPROVED', 'POSTED', 'PAID', 'DELIVERED', 'DISPATCHED'].includes(s)) {
    cls = 'text-[#16A34A] font-semibold';
  } else if (['LOADED', 'RETURN_PENDING', 'PENDING_APPROVAL', 'PARTIAL', 'MAINTENANCE'].includes(s)) {
    cls = 'text-[#D97706] font-semibold';
  } else if (['INACTIVE', 'REJECTED', 'UNPAID', 'EXPIRED'].includes(s)) {
    cls = 'text-[#DC2626] font-semibold';
  }
  return <span className={`text-xs uppercase tracking-wide ${cls}`}>{s.replace(/_/g, ' ')}</span>;
}

export function VanSalesView() {
  const { erpUser, companyBranches, can } = useAuth();

  const [activeTab, setActiveTab] = useState<TabKey>('fleet');
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [msg, setMsg] = useState<{ text: string; type: 'success' | 'error' } | null>(null);

  // Overview state
  const [overview, setOverview] = useState<any>({
    vehicles: [],
    runs: [],
    branches: [],
    sourceWarehouses: [],
    vanWarehouses: [],
    employees: [],
    salesmen: [],
    routes: [],
    products: [],
    units: [],
    conversions: [],
    customers: [],
    accounts: [],
  });

  // Filters
  const [vehicleSearch, setVehicleSearch] = useState('');
  const [runStatusFilter, setRunStatusFilter] = useState('');

  // Selected Run & Detail
  const [selectedRunId, setSelectedRunId] = useState<string>('');
  const [runDetail, setRunDetail] = useState<any>(null);
  const [loadingRunDetail, setLoadingRunDetail] = useState(false);

  // Vehicle Registration / Edit Modal
  const [openVehModal, setOpenVehModal] = useState(false);
  const [editingVehId, setEditingVehId] = useState<string | null>(null);
  const [vehForm, setVehForm] = useState({
    branchId: '',
    vehicleCode: '',
    registrationNo: '',
    makeModel: '',
    vehicleType: 'DELIVERY_VAN',
    capacityKg: '1500',
    assignedDriverId: '',
    assignedSalesmanId: '',
    defaultSourceWarehouseId: '',
    fuelType: 'DIESEL',
    currentOdometerKm: '0',
    insuranceExpiry: '',
    fitnessExpiry: '',
    status: 'ACTIVE',
    notes: '',
  });

  // Vehicle Stock & Opening Stock Modal
  const [stockModalVeh, setStockModalVeh] = useState<any>(null);
  const [vehStockData, setVehStockData] = useState<any>(null);
  const [openingForm, setOpeningForm] = useState({
    productId: '',
    qty: '',
    batchNumber: '',
    expiryDate: '',
    unitCostBase: '',
    notes: 'Opening van stock',
  });

  // Loading Sheet / New Run Modal
  const [openRunModal, setOpenRunModal] = useState(false);
  const [runForm, setRunForm] = useState({
    vehicleId: '',
    sourceWarehouseId: '',
    driverId: '',
    salesmanId: '',
    routeId: '',
    runDate: new Date().toISOString().slice(0, 10),
    openingOdometer: '',
    autoDispatch: true,
    notes: '',
  });
  const [runLoadItems, setRunLoadItems] = useState<{ productId: string; unitId: string; qty: string }[]>([
    { productId: '', unitId: '', qty: '' },
  ]);

  // Additional Load Modal
  const [openAddLoadModal, setOpenAddLoadModal] = useState(false);
  const [addLoadItems, setAddLoadItems] = useState<{ productId: string; unitId: string; qty: string }[]>([
    { productId: '', unitId: '', qty: '' },
  ]);

  // Van POS / Direct Sale Form
  const [saleForm, setSaleForm] = useState({
    mode: 'DIRECT_INVOICE' as 'DIRECT_INVOICE' | 'BOOK_ORDER',
    saleType: 'CASH' as 'CASH' | 'CREDIT',
    customerId: '',
    saleDate: new Date().toISOString().slice(0, 10),
    applyAutoSchemes: true,
    notes: '',
  });
  const [saleItems, setSaleItems] = useState<
    { productId: string; unitId: string; qty: string; unitPrice: string; discountAmount: string; gstRate: string }[]
  >([{ productId: '', unitId: '', qty: '1', unitPrice: '', discountAmount: '0', gstRate: '18' }]);

  // Van Returns / Damage Form
  const [retForm, setRetForm] = useState({
    actionType: 'CUSTOMER_RETURN' as 'CUSTOMER_RETURN' | 'MARK_DAMAGED',
    customerId: '',
    salesInvoiceId: '',
    productId: '',
    qtyBaseUnits: '',
    unitAmount: '',
    disposition: 'RESTOCK_AVAILABLE' as 'RESTOCK_AVAILABLE' | 'QUARANTINE_DAMAGED' | 'EXPIRED_SCRAP',
    reason: '',
  });

  // Van Collection Form
  const [collForm, setCollForm] = useState({
    customerId: '',
    paymentMethod: 'CASH' as 'CASH' | 'BANK_TRANSFER' | 'CHEQUE' | 'ONLINE',
    accountId: '',
    amount: '',
    receiptDate: new Date().toISOString().slice(0, 10),
    referenceNo: '',
  });

  // Van Fuel / Expense Form
  const [expForm, setExpForm] = useState({
    expenseCategory: 'FUEL' as 'FUEL' | 'TOLL' | 'MAINTENANCE' | 'DRIVER_ALLOWANCE' | 'CHALLAN_FINE' | 'OTHER',
    paidFromType: 'VAN_CASH' as 'VAN_CASH' | 'COMPANY_CASH' | 'BANK',
    amount: '',
    fuelLiters: '0',
    odometerKm: '',
    expenseDate: new Date().toISOString().slice(0, 10),
    vendorName: '',
    receiptRef: '',
    description: '',
  });

  // Reconciliation state
  const [reconcileCashSubmitted, setReconcileCashSubmitted] = useState('');
  const [reconcileClosingOdometer, setReconcileClosingOdometer] = useState('');
  const [reconcileNotes, setReconcileNotes] = useState('');
  const [unsoldReturnQtys, setUnsoldReturnQtys] = useState<Record<string, string>>({});
  const [physicalCounts, setPhysicalCounts] = useState<Record<string, string>>({});

  // Profitability Report state
  const [reportFilter, setReportFilter] = useState({
    dateFrom: new Date(new Date().getFullYear(), new Date().getMonth(), 1).toISOString().slice(0, 10),
    dateTo: new Date().toISOString().slice(0, 10),
    vehicleId: '',
  });
  const [profitReport, setProfitReport] = useState<any>({ totals: {}, vehicles: [] });

  const loadOverview = async () => {
    setLoading(true);
    try {
      const data = await apiFetch<any>('/api/v1/van-sales/overview');
      setOverview(data);
      if (!selectedRunId && data.runs?.length > 0) {
        const active = data.runs.find((r: any) => r.status !== 'RECONCILED') || data.runs[0];
        setSelectedRunId(active.id);
      }
    } catch (err: any) {
      setMsg({ text: err.message || 'Failed to load Van Sales workspace.', type: 'error' });
    } finally {
      setLoading(false);
    }
  };

  const loadRunDetail = async (runId: string) => {
    if (!runId) {
      setRunDetail(null);
      return;
    }
    setLoadingRunDetail(true);
    try {
      const detail = await apiFetch<any>(`/api/v1/van-sales/runs/${runId}`);
      setRunDetail(detail);
      setReconcileCashSubmitted(String(detail.cashSummary?.expectedNetCash ?? 0));
      setReconcileClosingOdometer(String(detail.vehicle?.currentOdometerKm ?? 0));
      const retMap: Record<string, string> = {};
      const physMap: Record<string, string> = {};
      for (const item of detail.items || []) {
        retMap[item.productId] = String(item.liveSellableQty ?? item.liveAvailableQty ?? 0);
        physMap[item.productId] = String(item.liveAvailableQty ?? 0);
      }
      setUnsoldReturnQtys(retMap);
      setPhysicalCounts(physMap);
    } catch (err: any) {
      setMsg({ text: err.message || 'Failed to load van run detail.', type: 'error' });
    } finally {
      setLoadingRunDetail(false);
    }
  };

  const loadProfitReport = async () => {
    try {
      const q = new URLSearchParams();
      if (reportFilter.dateFrom) q.set('dateFrom', reportFilter.dateFrom);
      if (reportFilter.dateTo) q.set('dateTo', reportFilter.dateTo);
      if (reportFilter.vehicleId) q.set('vehicleId', reportFilter.vehicleId);
      const data = await apiFetch<any>(`/api/v1/van-sales/reports/profitability?${q.toString()}`);
      setProfitReport(data);
    } catch (err: any) {
      setMsg({ text: err.message || 'Failed to load van profit report.', type: 'error' });
    }
  };

  useEffect(() => {
    loadOverview();
  }, [erpUser?.companyId]);

  useEffect(() => {
    if (selectedRunId) loadRunDetail(selectedRunId);
  }, [selectedRunId]);

  useEffect(() => {
    if (activeTab === 'reconcile_reports') {
      loadProfitReport();
    }
  }, [activeTab, erpUser?.companyId]);

  const prodMap = useMemo(() => new Map<string, any>(overview.products.map((p: any) => [p.id, p])), [overview.products]);
  const unitMap = useMemo(() => new Map<string, any>(overview.units.map((u: any) => [u.id, u])), [overview.units]);

  const unitsForProduct = (productId: string) => {
    const p = prodMap.get(productId);
    if (!p) return overview.units;
    const validIds = new Set<string>([p.baseUnitId]);
    for (const c of overview.conversions || []) {
      if (c.productId === productId) validIds.add(c.fromUnitId);
    }
    return overview.units.filter((u: any) => validIds.has(u.id));
  };

  const unitFactorForProduct = (productId: string, unitId: string): number => {
    const p = prodMap.get(productId);
    if (!p || !unitId || unitId === p.baseUnitId) return 1;
    const conv = (overview.conversions || []).find((c: any) => c.productId === productId && c.fromUnitId === unitId);
    return conv ? Number(conv.conversionFactor || 1) : 1;
  };

  const filteredVehicles = useMemo(() => {
    const q = vehicleSearch.trim().toLowerCase();
    return overview.vehicles.filter((v: any) => {
      if (!q) return true;
      return (
        v.vehicleCode?.toLowerCase().includes(q) ||
        v.registrationNo?.toLowerCase().includes(q) ||
        v.makeModel?.toLowerCase().includes(q) ||
        (v.driverName || '').toLowerCase().includes(q) ||
        (v.salesmanName || '').toLowerCase().includes(q)
      );
    });
  }, [overview.vehicles, vehicleSearch]);

  const filteredRuns = useMemo(() => {
    return overview.runs.filter((r: any) => !runStatusFilter || r.status === runStatusFilter);
  }, [overview.runs, runStatusFilter]);

  const activeRunsForOps = useMemo(() => {
    return overview.runs.filter((r: any) => r.status !== 'RECONCILED');
  }, [overview.runs]);

  const totalFleetStockVal = useMemo(
    () => overview.vehicles.reduce((s: number, v: any) => s + Number(v.stockValue || 0), 0),
    [overview.vehicles]
  );

  const totalOpenRunCash = useMemo(
    () => activeRunsForOps.reduce((s: number, r: any) => s + Number(r.expectedNetCash || 0), 0),
    [activeRunsForOps]
  );

  // Handlers
  const openCreateVehicle = () => {
    setEditingVehId(null);
    setVehForm({
      branchId: companyBranches[0]?.id || overview.branches[0]?.id || '',
      vehicleCode: '',
      registrationNo: '',
      makeModel: '',
      vehicleType: 'DELIVERY_VAN',
      capacityKg: '1500',
      assignedDriverId: '',
      assignedSalesmanId: '',
      defaultSourceWarehouseId: overview.sourceWarehouses[0]?.id || '',
      fuelType: 'DIESEL',
      currentOdometerKm: '0',
      insuranceExpiry: '',
      fitnessExpiry: '',
      status: 'ACTIVE',
      notes: '',
    });
    setOpenVehModal(true);
  };

  const openEditVehicle = (v: any) => {
    setEditingVehId(v.id);
    setVehForm({
      branchId: v.branchId,
      vehicleCode: v.vehicleCode,
      registrationNo: v.registrationNo,
      makeModel: v.makeModel,
      vehicleType: v.vehicleType,
      capacityKg: String(v.capacityKg || '1500'),
      assignedDriverId: v.assignedDriverId || '',
      assignedSalesmanId: v.assignedSalesmanId || '',
      defaultSourceWarehouseId: v.defaultSourceWarehouseId || '',
      fuelType: v.fuelType || 'DIESEL',
      currentOdometerKm: String(v.currentOdometerKm || '0'),
      insuranceExpiry: v.insuranceExpiry || '',
      fitnessExpiry: v.fitnessExpiry || '',
      status: v.status || 'ACTIVE',
      notes: v.notes || '',
    });
    setOpenVehModal(true);
  };

  const handleSaveVehicle = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    try {
      if (editingVehId) {
        await apiFetch(`/api/v1/van-sales/vehicles/${editingVehId}`, {
          method: 'PATCH',
          body: JSON.stringify({
            makeModel: vehForm.makeModel,
            vehicleType: vehForm.vehicleType,
            capacityKg: Number(vehForm.capacityKg),
            assignedDriverId: vehForm.assignedDriverId || null,
            assignedSalesmanId: vehForm.assignedSalesmanId || null,
            defaultSourceWarehouseId: vehForm.defaultSourceWarehouseId || null,
            fuelType: vehForm.fuelType,
            currentOdometerKm: Number(vehForm.currentOdometerKm || 0),
            insuranceExpiry: vehForm.insuranceExpiry || null,
            fitnessExpiry: vehForm.fitnessExpiry || null,
            status: vehForm.status,
            notes: vehForm.notes || null,
          }),
        });
        setMsg({ text: 'Vehicle and crew assignment updated.', type: 'success' });
      } else {
        await apiFetch('/api/v1/van-sales/vehicles', {
          method: 'POST',
          body: JSON.stringify({
            ...vehForm,
            assignedDriverId: vehForm.assignedDriverId || null,
            assignedSalesmanId: vehForm.assignedSalesmanId || null,
            defaultSourceWarehouseId: vehForm.defaultSourceWarehouseId || null,
            insuranceExpiry: vehForm.insuranceExpiry || null,
            fitnessExpiry: vehForm.fitnessExpiry || null,
          }),
        });
        setMsg({ text: 'Vehicle registered with dedicated mobile van inventory location.', type: 'success' });
      }
      setOpenVehModal(false);
      await loadOverview();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    } finally {
      setSubmitting(false);
    }
  };

  const openVehicleStockModal = async (v: any) => {
    setStockModalVeh(v);
    setVehStockData(null);
    setOpeningForm({
      productId: overview.products[0]?.id || '',
      qty: '',
      batchNumber: `VAN-OP-${Date.now().toString().slice(-4)}`,
      expiryDate: '',
      unitCostBase: overview.products[0]?.purchasePrice || '',
      notes: `Opening stock for ${v.vehicleCode}`,
    });
    try {
      const stk = await apiFetch<any>(`/api/v1/van-sales/vehicles/${v.id}/stock`);
      setVehStockData(stk);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleRecordOpeningStock = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!stockModalVeh || submitting) return;
    setSubmitting(true);
    try {
      await apiFetch(`/api/v1/van-sales/vehicles/${stockModalVeh.id}/opening-stock`, {
        method: 'POST',
        body: JSON.stringify({
          ...openingForm,
          qty: Number(openingForm.qty),
          unitCostBase: Number(openingForm.unitCostBase || 0),
          expiryDate: openingForm.expiryDate || null,
        }),
      });
      setMsg({ text: `Opening stock posted to ${stockModalVeh.vanWarehouseCode}.`, type: 'success' });
      const stk = await apiFetch<any>(`/api/v1/van-sales/vehicles/${stockModalVeh.id}/stock`);
      setVehStockData(stk);
      await loadOverview();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    } finally {
      setSubmitting(false);
    }
  };

  const openNewRunForVehicle = (veh?: any) => {
    const targetVeh = veh || overview.vehicles[0];
    setRunForm({
      vehicleId: targetVeh?.id || '',
      sourceWarehouseId: targetVeh?.defaultSourceWarehouseId || overview.sourceWarehouses[0]?.id || '',
      driverId: targetVeh?.assignedDriverId || '',
      salesmanId: targetVeh?.assignedSalesmanId || '',
      routeId: '',
      runDate: new Date().toISOString().slice(0, 10),
      openingOdometer: String(targetVeh?.currentOdometerKm || '0'),
      autoDispatch: true,
      notes: '',
    });
    const firstProd = overview.products[0];
    setRunLoadItems([
      {
        productId: firstProd?.id || '',
        unitId: firstProd?.baseUnitId || '',
        qty: '',
      },
    ]);
    setOpenRunModal(true);
  };

  const handleCreateRun = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    try {
      const validItems = runLoadItems
        .filter((i) => i.productId && Number(i.qty) > 0)
        .map((i) => ({ productId: i.productId, unitId: i.unitId || undefined, qty: Number(i.qty) }));

      const created = await apiFetch<any>('/api/v1/van-sales/runs', {
        method: 'POST',
        body: JSON.stringify({
          vehicleId: runForm.vehicleId,
          sourceWarehouseId: runForm.sourceWarehouseId || undefined,
          driverId: runForm.driverId || null,
          salesmanId: runForm.salesmanId || null,
          routeId: runForm.routeId || null,
          runDate: runForm.runDate,
          openingOdometer: Number(runForm.openingOdometer || 0),
          autoDispatch: runForm.autoDispatch,
          notes: runForm.notes || undefined,
          idempotencyKey: crypto.randomUUID(),
          items: validItems,
        }),
      });
      setOpenRunModal(false);
      setMsg({ text: `Loading sheet ${created.runNumber} created and warehouse stock transferred to van.`, type: 'success' });
      setSelectedRunId(created.id);
      await loadOverview();
      await loadRunDetail(created.id);
      setActiveTab('loading');
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleAddLoadToRun = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedRunId || submitting) return;
    setSubmitting(true);
    try {
      const validItems = addLoadItems
        .filter((i) => i.productId && Number(i.qty) > 0)
        .map((i) => ({ productId: i.productId, unitId: i.unitId || undefined, qty: Number(i.qty) }));
      if (validItems.length === 0) throw new Error('Add at least one valid product and quantity.');

      await apiFetch(`/api/v1/van-sales/runs/${selectedRunId}/load`, {
        method: 'POST',
        body: JSON.stringify({ items: validItems }),
      });
      setOpenAddLoadModal(false);
      setMsg({ text: 'Additional warehouse stock transferred onto van.', type: 'success' });
      await loadOverview();
      await loadRunDetail(selectedRunId);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleDispatchRun = async (runId: string) => {
    if (submitting) return;
    setSubmitting(true);
    try {
      await apiFetch(`/api/v1/van-sales/runs/${runId}/dispatch`, { method: 'POST', body: JSON.stringify({}) });
      setMsg({ text: 'Van dispatched for field operations.', type: 'success' });
      await loadOverview();
      if (selectedRunId === runId) await loadRunDetail(runId);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    } finally {
      setSubmitting(false);
    }
  };

  const handlePostVanSale = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedRunId || submitting) return;
    setSubmitting(true);
    try {
      const validItems = saleItems
        .filter((i) => i.productId && Number(i.qty) > 0 && Number(i.unitPrice) > 0)
        .map((i) => ({
          productId: i.productId,
          unitId: i.unitId || undefined,
          qty: Number(i.qty),
          unitPrice: Number(i.unitPrice),
          discountAmount: Number(i.discountAmount || 0),
          gstRate: Number(i.gstRate || 18),
        }));
      if (validItems.length === 0) throw new Error('Add at least one valid line item.');

      const res = await apiFetch<any>(`/api/v1/van-sales/runs/${selectedRunId}/sales`, {
        method: 'POST',
        body: JSON.stringify({
          mode: saleForm.mode,
          saleType: saleForm.saleType,
          customerId: saleForm.customerId || null,
          saleDate: saleForm.saleDate,
          applyAutoSchemes: saleForm.applyAutoSchemes,
          notes: saleForm.notes || undefined,
          idempotencyKey: crypto.randomUUID(),
          items: validItems,
        }),
      });
      setMsg({
        text: res.invoice
          ? `Van invoice ${res.invoice.invoiceNumber} posted (${formatPKR(res.invoice.netTotal)}) & van stock deducted.`
          : `Van customer order ${res.order.orderNumber} booked.`,
        type: 'success',
      });
      setSaleItems([{ productId: '', unitId: '', qty: '1', unitPrice: '', discountAmount: '0', gstRate: '18' }]);
      await loadOverview();
      await loadRunDetail(selectedRunId);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleInvoiceBookedOrder = async (orderId: string) => {
    if (!selectedRunId || submitting) return;
    setSubmitting(true);
    try {
      const inv = await apiFetch<any>(`/api/v1/van-sales/runs/${selectedRunId}/orders/${orderId}/invoice`, {
        method: 'POST',
      });
      setMsg({ text: `Order converted to van invoice ${inv.invoiceNumber}.`, type: 'success' });
      await loadOverview();
      await loadRunDetail(selectedRunId);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    } finally {
      setSubmitting(false);
    }
  };

  const handlePostVanReturn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedRunId || submitting) return;
    setSubmitting(true);
    try {
      await apiFetch(`/api/v1/van-sales/runs/${selectedRunId}/returns`, {
        method: 'POST',
        body: JSON.stringify({
          actionType: retForm.actionType,
          customerId: retForm.customerId || null,
          salesInvoiceId: retForm.salesInvoiceId || null,
          productId: retForm.productId,
          qtyBaseUnits: Number(retForm.qtyBaseUnits),
          unitAmount: Number(retForm.unitAmount || 0),
          disposition: retForm.actionType === 'MARK_DAMAGED' ? 'QUARANTINE_DAMAGED' : retForm.disposition,
          reason: retForm.reason,
        }),
      });
      setMsg({
        text: retForm.actionType === 'MARK_DAMAGED' ? 'Van stock moved to Damaged Quarantine.' : 'Customer return posted to van stock & GL.',
        type: 'success',
      });
      setRetForm({ ...retForm, salesInvoiceId: '', qtyBaseUnits: '', reason: '' });
      await loadOverview();
      await loadRunDetail(selectedRunId);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    } finally {
      setSubmitting(false);
    }
  };

  const handlePostCollection = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedRunId || submitting) return;
    setSubmitting(true);
    try {
      const rec = await apiFetch<any>(`/api/v1/van-sales/runs/${selectedRunId}/collections`, {
        method: 'POST',
        body: JSON.stringify({
          customerId: collForm.customerId,
          paymentMethod: collForm.paymentMethod,
          accountId: collForm.accountId || undefined,
          amount: Number(collForm.amount),
          receiptDate: collForm.receiptDate,
          referenceNo: collForm.referenceNo || undefined,
          idempotencyKey: crypto.randomUUID(),
        }),
      });
      setMsg({ text: `Collection receipt ${rec.receiptNumber} (${formatPKR(rec.amount)}) posted.`, type: 'success' });
      setCollForm({ ...collForm, amount: '', referenceNo: '' });
      await loadOverview();
      await loadRunDetail(selectedRunId);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    } finally {
      setSubmitting(false);
    }
  };

  const handlePostExpense = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedRunId || submitting) return;
    setSubmitting(true);
    try {
      const exp = await apiFetch<any>(`/api/v1/van-sales/runs/${selectedRunId}/expenses`, {
        method: 'POST',
        body: JSON.stringify({
          expenseCategory: expForm.expenseCategory,
          paidFromType: expForm.paidFromType,
          amount: Number(expForm.amount),
          fuelLiters: Number(expForm.fuelLiters || 0),
          odometerKm: Number(expForm.odometerKm || 0),
          expenseDate: expForm.expenseDate,
          vendorName: expForm.vendorName || undefined,
          receiptRef: expForm.receiptRef || undefined,
          description: expForm.description,
        }),
      });
      setMsg({ text: `Van ${exp.expenseCategory} expense (${formatPKR(exp.amount)}) posted to GL.`, type: 'success' });
      setExpForm({ ...expForm, amount: '', fuelLiters: '0', receiptRef: '', description: '' });
      await loadOverview();
      await loadRunDetail(selectedRunId);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmitUnsoldReturn = async () => {
    if (!selectedRunId || !runDetail || submitting) return;
    setSubmitting(true);
    try {
      const items = (runDetail.items || []).map((it: any) => ({
        productId: it.productId,
        returnQtyBase: Number(unsoldReturnQtys[it.productId] ?? it.liveSellableQty ?? it.liveAvailableQty ?? 0),
        physicalClosingQtyBase: Number(physicalCounts[it.productId] ?? it.liveAvailableQty ?? 0),
      }));
      await apiFetch(`/api/v1/van-sales/runs/${selectedRunId}/return-unsold`, {
        method: 'POST',
        body: JSON.stringify({ items, notes: reconcileNotes || undefined }),
      });
      setMsg({ text: 'Unsold stock return submitted for warehouse manager approval.', type: 'success' });
      await loadOverview();
      await loadRunDetail(selectedRunId);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleApproveUnsoldReturn = async () => {
    if (!selectedRunId || submitting) return;
    setSubmitting(true);
    try {
      const res = await apiFetch<any>(`/api/v1/van-sales/runs/${selectedRunId}/approve-return-unsold`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      setMsg({
        text: `Unsold stock return approved (${formatNumber(res.totalReturnedQty)} units returned via ${res.transfer?.transferNumber}).`,
        type: 'success',
      });
      await loadOverview();
      await loadRunDetail(selectedRunId);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleFinalizeReconciliation = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedRunId || !runDetail || submitting) return;
    setSubmitting(true);
    try {
      const counts = (runDetail.items || []).map((it: any) => ({
        productId: it.productId,
        physicalClosingQtyBase: Number(physicalCounts[it.productId] ?? it.liveAvailableQty ?? 0),
      }));
      const rec = await apiFetch<any>(`/api/v1/van-sales/runs/${selectedRunId}/reconcile`, {
        method: 'POST',
        body: JSON.stringify({
          actualCashSubmitted: Number(reconcileCashSubmitted || 0),
          closingOdometer: Number(reconcileClosingOdometer || 0),
          notes: reconcileNotes || undefined,
          physicalCounts: counts,
        }),
      });
      setMsg({
        text: `Run ${rec.runNumber} reconciled! Cash variance: ${formatPKR(rec.cashVariance)}.`,
        type: 'success',
      });
      await loadOverview();
      await loadRunDetail(selectedRunId);
      await loadProfitReport();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    } finally {
      setSubmitting(false);
    }
  };

  const cashBankAccounts = useMemo(
    () => overview.accounts.filter((a: any) => (a.subType === 'CASH' || a.subType === 'BANK') && a.isPostable),
    [overview.accounts]
  );

  return (
    <div className="space-y-5">
      {/* Top Bar Contract */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900 tracking-tight">Van Sales & Mobile Fleet Operations</h1>
          <p className="text-xs text-slate-500 mt-0.5">
            Dedicated van inventory locations, warehouse loading sheets, field cash/credit POS, fuel tracking & daily reconciliation
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => {
              loadOverview();
              if (selectedRunId) loadRunDetail(selectedRunId);
            }}
            className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-md hover:bg-slate-50 flex items-center gap-1.5 whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
          {can('van_sales', 'create') && (
            <>
              <button
                type="button"
                onClick={openCreateVehicle}
                className="px-3 py-2 text-xs font-semibold text-slate-800 bg-white border border-slate-300 rounded-md hover:bg-slate-50 flex items-center gap-1.5 whitespace-nowrap"
              >
                <Truck className="w-3.5 h-3.5" />
                Register Vehicle
              </button>
              <button
                type="button"
                onClick={() => openNewRunForVehicle()}
                className="px-3.5 py-2 text-xs font-semibold text-white bg-[#14532D] hover:bg-[#0F3F22] rounded-md flex items-center gap-1.5 whitespace-nowrap"
              >
                <Plus className="w-3.5 h-3.5" />
                New Loading Sheet
              </button>
            </>
          )}
        </div>
      </div>

      {msg && (
        <div
          className={`px-4 py-2.5 rounded-md border text-xs flex items-center justify-between ${
            msg.type === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
              : 'bg-red-50 border-red-200 text-red-900'
          }`}
        >
          <span>{msg.text}</span>
          <button type="button" onClick={() => setMsg(null)} className="p-0.5 hover:opacity-70">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Single-elevation Summary Metrics */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wider">Registered Fleet</div>
          <div className="text-xl font-bold text-slate-900 mt-1 tabular-nums">{overview.vehicles.length} Vans</div>
          <div className="text-[11px] text-slate-500 mt-0.5 tabular-nums">
            {overview.vehicles.filter((v: any) => v.status === 'ACTIVE').length} Active · {overview.vanWarehouses.length} Van Warehouses
          </div>
        </div>
        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wider">Active Van Runs</div>
          <div className="text-xl font-bold text-slate-900 mt-1 tabular-nums">{activeRunsForOps.length} Open</div>
          <div className="text-[11px] text-slate-500 mt-0.5 tabular-nums">
            {overview.runs.filter((r: any) => r.status === 'RECONCILED').length} Reconciled Runs
          </div>
        </div>
        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wider">Stock on Vans</div>
          <div className="text-xl font-bold text-slate-900 mt-1 tabular-nums">{formatPKR(totalFleetStockVal)}</div>
          <div className="text-[11px] text-slate-500 mt-0.5">Live mobile location valuation</div>
        </div>
        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <div className="text-[11px] font-medium text-slate-500 uppercase tracking-wider">Open Runs Net Cash Due</div>
          <div className="text-xl font-bold text-[#14532D] mt-1 tabular-nums">{formatPKR(totalOpenRunCash)}</div>
          <div className="text-[11px] text-slate-500 mt-0.5">Cash Sales + Recoveries − Van Cash Exp</div>
        </div>
      </div>

      {/* Navigation Tabs + Active Run Selector */}
      <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3 border-b border-slate-200 pb-2">
        <div className="flex flex-wrap gap-1">
          {[
            { id: 'fleet', label: 'Fleet & Van Stock', icon: Truck },
            { id: 'loading', label: 'Loading Sheets', icon: Package },
            { id: 'pos', label: 'Van POS & Returns', icon: ShoppingCart },
            { id: 'cash_fuel', label: 'Collections & Fuel', icon: Fuel },
            { id: 'reconcile_reports', label: 'Reconciliation & P&L', icon: ClipboardCheck },
          ].map((t) => {
            const Icon = t.icon;
            const active = activeTab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => setActiveTab(t.id as TabKey)}
                className={`px-3 py-2 text-xs font-medium rounded-md flex items-center gap-1.5 transition-colors ${
                  active ? 'bg-[#14532D] text-white' : 'text-slate-600 hover:bg-slate-100'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                {t.label}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-2">
          <span className="text-[11px] font-medium text-slate-500 whitespace-nowrap">Active Van Run:</span>
          <select
            value={selectedRunId}
            onChange={(e) => setSelectedRunId(e.target.value)}
            className="px-2.5 py-1.5 text-xs bg-white border border-slate-300 rounded-md min-w-[240px]"
          >
            <option value="">-- Select Van Run --</option>
            {overview.runs.map((r: any) => (
              <option key={r.id} value={r.id}>
                {r.runNumber} · {r.vehicleCode} ({r.status}) · {r.runDate}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* TAB 1: FLEET & VEHICLE STOCK */}
      {activeTab === 'fleet' && (
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
            <h2 className="text-sm font-semibold text-slate-900">Registered Vehicles & Mobile Inventory Locations</h2>
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={vehicleSearch}
                onChange={(e) => setVehicleSearch(e.target.value)}
                placeholder="Search code, plate, crew..."
                className="pl-8 pr-3 py-1.5 text-xs border border-slate-200 rounded-md w-60"
              />
            </div>
          </div>

          {filteredVehicles.length === 0 ? (
            <div className="p-8 text-center text-xs text-slate-500">
              No vehicles registered yet. Register your first delivery van to automatically provision its mobile inventory location.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                  <tr>
                    <th className="text-left px-4 py-2.5 font-semibold">Vehicle / Plate</th>
                    <th className="text-left px-4 py-2.5 font-semibold">Van Location</th>
                    <th className="text-left px-4 py-2.5 font-semibold">Driver / Salesman</th>
                    <th className="text-right px-4 py-2.5 font-semibold">Avail Qty</th>
                    <th className="text-right px-4 py-2.5 font-semibold">Damaged</th>
                    <th className="text-right px-4 py-2.5 font-semibold">Stock Value</th>
                    <th className="text-left px-4 py-2.5 font-semibold">Status / Active Run</th>
                    <th className="text-right px-4 py-2.5 font-semibold">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {filteredVehicles.map((v: any) => (
                    <tr key={v.id} className="hover:bg-slate-50">
                      <td className="px-4 py-2.5">
                        <div className="font-semibold text-slate-900 font-mono">{v.vehicleCode} · {v.registrationNo}</div>
                        <div className="text-[11px] text-slate-500">{v.makeModel} · {v.fuelType} · {formatNumber(v.currentOdometerKm)} km</div>
                      </td>
                      <td className="px-4 py-2.5">
                        <div className="font-mono text-slate-800">{v.vanWarehouseCode}</div>
                        <div className="text-[11px] text-slate-500">{v.branchName}</div>
                      </td>
                      <td className="px-4 py-2.5">
                        <div className="text-slate-800">Driver: {v.driverName || '—'}</div>
                        <div className="text-[11px] text-slate-500">Salesman: {v.salesmanName || '—'}</div>
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums font-semibold text-slate-900">
                        {formatNumber(v.availableStockQty)}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums text-amber-700">
                        {formatNumber(v.damagedStockQty)}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums font-medium text-slate-900">
                        {formatPKR(v.stockValue)}
                      </td>
                      <td className="px-4 py-2.5">
                        <StatusLabel status={v.status} />
                        {v.activeRunNumber && (
                          <div className="text-[11px] text-emerald-700 font-mono mt-0.5">
                            {v.activeRunNumber} ({v.activeRunStatus})
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-2.5 text-right space-x-2 whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => openVehicleStockModal(v)}
                          className="text-xs font-medium text-[#14532D] hover:underline"
                        >
                          Stock / Opening
                        </button>
                        {can('van_sales', 'edit') && (
                          <button
                            type="button"
                            onClick={() => openEditVehicle(v)}
                            className="text-xs font-medium text-slate-600 hover:underline"
                          >
                            Crew / Edit
                          </button>
                        )}
                        {!v.activeRunId && can('van_sales', 'create') && (
                          <button
                            type="button"
                            onClick={() => openNewRunForVehicle(v)}
                            className="text-xs font-semibold text-[#059669] hover:underline"
                          >
                            Load Van
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* TAB 2: LOADING SHEETS & TRANSFERS */}
      {activeTab === 'loading' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          <div className="lg:col-span-5 bg-white border border-slate-200 rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-900">Daily Van Runs</h2>
              <select
                value={runStatusFilter}
                onChange={(e) => setRunStatusFilter(e.target.value)}
                className="px-2 py-1 text-xs border border-slate-200 rounded"
              >
                <option value="">All Statuses</option>
                <option value="DRAFT">Draft</option>
                <option value="LOADED">Loaded</option>
                <option value="DISPATCHED">Dispatched</option>
                <option value="RETURN_PENDING">Return Pending</option>
                <option value="RECONCILED">Reconciled</option>
              </select>
            </div>
            <div className="divide-y divide-slate-100 max-h-[540px] overflow-y-auto">
              {filteredRuns.length === 0 ? (
                <div className="p-6 text-center text-xs text-slate-500">No van runs found. Create a loading sheet to dispatch stock.</div>
              ) : (
                filteredRuns.map((r: any) => (
                  <div
                    key={r.id}
                    onClick={() => setSelectedRunId(r.id)}
                    className={`p-3.5 cursor-pointer transition-colors ${
                      selectedRunId === r.id ? 'bg-emerald-50/70' : 'hover:bg-slate-50'
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <span className="font-mono text-xs font-semibold text-slate-900">{r.runNumber}</span>
                      <StatusLabel status={r.status} />
                    </div>
                    <div className="text-xs text-slate-700 mt-1">
                      {r.vehicleCode} ({r.registrationNo}) · From {r.sourceWarehouseName}
                    </div>
                    <div className="flex items-center justify-between text-[11px] text-slate-500 mt-1 tabular-nums">
                      <span>{formatPKTDate(r.runDate)} · {r.salesmanName || 'No salesman'}</span>
                      <span className="font-semibold text-slate-800">Net Cash: {formatPKR(r.expectedNetCash)}</span>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>

          <div className="lg:col-span-7 bg-white border border-slate-200 rounded-lg overflow-hidden">
            {!runDetail ? (
              <div className="p-8 text-center text-xs text-slate-500">
                {loadingRunDetail ? 'Loading sheet details...' : 'Select a van run to view its loading sheet and stock movement.'}
              </div>
            ) : (
              <div>
                <div className="px-4 py-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="text-sm font-semibold text-slate-900 font-mono">{runDetail.run.runNumber}</div>
                    <div className="text-[11px] text-slate-500">
                      {runDetail.sourceWarehouse.name} → {runDetail.vanWarehouse.code} · {runDetail.run.runDate}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    {runDetail.run.status !== 'RECONCILED' && can('van_sales', 'create') && (
                      <button
                        type="button"
                        onClick={() => {
                          setAddLoadItems([{ productId: overview.products[0]?.id || '', unitId: overview.products[0]?.baseUnitId || '', qty: '' }]);
                          setOpenAddLoadModal(true);
                        }}
                        className="px-3 py-1.5 text-xs font-semibold text-slate-800 border border-slate-300 rounded hover:bg-slate-50"
                      >
                        + Load Stock
                      </button>
                    )}
                    {(runDetail.run.status === 'LOADED' || runDetail.run.status === 'DRAFT') && can('van_sales', 'edit') && (
                      <button
                        type="button"
                        onClick={() => handleDispatchRun(runDetail.run.id)}
                        className="px-3 py-1.5 text-xs font-semibold text-white bg-[#059669] rounded hover:bg-[#047857]"
                      >
                        Dispatch Van
                      </button>
                    )}
                  </div>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                      <tr>
                        <th className="text-left px-3 py-2 font-semibold">SKU / Product</th>
                        <th className="text-right px-3 py-2 font-semibold">Opening</th>
                        <th className="text-right px-3 py-2 font-semibold">Loaded</th>
                        <th className="text-right px-3 py-2 font-semibold">Sold + Free</th>
                        <th className="text-right px-3 py-2 font-semibold">Ret / Dmg</th>
                        <th className="text-right px-3 py-2 font-semibold">Unsold Ret</th>
                        <th className="text-right px-3 py-2 font-semibold">On Van Now</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {(runDetail.items || []).length === 0 ? (
                        <tr>
                          <td colSpan={7} className="px-4 py-6 text-center text-slate-500">
                            No stock loaded on this sheet yet. Click "+ Load Stock" to transfer inventory from warehouse to van.
                          </td>
                        </tr>
                      ) : (
                        runDetail.items.map((it: any) => (
                          <tr key={it.productId} className="hover:bg-slate-50">
                            <td className="px-3 py-2">
                              <div className="font-medium text-slate-900">{it.productName}</div>
                              <div className="text-[11px] font-mono text-slate-500">{it.sku} ({it.unitCode})</div>
                            </td>
                            <td className="px-3 py-2 text-right font-mono tabular-nums">{formatNumber(it.openingQtyBase)}</td>
                            <td className="px-3 py-2 text-right font-mono tabular-nums text-emerald-700 font-semibold">
                              +{formatNumber(it.loadedQtyBase)}
                            </td>
                            <td className="px-3 py-2 text-right font-mono tabular-nums">
                              {formatNumber(it.soldQtyBase)}
                              {Number(it.freeQtyBase) > 0 && <span className="text-slate-500"> (+{formatNumber(it.freeQtyBase)} free)</span>}
                            </td>
                            <td className="px-3 py-2 text-right font-mono tabular-nums">
                              {formatNumber(it.returnedSaleQtyBase)} / {formatNumber(it.damagedQtyBase)}
                            </td>
                            <td className="px-3 py-2 text-right font-mono tabular-nums">
                              {formatNumber(it.unsoldReturnedQtyBase)}
                              {it.unsoldReturnStatus !== 'NONE' && (
                                <div className="text-[10px] text-slate-500">{it.unsoldReturnStatus}</div>
                              )}
                            </td>
                            <td className="px-3 py-2 text-right font-mono tabular-nums font-bold text-slate-900">
                              {formatNumber(it.liveAvailableQty)}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 3: VAN POS, ORDERS & RETURNS */}
      {activeTab === 'pos' && (
        !runDetail ? (
          <div className="bg-white border border-slate-200 rounded-lg p-8 text-center text-xs text-slate-500">
            Select an active van run above to record cash sales, credit sales, customer orders, or sales returns.
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
            {/* Left: Van POS / Order Booking */}
            <div className="lg:col-span-7 bg-white border border-slate-200 rounded-lg p-4 space-y-4">
              <div className="flex items-center justify-between border-b border-slate-100 pb-2.5">
                <div>
                  <h2 className="text-sm font-semibold text-slate-900">Direct Van Sale / Order Booking</h2>
                  <p className="text-[11px] text-slate-500">
                    Deducts strictly from {runDetail.vanWarehouse.code} via FEFO (expired batches blocked automatically)
                  </p>
                </div>
                <StatusLabel status={runDetail.run.status} />
              </div>

              <form onSubmit={handlePostVanSale} className="space-y-3 text-xs">
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">Transaction Mode</label>
                    <select
                      value={saleForm.mode}
                      onChange={(e) => setSaleForm({ ...saleForm, mode: e.target.value as any })}
                      className="w-full px-2.5 py-1.5 border border-slate-300 rounded"
                    >
                      <option value="DIRECT_INVOICE">Direct Invoice</option>
                      <option value="BOOK_ORDER">Book Customer Order</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">Sale Type</label>
                    <select
                      value={saleForm.saleType}
                      onChange={(e) => setSaleForm({ ...saleForm, saleType: e.target.value as any })}
                      className="w-full px-2.5 py-1.5 border border-slate-300 rounded"
                    >
                      <option value="CASH">Cash Sale</option>
                      <option value="CREDIT">Credit Sale</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">Date</label>
                    <input
                      type="date"
                      value={saleForm.saleDate}
                      onChange={(e) => setSaleForm({ ...saleForm, saleDate: e.target.value })}
                      className="w-full px-2.5 py-1.5 border border-slate-300 rounded"
                    />
                  </div>
                  <div className="flex items-end pb-1">
                    <label className="flex items-center gap-1.5 text-xs text-slate-700 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={saleForm.applyAutoSchemes}
                        onChange={(e) => setSaleForm({ ...saleForm, applyAutoSchemes: e.target.checked })}
                      />
                      Auto Schemes
                    </label>
                  </div>
                </div>

                <div>
                  <label className="block text-[11px] font-medium text-slate-600 mb-1">
                    Customer {saleForm.saleType === 'CREDIT' ? '(Required for Credit)' : '(Optional for Walk-in Cash)'}
                  </label>
                  <select
                    required={saleForm.saleType === 'CREDIT'}
                    value={saleForm.customerId}
                    onChange={(e) => setSaleForm({ ...saleForm, customerId: e.target.value })}
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded"
                  >
                    <option value="">Walk-in Cash Customer</option>
                    {overview.customers.map((c: any) => (
                      <option key={c.id} value={c.id}>
                        {c.shopName} ({c.code}) · Bal: {formatPKR(c.currentBalance)} / Limit: {formatPKR(c.creditLimit)}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-semibold text-slate-700 uppercase">Sale Line Items</span>
                    <button
                      type="button"
                      onClick={() =>
                        setSaleItems([...saleItems, { productId: '', unitId: '', qty: '1', unitPrice: '', discountAmount: '0', gstRate: '18' }])
                      }
                      className="text-xs font-semibold text-[#14532D] hover:underline"
                    >
                      + Add Line
                    </button>
                  </div>
                  {saleItems.map((line, idx) => {
                    const vanItem = runDetail.items?.find((i: any) => i.productId === line.productId);
                      const allowedUnits = unitsForProduct(line.productId);
                      return (
                      <div key={idx} className="grid grid-cols-12 gap-1.5 items-center bg-slate-50 p-2 rounded border border-slate-200">
                        <div className="col-span-4">
                          <select
                            required
                            value={line.productId}
                            onChange={(e) => {
                              const pid = e.target.value;
                              const p = prodMap.get(pid);
                              const next = [...saleItems];
                              next[idx] = {
                                ...line,
                                productId: pid,
                                unitId: p?.baseUnitId || '',
                                unitPrice: p ? String(Number(p.tradePrice || p.retailPrice || 0)) : '',
                                gstRate: p ? String(Number(p.gstRate ?? 18)) : '18',
                              };
                              setSaleItems(next);
                            }}
                            className="w-full px-2 py-1.5 bg-white border border-slate-300 rounded text-xs"
                          >
                            <option value="">Select Product</option>
                            {(runDetail.items || []).map((it: any) => (
                              <option key={it.productId} value={it.productId}>
                                {it.productName} (Van Avail: {formatNumber(it.liveAvailableQty)} {it.unitCode})
                              </option>
                            ))}
                          </select>
                          {vanItem && (
                            <div className="text-[10px] text-slate-500 mt-0.5 tabular-nums">
                              Sellable: {formatNumber(vanItem.liveSellableQty ?? vanItem.liveAvailableQty)} {vanItem.unitCode}
                            </div>
                          )}
                        </div>
                        <div className="col-span-2">
                          <select
                            value={line.unitId}
                            disabled={!line.productId}
                            onChange={(e) => {
                              const nextUnitId = e.target.value;
                              const p = prodMap.get(line.productId);
                              const factor = unitFactorForProduct(line.productId, nextUnitId);
                              const baseRate = p ? Number(p.tradePrice || p.retailPrice || 0) : 0;
                              const next = [...saleItems];
                              next[idx] = {
                                ...line,
                                unitId: nextUnitId,
                                unitPrice: baseRate > 0 ? (baseRate * factor).toFixed(2) : line.unitPrice,
                              };
                              setSaleItems(next);
                            }}
                            className="w-full px-1.5 py-1.5 bg-white border border-slate-300 rounded text-xs"
                          >
                            {allowedUnits.map((u: any) => (
                              <option key={u.id} value={u.id}>{u.shortCode}</option>
                            ))}
                          </select>
                        </div>
                        <div className="col-span-2">
                          <input
                            required
                            type="number"
                            step="0.001"
                            min="0.001"
                            placeholder="Qty"
                            value={line.qty}
                            onChange={(e) => {
                              const next = [...saleItems];
                              next[idx] = { ...line, qty: e.target.value };
                              setSaleItems(next);
                            }}
                            className="w-full px-2 py-1.5 bg-white border border-slate-300 rounded font-mono tabular-nums"
                          />
                        </div>
                        <div className="col-span-2">
                          <input
                            required
                            type="number"
                            step="0.01"
                            min="0.01"
                            placeholder="Rate"
                            value={line.unitPrice}
                            onChange={(e) => {
                              const next = [...saleItems];
                              next[idx] = { ...line, unitPrice: e.target.value };
                              setSaleItems(next);
                            }}
                            className="w-full px-2 py-1.5 bg-white border border-slate-300 rounded font-mono tabular-nums"
                          />
                        </div>
                        <div className="col-span-1">
                          <input
                            type="number"
                            step="0.01"
                            min="0"
                            placeholder="Disc"
                            value={line.discountAmount}
                            onChange={(e) => {
                              const next = [...saleItems];
                              next[idx] = { ...line, discountAmount: e.target.value };
                              setSaleItems(next);
                            }}
                            className="w-full px-1.5 py-1.5 bg-white border border-slate-300 rounded font-mono tabular-nums"
                          />
                        </div>
                        <div className="col-span-1 text-right">
                          {saleItems.length > 1 && (
                            <button
                              type="button"
                              onClick={() => setSaleItems(saleItems.filter((_, i) => i !== idx))}
                              className="text-red-600 hover:text-red-800"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>

                <div className="flex justify-end">
                  <button
                    type="submit"
                    disabled={submitting || runDetail.run.status === 'RECONCILED'}
                    className="px-4 py-2 text-xs font-semibold text-white bg-[#14532D] hover:bg-[#0F3F22] disabled:opacity-50 rounded-md"
                  >
                    {saleForm.mode === 'DIRECT_INVOICE' ? 'Post Van Invoice & Deduct Stock' : 'Book Van Customer Order'}
                  </button>
                </div>
              </form>

              {/* Posted Van Invoices & Pending Orders */}
              <div className="pt-3 border-t border-slate-200 space-y-2">
                <h3 className="text-xs font-semibold text-slate-800">Van Invoices & Booked Orders ({runDetail.invoices.length} Inv / {runDetail.orders.length} Ord)</h3>
                <div className="overflow-x-auto max-h-56 overflow-y-auto">
                  <table className="w-full text-xs">
                    <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                      <tr>
                        <th className="text-left px-2.5 py-1.5 font-semibold">Ref #</th>
                        <th className="text-left px-2.5 py-1.5 font-semibold">Customer</th>
                        <th className="text-left px-2.5 py-1.5 font-semibold">Type</th>
                        <th className="text-right px-2.5 py-1.5 font-semibold">Net Total</th>
                        <th className="text-left px-2.5 py-1.5 font-semibold">Status</th>
                        <th className="text-right px-2.5 py-1.5 font-semibold">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {runDetail.orders
                        .filter((o: any) => o.status === 'PENDING_APPROVAL')
                        .map((o: any) => (
                          <tr key={o.id}>
                            <td className="px-2.5 py-1.5 font-mono font-medium">{o.orderNumber}</td>
                            <td className="px-2.5 py-1.5">{o.customerName}</td>
                            <td className="px-2.5 py-1.5">{o.saleType}</td>
                            <td className="px-2.5 py-1.5 text-right font-mono tabular-nums">{formatPKR(o.netTotal)}</td>
                            <td className="px-2.5 py-1.5"><StatusLabel status={o.status} /></td>
                            <td className="px-2.5 py-1.5 text-right">
                              {can('van_sales', 'approve') && (
                                <button
                                  type="button"
                                  onClick={() => handleInvoiceBookedOrder(o.id)}
                                  className="text-xs font-semibold text-[#059669] hover:underline"
                                >
                                  Invoice Now
                                </button>
                              )}
                            </td>
                          </tr>
                        ))}
                      {runDetail.invoices.map((inv: any) => (
                        <tr key={inv.id}>
                          <td className="px-2.5 py-1.5 font-mono font-medium text-slate-900">{inv.invoiceNumber}</td>
                          <td className="px-2.5 py-1.5">{inv.customerName}</td>
                          <td className="px-2.5 py-1.5">{inv.saleType}</td>
                          <td className="px-2.5 py-1.5 text-right font-mono tabular-nums font-semibold">{formatPKR(inv.netTotal)}</td>
                          <td className="px-2.5 py-1.5"><StatusLabel status={inv.paymentStatus} /></td>
                          <td className="px-2.5 py-1.5 text-right text-[11px] font-mono text-slate-500">COGS {formatPKR(inv.cogsTotal)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>

            {/* Right: Sales Returns & Damaged Stock */}
            <div className="lg:col-span-5 bg-white border border-slate-200 rounded-lg p-4 space-y-4">
              <div className="border-b border-slate-100 pb-2.5">
                <h2 className="text-sm font-semibold text-slate-900">Sales Returns & Damaged Stock</h2>
                <p className="text-[11px] text-slate-500">Restock customer returns onto van or quarantine damaged transit stock</p>
              </div>

              <form onSubmit={handlePostVanReturn} className="space-y-3 text-xs">
                <div className="grid grid-cols-2 gap-2.5">
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">Action Type</label>
                    <select
                      value={retForm.actionType}
                      onChange={(e) => setRetForm({ ...retForm, actionType: e.target.value as any })}
                      className="w-full px-2.5 py-1.5 border border-slate-300 rounded"
                    >
                      <option value="CUSTOMER_RETURN">Customer Sales Return</option>
                      <option value="MARK_DAMAGED">Mark Van Stock Damaged</option>
                    </select>
                  </div>
                  {retForm.actionType === 'CUSTOMER_RETURN' && (
                    <div>
                      <label className="block text-[11px] font-medium text-slate-600 mb-1">Disposition</label>
                      <select
                        value={retForm.disposition}
                        onChange={(e) => setRetForm({ ...retForm, disposition: e.target.value as any })}
                        className="w-full px-2.5 py-1.5 border border-slate-300 rounded"
                      >
                        <option value="RESTOCK_AVAILABLE">Restock Available on Van</option>
                        <option value="QUARANTINE_DAMAGED">Damaged Quarantine</option>
                        <option value="EXPIRED_SCRAP">Expired Scrap</option>
                      </select>
                    </div>
                  )}
                </div>

                {retForm.actionType === 'CUSTOMER_RETURN' && (
                  <div className="grid grid-cols-2 gap-2.5">
                    <div>
                      <label className="block text-[11px] font-medium text-slate-600 mb-1">Customer (Optional)</label>
                      <select
                        value={retForm.customerId}
                        onChange={(e) => setRetForm({ ...retForm, customerId: e.target.value })}
                        className="w-full px-2.5 py-1.5 border border-slate-300 rounded"
                      >
                        <option value="">Walk-in / Cash Refund</option>
                        {overview.customers.map((c: any) => (
                          <option key={c.id} value={c.id}>{c.shopName}</option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium text-slate-600 mb-1">Against Van Invoice (Optional)</label>
                      <select
                        value={retForm.salesInvoiceId}
                        onChange={(e) => {
                          const inv = runDetail.invoices.find((i: any) => i.id === e.target.value);
                          setRetForm({
                            ...retForm,
                            salesInvoiceId: e.target.value,
                            customerId: inv?.customerId || retForm.customerId,
                          });
                        }}
                        className="w-full px-2.5 py-1.5 border border-slate-300 rounded"
                      >
                        <option value="">None / General Return</option>
                        {runDetail.invoices.map((inv: any) => (
                          <option key={inv.id} value={inv.id}>{inv.invoiceNumber} ({formatPKR(inv.netTotal)})</option>
                        ))}
                      </select>
                    </div>
                  </div>
                )}

                <div>
                  <label className="block text-[11px] font-medium text-slate-600 mb-1">Product</label>
                  <select
                    required
                    value={retForm.productId}
                    onChange={(e) => {
                      const p = prodMap.get(e.target.value);
                      setRetForm({
                        ...retForm,
                        productId: e.target.value,
                        unitAmount: p ? String(Number(p.tradePrice || 0)) : '',
                      });
                    }}
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded"
                  >
                    <option value="">Select Product</option>
                    {retForm.actionType === 'MARK_DAMAGED'
                      ? (runDetail.items || [])
                          .filter((it: any) => Number(it.liveAvailableQty) > 0)
                          .map((it: any) => (
                            <option key={it.productId} value={it.productId}>
                              {it.sku} · {it.productName} (On Van: {formatNumber(it.liveAvailableQty)} {it.unitCode})
                            </option>
                          ))
                      : overview.products.map((p: any) => (
                          <option key={p.id} value={p.id}>{p.sku} · {p.name}</option>
                        ))}
                  </select>
                </div>

                <div className="grid grid-cols-2 gap-2.5">
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">Qty (Base Units)</label>
                    <input
                      required
                      type="number"
                      step="0.001"
                      min="0.001"
                      value={retForm.qtyBaseUnits}
                      onChange={(e) => setRetForm({ ...retForm, qtyBaseUnits: e.target.value })}
                      className="w-full px-2.5 py-1.5 border border-slate-300 rounded font-mono tabular-nums"
                    />
                  </div>
                  {retForm.actionType === 'CUSTOMER_RETURN' && (
                    <div>
                      <label className="block text-[11px] font-medium text-slate-600 mb-1">Credit Unit Price</label>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        value={retForm.unitAmount}
                        onChange={(e) => setRetForm({ ...retForm, unitAmount: e.target.value })}
                        className="w-full px-2.5 py-1.5 border border-slate-300 rounded font-mono tabular-nums"
                      />
                    </div>
                  )}
                </div>

                <div>
                  <label className="block text-[11px] font-medium text-slate-600 mb-1">Reason</label>
                  <input
                    required
                    placeholder="Reason for return or transit damage"
                    value={retForm.reason}
                    onChange={(e) => setRetForm({ ...retForm, reason: e.target.value })}
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded"
                  />
                </div>

                <div className="flex justify-end">
                  <button
                    type="submit"
                    disabled={runDetail.run.status === 'RECONCILED'}
                    className="px-3.5 py-2 text-xs font-semibold text-white bg-amber-700 hover:bg-amber-800 disabled:opacity-50 rounded-md"
                  >
                    {retForm.actionType === 'MARK_DAMAGED' ? 'Quarantine Damaged Stock' : 'Post Return & Credit Note'}
                  </button>
                </div>
              </form>

              <div className="pt-3 border-t border-slate-200">
                <h3 className="text-xs font-semibold text-slate-800 mb-2">Run Returns Log ({runDetail.returns.length})</h3>
                <div className="space-y-1.5 max-h-44 overflow-y-auto text-xs">
                  {runDetail.returns.map((r: any) => (
                    <div key={r.id} className="flex items-center justify-between p-2 bg-slate-50 rounded border border-slate-100">
                      <div>
                        <span className="font-mono font-medium">{r.returnNumber}</span>
                        <span className="text-slate-500 ml-2">{r.disposition}</span>
                      </div>
                      <span className="font-mono tabular-nums font-semibold">{formatPKR(r.totalAmount)}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        )
      )}

      {/* TAB 4: COLLECTIONS, FUEL & EXPENSES */}
      {activeTab === 'cash_fuel' && (
        !runDetail ? (
          <div className="bg-white border border-slate-200 rounded-lg p-8 text-center text-xs text-slate-500">
            Select a van run above to record customer cash collections, fuel refills, and trip expenses.
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {/* Cash Collection */}
            <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-4">
              <div className="border-b border-slate-100 pb-2.5 flex items-center justify-between">
                <div>
                  <h2 className="text-sm font-semibold text-slate-900">Customer Cash & Recovery Collection</h2>
                  <p className="text-[11px] text-slate-500">Settles AR ledger and increments cash expected for run {runDetail.run.runNumber}</p>
                </div>
                <DollarSign className="w-4 h-4 text-[#14532D]" />
              </div>

              <form onSubmit={handlePostCollection} className="space-y-3 text-xs">
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 mb-1">Customer</label>
                  <select
                    required
                    value={collForm.customerId}
                    onChange={(e) => setCollForm({ ...collForm, customerId: e.target.value })}
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded"
                  >
                    <option value="">Select Customer</option>
                    {overview.customers.map((c: any) => (
                      <option key={c.id} value={c.id}>
                        {c.shopName} · Receivable: {formatPKR(c.currentBalance)}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="grid grid-cols-2 gap-2.5">
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">Payment Method</label>
                    <select
                      value={collForm.paymentMethod}
                      onChange={(e) => setCollForm({ ...collForm, paymentMethod: e.target.value as any })}
                      className="w-full px-2.5 py-1.5 border border-slate-300 rounded"
                    >
                      <option value="CASH">Cash</option>
                      <option value="BANK_TRANSFER">Bank Transfer</option>
                      <option value="CHEQUE">Cheque</option>
                      <option value="ONLINE">Online / JazzCash / Easypaisa</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">Amount (PKR)</label>
                    <input
                      required
                      type="number"
                      step="0.01"
                      min="1"
                      value={collForm.amount}
                      onChange={(e) => setCollForm({ ...collForm, amount: e.target.value })}
                      className="w-full px-2.5 py-1.5 border border-slate-300 rounded font-mono tabular-nums"
                    />
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-2.5">
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">Deposit Account</label>
                    <select
                      value={collForm.accountId}
                      onChange={(e) => setCollForm({ ...collForm, accountId: e.target.value })}
                      className="w-full px-2.5 py-1.5 border border-slate-300 rounded"
                    >
                      <option value="">Auto Control (Cash / Bank)</option>
                      {cashBankAccounts.map((a: any) => (
                        <option key={a.id} value={a.id}>{a.accountCode} · {a.accountName}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">Reference #</label>
                    <input
                      placeholder="Slip / Cheque #"
                      value={collForm.referenceNo}
                      onChange={(e) => setCollForm({ ...collForm, referenceNo: e.target.value })}
                      className="w-full px-2.5 py-1.5 border border-slate-300 rounded"
                    />
                  </div>
                </div>
                <div className="flex justify-end">
                  <button
                    type="submit"
                    disabled={runDetail.run.status === 'RECONCILED'}
                    className="px-4 py-2 text-xs font-semibold text-white bg-[#14532D] hover:bg-[#0F3F22] disabled:opacity-50 rounded-md"
                  >
                    Post Collection Receipt
                  </button>
                </div>
              </form>

              <div className="pt-3 border-t border-slate-200">
                <h3 className="text-xs font-semibold text-slate-800 mb-2">
                  Receipts on Run ({runDetail.receipts.length}) · Total {formatPKR(runDetail.cashSummary.expectedCashCollections)} Cash
                </h3>
                <div className="space-y-1.5 max-h-48 overflow-y-auto text-xs">
                  {runDetail.receipts.map((r: any) => (
                    <div key={r.id} className="flex items-center justify-between p-2 bg-slate-50 rounded border border-slate-100">
                      <div>
                        <span className="font-mono font-medium">{r.receiptNumber}</span>
                        <span className="text-slate-600 ml-2">{r.customerName} ({r.paymentMethod})</span>
                      </div>
                      <span className="font-mono tabular-nums font-semibold text-[#16A34A]">{formatPKR(r.amount)}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            {/* Fuel & Trip Expenses */}
            <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-4">
              <div className="border-b border-slate-100 pb-2.5 flex items-center justify-between">
                <div>
                  <h2 className="text-sm font-semibold text-slate-900">Fuel & Van Trip Expenses</h2>
                  <p className="text-[11px] text-slate-500">Posts to GL Expense & adjusts expected net cash if paid from Van Cash</p>
                </div>
                <Fuel className="w-4 h-4 text-amber-700" />
              </div>

              <form onSubmit={handlePostExpense} className="space-y-3 text-xs">
                <div className="grid grid-cols-2 gap-2.5">
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">Expense Category</label>
                    <select
                      value={expForm.expenseCategory}
                      onChange={(e) => setExpForm({ ...expForm, expenseCategory: e.target.value as any })}
                      className="w-full px-2.5 py-1.5 border border-slate-300 rounded"
                    >
                      <option value="FUEL">Fuel (Diesel / Petrol / CNG)</option>
                      <option value="TOLL">Motorway / Toll Tax</option>
                      <option value="MAINTENANCE">Repair & Maintenance</option>
                      <option value="DRIVER_ALLOWANCE">Driver / Crew Daily Bhatta</option>
                      <option value="CHALLAN_FINE">Traffic / Fine</option>
                      <option value="OTHER">Other Trip Expense</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">Paid From</label>
                    <select
                      value={expForm.paidFromType}
                      onChange={(e) => setExpForm({ ...expForm, paidFromType: e.target.value as any })}
                      className="w-full px-2.5 py-1.5 border border-slate-300 rounded"
                    >
                      <option value="VAN_CASH">Van Cash Drawer (Deducts Cash Due)</option>
                      <option value="COMPANY_CASH">Company Petty Cash</option>
                      <option value="BANK">Bank / Fuel Card</option>
                    </select>
                  </div>
                </div>

                <div className="grid grid-cols-3 gap-2.5">
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">Amount (PKR)</label>
                    <input
                      required
                      type="number"
                      step="0.01"
                      min="1"
                      value={expForm.amount}
                      onChange={(e) => setExpForm({ ...expForm, amount: e.target.value })}
                      className="w-full px-2.5 py-1.5 border border-slate-300 rounded font-mono tabular-nums"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">Fuel Liters</label>
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      value={expForm.fuelLiters}
                      onChange={(e) => setExpForm({ ...expForm, fuelLiters: e.target.value })}
                      className="w-full px-2.5 py-1.5 border border-slate-300 rounded font-mono tabular-nums"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">Odometer (km)</label>
                    <input
                      type="number"
                      step="0.1"
                      min="0"
                      value={expForm.odometerKm}
                      onChange={(e) => setExpForm({ ...expForm, odometerKm: e.target.value })}
                      className="w-full px-2.5 py-1.5 border border-slate-300 rounded font-mono tabular-nums"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-2.5">
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">Pump / Vendor</label>
                    <input
                      placeholder="e.g. PSO Gulberg"
                      value={expForm.vendorName}
                      onChange={(e) => setExpForm({ ...expForm, vendorName: e.target.value })}
                      className="w-full px-2.5 py-1.5 border border-slate-300 rounded"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">Receipt / Slip #</label>
                    <input
                      placeholder="Slip #"
                      value={expForm.receiptRef}
                      onChange={(e) => setExpForm({ ...expForm, receiptRef: e.target.value })}
                      className="w-full px-2.5 py-1.5 border border-slate-300 rounded"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-[11px] font-medium text-slate-600 mb-1">Description</label>
                  <input
                    required
                    placeholder="e.g. Diesel refill 40L at PSO"
                    value={expForm.description}
                    onChange={(e) => setExpForm({ ...expForm, description: e.target.value })}
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded"
                  />
                </div>

                <div className="flex justify-end">
                  <button
                    type="submit"
                    disabled={runDetail.run.status === 'RECONCILED'}
                    className="px-4 py-2 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-50 rounded-md"
                  >
                    Record Van Expense
                  </button>
                </div>
              </form>

              <div className="pt-3 border-t border-slate-200">
                <h3 className="text-xs font-semibold text-slate-800 mb-2">
                  Run Expenses ({runDetail.expenses.length}) · Fuel {formatPKR(runDetail.cashSummary.totalFuelExpense)} / Total {formatPKR(runDetail.cashSummary.totalExpenses)}
                </h3>
                <div className="space-y-1.5 max-h-48 overflow-y-auto text-xs">
                  {runDetail.expenses.map((ex: any) => (
                    <div key={ex.id} className="flex items-center justify-between p-2 bg-slate-50 rounded border border-slate-100">
                      <div>
                        <span className="font-semibold text-slate-800">{ex.expenseCategory}</span>
                        <span className="text-slate-500 ml-2">{ex.description} ({ex.paidFromType})</span>
                      </div>
                      <span className="font-mono tabular-nums font-semibold text-red-700">{formatPKR(ex.amount)}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        )
      )}

      {/* TAB 5: DAILY RECONCILIATION & VAN PROFITABILITY */}
      {activeTab === 'reconcile_reports' && (
        <div className="space-y-5">
          {runDetail && (
            <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-3">
                <div>
                  <h2 className="text-sm font-semibold text-slate-900">
                    Daily Vehicle Reconciliation · <span className="font-mono">{runDetail.run.runNumber}</span>
                  </h2>
                  <p className="text-[11px] text-slate-500">
                    Step 1: Submit Unsold Stock Return → Step 2: Approve Warehouse Return → Step 3: Reconcile Cash & Lock Run
                  </p>
                </div>
                <StatusLabel status={runDetail.run.status} />
              </div>

              {/* Stock Reconciliation Grid */}
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <tr>
                      <th className="text-left px-3 py-2 font-semibold">Product</th>
                      <th className="text-right px-3 py-2 font-semibold">Open+Load</th>
                      <th className="text-right px-3 py-2 font-semibold">Sold+Free</th>
                      <th className="text-right px-3 py-2 font-semibold">Ret / Dmg</th>
                      <th className="text-right px-3 py-2 font-semibold">Live On Van</th>
                      <th className="text-right px-3 py-2 font-semibold">Unsold Return Qty</th>
                      <th className="text-right px-3 py-2 font-semibold">Physical Closing</th>
                      <th className="text-left px-3 py-2 font-semibold">Return Approval</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {(runDetail.items || []).map((it: any) => (
                      <tr key={it.productId}>
                        <td className="px-3 py-2">
                          <div className="font-medium text-slate-900">{it.productName}</div>
                          <div className="text-[11px] font-mono text-slate-500">{it.sku}</div>
                        </td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums">
                          {formatNumber(Number(it.openingQtyBase) + Number(it.loadedQtyBase))}
                        </td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums">
                          {formatNumber(Number(it.soldQtyBase) + Number(it.freeQtyBase))}
                        </td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums">
                          {formatNumber(it.returnedSaleQtyBase)} / {formatNumber(it.damagedQtyBase)}
                        </td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums font-semibold">
                          {formatNumber(it.liveAvailableQty)}
                        </td>
                        <td className="px-3 py-2 text-right">
                          <input
                            type="number"
                            step="0.001"
                            min="0"
                            disabled={runDetail.run.status === 'RECONCILED' || it.unsoldReturnStatus === 'APPROVED'}
                            value={unsoldReturnQtys[it.productId] ?? '0'}
                            onChange={(e) => setUnsoldReturnQtys({ ...unsoldReturnQtys, [it.productId]: e.target.value })}
                            className="w-20 px-2 py-1 text-right border border-slate-300 rounded font-mono tabular-nums"
                          />
                        </td>
                        <td className="px-3 py-2 text-right">
                          <input
                            type="number"
                            step="0.001"
                            min="0"
                            disabled={runDetail.run.status === 'RECONCILED'}
                            value={physicalCounts[it.productId] ?? '0'}
                            onChange={(e) => setPhysicalCounts({ ...physicalCounts, [it.productId]: e.target.value })}
                            className="w-20 px-2 py-1 text-right border border-slate-300 rounded font-mono tabular-nums"
                          />
                        </td>
                        <td className="px-3 py-2">
                          <StatusLabel status={it.unsoldReturnStatus || 'NONE'} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* Unsold Return Workflow Buttons */}
              {runDetail.run.status !== 'RECONCILED' && (
                <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
                  {can('van_sales', 'create') && (
                    <button
                      type="button"
                      onClick={handleSubmitUnsoldReturn}
                      className="px-3.5 py-2 text-xs font-semibold text-slate-800 bg-white border border-slate-300 rounded-md hover:bg-slate-50 flex items-center gap-1.5"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      1. Submit Unsold Stock Return
                    </button>
                  )}
                  {can('van_sales', 'approve') &&
                    runDetail.items?.some((it: any) => it.unsoldReturnStatus === 'PENDING_APPROVAL') && (
                      <button
                        type="button"
                        onClick={handleApproveUnsoldReturn}
                        className="px-3.5 py-2 text-xs font-semibold text-white bg-[#059669] hover:bg-[#047857] rounded-md flex items-center gap-1.5"
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        2. Approve Unsold Return to Warehouse
                      </button>
                    )}
                </div>
              )}

              {/* Cash Reconciliation Form */}
              <form onSubmit={handleFinalizeReconciliation} className="grid grid-cols-1 lg:grid-cols-12 gap-4 pt-3 border-t border-slate-200 text-xs">
                <div className="lg:col-span-6 grid grid-cols-2 sm:grid-cols-3 gap-2.5 bg-slate-50 p-3 rounded border border-slate-200">
                  <div>
                    <div className="text-[11px] text-slate-500">Cash Sales</div>
                    <div className="font-mono tabular-nums font-semibold text-slate-900">{formatPKR(runDetail.cashSummary.expectedCashSales)}</div>
                  </div>
                  <div>
                    <div className="text-[11px] text-slate-500">Credit Sales</div>
                    <div className="font-mono tabular-nums font-semibold text-slate-900">{formatPKR(runDetail.cashSummary.expectedCreditSales)}</div>
                  </div>
                  <div>
                    <div className="text-[11px] text-slate-500">Cash Collections</div>
                    <div className="font-mono tabular-nums font-semibold text-slate-900">{formatPKR(runDetail.cashSummary.expectedCashCollections)}</div>
                  </div>
                  <div>
                    <div className="text-[11px] text-slate-500">Van Cash Expenses{Number(runDetail.cashSummary.vanCashRefunds || 0) > 0 ? ' & Refunds' : ''}</div>
                    <div className="font-mono tabular-nums font-semibold text-red-700">
                      −{formatPKR(Number(runDetail.cashSummary.vanCashExpenses || 0) + Number(runDetail.cashSummary.vanCashRefunds || 0))}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-slate-500">Expected Net Cash</div>
                    <div className="font-mono tabular-nums font-bold text-[#14532D]">{formatPKR(runDetail.cashSummary.expectedNetCash)}</div>
                  </div>
                  <div>
                    <div className="text-[11px] text-slate-500">Live Cash Variance</div>
                    <div
                      className={`font-mono tabular-nums font-bold ${
                        Math.abs(Number(reconcileCashSubmitted || 0) - runDetail.cashSummary.expectedNetCash) < 0.01
                          ? 'text-[#16A34A]'
                          : 'text-[#DC2626]'
                      }`}
                    >
                      {formatPKR(Number(reconcileCashSubmitted || 0) - runDetail.cashSummary.expectedNetCash)}
                    </div>
                  </div>
                </div>

                <div className="lg:col-span-6 space-y-2.5">
                  <div className="grid grid-cols-2 gap-2.5">
                    <div>
                      <label className="block text-[11px] font-medium text-slate-600 mb-1">Actual Cash Submitted (PKR)</label>
                      <input
                        required
                        type="number"
                        step="0.01"
                        min="0"
                        disabled={runDetail.run.status === 'RECONCILED'}
                        value={reconcileCashSubmitted}
                        onChange={(e) => setReconcileCashSubmitted(e.target.value)}
                        className="w-full px-2.5 py-1.5 border border-slate-300 rounded font-mono tabular-nums"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium text-slate-600 mb-1">Closing Odometer (km)</label>
                      <input
                        type="number"
                        step="0.1"
                        min="0"
                        disabled={runDetail.run.status === 'RECONCILED'}
                        value={reconcileClosingOdometer}
                        onChange={(e) => setReconcileClosingOdometer(e.target.value)}
                        className="w-full px-2.5 py-1.5 border border-slate-300 rounded font-mono tabular-nums"
                      />
                    </div>
                  </div>
                  <div className="flex items-end gap-2">
                    <input
                      placeholder="Reconciliation remarks..."
                      disabled={runDetail.run.status === 'RECONCILED'}
                      value={reconcileNotes}
                      onChange={(e) => setReconcileNotes(e.target.value)}
                      className="flex-1 px-2.5 py-1.5 border border-slate-300 rounded"
                    />
                    {runDetail.run.status !== 'RECONCILED' && can('van_sales', 'approve') && (
                      <button
                        type="submit"
                        className="px-4 py-1.5 text-xs font-semibold text-white bg-[#14532D] hover:bg-[#0F3F22] rounded-md whitespace-nowrap"
                      >
                        3. Finalize Reconciliation
                      </button>
                    )}
                  </div>
                </div>
              </form>
            </div>
          )}

          {/* Van-wise Profit & Sales Report */}
          <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <TrendingUp className="w-4 h-4 text-[#14532D]" />
                <h2 className="text-sm font-semibold text-slate-900">Van-wise Profit & Sales Report</h2>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <input
                  type="date"
                  value={reportFilter.dateFrom}
                  onChange={(e) => setReportFilter({ ...reportFilter, dateFrom: e.target.value })}
                  className="px-2 py-1 border border-slate-300 rounded"
                />
                <input
                  type="date"
                  value={reportFilter.dateTo}
                  onChange={(e) => setReportFilter({ ...reportFilter, dateTo: e.target.value })}
                  className="px-2 py-1 border border-slate-300 rounded"
                />
                <select
                  value={reportFilter.vehicleId}
                  onChange={(e) => setReportFilter({ ...reportFilter, vehicleId: e.target.value })}
                  className="px-2 py-1 border border-slate-300 rounded"
                >
                  <option value="">All Vehicles</option>
                  {overview.vehicles.map((v: any) => (
                    <option key={v.id} value={v.id}>{v.vehicleCode} · {v.registrationNo}</option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={loadProfitReport}
                  className="px-3 py-1 font-semibold text-white bg-[#14532D] rounded hover:bg-[#0F3F22]"
                >
                  Apply
                </button>
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-5 gap-3 p-4 bg-slate-50 border-b border-slate-200 text-xs">
              <div>
                <div className="text-slate-500">Total Net Sales</div>
                <div className="font-mono tabular-nums font-bold text-slate-900 text-sm">{formatPKR(profitReport.totals?.netSales)}</div>
              </div>
              <div>
                <div className="text-slate-500">Total COGS</div>
                <div className="font-mono tabular-nums font-bold text-slate-900 text-sm">{formatPKR(profitReport.totals?.cogs)}</div>
              </div>
              <div>
                <div className="text-slate-500">Gross Profit</div>
                <div className="font-mono tabular-nums font-bold text-slate-900 text-sm">{formatPKR(profitReport.totals?.grossProfit)}</div>
              </div>
              <div>
                <div className="text-slate-500">Fuel & Van Expenses</div>
                <div className="font-mono tabular-nums font-bold text-red-700 text-sm">{formatPKR(profitReport.totals?.totalOperatingExpenses)}</div>
              </div>
              <div>
                <div className="text-slate-500">Net Van Profit</div>
                <div className="font-mono tabular-nums font-bold text-[#14532D] text-sm">{formatPKR(profitReport.totals?.netProfit)}</div>
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                  <tr>
                    <th className="text-left px-3 py-2 font-semibold">Vehicle</th>
                    <th className="text-left px-3 py-2 font-semibold">Crew</th>
                    <th className="text-right px-3 py-2 font-semibold">Runs / Inv</th>
                    <th className="text-right px-3 py-2 font-semibold">Cash Sales</th>
                    <th className="text-right px-3 py-2 font-semibold">Credit Sales</th>
                    <th className="text-right px-3 py-2 font-semibold">COGS</th>
                    <th className="text-right px-3 py-2 font-semibold">Fuel (L) / Exp</th>
                    <th className="text-right px-3 py-2 font-semibold">Net Profit</th>
                    <th className="text-right px-3 py-2 font-semibold">Margin</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {(profitReport.vehicles || []).map((r: any) => (
                    <tr key={r.vehicleId} className="hover:bg-slate-50">
                      <td className="px-3 py-2">
                        <div className="font-mono font-semibold text-slate-900">{r.vehicleCode}</div>
                        <div className="text-[11px] text-slate-500">{r.registrationNo}</div>
                      </td>
                      <td className="px-3 py-2">
                        <div>{r.salesmanName}</div>
                        <div className="text-[11px] text-slate-500">{r.driverName}</div>
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums">{r.runsCount} / {r.invoicesCount}</td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums">{formatPKR(r.cashSales)}</td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums">{formatPKR(r.creditSales)}</td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums">{formatPKR(r.cogs)}</td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums">
                        {formatPKR(r.totalOperatingExpenses)}
                        <div className="text-[10px] text-slate-500">{formatNumber(r.fuelLiters, 1)} L fuel</div>
                      </td>
                      <td className={`px-3 py-2 text-right font-mono tabular-nums font-bold ${r.netProfit >= 0 ? 'text-[#16A34A]' : 'text-[#DC2626]'}`}>
                        {formatPKR(r.netProfit)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums">{r.profitMarginPct}%</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* MODAL 1: REGISTER / EDIT VEHICLE */}
      {openVehModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-lg border border-slate-200 w-full max-w-xl max-h-[90vh] overflow-y-auto">
            <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-900">
                {editingVehId ? `Update Vehicle ${vehForm.vehicleCode}` : 'Register Van & Provision Mobile Warehouse'}
              </h3>
              <button type="button" onClick={() => setOpenVehModal(false)} className="text-slate-400 hover:text-slate-700">
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleSaveVehicle} className="p-4 space-y-3 text-xs">
              {!editingVehId && (
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">Branch</label>
                    <select
                      required
                      value={vehForm.branchId}
                      onChange={(e) => setVehForm({ ...vehForm, branchId: e.target.value })}
                      className="w-full px-2.5 py-1.5 border border-slate-300 rounded"
                    >
                      <option value="">Select Branch</option>
                      {overview.branches.map((b: any) => (
                        <option key={b.id} value={b.id}>{b.name}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">Vehicle Code</label>
                    <input
                      required
                      placeholder="e.g. V01"
                      value={vehForm.vehicleCode}
                      onChange={(e) => setVehForm({ ...vehForm, vehicleCode: e.target.value })}
                      className="w-full px-2.5 py-1.5 border border-slate-300 rounded font-mono"
                    />
                  </div>
                </div>
              )}

              <div className="grid grid-cols-2 gap-3">
                {!editingVehId && (
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">Registration Plate</label>
                    <input
                      required
                      placeholder="e.g. LEA-26-4412"
                      value={vehForm.registrationNo}
                      onChange={(e) => setVehForm({ ...vehForm, registrationNo: e.target.value })}
                      className="w-full px-2.5 py-1.5 border border-slate-300 rounded font-mono"
                    />
                  </div>
                )}
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Make & Model</label>
                  <input
                    required
                    placeholder="e.g. Hyundai Shehzore H100"
                    value={vehForm.makeModel}
                    onChange={(e) => setVehForm({ ...vehForm, makeModel: e.target.value })}
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Vehicle Type</label>
                  <select
                    value={vehForm.vehicleType}
                    onChange={(e) => setVehForm({ ...vehForm, vehicleType: e.target.value })}
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded"
                  >
                    <option value="DELIVERY_VAN">Delivery Van</option>
                    <option value="SHEHZORE">Shehzore Pickup</option>
                    <option value="MINI_TRUCK">Mini Truck</option>
                    <option value="REFRIGERATED_VAN">Cold-Chain Refrigerated Van</option>
                    <option value="MOTORBIKE">Cargo Motorbike</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Assigned Driver (HR Employee)</label>
                  <select
                    value={vehForm.assignedDriverId}
                    onChange={(e) => setVehForm({ ...vehForm, assignedDriverId: e.target.value })}
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded"
                  >
                    <option value="">Unassigned</option>
                    {overview.employees.map((emp: any) => (
                      <option key={emp.id} value={emp.id}>{emp.fullName} ({emp.designation})</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Assigned Salesman</label>
                  <select
                    value={vehForm.assignedSalesmanId}
                    onChange={(e) => setVehForm({ ...vehForm, assignedSalesmanId: e.target.value })}
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded"
                  >
                    <option value="">Unassigned</option>
                    {overview.salesmen.map((s: any) => (
                      <option key={s.id} value={s.id}>{s.fullName} ({s.salesmanCode})</option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Default Source Warehouse</label>
                  <select
                    value={vehForm.defaultSourceWarehouseId}
                    onChange={(e) => setVehForm({ ...vehForm, defaultSourceWarehouseId: e.target.value })}
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded"
                  >
                    <option value="">Select Warehouse</option>
                    {overview.sourceWarehouses.map((w: any) => (
                      <option key={w.id} value={w.id}>{w.code} · {w.name}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Fuel Type</label>
                  <select
                    value={vehForm.fuelType}
                    onChange={(e) => setVehForm({ ...vehForm, fuelType: e.target.value })}
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded"
                  >
                    <option value="DIESEL">Diesel</option>
                    <option value="PETROL">Petrol</option>
                    <option value="CNG">CNG</option>
                    <option value="ELECTRIC">Electric</option>
                  </select>
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Odometer (km)</label>
                  <input
                    type="number"
                    step="0.1"
                    min="0"
                    value={vehForm.currentOdometerKm}
                    onChange={(e) => setVehForm({ ...vehForm, currentOdometerKm: e.target.value })}
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded font-mono tabular-nums"
                  />
                </div>
              </div>

              {editingVehId && (
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Status</label>
                  <select
                    value={vehForm.status}
                    onChange={(e) => setVehForm({ ...vehForm, status: e.target.value })}
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded"
                  >
                    <option value="ACTIVE">Active</option>
                    <option value="MAINTENANCE">Maintenance</option>
                    <option value="INACTIVE">Inactive</option>
                  </select>
                </div>
              )}

              <div className="flex justify-end gap-2 pt-2">
                <button type="button" onClick={() => setOpenVehModal(false)} className="px-3 py-1.5 border border-slate-300 rounded">
                  Cancel
                </button>
                <button type="submit" className="px-4 py-1.5 font-semibold text-white bg-[#14532D] rounded hover:bg-[#0F3F22]">
                  {editingVehId ? 'Save Changes' : 'Register Vehicle'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL 2: VEHICLE STOCK & OPENING STOCK */}
      {stockModalVeh && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-lg border border-slate-200 w-full max-w-3xl max-h-[90vh] overflow-y-auto">
            <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">
                  {stockModalVeh.vehicleCode} ({stockModalVeh.vanWarehouseCode}) · Live Batch Stock
                </h3>
                <p className="text-[11px] text-slate-500">Separate mobile warehouse inventory location with FEFO batch tracking</p>
              </div>
              <button type="button" onClick={() => setStockModalVeh(null)} className="text-slate-400 hover:text-slate-700">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-4 space-y-4 text-xs">
              {can('van_sales', 'create') && (
                <form onSubmit={handleRecordOpeningStock} className="p-3 bg-slate-50 border border-slate-200 rounded space-y-2.5">
                  <div className="font-semibold text-slate-800">Record Opening Van Stock</div>
                  <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
                    <select
                      required
                      value={openingForm.productId}
                      onChange={(e) => {
                        const p = prodMap.get(e.target.value);
                        setOpeningForm({
                          ...openingForm,
                          productId: e.target.value,
                          unitCostBase: p ? String(Number(p.purchasePrice || 0)) : '',
                        });
                      }}
                      className="sm:col-span-2 px-2 py-1.5 bg-white border border-slate-300 rounded"
                    >
                      <option value="">Select Product</option>
                      {overview.products.map((p: any) => (
                        <option key={p.id} value={p.id}>{p.sku} · {p.name}</option>
                      ))}
                    </select>
                    <input
                      required
                      type="number"
                      step="0.001"
                      min="0.001"
                      placeholder="Base Qty"
                      value={openingForm.qty}
                      onChange={(e) => setOpeningForm({ ...openingForm, qty: e.target.value })}
                      className="px-2 py-1.5 bg-white border border-slate-300 rounded font-mono tabular-nums"
                    />
                    <input
                      required
                      placeholder="Batch #"
                      value={openingForm.batchNumber}
                      onChange={(e) => setOpeningForm({ ...openingForm, batchNumber: e.target.value })}
                      className="px-2 py-1.5 bg-white border border-slate-300 rounded font-mono"
                    />
                    <input
                      type="date"
                      value={openingForm.expiryDate}
                      onChange={(e) => setOpeningForm({ ...openingForm, expiryDate: e.target.value })}
                      className="px-2 py-1.5 bg-white border border-slate-300 rounded"
                    />
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      placeholder="Unit Cost (PKR)"
                      value={openingForm.unitCostBase}
                      onChange={(e) => setOpeningForm({ ...openingForm, unitCostBase: e.target.value })}
                      className="w-40 px-2 py-1.5 bg-white border border-slate-300 rounded font-mono tabular-nums"
                    />
                    <button type="submit" className="px-3.5 py-1.5 font-semibold text-white bg-[#14532D] rounded hover:bg-[#0F3F22]">
                      Post Opening Stock
                    </button>
                  </div>
                </form>
              )}

              <div className="overflow-x-auto border border-slate-200 rounded">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <tr>
                      <th className="text-left px-3 py-2 font-semibold">Product</th>
                      <th className="text-left px-3 py-2 font-semibold">Batch #</th>
                      <th className="text-left px-3 py-2 font-semibold">Expiry</th>
                      <th className="text-right px-3 py-2 font-semibold">Available</th>
                      <th className="text-right px-3 py-2 font-semibold">Damaged</th>
                      <th className="text-right px-3 py-2 font-semibold">Avg Cost</th>
                      <th className="text-right px-3 py-2 font-semibold">Value</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {!vehStockData ? (
                      <tr><td colSpan={7} className="p-4 text-center text-slate-500">Loading van stock...</td></tr>
                    ) : vehStockData.balances.length === 0 ? (
                      <tr><td colSpan={7} className="p-4 text-center text-slate-500">Zero stock currently on this van.</td></tr>
                    ) : (
                      vehStockData.balances.map((b: any) => (
                        <tr key={b.balanceId}>
                          <td className="px-3 py-2 font-medium">{b.productName} <span className="font-mono text-slate-400">({b.sku})</span></td>
                          <td className="px-3 py-2 font-mono">{b.batchNumber}</td>
                          <td className="px-3 py-2 font-mono">
                            {b.expiryDate || '—'}
                            {b.isExpired && (
                              <span className="ml-1.5 text-[#DC2626] font-semibold inline-flex items-center gap-0.5">
                                <AlertTriangle className="w-3 h-3" /> EXPIRED
                              </span>
                            )}
                          </td>
                          <td className="px-3 py-2 text-right font-mono tabular-nums font-semibold">{formatNumber(b.availableQty)}</td>
                          <td className="px-3 py-2 text-right font-mono tabular-nums text-amber-700">{formatNumber(b.damagedQty)}</td>
                          <td className="px-3 py-2 text-right font-mono tabular-nums">{formatPKR(b.weightedAvgCost)}</td>
                          <td className="px-3 py-2 text-right font-mono tabular-nums font-semibold">{formatPKR(b.stockValue)}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* MODAL 3: NEW VAN LOADING SHEET */}
      {openRunModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-lg border border-slate-200 w-full max-w-2xl max-h-[90vh] overflow-y-auto">
            <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-900">Create Van Loading Sheet & Transfer Stock</h3>
              <button type="button" onClick={() => setOpenRunModal(false)} className="text-slate-400 hover:text-slate-700">
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleCreateRun} className="p-4 space-y-3 text-xs">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Vehicle</label>
                  <select
                    required
                    value={runForm.vehicleId}
                    onChange={(e) => {
                      const v = overview.vehicles.find((vh: any) => vh.id === e.target.value);
                      setRunForm({
                        ...runForm,
                        vehicleId: e.target.value,
                        sourceWarehouseId: v?.defaultSourceWarehouseId || runForm.sourceWarehouseId,
                        driverId: v?.assignedDriverId || '',
                        salesmanId: v?.assignedSalesmanId || '',
                        openingOdometer: String(v?.currentOdometerKm || '0'),
                      });
                    }}
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded"
                  >
                    <option value="">Select Vehicle</option>
                    {overview.vehicles.filter((v: any) => v.status === 'ACTIVE').map((v: any) => (
                      <option key={v.id} value={v.id}>{v.vehicleCode} · {v.registrationNo}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Source Warehouse (Deducted on Load)</label>
                  <select
                    required
                    value={runForm.sourceWarehouseId}
                    onChange={(e) => setRunForm({ ...runForm, sourceWarehouseId: e.target.value })}
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded"
                  >
                    <option value="">Select Source Warehouse</option>
                    {overview.sourceWarehouses.map((w: any) => (
                      <option key={w.id} value={w.id}>{w.code} · {w.name}</option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Run Date</label>
                  <input
                    required
                    type="date"
                    value={runForm.runDate}
                    onChange={(e) => setRunForm({ ...runForm, runDate: e.target.value })}
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Driver</label>
                  <select
                    value={runForm.driverId}
                    onChange={(e) => setRunForm({ ...runForm, driverId: e.target.value })}
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded"
                  >
                    <option value="">Unassigned</option>
                    {overview.employees.map((emp: any) => (
                      <option key={emp.id} value={emp.id}>{emp.fullName}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Salesman</label>
                  <select
                    value={runForm.salesmanId}
                    onChange={(e) => setRunForm({ ...runForm, salesmanId: e.target.value })}
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded"
                  >
                    <option value="">Unassigned</option>
                    {overview.salesmen.map((s: any) => (
                      <option key={s.id} value={s.id}>{s.fullName}</option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="space-y-2 pt-2">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-slate-800">Stock to Load from Warehouse → Van</span>
                  <button
                    type="button"
                    onClick={() => setRunLoadItems([...runLoadItems, { productId: '', unitId: '', qty: '' }])}
                    className="text-xs font-semibold text-[#14532D] hover:underline"
                  >
                    + Add Product
                  </button>
                </div>
                {runLoadItems.map((it, idx) => (
                  <div key={idx} className="grid grid-cols-12 gap-2 items-center">
                    <select
                      value={it.productId}
                      onChange={(e) => {
                        const p = prodMap.get(e.target.value);
                        const next = [...runLoadItems];
                        next[idx] = { ...it, productId: e.target.value, unitId: p?.baseUnitId || '' };
                        setRunLoadItems(next);
                      }}
                      className="col-span-6 px-2.5 py-1.5 border border-slate-300 rounded"
                    >
                      <option value="">Select Product (Optional)</option>
                      {overview.products.map((p: any) => (
                        <option key={p.id} value={p.id}>{p.sku} · {p.name}</option>
                      ))}
                    </select>
                    <select
                      value={it.unitId}
                      onChange={(e) => {
                        const next = [...runLoadItems];
                        next[idx] = { ...it, unitId: e.target.value };
                        setRunLoadItems(next);
                      }}
                      className="col-span-3 px-2 py-1.5 border border-slate-300 rounded"
                    >
                      <option value="">Base Unit</option>
                      {unitsForProduct(it.productId).map((u: any) => (
                        <option key={u.id} value={u.id}>{u.shortCode}</option>
                      ))}
                    </select>
                    <input
                      type="number"
                      step="0.001"
                      min="0"
                      placeholder="Qty"
                      value={it.qty}
                      onChange={(e) => {
                        const next = [...runLoadItems];
                        next[idx] = { ...it, qty: e.target.value };
                        setRunLoadItems(next);
                      }}
                      className="col-span-2 px-2 py-1.5 border border-slate-300 rounded font-mono tabular-nums"
                    />
                    <div className="col-span-1 text-right">
                      {runLoadItems.length > 1 && (
                        <button type="button" onClick={() => setRunLoadItems(runLoadItems.filter((_, i) => i !== idx))} className="text-red-600">
                          <X className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>

              <div className="flex items-center justify-between pt-2">
                <label className="flex items-center gap-1.5 text-slate-700">
                  <input
                    type="checkbox"
                    checked={runForm.autoDispatch}
                    onChange={(e) => setRunForm({ ...runForm, autoDispatch: e.target.checked })}
                  />
                  Auto-Dispatch van immediately after loading
                </label>
                <div className="flex gap-2">
                  <button type="button" onClick={() => setOpenRunModal(false)} className="px-3 py-1.5 border border-slate-300 rounded">
                    Cancel
                  </button>
                  <button type="submit" className="px-4 py-1.5 font-semibold text-white bg-[#14532D] rounded hover:bg-[#0F3F22]">
                    Confirm Load & Transfer
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL 4: ADD STOCK TO EXISTING RUN */}
      {openAddLoadModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-lg border border-slate-200 w-full max-w-lg">
            <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-900">Load Additional Stock to Van</h3>
              <button type="button" onClick={() => setOpenAddLoadModal(false)} className="text-slate-400 hover:text-slate-700">
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleAddLoadToRun} className="p-4 space-y-3 text-xs">
              {addLoadItems.map((it, idx) => (
                <div key={idx} className="grid grid-cols-12 gap-2 items-center">
                  <select
                    required
                    value={it.productId}
                    onChange={(e) => {
                      const p = prodMap.get(e.target.value);
                      const next = [...addLoadItems];
                      next[idx] = { ...it, productId: e.target.value, unitId: p?.baseUnitId || '' };
                      setAddLoadItems(next);
                    }}
                    className="col-span-6 px-2.5 py-1.5 border border-slate-300 rounded"
                  >
                    <option value="">Select Product</option>
                    {overview.products.map((p: any) => (
                      <option key={p.id} value={p.id}>{p.sku} · {p.name}</option>
                    ))}
                  </select>
                  <select
                    value={it.unitId}
                    onChange={(e) => {
                      const next = [...addLoadItems];
                      next[idx] = { ...it, unitId: e.target.value };
                      setAddLoadItems(next);
                    }}
                    className="col-span-3 px-2 py-1.5 border border-slate-300 rounded"
                  >
                    {unitsForProduct(it.productId).map((u: any) => (
                      <option key={u.id} value={u.id}>{u.shortCode}</option>
                    ))}
                  </select>
                  <input
                    required
                    type="number"
                    step="0.001"
                    min="0.001"
                    placeholder="Qty"
                    value={it.qty}
                    onChange={(e) => {
                      const next = [...addLoadItems];
                      next[idx] = { ...it, qty: e.target.value };
                      setAddLoadItems(next);
                    }}
                    className="col-span-3 px-2 py-1.5 border border-slate-300 rounded font-mono tabular-nums"
                  />
                </div>
              ))}
              <div className="flex justify-between pt-2">
                <button
                  type="button"
                  onClick={() => setAddLoadItems([...addLoadItems, { productId: '', unitId: '', qty: '' }])}
                  className="text-xs font-semibold text-[#14532D] hover:underline"
                >
                  + Add Line
                </button>
                <div className="flex gap-2">
                  <button type="button" onClick={() => setOpenAddLoadModal(false)} className="px-3 py-1.5 border border-slate-300 rounded">
                    Cancel
                  </button>
                  <button type="submit" className="px-4 py-1.5 font-semibold text-white bg-[#14532D] rounded">
                    Transfer to Van
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
