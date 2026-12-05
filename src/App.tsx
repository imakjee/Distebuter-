import React, { useMemo, useState } from 'react';
import {
  Award,
  BarChart3,
  Bell,
  BookOpen,
  Building2,
  CheckSquare,
  ChevronLeft,
  ChevronRight,
  ClipboardCheck,
  Factory,
  FileCheck2,
  FileText,
  GitBranch,
  Layers,
  LayoutDashboard,
  LogOut,
  MapPin,
  Menu,
  Navigation,
  Package,
  QrCode,
  RotateCcw,
  Search,
  Settings,
  ShieldCheck,
  ShoppingBag,
  ShoppingCart,
  Store,
  Tag,
  TrendingUp,
  Truck,
  UserCheck,
  Users,
  WalletCards,
  Warehouse,
} from 'lucide-react';
import { AuthProvider, useAuth } from './context/AuthContext.tsx';
import { Language, labelFor } from './lib/i18n.ts';
import { DashboardView } from './views/DashboardView.tsx';
import { BranchesView, CompaniesView, GovernanceViews, UsersRbacView } from './views/OrgUsersView.tsx';
import { InventoryView, ProductsView, WarehousesView } from './views/ProductInventoryView.tsx';
import { CustomersView, DistributorsView, PurchasesView, ReturnsView, SalesView } from './views/TradeOperationsView.tsx';
import { ApprovalsAndReportsView, HrPayrollView, SalesmenRoutesView } from './views/FieldFinanceHrView.tsx';
import { AccountingView } from './views/AccountingView.tsx';
import { SchemesView } from './views/SchemesView.tsx';
import { SalesChannelsView } from './views/SalesChannelsView.tsx';
import { RouteBeatManagementView } from './views/RouteBeatManagementView.tsx';
import { VanSalesView } from './views/VanSalesView.tsx';
import { ClaimsView } from './views/ClaimsView.tsx';
import { RecoveryCreditView } from './views/RecoveryCreditView.tsx';
import { WarehouseLogisticsView } from './views/WarehouseLogisticsView.tsx';
import { ManufacturingView } from './views/ManufacturingView.tsx';
import { CommissionIncentiveView } from './views/CommissionIncentiveView.tsx';
import { StockCountView } from './views/StockCountView.tsx';
import { BarcodeQrView } from './views/BarcodeQrView.tsx';
import { BiAnalyticsView } from './views/BiAnalyticsView.tsx';
import { DistributorPortalView } from './views/DistributorPortalView.tsx';

interface NavItem {
  key: string;
  permModule: string;
  icon: React.ComponentType<{ className?: string }>;
}

const SIDEBAR_ITEMS: NavItem[] = [
  { key: 'dashboard', permModule: 'dashboard', icon: LayoutDashboard },
  { key: 'companies', permModule: 'companies', icon: Building2 },
  { key: 'branches', permModule: 'branches', icon: GitBranch },
  { key: 'sales', permModule: 'sales', icon: ShoppingCart },
  { key: 'sales_channels', permModule: 'sales_channels', icon: Layers },
  { key: 'schemes', permModule: 'schemes', icon: Tag },
  { key: 'purchases', permModule: 'purchases', icon: ShoppingBag },
  { key: 'products', permModule: 'products', icon: Package },
  { key: 'inventory', permModule: 'inventory', icon: BookOpen },
  { key: 'warehouses', permModule: 'warehouses', icon: Warehouse },
  { key: 'logistics', permModule: 'logistics', icon: Package },
  { key: 'stock_count', permModule: 'stock_count', icon: ClipboardCheck },
  { key: 'manufacturing', permModule: 'manufacturing', icon: Factory },
  { key: 'barcode', permModule: 'barcode', icon: QrCode },
  { key: 'distributors', permModule: 'distributors', icon: Truck },
  { key: 'distributor_portal', permModule: 'distributors', icon: Building2 },
  { key: 'customers', permModule: 'customers', icon: Store },
  { key: 'salesmen', permModule: 'salesmen', icon: UserCheck },
  { key: 'routes', permModule: 'routes', icon: MapPin },
  { key: 'van_sales', permModule: 'van_sales', icon: Navigation },
  { key: 'returns', permModule: 'returns', icon: RotateCcw },
  { key: 'claims', permModule: 'claims', icon: FileCheck2 },
  { key: 'recovery', permModule: 'recovery', icon: WalletCards },
  { key: 'commissions', permModule: 'commissions', icon: Award },
  { key: 'accounting', permModule: 'accounting', icon: FileText },
  { key: 'hr', permModule: 'hr', icon: Users },
  { key: 'reports', permModule: 'reports', icon: BarChart3 },
  { key: 'bi_analytics', permModule: 'bi_analytics', icon: TrendingUp },
  { key: 'approvals', permModule: 'approvals', icon: CheckSquare },
  { key: 'notifications', permModule: 'notifications', icon: Bell },
  { key: 'users', permModule: 'users', icon: ShieldCheck },
  { key: 'settings', permModule: 'dashboard', icon: Settings },
  { key: 'audit_logs', permModule: 'audit_logs', icon: FileText },
];

function LoginGate() {
  const { signInWithGoogle, error } = useAuth();
  return (
    <div className="min-h-screen bg-[#F4F6F5] flex items-center justify-center p-6">
      <div className="w-full max-w-md bg-white border border-slate-200 rounded-lg p-8">
        <div className="mb-6">
          <div className="text-xs font-semibold text-[#059669] mb-1">National Commercial Operations</div>
          <h1 className="text-2xl font-bold text-slate-900 tracking-tight">Pakistan Distribution ERP</h1>
          <p className="text-sm text-slate-600 mt-2">
            Multi-company enterprise platform for FMCG, pharmaceutical, food, and national distribution networks.
          </p>
        </div>

        {error && (
          <div className="mb-4 p-3 rounded-md bg-red-50 border border-red-200 text-xs text-red-800">{error}</div>
        )}

        <button
          type="button"
          onClick={signInWithGoogle}
          className="w-full py-2.5 px-4 bg-[#14532D] hover:bg-[#0F3F22] text-white text-sm font-semibold rounded-md transition-colors flex items-center justify-center gap-2"
        >
          Sign in with Google Workspace
        </button>

        <div className="mt-6 pt-5 border-t border-slate-100 text-xs text-slate-500 space-y-1">
          <div>Multi-tenant PostgreSQL isolation · Double-entry ledger</div>
          <div>PKR (Rs.) · PKT (UTC+5) · CNIC / NTN / STRN compliant</div>
        </div>
      </div>
    </div>
  );
}

function ErpShell() {
  const { firebaseUser, erpUser, accessibleCompanies, loading, error, logout, switchCompany, can } = useAuth();
  const [activeTab, setActiveTab] = useState('dashboard');
  const [sidebarSearch, setSidebarSearch] = useState('');
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [lang, setLang] = useState<Language>('en');

  const activeCompany = useMemo(
    () => accessibleCompanies.find((c) => c.id === erpUser?.companyId),
    [accessibleCompanies, erpUser?.companyId]
  );

  const visibleNav = useMemo(() => {
    const q = sidebarSearch.trim().toLowerCase();
    const mfgEnabled = Boolean(activeCompany?.enableManufacturing ?? erpUser?.enableManufacturing);
    return SIDEBAR_ITEMS.filter((item) => {
      if (!can(item.permModule, 'view')) return false;
      if (item.key === 'manufacturing' && !mfgEnabled) return false;
      if (!q) return true;
      return (
        labelFor(item.key, 'en').toLowerCase().includes(q) ||
        labelFor(item.key, 'ur').toLowerCase().includes(q)
      );
    });
  }, [sidebarSearch, can, activeCompany?.enableManufacturing, erpUser?.enableManufacturing]);

  if (loading) {
    return (
      <div className="min-h-screen bg-[#F4F6F5] flex items-center justify-center">
        <div className="text-sm font-medium text-slate-600">Loading Pakistan Distribution ERP...</div>
      </div>
    );
  }

  if (!firebaseUser || !erpUser) {
    return <LoginGate />;
  }

  const renderModule = () => {
    switch (activeTab) {
      case 'dashboard':
        return <DashboardView onNavigate={setActiveTab} />;
      case 'companies':
        return <CompaniesView />;
      case 'branches':
        return <BranchesView />;
      case 'sales':
        return <SalesView />;
      case 'sales_channels':
        return <SalesChannelsView />;
      case 'schemes':
        return <SchemesView />;
      case 'purchases':
        return <PurchasesView />;
      case 'products':
        return <ProductsView />;
      case 'inventory':
        return <InventoryView />;
      case 'warehouses':
        return <WarehousesView />;
      case 'logistics':
        return <WarehouseLogisticsView />;
      case 'stock_count':
        return <StockCountView />;
      case 'manufacturing':
        return <ManufacturingView onNavigate={setActiveTab} />;
      case 'barcode':
        return <BarcodeQrView />;
      case 'distributors':
        return <DistributorsView />;
      case 'distributor_portal':
        return <DistributorPortalView />;
      case 'customers':
        return <CustomersView />;
      case 'salesmen':
        return <SalesmenRoutesView mode="salesmen" />;
      case 'routes':
        return <RouteBeatManagementView />;
      case 'van_sales':
        return <VanSalesView />;
      case 'returns':
        return <ReturnsView />;
      case 'claims':
        return <ClaimsView />;
      case 'recovery':
        return <RecoveryCreditView />;
      case 'commissions':
        return <CommissionIncentiveView />;
      case 'accounting':
        return <AccountingView />;
      case 'hr':
        return <HrPayrollView />;
      case 'reports':
        return <ApprovalsAndReportsView mode="reports" />;
      case 'bi_analytics':
        return <BiAnalyticsView onNavigate={setActiveTab} />;
      case 'approvals':
        return <ApprovalsAndReportsView mode="approvals" />;
      case 'notifications':
        return <GovernanceViews mode="notifications" />;
      case 'users':
        return <UsersRbacView />;
      case 'settings':
        return <GovernanceViews mode="settings" />;
      case 'audit_logs':
        return <GovernanceViews mode="audit_logs" />;
      default:
        return <DashboardView onNavigate={setActiveTab} />;
    }
  };

  return (
    <div className="min-h-screen bg-[#F4F6F5] flex">
      {/* Mobile Sidebar Backdrop */}
      {mobileOpen && (
        <div
          className="fixed inset-0 z-30 bg-slate-900/50 lg:hidden"
          onClick={() => setMobileOpen(false)}
        />
      )}

      {/* Collapsible Dark Green Sidebar */}
      <aside
        className={`fixed lg:sticky top-0 left-0 z-40 h-screen bg-[#0D281E] text-slate-100 flex flex-col shrink-0 transition-all duration-200 ${
          collapsed ? 'w-[70px]' : 'w-64'
        } ${mobileOpen ? 'translate-x-0' : '-translate-x-full lg:translate-x-0'}`}
      >
        <div className="h-14 px-4 border-b border-white/10 flex items-center justify-between shrink-0">
          {!collapsed && (
            <span className="font-display font-bold text-sm tracking-tight text-white whitespace-nowrap truncate">
              Pakistan Distribution ERP
            </span>
          )}
          <button
            type="button"
            onClick={() => setCollapsed((c) => !c)}
            className="p-1.5 rounded hover:bg-white/10 text-slate-300 hidden lg:inline-flex"
            aria-label="Toggle sidebar"
          >
            {collapsed ? <ChevronRight className="w-4 h-4" /> : <ChevronLeft className="w-4 h-4" />}
          </button>
        </div>

        {!collapsed && (
          <div className="p-3 border-b border-white/10 shrink-0">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={sidebarSearch}
                onChange={(e) => setSidebarSearch(e.target.value)}
                placeholder="Search modules..."
                className="w-full pl-8 pr-2.5 py-1.5 text-xs bg-white/10 border border-white/10 rounded text-white placeholder:text-slate-400 focus:outline-none focus:border-[#10B981]"
              />
            </div>
          </div>
        )}

        <nav className="flex-1 overflow-y-auto py-2 px-2 space-y-0.5">
          {visibleNav.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.key;
            return (
              <button
                key={item.key}
                type="button"
                onClick={() => {
                  setActiveTab(item.key);
                  setMobileOpen(false);
                }}
                title={labelFor(item.key, lang)}
                className={`w-full flex items-center gap-2.5 px-2.5 py-2 rounded-md text-xs font-medium transition-colors ${
                  active
                    ? 'bg-[#059669] text-white'
                    : 'text-slate-300 hover:bg-white/10 hover:text-white'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                {!collapsed && <span className="truncate whitespace-nowrap">{labelFor(item.key, lang)}</span>}
              </button>
            );
          })}
        </nav>

        <div className="p-3 border-t border-white/10 text-[11px] text-slate-400 shrink-0">
          {!collapsed && (
            <div className="truncate mb-1 text-slate-200 font-medium">{erpUser.roleName}</div>
          )}
          <button
            type="button"
            onClick={logout}
            className="w-full flex items-center gap-2 px-2 py-1.5 rounded hover:bg-white/10 text-slate-300 hover:text-white text-xs"
          >
            <LogOut className="w-3.5 h-3.5 shrink-0" />
            {!collapsed && <span>Sign Out</span>}
          </button>
        </div>
      </aside>

      {/* Main Workspace */}
      <div className="flex-1 min-w-0 flex flex-col">
        <header className="h-14 bg-white border-b border-slate-200 px-4 sm:px-6 flex items-center justify-between gap-4 sticky top-0 z-20 no-print">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileOpen(true)}
              className="p-1.5 rounded border border-slate-200 lg:hidden"
              aria-label="Open menu"
            >
              <Menu className="w-4 h-4" />
            </button>
            <div className="text-xs text-slate-500 flex items-center gap-1.5 truncate">
              <span className="font-medium text-slate-900 whitespace-nowrap">{erpUser.companyName}</span>
              <span>/</span>
              <span className="whitespace-nowrap">{labelFor(activeTab, lang)}</span>
            </div>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            {accessibleCompanies.length > 1 && (
              <select
                value={erpUser.companyId}
                onChange={(e) => switchCompany(e.target.value)}
                aria-label="Switch Company"
                className="px-2.5 py-1.5 text-xs bg-white border border-slate-300 rounded-md font-medium text-slate-800 max-w-[200px]"
              >
                {accessibleCompanies.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            )}

            <button
              type="button"
              onClick={() => setLang((l) => (l === 'en' ? 'ur' : 'en'))}
              className="px-2.5 py-1.5 text-xs font-medium border border-slate-300 rounded-md hover:bg-slate-50 whitespace-nowrap shrink-0"
            >
              {lang === 'en' ? 'اردو' : 'EN'}
            </button>

            <div className="hidden sm:block text-right">
              <div className="text-xs font-medium text-slate-900 leading-tight">{erpUser.fullName}</div>
              <div className="text-[11px] text-slate-500 leading-tight">{erpUser.roleName}</div>
            </div>
          </div>
        </header>

        <main className="flex-1 p-4 sm:p-6 max-w-[1440px] w-full mx-auto">
          {error && (
            <div className="mb-4 p-3 rounded-md bg-red-50 border border-red-200 text-xs text-red-800">{error}</div>
          )}
          {renderModule()}
        </main>
      </div>
    </div>
  );
}

export default function App() {
  return (
    <AuthProvider>
      <ErpShell />
    </AuthProvider>
  );
}
