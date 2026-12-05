import React, { useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, Download, Printer, Search, X } from 'lucide-react';
import { exportToCsv } from '../lib/api.ts';

export function PageHeader({
  title,
  subtitle,
  primaryAction,
  exportData,
  exportFilename,
  onPrint,
}: {
  title: string;
  subtitle?: string;
  primaryAction?: { label: string; onClick: () => void };
  exportData?: Record<string, any>[];
  exportFilename?: string;
  onPrint?: boolean;
}) {
  return (
    <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between border-b border-slate-200 pb-4 mb-5">
      <div>
        <h1 className="text-xl font-semibold text-slate-900 tracking-tight">{title}</h1>
        {subtitle && <p className="text-sm text-slate-500 mt-0.5">{subtitle}</p>}
      </div>
      <div className="flex items-center gap-2 shrink-0 no-print">
        {exportData && exportFilename && (
          <button
            type="button"
            onClick={() => exportToCsv(exportFilename, exportData)}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0"
          >
            <Download className="w-3.5 h-3.5" />
            Export CSV
          </button>
        )}
        {onPrint && (
          <button
            type="button"
            onClick={() => window.print()}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0"
          >
            <Printer className="w-3.5 h-3.5" />
            Print
          </button>
        )}
        {primaryAction && (
          <button
            type="button"
            onClick={primaryAction.onClick}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-[#14532D] rounded-md hover:bg-[#0F3F22] transition-colors whitespace-nowrap shrink-0"
          >
            {primaryAction.label}
          </button>
        )}
      </div>
    </div>
  );
}

export function StatTile({
  label,
  value,
  meta,
  tone = 'neutral',
}: {
  label: string;
  value: string;
  meta?: string;
  tone?: 'neutral' | 'emerald' | 'amber' | 'crimson';
}) {
  const toneText =
    tone === 'emerald'
      ? 'text-[#059669]'
      : tone === 'amber'
        ? 'text-amber-700'
        : tone === 'crimson'
          ? 'text-red-700'
          : 'text-slate-900';

  return (
    <div className="bg-white border border-slate-200 rounded-lg p-4">
      <div className="text-xs font-medium text-slate-500">{label}</div>
      <div className={`text-lg font-semibold mt-1 font-mono-num ${toneText}`}>{value}</div>
      {meta && <div className="text-xs text-slate-500 mt-1">{meta}</div>}
    </div>
  );
}

export interface ColumnDef<T> {
  key: string;
  header: string;
  align?: 'left' | 'right';
  render: (row: T) => React.ReactNode;
  sortValue?: (row: T) => string | number;
}

export function DataTable<T>({
  rows,
  columns,
  searchPlaceholder = 'Search records...',
  searchFilter,
  pageSize = 10,
  emptyMessage = 'No records found.',
}: {
  rows: T[];
  columns: ColumnDef<T>[];
  searchPlaceholder?: string;
  searchFilter?: (row: T, query: string) => boolean;
  pageSize?: number;
  emptyMessage?: string;
}) {
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);

  const filtered = useMemo(() => {
    if (!query.trim() || !searchFilter) return rows;
    const q = query.trim().toLowerCase();
    return rows.filter((r) => searchFilter(r, q));
  }, [rows, query, searchFilter]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const pageRows = filtered.slice((safePage - 1) * pageSize, safePage * pageSize);

  return (
    <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
      {searchFilter && (
        <div className="p-3 border-b border-slate-200 flex items-center justify-between gap-3 bg-slate-50/50 no-print">
          <div className="relative w-full max-w-xs">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setPage(1);
              }}
              placeholder={searchPlaceholder}
              className="w-full pl-8 pr-3 py-1.5 text-xs bg-white border border-slate-300 rounded-md focus:outline-none focus:border-[#14532D]"
            />
          </div>
          <span className="text-xs text-slate-500 tabular-nums shrink-0">
            {filtered.length} {filtered.length === 1 ? 'record' : 'records'}
          </span>
        </div>
      )}

      <div className="overflow-x-auto">
        <table className="w-full text-left border-collapse">
          <thead>
            <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold text-slate-600">
              {columns.map((col) => (
                <th
                  key={col.key}
                  className={`py-2.5 px-3 whitespace-nowrap ${col.align === 'right' ? 'text-right' : 'text-left'}`}
                >
                  {col.header}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 text-xs">
            {pageRows.length === 0 ? (
              <tr>
                <td colSpan={columns.length} className="py-8 text-center text-slate-500">
                  {emptyMessage}
                </td>
              </tr>
            ) : (
              pageRows.map((row, idx) => (
                <tr key={idx} className="hover:bg-slate-50/80 transition-colors">
                  {columns.map((col) => (
                    <td
                      key={col.key}
                      className={`py-2.5 px-3 ${col.align === 'right' ? 'text-right font-mono-num' : 'text-left'}`}
                    >
                      {col.render(row)}
                    </td>
                  ))}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {totalPages > 1 && (
        <div className="px-3 py-2.5 border-t border-slate-200 flex items-center justify-between text-xs text-slate-600 bg-slate-50/40 no-print">
          <span className="tabular-nums">
            Page {safePage} of {totalPages}
          </span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              disabled={safePage <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              className="p-1.5 rounded border border-slate-200 bg-white disabled:opacity-40 hover:bg-slate-50"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              disabled={safePage >= totalPages}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              className="p-1.5 rounded border border-slate-200 bg-white disabled:opacity-40 hover:bg-slate-50"
            >
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export function Modal({
  open,
  title,
  onClose,
  children,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
      <div className="bg-white border border-slate-200 rounded-lg w-full max-w-2xl max-h-[90vh] flex flex-col overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-slate-900">{title}</h3>
          <button
            type="button"
            onClick={onClose}
            className="p-1 text-slate-400 hover:text-slate-700 rounded"
            aria-label="Close modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="p-5 overflow-y-auto">{children}</div>
      </div>
    </div>
  );
}

export function StatusText({ status }: { status: string }) {
  const s = (status || '').toUpperCase();
  const color =
    s.includes('APPROV') ||
    s === 'ACTIVE' ||
    s === 'PAID' ||
    s === 'POSTED' ||
    s === 'RECEIVED' ||
    s === 'INVOICED' ||
    s === 'DISPATCHED' ||
    s === 'COMPLETED' ||
    s === 'PASSED' ||
    s === 'CONDITIONAL_PASS' ||
    s === 'ISSUED' ||
    s === 'RELEASED' ||
    s === 'OPEN' ||
    s === 'RECONCILED' ||
    s === 'MATCHED' ||
    s === 'ADJUSTED' ||
    s === 'EXPORTED' ||
    s === 'POSTED_TO_PAYROLL'
      ? 'text-[#059669]'
      : s.includes('PEND') ||
          s === 'REQUISITION' ||
          s === 'PARTIAL' ||
          s === 'WARNING' ||
          s === 'IN_PROGRESS' ||
          s === 'QC_PENDING' ||
          s === 'REOPENED' ||
          s === 'DRAFT' ||
          s === 'COUNTED' ||
          s === 'RECOUNT_REQUIRED' ||
          s === 'CALCULATED'
        ? 'text-amber-700'
        : s.includes('REJECT') ||
            s.includes('CANCEL') ||
            s === 'UNPAID' ||
            s === 'CRITICAL' ||
            s === 'REVERSED' ||
            s === 'FAILED' ||
            s === 'UNMATCHED'
          ? 'text-red-700'
          : 'text-slate-700';

  return <span className={`font-medium ${color}`}>{status.replace(/_/g, ' ')}</span>;
}

export function FeedbackBanner({
  message,
  type,
  onDismiss,
}: {
  message: string | null;
  type: 'error' | 'success';
  onDismiss: () => void;
}) {
  if (!message) return null;
  return (
    <div
      className={`mb-4 px-4 py-2.5 rounded-md border text-xs flex items-center justify-between ${
        type === 'error'
          ? 'bg-red-50 border-red-200 text-red-800'
          : 'bg-emerald-50 border-emerald-200 text-emerald-900'
      }`}
    >
      <span>{message}</span>
      <button type="button" onClick={onDismiss} className="ml-4 font-semibold underline">
        Dismiss
      </button>
    </div>
  );
}
