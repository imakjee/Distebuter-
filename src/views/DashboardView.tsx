import React, { useEffect, useState } from 'react';
import { apiFetch } from '../lib/api.ts';
import { formatNumber, formatPKR, formatPKTDate } from '../lib/pk-validators.ts';
import { useAuth } from '../context/AuthContext.tsx';
import { DataTable, FeedbackBanner, PageHeader, StatTile } from '../components/ErpUi.tsx';

export function DashboardView({ onNavigate }: { onNavigate: (tab: string) => void }) {
  const { erpUser, companyRegions } = useAuth();
  const [range, setRange] = useState<'today' | 'yesterday' | 'week' | 'month' | 'last_month' | 'custom'>('month');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [regionId, setRegionId] = useState('');
  const [distributorId, setDistributorId] = useState('');
  const [salesmanId, setSalesmanId] = useState('');

  const [distributors, setDistributors] = useState<any[]>([]);
  const [salesmen, setSalesmen] = useState<any[]>([]);
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    Promise.all([
      apiFetch<any[]>('/api/v1/distributors').catch(() => []),
      apiFetch<any[]>('/api/v1/salesmen').catch(() => []),
    ]).then(([d, s]) => {
      setDistributors(d);
      setSalesmen(s);
    });
  }, [erpUser?.companyId]);

  const loadDashboard = async () => {
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams();
      if (range === 'custom' && from && to) {
        qs.set('from', from);
        qs.set('to', to);
      } else if (range !== 'custom') {
        qs.set('range', range);
      }
      if (regionId) qs.set('regionId', regionId);
      if (distributorId) qs.set('distributorId', distributorId);
      if (salesmanId) qs.set('salesmanId', salesmanId);

      const res = await apiFetch(`/api/v1/dashboard/summary?${qs.toString()}`);
      setData(res);
    } catch (err: any) {
      setError(err?.message || 'Failed to load dashboard.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (range === 'custom' && (!from || !to)) return;
    loadDashboard();
  }, [range, from, to, regionId, distributorId, salesmanId, erpUser?.companyId]);

  const kpis = data?.kpis;
  const maxTrend = Math.max(1, ...(data?.charts?.salesTrend || []).map((t: any) => t.amount));
  const maxRegion = Math.max(1, ...(data?.charts?.regionSales || []).map((r: any) => r.total));
  const maxCompany = Math.max(1, ...(data?.charts?.companySales || []).map((c: any) => c.total));

  return (
    <div>
      <PageHeader
        title="Executive Distribution Dashboard"
        subtitle={`${erpUser?.companyName || ''} · Reporting Window: ${data?.period?.start || '—'} to ${data?.period?.end || '—'} (PKT)`}
        onPrint
        primaryAction={{ label: 'New Sales Order', onClick: () => onNavigate('sales') }}
      />

      <FeedbackBanner message={error} type="error" onDismiss={() => setError(null)} />

      {/* Filter Bar */}
      <div className="bg-white border border-slate-200 rounded-lg p-3.5 mb-5 flex flex-wrap items-center justify-between gap-3 no-print">
        <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-md">
          {(
            [
              ['today', 'Today'],
              ['yesterday', 'Yesterday'],
              ['week', 'This Week'],
              ['month', 'This Month'],
              ['last_month', 'Last Month'],
              ['custom', 'Custom Range'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setRange(key)}
              className={`px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                range === key ? 'bg-[#14532D] text-white' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {range === 'custom' && (
            <>
              <input
                type="date"
                value={from}
                onChange={(e) => setFrom(e.target.value)}
                className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-md"
              />
              <input
                type="date"
                value={to}
                onChange={(e) => setTo(e.target.value)}
                className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-md"
              />
            </>
          )}
          <select
            value={regionId}
            onChange={(e) => setRegionId(e.target.value)}
            className="px-2.5 py-1.5 text-xs bg-white border border-slate-300 rounded-md"
          >
            <option value="">All Regions</option>
            {companyRegions.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>
          <select
            value={distributorId}
            onChange={(e) => setDistributorId(e.target.value)}
            className="px-2.5 py-1.5 text-xs bg-white border border-slate-300 rounded-md"
          >
            <option value="">All Distributors</option>
            {distributors.map((d) => (
              <option key={d.id} value={d.id}>
                {d.businessName}
              </option>
            ))}
          </select>
          <select
            value={salesmanId}
            onChange={(e) => setSalesmanId(e.target.value)}
            className="px-2.5 py-1.5 text-xs bg-white border border-slate-300 rounded-md"
          >
            <option value="">All Salesmen</option>
            {salesmen.map((s) => (
              <option key={s.id} value={s.id}>
                {s.fullName}
              </option>
            ))}
          </select>
        </div>
      </div>

      {loading && !data ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 mb-5">
          {Array.from({ length: 8 }).map((_, i) => (
            <div key={i} className="h-24 bg-white border border-slate-200 rounded-lg animate-pulse" />
          ))}
        </div>
      ) : (
        <>
          {/* Primary Commercial & Financial KPIs */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 mb-4">
            <StatTile label="Sales Today" value={formatPKR(kpis?.salesToday)} meta="Posted Invoices Today" tone="emerald" />
            <StatTile label="Monthly Sales" value={formatPKR(kpis?.monthlySales)} meta="Month-to-Date Net" />
            <StatTile label="Yearly Sales" value={formatPKR(kpis?.yearlySales)} meta="Calendar Year Net" />
            <StatTile label="Total Purchases" value={formatPKR(kpis?.totalPurchases)} meta="Selected Period POs" />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 mb-4">
            <StatTile label="Total Revenue (Excl. Tax)" value={formatPKR(kpis?.totalRevenue)} meta="Period Subtotal" />
            <StatTile label="Gross Profit" value={formatPKR(kpis?.grossProfit)} meta="Revenue minus Batch COGS" tone="emerald" />
            <StatTile label="Net Profit" value={formatPKR(kpis?.netProfit)} meta="Gross Profit minus Expenses" tone={(kpis?.netProfit ?? 0) >= 0 ? 'emerald' : 'crimson'} />
            <StatTile label="Total Outstanding AR" value={formatPKR(kpis?.totalOutstanding)} meta={`${kpis?.pendingPaymentsCount ?? 0} unpaid invoices`} tone="amber" />
          </div>

          {/* Operational & Alert KPIs */}
          <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-3 mb-6">
            <StatTile label="Customers" value={formatNumber(kpis?.totalCustomers)} />
            <StatTile label="Distributors" value={formatNumber(kpis?.activeDistributors)} />
            <StatTile label="Salesmen" value={formatNumber(kpis?.totalSalesmen)} />
            <StatTile label="Products" value={formatNumber(kpis?.totalProducts)} />
            <StatTile label="Stock Value" value={formatPKR(kpis?.totalStockValue)} />
            <StatTile label="Low Stock" value={formatNumber(kpis?.lowStockAlertsCount)} tone={kpis?.lowStockAlertsCount ? 'amber' : 'neutral'} />
            <StatTile label="Expiring Batches" value={formatNumber(kpis?.expiringProductsCount)} tone={kpis?.expiringProductsCount ? 'crimson' : 'neutral'} />
            <StatTile label="Pending Orders" value={formatNumber(kpis?.pendingOrdersCount)} tone={kpis?.pendingOrdersCount ? 'amber' : 'neutral'} />
          </div>

          {/* Charts Row */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 mb-6">
            <div className="bg-white border border-slate-200 rounded-lg p-4">
              <h3 className="text-xs font-semibold text-slate-800 mb-3">Sales Performance Trend</h3>
              {data?.charts?.salesTrend?.length ? (
                <div className="space-y-2.5">
                  {data.charts.salesTrend.map((pt: any) => (
                    <div key={pt.date}>
                      <div className="flex justify-between text-xs mb-1">
                        <span className="text-slate-600">{formatPKTDate(pt.date)}</span>
                        <span className="font-mono-num text-slate-900 font-medium">{formatPKR(pt.amount)}</span>
                      </div>
                      <div className="h-2 bg-slate-100 rounded overflow-hidden">
                        <div
                          className="h-full bg-[#14532D] rounded"
                          style={{ width: `${Math.max(4, (pt.amount / maxTrend) * 100)}%` }}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-slate-500 py-8 text-center">No posted sales in selected period.</p>
              )}
            </div>

            <div className="bg-white border border-slate-200 rounded-lg p-4">
              <h3 className="text-xs font-semibold text-slate-800 mb-3">Region-Wise Sales</h3>
              {data?.charts?.regionSales?.length ? (
                <div className="space-y-2.5">
                  {data.charts.regionSales.map((r: any) => (
                    <div key={r.region}>
                      <div className="flex justify-between text-xs mb-1">
                        <span className="text-slate-600">{r.region}</span>
                        <span className="font-mono-num text-slate-900 font-medium">{formatPKR(r.total)}</span>
                      </div>
                      <div className="h-2 bg-slate-100 rounded overflow-hidden">
                        <div
                          className="h-full bg-[#059669] rounded"
                          style={{ width: `${Math.max(4, (r.total / maxRegion) * 100)}%` }}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-slate-500 py-8 text-center">No regional sales recorded in window.</p>
              )}
            </div>

            <div className="bg-white border border-slate-200 rounded-lg p-4">
              <h3 className="text-xs font-semibold text-slate-800 mb-3">Company-Wise Sales Comparison</h3>
              <div className="space-y-2.5">
                {(data?.charts?.companySales || []).map((c: any) => (
                  <div key={c.companyName}>
                    <div className="flex justify-between text-xs mb-1">
                      <span className="text-slate-600 truncate pr-2">{c.companyName}</span>
                      <span className="font-mono-num text-slate-900 font-medium shrink-0">{formatPKR(c.total)}</span>
                    </div>
                    <div className="h-2 bg-slate-100 rounded overflow-hidden">
                      <div
                        className="h-full bg-[#14532D] rounded"
                        style={{ width: `${Math.max(4, (c.total / maxCompany) * 100)}%` }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>

          {/* Actionable Alert Tables */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div>
              <h3 className="text-xs font-semibold text-slate-800 mb-2">Low Stock Alerts</h3>
              <DataTable
                rows={data?.alerts?.lowStockAlerts || []}
                emptyMessage="All SKUs are above minimum stock limits."
                columns={[
                  { key: 'sku', header: 'SKU', render: (r: any) => <span className="font-mono-num text-slate-700">{r.sku}</span> },
                  { key: 'name', header: 'Product', render: (r: any) => <span className="font-medium text-slate-900">{r.name}</span> },
                  { key: 'avail', header: 'Available', align: 'right', render: (r: any) => <span className="text-amber-700 font-semibold">{formatNumber(r.availableQty)}</span> },
                  { key: 'min', header: 'Min Limit', align: 'right', render: (r: any) => formatNumber(r.minStockQty) },
                ]}
              />
            </div>

            <div>
              <h3 className="text-xs font-semibold text-slate-800 mb-2">Expiring Batches (Next 45 Days)</h3>
              <DataTable
                rows={data?.alerts?.expiringProducts || []}
                emptyMessage="No batches expiring within the next 45 days."
                columns={[
                  { key: 'batch', header: 'Batch', render: (r: any) => <span className="font-mono-num text-slate-700">{r.batchNumber}</span> },
                  { key: 'name', header: 'Product', render: (r: any) => <span className="font-medium text-slate-900">{r.name}</span> },
                  { key: 'exp', header: 'Expiry', render: (r: any) => <span className="text-red-700 font-medium">{formatPKTDate(r.expiryDate)}</span> },
                  { key: 'qty', header: 'Qty', align: 'right', render: (r: any) => formatNumber(r.availableQty) },
                ]}
              />
            </div>
          </div>
        </>
      )}
    </div>
  );
}
