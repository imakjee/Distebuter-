export type Language = 'en' | 'ur';

export const NAV_LABELS: Record<string, { en: string; ur: string }> = {
  dashboard: { en: 'Dashboard', ur: 'ڈیش بورڈ' },
  companies: { en: 'Companies', ur: 'کمپنیاں' },
  branches: { en: 'Branches', ur: 'برانچز' },
  sales: { en: 'Sales', ur: 'سیلز' },
  sales_channels: { en: 'Sales Channels', ur: 'سیلز چینلز' },
  schemes: { en: 'Trade Schemes', ur: 'تجارتی اسکیمز' },
  purchases: { en: 'Purchases', ur: 'خریداری' },
  products: { en: 'Products', ur: 'مصنوعات' },
  inventory: { en: 'Inventory', ur: 'انوینٹری' },
  warehouses: { en: 'Warehouses', ur: 'گودام' },
  logistics: { en: 'Warehouse & Logistics', ur: 'ویئر ہاؤس اور لاجسٹکس' },
  stock_count: { en: 'Stock Count & Reconciliation', ur: 'فزیکل اسٹاک کاؤنٹ' },
  manufacturing: { en: 'Manufacturing & Repacking', ur: 'مینوفیکچرنگ اور ری پیکنگ' },
  barcode: { en: 'Barcode & QR Codes', ur: 'بارکوڈ اور کیو آر کوڈ' },
  distributors: { en: 'Distributors', ur: 'ڈسٹری بیوٹرز' },
  customers: { en: 'Customers', ur: 'کسٹمرز' },
  salesmen: { en: 'Salesmen', ur: 'سیلز مین' },
  routes: { en: 'Routes', ur: 'روٹس' },
  van_sales: { en: 'Van Sales', ur: 'وین سیلز' },
  returns: { en: 'Returns', ur: 'واپسی' },
  claims: { en: 'Claims & Settlements', ur: 'دعوے اور تصفیہ' },
  recovery: { en: 'Recovery & Credit Control', ur: 'ریکوری اور کریڈٹ کنٹرول' },
  commissions: { en: 'Commissions & Incentives', ur: 'کمیشن اور مراعات' },
  accounting: { en: 'Accounting', ur: 'اکاؤنٹنگ' },
  hr: { en: 'HR & Payroll', ur: 'ایچ آر اور پے رول' },
  reports: { en: 'Reports', ur: 'رپورٹس' },
  bi_analytics: { en: 'BI & Analytics', ur: 'بزنس انٹیلیجنس اور تجزیات' },
  approvals: { en: 'Approvals', ur: 'منظوریاں' },
  notifications: { en: 'Notifications', ur: 'اطلاعات' },
  users: { en: 'User Management', ur: 'صارفین' },
  settings: { en: 'Settings', ur: 'ترتیبات' },
  audit_logs: { en: 'Audit Logs', ur: 'آڈٹ لاگز' },
  distributor_portal: { en: 'Distributor Portal', ur: 'ڈسٹری بیوٹر پورٹل' },
};

export function labelFor(key: string, lang: Language): string {
  return NAV_LABELS[key]?.[lang] ?? key;
}
