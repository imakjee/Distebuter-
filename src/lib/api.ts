import { auth } from './firebase.ts';

let activeCompanyHeader: string | null = null;
let activeBranchHeader: string | null = null;

export function setTenantHeaders(companyId: string | null, branchId: string | null) {
  activeCompanyHeader = companyId;
  activeBranchHeader = branchId;
}

export async function apiFetch<T = any>(path: string, options: RequestInit = {}): Promise<T> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('Please sign in to access the ERP.');
  }
  const token = await user.getIdToken();
  const headers = new Headers(options.headers || {});
  headers.set('Authorization', `Bearer ${token}`);
  if (activeCompanyHeader) headers.set('x-company-id', activeCompanyHeader);
  if (activeBranchHeader) headers.set('x-branch-id', activeBranchHeader);
  if (options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(path, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data as T;
}

const FORMULA_PREFIX_RE = /^[\s\u0000-\u001f]*[=+\-@]/;
const PLAIN_NEGATIVE_NUMBER_RE = /^-\d+(\.\d+)?$/;

export function escapeCsvCell(val: unknown): string {
  if (val === null || val === undefined) return '';
  let s = String(val);
  const isSafeNumeric = typeof val === 'number' && Number.isFinite(val);
  const isSafeNegativeString = typeof val === 'string' && PLAIN_NEGATIVE_NUMBER_RE.test(s);
  if (!isSafeNumeric && !isSafeNegativeString) {
    if (FORMULA_PREFIX_RE.test(s) || s.startsWith('\t') || s.startsWith('\r')) {
      s = `'${s}`;
    }
  }
  if (s.includes(',') || s.includes('"') || s.includes('\n') || s.includes('\r')) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function exportToCsv(filename: string, rows: Record<string, any>[]) {
  if (!rows || rows.length === 0) return;
  const headers = Object.keys(rows[0]);
  const csv = [
    headers.map((h) => escapeCsvCell(h)).join(','),
    ...rows.map((r) => headers.map((h) => escapeCsvCell(r[h])).join(',')),
  ].join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `${filename}_${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}
