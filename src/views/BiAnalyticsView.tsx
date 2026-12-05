import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { BookOpen, RefreshCw, ShoppingBag, ShieldAlert } from 'lucide-react';
import {
  ColumnDef,
  DataTable,
  FeedbackBanner,
  Modal,
  PageHeader,
  StatTile,
  StatusText,
} from '../components/ErpUi.tsx';
import {
  ActualVsForecastChart,
  AgingStackedBar,
  ComparisonBarList,
  SeasonalIndexBarChart,
} from '../components/BiCharts.tsx';
import { useAuth } from '../context/AuthContext.tsx';
import { apiFetch, exportToCsv } from '../lib/api.ts';
import { formatNumber, formatPKR, formatPKTDate } from '../lib/pk-validators.ts';

type BiTab = 'overview' | 'rankings' | 'inventory_aging' | 'forecasting';

function isoToday(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Karachi' });
}

function addDaysIso(dateStr: string, delta: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return dateStr;
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function getPresetDates(preset: string): { fromDate: string; toDate: string } {
  const today = isoToday();
  if (preset === 'THIS_MONTH') {
    return { fromDate: `${today.slice(0, 7)}-01`, toDate: today };
  }
  if (preset === 'LAST_MONTH') {
    const [y, m] = today.slice(0, 7).split('-').map(Number);
    const prevM = m === 1 ? 12 : m - 1;
    const prevY = m === 1 ? y - 1 : y;
    const ym = `${prevY}-${String(prevM).padStart(2, '0')}`;
    const lastDay = new Date(Date.UTC(prevY, prevM, 0)).toISOString().slice(0, 10);
    return { fromDate: `${ym}-01`, toDate: lastDay };
  }
  if (preset === 'LAST_90D') {
    return { fromDate: addDaysIso(today, -89), toDate: today };
  }
  if (preset === 'YTD') {
    const y = Number(today.slice(0, 4));
    const m = Number(today.slice(5, 7));
    // Pakistan fiscal year starts July 1
    const fyStartYear = m >= 7 ? y : y - 1;
    return { fromDate: `${fyStartYear}-07-01`, toDate: today };
  }
  return { fromDate: addDaysIso(today, -364), toDate: today };
}

export function BiAnalyticsView({ onNavigate }: { onNavigate?: (tab: string) => void }) {
  const { can } = useAuth();
  const canExport = can('bi_analytics', 'export');
  const canPrint = can('bi_analytics', 'print');

  const initialDates = getPresetDates('THIS_MONTH');
  const [activeTab, setActiveTab] = useState<BiTab>('overview');
  const [preset, setPreset] = useState('THIS_MONTH');
  const [fromDate, setFromDate] = useState(initialDates.fromDate);
  const [toDate, setToDate] = useState(initialDates.toDate);
  const [branchId, setBranchId] = useState('');
  const [regionId, setRegionId] = useState('');
  const [distributorId, setDistributorId] = useState('');
  const [salesmanId, setSalesmanId] = useState('');
  const [brandId, setBrandId] = useState('');
  const [deadStockDays, setDeadStockDays] = useState(90);
  const [expiryHorizonDays, setExpiryHorizonDays] = useState(90);
  const [horizonMonths, setHorizonMonths] = useState(3);

  const [overview, setOverview] = useState<any>(null);
  const [forecasting, setForecasting] = useState<any>(null);
  const [companyComp, setCompanyComp] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [methodologyOpen, setMethodologyOpen] = useState(false);

  const buildQueryString = useCallback(
    (includeForecast = false) => {
      const qs = new URLSearchParams();
      if (fromDate) qs.set('fromDate', fromDate);
      if (toDate) qs.set('toDate', toDate);
      if (branchId) qs.set('branchId', branchId);
      if (regionId) qs.set('regionId', regionId);
      if (distributorId) qs.set('distributorId', distributorId);
      if (salesmanId) qs.set('salesmanId', salesmanId);
      if (brandId) qs.set('brandId', brandId);
      qs.set('deadStockDays', String(deadStockDays));
      qs.set('expiryHorizonDays', String(expiryHorizonDays));
      if (includeForecast) {
        qs.set('horizonMonths', String(horizonMonths));
      }
      return qs.toString();
    },
    [
      fromDate,
      toDate,
      branchId,
      regionId,
      distributorId,
      salesmanId,
      brandId,
      deadStockDays,
      expiryHorizonDays,
      horizonMonths,
    ]
  );

  const loadAnalytics = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [ovRes, fcRes] = await Promise.all([
        apiFetch(`/api/v1/bi/overview?${buildQueryString(false)}`),
        apiFetch(`/api/v1/bi/forecasting?${buildQueryString(true)}`),
      ]);
      setOverview(ovRes);
      setForecasting(fcRes);

      if (!ovRes?.scope?.isDistributorScoped && !ovRes?.scope?.isSalesmanScoped) {
        apiFetch(`/api/v1/bi/company-comparison?fromDate=${fromDate}&toDate=${toDate}`)
          .then((cc) => setCompanyComp(cc))
          .catch(() => setCompanyComp(null));
      } else {
        setCompanyComp(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load BI analytics.');
    } finally {
      setLoading(false);
    }
  }, [buildQueryString, fromDate, toDate]);

  useEffect(() => {
    loadAnalytics();
  }, [loadAnalytics]);

  const handlePresetChange = (nextPreset: string) => {
    setPreset(nextPreset);
    if (nextPreset !== 'CUSTOM') {
      const range = getPresetDates(nextPreset);
      setFromDate(range.fromDate);
      setToDate(range.toDate);
    }
  };

  const overviewExportRows = useMemo(() => {
    if (!overview?.kpis) return [];
    const k = overview.kpis;
    return [
      { Metric: 'Primary Sales (Net)', Value: k.primarySalesNet, Notes: 'Distributor billing net of returns' },
      { Metric: 'Direct Company Retail (Net)', Value: k.directRetailNet, Notes: 'Direct retailer invoices' },
      { Metric: 'Company Total Top-Line', Value: k.companyTotalSalesNet, Notes: 'Excludes secondary/tertiary' },
      { Metric: 'Secondary Sales (Net)', Value: k.secondarySalesNet, Notes: 'Distributor -> Retailer sell-through' },
      { Metric: 'Tertiary Retail Offtake', Value: k.tertiaryOfftakeAmount, Notes: 'Retailer POS/manual offtake' },
      { Metric: 'Primary Sales Growth %', Value: k.primaryGrowthPct ?? 'N/A', Notes: 'vs prior equal-length period' },
      { Metric: 'Secondary Sales Growth %', Value: k.secondaryGrowthPct ?? 'N/A', Notes: 'vs prior equal-length period' },
      { Metric: 'Gross Profit', Value: k.grossProfit ?? 'Redacted', Notes: k.profitSourceMode },
      { Metric: 'Net Profit', Value: k.netProfit ?? 'Redacted', Notes: k.profitSourceMode },
      { Metric: 'Stock Turnover Ratio', Value: k.stockTurnoverRatio, Notes: `DIO: ${k.daysInventoryOutstanding} days` },
      { Metric: 'Dead Stock SKUs', Value: k.deadStockCount, Notes: `Threshold: ${deadStockDays} days` },
      { Metric: 'Slow Moving SKUs', Value: k.slowMovingCount, Notes: '>90 days cover' },
      { Metric: 'Fast Moving SKUs', Value: k.fastMovingCount, Notes: '<=45 days cover' },
      { Metric: 'Expiry Risk Batches', Value: k.expiryRiskBatches, Notes: `Horizon: ${expiryHorizonDays} days` },
      { Metric: 'Receivables Outstanding', Value: k.receivablesTotal, Notes: `90+d: ${k.receivablesOverdue90Plus}` },
      { Metric: 'Company Receipts Recovered', Value: k.companyReceiptsTotal, Notes: `Recovery %: ${k.recoveryEfficiencyPct}%` },
    ];
  }, [overview, deadStockDays, expiryHorizonDays]);

  const kpis = overview?.kpis;
  const scope = overview?.scope;
  const filterOpts = overview?.filters;

  const targetColumns: ColumnDef<any>[] = [
    { key: 'label', header: 'Channel / Metric', render: (r) => <span className="font-medium text-slate-900">{r.label}</span> },
    { key: 'target', header: 'Target (PKR)', align: 'right', render: (r) => formatPKR(r.targetAmount) },
    { key: 'actual', header: 'Verified Actual', align: 'right', render: (r) => formatPKR(r.actualAmount) },
    {
      key: 'ach',
      header: 'Achievement %',
      align: 'right',
      render: (r) => (
        <span
          className={
            r.achievementPct === null
              ? 'text-slate-400'
              : r.achievementPct >= 100
                ? 'text-[#059669] font-semibold'
                : r.achievementPct >= 75
                  ? 'text-amber-700 font-semibold'
                  : 'text-red-700 font-semibold'
          }
        >
          {r.achievementPct === null ? 'No target set' : `${formatNumber(r.achievementPct, 1)}%`}
        </span>
      ),
    },
    {
      key: 'var',
      header: 'Variance',
      align: 'right',
      render: (r) => (
        <span className={r.variance >= 0 ? 'text-[#059669]' : 'text-red-700'}>
          {r.variance >= 0 ? '+' : ''}
          {formatPKR(r.variance)}
        </span>
      ),
    },
  ];

  const productCols: ColumnDef<any>[] = [
    { key: 'rank', header: '#', align: 'right', render: (r) => r.rank },
    {
      key: 'sku',
      header: 'SKU & Product',
      render: (r) => (
        <div>
          <div className="font-medium text-slate-900">{r.name}</div>
          <div className="text-[11px] text-slate-500 font-mono-num">
            {r.sku} · {r.brandName}
          </div>
        </div>
      ),
    },
    { key: 'pQty', header: 'Primary Qty', align: 'right', render: (r) => formatNumber(r.primaryQty) },
    { key: 'pRev', header: 'Net Sales (Excl. Tax)', align: 'right', render: (r) => formatPKR(r.primaryRevenueExclTax) },
    {
      key: 'cogs',
      header: 'COGS',
      align: 'right',
      render: (r) => (r.cogs === null ? 'Redacted' : formatPKR(r.cogs)),
    },
    {
      key: 'gp',
      header: 'Gross Profit',
      align: 'right',
      render: (r) =>
        r.grossProfit === null ? (
          <span className="text-slate-400">Redacted</span>
        ) : (
          <span className={r.grossProfit >= 0 ? 'text-[#059669] font-medium' : 'text-red-700 font-medium'}>
            {formatPKR(r.grossProfit)}
          </span>
        ),
    },
    {
      key: 'gm',
      header: 'Margin %',
      align: 'right',
      render: (r) => (r.grossMarginPct === null ? '—' : `${formatNumber(r.grossMarginPct, 1)}%`),
    },
    { key: 'sQty', header: 'Secondary Qty (Ref)', align: 'right', render: (r) => formatNumber(r.secondaryQty) },
  ];

  const distributorCols: ColumnDef<any>[] = [
    { key: 'rank', header: '#', align: 'right', render: (r) => r.rank },
    {
      key: 'name',
      header: 'Distributor',
      render: (r) => (
        <div>
          <div className="font-medium text-slate-900">{r.businessName}</div>
          <div className="text-[11px] text-slate-500">
            {r.code} · {r.city} · {r.territoryName}
          </div>
        </div>
      ),
    },
    { key: 'pNet', header: 'Primary Intake', align: 'right', render: (r) => formatPKR(r.primarySalesNet) },
    { key: 'sNet', header: 'Secondary Sell-Through', align: 'right', render: (r) => formatPKR(r.secondarySalesNet) },
    { key: 'stPct', header: 'Sell-Through %', align: 'right', render: (r) => `${formatNumber(r.sellThroughPct, 1)}%` },
    { key: 'rec', header: 'Receipts', align: 'right', render: (r) => formatPKR(r.receiptsCollected) },
    { key: 'out', header: 'Receivable Bal', align: 'right', render: (r) => formatPKR(r.outstanding) },
    {
      key: 'risk',
      header: 'Risk',
      render: (r) => <StatusText status={r.riskCategory || 'LOW'} />,
    },
  ];

  const salesmanCols: ColumnDef<any>[] = [
    { key: 'rank', header: '#', align: 'right', render: (r) => r.rank },
    {
      key: 'name',
      header: 'Salesman',
      render: (r) => (
        <div>
          <div className="font-medium text-slate-900">{r.fullName}</div>
          <div className="text-[11px] text-slate-500">
            {r.salesmanCode} · {r.territoryName}
          </div>
        </div>
      ),
    },
    { key: 'pSales', header: 'Primary Sales', align: 'right', render: (r) => formatPKR(r.primarySales) },
    { key: 'sSales', header: 'Secondary Sales', align: 'right', render: (r) => formatPKR(r.secondarySales) },
    {
      key: 'sAch',
      header: 'Target Ach %',
      align: 'right',
      render: (r) => (
        <span className={r.salesAchievementPct >= 100 ? 'text-[#059669] font-semibold' : 'text-slate-800'}>
          {formatNumber(r.salesAchievementPct, 1)}%
        </span>
      ),
    },
    { key: 'rec', header: 'Recovery', align: 'right', render: (r) => formatPKR(r.receiptsCollected) },
    {
      key: 'strike',
      header: 'Visits / Strike %',
      align: 'right',
      render: (r) => `${r.productiveVisits}/${r.totalVisits} (${formatNumber(r.strikeRatePct, 0)}%)`,
    },
    { key: 'comm', header: 'Commission', align: 'right', render: (r) => formatPKR(r.commissionPayable) },
  ];

  const territoryCols: ColumnDef<any>[] = [
    { key: 'rank', header: '#', align: 'right', render: (r) => r.rank },
    {
      key: 'terr',
      header: 'Territory & Region',
      render: (r) => (
        <div>
          <div className="font-medium text-slate-900">{r.territoryName}</div>
          <div className="text-[11px] text-slate-500">
            {r.regionName} · {r.province}
          </div>
        </div>
      ),
    },
    { key: 'pSales', header: 'Primary Sales', align: 'right', render: (r) => formatPKR(r.primarySales) },
    { key: 'sSales', header: 'Secondary Sales', align: 'right', render: (r) => formatPKR(r.secondarySales) },
    { key: 'tSales', header: 'Tertiary Offtake', align: 'right', render: (r) => formatPKR(r.tertiaryOfftake) },
    { key: 'rec', header: 'Receipts', align: 'right', render: (r) => formatPKR(r.receiptsCollected) },
    { key: 'outlets', header: 'Active Outlets', align: 'right', render: (r) => formatNumber(r.activeOutlets) },
  ];

  const stockHealthCols: ColumnDef<any>[] = [
    {
      key: 'sku',
      header: 'Product',
      render: (r) => (
        <div>
          <div className="font-medium text-slate-900">{r.name}</div>
          <div className="text-[11px] text-slate-500 font-mono-num">
            {r.sku} · {r.brandName}
          </div>
        </div>
      ),
    },
    { key: 'onHand', header: 'On Hand', align: 'right', render: (r) => formatNumber(r.onHandQty) },
    {
      key: 'val',
      header: 'Stock Value',
      align: 'right',
      render: (r) => (r.stockValue === null ? 'Redacted' : formatPKR(r.stockValue)),
    },
    { key: 'out90', header: '90d Outbound', align: 'right', render: (r) => formatNumber(r.outbound90dQty) },
    {
      key: 'lastMv',
      header: 'Last Outbound',
      render: (r) =>
        r.lastMovementDate
          ? `${formatPKTDate(r.lastMovementDate)} (${r.daysSinceLastMove}d ago)`
          : 'No outbound record',
    },
    {
      key: 'doc',
      header: 'Days of Cover',
      align: 'right',
      render: (r) => (r.daysOfCover >= 999 ? '999+' : `${formatNumber(r.daysOfCover, 0)}d`),
    },
  ];

  const expiryCols: ColumnDef<any>[] = [
    {
      key: 'prod',
      header: 'Batch & Product',
      render: (r) => (
        <div>
          <div className="font-medium text-slate-900">{r.productName}</div>
          <div className="text-[11px] text-slate-500 font-mono-num">
            Batch {r.batchNumber} · {r.warehouseName}
          </div>
        </div>
      ),
    },
    { key: 'exp', header: 'Expiry Date', render: (r) => formatPKTDate(r.expiryDate) },
    {
      key: 'days',
      header: 'Remaining',
      align: 'right',
      render: (r) => (
        <span className={r.daysToExpiry <= 0 ? 'text-red-700 font-semibold' : 'text-amber-700'}>
          {r.daysToExpiry <= 0 ? `Expired (${Math.abs(r.daysToExpiry)}d)` : `${r.daysToExpiry} days`}
        </span>
      ),
    },
    { key: 'qty', header: 'Qty On Hand', align: 'right', render: (r) => formatNumber(r.qtyOnHand) },
    {
      key: 'val',
      header: 'At-Risk Value',
      align: 'right',
      render: (r) => (r.atRiskValue === null ? 'Redacted' : formatPKR(r.atRiskValue)),
    },
    { key: 'tier', header: 'Risk Tier', render: (r) => <StatusText status={r.riskTier} /> },
  ];

  const reorderCols: ColumnDef<any>[] = [
    {
      key: 'prod',
      header: 'Product',
      render: (r) => (
        <div>
          <div className="font-medium text-slate-900">{r.name}</div>
          <div className="text-[11px] text-slate-500">
            {r.sku} · Supplier: {r.preferredSupplier}
          </div>
        </div>
      ),
    },
    { key: 'avail', header: 'Available', align: 'right', render: (r) => formatNumber(r.availableQty) },
    { key: 'openPo', header: 'Open PO', align: 'right', render: (r) => formatNumber(r.openPoQty) },
    { key: 'rop', header: 'Reorder Pt', align: 'right', render: (r) => formatNumber(r.reorderPoint) },
    {
      key: 'doc',
      header: 'Cover Days',
      align: 'right',
      render: (r) => (r.daysOfCover >= 999 ? '999+' : `${formatNumber(r.daysOfCover, 0)}d`),
    },
    { key: 'urg', header: 'Status', render: (r) => <StatusText status={r.urgency} /> },
    {
      key: 'sug',
      header: 'Suggested PO Qty',
      align: 'right',
      render: (r) => <span className="font-semibold text-slate-900">{formatNumber(r.suggestedOrderQty)}</span>,
    },
    {
      key: 'cost',
      header: 'Est. PO Cost',
      align: 'right',
      render: (r) => (r.estimatedOrderCost === null ? 'Redacted' : formatPKR(r.estimatedOrderCost)),
    },
  ];

  return (
    <div className="space-y-5">
      <PageHeader
        title="Business Intelligence & Forecasting"
        subtitle={
          overview
            ? `${overview.company.name} · Verified records from ${formatPKTDate(scope.fromDate)} to ${formatPKTDate(scope.toDate)} (${scope.periodDays}d)`
            : 'Real-time operational & financial KPIs, channel performance, inventory risk, and deterministic forecasting'
        }
        exportData={canExport ? overviewExportRows : undefined}
        exportFilename="bi_executive_kpis"
        onPrint={canPrint}
        primaryAction={{
          label: 'Calculation Methodology',
          onClick: () => setMethodologyOpen(true),
        }}
      />

      <FeedbackBanner message={error} type="error" onDismiss={() => setError(null)} />

      {/* Filter Bar */}
      <div className="bg-white border border-slate-200 rounded-lg p-4 no-print">
        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-3 items-end">
          <div>
            <label className="block text-[11px] font-medium text-slate-600 mb-1">Period Preset</label>
            <select
              value={preset}
              onChange={(e) => handlePresetChange(e.target.value)}
              className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-md bg-white"
            >
              <option value="THIS_MONTH">This Month</option>
              <option value="LAST_MONTH">Last Month</option>
              <option value="LAST_90D">Last 90 Days</option>
              <option value="YTD">Fiscal YTD (Jul–Jun)</option>
              <option value="LAST_12M">Last 12 Months</option>
              <option value="CUSTOM">Custom Range</option>
            </select>
          </div>
          <div>
            <label className="block text-[11px] font-medium text-slate-600 mb-1">From Date</label>
            <input
              type="date"
              value={fromDate}
              onChange={(e) => {
                setPreset('CUSTOM');
                setFromDate(e.target.value);
              }}
              className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-md bg-white font-mono-num"
            />
          </div>
          <div>
            <label className="block text-[11px] font-medium text-slate-600 mb-1">To Date</label>
            <input
              type="date"
              value={toDate}
              onChange={(e) => {
                setPreset('CUSTOM');
                setToDate(e.target.value);
              }}
              className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-md bg-white font-mono-num"
            />
          </div>
          <div>
            <label className="block text-[11px] font-medium text-slate-600 mb-1">Branch</label>
            <select
              value={branchId}
              disabled={Boolean(scope?.isBranchScoped)}
              onChange={(e) => setBranchId(e.target.value)}
              className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-md bg-white disabled:bg-slate-100"
            >
              <option value="">All Accessible Branches</option>
              {(filterOpts?.branches || []).map((b: any) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-[11px] font-medium text-slate-600 mb-1">Region</label>
            <select
              value={regionId}
              onChange={(e) => setRegionId(e.target.value)}
              className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-md bg-white"
            >
              <option value="">All Regions</option>
              {(filterOpts?.regions || []).map((r: any) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-[11px] font-medium text-slate-600 mb-1">Distributor</label>
            <select
              value={distributorId}
              disabled={Boolean(scope?.isDistributorScoped)}
              onChange={(e) => setDistributorId(e.target.value)}
              className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-md bg-white disabled:bg-slate-100"
            >
              <option value="">All Distributors</option>
              {(filterOpts?.distributors || []).map((d: any) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-[11px] font-medium text-slate-600 mb-1">Brand</label>
            <select
              value={brandId}
              onChange={(e) => setBrandId(e.target.value)}
              className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-md bg-white"
            >
              <option value="">All Brands</option>
              {(filterOpts?.brands || []).map((b: any) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={loadAnalytics}
              disabled={loading}
              className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-[#14532D] rounded-md hover:bg-[#0F3F22] disabled:opacity-60 whitespace-nowrap"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
          </div>
        </div>
      </div>

      {/* Navigation Tabs */}
      <div className="flex items-center gap-1 border-b border-slate-200 overflow-x-auto no-print">
        {[
          { key: 'overview', label: 'Executive KPIs (17)' },
          { key: 'rankings', label: 'Comparisons & Rankings' },
          { key: 'inventory_aging', label: 'Inventory Risk & Aging' },
          { key: 'forecasting', label: 'Forecasting & Reorder' },
        ].map((t) => (
          <button
            key={t.key}
            type="button"
            onClick={() => setActiveTab(t.key as BiTab)}
            className={`px-4 py-2.5 text-xs font-semibold border-b-2 transition-colors whitespace-nowrap shrink-0 ${
              activeTab === t.key
                ? 'border-[#14532D] text-[#14532D]'
                : 'border-transparent text-slate-500 hover:text-slate-800'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {scope?.financialRedacted && (
        <div className="bg-amber-50 border border-amber-200 rounded-lg px-4 py-2.5 text-xs text-amber-900 flex items-center gap-2">
          <ShieldAlert className="w-4 h-4 shrink-0" />
          <span>
            Role-based data scope active: Company-wide financial profitability (COGS, Gross/Net Profit, Payables, and Multi-Company statements) are restricted for your role.
          </span>
        </div>
      )}

      {loading && !overview ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          {Array.from({ length: 8 }).map((_, idx) => (
            <div key={idx} className="bg-white border border-slate-200 rounded-lg p-4 h-24 animate-pulse" />
          ))}
        </div>
      ) : (
        <>
          {/* TAB 1: EXECUTIVE KPI OVERVIEW */}
          {activeTab === 'overview' && kpis && (
            <div className="space-y-5">
              {/* Double Counting Guard Strip */}
              <div className="bg-white border border-slate-200 rounded-lg px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="text-slate-700">
                  <span className="font-semibold text-[#14532D]">Zero Double-Counting Policy:</span>{' '}
                  Company Top-Line (<span className="font-mono-num font-semibold">{formatPKR(kpis.companyTotalSalesNet)}</span>) includes Primary + Direct Retail only. Secondary (<span className="font-mono-num">{formatPKR(kpis.secondarySalesNet)}</span>) and Tertiary (<span className="font-mono-num">{formatPKR(kpis.tertiaryOfftakeAmount)}</span>) are isolated.
                </div>
                <button
                  type="button"
                  onClick={() => setMethodologyOpen(true)}
                  className="text-xs font-semibold text-[#14532D] hover:underline whitespace-nowrap shrink-0 inline-flex items-center gap-1"
                >
                  <BookOpen className="w-3.5 h-3.5" />
                  Inspect Formulas
                </button>
              </div>

              {/* Core 12 Summary KPI Tiles */}
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                <StatTile
                  label="Primary Sales (Net)"
                  value={formatPKR(kpis.primarySalesNet)}
                  meta={`Growth vs prior: ${kpis.primaryGrowthPct >= 0 ? '+' : ''}${formatNumber(kpis.primaryGrowthPct, 1)}% · Direct Retail: ${formatPKR(kpis.directRetailNet)}`}
                  tone="emerald"
                />
                <StatTile
                  label="Secondary Sales (Dist → Retail)"
                  value={formatPKR(kpis.secondarySalesNet)}
                  meta={`Growth vs prior: ${kpis.secondaryGrowthPct >= 0 ? '+' : ''}${formatNumber(kpis.secondaryGrowthPct, 1)}% · Tertiary: ${formatPKR(kpis.tertiaryOfftakeAmount)}`}
                  tone="neutral"
                />
                <StatTile
                  label="Gross Profit (GL / Posted)"
                  value={kpis.grossProfit === null ? 'Restricted' : formatPKR(kpis.grossProfit)}
                  meta={
                    kpis.grossMarginPct === null
                      ? 'Financial margin redacted for scope'
                      : `Gross Margin ${formatNumber(kpis.grossMarginPct, 1)}% · Source: ${kpis.profitSourceMode.replace(/_/g, ' ')}`
                  }
                  tone={kpis.grossProfit !== null && kpis.grossProfit < 0 ? 'crimson' : 'emerald'}
                />
                <StatTile
                  label="Net Profit (Double-Entry P&L)"
                  value={kpis.netProfit === null ? 'Restricted' : formatPKR(kpis.netProfit)}
                  meta={
                    kpis.netMarginPct === null
                      ? 'Restricted to finance/executive clearance'
                      : `Net Margin ${formatNumber(kpis.netMarginPct, 1)}% · OpEx: ${formatPKR(kpis.operatingExpenses)}`
                  }
                  tone={kpis.netProfit !== null && kpis.netProfit < 0 ? 'crimson' : 'emerald'}
                />
                <StatTile
                  label="Stock Turnover & DIO"
                  value={`${formatNumber(kpis.stockTurnoverRatio, 2)}×`}
                  meta={`DIO: ${formatNumber(kpis.daysInventoryOutstanding, 0)} days · Inv Value: ${
                    kpis.totalInventoryValue === null ? 'Restricted' : formatPKR(kpis.totalInventoryValue)
                  }`}
                />
                <StatTile
                  label={`Dead Stock (≥${deadStockDays}d Idle)`}
                  value={`${kpis.deadStockCount} SKUs`}
                  meta={
                    kpis.deadStockValue === null
                      ? `${kpis.slowMovingCount} Slow · ${kpis.fastMovingCount} Fast moving`
                      : `Locked Capital: ${formatPKR(kpis.deadStockValue)} · ${kpis.slowMovingCount} Slow`
                  }
                  tone={kpis.deadStockCount > 0 ? 'amber' : 'emerald'}
                />
                <StatTile
                  label={`Expiry Risk (≤${expiryHorizonDays}d)`}
                  value={`${kpis.expiryRiskBatches} Batches`}
                  meta={
                    kpis.expiryRiskValue === null
                      ? 'Batch expiry monitor active'
                      : `At-Risk Stock Value: ${formatPKR(kpis.expiryRiskValue)}`
                  }
                  tone={kpis.expiryRiskBatches > 0 ? 'crimson' : 'emerald'}
                />
                <StatTile
                  label="Receivables & Recovery"
                  value={formatPKR(kpis.receivablesTotal)}
                  meta={`Collected: ${formatPKR(kpis.companyReceiptsTotal)} (${formatNumber(kpis.recoveryEfficiencyPct, 1)}%) · 90+d: ${formatPKR(kpis.receivablesOverdue90Plus)}`}
                  tone={kpis.receivablesOverdue90Plus > 0 ? 'amber' : 'emerald'}
                />
              </div>

              {/* Interactive Trend Chart: Actual Primary vs Secondary */}
              <div className="bg-white border border-slate-200 rounded-lg p-4">
                <div className="flex items-center justify-between gap-2 mb-3">
                  <div>
                    <h2 className="text-sm font-semibold text-slate-900">
                      Actual Sales Trajectory (Primary vs Secondary)
                    </h2>
                    <p className="text-xs text-slate-500">
                      Solid verified posted monthly actuals within selected range — secondary tier shown independently
                    </p>
                  </div>
                </div>
                <ActualVsForecastChart
                  data={(overview.monthlyTrend || []).map((m: any) => ({
                    periodMonth: m.periodMonth,
                    label: m.periodMonth,
                    isForecast: false,
                    primaryActual: m.primarySales,
                    primaryForecast: null,
                    primaryLower: null,
                    primaryUpper: null,
                    secondaryActual: m.secondarySales,
                    secondaryForecast: null,
                    secondaryLower: null,
                    secondaryUpper: null,
                  }))}
                />
              </div>

              {/* Target vs Achievement + Fast Moving Snapshot */}
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
                <div>
                  <div className="flex items-center justify-between mb-2">
                    <h3 className="text-sm font-semibold text-slate-900">Target vs Achievement (By Channel)</h3>
                    {canExport && (
                      <button
                        type="button"
                        onClick={() => exportToCsv('bi_target_vs_achievement', overview.targetVsAchievement)}
                        className="text-xs font-medium text-[#14532D] hover:underline"
                      >
                        Export CSV
                      </button>
                    )}
                  </div>
                  <DataTable rows={overview.targetVsAchievement || []} columns={targetColumns} pageSize={6} />
                </div>

                <div className="bg-white border border-slate-200 rounded-lg p-4">
                  <h3 className="text-sm font-semibold text-slate-900 mb-1">Top Regions Comparison</h3>
                  <p className="text-xs text-slate-500 mb-4">
                    Primary Billing (dark green) vs Secondary Sell-Through (amber)
                  </p>
                  <ComparisonBarList
                    items={(overview.regionComparison || []).slice(0, 6).map((r: any) => ({
                      id: r.regionId,
                      label: r.regionName,
                      sublabel: r.province,
                      primaryValue: r.primarySales,
                      secondaryValue: r.secondarySales,
                    }))}
                  />
                </div>
              </div>
            </div>
          )}

          {/* TAB 2: COMPARISONS & RANKINGS */}
          {activeTab === 'rankings' && overview && (
            <div className="space-y-6">
              {companyComp && (
                <div>
                  <div className="flex items-center justify-between mb-2">
                    <div>
                      <h3 className="text-sm font-semibold text-slate-900">Multi-Company Comparison</h3>
                      <p className="text-xs text-slate-500">
                        Executed across authorized companies via strict PostgreSQL RLS isolation
                      </p>
                    </div>
                    {canExport && (
                      <button
                        type="button"
                        onClick={() => exportToCsv('bi_company_comparison', companyComp.companies)}
                        className="text-xs font-medium text-[#14532D] hover:underline"
                      >
                        Export CSV
                      </button>
                    )}
                  </div>
                  <DataTable
                    rows={companyComp.companies || []}
                    columns={[
                      {
                        key: 'name',
                        header: 'Company',
                        render: (r: any) => (
                          <div>
                            <div className="font-medium text-slate-900">{r.companyName}</div>
                            <div className="text-[11px] text-slate-500">
                              {r.companyCode} · {r.industryType}
                            </div>
                          </div>
                        ),
                      },
                      {
                        key: 'primary',
                        header: 'Primary & Direct Sales',
                        align: 'right',
                        render: (r: any) => formatPKR(r.primaryAndDirectSales),
                      },
                      {
                        key: 'secondary',
                        header: 'Secondary Sales',
                        align: 'right',
                        render: (r: any) => formatPKR(r.secondarySales),
                      },
                      {
                        key: 'gp',
                        header: 'Gross Profit',
                        align: 'right',
                        render: (r: any) => (r.grossProfit === null ? 'Redacted' : formatPKR(r.grossProfit)),
                      },
                      {
                        key: 'np',
                        header: 'Net Profit',
                        align: 'right',
                        render: (r: any) => (r.netProfit === null ? 'Redacted' : formatPKR(r.netProfit)),
                      },
                      {
                        key: 'rec',
                        header: 'Receipts',
                        align: 'right',
                        render: (r: any) => formatPKR(r.receiptsCollected),
                      },
                    ]}
                    pageSize={8}
                  />
                </div>
              )}

              <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
                <div className="bg-white border border-slate-200 rounded-lg p-4">
                  <div className="flex items-center justify-between mb-3">
                    <h3 className="text-sm font-semibold text-slate-900">Brand Ranking</h3>
                    {canExport && (
                      <button
                        type="button"
                        onClick={() => exportToCsv('bi_brand_ranking', overview.brandRanking)}
                        className="text-xs font-medium text-[#14532D] hover:underline"
                      >
                        Export CSV
                      </button>
                    )}
                  </div>
                  <ComparisonBarList
                    items={(overview.brandRanking || []).slice(0, 8).map((b: any) => ({
                      id: b.brandId,
                      label: `#${b.rank} ${b.brandName}`,
                      sublabel: `${b.skuCount} SKUs · ${formatNumber(b.sharePct, 1)}% share`,
                      primaryValue: b.primaryRevenue,
                      secondaryValue: b.secondaryRevenue,
                    }))}
                  />
                </div>

                <div className="bg-white border border-slate-200 rounded-lg p-4">
                  <div className="flex items-center justify-between mb-3">
                    <h3 className="text-sm font-semibold text-slate-900">Region Comparison</h3>
                    {canExport && (
                      <button
                        type="button"
                        onClick={() => exportToCsv('bi_region_comparison', overview.regionComparison)}
                        className="text-xs font-medium text-[#14532D] hover:underline"
                      >
                        Export CSV
                      </button>
                    )}
                  </div>
                  <ComparisonBarList
                    items={(overview.regionComparison || []).slice(0, 8).map((r: any) => ({
                      id: r.regionId,
                      label: r.regionName,
                      sublabel: `${r.province} · ${r.activeOutlets} outlets`,
                      primaryValue: r.primarySales,
                      secondaryValue: r.secondarySales,
                    }))}
                  />
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between mb-2">
                  <h3 className="text-sm font-semibold text-slate-900">Product Profitability & Ranking</h3>
                  {canExport && (
                    <button
                      type="button"
                      onClick={() => exportToCsv('bi_product_profitability', overview.productProfitability)}
                      className="text-xs font-medium text-[#14532D] hover:underline"
                    >
                      Export CSV
                    </button>
                  )}
                </div>
                <DataTable
                  rows={overview.productProfitability || []}
                  columns={productCols}
                  searchPlaceholder="Filter product SKU or brand..."
                  searchFilter={(r, q) =>
                    `${r.sku} ${r.name} ${r.brandName}`.toLowerCase().includes(q)
                  }
                  pageSize={10}
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-2">
                  <h3 className="text-sm font-semibold text-slate-900">Distributor Ranking & Sell-Through</h3>
                  {canExport && (
                    <button
                      type="button"
                      onClick={() => exportToCsv('bi_distributor_ranking', overview.distributorRanking)}
                      className="text-xs font-medium text-[#14532D] hover:underline"
                    >
                      Export CSV
                    </button>
                  )}
                </div>
                <DataTable
                  rows={overview.distributorRanking || []}
                  columns={distributorCols}
                  searchPlaceholder="Search distributor or city..."
                  searchFilter={(r, q) =>
                    `${r.businessName} ${r.code} ${r.city}`.toLowerCase().includes(q)
                  }
                  pageSize={10}
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-2">
                  <h3 className="text-sm font-semibold text-slate-900">Territory Performance Breakdown</h3>
                  {canExport && (
                    <button
                      type="button"
                      onClick={() => exportToCsv('bi_territory_performance', overview.territoryPerformance)}
                      className="text-xs font-medium text-[#14532D] hover:underline"
                    >
                      Export CSV
                    </button>
                  )}
                </div>
                <DataTable
                  rows={overview.territoryPerformance || []}
                  columns={territoryCols}
                  searchPlaceholder="Search territory or region..."
                  searchFilter={(r, q) =>
                    `${r.territoryName} ${r.regionName} ${r.province}`.toLowerCase().includes(q)
                  }
                  pageSize={8}
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-2">
                  <h3 className="text-sm font-semibold text-slate-900">Salesman Performance & Recovery Ranking</h3>
                  {canExport && (
                    <button
                      type="button"
                      onClick={() => exportToCsv('bi_salesman_performance', overview.salesmanPerformance)}
                      className="text-xs font-medium text-[#14532D] hover:underline"
                    >
                      Export CSV
                    </button>
                  )}
                </div>
                <DataTable
                  rows={overview.salesmanPerformance || []}
                  columns={salesmanCols}
                  searchPlaceholder="Search salesman..."
                  searchFilter={(r, q) =>
                    `${r.fullName} ${r.salesmanCode} ${r.territoryName}`.toLowerCase().includes(q)
                  }
                  pageSize={10}
                />
              </div>
            </div>
          )}

          {/* TAB 3: INVENTORY RISK & OUTSTANDING AGING */}
          {activeTab === 'inventory_aging' && overview && (
            <div className="space-y-6">
              <div className="bg-white border border-slate-200 rounded-lg p-4 flex flex-wrap items-center justify-between gap-4 no-print">
                <div className="flex flex-wrap items-center gap-4 text-xs">
                  <label className="flex items-center gap-2">
                    <span className="text-slate-600 font-medium">Dead Stock Idle Threshold:</span>
                    <select
                      value={deadStockDays}
                      onChange={(e) => setDeadStockDays(Number(e.target.value))}
                      className="px-2 py-1 border border-slate-300 rounded bg-white"
                    >
                      <option value={60}>60 Days</option>
                      <option value={90}>90 Days</option>
                      <option value={120}>120 Days</option>
                      <option value={180}>180 Days</option>
                    </select>
                  </label>
                  <label className="flex items-center gap-2">
                    <span className="text-slate-600 font-medium">Expiry Risk Window:</span>
                    <select
                      value={expiryHorizonDays}
                      onChange={(e) => setExpiryHorizonDays(Number(e.target.value))}
                      className="px-2 py-1 border border-slate-300 rounded bg-white"
                    >
                      <option value={30}>30 Days</option>
                      <option value={60}>60 Days</option>
                      <option value={90}>90 Days</option>
                      <option value={180}>180 Days</option>
                    </select>
                  </label>
                </div>
                <div className="text-xs text-slate-600 font-mono-num">
                  Turnover: <span className="font-semibold text-slate-900">{formatNumber(kpis.stockTurnoverRatio, 2)}×</span> · DIO:{' '}
                  <span className="font-semibold text-slate-900">{formatNumber(kpis.daysInventoryOutstanding, 0)}d</span>
                </div>
              </div>

              {/* Receivables & Payables Aging */}
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
                <div className="bg-white border border-slate-200 rounded-lg p-4">
                  <div className="flex items-baseline justify-between mb-3">
                    <div>
                      <h3 className="text-sm font-semibold text-slate-900">Receivables Outstanding Aging</h3>
                      <p className="text-xs text-slate-500">
                        Total Open AR: <span className="font-mono-num font-semibold text-slate-900">{formatPKR(overview.agingAndRecovery.receivables.summary.total)}</span>
                      </p>
                    </div>
                    <div className="text-xs text-slate-500">
                      Commitments Fulfilled: {formatNumber(overview.agingAndRecovery.recovery.commitmentFulfillmentPct, 0)}%
                    </div>
                  </div>
                  <AgingStackedBar {...overview.agingAndRecovery.receivables.summary} />
                </div>

                {overview.agingAndRecovery.payables ? (
                  <div className="bg-white border border-slate-200 rounded-lg p-4">
                    <div className="flex items-baseline justify-between mb-3">
                      <div>
                        <h3 className="text-sm font-semibold text-slate-900">Payables Outstanding Aging</h3>
                        <p className="text-xs text-slate-500">
                          Total Open AP: <span className="font-mono-num font-semibold text-slate-900">{formatPKR(overview.agingAndRecovery.payables.summary.total)}</span>
                        </p>
                      </div>
                      <div className="text-xs text-slate-500">
                        Secondary Receipts: {formatPKR(overview.agingAndRecovery.recovery.secondaryReceiptsTotal)}
                      </div>
                    </div>
                    <AgingStackedBar {...overview.agingAndRecovery.payables.summary} />
                  </div>
                ) : (
                  <div className="bg-white border border-slate-200 rounded-lg p-4 flex items-center justify-center text-xs text-slate-500">
                    Supplier payables aging restricted to finance/management clearance.
                  </div>
                )}
              </div>

              {/* Expiry Risk Table */}
              <div>
                <div className="flex items-center justify-between mb-2">
                  <div>
                    <h3 className="text-sm font-semibold text-slate-900">Batch Expiry Risk Monitor</h3>
                    <p className="text-xs text-slate-500">
                      Expired: {overview.inventoryAnalytics.expiryRisk.summary.expiredCount} · Critical ≤30d:{' '}
                      {overview.inventoryAnalytics.expiryRisk.summary.critical30Count} · Warning 31–60d:{' '}
                      {overview.inventoryAnalytics.expiryRisk.summary.warning60Count}
                    </p>
                  </div>
                  {canExport && (
                    <button
                      type="button"
                      onClick={() => exportToCsv('bi_expiry_risk_batches', overview.inventoryAnalytics.expiryRisk.batches)}
                      className="text-xs font-medium text-[#14532D] hover:underline"
                    >
                      Export CSV
                    </button>
                  )}
                </div>
                <DataTable
                  rows={overview.inventoryAnalytics.expiryRisk.batches || []}
                  columns={expiryCols}
                  emptyMessage="No batches expiring within the selected horizon."
                  pageSize={8}
                />
              </div>

              {/* Dead Stock, Slow Moving & Fast Moving */}
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
                <div>
                  <div className="flex items-center justify-between mb-2">
                    <h3 className="text-sm font-semibold text-slate-900">
                      Dead Stock ({overview.inventoryAnalytics.deadStock.length} SKUs)
                    </h3>
                    {canExport && (
                      <button
                        type="button"
                        onClick={() => exportToCsv('bi_dead_stock', overview.inventoryAnalytics.deadStock)}
                        className="text-xs font-medium text-[#14532D] hover:underline"
                      >
                        Export CSV
                      </button>
                    )}
                  </div>
                  <DataTable
                    rows={overview.inventoryAnalytics.deadStock || []}
                    columns={stockHealthCols}
                    emptyMessage="Zero dead stock SKUs detected."
                    pageSize={6}
                  />
                </div>

                <div>
                  <div className="flex items-center justify-between mb-2">
                    <h3 className="text-sm font-semibold text-slate-900">
                      Slow-Moving Stock ({overview.inventoryAnalytics.slowMovingStock.length} SKUs)
                    </h3>
                    {canExport && (
                      <button
                        type="button"
                        onClick={() => exportToCsv('bi_slow_moving_stock', overview.inventoryAnalytics.slowMovingStock)}
                        className="text-xs font-medium text-[#14532D] hover:underline"
                      >
                        Export CSV
                      </button>
                    )}
                  </div>
                  <DataTable
                    rows={overview.inventoryAnalytics.slowMovingStock || []}
                    columns={stockHealthCols}
                    emptyMessage="No slow-moving stock SKUs."
                    pageSize={6}
                  />
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between mb-2">
                  <h3 className="text-sm font-semibold text-slate-900">
                    Fast-Moving Products ({overview.inventoryAnalytics.fastMovingProducts.length} SKUs)
                  </h3>
                  {canExport && (
                    <button
                      type="button"
                      onClick={() => exportToCsv('bi_fast_moving_products', overview.inventoryAnalytics.fastMovingProducts)}
                      className="text-xs font-medium text-[#14532D] hover:underline"
                    >
                      Export CSV
                    </button>
                  )}
                </div>
                <DataTable
                  rows={overview.inventoryAnalytics.fastMovingProducts || []}
                  columns={stockHealthCols}
                  emptyMessage="No fast-moving SKU velocity thresholds met yet."
                  pageSize={8}
                />
              </div>
            </div>
          )}

          {/* TAB 4: FORECASTING & REORDER RECOMMENDATIONS */}
          {activeTab === 'forecasting' && forecasting && (
            <div className="space-y-6">
              {/* Forecast Disclaimer + Horizon Control */}
              <div className="bg-white border border-slate-200 rounded-lg px-4 py-3 flex flex-wrap items-center justify-between gap-3">
                <div className="text-xs text-slate-700">
                  <span className="font-semibold text-amber-700">Statistical Forecast Separation:</span>{' '}
                  Projected periods (<span className="font-semibold">FORECAST</span>) are strictly computed from trailing verified history and never blended into posted Actuals.
                </div>
                <div className="flex items-center gap-2 text-xs no-print">
                  <span className="text-slate-600 font-medium">Forecast Horizon:</span>
                  <select
                    value={horizonMonths}
                    onChange={(e) => setHorizonMonths(Number(e.target.value))}
                    className="px-2.5 py-1 border border-slate-300 rounded-md bg-white"
                  >
                    <option value={3}>3 Months</option>
                    <option value={6}>6 Months</option>
                    <option value={12}>12 Months</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                <StatTile
                  label="Projected Primary (Next Month)"
                  value={formatPKR(forecasting.summary.primaryNextMonthForecast)}
                  meta={`${horizonMonths}-Month Horizon Total: ${formatPKR(forecasting.summary.primaryHorizonTotal)} (Forecast)`}
                  tone="emerald"
                />
                <StatTile
                  label="Projected Secondary (Next Month)"
                  value={formatPKR(forecasting.summary.secondaryNextMonthForecast)}
                  meta={`${horizonMonths}-Month Horizon Total: ${formatPKR(forecasting.summary.secondaryHorizonTotal)} (Forecast)`}
                />
                <StatTile
                  label="SKUs Requiring Reorder"
                  value={`${forecasting.summary.criticalReorderCount} SKUs`}
                  meta={`Avg Supplier Lead Time: ${forecasting.summary.avgSupplierLeadTimeDays} days`}
                  tone={forecasting.summary.criticalReorderCount > 0 ? 'amber' : 'emerald'}
                />
                <StatTile
                  label="Immediate Reorder Budget"
                  value={
                    forecasting.summary.immediateReorderBudget === null
                      ? 'Restricted'
                      : formatPKR(forecasting.summary.immediateReorderBudget)
                  }
                  meta="Net of incoming open POs"
                />
              </div>

              {/* Actual vs Forecast Timeline Chart */}
              <div className="bg-white border border-slate-200 rounded-lg p-4">
                <div className="flex items-center justify-between mb-3">
                  <div>
                    <h3 className="text-sm font-semibold text-slate-900">
                      Primary & Secondary Sales Forecast ({horizonMonths}M Horizon)
                    </h3>
                    <p className="text-xs text-slate-500">
                      Solid lines = Actual verified invoices · Dashed lines & shaded band = Statistical Forecast with 90% confidence interval
                    </p>
                  </div>
                  {canExport && (
                    <button
                      type="button"
                      onClick={() => exportToCsv('bi_sales_forecast_timeline', forecasting.salesForecastTimeline)}
                      className="text-xs font-medium text-[#14532D] hover:underline no-print"
                    >
                      Export CSV
                    </button>
                  )}
                </div>
                <ActualVsForecastChart data={forecasting.salesForecastTimeline || []} height={300} />
              </div>

              {/* Seasonal Demand Analysis & Purchase Forecast */}
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
                <div className="bg-white border border-slate-200 rounded-lg p-4">
                  <h3 className="text-sm font-semibold text-slate-900 mb-1">12-Month Seasonal Demand Profile</h3>
                  <p className="text-xs text-slate-500 mb-3">
                    Calendar month demand multipliers derived from trailing verified sales history
                  </p>
                  <SeasonalIndexBarChart data={forecasting.seasonalAnalysis?.monthlyIndices || []} />
                  {(forecasting.seasonalAnalysis?.tradeSchemeSeasons || []).length > 0 && (
                    <div className="mt-4 pt-3 border-t border-slate-200">
                      <div className="text-xs font-semibold text-slate-700 mb-2">Trade Scheme Season Performance</div>
                      <div className="space-y-1 text-xs">
                        {forecasting.seasonalAnalysis.tradeSchemeSeasons.map((st: any) => (
                          <div key={st.seasonTag} className="flex justify-between text-slate-600">
                            <span>
                              {st.seasonTag} ({st.schemeCount} schemes)
                            </span>
                            <span className="font-mono-num text-slate-900">
                              Utilized: {formatPKR(st.utilizedBudget)}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>

                <div>
                  <div className="flex items-center justify-between mb-2">
                    <h3 className="text-sm font-semibold text-slate-900">Monthly Purchase Budget Forecast</h3>
                    {canExport && (
                      <button
                        type="button"
                        onClick={() => exportToCsv('bi_purchase_forecast', forecasting.purchaseForecast)}
                        className="text-xs font-medium text-[#14532D] hover:underline"
                      >
                        Export CSV
                      </button>
                    )}
                  </div>
                  <DataTable
                    rows={forecasting.purchaseForecast || []}
                    columns={[
                      {
                        key: 'label',
                        header: 'Forecast Period',
                        render: (r: any) => (
                          <span className="font-medium text-amber-800">{r.label} (Forecast)</span>
                        ),
                      },
                      {
                        key: 'idx',
                        header: 'Season Factor',
                        align: 'right',
                        render: (r: any) => `${formatNumber(r.seasonalIndex, 2)}×`,
                      },
                      {
                        key: 'dem',
                        header: 'Demand Cost',
                        align: 'right',
                        render: (r: any) =>
                          r.projectedDemandCost === null ? 'Redacted' : formatPKR(r.projectedDemandCost),
                      },
                      {
                        key: 'po',
                        header: 'Open PO Offset',
                        align: 'right',
                        render: (r: any) => (r.openPoOffset === null ? '—' : formatPKR(r.openPoOffset)),
                      },
                      {
                        key: 'net',
                        header: 'Recommended Budget',
                        align: 'right',
                        render: (r: any) =>
                          r.recommendedPurchaseBudget === null ? (
                            'Redacted'
                          ) : (
                            <span className="font-semibold text-slate-900">
                              {formatPKR(r.recommendedPurchaseBudget)}
                            </span>
                          ),
                      },
                    ]}
                    pageSize={6}
                  />
                </div>
              </div>

              {/* Stock Demand 30/60/90d */}
              <div>
                <div className="flex items-center justify-between mb-2">
                  <h3 className="text-sm font-semibold text-slate-900">SKU Stock Demand Forecast (30 / 60 / 90 Days)</h3>
                  {canExport && (
                    <button
                      type="button"
                      onClick={() => exportToCsv('bi_stock_demand_forecast', forecasting.stockDemandForecast)}
                      className="text-xs font-medium text-[#14532D] hover:underline"
                    >
                      Export CSV
                    </button>
                  )}
                </div>
                <DataTable
                  rows={forecasting.stockDemandForecast || []}
                  columns={[
                    {
                      key: 'sku',
                      header: 'SKU & Product',
                      render: (r: any) => (
                        <div>
                          <div className="font-medium text-slate-900">{r.name}</div>
                          <div className="text-[11px] text-slate-500">
                            {r.sku} · {r.brandName}
                          </div>
                        </div>
                      ),
                    },
                    { key: 'avail', header: 'Available', align: 'right', render: (r: any) => formatNumber(r.availableQty) },
                    { key: 'daily', header: 'Avg Daily', align: 'right', render: (r: any) => formatNumber(r.avgDailyDemand, 2) },
                    { key: 'f30', header: '30d Forecast', align: 'right', render: (r: any) => formatNumber(r.forecast30d) },
                    { key: 'f60', header: '60d Forecast', align: 'right', render: (r: any) => formatNumber(r.forecast60d) },
                    { key: 'f90', header: '90d Forecast', align: 'right', render: (r: any) => formatNumber(r.forecast90d) },
                    {
                      key: 'so',
                      header: 'Projected Stockout',
                      render: (r: any) => (r.projectedStockoutDate ? formatPKTDate(r.projectedStockoutDate) : 'Sufficient'),
                    },
                  ]}
                  searchPlaceholder="Search SKU..."
                  searchFilter={(r, q) => `${r.sku} ${r.name}`.toLowerCase().includes(q)}
                  pageSize={8}
                />
              </div>

              {/* Reorder Recommendations */}
              <div>
                <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                  <div>
                    <h3 className="text-sm font-semibold text-slate-900">Automated Reorder Recommendations</h3>
                    <p className="text-xs text-slate-500">
                      Calculates safety stock, lead-time demand, and suggested PO quantity net of open purchase orders
                    </p>
                  </div>
                  <div className="flex items-center gap-3 no-print">
                    {canExport && (
                      <button
                        type="button"
                        onClick={() => exportToCsv('bi_reorder_recommendations', forecasting.reorderRecommendations)}
                        className="text-xs font-medium text-[#14532D] hover:underline"
                      >
                        Export CSV
                      </button>
                    )}
                    {onNavigate && can('purchases', 'create') && (
                      <button
                        type="button"
                        onClick={() => onNavigate('purchases')}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-[#14532D] rounded-md hover:bg-[#0F3F22] whitespace-nowrap"
                      >
                        <ShoppingBag className="w-3.5 h-3.5" />
                        Open Purchases Module
                      </button>
                    )}
                  </div>
                </div>
                <DataTable
                  rows={forecasting.reorderRecommendations || []}
                  columns={reorderCols}
                  searchPlaceholder="Search reorder SKU or supplier..."
                  searchFilter={(r, q) => `${r.sku} ${r.name} ${r.preferredSupplier}`.toLowerCase().includes(q)}
                  pageSize={10}
                />
              </div>
            </div>
          )}
        </>
      )}

      {/* KPI Calculation Methodology Modal */}
      <Modal
        open={methodologyOpen}
        title="BI KPI & Forecasting Calculation Methodology"
        onClose={() => setMethodologyOpen(false)}
      >
        <div className="space-y-4 text-xs">
          <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-md text-emerald-900">
            All metrics execute directly against verified posted PostgreSQL transactions under active multi-tenant RLS and role permissions. Primary, Secondary, and Tertiary sales are strictly separated to prevent double counting.
          </div>
          <div className="divide-y divide-slate-200">
            {(overview?.methodologyCatalog || []).map((m: any) => (
              <div key={m.key} className="py-3 space-y-1">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-slate-900">{m.title}</span>
                  <span className="text-[11px] font-medium text-slate-500">{m.category}</span>
                </div>
                <div className="font-mono-num text-[11px] text-slate-800 bg-slate-50 border border-slate-200 rounded px-2.5 py-1.5">
                  {m.formula}
                </div>
                <div className="text-slate-600">
                  <span className="font-medium text-slate-700">Sources:</span> {m.verifiedSources.join(', ')}
                </div>
                <div className="text-slate-600">
                  <span className="font-medium text-slate-700">Double-Count Guard:</span> {m.doubleCountGuard}
                </div>
              </div>
            ))}
          </div>
        </div>
      </Modal>
    </div>
  );
}
