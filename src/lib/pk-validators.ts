export const PK_MOBILE_REGEX = /^(\+92|0)3\d{9}$/;
export const PK_CNIC_REGEX = /^\d{5}-\d{7}-\d{1}$/;
export const PK_NTN_REGEX = /^\d{7}-\d{1}$/;

export function isValidPKMobile(phone: string): boolean {
  return PK_MOBILE_REGEX.test(phone.trim());
}

export function isValidCNIC(cnic: string): boolean {
  return PK_CNIC_REGEX.test(cnic.trim());
}

export function isValidNTN(ntn: string): boolean {
  return PK_NTN_REGEX.test(ntn.trim());
}

export function round2(val: number | string): number {
  const num = typeof val === 'string' ? parseFloat(val) : val;
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

export function round4(val: number | string): number {
  const num = typeof val === 'string' ? parseFloat(val) : val;
  return Math.round((num + Number.EPSILON) * 10000) / 10000;
}

export function formatPKR(val: number | string | null | undefined): string {
  const num = Number(val ?? 0);
  if (Number.isNaN(num)) return 'Rs. 0.00';
  return `Rs. ${num.toLocaleString('en-PK', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function formatNumber(val: number | string | null | undefined, decimals = 0): string {
  const num = Number(val ?? 0);
  if (Number.isNaN(num)) return '0';
  return num.toLocaleString('en-PK', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

export function formatPKTDate(val: string | Date | null | undefined): string {
  if (!val) return '—';
  const d = typeof val === 'string' ? new Date(val) : val;
  if (Number.isNaN(d.getTime())) return String(val);
  return d.toLocaleDateString('en-PK', {
    timeZone: 'Asia/Karachi',
    year: 'numeric',
    month: 'short',
    day: '2-digit',
  });
}

export const PAKISTAN_PROVINCES = [
  'Punjab',
  'Sindh',
  'Khyber Pakhtunkhwa',
  'Balochistan',
  'Islamabad Capital Territory',
  'Gilgit-Baltistan',
  'Azad Jammu & Kashmir',
] as const;

export const ERP_MODULES = [
  'dashboard',
  'companies',
  'branches',
  'sales',
  'sales_channels',
  'schemes',
  'purchases',
  'products',
  'inventory',
  'warehouses',
  'logistics',
  'stock_count',
  'manufacturing',
  'barcode',
  'distributors',
  'customers',
  'salesmen',
  'routes',
  'van_sales',
  'returns',
  'claims',
  'recovery',
  'commissions',
  'accounting',
  'hr',
  'reports',
  'bi_analytics',
  'approvals',
  'notifications',
  'users',
  'settings',
  'audit_logs',
] as const;

export const ERP_ACTIONS = [
  'view',
  'create',
  'edit',
  'delete',
  'approve',
  'reject',
  'export',
  'print',
] as const;
