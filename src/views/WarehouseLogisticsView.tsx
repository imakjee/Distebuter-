import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowRightLeft,
  Box,
  CheckCircle2,
  ClipboardList,
  Layers,
  MapPin,
  PackageCheck,
  Plus,
  Printer,
  RefreshCw,
  ShieldAlert,
  Truck,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext.tsx';
import { apiFetch } from '../lib/api.ts';
import { formatNumber, formatPKR, formatPKTDate } from '../lib/pk-validators.ts';
import { ColumnDef, DataTable, FeedbackBanner, Modal, PageHeader, StatTile, StatusText } from '../components/ErpUi.tsx';

type LogisticsTab = 'zones_bins' | 'receiving_putaway' | 'pick_pack' | 'loading_dispatch' | 'pod_analytics';

function todayPKT(): string {
  return new Date(Date.now() + 5 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

export function WarehouseLogisticsView() {
  const { can } = useAuth();
  const [activeTab, setActiveTab] = useState<LogisticsTab>('zones_bins');
  const [selectedWarehouseId, setSelectedWarehouseId] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; type: 'success' | 'error' } | null>(null);

  const [data, setData] = useState<any>({
    analytics: {
      totalZones: 0,
      totalBins: 0,
      activeBins: 0,
      totalBinUnits: 0,
      binUtilizationPct: 0,
      pendingPutAwayCount: 0,
      pendingPutAwayQty: 0,
      unputawayReceivingCount: 0,
      activeReservationsCount: 0,
      totalReservedUnits: 0,
      openPickListsCount: 0,
      packedSlipsCount: 0,
      activeLoadingSheetsCount: 0,
      openBackordersCount: 0,
      openBackorderQty: 0,
      totalChallansCount: 0,
      deliveredChallansCount: 0,
      partialShortChallansCount: 0,
      openShortReportsCount: 0,
      orderFulfillmentRatePct: 0,
      onTimeDeliveryRatePct: 0,
      shortDeliveryRatePct: 0,
      nearExpiryBatchCount: 0,
      expiredBlockedBatchCount: 0,
    },
    zones: [],
    bins: [],
    binInventory: [],
    binMovements: [],
    putAwayTasks: [],
    receivingQueue: [],
    pendingPurchaseOrders: [],
    reservations: [],
    pickLists: [],
    pickListItems: [],
    packingSlips: [],
    cartons: [],
    cartonItems: [],
    loadingSheets: [],
    challans: [],
    challanItems: [],
    backorders: [],
    shortDeliveryReports: [],
    warehouseStockBatches: [],
    salesOrders: [],
    salesOrderItems: [],
    salesInvoices: [],
    lookups: {
      branches: [],
      warehouses: [],
      products: [],
      vehicles: [],
      drivers: [],
      routes: [],
      vanRuns: [],
      suppliers: [],
      customers: [],
      distributors: [],
    },
  });

  // Modals
  const [zoneModalOpen, setZoneModalOpen] = useState(false);
  const [binModalOpen, setBinModalOpen] = useState(false);
  const [binTransferModalOpen, setBinTransferModalOpen] = useState(false);
  const [grnModalOpen, setGrnModalOpen] = useState(false);
  const [confirmPutAwayTaskObj, setConfirmPutAwayTaskObj] = useState<any>(null);
  const [pickModalOpen, setPickModalOpen] = useState(false);
  const [confirmPickObj, setConfirmPickObj] = useState<any>(null);
  const [packPickObj, setPackPickObj] = useState<any>(null);
  const [loadingSheetModalOpen, setLoadingSheetModalOpen] = useState(false);
  const [dispatchModalOpen, setDispatchModalOpen] = useState(false);
  const [podChallanObj, setPodChallanObj] = useState<any>(null);
  const [resolveShortObj, setResolveShortObj] = useState<any>(null);
  const [printPreview, setPrintPreview] = useState<{ title: string; subtitle: string; rows: Array<[string, string]>; lines?: Array<{ col1: string; col2: string; col3: string }> } | null>(null);

  // Forms
  const [zoneForm, setZoneForm] = useState({ warehouseId: '', zoneCode: '', name: '', zoneType: 'BULK_STORAGE', temperatureMinC: '', temperatureMaxC: '' });
  const [binForm, setBinForm] = useState({
    warehouseId: '',
    zoneId: '',
    aisleCode: 'A1',
    rackCode: 'R1',
    shelfLevel: 'L1',
    binCode: '',
    binType: 'PALLET',
    maxCapacityQty: 1000,
    maxWeightKg: 1500,
    isPickable: true,
  });
  const [transferForm, setTransferForm] = useState({ fromBinId: '', toBinId: '', productId: '', batchId: '', qtyBaseUnits: 0, notes: '' });
  const [grnForm, setGrnForm] = useState({
    purchaseId: '',
    supplierInvoiceNo: '',
    receivedDate: todayPKT(),
    batchNumber: '',
    expiryDate: '',
    targetBinId: '',
    autoCompletePutAway: false,
  });
  const [putAwayConfirmForm, setPutAwayConfirmForm] = useState({ targetBinId: '', putAwayQty: 0, notes: '' });
  const [pickForm, setPickForm] = useState({
    warehouseId: '',
    sourceType: 'SALES_ORDER' as 'SALES_ORDER' | 'BACKORDER' | 'VAN_RUN' | 'MANUAL',
    salesOrderId: '',
    vanRunId: '',
    pickingStrategy: 'FEFO' as 'FEFO' | 'BATCH_WISE',
    assignedTo: '',
    productId: '',
    batchId: '',
    binId: '',
    requestedBaseQty: 0,
    notes: '',
  });
  const [pickLineInputs, setPickLineInputs] = useState<Record<string, { pickedBaseQty: number; binId: string }>>({});
  const [packForm, setPackForm] = useState({ cartonType: 'MASTER_CARTON', cartonCount: 1, grossWeightKg: 10, sealNumber: '', notes: '' });
  const [loadingForm, setLoadingForm] = useState({
    warehouseId: '',
    scheduledDate: todayPKT(),
    vehicleId: '',
    driverId: '',
    vanRunId: '',
    routeId: '',
    packingSlipIds: [] as string[],
    notes: '',
  });
  const [dispatchForm, setDispatchForm] = useState({
    warehouseId: '',
    salesOrderId: '',
    packingSlipId: '',
    loadingSheetId: '',
    vehicleId: '',
    driverId: '',
    scheduledDeliveryDate: todayPKT(),
    productId: '',
    batchId: '',
    dispatchedQty: 0,
    notes: '',
  });
  const [podForm, setPodForm] = useState({
    podReceiverName: '',
    podReceiverPhone: '',
    podSignatureRef: '',
    podPhotoUrl: '',
    podLatitude: '',
    podLongitude: '',
    podNotes: '',
    shortageReason: '',
    returnShortStockToWarehouse: true,
    items: [] as Array<{ challanItemId: string; productName: string; batchNumber: string; dispatchedQty: number; deliveredQty: number; shortQty: number; shortageReason: string }>,
  });
  const [resolveShortForm, setResolveShortForm] = useState({ resolutionStatus: 'RESOLVED', notes: '' });

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const qs = selectedWarehouseId ? `?warehouseId=${encodeURIComponent(selectedWarehouseId)}` : '';
      const res = await apiFetch(`/api/v1/logistics/overview${qs}`);
      setData(res);
      const firstWh = res.lookups?.warehouses?.[0]?.id || '';
      if (firstWh) {
        setZoneForm((f) => (f.warehouseId ? f : { ...f, warehouseId: firstWh }));
        setBinForm((f) => (f.warehouseId ? f : { ...f, warehouseId: firstWh }));
        setPickForm((f) => (f.warehouseId ? f : { ...f, warehouseId: firstWh }));
        setLoadingForm((f) => (f.warehouseId ? f : { ...f, warehouseId: firstWh }));
        setDispatchForm((f) => (f.warehouseId ? f : { ...f, warehouseId: firstWh }));
      }
    } catch (e: any) {
      setFeedback({ text: e.message || 'Failed to load warehouse & logistics data.', type: 'error' });
    } finally {
      setLoading(false);
    }
  }, [selectedWarehouseId]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  // Lookup maps
  const whMap = useMemo(() => new Map<string, any>((data.lookups?.warehouses || []).map((w: any) => [w.id, w])), [data.lookups]);
  const prodMap = useMemo(() => new Map<string, any>((data.lookups?.products || []).map((p: any) => [p.id, p])), [data.lookups]);
  const zoneMap = useMemo(() => new Map<string, any>((data.zones || []).map((z: any) => [z.id, z])), [data.zones]);
  const binMap = useMemo(() => new Map<string, any>((data.bins || []).map((b: any) => [b.id, b])), [data.bins]);
  const batchMap = useMemo(() => {
    const m = new Map<string, any>();
    for (const b of data.warehouseStockBatches || []) m.set(b.batchId, b);
    return m;
  }, [data.warehouseStockBatches]);
  const soMap = useMemo(() => new Map<string, any>((data.salesOrders || []).map((o: any) => [o.id, o])), [data.salesOrders]);
  const vehMap = useMemo(() => new Map<string, any>((data.lookups?.vehicles || []).map((v: any) => [v.id, v])), [data.lookups]);
  const drvMap = useMemo(() => new Map<string, any>((data.lookups?.drivers || []).map((d: any) => [d.id, d])), [data.lookups]);
  const custMap = useMemo(() => new Map<string, any>((data.lookups?.customers || []).map((c: any) => [c.id, c])), [data.lookups]);
  const distMap = useMemo(() => new Map<string, any>((data.lookups?.distributors || []).map((d: any) => [d.id, d])), [data.lookups]);

  const canCreate = can('logistics', 'create');
  const canEdit = can('logistics', 'edit');
  const canApprove = can('logistics', 'approve');
  const canPrint = can('logistics', 'print');

  const runAction = async (fn: () => Promise<void>, successMessage: string) => {
    setSubmitting(true);
    setFeedback(null);
    try {
      await fn();
      setFeedback({ text: successMessage, type: 'success' });
      await loadData();
    } catch (e: any) {
      setFeedback({ text: e.message || 'Operation failed.', type: 'error' });
    } finally {
      setSubmitting(false);
    }
  };

  // Handlers
  const handleCreateZone = (e: React.FormEvent) => {
    e.preventDefault();
    runAction(async () => {
      await apiFetch('/api/v1/logistics/zones', {
        method: 'POST',
        body: JSON.stringify({
          ...zoneForm,
          temperatureMinC: zoneForm.temperatureMinC ? Number(zoneForm.temperatureMinC) : null,
          temperatureMaxC: zoneForm.temperatureMaxC ? Number(zoneForm.temperatureMaxC) : null,
        }),
      });
      setZoneModalOpen(false);
      setZoneForm((f) => ({ ...f, zoneCode: '', name: '' }));
    }, 'Warehouse zone created.');
  };

  const handleCreateBin = (e: React.FormEvent) => {
    e.preventDefault();
    runAction(async () => {
      await apiFetch('/api/v1/logistics/bins', {
        method: 'POST',
        body: JSON.stringify(binForm),
      });
      setBinModalOpen(false);
      setBinForm((f) => ({ ...f, binCode: '' }));
    }, 'Rack/Bin location created.');
  };

  const handleBinTransfer = (e: React.FormEvent) => {
    e.preventDefault();
    runAction(async () => {
      await apiFetch('/api/v1/logistics/bin-transfers', {
        method: 'POST',
        body: JSON.stringify(transferForm),
      });
      setBinTransferModalOpen(false);
    }, 'Bin-to-bin stock transfer recorded.');
  };

  const handleGrnReceive = (e: React.FormEvent) => {
    e.preventDefault();
    runAction(async () => {
      await apiFetch('/api/v1/logistics/receiving/grn', {
        method: 'POST',
        body: JSON.stringify({
          ...grnForm,
          expiryDate: grnForm.expiryDate || null,
          targetBinId: grnForm.targetBinId || null,
        }),
      });
      setGrnModalOpen(false);
    }, 'Purchase order received and put-away task generated.');
  };

  const handleCreatePutAwayFromQueue = (qItem: any) => {
    runAction(async () => {
      await apiFetch('/api/v1/logistics/put-away-tasks', {
        method: 'POST',
        body: JSON.stringify({
          warehouseId: qItem.warehouseId,
          sourceType: qItem.sourceType,
          goodsReceiptId: qItem.sourceType === 'GRN' ? qItem.sourceId : null,
          returnId: qItem.sourceType === 'RETURN' ? qItem.sourceId : null,
          productId: qItem.productId,
          batchId: qItem.batchId,
          totalReceivedQty: qItem.unassignedQty,
          notes: `Created from ${qItem.sourceNumber}`,
        }),
      });
    }, `Put-away task created for ${qItem.sourceNumber}.`);
  };

  const handleConfirmPutAway = (e: React.FormEvent) => {
    e.preventDefault();
    if (!confirmPutAwayTaskObj) return;
    runAction(async () => {
      await apiFetch(`/api/v1/logistics/put-away-tasks/${confirmPutAwayTaskObj.id}/confirm`, {
        method: 'POST',
        body: JSON.stringify(putAwayConfirmForm),
      });
      setConfirmPutAwayTaskObj(null);
    }, 'Put-away confirmed and bin stock updated.');
  };

  const handleReserveOrder = (orderId: string, approveIfPending = false) => {
    runAction(async () => {
      await apiFetch(`/api/v1/logistics/orders/${orderId}/reserve`, {
        method: 'POST',
        body: JSON.stringify({ approveIfPending }),
      });
    }, 'Order stock reserved using FEFO non-expired batches.');
  };

  const handleReleaseReservation = (orderId: string) => {
    runAction(async () => {
      await apiFetch(`/api/v1/logistics/orders/${orderId}/release-reservation`, { method: 'POST' });
    }, 'Order stock reservation released.');
  };

  const handleCreatePickList = (e: React.FormEvent) => {
    e.preventDefault();
    runAction(async () => {
      const payload: any = {
        warehouseId: pickForm.warehouseId,
        sourceType: pickForm.sourceType,
        salesOrderId: pickForm.salesOrderId || null,
        vanRunId: pickForm.vanRunId || null,
        pickingStrategy: pickForm.pickingStrategy,
        assignedTo: pickForm.assignedTo || null,
        notes: pickForm.notes || null,
      };
      if (pickForm.pickingStrategy === 'BATCH_WISE' || pickForm.sourceType === 'MANUAL' || pickForm.sourceType === 'VAN_RUN') {
        if (pickForm.productId && Number(pickForm.requestedBaseQty) > 0) {
          payload.items = [
            {
              productId: pickForm.productId,
              batchId: pickForm.batchId || null,
              binId: pickForm.binId || null,
              requestedBaseQty: Number(pickForm.requestedBaseQty),
            },
          ];
        }
      }
      await apiFetch('/api/v1/logistics/pick-lists', { method: 'POST', body: JSON.stringify(payload) });
      setPickModalOpen(false);
    }, 'Pick list generated.');
  };

  const openConfirmPick = (pl: any) => {
    const lines = (data.pickListItems || []).filter((i: any) => i.pickListId === pl.id);
    const map: Record<string, { pickedBaseQty: number; binId: string }> = {};
    for (const l of lines) {
      map[l.id] = { pickedBaseQty: Number(l.requestedBaseQty), binId: l.binId || '' };
    }
    setPickLineInputs(map);
    setConfirmPickObj(pl);
  };

  const handleConfirmPick = (e: React.FormEvent) => {
    e.preventDefault();
    if (!confirmPickObj) return;
    runAction(async () => {
      const lines = (data.pickListItems || []).filter((i: any) => i.pickListId === confirmPickObj.id);
      await apiFetch(`/api/v1/logistics/pick-lists/${confirmPickObj.id}/confirm-pick`, {
        method: 'POST',
        body: JSON.stringify({
          items: lines.map((l: any) => ({
            pickListItemId: l.id,
            pickedBaseQty: Number(pickLineInputs[l.id]?.pickedBaseQty ?? l.requestedBaseQty),
            binId: pickLineInputs[l.id]?.binId || null,
          })),
        }),
      });
      setConfirmPickObj(null);
    }, 'Pick list confirmed.');
  };

  const handlePackPickList = (e: React.FormEvent) => {
    e.preventDefault();
    if (!packPickObj) return;
    runAction(async () => {
      await apiFetch('/api/v1/logistics/packing-slips', {
        method: 'POST',
        body: JSON.stringify({
          pickListId: packPickObj.id,
          ...packForm,
        }),
      });
      setPackPickObj(null);
    }, 'Items packed and carton barcodes generated.');
  };

  const handleCreateLoadingSheet = (e: React.FormEvent) => {
    e.preventDefault();
    runAction(async () => {
      await apiFetch('/api/v1/logistics/loading-sheets', {
        method: 'POST',
        body: JSON.stringify({
          ...loadingForm,
          vehicleId: loadingForm.vehicleId || null,
          driverId: loadingForm.driverId || null,
          vanRunId: loadingForm.vanRunId || null,
          routeId: loadingForm.routeId || null,
        }),
      });
      setLoadingSheetModalOpen(false);
    }, 'Loading sheet created and vehicle assigned.');
  };

  const handleDispatchShipment = (e: React.FormEvent) => {
    e.preventDefault();
    runAction(async () => {
      const payload: any = {
        warehouseId: dispatchForm.warehouseId,
        salesOrderId: dispatchForm.salesOrderId || null,
        packingSlipId: dispatchForm.packingSlipId || null,
        loadingSheetId: dispatchForm.loadingSheetId || null,
        vehicleId: dispatchForm.vehicleId || null,
        driverId: dispatchForm.driverId || null,
        scheduledDeliveryDate: dispatchForm.scheduledDeliveryDate || null,
        notes: dispatchForm.notes || null,
      };
      if (!dispatchForm.packingSlipId && dispatchForm.productId && dispatchForm.batchId && Number(dispatchForm.dispatchedQty) > 0) {
        const orderLines = (data.salesOrderItems || []).filter((si: any) => si.salesOrderId === dispatchForm.salesOrderId);
        const matchedSoLine = orderLines.find((si: any) => si.productId === dispatchForm.productId);
        payload.items = [
          {
            salesOrderItemId: matchedSoLine?.id || null,
            productId: dispatchForm.productId,
            batchId: dispatchForm.batchId,
            dispatchedQty: Number(dispatchForm.dispatchedQty),
          },
        ];
      }
      await apiFetch('/api/v1/logistics/dispatch', { method: 'POST', body: JSON.stringify(payload) });
      setDispatchModalOpen(false);
    }, 'Shipment dispatched and delivery challan generated.');
  };

  const openPodModal = (challan: any) => {
    const items = (data.challanItems || []).filter((ci: any) => ci.deliveryChallanId === challan.id);
    setPodForm({
      podReceiverName: '',
      podReceiverPhone: '',
      podSignatureRef: `SIG-${challan.challanNumber}`,
      podPhotoUrl: '',
      podLatitude: '',
      podLongitude: '',
      podNotes: '',
      shortageReason: '',
      returnShortStockToWarehouse: true,
      items: items.map((ci: any) => ({
        challanItemId: ci.id,
        productName: prodMap.get(ci.productId)?.name || 'Product',
        batchNumber: batchMap.get(ci.batchId)?.batchNumber || 'Batch',
        dispatchedQty: Number(ci.dispatchedQty || 0),
        deliveredQty: Number(ci.dispatchedQty || 0),
        shortQty: 0,
        shortageReason: '',
      })),
    });
    setPodChallanObj(challan);
  };

  const handleConfirmPOD = (e: React.FormEvent) => {
    e.preventDefault();
    if (!podChallanObj) return;
    runAction(async () => {
      await apiFetch(`/api/v1/logistics/challans/${podChallanObj.id}/deliver`, {
        method: 'POST',
        body: JSON.stringify({
          podReceiverName: podForm.podReceiverName,
          podReceiverPhone: podForm.podReceiverPhone || null,
          podSignatureRef: podForm.podSignatureRef || null,
          podPhotoUrl: podForm.podPhotoUrl || null,
          podLatitude: podForm.podLatitude ? Number(podForm.podLatitude) : null,
          podLongitude: podForm.podLongitude ? Number(podForm.podLongitude) : null,
          podNotes: podForm.podNotes || null,
          shortageReason: podForm.shortageReason || null,
          returnShortStockToWarehouse: podForm.returnShortStockToWarehouse,
          items: podForm.items.map((it) => ({
            challanItemId: it.challanItemId,
            deliveredQty: Number(it.deliveredQty),
            shortQty: Number(it.shortQty),
            shortageReason: it.shortageReason || null,
          })),
        }),
      });
      setPodChallanObj(null);
    }, 'Delivery confirmed and Proof of Delivery (POD) recorded.');
  };

  const handleResolveShortReport = (e: React.FormEvent) => {
    e.preventDefault();
    if (!resolveShortObj) return;
    runAction(async () => {
      await apiFetch(`/api/v1/logistics/short-delivery-reports/${resolveShortObj.id}/resolve`, {
        method: 'PATCH',
        body: JSON.stringify(resolveShortForm),
      });
      setResolveShortObj(null);
    }, 'Short delivery report updated.');
  };

  // Columns definitions
  const zoneCols: ColumnDef<any>[] = [
    { key: 'code', header: 'Zone Code', render: (r) => <span className="font-mono-num font-semibold text-slate-900">{r.zoneCode}</span> },
    { key: 'name', header: 'Zone Name', render: (r) => <span className="text-slate-900">{r.name}</span> },
    { key: 'wh', header: 'Warehouse', render: (r) => <span>{whMap.get(r.warehouseId)?.name || '—'}</span> },
    { key: 'type', header: 'Zone Type', render: (r) => <span className="text-slate-700">{String(r.zoneType).replace(/_/g, ' ')}</span> },
    {
      key: 'temp',
      header: 'Temp Range (°C)',
      align: 'right',
      render: (r) => (r.temperatureMinC || r.temperatureMaxC ? `${r.temperatureMinC ?? '—'} to ${r.temperatureMaxC ?? '—'}` : 'Ambient'),
    },
    { key: 'status', header: 'Status', render: (r) => <StatusText status={r.isActive ? 'ACTIVE' : 'INACTIVE'} /> },
  ];

  const binCols: ColumnDef<any>[] = [
    { key: 'binCode', header: 'Bin Code', render: (r) => <span className="font-mono-num font-semibold text-slate-900">{r.binCode}</span> },
    { key: 'loc', header: 'Zone / Aisle-Rack-Shelf', render: (r) => <span>{r.zoneCode} · {r.aisleCode}-{r.rackCode}-{r.shelfLevel}</span> },
    { key: 'barcode', header: 'Barcode', render: (r) => <span className="font-mono-num text-slate-600">{r.locationBarcode || '—'}</span> },
    { key: 'type', header: 'Type', render: (r) => <span>{r.binType}</span> },
    { key: 'occ', header: 'Occupied / Cap', align: 'right', render: (r) => `${formatNumber(r.occupiedQty)} / ${formatNumber(r.maxCapacityQty)}` },
    { key: 'util', header: 'Util %', align: 'right', render: (r) => <span className="font-semibold">{r.utilizationPct}%</span> },
    { key: 'pick', header: 'Pickable', render: (r) => <span>{r.isPickable ? 'Yes' : 'Hold/No'}</span> },
  ];

  const binInvCols: ColumnDef<any>[] = [
    { key: 'bin', header: 'Bin', render: (r) => <span className="font-mono-num font-semibold">{r.binCode} ({r.zoneCode})</span> },
    { key: 'prod', header: 'Product', render: (r) => <span>{r.sku} · {r.productName}</span> },
    { key: 'batch', header: 'Batch #', render: (r) => <span className="font-mono-num">{r.batchNumber}</span> },
    { key: 'exp', header: 'Expiry', render: (r) => <span className={r.isExpired ? 'text-red-700 font-semibold' : ''}>{r.expiryDate ? formatPKTDate(r.expiryDate) : 'No Expiry'}{r.isExpired ? ' (EXPIRED)' : ''}</span> },
    { key: 'qty', header: 'Qty', align: 'right', render: (r) => formatNumber(r.qtyBaseUnits, 2) },
    { key: 'res', header: 'Reserved', align: 'right', render: (r) => formatNumber(r.reservedQtyBaseUnits, 2) },
  ];

  const putAwayCols: ColumnDef<any>[] = [
    { key: 'num', header: 'Task #', render: (r) => <span className="font-mono-num font-semibold">{r.taskNumber}</span> },
    { key: 'src', header: 'Source', render: (r) => <span>{r.sourceType}</span> },
    { key: 'prod', header: 'Product', render: (r) => <span>{prodMap.get(r.productId)?.name || 'Product'}</span> },
    { key: 'batch', header: 'Batch', render: (r) => <span className="font-mono-num">{batchMap.get(r.batchId)?.batchNumber || '—'}</span> },
    { key: 'rec', header: 'Received', align: 'right', render: (r) => formatNumber(r.totalReceivedQty, 2) },
    { key: 'pa', header: 'Put Away', align: 'right', render: (r) => formatNumber(r.putAwayQty, 2) },
    { key: 'pend', header: 'Pending', align: 'right', render: (r) => <span className="font-semibold">{formatNumber(r.pendingQty, 2)}</span> },
    { key: 'status', header: 'Status', render: (r) => <StatusText status={r.status} /> },
    {
      key: 'act',
      header: 'Action',
      align: 'right',
      render: (r) =>
        canCreate && ['PENDING', 'PARTIAL'].includes(r.status) ? (
          <button
            type="button"
            onClick={() => {
              setConfirmPutAwayTaskObj(r);
              setPutAwayConfirmForm({
                targetBinId: r.targetBinId || (data.bins.find((b: any) => b.warehouseId === r.warehouseId)?.id || ''),
                putAwayQty: Number(r.pendingQty),
                notes: '',
              });
            }}
            className="px-2.5 py-1 text-xs font-medium bg-[#14532D] text-white rounded hover:bg-[#0F3F22] whitespace-nowrap"
          >
            Put Away
          </button>
        ) : (
          <span className="text-slate-400">{r.targetBinId ? binMap.get(r.targetBinId)?.binCode || 'Done' : '—'}</span>
        ),
    },
  ];

  const pickListCols: ColumnDef<any>[] = [
    { key: 'num', header: 'Pick #', render: (r) => <span className="font-mono-num font-semibold">{r.pickNumber}</span> },
    { key: 'src', header: 'Source', render: (r) => <span>{r.sourceType}{r.salesOrderId ? ` (${soMap.get(r.salesOrderId)?.orderNumber || ''})` : ''}</span> },
    { key: 'strat', header: 'Strategy', render: (r) => <span className="font-semibold text-slate-800">{r.pickingStrategy}</span> },
    { key: 'wh', header: 'Warehouse', render: (r) => <span>{whMap.get(r.warehouseId)?.name || '—'}</span> },
    { key: 'status', header: 'Status', render: (r) => <StatusText status={r.status} /> },
    {
      key: 'act',
      header: 'Actions',
      align: 'right',
      render: (r) => (
        <div className="inline-flex items-center gap-1.5">
          {canPrint && (
            <button
              type="button"
              onClick={() => {
                const lines = (data.pickListItems || []).filter((i: any) => i.pickListId === r.id);
                setPrintPreview({
                  title: `Pick List ${r.pickNumber}`,
                  subtitle: `${whMap.get(r.warehouseId)?.name || ''} · Strategy: ${r.pickingStrategy} · Status: ${r.status}`,
                  rows: [
                    ['Source Type', r.sourceType],
                    ['Sales Order', r.salesOrderId ? soMap.get(r.salesOrderId)?.orderNumber || '—' : '—'],
                    ['Created', formatPKTDate(r.createdAt)],
                  ],
                  lines: lines.map((l: any) => ({
                    col1: `${prodMap.get(l.productId)?.name || 'Product'} (Batch: ${batchMap.get(l.batchId)?.batchNumber || '—'})`,
                    col2: l.binId ? `Bin: ${binMap.get(l.binId)?.binCode || '—'}` : 'Floor/General',
                    col3: `Req: ${formatNumber(l.requestedBaseQty, 2)} | Picked: ${formatNumber(l.pickedBaseQty, 2)}`,
                  })),
                });
              }}
              className="px-2 py-1 text-xs border border-slate-300 rounded hover:bg-slate-50"
            >
              Print
            </button>
          )}
          {canCreate && ['DRAFT', 'IN_PROGRESS'].includes(r.status) && (
            <button
              type="button"
              onClick={() => openConfirmPick(r)}
              className="px-2.5 py-1 text-xs font-medium bg-[#14532D] text-white rounded hover:bg-[#0F3F22] whitespace-nowrap"
            >
              Confirm Pick
            </button>
          )}
          {canCreate && ['PICKED', 'PARTIAL_PICKED'].includes(r.status) && (
            <button
              type="button"
              onClick={() => {
                setPackPickObj(r);
                setPackForm({ cartonType: 'MASTER_CARTON', cartonCount: 1, grossWeightKg: 12, sealNumber: '', notes: '' });
              }}
              className="px-2.5 py-1 text-xs font-medium bg-[#059669] text-white rounded hover:bg-[#047857] whitespace-nowrap"
            >
              Pack Cartons
            </button>
          )}
        </div>
      ),
    },
  ];

  const challanCols: ColumnDef<any>[] = [
    { key: 'num', header: 'Challan #', render: (r) => <span className="font-mono-num font-semibold">{r.challanNumber}</span> },
    { key: 'so', header: 'Sales Order', render: (r) => <span>{r.salesOrderId ? soMap.get(r.salesOrderId)?.orderNumber || '—' : 'Direct/Invoice'}</span> },
    { key: 'veh', header: 'Vehicle / Driver', render: (r) => <span>{r.vehicleNo || '—'} · {r.driverName || '—'}</span> },
    { key: 'sched', header: 'Scheduled', render: (r) => <span>{r.scheduledDeliveryDate ? formatPKTDate(r.scheduledDeliveryDate) : '—'}</span> },
    { key: 'qty', header: 'Disp / Deliv / Short', align: 'right', render: (r) => `${formatNumber(r.dispatchedQtyTotal, 2)} / ${formatNumber(r.deliveredQtyTotal, 2)} / ${formatNumber(r.shortQtyTotal, 2)}` },
    { key: 'status', header: 'Status', render: (r) => <StatusText status={r.status} /> },
    {
      key: 'act',
      header: 'Actions',
      align: 'right',
      render: (r) => (
        <div className="inline-flex items-center gap-1.5">
          {canPrint && (
            <button
              type="button"
              onClick={() => {
                const lines = (data.challanItems || []).filter((ci: any) => ci.deliveryChallanId === r.id);
                setPrintPreview({
                  title: `Delivery Challan ${r.challanNumber}`,
                  subtitle: `Status: ${r.status} · Vehicle: ${r.vehicleNo || 'N/A'} · Driver: ${r.driverName || 'N/A'}`,
                  rows: [
                    ['Dispatched At', formatPKTDate(r.dispatchAt)],
                    ['Scheduled Delivery', r.scheduledDeliveryDate ? formatPKTDate(r.scheduledDeliveryDate) : '—'],
                    ['POD Receiver', r.podReceiverName || 'Pending POD'],
                    ['POD Signature Ref', r.podSignatureRef || '—'],
                  ],
                  lines: lines.map((l: any) => ({
                    col1: `${prodMap.get(l.productId)?.name || 'Product'} (Batch: ${batchMap.get(l.batchId)?.batchNumber || '—'})`,
                    col2: `Disp: ${formatNumber(l.dispatchedQty, 2)}`,
                    col3: `Deliv: ${formatNumber(l.deliveredQty, 2)} | Short: ${formatNumber(l.shortQty, 2)}`,
                  })),
                });
              }}
              className="px-2 py-1 text-xs border border-slate-300 rounded hover:bg-slate-50"
            >
              Print
            </button>
          )}
          {canCreate && ['DISPATCHED', 'IN_TRANSIT'].includes(r.status) && (
            <button
              type="button"
              onClick={() => openPodModal(r)}
              className="px-2.5 py-1 text-xs font-medium bg-[#14532D] text-white rounded hover:bg-[#0F3F22] whitespace-nowrap"
            >
              Confirm POD
            </button>
          )}
        </div>
      ),
    },
  ];

  const a = data.analytics || {};

  return (
    <div className="space-y-5">
      <PageHeader
        title="Warehouse & Logistics Management"
        subtitle="Zones, rack/bin inventory, receiving & put-away, FEFO/batch picking, carton packing, loading sheets, dispatch, backorders & POD"
        exportData={data.challans}
        exportFilename="delivery-challans-logistics"
        onPrint={canPrint}
        primaryAction={
          canCreate
            ? {
                label: '+ New Dispatch',
                onClick: () => setDispatchModalOpen(true),
              }
            : undefined
        }
      />

      <FeedbackBanner message={feedback?.text || null} type={feedback?.type || 'success'} onDismiss={() => setFeedback(null)} />

      {/* Filter & Quick Toolbar */}
      <div className="bg-white border border-slate-200 rounded-lg p-3 flex flex-wrap items-center justify-between gap-3 no-print">
        <div className="flex flex-wrap items-center gap-2">
          <label className="text-xs font-medium text-slate-600">Warehouse Filter:</label>
          <select
            value={selectedWarehouseId}
            onChange={(e) => setSelectedWarehouseId(e.target.value)}
            className="px-2.5 py-1.5 text-xs bg-white border border-slate-300 rounded-md text-slate-800"
          >
            <option value="">All Accessible Warehouses</option>
            {(data.lookups?.warehouses || []).map((w: any) => (
              <option key={w.id} value={w.id}>
                {w.code} · {w.name}
              </option>
            ))}
          </select>
        </div>

        <button
          type="button"
          onClick={loadData}
          disabled={loading}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      </div>

      {/* 4 KPI Tiles */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <StatTile
          label="Bin Capacity Utilization"
          value={`${a.binUtilizationPct || 0}%`}
          meta={`${formatNumber(a.totalBinUnits)} units across ${a.activeBins || 0} active bins`}
          tone="emerald"
        />
        <StatTile
          label="Receiving & Put-Away"
          value={`${a.pendingPutAwayCount || 0} Tasks`}
          meta={`${formatNumber(a.pendingPutAwayQty)} units pending · ${a.unputawayReceivingCount || 0} unassigned lines`}
          tone={a.pendingPutAwayCount > 0 ? 'amber' : 'neutral'}
        />
        <StatTile
          label="Fulfillment & Pick/Pack"
          value={`${a.orderFulfillmentRatePct || 0}%`}
          meta={`${a.openPickListsCount || 0} open picks · ${a.packedSlipsCount || 0} packed · ${formatNumber(a.totalReservedUnits)} reserved`}
          tone="emerald"
        />
        <StatTile
          label="Delivery POD & Backorders"
          value={`${a.onTimeDeliveryRatePct || 0}%`}
          meta={`${a.openBackordersCount || 0} backorders · ${a.openShortReportsCount || 0} short alerts · ${a.expiredBlockedBatchCount || 0} expired blocked`}
          tone={a.openShortReportsCount > 0 || a.expiredBlockedBatchCount > 0 ? 'crimson' : 'neutral'}
        />
      </div>

      {/* Tab Navigation */}
      <div className="border-b border-slate-200 flex items-center gap-1 overflow-x-auto no-print">
        {[
          { id: 'zones_bins', label: 'Zones, Racks & Bins', icon: MapPin },
          { id: 'receiving_putaway', label: 'Receiving & Put-Away', icon: Layers },
          { id: 'pick_pack', label: 'Reserve, Pick & Pack', icon: ClipboardList },
          { id: 'loading_dispatch', label: 'Loading, Dispatch & Backorders', icon: Truck },
          { id: 'pod_analytics', label: 'Delivery POD & Analytics', icon: PackageCheck },
        ].map((t) => {
          const Icon = t.icon;
          const active = activeTab === t.id;
          return (
            <button
              key={t.id}
              type="button"
              onClick={() => setActiveTab(t.id as LogisticsTab)}
              className={`inline-flex items-center gap-1.5 px-3.5 py-2.5 text-xs font-medium border-b-2 whitespace-nowrap shrink-0 transition-colors ${
                active ? 'border-[#14532D] text-[#14532D]' : 'border-transparent text-slate-600 hover:text-slate-900'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              {t.label}
            </button>
          );
        })}
      </div>

      {/* TAB 1: ZONES, RACKS & BINS */}
      {activeTab === 'zones_bins' && (
        <div className="space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-slate-900">Warehouse Zones & Rack/Bin Layout</h2>
            {canCreate && (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => setZoneModalOpen(true)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-[#14532D] rounded-md hover:bg-[#0F3F22]"
                >
                  <Plus className="w-3.5 h-3.5" /> New Zone
                </button>
                <button
                  type="button"
                  onClick={() => setBinModalOpen(true)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-[#059669] rounded-md hover:bg-[#047857]"
                >
                  <Plus className="w-3.5 h-3.5" /> New Rack/Bin
                </button>
                {canEdit && (
                  <button
                    type="button"
                    onClick={() => setBinTransferModalOpen(true)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50"
                  >
                    <ArrowRightLeft className="w-3.5 h-3.5" /> Bin Transfer
                  </button>
                )}
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div>
              <h3 className="text-xs font-semibold text-slate-600 mb-2">Warehouse Zones</h3>
              <DataTable rows={data.zones} columns={zoneCols} pageSize={6} emptyMessage="No warehouse zones defined yet." />
            </div>
            <div>
              <h3 className="text-xs font-semibold text-slate-600 mb-2">Rack & Bin Locations</h3>
              <DataTable
                rows={data.bins}
                columns={binCols}
                pageSize={6}
                searchPlaceholder="Search bin code or rack..."
                searchFilter={(r, q) =>
                  `${r.binCode} ${r.rackCode} ${r.zoneCode} ${r.locationBarcode}`.toLowerCase().includes(q)
                }
                emptyMessage="No rack or bin locations configured yet."
              />
            </div>
          </div>

          <div>
            <h3 className="text-xs font-semibold text-slate-600 mb-2">Batch-Level Bin Inventory</h3>
            <DataTable
              rows={data.binInventory}
              columns={binInvCols}
              pageSize={8}
              searchPlaceholder="Search bin, product, or batch..."
              searchFilter={(r, q) => `${r.binCode} ${r.productName} ${r.batchNumber}`.toLowerCase().includes(q)}
              emptyMessage="No bin stock recorded yet. Receive and put away stock to populate bins."
            />
          </div>
        </div>
      )}

      {/* TAB 2: RECEIVING & PUT-AWAY */}
      {activeTab === 'receiving_putaway' && (
        <div className="space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-slate-900">Inbound Goods Receiving & Put-Away Tasks</h2>
            {canCreate && (
              <button
                type="button"
                onClick={() => {
                  const firstPo = data.pendingPurchaseOrders?.[0];
                  setGrnForm({
                    purchaseId: firstPo?.id || '',
                    supplierInvoiceNo: '',
                    receivedDate: todayPKT(),
                    batchNumber: `B-${Date.now().toString().slice(-5)}`,
                    expiryDate: '',
                    targetBinId: data.bins?.[0]?.id || '',
                    autoCompletePutAway: false,
                  });
                  setGrnModalOpen(true);
                }}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-[#14532D] rounded-md hover:bg-[#0F3F22]"
              >
                <Plus className="w-3.5 h-3.5" /> Receive Purchase Order (GRN)
              </button>
            )}
          </div>

          <div>
            <h3 className="text-xs font-semibold text-slate-600 mb-2">
              Unassigned Inbound Receiving Queue (GRNs & Approved Returns awaiting Put-Away Task)
            </h3>
            <DataTable<any>
              rows={data.receivingQueue}
              pageSize={5}
              emptyMessage="All received GRNs and approved returns already have put-away tasks."
              columns={[
                { key: 'src', header: 'Source', render: (r) => <span className="font-mono-num font-semibold">{r.sourceType} · {r.sourceNumber}</span> },
                { key: 'prod', header: 'Product', render: (r) => <span>{r.productName}</span> },
                { key: 'batch', header: 'Batch #', render: (r) => <span className="font-mono-num">{r.batchNumber}</span> },
                { key: 'qty', header: 'Unassigned Qty', align: 'right', render: (r) => formatNumber(r.unassignedQty, 2) },
                {
                  key: 'act',
                  header: 'Action',
                  align: 'right',
                  render: (r) =>
                    canCreate ? (
                      <button
                        type="button"
                        disabled={submitting}
                        onClick={() => handleCreatePutAwayFromQueue(r)}
                        className="px-2.5 py-1 text-xs font-medium bg-[#059669] text-white rounded hover:bg-[#047857]"
                      >
                        Create Put-Away Task
                      </button>
                    ) : (
                      <span>—</span>
                    ),
                },
              ]}
            />
          </div>

          <div>
            <h3 className="text-xs font-semibold text-slate-600 mb-2">Put-Away Tasks</h3>
            <DataTable
              rows={data.putAwayTasks}
              columns={putAwayCols}
              pageSize={8}
              searchPlaceholder="Search task # or status..."
              searchFilter={(r, q) => `${r.taskNumber} ${r.sourceType} ${r.status}`.toLowerCase().includes(q)}
              emptyMessage="No put-away tasks found."
            />
          </div>
        </div>
      )}

      {/* TAB 3: RESERVATIONS, PICKING & PACKING */}
      {activeTab === 'pick_pack' && (
        <div className="space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-slate-900">Order Stock Reservations, FEFO/Batch Picking & Carton Packing</h2>
            {canCreate && (
              <button
                type="button"
                onClick={() => setPickModalOpen(true)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-[#14532D] rounded-md hover:bg-[#0F3F22]"
              >
                <Plus className="w-3.5 h-3.5" /> New Pick List (FEFO / Batch)
              </button>
            )}
          </div>

          <div>
            <h3 className="text-xs font-semibold text-slate-600 mb-2">Sales Orders Ready for Reservation & Picking</h3>
            <DataTable<any>
              rows={(data.salesOrders || []).filter((o: any) => ['PENDING_APPROVAL', 'APPROVED', 'PARTIALLY_DISPATCHED'].includes(o.status))}
              pageSize={6}
              emptyMessage="No open sales orders pending reservation or picking."
              columns={[
                { key: 'num', header: 'Order #', render: (r) => <span className="font-mono-num font-semibold">{r.orderNumber}</span> },
                {
                  key: 'party',
                  header: 'Customer / Distributor',
                  render: (r) => <span>{r.distributorId ? distMap.get(r.distributorId)?.businessName : custMap.get(r.customerId)?.shopName || '—'}</span>,
                },
                { key: 'wh', header: 'Warehouse', render: (r) => <span>{whMap.get(r.warehouseId)?.name || '—'}</span> },
                { key: 'net', header: 'Order Total', align: 'right', render: (r) => formatPKR(r.netTotal) },
                { key: 'status', header: 'Status', render: (r) => <StatusText status={r.status} /> },
                {
                  key: 'act',
                  header: 'Logistics Actions',
                  align: 'right',
                  render: (r) => (
                    <div className="inline-flex items-center gap-1.5">
                      {canApprove && r.status === 'PENDING_APPROVAL' && (
                        <button
                          type="button"
                          disabled={submitting}
                          onClick={() => handleReserveOrder(r.id, true)}
                          className="px-2.5 py-1 text-xs font-medium bg-[#14532D] text-white rounded hover:bg-[#0F3F22] whitespace-nowrap"
                        >
                          Approve & Reserve
                        </button>
                      )}
                      {canApprove && r.status === 'APPROVED' && (
                        <>
                          <button
                            type="button"
                            disabled={submitting}
                            onClick={() => handleReserveOrder(r.id, false)}
                            className="px-2.5 py-1 text-xs font-medium bg-[#059669] text-white rounded hover:bg-[#047857] whitespace-nowrap"
                          >
                            Reserve FEFO
                          </button>
                          <button
                            type="button"
                            disabled={submitting}
                            onClick={() => handleReleaseReservation(r.id)}
                            className="px-2 py-1 text-xs border border-slate-300 rounded hover:bg-slate-50 whitespace-nowrap"
                          >
                            Release
                          </button>
                        </>
                      )}
                      {canCreate && ['APPROVED', 'PARTIALLY_DISPATCHED'].includes(r.status) && (
                        <button
                          type="button"
                          onClick={() => {
                            setPickForm((f) => ({
                              ...f,
                              warehouseId: r.warehouseId,
                              sourceType: 'SALES_ORDER',
                              salesOrderId: r.id,
                              pickingStrategy: 'FEFO',
                            }));
                            setPickModalOpen(true);
                          }}
                          className="px-2.5 py-1 text-xs font-medium border border-[#14532D] text-[#14532D] rounded hover:bg-emerald-50 whitespace-nowrap"
                        >
                          Pick
                        </button>
                      )}
                    </div>
                  ),
                },
              ]}
            />
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div>
              <h3 className="text-xs font-semibold text-slate-600 mb-2">Pick Lists</h3>
              <DataTable rows={data.pickLists} columns={pickListCols} pageSize={6} emptyMessage="No pick lists generated yet." />
            </div>
            <div>
              <h3 className="text-xs font-semibold text-slate-600 mb-2">Packing Slips & Carton Registry</h3>
              <DataTable<any>
                rows={data.cartons}
                pageSize={6}
                emptyMessage="No cartons packed yet."
                columns={[
                  { key: 'code', header: 'Carton Code', render: (r) => <span className="font-mono-num font-semibold">{r.cartonCode}</span> },
                  { key: 'bar', header: 'Barcode Tag', render: (r) => <span className="font-mono-num text-slate-700">{r.barcodeTag}</span> },
                  { key: 'type', header: 'Type', render: (r) => <span>{r.cartonType}</span> },
                  { key: 'wt', header: 'Weight (kg)', align: 'right', render: (r) => formatNumber(r.grossWeightKg, 2) },
                  { key: 'status', header: 'Status', render: (r) => <StatusText status={r.status} /> },
                ]}
              />
            </div>
          </div>
        </div>
      )}

      {/* TAB 4: LOADING, DISPATCH & BACKORDERS */}
      {activeTab === 'loading_dispatch' && (
        <div className="space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-slate-900">Loading Sheets, Dispatch Management & Backorders</h2>
            {canCreate && (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => setLoadingSheetModalOpen(true)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50"
                >
                  <Plus className="w-3.5 h-3.5" /> New Loading Sheet
                </button>
                <button
                  type="button"
                  onClick={() => setDispatchModalOpen(true)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-[#14532D] rounded-md hover:bg-[#0F3F22]"
                >
                  <Truck className="w-3.5 h-3.5" /> Dispatch Shipment
                </button>
              </div>
            )}
          </div>

          <div>
            <h3 className="text-xs font-semibold text-slate-600 mb-2">Loading Sheets (Vehicle, Driver & Scheduled Delivery)</h3>
            <DataTable<any>
              rows={data.loadingSheets}
              pageSize={6}
              emptyMessage="No loading sheets created yet."
              columns={[
                { key: 'num', header: 'Loading #', render: (r) => <span className="font-mono-num font-semibold">{r.loadingNumber}</span> },
                { key: 'sched', header: 'Scheduled Date', render: (r) => <span>{formatPKTDate(r.scheduledDate)}</span> },
                { key: 'veh', header: 'Vehicle / Driver', render: (r) => <span>{r.vehicleNo || '—'} · {r.driverName || '—'}</span> },
                { key: 'wt', header: 'Cartons / Weight', align: 'right', render: (r) => `${r.totalCartons} ctns · ${formatNumber(r.totalWeightKg, 2)} kg` },
                { key: 'status', header: 'Status', render: (r) => <StatusText status={r.status} /> },
                {
                  key: 'act',
                  header: 'Actions',
                  align: 'right',
                  render: (r) =>
                    canPrint ? (
                      <button
                        type="button"
                        onClick={() =>
                          setPrintPreview({
                            title: `Loading Sheet ${r.loadingNumber}`,
                            subtitle: `Scheduled: ${formatPKTDate(r.scheduledDate)} · Vehicle: ${r.vehicleNo || '—'} · Driver: ${r.driverName || '—'}`,
                            rows: [
                              ['Warehouse', whMap.get(r.warehouseId)?.name || '—'],
                              ['Total Cartons', String(r.totalCartons)],
                              ['Total Weight (kg)', String(r.totalWeightKg)],
                              ['Status', r.status],
                            ],
                          })
                        }
                        className="px-2 py-1 text-xs border border-slate-300 rounded hover:bg-slate-50"
                      >
                        Print Sheet
                      </button>
                    ) : (
                      <span>—</span>
                    ),
                },
              ]}
            />
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div>
              <h3 className="text-xs font-semibold text-slate-600 mb-2">Backorders (Partial Dispatch Pending Quantities)</h3>
              <DataTable<any>
                rows={data.backorders}
                pageSize={6}
                emptyMessage="No backorders outstanding."
                columns={[
                  { key: 'num', header: 'Backorder #', render: (r) => <span className="font-mono-num font-semibold">{r.backorderNumber}</span> },
                  { key: 'so', header: 'Order', render: (r) => <span>{soMap.get(r.salesOrderId)?.orderNumber || '—'}</span> },
                  { key: 'prod', header: 'Product', render: (r) => <span>{prodMap.get(r.productId)?.name || '—'}</span> },
                  { key: 'pend', header: 'Pending / Ordered', align: 'right', render: (r) => `${formatNumber(r.pendingQty, 2)} / ${formatNumber(r.orderedQty, 2)}` },
                  { key: 'status', header: 'Status', render: (r) => <StatusText status={r.status} /> },
                ]}
              />
            </div>

            <div>
              <h3 className="text-xs font-semibold text-slate-600 mb-2">Dispatched Delivery Challans</h3>
              <DataTable rows={data.challans} columns={challanCols} pageSize={6} emptyMessage="No delivery challans dispatched yet." />
            </div>
          </div>
        </div>
      )}

      {/* TAB 5: POD, SHORT DELIVERIES & ANALYTICS */}
      {activeTab === 'pod_analytics' && (
        <div className="space-y-5">
          <div>
            <h3 className="text-sm font-semibold text-slate-900 mb-2">Delivery Challans & Proof of Delivery (POD)</h3>
            <DataTable rows={data.challans} columns={challanCols} pageSize={8} emptyMessage="No delivery challans found." />
          </div>

          <div>
            <h3 className="text-sm font-semibold text-slate-900 mb-2">Short Delivery Reports</h3>
            <DataTable<any>
              rows={data.shortDeliveryReports}
              pageSize={6}
              emptyMessage="No short delivery incidents reported."
              columns={[
                { key: 'num', header: 'Report #', render: (r) => <span className="font-mono-num font-semibold">{r.reportNumber}</span> },
                { key: 'qty', header: 'Disp / Deliv / Short', align: 'right', render: (r) => `${formatNumber(r.totalDispatchedQty, 2)} / ${formatNumber(r.totalDeliveredQty, 2)} / ${formatNumber(r.totalShortQty, 2)}` },
                { key: 'reason', header: 'Shortage Reason', render: (r) => <span>{r.shortageReason}</span> },
                { key: 'ret', header: 'Returned to WH', render: (r) => <span>{r.stockReturnedToWarehouse ? 'Yes' : 'No'}</span> },
                { key: 'status', header: 'Resolution', render: (r) => <StatusText status={r.resolutionStatus} /> },
                {
                  key: 'act',
                  header: 'Action',
                  align: 'right',
                  render: (r) =>
                    canEdit && r.resolutionStatus === 'OPEN' ? (
                      <button
                        type="button"
                        onClick={() => {
                          setResolveShortObj(r);
                          setResolveShortForm({ resolutionStatus: 'RESOLVED', notes: r.notes || '' });
                        }}
                        className="px-2.5 py-1 text-xs font-medium bg-[#14532D] text-white rounded hover:bg-[#0F3F22]"
                      >
                        Resolve
                      </button>
                    ) : (
                      <span>—</span>
                    ),
                },
              ]}
            />
          </div>

          <div>
            <h3 className="text-sm font-semibold text-slate-900 mb-2">
              FEFO Batch Traceability & Expiry Guard ({a.nearExpiryBatchCount || 0} Near-Expiry · {a.expiredBlockedBatchCount || 0} Expired Blocked)
            </h3>
            <DataTable<any>
              rows={data.warehouseStockBatches}
              pageSize={8}
              searchPlaceholder="Search product or batch #..."
              searchFilter={(r, q) => `${r.productName} ${r.sku} ${r.batchNumber}`.toLowerCase().includes(q)}
              emptyMessage="No warehouse batch inventory found."
              columns={[
                { key: 'wh', header: 'Warehouse', render: (r) => <span>{r.warehouseName}</span> },
                { key: 'prod', header: 'Product', render: (r) => <span>{r.sku} · {r.productName}</span> },
                { key: 'batch', header: 'Batch #', render: (r) => <span className="font-mono-num font-semibold">{r.batchNumber}</span> },
                {
                  key: 'exp',
                  header: 'Expiry Status',
                  render: (r) => (
                    <span className={r.isExpired ? 'text-red-700 font-semibold' : r.isNearExpiry ? 'text-amber-700 font-semibold' : 'text-[#059669]'}>
                      {r.expiryDate ? formatPKTDate(r.expiryDate) : 'No Expiry'}
                      {r.isExpired ? ' · EXPIRED BLOCKED' : r.isNearExpiry ? ' · NEAR EXPIRY' : ''}
                    </span>
                  ),
                },
                { key: 'avail', header: 'Available', align: 'right', render: (r) => formatNumber(r.availableQty, 2) },
                { key: 'res', header: 'Reserved', align: 'right', render: (r) => formatNumber(r.reservedQty, 2) },
                { key: 'dmg', header: 'Damaged', align: 'right', render: (r) => formatNumber(r.damagedQty, 2) },
              ]}
            />
          </div>
        </div>
      )}

      {/* MODALS */}
      <Modal open={zoneModalOpen} title="Create Warehouse Zone" onClose={() => setZoneModalOpen(false)}>
        <form onSubmit={handleCreateZone} className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Warehouse</label>
              <select
                required
                value={zoneForm.warehouseId}
                onChange={(e) => setZoneForm({ ...zoneForm, warehouseId: e.target.value })}
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md"
              >
                <option value="">Select warehouse...</option>
                {(data.lookups?.warehouses || []).map((w: any) => (
                  <option key={w.id} value={w.id}>{w.name}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Zone Type</label>
              <select
                value={zoneForm.zoneType}
                onChange={(e) => setZoneForm({ ...zoneForm, zoneType: e.target.value })}
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md"
              >
                {['RECEIVING', 'BULK_STORAGE', 'PICK_FACE', 'COLD_CHAIN', 'QUARANTINE', 'DISPATCH_STAGING'].map((zt) => (
                  <option key={zt} value={zt}>{zt.replace(/_/g, ' ')}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Zone Code</label>
              <input
                required
                value={zoneForm.zoneCode}
                onChange={(e) => setZoneForm({ ...zoneForm, zoneCode: e.target.value })}
                placeholder="e.g. Z-PICK-01"
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Zone Name</label>
              <input
                required
                value={zoneForm.name}
                onChange={(e) => setZoneForm({ ...zoneForm, name: e.target.value })}
                placeholder="e.g. Fast-Moving Pick Face"
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Min Temp (°C, optional)</label>
              <input
                type="number"
                step="0.1"
                value={zoneForm.temperatureMinC}
                onChange={(e) => setZoneForm({ ...zoneForm, temperatureMinC: e.target.value })}
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Max Temp (°C, optional)</label>
              <input
                type="number"
                step="0.1"
                value={zoneForm.temperatureMaxC}
                onChange={(e) => setZoneForm({ ...zoneForm, temperatureMaxC: e.target.value })}
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md"
              />
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setZoneModalOpen(false)} className="px-3 py-2 text-xs border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" disabled={submitting} className="px-4 py-2 text-xs font-semibold text-white bg-[#14532D] rounded-md">Save Zone</button>
          </div>
        </form>
      </Modal>

      <Modal open={binModalOpen} title="Create Rack & Bin Location" onClose={() => setBinModalOpen(false)}>
        <form onSubmit={handleCreateBin} className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Warehouse</label>
              <select
                required
                value={binForm.warehouseId}
                onChange={(e) => setBinForm({ ...binForm, warehouseId: e.target.value, zoneId: '' })}
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md"
              >
                <option value="">Select warehouse...</option>
                {(data.lookups?.warehouses || []).map((w: any) => (
                  <option key={w.id} value={w.id}>{w.name}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Zone</label>
              <select
                required
                value={binForm.zoneId}
                onChange={(e) => setBinForm({ ...binForm, zoneId: e.target.value })}
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md"
              >
                <option value="">Select zone...</option>
                {(data.zones || []).filter((z: any) => !binForm.warehouseId || z.warehouseId === binForm.warehouseId).map((z: any) => (
                  <option key={z.id} value={z.id}>{z.zoneCode} · {z.name}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Aisle</label>
              <input required value={binForm.aisleCode} onChange={(e) => setBinForm({ ...binForm, aisleCode: e.target.value })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Rack</label>
              <input required value={binForm.rackCode} onChange={(e) => setBinForm({ ...binForm, rackCode: e.target.value })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Shelf Level</label>
              <input required value={binForm.shelfLevel} onChange={(e) => setBinForm({ ...binForm, shelfLevel: e.target.value })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Bin Code</label>
              <input required value={binForm.binCode} onChange={(e) => setBinForm({ ...binForm, binCode: e.target.value })} placeholder="e.g. A1-R1-L1-B01" className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Max Capacity (Units)</label>
              <input type="number" required value={binForm.maxCapacityQty} onChange={(e) => setBinForm({ ...binForm, maxCapacityQty: Number(e.target.value) })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md" />
            </div>
            <div className="flex items-center gap-2 pt-5">
              <input type="checkbox" id="binPickable" checked={binForm.isPickable} onChange={(e) => setBinForm({ ...binForm, isPickable: e.target.checked })} />
              <label htmlFor="binPickable" className="text-xs text-slate-700">Pickable Location</label>
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setBinModalOpen(false)} className="px-3 py-2 text-xs border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" disabled={submitting} className="px-4 py-2 text-xs font-semibold text-white bg-[#14532D] rounded-md">Save Bin</button>
          </div>
        </form>
      </Modal>

      <Modal open={binTransferModalOpen} title="Bin-to-Bin Stock Transfer" onClose={() => setBinTransferModalOpen(false)}>
        <form onSubmit={handleBinTransfer} className="space-y-3">
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Select Bin Inventory Lot</label>
            <select
              required
              onChange={(e) => {
                const row = data.binInventory.find((bi: any) => bi.id === e.target.value);
                if (row) {
                  setTransferForm((f) => ({
                    ...f,
                    fromBinId: row.binId,
                    productId: row.productId,
                    batchId: row.batchId,
                    qtyBaseUnits: Math.max(0, Number(row.qtyBaseUnits) - Number(row.reservedQtyBaseUnits)),
                  }));
                }
              }}
              className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md"
            >
              <option value="">Choose source bin & batch...</option>
              {(data.binInventory || []).map((bi: any) => (
                <option key={bi.id} value={bi.id}>
                  {bi.binCode} · {bi.productName} · Batch {bi.batchNumber} (Avail: {formatNumber(Number(bi.qtyBaseUnits) - Number(bi.reservedQtyBaseUnits), 2)})
                </option>
              ))}
            </select>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Destination Bin</label>
              <select required value={transferForm.toBinId} onChange={(e) => setTransferForm({ ...transferForm, toBinId: e.target.value })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md">
                <option value="">Select destination bin...</option>
                {(data.bins || []).filter((b: any) => b.id !== transferForm.fromBinId).map((b: any) => (
                  <option key={b.id} value={b.id}>{b.binCode} ({b.zoneCode})</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Transfer Quantity</label>
              <input type="number" step="0.001" required value={transferForm.qtyBaseUnits} onChange={(e) => setTransferForm({ ...transferForm, qtyBaseUnits: Number(e.target.value) })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md" />
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setBinTransferModalOpen(false)} className="px-3 py-2 text-xs border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" disabled={submitting} className="px-4 py-2 text-xs font-semibold text-white bg-[#14532D] rounded-md">Move Stock</button>
          </div>
        </form>
      </Modal>

      <Modal open={grnModalOpen} title="Goods Receiving Note (GRN) & Put-Away" onClose={() => setGrnModalOpen(false)}>
        <form onSubmit={handleGrnReceive} className="space-y-3">
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Approved Purchase Order</label>
            <select required value={grnForm.purchaseId} onChange={(e) => setGrnForm({ ...grnForm, purchaseId: e.target.value })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md">
              <option value="">Select PO...</option>
              {(data.pendingPurchaseOrders || []).map((po: any) => (
                <option key={po.id} value={po.id}>{po.poNumber} · {formatPKR(po.netTotal)} ({po.status})</option>
              ))}
            </select>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Supplier Invoice #</label>
              <input required value={grnForm.supplierInvoiceNo} onChange={(e) => setGrnForm({ ...grnForm, supplierInvoiceNo: e.target.value })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Received Date</label>
              <input type="date" required value={grnForm.receivedDate} onChange={(e) => setGrnForm({ ...grnForm, receivedDate: e.target.value })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Batch Number</label>
              <input required value={grnForm.batchNumber} onChange={(e) => setGrnForm({ ...grnForm, batchNumber: e.target.value })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Expiry Date (optional)</label>
              <input type="date" value={grnForm.expiryDate} onChange={(e) => setGrnForm({ ...grnForm, expiryDate: e.target.value })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Target Bin (optional)</label>
              <select value={grnForm.targetBinId} onChange={(e) => setGrnForm({ ...grnForm, targetBinId: e.target.value })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md">
                <option value="">Assign later...</option>
                {(data.bins || []).map((b: any) => (
                  <option key={b.id} value={b.id}>{b.binCode} ({b.zoneCode})</option>
                ))}
              </select>
            </div>
            <div className="flex items-center gap-2 pt-5">
              <input type="checkbox" id="autoPa" checked={grnForm.autoCompletePutAway} onChange={(e) => setGrnForm({ ...grnForm, autoCompletePutAway: e.target.checked })} />
              <label htmlFor="autoPa" className="text-xs text-slate-700">Auto-complete put-away to target bin</label>
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setGrnModalOpen(false)} className="px-3 py-2 text-xs border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" disabled={submitting} className="px-4 py-2 text-xs font-semibold text-white bg-[#14532D] rounded-md">Post GRN</button>
          </div>
        </form>
      </Modal>

      <Modal open={Boolean(confirmPutAwayTaskObj)} title={`Confirm Put-Away (${confirmPutAwayTaskObj?.taskNumber || ''})`} onClose={() => setConfirmPutAwayTaskObj(null)}>
        <form onSubmit={handleConfirmPutAway} className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Target Bin</label>
              <select required value={putAwayConfirmForm.targetBinId} onChange={(e) => setPutAwayConfirmForm({ ...putAwayConfirmForm, targetBinId: e.target.value })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md">
                <option value="">Select bin...</option>
                {(data.bins || [])
                  .filter((b: any) => !confirmPutAwayTaskObj || b.warehouseId === confirmPutAwayTaskObj.warehouseId)
                  .map((b: any) => (
                    <option key={b.id} value={b.id}>{b.binCode} · Cap Left: {formatNumber(Number(b.maxCapacityQty) - Number(b.occupiedQty), 1)}</option>
                  ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Put-Away Qty (Pending: {confirmPutAwayTaskObj?.pendingQty})</label>
              <input type="number" step="0.001" required value={putAwayConfirmForm.putAwayQty} onChange={(e) => setPutAwayConfirmForm({ ...putAwayConfirmForm, putAwayQty: Number(e.target.value) })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md" />
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setConfirmPutAwayTaskObj(null)} className="px-3 py-2 text-xs border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" disabled={submitting} className="px-4 py-2 text-xs font-semibold text-white bg-[#14532D] rounded-md">Confirm Put-Away</button>
          </div>
        </form>
      </Modal>

      <Modal open={pickModalOpen} title="Generate Pick List (FEFO or Batch-Wise)" onClose={() => setPickModalOpen(false)}>
        <form onSubmit={handleCreatePickList} className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Warehouse</label>
              <select required value={pickForm.warehouseId} onChange={(e) => setPickForm({ ...pickForm, warehouseId: e.target.value })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md">
                {(data.lookups?.warehouses || []).map((w: any) => (
                  <option key={w.id} value={w.id}>{w.name}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Picking Strategy</label>
              <select value={pickForm.pickingStrategy} onChange={(e) => setPickForm({ ...pickForm, pickingStrategy: e.target.value as any })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md">
                <option value="FEFO">FEFO (Auto Earliest Expiry)</option>
                <option value="BATCH_WISE">Batch-Wise (Explicit Batch)</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Source Type</label>
              <select value={pickForm.sourceType} onChange={(e) => setPickForm({ ...pickForm, sourceType: e.target.value as any })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md">
                <option value="SALES_ORDER">Sales Order</option>
                <option value="BACKORDER">Backorder</option>
                <option value="VAN_RUN">Van Loading Run</option>
                <option value="MANUAL">Manual Pick</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Sales Order (if applicable)</label>
              <select value={pickForm.salesOrderId} onChange={(e) => setPickForm({ ...pickForm, salesOrderId: e.target.value })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md">
                <option value="">Select sales order...</option>
                {(data.salesOrders || []).filter((o: any) => ['APPROVED', 'PARTIALLY_DISPATCHED'].includes(o.status)).map((o: any) => (
                  <option key={o.id} value={o.id}>{o.orderNumber} ({o.status})</option>
                ))}
              </select>
            </div>
          </div>

          {(pickForm.pickingStrategy === 'BATCH_WISE' || pickForm.sourceType === 'MANUAL' || pickForm.sourceType === 'VAN_RUN') && (
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-2 border-t border-slate-200">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Product</label>
                <select value={pickForm.productId} onChange={(e) => setPickForm({ ...pickForm, productId: e.target.value, batchId: '' })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md">
                  <option value="">Select product...</option>
                  {(data.lookups?.products || []).map((p: any) => (
                    <option key={p.id} value={p.id}>{p.sku} · {p.name}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Batch (Non-Expired)</label>
                <select value={pickForm.batchId} onChange={(e) => setPickForm({ ...pickForm, batchId: e.target.value })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md">
                  <option value="">Select batch...</option>
                  {(data.warehouseStockBatches || [])
                    .filter((b: any) => b.warehouseId === pickForm.warehouseId && (!pickForm.productId || b.productId === pickForm.productId))
                    .map((b: any) => (
                      <option key={b.batchId} value={b.batchId} disabled={b.isExpired}>
                        {b.batchNumber} · Avail {formatNumber(b.availableQty + b.reservedQty, 1)} {b.isExpired ? '(EXPIRED - BLOCKED)' : b.expiryDate ? `(Exp ${b.expiryDate})` : ''}
                      </option>
                    ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Qty</label>
                <input type="number" step="0.001" value={pickForm.requestedBaseQty} onChange={(e) => setPickForm({ ...pickForm, requestedBaseQty: Number(e.target.value) })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md" />
              </div>
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setPickModalOpen(false)} className="px-3 py-2 text-xs border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" disabled={submitting} className="px-4 py-2 text-xs font-semibold text-white bg-[#14532D] rounded-md">Generate Pick List</button>
          </div>
        </form>
      </Modal>

      <Modal open={Boolean(confirmPickObj)} title={`Confirm Pick (${confirmPickObj?.pickNumber || ''})`} onClose={() => setConfirmPickObj(null)}>
        <form onSubmit={handleConfirmPick} className="space-y-3">
          {(data.pickListItems || [])
            .filter((i: any) => i.pickListId === confirmPickObj?.id)
            .map((item: any) => (
              <div key={item.id} className="p-3 border border-slate-200 rounded-md grid grid-cols-1 sm:grid-cols-3 gap-2 items-center text-xs">
                <div>
                  <div className="font-semibold text-slate-900">{prodMap.get(item.productId)?.name || 'Product'}</div>
                  <div className="text-slate-500">Batch: {batchMap.get(item.batchId)?.batchNumber || '—'} · Req: {item.requestedBaseQty}</div>
                </div>
                <div>
                  <label className="block text-[11px] text-slate-500">Picked Qty</label>
                  <input
                    type="number"
                    step="0.001"
                    value={pickLineInputs[item.id]?.pickedBaseQty ?? item.requestedBaseQty}
                    onChange={(e) =>
                      setPickLineInputs({
                        ...pickLineInputs,
                        [item.id]: { ...pickLineInputs[item.id], pickedBaseQty: Number(e.target.value) },
                      })
                    }
                    className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-slate-500">Source Bin</label>
                  <select
                    value={pickLineInputs[item.id]?.binId || ''}
                    onChange={(e) =>
                      setPickLineInputs({
                        ...pickLineInputs,
                        [item.id]: { ...pickLineInputs[item.id], binId: e.target.value },
                      })
                    }
                    className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded"
                  >
                    <option value="">General / Floor</option>
                    {(data.bins || []).filter((b: any) => b.warehouseId === confirmPickObj?.warehouseId).map((b: any) => (
                      <option key={b.id} value={b.id}>{b.binCode}</option>
                    ))}
                  </select>
                </div>
              </div>
            ))}
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setConfirmPickObj(null)} className="px-3 py-2 text-xs border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" disabled={submitting} className="px-4 py-2 text-xs font-semibold text-white bg-[#14532D] rounded-md">Confirm Pick</button>
          </div>
        </form>
      </Modal>

      <Modal open={Boolean(packPickObj)} title={`Pack Cartons (${packPickObj?.pickNumber || ''})`} onClose={() => setPackPickObj(null)}>
        <form onSubmit={handlePackPickList} className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Carton Type</label>
              <select value={packForm.cartonType} onChange={(e) => setPackForm({ ...packForm, cartonType: e.target.value })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md">
                {['MASTER_CARTON', 'CORRUGATED_BOX', 'INSULATED_COOLER', 'PALLET'].map((ct) => (
                  <option key={ct} value={ct}>{ct.replace(/_/g, ' ')}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Number of Cartons</label>
              <input type="number" min={1} max={100} required value={packForm.cartonCount} onChange={(e) => setPackForm({ ...packForm, cartonCount: Number(e.target.value) })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Total Gross Weight (kg)</label>
              <input type="number" step="0.1" required value={packForm.grossWeightKg} onChange={(e) => setPackForm({ ...packForm, grossWeightKg: Number(e.target.value) })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Seal Number Prefix (optional)</label>
              <input value={packForm.sealNumber} onChange={(e) => setPackForm({ ...packForm, sealNumber: e.target.value })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md" />
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setPackPickObj(null)} className="px-3 py-2 text-xs border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" disabled={submitting} className="px-4 py-2 text-xs font-semibold text-white bg-[#14532D] rounded-md">Generate Cartons & Packing Slip</button>
          </div>
        </form>
      </Modal>

      <Modal open={loadingSheetModalOpen} title="Create Loading Sheet & Assign Vehicle/Driver" onClose={() => setLoadingSheetModalOpen(false)}>
        <form onSubmit={handleCreateLoadingSheet} className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Warehouse</label>
              <select required value={loadingForm.warehouseId} onChange={(e) => setLoadingForm({ ...loadingForm, warehouseId: e.target.value })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md">
                {(data.lookups?.warehouses || []).map((w: any) => (
                  <option key={w.id} value={w.id}>{w.name}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Scheduled Dispatch Date</label>
              <input type="date" required value={loadingForm.scheduledDate} onChange={(e) => setLoadingForm({ ...loadingForm, scheduledDate: e.target.value })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Vehicle</label>
              <select value={loadingForm.vehicleId} onChange={(e) => setLoadingForm({ ...loadingForm, vehicleId: e.target.value })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md">
                <option value="">Select vehicle...</option>
                {(data.lookups?.vehicles || []).map((v: any) => (
                  <option key={v.id} value={v.id}>{v.registrationNo} ({v.vehicleType}, Cap {v.capacityKg} kg)</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Driver</label>
              <select value={loadingForm.driverId} onChange={(e) => setLoadingForm({ ...loadingForm, driverId: e.target.value })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md">
                <option value="">Select driver...</option>
                {(data.lookups?.drivers || []).map((d: any) => (
                  <option key={d.id} value={d.id}>{d.fullName} ({d.designation})</option>
                ))}
              </select>
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Include Packed Slips</label>
            <div className="max-h-32 overflow-y-auto border border-slate-200 rounded-md p-2 space-y-1">
              {(data.packingSlips || []).filter((ps: any) => ps.status === 'PACKED').map((ps: any) => (
                <label key={ps.id} className="flex items-center gap-2 text-xs">
                  <input
                    type="checkbox"
                    checked={loadingForm.packingSlipIds.includes(ps.id)}
                    onChange={(e) =>
                      setLoadingForm({
                        ...loadingForm,
                        packingSlipIds: e.target.checked
                          ? [...loadingForm.packingSlipIds, ps.id]
                          : loadingForm.packingSlipIds.filter((id) => id !== ps.id),
                      })
                    }
                  />
                  <span>{ps.packingNumber} · {ps.totalCartons} cartons · {ps.totalWeightKg} kg</span>
                </label>
              ))}
              {(data.packingSlips || []).filter((ps: any) => ps.status === 'PACKED').length === 0 && (
                <div className="text-xs text-slate-400">No packed slips waiting to load.</div>
              )}
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setLoadingSheetModalOpen(false)} className="px-3 py-2 text-xs border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" disabled={submitting} className="px-4 py-2 text-xs font-semibold text-white bg-[#14532D] rounded-md">Create Loading Sheet</button>
          </div>
        </form>
      </Modal>

      <Modal open={dispatchModalOpen} title="Dispatch Shipment & Generate Delivery Challan" onClose={() => setDispatchModalOpen(false)}>
        <form onSubmit={handleDispatchShipment} className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Warehouse</label>
              <select required value={dispatchForm.warehouseId} onChange={(e) => setDispatchForm({ ...dispatchForm, warehouseId: e.target.value })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md">
                {(data.lookups?.warehouses || []).map((w: any) => (
                  <option key={w.id} value={w.id}>{w.name}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Packing Slip (Recommended)</label>
              <select value={dispatchForm.packingSlipId} onChange={(e) => setDispatchForm({ ...dispatchForm, packingSlipId: e.target.value })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md">
                <option value="">Manual / Direct Batch Dispatch...</option>
                {(data.packingSlips || []).filter((ps: any) => ps.status !== 'DISPATCHED').map((ps: any) => (
                  <option key={ps.id} value={ps.id}>{ps.packingNumber} ({ps.status})</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Sales Order (Supports Partial & Backorder)</label>
              <select value={dispatchForm.salesOrderId} onChange={(e) => setDispatchForm({ ...dispatchForm, salesOrderId: e.target.value })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md">
                <option value="">Optional...</option>
                {(data.salesOrders || []).filter((o: any) => ['APPROVED', 'PARTIALLY_DISPATCHED'].includes(o.status)).map((o: any) => (
                  <option key={o.id} value={o.id}>{o.orderNumber} ({o.status})</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Loading Sheet</label>
              <select value={dispatchForm.loadingSheetId} onChange={(e) => setDispatchForm({ ...dispatchForm, loadingSheetId: e.target.value })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md">
                <option value="">Optional...</option>
                {(data.loadingSheets || []).filter((ls: any) => ls.status !== 'DISPATCHED').map((ls: any) => (
                  <option key={ls.id} value={ls.id}>{ls.loadingNumber} ({ls.vehicleNo || 'Unassigned'})</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Vehicle</label>
              <select value={dispatchForm.vehicleId} onChange={(e) => setDispatchForm({ ...dispatchForm, vehicleId: e.target.value })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md">
                <option value="">Select vehicle...</option>
                {(data.lookups?.vehicles || []).map((v: any) => (
                  <option key={v.id} value={v.id}>{v.registrationNo}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Driver</label>
              <select value={dispatchForm.driverId} onChange={(e) => setDispatchForm({ ...dispatchForm, driverId: e.target.value })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md">
                <option value="">Select driver...</option>
                {(data.lookups?.drivers || []).map((d: any) => (
                  <option key={d.id} value={d.id}>{d.fullName}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Scheduled Delivery Date</label>
              <input type="date" value={dispatchForm.scheduledDeliveryDate} onChange={(e) => setDispatchForm({ ...dispatchForm, scheduledDeliveryDate: e.target.value })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md" />
            </div>
          </div>

          {!dispatchForm.packingSlipId && (
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-2 border-t border-slate-200">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Product</label>
                <select required value={dispatchForm.productId} onChange={(e) => setDispatchForm({ ...dispatchForm, productId: e.target.value, batchId: '' })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md">
                  <option value="">Select product...</option>
                  {(data.lookups?.products || []).map((p: any) => (
                    <option key={p.id} value={p.id}>{p.sku} · {p.name}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Batch (Non-Expired)</label>
                <select required value={dispatchForm.batchId} onChange={(e) => setDispatchForm({ ...dispatchForm, batchId: e.target.value })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md">
                  <option value="">Select batch...</option>
                  {(data.warehouseStockBatches || [])
                    .filter((b: any) => b.warehouseId === dispatchForm.warehouseId && (!dispatchForm.productId || b.productId === dispatchForm.productId))
                    .map((b: any) => (
                      <option key={b.batchId} value={b.batchId} disabled={b.isExpired}>
                        {b.batchNumber} · Avail {formatNumber(b.availableQty + b.reservedQty, 1)} {b.isExpired ? '(EXPIRED)' : ''}
                      </option>
                    ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Dispatch Qty</label>
                <input type="number" step="0.001" required value={dispatchForm.dispatchedQty} onChange={(e) => setDispatchForm({ ...dispatchForm, dispatchedQty: Number(e.target.value) })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md" />
              </div>
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setDispatchModalOpen(false)} className="px-3 py-2 text-xs border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" disabled={submitting} className="px-4 py-2 text-xs font-semibold text-white bg-[#14532D] rounded-md">Dispatch Challan</button>
          </div>
        </form>
      </Modal>

      <Modal open={Boolean(podChallanObj)} title={`Delivery Confirmation & POD (${podChallanObj?.challanNumber || ''})`} onClose={() => setPodChallanObj(null)}>
        <form onSubmit={handleConfirmPOD} className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Receiver Name</label>
              <input required value={podForm.podReceiverName} onChange={(e) => setPodForm({ ...podForm, podReceiverName: e.target.value })} placeholder="Shopkeeper / Store In-charge" className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Receiver Phone</label>
              <input value={podForm.podReceiverPhone} onChange={(e) => setPodForm({ ...podForm, podReceiverPhone: e.target.value })} placeholder="+923001234567" className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">POD Signature Reference</label>
              <input value={podForm.podSignatureRef} onChange={(e) => setPodForm({ ...podForm, podSignatureRef: e.target.value })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Shortage Reason (if any short delivery)</label>
              <input value={podForm.shortageReason} onChange={(e) => setPodForm({ ...podForm, shortageReason: e.target.value })} placeholder="e.g. Transit damage / Refused" className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md" />
            </div>
          </div>

          {podForm.items.length > 0 && (
            <div className="space-y-2 border-t border-slate-200 pt-2">
              <div className="text-xs font-semibold text-slate-700">Line Reconciliation (Delivered + Short must equal Dispatched)</div>
              {podForm.items.map((it, idx) => (
                <div key={it.challanItemId} className="grid grid-cols-1 sm:grid-cols-4 gap-2 items-center text-xs p-2 border border-slate-200 rounded">
                  <div className="sm:col-span-2">
                    <div className="font-semibold">{it.productName}</div>
                    <div className="text-slate-500">Batch: {it.batchNumber} · Dispatched: {it.dispatchedQty}</div>
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-500">Delivered Qty</label>
                    <input
                      type="number"
                      step="0.001"
                      value={it.deliveredQty}
                      onChange={(e) => {
                        const deliv = Number(e.target.value);
                        const next = [...podForm.items];
                        next[idx] = { ...it, deliveredQty: deliv, shortQty: Math.max(0, Number((it.dispatchedQty - deliv).toFixed(3))) };
                        setPodForm({ ...podForm, items: next });
                      }}
                      className="w-full px-2 py-1 border border-slate-300 rounded"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-500">Short Qty</label>
                    <input
                      type="number"
                      step="0.001"
                      value={it.shortQty}
                      onChange={(e) => {
                        const next = [...podForm.items];
                        next[idx] = { ...it, shortQty: Number(e.target.value) };
                        setPodForm({ ...podForm, items: next });
                      }}
                      className="w-full px-2 py-1 border border-slate-300 rounded"
                    />
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="flex items-center gap-2">
            <input type="checkbox" id="retShort" checked={podForm.returnShortStockToWarehouse} onChange={(e) => setPodForm({ ...podForm, returnShortStockToWarehouse: e.target.checked })} />
            <label htmlFor="retShort" className="text-xs text-slate-700">Return undelivered / short stock back into warehouse inventory</label>
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setPodChallanObj(null)} className="px-3 py-2 text-xs border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" disabled={submitting} className="px-4 py-2 text-xs font-semibold text-white bg-[#14532D] rounded-md">Confirm Delivery & POD</button>
          </div>
        </form>
      </Modal>

      <Modal open={Boolean(resolveShortObj)} title={`Resolve Short Delivery (${resolveShortObj?.reportNumber || ''})`} onClose={() => setResolveShortObj(null)}>
        <form onSubmit={handleResolveShortReport} className="space-y-3">
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Resolution Status</label>
            <select value={resolveShortForm.resolutionStatus} onChange={(e) => setResolveShortForm({ ...resolveShortForm, resolutionStatus: e.target.value })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md">
              <option value="CREDIT_NOTE_ISSUED">Credit Note Issued</option>
              <option value="REDELIVERY_SCHEDULED">Redelivery Scheduled</option>
              <option value="RESOLVED">Resolved</option>
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Resolution Notes</label>
            <textarea rows={3} value={resolveShortForm.notes} onChange={(e) => setResolveShortForm({ ...resolveShortForm, notes: e.target.value })} className="w-full px-3 py-2 text-xs border border-slate-300 rounded-md" />
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setResolveShortObj(null)} className="px-3 py-2 text-xs border border-slate-300 rounded-md">Cancel</button>
            <button type="submit" disabled={submitting} className="px-4 py-2 text-xs font-semibold text-white bg-[#14532D] rounded-md">Update Resolution</button>
          </div>
        </form>
      </Modal>

      <Modal open={Boolean(printPreview)} title={printPreview?.title || 'Document Preview'} onClose={() => setPrintPreview(null)}>
        {printPreview && (
          <div className="space-y-4 text-xs">
            <div className="text-slate-600">{printPreview.subtitle}</div>
            <div className="border border-slate-200 rounded divide-y divide-slate-100">
              {printPreview.rows.map(([k, v]) => (
                <div key={k} className="flex justify-between px-3 py-2">
                  <span className="font-medium text-slate-600">{k}</span>
                  <span className="font-semibold text-slate-900">{v}</span>
                </div>
              ))}
            </div>
            {printPreview.lines && printPreview.lines.length > 0 && (
              <div className="border border-slate-200 rounded divide-y divide-slate-100">
                {printPreview.lines.map((l, idx) => (
                  <div key={idx} className="px-3 py-2 flex items-center justify-between gap-2">
                    <span className="font-medium text-slate-900">{l.col1}</span>
                    <span className="text-slate-600">{l.col2}</span>
                    <span className="font-mono-num text-slate-900">{l.col3}</span>
                  </div>
                ))}
              </div>
            )}
            <div className="flex justify-end gap-2 no-print">
              <button type="button" onClick={() => setPrintPreview(null)} className="px-3 py-2 border border-slate-300 rounded-md">Close</button>
              <button type="button" onClick={() => window.print()} className="inline-flex items-center gap-1.5 px-4 py-2 font-semibold text-white bg-[#14532D] rounded-md">
                <Printer className="w-3.5 h-3.5" /> Print Document
              </button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
