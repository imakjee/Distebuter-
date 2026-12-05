import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  ClipboardCheck,
  Copy,
  Layers,
  PackageCheck,
  Printer,
  RefreshCw,
  ScanLine,
  ShieldAlert,
  Trash2,
  Truck,
  XCircle,
} from 'lucide-react';
import { apiFetch } from '../lib/api.ts';
import {
  BarcodeEntityType,
  BarcodeFormat,
  validateBarcodeValue,
} from '../lib/barcode-encoding.ts';
import { formatNumber, formatPKR, formatPKTDate } from '../lib/pk-validators.ts';
import { useAuth } from '../context/AuthContext.tsx';
import { BarcodeGraphic } from '../components/BarcodeGraphic.tsx';
import {
  DataTable,
  FeedbackBanner,
  Modal,
  PageHeader,
  StatTile,
} from '../components/ErpUi.tsx';

type SubTab = 'registry' | 'scanner' | 'print_studio' | 'logs';
type ScanMode =
  | 'LOOKUP'
  | 'PURCHASE_RECEIVING'
  | 'STOCK_TRANSFER'
  | 'SALES_PICKING'
  | 'STOCK_COUNT';

interface StagedScanItem {
  id: string;
  barcodeValue: string;
  scanCount: number;
  entityType: string;
  unitsPerScan: number;
  productId?: string;
  sku?: string;
  productName?: string;
  batchId?: string;
  batchNumber?: string;
  expiryDate?: string | null;
  expiryStatus?: string | null;
  condition?: 'GOOD' | 'DAMAGED' | 'EXPIRED';
  mode?: 'ADD' | 'SET';
}

interface PrintQueueItem {
  id: string;
  barcodeValue: string;
  barcodeFormat: BarcodeFormat;
  entityType: BarcodeEntityType;
  labelTitle: string;
  sku?: string | null;
  productName?: string | null;
  batchNumber?: string | null;
  expiryDate?: string | null;
  warehouseCode?: string | null;
  zoneCode?: string | null;
  binCode?: string | null;
  unitsPerScan: number;
  mrp?: string | null;
  copies: number;
}

export function BarcodeQrView() {
  const { erpUser } = useAuth();
  const [subTab, setSubTab] = useState<SubTab>('registry');
  const [loading, setLoading] = useState(false);
  const [msg, setMsg] = useState<{ text: string; type: 'error' | 'success' } | null>(null);

  const [overview, setOverview] = useState<{
    summary: Record<string, any>;
    permissions: Record<string, boolean>;
    registry: any[];
    scanLogs: any[];
    lookups: {
      products: any[];
      units: any[];
      conversions: any[];
      batches: any[];
      warehouses: any[];
      allWarehouses: any[];
      zones: any[];
      bins: any[];
      cartons: any[];
      pendingPurchaseOrders: any[];
      openPickLists: any[];
      activeCountSessions: any[];
    };
  }>({
    summary: {},
    permissions: {},
    registry: [],
    scanLogs: [],
    lookups: {
      products: [],
      units: [],
      conversions: [],
      batches: [],
      warehouses: [],
      allWarehouses: [],
      zones: [],
      bins: [],
      cartons: [],
      pendingPurchaseOrders: [],
      openPickLists: [],
      activeCountSessions: [],
    },
  });

  // Registry filters
  const [entityFilter, setEntityFilter] = useState<string>('ALL');
  const [formatFilter, setFormatFilter] = useState<string>('ALL');
  const [searchQuery, setSearchQuery] = useState<string>('');

  // Modals
  const [createOpen, setCreateOpen] = useState(false);
  const [bulkOpen, setBulkOpen] = useState(false);
  const [previewItem, setPreviewItem] = useState<any | null>(null);

  // Create form state
  const [formEntityType, setFormEntityType] = useState<BarcodeEntityType>('SKU');
  const [formFormat, setFormFormat] = useState<BarcodeFormat>('EAN13');
  const [formAutoGen, setFormAutoGen] = useState(true);
  const [formValue, setFormValue] = useState('');
  const [formProductId, setFormProductId] = useState('');
  const [formUnitId, setFormUnitId] = useState('');
  const [formUnitsPerScan, setFormUnitsPerScan] = useState('1');
  const [formBatchId, setFormBatchId] = useState('');
  const [formWarehouseId, setFormWarehouseId] = useState('');
  const [formZoneId, setFormZoneId] = useState('');
  const [formBinId, setFormBinId] = useState('');
  const [formLabelTitle, setFormLabelTitle] = useState('');
  const [formIsPrimary, setFormIsPrimary] = useState(true);

  // Bulk form state
  const [bulkMode, setBulkMode] = useState<'MISSING_SKU' | 'CARTONS' | 'BATCH_QR' | 'LOCATION_QR'>('MISSING_SKU');
  const [bulkFormat, setBulkFormat] = useState<'EAN13' | 'EAN8' | 'CODE128'>('EAN13');
  const [bulkWarehouseId, setBulkWarehouseId] = useState('');

  // Scanner Workbench state
  const [scanMode, setScanMode] = useState<ScanMode>('LOOKUP');
  const [scanInput, setScanInput] = useState('');
  const [scanWhFilter, setScanWhFilter] = useState('');
  const [lastResolved, setLastResolved] = useState<any | null>(null);
  const [stagedScans, setStagedScans] = useState<StagedScanItem[]>([]);
  const scanInputRef = useRef<HTMLInputElement | null>(null);

  // Optional browser camera BarcodeDetector state
  const [cameraActive, setCameraActive] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const cameraStreamRef = useRef<MediaStream | null>(null);

  // Context operation inputs
  const [poId, setPoId] = useState('');
  const [poInvoiceNo, setPoInvoiceNo] = useState(`SUP-INV-${Date.now().toString().slice(-4)}`);
  const [poRecDate, setPoRecDate] = useState(new Date().toISOString().slice(0, 10));
  const [poBatchNo, setPoBatchNo] = useState('');
  const [poExpiryDate, setPoExpiryDate] = useState('');
  const [poTargetBinId, setPoTargetBinId] = useState('');
  const [poAutoPutAway, setPoAutoPutAway] = useState(true);
  const [poVerificationResult, setPoVerificationResult] = useState<any | null>(null);

  const [trSrcWhId, setTrSrcWhId] = useState('');
  const [trDstWhId, setTrDstWhId] = useState('');
  const [trSrcLocCode, setTrSrcLocCode] = useState('');
  const [trDstLocCode, setTrDstLocCode] = useState('');
  const [trNotes, setTrNotes] = useState('');

  const [pickListId, setPickListId] = useState('');
  const [pickFinalize, setPickFinalize] = useState(true);

  const [countSessionId, setCountSessionId] = useState('');
  const [countCondition, setCountCondition] = useState<'GOOD' | 'DAMAGED' | 'EXPIRED'>('GOOD');
  const [countEntryMode, setCountEntryMode] = useState<'ADD' | 'SET'>('ADD');

  // Print Studio state
  const [printQueue, setPrintQueue] = useState<PrintQueueItem[]>([]);
  const [labelTemplate, setLabelTemplate] = useState<'STANDARD' | 'CARTON' | 'QR_TAG'>('STANDARD');
  const [showMrpOnLabel, setShowMrpOnLabel] = useState(true);
  const [showExpiryOnLabel, setShowExpiryOnLabel] = useState(true);

  // Logs filter
  const [logStatusFilter, setLogStatusFilter] = useState<'ALL' | 'VALID' | 'REJECTED'>('ALL');
  const [logContextFilter, setLogContextFilter] = useState<string>('ALL');

  const loadOverview = async () => {
    setLoading(true);
    try {
      const data = await apiFetch('/barcode/overview');
      setOverview(data);

      // Set sensible default selections once loaded
      if (!formProductId && data.lookups?.products?.length > 0) {
        const firstP = data.lookups.products[0];
        setFormProductId(firstP.id);
        setFormUnitId(firstP.baseUnitId);
      }
      if (!formWarehouseId && data.lookups?.warehouses?.length > 0) {
        setFormWarehouseId(data.lookups.warehouses[0].id);
      }
      if (!trSrcWhId && data.lookups?.warehouses?.length > 0) {
        setTrSrcWhId(data.lookups.warehouses[0].id);
      }
      if (!trDstWhId && data.lookups?.allWarehouses?.length > 1) {
        const other = data.lookups.allWarehouses.find((w: any) => w.id !== data.lookups.warehouses[0]?.id);
        if (other) setTrDstWhId(other.id);
      }
      if (!poId && data.lookups?.pendingPurchaseOrders?.length > 0) {
        setPoId(data.lookups.pendingPurchaseOrders[0].id);
      }
      if (!pickListId && data.lookups?.openPickLists?.length > 0) {
        setPickListId(data.lookups.openPickLists[0].id);
      }
      if (!countSessionId && data.lookups?.activeCountSessions?.length > 0) {
        setCountSessionId(data.lookups.activeCountSessions[0].id);
      }
    } catch (err: any) {
      setMsg({ text: err.message || 'Failed to load Barcode & QR module.', type: 'error' });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadOverview();
  }, [erpUser?.companyId]);

  useEffect(() => {
    return () => {
      if (cameraStreamRef.current) {
        cameraStreamRef.current.getTracks().forEach((t) => t.stop());
      }
    };
  }, []);

  const productMap = useMemo(
    () => new Map<string, any>(overview.lookups.products.map((p: any) => [p.id, p])),
    [overview.lookups.products]
  );

  const filteredRegistry = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return overview.registry.filter((r) => {
      if (entityFilter !== 'ALL' && r.entityType !== entityFilter) return false;
      if (formatFilter !== 'ALL' && r.barcodeFormat !== formatFilter) return false;
      if (!q) return true;
      return (
        String(r.barcodeValue || '').toLowerCase().includes(q) ||
        String(r.labelTitle || '').toLowerCase().includes(q) ||
        String(r.productName || '').toLowerCase().includes(q) ||
        String(r.sku || '').toLowerCase().includes(q) ||
        String(r.batchNumber || '').toLowerCase().includes(q) ||
        String(r.binCode || '').toLowerCase().includes(q)
      );
    });
  }, [overview.registry, entityFilter, formatFilter, searchQuery]);

  const filteredLogs = useMemo(() => {
    return overview.scanLogs.filter((l) => {
      if (logStatusFilter !== 'ALL' && l.validationStatus !== logStatusFilter) return false;
      if (logContextFilter !== 'ALL' && l.scanContext !== logContextFilter) return false;
      return true;
    });
  }, [overview.scanLogs, logStatusFilter, logContextFilter]);

  const formBatches = useMemo(() => {
    if (!formProductId) return overview.lookups.batches;
    return overview.lookups.batches.filter((b: any) => b.productId === formProductId);
  }, [overview.lookups.batches, formProductId]);

  const formZones = useMemo(() => {
    if (!formWarehouseId) return overview.lookups.zones;
    return overview.lookups.zones.filter((z: any) => z.warehouseId === formWarehouseId);
  }, [overview.lookups.zones, formWarehouseId]);

  const formBins = useMemo(() => {
    return overview.lookups.bins.filter(
      (b: any) => (!formWarehouseId || b.warehouseId === formWarehouseId) && (!formZoneId || b.zoneId === formZoneId)
    );
  }, [overview.lookups.bins, formWarehouseId, formZoneId]);

  const manualFormatCheck = useMemo(() => {
    if (formAutoGen || !formValue.trim()) return { valid: true };
    const effectiveFmt = formEntityType === 'BATCH_QR' || formEntityType === 'LOCATION_QR' ? 'QR' : formFormat;
    return validateBarcodeValue(formValue, effectiveFmt);
  }, [formAutoGen, formValue, formEntityType, formFormat]);

  const selectedPo = useMemo(
    () => overview.lookups.pendingPurchaseOrders.find((p: any) => p.id === poId) || null,
    [overview.lookups.pendingPurchaseOrders, poId]
  );

  const selectedPickList = useMemo(
    () => overview.lookups.openPickLists.find((p: any) => p.id === pickListId) || null,
    [overview.lookups.openPickLists, pickListId]
  );

  const selectedCountSession = useMemo(
    () => overview.lookups.activeCountSessions.find((s: any) => s.id === countSessionId) || null,
    [overview.lookups.activeCountSessions, countSessionId]
  );

  const handleRegisterBarcode = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg(null);
    const effectiveFmt: BarcodeFormat =
      formEntityType === 'BATCH_QR' || formEntityType === 'LOCATION_QR' ? 'QR' : formFormat;

    if (!formAutoGen && !manualFormatCheck.valid) {
      setMsg({ text: manualFormatCheck.error || 'Invalid barcode value.', type: 'error' });
      return;
    }

    try {
      const created = await apiFetch('/barcode/register', {
        method: 'POST',
        body: JSON.stringify({
          entityType: formEntityType,
          barcodeFormat: effectiveFmt,
          barcodeValue: formAutoGen ? null : formValue.trim(),
          autoGenerate: formAutoGen,
          productId: ['SKU', 'CARTON', 'BATCH_QR'].includes(formEntityType) ? formProductId || null : null,
          unitId: ['SKU', 'CARTON'].includes(formEntityType) ? formUnitId || null : null,
          unitsPerScan: formEntityType === 'CARTON' ? Number(formUnitsPerScan || 1) : 1,
          batchId: formEntityType === 'BATCH_QR' ? formBatchId || null : null,
          warehouseId: formEntityType === 'LOCATION_QR' ? formWarehouseId || null : null,
          zoneId: formEntityType === 'LOCATION_QR' ? formZoneId || null : null,
          binId: formEntityType === 'LOCATION_QR' ? formBinId || null : null,
          labelTitle: formLabelTitle.trim() || null,
          isPrimary: formEntityType === 'SKU' ? formIsPrimary : false,
        }),
      });
      setCreateOpen(false);
      setFormValue('');
      setFormLabelTitle('');
      setMsg({
        text: `Registered ${created.entityType} (${created.barcodeFormat}): ${created.barcodeValue}`,
        type: 'success',
      });
      await loadOverview();
    } catch (err: any) {
      setMsg({ text: err.message || 'Failed to register barcode.', type: 'error' });
    }
  };

  const handleBulkGenerate = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg(null);
    try {
      const res = await apiFetch('/barcode/generate-bulk', {
        method: 'POST',
        body: JSON.stringify({
          mode: bulkMode,
          format: bulkFormat,
          warehouseId: bulkWarehouseId || null,
        }),
      });
      setBulkOpen(false);
      setMsg({
        text: `Bulk generation complete: ${res.createdCount} new codes created, ${res.skippedCount} already covered.`,
        type: 'success',
      });
      await loadOverview();
    } catch (err: any) {
      setMsg({ text: err.message || 'Bulk generation failed.', type: 'error' });
    }
  };

  const handleDeactivateBarcode = async (id: string, value: string) => {
    setMsg(null);
    try {
      await apiFetch(`/barcode/${id}`, { method: 'DELETE' });
      setMsg({ text: `Deactivated barcode ${value}.`, type: 'success' });
      await loadOverview();
    } catch (err: any) {
      setMsg({ text: err.message || 'Failed to deactivate barcode.', type: 'error' });
    }
  };

  const handleScanLookup = async (rawCode: string) => {
    const code = rawCode.trim();
    if (!code) return;
    setMsg(null);
    try {
      const effectiveWh =
        scanMode === 'PURCHASE_RECEIVING' && selectedPo
          ? selectedPo.warehouseId
          : scanMode === 'STOCK_TRANSFER'
            ? trSrcWhId || null
            : scanMode === 'SALES_PICKING' && selectedPickList
              ? selectedPickList.warehouseId
              : scanMode === 'STOCK_COUNT' && selectedCountSession
                ? selectedCountSession.warehouseId
                : scanWhFilter || null;

      const resolved = await apiFetch('/barcode/scan/resolve', {
        method: 'POST',
        body: JSON.stringify({
          barcodeValue: code,
          warehouseId: effectiveWh,
          scanContext: scanMode,
          logScan: scanMode === 'LOOKUP',
        }),
      });
      setLastResolved(resolved);
      setScanInput('');

      // For operational contexts, auto-stage valid product/carton/batch scans or location scans
      if (scanMode !== 'LOOKUP') {
        if (resolved.entityType === 'LOCATION_QR' && resolved.bin) {
          if (scanMode === 'PURCHASE_RECEIVING') {
            setPoTargetBinId(resolved.bin.id);
            setMsg({ text: `Target Put-Away Bin set to ${resolved.bin.binCode}`, type: 'success' });
          } else if (scanMode === 'STOCK_TRANSFER') {
            if (!trSrcLocCode) setTrSrcLocCode(resolved.rawCode);
            else setTrDstLocCode(resolved.rawCode);
          } else {
            setMsg({ text: `Scanned Location Bin: ${resolved.bin.binCode}`, type: 'success' });
          }
        } else if (resolved.product) {
          // Block expired batches upfront visually in Picking & Transfer modes
          if (
            (scanMode === 'SALES_PICKING' || scanMode === 'STOCK_TRANSFER') &&
            resolved.batch?.isExpired
          ) {
            setMsg({
              text: `Expired batch blocked: ${resolved.batch.batchNumber} expired on ${resolved.batch.expiryDate}.`,
              type: 'error',
            });
            return;
          }

          setStagedScans((prev) => {
            const matchIdx = prev.findIndex(
              (s) =>
                s.barcodeValue === resolved.rawCode &&
                (scanMode !== 'STOCK_COUNT' || s.condition === countCondition)
            );
            if (matchIdx >= 0) {
              const next = [...prev];
              next[matchIdx] = { ...next[matchIdx], scanCount: next[matchIdx].scanCount + 1 };
              return next;
            }
            return [
              ...prev,
              {
                id: `${Date.now()}-${Math.random()}`,
                barcodeValue: resolved.rawCode,
                scanCount: 1,
                entityType: resolved.entityType,
                unitsPerScan: Number(resolved.unitsPerScan || 1),
                productId: resolved.product.id,
                sku: resolved.product.sku,
                productName: resolved.product.name,
                batchId: resolved.batch?.id,
                batchNumber: resolved.batch?.batchNumber,
                expiryDate: resolved.batch?.expiryDate,
                expiryStatus: resolved.batch?.expiryStatus,
                condition: countCondition,
                mode: countEntryMode,
              },
            ];
          });
        }
      }
    } catch (err: any) {
      setLastResolved(null);
      setMsg({ text: err.message || 'Scan resolution failed.', type: 'error' });
      await loadOverview();
    } finally {
      scanInputRef.current?.focus();
    }
  };

  const stopCamera = () => {
    if (cameraStreamRef.current) {
      cameraStreamRef.current.getTracks().forEach((t) => t.stop());
      cameraStreamRef.current = null;
    }
    setCameraActive(false);
  };

  const startCameraScan = async () => {
    const Detector = (window as any).BarcodeDetector;
    if (!Detector) {
      setMsg({
        text: 'Browser camera BarcodeDetector API is not available in this browser. Use a USB/Bluetooth hardware scanner or enter a code manually.',
        type: 'error',
      });
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      cameraStreamRef.current = stream;
      setCameraActive(true);
      setTimeout(() => {
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          videoRef.current.play();
          const detector = new Detector({
            formats: ['ean_13', 'ean_8', 'code_128', 'qr_code'],
          });
          const tick = async () => {
            if (!cameraStreamRef.current || !videoRef.current) return;
            try {
              const codes = await detector.detect(videoRef.current);
              if (codes && codes.length > 0 && codes[0].rawValue) {
                stopCamera();
                await handleScanLookup(codes[0].rawValue);
                return;
              }
            } catch {
              // continue polling
            }
            if (cameraStreamRef.current) requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        }
      }, 150);
    } catch (err: any) {
      stopCamera();
      setMsg({ text: err.message || 'Unable to access camera.', type: 'error' });
    }
  };

  const handleCommitPurchaseScan = async (verifyOnly: boolean) => {
    if (!poId || stagedScans.length === 0) return;
    setMsg(null);
    try {
      const res = await apiFetch('/barcode/scan/purchase-receive', {
        method: 'POST',
        body: JSON.stringify({
          purchaseId: poId,
          supplierInvoiceNo: poInvoiceNo,
          receivedDate: poRecDate,
          defaultBatchNumber: poBatchNo || null,
          defaultExpiryDate: poExpiryDate || null,
          targetBinId: poTargetBinId || null,
          autoCompletePutAway: poAutoPutAway,
          verifyOnly,
          scans: stagedScans.map((s) => ({
            barcodeValue: s.barcodeValue,
            scanCount: s.scanCount,
          })),
        }),
      });
      setPoVerificationResult(res);
      if (res.committed) {
        setStagedScans([]);
        setMsg({
          text: `GRN ${res.grn.grnNumber} posted via barcode scan (${res.poStatus}).`,
          type: 'success',
        });
        await loadOverview();
      } else {
        setMsg({ text: 'PO verification passed. Ready to commit GRN.', type: 'success' });
      }
    } catch (err: any) {
      setMsg({ text: err.message || 'PO scan receiving failed.', type: 'error' });
      await loadOverview();
    }
  };

  const handleCommitStockTransferScan = async () => {
    if (!trSrcWhId || !trDstWhId || stagedScans.length === 0) return;
    setMsg(null);
    try {
      const res = await apiFetch('/barcode/scan/stock-transfer', {
        method: 'POST',
        body: JSON.stringify({
          sourceWarehouseId: trSrcWhId,
          destWarehouseId: trDstWhId,
          sourceLocationCode: trSrcLocCode || null,
          destLocationCode: trDstLocCode || null,
          notes: trNotes || null,
          scans: stagedScans.map((s) => ({
            barcodeValue: s.barcodeValue,
            scanCount: s.scanCount,
            batchId: s.batchId || null,
          })),
        }),
      });
      setStagedScans([]);
      setMsg({
        text: `Warehouse Transfer ${res.transfer.transferNumber} completed (${res.movedItems.length} batch allocation(s)).`,
        type: 'success',
      });
      await loadOverview();
    } catch (err: any) {
      setMsg({ text: err.message || 'Stock transfer scan failed.', type: 'error' });
      await loadOverview();
    }
  };

  const handleCommitSalesPickScan = async () => {
    if (!pickListId || stagedScans.length === 0) return;
    setMsg(null);
    try {
      const res = await apiFetch('/barcode/scan/sales-pick', {
        method: 'POST',
        body: JSON.stringify({
          pickListId,
          finalizePick: pickFinalize,
          scans: stagedScans.map((s) => ({
            barcodeValue: s.barcodeValue,
            scanCount: s.scanCount,
          })),
        }),
      });
      setStagedScans([]);
      setMsg({
        text: `Pick List ${res.pickList.pickNumber} updated (${res.pickList.status}, Picked ${res.totalPickedBaseQty} units).`,
        type: 'success',
      });
      await loadOverview();
    } catch (err: any) {
      setMsg({ text: err.message || 'Sales picking scan failed.', type: 'error' });
      await loadOverview();
    }
  };

  const handleCommitStockCountScan = async () => {
    if (!countSessionId || stagedScans.length === 0) return;
    setMsg(null);
    try {
      const res = await apiFetch('/barcode/scan/stock-count', {
        method: 'POST',
        body: JSON.stringify({
          sessionId: countSessionId,
          scans: stagedScans.map((s) => ({
            barcodeValue: s.barcodeValue,
            scanCount: s.scanCount,
            condition: s.condition || 'GOOD',
            mode: s.mode || 'ADD',
            batchId: s.batchId || null,
          })),
        }),
      });
      setStagedScans([]);
      setMsg({
        text: `Recorded counts into ${res.session.sessionNumber} (${res.session.countedLines} lines counted, status: ${res.session.status}).`,
        type: 'success',
      });
      await loadOverview();
    } catch (err: any) {
      setMsg({ text: err.message || 'Physical count scan failed.', type: 'error' });
      await loadOverview();
    }
  };

  const addToPrintQueue = (row: any) => {
    const prod = row.productId ? productMap.get(row.productId) : null;
    setPrintQueue((prev) => {
      const existing = prev.find((q) => q.id === row.id);
      if (existing) {
        return prev.map((q) => (q.id === row.id ? { ...q, copies: q.copies + 1 } : q));
      }
      return [
        ...prev,
        {
          id: row.id,
          barcodeValue: row.barcodeValue,
          barcodeFormat: row.barcodeFormat,
          entityType: row.entityType,
          labelTitle: row.labelTitle,
          sku: row.sku,
          productName: row.productName,
          batchNumber: row.batchNumber,
          expiryDate: row.expiryDate,
          warehouseCode: row.warehouseCode,
          zoneCode: row.zoneCode,
          binCode: row.binCode,
          unitsPerScan: Number(row.unitsPerScan || 1),
          mrp: prod?.mrp ?? null,
          copies: 1,
        },
      ];
    });
    setMsg({ text: `Added ${row.barcodeValue} to Label Printing Studio queue.`, type: 'success' });
  };

  const handlePrintAllLabels = async () => {
    if (printQueue.length === 0) return;
    try {
      if (overview.permissions.canPrint) {
        await apiFetch('/barcode/print-log', {
          method: 'POST',
          body: JSON.stringify({
            items: printQueue.map((q) => ({ id: q.id, copies: q.copies })),
          }),
        });
      }
      window.print();
      await loadOverview();
    } catch (err: any) {
      setMsg({ text: err.message || 'Failed to log label printing.', type: 'error' });
    }
  };

  const flattenedPrintLabels = useMemo(() => {
    const list: Array<PrintQueueItem & { copyIndex: number }> = [];
    for (const q of printQueue) {
      const c = Math.max(1, Math.min(200, Number(q.copies || 1)));
      for (let i = 0; i < c; i++) {
        list.push({ ...q, copyIndex: i + 1 });
      }
    }
    return list;
  }, [printQueue]);

  const s = overview.summary || {};

  return (
    <div className="space-y-5">
      <div className="no-print">
        <PageHeader
          title="Barcode & QR Code Management"
          subtitle="GS1 EAN-13, EAN-8, Code 128 & Batch/Location QR generation, live verification scanning, and label printing"
          exportData={filteredRegistry}
          exportFilename="barcode-registry.csv"
          primaryAction={
            overview.permissions.canCreate
              ? { label: 'Register / Generate Code', onClick: () => setCreateOpen(true) }
              : undefined
          }
        />

        <div className="flex flex-wrap items-center justify-end gap-2 -mt-2 mb-3">
          <button
            type="button"
            onClick={loadOverview}
            disabled={loading}
            className="px-3 py-1.5 text-xs font-medium border border-slate-300 bg-white hover:bg-slate-50 rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
          <button
            type="button"
            onClick={() => {
              setSubTab('scanner');
              setTimeout(() => scanInputRef.current?.focus(), 80);
            }}
            className="px-3 py-1.5 text-xs font-medium border border-slate-300 bg-white hover:bg-slate-50 rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
          >
            <ScanLine className="w-3.5 h-3.5 text-[#059669]" />
            Scanner Workbench
          </button>
          {overview.permissions.canCreate && (
            <button
              type="button"
              onClick={() => setBulkOpen(true)}
              className="px-3 py-1.5 text-xs font-medium border border-slate-300 bg-white hover:bg-slate-50 rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
            >
              <Layers className="w-3.5 h-3.5 text-[#059669]" />
              Bulk Generate
            </button>
          )}
        </div>

        {msg && (
          <div className="mt-4">
            <FeedbackBanner
              message={msg.text}
              type={msg.type}
              onDismiss={() => setMsg(null)}
            />
          </div>
        )}

        {/* KPI Cards */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mt-4">
          <StatTile
            label="Registered Barcodes"
            value={formatNumber(s.totalCodes ?? 0)}
            meta={`${formatNumber(s.skuCodes ?? 0)} SKU · ${formatNumber(s.cartonCodes ?? 0)} Carton`}
          />
          <StatTile
            label="Batch & Location QRs"
            value={formatNumber((s.batchQrCodes ?? 0) + (s.locationQrCodes ?? 0))}
            meta={`${formatNumber(s.batchQrCodes ?? 0)} Batch · ${formatNumber(s.locationQrCodes ?? 0)} Bin (${formatNumber(s.expiredBatchQrs ?? 0)} Expired)`}
            tone={(s.expiredBatchQrs ?? 0) > 0 ? 'crimson' : 'emerald'}
          />
          <StatTile
            label="Scans Today"
            value={formatNumber(s.scansToday ?? 0)}
            meta={`${formatNumber(s.rejectedScansToday ?? 0)} validation rejections today`}
            tone={(s.rejectedScansToday ?? 0) > 0 ? 'amber' : 'neutral'}
          />
          <StatTile
            label="Labels Printed"
            value={formatNumber(s.totalPrints ?? 0)}
            meta={`${formatNumber(s.missingSkuProducts ?? 0)} SKUs without registered barcode`}
          />
        </div>

        {/* Navigation Tabs */}
        <div className="mt-5 border-b border-slate-200 flex items-center gap-1 overflow-x-auto">
          {[
            { id: 'registry', label: 'Barcode & QR Registry' },
            { id: 'scanner', label: 'Scanner & Verification Workbench' },
            { id: 'print_studio', label: `Label Printing Studio (${printQueue.length})` },
            { id: 'logs', label: 'Scan Activity Logs' },
          ].map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setSubTab(t.id as SubTab)}
              className={`px-4 py-2.5 text-xs font-semibold border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                subTab === t.id
                  ? 'border-[#059669] text-[#14532D]'
                  : 'border-transparent text-slate-600 hover:text-slate-900'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      {/* ===================================================================== */}
      {/* TAB 1: BARCODE & QR REGISTRY                                          */}
      {/* ===================================================================== */}
      {subTab === 'registry' && (
        <div className="space-y-4 no-print">
          <div className="bg-white border border-slate-200 rounded-lg p-3.5 flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <select
                value={entityFilter}
                onChange={(e) => setEntityFilter(e.target.value)}
                className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-md bg-white"
              >
                <option value="ALL">All Types</option>
                <option value="SKU">Product SKU</option>
                <option value="CARTON">Carton / Box</option>
                <option value="BATCH_QR">Batch QR</option>
                <option value="LOCATION_QR">Location QR</option>
              </select>
              <select
                value={formatFilter}
                onChange={(e) => setFormatFilter(e.target.value)}
                className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-md bg-white"
              >
                <option value="ALL">All Standards</option>
                <option value="EAN13">EAN-13</option>
                <option value="EAN8">EAN-8</option>
                <option value="CODE128">Code 128</option>
                <option value="QR">QR Code</option>
              </select>
            </div>

            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search code, SKU, product, batch, or bin..."
              className="w-full sm:w-72 px-3 py-1.5 text-xs border border-slate-300 rounded-md"
            />
          </div>

          <DataTable
            columns={[
              {
                key: 'barcodeValue',
                header: 'Code & Standard',
                render: (r: any) => (
                  <div>
                    <div className="font-mono-num font-semibold text-slate-900">{r.barcodeValue}</div>
                    <div className="text-[11px] text-slate-500 mt-0.5">
                      {r.entityType.replace('_', ' ')} · {r.barcodeFormat}
                      {r.isPrimary ? ' · Primary' : ''}
                    </div>
                  </div>
                ),
              },
              {
                key: 'mappedEntity',
                header: 'Mapped Product / Batch / Location',
                render: (r: any) => (
                  <div>
                    <div className="font-medium text-slate-900">{r.labelTitle}</div>
                    <div className="text-[11px] text-slate-500">
                      {r.sku && <span>SKU: {r.sku} </span>}
                      {r.batchNumber && <span>· Batch: {r.batchNumber} </span>}
                      {r.binCode && <span>· Bin: {r.warehouseCode}/{r.zoneCode}/{r.binCode}</span>}
                    </div>
                  </div>
                ),
              },
              {
                key: 'unitsPerScan',
                header: 'Units / Scan',
                align: 'right' as const,
                render: (r: any) => (
                  <span className="font-mono-num text-slate-800">
                    {r.entityType === 'LOCATION_QR' ? '—' : `${formatNumber(r.unitsPerScan, 0)} ${r.unitCode || 'PCS'}`}
                  </span>
                ),
              },
              {
                key: 'expiryStatus',
                header: 'Batch / Expiry Check',
                render: (r: any) => {
                  if (!r.batchNumber) return <span className="text-slate-400">—</span>;
                  const tone =
                    r.expiryStatus === 'EXPIRED'
                      ? 'text-red-700 font-semibold'
                      : r.expiryStatus === 'NEAR_EXPIRY'
                        ? 'text-amber-700 font-semibold'
                        : 'text-[#059669] font-medium';
                  return (
                    <div>
                      <span className={tone}>{r.expiryStatus}</span>
                      <div className="text-[11px] text-slate-500 font-mono-num">
                        {r.expiryDate ? formatPKTDate(r.expiryDate) : 'No Expiry'}
                      </div>
                    </div>
                  );
                },
              },
              {
                key: 'printCount',
                header: 'Prints',
                align: 'right' as const,
                render: (r: any) => (
                  <span className="font-mono-num text-slate-700">{formatNumber(r.printCount || 0)}</span>
                ),
              },
              {
                key: 'actions',
                header: 'Actions',
                align: 'right' as const,
                render: (r: any) => (
                  <div className="flex items-center justify-end gap-1.5">
                    <button
                      type="button"
                      onClick={() => setPreviewItem(r)}
                      className="px-2 py-1 text-[11px] font-medium border border-slate-300 rounded hover:bg-slate-50 whitespace-nowrap shrink-0"
                    >
                      Preview
                    </button>
                    <button
                      type="button"
                      onClick={() => addToPrintQueue(r)}
                      className="px-2 py-1 text-[11px] font-medium border border-slate-300 rounded hover:bg-slate-50 inline-flex items-center gap-1 whitespace-nowrap shrink-0"
                    >
                      <Printer className="w-3 h-3" />
                      Queue
                    </button>
                    {overview.permissions.canDelete && (
                      <button
                        type="button"
                        onClick={() => handleDeactivateBarcode(r.id, r.barcodeValue)}
                        className="p-1 text-slate-400 hover:text-red-600 rounded"
                        title="Deactivate barcode"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                ),
              },
            ]}
            rows={filteredRegistry}
            emptyMessage="No barcodes or QR codes registered yet. Click Register / Generate Code or Bulk Generate to begin."
          />
        </div>
      )}

      {/* ===================================================================== */}
      {/* TAB 2: UNIFIED SCANNER & VERIFICATION WORKBENCH                       */}
      {/* ===================================================================== */}
      {subTab === 'scanner' && (
        <div className="space-y-4 no-print">
          {/* Operational Context Tabs (Strictly permission-filtered per Rule 4) */}
          <div className="bg-white border border-slate-200 rounded-lg p-3 flex flex-wrap items-center gap-2">
            {[
              { id: 'LOOKUP', label: 'Lookup & Expiry Verification', allowed: true, icon: ScanLine },
              {
                id: 'PURCHASE_RECEIVING',
                label: 'Purchase Receiving Scan',
                allowed: overview.permissions.canReceivePo,
                icon: PackageCheck,
              },
              {
                id: 'STOCK_TRANSFER',
                label: 'Stock Transfer Scan',
                allowed: overview.permissions.canTransferStock,
                icon: Truck,
              },
              {
                id: 'SALES_PICKING',
                label: 'Sales Picking Scan',
                allowed: overview.permissions.canPickSales,
                icon: CheckCircle2,
              },
              {
                id: 'STOCK_COUNT',
                label: 'Physical Stock Count Scan',
                allowed: overview.permissions.canCountStock,
                icon: ClipboardCheck,
              },
            ]
              .filter((m) => m.allowed)
              .map((m) => {
                const Icon = m.icon;
                const active = scanMode === m.id;
                return (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => {
                      setScanMode(m.id as ScanMode);
                      setStagedScans([]);
                      setPoVerificationResult(null);
                      setTimeout(() => scanInputRef.current?.focus(), 60);
                    }}
                    className={`px-3 py-1.5 text-xs font-semibold rounded-md inline-flex items-center gap-1.5 border whitespace-nowrap shrink-0 ${
                      active
                        ? 'bg-[#14532D] text-white border-[#14532D]'
                        : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
                    }`}
                  >
                    <Icon className="w-3.5 h-3.5" />
                    {m.label}
                  </button>
                );
              })}
          </div>

          {/* Hardware / Manual / Camera Scan Input Bar */}
          <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-3">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                handleScanLookup(scanInput);
              }}
              className="flex flex-col sm:flex-row gap-2.5"
            >
              <div className="relative flex-1">
                <ScanLine className="w-4 h-4 text-[#059669] absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  ref={scanInputRef}
                  type="text"
                  value={scanInput}
                  onChange={(e) => setScanInput(e.target.value)}
                  placeholder="Scan barcode / QR with USB/Bluetooth scanner or type EAN-13, EAN-8, Code 128, BQR:..., LQR:... and press Enter"
                  className="w-full pl-9 pr-3 py-2 text-xs font-mono-num border border-slate-300 rounded-md focus:outline-none focus:border-[#059669]"
                />
              </div>

              {scanMode === 'LOOKUP' && (
                <select
                  value={scanWhFilter}
                  onChange={(e) => setScanWhFilter(e.target.value)}
                  className="px-2.5 py-2 text-xs border border-slate-300 rounded-md bg-white sm:w-52"
                >
                  <option value="">All Warehouses (Stock Check)</option>
                  {overview.lookups.warehouses.map((w: any) => (
                    <option key={w.id} value={w.id}>
                      {w.name}
                    </option>
                  ))}
                </select>
              )}

              <button
                type="submit"
                className="px-4 py-2 text-xs font-semibold bg-[#14532D] hover:bg-[#0F3F22] text-white rounded-md whitespace-nowrap shrink-0"
              >
                {scanMode === 'LOOKUP' ? 'Verify Code' : 'Scan & Stage'}
              </button>

              <button
                type="button"
                onClick={cameraActive ? stopCamera : startCameraScan}
                className="px-3 py-2 text-xs font-medium border border-slate-300 bg-white hover:bg-slate-50 rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
              >
                <Camera className="w-3.5 h-3.5 text-[#059669]" />
                {cameraActive ? 'Stop Camera' : 'Camera Scan'}
              </button>
            </form>

            {/* Quick pick from registered codes for rapid verification */}
            {overview.registry.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600">
                <span className="font-medium">Quick Test Scan:</span>
                <select
                  value=""
                  onChange={(e) => {
                    if (e.target.value) handleScanLookup(e.target.value);
                  }}
                  className="px-2.5 py-1 text-xs border border-slate-300 rounded bg-slate-50 max-w-md"
                >
                  <option value="">Select a registered barcode / QR to simulate scan...</option>
                  {overview.registry.slice(0, 60).map((r) => (
                    <option key={r.id} value={r.barcodeValue}>
                      [{r.entityType}] {r.barcodeValue} — {r.labelTitle}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {cameraActive && (
              <div className="border border-slate-200 rounded-md p-2 bg-slate-900 max-w-sm">
                <video ref={videoRef} className="w-full rounded" muted playsInline />
              </div>
            )}
          </div>

          {/* Live Lookup Verification Result Panel */}
          {lastResolved && (
            <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-3">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <div className="text-[11px] font-semibold uppercase tracking-wide text-[#059669]">
                    Verified {lastResolved.entityType?.replace('_', ' ')}
                  </div>
                  <h3 className="text-base font-bold text-slate-900 mt-0.5">
                    {lastResolved.product
                      ? `${lastResolved.product.name} (${lastResolved.product.sku})`
                      : lastResolved.bin
                        ? `Bin ${lastResolved.bin.binCode} — ${lastResolved.warehouse?.name}`
                        : lastResolved.rawCode}
                  </h3>
                  <div className="text-xs text-slate-600 font-mono-num mt-0.5">
                    Code: {lastResolved.rawCode} · Scan Factor: {lastResolved.unitsPerScan} base unit(s)
                  </div>
                </div>

                {lastResolved.batch && (
                  <div
                    className={`px-3 py-2 rounded-md border text-xs ${
                      lastResolved.batch.isExpired
                        ? 'bg-red-50 border-red-200 text-red-800'
                        : lastResolved.batch.isNearExpiry
                          ? 'bg-amber-50 border-amber-200 text-amber-800'
                          : 'bg-emerald-50 border-emerald-200 text-emerald-800'
                    }`}
                  >
                    <div className="font-semibold flex items-center gap-1.5">
                      {lastResolved.batch.isExpired ? (
                        <XCircle className="w-4 h-4" />
                      ) : lastResolved.batch.isNearExpiry ? (
                        <AlertTriangle className="w-4 h-4" />
                      ) : (
                        <CheckCircle2 className="w-4 h-4" />
                      )}
                      Batch {lastResolved.batch.batchNumber} · {lastResolved.batch.expiryStatus}
                    </div>
                    <div className="text-[11px] mt-0.5 font-mono-num">
                      Expiry: {lastResolved.batch.expiryDate ? formatPKTDate(lastResolved.batch.expiryDate) : 'None'}
                      {lastResolved.batch.daysToExpiry !== null && ` (${lastResolved.batch.daysToExpiry} days)`}
                    </div>
                  </div>
                )}
              </div>

              {lastResolved.warehouseStockSummary?.length > 0 && (
                <div className="border-t border-slate-100 pt-3">
                  <div className="text-xs font-semibold text-slate-700 mb-2">
                    Live Warehouse Batch Availability
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                    {lastResolved.warehouseStockSummary.map((b: any, i: number) => (
                      <div key={i} className="border border-slate-200 rounded p-2 text-xs bg-slate-50">
                        <div className="font-medium text-slate-900">{b.warehouseName}</div>
                        <div className="text-[11px] text-slate-600 font-mono-num">
                          Batch {b.batchNumber} · Exp: {b.expiryDate || 'N/A'} ({b.expiryStatus})
                        </div>
                        <div className="text-xs font-mono-num font-semibold text-[#14532D] mt-1">
                          Avail: {formatNumber(b.availableQty, 0)} · Reserved: {formatNumber(b.reservedQty, 0)}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {lastResolved.binStockSummary?.length > 0 && (
                <div className="border-t border-slate-100 pt-3">
                  <div className="text-xs font-semibold text-slate-700 mb-2">
                    Stock Stored in Bin {lastResolved.bin?.binCode}
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {lastResolved.binStockSummary.map((b: any, i: number) => (
                      <div key={i} className="border border-slate-200 rounded p-2 text-xs bg-slate-50">
                        <div className="font-medium text-slate-900">
                          {b.productName} ({b.sku})
                        </div>
                        <div className="text-[11px] text-slate-600 font-mono-num">
                          Batch {b.batchNumber} · Qty: {formatNumber(b.qtyBaseUnits, 0)} · {b.expiryStatus}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Context-Specific Operational Controls & Staged Scan Tray */}
          {scanMode !== 'LOOKUP' && (
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
              {/* Left: Operational Header Config */}
              <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-3">
                {scanMode === 'PURCHASE_RECEIVING' && (
                  <>
                    <h3 className="text-sm font-bold text-slate-900">Purchase Order Scan-Receive</h3>
                    <div>
                      <label className="block text-[11px] font-medium text-slate-600 mb-1">Approved / Open PO</label>
                      <select
                        value={poId}
                        onChange={(e) => {
                          setPoId(e.target.value);
                          setPoVerificationResult(null);
                        }}
                        className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-md"
                      >
                        <option value="">Select Purchase Order...</option>
                        {overview.lookups.pendingPurchaseOrders.map((p: any) => (
                          <option key={p.id} value={p.id}>
                            {p.poNumber} — {p.supplierName} ({p.warehouseName})
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <label className="block text-[11px] font-medium text-slate-600 mb-1">Supplier Invoice #</label>
                        <input
                          type="text"
                          value={poInvoiceNo}
                          onChange={(e) => setPoInvoiceNo(e.target.value)}
                          className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-md"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-medium text-slate-600 mb-1">Received Date</label>
                        <input
                          type="date"
                          value={poRecDate}
                          onChange={(e) => setPoRecDate(e.target.value)}
                          className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-md"
                        />
                      </div>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <label className="block text-[11px] font-medium text-slate-600 mb-1">Batch Number</label>
                        <input
                          type="text"
                          value={poBatchNo}
                          onChange={(e) => setPoBatchNo(e.target.value)}
                          placeholder="Auto if blank"
                          className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-md"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-medium text-slate-600 mb-1">Expiry Date</label>
                        <input
                          type="date"
                          value={poExpiryDate}
                          onChange={(e) => setPoExpiryDate(e.target.value)}
                          className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-md"
                        />
                      </div>
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium text-slate-600 mb-1">Put-Away Target Bin (or scan Bin QR)</label>
                      <select
                        value={poTargetBinId}
                        onChange={(e) => setPoTargetBinId(e.target.value)}
                        className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-md"
                      >
                        <option value="">Pending Put-Away Queue</option>
                        {overview.lookups.bins
                          .filter((b: any) => !selectedPo || b.warehouseId === selectedPo.warehouseId)
                          .map((b: any) => (
                            <option key={b.id} value={b.id}>
                              {b.zoneCode} / {b.binCode}
                            </option>
                          ))}
                      </select>
                    </div>
                    <label className="flex items-center gap-2 text-xs text-slate-700">
                      <input
                        type="checkbox"
                        checked={poAutoPutAway}
                        onChange={(e) => setPoAutoPutAway(e.target.checked)}
                      />
                      Auto-complete bin put-away on GRN confirm
                    </label>
                    {selectedPo && (
                      <div className="border-t border-slate-100 pt-2 text-[11px] space-y-1">
                        <div className="font-semibold text-slate-700">Expected PO Items:</div>
                        {selectedPo.items.map((it: any) => (
                          <div key={it.id} className="flex justify-between font-mono-num text-slate-600">
                            <span className="truncate pr-2">{it.sku}</span>
                            <span>Rem: {formatNumber(it.remainingBaseQty, 0)} / {formatNumber(it.orderedBaseQty, 0)}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </>
                )}

                {scanMode === 'STOCK_TRANSFER' && (
                  <>
                    <h3 className="text-sm font-bold text-slate-900">Warehouse Stock Transfer Scan</h3>
                    <div>
                      <label className="block text-[11px] font-medium text-slate-600 mb-1">Source Warehouse</label>
                      <select
                        value={trSrcWhId}
                        onChange={(e) => setTrSrcWhId(e.target.value)}
                        className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-md"
                      >
                        {overview.lookups.warehouses.map((w: any) => (
                          <option key={w.id} value={w.id}>
                            {w.name}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium text-slate-600 mb-1">Destination Warehouse</label>
                      <select
                        value={trDstWhId}
                        onChange={(e) => setTrDstWhId(e.target.value)}
                        className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-md"
                      >
                        {overview.lookups.allWarehouses.map((w: any) => (
                          <option key={w.id} value={w.id}>
                            {w.name}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <label className="block text-[11px] font-medium text-slate-600 mb-1">Source Bin QR (Opt.)</label>
                        <input
                          type="text"
                          value={trSrcLocCode}
                          onChange={(e) => setTrSrcLocCode(e.target.value)}
                          placeholder="LQR:..."
                          className="w-full px-2 py-1.5 text-xs font-mono-num border border-slate-300 rounded-md"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-medium text-slate-600 mb-1">Dest Bin QR (Opt.)</label>
                        <input
                          type="text"
                          value={trDstLocCode}
                          onChange={(e) => setTrDstLocCode(e.target.value)}
                          placeholder="LQR:..."
                          className="w-full px-2 py-1.5 text-xs font-mono-num border border-slate-300 rounded-md"
                        />
                      </div>
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium text-slate-600 mb-1">Transfer Notes</label>
                      <input
                        type="text"
                        value={trNotes}
                        onChange={(e) => setTrNotes(e.target.value)}
                        placeholder="Optional reference..."
                        className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-md"
                      />
                    </div>
                  </>
                )}

                {scanMode === 'SALES_PICKING' && (
                  <>
                    <h3 className="text-sm font-bold text-slate-900">Sales Pick List Scan</h3>
                    <div>
                      <label className="block text-[11px] font-medium text-slate-600 mb-1">Open Pick List</label>
                      <select
                        value={pickListId}
                        onChange={(e) => setPickListId(e.target.value)}
                        className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-md"
                      >
                        <option value="">Select Pick List...</option>
                        {overview.lookups.openPickLists.map((p: any) => (
                          <option key={p.id} value={p.id}>
                            {p.pickNumber} ({p.pickingStrategy} · {p.warehouseName})
                          </option>
                        ))}
                      </select>
                    </div>
                    <label className="flex items-center gap-2 text-xs text-slate-700">
                      <input
                        type="checkbox"
                        checked={pickFinalize}
                        onChange={(e) => setPickFinalize(e.target.checked)}
                      />
                      Finalize pick list immediately on submit
                    </label>
                    {selectedPickList && (
                      <div className="border-t border-slate-100 pt-2 text-[11px] space-y-1.5">
                        <div className="font-semibold text-slate-700">Pick List Requirements:</div>
                        {selectedPickList.items.map((it: any) => (
                          <div key={it.id} className="border border-slate-100 rounded p-1.5 bg-slate-50">
                            <div className="font-medium text-slate-800">
                              {it.sku} · Batch {it.batchNumber}
                            </div>
                            <div className="flex justify-between font-mono-num text-slate-600">
                              <span>Bin: {it.binCode || 'Any'}</span>
                              <span>
                                Picked {formatNumber(it.pickedBaseQty, 0)} / {formatNumber(it.requestedBaseQty, 0)}
                              </span>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </>
                )}

                {scanMode === 'STOCK_COUNT' && (
                  <>
                    <h3 className="text-sm font-bold text-slate-900">Physical Stock Count Scan</h3>
                    <div>
                      <label className="block text-[11px] font-medium text-slate-600 mb-1">Active Count Session</label>
                      <select
                        value={countSessionId}
                        onChange={(e) => setCountSessionId(e.target.value)}
                        className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-md"
                      >
                        <option value="">Select Count Session...</option>
                        {overview.lookups.activeCountSessions.map((s: any) => (
                          <option key={s.id} value={s.id}>
                            {s.sessionNumber} — {s.title} ({s.status})
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <label className="block text-[11px] font-medium text-slate-600 mb-1">Condition Bucket</label>
                        <select
                          value={countCondition}
                          onChange={(e) => setCountCondition(e.target.value as any)}
                          className="w-full px-2 py-1.5 text-xs border border-slate-300 rounded-md"
                        >
                          <option value="GOOD">Good Sellable</option>
                          <option value="DAMAGED">Damaged</option>
                          <option value="EXPIRED">Expired</option>
                        </select>
                      </div>
                      <div>
                        <label className="block text-[11px] font-medium text-slate-600 mb-1">Scan Mode</label>
                        <select
                          value={countEntryMode}
                          onChange={(e) => setCountEntryMode(e.target.value as any)}
                          className="w-full px-2 py-1.5 text-xs border border-slate-300 rounded-md"
                        >
                          <option value="ADD">Add to Count</option>
                          <option value="SET">Overwrite Qty</option>
                        </select>
                      </div>
                    </div>
                    {selectedCountSession && (
                      <div className="border-t border-slate-100 pt-2 text-[11px] space-y-1">
                        <div className="font-semibold text-slate-700">
                          Sheet Lines ({selectedCountSession.items.length}):
                        </div>
                        {selectedCountSession.items.slice(0, 8).map((it: any) => (
                          <div key={it.id} className="flex justify-between font-mono-num text-slate-600">
                            <span className="truncate pr-2">
                              {it.sku} ({it.batchNumber})
                            </span>
                            <span>
                              Sys: {formatNumber(it.systemQty, 0)} | Phys:{' '}
                              {it.physicalGoodQty === null ? '—' : formatNumber(it.physicalGoodQty + it.damagedFoundQty + it.expiredFoundQty, 0)}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </>
                )}
              </div>

              {/* Right: Staged Scans Queue */}
              <div className="lg:col-span-2 bg-white border border-slate-200 rounded-lg p-4 flex flex-col justify-between space-y-4">
                <div>
                  <div className="flex items-center justify-between mb-3">
                    <h3 className="text-sm font-bold text-slate-900">
                      Staged Scan Queue ({stagedScans.length} item{stagedScans.length === 1 ? '' : 's'})
                    </h3>
                    {stagedScans.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setStagedScans([])}
                        className="text-xs text-red-600 hover:underline"
                      >
                        Clear Queue
                      </button>
                    )}
                  </div>

                  {stagedScans.length === 0 ? (
                    <div className="border border-dashed border-slate-300 rounded-md p-8 text-center text-xs text-slate-500">
                      Scan product SKUs, Carton barcodes, or Batch QR codes above to build your verified transaction batch.
                    </div>
                  ) : (
                    <div className="overflow-x-auto border border-slate-200 rounded-md">
                      <table className="w-full text-xs">
                        <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                          <tr>
                            <th className="text-left py-2 px-3 font-semibold">Scanned Code</th>
                            <th className="text-left py-2 px-3 font-semibold">Product / Batch</th>
                            <th className="text-right py-2 px-3 font-semibold">Scan Count</th>
                            <th className="text-right py-2 px-3 font-semibold">Total Base Units</th>
                            <th className="text-right py-2 px-3 font-semibold">Remove</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {stagedScans.map((st) => (
                            <tr key={st.id}>
                              <td className="py-2 px-3 font-mono-num text-slate-800">
                                <div>{st.barcodeValue}</div>
                                <div className="text-[11px] text-slate-500">
                                  {st.entityType} ({st.unitsPerScan}x)
                                  {scanMode === 'STOCK_COUNT' && ` · ${st.condition}`}
                                </div>
                              </td>
                              <td className="py-2 px-3">
                                <div className="font-medium text-slate-900">
                                  {st.productName} ({st.sku})
                                </div>
                                {st.batchNumber && (
                                  <div className="text-[11px] text-slate-500 font-mono-num">
                                    Batch {st.batchNumber} · {st.expiryStatus}
                                  </div>
                                )}
                              </td>
                              <td className="py-2 px-3 text-right">
                                <input
                                  type="number"
                                  min={0.001}
                                  step="any"
                                  value={st.scanCount}
                                  onChange={(e) => {
                                    const val = Math.max(0.001, Number(e.target.value) || 1);
                                    setStagedScans((prev) =>
                                      prev.map((x) => (x.id === st.id ? { ...x, scanCount: val } : x))
                                    );
                                  }}
                                  className="w-20 px-2 py-1 text-right font-mono-num border border-slate-300 rounded"
                                />
                              </td>
                              <td className="py-2 px-3 text-right font-mono-num font-semibold text-[#14532D]">
                                {formatNumber(st.scanCount * st.unitsPerScan, 0)}
                              </td>
                              <td className="py-2 px-3 text-right">
                                <button
                                  type="button"
                                  onClick={() => setStagedScans((prev) => prev.filter((x) => x.id !== st.id))}
                                  className="text-slate-400 hover:text-red-600 p-1"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}

                  {poVerificationResult?.verificationLines && (
                    <div className="mt-3 p-3 bg-emerald-50 border border-emerald-200 rounded-md text-xs">
                      <div className="font-semibold text-emerald-900 mb-1">
                        PO Verification Summary ({poVerificationResult.purchaseOrder?.poNumber})
                      </div>
                      {poVerificationResult.verificationLines.map((vl: any) => (
                        <div key={vl.productId} className="flex justify-between font-mono-num text-emerald-800">
                          <span>{vl.productName} ({vl.sku})</span>
                          <span>
                            Scanned: {vl.scannedBaseQty} | Remaining After: {vl.remainingAfterScan}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="flex flex-wrap items-center justify-end gap-2 pt-3 border-t border-slate-100">
                  {scanMode === 'PURCHASE_RECEIVING' && (
                    <>
                      <button
                        type="button"
                        disabled={!poId || stagedScans.length === 0}
                        onClick={() => handleCommitPurchaseScan(true)}
                        className="px-3.5 py-2 text-xs font-medium border border-slate-300 bg-white hover:bg-slate-50 rounded-md disabled:opacity-50 whitespace-nowrap shrink-0"
                      >
                        Verify Against PO
                      </button>
                      <button
                        type="button"
                        disabled={!poId || stagedScans.length === 0}
                        onClick={() => handleCommitPurchaseScan(false)}
                        className="px-4 py-2 text-xs font-semibold bg-[#14532D] hover:bg-[#0F3F22] text-white rounded-md disabled:opacity-50 whitespace-nowrap shrink-0"
                      >
                        Confirm GRN & Put-Away
                      </button>
                    </>
                  )}
                  {scanMode === 'STOCK_TRANSFER' && (
                    <button
                      type="button"
                      disabled={!trSrcWhId || !trDstWhId || stagedScans.length === 0}
                      onClick={handleCommitStockTransferScan}
                      className="px-4 py-2 text-xs font-semibold bg-[#14532D] hover:bg-[#0F3F22] text-white rounded-md disabled:opacity-50 whitespace-nowrap shrink-0"
                    >
                      Execute Warehouse Transfer
                    </button>
                  )}
                  {scanMode === 'SALES_PICKING' && (
                    <button
                      type="button"
                      disabled={!pickListId || stagedScans.length === 0}
                      onClick={handleCommitSalesPickScan}
                      className="px-4 py-2 text-xs font-semibold bg-[#14532D] hover:bg-[#0F3F22] text-white rounded-md disabled:opacity-50 whitespace-nowrap shrink-0"
                    >
                      Confirm Pick List Scans
                    </button>
                  )}
                  {scanMode === 'STOCK_COUNT' && (
                    <button
                      type="button"
                      disabled={!countSessionId || stagedScans.length === 0}
                      onClick={handleCommitStockCountScan}
                      className="px-4 py-2 text-xs font-semibold bg-[#14532D] hover:bg-[#0F3F22] text-white rounded-md disabled:opacity-50 whitespace-nowrap shrink-0"
                    >
                      Record Physical Count Scans
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ===================================================================== */}
      {/* TAB 3: BARCODE & QR LABEL PRINTING STUDIO                             */}
      {/* ===================================================================== */}
      {subTab === 'print_studio' && (
        <div className="space-y-4">
          <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-4 no-print">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-bold text-slate-900">Label Printing Studio</h3>
                <p className="text-xs text-slate-500">
                  Configure thermal/A4 label sheet layout, adjust print copies, and print optical GS1/QR labels.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <select
                  value=""
                  onChange={(e) => {
                    const row = overview.registry.find((r) => r.id === e.target.value);
                    if (row) addToPrintQueue(row);
                  }}
                  className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-md max-w-xs"
                >
                  <option value="">+ Add label from registry...</option>
                  {overview.registry.map((r) => (
                    <option key={r.id} value={r.id}>
                      [{r.barcodeFormat}] {r.barcodeValue} — {r.labelTitle}
                    </option>
                  ))}
                </select>
                <select
                  value={labelTemplate}
                  onChange={(e) => setLabelTemplate(e.target.value as any)}
                  className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-md"
                >
                  <option value="STANDARD">Standard SKU (50×30mm)</option>
                  <option value="CARTON">Carton Shipping (100×60mm)</option>
                  <option value="QR_TAG">Warehouse Bin / Batch QR (60×60mm)</option>
                </select>
                <label className="flex items-center gap-1.5 text-xs text-slate-700">
                  <input
                    type="checkbox"
                    checked={showMrpOnLabel}
                    onChange={(e) => setShowMrpOnLabel(e.target.checked)}
                  />
                  MRP
                </label>
                <label className="flex items-center gap-1.5 text-xs text-slate-700">
                  <input
                    type="checkbox"
                    checked={showExpiryOnLabel}
                    onChange={(e) => setShowExpiryOnLabel(e.target.checked)}
                  />
                  Batch/Expiry
                </label>
                {printQueue.length > 0 && (
                  <button
                    type="button"
                    onClick={handlePrintAllLabels}
                    className="px-3.5 py-1.5 text-xs font-semibold bg-[#14532D] hover:bg-[#0F3F22] text-white rounded-md inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
                  >
                    <Printer className="w-3.5 h-3.5" />
                    Print {flattenedPrintLabels.length} Label(s)
                  </button>
                )}
              </div>
            </div>

            {printQueue.length > 0 && (
              <div className="border border-slate-200 rounded-md overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <tr>
                      <th className="text-left py-2 px-3">Label Title</th>
                      <th className="text-left py-2 px-3">Code / Standard</th>
                      <th className="text-right py-2 px-3">Copies</th>
                      <th className="text-right py-2 px-3">Remove</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {printQueue.map((q) => (
                      <tr key={q.id}>
                        <td className="py-2 px-3 font-medium text-slate-900">{q.labelTitle}</td>
                        <td className="py-2 px-3 font-mono-num text-slate-600">
                          {q.barcodeValue} ({q.barcodeFormat})
                        </td>
                        <td className="py-2 px-3 text-right">
                          <input
                            type="number"
                            min={1}
                            max={200}
                            value={q.copies}
                            onChange={(e) => {
                              const c = Math.max(1, Math.min(200, Number(e.target.value) || 1));
                              setPrintQueue((prev) =>
                                prev.map((x) => (x.id === q.id ? { ...x, copies: c } : x))
                              );
                            }}
                            className="w-16 px-2 py-1 text-right font-mono-num border border-slate-300 rounded"
                          />
                        </td>
                        <td className="py-2 px-3 text-right">
                          <button
                            type="button"
                            onClick={() => setPrintQueue((prev) => prev.filter((x) => x.id !== q.id))}
                            className="text-slate-400 hover:text-red-600 p-1"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Printable Label Grid */}
          {flattenedPrintLabels.length === 0 ? (
            <div className="bg-white border border-slate-200 rounded-lg p-10 text-center text-xs text-slate-500 no-print">
              Select barcodes or QR codes from the Registry tab ("Queue") or the selector above to preview and print labels.
            </div>
          ) : (
            <div
              className={`grid gap-3 bg-white p-4 border border-slate-200 rounded-lg ${
                labelTemplate === 'CARTON'
                  ? 'grid-cols-1 sm:grid-cols-2'
                  : 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3'
              }`}
            >
              {flattenedPrintLabels.map((lbl, idx) => (
                <div
                  key={`${lbl.id}-${idx}`}
                  className="border border-slate-300 rounded p-3 bg-white flex flex-col items-center justify-between text-center break-inside-avoid"
                >
                  <div className="w-full flex items-center justify-between text-[10px] text-slate-500 mb-1">
                    <span className="font-semibold uppercase tracking-wide">{erpUser?.companyName}</span>
                    <span className="font-mono-num">{lbl.entityType}</span>
                  </div>
                  <div className="text-xs font-bold text-slate-900 line-clamp-1 mb-1">{lbl.labelTitle}</div>

                  <BarcodeGraphic
                    value={lbl.barcodeValue}
                    format={lbl.barcodeFormat}
                    height={labelTemplate === 'CARTON' ? 68 : 48}
                    qrSize={labelTemplate === 'QR_TAG' ? 120 : 88}
                  />

                  <div className="w-full mt-2 pt-1.5 border-t border-slate-100 flex items-center justify-between text-[10px] text-slate-600 font-mono-num">
                    <span>
                      {lbl.sku || lbl.binCode || ''}
                      {lbl.entityType === 'CARTON' ? ` (${lbl.unitsPerScan} PCS)` : ''}
                    </span>
                    {showExpiryOnLabel && lbl.batchNumber && (
                      <span>
                        B:{lbl.batchNumber} {lbl.expiryDate ? `E:${lbl.expiryDate}` : ''}
                      </span>
                    )}
                    {showMrpOnLabel && lbl.mrp && Number(lbl.mrp) > 0 && (
                      <span className="font-semibold text-slate-900">MRP {formatPKR(lbl.mrp)}</span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* ===================================================================== */}
      {/* TAB 4: SCAN ACTIVITY & VERIFICATION LOGS                              */}
      {/* ===================================================================== */}
      {subTab === 'logs' && (
        <div className="space-y-4 no-print">
          <div className="bg-white border border-slate-200 rounded-lg p-3.5 flex flex-wrap items-center gap-2">
            <select
              value={logContextFilter}
              onChange={(e) => setLogContextFilter(e.target.value)}
              className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-md"
            >
              <option value="ALL">All Scan Contexts</option>
              <option value="LOOKUP">Lookup & Verification</option>
              <option value="PURCHASE_RECEIVING">Purchase Receiving</option>
              <option value="STOCK_TRANSFER">Stock Transfer</option>
              <option value="SALES_PICKING">Sales Picking</option>
              <option value="STOCK_COUNT">Physical Stock Count</option>
            </select>
            <select
              value={logStatusFilter}
              onChange={(e) => setLogStatusFilter(e.target.value as any)}
              className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-md"
            >
              <option value="ALL">All Outcomes</option>
              <option value="VALID">Valid Scans</option>
              <option value="REJECTED">Rejected Scans</option>
            </select>
          </div>

          <DataTable
            columns={[
              {
                key: 'scannedAt',
                header: 'Timestamp',
                render: (l: any) => (
                  <span className="font-mono-num text-[11px] text-slate-600">
                    {new Date(l.scannedAt).toLocaleString('en-PK', { timeZone: 'Asia/Karachi' })}
                  </span>
                ),
              },
              {
                key: 'scanContext',
                header: 'Context',
                render: (l: any) => (
                  <span className="font-medium text-slate-800">{l.scanContext.replace('_', ' ')}</span>
                ),
              },
              {
                key: 'rawScanCode',
                header: 'Scanned Code',
                render: (l: any) => <span className="font-mono-num text-slate-900">{l.rawScanCode}</span>,
              },
              {
                key: 'entity',
                header: 'Product / Batch / Bin',
                render: (l: any) => (
                  <div className="text-[11px] text-slate-700">
                    {l.productName ? `${l.productName} (${l.sku})` : '—'}
                    {l.batchNumber ? ` · Batch ${l.batchNumber}` : ''}
                    {l.binCode ? ` · Bin ${l.binCode}` : ''}
                  </div>
                ),
              },
              {
                key: 'scannedQty',
                header: 'Qty',
                align: 'right' as const,
                render: (l: any) => <span className="font-mono-num">{formatNumber(l.scannedQty, 0)}</span>,
              },
              {
                key: 'validationStatus',
                header: 'Result & Message',
                render: (l: any) => (
                  <div>
                    <span
                      className={`font-semibold ${
                        l.validationStatus === 'VALID' ? 'text-[#059669]' : 'text-red-600'
                      }`}
                    >
                      {l.validationStatus}
                    </span>
                    <div className="text-[11px] text-slate-600">{l.validationMessage}</div>
                  </div>
                ),
              },
              {
                key: 'scannedByName',
                header: 'Operator',
                render: (l: any) => <span className="text-slate-700">{l.scannedByName}</span>,
              },
            ]}
            rows={filteredLogs}
            emptyMessage="No barcode scan events logged yet."
          />
        </div>
      )}

      {/* ===================================================================== */}
      {/* MODAL: REGISTER / GENERATE SINGLE BARCODE OR QR                       */}
      {/* ===================================================================== */}
      <Modal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="Register or Generate Barcode / QR Code"
      >
        <form onSubmit={handleRegisterBarcode} className="space-y-3.5 text-xs">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block font-medium text-slate-700 mb-1">Entity Mapping Type</label>
              <select
                value={formEntityType}
                onChange={(e) => {
                  const next = e.target.value as BarcodeEntityType;
                  setFormEntityType(next);
                  if (next === 'BATCH_QR' || next === 'LOCATION_QR') {
                    setFormFormat('QR');
                    setFormAutoGen(true);
                  } else if (formFormat === 'QR') {
                    setFormFormat('EAN13');
                  }
                }}
                className="w-full px-2.5 py-2 border border-slate-300 rounded-md"
              >
                <option value="SKU">Product SKU Barcode</option>
                <option value="CARTON">Carton / Box Pack Barcode</option>
                <option value="BATCH_QR">Batch & Expiry QR Code</option>
                <option value="LOCATION_QR">Warehouse Location QR Code</option>
              </select>
            </div>

            <div>
              <label className="block font-medium text-slate-700 mb-1">Barcode Standard</label>
              <select
                value={formEntityType === 'BATCH_QR' || formEntityType === 'LOCATION_QR' ? 'QR' : formFormat}
                disabled={formEntityType === 'BATCH_QR' || formEntityType === 'LOCATION_QR'}
                onChange={(e) => setFormFormat(e.target.value as BarcodeFormat)}
                className="w-full px-2.5 py-2 border border-slate-300 rounded-md disabled:bg-slate-100"
              >
                <option value="EAN13">EAN-13 (GS1 13-digit)</option>
                <option value="EAN8">EAN-8 (GS1 8-digit)</option>
                <option value="CODE128">Code 128 (Alphanumeric)</option>
                {(formEntityType === 'BATCH_QR' || formEntityType === 'LOCATION_QR') && (
                  <option value="QR">QR Code (Structured Payload)</option>
                )}
              </select>
            </div>
          </div>

          {['SKU', 'CARTON', 'BATCH_QR'].includes(formEntityType) && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block font-medium text-slate-700 mb-1">Product *</label>
                <select
                  value={formProductId}
                  onChange={(e) => {
                    const pid = e.target.value;
                    setFormProductId(pid);
                    const p = productMap.get(pid);
                    if (p) setFormUnitId(p.baseUnitId);
                    setFormBatchId('');
                  }}
                  required
                  className="w-full px-2.5 py-2 border border-slate-300 rounded-md"
                >
                  <option value="">Select Product...</option>
                  {overview.lookups.products.map((p: any) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({p.sku})
                    </option>
                  ))}
                </select>
              </div>

              {formEntityType === 'CARTON' && (
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Units Per Carton Scan *</label>
                  <input
                    type="number"
                    min={0.001}
                    step="any"
                    value={formUnitsPerScan}
                    onChange={(e) => setFormUnitsPerScan(e.target.value)}
                    required
                    className="w-full px-2.5 py-2 font-mono-num border border-slate-300 rounded-md"
                  />
                </div>
              )}

              {formEntityType === 'BATCH_QR' && (
                <div>
                  <label className="block font-medium text-slate-700 mb-1">Stock Batch (with Expiry) *</label>
                  <select
                    value={formBatchId}
                    onChange={(e) => setFormBatchId(e.target.value)}
                    required
                    className="w-full px-2.5 py-2 border border-slate-300 rounded-md"
                  >
                    <option value="">Select Batch...</option>
                    {formBatches.map((b: any) => (
                      <option key={b.id} value={b.id}>
                        {b.batchNumber} ({b.warehouseName}) — Exp: {b.expiryDate || 'None'} [{b.expiryStatus}]
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </div>
          )}

          {formEntityType === 'LOCATION_QR' && (
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <div>
                <label className="block font-medium text-slate-700 mb-1">Warehouse *</label>
                <select
                  value={formWarehouseId}
                  onChange={(e) => {
                    setFormWarehouseId(e.target.value);
                    setFormZoneId('');
                    setFormBinId('');
                  }}
                  required
                  className="w-full px-2.5 py-2 border border-slate-300 rounded-md"
                >
                  <option value="">Select...</option>
                  {overview.lookups.warehouses.map((w: any) => (
                    <option key={w.id} value={w.id}>
                      {w.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">Zone</label>
                <select
                  value={formZoneId}
                  onChange={(e) => {
                    setFormZoneId(e.target.value);
                    setFormBinId('');
                  }}
                  className="w-full px-2.5 py-2 border border-slate-300 rounded-md"
                >
                  <option value="">All Zones...</option>
                  {formZones.map((z: any) => (
                    <option key={z.id} value={z.id}>
                      {z.zoneCode} — {z.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">Rack / Bin *</label>
                <select
                  value={formBinId}
                  onChange={(e) => setFormBinId(e.target.value)}
                  className="w-full px-2.5 py-2 border border-slate-300 rounded-md"
                >
                  <option value="">Zone-Level QR...</option>
                  {formBins.map((b: any) => (
                    <option key={b.id} value={b.id}>
                      {b.binCode} (Rack {b.rackCode})
                    </option>
                  ))}
                </select>
              </div>
            </div>
          )}

          <div className="border-t border-slate-100 pt-3 space-y-2.5">
            <label className="flex items-center gap-2 font-medium text-slate-700">
              <input
                type="checkbox"
                checked={formAutoGen}
                onChange={(e) => setFormAutoGen(e.target.checked)}
              />
              Auto-generate collision-free valid code
            </label>

            {!formAutoGen && (
              <div>
                <label className="block font-medium text-slate-700 mb-1">Custom Barcode Value *</label>
                <input
                  type="text"
                  value={formValue}
                  onChange={(e) => setFormValue(e.target.value)}
                  placeholder="Enter valid EAN-13, EAN-8, Code 128, or QR payload"
                  required
                  className="w-full px-2.5 py-2 font-mono-num border border-slate-300 rounded-md"
                />
                {!manualFormatCheck.valid && formValue.trim() && (
                  <div className="text-[11px] text-red-600 mt-1 flex items-center gap-1">
                    <ShieldAlert className="w-3.5 h-3.5" />
                    {manualFormatCheck.error}
                  </div>
                )}
              </div>
            )}

            <div>
              <label className="block font-medium text-slate-700 mb-1">Label Title (Optional)</label>
              <input
                type="text"
                value={formLabelTitle}
                onChange={(e) => setFormLabelTitle(e.target.value)}
                placeholder="Auto-filled from product/batch/location if blank"
                className="w-full px-2.5 py-2 border border-slate-300 rounded-md"
              />
            </div>

            {formEntityType === 'SKU' && (
              <label className="flex items-center gap-2 text-slate-700">
                <input
                  type="checkbox"
                  checked={formIsPrimary}
                  onChange={(e) => setFormIsPrimary(e.target.checked)}
                />
                Set as primary product barcode (syncs to Product Master)
              </label>
            )}
          </div>

          <div className="flex justify-end gap-2 pt-3 border-t border-slate-100">
            <button
              type="button"
              onClick={() => setCreateOpen(false)}
              className="px-3 py-1.5 border border-slate-300 rounded-md hover:bg-slate-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="px-4 py-1.5 bg-[#14532D] hover:bg-[#0F3F22] text-white font-semibold rounded-md"
            >
              Save Barcode / QR
            </button>
          </div>
        </form>
      </Modal>

      {/* ===================================================================== */}
      {/* MODAL: BULK AUTO-GENERATE                                             */}
      {/* ===================================================================== */}
      <Modal
        open={bulkOpen}
        onClose={() => setBulkOpen(false)}
        title="Bulk Generate Missing Barcodes & QR Codes"
      >
        <form onSubmit={handleBulkGenerate} className="space-y-3.5 text-xs">
          <div>
            <label className="block font-medium text-slate-700 mb-1">Generation Target</label>
            <select
              value={bulkMode}
              onChange={(e) => setBulkMode(e.target.value as any)}
              className="w-full px-2.5 py-2 border border-slate-300 rounded-md"
            >
              <option value="MISSING_SKU">Products Missing Primary SKU Barcode</option>
              <option value="CARTONS">Carton / Unit Conversion Barcodes</option>
              <option value="BATCH_QR">All Stock Batches (Batch & Expiry QRs)</option>
              <option value="LOCATION_QR">Active Warehouse Rack & Bin QRs</option>
            </select>
          </div>

          {['MISSING_SKU', 'CARTONS'].includes(bulkMode) && (
            <div>
              <label className="block font-medium text-slate-700 mb-1">Barcode Standard</label>
              <select
                value={bulkFormat}
                onChange={(e) => setBulkFormat(e.target.value as any)}
                className="w-full px-2.5 py-2 border border-slate-300 rounded-md"
              >
                <option value="EAN13">EAN-13 (GS1 Check Digit)</option>
                <option value="EAN8">EAN-8 (GS1 Compact)</option>
                <option value="CODE128">Code 128</option>
              </select>
            </div>
          )}

          {['BATCH_QR', 'LOCATION_QR'].includes(bulkMode) && (
            <div>
              <label className="block font-medium text-slate-700 mb-1">Warehouse Scope (Optional)</label>
              <select
                value={bulkWarehouseId}
                onChange={(e) => setBulkWarehouseId(e.target.value)}
                className="w-full px-2.5 py-2 border border-slate-300 rounded-md"
              >
                <option value="">All Accessible Warehouses</option>
                {overview.lookups.warehouses.map((w: any) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div className="flex justify-end gap-2 pt-3 border-t border-slate-100">
            <button
              type="button"
              onClick={() => setBulkOpen(false)}
              className="px-3 py-1.5 border border-slate-300 rounded-md hover:bg-slate-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="px-4 py-1.5 bg-[#14532D] hover:bg-[#0F3F22] text-white font-semibold rounded-md"
            >
              Generate Codes
            </button>
          </div>
        </form>
      </Modal>

      {/* ===================================================================== */}
      {/* MODAL: BARCODE / QR LABEL PREVIEW                                     */}
      {/* ===================================================================== */}
      <Modal
        open={Boolean(previewItem)}
        onClose={() => setPreviewItem(null)}
        title="Barcode / QR Label Preview"
      >
        {previewItem && (
          <div className="space-y-4 text-xs">
            <div className="border border-slate-300 rounded-lg p-5 bg-white flex flex-col items-center text-center">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                {previewItem.entityType.replace('_', ' ')} · {previewItem.barcodeFormat}
              </div>
              <div className="text-sm font-bold text-slate-900 mt-1 mb-3">{previewItem.labelTitle}</div>

              <BarcodeGraphic
                value={previewItem.barcodeValue}
                format={previewItem.barcodeFormat}
                height={68}
                qrSize={148}
              />

              <div className="w-full mt-4 pt-3 border-t border-slate-100 text-[11px] text-slate-600 space-y-1 font-mono-num">
                {previewItem.sku && <div>SKU: {previewItem.sku} · Units/Scan: {previewItem.unitsPerScan}</div>}
                {previewItem.batchNumber && (
                  <div>
                    Batch: {previewItem.batchNumber} · Expiry: {previewItem.expiryDate || 'None'} ({previewItem.expiryStatus})
                  </div>
                )}
                {previewItem.binCode && (
                  <div>
                    Location: {previewItem.warehouseCode} / {previewItem.zoneCode} / {previewItem.binCode}
                  </div>
                )}
              </div>
            </div>

            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => {
                  navigator.clipboard?.writeText(previewItem.barcodeValue);
                  setMsg({ text: `Copied ${previewItem.barcodeValue}`, type: 'success' });
                }}
                className="px-3 py-1.5 border border-slate-300 rounded-md hover:bg-slate-50 inline-flex items-center gap-1.5"
              >
                <Copy className="w-3.5 h-3.5" />
                Copy Value
              </button>
              <button
                type="button"
                onClick={() => {
                  addToPrintQueue(previewItem);
                  setPreviewItem(null);
                  setSubTab('print_studio');
                }}
                className="px-4 py-1.5 bg-[#14532D] hover:bg-[#0F3F22] text-white font-semibold rounded-md inline-flex items-center gap-1.5"
              >
                <Printer className="w-3.5 h-3.5" />
                Send to Print Studio
              </button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
